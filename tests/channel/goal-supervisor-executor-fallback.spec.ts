/**
 * U08 — the executor fallback actually switches, automatically.
 *
 * `executorFallback` used to be a config-only field: the ledger recorded it, the
 * card rendered it, and nothing ever moved the session onto it. DSH owns the
 * recovery seam (`agent/request-error`, a waterfall that runs before the failed
 * step closes), so the supervisor installs one listener there and retries the
 * SAME step on the fallback route instead of letting the failure become
 * terminal (which is what disarms the goal round driver).
 *
 * The red-light assertions below are behavioral: no listener, no `model.select`,
 * no `executor.switched` event, and the failure handed back to the host.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { attachSupervisor, forgetSessionAttachments, installExecutorFallback } from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun, recordActiveExecutor } from '../../src/host/goal-supervisor/create'
import type { GuardState, ModelRoute } from '../../src/host/goal-supervisor/schema'

const roots: string[] = []
const sessions: string[] = []

afterEach(async () => {
  for (const sessionId of sessions.splice(0)) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const PRIMARY: ModelRoute = { provider: 'p1', model: 'm1' }
const FALLBACK: ModelRoute = { provider: 'p2', model: 'm2' }
/** Same route object the card's contract forwards verbatim (effort included). */
const FALLBACK_WITH_EFFORT: ModelRoute = { provider: 'p2', model: 'm2', reasoningEffort: 'low' }

interface AuditEvent {
  readonly type: string
  readonly from?: string
  readonly to?: string
  readonly reason?: string
  readonly step?: string
  readonly message?: string
}

interface Fired {
  readonly outcome: unknown
  readonly nextCalls: number
}

interface Mounted {
  readonly attached: Awaited<ReturnType<typeof attachSupervisor>>
  readonly selects: ModelRoute[]
  readonly goalCalls: Record<string, number>
  readonly handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  fire(input: { code: string; provider: string; turn?: number; step?: number }): Promise<Fired>
  state(): Promise<GuardState>
  events(): Promise<AuditEvent[]>
}

async function workspace(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'guard-fallback-'))
  roots.push(cwd)
  return cwd
}

async function preparedWorkspace(input: {
  executor?: ModelRoute
  executorFallback?: ModelRoute
}): Promise<{ cwd: string; runId: string; root: string }> {
  const cwd = await workspace()
  const run = await prepareGuardRun(cwd, {
    goal: '把执行断流修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 状态落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    ...(input.executor === undefined ? {} : { executor: input.executor }),
    ...(input.executorFallback === undefined ? {} : { executorFallback: input.executorFallback }),
  })
  return { cwd, runId: run.runId, root: run.root }
}

async function eventsOf(root: string): Promise<AuditEvent[]> {
  const text = await readFile(join(root, 'state.jsonl'), 'utf8')
  const body = text.trim()
  return body === '' ? [] : body.split('\n').map(line => JSON.parse(line) as AuditEvent)
}

async function mounted(cwd: string, runId: string, root: string): Promise<Mounted> {
  const sessionId = `session-fallback-${runId}`
  sessions.push(sessionId)
  const handlers: Record<string, (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>> = {}
  const selects: ModelRoute[] = []
  const goalCalls: Record<string, number> = { get: 0, create: 0, edit: 0, complete: 0, block: 0, resume: 0 }
  const agent = {
    id: sessionId,
    model: { select: (selection: ModelRoute) => { selects.push(selection) } },
  }
  const agentCtx = {
    get: () => undefined,
    on: (name: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
      handlers[name] = handler
    },
  }
  const ctx = {
    get(name: string) {
      if (name !== 'goals') return undefined
      // An automatic model switch must never pause, complete or block the goal:
      // every goal-service call is counted so a regression cannot hide.
      return {
        get: () => { goalCalls.get += 1; return undefined },
        create: () => { goalCalls.create += 1 },
        edit: () => { goalCalls.edit += 1; return undefined },
        complete: () => { goalCalls.complete += 1 },
        block: () => { goalCalls.block += 1 },
        resume: () => { goalCalls.resume += 1 },
      }
    },
  }
  const attached = await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId,
    cwd,
  })
  const handler = handlers['agent/request-error']
  return {
    attached,
    selects,
    goalCalls,
    handler: handler as Mounted['handler'],
    async fire(input) {
      assert.equal(typeof handler, 'function', 'attachSupervisor must register an agent/request-error listener')
      let nextCalls = 0
      const outcome = await handler!(
        {
          agent,
          turn: input.turn ?? 1,
          step: input.step ?? 1,
          provider: input.provider,
          failure: { code: input.code, message: `${input.code} from ${input.provider}` },
          retryPolicy: undefined,
          signal: new AbortController().signal,
        },
        async () => { nextCalls += 1; return undefined },
      )
      return { outcome, nextCalls }
    },
    async state() {
      return JSON.parse(await readFile(join(root, 'tasks.json'), 'utf8')) as GuardState
    },
    async events() {
      return await eventsOf(root)
    },
  }
}

describe('goal-supervisor executor fallback', () => {
  test('auto-switches to executorFallback on RATE_LIMIT and retries the failed step', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK_WITH_EFFORT })
    const mount = await mounted(cwd, runId, root)

    const fired = await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 1, step: 1 })

    // The host retries the SAME step: returning `{kind:'retry'}` instead of
    // `next()` is what keeps the failure from becoming terminal (and the goal
    // from being disarmed).
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0)
    assert.deepEqual(mount.selects, [FALLBACK_WITH_EFFORT])

    const state = await mount.state()
    assert.deepEqual(state.activeExecutor, FALLBACK_WITH_EFFORT)
    assert.equal(state.status, 'active')

    const switched = (await mount.events()).filter(event => event.type === 'executor.switched')
    assert.equal(switched.length, 1)
    assert.equal(switched[0]?.from, 'p1/m1')
    assert.equal(switched[0]?.to, 'p2/m2 (low)')
    assert.match(switched[0]?.reason ?? '', /自动回退：RATE_LIMIT/)
    // The human-readable page is regenerated from the ledger in the same commit.
    assert.match(await readFile(join(root, 'TASKS.md'), 'utf8'), /当前执行模型：`p2\/m2（推理：low）`/)

    assert.deepEqual(mount.goalCalls, { get: 0, create: 0, edit: 0, complete: 0, block: 0, resume: 0 })
  })

  test('auto-switches on HTTP_503 as well', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    const mount = await mounted(cwd, runId, root)
    const fired = await mount.fire({ code: 'HTTP_503', provider: 'p1', turn: 1, step: 1 })
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0)
    assert.deepEqual(mount.selects, [FALLBACK])
    assert.match((await mount.events()).find(event => event.type === 'executor.switched')?.reason ?? '', /HTTP_503/)
  })

  test('auto-switches on TIMEOUT as well', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    const mount = await mounted(cwd, runId, root)
    const fired = await mount.fire({ code: 'TIMEOUT', provider: 'p1', turn: 3, step: 2 })
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.deepEqual(mount.selects, [FALLBACK])
    assert.equal((await mount.state()).activeExecutor?.provider, 'p2')
  })

  test('stays put when the fallback route itself fails (no ping-pong)', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    // The session already runs on the fallback route.
    await recordActiveExecutor(cwd, runId, FALLBACK)
    const mount = await mounted(cwd, runId, root)
    const fired = await mount.fire({ code: 'RATE_LIMIT', provider: 'p2', turn: 1, step: 1 })
    assert.equal(fired.nextCalls, 1, 'the failure goes back to the host instead of a second switch')
    assert.deepEqual(fired.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    assert.equal((await mount.events()).filter(event => event.type === 'executor.switched').length, 0)
    // The refusal is still auditable with the structured code.
    const audit = (await mount.events()).filter(event => event.type === 'setup.failed' && event.step === 'executor-fallback')
    assert.equal(audit.length, 1)
    assert.match(audit[0]?.message ?? '', /RATE_LIMIT/)
    assert.match(audit[0]?.message ?? '', /回退路由/)
  })

  test('never switches for AUTH or INVALID_REQUEST', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    const mount = await mounted(cwd, runId, root)
    const auth = await mount.fire({ code: 'AUTH', provider: 'p1', turn: 1, step: 1 })
    const invalid = await mount.fire({ code: 'INVALID_REQUEST', provider: 'p1', turn: 1, step: 2 })
    assert.equal(auth.nextCalls, 1)
    assert.equal(invalid.nextCalls, 1)
    assert.equal(auth.outcome, undefined)
    assert.equal(invalid.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    assert.equal((await mount.events()).filter(event => event.type === 'executor.switched').length, 0)
    const audit = (await mount.events()).filter(event => event.type === 'setup.failed' && event.step === 'executor-fallback')
    assert.equal(audit.length, 2)
    assert.match(audit[0]?.message ?? '', /AUTH/)
    assert.match(audit[1]?.message ?? '', /INVALID_REQUEST/)
  })

  test('same-provider QUOTA does not switch, cross-provider QUOTA does', async () => {
    const same = await preparedWorkspace({ executor: PRIMARY, executorFallback: { provider: 'p1', model: 'm2' } })
    const sameMount = await mounted(same.cwd, same.runId, same.root)
    const sameFired = await sameMount.fire({ code: 'QUOTA', provider: 'p1', turn: 1, step: 1 })
    assert.equal(sameFired.nextCalls, 1, 'another model on the same exhausted account cannot help')
    assert.deepEqual(sameMount.selects, [])

    const cross = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    const crossMount = await mounted(cross.cwd, cross.runId, cross.root)
    const crossFired = await crossMount.fire({ code: 'QUOTA', provider: 'p1', turn: 1, step: 1 })
    assert.deepEqual(crossFired.outcome, { kind: 'retry' })
    assert.deepEqual(crossMount.selects, [FALLBACK])
  })

  test('switches at most once per turn+step (no hot retry loop)', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    const mount = await mounted(cwd, runId, root)
    await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 2, step: 3 })
    assert.equal(mount.selects.length, 1)

    // Rewind ONLY the recorded route, so the second attempt is refused by the
    // per-step cap rather than by the already-on-the-fallback-route check.
    const rewound: GuardState = { ...(await mount.state()), activeExecutor: PRIMARY }
    await writeFile(join(root, 'tasks.json'), `${JSON.stringify(rewound, null, 2)}\n`, 'utf8')
    await mount.attached.refresh()

    const again = await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 2, step: 3 })
    assert.equal(again.nextCalls, 1)
    assert.equal(mount.selects.length, 1, 'the same step is never switched twice')

    // A LATER step may switch again: the cap is per step, not per run.
    const laterStep = await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 2, step: 4 })
    assert.deepEqual(laterStep.outcome, { kind: 'retry' })
    assert.equal(mount.selects.length, 2)
  })

  test('without a configured fallback the listener is inert', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY })
    const mount = await mounted(cwd, runId, root)
    const before = await mount.events()
    const fired = await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 1, step: 1 })
    assert.equal(fired.nextCalls, 1)
    assert.deepEqual(fired.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    assert.equal((await mount.events()).length, before.length, 'not even an audit line: zero side effects')
  })


  test('a completed run stands down instead of re-routing a follow-up turn', async () => {
    const { cwd, runId, root } = await preparedWorkspace({ executor: PRIMARY, executorFallback: FALLBACK })
    // The run finished; the session stays open for follow-up conversation.
    const finished: GuardState = { ...(JSON.parse(await readFile(join(root, 'tasks.json'), 'utf8')) as GuardState), status: 'completed' }
    await writeFile(join(root, 'tasks.json'), `${JSON.stringify(finished, null, 2)}\n`, 'utf8')
    const mount = await mounted(cwd, runId, root)

    const fired = await mount.fire({ code: 'RATE_LIMIT', provider: 'p1', turn: 1, step: 1 })

    assert.equal(fired.nextCalls, 1, 'the failure is the host\'s, exactly as before this card')
    assert.deepEqual(fired.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    assert.equal((await mount.events()).filter(event => event.type === 'executor.switched').length, 0)
    const audit = (await mount.events()).filter(event => event.type === 'setup.failed' && event.step === 'executor-fallback')
    assert.equal(audit.length, 1)
    assert.match(audit[0]?.message ?? '', /run 非 active/)
  })

  test('installExecutorFallback is the reusable seam the L1 attach will call', async () => {
    const handlers: Record<string, (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>> = {}
    const selects: ModelRoute[] = []
    const records: { from?: ModelRoute; to: ModelRoute; reason: string }[] = []
    installExecutorFallback(
      { on: (name: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => { handlers[name] = handler } } as never,
      { id: 'l1-session', model: { select: (selection: ModelRoute) => { selects.push(selection) } } } as never,
      {
        fallback: () => ({ provider: 'p3', model: 'm3' }),
        current: () => ({ provider: 'p1', model: 'm1' }),
        record: async (input) => { records.push({ from: input.from, to: input.to, reason: input.reason }) },
      },
    )
    const handler = handlers['agent/request-error']
    assert.equal(typeof handler, 'function')
    const outcome = await handler!({ provider: 'p1', turn: 1, step: 1, failure: { code: 'SERVER' } }, async () => undefined)
    assert.deepEqual(outcome, { kind: 'retry' })
    assert.deepEqual(selects, [{ provider: 'p3', model: 'm3' }])
    assert.equal(records.length, 1)
    assert.equal(records[0]?.from?.provider, 'p1')
    assert.equal(records[0]?.to.provider, 'p3')
    assert.match(records[0]?.reason ?? '', /SERVER/)
  })
})

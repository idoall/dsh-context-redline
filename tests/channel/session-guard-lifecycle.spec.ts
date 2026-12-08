// U15 · M1+M2 贯通：`watchSessionGuards` 统一接管 L1 / L2 冷启恢复。
//
// What this file pins, and why each assertion is worth a test:
//   - a process restart re-fires `agent/created` for an L1 rule session; the
//     frozen card and the executor-fallback listener must come back from the
//     plugin-data card alone. v2 deleted the Side-Eval controller and the
//     turn-stopping pull-back, so an L1 mount is exactly { anchor, surface,
//     agent, detach } plus the card and the goal-only tool guard;
//   - `anchor.start` must persist that card AFTER the session exists, with a
//     `goalHash` equal to `buildAnchorRecord`'s, so a later restart can match it;
//   - an L2 run always wins over an L1 card for the same session id (one mount,
//     never two), a completed run never re-arms interception, a corrupt card is
//     skipped without being overwritten, and a failed card write still leaves a
//     created session plus a visible failure record;
//   - an ordinary session pays for none of it: no prompt surface, no listener,
//     no L1 anchor read and no extra harness-home access.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'
import { buildAnchorRecord, createRedlineAnchorStore } from '../../src/host/redline-anchor-store'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  attachedL1For, attachedSupervisorFor, forgetSessionAttachments,
  watchGoalSupervisors, watchSessionGuards,
} from '../../src/host/goal-supervisor/attach'

const plugin = { name, inject, apply } as never
const homes: string[] = []
const workspaces: string[] = []

afterEach(() => {
  for (const id of ['session-anchor-u15-l1', 'session-anchor-u15-l1-context', 'session-anchor-u15-both',
    'session-anchor-u15-corrupt', 'session-anchor-u15-fallback', 'session-anchor-u15-off',
    'session-anchor-u15-guard-cold', 'session-anchor-u15-guard-off', 'u15-l2-guard', 'session-ordinary-u15-guard']) {
    forgetSessionAttachments(id)
  }
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function homeDir(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'u15-home-'))
  homes.push(dir)
  return dir
}

async function workspaceDir(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'u15-ws-'))
  workspaces.push(dir)
  return dir
}

/** The harness home as the plugin's services expose it. */
function homeCtx(home: string) {
  const calls: string[][] = []
  const ctx = {
    calls,
    get(name: string) {
      if (name !== 'dshHomePath') return undefined
      return (...segments: string[]) => {
        calls.push(segments)
        return join(home, ...segments)
      }
    },
  }
  return ctx
}

interface Contribution {
  readonly name: string
  readonly order: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface AgentCtxHarness {
  readonly contributions: Contribution[]
  readonly sections: Contribution[]
  readonly contexts: Contribution[]
  readonly hooks: Record<string, ((...args: unknown[]) => unknown)[]>
  /** Every `tools.guard` callback this ctx received (L1 must install exactly one). */
  readonly guards: ((exec: Record<string, unknown>) => string | undefined)[]
  readonly offs: string[]
  readonly gets: string[]
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (...args: unknown[]) => unknown): unknown }
}

/** One agent ctx: captures prompt contributions and every host hook. */
function agentCtxHarness(
  surfaces: { section?: boolean, context?: boolean, tools?: boolean } = { section: true, context: true },
): AgentCtxHarness {
  const contributions: Contribution[] = []
  const sections: Contribution[] = []
  const contexts: Contribution[] = []
  const hooks: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const guards: ((exec: Record<string, unknown>) => string | undefined)[] = []
  const offs: string[] = []
  const gets: string[] = []
  const systemPrompt = {
    ...(surfaces.section === true
      ? { section: (input: Contribution) => { sections.push(input); return () => { offs.push('section') } } }
      : {}),
    ...(surfaces.context === true
      ? { context: (input: Contribution) => { contexts.push(input); return () => { offs.push('context') } } }
      : {}),
  }
  const tools = surfaces.tools === true
    ? {
      guard(fn: (exec: Record<string, unknown>) => string | undefined) {
        guards.push(fn)
        return () => { offs.push('tools') }
      },
    }
    : undefined
  const ctx = {
    get(name: string) {
      gets.push(name)
      if (name === 'systemPrompt') return systemPrompt
      if (name === 'tools') return tools
      return undefined
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      hooks[event] = [...(hooks[event] ?? []), handler]
      return () => { offs.push(event) }
    },
  }
  return { contributions, sections, contexts, hooks, guards, offs, gets, ctx }
}

interface WatcherHarness {
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>): unknown }
  readonly created: ((payload: { agent: unknown }) => void | Promise<void>)[]
  readonly disposed: ((payload: { agent: unknown }) => void | Promise<void>)[]
}

function watcherHarness(services: Record<string, unknown>): WatcherHarness {
  const created: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
  const disposed: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
  const ctx = {
    get(name: string) { return services[name] },
    on(event: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
      if (event === 'agent/created') created.push(handler)
      if (event === 'agent/disposed') disposed.push(handler)
    },
  }
  return { ctx, created, disposed }
}

function textOf(contribution: Contribution): string {
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

async function writeL1Card(home: string, sessionId: string, cwd: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const store = createRedlineAnchorStore(homeCtx(home))
  const record = buildAnchorRecord({
    sessionId,
    goal: '保持深色模式改造不漂移',
    acceptance: '375/430 无横向溢出；深色对比度达标',
    discipline: '出错先修正并复验，再继续原目标',
    cwd,
    now: 1_700_000_000_000,
    ...overrides,
  })
  await store.write(record)
  return join(store.directory, sessionId + '.json')
}

describe('L1 cold start recovery (U15)', () => {
  test('re-mounts the frozen card and the request-error listener from the anchor card', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-l1'
    await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness()
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    assert.equal(watcher.created.length, 1)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })

    assert.deepEqual({
      sections: agent.sections.length,
      contexts: agent.contexts.length,
      requestErrors: agent.hooks['agent/request-error']?.length ?? 0,
    }, {
      sections: 1,
      contexts: 0,
      requestErrors: 1,
    })
    // v2 deleted the Side-Eval controller and its turn-stopping pull-back: an L1
    // session must not pay for either of them.
    assert.equal(agent.hooks['session/event'], undefined, 'no Side-Eval event listener')
    assert.equal(agent.hooks['agent/turn-stopping'], undefined, 'no turn-stopping pull-back')
    // The exported face is the four-field one; `controller` is gone.
    assert.deepEqual(Object.keys(attachedL1For(sessionId) ?? {}).sort(), ['agent', 'anchor', 'detach', 'surface'])
    const card = agent.sections[0]!
    assert.equal(card.name, RUNTIME_ANCHOR_NAME)
    assert.equal(card.order, RUNTIME_ANCHOR_ORDER)
    assert.equal(card.interpolate, false)
    assert.match(textOf(card), /^目标：保持深色模式改造不漂移/)
    assert.match(textOf(card), /验收：375\/430 无横向溢出；深色对比度达标/)
    assert.match(textOf(card), /纪律：出错先修正并复验，再继续原目标/)
  })

  test('falls back to a CONTEXT contribution when the host has no section face', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-l1-context'
    await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness({ context: true })
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    assert.equal(agent.sections.length, 0)
    assert.equal(agent.contexts.length, 1)
    assert.equal(agent.contexts[0]?.name, RUNTIME_ANCHOR_NAME)
    assert.equal(agent.contexts[0]?.required, true, 'a historical host still gets the card as a required context')
    assert.match(textOf(agent.contexts[0]!), /^目标：/)
    assert.equal(agent.hooks['session/event'], undefined, 'the context fallback installs no Side-Eval listener')
  })

  test('forgets the L1 listeners on agent/disposed', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-off'
    await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness()
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    assert.equal(agent.offs.length, 0, 'nothing is released while the session lives')
    watcher.disposed[0]!({ agent: { id: sessionId } })
    assert.deepEqual([...agent.offs].sort(), ['agent/request-error', 'section'])
  })

  test('re-routes one failed model request and persists activeExecutor onto the card', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-fallback'
    const cardPath = await writeL1Card(home, sessionId, cwd, {
      executorFallback: { provider: 'fallback-p', model: 'fallback-m', reasoningEffort: 'high' },
    })
    const agent = agentCtxHarness()
    const selects: { provider: string, model: string, reasoningEffort?: string }[] = []
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({
      agent: {
        id: sessionId,
        session: { header: { cwd } },
        ctx: agent.ctx,
        model: {
          select: (selection: { provider: string, model: string, reasoningEffort?: string }) => { selects.push(selection) },
          current: () => ({ provider: 'primary-p', model: 'primary-m' }),
        },
      },
    })
    const hook = agent.hooks['agent/request-error']?.[0]
    assert.equal(typeof hook, 'function')
    let nextCalls = 0
    const outcome = await hook!({ provider: 'primary-p', turn: 1, step: 1, failure: { code: 'RATE_LIMIT' } }, async () => { nextCalls += 1 })
    assert.deepEqual(outcome, { kind: 'retry' })
    assert.equal(nextCalls, 0)
    assert.deepEqual(selects, [{ provider: 'fallback-p', model: 'fallback-m', reasoningEffort: 'high' }])
    const persisted = JSON.parse(readFileSync(cardPath, 'utf8')) as { activeExecutor?: unknown, updatedAt: number, goalHash: string }
    assert.deepEqual(persisted.activeExecutor, { provider: 'fallback-p', model: 'fallback-m', reasoningEffort: 'high' })
    assert.ok(persisted.updatedAt >= 1_700_000_000_000)
  })
})


/**
 * The one hard rule L1 keeps (docs/21 §4.1): the model may not rewrite the
 * card it was created with. Everything else is a normal conversation.
 */
describe('L1 goal-only tool guard (U15 / docs/21 §4.1)', () => {
  test('cold start denies create_goal and every update_goal action, and allows normal tools', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-guard-cold'
    await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness({ tools: true })
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    assert.equal(agent.guards.length, 1, 'L1 installs exactly one tool guard')
    const guard = agent.guards[0]!
    assert.match(guard({ name: 'create_goal', arguments: { objective: '另一个目标' } }) ?? '', /L1 规则会话不允许自改目标/)
    for (const action of ['complete', 'edit', 'pause', 'blocked']) {
      assert.match(
        guard({ name: 'update_goal', arguments: { action } }) ?? '',
        /L1 规则会话不允许自改目标/,
        'update_goal(' + action + ') must be refused',
      )
    }
    // L1 is NOT a business-write guard: scope, shell and ledger writes stay allowed.
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/a.ts' } }), undefined)
    assert.equal(guard({ name: 'edit', arguments: { file_path: 'docs/x.md' } }), undefined)
    assert.equal(guard({ name: 'bash', arguments: { command: 'rm -rf build' } }), undefined)
    assert.equal(guard({ name: 'update_goal', arguments: { action: 'resume' } }), undefined)
    // Only this session is guarded; another agent's call passes untouched.
    assert.equal(guard({ name: 'create_goal', arguments: {}, agent: { id: 'someone-else' } }), undefined)
    assert.equal(guard({ name: 'create_goal', arguments: JSON.stringify({ objective: 'x' }) }) === undefined, false)
    forgetSessionAttachments(sessionId)
  })

  test('detach removes the guard and it stops intercepting', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-guard-off'
    await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness({ tools: true })
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    const guard = agent.guards[0]!
    assert.match(guard({ name: 'create_goal', arguments: {} }) ?? '', /L1 规则会话不允许自改目标/)
    forgetSessionAttachments(sessionId)
    assert.equal(guard({ name: 'create_goal', arguments: {} }), undefined, 'a released guard never denies again')
    assert.equal(agent.offs.includes('tools'), true, 'the host disposer is released')
  })

  test('first-creation mount installs the same goal-only guard', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-guard-live', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    const live = ops.liveCtxOf(sessionId)!
    assert.equal(live.guards.length, 1)
    const guard = live.guards[0]!
    assert.match(guard({ name: 'create_goal', arguments: { objective: 'x' } }) ?? '', /L1 规则会话不允许自改目标/)
    assert.match(guard({ name: 'update_goal', arguments: { action: 'complete' } }) ?? '', /L1 规则会话不允许自改目标/)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/a.ts' } }), undefined)
    forgetSessionAttachments(sessionId)
  })

  test('an ordinary session has no guard and L2 keeps its own guard', async () => {
    const cwd = await workspaceDir()
    const ordinary = agentCtxHarness({ tools: true })
    const watcher = watcherHarness({})
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({
      agent: { id: 'session-ordinary-u15-guard', session: { header: { cwd } }, ctx: ordinary.ctx },
    })
    assert.equal(ordinary.guards.length, 0, 'an ordinary session pays for no tool guard')

    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | src/a.ts',
      enforcement: 'enforce', scopes: { T1: ['src/**'] },
    })).runId
    const sessionId = 'u15-l2-guard'
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2))
    const l2 = agentCtxHarness({ tools: true })
    const l2Watcher = watcherHarness({})
    watchSessionGuards(l2Watcher.ctx as never)
    await l2Watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: l2.ctx } })
    assert.equal(l2.guards.length, 1, 'L2 still installs its own guard')
    const guard = l2.guards[0]!
    assert.match(guard({ name: 'create_goal', arguments: {} }) ?? '', /不要另建 goal/)
    assert.match(guard({ name: 'bash', arguments: { command: 'ls' } }) ?? '', /子会话/)
    assert.match(guard({ name: 'write', arguments: { file_path: 'tmp/x.md' } }) ?? '', /允许改动范围/)
    forgetSessionAttachments(sessionId)
  })
})

describe('L1 card persistence on anchor.start (U15)', () => {
  test('writes <dshHome>/dsh-context-redline/anchors/<sessionId>.json with the composed hash', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-persist', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    assert.ok(sessionId.startsWith('session-anchor-'))
    const file = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors', sessionId + '.json')
    assert.equal(existsSync(file), true, 'anchor.start must persist the L1 rule card')
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const expected = buildAnchorRecord({
      sessionId, goal: ANCHOR.goal, acceptance: ANCHOR.acceptance, discipline: ANCHOR.discipline, cwd: ops.cwd,
    })
    assert.equal(raw.version, 1)
    assert.equal(raw.sessionId, sessionId)
    assert.equal(raw.guardTier, 'side-eval')
    assert.equal(raw.goalHash, expected.goalHash, 'the stored hash must equal buildAnchorRecord\'s')
    assert.equal(raw.cwd, ops.cwd)
    assert.equal(raw.goal, expected.goal)
    assert.equal(raw.acceptance, expected.acceptance)
    assert.equal(raw.discipline, expected.discipline)
    // The card lives in plugin data only: the user's checkout stays untouched.
    assert.equal(existsSync(join(ops.cwd, 'docs', 'guard')), false)
  })
  test('guardTier=none leaves L0 pure: no card and no anchors directory', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR, guardTier: 'none' }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-l0', ...ANCHOR, guardTier: 'none',
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const anchors = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors')
    assert.equal(existsSync(join(anchors, String(started.sessionId) + '.json')), false)
    assert.equal(existsSync(anchors), false)
  })

  test('a failed card write still creates the session and leaves a visible failure record', async () => {
    const ops = await boot()
    // The anchors directory is a regular file: the atomic writer cannot mkdir it.
    mkdirSync(join(ops.home, REDLINE_DATA_DIR_NAME), { recursive: true })
    writeFileSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors'), 'occupied')
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const reply = await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-write-fail', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(reply.ok, true, JSON.stringify(reply))
    const started = value(reply)
    assert.equal(ops.creates.length, 1, 'the session is created even when the card cannot be stored')
    const failureLog = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchor-failures.jsonl')
    assert.equal(existsSync(failureLog), true, 'a failed card write must be visible')
    const line = JSON.parse(readFileSync(failureLog, 'utf8').trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
    assert.equal(line.sessionId, String(started.sessionId))
    assert.match(String(line.message ?? ''), /anchor/i)
  })
})

describe('L2 cold start regression and priority (U15)', () => {
  test('an L2 run still attaches, restores the frozen card and arms the goal', async () => {
    const cwd = await workspaceDir()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    const sessionId = 'u15-l2-cold'
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2))
    let created = 0
    const agent = agentCtxHarness()
    const watcher = watcherHarness({
      goals: { get: () => undefined, create: () => { created += 1 } },
      agents: { get: () => live },
    })
    const live = { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx }
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: live })
    // v2: the frozen card lives in the prompt section only; no per-step context.
    assert.deepEqual(agent.contexts, [])
    assert.deepEqual(agent.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.match(textOf(agent.sections[0]!), /^目标：把目标漂移修好/)
    assert.equal(agent.hooks['agent/turn-stopping']?.length ?? 0, 1)
    for (let tick = 0; tick < 100 && created === 0; tick += 1) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }
    assert.equal(created, 1, 'the cold start still arms the host goal')
    forgetSessionAttachments(sessionId)
  })

  test('L1 + L2 both hit: the L2 run wins and the L1 card is never mounted twice', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-both'
    const runId = (await prepareGuardRun(cwd, {
      goal: 'L2 的目标', acceptance: 'L2 验收', discipline: 'L2 纪律', tasks: 'T1 | 第一步 | 文件存在 | a.ts',
    })).runId
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2))
    const cardPath = await writeL1Card(home, sessionId, cwd)
    const agent = agentCtxHarness()
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    assert.equal(agent.sections.length, 1, 'exactly one frozen card')
    assert.match(textOf(agent.sections[0]!), /^目标：L2 的目标/)
    assert.deepEqual(agent.contexts, [], 'v2 has no per-step dynamic state block')
    assert.equal(agent.hooks['session/event']?.length ?? 0, 1, 'the L2 audit owns the session events')
    assert.equal(agent.hooks['agent/request-error']?.length ?? 0, 1)
    assert.equal(agent.hooks['agent/turn-stopping']?.length ?? 0, 1)
    assert.ok(existsSync(cardPath), 'the L1 card is left untouched, not deleted')
    forgetSessionAttachments(sessionId)
  })

  test('a completed L2 run re-attaches without re-arming interception', async () => {
    const cwd = await workspaceDir()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | a.ts',
      enforcement: 'enforce', scopes: { T1: ['src/**'] },
    })).runId
    const sessionId = 'u15-l2-done'
    const root = join(cwd, 'docs', 'guard', runId)
    const tasksPath = join(root, 'tasks.json')
    const state = JSON.parse(readFileSync(tasksPath, 'utf8')) as Record<string, unknown>
    writeFileSync(tasksPath, JSON.stringify({
      ...state, status: 'completed', activeTaskIds: [],
      tasks: (state.tasks as Record<string, unknown>[]).map(task => ({ ...task, status: 'DONE' })),
    }, null, 2))
    const metaPath = join(root, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, phase: 'completed', sessionId }, null, 2))
    const agent = agentCtxHarness()
    const steered: unknown[] = []
    const watcher = watcherHarness({})
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({
      agent: {
        id: sessionId, session: { header: { cwd } }, ctx: agent.ctx,
        steer: (message: unknown) => { steered.push(message) },
      },
    })
    const attached = attachedSupervisorFor(sessionId, runId)
    assert.ok(attached !== undefined, 'an existing run still mounts so its card can render')
    assert.equal(attached.checkTool({ name: 'bash', arguments: { command: 'ls' } }), undefined)
    assert.equal(attached.checkTool({ name: 'write', arguments: { file_path: 'tmp/x.ts' } }), undefined)
    assert.equal(attached.checkTool({ name: 'create_goal', arguments: { objective: 'next' } }), undefined)
    await agent.hooks['agent/turn-stopping']?.[0]?.({ turn: 2 })
    assert.deepEqual(steered, [], 'a completed run must never steer a follow-up turn')
    assert.equal(agent.hooks['agent/request-error']?.length ?? 0, 1, 'only the L2 listener exists')
    forgetSessionAttachments(sessionId)
  })
})

describe('negative paths (U15)', () => {
  test('an ordinary rule-free session registers nothing and adds no L1 anchor read', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-ordinary-u15'
    // A stray card under the ordinary id must never be adopted: the watcher only
    // asks the anchor store for ids this plugin mints.
    await writeL1Card(home, sessionId, cwd)
    const homePath = homeCtx(home)
    const agentGets: string[] = []
    const agentOns: string[] = []
    const agentCtx = {
      get(name: string) { agentGets.push(name); return undefined },
      on(event: string) { agentOns.push(event); return () => undefined },
    }
    const watcher = watcherHarness({ dshHomePath: homePath.get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agentCtx as never } })
    assert.equal(homePath.calls.length, 1, 'only the pre-existing L2 ledger scan reads the home')
    assert.deepEqual(agentGets, [], 'no prompt surface is read')
    assert.deepEqual(agentOns, [], 'no listener is registered')
    assert.equal(readdirSync(join(home, REDLINE_DATA_DIR_NAME)).includes('anchors'), true)
  })

  test('a corrupt anchor JSON is skipped and never overwritten', async () => {
    const home = await homeDir()
    const cwd = await workspaceDir()
    const sessionId = 'session-anchor-u15-corrupt'
    const file = await writeL1Card(home, sessionId, cwd)
    writeFileSync(file, '{ not json\n')
    const agent = agentCtxHarness()
    const watcher = watcherHarness({ dshHomePath: homeCtx(home).get('dshHomePath') })
    watchGoalSupervisors(watcher.ctx as never)
    await watcher.created[0]!({ agent: { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx } })
    assert.equal(agent.sections.length, 0)
    assert.equal(agent.contexts.length, 0)
    assert.deepEqual(agent.hooks, {}, 'a corrupt card mounts nothing at all')
    assert.equal(readFileSync(file, 'utf8'), '{ not json\n', 'a corrupt card is never silently replaced')
  })
})


describe('L1 first-creation runtime mount (U15 follow-up)', () => {
  test('anchor.start mounts the live runtime without re-registering the frozen card', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-live-mount', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    const live = ops.liveCtxOf(sessionId)
    assert.ok(live !== undefined, 'the plugin created a live agent with its own ctx')
    assert.deepEqual({
      sessionEvents: live.hooks['session/event']?.length ?? 0,
      requestErrors: live.hooks['agent/request-error']?.length ?? 0,
      turnStopping: live.hooks['agent/turn-stopping']?.length ?? 0,
    }, { sessionEvents: 0, requestErrors: 1, turnStopping: 0 }, 'v2 L1 mount = card + executor fallback only')
    const attached = attachedL1For(sessionId)
    assert.ok(attached !== undefined, 'the L1 card is mounted for the brand-new L1 session')
    assert.equal(attached.surface, 'none', 'the carrier already declared the card as a runtime context')
    assert.deepEqual(live.sections, [], 'no second frozen-card section on first creation')
    assert.deepEqual(live.contexts, [], 'the runtime mount does not declare the card either')
    forgetSessionAttachments(sessionId)
  })

  test('a following agent/created cold start reuses the mount instead of adding a second one', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-live-dedupe', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    const live = ops.liveCtxOf(sessionId)!
    const agent = ops.liveAgentOf(sessionId)!
    assert.equal(attachedL1For(sessionId)?.agent, agent)
    const created: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
    const homePath = (...segments: string[]): string => join(ops.home, ...segments)
    watchSessionGuards({
      get(name: string) {
        if (name === 'dshHomePath') return homePath
        if (name === 'agents') return { get: (id: string) => (id === sessionId ? agent : undefined) }
        return undefined
      },
      on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
        if (name === 'agent/created') created.push(handler)
      },
    } as never)
    await created[0]!({ agent })
    const attachment = attachedL1For(sessionId)
    assert.equal(attachment?.agent, agent, 'the same attachment is reused')
    assert.deepEqual({
      sessionEvents: live.hooks['session/event']?.length ?? 0,
      requestErrors: live.hooks['agent/request-error']?.length ?? 0,
      turnStopping: live.hooks['agent/turn-stopping']?.length ?? 0,
    }, { sessionEvents: 0, requestErrors: 1, turnStopping: 0 }, 'v2 L1 mount = card + executor fallback only')
    assert.deepEqual(live.sections, [], 'the cold-start branch must not add a section after a live mount')
    forgetSessionAttachments(sessionId)
  })

  test('guardTier=none never mounts the L1 runtime', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR, guardTier: 'none' }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-none-mount', ...ANCHOR, guardTier: 'none',
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    assert.equal(attachedL1For(sessionId), undefined)
    const live = ops.liveCtxOf(sessionId)!
    assert.deepEqual(live.hooks, {})
  })

  test('an L2 anchor.start (guardRunId) never mounts the L1 runtime', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...ANCHOR, tasks: 'T1 | 落盘 | 文件存在 | src/**',
    }))
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await ops.call({
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-l2-mount', ...ANCHOR,
      guardRunId: String(prepared.runId),
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    const sessionId = String(started.sessionId)
    assert.equal(attachedL1For(sessionId), undefined)
    assert.equal(existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors', sessionId + '.json')), false)
  })

  test('an invalid guardTier is a structured bad-request, not a silent historical start', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    for (const tier of ['L1', 'bogus', 2, null] as const) {
      const reply = await ops.call({
        op: 'anchor.start', sessionId: ops.sessionId, operationId: 'u15-anchor-op-bad-tier-' + String(tier), ...ANCHOR,
        guardTier: tier,
        snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
      })
      assert.equal(reply.ok, false, 'anchor.start accepted ' + JSON.stringify(tier))
      assert.equal((reply.error as { code: string }).code, REDLINE_ERROR.badRequest)
    }
    assert.equal(ops.creates.length, 0)
  })
})

// ── the real channel, for the persistence half of the contract ─────────────

const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'
const ANCHOR = {
  task: '把设置页改成深色模式，并补齐移动端断点。',
  goal: '把设置页改成深色模式',
  acceptance: '375/430 无横向溢出；深色对比度达标。',
  discipline: '出错时修正并复验，继续原目标。',
}

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

interface LiveAgent {
  readonly id: string
  readonly session: { readonly id: string, readonly header: { readonly cwd: string } }
  readonly options: Record<string, unknown>
  readonly ctx: unknown
  readonly inbox: { readonly nextTurn: unknown[], readonly nextStep: unknown[] }
  followup(message: unknown): void
}

interface ChannelOps {
  readonly ctx: Context
  readonly cwd: string
  readonly home: string
  readonly sessionId: string
  readonly creates: Record<string, unknown>[]
  /** The prompt/hook harness attached to the live agent this plugin created. */
  liveCtxOf(id: string): AgentCtxHarness | undefined
  liveAgentOf(id: string): LiveAgent | undefined
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

interface SurfaceEvent { readonly seq: number, readonly type: string, readonly data: Record<string, unknown> }

async function boot(): Promise<ChannelOps> {
  const home = mkdtempSync(join(tmpdir(), 'u15-channel-home-'))
  homes.push(home)
  const cwd = mkdtempSync(join(tmpdir(), 'u15-channel-ws-'))
  workspaces.push(cwd)
  const routes: { readonly path: string, fetch(request: Request): Promise<Response> }[] = []
  const creates: Record<string, unknown>[] = []
  const carrierAgents = new Map<string, LiveAgent>()
  const liveCtxs = new Map<string, AgentCtxHarness>()
  const carrierLogs = new Map<string, unknown[]>()
  const surface: SurfaceEvent[] = [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]
  const ctx = new Context()
  ctx.provide('connection', { fetch: { register(route: { readonly path: string, fetch(request: Request): Promise<Response> }) { routes.push(route); return () => {} } } })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string
  const notFound = (): Error => Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  ctx.provide('sessionQuery', {
    async listEvents(id: string) {
      if (id !== sessionId && !carrierAgents.has(id)) throw notFound()
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: 12, events: structuredClone(surface) }
    },
    async readSession(id: string) {
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
  })
  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'A' }] },
    async listModels(provider: string) { return [{ provider, id: 'model-a', name: 'A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return { provider, model, reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }
    },
    async prepareCall(config: Record<string, unknown>) {
      return { config: { ...config, temperature: 0 }, stream: async function* () { yield { type: 'text-delta', index: 0, text: '{}' } } }
    },
  })
  ctx.provide('agentPresets', {
    async resolve(preset: string) { return { id: preset } },
    async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
    presetForSession() { return 'preset-a' },
    composedPreset() { return 'preset-a' },
  })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    get(id: string) {
      return id === 'ws-1' ? { path: cwd, async attachSession() { /* accounted elsewhere */ } } : undefined
    },
    async create(path: string) { return { id: 'ws-new', path } },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  const systemPrompt = {
    context(contribution: Record<string, unknown>) { return () => { void contribution } },
    section(contribution: Record<string, unknown>) { return () => { void contribution } },
  }
  ctx.provide('systemPrompt', systemPrompt)
  const sourceAgent = {
    id: sessionId,
    session,
    ctx,
    options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }) },
  }
  ctx.provide('agents', {
    get(id: string) {
      if (id === sessionId) return sourceAgent
      return carrierAgents.get(id)
    },
    async create(options: Record<string, unknown>) {
      creates.push(options)
      const id = String(options.sessionId)
      // The real host hands the agent its own ctx, where `on(...)` dispatches the
      // turn hooks and `get('systemPrompt')` registers contributions. The harness
      // mirrors that surface so the L1 runtime mount is measurable.
      const liveCtx = agentCtxHarness({ tools: true })
      const agent: LiveAgent = {
        id,
        session: { id, header: { cwd } },
        options: options.agentOptions as Record<string, unknown>,
        ctx: liveCtx.ctx,
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: unknown) {
          carrierLogs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      carrierAgents.set(id, agent)
      liveCtxs.set(id, liveCtx)
      carrierLogs.set(id, [])
      const setup = options.setup as (agentCtx: unknown, agent: unknown) => Promise<void>
      await setup({ scope: 'carrier-created', systemPrompt }, agent)
      return { agent, async dispose() {} }
    },
    async resume() { throw new Error('this spec does not resume sessions') },
  })
  ctx.provide('workingDirectory', { get: () => undefined, async set() { return undefined } })
  ctx.provide('goals', { get: () => undefined, create() { return undefined }, resume() { return undefined } })
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true
  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the channel registered its namespaced route')
  return {
    ctx, cwd, home, sessionId, creates,
    liveCtxOf(id: string) { return liveCtxs.get(id) },
    liveAgentOf(id: string) { return carrierAgents.get(id) },
    async call(body: Record<string, unknown>) {
      const response = await channel.fetch(new Request('http://dsh.test' + REDLINE_CHANNEL_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
  }
}

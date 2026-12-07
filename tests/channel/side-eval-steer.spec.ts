import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { scaledTimeout } from '../shared/test-budget'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  attachSupervisor,
  forgetSessionAttachments,
  installL1TurnStopping,
  type AttachedSupervisor,
} from '../../src/host/goal-supervisor/attach'
import { SideEvalController } from '../../src/host/goal-supervisor/side-eval'
import type { SideEvalEvent } from '../../src/host/goal-supervisor/side-eval'
import type { PrepareJudgeCall } from '../../src/host/goal-supervisor/judge-runtime'
import type { GuardState, GuardEvent, ProbeDef } from '../../src/host/goal-supervisor/schema'

const git = promisify(execFile)
const roots: string[] = []
const sessions: string[] = []

afterEach(async () => {
  for (const sessionId of sessions.splice(0)) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Commit the current tree so a later `git status` starts clean. */
async function commitAll(cwd: string, message: string): Promise<void> {
  await git('git', ['add', '-A'], { cwd })
  await git('git', ['-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-qm', message], { cwd })
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-steer-'))
  roots.push(root)
  return root
}

function sessionId(label: string): string {
  const id = `steer-${label}-${sessions.length}-${process.pid}`
  sessions.push(id)
  return id
}

// ─── event fixtures (the shapes `session/event` carries) ──────────────────────

type EventData = Record<string, unknown>

function eventOf(type: string, data: EventData = {}): EventData {
  return { type, seq: 1, time: 1_000, data }
}

function turnStart(turn = 1): EventData {
  return eventOf('turn/start', { turn })
}

function stepStart(step: number, turn = 1): EventData {
  return eventOf('step/start', { turn, step })
}

function assistant(text: string): EventData {
  return eventOf('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
}

function textOf(message: unknown): string {
  if (message === null || typeof message !== 'object') return ''
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const row = block as { type?: unknown; text?: unknown }
    if (row.type === 'text' && typeof row.text === 'string') parts.push(row.text)
  }
  return parts.join('\n')
}

function verdictOf(overrides: EventData = {}): string {
  return JSON.stringify({
    status: 'on_track',
    confidence: 'high',
    alignment: 'aligned',
    finding: '',
    nudge: '',
    ...overrides,
  })
}

function judgeLlm(body: string, counter?: { count: number }): { prepareCall: PrepareJudgeCall } {
  const prepareCall: PrepareJudgeCall = async (config) => {
    if (counter !== undefined) counter.count += 1
    return {
      config,
      stream: () => (async function* () {
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      })(),
    }
  }
  return { prepareCall }
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Poll a predicate so a fire-and-forget bypass call can settle deterministically.
 *
 * 默认预算是 3s 的**等待**，不是判定：慢机器 / CI 上它必须跟着测试预算一起放大，
 * 否则 vitest 的 `testTimeout` 还没到，这里的轮询先放弃（T2 期间这条用例真的因此
 * 红过一次）。基准仍写在这里，缩放交给 `scaledTimeout`。
 */
async function settle(predicate: () => boolean, timeoutMs = scaledTimeout(3_000)): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
}

// ─── L2 fixture ──────────────────────────────────────────────────────────────

type Handler = (...args: unknown[]) => unknown

interface L2Fixture {
  readonly cwd: string
  readonly runId: string
  readonly agent: Record<string, unknown>
  readonly handlers: Map<string, Handler[]>
  readonly steers: unknown[]
  readonly injects: unknown[]
  readonly attached: AttachedSupervisor
  readonly tasksPath: string
  readonly eventsPath: string
  fire(name: string, ...args: unknown[]): Promise<void>
  handler(name: string): Handler
  noteText(id: string): Promise<readFileText>
}

type readFileText = string

interface L2Options {
  readonly tasks: string
  readonly probes?: readonly ProbeDef[]
  readonly judge?: string
  readonly label?: string
  readonly onInject?: (message: unknown) => void
  /** Runs after `git init` and BEFORE the run is prepared (baseline capture). */
  readonly beforePrepare?: (cwd: string) => Promise<void>
  /** Replaces `agent.steer` (a throwing host, a bare test composition). */
  readonly steer?: (message: unknown) => void
  /** Replaces `agent.inject`. */
  readonly inject?: (message: unknown) => void
}

async function l2Fixture(options: L2Options): Promise<L2Fixture> {
  const cwd = await workspace()
  await git('git', ['init', '-q'], { cwd })
  await options.beforePrepare?.(cwd)
  const runId = (await prepareGuardRun(cwd, {
    goal: '把收尾拉回做到位',
    acceptance: '目标 spec 与 channel lane 通过',
    discipline: '真 TDD：先红灯后实现',
    tasks: options.tasks,
    ...(options.probes === undefined ? {} : { probes: options.probes }),
  })).runId
  const handlers = new Map<string, Handler[]>()
  const steers: unknown[] = []
  const injects: unknown[] = []
  const agent: Record<string, unknown> = {
    id: sessionId(options.label ?? 'l2'),
    options: { provider: 'p', model: 'm' },
    steer: options.steer ?? ((message: unknown) => { steers.push(message) }),
    inject: options.inject ?? ((message: unknown) => {
      injects.push(message)
      options.onInject?.(message)
    }),
  }
  const llm = options.judge === undefined ? undefined : judgeLlm(options.judge)
  const ctx = {
    get(name: string) {
      if (name === 'llm' && llm !== undefined) return llm
      return undefined
    },
  }
  const agentCtx = {
    get: () => undefined,
    on(name: string, handler: Handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
  }
  const attached = await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId,
    cwd,
  })
  const handler = (name: string): Handler => {
    const first = handlers.get(name)?.[0]
    assert.ok(first !== undefined, `no listener registered for ${name}`)
    return first
  }
  return {
    cwd,
    runId,
    agent,
    handlers,
    steers,
    injects,
    attached,
    tasksPath: join(cwd, 'docs', 'guard', runId, 'tasks.json'),
    eventsPath: join(cwd, 'docs', 'guard', runId, 'state.jsonl'),
    async fire(name: string, ...args: unknown[]): Promise<void> {
      for (const listener of handlers.get(name) ?? []) {
        await listener(...args)
      }
    },
    handler,
    async noteText(id: string): Promise<string> {
      return await readFile(join(cwd, 'docs', 'guard', runId, 'tasks', id, 'notes.md'), 'utf8')
    },
  }
}

async function stateOf(fixture: L2Fixture): Promise<GuardState> {
  return JSON.parse(await readFile(fixture.tasksPath, 'utf8')) as GuardState
}

async function eventsOf(fixture: L2Fixture): Promise<GuardEvent[]> {
  const text = await readFile(fixture.eventsPath, 'utf8')
  return text.trim().split('\n').map(line => JSON.parse(line) as GuardEvent)
}

/**
 * Wait until the ledger carries an event type.
 *
 * The controller appends through a fire-and-forget sink (`store.appendEvents`
 * failures are swallowed), so a test must poll the append-only file instead of
 * assuming the write landed with the delivery.
 */
async function waitForEvent(fixture: L2Fixture, type: string, timeoutMs = scaledTimeout(2_000)): Promise<GuardEvent[]> {
  const deadline = Date.now() + timeoutMs
  let events: GuardEvent[] = []
  while (Date.now() < deadline) {
    events = await eventsOf(fixture)
    if (events.some(event => event.type === type)) return events
    await delay(10)
  }
  return events
}

const FILE_PROBE: readonly ProbeDef[] = [
  { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true },
]

describe('side-eval steer · L2 closing pull-back', () => {
  test('a passed probe with scope changes and no completion claim steers the main line to write it', async () => {
    const fixture = await l2Fixture({ tasks: 'T1 | 落盘 | 文件存在 | src/**', probes: FILE_PROBE })
    await mkdir(join(fixture.cwd, 'src'), { recursive: true })
    // The probe passes and the task's own scope has really moved …
    await writeFile(join(fixture.cwd, 'src', 'a.ts'), 'export const ok = true\n')
    await writeFile(join(fixture.cwd, 'src', 'impl.ts'), 'export const more = 1\n')
    await fixture.fire('agent/turn-stopping', { agent: fixture.agent, turn: 1, signal: undefined })

    const state = await stateOf(fixture)
    assert.equal(state.tasks[0]?.probeResults.P1?.result, 'pass', 'the audit still runs the real probes')
    assert.equal(fixture.steers.length, 1, 'the empty turn is pulled back instead of ending')
    assert.match(textOf(fixture.steers[0]), /完成声明/)
    assert.match(textOf(fixture.steers[0]), /T1/)
  })

  test('a failing probe steers with the real probe output tail so the main line keeps fixing', async () => {
    const failing: ProbeDef[] = [{
      id: 'P1',
      taskId: 'T1',
      weight: 'light',
      spec: { kind: 'command', cmd: 'node', args: ['-e', 'console.error("test result: FAILED");process.exit(1)'] },
      enabled: true,
    }]
    const fixture = await l2Fixture({ tasks: 'T1 | 跑测试 | 测试通过 | src/**', probes: failing })
    await fixture.fire('agent/turn-stopping', { agent: fixture.agent, turn: 1, signal: undefined })

    const state = await stateOf(fixture)
    assert.equal(state.tasks[0]?.probeResults.P1?.result, 'fail')
    assert.equal(fixture.steers.length, 1, 'a failing probe must not wait for the next host round')
    assert.match(textOf(fixture.steers[0]), /test result: FAILED/, 'the steer carries the real probe tail')
    assert.match(textOf(fixture.steers[0]), /P1/)
  })

  test('a drifting bypass verdict is injected as a non-waking nudge and never steers', async () => {
    const fixture = await l2Fixture({
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      probes: FILE_PROBE,
      judge: verdictOf({ status: 'drifting', confidence: 'high', alignment: 'drifted', finding: '连续修改 docs/ 下的文件', nudge: '先补跑 tests/channel 再继续' }),
      label: 'inject',
    })
    const sessionEvent = fixture.handler('session/event')
    sessionEvent({ id: 'session' }, turnStart())
    for (let step = 1; step <= 24; step += 1) sessionEvent({ id: 'session' }, stepStart(step))
    await settle(() => fixture.injects.length > 0)

    assert.equal(fixture.injects.length, 1, 'exactly one nudge reaches the agent')
    const injected = fixture.injects[0]
    assert.ok(injected !== null && typeof injected === 'object')
    assert.match(textOf(injected), /^<supervisor_nudge>/)
    assert.match(textOf(injected), /先补跑 tests\/channel 再继续/)
    assert.equal(fixture.steers.length, 0, 'a bypass nudge never wakes the turn')
    // `inject` 是同步的，`side_eval.done` 是它之后的一次**异步落盘**：只等 inject 再读一次
    // 文件，是在赌磁盘 append 已经完成（高负载下真的赌输过，别处那条 skipped 用例早就
    // 用了 waitForEvent）。断言不变：done 必须出现，只是给它一个有界等待。
    const types = (await waitForEvent(fixture, 'side_eval.done')).map(item => item.type)
    assert.ok(types.includes('side_eval.done'), `expected side_eval.done in ${types.join(',')}`)
  })
})

describe('side-eval steer · L1 closing pull-back', () => {
  test('a closing completion claim that misses verification is steered in the same turn', async () => {
    const handlers = new Map<string, Handler[]>()
    const steers: unknown[] = []
    const recorded: unknown[] = []
    const agent = { id: 'l1-steer', steer: (message: unknown) => { steers.push(message) }, inject: () => undefined }
    const controller = new SideEvalController({
      llm: { prepareCall: judgeLlm(verdictOf({
        status: 'missing_verification',
        confidence: 'high',
        alignment: 'partial',
        finding: '结论写在 docs 里，channel lane 未复跑',
        nudge: '先补跑 tests/channel 再结案',
      })).prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: {
        goal: '把收尾拉回做到位',
        acceptance: '目标 spec 与 channel lane 通过',
        discipline: '真 TDD：先红灯后实现',
        goalHash: 'hash-u13-l1',
      },
      deliver: () => undefined,
      cooldownMs: 0,
    })
    installL1TurnStopping({
      agentCtx: {
        on(name: string, handler: Handler) {
          const list = handlers.get(name) ?? []
          list.push(handler)
          handlers.set(name, list)
        },
      },
      agent: agent as never,
      controller,
      onEvent: (event: unknown) => { recorded.push(event) },
    })
    controller.observe(turnStart())
    controller.observe(stepStart(1))
    controller.observe(assistant('本轮已完成全部验收，准备收尾结束。'))
    controller.observe(stepStart(2))

    const listener = handlers.get('agent/turn-stopping')?.[0]
    assert.ok(listener !== undefined, 'the L1 installer registers a turn-stopping listener')
    await listener({ agent, turn: 1, signal: undefined })
    assert.equal(steers.length, 1, 'a false completion claim is pulled back into the same turn')
    assert.match(textOf(steers[0]), /^<supervisor_steer>/)
    assert.match(textOf(steers[0]), /先补跑 tests\/channel 再结案/)
  })
})

// ─── L1 harness (closing pull-back without a ledger) ─────────────────────────

interface L1Options {
  readonly judge?: string
  readonly prepareCall?: PrepareJudgeCall
  readonly timeoutMs?: number
  readonly steerLimit?: number
}

interface L1Harness {
  readonly controller: SideEvalController
  readonly steers: unknown[]
  readonly injects: unknown[]
  readonly recorded: SideEvalEvent[]
  readonly calls: { count: number }
  fire(payload?: unknown): Promise<void>
  dispose(): void
}

function l1Harness(options: L1Options = {}): L1Harness {
  const handlers = new Map<string, Handler[]>()
  const steers: unknown[] = []
  const injects: unknown[] = []
  const recorded: SideEvalEvent[] = []
  const calls = { count: 0 }
  const prepareCall = options.prepareCall ?? judgeLlm(options.judge ?? verdictOf(), calls).prepareCall
  const controller = new SideEvalController({
    llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
    frozenCard: {
      goal: '把收尾拉回做到位',
      acceptance: '目标 spec 与 channel lane 通过',
      discipline: '真 TDD：先红灯后实现',
      goalHash: 'hash-u13-l1',
    },
    deliver: (message: string) => { injects.push(message) },
    onEvent: (event) => { recorded.push(event) },
    cooldownMs: 0,
  })
  const agent = {
    id: 'l1-steer',
    steer: (message: unknown) => { steers.push(message) },
    inject: () => undefined,
  }
  const dispose = installL1TurnStopping({
    agentCtx: {
      on(name: string, handler: Handler) {
        const list = handlers.get(name) ?? []
        list.push(handler)
        handlers.set(name, list)
      },
    },
    agent: agent as never,
    controller,
    onEvent: (event) => { recorded.push(event) },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.steerLimit === undefined ? {} : { steerLimit: options.steerLimit }),
  })
  return {
    controller,
    steers,
    injects,
    recorded,
    calls,
    async fire(payload: unknown = { agent, turn: 1, signal: undefined }): Promise<void> {
      for (const listener of handlers.get('agent/turn-stopping') ?? []) await listener(payload)
    },
    dispose() {
      dispose()
      controller.dispose()
    },
  }
}

/** A judge stream that only ends when its abort signal fires. */
const HUNG_STREAM: PrepareJudgeCall = async (config) => ({
  config,
  stream: (streamOptions: Record<string, unknown>) => (async function* () {
    const signal = streamOptions.signal
    await new Promise<void>((_resolve, reject) => {
      if (signal instanceof AbortSignal) {
        if (signal.aborted) { reject(new Error('aborted')); return }
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }
    })
  })(),
})

/** Activity that makes the L1 closing claim inspectable: one claim, two steps. */
function feedClosingClaim(controller: SideEvalController): void {
  controller.observe(turnStart())
  controller.observe(stepStart(1))
  controller.observe(assistant('本轮已完成全部验收，准备收尾结束。'))
  controller.observe(stepStart(2))
}

describe('side-eval steer · negatives', () => {
  test('the third steer in one turn is suppressed and a new turn restores the budget', async () => {
    const fixture = await l2Fixture({ tasks: 'T1 | 落盘 | 文件存在 | src/**', probes: FILE_PROBE, label: 'budget' })
    const firstTurn = { agent: fixture.agent, turn: 1, signal: undefined }
    await fixture.fire('agent/turn-stopping', firstTurn)
    await fixture.fire('agent/turn-stopping', firstTurn)
    assert.equal(fixture.steers.length, 2, 'two steers are the per-turn ceiling')
    // Fix the probe: this is exactly the condition that steers, but the budget is spent.
    await mkdir(join(fixture.cwd, 'src'), { recursive: true })
    await writeFile(join(fixture.cwd, 'src', 'a.ts'), 'export const ok = true\n')
    await fixture.fire('agent/turn-stopping', firstTurn)
    assert.equal(fixture.steers.length, 2, 'the third steer in the same turn is suppressed')
    // A new turn resets the budget through the payload's own turn number.
    await fixture.fire('agent/turn-stopping', { ...firstTurn, turn: 2 })
    assert.equal(fixture.steers.length, 3, 'the next turn steers again')
    assert.match(textOf(fixture.steers[2]), /完成声明/)
  })

  test('a passing probe on a clean tree with no claim never steers an empty turn', async () => {
    const fixture = await l2Fixture({
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      probes: FILE_PROBE,
      label: 'quiet',
      beforePrepare: async (cwd) => {
        await mkdir(join(cwd, 'src'), { recursive: true })
        await writeFile(join(cwd, 'src', 'a.ts'), 'export const ok = true\n')
        await commitAll(cwd, 'seed')
      },
    })
    await fixture.fire('agent/turn-stopping', { agent: fixture.agent, turn: 1, signal: undefined })
    const state = await stateOf(fixture)
    assert.equal(state.tasks[0]?.probeResults.P1?.result, 'pass', 'the probe really passes')
    assert.equal(fixture.steers.length, 0, 'an idle turn gets no lecture')
  })

  test('a hung closing evaluation is let through at its budget and recorded as skipped', async () => {
    const h = l1Harness({ timeoutMs: 40, prepareCall: HUNG_STREAM })
    feedClosingClaim(h.controller)
    const startedAt = Date.now()
    await h.fire()
    const elapsed = Date.now() - startedAt
    h.dispose()
    assert.ok(elapsed < 2_000, `the turn ended instead of waiting on the bypass (${elapsed}ms)`)
    assert.equal(h.steers.length, 0, 'a timed-out bypass never steers')
    assert.ok(
      h.recorded.some(event => event.type === 'side_eval.skipped' && event.reason === 'steer-timeout'),
      'the timeout is recorded instead of disappearing',
    )
    assert.equal(h.controller.evalUnavailableStreak, 0, 'a bypass outage never counts as evaluator unavailability')
  })

  test('on_track and low-confidence verdicts steer nothing and inject nothing', async () => {
    const onTrack = l1Harness({ judge: verdictOf({ status: 'on_track' }) })
    feedClosingClaim(onTrack.controller)
    await onTrack.fire()
    onTrack.dispose()
    assert.equal(onTrack.calls.count, 1, 'the closing evaluation really ran')
    assert.equal(onTrack.steers.length, 0, 'on_track never steers')
    assert.equal(onTrack.injects.length, 0, 'on_track never injects')

    const low = l1Harness({
      judge: verdictOf({ status: 'drifting', confidence: 'low', alignment: 'drifted', finding: '疑似漂移', nudge: '先确认目标再继续' }),
    })
    feedClosingClaim(low.controller)
    await low.fire()
    low.dispose()
    assert.equal(low.steers.length, 0, 'a low-confidence verdict never steers')
    assert.equal(low.injects.length, 0, 'a low-confidence verdict never injects')
  })

  test('a throwing steer does not stop the existing audit from recording the probes', async () => {
    const failing: ProbeDef[] = [{
      id: 'P1',
      taskId: 'T1',
      weight: 'light',
      spec: { kind: 'file_exists', path: 'src/a.ts' },
      enabled: true,
    }]
    const fixture = await l2Fixture({
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      probes: failing,
      label: 'throwing-steer',
      steer: () => { throw new Error('host refused the steer') },
    })
    await assert.doesNotReject(async () => {
      await fixture.fire('agent/turn-stopping', { agent: fixture.agent, turn: 1, signal: undefined })
    })
    const state = await stateOf(fixture)
    assert.equal(state.tasks[0]?.probeResults.P1?.result, 'fail', 'the audit still ran and recorded the real probe')
    assert.equal(fixture.steers.length, 0, 'the throwing steer never reaches the list it was recorded on')
  })

  test('a throwing inject is recorded as a skipped delivery and never blocks the turn', async () => {
    const fixture = await l2Fixture({
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      probes: FILE_PROBE,
      label: 'throwing-inject',
      judge: verdictOf({ status: 'drifting', confidence: 'high', alignment: 'drifted', finding: '偏离冻结目标', nudge: '回到 src/ 继续' }),
      inject: () => { throw new Error('inject exploded') },
    })
    const sessionEvent = fixture.handler('session/event')
    assert.doesNotThrow(() => {
      sessionEvent({ id: 'session' }, turnStart())
      for (let step = 1; step <= 24; step += 1) sessionEvent({ id: 'session' }, stepStart(step))
    })
    await fixture.attached.sideEval.flush()
    const ledger = await waitForEvent(fixture, 'side_eval.skipped')
    const types = ledger.map(item => item.type)
    assert.ok(types.includes('side_eval.skipped'), `expected side_eval.skipped in ${types.join(',')}`)
    assert.equal(fixture.steers.length, 0, 'a delivery failure never turns into a steer')
  })
})

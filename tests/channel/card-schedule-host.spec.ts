/**
 * 定时启动一张 Action Card —— Host 半边（`docs/29` R1–R13）。
 *
 * 这里走的是真实链路：卡片注册进假的 `actionCards` 服务（DSH 自己的注册表不在本仓库），
 * 点击照注册表的方式调用 kind 的 `act`；预检、`guard.prepare`、`anchor.plan`、
 * `anchor.start` 全是生产代码。只有「宿主服务」是假的：会话、模型目录、工作区、
 * 与 `sessionController.resolveAgent`。
 *
 * 判定表见 `docs/29` §一；每个 test 的名字都点名它守住的那一行。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { CARD_SCHEDULE_CANCEL_VERB } from '../../src/shared/redline-card-schedule'
import {
  SUPERVISED_HANDOFF_ACTION,
  supervisedHandoffDetailsSchema,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'
import {
  CARD_SCHEDULE_DIR_NAME,
  createCardScheduleStore,
  type CardScheduleRecord,
  type CardScheduleStore,
} from '../../src/host/redline-card-schedule-store'
import {
  cardSchedulerOf,
  createCardScheduler,
  fireCardSchedule,
  scheduleExamRefusalOf,
  scheduleNoticeOf,
} from '../../src/host/redline-card-schedule'
import {
  REDLINE_EXAM_ITEMS,
  REDLINE_EXAM_VERSION,
  examFingerprint,
  type ExamReport,
} from '../../src/shared/redline-exam'
import { pluginDataRunsRoot } from '../../src/host/goal-supervisor/run-location'
import { stableFingerprint } from '../../src/redline/manifest'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import SessionStore, { createSession } from '../helpers/session-store'

interface CapturedRoute {
  readonly path: string
  fetch(request: Request): Promise<Response>
}

interface CardDecision {
  readonly cardId: string
  readonly action: string
  readonly phase: string
  readonly data?: Record<string, unknown>
}

interface CapturedKind {
  readonly action: string
  readonly openPhases: readonly string[]
  readonly statusFields?: readonly string[]
  readonly verbs: Record<string, { readonly writes?: true }>
  readonly act: (
    agent: { readonly id: string; readonly session: unknown },
    proposal: { readonly cardId: string; readonly action: string; readonly details: SupervisedHandoffDetails },
    verb: string,
    payload: Record<string, unknown> | undefined,
  ) => Promise<{ readonly status: string; readonly decision?: CardDecision; readonly reason?: string }>
}

interface Ops {
  readonly ctx: Context
  readonly home: string
  readonly cwd: string
  readonly sessionId: string
  readonly kinds: CapturedKind[]
  readonly decisions: CardDecision[]
  readonly creates: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly agent: { readonly id: string; readonly session: unknown }
  setAgentLive(live: boolean): void
  setCreateFails(fails: boolean): void
  /** Make `sessionController.resolveAgent` throw a NON-missing error. */
  setActivateError(message: string | null): void
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const workspaces: string[] = []

const LABEL = '2026-12-12 00:30（UTC+08:00）'
const PAYLOAD = { strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }


afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function gitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'redline-sched-ws-'))
  workspaces.push(cwd)
  const git = (args: string[]): void => { execFileSync('git', args, { cwd }) }
  git(['init', '-q'])
  git(['config', 'user.email', 'g@test'])
  git(['config', 'user.name', 'g'])
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const x = 1\n')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  git(['add', '.'])
  git(['commit', '-qm', 'base'])
  return cwd
}

function detailsOf(over: Record<string, unknown> = {}): SupervisedHandoffDetails {
  const candidate = {
    firstTask: '先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码',
    goal: '把导出功能做成可验证的一条端到端切片',
    // 每个从句都要有机器锚点：`evidence/ 有报告` 没有可复核的锚点（斜杠后没有落点），
    // 体检第 2 项会判红。卡面验收因此写成命令 + 具体路径。
    acceptance: 'pnpm exec tsc --noEmit 退出码 0；src/export.csv 存在',
    discipline: '证据真实；不扩范围；状态以磁盘为准',
    // 体检 8 项是硬判：验收要带机器锚点、落点要在写域内、卡上要有成本量级。
    // 这三样都是**卡片内容**，不是测试旁路；缺任何一样，发车口都会按红灯拒绝。
    costEstimate: '约 5 万 tokens / 半天',
    tasks: [
      { id: 'T1', title: '导出切片', acceptance: ['src/export.csv 存在'], scope: ['src'] },
      { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码 0'], scope: ['src'], dependsOn: ['T1'] },
    ],
    probes: [{ taskId: 'T1', command: 'node --version' }],
    ...over,
  }
  const parsed = supervisedHandoffDetailsSchema.safeParse(candidate)
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  return parsed.success ? parsed.data : (undefined as never)
}


async function boot(): Promise<Ops> {
  const home = mkdtempSync(join(tmpdir(), 'redline-sched-home-'))
  homes.push(home)
  const cwd = gitRepo()
  const ctx = new Context()
  const kinds: CapturedKind[] = []
  const decisions: CardDecision[] = []
  const creates: Record<string, unknown>[] = []
  const followups: unknown[] = []

  ctx.provide('connection', { fetch: { register(route: CapturedRoute) { void route; return () => {} } } })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  ctx.provide('permissionPresets', {
    current() { return 'workspace-write' },
    set() { return undefined },
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)

  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string
  let agentLive = true
  let createFails = false
  let activateError: string | null = null
  const logs = new Map<string, unknown[]>([[sessionId, [] as unknown[]]])

  ctx.provide('sessionQuery', {
    async listEvents(id: string) {
      if (id !== sessionId) throw notFound()
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] }
    },
    async readSession(id: string) {
      const events = logs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: [...events] }
    },
  })
  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels(provider: string) { return [{ provider, id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
        inputModalities: ['text', 'image'],
      }
    },
  })
  ctx.provide('agentPresets', {
    presetForSession: () => 'standard',
    async resolve(preset: string) { return { id: preset } },
    async mount() { return { id: 'standard' } },
    composedPreset() { return 'standard' },
  })
  ctx.provide('workingDirectory', { get: () => undefined, async set() { return undefined } })
  const workspace = {
    id: 'ws-1',
    archivedSessionIds: [] as string[],
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    async create(path: string) { return { id: 'ws-1', path } },
    get(id: string) {
      return id === 'ws-1' ? { path: cwd, async attachSession() { return undefined } } : undefined
    },
  }
  ctx.provide('workspaceRegistry', workspace)
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', {
    context() { return () => {} },
    section() { return () => {} },
  })
  const sourceAgent = { id: sessionId, session, options: { provider: 'provider-a', model: 'model-a' } }
  ctx.provide('agents', {
    get(id: string) {
      if (!agentLive) return undefined
      return id === sessionId ? sourceAgent : undefined
    },
    async create(options: Record<string, unknown>) {
      if (createFails) throw new Error('the host refused to create this session')
      creates.push(options)
      const id = String(options.carrierId ?? options.sessionId)
      logs.set(id, [])
      const agent = {
        id,
        session: { id, header: { cwd: options.cwd } },
        options: options.agentOptions,
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: unknown) {
          followups.push(message)
          logs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      const setup = options.setup
      assert.equal(typeof setup, 'function')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)({ scope: 'card-created', systemPrompt: ctx.get('systemPrompt') }, agent)
      return { agent, async dispose() {} }
    },
    async resume() { throw new Error('the card never resumes an existing session in this spec') },
  })
  ctx.provide('sessionController', {
    async resolveAgent(id: string) {
      // R11's other failure shape: the session exists but cannot be opened.
      if (activateError !== null) throw new Error(activateError)
      if (workspace.archivedSessionIds.includes(id) || !agentLive) {
        return { error: Object.assign(new Error('missing'), { code: 'session/not-found' }) }
      }
      return id === sessionId ? { agent: sourceAgent } : { error: Object.assign(new Error('missing'), { code: 'session/not-found' }) }
    },
  })
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  ctx.provide('actionCards', {
    register(kind: CapturedKind) { kinds.push(kind); return () => {} },
    record(_agent: unknown, decision: CardDecision) { decisions.push(decision) },
    view() {
      const byCard: Record<string, CardDecision> = {}
      for (const decision of decisions) byCard[decision.cardId] = decision
      return { proposals: {}, decisions: byCard }
    },
  })

  await ctx.plugin(plugin, {} as never)
  assert.ok(kinds.length === 1, 'the card kind was registered through the optional inject')

  return {
    ctx,
    home,
    cwd,
    sessionId,
    kinds,
    decisions,
    creates,
    followups,
    agent: sourceAgent,
    setAgentLive(live: boolean) { agentLive = live },
    setCreateFails(fails: boolean) { createFails = fails },
    setActivateError(message: string | null) { activateError = message },
  }
}


function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

async function act(
  ops: Ops,
  verb: string,
  payload: Record<string, unknown> | undefined,
  options: { readonly cardId?: string; readonly details?: SupervisedHandoffDetails } = {},
) {
  const kind = ops.kinds[0]
  assert.ok(kind !== undefined)
  return await kind.act(ops.agent, {
    cardId: options.cardId ?? 'card-1',
    action: SUPERVISED_HANDOFF_ACTION,
    details: options.details ?? detailsOf(),
  }, verb, payload)
}

/** One legal one-shot time: an hour from now, rounded to whole seconds. */
function inAnHour(): string {
  return new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000).toISOString()
}

/** The nested click shape the card UI sends. */
function oncePayload(scheduledAt: string = inAnHour(), label: string = LABEL): Record<string, unknown> {
  return { ...PAYLOAD, schedule: { mode: 'once', scheduledAt, label } }
}

const schedulesDir = (ops: Ops): string => join(ops.home, REDLINE_DATA_DIR_NAME, CARD_SCHEDULE_DIR_NAME)

function records(ops: Ops): CardScheduleRecord[] {
  const dir = schedulesDir(ops)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(entry => entry.endsWith('.json'))
    .map(entry => JSON.parse(readFileSync(join(dir, entry), 'utf8')) as CardScheduleRecord)
}

interface TimerSpy {
  delayMs: number
  run: () => void
  unrefed: boolean
  cancelled: boolean
}

/** A scheduler on the SAME host context, with an injectable clock and timer. */
function testScheduler(ops: Ops, options: { now?: () => number; store?: () => CardScheduleStore } = {}) {
  cardSchedulerOf(ops.ctx)?.dispose()
  const timers: TimerSpy[] = []
  const scheduler = createCardScheduler(ops.ctx, {
    now: options.now ?? (() => Date.now()),
    ...(options.store === undefined ? {} : { store: options.store }),
    setTimer(delayMs: number, run: () => void) {
      const entry: TimerSpy = { delayMs, run, unrefed: false, cancelled: false }
      timers.push(entry)
      return {
        unref() { entry.unrefed = true },
        cancel() { entry.cancelled = true },
      }
    },
  })
  return { scheduler, timers }
}


describe('docs/29 R1 — 立即执行仍是今天那条路', () => {
  test('R1 no schedule keys: one session, one first message, no schedule record', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'launched')
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['launching', 'launched'])
    assert.equal(existsSync(schedulesDir(ops)), false, '立即执行绝不写排期记录')
  })

  test('R1 an explicit mode=immediate schedules nothing', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', { ...PAYLOAD, schedule: { mode: 'immediate' } })
    assert.equal(result.decision?.phase, 'launched')
    assert.equal(ops.creates.length, 1)
    assert.equal(existsSync(schedulesDir(ops)), false)
  })
})

describe('docs/29 R2/R3 — 排期不建会话', () => {
  test('R2 a green one-shot pre-flight writes exactly one frozen record and creates nothing', async () => {
    const ops = await boot()
    const scheduledAt = inAnHour()
    const result = await act(ops, 'launch', oncePayload(scheduledAt))
    assert.equal(result.status, 'settled', result.reason ?? '')
    assert.equal(result.decision?.phase, 'scheduled')

    const all = records(ops)
    assert.equal(all.length, 1)
    const record = all[0] as CardScheduleRecord
    assert.equal(record.state, 'pending')
    assert.equal(record.scheduledAt, scheduledAt)
    assert.equal(record.label, LABEL)
    assert.equal(record.sourceSessionId, ops.sessionId)
    assert.equal(record.workspaceId, 'ws-1')
    assert.equal(record.cwd, ops.cwd)
    assert.equal(record.cardId, 'card-1')
    assert.equal(record.attempt, 1)
    assert.equal(record.frozen.details.goal, detailsOf().goal)
    assert.equal(record.frozen.details.firstTask, detailsOf().firstTask)
    assert.match(record.frozen.snapshotFingerprint, /^[0-9a-f]{64}$/)
    assert.match(record.frozen.requestFingerprint, /^[0-9a-f]{64}$/)
    assert.equal(record.frozen.payload.dangerFullAccess, true)
    const serialized = JSON.stringify(record)
    assert.equal(serialized.includes('user/message'), false, '记录里绝不写会话内容')

    assert.equal(ops.creates.length, 0, 'R2 排期不建会话')
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'R12 run 目录只在到点时创建')
    // 排期只写一条决策：没有 launching，也没有第二个创建入口。
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['scheduled'])
  })

  test('R2 the decision data carries scheduleId / scheduledAt / label', async () => {
    const ops = await boot()
    const scheduledAt = inAnHour()
    const result = await act(ops, 'launch', oncePayload(scheduledAt))
    const data = result.decision?.data ?? {}
    assert.equal(typeof data.scheduleId, 'string')
    assert.equal(data.scheduleId, records(ops)[0]?.scheduleId)
    assert.equal(data.scheduledAt, scheduledAt)
    assert.equal(data.label, LABEL)
    assert.equal(typeof data.attempt, 'number')
  })

  test('R3 the same status sentence reaches the card and its status fields', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload())
    const notice = scheduleNoticeOf(LABEL)
    assert.equal(notice, '任务已改成定时启动，启动时间 · ' + LABEL)
    assert.equal(result.decision?.data?.notice, notice)
    const fields = ops.kinds[0]?.statusFields ?? []
    assert.ok(fields.includes('notice'), 'the sentence must reach the model as a status field')
    assert.ok(fields.includes('scheduledAt'))
    assert.equal(ops.followups.length, 0, 'never agent.followup (it would start a turn)')
    assert.equal(ops.creates.length, 0)
  })

  test('R2 the top-level click shape is accepted too', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', { ...PAYLOAD, mode: 'once', scheduledAt: inAnHour(), label: LABEL })
    assert.equal(result.decision?.phase, 'scheduled', result.reason ?? '')
    assert.equal(records(ops).length, 1)
    assert.equal(ops.creates.length, 0)
  })
})


describe('docs/29 R4/R5/R6 — 拒绝与占用', () => {
  test('R4 a past time is refused, nothing is written and the phase never moves', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload(new Date(Date.now() - 60_000).toISOString()))
    assert.equal(result.status, 'refused')
    assert.match(String(result.reason), /已过去/)
    assert.equal(records(ops).length, 0)
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.decisions.length, 0, '拒绝不是一次状态迁移')
  })

  test('R4 a time beyond 30 days is refused', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload(new Date(Date.now() + 40 * 86_400_000).toISOString()))
    assert.equal(result.status, 'refused')
    assert.match(String(result.reason), /30 天/)
    assert.equal(records(ops).length, 0)
  })

  test('R4 an unparseable time is refused instead of being guessed', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload('tomorrow morning'))
    assert.equal(result.status, 'refused')
    assert.equal(ops.decisions.length, 0)
    assert.equal(records(ops).length, 0)
  })

  test('R5 a second scheduling click is refused and keeps the first record', async () => {
    const ops = await boot()
    const first = await act(ops, 'launch', oncePayload())
    assert.equal(first.decision?.phase, 'scheduled')
    const second = await act(ops, 'launch', oncePayload())
    assert.equal(second.status, 'refused')
    assert.match(String(second.reason), /取消/)
    assert.equal(records(ops).length, 1)
    assert.equal(ops.creates.length, 0)
  })

  test('R6 a launch click while scheduled is refused and the card stays cancellable', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const launched = await act(ops, 'launch', PAYLOAD)
    assert.equal(launched.status, 'refused')
    assert.match(String(launched.reason), /取消排期/)
    assert.equal(ops.creates.length, 0)
    const open = ops.kinds[0]?.openPhases ?? []
    assert.ok(open.includes('scheduled'))
    assert.ok(open.includes('missed'))
    assert.ok(open.includes('launch-failed'))
    assert.equal(open.includes('cancelled'), false, 'cancelled is terminal')
  })
})

describe('docs/29 R7 — 取消', () => {
  test('R7 cancel deletes the record and lands on cancelled with nothing created', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    assert.equal(records(ops).length, 1)

    const cancelled = await act(ops, CARD_SCHEDULE_CANCEL_VERB, undefined)
    assert.equal(cancelled.status, 'settled')
    assert.equal(cancelled.decision?.phase, 'cancelled')
    assert.equal(records(ops).length, 0, '取消必须删记录，否则到点还会开')
    assert.equal(ops.creates.length, 0)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false)
  })

  test('R7 cancelling a card that was never scheduled is refused', async () => {
    const ops = await boot()
    const cancelled = await act(ops, CARD_SCHEDULE_CANCEL_VERB, undefined)
    assert.equal(cancelled.status, 'refused')
    assert.equal(ops.decisions.length, 0)
  })
})


describe('docs/29 R8/R10/R11 — 到点', () => {
  test('R8 firing creates the same deterministic session the click would', async () => {
    const ops = await boot()
    const scheduled = await act(ops, 'launch', oncePayload())
    const scheduleId = String(scheduled.decision?.data?.scheduleId)
    const attempt = Number(scheduled.decision?.data?.attempt)

    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()

    const after = records(ops)[0] as CardScheduleRecord
    assert.equal(after.state, 'fired')
    assert.equal(after.scheduleId, scheduleId)
    assert.equal(ops.creates.length, 1, 'exactly one conversation')
    assert.equal(ops.followups.length, 1)
    const launched = ops.decisions.at(-1)
    assert.equal(launched?.phase, 'launched')
    assert.equal(launched?.data?.scheduleId, scheduleId)
    assert.equal(launched?.data?.attempt, attempt, 'same attempt means the same operationId')
    const expected = 'session-anchor-' + stableFingerprint('handoff-' + stableFingerprint('card-1') + '-' + String(attempt)).slice(0, 24)
    assert.equal(String(launched?.data?.sessionId), expected, 'the frozen operationId is the one that creates')
  })

  test('R12 the run directory appears only at the firing moment', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'R12: 排期时不建 run')
    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), true, 'R12: 到点才建 run')
    const runId = String(ops.decisions.at(-1)?.data?.runId)
    assert.ok(existsSync(join(pluginDataRunsRoot(ops.home), runId)))
  })

  test('R9 an archived source session marks the record missed and creates nothing', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const registry = ops.ctx.get('workspaceRegistry') as { archivedSessionIds: string[] }
    registry.archivedSessionIds.push(ops.sessionId)
    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()
    assert.equal((records(ops)[0] as CardScheduleRecord).state, 'missed')
    assert.equal(ops.creates.length, 0, 'R9: 归档的源会话不创建新会话')
  })

  test('R10 an expired pending record at startup is marked missed and never caught up', async () => {
    const ops = await boot()
    const store = createCardScheduleStore(ops.ctx)
    const created = await store.create({
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      label: LABEL,
      sourceSessionId: ops.sessionId,
      workspaceId: 'ws-1',
      cwd: ops.cwd,
      cardId: 'card-1',
      attempt: 1,
      frozen: {
        details: detailsOf(),
        payload: PAYLOAD as never,
        snapshotFingerprint: 'a'.repeat(64),
        requestFingerprint: 'b'.repeat(64),
        carryInDigests: [],
      },
    })
    const { scheduler } = testScheduler(ops)
    await scheduler.start()
    const after = await store.read(created.scheduleId)
    assert.equal(after?.state, 'missed')
    assert.equal(ops.creates.length, 0, 'R10: 宿主没在 T 时运行就不补跑')
    assert.equal(ops.decisions.at(-1)?.phase, 'missed')
  })

  test('R11 a leftover firing record is retried once with the same operationId', async () => {
    const ops = await boot()
    const scheduled = await act(ops, 'launch', oncePayload())
    const scheduleId = String(scheduled.decision?.data?.scheduleId)
    const store = createCardScheduleStore(ops.ctx)
    await store.update(scheduleId, { state: 'firing' })
    const { scheduler } = testScheduler(ops)
    await scheduler.start()
    assert.equal((await store.read(scheduleId))?.state, 'fired')
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.decisions.at(-1)?.phase, 'launched')
    assert.equal(ops.decisions.at(-1)?.data?.attempt, scheduled.decision?.data?.attempt)
  })

  test('R11 a retry that still fails lands on launch-failed with the readable reason', async () => {
    const ops = await boot()
    const scheduled = await act(ops, 'launch', oncePayload())
    const scheduleId = String(scheduled.decision?.data?.scheduleId)
    const store = createCardScheduleStore(ops.ctx)
    await store.update(scheduleId, { state: 'firing' })
    ops.setCreateFails(true)
    const { scheduler } = testScheduler(ops)
    await scheduler.start()
    assert.equal((await store.read(scheduleId))?.state, 'failed')
    const failed = ops.decisions.at(-1)
    assert.equal(failed?.phase, 'launch-failed')
    assert.match(String(failed?.data?.error), /refused to create this session/)
    assert.equal(failed?.data?.scheduleId, scheduleId)
  })

  test('a fired record is never fired twice', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()
    await scheduler.tick()
    assert.equal(ops.creates.length, 1)
  })
})


describe('docs/29 R13 — 重启后重新 arm', () => {
  test('R13 startup arms one unref-ed timer for the next pending record and dispose clears it', async () => {
    const ops = await boot()
    const at = Date.now() + 3_600_000
    await act(ops, 'launch', oncePayload(new Date(at).toISOString()))
    const { scheduler, timers } = testScheduler(ops, { now: () => at - 3_600_000 })
    await scheduler.start()
    assert.equal(timers.length, 1, 'one timer for the earliest pending record')
    const entry = timers[0] as TimerSpy
    assert.equal(entry.cancelled, false)
    assert.equal(entry.unrefed, true, 'unref: the host may exit while a schedule waits')
    assert.ok(entry.delayMs > 0 && entry.delayMs <= 3_600_000)
    scheduler.dispose()
    assert.equal(entry.cancelled, true)
    scheduler.dispose()
  })

  test('R13 nothing pending arms nothing', async () => {
    const ops = await boot()
    const { scheduler, timers } = testScheduler(ops)
    await scheduler.start()
    assert.equal(timers.length, 0)
  })

  test('R13 a scheduling click re-arms the running timer without a restart', async () => {
    const ops = await boot()
    const { timers } = testScheduler(ops)
    await act(ops, 'launch', oncePayload())
    for (let i = 0; i < 100 && timers.length === 0; i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10) })
    }
    assert.equal(timers.length, 1, 'the record must reach the clock through the card click')
    assert.ok((timers[0] as TimerSpy).delayMs > 0)
  })

  test('R13 the plugin arms its own scheduler at apply time', async () => {
    const ops = await boot()
    assert.ok(cardSchedulerOf(ops.ctx) !== undefined, 'apply() must arm the schedule watcher')
  })
})
describe('docs/29 复核 — A/B/C/D/E 与冻结指纹', () => {
  test('A R6 的拒绝语不再指向取消之后不存在的「立即执行」', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const launched = await act(ops, 'launch', PAYLOAD)
    assert.equal(launched.status, 'refused')
    const reason = String(launched.reason)
    assert.match(reason, /取消排期会终止这次定时/)
    assert.match(reason, /在新对话中分支/)
    assert.equal(reason.includes('立即执行'), false, '取消后是 cancelled 终态，没有「立即执行」可点')
    assert.equal(ops.creates.length, 0)
  })

  test('B 源会话激活抛非 missing 错：记录 failed、卡片 launch-failed、下一 tick 不再 fire', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const store = createCardScheduleStore(ops.ctx)
    ops.setActivateError('the session could not be activated')
    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()

    const record = records(ops)[0] as CardScheduleRecord
    assert.equal(record.state, 'failed', '落不到 failed 就会被下一次 arm 当成到期记录')
    const failed = ops.decisions.at(-1)
    assert.equal(failed?.phase, 'launch-failed')
    assert.match(String(failed?.data?.error), /could not be activated/)
    assert.equal(ops.creates.length, 0)

    // 终态记录不再被唤醒：再 tick 一次不产生新的决策，也不再尝试创建。
    const decisionsBefore = ops.decisions.length
    await scheduler.tick()
    assert.equal(ops.decisions.length, decisionsBefore)
    assert.equal((await store.read(record.scheduleId))?.state, 'failed')
    assert.equal(ops.creates.length, 0)
  })

  test('C 崩溃补做复用同一个 run：恰好一个 run 目录', async () => {
    const ops = await boot()
    // 第一次发车在「prepare 之后、start 之前」失败：台账已经落盘，会话没有。
    ops.setCreateFails(true)
    const first = await act(ops, 'launch', PAYLOAD)
    assert.equal(first.decision?.phase, 'failed')
    const runId = String(first.decision?.data?.runId)
    assert.ok(runId.length > 0)
    ops.setCreateFails(false)
    assert.deepEqual(readdirSync(pluginDataRunsRoot(ops.home)), [runId])

    // 一次真实排期给出这一张卡的真指纹；它随后被删除，只留作冻结值。
    const viaAct = await act(ops, 'launch', oncePayload())
    const store = createCardScheduleStore(ops.ctx)
    const planned = await store.read(String(viaAct.decision?.data?.scheduleId))
    assert.ok(planned !== null)
    await store.removeOpen({ cardId: 'card-1', sourceSessionId: ops.sessionId })

    // 崩溃留下的现场：记录停在 firing，已经冻结了那个 run。
    const record = await store.create({
      scheduledAt: planned.scheduledAt,
      label: LABEL,
      sourceSessionId: ops.sessionId,
      workspaceId: 'ws-1',
      cwd: ops.cwd,
      cardId: 'card-1',
      attempt: 1,
      frozen: planned.frozen,
    })
    await store.update(record.scheduleId, { state: 'firing', runId })

    const { scheduler } = testScheduler(ops)
    await scheduler.start()
    const stateNow = (await store.read(record.scheduleId))?.state
    assert.equal(stateNow, 'fired', JSON.stringify(ops.decisions.at(-1)?.data))
    // 补做必须落在同一个台账上：第二个 run 目录就是 R11 的缺陷。
    assert.deepEqual(readdirSync(pluginDataRunsRoot(ops.home)), [runId])
    assert.equal(String(ops.decisions.at(-1)?.data?.runId), runId)
  })

  test('D 两个并发 create 恰好一条记录；取消后该卡无未决记录', async () => {
    const ops = await boot()
    const store = createCardScheduleStore(ops.ctx)
    const frozen = {
      details: detailsOf(),
      payload: PAYLOAD as never,
      snapshotFingerprint: 'a'.repeat(64),
      requestFingerprint: 'b'.repeat(64),
      carryInDigests: [],
    }
    const input = {
      scheduledAt: inAnHour(),
      label: LABEL,
      sourceSessionId: ops.sessionId,
      workspaceId: 'ws-1',
      cwd: ops.cwd,
      cardId: 'card-1',
      attempt: 1,
      frozen,
    }
    const settled = await Promise.allSettled([store.create(input), store.create(input)])
    assert.equal(settled.filter(entry => entry.status === 'fulfilled').length, 1, '同一张卡只能有一条未决记录')
    const rejected = settled.find(entry => entry.status === 'rejected')
    assert.ok(rejected !== undefined)
    assert.equal((rejected as PromiseRejectedResult).reason?.code, 'conflict')
    assert.equal((await store.list()).length, 1)

    const removed = await store.removeOpen({ cardId: 'card-1', sourceSessionId: ops.sessionId })
    assert.equal(removed.length, 1)
    assert.equal((await store.list()).filter(row => row.state === 'pending' || row.state === 'firing').length, 0)
    // 取消之后同一张卡可以重新排期。
    await store.create(input)
    assert.equal((await store.list()).length, 1)
  })

  test('E 读取失败不清除已经 arm 的 timer', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const real = createCardScheduleStore(ops.ctx)
    let failNext = false
    const flaky: CardScheduleStore = {
      ...real,
      list: async () => {
        if (failNext) {
          failNext = false
          throw new Error('transient io')
        }
        return await real.list()
      },
    }
    const { scheduler, timers } = testScheduler(ops, { store: () => flaky })
    await scheduler.start()
    assert.equal(timers.length, 1)
    failNext = true
    await scheduler.start()
    assert.equal(timers.length, 1, '一次读失败不许再 arm 一次')
    assert.equal((timers[0] as TimerSpy).cancelled, false, '读失败必须保留上一个 timer')
  })

  test('F 冻结指纹被改：到点拒绝创建并落 launch-failed', async () => {
    const ops = await boot()
    await act(ops, 'launch', oncePayload())
    const dir = schedulesDir(ops)
    const name = readdirSync(dir).find(entry => entry.endsWith('.json')) as string
    const target = join(dir, name)
    const raw = JSON.parse(readFileSync(target, 'utf8')) as CardScheduleRecord
    raw.frozen.snapshotFingerprint = 'c'.repeat(64)
    writeFileSync(target, JSON.stringify(raw))

    let now = Date.now()
    const { scheduler } = testScheduler(ops, { now: () => now })
    await scheduler.start()
    now += 2 * 3_600_000
    await scheduler.tick()

    assert.equal((records(ops)[0] as CardScheduleRecord).state, 'failed')
    const failed = ops.decisions.at(-1)
    assert.equal(failed?.phase, 'launch-failed')
    assert.match(String(failed?.data?.error), /the frozen card changed/)
    assert.equal(ops.creates.length, 0, '指纹对不上就不许建会话')
  })
})

// ---------------------------------------------------------------------------
// 体检红灯卡不许排期（R4）
//
// 2026-12-16 的事故：一张定时卡在 `guard.prepare` 被两项红灯拒绝
// （`acceptance.machine`、`cost.estimate`），运行目录都没建 —— 红灯既没出在出卡时，
// 也没出在定时创建时，用户到点才发现「什么都没发生」。现在创建处先过同一道双绿门
// （`scheduleExamRefusalOf` 调 `examGateOf`），红灯卡直接拒绝且**不落盘**。
// 宿主 `act` 的预检也把 exam 红灯记为 `preflight-failed`（P1 契约）：红灯卡在
// 写 `launching` / 进 `scheduleOnce` 之前就停在决策里，连排期入口都不进。
// ---------------------------------------------------------------------------

/** 一份真实的体检报告：只有第 7 项（成本量级）红。指纹用运行期那个常量。 */
function examOfWithCostRed(): ExamReport {
  return {
    version: REDLINE_EXAM_VERSION,
    fingerprint: examFingerprint(),
    ok: false,
    items: REDLINE_EXAM_ITEMS.map(item => (item.id === 'cost.estimate'
      ? {
        id: item.id,
        level: 'red' as const,
        title: item.title,
        detail: '卡里没有预估花费（例如「约 20 万 tokens / 半天」）',
        fix: '在卡里补一个预估花费（例如「约 20 万 tokens / 半天」）',
      }
      : { id: item.id, level: 'green' as const, title: item.title, detail: 'ok' })),
  }
}

describe('R4 — 体检红灯的卡不许排期（创建处拒绝，读取照旧）', () => {
  test('P3-2 缺体检报告的拒绝文案能照着做：先刷新卡片，仍出现就升级宿主', () => {
    const refusal = scheduleExamRefusalOf(undefined)
    assert.ok(refusal !== null)
    assert.match(refusal, /刷新卡片/)
    assert.match(refusal, /升级宿主/)
    // 旧文案「这张卡还没体检：先跑一次发车体检」在旧客户端场景下没有可执行动作，不能再回来。
    assert.equal(refusal.includes('跑一次发车体检'), false)
  })

  test('缺 costEstimate（体检第 7 项红）→ 记 preflight-failed、不写记录/不建会话、文案点名红灯', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload(), {
      // 少写一个数：卡照常通过 schema，但体检第 7 项红。
      details: detailsOf({ costEstimate: undefined }),
    })
    // P1 契约：宿主 act 的预检把体检红灯记成 preflight-failed 决策（settled），
    // 在写 launching / 进 guard.prepare 之前返回；不再等发车口才拒绝。
    assert.equal(result.status, 'settled', JSON.stringify(result))
    assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
    const data = result.decision?.data ?? {}
    // 错误文案点名具体红灯（第 7 项标题：成本量级写进卡），不是笼统的 not ok。
    assert.match(String(data.error), /体检有 1 项红灯/, String(data.error))
    assert.match(String(data.error), /成本量级写进卡/, String(data.error))
    assert.match(String(data.error), /先按体检建议改好卡再发车/, String(data.error))
    // 旧 checks 保持无红（证明拦下它的是体检红灯），exam 报回 8 项且第 7 项是唯一红灯。
    const checks = data.checks as { id: string; level: string }[]
    assert.ok(Array.isArray(checks) && checks.length > 0, '决策必须保留旧 checks 供卡片展示')
    assert.equal(checks.some(check => check.level === 'red'), false, '旧 checks 不得有红：拦截来自 exam')
    const exam = data.exam as {
      fingerprint?: string
      ok?: boolean
      items?: { id: string; level: string; title: string; fix?: string }[]
    } | undefined
    assert.ok(exam !== undefined, '决策必须带上体检报告')
    assert.equal(exam?.fingerprint, examFingerprint())
    assert.equal(exam?.ok, false)
    assert.equal(exam?.items?.length, REDLINE_EXAM_ITEMS.length)
    const red = exam?.items?.filter(item => item.level === 'red') ?? []
    assert.deepEqual(red.map(item => item.id), ['cost.estimate'], JSON.stringify(exam))
    assert.equal(red[0]?.title, '成本量级写进卡')
    assert.match(String(red[0]?.fix), /补一个预估花费/)
    // 只有这一条 preflight-failed 决策：没有 launching，也没有 scheduled。
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['preflight-failed'])
    // 不落盘、不建运行目录、不建会话、不 followup：到点不会再有第二次失败。
    assert.deepEqual(records(ops), [])
    assert.equal(existsSync(schedulesDir(ops)), false, '红灯卡不得写排期目录')
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, '拒绝发生在 guard.prepare 之前')
    assert.equal(ops.creates.length, 0, '红灯卡不得建会话')
    assert.equal(ops.followups.length, 0, '红灯卡不得发起对话')
  })

  test('全绿 → 照常落盘（反例：不能靠恒拒「通过」）', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', oncePayload())
    assert.equal(result.decision?.phase, 'scheduled', JSON.stringify(result))
    assert.equal(records(ops).length, 1)
  })

  test('历史记录里的红灯卡仍能读、能到点：读取/遍历不判红，到点由 guard.prepare 拒绝', async () => {
    const ops = await boot()
    // 模拟这次改动之前写下的记录：直接进 store，绕过创建闸机。
    const store = createCardScheduleStore(ops.ctx)
    const created = await store.create({
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      label: LABEL,
      sourceSessionId: ops.sessionId,
      workspaceId: 'ws-1',
      cwd: ops.cwd,
      cardId: 'card-1',
      attempt: 1,
      frozen: {
        details: detailsOf({ costEstimate: undefined }),
        payload: PAYLOAD as never,
        snapshotFingerprint: 'a'.repeat(64),
        requestFingerprint: 'b'.repeat(64),
        carryInDigests: [],
        exam: examOfWithCostRed(),
      },
    })
    // 读取照旧：历史卡必须还能读、还能取消（只在创建处拒绝）。
    assert.equal((await store.list()).length, 1)
    assert.equal((await store.read(created.scheduleId))?.state, 'pending')
    // 到点照样发车，由宿主双绿门拒绝并落 failed（不是静默消失）。
    await fireCardSchedule(ops.ctx, created)
    const after = await store.read(created.scheduleId)
    assert.equal(after?.state, 'failed')
    assert.match(String(after?.error), /红灯/, String(after?.error))
    assert.equal(ops.creates.length, 0, '红灯卡到点也不建会话')
  })
})

// U16 · `guard.preflight` (read-only pre-flight) + `guardTier` migration + the
// channel's plugin-data wiring.
//
// What this file pins, and why each assertion is worth a test:
//   - the preflight op answers a structured green/yellow/red/gray list in ONE
//     read-only call: a missing probe command, a slow/failed judge route, a
//     scope that can never be written and a contradictory rule card all have to be visible
//     BEFORE the human confirms, not on the first failed turn;
//   - the call has ZERO side effects: no file, no session, no ledger, and five
//     concurrent calls answer the same thing;
//   - an illegal parameter is a structured REDLINE_ERROR, never a thrown
//     exception and never a silent downgrade;
//   - `guardTier` is frozen into the carrier ledger and reaches the session
//     request, `none` keeps the L0 session rule-free, and an old ledger without
//     the field keeps the historical behaviour;
//   - a plugin-data run is usable through the WHOLE channel chain (prepare /
//     supervisor / switch / rollback / continue) and an old `docs/guard` ledger
//     stays usable next to a custom harness home.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import { caseInsensitiveFactsAt } from '../helpers/case-sensitivity-facts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  RUNTIME_ANCHOR_NAME,
  authorizeCarrier,
  carrierConfigFingerprint,
  carrierContentFingerprint,
  carrierFileName,
  createCarrierPreview,
  type CarrierConfirmedConfig,
  type CarrierOperation,
} from '../../src/shared/redline-carrier'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { findRunForSession } from '../../src/host/goal-supervisor/attach'
import { requestOf } from '../../src/host/redline-carrier-recovery'
import type { PreflightCheck, PreflightReport } from '../../src/host/redline-channel'
import { runExam } from '../../src/host/preflight-exam'
import { EXAM_REPORT_JSON, EXAM_REPORT_MD, examFingerprint, examReportOf } from '../../src/shared/redline-exam'

type RouteFetch = (request: Request) => Promise<Response>
interface CapturedRoute { readonly path: string, readonly methods: readonly string[], fetch: RouteFetch }

interface SurfaceEvent { readonly seq: number, readonly type: string, readonly data: Record<string, unknown> }

interface CarrierAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly options: Record<string, unknown>
  readonly ctx: { readonly preset: string }
  readonly inbox: { readonly nextTurn: unknown[], readonly nextStep: unknown[] }
  followup(message: unknown): void
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const workspaces: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'
const RUNTIME_ANCHOR = '保持用户意图优先级；所有修改必须做过有头 UAT。'

function sourceEvents(): SurfaceEvent[] {
  return [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]
}

/** One chunk stream that answers a minimal JSON ping. */
function jsonPing(text = '{"ok":true}'): AsyncIterable<unknown> {
  return (async function* () {
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

interface BootOptions {
  readonly cwd?: string
  readonly home?: string
  /** The judge-route stream used by the preflight ping. */
  readonly stream?: (route: { readonly provider: string, readonly model: string }) => AsyncIterable<unknown>
  readonly turnOpen?: boolean
}

interface Ops {
  readonly ctx: Context
  readonly cwd: string
  readonly home: string
  readonly sessionId: string
  readonly runtimeContexts: Record<string, unknown>[]
  readonly runtimeSections: Record<string, unknown>[]
  readonly creates: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly flushes: unknown[]
  readonly goals: { create: number, resume: number, edit: number, block: number, complete: number }
  setTurnOpen(open: boolean): void
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

/** Boot the real plugin entry over a real session plus the minimal host faces. */
async function boot(options: BootOptions = {}): Promise<Ops> {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'preflight-home-'))
  if (options.home === undefined) homes.push(home)
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'preflight-ws-'))
  if (options.cwd === undefined) workspaces.push(cwd)
  const turn = { open: options.turnOpen === true }
  const stream = options.stream ?? (() => jsonPing())

  const routes: CapturedRoute[] = []
  const runtimeContexts: Record<string, unknown>[] = []
  const runtimeSections: Record<string, unknown>[] = []
  const creates: Record<string, unknown>[] = []
  const followups: unknown[] = []
  const flushes: unknown[] = []
  const goals = { create: 0, resume: 0, edit: 0, block: 0, complete: 0 }
  const carrierAgents = new Map<string, CarrierAgent>()
  const carrierLogs = new Map<string, unknown[]>()
  const surface = sourceEvents()
  const capturedThroughSeq = 12

  const ctx = new Context()
  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string

  const notFound = (): Error => Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  ctx.provide('sessionQuery', {
    async listEvents(id: string) {
      if (id !== sessionId && !carrierAgents.has(id)) throw notFound()
      return turn.open ? [{ type: 'turn/start' }] : [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq, events: structuredClone(surface) }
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
      if (provider === 'missing-provider') throw new Error(`model not found: ${provider}/${model}`)
      return {
        provider,
        model,
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          defaultEffort: 'low',
        },
        inputModalities: ['text', 'image'],
      }
    },
    async prepareCall(config: Record<string, unknown>) {
      const provider = String(config.provider ?? '')
      const model = String(config.model ?? '')
      return {
        config: { ...config, temperature: 0 },
        stream: () => stream({ provider, model }),
      }
    },
  })
  ctx.provide('agentPresets', {
    async resolve(preset: string) { return { id: preset } },
    async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
    presetForSession() { return 'preset-a' },
    composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
  })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    get(id: string) {
      return id === 'ws-1'
        ? { path: cwd, async attachSession() { /* accounted, not asserted here */ } }
        : undefined
    },
    async create(path: string) { return { id: 'ws-new', path } },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  const systemPrompt = {
    context(contribution: Record<string, unknown>) { runtimeContexts.push(contribution); return () => {} },
    section(contribution: Record<string, unknown>) { runtimeSections.push(contribution); return () => {} },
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
      const meta = options.meta as { agentPreset?: unknown }
      const agent: CarrierAgent = {
        id,
        session: { id },
        options: options.agentOptions as Record<string, unknown>,
        ctx: { preset: String(meta.agentPreset) },
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: unknown) {
          followups.push(message)
          carrierLogs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      carrierLogs.set(id, [])
      const setup = options.setup as (agentCtx: unknown, agent: unknown) => Promise<void>
      await setup({ scope: 'carrier-created', systemPrompt }, agent)
      carrierAgents.set(id, agent)
      return { agent, async dispose() {} }
    },
    async resume() { throw new Error('this spec does not resume carrier sessions') },
  })
  ctx.provide('workingDirectory', { get: () => undefined, async set() { return undefined } })
  ctx.provide('goals', {
    get: () => undefined,
    create() { goals.create += 1 },
    resume() { goals.resume += 1 },
    edit() { goals.edit += 1; return { id: 'goal-1', revision: 2, phase: 'active', activation: 'armed' } },
    block() { goals.block += 1 },
    complete() { goals.complete += 1 },
  })
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async (target: unknown) => { flushes.push(target); return true }

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the channel registered its namespaced route')

  return {
    ctx,
    cwd,
    home,
    sessionId,
    runtimeContexts,
    runtimeSections,
    creates,
    followups,
    flushes,
    goals,
    setTurnOpen(open: boolean) { turn.open = open },
    async call(body: Record<string, unknown>) {
      const response = await channel.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
  }
}

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function codeOf(reply: Record<string, unknown>): string {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return (reply.error as { code: string }).code
}

function checkOf(report: PreflightReport, id: string): PreflightCheck {
  const check = report.checks.find(entry => entry.id === id)
  assert.ok(check !== undefined, `missing preflight check ${id}: ${JSON.stringify(report.checks.map(entry => entry.id))}`)
  return check
}

/** Deterministic snapshot of a tree: enough to prove not one byte appeared. */
function snapshot(dir: string): string {
  const out: string[] = []
  const walk = (current: string, prefix: string): void => {
    let names: string[] = []
    try { names = readdirSync(current) } catch { return }
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const absolute = join(current, name)
      const stat = statSync(absolute)
      if (stat.isDirectory()) { out.push(`d ${rel}`); walk(absolute, rel); continue }
      out.push(`f ${rel} ${String(stat.size)}`)
    }
  }
  walk(dir, '')
  return out.join('\n')
}

/** Prepare one supervisor run the way the dialog does (plugin-data, this home). */
async function prepareRun(ops: Ops): Promise<{ runId: string, root: string }> {
  const prepared = value(await ops.call({
    op: 'guard.prepare',
    sessionId: ops.sessionId,
    ...CARD,
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
  }))
  return { runId: String(prepared.runId), root: String(prepared.root) }
}

function ledgerOf(home: string, opId: string): CarrierOperation {
  const file = join(home, REDLINE_DATA_DIR_NAME, carrierFileName(opId))
  assert.ok(existsSync(file), `carrier ledger exists: ${file}`)
  return JSON.parse(readFileSync(file, 'utf8')) as CarrierOperation
}

function operationWithTier(guardTier?: 'none' | 'side-eval' | 'supervised'): CarrierOperation {
  const config: CarrierConfirmedConfig = {
    agentPreset: 'preset-a', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high', inheritedFrom: 'confirmation',
  }
  const content = '继续完成当前任务'
  const preview = createCarrierPreview({
    opId: 'op-guard-tier-1',
    carrierId: 'session-carrier-tier',
    mainSessionId: 'session-source',
    plannedTitle: 'tier',
    surfaceAsOfSeq: 12,
    surfaceFingerprint: 'surface-1',
    manifestFingerprint: 'manifest-1',
    promptRequestId: 'prompt-1',
    returnRequestId: 'return-1',
  })
  return authorizeCarrier(preview, {
    userConfirmedAt: '2026-01-01T00:00:00.000Z',
    manifestFingerprint: 'manifest-1',
    configFingerprint: carrierConfigFingerprint(config),
    sourceSessionId: 'session-source',
    returnSessionId: 'session-source',
  }, {
    deliveryContent: content,
    contentFingerprint: carrierContentFingerprint(content),
    workspaceId: 'ws-1',
    cwd: '/workspace/demo',
    confirmedConfig: config,
    attachments: [],
    ...(guardTier === undefined ? {} : { guardTier }),
  })
}

const ANCHOR = {
  task: '把设置页改成深色模式，并补齐移动端断点。',
  goal: '把设置页改成深色模式',
  acceptance: '375/430 无横向溢出；深色对比度达标。',
  discipline: '出错时修正并复验，继续原目标。',
}

const CARD = {
  task: '把目标漂移修好',
  goal: '把目标漂移修好',
  acceptance: '所有任务 DONE',
  discipline: '主会话只规划/分派/审查',
}


// `docs/23` §M3-2 / `docs/24` W09 追加了第 7 项只读预检 `worktree.service`；T5 又追加了
// 第 8 项 `rules.acceptance`。这份清单是**精确集合**断言（deepEqual + 逐项 level/detail
// 判据），所以新增检查必须在这里按**真实输出顺序**登记 —— 这不是放宽断言，而是把新的
// 合同写进同一份冻结清单。
// 顺序与 `guardPreflight` 的产出顺序一致：Promise.all 的五项，然后 worktree.service，
// 最后是两项纯规则检查，再后面是**只在有告警时才出现**的 `rules.acceptance`。
// 那一行是 warning-only 的：一张写好了验收的卡不该多出一行「验收非空」的噪音，历史
// 载荷也因此保持同样的七行（`tests/channel/guard-merge-channel.spec.ts:459` 就钉着这个
// 七行事实，它不在本任务的写域里，所以这条合同必须由实现本身满足）。
const PREFLIGHT_IDS = [
  'models.evaluator',
  'models.evaluator-fallback',
  'probes.commands',
  'tasks.scope',
  'worktree.service',
  'rules.visual',
  'rules.evaluator-fallback',
  'rules.acceptance',
]

describe('guard.preflight · 只读发车前检查（M5）', () => {
  test('answers ONE structured check list instead of an RPC failure', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [],
      probes: [],
    })) as unknown as PreflightReport
    assert.ok(Array.isArray(report.checks))
    assert.equal(typeof report.elapsedMs, 'number')
    assert.ok(report.elapsedMs >= 0)
    // The count is pinned too: `docs/23` §M3-2 makes the worktree probe the
    // seventh check and T5 adds the eighth (`rules.acceptance`), so a build that
    // silently drops one is caught here even if the surviving ids happen to sort
    // back into a subset.
    assert.equal(report.checks.length, 8)
    assert.deepEqual([...report.checks.map(check => check.id)].sort(), [...PREFLIGHT_IDS].sort())
    // An older caller that never sends `worktree` must keep its behaviour: the
    // new row is a gray "skipped", never a green light or a red block.
    const worktree = report.checks.find(check => check.id === 'worktree.service')
    assert.ok(worktree !== undefined)
    assert.equal(worktree.level, 'gray')
    assert.equal(worktree.detail, '未启用独立工作树，跳过')
    assert.equal(worktree.fix, undefined)
    for (const check of report.checks) {
      assert.equal(typeof check.title, 'string')
      assert.ok(check.title.length > 0)
      assert.equal(typeof check.detail, 'string')
      assert.ok(['green', 'yellow', 'red', 'gray'].includes(check.level), `unexpected level ${check.level}`)
    }
  })

  test('a prose-wrapped, repeated JSON answer is still GREEN (bridged models)', async () => {
    const ops = await boot({
      stream: () => jsonPing('The user asks to output only {"ok":true}. Straightforward.{"ok":true}{"ok":true}'),
    })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a' },
    })) as unknown as PreflightReport
    const check = checkOf(report, 'models.evaluator')
    assert.equal(check.level, 'green', check.detail)
  })

  test('a probe command that does not resolve is RED with an actionable fix', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      probes: [{ id: 'P1', cmd: 'definitely-not-a-command-u16' }],
    })) as unknown as PreflightReport
    const check = checkOf(report, 'probes.commands')
    assert.equal(check.level, 'red')
    assert.match(check.detail, /definitely-not-a-command-u16/)
    assert.ok((check.fix ?? '').trim() !== '', 'a red probe command must offer a fix')
  })

  test('a resolvable probe command is GREEN', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      probes: [{ id: 'P1', cmd: 'sh', args: ['-c', 'true'] }],
    })) as unknown as PreflightReport
    const check = checkOf(report, 'probes.commands')
    assert.equal(check.level, 'green', check.detail)
  })

  test('a judge route that answers only after +30s of measured time is YELLOW with its real ms', async () => {
    const ops = await boot({
      stream: () => (async function* () {
        // Simulate the 30s round trip without waiting: the clock the preflight
        // measures with is the synchronous `Date` clock, so advancing it is the
        // exact same code path a real slow provider takes.
        vi.setSystemTime(Date.now() + 30_000)
        yield { type: 'text-delta', index: 0, text: '{"ok":true}' }
      })(),
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a' },
    })) as unknown as PreflightReport
    const check = checkOf(report, 'models.evaluator')
    assert.equal(check.level, 'yellow', check.detail)
    assert.ok((check.elapsedMs ?? 0) >= 25_000, `measured ${String(check.elapsedMs)}ms`)
    assert.match(check.detail, /ms/)
    assert.ok((check.fix ?? '').trim() !== '', 'a slow judge route must offer a fix')
  })

  test('a judge route that fails or answers empty text is RED', async () => {
    const failing = await boot({
      stream: () => (async function* () {
        yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
        throw Object.assign(new Error('provider exploded'), { code: 'PROVIDER_DOWN' })
      })(),
    })
    const failed = value(await failing.call({
      op: 'guard.preflight',
      sessionId: failing.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a' },
    })) as unknown as PreflightReport
    const failedCheck = checkOf(failed, 'models.evaluator')
    assert.equal(failedCheck.level, 'red', JSON.stringify(failedCheck))
    assert.match(failedCheck.detail, /provider exploded|PROVIDER_DOWN/)

    const empty = await boot({ stream: () => (async function* () { /* nothing at all */ })() })
    const emptyReport = value(await empty.call({
      op: 'guard.preflight',
      sessionId: empty.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a' },
    })) as unknown as PreflightReport
    const emptyCheck = checkOf(emptyReport, 'models.evaluator')
    assert.equal(emptyCheck.level, 'red', JSON.stringify(emptyCheck))
    assert.match(emptyCheck.detail, /空|empty/i)
  })

  test('no configured route is GRAY (skipped), never GREEN', async () => {
    const ops = await boot()
    const report = value(await ops.call({ op: 'guard.preflight', sessionId: ops.sessionId })) as unknown as PreflightReport
    for (const id of ['models.evaluator', 'models.evaluator-fallback']) {
      const check = checkOf(report, id)
      assert.equal(check.level, 'gray', `${id}: ${check.detail}`)
      assert.match(check.detail, /未配置|跳过/)
    }
  })

  test('acceptance naming screenshots/UAT while visual is off is YELLOW with a one-click fix', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '深色模式截图对比；有头 UAT 通过',
      visual: { enabled: false },
    })) as unknown as PreflightReport
    const check = checkOf(report, 'rules.visual')
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok((check.fix ?? '').trim() !== '', 'a visual contradiction must offer a fix')
    assert.match(check.fix ?? '', /视觉|visual/i)

    const enabled = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '深色模式截图对比；有头 UAT 通过',
      visual: { enabled: true },
    })) as unknown as PreflightReport
    assert.equal(checkOf(enabled, 'rules.visual').level, 'green')
  })

  test('an explicitly exempted visual requirement is GREEN, not a false yellow', async () => {
    const ops = await boot()
    const exempted = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '无需截图，逻辑单测通过即可',
      visual: { enabled: false },
    })) as unknown as PreflightReport
    const check = checkOf(exempted, 'rules.visual')
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.match(check.detail, /无需视觉证据|已豁免/)

    // A mixed acceptance is decided per clause: the negated clause must not
    // swallow the positive one.
    const mixed = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '无需截图，但有头 UAT 必须通过',
      visual: { enabled: false },
    })) as unknown as PreflightReport
    assert.equal(checkOf(mixed, 'rules.visual').level, 'yellow')

    // The shared keyword table includes words only the loop knew before; a
    // local regex on this side would answer green and turn this red.
    const union = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '穿模问题已修复',
      visual: { enabled: false },
    })) as unknown as PreflightReport
    assert.equal(checkOf(union, 'rules.visual').level, 'yellow')
  })

  test('evaluator effort=max without an evaluator fallback is YELLOW with a fix', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' },
    })) as unknown as PreflightReport
    const check = checkOf(report, 'rules.evaluator-fallback')
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok((check.fix ?? '').trim() !== '', 'a missing evaluator fallback must offer a fix')

    const withFallback = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' },
      evaluatorFallback: { provider: 'provider-a', model: 'model-b' },
    })) as unknown as PreflightReport
    assert.equal(checkOf(withFallback, 'rules.evaluator-fallback').level, 'green')
  })

  // A scope entry is a WRITE GRANT, not a claim that the path already exists: the
  // handoff card deliberately sends deliverables to a new `evidence/<topic>/<task>/`
  // tree, and the task is what creates it. The first version of this check demanded
  // the top-level path up front, so every skill-generated card containing
  // `evidence/...` came back YELLOW and blocked the launch until the human clicked
  // "ignore the yellow light" (2026-12-03, three consecutive cards). The red case is
  // narrower and provable: an ancestor that is already a regular FILE can never be
  // traversed.
  test('a not-yet-created output directory is GREEN (a scope may name a path the run creates)', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'docs'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', title: '证据', scope: ['evidence/result-page-upgrade/T1'] },
        { id: 'T2', title: '证据', scope: ['evidence/result-page-upgrade/T2'] },
        { id: 'T3', title: '收尾', scope: ['evidence/result-page-upgrade/final-regression', 'docs/plan.md'] },
      ],
    })) as unknown as PreflightReport
    const check = checkOf(report, 'tasks.scope')
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.match(check.detail, /新建/, 'the green row still names the paths it will create')
    assert.match(check.detail, /evidence/, 'the hint names the real path, not a count only')
    assert.equal(check.fix, undefined, 'a legal new path has nothing to repair')
  })

  test('a scope whose ancestor is a regular file is YELLOW with a fix', async () => {
    const ops = await boot()
    writeFileSync(join(ops.cwd, 'CHANGELOG.md'), '# changes\n')
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', title: '附录', scope: ['CHANGELOG.md/appendix'] },
        { id: 'T2', title: '把文件当目录', scope: ['CHANGELOG.md/'] },
      ],
    })) as unknown as PreflightReport
    const check = checkOf(report, 'tasks.scope')
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.match(check.detail, /CHANGELOG\.md\/appendix.*CHANGELOG\.md\//)
    assert.ok((check.fix ?? '').trim() !== '', 'an impossible scope must offer a fix')
  })

  test('existing scope paths stay GREEN', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const healthy = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', title: '落盘', scope: ['src/**'] },
        { id: 'T2', title: '文档', scope: ['src/a.ts'] },
      ],
    })) as unknown as PreflightReport
    assert.equal(checkOf(healthy, 'tasks.scope').level, 'green')
  })

  test('is side-effect free: not one byte, session, agent or goal appears', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    writeFileSync(join(ops.cwd, 'src', 'a.ts'), 'export const a = 1\n')
    const before = `${snapshot(ops.cwd)}\n--\n${snapshot(ops.home)}`
    const call = async (): Promise<PreflightReport> => value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      probes: [{ id: 'P1', cmd: 'definitely-not-a-command-u16' }],
      acceptance: '截图对比；有头 UAT',
      visual: { enabled: false },
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' },
    })) as unknown as PreflightReport
    const report = await call()
    assert.ok(report.checks.length > 0)
    const after = `${snapshot(ops.cwd)}\n--\n${snapshot(ops.home)}`
    assert.equal(after, before, 'the preflight wrote a file')
    assert.equal(ops.creates.length, 0, 'the preflight created a session')
    assert.equal(ops.followups.length, 0, 'the preflight queued a message')
    assert.equal(ops.flushes.length, 0)
    assert.deepEqual(ops.goals, { create: 0, resume: 0, edit: 0, block: 0, complete: 0 })
  })

  test('五路并发结果一致且不抛异常', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const bodyOf = (): Record<string, unknown> => ({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      probes: [{ id: 'P1', cmd: 'sh', args: ['-c', 'true'] }],
      acceptance: '所有任务 DONE',
      evaluator: { provider: 'provider-a', model: 'model-a' },
    })
    const reports = await Promise.all([1, 2, 3, 4, 5].map(async () => value(await ops.call(bodyOf()))))
    // The stopwatch (and the ms it embeds in `detail`) is not a result: the
    // check identity, level and fix must be identical across all five.
    const verdicts = (report: Record<string, unknown>): string => JSON.stringify(
      (report.checks as { id: string, level: string, title: string, fix?: string }[]).map(check => ({
        id: check.id,
        level: check.level,
        title: check.title,
        fix: check.fix ?? null,
      })),
    )
    const first = verdicts(reports[0] as Record<string, unknown>)
    for (const report of reports) assert.equal(verdicts(report as Record<string, unknown>), first)
  })

  test('非法参数一律结构化 REDLINE_ERROR，不抛未捕获异常', async () => {
    const ops = await boot()
    const cases: Record<string, unknown>[] = [
      { tasks: 'T1 | 落盘 | 文件存在' },
      { tasks: [{ id: 'T1', scope: '../escape.ts' }] },
      { tasks: [{ id: 'T1', scope: 'src/a.ts' }] },
      { probes: [{ id: 'P1' }] },
      { probes: [{ id: 'P1', cmd: 'sh', args: '-c' }] },
      { evaluator: { model: 'model-a' } },
      { evaluatorFallback: { provider: 'provider-a' } },
      { visual: 'yes' },
      { acceptance: 42 },
      // P2-5 · `null` 是调用方**发出来的值**，不是「没发」：它与 `guardTierArgOf`
      // 同一条纪律（显式给了就必须合法），绝不能被当成缺省静默忽略。
      { guardTier: null },
    ]
    for (const extra of cases) {
      const reply = await ops.call({ op: 'guard.preflight', sessionId: ops.sessionId, ...extra })
      assert.equal(codeOf(reply), REDLINE_ERROR.badRequest, JSON.stringify(extra))
    }
    // Missing everything that could locate a workspace is also a refusal, not a crash.
    const anonymous = await ops.call({ op: 'guard.preflight' })
    assert.equal(codeOf(anonymous), REDLINE_ERROR.badRequest)
  })
})

describe('guardTier · 迁移会话的护栏档位', () => {
  test('L2 迁移全链路：supervised + guardRunId 冻结进台账、挂载督导并命中 findRunForSession', async () => {
    const ops = await boot()
    const run = await prepareRun(ops)
    const body = {
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      guardTier: 'supervised',
      guardRunId: run.runId,
    }
    const preview = value(await ops.call(body))
    const started = value(await ops.call({
      ...body,
      op: 'carrier.start',
      confirmationToken: preview.draftRevision,
    }))
    assert.equal(ops.creates.length, 1)
    const ledger = ledgerOf(ops.home, String(preview.operationId))
    assert.equal(ledger.executionInput?.guardTier, 'supervised', 'the durable ledger keeps the tier')
    assert.equal(ledger.executionInput?.guardRunId, run.runId, 'the durable ledger keeps the run')
    // L2 freezes the card as a SECTION (U10), never as a second context.
    assert.deepEqual(ops.runtimeSections.map(entry => entry.name), [RUNTIME_ANCHOR_NAME])
    assert.deepEqual(ops.runtimeContexts, [], 'one frozen card, and it is the section')
    // The run is bound to the new session, i.e. the supervisor attach really ran.
    const bound = await findRunForSession(ops.cwd, String(started.carrierId), ops.home)
    assert.ok(bound !== null, 'findRunForSession must hit the mounted run')
    assert.equal(bound?.runId, run.runId)
  })

  test('guardTier=supervised 但没有 guardRunId 是结构化 bad-request', async () => {
    const ops = await boot()
    const reply = await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      guardTier: 'supervised',
    })
    assert.equal(codeOf(reply), REDLINE_ERROR.badRequest)
    assert.match((reply.error as { message: string }).message, /guardRunId/)
  })

  test('给了 guardRunId 却不是 supervised 档位是结构化 bad-request', async () => {
    const ops = await boot()
    const run = await prepareRun(ops)
    // 'side-eval' 不在这里：显式选 L1 现在先被 l1Retired 拒绝（见 carrier.spec A6），
    // 本用例守的是「runId 必须配 supervised」这条参数规则。
    for (const guardTier of [undefined, 'none']) {
      const reply = await ops.call({
        op: 'carrier.plan',
        sessionId: ops.sessionId,
        humanTask: '继续完成当前任务',
        ...(guardTier === undefined ? {} : { guardTier }),
        guardRunId: run.runId,
      })
      assert.equal(codeOf(reply), REDLINE_ERROR.badRequest, String(guardTier))
      assert.match((reply.error as { message: string }).message, /supervised/)
    }
  })

  test('不存在的 guardRunId 是结构化 bad-request，并说明原因', async () => {
    const ops = await boot()
    const reply = await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      guardTier: 'supervised',
      guardRunId: '20260101-missing-run',
    })
    assert.equal(codeOf(reply), REDLINE_ERROR.badRequest)
    assert.match((reply.error as { message: string }).message, /missing|不存在|missing-run/i)
  })

  test('确认之后被换成一个合法 run 也必须重看（令牌指纹不符）', async () => {
    const ops = await boot()
    const first = await prepareRun(ops)
    const second = await prepareRun(ops)
    const planBody = {
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      guardTier: 'supervised',
      guardRunId: first.runId,
    }
    const preview = value(await ops.call(planBody))
    const swapped = await ops.call({
      ...planBody,
      op: 'carrier.start',
      guardRunId: second.runId,
      confirmationToken: preview.draftRevision,
    })
    assert.equal(codeOf(swapped), REDLINE_ERROR.draftsChanged)
    assert.equal(ops.creates.length, 0, 'a swapped run must not create a session')
  })

  test('guardTier=none 不注册 runtimeAnchor（L0 保持纯净）', async () => {
    const ops = await boot()
    const preview = value(await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      guardTier: 'none',
    }))
    value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      guardTier: 'none',
      confirmationToken: preview.draftRevision,
    }))
    assert.equal(ops.creates.length, 1)
    assert.deepEqual(ops.runtimeContexts, [], 'an L0 session must not receive a rule card')
    assert.deepEqual(ops.runtimeSections, [], 'an L0 session must not receive a frozen-card section either')
    const ledger = ledgerOf(ops.home, String(preview.operationId))
    assert.equal(ledger.executionInput?.guardTier, 'none')
  })

  test('旧台账没有 guardTier 时沿用历史行为（注册运行时规则）', async () => {
    const ops = await boot()
    const preview = value(await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
    }))
    value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      confirmationToken: preview.draftRevision,
    }))
    assert.deepEqual(ops.runtimeContexts.map(entry => entry.name), [RUNTIME_ANCHOR_NAME])
    const ledger = ledgerOf(ops.home, String(preview.operationId))
    assert.equal(Object.hasOwn(ledger.executionInput ?? {}, 'guardTier'), false, 'an old-shaped ledger stays old-shaped')
  })

  test('非法档位是结构化 REDLINE_ERROR，绝不静默降级成 L0', async () => {
    const ops = await boot()
    for (const tier of ['L1', 'bogus', 'SUPERVISED', 2, null]) {
      const plan = await ops.call({
        op: 'carrier.plan',
        sessionId: ops.sessionId,
        humanTask: '继续完成当前任务',
        guardTier: tier,
      })
      assert.equal(codeOf(plan), REDLINE_ERROR.badRequest, `plan accepted ${JSON.stringify(tier)}`)
      assert.match((plan.error as { message: string }).message, /guard.?tier|档位/i)
    }
    assert.equal(ops.creates.length, 0)
  })

  test('recovery 的 requestOf 透传 guardTier', () => {
    const supervised = requestOf(operationWithTier('supervised'))
    assert.ok(supervised !== null)
    assert.equal(supervised.guardTier, 'supervised')
    const none = requestOf(operationWithTier('none'))
    assert.equal(none?.guardTier, 'none')
    const legacy = requestOf(operationWithTier())
    assert.ok(legacy !== null)
    assert.equal(Object.hasOwn(legacy, 'guardTier'), false, 'an old ledger must not invent a tier')
  })
})

describe('L2 · 冻结卡注册面（U10 衔接）', () => {
  test('督导创建请求把 runtimeAnchor 注册为 SECTION，且只有一份同名冻结卡', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...CARD,
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
    }))
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    value(await ops.call({
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-l2',
      ...ANCHOR,
      guardRunId: String(prepared.runId),
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    }))
    assert.equal(ops.creates.length, 1)
    const sections = ops.runtimeSections.filter(entry => entry.name === RUNTIME_ANCHOR_NAME)
    assert.equal(sections.length, 1, 'the supervised session gets exactly ONE frozen-card section')
    assert.equal(
      ops.runtimeContexts.filter(entry => entry.name === RUNTIME_ANCHOR_NAME).length,
      0,
      'one name must never stack as both a section and a context',
    )
  })

  test('普通/L1 迁移仍用 CONTEXT 注册，不产生同名 SECTION', async () => {
    const ops = await boot()
    const preview = value(await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
    }))
    value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      anchor: RUNTIME_ANCHOR,
      anchorMode: 'runtime',
      confirmationToken: preview.draftRevision,
    }))
    const contexts = ops.runtimeContexts.filter(entry => entry.name === RUNTIME_ANCHOR_NAME)
    assert.equal(contexts.length, 1, 'a plain/L1 migration keeps the historical context registration')
    assert.equal(
      ops.runtimeSections.filter(entry => entry.name === RUNTIME_ANCHOR_NAME).length,
      0,
      'a non-supervised migration must not grow a section of the same name',
    )
  })
})

describe('guard channel · plugin-data 与老台账', () => {
  test('guard.prepare 把新 run 落在插件数据目录（自定义 DSH_HOME）', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...CARD,
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
    }))
    const root = String(prepared.root)
    assert.equal(root.startsWith(join(ops.home, REDLINE_DATA_DIR_NAME)), true, root)
    assert.equal(existsSync(join(ops.cwd, 'docs', 'guard')), false, 'a new run leaves no footprint in the checkout')
    const meta = JSON.parse(readFileSync(join(root, 'run.json'), 'utf8')) as { storageMode?: string }
    assert.equal(meta.storageMode, 'plugin-data')
  })

  test('plugin-data run 的 supervisor/switch/rollback/continue 全链路可用', async () => {
    const ops = await boot()
    // Built exactly as `guard.prepare` builds it now: an explicit harness home
    // makes the run plugin-owned (`<home>/dsh-context-redline/runs/<id>`), so it
    // is deliberately NOT under the checkout's `docs/guard`.
    const prepared = await prepareGuardRun(ops.cwd, {
      ...CARD,
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      dshHome: ops.home,
    } as never)
    assert.equal(prepared.storageMode, 'plugin-data')
    const runId = prepared.runId
    const root = prepared.root
    const metaPath = join(root, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, sessionId: ops.sessionId, phase: 'running' }, null, 2), 'utf8')

    const summary = value(await ops.call({ op: 'guard.supervisor', sessionId: ops.sessionId }))
    assert.equal(summary.runId, runId, 'the status card finds the plugin-data ledger')

    const switched = value(await ops.call({
      op: 'guard.switch',
      sessionId: ops.sessionId,
      runId,
      role: 'evaluator',
      route: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    }))
    assert.equal(switched.runId, runId)
    const afterSwitch = JSON.parse(readFileSync(join(root, 'tasks.json'), 'utf8')) as {
      evaluator?: { provider: string, model: string, reasoningEffort?: string }
    }
    assert.deepEqual(afterSwitch.evaluator, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })

    // The run exists but has no checkpoint: an actionable reason, not "run is missing".
    const rolled = await ops.call({ op: 'guard.rollback', sessionId: ops.sessionId, runId, confirm: 'rollback' })
    assert.equal(rolled.ok, false)
    assert.match((rolled.error as { message: string }).message, /nothing to roll back/)

    const tasksPath = join(root, 'tasks.json')
    const ledger = JSON.parse(readFileSync(tasksPath, 'utf8')) as {
      status: string,
      goalBlocked?: string,
      tasks: { id: string, status: string, blocked?: unknown }[],
    }
    writeFileSync(tasksPath, JSON.stringify({
      ...ledger,
      status: 'blocked',
      goalBlocked: 'T1 已阻塞：评估器连续 3 次不可用',
      tasks: ledger.tasks.map(task => ({
        ...task,
        status: 'BLOCKED',
        blocked: { reason: '评估器连续 3 次不可用', next: '继续重试', remainingCandidates: [], at: 1 },
      })),
    }, null, 2), 'utf8')

    const continued = value(await ops.call({ op: 'guard.continue', sessionId: ops.sessionId, runId }))
    assert.equal(continued.runId, runId)
    const afterContinue = JSON.parse(readFileSync(tasksPath, 'utf8')) as {
      status: string,
      goalBlocked?: string,
      tasks: { id: string, status: string }[],
    }
    assert.equal(afterContinue.status, 'active')
    assert.equal(afterContinue.goalBlocked, undefined)
    assert.equal(afterContinue.tasks[0]?.status, 'IN_PROGRESS')
  })

  test('老 docs/guard 台账在自定义 home 下仍可 switch/rollback', async () => {
    const ops = await boot()
    const prepared = await prepareGuardRun(ops.cwd, {
      ...CARD,
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      storageMode: 'legacy-docs',
    } as never)
    assert.equal(prepared.storageMode, 'legacy-docs')
    const metaPath = join(prepared.root, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    writeFileSync(metaPath, JSON.stringify({ ...meta, sessionId: ops.sessionId, phase: 'running' }, null, 2), 'utf8')

    const summary = value(await ops.call({ op: 'guard.supervisor', sessionId: ops.sessionId }))
    assert.equal(summary.runId, prepared.runId)
    const switched = value(await ops.call({
      op: 'guard.switch',
      sessionId: ops.sessionId,
      runId: prepared.runId,
      role: 'evaluator',
      route: { provider: 'provider-a', model: 'model-a' },
    }))
    assert.equal(switched.runId, prepared.runId)
    const rolled = await ops.call({ op: 'guard.rollback', sessionId: ops.sessionId, runId: prepared.runId, confirm: 'rollback' })
    assert.equal(rolled.ok, false)
    assert.match((rolled.error as { message: string }).message, /nothing to roll back/)
  })
})

// ── T2 · 脏源仓拦截的兼容面（非 git 工作区）────────────────────────────────
//
// 需求原文的兼容清单：**非 git 仓**、无 worktree 勾选、旧客户端不传字段，都必须
// 保持原行为。`guard.prepare` 的脏检查只属于「真的要在仓库里新建工作树」的请求：
// 一个非仓库目录没有「未提交内容」这个概念，历史行为是静默降级成普通 run
// （`create.ts` 的 `wantWorktree` 要求 `gitRepo && headCommit !== null`），
// 这条历史路径不得被新闸门改成硬拒。
//
// 本文件的工作区默认就是**非 git 目录**，所以这一格放在这里最真实。

describe('T2 · 非 git 工作区的脏检查不参与（兼容）', () => {
  test('非 git 目录 + worktree:true → 仍按历史行为准备成功，且不带工作树字段', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...CARD,
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
    }))
    assert.equal(typeof prepared.runId, 'string', JSON.stringify(prepared))
    assert.equal('worktreeMode' in prepared, false, '非仓库没有工作树模式：' + JSON.stringify(prepared))
    assert.equal('worktreePending' in prepared, false)
    assert.equal('worktreePath' in prepared, false)
  })
})

// ── T5-A ───────────────────────────────────────────────────────────────────
//
// 需求（逐字）：`redline-preflight-ops.ts` 保持 100% 只读零写入，新增三类静态体检。
//
// 判定表（先冻结，期望值不由实现反推）：
//
//   A1 探针 args 含 shell 操作符（`&&` / `||` / `|` / `;` / `>` / `<` / `$(` / 反引号）
//      → red；detail 必须点名探针 id 与那个操作符；fix 必须可操作；命令绝不执行
//   A1- 反例：拆开写成合法 argv（`sh -c true`）→ 仍 green（不许把「任何含 && 的字符串」都红掉）
//   A2 探针 args 的引号只在「外壳该剥掉」的形状出现（边缘引号 / 奇数个）
//      → yellow，且 detail 说明引号不会被剥离
//   A2- 反例：引号出现在参数内部（`console.error("x")`，偶数个且不在边缘）→ 仍 green
//   A3 `node <脚本>` 指向不存在的脚本（`./x.mjs` / `scripts/x.mjs` / 绝对路径）
//      → red，detail 点名脚本；脚本真实存在 → green
//   A4 `pnpm run <缺失>` / `pnpm <缺失>`（package.json scripts 里没有）→ red；
//      存在的 script → green；`pnpm exec` / `pnpm test` / `pnpm install` 不误伤；
//      package.json 解析失败 → yellow（无法核对，不是「通过」）
//   A5 无探针 → 既有 gray「未配置探针命令，已跳过」逐字不变
//   D1 这些检查只读：不写文件、不建会话、不执行命令（用一条「执行就会留下目录」的探针反证）
//   D2 既有 7 项的 id/level/文案对历史输入逐字不变（只在既有行内追加，或新增一行）

/** One preflight call whose only interest is the probe row. */
async function probeCheckOf(ops: Ops, probes: readonly Record<string, unknown>[]): Promise<PreflightCheck> {
  const report = value(await ops.call({
    op: 'guard.preflight',
    sessionId: ops.sessionId,
    probes,
  })) as unknown as PreflightReport
  return checkOf(report, 'probes.commands')
}

describe('T5-A1 · 探针里的 shell 操作符 → red（绝不执行）', () => {
  test('A1a 八种操作符逐个点名：detail 含探针 id 与操作符，fix 可操作', async () => {
    const ops = await boot()
    const operators = ['&&', '||', '|', ';', '>', '<', '$(date)', '`date`']
    for (const operator of operators) {
      const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'sh', args: ['-c', 'true', operator] }])
      assert.equal(check.level, 'red', `${operator}: ${JSON.stringify(check)}`)
      assert.ok(check.detail.includes('P1'), `${operator} 必须点名探针：${check.detail}`)
      assert.ok(check.detail.includes(operator), `${operator} 必须点名操作符：${check.detail}`)
      assert.ok((check.fix ?? '').trim() !== '', `${operator}: 红灯必须给修复建议`)
    }
  })

  test('A1b 反例：合法 argv（不带 shell 语法）仍 green，不被「含 &&」一棍子打死', async () => {
    const ops = await boot()
    const check = await probeCheckOf(ops, [
      { id: 'P1', cmd: 'sh', args: ['-c', 'true'] },
      // 一个参数内部的 `&&` 是合法输入：它作为**一整个** argv 传给 sh -c，正是
      // 「想看 shell 语义就把整行包进一个参数/脚本」的正确写法。
      { id: 'P2', cmd: 'sh', args: ['-c', 'true && true'] },
    ])
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.detail, '2 个探针命令都能在 probeEnv() 下解析')
  })

  test('A1c 只告警不执行：一条「跑起来就会建目录」的探针不会留下任何痕迹', async () => {
    const ops = await boot()
    const canary = join(ops.cwd, 't5-probe-was-executed')
    const check = await probeCheckOf(ops, [
      { id: 'P1', cmd: 'mkdir', args: ['-p', canary] },
      { id: 'P2', cmd: 'sh', args: ['-c', 'true', '&&', 'true'] },
    ])
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.equal(existsSync(canary), false, '预检只解析，绝不执行探针')
  })
})

describe('T5-A2 · 探针参数里的引号 → yellow（引号不会被剥离）', () => {
  test('A2a 边缘引号（shell 该剥掉却没剥）→ yellow 且说明原因', async () => {
    const ops = await boot()
    const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'grep', args: ['-q', '"TODO"', 'src/a.ts'] }])
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('P1'), check.detail)
    assert.ok(check.detail.includes('"TODO"'), check.detail)
    assert.match(check.detail, /引号|shell/, check.detail)
    assert.ok((check.fix ?? '').trim() !== '', '黄灯也要给可操作建议')
  })

  test('A2b 反例：参数内部的成对引号是普通程序输入 → 仍 green', async () => {
    const ops = await boot()
    const check = await probeCheckOf(ops, [
      { id: 'P1', cmd: 'node', args: ['-e', 'console.error("x")'] },
      { id: 'P2', cmd: 'grep', args: ['-q', 'TODO', 'src/a.ts'] },
    ])
    assert.equal(check.level, 'green', JSON.stringify(check))
  })
})

describe('T5-A3 · `node <脚本>` 指向不存在的脚本 → red', () => {
  test('A3a 三种写法（./x、scripts/x、绝对路径）逐个点名缺失脚本', async () => {
    const ops = await boot()
    const shapes = [
      './definitely-missing-t5.mjs',
      'scripts/definitely-missing-t5.mjs',
      join(ops.cwd, 'definitely-missing-t5.mjs'),
    ]
    for (const script of shapes) {
      const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'node', args: [script] }])
      assert.equal(check.level, 'red', `${script}: ${JSON.stringify(check)}`)
      assert.ok(check.detail.includes('definitely-missing-t5.mjs'), `${script}: ${check.detail}`)
      assert.ok((check.fix ?? '').trim() !== '', `${script}: 红灯必须给修复建议`)
    }
  })

  test('A3b 正例：脚本真的存在 → green（两种写法都不误报）', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'scripts'), { recursive: true })
    writeFileSync(join(ops.cwd, 'scripts', 'ok.mjs'), 'export const ok = true\n')
    writeFileSync(join(ops.cwd, 'root.mjs'), 'export const root = true\n')
    for (const script of ['./root.mjs', 'scripts/ok.mjs', join(ops.cwd, 'scripts', 'ok.mjs')]) {
      const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'node', args: [script] }])
      assert.equal(check.level, 'green', `${script}: ${JSON.stringify(check)}`)
    }
  })

  test('A3c 正例：发车前尚不存在但命中本任务 scope（精确文件 / 目录 / glob / 仓内绝对路径）→ green 且注明由本任务新建', async () => {
    const ops = await boot()
    const cases: readonly { label: string; scope: readonly string[]; args: readonly string[] }[] = [
      {
        label: 'exact-file',
        scope: ['apps/web/scripts/verify-docs-index.mjs'],
        args: ['--test', 'apps/web/scripts/verify-docs-index.mjs'],
      },
      {
        label: 'dir-slash',
        scope: ['apps/web/scripts/'],
        args: ['apps/web/scripts/verify-real-gateway-report.mjs'],
      },
      {
        label: 'glob',
        scope: ['apps/web/scripts/**'],
        args: ['apps/web/scripts/nested/check.mjs'],
      },
      {
        label: 'abs-in-cwd',
        scope: ['apps/web/scripts/verify-docs-index.mjs'],
        args: [join(ops.cwd, 'apps/web/scripts/verify-docs-index.mjs')],
      },
    ]
    for (const item of cases) {
      const report = value(await ops.call({
        op: 'guard.preflight',
        sessionId: ops.sessionId,
        tasks: [{ id: 'T3', scope: item.scope }],
        probes: [{ id: 'T3', cmd: 'node', args: item.args }],
      })) as unknown as PreflightReport
      const check = checkOf(report, 'probes.commands')
      assert.equal(check.level, 'green', `${item.label}: ${JSON.stringify(check)}`)
      assert.ok(check.detail.includes('T3'), `${item.label}: ${check.detail}`)
      assert.match(check.detail, /新建/, `${item.label}: ${check.detail}`)
    }
  })

  test('A3d 正例：发车前尚不存在但命中前置依赖（含传递依赖）的 scope → green 且注明创建者；循环依赖不死循环', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', scope: ['scripts/gen-check.mjs'] },
        { id: 'T2', scope: ['docs/t2.md'], dependsOn: ['T1'] },
        { id: 'T3', scope: ['docs/t3.md'], dependsOn: ['T2'] },
      ],
      probes: [{ id: 'T3', cmd: 'node', args: ['--test', 'scripts/gen-check.mjs'] }],
    })) as unknown as PreflightReport
    const check = checkOf(report, 'probes.commands')
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(check.detail.includes('T1'), check.detail)
    assert.ok(check.detail.includes('scripts/gen-check.mjs'), check.detail)

    // 互环依赖不会死循环，未命中的脚本仍报 red
    const cyclic = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', scope: ['docs/a.md'], dependsOn: ['T2'] },
        { id: 'T2', scope: ['docs/b.md'], dependsOn: ['T1'] },
      ],
      probes: [{ id: 'T1', cmd: 'node', args: ['scripts/never-created.mjs'] }],
    })) as unknown as PreflightReport
    assert.equal(checkOf(cyclic, 'probes.commands').level, 'red')
  })

  test('A3e 反例：脚本仅在后续或无关任务 scope、空 scope、宽通配、或仓外路径中 → 仍 red', async () => {
    const ops = await boot()
    const negativeCases: readonly {
      label: string
      tasks: readonly Record<string, unknown>[]
      probes: readonly Record<string, unknown>[]
    }[] = [
      {
        label: 'downstream-task-scope',
        tasks: [
          { id: 'T1', scope: ['docs/t1.md'] },
          { id: 'T2', scope: ['scripts/t2-only.mjs'], dependsOn: ['T1'] },
        ],
        probes: [{ id: 'T1', cmd: 'node', args: ['scripts/t2-only.mjs'] }],
      },
      {
        label: 'empty-scope',
        tasks: [{ id: 'T1', scope: [] }],
        probes: [{ id: 'T1', cmd: 'node', args: ['scripts/missing.mjs'] }],
      },
      {
        label: 'broad-scope',
        tasks: [{ id: 'T1', scope: ['**'] }],
        probes: [{ id: 'T1', cmd: 'node', args: ['scripts/missing.mjs'] }],
      },
      {
        label: 'outside-cwd',
        tasks: [{ id: 'T1', scope: ['scripts/missing.mjs'] }],
        probes: [{ id: 'T1', cmd: 'node', args: ['../outside-missing.mjs'] }],
      },
    ]
    for (const item of negativeCases) {
      const report = value(await ops.call({
        op: 'guard.preflight',
        sessionId: ops.sessionId,
        tasks: item.tasks,
        probes: item.probes,
      })) as unknown as PreflightReport
      const check = checkOf(report, 'probes.commands')
      assert.equal(check.level, 'red', `${item.label}: ${JSON.stringify(check)}`)
    }
  })
})

describe('T5-A4 · `pnpm run <缺失>` / `pnpm <缺失>` → red', () => {
  test('A4a scripts 里没有的脚本名 → red 并点名；存在的 → green', async () => {
    const ops = await boot()
    writeFileSync(
      join(ops.cwd, 'package.json'),
      JSON.stringify({ name: 't5-fixture', scripts: { build: 'tsc', test: 'vitest run' } }, null, 2),
    )
    const missingRun = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args: ['run', 'definitely-missing'] }])
    assert.equal(missingRun.level, 'red', JSON.stringify(missingRun))
    assert.ok(missingRun.detail.includes('definitely-missing'), missingRun.detail)
    assert.ok((missingRun.fix ?? '').trim() !== '', '红灯必须给修复建议')

    const missingShort = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args: ['definitely-missing'] }])
    assert.equal(missingShort.level, 'red', JSON.stringify(missingShort))
    assert.ok(missingShort.detail.includes('definitely-missing'), missingShort.detail)

    for (const args of [['run', 'build'], ['build'], ['run', 'test']]) {
      const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args }])
      assert.equal(check.level, 'green', `${args.join(' ')}: ${JSON.stringify(check)}`)
    }
  })

  test('A4b 反例：`pnpm exec` / `pnpm test` / `pnpm install` 不被当成缺失脚本', async () => {
    const ops = await boot()
    // 一个**故意不含** exec/test/install 的 scripts 表：只要检查把它们当脚本名，
    // 就会立刻红掉，这正是否例要证明的。
    writeFileSync(
      join(ops.cwd, 'package.json'),
      JSON.stringify({ name: 't5-fixture', scripts: { build: 'tsc' } }, null, 2),
    )
    const exec = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args: ['exec', 'vitest', 'run'] }])
    assert.equal(exec.level, 'green', JSON.stringify(exec))
    // 本任务自己的两张必选探针就是这两个 argv（`pnpm exec tsc --noEmit` /
    // `pnpm exec vitest run --project channel …`）：驱动这次改动的卡片必须过得了
    // 它自己新增的检查，否则第一天就会把真实交接卡拦在门口。
    for (const args of [
      ['exec', 'tsc', '--noEmit'],
      ['exec', 'vitest', 'run', '--project', 'channel', 'tests/channel/guard-preflight.spec.ts'],
    ]) {
      const check = await probeCheckOf(ops, [{ id: 'C13', cmd: 'pnpm', args }])
      assert.equal(check.level, 'green', `${args.join(' ')}: ${JSON.stringify(check)}`)
    }
    for (const builtin of ['test', 'install', 'i', 'add', 'dlx', 'why']) {
      const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args: [builtin] }])
      assert.equal(check.level, 'green', `${builtin}: ${JSON.stringify(check)}`)
    }
  })

  test('A4c package.json 解析失败 → yellow 并说明无法核对（不是通过）', async () => {
    const ops = await boot()
    writeFileSync(join(ops.cwd, 'package.json'), '{ this is not json')
    const check = await probeCheckOf(ops, [{ id: 'P1', cmd: 'pnpm', args: ['run', 'build'] }])
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.match(check.detail, /package\.json/, check.detail)
    assert.ok((check.fix ?? '').trim() !== '', '黄灯必须给修复建议')
  })
})

describe('T5-A5 · 无探针 → 既有 gray 逐字不变', () => {
  test('A5a 空探针表仍是那条「已跳过」', async () => {
    const ops = await boot()
    const check = await probeCheckOf(ops, [])
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.detail, '未配置探针命令，已跳过')
    assert.equal(check.fix, undefined)
  })
})

// ── T5-B ───────────────────────────────────────────────────────────────────
//
//   B1 整仓通配（`**` / `*`）、`.git/**` → yellow 结构化告警；合法新建子目录仍 green
//   B2 绝对路径 / `..` 仍在解析层 badRequest（不因新检查变成半通过）
//   B3 全局 acceptance 为空 → yellow「评估器无判据」；非空 → 不新增告警
//   B4 caller 提供 per-task acceptance（additive 可选字段）且为空 → yellow 点名 task id；
//      未提供 → 不告警（旧客户端零变化）；类型非法 → 与其它字段同一条纪律，badRequest

async function scopeCheckOf(ops: Ops, tasks: readonly Record<string, unknown>[]): Promise<PreflightCheck> {
  const report = value(await ops.call({
    op: 'guard.preflight',
    sessionId: ops.sessionId,
    tasks,
  })) as unknown as PreflightReport
  return checkOf(report, 'tasks.scope')
}

async function acceptanceCheckOf(ops: Ops, body: Record<string, unknown>): Promise<PreflightCheck> {
  const report = value(await ops.call({
    op: 'guard.preflight',
    sessionId: ops.sessionId,
    ...body,
  })) as unknown as PreflightReport
  return checkOf(report, 'rules.acceptance')
}

describe('T5-B1 · 整仓通配 / .git → 结构化告警，合法新目录仍 green', () => {
  test('B1a 整仓通配逐条点名 → yellow；同一调用里的 `src/**` 不在告警清单', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const check = await scopeCheckOf(ops, [
      { id: 'T1', scope: ['**'] },
      { id: 'T2', scope: ['*'] },
      { id: 'T3', scope: ['src/**'] },
    ])
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('**'), check.detail)
    assert.equal(check.detail.includes('src/**'), false, '带目录锚点的通配是合法授权：' + check.detail)
    assert.ok((check.fix ?? '').trim() !== '', '黄灯必须给修复建议')
  })

  test('B1b `.git/**` / `.git/config` → yellow，但 `.github/**` 不能被 `.git` 前缀误伤', async () => {
    const ops = await boot()
    const gitOrg = await scopeCheckOf(ops, [
      { id: 'T1', scope: ['.git/**'] },
      { id: 'T2', scope: ['.git/config'] },
    ])
    assert.equal(gitOrg.level, 'yellow', JSON.stringify(gitOrg))
    assert.ok(gitOrg.detail.includes('.git/**'), gitOrg.detail)

    const github = await scopeCheckOf(ops, [{ id: 'T1', scope: ['.github/workflows/ci.yml'] }])
    assert.equal(github.level, 'green', JSON.stringify(github))
  })

  test('B1c 反例（红线）：发车后新建的合法子目录必须仍 green，只提示「将新建」', async () => {
    const ops = await boot()
    const check = await scopeCheckOf(ops, [
      { id: 'T1', scope: ['evidence/t5-new/T1/'] },
      { id: 'T2', scope: ['evidence/t5-new/T2/'] },
    ])
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.match(check.detail, /新建/, check.detail)
    assert.equal(check.fix, undefined, '合法新目录没有可修的东西')
  })
})

describe('T5-B2 · 绝对路径 / `..` 仍在解析层 badRequest', () => {
  test('B2a 四种越界形状都是结构化拒绝，不是「新检查放行」', async () => {
    const ops = await boot()
    const cases: Record<string, unknown>[] = [
      { tasks: [{ id: 'T1', scope: ['/etc/passwd'] }] },
      { tasks: [{ id: 'T1', scope: ['..'] }] },
      { tasks: [{ id: 'T1', scope: ['src/../escape.ts'] }] },
      { tasks: [{ id: 'T1', scope: [''] }] },
    ]
    for (const extra of cases) {
      const reply = await ops.call({ op: 'guard.preflight', sessionId: ops.sessionId, ...extra })
      assert.equal(codeOf(reply), REDLINE_ERROR.badRequest, JSON.stringify(extra))
    }
  })
})

describe('T5-B3 · 全局 acceptance 为空 → yellow（评估器无判据）', () => {
  test('B3a 空验收 → yellow 点名「没有判据」；非空 → 一行都不多（历史七行）', async () => {
    const ops = await boot()
    const empty = await acceptanceCheckOf(ops, { acceptance: '' })
    assert.equal(empty.level, 'yellow', JSON.stringify(empty))
    assert.match(empty.detail, /判据|验收/, empty.detail)
    assert.ok((empty.fix ?? '').trim() !== '', '黄灯必须给修复建议')

    const filled = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '所有任务 DONE，probes 全绿',
    })) as unknown as PreflightReport
    assert.equal(filled.checks.some(check => check.id === 'rules.acceptance'), false,
      '验收非空时不该多出一行：' + JSON.stringify(filled.checks.map(check => check.id)))
    assert.equal(filled.checks.length, 7, '历史载荷仍是七行')
  })
})

describe('T5-B4 · per-task acceptance（additive 可选字段）', () => {
  test('B4a 显式给空 → yellow 只点名那个任务；未提供该字段的任务不告警', async () => {
    const ops = await boot()
    const check = await acceptanceCheckOf(ops, {
      acceptance: '所有任务 DONE',
      tasks: [
        { id: 'T1', scope: ['src'], acceptance: '' },
        { id: 'T2', scope: ['src'], acceptance: '文件存在' },
        { id: 'T3', scope: ['src'] },
      ],
    })
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('T1'), check.detail)
    assert.equal(check.detail.includes('T2'), false, '有验收的任务不该被点名：' + check.detail)
    assert.equal(check.detail.includes('T3'), false, '没提供该字段的任务不该被点名：' + check.detail)
  })

  test('B4b 旧客户端（完全不传 tasks[].acceptance）→ 不新增告警，仍是七行', async () => {
    const ops = await boot()
    // 两个任务的写域故意**不重叠**：本格的被测量是“没给 acceptance 就不要多出一行”，
    // 不是写域规则；重叠并发写域现在会（正确地）多出一行 `tasks.plan`（docs/26 B7）。
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      acceptance: '所有任务 DONE',
      tasks: [{ id: 'T1', scope: ['src'] }, { id: 'T2', scope: ['docs'] }],
    })) as unknown as PreflightReport
    assert.equal(report.checks.some(check => check.id === 'rules.acceptance'), false,
      '没提供该字段就不许告警：' + JSON.stringify(report.checks.map(check => check.id)))
    assert.equal(report.checks.length, 7)
  })

  test('B4c 类型非法 → 与其它字段同一条纪律：结构化拒绝，不静默忽略', async () => {
    const ops = await boot()
    const reply = await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', scope: ['src'], acceptance: 5 }],
    })
    assert.equal(codeOf(reply), REDLINE_ERROR.badRequest, JSON.stringify(reply))
  })
})

// ── T5-D ───────────────────────────────────────────────────────────────────
//
//   D1 新检查跑完：工作区 / home 逐字节不变，零 create / followup / goal；并发一致
//   D2 既有 7 项的 id/level/文案对历史输入逐字不变

describe('T5-D1 · 新增检查仍然 100% 只读、零执行', () => {
  test('D1a 把三类新触发同时拉满，仍然一个字节都不写', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    writeFileSync(join(ops.cwd, 'src', 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(ops.cwd, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'tsc' } }))
    const canary = join(ops.cwd, 't5-d1-canary')
    const before = `${snapshot(ops.cwd)}\n--\n${snapshot(ops.home)}`
    const call = async (): Promise<PreflightReport> => value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        { id: 'T1', scope: ['**'], acceptance: '' },
        { id: 'T2', scope: ['evidence/t5-d1/T2/'] },
      ],
      probes: [
        { id: 'P1', cmd: 'node', args: ['scripts/definitely-missing-t5.mjs'] },
        { id: 'P2', cmd: 'pnpm', args: ['run', 'definitely-missing'] },
        { id: 'P3', cmd: 'mkdir', args: ['-p', canary] },
        { id: 'P4', cmd: 'sh', args: ['-c', 'true', '&&', 'true'] },
      ],
      acceptance: '',
    })) as unknown as PreflightReport
    const report = await call()
    assert.ok(report.checks.length > 0)
    assert.equal(existsSync(canary), false, '任何探针都不得被真的执行')
    assert.equal(`${snapshot(ops.cwd)}\n--\n${snapshot(ops.home)}`, before, '预检写了文件')
    assert.equal(ops.creates.length, 0, '预检建了会话')
    assert.equal(ops.followups.length, 0, '预检发了消息')
    assert.equal(ops.flushes.length, 0)
    assert.deepEqual(ops.goals, { create: 0, resume: 0, edit: 0, block: 0, complete: 0 })

    // 并发：同一输入三路并发，判定逐项一致（只有 stopwatch 允许不同）。
    const verdicts = (report: PreflightReport): string => JSON.stringify(
      report.checks.map(check => ({ id: check.id, level: check.level, detail: check.detail })),
    )
    const three = await Promise.all([call(), call(), call()])
    for (const one of three) assert.equal(verdicts(one), verdicts(report))
  })
})

describe('T5-D2 · 既有检查对历史输入逐字不变', () => {
  test('D2a 历史输入（无探针 / 已存在 scope / 未勾工作树）的旧行原样保留', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(checkOf(report, 'probes.commands').level, 'gray')
    assert.equal(checkOf(report, 'probes.commands').detail, '未配置探针命令，已跳过')
    assert.equal(checkOf(report, 'tasks.scope').level, 'green')
    assert.equal(checkOf(report, 'tasks.scope').detail, '1 条 scope 路径都存在')
    assert.equal(checkOf(report, 'worktree.service').level, 'gray')
    assert.equal(checkOf(report, 'worktree.service').detail, '未启用独立工作树，跳过')
    assert.equal(checkOf(report, 'models.evaluator').level, 'gray')
    assert.equal(checkOf(report, 'models.evaluator').detail, '评估模型未配置，已跳过（沿用会话模型）')
    // 历史载荷的行数与 id 集合都不变：新增的验收行只在有告警时出现。
    assert.equal(report.checks.length, 7)
    assert.deepEqual(
      [...report.checks.map(check => check.id)].sort(),
      [...PREFLIGHT_IDS.filter(id => id !== 'rules.acceptance')].sort(),
    )
  })

  test('D2b 红灯仍然是诊断结果：ok:true，不是 badRequest', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      probes: [{ id: 'P1', cmd: 'definitely-not-a-command-t5' }],
    })) as unknown as PreflightReport
    assert.equal(checkOf(report, 'probes.commands').level, 'red')
  })
})

// ---------------------------------------------------------------------------
// R1 · the permission row (`permission.ledger`)
//
// A new L2 run keeps its ledger in plugin data, OUTSIDE the workspace. With the
// permission box cleared the main session cannot write it, so the pre-flight must
// say so instead of showing an all-green report — and a caller that never offered
// the switch keeps its historical rows byte for byte.
// ---------------------------------------------------------------------------
describe('guard.preflight · permission.ledger (R1)', () => {
  test('R1-6/R1-7 an L2 run without the preset is a yellow row; with it, no row at all', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const body = (extra: Record<string, unknown>): Record<string, unknown> => ({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      acceptance: '所有任务 DONE',
      guardTier: 'supervised',
      ...extra,
    })

    const off = value(await ops.call(body({}))) as unknown as PreflightReport
    const row = checkOf(off, 'permission.ledger')
    assert.equal(row.level, 'yellow', 'an unticked box must never read as green')
    assert.match(row.detail, /工作区外/)
    assert.match(row.detail, new RegExp(REDLINE_DATA_DIR_NAME))
    assert.match(row.fix ?? '', /danger-full-access/)

    const on = value(await ops.call(body({ permissionPreset: 'danger-full-access' }))) as unknown as PreflightReport
    assert.equal(on.checks.some(check => check.id === 'permission.ledger'), false)

    // Historical caller (no `guardTier`): the same answer it always got.
    const legacyBody = body({})
    delete legacyBody.guardTier
    const legacy = value(await ops.call(legacyBody)) as unknown as PreflightReport
    assert.equal(legacy.checks.some(check => check.id === 'permission.ledger'), false)
  })

  test('R1-6b a permission value that is not the one legal preset is a refusal', async () => {
    const ops = await boot()
    const answer = await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      acceptance: '所有任务 DONE',
      guardTier: 'supervised',
      permissionPreset: 'workspace-write',
    })
    assert.equal(answer.ok, false)
    const refusal = answer.ok ? undefined : answer.error as { code?: string; message?: string }
    assert.equal(refusal?.code, REDLINE_ERROR.badRequest)
    assert.match(refusal?.message ?? '', /danger-full-access/)
  })
})

// ── 复审缺陷 R1 轮（F11 / F12）：发车预检与自检 CLI 同一套结论 ──────────────
//
// R4：同一条计划在任何入口被判定，结论必须一致。这两条都是「同一个错误在 CLI
// 会报、在预检却沉默」的漏报，以及一条让人看不懂的文案。

describe('F11 · 探针点名不存在的任务：预检与 CLI 一致判红', () => {
  test('红灯落在 tasks.plan 上，并点名那个任务', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      // 探针的 id 就是它归属的任务 id；T9 不在任务表里。
      probes: [{ id: 'T9', cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
    assert.equal(plan.level, 'red')
    assert.ok(plan.detail.includes('T9'), plan.detail)
    assert.ok((plan.fix ?? '').trim() !== '', '红灯必须给修复建议')
  })

  test('探针指向真实任务时不多出这一行（反例：不能靠恒红来「通过」）', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '落盘', scope: ['src/**'] }],
      probes: [{ id: 'T1', cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(report.checks.some(check => check.id === 'tasks.plan'), false, JSON.stringify(report.checks))
  })
})

describe('F12 · tasks.scope 的文案：没有新建 scope 时不说「0 条…（无）」', () => {
  test('只有引入路径时，只说被引入的那一条', async () => {
    const ops = await boot()
    // 落点此刻不存在，但它由 carryIn 在发车后**确定**引入，不属于“将要新建”的猜测。
    const check = await scopeCheckOf(ops, [{
      id: 'T1',
      scope: ['scripts/from-other.mjs'],
      carryIn: [{ from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/from-other.mjs' }],
    }])
    assert.equal(check.level, 'green', JSON.stringify(check))
    // F4：每条引入单独列出并带状态词，不再只给一个总数。
    assert.ok(check.detail.includes('1 条引入：'), check.detail)
    assert.ok(check.detail.includes('scripts/from-other.mjs（发车后引入）'), check.detail)
    // 反例：旧的拼接会留下「0 条 scope 还不存在……（无）」这种自相矛盾的半句。
    assert.equal(check.detail.includes('（无）'), false, check.detail)
    assert.equal(check.detail.includes('0 条'), false, check.detail)
  })

  test('既没有新建也没有引入时，仍是原来那句「都存在」', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const check = await scopeCheckOf(ops, [{ id: 'T1', scope: ['src/**'] }])
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.detail, '1 条 scope 路径都存在')
  })
})

// ── F16（第三轮复审）：没有任务表 / 探针没显式给 id 时不许误报 `tasks.plan` ──
//
// 判定表（`docs/26` §八 F16）：
//
//   F16-1 只传 `probes`（历史载荷，没有任务表）→ **不出现** `tasks.plan` 行。
//         任务表缺失本身是另一个问题；再叠一条「表里没有这个任务」等于把
//         「没有表」说成「表里没这个任务」。
//   F16-2 任务表在 + 探针**显式** `id: 'T9'` → 红且点名 T9（与自检 CLI 同一结论）。
//   F16-3 探针省略 `id`（只有 cmd/args）→ 不因「归属」判红：回退值 `cmd` 不是任务 id。
//
// 三个方向都对，才说明这次修的是误报，而不是把一条规则关掉。
describe('F16 · 没有任务表 / 探针没显式给 id 时不误报 tasks.plan', () => {
  test('F16-1 只传 probes（历史载荷）→ 不出现 tasks.plan 行', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      probes: [{ cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks.map(check => check.id)),
    )
  })

  test('F16-2 任务表在 + 探针显式 id 指向不存在的任务 → 红且点名（反例：不许恒绿）', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', scope: ['src/**'] }],
      probes: [{ id: 'T9', cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = checkOf(report, 'tasks.plan')
    assert.equal(plan.level, 'red')
    assert.ok(plan.detail.includes('T9'), plan.detail)
  })

  test('F16-3 探针省略 id（只有 cmd/args）+ 任务表在 → 不因归属判红', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', scope: ['src/**'] }],
      // 老调用方：探针只有 cmd/args。回退出来的 id 是 `node`，它不是任务 id。
      probes: [{ cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks.map(check => check.id)),
    )
  })
})

// ── F22（第四轮复审）：落点冲突必须在发车预检里就是红灯 ─────────────────────
//
// 卡里显式写了 `dependsOn` 时，写域重叠被「有前后依赖的父子目录不算冲突」豁免；
// 于是「两个任务把不同来源引到同一个落点」过去在预检里是绿的，要到 `guard.prepare`
// 才被拒。同一条判定（纯函数只有一份）现在也接进了 `tasks.plan`，三处结论一致。
describe('F22 · 落点冲突在发车预检里就是红灯', () => {
  /** 一张 T2 依赖 T1 的卡：写域重叠被依赖豁免，只剩「同落点异源」这一条变量。 */
  function planTasks(cwd: string, sameDestination: boolean): Record<string, unknown>[] {
    mkdirSync(join(cwd, 'prev'), { recursive: true })
    writeFileSync(join(cwd, 'prev', 'a.mjs'), "console.log('a')\n", 'utf8')
    writeFileSync(join(cwd, 'prev', 'b.mjs'), "console.log('b')\n", 'utf8')
    return [
      {
        id: 'T1',
        scope: ['evidence/T1/'],
        carryIn: [{ from: join(cwd, 'prev', 'a.mjs'), path: 'scripts/shared.mjs' }],
      },
      {
        id: 'T2',
        scope: ['evidence/T2/'],
        dependsOn: ['T1'],
        carryIn: [{
          from: join(cwd, 'prev', 'b.mjs'),
          path: sameDestination ? 'scripts/shared.mjs' : 'scripts/other.mjs',
        }],
      },
    ]
  }

  test('同落点异源 → tasks.plan 红灯并含冲突文案、点名两个任务', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: planTasks(ops.cwd, true),
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = checkOf(report, 'tasks.plan')
    assert.equal(plan.level, 'red', JSON.stringify(plan))
    assert.ok(plan.detail.includes('被两条引入声明指向同一个位置'), plan.detail)
    assert.ok(plan.detail.includes('T1') && plan.detail.includes('T2'), plan.detail)
    // 红灯必须带一条**能照着做**的修复建议：只说「有冲突」等于拦人。
    assert.ok((plan.fix ?? '').includes('同一个引入落点只留给一条声明'), plan.fix ?? '')
  })

  test('反例：不同落点 → 不出现 tasks.plan 行（不能靠恒红「通过」）', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: planTasks(ops.cwd, false),
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks.map(check => check.id)),
    )
  })
})

/**
 * F22 × F20：仅大小写不同的两个落点，预检必须跟随**本机**的大小写语义。
 *
 * 上面那条用例只覆盖「落点字面相同」，不会因为预检少传 `caseInsensitive` 而变红；
 * 于是「预检真的把唯一那个辅助函数接上了」没人守。期望值取自**磁盘取证 helper**
 * （`tests/helpers/case-sensitivity-facts.ts`：直接问磁盘「翻转拼写是否解析到同一个
 * `dev + ino`」），它与被测的 `host/card-lint` 的 `caseInsensitiveFileSystemAt()`
 * 是两条独立路线 —— 拿被测函数当期望值等于把实现抄一遍。规则本身由纯函数用例用
 * 显式 true/false 判死。
 */
describe('F22 × F20 · 发车预检的落点冲突跟随本机大小写语义', () => {
  test('macOS/Windows 在 tasks.plan 判红，大小写敏感平台不出现该行', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'prev'), { recursive: true })
    writeFileSync(join(ops.cwd, 'prev', 'a.mjs'), "console.log('a')\n", 'utf8')
    writeFileSync(join(ops.cwd, 'prev', 'b.mjs'), "console.log('b')\n", 'utf8')
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [
        {
          id: 'T1',
          scope: ['evidence/T1/'],
          carryIn: [{ from: join(ops.cwd, 'prev', 'a.mjs'), path: 'scripts/A.mjs' }],
        },
        {
          id: 'T2',
          scope: ['evidence/T2/'],
          dependsOn: ['T1'],
          carryIn: [{ from: join(ops.cwd, 'prev', 'b.mjs'), path: 'scripts/a.mjs' }],
        },
      ],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    // 期望值来自磁盘事实（独立的 lstat 取证），不是来自被测的探测函数。
    if (await caseInsensitiveFactsAt(ops.cwd)) {
      assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
      assert.equal(plan.level, 'red', JSON.stringify(plan))
      assert.ok(plan.detail.includes('被两条引入声明指向同一个位置'), plan.detail)
      return
    }
    // 反例：大小写敏感平台（Linux）上这是两个文件，不许误判成冲突。
    assert.equal(plan, undefined, JSON.stringify(plan))
  })
})

// ── F29 · 引入落点 vs 基线（2026-12-09 发车失败的直接原因） ────────────────
//
// 落地只做新增：落点在基线（发车后检出的那个提交）里已存在且内容不同时，发车
// 必然在 worktree finalize 阶段被拒。这条事实在预检阶段就能判（`git rev-parse
// --verify --quiet HEAD:<路径>` + `git hash-object <来源>`），过去却要等检出建好、
// 一个 752 MB 的工作树留在盘上之后才炸。

function gitIn(cwd: string, args: readonly string[]): void {
  execFileSync('git', [...args], {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'spec',
      GIT_AUTHOR_EMAIL: 'spec@example.com',
      GIT_COMMITTER_NAME: 'spec',
      GIT_COMMITTER_EMAIL: 'spec@example.com',
    },
  })
}

/** 一个真的 git 仓：`apps/web/scripts/verify-web.mjs` 已被跟踪，内容由调用方给。 */
function gitWorkspaceWithTrackedScript(content: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'preflight-git-'))
  workspaces.push(cwd)
  gitIn(cwd, ['init', '--quiet'])
  mkdirSync(join(cwd, 'apps', 'web', 'scripts'), { recursive: true })
  writeFileSync(join(cwd, 'apps', 'web', 'scripts', 'verify-web.mjs'), content, 'utf8')
  gitIn(cwd, ['add', '--', 'apps/web/scripts/verify-web.mjs'])
  gitIn(cwd, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline'])
  return cwd
}

/** 仓外的一个来源文件（上一轮工作树里的那个产物）。 */
function sourceFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-src-'))
  workspaces.push(dir)
  const file = join(dir, 'carried.mjs')
  writeFileSync(file, content, 'utf8')
  return file
}

describe('F29 · 引入落点已在基线存在：预检判红，不再等检出建好才炸', () => {
  test('落点在基线存在且内容不同 → tasks.plan 红，scope 行标「与基线冲突」', async () => {
    const cwd = gitWorkspaceWithTrackedScript('baseline\n')
    const from = sourceFile('carried\n')
    const ops = await boot({ cwd })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{
        id: 'T1',
        scope: ['apps/web/scripts/verify-web.mjs'],
        carryIn: [{ from, path: 'apps/web/scripts/verify-web.mjs' }],
      }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
    assert.equal(plan.level, 'red', JSON.stringify(plan))
    assert.ok(plan.detail.includes('apps/web/scripts/verify-web.mjs'), plan.detail)
    assert.ok(plan.detail.includes('已存在且内容不同'), plan.detail)
    assert.ok((plan.fix ?? '').trim() !== '', '红灯必须给修复建议')
    // F4：每条引入单独列出并带状态词，出事的那条不再被「scope 已存在」吞掉。
    const scope = checkOf(report, 'tasks.scope')
    assert.ok(scope.detail.includes('（与基线冲突）'), scope.detail)
  })

  test('落点内容与基线逐字相同 → 不判红（落地本来就允许）', async () => {
    const cwd = gitWorkspaceWithTrackedScript('same bytes\n')
    const from = sourceFile('same bytes\n')
    const ops = await boot({ cwd })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{
        id: 'T1',
        scope: ['apps/web/scripts/verify-web.mjs'],
        carryIn: [{ from, path: 'apps/web/scripts/verify-web.mjs' }],
      }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(report.checks.some(check => check.id === 'tasks.plan'), false, JSON.stringify(report.checks))
    assert.ok(checkOf(report, 'tasks.scope').detail.includes('（与基线相同）'), checkOf(report, 'tasks.scope').detail)
  })

  test('落点不在基线 → 绿，标注「发车后引入」', async () => {
    const cwd = gitWorkspaceWithTrackedScript('baseline\n')
    const from = sourceFile('brand new\n')
    const ops = await boot({ cwd })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{
        id: 'T1',
        scope: ['evidence/T1/'],
        carryIn: [{ from, path: 'apps/web/scripts/verify-home-redesign.mjs' }],
      }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(report.checks.some(check => check.id === 'tasks.plan'), false, JSON.stringify(report.checks))
    assert.ok(checkOf(report, 'tasks.scope').detail.includes('（发车后引入）'), checkOf(report, 'tasks.scope').detail)
  })
})

// ── F32 · 基线引用与大小写语义要真的走到预检里 ────────────────────────────
//
// 单元用例只能证明判定函数本身对；这两条证明**接线**对：`worktreeFrom` 与卷的
// 大小写事实必须真的传进那条判定，否则「预检看 HEAD、发车看分支」会换个理由重演。

/** 一个真的 git 仓，并在 `branch` 上额外提交一个文件（不动调用方的检出分支）。 */
function gitWorkspaceWithBranchFile(branch: string, path: string, content: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'preflight-git-branch-'))
  workspaces.push(cwd)
  execFileSync('git', ['init', '--quiet'], { cwd })
  writeFileSync(join(cwd, 'README.md'), 'base\n', 'utf8')
  execFileSync('git', ['add', '--', 'README.md'], { cwd })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base'], { cwd })
  const base = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  execFileSync('git', ['checkout', '-q', '-B', branch], { cwd })
  mkdirSync(join(cwd, path, '..'), { recursive: true })
  writeFileSync(join(cwd, path), content, 'utf8')
  execFileSync('git', ['add', '--', path], { cwd })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `${branch}:${path}`], { cwd })
  execFileSync('git', ['checkout', '-q', base], { cwd })
  return cwd
}

describe('F32 · 预检按 worktreeFrom 指定的那棵树判引入落点', () => {
  test('落点只在基础分支里存在且内容不同 → tasks.plan 红；不给 worktreeFrom 时不红', async () => {
    const cwd = gitWorkspaceWithBranchFile('release', 'apps/web/scripts/verify-web.mjs', 'release-version\n')
    const from = sourceFile('carried\n')
    const ops = await boot({ cwd })
    const tasks = [{
      id: 'T1',
      scope: ['apps/web/scripts/verify-web.mjs'],
      carryIn: [{ from, path: 'apps/web/scripts/verify-web.mjs' }],
    }]

    // 不给 worktreeFrom：检出的是 HEAD，这个路径在 HEAD 里确实不存在。
    const onHead = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks,
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(onHead.checks.some(check => check.id === 'tasks.plan'), false, JSON.stringify(onHead.checks.map(c => c.id)))

    // 给了 worktreeFrom: 检出的就是那个分支 —— 它里面已经有这个文件，且内容不同。
    const onRelease = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks,
      worktree: true,
      worktreeFrom: 'release',
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = onRelease.checks.find(check => check.id === 'tasks.plan')
    assert.ok(plan !== undefined, JSON.stringify(onRelease.checks.map(check => check.id)))
    assert.equal(plan.level, 'red', JSON.stringify(plan))
    assert.ok(plan.detail.includes('apps/web/scripts/verify-web.mjs'), plan.detail)
  })
})

describe('F32 · 卷的大小写事实要真的传进预检的落点判定', () => {
  test('基线里是 Verify-Web.mjs、卡里写 verify-web.mjs：卷不敏感则红，敏感则绿', async () => {
    const cwd = gitWorkspaceWithTrackedScript('baseline\n')
    // 把文件改名成大小写不同的拼写，再提交（在敏感卷上这是两个不同文件，
    // 所以用 `git mv -f` 走索引层，不依赖工作区的重命名语义）。
    execFileSync('git', ['mv', 'apps/web/scripts/verify-web.mjs', 'apps/web/scripts/Verify-Web.mjs'], { cwd })
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'rename case'], { cwd })
    const from = sourceFile('carried\n')
    const ops = await boot({ cwd })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{
        id: 'T1',
        scope: ['apps/web/scripts/verify-web.mjs'],
        carryIn: [{ from, path: 'apps/web/scripts/verify-web.mjs' }],
      }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    const scope = checkOf(report, 'tasks.scope')
    // 期望值来自磁盘事实（独立的只读取证），不是来自被测的探测函数。
    if (await caseInsensitiveFactsAt(cwd)) {
      assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
      assert.equal(plan.level, 'red', JSON.stringify(plan))
      // 报错要说出基线里的真实拼写，否则人对着卡里那一行反复检查也看不出是大小写。
      assert.ok(plan.detail.includes('Verify-Web.mjs'), plan.detail)
      assert.ok(scope.detail.includes('（与基线冲突）'), scope.detail)
      return
    }
    // 反例：大小写敏感的卷上这是两个不同的文件，落点确实还不存在。
    assert.equal(plan, undefined, JSON.stringify(report.checks.map(check => check.id)))
    assert.ok(scope.detail.includes('（发车后引入）'), scope.detail)
  })
})

// ── F1（R2）：kind=refactor 的任务必须有探针 ────────────────────────────────
//
// 交接卡已经承诺「refactor 只重构不改行为，且至少一条探针」。承诺要有人兑现：
// 发车预检与自检 CLI 必须给出同一个结论（同一份纯函数），且**只**对这一种声明
// 生效 —— behavior 任务没有探针是常态（改文档、改配置），不许被一并判红。

describe('F1 · refactor / experiment 任务没有探针就在 tasks.plan 判红', () => {
  const refactorTasks = [{ id: 'T1', title: '拆分导出函数', scope: ['src/**'], kind: 'refactor' }]

  test('refactor 一条探针都没有 → tasks.plan 红灯，说清要什么并给两条改法', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: refactorTasks,
      probes: [],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
    assert.equal(plan.level, 'red', JSON.stringify(plan))
    assert.ok(plan.detail.includes('重构必须有一条能证明行为不变的探针'), plan.detail)
    assert.ok(plan.detail.includes('T1'), plan.detail)
    // 两条改法都要给，人才知道下一步做什么。
    assert.ok(plan.detail.includes('加一条探针'), plan.detail)
    assert.ok(plan.detail.includes('behavior'), plan.detail)
    assert.ok((plan.fix ?? '').trim() !== '', '红灯必须给修复建议')
  })

  test('反例：refactor 有一条探针 → 不出现 tasks.plan 行', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: refactorTasks,
      probes: [{ id: 'T1', cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks),
    )
  })


  test('experiment 一条探针都没有 → tasks.plan 红灯，说清实验要可复现的探针', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '调参实验', scope: ['src/**'], kind: 'experiment' }],
      probes: [],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    const plan = report.checks.find(check => check.id === 'tasks.plan')
    assert.ok(plan !== undefined, JSON.stringify(report.checks.map(check => check.id)))
    assert.equal(plan.level, 'red', JSON.stringify(plan))
    assert.ok(plan.detail.includes('实验/调优必须有一条可复现的探针'), plan.detail)
    assert.ok(plan.detail.includes('T1'), plan.detail)
    assert.ok(plan.detail.includes('加一条探针'), plan.detail)
  })

  test('反例：experiment 有一条探针 → 不出现 tasks.plan 行', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '调参实验', scope: ['src/**'], kind: 'experiment' }],
      probes: [{ id: 'T1', cmd: 'node', args: ['-e', '0'] }],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks),
    )
  })

  test('对照：behavior（缺省）没有探针 → 不出现 tasks.plan 行（不能靠恒红「通过」）', async () => {
    const ops = await boot()
    mkdirSync(join(ops.cwd, 'src'), { recursive: true })
    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '补文档', scope: ['src/**'] }],
      probes: [],
      acceptance: '所有任务 DONE',
    })) as unknown as PreflightReport
    assert.equal(
      report.checks.some(check => check.id === 'tasks.plan'),
      false,
      JSON.stringify(report.checks),
    )
  })

  test('载荷里 kind 写错 → 调用本身被拒并点名三个允许值（不静默按 behavior 判）', async () => {
    const ops = await boot()
    const answer = await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      tasks: [{ id: 'T1', title: '拆分导出函数', scope: ['src/**'], kind: 'chore' }],
      acceptance: '所有任务 DONE',
    })
    assert.equal(answer.ok, false)
    const refusal = answer.ok ? undefined : answer.error as { code?: string, message?: string }
    assert.equal(refusal?.code, REDLINE_ERROR.badRequest)
    for (const kind of ['behavior', 'refactor', 'docs']) {
      assert.ok((refusal?.message ?? '').includes(kind), `错误文案必须点名 ${kind}：${refusal?.message ?? ''}`)
    }
  })
})

// ── P1 · 发车双绿门（体检 8 项）────────────────────────────────────────────
// 用户原话：「体检不通过时不发车」。这里钉三件事：带红灯不发、判据版本不一致不发、
// 不带 exam 的老调用方逐字不变（兼容不是放宽，是给旧卡留的原路）。
const EXAM_CARD = {
  task: '给发车口加双绿门',
  goal: '给发车口加双绿门：体检报告指纹一致且 8 项无红才建运行目录',
  acceptance: 'pnpm test 退出码 0',
  discipline: '主会话只规划/分派/审查',
}
const EXAM_TASKS = 'T1 | 双绿门 | pnpm test 退出码 0 | src/**'

/** 一份全绿的体检报告（与本用例里的 CARD/EXAM_TASKS 同一张卡）。 */
async function greenExam(cwd: string) {
  return await runExam({
    cwd,
    goal: EXAM_CARD.goal,
    acceptance: EXAM_CARD.acceptance,
    tasks: [{ id: 'T1', scope: ['src/**'], acceptance: 'pnpm test 退出码 0' }],
    costEstimate: '约 1 万 tokens',
  })
}

describe('P1 · 发车双绿门（体检 8 项）', () => {
  test('guard.preflight 的响应新增 exam（additive），旧 checks 一条不少', async () => {
    const ops = await boot()
    const report = value(await ops.call({
      op: 'guard.preflight', sessionId: ops.sessionId, tasks: [], probes: [],
    })) as unknown as Record<string, unknown>
    const exam = examReportOf(report.exam)
    assert.ok(exam !== null, 'the response must carry a complete 8-item exam')
    assert.equal(exam.items.length, 8)
    assert.deepEqual(
      (report.checks as { id: string }[]).map(check => check.id).sort(),
      [...PREFLIGHT_IDS].sort(),
    )
  })

  test('E12 · 不带 exam 的老调用方：发车行为不变，也不多写体检文件', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS,
    }))
    const root = String(prepared.root)
    assert.equal(existsSync(join(root, EXAM_REPORT_JSON)), false)
    assert.equal(existsSync(join(root, EXAM_REPORT_MD)), false)
    assert.equal(prepared.examFiles, undefined)
  })

  // ── L1–L4：来自 Action Card 的发车必须带体检报告（宿主兜底）──────────────
  //
  // 卡片身份用真实字段 `cardId`：`guard.preflight` 早就在读它（同一张卡的
  // 可比投影），Action Card 的点击路径也一直有 `proposal.cardId`。这里把它接到
  // 发车口：**带身份 = 这张卡，必须自证体检过**；不带身份 = 历史调用方，逐字不变。
  const CARD_ID = 'card-preflight-1'

  function runsRootOf(ops: Ops): string {
    return join(ops.home, REDLINE_DATA_DIR_NAME, 'runs')
  }

  test('L1 · 带卡片身份但没有 exam → 拒绝，且不留下运行目录', async () => {
    const ops = await boot()
    const reply = await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, cardId: CARD_ID,
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    const refusal = reply.error as { code?: string, message?: string }
    assert.equal(refusal.code, REDLINE_ERROR.badRequest)
    // 文案说人话：用户读完知道下一步是「跑一次发车体检」。
    assert.match(refusal.message ?? '', /这张卡还没体检/)
    assert.match(refusal.message ?? '', /8 项没有红灯/)
    assert.equal(existsSync(runsRootOf(ops)), false, '被拒的发车不许留下运行目录')
  })

  test('L2 · 带卡片身份 + 全绿 exam → 放行并落 preflight.json / preflight.md', async () => {
    const ops = await boot()
    const exam = await greenExam(ops.cwd)
    assert.equal(exam.ok, true, JSON.stringify(exam.items))
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, cardId: CARD_ID, exam,
    }))
    const root = String(prepared.root)
    assert.deepEqual(prepared.examFiles, [EXAM_REPORT_JSON, EXAM_REPORT_MD])
    assert.equal(existsSync(join(root, EXAM_REPORT_JSON)), true)
    assert.equal(existsSync(join(root, EXAM_REPORT_MD)), true)
    // 报告里记的是这份卡的指纹：发车后回头查得到当时按哪套判据过的。
    const json = JSON.parse(readFileSync(join(root, EXAM_REPORT_JSON), 'utf8')) as {
      readonly fingerprint?: string
      readonly items?: readonly unknown[]
    }
    assert.equal(json.fingerprint, exam.fingerprint)
    assert.equal(json.items?.length, 8)
  })

  test('L3 · 带卡片身份 + 一项红 → 拒绝，且不留下运行目录', async () => {
    const ops = await boot()
    // 缺预估花费 = 第 7 项红（判据本身不再另写一份，直接跑共享的 runExam）。
    const redExam = await runExam({
      cwd: ops.cwd,
      goal: EXAM_CARD.goal,
      acceptance: EXAM_CARD.acceptance,
      tasks: [{ id: 'T1', scope: ['src/**'], acceptance: EXAM_CARD.acceptance }],
    })
    assert.equal(redExam.ok, false)
    const reply = await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, cardId: CARD_ID, exam: redExam,
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    assert.equal((reply.error as { code?: string }).code, REDLINE_ERROR.badRequest)
    assert.match((reply.error as { message?: string }).message ?? '', /体检有 1 项红灯/)
    assert.equal(existsSync(runsRootOf(ops)), false, '红灯发车不许留下运行目录')
  })

  test('L4 · 不带卡片身份的老调用 → 行为逐字不变（无 exam 也照旧建目录）', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS,
    }))
    assert.ok(existsSync(String(prepared.root)), '老调用仍要能建运行目录')
    assert.equal(prepared.examFiles, undefined, '老调用不许多写体检文件')
  })

  test('L4b · 空白 cardId 视同没有卡片身份（老载荷的空串不升级成硬门）', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, cardId: '   ',
    }))
    assert.ok(existsSync(String(prepared.root)))
    assert.equal(prepared.examFiles, undefined)
  })

  test('L4c · cardId 形状不对 → 调用方的错，不是静默当成老调用', async () => {
    const ops = await boot()
    const reply = await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, cardId: 42,
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    assert.equal((reply.error as { code?: string }).code, REDLINE_ERROR.badRequest)
    assert.match((reply.error as { message?: string }).message ?? '', /cardId/)
    assert.equal(existsSync(runsRootOf(ops)), false)
  })

  test('L4d · 带卡片身份 + 读不懂的 exam → 拒绝且无运行目录（缺一项不等于绿）', async () => {
    const ops = await boot()
    const green = await greenExam(ops.cwd)
    const reply = await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...EXAM_CARD,
      tasks: EXAM_TASKS,
      cardId: CARD_ID,
      exam: { ...green, items: green.items.slice(0, 7) },
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    assert.match((reply.error as { message?: string }).message ?? '', /complete pre-flight report|re-run the pre-flight/)
    assert.equal(existsSync(runsRootOf(ops)), false)
  })

  test('E11 · 卡带 exam 且第 3 项红 → 拒绝发车，且不落任何台账', async () => {
    const ops = await boot()
    const redExam = await runExam({
      cwd: ops.cwd,
      goal: EXAM_CARD.goal,
      acceptance: '产出 evidence/x/r.md',
      tasks: [{ id: 'T1', scope: ['src/**'], acceptance: '产出 evidence/x/r.md' }],
      costEstimate: '约 1 万 tokens',
    })
    assert.equal(redExam.ok, false)
    const reply = await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...EXAM_CARD,
      tasks: 'T1 | 体检 | 产出 evidence/x/r.md | src/**',
      exam: redExam,
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    const refusal = reply.error as { code?: string, message?: string }
    assert.equal(refusal.code, REDLINE_ERROR.badRequest)
    assert.match(refusal.message ?? '', /体检有 1 项红灯/)
    // 双绿门在 prepareGuardRun 之前：拒绝不能留下任何运行目录。
    assert.equal(existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'runs')), false)
  })

  test('E10 · 指纹与当前常量不同 → 拒绝，文案含两个版本号', async () => {
    const ops = await boot()
    const mismatched = { ...(await greenExam(ops.cwd)), version: '0', fingerprint: 'deadbeefcafe' }
    const reply = await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...EXAM_CARD,
      tasks: EXAM_TASKS,
      exam: mismatched,
    })
    assert.equal(reply.ok, false, JSON.stringify(reply))
    const message = (reply.error as { message?: string }).message ?? ''
    assert.match(message, /体检规则版本不一致/)
    assert.match(message, /体检 0:deadbeef/)
    assert.match(message, /运行 1:/)
  })

  test('带 exam 且全绿 → 放行，并把 preflight.json / preflight.md 写进运行目录', async () => {
    const ops = await boot()
    const exam = await greenExam(ops.cwd)
    assert.equal(exam.fingerprint, examFingerprint())
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...EXAM_CARD, tasks: EXAM_TASKS, exam,
    }))
    const root = String(prepared.root)
    assert.deepEqual(prepared.examFiles, [EXAM_REPORT_JSON, EXAM_REPORT_MD])
    const json = JSON.parse(readFileSync(join(root, EXAM_REPORT_JSON), 'utf8')) as { items: unknown[] }
    assert.equal(json.items.length, 8)
    assert.match(readFileSync(join(root, EXAM_REPORT_MD), 'utf8'), /发车前体检/)
  })
})


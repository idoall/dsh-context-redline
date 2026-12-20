/**
 * The supervised-handoff Action Card — Host half, exercised against the REAL
 * plugin entry and the REAL op pipeline (`guard.preflight` → `guard.prepare` →
 * `anchor.plan` → `anchor.start`).
 *
 * The `actionCards` service is the only fake: DSH's own registry is not part of
 * this repository, so the kind it would register is captured and its `act` is
 * called exactly the way the registry calls it (validated details, a payload
 * from the click). Everything else — the pre-flight probes, the run ledger, the
 * anchor fingerprints, the created session — is the production code path.
 *
 * Cells: H1–H8 of `evidence/action-card-launch/requirement-table.md`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { attemptOfDecision } from '../../src/host/redline-action-card'
import { pluginDataRunRoot, pluginDataRunsRoot } from '../../src/host/goal-supervisor/run-location'
import { stableFingerprint } from '../../src/redline/manifest'
import { DANGER_FULL_ACCESS, permissionPresetOf } from '../../src/shared/redline-permission'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  SUPERVISED_HANDOFF_ACTION,
  handoffGuardPreflightFieldsOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'
import { REDLINE_EXAM_ITEMS, examReportOfItems } from '../../src/shared/redline-exam'
import SessionStore, { createSession } from '../helpers/session-store'
import { countCalls, definesLocal, importBindingsFrom, importsModule } from '../helpers/sourceGuard'

/**
 * 让宿主 `guard.preflight` 的原始回答可注入（仅本 spec 使用）：
 * `exam` 不可读/缺失/指纹不符这些分支只有把一份**原始宿主回答**喂给 `act` 才能
 * 走到真实记录路径（记 preflight-failed、不写 launching、不建运行目录）。默认委托给
 * 真实实现，既有用例行为不变。
 */
const preflightOverride = vi.hoisted(() => ({
  current: undefined as undefined | ((args: { readonly ctx: unknown; readonly call: unknown }) => Promise<unknown>),
}))

vi.mock('../../src/host/preflight-exam', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/host/preflight-exam')>()
  return {
    ...actual,
    guardPreflightWithExam: async (args: Parameters<typeof actual.guardPreflightWithExam>[0]) => {
      if (preflightOverride.current !== undefined) return await preflightOverride.current(args)
      return await actual.guardPreflightWithExam(args)
    },
  }
})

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
  readonly verbs: Record<string, { readonly writes?: true }>
  readonly act: (
    agent: { readonly id: string; readonly session: unknown },
    proposal: { readonly cardId: string; readonly action: string; readonly details: SupervisedHandoffDetails },
    verb: string,
    payload: Record<string, unknown> | undefined,
  ) => Promise<{ readonly status: string; readonly decision?: CardDecision; readonly reason?: string }>
}

interface Ops {
  readonly home: string
  readonly cwd: string
  readonly kinds: CapturedKind[]
  /** Every `permissionPresets.set` the host performed, in order. */
  readonly presets: { readonly preset: string }[]
  /** Every decision the kind recorded, in order. */
  readonly decisions: CardDecision[]
  readonly creates: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly agent: { readonly id: string; readonly session: unknown }
  /** Flip the live agent off, as a closed tab would. */
  setAgentLive(live: boolean): void
  /** Make the host refuse session creation, so `anchor.start` fails. */
  setCreateFails(fails: boolean): void
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const workspaces: string[] = []

afterEach(() => {
  preflightOverride.current = undefined
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一份当前版本、8 项齐全的体检报告（默认全绿）。 */
function examReportOf(over: Partial<Record<string, 'green' | 'yellow' | 'red' | 'gray'>> = {}) {
  return examReportOfItems(REDLINE_EXAM_ITEMS.map(item => ({
    id: item.id,
    level: over[item.id] ?? 'green',
    title: item.title,
    detail: 'ok',
  })))
}

/** 一份旧 checks 全绿的原始宿主预检回答（exam 字段由各用例自行给）。 */
function preflightAnswerWith(value: Record<string, unknown>): { readonly ok: true; readonly value: Record<string, unknown> } {
  return {
    ok: true,
    value: {
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      elapsedMs: 3,
      ...value,
    },
  }
}

async function assertNoLaunchingOrRunDir(ops: Ops): Promise<void> {
  assert.deepEqual(ops.decisions.map(decision => decision.phase), ['preflight-failed'])
  assert.equal(ops.creates.length, 0, 'anchor.start 不得运行')
  assert.equal(ops.followups.length, 0)
  assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'guard.prepare 不得运行（不建运行目录/台账）')
  assert.equal(existsSync(join(ops.cwd, '.guard')), false, '工作区不得出现 guard 运行目录')
}

function gitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'redline-card-ws-'))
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

/** The card the model would have written (validated through the real schema). */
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

/** A probe the pre-flight must refuse: the binary is not on PATH. */
const RED_DETAILS = { probes: [{ taskId: 'T1', command: 'definitely-missing-binary-xyz --version' }] }

const PAYLOAD = { strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }
/** The same click with the permission box cleared. */
const NO_PERMISSION = { ...PAYLOAD, dangerFullAccess: false }

async function boot(): Promise<Ops> {
  const home = mkdtempSync(join(tmpdir(), 'redline-card-home-'))
  homes.push(home)
  const cwd = gitRepo()
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const kinds: CapturedKind[] = []
  const decisions: CardDecision[] = []
  const creates: Record<string, unknown>[] = []
  const followups: unknown[] = []
  const presets: { readonly preset: string }[] = []

  ctx.provide('connection', {
    fetch: {
      register(route: CapturedRoute) {
        routes.push(route)
        return () => {}
      },
    },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  // The session control applies the confirmed preset through this service; a
  // missing one makes the launch fail loudly (`permission-preset-unavailable`),
  // which is why the card's own suite needs it too.
  ctx.provide('permissionPresets', {
    current() { return 'workspace-write' },
    set(_session: unknown, preset: string) { presets.push({ preset }) },
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)

  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string
  let agentLive = true
  let createFails = false
  // Every id that has a durable log: the source session, plus each created one.
  // `carrierControl.start` cold-reads the fresh id AFTER creating it and verifies
  // the first message landed, so the fake log must record the followup too.
  const logs = new Map<string, unknown[]>([[sessionId, []]])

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
      // `carrierControl.start` asks this before creating: a live session id it
      // does not know is a definite absence, which is what lets it create.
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
  // `carrierControl.start` mounts the resolved preset on the new session, so the
  // face needs `mount` exactly like the real registry.
  ctx.provide('agentPresets', {
    presetForSession: () => 'standard',
    async resolve(preset: string) { return { id: preset } },
    async mount() { return { id: 'standard' } },
    composedPreset() { return 'standard' },
  })
  ctx.provide('workingDirectory', { get: () => undefined, async set() { return undefined } })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    async create(path: string) { return { id: 'ws-1', path } },
    // `carrierControl.start` attaches the created session to this workspace, so
    // the face must answer with a real record instead of undefined.
    get(id: string) {
      return id === 'ws-1' ? { path: cwd, async attachSession() { return undefined } } : undefined
    },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', {
    context() { return () => {} },
    section() { return () => {} },
  })
  const sourceAgent = {
    id: sessionId,
    session,
    options: { provider: 'provider-a', model: 'model-a' },
  }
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
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  // The one fake: DSH's own card registry, captured exactly as the kind hands it over.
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
  assert.ok(routes.length > 0, 'the real host plugin registered its routes')
  assert.equal(kinds.length, 1, 'the card kind was registered once through the optional inject')

  return {
    home,
    cwd,
    kinds,
    presets,
    decisions,
    creates,
    followups,
    agent: sourceAgent,
    setAgentLive(live) { agentLive = live },
    setCreateFails(fails) { createFails = fails },
  }
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

/** Call the kind's `act` the way the DSH registry does. */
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

function runDir(ops: Ops, runId: string): string {
  return pluginDataRunRoot(ops.home, runId)
}

function metaOf(ops: Ops, runId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir(ops, runId), 'run.json'), 'utf8')) as Record<string, unknown>
}

function stateOf(ops: Ops, runId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir(ops, runId), 'tasks.json'), 'utf8')) as Record<string, unknown>
}

describe('supervised handoff card — registration', () => {
  test('H1 a host without actionCards never throws and never registers', async () => {
    const ctx = new Context()
    ctx.provide('dshHomePath', (...segments: string[]) => join(tmpdir(), 'unused', ...segments))
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    // No `actionCards` service: the plugin must still apply cleanly.
    await ctx.plugin(plugin, {} as never)
    assert.equal(ctx.get('actionCards'), undefined)
    // A hostile registry that throws on register must not take the panel down either.
    const hostile = new Context()
    hostile.provide('actionCards', { register() { throw new Error('duplicate action') }, record() {}, view() { return { proposals: {}, decisions: {} } } })
    await assert.doesNotReject(async () => { await hostile.plugin(plugin, {} as never) })
  })
})

describe('supervised handoff card — preflight', () => {
  test('H2 a green pre-flight is recorded as preflight-ok and creates nothing', async () => {
    const ops = await boot()
    const result = await act(ops, 'preflight', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-ok')
    const checks = result.decision?.data?.checks as { id: string, level: string }[]
    assert.ok(Array.isArray(checks) && checks.length > 0, 'the checks travel with the decision')
    assert.equal(checks.some(check => check.level === 'red'), false)
    assert.equal(ops.creates.length, 0, 'a pre-flight never creates a session')
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'a pre-flight never writes a ledger')
  })

  test('H3 a red pre-flight is recorded as preflight-failed with the reason', async () => {
    const ops = await boot()
    const result = await act(ops, 'preflight', PAYLOAD, { details: detailsOf(RED_DETAILS) })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed')
    const checks = result.decision?.data?.checks as { id: string, level: string, detail: string }[]
    const red = checks.find(check => check.level === 'red')
    assert.ok(red !== undefined, 'the red light is kept, not collapsed into "failed"')
    assert.match(red.detail, /找不到命令/)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false)
  })

  /**
   * H9/H10 —— 卡片自己的预检 verb（docs/26 R4 的“三处之一”）。
   *
   * 真实事故：T1 从另一个检出引入验收脚本，并把其中一个当探针。带 `carryIn` 时
   * 卡片预检必须记 `preflight-ok`；把声明删掉，同一张卡必须记 `preflight-failed`
   * 并保留那条红灯。这里走的是注册进 `actionCards` 的真实 kind，不是库函数。
   */
  test('H9 a carry-in card passes the card pre-flight and names the introduction', async () => {
    const ops = await boot()
    const source = mkdtempSync(join(tmpdir(), 'card-carry-'))
    workspaces.push(source)
    const script = join(source, 'verify-home-redesign.mjs')
    writeFileSync(script, "console.log('ok')\n")
    const details = detailsOf({
      tasks: [{
        id: 'T1',
        title: '接管验收入口',
        acceptance: ['探针退出码 0'],
        // 写域里没有 apps/web/scripts：这条路径只能靠 carryIn 进入写域。
        scope: ['src'],
        carryIn: [{ from: script, path: 'apps/web/scripts/verify-home-redesign.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node apps/web/scripts/verify-home-redesign.mjs' }],
    })
    const result = await act(ops, 'preflight', PAYLOAD, { details })
    assert.equal(result.decision?.phase, 'preflight-ok', JSON.stringify(result.decision?.data))
    const checks = result.decision?.data?.checks as { id: string, level: string, detail: string }[]
    assert.equal(checks.some(check => check.level === 'red'), false, JSON.stringify(checks))
    const probeRow = checks.find(check => check.id === 'probes.commands')
    assert.ok(probeRow !== undefined)
    assert.ok(probeRow.detail.includes('发车后由 T1 引入'), probeRow.detail)
  })

  test('H10 the same card without carryIn is recorded as preflight-failed', async () => {
    const ops = await boot()
    const details = detailsOf({
      tasks: [{ id: 'T1', title: '接管验收入口', acceptance: ['探针退出码 0'], scope: ['src'] }],
      probes: [{ taskId: 'T1', command: 'node apps/web/scripts/verify-home-redesign.mjs' }],
    })
    const result = await act(ops, 'preflight', PAYLOAD, { details })
    assert.equal(result.decision?.phase, 'preflight-failed')
    const checks = result.decision?.data?.checks as { id: string, level: string }[]
    assert.ok(checks.some(check => check.id === 'probes.commands' && check.level === 'red'), JSON.stringify(checks))
  })

  /**
   * P1-1（2026-12-17 审查 §2.2 第 1 条）：旧 checks 全绿但 exam 有红。
   *
   * 现场：卡上缺 `costEstimate` 时，七项旧检查全部是绿的，只有体检第 7 项红。
   * 过去宿主 `act` 只看 `handoffBlockedByOf(preflight.checks)`，于是「仅预检」记
   * `preflight-ok`，点发车先写 `launching` 再到 `guard.prepare` 才被双绿门拒绝。
   * 这里直接调用注册进 `actionCards` 的真实 kind，断言阶段与副作用都可观察。
   */
  test('P1-1 仅 exam 红（缺成本）：仅预检记 preflight-failed，不记 preflight-ok，也不建任何东西', async () => {
    const ops = await boot()
    const details = detailsOf({ costEstimate: undefined })
    const result = await act(ops, 'preflight', PAYLOAD, { details, cardId: 'card-exam-red-pre' })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
    const data = result.decision?.data ?? {}
    const checks = data.checks as { id: string; level: string }[]
    assert.ok(Array.isArray(checks) && checks.length > 0)
    assert.equal(checks.some(check => check.level === 'red'), false, '旧 checks 必须仍然全绿（证明拦下它的是 exam）')
    const exam = data.exam as { items?: { id: string; level: string }[] } | undefined
    assert.ok(exam !== undefined, '体检报告必须随决策记录返回')
    const cost = exam?.items?.find(item => item.id === 'cost.estimate')
    assert.equal(cost?.level, 'red', JSON.stringify(exam))
    assert.equal(ops.decisions.some(decision => decision.phase === 'preflight-ok'), false, '绝不能记 preflight-ok')
    assert.equal(ops.decisions.some(decision => decision.phase === 'launching'), false)
    assert.equal(ops.creates.length, 0, '仅预检不创建会话')
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, '仅预检不写台账')
  })

  test('P1-1 仅 exam 红的卡点发车：在写 launching / guard.prepare 之前以 preflight-failed 拒绝', async () => {
    const ops = await boot()
    const details = detailsOf({ costEstimate: undefined })
    const result = await act(ops, 'launch', PAYLOAD, { details, cardId: 'card-exam-red-launch' })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['preflight-failed'])
    const data = result.decision?.data ?? {}
    const checks = data.checks as { id: string; level: string }[]
    assert.equal(checks.some(check => check.level === 'red'), false, '旧 checks 全绿')
    const exam = data.exam as { items?: { id: string; level: string }[] } | undefined
    assert.equal(exam?.items?.find(item => item.id === 'cost.estimate')?.level, 'red')
    // P3：错误原因必须保留真实红灯项标题（不再被 !exam.ok 抢先压成笼统的 not ok）。
    assert.match(String(data.error), /成本量级写进卡/, 'decision error 必须带具体红灯标题')
    assert.equal(ops.creates.length, 0, 'anchor.start 不得运行')
    assert.equal(ops.followups.length, 0)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'guard.prepare 不得运行（不建台账/工作树）')
  })

  test('P1-1 正例：同一张卡补上成本（checks 全绿、exam 全绿）→ preflight-ok，发车走 launching → launched', async () => {
    const ops = await boot()
    const details = detailsOf({ costEstimate: '约 5 万 tokens / 半天' })
    const pre = await act(ops, 'preflight', PAYLOAD, { details, cardId: 'card-exam-green-pre' })
    assert.equal(pre.decision?.phase, 'preflight-ok', JSON.stringify(pre.decision?.data))
    const preData = pre.decision?.data ?? {}
    const preChecks = preData.checks as { level: string }[]
    assert.equal(preChecks.some(check => check.level === 'red'), false)
    const preExam = preData.exam as { items?: { level: string }[] } | undefined
    assert.ok(preExam?.items?.length === 8)
    assert.equal(preExam?.items?.some(item => item.level === 'red'), false)
    assert.equal(ops.creates.length, 0, '仅预检仍然零创建')

    const launched = await act(ops, 'launch', PAYLOAD, { details, cardId: 'card-exam-green-launch' })
    assert.equal(launched.decision?.phase, 'launched', JSON.stringify(launched.decision?.data))
    // 同一次 act 内先写 launching 再写 launched；两次点击分别观察自己的阶段序列。
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['preflight-ok', 'launching', 'launched'])
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
  })
})

describe('supervised handoff card — launch', () => {
  test('H4 a red pre-flight blocks the launch before any ledger or session exists', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD, { details: detailsOf(RED_DETAILS) })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed')
    assert.equal(ops.creates.length, 0, 'anchor.start must never run on a red light')
    assert.equal(ops.followups.length, 0)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'guard.prepare must never run on a red light')
    assert.equal(ops.decisions.some(decision => decision.phase === 'launching'), false)
  })

  test('H5 a green pre-flight launches one L2 session and records launched', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'launched')
    const data = result.decision?.data ?? {}
    assert.equal(typeof data.sessionId, 'string')
    assert.ok(String(data.sessionId).startsWith('session-anchor-'), `deterministic anchored id, got ${String(data.sessionId)}`)
    assert.equal(typeof data.runId, 'string')

    // 台账是真的、从卡片冻结的；两个任务 → 系统判严格模式（`docs/26` §十七）。
    const runId = String(data.runId)
    const meta = metaOf(ops, runId)
    assert.equal(meta.guardTier, 'supervised')
    assert.equal(meta.phase, 'running')
    const state = stateOf(ops, runId)
    assert.equal(state.enforcement, 'enforce')
    assert.deepEqual((state.tasks as { id: string, scope: string[] }[]).map(task => task.id), ['T1', 'T2'])
    assert.deepEqual((state.tasks as { scope: string[] }[])[0]?.scope, ['src'])

    // One session, one first message, and the recorded sequence says so.
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['launching', 'launched'])
    // A pre-flight report never leaves the card silent about what it checked.
    const checks = (ops.decisions[1]?.data?.checks ?? []) as { level: string }[]
    assert.equal(checks.some(check => check.level === 'red'), false)
  })

  test('H6 严格模式由卡片形状判定：载荷里的 strict 既不能加严也不能放松', async () => {
    // 单任务、无引入、不用工作树 → 仅警告；载荷写 `strict: true` 也不改变。
    const single = detailsOf({
      tasks: [{ id: 'T1', title: '单任务切片', acceptance: ['src/export.csv 存在'], scope: ['src'] }],
      probes: [],
      recommendations: { wantStrict: true, wantWorktree: true },
    })
    const off = await boot()
    const offResult = await act(off, 'launch', { strict: true, useWorktree: false, visualEnabled: false, dangerFullAccess: true }, { details: single })
    assert.equal(offResult.decision?.phase, 'launched')
    const offRun = String(offResult.decision?.data?.runId)
    assert.equal(stateOf(off, offRun).enforcement, 'warn-only', '旧载荷里的 strict 与卡片推荐都不再有决定权')
    assert.equal(metaOf(off, offRun).worktreeMode, undefined, 'a recommended worktree must never be created')

    // 同一张卡加第二个任务 → enforce；载荷写 `strict: false` 也换不回仅警告。
    const on = await boot()
    const onResult = await act(on, 'launch', { strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }, { details: detailsOf() })
    assert.equal(onResult.decision?.phase, 'launched')
    const onRun = String(onResult.decision?.data?.runId)
    assert.equal(stateOf(on, onRun).enforcement, 'enforce', '形状说严格就是严格，载荷放松无效')
  })

  test('H7 a launched card is idempotent: a second click creates no second session', async () => {
    const ops = await boot()
    const first = await act(ops, 'launch', PAYLOAD)
    assert.equal(first.decision?.phase, 'launched')
    const recorded = ops.decisions.length

    const second = await act(ops, 'launch', PAYLOAD)
    assert.equal(second.status, 'settled')
    assert.equal(second.decision?.phase, 'launched')
    assert.equal(second.decision?.data?.sessionId, first.decision?.data?.sessionId)
    assert.equal(ops.creates.length, 1, 'a second click must never create a second conversation')
    assert.equal(ops.followups.length, 1)
    assert.equal(ops.decisions.length, recorded, 'a settled card records nothing new')
  })

  test('H8 a failed start is recorded as failed with the readable reason', async () => {
    const ops = await boot()
    ops.setCreateFails(true)
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'failed')
    const data = result.decision?.data ?? {}
    assert.equal(data.stage, 'start')
    assert.match(String(data.error), /refused to create this session/)
    // The run directory exists (prepare ran), but no session does — the retry path.
    assert.equal(ops.creates.length, 0)
    assert.equal(typeof data.runId, 'string')
  })

  /**
   * P2-1 —— 失败记录也带本轮体检。
   *
   * 期望值：一次发车失败之后，卡片仍然能列出那份体检（含红灯）并据此禁用「发车 /
   * 定时」。过去 `failed` 只记 `checks`、不记 `exam`，而记录里 `checks` 非空会让
   * 自动预检被跳过 —— 卡片的红灯判定于是失去来源，按钮重新可用。
   */
  test('P2-1 发车失败的决策记录带完整体检，卡片据此继续禁用主按钮', async () => {
    const ops = await boot()
    ops.setCreateFails(true)
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.decision?.phase, 'failed')
    const exam = (result.decision?.data ?? {}).exam as { items?: { id: string; level: string }[] } | undefined
    assert.ok(exam !== undefined, '失败记录必须带体检报告（additive）')
    assert.equal(exam.items?.length, 8, '报告必须是完整的 8 项')
    assert.equal(exam.items?.some(item => item.level === 'red'), false, '这张卡的体检本来就是全绿')
  })

  /**
   * P2-2 —— 人工填的成本量级必须同时进体检与发车口。
   *
   * 期望值：卡里**没写** `costEstimate`，人只把值填在卡片控件里（载荷字段）；
   * 预检因此全绿（第 7 项用人工值），发车照常成功，而且 `guard.prepare` 落盘的
   * `preflight.json` 里成本项写的也是**同一个**人工值 —— 证明 prepare 入参（exam）
   * 与界面上那一次预检不是两份结论。
   */
  test('P2-2 载荷里的 costEstimate 同时用于体检与 guard.prepare', async () => {
    const ops = await boot()
    const details = detailsOf({ costEstimate: undefined })
    const humanCost = '约 9 万 tokens / 半天'
    const pre = await act(ops, 'preflight', { ...PAYLOAD, costEstimate: humanCost }, { details, cardId: 'card-cost-pre' })
    assert.equal(pre.decision?.phase, 'preflight-ok', JSON.stringify(pre.decision?.data))
    const preExam = (pre.decision?.data ?? {}).exam as { items?: { id: string; level: string; detail: string }[] } | undefined
    const preCost = preExam?.items?.find(item => item.id === 'cost.estimate')
    assert.equal(preCost?.level, 'green', JSON.stringify(preExam))
    assert.ok(preCost?.detail.includes(humanCost), preCost?.detail)

    const launched = await act(ops, 'launch', { ...PAYLOAD, costEstimate: humanCost }, { details, cardId: 'card-cost-launch' })
    assert.equal(launched.decision?.phase, 'launched', JSON.stringify(launched.decision?.data))
    const runId = String(launched.decision?.data?.runId)
    const written = JSON.parse(readFileSync(join(runDir(ops, runId), 'preflight.json'), 'utf8')) as {
      items: { id: string; level: string; detail: string }[]
    }
    const writtenCost = written.items.find(item => item.id === 'cost.estimate')
    assert.equal(writtenCost?.level, 'green')
    assert.ok(writtenCost?.detail.includes(humanCost), 'guard.prepare 落盘的体检必须就是人工值那一份')
  })

  test('an invalid click is refused, never guessed', async () => {
    const ops = await boot()
    const refused = await act(ops, 'launch', { strict: false })
    assert.equal(refused.status, 'refused')
    assert.match(String(refused.reason), /do not match the card contract/)
    assert.equal(ops.decisions.length, 0)
    assert.equal(ops.creates.length, 0)

    const unknown = await act(ops, 'teleport', PAYLOAD)
    assert.equal(unknown.status, 'refused')

    const badVerb = await act(ops, 'preflight', undefined)
    assert.equal(badVerb.status, 'refused')
  })

  test('an edited task table is re-checked as a pair before launch', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', {
      ...PAYLOAD,
      // Drop T1 while the card's probe still names it.
      tasks: [{ id: 'T2', title: '门禁全绿', acceptance: ['命令退出码 0'], scope: ['src'] }],
    })
    assert.equal(result.status, 'refused')
    assert.match(String(result.reason), /T1/)
    assert.equal(ops.creates.length, 0)
  })
  /**
   * R1 —— 任务类型（kind）的传输通道。
   *
   * 期望值：卡里一个任务都没写 kind 时，发出去的 `guard.prepare` 入参与改动前逐字
   * 相同（台账里没有这个字段、哈希也是改动前的那个）；写了 kind 时它必须进台账、
   * 并且真的改变冻结哈希 —— kind 是卡片内容，不是运行时状态。
   */
  test('没写 kind 的卡在台账里不凭空多出字段；写了 docs 的卡进台账且改变冻结哈希', async () => {
    const plainOps = await boot()
    const plain = await act(plainOps, 'launch', PAYLOAD)
    assert.equal(plain.decision?.phase, 'launched', JSON.stringify(plain.decision?.data))
    const plainState = stateOf(plainOps, String((plain.decision?.data ?? {}).runId)) as {
      readonly goalHash: string
      readonly tasks: readonly Record<string, unknown>[]
    }
    assert.equal(
      plainState.tasks.some(task => Object.hasOwn(task, 'kind')),
      false,
      '旧卡不许凭空多出一个字段（prepare 入参逐字不变）',
    )

    const docsOps = await boot()
    const plainTasks = detailsOf().tasks
    const docs = await act(docsOps, 'launch', PAYLOAD, {
      details: detailsOf({ tasks: [{ ...plainTasks[0], kind: 'docs' }, plainTasks[1]] }),
    })
    assert.equal(docs.decision?.phase, 'launched', JSON.stringify(docs.decision?.data))
    const docsState = stateOf(docsOps, String((docs.decision?.data ?? {}).runId)) as {
      readonly goalHash: string
      readonly tasks: readonly Record<string, unknown>[]
    }
    assert.equal(docsState.tasks[0]?.kind, 'docs', '卡里声明的 kind 必须进台账')
    assert.equal(
      docsState.tasks.some(task => Object.hasOwn(task, 'kind')),
      true,
      '只给声明过的任务记这个字段',
    )
    assert.equal(Object.hasOwn(docsState.tasks[1] ?? {}, 'kind'), false, '没声明的那条不带这个字段')
    // 两张卡的 goal/acceptance/discipline/任务表逐字相同，差别只有 kind。
    assert.notEqual(docsState.goalHash, plainState.goalHash, 'kind 必须参与冻结哈希')
  })
})

describe('supervised handoff card — the recorded kind contract', () => {
  test('the kind publishes exactly the three verbs, the open phases and no dismiss', async () => {
    const ops = await boot()
    const kind = ops.kinds[0]
    assert.equal(kind.action, SUPERVISED_HANDOFF_ACTION)
    // `cancel-schedule` 是 `docs/29` R7 的动词，拼写来自共享常量，不是这里另起的名字。
    assert.deepEqual(Object.keys(kind.verbs).sort(), ['cancel-schedule', 'launch', 'preflight'])
    assert.equal(kind.verbs.launch?.writes, true, 'launch writes and must carry the shared write checks')
    assert.equal(kind.verbs['cancel-schedule']?.writes, true, 'cancel deletes a record, so it writes too')
    assert.equal(Object.hasOwn(kind.verbs, 'dismiss'), false, 'dismiss is DSH-built-in and must not be declared')
    // 排期族里只有非终态的三个可点；`cancelled` 与 `launched` 都不再给控件。
    assert.deepEqual([...kind.openPhases], ['preflight-ok', 'preflight-failed', 'failed', 'scheduled', 'missed', 'launch-failed'])
  })

  test('the data directory name the card writes under stays ours', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    const runId = String(result.decision?.data?.runId)
    assert.ok(runDir(ops, runId).includes(`/${REDLINE_DATA_DIR_NAME}/`))
  })

  test('P0-1 the executor model and reasoning effort picked on the card reach the created session', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', {
      ...PAYLOAD,
      executor: { provider: 'provider-exec', model: 'model-exec', reasoningEffort: 'high' },
    })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'launched')
    assert.equal(ops.creates.length, 1)
    const createdOptions = ops.creates[0]?.agentOptions as { provider?: string; model?: string; reasoningEffort?: string } | undefined
    assert.deepEqual(createdOptions, {
      provider: 'provider-exec',
      model: 'model-exec',
      reasoningEffort: 'high',
    })
  })

  /**
   * G11 —— 失败之后重试是**新身份**（`docs/26` §十九）。
   *
   * 旧行为（P2-11）在 `phase === 'failed'` 时把上次的 `runId` 交回 `guard.prepare`，于是
   * 一次失败的现场被下一张卡继承：陈旧的任务表、陈旧的工作树、陈旧的 `operationId`。
   * 现在失败现场一律隔离：新 `runId`、新 `attempt`、新 `operationId`（因此新 `carrierId`）。
   */
  test('G11 retrying after a failed attempt mints a fresh run, attempt and carrier', async () => {
    const ops = await boot()
    ops.setCreateFails(true)
    const first = await act(ops, 'launch', PAYLOAD)
    assert.equal(first.decision?.phase, 'failed')
    assert.equal(first.decision?.data?.attempt, 1, '第一次尝试记 1')
    const firstRunId = String(first.decision?.data?.runId)
    assert.ok(firstRunId.length > 0)

    ops.setCreateFails(false)
    const second = await act(ops, 'launch', PAYLOAD)
    assert.equal(second.decision?.phase, 'launched')
    assert.equal(second.decision?.data?.attempt, 2, '失败之后再点，attempt 加一')
    assert.notEqual(second.decision?.data?.runId, firstRunId, '失败现场绝不被复用')
    assert.equal(existsSync(runDir(ops, String(second.decision?.data?.runId))), true)

    // `operationId = handoff-<cardId 指纹>-<attempt>`，所以第二次发车指向另一个
    // 确定性会话 id；这条断言把「新 operationId」变成可观测量（不是读实现里的
    // 中间变量）。
    const expected = 'session-anchor-' + stableFingerprint(`handoff-${stableFingerprint('card-1')}-2`).slice(0, 24)
    assert.equal(String(second.decision?.data?.sessionId), expected)
    assert.equal(ops.creates.length, 1, '失败那次没有创建会话，成功的这次只创建一次')
  })

  test('planned node probe scripts inside the task scope pass preflight; unowned missing scripts stay red', async () => {
    const ops = await boot()
    const plannedDetails = detailsOf({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['scripts/verify-new.mjs 存在'], scope: ['src', 'scripts/verify-new.mjs'] },
      ],
      probes: [{ taskId: 'T1', command: 'node scripts/verify-new.mjs' }],
    })
    const green = await act(ops, 'preflight', PAYLOAD, { details: plannedDetails, cardId: 'card-planned-ok' })
    assert.equal(green.status, 'settled')
    assert.equal(green.decision?.phase, 'preflight-ok')
    const checks = (green.decision?.data?.checks ?? []) as { id: string; level: string; detail: string }[]
    const probeCheck = checks.find(check => check.id === 'probes.commands')
    assert.equal(probeCheck?.level, 'green')
    assert.match(probeCheck?.detail ?? '', /由 T1 新建/)

    const unownedDetails = detailsOf({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['scripts/missing-unowned.mjs 存在'], scope: ['src'] },
      ],
      probes: [{ taskId: 'T1', command: 'node scripts/missing-unowned.mjs' }],
    })
    const red = await act(ops, 'launch', PAYLOAD, { details: unownedDetails, cardId: 'card-planned-red' })
    assert.equal(red.status, 'settled')
    assert.equal(red.decision?.phase, 'preflight-failed')
    assert.equal(ops.creates.length, 0, 'an unowned missing script must still block launch')
  })
})

// ---------------------------------------------------------------------------
// R1 · the human's permission tick
//
// The defect this pins: the card launched a supervised run whose ledger lives
// OUTSIDE the workspace, without forwarding `danger-full-access` — so the first
// note the main session wrote asked the host for an approval and the run parked
// there. The old dialog has always forwarded the value; the card must too, and
// both must use the one shared spelling.
// ---------------------------------------------------------------------------

describe('supervised handoff card — permission preset (R1)', () => {
  test('R1-3 a ticked box forwards the ONE shared preset to anchor.start', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.decision?.phase, 'launched')

    // `anchor.start` forwards `permissionPreset` and the session control applies
    // it through `permissionPresets.set`, so observing the applied value is the
    // end-to-end proof that the field survived the whole chain.
    assert.deepEqual(ops.presets.map(entry => entry.preset), [permissionPresetOf(true)],
      'the created session must receive the shared preset')
    assert.deepEqual(ops.presets.map(entry => entry.preset), [DANGER_FULL_ACCESS])
  })

  test('R1-4 an empty box omits the preset everywhere — "off" is never silently on', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', NO_PERMISSION)
    assert.equal(result.decision?.phase, 'launched')

    assert.deepEqual(ops.presets, [], 'no permission was applied to the new session')
    assert.equal(ops.creates.length, 1, 'the run still starts; only the permission is left at the host default')
    assert.equal(permissionPresetOf(false), undefined, 'the shared helper agrees on "off"')
  })

  test('R1-5 the payload refuses a click that forgets the switch', async () => {
    const ops = await boot()
    const refused = await act(ops, 'launch', { strict: false, useWorktree: false, visualEnabled: false })
    assert.equal(refused.status, 'refused')
    assert.match(String(refused.reason), /dangerFullAccess/)
    assert.equal(ops.creates.length, 0)
  })

  test('R1-6 an empty box turns the pre-flight yellow: the ledger is outside the workspace', async () => {
    const ops = await boot()
    const off = await act(ops, 'preflight', NO_PERMISSION)
    assert.equal(off.decision?.phase, 'preflight-ok', 'a warning row is not a red light')
    const offChecks = (off.decision?.data?.checks ?? []) as { id: string, level: string, detail: string, fix?: string }[]
    const row = offChecks.find(check => check.id === 'permission.ledger')
    assert.ok(row !== undefined, 'the unticked box must not read as an all-green report')
    assert.equal(row.level, 'yellow')
    assert.match(row.detail, /工作区外/)
    assert.match(row.detail, /danger-full-access/)
    assert.equal(typeof row.fix, 'string')

    // Positive control: a ticked box keeps the historical seven rows.
    const on = await act(ops, 'preflight', PAYLOAD)
    const onChecks = (on.decision?.data?.checks ?? []) as { id: string }[]
    assert.equal(onChecks.some(check => check.id === 'permission.ledger'), false,
      'a granted permission is not a warning')
  })
})

// ---------------------------------------------------------------------------
// G12 · 发车身份 = cardId + attempt（docs/26 §十九）
//
// 为什么必须是纯函数用例：`operationId` 决定确定性会话 id，而「同一次 launching
// 内的幂等重试」与「失败之后的重试」只差 attempt 这一个输入。把它写成一个可观察
// 的返回值，比事后从磁盘倒推可靠。
// ---------------------------------------------------------------------------

describe('supervised handoff card — launch identity (G12)', () => {
  test('G12 a card that never ran starts at attempt 1', () => {
    assert.equal(attemptOfDecision(undefined), 1)
  })

  test('G12 a retry inside one launching keeps the same attempt (idempotent)', () => {
    const current = { cardId: 'card-1', action: SUPERVISED_HANDOFF_ACTION, phase: 'launching', data: { attempt: 1 } }
    assert.equal(attemptOfDecision(current), 1)
    // 一次预检不推进 attempt：它不是一次发车。
    const preflighted = { cardId: 'card-1', action: SUPERVISED_HANDOFF_ACTION, phase: 'preflight-ok', data: { attempt: 1 } }
    assert.equal(attemptOfDecision(preflighted), 1)
  })

  test('G12 a retry after a failure advances the attempt, so the operation id changes', () => {
    const failed = { cardId: 'card-1', action: SUPERVISED_HANDOFF_ACTION, phase: 'failed', data: { attempt: 1 } }
    assert.equal(attemptOfDecision(failed), 2)
    // 没有任何 attempt 记录的历史卡片：仍然算第一次失败，重试进到 2。
    const legacy = { cardId: 'card-1', action: SUPERVISED_HANDOFF_ACTION, phase: 'failed' }
    assert.equal(attemptOfDecision(legacy), 2)
    // 垃圾值不猜：按 1 处理再加一。
    const junk = { cardId: 'card-1', action: SUPERVISED_HANDOFF_ACTION, phase: 'failed', data: { attempt: -3 } }
    assert.equal(attemptOfDecision(junk), 2)
  })
})
// ---------------------------------------------------------------------------
// previousPlan 解析收口（evidence/review-2026-12-17 §6.4）：宿主不再自留一份
// previousPlanOf，也不对同一份报告重复解析两次；源码守卫统一走 sourceGuard AST。
// ---------------------------------------------------------------------------

describe('supervised handoff card — previousPlan parsing is shared and single-call', () => {
  const HOST_ACTION_CARD_PATH = join(process.cwd(), 'src/host/redline-action-card.ts')
  const SHARED_ACTION_CARD_PATH = join(process.cwd(), 'src/shared/redline-action-card.ts')

  test('host imports comparablePlanOfWire from the shared module, keeps no local duplicate, and calls it exactly once', () => {
    const source = readFileSync(HOST_ACTION_CARD_PATH, 'utf8')
    assert.ok(
      importsModule(source, HOST_ACTION_CARD_PATH, SHARED_ACTION_CARD_PATH),
      '宿主必须从 ../shared/redline-action-card 导入',
    )
    const bindings = importBindingsFrom(source, HOST_ACTION_CARD_PATH, SHARED_ACTION_CARD_PATH)
    assert.ok(
      bindings.some((binding) => binding.importedName === 'comparablePlanOfWire'
        && binding.localName === 'comparablePlanOfWire'
        && !binding.typeOnly),
      'comparablePlanOfWire 必须作为值来自 ../shared/redline-action-card（相对路径变体解析到 shared/redline-action-card.ts）',
    )
    assert.ok(
      !definesLocal(source, ['comparablePlanOfWire', 'previousPlanOf'], HOST_ACTION_CARD_PATH),
      '不许再保留本地 comparablePlanOfWire / previousPlanOf 定义或赋值',
    )
    assert.equal(countCalls(source, 'comparablePlanOfWire', HOST_ACTION_CARD_PATH), 1, '同一份 previousPlan 只解析一次')
  })

  test('previousPlan guard rejects local arrow copies, non-shared imports and string-only fake calls', () => {
    for (const localCopy of [
      'const comparablePlanOfWire = (raw: unknown) => raw',
      'comparablePlanOfWire = (raw: unknown) => raw',
      'exports.comparablePlanOfWire = (raw: unknown) => raw',
      'function previousPlanOf(report: unknown) { return report }',
      'const { previousPlanOf } = helpers',
    ]) {
      assert.ok(
        definesLocal(localCopy, ['comparablePlanOfWire', 'previousPlanOf'], HOST_ACTION_CARD_PATH),
        `本地副本必须被拦截: ${localCopy}`,
      )
    }
    const nonShared = "import { comparablePlanOfWire } from './redline-card-schedule'\ncomparablePlanOfWire(report)\n"
    assert.equal(
      importBindingsFrom(nonShared, HOST_ACTION_CARD_PATH, SHARED_ACTION_CARD_PATH)
        .filter((binding) => binding.importedName === 'comparablePlanOfWire').length,
      0,
      '非 shared 导入不得算作共享实现',
    )
    const sharedVariants = [
      "import { comparablePlanOfWire } from '../shared/redline-action-card'",
      "import{comparablePlanOfWire}from'../shared/redline-action-card.ts'",
      'import type { comparablePlanOfWire } from "../shared/redline-action-card"',
    ]
    for (const variant of sharedVariants) {
      const bindings = importBindingsFrom(variant, HOST_ACTION_CARD_PATH, SHARED_ACTION_CARD_PATH)
      assert.equal(bindings.length, 1, `相对路径变体必须解析到共享模块: ${variant}`)
      assert.equal(bindings[0]?.importedName, 'comparablePlanOfWire')
      assert.equal(bindings[0]?.localName, 'comparablePlanOfWire')
      if (variant.startsWith('import type')) assert.equal(bindings[0]?.typeOnly, true)
    }
    const fakeCalls = [
      "import { comparablePlanOfWire } from '../shared/redline-action-card'",
      "const note = 'comparablePlanOfWire(report)'",
      "const tpl = `comparablePlanOfWire(report)`",
      "const view = <p>comparablePlanOfWire(report)</p>",
      '// comparablePlanOfWire(report)',
      '/* comparablePlanOfWire(report) */',
      'comparablePlanOfWire(report)',
    ].join('\n')
    assert.equal(countCalls(fakeCalls, 'comparablePlanOfWire', 'snippet.tsx'), 1, '字符串/模板/JSX/注释里的同名调用不得被计数')
    assert.equal(countCalls("const note = 'comparablePlanOfWire(report)'", 'comparablePlanOfWire', HOST_ACTION_CARD_PATH), 0, '只有字符串假调用时计数必须为 0')
  })
})

// ---------------------------------------------------------------------------
// 体检报告异常分支（review 2026-12-17 P2/P3）：宿主必须 fail-closed。
// 旧 checks 全绿、exam 无红也不能放行：不可读/缺失/指纹或版本不符都记
// preflight-failed，且在写 launching / guard.prepare 之前返回（无运行目录）。
// ---------------------------------------------------------------------------

describe('supervised handoff card — exam report anomalies are fail-closed', () => {
  test('rawExam present but malformed → preflight-failed，无 launching、无运行目录', async () => {
    const ops = await boot()
    preflightOverride.current = async () => preflightAnswerWith({ exam: { version: '1', fingerprint: 'x' } })
    try {
      const result = await act(ops, 'launch', PAYLOAD, { cardId: 'card-exam-malformed' })
      assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
      assert.match(String(result.decision?.data?.error), /exam report is unreadable/)
      await assertNoLaunchingOrRunDir(ops)
    } finally {
      preflightOverride.current = undefined
    }
  })

  test('缺 exam（旧宿主/漏字段）→ preflight-failed，无 launching、无运行目录', async () => {
    const ops = await boot()
    preflightOverride.current = async () => preflightAnswerWith({})
    try {
      const result = await act(ops, 'launch', PAYLOAD, { cardId: 'card-exam-missing' })
      assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
      assert.match(String(result.decision?.data?.error), /no exam report/)
      await assertNoLaunchingOrRunDir(ops)
    } finally {
      preflightOverride.current = undefined
    }
  })

  test('exam 指纹不符 → preflight-failed，原因点名版本/指纹不一致', async () => {
    const ops = await boot()
    preflightOverride.current = async () => preflightAnswerWith({
      exam: { ...examReportOf(), fingerprint: '0'.repeat(64) },
    })
    try {
      const result = await act(ops, 'launch', PAYLOAD, { cardId: 'card-exam-fingerprint' })
      assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
      assert.match(String(result.decision?.data?.error), /体检规则版本不一致/)
      await assertNoLaunchingOrRunDir(ops)
    } finally {
      preflightOverride.current = undefined
    }
  })

  test('exam 版本不符 → preflight-failed，原因点名版本/指纹不一致', async () => {
    const ops = await boot()
    preflightOverride.current = async () => preflightAnswerWith({
      exam: { ...examReportOf(), version: '0' },
    })
    try {
      const result = await act(ops, 'launch', PAYLOAD, { cardId: 'card-exam-version' })
      assert.equal(result.decision?.phase, 'preflight-failed', JSON.stringify(result.decision?.data))
      assert.match(String(result.decision?.data?.error), /体检规则版本不一致/)
      await assertNoLaunchingOrRunDir(ops)
    } finally {
      preflightOverride.current = undefined
    }
  })
})

// ---------------------------------------------------------------------------
// P3-2：宿主 guard.preflight 请求的公共字段与共享派生逐字段对齐（全字段与缺省两形）。
// 任何一边漏字段/多字段、或 visual 线形状没包对，这里都会红。
// ---------------------------------------------------------------------------

describe('supervised handoff card — guard.preflight fields align with shared derivation', () => {
  test('P3-2 宿主 preflightOf 发出的 guard.preflight 字段与共享派生一致（全字段与缺省两形）', async () => {
    const ops = await boot()
    const captured: Record<string, unknown>[] = []
    preflightOverride.current = async ({ call }) => {
      captured.push(call as Record<string, unknown>)
      return preflightAnswerWith({ exam: examReportOf() })
    }
    try {
      const fullDetails = detailsOf()
      const fullPayloadRaw = {
        useWorktree: true,
        visualEnabled: true,
        dangerFullAccess: true,
        evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
        evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
        worktreeFrom: 'dev',
        costEstimate: '约 9 万 tokens / 半天',
      }
      const fullResult = await act(ops, 'preflight', fullPayloadRaw, {
        details: fullDetails,
        cardId: 'card-fields-full',
      })
      assert.equal(fullResult.decision?.phase, 'preflight-ok', JSON.stringify(fullResult.decision?.data))

      const minimalDetails = detailsOf({ costEstimate: undefined })
      const minimalPayloadRaw = { useWorktree: false, visualEnabled: false, dangerFullAccess: false }
      const minimalResult = await act(ops, 'preflight', minimalPayloadRaw, {
        details: minimalDetails,
        cardId: 'card-fields-minimal',
      })
      assert.equal(minimalResult.decision?.phase, 'preflight-ok', JSON.stringify(minimalResult.decision?.data))
    } finally {
      preflightOverride.current = undefined
    }
    assert.equal(captured.length, 2)

    const checkOne = (call: Record<string, unknown>, details: SupervisedHandoffDetails, payloadRaw: Record<string, unknown>, cardId: string): void => {
      const parsedPayload = supervisedHandoffPayloadSchema.safeParse(payloadRaw)
      assert.equal(parsedPayload.success, true)
      if (!parsedPayload.success) return
      const plan = supervisedHandoffPlanOf(details, parsedPayload.data)
      assert.equal(plan.ok, true)
      if (!plan.ok) return
      const fields = handoffGuardPreflightFieldsOf(plan.plan, details)
      const { op, sessionId, cardId: sentCardId, visual, ...rest } = call
      assert.equal(op, 'guard.preflight')
      assert.equal(sessionId, ops.agent.id)
      assert.equal(sentCardId, cardId)
      const visualBag = visual as { enabled?: unknown } | undefined
      assert.deepEqual(visual, { enabled: plan.plan.visualEnabled }, '宿主线形状必须是 visual.enabled')
      assert.equal(visualBag?.enabled, fields.visualEnabled)
      assert.equal(Object.hasOwn(rest, 'visualEnabled'), false, '宿主请求不直接发 visualEnabled')
      // 去掉调用方私有字段并还原 visualEnabled 形状后，字段集合与值必须与共享派生逐字一致。
      const normalized = { ...rest, visualEnabled: visualBag?.enabled }
      assert.deepEqual(Object.keys(normalized).sort(), Object.keys(fields).sort(), '宿主字段集合必须与共享派生完全对齐')
      assert.deepEqual(normalized, fields, '宿主字段值必须与共享派生逐字一致')
    }

    checkOne(captured[0]!, detailsOf(), {
      useWorktree: true,
      visualEnabled: true,
      dangerFullAccess: true,
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      worktreeFrom: 'dev',
      costEstimate: '约 9 万 tokens / 半天',
    }, 'card-fields-full')
    checkOne(captured[1]!, detailsOf({ costEstimate: undefined }), {
      useWorktree: false,
      visualEnabled: false,
      dangerFullAccess: false,
    }, 'card-fields-minimal')
  })
})

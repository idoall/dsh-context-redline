/**
 * The guard / supervisor redline ops: `guard.repo`, `guard.prepare`,
 * `guard.rollback`, `guard.continue`, `guard.switch`, `guard.supervisor`,
 * `guard.merge.preview`, `guard.merge.apply`.
 *
 * PURE MOVE out of `src/host/redline-channel.ts` (v4.4 split, T4): every
 * declaration below is byte-identical with the one it replaced, so behaviour is
 * unchanged. Dependencies run strictly one way — this module imports
 * `./redline-domain` and shared/host sibling modules, NEVER `./redline-channel`
 * and never another op module.
 *
 * The two blocks travel together because `readSupervisor` reads the host goal
 * through `hostGoalOf`, which the prepare path also owns: splitting them would
 * make the merge half import the guard half. `guard.preflight` (and the
 * pending-branch / base-ref helpers it uses) stays in the channel for T5.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  anchorDraftOf,
  anchorGate,
  dshHomeOf,
  fail,
  guardStoreFor,
  isDirectoryPath,
  isSafeRunId,
  ownershipGate,
  probeGuardRunRoot,
  resolveAnchorSource,
  sameRealDirectory,
  sessionIdOf,
  turnStateOfSession,
  withSessionLock,
  type CarrierLlmDirectoryFace,
  type RedlineOpHandler,
} from './redline-domain'
import { REDLINE_ERROR } from '../shared/redline-errors'
import { SUPERVISED_HANDOFF_TASK_KINDS, type SupervisedHandoffTaskKind } from '../shared/redline-action-card'
import type { SupervisorSummary } from '../shared/redline-supervisor'
import { redlineOk, type RedlineCall, type RedlineEnvelope } from '../shared/redline-route'
import type { AnchorDraft } from '../shared/redline-anchor'
import { prepareGuardRun, type PrepareRunInput } from './goal-supervisor/create'
import { examGateOf, examReportOf, type ExamReport } from '../shared/redline-exam'
import { writeExamReport } from './preflight-exam'
import type { CarryInEntry } from './goal-supervisor/carry-in'
import type { GateSpec, RunMeta } from './goal-supervisor/schema'
import { effectiveCwdOf } from './effective-cwd'
import { dshWorktreeServiceOf } from './dsh-worktree'
import { checkoutUsability, dirtyRefusalOf, gitCommonDir, repoFacts } from './goal-supervisor/git'
import { applyRunMerge, previewRunMerge } from './goal-supervisor/merge'
import { cleanupIntentOf, ensureCleanupRecorded, runCleanup } from './goal-supervisor/cleanup'
import { routeLabel } from './goal-supervisor/evaluator'
import { findSupervisorRun, findSupervisorRunWithoutAgent, type SupervisorStatusSummary } from './goal-supervisor/status'
import { rollbackRun } from './goal-supervisor/rollback'
import { canResume, resumeBlockedRun } from './goal-supervisor/loop'
import { GuardStore } from './goal-supervisor/store'
import { scanRuns } from './goal-supervisor/run-location'
import { isBroadScopePath, isSafeScopePath, normalizeScopePath } from './goal-supervisor/scope'
import {
  attachedSupervisorFor,
  isPluginMintedSessionId,
  resumeSupervisorGoal,
  type SupervisorAgent,
} from './goal-supervisor/attach'
import { createRedlineAnchorStore } from './redline-anchor-store'
import type { ProbeDef } from './goal-supervisor/schema'

/** Validate an optional dedicated evaluator model route `{ provider, model, reasoningEffort? }`. */
function evaluatorOf(
  raw: unknown,
): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown }
  const provider = typeof bag.provider === 'string' ? bag.provider.trim() : ''
  const model = typeof bag.model === 'string' ? bag.model.trim() : ''
  if (provider === '' || model === '' || provider.length > 120 || model.length > 200) return null
  if (bag.reasoningEffort !== undefined && typeof bag.reasoningEffort !== 'string') return null
  const reasoningEffort = typeof bag.reasoningEffort === 'string' ? bag.reasoningEffort.trim() : ''
  if (reasoningEffort.length > 64) return null
  return {
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
  }
}

/**
 * `carryIn` 的线上形状：`[{ taskId, from, path }]`。
 *
 * `undefined` = 这张卡没有引入（历史载荷逐字不变）；`null` = 形状非法（调用方的
 * 错）；数组 = 交给 `prepareGuardRun` 做真正的合法性判定。
 */
function carryInOf(raw: unknown): CarryInEntry[] | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) return null
  const entries: CarryInEntry[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
    const bag = item as Record<string, unknown>
    if (typeof bag.taskId !== 'string' || bag.taskId.trim() === '') return null
    if (typeof bag.from !== 'string' || bag.from.trim() === '') return null
    if (typeof bag.path !== 'string' || bag.path.trim() === '') return null
    // 预检算出的来源指纹（F33）：给了就必须是 64 位小写十六进制。形状不对是调用
    // 方的错 —— 把一条读不懂的指纹静默丢掉，等于把「来源没被改过」的证明降级成
    // 「没检查」，而调用方还以为自己证明了。
    const sha256 = bag.sha256
    if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))) return null
    entries.push({
      taskId: bag.taskId.trim(),
      from: bag.from.trim(),
      path: bag.path.trim(),
      ...(sha256 === undefined ? {} : { sha256 }),
    })
  }
  return entries
}

/**
 * `taskKinds` 的线上形状：`{ TASK: 'behavior'|'refactor'|'docs'|'experiment' }`。
 *
 * `undefined` = 这张卡一条任务都没声明类型（历史载荷逐字不变，不发这个键）；
 * `null` = 形状非法（调用方的错，直接拒绝）。值的词表只有 `shared/redline-action-card`
 * 一份；非法值在这里就被拒，绝不静默丢掉一个作者以为自己声明过的类型。
 * 「这条任务真的在表里」由 `prepareGuardRun` 判 —— 它才是解析任务表的地方。
 */
function taskKindsOf(raw: unknown): Record<string, SupervisedHandoffTaskKind> | undefined | null {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const kinds: Record<string, SupervisedHandoffTaskKind> = {}
  for (const [taskId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!TASK_KEY.test(taskId)) return null
    if (typeof value !== 'string') return null
    const known = (SUPERVISED_HANDOFF_TASK_KINDS as readonly string[]).includes(value)
    if (!known) return null
    kinds[taskId] = value as SupervisedHandoffTaskKind
  }
  return kinds
}

/** Read the supervisor-prepare fields; `null` means unusable. */
function prepareInputOf(call: RedlineCall, draft: AnchorDraft) {
  const tasks = typeof call.tasks === 'string' ? call.tasks : ''
  if (tasks.trim() === '') return null
  const parallel = typeof call.parallel === 'number' && Number.isFinite(call.parallel) ? call.parallel : undefined
  const milestoneEvery = typeof call.milestoneEvery === 'number' && Number.isFinite(call.milestoneEvery)
    ? call.milestoneEvery
    : undefined
  const runId = typeof call.runId === 'string' && call.runId.trim() !== '' ? call.runId.trim() : undefined
  const scopes = scopesOf(call.scopes)
  if (call.scopes !== undefined && scopes === undefined) return null
  const probes = probesOf(call.probes)
  if (call.probes !== undefined && probes === undefined) return null
  const gates = gatesOf(call.gates)
  if (gates === null) return null
  const taskGates = taskGatesOf(call.taskGates)
  if (taskGates === null) return null
  const evaluator = evaluatorOf(call.evaluator)
  if (evaluator === null) return null
  const evaluatorFallback = evaluatorOf(call.evaluatorFallback)
  if (evaluatorFallback === null) return null
  const executor = evaluatorOf(call.executor)
  if (executor === null) return null
  const executorFallback = evaluatorOf(call.executorFallback)
  if (executorFallback === null) return null
  const visual = visualOf(call.visual)
  if (visual === null) return null
  // 引入既有产物（`docs/26` R1）：线上形状是扁平的 `{taskId, from, path}` 数组。
  // 形状不对是调用方的错（bad-request）；声明内容是否成立由 `prepareGuardRun`
  // 在第一次写盘之前判，错误原样带回，不折叠成一句泛泛的“字段非法”。
  const carryIn = carryInOf(call.carryIn)
  if (carryIn === null) return null
  // 任务类型（R1）：与 `scopes` 同一条侧信道形状，缺省不出键。
  const taskKinds = taskKindsOf(call.taskKinds)
  if (taskKinds === null) return null
  // Which provider owns the checkout (`docs/23` §4.2 item 4). Only the two real
  // values are forwarded: anything else is a version skew or a hand-written
  // call, and silently picking one would give the run a layout nobody chose.
  if (call.worktreeMode !== undefined && call.worktreeMode !== 'dsh' && call.worktreeMode !== 'plugin') return null
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') return null
  const worktreeMode: 'dsh' | 'plugin' | undefined = call.worktreeMode === undefined ? undefined : call.worktreeMode
  const worktreeFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom : undefined
  return {
    goal: draft.goal,
    acceptance: draft.acceptance,
    discipline: draft.discipline,
    tasks,
    ...(parallel === undefined ? {} : { parallel }),
    ...(call.enforcement === 'enforce' ? { enforcement: 'enforce' as const } : {}),
    ...(milestoneEvery === undefined ? {} : { milestoneEvery }),
    ...(runId === undefined ? {} : { runId }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(probes === undefined ? {} : { probes }),
    ...(gates === undefined ? {} : { gates }),
    ...(taskGates === undefined ? {} : { taskGates }),
    ...(evaluator === undefined ? {} : { evaluator }),
    ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
    ...(executor === undefined ? {} : { executor }),
    ...(executorFallback === undefined ? {} : { executorFallback }),
    ...(visual === undefined ? {} : { visual }),
    ...(call.worktree === true ? { worktree: true } : {}),
    ...(worktreeMode === undefined ? {} : { worktreeMode }),
    ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
    ...(carryIn === undefined ? {} : { carryIn }),
    ...(taskKinds === undefined ? {} : { taskKinds }),
  }
}

/** One validated route the user chose in the dialog. */
type RouteChoice = { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }

/** Visual-evidence config from the dialog; `null` means unusable. */
function visualOf(raw: unknown): { enabled: true; route?: RouteChoice; fallback?: RouteChoice } | undefined | null {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as { readonly enabled?: unknown; readonly route?: unknown; readonly fallback?: unknown }
  if (bag.enabled !== true) return undefined
  const route = evaluatorOf(bag.route)
  if (route === null) return null
  const fallback = evaluatorOf(bag.fallback)
  if (fallback === null) return null
  return {
    enabled: true,
    ...(route === undefined ? {} : { route }),
    ...(fallback === undefined ? {} : { fallback }),
  }
}

const PROBE_KINDS = new Set(['file_exists', 'file_contains', 'grep', 'number_gte', 'command', 'scan'])
/** Probe ids become an evidence file name, so they must be a safe segment. */
const PROBE_ID = /^[A-Za-z0-9_-]{1,40}$/

/** 一条侧信道里的任务键：与台账 id 同名同形（`scopes` 与 `taskKinds` 共用这一份）。 */
const TASK_KEY = /^[A-Za-z0-9_-]{1,64}$/

/** Validate the per-task scope map: `{ TASK: string[] }` with safe path entries. */
function scopesOf(raw: unknown): Record<string, readonly string[]> | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const scopes: Record<string, readonly string[]> = {}
  for (const [taskId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!TASK_KEY.test(taskId)) return undefined
    if (!Array.isArray(value)) return undefined
    const paths: string[] = []
    for (const entry of value) {
      // The same rules the ledger applies later: relative, no `..`, and never a
      // blanket grant that would silently equal "no scope".
      if (!isSafeScopePath(entry) || isBroadScopePath(entry) || entry.trim().length > 300) return undefined
      // Persist the normalized form: the matcher compares against git-reported
      // paths, and `././src/a.ts` / `src\\a.ts` never matched one.
      paths.push(normalizeScopePath(entry))
    }
    scopes[taskId] = paths
  }
  return scopes
}

/** Required fields per probe kind; a probe that cannot run is refused up front. */
function specOf(kind: string, spec: Record<string, unknown>): boolean {
  const str = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
  const strList = (value: unknown): boolean => Array.isArray(value)
    && value.length > 0 && value.every(entry => typeof entry === 'string' && entry.trim() !== '')
  switch (kind) {
    case 'file_exists': return str(spec.path)
    case 'file_contains':
      // `flags` feeds a RegExp; a number there would silently change the match.
      return str(spec.path) && str(spec.pattern)
        && (spec.flags === undefined || typeof spec.flags === 'string')
    case 'grep': {
      const expect = spec.expect
      const minMatches = (expect as { minMatches?: unknown } | null)?.minMatches
      const expectOk = expect === 'match' || expect === 'no_match'
        || (expect !== null && typeof expect === 'object'
          && typeof minMatches === 'number' && Number.isFinite(minMatches))
      return str(spec.pattern) && strList(spec.paths) && expectOk
    }
    case 'number_gte': {
      const source = spec.source
      if (source === null || typeof source !== 'object') return false
      const bag = source as Record<string, unknown>
      const str2 = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
      const argsOk = Array.isArray(bag.args)
        && (bag.args as unknown[]).every(entry => typeof entry === 'string')
      const sourceOk = bag.type === 'file'
        ? str2(bag.path) && (bag.pattern === undefined || typeof bag.pattern === 'string')
        : bag.type === 'command' && str2(bag.cmd) && argsOk
      return sourceOk && typeof spec.threshold === 'number' && Number.isFinite(spec.threshold)
    }
    case 'command':
      return str(spec.cmd) && Array.isArray(spec.args)
        && (spec.args as unknown[]).every(entry => typeof entry === 'string')
        && (spec.cwd === undefined || (typeof spec.cwd === 'string' && !spec.cwd.startsWith('/')))
        && (spec.expectExit === undefined || Number.isInteger(spec.expectExit))
    case 'scan': {
      const paths = spec.paths
      // `paths` is optional, but a bare string would be iterated character by
      // character by the scanner instead of being rejected here.
      if (paths !== undefined && (!Array.isArray(paths) || !paths.every(entry => typeof entry === 'string'))) return false
      return spec.scanKind === 'doclinks' || spec.scanKind === 'todo-tbd' || spec.scanKind === 'inline-code-path'
    }
    default: return false
  }
}

/**
 * Validate the probe list at the channel boundary.
 *
 * The dialog builds these objects, so a malformed entry means a version skew or
 * a hand-written call. Rejecting the whole list beats writing half a probe file
 * that a later audit would silently trust.
 */
function probesOf(raw: unknown): ProbeDef[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return undefined
  const probes: ProbeDef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return undefined
    const bag = item as Record<string, unknown>
    if (typeof bag.id !== 'string' || !PROBE_ID.test(bag.id.trim())) return undefined
    if (typeof bag.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(bag.taskId.trim())) return undefined
    if (bag.weight !== 'light' && bag.weight !== 'heavy') return undefined
    if (bag.spec === null || typeof bag.spec !== 'object') return undefined
    const spec = bag.spec as Record<string, unknown>
    const kind = spec.kind
    if (typeof kind !== 'string' || !PROBE_KINDS.has(kind)) return undefined
    if (!specOf(kind, spec)) return undefined
    // A zero or negative timeout means "no timeout" to `execFile`; refuse it.
    const timeoutMs = typeof bag.timeoutMs === 'number' && Number.isFinite(bag.timeoutMs) && bag.timeoutMs >= 100
      ? Math.min(bag.timeoutMs, 600_000)
      : undefined
    probes.push({
      id: bag.id.trim(),
      taskId: bag.taskId.trim(),
      weight: bag.weight,
      spec: bag.spec as ProbeDef['spec'],
      enabled: bag.enabled !== false,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
  }
  return probes
}

/**
 * The optional product-scenario matrix is passed through as-is.
 *
 * Shape and semantics are validated ONCE, by `resolveGateDeclarations` inside
 * `prepareGuardRun`, which throws a message naming the gate. A second parser
 * here would duplicate those rules (SSOT) and collapse every precise error into
 * the dialog's generic "prepare fields are invalid" — the exact failure mode
 * `AGENTS.md` forbids for actionable host errors.
 */
function gatesOf(raw: unknown): GateSpec[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return null
  return raw as GateSpec[]
}

function taskGatesOf(raw: unknown): Record<string, readonly GateSpec[]> | undefined | null {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  return raw as Record<string, readonly GateSpec[]>
}

/** Validate every model route the prepare payload names; `null` means OK. */
async function validatePrepareRoutes(ctx: Context, input: {
  readonly evaluator?: RouteChoice
  readonly evaluatorFallback?: RouteChoice
  readonly executor?: RouteChoice
  readonly executorFallback?: RouteChoice
  readonly visual?: { readonly route?: RouteChoice; readonly fallback?: RouteChoice }
}, sessionRoute?: RouteChoice): Promise<string | null> {
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  if (typeof llm?.resolveModelInfo !== 'function') return null
  // The witness follows the evaluator unless it names its own route, and the
  // evaluator itself follows the executor when unset — which, when the dialog
  // named neither, is the SOURCE SESSION's model. The effective route is what
  // must declare image input; skipping the session arm let a text-only session
  // model be chosen as an imageless witness.
  const visualPrimary = input.visual?.route ?? input.evaluator ?? input.executor ?? sessionRoute
  const visualFallback = input.visual?.fallback
  const routes: {
    readonly label: string
    readonly route?: RouteChoice
    readonly image?: boolean
  }[] = [
    { label: 'evaluator', route: input.evaluator },
    { label: 'evaluator fallback', route: input.evaluatorFallback },
    { label: 'executor', route: input.executor },
    { label: 'executor fallback', route: input.executorFallback },
    ...(input.visual === undefined ? [] : [
      { label: 'visual witness', route: visualPrimary, image: true },
      { label: 'visual witness fallback', route: visualFallback, image: true },
    ]),
  ]
  for (const entry of routes) {
    if (entry.route === undefined) continue
    let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
    try {
      info = await llm.resolveModelInfo(entry.route.provider, entry.route.model)
    } catch {
      return `selected ${entry.label} model is unavailable`
    }
    const effort = entry.route.reasoningEffort
    if (effort !== undefined && !info.reasoning?.efforts.some(level => level.id === effort)) {
      return `selected ${entry.label} reasoning effort is unavailable`
    }
    // Declared modalities are authoritative when the adapter lists them: a
    // text-only witness would fail at request time with UNSUPPORTED_CONTENT.
    if (entry.image === true && info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      return 'selected visual witness model does not declare image input'
    }
  }
  return null
}

/**
 * 发车请求里「这张卡是谁」的字段：Action Card 的 `cardId`。
 *
 * 为什么是它而不是新造一个字段：`guard.preflight` 早就在读同一个键（本会话里排在
 * 这张卡之前的那张同类卡的可比投影），Action Card 的点击路径也一直握着
 * `proposal.cardId`。两个入口读同一个键，才谈得上「同一次发车」。
 *
 * `undefined` = 老调用方（历史载荷里根本没有这个键）；`null` = 形状非法，属于调用
 * 方的错。空串/全空白按「没给」处理：老客户端把空值序列化成 `''` 时不能被误判成
 * 一张卡，否则兼容路径会在升级瞬间全部变成「没体检」。
 */
function cardIdOf(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > 200) return null
  return trimmed
}

/** Step two of the anchor dialog: prepare the run directory before a session exists. */
export const guardPrepare: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const cardId = cardIdOf(call.cardId)
  if (cardId === null) return fail(REDLINE_ERROR.badRequest, 'cardId must be a string')
  const input = prepareInputOf(call, draft)
  if (input === null) return fail(REDLINE_ERROR.badRequest, 'prepare fields are invalid')
  // A new run belongs to the plugin, not to the user repository: the explicit
  // harness home is what selects the plugin-data layout (U03 leftover).
  const home = dshHomeOf(ctx)
  const prepareInput: PrepareRunInput = {
    ...input,
    ...(home === null ? {} : { dshHome: home }),
    // The host's optional capability decides the DEFAULT layout: a pending DSH
    // checkout only has a ledger in plugin data, so `prepareGuardRun` needs to
    // know the service exists before it picks `'dsh'` (`docs/23` §4.2 item 4).
    dshWorktreeAvailable: dshWorktreeServiceOf(ctx) !== undefined,
  }
  // ── 双绿门（体检 8 项）───────────────────────────────────────────────────
  // 来自 Action Card 的发车（载荷带 `cardId`）**必须**自证体检过：缺 exam 就直接
  // 拒绝，绝不落运行目录。这条兜底挡的是「客户端忘了带报告」——只要请求里还有卡片
  // 身份，宿主就不能假装自己没看见。
  //
  // 卡携带 exam 时：指纹必须与当前判据一致，且 8 项无红；否则一张按旧判据出、
  // 或带着红灯的卡永远不该拿到运行目录。**兼容**：不带卡片身份、也不带 exam 的老
  // 调用方一个字节都不走这里，发车行为与改动前逐字相同（E12 / L4）。
  if (cardId !== undefined && (call.exam === undefined || call.exam === null)) {
    return fail(
      REDLINE_ERROR.badRequest,
      '这张卡还没体检：先跑一次发车体检，8 项没有红灯才能发车',
    )
  }
  let exam: ExamReport | null = null
  if (call.exam !== undefined && call.exam !== null) {
    exam = examReportOf(call.exam)
    if (exam === null) {
      return fail(REDLINE_ERROR.badRequest, 'exam must be a complete pre-flight report (8 items); re-run the pre-flight')
    }
    const gate = examGateOf(exam)
    if (gate !== null) return fail(REDLINE_ERROR.badRequest, gate.message)
  }
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  // ── A new worktree copies the source checkout's CURRENT state ─────────────
  // The dialog's「在独立工作树中运行」must not be honoured on a dirty source: the
  // checkout would freeze content the human never confirmed. Only a request that
  // REALLY creates one is gated (`worktree === true`); a plain workspace run and
  // every historical plugin path keep their behaviour byte for byte.
  //
  // This runs BEFORE `prepareGuardRun`, which is the first write: a refusal must
  // leave no ledger, no `.guard/worktrees/<runId>` and no `guard/<runId>` branch
  // behind. `null` means clean (or not a repository at all — no such question).
  if (input.worktree === true) {
    const refusal = await dirtyRefusalOf(resolved.source.cwd)
    if (refusal !== null) return fail(REDLINE_ERROR.badRequest, `${refusal.detail}；${refusal.fix}`)
  }
  // The source session's own model is the witness's last fallback, so it must
  // be resolved BEFORE validation: the modality check has to see it.
  const sourceConfig = resolved.source.config
  const sessionRoute: RouteChoice = {
    provider: sourceConfig.provider,
    model: sourceConfig.model,
    ...(sourceConfig.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: sourceConfig.reasoningEffort }),
  }
  // Every configured route is validated up front: a wrong provider, model or
  // reasoning level must fail in the dialog, not on the first audit turn.
  const invalid = await validatePrepareRoutes(ctx, input, sessionRoute)
  if (invalid !== null) return fail(REDLINE_ERROR.badRequest, invalid)
  try {
    const prepared = await withSessionLock(sessionId, async () => await prepareGuardRun(resolved.source.cwd, prepareInput))
    // 报告写在**运行目录里**（docs/30）：发车后回头查这张卡当时被怎么判，不必再跑
    // 一遍体检。写失败不回滚已建好的台账，但必须如实报错，绝不能静默少两个文件。
    let examFiles: readonly string[] = []
    if (exam !== null) {
      try {
        examFiles = await writeExamReport(prepared.root, exam)
      } catch (error) {
        return fail(
          REDLINE_ERROR.internal,
          'run was created but the pre-flight exam report could not be written: '
            + (error instanceof Error ? error.message : String(error)),
        )
      }
    }
    return redlineOk({
      runId: prepared.runId,
      root: prepared.root,
      files: prepared.files,
      ...(prepared.worktreePath === undefined ? {} : { worktreePath: prepared.worktreePath }),
      // Additive: an older client ignores these, and their absence keeps
      // "historical plugin worktree" answers exactly as they were.
      ...(prepared.worktreeMode === undefined ? {} : { worktreeMode: prepared.worktreeMode }),
      ...(prepared.worktreePending === undefined ? {} : { worktreePending: prepared.worktreePending }),
      ...(prepared.worktreeBranch === undefined ? {} : { worktreeBranch: prepared.worktreeBranch }),
      ...(examFiles.length === 0 ? {} : { examFiles }),
    })
  } catch (error) {
    return fail(REDLINE_ERROR.badRequest, error instanceof Error ? error.message : 'run creation failed')
  }
}

/** Roll one run back to its last checkpoint; requires an explicit confirm. */
export const guardRollback: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null || call.confirm !== 'rollback') return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  // Rolling back while a turn is open would race the in-flight tool writes and
  // the audit that owns the same ledger.
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  // The ledger lives in the directory the run actually works in; for a worktree
  // run the header still names the source project, which holds no ledger at all.
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  // The whole read → git → write-back transaction is serialized: two tabs (or a
  // fast double retry) would otherwise run `git revert` and `store.update`
  // concurrently and fight over `.git/index.lock` and the ledger.
  const answer = await withSessionLock(sessionId, async () => {
    // The outer gate ran before this call queued behind another write; a new
    // turn can open while it waits. Re-check under the lock (as `guard.switch`
    // already did), or the rollback would race a live turn's tool writes.
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const { store } = await guardStoreFor(ctx, cwd, runId)
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const outcome = await rollbackRun({ cwd, runId, sessionId, home })
    if (!outcome.ok) return fail(REDLINE_ERROR.badRequest, outcome.reason)
    // The live attachment holds its own copy of the ledger; refresh it so the
    // anchors and the tool guard see the reopened task immediately.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    // Only a ledger that actually came back `active` may wake the host goal. A
    // sibling-only rollback keeps the milestone gate (`status:'blocked'` +
    // `goalBlocked`), and resuming there would drive turns that `auditTurn`
    // refuses to supervise. That case also gets NO `goalResumed` field: the gate
    // is deliberate, so a `false` here would paint a fake "not resumed" warning.
    const rolledBack = await store.readState()
    const resumable = rolledBack !== null && rolledBack.status === 'active' && rolledBack.goalBlocked === undefined
    //
    // The registry's EXACT live object is required: the goal service compares by
    // reference (`ctx.agents.get(agent.id) !== agent`) and rejects a copy with
    // GOAL_AGENT_NOT_LIVE, which would also flip the run to `setup-failed`.
    const goalResumed = resumable
      ? await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
      : undefined
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await withTurnState(ctx, sessionId, await findSupervisorRun(cwd, sessionId, home, headerCwd, ctx))
    // The same answer `guard.continue` gives: a reopened ledger whose host goal
    // could not be re-armed must say so, or the card shows "in progress" while
    // nothing drives the next turn.
    const hostGoal = hostGoalOf(ctx, agent)
    return redlineOk(summary === null
      ? null
      : { ...summary, ...(goalResumed === undefined ? {} : { goalResumed }), ...(hostGoal === undefined ? {} : { hostGoal }) })
  })
  return answer
}

/**
 * Read-only repository facts for the anchor dialog.
 *
 * The dialog offers「在独立 worktree 中运行」, and a run that commits on the
 * default branch (or inside a GitLab project) is exactly what the checked mode
 * exists to prevent — so the dialog needs to know whether this workspace is a
 * repository before the human picks. Nothing here writes, creates a run, or
 * touches the session; a missing service simply answers `isGit: false`.
 */
export const readGuardRepo: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  try {
    // The question this op answers is about the PROJECT, not about the directory
    // the session happens to run in (`docs/23` §M3-1): "can this project take an
    // isolated worktree, and on which of ITS local branches". `cwd` is where the
    // session works — for a live run that is the checkout, and a checkout that
    // was deleted or retargeted at ANOTHER repository then answered the whole
    // question with that repository's branches. The human picks one and
    // `guard.prepare` only finds out while creating the tree in the source repo.
    // The header is the project (it is what the sidebar groups by), so the facts
    // are read there; the header is a string and can only be "unavailable" when
    // it is empty, in which case the historical `cwd` stays the fallback.
    const projectCwd = headerCwd === '' ? cwd : headerCwd
    const facts = await repoFacts(projectCwd)
    // One read-only extra, and only when the session has actually moved: is the
    // directory it runs in still THIS project's usable checkout? A deleted
    // directory and a checkout of another repository are both "not usable", and
    // both are exactly the situations in which a `git` answer from there is a
    // lie. Absent (not `false`) when nothing moved or the checkout is healthy —
    // the healthy wire shape must stay byte-identical. The verdict itself
    // belongs to `guard.supervisor` (`worktreeMissing`); this op only hands the
    // dialog the fact so it can explain itself.
    const runCheckoutMissing = headerCwd === '' ? false : await runCheckoutMissingOf(headerCwd, cwd)
    return redlineOk({
      // `dirty` / `dirtyFiles` ride along here exactly as `repoFacts` answered
      // them: present only inside a repository, never fabricated as `false`/`[]`.
      ...facts,
      // The dialog words its worktree checkbox from THIS field (`docs/23` §M3-1):
      // a host without the optional service gets the compatible `.guard/worktrees`
      // wording instead of a promise the runtime cannot keep. A boolean, always.
      worktreeServiceAvailable: dshWorktreeServiceOf(ctx) !== undefined,
      // `repoFacts` already carries both when they exist; naming them here keeps
      // the key visible to an older reader that only knows the historical shape.
      ...(facts.localBranches === undefined ? {} : { localBranches: facts.localBranches }),
      ...(facts.mergeTargets === undefined ? {} : { mergeTargets: facts.mergeTargets }),
      ...(runCheckoutMissing ? { runCheckoutMissing: true } : {}),
    })
  } catch (error) {
    return fail(REDLINE_ERROR.internal, `repository probe failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Whether a live session really works in a checkout THIS project cannot use.
 *
 * The question `guard.repo` asks is deliberately narrow — "the session moved
 * somewhere that is not a usable checkout of the project" — and the answer used
 * to be `cwd !== headerCwd && checkoutUsability(headerCwd, cwd) !== 'ok'`, which
 * called two ordinary situations damage:
 *
 *   · a live session sitting in a SUBDIRECTORY of the source project
 *     (`/repo/src` has no `.git` of its own, so the probe answered `'missing'`);
 *   · a project that is not a repository at all, reached through two spellings —
 *     macOS hands `/var/…` to `mkdtemp` and `/private/var/…` to git, so a
 *     literal comparison calls one directory two and no `.git` exists to find.
 *
 * The order below is the contract. One directory in two spellings is NOT
 * movement. A project that is not a repository never had a checkout, so it
 * cannot have lost one. Only then do the two `git rev-parse --git-common-dir`
 * answers decide, because one repository is legitimately reachable from its main
 * checkout, from any linked worktree of it, and from a subdirectory of either —
 * all healthy — while a deleted directory and a checkout of ANOTHER repository
 * are the two states this flag exists to report.
 */
async function runCheckoutMissingOf(projectCwd: string, runCwd: string): Promise<boolean> {
  if (projectCwd === '' || runCwd === '') return false
  // `sameRealDirectory` is literal-first and then `realpath`ing both ends; an
  // unresolvable side answers `false` and falls through to the git questions,
  // which is exactly right for a checkout that has been deleted.
  if (await sameRealDirectory(projectCwd, runCwd)) return false
  // A non-repository project (or one whose own directory is gone) has no
  // checkout concept to begin with: nothing to warn the dialog about.
  const projectCommon = await gitCommonDir(projectCwd)
  if (projectCommon === null) return false
  // Same common directory means the SAME repository — the healthy case, whether
  // the session sits at a linked worktree root or in a nested source directory.
  const runCommon = await gitCommonDir(runCwd)
  return runCommon === null || runCommon !== projectCommon
}

/**
 * Clear a blocked run and let it continue, without a rollback.
 *
 * An evaluator outage blocks the run's goal, which is correct (a judge that
 * cannot judge must not pass anything) but it must not cost the task's
 * progress: this clears the block flag and the outage streak, keeps every
 * attempt and `baseCommit`, and re-arms the goal so the next turn retries the
 * same task. A rollback would reopen the task and restore its scope instead.
 */
export const resumeSupervisor: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  const answer = await withSessionLock(sessionId, async () => {
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const { store } = await guardStoreFor(ctx, cwd, runId)
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const overrideMilestone = call.overrideMilestone === true
    const outcome = await resumeBlockedRun(store, undefined, { overrideMilestone })
    const hostGoal = hostGoalOf(ctx, agent)
    // The ledger and the host goal can disagree. A run whose tasks are all open
    // but whose goal stopped on its own (round limit, or the session-start
    // disarm) is NOT "not blocked": the driver is gone, and clicking 继续 is
    // exactly how a human repairs it. Anything else keeps the old refusal.
    const hostStopped = hostGoal !== undefined
      && (hostGoal.phase !== 'active' || hostGoal.activation !== 'armed')
    if (!outcome.ok) {
      const ledger = await store.readState()
      const shouldRearm = outcome.code === 'not-blocked'
        && hostStopped
        && ledger !== null
        && ledger.status === 'active'
        && ledger.goalBlocked === undefined
      if (!shouldRearm) return fail(REDLINE_ERROR.badRequest, outcome.reason)
      // Clearing the idle counters gives the reopened task a full chance; the
      // event keeps the reason auditable even though no task was BLOCKED.
      await store.mutate(current => ({
        state: {
          ...current,
          tasks: current.tasks.map(task => ({ ...task, stall: undefined })),
          updatedAt: Date.now(),
        },
        events: [{ type: 'run.resumed' as const, at: Date.now(), reason: '人工继续：重新激活宿主目标' }],
      }))
    }
    // The live attachment holds its own copy of the ledger: refresh it so the
    // anchors and the tool guard see the reopened task immediately.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    // Re-arming is what actually lets the next turn run; a completed goal is
    // not recreated here because completion is a different (and final) state.
    const goalResumed = await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await withTurnState(ctx, sessionId, await findSupervisorRun(cwd, sessionId, home, headerCwd, ctx))
    const refreshedHostGoal = hostGoalOf(ctx, agent)
    // A cleared ledger whose host goal could not be re-armed must say so: the
    // card would otherwise look resumed while nothing drives the next turn.
    return redlineOk(summary === null
      ? null
      : { ...summary, goalResumed, ...(refreshedHostGoal === undefined ? {} : { hostGoal: refreshedHostGoal }) })
  })
  return answer
}

/** Resolve a role's route from the request or from the configured fallback. */
function switchRouteOf(
  call: RedlineCall,
  state: {
    readonly evaluator?: RouteChoice
    readonly evaluatorFallback?: RouteChoice
    readonly executor?: RouteChoice
    readonly executorFallback?: RouteChoice
    readonly activeExecutor?: RouteChoice
  },
  role: 'executor' | 'evaluator',
): RouteChoice | null {
  const explicit = evaluatorOf(call.route)
  if (explicit === null) return null
  if (explicit !== undefined) return explicit
  const configured = role === 'executor'
    ? (state.executorFallback ?? state.activeExecutor ?? state.executor)
    : (state.evaluatorFallback ?? state.evaluator)
  return configured === undefined ? null : { ...configured }
}

/**
 * Switch the model of one role, optionally clearing a block at the same time.
 *
 * The execution route belongs to the session, so it is changed through the
 * agent's own `model.select`; the ledger keeps `executor` frozen and records the
 * new route as `activeExecutor`. The evaluator route lives in the ledger. Either
 * way the change is a ledger event, and `resume` is a separate decision: a
 * failed switch must never look like a resumed run.
 */
export const switchSupervisorModel: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const role = call.role
  if (role !== 'executor' && role !== 'evaluator') return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as {
    get?(id: string): (SupervisorAgent & { readonly model?: { select?(selection: Record<string, unknown>): void } }) | undefined
  } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  const { store } = await guardStoreFor(ctx, cwd, runId)
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  // Every read, validation and write happens under the session lock: reading the
  // ledger (or the agent's model) outside it and writing a stale snapshot back
  // would silently drop a concurrent audit/switch.
  const answer = await withSessionLock(sessionId, async () => {
    // The outer gate ran before the lock was granted. A new turn can open while
    // this call waits behind another write; re-checking here is what keeps the
    // session's model from being switched under a live turn.
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const state = await store.readState()
    if (state === null) return fail(REDLINE_ERROR.badRequest, 'run ledger is missing')
    // A resume that cannot succeed is refused BEFORE any side effect. Without
    // this preflight the op selected the session model and persisted the route,
    // then refused the resume — the reply said "switch failed" while the ledger
    // and the model had already changed and the live snapshot still showed the
    // old route.
    if (call.resume === true) {
      const eligibility = canResume(state)
      if (!eligibility.ok && eligibility.code === 'milestone-pending') {
        return fail(REDLINE_ERROR.badRequest, eligibility.reason)
      }
    }
    const route = switchRouteOf(call, state, role)
    if (route === null) return fail(REDLINE_ERROR.badRequest, 'no target model route')
    if (typeof llm?.resolveModelInfo === 'function') {
      let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
      try {
        info = await llm.resolveModelInfo(route.provider, route.model)
      } catch {
        return fail(REDLINE_ERROR.badRequest, `selected ${role} model is unavailable`)
      }
      if (route.reasoningEffort !== undefined
        && !info.reasoning?.efforts.some(level => level.id === route.reasoningEffort)) {
        return fail(REDLINE_ERROR.badRequest, `selected ${role} reasoning effort is unavailable`)
      }
      // A text-only judge would make the visual witness silently receive a text
      // placeholder instead of the screenshots, so its observation would be
      // fabricated. Refuse before the switch is persisted. The same holds for an
      // EXECUTOR switch when no dedicated evaluator exists: the witness follows
      // the evaluator, which follows the session model this switch just changed.
      const witnessFollowsRoute = state.visual?.enabled === true && state.visual.route === undefined
      const judgeFollowsExecutor = role === 'executor' && state.evaluator === undefined
      if (witnessFollowsRoute && (role === 'evaluator' || judgeFollowsExecutor)
        && info.inputModalities !== undefined
        && !info.inputModalities.includes('image')) {
        return fail(
          REDLINE_ERROR.badRequest,
          role === 'executor'
            ? '视觉取证跟随执行模型（评估模型未单独配置）：该模型未声明图片输入。请为这次运行配置 visual.route，或换一个支持图片输入的模型。'
            : '视觉取证跟随评估模型：该模型未声明图片输入。请为这次运行配置 visual.route，或换一个支持图片输入的评估模型。',
        )
      }
    }
    if (role === 'executor' && typeof agent.model?.select !== 'function') {
      return fail(REDLINE_ERROR.internal, 'session model switching is unavailable')
    }
    if (role === 'executor') {
      // The execution route is owned by the session; the judge route is not.
      try {
        agent.model?.select?.({
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return fail(REDLINE_ERROR.internal, `model switch failed: ${message}`)
      }
    }
    const from = role === 'executor' ? (state.activeExecutor ?? state.executor) : state.evaluator
    const previous = from === undefined ? '（未设置）' : routeLabel(from)
    const switched = await store.mutate(current => ({
      state: role === 'executor'
        ? { ...current, activeExecutor: route, updatedAt: Date.now() }
        : { ...current, evaluator: route, updatedAt: Date.now() },
      events: [{
        type: role === 'executor' ? 'executor.switched' as const : 'evaluator.switched' as const,
        at: Date.now(), from: previous, to: routeLabel(route), reason: '人工切换',
      }],
    }))
    if (switched === null) return fail(REDLINE_ERROR.badRequest, 'run ledger is missing')
    // Switching models and clearing a block are separate decisions: only an
    // explicit resume may wake a paused/blocked goal — and only when a block was
    // actually cleared. A goal the human paused by hand must not be woken just
    // because a model switch was submitted with `resume: true`.
    let goalResumed: boolean | undefined
    let resumeRefused: string | undefined
    let failure: string | undefined
    if (call.resume === true) {
      const resumed = await resumeBlockedRun(store)
      if (resumed.ok) {
        goalResumed = await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
      } else if (resumed.code === 'milestone-pending') {
        // The preflight above already refused this from the in-lock snapshot.
        // Reaching here means an audit wrote a failing review in between: the
        // route switch DID commit, so the reply must say the resume was refused
        // instead of pretending the whole switch failed.
        resumeRefused = resumed.reason
      } else if (resumed.code !== 'not-blocked' && resumed.code !== 'completed') {
        failure = resumed.reason
      }
    }
    // Refresh even when the resume was refused: this op may already have
    // committed a route change, and the live attachment must stop showing the
    // old snapshot.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    if (failure !== undefined) return fail(REDLINE_ERROR.badRequest, failure)
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await withTurnState(ctx, sessionId, await findSupervisorRun(cwd, sessionId, home, headerCwd, ctx))
    const hostGoal = hostGoalOf(ctx, agent)
    return redlineOk(summary === null
      ? null
      : {
        ...summary,
        ...(goalResumed === undefined ? {} : { goalResumed }),
        ...(resumeRefused === undefined ? {} : { resumeRefused }),
        ...(hostGoal === undefined ? {} : { hostGoal }),
      })
  })
  return answer
}

interface HostGoalView {
  readonly phase?: string
  readonly activation?: string
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
  readonly blockedReason?: { readonly code?: string; readonly message?: string }
}

/**
 * The host goal's live view, or `undefined` when the host cannot answer.
 *
 * Never guesses: a missing service, a detached agent or a host that omits a
 * field all answer `undefined`, and the card falls back to the ledger alone.
 */
function hostGoalOf(
  ctx: { get(name: string): unknown },
  agent: unknown,
): SupervisorSummary['hostGoal'] | undefined {
  if (agent === undefined) return undefined
  const goals = ctx.get('goals') as { get?(target: unknown): HostGoalView | undefined } | undefined
  if (goals?.get === undefined) return undefined
  let view: HostGoalView | undefined
  try {
    view = goals.get(agent)
  } catch {
    return undefined
  }
  if (view === undefined) return undefined
  const phase = view.phase === 'paused' || view.phase === 'blocked' || view.phase === 'complete'
    ? view.phase
    : 'active'
  return {
    phase,
    activation: view.activation === 'disarmed' ? 'disarmed' : 'armed',
    ...(typeof view.roundsStarted === 'number' ? { roundsStarted: view.roundsStarted } : {}),
    ...(typeof view.maxGoalRounds === 'number' ? { maxGoalRounds: view.maxGoalRounds } : {}),
    ...(view.blockedReason?.code === undefined ? {} : { blockedCode: view.blockedReason.code }),
    ...(view.blockedReason?.message === undefined ? {} : { blockedMessage: view.blockedReason.message }),
  }
}

// ── M4 · guard.merge.preview / guard.merge.apply ───────────────────────────
//
// 人工确认的本地合并（`docs/23` §M4 / §4.5）：**只由人点确认触发**，绝不注册成模型
// 工具，也绝不在任务完成时自动执行。预览是只读诊断，执行在会话锁内重验一次。

interface MergeRunTarget {
  readonly runRoot: string
  readonly runCwd: string
  /**
   * The SOURCE project that owns the run, resolved once by
   * {@link mergeRunTargetOf} and handed to the engine.
   *
   * The engine used to derive every repository fact from `runCwd`, which for a
   * live run is the checkout the session was moved into. That answer is not the
   * project (R7 P1): a checkout retargeted at another repository made the preview
   * describe THAT repository while the card claimed to describe this run's.
   */
  readonly ownerCwd: string
}

type MergeTargetProbe =
  | { readonly ok: true; readonly value: MergeRunTarget }
  | { readonly ok: false; readonly envelope: RedlineEnvelope<never> }

/**
 * Resolve the run a merge may touch, and prove the caller owns it.
 *
 * Shared by the read-only preview and the write so both refuse for exactly the
 * same reasons: an unowned run, a missing ledger, or a worktree directory the
 * host has already archived away (a merge from a vanished checkout would land on
 * commits nobody reviewed).
 */
async function mergeRunTargetOf(ctx: Context, sessionId: string, runId: string): Promise<MergeTargetProbe> {
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) {
    return { ok: false, envelope: fail(REDLINE_ERROR.notLive) }
  }
  const sourceCwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, runId, dshHomeOf(ctx), { includeOwnedCheckout: true })
  if (!probed.ok) return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, probed.message) }
  const owner = await ownershipGate(new GuardStore(probed.root), sessionId)
  if (owner !== null) return { ok: false, envelope: owner }
  const recorded = probed.state?.worktree.path
  const runCwd = typeof recorded === 'string' && recorded !== ''
    ? recorded
    : probed.path ?? sourceCwd
  // A merge rewrites the TARGET branch of the repository this checkout belongs to,
  // so "the directory is there" is not the question — "is it still a checkout of
  // THIS run's repository" is (R6 P2-B). `stat` follows symlinks, so a run checkout
  // retargeted at another repository that happens to carry the same `guard/<runId>`
  // and the same target branch passed the old test and the preview/applied merge
  // then resolved its refs in the FOREIGN repository.
  //
  // The owner is the run's own repository: `sourceWorkspace` is the field
  // `finalizeDshWorktreeRun` froze (the source project is the fallback for a ledger
  // that never recorded one), and a plugin run always works in the source project.
  //
  // The fallback is the HEADER directory, never `sourceCwd`. A LIVE run has
  // already been moved into its checkout (`control.start` does that through the
  // host working-directory service), so `sourceCwd` there IS `runCwd` — and
  // `checkoutUsability(runCwd, runCwd)` compares one directory with itself and
  // answers `'ok'` for a checkout retargeted at ANY repository. That is exactly
  // the cross-repository hole this guard exists to close (R7 P1). The header
  // keeps the original project for the life of the session and is the only
  // directory a run never moves away from (R7 P1).
  const ownerCwd = probed.meta.worktreeMode === 'dsh'
    ? (probed.meta.sourceWorkspace ?? headerCwd)
    : headerCwd
  const usability = await checkoutUsability(ownerCwd, runCwd)
  if (usability === 'missing') {
    return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, 'the run worktree is missing; nothing can be merged') }
  }
  // A real checkout of another repository: the repair is to put the run's own
  // checkout back, and until then NO merge may touch either repository. Decided
  // before the first write of the merge engine (the recorder spec asserts zero).
  if (usability === 'foreign') {
    return {
      ok: false,
      envelope: fail(REDLINE_ERROR.badRequest, 'the run worktree belongs to another repository; nothing can be merged'),
    }
  }
  return { ok: true, value: { runRoot: probed.root, runCwd, ownerCwd } }
}

/** `targetBranch` of one merge call, or a structured refusal. */
function mergeTargetBranchOf(call: RedlineCall): string | null {
  const raw = typeof call.targetBranch === 'string' ? call.targetBranch.trim() : ''
  return raw === '' ? null : raw
}

/** 清理要读的台账：根目录、当前状态与不靠猜 cwd 得到的源项目根（冷启动可能没有）。 */
type CleanupLedgerProbe =
  | {
    readonly ok: true
    readonly root: string
    readonly state: Awaited<ReturnType<GuardStore['readState']>>
    /** 清理的源项目根；冷启动读不到会话 header 且不是 DSH run 时为 `null`。 */
    readonly ownerCwd: string | null
  }
  | { readonly ok: false; readonly envelope: RedlineEnvelope<never> }

/**
 * 会话 header 的原始项目目录：冷启动时唯一不靠猜 cwd 的归属线索。
 *
 * 走公开的 `ctx.sessionQuery`（`readSession` / `readSurface` 返回的 `session.cwd`），
 * 绝不读同步 Session。读不到就是 `undefined`，调用方退回只扫 plugin-data。
 */
async function sessionHeaderCwdOf(ctx: Context, sessionId: string): Promise<string | undefined> {
  const query = ctx.get('sessionQuery') as {
    readSession?(id: string): Promise<unknown>
    readSurface?(id: string): Promise<unknown>
  } | undefined
  const cwdOfSnapshot = (snapshot: unknown): string | undefined => {
    if (snapshot === null || typeof snapshot !== 'object') return undefined
    const session = (snapshot as { readonly session?: unknown }).session
    if (session === null || typeof session !== 'object') return undefined
    const cwd = (session as { readonly cwd?: unknown }).cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
  }
  if (query !== undefined) {
    for (const key of ['readSession', 'readSurface'] as const) {
      try {
        const cwd = cwdOfSnapshot(await query[key]?.(sessionId))
        if (cwd !== undefined) return cwd
      } catch { /* try the next reader */ }
    }
  }
  return undefined
}

/** 清理的 owner 目录：与 mergeRunTargetOf 同一条规则，但不要求检出仍在。 */
function cleanupOwnerCwdOf(meta: RunMeta, headerCwd: string | undefined): string | null {
  if (meta.worktreeMode === 'dsh') {
    const source = typeof meta.sourceWorkspace === 'string' && meta.sourceWorkspace.trim() !== ''
      ? meta.sourceWorkspace.trim()
      : undefined
    return source ?? headerCwd ?? null
  }
  return headerCwd ?? null
}

/**
 * 按 sessionId 反查台账（跨三种布局）。
 *
 * `cwd` 已知（live header 或冷启动从 sessionQuery 读到的 header）时扫三种布局；
 * 未知时只扫所有工作区共用的 plugin-data。只认 `run.json.sessionId === sessionId`
 * 且 `ownershipGate` 也通过的台账，绝不跨会话。
 */
async function cleanupLedgerBySession(
  sessionId: string,
  runId: string,
  home: string | null,
  cwd: string | undefined,
): Promise<CleanupLedgerProbe | null> {
  const scanned = await scanRuns({
    cwd: cwd ?? '',
    home,
    ...(cwd === undefined ? { modes: ['plugin-data'] as const } : {}),
  })
  const found = scanned.find(run => run.runId === runId && run.meta.sessionId === sessionId)
  if (found === undefined) return null
  const owner = await ownershipGate(new GuardStore(found.root), sessionId)
  if (owner !== null) return { ok: false, envelope: owner }
  const state = await new GuardStore(found.root).readState().catch(() => null)
  return { ok: true, root: found.root, state, ownerCwd: cleanupOwnerCwdOf(found.meta, cwd) }
}

/**
 * 按 sessionId / runId 定位清理要读的台账。
 *
 * 与 `mergeRunTargetOf` 分开的原因：清理的幂等分支只读台账，不需要 live agent，
 * 也不需要检出还在（第一次清理成功就会删掉它）。有 live agent 时仍走与合并相同
 * 的 `probeGuardRunRoot` + `ownershipGate`，probe 失败时按 sessionId 回退查台账；
 * 没有 live agent（重启后）时用 `sessionQuery` 读到的会话 header cwd 扫描三种布局
 * （workspace-ignored / legacy-docs / plugin-data），读不到 header 才只扫 plugin-data；
 * 无论哪条路径都用 `ownershipGate` 校验归属。
 */
async function cleanupLedgerOf(ctx: Context, sessionId: string, runId: string): Promise<CleanupLedgerProbe> {
  const home = dshHomeOf(ctx)
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const agentHeaderCwd = agent?.session?.header?.cwd
  if (agent !== undefined && agentHeaderCwd !== undefined) {
    const sourceCwd = effectiveCwdOf(ctx, agent.session, agentHeaderCwd)
    const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, runId, home, { includeOwnedCheckout: true })
    if (probed.ok) {
      const owner = await ownershipGate(new GuardStore(probed.root), sessionId)
      if (owner !== null) return { ok: false, envelope: owner }
      const state = await new GuardStore(probed.root).readState().catch(() => null)
      return { ok: true, root: probed.root, state, ownerCwd: cleanupOwnerCwdOf(probed.meta, agentHeaderCwd) }
    }
    // probe 失败（例如会话当前目录已不在源仓）时仍按 sessionId 回退查台账。
    const fallback = await cleanupLedgerBySession(sessionId, runId, home, agentHeaderCwd)
    if (fallback !== null) return fallback
    return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, probed.message) }
  }
  // 冷启动：没有 live agent，用 sessionQuery 读到的会话 header cwd 定位三种布局
  // （不猜 cwd）；读不到 header 时只扫所有工作区共用的 plugin-data 目录。
  const headerCwd = await sessionHeaderCwdOf(ctx, sessionId)
  const found = await cleanupLedgerBySession(sessionId, runId, home, headerCwd)
  if (found !== null) return found
  return { ok: false, envelope: fail(REDLINE_ERROR.notLive) }
}

/**
 * `guard.cleanup`：合并之后**显式**清理工作树（`docs/26` §二十二）。
 *
 * 为什么不是 `guard.merge.apply` 的一部分：合并与删除是两件独立的事 —— 合并失败时不该
 * 连带删掉人还能修的检出，清理失败时也不该把已经成功的合并说成失败。两次显式动作、
 * 两条独立答案。
 *
 * 幂等优先：台账已经记下 `cleaned` 时直接答回那份记录，不要求 live agent、回合状态
 * 或检出仍在（第一次清理成功已经删掉检出，重启后也没有 live agent）。只有真正要删除
 * 时才要求检出可用并走四道闸门。
 *
 * 默认 fail-closed：读不到会话回合状态（`turn.known === false`）时**不清理** ——
 * "不知道它是不是正在写这棵树"和"它没在写"是两件事，后者才能删。唯一例外
 * （`docs/26` Q18）：台账里已有合法 `cleanup` 意图、且经 `checkoutUsability` 确认检出
 * 缺失时，允许冷启动继续补删剩余分支/tag 并补写 `cleaned`；有意图但检出仍在，或无
 * 意图且检出缺失，一律拒绝且零删除。
 */
export const cleanupMergedRun: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const force = call.force === true

  // 幂等优先：已经清理过的运行只读台账就能回答，不先走 live agent / 检出探测。
  const ledger = await cleanupLedgerOf(ctx, sessionId, runId)
  if (!ledger.ok) return ledger.envelope
  if (ledger.state?.cleaned !== undefined) {
    // 幂等分支也要补齐可能缺失的审计事件（tasks.json 已写 cleaned、appendEvents 失败时）。
    const ensured = await ensureCleanupRecorded(new GuardStore(ledger.root), ledger.state.runId, ledger.state.cleaned)
    if (!ensured.ok) {
      return fail(
        REDLINE_ERROR.badRequest,
        `台账已记录清理完成，但补写 run.cleaned 事件失败：${ensured.message}（ledger-write-failed）。重试会再次幂等补写`,
      )
    }
    return redlineOk({ runId, alreadyClean: true, cleaned: ledger.state.cleaned })
  }

  return await withSessionLock(sessionId, async () => {
    // 等锁期间另一个清理可能刚写完 cleaned 并删掉检出：锁内先重读台账。
    const latest = await new GuardStore(ledger.root).readState().catch(() => null)
    if (latest?.cleaned !== undefined) {
      const ensured = await ensureCleanupRecorded(new GuardStore(ledger.root), latest.runId, latest.cleaned)
      if (!ensured.ok) {
        return fail(
          REDLINE_ERROR.badRequest,
          `台账已记录清理完成，但补写 run.cleaned 事件失败：${ensured.message}（ledger-write-failed）。重试会再次幂等补写`,
        )
      }
      return redlineOk({ runId, alreadyClean: true, cleaned: latest.cleaned })
    }
    // 真正要删除时才要求检出可用，并与合并共用同一套 owner / 检出探测。
    const target = await mergeRunTargetOf(ctx, sessionId, runId)
    const intent = latest === null ? undefined : cleanupIntentOf(latest)
    let runRoot: string
    let ownerCwd: string
    if (target.ok) {
      runRoot = target.value.runRoot
      ownerCwd = target.value.ownerCwd
    } else {
      // 只有台账里已有清理意图（上一次已过闸门并删掉检出）时，才允许在检出缺失后
      // 继续补完分支/tag；未合并、非本仓、他人 run 仍由 ownershipGate 与闸门 1/3 拒绝。
      if (intent === undefined || ledger.ownerCwd === null) {
        // live + 无意图 + 检出缺失：清理接口不该泄露合并的措辞，按清理语言的 missing-checkout 回答。
        const liveAgent = (ctx.get('agents') as { get?(id: string): unknown } | undefined)?.get?.(sessionId) !== undefined
        if (liveAgent && ledger.ownerCwd !== null && latest !== null) {
          const checkoutPath = typeof latest.worktree.path === 'string' ? latest.worktree.path.trim() : ''
          const checkoutState = checkoutPath === '' ? 'missing' : await checkoutUsability(ledger.ownerCwd, checkoutPath)
          if (checkoutState === 'missing') {
            return fail(REDLINE_ERROR.badRequest, cleanupFailureMessageOf({
              reasonCode: 'missing-checkout',
              message: `检出「${checkoutPath}」已不存在或不再是 git 检出，无法确认要删的是什么`,
            }))
          }
          if (checkoutState === 'foreign') {
            return fail(REDLINE_ERROR.badRequest, cleanupFailureMessageOf({
              reasonCode: 'foreign-checkout',
              message: `检出「${checkoutPath}」属于另一个仓库（软链被改指过？）：绝不越界删除`,
            }))
          }
        }
        return target.envelope
      }
      runRoot = ledger.root
      ownerCwd = ledger.ownerCwd
    }
    const turn = await turnStateOfSession(ctx, sessionId)
    if (!turn.known) {
      // 只有「检出已缺失 + 有清理意图」的重试才能在没有 live agent 时继续：那棵树已经
      // 不在了，剩下的只是补删分支/tag 与补写台账；闸门 1 仍由 runCleanup 重新实证。
      const checkoutPath = latest !== null && typeof latest.worktree.path === 'string' ? latest.worktree.path : ''
      const checkoutState = intent === undefined ? 'missing' : await checkoutUsability(ownerCwd, checkoutPath)
      if (intent === undefined || checkoutState !== 'missing') {
        return fail(REDLINE_ERROR.internal, '读不到这个会话的回合状态：无法确认它是不是正在写这棵树，先不清理')
      }
    }
    const outcome = await runCleanup({
      runRoot,
      ownerCwd,
      turnOpen: turn.known ? turn.open : false,
      ...(force ? { force: true } : {}),
    })
    if (!outcome.ok) return fail(REDLINE_ERROR.badRequest, cleanupFailureMessageOf(outcome))
    return redlineOk({
      runId,
      alreadyClean: outcome.alreadyClean,
      cleaned: outcome.cleaned,
    })
  })
}

/** 拒绝文案（含脏路径清单）：卡片要能点名让人处理，不能只说"失败了"。 */
function cleanupFailureMessageOf(outcome: {
  readonly reasonCode: string
  readonly message: string
  readonly dirtyFiles?: readonly string[]
}): string {
  const parts = [outcome.message + '（' + outcome.reasonCode + '）']
  if (outcome.dirtyFiles !== undefined && outcome.dirtyFiles.length > 0) {
    parts.push('未提交：' + outcome.dirtyFiles.join(', '))
  }
  return parts.join('；')
}

/** Read-only merge preview: one merge-tree probe, zero writes. */
export const previewMergedRun: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const targetBranch = mergeTargetBranchOf(call)
  if (targetBranch === null) return fail(REDLINE_ERROR.badRequest, 'targetBranch must be a non-empty branch name')
  const target = await mergeRunTargetOf(ctx, sessionId, runId)
  if (!target.ok) return target.envelope
  return redlineOk(await previewRunMerge({
    runRoot: target.value.runRoot,
    runCwd: target.value.runCwd,
    ownerCwd: target.value.ownerCwd,
    runId,
    targetBranch,
  }))
}

/** The only confirmation word `guard.merge.apply` accepts. */
const MERGE_CONFIRMATION: string = 'merge'

/**
 * The one sentence a refused merge answers with, structured details included.
 *
 * `fail()` carries a code and a message and nothing else, and the envelope shape
 * is frozen (`docs/02` §5.1): so the conflict list, the dirty list and the
 * reason code ride INSIDE the message. A card that cannot say which file
 * conflicts is a card the human cannot act on.
 */
function mergeFailureMessageOf(outcome: {
  readonly reasonCode: string
  readonly message: string
  readonly conflictFiles?: readonly string[]
  readonly dirtyFiles?: readonly string[]
}): string {
  const parts = [outcome.message + '（' + outcome.reasonCode + '）']
  if (outcome.conflictFiles !== undefined && outcome.conflictFiles.length > 0) {
    parts.push('冲突：' + outcome.conflictFiles.join(', '))
  }
  if (outcome.dirtyFiles !== undefined && outcome.dirtyFiles.length > 0) {
    parts.push('脏文件：' + outcome.dirtyFiles.join(', '))
  }
  return parts.join('；')
}

/**
 * Perform the merge a human confirmed.
 *
 * Two refusals happen before ANY git process can be started: a missing
 * `confirm:'merge'` and an empty `mergeToken`. That order is the whole point of
 * the card (matrix row 8) — a call that only forgot the confirmation must be
 * unable to rewrite a branch.
 *
 * The repository lock is NOT taken here: `applyRunMerge` owns
 * `withRepoMergeLock`, and nesting two repo locks would deadlock the second
 * tab instead of serializing it.
 */
export const applyMergedRun: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  if (call.confirm !== MERGE_CONFIRMATION) {
    return fail(REDLINE_ERROR.badRequest, 'merge needs an explicit confirmation')
  }
  const mergeToken = typeof call.mergeToken === 'string' ? call.mergeToken.trim() : ''
  if (mergeToken === '') return fail(REDLINE_ERROR.badRequest, 'merge needs a preview token')
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const targetBranch = mergeTargetBranchOf(call)
  if (targetBranch === null) return fail(REDLINE_ERROR.badRequest, 'targetBranch must be a non-empty branch name')
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const target = await mergeRunTargetOf(ctx, sessionId, runId)
  if (!target.ok) return target.envelope
  return await withSessionLock(sessionId, async () => {
    // Queued behind other writes for this session: a new turn may have opened
    // while this call waited, and a merge must land on a turn boundary.
    const inside = await anchorGate(ctx, sessionId)
    if (inside !== null) return inside
    const outcome = await applyRunMerge({
      runRoot: target.value.runRoot,
      runCwd: target.value.runCwd,
      ownerCwd: target.value.ownerCwd,
      runId,
      targetBranch,
      mergeToken,
      confirm: 'merge',
    })
    if (!outcome.ok) {
      const message = mergeFailureMessageOf(outcome)
      // `conflict` / `token-mismatch` mean "the pair you reviewed is not the pair
      // on disk any more": the repair is to preview again, never to retry the
      // same call. Everything else is an illegal or unfinished state.
      return outcome.reasonCode === 'conflict' || outcome.reasonCode === 'token-mismatch'
        ? fail(REDLINE_ERROR.conflict, message)
        : fail(REDLINE_ERROR.badRequest, message)
    }
    return redlineOk({
      mergeSha: outcome.mergeSha,
      sourceBranch: outcome.sourceBranch,
      targetBranch: outcome.targetBranch,
      ...(outcome.targetWorktreePath === undefined ? {} : { targetWorktreePath: outcome.targetWorktreePath }),
      // Only a true flag is forwarded; an old/unknown host keeps the exact old shape.
      ...(outcome.libRebuildRequired === true ? { libRebuildRequired: true } : {}),
      preview: outcome.preview,
    })
  })
}

/**
 * Attach the session's turn boundary to a supervisor summary.
 *
 * The writing card actions (`guard.continue` / `guard.rollback` /
 * `guard.switch`) already refuse an open turn under the session lock, but the
 * card only learned that by firing the click and painting the host's raw English
 * refusal (`the session has an open turn`). Reporting the fact lets the card
 * disable those buttons first.
 *
 * `known: false` (the session is not hosted here, or its log cannot be read)
 * must NOT become `false`: an unreadable log is unknown, and a fabricated
 * "closed" would re-enable buttons the host is going to refuse anyway.
 */
async function withTurnState(
  ctx: Context,
  sessionId: string,
  summary: SupervisorStatusSummary | null,
): Promise<SupervisorStatusSummary | null> {
  if (summary === null) return null
  const turn = await turnStateOfSession(ctx, sessionId)
  return turn.known ? { ...summary, turnOpen: turn.open } : summary
}

/** Read-only supervisor summary for one session (null when it has no run). */
export const readSupervisor: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const agents = ctx.get('agents') as { get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent !== undefined && headerCwd !== undefined) {
    // Read the run where it actually works: a supervisor worktree run keeps its
    // header on the source project, so the header alone answers "no run".
    //
    // The header is ALSO the run's owner: a plugin-mode run records its checkout
    // as its workspace and proves no `sourceWorkspace`, so a summary that is not
    // told the project asks the checkout about itself and answers `'ok'` for a
    // checkout replaced by another repository.
    const summary = await withTurnState(ctx, sessionId, await findSupervisorRun(
      effectiveCwdOf(ctx, agent.session, headerCwd),
      sessionId,
      dshHomeOf(ctx),
      headerCwd,
      ctx,
    ))
    const hostGoal = hostGoalOf(ctx, agent)
    if (summary === null) {
      // No L2 ledger, but an L1 rule session still has something to show: its
      // frozen card names the branch it runs in, which is the ONLY worktree fact
      // the contract lets an L1 card render (`docs/23` §4.6-2 item 2). Without
      // this the badge never appeared at all, because L1 has no `runs/` entry.
      const l1 = await l1SummaryOf(ctx, sessionId)
      // NO `hostGoal` here, deliberately. An L1 rule session owns no run that a
      // host goal could drive: attaching the surrounding session's goal made
      // `hostStopped` true (a paused / round-limited / completed `/goal`), which
      // the card reads as "继续运行" — and that button posts `guard.continue`
      // with `runId: 'l1:…'`, which `isSafeRunId` rejects. L2 only.
      return redlineOk(l1 === null ? null : { ...l1, agentLive: true })
    }
    return redlineOk({ ...summary, agentLive: true, ...(hostGoal === undefined ? {} : { hostGoal }) })
  }
  // The agent is gone (tab closed, or the process restarted and has not
  // re-attached this session yet). The run may still be on disk: answering
  // `notLive` here made the whole card vanish with no explanation, which reads
  // as "my run disappeared" even though the ledger was intact.
  //
  // 这里读的是台账本身（`run.json.sessionId`），不是某个"记住的挂载"文件
  // （`docs/26` §十九 G14–G17）：一条运行挂载在哪个会话只有一个真相源，索引与它打架时
  // 谁都不知道该信哪个。
  const summary = await withTurnState(ctx, sessionId,
    await findSupervisorRunWithoutAgent(sessionId, dshHomeOf(ctx), ctx))
  if (summary === null) {
    // No readable L2 mount — but a plugin-minted L1 rule session keeps its card
    // in plugin data and owns no `runs/` entry, so a process restart (or a tab
    // closed before re-attach) must not erase a card that is still on disk. The
    // card is read-only, and it says so.
    const l1 = await l1SummaryOf(ctx, sessionId, { agentLive: false })
    return l1 === null ? fail(REDLINE_ERROR.notLive) : redlineOk(l1)
  }
  return redlineOk({ ...summary, agentLive: false })
}

/**
 * The read-only summary of an L1 rule session, or `null` when it owns no card.
 *
 * It reports ONLY what an L1 conversation really is: the frozen goal, the branch
 * it runs in, and the `side-eval` tier. Every L2 field (tasks, phase, merge
 * targets, merge record) is either a neutral default or absent — inventing them
 * would let the card offer actions this session can never perform.
 *
 * `runId` is a labelled pseudo id rather than `''`: the client's
 * `supervisorSummaryOf` treats an empty `runId` as an unreadable answer, and a
 * card that silently disappears is worse than a card that names its tier. The
 * `l1:` prefix makes it impossible to mistake for a real run directory.
 */
async function l1SummaryOf(
  ctx: Context,
  sessionId: string,
  options: { readonly agentLive?: boolean } = {},
): Promise<SupervisorStatusSummary | null> {
  // Only a session THIS plugin minted can own an anchor card, so an ordinary
  // conversation pays for no lookup at all.
  if (!isPluginMintedSessionId(sessionId)) return null
  let card: Awaited<ReturnType<ReturnType<typeof createRedlineAnchorStore>['read']>>
  try {
    const serviceOf = (name: string): unknown => (ctx.get as (key: string) => unknown)(name)
    card = await createRedlineAnchorStore({ get: serviceOf }).read(sessionId)
  } catch {
    // No harness home / a damaged card: nothing durable to show.
    return null
  }
  if (card === null) return null
  // An L1 rule card names the checkout it runs in; once that directory is no
  // longer a usable checkout OF THIS REPOSITORY, the card must SAY so instead of
  // offering merge/rollback on a vanished or swapped tree. `isDirectoryPath` only
  // answers "the path exists" and `stat` follows symlinks, so a path retargeted
  // at ANOTHER repository answered "present" forever — the same defect class L2
  // already closed with `checkoutUsability` (`worktreeMissingOf`), and one card
  // must not give two answers for one broken checkout.
  //
  // The owner has to come from the card: L1 has no `run.json`, so `repositoryRoot`
  // is the only proof that the checkout is ours. An older card records none, and
  // then nothing can be proven — keep the historical existence question there
  // rather than guessing an owner (which would report every legacy card missing).
  const owner = card.repositoryRoot
  const worktreeMissing = card.worktreeBranch === undefined
    ? false
    : owner === undefined || owner === ''
      ? !(await isDirectoryPath(card.cwd))
      : await checkoutUsability(owner, card.cwd) !== 'ok'
  return {
    runId: `l1:${sessionId.slice(-8)}`,
    phase: 'ready',
    // A live rule session is running, not "completed 0/0": every L2 field below
    // is a neutral default and the card renders the tasks the summary names —
    // none. `mergeSectionOf` still keeps the merge area away by tier AND by the
    // `l1:` id, so the status change opens no L2 action.
    status: 'active',
    goal: card.goal,
    parallel: 1,
    enforcement: 'warn-only',
    done: 0,
    total: 0,
    tasks: [],
    pendingRequests: 0,
    updatedAt: card.updatedAt,
    // **恢复 / 显示路径，不是创建路径**：新建 `guardTier: 'side-eval'` 已自 2026-12-11 起
    // 在 carrier / anchor 入口被 `redline/l1-retired` 拒绝，但盘上的老卡真实存在，冷启后
    // 状态卡靠这个字段渲染档位（`contextView` / `supervisorDock` 读 `guardTier` 拼
    // `guard.tier.side-eval.label`）。删掉它 = 老卡失去档位标题；所以它不是死代码。
    guardTier: 'side-eval',
    ...(card.worktreeBranch === undefined ? {} : { worktreeBranch: card.worktreeBranch }),
    ...(worktreeMissing ? { worktreeMissing: true } : {}),
    ...(options.agentLive === undefined ? {} : { agentLive: options.agentLive }),
  }
}

/**
 * The panel's transport to OUR route (`REDLINE_CHANNEL_ROUTE`) — the only way the
 * browser half talks to the editing layer.
 *
 * Two contracts this file exists to keep:
 *
 * 1. **One path, shared with the host.** The URL is `REDLINE_CHANNEL_ROUTE` from
 *    `src/shared/redline-route.ts`, never a literal. A hand-written path on either
 *    side is how "前缀/形状不成对" turns into a silent 404 (`docs/01` F1,
 *    `docs/05` A12) — the `channel` lane asserts the host REGISTERS that constant,
 *    and `tests/client-logic/redline-channel.spec.ts` asserts the client POSTS it.
 *
 * 2. **Failures are values, never exceptions.** Every outcome is either
 *    `{ok:true, value}` or `{ok:false, code, message}` with a STABLE code, because
 *    the editor must show the reason while keeping the user's input
 *    (`docs/03` R3.5). An exception escaping here would blank the row instead.
 *
 * Reads the FULL text: `node.read` answers the durable event's complete body, not
 * the list preview (`docs/01` F35) — the editor prefills from exactly this.
 */

import { REDLINE_ERROR } from '../shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE, type RedlineEnvelope } from '../shared/redline-route'
import type { ChildCapacity } from '../shared/redline-capacity'
import type { OriginRecord } from '../shared/redline-origins'
import type { DraftTable } from '../shared/redline-drafts'
import type { TurnState } from '../shared/redline-turn'
import type { SupervisorSummary } from '../shared/redline-supervisor'
import { isGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import {
  parseDiagnosticMutationValue,
  parseDiagnosticReadValue,
  type DiagnosticDecideAction,
  type DiagnosticMutationValue,
  type DiagnosticReadValue,
  type DiagnosticSourceKey,
} from '../shared/redline-diagnostics'

/** One row's complete content, as `node.read` answers it. */
export interface RedlineRow {
  readonly seq: number
  /** The durable event type (`docs/03` R3.2 keys the editor fields off it). */
  readonly type: string
  readonly text: string
  readonly reasoning: string
  readonly isError: boolean
}

/** The edit the editor submits. `reasoning`/`isError` are only meaningful per type. */
export interface DraftEdit {
  readonly text: string
  readonly reasoning: string
  readonly isError: boolean
}

/** The transport's outcome: a value, or a stable code the UI turns into a sentence. */
export type RedlineResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** Narrow an untrusted body to our envelope. */
function envelopeOf(body: unknown): RedlineEnvelope<unknown> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const bag = body as { ok?: unknown; value?: unknown; error?: unknown }
  if (bag.ok === true) return { ok: true, value: bag.value }
  if (bag.ok === false) {
    const error = bag.error
    if (error === null || typeof error !== 'object') return null
    const { code, message } = error as { code?: unknown; message?: unknown }
    if (typeof code !== 'string') return null
    return { ok: false, error: { code, message: typeof message === 'string' ? message : code } }
  }
  return null
}

/** POST one op and normalize every possible outcome into a {@link RedlineResult}. */
async function call<T>(body: Record<string, unknown>): Promise<RedlineResult<T>> {
  let response: Response
  try {
    response = await fetch(REDLINE_CHANNEL_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The route is `no-store` on the host side too; a cached refusal would be a
      // lie the user cannot get rid of by saving again.
      cache: 'no-store',
      body: JSON.stringify(body),
    })
  } catch (error) {
    return { ok: false, code: REDLINE_ERROR.transport, message: error instanceof Error ? error.message : String(error) }
  }
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    return {
      ok: false,
      code: REDLINE_ERROR.transport,
      message: `${REDLINE_ERROR.transport}: HTTP ${String(response.status)} ${error instanceof Error ? error.message : ''}`.trim(),
    }
  }
  const envelope = envelopeOf(parsed)
  if (envelope === null) {
    return { ok: false, code: REDLINE_ERROR.transport, message: `${REDLINE_ERROR.transport}: HTTP ${String(response.status)}` }
  }
  if (!envelope.ok) return { ok: false, code: envelope.error.code, message: envelope.error.message }
  return { ok: true, value: envelope.value as T }
}

/** One row's COMPLETE content — the editor's only prefill source. */
export async function readRow(sessionId: string, seq: number): Promise<RedlineResult<RedlineRow>> {
  return await call<RedlineRow>({ op: 'node.read', sessionId, seq })
}

/**
 * Whether this session can be edited right now (`docs/03` R4.3). Asked BEFORE the
 * editor opens, because the demo blocks editing entirely mid-turn / on a session
 * this process does not host — a save button that fails after the click is a
 * worse experience than one that is disabled with the reason beside it.
 */
export async function readTurnState(sessionId: string): Promise<RedlineResult<TurnState>> {
  return await call<TurnState>({ op: 'turnState', sessionId })
}

/** Every local edit of this session (the row markers and the prefill read this). */
export async function listDrafts(sessionId: string): Promise<RedlineResult<DraftTable>> {
  return await call<DraftTable>({ op: 'draft.list', sessionId })
}

/**
 * Save one row's local edit. Refusals are expected values: `redline/no-change`
 * (identical to the version in effect) and `redline/empty-content`.
 */
export async function saveDraft(sessionId: string, seq: number, edit: DraftEdit): Promise<RedlineResult<DraftTable>> {
  return await call<DraftTable>({ op: 'draft.update', sessionId, seq, edit })
}

/** Forget one row's local edit (the row goes back to its original). */
/**
 * 标为「不要」（`excluded: true`）或取消标记（`false`）。**只写插件本地** ——
 * 当前会话一个字都不写；开启子会话时由首条任务逐字声明这几条作废（`docs/11` D65）。
 */
export async function excludeDraft(sessionId: string, seq: number, excluded: boolean): Promise<RedlineResult<DraftTable>> {
  return await call<DraftTable>({ op: 'draft.exclude', sessionId, seq, excluded })
}

export async function dropDraft(sessionId: string, seq: number): Promise<RedlineResult<DraftTable>> {
  return await call<DraftTable>({ op: 'draft.drop', sessionId, seq })
}

/** 确认框五项 + 组装好的首条任务（开子会话**之前**能问的全部事实；只读）。 */
export interface ChildPlan {
  /** 五项固定项，另加可选的「锚点（首尾各一次）」：来源 / 会带上的内容 / 第一句话 / 锚点 / 配置回程 / 取消。 */
  items: readonly { label: string; text: string }[]
  /** 会逐字带过去的本地改动（按 seq）。 */
  carriedSeqs: readonly number[]
  /** 已删除、不会写进普通新会话的 seq。 */
  excludedSeqs: readonly number[]
  /** Opaque confirmation token: exact operation + draft + source + manifest versions. */
  draftRevision: string
  /** 组装好的最终发送全文；被拒绝时为 `null`。用户可在确认框直接编辑。 */
  prompt: string | null
  /** 默认冻结配置；修改只作用于即将创建的普通新会话。 */
  config?: { agentPreset: string; provider: string; model: string; reasoningEffort?: string }
  /** 首条任务的读数（M2-20）：UTF-8 字节 / 行 / 带了几条改动；被拒绝时为 `null`。 */
  metrics: { bytes: number; lines: number; edits: number } | null
  /** 被拒绝时给一句人话（例如"第一句话必须你自己写"）。 */
  refusal: { code: string; message: string } | null
  /**
   * 默认方案的条目统计（`docs/19` §6.4，宿主 `buildManifest().counts` 的直传）。
   *
   * ⚠️ **只有宿主算这一份**：`trimmed` 已经排除"被人工编辑/明确保留/删除覆盖掉"的裁剪
   * （优先级合并算法只有 `src/redline/manifest.ts` 一份）。客户端不许自己再算一遍。
   * 老宿主没有这个字段 ⟹ 界面只显示它自己已经有的草稿读数，并如实标注。
   */
  counts?: ChildPlanCounts
  /**
   * 有效（非 stale）诊断决定的不透明 token：`"<decisionRevision>:<reportRevision>"`；
   * 没有有效决定时是 `''`。**只当不透明串用**，界面不解析它。
   */
  diagnosticRevision?: string
  /**
   * 逐条去向（宿主算的条目级审计）：每一条来源这次是带上、被改、被删还是被体检裁剪。
   * 老宿主没有这个字段 ⟹ 界面对这一段**什么都不显示**，绝不猜。
   */
  decisionSnapshot?: readonly ChildPlanDecisionEntry[]
  /**
   * 这个会话有决定文件、但已不再匹配当前来源/草稿/规则 ⟹ 决定**不生效**。
   * 界面必须这么说，并且不许提供"沿用旧报告"的按钮（`docs/19` §7）。
   */
  diagnosticStale?: boolean
}

/** 默认方案的条目统计（宿主直传；缺字段/形状不对时 `planCountsOf` 回 `null`）。 */
/** 一条来源在这次投递里的最终去向（只含身份 + 动作 + 理由，没有任何正文）。 */
export interface ChildPlanDecisionEntry {
  readonly key: string
  readonly action: 'keep' | 'edited' | 'deleted' | 'trimmed'
  readonly reason?: string
}

/**
 * 通道读来的逐条去向：进渲染前**先验形状**（本项目的老教训：喂错形状会把面板渲染炸掉）。
 * 任何一条不合规就当"没有这份清单"，宁可少显示也不误导。
 */
export function planDecisionSnapshotOf(raw: unknown): ChildPlanDecisionEntry[] | null {
  if (!Array.isArray(raw)) return null
  const out: ChildPlanDecisionEntry[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
    const bag = item as Record<string, unknown>
    if (typeof bag.key !== 'string' || bag.key === '') return null
    const action = bag.action
    if (action !== 'keep' && action !== 'edited' && action !== 'deleted' && action !== 'trimmed') return null
    if (bag.reason !== undefined && typeof bag.reason !== 'string') return null
    out.push({ key: bag.key, action, ...(bag.reason === undefined ? {} : { reason: bag.reason }) })
  }
  return out
}

export interface ChildPlanCounts {
  readonly total: number
  readonly carried: number
  readonly edited: number
  readonly deleted: number
  readonly trimmed: number
  readonly kept: number
}

/** 形状不可信 ⟹ re-prove 一遍再进渲染；`null` = 老宿主没有这份读数。 */
export function planCountsOf(raw: unknown): ChildPlanCounts | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  const fields = ['total', 'carried', 'edited', 'deleted', 'trimmed', 'kept'] as const
  for (const field of fields) {
    const value = bag[field]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null
  }
  return {
    total: bag.total as number,
    carried: bag.carried as number,
    edited: bag.edited as number,
    deleted: bag.deleted as number,
    trimmed: bag.trimmed as number,
    kept: bag.kept as number,
  }
}

/** Anchor delivery mode: inside the first message, or as a per-request runtime rule. */
export type CarrierAnchorMode = 'message' | 'runtime'

/** Human-written fields of one anchored conversation. */
export interface AnchorInput {
  readonly task: string
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  /** Prepared supervisor run id; the run directory already exists on disk. */
  readonly guardRunId?: string
  /** Run worktree the new session works in; never registered as a DSH workspace. */
  readonly guardWorktreePath?: string
  /** Optional explicit permission preset applied to the newly created session. */
  readonly permissionPreset?: 'danger-full-access'
}

export interface AnchorPlan {
  /** Exact runtime snapshot registered on the new session. */
  readonly snapshot: string
  readonly snapshotFingerprint: string
  readonly requestFingerprint: string
  readonly title: string
  readonly workspaceId: string
  /** Directory the new session runs in; probes and relative paths resolve here. */
  readonly cwd?: string
  readonly config?: { agentPreset: string; provider: string; model: string; reasoningEffort?: string }
}

export interface AnchorStarted {
  readonly sessionId: string
  readonly title: string
  readonly mode: 'created' | 'resumed' | 'live'
  readonly delivery: 'sent' | 'already-present'
  readonly messageId: string
}

/** Read-only preview of one anchored conversation; creates nothing. */
export async function planAnchor(sessionId: string, input: AnchorInput): Promise<RedlineResult<AnchorPlan>> {
  return await call<AnchorPlan>({ op: 'anchor.plan', sessionId, ...input })
}

/** One deterministic probe the plugin will run itself (never the model). */
export interface GuardProbeInput {
  readonly id: string
  readonly taskId: string
  readonly weight: 'light' | 'heavy'
  readonly spec: {
    readonly kind: 'command'
    readonly cmd: string
    readonly args: readonly string[]
    readonly expectExit?: number
  }
  readonly enabled?: boolean
}

/** Step two of the anchor dialog: create the supervisor run directory. */
export interface GuardPrepareInput {
  readonly task: string
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  /** Task table, one `ID | title | acceptance | scope` line per task. */
  readonly tasks: string
  readonly parallel?: number
  readonly worktree?: boolean
  /** Strict mode: deny out-of-scope writes and shell tools. */
  readonly enforcement?: 'enforce'
  /** Optional dedicated evaluator model route; defaults to the session's main model. */
  readonly evaluator?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  /** Evaluator route tried when the primary judge cannot answer. */
  readonly evaluatorFallback?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  /** Execution route recorded for this run (the session owns the live value). */
  readonly executor?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  /** Execution route to switch to when the primary executor cannot run. */
  readonly executorFallback?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  /** Observation-only visual witness configuration. */
  readonly visual?: {
    readonly enabled: boolean
    readonly route?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
    readonly fallback?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  }
  /** Retry target: rewrite this run directory instead of creating a new one. */
  readonly runId?: string
  /** Deterministic probes, executed by the plugin before any evaluation. */
  readonly probes?: readonly GuardProbeInput[]
}

export interface GuardPrepared {
  readonly runId: string
  readonly root: string
  readonly files: readonly string[]
  readonly worktreePath?: string
}

/**
 * 状态卡新增的协议字段（U17）：护栏档位、结构化中断分类、一键建议动作、旁路轨迹。
 *
 * 词表以宿主 `status.ts` 为唯一来源；客户端这份字面量只用于**接受**判断——未知值被
 * 丢掉（界面不替宿主编造分类），缺字段则整块缺席（老宿主照旧渲染）。
 */
export const SUPERVISOR_BLOCK_CATEGORIES = [
  'infra-timeout',
  'infra-quota',
  'evidence-gap',
  'drift-detected',
  'scope-violation',
  'human-gate',
] as const

export type SupervisorBlockCategory = (typeof SUPERVISOR_BLOCK_CATEGORIES)[number]

/** 卡片只渲染最近 5 条；宿主已经按时间倒序给，这里再兜一层上限。 */
export const SUPERVISOR_TRAJECTORY_LIMIT = 5
const TRAJECTORY_TEXT_LIMIT = 200

export type SupervisorTrajectoryKind = 'done' | 'nudge' | 'skipped'

/** 一条 Side-Eval 护航轨迹（纯展示数据：有界字符串，没有嵌套对象）。 */
export interface SupervisorTrajectoryEntry {
  readonly at: number
  readonly kind: SupervisorTrajectoryKind
  readonly status?: string
  readonly rule?: string
  readonly finding?: string
  readonly nudge?: string
}

export interface SupervisorStatusFields {
  /** 这一轮按哪一档准备；`undefined` = 未分级（旧台账），界面必须如实说“未分级”。 */
  readonly guardTier?: GuardTier
  readonly blockCategory?: SupervisorBlockCategory
  readonly suggestedAction?: string
  /** 稳定动作 id：界面据此绑按钮，不解析文案。 */
  readonly suggestedActionId?: string
  readonly trajectory?: readonly SupervisorTrajectoryEntry[]
}

export type SupervisorStatusSummary = SupervisorSummary & SupervisorStatusFields

const SUPERVISOR_ADDED_KEYS: readonly string[] = [
  'guardTier',
  'blockCategory',
  'suggestedAction',
  'suggestedActionId',
  'trajectory',
]

function boundedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const flat = value.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= TRAJECTORY_TEXT_LIMIT ? flat : flat.slice(0, TRAJECTORY_TEXT_LIMIT) + '…'
}

/** 一条轨迹；`null` = 形状不完整，直接不渲染（不猜它的 kind 或时间）。 */
function trajectoryEntryOf(raw: unknown): SupervisorTrajectoryEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  const at = bag.at
  if (typeof at !== 'number' || !Number.isFinite(at)) return null
  const kind: SupervisorTrajectoryKind | null = bag.kind === 'done'
    ? 'done'
    : bag.kind === 'nudge'
      ? 'nudge'
      : bag.kind === 'skipped'
        ? 'skipped'
        : null
  if (kind === null) return null
  const status = boundedString(bag.status)
  const rule = boundedString(bag.rule)
  const finding = boundedString(bag.finding)
  const nudge = boundedString(bag.nudge)
  return {
    at,
    kind,
    ...(status === undefined ? {} : { status }),
    ...(rule === undefined ? {} : { rule }),
    ...(finding === undefined ? {} : { finding }),
    ...(nudge === undefined ? {} : { nudge }),
  }
}

/** 轨迹数组：不是数组 = 这个字段缺省；坏条目逐条剔除。 */
export function supervisorTrajectoryOf(raw: unknown): SupervisorTrajectoryEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: SupervisorTrajectoryEntry[] = []
  for (const item of raw) {
    const entry = trajectoryEntryOf(item)
    if (entry !== null) entries.push(entry)
  }
  return entries.slice(0, SUPERVISOR_TRAJECTORY_LIMIT)
}

/**
 * 把一个不可信的 `guard.supervisor` 回答读成摘要。
 *
 * 老四件（runId/tasks/done/total）仍然决定“这是不是一张卡”；新字段一律重新证明：
 * 非法的 `guardTier`（`L1`/`L2`/数字）与未知分类都不会出现在结果里，宁可让界面显示
 * “未分级/未分类”，也不能把宿主的错误配置伪装成有效档位。
 */
export function supervisorSummaryOf(raw: unknown): SupervisorStatusSummary | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  if (typeof bag.runId !== 'string' || bag.runId === '' || !Array.isArray(bag.tasks)
    || typeof bag.done !== 'number' || typeof bag.total !== 'number') {
    return null
  }
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bag)) {
    if (SUPERVISOR_ADDED_KEYS.includes(key)) continue
    rest[key] = value
  }
  const guardTier = isGuardTier(bag.guardTier) ? bag.guardTier : undefined
  const blockCategory = typeof bag.blockCategory === 'string'
    && (SUPERVISOR_BLOCK_CATEGORIES as readonly string[]).includes(bag.blockCategory)
    ? bag.blockCategory as SupervisorBlockCategory
    : undefined
  const suggestedAction = boundedString(bag.suggestedAction)
  const suggestedActionId = boundedString(bag.suggestedActionId)
  const trajectory = supervisorTrajectoryOf(bag.trajectory)
  return {
    ...rest,
    ...(guardTier === undefined ? {} : { guardTier }),
    ...(blockCategory === undefined ? {} : { blockCategory }),
    ...(suggestedAction === undefined ? {} : { suggestedAction }),
    ...(suggestedActionId === undefined ? {} : { suggestedActionId }),
    ...(trajectory === undefined ? {} : { trajectory }),
  } as SupervisorStatusSummary
}

/** 一次读到的摘要 + 它属于哪个会话（迟到回答的归属标签）。 */
export interface SupervisorSnapshot {
  readonly sessionId: string
  readonly summary: SupervisorStatusSummary | null
}

/**
 * 读一次状态卡，并把回答**绑定**到发起读取的 `sessionId`。
 *
 * 面板的轮询用代次丢弃迟到的回答；这里再补一层归属：一次读永远只属于它问的那个
 * 会话，跨会话的迟到响应在 `supervisorOf()` 处被丢掉，不需要界面再自己比一次 id。
 */
export async function readSupervisorSnapshot(sessionId: string): Promise<RedlineResult<SupervisorSnapshot>> {
  const answer = await call<unknown>({ op: 'guard.supervisor', sessionId })
  if (!answer.ok) return answer
  return { ok: true, value: { sessionId, summary: supervisorSummaryOf(answer.value) } }
}

/**
 * 当前会话要显示的状态卡：快照不属于 `currentSessionId` 时是 `null`。
 *
 * 这是“迟到的回答不污染当前会话”的纯逻辑防线：调用方只要把**读的那一刻**的
 * 会话 id 传进来，旧会话的回答就不可能写进新会话的 store。
 */
export function supervisorOf(
  currentSessionId: string | null | undefined,
  snapshot: SupervisorSnapshot | null,
): SupervisorStatusSummary | null {
  if (snapshot === null) return null
  if (typeof currentSessionId !== 'string' || currentSessionId === '') return null
  return snapshot.sessionId === currentSessionId ? snapshot.summary : null
}

export async function readSupervisor(sessionId: string): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  const answer = await readSupervisorSnapshot(sessionId)
  if (!answer.ok) return answer
  return { ok: true, value: answer.value.summary }
}

/**
 * Clear a blocked run and let it continue (no rollback: attempts and
 * `baseCommit` are kept, only the block flag and the outage streak are reset).
 */
/**
 * 写操作的回执也是同一张状态卡：同样重新证明一遍，不盲转。
 *
 * `null` 仍是“这个会话没有可显示的状态”，与读取路径同一套降级。
 */
async function supervisorReply(body: Record<string, unknown>): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  const answer = await call<unknown>(body)
  if (!answer.ok) return answer
  return { ok: true, value: answer.value === null ? null : supervisorSummaryOf(answer.value) }
}

export async function resumeSupervisor(sessionId: string, runId: string): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  return await supervisorReply({ op: 'guard.continue', sessionId, runId })
}

/** Switch one role's model (optionally clearing a block in the same action). */
export interface SupervisorSwitchInput {
  readonly runId: string
  readonly role: 'executor' | 'evaluator'
  readonly route?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly resume?: boolean
}

export async function switchSupervisor(
  sessionId: string,
  input: SupervisorSwitchInput,
): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  return await supervisorReply({ op: 'guard.switch', sessionId, ...input })
}

export async function rollbackSupervisor(sessionId: string, runId: string): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  return await supervisorReply({ op: 'guard.rollback', sessionId, runId, confirm: 'rollback' })
}

/** Read-only repository facts for the anchor dialog (never writes anything). */
export interface RepoFacts {
  readonly isGit: boolean
  readonly branch?: string
  readonly defaultBranch?: string
  readonly remoteKind?: 'gitlab' | 'github' | 'other'
  readonly remoteHost?: string
}

/**
 * Ask whether this session's workspace is a git repository.
 *
 * The dialog offers an isolated worktree, and a supervised run that commits on
 * the default branch is exactly what that mode exists to prevent — so the card
 * asks first and can pre-select the safe option. The call writes nothing.
 */
export async function readRepo(sessionId: string): Promise<RedlineResult<RepoFacts>> {
  return await call<RepoFacts>({ op: 'guard.repo', sessionId })
}

export async function prepareGuard(sessionId: string, input: GuardPrepareInput): Promise<RedlineResult<GuardPrepared>> {
  return await call<GuardPrepared>({ op: 'guard.prepare', sessionId, ...input })
}

// ── M5 · 发车前 Preflight（U18）────────────────────────────────────────────
//
// 宿主 `guard.preflight` 是**诊断**（docs/21 §4.11）：红灯也是 `ok:true`，判据在
// `checks[].level` 里。客户端这份解析因此必须比普通回答更严：形状不可信就整份丢掉，
// 绝不把一份读不懂的报告当成绿灯（那正是"静默放行"的另一种写法）。

/** 四个灯：gray = 未配置、已跳过，**不是**通过。 */
export const PREFLIGHT_LEVELS = ['green', 'yellow', 'red', 'gray'] as const

export type PreflightLevel = (typeof PREFLIGHT_LEVELS)[number]

/** 一条体检结论。`fix` 是给一键修补用的一句话；能不能真修由界面按 id 决定。 */
export interface PreflightCheck {
  readonly id: string
  readonly level: PreflightLevel
  readonly title: string
  readonly detail: string
  readonly fix?: string
  /** 本次探活的实测往返（ms），只有两个模型检查带。 */
  readonly elapsedMs?: number
}

/** 整份报告：`ok` 恒为 true，判据只看 checks。 */
export interface PreflightReport {
  readonly ok: true
  readonly checks: readonly PreflightCheck[]
  readonly elapsedMs: number
}

/** 判官路由（与宿主 `PreflightRoute` 同形）。 */
export interface PreflightRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 一次只读体检的输入，逐项对应宿主 `guard.preflight` 的参数。 */
export interface GuardPreflightInput {
  readonly cwd?: string
  readonly tasks: readonly { readonly id?: string; readonly scope: readonly string[] }[]
  readonly probes: readonly { readonly id?: string; readonly cmd: string; readonly args: readonly string[] }[]
  readonly evaluator?: PreflightRoute
  readonly evaluatorFallback?: PreflightRoute
  readonly visualEnabled?: boolean
  readonly acceptance: string
}

function levelOf(raw: unknown): PreflightLevel | null {
  return typeof raw === 'string' && (PREFLIGHT_LEVELS as readonly string[]).includes(raw)
    ? raw as PreflightLevel
    : null
}

/** 一条检查：id/title/detail/level 缺一不可；坏一条 = 整份报告不可信。 */
export function preflightCheckOf(raw: unknown): PreflightCheck | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  const level = levelOf(bag.level)
  if (level === null) return null
  if (typeof bag.id !== 'string' || bag.id.trim() === '') return null
  if (typeof bag.title !== 'string' || typeof bag.detail !== 'string') return null
  if (bag.fix !== undefined && typeof bag.fix !== 'string') return null
  if (bag.elapsedMs !== undefined && (typeof bag.elapsedMs !== 'number' || !Number.isFinite(bag.elapsedMs))) return null
  return {
    id: bag.id,
    level,
    title: bag.title,
    detail: bag.detail,
    ...(typeof bag.fix === 'string' && bag.fix.trim() !== '' ? { fix: bag.fix } : {}),
    ...(typeof bag.elapsedMs === 'number' ? { elapsedMs: bag.elapsedMs } : {}),
  }
}

/** 严格解析：任何一条读不懂就没有报告（`null`），调用方据此报可读错误。 */
export function preflightReportOf(raw: unknown): PreflightReport | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  if (bag.ok !== true) return null
  if (typeof bag.elapsedMs !== 'number' || !Number.isFinite(bag.elapsedMs)) return null
  if (!Array.isArray(bag.checks)) return null
  const checks: PreflightCheck[] = []
  for (const item of bag.checks) {
    const check = preflightCheckOf(item)
    if (check === null) return null
    checks.push(check)
  }
  return { ok: true, checks, elapsedMs: bag.elapsedMs }
}

/**
 * `guard.preflight`：发车前一次性只读体检（零副作用）。
 *
 * RPC 失败与"报告读不懂"是两种失败，但都**不能**当绿灯：前者返回宿主的错误码，
 * 后者用 `redline/internal` + 一句人话回来，界面照旧显示并允许重试。
 */
export async function preflight(
  sessionId: string,
  input: GuardPreflightInput,
): Promise<RedlineResult<PreflightReport>> {
  const answer = await call<unknown>({
    op: 'guard.preflight',
    sessionId,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    tasks: input.tasks.map(task => ({
      ...(task.id === undefined ? {} : { id: task.id }),
      scope: [...task.scope],
    })),
    probes: input.probes.map(probe => ({
      ...(probe.id === undefined ? {} : { id: probe.id }),
      cmd: probe.cmd,
      args: [...probe.args],
    })),
    ...(input.evaluator === undefined ? {} : { evaluator: input.evaluator }),
    ...(input.evaluatorFallback === undefined ? {} : { evaluatorFallback: input.evaluatorFallback }),
    // 宿主读的是 `visual.enabled`：把布尔包装成它的形状，别让一个裸字段悄悄失效。
    ...(input.visualEnabled === undefined ? {} : { visual: { enabled: input.visualEnabled } }),
    acceptance: input.acceptance,
  })
  if (!answer.ok) return answer
  const report = preflightReportOf(answer.value)
  if (report === null) {
    return { ok: false, code: REDLINE_ERROR.internal, message: 'guard.preflight returned an unreadable report' }
  }
  return { ok: true, value: report }
}

/** Create the anchored conversation after the human confirmation. */
export async function startAnchor(
  sessionId: string,
  operationId: string,
  input: AnchorInput,
  snapshotFingerprint: string,
  requestFingerprint: string,
  config?: { provider: string; model: string; reasoningEffort?: string },
): Promise<RedlineResult<AnchorStarted>> {
  return await call<AnchorStarted>({
    op: 'anchor.start', sessionId, operationId, ...input, snapshotFingerprint, requestFingerprint,
    ...(config === undefined ? {} : { config }),
  })
}

/**
 * 开子会话之前问事实（只读，绝不写任何东西）。
 *
 * `guardTier` 是 U18 新增的**可选**第 5 个参数：缺省 = 旧调用形状（不写档位，
 * 宿主按历史行为处理）；显式传值才会进入确认指纹，所以界面选中 L1/L2 后
 * 「预览 → 确认」之间换档必须重新预览，而不是拿旧指纹蒙混过关。
 */
export async function planChild(
  sessionId: string,
  humanTask: string,
  anchor = '',
  anchorMode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
): Promise<RedlineResult<ChildPlan>> {
  const trimmed = anchor.trim()
  const runId = guardRunId === undefined ? '' : guardRunId.trim()
  return await call<ChildPlan>({
    op: 'carrier.plan', sessionId, humanTask,
    ...(trimmed === '' ? {} : { anchor }),
    ...(anchorMode === 'runtime' ? { anchorMode } : {}),
    ...(guardTier === undefined ? {} : { guardTier }),
    // L2 的「准备台账」和档位是一件事：宿主会拒一份没有 run 的 supervised 预览。
    ...(runId === '' ? {} : { guardRunId: runId }),
  })
}

export interface CarrierModelOption {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly defaultEffort?: string
}

export async function readCarrierModels(): Promise<RedlineResult<{ models: readonly CarrierModelOption[] }>> {
  return await call<{ models: readonly CarrierModelOption[] }>({ op: 'carrier.models' })
}

/** 开子会话成功后的回执。 */
export interface ChildStarted {
  /**
   * 走的是哪条路：`'official-member'`（官方团队成员）/ `'bare-child'`（裸子会话）。
   * 界面必须如实标出来 —— 两者的可管理性完全不同（官方那份能在官方团队视图里看到）。
   */
  via?: string
  label: string
  prompt: string
  carriedSeqs: readonly number[]
  /** 平台给的子会话回执（`childId` / `messageId`）。 */
  started: unknown
}

/**
 * **开子会话** —— 全插件唯一的写入点。
 *
 * 只在人**明确点了确认**之后调用；`humanTask` 是人写的第一句话（空着会被宿主拒绝）。
 * 拒绝一律以稳定的 code + 一句人话回来（transport 从不抛），界面照它显示就行。
 */
export async function startChild(
  sessionId: string,
  humanTask: string,
  confirmationToken: string,
  finalText?: string,
  config?: { provider: string; model: string; reasoningEffort?: string },
  anchor = '',
  anchorMode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
): Promise<RedlineResult<ChildStarted>> {
  const trimmed = anchor.trim()
  const runId = guardRunId === undefined ? '' : guardRunId.trim()
  return await call<ChildStarted>({
    op: 'carrier.start', sessionId, humanTask, confirmationToken, finalText, config,
    ...(trimmed === '' ? {} : { anchor }),
    ...(anchorMode === 'runtime' ? { anchorMode } : {}),
    // 同 `planChild`：缺省即旧形状；显式档位/台账进确认指纹。
    ...(guardTier === undefined ? {} : { guardTier }),
    ...(runId === '' ? {} : { guardRunId: runId }),
  })
}

export interface CarrierListRow {
  readonly id: string
  readonly label: string
  readonly mode: 'continuable'
  readonly createdAt: number
  readonly via: 'ordinary-session'
}

export async function readCarriers(sessionId: string): Promise<RedlineResult<{ rows: readonly CarrierListRow[] }>> {
  return await call<{ rows: readonly CarrierListRow[] }>({ op: 'carrier.list', sessionId })
}

// ── 上下文体检（`docs/19` §6.3）：三个 op 走**同一条**现有 channel ────────────
//
// 为什么放在这里而不是新开一个传输模块：路由只有一条（`REDLINE_CHANNEL_ROUTE`），
// `call()` 的信封归一化（HTTP/非 JSON/拒绝码）也只该有一份。新模块只会让"手写第二条
// 路径"重新变成可能（`docs/05` A12）。
//
// ⚠️ 共享层的类型与解析器**只作为类型/纯函数**引入（`src/shared/**` 本来就允许）：
// 回答的形状一律 `parseDiagnostic*` 重新证明，绝不 `as DiagnosticReadValue` 硬转。

/** `diagnostic.decide` 的请求。字段名与宿主 `host-capture` 冻结的一致。 */
export interface DiagnosticDecideRequest {
  /** 人所审的那份报告的 revision（宿主据此拒绝"沿用旧报告"）。 */
  readonly reportRevision: string
  /** 读到的决定文件 CAS revision；不匹配即 conflict（客户端要重读，不许盲目重发）。 */
  readonly expectedDecisionRevision: number
  readonly action: DiagnosticDecideAction
  /** 目标 finding 的稳定 ID（`dismiss` 只给这个）。 */
  readonly findingId: string
  /** 完整来源身份对象（trim/keep 必给；clear 撤销一条给）。 */
  readonly sourceKey?: DiagnosticSourceKey
}

/** `diagnostic.read`：只读报告 + 决定状态，客户端用共享解析器重新证明。 */
export async function readDiagnostics(sessionId: string): Promise<RedlineResult<DiagnosticReadValue>> {
  const answer = await call<unknown>({ op: 'diagnostic.read', sessionId })
  if (!answer.ok) return answer
  // 形状不可信 ⟹ 重新证明。串会话（报告里的 sessionId 与请求的不一致）也在这里被拒。
  const parsed = parseDiagnosticReadValue(answer.value, sessionId)
  if (!parsed.ok) return { ok: false, code: REDLINE_ERROR.diagnosticCorrupt, message: `${parsed.code}: ${parsed.message}` }
  return { ok: true, value: parsed.value }
}

/** `diagnostic.decide`：用户明确操作后的插件本地写。 */
export async function decideDiagnostic(
  sessionId: string,
  request: DiagnosticDecideRequest,
): Promise<RedlineResult<DiagnosticMutationValue>> {
  const answer = await call<unknown>({
    op: 'diagnostic.decide',
    sessionId,
    reportRevision: request.reportRevision,
    expectedDecisionRevision: request.expectedDecisionRevision,
    action: request.action,
    findingId: request.findingId,
    // `dismiss` 没有来源身份（它隐藏的是一条 finding），所以键干脆不出现。
    ...(request.sourceKey === undefined ? {} : { sourceKey: request.sourceKey }),
  })
  if (!answer.ok) return answer
  const parsed = parseDiagnosticMutationValue(answer.value)
  if (!parsed.ok) return { ok: false, code: REDLINE_ERROR.diagnosticCorrupt, message: `${parsed.code}: ${parsed.message}` }
  return { ok: true, value: parsed.value }
}

/** `diagnostic.clear`：用户明确清除该会话的**所有**体检决定（不动普通草稿）。 */
export async function clearDiagnostics(
  sessionId: string,
  expectedDecisionRevision: number,
): Promise<RedlineResult<DiagnosticMutationValue>> {
  const answer = await call<unknown>({ op: 'diagnostic.clear', sessionId, expectedDecisionRevision })
  if (!answer.ok) return answer
  const parsed = parseDiagnosticMutationValue(answer.value)
  if (!parsed.ok) return { ok: false, code: REDLINE_ERROR.diagnosticCorrupt, message: `${parsed.code}: ${parsed.message}` }
  return { ok: true, value: parsed.value }
}

/** `child.origins` 的回答：`records: null` = 我们那本台账**读不出来**（界面必须说"来源未知"）。 */
export interface OriginAnswer {
  readonly records: readonly OriginRecord[] | null
  readonly error?: string
}

/**
 * M5-12 的来源台账：问宿主"这些子会话里，哪些**是在这个面板里**开的"。
 * 只读；`records: null` 表示**读不出来**（与"空台账"是两件事，界面话术不同）。
 */
export async function readOrigins(sessionId: string): Promise<RedlineResult<OriginAnswer>> {
  return await call<OriginAnswer>({ op: 'child.origins', sessionId })
}

/**
 * M5-13 的分母：问宿主"这台机器允许几个团队成员"。
 * 只读；形状不可信 ⟹ 调用方要用 `capacityOf()` re-prove 一遍再进渲染。
 */
export async function readCapacity(): Promise<RedlineResult<ChildCapacity>> {
  return await call<ChildCapacity>({ op: 'child.capacity' })
}

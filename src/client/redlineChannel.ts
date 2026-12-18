/**
 * The surviving client transport to OUR route (`REDLINE_CHANNEL_ROUTE`) — the only way the
 * browser half talks to the host. Consumed by the Supervisor Dock, the handoff Action Card,
 * the worktree merge area and the Context Diagnostics card.
 *
 * Two contracts this file exists to keep:
 *
 * 1. **One path, shared with the host.** The URL is `REDLINE_CHANNEL_ROUTE` from
 *    `src/shared/redline-route.ts`, never a literal. A hand-written path on either
 *    side is how "前缀/形状不成对" turns into a silent 404 (`docs/01` F1,
 *    `docs/05` A12).
 *
 * 2. **Failures are values, never exceptions.** Every outcome is either
 *    `{ok:true, value}` or `{ok:false, code, message}` with a STABLE code, because
 *    readers must show the reason while keeping the user's input.
 *
 * Reads the FULL text: `node.read` answers the durable event's complete body, not
 * the list preview — the diagnostics card's full-text view relies on this.
 */


import { REDLINE_ERROR } from '../shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE, type RedlineEnvelope } from '../shared/redline-route'
import type {
  SupervisorBlockingReview,
  SupervisorCompletionSession,
  SupervisorCompletionSummary,
  SupervisorReviewFinding,
  SupervisorSummary,
} from '../shared/redline-supervisor'
import { comparablePlanOfWire, type HandoffComparablePlan, type SupervisedHandoffTaskKind } from '../shared/redline-action-card'
// 兼容旧导入路径：真正的严格解析只在 shared/redline-action-card.ts 一份。
export { comparablePlanOfWire }
import { isGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import { examReportOf, type ExamReport } from '../shared/redline-exam'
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
  /** The durable event type (`docs/03` R3.2). */
  readonly type: string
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

const DEFAULT_RPC_TIMEOUT_MS = 60_000

/** POST one op and normalize every possible outcome into a {@link RedlineResult}. */
async function call<T>(body: Record<string, unknown>, timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<RedlineResult<T>> {
  let response: Response
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timer = controller !== undefined && timeoutMs > 0
    ? setTimeout(() => { controller.abort() }, timeoutMs)
    : undefined
  try {
    response = await fetch(REDLINE_CHANNEL_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The route is `no-store` on the host side too; a cached refusal would be a
      // lie the user cannot get rid of by saving again.
      cache: 'no-store',
      body: JSON.stringify(body),
      ...(controller === undefined ? {} : { signal: controller.signal }),
    })
  } catch (error) {
    return { ok: false, code: REDLINE_ERROR.transport, message: error instanceof Error ? error.message : String(error) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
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

/** One row's COMPLETE content — the diagnostics full-text read's only source. */
export async function readRow(sessionId: string, seq: number): Promise<RedlineResult<RedlineRow>> {
  return await call<RedlineRow>({ op: 'node.read', sessionId, seq })
}

/**
 * 状态卡新增的协议字段（U17）：护栏档位、结构化中断分类、一键建议动作。
 *
 * 词表以宿主 `status.ts` 为唯一来源；客户端这份字面量只用于**接受**判断——未知值被
 * 丢掉（界面不替宿主编造分类），缺字段则整块缺席（老宿主照旧渲染）。
 */
const SUPERVISOR_BLOCK_CATEGORIES = [
  'infra-timeout',
  'infra-quota',
  'evidence-gap',
  'drift-detected',
  'scope-violation',
  'human-gate',
] as const

export type SupervisorBlockCategory = (typeof SUPERVISOR_BLOCK_CATEGORIES)[number]

interface SupervisorStatusFields {
  /** 这一轮按哪一档准备；`undefined` = 未分级（旧台账），界面必须如实说“未分级”。 */
  readonly guardTier?: GuardTier
  readonly blockCategory?: SupervisorBlockCategory
  readonly suggestedAction?: string
  /** 稳定动作 id：界面据此绑按钮，不解析文案。 */
  readonly suggestedActionId?: string
  readonly goalBlockKind?: 'milestone' | 'unrunnable' | 'spend-limit'
  /**
   * 台账记过的子代理条数。旧台账没有 `subagents` 字段 = 这个键不存在（缺省 ≠ 0）。
   */
  readonly subagentCount?: number
  /**
   * 有子代理被销毁（进程内 disposed）。宿主今天只报 `true` —— 它只知道「有」，
   * 不知道几条；将来把条数写进同一个键时，正整数同样是事实。其余形状一律丢弃。
   */
  readonly subagentDisposed?: true | number
  /** 最近一次阻断性审阅报告的绝对路径；缺省 = 老宿主不提供可点击打开能力。 */
  readonly reviewReportPath?: string
  /**
   * 任务完成汇总（总耗时 + 主任务/子任务 Token 明细）。
   * 旧宿主/旧摘要没有这个键；只有完成时宿主才计算。
   */
  readonly completionSummary?: SupervisorCompletionSummary
}

export type SupervisorStatusSummary = SupervisorSummary & SupervisorStatusFields

const SUPERVISOR_ADDED_KEYS: readonly string[] = [
  'guardTier',
  'blockCategory',
  'suggestedAction',
  'suggestedActionId',
  'goalBlockKind',
  // 花费口径：只接受真正读到的事实（actual 必填，其余逐字段证明）。
  'spend',
  // W10 · DSH 工作树与完工合并（`docs/23` §4.6-2）。它们是**白名单**的一部分，
  // 所以既不会随 `rest` 原样透传，也不会被静默丢掉：下面逐字段重新证明后才回填。
  'worktreeMode',
  'worktreePath',
  'worktreeMissing',
  'merged',
  'mergeTargets',
  // 「合并回原分支」的唯一来源：非空字符串才接受，缺省/非法都不影响卡片其余部分。
  'originBranch',
  // 回合边界：只有 boolean 才是事实（宿主读不到日志时字段缺省，不许补成 false）。
  'turnOpen',
  // 视觉取证触发次数：仅非负整数才是事实（老宿主缺省时保留原有兼容文案）。
  'visualWitnessCount',
  // 子代理台账（销毁溯源）：旧台账没有这些键，摘要键集不得增长。
  'subagentCount',
  'subagentDisposed',
  'reviewReportPath',
  // 审阅停机的结构化发现：只在确实停在里程碑/最终审阅闸门时出现。
  'blockingReview',
  // 审阅闸门的机器可读结论：必须逐字段重新证明，畸形形状整块丢弃，
  // 绝不随 rest 原样进入客户端（否则只有 retryable:true 的畸形值可能把
  // fail 闸门当成普通继续）。
  'reviewGate',
  // 任务完成汇总：只接受逐字段重新证明过的结构；非法整块丢弃。
  'completionSummary',
]

/**
 * One `merged` record, or `undefined` when ANY field is unreadable.
 *
 * Deliberately all-or-nothing: a partial record would render "已合并到 dev
 * (sha?)" with a missing SHA, and the merge SHA is the one thing the user uses to
 * check the work actually landed.
 */
function mergedRecordOf(raw: unknown): SupervisorSummary['merged'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const from = nonEmptyString(bag.from)
  const fromSha = nonEmptyString(bag.fromSha)
  const to = nonEmptyString(bag.to)
  const toSha = nonEmptyString(bag.toSha)
  const mergeSha = nonEmptyString(bag.mergeSha)
  const at = bag.at
  if (from === undefined || fromSha === undefined || to === undefined
    || toSha === undefined || mergeSha === undefined) return undefined
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  const targetWorktreePath = nonEmptyString(bag.targetWorktreePath)
  return {
    from, fromSha, to, toSha, mergeSha, at,
    ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
    ...(bag.libRebuildRequired === true ? { libRebuildRequired: true } : {}),
  }
}

/**
 * 花费口径的线形状：`actual` 必须是有限的非负数；其余字段逐项证明。
 * 缺 `actual` 整块丢掉（“没读到”不能渲染成一个 0）。
 */
function spendSummaryOf(raw: unknown): SupervisorSummary['spend'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const actual = typeof bag.actual === 'number' && Number.isFinite(bag.actual) && bag.actual >= 0
    ? bag.actual
    : undefined
  if (actual === undefined) return undefined
  const estimate = typeof bag.estimate === 'number' && Number.isFinite(bag.estimate) && bag.estimate >= 0
    ? bag.estimate
    : undefined
  const limit = typeof bag.limit === 'number' && Number.isFinite(bag.limit) && bag.limit >= 0
    ? bag.limit
    : undefined
  const alert = boundedString(bag.alert)
  const stopReason = boundedString(bag.stopReason)
  return {
    actual,
    ...(estimate === undefined ? {} : { estimate }),
    ...(limit === undefined ? {} : { limit }),
    ...(alert === undefined ? {} : { alert }),
    ...(stopReason === undefined ? {} : { stopReason }),
  }
}

/** 摘要里一行短文案的上限（建议动作的原样透传）。 */
const SUMMARY_TEXT_LIMIT = 200

function boundedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const flat = value.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= SUMMARY_TEXT_LIMIT ? flat : flat.slice(0, SUMMARY_TEXT_LIMIT) + '…'
}

/** 把审阅停机的结构化发现重新证明一遍；任何关键字段不成立就整块丢掉。 */
function blockingReviewOf(raw: unknown): SupervisorBlockingReview | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const kind = bag.kind === 'final' ? 'final' : bag.kind === 'milestone' ? 'milestone' : undefined
  const round = typeof bag.round === 'number' && Number.isInteger(bag.round) && bag.round > 0 ? bag.round : undefined
  if (kind === undefined || round === undefined || bag.verdict !== 'fail') return undefined
  const batchTaskIds: string[] = []
  if (Array.isArray(bag.batchTaskIds)) {
    for (const item of bag.batchTaskIds) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (id === '' || id.length > 40 || batchTaskIds.includes(id)) continue
      batchTaskIds.push(id)
      if (batchTaskIds.length >= 64) break
    }
  }
  const findings: SupervisorReviewFinding[] = []
  if (Array.isArray(bag.findings)) {
    for (const item of bag.findings) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const findingKind = row.kind === 'functional' || row.kind === 'process' ? row.kind : undefined
      const detail = typeof row.detail === 'string' ? row.detail.trim() : ''
      if (findingKind === undefined || detail === '') continue
      findings.push({ kind: findingKind, detail: detail.length <= 400 ? detail : detail.slice(0, 400) + '…' })
      if (findings.length >= 12) break
    }
  }
  const reportPath = nonEmptyString(bag.reportPath)
  return {
    kind, round, verdict: 'fail', batchTaskIds, findings,
    ...(reportPath === undefined ? {} : { reportPath }),
  }
}

/**
 * 审阅闸门结论的严格线形状：`outcome` 只认 `'fail' | 'insufficient'`，
 * `round` 必须是正整数，`final` / `retryable` 必须是布尔；任一字段缺失或
 * 类型不对整块丢弃（返回 undefined），客户端据此退回旧的安全语义。
 */
function reviewGateOf(raw: unknown): SupervisorSummary['reviewGate'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const outcome = bag.outcome === 'fail' || bag.outcome === 'insufficient' ? bag.outcome : undefined
  const round = typeof bag.round === 'number' && Number.isInteger(bag.round) && bag.round > 0
    ? bag.round
    : undefined
  const final = typeof bag.final === 'boolean' ? bag.final : undefined
  const retryable = typeof bag.retryable === 'boolean' ? bag.retryable : undefined
  if (outcome === undefined || round === undefined || final === undefined || retryable === undefined) {
    return undefined
  }
  // retryable 的语义只有一个：outcome 是「未证明」的 insufficient。不一致的
  // 组合（例如 outcome:'fail' + retryable:true）同样整块丢弃，绝不把 fail 闸门
  // 当普通继续。
  if (retryable !== (outcome === 'insufficient')) return undefined
  return { outcome, round, final, retryable }
}

const COMPLETION_TEXT_LIMITS = {
  sessionId: 120,
  name: 120,
  purpose: 240,
  model: 120,
} as const
const COMPLETION_MAX_SESSIONS = 256
const COMPLETION_MAX_MISSING = 256

/** 严格读取可选字符串：缺省 undefined；存在但非字符串 = 整块非法。 */
function completionTextOf(
  bag: Record<string, unknown>,
  key: string,
  limit: number,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  const raw = bag[key]
  if (raw === undefined) return { ok: true }
  if (typeof raw !== 'string') return { ok: false }
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat === '') return { ok: true }
  return { ok: true, value: flat.length <= limit ? flat : flat.slice(0, limit - 1) + '…' }
}

/** 严格读取可选非负有限数：缺省 undefined；存在但非法 = 整块非法。 */
function completionNumberOf(
  bag: Record<string, unknown>,
  key: string,
  required: boolean,
): { readonly ok: true; readonly value?: number } | { readonly ok: false } {
  const raw = bag[key]
  if (raw === undefined) return required ? { ok: false } : { ok: true }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return { ok: false }
  return { ok: true, value: raw }
}

/** 重新证明一行任务/子任务用量；任何一处不成立都让整块汇总缺席。 */
function completionSessionOf(raw: unknown): SupervisorCompletionSession | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  if (bag.role !== 'main' && bag.role !== 'subagent') return undefined
  if (typeof bag.tokensAvailable !== 'boolean') return undefined
  const tokensAvailable = bag.tokensAvailable
  const sessionId = completionTextOf(bag, 'sessionId', COMPLETION_TEXT_LIMITS.sessionId)
  const name = completionTextOf(bag, 'name', COMPLETION_TEXT_LIMITS.name)
  const purpose = completionTextOf(bag, 'purpose', COMPLETION_TEXT_LIMITS.purpose)
  const model = completionTextOf(bag, 'model', COMPLETION_TEXT_LIMITS.model)
  const elapsedMs = completionNumberOf(bag, 'elapsedMs', false)
  const inputTokens = completionNumberOf(bag, 'inputTokens', tokensAvailable)
  const outputTokens = completionNumberOf(bag, 'outputTokens', tokensAvailable)
  const cacheReadTokens = completionNumberOf(bag, 'cacheReadTokens', tokensAvailable)
  const cacheWriteTokens = completionNumberOf(bag, 'cacheWriteTokens', tokensAvailable)
  const totalTokens = completionNumberOf(bag, 'totalTokens', tokensAvailable)
  if (!sessionId.ok || !name.ok || !purpose.ok || !model.ok
    || !elapsedMs.ok || !inputTokens.ok || !outputTokens.ok
    || !cacheReadTokens.ok || !cacheWriteTokens.ok || !totalTokens.ok) return undefined
  return {
    role: bag.role,
    tokensAvailable,
    ...(sessionId.value === undefined ? {} : { sessionId: sessionId.value }),
    ...(name.value === undefined ? {} : { name: name.value }),
    ...(purpose.value === undefined ? {} : { purpose: purpose.value }),
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(elapsedMs.value === undefined ? {} : { elapsedMs: elapsedMs.value }),
    ...(inputTokens.value === undefined ? {} : { inputTokens: inputTokens.value }),
    ...(outputTokens.value === undefined ? {} : { outputTokens: outputTokens.value }),
    ...(cacheReadTokens.value === undefined ? {} : { cacheReadTokens: cacheReadTokens.value }),
    ...(cacheWriteTokens.value === undefined ? {} : { cacheWriteTokens: cacheWriteTokens.value }),
    ...(totalTokens.value === undefined ? {} : { totalTokens: totalTokens.value }),
  }
}

/**
 * 任务完成汇总的线形状：严格逐字段证明；任何非法值都整块丢弃，绝不半渲染。
 *
 * 只有旧宿主/旧摘要没有这个键（undefined = 不画）；非法/负数/坏 role/缺字段
 * 同样不画，卡片保持既有完成摘要的样子。
 */
function completionSummaryOf(raw: unknown): SupervisorCompletionSummary | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  if (typeof bag.complete !== 'boolean') return undefined
  if (!Array.isArray(bag.sessions) || bag.sessions.length === 0 || bag.sessions.length > COMPLETION_MAX_SESSIONS) {
    return undefined
  }
  const elapsedMs = completionNumberOf(bag, 'elapsedMs', true)
  const createdAt = completionNumberOf(bag, 'createdAt', true)
  const completedAt = completionNumberOf(bag, 'completedAt', true)
  const inputTokens = completionNumberOf(bag, 'inputTokens', false)
  const outputTokens = completionNumberOf(bag, 'outputTokens', false)
  const cacheReadTokens = completionNumberOf(bag, 'cacheReadTokens', false)
  const cacheWriteTokens = completionNumberOf(bag, 'cacheWriteTokens', false)
  const totalTokens = completionNumberOf(bag, 'totalTokens', false)
  if (!elapsedMs.ok || elapsedMs.value === undefined
    || !createdAt.ok || createdAt.value === undefined
    || !completedAt.ok || completedAt.value === undefined
    || !inputTokens.ok || !outputTokens.ok || !cacheReadTokens.ok
    || !cacheWriteTokens.ok || !totalTokens.ok) return undefined
  const sessions: SupervisorCompletionSession[] = []
  let hasMain = false
  for (const item of bag.sessions) {
    const session = completionSessionOf(item)
    if (session === undefined) return undefined
    if (session.role === 'main') hasMain = true
    sessions.push(session)
  }
  if (!hasMain) return undefined
  let missingSessions: string[] | undefined
  if (bag.missingSessions !== undefined) {
    if (!Array.isArray(bag.missingSessions) || bag.missingSessions.length > COMPLETION_MAX_MISSING) return undefined
    const ids: string[] = []
    for (const item of bag.missingSessions) {
      if (typeof item !== 'string') return undefined
      const id = item.replace(/\s+/g, ' ').trim()
      if (id === '') continue
      ids.push(id.length <= COMPLETION_TEXT_LIMITS.sessionId ? id : id.slice(0, COMPLETION_TEXT_LIMITS.sessionId - 1) + '…')
    }
    missingSessions = ids
  }
  return {
    elapsedMs: elapsedMs.value,
    createdAt: createdAt.value,
    completedAt: completedAt.value,
    ...(inputTokens.value === undefined ? {} : { inputTokens: inputTokens.value }),
    ...(outputTokens.value === undefined ? {} : { outputTokens: outputTokens.value }),
    ...(cacheReadTokens.value === undefined ? {} : { cacheReadTokens: cacheReadTokens.value }),
    ...(cacheWriteTokens.value === undefined ? {} : { cacheWriteTokens: cacheWriteTokens.value }),
    ...(totalTokens.value === undefined ? {} : { totalTokens: totalTokens.value }),
    complete: bag.complete,
    ...(missingSessions === undefined ? {} : { missingSessions }),
    sessions,
  }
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
  const goalBlockKind: 'milestone' | 'unrunnable' | 'spend-limit' | undefined = bag.goalBlockKind === 'milestone'
    ? 'milestone'
    : bag.goalBlockKind === 'unrunnable'
      ? 'unrunnable'
      : bag.goalBlockKind === 'spend-limit' ? 'spend-limit' : undefined
  const spend = spendSummaryOf(bag.spend)
  // W10 · 工作树与合并五件：逐字段重新证明，缺省就是"老宿主没有这个能力"，
  // 界面据此不画选项，而不是拿一个猜出来的值渲染。
  //
  // 唯一例外是 `worktreeMode`：缺 `worktreeMode` 按 `docs/23` §4.2 解释为
  // `plugin`，**不阻止渲染**；这条 run 能不能合并由 `guard.merge.*` 的能力
  // （`mergeTargets` / `merged` 是否可用）决定，而不是由"少一个可选字段"决定。
  const worktreeMode: SupervisorSummary['worktreeMode'] = bag.worktreeMode === 'dsh'
    ? 'dsh'
    : bag.worktreeMode === 'plugin' ? 'plugin' : undefined
  const worktreePath = nonEmptyString(bag.worktreePath)
  const worktreeMissing = typeof bag.worktreeMissing === 'boolean' ? bag.worktreeMissing : undefined
  const merged = mergedRecordOf(bag.merged)
  const mergeTargets = mergeTargetsOf(bag.mergeTargets)
  // The branch this run was STARTED from. Only a non-empty string is the fact:
  // an empty branch is not a branch, and a non-string must not ride into the
  // card's label. Absent (old host / legacy ledger) keeps the historical targets.
  const originBranch = nonEmptyString(bag.originBranch)
  // A turn boundary is a boolean or nothing. `"true"`, `1` and `null` are not
  // turn states: guessing one would re-enable a rollback button the host is
  // about to refuse, or keep it dead after the round finished.
  const turnOpen = typeof bag.turnOpen === 'boolean' ? bag.turnOpen : undefined
  const visualWitnessCount = typeof bag.visualWitnessCount === 'number'
    && Number.isInteger(bag.visualWitnessCount) && bag.visualWitnessCount >= 0
    ? bag.visualWitnessCount
    : undefined
  // 子代理条数与销毁事实：只有「非负整数」与「true / 正整数」是事实。
  // 负数的条数、字符串的 disposed 都是宿主 bug（或旧实现），不算心跳：键直接缺席，
  // 卡片就不会拿一个假数字去说「有 N 个被销毁」。
  const subagentCount = typeof bag.subagentCount === 'number'
    && Number.isInteger(bag.subagentCount) && bag.subagentCount >= 0
    ? bag.subagentCount
    : undefined
  const subagentDisposed: true | number | undefined = bag.subagentDisposed === true
    ? true
    : typeof bag.subagentDisposed === 'number' && Number.isInteger(bag.subagentDisposed) && bag.subagentDisposed > 0
      ? bag.subagentDisposed
      : undefined
  const reviewReportPath = typeof bag.reviewReportPath === 'string' && bag.reviewReportPath.trim() !== ''
    ? bag.reviewReportPath
    : undefined
  const blockingReview = blockingReviewOf(bag.blockingReview)
  const reviewGate = reviewGateOf(bag.reviewGate)
  const completionSummary = completionSummaryOf(bag.completionSummary)
  return {
    ...rest,
    ...(guardTier === undefined ? {} : { guardTier }),
    ...(blockCategory === undefined ? {} : { blockCategory }),
    ...(suggestedAction === undefined ? {} : { suggestedAction }),
    ...(suggestedActionId === undefined ? {} : { suggestedActionId }),
    ...(goalBlockKind === undefined ? {} : { goalBlockKind }),
    ...(spend === undefined ? {} : { spend }),
    ...(worktreeMode === undefined ? {} : { worktreeMode }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(worktreeMissing === undefined ? {} : { worktreeMissing }),
    ...(merged === undefined ? {} : { merged }),
    ...(mergeTargets === undefined ? {} : { mergeTargets }),
    ...(originBranch === undefined ? {} : { originBranch }),
    ...(turnOpen === undefined ? {} : { turnOpen }),
    ...(visualWitnessCount === undefined ? {} : { visualWitnessCount }),
    ...(subagentCount === undefined ? {} : { subagentCount }),
    ...(subagentDisposed === undefined ? {} : { subagentDisposed }),
    ...(reviewReportPath === undefined ? {} : { reviewReportPath }),
    ...(blockingReview === undefined ? {} : { blockingReview }),
    ...(reviewGate === undefined ? {} : { reviewGate }),
    ...(completionSummary === undefined ? {} : { completionSummary }),
  } as SupervisorStatusSummary
}

export async function readSupervisor(sessionId: string): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  const answer = await call<unknown>({ op: 'guard.supervisor', sessionId })
  if (!answer.ok) return answer
  return { ok: true, value: supervisorSummaryOf(answer.value) }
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

export async function resumeSupervisor(
  sessionId: string,
  runId: string,
  options?: { readonly overrideMilestone?: boolean },
): Promise<RedlineResult<SupervisorStatusSummary | null>> {
  return await supervisorReply({
    op: 'guard.continue',
    sessionId,
    runId,
    ...(options?.overrideMilestone === true ? { overrideMilestone: true } : {}),
  })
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

/** The clean command session a handoff created (same run, same worktree). */
export interface SupervisorBreatheResult {
  readonly sessionId: string
  readonly runId: string
  /** True when the run was already bound to this target: nothing was created. */
  readonly reused?: boolean
}

/**
 * Hand the run to a clean command session without touching the ledger.
 *
 * The answer names the NEW session; the caller jumps there. `reused` is the
 * idempotent answer a double click gets: the run was already bound, so no
 * second session (and no second worktree) exists.
 */
export async function breatheSupervisor(
  sessionId: string,
  runId: string,
): Promise<RedlineResult<SupervisorBreatheResult>> {
  const answer = await call<unknown>({ op: 'guard.breathe', sessionId, runId })
  if (!answer.ok) return answer
  const value = answer.value !== null && typeof answer.value === 'object'
    ? answer.value as Record<string, unknown>
    : {}
  const started = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
  if (started === '') {
    return { ok: false, code: REDLINE_ERROR.internal, message: 'guard.breathe returned no session id' }
  }
  return {
    ok: true,
    value: {
      sessionId: started,
      runId: typeof value.runId === 'string' && value.runId !== '' ? value.runId : runId,
      ...(value.reused === true ? { reused: true } : {}),
    },
  }
}

/** One non-empty string, or `undefined` — the shape every optional wire key uses. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * One string list from the wire: not an array at all = the key is absent, and a
 * non-string/empty entry is dropped. The list is display material (file names,
 * branch names) — never a value anything is keyed off.
 */
function textListOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') out.push(item)
  }
  return out
}

/**
 * Merge targets: an invalid ENTRY is dropped, not the whole key (one unreadable
 * target must not hide the other legal ones), and an empty result is absent.
 */
function mergeTargetsOf(raw: unknown): { branch: string; checkedOutAt?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: { branch: string; checkedOutAt?: string }[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const bag = item as Record<string, unknown>
    const branch = nonEmptyString(bag.branch)
    if (branch === undefined) continue
    const checkedOutAt = nonEmptyString(bag.checkedOutAt)
    // `checkedOutAt` present but unreadable is a malformed entry, not "no checkout":
    // treating it as absent would claim the target is not checked out anywhere.
    if (bag.checkedOutAt !== undefined && checkedOutAt === undefined) continue
    out.push({ branch, ...(checkedOutAt === undefined ? {} : { checkedOutAt }) })
  }
  return out.length === 0 ? undefined : out
}

// ── 完工人工合并确认（`docs/23` §4.5）：只读预览 + 需确认令牌的执行 ─────────────
//
// 这两个 op 是本插件里唯一"回答了就被当成许可"的地方，所以客户端这份解析比普通
// 回答更严：`reasonCode` 只认宿主那 9 个字面量，`aheadCount` 必须是有限非负整数。
// 读不懂 ⟹ `redline/internal` + 坏掉的字段名，绝不把一份读不懂的预览当成绿灯
// （那正是"静默放行"的另一种写法，也是 `docs/24` §4 矩阵第 8 行的反面）。

/** The nine `reasonCode` literals the merge engine can answer with. */
const MERGE_REASON_CODES = [
  'ready',
  'already-merged',
  'conflict',
  'source-dirty',
  'target-dirty',
  'invalid-target',
  'not-completed',
  'no-worktree',
  'token-mismatch',
] as const

export type MergeReasonCode = (typeof MERGE_REASON_CODES)[number]

/** One read-only merge preview, exactly as `guard.merge.preview` answers it. */
export interface MergePreviewValue {
  readonly canMerge: boolean
  readonly reasonCode: MergeReasonCode
  /** Host-written readable detail; only shown when the host sent a non-empty one. */
  readonly reason?: string
  readonly runId: string
  readonly sourceBranch: string
  readonly sourceHeadSha: string
  readonly targetBranch: string
  readonly targetHeadSha: string
  /** Commits the target is behind; `0` is legal (`already-merged` / `token-mismatch`). */
  readonly aheadCount: number
  /** Where the target branch is checked out; absent means "not checked out anywhere". */
  readonly targetWorktreePath?: string
  readonly conflictFiles: readonly string[]
  readonly dirtyFiles: readonly string[]
  /** CAS token frozen over `(runId, sourceBranch, sourceHeadSha, targetBranch, targetHeadSha)`. */
  readonly mergeToken: string
  /** Exact manual command the user may copy instead of clicking confirm. */
  readonly commandPreview: string
}

/** One preview bound to the session that asked for it (the late-answer label). */
export interface MergePreviewSnapshot {
  readonly sessionId: string
  readonly preview: MergePreviewValue
}

/** One applied merge, as `guard.merge.apply` answers it. */
export interface MergeApplyValue {
  readonly mergeSha: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly targetWorktreePath?: string
  /** The target project builds `lib/` with tsdown; the UI must ask for a rebuild. */
  readonly libRebuildRequired?: boolean
  readonly preview: MergePreviewValue
}

/** One applied merge bound to the session that asked for it. */
export interface MergeAppliedSnapshot {
  readonly sessionId: string
  readonly applied: MergeApplyValue
}

/**
 * Keys that must ALWAYS be non-empty: they identify the question that was asked,
 * so an empty one cannot be explained by any `reasonCode` — the answer is simply
 * not about a preview we can show.
 */
const MERGE_PREVIEW_IDENTITY_FIELDS = ['runId', 'targetBranch'] as const

/**
 * Keys derived from the two refs. A refused preview legitimately stops BEFORE
 * they exist: `docs/23` §4.5-2 reads the SHAs at step 6, while the first five
 * gates (`not-completed`, `no-worktree`, `invalid-target`, `source-dirty`) and
 * every non-ready gate after them answer with a `reasonCode` and nothing to
 * freeze. `commandPreview` exists only for a READY merge, by construction.
 *
 * So: always a string, and non-empty as soon as the answer claims `canMerge`.
 * The strictness that matters — "a green preview must be complete, or the confirm
 * button would hand the host an empty token" — is kept exactly where it belongs.
 */
const MERGE_PREVIEW_DERIVED_FIELDS = [
  'sourceBranch',
  'sourceHeadSha',
  'targetHeadSha',
  'mergeToken',
  'commandPreview',
] as const

/**
 * Why one preview is unreadable, as the offending FIELD name (`null` = readable).
 *
 * The field name is not decoration: it goes into the client-side message, so a
 * refusal reads "…not readable: reasonCode" instead of a generic "merge preview
 * failed" the user cannot act on.
 */
function mergePreviewProblemOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'the answer'
  const bag = raw as Record<string, unknown>
  if (typeof bag.canMerge !== 'boolean') return 'canMerge'
  const canMerge = bag.canMerge
  // Only the nine literals the engine can answer with. A new/unknown code means
  // this client cannot say what the state is, so it must not render a button.
  if (typeof bag.reasonCode !== 'string'
    || !(MERGE_REASON_CODES as readonly string[]).includes(bag.reasonCode)) return 'reasonCode'
  for (const field of MERGE_PREVIEW_IDENTITY_FIELDS) {
    if (nonEmptyString(bag[field]) === undefined) return field
  }
  for (const field of MERGE_PREVIEW_DERIVED_FIELDS) {
    if (typeof bag[field] !== 'string') return field
    // `canMerge: true` with an empty token/command is a promise we cannot keep.
    if (canMerge && bag[field] === '') return field
  }
  const aheadCount = bag.aheadCount
  if (typeof aheadCount !== 'number' || !Number.isFinite(aheadCount)
    || !Number.isInteger(aheadCount) || aheadCount < 0) return 'aheadCount'
  // An unreadable file list is not "no conflicts": it is a preview we cannot show.
  if (!Array.isArray(bag.conflictFiles)) return 'conflictFiles'
  if (!Array.isArray(bag.dirtyFiles)) return 'dirtyFiles'
  return null
}

/** Strict parse of one preview; `null` = unreadable (never a guess). */
export function mergePreviewOf(raw: unknown): MergePreviewValue | null {
  if (mergePreviewProblemOf(raw) !== null) return null
  const bag = raw as Record<string, unknown>
  const reason = nonEmptyString(bag.reason)
  const targetWorktreePath = nonEmptyString(bag.targetWorktreePath)
  return {
    canMerge: bag.canMerge as boolean,
    reasonCode: bag.reasonCode as MergeReasonCode,
    ...(reason === undefined ? {} : { reason }),
    runId: bag.runId as string,
    sourceBranch: bag.sourceBranch as string,
    sourceHeadSha: bag.sourceHeadSha as string,
    targetBranch: bag.targetBranch as string,
    targetHeadSha: bag.targetHeadSha as string,
    aheadCount: bag.aheadCount as number,
    ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
    conflictFiles: textListOf(bag.conflictFiles),
    dirtyFiles: textListOf(bag.dirtyFiles),
    mergeToken: bag.mergeToken as string,
    commandPreview: bag.commandPreview as string,
  }
}

/** Why one applied merge is unreadable, as the offending field name. */
function appliedMergeProblemOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'the answer'
  const bag = raw as Record<string, unknown>
  if (nonEmptyString(bag.mergeSha) === undefined) return 'mergeSha'
  if (nonEmptyString(bag.sourceBranch) === undefined) return 'sourceBranch'
  if (nonEmptyString(bag.targetBranch) === undefined) return 'targetBranch'
  // The outer SHA alone proves nothing: the frozen preview is what says WHICH
  // merge was applied, so a broken nested preview voids the whole answer.
  return mergePreviewProblemOf(bag.preview) === null ? null : 'preview'
}

/** Strict parse of one applied merge; the nested preview is re-proved too. */
export function appliedMergeOf(raw: unknown): MergeApplyValue | null {
  if (appliedMergeProblemOf(raw) !== null) return null
  const bag = raw as Record<string, unknown>
  const preview = mergePreviewOf(bag.preview)
  if (preview === null) return null
  const targetWorktreePath = nonEmptyString(bag.targetWorktreePath)
  return {
    mergeSha: bag.mergeSha as string,
    sourceBranch: bag.sourceBranch as string,
    targetBranch: bag.targetBranch as string,
    ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
    ...(bag.libRebuildRequired === true ? { libRebuildRequired: true } : {}),
    preview,
  }
}

/**
 * `guard.merge.preview`: read-only. Writes nothing, and never merges.
 *
 * The answer is a **diagnostic**: `canMerge: false` still arrives as `ok: true`
 * with a `reasonCode`, so the dialog can explain the refusal instead of showing
 * a generic failure.
 */
export async function previewMerge(
  sessionId: string,
  input: { readonly runId: string; readonly targetBranch: string },
): Promise<RedlineResult<MergePreviewSnapshot>> {
  const answer = await call<unknown>({
    op: 'guard.merge.preview',
    sessionId,
    runId: input.runId,
    targetBranch: input.targetBranch,
  })
  if (!answer.ok) return answer
  const problem = mergePreviewProblemOf(answer.value)
  const preview = problem === null ? mergePreviewOf(answer.value) : null
  if (preview === null) {
    return {
      ok: false,
      code: REDLINE_ERROR.internal,
      message: `guard.merge.preview answer is not readable: ${problem ?? 'the answer'}`,
    }
  }
  return { ok: true, value: { sessionId, preview } }
}

/**
 * `guard.merge.apply`: the ONLY local merge entry point.
 *
 * `confirm: 'merge'` is written HERE, never taken from the caller: the host
 * refuses a body without it, and exposing the parameter to the UI is how a
 * mis-wired dialog silently merges on open. The write happens only after the
 * human clicked confirm; this function is never called by a timer or a poll.
 */
export async function applyMerge(
  sessionId: string,
  input: { readonly runId: string; readonly targetBranch: string; readonly mergeToken: string },
): Promise<RedlineResult<MergeAppliedSnapshot>> {
  const answer = await call<unknown>({
    op: 'guard.merge.apply',
    sessionId,
    runId: input.runId,
    targetBranch: input.targetBranch,
    mergeToken: input.mergeToken,
    confirm: 'merge',
  })
  if (!answer.ok) return answer
  const problem = appliedMergeProblemOf(answer.value)
  const applied = problem === null ? appliedMergeOf(answer.value) : null
  if (applied === null) {
    return {
      ok: false,
      code: REDLINE_ERROR.internal,
      message: `guard.merge.apply answer is not readable: ${problem ?? 'the answer'}`,
    }
  }
  return { ok: true, value: { sessionId, applied } }
}

/**
 * The preview the current session may show: `null` when the snapshot belongs to
 * another session (a late answer from a previous session must never land in the
 * new one's store). Same shape as {@link mergeAppliedFor}.
 */
export function mergePreviewFor(
  currentSessionId: string | null | undefined,
  snapshot: MergePreviewSnapshot | null,
): MergePreviewValue | null {
  if (snapshot === null) return null
  if (typeof currentSessionId !== 'string' || currentSessionId === '') return null
  return snapshot.sessionId === currentSessionId ? snapshot.preview : null
}

/** The applied merge the current session may show; `null` for another session. */
export function mergeAppliedFor(
  currentSessionId: string | null | undefined,
  snapshot: MergeAppliedSnapshot | null,
): MergeApplyValue | null {
  if (snapshot === null) return null
  if (typeof currentSessionId !== 'string' || currentSessionId === '') return null
  return snapshot.sessionId === currentSessionId ? snapshot.applied : null
}

// ── M5 · 发车前 Preflight（U18）────────────────────────────────────────────
//
// 宿主 `guard.preflight` 是**诊断**（docs/21 §4.11）：红灯也是 `ok:true`，判据在
// `checks[].level` 里。客户端这份解析因此必须比普通回答更严：形状不可信就整份丢掉，
// 绝不把一份读不懂的报告当成绿灯（那正是"静默放行"的另一种写法）。

/** 四个灯：gray = 未配置、已跳过，**不是**通过。 */
const PREFLIGHT_LEVELS = ['green', 'yellow', 'red', 'gray'] as const

export type PreflightLevel = (typeof PREFLIGHT_LEVELS)[number]

/**
 * 一条体检结论。`fix` 是给一键修补用的一句话；能不能真修由界面按 id 决定。
 *
 * `id` 是普通字符串（不枚举）：宿主今天发的是模型探活与探针行，`docs/23` §4.6-1
 * 新增的第七项是 **`'worktree.service'`**（DSH 工作树服务可用性与基础分支是否合法）。
 * 界面按 id 绑那一行的一键修补（W11），不要为它加枚举。
 */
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
  /** 本会话上一张同类卡的可比投影；缺失 = 没有可比对象（`docs/26` §二十一 K10）。 */
  readonly previousPlan?: HandoffComparablePlan
  /**
   * 体检 8 项（additive）。老宿主不返回这个键，旧报告照常解析（缺失 ≠ 通过：
   * `checks` 仍是发车判据；体检是新增的一层归并）。
   */
  readonly exam?: ExamReport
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
  readonly tasks: readonly {
    readonly id?: string
    readonly scope: readonly string[]
    readonly dependsOn?: readonly string[]
    /**
     * 显式「引入既有产物」声明（`docs/26` R1）。
     *
     * 必须转发：卡片挂载时用 `handoffPreflightTasksOf(details.tasks)` 自动预检，
     * 少传这一个字段，探针指向「上一轮引入」的脚本就会被判成不存在（卡片一上来
     * 就是红灯），写域提示也会说「由 T1 新建」而不是「发车后由 T1 引入」——
     * 完全不同的运行期事实（`docs/26` F14/R4/R5）。
     */
    readonly carryIn?: readonly { readonly from: string; readonly path: string }[]
    /**
     * 该任务的验收原文：验收写域一致性（R3）就在这份文本上判。
     * 少传它等于让那条规则在卡片预检里永远沉默。
     */
    readonly acceptance?: string
    /**
     * 任务类型（`behavior`/`refactor`/`docs`/`experiment`）。
     *
     * 必须转发：宿主 `tasks.plan` 要判「声明 refactor/experiment 的任务有没有探针」，
     * 少传这个字段，同一条规则在自检 CLI 会报、在卡片预检却沉默（`docs/26` R4）。
     * 无值时不出这个键，老调用方的载荷逐字节不变。
     */
    readonly kind?: SupervisedHandoffTaskKind
  }[]
  readonly probes: readonly { readonly id?: string; readonly cmd: string; readonly args: readonly string[] }[]
  readonly evaluator?: PreflightRoute
  readonly evaluatorFallback?: PreflightRoute
  readonly visualEnabled?: boolean
  readonly acceptance: string
  /** 卡片目标原文：体检第 1 项要判「外人能听懂、有完成的样子」。 */
  readonly goal?: string
  /** 预估花费：体检第 7 项缺失即红；不设上限，也不影响发车预算。 */
  readonly costEstimate?: string
  /** 显式真跑探针（体检第 6 项）；缺省保持零副作用。 */
  readonly dryRun?: boolean
  /** 卡上自带的判据指纹（体检第 8 项）。 */
  readonly expectedExamFingerprint?: string
  /**
   * 对话框的权限勾选，原样转发，好让 `guard.preflight` 报出
   * `permission.ledger` 那一行。没勾时省略：「缺省」绝不能被读成「已批准」。
   */
  readonly permissionPreset?: 'danger-full-access'
  /**
   * 当前这张卡的 id（`docs/26` §二十一）。
   *
   * 只在卡片自己预检时给：宿主据此找到本会话里排在它之前的那一张同类卡，把可比投影
   * 一起发回来。缺省即"我只想体检"，回答与历史逐字相同。
   */
  readonly cardId?: string
  /** Ask the host to check the DSH worktree service (the `worktree.service` row). */
  readonly worktree?: boolean
  /** Base branch the dialog selected: an unknown or unborn ref must turn that row yellow. */
  readonly worktreeFrom?: string
  /** Prepared run id, so the row can also flag an already existing `guard/<runId>`. */
  readonly runId?: string
  /**
   * The tier this dialog is about to start (`U18`): an L1 rule session has no
   * ledger of its own, so "no native worktree service" is a RED light there while
   * an L2 run keeps the usable `.guard/worktrees` fallback. Absent keeps the
   * historical (yellow) answer.
   */
  readonly guardTier?: 'none' | 'side-eval' | 'supervised'
}

function levelOf(raw: unknown): PreflightLevel | null {
  return typeof raw === 'string' && (PREFLIGHT_LEVELS as readonly string[]).includes(raw)
    ? raw as PreflightLevel
    : null
}

/** 一条检查：id/title/detail/level 缺一不可；坏一条 = 整份报告不可信。 */
function preflightCheckOf(raw: unknown): PreflightCheck | null {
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
  // 可比投影读不懂就**丢掉这一条**，绝不让整份报告失效：那会把一次只读体检变成
  // "预检失败"，而对比只是卡面上的一句话（`docs/26` §二十一 K10）。
  const previousPlan = comparablePlanOfWire(bag.previousPlan)
  // 体检报告存在却读不懂 = 整份报告不可读（fail-closed）；只有旧宿主完全不返回 exam
  // 键时才按缺失兼容，绝不让「读不懂的 exam」悄悄变成「没有体检」而放行。
  let exam: ExamReport | undefined
  if (bag.exam !== undefined) {
    const parsedExam = examReportOf(bag.exam)
    if (parsedExam === null) return null
    exam = parsedExam
  }
  return {
    ok: true,
    checks,
    elapsedMs: bag.elapsedMs,
    ...(previousPlan === undefined ? {} : { previousPlan }),
    ...(exam === undefined ? {} : { exam }),
  }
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
  // 空的基础分支 = 没选，不是"选了当前目录"：键干脆不出现。
  const worktreeFrom = typeof input.worktreeFrom === 'string' ? input.worktreeFrom.trim() : ''
  const answer = await call<unknown>({
    op: 'guard.preflight',
    sessionId,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    tasks: input.tasks.map(task => ({
      ...(task.id === undefined ? {} : { id: task.id }),
      scope: [...task.scope],
      ...(task.dependsOn === undefined || task.dependsOn.length === 0 ? {} : { dependsOn: [...task.dependsOn] }),
      // 三个可选字段只在**有值**时透传：无值时键根本不出现，老调用方的载荷逐字节
      // 不变（新增字段不许改变任何历史请求的形状）。
      ...(task.carryIn === undefined
        ? {}
        : { carryIn: task.carryIn.map(entry => ({ from: entry.from, path: entry.path })) }),
      ...(task.acceptance === undefined ? {} : { acceptance: task.acceptance }),
      // kind 与 carryIn/acceptance 同一条规则：有值才出现，无值时老载荷形状不变。
      ...(task.kind === undefined ? {} : { kind: task.kind }),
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
    // 第 7 项 `worktree.service`（`docs/23` §4.6-1）：缺省即"这次没问"，老宿主照旧六项。
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    ...(worktreeFrom === '' ? {} : { worktreeFrom }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.guardTier === undefined ? {} : { guardTier: input.guardTier }),
    // 权限档位也是体检输入：工作区外台账 + 未开全权限 = 主会话写笔记会被审批卡住。
    ...(input.permissionPreset === undefined ? {} : { permissionPreset: input.permissionPreset }),
    ...(input.cardId === undefined || input.cardId === '' ? {} : { cardId: input.cardId }),
    // 体检的新输入：只在有值时出现，老调用方的请求形状逐字节不变。
    ...(input.goal === undefined || input.goal.trim() === '' ? {} : { goal: input.goal }),
    ...(input.costEstimate === undefined || input.costEstimate.trim() === '' ? {} : { costEstimate: input.costEstimate }),
    ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
    ...(input.expectedExamFingerprint === undefined || input.expectedExamFingerprint.trim() === ''
      ? {}
      : { expectedExamFingerprint: input.expectedExamFingerprint }),
    acceptance: input.acceptance,
  })
  if (!answer.ok) return answer
  const report = preflightReportOf(answer.value)
  if (report === null) {
    return { ok: false, code: REDLINE_ERROR.internal, message: 'guard.preflight returned an unreadable report' }
  }
  return { ok: true, value: report }
}

/** 发起会话此刻的模型（`docs/26` §二十）：`carrier.models` 在带 `sessionId` 时回答它。 */
export interface HandoffSessionModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface CarrierModelOption {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly defaultEffort?: string
}

/**
 * Strict sanitizer of the `carrier.models` catalogue.
 *
 * PURE parser so the Action Card body and its tests read the host catalogue
 * through ONE function: an entry missing a provider/model/name (or with a
 * non-array `efforts`) is dropped, never guessed.
 */
export function carrierModelsOf(raw: unknown): CarrierModelOption[] {
  if (!Array.isArray(raw)) return []
  const models: CarrierModelOption[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const model = item as Record<string, unknown>
    if (typeof model.provider !== 'string' || model.provider === '' || typeof model.providerName !== 'string'
      || typeof model.model !== 'string' || model.model === '' || typeof model.modelName !== 'string'
      || !Array.isArray(model.efforts)) continue
    const efforts: { id: string; name: string }[] = []
    for (const rawEffort of model.efforts) {
      if (rawEffort === null || typeof rawEffort !== 'object' || Array.isArray(rawEffort)) continue
      const effort = rawEffort as Record<string, unknown>
      if (typeof effort.id === 'string' && effort.id !== '' && typeof effort.name === 'string') {
        efforts.push({ id: effort.id, name: effort.name })
      }
    }
    models.push({
      provider: model.provider,
      providerName: model.providerName,
      model: model.model,
      modelName: model.modelName,
      efforts,
      ...(typeof model.defaultEffort === 'string' ? { defaultEffort: model.defaultEffort } : {}),
    })
  }
  return models
}

/**
 * 发起会话此刻用的模型，宿主回答里的那一份（`docs/26` §二十 E5）。
 *
 * 严格的读法，与 {@link carrierModelsOf} 同一立场：形状不成立就是 `undefined`
 * （"读不到"），绝不半信半疑地拼一个对象出来 —— 它会直接被当成执行模型的预选值。
 * 相对路径不会有：`provider`/`model` 必须都是非空字符串。
 * `reasoningEffort` 缺失是正常形状（会话没显式指定等级），不是损坏。
 */
export function carrierSessionModelOf(raw: unknown): HandoffSessionModel | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const provider = typeof bag.provider === 'string' ? bag.provider.trim() : ''
  const model = typeof bag.model === 'string' ? bag.model.trim() : ''
  if (provider === '' || model === '') return undefined
  const effort = typeof bag.reasoningEffort === 'string' ? bag.reasoningEffort.trim() : ''
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
}

/**
 * 读模型目录（可选地带上发起会话，让宿主把会话模型一起回答）。
 *
 * 不带 `sessionId` 时线上形状与历史逐字相同（`docs/26` §二十 E6），所以老调用点
 * 不需要改也不会多出一个键。
 */
export async function readCarrierModels(
  sessionId?: string,
): Promise<RedlineResult<{ models: readonly CarrierModelOption[]; sessionModel?: HandoffSessionModel }>> {
  return await call<{ models: readonly CarrierModelOption[]; sessionModel?: HandoffSessionModel }>({
    op: 'carrier.models',
    ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
  })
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

/** `diagnostic.read` 的可选新字段形状不合法：不是本地决定文件损坏；码值只来自共享码表。 */

/** `diagnostic.read`：只读报告 + 决定状态，客户端用共享解析器重新证明。 */
export async function readDiagnostics(sessionId: string): Promise<RedlineResult<DiagnosticReadValue>> {
  const answer = await call<unknown>({ op: 'diagnostic.read', sessionId })
  if (!answer.ok) return answer
  // 形状不可信 ⟹ 重新证明。串会话（报告里的 sessionId 与请求的不一致）也在这里被拒。
  const parsed = parseDiagnosticReadValue(answer.value, sessionId)
  if (!parsed.ok) {
    // overriddenKeys / turnOpen 只是 additive 附加字段：它们的形状失败不是决定文件坏了，
    // 不能套用「删掉决定文件就能重建」的 corrupt 语义；保留解析器的字段级原因。
    const shape = parsed.code === 'read-overridden-keys' || parsed.code === 'read-turn-open'
    return {
      ok: false,
      code: shape ? REDLINE_ERROR.diagnosticReadInvalid : REDLINE_ERROR.diagnosticCorrupt,
      message: `${parsed.code}: ${parsed.message}`,
    }
  }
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

/** 合并之后的显式清理（`docs/26` §二十二）：一次点击、四道闸门、一条记录。 */
export interface CleanupResult {
  readonly runId: string
  readonly alreadyClean: boolean
  readonly cleaned: {
    readonly at: number
    readonly worktreeRemoved: boolean
    readonly branchDeleted: boolean
    readonly deletedTags: readonly string[]
  }
}

/**
 * 请求清理这一次运行的工作树与已合并分支。
 *
 * `force` 只在人**二次确认**"脏也要清"之后才由界面传 true：第一次点击永远是
 * `force: false`，脏就拒绝并把路径列回来。
 */
export async function cleanupRun(
  sessionId: string,
  input: { readonly runId: string; readonly force?: boolean },
): Promise<RedlineResult<CleanupResult>> {
  return await call<CleanupResult>({
    op: 'guard.cleanup',
    sessionId,
    runId: input.runId,
    ...(input.force === true ? { force: true } : {}),
  })
}

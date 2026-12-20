/**
 * The carrier / child-session redline ops: `child.capacity`, `child.origins`,
 * `child.plan`, `child.start`, `carrier.plan`, `carrier.start`, `carrier.list`,
 * `carrier.models`.
 *
 * PURE MOVE out of `src/host/redline-channel.ts` (v4.4 split, T3): every
 * declaration below is byte-identical with the one it replaced, so behaviour is
 * unchanged. Dependencies run strictly one way — this module imports
 * `./redline-domain` and shared/host sibling modules, NEVER `./redline-channel`
 * and never another op module.
 *
 * The boundaries that must not drift here: the preview (capture → decisions →
 * manifest → fingerprint) and the confirmed start run under the SAME session
 * lock (`docs/19` §6.4); a diagnostic decision file that cannot be trusted is
 * REFUSED rather than treated as an empty table (`docs/19` §6.2); and these ops
 * write only our own data directory — never a source session log.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  anchorGate,
  CARRIER_ANCHOR_LIMIT,
  carrierControl,
  confirmedConfigOf,
  dataDirOf,
  dshHomeOf,
  fail,
  guardStoreFor,
  guardTierArgOf,
  isSafeRunId,
  messageOf,
  missingSourceWorkspaceError,
  ownershipGate,
  probeGuardRunRoot,
  readTable,
  resolveAnchorSource,
  resolveSupervisedConfig,
  sessionIdOf,
  turnStateOfSession,
  withSessionLock,
  type CarrierLlmDirectoryFace,
  type CarrierSourceAgentFace,
  type CarrierWorkspaceRegistryFace,
  type DshWorktreeIntent,
  type RedlineOpHandler,
  type SessionQueryFace,
} from './redline-domain'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE } from '../shared/redline-errors'
import { redlineOk, type RedlineCall, type RedlineEnvelope } from '../shared/redline-route'
import type { GuardTier } from '../shared/redline-guard-tier'
import { deletedSeqsOf, draftRevisionOf, isDeleted } from '../shared/redline-drafts'
import type { RowClass } from '../shared/redline-ability'
import { buildFirstTask, forkConfirmItems } from '../redline/orchestrate'
import { firstTaskMetricsOf } from '../redline/metrics'
import { capacityFromService } from '../shared/redline-capacity'
import { originsFileName, parseOrigins } from '../shared/redline-origins'
import {
  captureEventSourceSnapshot,
  eventSourceKeyOf,
  type CapturedEventSource,
  type SurfaceSnapshotEvent,
} from '../shared/redline-source'
import {
  buildManifest,
  serializeManifestDelivery,
  stableFingerprint,
  type ManifestCandidate,
} from '../redline/manifest'
import {
  diagnosticDecisionEffect,
  type DiagnosticDecisionEffect,
  type DiagnosticDecisionFile,
  type DiagnosticDecisionScope,
} from '../shared/redline-diagnostics'
import {
  authorizeCarrier,
  carrierDecisionSnapshotFingerprint,
  createCarrierPreview,
  setTitleStatus,
  transitionCarrierTask,
  type CarrierDecisionSnapshotEntry,
  type CarrierExecutionInput,
  type CarrierOperation,
} from '../shared/redline-carrier'
import { createRedlineCarrierStore } from './redline-carrier-store'
import { dshWorktreeServiceOf, isSafeBaseBranchRef } from './dsh-worktree'
import { runDiagnostic } from './redline-diagnostics'
import { DiagnosticStoreError, createRedlineDiagnosticStore } from './redline-diagnostic-store'
import type { CarrierSessionRequest } from './redline-session-control'
import { runCarrierToReturn } from './redline-carrier-runner'
import { effectiveCwdOf } from './effective-cwd'
import { anchorCardText, forgetSessionAttachments } from './goal-supervisor/attach'
import { checkoutUsability } from './goal-supervisor/git'
import { runDirLabel } from './goal-supervisor/run-location'

interface CarrierPlanValue {
  readonly operationId: string
  readonly draftRevision: string
  readonly surfaceFingerprint: string
  readonly manifestFingerprint: string
  readonly items: readonly { readonly label: string; readonly text: string }[]
  readonly carriedSeqs: readonly number[]
  readonly excludedSeqs: readonly number[]
  readonly prompt: string | null
  readonly metrics: { readonly bytes: number; readonly lines: number; readonly edits: number } | null
  readonly refusal: { readonly code: string; readonly message: string } | null
  /**
   * Host-computed manifest counts（`docs/19` §6.4）。客户端**不再自己算一份合并**：
   * `trimmed` 已经是"有效裁剪"（被人工编辑/明确保留/删除覆盖掉的不计在内）。
   */
  readonly counts: {
    readonly total: number
    readonly carried: number
    readonly edited: number
    readonly deleted: number
    readonly trimmed: number
    readonly kept: number
  }
  /** 有有效决定时是不透明 `"<decisionRevision>:<reportRevision>"`，否则 `''`。 */
  readonly diagnosticRevision: string
  /** 存在决定文件、但已与当前来源/草稿/规则不匹配时为 true（决定不生效）。 */
  readonly diagnosticStale: boolean
  /**
   * 逐条去向（`docs/16` §4.1/§6.4 的条目级审计）：**每一条来源**这次是带上、被改、
   * 被删还是被体检裁剪，以及裁剪的理由。宿主算，客户端只显示 —— 同一条合并算法。
   */
  readonly decisionSnapshot: readonly CarrierDecisionSnapshotEntry[]
}

/**
 * 只在**有效**（非 stale）时才进入 manifest 的决定。
 *
 * `docs/19` §6.1：没有接受的建议不得传给 manifest；`dismiss` 永远不改变 delivery。
 */
interface AppliedDiagnosticDecisions {
  readonly effect: DiagnosticDecisionEffect
  readonly revision: string
  readonly stale: boolean
}

/**
 * 读我们自己的体检决定文件（**只读**，不建目录、不落盘）。
 *
 * 复用**唯一**那个决定文件所有者（`redline-diagnostic-store.ts`）的读取器，不另写平行实现。
 * 坏 JSON / 未知 schema / 未知 rules / 串会话一律**拒绝**，绝不当空表（`docs/19` §6.2）；
 * 只有"文件不存在"才是空决定集。
 */
async function readDiagnosticDecisions(ctx: Context, sessionId: string): Promise<RedlineEnvelope<DiagnosticDecisionFile>> {
  let store: ReturnType<typeof createRedlineDiagnosticStore>
  try {
    store = createRedlineDiagnosticStore(ctx)
  } catch (error) {
    return fail(REDLINE_ERROR.internal, messageOf(error))
  }
  try {
    return redlineOk(await store.read(sessionId))
  } catch (error) {
    if (error instanceof DiagnosticStoreError) {
      // `io` 是环境问题；其余（corrupt/schema/rules/identity/updater）都是"这份文件不能信"。
      return fail(error.code === 'io' ? REDLINE_ERROR.internal : REDLINE_ERROR.diagnosticCorrupt, error.message)
    }
    return fail(REDLINE_ERROR.internal, messageOf(error))
  }
}

/**
 * 把决定折算成"这一份 manifest 能不能用"的效果。
 *
 * ⚠️ 关键一致性：stale 判定必须用**写决定时同一份观察**的版本 —— 也就是体检捕获
 * （`runDiagnostic`）产生的 `rulesVersion / surfaceFingerprint / reportRevision / draftRevision`。
 * 不能用 carrier 自己那条严格捕获的指纹：两条捕获的指纹算法与输入事件集合不同，
 * 拿它们互比会让**每一条已接受的决定永远被判 stale**（裁剪永远不生效）。
 *
 * 没有任何决定时**绝不**为它多跑一次体检：旧 carrier/旧草稿的行为逐字保持。
 * 存在决定却无法重算报告（例如运行时没有观察服务）时**拒绝**，不"猜着应用"。
 */
async function appliedDecisionsOf(
  ctx: Context,
  sessionId: string,
  file: DiagnosticDecisionFile,
): Promise<RedlineEnvelope<AppliedDiagnosticDecisions>> {
  if (file.entries.length === 0) {
    return redlineOk({ effect: { stale: false, trimmed: [], kept: [], dismissed: [] }, revision: '', stale: false })
  }
  const report = await runDiagnostic(ctx, sessionId)
  if (!report.ok) return report
  const current = report.value
  const scope: DiagnosticDecisionScope = {
    rulesVersion: current.rulesVersion,
    reportRevision: current.reportRevision,
    surfaceFingerprint: current.surfaceFingerprint,
    draftRevision: current.draftRevision,
  }
  const effect = diagnosticDecisionEffect(file, scope)
  // 覆盖不完整 ⟹ 无法重验被决定的那一条 ⟹ 决定一律不生效（`docs/19` §4.3「incomplete 只读」）。
  if (effect.stale || current.incomplete) {
    return redlineOk({
      effect: { stale: true, trimmed: [], kept: [], dismissed: [] },
      revision: '',
      stale: true,
    })
  }
  return redlineOk({ effect, revision: `${String(file.revision)}:${file.reportRevision}`, stale: false })
}

function manifestCategory(candidate: CapturedEventSource): RowClass {
  return candidate.sourceRole === 'system' ? 'system' : candidate.sourceRole
}

interface CarrierConfirmationToken {
  readonly operationId: string
  readonly draftRevision: string
  readonly surfaceFingerprint: string
  readonly manifestFingerprint: string
  readonly taskFingerprint: string
  /**
   * 预览时所审的体检决定版本（`docs/19` §6.4）。
   * **可选**：没有体检决定时旧客户端/旧 token 保持一致；一旦存在有效决定就必须相等，
   * 否则要求重新预览（旧 token 不允许在"有决定"的世界上继续用）。
   */
  readonly diagnosticRevision?: string
}

function encodeCarrierConfirmation(value: CarrierConfirmationToken): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeCarrierConfirmation(raw: unknown): CarrierConfirmationToken | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CarrierConfirmationToken>
    if (typeof value.operationId !== 'string' || typeof value.draftRevision !== 'string'
      || typeof value.surfaceFingerprint !== 'string' || typeof value.manifestFingerprint !== 'string'
      || typeof value.taskFingerprint !== 'string') return null
    if (value.diagnosticRevision !== undefined && typeof value.diagnosticRevision !== 'string') return null
    return value as CarrierConfirmationToken
  } catch { return null }
}

type CarrierAnchorRead =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string }

function carrierAnchorOf(call: RedlineCall): CarrierAnchorRead {
  const raw = call.anchor
  if (raw === undefined || raw === null) return { ok: true, value: '' }
  if (typeof raw !== 'string') return { ok: false, message: '迁移锚点必须是文本' }
  const trimmed = raw.trim()
  if (trimmed.length > CARRIER_ANCHOR_LIMIT) {
    return {
      ok: false,
      message: `迁移锚点有 ${String(trimmed.length)} 字符，超过 ${String(CARRIER_ANCHOR_LIMIT)} 字符上限；请精简后再试`,
    }
  }
  return { ok: true, value: trimmed }
}

/** Optional anchor delivery mode: inside the first message, or as a runtime rule. */
type CarrierAnchorMode = 'message' | 'runtime'

/** Read the optional mode; `null` means an unusable value. Defaults to the first message. */
function carrierAnchorModeOf(call: RedlineCall): CarrierAnchorMode | null {
  const raw = call.anchorMode
  if (raw === undefined || raw === null) return 'message'
  return raw === 'message' || raw === 'runtime' ? raw : null
}

/** The guard selection one carrier call asked for (tier + prepared run). */
interface CarrierGuardSelection {
  readonly tier?: GuardTier
  readonly runId?: string
  /**
   * The dsh-worktree intent of the run this call selected. Frozen into the
   * confirmation token and the execution input, so the confirmed tree is the
   * tree the session is actually started in (`docs/23` §4.4.3).
   */
  readonly dshWorktree?: DshWorktreeIntent
  /**
   * The checkout a HISTORICAL plugin-worktree run works in
   * (`<sourceCwd>/.guard/worktrees/<runId>`).
   *
   * Such a run keeps its own checkout and its own `run.json.workspace`, so the
   * migration has to freeze the directory it really works in — otherwise the new
   * session opens in the source project while the supervisor is bound to the
   * checkout. Absent for every other shape, so historical inputs stay identical.
   */
  readonly worktreeCwd?: string
}

/**
 * Resolve and validate the optional L2 selection of one migration call.
 *
 * A tier and a run id are ONE decision: `supervised` without a prepared run
 * would promise a shape the session cannot have, and a run id under any other
 * label would hide the supervision it actually enables. Both are refused instead
 * of being silently normalised.
 */
async function carrierGuardOf(
  ctx: Context,
  call: RedlineCall,
  sessionId: string,
  operationId: string,
): Promise<
  | { readonly ok: true; readonly guard: CarrierGuardSelection }
  | { readonly ok: false; readonly message?: string; readonly code?: string }
> {
  const tier = guardTierArgOf(call)
  if (!tier.ok) return { ok: false, message: tier.message }
  // L1 is closed for CREATION (2026-12-11 product decision, same as `anchor.start`):
  // the bypass observer it was named after is deleted, so a migration that asked for
  // it would create a session with no capability under a label that promises none.
  // Refused BEFORE the worktree/run-id checks so the reason cannot be mistaken for a
  // parameter typo. Historical carrier operations are unaffected: recovery replays
  // the frozen execution input and never comes through here.
  if (tier.tier === 'side-eval') return { ok: false, code: REDLINE_ERROR.l1Retired }
  // ── L0 可选 DSH 工作树（`docs/23` §4.4.3，T4）─────────────────────────────
  // L0 是纯净新会话，没有台账可以解析检出；T4 之后它可以**显式**要求一棵宿主
  // 工作树。只有 `true` 才是意图（`false`/缺省 = 老形状，一个字节都不多发），
  // 并且只在 L0（tier 缺省或 none）生效；L2 的检出由台账决定，客户端的同值残留
  // 字段一律忽略。L1 不再有单独分支：它在上面的创建拒绝里就被挡住了。
  const worktreeArg = call.worktree
  if (worktreeArg !== undefined && typeof worktreeArg !== 'boolean') {
    return { ok: false, message: 'worktree must be a boolean' }
  }
  const worktreeFromArg = call.worktreeFrom
  if (worktreeFromArg !== undefined && typeof worktreeFromArg !== 'string') {
    return { ok: false, message: 'worktreeFrom must be a string' }
  }
  const requestedFrom = typeof worktreeFromArg === 'string' ? worktreeFromArg.trim() : ''
  const wantsL0Worktree = worktreeArg === true && (tier.tier === undefined || tier.tier === 'none')
  const raw = call.guardRunId
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return { ok: false, message: 'guardRunId must be a string' }
  }
  const runId = typeof raw === 'string' ? raw.trim() : ''
  if (runId === '') {
    if (tier.tier === 'supervised') {
      return { ok: false, message: 'guardTier supervised needs the prepared run id (guardRunId)' }
    }
    let dshWorktree: DshWorktreeIntent | undefined
    if (wantsL0Worktree) {
      // A base ref is handed to git: validate it BEFORE any ledger or session
      // write, and keep the offending text so the dialog can show what to fix.
      // (The guard narrows `requestedFrom` to `never` in this branch, so the
      // offending text comes from the un-narrowed value.)
      if (requestedFrom !== '' && !isSafeBaseBranchRef(requestedFrom)) {
        return { ok: false, message: 'worktree base branch is invalid: ' + String(worktreeFromArg) }
      }
      // A host without the optional service cannot honour this at all: the
      // historical `.guard/worktrees/<runId>` layout needs a guard run id, so
      // L0 has no fallback. Refuse with the repair, never start in the source
      // project instead of the checkout the human asked for.
      if (dshWorktreeServiceOf(ctx) === undefined) {
        return {
          ok: false,
          message: 'the host worktree service is unavailable; an L0 worktree cannot fall back to .guard/worktrees — '
            + 'turn the option off or enable the DSH worktrees service',
        }
      }
      dshWorktree = { ...(requestedFrom === '' ? {} : { from: requestedFrom }) }
    }
    return {
      ok: true,
      guard: {
        ...(tier.tier === undefined ? {} : { tier: tier.tier }),
        ...(dshWorktree === undefined ? {} : { dshWorktree }),
      },
    }
  }
  if (!isSafeRunId(runId)) return { ok: false, message: 'guardRunId is not a valid run id' }
  if (tier.tier !== 'supervised') {
    return { ok: false, message: 'guardRunId requires guardTier supervised' }
  }
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
  } | undefined
  const sourceAgent = agents?.get?.(sessionId)
  const sourceCwd = sourceAgent?.session?.header?.cwd
  if (sourceCwd === undefined || sourceCwd === '') {
    return { ok: false, message: 'the source session has no workspace to mount a guard run on' }
  }
  // Three legal ownership shapes (`docs/23` §4.4.3), tried in order; anything
  // else keeps answering the historical "missing for this workspace". The
  // already-created checkout shape is deliberately NOT opted in here: the
  // migration path keeps the exact acceptance set it shipped with.
  const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, runId, dshHomeOf(ctx))
  if (!probed.ok) return { ok: false, message: probed.message }
  const meta = probed.meta
  // The carrier id is deterministic from the operation id, so a retry of THIS
  // operation is the only session allowed to find the run already bound.
  const planned = fixedCarrierIds(operationId).carrierId
  if (meta.sessionId !== undefined && meta.sessionId !== planned) {
    return { ok: false, message: 'supervisor run is already mounted by another session; refusing to reuse it' }
  }
  if (meta.sessionId === undefined && meta.phase !== 'ready' && meta.phase !== 'setup-failed') {
    return { ok: false, message: 'supervisor run is not startable (phase: ' + meta.phase + ')' }
  }
  // The frozen intent comes from the SAME resolved root the ownership check
  // used: a run that lives in its checkout has no ledger at `sourceCwd`, so a
  // second, path-guessing read would silently drop the intent.
  const dshWorktree = probed.worktree
  // The plugin layout is the symmetric case: the run works in its own checkout
  // and the host moves nothing, so the checkout must be frozen here (`docs/23`
  // §4.4.3). Only a run that really records one gets it.
  const worktreeCwd = dshWorktree === undefined && probed.state?.worktree.enabled === true
    ? probed.path
    : undefined
  return {
    ok: true,
    guard: {
      tier: 'supervised',
      runId,
      ...(dshWorktree === undefined ? {} : { dshWorktree }),
      ...(worktreeCwd === undefined ? {} : { worktreeCwd }),
    },
  }
}
/** Confirmation fingerprint over the task, anchor, delivery mode, tier, run and checkout. */
function carrierTaskFingerprint(
  task: string,
  anchor: string,
  mode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
  dshWorktree?: { readonly name?: string; readonly from?: string },
  worktreeCwd?: string,
): string {
  // The tier and the prepared run are part of what the human confirmed: flipping
  // either between the preview and the confirmation must require a fresh look,
  // exactly like a changed anchor — otherwise a confirmed L2 token could mount a
  // different run than the one the preview described.
  const tierSuffix = guardTier === undefined ? '' : `\u0000guard-tier\u0000${guardTier}`
  const runSuffix = guardRunId === undefined ? '' : `\u0000guard-run\u0000${guardRunId}`
  // Nor may the confirmed checkout drift: changing the base branch between the
  // preview and the confirmation must require a fresh look. An absent intent
  // contributes zero bytes, so every legacy ledger's token stays identical.
  const wtSuffix = dshWorktree === undefined
    ? ''
    : `\u0000dsh-worktree\u0000${dshWorktree.name ?? ''}\u0000${dshWorktree.from ?? ''}`
  // A historical plugin checkout is frozen as the execution `cwd` too: it is the
  // tree the session really works in, so re-preparing the same run into one must
  // require a fresh confirmation. Absent contributes zero bytes, which keeps
  // every legacy token byte-identical.
  const cwdSuffix = worktreeCwd === undefined ? '' : `\u0000worktree-cwd\u0000${worktreeCwd}`
  const suffix = tierSuffix + runSuffix + wtSuffix + cwdSuffix
  if (mode === 'runtime') return stableFingerprint(`${task}\u0000runtime\u0000${anchor}${suffix}`)
  return stableFingerprint((anchor === '' ? task : `${task}\u0000${anchor}`) + suffix)
}

function fixedCarrierIds(operationId: string) {
  const suffix = stableFingerprint(operationId)
  return {
    carrierId: `session-redline-${suffix.slice(0, 24)}`,
    promptRequestId: `redline-prompt-${suffix.slice(0, 24)}`,
    returnRequestId: `redline-return-${suffix.slice(24, 48)}`,
  }
}

async function prepareCarrierPlan(
  ctx: Context,
  sessionId: string,
  humanTask: string,
  operationId = `redline-op-${randomUUID()}`,
  anchor = '',
  anchorMode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
  /**
   * The dsh-worktree intent resolved from the run's own ledger. Present only for
   * a `'dsh'` run (docs/23 §4.4.3): `carrierGuardOf` read it from the SAME root
   * it validated, so the frozen input cannot describe a different checkout than
   * the one the ownership check approved.
   */
  dshWorktree?: DshWorktreeIntent,
  /**
   * The checkout a historical plugin-worktree run records (docs/23 §4.4.3).
   *
   * Symmetric to {@link dshWorktree}: `carrierGuardOf` read it from the same
   * validated ledger, and freezing `cwd` (the checkout) + `projectCwd` (the
   * source project) makes `carrier.start` replay the historical
   * `projectCwd` + `workingDirectory.set` chain instead of opening the session in
   * the source repository.
   */
  worktreeCwd?: string,
): Promise<RedlineEnvelope<CarrierPlanValue & { readonly preview?: CarrierOperation }>> {
  const drafts = await readTable(ctx, sessionId)
  if (!drafts.ok) return drafts
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  if (typeof query?.readSurface !== 'function') return fail(REDLINE_ERROR.notLive)
  let rawSurface: unknown
  try { rawSurface = await query.readSurface(sessionId) } catch (error) {
    return fail(REDLINE_ERROR.internal, `source surface read failed: ${messageOf(error)}`)
  }
  if (rawSurface === null || typeof rawSurface !== 'object') return fail(REDLINE_ERROR.internal, 'source surface is invalid')
  const surfaceBag = rawSurface as { session?: unknown; capturedThroughSeq?: unknown; events?: unknown }
  const sourceHeader = surfaceBag.session
  const sourceHeaderId = sourceHeader !== null && typeof sourceHeader === 'object' && typeof (sourceHeader as { id?: unknown }).id === 'string'
    ? (sourceHeader as { id: string }).id : sessionId
  if ((surfaceBag.capturedThroughSeq !== null
    && (!Number.isSafeInteger(surfaceBag.capturedThroughSeq) || (surfaceBag.capturedThroughSeq as number) < 0))
    || !Array.isArray(surfaceBag.events)) {
    return fail(REDLINE_ERROR.internal, 'source surface has no stable capture version')
  }
  const capturedThroughSeq = surfaceBag.capturedThroughSeq as number | null
  const surfaceEvents: unknown[] = surfaceBag.events
  let pairingEvents: readonly unknown[] = []
  const needsToolPairing = surfaceEvents.some(event => (
    event !== null && typeof event === 'object' && (event as { type?: unknown }).type === 'tool/result'
  ))
  if (needsToolPairing && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      pairingEvents = snapshot.events.filter(event => (
        event !== null && typeof event === 'object' && (event as { type?: unknown }).type === 'tool/call'
      ))
    } catch (error) {
      return fail(REDLINE_ERROR.internal, `source log read failed: ${messageOf(error)}`)
    }
  }
  let capture
  try {
    capture = captureEventSourceSnapshot(sessionId, {
      sessionId: sourceHeaderId,
      capturedThroughSeq,
      events: [...pairingEvents, ...surfaceEvents] as SurfaceSnapshotEvent[],
    })
  } catch (error) {
    return fail(REDLINE_ERROR.internal, `source capture refused: ${messageOf(error)}`)
  }
  const candidates: ManifestCandidate[] = capture.candidates.map(candidate => ({
    sourceKey: candidate.sourceKey,
    cat: manifestCategory(candidate),
    sourceRole: candidate.sourceRole,
    order: candidate.order,
    text: candidate.text,
    ...(candidate.reasoning === undefined ? {} : { reasoning: candidate.reasoning }),
    ...(candidate.isError === undefined ? {} : { isError: candidate.isError }),
    ...(candidate.toolLink === undefined ? {} : { toolLink: candidate.toolLink }),
  }))
  const typeBySeq = new Map(capture.candidates.map(candidate => [candidate.sourceKey.seq, candidate.sourceKey.type]))
  const deletions = deletedSeqsOf(drafts.value).flatMap((seq) => {
    const type = typeBySeq.get(seq)
    return type === undefined ? [] : [eventSourceKeyOf({ kind: 'event', sourceSessionId: sessionId, seq, type })]
  })
  const draftRevision = draftRevisionOf(sessionId, drafts.value)
  // 体检决定：只读我们自己的文件。坏文件在这里**拒绝**（不是当空表继续裁剪）。
  const decisionFile = await readDiagnosticDecisions(ctx, sessionId)
  if (!decisionFile.ok) return decisionFile
  const appliedEnvelope = await appliedDecisionsOf(ctx, sessionId, decisionFile.value)
  if (!appliedEnvelope.ok) return appliedEnvelope
  const applied = appliedEnvelope.value
  const manifest = buildManifest({
    sourceSessionId: sessionId,
    surfaceAsOfSeq: capture.capturedThroughSeq,
    surfaceFingerprint: capture.surfaceFingerprint,
    candidates,
    edits: drafts.value,
    deletions,
    // 只有有效（非 stale）的 trim/keep 才进入唯一那套合并算法（`docs/19` §6.1/§6.4）。
    trimmed: applied.effect.trimmed,
    kept: applied.effect.kept,
  })
  let prompt: string
  try { prompt = serializeManifestDelivery(humanTask, manifest.delivery, anchorMode === 'runtime' ? '' : anchor) } catch {
    return redlineOk({
      operationId, draftRevision, surfaceFingerprint: capture.surfaceFingerprint,
      manifestFingerprint: manifest.manifestFingerprint,
      items: [], carriedSeqs: [], excludedSeqs: deletedSeqsOf(drafts.value), prompt: null, metrics: null,
      counts: manifest.counts, diagnosticRevision: applied.revision, diagnosticStale: applied.stale,
      decisionSnapshot: [],
      refusal: { code: REDLINE_ERROR.emptyTask, message: REDLINE_ERROR_MESSAGE[REDLINE_ERROR.emptyTask] },
    })
  }
  const agents = ctx.get('agents') as { get?: (id: string) => CarrierSourceAgentFace | undefined } | undefined
  const sourceAgent = agents?.get?.(sessionId)
  if (sourceAgent === undefined) return fail(REDLINE_ERROR.notLive)
  const sourceConfig = confirmedConfigOf(ctx, sourceAgent)
  const cwd = sourceAgent.session?.header?.cwd
  if (sourceConfig === null || cwd === undefined) return fail(REDLINE_ERROR.internal, 'source session configuration is incomplete')
  const supervisedCarrier = guardTier === 'supervised' || guardRunId !== undefined
  let config = sourceConfig
  if (supervisedCarrier) {
    const effective = resolveSupervisedConfig(ctx, sourceConfig)
    config = effective.config
  }
  const registry = ctx.get('workspaceRegistry') as CarrierWorkspaceRegistryFace | undefined
  if (typeof registry?.resolveByPath !== 'function') return fail(REDLINE_ERROR.internal, 'workspace registry is unavailable')
  const workspace = await registry.resolveByPath(cwd)
  if (workspace === undefined) return missingSourceWorkspaceError(cwd)
  const ids = fixedCarrierIds(operationId)
  // 逐条去向：`manifest.decision` 已经是**唯一那套合并算法**的结果（删除 > 明确保留 > 人工编辑 >
  // 已接受裁剪 > 默认保留），这里只做"身份 + 动作 + 理由"的投影，不重算任何优先级。
  const decisionSnapshot: CarrierDecisionSnapshotEntry[] = manifest.decision.map(entry => ({
    key: entry.key,
    action: entry.action,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
  }))
  const executionInput: CarrierExecutionInput = {
    deliveryContent: prompt,
    contentFingerprint: stableFingerprint(prompt),
    workspaceId: workspace.id,
    cwd,
    confirmedConfig: config,
    returnConfig: sourceConfig,
    returnConfigFingerprint: stableFingerprint(JSON.stringify(sourceConfig)),
    ...(anchorMode === 'runtime' ? { runtimeAnchor: anchor, runtimeAnchorFingerprint: stableFingerprint(anchor) } : {}),
    // Frozen with the rest of the execution input: a recovery replays the ledger
    // alone, and dropping the tier would restore an L1/L2 session without its rules.
    ...(guardTier === undefined ? {} : { guardTier }),
    // Same freeze as the tier: a recovery replays the ledger alone, so dropping
    // the run id would restore an L2 session with no supervisor attached.
    ...(guardRunId === undefined ? {} : { guardRunId }),
    // A dsh worktree run freezes BOTH: `projectCwd` keeps the session header (and
    // its sidebar group) on the source project, `dshWorktree` names the checkout
    // the host must create/reuse. Both keys are absent for every other run, so a
    // historical ledger's execution input stays byte-for-byte the same.
    ...(dshWorktree === undefined ? {} : { projectCwd: cwd, dshWorktree }),
    // A historical plugin worktree is the same two facts without a host checkout:
    // the run really works in `.guard/worktrees/<runId>`, so the frozen `cwd` is
    // that directory and the header stays on the source project. Absent for every
    // other shape, so a historical ledger's input stays byte-for-byte the same.
    ...(worktreeCwd === undefined ? {} : { cwd: worktreeCwd, projectCwd: cwd }),
    // 冻结"这份正文是按哪个体检决定版本预览的"；确认后改决定不能让旧确认生效（§6.4）。
    diagnosticRevision: applied.revision,
    // 冻结"逐条为什么进/没进"，事后只凭台账就能复原现场（条目级审计）。
    decisionSnapshot,
    decisionSnapshotFingerprint: carrierDecisionSnapshotFingerprint(decisionSnapshot),
    attachments: [],
  }
  const task = humanTask.trim()
  const titleTask = task.replace(/\s+/g, ' ').slice(0, 48)
  const preview = createCarrierPreview({
    opId: operationId,
    carrierId: ids.carrierId,
    mainSessionId: sessionId,
    plannedTitle: `↳ ${sessionId.slice(-8)} · ${titleTask}`,
    surfaceAsOfSeq: capture.capturedThroughSeq,
    surfaceFingerprint: capture.surfaceFingerprint,
    manifestFingerprint: manifest.manifestFingerprint,
    promptRequestId: ids.promptRequestId,
    returnRequestId: ids.returnRequestId,
    previewExecutionInput: executionInput,
    previewDraftRevision: draftRevision,
    previewDiagnosticRevision: applied.revision,
  })
  const deleted = deletedSeqsOf(drafts.value)
  // `manifest.counts.kept` 是"默认保留"，**不是**"用户明确保留"（`docs/19` §6.4 要的是后者）。
  // 明确保留 = 有 keep 决定、且这条的最终动作确实仍是 keep（被删除覆盖掉的不算）。
  const actionByKey = new Map(manifest.decision.map(entry => [entry.key, entry.action]))
  const explicitKept = applied.effect.kept.filter(key => actionByKey.get(key) === 'keep').length
  const counts = {
    total: manifest.counts.total,
    carried: manifest.counts.carried,
    edited: manifest.counts.edited,
    deleted: manifest.counts.deleted,
    // `counts.trimmed` 只含**有效**裁剪：被人工编辑/明确保留/删除覆盖的裁剪不在其中。
    trimmed: manifest.counts.trimmed,
    kept: explicitKept,
  }
  const items = [
    { label: '来源', text: `当前会话 ${sessionId}，捕获到 seq ${String(capture.capturedThroughSeq)}；确认前来源或草稿变化会要求重看。` },
    {
      label: '会带上的内容',
      text: `带 ${String(counts.carried)} 条；删除 ${String(counts.deleted)} 条；有效裁剪 ${String(counts.trimmed)} 条；明确保留 ${String(counts.kept)} 条；图片 ${String(capture.omittedImages)} 个未迁移。删除项、有效裁剪项和图片不会写进零历史新会话。`
        + (applied.stale ? ' 体检决定已过期，本次不生效。' : ''),
    },
    { label: '第一句话（你来写）', text: task },
    ...(anchor === ''
      ? []
      : anchorMode === 'runtime'
        ? [{ label: '运行时规则（每次请求前提供）', text: anchor }]
        : [{ label: '锚点（首尾各一次）', text: anchor }]),
    {
      label: '新会话配置与回程',
      text: `工作区 ${workspace.id}；预设 ${config.agentPreset}；模型 ${config.provider}/${config.model}；任务结束后原样回到当前会话。`,
    },
    { label: '取消', text: '取消就是什么都不发生：不建会话、不写任何会话日志。' },
  ]
  return redlineOk({
    operationId,
    draftRevision: preview.previewDraftRevision ?? '',
    surfaceFingerprint: capture.surfaceFingerprint,
    manifestFingerprint: manifest.manifestFingerprint,
    items,
    carriedSeqs: manifest.delivery.flatMap(entry => entry.sourceKey.kind === 'event' ? [entry.sourceKey.seq] : []),
    excludedSeqs: deleted,
    prompt,
    config: {
      agentPreset: config.agentPreset,
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    },
    metrics: firstTaskMetricsOf(prompt, manifest.counts.carried),
    counts,
    diagnosticRevision: applied.revision,
    diagnosticStale: applied.stale,
    decisionSnapshot,
    refusal: null,
    preview,
  })
}

/**
 * Legacy read-only plan kept for clients that have not refreshed yet.
 */
export const planChild: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const drafts = await readTable(ctx, sessionId)
  if (!drafts.ok) return drafts
  // `DraftTable` 是按 seq 键控的 Record（不是数组）⟹ 取值再按 seq 排序，顺序才稳定。
  // 带删除标记的记录**不投递**（`docs/03` R4.8：已编辑 + 已删除 ⟹ 正文仍保存、但不参与投递）；
  // 判据用 `isDeleted`（认 `deleted` 与旧镜像 `excluded`），不直接读裸字段。
  const carried = Object.values(drafts.value)
    .filter(entry => !isDeleted(drafts.value, entry.seq))
    .sort((a, b) => a.seq - b.seq)
  const edits = carried.map(entry => ({ seq: entry.seq, text: entry.text }))
  const excluded = deletedSeqsOf(drafts.value)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const first = buildFirstTask({ humanTask, edits, excluded })
  const position = '从最后聊完的那一轮开始'
  return redlineOk({
    items: forkConfirmItems({ position, humanTask, edits, excluded }),
    carriedSeqs: edits.map(e => e.seq),
    excludedSeqs: excluded,
    /** The exact local-draft set this confirmation reviewed; `child.start` rechecks it. */
    draftRevision: draftRevisionOf(sessionId, drafts.value),
    prompt: first.ok ? first.prompt : null,
    // M2-20：人点确认之前就该看得到这句话有多大（UTF-8 字节）与带了几条改动。
    metrics: first.ok ? firstTaskMetricsOf(first.prompt, edits.length) : null,
    refusal: first.ok ? null : { code: REDLINE_ERROR.emptyTask, message: first.message },
  })
}

/** Legacy fork write entry: stale clients must refresh and use `carrier.start`. */
export const startChild: RedlineOpHandler = () => Promise.resolve(
  fail(REDLINE_ERROR.unknownOp, 'legacy child.start is retired; refresh and use carrier.start'),
)

/**
 * Read-only ordinary-carrier preview. No session or ledger write occurs here.
 *
 * ⚠️ 整个预览（捕获 → 读决定 → 组 manifest → 算指纹）都在**同一把会话锁**里完成
 * （`docs/19` §6.4）：这样"重验到冻结之间"没有 await 窗口能让本地决定偷换。
 * `startCarrier` 在自己的锁内再走一遍同一条路径，并用确认 token 里的决定版本比对。
 */
export const planCarrier: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const turn = await turnStateOfSession(ctx, sessionId)
  if (!turn.known) return fail(REDLINE_ERROR.notLive)
  if (turn.open) return fail(REDLINE_ERROR.turnOpen)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const anchorRead = carrierAnchorOf(call)
  if (!anchorRead.ok) return fail(REDLINE_ERROR.anchorInvalid, anchorRead.message)
  const anchorMode = carrierAnchorModeOf(call)
  if (anchorMode === null) return fail(REDLINE_ERROR.anchorInvalid, '迁移锚点的投递方式不合法')
  const anchor = anchorRead.value
  if (anchorMode === 'runtime' && anchor === '') return fail(REDLINE_ERROR.anchorInvalid, '运行时锚点不能为空')
  const operationId = `redline-op-${randomUUID()}`
  const guard = await carrierGuardOf(ctx, call, sessionId, operationId)
  if (!guard.ok) return fail(guard.code ?? REDLINE_ERROR.badRequest, guard.message)
  // §6.4：捕获 → 读决定 → 组 manifest → 算指纹必须同锁，重验到冻结之间不能有 await 窗口。
  return await withSessionLock(sessionId, async () => {
    const prepared = await prepareCarrierPlan(
      ctx, sessionId, humanTask, operationId, anchor, anchorMode, guard.guard.tier, guard.guard.runId,
      guard.guard.dshWorktree, guard.guard.worktreeCwd,
    )
    if (!prepared.ok) return prepared
    const { preview: _preview, ...wire } = prepared.value
    return redlineOk({
      ...wire,
      draftRevision: encodeCarrierConfirmation({
        operationId: wire.operationId,
        draftRevision: wire.draftRevision,
        surfaceFingerprint: wire.surfaceFingerprint,
        manifestFingerprint: wire.manifestFingerprint,
        // Same helper, same value in `startCarrier`: a different checkout
        // between preview and confirmation must not reuse this token.
        taskFingerprint: carrierTaskFingerprint(
          typeof call.humanTask === 'string' ? call.humanTask.trim() : '', anchor, anchorMode,
          guard.guard.tier, guard.guard.runId, guard.guard.dshWorktree, guard.guard.worktreeCwd,
        ),
        diagnosticRevision: wire.diagnosticRevision,
      }),
    })
  })
}

async function advanceCarrierStore(
  store: ReturnType<typeof createRedlineCarrierStore>,
  opId: string,
  target: 'creating' | 'created' | 'prompted' | 'running',
): Promise<CarrierOperation> {
  return await store.mutate(opId, current => current.taskState === target ? current : transitionCarrierTask(current, target))
}

/** Confirm and execute the exact preview as one ordinary root session. */
export const startCarrier: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const confirmation = decodeCarrierConfirmation(call.confirmationToken)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const anchorRead = carrierAnchorOf(call)
  if (sessionId === null || confirmation === null) return fail(REDLINE_ERROR.badRequest)
  if (!anchorRead.ok) return fail(REDLINE_ERROR.anchorInvalid, anchorRead.message)
  const anchorMode = carrierAnchorModeOf(call)
  if (anchorMode === null) return fail(REDLINE_ERROR.anchorInvalid, '迁移锚点的投递方式不合法')
  const anchor = anchorRead.value
  if (anchorMode === 'runtime' && anchor === '') return fail(REDLINE_ERROR.anchorInvalid, '运行时锚点不能为空')
  const {
    operationId,
    draftRevision: expectedDraft,
    surfaceFingerprint: expectedSurface,
    manifestFingerprint: expectedManifest,
    taskFingerprint: expectedTask,
    diagnosticRevision: expectedDiagnostic,
  } = confirmation
  if (humanTask.trim() === '') return fail(REDLINE_ERROR.emptyTask)
  const guard = await carrierGuardOf(ctx, call, sessionId, operationId)
  if (!guard.ok) return fail(guard.code ?? REDLINE_ERROR.badRequest, guard.message)
  // The SAME helper and the same arguments as the preview: a changed base branch
  // or checkout name makes the confirmed token stale (`docs/23` §4.4.3).
  if (carrierTaskFingerprint(
    humanTask.trim(), anchor, anchorMode, guard.guard.tier, guard.guard.runId, guard.guard.dshWorktree,
    guard.guard.worktreeCwd,
  ) !== expectedTask) {
    return fail(REDLINE_ERROR.draftsChanged)
  }
  const turn = await turnStateOfSession(ctx, sessionId)
  if (!turn.known) return fail(REDLINE_ERROR.notLive)
  if (turn.open) return fail(REDLINE_ERROR.turnOpen)
  return await withSessionLock(sessionId, async () => {
    const store = createRedlineCarrierStore(ctx)
    const existing = await store.read(operationId)
    let operation: CarrierOperation
    let carriedSeqs: readonly number[] = []
    if (existing.ok && existing.operation.taskState !== 'previewed') {
      // Confirmation has crossed the atomic authorization boundary. Recovery/retry must replay those frozen bytes,
      // never re-read current drafts or demand that the source still matches.
      operation = existing.operation
      if (operation.mainSessionId !== sessionId || operation.manifestFingerprint !== expectedManifest) {
        return fail(REDLINE_ERROR.internal, 'carrier operation identity mismatch')
      }
    } else {
      const prepared = await prepareCarrierPlan(
        ctx, sessionId, humanTask, operationId, anchor, anchorMode, guard.guard.tier, guard.guard.runId,
        guard.guard.dshWorktree, guard.guard.worktreeCwd,
      )
      if (!prepared.ok) return prepared
      const freshPreview = prepared.value.preview
      if (freshPreview === undefined || freshPreview.previewExecutionInput === undefined) {
        return fail(REDLINE_ERROR.internal, 'carrier preview is incomplete')
      }
      if (prepared.value.draftRevision !== expectedDraft || prepared.value.surfaceFingerprint !== expectedSurface
        || prepared.value.manifestFingerprint !== expectedManifest) return fail(REDLINE_ERROR.draftsChanged)
      // `docs/19` §6.4：确认前诊断决定变化必须拒绝旧确认。
      //   · 现在**存在**有效决定 ⟹ 旧 token（没有这个字段）必须重新预览；
      //   · 决定被清空/变 stale ⟹ 旧 token 带着非空版本，也必须重新预览（保守，不偷偷放宽）。
      const currentDiagnostic = prepared.value.diagnosticRevision
      if (currentDiagnostic !== '') {
        if (expectedDiagnostic === undefined || expectedDiagnostic !== currentDiagnostic) {
          return fail(REDLINE_ERROR.draftsChanged)
        }
      } else if (expectedDiagnostic !== undefined && expectedDiagnostic !== '') {
        return fail(REDLINE_ERROR.draftsChanged)
      }
      carriedSeqs = prepared.value.carriedSeqs
      const preview = existing.ok ? existing.operation : freshPreview
      if (!existing.ok) {
        if (existing.code !== 'missing') return fail(REDLINE_ERROR.internal, existing.message)
        await store.write(preview)
      }
      if (preview.previewExecutionInput === undefined) return fail(REDLINE_ERROR.internal, 'carrier preview input is missing')
      const requestedText = typeof call.finalText === 'string' ? call.finalText : preview.previewExecutionInput.deliveryContent
      if (requestedText.trim() === '') return fail(REDLINE_ERROR.emptyTask)
      const requestedConfig = call.config !== null && typeof call.config === 'object'
        ? call.config as Record<string, unknown>
        : null
      let confirmedConfig = preview.previewExecutionInput.confirmedConfig
      if (requestedConfig !== null) {
        const provider = typeof requestedConfig.provider === 'string' ? requestedConfig.provider.trim() : ''
        const model = typeof requestedConfig.model === 'string' ? requestedConfig.model.trim() : ''
        const reasoningEffort = typeof requestedConfig.reasoningEffort === 'string' ? requestedConfig.reasoningEffort.trim() : undefined
        if (provider === '' || model === '') return fail(REDLINE_ERROR.badRequest)
        const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
        if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
        let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
        try { info = await llm.resolveModelInfo(provider, model) } catch { return fail(REDLINE_ERROR.badRequest, 'selected model is unavailable') }
        if (reasoningEffort !== undefined && !info.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
          return fail(REDLINE_ERROR.badRequest, 'selected reasoning effort is unavailable')
        }
        confirmedConfig = {
          ...confirmedConfig,
          provider,
          model,
          // “模型默认值” is resolved once and frozen, so post-create config verification compares exact values.
          reasoningEffort: reasoningEffort ?? info.reasoning?.defaultEffort ?? 'not-specified',
          inheritedFrom: 'confirmation-selection',
        }
      }
      const executionInput: CarrierExecutionInput = {
        ...preview.previewExecutionInput,
        deliveryContent: requestedText,
        contentFingerprint: stableFingerprint(requestedText),
        confirmedConfig,
      }
      operation = authorizeCarrier(preview, {
        userConfirmedAt: new Date().toISOString(),
        manifestFingerprint: preview.manifestFingerprint,
        configFingerprint: stableFingerprint(JSON.stringify(confirmedConfig)),
        sourceSessionId: sessionId,
        returnSessionId: sessionId,
      }, executionInput)
      await store.write(operation)
    }

    const input = operation.executionInput
    if (input === undefined) return fail(REDLINE_ERROR.internal, 'carrier execution input is missing')
    // The human confirmed this exact preset. DSH 0.2.3-alpha.4 supports PTC
    // supervision, so re-resolving here would rewrite a confirmed `ptc` start.
    const effectiveStartConfig = input.confirmedConfig
    if (operation.taskState === 'authorized') operation = await advanceCarrierStore(store, operationId, 'creating')
    const request: CarrierSessionRequest = {
      carrierId: operation.carrierId,
      workspaceId: input.workspaceId,
      cwd: input.cwd ?? '',
      title: operation.plannedTitle,
      agentPreset: effectiveStartConfig.agentPreset,
      agentOptions: {
        provider: effectiveStartConfig.provider,
        model: effectiveStartConfig.model,
        ...(effectiveStartConfig.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: effectiveStartConfig.reasoningEffort }),
      },
      promptRequestId: operation.promptRequestId,
      promptText: input.deliveryContent,
      ...(input.runtimeAnchor === undefined ? {} : { runtimeAnchor: input.runtimeAnchor }),
      ...(input.guardTier === undefined ? {} : { guardTier: input.guardTier }),
      ...(input.guardRunId === undefined ? {} : { guardRunId: input.guardRunId }),
      // A frozen dsh checkout is replayed verbatim: `control.start` step 4 is
      // idempotent, so a retry reuses the ledger's checkout and never creates a
      // second one (`docs/23` §4.4.3).
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
      ...(input.dshWorktree === undefined ? {} : { dshWorktree: input.dshWorktree }),
    }
    if (request.cwd === '') return fail(REDLINE_ERROR.internal, 'carrier cwd is missing')
    const control = carrierControl(ctx)
    const result = await control.start(request)
    if (!result.ok) return fail(REDLINE_ERROR.internal, `carrier start held: ${result.cause}`)
    if (operation.titleStatus === 'pending') {
      operation = await store.mutate(operationId, current => setTitleStatus(current, result.titleStatus))
    }
    if (operation.taskState === 'creating') operation = await advanceCarrierStore(store, operationId, 'created')
    if (operation.taskState === 'created') operation = await advanceCarrierStore(store, operationId, 'prompted')
    if (operation.taskState === 'prompted') operation = await advanceCarrierStore(store, operationId, 'running')
    const owned = control.handles.get(operation.carrierId)?.agent
      ?? (ctx.get('agents') as { get?: (id: string) => { whenIdle?(): Promise<void> } | undefined } | undefined)?.get?.(operation.carrierId)
    if (owned !== undefined) {
      void runCarrierToReturn(ctx, operationId, owned, store, control)
        .catch((error: unknown) => { ctx.logger.warn('dsh-context-redline: carrier return failed (' + messageOf(error) + ')') })
    }
    return redlineOk({
      operationId,
      carrierId: operation.carrierId,
      label: operation.plannedTitle,
      prompt: input.deliveryContent,
      carriedSeqs,
      started: { sessionId: operation.carrierId, mode: result.mode, messageId: result.messageId },
      via: 'ordinary-session',
    })
  })
}

/**
 * M5-13 的分母：这台机器允许几个团队成员（`src/shared/redline-capacity.ts`）。
 *
 * **只读、且不做任何写入**：从活服务上防御性读 `config.maxMembers`（TS-private 的普通属性），
 * 读不到就如实答 `{known:false,max:null}` —— 界面那时只写 `活跃 N`，**绝不编一个分母**
 * （库默认是 16、本机 profile 配的是 8，写死哪个都会在另一种部署上变成假话，`docs/01` F31）。
 */
export const readCapacity: RedlineOpHandler = ({ ctx }) =>
  Promise.resolve(redlineOk(capacityFromService(ctx.get('agentTeams'))))

// ── G3 · 主会话无痛换气（long-run session handoff）─────────────────────────
//
// A supervised L2 conversation eventually fills its context window. A long run
// is better served by a clean command session that continues the SAME run:
// same `runId`, same worktree, same ledger, same checkpoints and DONE rows.
// This op starts one zero-history session bound to the existing run and then
// hands the binding over:
//
//   · it NEVER creates a worktree (`dshWorktree` is absent) and never calls
//     `prepareGuardRun`, so the run directory and the ledger are untouched;
//   · the new session's first message is the cold-start three-step pointer
//     (`docs/25` §4 S6), not a replay of the original task;
//   · `attachSupervisor` inside `control.start` re-points `run.json.sessionId`
//     at the new session, which is what makes the OLD session lose ownership;
//   · the old session's attachment is detached and its host goal paused, so no
//     second supervisor keeps driving the same ledger.

/** The deterministic id of the clean session one handoff creates. */
export function breatheSessionId(runId: string, sessionId: string): string {
  return `session-breathe-${stableFingerprint(`${runId}\u0000${sessionId}`).slice(0, 24)}`
}

/** The cold-start three-step pointer the new command session receives first. */
export function breathePointerText(input: {
  readonly runId: string
  readonly runDir: string
  readonly done: number
  readonly total: number
  readonly currentTaskId?: string
  readonly currentTitle?: string
  readonly worktreePath?: string
}): string {
  const current = input.currentTaskId === undefined
    ? '当前任务：无（全部 DONE 或已阻塞）'
    : `当前任务：${input.currentTaskId}${input.currentTitle === undefined ? '' : ` | ${input.currentTitle}`}`
  return [
    '【督导换气 · 冷启三步】',
    `runId：${input.runId}${input.worktreePath === undefined ? '' : `；工作树：${input.worktreePath}`}`,
    `进度：${input.done}/${input.total}；${current}`,
    '旧的指挥会话已解绑；台账、已 DONE 的任务与检查点全部保留，不要新建第二个 worktree。',
    `① 读 ${input.runDir}/tasks.json（唯一真相源）；`,
    '② 读域 A 的 docs/<topic>/index.md（存在就读；不存在即按不存在继续）；',
    `③ 读 ${input.runDir}/tasks/<ID>/notes.md 与 evidence/<topic>/<ID>/summary.md（当前任务用实际 ID）。`,
    '恢复后直接从当前任务继续；不要重做 DONE 任务，也不要重建工作树。',
  ].join('\n')
}

/** The session controller this handoff drives (injectable for tests). */
interface BreatheControlFace {
  start(request: CarrierSessionRequest): Promise<{ readonly ok: boolean; readonly cause?: string }>
}

/**
 * The permission preset a handoff must carry over.
 *
 * A long supervised run is often launched with `danger-full-access`; silently
 * dropping that on the new session would make every worker tool call wait for
 * an approval the human already granted. The service's `current(session)` is a
 * read-only derivation, and anything other than the one wire-legal value is
 * left to the host default.
 */
function permissionPresetOf(ctx: Context, session: unknown): 'danger-full-access' | undefined {
  const presets = ctx.get('permissionPresets') as { current?(session: unknown): unknown } | undefined
  if (typeof presets?.current !== 'function') return undefined
  try {
    return presets.current(session) === 'danger-full-access' ? 'danger-full-access' : undefined
  } catch {
    return undefined
  }
}

export interface BreatheRunDeps {
  readonly ctx: Context
  readonly sessionId: string
  readonly runId: string
  /** Test seam; production uses the shared session controller. */
  readonly control?: BreatheControlFace
}

/**
 * Stop the old command session's host goal.
 *
 * `pause` is the honest state ("this session is no longer the active command
 * seat"), and it stops the round driver without faking a block. A host without
 * `pause` falls back to `block`, whose only job here is to disarm the driver.
 */
async function pauseGoalOf(ctx: Context, agent: unknown): Promise<void> {
  const goals = ctx.get('goals') as {
    get?(target: unknown): { id?: unknown; revision?: unknown; phase?: unknown } | undefined
    pause?(target: unknown, ref: { id: string; revision: number }): unknown
    block?(target: unknown, ref: { id: string; revision: number }, reason: { code: string; message: string }): unknown
  } | undefined
  let view: { id?: unknown; revision?: unknown; phase?: unknown } | undefined
  try { view = goals?.get?.(agent) } catch { return }
  if (view === undefined || typeof view.id !== 'string' || typeof view.revision !== 'number') return
  const ref = { id: view.id, revision: view.revision }
  try {
    if (typeof goals?.pause === 'function') {
      await goals.pause(agent, ref)
      return
    }
  } catch {
    /* fall through to block: a paused host is not a failed handoff */
  }
  try {
    if (view.phase !== 'paused' && typeof goals?.block === 'function') {
      await goals.block(agent, ref, { code: 'SESSION_BREATHED', message: '会话已换气到新的指挥会话' })
    }
  } catch {
    /* the new session already owns the run; a stale goal must not fail the op */
  }
}

/**
 * Start a clean command session for one existing run and hand the binding over.
 *
 * Exported so the host wiring stays one line and the whole handoff can be
 * tested with a fake controller (no real session is created by the test).
 */
export async function breatheSupervisorRun(deps: BreatheRunDeps): Promise<RedlineEnvelope<unknown>> {
  const { ctx, sessionId, runId } = deps
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as { get?(id: string): CarrierSourceAgentFace | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const { store, root } = await guardStoreFor(ctx, cwd, runId)
  const meta = await store.readMeta()
  const state = await store.readState()
  if (meta === null || state === null) return fail(REDLINE_ERROR.badRequest, 'run ledger is missing')
  const previousSessionId = meta.sessionId
  const targetId = breatheSessionId(runId, sessionId)
  // A double click (or a retried request) after a successful handoff: the run is
  // already bound to the session this very call would create, so return it and
  // create nothing. This is the worktree idempotency the UI relies on.
  if (meta.sessionId === targetId) return redlineOk({ sessionId: targetId, runId, reused: true })
  const owner = await ownershipGate(store, sessionId)
  if (owner !== null) return owner
  if (state.status !== 'active' || state.goalBlocked !== undefined) {
    return fail(REDLINE_ERROR.badRequest, '只有进行中的督导运行可以换气')
  }
  const config = confirmedConfigOf(ctx, agent)
  if (config === null) return fail(REDLINE_ERROR.internal, 'source session configuration is incomplete')
  const supervised = resolveSupervisedConfig(ctx, config)
  const source = await resolveAnchorSource(ctx, sessionId)
  if (!source.ok) return source.envelope
  const recordedWorktree = state.worktree.enabled && typeof state.worktree.path === 'string' && state.worktree.path !== ''
    ? state.worktree.path
    : undefined
  const runCwd = recordedWorktree ?? cwd
  // A missing/foreign checkout is refused instead of silently handoff-ing the
  // run back into the source repository (that would reopen the R1 defect).
  if (recordedWorktree !== undefined) {
    const usability = await checkoutUsability(headerCwd, recordedWorktree)
    if (usability !== 'ok') {
      return fail(REDLINE_ERROR.badRequest, 'the run worktree is missing or belongs to another repository')
    }
  }
  const done = state.tasks.filter(task => task.status === 'DONE').length
  const current = state.tasks.find(task => state.activeTaskIds.includes(task.id))
    ?? state.tasks.find(task => task.status === 'IN_PROGRESS')
  const runLabel = runDirLabel(meta.storageMode ?? 'legacy-docs', root, runId)
  const promptText = breathePointerText({
    runId,
    runDir: runLabel,
    done,
    total: state.tasks.length,
    ...(current === undefined ? {} : { currentTaskId: current.id, currentTitle: current.title }),
    ...(recordedWorktree === undefined ? {} : { worktreePath: recordedWorktree }),
  })
  const fingerprint = stableFingerprint(`${runId}\u0000${sessionId}`)
  const permissionPreset = permissionPresetOf(ctx, agent.session)
  const request: CarrierSessionRequest = {
    carrierId: targetId,
    cwd: runCwd,
    ...(headerCwd === runCwd ? {} : { projectCwd: headerCwd }),
    workspaceId: source.source.workspaceId,
    title: `换气 · ${runId}`,
    agentPreset: supervised.config.agentPreset,
    agentOptions: {
      provider: supervised.config.provider,
      model: supervised.config.model,
      ...(supervised.config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: supervised.config.reasoningEffort }),
    },
    ...(permissionPreset === undefined ? {} : { permissionPreset }),
    promptRequestId: `breathe-prompt-${fingerprint.slice(24, 48)}`,
    promptText,
    runtimeAnchor: anchorCardText(state),
    guardTier: 'supervised',
    guardRunId: runId,
  }
  const control = deps.control ?? carrierControl(ctx)
  /**
   * Undo half a handoff.
   *
   * `control.start` mounts the supervisor inside its creation `setup`, which
   * writes `run.json.sessionId` BEFORE the session is moved/prompted. If a
   * later step fails, the binding must go back to the old seat (and the
   * half-mounted target must be forgotten), or the old session would lose its
   * card while the idempotency check would hand a half-built session out as a
   * successful retry.
   */
  const restoreBinding = async (): Promise<void> => {
    const current = await store.readMeta().catch(() => null)
    if (current === null || current.sessionId !== targetId) return
    await store.updateMeta(meta => ({ ...meta, sessionId: previousSessionId, updatedAt: Date.now() }))
      .catch(() => undefined)
    forgetSessionAttachments(targetId)
  }
  let started: { readonly ok: boolean; readonly cause?: string }
  try {
    started = await control.start(request)
  } catch (error) {
    await restoreBinding()
    return fail(REDLINE_ERROR.internal, `breathe session creation failed: ${messageOf(error)}`)
  }
  if (!started.ok) {
    await restoreBinding()
    return fail(REDLINE_ERROR.internal, `breathe session creation held: ${started.cause ?? 'unknown'}`)
  }
  // The binding is the whole handoff: write it even on a host whose attach would
  // have skipped `updateMeta`, and never touch `tasks.json`.
  await store.updateMeta(currentMeta => currentMeta.sessionId === targetId
    ? currentMeta
    : { ...currentMeta, sessionId: targetId, updatedAt: Date.now() })
  // Release the old seat: its listeners must stop judging, and its host goal must
  // stop driving rounds, or two supervisors would race the same ledger.
  // Drop every live attachment of the old session (L2 guard + bypass). The run
  // now belongs to the new session; leaving listeners behind would let two
  // auditors race the same ledger.
  forgetSessionAttachments(sessionId)
  await pauseGoalOf(ctx, agent)
  // 绑定只有 `run.json.sessionId` 一份（`docs/26` §十九 G17）：上面那次 `updateMeta`
  // 已经把运行移到新会话，旧会话下次 `guard.supervisor` 反查时自然读不到它 ——
  // 不需要再维护一个会与台账打架的单槽索引。
  return redlineOk({ sessionId: targetId, runId, reused: false })
}

/** `guard.breathe`:换气到一个干净的新指挥会话，保留 runId、工作树与台账。 */
export const breatheSupervisor: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  return await withSessionLock(sessionId, async () => await breatheSupervisorRun({ ctx, sessionId, runId }))
}

/** 发起会话此刻用的模型；读不到就是 `undefined`，绝不是一个猜出来的默认值。 */
export interface CarrierSessionModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/**
 * 发起会话此刻的模型（`docs/26` §二十 E5/E11）。
 *
 * 读法与 `anchor.start` 继承模型的读法是**同一份事实**（`confirmedConfigOf`）：卡片预选
 * 的模型必须就是发车会继承的那个，否则"卡片上写 A、运行在 B"只有跑起来才会被发现。
 *
 * 三条都不报错，只是"给不出这个键"：没有 sessionId（旧客户端）、会话没有活跃 agent
 * （重启/标签关了）、会话配置不全。这份信息是**预选的便利**，不是模型目录的前置条件 ——
 * 为了它把整个目录弄丢，等于让人连"手动选"都选不了。
 *
 * `not-specified` 是 `confirmedConfigOf` 的哨兵（"会话没显式指定等级"），不是等级本身：
 * 它绝不能被当成一个 effort 发给宿主。
 */
function sessionModelOf(ctx: Context, sessionId: string | null): CarrierSessionModel | undefined {
  if (sessionId === null) return undefined
  const agents = ctx.get('agents') as { get?: (id: string) => CarrierSourceAgentFace | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  if (agent === undefined) return undefined
  const config = confirmedConfigOf(ctx, agent)
  if (config === null) return undefined
  const effort = config.reasoningEffort
  return {
    provider: config.provider,
    model: config.model,
    ...(effort.startsWith('not-') ? {} : { reasoningEffort: effort }),
  }
}

/** Read the live model catalog without changing any session or global default. */
export const readCarrierModels: RedlineOpHandler = async ({ ctx, call }) => {
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
  const groups = await Promise.all(llm.listProviders().map(async (provider) => {
    let listed: readonly { readonly id: string; readonly name: string }[]
    try { listed = await llm.listModels(provider.id) } catch { return [] }
    return await Promise.all(listed.map(async (model) => {
      let reasoning: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>['reasoning']
      try { reasoning = (await llm.resolveModelInfo(provider.id, model.id)).reasoning } catch { reasoning = undefined }
      return {
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        modelName: model.name,
        efforts: reasoning?.efforts ?? [],
        ...(reasoning?.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      }
    }))
  }))
  // 只在真的读到时才加这个键：不带 sessionId 的旧客户端拿到的是逐字不变的历史形状。
  const sessionModel = sessionModelOf(ctx, sessionIdOf(call))
  return redlineOk({
    models: groups.flat(),
    ...(sessionModel === undefined ? {} : { sessionModel }),
  })
}

/** Ordinary carrier sessions opened from one source session, from our strict operation ledger. */
export const readCarriers: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const store = createRedlineCarrierStore(ctx)
  const rows: { id: string; label: string; mode: 'continuable'; createdAt: number; via: 'ordinary-session' }[] = []
  for (const opId of await store.listOperationIds()) {
    const read = await store.read(opId)
    if (!read.ok || read.operation.mainSessionId !== sessionId
      || read.operation.taskState === 'previewed' || read.operation.taskState === 'authorized'
      || read.operation.taskState === 'creating') continue
    rows.push({
      id: read.operation.carrierId,
      label: read.operation.titleStatus === 'failed'
        ? `${read.operation.plannedTitle}（命名失败；左侧可能显示默认标题）`
        : read.operation.plannedTitle,
      mode: 'continuable',
      createdAt: Date.parse(read.operation.authorization?.userConfirmedAt ?? '') || 0,
      via: 'ordinary-session',
    })
  }
  rows.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
  return redlineOk({ rows })
}

/**
 * 我们自己那本"来源台账"（M5-12）。**只读**，只碰我们自己的数据目录。
 *
 * 三种诚实态（`src/shared/redline-origins.ts` 的注释里有完整理由）：
 * `{records: [...]}` = 台账可读 · `{records: []}` = 确实没在这条会话里开过 ·
 * `{records: null, error: <码>}` = **台账读不出来**（界面必须说"来源未知"，不许说"没记录"）。
 */
export const readOrigins: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const dir = dataDirOf(ctx)
  if (dir === null) return fail(REDLINE_ERROR.internal, 'the harness home is not available')
  let raw: string | null = null
  try {
    raw = await readFile(join(dir, originsFileName(sessionId)), 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : String(error))
    }
  }
  const parsed = parseOrigins(raw, sessionId)
  if (!parsed.ok) return redlineOk({ records: null, error: parsed.code })
  return redlineOk({ records: parsed.records })
}

/** Pure durable carrier-operation state and result attribution. No I/O, no node:* imports. */

import { isGuardTier, type GuardTier } from './redline-guard-tier'

export const CARRIER_LEDGER_SCHEMA_VERSION = 1

/** Runtime-context identity used when the anchor is delivered as a per-request rule. */
export const RUNTIME_ANCHOR_NAME = 'dsh-context-redline:anchor'
/** Place the rule after every standard runtime context (joined ascending). */
export const RUNTIME_ANCHOR_ORDER = 10000

export type CarrierTaskState =
  | 'previewed' | 'authorized' | 'creating' | 'created' | 'prompted'
  | 'running' | 'waiting-user' | 'completed' | 'failed' | 'cancelled'
export type CarrierTitleStatus = 'pending' | 'succeeded' | 'failed'
export type CarrierReturnState = 'not-prepared' | 'pending-send' | 'sending' | 'uncertain' | 'accepted' | 'failed'
export type CarrierTurnEndReason = 'completed' | 'blocked' | 'interrupted' | 'error' | 'aborted' | 'cancelled' | 'max-tokens' | 'forked'

export interface CarrierConfirmedConfig {
  readonly agentPreset: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
  readonly inheritedFrom: string
}

/**
 * 一条来源在**这次投递**里的最终去向（`docs/16` §4.1/§6.4 的条目级审计）。
 *
 * 为什么必须冻结它：确认之后，台账只留下"最终正文 + 指纹"，于是"某一条为什么没进新会话"
 * 只能去翻会过期、会被清除的本地决定文件。有了这份快照，事后可以只凭台账逐条回答
 * "带上了 / 被人工改了 / 被删了 / 被体检裁剪了（理由是什么）"。
 *
 * ⚠️ 只存**身份 + 动作 + 理由**，不存正文：正文已经在 deliveryContent 里，
 *    多存一份既没必要，也会把审计字段变成第二个正文来源。
 */
export interface CarrierDecisionSnapshotEntry {
  readonly key: string
  readonly action: 'keep' | 'edited' | 'deleted' | 'trimmed'
  readonly reason?: string
}

export interface CarrierExecutionInput {
  readonly deliveryContent: string
  readonly contentFingerprint: string
  readonly workspaceId: string
  /** Exact canonical workspace path frozen with the execution input. */
  readonly cwd?: string
  readonly confirmedConfig: CarrierConfirmedConfig
  /** Source-session config used only if automatic return must cold-resume that source. */
  readonly returnConfig?: CarrierConfirmedConfig
  readonly returnConfigFingerprint?: string
  /** Opt-in runtime rule: provided to every model request instead of the first message. */
  readonly runtimeAnchor?: string
  readonly runtimeAnchorFingerprint?: string
  /**
   * 护栏档位（docs/21 §4.1）：none = 纯净新会话，side-eval/supervised = 带规则护航。
   * 可选：没有档位概念之前落盘的旧台账不带这个字段，必须原样可读。
   * 一旦冻结就必须与 `runtimeAnchor` 的注册一致，恢复路径只重放这份台账。
   */
  readonly guardTier?: GuardTier
  /**
   * 迁移路径选到 L2 时要挂载的督导 run id（`docs/21` §4.11.1）。
   * 与 guardTier 同源冻结：恢复只重放台账，丢了它就等于把 L2 降级成一次普通迁移。
   */
  readonly guardRunId?: string
  /**
   * 会话 header 记录的项目根（工作树 run 的源项目，`docs/23` §4.4.3）。
   * ⚠️ 可选：没有 DSH 工作树之前落盘的旧台账不带这个字段，必须原样可读。
   */
  readonly projectCwd?: string
  /**
   * 冻结的 DSH 工作树意图（存在时恢复路径也要重放它，`docs/23` §4.4.3）。
   * 幂等地重放：`control.start` 先查台账/会话日志，绝不二次建树。
   */
  readonly dshWorktree?: { readonly name?: string; readonly from?: string }
  /**
   * 本次授权所审的**体检决定**版本（`docs/19` §6.4）。
   * ⚠️ 可选：没有这项功能之前落盘的旧 ledger 不带这个字段，必须原样可读、原样恢复。
   * 恢复只重放这份 `executionInput`，**绝不重跑诊断**。
   */
  readonly diagnosticRevision?: string
  /**
   * 这次投递的**逐条决策快照**（可选，旧台账没有它）。
   * 顺序 = manifest 的稳定顺序；内容被改会被 `decisionSnapshotFingerprint` 抓出来。
   */
  readonly decisionSnapshot?: readonly CarrierDecisionSnapshotEntry[]
  /** 上面那份快照的确定性指纹；两者必须同时存在或同时缺席。 */
  readonly decisionSnapshotFingerprint?: string
  readonly attachments: readonly { readonly id: string; readonly fingerprint: string }[]
}

export interface CarrierAuthorization {
  readonly userConfirmedAt: string
  readonly manifestFingerprint: string
  readonly configFingerprint: string
  readonly sourceSessionId: string
  readonly returnSessionId: string
}

export interface CarrierPreviewInput {
  readonly opId: string
  readonly carrierId: string
  readonly mainSessionId: string
  readonly plannedTitle: string
  readonly surfaceAsOfSeq: number
  readonly surfaceFingerprint: string
  readonly manifestFingerprint: string
  readonly promptRequestId: string
  readonly returnRequestId: string
  readonly previewExecutionInput?: CarrierExecutionInput
  readonly previewDraftRevision?: string
  /** 预览时所审的体检决定版本；无有效决定时为 `''`。 */
  readonly previewDiagnosticRevision?: string
}

export interface CarrierOperation extends CarrierPreviewInput {
  readonly schemaVersion: typeof CARRIER_LEDGER_SCHEMA_VERSION
  readonly revision: number
  readonly taskState: CarrierTaskState
  readonly titleStatus: CarrierTitleStatus
  readonly returnState: CarrierReturnState
  /** Previewed bytes/config kept durable before confirmation; never executed until copied by authorizeCarrier. */
  readonly previewExecutionInput?: CarrierExecutionInput
  /** Exact local draft version included in this preview. */
  readonly previewDraftRevision?: string
  readonly authorization?: CarrierAuthorization
  readonly executionInput?: CarrierExecutionInput
  readonly promptMessageId?: string
  readonly completedTurn?: number
  readonly sourceAssistantMessageId?: string
  readonly returnPayload?: string
  readonly returnPayloadFingerprint?: string
  readonly resultKind?: CarrierResult['kind']
}

export interface CarrierAttributionEvidence {
  readonly expectedPromptRequestId: string
  readonly promptRequestId: string
  readonly promptMessageId: string
  readonly claimedTurn: number
  readonly enteredTurn?: number
  readonly directClaimRequestIds: readonly string[]
  readonly turn: number
  readonly sourceAssistantMessageId?: string
  readonly visibleText?: string
  readonly failureCode?: string
  readonly failureMessage?: string
}

export type CarrierResult =
  | { readonly kind: 'success'; readonly completedTurn: number; readonly promptMessageId: string; readonly sourceAssistantMessageId: string; readonly payload: string }
  | { readonly kind: 'completed-no-visible-output'; readonly completedTurn: number; readonly promptMessageId: string; readonly payload: string }
  | { readonly kind: 'attribution-unknown'; readonly reason: string }
  | { readonly kind: 'blocked' | 'interrupted' | 'error' | 'aborted' | 'max-tokens' | 'forked' | 'cancelled'; readonly failureCode?: string; readonly failureMessage?: string; readonly completedTurn?: number; readonly promptMessageId?: string; readonly payload?: string }

export type ParseCarrierResult =
  | { readonly ok: true; readonly operation: CarrierOperation }
  | { readonly ok: false; readonly code: 'missing' | 'corrupt' | 'schema' | 'identity'; readonly message: string }

const TASK_TRANSITIONS: Readonly<Record<CarrierTaskState, readonly CarrierTaskState[]>> = {
  previewed: ['authorized'],
  authorized: ['creating'],
  creating: ['created'],
  created: ['prompted'],
  prompted: ['running'],
  running: ['waiting-user'],
  'waiting-user': ['running'],
  completed: [], failed: [], cancelled: [],
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function stableHash(text: string): string {
  const lanes = new Uint32Array(8)
  for (let i = 0; i < lanes.length; i += 1) lanes[i] = (0x811c9dc5 ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    for (let j = 0; j < lanes.length; j += 1) {
      const mixed = Math.imul((lanes[j] ?? 0) ^ code, 0x01000193) >>> 0
      lanes[j] = (mixed ^ (mixed >>> 13)) >>> 0
    }
  }
  return Array.from(lanes, lane => lane.toString(16).padStart(8, '0')).join('')
}

export function carrierContentFingerprint(content: string): string {
  return stableHash(content)
}

export function carrierConfigFingerprint(config: CarrierConfirmedConfig): string {
  return stableHash(JSON.stringify(config))
}

/**
 * 决策快照的确定性指纹。
 *
 * ⚠️ 逐条按固定字段顺序重建再序列化：`reason` 缺席时**不写这个键**（不是写 `undefined`），
 * 这样"内存里的快照"与"从磁盘读回来的快照"算出同一个指纹。
 */
export function carrierDecisionSnapshotFingerprint(snapshot: readonly CarrierDecisionSnapshotEntry[]): string {
  const canonical = snapshot.map(entry => ({
    key: entry.key,
    action: entry.action,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
  }))
  return stableHash(JSON.stringify(canonical))
}

function next(op: CarrierOperation, patch: Partial<CarrierOperation>): CarrierOperation {
  return deepFreeze({ ...clone(op), ...clone(patch), revision: op.revision + 1 })
}

export function createCarrierPreview(input: CarrierPreviewInput): CarrierOperation {
  for (const value of [input.opId, input.carrierId, input.mainSessionId, input.promptRequestId, input.returnRequestId]) {
    if (value.trim() === '') throw new Error('carrier identities must be non-empty')
  }
  return deepFreeze({
    schemaVersion: CARRIER_LEDGER_SCHEMA_VERSION,
    revision: 1,
    ...clone(input),
    taskState: 'previewed',
    titleStatus: 'pending',
    returnState: 'not-prepared',
  })
}

export function authorizeCarrier(
  op: CarrierOperation,
  authorization: CarrierAuthorization,
  executionInput: CarrierExecutionInput,
): CarrierOperation {
  if (op.taskState !== 'previewed') throw new Error('invalid transition: carrier is not previewed')
  if (authorization.sourceSessionId !== op.mainSessionId || authorization.returnSessionId !== op.mainSessionId) {
    throw new Error('authorization session identity mismatch')
  }
  if (authorization.manifestFingerprint !== op.manifestFingerprint) throw new Error('authorization manifest mismatch')
  if (executionInput.deliveryContent === '' || executionInput.contentFingerprint !== carrierContentFingerprint(executionInput.deliveryContent)) {
    throw new Error('execution input content fingerprint mismatch')
  }
  if (authorization.configFingerprint !== carrierConfigFingerprint(executionInput.confirmedConfig)) {
    throw new Error('execution input config fingerprint mismatch')
  }
  if (executionInput.attachments.length !== 0) throw new Error('attachments are unsupported by carrier v1')
  return next(op, {
    taskState: 'authorized',
    authorization: deepFreeze(clone(authorization)),
    executionInput: deepFreeze(clone(executionInput)),
  })
}

export function transitionCarrierTask(op: CarrierOperation, target: CarrierTaskState): CarrierOperation {
  if (op.taskState === 'completed' || op.taskState === 'failed' || op.taskState === 'cancelled') throw new Error('terminal carrier cannot transition')
  if (target === 'completed' || target === 'failed' || target === 'cancelled') throw new Error('atomic result freeze is required for a terminal state')
  if (target !== 'authorized' && (op.authorization === undefined || op.executionInput === undefined)) {
    throw new Error('authorization and execution input are required')
  }
  if (!TASK_TRANSITIONS[op.taskState].includes(target)) throw new Error(`invalid transition: ${op.taskState} -> ${target}`)
  return next(op, { taskState: target })
}

export function setTitleStatus(op: CarrierOperation, status: Exclude<CarrierTitleStatus, 'pending'>): CarrierOperation {
  if (op.titleStatus !== 'pending') throw new Error('terminal title status cannot change')
  return next(op, { titleStatus: status })
}

const RETURN_TRANSITIONS: Readonly<Record<CarrierReturnState, readonly CarrierReturnState[]>> = {
  'not-prepared': [],
  'pending-send': ['sending', 'failed'],
  sending: ['accepted', 'uncertain', 'failed'],
  uncertain: ['sending', 'accepted', 'failed'],
  accepted: [],
  failed: [],
}

export function transitionCarrierReturn(op: CarrierOperation, target: CarrierReturnState): CarrierOperation {
  if (!RETURN_TRANSITIONS[op.returnState].includes(target)) {
    throw new Error(`invalid return transition: ${op.returnState} -> ${target}`)
  }
  if (op.returnPayload === undefined || op.returnPayloadFingerprint === undefined) {
    throw new Error('return payload is not frozen')
  }
  return next(op, { returnState: target })
}

export function retryDecision(state: 'exists' | 'absent' | 'unknown'):
  | { readonly action: 'accept'; readonly resend: false }
  | { readonly action: 'resend-original'; readonly resend: true }
  | { readonly action: 'wait'; readonly resend: false } {
  if (state === 'exists') return { action: 'accept', resend: false }
  if (state === 'absent') return { action: 'resend-original', resend: true }
  return { action: 'wait', resend: false }
}

export function carrierFileName(opId: string): string {
  const readable = opId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
  return `redline-carrier-${readable}-${stableHash(opId).slice(0, 16)}.json`
}

export function serializeCarrierOperation(op: CarrierOperation): string {
  return `${JSON.stringify(op, null, 2)}\n`
}

function isString(value: unknown): value is string { return typeof value === 'string' && value !== '' }
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function validConfig(value: unknown): value is CarrierConfirmedConfig {
  const config = record(value)
  return config !== null && isString(config.agentPreset) && isString(config.provider) && isString(config.model)
    && isString(config.reasoningEffort) && isString(config.inheritedFrom)
}

function validExecutionInput(value: unknown, configFingerprint?: unknown): value is CarrierExecutionInput {
  const input = record(value)
  if (input === null || !validConfig(input.confirmedConfig) || !isString(input.deliveryContent) || !isString(input.contentFingerprint)
    || !isString(input.workspaceId) || !Array.isArray(input.attachments) || input.attachments.length !== 0) return false
  if (input.contentFingerprint !== carrierContentFingerprint(input.deliveryContent)) return false
  // 体检决定版本是**可选**字段：旧 ledger 没有它，必须继续可读；有它时必须是字符串。
  // ⚠️ 空串是合法值（"本次预览没有任何有效决定"），所以这里不能用 `isString`（它拒绝空串）。
  if (input.diagnosticRevision !== undefined && typeof input.diagnosticRevision !== 'string') return false
  // 决策快照同样是可选字段；有就必须自洽（逐条形状 + 指纹逐字对上），否则按损坏拒绝。
  if (input.decisionSnapshot !== undefined) {
    if (!Array.isArray(input.decisionSnapshot)) return false
    for (const entry of input.decisionSnapshot) {
      const item = record(entry)
      if (item === null || !isString(item.key)) return false
      if (item.action !== 'keep' && item.action !== 'edited' && item.action !== 'deleted' && item.action !== 'trimmed') return false
      if (item.reason !== undefined && typeof item.reason !== 'string') return false
    }
    if (!isString(input.decisionSnapshotFingerprint)) return false
    const snapshot = input.decisionSnapshot as readonly CarrierDecisionSnapshotEntry[]
    if (input.decisionSnapshotFingerprint !== carrierDecisionSnapshotFingerprint(snapshot)) return false
  } else if (input.decisionSnapshotFingerprint !== undefined) {
    return false
  }
  if (input.returnConfig !== undefined && (!validConfig(input.returnConfig)
    || input.returnConfigFingerprint !== carrierConfigFingerprint(input.returnConfig))) return false
  if (input.runtimeAnchor !== undefined
    && (!isString(input.runtimeAnchor) || input.runtimeAnchorFingerprint !== carrierContentFingerprint(input.runtimeAnchor))) return false
  // 可选且必须是我们唯一那套词表：非法档位是损坏，不是“当成 L0”。
  if (input.guardTier !== undefined && !isGuardTier(input.guardTier)) return false
  // A run id becomes a path segment on replay, so a ledger must not smuggle an
  // empty value, a separator or a control character through the optional field.
  // The authoritative spelling is `SAFE_RUN_ID` (host side); this is only the
  // corruption guard that keeps a replayed request from escaping a directory.
  if (input.guardRunId !== undefined
    && (typeof input.guardRunId !== 'string'
      || input.guardRunId.trim() === ''
      || input.guardRunId.length > 50
      || /[\\/\u0000-\u001f]/.test(input.guardRunId))) return false
  return configFingerprint === undefined || configFingerprint === carrierConfigFingerprint(input.confirmedConfig)
}

export function parseCarrierOperation(raw: string | null | undefined, expectedOpId?: string): ParseCarrierResult {
  if (raw === null || raw === undefined) return { ok: false, code: 'missing', message: 'carrier operation is missing' }
  if (raw.trim() === '') return { ok: false, code: 'corrupt', message: 'carrier operation is empty' }
  let value: unknown
  try { value = JSON.parse(raw) } catch { return { ok: false, code: 'corrupt', message: 'carrier operation is not valid JSON' } }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'corrupt', message: 'carrier operation is not an object' }
  const op = value as Partial<CarrierOperation>
  if (op.schemaVersion !== CARRIER_LEDGER_SCHEMA_VERSION) return { ok: false, code: 'schema', message: 'unsupported carrier schema' }
  if (!isString(op.opId) || !isString(op.carrierId) || !isString(op.mainSessionId)) return { ok: false, code: 'corrupt', message: 'carrier identities are invalid' }
  if (expectedOpId !== undefined && op.opId !== expectedOpId) return { ok: false, code: 'identity', message: 'carrier op identity mismatch' }
  if (!isString(op.promptRequestId) || !isString(op.returnRequestId) || !isString(op.plannedTitle)) return { ok: false, code: 'corrupt', message: 'carrier fields are incomplete' }
  if (typeof op.revision !== 'number' || !Number.isSafeInteger(op.revision) || op.revision < 1) return { ok: false, code: 'corrupt', message: 'carrier revision is invalid' }
  if (!Object.hasOwn(TASK_TRANSITIONS, String(op.taskState))) return { ok: false, code: 'corrupt', message: 'carrier task state is invalid' }
  const terminal = op.taskState === 'completed' || op.taskState === 'failed' || op.taskState === 'cancelled'
  if (terminal && (!isString(op.returnPayload) || !isString(op.returnPayloadFingerprint) || op.returnState === 'not-prepared')) {
    return { ok: false, code: 'corrupt', message: 'terminal carrier is missing its atomic return payload' }
  }
  if (terminal && op.returnPayloadFingerprint !== carrierContentFingerprint(op.returnPayload ?? '')) {
    return { ok: false, code: 'corrupt', message: 'terminal carrier return payload fingerprint mismatch' }
  }
  if (op.previewExecutionInput !== undefined && !validExecutionInput(op.previewExecutionInput)) {
    return { ok: false, code: 'corrupt', message: 'carrier preview execution input failed fingerprint validation' }
  }
  if (op.taskState !== 'previewed') {
    const authorization = record(op.authorization)
    if (authorization === null || !isString(authorization.userConfirmedAt)
      || authorization.sourceSessionId !== op.mainSessionId || authorization.returnSessionId !== op.mainSessionId
      || authorization.manifestFingerprint !== op.manifestFingerprint
      || !isString(authorization.configFingerprint)
      || !validExecutionInput(op.executionInput, authorization.configFingerprint)) {
      return { ok: false, code: 'corrupt', message: 'authorized carrier input failed integrity validation' }
    }
  }
  return { ok: true, operation: deepFreeze(op as CarrierOperation) }
}

export function classifyCarrierResult(reason: CarrierTurnEndReason, evidence: CarrierAttributionEvidence): CarrierResult {
  if (evidence.expectedPromptRequestId !== evidence.promptRequestId) return { kind: 'attribution-unknown', reason: 'request-mismatch' }
  if (evidence.directClaimRequestIds.filter(id => id === evidence.expectedPromptRequestId).length !== 1
    || evidence.directClaimRequestIds.length !== 1) return { kind: 'attribution-unknown', reason: 'multiple-direct-claims' }
  if (evidence.claimedTurn !== evidence.turn) return { kind: 'attribution-unknown', reason: 'message-not-claimed' }
  if (reason === 'completed') {
    if (evidence.enteredTurn !== evidence.turn) return { kind: 'attribution-unknown', reason: 'message-not-entered' }
    if (evidence.sourceAssistantMessageId === undefined || evidence.visibleText === undefined || evidence.visibleText === '') {
      return { kind: 'completed-no-visible-output', completedTurn: evidence.turn, promptMessageId: evidence.promptMessageId, payload: '[上下文批改] 任务已完成，但没有可回传的可见正文。' }
    }
    return {
      kind: 'success', completedTurn: evidence.turn, promptMessageId: evidence.promptMessageId,
      sourceAssistantMessageId: evidence.sourceAssistantMessageId, payload: evidence.visibleText,
    }
  }
  return {
    kind: reason,
    completedTurn: evidence.turn,
    promptMessageId: evidence.promptMessageId,
    ...(evidence.failureCode === undefined ? {} : { failureCode: evidence.failureCode }),
    ...(evidence.failureMessage === undefined ? {} : { failureMessage: evidence.failureMessage }),
  }
}

function fixedFailurePayload(result: Exclude<CarrierResult, { kind: 'success' | 'completed-no-visible-output' | 'attribution-unknown' }>): string {
  const code = result.failureCode ?? `carrier/${result.kind}`
  const message = result.failureMessage ?? result.kind
  return `[上下文批改] 承载任务未成功完成（${code}）：${message}`
}

export function bindCarrierResult(op: CarrierOperation, result: CarrierResult): CarrierOperation {
  if (op.taskState === 'waiting-user') throw new Error('waiting-user is nonterminal and cannot freeze a final result')
  if (op.taskState !== 'running') throw new Error('terminal result is already frozen or carrier is not running')
  if (result.kind === 'attribution-unknown' || result.kind === 'forked') throw new Error('result attribution is unconfirmed; hold instead of fabricating a terminal')
  const success = result.kind === 'success' || result.kind === 'completed-no-visible-output'
  const payload = success ? result.payload : fixedFailurePayload(result)
  const taskState: CarrierTaskState = success ? 'completed' : result.kind === 'cancelled' ? 'cancelled' : 'failed'
  return next(op, {
    taskState,
    returnState: 'pending-send',
    resultKind: result.kind,
    promptMessageId: result.promptMessageId,
    completedTurn: result.completedTurn,
    ...(result.kind === 'success' ? { sourceAssistantMessageId: result.sourceAssistantMessageId } : {}),
    returnPayload: payload,
    returnPayloadFingerprint: stableHash(payload),
  })
}

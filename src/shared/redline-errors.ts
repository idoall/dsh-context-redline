/**
 * The stable error-code table shared by BOTH halves — the plugin's outward
 * contract.
 *
 * Why a frozen table instead of ad-hoc strings: the client maps a code to the
 * localized human wording, and the tests assert the code (never the
 * message). A code that changes shape silently turns "这一条改不了，因为…" into
 * a raw provider error, which is exactly the failure this project exists to
 * avoid.
 *
 * The `redline/` prefix keeps these out of any host or upstream namespace.
 */

/** Every code the channel can answer with. */
export const REDLINE_ERROR = {
  /** The body was not JSON, or lacked a usable `op`/`sessionId`. */
  badRequest: 'redline/bad-request',
  /** The op is not in the channel's table (an older client, or a typo). */
  unknownOp: 'redline/unknown-op',
  /** The target session has no live Agent in this process (`docs/01` F9). */
  notLive: 'redline/not-live',
  /** The session has an open turn: edits must land on a turn boundary (`docs/01` F8). */
  turnOpen: 'redline/turn-open',
  /** No local draft exists for that seq. */
  noDraft: 'redline/no-draft',
  /** The draft is identical to the version already in effect. */
  noChange: 'redline/no-change',
  /** The draft empties both the visible text and the thinking text. */
  emptyContent: 'redline/empty-content',
  /** 首条任务是人写的，空的不能开子会话（M5-04：不产生任何 AI 生成内容）。 */
  emptyTask: 'redline/empty-task',
  /** 规则字段或迁移锚点为空/超长：是输入问题，不是插件缺陷（不许套 bad-request 的“请报缺陷”壳子）。 */
  anchorInvalid: 'redline/anchor-invalid',
  /**
   * 显式选了 L1（`guardTier: 'side-eval'`）想新建会话。**这是产品决定，不是缺陷，也不是参数笔误**：
   * 该档位唯一的特征（旁路观察器）已删除，名字也不再承诺它，所以它停止新建，只保留旧卡加载
   * 与冷启恢复。界面按这个码显示「请改用 L0 或 L2」，因此不能套 bad-request 的“请报缺陷”壳子。
   */
  l1Retired: 'redline/l1-retired',
  /** 这台运行时没有可用的子会话服务：别装作能开，如实说"只能人工搬运"。 */
  noSubagents: 'redline/no-subagents',
  /** A child provider returned without the child identity required to prove creation. */
  childStartUnconfirmed: 'redline/child-start-unconfirmed',
  /** Official and bare child creation both failed; no child was reported as started. */
  childStartFailed: 'redline/child-start-failed',
  /** Drafts changed after the user reviewed the confirmation; they must review again. */
  draftsChanged: 'redline/drafts-changed',
  /** `assistant/message` cannot be rewritten on this platform (`docs/01` F7.2). */
  assistantImmutable: 'redline/assistant-immutable',
  /** The target is no longer a surface node (it was replaced) (`docs/01` F7). */
  shadowed: 'redline/shadowed',
  /**
   * The target seq is not in this session's log at all (stale client, trimmed
   * window, wrong session). ⚠️ Distinct from {@link shadowed}: the log keeps a
   * replaced original, so "not found" and "superseded" are different facts and
   * used to be reported as the same one (Code Review P1-1).
   */
  notFound: 'redline/not-found',
  /** The draft file on disk is not readable as our format (E13: loud, never silently empty). */
  draftCorrupt: 'redline/draft-corrupt',
  /** The draft file's `schemaVersion` is not one this build understands. */
  draftSchema: 'redline/draft-schema',
  /** The origin ledger file is unreadable (deleted/corrupt/hand-edited). */
  originCorrupt: 'redline/origin-corrupt',
  /** The origin ledger's `schemaVersion` is not one this build understands. */
  originSchema: 'redline/origin-schema',
  /** A range argument was half-given or reversed. */
  badRange: 'redline/bad-range',
  /** The full text of that version cannot be read back on this platform. */
  historyUnavailable: 'redline/history-unavailable',
  /** The underlying event type has no rewrite path at all. */
  unsupportedType: 'redline/unsupported-type',
  /** An op handler threw. Never a platform code — the message carries that. */
  internal: 'redline/internal',
  /** CLIENT-SIDE: the call never produced a valid answer (offline, HTTP error, bad body). */
  transport: 'redline/transport',
  /**
   * 上下文体检（`docs/19` §6.3）的六个稳定码。它们必须彼此可分，因为界面要说清
   * "没有这项能力" / "来源变了" / "有人先写了" / "这次检查不完整" / "文件坏了" / "目标不是有效的 finding"。
   */
  /** This build/runtime cannot produce a diagnostic report at all (no query service, no live session). */
  diagnosticUnavailable: 'redline/diagnostic-unavailable',
  /** The captured surface or the local drafts moved; the reviewed report no longer describes the present. */
  diagnosticChanged: 'redline/diagnostic-changed',
  /** A concurrent decision landed first: the caller's expected revision is not current. */
  diagnosticConflict: 'redline/diagnostic-conflict',
  /** Coverage hit the fixed production limit, or identity/coverage could not be verified. No new trim is accepted. */
  diagnosticIncomplete: 'redline/diagnostic-incomplete',
  /** The decision file is unreadable, has an unknown schema/rules version, or failed identity re-proof. */
  diagnosticCorrupt: 'redline/diagnostic-corrupt',
  /** CLIENT-SIDE: `diagnostic.read` add-on fields failed shape validation; the decision file itself is not corrupt. */
  diagnosticReadInvalid: 'redline/diagnostic-read-invalid',
  /** The submitted target is not a decidable finding in this exact report (forged/foreign/stale target). */
  invalidTarget: 'redline/invalid-target',
  /** 本地合并在锁内重验时发现分支已移动或有冲突：必须重新预览，且本次零写入。 */
  conflict: 'redline/conflict',
} as const

export type RedlineErrorCode = (typeof REDLINE_ERROR)[keyof typeof REDLINE_ERROR]

/**
 * Short English wire text per code. Deliberately NOT the user-facing sentence:
 * the client owns the localized wording (`docs/03` R4.7), and a wire message
 * that reads like UI copy is how two different sentences for one condition get
 * shipped.
 */
export const REDLINE_ERROR_MESSAGE: Readonly<Record<RedlineErrorCode, string>> = {
  [REDLINE_ERROR.badRequest]: 'body is not a valid redline call',
  [REDLINE_ERROR.unknownOp]: 'unknown redline op',
  [REDLINE_ERROR.notLive]: 'session is not live in this process',
  [REDLINE_ERROR.turnOpen]: 'the session has an open turn',
  [REDLINE_ERROR.noDraft]: 'no local draft for that seq',
  [REDLINE_ERROR.noChange]: 'the draft does not change the effective text',
  [REDLINE_ERROR.emptyContent]: 'the draft has no content at all',
  [REDLINE_ERROR.emptyTask]: 'the first task must be written by the human',
  [REDLINE_ERROR.anchorInvalid]: 'the anchor fields are invalid',
  [REDLINE_ERROR.l1Retired]: 'L1 is no longer created: use "none" (L0, no guard) or "supervised" (L2, frozen card + deterministic supervision); existing L1 cards still load',
  [REDLINE_ERROR.noSubagents]: 'this runtime exposes no subagents service',
  [REDLINE_ERROR.childStartUnconfirmed]: 'the child provider did not return a child identity',
  [REDLINE_ERROR.childStartFailed]: 'the child could not be created by either available provider',
  [REDLINE_ERROR.draftsChanged]: 'the local edits changed after confirmation was prepared',
  [REDLINE_ERROR.assistantImmutable]: 'assistant/message cannot be rewritten',
  [REDLINE_ERROR.shadowed]: 'that seq is no longer a surface node',
  [REDLINE_ERROR.notFound]: 'that seq is not in this session log',
  [REDLINE_ERROR.draftCorrupt]: 'the local draft file is not readable',
  [REDLINE_ERROR.draftSchema]: 'the local draft file has an unsupported schema version',
  [REDLINE_ERROR.originCorrupt]: 'the local origin ledger is not readable',
  [REDLINE_ERROR.originSchema]: 'the local origin ledger has an unsupported schema version',
  [REDLINE_ERROR.badRange]: 'bad void range',
  [REDLINE_ERROR.historyUnavailable]: 'the full text of that version is not readable',
  [REDLINE_ERROR.unsupportedType]: 'this event type has no rewrite path',
  [REDLINE_ERROR.internal]: 'the op handler failed',
  [REDLINE_ERROR.transport]: 'the request did not reach the host',
  [REDLINE_ERROR.diagnosticUnavailable]: 'this runtime cannot run a context diagnostic',
  [REDLINE_ERROR.diagnosticChanged]: 'the source surface or the local drafts changed since this report',
  [REDLINE_ERROR.diagnosticConflict]: 'another diagnostic decision landed first',
  [REDLINE_ERROR.diagnosticIncomplete]: 'this diagnostic report is incomplete, so no new trim can be accepted',
  [REDLINE_ERROR.diagnosticCorrupt]: 'the diagnostic decision file is not readable',
  [REDLINE_ERROR.diagnosticReadInvalid]: 'the diagnostic read carries malformed add-on fields',
  [REDLINE_ERROR.invalidTarget]: 'that target is not a decidable finding in this report',
  [REDLINE_ERROR.conflict]: 'the branches moved or conflict; preview again',
}

/** Whether `code` is one of ours (used by the client to pick the R4.7 wording). */
export function isRedlineErrorCode(code: string): code is RedlineErrorCode {
  return Object.values(REDLINE_ERROR).includes(code as RedlineErrorCode)
}

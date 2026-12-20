/**
 * The on-disk contract for a Goal Supervisor run.
 *
 * One run owns one directory (`<dshHome>/dsh-context-redline/runs/<run-id>/`,
 * `<cwd>/.guard/runs/<run-id>/` or the historical `docs/guard/<run-id>/` — see
 * `run-location.ts`); `tasks.json` is the machine source of truth, `state.jsonl`
 * is append-only audit, `run.json` is the mount/mirror metadata, and `TASKS.md`
 * is a pure rendering of `tasks.json` for humans.
 *
 * Everything is `version: 1`; a future shape change must go through a
 * migration function instead of silently reinterpreting old files.
 */

import type { SupervisedHandoffTaskKind } from '../../shared/redline-action-card'
import type { GuardTier } from '../../shared/redline-guard-tier'
import type { ProgressSignals } from './progress'
import type { StopAttributionKind } from './attribution'

export const GUARD_SCHEMA_VERSION = 1 as const

export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'DONE' | 'BLOCKED'
export type ProbeResult = 'pass' | 'fail' | 'unknown'
export type Verdict = 'pass' | 'fail' | 'insufficient'
export type ProgressVerdict = 'advancing' | 'spinning' | 'scope_blocked' | 'unverifiable'
/** What the progress evaluator asked for; `unknown` means it could not answer. */
export type ProgressEvalVerdict = ProgressVerdict | 'unknown'
export type EnforcementMode = 'warn-only' | 'enforce'
export type MethodCategory = 'config' | 'reinstall' | 'rewrite' | 'probe' | 'other'

export interface Attempt {
  /** Monotonic index within the task. */
  readonly index: number
  readonly at: number
  /** Machine-computed approach signature (sha256). */
  readonly signature: string
  /** Failure-output fingerprint (sha256); absent when the attempt produced no output. */
  readonly failureFingerprint?: string
  /** Coarse label assigned by the evaluator; never free text. */
  readonly method?: MethodCategory
  readonly probeVector: Readonly<Record<string, ProbeResult>>
  /**
   * What the task judge said was missing, bounded. The progress judge reads
   * this instead of the fingerprint alone: "the same hash twice" is not the
   * same claim as "the same thing was asked for twice".
   */
  readonly reason?: string
  readonly missing?: readonly string[]
  readonly evalVerdict?: Verdict
  /** Lightweight progress evaluation triggered by three identical signatures. */
  readonly progressEval?: {
    readonly verdict: ProgressEvalVerdict
    readonly reason: string
    readonly at: number
  }
  readonly evidenceIds: readonly string[]
}

export interface EvidenceRef {
  readonly id: string
  readonly kind: 'probe' | 'command' | 'patch' | 'commit' | 'review'
  /** Relative to the run root (see `run-location.ts`). */
  readonly path: string
  readonly sha256?: string
  readonly exitCode?: number
  /** Short, redacted summary the evaluator may read instead of the full file. */
  readonly summary?: string
  readonly probeId?: string
  readonly at: number
}

/**
 * One path a rollback of a task left differing from HEAD.
 *
 * Both halves are required, and both are compared before the residue excuses a
 * path: `headBlob` proves the commit range still holds the state the rollback
 * recorded (a later DONE commit must invalidate it), `worktreeHash` proves
 * nobody wrote the path since. A bare content hash excused a genuine
 * out-of-scope deletion as soon as the worktree happened to match again.
 */
export interface RollbackResidueEntry {
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- 'absent' is a sentinel, not a sha
  readonly headBlob: string | 'absent'
  /** Content hash of the worktree file, or `'deleted'` when it is gone. */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- 'deleted' is a sentinel, not a hash
  readonly worktreeHash: string | 'deleted'
}

/**
 * One product-scenario acceptance gate (a "tooth").
 *
 * The hit-rate of "only the happy path was tested" is a ledger problem, not a
 * prompt problem: a model can write any prose it likes, but it cannot make a
 * declared probe pass. A gate therefore binds one product scenario to one
 * confirmed probe, and the supervisor counts the declared set instead of
 * trusting a completion sentence.
 *
 * `command` is only a DECLARATION convenience: `resolveGateDeclarations`
 * normalizes it to the confirmed probe id before the gate is frozen, because a
 * command string in the ledger would be a second copy of the probe definition
 * and the status summary would have to re-read `probes/*.json` to judge it.
 * A ledger written before this field existed simply has no `gates` at all.
 */
export interface GateSpec {
  readonly id: string
  /** The product scenario this gate covers (normal / error / compatibility / interaction). */
  readonly scenario: string
  /**
   * Probe id whose latest confirmed result decides this gate.
   *
   * Optional in the TYPE only: `resolveGateDeclarations` fills it before the
   * gate is frozen, and a gate without it is permanently `unresolved` (never a
   * pass) if a hand-edited ledger omits it.
   */
  readonly probe?: string
  /**
   * Declaration-only convenience: the exact confirmed command.
   *
   * Normalized to `probe` before the ledger write, so a frozen gate never keeps
   * a second copy of the probe definition.
   */
  readonly command?: string
  /** The task that owns the probe; normalized at prepare time. */
  readonly taskId?: string
  /** Required gates count toward the gap; optional ones are reported separately. */
  readonly required: boolean
}

export interface GuardTask {
  readonly id: string
  readonly title: string
  readonly status: TaskStatus
  /** Paths/globs this task may change; the frozen write scope. */
  readonly scope: readonly string[]
  readonly dependsOn: readonly string[]
  readonly acceptance: readonly string[]
  /**
   * 这条任务该产出什么（卡片上写的 `kind`）：`behavior` 改行为、`refactor` 只重构
   * 不改行为、`docs` 只写文档与证据。
   *
   * 可选：台账里没有这个字段的旧运行，读它就是 `behavior`（`shared/redline-action-card`
   * 的 `taskKindOf`），所以老台账的行为一字不变，也进不了冻结哈希。
   */
  readonly kind?: SupervisedHandoffTaskKind
  readonly probes: readonly string[]
  readonly requiredProbes: readonly string[]
  readonly probeResults: Readonly<Record<string, { readonly result: ProbeResult; readonly at: number; readonly evidenceId?: string }>>
  /** Optional task-level product-scenario acceptance gates. */
  readonly gates?: readonly GateSpec[]
  readonly evidence: readonly EvidenceRef[]
  readonly attempts: readonly Attempt[]
  /** Number of approved scope expansions; >3 forces human approval. */
  readonly scopeApprovedCount: number
  /**
   * Number of `scope-auto-<task>-<n>.json` test-only expansions this task has
   * received. A separate counter from `scopeApprovedCount` on purpose: the
   * human-review budget must not be consumed by an automatic, narrowly proven
   * adaptation, and this counter caps how far the automatic rule may go.
   */
  readonly autoScopeApprovedCount?: number
  readonly blocked?: {
    readonly reason: string
    readonly next: string
    readonly remainingCandidates: readonly string[]
    readonly at: number
    /**
     * 这条停机的归因档位（`attribution.ts` 的 `StopAttributionKind`）。
     *
     * 可选：旧台账没有这一位，读的人用 `recordedAttributionOf` 读成 `unknown`，不报错。
     */
    readonly attribution?: StopAttributionKind
  }
  /** Git HEAD at task start; the base of the scope diff. */
  readonly baseCommit?: string
  /**
   * Pre-existing dirty files, exempt from this task's scope diff.
   * The value is a content hash, or the literal sentinel `'deleted'` when the
   * file was already removed before the task started.
   */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- 'deleted' is a sentinel, not a hash
  readonly baselineDirty: Readonly<Record<string, string | 'deleted'>>
  /** `guard/<run-id>/<task>`; a ref name, never a SHA (avoids circularity). */
  readonly checkpointRef?: string
  /**
   * Paths a rollback of THIS task left differing from HEAD, with the HEAD blob
   * and worktree content the rollback created.
   *
   * Reopening a `DONE` task deliberately does not rewrite history, so its
   * committed files come back as uncommitted work in the shared worktree. A
   * later task's retry would otherwise read that residue as its own
   * out-of-scope change and block. Ownership is only excluded while this task
   * is not `DONE` AND both the HEAD blob and the file content still match what
   * the rollback recorded; `enforce` still refuses new writes outside the
   * running task's scope.
   */
  readonly rollbackResidue?: Readonly<Record<string, RollbackResidueEntry>>
  /** When this task was last rolled back to `TODO`; its old base commit predates any later work. */
  readonly reopenedAt?: number
  readonly lastEvalAt?: number
  /** Hash of the scope file set at the last evaluation. */
  readonly lastEvalScopeHash?: string
  /**
   * The last deterministic task-level acceptance that did not pass.
   *
   * 判定是确定性的，完整清单只有一份（`loop.ts` 的 `taskAcceptanceOf` 头注释）——
   * 不是模型裁决。The reason is kept so the next navigation message can say exactly what is
   * still missing instead of re-deriving it from probe logs.
   */
  readonly lastAcceptance?: {
    readonly passed: boolean
    readonly reason: string
    readonly missing: readonly string[]
    /**
     * 这条打回只能由发车人处理（改卡重新发车 / 补回探针文件），不交给子会话去补。
     *
     * 三类事实走这一位：冻结卡被改动、探针文件读不到、探针文件形状不对。它们都不是
     * 「这条任务差点什么」—— 子会话改不了冻结卡，也改不了运行目录里的探针文件，叫它
     * 「只补这一项」只会让它反复改代码，直到 ATTEMPT_LIMIT 才停（review-4 W1）。
     *
     * 名字故意不提「已停」：打回仍走普通落盘、任务仍是 IN_PROGRESS，没有任何代码真
     * 的停机；要让运行真停得改 supervisor 的 status 语义，那是另一条任务（review-3 T1）。
     * 导航按它决定下一步说给谁听。旧台账没有这一位，读成否 —— 与改动前逐字相同。
     */
    readonly humanOnly?: true
    readonly at: number
    /**
     * 这次验收由哪个模型判定（`docs/17` §12）。
     *
     * 任务级验收是确定性的，当前没有模型参与，所以这个字段通常**不存在** = 未记录；
     * 它存在时只说明“那条台账里确实记了判定者”，不能被反读成任何一次通过。
     */
    readonly judgedBy?: JudgeRecord
  }
  /**
   * 效率熔断状态（旧名 `stall`，为读老台账保留）。
   *
   * 判定只看 {@link ProgressSignals}：连续 `progressFuseLimitOf(kind)` 轮没有
   * 新改动 / 新证据内容 / 新命令执行才停（普通任务 2 轮，实验/调优 4 轮）。
   * `diffHash` / `probeHash` 仍然写，但只作为旧读者与排障用的旁证，不再参与判定。
   *
   * 旧台账没有 `signals`：下一轮按基线迁移（连击从 1 重新起算），不会
   * 拿旧计数直接误停一次。
   */
  readonly stall?: {
    readonly diffHash: string
    readonly probeHash: string
    readonly streak: number
    readonly at: number
    /** 本轮的三类信号快照；缺省 = 这次改动之前写下的老台账。 */
    readonly signals?: ProgressSignals
  }
}

export interface SmokeCommand {
  readonly cmd: string
  readonly args: readonly string[]
  readonly timeoutMs?: number
}

/** Optional dedicated evaluator model route (overrides the session's main model). */
export interface EvaluatorRoute {
  readonly provider: string
  readonly model: string
  /** Optional explicit reasoning effort; when omitted, uses lowest selectable effort. */
  readonly reasoningEffort?: string
}

/** One selectable model route, including the reasoning level it runs at. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
  /** Explicit reasoning level; omitted means "adapter default" / lowest for judges. */
  readonly reasoningEffort?: string
}

/**
 * 一次模型裁决的判定者（`docs/17` §12）。
 *
 * 「这次判定由谁做」必须能回答：主判官不可用时回退模型会接手，只写一个 model 字符串
 * 会把两条完全不同的路由混成一条。`path` 记录它是不是卡里配的主判官。
 *
 * 缺省 = **未记录**，不是「主判官判定过」：旧台账没有这个字段，读它就是 undefined，
 * 绝不当成一次通过。
 */
export interface JudgeRecord {
  readonly provider: string
  readonly model: string
  /** 判定时显式指定的推理档；走模型默认档就不写。 */
  readonly effort?: string
  /** `primary` = 卡里配的主判官；`fallback` = 主判官不可用后接手的回退判官。 */
  readonly path: 'primary' | 'fallback'
}

/** 一条子代理记录的生命周期位置。 */
export type SubagentStatus = 'running' | 'settled' | 'disposed'

/**
 * 台账里的一个子代理（{@link GuardState.subagents}）。
 *
 * 2026-12-12 14:40 的事故里，5 个在跑的子代理同一秒被 disposed，而台账上完全看不出
 * 它们存在过。所以派发、收口、被销毁三件事都必须落在这份清单里；名字只认宿主报的，
 * 结论只认子会话回传的正文，缺了就说「未回传」。
 */
export interface SupervisorSubagent {
  /** 宿主报告的模型可见名字（`subagent/catalog.name` 或派发结果的 `started subagent <name>`）。 */
  readonly name: string
  /** 派发时的 `description`；宿主没回传就写 `未回传`。 */
  readonly purpose: string
  readonly status: SubagentStatus
  /** 子会话的持久会话 id；宿主给出过才有。 */
  readonly sessionId?: string
  readonly startedAt: number
  /** 收口或被销毁的时间（仍在运行就没有）。 */
  readonly endedAt?: number
  /** 子会话收口时回传的正文摘要；没回传就不写。 */
  readonly conclusion?: string
  /** 从回传正文里抽出的证据路径（原样；插件不验证存在性）。 */
  readonly evidencePaths?: readonly string[]
  /** 宿主报告的结束原因（`source.stopReason`），只抄不解释。 */
  readonly stopReason?: string
}

/** 判定者的可读文案；缺省（旧台账）读作「未记录」，而不是猜一个主判官。 */
export function judgeRecordLabel(record: JudgeRecord | undefined): string {
  if (record === undefined) return '未记录'
  const route = record.effort === undefined
    ? `${record.provider}/${record.model}`
    : `${record.provider}/${record.model}（推理：${record.effort}）`
  return `${route}（${record.path === 'primary' ? '主判官' : '回退判官'}）`
}

/** Visual evidence: an observation-only model reads the task's screenshots. */
export interface VisualEvidenceConfig {
  readonly enabled: boolean
  /** Preferred witness route; omitted follows the evaluator route. */
  readonly route?: ModelRoute
  /** Witness route used when the preferred one is unavailable. */
  readonly fallback?: ModelRoute
}

/**
 * 删除前落盘的清理意图（`GuardState.cleanup`，`docs/26` §二十二）。
 *
 * 为什么必须在第一次删除之前写：`worktree remove` 成功之后，进程中断或 `cleaned`
 * 写账失败会留下「检出已删、台账未 cleaned」的残态；没有意图时，重试会被「检出缺失」
 * 挡住，分支与 tag 永远清不掉。意图只在四道闸门全部通过之后写入，并且只对同一 run /
 * 同一 merged 记录 / 同一检出路径生效。读取时由 `cleanupIntentOf` 校验形状与命名空间。
 */
export interface CleanupIntent {
  readonly version: 1
  readonly runId: string
  readonly worktreePath: string
  readonly branch: string
  readonly fromSha: string
  readonly to: string
  readonly startedAt: number
  /** 写入意图时该前缀下的 tag 全名，重试时据此补记第一次已删掉的 tag。 */
  readonly tags: readonly string[]
}

/** `tasks.json`: the machine source of truth for one run. */
export interface GuardState {
  readonly version: typeof GUARD_SCHEMA_VERSION
  readonly runId: string
  /**
   * Ids in the order their `DONE` was observed, so the milestone review sees the
   * batch that actually completed rather than a slice of the task table.
   */
  readonly doneOrder?: readonly string[]
  readonly goal: string
  /** The frozen project acceptance text, kept verbatim. */
  readonly acceptance: string
  /** The frozen discipline text, kept verbatim. */
  readonly discipline: string
  readonly goalHash: string
  /**
   * The raw task-table text `goalHash` was folded from, stored once at creation.
   *
   * Check ④ (the frozen card hash is unchanged) needs it: `guardHashOf` hashes
   * goal + acceptance + discipline + this text, so without the seed the plugin
   * could neither re-verify the card nor tell a hand-edited goal from the frozen
   * one. Absent on ledgers written before the field existed.
   */
  readonly taskTable?: string
  /**
   * 发车时冻结的探针定义（{@link probeSeedOf} 的文本：每条任务的 id、命令/判据、
   * 开关与权重，不含时钟）。
   *
   * 探针定义属于卡片内容，所以它必须能被冻结卡哈希抓住：`guardHashOf` 只在它非空
   * 时折进种子，审计时 `frozenCardOk` 再把它与磁盘上读到的 `probes/<任务>.json`
   * 逐字对账 —— 手改或删掉探针定义会判成「冻结卡被改过」。
   *
   * 没有探针的卡、以及这次改动之前写下的老台账都没有这个字段：种子不折，哈希与
   * 改动前逐字相同。
   */
  readonly probeSeed?: string
  readonly tasks: readonly GuardTask[]
  /**
   * 本 run 派出去的子代理（additive：旧台账没有这个字段，读成空数组）。
   *
   * 派发写 running、收口更新结论与证据、进程内 disposed 改成 disposed —— 三件事都写在
   * 这里，因为 `tasks.json` 是唯一真相源，会话日志不是。
   */
  readonly subagents?: readonly SupervisorSubagent[]
  /**
   * Optional run-level product-scenario acceptance gates.
   *
   * Absent on every ledger written before this field existed; the renderer and
   * the status summary must then behave byte-for-byte as they did, which is why
   * the field is optional rather than an empty array.
   */
  readonly gates?: readonly GateSpec[]
  /** Tasks currently IN_PROGRESS; several entries only in parallel mode. */
  readonly activeTaskIds: readonly string[]
  /** 1–10; 1 means strictly sequential. */
  readonly parallel: number
  readonly enforcement: EnforcementMode
  /**
   * The checkout this run works in. `mode` absent means a legacy `plugin`
   * worktree (or none); `pending` marks a DSH worktree registered by
   * `guard.prepare` but not created yet; `from` is the requested base branch.
   */
  readonly worktree: {
    readonly enabled: boolean
    readonly mode?: WorktreeMode
    readonly pending?: boolean
    readonly path?: string
    readonly branch?: string
    readonly from?: string
    /**
     * The branch this checkout was STARTED from, frozen when the run was prepared.
     *
     * `from` only exists when the human picked a base; this field answers the
     * question the completion card actually asks — "which branch do I merge back
     * into?" — so an explicit `from` wins, otherwise it is the source checkout's
     * HEAD branch at creation time. A detached HEAD names no branch, so the key is
     * simply absent (never `''` or `'HEAD'`); a ledger written before this field
     * existed is absent too and keeps its old meaning.
     */
    readonly originBranch?: string
    readonly baseCommit?: string
    readonly repositoryRoot?: string
  }
  /** The most recent human-confirmed local merge of this run (optional). */
  readonly merged?: {
    readonly from: string
    readonly fromSha: string
    readonly to: string
    readonly toSha: string
    readonly mergeSha: string
    readonly at: number
    readonly targetWorktreePath?: string
    /** The merged project ships a tsdown-built lib/; the card must ask for a rebuild. */
    readonly libRebuildRequired?: boolean
  }
  /**
   * 合并之后显式清理的只读记录（`docs/26` §二十二 Q8）。
   *
   * 为什么记在台账里而不是另立一个标记文件：`worktreeMissingOf`、UI 的按钮可见性
   * 与"再点一次是幂等"这三件事问的是同一个事实，事实只能有一份。
   */
  readonly cleaned?: {
    readonly at: number
    readonly worktreeRemoved: boolean
    readonly branchDeleted: boolean
    readonly deletedTags: readonly string[]
  }
  /**
   * 删除前落盘的清理意图（`docs/26` §二十二）。
   *
   * 旧台账没有这个字段；读取时由 `cleanupIntentOf` 做形状与命名空间校验，非法意图
   * 一律读成 `undefined`，绝不删除任意 ref。
   */
  readonly cleanup?: CleanupIntent
  /** Optional project-level compile/smoke command for the merge queue. */
  readonly smokeCommand?: SmokeCommand
  /** Optional dedicated evaluator model; when absent, follows the session's main model. */
  readonly evaluator?: EvaluatorRoute
  /** Evaluator route used when the primary route cannot produce a verdict. */
  readonly evaluatorFallback?: ModelRoute
  /** Execution route frozen at run creation (history only; `activeExecutor` is current). */
  readonly executor?: ModelRoute
  /** Execution route used when the primary executor cannot run. */
  readonly executorFallback?: ModelRoute
  /** Execution route the session is actually using right now (after a switch). */
  readonly activeExecutor?: ModelRoute
  /** Observation-only visual witness runs in addition to the text judge. */
  readonly visual?: VisualEvidenceConfig
  /** Every N DONE tasks trigger the milestone review. */
  readonly milestoneEvery: number
  /**
   * Run-level pre-existing dirty files captured once at run creation.
   *
   * Stored once on the run instead of duplicated onto every task when a repo
   * starts with many dirty/untracked files (e.g. build caches). Callers check
   * `task.baselineDirty` first and fall back to this map so legacy ledgers and
   * per-task fixtures remain valid.
   */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- 'deleted' is a sentinel, not a hash
  readonly baselineDirty?: Readonly<Record<string, string | 'deleted'>>
  /**
   * Why the plugin last asked the host goal to stop. Cleared as soon as a batch
   * becomes runnable again, so a human re-arming the goal resumes the run.
   */
  readonly goalBlocked?: string
  /**
   * What KIND of run-level block `goalBlocked` records, so recovery never has
   * to parse the human sentence.
   *
   * `milestone` is a safety-gate block: the review already judged the ledger and
   * must not be skipped by simply continuing. `unrunnable` is an ordinary stall
   * (a task outage, nothing startable) that a human may clear.
   */
  readonly goalBlockKind?: 'milestone' | 'unrunnable' | 'spend-limit'
  /**
   * 一次进行中的里程碑/收口返工。
   *
   * 审阅判了 blocking 的 fail、归因为实现问题时，插件不把运行停给人工，而是
   * 先把报告点名的缺陷交回主会话修复并重新审阅；这个字段就是那段返工的真相。
   * `taskIds` 是这次允许返工修改的已完成任务（这些任务的写域合起来就是返工范围）；
   * `attempt` 是同一轮的第几次自动返工，超过上限才会落回 `blocked`。
   */
  readonly reviewRework?: {
    readonly round: number
    /** 收口验收（非整除 milestones）与周期里程碑的轮次号会撞号，必须分开记。 */
    readonly final: boolean
    readonly attempt: number
    /** 运行目录相对的审阅报告路径，例如 `review/round-1.md`。 */
    readonly reportPath: string
    /** 审阅点名、需要修复的功能缺陷（截断到界面上可读的长度）。 */
    readonly defects: readonly string[]
    readonly taskIds: readonly string[]
    readonly at: number
  }
  /**
   * 最近一次里程碑/收口审阅「阻断」的机器可读事实。
   *
   * `outcome: 'fail'` 表示返工次数耗尽后的失败阻断：既包括审阅判了功能缺陷
   * 的自动返工用完，也包括审阅 pass 后返工确定性验收（verifyOnly，探针/证据/
   * 写域/提交）连续失败达到上限；
   * `outcome: 'insufficient'` 表示审阅不可用/证据不足（模型缺失、超时、不可解析、
   * 视觉取证不可用等）。`insufficient` 不消耗返工次数，普通「继续」可重试审阅，
   * 只有显式 overrideMilestone 才记录放行。
   *
   * 普通恢复 insufficient 后这个字段保留在 active 台账上，作为「这一轮还没重审」
   * 的待重审标记；`auditTurn`/`settle` 在调度新任务或写 completed 之前必须先对
   * 原批次重跑审阅，只有重审通过、进入返工/阻塞、显式 override 或回退重开后才清掉。
   */
  readonly reviewGate?: {
    readonly round: number
    readonly final: boolean
    readonly outcome: 'insufficient' | 'fail'
    readonly at: number
  }
  /**
   * 人工放行某一轮审阅的持久化凭据（`round` + `final` + 任务快照）。
   *
   * 只对该轮有效：任务被回退/重做导致快照不一致时自动失效，仍会重新审阅。
   */
  readonly milestoneOverride?: {
    readonly round: number
    readonly final: boolean
    readonly at: number
    readonly reason?: string
    readonly tasks: readonly {
      readonly id: string
      readonly checkpointRef?: string
      readonly reopenedAt?: number
    }[]
    readonly taskCount: number
  }
  /**
   * 运行级停机的归因档位；与 `goalBlocked` 同时写、同时清。
   *
   * 可选：旧台账没有这一位 = 未记录，读成 `unknown`，绝不按 `goalBlocked` 的文案猜一类。
   */
  readonly attribution?: StopAttributionKind
  /** 卡里声明过花费口径时，最近一次审计读到的花费事实。 */
  readonly spend?: {
    /** 会话累计的账单 token（供应商上报口径）；未知时不写这个字段。 */
    readonly actual: number
    /** 卡里写的预估花费；缺省 = 没写。 */
    readonly estimate?: number
    /** 卡里显式写的硬上限；缺省 = 永远不因花费停。 */
    readonly limit?: number
    /** 超过预估 2 倍时的提醒文案；只提醒不停。 */
    readonly alert?: string
    /** 硬上限命中时的停机原因；与 `goalBlocked` 是同一句。 */
    readonly stopReason?: string
    readonly at: number
  }
  readonly status: 'active' | 'paused' | 'completed' | 'blocked'
  readonly createdAt: number
  readonly updatedAt: number
  /**
   * 运行进入 `completed` 的时刻（墙钟毫秒）。
   *
   * 只由 `finalizeCompletion` 在成功写入 `completed` 时记录；旧台账没有这个字段，
   * 完成汇总用 `updatedAt` 兜底。
   */
  readonly completedAt?: number
}

/**
 * `tasks` sorted by COMPLETION order, not declaration order.
 *
 * `state.tasks` is table order and a parallel batch finishes out of order, so
 * both the milestone review and the rollback ask the same question: which task
 * completed last? The LAST occurrence of an id wins: a task that was reopened and
 * completed again is appended again, and that newer completion owns the highest
 * checkpoint. A task `doneOrder` never named (a ledger written before the field
 * existed) sorts first in table order, which is the old fallback. Every task is
 * returned exactly once, so a duplicated id can neither fill a review batch twice
 * nor crowd out a genuinely completed task.
 */
export function orderedByCompletion(
  state: Pick<GuardState, 'tasks' | 'doneOrder'>,
  tasks: readonly GuardTask[],
): GuardTask[] {
  const order = state.doneOrder
  if (order === undefined || order.length === 0) return [...tasks]
  const rank = new Map<string, number>()
  order.forEach((id, index) => { rank.set(id, index) })
  return tasks
    .map((task, index) => ({ task, index, rank: rank.get(task.id) ?? -1 }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(entry => entry.task)
}

/**
 * Where a run's machine ledger actually lives.
 *
 * `plugin-data` is the default for a new run that has a harness home: the
 * ledger sits under `<dshHome>/dsh-context-redline/runs/<runId>/`, entirely
 * outside the user's repository. `workspace-ignored` keeps it inside the
 * workspace but under `.guard/runs/`, which is added to `.git/info/exclude`.
 * `legacy-docs` is the historical `<cwd>/docs/guard/<runId>` layout, kept
 * readable forever because a ledger written by an older build has no marker at
 * all and must keep working.
 */
export type StorageMode = 'plugin-data' | 'workspace-ignored' | 'legacy-docs'

/**
 * How this run's worktree was provisioned (`docs/23` §4.1/§4.2).
 *
 * `plugin` is the historical behaviour: the plugin created
 * `<cwd>/.guard/worktrees/<runId>` itself. `dsh` means the host worktree
 * service created it in the host's own pool and the four-field result was
 * persisted. A ledger written before this field existed has no mode at all,
 * which is why `worktree.mode` stays optional and absent means `plugin`.
 */
export type WorktreeMode = 'dsh' | 'plugin'

/** `run.json`: mount and mirror metadata, not task state. */
export interface RunMeta {
  readonly version: typeof GUARD_SCHEMA_VERSION
  readonly runId: string
  readonly sessionId?: string
  /**
   * Where this run's ledger was written. Absent on a legacy ledger, which is
   * exactly what makes `storageModeOf()` treat it as `legacy-docs`.
   */
  readonly storageMode?: StorageMode
  /**
   * The checkout this run works in. Plugin data is shared by every workspace,
   * so the run id alone could otherwise adopt (or overwrite) a same-named run
   * from a DIFFERENT project. Absent on a legacy ledger.
   */
  readonly workspace?: string
  /**
   * 这一轮运行是按哪一档护栏准备的（`docs/21` §4.1）。
   *
   * `guard.prepare` 是 L2（`supervised`）的唯一入口，所以新台账由 `prepareGuardRun`
   * 写入；旧台账没有这个字段，**它就是未分级**：不能按台账形状倒推成 L0/L2，
   * 否则一次“没记录”会被界面说成“已开启全托管”。
   */
  readonly guardTier?: GuardTier
  /**
   * The worktree mode this run was prepared with. Absent on a legacy ledger,
   * which behaved exactly like `'plugin'`.
   */
  readonly worktreeMode?: WorktreeMode
  /**
   * True while `guard.prepare` has registered the run but the host worktree
   * has not been created yet (creation happens inside `control.start`).
   */
  readonly worktreePending?: boolean
  /**
   * The source project root, kept so a delayed DSH worktree can be created
   * from it and a migrated run can be attributed to the same project.
   */
  readonly sourceWorkspace?: string
  /** Reserved for the optional epoch fallback; starts at 1. */
  readonly epoch: number
  /**
   * 写这条 run 的宿主进程代次（`boot.ts` 的 `HOST_BOOT_ID`）。
   *
   * 「重启 = 暂停」用它区分两件不同的事：同一进程里 agent 被重建（打开会话、回收后
   * 重开、插件热重载）不是重启，不该停；换了进程才是。缺这个字段的老台账按“重启”
   * 处理一次，并顺手补上，之后同进程内的重建就不再误停。
   */
  readonly bootId?: string
  readonly goalHash: string
  readonly phase: 'creating' | 'ready' | 'running' | 'paused' | 'blocked' | 'completed' | 'aborted' | 'setup-failed'
  readonly setup: {
    readonly goal: boolean
    readonly anchors: boolean
    readonly guard: boolean
    readonly firstMessage: boolean
    /** True once the host worktree exists and the run ledger points at it. */
    readonly worktree?: boolean
    readonly failedStep?: 'goal' | 'anchors' | 'guard' | 'firstMessage' | 'worktree'
    readonly errorMessage?: string
  }
  readonly mirror: {
    readonly mode: 'auto' | 'off'
    readonly provider?: 'github' | 'gitlab'
    readonly host?: string
    readonly issueNumber?: number
    readonly issueUrl?: string
    readonly reason?: string
    readonly lastError?: string
    readonly nextRetryAt?: number
  }
  readonly createdAt: number
  readonly updatedAt: number
}

export type ProbeSpec =
  | { readonly kind: 'file_exists'; readonly path: string }
  | { readonly kind: 'file_contains'; readonly path: string; readonly pattern: string; readonly flags?: string }
  | { readonly kind: 'grep'; readonly pattern: string; readonly paths: readonly string[]; readonly expect: 'match' | 'no_match' | { readonly minMatches: number } }
  | {
    readonly kind: 'number_gte'
    readonly source: { readonly type: 'file'; readonly path: string; readonly pattern?: string } | { readonly type: 'command'; readonly cmd: string; readonly args: readonly string[] }
    readonly threshold: number
  }
  | { readonly kind: 'command'; readonly cmd: string; readonly args: readonly string[]; readonly cwd?: string; readonly expectExit?: number }
  | { readonly kind: 'scan'; readonly scanKind: 'doclinks' | 'todo-tbd' | 'inline-code-path'; readonly paths?: readonly string[] }

export interface ProbeDef {
  readonly id: string
  readonly taskId: string
  readonly weight: 'light' | 'heavy'
  readonly spec: ProbeSpec
  readonly timeoutMs?: number
  readonly enabled: boolean
}

/** `probes/<TASK-ID>.json`. */
export interface TaskProbeFile {
  readonly version: typeof GUARD_SCHEMA_VERSION
  readonly taskId: string
  /** When the dialog's first step confirmed the command list. */
  readonly confirmedAt: number
  readonly probes: readonly ProbeDef[]
}

/** `requests/scope-<task>-<n>.json`. */
export interface ScopeChangeRequest {
  readonly version: typeof GUARD_SCHEMA_VERSION
  readonly id: string
  readonly taskId: string
  readonly requestedBy: 'main' | 'subagent'
  readonly reason: string
  readonly addedPaths: readonly string[]
  readonly evidenceIds: readonly string[]
  /** True when a sensitive path or `scopeApprovedCount >= 3` forces human approval. */
  readonly requiresHuman: boolean
  readonly status: 'pending' | 'approved' | 'rejected'
  readonly decidedBy?: 'adjudicator' | 'human' | 'auto'
  readonly decisionNote?: string
  readonly createdAt: number
  readonly decidedAt?: number
}

/** `state.jsonl`: one event per line, append-only. */
export type GuardEvent =
  | { readonly type: 'run.created'; readonly at: number; readonly runId: string; readonly goalHash: string }
  | { readonly type: 'setup.failed'; readonly at: number; readonly step: string; readonly message: string }
  | { readonly type: 'task.started'; readonly at: number; readonly taskId: string; readonly baseCommit?: string }
  | { readonly type: 'probe.run'; readonly at: number; readonly taskId: string; readonly probeId: string; readonly weight: 'light' | 'heavy'; readonly result: ProbeResult; readonly sha256?: string }
  /**
   * One deterministic task-level acceptance verdict.
   *
   * `reason` names the failed check (scope / evidence / probe / frozen card);
   * `missing` lists the concrete acceptance items or probe ids still open. No
   * model is involved at this level.
   */
  | { readonly type: 'acceptance.passed' | 'acceptance.rejected'; readonly at: number; readonly taskId: string; readonly reason: string; readonly missing: readonly string[] }
  /**
   * The real-stall fuse fired: `STALL_LIMIT` consecutive audits with an
   * unchanged `git diff` hash AND unchanged probe results.
   */
  | { readonly type: 'stall.paused'; readonly at: number; readonly diffHash: string; readonly probeHash: string; readonly streak: number }
  /**
   * A numbered supervisor instruction was appended to the END of the session.
   *
   * `switch` / `rejected` are navigation (task switch, acceptance rejection);
   * `notice` is the same class of instruction (pause release, scope decision).
   * All of them share ONE number sequence, and the sequence's high-water mark is
   * this event's count on disk — a process counter would restart at 1 after a
   * host restart and collide with the history. `seq` is absent on old ledgers.
   */
  | {
    readonly type: 'navigation.appended'
    readonly at: number
    readonly taskId?: string
    readonly reason: 'switch' | 'rejected' | 'notice'
    readonly seq?: number
    readonly message: string
  }
  | { readonly type: 'scope.violation'; readonly at: number; readonly taskId: string; readonly paths: readonly string[]; readonly enforcement: EnforcementMode }
  | { readonly type: 'scope.request' | 'scope.approved' | 'scope.rejected'; readonly at: number; readonly requestId: string; readonly taskId: string; readonly paths: readonly string[]; readonly by?: 'adjudicator' | 'human' }
  | {
    readonly type: 'scope.auto_approved'
    readonly at: number
    readonly requestId: string
    readonly taskId: string
    readonly paths: readonly string[]
    readonly rule: 'tests-existing'
  }
  | { readonly type: 'commit.done'; readonly at: number; readonly taskId: string; readonly sha: string; readonly checkpointRef: string }
  | { readonly type: 'commit.failed'; readonly at: number; readonly taskId: string; readonly message: string }
  | { readonly type: 'task.done'; readonly at: number; readonly taskId: string; readonly checkpointRef: string }
  | { readonly type: 'task.blocked'; readonly at: number; readonly taskId: string; readonly reason: string; readonly attribution?: StopAttributionKind }
  | { readonly type: 'task.unblocked'; readonly at: number; readonly taskId: string; readonly note: string }
  | { readonly type: 'run.resumed'; readonly at: number; readonly reason: string }
  /** A restart does not auto-continue: the run waits for an explicit human continue. */
  | { readonly type: 'run.paused'; readonly at: number; readonly reason: string }
  | {
    readonly type: 'goal.extended'
    readonly at: number
    readonly from: number
    readonly to: number
    readonly roundsStarted: number
  }
  | { readonly type: 'eval.fallback'; readonly at: number; readonly role: 'evaluator' | 'milestone' | 'progress'; readonly from: string; readonly to: string; readonly code: string }
  | { readonly type: 'executor.switched'; readonly at: number; readonly from: string; readonly to: string; readonly reason: string }
  | { readonly type: 'evaluator.switched'; readonly at: number; readonly from: string; readonly to: string; readonly reason: string }
  | { readonly type: 'visual.witness'; readonly at: number; readonly taskId: string; readonly model: string; readonly images: readonly { readonly path: string; readonly sha256: string }[]; readonly result: 'ok' | 'unavailable'; readonly findings: number; readonly reason?: string; readonly artifact?: string }
  /**
   * `final` marks the closing acceptance review, whose `round` is the COMPLETED
   * TASK COUNT and therefore collides with the periodic round of the same number
   * (see `maybeMilestoneReview`). The two records must stay distinguishable, so a
   * reader can never mistake the closing gate for the periodic one.
   */
  | {
    readonly type: 'review.milestone'
    readonly at: number
    readonly round: number
    readonly verdict: Verdict
    readonly path?: string
    readonly reason?: string
    readonly severity?: 'pass' | 'advisory' | 'blocking' | 'insufficient'
    readonly blocking?: boolean
    readonly final?: boolean
    /** 这次判定由哪个模型做；旧台账没有这一位 = 未记录。 */
    readonly judgedBy?: JudgeRecord
  }
  /** 里程碑审阅打回后自动返工：同一轮的第 N 次，交给主会话修复后续审。 */
  | {
    readonly type: 'review.rework'
    readonly at: number
    readonly round: number
    readonly final?: boolean
    readonly attempt: number
    readonly path: string
    readonly taskIds: readonly string[]
    /**
     * 这次返工要求修复的缺陷/原因（与 tasks.json 的 reviewRework.defects 同源）。
     * 返工后的确定性验收失败也会把失败原因追加进来，审计流水不能只看到
     * 「审阅 pass 后紧跟 rework」而看不到为什么被打回。
     */
    readonly defects?: readonly string[]
  }
  /** 人工放行某一轮审阅（周期/收口）的审计事件。 */
  | {
    readonly type: 'review.overridden'
    readonly at: number
    readonly round: number
    readonly final?: boolean
    readonly reason?: string
  }
  /**
   * 主督导会话的 agent 被处置时的销毁溯源（进程被重启、宿主回收、插件卸载）。
   *
   * 只在运行仍为 `active` 时追加，避免正常收尾后的处置噪音。`stack` 已截断到 20 帧、
   * 每帧 ≤200 字符；`trigger` 是栈里第一个不属于本插件调度层/事件总线/宿主处置机制的帧，
   * 判断不出来就是 `unknown`。
   */
  | {
    readonly type: 'agent.disposed'
    readonly at: number
    readonly runId: string
    readonly agentId: string
    readonly trigger: string
    readonly frames: readonly string[]
  }
  | { readonly type: 'run.blocked'; readonly at: number; readonly reason: string; readonly attribution?: StopAttributionKind }
  /**
   * 花费超过卡里预估 2 倍：只提醒，绝不因为这个事件停机。
   * 只在第一次跨过阈值时追加，免得每一轮都刷一行；台账里的 `spend.alert`
   * 会随实际花费更新到最新数字。
   */
  | { readonly type: 'spend.alert'; readonly at: number; readonly actual: number; readonly estimate: number; readonly message: string }
  | { readonly type: 'task.reopened'; readonly at: number; readonly taskId: string; readonly reason: string }
  | {
    readonly type: 'checkpoint.rollback'
    readonly at: number
    readonly targetRef: string
    readonly by: 'human'
    /** Commit subjects reverted by the rollback. */
    readonly reverted?: readonly string[]
    readonly reopened?: readonly string[]
    /** Paths brought back from the checkpoint. */
    readonly restored?: readonly string[]
    /** Paths that did not exist at the checkpoint and were deleted. */
    readonly removed?: readonly string[]
    /** Paths left untouched (outside the workspace, or the checkout failed). */
    readonly skipped?: readonly string[]
  }
  | { readonly type: 'mirror.synced' | 'mirror.skipped' | 'mirror.failed'; readonly at: number; readonly reason?: string }
  // ── Side-Eval bypass trace (U13) — legacy shapes, no producer ────────────
  //
  // These three shapes are kept ONLY so a ledger written before 2026-12-08
  // stays readable: `state.jsonl` is append-only, so old runs still carry such
  // lines and a reader must be able to name what it sees. Nothing in this
  // repository emits `side_eval.*` any more — the emitter (`side-eval.ts`) and
  // the whole bypass observer were deleted, and `docs/17` §9 lists the
  // mechanism among those that must not be revived. Emitting one of these
  // events would be a new mechanism, not a bug fix.
  //
  // Fields stay plain, serializable primitives (a `side_eval` line must never
  // carry a live object); `trigger` used to name the contract trigger
  // (`steps` / `subagent-completed` / `drift` / `manual`).
  | {
    readonly type: 'side_eval.done'
    readonly at: number
    readonly trigger: string
    readonly step: number
    readonly turn: number
    readonly status: string
    readonly confidence: string
    readonly alignment: string
    readonly finding: string
    readonly model: string
    readonly latencyMs: number
    readonly delivered: boolean
  }
  | {
    readonly type: 'side_eval.nudge'
    readonly at: number
    readonly trigger: string
    readonly step: number
    readonly turn: number
    readonly status: string
    readonly confidence: string
    readonly finding: string
    readonly nudge: string
  }
  | {
    readonly type: 'side_eval.skipped'
    readonly at: number
    readonly trigger: string
    readonly step: number
    readonly turn: number
    readonly reason: string
    readonly failure?: string
    readonly latencyMs: number
    readonly code?: string
    readonly model?: string
  }
  // ── DSH worktree and human-confirmed merge audit (`docs/23` §4.2) ────────
  //
  // `worktree.created` is appended once the host service returned the four
  // fields, so a cold start can explain where the run's checkout came from.
  // `run.merged` is appended only after a human confirmed `guard.merge.apply`;
  // it never implies a push, tag or branch deletion.
  | {
    readonly type: 'worktree.created'
    readonly at: number
    readonly mode: WorktreeMode
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  }
  /** 显式清理完成（`docs/26` §二十二）：只记事实，不记"谁点的"（没有第二种点法）。 */
  | {
    readonly type: 'run.cleaned'
    readonly at: number
    readonly runId: string
    readonly worktreeRemoved: boolean
    readonly branchDeleted: boolean
    readonly deletedTags: readonly string[]
  }
  | {
    readonly type: 'run.merged'
    readonly at: number
    readonly from: string
    readonly fromSha: string
    readonly to: string
    readonly toSha: string
    readonly mergeSha: string
    readonly targetWorktreePath?: string
    readonly libRebuildRequired?: boolean
  }

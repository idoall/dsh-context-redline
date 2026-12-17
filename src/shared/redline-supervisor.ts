/** Read-only summary of one Goal Supervisor run, shared by the host and the panel. */

export interface SupervisorTaskSummary {
  readonly id: string
  readonly title: string
  readonly status: 'TODO' | 'IN_PROGRESS' | 'DONE' | 'BLOCKED'
  readonly blockedReason?: string
}

export interface SupervisorSummary {
  /**
   * 任务完成汇总（总耗时 + 主任务/全部子任务 Token 明细）。
   *
   * 只在运行 `status === 'completed'` 且宿主能读取会话投影时出现；
   * 旧宿主、旧摘要与非完成状态没有这个键，卡片保持原样。
   */
  readonly completionSummary?: SupervisorCompletionSummary
  /**
   * 人类可读的停机判据：最近一次导致停下的里程碑/最终审阅。
   *
   * 只在运行确实停在审阅闸门（`phase === 'blocked'` 且是审阅阻塞）时出现；
   * `detail` 是审阅人自己写下的问题原文（≤300 字），界面只负责排版。
   * 旧宿主/旧台账没有这个键 = 不出现，卡片退回既有停机文案。
   */
  readonly blockingReview?: SupervisorBlockingReview
  /**
   * 最近一次里程碑/最终审阅闸门的机器可读结论。
   *
   * 只在台账确实记了 `reviewGate`（停在审阅闸门）时出现；旧宿主/旧台账没有
   * 这个键（普通恢复 insufficient 后 active 台账暂存的待重审标记也会带它）。
   * `retryable: true`（outcome='insufficient'）表示「未证明」，普通
   * 「继续」就能重试审阅，绝不能发送 overrideMilestone 永久放行；只有
   * outcome='fail'（返工耗尽）才需要人工显式放行/二次确认。
   */
  readonly reviewGate?: {
    readonly outcome: 'fail' | 'insufficient'
    readonly round: number
    readonly final: boolean
    readonly retryable: boolean
  }
  readonly runId: string
  readonly phase: 'creating' | 'ready' | 'running' | 'paused' | 'blocked' | 'completed' | 'aborted' | 'setup-failed'
  readonly status: 'active' | 'paused' | 'completed' | 'blocked'
  readonly goal: string
  readonly parallel: number
  readonly enforcement: 'warn-only' | 'enforce'
  readonly done: number
  readonly total: number
  readonly currentTaskId?: string
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly pendingRequests: number
  /** Set when the plugin asked the host goal to stop because nothing could run. */
  readonly blockedReason?: string
  /**
   * 卡里声明过花费口径时，最近一次审计读到的花费事实。
   *
   * `alert` 是「超过预估 2 倍」的提醒，只提醒不停；`stopReason` 只在卡里
   * 显式写了「最多花 N」且真的超过时才出现。没有声明花费口径的 run 不出现
   * 这个键，老宿主与老卡片逐字不变。
   */
  readonly spend?: {
    readonly actual: number
    readonly estimate?: number
    readonly limit?: number
    readonly alert?: string
    readonly stopReason?: string
  }
  /** A mount step that failed, rendered as `step: message`. */
  readonly setupError?: string
  readonly mirror?: {
    readonly issueUrl?: string
    readonly reason?: string
    readonly lastError?: string
  }
  readonly updatedAt: number
  /**
   * 合并之后的显式清理记录（`docs/26` §二十二）。
   *
   * 有它 = 工作树已经**按计划**清理掉：卡片据此隐藏"再清一次"的按钮、并把
   * `worktreeMissing` 读成"清理过"而不是"丢了"。
   */
  readonly cleaned?: {
    readonly at: number
    readonly worktreeRemoved: boolean
    readonly branchDeleted: boolean
    readonly deletedTags: readonly string[]
  }
  /**
   * False when the run was read from disk because the session's agent is not
   * live. The card still shows, but nothing here can be acted on.
   */
  readonly agentLive?: boolean
  /**
   * The session's turn boundary at the moment this summary was read: `true`
   * while a turn is still running.
   *
   * Every writing card action (`guard.continue` / `guard.rollback` /
   * `guard.switch`) refuses an open turn with `redline/turn-open`; reporting the
   * fact is what lets the card disable those buttons instead of firing a click
   * that can only come back as an English refusal. Absent — never `false` — when
   * the host could not read the log (the session is not loaded here, or it has
   * no `sessionQuery`): an unreadable log is unknown, and a fabricated `false`
   * would re-enable buttons the host is going to refuse anyway.
   */
  readonly turnOpen?: boolean
  /**
   * The branch an isolated run committed to. The merge is the human's job:
   * nothing here merges it back, so the card has to name it.
   */
  readonly worktreeBranch?: string
  /**
   * Which worktree implementation this run uses (`dsh` = the host's shared
   * `.agents/worktrees` pool, `plugin` = the historical `.guard/worktrees`).
   * Absent = the host predates DSH worktrees, so nothing was recorded.
   */
  readonly worktreeMode?: 'dsh' | 'plugin'
  /**
   * The checkout this run works in. Absent = the run works in the session's own
   * directory, or the host predates worktree reporting.
   */
  readonly worktreePath?: string
  /**
   * The branch this run was STARTED from, frozen at prepare time (`docs/23`
   * §4.2): an explicit `worktreeFrom` wins, otherwise the source checkout's HEAD
   * branch at creation. This is the branch the completion card offers first as
   * "merge back". Absent = a legacy ledger, a run without a worktree, or a
   * detached HEAD — and then the card keeps exactly its historical targets.
   */
  readonly originBranch?: string
  /**
   * True when the recorded checkout is gone (removed by hand or reclaimed by the
   * host). The card must say so and must NOT offer merge/rollback: those would
   * act on a directory that no longer exists.
   */
  readonly worktreeMissing?: boolean
  /**
   * The last locally confirmed merge of this run. Written only after a human
   * clicked confirm (`docs/23` §4.5); absent = nothing has been merged yet, or
   * the host predates the merge engine.
   */
  readonly merged?: {
    readonly from: string
    readonly fromSha: string
    readonly to: string
    readonly toSha: string
    readonly mergeSha: string
    readonly at: number
    readonly targetWorktreePath?: string
    readonly libRebuildRequired?: boolean
  }
  /**
   * Local branches a finished run may be merged into, with the checkout each one
   * really lives in (a target with no checkout omits `checkedOutAt`).
   * Absent = no target was probed (in-flight run, not a repository, old host).
   */
  readonly mergeTargets?: readonly { readonly branch: string; readonly checkedOutAt?: string }[]
  /** Configured dedicated evaluator route (`provider/model`), omitted when following main session. */
  readonly evaluatorModel?: string
  /** Configured evaluator fallback route. */
  readonly evaluatorFallbackModel?: string
  /** Execution route frozen at run creation. */
  readonly executorModel?: string
  /** Execution fallback route. */
  readonly executorFallbackModel?: string
  /** Execution route the session uses right now (differs after a switch). */
  readonly activeExecutorModel?: string
  /** Observation-only visual witness is enabled for this run. */
  readonly visualWitness?: boolean
  /** Number of `visual.witness` runs recorded in `state.jsonl` (only when enabled). */
  readonly visualWitnessCount?: number
  /**
   * Result of re-arming the host goal after a `guard.continue` / `guard.switch`
   * with `resume`. False means the ledger is open but nothing drives the next
   * turn, which the card must not hide.
   */
  readonly goalResumed?: boolean
  /**
   * A `guard.switch` reply can carry this when the model switch committed but
   * the resume half was refused (the run is still blocked). It is NOT a failed
   * switch, so the card must not label it as one.
   */
  readonly resumeRefused?: string
  /**
   * The HOST goal behind this run, read live from `GoalService` whenever the
   * session's agent is attached.
   *
   * The ledger and the host goal can disagree: a round-limit block or a
   * session-start disarm stops the driver while `tasks.json` still says
   * `active`. Showing only the ledger is what made a dead session render as
   * "running" forever, so the card reads this instead of guessing from
   * timestamps.
   */
  readonly hostGoal?: {
    readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
    readonly activation: 'armed' | 'disarmed'
    readonly roundsStarted?: number
    readonly maxGoalRounds?: number
    readonly blockedCode?: string
    readonly blockedMessage?: string
  }
}

/** 任务完成汇总里的一行：主任务或一个子任务会话。 */
export interface SupervisorCompletionSession {
  readonly role: 'main' | 'subagent'
  readonly sessionId?: string
  readonly name?: string
  readonly purpose?: string
  readonly model?: string
  readonly elapsedMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
  /** 该会话的用量是否真的读到了；false = 缺失（不可当 0 计入合计）。 */
  readonly tokensAvailable: boolean
}

/**
 * 一次已完成运行的真实用量汇总。
 *
 * 总耗时是墙钟时间（创建 → 全部任务完成），主任务与并行子任务不累加；
 * Token 为主任务 + 全部子任务（含递归子会话）四桶之和，不计算价格。
 */
export interface SupervisorCompletionSummary {
  readonly elapsedMs: number
  readonly createdAt: number
  readonly completedAt: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
  /** 所有会话的用量都读到了才为 true。 */
  readonly complete: boolean
  readonly missingSessions?: readonly string[]
  readonly sessions: readonly SupervisorCompletionSession[]
}

export interface SupervisorReviewFinding {
  readonly kind: 'functional' | 'process'
  readonly detail: string
}

export interface SupervisorBlockingReview {
  /** `milestone` = 每完成若干任务后的阶段验收；`final` = 全部完成后的最终验收。 */
  readonly kind: 'milestone' | 'final'
  readonly round: number
  readonly verdict: 'fail'
  readonly batchTaskIds: readonly string[]
  readonly findings: readonly SupervisorReviewFinding[]
  readonly reportPath?: string
}

/**
 * 从一条审阅缺陷里抽出给人看的一句标题：遇到冒号/句号/分号就停在第一小句。
 * 只做截断与去空白，不改写审阅人的词语；界面用它做加粗摘要，完整原文仍保留。
 */
export function reviewFindingHeadlineOf(detail: string): string {
  const flat = detail.replace(/\s+/g, ' ').trim()
  const first = flat.split(/[：:。；;\n]/)[0]?.trim() ?? ''
  const head = first === '' ? flat : first
  return head.length <= 80 ? head : head.slice(0, 79) + '…'
}

/**
 * Split one task-table row on `|` while keeping a separator that sits inside a
 * quoted or backticked span.
 *
 * Acceptance text routinely carries a Go/diff regex such as
 * `go test ./internal/... -run "Playbook|WalkForward"`. A naive `split('|')`
 * shifts every later column one to the left, so the scope lands in the
 * dependency slot and the run is refused with an error naming a path that was
 * never a task id. Escaped `\|` is likewise literal.
 *
 * A quote only opens a span when its closing partner exists later in the row, so
 * a lone apostrophe in prose cannot swallow the remaining columns.
 */
export function splitTaskRow(line: string): string[] {
  const cells: string[] = []
  let current = ''
  let quote: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index)
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === '\\' && line.charAt(index + 1) === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '`' || char === '"' || char === '\'') {
      if (line.indexOf(char, index + 1) >= 0) {
        quote = char
        current += char
        continue
      }
      current += char
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

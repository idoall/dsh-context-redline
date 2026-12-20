/** Locate and summarize the supervisor run attached to one session. */

import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { GuardState, RunMeta, ScopeChangeRequest, WorktreeMode } from './schema'
import type { SupervisorSummary } from '../../shared/redline-supervisor'
import { isGuardTier, type GuardTier } from '../../shared/redline-guard-tier'
import { scanRuns } from './run-location'
import { isSafeBaseBranchRef } from '../dsh-worktree'
import { GUARD_BRANCH_PREFIX } from './merge'
import { checkoutUsability, hasRef, repoFacts, targetBranchCheckout } from './git'
import { runningTasks } from './loop'
import { gateMatrixLine, gateMatrixOf, type GateMatrix } from './gates'
import { subagentStatsOf } from './subagent-ledger'
import { recordedAttributionOf, type StopAttributionKind } from './attribution'
import { blockingReviewSummaryOf } from './review-summary'
import { completionSummaryOf } from './completion-summary'

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return null
  }
}

/** `provider/model (effort)` — the reasoning level is part of the identity here. */
function routeLabel(route: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): string {
  return route.reasoningEffort === undefined
    ? `${route.provider}/${route.model}`
    : `${route.provider}/${route.model} (${route.reasoningEffort})`
}

/**
 * 结构化中断分类（`docs/21` §4.11，U17 的 `blockCategory`）。
 *
 * 界面上的「为什么停了」只有这六种答案。分类由**既有台账文本/事件/失败码**映射而来，
 * 不新增第二份状态：循环、评估器写的是什么，这里就读什么。未知文案落到
 * `human-gate`（兜底），而不是替用户猜一个更吓人的原因。
 */
export const BLOCK_CATEGORIES = [
  'infra-timeout',
  'infra-quota',
  'evidence-gap',
  'drift-detected',
  'scope-violation',
  'human-gate',
] as const

export type BlockCategory = (typeof BLOCK_CATEGORIES)[number]

/** 稳定动作 id：界面据此绑按钮，绝不解析下面的中文文案。 */
export type SuggestedActionId = 'switch-evaluator' | 'switch-executor' | 'resume' | 'rollback' | 'review'

export interface SuggestedAction {
  readonly id: SuggestedActionId
  /** 一句可直接展示的中文建议（含该调哪个 op）。 */
  readonly label: string
}

const SUGGESTED_ACTIONS: Readonly<Record<BlockCategory, SuggestedAction>> = Object.freeze({
  'infra-timeout': {
    id: 'switch-evaluator',
    label: '切换评估模型或降低评估等级后继续（guard.switch role=evaluator resume=true）',
  },
  'infra-quota': {
    id: 'switch-executor',
    label: '额度/限流：切换执行模型后继续（guard.switch role=executor resume=true）',
  },
  'evidence-gap': {
    id: 'resume',
    label: '补齐缺失证据、补跑探针后点「继续运行」（guard.continue）',
  },
  'drift-detected': {
    id: 'rollback',
    label: '回滚到最近检查点后按原目标重跑（guard.rollback）',
  },
  'scope-violation': {
    id: 'rollback',
    label: '回滚越界改动，或先审批范围变更（guard.rollback）',
  },
  'human-gate': {
    id: 'review',
    label: '需要人工确认：处理该红线后点「继续运行」（guard.continue）',
  },
})

export function suggestedActionOf(category: BlockCategory): SuggestedAction {
  return SUGGESTED_ACTIONS[category]
}

const QUOTA_PATTERNS: readonly RegExp[] = [/quota/i, /rate[\s_-]?limit/i, /额度/, /余额不足/, /限流/, /(^|\D)429(\D|$)/]
const TIMEOUT_PATTERNS: readonly RegExp[] = [/超时/, /timeout/i, /timed\s*out/i, /etimedout/i, /deadline/i, /未在.*(时间|秒|分钟)内/]
const EVIDENCE_PATTERNS: readonly RegExp[] = [/insufficient/i, /证据不足/, /缺(少)?证据/, /证据缺失/, /没有证据/, /evidence[\s_-]?gap/i]
const DRIFT_PATTERNS: readonly RegExp[] = [/drift/i, /漂移/, /偏离/, /goal[\s_-]?alignment/i, /目标一致性/]
const SCOPE_PATTERNS: readonly RegExp[] = [
  /scope\s*外/i, /out[\s_-]?of[\s_-]?scope/i, /越界/, /写域/, /超出.*(范围|授权)/, /范围外/, /scope[.\s_-]?violation/i,
]

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some(pattern => pattern.test(text))
}

/**
 * 一句阻塞文案 → 六类之一。永远有答案：识别不了就是人工红线。
 *
 * 顺序是合同的一部分：`insufficient_quota` 两个词都命中，而它真正的修法是换额度/模型，
 * 不是补证据，所以额度必须先于 evidence；`scope 外改动` 又常常同时带着“超出范围”，
 * 所以 scope 只认明确越界的写法，`范围变更等待人工批准` 仍然落到 human-gate。
 */
export function classifyBlockText(text: string): BlockCategory {
  if (matchesAny(QUOTA_PATTERNS, text)) return 'infra-quota'
  if (matchesAny(TIMEOUT_PATTERNS, text)) return 'infra-timeout'
  if (matchesAny(EVIDENCE_PATTERNS, text)) return 'evidence-gap'
  if (matchesAny(DRIFT_PATTERNS, text)) return 'drift-detected'
  if (matchesAny(SCOPE_PATTERNS, text)) return 'scope-violation'
  return 'human-gate'
}

export interface BlockClassification {
  readonly category: BlockCategory
  readonly suggestedAction: SuggestedAction
}

const BLOCK_EVENT_TYPES = new Set(['run.blocked', 'task.blocked', 'scope.violation', 'setup.failed', 'review.milestone'])

/** 最后一条解释了阻塞的事件文本；台账里没有就 undefined。 */
function lastBlockEventText(events: readonly unknown[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const bag = plainRecord(events[index])
    if (bag === null || typeof bag.type !== 'string' || !BLOCK_EVENT_TYPES.has(bag.type)) continue
    for (const key of ['reason', 'failure', 'code', 'message']) {
      const value = bag[key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
  }
  return undefined
}

/**
 * 这轮运行现在有没有阻塞；有就给出分类与建议动作，没有就是 `undefined`。
 *
 * 任务级原因优先（`调用超时（60s×2）`、`额度/余额不足（QUOTA）`、`scope 外改动` 都写在
 * 那里，最具体），再退到运行级原因和最后一条解释性事件。
 */
export function blockClassificationOf(
  state: Pick<GuardState, 'status' | 'tasks' | 'goalBlocked'>,
  events: readonly unknown[],
): BlockClassification | undefined {
  const blockedTask = state.tasks.find(task => task.status === 'BLOCKED')
  const runBlocked = state.status === 'blocked' || state.goalBlocked !== undefined
  if (blockedTask === undefined && !runBlocked) return undefined
  const text = blockedTask?.blocked?.reason ?? state.goalBlocked ?? lastBlockEventText(events) ?? ''
  const category = classifyBlockText(text)
  return { category, suggestedAction: suggestedActionOf(category) }
}

/**
 * 这轮停机已经落盘的归因档位。
 *
 * 读的顺序与写的地方一一对应：任务的 `blocked.attribution` 最具体，其次是运行记录的
 * `attribution`，最后是 `state.jsonl` 里最近一条停机事件。三处都没有（旧台账 / 旧事件）
 * 就是 `unknown` —— 没记录不等于任何一类原因，也不抛错。
 */
export function recordedAttributionFor(
  state: Pick<GuardState, 'tasks' | 'attribution'>,
  events: readonly unknown[],
): StopAttributionKind {
  const blockedTask = state.tasks.find(task => task.status === 'BLOCKED')
  const fromTask = recordedAttributionOf(blockedTask?.blocked)
  if (fromTask !== 'unknown') return fromTask
  const fromRun = recordedAttributionOf(state)
  if (fromRun !== 'unknown') return fromRun
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const bag = plainRecord(events[index])
    if (bag === null || typeof bag.type !== 'string' || !BLOCK_EVENT_TYPES.has(bag.type)) continue
    const kind = recordedAttributionOf(bag)
    if (kind !== 'unknown') return kind
  }
  return 'unknown'
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value === null || typeof value !== 'object' || Array.isArray(value)
    ? null
    : value as Record<string, unknown>
}

const STATE_EVENT_TAIL_BYTES = 1_048_576

/**
 * 有界读 `state.jsonl`：只看尾部一个窗口，坏行跳过。
 *
 * 状态卡每 3 秒轮询一次，所以这里不能整文件重解析一遍；超过上限时从第一个换行处
 * 切，宁可少看几条老事件，也不能让一次读卡把面板拖死。
 */
async function readStateEvents(root: string): Promise<unknown[]> {
  let text = ''
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(join(root, 'state.jsonl'), 'r')
    const info = await handle.stat()
    if (info.size === 0) return []
    const readSize = Math.min(info.size, STATE_EVENT_TAIL_BYTES)
    const offset = info.size - readSize
    const buffer = Buffer.allocUnsafe(readSize)
    let filled = 0
    while (filled < readSize) {
      const { bytesRead } = await handle.read(buffer, filled, readSize - filled, offset + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    text = buffer.subarray(0, filled).toString('utf8')
    if (offset > 0) {
      const cut = text.indexOf('\n')
      text = cut < 0 ? '' : text.slice(cut + 1)
    }
  } catch {
    return []
  } finally {
    await handle?.close().catch(() => undefined)
  }
  const events: unknown[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      /* 一行坏 JSON 不能吞掉其余轨迹 */
    }
  }
  return events
}

/**
 * 状态卡读到的摘要：既有字段 + 这一版新增的协议字段。
 *
 * 为什么扩展类型放在这里而不是 `shared/redline-supervisor.ts`：这一版只动状态卡
 * 这条链路（U17/U18），共享类型的改由 U18 落 UI 时统一处理；宿主侧多出来的字段
 * 结构上兼容旧 `SupervisorSummary`，旧读者不受影响。
 */
export interface SupervisorStatusSummary extends SupervisorSummary {
  /** 这一轮按哪一档护栏准备；旧台账没有记录 = 未分级（缺省，不猜 L0/L2）。 */
  readonly guardTier?: GuardTier
  /** 结构化中断分类；没有阻塞时缺省。 */
  readonly blockCategory?: BlockCategory
  /** 运行级阻塞来源（`milestone` 需显式人工放行或回退，不能无确认直接继续）。 */
  readonly goalBlockKind?: 'milestone' | 'unrunnable' | 'spend-limit'
  /** 一键建议动作的展示文案；与 blockCategory 同生同灭。 */
  readonly suggestedAction?: string
  /** 稳定动作 id（switch-evaluator / switch-executor / resume / rollback / review）。 */
  readonly suggestedActionId?: SuggestedActionId
  /**
   * 这轮停机按 `attribution.ts` 归到哪一档；没有阻塞时缺省。
   *
   * 旧台账 / 旧事件没有记录时是 `unknown`（没判出来），不是第五类原因。
   */
  readonly attribution?: StopAttributionKind
  /**
   * 这段运行用的隔离检出由谁准备（`docs/23` §4.1/§4.2）。
   *
   * `'dsh'` = 宿主 `worktrees` 服务在它自己的池里建的；`'plugin'` = 插件自己建的
   * `.guard/worktrees/<runId>`（历史行为，也是老台账的默认含义）。没有工作树的
   * 运行不出现这个键。
   */
  readonly worktreeMode?: WorktreeMode
  /** 工作树分支（`guard/<runId>`）；没有工作时缺省。 */
  readonly worktreeBranch?: string
  /** 工作树目录的绝对路径；没有工作时缺省。 */
  readonly worktreePath?: string
  /**
   * 这一轮**启动时所在的分支**（`docs/23` §4.2/§4.6-2）。
   *
   * 这是完工卡「合并回启动分支」那一行的依据：显式 `worktreeFrom` 优先，否则是
   * 准备那一刻源仓 HEAD 的真实分支名。老台账、无工作树的运行、detached HEAD 都
   * 没有这个键——与共享类型 `SupervisorSummary` 的同名字段是同一事实。
   */
  readonly originBranch?: string
  /**
   * 这一轮声明的工作树已不再**属于本轮自己的可用检出**（被外部删除、归档回收，
   * 或者被换成另一个仓库的检出）。
   *
   * 只由**有 IO** 的 {@link findSupervisorRun} 判定：`summaryOf` 是纯读的同步
   * 组装，不 stat、不调 git，否则每 3 秒一次的状态卡轮询就会开始碰磁盘。
   *
   * 「目录还在」不是这个问题（R7 P1）：`stat` 跟随软链，一个被改指向**异仓**的
   * 检出既存在、又有 `.git`、还带着同名的 `dev`/`main`，于是卡片一边说「一切正常」
   * 一边把异仓的分支当成这一轮的合并目标报出来。所以判据是既有的
   * `checkoutUsability`：只有 `'ok'`（真目录 + 真检出 + 与本轮源项目同仓）才算不
   * 缺失，`'missing'` 与 `'foreign'` 都置真。
   */
  readonly worktreeMissing?: boolean
  /**
   * 合并之后的显式清理记录（`docs/26` §二十二 Q9）。
   *
   * 有这条记录 = 工作树**已被有意清理**，所以 `worktreeMissing` 不再为真：把"按计划
   * 清理掉了"报成"工作树缺失"是同一件事的两种相反说法。
   */
  readonly cleaned?: {
    readonly at: number
    readonly worktreeRemoved: boolean
    readonly branchDeleted: boolean
    readonly deletedTags: readonly string[]
  }
  /** 人工确认过的本地合并记录（`docs/23` §4.5；由合并引擎写入台账）。 */
  readonly merged?: {
    readonly from: string
    readonly fromSha: string
    readonly to: string
    readonly toSha: string
    readonly mergeSha: string
    readonly at: number
    readonly targetWorktreePath?: string
  }
  /**
   * 完工卡片可以直接提供的合并目标（`docs/23` §4.6-2）。
   *
   * 只在一轮**已完成**且有工作树的运行上探测：进行中的 run 每 3 秒轮询一次
   * 状态卡，不能为此反复跑 git。`checkedOutAt` 是该分支真正检出所在的 worktree
   * 路径；没有检出的目标只有 `branch`，绝不会出现 `checkedOutAt: undefined`。
   *
   * 这里故意用结构化内联类型而不是共享协议类型：`src/shared/redline-supervisor.ts`
   * 的 `SupervisorSummary` 由另一张卡扩展，宿主侧先按结构兼容落地。
   */
  readonly mergeTargets?: readonly { readonly branch: string; readonly checkedOutAt?: string }[]
  /**
   * 产品场景验收矩阵的量化进度（可选）。
   *
   * 老台账没有声明 `gates` 时这个键**不存在**，摘要保持原样；一旦声明就给出
   * `passed/total`、`gap` 与未通过 ID，模型只测快乐路径时差距会直接写在卡上。
   */
  readonly gateMatrix?: GateMatrix
  /** 同一矩阵的一行中文摘要，状态卡可直接展示（不是第二份数据）。 */
  readonly gateMatrixText?: string
  /**
   * 本 run 派出去的子代理条数（`tasks.json.subagents`）。
  *
   * **旧台账（没有 `subagents` 字段）不出现这个键**：向后兼容门的断言是「老台账的
   * 摘要键集不得增长」。缺这条键读成 0 条，与“确实一条都没记”是同一件事。
   */
  readonly subagentCount?: number
  /** 有子代理**被销毁**（进程内 disposed，而不是正常收口）时为 true；否则这个键不出现。 */
  readonly subagentDisposed?: boolean
  /**
   * 最近一次阻断性里程碑 / 收口审阅报告的绝对路径（宿主侧 `store.root/review/...`）。
   * 旧台账、没有阻断审阅或解析不到路径时缺省；卡片只在有它时挂可点击链接。
   */
  readonly reviewReportPath?: string
}

/** One non-empty string, or `undefined` — the shape the optional summary keys use. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function summaryOf(
  runId: string,
  state: GuardState,
  meta: RunMeta,
  pendingRequests: number,
  events: readonly unknown[],
  runRoot?: string,
): SupervisorStatusSummary {
  const done = state.tasks.filter(task => task.status === 'DONE').length
  // Same rule as the tool guard and the anchors: only a task that can actually
  // run now. A `TODO` whose dependency is still blocked is not "current".
  const active = runningTasks(state).at(0)?.id
    ?? state.tasks.find(task => task.status === 'BLOCKED')?.id
  // 旧台账的 run.json 可能没有（或带着非法的）guardTier：如实留空，不替它选档。
  const guardTier = isGuardTier(meta.guardTier) ? meta.guardTier : undefined
  const block = blockClassificationOf(state, events)
  const goalBlockKind = state.goalBlockKind
    ?? (state.goalBlocked?.includes('里程碑审阅未通过') === true ? 'milestone' as const : undefined)
  // Worktree facts, in this order: what the ledger declares, then what the host
  // recorded at prepare time, then the historical meaning of "enabled". A run
  // without a worktree has none of these keys — a legacy card keeps its keys.
  const worktreeMode = state.worktree.mode
    ?? (meta.worktreeMode === 'dsh' ? 'dsh' : state.worktree.enabled ? 'plugin' : undefined)
  const worktreeBranch = textOf(state.worktree.branch)
  const worktreePath = textOf(state.worktree.path)
  const originBranch = textOf(state.worktree.originBranch)
  const merged = state.merged
  const gateMatrix = gateMatrixOf(state)
  const visualWitnessCount = state.visual?.enabled === true
    ? events.filter(entry => entry !== null && typeof entry === 'object'
      && (entry as { type?: unknown }).type === 'visual.witness').length
    : undefined
  // 只有台账真的带了 `subagents` 才给这两个键：旧台账的摘要键集必须一字不增。
  const subagentStats = state.subagents === undefined ? undefined : subagentStatsOf(state)
  // 最近一次阻断性审阅报告的路径来自追加事件流（与状态卡同一条读取），不是
  // 从人类文案里猜文件名。报告在外面还是仓库内都由 runRoot 决定绝对路径。
  let reviewRelative: string | undefined
  for (const entry of events) {
    if (entry === null || typeof entry !== 'object') continue
    const row = entry as { readonly type?: unknown; readonly blocking?: unknown; readonly path?: unknown }
    if (row.type === 'task.reopened') {
      // A reopened task invalidates an older blocking review's report pointer.
      reviewRelative = undefined
      continue
    }
    if (row.type !== 'review.milestone') continue
    if (row.blocking === false) {
      // A passing/non-blocking review supersedes the older blocking pointer.
      reviewRelative = undefined
      continue
    }
    if (row.blocking === true && typeof row.path === 'string' && row.path.trim() !== '') {
      reviewRelative = row.path.trim()
    }
  }
  const milestoneBlocked = state.status === 'blocked'
    && (state.goalBlockKind === 'milestone'
      || state.goalBlocked?.includes('里程碑审阅未通过') === true
      || state.goalBlocked?.includes('最终验收未通过') === true)
  const reviewReportPath = !milestoneBlocked || reviewRelative === undefined || runRoot === undefined || runRoot === ''
    ? undefined
    : join(runRoot, reviewRelative)
  return {
    runId,
    phase: meta.phase,
    status: state.status,
    goal: state.goal,
    parallel: state.parallel,
    enforcement: state.enforcement,
    ...(guardTier === undefined ? {} : { guardTier }),
    ...(block === undefined
      ? {}
      : {
        blockCategory: block.category,
        suggestedAction: block.suggestedAction.label,
        suggestedActionId: block.suggestedAction.id,
        attribution: recordedAttributionFor(state, events),
      }),
    ...(goalBlockKind === undefined ? {} : { goalBlockKind }),
    // 审阅闸门的机器可读结论（旧台账没有 reviewGate = 不出现这个键，摘要键集不变）。
    // insufficient 是可重试的「未证明」，retryable=true 让界面/会话恢复走普通继续，
    // 只有 fail（返工耗尽）才需要显式 overrideMilestone。
    ...(state.reviewGate === undefined
      ? {}
      : {
        reviewGate: {
          outcome: state.reviewGate.outcome,
          round: state.reviewGate.round,
          final: state.reviewGate.final,
          retryable: state.reviewGate.outcome === 'insufficient',
        },
      }),
    done,
    total: state.tasks.length,
    ...(active === undefined ? {} : { currentTaskId: active }),
    tasks: state.tasks.map(task => ({
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.blocked === undefined ? {} : { blockedReason: task.blocked.reason }),
    })),
    pendingRequests,
    ...(state.goalBlocked === undefined ? {} : { blockedReason: state.goalBlocked }),
    ...(meta.setup.errorMessage === undefined ? {} : { setupError: `${meta.setup.failedStep ?? 'setup'}: ${meta.setup.errorMessage}` }),
    ...(worktreeMode === undefined ? {} : { worktreeMode }),
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(originBranch === undefined ? {} : { originBranch }),
    ...(gateMatrix === null
      ? {}
      : { gateMatrix, gateMatrixText: gateMatrixLine(gateMatrix) }),
    // Copied field by field: the card is a wire shape, so an unknown future key
    // must not ride along, and `targetWorktreePath` only appears when it exists.
    ...(state.cleaned === undefined
      ? {}
      : {
        cleaned: {
          at: state.cleaned.at,
          worktreeRemoved: state.cleaned.worktreeRemoved,
          branchDeleted: state.cleaned.branchDeleted,
          deletedTags: [...state.cleaned.deletedTags],
        },
      }),
    ...(merged === undefined
      ? {}
      : {
        merged: {
          from: merged.from,
          fromSha: merged.fromSha,
          to: merged.to,
          toSha: merged.toSha,
          mergeSha: merged.mergeSha,
          at: merged.at,
          ...(merged.targetWorktreePath === undefined ? {} : { targetWorktreePath: merged.targetWorktreePath }),
          ...(merged.libRebuildRequired === true ? { libRebuildRequired: true } : {}),
        },
      }),
    ...(state.evaluator === undefined ? {} : { evaluatorModel: routeLabel(state.evaluator) }),
    // The fallback exists independently of the primary: a run that follows the
    // session model can still have a configured fallback, and hiding it would
    // hide the only "switch and continue" action the card can offer.
    ...(state.evaluatorFallback === undefined ? {} : { evaluatorFallbackModel: routeLabel(state.evaluatorFallback) }),
    ...(state.executor === undefined ? {} : { executorModel: routeLabel(state.executor) }),
    ...(state.executorFallback === undefined ? {} : { executorFallbackModel: routeLabel(state.executorFallback) }),
    ...(state.activeExecutor === undefined ? {} : { activeExecutorModel: routeLabel(state.activeExecutor) }),
    ...(state.visual?.enabled === true ? { visualWitness: true, visualWitnessCount } : {}),
    ...(subagentStats === undefined ? {} : { subagentCount: subagentStats.count }),
    ...(subagentStats?.disposed === true ? { subagentDisposed: true } : {}),
    ...(reviewReportPath === undefined ? {} : { reviewReportPath }),
    ...(meta.mirror.issueUrl === undefined && meta.mirror.reason === undefined && meta.mirror.lastError === undefined
      ? {}
      : {
        mirror: {
          ...(meta.mirror.issueUrl === undefined ? {} : { issueUrl: meta.mirror.issueUrl }),
          ...(meta.mirror.reason === undefined ? {} : { reason: meta.mirror.reason }),
          ...(meta.mirror.lastError === undefined ? {} : { lastError: meta.mirror.lastError }),
        },
      }),
    // 卡里声明过花费口径时才有这个键：actual 是账单 token，alert 只提醒不停，
    // stopReason 只在显式硬上限命中时出现。逐字段复制，未来字段不搭车。
    ...(state.spend === undefined
      ? {}
      : {
        spend: {
          actual: state.spend.actual,
          ...(state.spend.estimate === undefined ? {} : { estimate: state.spend.estimate }),
          ...(state.spend.limit === undefined ? {} : { limit: state.spend.limit }),
          ...(state.spend.alert === undefined ? {} : { alert: state.spend.alert }),
          ...(state.spend.stopReason === undefined ? {} : { stopReason: state.spend.stopReason }),
        },
      }),
    updatedAt: state.updatedAt,
  }
}

/**
 * 没有活跃 agent 时的运行查找（`docs/26` §十九 G14–G17）。
 *
 * 这条路径以前读 `supervisor/<sessionId>.json`：一个挂在仓库之外的单槽索引，专门为了
 * 「重启之后会话说不出自己的工作区」而写。它是**第二真相源** —— 索引与
 * `run.json.sessionId` 可以不一致，而世界只有一个事实：这条运行此刻挂载在哪个会话，
 * 写在 `run.json.sessionId` 里。所以索引删了，这里改成从台账反查：
 *
 *   1. 只扫**所有工作区共用**的插件数据布局。另外两个布局（`.guard/runs`、
 *      `docs/guard`）是工作区相对路径，而这条路径恰恰不知道该用哪个工作区 ——
 *      拿一个猜出来的 `cwd` 去扫别的项目，比找不到更糟。
 *   2. 命中多条时取 `tasks.json.updatedAt` 最新的一条：`run.json` 记的是挂载与镜像，
 *      真正"这一轮推进到哪"写在台账里。
 *   3. 用命中项自己记录的 owner 再走一次完整的 {@link findSupervisorRun}，于是三种布局、
 *      合并目标、工作树可用性与活着的 agent 那条路径读的是同一套判定。
 *
 * `null` 表示"这个会话没有可读的 L2 运行"，与"读不出来"不是一回事：读不出来的目录在
 * 这里与不存在等价，调用方仍然有 L1 规则卡那条兜底。
 */
export async function findSupervisorRunWithoutAgent(
  sessionId: string,
  home: string | null | undefined,
  ctx?: unknown,
): Promise<SupervisorStatusSummary | null> {
  const scanned = await scanRuns({ cwd: '', home, modes: ['plugin-data'] })
  const candidates = scanned.filter(run => run.meta.sessionId === sessionId)
  if (candidates.length === 0) return null
  let best: { readonly run: (typeof candidates)[number]; readonly state: GuardState } | null = null
  for (const run of candidates) {
    const state = await readJson<GuardState>(join(run.root, 'tasks.json'))
    if (state === null) continue
    if (best === null || state.updatedAt > best.state.updatedAt) best = { run, state }
  }
  if (best === null) return null
  // 插件数据台账总会记下 owner；记不下来的旧台账无法证明它属于哪个项目，宁可答"没有"，
  // 也不拿"某个工作区"去替它认领。
  const owner = textOf(best.run.meta.sourceWorkspace) ?? textOf(best.run.meta.workspace)
  if (owner === undefined) return null
  return await findSupervisorRun(owner, sessionId, home, owner, ctx)
}

/**
 * True when the checkout this run declares is no longer a usable checkout of it.
 *
 * The question is never "does the directory exist": `stat` follows symlinks, so a
 * run path retargeted at ANOTHER repository answered "present" forever and the
 * completion card then told its human about that repository's branches (R7 P1).
 * `checkoutUsability(owner, checkout)` is the one predicate the rest of the plugin
 * already uses for this, and it answers existence, "is it a checkout at all" and
 * "is it still OUR repository" in that order — only `'ok'` is not missing.
 *
 * `owner` is the SOURCE project (`meta.sourceWorkspace ?? ownerCwd ?? meta.workspace`),
 * never the runtime checkout: a live session has been moved into that checkout,
 * and `checkoutUsability(checkout, checkout)` compares one directory with itself.
 * `ownerCwd` is what makes the PLUGIN layout answerable — it records its checkout
 * in `workspace` and has no `sourceWorkspace` at all.
 *
 * Both modes are asked, because a plugin checkout under `.guard/worktrees/<runId>`
 * can be deleted or retargeted exactly like a host one, and `docs/23` §4.4-4 puts
 * no mode on the rule. What the mode still decides is WHEN the question applies: a
 * `'dsh'` run whose checkout does not exist YET (`worktreePending`) is answered
 * without spawning git at all, and a run that declares no worktree is not asked.
 * `checkoutUsability` itself spawns nothing for a path that is not there.
 */
const WORKTREE_USABLE_CACHE_TTL_MS = 10_000
const WORKTREE_USABLE_CACHE = new Map<string, { readonly at: number; readonly ok: boolean }>()

async function worktreeMissingOf(state: GuardState, owner: string): Promise<boolean> {
  if (!state.worktree.enabled) return false
  // 已经**按计划**清理过的运行，它的检出"不在"是结果而不是故障（`docs/26` §二十二 Q9）。
  if (state.cleaned !== undefined) return false
  const path = textOf(state.worktree.path)
  if (path === undefined) return false
  // A pending DSH checkout is absent BY DESIGN until `finalizeDshWorktreeRun`
  // writes the host's result; warning about it would fire on the normal path.
  if (state.worktree.mode === 'dsh' && state.worktree.pending !== false) return false
  // An owner that cannot be named (a hand-edited ledger) can never prove the two
  // repositories equal, and the whole probe is a proof: not provable is missing.
  if (owner === '') return true
  // Fast stat check catches deleted worktrees immediately without spawning git;
  // cache the expensive `checkoutUsability` result briefly keyed on resolved
  // realpath so 3s polls do not spawn 2 git processes every tick.
  let realPath: string | null = null
  try {
    await lstat(path)
    realPath = await realpath(path)
  } catch {
    return true
  }
  const cacheKey = `${owner}\u0000${realPath}`
  const now = Date.now()
  const cached = WORKTREE_USABLE_CACHE.get(cacheKey)
  if (cached !== undefined && now - cached.at < WORKTREE_USABLE_CACHE_TTL_MS) {
    return !cached.ok
  }
  const ok = await checkoutUsability(owner, path) === 'ok'
  if (WORKTREE_USABLE_CACHE.size > 256) WORKTREE_USABLE_CACHE.clear()
  WORKTREE_USABLE_CACHE.set(cacheKey, { at: now, ok })
  return !ok
}

/**
 * The merge targets the completion card may offer, or `undefined` when there are none.
 *
 * Gated hard on "a finished run that really has a worktree": this is the only
 * shape that has a merge decision to make, and an in-flight run must not pay for
 * git probes on a card that polls every few seconds.
 *
 * `owner` is the run's SOURCE project — the same repository question `docs/23`
 * §4.6-2 asks. Asking the runtime checkout instead (R7 P1) handed a run whose
 * checkout had been swapped for another repository that repository's `dev`/`main`
 * as "the branches you can merge into".
 *
 * Every failure — not a repository, no commits, git missing, git throwing — is
 * "no targets", and NEVER a reason to drop the summary: an empty button row is
 * recoverable, a vanished status card is not.
 */
async function mergeTargetsOfRun(
  state: GuardState,
  owner: string,
): Promise<SupervisorStatusSummary['mergeTargets']> {
  if (state.status !== 'completed') return undefined
  if (!state.worktree.enabled) return undefined
  if (textOf(state.worktree.branch) === undefined) return undefined
  const facts = await repoFacts(owner).catch(() => null)
  const sourceBranch = textOf(state.worktree.branch)
  const originBranch = textOf(state.worktree.originBranch)
  // The branch this run was STARTED from leads the row, because "merge back where
  // I came from" is the common answer and a custom base (`release/x`) is a legal
  // local branch the historical candidate list can never name. The probe is the
  // SAME one `repoFacts` uses, and every doubt answers "not this one": unsafe
  // shape, the run branch itself, a `guard/` branch, or no local ref at all.
  //
  // `worktreeMissing` has already been decided by the caller; a damaged checkout
  // never reaches here, so this reads the OWNER project and not the checkout.
  let originTarget: { branch: string; checkedOutAt?: string } | undefined
  if (facts?.isGit === true && sourceBranch !== undefined && originBranch !== undefined
    && isSafeBaseBranchRef(originBranch)
    && originBranch !== sourceBranch
    && !originBranch.startsWith(GUARD_BRANCH_PREFIX)
    && await hasRef(owner, `refs/heads/${originBranch}`)) {
    // Reuse the fact list's answer when it already knows this branch (it is also
    // a historical target): that list came from the same `worktree list` this
    // instant, so "no checkout" there is final. Only an origin the list never
    // names costs one more probe. Never a second parser.
    const known = facts.mergeTargets?.find(target => target.branch === originBranch)
    const checkedOutAt = known === undefined
      ? (await targetBranchCheckout(owner, originBranch))?.path
      : known.checkedOutAt
    originTarget = { branch: originBranch, ...(checkedOutAt === undefined ? {} : { checkedOutAt }) }
  }
  // Field by field: the card is a wire shape, so a future key in the facts must
  // not ride along, and an absent checkout must stay absent (never `undefined`).
  const rest = (facts?.mergeTargets ?? [])
    .filter(target => target.branch !== originBranch)
    .map(target => ({
      branch: target.branch,
      ...(target.checkedOutAt === undefined ? {} : { checkedOutAt: target.checkedOutAt }),
    }))
  if (originTarget !== undefined) return [originTarget, ...rest]
  // No legal origin branch: the historical answer, byte for byte. An empty list
  // stays `undefined` (no targets) instead of becoming an empty row.
  return rest.length === 0 ? undefined : rest
}

/**
 * Summarize the newest run mounted for one session.
 *
 * All three layouts are scanned: a plugin-data run (the default for a new run),
 * a `.guard/runs` workspace copy and the historical `docs/guard` ledger. The
 * caller may pass the harness home it already holds; omitting it falls back to
 * the default home so a card read still finds the run after a restart.
 *
 * `ownerCwd` is the caller's own view of the run's SOURCE project (the session
 * header), and it is OPTIONAL so every historical call keeps its exact answer.
 * It exists because one layout cannot name its owner from the ledger at all: a
 * `'plugin'` worktree run records `workspace: <repo>/.guard/worktrees/<runId>`
 * — the checkout itself — and no `sourceWorkspace`, so the ledger-only fallback
 * resolved the owner to the checkout and the two questions below compared one
 * directory with itself. See {@link worktreeMissingOf}.
 */
export async function findSupervisorRun(
  cwd: string,
  sessionId: string,
  home?: string | null,
  ownerCwd?: string,
  ctx?: unknown,
): Promise<SupervisorStatusSummary | null> {
  const runs = await scanRuns({ cwd, home, workspace: cwd })
  // Pick the newest run for this session FIRST before reading `state.jsonl`
  // and running git probes, so historical runs for the same session do not
  // multiply I/O on every status poll.
  let bestCandidate: { readonly run: (typeof runs)[number]; readonly state: GuardState } | null = null
  for (const run of runs) {
    if (run.meta.sessionId !== sessionId) continue
    const state = await readJson<GuardState>(join(run.root, 'tasks.json'))
    if (state === null) continue
    if (bestCandidate === null || state.updatedAt > bestCandidate.state.updatedAt) {
      bestCandidate = { run, state }
    }
  }
  if (bestCandidate === null) return null
  const { run, state } = bestCandidate
  const events = await readStateEvents(run.root)
  let pendingRequests = 0
  try {
    const files = await readdir(join(run.root, 'requests'))
    for (const file of files) {
      const request = await readJson<ScopeChangeRequest>(join(run.root, 'requests', file))
      if (request?.status === 'pending') pendingRequests += 1
    }
  } catch { /* no requests directory */ }
  const base = summaryOf(run.runId, state, run.meta, pendingRequests, events, run.root)
  // 停在里程碑/最终验收闸门时，把那次审阅的具体缺陷与批次一并交给卡片：
  // 人要看的是「哪几件事没做好」，不是一句「见 review/round-1.md」。
  // 只在确实 blocked + 审阅闸门时读报告；运行恢复 active 后这个键就消失。
  const blockingReview = state.status === 'blocked'
    && (state.goalBlockKind === 'milestone'
      || state.goalBlocked?.includes('里程碑审阅未通过') === true
      || state.goalBlocked?.includes('最终验收未通过') === true)
    ? await blockingReviewSummaryOf(run.root, events)
    : undefined
  const withReview = blockingReview === undefined ? base : { ...base, blockingReview }
  const owner = textOf(run.meta.sourceWorkspace) ?? textOf(ownerCwd) ?? textOf(run.meta.workspace) ?? cwd
  const worktreeMissing = await worktreeMissingOf(state, owner)
  const marked = worktreeMissing ? { ...withReview, worktreeMissing: true } : withReview
  const targets = worktreeMissing
    ? undefined
    : await mergeTargetsOfRun(state, owner)
  const withTargets = targets === undefined ? marked : { ...marked, mergeTargets: targets }
  // 完成汇总只在运行确实 completed 且调用方给得出宿主 ctx 时出现：旧调用/旧摘要
  // 的键集一字不增；任何会话读取失败都在聚合内部降级为“缺失”，不让整张卡消失。
  if (withTargets.status !== 'completed' || ctx === undefined) return withTargets
  const completionSummary = await completionSummaryOf({
    state,
    rootSessionId: textOf(run.meta.sessionId) ?? sessionId,
    ctx,
  }).catch(() => undefined)
  return completionSummary === undefined ? withTargets : { ...withTargets, completionSummary }
}

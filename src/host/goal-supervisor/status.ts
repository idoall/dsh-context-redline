/** Locate and summarize the supervisor run attached to one session. */

import { lstat, mkdir, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
 * 不新增第二份状态：循环、评估器、side-eval 写的是什么，这里就读什么。未知文案落到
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

const BLOCK_EVENT_TYPES = new Set(['run.blocked', 'task.blocked', 'eval.unavailable', 'scope.violation', 'setup.failed', 'review.milestone', 'side_eval.skipped'])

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

export const SUPERVISOR_TRAJECTORY_LIMIT = 5
const TRAJECTORY_TEXT_LIMIT = 200

/** 一条 Side-Eval 护航轨迹（有界、纯 JSON，界面直接渲染）。 */
export interface SupervisorSideEvalTrace {
  readonly at: number
  readonly kind: 'done' | 'nudge' | 'skipped'
  /** 判定状态；`skipped` 时是跳过原因（timeout / unavailable / unparseable …）。 */
  readonly status?: string
  /** 触发它的规则 id（当前事件尚未携带；字段保留给后续规则层）。 */
  readonly rule?: string
  readonly finding?: string
  readonly nudge?: string
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value === null || typeof value !== 'object' || Array.isArray(value)
    ? null
    : value as Record<string, unknown>
}

function boundedText(value: unknown, max: number = TRAJECTORY_TEXT_LIMIT): string | undefined {
  if (typeof value !== 'string') return undefined
  // 轨迹是一行摘要，不是 nudge 全文：换行/制表符压成空格，再截断。
  const flat = value.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= max ? flat : flat.slice(0, max) + '…'
}

/** `ok:false` = 字段在、但不是字符串：这行事件是坏的，整行不展示（不抹成“没有”）。 */
type TextField = { readonly ok: true; readonly value?: string } | { readonly ok: false }

function textField(bag: Record<string, unknown>, key: string): TextField {
  const value = bag[key]
  if (value === undefined) return { ok: true }
  const text = boundedText(value)
  return text === undefined ? { ok: false } : { ok: true, value: text }
}

/** 一行 `state.jsonl` → 一条轨迹；`null` = 这一行不能安全展示。 */
function traceOf(raw: unknown): SupervisorSideEvalTrace | null {
  const bag = plainRecord(raw)
  if (bag === null) return null
  const kind = bag.type === 'side_eval.done'
    ? 'done' as const
    : bag.type === 'side_eval.nudge'
      ? 'nudge' as const
      : bag.type === 'side_eval.skipped'
        ? 'skipped' as const
        : null
  if (kind === null) return null
  // 跨不过 JSON 的值（循环引用、BigInt、函数）不能进摘要：整条事件跳过，
  // 让缺的是一条轨迹，而不是让整个状态卡崩掉。
  try { JSON.stringify(raw) } catch { return null }
  const at = bag.at
  if (typeof at !== 'number' || !Number.isFinite(at)) return null
  const finding = textField(bag, 'finding')
  if (!finding.ok) return null
  const rule = textField(bag, 'rule')
  if (!rule.ok) return null
  const nudge = textField(bag, 'nudge')
  if (!nudge.ok) return null
  let status: TextField = textField(bag, 'status')
  if (!status.ok) return null
  if (status.value === undefined && kind === 'skipped') {
    // 没判定的那条只说明“为什么跳过”：原因就是它的状态。
    for (const key of ['reason', 'failure', 'code']) {
      const attempted = textField(bag, key)
      if (!attempted.ok) return null
      if (attempted.value !== undefined) { status = attempted; break }
    }
  }
  return {
    at,
    kind,
    ...(status.value === undefined ? {} : { status: status.value }),
    ...(rule.value === undefined ? {} : { rule: rule.value }),
    ...(finding.value === undefined ? {} : { finding: finding.value }),
    ...(nudge.value === undefined ? {} : { nudge: nudge.value }),
  }
}

/**
 * 最近 `limit` 条 Side-Eval 护航轨迹，最新在前。
 *
 * 只读 `side_eval.done/nudge/skipped` 三种事件：别的审计事件不是“护航”，混进来只会
 * 把一条真正的旁路判定挤出卡片。
 */
export function sideEvalTrajectoryOf(
  events: readonly unknown[],
  limit: number = SUPERVISOR_TRAJECTORY_LIMIT,
): SupervisorSideEvalTrace[] {
  const rows: SupervisorSideEvalTrace[] = []
  for (const raw of events) {
    const trace = traceOf(raw)
    if (trace !== null) rows.push(trace)
  }
  // 同一毫秒的两条按写入顺序倒排：后写的才是更新的那条。
  return rows
    .map((trace, index) => ({ trace, index }))
    .sort((left, right) => right.trace.at - left.trace.at || right.index - left.index)
    .slice(0, Math.max(0, Math.trunc(limit)))
    .map(entry => entry.trace)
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
  readonly goalBlockKind?: 'milestone' | 'unrunnable'
  /** 一键建议动作的展示文案；与 blockCategory 同生同灭。 */
  readonly suggestedAction?: string
  /** 稳定动作 id（switch-evaluator / switch-executor / resume / rollback / review）。 */
  readonly suggestedActionId?: SuggestedActionId
  /** 最近的 Side-Eval 护航轨迹（最多 5 条，最新在前）；老台账是空数组。 */
  readonly trajectory: readonly SupervisorSideEvalTrace[]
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
  const trajectory = sideEvalTrajectoryOf(events)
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
      }),
    ...(goalBlockKind === undefined ? {} : { goalBlockKind }),
    trajectory,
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
    ...(meta.mirror.issueUrl === undefined && meta.mirror.reason === undefined && meta.mirror.lastError === undefined
      ? {}
      : {
        mirror: {
          ...(meta.mirror.issueUrl === undefined ? {} : { issueUrl: meta.mirror.issueUrl }),
          ...(meta.mirror.reason === undefined ? {} : { reason: meta.mirror.reason }),
          ...(meta.mirror.lastError === undefined ? {} : { lastError: meta.mirror.lastError }),
        },
      }),
    updatedAt: state.updatedAt,
  }
}

/** Newest run whose `run.json` points at `sessionId`; `null` when none exists. */
/**
 * One remembered mount: enough to find the run directory again after the agent
 * is gone (tab closed, or the process restarted and has not re-attached yet).
 */
export interface SupervisorIndexEntry {
  readonly cwd: string
  readonly runId: string
  readonly updatedAt: number
}

/**
 * Record where this session's run lives, outside the repository.
 *
 * `guard.supervisor` needs a live agent to learn the workspace, so without this
 * an ordinary restart made the whole card vanish with no explanation — a run
 * whose ledger was sitting on disk the entire time.
 */
export async function rememberSupervisorRun(
  dir: string | null,
  entry: { readonly sessionId: string; readonly cwd: string; readonly runId: string },
): Promise<void> {
  if (dir === null) return
  try {
    await mkdir(dir, { recursive: true })
    const payload: SupervisorIndexEntry = { cwd: entry.cwd, runId: entry.runId, updatedAt: Date.now() }
    await writeFile(join(dir, `${entry.sessionId}.json`), JSON.stringify(payload), 'utf8')
  } catch {
    /* the index is a convenience, never a reason to fail a mount */
  }
}

/** Read back one remembered mount; `null` when this session never had one. */
export async function recallSupervisorRun(
  dir: string | null,
  sessionId: string,
): Promise<SupervisorIndexEntry | null> {
  if (dir === null) return null
  const entry = await readJson<SupervisorIndexEntry>(join(dir, `${sessionId}.json`))
  if (entry === null) return null
  return typeof entry.cwd === 'string' && entry.cwd !== '' && typeof entry.runId === 'string'
    ? entry
    : null
}

/**
 * Drop one remembered mount.
 *
 * A handoff moves the run to a new session: keeping `<oldSessionId>.json`
 * would leave an index entry for a session that no longer owns anything. The
 * index is only a convenience, so a missing directory or a raced unlink is a
 * quiet no-op, never a failed handoff.
 */
export async function forgetSupervisorRun(dir: string | null, sessionId: string, runId: string): Promise<void> {
  if (dir === null || sessionId === '' || runId === '') return
  // One session can carry several runs; the index holds only the newest mount.
  // Never delete another run's pointer just because this one was handed off.
  const entry = await recallSupervisorRun(dir, sessionId)
  if (entry !== null && entry.runId !== runId) return
  try {
    await rm(join(dir, `${sessionId}.json`), { force: true })
  } catch {
    /* best effort: the authoritative binding is run.json */
  }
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
  const base = summaryOf(run.runId, state, run.meta, pendingRequests, events)
  const owner = textOf(run.meta.sourceWorkspace) ?? textOf(ownerCwd) ?? textOf(run.meta.workspace) ?? cwd
  const worktreeMissing = await worktreeMissingOf(state, owner)
  const marked = worktreeMissing ? { ...base, worktreeMissing: true } : base
  const targets = worktreeMissing
    ? undefined
    : await mergeTargetsOfRun(state, owner)
  return targets === undefined ? marked : { ...marked, mergeTargets: targets }
}

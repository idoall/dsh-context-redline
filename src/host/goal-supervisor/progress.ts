/**
 * 效率熔断：连续若干轮没有“新东西”才停。
 *
 * 一轮结束只看三类信号，任一新增即算有进展：
 *   1. 工作区/提交 diff 的内容指纹变了（`changeHash`）；
 *   2. 出现新的证据文件内容（探针证据看内容哈希，验收证据看**内容指纹**）；
 *   3. 出现新的命令执行记录（`commands` 集合新增成员）。
 *
 * 阈值按任务类型放松，但只有一类：**实验/调优**要多轮对比调参，2 轮空转就停会
 * 把一条正常的实验链拦腰截断，所以它拿到 4 轮预算；普通任务仍是 2 轮。阈值只有
 * 这一份（{@link progressFuseLimitOf}），审计不再自己写 `>= 2`。
 *
 * 第一轮就是基线：没有任何信号记 1 连击，下一轮仍然没有就熔断。
 * 旧实现（`STALL_LIMIT=3` + diff/probe 两个哈希）已经迁移到这里，
 * 不再有第二套判定；`STALL_LIMIT` 只作为旧名字保留。
 *
 * 只改 `notes.md` **不**是逃生通道：台账目录本来就不在工作区 diff 里，也不在
 * 证据集合里，所以写一页废话笔记不会重置连击。续命只能靠新的证据、新的命令结果
 * 或真实代码改动。
 */

import type { SupervisedHandoffTaskKind } from '../../shared/redline-card-plan'

/** 连续多少轮没有新东西就停。表格 S1/S2 钉住 2。 */
export const PROGRESS_FUSE_LIMIT = 2

/**
 * 实验/调优任务的熔断阈值。
 *
 * 为什么不是对所有任务都放宽：普通任务连续两轮没有新改动/新证据/新命令，基本就是
 * 在原地空转；把这条底线整体放宽等于给所有运行多烧两轮。实验型多轮对比是**任务
 * 声明的形态**（`kind:'experiment'`），只有它拿到更长的预算。
 */
export const EXPERIMENT_PROGRESS_FUSE_LIMIT = 4

/** 旧名字，保留给既有导入与历史说明；值与 {@link PROGRESS_FUSE_LIMIT} 同源。 */
export const STALL_LIMIT = PROGRESS_FUSE_LIMIT

/**
 * 一条任务适用的熔断阈值：`experiment` 是 4，其余（含缺省 behavior）是 2。
 *
 * 纯函数，唯一一份判定：审计用 `>= progressFuseLimitOf(task.kind)`，文案里写的
 * 也是实际触发时的连击数，不在别处再写一个 `2` 或 `4`。
 */
export function progressFuseLimitOf(kind?: SupervisedHandoffTaskKind): number {
  return kind === 'experiment' ? EXPERIMENT_PROGRESS_FUSE_LIMIT : PROGRESS_FUSE_LIMIT
}

/** 一轮的可比较快照。字符串都用来做集合差，调用方负责给出稳定身份。 */
export interface ProgressSignals {
  /** 工作区/提交 diff 的内容指纹；没有改动时缺省（不是空串哈希）。 */
  readonly changeHash?: string
  /** 证据文件身份（探针证据与验收证据都用内容指纹）。 */
  readonly evidence: readonly string[]
  /** 命令执行记录身份（`probeId:result` / `smoke:result`）。 */
  readonly commands: readonly string[]
}

/** 上一轮落盘的快照 + 连击。 */
export interface ProgressRecord {
  readonly signals: ProgressSignals
  readonly streak: number
}

/** 纯判定结果：三类信号各自是否新增，以及新的连击。 */
export interface ProgressVerdict {
  readonly newChange: boolean
  readonly newEvidence: boolean
  readonly newCommand: boolean
  readonly progressed: boolean
  readonly streak: number
}

function addedOf(previous: readonly string[] | undefined, current: readonly string[]): boolean {
  const before = new Set(previous ?? [])
  return current.some(value => !before.has(value))
}

/**
 * 判定一轮有没有新进展。纯函数，不读盘、不看时钟。
 *
 * `previous` 缺省（第一轮，或旧台账没有 `signals`）时，本轮只当基线：
 * 有信号记 0，没有信号记 1。旧台账已有的 `streak` 不继续加，避免升级后
 * 拿旧计数误停一次。
 */
export function nextProgressOf(previous: ProgressRecord | undefined, current: ProgressSignals): ProgressVerdict {
  const base = previous?.signals
  const newChange = current.changeHash !== undefined && current.changeHash !== base?.changeHash
  const newEvidence = addedOf(base?.evidence, current.evidence)
  const newCommand = addedOf(base?.commands, current.commands)
  const progressed = newChange || newEvidence || newCommand
  const streak = progressed ? 0 : previous === undefined || base === undefined ? 1 : previous.streak + 1
  return { newChange, newEvidence, newCommand, progressed, streak }
}

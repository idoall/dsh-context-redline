/**
 * 效率熔断：连续两轮没有“新东西”才停。
 *
 * 一轮结束只看三类信号，任一新增即算有进展：
 *   1. 工作区/提交 diff 的内容指纹变了（`changeHash`）；
 *   2. 出现新的证据文件（`evidence` 集合新增成员）；
 *   3. 出现新的命令执行记录（`commands` 集合新增成员）。
 *
 * 第一轮就是基线：没有任何信号记 1 连击，第二轮仍然没有就熔断。
 * 旧实现（`STALL_LIMIT=3` + diff/probe 两个哈希）已经迁移到这里，
 * 不再有第二套判定；`STALL_LIMIT` 只作为旧名字保留。
 */

/** 连续多少轮没有新东西就停。表格 S1/S2 钉住 2。 */
export const PROGRESS_FUSE_LIMIT = 2

/** 旧名字，保留给既有导入与历史说明；值与 {@link PROGRESS_FUSE_LIMIT} 同源。 */
export const STALL_LIMIT = PROGRESS_FUSE_LIMIT

/** 一轮的可比较快照。字符串都用来做集合差，调用方负责给出稳定身份。 */
export interface ProgressSignals {
  /** 工作区/提交 diff 的内容指纹；没有改动时缺省（不是空串哈希）。 */
  readonly changeHash?: string
  /** 证据文件身份（探针证据用内容哈希，验收证据用路径）。 */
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

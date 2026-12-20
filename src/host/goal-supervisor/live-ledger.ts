/**
 * 本进程**最后一次写出去**的台账，按运行目录各存一份。
 *
 * 为什么需要它：子会话的工具护栏是**同步**的，没法 `await` 一次读盘，过去只能
 * 靠后台至多每秒刷新一次的旧快照作答。那一秒的快照本身就是谎话：主会话刚批准
 * 扩范围，子会话在同一个一秒里写新放行的文件，护栏却拒绝了台账其实已经允许的写入。
 *
 * 本进程里每一次台账写入本来就只经过一个地方（`GuardStore.update` /
 * `GuardStore.mutate`），所以最新状态可以就地发布、再同步读回来。跨进程的写入者
 * 仍然要走 `subagent-guard.ts` 里的异步刷新；这个登记表只消除**同进程**的延迟，
 * 也正是缺陷描述的那种情形。
 *
 * 刻意做成有上限：一次 `dsh web` 可能开几百个运行目录，永不遗忘的登记表会把
 * 每份台账都留到进程结束。
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { GuardState } from './schema'

/** 本进程最多记住几份台账，超过就整表重来。 */
const LIVE_LIMIT = 256

interface LiveEntry {
  readonly state: GuardState
  /** 发布顺序：读取方只采纳比自己的快照**严格更新**的那一次。 */
  readonly seq: number
}

const LIVE = new Map<string, LiveEntry>()
/** 单调递增的发布计数：`updatedAt` 在同一毫秒内可能重复。 */
let publishedSeq = 0

/**
 * 一个运行目录的身份：解析过、且不带结尾分隔符。
 *
 * 与 store 加锁时用的是同一套解析，这样「我刚写过的运行目录」和「我正在护栏的
 * 运行目录」永远不可能是同一个目录的两个不同键。解析不出来的路径（目录已被删）
 * 保留它的规范化拼写。
 */
export function ledgerKey(root: string): string {
  const normalized = resolve(root).replace(/\/+$/, '')
  try {
    const native = (realpathSync as unknown as { native?: (value: string) => string }).native
    const real = typeof native === 'function' ? native(normalized) : realpathSync(normalized)
    return real.replace(/\/+$/, '')
  } catch {
    return normalized
  }
}

/**
 * 发布一次写入刚落定的状态。由 `GuardStore` 在持锁状态下调用。
 *
 * store **先**写 `tasks.json`、**后**发布，所以已发布的条目永远不会比对应的
 * 盘读更旧。正是这个先后顺序，让同步读取方可以信任它。
 */
export function publishLedgerState(root: string, state: GuardState): void {
  if (LIVE.size >= LIVE_LIMIT && !LIVE.has(ledgerKey(root))) LIVE.clear()
  publishedSeq += 1
  LIVE.set(ledgerKey(root), { state, seq: publishedSeq })
}

/** 某个运行目录的发布序号（本进程从没写过时为 0）。 */
export function liveLedgerSeqOf(root: string): number {
  return LIVE.get(ledgerKey(root))?.seq ?? 0
}

/** 某个运行目录已发布的条目；本进程没写过就是 `undefined`。 */
export function liveLedgerEntryOf(root: string): LiveEntry | undefined {
  return LIVE.get(ledgerKey(root))
}

/** 本进程为某个运行目录写过的最新状态，没有则 `undefined`。 */
export function liveLedgerStateOf(root: string): GuardState | undefined {
  return LIVE.get(ledgerKey(root))?.state
}

/**
 * 丢掉一个运行目录的已发布状态；不给目录就是整表清空。
 *
 * 既是测试注入点，也是 detach 钩子：留下陈旧条目会让之后重新挂上同一目录的
 * 附件从一个本进程已不再拥有的台账作答（运行目录可以删掉后用同一个 id 重建）。
 */
export function forgetLedgerState(root?: string): void {
  if (root === undefined) {
    LIVE.clear()
    return
  }
  LIVE.delete(ledgerKey(root))
}

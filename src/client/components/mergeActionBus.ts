/**
 * 督导宿主写动作的跨挂载面共享总线（review-execution-r8 P2-2 / P2-3 / P3-2）。
 *
 * 同一会话可有多个挂载面/组件实例共享总线（当前 UI 入口 SupervisorDock 及其内
 * 条件挂载的 WorktreeMergeArea 也订阅同一总线）。所有宿主写动作（合并/清理/回退/
 * 放行/继续/换气/切模型）都必须在这里登记带代次的 token；任一面开始后其他挂载面必须：
 *   1. 立即进入在途禁用（所有写按钮不可再发，handler 入口还会同步复查）；
 *   2. 通过同步 action-start 通知立即清零已武装的二次确认态——不依赖 React
 *      渲染后 effect 观察布尔中间态，所以同一事件批处理里 start→同步 throw→end
 *      也能清零武装态（P2-3）；
 *   3. 结算成功后收到刷新通知，重读宿主摘要（完成态轮询已停也不依赖轮询）。
 *
 * 状态按 sessionId 维护（同一会话内的所有挂载面共享），token 绑定发起时的
 * sessionId / runId / 代次（generation）。只有 token 仍是当前代、且会话与
 * run 都匹配、且确实仍在当前 token 集合里时才允许结算；旧请求（跨会话、跨 run、
 * 已删除条目/已结算 token 的迟到 finally）不得解除新动作的禁用（P2-3）。
 *
 * 条目生命周期（P3-2）：当 tokens / listeners / refreshListeners / startListeners
 * 全部为空时立即从 entries 删除会话条目，长周期多会话不会永久累积；条目删除后
 * 旧 token 不在新集合中，endMergeAction 仍返回 false 且不触发通知。
 *
 * 摘要观察序（review-execution-r12 P2）：nextSummarySequence /
 * lastObservedSummarySequence / lastSummaryRunId 不属于可回收条目，单独按
 * sessionId 持久保存在模块级 Map 中。条目回收后再重建，序号仍继续单调，
 * 旧观察序号永远不会因归零而重新被接受。内存边界：每个见过的 sessionId 只保留
 * 一个固定大小的小对象（三个字段），不随 token/订阅回收释放；客户端进程内见过的
 * 会话数有限，这一取舍是为了正确性，避免条目生命周期把“代次”一起清掉。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'

export interface MergeActionToken {
  readonly sessionId: string
  readonly runId: string
  readonly generation: number
  readonly id: number
}

interface MergeActionEntry {
  runId: string | null
  generation: number
  readonly tokens: Set<MergeActionToken>
  readonly listeners: Set<() => void>
  /** 刷新订阅按 owner 标识登记：写动作发起面已经应用了自己的动作回包，
   *  共享刷新只通知其它挂载面，避免自己重读旧快照把动作回包覆盖掉（r9 P1）。 */
  readonly refreshListeners: Map<symbol, () => void>
  /** 同步 action-start 通知：startMergeAction 内同步调用，用于立即清零武装态（P2-3）。 */
  readonly startListeners: Set<() => void>
}

/** 摘要观察序状态：按 sessionId 持久保存，不随 entries 条目回收而重置。 */
interface SummaryObservationState {
  /** 下一次摘要读取将取得的单调观察序列。 */
  nextSequence: number
  /** 已接受的最新摘要观察序列：更早发起的读取迟到返回时整份丢弃。 */
  lastObservedSequence: number
  /** 本会话最近一次观察到的摘要 runId（可为 null）：与在途 token 分开记录，
   *  让 old→null→new 与切会话再切回时也能识别 run 已切换。 */
  lastRunId: string | null
}

const entries = new Map<string, MergeActionEntry>()
const observationStates = new Map<string, SummaryObservationState>()
let nextTokenId = 0

function observationStateOf(sessionId: string): SummaryObservationState {
  let state = observationStates.get(sessionId)
  if (state === undefined) {
    state = { nextSequence: 0, lastObservedSequence: 0, lastRunId: null }
    observationStates.set(sessionId, state)
  }
  return state
}

function entryOf(sessionId: string): MergeActionEntry {
  let entry = entries.get(sessionId)
  if (entry === undefined) {
    entry = {
      runId: null,
      generation: 1,
      tokens: new Set(),
      listeners: new Set(),
      refreshListeners: new Map(),
      startListeners: new Set(),
    }
    entries.set(sessionId, entry)
  }
  return entry
}

function emit(entry: MergeActionEntry): void {
  for (const listener of [...entry.listeners]) {
    try {
      listener()
    } catch {
      // 某一个挂载面的订阅回调异常不得阻断其它面收到禁用/恢复通知。
    }
  }
}

/** 同步 action-start 通知：订阅回调在 startMergeAction 栈内同步执行（P2-3）。 */
function emitStart(entry: MergeActionEntry): void {
  for (const listener of [...entry.startListeners]) {
    try {
      listener()
    } catch {
      // 单个挂载面的确认态清零异常不得阻断其它面或请求本身。
    }
  }
}

/** 条目回收：四类引用都为空才删除，避免误删仍有挂载面订阅/在途 token 的条目。 */
function releaseIfEmpty(sessionId: string, entry: MergeActionEntry): void {
  if (entries.get(sessionId) !== entry) return
  if (entry.tokens.size > 0
    || entry.listeners.size > 0
    || entry.refreshListeners.size > 0
    || entry.startListeners.size > 0) return
  entries.delete(sessionId)
}

/**
 * 开始一次督导宿主写动作（合并/清理/回退/放行/继续/换气/切模型）：返回拥有
 * 本次动作的 token；同一 run 内可并存多个 token（调用方在入口同步检查 busy）。
 */
export function startMergeAction(sessionId: string, runId: string): MergeActionToken {
  if (sessionId === '') {
    return { sessionId, runId, generation: 0, id: ++nextTokenId }
  }
  const entry = entryOf(sessionId)
  if (entry.runId !== null && entry.runId !== runId) {
    // 同一会话换了 run = 新的一代：旧 run 的在途动作全部作废，不能锁住或解锁新 run。
    entry.generation += 1
    entry.tokens.clear()
  }
  entry.runId = runId
  const token: MergeActionToken = {
    sessionId,
    runId,
    generation: entry.generation,
    id: ++nextTokenId,
  }
  entry.tokens.add(token)
  // 先同步通知武装态清零，再通知订阅者进入禁用：即使请求随后同步 throw 并在
  // 同一事件批处理里 end，武装态也已经清零（P2-3）。
  emitStart(entry)
  emit(entry)
  return token
}

/**
 * 结束一次写动作：只有 token 仍是当前代、会话与 run 都匹配且确实仍在
 * 当前集合里时才清零 busy/通知订阅者；旧 token / 已删除条目的 token 的迟到
 * finally 返回 false 且无副作用。
 */
export function endMergeAction(token: MergeActionToken): boolean {
  if (token.sessionId === '') return false
  const entry = entries.get(token.sessionId)
  if (entry === undefined) return false
  if (entry.runId !== token.runId) return false
  if (entry.generation !== token.generation) return false
  if (!entry.tokens.delete(token)) return false
  emit(entry)
  releaseIfEmpty(token.sessionId, entry)
  return true
}

/**
 * 同一会话内 run 切换：推进该会话的代次并清空旧 run 的在途 token，使旧动作的
 * 迟到回包无法清零新动作的 busy。只改指定 sessionId/runId 的条目，不波及其它
 * 会话；会话切换不得调用本函数（旧会话 token 由请求自身 finally 结算，r9 P2-2）。
 */
export function invalidateMergeActionScope(sessionId: string, runId: string): void {
  if (sessionId === '') return
  const entry = entries.get(sessionId)
  if (entry === undefined) return
  if (entry.runId !== null && entry.runId !== runId) return
  const had = entry.tokens.size > 0
  entry.generation += 1
  entry.tokens.clear()
  entry.runId = null
  if (had) emit(entry)
  releaseIfEmpty(sessionId, entry)
}

/**
 * 发起一次摘要读取前登记单调观察序列（per-session）。读取回包必须带着这个
 * 序列进入 claimSummaryObservation / observeMergeActionSummaryRun：只有序列
 * 不早于当前已观察代次才允许应用快照或错误，否则整份丢弃（r11 P2）。
 */
export function beginSummaryObservation(sessionId: string): number {
  if (sessionId === '') return 0
  // 观察序状态不属于可回收条目：面板关闭重开后序号仍继续单调（r12 P2）。
  // 这里不创建 entries 条目，避免仅一次在途读取就让空会话条目常驻。
  const state = observationStateOf(sessionId)
  state.nextSequence += 1
  return state.nextSequence
}

/**
 * 接受一次摘要观察并推进已观察代次：序列不早于当前代次才算新鲜；过期返回
 * false，不改变任何总线状态。等号用于允许先 claim 再进入 observe 的同一次观察。
 */
export function claimSummaryObservation(sessionId: string, sequence: number): boolean {
  if (sessionId === '' || !Number.isInteger(sequence) || sequence <= 0) return false
  const state = observationStates.get(sessionId)
  if (state === undefined) return false
  if (sequence < state.lastObservedSequence) return false
  state.lastObservedSequence = sequence
  return true
}

/**
 * 观察某会话最新摘要的 runId（当前由 SupervisorDock 的 applySnapshot 调用；
 * 同一会话的多个挂载面共用这一份 per-session 记录，review-execution-r10 P2-2）。
 *
 * 只要同一会话的摘要 runId 与上次观察不同（含 old→null→new），立即作废旧 run 的
 * 在途 token；不依赖条件挂载的 WorktreeMergeArea 是否还在（Dock 折叠会卸载它，
 * 切会话再切回时它的 scopeRef 也属于别的会话）。另外若总线里仍有旧 run 的在途
 * token（例如旧摘要由另一挂载面发起、本面此前没见过），也一并作废，避免旧请求
 * 一直挂着时新 run 的写按钮被永久锁死。
 *
 * 切走会话本身不会调用本函数，因此同会话切回 A 且 runId 未变时旧 token 仍保留到
 * 请求自身 finally 结算（r9 P2-2）。
 *
 * review-execution-r11 P2：观察必须带读取发起时的单调序列。另一个挂载面已经
 * 观察到更新的摘要时，本面迟到的旧 run 快照整份丢弃——不倒退 lastSummaryRunId、
 * 不调用 invalidateMergeActionScope，否则会误作废当前新 run 的在途 token。不能
 * 用「runId 不同就拒绝」代替顺序判断：A→B→A 回到同 runId 的新轮次必须按新序列接受。
 * 返回 false 表示该观察已过期，调用方不得再应用本面摘要/错误。
 */
export function observeMergeActionSummaryRun(
  sessionId: string,
  runId: string | null,
  sequence: number,
): boolean {
  if (sessionId === '') return false
  if (!claimSummaryObservation(sessionId, sequence)) return false
  const state = observationStates.get(sessionId)
  if (state === undefined) return false
  const previousRunId = state.lastRunId
  state.lastRunId = runId
  if (previousRunId !== null && previousRunId !== runId) {
    invalidateMergeActionScope(sessionId, previousRunId)
  }
  const current = entries.get(sessionId)
  if (current !== undefined && current.runId !== null && current.runId !== runId) {
    invalidateMergeActionScope(sessionId, current.runId)
  }
  return true
}

/** 当前是否有任一挂载面的宿主写动作在途（同一 session 共享）。 */
export function mergeActionBusyOf(sessionId: string): boolean {
  if (sessionId === '') return false
  const entry = entries.get(sessionId)
  return entry !== undefined && entry.tokens.size > 0
}

export function subscribeMergeAction(sessionId: string, listener: () => void): () => void {
  if (sessionId === '') return () => {}
  const entry = entryOf(sessionId)
  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
    releaseIfEmpty(sessionId, entry)
  }
}

/**
 * 任一宿主写动作成功后的摘要刷新通知（同一会话的其它挂载面重读宿主摘要）。
 * `skipOwner` 是发起动作那一面的刷新订阅 owner：它已经直接应用了自己的动作回包，
 * 不再用一次读回覆盖该回包（r9 P1）；不传则通知全部订阅者（合并/清理路径）。
 */
export function notifyMergeActionRefresh(sessionId: string, skipOwner?: symbol): void {
  if (sessionId === '') return
  const entry = entries.get(sessionId)
  if (entry === undefined) return
  for (const [owner, listener] of [...entry.refreshListeners]) {
    if (skipOwner !== undefined && owner === skipOwner) continue
    try {
      listener()
    } catch {
      // 单个挂载面的刷新异常不影响其它面。
    }
  }
}

export function subscribeMergeActionRefresh(sessionId: string, listener: () => void): () => void {
  return subscribeMergeActionRefreshOwned(sessionId, Symbol('merge-refresh-listener'), listener)
}

function subscribeMergeActionRefreshOwned(
  sessionId: string,
  owner: symbol,
  listener: () => void,
): () => void {
  if (sessionId === '') return () => {}
  const entry = entryOf(sessionId)
  entry.refreshListeners.set(owner, listener)
  return () => {
    if (entry.refreshListeners.get(owner) === listener) entry.refreshListeners.delete(owner)
    releaseIfEmpty(sessionId, entry)
  }
}

/** 同步 action-start 订阅：在 startMergeAction 内同步触发（P2-3）。 */
export function subscribeMergeActionStart(sessionId: string, listener: () => void): () => void {
  if (sessionId === '') return () => {}
  const entry = entryOf(sessionId)
  entry.startListeners.add(listener)
  return () => {
    entry.startListeners.delete(listener)
    releaseIfEmpty(sessionId, entry)
  }
}

export function useMergeActionBusy(sessionId: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeMergeAction(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => mergeActionBusyOf(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 任何同会话写动作开始时同步回调：用于立即清零本面武装态，不依赖渲染后的 busy 中间态。 */
export function useMergeActionStart(sessionId: string, callback: () => void): void {
  const callbackRef = useRef(callback)
  // 提交后再同步 ref：渲染期直接赋值会在 React 并发渲染被丢弃时污染已提交订阅。
  useLayoutEffect(() => { callbackRef.current = callback })
  useEffect(() => {
    if (sessionId === '') return undefined
    return subscribeMergeActionStart(sessionId, () => { callbackRef.current() })
  }, [sessionId])
}

/**
 * 订阅其它挂载面的写动作成功刷新；返回「通知其它挂载面」的函数（自动跳过本面订阅）。
 */
export function useMergeActionRefresh(sessionId: string, callback: () => void): () => void {
  const callbackRef = useRef(callback)
  // 与 useMergeActionStart 同理：只在提交后同步最新回调，避免被丢弃的渲染写入。
  useLayoutEffect(() => { callbackRef.current = callback })
  const ownerRef = useRef<symbol | null>(null)
  useEffect(() => {
    if (sessionId === '') return undefined
    const owner = Symbol('merge-refresh-hook')
    ownerRef.current = owner
    const off = subscribeMergeActionRefreshOwned(sessionId, owner, () => { callbackRef.current() })
    return () => {
      if (ownerRef.current === owner) ownerRef.current = null
      off()
    }
  }, [sessionId])
  return useCallback((): void => {
    notifyMergeActionRefresh(sessionId, ownerRef.current ?? undefined)
  }, [sessionId])
}

/** 测试/诊断用：当前仍保留在总线里的会话条目数（P3-2 长周期不残留）。 */
export function mergeActionEntryCount(): number {
  return entries.size
}

/** 测试/诊断用：某会话当前持久的摘要观察序状态（只读快照）。 */
export function mergeActionSummaryObservationOf(sessionId: string): {
  readonly lastObservedSequence: number
  readonly lastSummaryRunId: string | null
} | undefined {
  const state = observationStates.get(sessionId)
  if (state === undefined) return undefined
  return {
    lastObservedSequence: state.lastObservedSequence,
    lastSummaryRunId: state.lastRunId,
  }
}

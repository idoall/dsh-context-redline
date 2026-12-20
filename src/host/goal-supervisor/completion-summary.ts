/**
 * 已完成督导运行的任务完成汇总：墙钟耗时 + 主任务与全部子任务（含递归子会话）的 Token 明细。
 *
 * 口径：
 *   - 总耗时 = max(0, completedAt - createdAt)，主任务行同值；并行子任务不累加。
 *   - Token = redlineTimeline.cost 的 uncached（输入）/ output / cacheRead / cacheWrite 四桶之和，
 *     跨全部 provider / model / 计费时段累加；不计算价格。
 *   - 会话读不到投影或 cost 缺失 = 该行 tokensAvailable=false，绝不当 0 计入合计；
 *     主任务缺失时总计字段全部缺省，complete=false，missingSessions 列出缺失的会话 id。
 *   - 只在 state.status === 'completed' 且调用方给出 ctx 时计算；旧调用与旧摘要键集不变。
 */

import type {
  SupervisorCompletionSession,
  SupervisorCompletionSummary,
} from '../../shared/redline-supervisor'
import type { GuardState, SupervisorSubagent } from './schema'
import { SUBAGENT_PURPOSE_UNREPORTED } from './subagent-ledger'

const CACHE_LIMIT = 32
/** 每个宿主 ctx 一份小型缓存（按根会话 + runId + 完成/更新时间 + 台账签名分键）。 */
let summaryCache = new WeakMap<object, Map<string, SupervisorCompletionSummary>>()

/** 仅供测试/热重载：丢弃全部完成汇总缓存。 */
export function clearCompletionSummaryCache(): void {
  summaryCache = new WeakMap<object, Map<string, SupervisorCompletionSummary>>()
}

export interface CompletionSummaryInput {
  readonly state: GuardState
  /** 主任务（root）会话 id。 */
  readonly rootSessionId: string
  /** 宿主 Context；缺省表示没有可读会话投影的来源，不计算。 */
  readonly ctx: unknown
}

interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
  readonly model?: string
}

interface CatalogChild {
  readonly sessionId: string
  readonly name?: string
  readonly createdAt?: number
}

interface Descriptor {
  readonly sessionId?: string
  readonly name?: string
  readonly purpose?: string
  readonly startedAt?: number
  readonly endedAt?: number
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function propOf(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

function nonNegativeOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 从宿主 ctx 上安全地取一个服务（get 可能缺失或抛错）。 */
function serviceOf(ctx: unknown, name: string): Record<string, unknown> | undefined {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  const get = propOf(ctx, 'get')
  if (typeof get !== 'function') return undefined
  try {
    return recordOf((get as (key: string) => unknown).call(ctx, name)) ?? undefined
  } catch {
    return undefined
  }
}

/** `redlineTimeline.cost` 的严格解析：读不全就整体判为不可读，绝不拿部分数字或少算当 0。 */
export function tokensOfTimeline(timeline: unknown): TokenUsage | undefined {
  const state = recordOf(timeline)
  if (state === null) return undefined
  const cost = recordOf(propOf(state, 'cost'))
  if (cost === null) return undefined
  let uncached = 0
  let cacheRead = 0
  let cacheWrite = 0
  let output = 0
  let leaves = 0
  const models = new Set<string>()
  for (const modelsRaw of Object.values(cost)) {
    const modelMap = recordOf(modelsRaw)
    if (modelMap === null) return undefined
    for (const [model, usageRaw] of Object.entries(modelMap)) {
      const periods = recordOf(usageRaw)
      if (periods === null) return undefined
      if (model !== '') models.add(model)
      for (const periodRaw of Object.values(periods)) {
        const buckets = recordOf(periodRaw)
        if (buckets === null) return undefined
        const nextUncached = nonNegativeOf(buckets.uncached)
        const nextCacheRead = nonNegativeOf(buckets.cacheRead)
        const nextCacheWrite = nonNegativeOf(buckets.cacheWrite)
        const nextOutput = nonNegativeOf(buckets.output)
        if (nextUncached === undefined || nextCacheRead === undefined
          || nextCacheWrite === undefined || nextOutput === undefined) return undefined
        uncached += nextUncached
        cacheRead += nextCacheRead
        cacheWrite += nextCacheWrite
        output += nextOutput
        leaves += 1
      }
    }
  }
  if (leaves === 0) return undefined
  const stateModel = textOf(propOf(state, 'model'))
  const model = models.size === 1 ? [...models][0] : models.size === 0 ? stateModel : undefined
  return {
    inputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: uncached + output + cacheRead + cacheWrite,
    ...(model === undefined ? {} : { model }),
  }
}

/** 优先同进程 live session 的投影；读不到再退回 sessionQuery 的观察租约（读完释放）。 */
async function readSessionUsage(ctx: unknown, sessionId: string): Promise<TokenUsage | undefined> {
  if (sessionId === '') return undefined
  const sessions = serviceOf(ctx, 'sessions')
  const projections = serviceOf(ctx, 'sessionProjections')
  const get = sessions?.get
  const stateOf = projections?.stateOf
  if (typeof get === 'function' && typeof stateOf === 'function') {
    try {
      const session = (get as (id: string) => unknown).call(sessions, sessionId)
      if (session !== undefined && session !== null) {
        const usage = tokensOfTimeline((stateOf as (session: unknown, key: string) => unknown).call(projections, session, 'redlineTimeline'))
        if (usage !== undefined) return usage
      }
    } catch { /* fall through to the observation path */ }
  }
  const query = serviceOf(ctx, 'sessionQuery')
  const observe = query?.observeSession
  if (typeof observe !== 'function') return undefined
  let observation: unknown
  try {
    observation = await (observe as (id: string, options: unknown) => Promise<unknown>).call(query, sessionId, { projectionMode: 'all' })
  } catch {
    return undefined
  }
  try {
    const projectionsRaw = propOf(observation, 'projections')
    const values = propOf(projectionsRaw, 'values')
    const timeline = recordOf(propOf(values, 'redlineTimeline')) ?? recordOf(propOf(projectionsRaw, 'redlineTimeline'))
    return tokensOfTimeline(timeline)
  } catch {
    return undefined
  } finally {
    const dispose = propOf(observation, 'dispose')
    if (typeof dispose === 'function') {
      try { await (dispose as () => unknown).call(observation) } catch { /* release failure never breaks the summary */ }
    }
  }
}

/** 递归后代列表；服务不可用/失败返回空，由台账并集兜底。 */
async function listCatalogChildren(ctx: unknown, rootSessionId: string): Promise<CatalogChild[]> {
  const subagents = serviceOf(ctx, 'subagents')
  const list = subagents?.listDescendants
  if (typeof list !== 'function' || rootSessionId === '') return []
  let raw: unknown
  try {
    raw = await (list as (root: string) => Promise<unknown>).call(subagents, rootSessionId)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const children: CatalogChild[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    const row = recordOf(entry)
    if (row === null) continue
    if (row.kind === 'diagnostic') continue
    if (row.kind !== undefined && row.kind !== 'child') continue
    const sessionId = textOf(row.id)
    if (sessionId === undefined || sessionId === rootSessionId || seen.has(sessionId)) continue
    seen.add(sessionId)
    const name = textOf(row.label) ?? textOf(row.name)
    const createdAt = nonNegativeOf(row.createdAt)
    children.push({
      sessionId,
      ...(name === undefined ? {} : { name }),
      ...(createdAt === undefined ? {} : { createdAt }),
    })
  }
  return children
}

function ledgerRowsOf(state: GuardState): SupervisorSubagent[] {
  const raw = (state as { readonly subagents?: unknown }).subagents
  if (!Array.isArray(raw)) return []
  return raw.filter((row): row is SupervisorSubagent => recordOf(row) !== null)
}

function purposeOf(value: unknown): string | undefined {
  const text = textOf(value)
  return text === undefined || text === SUBAGENT_PURPOSE_UNREPORTED ? undefined : text
}

function durationOf(startedAt: number | undefined, endedAt: number | undefined, completedAt: number): number | undefined {
  if (startedAt === undefined) return undefined
  const end = endedAt ?? completedAt
  return Math.max(0, end - startedAt)
}

function cacheKeyOf(input: CompletionSummaryInput, createdAt: number, completedAt: number): string {
  const state = input.state
  const ledger = ledgerRowsOf(state)
    .map((row) => {
      const bag = recordOf(row) ?? {}
      const name = textOf(bag.name) ?? ''
      const purpose = textOf(bag.purpose) ?? ''
      return [
        textOf(bag.sessionId) ?? '',
        String(nonNegativeOf(bag.startedAt) ?? ''),
        String(nonNegativeOf(bag.endedAt) ?? ''),
        name,
        purpose,
      ].join(':')
    })
    .join('|')
  const runId = textOf(propOf(recordOf(state), 'runId')) ?? ''
  return [input.rootSessionId, runId, String(createdAt), String(completedAt), ledger].join('\u0000')
}

/** 计算一次完成汇总（带按 ctx 隔离的小型缓存）。非 completed / 无 ctx 返回 undefined。 */
export async function completionSummaryOf(input: CompletionSummaryInput): Promise<SupervisorCompletionSummary | undefined> {
  const { state, rootSessionId, ctx } = input
  if (state.status !== 'completed' || ctx === null || ctx === undefined) return undefined
  if (typeof ctx !== 'object' && typeof ctx !== 'function') return undefined
  const createdAt = nonNegativeOf(state.createdAt) ?? nonNegativeOf(state.completedAt) ?? nonNegativeOf(state.updatedAt) ?? 0
  const completedAt = nonNegativeOf(state.completedAt) ?? nonNegativeOf(state.updatedAt) ?? createdAt
  const elapsedMs = Math.max(0, completedAt - createdAt)
  const key = cacheKeyOf(input, createdAt, completedAt)
  const cache = summaryCache.get(ctx)
  const cached = cache?.get(key)
  if (cached !== undefined) return cached

  const [mainUsage, catalog] = await Promise.all([
    readSessionUsage(ctx, rootSessionId),
    listCatalogChildren(ctx, rootSessionId),
  ])

  const byId = new Map<string, Descriptor>()
  const order: string[] = []
  for (const child of catalog) {
    if (byId.has(child.sessionId)) continue
    byId.set(child.sessionId, {
      sessionId: child.sessionId,
      ...(child.name === undefined ? {} : { name: child.name }),
      ...(child.createdAt === undefined ? {} : { startedAt: child.createdAt }),
    })
    order.push(child.sessionId)
  }
  const anonymous: Descriptor[] = []
  for (const row of ledgerRowsOf(state)) {
    const sessionId = textOf(row.sessionId)
    const name = textOf(row.name)
    const purpose = purposeOf(row.purpose)
    const startedAt = nonNegativeOf(row.startedAt)
    const endedAt = nonNegativeOf(row.endedAt)
    if (sessionId === undefined) {
      anonymous.push({
        ...(name === undefined ? {} : { name }),
        ...(purpose === undefined ? {} : { purpose }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
      })
      continue
    }
    if (sessionId === rootSessionId) continue
    const previous = byId.get(sessionId)
    if (previous === undefined) order.push(sessionId)
    const mergedName = name ?? previous?.name
    const mergedPurpose = purpose ?? previous?.purpose
    const mergedStartedAt = startedAt ?? previous?.startedAt
    const mergedEndedAt = endedAt ?? previous?.endedAt
    byId.set(sessionId, {
      sessionId,
      ...(mergedName === undefined ? {} : { name: mergedName }),
      ...(mergedPurpose === undefined ? {} : { purpose: mergedPurpose }),
      ...(mergedStartedAt === undefined ? {} : { startedAt: mergedStartedAt }),
      ...(mergedEndedAt === undefined ? {} : { endedAt: mergedEndedAt }),
    })
  }
  const descriptors: Descriptor[] = [
    ...order.map(id => byId.get(id)).filter((row): row is Descriptor => row !== undefined),
    ...anonymous,
  ]
  const subUsages = await Promise.all(descriptors.map(row => (
    row.sessionId === undefined ? Promise.resolve(undefined) : readSessionUsage(ctx, row.sessionId)
  )))

  const sessions: SupervisorCompletionSession[] = [
    {
      role: 'main',
      ...(rootSessionId === '' ? {} : { sessionId: rootSessionId }),
      ...(mainUsage?.model === undefined ? {} : { model: mainUsage.model }),
      elapsedMs,
      ...(mainUsage === undefined
        ? {}
        : {
          inputTokens: mainUsage.inputTokens,
          outputTokens: mainUsage.outputTokens,
          cacheReadTokens: mainUsage.cacheReadTokens,
          cacheWriteTokens: mainUsage.cacheWriteTokens,
          totalTokens: mainUsage.totalTokens,
        }),
      tokensAvailable: mainUsage !== undefined,
    },
  ]
  descriptors.forEach((row, index) => {
    const usage = subUsages[index]
    const elapsedMs = durationOf(row.startedAt, row.endedAt, completedAt)
    sessions.push({
      role: 'subagent',
      ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
      ...(row.name === undefined ? {} : { name: row.name }),
      ...(row.purpose === undefined ? {} : { purpose: row.purpose }),
      ...(usage?.model === undefined ? {} : { model: usage.model }),
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      ...(usage === undefined
        ? {}
        : {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          totalTokens: usage.totalTokens,
        }),
      tokensAvailable: usage !== undefined,
    })
  })
  const missingSessions: string[] = []
  for (const row of sessions) {
    if (!row.tokensAvailable && row.sessionId !== undefined) missingSessions.push(row.sessionId)
  }
  const mainAvailable = mainUsage !== undefined
  const sumOf = (pick: (row: SupervisorCompletionSession) => number | undefined): number | undefined => {
    if (!mainAvailable) return undefined
    let total = 0
    for (const row of sessions) {
      if (!row.tokensAvailable) continue
      total += pick(row) ?? 0
    }
    return total
  }
  const inputTokens = sumOf(row => row.inputTokens)
  const outputTokens = sumOf(row => row.outputTokens)
  const cacheReadTokens = sumOf(row => row.cacheReadTokens)
  const cacheWriteTokens = sumOf(row => row.cacheWriteTokens)
  const totalTokens = sumOf(row => row.totalTokens)
  const summary: SupervisorCompletionSummary = {
    elapsedMs,
    createdAt,
    completedAt,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    complete: sessions.every(row => row.tokensAvailable),
    ...(missingSessions.length === 0 ? {} : { missingSessions }),
    sessions,
  }
  // 只缓存完整读到的结果：某次投影暂时不可读时，下一次状态轮询应能重试并恢复，
  // 而不是把不完整汇总永久留在缓存里。
  if (summary.complete) {
    const bucket = summaryCache.get(ctx) ?? new Map<string, SupervisorCompletionSummary>()
    if (bucket.size >= CACHE_LIMIT) {
      const oldest = bucket.keys().next().value
      if (oldest !== undefined) bucket.delete(oldest)
    }
    bucket.set(key, summary)
    summaryCache.set(ctx, bucket)
  }
  return summary
}

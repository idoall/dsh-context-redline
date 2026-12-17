/**
 * The projection warm-up: a one-pass background backfill that gives every
 * stored session its `redlineActivity` + `redlineTimeline` rows — run on
 * demand, the first time its only reader opens.
 *
 * The overview's heatmap, KPI band, and session cards read the session
 * list's projection column, which serves durable cache rows only (zero-I/O).
 * A session folded before a projection unit existed — `redlineActivity` on
 * upgrade, `redlineTimeline` for a session that predates the plugin — or
 * whose rows went version-stale (a `stateVersion` bump, e.g. the timeline's
 * `lastUser` preview) has no usable row until it next goes live, so the
 * heatmap would stay empty, the KPI band would undercount, and the cards
 * would show their no-data note and no preview indefinitely. The cache's
 * cold-read ladder closes exactly that gap. Across the supported harness
 * range there are two faces:
 *   - legacy (0.2.3 and earlier): `sessionProjectionCache.cachedSnapshot` /
 *     `coldSnapshot` read the stored log, seed each unit from its cached rows,
 *     fold the remainder, and write the refreshed checkpoint back;
 *   - current (0.3.0-rc.3): the cache serves rows through
 *     `checkpointRowsForHeader` / `checkpointRowsFor` and checkpoints live
 *     sessions through `write`, while `sessionProjections.getProjectionsFromCache`
 *     decodes the header-only view; a cold refold opens the stored log through
 *     `sessionData.open(id, { mode: 'read' })`, folds the registered units, and
 *     persists the rows through `sessionProjectionCache.write(session)`.
 *
 * The pass runs when summoned, not at boot. The dashboard is the rows' only
 * reader, so an at-startup warm-up would make every deployment cold-read its
 * whole corpus on every boot whether the dashboard is ever opened or not —
 * and a legacy log the running harness refuses to migrate (a v0 artifact
 * carrying events outside the released migration surface) would re-attempt
 * and re-report on every boot, for nothing. Instead the client POSTs
 * `/api/dsh-context-redline/backfill` when the dashboard first opens
 * (overviewPanel.tsx); the host answers at once and runs the pass once per
 * process — later opens (and later POSTs) are no-ops, and the pass arms
 * regardless of which of the two halves composes first.
 *
 * OPTIONAL BY CONTRACT: the connection / sessionQuery / sessionProjectionCache
 * / sessionPersistence / sessions services compose on every standard
 * deployment, but a deployment may strip any of them — both halves ride
 * deferred injects, every face is re-proved structurally before use, and
 * each session's read is isolated (one unreadable log costs just itself,
 * logged). A deployment whose client cannot mount the trigger route (no
 * connection service, no exact-route registry) simply never runs the pass —
 * the same deployments could not open the dashboard to read the rows anyway.
 * Live sessions are skipped: they fold every unit themselves and checkpoint
 * on the mandatory points, so a cold write would only race them. Skips are
 * accounted, not spammed: a log the harness refuses to migrate is permanent
 * and source-side — its per-session detail drops to debug and the pass ends
 * with one summary info line; only unexpected per-session failures keep
 * their own warn.
 */

import type { Context } from '@deepseek-ai/cordis'
import { interruptedTurnClosers, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'

/** The plugin's warm-up trigger route, under the authenticated `/api` fence. */
export const BACKFILL_ROUTE = '/api/dsh-context-redline/backfill'

/**
 * 回填运行所需的必需服务清单（单一真相源）：缺失探测与 runner 注入共用这一份，
 * 避免两处清单各自增删后出现“注入等待某服务但缺失探测不报它”的分叉。
 */
const REQUIRED_SERVICES = ['sessionQuery', 'sessionProjectionCache', 'sessionPersistence', 'sessions'] as const

/**
 * modern cache 形态额外要求的两个服务（单一真相源）：只有缓存暴露
 * checkpointRowsForHeader/write 且不走 legacy 面时，runner 才需要等这两个
 * 服务 ACTIVE；legacy 面不要求它们。缺失探测与 runner 的嵌套 inject 共用此清单。
 */
const MODERN_ADAPTER_SERVICES = ['sessionData', 'sessionProjections'] as const

/** 需要记录提供者 fiber 的服务清单：基础必需服务 + modern 适配额外前置服务。 */
const WATCHED_SERVICES = [...REQUIRED_SERVICES, ...MODERN_ADAPTER_SERVICES] as const

/** 两个 modern 前置面缺失时的可行动原因（解析器与缺失探测共用文案，保持单一真相源）。 */
const SESSION_DATA_REQUIRED_REASON = '0.3 projection cache requires sessionData.open'
const SESSION_PROJECTIONS_REQUIRED_REASON = '0.3 projection cache requires sessionProjections.getProjectionsFromCache'
const ADAPTER_PREREQUISITE_REASONS: Readonly<Record<string, string>> = {
  sessionData: SESSION_DATA_REQUIRED_REASON,
  sessionProjections: SESSION_PROJECTIONS_REQUIRED_REASON,
}

/** The corpus listing face, as consumed (re-proved at runtime). */
interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<unknown>
}

/**
 * The cache's two cold-path verbs, as consumed (re-proved at runtime). The
 * cached-rows probe's face differs across the supported range — dsh
 * 0.1.5-rc.1 takes `(meta, inheritedEventCount, keys)` while dsh 0.1.7-rc.2
 * dropped the offset (`(meta, keys)`, the lifecycle identity riding the
 * header alone) — so {@link servesRows} re-proves the shape per call.
 */
interface ProjectionCacheLike {
  cachedSnapshot(meta: SessionHeader, offsetOrKeys: unknown, keys?: readonly string[]): unknown
  coldSnapshot(header: SessionHeader, inheritedEventCount: unknown, events: readonly SessionEvent[]): unknown
}

/**
 * The 0.3.0 `sessionProjections.getProjectionsFromCache` face: decodes the rows
 * `sessionProjectionCache.checkpointRowsForHeader` serves for a header through
 * the registered units' stateVersion + stateSchema, with no log open. A row
 * that is version-stale is absent from `values`, which is exactly the
 * "needs a cold refold" signal.
 */
interface ProjectionViewCacheLike {
  getProjectionsFromCache(header: SessionHeader, keys?: readonly string[]): unknown
}

/** 投影 checkpoint 身份校验读取的最小 header 面（真实 SessionHeader 的结构子集）。 */
export interface ProjectionCheckpointHeader {
  readonly id: string
  readonly version: number
  readonly createdAt: number
  readonly cwd?: string
  readonly isSeeded: boolean
}

/** The 0.3.0 `sessionData.open(id, { mode: 'read' })` read-only data view. */
export interface ReadonlySessionDataLike {
  header: ProjectionCheckpointHeader
  inheritedEventCount: unknown
  getStates(keys?: readonly string[]): unknown
}

/** The 0.3.0 `sessionData.open` read face. */
interface SessionDataReadLike {
  open(id: string, options: { mode: 'read'; signal?: AbortSignal }): Promise<ReadonlySessionDataLike>
}

/**
 * The Session shape `sessionProjectionCache.write` consumes: it reads
 * `session.readonlyView().getStates()`, the session identity (`id`, `header`,
 * `inheritedEventCount`), and only flushes when the passed object is the
 * store's live session. Passing a read-only data adapter therefore folds and
 * checkpoints without writing the source log or touching live bookkeeping.
 */
export interface SessionWriteLike {
  id: string
  header: ProjectionCheckpointHeader
  inheritedEventCount: unknown
  readonlyView(): ReadonlySessionDataLike
}

/**
 * 构造供 0.3.0 `sessionProjectionCache.write` 消费的只读 sessionLike（单一真相源）。
 * 运行时冷回填与真实包契约测试共用这一构造，避免测试手写字面量掩盖适配器回归。
 */
export function projectionCheckpointSessionOf(data: ReadonlySessionDataLike): SessionWriteLike {
  return {
    id: data.header.id,
    header: data.header,
    inheritedEventCount: data.inheritedEventCount,
    readonlyView: () => data,
  }
}

/** The 0.3.0 `sessionProjectionCache` checkpoint faces consumed by the pass. */
interface ProjectionCacheWriteLike {
  checkpointRowsForHeader(header: SessionHeader, options?: { acceptLowerFormatVersion?: boolean }): unknown
  write(session: SessionWriteLike): Promise<void> | void
}

/** One generation's cold-history warm-up face. */
interface BackfillAdapter {
  servesRows(header: SessionHeader): boolean
  /** 完成一次冷回填；返回 false 表示这次冷写被跳过（abort 或会话已转为 live），不得计数。 */
  refill(header: SessionHeader, signal: AbortSignal): Promise<boolean>
}

type AdapterResolution =
  | { readonly adapter: BackfillAdapter }
  | { readonly reason: string }

/** One persistence read handle, as consumed (mirrors dsh-session-query's readColdSessionLog). */
interface ReadHandleLike {
  header: SessionHeader
  inheritedEventCount: unknown
  read(offset: number, limit?: undefined, options?: { signal?: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
  close(): Promise<void>
}

interface PersistenceLike {
  open(id: string, access: 'read', options?: { signal?: AbortSignal }): Promise<ReadHandleLike>
}

/** The host `connection` service, as far as the trigger route consumes it. */
interface ConnectionHostFace {
  fetch?: {
    register?(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Response | Promise<Response>
    }): () => void
  }
}

/**
 * Inter-session pacing so a multi-hundred-session backfill never starve the
 * host: each cold read is a full durable-log decode, and a boot-time host
 * under sustained read pressure stalls its own client handshake (the
 * workspace sidebar rides it), so the pass breathes between sessions.
 */
const YIELD_MS = 100

/**
 * The `name` family dsh raises for a durable log it cannot interpret. The
 * format edge throws `SessionFormatUnsupportedMigrationError`, but the
 * persistence seam translates it — together with every other "intact yet not
 * interpretable" refusal — into `SessionFormatUnsupportedError` before the
 * error escapes (issue #75): classify by the family prefix, since either
 * exact name may be the one that arrives.
 */
const UNSUPPORTED_FORMAT = 'SessionFormatUnsupported'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null
}

/** One listed record's header, re-proved: id and cwd are the two fields the run relies on. */
function headerOf(record: unknown): SessionHeader | null {
  const header = asRecord(asRecord(record)?.header)
  if (header === null) return null
  if (typeof header.id !== 'string' || header.id === '') return null
  return header as unknown as SessionHeader
}

/** The probe keys: the projection keys the cache must already serve. */
const PROBE_KEYS = ['redlineActivity', 'redlineTimeline']

/**
 * Probe the cache through the face the running generation serves. The older
 * spelling is tried first and the newer one answers the fallback: on a
 * 0.1.7-rc.2 cache the 3-arg call binds the branded offset onto `keys`,
 * where `new Set(0)` throws as soon as a served record is reached — while a
 * record-less session returns `undefined` without throwing, which is the
 * correct "not served" either way. On 0.1.5-rc.1 the 3-arg face answers
 * directly; if it ever throws there, the 2-arg retry degrades to the same
 * "not served" verdict through the caller's catch.
 */
function cachedSnapshotOf(cache: ProjectionCacheLike, header: SessionHeader): unknown {
  try {
    return cache.cachedSnapshot(header, SessionLogOffset(0), PROBE_KEYS)
  } catch {
    return cache.cachedSnapshot(header, PROBE_KEYS)
  }
}

/** Whether the cache already serves BOTH projection rows for this header (nothing to backfill). */
function servesRows(cache: ProjectionCacheLike, header: SessionHeader): boolean {
  try {
    // Unseeded sessions carry no inherited prefix (cut 0); a seeded (forked)
    // header's real cut only arrives with the log read below, so the probe
    // misses and the session takes the cold-read path — correct either way.
    // Both keys must be served: a version-stale row (the timeline's head
    // gained `lastUser` at stateVersion 20) reads as absent here, so the
    // session's stale rows get their one cold refold at startup.
    const block = asRecord(cachedSnapshotOf(cache, header))
    const values = asRecord(block?.values)
    return values !== null
      && values.redlineActivity !== undefined
      && values.redlineTimeline !== undefined
  } catch {
    return false
  }
}

/**
 * Whether the 0.3.0 projection cache already serves BOTH decoded rows for this
 * header. `getProjectionsFromCache` is the public header-only reader over
 * `sessionProjectionCache.checkpointRowsForHeader`; it drops version-stale or
 * schema-invalid rows, so a partial/stale record reads as not served and gets
 * its one cold refold. A throwing probe answers "not served" like the legacy
 * face so the session still takes the refold path.
 */
function modernServesRows(projections: ProjectionViewCacheLike, header: SessionHeader): boolean {
  try {
    const block = asRecord(projections.getProjectionsFromCache(header, PROBE_KEYS))
    const values = asRecord(block?.values)
    return values !== null
      && values.redlineActivity !== undefined
      && values.redlineTimeline !== undefined
  } catch {
    return false
  }
}

/** Read one stored log through a read handle, mirroring dsh-session-query's readColdSessionLog. */
async function readColdLog(
  persistence: PersistenceLike,
  id: string,
  signal: AbortSignal,
): Promise<{ header: SessionHeader; inheritedEventCount: unknown; events: SessionEvent[] }> {
  const handle = await persistence.open(id, 'read', { signal })
  let events: readonly SessionEvent[]
  try {
    const raw: unknown = await handle.read(0, undefined, { signal })
    // The handle's read result is re-proved: a hostile persistence serves an empty log, never a throw.
    const result = asRecord(raw)?.events
    events = Array.isArray(result) ? result : []
  } catch (error: unknown) {
    try {
      await handle.close()
    } catch { /* the read failure is the actionable cause */ }
    throw error
  }
  await handle.close()
  return {
    header: handle.header,
    inheritedEventCount: handle.inheritedEventCount,
    events: [...events, ...interruptedTurnClosers(events)],
  }
}

/**
 * Pick the cold-path face the running generation serves. The legacy face is
 * preferred when complete (0.2.3 and older keep their exact behavior); the
 * 0.3.0 face needs `sessionProjectionCache.checkpointRowsForHeader/write`,
 * `sessionData.open`, and `sessionProjections.getProjectionsFromCache`. When
 * neither face is complete, return the concrete missing piece instead of a
 * silent no-op so the caller can log one actionable warning.
 */
function resolveBackfillAdapter(
  ctx: Context,
  injected: {
    sessionQuery?: unknown
    sessionProjectionCache?: unknown
    sessionPersistence?: unknown
    sessions?: unknown
  },
  pendingWrites: Map<string, Promise<unknown>> = new Map(),
): AdapterResolution {
  const query = asRecord(injected.sessionQuery)
  if (query === null || typeof query.listSessions !== 'function') {
    return { reason: 'sessionQuery.listSessions is unavailable' }
  }
  const cache = asRecord(injected.sessionProjectionCache)
  if (cache === null) return { reason: 'sessionProjectionCache service is unavailable' }
  const sessionsRegistry = asRecord(injected.sessions)

  const persistence = asRecord(ctx.get('sessionPersistence') ?? injected.sessionPersistence)
  const legacyCacheReady = typeof cache.cachedSnapshot === 'function'
    && typeof cache.coldSnapshot === 'function'
  if (legacyCacheReady && persistence !== null && typeof persistence.open === 'function') {
    const legacyCache = cache as unknown as ProjectionCacheLike
    const legacyPersistence = persistence as unknown as PersistenceLike
    return {
      adapter: {
        servesRows: header => servesRows(legacyCache, header),
        refill: async (header, signal) => {
          // 进入本次 refill 时旧代是否还有同一会话的写在途：若有，等待后必须重查
          // servesRows 才能避免重复写；正常单代回填不额外探测缓存（保持既有探针面）。
          const hadPendingWrite = pendingWrites.has(header.id)
          const log = await readColdLog(legacyPersistence, header.id, signal)
          // 卸载/abort 后不再写回旧版缓存：在途冷读完成时先检查 signal。
          if (isAborted(signal)) return false
          // 冷读期间会话已转为 live：放弃冷写，避免旧快照覆盖 live 会话更新的行。
          if (isLive(sessionsRegistry, header.id)) return false
          // 旧版 coldSnapshot 可能返回 Promise：必须 await，拒绝才能进入每会话隔离。
          // 跨代写协调：被中断旧代仍在写的同一会话，新代先等旧写落定并重查
          // servesRows/live，避免热重载续跑重复写同一行。
          return coordinateWrite(pendingWrites, header.id, signal, () => {
            if (isLive(sessionsRegistry, log.header.id)) return false
            return !servesRows(legacyCache, log.header)
          }, () => legacyCache.coldSnapshot(log.header, log.inheritedEventCount, log.events), hadPendingWrite)
        },
      },
    }
  }

  const modernCacheReady = typeof cache.checkpointRowsForHeader === 'function'
    && typeof cache.write === 'function'
  if (modernCacheReady) {
    const sessionData = asRecord(ctx.get('sessionData'))
    if (sessionData === null || typeof sessionData.open !== 'function') {
      return { reason: SESSION_DATA_REQUIRED_REASON }
    }
    const projections = asRecord(ctx.get('sessionProjections'))
    if (projections === null || typeof projections.getProjectionsFromCache !== 'function') {
      return { reason: SESSION_PROJECTIONS_REQUIRED_REASON }
    }
    const modernCache = cache as unknown as ProjectionCacheWriteLike
    const dataService = sessionData as unknown as SessionDataReadLike
    const projectionCache = projections as unknown as ProjectionViewCacheLike
    return {
      adapter: {
        servesRows: header => modernServesRows(projectionCache, header),
        refill: async (header, signal) => {
          // 进入本次 refill 时旧代是否还有同一会话的写在途：若有，等待后必须重查
          // servesRows 才能避免重复写；正常单代回填不额外探测缓存（保持既有探针面）。
          const hadPendingWrite = pendingWrites.has(header.id)
          // 只读打开由 sessionData 完成读取、校验与句柄关闭，不写源日志。
          const data = await dataService.open(header.id, { mode: 'read', signal })
          // 卸载/abort 后在途 open 即使解析完成也不能再落 checkpoint。
          if (isAborted(signal)) return false
          // open 返回后、write 前重新检查 liveness：冷读期间会话转为 live 时，
          // live 会话自己会写入更新的 rows；迟到的旧快照不得整条 put 覆盖它。
          if (isLive(sessionsRegistry, header.id)) return false
          // cache.write 读取 session.readonlyView().getStates()：只读数据上的
          // 已注册单元在此惰性折叠到日志末尾；适配器不是 store 里的 live
          // Session，所以 write 不会触发 sessions.flush，也不会写源日志。
          const sessionLike = projectionCheckpointSessionOf(data)
          if (isAborted(signal) || isLive(sessionsRegistry, header.id)) return false
          // 跨代写协调：同一会话的旧写仍在途时先等它落定并重查 servesRows/live，
          // 已写入则跳过（不重复写、不重复计数）。
          return coordinateWrite(pendingWrites, header.id, signal, () => {
            if (isLive(sessionsRegistry, header.id)) return false
            return !modernServesRows(projectionCache, header)
          }, () => modernCache.write(sessionLike), hadPendingWrite)
        },
      },
    }
  }

  if (legacyCacheReady) {
    return { reason: 'legacy projection cache requires sessionPersistence.open' }
  }
  return {
    reason: 'sessionProjectionCache exposes no supported checkpoint API (need cachedSnapshot/coldSnapshot or checkpointRowsForHeader/write)',
  }
}

/**
 * 跨 pass 代的会话写协调：同一会话若上一次（已被 abort 的）pass 的写仍
 * 在途，先等待其落定再重查 shouldWrite（live/servesRows）；这样在 provider
 * 热重载中途终止的旧写即使迟到完成，也不会被新 pass 再写一遍。
 * 返回 true 表示本次调用完成了一次非 abort 的有效写；false 表示跳过且不得计数。
 */
async function coordinateWrite(
  pendingWrites: Map<string, Promise<unknown>>,
  id: string,
  signal: AbortSignal,
  shouldWrite: () => boolean,
  write: () => unknown,
  reprobe = false,
): Promise<boolean> {
  const previous = pendingWrites.get(id)
  if (previous !== undefined) {
    try {
      await previous
    } catch {
      // 上一次写自己的 pass 已经报告了该会话的告警；这里只等写槽位释放。
    }
    if (isAborted(signal) || !shouldWrite()) return false
  } else if (reprobe) {
    // 进入 refill 时旧写在途、等旧写落定后可能已被缓存放弃：重查一次。
    if (isAborted(signal) || !shouldWrite()) return false
  }
  if (isAborted(signal)) return false
  const task = Promise.resolve(write())
  pendingWrites.set(id, task)
  try {
    await task
  } finally {
    if (pendingWrites.get(id) === task) pendingWrites.delete(id)
  }
  if (isAborted(signal)) return false
  return true
}

/**
 * Whether one session is live (folds for itself — a cold write would only
 * race its own checkpoints). A throwing registry read conservatively skips
 * the session too: better to leave a row unfolded than to write over a
 * possibly-live one.
 */
function isLive(sessions: Record<string, unknown> | null, id: string): boolean {
  if (sessions === null || typeof sessions.get !== 'function') return false
  try {
    return (sessions.get as (id: string) => unknown)(id) !== undefined
  } catch {
    return true
  }
}

/**
 * Whether the cold read failed because the running harness refuses this log's
 * format — a permanent, source-side refusal (the artifact is left unchanged,
 * so retrying cannot succeed). Matched by the error's documented `name`, so no
 * dsh symbol needs importing and every supported baseline classifies alike: an
 * unknown error shape just falls to the warn path.
 */
function isUnsupportedFormat(error: unknown): boolean {
  try {
    return String(asRecord(error)?.name).startsWith(UNSUPPORTED_FORMAT)
  } catch {
    return false
  }
}

/** The error's printable form — a hostile error may throw on its own toString. */
function messageOf(error: unknown): string {
  try {
    return String(error)
  } catch {
    return 'unprintable error'
  }
}

/**
 * 通过函数读取 AbortSignal 状态：避免 TypeScript 把第一次检查后的
 * `signal.aborted` 窄化为恒 false（异步 abort 可能在 await 期间发生）。
 */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** 结构化识别出的插件服务提供声明：精确服务名集合 + 是否存在无法解析服务名的动态 provide。 */
interface StructuralProvides {
  readonly names: ReadonlySet<string>
  readonly dynamic: boolean
}

const EMPTY_STRUCTURAL_PROVIDES: StructuralProvides = { names: new Set<string>(), dynamic: false }
const structuralProvidesCache = new WeakMap<object, StructuralProvides>()

/** 读取回调源码：只用于精确匹配 Cordis 提供声明，绝不按服务名子串猜测。 */
function callbackSourceOf(callback: object): string {
  try {
    return Function.prototype.toString.call(callback)
  } catch {
    return ''
  }
}

/** 去掉注释，避免注释/示例中的 provide 文本被当成真实调用。 */
function stripSourceComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
}

/**
 * 结构化识别插件可能提供的服务（不读取 inject/静态依赖或普通属性引用）：
 * 1. Cordis 插件声明元数据 `callback.provide`（string | string[]）；
 * 2. 字面量 `ctx.provide('name', ...)` 调用（仅 `.provide(` 调用，不匹配注入列表/属性访问）；
 * 3. Cordis Service 子类构造器 `super(ctx, 'name')` 精确签名；
 * 4. 非字面量服务名的 provide 调用或 Service super：无法解析出具体服务名，只能标记
 *    dynamic，表示该插件确实是服务提供者、可能提供任一缺失服务，按保守等待处理。
 * bound/包装回调与运行期才暴露服务名的情况由 watcher 按回调记录“曾提供”集合补齐。
 */
function structuralProvidesOf(callback: unknown): StructuralProvides {
  if (typeof callback !== 'function') return EMPTY_STRUCTURAL_PROVIDES
  const cached = structuralProvidesCache.get(callback)
  if (cached !== undefined) return cached
  const names = new Set<string>()
  let dynamic = false
  const record = callback as unknown as Record<string, unknown>
  const declared = record.provide
  if (typeof declared === 'string' && declared !== '') names.add(declared)
  else if (Array.isArray(declared)) {
    for (const item of declared) {
      if (typeof item === 'string' && item !== '') names.add(item)
    }
  }
  const source = stripSourceComments(callbackSourceOf(callback))
  for (const match of source.matchAll(/\.\s*provide\s*\(\s*(['"])([^'"]+)\1/g)) {
    if (match[2] !== '') names.add(match[2])
  }
  const isServiceSubclass = /\bextends\s+Service\b/.test(source)
  if (isServiceSubclass) {
    for (const match of source.matchAll(/\bsuper\s*\(\s*[\w$]+\s*,\s*(['"])([^'"]+)\1/g)) {
      if (match[2] !== '') names.add(match[2])
    }
  }
  for (const match of source.matchAll(/\.\s*provide\s*\(\s*([^,)]*)/g)) {
    const firstArg = match[1].trim()
    if (!/^['"][^'"]*['"]$/.test(firstArg)) {
      dynamic = true
      break
    }
  }
  if (!dynamic && isServiceSubclass) {
    for (const match of source.matchAll(/\bsuper\s*\(\s*[\w$]+\s*,\s*([^,)]*)/g)) {
      const secondArg = match[1].trim()
      if (!/^['"][^'"]*['"]$/.test(secondArg)) {
        dynamic = true
        break
      }
    }
  }
  const provides: StructuralProvides = { names, dynamic }
  structuralProvidesCache.set(callback, provides)
  return provides
}

/** 默认重查间隔与宽限期：宽限期明显宽于正常初始化（慢存储打开可 >1s）。 */
const DEFAULT_RECHECK_MS = 20
const DEFAULT_WAIT_NOTICE_MS = 30_000

/** 可注入的等待时序/时钟，测试可缩短宽限期而不真睡 1 秒；默认值即生产行为。 */
export interface BackfillTimingOptions {
  /** 会话之间的节流间隔（毫秒），默认 100。 */
  yieldMs?: number
  /** 组合未稳定时的缺失重查间隔（毫秒），默认 20。 */
  recheckMs?: number
  /** 组合未稳定时输出“仍在等待”有界提示前的宽限期（毫秒），默认 30_000。 */
  waitNoticeMs?: number
  /** 当前时钟（毫秒），默认 Date.now。 */
  now?: () => number
  /** 等待重查定时器调度器，默认 setTimeout。 */
  schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  /** 等待重查定时器取消器，默认 clearTimeout。 */
  cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void
}

/**
 * Arm the warm-up behind its trigger route. The route flips `requested`
 * when the dashboard first opens; the cold-path faces compose `launch`.
 * Either half may land first; the first request after both launches the one
 * pass, and every later request is a no-op. Returns the deferred injects'
 * disposer (abort on unload).
 */
export function watchActivityBackfill(ctx: Context, timing: BackfillTimingOptions = {}): () => void {
  const yieldMs = timing.yieldMs ?? YIELD_MS
  const recheckMs = timing.recheckMs ?? DEFAULT_RECHECK_MS
  const waitNoticeMs = timing.waitNoticeMs ?? DEFAULT_WAIT_NOTICE_MS
  const now = timing.now ?? (() => Date.now())
  const scheduleTimer = timing.schedule ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const cancelTimer = timing.cancelSchedule ?? ((handle: ReturnType<typeof setTimeout>) => { clearTimeout(handle) })
  let requested = false
  /** 当前激活代（runner / 嵌套前置 inject）准备的回填 launch；被卸载后置空。 */
  let launch: (() => void) | null = null
  /** 已经调用过的 launch 身份：同一激活代内 route 重入保持 no-op（one-pass）。 */
  let launchedLaunch: (() => void) | null = null
  /** 一次 pass 正常走完（含汇总落点）：之后任何重新激活都保持 one-pass。 */
  let passCompleted = false
  /** 跨激活代共享的在途会话写表：热重载续跑时避免重复写已写/在写会话。 */
  const pendingSessionWrites = new Map<string, Promise<unknown>>()
  let disposed = false
  let adapterSettled = false
  /** 最近一次不可用告警的去重键：只由当前缺失服务及其真实终态组成，与无关 failed 插件列表解耦。 */
  let warnedUnavailableKey: string | undefined
  let warnedWaiting = false
  let missingTimer: ReturnType<typeof setTimeout> | undefined
  let missingWaitStartedAt: number | undefined
  /** 当前处于缺失/等待状态的服务名集合：只有这些服务的提供者换代才重置等待计时与告警锁。 */
  let waitRelevantServices = new Set<string>()
  /**
   * 上一次检查时各必需服务在当前 registry 里可枚举的终态提供者证据（名字+FAILED/DISPOSED）。
   * 与 remembered 记忆分开记录：新提供者未 provide 就失败时没有任何可见 impl，
   * 只有 registry 终态集合/真实失败名能标示换代并进入告警去重键。
   */
  const lastRegistryTerminalEvidence = new Map<string, string>()
  /** 激活代解析失败的原因：按 requested 门控，dashboard 打开时再补报。 */
  let pendingResolveFailure: string | undefined
  /** 本插件自己的 route/runner fiber uid：runner 在缺服务时也是 PENDING，不能算进“组合未稳定”。 */
  const ownFiberUids = new Set<unknown>()
  const rememberOwnFiber = (handle: unknown): void => {
    const uid = asRecord(handle)?.uid
    if (typeof uid === 'number' || typeof uid === 'string') ownFiberUids.add(uid)
  }
  /**
   * 当前插件的承载 fiber（根上下文的 root fiber uid 为 0，不算“本插件”）。
   * 本插件其它可选注入子 fiber（例如缺 skills/actionCards/dshHomePath 时永久 PENDING）
   * 的 parent 父链都指向它：它们等待的是本插件自己的可选能力，不能拖住全局组合
   * 稳定性判断，否则缺失的必需服务永远只能报 still waiting。
   */
  const ownerFiber = asRecord(asRecord(ctx)?.fiber)
  const ownRootFiber = ownerFiber !== null
    && ownerFiber.uid !== 0
    && ownerFiber.runtime !== null
    ? ownerFiber
    : undefined
  const ownRootUid = ownRootFiber !== undefined && typeof ownRootFiber.uid === 'number'
    ? ownRootFiber.uid
    : undefined
  /** 沿 Fiber.parent（Context）→ parent.fiber 父链判断是否属于本插件自己的 fiber 树。 */
  const isOwnFiber = (fiber: unknown): boolean => {
    const record = asRecord(fiber)
    if (record === null) return false
    const uid = record.uid
    if (typeof uid === 'number' || typeof uid === 'string') {
      if (ownFiberUids.has(uid)) return true
    }
    if (ownRootFiber === undefined) return false
    const seen = new Set<unknown>()
    let current: Record<string, unknown> | null = record
    for (let depth = 0; current !== null && depth < 64; depth++) {
      // Cordis 事件/上下文可能返回 traceable 包装对象，因此同时按唯一 uid 识别。
      if (current === ownRootFiber || (ownRootUid !== undefined && current.uid === ownRootUid)) return true
      if (seen.has(current)) return false
      seen.add(current)
      const parentContext = asRecord(current.parent)
      current = asRecord(parentContext?.fiber)
    }
    return false
  }
  const clearMissingTimer = (): void => {
    if (missingTimer !== undefined) {
      cancelTimer(missingTimer)
      missingTimer = undefined
    }
  }
  const scheduleMissingCheck = (delay: number): void => {
    clearMissingTimer()
    missingTimer = scheduleTimer(() => {
      missingTimer = undefined
      warnMissingServices()
    }, delay)
  }
  const warnUnavailable = (key: string, reason: string): void => {
    if (warnedUnavailableKey === key) return
    warnedUnavailableKey = key
    ctx.logger.warn(`dsh-context-redline: projection backfill unavailable (${reason})`)
  }
  /** 宽限期到只陈述仍在等待；不占用不可用告警，后续真实不可用原因仍可告警。 */
  const warnWaiting = (reason: string): void => {
    if (warnedWaiting) return
    warnedWaiting = true
    ctx.logger.warn(`dsh-context-redline: projection backfill still waiting (${reason})`)
  }
  /**
   * 进入新的等待代：恢复后再次缺失、激活成功、abort 后转缺失探测或发现新提供者代。
   * 等待计时从本代重新起算，旧代的等待/不可用告警锁一并释放，避免新代真实原因被吞。
   */
  const beginWaitGeneration = (): void => {
    missingWaitStartedAt = undefined
    warnedWaiting = false
    warnedUnavailableKey = undefined
  }
  /**
   * 只有当前缺失/等待中的服务提供者换代才开启新等待代；无关服务的提供者
   * 热重载/替换不得清空当前告警锁或重置等待宽限期。
   */
  const providerGenerationChanged = (name: string): void => {
    if (!waitRelevantServices.has(name)) return
    beginWaitGeneration()
  }
  const tryLaunch = (): void => {
    if (!requested || disposed || passCompleted || launch === null) return
    // 同一激活代只启动一次；因依赖卸载被 abort 的旧代在重新激活时会换成新的
    // launch 函数，身份不同故允许对剩余未完成会话续跑。
    if (launchedLaunch === launch) return
    launchedLaunch = launch
    launch()
  }
  /** Cordis FiberState.PENDING：等待依赖，仍可能转为 ACTIVE。 */
  const FIBER_PENDING = 0
  /** Cordis FiberState.LOADING：插件回调仍在异步启动/初始化。 */
  const FIBER_LOADING = 1
  /** Cordis FiberState.ACTIVE：已激活并对外提供。 */
  const FIBER_ACTIVE = 2
  /** Cordis FiberState.FAILED：apply 抛错后的终态。 */
  const FIBER_FAILED = 3
  /**
   * Cordis FiberState.DISPOSED：fiber 被移除后的终态。注意 Cordis 在 dispose 入口
   * 就清空 uid 并把 fiber 从 runtime.fibers 移除，因此只有 watcher 已记住的旧 fiber
   * 还能据此判定；registry 冷快照通常看不到已 dispose 的提供者。
   */
  const FIBER_DISPOSED = 4
  /** Cordis FiberState.UNLOADING：正在卸载，但 epoch 仍有效时会 _reload 回 LOADING→ACTIVE。 */
  const FIBER_UNLOADING = 5
  /** 单个 registry 终态 fiber 的诊断证据：名字、终态标签、回调源码与 fiber 引用。 */
  interface RegistryTerminalFiber {
    name: string
    state: string
    callback: unknown
    fiber: Record<string, unknown>
  }
  /**
   * 注册表 fiber 的完整快照：未落定状态与仍在 registry 中的 FAILED 终态都纳入组合证据。
   * Cordis 4.2.1/4.2.0-alpha.3 的 dispose 会先把 fiber 从 runtime.fibers 移除再把状态
   * 落定 DISPOSED，故冷启动已 dispose 的提供者不会出现在 terminalFibers 里；它只能由
   * 进程级 reflect.props 历史声明辅助，报泛化 unavailable，不宣称拿到了提供者名/DISPOSED。
   */
  interface RegistrySnapshot {
    pending: string[]
    loading: string[]
    unloading: string[]
    failed: { name: string; state: string }[]
    /** registry 当前仍可枚举的终态 fiber 证据；冷启动 DISPOSED 不在此列。 */
    terminalFibers: RegistryTerminalFiber[]
  }
  const fiberStateOf = (fiber: Record<string, unknown>): unknown => {
    // Cordis 4.2.1/4.2.0-alpha.3 在 dispose 开始时即把 uid 清为 null（永久移除，不可 restart）。
    if (fiber.uid === null) return FIBER_DISPOSED
    return fiber.state
  }
  const pluginNameOf = (runtime: Record<string, unknown> | null, fiber: Record<string, unknown>): string => {
    const runtimeName = runtime?.name
    if (typeof runtimeName === 'string' && runtimeName !== '') return runtimeName
    const uid = fiber.uid
    return `plugin#${typeof uid === 'number' ? uid : '?'}`
  }
  const registryFiberSnapshot = (): RegistrySnapshot => {
    const pending: string[] = []
    const loading: string[] = []
    const unloading: string[] = []
    const failed: { name: string; state: string }[] = []
    const terminalFibers: RegistryTerminalFiber[] = []
    const pendingSeen = new Set<string>()
    const loadingSeen = new Set<string>()
    const unloadingSeen = new Set<string>()
    const failedKeys = new Set<string>()
    try {
      for (const runtime of ctx.registry.values()) {
        const runtimeRecord = asRecord(runtime)
        const fibers = runtimeRecord?.fibers
        if (runtimeRecord === null || fibers === null || fibers === undefined) continue
        const iterable = fibers as { [Symbol.iterator]?: unknown }
        if (typeof iterable[Symbol.iterator] !== 'function') continue
        for (const fiber of fibers as Iterable<unknown>) {
          const fiberRecord = asRecord(fiber)
          if (fiberRecord === null) continue
          const state = fiberStateOf(fiberRecord)
          if (state !== FIBER_PENDING && state !== FIBER_LOADING && state !== FIBER_UNLOADING
            && state !== FIBER_FAILED && state !== FIBER_DISPOSED) continue
          if (isOwnFiber(fiberRecord)) continue
          const name = pluginNameOf(runtimeRecord, fiberRecord)
          if (state === FIBER_PENDING) {
            if (!pendingSeen.has(name)) {
              pendingSeen.add(name)
              pending.push(name)
            }
          } else if (state === FIBER_LOADING) {
            if (!loadingSeen.has(name)) {
              loadingSeen.add(name)
              loading.push(name)
            }
          } else if (state === FIBER_UNLOADING) {
            if (!unloadingSeen.has(name)) {
              unloadingSeen.add(name)
              unloading.push(name)
            }
          }
          else {
            const label = state === FIBER_FAILED ? 'FAILED' : 'DISPOSED'
            const key = `${name}:${label}`
            if (!failedKeys.has(key)) {
              failedKeys.add(key)
              failed.push({ name, state: label })
              terminalFibers.push({ name, state: label, callback: runtimeRecord.callback, fiber: fiberRecord })
            }
          }
        }
      }
    } catch {
      return { pending, loading, unloading, failed, terminalFibers }
    }
    return { pending, loading, unloading, failed, terminalFibers }
  }
  /**
   * 进程级历史声明：Cordis provide 会在 reflect.props 留下声明，但 disposer 从不删除
   * props。因此它只能作为“该服务历史上出现过”的辅助信号，绝不能据此把它标成
   * provider fiber withdrawn（必须真实观察到 ACTIVE 后失去 impl 才可标 withdrawn）。
   */
  const serviceWasDeclared = (name: string): boolean => {
    try {
      const props = asRecord(ctx.reflect.props)
      return props !== null && Object.hasOwn(props, name)
    } catch {
      return false
    }
  }
  /**
   * 提供者 fiber 记忆表：真实 Cordis 4.2.1 在 _reload 抛错或 dispose 时，先经
   * _unload 删除 reflect.store 里的 provision，落定 FAILED/DISPOSED 后
   * `_getImpl(name, false)` 与 `ctx.get(name, false)` 都是 undefined。因此必须在
   * 提供者仍可见时（internal/status 转换或首次缺失解析）记下其 fiber 引用与
   * impl uid；记忆项绑定当前可见 impl，发现新可见 impl 即覆盖旧条目并进入新代。
   * 终态判定只用于诊断原因，绝不把 remembered ACTIVE 当成当前仍可用。
   */
  interface RememberedProvider {
    fiber: Record<string, unknown>
    implUid: unknown
    providerName?: string
    /**
     * 观察时该提供者 fiber 的 uid。Cordis 4.2.1 在 dispose 入口立即把 uid 清为 null
     * 并移出 runtime.fibers；只读 remembered.fiber.uid 会把已 dispose 的提供者误判为
     * “无可比较 uid”，让更早的 FAILED fiber 冒充更新一代。必须在观察时固化。
     */
    fiberUid?: number
    /** 是否真实观察到该提供者 ACTIVE 且 store 中有 impl；只有它能被标 withdrawn。 */
    observedActive: boolean
  }
  const knownProviderFibers = new Map<string, RememberedProvider>()
  /** 各插件回调曾实际提供的服务集合（bound/包装/常量名回调靠运行期记录补齐结构声明）。 */
  const observedProvidedByCallback = new WeakMap<object, Set<string>>()
  const recordObservedProvided = (callback: unknown, name: string): void => {
    if (typeof callback !== 'function') return
    let services = observedProvidedByCallback.get(callback)
    if (services === undefined) {
      services = new Set<string>()
      observedProvidedByCallback.set(callback, services)
    }
    services.add(name)
  }
  const callbackCouldProvide = (callback: unknown, name: string): boolean => {
    if (typeof callback !== 'function') return false
    if (observedProvidedByCallback.get(callback)?.has(name) === true) return true
    const structural = structuralProvidesOf(callback)
    return structural.names.has(name) || structural.dynamic
  }
  const recordFiberProvisions = (callback: unknown, fiber: Record<string, unknown>): void => {
    try {
      const provisions = fiber.provisions as { [Symbol.iterator]?: unknown } | undefined | null
      if (provisions === undefined || provisions === null || typeof provisions[Symbol.iterator] !== 'function') return
      for (const impl of provisions as Iterable<unknown>) {
        const implName = asRecord(impl)?.name
        if (typeof implName === 'string' && implName !== '') recordObservedProvided(callback, implName)
      }
    } catch {
      // 反射读取失败不影响缺失判定。
    }
  }
  const fiberProvisionIncludes = (fiber: Record<string, unknown>, name: string): boolean => {
    try {
      const provisions = fiber.provisions as { [Symbol.iterator]?: unknown } | undefined | null
      if (provisions === undefined || provisions === null || typeof provisions[Symbol.iterator] !== 'function') return false
      for (const impl of provisions as Iterable<unknown>) {
        if (asRecord(impl)?.name === name) return true
      }
    } catch {
      // 反射读取失败按未提供处理。
    }
    return false
  }
  const recordVisibleProvider = (name: string, fiber: Record<string, unknown>, implUid: unknown): void => {
    const runtimeRecord = asRecord(fiber.runtime)
    const callback = runtimeRecord?.callback
    recordObservedProvided(callback, name)
    const state = fiberStateOf(fiber)
    const runtimeName = runtimeRecord?.name
    const providerName = typeof runtimeName === 'string' && runtimeName !== '' ? runtimeName : undefined
    const rawFiberUid = asRecord(fiber)?.uid
    const fiberUid = typeof rawFiberUid === 'number' ? rawFiberUid : undefined
    const previous = knownProviderFibers.get(name)
    if (previous === undefined || previous.implUid !== implUid) {
      knownProviderFibers.set(name, {
        fiber,
        implUid,
        providerName,
        fiberUid,
        observedActive: state === FIBER_ACTIVE,
      })
      // 新的可见实现取代旧记忆：只有当前缺失/等待服务换代才重置等待代，
      // 与当前缺失无关的提供者热重载不得清空告警锁或重置宽限期。
      providerGenerationChanged(name)
    } else {
      previous.fiber = fiber
      if (fiberUid !== undefined) previous.fiberUid = fiberUid
      if (state === FIBER_ACTIVE) previous.observedActive = true
      if (providerName !== undefined) previous.providerName = providerName
    }
  }
  const rememberVisibleProviders = (): void => {
    for (const name of WATCHED_SERVICES) {
      try {
        const impl = asRecord(ctx.reflect._getImpl(name, false))
        const fiber = asRecord(asRecord(impl?.ctx)?.fiber)
        if (fiber === null) continue
        recordVisibleProvider(name, fiber, impl?.uid)
      } catch {
        // 反射读取失败不阻断缺失判定；已记录的提供者 fiber 仍保留。
      }
    }
  }
  /** 读取某服务提供者快照：visible 标记当前 store 是否真有 provision。 */
  const providerSnapshot = (name: string): { visible: boolean; state: unknown; observedActive: boolean } => {
    try {
      const impl = asRecord(ctx.reflect._getImpl(name, false))
      const fiber = asRecord(asRecord(impl?.ctx)?.fiber)
      if (fiber !== null) {
        recordVisibleProvider(name, fiber, impl?.uid)
        const remembered = knownProviderFibers.get(name)
        return { visible: true, state: fiberStateOf(fiber), observedActive: remembered?.observedActive === true }
      }
    } catch {
      // fallthrough 到已记录的提供者
    }
    const remembered = knownProviderFibers.get(name)
    if (remembered === undefined) return { visible: false, state: undefined, observedActive: false }
    return { visible: false, state: fiberStateOf(remembered.fiber), observedActive: remembered.observedActive }
  }
  /**
   * 查找尚在 PENDING/LOADING/UNLOADING 的潜在新提供者：只认结构性提供者声明
   * （provide 调用 / Service super / provide 元数据 / 曾实际提供）或动态 provide
   * 提供者；绝不把 inject/引用服务名的 PENDING 消费者当成潜在提供者。旧提供者
   * 已终态但新提供者还没 provide 时，按等待处理而不是立即 unavailable。
   */
  const potentialProviderNames = (name: string): string[] => {
    const names: string[] = []
    const seen = new Set<string>()
    try {
      for (const runtime of ctx.registry.values()) {
        const runtimeRecord = asRecord(runtime)
        const fibers = runtimeRecord?.fibers
        if (runtimeRecord === null || fibers === null || fibers === undefined) continue
        const iterable = fibers as { [Symbol.iterator]?: unknown }
        if (typeof iterable[Symbol.iterator] !== 'function') continue
        const callback = runtimeRecord.callback
        for (const fiber of fibers as Iterable<unknown>) {
          const fiberRecord = asRecord(fiber)
          if (fiberRecord === null) continue
          recordFiberProvisions(callback, fiberRecord)
          const state = fiberStateOf(fiberRecord)
          if (state !== FIBER_PENDING && state !== FIBER_LOADING && state !== FIBER_UNLOADING) continue
          if (isOwnFiber(fiberRecord)) continue
          const provides = callbackCouldProvide(callback, name)
            || fiberProvisionIncludes(fiberRecord, name)
          if (!provides) continue
          const pluginName = pluginNameOf(runtimeRecord, fiberRecord)
          if (seen.has(pluginName)) continue
          seen.add(pluginName)
          names.push(pluginName)
        }
      }
    } catch {
      return names
    }
    return names
  }
  /**
   * 按当前 sessionProjectionCache 的形态确定这一代适配的额外前置服务：
   * legacy 面（cachedSnapshot/coldSnapshot + sessionPersistence.open）不需要
   * modern 的两个服务；modern 面（checkpointRowsForHeader/write）必须等
   * sessionData 与 sessionProjections；未提供/形态未知时先只等四个基础服务。
   */
  const adapterExtraServices = (): readonly string[] => {
    try {
      const cache = asRecord(ctx.get('sessionProjectionCache'))
      if (cache === null) return []
      const legacyCacheReady = typeof cache.cachedSnapshot === 'function'
        && typeof cache.coldSnapshot === 'function'
      const persistence = asRecord(ctx.get('sessionPersistence'))
      if (legacyCacheReady && persistence !== null && typeof persistence.open === 'function') return []
      const modernCacheReady = typeof cache.checkpointRowsForHeader === 'function'
        && typeof cache.write === 'function'
      return modernCacheReady ? MODERN_ADAPTER_SERVICES : []
    } catch {
      return []
    }
  }
  const requiredServicesNow = (): readonly string[] => {
    const extra = adapterExtraServices()
    return extra.length === 0 ? REQUIRED_SERVICES : [...REQUIRED_SERVICES, ...extra]
  }
  const unavailableReason = (
    names: string[],
    terminal: ReadonlyMap<string, string>,
    failedPlugins: readonly { name: string; state: string }[] = [],
  ): string => {
    let reason = `required service(s) unavailable: ${names.join(', ')}`
    const notes: string[] = []
    for (const name of names) {
      const terminalLabel = terminal.get(name)
      if (terminalLabel !== undefined) notes.push(`${name} provider fiber ${terminalLabel}`)
      if (Object.hasOwn(ADAPTER_PREREQUISITE_REASONS, name)) {
        notes.push(ADAPTER_PREREQUISITE_REASONS[name])
      }
    }
    if (failedPlugins.length > 0) {
      // 无法服务映射时也把 registry 里仍在册的真实 FAILED/DISPOSED 插件列入证据，供排查。
      notes.push(`failed plugin fiber(s): ${failedPlugins.map(plugin => `${plugin.name} (${plugin.state})`).join(', ')}`)
    }
    if (notes.length > 0) reason += ` (${notes.join('; ')})`
    return reason
  }
  const warnMissingServices = (): void => {
    missingTimer = undefined
    if (disposed || adapterSettled) return
    rememberVisibleProviders()
    const { pending, loading, unloading, failed, terminalFibers } = registryFiberSnapshot()
    const terminalMatchesService = (terminal: RegistryTerminalFiber, name: string): boolean => {
      // 只用 registry 当前仍可枚举的终态 fiber（真实 FAILED）且必须结构上归属该服务
      // （provide 声明 / Service super / 历史观察）；不能凭进程级 props 历史猜原因。
      // 冷启动已 dispose 的提供者已被 Cordis 从 registry 移除，不会出现在这里。
      if (typeof terminal.callback !== 'function') return false
      const structural = structuralProvidesOf(terminal.callback)
      const observed = observedProvidedByCallback.get(terminal.callback)?.has(name) === true
      return structural.names.has(name) || observed
    }
    /**
     * 用于换代证据（去重键/告警锁）的失败 fiber 相关性：
     * - 结构归属当前缺失服务（字面量 provide / Service super / 曾真实提供）；
     * - 或回调存在无法解析服务名的动态 provide（例如 c.provide(name, face)、间接基类），
     *   这类提供者在 provide 前失败时没有 observed，也无法写死到单个服务，但可能正是
     *   缺失服务的下一任提供者，必须让候选失败列表变化触发新代告警；
     * - 或结构/运行期归属任一必需服务（环境装配相关提供者失败同样属于本插件等待面的换代）。
     * 无动态 provide、也不归属任何必需服务的普通无关插件不在其中，保持同因告警去重。
     * 该证据只进入换代键，不把无法精确归属的 fiber 写进某服务的直接原因。
     */
    const failureEvidenceMatchesService = (
      terminal: RegistryTerminalFiber,
      name: string,
      required: ReadonlySet<string>,
    ): boolean => {
      if (terminalMatchesService(terminal, name)) return true
      if (typeof terminal.callback !== 'function') return false
      const structural = structuralProvidesOf(terminal.callback)
      if (structural.dynamic) return true
      for (const provided of structural.names) {
        if (required.has(provided)) return true
      }
      const observed = observedProvidedByCallback.get(terminal.callback)
      if (observed !== undefined) {
        for (const provided of observed) {
          if (required.has(provided)) return true
        }
      }
      return false
    }
    const terminalIsNewer = (
      candidate: RegistryTerminalFiber,
      current: RegistryTerminalFiber | undefined,
    ): boolean => {
      if (current === undefined) return true
      const candidateUid = asRecord(candidate.fiber)?.uid
      const currentUid = asRecord(current.fiber)?.uid
      if (typeof candidateUid === 'number' && typeof currentUid === 'number') return candidateUid > currentUid
      // 同一快照内 uid 不可比较时按 registry 枚举顺序，后出现者视为更新一代。
      return true
    }
    const registryTerminalFor = (name: string): string | undefined => {
      let chosen: RegistryTerminalFiber | undefined
      for (const terminal of terminalFibers) {
        if (!terminalMatchesService(terminal, name)) continue
        if (terminalIsNewer(terminal, chosen)) chosen = terminal
      }
      return chosen !== undefined ? `${chosen.state} (${chosen.name})` : undefined
    }
    const registryTerminalLabelsFor = (name: string): string[] => {
      const required = new Set(requiredServicesNow())
      const labels: string[] = []
      for (const terminal of terminalFibers) {
        if (!failureEvidenceMatchesService(terminal, name, required)) continue
        labels.push(`${terminal.state} (${terminal.name})`)
      }
      return labels.sort()
    }
    /**
     * remembered 记忆之后真正更新的 registry 终态提供者：
     * 必须用观察时固化的 remembered.fiberUid 与候选终态 fiber 的 uid 比较；只有 uid
     * 真正更大的同服务终态 fiber 才能覆盖 remembered 诊断。remembered fiber 被 dispose
     * 后其当前 uid 已是 null 且已移出 registry，不能因此跳过比较让更早的 FAILED 旧 fiber
     * 冒充新提供者。旧 withdrew 记忆仍由 snapshot.observedActive 用于 withdrawn 判定，不在这里抹掉。
     */
    const newerRegistryTerminalFor = (
      name: string,
      remembered: RememberedProvider,
    ): RegistryTerminalFiber | undefined => {
      let chosen: RegistryTerminalFiber | undefined
      for (const terminal of terminalFibers) {
        if (!terminalMatchesService(terminal, name)) continue
        if (terminal.fiber === remembered.fiber) continue
        if (typeof remembered.fiberUid === 'number') {
          const candidateUid = asRecord(terminal.fiber)?.uid
          // 候选终态 fiber 必须具有真正更大的数值 uid；缺 uid 或更小一律保留 remembered 原因。
          if (typeof candidateUid !== 'number' || candidateUid <= remembered.fiberUid) continue
        }
        if (terminalIsNewer(terminal, chosen)) chosen = terminal
      }
      return chosen
    }
    // 只有严格读取且 store 中确有 provision（提供者 fiber 为 ACTIVE）才算可用。
    // 非严格读取能看到的 provide 值若来自 PENDING/LOADING/UNLOADING fiber，说明
    // 提供者仍可能转为 ACTIVE，应等待重查（UNLOADING 在 Cordis 中 _unload 结束时
    // 若 epoch 仍有效会立即 _reload 回 LOADING→ACTIVE，是热重载过渡态，不是终态）。
    // 记忆表中的 FAILED/DISPOSED 只用于诊断原因；若已有新的潜在提供者在等待，
    // 则按等待处理，不把旧代终态锁死成新的 unavailable。
    const missing: string[] = []
    const awaitingProviders: string[] = []
    const terminalProviders = new Map<string, string>()
    const historicalMissing: string[] = []
    for (const name of requiredServicesNow()) {
      const registryTerminalEvidence = registryTerminalLabelsFor(name).join(', ')
      const previousEvidence = lastRegistryTerminalEvidence.get(name)
      if (previousEvidence !== undefined && previousEvidence !== registryTerminalEvidence) {
        // 当前 registry 终态提供者集合/真实失败名变化（含尚未 provide 就失败的新提供者）
        // 即一次新代：只有当前缺失/等待中的服务才借此释放旧代的等待/告警锁。
        providerGenerationChanged(name)
      }
      lastRegistryTerminalEvidence.set(name, registryTerminalEvidence)
      if (ctx.get(name) !== undefined) continue
      const snapshot = providerSnapshot(name)
      const remembered = knownProviderFibers.get(name)
      // providerSnapshot 在没有可见 impl 时返回旧记忆状态；若记忆的旧 fiber 已离开 registry，
      // 或当前 registry 出现了结构归属该服务的更新终态 fiber（例如新提供者在 provide 前失败），
      // 必须优先采用新终态 fiber 的诊断，否则旧原因会永久遮蔽新提供者的真实失败。
      const newerTerminal = remembered !== undefined && !snapshot.visible
        ? newerRegistryTerminalFor(name, remembered)
        : undefined
      const state = newerTerminal !== undefined
        ? (newerTerminal.state === 'FAILED' ? FIBER_FAILED : FIBER_DISPOSED)
        : snapshot.state
      const hasPotentialProvider = potentialProviderNames(name).length > 0
      if (state === FIBER_PENDING || state === FIBER_LOADING || state === FIBER_UNLOADING) {
        awaitingProviders.push(name)
        continue
      }
      if (state === FIBER_ACTIVE && snapshot.visible) {
        // 提供者 fiber ACTIVE 且 store 中确有 provision（例如提供了合法 undefined 值）：
        // 由 runner 注入路径接管，不算缺失。
        continue
      }
      if (state === FIBER_ACTIVE) {
        // remembered ACTIVE 但当前 store 已无该提供者的 impl：服务被撤回，不能当可用。
        if (hasPotentialProvider) {
          awaitingProviders.push(name)
        } else {
          const remembered = knownProviderFibers.get(name)
          const suffix = remembered?.providerName !== undefined ? ` (${remembered.providerName})` : ''
          // 仅当真实观察到 ACTIVE 后再失去 impl 才记 withdrawn；否则按一般不可用。
          terminalProviders.set(name, `${snapshot.observedActive ? 'withdrawn' : 'unavailable'}${suffix}`)
          missing.push(name)
        }
        continue
      }
      if (state === FIBER_FAILED || state === FIBER_DISPOSED) {
        if (hasPotentialProvider) {
          // 旧提供者已终态，但新提供者仍 PENDING/LOADING/UNLOADING：按等待处理。
          awaitingProviders.push(name)
        } else {
          if (newerTerminal !== undefined) {
            terminalProviders.set(name, `${newerTerminal.state} (${newerTerminal.name})`)
          } else {
            const label = state === FIBER_FAILED ? 'FAILED' : 'DISPOSED'
            const currentRemembered = knownProviderFibers.get(name)
            const suffix = currentRemembered?.providerName !== undefined ? ` (${currentRemembered.providerName})` : ''
            terminalProviders.set(
              name,
              currentRemembered !== undefined ? `${label}${suffix}` : (registryTerminalFor(name) ?? label),
            )
          }
          missing.push(name)
        }
        continue
      }
      if (hasPotentialProvider) {
        // 记忆表为空（冷启动）但 registry 中已有可提供该服务的新 fiber 在等待依赖。
        awaitingProviders.push(name)
        continue
      }
      let loose: unknown
      try {
        loose = ctx.get(name, false)
      } catch {
        loose = undefined
      }
      const registryTerminal = registryTerminalFor(name)
      if (state !== undefined || loose !== undefined) {
        // 已有 provide 但提供者 fiber 状态无法读取：保守按终态处理，保持 fail-closed。
        terminalProviders.set(name, 'unavailable')
      } else if (registryTerminal !== undefined) {
        // 冷启动：registry 中仍在册的真实 FAILED fiber 的结构化提供者证据（含 runtime 名）。
        terminalProviders.set(name, registryTerminal)
      } else if (serviceWasDeclared(name)) {
        // 进程级 props 历史只作辅助：说明该服务历史上出现过，绝不据此标 withdrawn，
        // 也不把这句历史声明写进本次缺失原因；仅用于不被无关 LOADING 插件拖入等待。
        historicalMissing.push(name)
      }
      missing.push(name)
    }
    waitRelevantServices = new Set([...missing, ...awaitingProviders])
    if (missing.length === 0 && awaitingProviders.length === 0) {
      waitRelevantServices = new Set()
      beginWaitGeneration()
      return
    }
    const historicalSet = new Set(historicalMissing)
    const causeKey = missing
      .map(name => `${name}=${terminalProviders.get(name) ?? (historicalSet.has(name) ? 'historical' : 'missing')}`)
      .sort()
      .join('|') + '#' + missing
      .map(name => `${name}[registry:${lastRegistryTerminalEvidence.get(name) ?? ''}]`)
      .sort()
      .join('|')
    // 特定服务提供者已是 FAILED/DISPOSED/撤回：确定性不可用，及时告警，不被无关插件拖住。
    if (terminalProviders.size > 0) {
      warnUnavailable(causeKey, unavailableReason(missing, terminalProviders, failed))
      return
    }
    // 进程级历史声明只作辅助：无当前潜在提供者时及时报 unavailable，但绝不写 withdrawn。
    if (historicalMissing.length > 0 && awaitingProviders.length === 0) {
      warnUnavailable(causeKey, unavailableReason(missing, terminalProviders, failed))
      return
    }
    // registry 里已有仍在册的终态 FAILED fiber（例如 watcher 安装前就失败但 fiber
    // 留在 registry 的提供者；已 dispose 的冷启动提供者已被 Cordis 移除，不在此列），
    // 且没有任何服务在等新的潜在提供者：立即报真实原因，不被无关 LOADING 拖住。
    if (awaitingProviders.length === 0 && missing.length > 0 && failed.length > 0) {
      warnUnavailable(causeKey, unavailableReason(missing, terminalProviders, failed))
      return
    }
    // 所有插件都已落定且仍缺且没有等待中的提供者：确定性不可用。
    if (pending.length === 0 && loading.length === 0 && unloading.length === 0 && awaitingProviders.length === 0) {
      warnUnavailable(causeKey, unavailableReason(missing, terminalProviders, failed))
      return
    }
    // 组合尚未稳定：provider PENDING/LOADING/UNLOADING，或注册表里还有
    // PENDING/LOADING/UNLOADING 插件（可能稍后 provide）。延时重查；
    // dispose/runner 触发时清理该定时器。
    // 宽限期到后只发“仍在等待”有界提示一次并停止重排，不断言 unavailable。
    const timestamp = now()
    if (missingWaitStartedAt === undefined) missingWaitStartedAt = timestamp
    const elapsed = timestamp - missingWaitStartedAt
    if (elapsed < waitNoticeMs) {
      scheduleMissingCheck(recheckMs)
      return
    }
    const waiting: string[] = []
    if (awaitingProviders.length > 0) waiting.push(`provider(s) for ${awaitingProviders.join(', ')}`)
    if (pending.length > 0) waiting.push(`pending plugin(s) ${pending.join(', ')}`)
    if (loading.length > 0) waiting.push(`loading plugin(s) ${loading.join(', ')}`)
    if (unloading.length > 0) waiting.push(`unloading plugin(s) ${unloading.join(', ')}`)
    if (failed.length > 0) {
      waiting.push(`failed plugin(s) ${failed.map(plugin => `${plugin.name} (${plugin.state})`).join(', ')}`)
    }
    const missingNote = missing.length > 0
      ? `required service(s) not yet available: ${missing.join(', ')}`
      : 'no required service is missing yet'
    warnWaiting(`still waiting on ${waiting.join('; ')} after ${elapsed}ms (${missingNote})`)
  }

  const routeFiber = ctx.inject(['connection'], (c) => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    // Bind at extraction (an unbound hand-off loses `this` on the real face).
    const register = typeof connection?.fetch?.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (register === undefined) return
    try {
      c.effect(() => register({
        path: BACKFILL_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: () => {
          requested = true
          tryLaunch()
          // 适配器解析失败不依赖缺失探测（adapterSettled 已置位），dashboard 首次
          // 打开时在这里按 requested 门控补报真实原因；重复请求由去重键吞掉。
          if (pendingResolveFailure !== undefined) {
            warnUnavailable(`resolve:${pendingResolveFailure}`, pendingResolveFailure)
          }
          // 服务可能仍在组合中：等本轮的同步组合结束后再判断是否真的缺失。
          clearMissingTimer()
          if (!adapterSettled) scheduleMissingCheck(0)
          return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } })
        },
      }), 'dsh-context-redline: backfill route')
    } catch {
      // A hostile or rejecting registry leaves the route absent — the pass
      // simply never arms.
      return
    }
  })
  rememberOwnFiber(routeFiber)

  /**
   * 准备一代可运行的回填：解析适配器、绑定 abort 与 launch。返回给 Cordis 的
   * disposer 在依赖卸载时 abort 在途 pass，并把“未正常完成”交回缺失探测；
   * 提供者恢复后 Cordis 重新激活 runner/嵌套 inject，新的 launch 因
   * passCompleted 仍为 false 而获准续跑剩余会话。正常走完的 pass 置
   * passCompleted=true，之后重新激活保持 one-pass。
   */
  const activatePass = (injected: {
    sessionQuery?: unknown
    sessionProjectionCache?: unknown
    sessionPersistence?: unknown
    sessions?: unknown
  }): (() => void) => {
    if (passCompleted) {
      adapterSettled = true
      clearMissingTimer()
      beginWaitGeneration()
      return () => {}
    }
    const resolved = resolveBackfillAdapter(ctx, injected, pendingSessionWrites)
    if ('reason' in resolved) {
      adapterSettled = true
      clearMissingTimer()
      // 新一轮激活失败也是新代：先释放旧代告警锁，确保本次真实原因不被永久吞掉。
      beginWaitGeneration()
      pendingResolveFailure = resolved.reason
      // 插件加载时不提前告警：未请求 dashboard 的部署保持安静，route 请求时再报。
      if (requested) warnUnavailable(`resolve:${resolved.reason}`, resolved.reason)
      return () => {}
    }
    adapterSettled = true
    clearMissingTimer()
    pendingResolveFailure = undefined
    // 成功激活：等待代结束，旧代的等待计时与等待提示状态作废，供后续热重载重新计时。
    beginWaitGeneration()
    const adapter = resolved.adapter
    const query = asRecord(injected.sessionQuery) as unknown as SessionQueryLike
    const sessions = asRecord(injected.sessions)

    const abort = new AbortController()
    let launchForThisActivation: (() => void) | null = null
    const run = async (): Promise<void> => {
      const listed = await query.listSessions(abort.signal)
      // dispose/abort 后在途 listSessions 才解析为非数组：静默退出，不误报。
      if (isAborted(abort.signal)) return
      if (!Array.isArray(listed)) {
        ctx.logger.warn('dsh-context-redline: projection backfill skipped (sessionQuery.listSessions returned a non-array listing)')
        return
      }
      let folded = 0
      let refused = 0
      for (const record of listed) {
        if (abort.signal.aborted) return
        const header = headerOf(record)
        if (header === null || typeof header.cwd !== 'string') continue
        if (isLive(sessions, header.id)) continue
        if (adapter.servesRows(header)) continue
        try {
          const wrote = await adapter.refill(header, abort.signal)
          if (isAborted(abort.signal)) return
          // 冷读期间转为 live 被跳过的会话不计数，也不报告成功。
          if (wrote) folded++
        } catch (error: unknown) {
          if (isAborted(abort.signal)) return
          if (isUnsupportedFormat(error)) {
            // Permanent and source-side: the per-session detail drops to
            // debug; the summary below is the pass's only above-debug word.
            refused++
            ctx.logger.debug(`dsh-context-redline: projection backfill skipped "${header.id}" (${messageOf(error)})`)
          } else {
            ctx.logger.warn(`dsh-context-redline: projection backfill skipped "${header.id}" (${messageOf(error)})`)
          }
        }
        // Pace the pass: hundreds of cold reads in one breath would starve the host.
        await new Promise(resolve => setTimeout(resolve, yieldMs))
        // 最后一个会话写完后的节流睡眠期间被卸载：不再输出汇总 info。
        if (isAborted(abort.signal)) return
      }
      if (isAborted(abort.signal)) return
      if (folded > 0) ctx.logger.info(`dsh-context-redline: projection rows backfilled for ${folded} session(s)`)
      if (refused > 0) {
        ctx.logger.info(`dsh-context-redline: projection backfill skipped ${refused} session(s) (legacy log format is not migratable; sources left unchanged)`)
      }
      // 只有未被 abort、走到汇总落点的一次 pass 才算正常完成；被依赖卸载
      // 中断的各退出点已在上面静默返回且不置位，重新激活时允许续跑。
      passCompleted = true
    }
    launchForThisActivation = () => {
      void run().catch((error: unknown) => {
        if (!abort.signal.aborted) ctx.logger.warn(`dsh-context-redline: projection backfill stopped early (${messageOf(error)})`)
      })
    }
    launch = launchForThisActivation
    tryLaunch()
    let cleaned = false
    return () => {
      if (cleaned) return
      cleaned = true
      abort.abort()
      if (launch === launchForThisActivation) launch = null
      if (!passCompleted && !disposed) {
        // 未完成的 pass 由依赖卸载中断：把缺失/等待判定交还给探测，
        // 提供者永久失败会按终态告警，恢复则会重新激活并续跑。
        adapterSettled = false
        // abort 转入缺失探测即进入新的等待代：计时从这次 abort 之后重新起算。
        beginWaitGeneration()
        if (requested) scheduleMissingCheck(0)
      }
    }
  }

  const runnerFiber = ctx.inject([...REQUIRED_SERVICES], (raw) => {
    if (passCompleted) {
      adapterSettled = true
      clearMissingTimer()
      beginWaitGeneration()
      return undefined
    }
    const injected = raw as unknown as {
      sessionQuery?: unknown
      sessionProjectionCache?: unknown
      sessionPersistence?: unknown
      sessions?: unknown
    }
    const cache = asRecord(injected.sessionProjectionCache)
    const persistence = asRecord(ctx.get('sessionPersistence') ?? injected.sessionPersistence)
    const legacyCacheReady = cache !== null
      && typeof cache.cachedSnapshot === 'function'
      && typeof cache.coldSnapshot === 'function'
    const legacyFace = legacyCacheReady && persistence !== null && typeof persistence.open === 'function'
    const modernCacheReady = cache !== null
      && typeof cache.checkpointRowsForHeader === 'function'
      && typeof cache.write === 'function'
    if (!legacyFace && modernCacheReady) {
      // modern 适配额外依赖 sessionData/sessionProjections：用嵌套 deferred
      // inject 等它们真正 ACTIVE；它们的提供者热重载也会卸载本代 pass 并在
      // 恢复后重新激活，而不是解析一次失败就永久放弃。
      const prerequisiteFiber = raw.inject([...MODERN_ADAPTER_SERVICES], () => activatePass(injected))
      rememberOwnFiber(prerequisiteFiber)
      return undefined
    }
    return activatePass(injected)
  })
  rememberOwnFiber(runnerFiber)

  // fiber / 服务拓扑变化（PENDING/LOADING -> ACTIVE/FAILED/DISPOSED 等）时零延迟
  // 重查一次：先记下仍可见的提供者 fiber（真实 Cordis 稍后会在 _unload 中删除
  // provision），再在宽限提示停止重排后补报真实落定或终态原因，不靠周期性续命。
  const offTopology: (() => void)[] = []
  const onTopologyChange = (): void => {
    if (disposed) return
    rememberVisibleProviders()
    if (!requested || adapterSettled) return
    scheduleMissingCheck(0)
  }
  for (const eventName of ['internal/status', 'internal/service']) {
    try {
      const registered = (ctx.on as unknown as (name: string, listener: () => void) => unknown)(eventName, onTopologyChange)
      if (typeof registered === 'function') offTopology.push(registered as () => void)
    } catch {
      // 旧版或裁剪版 Cordis 没有该事件时仍依赖另一个事件与定时重查。
    }
  }

  /** 幂等清理：手动 dispose() 与承载 fiber 卸载（ctx.effect）走同一个函数。 */
  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    beginWaitGeneration()
    clearMissingTimer()
    for (const off of offTopology.splice(0)) {
      try { off() } catch { /* 视图清理不应阻断卸载 */ }
    }
    for (const fiber of [routeFiber, runnerFiber]) {
      const handle = fiber as { dispose?: () => unknown } | undefined
      void handle?.dispose?.()
    }
  }
  // 生产调用方丢弃 watchActivityBackfill(ctx) 的返回值：把同一清理函数挂到当前
  // 插件 fiber 的 effect 上，卸载/重载时由 Cordis 执行（否则 disposed 永为 false，
  // ordinary setTimeout 继续每 20ms 重查并输出幽灵 still waiting warn）。
  ctx.effect(() => cleanup, 'dsh-context-redline: activity backfill cleanup')
  return cleanup
}

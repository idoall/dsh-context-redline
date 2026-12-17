// The projection warm-up (src/host/backfill.ts) over the REAL cordis
// context: the trigger route's gating (no connection, no registry — no
// pass), the one-pass-per-process arm (either half landing first, later
// route hits no-op), the deferred inject's service gating, the per-session
// skip ladder (malformed, invisible, live, already fully served), the
// cold-read → coldSnapshot fold path, per-session failure isolation with
// the migration-refusal accounting (debug detail, one summary info), and
// abort-on-dispose.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { BACKFILL_ROUTE, projectionCheckpointSessionOf, watchActivityBackfill } from '../../src/host/backfill'
import { scaledTimeout } from '../shared/test-budget'

/** Poll until the async run reaches a condition. */
async function until<T>(read: () => T | undefined, message: string, timeoutMs = scaledTimeout(300)): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.fail(message)
}

/** One captured route registration (the trigger half's observable). */
interface RouteBox {
  path?: string
  fetch?: (request: Request) => Promise<Response>
}

/** Fire the captured trigger route (the client's dashboard-open POST). */
async function trigger(route: RouteBox): Promise<Response> {
  // The route half registers on cordis's deferred inject — settle first.
  for (let i = 0; i < 300 && route.fetch === undefined; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.ok(route.fetch !== undefined, 'the backfill route registered')
  return route.fetch(new Request(`http://dsh.test${BACKFILL_ROUTE}`, { method: 'POST' }))
}

/** One log line the tests capture off the ctx logger. */
interface LogLine {
  level: string
  text: string
}

/** Capture the pass's log lines through the logger service's exporter sink. */
function captureLogs(ctx: Context): LogLine[] {
  const lines: LogLine[] = []
  // Lift every source's threshold to debug: the default exporter drops
  // warn/debug records before they reach the sink.
  ctx.logger.exporter({
    levels: { root: 3, 'dsh-context-redline': 3 },
    export(message) {
      lines.push({ level: message.type, text: message.args.map(a => String(a)).join(' ') })
    },
  })
  return lines
}

/**
 * One format-refusal face of the persistence seam. The format edge throws
 * `SessionFormatUnsupportedMigrationError`, but the seam translates it — with
 * the "source vN artifact remains unchanged (raw log: …)" suffix — into
 * `SessionFormatUnsupportedError` before the error escapes (issue #75): the
 * pass must classify BOTH faces as the same refusal.
 */
function unsupportedFormatError(name: string): Error {
  const error = new Error(
    'subagent/descriptor 0 uses unsupported descriptor version 2'
    + '; source v0 artifact remains unchanged (raw log: C:\\Users\\u\\.dsh\\sessions\\log.jsonl.zstd)',
  )
  error.name = name
  return error
}

/** A connection face whose route registration lands in `route`. */
function connectionOf(route: RouteBox): unknown {
  return {
    fetch: {
      register: (r: { path: string; fetch: RouteBox['fetch'] }) => {
        route.path = r.path
        route.fetch = r.fetch
        return () => {}
      },
    },
  }
}

interface FakeState {
  listed: unknown
  served: Set<string>
  live: Set<string>
  coldReads: string[]
  coldSnapshots: string[]
  failReads: Map<string, unknown>
}

function arm(ctx: Context, state: FakeState): RouteBox {
  const route: RouteBox = {}
  ctx.provide('connection', connectionOf(route))
  ctx.provide('sessionQuery', {
    listSessions: async () => state.listed,
  })
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (header: { id: string }) =>
      state.served.has(header.id)
        ? { asOfSeq: 0, values: { redlineActivity: { days: {} }, redlineTimeline: { ok: true } } }
        : undefined,
    coldSnapshot: (header: { id: string }) => {
      state.coldSnapshots.push(header.id)
      return { asOfSeq: 0, values: {} }
    },
  })
  ctx.provide('sessionPersistence', {
    open: async (id: string) => {
      state.coldReads.push(id)
      if (state.failReads.has(id)) throw state.failReads.get(id)
      const events: SessionEvent[] = []
      return {
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events }),
        close: async () => {},
      }
    },
  })
  ctx.provide('sessions', { get: (id: string) => (state.live.has(id) ? { id } : undefined) })
  return route
}

function fakeState(listed: unknown): FakeState {
  return {
    listed,
    served: new Set(),
    live: new Set(),
    coldReads: [],
    coldSnapshots: [],
    failReads: new Map(),
  }
}

/** One read-only data view shaped like the 0.3.0 `ReadonlySessionData` face. */
interface ModernHeader {
  id: string
  version: 4
  createdAt: number
  cwd?: string
  isSeeded: boolean
}

interface ModernData {
  header: ModernHeader
  inheritedEventCount: number
  readonlyView: () => ModernData
  getStates: () => {
    asOfSeq: number
    states: Record<string, unknown>
    meta: Record<string, { seq: number; stateVersion: number | undefined; registered: boolean; error: boolean }>
  }
}

/** Per-session overrides so seeded (forked) sessions and lifecycle fields are testable. */
interface ModernDataOverrides {
  version?: 4
  createdAt?: number
  cwd?: string
  isSeeded?: boolean
  inheritedEventCount?: number
}

/** The real 0.3.0 read-only data face: header + inherited cut + foldable states. */
function modernDataOf(id: string, overrides: ModernDataOverrides = {}): ModernData {
  const data: ModernData = {
    header: {
      id,
      version: overrides.version ?? 4,
      createdAt: overrides.createdAt ?? 1,
      cwd: overrides.cwd ?? `/repo/${id}`,
      isSeeded: overrides.isSeeded ?? false,
    },
    inheritedEventCount: overrides.inheritedEventCount ?? 0,
    readonlyView: () => data,
    getStates: () => ({
      asOfSeq: 0,
      states: {
        redlineActivity: { days: { '2026-12-17': { tokens: 10, requests: 1 } } },
        redlineTimeline: { lastUser: `hello-${id}` },
      },
      meta: {
        redlineActivity: { seq: 0, stateVersion: 3, registered: true, error: false },
        redlineTimeline: { seq: 0, stateVersion: 25, registered: true, error: false },
      },
    }),
  }
  return data
}

/** The complete identity SessionProjectionCache.write persists for a session. */
interface ModernIdentity {
  formatVersion: number
  createdAt: number
  cwd?: string
  isSeeded: boolean
  inheritedEventCount: number
}

/**
 * 一个形状完整的 live session 桩：提供 id/header/readonlyView，足以让严格镜像
 * 的真实 SessionProjectionCache.write 走到“是否就是 store 里的 live 实例”判断。
 */
function liveSessionOf(id: string): {
  id: string
  header: ModernHeader
  inheritedEventCount: number
  readonlyView: () => ModernData
} {
  const data = modernDataOf(id)
  return {
    id,
    header: data.header,
    inheritedEventCount: data.inheritedEventCount,
    readonlyView: () => data,
  }
}

interface ModernWrite {
  id: string
  identity: ModernIdentity
  rows: Record<string, { ver: number; seq: number; val: unknown }>
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

/** A test-controlled async gate for in-flight open/write races. */
function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Strict mirror of dsh 0.3.0-rc.3 SessionProjectionCache identityOf():
 * SessionLogOffset admits only a non-negative safe integer (never -0), an
 * unseeded lifecycle must carry cut 0, and the stored identity carries
 * formatVersion/createdAt/cwd/isSeeded/inheritedEventCount.
 */
function contractIdentityOf(header: ModernHeader, inheritedEventCount: unknown): ModernIdentity {
  if (
    typeof inheritedEventCount !== 'number'
    || !Number.isSafeInteger(inheritedEventCount)
    || inheritedEventCount < 0
    || Object.is(inheritedEventCount, -0)
  ) {
    throw new TypeError(`SessionLogOffset must be a non-negative safe integer, got ${String(inheritedEventCount)}`)
  }
  if (!header.isSeeded && inheritedEventCount !== 0) {
    throw new Error('unseeded projection-cache identity inherited event count must be 0')
  }
  return {
    formatVersion: header.version,
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    isSeeded: header.isSeeded,
    inheritedEventCount,
  }
}

interface ModernState {
  listed: unknown
  listCalls: number
  served: Map<string, Record<string, unknown>>
  /** live id → 稳定的 live session 实例（sessions.get 每次返回同一实例）。 */
  live: Map<string, unknown>
  dataOpens: { id: string; options: { mode?: string; signal?: unknown } }[]
  probes: { header: { id: string }; keys: readonly string[] | undefined }[]
  writes: ModernWrite[]
  flushes: string[]
  writeStarts: string[]
  failOpens: Map<string, unknown>
  failWrites: Map<string, unknown>
  probeThrows: Set<string>
  writeDelayMs: number
  writeGates: Map<string, Deferred>
  openGates: Map<string, Deferred>
  dataOverrides: Map<string, ModernDataOverrides>
}

function modernState(listed: unknown): ModernState {
  return {
    listed,
    listCalls: 0,
    served: new Map(),
    live: new Map(),
    dataOpens: [],
    probes: [],
    writes: [],
    flushes: [],
    writeStarts: [],
    failOpens: new Map(),
    failWrites: new Map(),
    probeThrows: new Set(),
    writeDelayMs: 0,
    writeGates: new Map(),
    openGates: new Map(),
    dataOverrides: new Map(),
  }
}

/** 镜像真实 sessions 注册表的最小面：同一 live id 的 get 返回同一实例，flush 记录到 state。 */
function modernSessionsFace(state: ModernState): {
  get(id: string): unknown
  flush(session: unknown): Promise<void>
} {
  return {
    // 严格镜像真实 sessions 注册表：同一 live id 的 get 必须返回同一个实例，
    // 否则 write 里 `sessions.get(session.id) === session` 的 flush 分支永远为假。
    get: (id: string): unknown => state.live.get(id),
    flush: async (session: unknown): Promise<void> => {
      state.flushes.push((session as { id: string }).id)
    },
  }
}

/**
 * 严格镜像真实 SessionProjectionCache.write（0.3.0-rc.3）的契约：
 * 1) 从 readonlyView().getStates() 提取带 stateVersion 的行；
 * 2) markClean（该适配器不在 cache 的 dirty map 中，故为 no-op）；
 * 3) 只有传入对象就是 store 里的 live session 才 flush；
 * 4) put(identityOf(header, inheritedEventCount), rows) 前校验身份。
 */
function modernCacheFace(state: ModernState): {
  checkpointRowsForHeader: () => undefined
  write: (session: {
    id: string
    header?: ModernHeader
    inheritedEventCount?: unknown
    readonlyView(): { getStates(): { states: Record<string, unknown>; meta: Record<string, { seq: number; stateVersion?: number }> } }
  }) => Promise<void>
} {
  const sessions = modernSessionsFace(state)
  return {
    checkpointRowsForHeader: () => undefined,
    write: async (session) => {
      const snapshot = session.readonlyView().getStates()
      const rows: Record<string, { ver: number; seq: number; val: unknown }> = {}
      for (const [key, meta] of Object.entries(snapshot.meta)) {
        if (meta.stateVersion === undefined) continue
        rows[key] = { ver: meta.stateVersion, seq: meta.seq, val: structuredClone(snapshot.states[key]) }
      }
      if (session.header === undefined || session.header === null || typeof session.header !== 'object') {
        throw new TypeError('projection checkpoint requires session.header')
      }
      if (session.header.id !== session.id) {
        throw new Error(`projection checkpoint header id "${String(session.header.id)}" does not match session id "${String(session.id)}"`)
      }
      if (sessions.get(session.id) === session) await sessions.flush(session)
      const identity = contractIdentityOf(session.header, session.inheritedEventCount)
      state.writeStarts.push(session.id)
      const writeGate = state.writeGates.get(session.id)
      if (writeGate !== undefined) await writeGate.promise
      if (state.writeDelayMs > 0) await new Promise(resolve => setTimeout(resolve, state.writeDelayMs))
      if (state.failWrites.has(session.id)) throw state.failWrites.get(session.id)
      state.writes.push({ id: session.id, identity, rows })
      // 镜像真实持久化缓存：写入成功后 header-only 读取立刻能服务这些行；
      // 回填被中断后重跑时，servesRows 因此跳过已写完的会话，不重复写也不重复计数。
      const values: Record<string, unknown> = {}
      for (const [key, row] of Object.entries(rows)) values[key] = row.val
      state.served.set(session.id, values)
    },
  }
}

/** 真实 sessionData.open 读取面桩（异步 provider 测试与 provideModernServices 共用）。 */
function modernSessionDataFace(state: ModernState): {
  open(id: string, openOptions: { mode?: string; signal?: unknown }): Promise<ModernData>
} {
  return {
    open: async (id: string, openOptions: { mode?: string; signal?: unknown }) => {
      state.dataOpens.push({ id, options: openOptions })
      if (state.failOpens.has(id)) throw state.failOpens.get(id)
      const gate = state.openGates.get(id)
      if (gate !== undefined) await gate.promise
      return modernDataOf(id, state.dataOverrides.get(id))
    },
  }
}

/** 真实 sessionProjections.getProjectionsFromCache 读取面桩。 */
function modernProjectionsFace(state: ModernState): {
  getProjectionsFromCache(header: { id: string }, keys?: readonly string[]): unknown
} {
  return {
    getProjectionsFromCache: (header: { id: string }, keys?: readonly string[]) => {
      state.probes.push({ header, keys })
      if (state.probeThrows.has(header.id)) throw new Error('probe exploded')
      const values = state.served.get(header.id)
      return values === undefined ? undefined : { asOfSeq: 0, values }
    },
  }
}

/**
 * Provide the real 0.3.0 service faces: `sessionProjectionCache` exposes
 * `checkpointRowsForHeader` + `write`, `sessionProjections` exposes
 * `getProjectionsFromCache`, `sessionData` exposes read-only `open`, and
 * `sessionPersistence` is present but must never be used by this path.
 */
function provideModernServices(
  ctx: Context,
  state: ModernState,
  options: { omit?: 'sessionData' | 'sessionProjections' | 'listSessions' | 'sessionProjectionCache'; cache?: unknown } = {},
): void {
  if (options.omit === 'listSessions') {
    ctx.provide('sessionQuery', { notListSessions: true })
  } else {
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        state.listCalls++
        return state.listed
      },
    })
  }
  const sessions = modernSessionsFace(state)
  if (options.omit !== 'sessionProjectionCache') {
    ctx.provide('sessionProjectionCache', options.cache ?? modernCacheFace(state))
  }
  ctx.provide('sessionPersistence', {
    open: async () => { throw new Error('the 0.3.0 path must read through sessionData.open') },
  })
  if (options.omit !== 'sessionData') {
    ctx.provide('sessionData', modernSessionDataFace(state))
  }
  if (options.omit !== 'sessionProjections') {
    ctx.provide('sessionProjections', modernProjectionsFace(state))
  }
  ctx.provide('sessions', sessions)
}

/**
 * Arm the pass over the real 0.3.0 service faces on the root context.
 */
function armModern(
  ctx: Context,
  state: ModernState,
  options: { omit?: 'sessionData' | 'sessionProjections' | 'listSessions' | 'sessionProjectionCache'; cache?: unknown } = {},
): RouteBox {
  const route: RouteBox = {}
  ctx.provide('connection', connectionOf(route))
  provideModernServices(ctx, state, options)
  return route
}

interface ProjectionCacheContractModule {
  SessionProjectionCache: {
    prototype: { write(session: unknown): Promise<void> }
  }
}

/**
 * Resolve the installed 0.3.0 projection-cache package for the direct contract
 * test. The repo's own devDependencies pin 0.2.3, so first try the bare
 * specifier (works when a 0.3.0 copy is linked) and then the global DSH
 * install beside the running node executable. Returns null when neither
 * resolves so the caller executes the pinned local contract fixture instead
 * (never skips; clean CI still runs the contract assertions).
 */
async function loadInstalledProjectionCache(): Promise<ProjectionCacheContractModule | null> {
  // 1) 裸包说明符：先解析，解析不到（MODULE_NOT_FOUND/ERR_MODULE_NOT_FOUND）才算未安装。
  const packageName = PROJECTION_CACHE_PACKAGE
  let bareInstalled = false
  try {
    createRequire(import.meta.url).resolve(packageName)
    bareInstalled = true
  } catch (error) {
    if (!isModuleNotFound(error)) throw error
  }
  if (bareInstalled) {
    const mod = await importProjectionCacheCandidate(packageName, packageName)
    if (mod !== null) return mod
  }
  // 2) 全局 DSH 安装路径：路径不存在才算未安装；路径存在而 import/导出失败必须直接抛出。
  if (existsSync(GLOBAL_PROJECTION_CACHE_ENTRY)) {
    return importProjectionCacheCandidate(pathToFileURL(GLOBAL_PROJECTION_CACHE_ENTRY).href, GLOBAL_PROJECTION_CACHE_ENTRY)
  }
  return null
}

const PROJECTION_CACHE_PACKAGE = '@deepseek-ai/dsh-session-projection-cache'
const GLOBAL_PROJECTION_CACHE_ENTRY = resolve(
  dirname(process.execPath),
  '../lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-projection-cache/lib/index.js',
)

function isModuleNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

/**
 * 导入一个已经找到的候选包：找到但 import 失败或导出缺失都直接 throw，绝不静默回落夹具。
 */
async function importProjectionCacheCandidate(
  specifier: string,
  label: string,
): Promise<ProjectionCacheContractModule> {
  let mod: { SessionProjectionCache?: unknown }
  try {
    mod = await import(/* @vite-ignore */ specifier) as { SessionProjectionCache?: unknown }
  } catch (error) {
    throw new Error(`projection-cache contract package found at ${label} but failed to import: ${String(error)}`, { cause: error })
  }
  if (typeof mod.SessionProjectionCache !== 'function') {
    throw new Error(`projection-cache contract package found at ${label} does not export SessionProjectionCache`)
  }
  return {
    SessionProjectionCache: mod.SessionProjectionCache as unknown as ProjectionCacheContractModule['SessionProjectionCache'],
  }
}

/** 本机是否确实能解析到真实包；用于强制「本机必须走真实包、只有真实未安装才用夹具」。 */
function installedProjectionCacheAvailable(): boolean {
  if (existsSync(GLOBAL_PROJECTION_CACHE_ENTRY)) return true
  try {
    createRequire(import.meta.url).resolve(PROJECTION_CACHE_PACKAGE)
    return true
  } catch {
    return false
  }
}

/**
 * 本地契约夹具：逐行镜像真实包 `@deepseek-ai/dsh-session-projection-cache@0.3.0-rc.3`
 * （lib/index.js）中 `SessionProjectionCache.write` / `markClean` / `put` /
 * `identityOf` 的关键逻辑（含 SessionLogOffset 的非负安全整数、非 -0 校验）。
 * 它不是已安装的真实包，也不冒充真实包：只在无法解析真实包时（干净 checkout/CI）
 * 作为固定契约执行，使这两条契约测试不再静默 ctx.skip。真实包可解析时仍直接
 * 执行真实包。
 */
function createLocalProjectionCacheContractFixture(): ProjectionCacheContractModule['SessionProjectionCache'] {
  class LocalProjectionCacheContractFixture {
    dirty = new Map<unknown, { pending: number; timer: ReturnType<typeof setTimeout> | undefined }>()
    ctx!: {
      sessions: { get(id: string): unknown; flush(session: unknown): Promise<void> }
    }
    table!: {
      put(
        id: string,
        record: { identity: ModernIdentity; rows: Record<string, { ver: number; seq: number; val: unknown }> },
      ): Promise<void>
    }
    async write(session: {
      id: string
      header: ModernHeader
      inheritedEventCount: unknown
      readonlyView(): {
        getStates(): {
          states: Record<string, unknown>
          meta: Record<string, { seq: number; stateVersion?: number }>
        }
      }
    }): Promise<void> {
      // 对应真实 write()：取 states → markClean → 仅 live 实例 flush → put(identityOf(...), rows)。
      const snapshot = session.readonlyView().getStates()
      const rows: Record<string, { ver: number; seq: number; val: unknown }> = {}
      for (const [key, meta] of Object.entries(snapshot.meta)) {
        if (meta.stateVersion === undefined) continue
        rows[key] = {
          ver: meta.stateVersion,
          seq: meta.seq,
          val: structuredClone(snapshot.states[key]),
        }
      }
      this.markClean(session)
      if (this.ctx.sessions.get(session.id) === session) await this.ctx.sessions.flush(session)
      await this.put(session.id, contractIdentityOf(session.header, session.inheritedEventCount), rows)
    }
    markClean(session: unknown): void {
      const state = this.dirty.get(session)
      if (state === undefined) return
      state.pending = 0
      if (state.timer !== undefined) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
    }
    async put(
      id: string,
      identity: ModernIdentity,
      rows: Record<string, { ver: number; seq: number; val: unknown }>,
    ): Promise<void> {
      // 真实 put() 用 snapshotJsonValue 做纯 JSON 克隆/校验；夹具数据均为可克隆纯 JSON。
      await this.table.put(id, { identity, rows: structuredClone(rows) })
    }
  }
  return LocalProjectionCacheContractFixture as unknown as ProjectionCacheContractModule['SessionProjectionCache']
}

/**
 * 契约测试取用的实现：真实包可解析时直接用真实包；否则执行带版本标注的本地
 * 夹具（绝不 ctx.skip，干净 CI 也能拦住契约回归）。
 */
async function loadProjectionCacheContract(): Promise<{
  SessionProjectionCache: ProjectionCacheContractModule['SessionProjectionCache']
  source: 'installed-package' | 'local-pinned-fixture'
}> {
  const installed = await loadInstalledProjectionCache()
  if (installed !== null) {
    return { SessionProjectionCache: installed.SessionProjectionCache, source: 'installed-package' }
  }
  return {
    SessionProjectionCache: createLocalProjectionCacheContractFixture(),
    source: 'local-pinned-fixture',
  }
}

describe('watchActivityBackfill', () => {
  test('a deployment without any service never fires either half', async () => {
    const ctx = new Context()
    const dispose = watchActivityBackfill(ctx)
    dispose()
    await new Promise(resolve => setTimeout(resolve, 5))
    // Nothing to assert beyond: no throw, no pending work.
  })

  test('cold-path faces without a connection arm nothing — the pass waits for its reader', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.deepEqual(state.coldReads, [], 'no trigger route — no cold read')
  })

  test('a connection without the exact-route registry never arms the pass', async () => {
    const ctx = new Context()
    ctx.provide('connection', { notFetch: true })
    ctx.provide('sessionQuery', { listSessions: async () => [] })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    dispose()
  })

  test('a throwing route registry never arms the pass', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    ctx.provide('connection', {
      fetch: {
        register: () => { throw new Error('registry hostile') },
      },
    })
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.deepEqual(state.coldReads, [], 'a throwing registry leaves the route absent')
  })

  test('incomplete faces are re-proved away — an armed request waits, then never launches', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { notListSessions: true })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(state.coldReads, [], 'the armed request holds until the faces complete')

    // Re-arm the same face-shaped hole twice more: the request may land
    // before or after the broken face — the re-proof answers either way.
    for (const broken of [
      { sessionProjectionCache: { coldSnapshot: () => ({}) } },
      { sessionPersistence: { notOpen: true } },
    ]) {
      const ctxN = new Context()
      const routeN: RouteBox = {}
      ctxN.provide('connection', connectionOf(routeN))
      ctxN.provide('sessionQuery', { listSessions: async () => state.listed })
      ctxN.provide('sessionProjectionCache', broken.sessionProjectionCache
        ?? { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
      ctxN.provide('sessionPersistence', broken.sessionPersistence ?? { open: async () => ({}) })
      ctxN.provide('sessions', { get: () => undefined })
      const disposeN = watchActivityBackfill(ctxN)
      await trigger(routeN)
      await new Promise(resolve => setTimeout(resolve, 20))
      disposeN()
      assert.deepEqual(state.coldReads, [], 'the broken face keeps the pass unarmed')
    }
    dispose()
  })

  test('a fully-served corpus completes silently (no fold, no info line)', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    state.served.add('a')
    let listed = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        listed++
        return state.listed
      },
    })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: (header: { id: string }) =>
        state.served.has(header.id)
          ? { asOfSeq: 0, values: { redlineActivity: { days: {} }, redlineTimeline: { ok: true } } }
          : undefined,
      coldSnapshot: () => {
        state.coldSnapshots.push('x')
        return {}
      },
    })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (listed > 0 ? true : undefined), 'the corpus was queried')
    await new Promise(resolve => setTimeout(resolve, 40))
    dispose()
    assert.deepEqual(state.coldReads, [], 'nothing to fold')
    assert.deepEqual(state.coldSnapshots, [])
  })

  test('the 0.1.7 face answers when the 3-arg spelling throws (the rc.2 cachedSnapshot signature)', async () => {
    // dsh 0.1.7-rc.2 dropped the probe's offset parameter: a 3-arg call binds
    // the branded offset onto `keys`, where `new Set(0)` throws as soon as a
    // served record is reached. The probe must fall through to the newer
    // 2-arg face instead of reading every served session as "not served".
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const arities: number[] = []
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        arities.push(0)
        return state.listed
      },
    })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: (header: { id: string }, offsetOrKeys: unknown, keys?: unknown) => {
        arities.push(keys === undefined ? 2 : 3)
        if (keys !== undefined) throw new TypeError('offset is not iterable')
        return header.id === 'a'
          ? { asOfSeq: 0, values: { redlineActivity: { days: {} }, redlineTimeline: { ok: true } } }
          : undefined
      },
      coldSnapshot: () => {
        state.coldSnapshots.push('x')
        return {}
      },
    })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (arities.length > 0 ? true : undefined), 'the corpus was queried')
    await new Promise(resolve => setTimeout(resolve, 40))
    dispose()
    assert.deepEqual(state.coldReads, [], 'the newer face served the rows — no cold read')
    assert.deepEqual(state.coldSnapshots, [])
    assert.deepEqual([...new Set(arities)].sort(), [0, 2, 3], 'the 3-arg spelling was tried first, the 2-arg face answered')
  })

  test('a rejection landing AFTER abort skips the warn (the unload owns the silence)', async () => {
    const ctx = new Context()
    let started = false
    let rejectListed: (error: Error) => void = () => {}
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => new Promise((_resolve, reject) => {
        started = true
        rejectListed = reject
      }),
    })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (started ? true : undefined), 'the run listed the corpus')
    dispose()
    rejectListed(new Error('corpus down'))
    await new Promise(resolve => setTimeout(resolve, 20))
  })

  test('a non-array listing landing AFTER abort skips the warn (the unload owns the silence)', async () => {
    const ctx = new Context()
    let started = false
    let resolveListed: (value: unknown) => void = () => {}
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => new Promise((resolve) => {
        started = true
        resolveListed = resolve
      }),
    })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (started ? true : undefined), 'the run listed the corpus')
    dispose()
    resolveListed({ not: 'an array' })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'an aborted pass never warns about the late listing')
  })

  test('sessions missing their row get one cold read each; served, live, and malformed ones skip', async () => {
    const ctx = new Context()
    const state = fakeState([
      { header: { id: 'e' } },                    // invisible (no cwd)
      { header: { id: '' } },                     // malformed id
      { header: 7 },                              // malformed header
      null,                                       // malformed record
      { header: { id: 'b', cwd: '/repo/b' } },    // already served
      { header: { id: 'd', cwd: '/repo/d' } },    // live
      { header: { id: 'a', cwd: '/repo/a' } },
      { header: { id: 'c', cwd: '/repo/c' } },
    ])
    state.served.add('b')
    state.live.add('d')
    const route = arm(ctx, state)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    // The skip-guard records come first, so every guard branch runs before
    // the two folds complete the observable signal; the run then finishes.
    await until(() => (state.coldSnapshots.length >= 2 ? true : undefined), 'two cold folds')
    await new Promise(resolve => setTimeout(resolve, 60))
    dispose()
    assert.deepEqual(state.coldReads.sort(), ['a', 'c'])
    assert.deepEqual(state.coldSnapshots.sort(), ['a', 'c'])
  })

  test('a session serving only the activity row (timeline version-stale) gets a cold refold', async () => {
    // The lastUser bump's whole point: a cached timeline row that predates
    // the field fails the version gate and reads as absent — the session is
    // NOT "already served" and its rows are rebuilt on the pass.
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => ({ asOfSeq: 0, values: { redlineActivity: { days: {} } } }),
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return { asOfSeq: 0, values: {} }
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the stale session folded')
    dispose()
    assert.deepEqual(state.coldSnapshots, ['a'])
  })

  test('a non-array listing ends the run without work', async () => {
    const ctx = new Context()
    const state = fakeState({ not: 'an array' })
    let listed = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        listed++
        return state.listed
      },
    })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (listed > 0 ? true : undefined), 'the corpus was queried')
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.deepEqual(state.coldReads, [])
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1, 'a live non-array listing still warns once')
    assert.match(warns[0].text, /non-array listing/)
  })

  test('a throwing probe (cachedSnapshot) reads as not-served and backfills', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => { throw new Error('identity mismatch') },
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return {}
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events: 'garbage' }),
        close: async () => {},
      }),
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the fold ran')
    dispose()
    assert.deepEqual(state.coldSnapshots, ['a'])
  })

  test('one unreadable log warns and the run continues with the next session', async () => {
    const ctx = new Context()
    const state = fakeState([
      { header: { id: 'bad', cwd: '/repo/bad' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    state.failReads.set('bad', new Error('no such session bad'))
    const route = arm(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the good session folded')
    dispose()
    assert.deepEqual(state.coldReads.sort(), ['bad', 'good'])
    assert.deepEqual(state.coldSnapshots, ['good'])
    const warns = lines.filter(l => l.level === 'warn')
    assert.equal(warns.length, 1, 'the unexpected failure keeps its own warn')
    assert.match(warns[0].text, /"bad"/)
  })

  test('migration-refused logs drop to debug and end in ONE summary info, no warn, and the run continues', async () => {
    const ctx = new Context()
    const state = fakeState([
      { header: { id: 'legacy-1', cwd: '/repo/legacy-1' } },
      { header: { id: 'legacy-2', cwd: '/repo/legacy-2' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    // One refusal per face of the seam's translation: the translated name a
    // real dsh delivers, and the untranslated format-edge name (either may
    // arrive) — both classify alike, one summary for the pair.
    state.failReads.set('legacy-1', unsupportedFormatError('SessionFormatUnsupportedError'))
    state.failReads.set('legacy-2', unsupportedFormatError('SessionFormatUnsupportedMigrationError'))
    const route = arm(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the good session folded')
    // The summary lines land after the loop's final pacing yield — settle first.
    await new Promise(resolve => setTimeout(resolve, 350))
    dispose()
    assert.deepEqual(state.coldReads.sort(), ['good', 'legacy-1', 'legacy-2'])
    assert.deepEqual(state.coldSnapshots, ['good'])
    assert.deepEqual(lines.filter(l => l.level === 'warn'), [], 'a migration refusal never warns')
    const infos = lines.filter(l => l.level === 'info')
    assert.equal(infos.length, 2, 'the folded count and ONE skip summary for the whole pass')
    assert.match(infos[0].text, /backfilled for 1 session\(s\)/)
    assert.match(infos[1].text, /skipped 2 session\(s\)/)
    assert.match(infos[1].text, /sources left unchanged/)
    const debugs = lines.filter(l => l.level === 'debug')
    assert.equal(debugs.length, 2, 'each refused session keeps a debug detail')
  })

  test('a hostile error object (throwing name, throwing toString) warns unprintable and the run continues', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'hostile', cwd: '/repo/hostile' } }])
    state.failReads.set('hostile', {
      get name(): string { throw new Error('no name for you') },
      toString(): string { throw new Error('no string for you') },
    })
    const route = arm(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.deepEqual(state.coldSnapshots, [])
    const warns = lines.filter(l => l.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /unprintable error/)
  })

  test('a mid-read failure closes the handle (a close failure adds nothing) and the run continues', async () => {
    const ctx = new Context()
    const state = fakeState([
      { header: { id: 'torn', cwd: '/repo/torn' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    let closes = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return {}
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: id === 'torn'
          ? async () => { throw new Error('torn tail') }
          : async () => ({ events: [] }),
        close: async () => {
          closes++
          if (id === 'torn') throw new Error('close failed too')
        },
      }),
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the good session folded')
    dispose()
    assert.equal(closes, 2, 'both handles closed — the torn one before the error propagated')
    assert.deepEqual(state.coldSnapshots, ['good'])
  })

  test('the route answers ok and every hit after the first is a no-op (one pass per process)', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    let listed = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        listed++
        return state.listed
      },
    })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return {}
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    const first = await trigger(route)
    assert.equal(route.path, BACKFILL_ROUTE)
    assert.deepEqual(await first.json(), { ok: true })
    await until(() => (listed === 1 ? true : undefined), 'the first pass listed the corpus')
    const second = await trigger(route)
    assert.deepEqual(await second.json(), { ok: true })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(listed, 1, 'the second POST is a no-op')
    assert.deepEqual(state.coldReads, ['a'])
    dispose()
  })

  test('a route hit BEFORE the cold-path faces compose still launches the pass (either half first)', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    // The request landed while only the route half existed; the faces land
    // now and the pass must still run.
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return {}
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the delayed pass ran')
    dispose()
    assert.deepEqual(state.coldReads, ['a'])
  })

  test('dispose aborts the pass mid-loop', async () => {
    const ctx = new Context()
    const many = Array.from({ length: 50 }, (_, i) => ({ header: { id: `s${i}`, cwd: '/repo' } }))
    const state = fakeState(many)
    const route = arm(ctx, state)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldReads.length >= 1 ? true : undefined), 'the run started')
    dispose()
    const seen = state.coldReads.length
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.ok(state.coldReads.length <= seen + 1, 'no further sessions read after abort')
  })

  test('a sessions service present-but-undefined folds without a live probe', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return {}
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    })
    ctx.provide('sessions', undefined)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the fold ran')
    dispose()
    assert.deepEqual(state.coldSnapshots, ['a'])
  })

  test('a throwing live-probe conservatively skips the session (no cold write over a possibly-live one)', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: () => ({}),
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => { throw new Error('registry broken') } })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 80))
    dispose()
    assert.deepEqual(state.coldReads, [], 'no cold read for a session whose liveness cannot be proven')
  })

  test('a failing listSessions rejection is contained (no unhandled rejection)', async () => {
    const ctx = new Context()
    let listed = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        listed++
        throw new Error('corpus down')
      },
    })
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined, coldSnapshot: () => ({}) })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (listed > 0 ? true : undefined), 'the corpus was queried')
    // The rejection lands and is logged while NOT aborted (the dispose follows).
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
  })

  test('0.3.0 cache face: an unserved cold session is folded through sessionData and checkpointed via write', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the modern write ran')
    await new Promise(resolve => setTimeout(resolve, 150))
    dispose()
    assert.deepEqual(state.dataOpens.map(open => [open.id, open.options.mode]), [['a', 'read']])
    assert.equal(state.writes[0].id, 'a')
    assert.deepEqual(state.writes[0].identity, {
      formatVersion: 4,
      createdAt: 1,
      cwd: '/repo/a',
      isSeeded: false,
      inheritedEventCount: 0,
    })
    assert.deepEqual(state.flushes, [], 'the adapter is never the store live session — no flush')
    assert.deepEqual(Object.keys(state.writes[0].rows).sort(), ['redlineActivity', 'redlineTimeline'])
    assert.equal(state.writes[0].rows.redlineActivity.ver, 3)
    assert.equal(state.writes[0].rows.redlineTimeline.ver, 25)
    assert.deepEqual(state.probes.map(probe => [probe.header.id, probe.keys]), [['a', ['redlineActivity', 'redlineTimeline']]])
    const infos = lines.filter(line => line.level === 'info')
    assert.ok(infos.some(line => /backfilled for 1 session\(s\)/.test(line.text)))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
  })

  test('0.3.0 cache face: a seeded session keeps its inherited cut and lifecycle identity in the checkpoint', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'seeded', cwd: '/repo/seeded' } }])
    state.dataOverrides.set('seeded', {
      version: 4,
      createdAt: 42,
      cwd: '/repo/seeded',
      isSeeded: true,
      inheritedEventCount: 12,
    })
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the seeded session wrote')
    await new Promise(resolve => setTimeout(resolve, 150))
    dispose()
    assert.equal(state.writes[0].id, 'seeded')
    assert.deepEqual(state.writes[0].identity, {
      formatVersion: 4,
      createdAt: 42,
      cwd: '/repo/seeded',
      isSeeded: true,
      inheritedEventCount: 12,
    })
    assert.deepEqual(Object.keys(state.writes[0].rows).sort(), ['redlineActivity', 'redlineTimeline'])
    assert.deepEqual(state.flushes, [])
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
  })

  test('0.3.0 cache face: adapter sessionLike satisfies the real SessionProjectionCache.write contract', async () => {
    // 真实包可解析时直接执行真实包；干净 CI 无全局 DSH 时执行带版本标注的本地夹具，不 skip。
    const contract = await loadProjectionCacheContract()
    process.stdout.write(`[backfill contract] SessionProjectionCache source: ${contract.source}\n`)
    if (installedProjectionCacheAvailable()) {
      assert.equal(contract.source, 'installed-package', '本机已安装真实 0.3.0 包时必须运行真实契约，不得静默回落夹具')
    } else {
      assert.equal(contract.source, 'local-pinned-fixture', '真实未安装时才允许使用带版本标注的本地固定夹具（非真实包）')
    }
    interface PutCall {
      id: string
      record: {
        identity: ModernIdentity
        rows: Record<string, { ver: number; seq: number; val: unknown }>
      }
    }
    const cases: { id: string; overrides: ModernDataOverrides; expected: ModernIdentity }[] = [
      {
        id: 'plain',
        overrides: {},
        expected: { formatVersion: 4, createdAt: 1, cwd: '/repo/plain', isSeeded: false, inheritedEventCount: 0 },
      },
      {
        id: 'forked',
        overrides: { version: 4, createdAt: 77, cwd: '/repo/forked', isSeeded: true, inheritedEventCount: 9 },
        expected: { formatVersion: 4, createdAt: 77, cwd: '/repo/forked', isSeeded: true, inheritedEventCount: 9 },
      },
    ]
    for (const testCase of cases) {
      // 两种非 live 注册表形态：get 返回 undefined，或返回一个同 id 的不同对象。
      for (const getMode of ['undefined', 'different'] as const) {
        const data = modernDataOf(testCase.id, testCase.overrides)
        // 走适配器共用的导出构造：sessionLike 构造回归会让真实契约测试直接变红。
        const sessionLike = projectionCheckpointSessionOf(data)
        const puts: PutCall[] = []
        const flushes: string[] = []
        const cache = Object.create(contract.SessionProjectionCache.prototype) as {
          dirty: Map<unknown, unknown>
          ctx: { sessions: { get(id: string): unknown; flush(session: unknown): Promise<void> } }
          table: { put(id: string, record: PutCall['record']): Promise<void> }
          write(session: unknown): Promise<void>
        }
        cache.dirty = new Map()
        cache.ctx = {
          sessions: {
            get: (id: string) => (getMode === 'undefined' ? undefined : { id }),
            flush: async (session: unknown) => { flushes.push((session as { id: string }).id) },
          },
        }
        cache.table = {
          put: async (id, record) => { puts.push({ id, record }) },
        }
        await cache.write(sessionLike)
        assert.deepEqual(puts.map(put => put.id), [testCase.id])
        assert.deepEqual(puts[0].record.identity, testCase.expected)
        assert.deepEqual(Object.keys(puts[0].record.rows).sort(), ['redlineActivity', 'redlineTimeline'])
        assert.deepEqual(flushes, [], `the adapter sessionLike is not the live store session (get=${getMode}) — no flush`)
      }
    }
  })

  test('0.3.0 cache face: the real SessionProjectionCache.write flushes when sessions.get returns the passed live session', async () => {
    // 真实包可解析时直接执行真实包；干净 CI 无全局 DSH 时执行带版本标注的本地夹具，不 skip。
    const contract = await loadProjectionCacheContract()
    process.stdout.write(`[backfill contract] SessionProjectionCache source (live flush): ${contract.source}\n`)
    if (installedProjectionCacheAvailable()) {
      assert.equal(contract.source, 'installed-package', '本机已安装真实 0.3.0 包时必须运行真实契约，不得静默回落夹具')
    } else {
      assert.equal(contract.source, 'local-pinned-fixture', '真实未安装时才允许使用带版本标注的本地固定夹具（非真实包）')
    }
    const data = modernDataOf('live')
    const sessionLike = projectionCheckpointSessionOf(data)
    const puts: string[] = []
    const flushed: unknown[] = []
    const cache = Object.create(contract.SessionProjectionCache.prototype) as {
      dirty: Map<unknown, unknown>
      ctx: { sessions: { get(id: string): unknown; flush(session: unknown): Promise<void> } }
      table: { put(id: string, record: unknown): Promise<void> }
      write(session: unknown): Promise<void>
    }
    cache.dirty = new Map()
    cache.ctx = {
      sessions: {
        get: (id: string) => (id === sessionLike.id ? sessionLike : undefined),
        flush: async (session: unknown) => { flushed.push(session) },
      },
    }
    cache.table = {
      put: async (id) => { puts.push(id) },
    }
    await cache.write(sessionLike)
    assert.deepEqual(puts, ['live'], 'the checkpoint was still persisted')
    assert.equal(flushed.length, 1, 'flush is called exactly once when the passed session is the live instance')
    assert.equal(flushed[0], sessionLike, 'flush receives the exact live session instance')
  })

  test('0.3.0 cache face: a live session (stable instance from sessions.get) is skipped — no open, no write, no flush', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'live', cwd: '/repo/live' } }])
    const liveSession = liveSessionOf('live')
    state.live.set('live', liveSession)
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.listCalls === 1 ? true : undefined), 'the corpus was listed')
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.deepEqual(state.probes, [], 'the live session is skipped before the cache probe')
    assert.deepEqual(state.dataOpens, [], 'the live session is not cold-opened')
    assert.deepEqual(state.writes, [], 'the live session is not checkpointed')
    assert.deepEqual(state.flushes, [], 'the live session is never flushed')
    assert.deepEqual(lines.filter(line => line.level === 'info' || line.level === 'warn'), [])
  })

  test('0.3.0 cache face: a session that goes live during the cold open skips the cold write — no write, no flush, no count', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const gate = deferred()
    state.openGates.set('a', gate)
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.dataOpens.length === 1 ? true : undefined), 'the cold open started')
    // 冷读期间会话变 live：open 返回后必须重新检查 liveness，不能写回旧快照。
    state.live.set('a', liveSessionOf('a'))
    gate.resolve()
    await new Promise(resolve => setTimeout(resolve, 160))
    dispose()
    assert.deepEqual(state.dataOpens.map(open => open.id), ['a'], 'the cold read still happened')
    assert.deepEqual(state.writes, [], 'a session that turned live during the open is never cold-written')
    assert.deepEqual(state.flushes, [], 'no flush for the skipped cold write')
    assert.deepEqual(lines.filter(line => line.level === 'info' || line.level === 'warn'), [], 'a skipped cold write is not counted or reported')
  })

  test('0.3.0 cache face: a live session writes newer rows first and a late cold write does not overwrite them', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const gate = deferred()
    state.openGates.set('a', gate)
    const route = armModern(ctx, state)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.dataOpens.length === 1 ? true : undefined), 'the cold open started')
    // 会话在冷读期间转为 live，并且 live 侧先写入了带新 seq 的 rows。
    const liveData = modernDataOf('a')
    const liveSession = {
      id: 'a',
      header: liveData.header,
      inheritedEventCount: liveData.inheritedEventCount,
      readonlyView: () => ({
        ...liveData,
        getStates: () => ({
          asOfSeq: 9,
          states: {
            redlineActivity: { days: { '2026-12-17': { tokens: 99, requests: 9 } } },
            redlineTimeline: { lastUser: 'live-newer-row' },
          },
          meta: {
            redlineActivity: { seq: 9, stateVersion: 3, registered: true, error: false },
            redlineTimeline: { seq: 9, stateVersion: 25, registered: true, error: false },
          },
        }),
      }),
    }
    state.live.set('a', liveSession)
    const cache = ctx.get('sessionProjectionCache') as { write(session: unknown): Promise<void> }
    await cache.write(liveSession)
    assert.equal(state.writes.length, 1, 'the live session wrote its newer rows first')
    assert.equal(state.writes[0].rows.redlineActivity.seq, 9)
    gate.resolve()
    await new Promise(resolve => setTimeout(resolve, 160))
    dispose()
    assert.equal(state.writes.length, 1, 'the late cold read must not write an older snapshot')
    assert.equal(state.writes[0].rows.redlineActivity.seq, 9, 'live newer rows remain the stored checkpoint')
    assert.equal(state.writes[0].rows.redlineActivity.val && (state.writes[0].rows.redlineActivity.val as { days: Record<string, { tokens: number }> }).days['2026-12-17'].tokens, 99)
  })


  test('0.3.0 cache face: a session whose decoded cache serves both rows skips the cold read', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    state.served.set('a', { redlineActivity: { days: {} }, redlineTimeline: { lastUser: 'x' } })
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.probes.length > 0 ? true : undefined), 'the cache probe ran')
    await new Promise(resolve => setTimeout(resolve, 40))
    dispose()
    assert.deepEqual(state.dataOpens, [])
    assert.deepEqual(state.writes, [])
    assert.deepEqual(lines.filter(line => line.level === 'info' || line.level === 'warn'), [])
  })

  test('0.3.0 cache face: a stale row missing redlineTimeline triggers a refold', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    state.served.set('a', { redlineActivity: { days: {} } })
    const route = armModern(ctx, state)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the stale session refolded')
    dispose()
    assert.deepEqual(state.dataOpens.map(open => open.id), ['a'])
    assert.deepEqual(state.writes.map(write => write.id), ['a'])
  })

  test('0.3.0 cache face: an async write is awaited before the session counts as backfilled', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    // Longer than the pass's 100 ms inter-session yield: if the write were not
    // awaited, the loop would emit its info line while the write is still pending.
    state.writeDelayMs = 180
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.dataOpens.length === 1 ? true : undefined), 'the cold open ran')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(state.writes.length, 0, 'the write is still pending')
    assert.deepEqual(lines.filter(line => line.level === 'info'), [], 'the session does not count before the async write resolves')
    await until(() => (state.writes.length === 1 ? true : undefined), 'the async write resolved')
    await new Promise(resolve => setTimeout(resolve, 150))
    dispose()
    const infos = lines.filter(line => line.level === 'info')
    assert.ok(infos.some(line => /backfilled for 1 session\(s\)/.test(line.text)))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
  })

  test('0.3.0 cache face: dispose during an in-flight open silences the abort (no warn, no write)', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const gate = deferred()
    state.openGates.set('a', gate)
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.dataOpens.length === 1 ? true : undefined), 'the cold open started')
    dispose()
    const abortError = new Error('The operation was aborted')
    abortError.name = 'AbortError'
    gate.reject(abortError)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(state.writes, [], 'no checkpoint write after unload')
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'an unload abort never warns as a session failure')
  })

  test('0.3.0 cache face: an open that resolves after dispose never reaches cache.write', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const gate = deferred()
    state.openGates.set('a', gate)
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.dataOpens.length === 1 ? true : undefined), 'the cold open started')
    dispose()
    gate.resolve()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(state.writes, [], 'the aborted refill must not checkpoint after its open resolves')
    assert.deepEqual(lines.filter(line => line.level === 'warn' || line.level === 'info'), [])
  })

  test('0.3.0 cache face: dispose during an in-flight write suppresses the success info and abort warn', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    state.writeDelayMs = 40
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writeStarts.length === 1 ? true : undefined), 'the checkpoint write started')
    dispose()
    // 等过写延迟 40ms 与循环的 100ms 节流：旧实现会在 abort 后仍打印成功 info。
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'an unload abort never warns')
    assert.deepEqual(lines.filter(line => line.level === 'info'), [], 'the aborted pass does not report a backfilled session')
  })

  test('0.3.0 cache face: dispose during the final pacing yield suppresses the summary info', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 120 })
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the session write finished')
    // 最后一个会话已写完并计数，run 正处在 120ms 的节流睡眠中；此时卸载。
    await new Promise(resolve => setTimeout(resolve, 10))
    dispose()
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.deepEqual(state.writes.map(write => write.id), ['a'])
    assert.deepEqual(lines.filter(line => line.level === 'info'), [], 'dispose during the final sleep suppresses both summary info lines')
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
  })


  test('0.3.0 cache face: a rejected write warns for that session and the pass continues', async () => {
    const ctx = new Context()
    const state = modernState([
      { header: { id: 'bad', cwd: '/repo/bad' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    state.failWrites.set('bad', new Error('checkpoint write failed'))
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 && state.writes[0].id === 'good' ? true : undefined), 'the good session wrote')
    await new Promise(resolve => setTimeout(resolve, 250))
    dispose()
    assert.deepEqual(state.dataOpens.map(open => open.id), ['bad', 'good'])
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /"bad"/)
    assert.match(warns[0].text, /checkpoint write failed/)
  })

  test('0.3.0 cache face: migration-refused open drops to debug, ends in one summary info, and continues', async () => {
    const ctx = new Context()
    const state = modernState([
      { header: { id: 'legacy', cwd: '/repo/legacy' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    state.failOpens.set('legacy', unsupportedFormatError('SessionFormatUnsupportedError'))
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the good session wrote')
    await new Promise(resolve => setTimeout(resolve, 350))
    dispose()
    assert.deepEqual(state.writes.map(write => write.id), ['good'])
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'a migration refusal never warns')
    const infos = lines.filter(line => line.level === 'info')
    assert.equal(infos.length, 2, 'the folded count and ONE skip summary for the whole pass')
    assert.match(infos[0].text, /backfilled for 1 session\(s\)/)
    assert.match(infos[1].text, /skipped 1 session\(s\)/)
    assert.equal(lines.filter(line => line.level === 'debug').length, 1)
  })

  test('0.3.0 cache face: an unexpected open failure warns for that session and continues', async () => {
    const ctx = new Context()
    const state = modernState([
      { header: { id: 'bad', cwd: '/repo/bad' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    state.failOpens.set('bad', new Error('open exploded'))
    const route = armModern(ctx, state)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the good session wrote')
    await new Promise(resolve => setTimeout(resolve, 250))
    dispose()
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /"bad"/)
    assert.match(warns[0].text, /open exploded/)
  })

  test('0.3.0 cache face: a throwing cache probe reads as not served and still refills', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    state.probeThrows.add('a')
    const route = armModern(ctx, state)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.writes.length === 1 ? true : undefined), 'the session refolded')
    dispose()
    assert.deepEqual(state.dataOpens.map(open => open.id), ['a'])
    assert.deepEqual(state.writes.map(write => write.id), ['a'])
  })

  test('an unsupported projection cache shape warns once with the reason instead of returning silently', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state, { cache: { checkpointRowsForHeader: () => undefined } })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.equal(state.listCalls, 0, 'the pass never launched')
    assert.deepEqual(state.dataOpens, [])
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1, 'exactly one warning')
    assert.match(warns[0].text, /backfill unavailable/)
    assert.match(warns[0].text, /sessionProjectionCache/)
  })

  test('the 0.3.0 cache face without sessionData warns once and names the missing face', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state, { omit: 'sessionData' })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.equal(state.listCalls, 0)
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /sessionData\.open/)
  })

  test('an adapter resolution failure stays silent until the dashboard requests the pass', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state, { cache: { checkpointRowsForHeader: () => undefined } })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    try {
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'plugin load alone must not warn before the dashboard opens')
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the resolution failure is reported once the dashboard requests the pass',
      )
      assert.match(warn.text, /projection backfill unavailable/)
      assert.match(warn.text, /sessionProjectionCache/)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 're-requesting does not repeat the same resolution failure')
    } finally {
      dispose()
    }
  })

  test('the 0.3.0 cache face without sessionProjections warns once and names the missing face', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state, { omit: 'sessionProjections' })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.equal(state.listCalls, 0)
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /getProjectionsFromCache/)
  })

  test('a missing listSessions warns once and names the missing face', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route = armModern(ctx, state, { omit: 'listSessions' })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /listSessions/)
  })

  test('a missing projection cache service warns once after the route is requested', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        state.listCalls++
        return state.listed
      },
    })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 30))
    dispose()
    assert.equal(state.listCalls, 0, 'the pass never launched without its cache')
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1, 'exactly one warning')
    assert.match(warns[0].text, /projection backfill unavailable/)
    assert.match(warns[0].text, /sessionProjectionCache/)
  })

  test('every required service is named by the missing-service warn when genuinely absent', async () => {
    const required = ['sessionQuery', 'sessionProjectionCache', 'sessionPersistence', 'sessions'] as const
    for (const missingName of required) {
      const ctx = new Context()
      const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
      const route: RouteBox = {}
      ctx.provide('connection', connectionOf(route))
      let listCalls = 0
      if (missingName !== 'sessionQuery') {
        ctx.provide('sessionQuery', {
          listSessions: async () => {
            listCalls++
            return state.listed
          },
        })
      }
      if (missingName !== 'sessionProjectionCache') {
        ctx.provide('sessionProjectionCache', {
          checkpointRowsForHeader: () => undefined,
          write: async () => {},
        })
      }
      if (missingName !== 'sessionPersistence') ctx.provide('sessionPersistence', { open: async () => ({}) })
      if (missingName !== 'sessions') ctx.provide('sessions', { get: () => undefined })
      const lines = captureLogs(ctx)
      const dispose = watchActivityBackfill(ctx)
      try {
        await trigger(route)
        const warn = await until(
          () => lines.find(line => line.level === 'warn'),
          `the missing ${missingName} service warned`,
        )
        assert.match(warn.text, new RegExp(`required service\\(s\\) unavailable: .*${missingName}`))
        assert.equal(lines.filter(line => line.level === 'warn').length, 1)
        assert.equal(listCalls, 0, 'the pass never launched without its required service')
      } finally {
        dispose()
      }
    }
  })

  test('services that initialize asynchronously after the POST backfill with zero false unavailable warn', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    const lines = captureLogs(ctx)
    const gate = deferred()
    // 模拟真实 DSH 服务的异步初始化：插件 fiber 在服务提供后仍处于 LOADING，
    // 直到异步初始化完成才对外可用。
    const fiber = ctx.plugin(async (c) => {
      provideModernServices(c, state)
      await gate.promise
    })
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    // 服务 fiber 仍在 LOADING：setTimeout(0) 的缺失判定已经跑过，但不得误报。
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no false unavailable warn while services are still initializing')
    gate.resolve()
    await fiber
    await until(() => (state.writes.length === 1 ? true : undefined), 'the async-ready services ran the backfill')
    await new Promise(resolve => setTimeout(resolve, 150))
    dispose()
    assert.deepEqual(state.writes.map(write => write.id), ['a'])
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
    assert.ok(lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)))
  })

  test('a modern prerequisite provider that has provided but is still LOADING is awaited with zero false unavailable warn', async () => {
    for (const missingName of ['sessionData', 'sessionProjections'] as const) {
      const ctx = new Context()
      const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
      const route: RouteBox = {}
      ctx.provide('connection', connectionOf(route))
      provideModernServices(ctx, state, { omit: missingName })
      const gate = deferred()
      const provider = ctx.plugin({
        name: `async-${missingName}-provider`,
        apply: async (c) => {
          if (missingName === 'sessionData') c.provide('sessionData', modernSessionDataFace(state))
          else c.provide('sessionProjections', modernProjectionsFace(state))
          await gate.promise
        },
      })
      await until(
        () => (provider.state === 1 && ctx.get(missingName, false) !== undefined ? true : undefined),
        `the ${missingName} provider is LOADING after provide`,
      )
      const lines = captureLogs(ctx)
      const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
      try {
        await trigger(route)
        await new Promise(resolve => setTimeout(resolve, 60))
        assert.deepEqual(lines.filter(line => line.level === 'warn'), [], `zero false unavailable warn while ${missingName} is LOADING`)
        assert.equal(state.writes.length, 0, 'the pass cannot run before the prerequisite is ACTIVE')
        gate.resolve()
        await provider
        await until(
          () => (state.writes.length === 1 ? true : undefined),
          `the backfill ran once ${missingName} became ACTIVE`,
          1000,
        )
        await new Promise(resolve => setTimeout(resolve, 40))
        assert.deepEqual(state.writes.map(write => write.id), ['a'])
        assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
        assert.ok(lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)))
      } finally {
        gate.resolve()
        dispose()
        try { await provider } catch { /* disposed while loading is expected */ }
      }
    }
  })

  test('a truly missing service still warns once after an unrelated LOADING plugin settles', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        state.listCalls++
        return state.listed
      },
    })
    // 故意缺失 sessionProjectionCache；其余必需服务均已激活。
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const gate = deferred()
    const unrelated = ctx.plugin(async () => { await gate.promise })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin fiber is LOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    // 无关插件仍在 LOADING：缺失探测必须重排，而不是把告警永远吞掉。
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no warn while another plugin is still loading')
    gate.resolve()
    await unrelated
    await until(
      () => (lines.some(line => line.level === 'warn') ? true : undefined),
      'the missing service warned after the unrelated fiber settled',
    )
    await new Promise(resolve => setTimeout(resolve, 60))
    // 再次触发也不重复告警：真正缺失仍只 warn 一次。
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 60))
    dispose()
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1, 'a truly missing service warns exactly once')
    assert.match(warns[0].text, /projection backfill unavailable/)
    assert.match(warns[0].text, /sessionProjectionCache/)
    assert.equal(state.listCalls, 0, 'the pass never launched without its required service')
  })

  test('a real Cordis provider that FAILED after provide warns unavailable immediately while an unrelated plugin stays LOADING', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const unrelatedGate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-permanent-loader',
      apply: async () => { await unrelatedGate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin is LOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    const failing = ctx.plugin({
      name: 'failing-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
        throw new Error('cache provider failed after provide')
      },
    })
    await assert.rejects(Promise.resolve(failing), /cache provider failed after provide/)
    // 真实 Cordis 4.2.1：apply 抛错后先经 _unload 删除 store 并提供者记录，才落定 FAILED。
    assert.equal(ctx.get('sessionProjectionCache'), undefined, 'strict get is undefined after real FAILED settle')
    assert.equal(ctx.get('sessionProjectionCache', false), undefined, 'real _unload removed the provision before FAILED')
    try {
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the real FAILED provider warned unavailable promptly',
        300,
      )
      assert.match(warn.text, /projection backfill unavailable/)
      assert.match(warn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(warn.text, /FAILED/, 'the warning names the terminal provider state')
      await new Promise(resolve => setTimeout(resolve, 60))
      const warns = lines.filter(line => line.level === 'warn')
      assert.equal(warns.length, 1, 'exactly one warn despite the unrelated plugin still LOADING')
      assert.doesNotMatch(warns[0].text, /still waiting/, 'the terminal provider is reported as unavailable, not as waiting')
      assert.equal(state.listCalls, 0, 'the pass never launched without its required cache')
    } finally {
      dispose()
      unrelatedGate.resolve()
      try { await unrelated } catch { /* disposed while loading is expected */ }
      try { await failing.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('a really disposed provider warns unavailable immediately while an unrelated plugin stays LOADING', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const unrelatedGate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-dispose-loader',
      apply: async () => { await unrelatedGate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin is LOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    const provider = ctx.plugin({
      name: 'disposable-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    await provider
    await provider.dispose()
    assert.equal(ctx.get('sessionProjectionCache'), undefined, 'strict get is undefined after real dispose')
    assert.equal(ctx.get('sessionProjectionCache', false), undefined, 'real dispose removed the provision')
    try {
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the real DISPOSED provider warned unavailable promptly',
        300,
      )
      assert.match(warn.text, /projection backfill unavailable/)
      assert.match(warn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(warn.text, /DISPOSED/, 'the warning names the terminal disposed state')
      await new Promise(resolve => setTimeout(resolve, 60))
      const warns = lines.filter(line => line.level === 'warn')
      assert.equal(warns.length, 1, 'exactly one warn despite the unrelated plugin still LOADING')
      assert.doesNotMatch(warns[0].text, /still waiting/, 'the disposed provider is reported as unavailable, not as waiting')
      assert.equal(state.listCalls, 0, 'the pass never launched without its required cache')
    } finally {
      dispose()
      unrelatedGate.resolve()
      try { await unrelated } catch { /* disposed while loading is expected */ }
    }
  })

  test('a service whose providing fiber is UNLOADING is awaited as a transient state, never warned unavailable', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    let providerFiber: { state: number } | undefined
    const cacheFiber = ctx.plugin((c) => {
      providerFiber = c.fiber as unknown as { state: number }
      c.provide('sessionProjectionCache', {
        checkpointRowsForHeader: () => undefined,
        write: async () => {},
      })
    })
    await cacheFiber
    assert.ok(providerFiber !== undefined)
    // Cordis FiberState.UNLOADING=5：_unload 结束且 epoch 仍有效时会 _reload 回到 1→2，
    // 不是终态；提供者仍在卸载时既不能断言不可用，也不应提前报缺失。
    providerFiber.state = 5
    assert.equal(ctx.get('sessionProjectionCache'), undefined)
    assert.notEqual(ctx.get('sessionProjectionCache', false), undefined)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'UNLOADING is transient, not unavailable')
    } finally {
      dispose()
    }
  })

  test('a service whose provider fiber hot-reloads through 5→1→2 is awaited and backfills after ACTIVATION', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const unloadGate = deferred()
    const provider = ctx.plugin({
      name: 'hot-reload-cache',
      apply(c) {
        // 卸载清理异步等待门闩：把提供者 fiber 真实停在 UNLOADING(5) 过渡态。
        c.effect(() => async () => { await unloadGate.promise })
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    await provider
    const transitions: number[] = []
    ctx.on('internal/status', (fiber) => {
      // Cordis 事件回调拿到的是 traceable 包装，按 uid 识别同一个 fiber。
      if (fiber.uid === provider.uid) transitions.push(fiber.state)
    })
    const restarting = provider.restart()
    await until(() => (provider.state === 5 ? true : undefined), 'the provider fiber is really UNLOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 40, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.deepEqual(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)),
        [],
        'UNLOADING during hot reload must not be reported unavailable',
      )
      unloadGate.resolve()
      await restarting
      await until(() => (state.writes.length === 1 ? true : undefined), 'the reloaded provider backfilled')
      await new Promise(resolve => setTimeout(resolve, 150))
      assert.deepEqual(transitions, [5, 1, 2], 'the real Cordis hot-reload transition is UNLOADING→LOADING→ACTIVE')
      assert.deepEqual(state.writes.map(write => write.id), ['a'])
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
      assert.ok(lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)))
    } finally {
      unloadGate.resolve()
      dispose()
      try { await restarting } catch { /* disposed while restarting is expected */ }
    }
  })

  test('a mid-pass provider hot-reload resumes the unfinished pass once and never rewrites a completed session', async () => {
    const ctx = new Context()
    const state = modernState([
      { header: { id: 'a', cwd: '/repo/a' } },
      { header: { id: 'b', cwd: '/repo/b' } },
      { header: { id: 'c', cwd: '/repo/c' } },
    ])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const openGate = deferred()
    state.openGates.set('b', openGate)
    const unloadGate = deferred()
    const provider = ctx.plugin({
      name: 'reloadable-modern-cache',
      apply(c) {
        c.effect(() => async () => { await unloadGate.promise })
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    await provider
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 5, recheckMs: 5, waitNoticeMs: 500 })
    try {
      await trigger(route)
      await until(
        () => (state.writes.some(write => write.id === 'a') && state.dataOpens.some(open => open.id === 'b') ? true : undefined),
        'the pass wrote a and is gated mid-refill on b',
      )
      const restarting = provider.restart()
      await until(() => (provider.state === 5 ? true : undefined), 'the cache provider entered real UNLOADING')
      // 提供者热重载卸载期间 Cordis 卸载 runner 并 abort 在途回填；恢复后必须续跑未完成会话。
      unloadGate.resolve()
      await restarting
      openGate.resolve()
      await until(() => (state.writes.length === 3 ? true : undefined), 'all sessions were backfilled after the reload')
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for/.test(line.text)) ? true : undefined),
        'the resumed pass emitted its summary',
      )
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.deepEqual(state.writes.map(write => write.id), ['a', 'b', 'c'], 'no duplicate write for the already written session')
      const infos = lines.filter(line => line.level === 'info')
      assert.equal(infos.length, 1, 'the whole backfill reports one summary')
      assert.match(infos[0].text, /backfilled for 2 session\(s\)/, 'the already written session is not counted again')
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
      const listCallsBefore = state.listCalls
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(state.listCalls, listCallsBefore, 'a completed pass stays one-pass after later activation')
    } finally {
      openGate.resolve()
      unloadGate.resolve()
      dispose()
      try { await provider.dispose() } catch { /* already disposed */ }
    }
  })

  test('a provider hot-reload during an in-flight checkpoint write does not duplicate that write', async () => {
    const ctx = new Context()
    const state = modernState([
      { header: { id: 'a', cwd: '/repo/a' } },
      { header: { id: 'b', cwd: '/repo/b' } },
      { header: { id: 'c', cwd: '/repo/c' } },
    ])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const writeGate = deferred()
    state.writeGates.set('b', writeGate)
    const provider = ctx.plugin({
      name: 'reloadable-write-cache',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    await provider
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 5, recheckMs: 5, waitNoticeMs: 500 })
    try {
      await trigger(route)
      await until(
        () => (state.writes.some(write => write.id === 'a') && state.writeStarts.some(id => id === 'b') ? true : undefined),
        'the pass completed a and is gated during the checkpoint write of b',
      )
      await provider.restart()
      writeGate.resolve()
      await until(() => (state.writes.length === 3 ? true : undefined), 'all sessions were backfilled after the reload')
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for/.test(line.text)) ? true : undefined),
        'the resumed pass emitted its summary',
      )
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.deepEqual(state.writes.map(write => write.id), ['a', 'b', 'c'], 'the in-flight write is not duplicated after the reload')
      const infos = lines.filter(line => line.level === 'info')
      assert.equal(infos.length, 1, 'the whole backfill reports one summary')
      assert.match(infos[0].text, /backfilled for 1 session\(s\)/, 'only the session written by the resumed pass is counted')
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
    } finally {
      writeGate.resolve()
      dispose()
      try { await provider.dispose() } catch { /* already disposed */ }
    }
  })

  test('a normal pass stays one-pass when the provider reactivates the runner later', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    let listed = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', {
      listSessions: async () => {
        listed++
        return state.listed
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    const provider = ctx.plugin({
      name: 'restartable-legacy-cache',
      apply(c) {
        c.provide('sessionProjectionCache', {
          cachedSnapshot: () => undefined,
          coldSnapshot: (header: { id: string }) => {
            state.coldSnapshots.push(header.id)
            return {}
          },
        })
      },
    })
    await provider
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 5, recheckMs: 5, waitNoticeMs: 500 })
    try {
      await trigger(route)
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)) ? true : undefined),
        'the normal pass completed and summarized',
      )
      assert.equal(listed, 1)
      assert.deepEqual(state.coldSnapshots, ['a'])
      await provider.restart()
      await new Promise(resolve => setTimeout(resolve, 30))
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(listed, 1, 'a completed pass is not relaunched by later runner activation')
      assert.deepEqual(state.coldSnapshots, ['a'], 'no duplicate cold snapshot after reactivation')
      assert.equal(lines.filter(line => line.level === 'info').length, 1, 'no second summary')
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
    } finally {
      dispose()
      try { await provider.dispose() } catch { /* already disposed */ }
    }
  })

  test('this plugin\'s own permanently PENDING optional injection does not hide a missing required service', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    // 故意缺失 sessionProjectionCache，其余必需服务均已激活。
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    let ownOptional: { state: number } | undefined
    let disposeWatch: (() => void) | undefined
    const carrier = ctx.plugin((c) => {
      // 本插件自己的可选注入子 fiber：缺少 skills 服务，永久 PENDING。
      ownOptional = c.inject(['skills'], () => {}) as unknown as { state: number }
      disposeWatch = watchActivityBackfill(c, { waitNoticeMs: 60, recheckMs: 5, yieldMs: 5 })
    })
    await carrier
    assert.ok(ownOptional !== undefined)
    assert.equal(ownOptional.state, 0, 'the optional injection is permanently PENDING')
    const lines = captureLogs(ctx)
    try {
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the missing required service still reports its real unavailable cause',
        600,
      )
      assert.match(warn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.doesNotMatch(warn.text, /still waiting/, 'must not stop at the bounded waiting notice')
      assert.equal(state.listCalls, 0, 'the pass never launched without its required service')
      await new Promise(resolve => setTimeout(resolve, 80))
      const warns = lines.filter(line => line.level === 'warn')
      assert.equal(warns.length, 1, 'the real unavailable cause is reported exactly once')
      assert.match(warns[0].text, /required service\(s\) unavailable:.*sessionProjectionCache/)
    } finally {
      disposeWatch?.()
      await carrier.dispose()
    }
  })

  test('disposing the hosting Cordis fiber cleanup stops rechecks and ghost waiting warnings', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    // 缺失必需服务 + 无关插件长期 LOADING：进入定时重查路径。
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const unrelatedGate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-loader',
      apply: async () => { await unrelatedGate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin is LOADING')
    const carrier = ctx.plugin((c) => {
      // 生产调用同样丢弃返回值：清理必须由 ctx.effect 随承载 fiber 卸载执行。
      watchActivityBackfill(c, { waitNoticeMs: 80, recheckMs: 7, yieldMs: 5 })
    })
    await carrier
    const lines = captureLogs(ctx)
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      await trigger(route)
      await until(
        () => (timerSpy.mock.calls.some(call => call[1] === 7) ? true : undefined),
        'the missing-service recheck timer was armed',
      )
      await carrier.dispose()
      const rechecksAtDispose = timerSpy.mock.calls.filter(call => call[1] === 7).length
      await new Promise(resolve => setTimeout(resolve, 150))
      assert.equal(
        timerSpy.mock.calls.filter(call => call[1] === 7).length,
        rechecksAtDispose,
        'no new recheck timer is scheduled after the hosting fiber unloads',
      )
      assert.deepEqual(
        lines.filter(line => line.level === 'warn'),
        [],
        'no ghost still-waiting warning is emitted after unload',
      )
    } finally {
      timerSpy.mockRestore()
      unrelatedGate.resolve()
      try { await carrier.dispose() } catch { /* already disposed */ }
      try { await unrelated } catch { /* disposed while loading is expected */ }
    }
  })

  test('a service whose providing fiber is PENDING is awaited instead of warned as missing', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    let providerFiber: { state: number } | undefined
    const cacheFiber = ctx.plugin((c) => {
      providerFiber = c.fiber as unknown as { state: number }
      c.provide('sessionProjectionCache', {
        checkpointRowsForHeader: () => undefined,
        write: async () => {},
      })
    })
    await cacheFiber
    // Cordis FiberState.PENDING=0：仍可能转为 ACTIVE，不能按缺失告警。
    assert.ok(providerFiber !== undefined)
    providerFiber.state = 0
    assert.equal(ctx.get('sessionProjectionCache'), undefined)
    assert.notEqual(ctx.get('sessionProjectionCache', false), undefined)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'a PENDING provider is not reported as missing')
    dispose()
  })

  test('a PENDING provider plugin waiting on its dependency is awaited — zero false warn, backfill succeeds when the dependency lands', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    // 真实 DSH 形态：cache 提供者插件带 inject，依赖未提供前 fiber 处于 PENDING(0)，
    // 服务尚未 provide，ctx.get(name, false) 也是 undefined。
    const provider = ctx.plugin({
      name: 'pending-cache-provider',
      inject: ['dep'],
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    assert.equal(provider.state, 0, 'the provider plugin starts PENDING on its missing dependency')
    assert.equal(ctx.get('sessionProjectionCache'), undefined)
    assert.equal(ctx.get('sessionProjectionCache', false), undefined)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'zero false warn before the dependency arrives')
      ctx.provide('dep', {})
      await until(() => (state.writes.length === 1 ? true : undefined), 'the wait resumes when the PENDING provider activates')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.deepEqual(state.writes.map(write => write.id), ['a'])
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no false unavailable warn after readiness')
      assert.ok(lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)))
    } finally {
      dispose()
    }
  })

  test('a slow but eventually ready provider past the wait notice is never reported unavailable and backfills when ready', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const gate = deferred()
    const slow = ctx.plugin({
      name: 'slow-but-ready-cache',
      apply: async (c) => {
        c.provide('sessionProjectionCache', modernCacheFace(state))
        await gate.promise
      },
    })
    await until(() => (slow.state === 1 ? true : undefined), 'the slow cache provider is LOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 40, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      // 等过注入的等待提示期限：合法慢初始化（真实 storageDomain.open 可 >1s）
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(state.writes.length, 0, 'the pass cannot run before the provider finishes initializing')
      const notices = lines.filter(line => line.level === 'warn')
      assert.ok(notices.length <= 1, 'at most one bounded waiting notice')
      for (const notice of notices) {
        assert.match(notice.text, /still waiting/)
        assert.doesNotMatch(notice.text, /unavailable/, 'a slow provider is still waiting, never declared unavailable')
      }
      gate.resolve()
      await slow
      await until(() => (state.writes.length === 1 ? true : undefined), 'the slow provider became ready and the backfill ran')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.deepEqual(state.writes.map(write => write.id), ['a'])
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
      assert.ok(lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)))
    } finally {
      gate.resolve()
      dispose()
      try { await slow } catch { /* disposed while loading is expected */ }
    }
  })

  test('a missing required service with an unrelated long-LOADING plugin yields a bounded waiting notice and a later real unavailable warn', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const gate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-long-loader',
      apply: async () => { await gate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin fiber is LOADING')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 50, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      const waitNotice = await until(
        () => lines.find(line => line.level === 'warn'),
        'the bounded waiting notice after the wait grace',
        1000,
      )
      assert.match(waitNotice.text, /still waiting/)
      assert.doesNotMatch(waitNotice.text, /unavailable/, 'the timeout never asserts unavailable')
      // 文案区分：缺失的必需服务与仍在加载的插件分列，不把无关插件说成不可用原因。
      assert.match(waitNotice.text, /required service\(s\) not yet available:.*sessionProjectionCache/)
      assert.match(waitNotice.text, /unrelated-long-loader/)
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'the bounded notice is emitted exactly once and the timer stops')
      // 无关插件随后落定：真正缺失的终态必须仍能补报真实原因，不被等待提示锁死。
      gate.resolve()
      await unrelated
      const unavailable = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the real unavailable reason is still reported after the unrelated plugin settles',
        1000,
      )
      assert.match(unavailable.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.equal(state.listCalls, 0, 'the pass never launched without its required service')
    } finally {
      gate.resolve()
      dispose()
      try { await unrelated } catch { /* disposed while loading is expected */ }
    }
  })

  test('a permanently PENDING provider warns once after the wait cap, names it, and stops rechecking', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    let providerFiber: { state: number } | undefined
    const cacheFiber = ctx.plugin((c) => {
      providerFiber = c.fiber as unknown as { state: number }
      c.provide('sessionProjectionCache', {
        checkpointRowsForHeader: () => undefined,
        write: async () => {},
      })
    })
    await cacheFiber
    assert.ok(providerFiber !== undefined)
    providerFiber.state = 0
    const lines = captureLogs(ctx)
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    // 注入较短但明显大于重查间隔的等待提示期限，避免测试真睡 1 秒。
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 80 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'a PENDING provider is not reported before the cap')
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the permanently PENDING provider eventually warns after the wait cap',
        1000,
      )
      assert.match(warn.text, /sessionProjectionCache/)
      assert.match(warn.text, /still waiting on/)
      assert.doesNotMatch(warn.text, /unavailable/, 'a wait-timeout notice never claims unavailable')
      const rechecksAtWarn = timerSpy.mock.calls.filter(call => call[1] === 20).length
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(
        timerSpy.mock.calls.filter(call => call[1] === 20).length,
        rechecksAtWarn,
        'no more 20ms rechecks are scheduled after the final warn',
      )
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'the timeout warns exactly once')
    } finally {
      dispose()
      timerSpy.mockRestore()
    }
  })

  test('a permanently LOADING provider warns once after the wait cap and names both provider and plugin', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const gate = deferred()
    const slowCache = ctx.plugin({
      name: 'slow-cache',
      apply: async (c) => {
        c.provide('sessionProjectionCache', {
          checkpointRowsForHeader: () => undefined,
          write: async () => {},
        })
        await gate.promise
      },
    })
    await until(() => (slowCache.state === 1 ? true : undefined), 'the slow-cache plugin fiber is LOADING')
    const lines = captureLogs(ctx)
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 80 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'a LOADING provider is not reported before the cap')
      const warn = await until(
        () => lines.find(line => line.level === 'warn'),
        'the permanently LOADING provider eventually warns after the wait cap',
        1000,
      )
      assert.match(warn.text, /sessionProjectionCache/)
      assert.match(warn.text, /slow-cache/)
      assert.match(warn.text, /still waiting on/)
      assert.doesNotMatch(warn.text, /unavailable/, 'a wait-timeout notice never claims unavailable')
      const rechecksAtWarn = timerSpy.mock.calls.filter(call => call[1] === 20).length
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(
        timerSpy.mock.calls.filter(call => call[1] === 20).length,
        rechecksAtWarn,
        'no more 20ms rechecks are scheduled after the final warn',
      )
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'the timeout warns exactly once')
    } finally {
      dispose()
      timerSpy.mockRestore()
      gate.resolve()
      try { await slowCache } catch { /* disposed while loading is expected */ }
    }
  })


  test('a disposed provider replaced by a PENDING provider is awaited with zero unavailable warning, then backfills', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    // 让第一次回填停在 open 上，提供者替换发生在 pass 未完成时。
    const openGate = deferred()
    state.openGates.set('a', openGate)
    const oldProvider = ctx.plugin({
      name: 'old-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    await oldProvider
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    // 新提供者缺依赖：尚处 PENDING，没有 store provision。
    const newProvider = ctx.plugin({
      name: 'new-pending-cache-provider',
      inject: ['dep'],
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
      },
    })
    assert.equal(newProvider.state, 0, 'the replacement provider starts PENDING on its missing dependency')
    try {
      await trigger(route)
      await until(
        () => (state.dataOpens.some(open => open.id === 'a') ? true : undefined),
        'the first pass is in flight on the old provider',
      )
      // 旧提供者真的 DISPOSED：store provision 被清空，记忆表里是已终态的旧 fiber。
      await oldProvider.dispose()
      assert.equal(ctx.get('sessionProjectionCache'), undefined)
      // 新提供者仍 PENDING：等待期内不得输出虚假 unavailable。
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.deepEqual(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)),
        [],
        'a PENDING replacement provider must not be reported unavailable',
      )
      // 依赖落地：新提供者 ACTIVE，回填成功，全程零告警。
      ctx.provide('dep', {})
      await newProvider
      openGate.resolve()
      await until(
        () => (state.writes.length === 1 ? true : undefined),
        'the replacement provider backfilled the session',
        1000,
      )
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)) ? true : undefined),
        'the resumed pass emitted its summary',
      )
      assert.deepEqual(state.writes.map(write => write.id), ['a'])
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no warning across the provider replacement')
    } finally {
      openGate.resolve()
      dispose()
      try { await oldProvider.dispose() } catch { /* already disposed */ }
      try { await newProvider.dispose() } catch { /* disposed while pending */ }
    }
  })

  test('an ACTIVE provider that withdraws its service surfaces a waiting or unavailable warning, never silence', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const openGate = deferred()
    state.openGates.set('a', openGate)
    let withdraw: (() => unknown) | undefined
    const lines = captureLogs(ctx)
    // 先安装 watcher，再让提供者 ACTIVE：拓扑事件会把 ACTIVE 提供者 fiber 记入记忆表。
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    const provider = ctx.plugin({
      name: 'withdrawing-cache-provider',
      apply(c) {
        withdraw = c.provide('sessionProjectionCache', modernCacheFace(state)) as unknown as () => unknown
      },
    })
    await provider
    try {
      await trigger(route)
      await until(
        () => (state.dataOpens.some(open => open.id === 'a') ? true : undefined),
        'the first pass is in flight',
      )
      assert.equal(provider.state, 2, 'the provider fiber is ACTIVE')
      await withdraw?.()
      assert.equal(provider.state, 2, 'withdrawing the provision leaves the provider fiber ACTIVE')
      assert.equal(ctx.get('sessionProjectionCache'), undefined, 'strict get is undefined after withdrawal')
      const warn = await until(
        () => lines.find(line => line.level === 'warn' && /(?:unavailable|still waiting)/.test(line.text)),
        'a withdrawn service must surface a waiting or unavailable warning, not silence',
        400,
      )
      assert.match(warn.text, /sessionProjectionCache/)
    } finally {
      openGate.resolve()
      dispose()
      try { await provider.dispose() } catch { /* already disposed */ }
    }
  })

  test('a provider that failed or was disposed before the watcher is installed reports unavailable while an unrelated plugin stays LOADING', async () => {
    for (const mode of ['failed', 'disposed'] as const) {
      const ctx = new Context()
      const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
      const route: RouteBox = {}
      ctx.provide('connection', connectionOf(route))
      provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
      const unrelatedGate = deferred()
      const unrelated = ctx.plugin({
        name: `unrelated-loader-${mode}`,
        apply: async () => { await unrelatedGate.promise },
      })
      await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin is LOADING')
      const provider = ctx.plugin({
        name: `prewatch-${mode}-cache-provider`,
        apply(c) {
          c.provide('sessionProjectionCache', modernCacheFace(state))
          if (mode === 'failed') throw new Error('pre-watch cache provider failed')
        },
      })
      if (mode === 'failed') {
        await assert.rejects(Promise.resolve(provider), /pre-watch cache provider failed/)
      } else {
        await provider
        await provider.dispose()
      }
      assert.equal(ctx.get('sessionProjectionCache'), undefined, `strict get is undefined after ${mode}`)
      assert.equal(ctx.get('sessionProjectionCache', false), undefined, `loose get is undefined after ${mode}`)
      const lines = captureLogs(ctx)
      // 宽限设得很长：旧依赖关系下旧实现只会在 500ms 后输出 still waiting；
      // 这里的及时断言要求终态组合证据立刻给出真实的 unavailable 原因。
      const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
      try {
        await trigger(route)
        const warn = await until(
          () => lines.find(line => line.level === 'warn'),
          `the pre-watch ${mode} provider warns unavailable promptly`,
          300,
        )
        assert.match(warn.text, /projection backfill unavailable/)
        assert.match(warn.text, /sessionProjectionCache/)
        assert.doesNotMatch(warn.text, /still waiting/, 'a terminal provider is unavailable, not still waiting')
        if (mode === 'failed') {
          assert.match(
            warn.text,
            /sessionProjectionCache provider fiber FAILED \(prewatch-failed-cache-provider\)/,
            'the registry FAILED fiber is mapped to the missing service cause (not only the generic failed-plugin list)',
          )
        } else {
          // Cordis 4.2.1/4.2.0-alpha.3 在 dispose 入口先把 uid 清空并从 runtime.fibers 移除，
          // 再落定 DISPOSED：watcher 安装前已 dispose 的提供者不会出现在 registry 终态快照里。
          // 这里只保留进程级 reflect.props 历史辅助，因此文案只有泛化 unavailable，不点提供者名/DISPOSED。
          assert.match(
            warn.text,
            /projection backfill unavailable \(required service\(s\) unavailable: sessionProjectionCache\)$/,
            'cold-start disposed reports only the available generic missing-service cause',
          )
          assert.doesNotMatch(warn.text, /provider fiber/, 'no unreachable registry terminal DISPOSED provider is claimed')
          assert.doesNotMatch(warn.text, /DISPOSED/, 'cold-start disposed has no registry DISPOSED evidence to cite')
          assert.doesNotMatch(warn.text, /prewatch-disposed-cache-provider/, 'the removed provider name is not recoverable from the cold registry')
          assert.doesNotMatch(warn.text, /withdrawn/i, 'a process-level historical declaration is not a withdrawn provider fiber')
        }
        await new Promise(resolve => setTimeout(resolve, 60))
        assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'exactly one warning with the real cause')
        assert.equal(state.listCalls, 0, 'the pass never launched without its required cache')
      } finally {
        dispose()
        unrelatedGate.resolve()
        try { await unrelated } catch { /* disposed while loading is expected */ }
        try { await provider.dispose() } catch { /* failed/disposed fiber cleanup */ }
      }
    }
  })

  test('a PENDING consumer whose source mentions a missing service is not treated as its potential provider', async () => {
    // 复现 DSH 0.3.0-rc.3：SessionQuery(inject [sessions, sessionProjections]) 与
    // SessionProjectionCache(inject [storageDomain, sessionData, sessions]) 的类源码
    // 含有 sessions/sessionData 字面量，但它们是缺依赖的 PENDING 消费者，不是提供者。
    class SessionQueryConsumerLike extends Service {
      static inject = ['sessions', 'sessionProjections']
      constructor(ctx: Context) {
        super(ctx, 'sessionQueryConsumerLike')
      }
    }
    class SessionProjectionCacheConsumerLike extends Service {
      static inject = ['storageDomain', 'sessionData', 'sessions']
      constructor(ctx: Context) {
        super(ctx, 'sessionProjectionCacheConsumerLike')
      }
    }
    // 确认测试夹具确实带有旧子串启发式会命中的字面量（防止转译后断言变空）。
    assert.match(Function.prototype.toString.call(SessionQueryConsumerLike), /sessions/)
    assert.match(Function.prototype.toString.call(SessionProjectionCacheConsumerLike), /sessionData/)

    for (const missing of ['sessions', 'sessionData'] as const) {
      for (const mode of ['failed', 'disposed'] as const) {
        const ctx = new Context()
        const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
        const route: RouteBox = {}
        ctx.provide('connection', connectionOf(route))
        ctx.provide('sessionQuery', { listSessions: async () => state.listed })
        ctx.provide('sessionProjectionCache', modernCacheFace(state))
        ctx.provide('sessionPersistence', { open: async () => ({}) })
        if (missing !== 'sessions') ctx.provide('sessions', modernSessionsFace(state))
        if (missing !== 'sessionData') ctx.provide('sessionData', modernSessionDataFace(state))
        ctx.provide('sessionProjections', modernProjectionsFace(state))
        const queryConsumer = ctx.plugin(SessionQueryConsumerLike as unknown as (ctx: Context) => void)
        const cacheConsumer = ctx.plugin(SessionProjectionCacheConsumerLike as unknown as (ctx: Context) => void)
        assert.equal(missing === 'sessions' ? queryConsumer.state === 0 : queryConsumer.state !== 0, true, 'the query consumer is PENDING only when sessions is missing')
        assert.equal(cacheConsumer.state, 0, 'the projection cache consumer is PENDING on its missing dependency')
        const lines = captureLogs(ctx)
        const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
        const providerName = `${missing}-store-provider-${mode}`
        let provider: ReturnType<typeof ctx.plugin> | undefined
        try {
          const face = missing === 'sessions' ? modernSessionsFace(state) : modernSessionDataFace(state)
          provider = ctx.plugin({
            name: providerName,
            apply(c) {
              c.provide(missing, face)
              if (mode === 'failed') throw new Error(`${missing} provider failed`)
            },
          })
          if (mode === 'failed') {
            await assert.rejects(Promise.resolve(provider), new RegExp(`${missing} provider failed`))
          } else {
            await provider
            await provider.dispose()
          }
          assert.equal(ctx.get(missing), undefined, `strict get is undefined after ${missing} provider ${mode}`)
          await trigger(route)
          const warn = await until(
            () => lines.find(line => line.level === 'warn'),
            `the missing ${missing} reports unavailable promptly (${mode}) while its consumers stay PENDING`,
            300,
          )
          assert.match(warn.text, /projection backfill unavailable/)
          assert.match(warn.text, new RegExp(`required service\\(s\\) unavailable:.*${missing}`))
          assert.match(warn.text, new RegExp(`${missing} provider fiber (?:FAILED|DISPOSED) \\(${providerName}\\)`), 'the real failed/disposed provider is the reported cause')
          assert.match(warn.text, /FAILED|DISPOSED/)
          assert.doesNotMatch(warn.text, /still waiting/, 'PENDING consumers must not hold the terminal provider in the waiting grace')
          assert.doesNotMatch(warn.text, /provider\(s\) for/, 'PENDING consumers must not be labeled provider(s)')
          assert.doesNotMatch(warn.text, /sessionQueryConsumerLike|sessionProjectionCacheConsumerLike/, 'consumers are not reported as providers')
          await new Promise(resolve => setTimeout(resolve, 40))
          assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'the real unavailable cause is reported once')
        } finally {
          dispose()
          try { await provider?.dispose() } catch { /* failed/disposed fiber cleanup */ }
          try { await queryConsumer.dispose() } catch { /* pending disposal */ }
          try { await cacheConsumer.dispose() } catch { /* pending disposal */ }
        }
      }
    }
  })

  test('a bound or non-literal replacement provider is awaited, never immediately unavailable, and backfills when ready', async () => {
    const CACHE_SERVICE = 'sessionProjectionCache'
    const variants = [
      {
        name: 'bound-metadata',
        oldMode: 'failed' as const,
        makeApply: (_state: ModernState) => {
          const provideCache = (c: Context): void => {
            c.provide(CACHE_SERVICE, modernCacheFace(_state))
          }
          const bound = Object.assign(provideCache.bind(null), { provide: CACHE_SERVICE })
          assert.doesNotMatch(Function.prototype.toString.call(bound), /sessionProjectionCache/, 'bound callback source hides the service name')
          assert.equal((bound as unknown as { provide?: string }).provide, CACHE_SERVICE)
          return bound as unknown as (ctx: Context) => void
        },
      },
      {
        name: 'constant-dynamic',
        oldMode: 'disposed' as const,
        makeApply: (_state: ModernState) => {
          const apply = (c: Context): void => {
            c.provide(CACHE_SERVICE, modernCacheFace(_state))
          }
          assert.doesNotMatch(Function.prototype.toString.call(apply), /sessionProjectionCache/, 'constant service name hides the literal')
          return apply
        },
      },
    ]
    for (const variant of variants) {
      const ctx = new Context()
      const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
      const route: RouteBox = {}
      ctx.provide('connection', connectionOf(route))
      provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
      const lines = captureLogs(ctx)
      const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
      let oldProvider: ReturnType<typeof ctx.plugin> | undefined
      let newProvider: ReturnType<typeof ctx.plugin> | undefined
      try {
        // 旧提供者已经进入 FAILED/DISPOSED 终态。
        oldProvider = ctx.plugin({
          name: `old-${variant.name}-cache-provider`,
          apply(c) {
            c.provide('sessionProjectionCache', modernCacheFace(state))
            if (variant.oldMode === 'failed') throw new Error('old cache provider failed')
          },
        })
        if (variant.oldMode === 'failed') {
          await assert.rejects(Promise.resolve(oldProvider), /old cache provider failed/)
        } else {
          await oldProvider
          await oldProvider.dispose()
        }
        assert.equal(ctx.get('sessionProjectionCache'), undefined)
        // 新提供者缺依赖，尚处 PENDING；它的回调源码不含服务名字面量（bound 或常量名）。
        newProvider = ctx.plugin({
          name: `new-${variant.name}-cache-provider`,
          inject: ['dep'],
          apply: variant.makeApply(state) as never,
        })
        assert.equal(newProvider.state, 0, 'the replacement provider is PENDING on its dependency')
        await trigger(route)
        await new Promise(resolve => setTimeout(resolve, 70))
        assert.deepEqual(
          lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)),
          [],
          `a PENDING ${variant.name} replacement provider is awaited, not immediately unavailable`,
        )
        // 依赖落地：新提供者 ACTIVE，回填成功。
        ctx.provide('dep', {})
        await newProvider
        await until(() => (state.writes.length === 1 ? true : undefined), 'the replacement provider backfilled the session', 1000)
        assert.deepEqual(state.writes.map(write => write.id), ['a'])
        await until(
          () => (lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)) ? true : undefined),
          'the resumed pass emitted its summary',
        )
        assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no warning across the replacement')
      } finally {
        dispose()
        try { await oldProvider?.dispose() } catch { /* failed/disposed fiber cleanup */ }
        try { await newProvider?.dispose() } catch { /* disposed while pending or after */ }
      }
    }
  })

  test('an unrelated service provider replacement does not repeat the same unavailable warning', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    const queryProvider = ctx.plugin({
      name: 'restartable-query-provider',
      apply(c) {
        c.provide('sessionQuery', { listSessions: async () => state.listed })
      },
    })
    await queryProvider
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const failedCache = ctx.plugin({
      name: 'terminal-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', {
          cachedSnapshot: () => undefined,
          coldSnapshot: () => ({}),
        })
        throw new Error('cache terminal failed')
      },
    })
    await assert.rejects(Promise.resolve(failedCache), /cache terminal failed/)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    let unrelatedFailed: ReturnType<typeof ctx.plugin> | undefined
    try {
      await trigger(route)
      const firstWarn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the missing cache warns unavailable',
        300,
      )
      assert.match(firstWarn.text, /sessionProjectionCache/)
      // 无关服务 sessionQuery 的提供者热重载（新 implUid）不得清空当前告警锁。
      await queryProvider.restart()
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
        1,
        'replacing an unrelated service provider does not repeat the same unavailable warning',
      )
      // 无关 failed 插件进入 registry 列表也不得改变本次告警去重键。
      unrelatedFailed = ctx.plugin({
        name: 'unrelated-failed-plugin',
        apply() { throw new Error('unrelated failed') },
      })
      await assert.rejects(Promise.resolve(unrelatedFailed), /unrelated failed/)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
        1,
        'an unrelated failed plugin does not trigger a duplicate unavailable warning',
      )
    } finally {
      dispose()
      try { await queryProvider.dispose() } catch { /* already disposed */ }
      try { await failedCache.dispose() } catch { /* failed fiber cleanup */ }
      try { await unrelatedFailed?.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('an unrelated service provider replacement does not reset the waiting grace clock', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    const queryProvider = ctx.plugin({
      name: 'waiting-query-provider',
      apply(c) {
        c.provide('sessionQuery', { listSessions: async () => state.listed })
      },
    })
    await queryProvider
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    const unrelatedGate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-waiting-loader',
      apply: async () => { await unrelatedGate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated plugin is LOADING')
    let clock = 0
    interface ManualTimer {
      due: number
      callback: () => void
      cancelled: boolean
      fired: boolean
    }
    const timers: ManualTimer[] = []
    const schedule = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const timer: ManualTimer = { due: clock + ms, callback, cancelled: false, fired: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    }
    const cancelSchedule = (handle: ReturnType<typeof setTimeout>): void => {
      (handle as unknown as ManualTimer).cancelled = true
    }
    const advanceTo = (target: number): void => {
      for (let guard = 0; guard < 100000; guard++) {
        let next: ManualTimer | undefined
        for (const timer of timers) {
          if (timer.cancelled || timer.fired) continue
          if (timer.due > target) continue
          if (next === undefined || timer.due < next.due) next = timer
        }
        if (next === undefined) break
        clock = Math.max(clock, next.due)
        next.fired = true
        next.callback()
      }
      clock = Math.max(clock, target)
    }
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, {
      waitNoticeMs: 1000,
      recheckMs: 5,
      yieldMs: 5,
      now: () => clock,
      schedule,
      cancelSchedule,
    })
    try {
      await trigger(route)
      advanceTo(0)
      advanceTo(400)
      // 等待计时从 0ms 起算；此刻替换无关服务 sessionQuery 的提供者。
      await queryProvider.restart()
      await new Promise(resolve => setTimeout(resolve, 5))
      advanceTo(1000)
      await new Promise(resolve => setTimeout(resolve, 5))
      const notices = lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text))
      assert.equal(notices.length, 1, 'the bounded waiting notice is emitted at the original 1000ms deadline')
      assert.match(notices[0].text, /after 1000ms/, 'the waiting clock was not restarted by the unrelated provider replacement')
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
    } finally {
      dispose()
      unrelatedGate.resolve()
      try { await unrelated } catch { /* disposed while loading */ }
      try { await queryProvider.dispose() } catch { /* already disposed */ }
    }
  })

  test('a historical provider unload followed by a new provider failing before provide never mislabels the service withdrawn', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionPersistence', { open: async () => ({}) })
    ctx.provide('sessions', { get: () => undefined })
    // 历史提供者在 watcher 安装前已卸载：provide disposer 不删除 reflect.props 的进程级声明。
    const historical = ctx.plugin({
      name: 'historical-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', {
          cachedSnapshot: () => undefined,
          coldSnapshot: () => ({}),
        })
      },
    })
    await historical
    await historical.dispose()
    assert.equal(ctx.get('sessionProjectionCache'), undefined)
    // 新提供者在调用 provide 之前就启动失败：它的源码里没有 provide 调用可供映射。
    const failing = ctx.plugin({
      name: 'new-failing-cache-provider-before-provide',
      apply() {
        throw new Error('new cache provider failed before provide')
      },
    })
    await assert.rejects(Promise.resolve(failing), /new cache provider failed before provide/)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the missing cache warns unavailable promptly',
        300,
      )
      assert.match(warn.text, /projection backfill unavailable/)
      assert.match(warn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(warn.text, /new-failing-cache-provider-before-provide/)
      assert.match(warn.text, /FAILED/)
      assert.doesNotMatch(warn.text, /withdrawn/i, 'a historical process-level declaration must not be labeled withdrawn')
      assert.doesNotMatch(warn.text, /historical-cache-provider/, 'the historical provider is not mixed into this missing cause')
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'the real current failure is reported once')
    } finally {
      dispose()
      try { await historical.dispose() } catch { /* already disposed */ }
      try { await failing.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('a hot reload after a startup wait restarts the waiting clock instead of reusing the startup epoch', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const openGate = deferred()
    state.openGates.set('a', openGate)
    const unloadGate = deferred()
    const loadingGate = deferred()
    // 提供者先 provide 再停在 LOADING：启动等待期间该 impl 已经可见且被记忆，
    // 后续 ACTIVE 不会产生新的可见 impl，才能独立检验等待计时的代际重置。
    const provider = ctx.plugin({
      name: 'reloadable-loading-cache',
      apply: async (c) => {
        c.effect(() => async () => { await unloadGate.promise })
        c.provide('sessionProjectionCache', modernCacheFace(state))
        await loadingGate.promise
      },
    })
    await until(
      () => (provider.state === 1 && ctx.get('sessionProjectionCache', false) !== undefined ? true : undefined),
      'the provider is LOADING after provide',
    )
    let clock = 0
    interface ManualTimer {
      due: number
      callback: () => void
      cancelled: boolean
      fired: boolean
    }
    const timers: ManualTimer[] = []
    const schedule = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const timer: ManualTimer = { due: clock + ms, callback, cancelled: false, fired: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    }
    const cancelSchedule = (handle: ReturnType<typeof setTimeout>): void => {
      (handle as unknown as ManualTimer).cancelled = true
    }
    const advanceTo = (target: number): void => {
      for (let guard = 0; guard < 100000; guard++) {
        let next: ManualTimer | undefined
        for (const timer of timers) {
          if (timer.cancelled || timer.fired) continue
          if (timer.due > target) continue
          if (next === undefined || timer.due < next.due) next = timer
        }
        if (next === undefined) break
        clock = Math.max(clock, next.due)
        next.fired = true
        next.callback()
      }
      clock = Math.max(clock, target)
    }
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, {
      waitNoticeMs: 1000,
      recheckMs: 5,
      yieldMs: 5,
      now: () => clock,
      schedule,
      cancelSchedule,
    })
    let restarting: Promise<unknown> | undefined
    try {
      await trigger(route)
      // 启动等待到期：一次 elapsed=1000ms 的有界提示。
      advanceTo(1000)
      await new Promise(resolve => setTimeout(resolve, 5))
      const startupNotices = lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text))
      assert.equal(startupNotices.length, 1, 'the startup wait emits its bounded notice')
      assert.match(startupNotices[0].text, /after 1000ms/)
      // 提供者初始化完成 → 启动代激活并开始回填，停在 open 上保持 in-flight。
      loadingGate.resolve()
      await provider
      await until(
        () => (state.dataOpens.some(open => open.id === 'a') ? true : undefined),
        'the activated pass is in flight',
      )
      // 时钟跳过远超宽限期的一段时间后触发提供者热重载（abort 旧 pass）。
      advanceTo(9000)
      restarting = provider.restart()
      await until(() => (provider.state === 5 ? true : undefined), 'the provider is UNLOADING')
      await new Promise(resolve => setTimeout(resolve, 5))
      advanceTo(9000)
      await new Promise(resolve => setTimeout(resolve, 5))
      // 热重载后的新等待代尚未到期：不得复用启动代计时立即报错。
      advanceTo(9500)
      await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text)).length,
        1,
        'no waiting notice before the reload generation waitNoticeMs elapses',
      )
      advanceTo(10000)
      await new Promise(resolve => setTimeout(resolve, 5))
      const afterNotice = lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text))
      assert.equal(afterNotice.length, 2, 'the reload generation emits its own bounded notice at +1000ms')
      assert.match(afterNotice[1].text, /after 1000ms/, 'elapsed is counted from the reload wait, not the startup wait')
      // 恢复仍靠 topology：解除卸载门闩后提供者重新 ACTIVE，回填续跑成功。
      unloadGate.resolve()
      await restarting
      openGate.resolve()
      await until(
        () => (state.writes.length === 1 ? true : undefined),
        'backfill completes after provider topology restores',
        1000,
      )
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)) ? true : undefined),
        'the resumed pass emitted its summary',
      )
      assert.deepEqual(lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)), [])
    } finally {
      loadingGate.resolve()
      unloadGate.resolve()
      openGate.resolve()
      dispose()
      try { await restarting } catch { /* disposed while restarting */ }
      try { await provider.dispose() } catch { /* already disposed */ }
    }
  })


  test('a new provider generation after an unavailable warning reports its own failure cause', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const openGate = deferred()
    state.openGates.set('a', openGate)
    const firstFailure = ctx.plugin({
      name: 'first-failed-provider',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
        throw new Error('first provider failed')
      },
    })
    await assert.rejects(Promise.resolve(firstFailure), /first provider failed/)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    let second: ReturnType<typeof ctx.plugin> | undefined
    try {
      await trigger(route)
      const firstWarn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the first provider failure warns unavailable',
      )
      assert.match(firstWarn.text, /first-failed-provider/)
      // 第二代提供者 ACTIVE 并成功激活回填（in-flight），旧代告警锁必须释放。
      let attempts = 0
      second = ctx.plugin({
        name: 'second-generation-provider',
        inject: ['dep'],
        apply(c) {
          attempts++
          if (attempts > 1) throw new Error('second generation failed')
          c.provide('sessionProjectionCache', modernCacheFace(state))
        },
      })
      ctx.provide('dep', {})
      await second
      await until(
        () => (state.dataOpens.some(open => open.id === 'a') ? true : undefined),
        'the second generation pass is in flight',
      )
      // 第二代热重载失败：新代的真实原因不能被上一代的告警锁吞掉。
      await assert.rejects(second.restart(), /second generation failed/)
      const secondWarn = await until(
        () => lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text))[1],
        'the new generation failure is reported with its own cause',
        500,
      )
      assert.match(secondWarn.text, /second-generation-provider/)
      assert.match(secondWarn.text, /FAILED/)
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
        2,
        'each provider generation reports its own real cause exactly once',
      )
    } finally {
      openGate.resolve()
      dispose()
      try { await firstFailure.dispose() } catch { /* failed fiber cleanup */ }
      try { await second?.dispose() } catch { /* already disposed/failed */ }
    }
  })


  test('a new provider failing before provide after an old remembered terminal cause warns again and names the new provider', async () => {
    for (const oldMode of ['failed', 'disposed'] as const) {
      const ctx = new Context()
      const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
      const route: RouteBox = {}
      ctx.provide('connection', connectionOf(route))
      provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
      const oldName = `remembered-${oldMode}-cache-provider`
      const lines = captureLogs(ctx)
      const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
      let oldProvider: ReturnType<typeof ctx.plugin> | undefined
      let failingNew: ReturnType<typeof ctx.plugin> | undefined
      const loadingGate = deferred()
      try {
        if (oldMode === 'failed') {
          // watcher 先真实观察到旧提供者的可见 impl（LOADING 记忆），随后它在 provide 后失败，
          // 第一代告警的依据来自 remembered fiber，而不是 registry 冷映射。
          oldProvider = ctx.plugin({
            name: oldName,
            apply: async (c) => {
              c.provide('sessionProjectionCache', modernCacheFace(state))
              await loadingGate.promise
            },
          })
          await until(
            () => (oldProvider!.state === 1 && ctx.get('sessionProjectionCache', false) !== undefined ? true : undefined),
            'the old provider is visible while LOADING',
          )
          await trigger(route)
          await new Promise(resolve => setTimeout(resolve, 30))
          loadingGate.reject(new Error('old remembered provider failed'))
          await assert.rejects(Promise.resolve(oldProvider), /old remembered provider failed/)
        } else {
          oldProvider = ctx.plugin({
            name: oldName,
            apply(c) {
              c.provide('sessionProjectionCache', modernCacheFace(state))
            },
          })
          await oldProvider
          await oldProvider.dispose()
          await trigger(route)
        }
        const firstWarn = await until(
          () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
          `the old ${oldMode} remembered provider cause warns unavailable`,
          400,
        )
        assert.match(
          firstWarn.text,
          new RegExp(`sessionProjectionCache provider fiber ${oldMode === 'failed' ? 'FAILED' : 'DISPOSED'} \\(${oldName}\\)`),
        )
        // 新提供者在调用 provide 之前就失败：回调源码仍结构声明 c.provide('sessionProjectionCache', ...)，
        // 但运行时没有发出任何 provision，fiber FAILED 留在 registry。
        failingNew = ctx.plugin({
          name: `new-before-provide-${oldMode}`,
          apply(c) {
            if (ctx.get('sessionProjectionCache') === undefined) throw new Error('new provider failed before provide')
            c.provide('sessionProjectionCache', modernCacheFace(state))
          },
        })
        await assert.rejects(Promise.resolve(failingNew), /new provider failed before provide/)
        const secondWarn = await until(
          () => lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text))[1],
          `the new ${oldMode} provider failure warns again with its own cause`,
          500,
        )
        assert.match(secondWarn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
        assert.match(
          secondWarn.text,
          new RegExp(`sessionProjectionCache provider fiber FAILED \\(new-before-provide-${oldMode}\\)`),
          'the new pre-provide failure is named as the provider cause',
        )
        assert.doesNotMatch(
          secondWarn.text,
          new RegExp(`sessionProjectionCache provider fiber (?:FAILED|DISPOSED) \\(${oldName}\\)`),
          'the old remembered terminal cause is replaced by the new terminal fiber',
        )
        await new Promise(resolve => setTimeout(resolve, 40))
        assert.equal(
          lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
          2,
          'each provider generation reports its own real cause exactly once',
        )
        assert.equal(state.listCalls, 0, 'the pass never launched without its required cache')
      } finally {
        loadingGate.resolve()
        dispose()
        try { await oldProvider?.dispose() } catch { /* failed/disposed fiber cleanup */ }
        try { await failingNew?.dispose() } catch { /* failed fiber cleanup */ }
      }
    }
  })

  test('a real Service subclass PENDING provider is awaited when the old provider is terminal, then backfills after its dependency lands', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const oldProvider = ctx.plugin({
      name: 'old-terminal-cache-provider',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
        throw new Error('old terminal cache failed')
      },
    })
    await assert.rejects(Promise.resolve(oldProvider), /old terminal cache failed/)
    class PendingCacheService extends Service {
      static inject = ['dep']
      constructor(c: Context) {
        super(c, 'sessionProjectionCache')
        Object.assign(this, modernCacheFace(state))
      }
    }
    const pendingProvider = ctx.plugin(PendingCacheService as unknown as (ctx: Context) => void)
    assert.equal(pendingProvider.state, 0, 'the Service subclass provider starts PENDING on its missing dependency')
    assert.equal(ctx.get('sessionProjectionCache', false), undefined, 'a PENDING Service subclass has no provision yet')
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.deepEqual(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)),
        [],
        'a PENDING Service subclass provider is awaited instead of warning from the old terminal provider',
      )
      ctx.provide('dep', {})
      await pendingProvider
      await until(() => (state.writes.length === 1 ? true : undefined), 'the Service subclass provider backfilled the session', 1000)
      assert.deepEqual(state.writes.map(write => write.id), ['a'])
      await until(
        () => (lines.some(line => line.level === 'info' && /backfilled for 1 session\(s\)/.test(line.text)) ? true : undefined),
        'the resumed pass emitted its summary',
      )
      assert.deepEqual(lines.filter(line => line.level === 'warn'), [], 'no unavailable warning across the Service subclass readiness')
      assert.equal(state.listCalls, 1, 'the pass launched once after the dependency landed')
    } finally {
      dispose()
      try { await pendingProvider.dispose() } catch { /* disposed while pending or after */ }
      try { await oldProvider.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('an ACTIVE provider disposed after an older FAILED provider keeps its own DISPOSED cause instead of blaming the older FAILED fiber', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    // 需求行：旧 FAILED 提供者（uid 更小）先留在 registry；后起的 ACTIVE 提供者被 dispose 后，
    // 告警必须显示 active-A 自己的 DISPOSED/withdrawn 原因，不能由旧 C 冒充“新提供者”。
    const oldFailed = ctx.plugin({
      name: 'old-failed-C',
      apply(c) {
        c.provide('sessionProjectionCache', modernCacheFace(state))
        throw new Error('old cache provider failed')
      },
    })
    await assert.rejects(Promise.resolve(oldFailed), /old cache provider failed/)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    let active: ReturnType<typeof ctx.plugin> | undefined
    try {
      active = ctx.plugin({
        name: 'active-A',
        apply(c) {
          c.provide('sessionProjectionCache', modernCacheFace(state))
        },
      })
      await active
      assert.equal(active.state, 2, 'active-A is ACTIVE')
      // 让 watcher 的拓扑观察先记下 active-A 的 ACTIVE 与 uid。
      await new Promise(resolve => setTimeout(resolve, 10))
      // Cordis 4.2.1 在 dispose 入口即把 uid 清为 null 并移出 runtime.fibers，
      // registry 里只剩更早的 old-failed-C；它不得覆盖 active-A 的真实终态。
      await active.dispose()
      active = undefined
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the disposed ACTIVE provider reports its own terminal cause',
        400,
      )
      assert.match(warn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(
        warn.text,
        /sessionProjectionCache provider fiber (?:DISPOSED|withdrawn) \(active-A\)/,
        'the newest remembered ACTIVE provider name is the reported cause',
      )
      assert.doesNotMatch(
        warn.text,
        /sessionProjectionCache provider fiber (?:FAILED|DISPOSED) \(old-failed-C\)/,
        'the older FAILED provider cannot masquerade as the newer provider cause',
      )
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
        1,
        'the real current cause is reported once',
      )
    } finally {
      dispose()
      try { await active?.dispose() } catch { /* already disposed */ }
      try { await oldFailed.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('two dynamic pre-provide provider failures each warn again and name the new provider while unrelated failures stay deduplicated', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    // 需求行：动态服务名（无字面量 provide 声明）的新提供者 provide 前失败时，
    // 与缺失服务相关的 registry FAILED 证据必须变化并进入去重键，第二次告警点名 C；
    // 无关普通插件失败（无 provide 归属）仍不得重复同一原因告警。
    const CACHE_SERVICE_NAME = 'sessionProjectionCache'
    const makeDynamicFailingApply = (pluginName: string) => (c: Context): void => {
      if (c.get('never-provide') !== undefined) c.provide(CACHE_SERVICE_NAME, modernCacheFace(state))
      throw new Error(`${pluginName} failed before provide`)
    }
    const dynamicApplySource = Function.prototype.toString.call(makeDynamicFailingApply('probe'))
    assert.doesNotMatch(dynamicApplySource, /sessionProjectionCache/, 'the dynamic provider callback has no literal service name')
    assert.match(dynamicApplySource, /\.provide\(CACHE_SERVICE_NAME/, 'the dynamic provider callback is structurally a dynamic provider')
    const firstDynamic = ctx.plugin({
      name: 'dynamic-failing-B',
      apply: makeDynamicFailingApply('dynamic-failing-B'),
    })
    await assert.rejects(Promise.resolve(firstDynamic), /dynamic-failing-B failed before provide/)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    let secondDynamic: ReturnType<typeof ctx.plugin> | undefined
    let unrelatedFailed: ReturnType<typeof ctx.plugin> | undefined
    try {
      await trigger(route)
      const firstWarn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the first dynamic pre-provide failure warns unavailable',
        300,
      )
      assert.match(firstWarn.text, /dynamic-failing-B/)
      // 第二个提供者 C 同样在 provide 前失败，且回调只有动态服务名：它必须换代告警并点名 C。
      secondDynamic = ctx.plugin({
        name: 'dynamic-failing-C',
        apply: makeDynamicFailingApply('dynamic-failing-C'),
      })
      await assert.rejects(Promise.resolve(secondDynamic), /dynamic-failing-C failed before provide/)
      const secondWarn = await until(
        () => lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text))[1],
        'the second dynamic pre-provide failure warns again with its own provider',
        500,
      )
      assert.match(secondWarn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(secondWarn.text, /dynamic-failing-C/, 'the second warning names the new failing provider C')
      assert.notEqual(secondWarn.text, firstWarn.text, 'the second provider generation is not swallowed by the old dedupe key')
      // 无关 failed 插件变化不改变相关失败证据，仍只保留两次告警。
      unrelatedFailed = ctx.plugin({
        name: 'unrelated-failed-plugin-after-dynamic',
        apply() { throw new Error('unrelated failed after dynamic') },
      })
      await assert.rejects(Promise.resolve(unrelatedFailed), /unrelated failed after dynamic/)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /unavailable/.test(line.text)).length,
        2,
        'an unrelated failed plugin does not repeat the same unavailable warning',
      )
    } finally {
      dispose()
      try { await firstDynamic.dispose() } catch { /* failed fiber cleanup */ }
      try { await secondDynamic?.dispose() } catch { /* failed fiber cleanup */ }
      try { await unrelatedFailed?.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('a Service subclass provider FAILED before the watcher maps to the specific provider fiber cause', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    class PrewatchFailedCacheService extends Service {
      constructor(c: Context) {
        super(c, 'sessionProjectionCache')
        Object.assign(this, modernCacheFace(state))
        throw new Error('prewatch service cache failed')
      }
    }
    const failedProvider = ctx.plugin(PrewatchFailedCacheService as unknown as (ctx: Context) => void)
    await assert.rejects(Promise.resolve(failedProvider), /prewatch service cache failed/)
    assert.equal(failedProvider.state, 3, 'the Service subclass fiber is FAILED in the registry')
    assert.equal(ctx.get('sessionProjectionCache'), undefined)
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { waitNoticeMs: 500, recheckMs: 5, yieldMs: 5 })
    try {
      await trigger(route)
      const warn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the pre-watch FAILED Service subclass provider warns unavailable promptly',
        300,
      )
      assert.match(warn.text, /projection backfill unavailable/)
      assert.match(
        warn.text,
        /sessionProjectionCache provider fiber FAILED \(PrewatchFailedCacheService\)/,
        'the missing service is mapped to its real FAILED Service subclass provider, not just the generic failed plugin list',
      )
      assert.doesNotMatch(warn.text, /still waiting/)
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(lines.filter(line => line.level === 'warn').length, 1, 'exactly one unavailable warning')
      assert.equal(state.listCalls, 0, 'the pass never launched without its required cache')
    } finally {
      dispose()
      try { await failedProvider.dispose() } catch { /* failed fiber cleanup */ }
    }
  })

  test('a new visible provider generation while LOADING after a locked wait restarts the wait clock and later reports the new failure cause', async () => {
    const ctx = new Context()
    const state = modernState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    provideModernServices(ctx, state, { omit: 'sessionProjectionCache' })
    const unrelatedGate = deferred()
    const unrelated = ctx.plugin({
      name: 'unrelated-loading-holder',
      apply: async () => { await unrelatedGate.promise },
    })
    await until(() => (unrelated.state === 1 ? true : undefined), 'the unrelated holder is LOADING')
    let clock = 0
    interface ManualTimer {
      due: number
      callback: () => void
      cancelled: boolean
      fired: boolean
    }
    const timers: ManualTimer[] = []
    const schedule = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const timer: ManualTimer = { due: clock + ms, callback, cancelled: false, fired: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    }
    const cancelSchedule = (handle: ReturnType<typeof setTimeout>): void => {
      (handle as unknown as ManualTimer).cancelled = true
    }
    const advanceTo = (target: number): void => {
      for (let guard = 0; guard < 100000; guard++) {
        let next: ManualTimer | undefined
        for (const timer of timers) {
          if (timer.cancelled || timer.fired) continue
          if (timer.due > target) continue
          if (next === undefined || timer.due < next.due) next = timer
        }
        if (next === undefined) break
        clock = Math.max(clock, next.due)
        next.fired = true
        next.callback()
      }
      clock = Math.max(clock, target)
    }
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, {
      waitNoticeMs: 1000,
      recheckMs: 5,
      yieldMs: 5,
      now: () => clock,
      schedule,
      cancelSchedule,
    })
    const loadingGate = deferred()
    let provider: ReturnType<typeof ctx.plugin> | undefined
    try {
      await trigger(route)
      advanceTo(0)
      advanceTo(1000)
      await new Promise(resolve => setTimeout(resolve, 5))
      const initialNotices = lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text))
      assert.equal(initialNotices.length, 1, 'the old wait generation locks its bounded notice at 1000ms')
      assert.match(initialNotices[0].text, /after 1000ms/)
      assert.match(initialNotices[0].text, /required service\(s\) not yet available:.*sessionProjectionCache/)
      // 当前缺失服务出现新可见 impl：提供者在 provide 之后停在 LOADING，strict get 仍不可见，
      // Cordis 不会激活 runner/abort 任何 pass；只有 watcher 的可见 provider 记忆换代。
      provider = ctx.plugin({
        name: 'new-loading-cache-provider',
        apply: async (c) => {
          c.provide('sessionProjectionCache', modernCacheFace(state))
          await loadingGate.promise
        },
      })
      await until(
        () => (provider!.state === 1 && ctx.get('sessionProjectionCache', false) !== undefined ? true : undefined),
        'the new provider is visible while LOADING',
      )
      assert.equal(ctx.get('sessionProjectionCache'), undefined, 'strict get stays undefined while the new provider is LOADING')
      assert.equal(state.listCalls, 0, 'the pass has not activated or aborted')
      // Cordis 在 LOADING 期间 provide 不触发 internal/service 通知；再次打开 dashboard 路由让 watcher 读取可见 impl。
      await trigger(route)
      advanceTo(1000)
      await new Promise(resolve => setTimeout(resolve, 5))
      // 新代的等待宽限从此刻重新起算：旧代的 1000ms 已过，但不能立即复用。
      advanceTo(1999)
      await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(
        lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text)).length,
        1,
        'the new visible provider generation does not reuse the old wait clock',
      )
      advanceTo(2000)
      await new Promise(resolve => setTimeout(resolve, 5))
      const afterReset = lines.filter(line => line.level === 'warn' && /still waiting/.test(line.text))
      assert.equal(afterReset.length, 2, 'the new generation emits its own bounded waiting notice at +waitNoticeMs')
      assert.match(afterReset[1].text, /after 1000ms/, 'wait elapsed is counted from the new provider generation')
      assert.match(afterReset[1].text, /provider\(s\) for sessionProjectionCache/)
      assert.match(afterReset[1].text, /new-loading-cache-provider/)
      assert.equal(state.listCalls, 0, 'the LOADING provider never activated the adapter or aborted a pass')
      // 新提供者随后失败：必须按新代真实原因报告，不能被旧代等待/不可用锁吞掉。
      loadingGate.reject(new Error('new loading cache provider failed'))
      await assert.rejects(Promise.resolve(provider), /new loading cache provider failed/)
      await new Promise(resolve => setTimeout(resolve, 5))
      advanceTo(2000)
      const failedWarn = await until(
        () => lines.find(line => line.level === 'warn' && /unavailable/.test(line.text)),
        'the later failure of the new generation is reported with its own cause',
        500,
      )
      assert.match(failedWarn.text, /required service\(s\) unavailable:.*sessionProjectionCache/)
      assert.match(failedWarn.text, /sessionProjectionCache provider fiber FAILED \(new-loading-cache-provider\)/)
      assert.doesNotMatch(failedWarn.text, /still waiting/, 'the new failure is reported as unavailable, not stale waiting')
      assert.equal(state.listCalls, 0, 'no adapter activation happened across the whole generation')
    } finally {
      loadingGate.resolve()
      unrelatedGate.resolve()
      dispose()
      try { await provider } catch { /* disposed while loading or failed */ }
      try { await unrelated } catch { /* disposed while loading is expected */ }
    }
  })


  test('legacy cache face: an async coldSnapshot rejection is awaited and isolated per session', async () => {
    const ctx = new Context()
    const state = fakeState([
      { header: { id: 'bad', cwd: '/repo/bad' } },
      { header: { id: 'good', cwd: '/repo/good' } },
    ])
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return header.id === 'bad' ? Promise.reject(new Error('cold snapshot failed')) : Promise.resolve({})
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (state.coldSnapshots.length === 2 ? true : undefined), 'both sessions attempted')
    await new Promise(resolve => setTimeout(resolve, 250))
    dispose()
    const warns = lines.filter(line => line.level === 'warn')
    assert.equal(warns.length, 1)
    assert.match(warns[0].text, /"bad"/)
    assert.match(warns[0].text, /cold snapshot failed/)
    const infos = lines.filter(line => line.level === 'info')
    assert.equal(infos.length, 1)
    assert.match(infos[0].text, /backfilled for 1 session\(s\)/)
  })

  test('legacy cache face: an async coldSnapshot resolution is awaited before counting the session', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    let started = 0
    const route: RouteBox = {}
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        started++
        return new Promise(resolve => setTimeout(() => {
          state.coldSnapshots.push(header.id)
          resolve({})
        }, 180))
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => ({
        header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
        inheritedEventCount: 0,
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx)
    await trigger(route)
    await until(() => (started === 1 ? true : undefined), 'the async coldSnapshot started')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.deepEqual(lines.filter(line => line.level === 'info'), [], 'the session does not count before the async fold resolves')
    await until(() => (state.coldSnapshots.length === 1 ? true : undefined), 'the async coldSnapshot resolved')
    await new Promise(resolve => setTimeout(resolve, 150))
    dispose()
    const infos = lines.filter(line => line.level === 'info')
    assert.ok(infos.some(line => /backfilled for 1 session\(s\)/.test(line.text)))
    assert.deepEqual(lines.filter(line => line.level === 'warn'), [])
  })

  test('legacy cache face: a session that goes live during the cold read skips coldSnapshot — live rows stay, no count, no info', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    const stored = new Map<string, unknown>()
    const gate = deferred()
    let opened = 0
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        // 冷写若被错误放行会覆盖 live 侧更新的行。
        stored.set(header.id, { seq: 0, tag: 'cold' })
        return { asOfSeq: 0, values: {} }
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        opened++
        await gate.promise
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    })
    ctx.provide('sessions', { get: (id: string) => (state.live.has(id) ? { id } : undefined) })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 5 })
    try {
      await trigger(route)
      await until(() => (opened === 1 ? true : undefined), 'the legacy cold read started')
      // 冷读尚未返回时会话转为 live，并且 live 侧已写入更新的行。
      state.live.add('a')
      stored.set('a', { seq: 9, tag: 'live-newer' })
      gate.resolve()
      await new Promise(resolve => setTimeout(resolve, 120))
      assert.deepEqual(state.coldReads, ['a'], 'the cold read itself happened')
      assert.deepEqual(state.coldSnapshots, [], 'a session that turned live during the cold read is never cold-written')
      assert.deepEqual(lines.filter(line => line.level === 'info' || line.level === 'warn'), [], 'the skipped cold write is neither counted nor reported')
      assert.deepEqual(stored.get('a'), { seq: 9, tag: 'live-newer' }, 'live newer rows are not overwritten by the late cold snapshot')
    } finally {
      gate.resolve()
      dispose()
    }
  })

  test('legacy cache face: dispose during the cold read skips coldSnapshot with no write, info or warn', async () => {
    const ctx = new Context()
    const state = fakeState([{ header: { id: 'a', cwd: '/repo/a' } }])
    const route: RouteBox = {}
    const gate = deferred()
    let readStarted = 0
    let closes = 0
    ctx.provide('connection', connectionOf(route))
    ctx.provide('sessionQuery', { listSessions: async () => state.listed })
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => undefined,
      coldSnapshot: (header: { id: string }) => {
        state.coldSnapshots.push(header.id)
        return { asOfSeq: 0, values: {} }
      },
    })
    ctx.provide('sessionPersistence', {
      open: async (id: string) => {
        state.coldReads.push(id)
        return {
          header: { id, version: 1, createdAt: 1, cwd: '/repo', isSeeded: false },
          inheritedEventCount: 0,
          read: async () => {
            readStarted++
            await gate.promise
            return { events: [] }
          },
          close: async () => { closes++ },
        }
      },
    })
    ctx.provide('sessions', { get: () => undefined })
    const lines = captureLogs(ctx)
    const dispose = watchActivityBackfill(ctx, { yieldMs: 5 })
    try {
      await trigger(route)
      await until(() => (readStarted === 1 ? true : undefined), 'the legacy read is in flight')
      // 卸载/abort 落在旧版冷读返回前：放行后也不得冷写、计数或告警。
      dispose()
      gate.resolve()
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.deepEqual(state.coldReads, ['a'])
      assert.equal(closes, 1, 'the in-flight read handle is still closed')
      assert.deepEqual(state.coldSnapshots, [], 'aborted legacy cold read never reaches coldSnapshot')
      assert.deepEqual(lines.filter(line => line.level === 'info' || line.level === 'warn'), [], 'no info or warn after abort')
    } finally {
      gate.resolve()
      dispose()
    }
  })
})

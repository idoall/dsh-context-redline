/**
 * 任务完成汇总的宿主聚合：真实成本四桶求和、墙钟耗时、缺失标记、缓存隔离。
 *
 * 判据表：
 *   C1 已完成运行：总耗时 = completedAt - createdAt；主任务 + 递归子任务四桶全部相加，不计算价格。
 *   C2 子任务耗时 = (endedAt ?? completedAt) - (startedAt ?? catalog.createdAt)；元数据优先台账，
 *      否则 catalog label/name；listDescendants 失败回退 ledger 并集。
 *   C3 读不到投影/cost 缺失的会话 tokensAvailable=false、complete=false、missingSessions 列出 id；
 *      主任务缺失时总计字段缺省（不是 0）。
 *   C4 非 completed / 无 ctx：不计算、不改变旧摘要键集；旧台账 completedAt 用 updatedAt 兜底。
 *   C5 同一 ctx 下同 run 复用缓存；不同 run/状态不串数据；观察租约读完释放。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import {
  clearCompletionSummaryCache,
  completionSummaryOf,
  tokensOfTimeline,
} from '../../src/host/goal-supervisor/completion-summary'
import {
  GUARD_SCHEMA_VERSION,
  type GuardState,
  type GuardTask,
  type RunMeta,
} from '../../src/host/goal-supervisor/schema'

const roots: string[] = []

beforeEach(() => { clearCompletionSummaryCache() })
afterEach(async () => {
  clearCompletionSummaryCache()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function task(id: string, status: GuardTask['status'] = 'DONE'): GuardTask {
  return {
    id, title: `任务 ${id}`, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
    probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {},
  }
}

function completedState(over: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: 'run-1', goal: '目标', acceptance: '验收', discipline: '纪律', goalHash: 'h',
    tasks: [task('T1')], activeTaskIds: [], parallel: 1, enforcement: 'enforce',
    worktree: { enabled: false }, milestoneEvery: 3,
    status: 'completed', createdAt: 1000, updatedAt: 5000, completedAt: 5000,
    ...over,
  }
}

function buckets(input: number, output: number, cacheRead: number, cacheWrite: number) {
  return { uncached: input, output, cacheRead, cacheWrite }
}

function timelineOf(model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }, provider = 'p') {
  return { model, cost: { [provider]: { [model]: { peak: buckets(usage.input, usage.output, usage.cacheRead, usage.cacheWrite) } } } }
}

interface FakeCtxOptions {
  readonly timelines?: Record<string, unknown>
  readonly observations?: Record<string, { readonly timeline?: unknown; readonly dispose?: () => void; readonly legacy?: boolean }>
  readonly failObserve?: ReadonlySet<string>
  readonly catalog?: readonly unknown[] | Error
  readonly observeCalls?: string[]
  readonly disposed?: string[]
  readonly live?: Readonly<Record<string, unknown>>
}

function fakeCtx(options: FakeCtxOptions = {}): { get(name: string): unknown } {
  const timelines = options.timelines ?? {}
  return {
    get(name: string): unknown {
      if (name === 'sessionQuery') {
        return {
          async observeSession(id: string, opts: unknown) {
            assert.deepEqual(opts, { projectionMode: 'all' })
            options.observeCalls?.push(id)
            if (options.failObserve?.has(id) === true) throw new Error('session unavailable')
            const observed = options.observations?.[id]
            if (observed === undefined) {
              if (timelines[id] === undefined) return { projections: { values: {} } }
              return {
                projections: { values: { redlineTimeline: timelines[id] } },
                dispose: () => { options.disposed?.push(id) },
              }
            }
            if (observed.legacy === true) {
              return { projections: { redlineTimeline: observed.timeline }, dispose: observed.dispose }
            }
            return {
              projections: { values: { redlineTimeline: observed.timeline ?? timelines[id] } },
              dispose: observed.dispose ?? (() => { options.disposed?.push(id) }),
            }
          },
        }
      }
      if (name === 'subagents') {
        if (options.catalog === undefined) return undefined
        return {
          async listDescendants(root: string) {
            assert.equal(root, 's-main')
            if (options.catalog instanceof Error) throw options.catalog
            return options.catalog
          },
        }
      }
      if (name === 'sessions') {
        if (options.live === undefined) return undefined
        return { get: (id: string) => options.live?.[id] }
      }
      if (name === 'sessionProjections') {
        if (options.live === undefined) return undefined
        return { stateOf: (session: unknown, key: string) => {
          assert.equal(key, 'redlineTimeline')
          return session
        } }
      }
      return undefined
    },
  }
}

describe('completion-summary host aggregation', () => {
  test('C1: sums four buckets across providers/periods and nested subtasks; elapsed is wall clock', async () => {
    const ctx = fakeCtx({
      timelines: {
        's-main': {
          model: 'm-main',
          cost: {
            p1: { 'm-main': {
              peak: buckets(100, 50, 200, 30),
              off: buckets(10, 5, 0, 0),
            } },
          },
        },
        's-child1': timelineOf('m-child1', { input: 20, output: 7, cacheRead: 40, cacheWrite: 3 }),
        's-child2': {
          cost: {
            p1: { 'm-a': { peak: buckets(1, 2, 3, 4) } },
            p2: { 'm-b': { off: buckets(5, 6, 7, 8) } },
          },
        },
      },
      catalog: [
        { kind: 'child', id: 's-child1', label: 'T1 实现', createdAt: 1000, parentId: 's-main', depth: 1 },
        { kind: 'child', id: 's-child2', label: 'T2 深层', name: 'worker', createdAt: 2000, parentId: 's-child1', depth: 2 },
        { kind: 'diagnostic', id: 's-diag', reason: 'unavailable', parentId: 's-child1', depth: 2 },
      ],
    })
    const state = completedState({
      subagents: [
        { name: 'impl', purpose: '实现 T1', status: 'settled', sessionId: 's-child1', startedAt: 1100, endedAt: 1500 },
        { name: 'deep', purpose: '实现 T2', status: 'settled', sessionId: 's-child2', startedAt: 1200, endedAt: 1900 },
      ],
    })
    const summary = await completionSummaryOf({ state, rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, true)
    assert.equal(summary.missingSessions, undefined)
    assert.equal(summary.createdAt, 1000)
    assert.equal(summary.completedAt, 5000)
    assert.equal(summary.elapsedMs, 4000, 'wall clock, not the sum of task durations')
    assert.equal(summary.inputTokens, 100 + 10 + 20 + 1 + 5)
    assert.equal(summary.outputTokens, 50 + 5 + 7 + 2 + 6)
    assert.equal(summary.cacheReadTokens, 200 + 0 + 40 + 3 + 7)
    assert.equal(summary.cacheWriteTokens, 30 + 0 + 3 + 4 + 8)
    const grand = summary.inputTokens! + summary.outputTokens! + summary.cacheReadTokens! + summary.cacheWriteTokens!
    assert.equal(summary.totalTokens, grand)
    assert.equal(summary.sessions.length, 3, 'diagnostic entries are not usage rows')
    assert.deepEqual(summary.sessions.map(row => row.role), ['main', 'subagent', 'subagent'])
    const main = summary.sessions[0]!
    assert.equal(main.model, 'm-main')
    assert.equal(main.elapsedMs, 4000, 'main task row uses the total elapsed')
    assert.equal(main.totalTokens, 110 + 55 + 200 + 30)
    assert.equal(main.tokensAvailable, true)
    const child1 = summary.sessions[1]!
    assert.equal(child1.sessionId, 's-child1')
    assert.equal(child1.name, 'impl', 'ledger metadata wins over catalog')
    assert.equal(child1.purpose, '实现 T1')
    assert.equal(child1.model, 'm-child1')
    assert.equal(child1.elapsedMs, 400)
    assert.equal(child1.totalTokens, 70)
    const child2 = summary.sessions[2]!
    assert.equal(child2.sessionId, 's-child2')
    assert.equal(child2.model, undefined, 'multiple models omit the model column')
    assert.equal(child2.elapsedMs, 700)
    assert.equal(child2.totalTokens, 6 + 8 + 10 + 12)
  })

  test('C2a: listDescendants failure falls back to the ledger session ids union', async () => {
    const ctx = fakeCtx({
      timelines: { 's-main': timelineOf('m', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) },
      catalog: new Error('catalog unavailable'),
    })
    // catalog failed, so the timeline for s-led must be provided through observations.
    const observing = fakeCtx({
      catalog: new Error('catalog unavailable'),
      observations: {
        's-main': { timeline: timelineOf('m', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) },
        's-led': { timeline: timelineOf('m2', { input: 2, output: 3, cacheRead: 4, cacheWrite: 5 }) },
      },
      disposed: [],
    })
    const state = completedState({
      subagents: [{ name: 'led', purpose: '台账子任务', status: 'settled', sessionId: 's-led', startedAt: 2000, endedAt: 2500 }],
    })
    const summary = await completionSummaryOf({ state, rootSessionId: 's-main', ctx: observing })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, true)
    assert.equal(summary.sessions.length, 2)
    const child = summary.sessions[1]!
    assert.equal(child.sessionId, 's-led')
    assert.equal(child.name, 'led')
    assert.equal(child.purpose, '台账子任务')
    assert.equal(child.model, 'm2')
    assert.equal(child.elapsedMs, 500)
    assert.equal(child.totalTokens, 14)
    // The same state through a broken catalog still succeeds (does not throw).
    const broken = await completionSummaryOf({ state, rootSessionId: 's-main', ctx })
    assert.ok(broken !== undefined)
    assert.equal(broken.sessions[1]?.tokensAvailable, false)
  })

  test('C2b: catalog label/createdAt is used when the ledger has no matching entry, and ledger ids missing from listDescendants are included', async () => {
    const ctx = fakeCtx({
      catalog: [
        { kind: 'child', id: 's-cat', label: '目录名', createdAt: 3000 },
      ],
      observations: {
        's-main': { timeline: timelineOf('m', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }) },
        's-cat': { timeline: timelineOf('m', { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 }) },
        's-led-only': { timeline: timelineOf('m', { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 }) },
      },
      disposed: [],
    })
    const state = completedState({
      subagents: [
        { name: 'led-only', purpose: '遗漏', status: 'settled', sessionId: 's-led-only', startedAt: 3500, endedAt: 4200 },
      ],
    })
    const summary = await completionSummaryOf({ state, rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, true)
    assert.equal(summary.sessions.length, 3)
    const fromCatalog = summary.sessions[1]!
    assert.equal(fromCatalog.sessionId, 's-cat')
    assert.equal(fromCatalog.name, '目录名')
    assert.equal(fromCatalog.elapsedMs, 2000, 'completedAt 5000 - catalog createdAt 3000')
    const fromLedger = summary.sessions[2]!
    assert.equal(fromLedger.sessionId, 's-led-only')
    assert.equal(fromLedger.name, 'led-only')
    assert.equal(fromLedger.elapsedMs, 700)
    assert.equal(summary.totalTokens, 6)
  })

  test('C3a: unreadable or cost-less sessions are missing, never silently counted as zero', async () => {
    const disposed: string[] = []
    const ctx = fakeCtx({
      catalog: [
        { kind: 'child', id: 's-broken', label: 'broken', createdAt: 1000 },
        { kind: 'child', id: 's-nocost', label: 'nocost', createdAt: 1000 },
      ],
      failObserve: new Set(['s-broken']),
      observations: {
        's-main': { timeline: timelineOf('m', { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 }) },
        's-nocost': { timeline: { current: { total: 0 } } },
      },
      disposed,
    })
    const summary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, false)
    assert.deepEqual(summary.missingSessions, ['s-broken', 's-nocost'])
    assert.equal(summary.totalTokens, 18, 'only readable sessions are summed')
    const broken = summary.sessions.find(row => row.sessionId === 's-broken')!
    assert.equal(broken.tokensAvailable, false)
    assert.equal('inputTokens' in broken, false, 'unreadable row carries no fabricated 0 tokens')
    assert.equal('totalTokens' in broken, false)
    const noCost = summary.sessions.find(row => row.sessionId === 's-nocost')!
    assert.equal(noCost.tokensAvailable, false)
    assert.equal('totalTokens' in noCost, false)
    assert.ok(disposed.includes('s-nocost'), 'observation lease disposed after read')
  })

  test('C3b: when the main session is unreadable totals are absent, even if subtasks are readable', async () => {
    const ctx = fakeCtx({
      catalog: [{ kind: 'child', id: 's-child', label: 'c', createdAt: 1000 }],
      failObserve: new Set(['s-main']),
      observations: {
        's-child': { timeline: timelineOf('m', { input: 4, output: 6, cacheRead: 0, cacheWrite: 0 }) },
      },
      disposed: [],
    })
    const summary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, false)
    assert.equal(summary.inputTokens, undefined)
    assert.equal(summary.outputTokens, undefined)
    assert.equal(summary.cacheReadTokens, undefined)
    assert.equal(summary.cacheWriteTokens, undefined)
    assert.equal(summary.totalTokens, undefined, 'never 0')
    assert.deepEqual(summary.missingSessions, ['s-main'])
    assert.equal(summary.sessions[0]?.tokensAvailable, false)
    assert.equal(summary.sessions[1]?.tokensAvailable, true)
    assert.equal(summary.sessions[1]?.totalTokens, 10)
  })

  test('C3c: an unreadable/broken cost tree rejects partial numbers instead of treating missing buckets as 0', () => {
    assert.equal(tokensOfTimeline({ cost: { p: { m: { peak: { uncached: 1, output: 2, cacheRead: 3 } } } } }), undefined)
    assert.equal(tokensOfTimeline({ cost: { p: { m: { peak: { uncached: -1, output: 2, cacheRead: 3, cacheWrite: 4 } } } } }), undefined)
    assert.equal(tokensOfTimeline({ cost: { p: { m: { peak: { uncached: '1', output: 2, cacheRead: 3, cacheWrite: 4 } } } } }), undefined)
    assert.equal(tokensOfTimeline({ cost: {} }), undefined)
    assert.equal(tokensOfTimeline({}), undefined)
    assert.equal(tokensOfTimeline(null), undefined)
    assert.deepEqual(tokensOfTimeline({ cost: { p: { m: { peak: { uncached: 1, output: 2, cacheRead: 3, cacheWrite: 4 } } } } }), {
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 10, model: 'm',
    })
  })

  test('C3d: a context with no readable services degrades to missing totals without throwing', async () => {
    const summary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx: { get: () => undefined } })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, false)
    assert.equal(summary.totalTokens, undefined)
    assert.deepEqual(summary.missingSessions, ['s-main'])
    assert.equal(summary.sessions.length, 1)
  })

  test('C2c: ledger subagent without a sessionId yields an incomplete row rather than being dropped', async () => {
    const ctx = fakeCtx({ observations: { 's-main': { timeline: timelineOf('m', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) } }, disposed: [] })
    const state = completedState({ subagents: [{ name: 'external', purpose: '外部', status: 'settled', startedAt: 2000, endedAt: 2200 }] })
    const summary = await completionSummaryOf({ state, rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, false)
    assert.equal(summary.sessions.length, 2)
    assert.equal(summary.sessions[1]?.tokensAvailable, false)
    assert.equal(summary.sessions[1]?.sessionId, undefined)
    assert.equal(summary.sessions[1]?.elapsedMs, 200)
    assert.equal(summary.totalTokens, 2)
  })

  test('C4a: non-completed runs never compute; legacy ledger completedAt falls back to updatedAt', async () => {
    const ctx = fakeCtx({ observations: { 's-main': { timeline: timelineOf('m', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) } }, disposed: [] })
    for (const status of ['active', 'paused', 'blocked'] as const) {
      assert.equal(await completionSummaryOf({ state: completedState({ status }), rootSessionId: 's-main', ctx }), undefined)
    }
    const legacy = completedState({ completedAt: undefined, updatedAt: 900, createdAt: 100 })
    const summary = await completionSummaryOf({ state: legacy, rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.completedAt, 900)
    assert.equal(summary.elapsedMs, 800)
    // Without ctx there is no summary at all (old callers keep their exact old shape).
    assert.equal(await completionSummaryOf({ state: legacy, rootSessionId: 's-main', ctx: undefined }), undefined)
  })

  test('C4b: live session projection is preferred and observation lease is not used', async () => {
    const calls: string[] = []
    const ctx = fakeCtx({
      timelines: { 's-live': timelineOf('live-model', { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 }) },
      live: { 's-live': timelineOf('live-model', { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 }) },
      observeCalls: calls,
    })
    const summary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-live', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.totalTokens, 34)
    assert.equal(summary.sessions[0]?.model, 'live-model')
    assert.equal(calls.length, 0)
  })

  test('C4c: legacy observation projection shape (projections.redlineTimeline) is accepted', async () => {
    const ctx = fakeCtx({
      observations: { 's-main': { legacy: true, timeline: timelineOf('m', { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 }) } },
      disposed: [],
    })
    const summary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.ok(summary !== undefined)
    assert.equal(summary.totalTokens, 8)
    assert.equal(summary.complete, true)
  })

  test('C5: completed runs are cached per ctx/run/state and different run/state never share data', async () => {
    const calls: string[] = []
    const timelines: Record<string, unknown> = {
      's-main': timelineOf('m', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }),
    }
    const ctx = fakeCtx({ timelines, observeCalls: calls, disposed: [] })
    const first = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.ok(first !== undefined)
    assert.equal(first.totalTokens, 1)
    assert.equal(calls.length, 1)
    // Same run/state: served from cache, timestamps unchanged even if the session map changes.
    timelines['s-main'] = timelineOf('m', { input: 99, output: 0, cacheRead: 0, cacheWrite: 0 })
    const cached = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.equal(cached?.totalTokens, 1)
    assert.equal(calls.length, 1)
    // Different runId or updatedAt -> a fresh read, not the cached summary.
    const nextRun = await completionSummaryOf({ state: completedState({ runId: 'run-2' }), rootSessionId: 's-main', ctx })
    assert.equal(nextRun?.totalTokens, 99)
    assert.equal(calls.length, 2)
    const nextUpdate = await completionSummaryOf({ state: completedState({ updatedAt: 6000, completedAt: 6000 }), rootSessionId: 's-main', ctx })
    assert.equal(nextUpdate?.totalTokens, 99)
    assert.equal(nextUpdate?.elapsedMs, 5000)
    assert.equal(calls.length, 3)
    // A second ctx has its own cache namespace.
    const otherCalls: string[] = []
    const other = fakeCtx({
      timelines: { 's-main': timelineOf('m', { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 }) },
      observeCalls: otherCalls, disposed: [],
    })
    const otherSummary = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx: other })
    assert.equal(otherSummary?.totalTokens, 5)
    assert.equal(otherCalls.length, 1)
  })

  test('C5b: an incomplete read is retried on the next poll instead of being cached forever', async () => {
    const calls: string[] = []
    let ready = false
    const ctx = {
      get(name: string): unknown {
        if (name !== 'sessionQuery') return undefined
        return {
          async observeSession(id: string) {
            calls.push(id)
            return {
              projections: { values: ready ? { redlineTimeline: timelineOf('m', { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 }) } : {} },
              dispose: () => {},
            }
          },
        }
      },
    }
    const first = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.equal(first?.complete, false)
    assert.equal(calls.length, 1)
    ready = true
    const second = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.equal(second?.complete, true)
    assert.equal(second?.totalTokens, 7)
    assert.equal(calls.length, 2, 'the incomplete result must not be served from cache')
    const third = await completionSummaryOf({ state: completedState(), rootSessionId: 's-main', ctx })
    assert.equal(third?.totalTokens, 7)
    assert.equal(calls.length, 2, 'the complete result is cached')
  })
})

describe('findSupervisorRun completion summary integration', () => {
  function meta(sessionId: string): RunMeta {
    return {
      version: GUARD_SCHEMA_VERSION, runId: 'r1', sessionId, epoch: 1, goalHash: 'h', phase: 'completed',
      setup: { goal: true, anchors: true, guard: true, firstMessage: true },
      mirror: { mode: 'off' }, createdAt: 1, updatedAt: 1,
    }
  }

  async function writeRun(cwd: string, state: GuardState, sessionId = 'sess-done'): Promise<void> {
    const dir = join(cwd, 'docs', 'guard', state.runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'tasks.json'), JSON.stringify(state), 'utf8')
    await writeFile(join(dir, 'run.json'), JSON.stringify(meta(sessionId)), 'utf8')
  }

  test('completed run with ctx carries completionSummary; without ctx / non-completed does not', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-completion-'))
    roots.push(cwd)
    await writeRun(cwd, completedState({ runId: 'r1' }), 'sess-done')
    const ctx = fakeCtx({
      observations: { 'sess-done': { timeline: timelineOf('m', { input: 11, output: 3, cacheRead: 5, cacheWrite: 2 }) } },
      disposed: [],
    })
    const legacyCall = await findSupervisorRun(cwd, 'sess-done')
    assert.equal(legacyCall?.status, 'completed')
    assert.equal('completionSummary' in (legacyCall as object), false, 'old callers keep the exact old key set')
    const withCtx = await findSupervisorRun(cwd, 'sess-done', undefined, undefined, ctx)
    assert.ok(withCtx?.completionSummary !== undefined)
    assert.equal(withCtx.completionSummary.complete, true)
    assert.equal(withCtx.completionSummary.totalTokens, 21)
    assert.equal(withCtx.completionSummary.elapsedMs, 4000)
    // Non-completed run: still no completionSummary even with ctx.
    await writeRun(cwd, completedState({ runId: 'r1', status: 'active', updatedAt: 6000 }), 'sess-active')
    const active = await findSupervisorRun(cwd, 'sess-active', undefined, undefined, ctx)
    assert.equal(active?.status, 'active')
    assert.equal('completionSummary' in (active as object), false)
  })
})

/**
 * W02 — structured DSH worktree host adaptation (`docs/23` §4.1/§4.2).
 *
 * The plugin must consume the host `worktrees` service through a structural
 * face only: no static import of the optional experimental package, no hard
 * `inject`, and a missing service degrades to `undefined` instead of throwing.
 * These specs pin the four-field payload validator, the `from` branch-name
 * guard, lease disposal on every path (including a throwing `events` getter),
 * and the projection-shaped `{ worktree, owned }` payload unwrap.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import {
  dshWorktreeServiceOf,
  isDshCreatedWorktree,
  isSafeBaseBranchRef,
  readSessionCreatedWorktrees,
  type DshCreatedWorktree,
  type DshWorktreeServiceFace,
} from '../../src/host/dsh-worktree'
import {
  GUARD_SCHEMA_VERSION,
  type GuardEvent,
  type GuardState,
  type RunMeta,
  type WorktreeMode,
} from '../../src/host/goal-supervisor/schema'
import {
  AnchorStoreError,
  anchorGoalHash,
  buildAnchorRecord,
  createRedlineAnchorStore,
  type AnchorRecordInput,
  type RedlineAnchorStore,
} from '../../src/host/redline-anchor-store'

const CREATED_RECORD = 'plugin:worktree/created'

const homes: string[] = []
afterEach(async () => {
  await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function createdWorktree(patch: Partial<DshCreatedWorktree> = {}): DshCreatedWorktree {
  return {
    path: '/repo/.agents/worktrees/guard-run-1',
    branch: 'guard/run-1',
    baseCommit: 'a1486e4a1486e4a1486e4a1486e4a1486e4a1486e4',
    repositoryRoot: '/repo',
    ...patch,
  }
}

interface QueryFace {
  get(name: string): unknown
}

function ctxOf(sessionQuery: unknown): QueryFace {
  return {
    get(name: string) {
      return name === 'sessionQuery' ? sessionQuery : undefined
    },
  }
}

function roundTrip<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T
}

// ── isSafeBaseBranchRef ─────────────────────────────────────────────────────

describe('isSafeBaseBranchRef (docs/23 §4.1)', () => {
  test('accepts ordinary local branch names', () => {
    for (const ref of ['dev', 'main', 'master', 'feature/x', 'release-1.2', 'a']) {
      assert.equal(isSafeBaseBranchRef(ref), true, 'expected ' + ref + ' to be accepted')
    }
  })

  test('rejects a leading dash, dots, spaces and .lock suffixes', () => {
    for (const ref of ['-evil', 'a..b', 'a b', 'foo.lock']) {
      assert.equal(isSafeBaseBranchRef(ref), false, 'expected ' + JSON.stringify(ref) + ' to be rejected')
    }
  })

  test('rejects the rest of the git ref-name hazards', () => {
    const invalid: unknown[] = [
      'a:b', 'a\\b', 'a@{1}', '/a', 'a/', '', 'a//b', 'a~1', 'a^1', '.hidden',
      'a/.hidden', '@', ' a', 'a ', 'a\tb', 'a\nb', 'a\u0000b', 'a\u007fb',
      'x'.repeat(121),
      undefined, null, 42, {}, [],
    ]
    for (const ref of invalid) {
      assert.equal(isSafeBaseBranchRef(ref), false, 'expected ' + JSON.stringify(ref) + ' to be rejected')
    }
  })

  // L1 收紧：`git check-ref-format` 还禁 `?` `*` `[`、段尾 `.` 与**任意段**的 `.lock` 后缀。
  // 放行它们等于把一个 git 会拒绝（或按 glob 解释）的 ref 交给 `worktree add`。
  test('rejects glob characters, a trailing dot segment and any .lock segment', () => {
    const invalid = ['a?b', 'a*b', 'a[b', 'a.', 'x.lock/y', 'a/b.lock', 'feature/.', 'a./b']
    for (const ref of invalid) {
      assert.equal(isSafeBaseBranchRef(ref), false, 'expected ' + JSON.stringify(ref) + ' to be rejected')
    }
    // …while an ordinary version-ish name stays accepted: the dot rule is about the
    // SEGMENT ending in `.`, not about dots appearing in the name at all.
    for (const ref of ['release-1.2', 'feature/x', 'v1.2.3']) {
      assert.equal(isSafeBaseBranchRef(ref), true, 'expected ' + JSON.stringify(ref) + ' to be accepted')
    }
  })

  test('accepts exactly 120 characters and rejects 121', () => {
    assert.equal(isSafeBaseBranchRef('a'.repeat(120)), true)
    assert.equal(isSafeBaseBranchRef('a'.repeat(121)), false)
  })
})

// ── isDshCreatedWorktree ────────────────────────────────────────────────────

describe('isDshCreatedWorktree', () => {
  test('requires four non-empty string fields and ignores extra ones', () => {
    assert.equal(isDshCreatedWorktree(createdWorktree()), true)
    assert.equal(isDshCreatedWorktree({ ...createdWorktree(), owned: true }), true)
    for (const key of ['path', 'branch', 'baseCommit', 'repositoryRoot'] as const) {
      assert.equal(isDshCreatedWorktree({ ...createdWorktree(), [key]: '' }), false, key + ' empty')
      assert.equal(isDshCreatedWorktree({ ...createdWorktree(), [key]: 7 }), false, key + ' wrong type')
    }
    for (const value of [null, undefined, 'x', 7, [], {}]) {
      assert.equal(isDshCreatedWorktree(value), false)
    }
  })
})

// ── dshWorktreeServiceOf ────────────────────────────────────────────────────

describe('dshWorktreeServiceOf (optional host service)', () => {
  const face: DshWorktreeServiceFace = {
    async create() { return createdWorktree() },
  }

  test('returns the face when ctx exposes a worktrees service with create()', () => {
    const ctx = {
      get(name: string) {
        return name === 'worktrees' ? face : undefined
      },
    }
    assert.equal(dshWorktreeServiceOf(ctx), face)
  })

  test('reads ctx.get with ctx as its receiver', () => {
    const ctx = {
      serviceName: 'worktrees',
      get(this: { serviceName: string }, name: string) {
        return name === this.serviceName ? face : undefined
      },
    }
    assert.equal(dshWorktreeServiceOf(ctx), face)
  })

  test('returns undefined (never throws) when the worktrees service is missing', () => {
    assert.equal(dshWorktreeServiceOf(ctxOf(undefined)), undefined)
    assert.equal(dshWorktreeServiceOf({}), undefined)
    assert.equal(dshWorktreeServiceOf(null), undefined)
    assert.equal(dshWorktreeServiceOf(undefined), undefined)
    assert.equal(dshWorktreeServiceOf({ get: () => ({}) }), undefined)
    assert.equal(dshWorktreeServiceOf({ get: () => ({ create: 'not-a-function' }) }), undefined)
  })

  test('returns undefined when ctx.get itself throws', () => {
    const ctx = {
      get() { throw new Error('service registry is unavailable') },
    }
    assert.equal(dshWorktreeServiceOf(ctx), undefined)
  })
})

// ── readSessionCreatedWorktrees ─────────────────────────────────────────────

interface DisposeCounter {
  disposed: number
}

function observationOf(events: unknown, counter: DisposeCounter): Record<PropertyKey, unknown> {
  return {
    events,
    [Symbol.dispose]() { counter.disposed += 1 },
  }
}

function ctxWithObserve(observeSession: (sessionId: string, options?: unknown) => Promise<unknown>): QueryFace {
  return ctxOf({ observeSession })
}

describe('readSessionCreatedWorktrees', () => {
  test('reads plugin:worktree/created records and releases the lease once', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const created = createdWorktree()
    const calls: { sessionId: string; options: unknown }[] = []
    const ctx = ctxWithObserve(async (sessionId, options) => {
      calls.push({ sessionId, options })
      return observationOf([
        { ignorable: true, type: CREATED_RECORD, data: created },
        { ignorable: false, type: CREATED_RECORD, data: createdWorktree({ path: '/ignored' }) },
        { ignorable: true, type: 'plugin:worktree/entered', data: createdWorktree({ path: '/entered' }) },
        { ignorable: true, type: 'run.created', data: {} },
      ], counter)
    })

    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-1'), [created])
    assert.deepEqual(calls, [{ sessionId: 'session-1', options: { projectionMode: 'all' } }])
    assert.equal(counter.disposed, 1)
  })

  test('unwraps the projection shape { worktree, owned } instead of discarding it', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const created = createdWorktree()
    const ctx = ctxWithObserve(async () => observationOf([
      { ignorable: true, type: CREATED_RECORD, data: { worktree: created, owned: true } },
      { ignorable: true, type: CREATED_RECORD, data: { worktree: createdWorktree({ path: '/inherited' }), owned: false } },
    ], counter))

    const result = await readSessionCreatedWorktrees(ctx, 'session-projection')
    assert.equal(result.length, 2)
    assert.deepEqual(result[0], created)
    assert.equal(result[1]?.path, '/inherited')
    assert.equal(counter.disposed, 1)
  })

  // L2：投影已经把同一批记录算好了（`projectionMode: 'all'`），再扫一遍原始事件是
  // 白算一次；更糟的是，只读事件的实现对"只有投影"的观测恒返回 `[]`，让幂等探测
  // 退化成"再建一棵树"。
  test('reads the worktree projection when the observation carries no events at all', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const created = createdWorktree()
    const ctx = ctxWithObserve(async () => ({
      projections: { worktree: [{ worktree: created, owned: true }] },
      [Symbol.dispose]() { counter.disposed += 1 },
    }))

    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-only-projection'), [created])
    assert.equal(counter.disposed, 1, 'the lease is still released exactly once')
  })

  test('skips malformed payloads instead of returning partial records', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const ctx = ctxWithObserve(async () => observationOf([
      { ignorable: true, type: CREATED_RECORD, data: { path: '/only-path' } },
      { ignorable: true, type: CREATED_RECORD, data: { worktree: { path: '' }, owned: true } },
      { ignorable: true, type: CREATED_RECORD, data: null },
    ], counter))

    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-bad'), [])
    assert.equal(counter.disposed, 1)
  })

  test('returns [] without throwing when sessionQuery is missing', async () => {
    assert.deepEqual(await readSessionCreatedWorktrees(ctxOf(undefined), 'session-1'), [])
    assert.deepEqual(await readSessionCreatedWorktrees({}, 'session-1'), [])
    assert.deepEqual(await readSessionCreatedWorktrees(null, 'session-1'), [])
    assert.deepEqual(await readSessionCreatedWorktrees(ctxOf({}), 'session-1'), [])
  })

  test('returns [] when observeSession throws', async () => {
    const ctx = ctxWithObserve(async () => { throw new Error('observation failed') })
    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-1'), [])
  })

  test('returns [] when the observation carries a non-array events value', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const ctx = ctxWithObserve(async () => observationOf({ not: 'events' }, counter))
    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-1'), [])
    assert.equal(counter.disposed, 1)
  })

  test('still disposes the lease when the events getter throws', async () => {
    const counter: DisposeCounter = { disposed: 0 }
    const ctx = ctxWithObserve(async () => ({
      get events(): unknown { throw new Error('events exploded') },
      [Symbol.dispose]() { counter.disposed += 1 },
    }))

    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-1'), [])
    assert.equal(counter.disposed, 1)
  })

  test('a throwing disposer never turns a successful read into a rejection', async () => {
    const created = createdWorktree()
    const ctx = ctxWithObserve(async () => ({
      events: [{ ignorable: true, type: CREATED_RECORD, data: created }],
      [Symbol.dispose]() { throw new Error('dispose failed') },
    }))

    assert.deepEqual(await readSessionCreatedWorktrees(ctx, 'session-1'), [created])
  })

  test('a blank session id reads nothing and never observes', async () => {
    let observed = 0
    const ctx = ctxWithObserve(async () => { observed += 1; return observationOf([], { disposed: 0 }) })
    assert.deepEqual(await readSessionCreatedWorktrees(ctx, ''), [])
    assert.equal(observed, 0)
  })
})

// ── zero hard dependency ────────────────────────────────────────────────────

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function sourceFiles(dir: string): Promise<string[]> {
  const found: string[] = []
  let entries: Dirent[] = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      found.push(...await sourceFiles(full))
      continue
    }
    if (/\.tsx?$/.test(entry.name)) found.push(full)
  }
  return found
}

describe('optional host dependency boundary', () => {
  test('no file under src/ imports the experimental worktree package', async () => {
    const files = await sourceFiles(join(REPO_ROOT, 'src'))
    assert.ok(files.length > 0, 'the static scan must actually read the source tree')
    const literal = ['@deepseek-ai', 'dsh-experimental', 'worktree'].join('-')
    const offenders: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      if (text.includes(literal)) offenders.push(file.slice(REPO_ROOT.length + 1))
    }
    assert.deepEqual(offenders, [])
  })
})

// ── schema compatibility extensions ─────────────────────────────────────────

describe('guard schema worktree extensions (docs/23 §4.2)', () => {
  const legacyState: GuardState = {
    version: GUARD_SCHEMA_VERSION,
    runId: 'run-legacy',
    goal: 'legacy goal',
    acceptance: 'legacy acceptance',
    discipline: 'legacy discipline',
    goalHash: 'legacy-goal-hash',
    tasks: [],
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: true, path: '/repo/.guard/worktrees/run-legacy', branch: 'guard/run-legacy' },
    milestoneEvery: 1,
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  }

  const legacyMeta: RunMeta = {
    version: GUARD_SCHEMA_VERSION,
    runId: 'run-legacy',
    epoch: 1,
    goalHash: 'legacy-goal-hash',
    phase: 'ready',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true },
    mirror: { mode: 'off' },
    createdAt: 1,
    updatedAt: 2,
  }

  test('a legacy tasks.json without mode/pending/from/merged still reads', () => {
    const state = roundTrip<GuardState>(legacyState)
    assert.equal(state.worktree.enabled, true)
    assert.equal(state.worktree.path, '/repo/.guard/worktrees/run-legacy')
    assert.equal(state.worktree.branch, 'guard/run-legacy')
    assert.equal(state.worktree.mode, undefined)
    assert.equal(state.worktree.pending, undefined)
    assert.equal(state.worktree.from, undefined)
    assert.equal(state.worktree.baseCommit, undefined)
    assert.equal(state.worktree.repositoryRoot, undefined)
    assert.equal(state.merged, undefined)
  })

  test('a legacy run.json without worktreeMode/sourceWorkspace still reads', () => {
    const meta = roundTrip<RunMeta>(legacyMeta)
    assert.equal(meta.worktreeMode, undefined)
    assert.equal(meta.worktreePending, undefined)
    assert.equal(meta.sourceWorkspace, undefined)
    assert.equal(meta.setup.worktree, undefined)
    assert.equal(meta.setup.failedStep, undefined)
  })

  test('the new dsh-mode ledger shape round-trips through JSON unchanged', () => {
    const mode: WorktreeMode = 'dsh'
    const state: GuardState = {
      ...legacyState,
      worktree: {
        enabled: true,
        mode,
        pending: false,
        path: '/repo/.agents/worktrees/guard-run-1',
        branch: 'guard/run-1',
        from: 'dev',
        baseCommit: 'a1486e4',
        repositoryRoot: '/repo',
      },
      merged: {
        from: 'guard/run-1',
        fromSha: 'from-sha',
        to: 'dev',
        toSha: 'to-sha',
        mergeSha: 'merge-sha',
        at: 1_700_000_000_000,
        targetWorktreePath: '/repo/.agents/worktrees/guard-run-1',
      },
    }
    const parsed = roundTrip<GuardState>(state)
    assert.deepEqual(parsed.worktree, state.worktree)
    assert.deepEqual(parsed.merged, state.merged)
  })

  test('run.json carries the delayed-creation fields and the worktree failed step', () => {
    const meta: RunMeta = {
      ...legacyMeta,
      worktreeMode: 'dsh',
      worktreePending: true,
      sourceWorkspace: '/repo',
      phase: 'setup-failed',
      setup: { goal: true, anchors: false, guard: false, firstMessage: false, worktree: true, failedStep: 'worktree', errorMessage: 'create failed' },
    }
    const parsed = roundTrip<RunMeta>(meta)
    assert.equal(parsed.worktreeMode, 'dsh')
    assert.equal(parsed.worktreePending, true)
    assert.equal(parsed.sourceWorkspace, '/repo')
    assert.equal(parsed.setup.worktree, true)
    assert.equal(parsed.setup.failedStep, 'worktree')
  })

  test('state.jsonl accepts worktree.created and run.merged events', () => {
    const created: GuardEvent = {
      type: 'worktree.created',
      at: 1,
      mode: 'dsh',
      path: '/repo/.agents/worktrees/guard-run-1',
      branch: 'guard/run-1',
      baseCommit: 'a1486e4',
      repositoryRoot: '/repo',
    }
    const merged: GuardEvent = {
      type: 'run.merged',
      at: 2,
      from: 'guard/run-1',
      fromSha: 'from-sha',
      to: 'dev',
      toSha: 'to-sha',
      mergeSha: 'merge-sha',
      targetWorktreePath: '/repo/.agents/worktrees/guard-run-1',
    }
    assert.deepEqual(roundTrip<GuardEvent>(created), created)
    assert.deepEqual(roundTrip<GuardEvent>(merged), merged)
  })
})

// ── L1 rule card extension ──────────────────────────────────────────────────

interface AnchorHarness {
  readonly dir: string
  readonly store: RedlineAnchorStore
}

async function anchorHarness(): Promise<AnchorHarness> {
  const home = await mkdtemp(join(tmpdir(), 'redline-anchor-worktree-'))
  homes.push(home)
  const ctx = {
    get(name: string) {
      return name === 'dshHomePath' ? (...segments: string[]) => join(home, ...segments) : undefined
    },
  }
  return { dir: join(home, 'dsh-context-redline', 'anchors'), store: createRedlineAnchorStore(ctx) }
}

function anchorInput(patch: Partial<AnchorRecordInput> = {}): AnchorRecordInput {
  return {
    sessionId: 'session-worktree-1',
    goal: 'ship the frozen goal',
    acceptance: 'pnpm test is green',
    discipline: 'never rewrite the goal',
    cwd: '/workspace/project',
    now: 1_700_000_000_000,
    ...patch,
  }
}

/** A card written by a build that knew nothing about worktrees. */
function legacyCardJson(sessionId: string): string {
  const goal = 'legacy goal'
  const acceptance = 'legacy acceptance'
  const discipline = 'legacy discipline'
  return JSON.stringify({
    version: 1,
    sessionId,
    guardTier: 'side-eval',
    goal,
    acceptance,
    discipline,
    goalHash: anchorGoalHash({ goal, acceptance, discipline }),
    cwd: '/workspace/project',
    sideEvalConfig: {
      enabled: true,
      everySteps: 6,
      cooldownMs: 45_000,
      idleTimeoutMs: 20_000,
      totalTimeoutMs: 45_000,
    },
    createdAt: 1,
    updatedAt: 2,
  }, null, 2) + '\n'
}

describe('L1 rule card worktree fields (docs/23 §4.2.5)', () => {
  test('a legacy card without worktreeBranch/repositoryRoot still reads', async () => {
    const { dir, store } = await anchorHarness()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session-legacy.json'), legacyCardJson('session-legacy'), 'utf8')

    const card = await store.read('session-legacy')
    assert.notEqual(card, null)
    assert.equal(card?.goal, 'legacy goal')
    assert.equal(card?.worktreeBranch, undefined)
    assert.equal(card?.repositoryRoot, undefined)
  })

  test('a new card keeps worktreeBranch and repositoryRoot through write and read', async () => {
    const { store } = await anchorHarness()
    const record = buildAnchorRecord(anchorInput({
      worktreeBranch: 'guard/abc123',
      repositoryRoot: '/abs/path',
    }))
    assert.equal(record.worktreeBranch, 'guard/abc123')
    assert.equal(record.repositoryRoot, '/abs/path')

    const written = await store.write(record)
    assert.equal(written.persisted, true)
    const card = await store.read('session-worktree-1')
    assert.deepEqual(card, record)
    assert.equal(card?.worktreeBranch, 'guard/abc123')
    assert.equal(card?.repositoryRoot, '/abs/path')
  })

  test('a card without the new fields keeps the legacy key set on disk', async () => {
    const { dir, store } = await anchorHarness()
    const record = buildAnchorRecord(anchorInput())
    await store.write(record)
    const raw = JSON.parse(await readFile(join(dir, 'session-worktree-1.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(raw), [
      'version', 'sessionId', 'guardTier', 'goal', 'acceptance', 'discipline',
      'goalHash', 'cwd', 'sideEvalConfig', 'createdAt', 'updatedAt',
    ])
  })

  test('a relative repositoryRoot is rejected instead of persisted', async () => {
    for (const repositoryRoot of ['relative/path', './relative', '', ' /abs/path']) {
      assert.throws(
        () => buildAnchorRecord(anchorInput({ repositoryRoot })),
        (error: unknown) => error instanceof AnchorStoreError && error.code === 'schema',
        'expected ' + JSON.stringify(repositoryRoot) + ' to be rejected',
      )
    }
  })

  test('an unsafe worktreeBranch is rejected', async () => {
    const invalid: unknown[] = ['', '   ', ' guard/abc', '/abs/branch', 'a\u0000b', 'a\u007fb', 7]
    for (const worktreeBranch of invalid) {
      assert.throws(
        () => buildAnchorRecord(anchorInput({ worktreeBranch: worktreeBranch as string })),
        (error: unknown) => error instanceof AnchorStoreError && error.code === 'schema',
        'expected ' + JSON.stringify(worktreeBranch) + ' to be rejected',
      )
    }
  })

  test('a tampered card with a relative repositoryRoot is refused on write', async () => {
    const { dir, store } = await anchorHarness()
    const record = buildAnchorRecord(anchorInput({ repositoryRoot: '/abs/path' }))
    await store.write(record)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session-worktree-1.json'), JSON.stringify({ ...record, repositoryRoot: 'relative/path' }), 'utf8')

    await assert.rejects(
      store.read('session-worktree-1'),
      (error: unknown) => error instanceof AnchorStoreError && error.code === 'schema',
    )
  })
})

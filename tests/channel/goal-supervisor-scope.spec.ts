import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { captureBlockedPatch } from '../../src/host/goal-supervisor/patch'
import {
  AUTO_TEST_SCOPE_LIMIT, applyAutoTestScope, classifyScopeRequest, decideAutoTestScope, isBroadScopePath,
  isExistingSpecPath, isSafeScopePath, isSensitivePath, normalizeScopePath, processScopeRequests, writeAutoTestScopeAudit,
} from '../../src/host/goal-supervisor/scope'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-scope-'))
  roots.push(root)
  return root
}

async function prepared(cwd: string, scope: string[]): Promise<{ store: GuardStore; state: GuardState }> {
  const runId = (await prepareGuardRun(cwd, {
    goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
    scopes: { T1: scope },
  })).runId
  const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
  const state = await store.readState()
  assert.ok(state !== null)
  return { store, state }
}

async function request(cwd: string, runId: string, id: string, paths: string[]): Promise<void> {
  await mkdir(join(cwd, 'docs', 'guard', runId, 'requests'), { recursive: true })
  await writeFile(join(cwd, 'docs', 'guard', runId, 'requests', `scope-T1-${id}.json`), JSON.stringify({
    version: 1, id, taskId: 'T1', requestedBy: 'main', reason: 'need types',
    addedPaths: paths, evidenceIds: [], requiresHuman: false, status: 'pending', createdAt: 1,
  }), 'utf8')
}

describe('goal-supervisor scope changes', () => {
  test('a normal business path is approved automatically', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    await request(cwd, state.runId, 'r1', ['src/b.ts'])
    const outcome = await processScopeRequests(store, state, state.tasks[0]!)
    assert.equal(outcome.pending.length, 0)
    assert.equal(outcome.approved.length, 1)
    assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts', 'src/b.ts'])
    assert.equal(outcome.state.tasks[0]?.scopeApprovedCount, 1)
    assert.equal(outcome.events[0]?.type, 'scope.approved')
    const saved = JSON.parse(await readFile(join(cwd, 'docs', 'guard', state.runId, 'requests', 'scope-T1-r1.json'), 'utf8')) as { status: string }
    assert.equal(saved.status, 'approved')
  })

  test('sensitive paths wait for a human', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    await request(cwd, state.runId, 'r2', ['.github/workflows/ci.yml'])
    const outcome = await processScopeRequests(store, state, state.tasks[0]!)
    assert.equal(outcome.approved.length, 0)
    assert.equal(outcome.pending.length, 1)
    assert.equal(outcome.pending[0]?.requiresHuman, true)
    assert.equal(outcome.events[0]?.type, 'scope.request')
    assert.ok(isSensitivePath('.github/workflows/ci.yml'))
    assert.ok(!isSensitivePath('src/b.ts'))
  })

  test('more than three expansions wait for a human', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    const task = { ...state.tasks[0]!, scopeApprovedCount: 3 }
    const withCount = { ...state, tasks: [task] }
    await request(cwd, state.runId, 'r3', ['src/c.ts'])
    const outcome = await processScopeRequests(store, withCount, task)
    assert.equal(outcome.pending.length, 1)
    assert.equal(outcome.approved.length, 0)
  })
})

describe('goal-supervisor test-only automatic scope (G2)', () => {
  /** A git workspace whose base commit already contains one unit-test file. */
  async function specWorkspace(): Promise<{ cwd: string; base: string }> {
    const cwd = await workspace()
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await mkdir(join(cwd, 'tests'), { recursive: true })
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// base\n')
    await writeFile(join(cwd, 'tests', 'linked.spec.ts'), '// base\n')
    await writeFile(join(cwd, 'src.ts'), 'base\n')
    await run('git', ['add', '.'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    return { cwd, base }
  }

  function task(overrides: Partial<NonNullable<GuardState['tasks'][number]>> = {}): NonNullable<GuardState['tasks'][number]> {
    return {
      id: 'T1', title: 't', status: 'IN_PROGRESS', scope: ['src.ts'], dependsOn: [],
      acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [],
      scopeApprovedCount: 0, baselineDirty: {},
      ...overrides,
    }
  }

  test('an existing tests/ spec is the only shape the rule accepts', async () => {
    const { cwd, base } = await specWorkspace()
    assert.ok(isExistingSpecPath('tests/existing.spec.ts'))
    assert.ok(isExistingSpecPath('tests/unit/a.test.tsx'))
    assert.ok(!isExistingSpecPath('src/existing.spec.ts'))
    assert.ok(!isExistingSpecPath('tests/new.spec.ts.bak'))
    assert.ok(!isExistingSpecPath('tests/fixtures/data.json'))
    assert.ok(!isExistingSpecPath('tests/../src/existing.spec.ts'), 'a .. segment is never an existing test')
    const decision = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/existing.spec.ts'],
      baseCommit: base, probesAllPass: true,
    })
    assert.equal(decision.ok, true, decision.ok ? '' : decision.reason)
    if (!decision.ok) return
    assert.deepEqual(decision.paths, ['tests/existing.spec.ts'])
    assert.equal(decision.index, 1)
  })

  test('src/, config, docs and NEW test files stay hard-blocked', async () => {
    const { cwd, base } = await specWorkspace()
    for (const path of ['src.ts', 'package.json', 'docs/12-user-guide.md', 'tests/new.spec.ts']) {
      const decision = await decideAutoTestScope({
        cwd, task: task(), tasks: [task()], paths: [path], baseCommit: base, probesAllPass: true,
      })
      assert.equal(decision.ok, false, `${path} must never be auto-approved`)
    }
  })

  test('deleting an existing test is not an adaptation either', async () => {
    const { cwd, base } = await specWorkspace()
    await rm(join(cwd, 'tests', 'existing.spec.ts'))
    const decision = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/existing.spec.ts'], baseCommit: base, probesAllPass: true,
    })
    assert.equal(decision.ok, false)
    if (decision.ok) return
    assert.match(decision.reason, /已被删除/)
  })

  test('a symlinked spec and a dot-dot path stay blocked', async () => {
    const { cwd, base } = await specWorkspace()
    await rm(join(cwd, 'tests', 'linked.spec.ts'))
    await symlink(join(cwd, 'src.ts'), join(cwd, 'tests', 'linked.spec.ts'))
    const linked = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/linked.spec.ts'], baseCommit: base, probesAllPass: true,
    })
    assert.equal(linked.ok, false)
    if (linked.ok) return
    assert.match(linked.reason, /已被删除/)
    const dotdot = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/../src.ts'], baseCommit: base, probesAllPass: true,
    })
    assert.equal(dotdot.ok, false)
    if (dotdot.ok) return
    assert.match(dotdot.reason, /安全的相对路径/)
  })

  test('a path inside another task scope is never auto-approved', async () => {
    const { cwd, base } = await specWorkspace()
    const other = task({ id: 'T2', status: 'TODO', scope: ['tests/existing.spec.ts'] })
    const decision = await decideAutoTestScope({
      cwd, task: task(), tasks: [task(), other], paths: ['tests/existing.spec.ts'],
      baseCommit: base, probesAllPass: true,
    })
    assert.equal(decision.ok, false)
    if (decision.ok) return
    assert.match(decision.reason, /T2/)
  })

  test('a red probe or an exhausted automatic budget refuses the adaptation', async () => {
    const { cwd, base } = await specWorkspace()
    const red = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/existing.spec.ts'],
      baseCommit: base, probesAllPass: false,
    })
    assert.equal(red.ok, false)
    const capped = await decideAutoTestScope({
      cwd,
      task: task({ autoScopeApprovedCount: AUTO_TEST_SCOPE_LIMIT }),
      tasks: [task({ autoScopeApprovedCount: AUTO_TEST_SCOPE_LIMIT })],
      paths: ['tests/existing.spec.ts'], baseCommit: base, probesAllPass: true,
    })
    assert.equal(capped.ok, false)
    // No base commit = no proof the file is existing, so no automatic grant.
    const noBase = await decideAutoTestScope({
      cwd, task: task(), tasks: [task()], paths: ['tests/existing.spec.ts'], probesAllPass: true,
    })
    assert.equal(noBase.ok, false)
  })

  test('the approved record is persisted and the scope is applied to the ledger row', async () => {
    const { cwd, base } = await specWorkspace()
    const { store, state } = await prepared(cwd, ['src.ts'])
    const decision = await decideAutoTestScope({
      cwd, task: { ...state.tasks[0]!, baseCommit: base }, tasks: state.tasks,
      paths: ['tests/existing.spec.ts'], baseCommit: base, probesAllPass: true,
    })
    assert.equal(decision.ok, true)
    if (!decision.ok) return
    const request = await writeAutoTestScopeAudit(store, 'T1', decision)
    assert.equal(request.status, 'approved')
    assert.equal(request.decidedBy, 'auto')
    assert.match(request.decisionNote ?? '', /探针全过/)
    const saved = JSON.parse(await readFile(join(store.root, 'requests', 'scope-auto-T1-1.json'), 'utf8')) as
      { status: string; decidedBy: string; addedPaths: string[] }
    assert.equal(saved.status, 'approved')
    assert.equal(saved.decidedBy, 'auto')
    assert.deepEqual(saved.addedPaths, ['tests/existing.spec.ts'])
    const applied = applyAutoTestScope(state, 'T1', decision)
    assert.deepEqual(applied.tasks[0]?.scope, ['src.ts', 'tests/existing.spec.ts'])
    assert.equal(applied.tasks[0]?.autoScopeApprovedCount, 1)
    // The human-review budget is untouched by an automatic adaptation.
    assert.equal(applied.tasks[0]?.scopeApprovedCount, 0)
  })
})

describe('goal-supervisor blocked patch', () => {
  test('captures tracked and untracked changes without clearing the worktree', async () => {
    const cwd = await workspace()
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await writeFile(join(cwd, 'a.ts'), 'one')
    await run('git', ['add', '.'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    await writeFile(join(cwd, 'a.ts'), 'two')
    await writeFile(join(cwd, 'b.ts'), 'new')

    const runId = (await prepareGuardRun(cwd, { goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | t | e' })).runId
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const capture = await captureBlockedPatch(cwd, store, 'T1', ['a.ts', 'b.ts'], 1)
    assert.ok(capture !== null)
    assert.deepEqual([...capture.coveredPaths].sort(), ['a.ts', 'b.ts'])
    const text = await readFile(capture.path, 'utf8')
    assert.match(text, /a\.ts/)
    assert.match(text, /b\.ts/)
    const status = await run('git', ['status', '--porcelain'], { cwd })
    assert.match(status.stdout, /M a\.ts/)
    assert.match(status.stdout, /\?\? b\.ts/)
  })

  test('a STAGED change is captured too, not reported as an empty patch', async () => {
    const cwd = await workspace()
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await writeFile(join(cwd, 'a.ts'), 'base')
    await run('git', ['add', '.'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    await writeFile(join(cwd, 'a.ts'), 'staged edit')
    await writeFile(join(cwd, 'brandnew.ts'), 'staged new file')
    // A subagent ran `git add`: `git diff` alone is empty, and the old capture
    // returned null — the rollback then reset these paths with no backup at all.
    await run('git', ['add', 'a.ts', 'brandnew.ts'], { cwd })

    const runId = (await prepareGuardRun(cwd, { goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | t | e' })).runId
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const capture = await captureBlockedPatch(cwd, store, 'T1', ['a.ts', 'brandnew.ts'], 2)
    assert.ok(capture !== null, 'staged work must be backed up before it is cleared')
    const text = await readFile(capture.path, 'utf8')
    assert.match(text, /staged edit/)
    assert.match(text, /staged new file/)
    // The capture restores the caller's index exactly: still staged afterwards.
    const status = await run('git', ['status', '--porcelain'], { cwd })
    assert.match(status.stdout, /^A  brandnew\.ts$/m)
  })

  test('a request id that is a path fragment is ignored, never used as a file name', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    const requests = join(cwd, 'docs', 'guard', state.runId, 'requests')
    await mkdir(requests, { recursive: true })
    await writeFile(join(requests, 'evil.json'), JSON.stringify({
      version: 1, id: '../../tasks', taskId: 'T1', requestedBy: 'main', reason: 'x',
      addedPaths: ['src/b.ts'], evidenceIds: [], requiresHuman: false, status: 'pending', createdAt: 1,
    }), 'utf8')
    const before = await readFile(join(cwd, 'docs', 'guard', state.runId, 'tasks.json'), 'utf8')
    const outcome = await processScopeRequests(store, state, state.tasks[0]!)
    assert.deepEqual(outcome.approved, [])
    assert.deepEqual(outcome.pending, [])
    assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts'])
    // The ledger is byte-identical: nothing was written through the traversal.
    assert.equal(await readFile(join(cwd, 'docs', 'guard', state.runId, 'tasks.json'), 'utf8'), before)
  })

  test('a path with .. or an absolute path is ignored', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    await request(cwd, state.runId, 'r1', ['../outside.ts'])
    const traversal = await processScopeRequests(store, state, state.tasks[0]!)
    assert.deepEqual(traversal.approved, [])
    await request(cwd, state.runId, 'r2', ['/etc/passwd'])
    const absolute = await processScopeRequests(store, traversal.state, traversal.state.tasks[0]!)
    assert.deepEqual(absolute.approved, [])
    assert.deepEqual(absolute.state.tasks[0]?.scope, ['src/a.ts'])
  })

  test('a wildcard that would grant the whole workspace needs a human', async () => {
    const cwd = await workspace()
    // `'.'` and `'/'` fold to "no scope" and are refused outright by
    // `isSafeScopePath` (see the root-path hardening tests below), so the parkable
    // shapes are the explicit wildcards.
    for (const addedPaths of [['**'], ['*'], ['**/*.ts']]) {
      const { store, state } = await prepared(cwd, ['src/a.ts'])
      await request(cwd, state.runId, 'wide', addedPaths)
      const outcome = await processScopeRequests(store, state, state.tasks[0]!)
      assert.deepEqual(outcome.approved, [], `${addedPaths.join(',')} must not be auto-approved`)
      assert.equal(outcome.pending.length, 1)
      assert.match(outcome.pending[0]?.decisionNote ?? '', /人工批准/)
      assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts'])
    }
  })

  test('an approval is written back to the file it came from, not a new name', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    const requests = join(cwd, 'docs', 'guard', state.runId, 'requests')
    await mkdir(requests, { recursive: true })
    await writeFile(join(requests, 'custom-name.json'), JSON.stringify({
      version: 1, id: 'r9', taskId: 'T1', requestedBy: 'main', reason: 'x',
      addedPaths: ['src/b.ts'], evidenceIds: [], requiresHuman: false, status: 'pending', createdAt: 1,
    }), 'utf8')
    const outcome = await processScopeRequests(store, state, state.tasks[0]!)
    assert.equal(outcome.approved.length, 1)
    assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts', 'src/b.ts'])
    const names = await readdir(requests)
    assert.deepEqual(names, ['custom-name.json'], 'no duplicate request file is created')
    const stored = JSON.parse(await readFile(join(requests, 'custom-name.json'), 'utf8')) as { status: string }
    assert.equal(stored.status, 'approved')
  })

  test('a patch capture survives a deleted path and keeps the human index intact', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
    })).runId
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await writeFile(join(cwd, 'keep.ts'), 'keep')
    await writeFile(join(cwd, 'gone.ts'), 'gone')
    await run('git', ['add', 'keep.ts', 'gone.ts'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    await run('git', ['rm', '--quiet', 'gone.ts'], { cwd })
    // The human staged work of their own before the audit ran.
    await writeFile(join(cwd, 'keep.ts'), 'staged by human')
    await run('git', ['add', 'keep.ts'], { cwd })

    await writeFile(join(cwd, 'new.ts'), 'brand new')
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const capture = await captureBlockedPatch(cwd, store, 'T1', ['gone.ts', 'new.ts'], 1)
    assert.ok(capture !== null, 'the deletion does not abort the capture of the new file')
    assert.deepEqual([...capture.coveredPaths].sort(), ['gone.ts', 'new.ts'], 'a tracked deletion is covered by the diff')
    const text = await readFile(capture.path, 'utf8')
    assert.match(text, /new\.ts/)
    // The human's staged content is untouched.
    const staged = await run('git', ['diff', '--cached', '--name-only'], { cwd })
    assert.match(staged.stdout, /keep\.ts/)
  })

  // Round-11 P2-1: `core.quotepath` (git's default) escapes a non-ASCII path as
  // octal, so the staged-name list never matched `中文.ts`. The capture then ran
  // `git add -N` on the human's staged file and the cleanup `git reset --` unstaged
  // it: their work silently disappeared from the index.
  test('a staged filename with non-ASCII characters keeps its staged content', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
    })).runId
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await writeFile(join(cwd, 'keep.ts'), 'keep')
    await run('git', ['add', 'keep.ts'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    await writeFile(join(cwd, '中文.ts'), 'staged by human')
    await run('git', ['add', '中文.ts'], { cwd })
    await writeFile(join(cwd, 'new.ts'), 'brand new')
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    // The task's own dirty set includes the staged Chinese file, exactly what the
    // audit passes into the capture.
    const capture = await captureBlockedPatch(cwd, store, 'T1', ['中文.ts', 'new.ts'], 1)
    assert.ok(capture !== null)
    const staged = await run('git', ['diff', '--cached', '--name-only', '-z'], { cwd })
    assert.ok(staged.stdout.split('\u0000').includes('中文.ts'), `the human staged work survives: ${JSON.stringify(staged.stdout)}`)
    const diff = await run('git', ['diff', '--cached', '--', '中文.ts'], { cwd })
    assert.match(diff.stdout, /staged by human/, 'its content is still the staged version')
  })

  // Round-12 P1-2: `existing()` used `access()`/`stat()`, which FOLLOW a symlink:
  // a dangling one reads as missing, so the patch never contained it while the
  // rollback still deleted it — the failure text then claimed a backup that did
  // not hold the path. `lstat` keeps the link and the diff records its target.
  test('a dangling symlink is captured in the patch, not silently skipped', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
    })).runId
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'g@test'], { cwd })
    await run('git', ['config', 'user.name', 'g'], { cwd })
    await writeFile(join(cwd, 'keep.ts'), 'keep')
    await run('git', ['add', 'keep.ts'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    // HEAD has no f.ts, and the link target does not exist either.
    await symlink('/nonexistent/guard-target', join(cwd, 'f.ts'))
    await writeFile(join(cwd, 'other.ts'), 'unrelated dirty file')

    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const capture = await captureBlockedPatch(cwd, store, 'T1', ['f.ts', 'other.ts'], 1)
    assert.ok(capture !== null, 'a dangling symlink must not abort the capture')
    assert.equal(capture.coveredPaths.has('f.ts'), true, 'the link itself is covered')
    assert.equal(capture.coveredPaths.has('other.ts'), true)
    const text = await readFile(capture.path, 'utf8')
    assert.match(text, /f\.ts/)
    assert.match(text, /\/nonexistent\/guard-target/, 'the patch records the link target')
  })

  test('a top-level wildcard is a whole-workspace grant, and `src/..` escapes', () => {
    for (const broad of ['*/**', '*/*', '?/x', '././**', '/**', '**/x']) {
      assert.equal(isBroadScopePath(broad), true, `${broad} must reach a human`)
    }
    for (const narrow of ['src/**', 'src/*.ts', 'a.ts', 'docs/17-x.md']) {
      assert.equal(isBroadScopePath(narrow), false, `${narrow} is an anchored grant`)
    }
    for (const unsafe of ['src/..', '../x', './../x', '/etc/passwd', '..']) {
      assert.equal(isSafeScopePath(unsafe), false, `${unsafe} must be refused`)
    }
    for (const safe of ['./src/**', 'src/a.ts', 'docs/x.md']) {
      assert.equal(isSafeScopePath(safe), true, `${safe} stays allowed`)
    }
  })

  test('sensitive paths cannot be smuggled past the auto-approval gate', () => {
    // A bare directory name is a valid glob that matches everything below it.
    for (const path of ['infra', 'infra/', '.github', '.git', 'node_modules']) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
    // Wildcards can spell a sensitive target without containing its name.
    for (const path of ['config/.env*', 'src/package.jso*', '.github/**', 'infra/*.tf']) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
    // macOS resolves these to the same files.
    for (const path of ['.GITHUB/workflows/ci.yml', 'INFRA/prod.tf', 'src/Package.json', './infra/x.tf']) {
      assert.equal(isSensitivePath(path), true, `${path} is the same file in another case`)
    }
    // Ordinary source paths stay auto-approvable.
    for (const path of ['src/a.ts', 'src/**', 'docs/17-x.md']) {
      assert.equal(isSensitivePath(path), false, `${path} is normal work`)
    }
  })
})

// Round-9 fixes: the sensitive-path rule used to look at the static NAME prefix,
// which both missed leading wildcards (`config/?env`) and mis-flagged ordinary
// source work (`src/s*.ts` → "security"). The directory anchors now apply at any
// depth, and every producer stores the normalized scope form.
describe('goal-supervisor sensitive path hardening', () => {
  test('a leading wildcard cannot spell a sensitive file past the gate', () => {
    for (const path of [
      'src/?ackage.json', 'config/?env', 'config/*env*', 'src/*env*', 'docker-compose*', 'src/package.jso*',
      // A truncated DIRECTORY name is the same bypass one level up.
      'vend*', 'node_mod*', 'docs/g*',
    ]) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
  })

  test('sensitive directories are found at any depth, and the guard ledger is never granted', () => {
    for (const path of [
      'packages/app/node_modules/**', 'sub/.git/config', '.guard/**', 'docs/guard/other-run/**',
      'nested/infra/prod.tf', '.husky/pre-commit',
    ]) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
  })

  test('ordinary source globs are no longer mis-flagged as truncated names', () => {
    // `src/s*.ts` used to match the static prefix of `security`, `p*` of
    // `package.json` and `d*` of `docker-compose`: three false human gates.
    // `docs/**/*.md` stays a human gate on purpose: it can reach
    // `docs/SECURITY.md`, so only the file-shaped false positives are pinned.
    for (const path of ['src/s*.ts', 'src/p*.ts', 'src/d*.ts', 'src/**', 'src/*.ts', 'docs/**/*.txt']) {
      assert.equal(isSensitivePath(path), false, `${path} is normal work`)
    }
  })

  test('a prepared run stores every scope entry in normalized form', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
      scopes: { T1: ['././src/a.ts', 'src\\b.ts', 'docs//c.md/', 'docs/./d.md'] },
    })).runId
    const state = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    // Empty segments and `/./` are folded: `docs//guard/x` used to bypass the
    // sensitive-directory rules while still matching the real path.
    assert.deepEqual(state.tasks[0]?.scope, ['src/a.ts', 'src/b.ts', 'docs/c.md', 'docs/d.md'])
  })

  test('an approved request is stored normalized, and a sensitive wildcard waits', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    await request(cwd, state.runId, 'n1', ['././src/b.ts'])
    const ok = await processScopeRequests(store, state, state.tasks[0]!)
    assert.deepEqual(ok.approved[0]?.addedPaths, ['src/b.ts'])
    assert.deepEqual(ok.state.tasks[0]?.scope, ['src/a.ts', 'src/b.ts'])

    await request(cwd, state.runId, 'n2', ['config/?env'])
    const guarded = await processScopeRequests(store, ok.state, ok.state.tasks[0]!)
    assert.equal(guarded.approved.length, 0)
    assert.equal(guarded.pending[0]?.requiresHuman, true)
  })

  test('a folded separator cannot hide a guarded directory from the gate', async () => {
    for (const path of [
      'docs//guard/other-run/tasks.json', 'docs/./guard/other-run/tasks.json',
      'docs/.//guard/x', 'sub//.git/config', 'sub/./infra/prod.tf',
    ]) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
  })
})

// Round-10 P1-1: the wildcard check looked only at the LAST segment and at a
// digit-free lowercase sample, so a wildcard in a middle directory segment (or a
// different case) still spelled a guarded path and was auto-approved.
describe('goal-supervisor round-10 wildcard hardening', () => {
  test('a wildcard in a directory segment cannot spell a guarded directory', () => {
    for (const path of [
      'docs/g*/**', 'docs/guar?/**', 'docs/g*/other-run/tasks.json',
      'packages/node_mod*/**', 'sub/.g*/**', 'sub/.g*/config', 'sub/inf*/prod.tf',
      // A bare `*` at a directory position can spell `.git` / `infra` just as well.
      'sub/*/config', '*/infra/x',
    ]) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
  })

  test('a differently cased filename still spells a guarded file on a case-insensitive disk', () => {
    for (const path of ['src/Package.jso*', 'src/PACKAGE.JSON', 'SRC/.ENV', 'Docs/Guard/x']) {
      assert.equal(isSensitivePath(path), true, `${path} must reach a human`)
    }
  })

  test('a plain directory grant and ordinary file globs stay auto-approvable', () => {
    // `docs/**/*.txt` and `src/**` are directory grants, not a truncated name:
    // making every `**` segment sensitive would gate all ordinary work.
    for (const path of ['src/**', 'docs/**', 'docs/**/*.txt', 'src/*.ts', 'src/s*.ts', 'docs/17-x.md']) {
      assert.equal(isSensitivePath(path), false, `${path} is normal work`)
    }
  })
})

// Round-11 P1-3: `/`, `///`, `/.` and `/.`-style inputs fold to an empty segment
// list, and the old `joined !== ''` guard dropped the leading slash — so the
// normalized form was `''`, which `isSafeScopePath` accepted. A request adding
// `/` was then written back as `addedPaths: ['']`, `matchesGlob(path, '')`
// accepted every path, and one mistaken approval granted the whole workspace.
describe('goal-supervisor root path hardening', () => {
  test('a root-only scope path keeps its leading slash and is never safe', () => {
    for (const path of ['/', '///', '/.', '/./']) {
      assert.equal(normalizeScopePath(path), '/', `${path} keeps the absolute root`)
      assert.equal(isSafeScopePath(path), false, `${path} is the workspace root`)
      assert.equal(isBroadScopePath(path), true, `${path} covers everything`)
    }
    // A dot-only path is not absolute, but it still grants everything; the
    // normalized form is empty and must never be accepted as a relative scope.
    for (const path of ['.', './']) {
      assert.equal(normalizeScopePath(path), '')
      assert.equal(isSafeScopePath(path), false, `${path} grants the workspace root`)
    }
    // Folding must not turn a safe relative path into a root one.
    assert.equal(isSafeScopePath('src/a.ts'), true)
    assert.equal(normalizeScopePath('docs//17-x.md'), 'docs/17-x.md')
  })

  // Round-12 P2-1: `normalizeScopePath('/')` returns `'/'`, but the sensitive
  // check only rejected `''`. The exported predicates then disagreed:
  // `isBroadScopePath('/') === true` while `isSensitivePath('/') === false`.
  test('a normalized root path is sensitive, not just broad', () => {
    for (const path of ['/', '//', '/.//']) {
      assert.equal(normalizeScopePath(path), '/', `${path} normalizes to the root`)
      assert.equal(isSensitivePath(path), true, `${path} is the workspace root`)
      assert.equal(isBroadScopePath(path), true, `${path} covers everything`)
    }
    assert.equal(isSensitivePath('.'), true, 'a dot path still is the root')
  })

  // Round-12 P2-2: `normalizeScopePath('C:/')` drops the trailing slash and
  // returns `'C:'`; the old `/^[A-Za-z]:\//` test no longer matched, so a
  // Windows drive ROOT was accepted as a safe relative scope.
  test('a Windows drive root is never a safe scope path', () => {
    for (const path of ['C:/', 'C:\\', 'C://', 'C:\\/']) {
      assert.equal(normalizeScopePath(path), 'C:', `${path} folds to the bare drive`)
      assert.equal(isSafeScopePath(path), false, `${path} is an absolute drive root`)
    }
    // Ordinary relative paths are unaffected.
    assert.equal(isSafeScopePath('src/a.ts'), true)
  })

  test('a request adding the root path is dropped, never parked for approval', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    for (const [id, path] of [['root', '/'], ['dot', '.']] as const) {
      await request(cwd, state.runId, id, [path])
      const outcome = await processScopeRequests(store, state, state.tasks[0]!)
      assert.deepEqual(outcome.approved, [], `${path} must never be auto-approved`)
      assert.deepEqual(outcome.pending, [], `${path} is refused, not parked as '${path}' waiting for a human`)
      assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts'], `${path} does not grow the scope`)
    }
  })
})

// ---------------------------------------------------------------------------
// R1 · 申请文件的三态判定（pending / skip / invalid）
//
// `requests/` 里同时躺着三种东西：等我审批的申请、**已经有结论**的申请
// （`writeRequest` 把 approved/rejected 写回同一个文件），以及并行/历史任务的申请。
// 旧实现把后两种一律当成「没读懂」，于是刚批准完就报错、切任务就报错。
// 这里钉住判定本身：正例必须安静，反例必须仍然准确点名。
// ---------------------------------------------------------------------------
describe('goal-supervisor request files: pending / skip / invalid', () => {
  const pending = (): Record<string, unknown> => ({
    version: 1, status: 'pending', taskId: 'T1', id: 'r1', addedPaths: ['src/b.ts'],
  })

  test('an already-decided or another-task request is SKIPPED, never reported as broken', () => {
    // 正例 ①：`writeRequest` 写回的结论，以及自动适配审计写的 approved 记录。
    for (const status of ['approved', 'rejected']) {
      const verdict = classifyScopeRequest(JSON.stringify({ ...pending(), status }), 'T1')
      assert.equal(verdict.kind, 'skip', `${status} is history, not a broken file`)
      assert.match(verdict.kind === 'skip' ? verdict.reason : '', new RegExp(status))
    }
    // 正例 ②：属于本次 run 里另一个合法任务（并行/历史）的申请。
    const other = classifyScopeRequest(JSON.stringify({ ...pending(), taskId: 'T2' }), 'T1', ['T1', 'T2'])
    assert.equal(other.kind, 'skip', 'a sibling task request is not this task business, and not broken')
    // 正例 ③：真正等我审批的那一条仍然进等待队列。
    const mine = classifyScopeRequest(JSON.stringify(pending()), 'T1')
    assert.equal(mine.kind, 'pending')
    assert.deepEqual(mine.kind === 'pending' ? mine.request.addedPaths : [], ['src/b.ts'])
  })

  test('a genuinely broken request is still INVALID, with the reason a writer can act on', () => {
    // 反例 ①：坏 JSON。
    const broken = classifyScopeRequest('{ nope', 'T1')
    assert.equal(broken.kind, 'invalid')
    assert.match(broken.kind === 'invalid' ? broken.reason : '', /不是合法 JSON/)

    // 反例 ②：未知 status（既不是 pending，也不是已决定）。
    const unknownStatus = classifyScopeRequest(JSON.stringify({ ...pending(), status: 'oops' }), 'T1')
    assert.equal(unknownStatus.kind, 'invalid', 'an unknown status is not history')
    assert.match(unknownStatus.kind === 'invalid' ? unknownStatus.reason : '', /pending/)

    // 反例 ③：完全不属于本次 run 的 taskId（不在 state.tasks 里）。
    const unknownTask = classifyScopeRequest(JSON.stringify({ ...pending(), taskId: 'T999' }), 'T1', ['T1', 'T2'])
    assert.equal(unknownTask.kind, 'invalid')
    assert.match(unknownTask.kind === 'invalid' ? unknownTask.reason : '', /T999/)

    // 反例 ④：缺字段仍然是缺字段，不会被「跳过」吞掉。
    const missing = classifyScopeRequest(JSON.stringify({ status: 'pending', taskId: 'T1', id: 'x' }), 'T1')
    assert.equal(missing.kind, 'invalid')
    assert.match(missing.kind === 'invalid' ? missing.reason : '', /缺字段 version/)
  })

  test('a decided file on disk produces no invalid list and no second approval', async () => {
    const cwd = await workspace()
    const { store, state } = await prepared(cwd, ['src/a.ts'])
    const requests = join(cwd, 'docs', 'guard', state.runId, 'requests')
    await mkdir(requests, { recursive: true })
    await writeFile(join(requests, 'T1-approved.json'), JSON.stringify({
      version: 1, id: 'r-approved', taskId: 'T1', addedPaths: ['src/b.ts'], status: 'approved', requiresHuman: false,
    }), 'utf8')
    await writeFile(join(requests, 'T2-sibling.json'), JSON.stringify({
      version: 1, id: 'r-sibling', taskId: 'T9', addedPaths: ['src/c.ts'], status: 'pending', requiresHuman: false,
    }), 'utf8')
    const outcome = await processScopeRequests(store, state, state.tasks[0]!)
    // T9 不在本次 run 的任务表里 → 仍然算坏文件；T1-approved 已有结论 → 跳过。
    assert.deepEqual(outcome.approved, [], 'an approved file is never approved twice')
    assert.deepEqual(outcome.pending, [])
    assert.deepEqual(outcome.invalid.map(item => item.file), ['T2-sibling.json'])
    assert.deepEqual(outcome.state.tasks[0]?.scope, ['src/a.ts'])
  })
})

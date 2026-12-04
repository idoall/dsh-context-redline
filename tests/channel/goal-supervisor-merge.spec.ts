/**
 * `docs/23` §M4 (4.5 严格准入与零污染协议) / `docs/24` W08: the zero-pollution
 * merge engine.
 *
 * Every fixture below is a REAL temporary git repository: two real branches,
 * real worktrees created by `git worktree add`, and a real same-line conflict.
 * No git output is stubbed, because the whole point of this card is that the
 * engine never touches a byte of the user's checkout unless the merge really
 * succeeds. Every git argv the engine would run is recorded by an injected
 * runner, and the last test in this file re-reads that recording to prove that
 * `push` / `tag` / `reset` / `clean` / `checkout` / `branch` / `worktree remove`
 * were never called.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  applyRunMerge,
  previewRunMerge,
  type MergeApplyInput,
  type MergeApplyResult,
  type MergePreview,
  type MergePreviewInput,
} from '../../src/host/goal-supervisor/merge'
import type { GitResult, GitRunner } from '../../src/host/goal-supervisor/git'
import { GUARD_SCHEMA_VERSION, type GuardEvent, type GuardState, type GuardTask, type RunMeta, type TaskStatus } from '../../src/host/goal-supervisor/schema'
import { GuardStore } from '../../src/host/goal-supervisor/store'

const exec = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

// ── real repositories ───────────────────────────────────────────────────────

/** Run git for real (fixture setup only; the engine never uses this helper). */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd })
  return stdout
}

/** A fresh temp root, symlink-free because macOS `/var` is `/private/var`. */
async function tempRoot(label: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `guard-merge-${label}-`)))
  roots.push(root)
  return root
}

/** A real repository with one commit on `main`; `<root>/repo`. */
async function initRepo(root: string): Promise<string> {
  const cwd = join(root, 'repo')
  await mkdir(cwd, { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main', '.')
  await git(cwd, 'config', 'user.email', 'guard@test')
  await git(cwd, 'config', 'user.name', 'guard')
  await git(cwd, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(cwd, 'f.txt'), 'base\n')
  await git(cwd, 'add', '.')
  await git(cwd, 'commit', '-qm', 'base')
  return cwd
}

/** Every regular file below `dir`, relative to it, `.git` skipped. */
async function listFiles(dir: string, base: string = dir): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await listFiles(full, base))
    else found.push(relative(base, full))
  }
  return found.sort()
}

interface Snapshot {
  /** `git status --porcelain`, trimmed: the whole point of a zero-pollution test. */
  readonly status: string
  /** SHA-256 of every file, so a "restored" tree is proven byte-identical. */
  readonly files: Readonly<Record<string, string>>
}

async function snapshot(dir: string): Promise<Snapshot> {
  const status = (await git(dir, 'status', '--porcelain')).trimEnd()
  const files: Record<string, string> = {}
  for (const path of await listFiles(dir)) {
    files[path] = createHash('sha256').update(await readFile(join(dir, path))).digest('hex')
  }
  return { status, files }
}

// ── recording runner ────────────────────────────────────────────────────────

interface RecordedCall {
  readonly scope: string
  readonly cwd: string
  readonly argv: readonly string[]
}

/** Every call of every test in this file, for the single whitelist assertion. */
const RECORDED: RecordedCall[] = []

interface Recording {
  readonly runner: GitRunner
  readonly calls: readonly string[][]
}

/** The real git answer for one argv, as the engine's default runner sees it. */
async function realAnswer(cwd: string, args: readonly string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec('git', [...args], { cwd, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { readonly code?: unknown; readonly stdout?: unknown; readonly stderr?: unknown }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' ? failure.stderr : '',
    }
  }
}

/**
 * A runner that records every argv and then really runs it.
 *
 * Recording is only meaningful if the command actually happens: a runner that
 * answers canned strings would let a wrong argv (a `checkout` of the human's
 * main checkout) pass the whitelist while proving nothing about the repository.
 */
function recording(scope: string): Recording {
  const calls: string[][] = []
  const runner: GitRunner = async (cwd, args) => {
    const argv = [...args]
    calls.push(argv)
    RECORDED.push({ scope, cwd, argv })
    return await realAnswer(cwd, argv)
  }
  return { runner, calls }
}

const WRITE_COMMANDS = new Set(['merge', 'commit-tree', 'update-ref'])

/** The recorded calls that can change a ref or a worktree. */
function writeCalls(calls: readonly (readonly string[])[]): string[] {
  return calls.filter(argv => WRITE_COMMANDS.has(argv[0] ?? '')).map(argv => argv.join(' '))
}

// ── run ledger fixtures ─────────────────────────────────────────────────────

function guardTask(id: string, status: TaskStatus): GuardTask {
  return {
    id,
    title: `${id} task`,
    status,
    scope: [],
    dependsOn: [],
    acceptance: [],
    probes: [],
    requiredProbes: [],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
  }
}

interface SeedInput {
  readonly runRoot: string
  readonly runId: string
  readonly sourceBranch: string
  readonly worktreePath: string
  readonly status?: GuardState['status']
  readonly phase?: RunMeta['phase']
  readonly taskStatuses?: readonly TaskStatus[]
  readonly worktreeEnabled?: boolean
  readonly branch?: string
  /** The branch the run was STARTED from, as the completion card reports it. */
  readonly originBranch?: string
}

/** Write a real `tasks.json` + `run.json` through the plugin's own store. */
async function seedRun(input: SeedInput): Promise<void> {
  const store = new GuardStore(input.runRoot)
  const tasks = (input.taskStatuses ?? ['DONE']).map((status, index) => guardTask(`T${index + 1}`, status))
  const state: GuardState = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    goal: 'merge the guard branch back into the development branch',
    acceptance: 'a local merge commit exists and nothing was pushed',
    discipline: 'no push, no tag, no checkout of the human checkout',
    goalHash: 'merge-goal-hash',
    tasks,
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: {
      enabled: input.worktreeEnabled ?? true,
      mode: 'dsh',
      pending: false,
      path: input.worktreePath,
      branch: input.branch ?? input.sourceBranch,
      ...(input.originBranch === undefined ? {} : { originBranch: input.originBranch }),
    },
    milestoneEvery: 1,
    status: input.status ?? 'completed',
    createdAt: 1,
    updatedAt: 2,
  }
  await store.update(state)
  const meta: RunMeta = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    epoch: 1,
    goalHash: 'merge-goal-hash',
    storageMode: 'plugin-data',
    workspace: input.worktreePath,
    phase: input.phase ?? 'completed',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true, worktree: true },
    mirror: { mode: 'off' },
    createdAt: 1,
    updatedAt: 2,
  }
  await store.writeMeta(meta)
}

async function readState(runRoot: string): Promise<GuardState> {
  return JSON.parse(await readFile(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

async function readEvents(runRoot: string): Promise<GuardEvent[]> {
  const text = await readFile(join(runRoot, 'state.jsonl'), 'utf8')
  return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as GuardEvent)
}

/** `state.jsonl` is only created once an event exists, so absence means "no event". */
async function readEventsIfAny(runRoot: string): Promise<GuardEvent[]> {
  try {
    return await readEvents(runRoot)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

// ── merge fixtures ──────────────────────────────────────────────────────────

interface MergeFixture {
  readonly root: string
  readonly repo: string
  /** The worktree that has `dev` checked out (branch A target). */
  readonly worktree: string
  /** The run's own checkout: `guard/<runId>` (the merge source). */
  readonly runCwd: string
  readonly runRoot: string
  readonly runId: string
  readonly sourceBranch: string
  readonly recording: Recording
}

/**
 * `dev` checked out in a second worktree, the run's `guard/<runId>` in a third,
 * one real commit on the source branch, and a finished ledger.
 */
async function checkedOutTargetFixture(label: string, commitSource = true): Promise<MergeFixture> {
  const root = await tempRoot(label)
  const repo = await initRepo(root)
  await git(repo, 'branch', 'dev')
  const worktree = join(root, 'wt-dev')
  await git(repo, 'worktree', 'add', '-q', worktree, 'dev')
  const runId = `20261129-${label}`
  const sourceBranch = `guard/${runId}`
  const runCwd = join(root, 'wt-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'dev')
  if (commitSource) {
    await writeFile(join(runCwd, 'feature.txt'), 'feature\n')
    await git(runCwd, 'add', '.')
    await git(runCwd, 'commit', '-qm', 'feature commit')
  }
  const runRoot = join(root, 'run')
  await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
  return { root, repo, worktree, runCwd, runRoot, runId, sourceBranch, recording: recording(label) }
}

function previewInputOf(fixture: MergeFixture, targetBranch = 'dev'): MergePreviewInput {
  return {
    runRoot: fixture.runRoot,
    runCwd: fixture.runCwd,
    runId: fixture.runId,
    targetBranch,
    gitRun: fixture.recording.runner,
  }
}

function applyInputOf(fixture: MergeFixture, preview: MergePreview, targetBranch = 'dev'): MergeApplyInput {
  return { ...previewInputOf(fixture, targetBranch), mergeToken: preview.mergeToken, confirm: 'merge' }
}

// ── 1. strict admission ─────────────────────────────────────────────────────

describe('goal-supervisor merge admission (docs/23 §M4-1)', () => {
  test('an active run is refused with not-completed and apply writes nothing', async () => {
    const fixture = await checkedOutTargetFixture('active')
    await seedRun({
      runRoot: fixture.runRoot,
      runId: fixture.runId,
      sourceBranch: fixture.sourceBranch,
      worktreePath: fixture.runCwd,
      status: 'active',
      phase: 'running',
    })

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'not-completed')
    assert.equal(preview.mergeToken, '')
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'a refused preview must not run one write command')

    const applied = await applyRunMerge({ ...previewInputOf(fixture), mergeToken: 'stale-token', confirm: 'merge' })
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'not-completed')
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'a refused apply must not run one write command')
  })

  test('one unfinished task is enough to refuse the merge', async () => {
    const fixture = await checkedOutTargetFixture('undone')
    await seedRun({
      runRoot: fixture.runRoot,
      runId: fixture.runId,
      sourceBranch: fixture.sourceBranch,
      worktreePath: fixture.runCwd,
      taskStatuses: ['DONE', 'IN_PROGRESS'],
    })

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'not-completed')

    const applied = await applyRunMerge({ ...previewInputOf(fixture), mergeToken: 'stale-token', confirm: 'merge' })
    assert.equal(applied.ok, false)
    assert.deepEqual(writeCalls(fixture.recording.calls), [])
  })

  test('a completed run without a worktree is refused with no-worktree', async () => {
    const fixture = await checkedOutTargetFixture('nowt')
    await seedRun({
      runRoot: fixture.runRoot,
      runId: fixture.runId,
      sourceBranch: fixture.sourceBranch,
      worktreePath: fixture.runCwd,
      worktreeEnabled: false,
    })

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'no-worktree')
  })

  test('a run root without tasks.json is reported, never thrown (deep path)', async () => {
    const root = await tempRoot('missing')
    const repo = await initRepo(root)
    const missingRoot = join(root, 'nowhere', 'run')
    const rec = recording('missing-ledger')

    const preview = await previewRunMerge({
      runRoot: missingRoot,
      runCwd: repo,
      runId: '20261129-missing',
      targetBranch: 'dev',
      gitRun: rec.runner,
    })
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'not-completed')
    assert.equal(rec.calls.length, 0, 'a missing ledger needs no git call at all')
  })

  test('a ledger whose runId belongs to another run is refused', async () => {
    const fixture = await checkedOutTargetFixture('other')
    const preview = await previewRunMerge({ ...previewInputOf(fixture), runId: '20261129-somebody-else' })
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'not-completed')
  })
})

// ── 2. explicit confirmation, zero git calls ─────────────────────────────────

describe('goal-supervisor merge apply confirmation (docs/23 §M4-3)', () => {
  test('a missing confirm and an empty token both fail before any git call', async () => {
    const fixture = await checkedOutTargetFixture('confirm')
    const base = previewInputOf(fixture)

    const unconfirmed = await applyRunMerge({ ...base, mergeToken: 'peak-token', confirm: 'no' as never })
    assert.equal(unconfirmed.ok, false)
    assert.equal(unconfirmed.ok ? '' : unconfirmed.reasonCode, 'token-mismatch')

    const emptyToken = await applyRunMerge({ ...base, mergeToken: '', confirm: 'merge' })
    assert.equal(emptyToken.ok, false)
    assert.equal(emptyToken.ok ? '' : emptyToken.reasonCode, 'token-mismatch')

    assert.equal(fixture.recording.calls.length, 0, 'an unconfirmed merge must not even read the repository')
  })
})

// ── 3. real conflict: bytes stay identical ───────────────────────────────────

describe('goal-supervisor merge conflict (docs/23 §M4-2 zero-write pre-check)', () => {
  /** Both branches rewrite line 1 of `f.txt`: a real content conflict. */
  async function conflictFixture(): Promise<MergeFixture> {
    const root = await tempRoot('conflict')
    const repo = await initRepo(root)
    const worktree = join(root, 'wt-dev')
    await git(repo, 'worktree', 'add', '-q', '-b', 'dev', worktree)
    await writeFile(join(worktree, 'f.txt'), 'dev line\n')
    await git(worktree, 'add', '.')
    await git(worktree, 'commit', '-qm', 'dev line')

    const runId = '20261129-conflict'
    const sourceBranch = `guard/${runId}`
    // Branched from `main`, NOT from `dev`: a source started at the target tip
    // would only ever fast-forward, which is the one thing this card must not
    // mistake for "no conflict".
    const runCwd = join(root, 'wt-guard')
    await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'main')
    await writeFile(join(runCwd, 'f.txt'), 'guard line\n')
    await git(runCwd, 'add', '.')
    await git(runCwd, 'commit', '-qm', 'guard line')

    const runRoot = join(root, 'run')
    await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
    return { root, repo, worktree, runCwd, runRoot, runId, sourceBranch, recording: recording('conflict') }
  }

  test('the preview lists f.txt and apply leaves the target worktree byte-identical', async () => {
    const fixture = await conflictFixture()
    const before = await snapshot(fixture.worktree)

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'conflict')
    assert.deepEqual([...preview.conflictFiles], ['f.txt'])
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.targetWorktreePath, await realpath(fixture.worktree))

    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'conflict')

    const after = await snapshot(fixture.worktree)
    // Printed because the card's evidence table wants the two values verbatim.
    console.log(`[W08 conflict] before status=${JSON.stringify(before.status)} after status=${JSON.stringify(after.status)}`)
    console.log(`[W08 conflict] f.txt sha256 before=${before.files['f.txt'] ?? ''} after=${after.files['f.txt'] ?? ''}`)
    assert.equal(after.status, before.status, 'the target checkout must keep the exact same git status')
    assert.deepEqual(after.files, before.files, 'every file must keep the exact same bytes')
    assert.deepEqual(fixture.recording.calls.filter(argv => argv[0] === 'merge'), [], 'a conflict must never reach git merge')
  })
})

// ── 4. branch A: the target really is checked out ───────────────────────────

describe('goal-supervisor merge checked-out target (docs/23 §M4-3 branch A)', () => {
  test('a clean merge advances dev, moves W to the merge commit and audits run.merged', async () => {
    const fixture = await checkedOutTargetFixture('checked')
    const metaBefore = await readFile(join(fixture.runRoot, 'run.json'), 'utf8')
    const sourceHeadBefore = (await git(fixture.runCwd, 'rev-parse', 'HEAD')).trim()
    const targetHeadBefore = (await git(fixture.worktree, 'rev-parse', 'dev')).trim()

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.canMerge, true)
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.sourceHeadSha, sourceHeadBefore)
    assert.equal(preview.targetHeadSha, targetHeadBefore)
    assert.equal(preview.conflictFiles.length, 0)
    assert.equal(preview.dirtyFiles.length, 0)
    assert.ok(preview.mergeToken.length > 0, 'a ready preview must hand out a merge token')
    assert.equal(preview.commandPreview, `git -C "${await realpath(fixture.worktree)}" merge --no-ff ${fixture.sourceBranch}`)
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'the preview itself must never write')

    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, true, applied.ok ? '' : applied.message)
    if (!applied.ok) return

    const mergeSha = applied.mergeSha
    assert.equal(applied.sourceBranch, fixture.sourceBranch)
    assert.equal(applied.targetBranch, 'dev')
    assert.equal(applied.targetWorktreePath, await realpath(fixture.worktree))
    assert.equal((await git(fixture.worktree, 'rev-parse', 'dev')).trim(), mergeSha)
    assert.equal((await git(fixture.worktree, 'rev-parse', 'HEAD')).trim(), mergeSha)

    const parents = (await git(fixture.worktree, 'rev-list', '--parents', '-n', '1', mergeSha)).trim().split(' ')
    assert.equal(parents.length, 3, `a --no-ff merge commit has two parents: ${parents.join(' ')}`)
    assert.equal(parents[1], targetHeadBefore)
    assert.equal(parents[2], sourceHeadBefore)

    // H3a · 合并对象必须是**锁定的 commit id**，绝不是一条会移动的分支名：
    // `refs/heads/guard/<runId>` 在预览之后被外部推进时，用名字合并会把一个谁都没
    // 复核过的 commit 并进目标。
    const mergeArgv = fixture.recording.calls.filter(argv => argv[0] === 'merge' && argv.includes('--no-ff'))
    assert.equal(mergeArgv.length, 1, JSON.stringify(fixture.recording.calls.filter(argv => argv[0] === 'merge')))
    const mergedObject = mergeArgv[0]?.at(-1) ?? ''
    assert.match(mergedObject, /^[0-9a-f]{40}$/, `the merge must name the locked commit, not a branch: ${JSON.stringify(mergeArgv[0])}`)
    assert.equal(mergedObject, sourceHeadBefore)

    const subject = (await git(fixture.worktree, 'log', '-1', '--format=%s', mergeSha)).trim()
    assert.equal(subject, `merge(guard): ${fixture.sourceBranch} into dev (run ${fixture.runId})`)

    const state = await readState(fixture.runRoot)
    assert.equal(state.merged?.from, fixture.sourceBranch)
    assert.equal(state.merged?.fromSha, sourceHeadBefore)
    assert.equal(state.merged?.to, 'dev')
    assert.equal(state.merged?.toSha, targetHeadBefore)
    assert.equal(state.merged?.mergeSha, mergeSha)
    assert.equal(state.merged?.targetWorktreePath, await realpath(fixture.worktree))

    const events = await readEvents(fixture.runRoot)
    const last = events[events.length - 1]
    assert.equal(last?.type, 'run.merged')
    assert.equal(last?.type === 'run.merged' ? last.mergeSha : '', mergeSha)

    // `run.json` carries no `merged` field (`RunMeta`, docs/23 §4.2): the audit
    // lives in `tasks.json` + `state.jsonl` only, so the meta file is untouched.
    assert.equal(await readFile(join(fixture.runRoot, 'run.json'), 'utf8'), metaBefore)
  })

  test('a commit that lands in the target checkout between preview and merge is refused', async () => {
    const fixture = await checkedOutTargetFixture('race')
    const canonicalWorktree = await realpath(fixture.worktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    // A REAL commit in W, injected exactly between the lock-internal re-check and
    // the merge: another terminal can do this at any moment.
    let raced = false
    const racing: GitRunner = async (cwd, args) => {
      if (!raced && cwd === canonicalWorktree && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        raced = true
        await git(fixture.worktree, 'commit', '--allow-empty', '-q', '-m', 'landed mid-merge')
      }
      return await fixture.recording.runner(cwd, args)
    }

    const applied = await applyRunMerge({ ...previewInputOf(fixture), gitRun: racing, mergeToken: preview.mergeToken, confirm: 'merge' })
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'token-mismatch')
    assert.equal(raced, true, 'the race must really have happened')
    assert.equal((await git(fixture.worktree, 'status', '--porcelain')).trim(), '')
    assert.equal((await git(fixture.worktree, 'rev-parse', 'dev')).trim(), (await git(fixture.worktree, 'rev-parse', 'HEAD')).trim())
    assert.deepEqual(fixture.recording.calls.filter(argv => argv[0] === 'merge'), [], 'no merge may run once the target moved')
  })

  test('a source branch advanced between the re-preview and the merge is refused, target byte-identical', async () => {
    const fixture = await checkedOutTargetFixture('sourcerace')
    const canonicalWorktree = await realpath(fixture.worktree)
    const before = await snapshot(fixture.worktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    // Another terminal commits on the GUARD branch itself, exactly after the
    // lock-internal re-preview and before the merge runs.
    let raced = false
    const racing: GitRunner = async (cwd, args) => {
      if (!raced && cwd === canonicalWorktree && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        raced = true
        await writeFile(join(fixture.runCwd, 'sneaked.txt'), 'sneaked\n')
        await git(fixture.runCwd, 'add', '.')
        await git(fixture.runCwd, 'commit', '-qm', 'unreviewed commit')
      }
      return await fixture.recording.runner(cwd, args)
    }

    const applied = await applyRunMerge({
      ...previewInputOf(fixture), gitRun: racing, mergeToken: preview.mergeToken, confirm: 'merge',
    })
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'token-mismatch')
    assert.equal(raced, true, 'the race must really have happened')
    assert.deepEqual(
      fixture.recording.calls.filter(argv => argv[0] === 'merge' && !argv.includes('--abort')),
      [],
      'no merge may run once the source branch moved',
    )

    const after = await snapshot(fixture.worktree)
    assert.equal(after.status, before.status, 'the target checkout must keep the exact same git status')
    assert.deepEqual(after.files, before.files, 'every byte of the target checkout must stay identical')
  })

  // P2-1 · `merge --abort` 之后的「恢复干净」不能只看 `status` 的 stdout：
  // 一条跑到这里已经 exit 128 的 `git status`（index.lock 占用、索引损坏）输出
  // 恰好是空字符串，旧实现于是把**读不到**当成**干净**，报一句「已恢复」。
  test('a merge failure with an unreadable git status is never reported as a clean restore', async () => {
    const fixture = await checkedOutTargetFixture('abortstatusfail')
    const canonicalWorktree = await realpath(fixture.worktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    let attempted = false
    const failing: GitRunner = async (cwd, args) => {
      if (cwd === canonicalWorktree && args[0] === 'merge' && args.includes('--no-ff')) {
        attempted = true
        return { code: 1, stdout: '', stderr: 'simulated hook rejection' }
      }
      if (attempted && cwd === canonicalWorktree && args[0] === 'status') {
        return { code: 128, stdout: '', stderr: 'fatal: unable to read index' }
      }
      return await fixture.recording.runner(cwd, args)
    }

    const applied = await applyRunMerge({
      ...previewInputOf(fixture), gitRun: failing, mergeToken: preview.mergeToken, confirm: 'merge',
    })
    assert.equal(attempted, true, 'the merge really ran')
    assert.equal(applied.ok, false)
    if (applied.ok) return
    assert.equal(applied.reasonCode, 'conflict')
    assert.match(applied.message, /could not be restored clean/)
    // R2 P2-C · The sentence has to carry the two REAL diagnoses, not just the
    // verdict: `status exit 128` says which command failed, and the stderr text
    // says why (`unable to read index`). Without them the human only learns that
    // something is wrong with a checkout they cannot inspect from the card.
    assert.match(applied.message, /unable to read index/)
    assert.match(applied.message, /status exit 128/)
    assert.deepEqual(applied.conflictFiles, preview.conflictFiles, 'the conflict list is still reported')
  })

  // R3 P2-5 · 另一条「读不到 ≠ 干净」的邻路：`status` 与 `rev-parse` 都 exit 0，
  // 但 HEAD 不是期望的那个提交（abort 后又有人提交、或 abort 落到了别处）。旧文案
  // 只说 `HEAD exit 0`，人看不到**实际落点**，也分不清「没 abort」和「abort 到别处」。
  test('a restore that lands on the wrong HEAD reports the actual and the expected SHA', async () => {
    const fixture = await checkedOutTargetFixture('wronghead')
    const canonicalWorktree = await realpath(fixture.worktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    const strangerSha = 'f'.repeat(40)
    let attempted = false
    const wrongHead: GitRunner = async (cwd, args) => {
      if (cwd === canonicalWorktree && args[0] === 'merge' && args.includes('--no-ff')) {
        attempted = true
        return { code: 1, stdout: '', stderr: 'simulated hook rejection' }
      }
      if (attempted && cwd === canonicalWorktree && args[0] === 'status') {
        return { code: 0, stdout: '', stderr: '' }
      }
      if (attempted && cwd === canonicalWorktree && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { code: 0, stdout: `${strangerSha}\n`, stderr: '' }
      }
      return await fixture.recording.runner(cwd, args)
    }

    const applied = await applyRunMerge({
      ...previewInputOf(fixture), gitRun: wrongHead, mergeToken: preview.mergeToken, confirm: 'merge',
    })
    assert.equal(attempted, true, 'the merge really ran')
    assert.equal(applied.ok, false)
    if (applied.ok) return
    assert.equal(applied.reasonCode, 'conflict')
    assert.match(applied.message, /could not be restored clean/)
    assert.ok(applied.message.includes(strangerSha), applied.message)
    assert.ok(applied.message.includes(preview.targetHeadSha), `the expected SHA must be named: ${applied.message}`)
  })

  // M7 · 审计写入必须是「读最新快照再改」，不是拿合并前的旧快照整表覆盖：
  // 合并期间的并发写（例如驱动器记下的 goalBlocked）不能被这次审计抹掉。
  test('a concurrent ledger write during the merge is preserved by the audit', async () => {
    const fixture = await checkedOutTargetFixture('concurrentledger')
    const canonicalWorktree = await realpath(fixture.worktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    let patched = false
    const racing: GitRunner = async (cwd, args) => {
      const answer = await fixture.recording.runner(cwd, args)
      // The post-merge `HEAD` read is the last git call before the audit write.
      if (!patched && cwd === canonicalWorktree && args[0] === 'rev-parse' && args[1] === 'HEAD'
        && answer.stdout.trim() !== preview.targetHeadSha) {
        patched = true
        const store = new GuardStore(fixture.runRoot)
        const current = await store.readState()
        assert.ok(current !== null)
        await store.update({ ...current, goalBlocked: '写台账的另一个进程', updatedAt: Date.now() })
      }
      return answer
    }

    const applied = await applyRunMerge({
      ...previewInputOf(fixture), gitRun: racing, mergeToken: preview.mergeToken, confirm: 'merge',
    })
    assert.equal(applied.ok, true, applied.ok ? '' : applied.message)
    assert.equal(patched, true, 'the concurrent write must really have happened')

    const state = await readState(fixture.runRoot)
    assert.equal(state.goalBlocked, '写台账的另一个进程', 'the audit must not overwrite a newer ledger')
    assert.equal(state.merged?.to, 'dev')
    assert.equal(state.merged?.mergeSha, applied.ok ? applied.mergeSha : '')
  })
})

// ── 5. branch B: the target is not checked out anywhere ─────────────────────

describe('goal-supervisor merge unchecked-out target (docs/23 §M4-3 branch B)', () => {
  /** `main` is checked out in the main repo; `dev` exists but no worktree has it. */
  async function uncheckedFixture(label: string): Promise<MergeFixture> {
    const root = await tempRoot(label)
    const repo = await initRepo(root)
    await git(repo, 'branch', 'dev')
    const runId = `20261129-${label}`
    const sourceBranch = `guard/${runId}`
    const runCwd = join(root, 'wt-guard')
    await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'dev')
    await writeFile(join(runCwd, 'feature.txt'), 'feature\n')
    await git(runCwd, 'add', '.')
    await git(runCwd, 'commit', '-qm', 'feature commit')
    const runRoot = join(root, 'run')
    await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
    return { root, repo, worktree: repo, runCwd, runRoot, runId, sourceBranch, recording: recording(label) }
  }

  test('dev advances to a two-parent commit without checking anything out', async () => {
    const fixture = await uncheckedFixture('unchecked')
    const repoBefore = await snapshot(fixture.repo)
    const targetHeadBefore = (await git(fixture.repo, 'rev-parse', 'dev')).trim()
    const sourceHeadBefore = (await git(fixture.repo, 'rev-parse', fixture.sourceBranch)).trim()

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.canMerge, true)
    assert.equal(preview.targetWorktreePath, undefined)
    assert.equal(preview.commandPreview, `git checkout dev && git merge --no-ff ${fixture.sourceBranch}`)

    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, true, applied.ok ? '' : applied.message)
    if (!applied.ok) return
    assert.equal(applied.targetWorktreePath, undefined)

    const forbidden = fixture.recording.calls.filter(argv => argv[0] === 'checkout' || argv[0] === 'branch')
    assert.deepEqual(forbidden.map(argv => argv.join(' ')), [], 'an unchecked-out target must never be checked out')

    const parents = (await git(fixture.repo, 'rev-list', '--parents', '-n', '1', applied.mergeSha)).trim().split(' ')
    assert.equal(parents.length, 3)
    assert.equal(parents[1], targetHeadBefore)
    assert.equal(parents[2], sourceHeadBefore)
    assert.equal((await git(fixture.repo, 'rev-parse', 'dev')).trim(), applied.mergeSha)

    assert.equal((await git(fixture.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'main')
    const repoAfter = await snapshot(fixture.repo)
    assert.equal(repoAfter.status, repoBefore.status)
    assert.deepEqual(repoAfter.files, repoBefore.files, 'the human checkout must keep every byte')
  })

  test('two concurrent applies: exactly one merges, the other loses the CAS', async () => {
    const fixture = await uncheckedFixture('cas')
    const before = (await git(fixture.repo, 'rev-parse', 'dev')).trim()

    const first = await previewRunMerge(previewInputOf(fixture))
    const second = await previewRunMerge(previewInputOf(fixture))
    assert.equal(first.canMerge, true)
    assert.equal(first.mergeToken, second.mergeToken)

    const results = await Promise.all([
      applyRunMerge(applyInputOf(fixture, first)),
      applyRunMerge(applyInputOf(fixture, second)),
    ])
    const won = results.filter(result => result.ok)
    const lost = results.filter(result => !result.ok)
    assert.equal(won.length, 1, `exactly one concurrent merge may win: ${JSON.stringify(results)}`)
    assert.equal(lost.length, 1)
    const failure = lost[0]
    assert.equal(failure !== undefined && !failure.ok ? failure.reasonCode : 'ok', 'token-mismatch')

    const winner = won[0]
    assert.equal(winner !== undefined && winner.ok ? winner.mergeSha : '', (await git(fixture.repo, 'rev-parse', 'dev')).trim())
    assert.notEqual((await git(fixture.repo, 'rev-parse', 'dev')).trim(), before)
    // Exactly ONE merge commit landed: the feature commit plus a single merge.
    assert.equal((await git(fixture.repo, 'rev-list', '--count', '--merges', `${before}..dev`)).trim(), '1')
    assert.equal((await git(fixture.repo, 'rev-list', '--count', 'main..dev')).trim(), '2')
  })
})

// ── 6. dirty checkouts ──────────────────────────────────────────────────────

describe('goal-supervisor merge dirty checkouts (docs/24 §4 rows 9/10)', () => {
  test('an untracked file in the target worktree blocks the merge and changes nothing', async () => {
    const fixture = await checkedOutTargetFixture('targetdirty')
    await writeFile(join(fixture.worktree, 'scratch.txt'), 'draft\n')
    const before = await snapshot(fixture.worktree)

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'target-dirty')
    assert.ok(preview.dirtyFiles.includes('scratch.txt'), `dirtyFiles must name scratch.txt: ${JSON.stringify(preview.dirtyFiles)}`)
    assert.equal(preview.targetWorktreePath, await realpath(fixture.worktree))

    const applied = await applyRunMerge({ ...previewInputOf(fixture), mergeToken: 'stale-token', confirm: 'merge' })
    assert.equal(applied.ok, false)
    assert.deepEqual(writeCalls(fixture.recording.calls), [])

    const after = await snapshot(fixture.worktree)
    assert.equal(after.status, before.status)
    assert.deepEqual(after.files, before.files)
  })

  test('an uncommitted file in the run checkout blocks the merge with source-dirty', async () => {
    const fixture = await checkedOutTargetFixture('sourcedirty')
    await writeFile(join(fixture.runCwd, 'notes.txt'), 'draft\n')

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'source-dirty')
    assert.ok(preview.dirtyFiles.includes('notes.txt'), `dirtyFiles must name notes.txt: ${JSON.stringify(preview.dirtyFiles)}`)
    assert.deepEqual(writeCalls(fixture.recording.calls), [])
  })

  // H3b · `git status` 读不到时**不能**当成干净：index.lock 占用、索引损坏、权限不足
  // 都会让一次本该被拒的合并直接放行。
  test('a failing git status on the run checkout is refused as source-dirty, never read as clean', async () => {
    const fixture = await checkedOutTargetFixture('statussourcefail')
    const failing: GitRunner = async (cwd, args) => (args[0] === 'status' && cwd === fixture.runCwd
      ? { code: 128, stdout: '', stderr: 'index.lock exists' }
      : await fixture.recording.runner(cwd, args))

    const preview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: failing })
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'source-dirty')
    assert.match(preview.reason ?? '', /git status failed \(exit 128\): index\.lock exists/)

    const applied = await applyRunMerge({
      ...previewInputOf(fixture), gitRun: failing, mergeToken: 'stale-token', confirm: 'merge',
    })
    assert.equal(applied.ok, false)
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'an unreadable checkout is never a mergeable one')
  })

  test('a failing git status on the target checkout is refused as target-dirty', async () => {
    const fixture = await checkedOutTargetFixture('statustargetfail')
    const failing: GitRunner = async (cwd, args) => (args[0] === 'status' && cwd !== fixture.runCwd
      ? { code: 128, stdout: '', stderr: 'fatal: unable to read index' }
      : await fixture.recording.runner(cwd, args))

    const preview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: failing })
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'target-dirty')
    assert.match(preview.reason ?? '', /git status failed \(exit 128\): fatal: unable to read index/)
    assert.deepEqual(writeCalls(fixture.recording.calls), [])
  })
})

// ── 7. already merged and invalid targets ───────────────────────────────────

describe('goal-supervisor merge negative admission', () => {
  test('a source branch already contained in dev reports already-merged', async () => {
    const fixture = await checkedOutTargetFixture('merged')
    // Fast-forward `dev` onto the guard commit: the source is now an ancestor.
    await git(fixture.worktree, 'merge', '--ff-only', fixture.sourceBranch)

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'already-merged')
    assert.equal(preview.aheadCount, 0)

    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'already-merged')
    assert.deepEqual(writeCalls(fixture.recording.calls), [])
  })

  test('every unsafe or unknown target branch is refused as invalid-target', async () => {
    const fixture = await checkedOutTargetFixture('badtarget')
    for (const targetBranch of ['--force', 'a b', 'guard/foo', 'nonexistent', 'master']) {
      const preview = await previewRunMerge(previewInputOf(fixture, targetBranch))
      assert.equal(preview.canMerge, false, `target ${targetBranch} must be refused`)
      assert.equal(preview.reasonCode, 'invalid-target', `target ${targetBranch} must be invalid-target`)
      const applied = await applyRunMerge({
        ...previewInputOf(fixture, targetBranch),
        mergeToken: 'stale-token',
        confirm: 'merge',
      })
      assert.equal(applied.ok, false, `target ${targetBranch} must not merge`)
    }
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'no invalid target may reach a write command')
  })

  test('targeting the run own branch is refused', async () => {
    const fixture = await checkedOutTargetFixture('self')
    const preview = await previewRunMerge(previewInputOf(fixture, fixture.sourceBranch))
    assert.equal(preview.reasonCode, 'invalid-target')
  })
})

// ── 8. a real merge failure is rolled back ──────────────────────────────────

describe('goal-supervisor merge failure rollback (docs/23 §M4-3 branch A)', () => {
  test('a rejecting pre-merge-commit hook aborts and restores every byte', async () => {
    const fixture = await checkedOutTargetFixture('hook')
    const before = await snapshot(fixture.worktree)
    const commonDir = (await git(fixture.worktree, 'rev-parse', '--git-common-dir')).trim()
    const hookDir = join(commonDir, 'hooks')
    await mkdir(hookDir, { recursive: true })
    const hook = join(hookDir, 'pre-merge-commit')
    await writeFile(hook, '#!/bin/sh\nexit 1\n')
    await chmod(hook, 0o755)

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')
    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, false)
    assert.equal(applied.ok ? '' : applied.reasonCode, 'conflict')

    assert.ok(
      fixture.recording.calls.some(argv => argv[0] === 'merge' && argv.includes('--abort')),
      `a failed merge must be aborted: ${JSON.stringify(fixture.recording.calls.filter(argv => argv[0] === 'merge'))}`,
    )

    const after = await snapshot(fixture.worktree)
    assert.equal(after.status, '')
    assert.equal(after.status, before.status)
    assert.deepEqual(after.files, before.files, 'the abort must restore every byte')
    assert.equal((await git(fixture.worktree, 'rev-parse', 'dev')).trim(), preview.targetHeadSha)
    // No audit event may be written for a merge that never happened.
    assert.deepEqual((await readEventsIfAny(fixture.runRoot)).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 8.5 the run's own origin branch is a legal target ───────────────────────

/**
 * A finished run whose ledger froze `feature/base` as its START branch.
 *
 * `feature/base` is a real local branch (from `main`) that is checked out
 * NOWHERE, so an apply must take the `commit-tree` + CAS `update-ref` path. The
 * `dev` worktree of the other fixtures does not exist here: this card is about
 * one custom target, and a missing extra checkout must not change the answer.
 */
async function originBranchFixture(label: string, originBranch = 'feature/base'): Promise<MergeFixture> {
  const root = await tempRoot(label)
  const repo = await initRepo(root)
  await git(repo, 'branch', 'dev')
  await git(repo, 'branch', originBranch, 'main')
  const runId = `20261130-${label}`
  const sourceBranch = `guard/${runId}`
  const runCwd = join(root, 'wt-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, originBranch)
  await writeFile(join(runCwd, 'feature.txt'), 'feature\n')
  await git(runCwd, 'add', '.')
  await git(runCwd, 'commit', '-qm', 'feature commit')
  const runRoot = join(root, 'run')
  await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd, originBranch })
  return { root, repo, worktree: '', runCwd, runRoot, runId, sourceBranch, recording: recording(label) }
}

describe("goal-supervisor merge to the run's origin branch (docs/23 §4.6-2)", () => {
  test('a custom origin branch merges with --no-ff: two parents, target advanced, source untouched', async () => {
    const fixture = await originBranchFixture('origin')
    const preview = await previewRunMerge(previewInputOf(fixture, 'feature/base'))
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.targetBranch, 'feature/base')
    assert.notEqual(preview.mergeToken, '')
    assert.deepEqual(writeCalls(fixture.recording.calls), [], 'a preview writes nothing')

    const targetBefore = (await git(fixture.repo, 'rev-parse', 'refs/heads/feature/base')).trim()
    const sourceBefore = (await git(fixture.repo, 'rev-parse', `refs/heads/${fixture.sourceBranch}`)).trim()
    const applied = await applyRunMerge(applyInputOf(fixture, preview, 'feature/base'))
    assert.ok(applied.ok, applied.ok ? '' : applied.message)
    const mergeSha = (applied as Extract<MergeApplyResult, { ok: true }>).mergeSha

    const parents = (await git(fixture.repo, 'rev-list', '--parents', '-n', '1', mergeSha)).trim().split(' ')
    assert.deepEqual(parents.slice(1), [targetBefore, sourceBefore], 'the merge commit joins target and source heads')
    assert.equal((await git(fixture.repo, 'rev-parse', 'refs/heads/feature/base')).trim(), mergeSha)
    assert.equal((await git(fixture.repo, 'rev-parse', `refs/heads/${fixture.sourceBranch}`)).trim(), sourceBefore)
    assert.equal((await git(fixture.repo, 'show', 'feature/base:feature.txt')).trim(), 'feature')

    const audit = await readEvents(fixture.runRoot)
    const merged = audit.filter(event => event.type === 'run.merged')
    assert.equal(merged.length, 1, 'the merge is audited exactly once')
    assert.equal((merged[0] as { readonly to?: string }).to, 'feature/base')

    // The narrow whitelist for THIS scenario: no forbidden subcommand ran, and
    // every write the engine used is one of the three controlled local ones.
    const commands = fixture.recording.calls.map(argv => argv[0] ?? '')
    for (const forbidden of ['push', 'tag', 'reset', 'clean', 'checkout', 'branch']) {
      assert.equal(commands.filter(command => command === forbidden).length, 0, `git ${forbidden} must never run`)
    }
    assert.equal(commands.filter((command, index) => command === 'worktree' && fixture.recording.calls[index]?.[1] === 'remove').length, 0)
    const writes = new Set(writeCalls(fixture.recording.calls).map(line => line.split(' ')[0]))
    for (const write of writes) {
      assert.ok(['merge', 'commit-tree', 'update-ref'].includes(write ?? ''), `unexpected write command: ${write}`)
    }
    assert.ok(writes.has('commit-tree') && writes.has('update-ref'), 'the unchecked-out target used the CAS path')
  })

  test('the same ledger without originBranch refuses the custom branch: the allowlist did not widen', async () => {
    const fixture = await originBranchFixture('origin-legacy')
    await seedRun({
      runRoot: fixture.runRoot,
      runId: fixture.runId,
      sourceBranch: fixture.sourceBranch,
      worktreePath: fixture.runCwd,
    })
    const preview = await previewRunMerge(previewInputOf(fixture, 'feature/base'))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'invalid-target', preview.reason ?? '')
    assert.match(preview.reason ?? '', /dev, main/, 'the refusal names the historical allowlist')
    assert.deepEqual(writeCalls(fixture.recording.calls), [])
    // Positive control on the SAME fixture: dev is still legal.
    const ready = await previewRunMerge(previewInputOf(fixture, 'dev'))
    assert.equal(ready.canMerge, true, ready.reason ?? '')
  })
})

// ── 9. command whitelist ────────────────────────────────────────────────────

describe('goal-supervisor merge command whitelist (docs/24 §2-6)', () => {
  test('a preview records every git read it performs, so the whitelist cannot hide a call', async () => {
    const fixture = await checkedOutTargetFixture('audit')
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.reasonCode, 'ready')

    // The recorder only sees calls that go through the injected runner. A read
    // that escapes it (`repoFacts` / `changedPaths` / `isAncestor` used to run on
    // their own) is invisible to the whitelist below, so its absence is what this
    // assertion is about: every preview-stage read must be recorded.
    const commands = new Set(fixture.recording.calls.map(argv => (
      argv[0] === 'worktree' ? 'worktree list' : argv[0] ?? ''
    )))
    for (const expected of ['worktree list', 'for-each-ref', 'merge-tree', 'status']) {
      assert.ok(commands.has(expected), `the preview must record '${expected}': ${[...commands].sort().join(', ')}`)
    }
  })

  test('no recorded call ever leaves the whitelist, and nothing pushes, tags or checks out', () => {
    const allowed = new Set([
      'rev-parse', 'rev-list', 'merge-base', 'status', 'worktree', 'merge-tree', 'for-each-ref', 'symbolic-ref',
      // `config --get` is a READ: `repoFacts` asks git for `remote.origin.url`
      // only, and the assertion below pins that it stays a read.
      'config', 'commit-tree', 'update-ref', 'merge',
    ])
    assert.ok(RECORDED.length > 0, 'the whitelist must inspect real recorded calls')

    for (const call of RECORDED) {
      const command = call.argv[0] ?? ''
      assert.ok(allowed.has(command), `git subcommand '${command}' is outside the merge whitelist (${call.scope})`)
      if (command === 'worktree') {
        assert.equal(call.argv[1], 'list', 'the engine may only list worktrees')
      }
      if (command === 'config') {
        assert.equal(call.argv[1], '--get', 'git config is only allowed as a read')
      }
      if (command === 'merge') {
        assert.ok(
          call.argv.includes('--no-ff') || call.argv.includes('--abort'),
          `git merge is only allowed as --no-ff or --abort: ${call.argv.join(' ')}`,
        )
      }
    }

    for (const forbidden of ['push', 'tag', 'reset', 'clean', 'checkout', 'branch']) {
      const hits = RECORDED.filter(call => call.argv[0] === forbidden)
      assert.equal(hits.length, 0, `git ${forbidden} must never run: ${hits.map(call => call.argv.join(' ')).join(', ')}`)
    }
    const removals = RECORDED.filter(call => call.argv[0] === 'worktree' && call.argv[1] === 'remove')
    assert.equal(removals.length, 0, 'git worktree remove must never run')

    const counts = new Map<string, number>()
    for (const call of RECORDED) {
      const command = call.argv[0] ?? ''
      counts.set(command, (counts.get(command) ?? 0) + 1)
    }
    const summary = [...counts.entries()].sort((left, right) => left[0].localeCompare(right[0]))
    console.log(`[W08 whitelist] ${RECORDED.length} recorded git calls across ${new Set(RECORDED.map(call => call.scope)).size} scopes`)
    console.log(`[W08 whitelist] subcommands: ${summary.map(([command, count]) => `${command}×${count}`).join(', ')}`)
    console.log(`[W08 whitelist] sample argv: ${JSON.stringify(RECORDED.slice(0, 8).map(call => call.argv.join(' ')))}`)
    for (const expected of ['rev-parse', 'rev-list', 'status', 'worktree', 'merge-tree', 'commit-tree', 'update-ref', 'merge']) {
      assert.ok(counts.has(expected), `the suite must really have exercised '${expected}': ${JSON.stringify(summary)}`)
    }
  })
})

// ── 10. the facts belong to the owner project (R7 P1) ───────────────────────

/**
 * A look-alike repository: its own `main`, `dev`, `release` and a `guard/<runId>`
 * branch checked out in its own worktree.
 *
 * The engine used to ask `runCwd` —— the run's *runtime checkout* —— which
 * repository this is. When that checkout is retargeted at somebody else's
 * repository, every fact the card states (the default branch, the allowed target
 * set) came from that other repository while the card claimed to describe this
 * run's project. Branch names alone cannot tell the two apart, so the foreign
 * fixture deliberately carries the same names; the difference that matters is
 * `origin/HEAD`, which makes ITS default branch `release` while the owner's is
 * `main`.
 */
async function lookAlikeRepo(root: string, runId: string): Promise<{ readonly repo: string; readonly runCwd: string }> {
  const repo = join(root, 'foreign')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main', '.')
  await git(repo, 'config', 'user.email', 'guard@test')
  await git(repo, 'config', 'user.name', 'guard')
  await git(repo, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(repo, 'f.txt'), 'foreign base\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'foreign base')
  await git(repo, 'branch', 'dev')
  await git(repo, 'branch', 'release')
  await git(repo, 'remote', 'add', 'origin', 'https://example.com/foreign/repo.git')
  await git(repo, 'update-ref', 'refs/remotes/origin/release', 'HEAD')
  await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release')
  const runCwd = join(root, 'wt-foreign-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', `guard/${runId}`, runCwd, 'main')
  await writeFile(join(runCwd, 'feature.txt'), 'feature\n')
  await git(runCwd, 'add', '.')
  await git(runCwd, 'commit', '-qm', 'feature commit')
  return { repo, runCwd }
}

describe('goal-supervisor merge facts come from the owner project (R7 P1)', () => {
  test('a target only the foreign checkout knows is refused because the owner does not have it', async () => {
    const fixture = await checkedOutTargetFixture('owner-facts')
    const foreign = await lookAlikeRepo(fixture.root, fixture.runId)
    const rec = recording('owner-facts-foreign')

    const preview = await previewRunMerge({
      runRoot: fixture.runRoot,
      // The runtime checkout is somebody else's repository …
      runCwd: foreign.runCwd,
      // … and the run's own project is still named, which is the only truth the
      // card is allowed to state.
      ownerCwd: fixture.repo,
      runId: fixture.runId,
      targetBranch: 'release',
      gitRun: rec.runner,
    })
    // `release` is the FOREIGN repository's default branch. Reading the facts from
    // the checkout made it a legal merge target here — a card stating facts about
    // a repository this run never worked in.
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'invalid-target', preview.reason ?? '')
    assert.match(preview.reason ?? '', /not one of/, 'the refusal names the OWNER project\'s target set')
    assert.deepEqual(writeCalls(rec.calls), [], 'a refused preview must not run one write command')
  })

  test('without ownerCwd the old call shape answers byte for byte the same', async () => {
    const fixture = await checkedOutTargetFixture('owner-default')
    const plain = await previewRunMerge(previewInputOf(fixture))
    // No `ownerCwd` and an explicit owner equal to the checkout must agree: the
    // fallback is `runCwd`, so every historical caller is unchanged.
    const explicit = await previewRunMerge({ ...previewInputOf(fixture), ownerCwd: fixture.runCwd })
    assert.equal(plain.reasonCode, 'ready')
    assert.deepEqual(explicit, plain)
  })

  test('the facts probe names the owner project, not the checkout the session was moved into', async () => {
    const fixture = await checkedOutTargetFixture('owner-probe')
    const rec = recording('owner-probe')
    const preview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: rec.runner, ownerCwd: fixture.repo })
    assert.equal(preview.reasonCode, 'ready')

    // `symbolic-ref refs/remotes/origin/HEAD` is a `repoFacts`-only read: the
    // directory it was run in is where "who owns this run" gets answered.
    const factsProbes = RECORDED.filter(call => (
      call.scope === 'owner-probe'
      && call.argv[0] === 'symbolic-ref'
      && call.argv.includes('refs/remotes/origin/HEAD')
    ))
    assert.equal(factsProbes.length, 1, 'exactly one default-branch probe')
    assert.equal(await realpath(factsProbes[0]!.cwd), await realpath(fixture.repo), 'the probe ran in the source project')
    // The run's own checkout is a different directory, so this cannot pass by luck.
    assert.notEqual(await realpath(fixture.repo), await realpath(fixture.runCwd))
  })
})

// ── 阶段1 · lib/ 防滞后提醒（docs/17 §23.4 L1–L3）────────────────────────────
//
// The merge itself must stay a pure local `--no-ff`: detection is read-only and
// the caller (UI) is the one that tells the human to rebuild. No build runs here.

describe('merge · lib rebuild reminder', () => {
  async function projectWith(files: { readonly build?: string; readonly lib?: boolean }): Promise<MergeFixture> {
    const fixture = await checkedOutTargetFixture('lib-hint')
    if (files.build !== undefined) {
      await writeFile(join(fixture.repo, 'package.json'), JSON.stringify({ scripts: { build: files.build } }), 'utf8')
    }
    if (files.lib === true) {
      await mkdir(join(fixture.repo, 'lib'), { recursive: true })
      await writeFile(join(fixture.repo, 'lib', 'index.js'), 'old build\n', 'utf8')
    }
    await git(fixture.repo, 'add', '.')
    await git(fixture.repo, 'commit', '-qm', 'project files')
    return fixture
  }

  async function applyWith(fixture: MergeFixture): Promise<MergeApplyResult> {
    const preview = await previewRunMerge({ ...previewInputOf(fixture), ownerCwd: fixture.repo })
    assert.equal(preview.canMerge, true, `fixture must be mergeable: ${preview.reason ?? ''}`)
    return await applyRunMerge({
      ...previewInputOf(fixture),
      ownerCwd: fixture.repo,
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    })
  }

  test('L1: a tsdown build plus lib/ makes the success result carry the reminder', async () => {
    const fixture = await projectWith({ build: 'tsdown --config tsdown.config.ts', lib: true })
    const applied = await applyWith(fixture)
    assert.equal(applied.ok, true)
    assert.equal(applied.ok ? applied.libRebuildRequired : undefined, true)
    // The flag is durable: a page refresh reads it from the ledger, not from the
    // in-memory apply answer.
    const persisted = await readState(fixture.runRoot)
    assert.equal(persisted.merged?.libRebuildRequired, true)
    const mergedEvent = (await readEvents(fixture.runRoot)).find(event => event.type === 'run.merged')
    assert.equal(mergedEvent?.type === 'run.merged' ? mergedEvent.libRebuildRequired : undefined, true)
    // The merge is still exactly the local --no-ff the whitelist allows.
    const mergeCall = fixture.recording.calls.find(argv => argv[0] === 'merge')
    assert.deepEqual(mergeCall?.slice(0, 3), ['merge', '--no-ff', '--no-edit'])
  })

  test('L1b (P3): a target checkout that owns tsdown+lib/ also triggers the reminder', async () => {
    const fixture = await checkedOutTargetFixture('lib-hint-target')
    // The build lives in the branch checkout (dev), not in the owner checkout.
    await writeFile(join(fixture.worktree, 'package.json'), JSON.stringify({ scripts: { build: 'tsdown' } }), 'utf8')
    await mkdir(join(fixture.worktree, 'lib'), { recursive: true })
    await writeFile(join(fixture.worktree, 'lib', 'index.js'), 'old build\n', 'utf8')
    await git(fixture.worktree, 'add', '.')
    await git(fixture.worktree, 'commit', '-qm', 'target build files')
    const applied = await applyWith(fixture)
    assert.equal(applied.ok, true)
    assert.equal(applied.ok ? applied.libRebuildRequired : undefined, true)
  })

  test('L2: no lib/ or no tsdown build keeps the result unchanged', async () => {
    const noLib = await projectWith({ build: 'tsdown', lib: false })
    const withoutLib = await applyWith(noLib)
    assert.equal(withoutLib.ok, true)
    assert.equal(withoutLib.ok ? withoutLib.libRebuildRequired : undefined, undefined)

    const noTsdown = await projectWith({ build: 'vite build', lib: true })
    const withoutFlag = await applyWith(noTsdown)
    assert.equal(withoutFlag.ok, true)
    assert.equal(withoutFlag.ok ? withoutFlag.libRebuildRequired : undefined, undefined)
  })

  test('L3: a failed merge never claims a rebuild is needed', async () => {
    const fixture = await projectWith({ build: 'tsdown', lib: true })
    const failed = await applyRunMerge({
      ...previewInputOf(fixture),
      ownerCwd: fixture.repo,
      mergeToken: 'stale-token',
      confirm: 'merge',
    })
    assert.equal(failed.ok, false)
    assert.equal('libRebuildRequired' in failed, false)
  })
})

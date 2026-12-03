/**
 * W03: `guard.prepare` for a DSH host worktree (`docs/23` §4.2 items 2–4).
 *
 * Every case runs against a REAL temporary git repository: the whole point of
 * this card is that a `'dsh'` run must never create `.guard/worktrees/<id>`,
 * never write `.git/info/exclude`, and must have its `baselineDirty` recomputed
 * INSIDE the clean checkout the host created. Mocks would prove none of that.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { finalizeDshWorktreeRun, markSetupFailed, prepareGuardRun, recordActiveExecutor } from '../../src/host/goal-supervisor/create'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'
import { hasGit } from '../../src/host/goal-supervisor/git'
import { pluginDataRunRoot, pluginDataRunsRoot } from '../../src/host/goal-supervisor/run-location'
import type { GuardState, RunMeta } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** A real repository with one commit, so HEAD and a clean baseline both exist. */
async function gitRepo(): Promise<string> {
  const cwd = await tempRoot('dsh-prepare-')
  await run('git', ['init', '-q'], { cwd })
  await run('git', ['config', 'user.email', 'g@test'], { cwd })
  await run('git', ['config', 'user.name', 'g'], { cwd })
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await run('git', ['add', '.'], { cwd })
  await run('git', ['commit', '-qm', 'base'], { cwd })
  return cwd
}

async function currentBranch(cwd: string): Promise<string> {
  return (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim()
}

async function headSha(cwd: string): Promise<string> {
  return (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

async function stateOf(root: string): Promise<GuardState> {
  return await readJson<GuardState>(join(root, 'tasks.json'))
}

async function metaOf(root: string): Promise<RunMeta> {
  return await readJson<RunMeta>(join(root, 'run.json'))
}

async function eventsOf(root: string): Promise<Record<string, unknown>[]> {
  const raw = (await readFile(join(root, 'state.jsonl'), 'utf8')).trim()
  if (raw === '') return []
  return raw.split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

/** Create `branch` with one extra commit, then return to the branch HEAD was on. */
async function branchWithCommit(cwd: string, branch: string, file: string): Promise<string> {
  const original = await currentBranch(cwd)
  await run('git', ['checkout', '-q', '-b', branch], { cwd })
  await writeFile(join(cwd, file), 'only on this branch\n')
  await run('git', ['add', '.'], { cwd })
  await run('git', ['commit', '-qm', `${branch} only`], { cwd })
  const sha = await headSha(cwd)
  await run('git', ['checkout', '-q', original], { cwd })
  return sha
}

const card = {
  goal: '把 DSH 工作树接通',
  acceptance: '所有任务 DONE',
  discipline: '主会话只规划/分派/审查',
  tasks: 'T1 | 登记台账 | 文件存在;测试通过\nT2 | 收尾 | 目录骨架存在',
} as const

/**
 * A worktree created OUTSIDE the repository, exactly like `worktrees.create`
 * does: the host owns its pool, so the plugin must never assume `.agents/...`.
 */
async function createHostWorktree(repositoryRoot: string, runId: string): Promise<DshCreatedWorktree> {
  const pool = await tempRoot('dsh-host-pool-')
  const path = join(pool, runId)
  const branch = `guard/${runId}`
  await run('git', ['worktree', 'add', '-q', '-b', branch, path, 'HEAD'], { cwd: repositoryRoot })
  return { path, branch, baseCommit: await headSha(repositoryRoot), repositoryRoot }
}

describe('dsh worktree prepare (W03)', () => {
  test('dsh mode writes only the plugin-data ledger and never touches .guard/worktrees or .git/info/exclude', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const excludePath = join(cwd, '.git', 'info', 'exclude')
    const excludeBefore = await readFile(excludePath, 'utf8')
    const statusBefore = (await run('git', ['status', '--porcelain'], { cwd })).stdout

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
    })

    // ── Red A: the plugin must NOT provision its own checkout in dsh mode ───
    assert.equal(existsSync(join(cwd, '.guard', 'worktrees', prepared.runId)), false)
    assert.equal(existsSync(join(cwd, '.guard')), false)

    // The checkout and its local-only ignore are the host's business now.
    assert.equal(await readFile(excludePath, 'utf8'), excludeBefore)
    assert.equal((await run('git', ['status', '--porcelain'], { cwd })).stdout, statusBefore)

    assert.equal(prepared.storageMode, 'plugin-data')
    assert.equal(prepared.root, pluginDataRunRoot(home, prepared.runId))
    assert.equal(prepared.label, prepared.root)
    assert.equal(prepared.worktreeMode, 'dsh')
    assert.equal(prepared.worktreePending, true)
    assert.equal(prepared.worktreeBranch, `guard/${prepared.runId}`)
    assert.equal(prepared.worktreePath, undefined)

    const state = await stateOf(prepared.root)
    assert.deepEqual(state.worktree, {
      enabled: true,
      mode: 'dsh',
      pending: true,
      branch: `guard/${prepared.runId}`,
      // T3: the branch this run STARTED from (no explicit `from` → source HEAD).
      originBranch: await currentBranch(cwd),
    })

    const meta = await metaOf(prepared.root)
    assert.equal(meta.workspace, cwd)
    assert.equal(meta.sourceWorkspace, cwd)
    assert.equal(meta.worktreeMode, 'dsh')
    assert.equal(meta.worktreePending, true)
    assert.equal(meta.setup.worktree, undefined)
  })

  test('a source-dirty baseline is recorded at prepare and replaced by the clean checkout baseline at finalize', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    await writeFile(join(cwd, 'dirty-in-source.txt'), 'pre-existing work\n')

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-dsh-dirty',
    })
    const before = await stateOf(prepared.root)
    // The pollution this card starts from: the source checkout's dirty file is
    // the only baseline a prepare can know about.
    assert.deepEqual(Object.keys(before.baselineDirty ?? {}), ['dirty-in-source.txt'])
    assert.deepEqual(before.tasks.map(task => Object.keys(task.baselineDirty)), [
      ['dirty-in-source.txt'],
      ['dirty-in-source.txt'],
    ])

    const created = await createHostWorktree(cwd, prepared.runId)
    const { root } = await finalizeDshWorktreeRun({ home, runId: prepared.runId, created })
    assert.equal(root, prepared.root)

    const after = await stateOf(root)
    // ── Red B: a fresh worktree is clean, so the source baseline must vanish ─
    assert.deepEqual(after.baselineDirty, undefined)
    assert.equal('baselineDirty' in after, false)
    assert.deepEqual(after.tasks.map(task => task.baselineDirty), [{}, {}])
    assert.equal(after.worktree.pending, false)
    assert.equal(after.worktree.path, created.path)
  })

  test('defaults to dsh when the caller reports the service and the ledger is plugin-data', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      dshHome: home,
      dshWorktreeAvailable: true,
    })

    // ── Red C: no explicit mode still means the host owns the checkout ──────
    assert.equal(existsSync(join(cwd, '.guard', 'worktrees', prepared.runId)), false)
    assert.equal(existsSync(join(cwd, '.guard')), false)
    assert.equal(prepared.worktreeMode, 'dsh')
    assert.equal(prepared.worktreePending, true)
    assert.equal(prepared.worktreeBranch, `guard/${prepared.runId}`)
    assert.equal(prepared.worktreePath, undefined)
    const state = await stateOf(prepared.root)
    assert.equal(state.worktree.mode, 'dsh')
    assert.equal(state.worktree.pending, true)
  })

  test('refuses an explicit dsh mode without plugin-data storage', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')

    // No harness home at all: the default layout is legacy-docs, which cannot
    // host a pending DSH worktree.
    await assert.rejects(
      () => prepareGuardRun(cwd, { ...card, worktree: true, worktreeMode: 'dsh' }),
      (error: unknown) => error instanceof Error && error.message === 'dsh worktree requires plugin-data storage',
    )
    assert.equal(existsSync(join(cwd, '.guard')), false)
    assert.equal(existsSync(join(cwd, 'docs', 'guard')), false)

    // A home that exists but an explicitly legacy layout must be refused too.
    await assert.rejects(
      () => prepareGuardRun(cwd, {
        ...card,
        worktree: true,
        worktreeMode: 'dsh',
        dshHome: home,
        storageMode: 'legacy-docs',
      }),
      (error: unknown) => error instanceof Error && error.message === 'dsh worktree requires plugin-data storage',
    )
    assert.equal(existsSync(pluginDataRunsRoot(home)), false)
    assert.equal(existsSync(join(cwd, 'docs', 'guard')), false)
  })

  test('falls back to the plugin worktree when the DSH service is not reported', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')

    const prepared = await prepareGuardRun(cwd, { ...card, worktree: true, dshHome: home })

    const worktree = prepared.worktreePath ?? ''
    assert.equal(worktree, join(cwd, '.guard', 'worktrees', prepared.runId))
    assert.ok(existsSync(join(worktree, '.git')))
    assert.match(await readFile(join(cwd, '.git', 'info', 'exclude'), 'utf8'), /^\.guard\/$/m)
    assert.equal(prepared.worktreeMode, undefined)
    assert.equal(prepared.worktreePending, undefined)
    assert.equal(prepared.storageMode, 'plugin-data')
    const state = await stateOf(prepared.root)
    assert.deepEqual(state.worktree, {
      enabled: true,
      path: worktree,
      branch: `guard/${prepared.runId}`,
      // T3: no explicit `from`, so the frozen origin is the source HEAD branch.
      originBranch: await currentBranch(cwd),
    })

    // An explicit `false` is the same fallback, never a half-enabled dsh run.
    const explicit = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      dshHome: home,
      dshWorktreeAvailable: false,
      runId: '20261129-fallback-false',
    })
    assert.notEqual(explicit.worktreeMode, 'dsh')
    assert.equal(explicit.worktreePath, join(cwd, '.guard', 'worktrees', explicit.runId))
  })

  test('rejects an unsafe worktree base branch and keeps the original value in the message', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    for (const ref of ['-evil', 'a..b', 'a b', 'foo.lock']) {
      await assert.rejects(
        () => prepareGuardRun(cwd, {
          ...card,
          worktree: true,
          worktreeMode: 'dsh',
          dshHome: home,
          worktreeFrom: ref,
        }),
        (error: unknown) => error instanceof Error
          && /worktree base branch is invalid/.test(error.message)
          && error.message.includes(ref),
        `expected ${JSON.stringify(ref)} to be refused`,
      )
    }
    // A refused base branch writes nothing at all.
    assert.equal(existsSync(join(cwd, '.guard')), false)
    assert.equal(existsSync(pluginDataRunsRoot(home)), false)
  })

  test('keeps an explicit dsh run id retry idempotent', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const from = await currentBranch(cwd)
    const input = {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      worktreeFrom: from,
      runId: '20261129-dsh-retry',
    } as const

    const first = await prepareGuardRun(cwd, input)
    const firstState = await stateOf(first.root)
    const firstMeta = await metaOf(first.root)

    const second = await prepareGuardRun(cwd, input)

    assert.equal(second.root, first.root)
    assert.equal(first.worktreeFrom, from)
    assert.equal(second.worktreeFrom, from)
    assert.equal(existsSync(join(cwd, '.guard')), false)
    const secondState = await stateOf(second.root)
    assert.equal(secondState.worktree.pending, true)
    assert.equal(secondState.worktree.mode, 'dsh')
    assert.equal(secondState.worktree.branch, firstState.worktree.branch)
    assert.equal(secondState.worktree.from, from)
    assert.equal(secondState.createdAt, firstState.createdAt)
    const secondMeta = await metaOf(second.root)
    assert.equal(secondMeta.worktreePending, true)
    assert.equal(secondMeta.worktreeMode, 'dsh')
    assert.equal(secondMeta.createdAt, firstMeta.createdAt)
    assert.equal(secondMeta.sourceWorkspace, cwd)
  })

  test('refuses to finalize a missing or mismatched run id without writing anything', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-dsh-one',
    })
    const created = await createHostWorktree(cwd, prepared.runId)
    const snapshot = async (): Promise<string[]> => [
      await readFile(join(prepared.root, 'tasks.json'), 'utf8'),
      await readFile(join(prepared.root, 'run.json'), 'utf8'),
      await readFile(join(prepared.root, 'state.jsonl'), 'utf8'),
    ]

    const before = await snapshot()
    await assert.rejects(
      () => finalizeDshWorktreeRun({ home, runId: '20261129-does-not-exist', created }),
      /supervisor run is missing for this workspace/,
    )
    assert.deepEqual(await snapshot(), before)

    // A run.json recorded for ANOTHER run id must never be adopted.
    const metaPath = join(prepared.root, 'run.json')
    const tampered = { ...await readJson<RunMeta>(metaPath), runId: '20261129-someone-else' }
    await writeFile(metaPath, JSON.stringify(tampered), 'utf8')
    const afterTamper = await snapshot()
    await assert.rejects(
      () => finalizeDshWorktreeRun({ home, runId: prepared.runId, created }),
      /supervisor run is missing for this workspace/,
    )
    assert.deepEqual(await snapshot(), afterTamper)

    // A payload missing one of the four mandatory fields is refused up front.
    await writeFile(metaPath, JSON.stringify({ ...tampered, runId: prepared.runId }), 'utf8')
    const restored = await snapshot()
    await assert.rejects(
      () => finalizeDshWorktreeRun({
        home,
        runId: prepared.runId,
        created: { ...created, path: '' },
      }),
      /created worktree is invalid/,
    )
    assert.deepEqual(await snapshot(), restored)
  })

  test('finalize rewrites workspace/sourceWorkspace/setup and appends worktree.created', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const from = await currentBranch(cwd)
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      worktreeFrom: from,
      runId: '20261129-dsh-final',
    })
    const created = await createHostWorktree(cwd, prepared.runId)
    const at = 1764000000123

    const { root } = await finalizeDshWorktreeRun({ home, runId: prepared.runId, created, now: at })
    assert.equal(root, prepared.root)

    const meta = await metaOf(root)
    assert.equal(meta.runId, prepared.runId)
    assert.equal(meta.workspace, created.path)
    assert.equal(meta.sourceWorkspace, created.repositoryRoot)
    assert.equal(meta.worktreeMode, 'dsh')
    assert.equal(meta.worktreePending, false)
    assert.equal(meta.setup.worktree, true)
    assert.equal(meta.setup.goal, false)
    assert.equal(meta.setup.anchors, false)
    assert.equal(meta.setup.guard, false)
    assert.equal(meta.setup.firstMessage, false)
    assert.equal(meta.updatedAt, at)

    const state = await stateOf(root)
    assert.deepEqual(state.worktree, {
      enabled: true,
      mode: 'dsh',
      pending: false,
      path: created.path,
      branch: created.branch,
      baseCommit: created.baseCommit,
      repositoryRoot: created.repositoryRoot,
      from,
      // T3: the explicit base is the origin, and finalize must pass it through.
      originBranch: from,
    })
    assert.equal(state.updatedAt, at)

    const events = await eventsOf(root)
    const last = events.at(-1) ?? {}
    assert.equal(last.type, 'worktree.created')
    assert.equal(last.mode, 'dsh')
    assert.equal(last.path, created.path)
    assert.equal(last.branch, created.branch)
    assert.equal(last.baseCommit, created.baseCommit)
    assert.equal(last.repositoryRoot, created.repositoryRoot)
    assert.equal(last.at, at)
  })

  test('keeps the legacy plugin worktree layout byte-for-byte when mode is plugin', async () => {
    const cwd = await gitRepo()

    const prepared = await prepareGuardRun(cwd, { ...card, worktree: true, worktreeMode: 'plugin' })

    const worktree = prepared.worktreePath ?? ''
    assert.equal(worktree, join(cwd, '.guard', 'worktrees', prepared.runId))
    assert.ok(existsSync(join(worktree, '.git')))
    assert.equal(prepared.root, join(worktree, 'docs', 'guard', prepared.runId))
    assert.equal(prepared.storageMode, 'legacy-docs')
    assert.equal(prepared.worktreeMode, undefined)
    assert.equal(prepared.worktreePending, undefined)
    assert.match(await readFile(join(cwd, '.git', 'info', 'exclude'), 'utf8'), /^\.guard\/$/m)

    const state = await stateOf(prepared.root)
    assert.deepEqual(state.worktree, {
      enabled: true,
      path: worktree,
      branch: `guard/${prepared.runId}`,
      // T3 additive field: still no `mode`, no `pending`, no `from`.
      originBranch: await currentBranch(cwd),
    })
    const meta = await metaOf(prepared.root)
    assert.equal(meta.worktreeMode, undefined)
    assert.equal(meta.worktreePending, undefined)
    assert.equal(meta.sourceWorkspace, undefined)
  })

  test('plugin mode creates its checkout from worktreeFrom and records it', async () => {
    const cwd = await gitRepo()
    const devSha = await branchWithCommit(cwd, 'dev', 'dev-only.txt')

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'plugin',
      worktreeFrom: 'dev',
      runId: '20261129-plugin-from',
    })

    const worktree = prepared.worktreePath ?? ''
    assert.equal(worktree, join(cwd, '.guard', 'worktrees', prepared.runId))
    // The checkout starts at `dev`'s commit, not at the source HEAD: a base
    // branch the dialog offered and the human chose must never be ignored.
    assert.equal((await run('git', ['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim(), devSha)
    assert.ok(existsSync(join(worktree, 'dev-only.txt')))
    assert.equal((await currentBranch(worktree)), `guard/${prepared.runId}`)

    const state = await stateOf(prepared.root)
    assert.equal(state.worktree.from, 'dev')
    assert.equal(state.worktree.mode, undefined)
    assert.equal(state.worktree.pending, undefined)
  })

  test('plugin mode without worktreeFrom keeps the legacy ledger and checkout shape', async () => {
    const cwd = await gitRepo()
    const sourceHead = await headSha(cwd)

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'plugin',
      runId: '20261129-plugin-no-from',
    })

    const worktree = prepared.worktreePath ?? ''
    assert.equal((await run('git', ['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim(), sourceHead)

    const state = await stateOf(prepared.root)
    // Exactly the historical keys plus T3's frozen origin branch, in any order:
    // no `mode`, no `pending`, no `from` when the human did not pick a base.
    assert.deepEqual(Object.keys(state.worktree).sort(), ['branch', 'enabled', 'originBranch', 'path'])
    assert.equal(state.worktree.originBranch, await currentBranch(cwd))
    assert.equal('from' in state.worktree, false)
    assert.equal(state.worktree.mode, undefined)
    assert.equal(state.worktree.pending, undefined)

    const meta = await metaOf(prepared.root)
    assert.deepEqual(
      Object.keys(meta).filter(key => key === 'sourceWorkspace' || key === 'worktreeMode' || key === 'worktreePending'),
      [],
    )
    assert.equal(prepared.worktreeMode, undefined)
    assert.equal(prepared.worktreePending, undefined)
  })

  test('plugin mode refuses an unsafe worktreeFrom before writing anything', async () => {
    const cwd = await gitRepo()

    await assert.rejects(
      () => prepareGuardRun(cwd, {
        ...card,
        worktree: true,
        worktreeMode: 'plugin',
        worktreeFrom: '-evil',
      }),
      (error: unknown) => error instanceof Error && error.message === 'worktree base branch is invalid: -evil',
    )
    assert.equal(existsSync(join(cwd, '.guard')), false)
    assert.equal(existsSync(join(cwd, 'docs', 'guard')), false)
  })

  test('refuses a dsh prepare when the same run id already owns a plugin checkout', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const plugin = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'plugin',
      runId: '20261129-dsh-collide',
    })
    assert.ok(existsSync(join(plugin.worktreePath ?? '', '.git')))

    // One run id may live in at most one checkout mode: a dsh ledger in plugin
    // data next to an unrelated `.guard/worktrees` ledger would fork the run.
    await assert.rejects(
      () => prepareGuardRun(cwd, {
        ...card,
        worktree: true,
        worktreeMode: 'dsh',
        dshHome: home,
        runId: '20261129-dsh-collide',
      }),
      /run already exists in a worktree/,
    )
    assert.equal(existsSync(pluginDataRunRoot(home, '20261129-dsh-collide')), false)
  })

  test('finalizes the same created worktree twice without losing the clean baseline', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    await writeFile(join(cwd, 'dirty-in-source.txt'), 'pre-existing work\n')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-dsh-twice',
    })
    const created = await createHostWorktree(cwd, prepared.runId)

    await finalizeDshWorktreeRun({ home, runId: prepared.runId, created })
    const second = await finalizeDshWorktreeRun({ home, runId: prepared.runId, created })
    assert.equal(second.root, prepared.root)

    const state = await stateOf(second.root)
    assert.equal(state.worktree.pending, false)
    assert.equal(state.worktree.path, created.path)
    assert.deepEqual(state.baselineDirty, undefined)
    assert.deepEqual(state.tasks.map(task => task.baselineDirty), [{}, {}])
    const events = await eventsOf(second.root)
    assert.equal(events.filter(event => event.type === 'worktree.created').length, 2)
  })

  test('records a worktree setup failure through markSetupFailed', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-dsh-fail',
    })

    // R5 · The answer is the EVIDENCE, not decoration: `true` means the record was
    // rewritten, and the caller that reports "the diagnosis is on disk" must have
    // exactly that value (a silent `undefined` made a no-op look like a write).
    assert.equal(
      await markSetupFailed(cwd, prepared.runId, 'worktree', 'worktrees.create failed: WORKTREE_TIMEOUT', home),
      true,
      'a written setup failure answers true',
    )

    const meta = await metaOf(prepared.root)
    assert.equal(meta.phase, 'setup-failed')
    assert.equal(meta.setup.failedStep, 'worktree')
    assert.equal(meta.setup.errorMessage, 'worktrees.create failed: WORKTREE_TIMEOUT')
    const events = await eventsOf(prepared.root)
    const last = events.at(-1) ?? {}
    assert.equal(last.type, 'setup.failed')
    assert.equal(last.step, 'worktree')
    assert.equal(last.message, 'worktrees.create failed: WORKTREE_TIMEOUT')
    // Still zero plugin-owned checkouts in the source project.
    assert.equal(existsSync(join(cwd, '.guard')), false)
  })

  // …and the TOCTOU window answers `false` instead of throwing or looking like a
  // write: nothing was written, and the caller must be able to say so.
  test('markSetupFailed answers false when the record is gone (nothing was written)', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-dsh-fail-gone',
    })
    await rm(join(prepared.root, 'run.json'))

    assert.equal(
      await markSetupFailed(cwd, prepared.runId, 'worktree', 'worktrees.create failed: WORKTREE_TIMEOUT', home),
      false,
      'a missing record is "not written", never a silent success',
    )
    assert.equal(existsSync(join(prepared.root, 'run.json')), false, 'and the call did not resurrect it')
    // No `setup.failed` event may be invented for a write that never landed.
    const events = await eventsOf(prepared.root)
    assert.equal(events.filter(event => event.type === 'setup.failed').length, 0)
  })
})

/**
 * P1-1 · `markSetupFailed` 的归属门：**同一个仓库或同一个非 git 目录**。
 *
 * `prepareGuardRun` 允许非 git 目录建 plugin-data 台账（`worktree` 需要 git，
 * `storageMode:'plugin-data'` 只需要 `dshHome`），此时 `meta.workspace` 就是那个
 * 非 git 目录 —— 那是这条台账唯一能提供的归属证明。归属门当时只问
 * `sameRepositoryOf`，而它靠 `git rev-parse --git-common-dir`：非 git 目录恒
 * `null` → 门恒 `false`。于是非 git 项目的 `setup-failed` 诊断**永远写不进去**，
 * `run.json.phase` 停在 `ready`，调用方（`control.start` 的 catch）也就无从报告
 * 「诊断已落盘」。
 *
 * 判据仍是 fail-closed：`owner === ''` 一律拒；两端都能证明「不是 git 仓」时才
 * 退回目录相等；一端 git 一端非 git 一律拒（跨仓/跨布局绝不因放宽而放行）。
 */
describe('markSetupFailed 归属门（同一个仓库或同一个非 git 目录）', () => {
  test('非 git 目录上 prepare 出来的 plugin-data 台账仍能写入 setup-failed', async () => {
    const cwd = await tempRoot('dsh-plain-')
    const home = await tempRoot('dsh-plain-home-')
    assert.equal(existsSync(join(cwd, '.git')), false, 'the fixture really is not a git checkout')
    assert.equal(await hasGit(cwd), false, 'and git agrees')

    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: false,
      dshHome: home,
      runId: '20261129-plain-dir',
    })
    assert.equal(prepared.storageMode, 'plugin-data', 'a plain directory still gets the shared layout')
    const before = await metaOf(prepared.root)
    assert.equal(before.phase, 'ready')
    assert.equal(before.workspace, cwd, 'the ledger records the non-git directory as its only owner')

    assert.equal(
      await markSetupFailed(cwd, prepared.runId, 'anchors', 'boom', home),
      true,
      'a non-git ledger that proves it is THIS directory is written',
    )
    const after = await metaOf(prepared.root)
    assert.equal(after.phase, 'setup-failed', 'so the diagnosis reaches run.json instead of stalling at ready')
    assert.equal(after.setup.failedStep, 'anchors')
    assert.equal(after.setup.errorMessage, 'boom')
    const last = (await eventsOf(prepared.root)).at(-1) ?? {}
    assert.equal(last.type, 'setup.failed')
    assert.equal(last.step, 'anchors')
  })

  /**
   * 守门一 · 收紧过头会放行跨仓：release 后 `workspace` = 宿主建的检出，
   * `sourceWorkspace` = 源仓。检出被换成**另一个仓库**的检出时，调用方传进来的
   * `cwd` 正是那条记录里的路径（`locateRunRoot` 按字符串就认它），所以归属门是
   * 唯一还在拦的东西 —— 它必须仍然答 `false`，并且一个字节都不写。
   */
  test('检出被换成异仓（真 git）时仍拒绝写入，且台账字节不变', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-foreign-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId: '20261129-foreign-checkout',
    })
    const created = await createHostWorktree(cwd, prepared.runId)
    await finalizeDshWorktreeRun({ home, runId: prepared.runId, created })
    const foreign = await gitRepo()
    // The host path now holds ANOTHER repository's checkout (a retargeted link is
    // how this happens in practice). The record still spells the same path.
    await rm(created.path, { recursive: true, force: true })
    await symlink(foreign, created.path, 'dir')
    const metaPath = join(prepared.root, 'run.json')
    const eventsPath = join(prepared.root, 'state.jsonl')
    const before = { meta: await readFile(metaPath), events: await readFile(eventsPath) }

    assert.equal(
      await markSetupFailed(created.path, prepared.runId, 'worktree', 'worktrees.create failed', home),
      false,
      'one git end and one foreign git end is a different repository, never "mine"',
    )
    assert.deepEqual(await readFile(metaPath), before.meta, 'the refusal wrote no byte of run.json')
    assert.deepEqual(await readFile(eventsPath), before.events, 'and nothing was appended to the event stream')
    const after = await metaOf(prepared.root)
    assert.equal(after.phase, 'ready', 'the run is never relabelled behind the refusal')
    assert.equal(after.setup.failedStep, undefined)
  })

  // 守门二 · `owner === ''` 的 plugin-data 台账（旧版本或手工改写的形状）在
  // `ownedBy` 眼里对任何目录都成立，所以它只能停在「未证明」上：写入口必须拒。
  test('owner === \'\' 的 plugin-data 台账仍拒绝写入', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-ownerless-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: false,
      dshHome: home,
      runId: '20261129-ownerless',
    })
    const metaPath = join(prepared.root, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    delete meta.workspace
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
    const before = { meta: await readFile(metaPath), events: await readFile(join(prepared.root, 'state.jsonl')) }

    assert.equal(
      await markSetupFailed(cwd, prepared.runId, 'anchors', 'boom', home),
      false,
      'a plugin-data ledger that records no owner is never written',
    )
    assert.deepEqual(await readFile(metaPath), before.meta, 'its bytes are untouched')
    assert.deepEqual(await readFile(join(prepared.root, 'state.jsonl')), before.events, 'and so is its event stream')
  })
})

/**
 * P2-1 · `runStoreFor` 的归属门。
 *
 * `locateRunRoot({ workspace: cwd })` 里的归属判断是 `ownedBy` 的**目录**比较，
 * 而 `ownedBy` 对一条没有 `workspace` 字段的台账直接答「是」（旧版本构建、手工
 * 改写的形状）。plugin-data 是**所有仓库共用**的一个目录，于是
 * `recordActiveExecutor` / `markFirstMessageDelivered` 会把另一仓库的同名台账
 * 当成本仓的写进去。`markSetupFailed` 已经关掉的是同一扇门，这两个写入口还开着。
 */
describe('runStoreFor 归属门（plugin-data 不得命中无 owner 台账）', () => {
  test('runStoreFor 绝不命中无 owner 的 plugin-data 台账', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-ownerless-home-')
    const runId = '20261129-ownerless-foreign'
    const root = pluginDataRunRoot(home, runId)
    await mkdir(root, { recursive: true })
    // 另一个仓库手工留下的台账：只有 runId，没有 workspace / sourceWorkspace。
    await writeFile(join(root, 'run.json'), `${JSON.stringify({ version: 1, runId, phase: 'running' }, null, 2)}\n`, 'utf8')
    // 故意写成紧凑格式：任何一次 `mutate` 都会把它重排成 2 空格缩进。
    await writeFile(join(root, 'tasks.json'), `${JSON.stringify({
      runId,
      status: 'active',
      goalHash: 'theirs',
      parallel: 1,
      enforcement: 'warn-only',
      milestoneEvery: 0,
      tasks: [{
        id: 'T1',
        title: '另一个仓库的任务',
        status: 'TODO',
        scope: [],
        acceptance: [],
        probes: [],
        requiredProbes: [],
        dependsOn: [],
        evidence: [],
        baselineDirty: {},
      }],
      worktree: { enabled: false },
      updatedAt: 1,
    })}\n`, 'utf8')
    await writeFile(join(root, 'state.jsonl'), `${JSON.stringify({ type: 'prepared', at: 1 })}\n`, 'utf8')
    const before = {
      meta: await readFile(join(root, 'run.json')),
      tasks: await readFile(join(root, 'tasks.json')),
      events: await readFile(join(root, 'state.jsonl')),
      entries: (await readdir(root)).sort(),
    }

    await recordActiveExecutor(cwd, runId, { provider: 'p9', model: 'm9' }, home)

    assert.deepEqual(await readFile(join(root, 'run.json')), before.meta, 'run.json 一个字节都不能变')
    assert.deepEqual(await readFile(join(root, 'tasks.json')), before.tasks, 'tasks.json 也不能被重排或写入')
    assert.deepEqual(await readFile(join(root, 'state.jsonl')), before.events, '事件流不变')
    assert.deepEqual((await readdir(root)).sort(), before.entries, '台账目录没有新增文件（例如 TASKS.md）')
    // 回落的历史路径是「读不到就 no-op」，所以它也不能被创建出来。
    assert.equal(existsSync(join(cwd, 'docs', 'guard', runId)), false, '回落路径只读，不得凭空建目录')
  })

  // 正例守门 · 归属成立时行为必须逐字节不变：本仓自己的 plugin-data 台账照写。
  test('runStoreFor 仍能命中本仓带 owner 的 plugin-data 台账', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-owner-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: false,
      dshHome: home,
      runId: '20261129-owner-self',
    })
    assert.equal(prepared.storageMode, 'plugin-data')
    assert.equal((await metaOf(prepared.root)).workspace, cwd)

    await recordActiveExecutor(cwd, prepared.runId, { provider: 'p9', model: 'm9' }, home)

    const state = await stateOf(prepared.root)
    assert.equal(state.activeExecutor?.provider, 'p9', '本仓台账真的被写到了')
    assert.equal(state.activeExecutor?.model, 'm9')
  })

  // 正例守门 · `docs/guard` 与 `.guard/runs` 的归属证明是文件自己的位置，
  // 它们从来没有 `workspace` 字段，不能被新门口误杀。
  test('in-workspace 布局不受影响', async () => {
    const cwd = await gitRepo()
    const home = await tempRoot('dsh-inws-home-')
    const prepared = await prepareGuardRun(cwd, {
      ...card,
      worktree: false,
      dshHome: home,
      storageMode: 'legacy-docs',
      runId: '20261129-in-workspace',
    })
    assert.equal(prepared.storageMode, 'legacy-docs')
    assert.equal(prepared.root, join(cwd, 'docs', 'guard', prepared.runId))

    await recordActiveExecutor(cwd, prepared.runId, { provider: 'p8', model: 'm8' }, home)

    const state = await stateOf(prepared.root)
    assert.equal(state.activeExecutor?.provider, 'p8', '文件自己的位置就是归属证明')
  })
})

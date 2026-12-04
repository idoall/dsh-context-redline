import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, symlinkSync, unlinkSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test, vi } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { attachSupervisor, findRunForSession } from '../../src/host/goal-supervisor/attach'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { rollbackRun } from '../../src/host/goal-supervisor/rollback'
import { changedPaths } from '../../src/host/goal-supervisor/git'
import { captureRollbackBackup } from '../../src/host/goal-supervisor/patch'
import {
  configureRealpathCache, guardDirRelOf, locateRunRoot, runDirLabel, runRootFor, scanRuns, storageModeOf,
} from '../../src/host/goal-supervisor/run-location'
import { notesSnapshot } from '../../src/host/goal-supervisor/evidence'
import { GUARD_SCHEMA_VERSION, type GuardState, type RunMeta } from '../../src/host/goal-supervisor/schema'

/**
 * Every `realpath` the module under test asks for, in order.
 *
 * "One poll costs one resolution per spelling" cannot be inferred from a result
 * (a naive re-resolution answers identically), so it has to be MEASURED. The
 * wrapper delegates to the real `fs.realpath`, so every fixture stays real.
 */
const realpathCalls = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const real = actual.realpath as (path: string, options?: unknown) => Promise<string>
  return {
    ...actual,
    async realpath(path: string, options?: unknown): Promise<string> {
      realpathCalls.paths.push(path)
      return await real(path, options)
    },
  }
})

const git = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function repo(): Promise<string> {
  const cwd = await temp('guard-storage-')
  await git('git', ['init', '-q'], { cwd })
  await git('git', ['config', 'user.email', 'guard@test'], { cwd })
  await git('git', ['config', 'user.name', 'guard'], { cwd })
  await writeFile(join(cwd, 'a.ts'), 'base')
  await git('git', ['add', '.'], { cwd })
  await git('git', ['commit', '-qm', 'base'], { cwd })
  return cwd
}

const card = {
  goal: '把存储瘦身做完',
  acceptance: '台账不写进用户仓库',
  discipline: '主会话只规划/分派/审查',
  tasks: 'T1 | 一 | 通过 | a.ts',
}

/** Every file under `dir`, `.git` excluded. */
async function treeFiles(dir: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (current: string): Promise<void> => {
    let entries: Dirent[] = []
    try { entries = await readdir(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(current, String(entry.name))
      if (entry.isDirectory()) {
        if (String(entry.name) === '.git' || String(entry.name) === 'node_modules') continue
        await walk(full)
        continue
      }
      found.push(full)
    }
  }
  await walk(dir)
  return found
}

async function patchesUnder(dir: string): Promise<string[]> {
  return (await treeFiles(dir)).filter(path => /blocked-.*\.patch$|rollback.*\.patch$/.test(path))
}

function hostCtx(home: string | null): { get(name: string): unknown } {
  return {
    get(name: string) {
      if (name !== 'dshHomePath' || home === null) return undefined
      return (...segments: string[]) => join(home, ...segments)
    },
  }
}

type GuardFn = (exec: Record<string, unknown>) => string | undefined

function toolsCtx(holder: { guard?: GuardFn }) {
  return {
    get(name: string) {
      if (name === 'tools') return { guard: (fn: GuardFn) => { holder.guard = fn } }
      return undefined
    },
    on() {},
  }
}

async function markSession(root: string, sessionId: string, storageMode?: string): Promise<void> {
  const metaPath = join(root, 'run.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
  await writeFile(metaPath, JSON.stringify({ ...meta, sessionId, ...(storageMode === undefined ? {} : { storageMode }) }, null, 2), 'utf8')
}

function notesWithDeclarations(body: string): string {
  const lines = ['# T1 · 一', '', '- 状态：TODO', '- 允许改动：`a.ts`', '- 验收：', '  - 通过', '- 证据：（待补）', '']
  lines.push('## 完成声明', '', '第1段声明已被取代。', '')
  lines.push('## 完成声明', '', body, '')
  return lines.join('\n')
}

describe('goal-supervisor storage modes', () => {
  test('a new run lives in plugin data and leaves the workspace untouched', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const before = await changedPaths(cwd, '')
    const prepared = await prepareGuardRun(cwd, { ...card, dshHome: home } as never)
    const expectedRoot = join(home, 'dsh-context-redline', 'runs', prepared.runId)
    assert.equal((prepared as { storageMode?: string }).storageMode, 'plugin-data')
    assert.equal(prepared.root, expectedRoot)
    assert.equal(existsSync(join(expectedRoot, 'run.json')), true)
    const meta = JSON.parse(await readFile(join(expectedRoot, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.storageMode, 'plugin-data')
    assert.equal(meta.workspace, cwd, 'the ledger records which checkout it belongs to')
    // The whole point of L2 machine/actor separation: the user's repository gains nothing.
    assert.deepEqual(await changedPaths(cwd, ''), before)
    assert.equal(existsSync(join(cwd, 'docs')), false, 'no docs/guard ledger in the workspace')
  })

  test('attach finds a plugin-data run and allows only record files inside its absolute root', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const prepared = await prepareGuardRun(cwd, { ...card, dshHome: home, enforcement: 'enforce' } as never)
    await markSession(prepared.root, 'sess-plugin', 'plugin-data')
    const holder: { guard?: GuardFn } = {}
    const contexts: { text: () => string }[] = []
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: (exec: Record<string, unknown>) => string | undefined) => { holder.guard = fn } }
        if (name === 'systemPrompt') return { context: (input: { text: () => string }) => { contexts.push(input) } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({
      ctx: hostCtx(home) as never,
      agentCtx: agentCtx as never,
      agent: { id: 'sess-plugin' } as never,
      runId: prepared.runId,
      cwd,
    })
    const runRoot = join(home, 'dsh-context-redline', 'runs', prepared.runId)
    const deny = (path: string): string | undefined => holder.guard?.({ name: 'write', arguments: { file_path: path } })
    assert.equal(deny(join(runRoot, 'tasks', 'T1', 'notes.md')), undefined)
    assert.equal(deny(join(runRoot, 'review', 'round-1.md')), undefined)
    assert.equal(deny(join(runRoot, 'requests', 'scope-T1-1.json')), undefined)
    assert.match(deny(join(runRoot, 'tasks.json')) ?? '', /只允许写/)
    assert.match(deny(join(runRoot, 'run.json')) ?? '', /只允许写/)
    // The model is told the REAL writable location, not docs/guard/<id>.
    assert.ok(contexts.some(context => context.text().includes(runRoot)), 'anchor names the real run root')
    const found = await findRunForSession(cwd, 'sess-plugin', home)
    assert.equal(found?.runId, prepared.runId)
    const summary = await findSupervisorRun(cwd, 'sess-plugin', home)
    assert.equal(summary?.runId, prepared.runId)
  })
})

describe('goal-supervisor blocked patches', () => {
  test('three blocked audits leave no blocked patch in the workspace', async () => {
    const cwd = await repo()
    for (let round = 0; round < 3; round += 1) {
      const prepared = await prepareGuardRun(cwd, { ...card, runId: `blocked-${round}` })
      await writeFile(join(cwd, 'a.ts'), `dirty ${round}`)
      await mkdir(join(prepared.root, 'requests'), { recursive: true })
      await writeFile(join(prepared.root, 'requests', 'scope-T1-1.json'), JSON.stringify({
        version: GUARD_SCHEMA_VERSION, id: 'scope-T1-1', taskId: 'T1', requestedBy: 'main',
        reason: '需要改敏感文件', addedPaths: ['.env'], evidenceIds: [], requiresHuman: false,
        status: 'pending', createdAt: round,
      }), 'utf8')
      const holder: { guard?: GuardFn } = {}
      const attached = await attachSupervisor({
        ctx: { get: () => undefined } as never,
        agentCtx: toolsCtx(holder) as never,
        agent: { id: `sess-blocked-${round}` } as never,
        runId: prepared.runId,
        cwd,
      })
      await attached.handler()
      const state = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as GuardState
      assert.equal(state.tasks[0]?.status, 'BLOCKED')
      assert.ok(state.tasks[0]?.blocked?.reason.includes('范围变更'))
      assert.ok(state.tasks[0]?.blocked?.next !== undefined)
    }
    assert.deepEqual(await patchesUnder(cwd), [], 'blocking no longer captures a worktree patch')
  })
})

describe('goal-supervisor claim json', () => {
  test('a 6 KB declaration is kept whole in a claim under 16KB', async () => {
    const cwd = await repo()
    const prepared = await prepareGuardRun(cwd, card)
    const notesPath = join(prepared.root, 'tasks', 'T1', 'notes.md')
    // 2,000 Chinese characters are ~6,000 UTF-8 bytes: the old 4 KB claim
    // ceiling cut this declaration, the 16 KB ceiling must not.
    const body = '验'.repeat(2000)
    const notes = notesWithDeclarations(body)
    const declaration = notesSnapshot(notes).declaration
    assert.notEqual(declaration, null)
    const declarationBytes = Buffer.byteLength(declaration ?? '', 'utf8')
    assert.ok(declarationBytes >= 5_900 && declarationBytes < 16_384, `fixture declaration is ~6 KB, got ${declarationBytes}`)
    await writeFile(notesPath, notes, 'utf8')
    await writeFile(join(cwd, 'a.ts'), 'done work')
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: toolsCtx({}) as never,
      agent: { id: 'sess-claim' } as never,
      runId: prepared.runId,
      cwd,
    })
    await attached.handler()
    const claimPath = join(prepared.root, 'tasks', 'T1', 'claim.json')
    const claimText = await readFile(claimPath, 'utf8')
    const claim = JSON.parse(claimText) as {
      version: number
      taskId: string
      declaration: string
      declarationHash: string
      changedPaths: string[]
      evidencePointers: string[]
      notesBytes: number
      updatedAt: number
    }
    assert.ok(Buffer.byteLength(claimText, 'utf8') <= 16_384, `claim.json must stay under 16KB: ${Buffer.byteLength(claimText, 'utf8')}`)
    assert.equal(claim.version, 1)
    assert.equal(claim.taskId, 'T1')
    assert.ok(claim.declaration.includes(body), 'a 6 KB declaration must be stored whole')
    assert.ok(!claim.declaration.includes('第1段声明'), 'the superseded declaration is not copied')
    assert.ok(!claim.declaration.includes('已截断'), 'a declaration under 16 KB must not be marked truncated')
    assert.equal(claim.declaration, declaration, 'the stored declaration is byte-identical to the latest section')
    assert.ok(Buffer.byteLength(claim.declaration, 'utf8') <= 16_384)
    assert.equal(claim.declarationHash, notesSnapshot(notes).declarationHash)
    assert.equal(claim.notesBytes, Buffer.byteLength(notes, 'utf8'))
    assert.deepEqual(claim.changedPaths, ['a.ts'])
    assert.ok(claim.evidencePointers.length <= 30)
    assert.equal(typeof claim.updatedAt, 'number')
  })

  test('an oversized declaration is truncated with the 16KB note and the claim still fits', async () => {
    const cwd = await repo()
    const prepared = await prepareGuardRun(cwd, card)
    const notesPath = join(prepared.root, 'tasks', 'T1', 'notes.md')
    const body = '证'.repeat(6800)
    const notes = notesWithDeclarations(body)
    assert.ok(Buffer.byteLength(notesSnapshot(notes).declaration ?? '', 'utf8') > 20_000, 'fixture declaration is ~20 KB')
    await writeFile(notesPath, notes, 'utf8')
    await writeFile(join(cwd, 'a.ts'), 'done work')
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: toolsCtx({}) as never,
      agent: { id: 'sess-claim-big' } as never,
      runId: prepared.runId,
      cwd,
    })
    await attached.handler()
    const claimText = await readFile(join(prepared.root, 'tasks', 'T1', 'claim.json'), 'utf8')
    const claim = JSON.parse(claimText) as { declaration: string; declarationHash: string, notesBytes: number }
    assert.ok(Buffer.byteLength(claimText, 'utf8') <= 16_384, `claim.json must stay under 16KB: ${Buffer.byteLength(claimText, 'utf8')}`)
    assert.ok(claim.declaration.endsWith('…（声明超 16KB 已截断，完整文本见 notes.md）'), 'the 16KB ceiling announces its cut')
    assert.ok(!claim.declaration.includes('4KB'))
    assert.ok(Buffer.byteLength(claim.declaration, 'utf8') <= 16_384)
    assert.equal(claim.declarationHash, notesSnapshot(notes).declarationHash, 'the hash still covers the full declaration')
    assert.equal(claim.notesBytes, Buffer.byteLength(notes, 'utf8'))
  })
})

describe('goal-supervisor legacy docs runs', () => {
  test('an old ledger whose run.json has no storageMode is still found and readable', async () => {
    const cwd = await repo()
    const prepared = await prepareGuardRun(cwd, card)
    // Simulate a ledger written by a build that predates `storageMode`: drop the
    // field, keep everything else. It must keep working, not be "unknown".
    const metaPath = join(prepared.root, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta & { storageMode?: string }
    delete meta.storageMode
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'sess-old' }, null, 2), 'utf8')
    const located = await locateRunRoot({ cwd, runId: prepared.runId, home: null })
    assert.deepEqual(located, { mode: 'legacy-docs', root: prepared.root })
    assert.equal((await findRunForSession(cwd, 'sess-old', null))?.runId, prepared.runId)
    assert.equal((await findSupervisorRun(cwd, 'sess-old', null))?.runId, prepared.runId)
    const outcome = await rollbackRun({ cwd, runId: prepared.runId, sessionId: 'sess-old' })
    assert.equal(outcome.ok, false)
    assert.match((outcome as { reason: string }).reason, /nothing to roll back/)
  })
  test('a run without storageMode keeps living in docs/guard and stays readable', async () => {
    const cwd = await repo()
    const prepared = await prepareGuardRun(cwd, card)
    assert.equal(prepared.root, join(cwd, 'docs', 'guard', prepared.runId))
    const metaPath = join(prepared.root, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(meta.storageMode, 'legacy-docs', 'a legacy ledger records its layout')
    await markSession(prepared.root, 'sess-legacy')
    assert.equal((await findRunForSession(cwd, 'sess-legacy'))?.runId, prepared.runId)
    assert.equal((await findSupervisorRun(cwd, 'sess-legacy'))?.runId, prepared.runId)
    const outcome = await rollbackRun({ cwd, runId: prepared.runId, sessionId: 'sess-legacy' })
    assert.equal(outcome.ok, false)
    assert.notEqual((outcome as { reason: string }).reason, 'run is missing')
  })
})

describe('goal-supervisor workspace-ignored runs', () => {
  test('the run lives under .guard/runs and never shows up in git status', async () => {
    const cwd = await repo()
    const prepared = await prepareGuardRun(cwd, { ...card, storageMode: 'workspace-ignored' } as never)
    assert.equal(prepared.root, join(cwd, '.guard', 'runs', prepared.runId))
    const exclude = await readFile(join(cwd, '.git', 'info', 'exclude'), 'utf8')
    assert.match(exclude, /\.guard\/runs\//)
    const status = await git('git', ['status', '--porcelain'], { cwd })
    assert.doesNotMatch(status.stdout, /\.guard/)
  })
})

describe('goal-supervisor rollback backups', () => {
  test('a rollback backs the discarded work up under the plugin data home', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const prepared = await prepareGuardRun(cwd, card)
    const tasksPath = join(prepared.root, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [{ ...state.tasks[0]!, status: 'BLOCKED', blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() } }],
    }, null, 2), 'utf8')
    await writeFile(join(cwd, 'a.ts'), 'half-finished')
    const outcome = await rollbackRun({ cwd, runId: prepared.runId, sessionId: 's1', home } as never)
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
    const backups = await treeFiles(join(home, 'dsh-context-redline', 'rollback-backups', prepared.runId))
    assert.equal(backups.length, 1, 'the discarded work is preserved under the plugin data home')
    assert.match(backups[0] ?? '', /\.patch$/)
    assert.deepEqual(await patchesUnder(cwd), [], 'the user repository gets no .patch')
  })

  test('a failed backup refuses to delete the unbacked copy', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'x.ts'), 'x base')
    await git('git', ['add', 'x.ts'], { cwd })
    await git('git', ['commit', '-qm', 'add x'], { cwd })
    const prepared = await prepareGuardRun(cwd, { ...card, scopes: { T1: ['a.ts', 'sub'] } })
    await git('git', ['add', '.'], { cwd })
    await git('git', ['commit', '-qm', 'guard: T1 DONE'], { cwd })
    await git('git', ['tag', '-a', `guard/${prepared.runId}/T1`, '-m', 'T1'], { cwd })
    const checkpoint = (await git('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await git('git', ['rm', '--quiet', 'x.ts'], { cwd })
    await git('git', ['commit', '-qm', 'F1 deletes x'], { cwd })
    await writeFile(join(cwd, 'x.ts'), 'untracked x')
    await writeFile(join(cwd, 'a.ts'), 'half-finished')
    await mkdir(join(cwd, 'sub'))
    await git('git', ['init', '-q'], { cwd: join(cwd, 'sub') })
    await writeFile(join(cwd, 'sub', 'child.ts'), 'nested')
    const tasksPath = join(prepared.root, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [{ ...state.tasks[0]!, status: 'IN_PROGRESS', baseCommit: checkpoint, scope: ['a.ts', 'sub'] }],
      activeTaskIds: ['T1'],
    }, null, 2), 'utf8')
    // `home` is a path under a regular file: every mkdir/write under it fails.
    await writeFile(join(cwd, 'homefile'), 'not a directory')
    const blockedHome = join(cwd, 'homefile', 'home')
    const outcome = await rollbackRun({ cwd, runId: prepared.runId, sessionId: 's1', home: blockedHome } as never)
    assert.equal(outcome.ok, false, 'the untracked x.ts keeps the revert blocked')
    assert.equal(existsSync(join(cwd, 'sub', '.git')), true, 'the unbacked copy is never deleted')
    assert.match((outcome as { reason: string }).reason, /没有备份，未删除/)
    assert.deepEqual(await patchesUnder(cwd), [], 'a failed backup does not fall back to the repository')
  })
})

describe('goal-supervisor concurrent creation', () => {
  test('two concurrent creates of one run id produce a single ledger', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const [first, second] = await Promise.all([
      prepareGuardRun(cwd, { ...card, runId: 'dup-run', dshHome: home } as never),
      prepareGuardRun(cwd, { ...card, runId: 'dup-run', dshHome: home } as never),
    ])
    assert.equal(first.root, second.root)
    const dirs = await readdir(join(home, 'dsh-context-redline', 'runs'))
    assert.deepEqual(dirs, ['dup-run'])
    assert.equal(existsSync(join(cwd, 'docs')), false)
  })
})
describe('goal-supervisor run location', () => {
  test('a ledger without storageMode is read as the legacy layout', () => {
    assert.equal(storageModeOf(null), 'legacy-docs')
    assert.equal(storageModeOf({ storageMode: undefined }), 'legacy-docs')
    assert.equal(storageModeOf({ storageMode: 'plugin-data' }), 'plugin-data')
    assert.equal(runDirLabel('legacy-docs', '/ignored', 'r1'), 'docs/guard/r1')
    assert.equal(runDirLabel('workspace-ignored', '/ignored', 'r1'), '.guard/runs/r1')
    assert.equal(runDirLabel('plugin-data', '/home/dsh-context-redline/runs/r1', 'r1'), '/home/dsh-context-redline/runs/r1')
    assert.equal(guardDirRelOf('plugin-data', 'r1'), '', 'nothing inside the checkout to exclude')
    assert.equal(runRootFor({ cwd: '/w', runId: 'r1', mode: 'workspace-ignored' }).root, join('/w', '.guard', 'runs', 'r1'))
    assert.throws(() => runRootFor({ cwd: '/w', runId: 'r1', mode: 'plugin-data' }), /harness home/)
  })

  test('locateRunRoot returns null for a missing run and skips a corrupt run.json', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    assert.equal(await locateRunRoot({ cwd, runId: 'no-such-run', home }), null)
    const broken = join(home, 'dsh-context-redline', 'runs', 'broken')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'run.json'), '{ not json', 'utf8')
    assert.equal(await locateRunRoot({ cwd, runId: 'broken', home }), null, 'a corrupt run.json is skipped, not thrown')
    const legacyBroken = join(cwd, 'docs', 'guard', 'old-broken')
    await mkdir(legacyBroken, { recursive: true })
    await writeFile(join(legacyBroken, 'run.json'), '{ not json', 'utf8')
    assert.equal(await locateRunRoot({ cwd, runId: 'old-broken', home }), null)
  })

  test('an existing legacy ledger keeps its layout even when a home is supplied', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const first = await prepareGuardRun(cwd, card)
    const again = await prepareGuardRun(cwd, { ...card, runId: first.runId, dshHome: home } as never)
    assert.equal(again.root, first.root, 're-preparing reuses the ledger it already found')
    assert.equal(again.storageMode, 'legacy-docs')
    assert.equal(existsSync(join(home, 'dsh-context-redline', 'runs')), false, 'no second ledger is forked')
  })

  // R2 P2-A · `ownedBy` 曾经逐字比较 `meta.workspace === workspace`：macOS 上
  // `mkdtemp` 答 `/var/...`、`git`/宿主答 `/private/var/...`，同一棵树于是被当成
  // 两棵树 —— 反而让「另一个仓库的同名 run」挡住了本仓自己的台账。判据必须是
  // realpath 感知的比较，且任一侧不可解析时**判否**（fail-closed）。
  test('two spellings of one directory are one owner (realpath-aware ownership)', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const aliasRoot = await temp('guard-alias-')
    const alias = join(aliasRoot, 'same-repo')
    symlinkSync(cwd, alias, 'dir')

    const prepared = await prepareGuardRun(cwd, { ...card, runId: 'spelled-once', dshHome: home } as never)
    assert.match(prepared.root, /dsh-context-redline/, 'the ledger really is plugin data')

    // The recorded spelling is `cwd`; the caller asks with the alias spelling.
    assert.notEqual(alias, cwd)
    const located = await locateRunRoot({ cwd: alias, runId: 'spelled-once', home, workspace: alias })
    assert.equal(located?.root, prepared.root, 'the same directory under another spelling is still this workspace')
    // …and the negative direction still holds: a DIFFERENT directory is refused.
    const other = await repo()
    assert.equal(
      await locateRunRoot({ cwd: alias, runId: 'spelled-once', home, workspace: other }),
      null,
      'a real second workspace must still be refused',
    )
    // `scanRuns` shares the same predicate; a stale copy there would list the
    // run for a workspace that does not own it (or hide it from the one that does).
    assert.deepEqual(
      (await scanRuns({ cwd: alias, home, workspace: alias })).map(run => run.runId),
      ['spelled-once'],
    )
    assert.deepEqual(await scanRuns({ cwd: alias, home, workspace: other }), [])
  })

  // P2-1 · `realpathCache` 是进程级的（`dsh web` 一活就是几天），而软链是可以被
  // 改指向的：`/work/cur -> repoA` 改成 `-> repoB` 之后，旧实现仍然拿 `repoA`
  // 的答案回答 `ownedBy`，于是这条 run 被归属到一个它已经不在的仓库 —— 直到
  // 512 条上限把整张表清空为止。缓存必须过期重算。
  //
  // 时钟用注入的接缝：真实 TTL 是 5 秒，睡过去的测试既慢又脆弱；`ttlMs: 0` 则
  // 会把这条用例要断言的缓存本身关掉。
  test('a retargeted symlink is noticed once the TTL expires (never a permanent answer)', async () => {
    const repoA = await repo()
    const repoB = await repo()
    const home = await temp('guard-home-')
    const linkRoot = await temp('guard-link-')
    const link = join(linkRoot, 'cur')
    symlinkSync(repoA, link, 'dir')
    const prepared = await prepareGuardRun(repoA, { ...card, runId: 'retargeted', dshHome: home } as never)
    let now = 1_000
    const restore = configureRealpathCache({ ttlMs: 5_000, now: () => now })
    try {
      // The recorded spelling is `repoA`; asking with the alias forces a realpath.
      assert.equal(
        (await locateRunRoot({ cwd: repoA, runId: 'retargeted', home, workspace: link }))?.root,
        prepared.root,
        'the link really points at the owning repository first',
      )

      unlinkSync(link)
      symlinkSync(repoB, link, 'dir')
      // Inside one TTL the cached answer stands — that is the price of not paying
      // for `realpath` on every card refresh, and it is bounded by the TTL.
      assert.equal(
        (await locateRunRoot({ cwd: repoA, runId: 'retargeted', home, workspace: link }))?.root,
        prepared.root,
        'within the TTL one poll reuses the resolved spelling',
      )

      now += 6_000
      assert.equal(
        await locateRunRoot({ cwd: repoA, runId: 'retargeted', home, workspace: link }),
        null,
        'after the TTL the repointed link is another repository, which must not own this run',
      )
    } finally {
      restore()
    }
  })

  // …and the opposite failure: a cache that "fixes" staleness by never being one
  // (re-resolving on every comparison) would turn one card refresh into two
  // `realpath` calls per run. One spelling per poll, not per run.
  test('one poll resolves each spelling once, however many runs share it', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    const aliasRoot = await temp('guard-alias-')
    const alias = join(aliasRoot, 'polled')
    symlinkSync(cwd, alias, 'dir')
    await prepareGuardRun(cwd, { ...card, runId: 'cache-one', dshHome: home } as never)
    await prepareGuardRun(cwd, { ...card, runId: 'cache-two', dshHome: home } as never)
    const restore = configureRealpathCache()
    try {
      realpathCalls.paths.length = 0
      const found = await scanRuns({ cwd: alias, home, workspace: alias })
      assert.deepEqual(found.map(entry => entry.runId).sort(), ['cache-one', 'cache-two'])
      // Both runs record the SAME workspace spelling, so a cache-less reader asks
      // about the caller's alias twice.
      assert.deepEqual(
        realpathCalls.paths.filter(path => path === alias),
        [alias],
        `the caller's spelling must be resolved once per poll: ${JSON.stringify(realpathCalls.paths)}`,
      )
    } finally {
      restore()
    }
  })

  test('captureRollbackBackup writes to plugin data and reports exactly what it covered', async () => {
    const cwd = await repo()
    const home = await temp('guard-home-')
    await writeFile(join(cwd, 'brandnew.ts'), 'untracked work', 'utf8')
    const captured = await captureRollbackBackup({
      cwd, home, runId: 'r1', taskId: 'T1', paths: ['a.ts', 'brandnew.ts'], now: 1234,
    })
    assert.ok(captured !== null)
    assert.equal(captured.path, join(home, 'dsh-context-redline', 'rollback-backups', 'r1', 'T1-1234.patch'))
    assert.equal(captured.coveredPaths.has('brandnew.ts'), true)
    assert.match(await readFile(captured.path, 'utf8'), /brandnew\.ts/)
    assert.deepEqual(await patchesUnder(cwd), [], 'the repository gains no .patch')
  })

  test('two workspaces sharing one home cannot overwrite each other\'s same-id run', async () => {
    const firstRepo = await repo()
    const secondRepo = await repo()
    const home = await temp('guard-home-')
    const first = await prepareGuardRun(firstRepo, { ...card, runId: 'shared-id', dshHome: home } as never)
    await assert.rejects(
      () => prepareGuardRun(secondRepo, { ...card, runId: 'shared-id', dshHome: home } as never),
      /another workspace/,
    )
    // The first workspace's ledger is untouched and still addressable by id.
    const located = await locateRunRoot({ cwd: firstRepo, runId: first.runId, home, workspace: firstRepo })
    assert.equal(located?.root, first.root)
    assert.equal(await locateRunRoot({ cwd: secondRepo, runId: 'shared-id', home, workspace: secondRepo }), null)
  })
})

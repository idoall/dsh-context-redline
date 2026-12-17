/**
 * 合并之后的显式工作树清理（`docs/26` §二十二 Q1–Q11）。
 *
 * 用一个**真实**临时 git 仓：工作树、分支、tag 的真相只能由 git 回答，桩会把这几道
 * 闸门的错都掩盖掉。断言分两类：拒绝时"什么都没有变"，成功时"该没的没了、该留的还在"。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import { cleanupIntentOf, ensureCleanupRecorded, runCleanup } from '../../src/host/goal-supervisor/cleanup'
import type { GitRunner } from '../../src/host/goal-supervisor/git'
import { GUARD_SCHEMA_VERSION, type CleanupIntent, type GuardEvent, type GuardState } from '../../src/host/goal-supervisor/schema'
import { GuardStore } from '../../src/host/goal-supervisor/store'

const RUN_ID = '20261210-cleanup-run'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

interface Fixture {
  readonly owner: string
  readonly worktree: string
  readonly runRoot: string
  readonly store: GuardStore
  readonly state: GuardState
  readonly helper: (cwd: string, args: string[]) => string
}

function stateOf(over: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: RUN_ID,
    goal: '目标',
    acceptance: '验收',
    discipline: '纪律',
    goalHash: 'h',
    tasks: [],
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: true, mode: 'plugin', path: '', branch: `guard/${RUN_ID}` },
    milestoneEvery: 3,
    status: 'completed',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as GuardState
}

/**
 * 一个"跑完并已合并"的真实运行现场。
 *
 * 默认：分支 `guard/<runId>` 有一个提交，已 `--no-ff` 合并进 `dev`，工作树干净。
 */
async function fixture(options: {
  readonly merge?: boolean
  readonly dirty?: boolean
  readonly extraCommitAfterMerge?: boolean
  readonly tag?: boolean
  readonly noWorktree?: boolean
  readonly tamperWorktree?: boolean
} = {}): Promise<Fixture> {
  const owner = mkdtempSync(join(tmpdir(), 'cleanup-owner-'))
  roots.push(owner)
  git(owner, ['init', '-q', '-b', 'dev'])
  git(owner, ['config', 'user.email', 'c@test'])
  git(owner, ['config', 'user.name', 'c'])
  writeFileSync(join(owner, 'README.md'), 'base\n')
  git(owner, ['add', '.'])
  git(owner, ['commit', '-qm', 'base'])

  // 运行目录（台账）
  const runRoot = mkdtempSync(join(tmpdir(), 'cleanup-ledger-'))
  roots.push(runRoot)
  mkdirSync(runRoot, { recursive: true })

  if (options.noWorktree === true) {
    const state = stateOf({ worktree: { enabled: false }, merged: mergedOf(owner) })
    const store = new GuardStore(runRoot)
    await store.update(state, [])
    return { owner, worktree: '', runRoot, store, state, helper: git }
  }

  const worktree = join(owner, '.guard', 'worktrees', RUN_ID)
  mkdirSync(join(owner, '.guard', 'worktrees'), { recursive: true })
  git(owner, ['worktree', 'add', '-q', '-b', `guard/${RUN_ID}`, worktree, 'HEAD'])
  writeFileSync(join(worktree, 'work.txt'), 'task work\n')
  writeFileSync(join(worktree, 'foo.txt'), 'foo base\n')
  git(worktree, ['add', '.'])
  git(worktree, ['commit', '-qm', 'task work'])
  if (options.tag !== false) git(worktree, ['tag', '-a', `guard/${RUN_ID}/T1`, '-m', 'checkpoint'])

  let merged: GuardState['merged']
  if (options.merge !== false) {
    const fromSha = git(owner, ['rev-parse', `guard/${RUN_ID}`]).trim()
    const toSha = git(owner, ['rev-parse', 'dev']).trim()
    git(owner, ['merge', '--no-ff', '-q', `guard/${RUN_ID}`, '-m', 'merge run'])
    const mergeSha = git(owner, ['rev-parse', 'HEAD']).trim()
    merged = { from: `guard/${RUN_ID}`, fromSha, to: 'dev', toSha, mergeSha, at: 1 }
  }

  if (options.extraCommitAfterMerge === true) {
    // 合并之后分支上又多了一个提交：\`git branch -d\` 会拒绝它（Q7）。
    writeFileSync(join(worktree, 'after.txt'), 'after merge\n')
    git(worktree, ['add', '.'])
    git(worktree, ['commit', '-qm', 'after merge'])
  }
  if (options.dirty === true) writeFileSync(join(worktree, 'uncommitted.txt'), 'dirty\n')
  if (options.tamperWorktree === true) {
    // 把检出换成一个不属于本仓的目录：闸门 3 必须拒绝。
    const foreign = mkdtempSync(join(tmpdir(), 'cleanup-foreign-'))
    roots.push(foreign)
    git(foreign, ['init', '-q'])
    rmSync(worktree, { recursive: true, force: true })
    git(owner, ['worktree', 'remove', '--force', worktree])
    git(owner, ['worktree', 'prune'])
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, '.git'), 'gitdir: /nonexistent\n')
  }

  const state = stateOf({
    worktree: { enabled: true, mode: 'plugin', path: worktree, branch: `guard/${RUN_ID}` },
    ...(merged === undefined ? {} : { merged }),
  })
  const store = new GuardStore(runRoot)
  await store.update(state, [])
  return { owner, worktree, runRoot, store, state, helper: git }
}

function mergedOf(owner: string): GuardState['merged'] {
  const sha = git(owner, ['rev-parse', 'HEAD']).trim()
  return { from: 'x', fromSha: sha, to: 'dev', toSha: sha, mergeSha: sha, at: 1 }
}

function branchExists(owner: string, name: string): boolean {
  try {
    git(owner, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])
    return true
  } catch {
    return false
  }
}

function tagExists(owner: string, name: string): boolean {
  try {
    git(owner, ['rev-parse', '--verify', '--quiet', `refs/tags/${name}`])
    return true
  } catch {
    return false
  }
}

function readEventsOf(runRoot: string): GuardEvent[] {
  const file = join(runRoot, 'state.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as GuardEvent)
}

const BRANCH = `guard/${RUN_ID}`

describe('cleaning a merged run (docs/26 §二十二)', () => {
  test('Q1 a run that was never merged is refused with zero deletions', async () => {
    const f = await fixture({ merge: false })
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'not-merged')
    assert.equal(existsSync(f.worktree), true)
    assert.equal(branchExists(f.owner, BRANCH), true)
  })

  test('Q2 a target branch that no longer contains the merge is refused', async () => {
    const f = await fixture()
    // 目标分支被 reset 回合并之前：`merge-base --is-ancestor` 立刻为假。
    const beforeMerge = git(f.owner, ['rev-parse', 'HEAD^1']).trim()
    git(f.owner, ['reset', '--hard', '-q', beforeMerge])
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'target-lost')
    assert.equal(existsSync(f.worktree), true, '目标分支不包含合并提交时绝不删除')
  })

  test('Q3 an open turn refuses the cleanup', async () => {
    const f = await fixture()
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: true })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'turn-open')
    assert.equal(existsSync(f.worktree), true)
  })

  test('Q4 a checkout that is no longer ours is refused', async () => {
    const f = await fixture({ tamperWorktree: true })
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'missing-checkout')
  })

  test('Q5 a dirty checkout is refused and reports the dirty paths, unless forced', async () => {
    const f = await fixture({ dirty: true })
    const refused = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(refused.ok, false)
    if (refused.ok) return
    assert.equal(refused.reasonCode, 'dirty')
    assert.deepEqual(refused.dirtyFiles, ['uncommitted.txt'])
    assert.equal(existsSync(f.worktree), true)

    const forced = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, force: true })
    assert.equal(forced.ok, true, forced.ok ? '' : forced.message)
    assert.equal(existsSync(f.worktree), false)
  })

  test('Q5b an unstaged modification reports the complete path, never a truncated one', async () => {
    const f = await fixture()
    // 未暂存修改在 porcelain 输出里是 ` M foo.txt`：旧解析先 trim 再 slice(3) 会得到 `oo.txt`。
    writeFileSync(join(f.worktree, 'foo.txt'), 'changed without staging\n')
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, force: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'dirty')
    assert.deepEqual(result.dirtyFiles, ['foo.txt'])
    assert.equal(existsSync(f.worktree), true, '非 force 的脏树拒绝后检出仍在')
  })

  test('Q5c untracked paths with spaces and staged renames keep both complete paths', async () => {
    const f = await fixture()
    writeFileSync(join(f.worktree, 'my notes.txt'), 'untracked\n')
    git(f.worktree, ['mv', 'foo.txt', 'renamed foo.txt'])
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'dirty')
    assert.deepEqual(
      [...(result.dirtyFiles ?? [])].sort(),
      ['foo.txt', 'my notes.txt', 'renamed foo.txt'],
    )
  })

  test('Q5d a failed git status is refused with git stderr and zero deletions, even with force=true', async () => {
    const f = await fixture({ dirty: true })
    const statusError = "fatal: Unable to create '.git/index.lock': File exists."
    const failingStatus: GitRunner = (cwd, args) => {
      if (args[0] === 'status') return Promise.resolve({ code: 128, stdout: '', stderr: statusError })
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    for (const force of [false, true]) {
      const result = await runCleanup({
        runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, force, gitRun: failingStatus,
      })
      assert.equal(result.ok, false)
      if (result.ok) continue
      assert.equal(result.reasonCode, 'status-failed')
      assert.ok(result.message.includes(statusError), result.message)
      assert.equal(existsSync(f.worktree), true, 'status 失败时绝不删除检出')
      assert.equal(branchExists(f.owner, BRANCH), true, '分支仍在')
      assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true, 'tag 仍在')
      const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
      assert.equal(saved.cleaned, undefined, '台账不得写入 cleaned')
    }
  })

  test('Q5e force is forwarded only for an explicit force=true', async () => {
    const clean = await fixture()
    const cleanCalls: { readonly cwd: string; readonly args: readonly string[] }[] = []
    const recorder = (calls: typeof cleanCalls): GitRunner => (cwd, args) => {
      calls.push({ cwd, args })
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const cleanResult = await runCleanup({
      runRoot: clean.runRoot, ownerCwd: clean.owner, turnOpen: false, gitRun: recorder(cleanCalls),
    })
    assert.equal(cleanResult.ok, true, cleanResult.ok ? '' : cleanResult.message)
    const cleanRemove = cleanCalls.find(call => call.args[0] === 'worktree' && call.args[1] === 'remove')
    assert.ok(cleanRemove !== undefined, 'cleanup must run worktree remove')
    assert.equal(cleanRemove.args.includes('--force'), false, '干净的检出且未传 force 时不得加 --force')

    const dirty = await fixture({ dirty: true })
    const dirtyCalls: { readonly cwd: string; readonly args: readonly string[] }[] = []
    const forcedResult = await runCleanup({
      runRoot: dirty.runRoot, ownerCwd: dirty.owner, turnOpen: false, force: true, gitRun: recorder(dirtyCalls),
    })
    assert.equal(forcedResult.ok, true, forcedResult.ok ? '' : forcedResult.message)
    const forcedRemove = dirtyCalls.find(call => call.args[0] === 'worktree' && call.args[1] === 'remove')
    assert.ok(forcedRemove !== undefined, 'forced cleanup must run worktree remove')
    assert.equal(forcedRemove.args.includes('--force'), true, 'force=true 才丢弃脏改动')
  })

  test('Q6/Q8 the four gates pass: checkout removed, branch deleted, tags deleted, ledger kept', async () => {
    const f = await fixture()
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, true, result.ok ? '' : `${result.reasonCode}: ${result.message}`)
    if (!result.ok) return
    assert.equal(result.alreadyClean, false)
    assert.equal(result.cleaned.worktreeRemoved, true)
    assert.equal(result.cleaned.branchDeleted, true)
    assert.deepEqual([...result.cleaned.deletedTags], [`guard/${RUN_ID}/T1`])

    assert.equal(existsSync(f.worktree), false, '检出已删除')
    assert.equal(branchExists(f.owner, BRANCH), false, '本地分支已删除')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), false, '本轮 checkpoint tag 已删除')
    assert.equal(existsSync(f.runRoot), true, '台账目录保留（审计与历史）')

    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned?.worktreeRemoved, true)
    assert.equal(typeof saved.cleaned?.at, 'number')
    const events = readFileSync(join(f.runRoot, 'state.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.some(event => event.type === 'run.cleaned'), true)
  })

  test('Q7 a branch with commits beyond the merge is kept, and never deleted with -D', async () => {
    const f = await fixture({ extraCommitAfterMerge: true })
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (!result.ok) return
    assert.equal(result.cleaned.worktreeRemoved, true)
    assert.equal(result.cleaned.branchDeleted, false, 'git branch -d 拒绝时如实回答，绝不改用 -D')
    assert.equal(branchExists(f.owner, BRANCH), true, '分支保留，等人自己处理')
  })

  test('Q10 cleaning twice is idempotent and deletes nothing the second time', async () => {
    const f = await fixture()
    const first = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(first.ok, true)
    const second = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.alreadyClean, true)
    assert.equal(second.cleaned.at, first.ok ? first.cleaned.at : 0, '记录保持第一次那份')
  })

  test('Q12 a failed cleaned write reports the partial result, and a retry finishes from the persisted intent', async () => {
    const f = await fixture()
    const original = GuardStore.prototype.mutate
    let calls = 0
    const spy = vi.spyOn(GuardStore.prototype, 'mutate').mockImplementation(async function (
      this: GuardStore,
      apply: Parameters<GuardStore['mutate']>[0],
      missing?: GuardState,
    ) {
      calls += 1
      // 第一次 mutate 是删除前的清理意图；第二次是删完之后的 cleaned 记录。
      if (calls === 2) throw new Error('disk full')
      return await original.call(this, apply, missing)
    })
    let first: Awaited<ReturnType<typeof runCleanup>>
    try {
      first = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    } finally {
      spy.mockRestore()
    }
    assert.equal(first.ok, false, '写账失败不得报假成功')
    if (first.ok) return
    assert.equal(first.reasonCode, 'ledger-write-failed')
    assert.ok(first.message.includes('disk full'), first.message)
    assert.ok(first.message.includes('重试'), first.message)
    assert.equal(existsSync(f.worktree), false, '检出已删')
    assert.equal(branchExists(f.owner, BRANCH), false, '分支已删')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), false, 'tag 已删')
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined, '台账没有 cleaned，不能假干净')
    assert.ok(saved.cleanup !== undefined, '清理意图留在台账里')

    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (!retry.ok) return
    assert.equal(retry.alreadyClean, false)
    assert.equal(retry.cleaned.worktreeRemoved, true)
    assert.equal(retry.cleaned.branchDeleted, true)
    assert.deepEqual([...retry.cleaned.deletedTags], [`guard/${RUN_ID}/T1`])
    const final = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(final.cleaned?.worktreeRemoved, true)
    assert.equal(final.cleanup, undefined, '补写 cleaned 后意图被清掉')
  })

  test('Q13 an interruption after the checkout was removed resumes from the intent and never removes twice', async () => {
    const f = await fixture()
    const crashing: GitRunner = (cwd, args) => {
      if (args[0] === 'branch' && args[1] === '-d') return Promise.reject(new Error('process killed'))
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    await assert.rejects(
      runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: crashing }),
      /process killed/,
    )
    assert.equal(existsSync(f.worktree), false, '中断前检出已删')
    assert.equal(branchExists(f.owner, BRANCH), true, '中断时分支还在')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined)
    assert.ok(saved.cleanup !== undefined, '意图在删除前已落盘')

    const calls: { readonly args: readonly string[] }[] = []
    const recorder: GitRunner = (cwd, args) => {
      calls.push({ args })
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: recorder })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (!retry.ok) return
    assert.equal(retry.cleaned.worktreeRemoved, true)
    assert.equal(retry.cleaned.branchDeleted, true)
    assert.deepEqual([...retry.cleaned.deletedTags], [`guard/${RUN_ID}/T1`])
    assert.equal(
      calls.some(call => call.args[0] === 'worktree' && call.args[1] === 'remove'),
      false,
      '重试不得再删已经不存在的检出',
    )
    assert.equal(branchExists(f.owner, BRANCH), false)
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), false)
  })

  test('Q14 an intent never cleans an unmerged run, a reset target, a foreign repo or a foreign checkout', async () => {
    const intentFor = (f: Fixture, fromSha: string): CleanupIntent => ({
      version: 1,
      runId: RUN_ID,
      worktreePath: f.worktree,
      branch: BRANCH,
      fromSha,
      to: 'dev',
      startedAt: 1,
      tags: [`guard/${RUN_ID}/T1`],
    })
    // 1) 未合并 + 伪造意图 + 检出缺失：闸门 1 必须拒绝。
    const unmerged = await fixture({ merge: false })
    const unmergedState = JSON.parse(readFileSync(join(unmerged.runRoot, 'tasks.json'), 'utf8')) as GuardState
    await unmerged.store.update({ ...unmergedState, cleanup: intentFor(unmerged, 'a'.repeat(40)) })
    rmSync(unmerged.worktree, { recursive: true, force: true })
    const refusedUnmerged = await runCleanup({ runRoot: unmerged.runRoot, ownerCwd: unmerged.owner, turnOpen: false })
    assert.equal(refusedUnmerged.ok, false)
    if (!refusedUnmerged.ok) assert.equal(refusedUnmerged.reasonCode, 'not-merged')
    assert.equal(branchExists(unmerged.owner, BRANCH), true)
    assert.equal(tagExists(unmerged.owner, `guard/${RUN_ID}/T1`), true)

    // 2) 目标分支被 reset + 意图 + 检出缺失：isAncestor 实证失败必须拒绝。
    const lost = await fixture()
    const lostState = JSON.parse(readFileSync(join(lost.runRoot, 'tasks.json'), 'utf8')) as GuardState
    await lost.store.update({ ...lostState, cleanup: intentFor(lost, lostState.merged?.fromSha ?? '') })
    rmSync(lost.worktree, { recursive: true, force: true })
    const beforeMerge = git(lost.owner, ['rev-parse', 'HEAD^1']).trim()
    git(lost.owner, ['reset', '--hard', '-q', beforeMerge])
    const refusedLost = await runCleanup({ runRoot: lost.runRoot, ownerCwd: lost.owner, turnOpen: false })
    assert.equal(refusedLost.ok, false)
    if (!refusedLost.ok) assert.equal(refusedLost.reasonCode, 'target-lost')
    assert.equal(branchExists(lost.owner, BRANCH), true)
    assert.equal(tagExists(lost.owner, `guard/${RUN_ID}/T1`), true)

    // 3) 另一个仓库当 owner + 意图 + 检出缺失：目标分支不在该仓，必须拒绝。
    const foreignOwner = await fixture()
    const foreignState = JSON.parse(readFileSync(join(foreignOwner.runRoot, 'tasks.json'), 'utf8')) as GuardState
    await foreignOwner.store.update({ ...foreignState, cleanup: intentFor(foreignOwner, foreignState.merged?.fromSha ?? '') })
    rmSync(foreignOwner.worktree, { recursive: true, force: true })
    const otherRepo = mkdtempSync(join(tmpdir(), 'cleanup-other-owner-'))
    roots.push(otherRepo)
    git(otherRepo, ['init', '-q', '-b', 'dev'])
    git(otherRepo, ['config', 'user.email', 'c@test'])
    git(otherRepo, ['config', 'user.name', 'c'])
    writeFileSync(join(otherRepo, 'README.md'), 'other\n')
    git(otherRepo, ['add', '.'])
    git(otherRepo, ['commit', '-qm', 'base'])
    const refusedForeignOwner = await runCleanup({ runRoot: foreignOwner.runRoot, ownerCwd: otherRepo, turnOpen: false })
    assert.equal(refusedForeignOwner.ok, false)
    if (!refusedForeignOwner.ok) assert.equal(refusedForeignOwner.reasonCode, 'target-lost')
    assert.equal(branchExists(foreignOwner.owner, BRANCH), true)
    assert.equal(tagExists(foreignOwner.owner, `guard/${RUN_ID}/T1`), true)

    // 4) 检出路径被换成异仓的真实检出 + 意图：闸门 3 必须拒绝 foreign-checkout。
    const foreignCheckout = await fixture()
    const fcState = JSON.parse(readFileSync(join(foreignCheckout.runRoot, 'tasks.json'), 'utf8')) as GuardState
    await foreignCheckout.store.update({ ...fcState, cleanup: intentFor(foreignCheckout, fcState.merged?.fromSha ?? '') })
    const alien = mkdtempSync(join(tmpdir(), 'cleanup-alien-'))
    roots.push(alien)
    git(alien, ['init', '-q'])
    git(alien, ['config', 'user.email', 'c@test'])
    git(alien, ['config', 'user.name', 'c'])
    writeFileSync(join(alien, 'x.txt'), 'x\n')
    git(alien, ['add', '.'])
    git(alien, ['commit', '-qm', 'alien'])
    rmSync(foreignCheckout.worktree, { recursive: true, force: true })
    symlinkSync(alien, foreignCheckout.worktree, 'dir')
    const refusedForeignCheckout = await runCleanup({ runRoot: foreignCheckout.runRoot, ownerCwd: foreignCheckout.owner, turnOpen: false })
    assert.equal(refusedForeignCheckout.ok, false)
    if (!refusedForeignCheckout.ok) assert.equal(refusedForeignCheckout.reasonCode, 'foreign-checkout')
    assert.equal(branchExists(foreignCheckout.owner, BRANCH), true)
    assert.equal(tagExists(foreignCheckout.owner, `guard/${RUN_ID}/T1`), true)
  })

  test('Q11 a run without a worktree has nothing to clean', async () => {
    const f = await fixture({ noWorktree: true })
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'no-worktree')
  })

  test('Q1b a missing ledger is refused instead of guessed', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'cleanup-empty-'))
    roots.push(empty)
    const result = await runCleanup({ runRoot: empty, ownerCwd: empty, turnOpen: false })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'run-missing')
  })

  test('P2-1 a rev-parse failure (exit 128) is never read as absent and blocks cleaned', async () => {
    const f = await fixture()
    const error = 'fatal: bad object HEAD'
    const failingProbe: GitRunner = (cwd, args) => {
      if (args[0] === 'rev-parse' && args.includes('--verify')) {
        return Promise.resolve({ code: 128, stdout: '', stderr: error })
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: failingProbe })
    assert.equal(result.ok, false, 'rev-parse 退出 128 必须拒绝而不是把分支报成已删除')
    if (result.ok) return
    assert.equal(result.reasonCode, 'ref-query-failed')
    assert.ok(result.message.includes('128'), result.message)
    assert.ok(result.message.includes(error), result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined, '查询失败不得写 cleaned')
    assert.ok(cleanupIntentOf(saved) !== undefined, '清理意图保留以便重试')
    assert.equal(branchExists(f.owner, BRANCH), true, '分支没有被误报为已删除')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true, 'tag 仍在')
    assert.equal(readEventsOf(f.runRoot).some(event => event.type === 'run.cleaned'), false)
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (!retry.ok) return
    assert.equal(retry.cleaned.branchDeleted, true)
    assert.deepEqual([...retry.cleaned.deletedTags], [`guard/${RUN_ID}/T1`])
  })

  test('P2-1 a for-each-ref failure before the intent refuses with zero deletions', async () => {
    const f = await fixture()
    const error = 'fatal: simulated for-each-ref failure'
    const failingList: GitRunner = (cwd, args) => {
      if (args[0] === 'for-each-ref') return Promise.resolve({ code: 128, stdout: '', stderr: error })
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: failingList })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'ref-query-failed')
    assert.ok(result.message.includes(error), result.message)
    assert.equal(existsSync(f.worktree), true, '列举失败时检出仍在')
    assert.equal(branchExists(f.owner, BRANCH), true)
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined)
    assert.equal(saved.cleanup, undefined, '闸门通过前列举失败不写意图也不删除')
  })

  test('P2-1 a for-each-ref failure after deletions keeps the intent and blocks cleaned; retry finishes', async () => {
    const f = await fixture()
    const error = 'fatal: simulated for-each-ref failure after delete'
    let listCalls = 0
    const failingSecondList: GitRunner = (cwd, args) => {
      if (args[0] === 'for-each-ref') {
        listCalls += 1
        if (listCalls >= 2) return Promise.resolve({ code: 128, stdout: '', stderr: error })
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: failingSecondList })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'ref-query-failed')
    assert.ok(result.message.includes(error), result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined, '列举失败不得写 cleaned')
    assert.ok(cleanupIntentOf(saved) !== undefined, '清理意图保留')
    assert.equal(existsSync(f.worktree), false, '检出已删')
    assert.equal(branchExists(f.owner, BRANCH), false, '分支已删')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true, 'tag 尚未删')
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (!retry.ok) return
    assert.equal(retry.alreadyClean, false)
    assert.equal(retry.cleaned.branchDeleted, true, '已不存在的分支（rev-parse 退出码 1 且无输出）按已删除记账')
    assert.deepEqual([...retry.cleaned.deletedTags], [`guard/${RUN_ID}/T1`])
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), false)
    const final = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(final.cleaned?.branchDeleted, true)
    assert.equal(final.cleanup, undefined)
  })

  test('P2-1 a failing tag -d blocks cleaned even when the tag is already gone', async () => {
    const f = await fixture()
    const tag = `guard/${RUN_ID}/T1`
    const failingDelete: GitRunner = (cwd, args) => {
      if (args[0] === 'tag' && args[1] === '-d') {
        // 真实删掉 tag，却让 git 回报失败：只有检查 deleteTagRef 的结果才能抓住。
        const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
        return Promise.resolve({ code: 1, stdout: done.stdout ?? '', stderr: 'fatal: simulated tag delete failure' })
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: failingDelete })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'tag-delete-failed')
    assert.ok(result.message.includes('simulated tag delete failure'), result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined, 'tag -d 报失败时不得写 cleaned')
    assert.ok(cleanupIntentOf(saved) !== undefined, '清理意图保留')
    assert.equal(tagExists(f.owner, tag), false)
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (retry.ok) assert.deepEqual([...retry.cleaned.deletedTags], [tag])
  })

  test('P2-1 a tag -d that reports success but leaves the tag behind blocks cleaned', async () => {
    const f = await fixture()
    const tag = `guard/${RUN_ID}/T1`
    const lyingDelete: GitRunner = (cwd, args) => {
      if (args[0] === 'tag' && args[1] === '-d') return Promise.resolve({ code: 0, stdout: '', stderr: '' })
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: lyingDelete })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'tag-delete-failed')
    assert.ok(result.message.includes(tag), result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined, '删后仍有残留不得写 cleaned')
    assert.ok(cleanupIntentOf(saved) !== undefined, '清理意图保留')
    assert.equal(tagExists(f.owner, tag), true, 'tag 仍在')
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (retry.ok) assert.deepEqual([...retry.cleaned.deletedTags], [tag])
    assert.equal(tagExists(f.owner, tag), false)
  })

  test('P2-2 a concurrent ledger write during git status survives the intent and cleaned writes', async () => {
    const f = await fixture()
    const concurrent: GitRunner = async (cwd, args) => {
      if (args[0] === 'status') {
        await f.store.mutate(current => ({ ...current, goalBlocked: 'concurrent-before-intent' }))
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return { code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' }
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: concurrent })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.goalBlocked, 'concurrent-before-intent', '意图写入不得覆盖并发写入的字段')
    assert.ok(saved.cleaned !== undefined)
    assert.equal(saved.cleanup, undefined)
  })

  test('P2-2 a concurrent ledger write during worktree remove survives the cleaned write', async () => {
    const f = await fixture()
    const concurrent: GitRunner = async (cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        await f.store.mutate(current => ({ ...current, goalBlocked: 'concurrent-during-remove' }))
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return { code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' }
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: concurrent })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.goalBlocked, 'concurrent-during-remove', 'cleaned 写入不得覆盖并发写入的字段')
    assert.ok(saved.cleaned !== undefined)
    assert.equal(saved.cleanup, undefined)
  })

  test('P2-3 a failed event append after tasks.json got cleaned is recoverable and idempotent', async () => {
    const f = await fixture()
    const eventsPath = join(f.runRoot, 'state.jsonl')
    // 让 appendEvents 失败：state.jsonl 路径被目录占据，appendFile 报 EISDIR。
    mkdirSync(eventsPath, { recursive: true })
    const first = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(first.ok, false, '首调必须可观察失败')
    if (first.ok) return
    assert.equal(first.reasonCode, 'ledger-write-failed')
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.ok(saved.cleaned !== undefined, 'tasks.json 已写入 cleaned（提交的第一步）')
    assert.equal(saved.cleanup, undefined)
    rmSync(eventsPath, { recursive: true, force: true })
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
    if (!retry.ok) return
    assert.equal(retry.alreadyClean, true)
    assert.deepEqual(retry.cleaned, saved.cleaned)
    const cleanedEvents = readEventsOf(f.runRoot).filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, '补写唯一一条 run.cleaned 事件')
    assert.equal((cleanedEvents[0] as { at?: number }).at, saved.cleaned?.at)
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, RUN_ID)
    assert.ok(readFileSync(join(f.runRoot, 'TASKS.md'), 'utf8').includes(RUN_ID), 'TASKS.md 尽量补渲染')
    const third = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(third.ok, true)
    if (third.ok) assert.equal(third.alreadyClean, true)
    assert.equal(readEventsOf(f.runRoot).filter(event => event.type === 'run.cleaned').length, 1, '幂等不重复追加')
  })

  test('P2-3b concurrent ensureCleanupRecorded appends run.cleaned exactly once and every caller succeeds', async () => {
    // 构造「tasks.json 已有 cleaned、state.jsonl 缺失 run.cleaned」的提交窗口：
    // 多路并发补写（各自构造 GuardStore，与通道各入口一致）都不得重复追加事件。
    const runRoot = mkdtempSync(join(tmpdir(), 'cleanup-ledger-'))
    roots.push(runRoot)
    const cleaned = {
      at: 1700000000123,
      worktreeRemoved: true,
      branchDeleted: true,
      deletedTags: [`guard/${RUN_ID}/T1`],
    }
    await new GuardStore(runRoot).update(stateOf({ cleaned }), [])
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      ensureCleanupRecorded(new GuardStore(runRoot), RUN_ID, cleaned)))
    for (const result of results) assert.equal(result.ok, true, result.ok ? '' : result.message)
    assert.equal(results.filter(result => result.ok && result.appended).length, 1, '并发调用只有一个真正追加事件')
    const cleanedEvents = readEventsOf(runRoot).filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, '并发补写最终 state.jsonl 恰好一条 run.cleaned')
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, RUN_ID)
    assert.equal((cleanedEvents[0] as { at?: number }).at, cleaned.at)
    // 单线程重复调用保持幂等：不再追加。
    const again = await ensureCleanupRecorded(new GuardStore(runRoot), RUN_ID, cleaned)
    assert.equal(again.ok, true)
    if (again.ok) assert.equal(again.appended, false)
    assert.equal(readEventsOf(runRoot).filter(event => event.type === 'run.cleaned').length, 1)
  })

  test('P2-3c a torn trailing half-line in state.jsonl never misreports or blocks the missing event', async () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'cleanup-ledger-'))
    roots.push(runRoot)
    const cleaned = {
      at: 1700000000456,
      worktreeRemoved: true,
      branchDeleted: true,
      deletedTags: [],
    }
    await new GuardStore(runRoot).update(stateOf({ cleaned }), [])
    const eventsPath = join(runRoot, 'state.jsonl')
    // 模拟上一次 append 写到一半崩溃：末尾是没有换行的半行 JSON。
    const prefix = '{"type":"turn.started","at":1}\n{"type":"run.cle'
    writeFileSync(eventsPath, prefix)
    const result = await ensureCleanupRecorded(new GuardStore(runRoot), RUN_ID, cleaned)
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (result.ok) assert.equal(result.appended, true)
    const raw = readFileSync(eventsPath, 'utf8')
    assert.ok(raw.startsWith(prefix), 'state.jsonl 只追加，不改写/不截断既有字节')
    // 新的完整事件必须从新行开始，不能粘在半行后面。
    const validEvents = raw.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as GuardEvent] } catch { return [] }
    })
    assert.equal(validEvents.filter(event => event.type === 'run.cleaned').length, 1, '半行存在时仍只补一条完整事件')
    // 再次调用不得因那行残片误报，也不得重复追加。
    const again = await ensureCleanupRecorded(new GuardStore(runRoot), RUN_ID, cleaned)
    assert.equal(again.ok, true, again.ok ? '' : again.message)
    if (again.ok) assert.equal(again.appended, false)
    const after = readFileSync(eventsPath, 'utf8')
    assert.ok(after.startsWith(prefix), '重试仍只追加')
    assert.equal(after.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as GuardEvent] } catch { return [] }
    }).filter(event => event.type === 'run.cleaned').length, 1, '重试不重复追加')
  })

  test('P2-3d runCleanup on a state.jsonl missing its trailing newline records one parseable run.cleaned and keeps every byte of the prefix', async () => {
    // review-cleanup-r4 P2：崩溃可能留下末尾没有换行的完整 JSON 行。完整清理成功路径
    // 走的是 mutate → appendEventsUnlocked，不能把 run.cleaned 直接粘到这一行后面。
    const f = await fixture()
    const eventsPath = join(f.runRoot, 'state.jsonl')
    const prefix = '{"type":"turn.started","at":1}'
    writeFileSync(eventsPath, prefix)
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (!result.ok) return
    assert.equal(result.alreadyClean, false, '首次清理不是幂等回包')
    assert.deepEqual(result.cleaned.deletedTags, [`guard/${RUN_ID}/T1`])
    const raw = readFileSync(eventsPath, 'utf8')
    assert.ok(raw.startsWith(prefix), 'state.jsonl 只追加，既有字节前缀不变')
    const lines = raw.split('\n').filter(line => line.trim() !== '')
    // 每一行都必须是可解析的 JSON：新事件不能粘在旧行后面成为非法行。
    const parsed = lines.map(line => JSON.parse(line) as GuardEvent)
    const cleanedEvents = parsed.filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, 'run.cleaned 恰好一条')
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, RUN_ID)
    assert.equal(parsed.length, 2, '旧事件 + 新事件各占一行')
    const second = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(second.ok, true, second.ok ? '' : second.message)
    if (second.ok) assert.equal(second.alreadyClean, true)
    assert.equal(readFileSync(eventsPath, 'utf8'), raw, '再次调用 alreadyClean 时不追加任何字节')
  })

  test('P2-3e runCleanup with a truncated trailing half-line starts the new event on a fresh line', async () => {
    // 残片本身无法解析，但新追加的 run.cleaned 必须另起一行且可解析，只出现一条。
    const f = await fixture()
    const eventsPath = join(f.runRoot, 'state.jsonl')
    const prefix = '{"type":"turn.started","at":1}\n{"type":"run.cle'
    writeFileSync(eventsPath, prefix)
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (!result.ok) return
    assert.equal(result.alreadyClean, false)
    const raw = readFileSync(eventsPath, 'utf8')
    assert.ok(raw.startsWith(prefix), 'state.jsonl 只追加，既有字节前缀不变')
    assert.equal(raw[prefix.length], '\n', '新事件前必须先补换行，不能粘在残片后面')
    const validEvents = raw.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as GuardEvent] } catch { return [] }
    })
    const cleanedEvents = validEvents.filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, '残片之后恰好一条可解析的 run.cleaned')
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, RUN_ID)
    const second = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(second.ok, true, second.ok ? '' : second.message)
    if (second.ok) assert.equal(second.alreadyClean, true)
    const after = readFileSync(eventsPath, 'utf8')
    assert.equal(after, raw, 'alreadyClean 幂等入口不重复追加')
  })

  test('P2-4 the cleanup intent is on disk before worktree remove is invoked', async () => {
    const f = await fixture()
    const snapshots: GuardState[] = []
    const recorder: GitRunner = (cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        snapshots.push(JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState)
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: recorder })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    assert.equal(snapshots.length, 1, 'worktree remove 被调用了一次')
    const onDisk = snapshots[0] as GuardState
    const intent = cleanupIntentOf(onDisk)
    assert.ok(intent !== undefined, 'worktree remove 调用瞬间清理意图已在磁盘')
    assert.equal(intent?.worktreePath, f.worktree)
    assert.equal(intent?.branch, BRANCH)
    assert.equal(intent?.tags.includes(`guard/${RUN_ID}/T1`), true)
    assert.equal(onDisk.cleaned, undefined, '删除前尚未写 cleaned')
  })

  test('P2-4 a failed worktree remove keeps the intent on disk and leaves branch and tags untouched', async () => {
    const f = await fixture()
    const failingRemove: GitRunner = (cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        return Promise.resolve({ code: 1, stdout: '', stderr: 'fatal: simulated remove failure' })
      }
      const done = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
      return Promise.resolve({ code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' })
    }
    const result = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false, gitRun: failingRemove })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.reasonCode, 'worktree-remove-failed')
    assert.ok(result.message.includes('simulated remove failure'), result.message)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.ok(cleanupIntentOf(saved) !== undefined, 'remove 失败后意图仍在账')
    assert.equal(saved.cleaned, undefined)
    assert.equal(existsSync(f.worktree), true)
    assert.equal(branchExists(f.owner, BRANCH), true)
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true)
    const retry = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(retry.ok, true, retry.ok ? '' : retry.message)
  })

  test('P3-1 GuardState carries the cleanup intent as a first-class optional field', () => {
    const intent: CleanupIntent = {
      version: 1,
      runId: RUN_ID,
      worktreePath: '/tmp/wt',
      branch: BRANCH,
      fromSha: 'a'.repeat(40),
      to: 'dev',
      startedAt: 1,
      tags: [`guard/${RUN_ID}/T1`],
    }
    const state: GuardState = { ...stateOf(), cleanup: intent }
    assert.deepEqual(cleanupIntentOf(state), intent)
    const roundTrip = JSON.parse(JSON.stringify(state)) as GuardState
    assert.deepEqual(cleanupIntentOf(roundTrip), intent)
    assert.equal(cleanupIntentOf(stateOf()), undefined, '旧台账没有 cleanup 字段时读作 undefined')
  })

  test('P3-2 cleanupIntentOf rejects foreign tag namespaces and non-finite startedAt', () => {
    const base: CleanupIntent = {
      version: 1,
      runId: RUN_ID,
      worktreePath: '/tmp/wt',
      branch: BRANCH,
      fromSha: 'a'.repeat(40),
      to: 'dev',
      startedAt: 1,
      tags: [`guard/${RUN_ID}/T1`],
    }
    const stateWith = (cleanup: unknown): GuardState => ({ ...stateOf(), cleanup } as unknown as GuardState)
    assert.ok(cleanupIntentOf(stateWith(base)) !== undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, tags: ['v1.0.0'] })), undefined, '命名空间外的 tag 必须拒绝')
    assert.equal(cleanupIntentOf(stateWith({ ...base, tags: [`guard/${RUN_ID}/T1`, 'v1.0.0'] })), undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, tags: ['guard/other-run/T1'] })), undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, startedAt: Number.NaN })), undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, startedAt: Number.POSITIVE_INFINITY })), undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, startedAt: Number.NEGATIVE_INFINITY })), undefined)
    assert.equal(cleanupIntentOf(stateWith({ ...base, startedAt: '1' })), undefined)
  })

  test('P3-2 a tampered intent with a foreign tag is ignored and never deletes an arbitrary ref', async () => {
    const f = await fixture()
    git(f.owner, ['tag', 'v1.0.0'])
    const state = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    const tampered = {
      ...state,
      cleanup: {
        version: 1,
        runId: RUN_ID,
        worktreePath: f.worktree,
        branch: BRANCH,
        fromSha: state.merged?.fromSha ?? '',
        to: 'dev',
        startedAt: 1,
        tags: ['v1.0.0', `guard/${RUN_ID}/T1`],
      },
    }
    writeFileSync(join(f.runRoot, 'tasks.json'), JSON.stringify(tampered, null, 2))
    rmSync(f.worktree, { recursive: true, force: true })
    const refused = await runCleanup({ runRoot: f.runRoot, ownerCwd: f.owner, turnOpen: false })
    assert.equal(refused.ok, false)
    if (refused.ok) return
    assert.equal(refused.reasonCode, 'missing-checkout', '非法意图读作 undefined，不能凭它跳过闸门 3')
    assert.equal(tagExists(f.owner, 'v1.0.0'), true, '任意 ref 绝不能被删')
    assert.equal(tagExists(f.owner, `guard/${RUN_ID}/T1`), true)
    assert.equal(branchExists(f.owner, BRANCH), true)
    const saved = JSON.parse(readFileSync(join(f.runRoot, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(saved.cleaned, undefined)
  })
})

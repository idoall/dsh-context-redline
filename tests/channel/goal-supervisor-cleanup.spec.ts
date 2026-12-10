/**
 * 合并之后的显式工作树清理（`docs/26` §二十二 Q1–Q11）。
 *
 * 用一个**真实**临时 git 仓：工作树、分支、tag 的真相只能由 git 回答，桩会把这几道
 * 闸门的错都掩盖掉。断言分两类：拒绝时"什么都没有变"，成功时"该没的没了、该留的还在"。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { runCleanup } from '../../src/host/goal-supervisor/cleanup'
import { GUARD_SCHEMA_VERSION, type GuardState } from '../../src/host/goal-supervisor/schema'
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
})

/**
 * `docs/23` §M3-1 / `docs/24` W07: the read-only repository facts the merge
 * confirmation card needs.
 *
 * Every fixture below is a REAL temporary git repository: `git worktree add`
 * really checks a second branch out into a second directory, and the conflict
 * fixtures really produce a merge conflict. No git output is stubbed, because a
 * stubbed `worktree list` or `merge-tree` body would let a parser pass while the
 * real byte layout (NUL-separated records, the blank line before the
 * informational messages) is parsed wrongly.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  createRunWorktree,
  mergeTreeCheck,
  repoFacts,
  targetBranchCheckout,
  worktreeList,
  type GitResult,
  type GitRunner,
} from '../../src/host/goal-supervisor/git'

const exec = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Run git for real and return its stdout (`-q` keeps the test output quiet). */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd })
  return stdout
}

/** A real path with every symlink resolved, so `git`'s own spelling compares equal. */
async function canonical(path: string): Promise<string> {
  return await realpath(path)
}

/** A fresh temp root; resolved up front because macOS `/var` is a symlink to `/private/var`. */
async function tempRoot(): Promise<string> {
  const root = await canonical(await mkdtemp(join(tmpdir(), 'guard-repo-facts-')))
  roots.push(root)
  return root
}

/** A real repository with one commit on `main`; `<root>/repo`. */
async function repo(root?: string): Promise<string> {
  const base = root ?? await tempRoot()
  const cwd = join(base, 'repo')
  await mkdir(cwd, { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main', '.')
  await git(cwd, 'config', 'user.email', 'guard@test')
  await git(cwd, 'config', 'user.name', 'guard')
  await writeFile(join(cwd, 'f.txt'), 'base\n')
  await git(cwd, 'add', 'f.txt')
  await git(cwd, 'commit', '-qm', 'base')
  return cwd
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

interface Recorder {
  readonly runner: GitRunner
  readonly calls: readonly string[][]
}

/**
 * A runner that records every argv it is handed.
 *
 * Used only where the assertion is "no git command may run at all": the recorded
 * call count is the whole point, so it never answers a real repository.
 */
function recorder(): Recorder {
  const calls: string[][] = []
  const spawned: GitResult = { code: 0, stdout: '', stderr: '' }
  const runner: GitRunner = async (_cwd, args) => {
    calls.push([...args])
    return spawned
  }
  return { runner, calls }
}

function targetOf(
  targets: readonly { readonly branch: string; readonly checkedOutAt?: string }[],
  branch: string,
): { readonly branch: string; readonly checkedOutAt?: string } {
  const found = targets.find(item => item.branch === branch)
  assert.ok(found !== undefined, `mergeTargets must contain ${branch}: ${JSON.stringify(targets)}`)
  return found
}

describe('goal-supervisor repo facts: merge targets', () => {
  test('reports where each merge target is checked out (dev in a second real worktree, main in the main repo)', async () => {
    const cwd = await repo()
    await git(cwd, 'branch', 'dev')
    const sibling = join(dirname(cwd), 'wt-dev')
    // A REAL second checkout: `git worktree add` is what puts `dev` into another
    // directory, and only `worktree list --porcelain -z` knows about it.
    await git(cwd, 'worktree', 'add', '-q', sibling, 'dev')

    const facts = await repoFacts(cwd)
    assert.equal(facts.isGit, true)
    const targets = facts.mergeTargets ?? []

    const devCheckout = targetOf(targets, 'dev').checkedOutAt
    assert.ok(devCheckout !== undefined, `dev must report the worktree that has it checked out: ${JSON.stringify(targets)}`)
    assert.equal(await canonical(devCheckout), await canonical(sibling))

    const mainCheckout = targetOf(targets, 'main').checkedOutAt
    assert.ok(mainCheckout !== undefined, `main must report the main repository: ${JSON.stringify(targets)}`)
    assert.equal(await canonical(mainCheckout), await canonical(cwd))

    assert.deepEqual(targets.map(item => item.branch), ['dev', 'main'])
    assert.deepEqual([...(facts.localBranches ?? [])], ['main', 'dev'])
  })

  test('only lists branches whose local ref really exists, and never a merely-created side branch', async () => {
    const cwd = await repo()
    await git(cwd, 'branch', 'dev')
    await git(cwd, 'branch', 'feature-x')
    const facts = await repoFacts(cwd)

    assert.ok((facts.localBranches ?? []).includes('feature-x'), 'a local branch that is not checked out is still offered as a base')
    // `main` and `dev` exist; `master` does not. A candidate list that skips the
    // `rev-parse --verify` probe advertises a branch the merge would then fail on.
    assert.deepEqual((facts.mergeTargets ?? []).map(item => item.branch), ['dev', 'main'])
    assert.ok(!(facts.mergeTargets ?? []).some(item => item.branch === 'feature-x'), 'feature-x is not a supported merge target')
  })

  test('pins current, dev, main and master above the alphabetically sorted remainder', async () => {
    const cwd = await repo()
    for (const name of ['aaa', 'dev', 'master', 'feature-a']) await git(cwd, 'branch', name)
    const facts = await repoFacts(cwd)
    // `main` is the checked-out branch, so it leads; `dev` and `master` follow in
    // the contract order; the rest is `localeCompare` order.
    assert.deepEqual([...(facts.localBranches ?? [])], ['main', 'dev', 'master', 'aaa', 'feature-a'])
  })
})

describe('goal-supervisor repo facts: graceful degradation', () => {
  test('a directory that is not a repository reports isGit:false and no branch surface', async () => {
    const root = await tempRoot()
    const facts = await repoFacts(root)
    assert.equal(facts.isGit, false)
    assert.equal(facts.branch, undefined)
    assert.equal(facts.localBranches, undefined)
    assert.equal(facts.mergeTargets, undefined)
  })

  test('a repository without any commit degrades without throwing', async () => {
    const root = await tempRoot()
    const cwd = join(root, 'empty')
    await mkdir(cwd)
    await git(cwd, 'init', '-q', '-b', 'main', '.')

    const facts = await repoFacts(cwd)
    assert.equal(facts.isGit, true)
    // An unborn branch names no branch to publish, and no ref exists to merge into.
    assert.equal(facts.branch, undefined)
    assert.deepEqual([...(facts.localBranches ?? [])], [])
    assert.deepEqual([...(facts.mergeTargets ?? [])], [])
  })

  test('a detached HEAD omits the branch and leaves the merged-out target unchecked', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'g.txt'), 'g\n')
    await git(cwd, 'add', 'g.txt')
    await git(cwd, 'commit', '-qm', 'second')
    const older = (await git(cwd, 'rev-parse', 'HEAD~1')).trim()
    await git(cwd, 'checkout', '-q', '--detach', older)

    const facts = await repoFacts(cwd)
    assert.equal(facts.isGit, true)
    assert.equal(facts.branch, undefined)
    assert.deepEqual([...(facts.localBranches ?? [])], ['main'])
    // No worktree has `refs/heads/main` checked out now: the field is OMITTED,
    // never present as `undefined`.
    assert.deepEqual([...(facts.mergeTargets ?? [])], [{ branch: 'main' }])
  })
})

describe('goal-supervisor worktree list', () => {
  test('parses the NUL-separated porcelain records, including a worktree path with a space', async () => {
    const cwd = await repo()
    await git(cwd, 'branch', 'dev')
    const spaced = join(dirname(cwd), 'wt with space')
    await git(cwd, 'worktree', 'add', '-q', spaced, 'dev')

    const entries = await worktreeList(cwd)
    assert.equal(entries.length, 2, `expected two worktrees: ${JSON.stringify(entries)}`)
    assert.ok(!entries.some(entry => entry.path.includes('\u0000')), 'a record boundary must never leak into a path')

    const spacedEntry = entries.find(entry => entry.path.endsWith('/wt with space'))
    assert.ok(spacedEntry !== undefined, `the spaced worktree path was parsed wrongly: ${JSON.stringify(entries.map(entry => entry.path))}`)
    assert.equal(await canonical(spacedEntry.path), await canonical(spaced))
    // The raw refname, prefix included: callers compare against `refs/heads/<name>`.
    assert.equal(spacedEntry.branch, 'refs/heads/dev')
    assert.match(spacedEntry.head ?? '', /^[0-9a-f]{40}$/)

    const mainEntry = entries.find(entry => entry !== spacedEntry)
    assert.ok(mainEntry !== undefined)
    assert.equal(await canonical(mainEntry.path), await canonical(cwd))
    assert.equal(mainEntry.branch, 'refs/heads/main')
  })

  test('an outside-of-a-repository directory yields no entries instead of throwing', async () => {
    const root = await tempRoot()
    assert.deepEqual([...(await worktreeList(root))], [])
  })

  test('a failing git command yields no entries instead of throwing', async () => {
    const failing: GitRunner = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' })
    assert.deepEqual([...(await worktreeList('/nowhere', failing))], [])
  })
})

describe('goal-supervisor target branch checkout', () => {
  test('finds the worktree that checked the branch out, main included', async () => {
    const cwd = await repo()
    await git(cwd, 'branch', 'dev')
    const sibling = join(dirname(cwd), 'wt-dev')
    await git(cwd, 'worktree', 'add', '-q', sibling, 'dev')

    const dev = await targetBranchCheckout(cwd, 'dev')
    assert.ok(dev !== null, 'dev is checked out in the sibling worktree')
    assert.equal(await canonical(dev.path), await canonical(sibling))
    assert.equal(dev.head, (await git(cwd, 'rev-parse', 'refs/heads/dev')).trim())

    const main = await targetBranchCheckout(cwd, 'main')
    assert.ok(main !== null, 'main is checked out in the main repository')
    assert.equal(await canonical(main.path), await canonical(cwd))
  })

  test('returns null for a branch no worktree has checked out, and for one that does not exist', async () => {
    const cwd = await repo()
    await git(cwd, 'branch', 'feature-x')
    assert.equal(await targetBranchCheckout(cwd, 'feature-x'), null)
    assert.equal(await targetBranchCheckout(cwd, 'no-such-branch'), null)
  })

  test('rejects an unsafe branch name before running a single git command', async () => {
    const cwd = await repo()
    // `--force` would become argument injection and `a b` would split into two
    // argv entries, so neither may ever reach the injectable runner.
    for (const unsafe of ['--force', 'a b', '', '-x', 'main ', 'a..b', 'a/../b', 'a~b', 'dev\u0000x']) {
      const recorded = recorder()
      assert.equal(
        await targetBranchCheckout(cwd, unsafe, recorded.runner),
        null,
        `${JSON.stringify(unsafe)} must be rejected`,
      )
      assert.equal(recorded.calls.length, 0, `${JSON.stringify(unsafe)} must run no git command`)
    }
    // ...and a legal name really does reach git, proving the guard is not a
    // blanket refusal that would silently disable the feature.
    const legal = recorder()
    assert.equal(await targetBranchCheckout(cwd, 'dev', legal.runner), null)
    assert.equal(legal.calls.length, 1)
  })
})

describe('goal-supervisor merge-tree conflict pre-check', () => {
  test('reports exactly the conflicting path and drops the informational messages', async () => {
    const cwd = await repo()
    await git(cwd, 'checkout', '-q', '-b', 'feat')
    await writeFile(join(cwd, 'f.txt'), 'feature\n')
    await git(cwd, 'commit', '-qam', 'feature')
    const source = (await git(cwd, 'rev-parse', 'HEAD')).trim()
    await git(cwd, 'checkout', '-q', 'main')
    await writeFile(join(cwd, 'f.txt'), 'target\n')
    await git(cwd, 'commit', '-qam', 'target')
    const target = (await git(cwd, 'rev-parse', 'HEAD')).trim()

    const beforeBytes = await sha256(join(cwd, 'f.txt'))
    const beforeStatus = (await git(cwd, 'status', '--porcelain')).trim()

    const result = await mergeTreeCheck(cwd, target, source)

    assert.equal(result.code, 1)
    assert.match(result.treeSha ?? '', /^[0-9a-f]{40}$/)
    // `merge-tree` prints the paths, then ONE BLANK LINE, then prose such as
    // `Auto-merging f.txt` and `CONFLICT (content): Merge conflict in f.txt`.
    // Only the paths before the blank line are conflict files.
    assert.deepEqual(
      [...result.conflictFiles],
      ['f.txt'],
      `conflictFiles must hold real paths only, never informational lines; got ${JSON.stringify(result.conflictFiles)}`,
    )
    assert.ok(
      !result.conflictFiles.some(file => file.startsWith('Auto-merging') || file.startsWith('CONFLICT')),
      `informational lines leaked into conflictFiles: ${JSON.stringify(result.conflictFiles)}`,
    )

    // The pre-check is pure object-database arithmetic: the worktree is untouched.
    assert.equal(await sha256(join(cwd, 'f.txt')), beforeBytes)
    assert.equal((await git(cwd, 'status', '--porcelain')).trim(), beforeStatus)
  })

  test('passes a clean merge with no conflict files and no worktree change', async () => {
    const cwd = await repo()
    await git(cwd, 'checkout', '-q', '-b', 'side')
    await writeFile(join(cwd, 'g.txt'), 'side\n')
    await git(cwd, 'add', 'g.txt')
    await git(cwd, 'commit', '-qm', 'side')
    const source = (await git(cwd, 'rev-parse', 'HEAD')).trim()
    await git(cwd, 'checkout', '-q', 'main')
    const target = (await git(cwd, 'rev-parse', 'HEAD')).trim()

    const result = await mergeTreeCheck(cwd, target, source)
    assert.equal(result.code, 0)
    assert.deepEqual([...result.conflictFiles], [])
    assert.match(result.treeSha ?? '', /^[0-9a-f]{40}$/)
    assert.equal((await git(cwd, 'status', '--porcelain')).trim(), '')
  })

  test('passes a clean AUTO-merge, whose informational `Auto-merging` line is still not a conflict file', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'lines.txt'), 'l1\nl2\nl3\n')
    await git(cwd, 'add', 'lines.txt')
    await git(cwd, 'commit', '-qm', 'three lines')
    await git(cwd, 'checkout', '-q', '-b', 'side')
    await writeFile(join(cwd, 'lines.txt'), 'S1\nl2\nl3\n')
    await git(cwd, 'commit', '-qam', 'side edits line 1')
    const source = (await git(cwd, 'rev-parse', 'HEAD')).trim()
    await git(cwd, 'checkout', '-q', 'main')
    await writeFile(join(cwd, 'lines.txt'), 'l1\nl2\nL3\n')
    await git(cwd, 'commit', '-qam', 'main edits line 3')
    const target = (await git(cwd, 'rev-parse', 'HEAD')).trim()

    const result = await mergeTreeCheck(cwd, target, source)
    assert.equal(result.code, 0)
    assert.deepEqual([...result.conflictFiles], [])
    assert.match(result.treeSha ?? '', /^[0-9a-f]{40}$/)
  })

  test('refuses a non-hex commit id before running a single git command', async () => {
    const cwd = await repo()
    for (const invalid of ['main', '--help', '', 'abc123', 'z'.repeat(40), 'a'.repeat(41), 'a'.repeat(39)]) {
      const recorded = recorder()
      const result = await mergeTreeCheck(cwd, invalid, 'b'.repeat(40), recorded.runner)
      assert.equal(result.code, 128, `${JSON.stringify(invalid)} must be refused`)
      assert.equal(result.treeSha, undefined)
      assert.deepEqual([...result.conflictFiles], [])
      assert.equal(recorded.calls.length, 0, `${JSON.stringify(invalid)} must run no git command`)
    }
    // The SECOND argument is validated too, not only the first.
    const recorded = recorder()
    const flipped = await mergeTreeCheck(cwd, 'a'.repeat(40), 'main', recorded.runner)
    assert.equal(flipped.code, 128)
    assert.equal(recorded.calls.length, 0)
    // A 64-hex object id (a sha256 repository) is a legal commit id and must reach git.
    const sha256Runner = recorder()
    await mergeTreeCheck(cwd, 'a'.repeat(64), 'b'.repeat(64), sha256Runner.runner)
    assert.equal(sha256Runner.calls.length, 1)
  })

  test('an unknown but well-formed commit id keeps git stderr instead of inventing a conflict', async () => {
    const cwd = await repo()
    const result = await mergeTreeCheck(cwd, 'a'.repeat(40), 'b'.repeat(40))
    // `merge-tree` exits 1 for an unreadable commit as well, but it prints no tree
    // line and no paths: reporting a conflict here would be a fabricated finding.
    assert.equal(result.code, 1)
    assert.equal(result.treeSha, undefined)
    assert.deepEqual([...result.conflictFiles], [])
    assert.notEqual(result.stderr.trim(), '')
  })
})

describe('goal-supervisor read-only self-audit', () => {
  test('the W07 helper block never names a mutating git command', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../../src/host/goal-supervisor/git.ts', import.meta.url)),
      'utf8',
    )
    const start = source.indexOf('// #region w07-readonly-probes')
    const end = source.indexOf('// #endregion w07-readonly-probes')
    assert.ok(start >= 0, 'git.ts must mark the W07 block with a #region sentinel')
    assert.ok(end > start, 'git.ts must close the W07 block with a #endregion sentinel')
    const block = source.slice(start, end)

    // Every argv array the block builds must start with a read-only subcommand.
    const commands = [...block.matchAll(/\[\s*'([a-z][a-z-]*)'/g)].map(match => match[1] ?? '')
    for (const expected of ['worktree', 'merge-tree', 'rev-parse']) {
      assert.ok(commands.includes(expected), `the block must still build a '${expected}' argv; found ${JSON.stringify(commands)}`)
    }
    const readOnly = new Set([
      'worktree', 'merge-tree', 'rev-parse', 'for-each-ref', 'status', 'config', 'symbolic-ref', 'rev-list', 'merge-base',
    ])
    for (const command of commands) {
      assert.ok(readOnly.has(command), `git subcommand '${command}' is outside the read-only whitelist`)
    }

    for (const forbidden of ["'commit-tree'", "'update-ref'", "'push'", "'clean'", "'reset'", "'checkout'", "'tag'", "'merge'", "'worktree', 'remove'"]) {
      assert.ok(!block.includes(forbidden), `the W07 block must not contain ${forbidden}`)
    }
  })
})

describe('goal-supervisor run worktree base rev', () => {
  /** A real repository whose `dev` branch is one commit ahead of `main`. */
  async function repoWithDevAhead(): Promise<{ cwd: string; mainSha: string; devSha: string }> {
    const cwd = await repo()
    await git(cwd, 'checkout', '-q', '-b', 'dev')
    await writeFile(join(cwd, 'dev.txt'), 'dev only\n')
    await git(cwd, 'add', 'dev.txt')
    await git(cwd, 'commit', '-qm', 'dev only')
    const devSha = (await git(cwd, 'rev-parse', 'dev')).trim()
    await git(cwd, 'checkout', '-q', 'main')
    const mainSha = (await git(cwd, 'rev-parse', 'HEAD')).trim()
    assert.notEqual(devSha, mainSha, 'the fixture must leave dev and main on different commits')
    return { cwd, mainSha, devSha }
  }

  test('starts the run worktree at the requested base rev, not at HEAD', async () => {
    const { cwd, devSha } = await repoWithDevAhead()
    const target = join(dirname(cwd), 'guard-from-dev')

    await createRunWorktree(cwd, target, 'guard/from-dev', 'dev')

    assert.equal((await git(target, 'rev-parse', 'HEAD')).trim(), devSha)
    // The source checkout is not the vehicle: it keeps `main` checked out and clean.
    assert.equal((await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'main')
    assert.equal((await git(cwd, 'status', '--porcelain')).trim(), '')
  })

  test('accepts a full commit sha as the base rev', async () => {
    const { cwd, devSha } = await repoWithDevAhead()
    const target = join(dirname(cwd), 'guard-from-sha')
    await createRunWorktree(cwd, target, 'guard/from-sha', devSha)
    assert.equal((await git(target, 'rev-parse', 'HEAD')).trim(), devSha)
  })

  test('falls back to HEAD when the base rev is omitted or empty', async () => {
    const { cwd, mainSha } = await repoWithDevAhead()
    const implicit = join(dirname(cwd), 'guard-base-implicit')
    await createRunWorktree(cwd, implicit, 'guard/base-implicit')
    assert.equal((await git(implicit, 'rev-parse', 'HEAD')).trim(), mainSha)

    const empty = join(dirname(cwd), 'guard-base-empty')
    await createRunWorktree(cwd, empty, 'guard/base-empty', '')
    assert.equal((await git(empty, 'rev-parse', 'HEAD')).trim(), mainSha)
  })

  test('refuses an unsafe base rev before running a single git command', async () => {
    const cwd = await repo()
    for (const unsafe of ['-evil', 'a b', 'dev..x', 'x\u0000y']) {
      const recorded = recorder()
      const target = join(dirname(cwd), 'guard-base-unsafe')
      await assert.rejects(
        createRunWorktree(cwd, target, 'guard/base-unsafe', unsafe, recorded.runner),
        new RegExp(`worktree base ref is invalid: ${unsafe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
        `${JSON.stringify(unsafe)} must be refused by name`,
      )
      assert.equal(recorded.calls.length, 0, `${JSON.stringify(unsafe)} must run no git command`)
      assert.equal(existsSync(target), false, `${JSON.stringify(unsafe)} must not create the worktree`)
    }
  })

  test('still refuses a worktree whose branch already exists', async () => {
    const { cwd } = await repoWithDevAhead()
    await createRunWorktree(cwd, join(dirname(cwd), 'guard-dup'), 'guard/dup', 'dev')
    const second = join(dirname(cwd), 'guard-dup-2')
    await assert.rejects(
      createRunWorktree(cwd, second, 'guard/dup', 'dev'),
      /branch already exists: guard\/dup/,
    )
    assert.equal(existsSync(second), false)
  })
})

// ── T2 · 源仓未提交内容（只读、fail-closed）────────────────────────────────────
//
// 判定表的每一格都在这里：A1 干净 / A2 staged / A3 unstaged / A4 untracked（含
// 新目录里的深层文件，否则去掉 `--untracked-files=all` 也能过）/ A5 rename 双路径 /
// A6 非 git 键完全省略 / A7 status 非零退出必须 fail-closed。
//
// 期望值全部来自需求（「新建工作树前必须能证明源仓干净」），不是从实现抄回来的：
// 断言只看 `dirty` 与 `dirtyFiles`，不关心内部用了哪个 git 参数。

/** A real `git` invocation in the module's own `{ code, stdout, stderr }` shape. */
async function realRun(cwd: string, args: readonly string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec('git', [...args], { cwd })
    return { code: 0, stdout, stderr }
  } catch (error) {
    // `promisify(execFile)` rejects on a non-zero exit; the module reads a result
    // object instead, so the failure is unfolded back into one.
    const failed = error as { code?: number, stdout?: string, stderr?: string }
    return {
      code: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    }
  }
}

/**
 * The same real runner, except `git status` fails the way a held `index.lock`
 * fails. Every other probe still answers from the real repository, so the facts
 * are otherwise complete — only the dirty question becomes unanswerable.
 */
function failingStatus(calls: string[][]): GitRunner {
  return async (cwd, args) => {
    calls.push([...args])
    if (args[0] === 'status') return { code: 128, stdout: '', stderr: 'fatal: unable to read .git/index' }
    return await realRun(cwd, args)
  }
}

describe('goal-supervisor repo facts: uncommitted work (T2)', () => {
  test('A1 a clean checkout reports dirty:false and no files', async () => {
    const cwd = await repo()
    const facts = await repoFacts(cwd)

    assert.equal(facts.isGit, true)
    // The key is PRESENT in a repository: "no commits yet" and "clean" are not
    // the same answer, and a caller must not have to tell them apart by absence.
    assert.equal('dirty' in facts, true)
    assert.equal(facts.dirty, false)
    assert.deepEqual(facts.dirtyFiles, [])
  })

  test('A2 a staged file makes the tree dirty and is named', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'staged.txt'), 'staged\n')
    await git(cwd, 'add', 'staged.txt')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true)
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['staged.txt'])
  })

  test('A3 an unstaged modification makes the tree dirty and is named', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'f.txt'), 'modified\n')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true)
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['f.txt'])
  })

  test('A4 an untracked file INSIDE A NEW DIRECTORY is named by its real path', async () => {
    const cwd = await repo()
    await mkdir(join(cwd, 'newdir', 'deep'), { recursive: true })
    await writeFile(join(cwd, 'newdir', 'deep', 'a.txt'), 'untracked\n')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true)
    // `git status` without `--untracked-files=all` collapses the whole new
    // directory into `newdir/`; the file the human must clean up would vanish
    // from the list. This cell is the one that catches that shortcut.
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['newdir/deep/a.txt'])
    assert.ok(
      !(facts.dirtyFiles ?? []).includes('newdir/'),
      `untracked paths must be the real files, never the collapsed directory: ${JSON.stringify(facts.dirtyFiles)}`,
    )
  })

  test('A5 a rename names the destination AND the source, like changedPaths does', async () => {
    const cwd = await repo()
    await git(cwd, 'mv', 'f.txt', 'moved.txt')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true)
    // Moving a file out of a task's scope must stay visible: `changedPaths` has
    // always reported both halves of a rename, and this field answers the same
    // question, so it may not silently drop the source.
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['f.txt', 'moved.txt'])
  })

  test('A1b the list is deduplicated and deterministically ordered', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'f.txt'), 'modified\n')
    await writeFile(join(cwd, 'b.txt'), 'untracked\n')
    await mkdir(join(cwd, 'c'), { recursive: true })
    await writeFile(join(cwd, 'c', 'd.txt'), 'untracked\n')

    const facts = await repoFacts(cwd)
    const forward = [...(facts.dirtyFiles ?? [])]
    const again = [...((await repoFacts(cwd)).dirtyFiles ?? [])]
    assert.deepEqual(forward, ['b.txt', 'c/d.txt', 'f.txt'])
    assert.deepEqual(again, forward, 'two identical reads must answer in the same order')
  })

  test('A6 outside a repository both keys are ABSENT, never false and []', async () => {
    const root = await tempRoot()
    const facts = await repoFacts(root)

    assert.equal(facts.isGit, false)
    assert.equal('dirty' in facts, false, 'a non-git directory may not fabricate dirty:false')
    assert.equal('dirtyFiles' in facts, false, 'a non-git directory may not fabricate an empty list')
    assert.equal(JSON.stringify(facts), '{"isGit":false}', `the wire shape stays exactly this: ${JSON.stringify(facts)}`)
  })

  test('A7 a failing git status is dirty:true with an empty list, never clean (fail-closed)', async () => {
    const cwd = await repo()
    const calls: string[][] = []
    const facts = await repoFacts(cwd, failingStatus(calls))

    assert.equal(facts.isGit, true)
    // DEV-34: "could not confirm" must never become "confirmed clean". The tree
    // here really is clean; the probe simply cannot answer — and the answer is
    // still the safe one.
    assert.equal(facts.dirty, true, 'a failed git status must never be reported as clean')
    assert.deepEqual([...(facts.dirtyFiles ?? ['sentinel'])], [], 'nothing is claimed about paths that could not be read')

    const statusCall = calls.find(args => args[0] === 'status')
    assert.deepEqual(
      statusCall,
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      'the one porcelain read must ask for every untracked file',
    )
  })

  test('A7-negative the same wrapper with a WORKING status still answers clean', async () => {
    const cwd = await repo()
    const facts = await repoFacts(cwd, realRun)
    // Positive control: without it, an implementation that always says "dirty"
    // would pass A7 and the whole refusal would block every start.
    assert.equal(facts.dirty, false)
    assert.deepEqual(facts.dirtyFiles, [])
  })
})

// ── T2-A8 · 插件自己的台账不算「人的未提交内容」──────────────────────────────
//
// 新增判定表行（先登记再实现）：`.guard/` 与 `docs/guard/` 是插件写在工作区里的
// 运行台账 / 兼容检出。它们不是用户作者的内容，也没有「提交或清理」这个动作可做；
// 把它们算成脏，会让一个**曾经跑过 run 的仓库永远无法再开新工作树**。
// 这与 `changedPaths(cwd, guardDir)` / `dirtyHashes()` 既有的排除规则是同一条。

describe('goal-supervisor repo facts: the plugin\'s own records are not user dirt (T2-A8)', () => {
  test('A8 a lone legacy ledger (.guard + docs/guard) leaves the tree clean', async () => {
    const cwd = await repo()
    await mkdir(join(cwd, '.guard', 'worktrees', 'old-run'), { recursive: true })
    await writeFile(join(cwd, '.guard', 'worktrees', 'old-run', 'tasks.json'), '{}\n')
    await mkdir(join(cwd, 'docs', 'guard', 'old-run', 'tasks', 'T1'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', 'old-run', 'run.json'), '{"runId":"old-run"}\n')
    await writeFile(join(cwd, 'docs', 'guard', 'old-run', 'tasks', 'T1', 'notes.md'), 'notes\n')

    // Positive control: git really sees those files (otherwise this cell would
    // pass even if the fixture wrote nothing at all).
    const raw = await git(cwd, 'status', '--porcelain', '--untracked-files=all')
    assert.ok(raw.includes('docs/guard/old-run/run.json'), raw)

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, false, JSON.stringify(facts))
    assert.deepEqual(facts.dirtyFiles, [])
  })

  test('A8b a user file NEXT TO the ledger still makes the tree dirty', async () => {
    const cwd = await repo()
    await mkdir(join(cwd, 'docs', 'guard', 'old-run'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', 'old-run', 'run.json'), '{}\n')
    await writeFile(join(cwd, 'notes.md'), 'the human\'s own work\n')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true)
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['notes.md'])
  })
})

// ── T2-A8c · 排除必须锚定在仓库根，不能误伤嵌套同名目录 ─────────────────────
//
// `.guard/` / `docs/guard/` 是**仓库根**下的插件保留路径。排除规则若写成
// `path.includes('.guard')` 或 `startsWith('docs/guard')`，就会连带放行
// `sub/.guard`（别人的工具目录）与 `docs/guardian`（前缀撞车的普通目录）——
// 那等于把人真正的未提交内容藏起来。两个反例都必须是红的。

describe('goal-supervisor repo facts: the record exclusion is root-anchored (T2-A8c)', () => {
  test('A8c nested `sub/.guard` and the prefix lookalike `docs/guardian` are NOT excluded', async () => {
    const cwd = await repo()
    for (const rel of ['sub/.guard/keep.txt', 'sub/docs/guard/keep.txt', 'docs/guardian/keep.txt']) {
      await mkdir(dirname(join(cwd, rel)), { recursive: true })
      await writeFile(join(cwd, rel), 'x\n')
    }

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true, JSON.stringify(facts))
    assert.deepEqual(
      [...(facts.dirtyFiles ?? [])],
      ['docs/guardian/keep.txt', 'sub/.guard/keep.txt', 'sub/docs/guard/keep.txt'],
    )
  })

  test('A8d `.agents/worktrees` is not a plugin record path and is reported', async () => {
    const cwd = await repo()
    await mkdir(join(cwd, '.agents', 'worktrees', 'wt1'), { recursive: true })
    await writeFile(join(cwd, '.agents', 'worktrees', 'wt1', 'a.txt'), 'x\n')

    const facts = await repoFacts(cwd)
    assert.equal(facts.dirty, true, 'the DSH pool is not a ledger path: only its own .gitignore hides it')
    assert.deepEqual([...(facts.dirtyFiles ?? [])], ['.agents/worktrees/wt1/a.txt'])
  })
})

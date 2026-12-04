/**
 * `scripts/guard-claim-check.mjs` — the machine teeth behind "可以宣布完成".
 *
 * The fixture is a real run directory plus a real git checkout, because every
 * expectation is about disk truth: a declaration in `notes.md`, a per-round
 * review file, and a `git status` that must name only the task's declared
 * scope. A template declaration, a later blocking section, an empty review, an
 * out-of-scope write and a >1500-line business file each turn a different code
 * red; usage errors are 2, never 1.
 *
 * The last test hashes every byte (including `.git/index`) to prove the check
 * is read-only — a `git status` that silently refreshes the index would fail it.
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { notesSnapshot } from '../../src/host/goal-supervisor/evidence'
import { gateMatrixOf } from '../../src/host/goal-supervisor/gates'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'guard-claim-check.mjs')
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

function run(args: string[], options: { readonly cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => { resolvePromise({ code: code ?? -1, stdout, stderr }) })
  })
}

interface Problem {
  readonly code: string
  readonly message: string
}

interface Fixture {
  readonly root: string
  readonly runDir: string
  readonly repo: string
}

const DECLARATION = '## 完成声明\n\n已改 `src/a.ts`，证据 `evidence/a.md`，命令退出码 0。\n'

async function git(repo: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', ['-C', repo, ...args], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
}

async function fixture(options: {
  readonly notes?: string
  readonly review?: string | null
  readonly scope?: readonly string[]
  readonly modify?: readonly string[]
  readonly extraFiles?: Readonly<Record<string, string>>
  readonly registerSplit?: boolean
  /** Baseline map recorded on the task (pre-existing dirty files). */
  readonly baselineDirty?: Readonly<Record<string, string | 'deleted'>>
  /** Baseline map recorded once on the run (`state.baselineDirty`). */
  readonly runBaselineDirty?: Readonly<Record<string, string | 'deleted'>>
  /** Files written AFTER the base commit (they show as pre-existing dirt). */
  readonly dirtyAfter?: Readonly<Record<string, string>>
  /** Files removed AFTER the base commit (a pre-existing deletion). */
  readonly removeAfter?: readonly string[]
  /** A committed rename; both sides must be judged. */
  readonly rename?: { readonly from: string; readonly to: string }
  readonly probes?: readonly string[]
  readonly probeResults?: Readonly<Record<string, { readonly result: 'pass' | 'fail' | 'unknown'; readonly at?: number }>>
  readonly taskGates?: readonly unknown[]
  readonly runGates?: readonly unknown[]
} = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'guard-claim-'))
  roots.push(root)
  const runDir = join(root, 'run')
  const repo = join(root, 'repo')
  await mkdir(join(runDir, 'tasks', 'T1'), { recursive: true })
  await mkdir(join(runDir, 'review'), { recursive: true })
  await mkdir(join(repo, 'src'), { recursive: true })
  for (const [path, content] of Object.entries(options.extraFiles ?? {})) {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), content, 'utf8')
  }
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
  await writeFile(join(repo, 'src', 'b.ts'), 'export const b = 1\n', 'utf8')
  const tasks = {
    version: 1,
    runId: 'r',
    goal: '目标',
    acceptance: '验收',
    discipline: '纪律',
    goalHash: 'h',
    tasks: [{
      id: 'T1',
      title: '实现',
      status: 'IN_PROGRESS',
      scope: options.scope ?? ['src/a.ts'],
      dependsOn: [],
      acceptance: ['退出码 0'],
      probes: options.probes ?? [],
      requiredProbes: options.probes ?? [],
      probeResults: options.probeResults ?? {},
      ...(options.taskGates === undefined ? {} : { gates: options.taskGates }),
      evidence: [],
      attempts: [],
      scopeApprovedCount: 0,
      ...(options.baselineDirty === undefined ? { baselineDirty: {} } : { baselineDirty: options.baselineDirty }),
    }],
    ...(options.runGates === undefined ? {} : { gates: options.runGates }),
    ...(options.runBaselineDirty === undefined ? {} : { baselineDirty: options.runBaselineDirty }),
    activeTaskIds: ['T1'],
    parallel: 1,
    enforcement: 'enforce',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  }
  await writeFile(join(runDir, 'tasks.json'), JSON.stringify(tasks), 'utf8')
  await writeFile(join(runDir, 'run.json'), JSON.stringify({ version: 1, runId: 'r', epoch: 1, goalHash: 'h', phase: 'running', setup: { goal: true, anchors: true, guard: true, firstMessage: true }, mirror: { mode: 'auto' }, workspace: repo, createdAt: 1, updatedAt: 1 }), 'utf8')
  if (options.notes !== undefined) await writeFile(join(runDir, 'tasks', 'T1', 'notes.md'), options.notes, 'utf8')
  if (options.review !== null) {
    await writeFile(join(runDir, 'review', 'T1-review-r1.md'), options.review ?? '# 审查\n\n实现视角与合同盲审均通过。\n', 'utf8')
  }
  await git(repo, 'init', '--quiet')
  await git(repo, 'config', 'user.email', 'fixture@example.com')
  await git(repo, 'config', 'user.name', 'fixture')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '--quiet', '-m', 'base')
  if (options.rename !== undefined) {
    await git(repo, 'mv', options.rename.from, options.rename.to)
  }
  for (const [path, content] of Object.entries(options.dirtyAfter ?? {})) {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), content, 'utf8')
  }
  for (const path of options.removeAfter ?? []) await rm(join(repo, path))
  if (options.registerSplit === true) {
    await mkdir(join(repo, 'docs'), { recursive: true })
    await writeFile(join(repo, 'docs', '18-problem-register.md'), '| DEV-X | 大文件拆分候选 `src/big.ts` | 已登记 |\n', 'utf8')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '--quiet', '-m', 'register split')
  }
  for (const path of options.modify ?? ['src/a.ts']) {
    await writeFile(join(repo, path), 'export const changed = true\n', 'utf8')
  }
  return { root, runDir, repo }
}

function codes(result: RunResult): string[] {
  const parsed = JSON.parse(result.stdout) as { readonly problems: readonly Problem[] }
  return parsed.problems.map(problem => problem.code)
}

describe('guard-claim-check · the honest completion path', () => {
  test('a real declaration, a non-empty review and an in-scope change exit 0', async () => {
    const { runDir } = await fixture({ notes: DECLARATION })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 0, result.stderr)
    const parsed = JSON.parse(result.stdout) as { readonly ok: boolean; readonly task: string; readonly checks: Record<string, number> }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.task, 'T1')
    assert.equal(parsed.checks.declarations, 1)
    assert.equal(parsed.checks.reviews, 1)
    assert.equal(parsed.checks.scopePaths, 1)
  })
})

describe('guard-claim-check · declarations that are not claims', () => {
  test('the seeded template placeholder is not a completion declaration', async () => {
    const notes = '## 完成声明\n\n（本段只能由主会话审查子会话产物后亲自写入；模板占位）\n'
    const { runDir } = await fixture({ notes })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('claim.template'), codes(result).join(','))
  })

  test('a declaration overridden by a later 阻塞 section is blocked', async () => {
    const notes = `${DECLARATION}\n## 阻塞\n\n等待人工确认 scope 扩容。\n`
    const { runDir } = await fixture({ notes })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('claim.blocked'), codes(result).join(','))
  })

  test('the script declaration verdict matches the host snapshot on every shared shape', async () => {
    // The .mjs check cannot import evidence.ts, so this guard pins the three
    // shapes both sides must agree on. A blank declaration is tested separately:
    // the host only rejects template/blocked, the pre-check is intentionally
    // stricter there (an empty claim cannot be judged).
    const cases = [
      { notes: DECLARATION, state: 'real', code: null },
      { notes: '## 完成声明\n\n（本段只能由主会话审查子会话产物后亲自写入；占位）\n', state: 'template', code: 'claim.template' },
      { notes: `${DECLARATION}\n## 阻塞\n\n等待人工确认 scope 扩容。\n`, state: 'blocked', code: 'claim.blocked' },
      { notes: `${DECLARATION}\n## 阻塞（待扩范围批准，非完成声明）\n\n等待人工确认 scope 扩容。\n`, state: 'blocked', code: 'claim.blocked' },
      { notes: `${DECLARATION}\n## 阻塞：等待审批\n\n等待人工确认 scope 扩容。\n`, state: 'blocked', code: 'claim.blocked' },
      { notes: `${DECLARATION}\n### 阻塞已解除\n\n历史问题已解决。\n`, state: 'real', code: null },
    ] as const
    for (const item of cases) {
      const { runDir } = await fixture({ notes: item.notes })
      assert.equal(notesSnapshot(item.notes).declarationState, item.state, 'the host snapshot is the other half of the contract')
      const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
      if (item.code === null) assert.equal(result.code, 0, result.stderr)
      else {
        assert.equal(result.code, 1)
        assert.ok(codes(result).includes(item.code), codes(result).join(','))
      }
    }
    // The documented difference: an empty body is `real` to the host gate but
    // `missing` to the pre-check, because a claim with no text cannot be judged.
    const blank = '## 完成声明\n\n   \n'
    assert.equal(notesSnapshot(blank).declarationState, 'real')
    const { runDir } = await fixture({ notes: blank })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('claim.missing'), codes(result).join(','))
  })

  test('an empty or absent declaration is missing, not passing', async () => {
    for (const notes of [undefined, '## 完成声明\n\n   \n']) {
      const { runDir } = await fixture({ notes })
      const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
      assert.equal(result.code, 1)
      assert.ok(codes(result).includes('claim.missing'), codes(result).join(','))
    }
  })
})

describe('guard-claim-check · review and scope truth', () => {
  test('a missing or empty per-round review is red', async () => {
    const missing = await fixture({ notes: DECLARATION, review: null })
    const missingResult = await run(['--run-dir', missing.runDir, '--task', 'T1', '--json'])
    assert.equal(missingResult.code, 1)
    assert.ok(codes(missingResult).includes('review.missing'), codes(missingResult).join(','))

    const empty = await fixture({ notes: DECLARATION, review: '   \n' })
    const emptyResult = await run(['--run-dir', empty.runDir, '--task', 'T1', '--json'])
    assert.equal(emptyResult.code, 1)
    assert.ok(codes(emptyResult).includes('review.empty'), codes(emptyResult).join(','))
  })

  test('a write outside the declared scope is a violation that names the path', async () => {
    const { runDir } = await fixture({ notes: DECLARATION, modify: ['src/a.ts', 'src/b.ts'] })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    const parsed = JSON.parse(result.stdout) as { readonly problems: readonly Problem[] }
    const violation = parsed.problems.find(problem => problem.code === 'scope.violation')
    assert.ok(violation !== undefined, codes(result).join(','))
    assert.ok(violation.message.includes('src/b.ts'), violation.message)
  })

  test('a >1500-line business file must be registered as a split candidate', async () => {
    const big = Array.from({ length: 1520 }, (_, index) => `export const v${index} = ${index}`).join('\n') + '\n'
    const unregistered = await fixture({
      notes: DECLARATION,
      scope: ['src/big.ts'],
      modify: ['src/big.ts'],
      extraFiles: { 'src/big.ts': 'export const seed = 0\n' },
    })
    await writeFile(join(unregistered.repo, 'src', 'big.ts'), big, 'utf8')
    const red = await run(['--run-dir', unregistered.runDir, '--task', 'T1', '--json'])
    assert.equal(red.code, 1)
    assert.ok(codes(red).includes('split.threshold'), codes(red).join(','))

    const registered = await fixture({
      notes: DECLARATION,
      scope: ['src/big.ts'],
      modify: ['src/big.ts'],
      extraFiles: { 'src/big.ts': 'export const seed = 0\n' },
      registerSplit: true,
    })
    await writeFile(join(registered.repo, 'src', 'big.ts'), big, 'utf8')
    const green = await run(['--run-dir', registered.runDir, '--task', 'T1', '--json'])
    assert.equal(green.code, 0, green.stderr)
  })
})

describe('guard-claim-check · pre-existing dirt and renames', () => {
  const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

  test('a file that was already dirty before the task started is not a scope violation', async () => {
    const content = 'pre-existing work\n'
    const { runDir } = await fixture({
      notes: DECLARATION,
      extraFiles: { 'docs/pre-existing.md': 'seed\n' },
      dirtyAfter: { 'docs/pre-existing.md': content },
      baselineDirty: { 'docs/pre-existing.md': hash(content) },
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 0, result.stderr)
    const parsed = JSON.parse(result.stdout) as { readonly checks: Record<string, number> }
    assert.equal(parsed.checks.baselineExempt, 1)
  })

  test('the run-level baseline is the fallback when the task did not copy it', async () => {
    const content = 'run-level dirt\n'
    const { runDir } = await fixture({
      notes: DECLARATION,
      extraFiles: { 'docs/run-dirty.md': 'seed\n' },
      dirtyAfter: { 'docs/run-dirty.md': content },
      runBaselineDirty: { 'docs/run-dirty.md': hash(content) },
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 0, result.stderr)
  })

  test('a baseline hash that no longer matches does NOT excuse the path', async () => {
    const content = 'changed after the baseline\n'
    const { runDir } = await fixture({
      notes: DECLARATION,
      extraFiles: { 'docs/pre-existing.md': 'seed\n' },
      dirtyAfter: { 'docs/pre-existing.md': content },
      baselineDirty: { 'docs/pre-existing.md': hash('a different snapshot') },
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('scope.violation'), codes(result).join(','))
  })

  test('a pre-existing deletion recorded as `deleted` is exempt; an unrecorded one is not', async () => {
    const exempt = await fixture({
      notes: DECLARATION,
      extraFiles: { 'docs/gone.md': 'seed\n' },
      removeAfter: ['docs/gone.md'],
      baselineDirty: { 'docs/gone.md': 'deleted' },
    })
    const green = await run(['--run-dir', exempt.runDir, '--task', 'T1', '--json'])
    assert.equal(green.code, 0, green.stderr)

    const reported = await fixture({
      notes: DECLARATION,
      extraFiles: { 'docs/gone.md': 'seed\n' },
      removeAfter: ['docs/gone.md'],
    })
    const red = await run(['--run-dir', reported.runDir, '--task', 'T1', '--json'])
    assert.equal(red.code, 1)
    assert.ok(codes(red).includes('scope.violation'), codes(red).join(','))
  })

  test('a rename is judged on BOTH sides, so moving out-of-scope data in is caught', async () => {
    const { runDir } = await fixture({
      notes: DECLARATION,
      scope: ['src/'],
      extraFiles: { 'outside.txt': 'secret\n' },
      rename: { from: 'outside.txt', to: 'src/moved.txt' },
      modify: [],
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    const parsed = JSON.parse(result.stdout) as { readonly problems: readonly Problem[] }
    const violation = parsed.problems.find(problem => problem.code === 'scope.violation')
    assert.ok(violation !== undefined, codes(result).join(','))
    assert.ok(violation.message.includes('outside.txt'), violation.message)
  })
})

describe('guard-claim-check · gate matrix linkage', () => {
  const gate = { id: 'G1', scenario: '异常路径', probe: 'P1', taskId: 'T1', required: true }

  test('a required gate that has not passed blocks the completion claim', async () => {
    const { runDir } = await fixture({
      notes: DECLARATION,
      probes: ['P1'],
      taskGates: [gate],
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    const parsed = JSON.parse(result.stdout) as { readonly checks: Record<string, number>; readonly problems: readonly Problem[] }
    assert.equal(parsed.checks.gateGap, 1)
    const problem = parsed.problems.find(item => item.code === 'gate.unmet')
    assert.ok(problem !== undefined, codes(result).join(','))
    assert.ok(problem.message.includes('G1'), problem.message)
  })

  test('the same gate passes once its probe result is pass', async () => {
    const { runDir } = await fixture({
      notes: DECLARATION,
      probes: ['P1'],
      taskGates: [gate],
      probeResults: { P1: { result: 'pass', at: 1 } },
    })
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 0, result.stderr)
  })

  test('the script names the same failing IDs as the pure matrix', async () => {
    const gates = [
      { id: 'G1', scenario: '正常', probe: 'P1', taskId: 'T1', required: true },
      { id: 'G2', scenario: '异常', probe: 'P2', taskId: 'T1', required: true },
      { id: 'G3', scenario: '兼容', probe: 'P3', taskId: 'T1', required: false },
    ]
    const { runDir } = await fixture({
      notes: DECLARATION,
      probes: ['P1', 'P2', 'P3'],
      taskGates: gates,
      probeResults: { P1: { result: 'pass', at: 1 }, P2: { result: 'fail', at: 1 }, P3: { result: 'fail', at: 1 } },
    })
    const ledger = JSON.parse(await readFile(join(runDir, 'tasks.json'), 'utf8')) as GuardState
    const matrix = gateMatrixOf(ledger)
    assert.ok(matrix !== null)
    assert.deepEqual(matrix.failingIds, ['G2'])
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 1)
    const parsed = JSON.parse(result.stdout) as { readonly problems: readonly Problem[] }
    const problem = parsed.problems.find(item => item.code === 'gate.unmet')
    assert.ok(problem !== undefined)
    for (const id of matrix.failingIds) assert.ok(problem.message.includes(id), `${id} must be named`)
    assert.ok(!problem.message.includes('G3'), 'an optional failure is reported by the matrix, not as a blocker')
  })
})

describe('guard-claim-check · usage errors and read-only behaviour', () => {
  test('missing options, unknown tasks and unreadable ledgers exit 2', async () => {
    const { runDir } = await fixture({ notes: DECLARATION })
    for (const args of [
      ['--task', 'T1'],
      ['--run-dir', runDir],
      ['--run-dir', runDir, '--task', 'T9'],
      ['--run-dir', join(runDir, 'absent'), '--task', 'T1'],
      ['--run-dir', runDir, '--task', 'T1', '--nope'],
    ]) {
      const result = await run(args)
      assert.equal(result.code, 2, args.join(' '))
    }
  })

  test('the check writes nothing, including the git index', async () => {
    const { root, runDir } = await fixture({ notes: DECLARATION })
    async function tree(): Promise<string> {
      const entries: string[] = []
      async function walk(dir: string): Promise<void> {
        for (const name of (await readdir(dir)).sort()) {
          const path = join(dir, name)
          const info = await stat(path)
          if (info.isDirectory()) await walk(path)
          else entries.push(`${path}\u0000${createHash('sha256').update(await readFile(path)).digest('hex')}`)
        }
      }
      await walk(root)
      return createHash('sha256').update(entries.join('\n')).digest('hex')
    }
    const before = await tree()
    const result = await run(['--run-dir', runDir, '--task', 'T1', '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(await tree(), before, 'git status must not refresh the index')
  })
})

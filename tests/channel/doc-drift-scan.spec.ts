/**
 * `scripts/doc-drift-scan.mjs` — one read-only pass over the current documents.
 *
 * Three facts must be mechanically true, because a human re-reading 20 files is
 * exactly the "肉眼检查" this phase removes:
 *   1. every relative link resolves;
 *   2. no unclosed placeholder survived (a backtick-quoted `TODO` status value
 *      is not a placeholder);
 *   3. the handoff character budget reads the same in docs/23 and docs/24.
 *
 * The document list is not duplicated: the scan imports the same constant
 * `scripts/check-docs.mjs` uses, and the test compares the exported list with
 * what the scan reports, so a hardcoded second list turns it red.
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'doc-drift-scan.mjs')
const CHECK_DOCS = join(REPO_ROOT, 'scripts', 'check-docs.mjs')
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
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => { resolvePromise({ code: code ?? -1, stdout, stderr }) })
  })
}

interface Report {
  readonly ok: boolean
  readonly documents: readonly string[]
  readonly requiredDocuments: readonly string[]
  readonly checks: { readonly links: number; readonly placeholders: number; readonly budgets: Readonly<Record<string, number>> }
  readonly problems: readonly { readonly code: string; readonly message: string; readonly line?: number }[]
}

function report(result: RunResult): Report {
  return JSON.parse(result.stdout) as Report
}

function codes(result: RunResult): string[] {
  return report(result).problems.map(problem => problem.code)
}

const SPEC_23 = 'docs/23-dsh-worktree-and-merge-spec.md'
const EXEC_24 = 'docs/24-dsh-worktree-and-merge-execution.md'

async function fixture(options: {
  readonly budget23?: number | null
  readonly budget24?: number | null
  readonly readme?: string
  readonly guide?: string
} = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'doc-drift-'))
  roots.push(root)
  await mkdir(join(root, 'docs'), { recursive: true })
  const budget = (value: number | null | undefined): string => (value === null
    ? '# 规格\n\n没有预算段落。\n'
    : `# 规格\n\n4. \`handoff-skill.ts\` 正文字符预算为**单一 ${value ?? 4200} 字符**，不得放宽。\n`)
  await writeFile(join(root, SPEC_23), budget(options.budget23), 'utf8')
  await writeFile(join(root, EXEC_24), budget(options.budget24), 'utf8')
  await writeFile(join(root, 'README.md'), options.readme ?? '# 产品\n\n- [用户指南](docs/12-user-guide.md)\n', 'utf8')
  await writeFile(join(root, 'docs', '12-user-guide.md'), options.guide ?? '# 指南\n\n正常流程。\n', 'utf8')
  return root
}

describe('doc-drift-scan · the current repository', () => {
  test('all current documents pass and the list is the check-docs list', async () => {
    const result = await run(['--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const output = report(result)
    assert.equal(output.ok, true)
    assert.deepEqual(output.problems, [])
    assert.deepEqual(output.checks.budgets, { handoff: 4200 })

    // Same constant, not a second list: the scan must report exactly the
    // documents `check-docs.mjs` exports, including README and the two specs.
    const exported = await execFileAsync(process.execPath, ['--input-type=module', '-e',
      `import { REQUIRED_DOCS } from ${JSON.stringify(pathToFileURL(CHECK_DOCS).href)}; process.stdout.write(JSON.stringify(REQUIRED_DOCS))`,
    ])
    const required = JSON.parse(exported.stdout) as string[]
    assert.deepEqual(output.requiredDocuments, required)
    for (const path of ['README.md', SPEC_23, EXEC_24]) assert.ok(required.includes(path), path)
  })
})

describe('doc-drift-scan · defects', () => {
  test('a dead relative link is reported with the file and the target', async () => {
    const root = await fixture({ readme: '# 产品\n\n- [缺失](docs/absent.md)\n' })
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('link.missing'), codes(result).join(','))
    const problem = report(result).problems.find(item => item.code === 'link.missing')
    assert.ok(problem?.message.includes('docs/absent.md'), problem?.message ?? '')
  })

  test('an unclosed TODO/TBD placeholder is reported, while a status enum is not', async () => {
    const root = await fixture({ guide: '# 指南\n\nTODO: 补上异常路径的证据。\n\n任务状态 `TODO` 是枚举，不是占位。\n' })
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('placeholder.todo'), codes(result).join(','))

    const clean = await fixture({ guide: '# 指南\n\n状态 `TODO` / `DONE` 是枚举，不是占位。\n' })
    const green = await run(['--root', clean, '--json'])
    assert.equal(green.code, 0, green.stdout)
  })

  test('a placeholder reports the line it really occupies, after a multi-line code block', async () => {
    const guide = '# 指南\n\n```text\n第一行\n第二行\n第三行\n```\n\nTODO: 补上异常路径的证据。\n'
    const root = await fixture({ guide })
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    const problem = report(result).problems.find(item => item.code === 'placeholder.todo')
    assert.ok(problem !== undefined, codes(result).join(','))
    // The fenced block occupies lines 3-7; the TODO is on line 9 of the FILE.
    // Masking must preserve newlines or every finding after a code block lies.
    assert.equal(problem.line, 9, `expected the real file line, got ${problem.line}`)
  })

  test('docs/23 and docs/24 disagreeing on the handoff budget is a drift', async () => {
    const root = await fixture({ budget23: 4200, budget24: 4300 })
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('budget.inconsistent'), codes(result).join(','))
    const problem = report(result).problems.find(item => item.code === 'budget.inconsistent')
    assert.ok(problem?.message.includes('4200') && problem.message.includes('4300'), problem?.message ?? '')
  })

  test('a missing budget paragraph fails closed instead of inventing a number', async () => {
    const root = await fixture({ budget23: null })
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('budget.missing'), codes(result).join(','))
  })
})

describe('doc-drift-scan · usage and read-only behaviour', () => {
  test('an unknown flag is a usage error (2), not a finding (1)', async () => {
    const result = await run(['--nope'])
    assert.equal(result.code, 2)
  })

  test('the scan writes nothing', async () => {
    const root = await fixture({ readme: '# 产品\n\n- [缺失](docs/absent.md)\n' })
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
    const result = await run(['--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.equal(await tree(), before)
  })
})

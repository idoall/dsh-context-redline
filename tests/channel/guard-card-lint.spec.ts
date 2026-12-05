/**
 * `scripts/guard-card-lint.mjs` — the machine teeth behind the handoff card
 * self-check. Expectations come from the requirement table, never from the
 * script:
 *
 * - a four-column task table with a non-empty, mutually exclusive, non-broad
 *   scope passes; a three-column row, an empty scope, two tasks writing the
 *   same path, and a top-level wildcard each fail with their own code;
 * - a probe never needs a shell, and a `node` / `pnpm` target must really exist;
 * - each of the four card fields stays inside the per-field budget read from
 *   the single source (docs/13), and a forbidden phrase fails the card;
 * - exit codes are the contract: 0 pass, 1 problems, 2 usage error;
 * - the lint is read-only: every fixture byte is identical after a run.
 *
 * The script is spawned as a process, exactly as a model would run it, so a
 * library-only green cannot hide a broken CLI.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import { isBroadScopePath, isSafeScopePath } from '../../src/host/goal-supervisor/scope'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'guard-card-lint.mjs')
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

function run(args: string[], options: { readonly cwd?: string; readonly input?: string } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => { resolvePromise({ code: code ?? -1, stdout, stderr }) })
    if (options.input === undefined) child.stdin.end()
    else child.stdin.end(options.input)
  })
}

interface Report {
  readonly ok: boolean
  readonly budget: number
  readonly problems: readonly { readonly code: string; readonly message: string }[]
  readonly checks: Readonly<Record<string, number>>
}

function report(result: RunResult): Report {
  return JSON.parse(result.stdout) as Report
}

const FIELDS_BLOCK = `\`\`\`text
首条任务：（先读计划；建任务清单并把第一个任务派给子会话）
目标：把导出功能做成可观察的一条切片
验收标准：命令退出码 0，且 evidence/export.md 存在
执行纪律：每里程碑至少一个子会话；按行为格矩阵验收
\`\`\``

const TASKS_BLOCK = `\`\`\`text
T1 | 基线实测 | evidence/baseline.md 存在 | evidence/,docs/baseline.md
T2 | 实现导出 | node scripts/ok.mjs 退出 0 | src/export/
\`\`\``

const PROBES_BLOCK = `\`\`\`text
T1 | node scripts/ok.mjs
T2 | pnpm exec tsc --noEmit
\`\`\``

const MATRIX_BLOCK = `\`\`\`text
类别 | 场景 | 对应探针 / 测试命令 | 必选
正常 | 导出成功生成 CSV | node scripts/ok.mjs | 是
异常 | 空数据导出可读报错 | pnpm exec tsc --noEmit | 是
兼容 | 旧版模板仍能打开 | node scripts/ok.mjs | 是
交互组合 | 导出中再次点击被禁用 | node scripts/ok.mjs | 是
\`\`\``

function card(overrides: { readonly fields?: string; readonly table?: string; readonly probes?: string; readonly matrix?: string | null } = {}): string {
  return [
    '# 上下文交接卡',
    '',
    '## 四个字段',
    '',
    overrides.fields ?? FIELDS_BLOCK,
    '',
    '任务表（`任务ID | 标题 | 验收 | scope`）：',
    '',
    overrides.table ?? TASKS_BLOCK,
    '',
    '探针（`任务ID | 命令`；按空白切分、不经过 shell）：',
    '',
    overrides.probes ?? PROBES_BLOCK,
    '',
    ...(overrides.matrix === null ? [] : ['## 产品场景矩阵（至少四类，缺类不验收）', '', overrides.matrix ?? MATRIX_BLOCK, '']),
    '## 出卡前自检',
    '',
    '- 实证、歧义、切片、scope、探针、验收逐项打勾。',
    '',
  ].join('\n')
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-card-lint-'))
  roots.push(root)
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(root, 'scripts'), { recursive: true })
  await mkdir(join(root, 'node_modules', '.bin'), { recursive: true })
  await mkdir(join(root, 'evidence'), { recursive: true })
  await mkdir(join(root, 'src', 'export'), { recursive: true })
  // The per-field budget's single source: the script reads this document.
  await writeFile(join(root, 'docs', '13-context-migration.md'), '# 迁移\n\n逐段去首尾空白，每段最长 4000 字符；任一为空即拒绝。\n', 'utf8')
  await writeFile(join(root, 'scripts', 'ok.mjs'), 'console.log("ok")\n', 'utf8')
  await writeFile(join(root, 'node_modules', '.bin', 'tsc'), '#!/usr/bin/env node\n', 'utf8')
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }), 'utf8')
  return root
}

async function treeHash(root: string): Promise<string> {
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

function codes(result: RunResult): string[] {
  return report(result).problems.map(problem => problem.code)
}

describe('guard-card-lint · passing cards', () => {
  test('a four-column card with exclusive scope and shell-free probes exits 0', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stderr)
    const output = report(result)
    assert.equal(output.ok, true)
    assert.deepEqual(output.problems, [])
    assert.equal(output.budget, 4000, 'the per-field budget is read from docs/13, not restated here')
    assert.equal(output.checks.tasks, 2)
    assert.equal(output.checks.probes, 2)
    assert.equal(output.checks.fields, 4)
    assert.equal(output.checks.scenarios, 4)
  })

  test('the card may arrive on stdin, and a bare task/probe pair may be linted on its own', async () => {
    const root = await fixture()
    const fromStdin = await run(['--root', root, '--json'], { input: card() })
    assert.equal(fromStdin.code, 0, fromStdin.stderr)

    const tasks = join(root, 'tasks.txt')
    const probes = join(root, 'probes.txt')
    await writeFile(tasks, 'T1 | 基线 | evidence/baseline.md 存在 | evidence/\n', 'utf8')
    await writeFile(probes, 'T1 | node scripts/ok.mjs\n', 'utf8')
    const split = await run(['--tasks', tasks, '--probes', probes, '--root', root, '--json'])
    assert.equal(split.code, 0, split.stderr)
    assert.equal(report(split).checks.fields, 0, 'no four-field block means no field budget check')
    assert.equal(report(split).checks.scenarios, 0, 'a bare table has no scenario matrix to check')
  })
})

describe('guard-card-lint · task-table and scope defects', () => {
  test('a three-column row fails because scope is mandatory', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ table: '```text\nT1 | 基线实测 | evidence/baseline.md 存在\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('task.columns'), codes(result).join(','))
  })

  test('an empty scope fails instead of granting the whole workspace', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ table: '```text\nT1 | 基线实测 | evidence/baseline.md 存在 |\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('task.scope.required'), codes(result).join(','))
  })

  test('two tasks writing the same path fail as an overlap', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({
      table: '```text\nT1 | 基线 | evidence/a.md 存在 | src/export/\nT2 | 实现 | node scripts/ok.mjs | src/export/index.ts\n```',
    }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('task.scope.overlap'), codes(result).join(','))
  })

  test('the lint scope verdict matches the host predicate for every sample', async () => {
    // Two implementations exist because a standalone .mjs cannot import the
    // TypeScript scope module; this guard makes them provably identical on the
    // shapes that matter, so the copy can never drift silently.
    const root = await fixture()
    for (const entry of ['src/a.ts', 'src/', 'src/**', '*.ts', '**', '**/*.yml', '../x', '/abs', '.', 'src/..']) {
      const file = join(root, `scope-${createHash('sha1').update(entry).digest('hex').slice(0, 8)}.md`)
      await writeFile(file, card({
        table: `\`\`\`text\nT1 | 基线 | evidence/a.md | ${entry}\n\`\`\``,
      }), 'utf8')
      const result = await run(['--card', file, '--root', root, '--json'])
      const found = codes(result)
      const safe = isSafeScopePath(entry)
      const broad = isBroadScopePath(entry)
      assert.equal(found.includes('task.scope.unsafe'), !safe, `${entry}: unsafe verdict must match the host`)
      assert.equal(found.includes('task.scope.broad'), safe && broad, `${entry}: broad verdict must match the host`)
    }
  })

  test('a top-level wildcard scope is never a bounded write domain', async () => {
    const root = await fixture()
    for (const scope of ['*', '**', '**/*']) {
      const file = join(root, `card-${scope.replace(/[*/]/g, '_')}.md`)
      await writeFile(file, card({
        table: `\`\`\`text\nT1 | 基线 | evidence/a.md 存在 | ${scope}\n\`\`\``,
      }), 'utf8')
      const result = await run(['--card', file, '--root', root, '--json'])
      assert.equal(result.code, 1, scope)
      assert.ok(codes(result).includes('task.scope.broad'), `${scope}: ${codes(result).join(',')}`)
    }
  })
})

describe('guard-card-lint · probe defects', () => {
  test('a probe that needs a shell is rejected (pipe, redirect, quote, variable)', async () => {
    const root = await fixture()
    for (const command of [
      'node scripts/ok.mjs | tee out.txt',
      'node scripts/ok.mjs > out.txt',
      'pnpm exec "tsc" --noEmit',
      'node scripts/ok.mjs && echo done',
      'node scripts/ok.mjs $HOME',
    ]) {
      const file = join(root, `card-${createHash('sha1').update(command).digest('hex').slice(0, 8)}.md`)
      await writeFile(file, card({ probes: `\`\`\`text\nT1 | ${command}\n\`\`\`` }), 'utf8')
      const result = await run(['--card', file, '--root', root, '--json'])
      assert.equal(result.code, 1, command)
      assert.ok(codes(result).includes('probe.shell'), `${command}: ${codes(result).join(',')}`)
    }
  })

  test('a node probe naming a missing script is a red light, not a runtime surprise', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ probes: '```text\nT1 | node scripts/missing.mjs\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('probe.script.missing'), codes(result).join(','))
  })

  test('a node probe naming a script created by its own task or a predecessor scope passes', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const tasks = [
      '```text',
      'T1 | 建校验脚本 | 脚本生成 | scripts/new-check.mjs, evidence/demo/T1/ | ',
      'T2 | 跑前置脚本 | 通过 | scripts/t2-check/, evidence/demo/T2/ | T1',
      '```',
    ].join('\n')
    const probes = [
      '```text',
      'T1 | node --test scripts/new-check.mjs',
      'T2 | node scripts/new-check.mjs',
      'T2 | node scripts/t2-check/verify.mjs',
      '```',
    ].join('\n')
    await writeFile(file, card({ table: tasks, probes }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })

  test('a node probe naming a script only in a downstream task scope still fails', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const tasks = [
      '```text',
      'T1 | 第一步 | 完成 | evidence/demo/T1/ | ',
      'T2 | 第二步 | 完成 | scripts/t2-only.mjs, evidence/demo/T2/ | T1',
      '```',
    ].join('\n')
    const probes = [
      '```text',
      'T1 | node scripts/t2-only.mjs',
      'T2 | node scripts/t2-only.mjs',
      '```',
    ].join('\n')
    await writeFile(file, card({ table: tasks, probes }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('probe.script.missing'), codes(result).join(','))
  })

  test('pnpm options before exec do not hide a missing target', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ probes: '```text\nT1 | pnpm --dir sub exec not-installed --version\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('probe.tool.missing'), codes(result).join(','))
  })

  test('a pnpm target that is not installed is reported as missing', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ probes: '```text\nT1 | pnpm exec not-installed --version\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('probe.tool.missing'), codes(result).join(','))
  })
})

describe('guard-card-lint · product-scenario matrix', () => {
  test('all four scenario classes are present', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(report(result).checks.scenarios, 4)
  })

  test('a missing compatibility class is a red light that names it', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const partial = '```text\n类别 | 场景 | 对应探针 / 测试命令 | 必选\n正常 | 导出成功 | node scripts/ok.mjs | 是\n异常 | 空数据报错 | node scripts/ok.mjs | 是\n交互组合 | 双击禁用 | node scripts/ok.mjs | 是\n```'
    await writeFile(file, card({ matrix: partial }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    const problem = report(result).problems.find(item => item.code === 'card.scenarios')
    assert.ok(problem !== undefined, codes(result).join(','))
    assert.ok(problem.message.includes('兼容'), problem.message)
  })

  test('a matrix target that is not an executable command is a red light', async () => {
    const root = await fixture()
    for (const [target, code] of [['随便写', 'card.matrix.target'], ['node scripts/ok.mjs | tee x', 'card.matrix.shell']] as const) {
      const file = join(root, 'card.md')
      const matrix = `\`\`\`text
类别 | 场景 | 对应探针 / 测试命令 | 必选
正常 | 导出成功 | ${target} | 是
异常 | 空数据报错 | node scripts/ok.mjs | 是
兼容 | 旧模板 | node scripts/ok.mjs | 是
交互组合 | 双击禁用 | node scripts/ok.mjs | 是
\`\`\``
      await writeFile(file, card({ matrix }), 'utf8')
      const result = await run(['--card', file, '--root', root, '--json'])
      assert.equal(result.code, 1, target)
      assert.ok(codes(result).includes(code), `${target}: ${codes(result).join(',')}`)
    }
  })

  test('a card that omits the whole matrix fails closed', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ matrix: null }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('card.scenarios'), codes(result).join(','))
  })
})

describe('guard-card-lint · a card must actually carry the sections it claims', () => {
  test('an empty card that only has a matrix fails closed on the missing sections', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const shell = '# 交接卡\n\n## 产品场景矩阵\n\n' + MATRIX_BLOCK + '\n'
    await writeFile(file, shell, 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    for (const code of ['card.tasks.missing', 'card.fields.missing', 'card.probes.missing']) {
      assert.ok(codes(result).includes(code), `${code}: ${codes(result).join(',')}`)
    }
  })

  test('a four-field block with a missing label names the missing field', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({
      fields: '```text\n首条任务：先读计划\n目标：导出\n验收标准：退出码 0\n```',
    }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    const problem = report(result).problems.find(item => item.code === 'card.fields.missing')
    assert.ok(problem !== undefined, codes(result).join(','))
    assert.ok(problem.message.includes('执行纪律'), problem.message)
  })

  test('a duplicated task id is refused instead of silently collapsing two rows', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({
      table: '```text\nT1 | 甲 | evidence/a.md | src/a/\nT1 | 乙 | evidence/b.md | src/b/\n```',
    }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('task.id.duplicate'), codes(result).join(','))
  })

  test('a probe for a task that is not in the table is a dangling probe', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({ probes: '```text\nT99 | node scripts/ok.mjs\n```' }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('probe.task.unknown'), codes(result).join(','))
  })

  test('an empty bare task/probe file is not a pass', async () => {
    const root = await fixture()
    const tasks = join(root, 'tasks.txt')
    const probes = join(root, 'probes.txt')
    await writeFile(tasks, '\n', 'utf8')
    await writeFile(probes, '\n', 'utf8')
    const result = await run(['--tasks', tasks, '--probes', probes, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('task.table.empty'), codes(result).join(','))
    assert.ok(codes(result).includes('probe.list.empty'), codes(result).join(','))
  })
})

describe('guard-card-lint · field budget and forbidden phrases', () => {
  test('a field longer than the docs/13 budget fails with the field named', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const long = '很长的执行纪律'.repeat(10)
    await writeFile(file, card({ fields: `\`\`\`text\n首条任务：先读计划\n目标：导出\n验收标准：退出码 0\n执行纪律：${long}\n\`\`\`` }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--budget', '20', '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('card.field-budget'), codes(result).join(','))
    assert.ok(report(result).problems.some(problem => problem.message.includes('执行纪律')), 'the failing field is named')
  })

  test('a forbidden phrase makes the card unusable', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card({
      fields: '```text\n首条任务：先读计划\n目标：完成后自动合并到 dev\n验收标准：退出码 0\n执行纪律：每里程碑一个子会话\n```',
    }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('card.forbidden'), codes(result).join(','))
  })

  test('an unreadable budget source fails closed instead of assuming a number', async () => {
    const root = await fixture()
    await rm(join(root, 'docs', '13-context-migration.md'))
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    assert.ok(codes(result).includes('budget.unknown'), codes(result).join(','))
  })
})

describe('guard-card-lint · usage errors and read-only behaviour', () => {
  test('unknown flags, missing values and unreadable inputs exit 2', async () => {
    const root = await fixture()
    for (const args of [
      ['--nope', '--json'],
      ['--tasks'],
      ['--card', join(root, 'absent.md'), '--root', root],
      ['--budget', 'abc', '--root', root],
      ['--budget', '-1', '--root', root],
    ]) {
      const result = await run(args, { input: card() })
      assert.equal(result.code, 2, args.join(' '))
    }
  })

  test('the lint writes nothing', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const before = await treeHash(root)
    const pass = await run(['--card', file, '--root', root, '--json'])
    assert.equal(pass.code, 0, pass.stderr)
    const fail = await run(['--card', file, '--root', root, '--json', '--budget', '5'])
    assert.equal(fail.code, 1)
    assert.equal(await treeHash(root), before, 'the lint is read-only on both the green and the red path')
  })
})

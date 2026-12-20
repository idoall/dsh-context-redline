/**
 * `guard-card-lint`（自检 CLI，随插件构建到 `lib/cli/guard-card-lint.js`）——
 * 交接卡自检的机器牙齿。期望值来自需求判定表，绝不来自脚本自己：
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
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { isBroadScopePath, isSafeScopePath } from '../../src/host/goal-supervisor/scope'
import { guardCardLintPath } from '../../src/host/handoff-skill'
import { guardPreflightWithExam } from '../../src/host/preflight-exam'
import { preflightPlanAuditOf } from '../../src/host/redline-preflight-ops'
import { CARD_FIELD_BUDGET } from '../../src/shared/redline-card-budget'
import {
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  supervisedHandoffDetailsSchema,
} from '../../src/shared/redline-action-card'
import type { RedlineCall } from '../../src/shared/redline-route'
import { caseInsensitiveFactsAt } from '../helpers/case-sensitivity-facts'
import { actionCardFencesOf } from '../../src/shared/redline-action-card-fence'

/**
 * 宿主 `@deepseek-ai/dsh-action-cards@0.3.0-rc.3` 的 `actionCardFences` 对固定 corpus 的
 * 期望输出（本地 fixture，不再依赖机器上恰好装着全局 DSH 才能守住镜像）。
 *
 * 来源：`@deepseek-ai/dsh-action-cards@0.3.0-rc.3` 的 `lib/types/fence.js`（`actionCardFences`）。
 * 核对方式：在装有该版本包的机器上对每条 `text` 调用真实函数记录 `expected`；有真实包时
 * 测试会再动态对照一次，包缺失时可见跳过真实包对照，但下面的镜像 ↔ fixture 守卫始终运行。
 */
const HOST_ACTION_CARD_FENCE_FIXTURE = {
  "source": {
    "package": "@deepseek-ai/dsh-action-cards",
    "version": "0.3.0-rc.3",
    "module": "lib/types/fence.js",
    "function": "actionCardFences",
    "capturedAt": "2026-12-17",
    "method": "在安装 DSH 0.3.0-rc.3 的机器上，对每条 text 调用宿主 @deepseek-ai/dsh-action-cards lib/types/fence.js 的 actionCardFences(text) 记录 expected；核对方式：node --input-type=module 导入该文件逐条重算并与本 fixture 的 expected 比对。无全局 DSH 的裸 CI 只比对本地镜像与 fixture，有真实包时再额外与真实函数对照。"
  },
  "cases": [
    {
      "kind": "accepted",
      "name": "列表项围栏（- 标记，正文与闭合行按列表内容列缩进）",
      "text": "- ```action-card\n  {\"action\":\"card\",\"n\":1}\n  ```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "accepted",
      "name": "编号列表项围栏（1. 标记）",
      "text": "1. ```action-card\n   {\"action\":\"card\",\"n\":1}\n   ```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "accepted",
      "name": "波浪线围栏",
      "text": "~~~action-card\n{\"action\":\"card\",\"n\":1}\n~~~\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "accepted",
      "name": "未闭合围栏读到 EOF",
      "text": "```action-card\n{\"action\":\"card\",\"n\":1}",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "accepted",
      "name": "1–3 空格缩进围栏",
      "text": "   ```action-card\n   {\"action\":\"card\",\"n\":1}\n   ```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "accepted",
      "name": "info 首词大小写与尾随文本（Action-Card）",
      "text": "```Action-Card extra\n{\"action\":\"card\",\"n\":1}\n```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "ignored",
      "name": "4 空格缩进",
      "text": "    ```action-card\n    {\"action\":\"card\",\"n\":1}\n    ```\n",
      "expected": []
    },
    {
      "kind": "ignored",
      "name": "制表符缩进",
      "text": "\t```action-card\n\t{\"action\":\"card\",\"n\":1}\n\t```\n",
      "expected": []
    },
    {
      "kind": "ignored",
      "name": "引用块内围栏",
      "text": "> ```action-card\n> {\"action\":\"card\",\"n\":1}\n> ```\n",
      "expected": []
    },
    {
      "kind": "ignored",
      "name": "嵌在 markdown 代码块里",
      "text": "```markdown\n```action-card\n{\"action\":\"card\",\"n\":1}\n```\n```\n",
      "expected": []
    },
    {
      "kind": "ignored",
      "name": "嵌在 4 反引号外层代码块里",
      "text": "````markdown\n```action-card\n{\"action\":\"card\",\"n\":1}\n```\n````\n",
      "expected": []
    },
    {
      "kind": "edge",
      "name": "同文先反引号后波浪线两种围栏",
      "text": "```action-card\n{\"action\":\"card\",\"n\":1}\n```\n\n~~~action-card\n{\"a\":1}\n~~~\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}",
        "{\"a\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "两个 action-card 围栏按文本顺序返回",
      "text": "```action-card\n{\"action\":\"card\",\"n\":1}\n```\n\n```action-card\n{\"action\":\"card\",\"n\":1}\n```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}",
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "列表项后空行再接缩进围栏",
      "text": "- item\n\n  ```action-card\n  {\"action\":\"card\",\"n\":1}\n  ```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "内容行缩进按开围栏宽度剥离",
      "text": "```action-card\n  {\"action\":\"card\",\"n\":1}\n  ```\n",
      "expected": [
        "  {\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "闭合行尾随空格",
      "text": "```action-card\n{\"action\":\"card\",\"n\":1}\n```   \n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "闭合行尾随制表符与 CRLF",
      "text": "```action-card\r\n{\"action\":\"card\",\"n\":1}\r\n```\t\r\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    },
    {
      "kind": "edge",
      "name": "普通围栏照常跟踪",
      "text": "```not-card\n```action-card\n{\"action\":\"card\",\"n\":1}\n```\n```\n",
      "expected": []
    },
    {
      "kind": "edge",
      "name": "反引号围栏 info 含反引号不打开",
      "text": "```action-card`x\n{\"action\":\"card\",\"n\":1}\n```\n",
      "expected": []
    },
    {
      "kind": "edge",
      "name": "闭合线短于开围栏不闭合",
      "text": "```action-card\n{\"action\":\"card\",\"n\":1}\n``\nmore\n```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}\n``\nmore"
      ]
    },
    {
      "kind": "edge",
      "name": "加号列表项围栏",
      "text": "+ ```action-card\n  {\"action\":\"card\",\"n\":1}\n  ```\n",
      "expected": [
        "{\"action\":\"card\",\"n\":1}"
      ]
    }
  ]
} as const

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/**
 * 自检 CLI 现在是**插件构建产物**（`lib/cli/guard-card-lint.js`），路径由运行时
 * 解析（与交接技能注入的那条完全一致）。没有产物时构建一次：这条 spec 断言的是
 * “模型真会这样调用它”，所以必须是一个真实进程，而不是库内函数。
 */
const SCRIPT = guardCardLintPath()
const roots: string[] = []

beforeAll(() => {
  if (!existsSync(SCRIPT)) execFileSync('pnpm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'ignore' })
})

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

interface ExamItemWire {
  readonly id: string
  readonly level: string
  readonly title: string
  readonly detail: string
  readonly fix?: string
}

interface Report {
  readonly ok: boolean
  readonly budget: number
  readonly problems: readonly { readonly code: string; readonly message: string }[]
  readonly checks: Readonly<Record<string, number>>
  /** 通过但需要说明的一句（发车后引入 / 由任务新建 / 依赖装好后解析）。 */
  readonly notes?: readonly string[]
  /** 黄灯逐条提醒（退出码仍是 0：与发车门只拦红一致）。 */
  readonly warnings?: readonly string[]
  /** 体检 8 项的完整报告（`--json-card` additive）。 */
  readonly exam?: { readonly ok: boolean; readonly items: readonly ExamItemWire[] }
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
  // 本仓库自己的文档：字段预算的**参考值**（运行时不再读它，见
  // `shared/redline-card-budget`）。留在这里是为了让「目标仓库有这份文档」与
  // 「目标仓库没有这份文档」两种现场都能被同一条用例覆盖。
  await writeFile(join(root, 'docs', '13-context-migration.md'), '# 迁移\n\n逐段去首尾空白，每段最长 4000 字符；任一为空即拒绝。\n', 'utf8')
  await writeFile(join(root, 'scripts', 'ok.mjs'), 'console.log("ok")\n', 'utf8')
  await writeFile(join(root, 'node_modules', '.bin', 'tsc'), '#!/usr/bin/env node\n', 'utf8')
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }), 'utf8')
  // 一个真实的子包清单（不是软链）：`pnpm --filter @fx/web` 要读的就是它。
  await mkdir(join(root, 'node_modules', '@fx', 'web'), { recursive: true })
  await writeFile(
    join(root, 'node_modules', '@fx', 'web', 'package.json'),
    JSON.stringify({ name: '@fx/web', scripts: { build: 'tsc -p .' } }, null, 2),
    'utf8',
  )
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
    assert.equal(output.budget, CARD_FIELD_BUDGET, '字段预算来自编译期常量，不是宿主文档')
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

  /**
   * `pnpm exec <tool>` 解析的是**依赖装好之后**才会出现的 `node_modules/.bin/*`，
   * 插件自己的 `worktree-warmup` 会在新工作树里装依赖。所以“此刻还没有”不是计划
   * 错误——判红会把每一张 `pnpm exec tsc --noEmit` 的正确卡都拦在门口。这里改成
   * 断言两件真正重要的事：`--dir` 的值不会被当成工具/脚本名（不再误报），并且
   * 通过时会用一条 note 说清楚“依赖装好后解析”。
   */
  test('pnpm options before exec never turn their value into a target', async () => {
    for (const command of ['pnpm --dir sub exec not-installed --version', 'pnpm exec not-installed --version']) {
      const root = await fixture()
      const file = join(root, 'card.md')
      await writeFile(file, card({ probes: `\`\`\`text\nT1 | ${command}\n\`\`\`` }), 'utf8')
      const result = await run(['--card', file, '--root', root, '--json'])
      assert.equal(result.code, 0, `${command}: ${result.stdout}`)
      const parsed = report(result)
      assert.ok(!codes(result).includes('probe.script.missing'), `${command}: sub 不能变成脚本名`)
      assert.ok(
        (parsed.notes ?? []).some(note => note.includes('not-installed')),
        `${command}: ${JSON.stringify(parsed.notes)}`,
      )
    }
  })
})

describe('guard-card-lint · 子包与可执行文件（B5）', () => {
  test('a scoped package name is a workspace package, not a path', async () => {
    // `@fx/web` 是**包名**：它含 `/`，但绝不能被当成相对路径（`<root>/@fx/web`
    // 不存在），否则子包脚本校验被静默跳过 —— 正确的卡与错误的卡都拿不到结论。
    const root = await fixture()
    const tasks = join(root, 'tasks.txt')
    await writeFile(tasks, 'T1 | 基线 | evidence/baseline.md 存在 | evidence/\n', 'utf8')

    const ok = join(root, 'probes-ok.txt')
    await writeFile(ok, 'T1 | pnpm --filter @fx/web run build\n', 'utf8')
    const green = await run(['--tasks', tasks, '--probes', ok, '--root', root, '--json'])
    assert.equal(green.code, 0, green.stdout)
    assert.ok(!codes(green).includes('probe.script.missing'), codes(green).join(','))

    // 反例：子包里没有这个脚本 → 红，并且**点名子包**（证明真的读了子包清单）。
    const bad = join(root, 'probes-bad.txt')
    await writeFile(bad, 'T1 | pnpm --filter @fx/web run nonexistent-script\n', 'utf8')
    const red = await run(['--tasks', tasks, '--probes', bad, '--root', root, '--json'])
    assert.equal(red.code, 1, red.stdout)
    const problem = report(red).problems.find(item => item.code === 'probe.script.missing')
    assert.ok(problem !== undefined, codes(red).join(','))
    assert.ok(problem.message.includes('@fx/web'), problem.message)
  })

  test('pnpx runs an installed executable, never a package.json script', async () => {
    // `pnpx <tool>` 只运行可执行文件（依赖装好后才存在），永远不是 scripts 的键。
    // 把它当脚本名去根清单里找，会把正确的卡判红 `probe.script.missing`。
    const root = await fixture()
    const tasks = join(root, 'tasks.txt')
    const probes = join(root, 'probes.txt')
    await writeFile(tasks, 'T1 | 基线 | evidence/baseline.md 存在 | evidence/\n', 'utf8')
    await writeFile(probes, 'T1 | pnpx tsc --noEmit\n', 'utf8')
    const result = await run(['--tasks', tasks, '--probes', probes, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.ok(!codes(result).includes('probe.script.missing'), codes(result).join(','))
    const notes = report(result).notes ?? []
    assert.ok(notes.some(note => note.includes('tsc') && note.includes('依赖装好后')), JSON.stringify(notes))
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

  test('a bare probe list without a task table still resolves its targets', async () => {
    // 只给 `--probes` 时，探针的存在性判定过去被整段跳过（`planTasks.length > 0`
    // 挡住了它）：一条指向不存在脚本的探针会被静默放行，发车后才在任务执行时炸。
    const root = await fixture()
    const missing = join(root, 'probes-missing.txt')
    await writeFile(missing, 'T1 | node scripts/nowhere.mjs\n', 'utf8')
    const red = await run(['--probes', missing, '--root', root, '--json'])
    assert.equal(red.code, 1, red.stdout)
    assert.ok(codes(red).includes('probe.script.missing'), codes(red).join(','))

    const present = join(root, 'probes-present.txt')
    await writeFile(present, 'T1 | node scripts/ok.mjs\n', 'utf8')
    const green = await run(['--probes', present, '--root', root, '--json'])
    assert.equal(green.code, 0, green.stdout)
    assert.deepEqual(codes(green), [])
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

  test('without --budget the runtime constant is the budget, and it still catches an over-long field', async () => {
    // 反例（可变红）：预算退回 0 或没有默认值时，超长字段会被静默放行。
    const root = await fixture()
    const file = join(root, 'card.md')
    const long = 'x'.repeat(CARD_FIELD_BUDGET + 1)
    await writeFile(file, card({ fields: `\`\`\`text\n首条任务：先读计划\n目标：导出\n验收标准：退出码 0\n执行纪律：${long}\n\`\`\`` }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1)
    const problem = report(result).problems.find(item => item.code === 'card.field-budget')
    assert.ok(problem !== undefined, codes(result).join(','))
    assert.ok(problem.message.includes(String(CARD_FIELD_BUDGET)), problem.message)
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

  test('an external repository without docs/13 still passes: the budget is not read from the card owner', async () => {
    // 产品级阻塞复现：交接技能注入的命令只有 `--card … --root <目标仓库>`，而别人的
    // 仓库里**没有** `docs/13-context-migration.md`。旧实现读不到文档就报
    // `budget.unknown` 退出 1，于是插件装到别家仓库后自检永远过不去。
    const root = await fixture()
    await rm(join(root, 'docs', '13-context-migration.md'))
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.equal(report(result).budget, CARD_FIELD_BUDGET)
    assert.deepEqual(codes(result), [])
  })

  test('the documented number and the runtime constant cannot drift apart', async () => {
    // 单一真相源：文档是**参考值**，常量是运行值。两边数字一旦不一致，这条用例红。
    const text = await readFile(join(REPO_ROOT, 'docs', '13-context-migration.md'), 'utf8')
    const match = /每段最长\s*(\d+)\s*字符/.exec(text)
    assert.ok(match !== null, 'docs/13 必须写明「每段最长 N 字符」')
    assert.equal(Number(match[1]), CARD_FIELD_BUDGET, '文档数字与运行时常量必须一致')
  })
})

describe('guard-card-lint · 末尾 action-card JSON 的定位', () => {
  /** 一张「引入既有产物」的卡：真正的 JSON 在末尾，正文先提到 action-card 这个词。 */
  function cardWithJson(root: string, options: { readonly includeJson: boolean }): string {
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮成果',
      acceptance: 'node 探针退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['node 探针退出 0'],
        scope: ['evidence/'],
        carryIn: [{ from: join(root, 'scripts', 'ok.mjs'), path: 'scripts/from-other.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/from-other.mjs' }],
    }
    const body = card({ probes: '```text\nT1 | node scripts/from-other.mjs\n```' })
    // 模型会照抄技能里那句话：正文因此先出现 `action-card` 这个词（没有反引号围栏）。
    const prose = '\n> 按技能要求，在卡片末尾附 action-card JSON 块，供插件读取计划。\n\n'
    if (!options.includeJson) return body + prose
    return body + prose + '```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管脚本', brief: '跑通接入', details })
      + '\n```\n'
  }

  test('正文先提到 action-card 也不会截错 JSON：引入声明仍然被读到', async () => {
    // 真实事故：`indexOf('action-card')` 命中正文那一句 → 从正文处截取 → JSON.parse
    // 失败 → 返回 null → CLI 回退到 Markdown 表 → 丢掉全部 carryIn，把合法卡判红。
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithJson(root, { includeJson: true }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    const notes = report(result).notes ?? []
    assert.ok(
      notes.some(note => note.includes('发车后由 T1 引入') && note.includes('from-other.mjs')),
      JSON.stringify(notes),
    )
  })

  test('正文提到 action-card 但根本没有 JSON 块时，不会凭空造出引入声明', async () => {
    // 反例：只有正文那一句、没有真正的 JSON 块 —— 判定必须退回任务表并判红，
    // 不能把「提到过 action-card」当成「声明过 carryIn」。
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithJson(root, { includeJson: false }), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    assert.ok(codes(result).includes('probe.script.missing'), codes(result).join(','))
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

/**
 * F21：`action-card` JSON 计划里的畸形任务行不能被**静默丢掉**。
 *
 * 为什么这条重要：JSON 计划是发车时要冻结的那一份，也是 `carryIn` 唯一的结构化
 * 位置。过去的解析对畸形行 `continue`，于是一张卡里「Markdown 表有两个任务、
 * JSON 计划只剩一个」——后续判定拿着这份残缺计划做结论，可能把真问题判绿。
 * 现在畸形行产出一条 `card.plan.invalid` 并点名是第几个任务：宁可不发车，也不
 * 许用一份比卡更少的计划做判定。
 */
describe('guard-card-lint · 畸形 action-card 计划不得被静默丢弃', () => {
  /** 一张 Markdown 部分完全合法的卡，末尾附上要检查的 JSON 计划。 */
  function cardWithPlan(tasks: unknown[]): string {
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把计划冻结成台账',
      acceptance: '台账里的任务数量与卡一致',
      discipline: '证据真实；不扩范围',
      tasks,
      probes: [{ taskId: 'T1', command: 'node scripts/ok.mjs' }],
    }
    return card() + '\n```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '计划', brief: '冻结', details })
      + '\n```\n'
  }

  const VALID = {
    id: 'T1',
    title: '基线实测',
    acceptance: ['evidence/baseline.md 存在'],
    scope: ['evidence/'],
  }

  test('某个任务没有 id → 退出 1、问题码 card.plan.invalid、并点名第几个任务', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithPlan([
      VALID,
      { title: '没有 id 的任务行', acceptance: ['evidence/T2.md 存在'], scope: ['evidence/T2/'] },
    ]), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const found = report(result).problems.filter(problem => problem.code === 'card.plan.invalid')
    assert.equal(found.length, 1, JSON.stringify(report(result).problems))
    assert.ok(found[0]?.message.includes('第 2 个任务'), found[0]?.message)
  })

  test('scope 不是字符串数组 → 退出 1、card.plan.invalid', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithPlan([
      VALID,
      { id: 'T2', title: 'scope 类型错', acceptance: ['evidence/T2.md 存在'], scope: 'evidence/T2/' },
    ]), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const found = report(result).problems.filter(problem => problem.code === 'card.plan.invalid')
    assert.equal(found.length, 1, JSON.stringify(report(result).problems))
    assert.ok(found[0]?.message.includes('第 2 个任务'), found[0]?.message)
  })

  test('carryIn 条目形状不对 → 退出 1、card.plan.invalid', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithPlan([
      { ...VALID, carryIn: [{ from: 42, path: 'scripts/from-other.mjs' }] },
    ]), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const found = report(result).problems.filter(problem => problem.code === 'card.plan.invalid')
    assert.ok(found.length >= 1, JSON.stringify(report(result).problems))
    assert.ok(found[0]?.message.includes('第 1 个任务'), found[0]?.message)
  })

  test('正常卡行为不变：形状完整的 JSON 计划仍然通过', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, cardWithPlan([
      { ...VALID, scope: ['evidence/', 'docs/baseline.md'] },
      { id: 'T2', title: '实现导出', acceptance: ['evidence/export.md 存在'], scope: ['src/export/'] },
    ]), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(report(result).problems, [])
  })
})

/**
 * F22（第四轮复审）：落点冲突必须**出卡前**就判红。
 *
 * 卡里显式写了 `dependsOn` 时，写域重叠被「有前后依赖的父子目录不算冲突」豁免；
 * 于是「两个任务把不同来源引到同一个落点」过去在自检 CLI 里是**绿的**，要到发车
 * 才被拒。这条规则现在接进了卡内预检：CLI 必须退出 1，问题码是冲突，并点名那两个
 * 任务与那一条落点 —— 与发车时拒绝的是同一件事（R4/R5）。
 */
describe('guard-card-lint · 落点冲突（F22）', () => {
  /** 一张 T2 依赖 T1 的卡：把不同来源引到同一个（或不同的）落点。 */
  async function cardWithCarryIn(root: string, options: { readonly sameDestination: boolean }): Promise<string> {
    await mkdir(join(root, 'prev'), { recursive: true })
    await writeFile(join(root, 'prev', 'a.mjs'), "console.log('a')\n", 'utf8')
    await writeFile(join(root, 'prev', 'b.mjs'), "console.log('b')\n", 'utf8')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮的两个脚本',
      acceptance: 'node scripts/ok.mjs 退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [
        {
          id: 'T1',
          title: '接管 A',
          acceptance: ['evidence/T1/done.txt 存在'],
          scope: ['evidence/T1/'],
          carryIn: [{ from: join(root, 'prev', 'a.mjs'), path: 'scripts/shared.mjs' }],
        },
        {
          id: 'T2',
          title: '接管 B',
          acceptance: ['evidence/T2/done.txt 存在'],
          scope: ['evidence/T2/'],
          // 有依赖 ⇒ 写域重叠被豁免：这一条用例因此只考验「落点冲突」本身。
          dependsOn: ['T1'],
          carryIn: [{
            from: join(root, 'prev', 'b.mjs'),
            path: options.sameDestination ? 'scripts/shared.mjs' : 'scripts/other.mjs',
          }],
        },
      ],
      probes: [
        { taskId: 'T1', command: 'node scripts/ok.mjs' },
        { taskId: 'T2', command: 'pnpm exec tsc --noEmit' },
      ],
    }
    const file = join(root, 'card.md')
    await writeFile(file, card() + '\n```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管', brief: '两个脚本', details })
      + '\n```\n', 'utf8')
    return file
  }

  test('同落点异源（T2 依赖 T1）→ 退出 1、问题码 carryIn.path.conflict、点名两个任务与落点', async () => {
    const root = await fixture()
    const file = await cardWithCarryIn(root, { sameDestination: true })
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const found = report(result).problems.filter(problem => problem.code === 'carryIn.path.conflict')
    assert.equal(found.length, 1, JSON.stringify(report(result).problems))
    const message = found[0]?.message ?? ''
    for (const token of ['T1', 'T2', 'scripts/shared.mjs']) assert.ok(message.includes(token), message)
    // 与预检 `tasks.plan`、`guard.prepare` 抛错用的是同一句（同一份纯函数）。
    assert.ok(message.includes('被两条引入声明指向同一个位置'), message)
  })

  test('反例：不同落点 → 退出 0（不能靠恒红「通过」）', async () => {
    const root = await fixture()
    const file = await cardWithCarryIn(root, { sameDestination: false })
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(codes(result), [])
  })
})

/**
 * F22 × F20：仅大小写不同的两个落点，CLI 必须跟随**本机**的大小写语义。
 *
 * 为什么单列一条：上面那条用例只覆盖「落点字面相同」，它不会因为 CLI 少传
 * `caseInsensitive` 而变红 —— 那么「CLI 真的把唯一那个辅助函数接上了」就没人守。
 * 期望值取自**磁盘取证 helper**（`tests/helpers/case-sensitivity-facts.ts`：直接问
 * 磁盘「翻转拼写是否解析到同一个 `dev + ino`」），与自检 CLI 实际调用的
 * `host/card-lint` 的 `caseInsensitiveFileSystemAt()` 是两条独立路线。规则本身
 * （折叠大小写后同落点即冲突）由 `action-card-carry-in.spec.ts` 的纯函数用例用显式
 * true/false 判死，这里只断言「入口遵守磁盘上的那份事实」。
 */
describe('guard-card-lint · 仅大小写不同的落点跟随本机语义（F22 × F20）', () => {
  test('macOS/Windows 拒绝，大小写敏感平台放行', async () => {
    const root = await fixture()
    await mkdir(join(root, 'prev'), { recursive: true })
    await writeFile(join(root, 'prev', 'a.mjs'), "console.log('a')\n", 'utf8')
    await writeFile(join(root, 'prev', 'b.mjs'), "console.log('b')\n", 'utf8')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管两个脚本',
      acceptance: 'node scripts/ok.mjs 退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [
        {
          id: 'T1',
          title: '接管 A',
          acceptance: ['evidence/T1/done.txt 存在'],
          scope: ['evidence/T1/'],
          carryIn: [{ from: join(root, 'prev', 'a.mjs'), path: 'scripts/A.mjs' }],
        },
        {
          id: 'T2',
          title: '接管 B',
          acceptance: ['evidence/T2/done.txt 存在'],
          scope: ['evidence/T2/'],
          dependsOn: ['T1'],
          carryIn: [{ from: join(root, 'prev', 'b.mjs'), path: 'scripts/a.mjs' }],
        },
      ],
      probes: [
        { taskId: 'T1', command: 'node scripts/ok.mjs' },
        { taskId: 'T2', command: 'pnpm exec tsc --noEmit' },
      ],
    }
    const file = join(root, 'card.md')
    await writeFile(file, card() + '\n```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管', brief: '大小写', details })
      + '\n```\n', 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    // 期望值来自磁盘事实（独立的 lstat 取证），不是来自被测的探测函数。
    const caseInsensitive = await caseInsensitiveFactsAt(root)
    assert.equal(result.code, caseInsensitive ? 1 : 0, result.stdout)
    const conflict = report(result).problems.filter(problem => problem.code === 'carryIn.path.conflict')
    assert.equal(conflict.length, caseInsensitive ? 1 : 0, JSON.stringify(report(result).problems))
  })
})

/**
 * F24（第五轮复审）：自检 CLI 对 `carryIn.from` / `carryIn.path` 的判等必须与其余
 * 入口同口径（`supervisedHandoffCarryInSchema`、`preflightRequestOf`、`carryInOf`
 * 都会 `.trim()`）。
 *
 * 为什么这条要单独守：CLI 过去只校验 `from.trim() !== ''`，却把**原始串**放进结果，
 * 于是手写 `" /abs/x "` 这种 JSON 时，同一条声明会被当成两条不同来源 —— 三处对同一
 * 张卡给出不同结论（R4）。期望值来自「同一份来源的两种写法是同一条声明」这条事实，
 * 不来自实现。
 */
describe('guard-card-lint · 引入声明首尾空白与其余入口同口径（F24）', () => {
  interface CarryCardOptions {
    /** 第一条声明的来源与落点是否带首尾空白。 */
    readonly padded: boolean
    /** 第二条声明（另一个任务）是否复用同一个来源 ↔ 同一个落点。 */
    readonly sameDeclaration: boolean
  }

  async function carryCard(root: string, options: CarryCardOptions): Promise<string> {
    await mkdir(join(root, 'prev'), { recursive: true })
    const source = join(root, 'prev', 'a.mjs')
    await writeFile(source, "console.log('a')\n", 'utf8')
    const paddedFrom = ` ${source} `
    const destination = options.padded ? ' scripts/shared.mjs ' : 'scripts/shared.mjs'
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮的脚本',
      acceptance: 'node scripts/shared.mjs 退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [
        {
          id: 'T1',
          title: '接管脚本',
          acceptance: ['evidence/T1/done.txt 存在'],
          scope: ['evidence/T1/'],
          carryIn: [{ from: options.padded ? paddedFrom : source, path: destination }],
        },
        {
          id: 'T2',
          title: '补一件事',
          acceptance: ['evidence/T2/done.txt 存在'],
          scope: ['evidence/T2/'],
          dependsOn: ['T1'],
          ...(options.sameDeclaration ? { carryIn: [{ from: source, path: 'scripts/shared.mjs' }] } : {}),
        },
      ],
      probes: [{ taskId: 'T1', command: 'node scripts/shared.mjs' }],
    }
    const file = join(root, 'card.md')
    await writeFile(file, card() + '\n```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管', brief: '一个脚本', details })
      + '\n```\n', 'utf8')
    return file
  }

  test('from 带首尾空白（真实绝对路径）→ 退出 0，无 carryIn.from.missing', async () => {
    const root = await fixture()
    const file = await carryCard(root, { padded: true, sameDeclaration: false })
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    // 存在性检查用的是 trim 之后的路径：带空白的来源不该被判「不存在或不可读」。
    assert.equal(codes(result).includes('carryIn.from.missing'), false, codes(result).join(','))
  })

  test('同一份来源只差首尾空白、落点相同 → 视为同一条声明，无 carryIn.path.conflict', async () => {
    const root = await fixture()
    const file = await carryCard(root, { padded: true, sameDeclaration: true })
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.equal(codes(result).includes('carryIn.path.conflict'), false, codes(result).join(','))
  })

  test('反例：from 全是空白 → 不静默通过（card.plan.invalid）', async () => {
    const root = await fixture()
    await mkdir(join(root, 'prev'), { recursive: true })
    const file = join(root, 'card.md')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮的脚本',
      acceptance: 'node scripts/ok.mjs 退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['evidence/T1/done.txt 存在'],
        scope: ['evidence/T1/'],
        carryIn: [{ from: '   ', path: 'scripts/a.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/ok.mjs' }],
    }
    await writeFile(file, card() + '\n```action-card\n'
      + JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管', brief: '空来源', details })
      + '\n```\n', 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    assert.ok(codes(result).includes('card.plan.invalid'), codes(result).join(','))
  })
})

/**
 * `--json-card`：只验一张已经写好的 action-card JSON（`docs/26` §十八）。
 *
 * 为什么单独一条：宿主对解析失败的块是**静默丢弃**的，模型拿不到任何纠错信号。
 * 2026-12-09 有一张卡少一个 `}`，被同一个会话连着写错两次。这条模式把「先验再贴」
 * 变成一条可执行的命令：语法（带行列）与完整 schema（含计划级判定）一起验。
 */
describe('guard-card-lint --json-card（先验再贴）', () => {
  /**
   * 一张**能过体检**的卡：验收带机器锚点、探针此刻就能解析、卡上有成本量级。
   *
   * 这三样不是测试旁路：`--json-card` 在 schema 之后会跑发车前体检 8 项（与
   * `guard.preflight` 同源），缺任何一样都会退出 1。语法/schema 那几条用例共用
   * 这份卡，所以它必须是一张真能贴出去的卡。
   */
  const validCard = (): string => JSON.stringify({
    action: 'dsh-context-redline:supervised-handoff',
    title: '导出切片',
    brief: '一条可观察的端到端切片',
    details: {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把导出功能做成可验证的一条切片：`node --version` 退出码 0',
      acceptance: '`node --version` 退出码 0',
      discipline: '证据真实；不扩范围',
      costEstimate: '约 2 万 tokens / 半天',
      tasks: [{
        id: 'T1',
        title: '导出切片',
        acceptance: ['evidence/export.csv 存在'],
        scope: ['src/export', 'evidence/'],
      }],
      probes: [{ taskId: 'T1', command: 'node --version' }],
    },
  })

  test('合法 JSON 通过，并报出任务与探针条数', async () => {
    const root = await fixture()
    const file = join(root, 'card.json')
    await writeFile(file, validCard(), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
    const parsed = report(result)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.checks.tasks, 1)
    assert.equal(parsed.checks.probes, 1)
  })

  test('围栏块（整块贴进回答的形态）同样能验', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, '```action-card\n' + validCard() + '\n```\n', 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })

  test('少一个右花括号：报语法错误，带行列与附近内容', async () => {
    const root = await fixture()
    const file = join(root, 'broken.json')
    const text = validCard()
    await writeFile(file, text.slice(0, -1), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const problem = report(result).problems[0]
    assert.equal(problem?.code, 'card.json.syntax')
    assert.match(problem?.message ?? '', /第 1 行第 \d+ 列/)
    assert.match(problem?.message ?? '', /附近内容/)
  })

  test('语法对但 schema 不对：报 card.json.schema 并点名字段', async () => {
    const root = await fixture()
    const file = join(root, 'schema.json')
    const broken = JSON.parse(validCard()) as { details: { tasks: { scope: string[] }[] } }
    broken.details.tasks[0]!.scope = []
    await writeFile(file, JSON.stringify(broken), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const problems = report(result).problems
    assert.ok(problems.some(problem => problem.code === 'card.json.schema'), problems.map(problem => problem.code).join(','))
    assert.ok(problems.some(problem => problem.message.includes('details.tasks.0.scope')), problems.map(problem => problem.message).join(' | '))
  })

  test('与 --card 互斥：调用本身不对是 2', async () => {
    const root = await fixture()
    const file = join(root, 'card.json')
    await writeFile(file, validCard(), 'utf8')
    const result = await run(['--json-card', file, '--card', file])
    assert.equal(result.code, 2, result.stdout)
  })
  /**
   * R1 —— 任务类型（kind）的非法值必须在出卡前被拦下（判定表 E4）。
   *
   * 期望值：退出码 1（有问题），问题码是 schema 那一类，文案点名 behavior /
   * refactor / docs 三个允许值 —— 不是一句「字段非法」。
   */
  test('kind 写了三个允许值以外的值：出卡前拦下，并点名三个允许值', async () => {
    const root = await fixture()
    const file = join(root, 'kind.json')
    const card = JSON.parse(validCard()) as { details: { tasks: Record<string, unknown>[] } }
    card.details.tasks[0]!.kind = 'chore'
    await writeFile(file, JSON.stringify(card), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const messages = report(result).problems.map(problem => problem.message).join(' | ')
    for (const kind of ['behavior', 'refactor', 'docs']) {
      assert.ok(messages.includes(kind), `错误文案必须点名 ${kind}：${messages}`)
    }
  })

  test('kind 写成三个允许值之一：通过（正向控制）', async () => {
    const root = await fixture()
    const file = join(root, 'kind-ok.json')
    const card = JSON.parse(validCard()) as { details: { tasks: Record<string, unknown>[] } }
    card.details.tasks[0]!.kind = 'docs'
    await writeFile(file, JSON.stringify(card), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })
})

/**
 * F1（R2）—— 重构必须有一条能证明行为不变的探针，**出卡前**就判红。
 *
 * 两个入口都要给同一结论：`--json-card` 走卡片 schema，`--card` 走 action-card
 * 计划（`planFromActionCard`）。规则只有一份（`shared/redline-card-plan`），所以两处
 * 说的是同一句话，不是各写一遍。
 *
 * 对照用例的存在理由：把这条判定放宽到所有 kind 时，behavior 卡（没有探针是常态）
 * 会被一起判红 —— 那正是「修 A 带出 B」，所以反方向必须钉住。
 */
describe('F1 · 自检 CLI：refactor / experiment 必须有探针（--json-card 与 --card 同一结论）', () => {
  // 体检 8 项是硬判（`--json-card` 在 schema 之后就会跑）：验收要带机器锚点、
  // 卡上要有成本量级、探针此刻要能解析。它们都是**卡片内容**，不是测试旁路。
  const detailsOf = (tasks: unknown[], probes: unknown[]): Record<string, unknown> => ({
    firstTask: '先读计划；把第一个任务派给子会话',
    goal: '把导出功能拆干净，行为一个字都不变：`pnpm exec tsc --noEmit` 退出码 0',
    acceptance: '`node --version` 退出码 0',
    discipline: '证据真实；不扩范围',
    costEstimate: '约 1 万 tokens',
    tasks,
    probes,
  })
  const cardOf = (details: Record<string, unknown>): string => JSON.stringify({
    action: 'dsh-context-redline:supervised-handoff',
    title: '重构导出',
    brief: '只重构不改行为',
    details,
  })
  const refactorTask = (kind: string): Record<string, unknown> => ({
    id: 'T1',
    title: '拆分导出函数',
    acceptance: ['node --version 退出码 0'],
    scope: ['src/export/'],
    kind,
  })

  test('--json-card：refactor 没有探针 → 退出 1，并说清要什么、怎么改', async () => {
    const root = await fixture()
    const file = join(root, 'refactor.json')
    await writeFile(file, cardOf(detailsOf([refactorTask('refactor')], [])), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const messages = report(result).problems.map(problem => problem.message).join(' | ')
    assert.ok(messages.includes('重构必须有一条能证明行为不变的探针'), messages)
    assert.ok(messages.includes('加一条探针') && messages.includes('behavior'), messages)
  })

  test('--json-card：refactor 有探针 → 退出 0（反例：不能靠恒红「通过」）', async () => {
    const root = await fixture()
    const file = join(root, 'refactor-ok.json')
    await writeFile(file, cardOf(detailsOf(
      [refactorTask('refactor')],
      [{ taskId: 'T1', command: 'node --version' }],
    )), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })


  test('--json-card：experiment 没有探针 → 退出 1，并说清实验/调优要可复现的探针', async () => {
    const root = await fixture()
    const file = join(root, 'experiment.json')
    await writeFile(file, cardOf(detailsOf([refactorTask('experiment')], [])), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const messages = report(result).problems.map(problem => problem.message).join(' | ')
    assert.ok(messages.includes('实验/调优必须有一条可复现的探针'), messages)
    assert.ok(messages.includes('加一条探针') && messages.includes('behavior'), messages)
  })

  test('--json-card：experiment 有探针 → 退出 0（反例：不能靠恒红「通过」）', async () => {
    const root = await fixture()
    const file = join(root, 'experiment-ok.json')
    await writeFile(file, cardOf(detailsOf(
      [refactorTask('experiment')],
      [{ taskId: 'T1', command: 'node --version' }],
    )), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })

  test('--json-card：behavior 没有探针 → 退出 0（对照：普通任务不许被误杀）', async () => {
    const root = await fixture()
    const file = join(root, 'behavior.json')
    await writeFile(file, cardOf(detailsOf(
      [{ id: 'T1', title: '补文档', acceptance: ['evidence/notes.md 存在'], scope: ['evidence/'] }],
      [],
    )), 'utf8')
    const result = await run(['--json-card', file, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })

  test('--card：action-card 计划里的 refactor 同样判红（第二个入口，不是第二份规则）', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    // 探针表里只留 T2 的：T1 声明了 refactor，却一条探针也没有。
    await writeFile(file, card({ probes: '```text\nT2 | pnpm exec tsc --noEmit\n```' })
      + '\n```action-card\n'
      + cardOf(detailsOf(
        [refactorTask('refactor'), { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['src/'], dependsOn: ['T1'] }],
        [{ taskId: 'T2', command: 'pnpm exec tsc --noEmit' }],
      ))
      + '\n```\n', 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const messages = report(result).problems.map(problem => problem.message).join(' | ')
    assert.ok(messages.includes('重构必须有一条能证明行为不变的探针'), messages)
  })

  test('--card：探针表里有 T1 的探针 → 退出 0（反例：不能靠恒红「通过」）', async () => {
    const root = await fixture()
    const file = join(root, 'card-ok.md')
    // 探针表照旧带 T1；JSON 计划把 T1 声明成 refactor。
    await writeFile(file, card() + '\n```action-card\n'
      + cardOf(detailsOf(
        [refactorTask('refactor'), { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['evidence/T2/'] }],
        [{ taskId: 'T1', command: 'node scripts/ok.mjs' }, { taskId: 'T2', command: 'pnpm exec tsc --noEmit' }],
      ))
      + '\n```\n', 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
  })

  test('--card：计划里 kind 写错 → card.plan.invalid 并点名三个允许值（不静默按 behavior 判）', async () => {
    const root = await fixture()
    const file = join(root, 'card-bad-kind.md')
    await writeFile(file, card() + '\n```action-card\n'
      + cardOf(detailsOf([refactorTask('chore')], [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }]))
      + '\n```\n', 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    assert.ok(codes(result).includes('card.plan.invalid'), codes(result).join(','))
    const messages = report(result).problems.map(problem => problem.message).join(' | ')
    for (const kind of ['behavior', 'refactor', 'docs']) {
      assert.ok(messages.includes(kind), `错误文案必须点名 ${kind}：${messages}`)
    }
  })
})

/**
 * R2 —— `--json-card` 在语法与 schema 之后，再跑一遍**发车前体检 8 项**。
 *
 * 为什么这条必须在贴卡前跑：体检的红灯过去只在 `guard.prepare` 才出现，而那一刻
 * 运行目录都还没建、卡已经贴出去了。2026-12-16 的定时卡就是这样到点才发现「什么都
 * 没发生」（两项红灯：`acceptance.machine`、`cost.estimate`）。这里判据与
 * `guard.preflight` **同源**（`runExam` + `shared/redline-exam`），CLI 不复制任何规则。
 */
describe('guard-card-lint --json-card · 贴卡前体检 8 项（R2）', () => {
  /** 一张在 fixture 工作区里能过体检的卡；`over` 逐项改，用来造红灯。 */
  async function written(root: string, over: Record<string, unknown> = {}): Promise<string> {
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把导出功能做成可验证的一条切片：`node scripts/ok.mjs` 退出码 0',
      acceptance: '`node scripts/ok.mjs` 退出码 0',
      discipline: '证据真实；不扩范围',
      costEstimate: '约 2 万 tokens / 半天',
      tasks: [{
        id: 'T1',
        title: '导出切片',
        acceptance: ['evidence/export.csv 存在'],
        scope: ['src/export', 'evidence/'],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/ok.mjs' }],
      ...over,
    }
    const file = join(root, 'exam-card.json')
    await writeFile(file, JSON.stringify({
      action: 'dsh-context-redline:supervised-handoff',
      title: '导出切片',
      brief: '一条可观察的端到端切片',
      details,
    }), 'utf8')
    return file
  }

  function examItem(parsed: Report, id: string): ExamItemWire | undefined {
    return parsed.exam?.items.find(item => item.id === id)
  }

  test('带 costEstimate 且验收带锚点 → 退出 0，并说「体检 8 项通过」', async () => {
    const root = await fixture()
    const file = await written(root)
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    const parsed = report(result)
    assert.deepEqual(parsed.problems, [])
    assert.ok((parsed.notes ?? []).some(note => note.includes('体检 8 项通过')), JSON.stringify(parsed.notes))
    assert.equal(parsed.exam?.items.length, 8, '报告必须是完整的 8 项')
    assert.equal(examItem(parsed, 'cost.estimate')?.level, 'green')
    assert.equal(examItem(parsed, 'acceptance.machine')?.level, 'green')
  })

  test('缺 costEstimate → 退出 1，点名 cost.estimate 并给一句怎么改', async () => {
    const root = await fixture()
    const file = await written(root, { costEstimate: undefined })
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const parsed = report(result)
    const red = parsed.problems.find(problem => problem.code === 'cost.estimate')
    assert.ok(red !== undefined, JSON.stringify(parsed.problems))
    assert.ok(red.message.includes('红'), red.message)
    assert.ok(red.message.includes('怎么改'), red.message)
    assert.equal(examItem(parsed, 'cost.estimate')?.level, 'red')
    assert.equal(examItem(parsed, 'acceptance.machine')?.level, 'green', '其它项不该被连带判红')
  })

  test('验收没有可复核锚点 → 退出 1，点名 acceptance.machine', async () => {
    const root = await fixture()
    const file = await written(root, {
      acceptance: '把界面改好',
      tasks: [{ id: 'T1', title: '导出切片', acceptance: ['把界面改好'], scope: ['src/export', 'evidence/'] }],
    })
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const parsed = report(result)
    const red = parsed.problems.find(problem => problem.code === 'acceptance.machine')
    assert.ok(red !== undefined, JSON.stringify(parsed.problems))
    assert.equal(examItem(parsed, 'acceptance.machine')?.level, 'red')
    assert.equal(examItem(parsed, 'cost.estimate')?.level, 'green', '成本写了就不该判红')
  })

  /**
   * 2026-12-16 实测：`5 秒` / `2 条` / `1%` 在 `lib/cli/guard-card-lint.js` 上判红，
   * 只有 `375px` 这类 ASCII 单位能过——`MACHINE_ANCHOR` 的 `\b` 把中文单位写成了死代码。
   * 这两条走真实进程，锁住「文档承诺 = 构建产物行为」。
   */
  test('数字 + 单位（秒 / 条 / % / 个 / 中文数字分钟）都算锚点 → 退出 0，acceptance.machine 绿', async () => {
    const root = await fixture()
    const acceptance = '5 秒内出现弹窗；2 条结论；1% 失败率；3 个问题；十分钟'
    const file = await written(root, {
      acceptance,
      tasks: [{ id: 'T1', title: '导出切片', acceptance: [acceptance], scope: ['src/export', 'evidence/'] }],
    })
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const parsed = report(result)
    assert.equal(examItem(parsed, 'acceptance.machine')?.level, 'green', JSON.stringify(parsed.exam))
  })

  test('版本号 / ASCII 句点缩写 / 纯数字不是锚点 → 仍退出 1，acceptance.machine 红', async () => {
    const root = await fixture()
    const acceptance = 'v1.2.3 版本发布；e.g. 示例；12345'
    const file = await written(root, {
      acceptance,
      tasks: [{ id: 'T1', title: '导出切片', acceptance: [acceptance], scope: ['src/export', 'evidence/'] }],
    })
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    const parsed = report(result)
    const red = parsed.problems.find(problem => problem.code === 'acceptance.machine')
    assert.ok(red !== undefined, JSON.stringify(parsed.problems))
    for (const clause of ['v1.2.3 版本发布', 'e.g. 示例', '12345']) {
      assert.ok(red.message.includes(clause), `红灯必须点名「${clause}」：${red.message}`)
    }
    assert.equal(examItem(parsed, 'acceptance.machine')?.level, 'red')
  })

  test('黄灯（运行目录没有 package.json）→ 退出 0，逐条 ⚠ 提醒（与发车门只拦红一致）', async () => {
    const root = await fixture()
    await rm(join(root, 'package.json'))
    const file = await written(root, { probes: [{ taskId: 'T1', command: 'pnpm run test' }] })
    // JSON 路径：黄不是问题（problems 为空），但逐条进 warnings；退出码 0。
    const jsonRun = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(jsonRun.code, 0, jsonRun.stdout)
    const parsed = report(jsonRun)
    assert.deepEqual(parsed.problems, [], '黄灯不许写成 problem（否则又会退出 1）')
    assert.equal(examItem(parsed, 'deps.available')?.level, 'yellow')
    assert.ok((parsed.warnings ?? []).some(warning => warning.includes('黄')), JSON.stringify(parsed.warnings))
    // 人读路径：逐条 ⚠ 行，并说清「只提醒、不阻断」。
    const textRun = await run(['--json-card', file, '--root', root])
    assert.equal(textRun.code, 0, textRun.stdout)
    assert.match(textRun.stdout, /⚠/)
    assert.match(textRun.stdout, /不阻断贴卡与发车/)
  })

  test('反例：--card 旧路径行为逐字不变（同一张缺成本量级的 Markdown 卡仍退出 0）', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    await writeFile(file, card(), 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(report(result).problems, [])
    assert.equal(report(result).exam, undefined, '--card 不跑体检，回答形状不变')
  })
})

/**
 * `--json-card` 的计划一致性必须与宿主 `guard.preflight` 同源：
 *   · carryIn 来源可读性（不存在 / 符号链接 / 目录 / 不可读）；
 *   · 引入落点在基线里已存在且内容不同（`--base` 对应宿主的 `worktreeFrom`）；
 *   · 落点只差大小写（跟随磁盘语义，macOS 不敏感卷判红、敏感卷放行）；
 *   · 正文先提到 ```action-card 围栏时仍解析行首真围栏。
 *
 * 期望值来自需求（同一张卡两处同结论），不是来自被测实现的返回值：宿主走真实
 * `guardPreflightWithExam`，CLI 走真实构建产物子进程。
 */
describe('guard-card-lint --json-card · 与宿主 guard.preflight 同源（计划 / carryIn / 落点 / 大小写 / --base）', () => {
  async function gitFixture(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'guard-card-lint-git-'))
    roots.push(root)
    await mkdir(join(root, 'scripts'), { recursive: true })
    await mkdir(join(root, 'evidence'), { recursive: true })
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'scripts', 'ok.mjs'), 'console.log("ok")\n', 'utf8')
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }), 'utf8')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'lint@example.invalid'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'lint'], { cwd: root })
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root })
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root })
    return root
  }

  async function addBranchFile(root: string, branch: string, path: string, content: string): Promise<void> {
    execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: root })
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content, 'utf8')
    execFileSync('git', ['add', path], { cwd: root })
    execFileSync('git', ['commit', '-qm', `add ${path} on ${branch}`], { cwd: root })
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: root })
  }

  const CARRIED_PATH = 'scripts/from-other.mjs'

  function baseDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把上一轮的脚本接进本仓并跑通：`node scripts/ok.mjs` 退出码 0',
      acceptance: '`node scripts/ok.mjs` 退出码 0',
      discipline: '证据真实；不扩范围',
      costEstimate: '约 2 万 tokens / 半天',
      ...overrides,
    }
  }

  function detailsFor(from: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return baseDetails({
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['evidence/T1/done.txt 存在'],
        scope: ['evidence/T1/'],
        carryIn: [{ from, path: CARRIED_PATH }],
      }],
      probes: [{ taskId: 'T1', command: `node ${CARRIED_PATH}` }],
      ...overrides,
    })
  }

  async function writeCard(root: string, details: Record<string, unknown>): Promise<string> {
    const file = join(root, 'card.json')
    await writeFile(file, JSON.stringify({
      action: 'dsh-context-redline:supervised-handoff',
      title: '接管脚本',
      brief: '引入上一轮的脚本并跑通',
      details,
    }), 'utf8')
    return file
  }

  async function hostPreflightOf(
    root: string,
    details: Record<string, unknown>,
    options: { readonly base?: string } = {},
  ): Promise<{
    readonly red: boolean
    readonly reds: readonly string[]
    readonly planDetail: string
    readonly redExamIds: readonly string[]
  }> {
    const parsed = supervisedHandoffDetailsSchema.safeParse(details)
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
    const normalized = parsed.success ? parsed.data : (undefined as never)
    const ctx = { get: () => undefined } as unknown as Context
    const call: RedlineCall = {
      op: 'guard.preflight',
      cwd: root,
      tasks: handoffPreflightTasksOf(normalized.tasks),
      probes: handoffPreflightProbesOf(normalized.probes),
      acceptance: normalized.acceptance,
      goal: normalized.goal,
      ...(normalized.costEstimate === undefined ? {} : { costEstimate: normalized.costEstimate }),
      worktree: false,
      guardTier: 'supervised',
      ...(options.base === undefined ? {} : { worktreeFrom: options.base }),
    }
    const answer = await guardPreflightWithExam({ ctx, call })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const report = (answer as {
      value: {
        checks: { id: string; level: string; detail: string }[]
        exam: { items: { id: string; level: string }[] }
      }
    }).value
    const redChecks = report.checks.filter(check => check.level === 'red')
    const redExam = report.exam.items.filter(item => item.level === 'red')
    return {
      red: redChecks.length > 0 || redExam.length > 0,
      reds: redChecks.map(check => check.id),
      planDetail: report.checks.find(check => check.id === 'tasks.plan')?.detail ?? '',
      redExamIds: redExam.map(item => item.id),
    }
  }

  async function cliOn(
    root: string,
    details: Record<string, unknown>,
    options: { readonly base?: string } = {},
  ): Promise<{ readonly result: RunResult; readonly parsed: Report }> {
    const file = await writeCard(root, details)
    const args = ['--json-card', file, '--root', root, '--json', ...(options.base === undefined ? [] : ['--base', options.base])]
    const result = await run(args)
    return { result, parsed: JSON.parse(result.stdout) as Report }
  }

  test('来源可读且落点未冲突 → CLI 与宿主同绿，CLI 说明零模型调用边界', async () => {
    const root = await gitFixture()
    const prev = join(root, 'prev')
    await mkdir(prev, { recursive: true })
    const source = join(prev, 'from-other.mjs')
    await writeFile(source, 'console.log("new")\n', 'utf8')
    const details = detailsFor(source)
    const cli = await cliOn(root, details)
    const host = await hostPreflightOf(root, details)
    assert.equal(cli.result.code, 0, cli.result.stdout + cli.result.stderr)
    assert.deepEqual(cli.parsed.problems, [])
    assert.equal(host.red, false, JSON.stringify(host))
    const notes = JSON.stringify(cli.parsed.notes ?? [])
    assert.ok(
      (cli.parsed.notes ?? []).some(note => note.includes('零模型调用') && note.includes('不执行探针')),
      notes,
    )
    const boundary = '模型探活发生在发车预检；第 6 项真跑需调用方显式传 dryRun:true（默认灰、不执行）'
    assert.ok((cli.parsed.notes ?? []).some(note => note.includes(boundary)), notes)
    for (const retired of [
      '模型探活与真实探针结果以发车预检为准',
      '第 6 项真跑与模型探活以发车预检为准',
    ]) {
      assert.ok(!notes.includes(retired), `第 6 项/模型探活的旧误导文案必须消失：${retired}；实际：${notes}`)
    }
  })

  test('来源不存在 / 符号链接 / 目录 / 不可读 → CLI 与宿主同红，点名任务、来源与问题码', async () => {
    const root = await gitFixture()
    const prev = join(root, 'prev')
    await mkdir(prev, { recursive: true })
    const missing = join(prev, 'missing.mjs')
    const real = join(prev, 'real.mjs')
    await writeFile(real, 'console.log("real")\n', 'utf8')
    const link = join(prev, 'link.mjs')
    await symlink(real, link)
    const dir = join(prev, 'dir.mjs')
    await mkdir(dir, { recursive: true })
    const unreadable = join(prev, 'unreadable.mjs')
    await writeFile(unreadable, 'console.log("secret")\n', 'utf8')
    await chmod(unreadable, 0o000)
    try {
      const cases: { label: string; from: string; code: string; needle: string }[] = [
        { label: 'missing', from: missing, code: 'carryIn.from.missing', needle: '不存在或不可读' },
        { label: 'symlink', from: link, code: 'carryIn.from.symlink', needle: '符号链接' },
        { label: 'directory', from: dir, code: 'carryIn.from.notFile', needle: '不是常规文件' },
      ]
      const readable = await access(unreadable, constants.R_OK).then(() => true, () => false)
      if (!readable) {
        cases.push({ label: 'unreadable', from: unreadable, code: 'carryIn.from.unreadable', needle: '读不出来' })
      }
      for (const item of cases) {
        const details = detailsFor(item.from)
        const cli = await cliOn(root, details)
        const host = await hostPreflightOf(root, details)
        assert.equal(cli.result.code, 1, `${item.label}: ${cli.result.stdout}`)
        const problem = cli.parsed.problems.find(entry => entry.code === item.code)
        assert.ok(problem !== undefined, `${item.label}: ${JSON.stringify(cli.parsed.problems)}`)
        assert.ok(problem.message.includes('T1') && problem.message.includes(item.from), problem.message)
        assert.ok(problem.message.includes(item.needle), problem.message)
        assert.equal(host.red, true, `${item.label}: ${JSON.stringify(host)}`)
        assert.ok(host.reds.includes('tasks.plan'), `${item.label}: ${JSON.stringify(host.reds)}`)
        assert.ok(host.planDetail.includes(problem.message), `${item.label}: ${host.planDetail}`)
      }
    } finally {
      await chmod(unreadable, 0o644)
    }
  })

  test('--base 指向落点已存在且内容不同的分支 → CLI 与宿主同红；不带 --base 按 HEAD 判绿', async () => {
    const root = await gitFixture()
    await addBranchFile(root, 'feature', CARRIED_PATH, 'console.log("branch")\n')
    const prev = join(root, 'prev')
    await mkdir(prev, { recursive: true })
    const source = join(prev, 'from-other.mjs')
    await writeFile(source, 'console.log("new")\n', 'utf8')
    const details = detailsFor(source)

    const greenCli = await cliOn(root, details)
    const greenHost = await hostPreflightOf(root, details)
    assert.equal(greenCli.result.code, 0, greenCli.result.stdout + greenCli.result.stderr)
    assert.equal(greenHost.red, false, JSON.stringify(greenHost))

    const redCli = await cliOn(root, details, { base: 'feature' })
    const redHost = await hostPreflightOf(root, details, { base: 'feature' })
    assert.equal(redCli.result.code, 1, redCli.result.stdout + redCli.result.stderr)
    assert.equal(redHost.red, true, JSON.stringify(redHost))
    assert.ok(redHost.reds.includes('tasks.plan'), JSON.stringify(redHost.reds))
    const conflict = redCli.parsed.problems.find(problem => problem.code === 'carryIn.landing.conflict')
    assert.ok(conflict !== undefined, JSON.stringify(redCli.parsed.problems))
    assert.ok(conflict.message.includes('T1') && conflict.message.includes(CARRIED_PATH), conflict.message)
    assert.ok(redHost.planDetail.includes(conflict.message), redHost.planDetail)
  })

  test('落点只差大小写（同任务重复 / 跨任务冲突）→ CLI 与宿主跟随磁盘大小写语义给出同一结论', async () => {
    const root = await gitFixture()
    const caseInsensitive = await caseInsensitiveFactsAt(root)
    const prev = join(root, 'prev')
    await mkdir(prev, { recursive: true })
    const first = join(prev, 'a.mjs')
    const second = join(prev, 'b.mjs')
    await writeFile(first, 'console.log("a")\n', 'utf8')
    await writeFile(second, 'console.log("b")\n', 'utf8')

    const cases: { label: string; details: Record<string, unknown>; code: string; needle: string }[] = [
      {
        label: 'same-task-duplicate',
        details: baseDetails({
          tasks: [{
            id: 'T1',
            title: '接管两个落点',
            acceptance: ['evidence/T1/done.txt 存在'],
            scope: ['evidence/T1/'],
            carryIn: [{ from: first, path: 'scripts/A.mjs' }, { from: second, path: 'scripts/a.mjs' }],
          }],
          probes: [{ taskId: 'T1', command: 'node --version' }],
        }),
        code: 'carryIn.path.duplicate',
        needle: '引入两次',
      },
      {
        label: 'cross-task-conflict',
        details: baseDetails({
          tasks: [
            {
              id: 'T1',
              title: '接管 A',
              acceptance: ['evidence/T1/done.txt 存在'],
              scope: ['evidence/T1/'],
              carryIn: [{ from: first, path: 'scripts/A.mjs' }],
            },
            {
              id: 'T2',
              title: '接管 B',
              acceptance: ['evidence/T2/done.txt 存在'],
              scope: ['evidence/T2/'],
              dependsOn: ['T1'],
              carryIn: [{ from: second, path: 'scripts/a.mjs' }],
            },
          ],
          probes: [{ taskId: 'T1', command: 'node --version' }, { taskId: 'T2', command: 'node --version' }],
        }),
        code: 'carryIn.path.conflict',
        needle: 'scripts/A.mjs',
      },
    ]
    for (const item of cases) {
      const cli = await cliOn(root, item.details)
      const host = await hostPreflightOf(root, item.details)
      assert.equal(cli.result.code, caseInsensitive ? 1 : 0, `${item.label}: ${cli.result.stdout}`)
      assert.equal(host.red, caseInsensitive, `${item.label}: ${JSON.stringify(host)}`)
      assert.equal(cli.result.code !== 0, host.red, `${item.label}: CLI 与宿主必须同结论`)
      if (caseInsensitive) {
        const problem = cli.parsed.problems.find(entry => entry.code === item.code)
        assert.ok(problem !== undefined, `${item.label}: ${JSON.stringify(cli.parsed.problems)}`)
        assert.ok(problem.message.includes(item.needle), problem.message)
        assert.ok(host.planDetail.includes(problem.message), `${item.label}: ${host.planDetail}`)
      } else {
        assert.deepEqual(cli.parsed.problems, [], `${item.label}: ${JSON.stringify(cli.parsed.problems)}`)
      }
    }
  })

  test('--json-card 正文先提到 ```action-card 围栏时仍解析行首真围栏，不退化成空块', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const valid = JSON.stringify({
      action: 'dsh-context-redline:supervised-handoff',
      title: '导出切片',
      brief: '一条可观察的端到端切片',
      details: {
        firstTask: '先读计划；把第一个任务派给子会话',
        goal: '把导出功能做成可验证的一条切片：`node --version` 退出码 0',
        acceptance: '`node --version` 退出码 0',
        discipline: '证据真实；不扩范围',
        costEstimate: '约 2 万 tokens / 半天',
        tasks: [{ id: 'T1', title: '导出切片', acceptance: ['evidence/export.csv 存在'], scope: ['src/export', 'evidence/'] }],
        probes: [{ taskId: 'T1', command: 'node --version' }],
      },
    })
    const text = [
      '> 按技能要求，在末尾附 ```action-card JSON 块，供宿主读取计划。',
      '',
      '```action-card',
      valid,
      '```',
      '',
    ].join('\n')
    await writeFile(file, text, 'utf8')
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const parsed = report(result)
    assert.equal(parsed.checks.tasks, 1)
    assert.equal(parsed.checks.probes, 1)
    assert.deepEqual(parsed.problems, [])
  })
})

/**
 * P2：action-card 围栏的识别必须与宿主 `@deepseek-ai/dsh-action-cards` 的
 * `actionCardFences` 同口径。旧实现只认行首可选空格 + 三个反引号、且取第一个块：
 * 列表项 / 波浪线 / 未闭合 / 1–3 空格缩进时 CLI 红、宿主绿；4+ 空格 / 制表符 /
 * 引用块 / 嵌在 markdown 代码块里时 CLI 绿、宿主静默丢卡。下面每条用例的期望值
 * 来自宿主规则（需求判定表），不是来自本实现。
 */
describe('guard-card-lint · action-card 围栏与宿主 actionCardFences 同口径（P2）', () => {
  /** 一张能过 schema 与体检 8 项的卡（与 --json-card 的正例同形）。 */
  const validCard = (): string => JSON.stringify({
    action: 'dsh-context-redline:supervised-handoff',
    title: '导出切片',
    brief: '一条可观察的端到端切片',
    details: {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把导出功能做成可验证的一条切片：`node --version` 退出码 0',
      acceptance: '`node --version` 退出码 0',
      discipline: '证据真实；不扩范围',
      costEstimate: '约 2 万 tokens / 半天',
      tasks: [{ id: 'T1', title: '导出切片', acceptance: ['evidence/export.csv 存在'], scope: ['src/export', 'evidence/'] }],
      probes: [{ taskId: 'T1', command: 'node --version' }],
    },
  })

  /** 宿主允许的围栏形态 → 必须能解析并退出 0。 */
  const acceptedFences: { readonly name: string; readonly text: string }[] = [
    {
      name: '列表项围栏（- 标记，正文与闭合行按列表内容列缩进）',
      text: ['- ```action-card', `  ${validCard()}`, '  ```', ''].join('\n'),
    },
    {
      name: '编号列表项围栏（1. 标记）',
      text: ['1. ```action-card', `   ${validCard()}`, '   ```', ''].join('\n'),
    },
    {
      name: '波浪线围栏',
      text: ['~~~action-card', validCard(), '~~~', ''].join('\n'),
    },
    {
      name: '未闭合围栏读到 EOF',
      text: ['```action-card', validCard()].join('\n'),
    },
    {
      name: '1–3 空格缩进围栏',
      text: ['   ```action-card', `   ${validCard()}`, '   ```', ''].join('\n'),
    },
    {
      name: 'info 首词大小写与尾随文本（Action-Card）',
      text: ['```Action-Card extra', validCard(), '```', ''].join('\n'),
    },
  ]

  for (const entry of acceptedFences) {
    test(`--json-card 接受${entry.name}`, async () => {
      const root = await fixture()
      const file = join(root, 'card.md')
      await writeFile(file, entry.text, 'utf8')
      const result = await run(['--json-card', file, '--root', root, '--json'])
      assert.equal(result.code, 0, `${entry.name}: ${result.stdout}${result.stderr}`)
      assert.equal(report(result).checks.tasks, 1)
    })
  }

  /** 宿主不读的围栏形态 → CLI 不得把它当 action-card（旧实现会误判绿）。 */
  const ignoredFences: { readonly name: string; readonly text: string }[] = [
    {
      name: '4 空格缩进',
      text: ['    ```action-card', `    ${validCard()}`, '    ```', ''].join('\n'),
    },
    {
      name: '制表符缩进',
      text: ['\t```action-card', `\t${validCard()}`, '\t```', ''].join('\n'),
    },
    {
      name: '引用块内围栏',
      text: ['> ```action-card', `> ${validCard()}`, '> ```', ''].join('\n'),
    },
    {
      name: '嵌在 markdown 代码块里',
      text: ['```markdown', '```action-card', validCard(), '```', '```', ''].join('\n'),
    },
    {
      name: '嵌在 4 反引号外层代码块里',
      text: ['````markdown', '```action-card', validCard(), '```', '````', ''].join('\n'),
    },
  ]

  for (const entry of ignoredFences) {
    test(`--json-card 不读${entry.name}（宿主静默丢卡，CLI 必须判红而不是假绿）`, async () => {
      const root = await fixture()
      const file = join(root, 'card.md')
      await writeFile(file, entry.text, 'utf8')
      const result = await run(['--json-card', file, '--root', root, '--json'])
      assert.equal(result.code, 1, `${entry.name}: ${result.stdout}${result.stderr}`)
      assert.ok(report(result).problems.some(problem => problem.code === 'card.json.syntax'), result.stdout)
    })
  }

  test('多围栏：首个 JSON 损坏、第二个合法 → 宿主跳过坏块取第二个，CLI 退出 0', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const text = [
      '```action-card',
      '{ "action": "dsh-context-redline:supervised-handoff", ', // 坏 JSON
      '```',
      '',
      '```action-card',
      validCard(),
      '```',
      '',
    ].join('\n')
    await writeFile(file, text, 'utf8')
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.equal(report(result).checks.tasks, 1)
  })

  test('多围栏：首个是宿主认的通用卡（但非本动作）→ 宿主取首块、不会看第二个，CLI 判红', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const text = [
      '```action-card',
      JSON.stringify({ action: 'someone-else:action', title: '别的卡', brief: '不是本插件', details: {} }),
      '```',
      '',
      '```action-card',
      validCard(),
      '```',
      '',
    ].join('\n')
    await writeFile(file, text, 'utf8')
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.ok(report(result).problems.some(problem => problem.code === 'card.json.schema'), result.stdout)
  })

  test('语法错误行号/列号映射回原文：列表项围栏内缩进的坏 JSON 报真实行与列', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const text = [
      '第一行正文',
      '- ```action-card',
      '  {"a": 1,}',
      '  ```',
      '',
    ].join('\n')
    await writeFile(file, text, 'utf8')
    const result = await run(['--json-card', file, '--root', root, '--json'])
    assert.equal(result.code, 1, result.stdout)
    const problem = report(result).problems[0]
    assert.equal(problem?.code, 'card.json.syntax')
    // 坏字符是第 3 行的 `}`：原文 2 空格缩进 + 块内第 9 列 = 第 11 列。
    assert.match(problem?.message ?? '', /第 3 行第 11 列/, problem?.message)
  })

  test('--card 旧路径同样用新扫描器：列表项围栏里的 carryIn 被读到', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮成果',
      acceptance: 'node 探针退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['node 探针退出 0'],
        scope: ['evidence/'],
        carryIn: [{ from: join(root, 'scripts', 'ok.mjs'), path: 'scripts/from-other.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/from-other.mjs' }],
    }
    const json = JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管脚本', brief: '跑通接入', details })
    const text = card({ probes: '```text\nT1 | node scripts/from-other.mjs\n```' })
      + '\n- ```action-card\n  ' + json + '\n  ```\n'
    await writeFile(file, text, 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok((report(result).notes ?? []).some(note => note.includes('发车后由 T1 引入') && note.includes('from-other.mjs')), result.stdout)
  })

  test('--card 旧路径多围栏：首个损坏、第二个合法 → 取第二个的 carryIn', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮成果',
      acceptance: 'node 探针退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['node 探针退出 0'],
        scope: ['evidence/'],
        carryIn: [{ from: join(root, 'scripts', 'ok.mjs'), path: 'scripts/from-other.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/from-other.mjs' }],
    }
    const json = JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管脚本', brief: '跑通接入', details })
    const text = card({ probes: '```text\nT1 | node scripts/from-other.mjs\n```' })
      + '\n```action-card\n{ 坏掉的 JSON\n```\n```action-card\n' + json + '\n```\n'
    await writeFile(file, text, 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok((report(result).notes ?? []).some(note => note.includes('发车后由 T1 引入') && note.includes('from-other.mjs')), result.stdout)
  })

  test('--card 旧路径：4 空格缩进围栏宿主不读 → 不把其中的 carryIn 当声明', async () => {
    const root = await fixture()
    const file = join(root, 'card.md')
    const details = {
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '接管上一轮成果',
      acceptance: 'node 探针退出 0',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管脚本',
        acceptance: ['node 探针退出 0'],
        scope: ['evidence/'],
        carryIn: [{ from: join(root, 'scripts', 'ok.mjs'), path: 'scripts/from-other.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node scripts/from-other.mjs' }],
    }
    const json = JSON.stringify({ action: 'dsh-context-redline:supervised-handoff', title: '接管脚本', brief: '跑通接入', details })
    const text = card({ probes: '```text\nT1 | node scripts/from-other.mjs\n```' })
      + '\n    ```action-card\n    ' + json + '\n    ```\n'
    await writeFile(file, text, 'utf8')
    const result = await run(['--card', file, '--root', root, '--json'])
    // 4 空格缩进宿主不读：Markdown 探针指向的 from-other.mjs 没有 carryIn 声明 → 判红。
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.ok(codes(result).includes('probe.script.missing'), result.stdout)
    assert.equal((report(result).notes ?? []).some(note => note.includes('发车后由 T1 引入')), false, result.stdout)
  })

  test('actionCardFences 镜像与固化宿主 fixture（0.3.0-rc.3）逐字一致：裸 CI 也守住镜像', () => {
    assert.equal(HOST_ACTION_CARD_FENCE_FIXTURE.source.package, '@deepseek-ai/dsh-action-cards')
    assert.equal(HOST_ACTION_CARD_FENCE_FIXTURE.source.version, '0.3.0-rc.3')
    assert.equal(HOST_ACTION_CARD_FENCE_FIXTURE.source.function, 'actionCardFences')
    assert.match(HOST_ACTION_CARD_FENCE_FIXTURE.source.method, /actionCardFences/, 'fixture 必须说明核对方式')
    assert.ok(
      HOST_ACTION_CARD_FENCE_FIXTURE.cases.some(entry => entry.kind === 'accepted' && entry.expected.length > 0),
      'fixture 必须包含宿主接受的正例',
    )
    assert.ok(
      HOST_ACTION_CARD_FENCE_FIXTURE.cases.some(entry => entry.kind === 'ignored' && entry.expected.length === 0),
      'fixture 必须包含宿主忽略的反例',
    )
    for (const entry of HOST_ACTION_CARD_FENCE_FIXTURE.cases) {
      assert.deepEqual(
        actionCardFencesOf(entry.text),
        entry.expected,
        `fence mirror must match the pinned host 0.3.0-rc.3 fixture: ${entry.name}\n${entry.text}`,
      )
    }
  })

  test('安装包真实 actionCardFences 可用时再与固化 fixture 对照；不可用时可见跳过（fixture 守卫仍在）', async (context) => {
    interface FenceModule { actionCardFences?: (text: string) => string[] }
    const candidates = [
      '@deepseek-ai/dsh-action-cards/src/fence.ts',
      pathToFileURL(resolve(
        dirname(process.execPath),
        '../lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-action-cards/lib/types/fence.js',
      )).href,
    ]
    let hostFences: ((text: string) => string[]) | null = null
    for (const specifier of candidates) {
      let mod: FenceModule
      try {
        mod = await import(/* @vite-ignore */ specifier) as FenceModule
      } catch {
        // 这一候选路径没装/不可导入：继续找下一个路径；全部不可用时可见跳过，绝不静默通过。
        continue
      }
      if (typeof mod.actionCardFences !== 'function') {
        throw new Error(`loaded ${specifier} but actionCardFences is not a function`)
      }
      hostFences = mod.actionCardFences
      break
    }
    if (hostFences === null) {
      context.skip('未找到全局 DSH 的 @deepseek-ai/dsh-action-cards：本条可见跳过；本地镜像仍由固化 fixture（0.3.0-rc.3）守卫')
      return
    }
    for (const entry of HOST_ACTION_CARD_FENCE_FIXTURE.cases) {
      assert.deepEqual(
        hostFences(entry.text),
        entry.expected,
        `installed host actionCardFences must still match the pinned 0.3.0-rc.3 fixture: ${entry.name}\n${entry.text}`,
      )
      assert.deepEqual(
        actionCardFencesOf(entry.text),
        hostFences(entry.text),
        `fence scan must match the installed host: ${entry.name}\n${entry.text}`,
      )
    }
  })
})

describe('guard-card-lint · 计划一致性入口唯一（P3-3）', () => {
  test('死导出 preflightPlanCheck 与未使用的 injectedCaseFacts 已删除，注释指向 preflightPlanAuditOf', async () => {
    const source = await readFile(join(REPO_ROOT, 'src', 'host', 'redline-preflight-ops.ts'), 'utf8')
    assert.equal(/\bpreflightPlanCheck\b/.test(source), false, 'dead export preflightPlanCheck must stay deleted')
    assert.equal(/\binjectedCaseFacts\b/.test(source), false, 'unused injectedCaseFacts hook must stay deleted')
    assert.equal(/readonly caseFacts/.test(source), false, 'PreflightPlanAudit must not expose an unread caseFacts field')
    assert.match(source, /export async function preflightPlanAuditOf\(/, 'the single entry stays exported for host + CLI')
    assert.match(source, /唯一组装点：`preflightPlanAuditOf`/, 'the comment names the real single assembly point')
  })

  test('preflightPlanAuditOf 返回值只有 problems 与 landing，无 caseFacts 死字段', async () => {
    const root = await fixture()
    const audit = await preflightPlanAuditOf({
      cwd: root,
      tasks: [{ id: 'T1', scope: ['evidence/'] }],
      probes: [],
    })
    assert.deepEqual(Object.keys(audit).sort(), ['landing', 'problems'])
    assert.equal('caseFacts' in audit, false, 'caseFacts stays a local variable, never public return shape')
  })
})

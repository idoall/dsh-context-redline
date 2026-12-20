/**
 * Action Card 稳定性根治 —— 需求判定表 `docs/26` 的 B1–B10 行为格。
 *
 * 这个文件复现的是**真实事故**：T1 要从另一个工作树引入
 * `apps/web/scripts/verify-home-redesign.mjs` 与 `verify-web.mjs`，并把前者当探针跑。
 * 事故当时的结果是：卡被判红，什么都创建不了。
 *
 * 三处入口都要给出同一个结论，而且**结论来自它们自己的真实执行**，不是来自同一个
 * 库函数的返回值：
 *   1. 出卡前自检 CLI（真实子进程 `node lib/cli/guard-card-lint.js`）；
 *   2. 卡片预检（`guardPreflight`，与 Action Card 的 preflight verb 同一条路径）；
 *   3. 发车引导（`prepareGuardRun`：真的建工作树、真的把文件落进运行目录）。
 *
 * 反例同样重要：删掉 `carryIn` 声明后，三处必须一致判红 —— 否则“修好了”只是把
 * 一条规则从误报改成了漏报。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { landCarryIn, readCarryInPlan } from '../../src/host/goal-supervisor/carry-in'
import { guardPreflight } from '../../src/host/redline-preflight-ops'
import { guardCardLintPath } from '../../src/host/handoff-skill'
import { caseInsensitiveFactsAt } from '../helpers/case-sensitivity-facts'
import {
  cardPlanProblemsOf,
  carryInConflictVerdictOf,
  carryInEntryConflictProblemsOf,
  carryInShapeProblemsOf,
} from '../../src/shared/redline-card-plan'
import {
  SUPERVISED_HANDOFF_ACTION,
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  handoffProbeDefsOf,
  handoffTaskTableOf,
  supervisedHandoffDetailsSchema,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'
import type { RedlineCall } from '../../src/shared/redline-route'

const CLI = guardCardLintPath()
const roots: string[] = []

beforeAll(() => {
  // CLI 是插件构建产物：没有产物时构建一次，这样这条 spec 断言的是真实进程。
  if (!existsSync(CLI)) execFileSync('pnpm', ['run', 'build'], { cwd: process.cwd(), stdio: 'ignore' })
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface Fixture {
  /** 发起会话的工作区（目标仓库）。 */
  readonly repo: string
  /** 另一个检出：上一轮的成果放在这里。 */
  readonly other: string
  /** 插件的 harness home（台账写在插件数据里）。 */
  readonly home: string
  readonly scriptRedesign: string
  readonly scriptVerify: string
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

/** 一个真实 git 仓库 + 一个“上一轮检出” + 一个 harness home。 */
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'carry-in-'))
  roots.push(root)
  const repo = join(root, 'repo')
  const other = join(root, 'other')
  const home = join(root, 'home')
  await mkdir(join(repo, 'apps', 'web', 'src'), { recursive: true })
  await mkdir(join(repo, 'apps', 'web', 'scripts'), { recursive: true })
  await mkdir(join(repo, 'docs'), { recursive: true })
  await mkdir(join(other, 'apps', 'web', 'scripts'), { recursive: true })
  await mkdir(home, { recursive: true })
  await writeFile(join(repo, 'docs', '13-context-migration.md'), '每段最长 4000 字符\n', 'utf8')
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fx', scripts: { build: 'tsc' } }, null, 2), 'utf8')
  await writeFile(
    join(repo, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: '@fx/web', scripts: { 'verify:web': 'node scripts/verify-web.mjs' } }, null, 2),
    'utf8',
  )
  await writeFile(join(repo, 'apps', 'web', 'src', 'index.ts'), 'export const x = 1\n', 'utf8')
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'config', 'user.email', 'fx@test')
  await git(repo, 'config', 'user.name', 'fx')
  await git(repo, 'config', 'commit.gpgsign', 'false')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'base')
  const scriptRedesign = join(other, 'apps', 'web', 'scripts', 'verify-home-redesign.mjs')
  const scriptVerify = join(other, 'apps', 'web', 'scripts', 'verify-web.mjs')
  await writeFile(scriptRedesign, "console.log('redesign ok')\n", 'utf8')
  await writeFile(scriptVerify, "console.log('web ok')\n", 'utf8')
  return { repo, other, home, scriptRedesign, scriptVerify }
}

/** 事故里那张卡：T1 接管两个脚本、跑其中一个，并做一件自己的事。 */
function detailsOf(fx: Fixture, options: { readonly carryIn: boolean; readonly scope?: readonly string[] }): SupervisedHandoffDetails {
  const candidate = {
    firstTask: '先读计划；把第一个任务派给子会话；不要直接写代码',
    goal: '接管上一轮的验收脚本并跑通首页验收',
    acceptance: 'node apps/web/scripts/verify-home-redesign.mjs 退出码 0；evidence/T1/done.txt 存在',
    discipline: '证据真实；不扩范围；状态以磁盘为准',
    tasks: [
      {
        id: 'T1',
        title: '接管验收入口',
        acceptance: ['运行 node 探针退出 0', 'evidence/T1/done.txt 存在'],
        scope: [...(options.scope ?? ['apps/web/src/', 'evidence/T1/'])],
        ...(options.carryIn
          ? {
            carryIn: [
              { from: fx.scriptRedesign, path: 'apps/web/scripts/verify-home-redesign.mjs' },
              { from: fx.scriptVerify, path: 'apps/web/scripts/verify-web.mjs' },
            ],
          }
          : {}),
      },
    ],
    probes: [
      { taskId: 'T1', command: 'node apps/web/scripts/verify-home-redesign.mjs' },
      { taskId: 'T1', command: 'pnpm --filter apps/web run verify:web' },
    ],
  }
  const parsed = supervisedHandoffDetailsSchema.safeParse(candidate)
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  return parsed.success ? parsed.data : (undefined as never)
}

/** 模型会写出来的那张卡（含末尾的 `action-card` JSON，carryIn 的唯一结构化位置）。 */
function cardMarkdown(details: SupervisedHandoffDetails): string {
  return [
    '# 交接卡',
    '',
    '## 四个字段',
    '```text',
    '首条任务：先读计划；把第一个任务派给子会话',
    '目标：接管上一轮的验收脚本并跑通首页验收',
    '验收标准：探针退出码 0；evidence/T1/done.txt 存在',
    '执行纪律：每里程碑至少一个子会话；证据真实',
    '```',
    '',
    '## 任务表',
    '```text',
    handoffTaskTableOf(details.tasks),
    '```',
    '',
    '## 探针（任务ID | 命令）',
    '```text',
    details.probes.map(probe => `${probe.taskId} | ${probe.command}`).join('\n'),
    '```',
    '',
    '## 产品场景矩阵',
    '```text',
    '类别 | 场景 | 探针或命令',
    '正常 | 首页验收通过 | node apps/web/scripts/verify-home-redesign.mjs',
    '异常 | 脚本缺失时报错 | node apps/web/scripts/verify-home-redesign.mjs',
    '兼容 | 旧脚本仍可跑 | pnpm --filter apps/web run verify:web',
    '交互组合 | 重复运行 | node apps/web/scripts/verify-home-redesign.mjs',
    '```',
    '',
    '```action-card',
    JSON.stringify({ action: SUPERVISED_HANDOFF_ACTION, title: '接管验收', brief: '跑通首页验收', details }),
    '```',
    '',
  ].join('\n')
}

interface CliResult {
  readonly code: number
  readonly stdout: string
}

function runCli(args: readonly string[]): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => { resolvePromise({ code: code ?? -1, stdout }) })
  })
}

async function cliOn(fx: Fixture, details: SupervisedHandoffDetails): Promise<{ code: number; codes: string[]; notes: string[] }> {
  const file = join(fx.other, 'card.md')
  await writeFile(file, cardMarkdown(details), 'utf8')
  const result = await runCli(['--card', file, '--root', fx.repo, '--json'])
  const report = JSON.parse(result.stdout) as { problems: { code: string }[]; notes?: string[] }
  return { code: result.code, codes: report.problems.map(problem => problem.code), notes: report.notes ?? [] }
}

/** 发车预检（与 Action Card 的 preflight verb 是同一条 `guardPreflight` 路径）。 */
async function preflightOn(
  fx: Fixture,
  details: SupervisedHandoffDetails,
): Promise<{ checks: { id: string; level: string; detail: string }[]; reds: string[]; planRow: string }> {
  const ctx = { get: () => undefined } as unknown as Context
  const call: RedlineCall = {
    op: 'guard.preflight',
    cwd: fx.repo,
    tasks: handoffPreflightTasksOf(details.tasks),
    probes: handoffPreflightProbesOf(details.probes),
    acceptance: details.acceptance,
  }
  const answer = await guardPreflight({ ctx, call })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  const report = (answer as { value: { checks: { id: string; level: string; detail: string }[] } }).value
  const reds = report.checks.filter(check => check.level === 'red').map(check => check.id)
  const planRow = report.checks.find(check => check.id === 'tasks.plan')?.detail ?? ''
  return { checks: report.checks, reds, planRow }
}

describe('docs/26 B1–B4 · 引入既有产物的正向链路（真实事故复现）', () => {
  test('B1/B2 自检 CLI 与发车预检都通过，且探针被认成「发车后由 T1 引入」', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })

    const cli = await cliOn(fx, details)
    assert.equal(cli.code, 0, JSON.stringify(cli))
    assert.ok(
      cli.notes.some(note => note.includes('发车后由 T1 引入') && note.includes('verify-home-redesign.mjs')),
      JSON.stringify(cli.notes),
    )

    // B1：落点被**自动**写进第四列写域（卡上的 scope 列里并没有这两个脚本）。
    assert.ok(!details.tasks[0]!.scope.includes('apps/web/scripts/verify-home-redesign.mjs'), JSON.stringify(details.tasks[0]!.scope))
    const table = handoffTaskTableOf(details.tasks)
    assert.ok(table.includes('apps/web/scripts/verify-home-redesign.mjs'), table)
    assert.ok(table.includes('apps/web/scripts/verify-web.mjs'), table)

    const preflight = await preflightOn(fx, details)
    assert.deepEqual(preflight.reds, [], JSON.stringify(preflight.checks))
    const probeRow = preflight.checks.find(check => check.id === 'probes.commands')
    assert.ok(probeRow !== undefined)
    assert.equal(probeRow.level, 'green', JSON.stringify(probeRow))
    // 必须说清楚是**引入**，而不是“由本任务新建”：这两句话在运行期意味着完全不同的事。
    assert.ok(probeRow.detail.includes('发车后由 T1 引入'), probeRow.detail)
    assert.ok(!probeRow.detail.includes('（由 T1 新建）'), probeRow.detail)
    assert.ok(probeRow.detail.includes('verify-home-redesign.mjs'), probeRow.detail)
    // 计划一致性那一行只在真有问题时出现：正确的卡不该多出红灯行。
    assert.equal(preflight.planRow, '')
  })

  test('B4 发车引导把文件真的落进新运行目录，且落点在该任务写域里，可随任务提交', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const prepared = await prepareGuardRun(fx.repo, {
      goal: details.goal,
      acceptance: details.acceptance,
      discipline: details.discipline,
      tasks: handoffTaskTableOf(details.tasks),
      probes: handoffProbeDefsOf(details.probes),
      carryIn: details.tasks.flatMap(task => (task.carryIn ?? []).map(entry => ({ taskId: task.id, from: entry.from, path: entry.path }))),
      worktree: true,
      dshHome: fx.home,
      storageMode: 'plugin-data',
      guardTier: 'supervised',
    })
    assert.ok(prepared.worktreePath !== undefined, 'this run must work in its own checkout')
    const runCwd = prepared.worktreePath ?? ''
    // 文件真的在新运行目录里，且内容与来源逐字节相同。
    const landedRedesign = await readFile(join(runCwd, 'apps', 'web', 'scripts', 'verify-home-redesign.mjs'), 'utf8')
    assert.equal(landedRedesign, await readFile(fx.scriptRedesign, 'utf8'))
    const landedVerify = await readFile(join(runCwd, 'apps', 'web', 'scripts', 'verify-web.mjs'), 'utf8')
    assert.equal(landedVerify, await readFile(fx.scriptVerify, 'utf8'))
    // 引入的落点自动进入冻结写域（B1），否则完工时它无法被受控提交。
    const state = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as {
      tasks: { id: string; scope: string[] }[]
    }
    const t1 = state.tasks.find(task => task.id === 'T1')
    assert.ok(t1 !== undefined)
    assert.ok(t1.scope.includes('apps/web/scripts/verify-home-redesign.mjs'), JSON.stringify(t1.scope))
    assert.ok(t1.scope.includes('apps/web/scripts/verify-web.mjs'), JSON.stringify(t1.scope))
    // 落地是一条可复核的记录：来源、字节数、内容哈希。
    const record = JSON.parse(await readFile(join(prepared.root, 'carry-in.json'), 'utf8')) as {
      landed: boolean
      entries: { path: string; from: string; bytes: number; sha256: string }[]
    }
    assert.equal(record.landed, true)
    const entry = record.entries.find(item => item.path === 'apps/web/scripts/verify-home-redesign.mjs')
    assert.ok(entry !== undefined)
    assert.equal(entry.from, fx.scriptRedesign)
    assert.equal(entry.bytes, (await readFile(fx.scriptRedesign)).byteLength)
    // 来源只读：复制不能改动上一轮检出里的文件。
    assert.equal(await readFile(fx.scriptRedesign, 'utf8'), "console.log('redesign ok')\n")
  })

  test('B10 删掉 carryIn 声明后：自检 CLI 与发车预检一致判红', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: false })

    const cli = await cliOn(fx, details)
    assert.equal(cli.code, 1, JSON.stringify(cli))
    assert.ok(cli.codes.includes('probe.script.missing'), cli.codes.join(','))

    const preflight = await preflightOn(fx, details)
    assert.ok(preflight.reds.includes('probes.commands'), JSON.stringify(preflight.reds))
  })

  test('B3 声明本身不成立（相对来源 / 符号链接来源 / .. 落点 / .git 落点）三处都拒绝', async () => {
    const fx = await fixture()
    const link = join(fx.other, 'link.mjs')
    await symlink(fx.scriptRedesign, link)
    const bad: { readonly label: string; readonly entry: { from: string; path: string }; readonly schemaRejects: boolean }[] = [
      // 形状错误（相对来源 / `..` / `.git`）在纯逻辑层就拒绝，卡片连渲染都过不去。
      { label: 'relative-from', entry: { from: 'apps/web/scripts/verify-web.mjs', path: 'apps/web/scripts/a.mjs' }, schemaRejects: true },
      { label: 'dotdot-path', entry: { from: fx.scriptVerify, path: '../escaped.mjs' }, schemaRejects: true },
      { label: 'git-path', entry: { from: fx.scriptVerify, path: '.git/hooks/pre-commit' }, schemaRejects: true },
      // 符号链接是**环境事实**（要读盘才知道），所以由预检与 prepare 拒绝，不在 schema 里。
      { label: 'symlink-from', entry: { from: link, path: 'apps/web/scripts/b.mjs' }, schemaRejects: false },
    ]
    for (const item of bad) {
      const details = detailsOf(fx, { carryIn: true })
      const tasks = [{ ...details.tasks[0]!, carryIn: [item.entry] }]
      const withEntry = { ...details, tasks }
      assert.equal(
        supervisedHandoffDetailsSchema.safeParse(withEntry).success,
        !item.schemaRejects,
        `${item.label}: 形状错误必须在 schema 层拒绝`,
      )
      // 即便绕过 schema（例如旧客户端），预检与 prepare 也必须拒绝。
      const ctx = { get: () => undefined } as unknown as Context
      const answer = await guardPreflight({
        ctx,
        call: {
          op: 'guard.preflight',
          cwd: fx.repo,
          tasks: handoffPreflightTasksOf(tasks as never),
          probes: handoffPreflightProbesOf(details.probes.map(probe => ({ ...probe, taskId: 'T1' }))),
          acceptance: details.acceptance,
        } satisfies RedlineCall,
      })
      if (answer.ok) {
        const reds = (answer as { value: { checks: { id: string; level: string }[] } }).value.checks
          .filter(check => check.level === 'red').map(check => check.id)
        assert.ok(reds.includes('tasks.plan'), `${item.label}: ${JSON.stringify(reds)}`)
      } else {
        // 结构上根本带不上车的声明（例如 `..` 落点被写域规则先拒）是**结构化拒绝**，
        // 同样发不了车；这不是“通过”，只是失败得比红灯更早。
        assert.equal(answer.ok, false)
      }
      await assert.rejects(
        prepareGuardRun(fx.repo, {
          goal: 'g',
          acceptance: 'a',
          discipline: 'd',
          // 任务表故意不带落点：这样真正被检验的是 `carryIn` 自己的校验，而不是
          // 写域解析先把它拦下（两条路都必须能拦住，这里分开证明）。
          tasks: handoffTaskTableOf([{ ...tasks[0]!, carryIn: undefined }] as never),
          carryIn: [{ taskId: 'T1', ...item.entry }],
          worktree: true,
          dshHome: fx.home,
          storageMode: 'plugin-data',
        }),
        item.label === 'symlink-from' ? /符号链接/ : /carryIn is invalid/,
        item.label,
      )
    }
  })
})

describe('docs/26 B5–B9 · 误报防护与漏报拦截', () => {
  test('B5 `pnpm --filter <pkg> <script>`：包名不是脚本名，脚本在子包里核对', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const cli = await cliOn(fx, details)
    assert.ok(!cli.codes.includes('probe.script.missing'), cli.codes.join(','))
    // 子包里没有这个脚本时才红（证明真的去核对了子包，而不是一律放行）。
    await writeFile(join(fx.repo, 'apps', 'web', 'package.json'), JSON.stringify({ name: '@fx/web', scripts: {} }), 'utf8')
    const missing = await cliOn(fx, details)
    assert.ok(missing.codes.includes('probe.script.missing'), missing.codes.join(','))
  })

  test('B6 有依赖的父子目录不算写域冲突（T2 依赖 T1）', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const tasks = [
      { ...details.tasks[0]!, id: 'T1', title: '先写大目录', acceptance: ['evidence/T4/a.md 存在'], scope: ['evidence/T4/'] },
      {
        id: 'T2',
        title: '再写子目录',
        acceptance: ['evidence/T4/ux-behavior/b.md 存在'],
        scope: ['evidence/T4/ux-behavior/'],
        dependsOn: ['T1'],
      },
    ]
    const withDep = { ...details, tasks }
    assert.equal(supervisedHandoffDetailsSchema.safeParse(withDep).success, true, '有依赖的父子目录必须通过 schema')
    const cli = await cliOn(fx, withDep)
    assert.ok(!cli.codes.includes('task.scope.overlap'), cli.codes.join(','))
    const preflight = await preflightOn(fx, withDep)
    assert.ok(!preflight.reds.includes('tasks.plan'), JSON.stringify(preflight.reds))
  })

  test('B7 无依赖的并发写域重叠必须拦下（三处一致）', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const tasks = [
      { ...details.tasks[0]!, id: 'T1', title: '写大目录', scope: ['evidence/T4/'] },
      { id: 'T2', title: '写子目录', acceptance: ['done'], scope: ['evidence/T4/ux-behavior/'] },
    ]
    const withoutDep = { ...details, tasks }
    assert.equal(supervisedHandoffDetailsSchema.safeParse(withoutDep).success, false, '并发的重叠写域不能出卡')
    const cli = await cliOn(fx, withoutDep)
    assert.ok(cli.codes.includes('task.scope.overlap'), cli.codes.join(','))
    const preflight = await preflightOn(fx, withoutDep)
    assert.ok(preflight.reds.includes('tasks.plan'), JSON.stringify(preflight.reds))
  })

  test('B8 验收要求写入写域外的路径 → 判红并点名', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const tasks = [{ ...details.tasks[0]!, acceptance: ['产出 docs/handoff/report.md 并提交'] }]
    const bad = { ...details, tasks }
    const cli = await cliOn(fx, bad)
    assert.ok(cli.codes.includes('acceptance.outside-scope'), cli.codes.join(','))
    const preflight = await preflightOn(fx, bad)
    assert.ok(preflight.reds.includes('tasks.plan'), JSON.stringify(preflight.reds))
    assert.ok(preflight.planRow.includes('docs/handoff/report.md'), preflight.planRow)
  })

  test('B9 只读参考与「禁止修改」不进写域，也不误报', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const readOnly = [
      '只读参考 docs/25-file-layout-and-anti-drift-spec.md 的分层约定',
      '禁止修改 src/legacy/app.ts',
      '不得修改 .github/workflows/ci.yml',
      '无需修改 apps/web/src/index.ts 之外的任何文件',
    ]
    const tasks = [{ ...details.tasks[0]!, acceptance: readOnly }]
    const safe = { ...details, tasks }
    assert.equal(supervisedHandoffDetailsSchema.safeParse(safe).success, true)
    const cli = await cliOn(fx, safe)
    assert.equal(cli.code, 0, JSON.stringify(cli))
    const preflight = await preflightOn(fx, safe)
    assert.deepEqual(preflight.reds, [], JSON.stringify(preflight.checks))
  })
})

/**
 * 落地本身的两条硬要求（`docs/26` B3/B4）：
 *
 *   · **纯校验**：落点能不能写，必须在建目录**之前**判定完。过去的实现先
 *     `mkdir(recursive)` 再 `realpath` 复查，而 `mkdir` 会跟着已存在的符号链接走 ——
 *     运行目录里某个父级指向外部时，预校验阶段就在运行目录**之外**建出了真实目录；
 *   · **全有或全无**：上面那个 `mkdir` 还在预校验循环里，于是「第 3 条坏了」会留下
 *     前两条已经建好的目录。
 *
 * 这两件事只有把 `landCarryIn` 当成真实写盘入口才观察得到，所以这一组直接调它。
 */
describe('docs/26 B3/B4 · 落点校验是纯校验（不建目录、不越界、全有或全无）', () => {
  interface Scratch {
    readonly root: string
    /** 运行目录（发车后的检出）。 */
    readonly run: string
    /** 运行目录之外的一个真实目录：符号链接逃逸的落点会出现在这里。 */
    readonly outside: string
    readonly source: string
  }

  async function scratch(): Promise<Scratch> {
    const root = await mkdtemp(join(tmpdir(), 'carry-land-'))
    roots.push(root)
    const run = join(root, 'run')
    const outside = join(root, 'outside')
    await mkdir(run, { recursive: true })
    await mkdir(outside, { recursive: true })
    const source = join(root, 'source.mjs')
    await writeFile(source, "console.log('landed')\n", 'utf8')
    return { root, run, outside, source }
  }

  test('父级是指向运行目录之外的符号链接：拒绝，且运行目录外一个目录都不建', async () => {
    const { run, outside, source } = await scratch()
    await symlink(outside, join(run, 'linked'))
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [{ taskId: 'T1', from: source, path: 'linked/evil/x.mjs' }],
      }),
      /符号链接/,
    )
    // 这条断言才是真正的防线：只断言「拒绝」的话，先建目录再拒绝的实现同样过。
    assert.equal(existsSync(join(outside, 'evil')), false, '预校验阶段不得在运行目录之外建目录')
  })

  test('第 2 条不成立时，第 1 条连目录都不会建出来（全有或全无）', async () => {
    const { run, source } = await scratch()
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [
          { taskId: 'T1', from: source, path: 'fresh/dir/a.mjs' },
          { taskId: 'T2', from: source, path: '../escaped.mjs' },
        ],
      }),
      /相对路径/,
    )
    assert.equal(existsSync(join(run, 'fresh')), false, '预校验失败不得留下半成品目录')
    assert.equal(existsSync(join(run, 'ledger')), false, '失败时连台账都不写')
  })

  test('落点已存在且与来源逐字节相同：允许（发车重试的幂等路径）', async () => {
    const { run, source } = await scratch()
    const ledger = join(run, 'ledger')
    const entries = [{ taskId: 'T1', from: source, path: 'scripts/a.mjs' }] as const
    await landCarryIn({ runCwd: run, ledgerRoot: ledger, entries })
    const second = await landCarryIn({ runCwd: run, ledgerRoot: ledger, entries })
    assert.deepEqual(second.landed, ['scripts/a.mjs'])
    const landed = await readFile(join(run, 'scripts', 'a.mjs'))
    assert.equal(landed.toString('utf8'), await readFile(source, 'utf8'))
    // 台账里的 bytes/sha256 必须描述**真正写进文件**的那份字节（同一份字节）。
    const record = JSON.parse(await readFile(join(ledger, 'carry-in.json'), 'utf8')) as {
      landed: boolean
      entries: { path: string; bytes: number; sha256: string }[]
    }
    assert.equal(record.landed, true)
    const entry = record.entries.find(item => item.path === 'scripts/a.mjs')
    assert.ok(entry !== undefined)
    assert.equal(entry.bytes, landed.byteLength)
    assert.equal(entry.sha256, createHash('sha256').update(landed).digest('hex'))
  })

  test('落点已存在但内容不同：拒绝覆盖运行目录里的既有文件', async () => {
    const { run, source } = await scratch()
    await mkdir(join(run, 'scripts'), { recursive: true })
    await writeFile(join(run, 'scripts', 'a.mjs'), '// 任务自己写的内容\n', 'utf8')
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [{ taskId: 'T1', from: source, path: 'scripts/a.mjs' }],
      }),
      /内容与来源不同/,
    )
    assert.equal(await readFile(join(run, 'scripts', 'a.mjs'), 'utf8'), '// 任务自己写的内容\n')
  })

  test('落点本身是符号链接：拒绝（既不跟随也不覆盖）', async () => {
    const { run, outside, source } = await scratch()
    const target = join(outside, 'target.mjs')
    await writeFile(target, await readFile(source), 'utf8')
    await symlink(target, join(run, 'a.mjs'))
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [{ taskId: 'T1', from: source, path: 'a.mjs' }],
      }),
      /符号链接/,
    )
  })
})

describe('docs/26 B3 · 校验只有一份实现（不可读来源与重复落点三处一致）', () => {
  test('来源 chmod 000：CLI、发车预检、发车引导都拒绝', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    // 第二条来源不可读：`lstat` 仍然成功（只证明它存在），只有 `access(R_OK)` 能发现。
    await chmod(fx.scriptVerify, 0o000)
    try {
      const cli = await cliOn(fx, details)
      assert.equal(cli.code, 1, JSON.stringify(cli))
      assert.ok(cli.codes.includes('carryIn.from.unreadable'), cli.codes.join(','))

      const preflight = await preflightOn(fx, details)
      assert.ok(preflight.reds.includes('tasks.plan'), JSON.stringify(preflight.reds))
      assert.ok(preflight.planRow.includes('读不出来'), preflight.planRow)

      await assert.rejects(
        prepareGuardRun(fx.repo, {
          goal: details.goal,
          acceptance: details.acceptance,
          discipline: details.discipline,
          tasks: handoffTaskTableOf(details.tasks),
          carryIn: details.tasks.flatMap(task => (task.carryIn ?? []).map(entry => ({
            taskId: task.id, from: entry.from, path: entry.path,
          }))),
          worktree: true,
          dshHome: fx.home,
          storageMode: 'plugin-data',
        }),
        /carryIn is invalid[\s\S]*读不出来/,
      )
    } finally {
      // 恢复权限，否则清理阶段的 rm 也会被挡住（这条用例自己必须收尾干净）。
      await chmod(fx.scriptVerify, 0o644)
    }
  })

  test('同一任务里两个相同落点：发车引导拒绝（形状校验只有 shared 那一份）', async () => {
    const fx = await fixture()
    await assert.rejects(
      prepareGuardRun(fx.repo, {
        goal: 'g',
        acceptance: 'a',
        discipline: 'd',
        tasks: handoffTaskTableOf([{
          id: 'T1',
          title: '接管',
          acceptance: ['evidence/T1/done.txt 存在'],
          scope: ['evidence/T1/'],
        }]),
        carryIn: [
          { taskId: 'T1', from: fx.scriptVerify, path: 'scripts/a.mjs' },
          // 写法不同、规范化后同一个落点：这正是旧副本漏掉的那条规则。
          { taskId: 'T1', from: fx.scriptRedesign, path: './scripts/a.mjs' },
        ],
        worktree: true,
        dshHome: fx.home,
        storageMode: 'plugin-data',
      }),
      /carryIn is invalid[\s\S]*引入两次/,
    )
  })
})

/**
 * 复审缺陷 F13 / F15 / F18（第三轮）：**落地入口自己必须成立**。
 *
 * 前三组（B3/B4）证明的是「预检与落地结论一致」；这一组证明的是「落地这个函数
 * 单独拿出来也拦得住」。为什么必须单独证明：`landCarryIn` 是导出 API，
 * `finalizeDshWorktreeRun` 又会直接读磁盘上的 `carry-in.json` 调它 —— 一份被手改
 * 过的计划、或 `guard.prepare` 之后新增的调用方，都只能靠它自己这道门。
 *
 *   · F13 落点在运行目录之外（POSIX 绝对路径 / Windows 盘符 / UNC）→ 拒绝，且
 *     运行目录外一个文件都不产生；
 *   · F15 条目之间互相打架（同落点不同来源、`a` 与 `a/b`）→ 拒绝，且零写入；
 *   · F15 `lstat` 的 EACCES 不是「不存在」→ 拒绝并指名路径，不许拖到写盘中途才炸。
 */
describe('docs/26 F13/F15 · 落地入口自己必须成立（越界落点、条目冲突、错误不吞）', () => {
  interface Scratch {
    readonly root: string
    /** 运行目录（发车后的检出）。 */
    readonly run: string
    /** 运行目录之外的一个真实目录：越界落点会出现在这里。 */
    readonly outside: string
    readonly source: string
    /** 第二份内容不同的来源：用来造「同落点、不同来源」。 */
    readonly other: string
  }

  async function scratch(): Promise<Scratch> {
    const root = await mkdtemp(join(tmpdir(), 'carry-hard-'))
    roots.push(root)
    const run = join(root, 'run')
    const outside = join(root, 'outside')
    await mkdir(run, { recursive: true })
    await mkdir(outside, { recursive: true })
    const source = join(root, 'source.mjs')
    await writeFile(source, "console.log('landed')\n", 'utf8')
    const other = join(root, 'other.mjs')
    await writeFile(other, "console.log('another source')\n", 'utf8')
    return { root, run, outside, source, other }
  }

  test('F13 绝对落点（POSIX / Windows 盘符 / UNC）一律拒绝，且运行目录外一个文件都不建', async () => {
    const { run, outside, source } = await scratch()
    // 绝对落点必须真的落在运行目录之外，越界才观察得到：这条路径合法、可写、
    // 而且此刻不存在，所以「它出现了」只能是越界写入。
    const escaped = join(outside, 'escaped.mjs')
    const shapes = [
      { label: 'posix-absolute', path: escaped },
      { label: 'windows-drive', path: 'C:/windows-escape.mjs' },
      { label: 'unc', path: '\\\\server\\share\\x.mjs' },
    ]
    for (const item of shapes) {
      await assert.rejects(
        landCarryIn({
          runCwd: run,
          ledgerRoot: join(run, 'ledger'),
          entries: [{ taskId: 'T1', from: source, path: item.path }],
        }),
        /相对路径/,
        item.label,
      )
    }
    // 这三条才是真正的防线：只断言「拒绝」的话，「先写到外面再报错」的实现同样过。
    assert.equal(existsSync(escaped), false, '绝对落点不得在运行目录之外落盘')
    assert.equal(existsSync(join(run, 'C:')), false, '盘符不得被当成运行目录里的普通目录')
    assert.equal(existsSync(join(run, 'server')), false, 'UNC 不得被当成运行目录里的普通目录')
    assert.equal(existsSync(join(run, 'ledger')), false, '被拒绝的落地不写台账')
  })

  test('F15 两条声明落点相同但来源不同 → 预校验拒绝，一个文件都不写', async () => {
    const { run, source, other } = await scratch()
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [
          { taskId: 'T1', from: source, path: 'scripts/a.mjs' },
          // 写法不同、规范化后同一个落点：旧实现会静默让后者覆写前者。
          { taskId: 'T2', from: other, path: './scripts/a.mjs' },
        ],
      }),
      /落点「scripts\/a\.mjs」被两条引入声明/,
    )
    assert.equal(existsSync(join(run, 'scripts')), false, '冲突被拒时不得先落下第一条')
    assert.equal(existsSync(join(run, 'ledger')), false, '被拒绝的落地不写台账')
  })

  // F19 收紧了这条语义：去重只认**完全相同的声明**（同一个落点、同一个来源）。
  // 旧规则按「字节相同」放行，那会让一张写错来源的卡侥幸通过 —— 两份内容此刻恰好
  // 一样，下一轮就不一定；而台账里记下的来源是假的。
  test('F19 反例：同落点同来源 → 去重（完全相同的声明不是冲突）', async () => {
    const { run, source } = await scratch()
    const ledger = join(run, 'ledger')
    const landed = await landCarryIn({
      runCwd: run,
      ledgerRoot: ledger,
      entries: [
        { taskId: 'T1', from: source, path: 'scripts/a.mjs' },
        { taskId: 'T2', from: source, path: 'scripts/a.mjs' },
      ],
    })
    assert.deepEqual(landed.landed, ['scripts/a.mjs'], '同一个文件只算落地一次')
    assert.equal(await readFile(join(run, 'scripts', 'a.mjs'), 'utf8'), await readFile(source, 'utf8'))
    const record = JSON.parse(await readFile(join(ledger, 'carry-in.json'), 'utf8')) as {
      entries: { path: string }[]
    }
    assert.equal(record.entries.length, 1, '台账里同一个落点只有一条记录')
  })

  test('F15 落点「a」与「a/b」互为祖先 → 拒绝，且零写入（两个方向都判）', async () => {
    const { run, source, other } = await scratch()
    const orders = [
      ['scripts/a.mjs', 'scripts/a.mjs/b.mjs'],
      ['scripts/a.mjs/b.mjs', 'scripts/a.mjs'],
    ] as const
    for (const order of orders) {
      await assert.rejects(
        landCarryIn({
          runCwd: run,
          ledgerRoot: join(run, 'ledger'),
          entries: [
            { taskId: 'T1', from: source, path: order[0] },
            { taskId: 'T2', from: other, path: order[1] },
          ],
        }),
        /互为祖先目录/,
        order.join(' → '),
      )
    }
    assert.equal(existsSync(join(run, 'scripts')), false, '前缀冲突不得留下半成品目录')
    assert.equal(existsSync(join(run, 'ledger')), false, '被拒绝的落地不写台账')
  })

  test('F15 父目录读不出来（chmod 000）→ 拒绝并指名路径，不当成「不存在」', async () => {
    const { run, source } = await scratch()
    await mkdir(join(run, 'locked'), { recursive: true })
    await chmod(join(run, 'locked'), 0o000)
    try {
      await assert.rejects(
        landCarryIn({
          runCwd: run,
          ledgerRoot: join(run, 'ledger'),
          entries: [{ taskId: 'T1', from: source, path: 'locked/x.mjs' }],
        }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          assert.ok(message.includes('locked/x.mjs'), `必须指名路径：${message}`)
          // 一句人话：说清楚「读不出来、无法确认」，而不是把 errno 原样甩出来。
          assert.match(message, /读不出来/, message)
          assert.match(message, /无法确认/, message)
          // 也不许是底层错误那种「ENOENT: no such file or directory, open '…'」的形状 ——
          // 那正是「写盘中途才炸」的样子，也正是旧实现把 EACCES 当「不存在」的后果。
          assert.equal(/^E[A-Z]+: /m.test(message), false, message)
          return true
        },
      )
    } finally {
      // 恢复权限，否则清理阶段的 rm 也会被挡住。
      await chmod(join(run, 'locked'), 0o755)
    }
    assert.equal(existsSync(join(run, 'ledger')), false, '被拒绝的落地不写台账')
  })

  /** 一个目录下所有文件的相对路径（用来证明「零写入」而不是「只写了一点」）。 */
  async function filesUnder(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true }) as string[]
    return entries.filter(entry => entry.endsWith('.mjs') || entry.endsWith('carry-in.json'))
  }

  test('F15 发车引导：两个任务同落点不同来源 → 拒绝，仓库里一个落点文件都不留', async () => {
    const fx = await fixture()
    await assert.rejects(
      prepareGuardRun(fx.repo, {
        goal: 'g',
        acceptance: 'a',
        discipline: 'd',
        // 两行都只声明自己的目录；`scripts/a.mjs` 只由 carryIn 引入。
        tasks: handoffTaskTableOf([
          { id: 'T1', title: '引入 A', acceptance: ['evidence/T1/done.txt 存在'], scope: ['evidence/T1/'] },
          { id: 'T2', title: '引入 B', acceptance: ['evidence/T2/done.txt 存在'], scope: ['evidence/T2/'] },
        ] as never),
        carryIn: [
          { taskId: 'T1', from: fx.scriptVerify, path: 'scripts/a.mjs' },
          { taskId: 'T2', from: fx.scriptRedesign, path: 'scripts/a.mjs' },
        ],
        worktree: true,
        dshHome: fx.home,
        storageMode: 'plugin-data',
      }),
      /落点「scripts\/a\.mjs」被两条引入声明/,
    )
    // 顺序执行的两行不会触发写域重叠（它们不会同时跑），所以上面那条只能由落地
    // 入口自己拦。这里证明它真的在写任何文件之前拦住了：整个夹具目录（仓库 + 可能的
    // 插件工作树 + 台账目录）里都不许出现那个落点。
    const landed = await filesUnder(resolve(fx.repo, '..'))
    assert.deepEqual(landed.filter(path => path.endsWith(`a.mjs`)), [], '被拒绝的发车不得留下任何落点文件')
  })
})

// ── F18：绿行前缀中性 ────────────────────────────────────────────────────────
//
// 「引入」「新建」「依赖装好后解析」是三件不同的事，每一条说明（note）里都已经
// 说清楚了。把这三件事一起塞进「由对应任务引入或新建」一个前缀，会让 `pnpx` /
// `pnpm exec` 那一条读起来像「有个任务要新建它」，语义别扭。前缀改成中性表述，
// 但区分能力不许减弱：仍然必须一眼看出哪条是引入、哪条是新建。
describe('docs/26 F18 · 探针绿行的前缀是中性表述（区分能力不变）', () => {
  test('引入与新建在同一条绿行里各自说清楚，不再套进「引入或新建」前缀', async () => {
    const fx = await fixture()
    const details = detailsOf(fx, { carryIn: true })
    const ctx = { get: () => undefined } as unknown as Context
    const answer = await guardPreflight({
      ctx,
      call: {
        op: 'guard.preflight',
        cwd: fx.repo,
        tasks: [
          ...handoffPreflightTasksOf(details.tasks),
          // 第二个任务自己新建一个脚本：这条必须说「由 T2 新建」，与「引入」分开。
          { id: 'T2', acceptance: 'evidence/T2/done.txt 存在', scope: ['scripts/planned/'] },
        ],
        probes: [
          { id: 'T1', cmd: 'node', args: ['apps/web/scripts/verify-home-redesign.mjs'] },
          { id: 'T2', cmd: 'node', args: ['scripts/planned/made.mjs'] },
        ],
        acceptance: details.acceptance,
      } satisfies RedlineCall,
    })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const checks = (answer as { value: { checks: { id: string; level: string; detail: string }[] } }).value.checks
    const row = checks.find(check => check.id === 'probes.commands')
    assert.ok(row !== undefined, JSON.stringify(checks.map(check => check.id)))
    assert.equal(row.level, 'green', JSON.stringify(row))
    assert.ok(row.detail.includes('发车后由 T1 引入'), row.detail)
    assert.ok(row.detail.includes('由 T2 新建'), row.detail)
    // 中性前缀：不再断言具体字面量全句，但必须能读出「这些是发车后才会解析的」。
    assert.ok(row.detail.includes('将在发车后解析'), row.detail)
    assert.equal(row.detail.includes('由对应任务引入或新建'), false, row.detail)
  })
})

// ── F19/F20：落点冲突判定的唯一纯函数 ──────────────────────────────────────
//
// 这条规则过去只写在落地入口（`landCarryIn`）里。`worktreeMode:'dsh'` 在发车时
// 不落地、只写 `carry-in.json`，于是冲突要等宿主建完工作树/分支、进 `finalize`
// 才被拒 —— 虽然零写入，但失败得太晚。现在判定抽成一个纯函数，落地入口与发车
// 引导各调一次，dsh 模式在发车前就拒绝。
//
// 顺带修掉大小写：macOS（APFS 默认）与 Windows 上 `scripts/A.mjs` 与
// `scripts/a.mjs` 是同一个文件，区分大小写的比较会静默放过跨条目异源覆盖。
describe('docs/26 F19/F20 · 落点冲突的唯一纯函数（跨条目、大小写）', () => {
  const entry = (taskId: string, from: string, path: string): { taskId: string; from: string; path: string } =>
    ({ taskId, from, path })

  test('同落点同来源 → 去重，不报冲突', () => {
    const verdict = carryInConflictVerdictOf([
      entry('T1', '/prev/verify.mjs', 'scripts/verify.mjs'),
      entry('T2', '/prev/verify.mjs', './scripts/verify.mjs'),
    ])
    assert.deepEqual(verdict.problems, [])
    assert.deepEqual(verdict.duplicateIndexes, [1], '第二条是第一条的重复声明，落地时只写一次')
  })

  test('同落点异源 → 拒绝（即使两份内容此刻逐字节相同）', () => {
    const problems = carryInEntryConflictProblemsOf([
      entry('T1', '/prev/a.mjs', 'scripts/verify.mjs'),
      entry('T2', '/prev/b.mjs', 'scripts/verify.mjs'),
    ])
    assert.equal(problems.length, 1, JSON.stringify(problems))
    assert.equal(problems[0]?.code, 'carryIn.path.conflict')
    assert.ok(problems[0]?.message.includes('scripts/verify.mjs'), problems[0]?.message)
    assert.ok(problems[0]?.message.includes('/prev/a.mjs'), problems[0]?.message)
    assert.ok(problems[0]?.message.includes('/prev/b.mjs'), problems[0]?.message)
    // 文案要点名是哪两个任务：只说「两条声明」的话，人还得自己回卡里找。
    assert.ok(problems[0]?.message.includes('T1') && problems[0]?.message.includes('T2'), problems[0]?.message)
  })

  test('落点「a」与「a/b」互为祖先 → 两个方向都拒绝', () => {
    for (const order of [['scripts/a.mjs', 'scripts/a.mjs/b.mjs'], ['scripts/a.mjs/b.mjs', 'scripts/a.mjs']] as const) {
      const problems = carryInEntryConflictProblemsOf([
        entry('T1', '/prev/a.mjs', order[0]),
        entry('T2', '/prev/b.mjs', order[1]),
      ])
      assert.equal(problems.length, 1, order.join(' → '))
      assert.ok(problems[0]?.message.includes('互为祖先目录'), problems[0]?.message)
    }
  })

  test('反例：不同任务的不同落点不误报', () => {
    assert.deepEqual(carryInEntryConflictProblemsOf([
      entry('T1', '/prev/a.mjs', 'scripts/a.mjs'),
      entry('T2', '/prev/b.mjs', 'scripts/b.mjs'),
      entry('T2', '/prev/sub/c.mjs', 'scripts/sub/c.mjs'),
    ]), [])
  })

  test('F20 caseInsensitive: true 时同落点仅大小写不同 → 拒绝；false 时不冲突', () => {
    const entries = [
      entry('T1', '/prev/a.mjs', 'scripts/A.mjs'),
      entry('T2', '/prev/b.mjs', 'scripts/a.mjs'),
    ]
    const insensitive = carryInEntryConflictProblemsOf(entries, { caseInsensitive: true })
    assert.equal(insensitive.length, 1, JSON.stringify(insensitive))
    assert.ok(insensitive[0]?.message.includes('scripts/A.mjs'), insensitive[0]?.message)
    // 反例：大小写敏感的平台（Linux）上这是两个不同的文件，不许误判成冲突。
    assert.deepEqual(carryInEntryConflictProblemsOf(entries, { caseInsensitive: false }), [])
  })

  test('F20 落地入口：大小写不敏感磁盘拒绝同落点仅大小写不同，敏感磁盘两条都能落地', async () => {
    const root = await mkdtemp(join(tmpdir(), 'carry-case-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const first = join(root, 'first.mjs')
    // 两份来源**逐字节相同**：把「同落点异源」排除掉，这里只剩大小写这一条变量。
    await writeFile(first, "console.log('same bytes')\n", 'utf8')
    const second = join(root, 'second.mjs')
    await writeFile(second, "console.log('same bytes')\n", 'utf8')
    const entries = [
      { taskId: 'T1', from: first, path: 'scripts/A.mjs' },
      { taskId: 'T2', from: second, path: 'scripts/a.mjs' },
    ] as const
    // 不传选项 = 用唯一辅助函数的取值；在大小写不敏感的磁盘上必须拒绝。
    if (await caseInsensitiveFactsAt(run)) {
      await assert.rejects(
        landCarryIn({ runCwd: run, ledgerRoot: join(run, 'ledger'), entries }),
        /被两条引入声明指向同一个位置/,
      )
      assert.equal(existsSync(join(run, 'scripts')), false, '被拒绝的落地一个文件都不写')
    }
    // 反例：显式按大小写敏感比较（Linux 语义）→ 两个落点是两个文件，必须都能落地。
    const landed = await landCarryIn({
      runCwd: run,
      ledgerRoot: join(run, 'ledger'),
      entries,
      caseInsensitive: false,
    })
    assert.deepEqual(landed.landed, ['scripts/A.mjs', 'scripts/a.mjs'])
  })
})

// ── F22：落点冲突接进「卡内预检」（CLI / 预检 / schema 三处共享一份判定）────
//
// 上一轮把冲突判定抽成了纯函数，但只接在**落地入口**与**发车引导**上。于是卡里
// 显式写了 `dependsOn` 时（写域重叠被「有前后依赖的父子目录不算冲突」豁免），
// 「两个任务把不同来源引到同一个落点」在自检 CLI 与卡片预检里是**绿的**，要到
// 发车才被拒 —— 违反 R4（三处结论一致）与 R5（计划红灯不出卡）。
describe('docs/26 F22 · 落点冲突必须在卡内预检就判红', () => {
  /** 一条带引入声明的任务视图：`dependsOn` 让写域重叠豁免生效，只剩落点这一条变量。 */
  const taskView = (
    id: string,
    from: string,
    path: string,
    dependsOn?: readonly string[],
  ): { id: string; scope: string[]; carryIn: { from: string; path: string }[]; dependsOn?: string[] } => ({
    id,
    scope: [`evidence/${id}/`],
    carryIn: [{ from, path }],
    ...(dependsOn === undefined ? {} : { dependsOn: [...dependsOn] }),
  })

  const conflictsOf = (
    tasks: readonly Parameters<typeof cardPlanProblemsOf>[0][number][],
    options?: { caseInsensitive?: boolean },
  ): { code: string; message: string }[] =>
    cardPlanProblemsOf(tasks, [], options).filter(problem => problem.code === 'carryIn.path.conflict')

  test('F22 同落点异源 + 有前后依赖 → 冲突（不因写域重叠被依赖豁免而漏判）', () => {
    const found = conflictsOf([
      taskView('T1', '/prev/a.mjs', 'scripts/shared.mjs'),
      taskView('T2', '/prev/b.mjs', 'scripts/shared.mjs', ['T1']),
    ])
    assert.equal(found.length, 1, JSON.stringify(found))
    // 文案要点名两个任务与那一条落点：只说「有冲突」，人还得自己回卡里找。
    const message = found[0]?.message ?? ''
    for (const token of ['T1', 'T2', 'scripts/shared.mjs']) assert.ok(message.includes(token), message)
  })

  test('F22 传入 caseInsensitive 时仅大小写不同的同落点 → 冲突；不传 / false → 不冲突', () => {
    const tasks = [
      taskView('T1', '/prev/a.mjs', 'scripts/A.mjs'),
      taskView('T2', '/prev/b.mjs', 'scripts/a.mjs', ['T1']),
    ]
    // macOS（APFS 默认）与 Windows 上这是同一个文件：区分大小写的比较会静默放过覆盖。
    assert.equal(conflictsOf(tasks, { caseInsensitive: true }).length, 1, '大小写不敏感时必须判冲突')
    // 反例：大小写敏感的平台（Linux）上这是两个文件，不许误判。
    assert.deepEqual(conflictsOf(tasks, { caseInsensitive: false }), [])
    // 默认行为不变：不传就是大小写敏感（浏览器侧没有 `process.platform`）。
    assert.deepEqual(conflictsOf(tasks), [])
  })

  test('F22 反例：不同落点 + 有依赖 → 没有冲突', () => {
    assert.deepEqual(conflictsOf([
      taskView('T1', '/prev/a.mjs', 'scripts/a.mjs'),
      taskView('T2', '/prev/b.mjs', 'scripts/b.mjs', ['T1']),
    ]), [])
  })
})

// ── F23：同一任务的同落点只报一条，文案说清「重复」还是「写错来源」───────────
//
// 第五轮复审留下的 residual：同一任务里两条声明指向同一个落点时，
//   · 形状校验（`carryInShapeProblemsOf`）报 `carryIn.path.duplicate`；
//   · 冲突判定（`carryInConflictVerdictOf`）又对**同一对条目**报 `carryIn.path.conflict`。
// 两个都是拒绝，但同一件事报两条，而且文案写成「任务 T1 与 T1」，读起来像 bug；
// 「同一条写了两遍」和「写错了来源」又问的是两个不同的修法（删一行 / 改来源），
// 却说成同一句。
//
// 本轮的摆放（SSOT 不变）：
//   · 冲突判定跳过**同一个任务**的条目 —— 同一个任务内“同落点”归形状校验；
//   · 形状校验记住「已见过的落点 → 它的来源」，据此把文案分成两种。
// 跨任务的同落点异源仍然只报一条 `carryIn.path.conflict`（原语义逐字保留）。
describe('docs/26 F23 · 同一任务的同落点只报一条，文案区分重复与错源', () => {
  const duplicatesOf = (problems: readonly { code: string }[]): { code: string; message: string }[] =>
    problems.filter(problem => problem.code === 'carryIn.path.duplicate') as { code: string; message: string }[]
  const conflictsOf = (problems: readonly { code: string }[]): { code: string; message: string }[] =>
    problems.filter(problem => problem.code === 'carryIn.path.conflict') as { code: string; message: string }[]

  test('同一任务、同落点、同来源 → 恰好一条 duplicate（说「写了两遍 / 删掉」），没有 conflict', () => {
    const problems = cardPlanProblemsOf([{
      id: 'T1',
      scope: ['evidence/T1/'],
      // 写法不同、规范化后同一个落点：纯粹的重复行，来源也是同一个。
      carryIn: [
        { from: '/prev/a.mjs', path: 'scripts/a.mjs' },
        { from: '/prev/a.mjs', path: './scripts/a.mjs' },
      ],
    }], [])
    assert.equal(conflictsOf(problems).length, 0, '同一任务内不许再报一条 conflict')
    const duplicates = duplicatesOf(problems)
    assert.equal(duplicates.length, 1, JSON.stringify(problems))
    const message = duplicates[0]?.message ?? ''
    assert.ok(message.includes('两遍'), message)
    assert.ok(message.includes('删掉'), message)
    assert.equal(message.includes('T1 与 T1'), false, message)
  })

  test('同一任务、同落点、异来源 → 恰好一条 duplicate，点名两个来源，不自指、不报 conflict', () => {
    const problems = cardPlanProblemsOf([{
      id: 'T1',
      scope: ['evidence/T1/'],
      carryIn: [
        { from: '/prev/one.mjs', path: 'scripts/shared.mjs' },
        { from: '/prev/two.mjs', path: 'scripts/shared.mjs' },
      ],
    }], [])
    assert.equal(conflictsOf(problems).length, 0, JSON.stringify(problems))
    const duplicates = duplicatesOf(problems)
    assert.equal(duplicates.length, 1, JSON.stringify(problems))
    const message = duplicates[0]?.message ?? ''
    // 点名两个来源：只说「重复」，人不知道该删哪一行还是该改哪一条的来源。
    assert.ok(message.includes('/prev/one.mjs'), message)
    assert.ok(message.includes('/prev/two.mjs'), message)
    assert.ok(message.includes('来源不同'), message)
    // 同一任务里不许出现「任务 T1 与 T1」这种自指。
    assert.equal(message.includes('与 T1'), false, message)
  })

  test('跨任务、同落点、异来源 → 恰好一条 conflict，点名两个任务（原语义不变）', () => {
    const problems = cardPlanProblemsOf([
      { id: 'T1', scope: ['evidence/T1/'], carryIn: [{ from: '/prev/a.mjs', path: 'scripts/shared.mjs' }] },
      {
        id: 'T2',
        scope: ['evidence/T2/'],
        dependsOn: ['T1'],
        carryIn: [{ from: '/prev/b.mjs', path: 'scripts/shared.mjs' }],
      },
    ], [])
    assert.equal(duplicatesOf(problems).length, 0, JSON.stringify(problems))
    const conflicts = conflictsOf(problems)
    assert.equal(conflicts.length, 1, JSON.stringify(problems))
    const message = conflicts[0]?.message ?? ''
    for (const token of ['T1', 'T2', 'scripts/shared.mjs', '被两条引入声明指向同一个位置']) {
      assert.ok(message.includes(token), message)
    }
  })

  test('反例：两个任务各自的不同落点 → 一条问题都没有（不许靠恒红「通过」）', () => {
    assert.deepEqual(cardPlanProblemsOf([
      { id: 'T1', scope: ['evidence/T1/'], carryIn: [{ from: '/prev/a.mjs', path: 'scripts/a.mjs' }] },
      { id: 'T2', scope: ['evidence/T2/'], carryIn: [{ from: '/prev/b.mjs', path: 'scripts/b.mjs' }] },
    ], []), [])
  })

  test('同一任务里 `a` 与 `a/b` 互为祖先 → 仍报一条 conflict，且落地入口照样零写入', async () => {
    // 跳过「同任务配对」只针对**同一个落点**（那是重复行）。祖先关系不是重复：
    // 一条要写成文件、另一条还要写进它里面，落地时 `mkdir` 会报 ENOTDIR，而那时
    // 第一条已经落盘 —— 这正是 F15「零写入」要挡的半成品。
    const root = await mkdtemp(join(tmpdir(), 'carry-f23-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const first = join(root, 'first.mjs')
    await writeFile(first, "console.log('first')\n", 'utf8')
    const second = join(root, 'second.mjs')
    await writeFile(second, "console.log('second')\n", 'utf8')

    const problems = cardPlanProblemsOf([{
      id: 'T1',
      scope: ['evidence/T1/'],
      carryIn: [
        { from: first, path: 'scripts/a.mjs' },
        { from: second, path: 'scripts/a.mjs/b.mjs' },
      ],
    }], [])
    const conflicts = conflictsOf(problems)
    assert.equal(conflicts.length, 1, JSON.stringify(problems))
    assert.ok((conflicts[0]?.message ?? '').includes('互为祖先目录'), conflicts[0]?.message)

    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [
          { taskId: 'T1', from: first, path: 'scripts/a.mjs' },
          { taskId: 'T1', from: second, path: 'scripts/a.mjs/b.mjs' },
        ],
      }),
      /互为祖先目录/,
    )
    assert.equal(existsSync(join(run, 'scripts')), false, '被拒绝的落地不得留下第一条的半成品')
  })

  test('落地入口：同一任务里两条声明指向同一个落点 → 拒绝且零写入（跨条目判定已不覆盖这一种）', async () => {
    // 跨条目判定从 F23 起跳过同一任务的配对，所以这道门必须由落地入口自己守：
    // `carry-in.json` 可以被手改，`landCarryIn` 也是导出 API。不守的后果是后一条
    // 静默覆盖前一条，台账里留下两条来源不同的记录。
    const root = await mkdtemp(join(tmpdir(), 'carry-f23-dup-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const first = join(root, 'first.mjs')
    await writeFile(first, "console.log('first')\n", 'utf8')
    const second = join(root, 'second.mjs')
    await writeFile(second, "console.log('second')\n", 'utf8')
    await assert.rejects(
      landCarryIn({
        runCwd: run,
        ledgerRoot: join(run, 'ledger'),
        entries: [
          { taskId: 'T1', from: first, path: 'scripts/shared.mjs' },
          { taskId: 'T1', from: second, path: 'scripts/shared.mjs' },
        ],
      }),
      /引入声明重复[\s\S]*引入两次/,
    )
    assert.equal(existsSync(join(run, 'scripts')), false, '被拒绝的落地一个文件都不写')
    assert.equal(existsSync(join(run, 'ledger')), false, '被拒绝的落地不写台账')
  })

  test('三处入口（CLI / guard.preflight / 卡片 schema）对「同一任务同落点异源」各只报一条', async () => {
    const fx = await fixture()
    const rawTasks = [{
      id: 'T1',
      title: '接管一个脚本',
      acceptance: ['evidence/T1/done.txt 存在'],
      scope: ['evidence/T1/'],
      // 同一个任务、同一个落点、两个来源：写错来源的典型形态。
      carryIn: [
        { from: fx.scriptRedesign, path: 'apps/web/scripts/shared.mjs' },
        { from: fx.scriptVerify, path: 'apps/web/scripts/shared.mjs' },
      ],
    }]
    const rawDetails = {
      firstTask: '先读计划；把第一个任务派给子会话；不要直接写代码',
      goal: '接管上一轮的验收脚本',
      acceptance: 'node apps/web/scripts/shared.mjs 退出码 0；evidence/T1/done.txt 存在',
      discipline: '证据真实；不扩范围',
      tasks: rawTasks,
      probes: [{ taskId: 'T1', command: 'node apps/web/scripts/shared.mjs' }],
    }
    const countOf = (text: string, token: string): number => text.split(token).length - 1

    // 1) 卡片 schema：卡呈现给用户之前就该失败，而且只有一条。
    const parsed = supervisedHandoffDetailsSchema.safeParse(rawDetails)
    assert.equal(parsed.success, false, '同一任务同落点异源必须在出卡前被拒')
    const issues = parsed.success ? [] : parsed.error.issues.map(issue => issue.message)
    assert.equal(issues.filter(message => message.includes('引入两次')).length, 1, issues.join(' | '))
    assert.equal(
      issues.filter(message => message.includes('被两条引入声明指向同一个位置')).length,
      0,
      issues.join(' | '),
    )

    // 2) 出卡前自检 CLI：真实子进程。
    const file = join(fx.other, 'card.md')
    await writeFile(file, cardMarkdown(rawDetails as unknown as SupervisedHandoffDetails), 'utf8')
    const cli = await runCli(['--card', file, '--root', fx.repo, '--json'])
    assert.equal(cli.code, 1, cli.stdout)
    const report = JSON.parse(cli.stdout) as { problems: { code: string; message: string }[] }
    assert.equal(report.problems.filter(problem => problem.code === 'carryIn.path.duplicate').length, 1, JSON.stringify(report.problems))
    assert.equal(report.problems.filter(problem => problem.code === 'carryIn.path.conflict').length, 0, JSON.stringify(report.problems))
    assert.equal(countOf(JSON.stringify(report.problems), '引入两次'), 1, JSON.stringify(report.problems))

    // 3) 发车预检：一行红灯，同一句话只出现一次。
    const ctx = { get: () => undefined } as unknown as Context
    const call: RedlineCall = {
      op: 'guard.preflight',
      cwd: fx.repo,
      tasks: handoffPreflightTasksOf(rawTasks),
      probes: handoffPreflightProbesOf(rawDetails.probes),
      acceptance: rawDetails.acceptance,
    }
    const answer = await guardPreflight({ ctx, call })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const checks = (answer as { value: { checks: { id: string; level: string; detail: string }[] } }).value.checks
    const planRow = checks.find(check => check.id === 'tasks.plan')
    assert.equal(planRow?.level, 'red', JSON.stringify(checks))
    const detail = planRow?.detail ?? ''
    assert.equal(countOf(detail, '引入两次'), 1, detail)
    assert.equal(detail.includes('被两条引入声明指向同一个位置'), false, detail)
  })
})

// ── F24：来源比较前先 trim（同一份来源带首尾空白不算两条）──────────────────
//
// 第五轮复审的另一条 residual：schema（`supervisedHandoffCarryInSchema`）、发车预检
// （`preflightRequestOf`）、发车引导（`carryInOf`）都会对 `from`/`path` 去空白，只有
// 冲突判定按**原始串**比较 `from`。于是手写 `" /abs/x "` 这种 JSON 时，同一条声明
// 会被当成两条不同来源 —— 判等口径在入口之间不一致。
describe('docs/26 F24 · 来源比较前先 trim（同一份来源的两种写法不是两条声明）', () => {
  test('两条声明的 from 仅首尾空白不同、落点相同 → 视为同一条声明（去重，不报冲突）', () => {
    const verdict = carryInConflictVerdictOf([
      { taskId: 'T1', from: ' /prev/verify.mjs ', path: 'scripts/verify.mjs' },
      { taskId: 'T2', from: '/prev/verify.mjs', path: './scripts/verify.mjs' },
    ])
    assert.deepEqual(verdict.problems, [])
    assert.deepEqual(verdict.duplicateIndexes, [1], '第二条是同一条声明的另一种写法，落地时只写一次')
  })

  test('去掉空白后来源仍不同 → 仍然 conflict，且文案里不出现带首尾空白的来源', () => {
    const problems = carryInEntryConflictProblemsOf([
      { taskId: 'T1', from: ' /prev/a.mjs ', path: 'scripts/verify.mjs' },
      { taskId: 'T2', from: '/prev/b.mjs', path: 'scripts/verify.mjs' },
    ])
    assert.equal(problems.length, 1, JSON.stringify(problems))
    const message = problems[0]?.message ?? ''
    assert.ok(message.includes('/prev/a.mjs'), message)
    assert.equal(message.includes(' /prev/a.mjs '), false, message)
  })
})

// ── F25：同一任务内仅大小写不同的两个落点（F23 引入的 P1 回归）────────────────
//
// 第六轮复审实测：任务 T1 声明 `scripts/A.mjs` 与 `scripts/a.mjs` 两条引入，来源
// 不同。F23 为了消掉「任务 T1 与 T1」的自指，让冲突判定跳过**同一任务**的配对
// （同任务内的落点重复归形状校验负责）；但形状校验根本不接收 `caseInsensitive`，
// 它的 `seen` 用的是区分大小写的规范化落点。于是 macOS（APFS 默认大小写不敏感）上：
//   · 冲突判定跳过（同一任务）；
//   · 形状校验判不出（区分大小写）；
// 两道门同时放行 —— 自检 CLI 退出 0、`guard.preflight` 绿、`prepareGuardRun` 放行，
// 落地时先写 `A.mjs` 再写 `a.mjs`，在同一个文件上静默覆盖，台账留下两条互相矛盾
// 的来源/哈希。这正是 F20/F22 原本拦住的那一类。
//
// 摆放（SSOT 不变）：落点比较只有 `conflictKeyOf` 一份规则，形状校验与冲突判定
// 现在共用它；「本机是否大小写不敏感」只有 `host/card-lint` 的
// `caseInsensitiveFileSystemAt()` 一份事实（在运行目录上只读探测，探不到才退回
// 平台默认），`prepareGuardRun` 与落地入口各传一次。
describe('docs/26 F25 · 同一任务内仅大小写不同的落点跟随本机大小写语义', () => {
  /** 一张只有一个任务、两条引入声明的卡：落点由参数给，用来切换正例 / 反例。 */
  async function detailsWithTwoLandings(
    fx: Fixture,
    first: string,
    second: string,
  ): Promise<SupervisedHandoffDetails> {
    const candidate = {
      firstTask: '先读计划；把第一个任务派给子会话；不要直接写代码',
      goal: '接管两个落点仅大小写不同的脚本',
      acceptance: 'evidence/T1/done.txt 存在',
      discipline: '证据真实；不扩范围',
      tasks: [{
        id: 'T1',
        title: '接管两个脚本',
        acceptance: ['evidence/T1/done.txt 存在'],
        scope: ['evidence/T1/'],
        carryIn: [
          { from: fx.scriptRedesign, path: first },
          { from: fx.scriptVerify, path: second },
        ],
      }],
      probes: [{ taskId: 'T1', command: 'pnpm --filter apps/web run verify:web' }],
    }
    const parsed = supervisedHandoffDetailsSchema.safeParse(candidate)
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
    return parsed.success ? parsed.data : (undefined as never)
  }

  test('纯函数：大小写不敏感 → 恰好一条 duplicate（不报 conflict）；敏感 → 零问题', () => {
    const task = {
      id: 'T1',
      scope: ['evidence/T1/'],
      carryIn: [
        { from: '/prev/A.mjs', path: 'scripts/A.mjs' },
        { from: '/prev/a.mjs', path: 'scripts/a.mjs' },
      ],
    }
    // 形状校验自己也要认这个选项：同一任务内的落点重复是它**唯一**的判定，
    // 它若按区分大小写的字面量判重，这一对在 macOS 上就没有任何一道门会拦。
    const shape = carryInShapeProblemsOf(task, { caseInsensitive: true })
    assert.equal(shape.filter(problem => problem.code === 'carryIn.path.duplicate').length, 1, JSON.stringify(shape))

    const problems = cardPlanProblemsOf([task], [], { caseInsensitive: true })
    // 同一件事只报一条：冲突判定跳过同任务配对，这里不许再冒一条 conflict 出来。
    assert.equal(problems.filter(problem => problem.code === 'carryIn.path.conflict').length, 0, JSON.stringify(problems))
    const duplicates = problems.filter(problem => problem.code === 'carryIn.path.duplicate')
    assert.equal(duplicates.length, 1, JSON.stringify(problems))
    const message = duplicates[0]?.message ?? ''
    // 文案要把两行都摆出来：两个落点只差一个字母的大小写，只说「引入两次」的话，
    // 人对着卡看不出该删哪一行、也不知道本机把它们当成同一个文件。
    for (const token of ['scripts/A.mjs', 'scripts/a.mjs', '引入两次']) assert.ok(message.includes(token), message)
    assert.equal(message.includes('T1 与 T1'), false, message)

    // 反例：大小写敏感的平台（Linux）上这是两个文件，不许误判成重复。
    assert.deepEqual(cardPlanProblemsOf([task], [], { caseInsensitive: false }), [])
    // 默认行为不变：不传就是大小写敏感（浏览器侧没有 `process.platform`）。
    assert.deepEqual(cardPlanProblemsOf([task], []), [])
  })

  test('guard.preflight 与自检 CLI 跟随本机大小写语义；反例（不同落点）两处都不红', async () => {
    const fx = await fixture()
    // 正例：同一任务、仅大小写不同的同落点（本机 macOS 上是同一个文件）。
    const collision = await detailsWithTwoLandings(fx, 'apps/web/scripts/A.mjs', 'apps/web/scripts/a.mjs')
    const preflight = await preflightOn(fx, collision)
    const cli = await cliOn(fx, collision)
    // 期望值来自磁盘事实（独立的 lstat 取证），不是来自被测的探测函数。
    if (await caseInsensitiveFactsAt(fx.repo)) {
      // 计划一致性那一行必须在**出卡前**就红，而且只红这一行。
      assert.deepEqual(preflight.reds, ['tasks.plan'], JSON.stringify(preflight.checks))
      assert.ok(preflight.planRow.includes('引入两次'), preflight.planRow)
      for (const token of ['apps/web/scripts/A.mjs', 'apps/web/scripts/a.mjs']) {
        assert.ok(preflight.planRow.includes(token), preflight.planRow)
      }
      assert.equal(cli.code, 1, JSON.stringify(cli))
      assert.equal(cli.codes.filter(code => code === 'carryIn.path.duplicate').length, 1, JSON.stringify(cli.codes))
      assert.equal(cli.codes.includes('carryIn.path.conflict'), false, JSON.stringify(cli.codes))
    } else {
      // 大小写敏感平台：两个文件，两处都不许误判。
      assert.deepEqual(preflight.reds, [], JSON.stringify(preflight.checks))
      assert.equal(cli.code, 0, JSON.stringify(cli))
    }

    // 反例：不同大小写但不同落点（两个真的不同的文件）→ 不许靠恒红「通过」。
    const distinct = await detailsWithTwoLandings(fx, 'apps/web/scripts/A.mjs', 'apps/web/scripts/b.mjs')
    const okPreflight = await preflightOn(fx, distinct)
    assert.deepEqual(okPreflight.reds, [], JSON.stringify(okPreflight.checks))
    assert.equal(okPreflight.planRow, '')
    const okCli = await cliOn(fx, distinct)
    assert.equal(okCli.code, 0, JSON.stringify(okCli))
    assert.deepEqual(okCli.codes, [])
  })

  test('落地入口：同一任务仅大小写不同的两个落点 → 读字节之前拒绝且零写入', async () => {
    const root = await mkdtemp(join(tmpdir(), 'carry-f25-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const first = join(root, 'first.mjs')
    await writeFile(first, "console.log('first')\n", 'utf8')
    const second = join(root, 'second.mjs')
    await writeFile(second, "console.log('second')\n", 'utf8')
    const entries = [
      { taskId: 'T1', from: first, path: 'scripts/A.mjs' },
      { taskId: 'T1', from: second, path: 'scripts/a.mjs' },
    ] as const

    // 期望值来自磁盘事实（在这个落地目录上独立取证），不是来自被测的探测函数。
    if (await caseInsensitiveFactsAt(run)) {
      // 不传选项 = 用唯一辅助函数在 `runCwd` 上的探测结果。第一条的来源故意写成
      // 不存在的路径：
      // 拒绝理由必须是「重复」而不是「来源读不出来」—— 那才证明它在**读字节之前**
      // 就停了（否则报错会变成来源不存在，而写盘时刻表里已经有半条记录）。
      await assert.rejects(
        landCarryIn({
          runCwd: run,
          ledgerRoot: join(root, 'ledger'),
          entries: [
            { taskId: 'T1', from: join(root, 'missing.mjs'), path: 'scripts/A.mjs' },
            entries[1],
          ],
        }),
        /引入声明重复[\s\S]*引入两次/,
      )
      await assert.rejects(
        landCarryIn({ runCwd: run, ledgerRoot: join(root, 'ledger'), entries }),
        /引入声明重复[\s\S]*引入两次/,
      )
      assert.equal(existsSync(join(run, 'scripts', 'A.mjs')), false, '被拒绝的落地一个文件都不写')
      assert.equal(existsSync(join(run, 'scripts', 'a.mjs')), false, '被拒绝的落地一个文件都不写')
      assert.equal(existsSync(join(root, 'ledger')), false, '被拒绝的落地不写台账')
    }

    // 反例：显式按大小写敏感比较（Linux 语义）→ 两个落点是两个文件，两条都能落地。
    const landed = await landCarryIn({
      runCwd: run,
      ledgerRoot: join(root, 'ledger'),
      entries,
      caseInsensitive: false,
    })
    assert.deepEqual(landed.landed, ['scripts/A.mjs', 'scripts/a.mjs'])
  })

  test('发车引导：同一任务仅大小写不同的两个落点 → 建运行目录之前拒绝', async () => {
    const fx = await fixture()
    const options = {
      goal: '接管两个落点仅大小写不同的脚本',
      acceptance: 'evidence/T1/done.txt 存在',
      discipline: '证据真实；不扩范围',
      tasks: handoffTaskTableOf([{
        id: 'T1',
        title: '接管两个脚本',
        acceptance: ['evidence/T1/done.txt 存在'],
        scope: ['evidence/T1/'],
      }]),
      carryIn: [
        { taskId: 'T1', from: fx.scriptRedesign, path: 'apps/web/scripts/A.mjs' },
        { taskId: 'T1', from: fx.scriptVerify, path: 'apps/web/scripts/a.mjs' },
      ],
      // 不建工作树：这里要证的是「发车前那道门」，落地入口另有自己的用例。
      worktree: false,
      dshHome: fx.home,
      storageMode: 'plugin-data' as const,
    }
    // 期望值来自磁盘事实（在发起检出上独立取证），不是来自被测的探测函数。
    if (await caseInsensitiveFactsAt(fx.repo)) {
      await assert.rejects(prepareGuardRun(fx.repo, options), /carryIn is invalid[\s\S]*引入两次/)
      // 零写入：被拒绝的发车连运行目录都不建。
      const written = existsSync(fx.home) ? await readdir(fx.home) : []
      assert.deepEqual(written, [], '被拒绝的发车不写运行目录')
      return
    }
    // 反例（大小写敏感平台）：两个落点是两个文件，发车引导不许因此拦人。
    const prepared = await prepareGuardRun(fx.repo, options)
    const state = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as {
      tasks: { id: string; scope: string[] }[]
    }
    const t1 = state.tasks.find(task => task.id === 'T1')
    assert.ok(t1 !== undefined)
    for (const landed of ['apps/web/scripts/A.mjs', 'apps/web/scripts/a.mjs']) {
      assert.ok(t1.scope.includes(landed), JSON.stringify(t1.scope))
    }
  })

  test('回归：跨任务同落点异源仍只报一条 conflict；同任务 a 与 a/b 仍只报一条祖先冲突', () => {
    const crossTask = cardPlanProblemsOf([
      { id: 'T1', scope: ['evidence/T1/'], carryIn: [{ from: '/prev/a.mjs', path: 'scripts/shared.mjs' }] },
      {
        id: 'T2',
        scope: ['evidence/T2/'],
        dependsOn: ['T1'],
        carryIn: [{ from: '/prev/b.mjs', path: 'scripts/shared.mjs' }],
      },
    ], [], { caseInsensitive: true })
    assert.equal(crossTask.filter(problem => problem.code === 'carryIn.path.conflict').length, 1, JSON.stringify(crossTask))
    assert.equal(crossTask.filter(problem => problem.code === 'carryIn.path.duplicate').length, 0, JSON.stringify(crossTask))

    const ancestors = cardPlanProblemsOf([{
      id: 'T1',
      scope: ['evidence/T1/'],
      carryIn: [
        { from: '/prev/a.mjs', path: 'scripts/a.mjs' },
        { from: '/prev/b.mjs', path: 'scripts/a.mjs/b.mjs' },
      ],
    }], [], { caseInsensitive: true })
    // 祖先是落地会半途失败，不是重复行：跳过同任务配对时它必须仍然被报。
    const ancestorConflicts = ancestors.filter(problem => problem.code === 'carryIn.path.conflict')
    assert.equal(ancestorConflicts.length, 1, JSON.stringify(ancestors))
    assert.ok((ancestorConflicts[0]?.message ?? '').includes('互为祖先目录'), ancestorConflicts[0]?.message)
    assert.equal(ancestors.filter(problem => problem.code === 'carryIn.path.duplicate').length, 0, JSON.stringify(ancestors))
  })
})

// ── F25b：手改 carry-in.json 的首尾空白 ─────────────────────────────────────
//
// 第五轮复审的残余：手改的 `carry-in.json` 里 `from` 带首尾空白时，冲突判定已经
// `.trim()`、`sourceBytesOf` 却按原样读，于是真实存在的绝对来源被报成「不是绝对
// 路径」。不改变任何安全判定（不做 trim 也不会越过安全边界），只是让错误说人话。
describe('docs/26 F25b · 手改 carry-in.json 的 from/path 按写入侧口径去空白', () => {
  /** 手写一份 `carry-in.json`（模拟人直接改台账里的计划），返回台账目录。 */
  async function handwrittenPlan(root: string, entry: Record<string, unknown>): Promise<string> {
    const ledger = join(root, 'ledger')
    await mkdir(ledger, { recursive: true })
    await writeFile(
      join(ledger, 'carry-in.json'),
      JSON.stringify({ version: 1, at: 0, landed: false, entries: [entry] }, null, 2),
      'utf8',
    )
    return ledger
  }

  test('from/path/taskId 带首尾空白 → 读入即去空白，按真实路径落地', async () => {
    const root = await mkdtemp(join(tmpdir(), 'carry-f25b-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const source = join(root, 'source.mjs')
    await writeFile(source, "console.log('trimmed')\n", 'utf8')
    const ledger = await handwrittenPlan(root, { taskId: ' T1 ', from: ` ${source} `, path: ' scripts/landed.mjs ' })

    const plan = await readCarryInPlan(ledger)
    assert.ok(plan !== null)
    // 读入就按**写入侧**同一口径（`.trim()` + `normalizeScopePath`）：否则同一份
    // 计划在冲突判定里是 `/abs/x`、在落地时是 ` /abs/x `，两个入口说两句话。
    assert.deepEqual(plan.entries, [{ taskId: 'T1', from: source, path: 'scripts/landed.mjs' }])

    const landed = await landCarryIn({ runCwd: run, ledgerRoot: ledger, entries: plan.entries })
    assert.deepEqual(landed.landed, ['scripts/landed.mjs'])
    assert.equal(await readFile(join(run, 'scripts', 'landed.mjs'), 'utf8'), "console.log('trimmed')\n")
    // 台账里记下的也是去空白后的那条绝对路径，不是人排版时留下的空格。
    const record = JSON.parse(await readFile(join(ledger, 'carry-in.json'), 'utf8')) as {
      entries: { from: string; path: string }[]
    }
    assert.equal(record.entries[0]?.from, source)
    assert.equal(record.entries[0]?.path, 'scripts/landed.mjs')
  })

  test('反例：from 全是空白 → 明确拒绝（不许静默通过）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'carry-f25b-empty-'))
    roots.push(root)
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const ledger = await handwrittenPlan(root, { taskId: 'T1', from: '   ', path: 'scripts/x.mjs' })

    const plan = await readCarryInPlan(ledger)
    assert.ok(plan !== null)
    // 去空白后是一个空串，不是一条“看起来有来源”的声明。
    assert.equal(plan.entries[0]?.from, '')
    await assert.rejects(landCarryIn({ runCwd: run, ledgerRoot: ledger, entries: plan.entries }), /来源「」/)
    assert.equal(existsSync(join(run, 'scripts')), false, '被拒绝的落地一个文件都不写')
  })
})

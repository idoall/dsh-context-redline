import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { evidenceDirsOf, evidenceRootFilesOf, renderNavigation } from '../../src/host/goal-supervisor/anchor'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { acceptancePathsOf, auditTask } from '../../src/host/goal-supervisor/loop'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type ProbeDef } from '../../src/host/goal-supervisor/schema'
import { acceptanceScopeProblemsOf } from '../../src/shared/redline-card-plan'

/**
 * R11-a / R11-b / R14-A 的判定表（oracle）。
 *
 * 每一行的期望值都来自需求原话，测试只读这张表，绝不从实现反推：
 *
 * R11-a 验收里写成裸文件名也要查（`acceptancePathsOf`）
 *   T1 「报告落在 evidence/t1/report.json」→ 仍然查（现有行为不变）。
 *   T2 「产出 report.md」（裸文件名，带已知扩展名）→ 也查，按 runRoot 优先、再按 cwd 解析；缺文件判红。
 *   T3 「只读参考 docs/y.md」→ 仍然查存在性（与改前逐字一致；lead 改判，仅作回归守卫）。
 *     读法：「只读参考」是**写域**的豁免，不是「不要求存在」的豁免。R11 只许放宽裸文件名，
 *     不许把这条查存在性丢掉 —— 那是把本该红的卡变绿，方向反了。
 *   T4 「禁止修改 src/z.ts」→ 仍然查存在性（与改前逐字一致；仅作回归守卫）。
 *   T5 散文里的 `v1.2.3`、`1.5x` 这类 → 不当路径。
 *   T6 删除类条目（「删除 docs/x.md」）→ 不查（现有 ACCEPTANCE_REMOVAL 豁免保留）。
 *   另加一行「白名单外扩展名」（`report.log`）→ 不查：裸文件名放宽只认白名单，不做「有点就算路径」。
 *   B4 「用 Node.js 实现导出」→ 不是路径（返回 []），也不许判红：`.js` 故意不在白名单里
 *     （Node.js / Vue.js / Next.js / Three.js 是名字，不是文件）。
 *   B5 「产出 report.md」→ 仍是路径（回归：别把 T2 的裸文件名支持改没）。
 *
 * R11-b 「非空」要真的非空（`nonEmptyFile`）
 *   S1 只有空白字符（` \n\t`）→ 红。
 *   S2 有一个非空白字符 → 绿。
 *   S3 不存在 / 是目录 / 读不动 → 红（沿用现有）。
 *
 * R14-A 卡被改动时不再白跑探针（只止血，不动 status 语义）
 *   F1 冻结卡不一致（含探针种子不一致）→ 本轮不启动任何探针进程，直接产出与现在完全相同的打回
 *      （同一个 reason、missing=[]、humanOnly=true），台账除这条打回外不写探针结果、不写 evidence。
 *   F2 卡没被改 → 行为逐字不变（探针照跑、结果照写）。
 *   F3 老台账没有 taskTable / probeSeed → 视为一致（沿用 frozenCardOk 现有语义），不误判。
 *
 * F1/F2 用「探针去写哨兵文件」做可观察断言：判的是探针进程有没有真的启动，
 * 不是函数返回了什么。
 */

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A real repository: task acceptance commits and tags, so git must work. */
async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'r11-r14-'))
  roots.push(root)
  await run('git', ['init', '-q'], { cwd: root })
  await run('git', ['config', 'user.email', 'guard@test'], { cwd: root })
  await run('git', ['config', 'user.name', 'guard'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-qm', 'base'], { cwd: root })
  return root
}

const PASSING_PROBE = { kind: 'command', cmd: 'sh', args: ['-c', 'exit 0'] } as const

async function prepared(
  cwd: string,
  overrides: Record<string, unknown> = {},
): Promise<{ runId: string; store: GuardStore }> {
  const result = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    ...overrides,
  } as never)
  return { runId: result.runId, store: new GuardStore(result.root) }
}

function deps(cwd: string, runId: string, store: GuardStore) {
  return {
    ctx: { get: () => undefined } as never,
    agent: { id: 'r11-r14', model: { current: () => ({ provider: 'p', model: 'm' }) } },
    cwd,
    runId,
    store,
  }
}

async function stateOf(store: GuardStore): Promise<GuardState> {
  const state = await store.readState()
  assert.ok(state !== null, 'the ledger must exist after an audit')
  return state
}

async function eventsOf(store: GuardStore): Promise<{ type: string }[]> {
  try {
    const raw = await readFile(store.eventsPath, 'utf8')
    return raw.trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as { type: string })
  } catch {
    return []
  }
}

/**
 * 一条「跑过就会留下痕迹」的探针：命令自己写哨兵文件。
 *
 * 断言哨兵在不在，等于断言这一步有没有真的启动过进程 —— 只断言返回值的话，
 * 「跑了探针再丢掉结果」和「根本没跑」看起来一模一样。
 */
function sentinelProbe(taskId: string, sentinel: string): ProbeDef {
  return {
    id: 'P1',
    taskId,
    weight: 'light',
    enabled: true,
    spec: {
      kind: 'command',
      cmd: process.execPath,
      args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ran")', sentinel],
    },
  }
}

async function sentinelDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'r14-sentinel-'))
  roots.push(dir)
  return join(dir, 'ran')
}

function taskOf(state: GuardState | null) {
  return state?.tasks.find(item => item.id === 'T1')
}

describe('R11-a · 验收里点名了哪些文件', () => {
  test('T1 带目录的证据路径仍然查，缺文件判红（对照）', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 落盘 | 报告落在 evidence/t1/report.json | src/**,evidence/**',
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')

    assert.deepEqual(acceptancePathsOf('报告落在 evidence/t1/report.json'), ['evidence/t1/report.json'])
    const after = await auditTask(deps(cwd, runId, store), 'T1')
    const task = taskOf(after)
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /证据文件缺失/)
    assert.deepEqual(task?.lastAcceptance?.missing, ['evidence/t1/report.json'])
  })

  test('T2 裸文件名也查：缺文件判红，存在则绿（cwd 与运行目录都认）', async () => {
    // 判定表 T2：裸文件名（已知扩展名）也查，按 runRoot 优先、再按 cwd 解析。
    assert.deepEqual(acceptancePathsOf('产出 report.md'), ['report.md'])

    // 缺文件 → 红。
    const missingCwd = await repo()
    const missing = await prepared(missingCwd, { tasks: 'T1 | 落盘 | 产出 report.md | src/**' })
    await mkdir(join(missingCwd, 'src'), { recursive: true })
    await writeFile(join(missingCwd, 'src', 'a.ts'), 'a\n')
    const missingTask = taskOf(await auditTask(deps(missingCwd, missing.runId, missing.store), 'T1'))
    assert.notEqual(missingTask?.status, 'DONE', '写到裸文件名验的是产出，缺文件不许静默通过')
    assert.equal(missingTask?.lastAcceptance?.passed, false)
    assert.match(String(missingTask?.lastAcceptance?.reason), /证据文件缺失/)
    assert.deepEqual(missingTask?.lastAcceptance?.missing, ['report.md'])

    // 仓库根目录（cwd）有它 → 绿。
    const cwdCwd = await repo()
    // 仓库根目录里的 report.md 也是这次任务的写域：不然它会先按「越界改动」判红，
    // 测不到「裸文件名被认作产出」这一条。
    const atCwd = await prepared(cwdCwd, { tasks: 'T1 | 落盘 | 产出 report.md | src/**,report.md' })
    await mkdir(join(cwdCwd, 'src'), { recursive: true })
    await writeFile(join(cwdCwd, 'src', 'a.ts'), 'a\n')
    await writeFile(join(cwdCwd, 'report.md'), '产出说明\n')
    const cwdTask = taskOf(await auditTask(deps(cwdCwd, atCwd.runId, atCwd.store), 'T1'))
    assert.equal(cwdTask?.status, 'DONE', `cwd 里的 report.md 应当被认作产出：${String(cwdTask?.lastAcceptance?.reason)}`)

    // 运行目录（runRoot 优先）有它 → 绿。
    const runCwd = await repo()
    const atRun = await prepared(runCwd, { tasks: 'T1 | 落盘 | 产出 report.md | src/**' })
    await mkdir(join(runCwd, 'src'), { recursive: true })
    await writeFile(join(runCwd, 'src', 'a.ts'), 'a\n')
    await writeFile(join(atRun.store.root, 'report.md'), '运行目录里的产出说明\n')
    const runTask = taskOf(await auditTask(deps(runCwd, atRun.runId, atRun.store), 'T1'))
    assert.equal(runTask?.status, 'DONE', `运行目录里的 report.md 应当被认作产出：${String(runTask?.lastAcceptance?.reason)}`)

    // 候选顺序是「运行目录 → 工作区根目录」（判定表 T2）。注意它对判定结果**不可观测**：
    // 这一项是「任一候选非空即通过」，两种顺序的结论逐字相同，所以不在这里编一条
    // 「先看运行目录」的断言 —— 那种断言改回去也不会红，是装饰不是守卫。
  })

  test('T3 只读参考仍然查存在性（与改前逐字一致；仅作回归守卫）', async () => {
    // 最终口径：「只读参考」豁免的是**写域**（不要求进 scope），不是存在性。这条路径
    // 今天就在查，改后逐字不变 —— 断言把它钉住，免得下一次「放宽」把它悄悄丢掉。
    assert.deepEqual(acceptancePathsOf('只读参考 docs/y.md'), ['docs/y.md'])
    // 反例：两个从句各查各的，谁都不连坐谁。
    assert.deepEqual(acceptancePathsOf('产出 report.md，只读参考 docs/y.md'), ['report.md', 'docs/y.md'])

    // 缺文件 → 红（沿用改前行为）。
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 落盘 | 只读参考 docs/y.md | src/**' })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    const missing = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(missing?.lastAcceptance?.passed, false, '只读参考点名的路径本来就在查存在性')
    assert.deepEqual(missing?.lastAcceptance?.missing, ['docs/y.md'])

    // 它存在且非空 → 绿：这不是一条「永远红」的假守卫。
    const okCwd = await repo()
    const ok = await prepared(okCwd, { tasks: 'T1 | 落盘 | 只读参考 docs/y.md | src/**,docs/**' })
    await mkdir(join(okCwd, 'src'), { recursive: true })
    await mkdir(join(okCwd, 'docs'), { recursive: true })
    await writeFile(join(okCwd, 'src', 'a.ts'), 'a\n')
    await writeFile(join(okCwd, 'docs', 'y.md'), '参考内容\n')
    const green = taskOf(await auditTask(deps(okCwd, ok.runId, ok.store), 'T1'))
    assert.equal(green?.status, 'DONE', `这条守卫只有在「查存在性」时才会绿：${String(green?.lastAcceptance?.reason)}`)
  })

  test('T4 禁止修改仍然查存在性（与改前逐字一致；仅作回归守卫）', async () => {
    // 最终口径：「禁止修改 X」是约束，但它点名的路径今天就在查存在性；改后逐字不变。
    // 真实运行里 X 通常本来就在仓库里（那正是「不许动它」的前提），所以这条是绿路径。
    assert.deepEqual(acceptancePathsOf('禁止修改 src/z.ts'), ['src/z.ts'])
    // 反例：约束不许连坐同一句话里真要改的路径 —— 两条都要查。
    assert.deepEqual(acceptancePathsOf('修改 src/a.ts，禁止修改 src/z.ts'), ['src/a.ts', 'src/z.ts'])

    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 落盘 | 禁止修改 src/z.ts | src/**' })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    const missing = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(missing?.lastAcceptance?.passed, false, '禁止修改点名的路径本来就在查存在性')
    assert.deepEqual(missing?.lastAcceptance?.missing, ['src/z.ts'])

    // 它本来就在（非空）→ 绿：与改前逐字一致，不误伤。
    const okCwd = await repo()
    const ok = await prepared(okCwd, { tasks: 'T1 | 落盘 | 禁止修改 src/z.ts | src/**' })
    await mkdir(join(okCwd, 'src'), { recursive: true })
    await writeFile(join(okCwd, 'src', 'a.ts'), 'a\n')
    await writeFile(join(okCwd, 'src', 'z.ts'), '不许动的既有文件\n')
    const green = taskOf(await auditTask(deps(okCwd, ok.runId, ok.store), 'T1'))
    assert.equal(green?.status, 'DONE', `禁止修改的既有文件在仓库里：不许误伤：${String(green?.lastAcceptance?.reason)}`)
  })

  test('T5 散文里的版本号与比例不是路径', () => {
    assert.deepEqual(acceptancePathsOf('发布 v1.2.3，性能提升 1.5x'), [])
    assert.deepEqual(acceptancePathsOf('对照 v0.10.0 与 2.0 的差异'), [])
  })

  test('T6 删除类条目不查（现有豁免保留）', () => {
    assert.deepEqual(acceptancePathsOf('删除 docs/x.md'), [])
    assert.deepEqual(acceptancePathsOf('remove tools/x.sh'), [])
  })

  test('反例：白名单外的扩展名不当产出（不做「有点就算路径」）', () => {
    assert.deepEqual(acceptancePathsOf('产出 report.log'), [])
    assert.deepEqual(acceptancePathsOf('产出 notes.bin'), [])
    // 已知扩展名的裸文件名才是产出（对照上一条）。
    assert.deepEqual(acceptancePathsOf('产出 report.json'), ['report.json'])
  })

  test('B4 「用 Node.js 实现导出」不是路径，也不许判红', async () => {
    // `.js` 故意不在裸文件名白名单里：Node.js / Vue.js / Next.js / Three.js 是产品名字，
    // 不是要产出的文件；把它们当文件会造出一条永远补不上的打回。
    assert.deepEqual(acceptancePathsOf('用 Node.js 实现导出'), [])
    assert.deepEqual(acceptancePathsOf('用 Vue.js 与 Next.js 重写页面'), [])

    // 端到端：这句话的验收不许因此判红。
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 落盘 | 用 Node.js 实现导出 | src/**' })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    const task = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(task?.status, 'DONE', `Node.js 是名字，不是要产出的文件：${String(task?.lastAcceptance?.reason)}`)
  })

  test('B5 「产出 report.md」仍是路径（回归：别把 T2 改没）', () => {
    assert.deepEqual(acceptancePathsOf('产出 report.md'), ['report.md'])
    // 这次只拿掉 `.js`，其余白名单扩展名不受影响。
    assert.deepEqual(acceptancePathsOf('产出 report.mjs'), ['report.mjs'])
    assert.deepEqual(acceptancePathsOf('产出 report.yaml'), ['report.yaml'])
  })
})

describe('R11-b · 证据文件「非空」要真的非空', () => {
  async function evidenceRun(body: string | null): Promise<ReturnType<typeof taskOf>> {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 落盘 | src/report.md 存在 | src/**' })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    if (body !== null) await writeFile(join(cwd, 'src', 'report.md'), body)
    return taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
  }

  test('S1 只装了空白字符的文件判红', async () => {
    const task = await evidenceRun(' \n\t\n  \n')
    assert.equal(task?.lastAcceptance?.passed, false, '只有空白的文件不是证据')
    assert.match(String(task?.lastAcceptance?.reason), /证据文件缺失/)
    assert.deepEqual(task?.lastAcceptance?.missing, ['src/report.md'])
  })

  test('S2 有一个非空白字符就判绿（反例：不许误伤真证据）', async () => {
    const task = await evidenceRun('ok\n')
    assert.equal(task?.status, 'DONE', `一个非空白字符就是非空：${String(task?.lastAcceptance?.reason)}`)
    assert.equal(task?.lastAcceptance?.passed, true)
  })

  test('S3 目录 / 不存在判红（沿用现有）', async () => {
    const missing = await evidenceRun(null)
    assert.equal(missing?.lastAcceptance?.passed, false)
    assert.deepEqual(missing?.lastAcceptance?.missing, ['src/report.md'])

    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 落盘 | src/report.md 存在 | src/**' })
    await mkdir(join(cwd, 'src', 'report.md'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    const dirTask = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(dirTask?.lastAcceptance?.passed, false, '目录不是文件，更不是证据')
    assert.deepEqual(dirTask?.lastAcceptance?.missing, ['src/report.md'])
  })
})

describe('R14-A · 冻结卡被改动时不再白跑探针', () => {
  test('F1 卡被手改：不启动任何探针进程，打回与原来逐字相同', async () => {
    const cwd = await repo()
    const sentinel = await sentinelDir()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: [sentinelProbe('T1', sentinel)],
    })
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const stored = await stateOf(store)
    // 冻结卡是 goal/acceptance/discipline + 任务表原文哈希；手改 goal 必须被认出。
    await writeFile(join(store.root, 'tasks.json'), JSON.stringify({ ...stored, goal: '被篡改的目标' }, null, 2), 'utf8')

    const after = await auditTask(deps(cwd, runId, store), 'T1')
    assert.equal(existsSync(sentinel), false, '冻结卡不一致时这一轮不许启动任何探针进程')
    const task = taskOf(after)
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /冻结目标卡哈希已变/)
    assert.match(String(task?.lastAcceptance?.reason), /冻结卡被改动，这条任务按卡无法通过验收/)
    assert.deepEqual(task?.lastAcceptance?.missing, [], '冻结卡不是「还差这一项」')
    assert.equal(task?.lastAcceptance?.humanOnly, true)
    // 台账除这条打回外不写探针结果、不写 evidence。
    assert.equal(Object.hasOwn(task?.probeResults ?? {}, 'P1'), false, '没跑过的探针不许留下结果')
    assert.deepEqual(task?.evidence, [])
    // 「没有 probe.run」只有在**确实读到了这一轮的事件**时才成立：`eventsOf` 读不到文件
    // 会返回 `[]`，直接断言「不含 probe.run」在事件路径改名、写失败时恒为真（评审 P3）。
    // 所以先证明这条打回真的记了一笔，再证明这一笔里没有探针。
    const events = await eventsOf(store)
    assert.equal(
      events.some(event => event.type === 'acceptance.rejected'), true,
      '这一轮必须留下一条打回事件：否则下面的「没有 probe.run」是在空集上恒真',
    )
    assert.equal(events.some(event => event.type === 'probe.run'), false, '台账里不许有探针结果事件')
    const evidenceDir = join(store.root, 'tasks', 'T1', 'evidence')
    const written = existsSync(evidenceDir) ? await readdir(evidenceDir) : []
    assert.deepEqual(written, [], '没跑探针就不许写探针证据文件')
    // 打回本身还是要记账的：这不是「跳过」，是「直接判红」。
    assert.equal(task?.attempts.length, 1)
  })

  test('F1 探针文件被手改：同样不启动探针进程', async () => {
    const cwd = await repo()
    const sentinel = await sentinelDir()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: [sentinelProbe('T1', sentinel)],
    })
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const probePath = join(store.root, 'probes', 'T1.json')
    const file = JSON.parse(await readFile(probePath, 'utf8')) as { probes: ProbeDef[] }
    await writeFile(probePath, JSON.stringify({
      ...file,
      probes: [{ ...file.probes[0]!, spec: { kind: 'file_exists', path: 'b.ts' } }],
    }, null, 2), 'utf8')

    const after = await auditTask(deps(cwd, runId, store), 'T1')
    assert.equal(existsSync(sentinel), false, '探针定义与冻结卡不一致时这一轮不许启动任何探针进程')
    const task = taskOf(after)
    assert.match(String(task?.lastAcceptance?.reason), /探针定义与冻结卡不一致/)
    assert.deepEqual(task?.lastAcceptance?.missing, [])
    assert.equal(task?.lastAcceptance?.humanOnly, true)
    assert.equal(Object.hasOwn(task?.probeResults ?? {}, 'P1'), false)
    const events = await eventsOf(store)
    assert.equal(
      events.some(event => event.type === 'acceptance.rejected'), true,
      '这一轮必须留下一条打回事件：否则下面的「没有 probe.run」是在空集上恒真',
    )
    assert.equal(events.some(event => event.type === 'probe.run'), false)
  })

  test('F2 卡没被改：探针照跑、结果照写（对照）', async () => {
    const cwd = await repo()
    const sentinel = await sentinelDir()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: [sentinelProbe('T1', sentinel)],
    })
    await writeFile(join(cwd, 'a.ts'), 'ok')

    const after = await auditTask(deps(cwd, runId, store), 'T1')
    assert.equal(existsSync(sentinel), true, '卡没被改时探针必须照跑')
    const task = taskOf(after)
    assert.equal(task?.status, 'DONE', `卡没被改时行为必须逐字不变：${String(task?.lastAcceptance?.reason)}`)
    assert.equal(task?.probeResults.P1?.result, 'pass', '探针结果照写进台账')
    assert.equal((await eventsOf(store)).some(event => event.type === 'probe.run'), true)
  })

  test('F3 老台账没有 taskTable / probeSeed：视为一致，不误判', async () => {
    const cwd = await repo()
    const sentinel = await sentinelDir()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: [sentinelProbe('T1', sentinel)],
    })
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const stored = await stateOf(store)
    const legacy: Record<string, unknown> = { ...stored }
    // 这次改动之前写下的台账：既没有任务表原文，也没有冻结的探针定义。
    delete legacy.taskTable
    delete legacy.probeSeed
    await writeFile(join(store.root, 'tasks.json'), JSON.stringify(legacy, null, 2), 'utf8')

    const after = await auditTask(deps(cwd, runId, store), 'T1')
    assert.equal(existsSync(sentinel), true, '老台账不许被当成「卡被改」，探针要照跑')
    const task = taskOf(after)
    assert.equal(task?.status, 'DONE', `老台账没有冻结种子：${String(task?.lastAcceptance?.reason)}`)
    assert.equal(task?.lastAcceptance?.reason, '确定性检查全部通过')
  })
})

/* ------------------------------------------------------------------------- *
 * 评审修复（review-r11r14）：W1 / W2 / W3
 * ------------------------------------------------------------------------- */

/** 一条只有渲染意义的最小任务（导航只读任务本身，不读运行状态）。 */
function navTask(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1',
    title: '落盘',
    status: 'IN_PROGRESS',
    scope: ['src/**'],
    dependsOn: [],
    acceptance: ['文件存在'],
    probes: [],
    requiredProbes: [],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
    ...overrides,
  }
}

/** 一条只有渲染意义的最小台账。 */
function navState(task: GuardTask): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261211-nav',
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    goalHash: '0'.repeat(32),
    tasks: [task],
    activeTaskIds: [task.id],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  }
}

/**
 * W1：提前闸门（冻结卡被改动 / 探针文件读不到 / 形状坏）那一轮**不得**自动扩域。
 *
 * 触发前提是评审 P1-1 的三段证据同时成立：上一轮探针已全绿（台账里留着 `pass`）、
 * 本轮没跑探针、越界集合非空。 `results` 会回退到台账旧结论，所以 G2 的 `probesAllPass`
 * 仍为真 —— 不加前置条件的话，一条「本轮无法判定、只能由发车人处理」的轮次会改掉
 * 运行台账里唯一的真相源（写域）。
 */
describe('评审修复 · W1 提前闸门那一轮不得自动扩域（G2）', () => {
  /** 基线：既有单测在基线提交里（G2 只认既存文件）。 */
  async function specRepo(): Promise<string> {
    const root = await repo()
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'tests', 'existing.spec.ts'), '// base\n')
    await run('git', ['add', '.'], { cwd: root })
    await run('git', ['commit', '-qm', 'base spec'], { cwd: root })
    return root
  }

  /**
   * 第一轮：探针绿、但被**别的理由**（证据文件缺失）打回。
   *
   * 这一轮结束后台账里留着 `probeResults.P1.result === 'pass'`，正是 P1-1 的触发前提：
   * 下一轮即使一条探针都不跑，`probesAllPass` 也会由这条旧结论凑成 true。
   */
  async function greenProbeRound(cwd: string): Promise<{ runId: string; store: GuardStore }> {
    const preparedRun = await prepared(cwd, {
      tasks: 'T1 | 一 | report.md 存在且非空 | src/**',
      enforcement: 'enforce',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    const first = taskOf(await auditTask(deps(cwd, preparedRun.runId, preparedRun.store), 'T1'))
    assert.equal(first?.probeResults.P1?.result, 'pass', '第一轮探针必须真的绿过：这是 P1-1 的前提')
    assert.equal(first?.lastAcceptance?.passed, false, '第一轮必须被别的理由（缺证据文件）打回')
    return preparedRun
  }

  test('W1a 上一轮探针已全绿 → 改卡 → 越界碰既有单测：不许 scope.auto_approved、scope 不变、无审批文件', async () => {
    const cwd = await specRepo()
    const { runId, store } = await greenProbeRound(cwd)
    // 发车人改了卡（goal 被手改）：这一轮只能判「按卡无法通过」，交回发车人。
    const stored = await stateOf(store)
    await writeFile(join(store.root, 'tasks.json'), JSON.stringify({ ...stored, goal: '被篡改的目标' }, null, 2), 'utf8')
    // 子会话这一轮又碰了 tests/ 下的既有单测：越界集合非空，G2 的两个前提都满足了。
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// adapted\n')

    const task = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(task?.lastAcceptance?.humanOnly, true, '卡被改动的一轮只能交回发车人')
    assert.match(String(task?.lastAcceptance?.reason), /冻结目标卡哈希已变/)
    assert.deepEqual(task?.scope, ['src/**'], '本轮无法判定，不许改运行台账里的写域')
    assert.equal(task?.autoScopeApprovedCount ?? 0, 0, '不许记一次自动放行')
    const events = await eventsOf(store)
    assert.equal(events.some(event => event.type === 'scope.auto_approved'), false, '不许记 scope.auto_approved')
    assert.ok(!existsSync(join(store.root, 'requests', 'scope-auto-T1-1.json')), '不许写出审批文件')
  })

  test('W1b 同样条件但卡没被改：仍然自动扩域（反例：现有行为不许被一起改掉）', async () => {
    const cwd = await specRepo()
    const { runId, store } = await greenProbeRound(cwd)
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// adapted\n')

    const task = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.deepEqual(task?.scope, ['src/**', 'tests/existing.spec.ts'], '卡没被改 → G2 照旧放行')
    assert.equal(task?.autoScopeApprovedCount, 1)
    assert.ok(existsSync(join(store.root, 'requests', 'scope-auto-T1-1.json')), '审批文件照写')
    assert.equal(
      (await eventsOf(store)).some(event => event.type === 'scope.auto_approved'), true,
      'scope.auto_approved 照记',
    )
  })
})

/**
 * W2：「什么算验收点名的文件」只有一个读者。
 *
 * 三个读者过去各写一套（审计白名单不含 .js / 导航另一条正则含 .js / 卡片预检只认带目录），
 * 于是同一句话在三个地方有三条结论。现在三处都调 `shared/redline-acceptance-paths`。
 */
describe('评审修复 · W2 验收点名的文件只有一个读者', () => {
  test('W2a 「用 Node.js 实现导出」：审计不当路径，导航也不许印出「仓库根目录（Node.js）」', () => {
    assert.deepEqual(acceptancePathsOf('用 Node.js 实现导出'), [])
    const task = navTask({ acceptance: ['用 Node.js 实现导出'] })
    assert.deepEqual(evidenceRootFilesOf(task), [], '导航与审计同一张白名单：.js 不是产出')
    assert.deepEqual(evidenceDirsOf(task), [])
    const text = renderNavigation(navState(task), 'switch')
    // 注意：导航会**照抄**验收原文（「本任务验收：用 Node.js 实现导出」），所以这里不能
    // 断言全文里没有 `Node.js` —— 要钉的是「没人叫它去仓库根目录造那个文件」。
    assert.doesNotMatch(text, /仓库根目录/, `导航不许叫子会话去仓库根目录造 Node.js：${text}`)
    assert.doesNotMatch(text, /写到.*Node\.js/, `导航不许把产品名当成要产出的文件：${text}`)
    assert.match(text, /验收没有点名任何文件/)
  })

  test('W2b 「产出 report.md」：审计与导航都认', () => {
    assert.deepEqual(acceptancePathsOf('产出 report.md'), ['report.md'])
    const task = navTask({ acceptance: ['产出 report.md'] })
    assert.deepEqual(evidenceRootFilesOf(task), ['report.md'])
    assert.deepEqual(evidenceDirsOf(task), [''])
    assert.match(renderNavigation(navState(task), 'switch'), /仓库根目录（report\.md）/)
  })

  test('W2c 验收点名 report.md 而写域是 src/**：出卡前就判红（不留执行期死锁）', async () => {
    // 卡片预检这一层：同一条判据（`acceptanceScopeProblemsOf`）在自检 CLI、卡片预检、
    // 发车预检三个入口共用，所以这里判红等于三处都判红。
    const reds = acceptanceScopeProblemsOf([{ id: 'T1', acceptance: ['产出 report.md'], scope: ['src/**'] }])
    assert.equal(reds.some(problem => problem.code === 'acceptance.outside-scope'), true, JSON.stringify(reds))
    assert.match(reds[0]?.message ?? '', /report\.md/)
    // 反例：写域里就写了它 → 不判红（这条规则不是「凡点名必红」）。
    assert.deepEqual(acceptanceScopeProblemsOf([{ id: 'T1', acceptance: ['产出 report.md'], scope: ['report.md'] }]), [])

    // 执行期的死锁长什么样（这正是出卡前必须判红的理由）：不写 → 缺证据；写了 → 越界。
    const missingCwd = await repo()
    const missing = await prepared(missingCwd, { tasks: 'T1 | 落盘 | 产出 report.md | src/**' })
    await mkdir(join(missingCwd, 'src'), { recursive: true })
    await writeFile(join(missingCwd, 'src', 'a.ts'), 'a\n')
    const notWritten = taskOf(await auditTask(deps(missingCwd, missing.runId, missing.store), 'T1'))
    assert.match(String(notWritten?.lastAcceptance?.reason), /证据文件缺失/)

    const writtenCwd = await repo()
    const written = await prepared(writtenCwd, { tasks: 'T1 | 落盘 | 产出 report.md | src/**' })
    await mkdir(join(writtenCwd, 'src'), { recursive: true })
    await writeFile(join(writtenCwd, 'src', 'a.ts'), 'a\n')
    await writeFile(join(writtenCwd, 'report.md'), '产出说明\n')
    const wrote = taskOf(await auditTask(deps(writtenCwd, written.runId, written.store), 'T1'))
    assert.match(String(wrote?.lastAcceptance?.reason), /不在本任务 scope 内/)
  })
})

/** W3：两处小账（死分支已删 / F1 的弱断言已改成能真失败）。 */
describe('评审修复 · W3 两处小账', () => {
  test('W3-1 验收永远声明不了绝对路径（绝对路径分支因此被删）', () => {
    // 两条正则都以 `[\w.@%+-]` 开头，返回的 token 不可能以 `/` 开头 —— 这是执行期
    // 「绝对路径候选」分支被删掉的依据，不是一条新的产品行为。
    assert.deepEqual(acceptancePathsOf('/etc/passwd'), [])
    assert.deepEqual(acceptancePathsOf('/etc/x.ts'), [])
    assert.deepEqual(acceptancePathsOf('/tmp/evidence/report.md'), [])
  })

  test('W3-2 F1 的「没有 probe.run」不再空转：先证这一轮确实记了一条打回', async () => {
    // 这条用例守的是**断言本身**：`eventsOf` 读不到事件文件就返回 []，于是「没有 probe.run」
    // 在路径改名/写失败时恒为真。先断言本轮确实记了一条 `acceptance.rejected`，
    // 空集就不可能再冒充「这一轮没写探针事件」。
    const cwd = await repo()
    const sentinel = await sentinelDir()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: [sentinelProbe('T1', sentinel)],
    })
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const stored = await stateOf(store)
    await writeFile(join(store.root, 'tasks.json'), JSON.stringify({ ...stored, goal: '被篡改的目标' }, null, 2), 'utf8')

    await auditTask(deps(cwd, runId, store), 'T1')
    const events = await eventsOf(store)
    assert.equal(events.length > 0, true, '事件文件必须真的读得到：空数组不算「没有探针」的证据')
    assert.equal(events.some(event => event.type === 'acceptance.rejected'), true)
    assert.equal(events.some(event => event.type === 'probe.run'), false)
  })
})
/**
 * 评审复评 P3：`processScopeRequests` 不能吞掉「只能由发车人处理」的那一轮。
 *
 * 它在每次审计里先跑，两个出口都排在证据判定之前，于是冻结卡打回的一轮要么被
 * 「范围变更等待人工批准」抢先挡住，要么在「申请刚批完、工作区还是空的」那条路上
 * 静默 resume —— 两种都不记为一条打回，导航因此还停在上一轮。
 *
 * 实现落点：闸门命中时 **不调用** `processScopeRequests`（不打批准、不改写域、不记
 * `scope.approved`、也不把申请文件改写成 approved）。只给两个出口加前置条件不够 ——
 * 批准动作发生在它们之前，scope 已经被改了。
 */
describe('评审修复 · S 扩域申请与提前闸门的先后', () => {
  /** 写一份真实的扩域申请（与运行里子会话写的那种同形）。 */
  async function pendingRequest(store: GuardStore, addedPaths: string[]): Promise<string> {
    const dir = join(store.root, 'requests')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'scope-T1-1.json')
    await writeFile(file, JSON.stringify({
      version: 1,
      id: 't1-widen',
      taskId: 'T1',
      requestedBy: 'main',
      reason: '同一个改动的配套文件',
      addedPaths,
      evidenceIds: [],
      requiresHuman: false,
      status: 'pending',
      createdAt: Date.now(),
    }, null, 2), 'utf8')
    return file
  }

  /** 把冻结卡改掉（goal 手改 = 冻结卡哈希不一致）。 */
  async function tamperCard(store: GuardStore): Promise<void> {
    const stored = await stateOf(store)
    await writeFile(join(store.root, 'tasks.json'), JSON.stringify({ ...stored, goal: '被篡改的目标' }, null, 2), 'utf8')
  }

  test('S1 卡被改 + 一份可自动批准的申请：记 humanOnly 打回、scope 不变、无 scope.approved', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 一 | 文件存在 | src/**' })
    // 工作区是空的：旧实现在这条路上会「申请刚批完 → 直接把 status 写成 IN_PROGRESS 返回」，
    // 那条 humanOnly 打回一条都不会被记。所以这一行故意不造任何写域内改动。
    const requestPath = await pendingRequest(store, ['src/b.ts'])
    await tamperCard(store)

    const task = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(task?.lastAcceptance?.humanOnly, true, '这一轮该记的是那条「只能由发车人处理」的打回')
    assert.match(String(task?.lastAcceptance?.reason), /冻结目标卡哈希已变/)
    assert.notEqual(task?.status, 'BLOCKED', '不许被一句不相关的理由抢先挡住')
    assert.deepEqual(task?.scope, ['src/**'], '本轮无法判定，不许改写域')
    const events = await eventsOf(store)
    assert.equal(events.some(event => event.type === 'scope.approved'), false, '不许记 scope.approved')
    const onDisk = JSON.parse(await readFile(requestPath, 'utf8')) as { status: string }
    assert.equal(onDisk.status, 'pending', '申请原样留着：卡改回去后下一轮照常处理')
  })

  test('S2 卡被改 + 一份待人工批准的申请：不许被「范围变更等待人工批准」抢先', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 一 | 文件存在 | src/**' })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a\n')
    // `.env` 属敏感路径：这份申请本来一定会转人工，于是旧实现会直接 blockTask 返回。
    const requestPath = await pendingRequest(store, ['.env'])
    await tamperCard(store)

    const task = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.equal(task?.lastAcceptance?.humanOnly, true)
    assert.match(String(task?.lastAcceptance?.reason), /冻结目标卡哈希已变/)
    assert.notEqual(task?.status, 'BLOCKED', '本轮该记的是冻结卡那条打回，不是「等待人工批准」')
    assert.equal(String(task?.blocked?.reason ?? '').includes('范围变更等待人工批准'), false)
    const events = await eventsOf(store)
    assert.equal(events.some(event => event.type === 'scope.request'), false, '申请文件这一轮根本没被处理')
    const onDisk = JSON.parse(await readFile(requestPath, 'utf8')) as { status: string; requiresHuman: boolean }
    assert.equal(onDisk.status, 'pending')
    assert.equal(onDisk.requiresHuman, false, '这一轮不该把申请改写成「转人工」')
  })

  test('S3 卡没被改：两条既有行为逐字不变（反例）', async () => {
    // ① 可自动批准 + 空工作区 → 并进写域、静默 resume、不烧一次 attempt。
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, { tasks: 'T1 | 一 | 文件存在 | src/**' })
    await pendingRequest(store, ['src/b.ts'])
    const resumedTask = taskOf(await auditTask(deps(cwd, runId, store), 'T1'))
    assert.ok((resumedTask?.scope ?? []).includes('src/b.ts'), '卡没被改 → 申请照旧自动并入写域')
    assert.equal(resumedTask?.attempts.length, 0, '空工作区上刚批完申请不烧 attempt')
    assert.equal(
      (await eventsOf(store)).some(event => event.type === 'scope.approved'), true,
      'scope.approved 照记',
    )

    // ② 需人工批准的申请 → 仍然 blockTask('范围变更等待人工批准')。
    const blockCwd = await repo()
    const blocked = await prepared(blockCwd, { tasks: 'T1 | 一 | 文件存在 | src/**' })
    await pendingRequest(blocked.store, ['.env'])
    const blockedTask = taskOf(await auditTask(deps(blockCwd, blocked.runId, blocked.store), 'T1'))
    assert.equal(blockedTask?.status, 'BLOCKED')
    assert.match(String(blockedTask?.blocked?.reason), /范围变更等待人工批准/)
  })
})

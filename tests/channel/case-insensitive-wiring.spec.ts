/**
 * F26（第七轮）：**接线证据** —— 四个入口读的是探测结果，不是写死的常量。
 *
 * 为什么需要这一批：磁盘上的用例只能证明「在这台机器上结论对」。如果入口把
 * `caseInsensitive` 写死成 `true`（或 `false`），在大小写不敏感的本机上那些用例
 * 全都会绿 —— 断言变成装饰品。这里把探测函数本身换成桩，让同一个入口在两次调用里
 * 拿到「不敏感」与「敏感」两个值，看它是不是真的跟着变。
 *
 * 为什么能替换：`caseInsensitiveFileSystemAt` 是 `host/card-lint` 的一个导出，四个
 * 入口都从那里取事实。`vi.mock` 只替换它，其余实现（形状校验、冲突判定、落地）全部
 * 是真代码。
 *
 * 覆盖：`guard.preflight`、`landCarryIn`、`prepareGuardRun`。自检 CLI 是**真实子进程**
 * （那正是它的契约：模型会这样调用它），进程里的模块替换不了 —— 它的接线由
 * `guard-card-lint.spec.ts` / `action-card-carry-in.spec.ts` 里「结论必须等于磁盘事实」
 * 的用例守，来源是同一份探测（`docs/26` §十三 记为已知边界）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

/** 桩值：每条用例自己设定，并统计探测被问过几次。 */
const probeState = vi.hoisted(() => ({
  current: { caseInsensitive: true, source: 'probed' } as {
    caseInsensitive: boolean
    source: 'probed' | 'platform-default'
  },
  calls: 0,
}))

vi.mock('../../src/host/card-lint', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/host/card-lint')>()
  return {
    ...actual,
    caseInsensitiveFileSystemAt: async () => {
      probeState.calls += 1
      return probeState.current
    },
  }
})

const { guardPreflight } = await import('../../src/host/redline-preflight-ops')
const { landCarryIn } = await import('../../src/host/goal-supervisor/carry-in')
const { prepareGuardRun } = await import('../../src/host/goal-supervisor/create')
const { handoffTaskTableOf } = await import('../../src/shared/redline-action-card')

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  probeState.current = { caseInsensitive: true, source: 'probed' }
  probeState.calls = 0
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'case-wiring-'))
  roots.push(root)
  return root
}

/** 两条来源不同、落点只差大小写的声明（同一任务）。 */
async function collisionEntries(root: string): Promise<{
  entries: { taskId: string; from: string; path: string }[]
}> {
  await mkdir(join(root, 'prev'), { recursive: true })
  const first = join(root, 'prev', 'a.mjs')
  const second = join(root, 'prev', 'b.mjs')
  await writeFile(first, "console.log('a')\n", 'utf8')
  await writeFile(second, "console.log('b')\n", 'utf8')
  return {
    entries: [
      { taskId: 'T1', from: first, path: 'scripts/A.mjs' },
      { taskId: 'T1', from: second, path: 'scripts/a.mjs' },
    ],
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

/** 一个只有一次提交的真实仓库：发车引导要读 git 事实。 */
async function gitWorkspace(): Promise<string> {
  const root = await workspace()
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 'wiring@example.invalid')
  git(root, 'config', 'user.name', 'wiring')
  await writeFile(join(root, 'README.md'), '# fixture\n', 'utf8')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

describe('F26 · guard.preflight 跟着探测结果走（两个方向都测）', () => {
  test('桩说不敏感 → tasks.plan 判红；桩说敏感 → 同一张卡放行', async () => {
    const root = await workspace()
    const { entries } = await collisionEntries(root)
    const call = (cwd: string): unknown => ({
      op: 'guard.preflight',
      cwd,
      tasks: [{ id: 'T1', scope: ['evidence/T1/'], carryIn: entries.map(({ from, path }) => ({ from, path })) }],
      probes: [],
      acceptance: 'evidence/T1/done.txt 存在',
    })
    const ctx = { get: () => undefined } as unknown as Context

    const planRowOf = async (): Promise<{ level: string; detail: string } | undefined> => {
      const answer = await guardPreflight({ ctx, call: call(root) } as never)
      assert.equal(answer.ok, true, JSON.stringify(answer))
      const report = (answer as { value: { checks: { id: string; level: string; detail: string }[] } }).value
      return report.checks.find(check => check.id === 'tasks.plan')
    }

    probeState.current = { caseInsensitive: true, source: 'probed' }
    const red = await planRowOf()
    assert.ok(red !== undefined, '不敏感时必须出计划一致性那一行')
    assert.equal(red.level, 'red')
    assert.ok(red.detail.includes('引入两次'), red.detail)

    // 同一个入口、同一张卡，只把探测结果换成「敏感」：必须放行。
    // 这一步才证明接线没有把 true 写死。
    probeState.current = { caseInsensitive: false, source: 'probed' }
    const green = await planRowOf()
    assert.equal(green, undefined, JSON.stringify(green))
    assert.ok(probeState.calls >= 2, '预检每次都应真的问一次探测结果')
  })
})

describe('F26 · landCarryIn 的默认值就是探测结果', () => {
  test('桩说不敏感 → 零写入拒绝；桩说敏感 → 两条都能落地', async () => {
    const root = await workspace()
    const run = join(root, 'run')
    await mkdir(run, { recursive: true })
    const { entries } = await collisionEntries(root)
    const ledgerRoot = join(root, 'ledger')

    probeState.current = { caseInsensitive: true, source: 'probed' }
    await assert.rejects(
      landCarryIn({ runCwd: run, ledgerRoot, entries }),
      /引入声明重复[\s\S]*引入两次/,
    )
    assert.equal(existsSync(join(run, 'scripts', 'A.mjs')), false, '被拒绝的落地一个文件都不写')
    assert.equal(existsSync(ledgerRoot), false, '被拒绝的落地不写台账')

    // 同一个入口、同一份声明，只换探测结果：必须放行并真的落两个文件。
    probeState.current = { caseInsensitive: false, source: 'probed' }
    const landed = await landCarryIn({ runCwd: run, ledgerRoot, entries })
    assert.deepEqual(landed.landed, ['scripts/A.mjs', 'scripts/a.mjs'])
  })
})

describe('F26 · prepareGuardRun 跟着探测结果走', () => {
  test('桩说不敏感 → 建运行目录之前拒绝；桩说敏感 → 放行且两个落点都进写域', async () => {
    const repo = await gitWorkspace()
    const home = join(await workspace(), 'home')
    const { entries } = await collisionEntries(repo)
    const options = (): unknown => ({
      goal: '接管两个落点仅大小写不同的脚本',
      acceptance: 'evidence/T1/done.txt 存在',
      discipline: '证据真实；不扩范围',
      tasks: handoffTaskTableOf([{
        id: 'T1',
        title: '接管两个脚本',
        acceptance: ['evidence/T1/done.txt 存在'],
        scope: ['evidence/T1/'],
      }]),
      carryIn: entries,
      worktree: false,
      dshHome: home,
      storageMode: 'plugin-data',
    })

    probeState.current = { caseInsensitive: true, source: 'probed' }
    await assert.rejects(
      prepareGuardRun(repo, options() as never),
      /carryIn is invalid[\s\S]*引入两次/,
    )
    assert.deepEqual(existsSync(home) ? await readdir(home) : [], [], '被拒绝的发车不写运行目录')

    probeState.current = { caseInsensitive: false, source: 'probed' }
    const prepared = await prepareGuardRun(repo, options() as never)
    const state = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as {
      tasks: { id: string; scope: string[] }[]
    }
    const task = state.tasks.find(entry => entry.id === 'T1')
    assert.ok(task !== undefined)
    for (const landing of ['scripts/A.mjs', 'scripts/a.mjs']) {
      assert.ok(task.scope.includes(landing), JSON.stringify(task.scope))
    }
  })
})

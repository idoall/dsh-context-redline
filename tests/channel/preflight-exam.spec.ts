/**
 * 体检 8 项的执行层（E1/E3/E4/E7/E8/E9）+ 报告落盘。
 *
 * 这里用真临时目录、真进程：第 4 项要解析 PATH、第 6 项要真跑一次探针，用 mock 就
 * 证明不了「出卡时真跑过」。默认零副作用由 E1 之外的一条用例单独钉住。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { runExam, renderExamMarkdown, writeExamReport, type ExamRequest } from '../../src/host/preflight-exam'
import {
  EXAM_REPORT_JSON,
  EXAM_REPORT_MD,
  REDLINE_EXAM_ITEMS,
  examFingerprint,
  examItemOf,
} from '../../src/shared/redline-exam'

const workspaces: string[] = []

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一个够真实的工作区：src/ 存在，两个探针脚本一个过、一个不过。 */
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'exam-ws-'))
  workspaces.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'probe-ok.mjs'), 'process.exit(0)\n', 'utf8')
  writeFileSync(join(dir, 'probe-bad.mjs'), 'console.log("boom"); process.exit(1)\n', 'utf8')
  return dir
}

/** E1 的绿卡：目标可指认、验收带锚点、写域 src/**、探针能过、有成本、指纹一致。 */
function greenRequest(cwd: string): ExamRequest {
  return {
    cwd,
    goal: '新增发车前体检模块，让 guard.preflight 返回 exam 字段',
    acceptance: 'pnpm run typecheck 退出码 0',
    tasks: [{ id: 'T1', scope: ['src/**'], acceptance: 'pnpm run typecheck 退出码 0' }],
    probes: [{ id: 'T1', cmd: 'node', args: ['probe-ok.mjs'] }],
    costEstimate: '约 5 万 tokens',
    dryRun: true,
    expectedFingerprint: examFingerprint(),
  }
}

describe('E1 · 8 项全绿 → ok:true', () => {
  test('目标/验收/写域/依赖/人工动作/真跑/成本/指纹都成立', async () => {
    const report = await runExam(greenRequest(workspace()))
    assert.equal(report.items.length, 8)
    assert.deepEqual(report.items.map(item => item.id), REDLINE_EXAM_ITEMS.map(item => item.id))
    const red = report.items.filter(item => item.level === 'red')
    assert.deepEqual(red, [], JSON.stringify(report.items, null, 2))
    assert.equal(report.ok, true)
    assert.equal(report.fingerprint, examFingerprint())
  })
})

describe('E3 · 验收点名写域外的产出物 → 第 3 项红', () => {
  test('点名 evidence/x/r.md，但不在此任务写域', async () => {
    const report = await runExam({
      ...greenRequest(workspace()),
      dryRun: false,
      acceptance: '产出 evidence/x/r.md',
      tasks: [{ id: 'T1', scope: ['src/**'], acceptance: '产出 evidence/x/r.md' }],
      probes: [],
    })
    const item = examItemOf(report, 'scope.writable')
    assert.equal(item.level, 'red')
    assert.match(item.detail, /evidence\/x\/r\.md/)
    assert.equal(report.ok, false)
  })
})

describe('E4 · 探针命令不在 PATH → 第 4 项红', () => {
  test('点名缺失的命令', async () => {
    const report = await runExam({
      ...greenRequest(workspace()),
      dryRun: false,
      probes: [{ id: 'T1', cmd: 'exam-command-not-on-path-xyz', args: [] }],
    })
    const item = examItemOf(report, 'deps.available')
    assert.equal(item.level, 'red')
    assert.match(item.detail, /exam-command-not-on-path-xyz/)
  })
})

describe('E7 · 成本量级', () => {
  test('缺失 → 红；补上 → 绿并回显', async () => {
    const missing = await runExam({ ...greenRequest(workspace()), costEstimate: undefined })
    assert.equal(examItemOf(missing, 'cost.estimate').level, 'red')
    const added = await runExam({ ...greenRequest(workspace()), costEstimate: '约 12 万 tokens / 半天' })
    const item = examItemOf(added, 'cost.estimate')
    assert.equal(item.level, 'green')
    assert.match(item.detail, /12 万 tokens/)
  })
})

describe('E8/E9 · dryRun 才真跑', () => {
  test('默认不真跑：第 6 项灰，detail 写明未真跑', async () => {
    const report = await runExam({ ...greenRequest(workspace()), dryRun: false })
    const item = examItemOf(report, 'probes.ran')
    assert.equal(item.level, 'gray')
    assert.match(item.detail, /未真跑/)
  })

  test('E8 · 退出 0 → 绿，evidence 带退出码', async () => {
    const report = await runExam(greenRequest(workspace()))
    const item = examItemOf(report, 'probes.ran')
    assert.equal(item.level, 'green')
    assert.equal(item.evidence?.exitCode, 0)
    assert.match(String(item.evidence?.command), /probe-ok\.mjs/)
  })

  test('E9 · 退出 1 → 红，点名退出码与输出', async () => {
    const report = await runExam({
      ...greenRequest(workspace()),
      probes: [{ id: 'T1', cmd: 'node', args: ['probe-bad.mjs'] }],
    })
    const item = examItemOf(report, 'probes.ran')
    assert.equal(item.level, 'red')
    assert.equal(item.evidence?.exitCode, 1)
    assert.match(item.detail, /退出码 1/)
    assert.match(item.detail, /boom/)
  })
})

describe('报告落盘', () => {
  test('preflight.json 机器读、preflight.md 人读，每条一行', async () => {
    const root = workspace()
    const report = await runExam(greenRequest(root))
    const files = await writeExamReport(root, report)
    assert.deepEqual([...files].sort(), [EXAM_REPORT_JSON, EXAM_REPORT_MD].sort())
    const json = JSON.parse(readFileSync(join(root, EXAM_REPORT_JSON), 'utf8')) as { items: unknown[] }
    assert.equal(json.items.length, 8)
    const markdown = readFileSync(join(root, EXAM_REPORT_MD), 'utf8')
    for (const item of report.items) assert.ok(markdown.includes(item.title), item.title)
    // 每条一行：表头两行 + 8 条 = 10 行以 | 开头。
    assert.equal(markdown.split('\n').filter(line => line.startsWith('| ')).length, 10)
    assert.equal(renderExamMarkdown(report).includes('怎么改'), true)
  })

  test('写进一个还不存在的新目录（运行目录刚落盘时就是这种形状）', async () => {
    const root = join(workspace(), 'runs', 'new-run')
    assert.equal(existsSync(root), false)
    await writeExamReport(root, await runExam(greenRequest(workspace())))
    assert.equal(existsSync(join(root, EXAM_REPORT_JSON)), true)
  })
})

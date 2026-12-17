/**
 * 里程碑审阅停机的人话文案与结构化审阅摘要。
 *
 * 判据表：
 *   R1 里程碑 blocker 的落盘 reason/next 说明为什么没通过（列出具体问题），不再只指一个文件路径。
 *   R2 状态摘要给出 blockingReview（轮次、本批任务、functional/process 发现、报告路径），界面无需解析文案。
 *   R3 非阻塞状态 / 旧台账 / 报告缺失：不伪造发现，不抛错，旧摘要键集不增长。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type RunMeta } from '../../src/host/goal-supervisor/schema'
import { reviewBlockedCopyOf, stopCopyProblemsOf } from '../../src/host/goal-supervisor/runtime-copy'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function task(id: string, status: GuardTask['status']): GuardTask {
  return {
    id, title: id, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
    probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {},
  }
}

function blockedState(over: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: 'r', goal: '目标', acceptance: '验收', discipline: '纪律', goalHash: 'h',
    tasks: [task('T1', 'DONE'), task('T2', 'DONE'), task('T3', 'DONE'), task('T4', 'TODO')],
    activeTaskIds: [], parallel: 1, enforcement: 'enforce', worktree: { enabled: false }, milestoneEvery: 3,
    status: 'blocked',
    goalBlocked: '里程碑审阅未通过（第 1 轮）：旧文案',
    goalBlockKind: 'milestone',
    attribution: 'execution',
    createdAt: 1, updatedAt: 2,
    ...over,
  }
}

function meta(sessionId: string): RunMeta {
  return {
    version: GUARD_SCHEMA_VERSION, runId: 'r', sessionId, epoch: 1, goalHash: 'h', phase: 'blocked',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true },
    mirror: { mode: 'off' }, createdAt: 1, updatedAt: 1,
  }
}

const REPORT = [
  '# 里程碑审阅 · 第 1 轮',
  '- 本批任务：T1、T2、T3',
  '- 结论：fail',
  '## 审阅者',
  '### 审阅者 1 · fail',
  '- [functional] 审阅者提到的重复问题：与裁决相同。',
  '## 裁决',
  '- 结论：fail',
  '- 理由：目标卡有要求没做到。',
  '- [functional] 生成命书后没有进入「我的命书」页：保存成功后停在当前页，没有跳转。',
  '- [functional] 缺少目标卡点名的证据 overview-390.png：磁盘上不存在。',
  '- [process] 命书页同屏出现两次「我的命书」：应尽快清掉。',
  '## 视觉取证',
  '- [functional] 截图观察不是裁决缺陷，不能被当成停机原因。',
].join('\n')

async function writeRun(cwd: string, state: GuardState, events: readonly unknown[], report?: string): Promise<void> {
  const dir = join(cwd, 'docs', 'guard', 'r')
  await mkdir(join(dir, 'review'), { recursive: true })
  await writeFile(join(dir, 'tasks.json'), JSON.stringify(state), 'utf8')
  await writeFile(join(dir, 'run.json'), JSON.stringify(meta('sess-review')), 'utf8')
  await writeFile(join(dir, 'state.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  if (report !== undefined) await writeFile(join(dir, 'review', 'round-1.md'), report, 'utf8')
}

describe('里程碑停机的可读文案', () => {
  test('R1: 文案写出了具体没通过的问题与两种人工选择', () => {
    const copy = reviewBlockedCopyOf({
      final: false, round: 1, completed: 3, path: 'review/round-1.md',
      findings: [
        { kind: 'functional', detail: '生成命书后没有进入「我的命书」页：保存成功后停在当前页，没有跳转。' },
        { kind: 'process', detail: '命书页同屏出现两次「我的命书」：应尽快清掉。' },
        { kind: 'functional', detail: '缺少目标卡点名的证据 overview-390.png：磁盘上不存在。' },
      ],
    })
    assert.match(copy.reason, /里程碑审阅未通过（第 1 轮）/)
    assert.ok(copy.reason.includes('生成命书后没有进入「我的命书」页'), '必须说出第一个具体问题')
    assert.ok(copy.reason.includes('缺少目标卡点名的证据 overview-390.png'), '必须说出第二个具体问题')
    assert.equal(copy.reason.includes('命书页同屏出现两次'), false, '非 blocking 的 process 项不是停下原因')
    assert.equal(copy.reason.includes('审阅报告点名的功能缺陷还没修完'), false, '不再用看不懂的空话')
    assert.ok(copy.next.includes('回退并重开任务'), '给出回退重开的选择')
    assert.ok(copy.next.includes('人工放行本轮'), '给出人工放行的选择（按钮名为「人工放行本轮」）')
    assert.equal(copy.next.includes('人工放行并继续'), false, '不再残留旧按钮名')
    assert.deepEqual(stopCopyProblemsOf(copy.reason), [])
  })

  test('R1 negative: 没有具体缺陷时仍给可读说明，不编造问题', () => {
    const copy = reviewBlockedCopyOf({ final: false, round: 2, completed: 6, path: 'review/round-2.md' })
    assert.match(copy.reason, /里程碑审阅未通过（第 2 轮）/)
    assert.ok(copy.reason.includes('没有给出可读的具体条目'))
    assert.equal(copy.reason.includes('生成命书'), false)
  })
})

describe('状态摘要里的结构化审阅发现', () => {
  test('R2: 阻塞的里程碑运行从裁决段提取本批任务与发现', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-review-summary-'))
    roots.push(cwd)
    const events = [
      { type: 'review.milestone', at: 1, round: 1, verdict: 'fail', path: 'review/round-1.md', severity: 'blocking', blocking: true },
      { type: 'run.blocked', at: 2, reason: '里程碑审阅未通过（第 1 轮）', attribution: 'execution' },
    ]
    await writeRun(cwd, blockedState(), events, REPORT)
    const summary = await findSupervisorRun(cwd, 'sess-review')
    const review = summary?.blockingReview
    assert.ok(review !== undefined, 'blocked milestone summary must carry blockingReview')
    assert.equal(review.kind, 'milestone')
    assert.equal(review.round, 1)
    assert.equal(review.verdict, 'fail')
    assert.deepEqual(review.batchTaskIds, ['T1', 'T2', 'T3'])
    assert.equal(review.reportPath, 'review/round-1.md')
    assert.equal(review.findings.length, 3, '裁决段的 2 条 functional + 1 条 process；审阅者/视觉段不混进来')
    assert.ok(review.findings.some(f => f.kind === 'functional' && f.detail.includes('生成命书后没有进入「我的命书」页')))
    assert.ok(review.findings.some(f => f.kind === 'functional' && f.detail.includes('overview-390.png')))
    assert.equal(review.findings.some(f => f.detail.includes('视觉取证')), false)
  })

  test('R3 negative: 运行恢复 active 后摘要不再带 blockingReview（旧键集不增长）', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-review-active-'))
    roots.push(cwd)
    const events = [
      { type: 'review.milestone', at: 1, round: 1, verdict: 'fail', path: 'review/round-1.md', severity: 'blocking', blocking: true },
      { type: 'run.resumed', at: 2, reason: '人工放行' },
    ]
    await writeRun(cwd, blockedState({ status: 'active', goalBlocked: undefined, goalBlockKind: undefined, attribution: undefined }), events, REPORT)
    const summary = await findSupervisorRun(cwd, 'sess-review')
    assert.ok(summary !== null)
    assert.equal('blockingReview' in summary, false)
  })

  test('R3 legacy: 报告文件缺失时不伪造发现，摘要仍可用', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-review-missing-'))
    roots.push(cwd)
    const events = [
      { type: 'review.milestone', at: 1, round: 1, verdict: 'fail', path: 'review/round-1.md', severity: 'blocking', blocking: true },
    ]
    await writeRun(cwd, blockedState(), events)
    const summary = await findSupervisorRun(cwd, 'sess-review')
    assert.ok(summary?.blockingReview !== undefined)
    assert.deepEqual(summary.blockingReview.findings, [])
    assert.deepEqual(summary.blockingReview.batchTaskIds, [])
    assert.equal(summary.blockingReview.reportPath, 'review/round-1.md')
  })
})

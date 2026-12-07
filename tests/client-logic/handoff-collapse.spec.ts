// 发车卡「默认收起」的判定（`src/client/handoffCardCollapse.ts`）——纯逻辑。
//
// 行为格 P1-9：只有「本会话已有已完成并合并的督导运行」才收起；
// 未完成、未合并、读不到（null）都必须保持展开，功能不能被藏起来。
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { handoffCollapsedLineOf, handoffCollapsesForRun } from '../../src/client/handoffCardCollapse'
import type { SupervisorStatusSummary } from '../../src/client/redlineChannel'

function run(over: Partial<SupervisorStatusSummary> = {}): SupervisorStatusSummary {
  return {
    runId: '20261206-demo-run',
    phase: 'completed',
    status: 'completed',
    goal: 'g',
    parallel: 1,
    enforcement: 'warn-only',
    done: 2,
    total: 2,
    tasks: [],
    pendingRequests: 0,
    updatedAt: 1,
    ...over,
  } as SupervisorStatusSummary
}

const MERGED = {
  from: 'guard/20261206-demo-run',
  fromSha: 'a'.repeat(40),
  to: 'dev',
  toSha: 'b'.repeat(40),
  mergeSha: 'c'.repeat(40),
  at: 1,
}

describe('handoff card folding matrix', () => {
  test('no run, or an unreadable one, never folds the card', () => {
    assert.equal(handoffCollapsesForRun(null), false)
    assert.equal(handoffCollapsesForRun(undefined), false)
  })

  test('only completed AND merged folds it', () => {
    assert.equal(handoffCollapsesForRun(run({ status: 'active' })), false)
    assert.equal(handoffCollapsesForRun(run({ status: 'paused' })), false)
    assert.equal(handoffCollapsesForRun(run({ status: 'blocked', merged: MERGED })), false)
    assert.equal(handoffCollapsesForRun(run()), false, 'completed but never merged stays open')
    assert.equal(handoffCollapsesForRun(run({ merged: { ...MERGED, to: '' } })), false)
    assert.equal(handoffCollapsesForRun(run({ merged: MERGED })), true)
    assert.equal(handoffCollapsesForRun(run({ merged: { ...MERGED, to: 'main' } })), true, 'the target branch is not hard-coded')
  })

  test('the folded line names the run and the branch it went to', () => {
    assert.equal(handoffCollapsedLineOf(run({ merged: MERGED })), '20261206-demo-run → dev')
    assert.equal(handoffCollapsedLineOf(run({ runId: '', merged: MERGED })), 'dev')
    assert.equal(handoffCollapsedLineOf(run()), null)
    assert.equal(handoffCollapsedLineOf(null), null)
  })
})

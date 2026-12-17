// 共享解析（evidence/review-2026-12-17 §6.4）：客户端 comparablePlanOfWire 是
// shared/redline-action-card.ts 的同一份实现；畸形 previousPlan 丢弃但报告仍 ok。
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { comparablePlanOfWire as channelParser, preflightReportOf } from '../../src/client/redlineChannel'
import { comparablePlanOfWire as sharedParser } from '../../src/shared/redline-action-card'

const VALID = {
  goal: '目标',
  acceptance: '验收',
  discipline: '纪律',
  tasks: [{ id: 'T1', title: '任务一', scope: ['src'], dependsOn: [], carryIn: [] }],
  probes: [{ taskId: 'T1', command: 'node --version' }],
}

describe('redlineChannel previousPlan wire parsing', () => {
  test('the channel export is the shared parser, not a second copy', () => {
    assert.equal(channelParser, sharedParser)
  })

  test('preflightReportOf keeps a valid previousPlan and drops a malformed one while staying ok', () => {
    const base = { ok: true, elapsedMs: 5, checks: [] }
    const valid = preflightReportOf({ ...base, previousPlan: VALID })
    assert.ok(valid !== null && valid.ok === true)
    assert.deepEqual(valid?.previousPlan, VALID)
    for (const broken of [null, 'x', [], { ...VALID, goal: 1 }, { ...VALID, tasks: [{ ...VALID.tasks[0], scope: 'src' }] }]) {
      const report = preflightReportOf({ ...base, previousPlan: broken })
      assert.ok(report !== null && report.ok === true, '畸形 previousPlan 不能让整份报告失效')
      assert.equal('previousPlan' in (report ?? {}), false, '畸形 previousPlan 必须整块丢弃')
    }
  })

  test('preflightReportOf rejects a present-but-malformed exam report instead of treating it as absent', () => {
    const base = { ok: true, elapsedMs: 5, checks: [] }
    const legacy = preflightReportOf(base)
    assert.ok(legacy !== null && legacy.ok === true, '旧宿主不返回 exam 键时仍按原样解析')
    assert.equal('exam' in (legacy ?? {}), false)
    for (const broken of [null, 'x', [], { broken: true }]) {
      assert.equal(preflightReportOf({ ...base, exam: broken }), null, '存在但读不懂的 exam 是报告不可读，不是通过')
    }
  })
})

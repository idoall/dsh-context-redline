import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { renderAnchor } from '../../src/host/goal-supervisor/anchor'
import {
  ROUND_OVERRIDE_BUDGET_BYTES,
  supervisorRoundOverrideText,
} from '../../src/host/goal-supervisor/attach'
import type { GuardState, GuardTask } from '../../src/host/goal-supervisor/schema'

function taskOf(id: string, status: GuardTask['status'], overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id,
    title: `任务 ${id}`,
    status,
    scope: [`src/${id.toLowerCase()}.ts`],
    dependsOn: [],
    acceptance: [`${id} 验收通过`],
    probes: [],
    requiredProbes: [],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    ...overrides,
  } as GuardTask
}

function stateOf(tasks: readonly GuardTask[], activeTaskIds: readonly string[], overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: 1,
    runId: '20261205-timeline-sync',
    goal: '验证督导与时间线任务树提示联动',
    acceptance: 'T1 与 T2 全部完成',
    discipline: '每里程碑独立子会话',
    goalHash: 'hash-timeline-sync',
    tasks: [...tasks],
    activeTaskIds: [...activeTaskIds],
    parallel: 1,
    enforcement: 'enforce',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as GuardState
}

describe('goal-supervisor timeline_tasks sync hints (R1-R4)', () => {
  test('R1: renderAnchor frozen rules remind the lead to mark current task done via timeline_tasks before writing completion claim', () => {
    for (const enforcement of ['enforce', 'warn-only'] as const) {
      const ledger = stateOf([taskOf('T1', 'IN_PROGRESS')], ['T1'], { enforcement })
      const text = renderAnchor(ledger, { cwd: '/repo' })
      assert.match(text, /timeline_tasks/, `${enforcement} anchor must mention timeline_tasks`)
      assert.match(text, /完成声明/, `${enforcement} anchor must tie the reminder to the completion claim`)
    }
  })

  test('R2: supervisorRoundOverrideText reminds the lead to sync completed and active tasks when done > 0 and open > 0', () => {
    const ledger = stateOf(
      [taskOf('T1', 'DONE'), taskOf('T2', 'IN_PROGRESS'), taskOf('T3', 'TODO')],
      ['T2'],
    )
    const text = supervisorRoundOverrideText(ledger, '/runs/demo')
    assert.match(text, /timeline_tasks/)
    assert.match(text, /已完成项（T1）/)
    assert.match(text, /done/)
    assert.match(text, /active/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ROUND_OVERRIDE_BUDGET_BYTES, 'must stay within byte budget')
  })

  test('R3: supervisorRoundOverrideText reminds the lead to mark all completed tasks done when open === 0', () => {
    const ledger = stateOf(
      [taskOf('T1', 'DONE'), taskOf('T2', 'DONE')],
      [],
      { status: 'completed' },
    )
    const text = supervisorRoundOverrideText(ledger, '/runs/demo')
    assert.match(text, /timeline_tasks/)
    assert.match(text, /全部已完成项/)
    assert.match(text, /done/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ROUND_OVERRIDE_BUDGET_BYTES, 'must stay within byte budget')
  })

  test('R4 (negative): supervisorRoundOverrideText does NOT emit a stale done-list sync line when done === 0', () => {
    const ledger = stateOf(
      [taskOf('T1', 'IN_PROGRESS'), taskOf('T2', 'TODO')],
      ['T1'],
    )
    const text = supervisorRoundOverrideText(ledger, '/runs/demo')
    assert.doesNotMatch(text, /已完成项（/)
    assert.doesNotMatch(text, /全部已完成项/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ROUND_OVERRIDE_BUDGET_BYTES)
  })
})

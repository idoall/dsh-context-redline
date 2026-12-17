// 共享解析门禁回归（evidence/review-2026-12-17 §6.4）：previousPlan 的严格形状解析只有
// shared/redline-action-card.ts 一份；畸形一律 undefined=fresh。
// 本文件位于 edit 门禁车道（vitest.config.ts 的 edit 项目只收集 tests/edit/**/*.spec.ts），
// 只导入 shared 纯逻辑，不依赖 React / DOM / 子进程。
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  comparablePlanOf,
  comparablePlanOfWire,
  handoffComparisonOf,
  type HandoffComparablePlan,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'

const VALID_WIRE = {
  goal: '目标',
  acceptance: '验收',
  discipline: '纪律',
  tasks: [{
    id: 'T1', title: '任务一', scope: ['src', 'src/a.mjs', 'tests'], dependsOn: ['T0'],
    // 未知键（含 carryIn 条目上的 mode）与嵌套验收文本都不属于比较域，必须被忽略。
    carryIn: [{ from: '/tmp/a.mjs', path: 'src/a.mjs', mode: 'copy' }],
    acceptance: ['不参与比较'],
  }],
  probes: [{ taskId: 'T1', command: 'node --version', kind: 'shell' }],
  firstTask: '也不参与比较',
  extra: 'ignored',
}

const EXPECTED: HandoffComparablePlan = {
  goal: '目标',
  acceptance: '验收',
  discipline: '纪律',
  tasks: [{ id: 'T1', title: '任务一', scope: ['src', 'src/a.mjs', 'tests'], dependsOn: ['T0'], carryIn: [{ from: '/tmp/a.mjs', path: 'src/a.mjs' }] }],
  probes: [{ taskId: 'T1', command: 'node --version' }],
}

describe('comparablePlanOfWire shared parser', () => {
  test('a well-formed projection is normalized to the comparison domain only', () => {
    const parsed = comparablePlanOfWire(VALID_WIRE)
    assert.deepEqual(parsed, EXPECTED)
    assert.deepEqual(Object.keys(parsed ?? {}).sort(), ['acceptance', 'discipline', 'goal', 'probes', 'tasks'])
    // 严格只保留五字段/任务五字段/探针两字段：未知键不得透传。
    assert.deepEqual(Object.keys(parsed?.tasks[0] ?? {}).sort(), ['carryIn', 'dependsOn', 'id', 'scope', 'title'])
    assert.deepEqual(Object.keys(parsed?.probes[0] ?? {}).sort(), ['command', 'taskId'])
  })

  test('empty strings and empty arrays are accepted (strict shape, not non-empty content)', () => {
    assert.deepEqual(comparablePlanOfWire({ goal: '', acceptance: '', discipline: '', tasks: [], probes: [] }), {
      goal: '', acceptance: '', discipline: '', tasks: [], probes: [],
    })
  })

  const BAD: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'plan'],
    ['number', 42],
    ['missing goal', { ...VALID_WIRE, goal: undefined }],
    ['non-string goal', { ...VALID_WIRE, goal: 1 }],
    ['missing acceptance', { ...VALID_WIRE, acceptance: undefined }],
    ['non-string discipline', { ...VALID_WIRE, discipline: null }],
    ['tasks not array', { ...VALID_WIRE, tasks: {} }],
    ['probes not array', { ...VALID_WIRE, probes: null }],
    ['task is null', { ...VALID_WIRE, tasks: [null] }],
    ['task is array', { ...VALID_WIRE, tasks: [[]] }],
    ['task is string', { ...VALID_WIRE, tasks: ['T1'] }],
    ['task id non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], id: 1 }] }],
    ['task title non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], title: null }] }],
    ['scope not array', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], scope: 'src' }] }],
    ['scope entry non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], scope: ['src', 2] }] }],
    ['dependsOn not array', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], dependsOn: null }] }],
    ['dependsOn entry non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], dependsOn: [false] }] }],
    ['carryIn not array', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], carryIn: {} }] }],
    ['carryIn entry null', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], carryIn: [null] }] }],
    ['carryIn entry array', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], carryIn: [[]] }] }],
    ['carryIn from non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], carryIn: [{ from: 1, path: 'a' }] }] }],
    ['carryIn path non-string', { ...VALID_WIRE, tasks: [{ ...VALID_WIRE.tasks[0], carryIn: [{ from: '/a', path: null }] }] }],
    ['probe null', { ...VALID_WIRE, probes: [null] }],
    ['probe array', { ...VALID_WIRE, probes: [[]] }],
    ['probe taskId non-string', { ...VALID_WIRE, probes: [{ taskId: 1, command: 'x' }] }],
    ['probe command non-string', { ...VALID_WIRE, probes: [{ taskId: 'T1', command: null }] }],
  ]

  test('any malformed field returns undefined (= fresh), never a half-built plan', () => {
    for (const [label, raw] of BAD) {
      assert.equal(comparablePlanOfWire(raw), undefined, label)
    }
  })

  test('fresh / same / goal diff and K9 nested-acceptance exclusion over the parsed projection', () => {
    const details: SupervisedHandoffDetails = {
      firstTask: '先读计划',
      goal: '目标',
      acceptance: '验收',
      discipline: '纪律',
      tasks: [{ id: 'T1', title: '任务一', acceptance: ['做完'], scope: ['src', 'src/a.mjs', 'tests'], dependsOn: ['T0'], carryIn: [{ from: '/tmp/a.mjs', path: 'src/a.mjs' }] }],
      probes: [{ taskId: 'T1', command: 'node --version' }],
    } as unknown as SupervisedHandoffDetails
    const current = comparablePlanOf(details)
    const previous = comparablePlanOfWire(VALID_WIRE)
    assert.deepEqual(handoffComparisonOf(undefined, current), { kind: 'fresh' })
    assert.deepEqual(handoffComparisonOf(previous, current), { kind: 'same' })
    assert.deepEqual(handoffComparisonOf(comparablePlanOfWire({ ...VALID_WIRE, goal: '旧目标' }), current), { kind: 'diff', fields: ['goal'] })
    // K9：任务里多写的验收文本不在比较域，不影响 same。
    assert.deepEqual(handoffComparisonOf(previous, comparablePlanOf({ ...details, tasks: [{ ...details.tasks[0], acceptance: ['完全不同'] }] } as SupervisedHandoffDetails)), { kind: 'same' })
  })
})

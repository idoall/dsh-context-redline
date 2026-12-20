/**
 * 「本会话上一张同类卡」的三态比对（`docs/26` §二十一 K1–K3、K9）。
 *
 * 只测**可比投影**与三态：宿主负责找到上一张卡，客户端负责渲染，两边都不各写一遍判等。
 * 期望值从判定表抄来，不从实现推导。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  comparablePlanOf,
  compareHandoffPlans,
  handoffComparisonOf,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'

function details(over: Partial<SupervisedHandoffDetails> = {}): SupervisedHandoffDetails {
  return {
    firstTask: '先读计划再开工',
    goal: '把导出做成一条端到端切片',
    acceptance: 'tsc 退出码 0；evidence 有报告',
    discipline: '证据真实；不扩范围',
    tasks: [
      { id: 'T1', title: '导出切片', acceptance: ['CSV 存在'], scope: ['src'] },
      { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
    ],
    probes: [{ taskId: 'T1', command: 'node --version' }],
    ...over,
  } as SupervisedHandoffDetails
}

const plan = (over: Partial<SupervisedHandoffDetails> = {}) => comparablePlanOf(details(over))

describe('previous-card comparison (docs/26 §二十一)', () => {
  test('K1/K10 a missing previous plan is "fresh", never a fabricated default', () => {
    assert.deepEqual(handoffComparisonOf(undefined, plan()), { kind: 'fresh' })
    assert.deepEqual(handoffComparisonOf(plan(), plan()), { kind: 'same' })
    assert.deepEqual(handoffComparisonOf(plan({ goal: '别的' }), plan()), { kind: 'diff', fields: ['goal'] })
  })

  test('K2 an identical plan is "same"', () => {
    assert.deepEqual(compareHandoffPlans(plan(), plan()), { kind: 'same' })
    // 首尾空白不是差异：人复制粘贴时最常见的就是它。
    assert.deepEqual(
      compareHandoffPlans(plan(), plan({ goal: '  把导出做成一条端到端切片  ' })),
      { kind: 'same' },
    )
  })

  test('K3 each comparable field is reported by name', () => {
    assert.deepEqual(compareHandoffPlans(plan(), plan({ goal: '换个目标' })), { kind: 'diff', fields: ['goal'] })
    assert.deepEqual(compareHandoffPlans(plan(), plan({ acceptance: '别的验收' })), { kind: 'diff', fields: ['acceptance'] })
    assert.deepEqual(compareHandoffPlans(plan(), plan({ discipline: '别的纪律' })), { kind: 'diff', fields: ['discipline'] })
    assert.deepEqual(
      compareHandoffPlans(plan(), plan({ probes: [{ taskId: 'T1', command: 'node --help' }] })),
      { kind: 'diff', fields: ['probes'] },
    )
  })

  test('K3 the task projection is (id, title, scope, dependsOn, carryIn)', () => {
    const renamed = plan({
      tasks: [
        { id: 'T1', title: '导出切成两片', acceptance: ['CSV 存在'], scope: ['src'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
      ],
    })
    assert.deepEqual(compareHandoffPlans(plan(), renamed), { kind: 'diff', fields: ['tasks'] })

    const rescoped = plan({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['CSV 存在'], scope: ['src', 'scripts'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
      ],
    })
    assert.deepEqual(compareHandoffPlans(plan(), rescoped), { kind: 'diff', fields: ['tasks'] })

    const redep = plan({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['CSV 存在'], scope: ['src'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'] },
      ],
    })
    assert.deepEqual(compareHandoffPlans(plan(), redep), { kind: 'diff', fields: ['tasks'] })

    const recarried = plan({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['CSV 存在'], scope: ['src'], carryIn: [{ from: '/tmp/a.mjs', path: 'src/a.mjs' }] },
        { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
      ],
    })
    assert.deepEqual(compareHandoffPlans(plan(), recarried), { kind: 'diff', fields: ['tasks'] })
  })

  test('K9 a per-task acceptance change alone is NOT a difference', () => {
    const differentAcceptance = plan({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['完全另一条验收'], scope: ['src'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
      ],
    })
    assert.deepEqual(compareHandoffPlans(plan(), differentAcceptance), { kind: 'same' })
  })

  test('K3 several differences are all listed, in a stable order', () => {
    const moved = plan({ goal: '别的', discipline: '别的', probes: [] })
    assert.deepEqual(compareHandoffPlans(plan(), moved), { kind: 'diff', fields: ['goal', 'discipline', 'probes'] })
  })

  test('the projection carries nothing the comparison does not read', () => {
    const projected = plan()
    assert.deepEqual(Object.keys(projected).sort(), ['acceptance', 'discipline', 'goal', 'probes', 'tasks'])
    // firstTask 明确**不在**比较域里：它是一句话，不是计划。
    assert.equal('firstTask' in projected, false)
    assert.deepEqual(projected.tasks[0], {
      id: 'T1', title: '导出切片', scope: ['src'], dependsOn: [], carryIn: [],
    })
    assert.deepEqual(projected.probes, [{ taskId: 'T1', command: 'node --version' }])
  })
})

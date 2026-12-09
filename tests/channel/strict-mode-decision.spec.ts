/**
 * 严格模式由系统判定（`docs/26` §十七）。
 *
 * 这个文件只测**那一个纯函数**：宿主发车与卡片只读显示都调它，所以它就是整套
 * 改动的行为格本身。四条判定各一条正例，外加「空数组不算引入」与「优先级」
 * 两条反例 —— 只测「会 enforce」而不管「什么时候不该 enforce」，等于没有守卫。
 *
 * 夹具只写判定读的两个事实（任务条数、每条有几条引入声明）；任务 id 与判定无关，
 * 写进来只会让类型比规则更复杂。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { strictModeDecisionOf } from '../../src/shared/redline-strict-mode'

type ShapeTask = { readonly carryIn?: readonly unknown[] }

const single: readonly ShapeTask[] = [{}]
const multi: readonly ShapeTask[] = [{}, {}]

describe('严格模式判定（一处规则，卡片与宿主共用）', () => {
  test('S1 单任务、无引入、不用工作树 → 仅警告', () => {
    assert.deepEqual(strictModeDecisionOf({ tasks: single, useWorktree: false }), { enforce: false, reason: 'single-task' })
  })

  test('S2 任务数 ≥ 2 → 严格模式，理由是多任务', () => {
    assert.deepEqual(strictModeDecisionOf({ tasks: multi, useWorktree: false }), { enforce: true, reason: 'multi-task' })
  })

  test('S3 任一任务带引入声明 → 严格模式，理由是引入', () => {
    const withCarryIn: readonly ShapeTask[] = [{ carryIn: [{ from: '/a/b.mjs', path: 'scripts/b.mjs' }] }]
    assert.deepEqual(strictModeDecisionOf({ tasks: withCarryIn, useWorktree: false }), { enforce: true, reason: 'carry-in' })
  })

  test('S4 用隔离工作树 → 严格模式，理由是工作树', () => {
    assert.deepEqual(strictModeDecisionOf({ tasks: single, useWorktree: true }), { enforce: true, reason: 'worktree' })
  })

  test('S5 空的 carryIn 数组不算引入（单任务仍是仅警告）', () => {
    const empty: readonly ShapeTask[] = [{ carryIn: [] }]
    assert.deepEqual(strictModeDecisionOf({ tasks: empty, useWorktree: false }), { enforce: false, reason: 'single-task' })
  })

  test('S6 三种风险同时存在时报最靠前的一条（引入 > 多任务 > 工作树）', () => {
    const both: readonly ShapeTask[] = [{ carryIn: [{ from: '/a', path: 'a' }] }, {}]
    assert.equal(strictModeDecisionOf({ tasks: both, useWorktree: true }).reason, 'carry-in')
    assert.equal(strictModeDecisionOf({ tasks: multi, useWorktree: true }).reason, 'multi-task')
  })
})

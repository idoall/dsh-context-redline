import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as controls from '../../src/client/components/supervisorControls'
import { countCalls, definesLocal, importBindingsFrom, importsModule } from '../helpers/sourceGuard'

const READ = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
const CONTROLS_PATH = join(process.cwd(), 'src/client/components/supervisorControls.tsx')
const DOCK_PATH = join(process.cwd(), 'src/client/components/supervisorDock.tsx')
const CONTEXT_VIEW_PATH = join(process.cwd(), 'src/client/components/contextView.tsx')
const MIGRATED = [
  'SupervisorBlockRow', 'SupervisorBreatheButton', 'canBreatheSupervisor',
  'expireActionNoticesOf', 'SUPERVISOR_BLOCK_ACTIONS', 'SUPERVISOR_BLOCK_CATEGORY_SET',
] as const

describe('WP2 · 督导共享控件模块（supervisorControls.tsx）', () => {
  test('六项迁移符号由共享模块导出，动作/分类集合完整且只读约定成立', () => {
    assert.equal(typeof controls.SupervisorBlockRow, 'function')
    assert.equal(typeof controls.SupervisorBreatheButton, 'function')
    assert.equal(typeof controls.canBreatheSupervisor, 'function')
    assert.equal(typeof controls.expireActionNoticesOf, 'function')
    assert.deepEqual([...controls.SUPERVISOR_BLOCK_ACTIONS], ['switch-evaluator', 'switch-executor', 'resume', 'rollback', 'review'])
    assert.equal(Object.isFrozen(controls.SUPERVISOR_BLOCK_ACTIONS), true, '动作白名单必须冻结')
    assert.deepEqual([...controls.SUPERVISOR_BLOCK_CATEGORY_SET].sort(), [
      'drift-detected', 'evidence-gap', 'human-gate', 'infra-quota', 'infra-timeout', 'scope-violation',
    ])
  })

  test('纯判据正反例：换气资格与提示过期（含解除阻塞独立维度）', () => {
    const running = { status: 'active' as const, phase: 'running' as const }
    assert.equal(controls.canBreatheSupervisor(running, false), true)
    for (const [summary, l1] of [
      [running, true],
      [{ ...running, phase: 'setup-failed' as const }, false],
      [{ ...running, blockedReason: '评估器不可用' }, false],
      [{ ...running, worktreeMissing: true }, false],
      [{ ...running, status: 'completed' as const }, false],
      [{ ...running, status: 'blocked' as const }, false],
    ] as const) {
      assert.equal(controls.canBreatheSupervisor(summary, l1), false)
    }
    assert.deepEqual(controls.expireActionNoticesOf({ status: 'active', done: 1 }, null), { stale: true, unblocked: false })
    assert.deepEqual(controls.expireActionNoticesOf({ status: 'active', done: 1 }, { status: 'completed', done: 1, tasks: [] } as never), { stale: true, unblocked: false })
    assert.deepEqual(controls.expireActionNoticesOf({ status: 'active', done: 1 }, { status: 'active', done: 2, tasks: [] } as never), { stale: true, unblocked: false })
    assert.deepEqual(controls.expireActionNoticesOf({ status: 'blocked', done: 1 }, { status: 'active', done: 1, tasks: [] } as never), { stale: false, unblocked: true })
    assert.deepEqual(controls.expireActionNoticesOf({ status: 'blocked', done: 1 }, { status: 'active', done: 1, tasks: [{ id: 'T1', title: 'x', status: 'BLOCKED' }] } as never), { stale: false, unblocked: false })
  })

  test('共享模块不依赖旧面板/草稿表/宿主；旧 contextView.tsx 已删除且迁移符号只在共享模块定义', () => {
    const controlsSource = READ('src/client/components/supervisorControls.tsx')
    const dock = READ('src/client/components/supervisorDock.tsx')
    for (const retired of ['contextView', 'browser', 'redlineDrafts', 'childCard']) {
      const target = join(process.cwd(), 'src/client/components', retired === 'redlineDrafts' ? '../redlineDrafts.ts' : retired + '.tsx')
      assert.ok(!importsModule(controlsSource, CONTROLS_PATH, target), `supervisorControls 不得依赖 ${retired}`)
    }
    assert.equal(/from\s+'[^']*\/host\//.test(controlsSource), false, '共享控件不得 import 宿主实现')
    // 旧面板 contextView.tsx 已在 WP3 删除：改为负向守卫，防旧文件回流；
    // 六项迁移符号的唯一实现留在 supervisorControls，不再有第二份定义。
    assert.equal(existsSync(CONTEXT_VIEW_PATH), false, '旧 contextView.tsx 必须已删除')
    for (const symbol of MIGRATED) {
      assert.equal(definesLocal(controlsSource, [symbol], CONTROLS_PATH), true, `supervisorControls 必须定义 ${symbol}`)
    }
    assert.ok(importsModule(dock, DOCK_PATH, CONTROLS_PATH), 'supervisorDock 必须接入 supervisorControls')
    const bindings = importBindingsFrom(dock, DOCK_PATH, CONTROLS_PATH)
    for (const symbol of ['SupervisorBlockRow', 'SupervisorBreatheButton', 'canBreatheSupervisor', 'expireActionNoticesOf']) {
      assert.ok(
        bindings.some(binding => binding.importedName === symbol && !binding.typeOnly),
        `Dock 必须从 supervisorControls 运行时导入 ${symbol}（注释/字符串不算）`,
      )
    }
    // 两个纯函数至少有真实调用点（不是只 import 不调用）；两个组件由行为测试验证真实渲染。
    assert.ok(countCalls(dock, 'canBreatheSupervisor', DOCK_PATH) >= 1, 'Dock 必须实际调用 canBreatheSupervisor')
    assert.ok(countCalls(dock, 'expireActionNoticesOf', DOCK_PATH) >= 1, 'Dock 必须实际调用 expireActionNoticesOf')
    assert.ok(!importsModule(dock, DOCK_PATH, CONTEXT_VIEW_PATH), 'Dock 不得依赖 contextView')
  })
})

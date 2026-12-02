// 需求判定表（G1 + G2）—— 这张表是 oracle，实现只能去满足它。
//
// | 行 | 输入 / 状态                              | 可观测期望                                                     |
// |----|------------------------------------------|----------------------------------------------------------------|
// | R1 | 调试器挂载（`--inspect` / `--inspect-brk`）| 任何基准都回到调试上限（300_000），单步看变量不会被判超时         |
// | R2 | `TEST_TIMEOUT_SCALE` 是合法正数           | 用它：5s×1.5=7500、5s×2=10000、5s×3=15000                       |
// | R3 | `TEST_TIMEOUT_SCALE` 非法（abc/0/-2/Inf/空）| 回退到下一档（本地 1、CI 2），永不产生 NaN                        |
// | R4 | `env.CI` 为真值（非空、非 'false'/'0'）    | 默认 ×2（5s→10s、15s→30s），这是共享 runner 的等待预算放大        |
// | R5 | 多信号同时成立                            | 优先级 调试器 > TEST_TIMEOUT_SCALE > CI > 本地                     |
// | R6 | 分层基准                                  | FAST=5s（纯内存）、INTEGRATION=15s（真实子进程），只有这两档        |
// | R7 | 有界并发                                  | `Math.max(1, min(4, floor(cpu/2)))`，`VITEST_MAX_WORKERS` 可覆盖    |
// | R8 | 模块纯度                                  | 零 import（无 node:*、无 src/**），不被 `*.spec.ts` 误扫           |
// | R9 | lane 分层（G2）                            | channel / spike 拿到 INTEGRATION，其余 5 条拿到 FAST，根级=FAST     |
//
// 每条规则要能「反过来红」：故意改坏实现（变异证据见任务回报），对应行必须变红。

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import {
  boundedIntegrationWorkers,
  CI_TIMEOUT_SCALE,
  DEFAULT_TIMEOUT_SCALE,
  ENV_INSPECTING,
  ENV_MAX_WORKERS,
  ENV_TIMEOUT_SCALE,
  FAST_TEST_TIMEOUT_MS,
  INTEGRATION_TEST_TIMEOUT_MS,
  INTEGRATION_WORKER_CAP,
  INSPECT_TIMEOUT_MS,
  isInspecting,
  scaledTimeout,
  testTimeoutScale,
} from '../shared/test-budget'

const INTEGRATION_LANES = ['channel', 'spike']

describe('R1 调试器挂载：预算回到调试上限', () => {
  test('--inspect / --inspect-brk / 带端口的形态都被识别', () => {
    for (const arg of ['--inspect', '--inspect-brk', '--inspect=127.0.0.1:9229', '--inspect-brk=0.0.0.0:9229']) {
      assert.equal(isInspecting([arg]), true, `${arg} must count as inspecting`)
      assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { execArgv: [arg], env: {} }), INSPECT_TIMEOUT_MS, `${arg} must lift the budget to the debug ceiling`)
      assert.equal(scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { execArgv: [arg], env: {} }), INSPECT_TIMEOUT_MS)
    }
  })

  test('普通 execArgv 与 NODE_OPTIONS 里的近似串不算调试器（负例）', () => {
    for (const arg of ['--inspect-wait', '--inspectable', '--no-inspect', '--inspectfoo']) {
      assert.equal(isInspecting([arg]), false, `${arg} is not a debugging flag`)
    }
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { execArgv: ['--max-old-space-size=4096'], env: {} }), FAST_TEST_TIMEOUT_MS)
    // 通过 NODE_OPTIONS 挂载的调试器同样要识别（IDE 常见形态）。
    assert.equal(isInspecting([], '--inspect-brk=9229'), true)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { NODE_OPTIONS: '--inspect=9229' } }), INSPECT_TIMEOUT_MS)
  })

  test('worker 里的调试器标记（fork 拿不到父进程 execArgv）', () => {
    // 实测：worker 的 process.execArgv 只有 vitest 自己的参数，父进程的 --inspect
    // 不会出现。配置在检测到调试器后把这个标记写进 worker 环境，这里钉住它的语义。
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_INSPECTING]: '1' } }), INSPECT_TIMEOUT_MS)
    assert.equal(scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { env: { [ENV_INSPECTING]: '1' } }), INSPECT_TIMEOUT_MS)
    for (const off of ['', '0', 'false']) {
      assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_INSPECTING]: off } }), FAST_TEST_TIMEOUT_MS)
    }
  })
})

describe('R2/R3 缩放因子：合法值生效、非法值回退', () => {
  test('合法正数生效，极小正数不退化为 0', () => {
    assert.equal(testTimeoutScale({ [ENV_TIMEOUT_SCALE]: '1.5' }), 1.5)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: '1.5' } }), 7_500)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: '2' } }), 10_000)
    assert.equal(scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: '3' } }), 45_000)
    // 0 在 vitest 里等于禁用超时、在 while(now < deadline) 里等于零次执行，所以必须下限为 1ms。
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: '0.00001' } }), 1)
  })

  test('非法值回退本地默认值，且不产生 NaN', () => {
    for (const raw of ['abc', '', ' ', '0', '-2', 'Infinity', 'NaN', '1,5']) {
      const scale = testTimeoutScale({ [ENV_TIMEOUT_SCALE]: raw })
      assert.equal(scale, DEFAULT_TIMEOUT_SCALE, `${JSON.stringify(raw)} must fall back to the local default`)
      const timeout = scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: raw } })
      assert.equal(timeout, FAST_TEST_TIMEOUT_MS)
      assert.equal(Number.isNaN(timeout), false, `${JSON.stringify(raw)} must never yield NaN`)
    }
  })
})

describe('R4 CI 放大等待预算', () => {
  test('CI 真值 → ×2；假值 → ×1', () => {
    for (const ci of ['true', '1', 'yes', 'CI']) {
      assert.equal(testTimeoutScale({ CI: ci }), CI_TIMEOUT_SCALE, `CI=${ci} must double the budget`)
      assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { CI: ci } }), 10_000)
      assert.equal(scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { env: { CI: ci } }), 30_000)
    }
    for (const ci of ['', '0', 'false', 'FALSE']) {
      assert.equal(testTimeoutScale({ CI: ci }), DEFAULT_TIMEOUT_SCALE, `CI=${JSON.stringify(ci)} must not count as CI`)
    }
    assert.equal(testTimeoutScale({}), DEFAULT_TIMEOUT_SCALE, 'no env at all is the local default')
  })
})

describe('R5 优先级：调试器 > 显式缩放 > CI > 本地', () => {
  test('同一组信号同时成立时只看最高的那一档', () => {
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { execArgv: ['--inspect'], env: { [ENV_TIMEOUT_SCALE]: '3', CI: 'true' } }), INSPECT_TIMEOUT_MS)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { [ENV_TIMEOUT_SCALE]: '3', CI: 'true' } }), 15_000)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: { CI: 'true' } }), 10_000)
    assert.equal(scaledTimeout(FAST_TEST_TIMEOUT_MS, { env: {} }), 5_000)
  })
})

describe('R6 分层基准只有两档', () => {
  test('FAST 5s / INTEGRATION 15s，本地与 CI 口径', () => {
    assert.equal(FAST_TEST_TIMEOUT_MS, 5_000)
    assert.equal(INTEGRATION_TEST_TIMEOUT_MS, 15_000)
    assert.equal(scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { env: {} }), 15_000)
    // 基准值必须活着：传 0 / 负数 / NaN 是配置错误，必须大声失败而不是静默变 0。
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => scaledTimeout(bad, { env: {} }), RangeError, `${String(bad)} must be rejected`)
    }
  })
})

describe('R7 有界并发', () => {
  test('按核数折半并封顶，避免 fork 风暴也避免单 worker', () => {
    assert.equal(INTEGRATION_WORKER_CAP, 4)
    assert.equal(boundedIntegrationWorkers(1, {}), 1)
    assert.equal(boundedIntegrationWorkers(2, {}), 1)
    assert.equal(boundedIntegrationWorkers(4, {}), 2)
    assert.equal(boundedIntegrationWorkers(8, {}), 4)
    assert.equal(boundedIntegrationWorkers(10, {}), 4)
    assert.equal(boundedIntegrationWorkers(64, {}), INTEGRATION_WORKER_CAP)
  })

  test('非法核数与 VITEST_MAX_WORKERS 覆盖', () => {
    assert.equal(boundedIntegrationWorkers(0, {}), 1, 'a nonsense cpu count still yields a usable pool')
    assert.equal(boundedIntegrationWorkers(Number.NaN, {}), 1)
    assert.equal(boundedIntegrationWorkers(10, { [ENV_MAX_WORKERS]: '6' }), 6, 'the override wins')
    assert.equal(boundedIntegrationWorkers(10, { [ENV_MAX_WORKERS]: '1' }), 1)
    assert.equal(boundedIntegrationWorkers(10, { [ENV_MAX_WORKERS]: 'abc' }), 4, 'an invalid override falls back to the formula')
    assert.equal(boundedIntegrationWorkers(10, { [ENV_MAX_WORKERS]: '0' }), 4)
  })
})

describe('R8 模块纯度：SSOT 单点、无依赖', () => {
  const source = readFileSync('tests/shared/test-budget.ts', 'utf8')

  test('零 import（没有 node:*、没有 src/**）', () => {
    assert.equal(/^\s*import\s/m.test(source), false, 'the budget module must stay dependency-free so any process can load it')
  })

  test('文件名不会被 vitest 当测试收集', () => {
    assert.equal('tests/shared/test-budget.ts'.endsWith('.spec.ts'), false)
  })

  test('配置从 SSOT 取值，不自己写数字（否则就是同一事实的副本）', () => {
    const config = readFileSync('vitest.config.ts', 'utf8')
    assert.match(config, /from '\.\/tests\/shared\/test-budget(?:\.ts)?'/, 'vitest.config.ts must import the budget module')
    assert.equal(/\btestTimeout:\s*\d/.test(config), false, 'no literal testTimeout may survive in vitest.config.ts')
    assert.equal(/const\s+TEST_TIMEOUT_MS\s*=/.test(config), false, 'the old one-size-fits-all constant must be gone')
    // 调试器决策必须在主进程算一次、发给 worker：worker 自己看不到 execArgv 里的 flag，
    // 而 `vitest --inspect` 会把 flag 放在 process.argv，两者都要纳入判定。
    assert.ok(config.includes('[...process.execArgv, ...process.argv]'), 'vitest.config.ts must check both execArgv and vitest CLI argv')
    assert.ok(config.includes(`env: INSPECTING ? { [ENV_INSPECTING]: '1' } : {}`), 'vitest.config.ts must publish the debugger flag to workers')
  })
})

describe('R9 lane 分层：只有真实子进程 lane 拿到集成预算', () => {
  test('每个 lane 的 testTimeout 与它的资源特征一致', async () => {
    const config = (await import('../../vitest.config')).default
    // The declared type also admits a path string, a promise and a config
    // function; this repository's config only uses inline objects, so narrowing
    // to "has a test block" is enough—a shape change fails the length check.
    const projects = (config.test?.projects ?? []).flatMap(entry => {
      if (typeof entry !== 'object' || entry === null) return []
      const lane = (entry as { readonly test?: Record<string, unknown> }).test
      return lane === undefined ? [] : [lane]
    })
    assert.equal(projects.length, 7, 'all seven lanes must stay registered')

    const fast = scaledTimeout(FAST_TEST_TIMEOUT_MS)
    const integration = scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS)
    for (const project of projects) {
      const name = String(project?.name)
      assert.equal(
        project?.testTimeout,
        INTEGRATION_LANES.includes(name) ? integration : fast,
        `${name} must run with its own budget class`,
      )
    }
    // 根级默认必须是 FAST：新增一条 lane 若忘了分类，会立刻拿到严格上限，
    // 而不是悄悄继承 30s 的宽松值。
    assert.equal(config.test?.testTimeout, fast, 'the root default must be the strict fast budget')
    assert.equal(config.test?.maxWorkers, boundedIntegrationWorkers(availableParallelism(), process.env))
  })
})

describe('R10 轮询预算不允许硬编码（G4 收口）', () => {
  // 「等待异步落盘 / 事件收敛」的轮询默认值是**等待预算**，不是判定：它必须和
  // `testTimeout` 同源缩放。硬编码的毫秒数会在高负载 / CI 上先于 vitest 放弃，
  // 于是失败看起来像产品缺陷。产品自身的超时契约（`timeoutMs: 20` 这类**关键字实参**）
  // 不在此列，那些就是被测的语义，绝不能放大。
  const files = readdirSync('tests', { recursive: true })
    .map(entry => String(entry))
    .filter(name => name.endsWith('.ts') || name.endsWith('.tsx'))

  test('没有残留的轮询字面量', () => {
    const offenders: string[] = []
    for (const file of files) {
      const source = readFileSync(join('tests', file), 'utf8')
      // Strip `//` comments first: this file's own rule text quotes the shapes it
      // bans, and comments are not code (the guard must judge the code only).
      const code = source.split('\n').map(line => line.replace(/\/\/.*$/, '')).join('\n')
      // 函数参数默认值：`timeoutMs = 3_000`
      for (const match of code.matchAll(/timeoutMs\s*=\s*[\d_]/g)) offenders.push(`${file}: ${match[0]}`)
      // 轮询助手的末尾实参是裸数字：`settle(() => ..., 2_000)` / `waitForEvent(f, 'x', 2_000)`。
      // 按行匹配到最后一个 `)`，避免箭头函数 `() =>` 里的右括号提前截断匹配。
      for (const line of code.split('\n')) {
        if (/\b(?:settle|waitForEvent)\(.*,\s*[\d_]{2,}\s*\)/.test(line)) {
          offenders.push(`${file}: ${line.trim()}`)
        }
        // vi.waitFor 的显式超时
        if (line.includes('vi.waitFor') && /\btimeout:\s*[\d_]/.test(line)) offenders.push(`${file}: vi.waitFor literal`)
      }
    }
    assert.deepEqual(offenders, [], 'polling budgets must come from scaledTimeout, not from literals')
  })

  test('每个轮询助手真的接上了 scaledTimeout（正例）', () => {
    const wired = files.filter(file => readFileSync(join('tests', file), 'utf8').includes('scaledTimeout('))
    for (const expected of [
      'channel/goal-supervisor-channel.spec.ts',
      'channel/side-eval-steer.spec.ts',
      'channel/side-eval-async.spec.ts',
      'channel/goal-supervisor-adversarial.spec.ts',
      'client/timelineSource.spec.ts',
      'client/helpers/kit.ts',
    ]) {
      assert.ok(wired.includes(expected), `${expected} must scale its wait budget`)
    }
  })
})

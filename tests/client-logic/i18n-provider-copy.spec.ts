/**
 * 「CLI 桥接型执行模型」的两条用户可见文案不许点名具体 provider。
 *
 * 判据来自交接卡（`context-redline-handoff`）的既有口径：CLI 桥接型 provider 把
 * 子代理留在它自己的 CLI 里，编队页与督导看不到委派；视觉 / 画面任务应派给
 * **多模态**子代理。文案写成「多模态子代理」才与具体厂商解耦；写回 `agy` 就是把
 * 某一家实现钉成契约，换 provider 后文案立刻失真。
 *
 * 断言按需求写，不按实现写：幸存 key `supervisor.executorBridgeWarn`（SupervisorDock
 * 执行模型提示）在 zh / en 双字典都存在、zh 含「多模态子代理」、
 * en 含 `multimodal subagent`，且两条文案都不含 `/agy|antigravity/i`。负例先证明
 * 匹配器能命中旧文案样例，再证明字典里零命中，避免「零命中」只是匹配器写错。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'

const KEYS = ['supervisor.executorBridgeWarn'] as const

/** 具体厂商名（`agy` 是 antigravity 的 CLI 缩写）——任何用户可见文案都不该出现。 */
const PROVIDER_NAME = /agy|antigravity/i

describe('CLI 桥接文案（用户可见）', () => {
  test('key 在 zh / en 双字典中都存在', () => {
    for (const key of KEYS) {
      assert.equal(typeof DICT_ZH[key], 'string', `DICT_ZH 缺 key：${key}`)
      assert.equal(typeof DICT_EN[key], 'string', `DICT_EN 缺 key：${key}`)
      assert.ok(DICT_ZH[key].length > 0, `DICT_ZH 的 ${key} 不能为空`)
      assert.ok(DICT_EN[key].length > 0, `DICT_EN 的 ${key} 不能为空`)
    }
  })

  test('zh 写「多模态子代理」，en 写 multimodal subagent，且判据本身保留', () => {
    for (const key of KEYS) {
      assert.ok(DICT_ZH[key].includes('多模态子代理'), `zh 文案没写多模态子代理：${key}`)
      assert.ok(DICT_EN[key].includes('multimodal subagent'), `en 文案没写 multimodal subagent：${key}`)
      // 去点名不等于去掉判据：CLI 桥接这个原因必须还在，否则用户不知道为什么被提醒。
      assert.ok(DICT_ZH[key].includes('CLI 桥接型'), `zh 文案丢了 CLI 桥接判据：${key}`)
      assert.ok(DICT_EN[key].includes('CLI-bridge'), `en 文案丢了 CLI-bridge 判据：${key}`)
    }
  })

  test('zh / en 文案都不点名 provider', () => {
    // 先证明匹配器真的能命中旧文案，再证明字典里零命中。
    const legacy = [
      'CLI 桥接型执行模型……视觉/画面任务再显式派给 agy 子代理。',
      'The executor is a CLI-bridge model……Delegate visual work to an agy subagent explicitly.',
      'an antigravity executor must warn even with no explicit route',
    ]
    for (const sample of legacy) {
      assert.ok(PROVIDER_NAME.test(sample), `匹配器必须能认出旧文案：${sample}`)
    }
    for (const key of KEYS) {
      assert.ok(!PROVIDER_NAME.test(DICT_ZH[key]), `zh 文案又点名了 provider：${key}`)
      assert.ok(!PROVIDER_NAME.test(DICT_EN[key]), `en 文案又点名了 provider：${key}`)
    }
  })
})

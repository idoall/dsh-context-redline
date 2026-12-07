// 方案 A 的模型偏好记忆（`src/client/actionCardPrefs.ts`）——纯逻辑，无浏览器。
//
// 行为格 C4：记忆命中即回填；记忆里的模型已不在本机目录时**优雅回落**并提示，
// 绝不把已经消失的 provider/model 发出去。
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  HANDOFF_PREFS_KEY,
  isListed,
  readModelPrefs,
  resolvePrefsAgainstCatalog,
  writeModelPrefs,
  type PrefStorage,
} from '../../src/client/actionCardPrefs'
import type { CarrierModelOption } from '../../src/client/redlineChannel'

function memoryStorage(initial: Record<string, string> = {}): PrefStorage & { readonly bag: Record<string, string> } {
  const bag: Record<string, string> = { ...initial }
  return {
    bag,
    getItem(key) { return bag[key] ?? null },
    setItem(key, value) { bag[key] = value },
    removeItem(key) { delete bag[key] },
  }
}

const models: CarrierModelOption[] = [
  { provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'A1', efforts: [{ id: 'low', name: 'Low' }] },
  { provider: 'provider-b', providerName: 'B', model: 'model-b', modelName: 'B1', efforts: [] },
]

describe('handoff model prefs', () => {
  test('the storage key is namespaced by this plugin', () => {
    assert.equal(HANDOFF_PREFS_KEY, 'dsh-context-redline:action-card-model-prefs')
    assert.ok(HANDOFF_PREFS_KEY.startsWith('dsh-context-redline:'))
  })

  test('a missing, empty or corrupt entry is "no memory", never a crash', () => {
    assert.equal(readModelPrefs(null), null)
    assert.equal(readModelPrefs(memoryStorage()), null)
    for (const raw of ['', 'not json', '[]', 'null', '42', '{"evaluator":{}}', '{"evaluator":{"provider":"p"}}']) {
      assert.equal(readModelPrefs(memoryStorage({ [HANDOFF_PREFS_KEY]: raw })), null, raw)
    }
  })

  test('a written memory reads back field by field', () => {
    const storage = memoryStorage()
    writeModelPrefs(storage, {
      evaluator: { provider: 'provider-a', model: 'model-a' },
      evaluatorEffort: 'high',
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallbackEffort: 'low',
      executorFallback: { provider: 'provider-a', model: 'model-a' },
      executorFallbackEffort: 'high',
      visual: { provider: 'provider-a', model: 'model-a' },
      visualEffort: 'low',
    })
    assert.equal(storage.bag[HANDOFF_PREFS_KEY]?.includes('provider-a'), true)
    assert.deepEqual(readModelPrefs(storage), {
      evaluator: { provider: 'provider-a', model: 'model-a' },
      evaluatorEffort: 'high',
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallbackEffort: 'low',
      executorFallback: { provider: 'provider-a', model: 'model-a' },
      executorFallbackEffort: 'high',
      visual: { provider: 'provider-a', model: 'model-a' },
      visualEffort: 'low',
    })
  })

  test('a route the live catalogue no longer lists is dropped and named', () => {
    assert.equal(isListed({ provider: 'provider-a', model: 'model-a' }, models), true)
    assert.equal(isListed({ provider: 'provider-a', model: 'gone' }, models), false)
    assert.equal(isListed(undefined, models), true)

    const resolved = resolvePrefsAgainstCatalog({
      evaluator: { provider: 'provider-a', model: 'gone' },
      evaluatorEffort: 'high',
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallbackEffort: 'low',
      executorFallback: { provider: 'provider-a', model: 'gone-exec-fb' },
      executorFallbackEffort: 'high',
      visual: { provider: 'provider-a', model: 'gone-vis' },
      visualEffort: 'low',
    }, models)
    // The effort belongs to the vanished model: keeping it would pair a level with
    // "follow the main session", which never advertised that level.
    assert.deepEqual(resolved.prefs, {
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallbackEffort: 'low',
    })
    assert.deepEqual(resolved.stale, ['provider-a/gone', 'provider-a/gone-exec-fb', 'provider-a/gone-vis'])
  })

  test('a live memory is untouched', () => {
    const prefs = { evaluator: { provider: 'provider-b', model: 'model-b' } }
    const resolved = resolvePrefsAgainstCatalog(prefs, models)
    assert.deepEqual(resolved.prefs, prefs)
    assert.deepEqual(resolved.stale, [])
    assert.deepEqual(resolvePrefsAgainstCatalog(null, models), { prefs: {}, stale: [] })
  })

  test('writing an empty preference clears the stored memory (write -> clear round-trip)', () => {
    const storage = memoryStorage()
    writeModelPrefs(storage, { evaluator: { provider: 'provider-a', model: 'model-a' } })
    assert.ok(readModelPrefs(storage) !== null)
    writeModelPrefs(storage, {})
    assert.equal(readModelPrefs(storage), null)
    assert.equal(storage.bag[HANDOFF_PREFS_KEY], undefined)
  })
})

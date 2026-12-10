// 方案 A 的模型偏好记忆（`src/client/actionCardPrefs.ts`）——纯逻辑，无浏览器。
//
// 行为格 C4：记忆命中即回填；记忆里的模型已不在本机目录时**优雅回落**并提示，
// 绝不把已经消失的 provider/model 发出去。
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  HANDOFF_PREFS_KEY,
  isListed,
  preselectExecutorOf,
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

// ---------------------------------------------------------------------------
// E1–E4 · 执行模型的四档预选优先级（docs/26 §二十）
//
// 这是一条"优先级链"，所以断言写成"同一份目录与偏好，只换输入"的对照：
// 任何一格写错，相邻两格就会说出互相矛盾的话。
// ---------------------------------------------------------------------------

describe('executor preselect priority (docs/26 §二十 E1–E4)', () => {
  const catalog: CarrierModelOption[] = [
    { provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'A1', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    { provider: 'provider-b', providerName: 'B', model: 'model-b', modelName: 'B1', efforts: [{ id: 'medium', name: 'Medium' }] },
  ]

  test('E1 an explicit remembered executor wins', () => {
    const resolved = resolvePrefsAgainstCatalog({
      executor: { provider: 'provider-b', model: 'model-b' },
      executorEffort: 'medium',
    }, catalog)
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolved,
      sessionModel: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      suggestedEffort: 'low',
    })
    assert.equal(chosen.index, 1, '偏好是人的显式选择，优先于"跟随会话"')
    assert.equal(chosen.effort, 'medium')
    assert.equal(chosen.following, false)
    assert.equal(chosen.sessionModelUnavailable, false)
  })

  test('E1 a remembered effort the model does not offer falls back to the recommendation', () => {
    const resolved = resolvePrefsAgainstCatalog({
      executor: { provider: 'provider-b', model: 'model-b' },
      executorEffort: 'high',
    }, catalog)
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolved,
      sessionModel: undefined,
      suggestedEffort: 'medium',
    })
    assert.equal(chosen.index, 1)
    assert.equal(chosen.effort, 'medium', 'model-b 没有 high，回退到推荐值')
  })

  test('E2 without a preference the source session model is selected', () => {
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      suggestedEffort: 'low',
    })
    assert.equal(chosen.index, 0)
    assert.equal(chosen.effort, 'high', '会话自己的等级优先于卡片推荐')
    assert.equal(chosen.following, true)
    assert.equal(chosen.sessionModelUnavailable, false)
  })

  test('E2 the session effort must belong to the model, or the recommendation is used', () => {
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' },
      suggestedEffort: 'medium',
    })
    assert.equal(chosen.index, 1)
    assert.equal(chosen.effort, 'medium')
  })

  test('E2 an absent session effort falls back to the recommendation, then to empty', () => {
    const withSuggestion = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: { provider: 'provider-a', model: 'model-a' },
      suggestedEffort: 'low',
    })
    assert.equal(withSuggestion.effort, 'low')
    const bare = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: { provider: 'provider-a', model: 'model-a' },
    })
    assert.equal(bare.effort, '')
  })

  test('E3 a session model the catalogue no longer lists is NOT silently replaced', () => {
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: { provider: 'provider-z', model: 'model-z', reasoningEffort: 'high' },
      suggestedEffort: 'low',
    })
    assert.equal(chosen.index, -1, '绝不乱选第一个模型')
    assert.equal(chosen.sessionModelUnavailable, true, '必须当场告诉人该怎么改')
    assert.equal(chosen.following, true)
  })

  test('E4 no session model at all is simply "not selected"', () => {
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolvePrefsAgainstCatalog(null, catalog),
      sessionModel: undefined,
    })
    assert.equal(chosen.index, -1)
    assert.equal(chosen.effort, '')
    assert.equal(chosen.sessionModelUnavailable, false, '没有可解释的对象时不要造一条提示')
  })

  test('E1 a stale remembered executor is dropped before it can win', () => {
    const resolved = resolvePrefsAgainstCatalog({
      executor: { provider: 'provider-gone', model: 'model-gone' },
      executorEffort: 'high',
    }, catalog)
    assert.deepEqual(resolved.prefs, {}, '目录里没有的条目整套丢弃（含它的 effort）')
    assert.deepEqual(resolved.stale, ['provider-gone/model-gone'])
    const chosen = preselectExecutorOf({
      models: catalog,
      prefs: resolved,
      sessionModel: { provider: 'provider-a', model: 'model-a' },
    })
    assert.equal(chosen.index, 0, '回落到跟随会话')
    assert.equal(chosen.following, true)
  })

  test('E7/E8 the executor preference round-trips through storage', () => {
    const storage = memoryStorage()
    writeModelPrefs(storage, { executor: { provider: 'provider-b', model: 'model-b' }, executorEffort: 'medium' })
    assert.deepEqual(readModelPrefs(storage), {
      executor: { provider: 'provider-b', model: 'model-b' },
      executorEffort: 'medium',
    })
    // E8：清除就是清除，存储里不再有这两个键。
    writeModelPrefs(storage, { evaluator: { provider: 'provider-a', model: 'model-a' } })
    const back = readModelPrefs(storage)
    assert.equal(back?.executor, undefined)
    assert.equal(back?.executorEffort, undefined)
  })
})

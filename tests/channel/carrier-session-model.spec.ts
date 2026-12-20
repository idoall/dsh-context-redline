/**
 * `carrier.models` 多带一个「发起会话此刻的模型」（`docs/26` §二十 E5–E6、E11）。
 *
 * 这里测的是**宿主处理函数本身**（不是整条通道）：读会话模型必须与 `anchor.start`
 * 继承模型走同一份事实（`confirmedConfigOf`），否则卡片预选 A、发车继承 B。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { readCarrierModels } from '../../src/host/redline-carrier-ops'

interface SessionModel {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

const LLM = {
  listProviders: () => [{ id: 'provider-a', name: 'A' }],
  listModels: async (provider: string) => [{ id: `model-${provider}`, name: 'M' }],
  resolveModelInfo: async (provider: string, model: string) => ({
    provider,
    model,
    reasoning: { efforts: [{ id: 'low', name: 'Low' }] },
  }),
}

function ctxOf(options: { readonly llm?: boolean; readonly agent?: Record<string, unknown> | null } = {}): Context {
  const agent = options.agent === undefined
    ? { id: 'source', session: { header: { agentPreset: 'standard' } }, options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' } }
    : options.agent
  return {
    get(name: string) {
      if (name === 'llm') return options.llm === false ? undefined : LLM
      if (name === 'agents') return { get: () => agent ?? undefined }
      if (name === 'agentPresets') return { presetForSession: () => 'standard' }
      return undefined
    },
  } as unknown as Context
}

async function modelsOf(ctx: Context, call: Record<string, unknown>) {
  const answer = await readCarrierModels({ ctx, call: { op: 'carrier.models', ...call } })
  assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
  return (answer.ok ? answer.value : {}) as { models?: unknown[]; sessionModel?: SessionModel }
}

describe('carrier.models · the source session model (docs/26 §二十)', () => {
  test('E6 without a sessionId the historical shape is byte-for-byte unchanged', async () => {
    const value = await modelsOf(ctxOf(), {})
    assert.equal(Array.isArray(value.models), true)
    assert.equal('sessionModel' in value, false, '旧客户端的回答里不该多出一个键')
  })

  test('E5 a readable session answers the model it is really using', async () => {
    const value = await modelsOf(ctxOf(), { sessionId: 'source' })
    assert.deepEqual(value.sessionModel, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
    assert.equal(Array.isArray(value.models), true, '模型目录照常返回')
  })

  test('E5/E11 the not-specified sentinel is omitted, never sent as a level', async () => {
    const ctx = ctxOf({
      agent: { id: 'source', session: { header: { agentPreset: 'standard' } }, options: { provider: 'provider-a', model: 'model-a' } },
    })
    const value = await modelsOf(ctx, { sessionId: 'source' })
    assert.deepEqual(value.sessionModel, { provider: 'provider-a', model: 'model-a' })
    assert.equal('reasoningEffort' in (value.sessionModel ?? {}), false)
  })

  test('E5 an unreadable session omits the key instead of failing the catalogue', async () => {
    const value = await modelsOf(ctxOf({ agent: null }), { sessionId: 'gone' })
    assert.equal(Array.isArray(value.models), true, '读不到会话模型不能把模型列表一起弄丢')
    assert.equal('sessionModel' in value, false)
  })

  test('the catalogue still fails loudly when the model directory itself is missing', async () => {
    const answer = await readCarrierModels({ ctx: ctxOf({ llm: false }), call: { op: 'carrier.models' } })
    assert.equal(answer.ok, false)
  })
})

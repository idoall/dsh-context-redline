/**
 * 宿主只读查询「本会话上一张同类卡」（`docs/26` §二十一 K1/K4/K5/K7/K10）。
 *
 * 这里直接调 `guard.preflight` 的处理函数，把 `actionCards` 服务当成**唯一的假件**：
 * 真实的预检逻辑、真实的请求解析都跑一遍。断言只看两个可观察量：回答里有没有
 * `previousPlan`、它是哪一张卡的投影。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { guardPreflight } from '../../src/host/redline-preflight-ops'
import { SUPERVISED_HANDOFF_ACTION } from '../../src/shared/redline-action-card'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface Proposal {
  readonly cardId: string
  readonly action: string
  readonly title: string
  readonly brief: string
  readonly details: Record<string, unknown>
}

function detailsOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    firstTask: '先读计划',
    goal: '目标 A',
    acceptance: '验收 A',
    discipline: '纪律 A',
    tasks: [{ id: 'T1', title: '任务一', acceptance: ['做完'], scope: ['src'] }],
    probes: [],
    ...over,
  }
}

function proposal(cardId: string, over: Record<string, unknown> = {}, action = SUPERVISED_HANDOFF_ACTION): Proposal {
  return { cardId, action, title: `卡 ${cardId}`, brief: '一句话', details: detailsOf(over) }
}

function ctxOf(proposals: readonly Proposal[], options: { readonly service?: boolean } = {}): Context {
  const agents = {
    get: (id: string) => (id === 'session-1'
      ? { id, session: { header: { cwd: '/tmp' } }, options: { provider: 'p', model: 'm' } }
      : undefined),
  }
  const byCard: Record<string, Proposal> = {}
  for (const entry of proposals) byCard[entry.cardId] = entry
  return {
    get(name: string) {
      if (name === 'agents') return agents
      if (name === 'actionCards') {
        if (options.service === false) return undefined
        return { view: () => ({ proposals: byCard, decisions: {} }) }
      }
      if (name === 'dshHomePath') return (...segments: string[]) => join(tmpdir(), 'irrelevant', ...segments)
      return undefined
    },
  } as unknown as Context
}

async function preflightOf(ctx: Context, call: Record<string, unknown>) {
  const cwd = await mkdtemp(join(tmpdir(), 'prior-card-'))
  roots.push(cwd)
  const answer = await guardPreflight({
    ctx,
    call: { op: 'guard.preflight', sessionId: 'session-1', cwd, tasks: [], probes: [], ...call },
  })
  assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
  return (answer.ok ? answer.value : {}) as { previousPlan?: { goal?: string } }
}

describe('previous same-kind card lookup (docs/26 §二十一)', () => {
  test('K1 without a cardId the historical answer is unchanged', async () => {
    const value = await preflightOf(ctxOf([proposal('c1'), proposal('c2')]), {})
    assert.equal('previousPlan' in value, false)
  })

  test('K1 no earlier card means no comparison at all', async () => {
    const value = await preflightOf(ctxOf([proposal('c1')]), { cardId: 'c1' })
    assert.equal('previousPlan' in value, false)
  })

  test('K2 the card BEFORE the current one is the one compared', async () => {
    const value = await preflightOf(
      ctxOf([proposal('c1', { goal: '最早' }), proposal('c2', { goal: '上一版' }), proposal('c3', { goal: '本版' })]),
      { cardId: 'c3' },
    )
    assert.equal(value.previousPlan?.goal, '上一版')
  })

  test('K4 an invalid earlier card is skipped, never treated as "the previous version"', async () => {
    const broken = proposal('c2', { tasks: [] })   // 空任务表：schema 必拒
    const value = await preflightOf(ctxOf([proposal('c1', { goal: '最早' }), broken, proposal('c3')]), { cardId: 'c3' })
    assert.equal(value.previousPlan?.goal, '最早')
  })

  test('K5 cards of another action are ignored', async () => {
    const other = proposal('c2', { goal: '别的动作' }, 'some-other:action')
    const value = await preflightOf(ctxOf([proposal('c1', { goal: '最早' }), other, proposal('c3')]), { cardId: 'c3' })
    assert.equal(value.previousPlan?.goal, '最早')
  })

  test('K7 a card that is not in the session view yields nothing (never a guess)', async () => {
    const value = await preflightOf(ctxOf([proposal('c1')]), { cardId: 'pasted-from-elsewhere' })
    assert.equal('previousPlan' in value, false)
  })

  test('K10 a host without actionCards simply has no comparison', async () => {
    const value = await preflightOf(
      ctxOf([proposal('c1'), proposal('c2')], { service: false }),
      { cardId: 'c2' },
    )
    assert.equal('previousPlan' in value, false)
  })
})

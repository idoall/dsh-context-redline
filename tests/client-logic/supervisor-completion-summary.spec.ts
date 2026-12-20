/** 任务完成汇总的线协议：合法保留、非法整块丢弃、旧摘要无键。 */

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { supervisorSummaryOf } from '../../src/client/redlineChannel'

const base = {
  runId: 'r', phase: 'completed', status: 'completed', goal: 'g', parallel: 1, enforcement: 'enforce',
  done: 1, total: 1, tasks: [], pendingRequests: 0, updatedAt: 1,
}

function validCompletion(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    elapsedMs: 3_600_000,
    createdAt: 1_000,
    completedAt: 3_601_000,
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 3_000,
    cacheWriteTokens: 400,
    totalTokens: 4_600,
    complete: true,
    sessions: [
      {
        role: 'main', sessionId: 's-main', model: 'm-main', elapsedMs: 3_600_000,
        inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 400,
        totalTokens: 4_600, tokensAvailable: true,
      },
      {
        role: 'subagent', sessionId: 's-child', name: 'worker', purpose: '实现功能', model: 'm-child',
        elapsedMs: 500, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4,
        totalTokens: 10, tokensAvailable: true,
      },
    ],
    ...over,
  }
}

describe('supervisorSummaryOf completionSummary', () => {
  test('keeps a valid completion summary field by field', () => {
    const parsed = supervisorSummaryOf({ ...base, completionSummary: validCompletion() })
    const summary = parsed?.completionSummary
    assert.ok(summary !== undefined)
    assert.equal(summary.elapsedMs, 3_600_000)
    assert.equal(summary.createdAt, 1_000)
    assert.equal(summary.completedAt, 3_601_000)
    assert.equal(summary.inputTokens, 1_000)
    assert.equal(summary.outputTokens, 200)
    assert.equal(summary.cacheReadTokens, 3_000)
    assert.equal(summary.cacheWriteTokens, 400)
    assert.equal(summary.totalTokens, 4_600)
    assert.equal(summary.complete, true)
    assert.equal('missingSessions' in summary, false)
    assert.equal(summary.sessions.length, 2)
    const main = summary.sessions[0]!
    assert.equal(main.role, 'main')
    assert.equal(main.sessionId, 's-main')
    assert.equal(main.model, 'm-main')
    assert.equal(main.tokensAvailable, true)
    const child = summary.sessions[1]!
    assert.equal(child.role, 'subagent')
    assert.equal(child.name, 'worker')
    assert.equal(child.purpose, '实现功能')
    assert.equal(child.elapsedMs, 500)
  })

  test('accepts incomplete summaries and bounds strings / arrays', () => {
    const longName = 'x'.repeat(400)
    const parsed = supervisorSummaryOf({
      ...base,
      completionSummary: validCompletion({
        complete: false,
        inputTokens: undefined, outputTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined, totalTokens: undefined,
        missingSessions: ['s-child'],
        sessions: [
          { role: 'main', sessionId: 's-main', tokensAvailable: false, elapsedMs: 10 },
          { role: 'subagent', sessionId: 's-child', name: longName, tokensAvailable: false },
        ],
      }),
    })
    const summary = parsed?.completionSummary
    assert.ok(summary !== undefined)
    assert.equal(summary.complete, false)
    assert.deepEqual(summary.missingSessions, ['s-child'])
    assert.equal(summary.totalTokens, undefined)
    assert.equal('inputTokens' in summary, false)
    assert.ok((summary.sessions[1]?.name?.length ?? 0) <= 120, 'long strings are bounded')
  })

  test('negative / non-number / missing required numbers drop the whole field', () => {
    const bads: Record<string, unknown>[] = [
      { elapsedMs: -1 },
      { elapsedMs: '3600000' },
      { elapsedMs: Number.NaN },
      { elapsedMs: Number.POSITIVE_INFINITY },
      { createdAt: -1 },
      { completedAt: 'x' },
      { totalTokens: -5 },
      { inputTokens: Number.NaN },
      { elapsedMs: undefined },
      { createdAt: undefined },
      { completedAt: undefined },
      { complete: undefined },
      { complete: 'yes' },
      { sessions: undefined },
      { sessions: [] },
      { sessions: 'nope' },
    ]
    for (const over of bads) {
      const parsed = supervisorSummaryOf({ ...base, completionSummary: validCompletion(over) })
      assert.ok(parsed !== null, 'the rest of the summary survives')
      assert.equal('completionSummary' in parsed, false, `bad completionSummary must be dropped: ${JSON.stringify(over)}`)
    }
  })

  test('bad role / bad row fields / missing session numbers drop the whole field', () => {
    const row = (over: Record<string, unknown>) => ({
      role: 'main', sessionId: 's-main', tokensAvailable: true,
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 10,
      ...over,
    })
    const bads: Record<string, unknown>[][] = [
      [row({ role: 'sub' })],
      [row({ role: 'main' }), row({ role: 'other' })],
      [row({ tokensAvailable: 'true' })],
      [row({ tokensAvailable: true, inputTokens: undefined })],
      [row({ tokensAvailable: true, outputTokens: -1 })],
      [row({ tokensAvailable: true, cacheReadTokens: '3' })],
      [row({ tokensAvailable: true, cacheWriteTokens: Number.POSITIVE_INFINITY })],
      [row({ tokensAvailable: true, totalTokens: Number.NaN })],
      [row({ elapsedMs: -1 })],
      [row({ elapsedMs: '1' })],
      [row({ name: 42 })],
      [row({ sessionId: {} })],
      [row({ role: 'subagent', tokensAvailable: false })], // no main row
    ]
    for (const sessions of bads) {
      const parsed = supervisorSummaryOf({ ...base, completionSummary: validCompletion({ sessions }) })
      assert.ok(parsed !== null)
      assert.equal('completionSummary' in parsed, false, `invalid session row must drop the block: ${JSON.stringify(sessions)}`)
    }
  })

  test('missingSessions must be a bounded string array; oversized session arrays are dropped', () => {
    const badMissing: unknown[] = ['s-child', 5, {}, 'x'.repeat(200)]
    for (const missing of badMissing) {
      const parsed = supervisorSummaryOf({ ...base, completionSummary: validCompletion({ missingSessions: missing }) })
      assert.equal('completionSummary' in (parsed as object), false)
    }
    const tooMany = Array.from({ length: 300 }, (_, index) => `id-${index}`)
    assert.equal('completionSummary' in (supervisorSummaryOf({ ...base, completionSummary: validCompletion({ missingSessions: tooMany }) }) as object), false)
    const manySessions = Array.from({ length: 300 }, (_, index) => ({ role: 'subagent', tokensAvailable: false, sessionId: `s-${index}` }))
    manySessions.unshift({ role: 'main', tokensAvailable: false, sessionId: 's-main' })
    assert.equal('completionSummary' in (supervisorSummaryOf({ ...base, completionSummary: validCompletion({ sessions: manySessions }) }) as object), false)
  })

  test('legacy summary without completionSummary keeps the exact old key set', () => {
    const parsed = supervisorSummaryOf(base)
    assert.ok(parsed !== null)
    assert.equal('completionSummary' in parsed, false)
  })
})

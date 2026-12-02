// The evaluator candidate: what the supervisor tells the independent judge about
// the session it audited. The `antigravity` provider routes every external CLI
// activity through one `agy_tool` call, so a real `write_file` is invisible to a
// plain `write`/`edit` check — the judge then sees no `main_write_paths` at all.

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { candidateOf, probeEvidenceOf } from '../../src/host/goal-supervisor/loop'

function ctxWith(events: readonly unknown[]): { get(name: string): unknown } {
  return {
    get(name: string) {
      if (name !== 'sessionQuery') return undefined
      return { readSession: async () => ({ events }) }
    },
  }
}

function toolCall(name: string, argumentsValue: unknown): unknown {
  return { type: 'tool/call', data: { name, arguments: JSON.stringify(argumentsValue) } }
}

describe('evaluator candidate evidence', () => {
  test('unwraps a replayed Antigravity write and keeps the ordinary write paths', async () => {
    const candidate = await candidateOf(ctxWith([
      toolCall('agy_tool', { run: 'r', step: 3, tool: 'write_file', input: { Path: '/repo/src/a.ts' } }),
      toolCall('agy_tool', { run: 'r', step: 4, tool: 'read_file', input: { Path: '/repo/src/b.ts' } }),
      toolCall('write', { file_path: 'src/c.ts' }),
    ]) as never, 'session-x')
    assert.deepEqual(candidate.writePaths, ['/repo/src/a.ts', 'src/c.ts'])
  })

  test('ignores an agy_tool call that only reads or runs a command', async () => {
    const candidate = await candidateOf(ctxWith([
      toolCall('agy_tool', { run: 'r', step: 5, tool: 'run_command', input: { CommandLine: 'ls -la' } }),
      toolCall('agy_tool', { run: 'r', step: 6, tool: 'read_file', input: { Path: 'docs/plan.md' } }),
    ]) as never, 'session-y')
    assert.deepEqual(candidate.writePaths, [])
  })
})
function assistant(text: string): unknown {
  return { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
}

describe('evaluator candidate: the newest reply wins the budget', () => {
  test('keeps the latest assistant reply (its conclusion) and squeezes the older ones', async () => {
    // The old `assistant.slice(-3).join('\n').slice(0, 4000)` spent the budget
    // from the OLDEST reply forward, so two long replies cut the newest one off
    // entirely — exactly the turn whose claim the judge had to read.
    //
    // v4.0 (contract §4.9) shrank the whole summary budget to 1,200 characters
    // so the initial payload fits 8 KB. The invariant is unchanged: the newest
    // reply owns the budget and keeps its TAIL (the conclusion); older replies
    // get nothing or only their own tail.
    const first = `FIRST_${'a'.repeat(2994)}`
    const second = `SECOND_${'b'.repeat(2993)}`
    const third = `${'c'.repeat(2994)}LATEST_TAIL`
    const candidate = await candidateOf(ctxWith([
      assistant(first), assistant(second), assistant(third),
    ]) as never, 'session-z')
    assert.ok(candidate.summary.includes('LATEST_TAIL'), 'the newest reply must never be the one clipped')
    assert.ok(!candidate.summary.includes(first), 'the oldest reply yields its budget to the newest')
    assert.ok(!candidate.summary.includes('b'.repeat(500)), 'the second reply gets no whole block once the newest owns the budget')
    assert.ok(candidate.summary.length <= 1200, 'the whole summary stays inside the 1,200-character contract budget')
  })

  test('a short newest reply leaves the rest of the budget to the one before it', async () => {
    const first = `FIRST_${'a'.repeat(2994)}`
    const second = 'SHORT_AND_NEWEST'
    const candidate = await candidateOf(ctxWith([assistant(first), assistant(second)]) as never, 'session-w')
    assert.ok(candidate.summary.includes(second))
    assert.ok(candidate.summary.includes('a'.repeat(200)), 'the older reply still contributes its tail')
    assert.ok(candidate.summary.length <= 1200, 'the summary stays inside the 1,200-character budget')
  })
})
function probe(id: string, weight: 'light' | 'heavy') {
  return {
    id,
    taskId: 'T1',
    weight,
    enabled: true,
    spec: { kind: 'command' as const, cmd: 'cargo', args: ['test'] },
  }
}

describe('evaluator candidate: deterministic probe output record', () => {
  test('a heavy probe log keeps both ends of its payload and the trailing summary', () => {
    const log = `${Array.from({ length: 600 }, (_, index) => `running case_${index} ... ok`).join('\n')}\ntest result: ok. 145 passed`
    const evidence = probeEvidenceOf(
      [probe('C1', 'heavy')],
      { C1: { result: 'pass', detail: 'exit 0 (expected 0)', exitCode: 0, sha256: 'a'.repeat(64), output: log } },
      { C1: 1234 },
    )
    const entry = evidence[0]
    assert.ok(entry !== undefined)
    assert.equal(entry.result, 'pass')
    assert.equal(entry.exitCode, 0)
    assert.equal(entry.durationMs, 1234)
    assert.equal(entry.sha256, 'a'.repeat(64))
    assert.ok((entry.outputBytes ?? 0) > 10_000, 'the full payload size is recorded')
    assert.ok((entry.outputExcerpt ?? '').endsWith('test result: ok. 145 passed'), 'the tail of the log must reach the judge')
    assert.ok(Buffer.byteLength(entry.outputExcerpt ?? '', 'utf8') <= 600, 'the excerpt stays inside its 600 B contract budget')
  })

  test('a probe with empty stdout still records a deterministic fact', () => {
    const evidence = probeEvidenceOf(
      [probe('C2', 'light')],
      { C2: { result: 'pass', detail: 'exit 0 (expected 0)', exitCode: 0, sha256: 'b'.repeat(64), output: '' } },
      { C2: 42 },
    )
    const entry = evidence[0]
    assert.ok(entry !== undefined)
    assert.equal(entry.outputBytes, 0, 'an empty payload is stated, never omitted')
    assert.equal(entry.exitCode, 0)
    assert.equal(entry.durationMs, 42)
    assert.equal(entry.sha256, 'b'.repeat(64))
    assert.equal(entry.outputExcerpt, undefined)
    assert.match(entry.spec, /command: cargo test/)
  })
})

describe('evaluator candidate: full-task subagent counting', () => {
  test('counts subagent calls beyond the last 80 events and counts send_message continuations', async () => {
    const padding = Array.from({ length: 90 }, (_, index) => ({
      type: 'tool/call',
      time: 2_000 + index,
      data: { name: 'read', arguments: JSON.stringify({ file_path: `src/f${index}.ts` }) },
    }))
    const candidate = await candidateOf(ctxWith([
      { type: 'tool/call', time: 1_500, data: { name: 'subagent', arguments: JSON.stringify({ name: 't4-uat' }) } },
      ...padding,
      { type: 'tool/call', time: 3_000, data: { name: 'send_message', arguments: JSON.stringify({ agent: 't4-uat', message: 'fix' }) } },
    ]) as never, 'session-long')
    assert.equal(candidate.subagents, 2, '超过 80 条的 subagent 与续接 send_message 都必须计入 subagent_calls')
  })

  test('returns 0 when no subagent, subagent_fork or send_message tool was called', async () => {
    const candidate = await candidateOf(ctxWith([
      toolCall('read', { file_path: 'src/a.ts' }),
      toolCall('grep', { pattern: 'foo' }),
    ]) as never, 'session-no-sub')
    assert.equal(candidate.subagents, 0)
  })
})

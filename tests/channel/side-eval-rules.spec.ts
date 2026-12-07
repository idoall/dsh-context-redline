import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { SideEvalController, type SideEvalNudge } from '../../src/host/goal-supervisor/side-eval'
import { scaledTimeout } from '../shared/test-budget'

type EventData = Record<string, unknown>

function event(type: string, data: EventData = {}): EventData {
  return { type, seq: 1, time: 1_000, data }
}

function turnStart(): EventData {
  return event('turn/start', { turn: 1 })
}

function stepStart(): EventData {
  return event('step/start', { turn: 1, step: 1 })
}

function toolCall(callId: string, name: string, args: EventData): EventData {
  return event('tool/call', { callId, name, arguments: args })
}

function toolResult(callId: string, text: string, extra: EventData = {}): EventData {
  return event('tool/result', {
    message: { role: 'tool', content: [{ type: 'text', text, toolCallId: callId }] },
    ...extra,
  })
}

function failedResult(callId: string, message: string): EventData {
  return event('tool/result', {
    error: message,
    message: { role: 'tool', content: [{ type: 'text', text: message, isError: true, toolCallId: callId }] },
  })
}

function assistant(text: string): EventData {
  return event('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
}

/** The real DSH read envelope: a numbered window plus one of the three footers. */
function readOutput(path: string, start: number, end: number, total?: number, capped = false): string {
  let footer = `(End of file - total ${end} lines)`
  if (capped) footer = `(Output capped. Showing lines ${start}-${end}. Use offset=${end + 1} to continue.)`
  else if (total !== undefined && end < total) footer = `(Showing lines ${start}-${end} of ${total}. Use offset=${end + 1} to continue.)`
  const body = Array.from({ length: end - start + 1 }, (_, index) => `${start + index}: line ${start + index}`).join('\n')
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n\n${footer}\n</content>`
}

function collect(controller: SideEvalController): { readonly seen: SideEvalNudge[]; readonly off: () => void } {
  const seen: SideEvalNudge[] = []
  const off = controller.onNudge(nudge => { seen.push(nudge) })
  return { seen, off }
}

describe('side-eval live activity window', () => {
  test('tracks steps, edits, subagents and the assistant tail', () => {
    const controller = new SideEvalController()
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(stepStart())
    controller.observe(toolCall('w1', 'edit', { file_path: 'src/a.ts' }))
    controller.observe(toolCall('w2', 'edit', { file_path: 'src/a.ts' }))
    controller.observe(toolCall('w3', 'write', { file_path: 'src/b.ts' }))
    controller.observe(toolCall('s1', 'subagent', { prompt: 'probe' }))
    controller.observe(toolResult('s1', 'finished'))
    controller.observe(assistant(`${'x'.repeat(1_500)}TAIL`))
    const snapshot = controller.snapshot()
    assert.equal(snapshot.step, 2)
    assert.equal(snapshot.stepsSinceLastEval, 6)
    assert.equal(snapshot.fileEditHistogram['src/a.ts'], 2)
    assert.equal(snapshot.fileEditHistogram['src/b.ts'], 1)
    assert.equal(snapshot.subagentEvents.calls, 1)
    assert.equal(snapshot.subagentEvents.completed, 1)
    assert.equal(snapshot.consecutiveToolErrors, 0)
    assert.equal(snapshot.lastAssistantSummary.length, 1_200)
    assert.ok(snapshot.lastAssistantSummary.endsWith('TAIL'))
  })

  test('keeps at most 30 summary events no matter how many arrive', () => {
    const controller = new SideEvalController()
    for (let index = 0; index < 100; index += 1) {
      controller.observe(event('mystery/event', { index }))
    }
    const snapshot = controller.snapshot()
    assert.ok(snapshot.events.length <= 30)
    assert.equal(snapshot.events.length, 30)
  })

  test('markEvaluated resets the steps-since-evaluation counter', () => {
    const controller = new SideEvalController()
    controller.observe(stepStart())
    controller.observe(stepStart())
    controller.observe(toolCall('b1', 'bash', { command: 'ls' }))
    assert.equal(controller.snapshot().stepsSinceLastEval, 3)
    controller.markEvaluated()
    assert.equal(controller.snapshot().stepsSinceLastEval, 0)
  })
})

describe('side-eval deterministic rules', () => {
  test('R1 nudges before editing a file whose read was truncated', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    assert.equal(controller.snapshot().truncatedReads.length, 1)
    assert.equal(seen.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'truncated-read')
    const text = seen[0]?.text ?? ''
    assert.ok(text.includes('src/a.ts'))
    assert.ok(text.includes('截断'))
    const message = seen[0]?.message ?? ''
    assert.ok(message.startsWith('<supervisor_nudge>'))
    assert.ok(message.endsWith('</supervisor_nudge>'))
  })

  test('R1 recognizes alternate truncation wording case-insensitively', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 101 }))
    controller.observe(toolResult('r1', '<path>src/a.ts</path>\n<content>\n101: one\n102: two\nOUTPUT TRUNCATED BY BYTES\n</content>'))
    assert.equal(controller.snapshot().truncatedReads.length, 1)
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'truncated-read')
  })

  test('R1 stays quiet once the remaining lines were read to the end', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.observe(stepStart())
    controller.observe(toolCall('r2', 'read', { file_path: 'src/a.ts', offset: 201, limit: 4_800 }))
    controller.observe(toolResult('r2', readOutput('src/a.ts', 201, 5_000, 5_000)))
    assert.equal(controller.snapshot().truncatedReads.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 0)
  })

  test('R1 follows one file and never leaks to another', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.observe(stepStart())
    controller.observe(toolCall('r2', 'read', { file_path: 'src/b.ts', offset: 1 }))
    controller.observe(toolResult('r2', readOutput('src/b.ts', 1, 10, 10)))
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/b.ts' }))
    assert.equal(seen.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('e2', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.ok((seen[0]?.text ?? '').includes('src/a.ts'))
  })

  test('R1 nudges when the assistant claims a truncated file was fully read', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.observe(assistant('我已读完 src/a.ts，结论是这个函数没有问题。'))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'truncated-read')
    assert.ok((seen[0]?.text ?? '').includes('src/a.ts'))
  })

  test('R1 ignores truncation markers coming from non-read tools', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('b1', 'bash', { command: 'tail -n 5 huge.log' }))
    controller.observe(toolResult('b1', '... output truncated by bytes ...'))
    assert.equal(controller.snapshot().truncatedReads.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 0)
  })

  test('R2 nudges at the third consecutive tool error but not at two', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    assert.equal(seen.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('f3', 'bash', { command: 'false' }))
    controller.observe(failedResult('f3', 'exit code 1: still failing'))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'consecutive-tool-errors')
    const text = seen[0]?.text ?? ''
    assert.ok(text.includes('连续 3 次工具报错'))
    assert.ok(text.includes('still failing'))
  })

  test('R2 resets the streak after a successful tool result', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    controller.observe(stepStart())
    controller.observe(toolCall('ok1', 'bash', { command: 'true' }))
    controller.observe(toolResult('ok1', 'ok'))
    for (const round of [3, 4]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    assert.equal(seen.length, 0)
    assert.equal(controller.snapshot().consecutiveToolErrors, 2)
  })

  test('R3 nudges on the fourth edit of one file when no verification ran', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2, 3]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`e${round}`, 'edit', { file_path: 'src/a.ts' }))
    }
    assert.equal(seen.length, 0)
    controller.observe(stepStart())
    controller.observe(toolCall('e4', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'file-thrash')
    const text = seen[0]?.text ?? ''
    assert.ok(text.includes('src/a.ts'))
    assert.ok(text.includes('4 次'))
    assert.ok(text.includes('未运行验证'))
  })

  test('R3 stays quiet when a verification command ran inside the window', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2, 3]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`e${round}`, 'edit', { file_path: 'src/a.ts' }))
    }
    controller.observe(stepStart())
    controller.observe(toolCall('v1', 'bash', { command: 'pnpm vitest run tests/channel' }))
    controller.observe(toolResult('v1', 'passed'))
    controller.observe(stepStart())
    controller.observe(toolCall('e4', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 0)
  })

  test('R1 keeps protecting a file when the paged read was itself truncated', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.observe(stepStart())
    controller.observe(toolCall('r2', 'read', { file_path: 'src/a.ts', offset: 201, limit: 200 }))
    controller.observe(toolResult('r2', readOutput('src/a.ts', 201, 400, 5_000)))
    const reads = controller.snapshot().truncatedReads
    assert.equal(reads.length, 1)
    assert.equal(reads[0]?.atOffset, 201)
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
  })

  test('R1 matches the same file across absolute and relative spellings', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: '/repo/src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('/repo/src/a.ts', 1, 200, 5_000)))
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'truncated-read')
  })

  test('R2 fires again at the sixth consecutive error when the turn still has budget', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2, 3, 4, 5, 6]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    assert.equal(seen.length, 2)
    assert.equal(seen[0]?.step, 3)
    assert.equal(seen[1]?.step, 6)
  })

  test('R3 forgets edits that fell outside the eight-step window', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2, 3]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`e${round}`, 'edit', { file_path: 'src/a.ts' }))
    }
    for (let step = 0; step < 7; step += 1) controller.observe(stepStart())
    controller.observe(toolCall('e4', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 0)
    assert.equal(controller.snapshot().fileEdits.length, 2)
  })

  test('R3 ignores a verification that fell outside the window', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('v1', 'bash', { command: 'pnpm vitest run' }))
    controller.observe(toolResult('v1', 'passed'))
    for (let step = 0; step < 8; step += 1) controller.observe(stepStart())
    for (const round of [1, 2, 3, 4]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`e${round}`, 'edit', { file_path: 'src/a.ts' }))
    }
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'file-thrash')
  })
})

describe('side-eval throttling', () => {
  test('never delivers a third nudge in the same turn', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts']
    for (const [index, file] of files.entries()) {
      controller.observe(stepStart())
      controller.observe(toolCall(`r${index}`, 'read', { file_path: file, offset: 1, limit: 200 }))
      controller.observe(toolResult(`r${index}`, readOutput(file, 1, 200, 5_000)))
    }
    for (const [index, file] of files.entries()) {
      controller.observe(stepStart())
      controller.observe(toolCall(`e${index}`, 'edit', { file_path: file }))
    }
    assert.equal(seen.length, 2)
    assert.ok(seen.every(nudge => nudge.rule === 'truncated-read'))
  })

  test('dedupes a finding for five steps and resets the turn budget on turn/start', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.observe(stepStart())
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('e2', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(stepStart())
    controller.observe(stepStart())
    controller.observe(stepStart())
    controller.observe(toolCall('e3', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 2)
    assert.equal(seen[1]?.step, 7)
  })
})

describe('side-eval robustness', () => {
  test('unknown event types and malformed payloads never throw or nudge', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    const malformed: unknown[] = [
      null, undefined, 42, 'text', {},
      { type: 42 },
      { type: 'tool/call', data: null },
      { type: 'tool/call', data: { name: 7, arguments: 'nope' } },
      { type: 'tool/call', data: { name: 'edit', arguments: { file_path: 7 } } },
      { type: 'tool/result', data: { message: 5 } },
      { type: 'tool/result', data: { message: { content: [null, { type: 'text', text: 7 }] } } },
      { type: 'assistant/message', data: { message: null } },
      { type: 'step/start', data: 'bad' },
      { type: 'turn/start', data: [1] },
    ]
    for (const payload of malformed) {
      assert.doesNotThrow(() => { controller.observe(payload) })
    }
    assert.equal(seen.length, 0)
    const snapshot = controller.snapshot()
    assert.equal(snapshot.truncatedReads.length, 0)
    assert.equal(snapshot.fileEdits.length, 0)
  })

  test('an unsubscribed listener stops receiving nudges', () => {
    const controller = new SideEvalController()
    const { seen, off } = collect(controller)
    controller.observe(turnStart())
    for (const round of [1, 2, 3]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    assert.equal(seen.length, 1)
    off()
    controller.observe(turnStart())
    for (const round of [4, 5, 6]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    assert.equal(seen.length, 1)
    assert.equal(controller.snapshot().consecutiveToolErrors, 6)
  })

  test('accepts the session/event emit signature and ignores the session argument', () => {
    const controller = new SideEvalController()
    const { seen } = collect(controller)
    const session = { sessionId: 'session-1' }
    controller.handleSessionEvent(session, turnStart())
    controller.handleSessionEvent(session, stepStart())
    controller.handleSessionEvent(session, toolCall('r1', 'read', { file_path: 'src/a.ts', offset: 1, limit: 200 }))
    controller.handleSessionEvent(session, toolResult('r1', readOutput('src/a.ts', 1, 200, 5_000)))
    controller.handleSessionEvent(session, stepStart())
    controller.handleSessionEvent(session, toolCall('e1', 'edit', { file_path: 'src/a.ts' }))
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.rule, 'truncated-read')
  })

  test('a throwing listener cannot break observation or the other listeners', () => {
    const controller = new SideEvalController()
    const delivered: SideEvalNudge[] = []
    controller.onNudge(() => { throw new Error('listener boom') })
    controller.onNudge(nudge => { delivered.push(nudge) })
    controller.observe(turnStart())
    for (const round of [1, 2]) {
      controller.observe(stepStart())
      controller.observe(toolCall(`f${round}`, 'bash', { command: 'false' }))
      controller.observe(failedResult(`f${round}`, 'exit code 1'))
    }
    controller.observe(stepStart())
    controller.observe(toolCall('f3', 'bash', { command: 'false' }))
    assert.doesNotThrow(() => { controller.observe(failedResult('f3', 'exit code 1')) })
    assert.equal(delivered.length, 1)
  })

  test('prunes stale truncated reads once the sliding window advances past editWindowSteps', () => {
    const controller = new SideEvalController({ editWindowSteps: 4 })
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/old-task.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/old-task.ts', 1, 200, 5_000)))
    assert.equal(controller.snapshot().truncatedReads.length, 1)
    // Steps 2, 3, 4 are still within the 4-step window (cutoff = 4 - 3 = 1).
    for (let i = 0; i < 3; i += 1) controller.observe(stepStart())
    assert.equal(controller.snapshot().truncatedReads.length, 1, '窗口内截断读必须保留')
    // Step 5 moves cutoff to 2, expiring the step-1 truncated read.
    controller.observe(stepStart())
    assert.equal(controller.snapshot().truncatedReads.length, 0, '超出窗口的旧截断读必须过期清理')
  })

  test('resetTaskWindow clears previous task truncated reads, edits and verifications', () => {
    const controller = new SideEvalController()
    controller.observe(turnStart())
    controller.observe(stepStart())
    controller.observe(toolCall('r1', 'read', { file_path: 'src/t1.ts', offset: 1, limit: 200 }))
    controller.observe(toolResult('r1', readOutput('src/t1.ts', 1, 200, 5_000)))
    controller.observe(toolCall('e1', 'edit', { file_path: 'src/t1.ts' }))
    controller.observe(toolCall('v1', 'bash', { command: 'pnpm test' }))
    assert.equal(controller.snapshot().truncatedReads.length, 1)
    assert.equal(controller.snapshot().fileEdits.length, 1)
    assert.equal(controller.snapshot().verifications.length, 1)
    controller.resetTaskWindow()
    const after = controller.snapshot()
    assert.equal(after.truncatedReads.length, 0)
    assert.equal(after.fileEdits.length, 0)
    assert.equal(after.verifications.length, 0)
  })
})

// ── 阶段1 · 运行态硬刹车与 enforce 低噪（docs/17 §23.2 S1/S3）─────────────────
//
// These belong in the RULES lane because they are the controller's own gates,
// not the model's wording: a finished run and an enforce-mode empty window must
// be decided without asking a model.

function verdictBody(overrides: EventData): string {
  return JSON.stringify({
    status: 'on_track', confidence: 'high', alignment: 'aligned',
    finding: '', nudge: '', ...overrides,
  })
}

function gatedController(
  payload: string,
  options: { readonly enforcement?: 'warn-only' | 'enforce'; readonly completed?: () => boolean } = {},
) {
  const calls: string[] = []
  const delivered: string[] = []
  const events: { type: string }[] = []
  const prepareCall = async (config: Record<string, unknown>) => ({
    config: { ...config, provider: 'p', model: 'm', temperature: 0 },
    stream: () => (async function* () {
      calls.push('call')
      yield { type: 'text-delta', index: 0, text: payload }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
    })(),
  })
  const controller = new SideEvalController({
    llm: { prepareCall: prepareCall as never, routes: [{ provider: 'p', model: 'm' }] },
    frozenCard: {
      goal: '只改 src/', acceptance: '测试通过', discipline: 'TDD', goalHash: 'h',
      ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    },
    deliver: (message: string) => { delivered.push(message) },
    onEvent: (event: { type: string }) => { events.push(event) },
    cooldownMs: 0,
    ...(options.completed === undefined ? {} : { completed: options.completed }),
  })
  return { controller, calls, delivered, events }
}

async function until(predicate: () => boolean, timeoutMs = scaledTimeout(1_500)): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise<void>(resolve => { setTimeout(resolve, 5) })
  }
}

function feedTrigger(controller: SideEvalController): void {
  controller.observe(turnStart())
  for (let index = 0; index < 24; index += 1) controller.observe(stepStart())
}

describe('side-eval runtime gates (阶段1 S1/S3)', () => {
  test('S1: a completed run never calls the model or records a nudge', async () => {
    const h = gatedController(verdictBody({ status: 'drifting', nudge: '回到目标' }), { completed: () => true })
    feedTrigger(h.controller)
    await new Promise<void>(resolve => { setTimeout(resolve, 60) })
    assert.equal(h.calls.length, 0)
    assert.equal(h.delivered.length, 0)
    assert.equal(h.events.length, 0)
  })

  test('S3: enforce mode ignores an empty main-session window but keeps a spinning verdict', async () => {
    const quiet = gatedController(verdictBody({
      status: 'missing_verification', finding: 'file_edits=[]', nudge: '请运行测试',
    }), { enforcement: 'enforce' })
    feedTrigger(quiet.controller)
    await until(() => quiet.calls.length > 0)
    assert.equal(quiet.calls.length, 1, 'the evaluator may still look')
    assert.equal(quiet.delivered.length, 0, 'empty main-session edits are expected in enforce mode')

    const spinning = gatedController(verdictBody({
      status: 'spinning', finding: '同一处改动重复', nudge: '换一种做法',
    }), { enforcement: 'enforce' })
    feedTrigger(spinning.controller)
    await until(() => spinning.delivered.length > 0)
    assert.equal(spinning.delivered.length, 1, 'spinning is a real watchdog signal')
  })

  test('P3: a non-user source on user/message is not treated as a human instruction', async () => {
    const h = gatedController(verdictBody({ status: 'drifting', nudge: '回到目标' }))
    h.controller.observe(turnStart())
    h.controller.observe(event('user/message', {
      content: [{ type: 'text', text: 'system notice, not a human instruction' }],
      source: { kind: 'system' },
    }))
    feedTrigger(h.controller)
    await until(() => h.delivered.length > 0)
    assert.equal(h.delivered.length, 1, 'a non-user source must not silence the next legitimate verdict')
  })
})

/**
 * PTC (Code Mode) telemetry: the model only produces `tool/call(run_code)` and
 * `tool/result`; every nested `tools.*` call is persisted as
 * `tool/ptc-dispatch-start` / `tool/ptc-dispatch` with a `subCallId`.
 *
 *   - R8: a successful PTC `send_message` dispatch marks `worker-1` as an active
 *         background subagent (turn-stopping waits); a failed dispatch does not.
 *   - R9: `LiveActivityWindow` folds PTC dispatches into the SAME activity
 *         records the native tools produce (edits, verifications, truncated
 *         reads, subagent counts, consecutive errors) keyed by `subCallId`, and
 *         does not count a nested call as an extra step.
 *   - R10: `apply_patch` counts as a write, including the files its patch body
 *         declares.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { attachSupervisor } from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { LiveActivityWindow } from '../../src/host/goal-supervisor/side-eval'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ptc-telemetry-'))
  roots.push(root)
  return root
}

async function prepared(cwd: string): Promise<string> {
  const run = await prepareGuardRun(cwd, {
    goal: 'PTC 遥测',
    acceptance: '写入与验证都被记录',
    discipline: '主会话只规划分派审查',
    tasks: 'T1 | 落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
  })
  return run.runId
}

interface DispatchStart {
  readonly rootCallId: string
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
}

function start(subCallId: string, name: string, args: unknown): { type: string; data: DispatchStart } {
  return {
    type: 'tool/ptc-dispatch-start',
    data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId, name, arguments: args },
  }
}

function settle(
  subCallId: string,
  name: string,
  args: unknown,
  options: { readonly isError?: boolean; readonly text?: string; readonly error?: unknown } = {},
): { type: string; data: Record<string, unknown> } {
  return {
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId: 'root-1',
      parentCallId: 'root-1',
      subCallId,
      name,
      arguments: args,
      isError: options.isError === true,
      content: [{ type: 'text', text: options.text ?? 'ok' }],
      ...(options.error === undefined ? {} : { error: options.error }),
    },
  }
}

describe('PTC telemetry: background send_message (R8)', () => {
  async function attached(preset: string) {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const handlers: Record<string, (...args: unknown[]) => unknown> = {}
    const steers: unknown[] = []
    const agentCtx = {
      get() { return undefined },
      on(event: string, fn: (...args: unknown[]) => unknown) { handlers[event] = fn },
    }
    const agent = {
      id: `ptc-telemetry-${cwd.slice(-6)}`,
      steer: (message: unknown) => { steers.push(message) },
      session: { header: { cwd, agentPreset: preset } },
    }
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: agentCtx as never,
      agent: agent as never,
      runId,
      cwd,
    })
    return { cwd, runId, handlers, steers, store: new GuardStore(join(cwd, 'docs', 'guard', runId)) }
  }

  test('R8: a successful ptc send_message keeps the turn open for the worker', async () => {
    const h = await attached('ptc')
    const emit = (...events: unknown[]): void => {
      for (const event of events) h.handlers['session/event']?.({ sessionId: 's' }, event)
    }
    emit(
      start('root-1:ptc:1', 'send_message', { agent: 'worker-1' }),
      settle('root-1:ptc:1', 'send_message', { agent: 'worker-1' }),
    )
    await h.handlers['agent/turn-stopping']?.({ turn: 1 })
    const during = await h.store.readState()
    assert.equal(during?.tasks[0]?.attempts.length ?? 0, 0, 'a dispatched background worker must postpone the audit')
    assert.equal(Object.keys(during?.tasks[0]?.probeResults ?? {}).length, 0)
    assert.equal(h.steers.length, 0)
  })

  test('R8: a failed ptc send_message is not treated as an active worker', async () => {
    const h = await attached('ptc')
    const emit = (...events: unknown[]): void => {
      for (const event of events) h.handlers['session/event']?.({ sessionId: 's' }, event)
    }
    emit(
      start('root-1:ptc:2', 'send_message', { agent: 'worker-1' }),
      settle('root-1:ptc:2', 'send_message', { agent: 'worker-1' }, { isError: true }),
    )
    await h.handlers['agent/turn-stopping']?.({ turn: 1 })
    const after = await h.store.readState()
    assert.ok(
      (after?.tasks[0]?.attempts.length ?? 0) > 0 || Object.keys(after?.tasks[0]?.probeResults ?? {}).length > 0,
      'a failed dispatch must not suppress the audit',
    )
  })

  test('R8-negative: the native tool/call path still takes precedence for non-PTC sessions', async () => {
    const h = await attached('standard')
    const emit = (...events: unknown[]): void => {
      for (const event of events) h.handlers['session/event']?.({ sessionId: 's' }, event)
    }
    emit(
      { type: 'tool/call', data: { callId: 'c1', name: 'send_message', arguments: JSON.stringify({ agent: 'worker-1' }) } },
      { type: 'tool/result', data: { callId: 'c1', isError: false } },
    )
    await h.handlers['agent/turn-stopping']?.({ turn: 1 })
    const during = await h.store.readState()
    assert.equal(during?.tasks[0]?.attempts.length ?? 0, 0, 'the pre-existing native telemetry must keep working')
  })

  test('R8: a dispatch event without its start still marks the worker', async () => {
    const h = await attached('ptc')
    const emit = (...events: unknown[]): void => {
      for (const event of events) h.handlers['session/event']?.({ sessionId: 's' }, event)
    }
    // A truncated stream can lose `tool/ptc-dispatch-start`; the settled event
    // repeats name/arguments, so the target must still be recoverable.
    emit(settle('root-1:ptc:7', 'send_message', { agent: 'worker-7' }))
    await h.handlers['agent/turn-stopping']?.({ turn: 1 })
    const during = await h.store.readState()
    assert.equal(during?.tasks[0]?.attempts.length ?? 0, 0, 'a start-less dispatch must still postpone the audit')
    assert.equal(h.steers.length, 0)
  })
})

describe('PTC telemetry: LiveActivityWindow folding (R9)', () => {
  test('R9: nested writes, verifications, subagents and errors are recorded once per subCallId', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: JSON.stringify({ code: '...' }) } })
    win.observe(start('root-1:ptc:1', 'write', { file_path: 'src/a.ts' }))
    win.observe(settle('root-1:ptc:1', 'write', { file_path: 'src/a.ts' }))
    win.observe(start('root-1:ptc:2', 'bash', { command: 'npm test' }))
    win.observe(settle('root-1:ptc:2', 'bash', { command: 'npm test' }, { text: 'all green' }))
    win.observe(start('root-1:ptc:3', 'subagent', { name: 'worker' }))
    win.observe(settle('root-1:ptc:3', 'subagent', { name: 'worker' }))

    const snapshot = win.snapshot()
    assert.equal(snapshot.fileEditHistogram['src/a.ts'], 1)
    assert.equal(snapshot.verifications.length, 1)
    assert.match(snapshot.verifications[0]?.command ?? '', /npm test/)
    assert.deepEqual(snapshot.subagentEvents, { calls: 1, completed: 1 })
    // Same events without the nested dispatches: the step meter must not move.
    const control = new LiveActivityWindow()
    control.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    control.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: JSON.stringify({ code: '...' }) } })
    assert.equal(
      snapshot.stepsSinceLastEval,
      control.snapshot().stepsSinceLastEval,
      'nested dispatches must not add steps the outer run_code already counted',
    )
  })

  test('R9: a nested read keeps its truncated tail armed', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: '{"code":"..."}' } })
    win.observe(start('root-1:ptc:4', 'read', { file_path: 'big.ts' }))
    win.observe(settle('root-1:ptc:4', 'read', { file_path: 'big.ts' }, {
      text: '<path>big.ts</path>\nshowing lines 1-20 of 100',
    }))
    const snapshot = win.snapshot()
    assert.equal(snapshot.truncatedReads.length, 1)
    assert.equal(snapshot.truncatedReads[0]?.path, 'big.ts')
    assert.equal(snapshot.truncatedReads[0]?.marker, 'showing-lines')
  })

  test('R9: consecutive nested failures raise and clear the same counter as native results', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: '{"code":"..."}' } })
    for (const index of [1, 2, 3]) {
      win.observe(start(`root-1:ptc:${index}`, 'bash', { command: 'npm test' }))
      win.observe(settle(`root-1:ptc:${index}`, 'bash', { command: 'npm test' }, {
        isError: true,
        error: { name: 'Error', code: 'E_TEST' },
      }))
    }
    assert.equal(win.snapshot().consecutiveToolErrors, 3)
    win.observe(start('root-1:ptc:4', 'bash', { command: 'npm test' }))
    win.observe(settle('root-1:ptc:4', 'bash', { command: 'npm test' }))
    assert.equal(win.snapshot().consecutiveToolErrors, 0)
  })

  test('R9: the outer PTC program is not a verification by itself', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    // The program TEXT mentions a test command and reads a spec file; neither
    // is an execution, so the window must not count a verification yet.
    win.observe({
      type: 'tool/call',
      data: {
        callId: 'root-1',
        name: 'run_code',
        arguments: JSON.stringify({
          code: "const out = await tools.bash({ command: 'npm test' })\nawait tools.read({ file_path: 'tests/foo.spec.ts' })\nreturn out",
          description: 'run the test suite',
        }),
      },
    })
    assert.equal(win.snapshot().verifications.length, 0, 'the program text is not a command')

    win.observe(start('root-1:ptc:9', 'bash', { command: 'npm test' }))
    win.observe(settle('root-1:ptc:9', 'bash', { command: 'npm test' }))
    assert.equal(win.snapshot().verifications.length, 1, 'the nested execution is the one verification')
  })

  test('R9: a successful run_code does not hide nested failures it swallowed', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: '{"code":"..."}' } })
    for (const index of [1, 2, 3]) {
      win.observe(start(`root-1:ptc:${index}`, 'bash', { command: 'npm test' }))
      win.observe(settle(`root-1:ptc:${index}`, 'bash', { command: 'npm test' }, {
        isError: true,
        error: { name: 'Error', code: 'E_TEST' },
      }))
    }
    assert.equal(win.snapshot().consecutiveToolErrors, 3)
    win.observe({ type: 'tool/result', data: { callId: 'root-1', message: { content: [{ type: 'text', text: 'handled' }] } } })
    assert.equal(win.snapshot().consecutiveToolErrors, 3, 'a successful program must not erase nested failures')

    // A later program with no nested failure is a real recovery and clears it.
    win.observe({ type: 'step/start', data: { turn: 1, step: 2 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-2', name: 'run_code', arguments: '{"code":"..."}' } })
    win.observe({ type: 'tool/result', data: { callId: 'root-2', message: { content: [{ type: 'text', text: 'ok' }] } } })
    assert.equal(win.snapshot().consecutiveToolErrors, 0)
  })
})

describe('PTC telemetry: apply_patch counts as a write (R10)', () => {
  const PATCH = [
    '*** Begin Patch',
    '*** Add File: src/new-a.ts',
    '+export const a = 1',
    '*** Update File: src/existing.ts',
    '@@',
    '-old',
    '+new',
    '*** Move to: src/moved.ts',
    '*** End Patch',
  ].join('\n')

  test('R10: a native apply_patch records every declared file', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'c1', name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } })
    const snapshot = win.snapshot()
    assert.equal(snapshot.fileEditHistogram['src/new-a.ts'], 1)
    assert.equal(snapshot.fileEditHistogram['src/existing.ts'], 1)
    assert.equal(snapshot.fileEditHistogram['src/moved.ts'], 1)
  })

  test('R10: a nested PTC apply_patch records the same edit footprint', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'step/start', data: { turn: 1, step: 1 } })
    win.observe({ type: 'tool/call', data: { callId: 'root-1', name: 'run_code', arguments: '{"code":"..."}' } })
    win.observe(start('root-1:ptc:5', 'apply_patch', { input: PATCH }))
    win.observe(settle('root-1:ptc:5', 'apply_patch', { input: PATCH }))
    const snapshot = win.snapshot()
    assert.equal(snapshot.fileEditHistogram['src/new-a.ts'], 1)
    assert.equal(snapshot.fileEdits.length, 3)
  })
})

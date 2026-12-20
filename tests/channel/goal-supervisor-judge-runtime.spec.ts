import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { judgeWithTools } from '../../src/host/goal-supervisor/evaluator'
import { materialOf, reviewMilestone } from '../../src/host/goal-supervisor/milestone'
import { runVisualWitness } from '../../src/host/goal-supervisor/visual'
import {
  callJudge,
  callJudgeRoute,
  JUDGE_IDLE_TIMEOUT_MS,
  JUDGE_TOTAL_TIMEOUT_MS,
  judgeBudget,
} from '../../src/host/goal-supervisor/judge-runtime'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'

function task(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1', title: '落盘', status: 'IN_PROGRESS', scope: ['src/**'], dependsOn: [],
    acceptance: ['文件存在'], probes: ['P1'], requiredProbes: ['P1'],
    probeResults: { P1: { result: 'pass', at: 1 } }, evidence: [], attempts: [],
    scopeApprovedCount: 0, baselineDirty: {}, ...overrides,
  }
}

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: '20261124-demo', goal: '目标', acceptance: '验收',
    discipline: '纪律', goalHash: 'hash-1', tasks: [task()], activeTaskIds: ['T1'], parallel: 1,
    enforcement: 'warn-only', worktree: { enabled: false }, milestoneEvery: 3, status: 'active',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }
const exec = promisify(execFile)

function page(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    // v4.0: a pass requires an explicit goal_alignment (§4.10.1).
    goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [],
    correction: '', next_action: 'continue', ...overrides,
  })
}

/** One route that answers after a per-model delay, or never answers at all. */
function llmOf(handler: (model: string, signal: AbortSignal) => AsyncIterable<unknown>) {
  return {
    get(name: string) {
      if (name !== 'llm') return undefined
      return {
        prepareCall: async (config: { provider?: string; model?: string }) => ({
          config: { provider: String(config.provider), model: String(config.model), temperature: 0 },
          stream: (options: { signal: AbortSignal }) => handler(String(config.model), options.signal),
        }),
      }
    },
  }
}

function now(): number { return Date.now() }

describe('judge runtime · idle budget switches the fallback fast', () => {
  test('a stream that stops emitting chunks is abandoned at idleTimeoutMs, not at the whole-call wall', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-idle-'))
    try {
      const store = new GuardStore(root)
      const startedAt = now()
      const ctx = llmOf((model, signal) => (async function* () {
        if (model === 'primary') {
          yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
          await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
          return
        }
        const body = page()
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      })())
      const ledger = state({
        evaluator: { provider: 'p', model: 'primary' },
        evaluatorFallback: { provider: 'p2', model: 'fallback' },
      })
      const review = await reviewMilestone(ctx as never, agent, ledger, [task()], 1, store, {
        idleTimeoutMs: 30, totalTimeoutMs: 5_000,
      })
      const elapsed = now() - startedAt
      assert.ok(review !== null)
      assert.equal(review.verdict, 'pass', `the fallback answered: ${JSON.stringify(review.reviewers)}`)
      assert.equal(review.model, 'p2/fallback')
      assert.deepEqual(review.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'TIMEOUT' }])
      assert.ok(elapsed < 200, `an idle stream must be abandoned in ~idleTimeoutMs, took ${elapsed}ms`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a stream that keeps emitting tokens is not killed by the total budget', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-drip-'))
    try {
      const store = new GuardStore(root)
      const body = page()
      const ctx = llmOf((_model, signal) => (async function* () {
        for (let index = 0; index < 8; index += 1) {
          // A real adapter surfaces the abort through the stream signal; without
          // that, the old single hard wall could only cut the call between chunks.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 60)
            signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
          })
          yield { type: 'reasoning-delta', index: 0, text: `step ${index}` }
        }
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      })())
      const startedAt = now()
      const review = await reviewMilestone(ctx as never, agent, state(), [task()], 1, store, {
        idleTimeoutMs: 300, totalTimeoutMs: 2_000, timeoutMs: 300,
      })
      const elapsed = now() - startedAt
      assert.equal(review?.verdict, 'pass', `a dripping stream must finish: ${JSON.stringify(review?.reviewers)}`)
      assert.ok(elapsed >= 400, `the fixture really streamed past the old hard wall (${elapsed}ms)`)
      assert.ok(elapsed < 2_000, `the call stayed inside totalTimeoutMs (${elapsed}ms)`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('judge runtime · MAX_TOKENS downgrade reaches milestone and visual', () => {
  test('a milestone reviewer at an explicit high effort retries the same route at the lowest effort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-'))
    try {
      const store = new GuardStore(root)
      const byProvider: string[] = []
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { provider: String(config.provider), model: String(config.model), temperature: 0 },
              stream: (options: { signal?: AbortSignal }) => (async function* () {
                const provider = String(config.provider)
                byProvider.push(provider)
                // The primary route can only ever truncate; the configured
                // fallback answers. v2 does NOT auto-lower the effort on the same
                // route — a truncated judge is replaced by the next route.
                if (provider === 'p') {
                  yield { type: 'finish', reason: { kind: 'max-tokens' } }
                  return
                }
                void options
                const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({
        evaluator: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        evaluatorFallback: { provider: 'p2', model: 'm2' },
      }), [task()], 1, store, { timeoutMs: 200 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'pass', `the fallback route answered: ${JSON.stringify(review.reviewers)}`)
      assert.deepEqual(byProvider, ['p', 'p2'], 'a truncated reviewer is re-asked on the fallback route, once')
      assert.deepEqual(review.fallbacks, [{
        from: 'p/m (high)', to: 'p2/m2', code: 'MAX_TOKENS',
      }])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a visual witness at an explicit high effort drops to the lowest effort instead of reporting MAX_TOKENS', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-visual-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ))
      const efforts: (string | undefined)[] = []
      let calls = 0
      const ctx = {
        get(name: string) {
          if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'a' }] }
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (
              _config: Record<string, unknown>,
              _signal?: AbortSignal,
              configure?: (controls: Record<string, unknown>, info: Record<string, unknown>) => Record<string, unknown>,
            ) => {
              const controls = configure?.({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) ?? {}
              efforts.push(controls.reasoningEffort as string | undefined)
              calls += 1
              const attempt = calls
              return {
                config: { provider: 'p', model: 'm', temperature: 0 },
                inputModalities: ['text', 'image'],
                stream: () => (async function* () {
                  if (attempt === 1) {
                    yield { type: 'finish', reason: { kind: 'max-tokens' } }
                    return
                  }
                  const body = JSON.stringify({ findings: [], summary: '画面干净' })
                  yield { type: 'text-delta', index: 0, text: body }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                })(),
              }
            },
          }
        },
      }
      const witness = await runVisualWitness({
        ctx: ctx as never, cwd: root,
        store: { evidencePath: (taskId: string, name: string) => join(root, 'tasks', taskId, 'evidence', name) },
        state: state({ visual: { enabled: true, route: { provider: 'p', model: 'm', reasoningEffort: 'high' } } }),
        task: task(), paths: ['docs/shot.png'], agent, timeoutMs: 200,
      })
      assert.equal(witness?.result, 'ok', `the downgraded witness call answered: ${witness?.result === 'unavailable' ? witness.reason : ''}`)
      assert.deepEqual(efforts, ['high', 'low'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('judge runtime · negative cases', () => {
  test('AUTH is definitive: one request, no retry and no route switch', async () => {
    const models: string[] = []
    const result = await judgeWithTools<{ verdict: string }>({
      prepareCall: async (config: Record<string, unknown>) => ({
        config: { provider: String(config.provider), model: String(config.model) },
        stream: () => (async function* () {
          models.push(String(config.model))
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
        })(),
      }),
      routes: [{ provider: 'p', model: 'primary' }],
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
      decode: () => null,
      unparseableMessage: '不可解析',
      idleTimeoutMs: 5_000,
      totalTimeoutMs: 10_000,
    })
    assert.equal(result.ok, false)
    assert.equal(result.ok === false ? result.code : undefined, 'AUTH')
    assert.deepEqual(models, ['primary'], 'a definitive failure is neither retried nor switched')
  })

  test('a wedged route is abandoned at the idle budget, exactly once', async () => {
    const started: string[] = []
    const startedAt = now()
    const result = await judgeWithTools<{ verdict: string }>({
      prepareCall: async (config: Record<string, unknown>) => ({
        config: { provider: String(config.provider), model: String(config.model) },
        stream: () => {
          started.push(String(config.model))
          return (async function* () {
            await new Promise(() => {})
          })()
        },
      }),
      routes: [{ provider: 'p', model: 'm' }],
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
      decode: () => null,
      unparseableMessage: '不可解析',
      idleTimeoutMs: 20,
      totalTimeoutMs: 10_000,
    })
    const elapsed = now() - startedAt
    assert.equal(result.ok, false)
    assert.equal(result.ok === false ? result.code : undefined, 'TIMEOUT')
    assert.match(result.ok === false ? result.failure : '', /20ms/)
    assert.deepEqual(started, ['m'], 'one route, one request: v2 does not re-drive the same wedged route')
    assert.ok(elapsed < 300, `the call must not wait for the stream to cooperate (${elapsed}ms)`)
  })
})
describe('judge runtime · kernel timers', () => {
  test('a permanently hung stream is abandoned even when it ignores the abort signal', async () => {
    let opened = 0
    const startedAt = now()
    const result = await callJudgeRoute({
      prepareCall: async () => ({
        config: { provider: 'p', model: 'm' },
        stream: () => {
          opened += 1
          return (async function* () {
            // No abort listener and no timer: the iterator never settles on its own.
            await new Promise(() => {})
          })()
        },
      }),
      route: { provider: 'p', model: 'm' },
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'payload' }] }],
      idleTimeoutMs: 30,
      totalTimeoutMs: 10_000,
    })
    const elapsed = now() - startedAt
    assert.equal(opened, 2, 'the wedged route costs exactly the bounded retry, no more')
    assert.equal(result.attempts, 2, 'the retry is bounded, not unbounded')
    assert.equal(result.ok, false)
    assert.equal(result.ok === false ? result.code : undefined, 'TIMEOUT')
    assert.equal(result.ok === false ? result.timeoutMs : undefined, 30, 'the idle budget is the one that expired')
    assert.match(result.ok === false ? result.failure : '', /30ms/)
    assert.ok(elapsed < 300, `the kernel must not wait for the stream to cooperate (${elapsed}ms)`)
  })

  test('an endless slow drip is cut at totalTimeoutMs, not at the idle budget', async () => {
    const startedAt = now()
    const result = await callJudgeRoute({
      prepareCall: async () => ({
        config: { provider: 'p', model: 'm' },
        stream: () => (async function* () {
          for (;;) {
            await new Promise<void>(resolve => { setTimeout(resolve, 10) })
            yield { type: 'reasoning-delta', index: 0, text: 'tick' }
          }
        })(),
      }),
      route: { provider: 'p', model: 'm' },
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'payload' }] }],
      idleTimeoutMs: 120,
      totalTimeoutMs: 200,
    })
    const elapsed = now() - startedAt
    assert.equal(result.ok, false)
    assert.equal(result.ok === false ? result.code : undefined, 'TIMEOUT')
    assert.equal(result.ok === false ? result.timeoutMs : undefined, 200, 'chunks kept the idle timer alive; the total budget fired')
    assert.ok(elapsed >= 200 && elapsed < 800, `cut at the total budget (${elapsed}ms)`)
  })

  test('the legacy single budget arms both timers, explicit timers win over it', () => {
    assert.deepEqual(judgeBudget({}), {
      idleTimeoutMs: JUDGE_IDLE_TIMEOUT_MS,
      totalTimeoutMs: JUDGE_TOTAL_TIMEOUT_MS,
    })
    assert.deepEqual(judgeBudget({ timeoutMs: 20 }), { idleTimeoutMs: 20, totalTimeoutMs: 20 })
    assert.deepEqual(judgeBudget({ timeoutMs: 20, idleTimeoutMs: 40, totalTimeoutMs: 2_000 }), {
      idleTimeoutMs: 40,
      totalTimeoutMs: 2_000,
    })
  })
})

describe('judge runtime · prefix-cache messages', () => {
  test('an ordered message array reaches the provider unchanged and is never flattened', async () => {
    let seen: readonly { role?: string; content?: readonly { text?: string }[] }[] = []
    const body = page()
    const result = await callJudgeRoute({
      prepareCall: async () => ({
        config: { provider: 'p', model: 'm' },
        stream: (options: { messages?: readonly { role?: string; content?: readonly { text?: string }[] }[] }) => {
          seen = options.messages ?? []
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: body }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
          })()
        },
      }),
      route: { provider: 'p', model: 'm' },
      system: 'system',
      messages: [
        { role: 'user' as const, content: [{ type: 'text' as const, text: 'STATIC-PREFIX' }] },
        { role: 'user' as const, content: [{ type: 'text' as const, text: 'SEMI-STATIC' }] },
        { role: 'user' as const, content: [{ type: 'text' as const, text: 'DYNAMIC-TAIL' }] },
      ],
    })
    assert.equal(result.ok, true)
    assert.equal(seen.length, 3, 'three segments stay three messages')
    assert.deepEqual(seen.map(message => message.content?.[0]?.text), ['STATIC-PREFIX', 'SEMI-STATIC', 'DYNAMIC-TAIL'])
    assert.ok(seen.every(message => message.role === 'user'))
  })

})

describe('judge runtime · chain decision table', () => {
  test('cross-provider QUOTA switches, same-provider QUOTA is reported', async () => {
    const requested: string[] = []
    const prepareCall = async (config: Record<string, unknown>) => ({
      config: { provider: String(config.provider), model: String(config.model) },
      stream: () => (async function* () {
        requested.push(String(config.model))
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'balance exhausted' } } }
      })(),
    })
    const across = await callJudge({
      prepareCall,
      routes: [{ provider: 'p', model: 'a' }, { provider: 'p2', model: 'b' }],
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
    })
    assert.equal(across.ok, false)
    assert.deepEqual(across.fallbacks, [{ from: 'p/a', to: 'p2/b', code: 'QUOTA' }])
    assert.deepEqual(requested, ['a', 'b'])

    requested.length = 0
    const same = await callJudge({
      prepareCall,
      routes: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }],
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
    })
    assert.equal(same.ok, false)
    assert.deepEqual(same.fallbacks, [], 'a quota on the same provider is a fact about that provider')
    assert.deepEqual(requested, ['a'], 'no second route was burned')
  })

  test('an unparseable reply is retried once on the same route and then reported', async () => {
    let calls = 0
    const result = await callJudgeRoute({
      prepareCall: async () => ({
        config: { provider: 'p', model: 'm' },
        stream: () => (async function* () {
          calls += 1
          yield { type: 'text-delta', index: 0, text: 'not json' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'not json' } }
        })(),
      }),
      route: { provider: 'p', model: 'm' },
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
      decode: () => null,
      unparseableMessage: '不可解析',
    })
    assert.equal(result.ok, false)
    assert.equal(result.ok === false ? result.code : undefined, 'UNPARSEABLE')
    assert.equal(result.ok === false ? result.failure : '', '不可解析')
    assert.equal(calls, 2, 'the retry is bounded')
  })

  test('a decoder answer carries the reply text, token usage and the answering route', async () => {
    const body = page()
    const result = await callJudgeRoute({
      prepareCall: async () => ({
        config: { provider: 'p', model: 'm' },
        stream: () => (async function* () {
          yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } }
          yield { type: 'text-delta', index: 0, text: body }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
        })(),
      }),
      route: { provider: 'p', model: 'm', reasoningEffort: 'low' },
      system: 'system',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }],
      decode: (value: string) => (value.includes('"pass"') ? { verdict: 'pass' as const } : null),
    })
    assert.equal(result.ok, true)
    assert.equal(result.ok ? result.model : '', 'p/m (low)')
    assert.deepEqual(result.ok ? result.value : undefined, { verdict: 'pass' })
    assert.deepEqual(result.ok ? result.usage : undefined, { inputTokens: 11, outputTokens: 7 })
    assert.equal(result.ok ? result.attempts : 0, 1)
  })
})

describe('judge runtime · milestone prompt segmentation', () => {
  test('milestone reviewers get the frozen card as a byte-identical static prefix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-msg-'))
    try {
      const store = new GuardStore(root)
      const captured: string[][] = []
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm' },
              stream: (options: { system?: string; messages?: readonly { content?: readonly { text?: string }[] }[] }) => (async function* () {
                if ((options.system ?? '').includes('第 1 位')) {
                  captured.push((options.messages ?? []).map(message => message.content?.[0]?.text ?? ''))
                }
                const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const ledger = state({ evaluator: { provider: 'p', model: 'm' } })
      await reviewMilestone(ctx as never, agent, ledger, [task()], 1, store, { timeoutMs: 200 })
      await reviewMilestone(ctx as never, agent, ledger, [task()], 2, store, { timeoutMs: 200 })
      assert.equal(captured.length, 2)
      assert.equal(captured[0]?.length, 3, 'frozen card / batch facts / notes')
      assert.equal(captured[0]?.[0], captured[1]?.[0], 'the goal card prefix is round-independent')
      assert.match(captured[0]?.[0] ?? '', /hash-1/)
      assert.match(captured[0]?.[1] ?? '', /"round":1/)
      assert.notEqual(captured[0]?.[1], captured[1]?.[1], 'the batch segment carries the round')
      assert.match(captured[0]?.[1] ?? '', /文件存在/, 'the acceptance criteria still reach the reviewer')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('periodic milestone material lists later tasks as pending and keeps them out of batch defects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-pending-'))
    try {
      const store = new GuardStore(root)
      const captured: { system: string; messages: string[] }[] = []
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm' },
              stream: (options: { system?: string; messages?: readonly { content?: readonly { text?: string }[] }[] }) => (async function* () {
                if ((options.system ?? '').includes('位审阅者')) {
                  captured.push({
                    system: options.system ?? '',
                    messages: (options.messages ?? []).map(message => message.content?.[0]?.text ?? ''),
                  })
                }
                const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const later = task({ id: 'T2', title: '后续任务', status: 'TODO', scope: ['b.ts'], acceptance: ['后续验收'] })
      const ledger = state({
        evaluator: { provider: 'p', model: 'm' },
        tasks: [task({ status: 'DONE' }), later],
        activeTaskIds: [],
      })
      await reviewMilestone(ctx as never, agent, ledger, [ledger.tasks[0]!], 1, store, { timeoutMs: 200 })
      assert.equal(captured.length, 1)
      const first = captured[0]!
      assert.match(first.system, /pending_tasks 是尚未开始的后续任务/, 'the reviewer is told later tasks are not batch defects')
      assert.match(first.system, /不要因为它们还没做完而判 fail/)
      const pendingSegment = first.messages.find(text => text.includes('pending_tasks'))
      assert.ok(pendingSegment !== undefined, 'pending tasks are passed as a separate material segment')
      assert.match(pendingSegment, /"id":"T2"/)
      assert.match(pendingSegment, /后续验收/)
      assert.ok(!pendingSegment.includes('"T1"'), 'only later tasks are listed as pending, never the reviewed batch')

      const doneLedger = state({
        evaluator: { provider: 'p', model: 'm' },
        tasks: [task({ status: 'DONE' }), { ...later, status: 'DONE' }],
        activeTaskIds: [],
      })
      await reviewMilestone(ctx as never, agent, doneLedger, doneLedger.tasks, 2, store, { timeoutMs: 200, final: true })
      assert.equal(captured.length, 2)
      assert.ok(!captured[1]!.messages.some(text => text.includes('pending_tasks')),
        'a closing acceptance with every task done has no pending_tasks segment')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })


  test('rework review material measures diff_stat against the live worktree, not the old checkpoint tag', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'judge-runtime-rework-repo-'))
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-rework-store-'))
    try {
      await exec('git', ['init', '-q'], { cwd })
      await exec('git', ['config', 'user.email', 'guard@test'], { cwd })
      await exec('git', ['config', 'user.name', 'guard'], { cwd })
      await writeFile(join(cwd, 'a.ts'), 'line1\n')
      await exec('git', ['add', '.'], { cwd })
      await exec('git', ['commit', '-qm', 'base'], { cwd })
      const baseCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
      await writeFile(join(cwd, 'a.ts'), 'line1\nline2\n')
      await exec('git', ['add', 'a.ts'], { cwd })
      await exec('git', ['commit', '-qm', 'T1 DONE'], { cwd })
      await exec('git', ['tag', '-a', 'guard/run-1/T1', '-m', 'T1'], { cwd })
      // The rework repair is still uncommitted in the worktree.
      await writeFile(join(cwd, 'a.ts'), 'line1\nline2\nline3-rework\n')
      await writeFile(join(cwd, 'evidence.txt'), 'untracked rework proof\n')
      const store = new GuardStore(root)
      const reviewed = task({ status: 'DONE', scope: ['a.ts', 'evidence.txt'], baseCommit, checkpointRef: 'guard/run-1/T1' })
      const pinned = await materialOf(store, [reviewed], { cwd })
      const live = await materialOf(store, [reviewed], { cwd, includeWorktree: true })
      assert.match(pinned.facts, /1 insertion\(\+\)/, 'the old checkpoint tag hides the rework edit')
      assert.ok(!pinned.facts.includes('evidence.txt'), 'the checkpoint view does not list untracked rework files')
      assert.match(live.facts, /2 insertions\(\+\)/, 'includeWorktree includes the uncommitted rework edit')
      assert.match(live.facts, /evidence.txt \(\d+ B, untracked\)/, 'includeWorktree includes untracked rework files')

      const captured: string[] = []
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm' },
              stream: (options: { system?: string; messages?: readonly { content?: readonly { text?: string }[] }[] }) => (async function* () {
                if ((options.system ?? '').includes('位审阅者')) {
                  captured.push((options.messages ?? []).map(message => message.content?.[0]?.text ?? '').join('\n'))
                }
                const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const reworking = state({
        evaluator: { provider: 'p', model: 'm' },
        tasks: [reviewed],
        activeTaskIds: [],
        reviewRework: {
          round: 1, final: false, attempt: 1, reportPath: 'review/round-1.md',
          defects: ['a.ts 行为回归'], taskIds: ['T1'], at: 1,
        },
      })
      await reviewMilestone(ctx as never, agent, reworking, [reviewed], 1, store, { cwd, timeoutMs: 200 })
      assert.equal(captured.length, 1)
      assert.match(captured[0] ?? '', /2 insertions\(\+\)/, 'a rework re-review sees the live worktree diff')
      assert.match(captured[0] ?? '', /line3-rework|evidence\.txt/, 'the reviewer material reflects the rework files')
    } finally {
      await rm(cwd, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  })
  test('materialOf reports the FULL notes.md byte size, per-task review files, and the empty-stdout annotation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-meta-'))
    try {
      const store = new GuardStore(root)
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      await mkdir(join(root, 'review'), { recursive: true })
      const notesText = '# T1\n\n实际工作记录。\n'
      const notesBytes = Buffer.byteLength(notesText, 'utf8')
      await writeFile(store.notesPath('T1'), notesText, 'utf8')
      const reviewText = '# T1 review r1\npass\n'
      const reviewBytes = Buffer.byteLength(reviewText, 'utf8')
      await writeFile(join(root, 'review', 'T1-review-r1.md'), reviewText, 'utf8')
      await writeFile(join(root, 'review', 'T2-review-r1.md'), '# T2 only\n', 'utf8')
      const t1 = {
        ...task(),
        probeResults: { C1: { result: 'pass' as const, at: 1 } },
        evidence: [{
          id: 'probe-C1-1',
          kind: 'probe' as const,
          path: 'tasks/T1/evidence/C1-1.log',
          probeId: 'C1',
          sha256: '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b',
          exitCode: 0,
          summary: 'exit 0 (expected 0)',
          at: 1,
        }],
      }
      const mat = await materialOf(store, [t1])
      assert.match(mat.facts, new RegExp(`notes\\.md：${String(notesBytes)} B`), '必须报告 notes.md 的完整字节数')
      assert.match(mat.facts, /全文随 MATERIAL 一起给出/, 'the facts promise the whole file, not an excerpt')
      assert.match(mat.facts, new RegExp(`review/T1-review-r1\\.md \\(${String(reviewBytes)} B\\)`), '必须列出本任务评审文件与字节数')
      assert.ok(!mat.facts.includes('T2-review-r1.md'), '不能混入其他任务的评审文件')
      assert.match(mat.facts, /无 stdout，仅退出码判定/, '空输出探针必须标注仅退出码判定')
      assert.ok(mat.notes.includes(notesText), 'the notes block is handed over verbatim, not excerpted')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a large batch still hands every task its COMPLETE notes.md (no byte cap, no per-task quota)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-window-'))
    try {
      const store = new GuardStore(root)
      const ids = ['T1', 'T2', 'T3'] as const
      const bodies = new Map<string, string>()
      for (const id of ids) {
        await mkdir(join(root, 'tasks', id), { recursive: true })
        // ~2.6 KB of body around a middle marker plus a tail marker: both used to
        // be dropped by the per-task byte quota this v2 removed.
        const body = `${'验'.repeat(1300)}中段标记-${id}${'验'.repeat(1300)}\n尾部标记-${id}`
        const text = `# ${id} · 任务\n\n${body}\n`
        bodies.set(id, text)
        await writeFile(store.notesPath(id), text, 'utf8')
      }
      // ~11 KB of acceptance per task: the facts alone exceed every old ceiling.
      const acceptance = '验收条目。'.repeat(750)
      const tasks = ids.map(id => ({ ...task(), id, acceptance: [acceptance] }))
      const mat = await materialOf(store, tasks)
      for (const id of ids) {
        assert.ok(mat.notes.includes(bodies.get(id) as string), `${id}: the WHOLE notes.md is present, byte for byte`)
        assert.ok(mat.notes.includes(`中段标记-${id}`), `${id}: the middle of the file survives`)
        assert.ok(mat.notes.includes(`尾部标记-${id}`), `${id}: the tail survives`)
      }
      assert.ok(!mat.notes.includes('…'), 'notes are never clipped')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('judge runtime · visual prompt segmentation', () => {
  test('the witness sends the instruction, the task and the screenshots as three messages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-visual-msg-'))
    try {
      await mkdir(join(root, 'docs'), { recursive: true })
      await writeFile(join(root, 'docs', 'shot.png'), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ))
      const captured: { content?: readonly { type?: string; text?: string }[] }[][] = []
      const ctx = {
        get(name: string) {
          if (name === 'attachments') return { saveImages: async () => [{ attachmentId: 'att' }] }
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm' },
              inputModalities: ['text', 'image'],
              stream: (options: { messages?: readonly { content?: readonly { type?: string; text?: string }[] }[] }) => (async function* () {
                captured.push([...(options.messages ?? [])])
                const body = JSON.stringify({ findings: [], summary: 'ok' })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const witness = await runVisualWitness({
        ctx: ctx as never, cwd: root,
        store: { evidencePath: (taskId: string, name: string) => join(root, 'tasks', taskId, 'evidence', name) },
        state: state({ visual: { enabled: true } }),
        task: task(), paths: ['docs/shot.png'], agent, timeoutMs: 200,
      })
      assert.equal(witness?.result, 'ok')
      const messages = captured[0] ?? []
      assert.equal(messages.length, 3, 'instruction / task / screenshots')
      assert.match(messages[0]?.content?.[0]?.text ?? '', /只列出你能在这几张截图里观察到的现象/)
      assert.match(messages[1]?.content?.[0]?.text ?? '', /截图里没有穿模|文件存在/)
      assert.ok((messages[2]?.content ?? []).some(block => block.type === 'image'), 'the screenshots stay in the tail')
      assert.ok((messages[2]?.content ?? []).some(block => String(block.text ?? '').includes('docs/shot.png')))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('goal-supervisor milestone severity (阶段1 M1–M5)', () => {
  /**
   * One milestone review whose three reviewers answer the same payload, and
   * whose adjudicator (when a split happens) answers `adjudicatorPayload`.
   */
  async function reviewWith(
    reviewerPayload: string,
    ledger: GuardState,
    batch: readonly GuardTask[],
    adjudicatorPayload?: string,
  ): Promise<{ review: NonNullable<Awaited<ReturnType<typeof reviewMilestone>>>; report: string }> {
    const root = await mkdtemp(join(tmpdir(), 'milestone-severity-'))
    try {
      const store = new GuardStore(root)
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { ...config, provider: 'p', model: 'm', temperature: 0 },
              stream: (options: { system?: string }) => {
                const system = options?.system ?? ''
                const payload = system.includes('里程碑裁决者')
                  ? (adjudicatorPayload ?? reviewerPayload)
                  : reviewerPayload
                return (async function* () {
                  yield { type: 'text-delta', index: 0, text: payload }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
                })()
              },
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, ledger, batch, 1, store, { timeoutMs: 500 })
      assert.ok(review !== null)
      const report = await readFile(join(root, 'review/round-1.md'), 'utf8')
      return { review, report }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  const processPayload = JSON.stringify({
    verdict: 'fail',
    reasons: ['审阅记录格式不规范'],
    defects: [{ kind: 'process', detail: '审阅记录缺少小节标题' }],
  })
  const functionalPayload = JSON.stringify({
    verdict: 'fail',
    reasons: ['a.ts 的行为回归'],
    defects: [{ kind: 'functional', detail: 'a.ts 的行为与验收不符' }],
  })

  test('M1: probes green + process-only defects = advisory, report written, no block', async () => {
    const { review, report } = await reviewWith(processPayload, state(), [task()])
    assert.equal(review.verdict, 'fail')
    assert.equal(review.blocking, false, 'a process defect cannot block when every required probe passed')
    assert.equal(review.severity, 'advisory')
    assert.match(report, /严重级别：advisory/)
    assert.match(report, /非阻断告警/)
  })

  test('M2: probes green but a functional defect still blocks', async () => {
    const { review } = await reviewWith(functionalPayload, state(), [task()])
    assert.equal(review.verdict, 'fail')
    assert.equal(review.blocking, true)
    assert.equal(review.severity, 'blocking')
  })

  test('M3: a process-only defect cannot whitewash an unconcluded probe', async () => {
    const failed = task({ probeResults: { P1: { result: 'fail', at: 1 } } })
    const { review } = await reviewWith(processPayload, state({ tasks: [failed] }), [failed])
    assert.equal(review.blocking, true, 'probe closure dominates the defect label')
  })

  test('M4: an unparseable/empty defect list stays conservatively blocking', async () => {
    const legacy = JSON.stringify({ verdict: 'fail', reasons: ['审阅理由'], defects: [] })
    const { review } = await reviewWith(legacy, state(), [task()])
    assert.equal(review.blocking, true, 'no structured defect is not a licence to downgrade')
  })

  test('M5: an adjudicator process-only reason is also advisory when probes are green', async () => {
    const reviewerPass = JSON.stringify({ verdict: 'pass', reasons: [], defects: [] })
    const reviewerFail = processPayload
    const root = await mkdtemp(join(tmpdir(), 'milestone-severity-split-'))
    try {
      const store = new GuardStore(root)
      let reviewerSeat = 0
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { ...config, provider: 'p', model: 'm', temperature: 0 },
              stream: (options: { system?: string }) => {
                const system = options?.system ?? ''
                let payload: string
                if (system.includes('里程碑裁决者')) {
                  payload = JSON.stringify({
                    verdict: 'fail',
                    why: '审阅记录的格式需要整理',
                    defects: [{ kind: 'process', detail: '审阅记录格式需要整理' }],
                  })
                } else {
                  reviewerSeat += 1
                  payload = reviewerSeat === 1 ? reviewerFail : reviewerPass
                }
                return (async function* () {
                  yield { type: 'text-delta', index: 0, text: payload }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
                })()
              },
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state(), [task()], 1, store, { timeoutMs: 500 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'fail')
      assert.equal(review.blocking, false, 'the adjudicator can only endorse a process verdict, not turn it into a block')
      assert.equal(review.severity, 'advisory')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('M6 (P2): insufficient gets its own severity and never claims probes were green', async () => {
    const payload = JSON.stringify({ verdict: 'insufficient', reasons: ['审阅输出不可解析'], defects: [] })
    const { review, report } = await reviewWith(payload, state(), [task()])
    assert.equal(review.verdict, 'insufficient')
    assert.equal(review.severity, 'insufficient')
    assert.equal(review.blocking, true, 'an unproven batch blocks completion instead of passing')
    assert.match(report, /严重级别：insufficient/)
    assert.ok(!report.includes('非阻断告警'), 'an unproven batch must not be described as a process-only warning')
  })

  test('M7 (P3): an English red-line word cannot hide behind a process label', async () => {
    const payload = JSON.stringify({
      verdict: 'fail',
      reasons: ['credential leak in the probe log'],
      defects: [{ kind: 'process', detail: 'credential leak in the probe log' }],
    })
    const { review } = await reviewWith(payload, state(), [task()])
    assert.equal(review.blocking, true, 'security words are never downgraded by the reviewer label')
    assert.equal(review.severity, 'blocking')
  })
})

describe('milestone acceptance · a degraded judge is never a pass', () => {
  /** One reviewer/adjudicator LLM that records the tool array it was handed. */
  function recordingLlm(reply: string, seen: (readonly unknown[] | undefined)[]) {
    return {
      prepareCall: async (config: Record<string, unknown>) => ({
        config: { provider: String(config.provider), model: String(config.model), temperature: 0 },
        stream: (options: { tools?: readonly unknown[] }) => {
          seen.push(options.tools)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: reply }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
          })()
        },
      }),
    }
  }

  test('without a checkout the read tools are dropped, and an unparseable reply stays insufficient', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-degrade-'))
    try {
      const store = new GuardStore(root)
      const seen: (readonly unknown[] | undefined)[] = []
      const ctx = { get: (name: string) => (name === 'llm' ? recordingLlm('not json at all', seen) : undefined) }
      // No `cwd` ⇒ `readToolsForJudge` is never called and `tools` is undefined.
      const review = await reviewMilestone(ctx as never, agent, state({
        enforcement: 'enforce',
        evaluator: { provider: 'p', model: 'm' },
      }), [task()], 1, store, { timeoutMs: 200 })

      assert.ok(review !== null)
      assert.equal(review.verdict, 'insufficient', 'a degraded judge that cannot parse is not a pass')
      assert.equal(review.severity, 'insufficient')
      assert.ok(seen.every(tools => (tools ?? []).length === 0), 'no tools are offered without a checkout')
      const report = await readFile(join(root, 'review', 'round-1.md'), 'utf8')
      assert.match(report, /不可解析/, 'the report names the unparseable reply')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('with a checkout the judge is offered the four read-only tools', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-tools-'))
    try {
      const store = new GuardStore(root)
      const seen: (readonly unknown[] | undefined)[] = []
      const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
      const ctx = { get: (name: string) => (name === 'llm' ? recordingLlm(body, seen) : undefined) }
      const review = await reviewMilestone(ctx as never, agent, state({
        evaluator: { provider: 'p', model: 'm' },
      }), [task()], 1, store, { timeoutMs: 200, cwd: root })

      assert.equal(review?.verdict, 'pass')
      const offered = seen[0] ?? []
      assert.equal(offered.length, 4, 'read_file_range / search_in_scope / read_probe_log / read_git_diff')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

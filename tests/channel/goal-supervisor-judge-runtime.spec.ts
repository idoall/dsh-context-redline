import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { evaluateProgress, evaluateTask } from '../../src/host/goal-supervisor/evaluator'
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
const candidate = { summary: 'done', tools: [], writePaths: ['src/a.ts'], subagents: 0 }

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
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate as never, {
      idleTimeoutMs: 30, totalTimeoutMs: 5_000,
    } as never)
    const elapsed = now() - startedAt
    assert.equal(result.verdict, 'pass', `the fallback answered: ${result.reason ?? ''}`)
    assert.equal(result.model, 'p2/fallback')
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'TIMEOUT' }])
    assert.ok(elapsed < 200, `an idle stream must be abandoned in ~idleTimeoutMs, took ${elapsed}ms`)
  })

  test('a stream that keeps emitting tokens is not killed by the total budget', async () => {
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
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate as never, {
      idleTimeoutMs: 300, totalTimeoutMs: 2_000, timeoutMs: 300,
    } as never)
    const elapsed = now() - startedAt
    assert.equal(result.verdict, 'pass', `a dripping stream must finish: ${result.reason ?? ''}`)
    assert.ok(elapsed >= 400, `the fixture really streamed past the old hard wall (${elapsed}ms)`)
    assert.ok(elapsed < 2_000, `the call stayed inside totalTimeoutMs (${elapsed}ms)`)
  })
})

describe('judge runtime · MAX_TOKENS downgrade reaches milestone and visual', () => {
  test('a milestone reviewer at an explicit high effort retries the same route at the lowest effort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-'))
    try {
      const store = new GuardStore(root)
      const efforts: (string | undefined)[] = []
      let calls = 0
      const ctx = {
        get(name: string) {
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
                stream: () => (async function* () {
                  if (attempt <= 3) {
                    yield { type: 'finish', reason: { kind: 'max-tokens' } }
                    return
                  }
                  const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                  yield { type: 'text-delta', index: 0, text: body }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
                })(),
              }
            },
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({
        enforcement: 'enforce',
        evaluator: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      }), [task()], 1, store, { timeoutMs: 200 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'pass', `the downgraded attempt answered: ${JSON.stringify(review.reviewers)}`)
      assert.deepEqual(efforts, ['high', 'high', 'high', 'low', 'low', 'low'], 'each reviewer drops to the lowest effort after a truncation')
      assert.deepEqual(review.fallbacks, [{
        from: 'p/m (high)', to: 'p/m (auto-lower-effort)', code: 'MAX_TOKENS',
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
    const ctx = llmOf((model) => {
      models.push(model)
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
      })()
    })
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate as never)
    assert.equal(result.verdict, 'insufficient')
    assert.deepEqual(models, ['primary'], 'a definitive failure is neither retried nor switched')
    assert.equal(result.fallbacks, undefined)
  })

  test('a timeout with no fallback and no explicit effort retries the same route exactly once', async () => {
    const started: string[] = []
    const ctx = llmOf((model, signal) => {
      started.push(model)
      return (async function* () {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      })()
    })
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate as never, { timeoutMs: 20 })
    assert.deepEqual(started, ['m', 'm'], 'one retry, not an unbounded loop')
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /20ms×2/)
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

  test('evaluateTask sends three prefix-cache messages by default, keeping the legacy single string behind prefixCache=false', async () => {
    // v4.0 main-session ruling (U07): §4.7.3 segmentation is the DEFAULT for the
    // task evaluator — the four pinned assertions that used to read the whole
    // payload from `messages[0]` now assert the three segments instead. The
    // `prefixCache` switch is kept for compatibility: `false` restores the
    // legacy single string.
    const captures: string[][] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: (options: { messages?: readonly { content?: readonly { text?: string }[] }[] }) => {
              captures.push((options.messages ?? []).map(message => message.content?.[0]?.text ?? ''))
              const body = page()
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })()
            },
          }),
        }
      },
    }
    const first = {
      summary: 'done', tools: [], writePaths: ['src/a.ts'], subagents: 0,
      probes: [{ id: 'P1', weight: 'light' as const, spec: 'command: grep -q multiply src/math.ts', result: 'pass' as const }],
      diffExcerpt: '+export function multiply(a: number, b: number) { return a * b }',
      notesExcerpt: '## 完成声明\n已新增 multiply',
    }
    await evaluateTask(ctx as never, agent, state(), task(), first as never)
    assert.equal(captures[0]?.length, 3, 'the default is the segmented layout (contract §4.7.3)')

    await evaluateTask(ctx as never, agent, state(), task(), first as never, { prefixCache: true })
    await evaluateTask(ctx as never, agent, state(), task(), {
      ...first, diffExcerpt: '+export function divide(a: number, b: number) { return a / b }',
    } as never, { prefixCache: true })
    const segmented = captures[1] ?? []
    assert.equal(segmented.length, 3, 'contract §4.7.3: static / semi-static / dynamic')
    assert.equal((captures[0] ?? []).length, segmented.length, 'the explicit switch and the default agree')
    assert.equal(segmented[0], captures[2]?.[0], 'the frozen-card prefix is byte-identical across audits')
    const flattened = segmented.join('\n')
    assert.match(flattened, /grep -q multiply src\/math\.ts/, 'the probe spec still reaches the judge')
    assert.match(flattened, /export function multiply/, 'the diff excerpt still reaches the judge')
    assert.match(flattened, /已新增 multiply/, 'the completion declaration still reaches the judge')
    assert.match(flattened, /hash-1/, 'the frozen goal hash still reaches the judge')

    await evaluateTask(ctx as never, agent, state(), task(), first as never, { prefixCache: false })
    assert.equal(captures[3]?.length, 1, 'prefixCache=false keeps the legacy single-string layout')
  })

  test('the progress judge also inherits the idle budget and prefixes', async () => {
    const captures: string[][] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: (options: { messages?: readonly { content?: readonly { text?: string }[] }[] }) => (async function* () {
              captures.push((options.messages ?? []).map(message => message.content?.[0]?.text ?? ''))
              const body = JSON.stringify({ verdict: 'advancing', reason: 'narrowed' })
              yield { type: 'text-delta', index: 0, text: body }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
            })(),
          }),
        }
      },
    }
    const attempts = [{
      index: 1, at: 1, signature: 'sig-1', probeVector: { P1: 'pass' as const },
      evalVerdict: 'insufficient' as const, reason: 'need sha256', missing: ['sha256'], evidenceIds: [],
    }]
    const result = await evaluateProgress(ctx as never, agent, state(), task(), attempts, { prefixCache: true })
    assert.equal(result.verdict, 'advancing')
    assert.equal(captures[0]?.length, 3)
    assert.equal(captures[0]?.[0], JSON.stringify({
      progress_version: 'goal-supervisor/progress/v1',
      task: { id: 'T1', title: '落盘', scope: ['src/**'], acceptance: ['文件存在'] },
    }), 'the task segment is the stable prefix of every progress call')
    assert.match(captures[0]?.join('\n') ?? '', /need sha256/)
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

  test('reviewer and adjudicator prompts separate an excerpt cut from a missing notes.md', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-alone-'))
    try {
      const store = new GuardStore(root)
      const systems: string[] = []
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm' },
              stream: (options: { system?: string }) => (async function* () {
                const system = options.system ?? ''
                systems.push(system)
                const seat = Number(/第 (\d+) 位/.exec(system)?.[1] ?? 0)
                const payload = system.includes('里程碑裁决者')
                  ? JSON.stringify({ verdict: 'pass', why: '探针通过' })
                  : JSON.stringify({ verdict: seat === 1 ? 'pass' : 'fail', reasons: ['审阅理由'], defects: [] })
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }),
          }
        },
      }
      const ledger = state({ enforcement: 'enforce', evaluator: { provider: 'p', model: 'm' } })
      await reviewMilestone(ctx as never, agent, ledger, [task()], 3, store, { timeoutMs: 200 })
      const reviewer = systems.find(item => item.includes('第 1 位')) ?? ''
      const adjudicator = systems.find(item => item.includes('里程碑裁决者')) ?? ''
      for (const [label, system] of [['reviewer', reviewer], ['adjudicator', adjudicator]] as const) {
        assert.ok(system !== '', `${label} prompt was captured`)
        assert.match(system, /notes 节选中的省略号\/截断由系统按预算产生/, `${label}: the excerpt is system-produced`)
        assert.match(system, /不代表磁盘上的 notes\.md 残缺/, `${label}: an excerpt is not a missing file`)
        assert.match(system, /不得因「完成声明字节数」或节选被截断判 fail\/insufficient/, `${label}: byte caps and excerpt cuts are not fail reasons`)
        assert.match(system, /判据是探针结果与证据/, `${label}: probes and evidence are the criteria`)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('materialOf includes exact notes.md byte size, per-task review files, and empty-stdout probe annotation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-meta-'))
    try {
      const store = new GuardStore(root)
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      await mkdir(join(root, 'review'), { recursive: true })
      const notesText = '## 完成声明\nT1 完成，已验证。\n'
      const declBytes = Buffer.byteLength(notesText.trimEnd(), 'utf8')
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
      assert.match(mat.facts, new RegExp(`完成声明字节数：${String(declBytes)} B`), '必须报告完成声明段精确字节数')
      assert.match(mat.facts, new RegExp(`review/T1-review-r1\\.md \\(${String(reviewBytes)} B\\)`), '必须列出本任务评审文件与字节数')
      assert.ok(!mat.facts.includes('T2-review-r1.md'), '不能混入其他任务的评审文件')
      assert.match(mat.facts, /无 stdout，仅退出码判定/, '空输出探针必须标注仅退出码判定')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('materialOf counts only the latest ## 完成声明 section, never the plugin-generated header', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-decl-only-'))
    try {
      const store = new GuardStore(root)
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      await mkdir(join(root, 'tasks', 'T2'), { recursive: true })
      await mkdir(join(root, 'tasks', 'T3'), { recursive: true })

      // B1-1: plugin header (~700 B) + declaration (~3500 B) => the full file is
      // much larger than the declaration section alone.
      const header = `# T1 · 任务头\n\n- 状态：TODO\n- 验收：${'验收条目。'.repeat(50)}\n\n`
      const decl = `## 完成声明\n\n${'已核验通过。'.repeat(190)}`
      const full1 = `${header}${decl}\n`
      const full1Bytes = Buffer.byteLength(full1, 'utf8')
      const decl1Bytes = Buffer.byteLength(decl, 'utf8')
      assert.ok(full1Bytes > decl1Bytes + 500, 'the plugin header is much larger than the declaration')
      await writeFile(store.notesPath('T1'), full1, 'utf8')

      // B1-2: two declarations appended -> only the latest one is measured.
      const latestDecl = '## 完成声明\n\nr2 最终复核通过。'
      const full2 = `${header}## 完成声明\n\nr1 初版被退回。${'细节'.repeat(100)}\n\n${latestDecl}\n`
      const decl2Bytes = Buffer.byteLength(latestDecl, 'utf8')
      await writeFile(store.notesPath('T2'), full2, 'utf8')

      // B1-3 (negative): header only, no ## 完成声明 heading.
      await writeFile(store.notesPath('T3'), header, 'utf8')

      const t1 = { ...task(), id: 'T1' }
      const t2 = { ...task(), id: 'T2' }
      const t3 = { ...task(), id: 'T3' }
      const mat = await materialOf(store, [t1, t2, t3])
      assert.match(mat.facts, new RegExp(`完成声明字节数：${String(decl1Bytes)} B（仅供参考，无硬上限）`), 'B1-1: 只计完成声明段字节数')
      assert.ok(!mat.facts.includes(`完成声明字节数：${String(full1Bytes)} B`), 'B1-1: 不得把插件头部计入完成声明字节数')
      assert.match(mat.facts, new RegExp(`完成声明字节数：${String(decl2Bytes)} B（仅供参考，无硬上限）`), 'B1-2: 多段声明只计最新一段')
      assert.match(mat.facts, /完成声明字节数：（未找到「## 完成声明」段）/, 'B1-3: 缺失声明段时不得把头部字节冒充为声明')
      assert.ok(!mat.facts.includes('上限 4096 B'), 'the facts no longer advertise a 4 KB hard ceiling')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a batch whose facts alone are ~33 KB still gives every task its declaration tail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'judge-runtime-milestone-window-'))
    try {
      const store = new GuardStore(root)
      const ids = ['T1', 'T2', 'T3'] as const
      for (const id of ids) {
        await mkdir(join(root, 'tasks', id), { recursive: true })
        // ~8 KB notes: the middle marker is what the old 1,600-character
        // declaration window dropped; the tail marker is the claim itself.
        const body = `${'验'.repeat(1300)}中段标记-${id}${'验'.repeat(1300)}\n尾部标记-${id}`
        await writeFile(store.notesPath(id), `# ${id} · 任务\n\n## 完成声明\n\n${body}\n`, 'utf8')
      }
      // ~11 KB of acceptance per task: facts alone exceed the old 24 KB ceiling.
      const acceptance = '验收条目。'.repeat(750)
      const tasks = ids.map(id => ({ ...task(), id, acceptance: [acceptance] }))
      const mat = await materialOf(store, tasks)
      for (const id of ids) {
        assert.ok(mat.notes.includes(`## ${id}`), `${id}: every task keeps a notes block`)
        assert.ok(mat.notes.includes(`中段标记-${id}`), `${id}: the declaration body survives the 8,000-character window`)
        assert.ok(mat.notes.includes(`尾部标记-${id}`), `${id}: the declaration tail is visible`)
      }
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
    reasons: ['完成声明格式不规范'],
    defects: [{ kind: 'process', detail: '完成声明缺少小节标题' }],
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
                    why: '完成声明的格式需要整理',
                    defects: [{ kind: 'process', detail: '完成声明格式需要整理' }],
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
    assert.equal(review.blocking, false)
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

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { evaluateProgress, evaluateTask, type EvalCandidate } from '../../src/host/goal-supervisor/evaluator'
import { MILESTONE_TIMEOUT_MS, reviewMilestone } from '../../src/host/goal-supervisor/milestone'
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

const candidate: EvalCandidate = { summary: 'done', tools: ['subagent'], writePaths: ['src/a.ts'], subagents: 1 }

function ctxWith(payload: string) {
  return {
    get(name: string) {
      if (name !== 'llm') return undefined
      return {
        prepareCall: async () => ({
          config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
          stream: () => (async function* () {
            yield { type: 'text-delta', index: 0, text: payload }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
          })(),
        }),
      }
    },
  }
}

const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }

describe('goal-supervisor evaluator', () => {
  test('parses a pass verdict and records the model and usage', async () => {
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass',
      criteria: [{ id: 'e1', status: 'met', why: 'probe P1 passed' }],
      violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const result = await evaluateTask(ctxWith(payload) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(result.model, 'p/m')
    assert.equal(result.criteria[0]?.status, 'met')
  })

  test('a prose-wrapped, repeated JSON answer still parses (bridged models)', async () => {
    const body = {
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass',
      criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    }
    const payload = 'The user asks for JSON. Straightforward.' + JSON.stringify(body) + JSON.stringify({ echo: true })
    const result = await evaluateTask(ctxWith(payload) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
  })

  test('a prose-wrapped progress verdict also parses', async () => {
    const payload = 'I think ' + JSON.stringify({ verdict: 'advancing', reason: 'narrowed' }) + ' done'
    const result = await evaluateProgress(ctxWith(payload) as never, agent, state(), task(), [])
    assert.equal(result.verdict, 'advancing')
  })

  test('unparseable output is insufficient, never pass', async () => {
    const result = await evaluateTask(ctxWith('not json') as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
  })

  test('a goal hash mismatch stops the call', async () => {
    const payload = JSON.stringify({ goal_hash: 'other', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue' })
    const result = await evaluateTask(ctxWith(payload) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.match(result.correction, /目标/)
  })

  test('a missing model is insufficient', async () => {
    const result = await evaluateTask({ get: () => undefined } as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /prepareCall/)
  })

  test('selects the lowest supported reasoning effort via prepareCall configure', async () => {
    const seen: { reasoningEffort?: string }[] = []
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const llmCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (
            config: Record<string, unknown>,
            _signal?: AbortSignal,
            configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
          ) => {
            const controls = configure?.(
              { maxTokens: config.maxTokens, temperature: config.temperature },
              { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
            ) ?? config
            seen.push({ reasoningEffort: controls.reasoningEffort as string | undefined })
            return {
              config: { provider: 'p', model: 'm', ...controls },
              stream: () => (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }
          },
        }
      },
    }
    const result = await evaluateTask(llmCtx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(seen[0]?.reasoningEffort, 'low')
  })

  test('unparseable output keeps model, latencyMs, and unavailable flag', async () => {
    const result = await evaluateTask(ctxWith('not json') as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.equal(result.model, 'p/m')
    assert.ok(result.latencyMs >= 0)
    assert.match(result.reason ?? '', /不可解析/)
  })

  test('transport failure preserves thrown error message and model', async () => {
    const failingCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => { throw new Error('upstream 503 service overloaded') },
        }
      },
    }
    const result = await evaluateTask(failingCtx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.equal(result.model, 'p/m')
    assert.match(result.reason ?? '', /upstream 503 service overloaded/)
  })

  test('terminal finish error chunk reports the real error instead of unparseable output', async () => {
    const finishErrCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 4000 },
            stream: () => (async function* () {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'rate limit exceeded' } } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(finishErrCtx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.equal(result.model, 'p/m')
    assert.match(result.reason ?? '', /rate limit exceeded/)
  })

  test('an empty model reply is reported with the EMPTY_RESPONSE code, not as an unparseable result', async () => {
    // The exact shape the antigravity bridge produced in a real run: a normal
    // stop with zero content blocks. DSH already classifies it; the plugin used
    // to collapse it into "unparseable", which hid the real cause.
    const emptyCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 4000 },
            stream: () => (async function* () {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'provider returned no content blocks' } } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(emptyCtx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /EMPTY_RESPONSE/)
    assert.match(result.reason ?? '', /未返回任何文本/)
  })

  test('a primary judge that returns no text is replaced by the configured fallback route', async () => {
    const ok = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass',
      criteria: [{ id: 'e1', status: 'met', why: 'probe P1 passed' }],
      violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const calls: string[] = []
    const fallbackCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            const model = String(config.model)
            calls.push(model)
            return {
              config: { provider: 'p', model, temperature: 0, maxTokens: 4000 },
              stream: () => (async function* () {
                if (model === 'primary') {
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no content' } } }
                  return
                }
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    })
    const result = await evaluateTask(fallbackCtx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(result.model, 'p2/fallback', 'the verdict names the model that actually judged')
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'EMPTY_RESPONSE' }])
    // The primary route keeps its two attempts before the fallback is tried.
    assert.deepEqual(calls, ['primary', 'primary', 'fallback'])
  })

  test('an exhausted quota stays visible instead of silently switching within one provider', async () => {
    let calls = 0
    const quotaCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => {
            calls += 1
            return {
              config: { provider: 'p', model: 'primary', temperature: 0, maxTokens: 4000 },
              stream: () => (async function* () {
                yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'balance exhausted' } } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p', model: 'same-provider-backup' },
    })
    const result = await evaluateTask(quotaCtx as never, agent, ledger, task(), candidate)
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /QUOTA/)
    assert.equal(result.fallbacks, undefined)
    // A quota/auth failure cannot be fixed by retrying the same route, so the
    // judge asks once and reports instead of burning a second call.
    assert.equal(calls, 1, 'a definitive failure is not retried on the same route')
  })

  test('a primary and a fallback route that both fail still report the switch', async () => {
    const calls: string[] = []
    const failingCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            const model = String(config.model)
            calls.push(model)
            return {
              config: { provider: 'p', model, temperature: 0, maxTokens: 4000 },
              stream: () => (async function* () {
                yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no content' } } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    })
    const result = await evaluateTask(failingCtx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    // Once the fallback ALSO failed, `loop.ts` never learned the judge had been
    // switched, so `eval.fallback` was silently dropped from the audit trail.
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'EMPTY_RESPONSE' }])
    assert.deepEqual(calls, ['primary', 'primary', 'fallback', 'fallback'])
  })

  test('a failure message that already names its code is not labelled twice', async () => {
    const labelledCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 4000 },
            stream: () => (async function* () {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: '鉴权失败（AUTH）' } } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(labelledCtx as never, agent, state(), task(), candidate)
    assert.equal(result.unavailable, true)
    const occurrences = (result.reason ?? '').split('AUTH').length - 1
    assert.equal(occurrences, 1, `the code appears exactly once: ${JSON.stringify(result.reason)}`)
  })

  test('the prompt carries the visual witness, including an unavailable one', async () => {
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'insufficient', criteria: [], violations: [], missing: ['no proof'],
      correction: '', next_action: 'retry',
    })
    const prompts: string[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: () => (async function* () {
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const realCtx = {
      get(name: string) {
        const base = ctx.get(name) as { prepareCall?: unknown } | undefined
        if (base === undefined) return undefined
        return {
          prepareCall: async (...args: unknown[]) => {
            const prepared = await (base.prepareCall as (...a: unknown[]) => Promise<{ config: Record<string, unknown>, stream: (o: Record<string, unknown>) => AsyncIterable<unknown> }>)(...args)
            return {
              ...prepared,
              stream: (options: Record<string, unknown>) => {
                const messages = options.messages as { content?: { text?: string }[] }[] | undefined
                prompts.push(messages?.flatMap(message => message.content?.map(part => part.text ?? '') ?? []).join('\n') ?? '')
                return prepared.stream(options)
              },
            }
          },
        }
      },
    }
    await evaluateTask(realCtx as never, agent, state(), task(), {
      ...candidate,
      visualWitness: { result: 'unavailable', reason: '本任务没有截图', images: [] },
    })
    assert.ok(prompts.length > 0)
    assert.match(prompts[0] ?? '', /visual_witness/)
    assert.match(prompts[0] ?? '', /本任务没有截图/)
    // The SYSTEM text names CANDIDATE.visual_witness, so the field must live on
    // the candidate object — a top-level field is invisible to that instruction.
    // v4.0 three-segment default: merge the payload segments so the assertions
    // below keep their original meaning (they are about the payload, not about
    // how many messages carry it).
    const parsed = Object.assign({}, ...(prompts[0] ?? '').split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>)) as {
      visual_witness?: unknown
      candidate?: { visual_witness?: { result?: string } }
    }
    assert.equal(parsed.visual_witness, undefined, 'the witness is not a top-level field')
    assert.equal(parsed.candidate?.visual_witness?.result, 'unavailable')
  })

  test('the prompt omits the visual witness entirely when the run never enabled it', async () => {
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'insufficient', criteria: [], violations: [], missing: ['no proof'],
      correction: '', next_action: 'retry',
    })
    const prompts: string[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: (options: { messages?: { content?: { text?: string }[] }[] }) => {
              prompts.push(options.messages?.flatMap(message => message.content?.map(part => part.text ?? '') ?? []).join('\n') ?? '')
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })()
            },
          }),
        }
      },
    }
    await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.ok(prompts.length > 0)
    // v4.0 three-segment default: merge the payload segments so the assertions
    // below keep their original meaning (they are about the payload, not about
    // how many messages carry it).
    const parsed = Object.assign({}, ...(prompts[0] ?? '').split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>)) as {
      visual_witness?: unknown
      candidate?: Record<string, unknown>
    }
    // A null top-level field was both duplicated and invisible to the prompt's
    // own instruction; when there is no witness the key must simply be absent.
    assert.equal('visual_witness' in parsed, false)
    assert.equal('visual_witness' in (parsed.candidate ?? {}), false)
  })

  test('an empty reply is EMPTY_RESPONSE and moves to the fallback route', async () => {
    const ok = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const calls: string[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            const model = String(config.model)
            calls.push(model)
            return {
              config: { provider: 'p', model },
              stream: () => (async function* () {
                if (model === 'primary') {
                  // A normal stop with no content block at all.
                  yield { type: 'finish', reason: { kind: 'stop' } }
                  return
                }
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p', model: 'fallback' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(result.model, 'p/fallback')
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p/fallback', code: 'EMPTY_RESPONSE' }])
  })

  test('a verdict truncated twice is MAX_TOKENS, not unparseable, and switches routes', async () => {
    const ok = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            const model = String(config.model)
            return {
              config: { provider: 'p', model },
              stream: () => (async function* () {
                if (model === 'primary') {
                  yield { type: 'finish', reason: { kind: 'max-tokens' } }
                  return
                }
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p', model: 'fallback' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p/fallback', code: 'MAX_TOKENS' }])
  })

  test('distinguishes missing provider vs missing model', async () => {
    const noProvider = await evaluateTask(ctxWith('{}') as never, { model: { current: () => ({ model: 'm' }) } }, state(), task(), candidate)
    assert.equal(noProvider.unavailable, true)
    assert.match(noProvider.reason ?? '', /provider/)
    const noModel = await evaluateTask(ctxWith('{}') as never, { model: { current: () => ({ provider: 'p' }) } }, state(), task(), candidate)
    assert.equal(noModel.unavailable, true)
    assert.match(noModel.reason ?? '', /model/)
  })

  test('goal hash mismatch is an integrity anomaly, not an unavailable outage', async () => {
    const payload = JSON.stringify({ goal_hash: 'wrong-hash', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue' })
    const result = await evaluateTask(ctxWith(payload) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, false)
    assert.equal(result.goalHashMismatch, true)
    assert.equal(result.model, 'p/m')
    assert.match(result.reason ?? '', /目标 hash 不匹配/)
  })

  test('derives observable fail reason from violations or unmet criteria when missing is empty', async () => {
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'fail',
      criteria: [{ id: 'c1', status: 'unmet', why: 'missing multiply export' }],
      violations: [{ type: 'discipline', why: 'main session ran bash' }],
      missing: [], correction: '', next_action: 'fix',
    })
    const result = await evaluateTask(ctxWith(payload) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'fail')
    assert.equal(result.unavailable, false)
    assert.match(result.reason ?? '', /main session ran bash/)
  })

  test('includes deterministic probes, diff excerpt, and notes in the evaluator prompt', async () => {
    // Three-segment default (contract §4.7.3): every field still reaches the
    // judge, but the static goal card / task definition / dynamic evidence are
    // separate messages so the prefix cache can hit. The assertion below pins
    // both facts: exactly three segments, and the concatenation unchanged.
    let segments: string[] = []
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const captureCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 4000 },
            stream: (options: { messages?: readonly { content?: readonly { text?: string }[] }[] }) => {
              segments = (options.messages ?? []).map(message => message.content?.[0]?.text ?? '')
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })()
            },
          }),
        }
      },
    }
    const richCandidate: EvalCandidate = {
      ...candidate,
      probes: [{ id: 'C1', weight: 'heavy', spec: 'command: grep -q multiply src/math.ts', result: 'pass', detail: 'exit 0' }],
      changedPaths: ['src/math.ts'],
      diffExcerpt: '+export function multiply(a: number, b: number) { return a * b }',
      notesExcerpt: '## 完成声明\n已新增 multiply',
    }
    const result = await evaluateTask(captureCtx as never, agent, state(), task(), richCandidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(segments.length, 3, '评估请求默认拆成 3 段前缀缓存友好的消息')
    const capturedPrompt = segments.join('\n')
    assert.match(capturedPrompt, /grep -q multiply src\/math\.ts/)
    assert.match(capturedPrompt, /export function multiply/)
    assert.match(capturedPrompt, /已新增 multiply/)
  })

  test('uses state.evaluator route for evaluateTask, evaluateProgress, and reviewMilestone when configured', async () => {
    const called: { provider?: unknown; model?: unknown }[] = []
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const progressPayload = JSON.stringify({ verdict: 'advancing', reason: 'narrowed failure' })
    const reviewPayload = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
    let responseBody = payload
    const routeCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            called.push({ provider: config.provider, model: config.model })
            return {
              config,
              stream: () => (async function* () {
                yield { type: 'text-delta', index: 0, text: responseBody }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: responseBody } }
              })(),
            }
          },
        }
      },
    }
    const configuredState = state({ evaluator: { provider: 'second-opinion', model: 'auditor-v2' } } as Partial<GuardState>)
    const evalResult = await evaluateTask(routeCtx as never, agent, configuredState, task(), candidate)
    assert.equal(evalResult.verdict, 'pass')
    assert.equal(evalResult.model, 'second-opinion/auditor-v2')

    responseBody = progressPayload
    const progressResult = await evaluateProgress(routeCtx as never, agent, configuredState, task(), [])
    assert.equal(progressResult.verdict, 'advancing')
    assert.equal(progressResult.model, 'second-opinion/auditor-v2')

    responseBody = reviewPayload
    const reviewResult = await reviewMilestone(
      routeCtx as never,
      agent,
      { ...configuredState, enforcement: 'enforce' },
      [task()],
      1,
      new GuardStore('/nonexistent-milestone-root'),
    )
    assert.equal(reviewResult?.verdict, 'pass')
    assert.equal(reviewResult?.model, 'second-opinion/auditor-v2')

    assert.equal(called.length, 5, '1 task eval + 1 progress eval + 3 milestone reviewers')
    for (const call of called) {
      assert.deepEqual(call, { provider: 'second-opinion', model: 'auditor-v2' })
    }
  })

  test('honours an explicit evaluator reasoningEffort instead of forcing the lowest effort', async () => {
    const seenEfforts: (string | undefined)[] = []
    const payload = JSON.stringify({
      goal_hash: state().goalHash, goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (
            cfg: Record<string, unknown>,
            _signal?: AbortSignal,
            configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
          ) => {
            const configured = configure?.({ temperature: 0 }, { reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } })
            seenEfforts.push(configured?.reasoningEffort as string | undefined)
            return {
              config: cfg,
              stream: () => (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }
          },
        }
      },
    }
    const agent = { model: { current: () => ({ provider: 'main-p', model: 'main-m' }) } }
    const withMax = state({ evaluator: { provider: 'p', model: 'm', reasoningEffort: 'max' } } as Partial<GuardState>)
    const res1 = await evaluateTask(ctx as never, agent, withMax, task(), candidate)
    assert.equal(res1.verdict, 'pass')
    const withoutExplicit = state({ evaluator: { provider: 'p', model: 'm' } } as Partial<GuardState>)
    const res2 = await evaluateTask(ctx as never, agent, withoutExplicit, task(), candidate)
    assert.equal(res2.verdict, 'pass')
    assert.deepEqual(seenEfforts, ['max', 'low'])
  })

  test('retries once after a transport failure instead of reporting an evaluator outage', async () => {
    const payload = JSON.stringify({
      goal_hash: state().goalHash, goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
            stream: () => (async function* () {
              calls += 1
              if (calls === 1) throw new Error('socket hang up')
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.equal(calls, 2, 'one transient failure must be retried, not folded into "unavailable"')
    assert.equal(result.verdict, 'pass')
  })

  test('reports the timeout budget instead of echoing the transport abort', async () => {
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
            stream: (input: { signal: AbortSignal }) => (async function* () {
              await new Promise((_resolve, reject) => {
                input.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
              })
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate, { timeoutMs: 20 })
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /调用超时/)
    assert.match(result.reason ?? '', /20ms/)
    assert.ok(!(result.reason ?? '').includes('Request was aborted'), `timeout must not look like a transport abort: ${result.reason}`)
  })

  test('a retry after a timeout gets its own budget instead of failing on the first signal', async () => {
    const payload = JSON.stringify({
      goal_hash: state().goalHash, goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
            stream: (input: { signal: AbortSignal }) => (async function* () {
              calls += 1
              if (calls === 1) {
                await new Promise((_resolve, reject) => {
                  input.signal.addEventListener('abort', () => reject(new Error('Request was aborted')))
                })
              }
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate, { timeoutMs: 20 })
    assert.equal(calls, 2, 'the second attempt must not inherit the first attempt\'s aborted signal')
    assert.equal(result.verdict, 'pass')
  })

  test('progress evaluation also names a timeout instead of a bare abort', async () => {
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 800 },
            stream: (input: { signal: AbortSignal }) => (async function* () {
              await new Promise((_resolve, reject) => {
                input.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
              })
            })(),
          }),
        }
      },
    }
    const result = await evaluateProgress(ctx as never, agent, state(), task(), [], { timeoutMs: 20 })
    assert.equal(result.verdict, 'unknown')
    assert.match(result.reason, /调用超时/)
  })

  test('milestone review uses a 60s default budget, retries transient failures, and writes a diagnostic report on reviewer timeout', async () => {
    assert.equal(MILESTONE_TIMEOUT_MS, 60_000, 'milestone reviewers share the 60s evaluator budget')

    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-'))
    try {
      const store = new GuardStore(root)
      // 1) Transient failure on reviewer 2 recovers on retry and produces a pass.
      const seenByReviewer = new Map<string, number>()
      const retryCtx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
              stream: (options: { system?: string }) => (async function* () {
                const who = options.system ?? ''
                const count = (seenByReviewer.get(who) ?? 0) + 1
                seenByReviewer.set(who, count)
                if (who.includes('第 2 位') && count === 1) {
                  yield { type: 'text-delta', index: 0, text: '先说几句非 JSON' }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: '先说几句非 JSON' } }
                  return
                }
                const ok = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }),
          }
        },
      }
      const recovered = await reviewMilestone(retryCtx as never, agent, state(), [task()], 1, store, { timeoutMs: 25 })
      assert.equal(recovered?.verdict, 'pass')
      assert.equal(recovered?.reason, undefined)

      // 2) Persistent timeout on reviewer 3 still writes review/round-2.md with the exact timeout cause
      //    and keeps the other two reviewers' verdicts instead of returning null and leaving review/ empty.
      let reviewer3Attempts = 0
      const timeoutCtx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
              stream: (options: { system?: string; signal: AbortSignal }) => (async function* () {
                if ((options.system ?? '').includes('第 3 位')) {
                  reviewer3Attempts += 1
                  await new Promise((_resolve, reject) => {
                    options.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
                  })
                }
                const ok = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }),
          }
        },
      }
      const partial = await reviewMilestone(timeoutCtx as never, agent, state({ enforcement: 'enforce' }), [task()], 2, store, { timeoutMs: 25 })
      assert.ok(partial !== null, 'a reviewer timeout must produce a diagnostic report, not null')
      assert.equal(partial.verdict, 'insufficient')
      assert.equal(reviewer3Attempts, 2, 'a timed-out reviewer gets one fresh retry')
      assert.match(partial.reason ?? '', /调用超时（25ms）/)
      assert.equal(partial.reviewers[0]?.verdict, 'pass')
      assert.equal(partial.reviewers[1]?.verdict, 'pass')
      assert.equal(partial.reviewers[2]?.verdict, 'insufficient')
      const report = await readFile(join(root, 'review', 'round-2.md'), 'utf8')
      assert.match(report, /审阅者 1 · pass/)
      assert.match(report, /审阅者 3 · insufficient/)
      assert.match(report, /调用超时（25ms）/)

      // 3) Split verdict where the adjudicator itself times out records the adjudicator failure instead of hiding it.
      const splitAdjTimeoutCtx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
              stream: (options: { system?: string; signal: AbortSignal }) => (async function* () {
                const sys = options.system ?? ''
                if (sys.includes('裁决者')) {
                  await new Promise((_resolve, reject) => {
                    options.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
                  })
                }
                const verdict = sys.includes('第 2 位') ? 'fail' : 'pass'
                const body = JSON.stringify({ verdict, reasons: [verdict === 'fail' ? '缺证据' : 'ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const adjFail = await reviewMilestone(splitAdjTimeoutCtx as never, agent, state({ enforcement: 'enforce' }), [task()], 3, store, { timeoutMs: 25 })
      assert.ok(adjFail !== null)
      assert.equal(adjFail.verdict, 'insufficient')
      assert.match(adjFail.adjudicator?.why ?? '', /裁决失败：调用超时（25ms）/)
      assert.match(adjFail.reason ?? '', /裁决失败：调用超时（25ms）/)
      const round3 = await readFile(join(root, 'review', 'round-3.md'), 'utf8')
      assert.match(round3, /## 裁决/)
      assert.match(round3, /裁决失败：调用超时（25ms）/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // `AbortSignal.timeout()` rejects a hanging provider with a DOMException whose
  // `code` is the NUMBER 23, so the old `typeof code === 'string'` classifier read
  // every deadline as "no code" and never tried the configured fallback.
  test('an AbortSignal timeout is TIMEOUT, so the evaluator fallback is tried', async () => {
    const ok = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => ({
            config: { provider: String(config.provider), model: String(config.model) },
            stream: (options: { signal: AbortSignal }) => (async function* () {
              if (config.model === 'primary') {
                await new Promise((_resolve, reject) => {
                  options.signal.addEventListener('abort', () => reject(options.signal.reason))
                })
                return
              }
              yield { type: 'text-delta', index: 0, text: ok }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
            })(),
          }),
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate, { timeoutMs: 20 })
    assert.equal(result.verdict, 'pass')
    assert.equal(result.model, 'p2/fallback')
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'TIMEOUT' }])
  })

  test('a timed-out progress evaluation is TIMEOUT, so the progress fallback is tried', async () => {
    const ok = JSON.stringify({ verdict: 'advancing', reason: 'narrowed the failure' })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => ({
            config: { provider: String(config.provider), model: String(config.model) },
            stream: (options: { signal: AbortSignal }) => (async function* () {
              if (config.model === 'primary') {
                await new Promise((_resolve, reject) => {
                  options.signal.addEventListener('abort', () => reject(options.signal.reason))
                })
                return
              }
              yield { type: 'text-delta', index: 0, text: ok }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateProgress(ctx as never, agent, state({
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    }), task(), [], { timeoutMs: 20 })
    assert.equal(result.verdict, 'advancing')
    assert.equal(result.model, 'p2/fallback')
    // The caller records this as an `eval.fallback` ledger event; without it the
    // verdict looks as if the primary judge produced it.
    assert.deepEqual(result.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'TIMEOUT' }])
  })

  test('a truncated progress evaluation reports MAX_TOKENS instead of retrying with a made-up budget', async () => {
    const budgets: (number | undefined)[] = []
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            budgets.push(config.maxTokens === undefined ? undefined : Number(config.maxTokens))
            return {
              config: { provider: 'p', model: 'm', temperature: 0 },
              stream: () => (async function* () {
                calls += 1
                yield { type: 'finish', reason: { kind: 'max-tokens' } }
              })(),
            }
          },
        }
      },
    }
    const result = await evaluateProgress(ctx as never, agent, state(), task(), [])
    // The judge uses the model's own output budget (a normal-conversation call),
    // so a truncation is the model's ceiling: report it, never invent a budget.
    assert.equal(result.verdict, 'unknown')
    assert.match(result.reason ?? '', /MAX_TOKENS/)
    assert.deepEqual(budgets, [undefined], 'no explicit maxTokens is requested')
    assert.equal(calls, 1, 'a truncation is not retried on the same route')
  })

  test('fallback labels carry the reasoning level, so a same-model downgrade is visible', async () => {
    const ok = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => {
            calls += 1
            const call = calls
            return {
              config: { provider: String(config.provider), model: String(config.model) },
              stream: () => (async function* () {
                if (call < 3) {
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no content' } } }
                  return
                }
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'm', reasoningEffort: 'low' },
      evaluatorFallback: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.deepEqual(result.fallbacks, [{ from: 'p/m (low)', to: 'p/m (high)', code: 'EMPTY_RESPONSE' }])
  })

  test('a milestone batch with mixed failure codes still switches to the fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-mixed-'))
    try {
      const store = new GuardStore(root)
      const seen = { reviewers: 0 }
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: 2500 },
              stream: (options: { system?: string }) => (async function* () {
                const system = options.system ?? ''
                const primary = config.model === 'primary'
                seen.reviewers += 1
                if (primary && system.includes('第 1 位')) {
                  // A definitive route failure listed FIRST: reading only the
                  // first coded failure made the whole fallback decision 'report'
                  // even though reviewer 3 failed for a switchable reason.
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
                  return
                }
                if (primary && system.includes('第 3 位')) {
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'no text' } } }
                  return
                }
                const payload = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({
        evaluator: { provider: 'p', model: 'primary' },
        evaluatorFallback: { provider: 'p2', model: 'fallback' },
      }), [task()], 1, store, { timeoutMs: 50 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'pass', 'the fallback route answered the unproven batch')
      assert.equal(review.model, 'p2/fallback')
      assert.deepEqual(review.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'EMPTY_RESPONSE' }])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a final evaluator failure names the route with its reasoning level', async () => {
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: () => (async function* () {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'balance exhausted' } } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(ctx as never, agent, state({
      evaluator: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    }), task(), candidate)
    assert.equal(result.unavailable, true)
    assert.equal(result.model, 'p/m (low)')
  })

  test('an adjudicator failure does not repeat a code its message already carries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-dup-'))
    try {
      const store = new GuardStore(root)
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 2500 },
              stream: (options: { system?: string }) => (async function* () {
                const system = options.system ?? ''
                if (system.includes('裁决者')) {
                  // The message already carries the provider-neutral code; the
                  // renderer used to append it a second time.
                  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: '模型未返回任何文本（EMPTY_RESPONSE）' } } }
                  return
                }
                const verdict = system.includes('第 2 位') ? 'fail' : 'pass'
                const body = JSON.stringify({ verdict, reasons: ['r'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({ enforcement: 'enforce' }), [task()], 1, store, { timeoutMs: 200 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'insufficient')
      const why = review.adjudicator?.why ?? ''
      assert.match(why, /^裁决失败：/)
      assert.equal((why.match(/EMPTY_RESPONSE/g) ?? []).length, 1, `the code appears exactly once: ${why}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a reviewer timeout is TIMEOUT, so the milestone fallback route is tried', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-timeout-'))
    try {
      const store = new GuardStore(root)
      const ok = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { provider: String(config.provider), model: String(config.model), temperature: 0, maxTokens: Number(config.maxTokens) },
              stream: (options: { signal: AbortSignal }) => (async function* () {
                if (config.model === 'primary') {
                  await new Promise((_resolve, reject) => {
                    options.signal.addEventListener('abort', () => reject(options.signal.reason))
                  })
                  return
                }
                yield { type: 'text-delta', index: 0, text: ok }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: ok } }
              })(),
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({
        evaluator: { provider: 'p', model: 'primary' },
        evaluatorFallback: { provider: 'p2', model: 'fallback' },
      }), [task()], 1, store, { timeoutMs: 20 })
      assert.ok(review !== null)
      assert.equal(review.verdict, 'pass')
      assert.equal(review.model, 'p2/fallback')
      assert.deepEqual(review.fallbacks, [{ from: 'p/primary', to: 'p2/fallback', code: 'TIMEOUT' }])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('milestone reviewer and adjudicator prompts state that checkpoint commits/tags are automatic plugin actions (F2)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-prompt-'))
    try {
      const store = new GuardStore(root)
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      await writeFile(join(root, 'tasks', 'T1', 'notes.md'), '## 完成声明\nT1 ok\n', 'utf8')
      const systems: string[] = []
      const replies = [
        JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] }),
        JSON.stringify({ verdict: 'fail', reasons: ['no'], defects: ['d'] }),
        JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] }),
        JSON.stringify({ verdict: 'pass', why: 'adjudicated' }),
      ]
      let call = 0
      const ctx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 400 },
              stream: (options: { system?: string }) => {
                systems.push(options.system ?? '')
                const reply = replies[call++] ?? replies[0]
                return (async function* () {
                  yield { type: 'text-delta', index: 0, text: reply }
                  yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
                })()
              },
            }),
          }
        },
      }
      const review = await reviewMilestone(ctx as never, agent, state({ enforcement: 'enforce' }), [task()], 1, store, { timeoutMs: 200 })
      assert.ok(review !== null)
      assert.equal(systems.length, 4, '3 reviewers + 1 adjudicator')
      for (const reviewerSys of systems.slice(0, 3)) {
        assert.match(reviewerSys, /插件督导自动完成/, 'reviewer prompt must explain automatic plugin checkpoint commits')
        assert.match(reviewerSys, /手动 commit/, 'reviewer prompt must forbid blaming automatic commits as manual commits')
      }
      assert.match(systems[3], /插件督导自动完成/, 'adjudicator prompt must explain automatic plugin checkpoint commits')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('non-strict milestone runs 1 reviewer on pass and escalates to 3 reviewers + adjudicator on fail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-milestone-escalate-'))
    try {
      const store = new GuardStore(root)
      let passCalls = 0
      const passCtx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 400 },
              stream: () => (async function* () {
                passCalls += 1
                const body = JSON.stringify({ verdict: 'pass', reasons: ['ok'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const fastPass = await reviewMilestone(passCtx as never, agent, state({ enforcement: 'warn-only' }), [task()], 1, store, { timeoutMs: 200 })
      assert.ok(fastPass !== null)
      assert.equal(fastPass.verdict, 'pass')
      assert.equal(passCalls, 1, 'non-strict green milestone settles with 1 reviewer call')
      assert.equal(fastPass.reviewers.length, 1)

      let escCalls = 0
      const escCtx = {
        get(name: string) {
          if (name !== 'llm') return undefined
          return {
            prepareCall: async () => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 400 },
              stream: (options: { system?: string }) => (async function* () {
                escCalls += 1
                const sys = options.system ?? ''
                const body = sys.includes('里程碑裁决者')
                  ? JSON.stringify({ verdict: 'pass', why: '多数通过且探针全绿', defects: [] })
                  : sys.includes('第 1 位')
                    ? JSON.stringify({ verdict: 'fail', reasons: ['疑点'], defects: [{ kind: 'functional', detail: '疑点' }] })
                    : JSON.stringify({ verdict: 'pass', reasons: ['复核通过'], defects: [] })
                yield { type: 'text-delta', index: 0, text: body }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
              })(),
            }),
          }
        },
      }
      const escalated = await reviewMilestone(escCtx as never, agent, state({ enforcement: 'warn-only' }), [task()], 2, store, { timeoutMs: 200 })
      assert.ok(escalated !== null)
      assert.equal(escalated.verdict, 'pass')
      assert.equal(escalated.reviewers.length, 3, 'first-reviewer fail escalates to full 3-reviewer panel')
      assert.equal(escCalls, 4, '1 initial fail + 2 escalated reviewers + 1 adjudicator')
      assert.equal(escalated.adjudicator?.verdict, 'pass')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  test('a MAX_TOKENS verdict at an explicit high effort retries the same route at the lowest effort', async () => {
    // R3's outage: the judge ran at Max, reasoning consumed the shared output
    // budget, and three truncated calls blocked the whole run. One automatic
    // downgrade turns that into a successful verdict.
    const payload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const efforts: unknown[] = []
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (_config: Record<string, unknown>, _signal?: AbortSignal, configure?: (controls: Record<string, unknown>, info: Record<string, unknown>) => Record<string, unknown>) => {
            efforts.push(configure?.({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }).reasoningEffort)
            calls += 1
            const call = calls
            return {
              config: { provider: 'p', model: 'm', temperature: 0 },
              stream: () => (async function* () {
                if (call === 1) {
                  yield { type: 'finish', reason: { kind: 'max-tokens' } }
                  return
                }
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({ evaluator: { provider: 'p', model: 'm', reasoningEffort: 'max' } })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.deepEqual(efforts, ['max', 'low'], '第二次必须用最低 effort 重试同一路由')
    assert.deepEqual(result.fallbacks, [{ from: 'p/m (max)', to: 'p/m (auto-lower-effort)', code: 'MAX_TOKENS' }])
  })

  test('the progress judge gets the same truncation retry', async () => {
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => {
            calls += 1
            const call = calls
            return {
              config: { provider: 'p', model: 'm', temperature: 0 },
              stream: () => (async function* () {
                if (call === 1) {
                  yield { type: 'finish', reason: { kind: 'max-tokens' } }
                  return
                }
                const payload = JSON.stringify({ verdict: 'advancing', reason: '补了真实输出' })
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }
          },
        }
      },
    }
    const ledger = state({ evaluator: { provider: 'p', model: 'm', reasoningEffort: 'max' } })
    const progress = await evaluateProgress(ctx as never, agent, ledger, task(), [{
      index: 1, at: 1, signature: 'sig', probeVector: { P1: 'pass' }, evalVerdict: 'insufficient', evidenceIds: [],
    }])
    assert.equal(progress.verdict, 'advancing')
    assert.deepEqual(progress.fallbacks, [{ from: 'p/m (max)', to: 'p/m (auto-lower-effort)', code: 'MAX_TOKENS' }])
  })

  test('the progress judge sees attempt reasons, missing items and every probe result', async () => {
    // R5: the judge got three hashes plus an empty failed_probes list, so it
    // could only read "identical signature" as "identical approach".
    // Three-segment default (contract §4.7.3): the task, the probe table and the
    // attempt trail are separate messages. Merging them must still yield every
    // field the single-message payload used to carry.
    let segments: string[] = []
    let system = ''
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0 },
            stream: (options: { system?: string; messages?: readonly { content?: readonly { text?: string }[] }[] }) => {
              system = options.system ?? ''
              segments = (options.messages ?? []).map(message => message.content?.[0]?.text ?? '')
              const payload = JSON.stringify({ verdict: 'advancing', reason: '补了 config.rs 的真实输出' })
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })()
            },
          }),
        }
      },
    }
    const ledger = state({ evaluator: { provider: 'p', model: 'm' } })
    const taskWith = task({
      probeResults: { P1: { result: 'pass', at: 1 }, P2: { result: 'fail', at: 2 } },
    })
    const attempts = [
      {
        index: 1, at: 1, signature: 'sig-1', probeVector: { P1: 'pass' as const, P2: 'fail' as const },
        evalVerdict: 'insufficient' as const, reason: '需要 config.rs 的 diff', missing: ['config.rs 的 diff'],
        evidenceIds: [],
      },
      {
        index: 2, at: 2, signature: 'sig-1', probeVector: { P1: 'pass' as const, P2: 'fail' as const },
        evalVerdict: 'insufficient' as const, reason: '需要 parse("v90") 的输出', missing: ['parse("v90") 输出'],
        evidenceIds: [],
      },
    ]
    const result = await evaluateProgress(ctx as never, agent, ledger, taskWith, attempts)
    assert.equal(result.verdict, 'advancing')
    assert.match(system, /签名/, 'prompt 必须解释签名是什么')
    assert.match(system, /状态/, 'prompt 必须说明签名来自工作区状态')
    assert.equal(segments.length, 3, '进展评估请求默认拆成 3 段')
    const body = Object.assign({}, ...segments.map(segment => JSON.parse(segment) as Record<string, unknown>)) as {
      attempts: { reason?: string; missing?: readonly string[] }[]
      probe_results?: { id: string; result: string }[]
    }
    assert.equal(body.attempts[0]?.reason, '需要 config.rs 的 diff')
    assert.deepEqual(body.attempts[1]?.missing, ['parse("v90") 输出'])
    assert.deepEqual(body.probe_results, [
      { id: 'P1', result: 'pass' },
      { id: 'P2', result: 'fail' },
    ], '通过和失败的探针都要给，不能只给失败项')
  })

  test('an unverifiable progress verdict is parsed instead of collapsing into unknown', async () => {
    const payload = JSON.stringify({ verdict: 'unverifiable', reason: '看不到改动，缺 config.rs 的 diff' })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0 },
            stream: () => (async function* () {
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const result = await evaluateProgress(ctx as never, agent, state(), task(), [{
      index: 1, at: 1, signature: 'sig', probeVector: { P1: 'pass' }, evalVerdict: 'insufficient', evidenceIds: [],
    }])
    assert.equal(result.verdict, 'unverifiable')
    assert.match(result.reason, /看不到改动/)
  })

})

describe('goal-supervisor evaluator system prompt', () => {
  const payload = JSON.stringify({
    goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
  })

  function ctxWithSystem(systems: string[]) {
    return {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0 },
            stream: (input: { system?: string }) => (async function* () {
              systems.push(typeof input.system === 'string' ? input.system : '')
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
  }

  test('a run without visual evidence is told not to demand a visual witness', async () => {
    // The R5 shape: the run never enabled visual evidence, so `visual_witness`
    // is absent from the payload — yet SYSTEM kept ordering the judge to judge
    // the screenshot from it and to answer `insufficient` without it.
    const systems: string[] = []
    const result = await evaluateTask(ctxWithSystem(systems) as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(systems.length, 1)
    assert.ok(!systems[0]?.includes('CANDIDATE.visual_witness'), '未启用视觉取证时不得要求 visual_witness')
    assert.match(systems[0] ?? '', /未启用视觉取证/)
  })

  test('an enabled visual run keeps the witness rule', async () => {
    const systems: string[] = []
    await evaluateTask(ctxWithSystem(systems) as never, agent, state({ visual: { enabled: true } }), task(), candidate)
    assert.match(systems[0] ?? '', /CANDIDATE\.visual_witness/)
  })
})

describe('goal-supervisor evaluator timeout handling', () => {
  const payload = JSON.stringify({
    goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
  })

  test('a timeout goes to the configured fallback instead of repeating the same route', async () => {
    const attempts: string[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: { provider: string; model: string }) => ({
            config,
            stream: (input: { signal: AbortSignal }) => (async function* () {
              attempts.push(`${config.provider}/${config.model}`)
              if (config.provider === 'p') {
                await new Promise((_resolve, reject) => {
                  input.signal.addEventListener('abort', () => reject(new Error('aborted')))
                })
              }
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const ledger = state({
      evaluator: { provider: 'p', model: 'm' },
      evaluatorFallback: { provider: 'p2', model: 'm2' },
    })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate, { timeoutMs: 20 })
    assert.equal(result.verdict, 'pass')
    assert.deepEqual(attempts, ['p/m', 'p2/m2'], '有回退路由时不得在同路由上再白等一个完整预算')
    assert.deepEqual(result.fallbacks, [{ from: 'p/m', to: 'p2/m2', code: 'TIMEOUT' }])
  })

  test('a timed-out explicit effort retries the same route at the lowest effort', async () => {
    const efforts: (string | undefined)[] = []
    let calls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (
            _config: unknown,
            _signal: AbortSignal,
            configure: (controls: Record<string, unknown>, info: Record<string, unknown>) => Record<string, unknown>,
          ) => ({
            config: { provider: 'p', model: 'm' },
            stream: (input: { signal: AbortSignal }) => (async function* () {
              calls += 1
              const controls = configure({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } })
              efforts.push(typeof controls.reasoningEffort === 'string' ? controls.reasoningEffort : undefined)
              if (calls === 1) {
                await new Promise((_resolve, reject) => {
                  input.signal.addEventListener('abort', () => reject(new Error('aborted')))
                })
              }
              yield { type: 'text-delta', index: 0, text: payload }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
            })(),
          }),
        }
      },
    }
    const ledger = state({ evaluator: { provider: 'p', model: 'm', reasoningEffort: 'max' } })
    const result = await evaluateTask(ctx as never, agent, ledger, task(), candidate, { timeoutMs: 20 })
    assert.equal(result.verdict, 'pass')
    assert.deepEqual(efforts, ['max', 'low'], '超时重试必须降档，不能原样再烧一次同样的预算')
    assert.deepEqual(result.fallbacks, [{ from: 'p/m (max)', to: 'p/m (auto-lower-effort)', code: 'TIMEOUT' }])
  })

  test('two timed-out attempts are named as such, not as a single budget', async () => {
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: (input: { signal: AbortSignal }) => (async function* () {
              await new Promise((_resolve, reject) => {
                input.signal.addEventListener('abort', () => reject(new Error('aborted')))
              })
            })(),
          }),
        }
      },
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate, { timeoutMs: 20 })
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /20ms×2/, `必须写明试了两次：${result.reason}`)
  })
})

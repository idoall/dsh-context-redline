import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { scaledTimeout } from '../shared/test-budget'
import {
  SIDE_EVAL_SYSTEM_PROMPT,
  SIDE_EVAL_TRIGGER_STEPS,
  SideEvalController,
  sideEvalCardText,
} from '../../src/host/goal-supervisor/side-eval'
import type { PrepareJudgeCall } from '../../src/host/goal-supervisor/judge-runtime'

type EventData = Record<string, unknown>

interface StreamCall {
  readonly system: string
  readonly messages: readonly unknown[]
  readonly tools: readonly unknown[]
}

interface AsyncCard {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly goalHash: string
  readonly enforcement?: 'warn-only' | 'enforce'
  readonly task?: { readonly id: string; readonly acceptance: readonly string[]; readonly scope: readonly string[] }
}

const CARD: AsyncCard = {
  goal: '只修改 src/host/goal-supervisor 下的实现并补测试',
  acceptance: '目标 spec 与 channel lane 全部通过',
  discipline: '真 TDD：先红灯后实现',
  goalHash: 'hash-u12',
  task: { id: 'U12', acceptance: ['side-eval-async.spec.ts 通过'], scope: ['src/host/goal-supervisor/side-eval.ts'] },
}

function event(type: string, data: EventData = {}): EventData {
  return { type, seq: 1, time: 1_000, data }
}

function turnStart(): EventData {
  return event('turn/start', { turn: 1 })
}

function stepStart(step: number): EventData {
  return event('step/start', { turn: 1, step })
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

function assistant(text: string): EventData {
  return event('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
}

function feedSixSteps(controller: SideEvalController): void {
  controller.observe(turnStart())
  for (let index = 0; index < SIDE_EVAL_TRIGGER_STEPS; index += 1) controller.observe(stepStart(index + 1))
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms) })
}

/**
 * Poll a predicate so a fire-and-forget evaluation can settle deterministically.
 *
 * 同一类等待预算：基准（1.5s）留在这里，缩放交给 `scaledTimeout`，否则 CI / 慢磁盘上
 * 轮询会比 `testTimeout` 先放弃，红的原因看起来像产品缺陷。
 */
async function settle(predicate: () => boolean, timeoutMs = scaledTimeout(1_500)): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
}

function verdict(overrides: EventData): string {
  return JSON.stringify({
    status: 'on_track',
    confidence: 'high',
    alignment: 'aligned',
    finding: '',
    nudge: '',
    ...overrides,
  })
}

async function* reply(body: string): AsyncIterable<unknown> {
  yield { type: 'text-delta', index: 0, text: body }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
}


function textOf(message: unknown): string {
  if (message === null || typeof message !== 'object') return ''
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const row = block as { type?: unknown; text?: unknown }
    if (row.type === 'text' && typeof row.text === 'string') parts.push(row.text)
  }
  return parts.join('\n')
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

interface CapturedEvent {
  readonly type: string
  readonly reason?: string
  readonly delivered?: boolean
  readonly code?: string
  readonly failure?: string
}

function harnessOf(
  replyBody: string,
  now?: () => number,
  cooldownMs = 0,
  extra: { readonly card?: AsyncCard; readonly completed?: () => boolean } = {},
) {
  const calls: StreamCall[] = []
  const delivered: string[] = []
  const events: CapturedEvent[] = []
  const prepareCall: PrepareJudgeCall = async (config) => ({
    config,
    stream: (streamOptions: Record<string, unknown>) => {
      calls.push({
        system: typeof streamOptions.system === 'string' ? streamOptions.system : '',
        messages: Array.isArray(streamOptions.messages) ? streamOptions.messages : [],
        tools: Array.isArray(streamOptions.tools) ? streamOptions.tools : [],
      })
      return reply(replyBody)
    },
  })
  const controller = new SideEvalController({
    llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
    frozenCard: extra.card ?? CARD,
    deliver: (message: string) => { delivered.push(message) },
    onEvent: (item: CapturedEvent) => { events.push(item) },
    cooldownMs,
    ...(now === undefined ? {} : { now }),
    ...(extra.completed === undefined ? {} : { completed: extra.completed }),
  })
  return { calls, delivered, events, controller }
}

describe('side-eval async · trigger and non-blocking delivery', () => {
  test('six activity steps run one background verdict and inject a drifting nudge', async () => {
    const h = harnessOf(verdict({
      status: 'drifting',
      confidence: 'high',
      alignment: 'drifted',
      finding: '连续修改 docs/ 下的文件',
      nudge: '先补跑 tests/channel 再继续',
    }))
    feedSixSteps(h.controller)
    await settle(() => h.delivered.length > 0)
    assert.equal(h.calls.length, 1, 'the six-step trigger runs exactly one side-eval call')
    assert.equal(h.delivered.length, 1, 'a drifting high-confidence verdict is injected once')
    const message = h.delivered[0] ?? ''
    assert.ok(message.startsWith('<supervisor_nudge>'), message)
    assert.ok(message.endsWith('</supervisor_nudge>'), message)
    assert.ok(message.includes('先补跑 tests/channel 再继续'), message)
    assert.deepEqual(h.calls[0]?.tools, [], 'a side-eval carries no tools')
    assert.equal(h.calls[0]?.messages.length, 2, 'the frozen card and the increment are separate messages')
    const types = h.events.map(item => item.type)
    assert.ok(types.includes('side_eval.done'), `expected side_eval.done in ${types.join(',')}`)
    assert.ok(types.includes('side_eval.nudge'), `expected side_eval.nudge in ${types.join(',')}`)
  })

  test('message 1 is the byte-identical frozen card and message 2 stays under 3 KB', async () => {
    let clock = 0
    const h = harnessOf(verdict({ status: 'on_track' }), () => clock)
    feedSixSteps(h.controller)
    await settle(() => h.calls.length === 1)
    clock += 60_000
    feedSixSteps(h.controller)
    await settle(() => h.calls.length === 2)
    assert.equal(h.calls.length, 2)
    const first = h.calls[0]
    const second = h.calls[1]
    assert.ok(first !== undefined && second !== undefined)
    const cardText = textOf(first.messages[0])
    assert.equal(textOf(second.messages[0]), cardText, 'the static prefix must be byte-identical across calls')
    assert.ok(cardText.includes('hash-u12'), cardText)
    assert.ok(cardText.includes('只修改 src/host/goal-supervisor'), cardText)
    const increment = textOf(second.messages[1])
    assert.ok(bytes(increment) <= 3 * 1024, `increment is ${bytes(increment)} bytes`)
    assert.ok(increment.includes('steps_since_last_eval'), increment)
  })

  test('a hung side-eval stream is skipped at the injected total budget and never blocks the main line', async () => {
    const calls: StreamCall[] = []
    const delivered: string[] = []
    const events: CapturedEvent[] = []
    const prepareCall: PrepareJudgeCall = async (config) => ({
      config,
      stream: (streamOptions: Record<string, unknown>) => {
        calls.push({
          system: typeof streamOptions.system === 'string' ? streamOptions.system : '',
          messages: Array.isArray(streamOptions.messages) ? streamOptions.messages : [],
          tools: Array.isArray(streamOptions.tools) ? streamOptions.tools : [],
        })
        const signal = streamOptions.signal
        return (async function* () {
          await new Promise<void>((_resolve, reject) => {
            if (signal instanceof AbortSignal) {
              if (signal.aborted) { reject(new Error('aborted')); return }
              signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
            }
          })
        })()
      },
    })
    const controller = new SideEvalController({
      llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: CARD,
      deliver: (message: string) => { delivered.push(message) },
      onEvent: (item: CapturedEvent) => { events.push(item) },
      cooldownMs: 0,
      idleTimeoutMs: 10_000,
      totalTimeoutMs: 40,
    })
    controller.observe(turnStart())
    for (let index = 0; index < SIDE_EVAL_TRIGGER_STEPS - 1; index += 1) controller.observe(stepStart(index + 1))
    const startedAt = Date.now()
    controller.observe(stepStart(SIDE_EVAL_TRIGGER_STEPS))
    const observeElapsed = Date.now() - startedAt
    assert.ok(observeElapsed < 500, `observe returned in ${observeElapsed}ms`)
    await settle(() => events.some(item => item.type === 'side_eval.skipped'))
    assert.ok(events.some(item => item.type === 'side_eval.skipped'), 'a hung stream degrades to side_eval.skipped')
    const skipped = events.find(item => item.type === 'side_eval.skipped')
    assert.equal(skipped?.code, 'TIMEOUT', 'the judge kernel classified the total-budget expiry')
    assert.ok((skipped?.failure ?? '').includes('调用超时'), skipped?.failure ?? '')
    assert.equal(events.some(item => item.type === 'side_eval.done'), false, 'a timeout is never a verdict')
    assert.equal(delivered.length, 0)
    assert.equal(controller.evalUnavailableStreak, 0, 'a side-eval outage never counts as evaluator unavailability')
  })

  test('on_track and low-confidence verdicts never inject', async () => {
    const onTrack = harnessOf(verdict({ status: 'on_track' }))
    feedSixSteps(onTrack.controller)
    await settle(() => onTrack.events.some(item => item.type === 'side_eval.done'))
    assert.equal(onTrack.calls.length, 1, 'the on_track verdict was actually evaluated')
    assert.ok(onTrack.events.some(item => item.type === 'side_eval.done'))
    assert.equal(onTrack.delivered.length, 0, 'on_track is never injected')

    const low = harnessOf(verdict({
      status: 'drifting',
      confidence: 'low',
      alignment: 'drifted',
      finding: '疑似漂移',
      nudge: '先确认目标再继续',
    }))
    feedSixSteps(low.controller)
    await settle(() => low.events.some(item => item.type === 'side_eval.done'))
    assert.equal(low.delivered.length, 0, 'a low-confidence verdict is never injected')
  })
})

describe('side-eval async · trigger sources', () => {
  test('a subagent completion triggers an evaluation before six steps accumulate', async () => {
    const h = harnessOf(verdict({ status: 'on_track' }))
    h.controller.observe(turnStart())
    h.controller.observe(stepStart(1))
    h.controller.observe(toolCall('s1', 'subagent', { prompt: 'probe' }))
    h.controller.observe(toolResult('s1', 'finished'))
    await settle(() => h.calls.length > 0)
    assert.equal(h.calls.length, 1, 'a completed child session is its own trigger')
  })

  test('three consecutive discussion-only steps trigger a drift evaluation', async () => {
    const h = harnessOf(verdict({ status: 'on_track' }))
    h.controller.observe(turnStart())
    for (const step of [1, 2, 3]) {
      h.controller.observe(stepStart(step))
      h.controller.observe(assistant(`讨论第 ${step} 步，还没有产出`))
    }
    h.controller.observe(stepStart(4))
    await settle(() => h.calls.length > 0)
    assert.equal(h.calls.length, 1, 'three finished discussion steps are a drift signal')
    assert.ok(h.controller.snapshot().stepsSinceLastEval < SIDE_EVAL_TRIGGER_STEPS, 'the step trigger alone would still be silent')
  })

  test('writes concentrated outside the frozen card paths trigger a drift evaluation', async () => {
    const h = harnessOf(verdict({ status: 'on_track' }))
    h.controller.observe(turnStart())
    h.controller.observe(stepStart(1))
    h.controller.observe(toolCall('e1', 'edit', { file_path: 'docs/scratch.md' }))
    await settle(() => h.calls.length > 0)
    assert.equal(h.calls.length, 1, 'an out-of-card write path is a drift signal')
  })
})

describe('side-eval async · negative paths', () => {
  test('a second trigger while a call is in flight is skipped and the model is called once', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const calls: StreamCall[] = []
    const prepareCall: PrepareJudgeCall = async (config) => ({
      config,
      stream: (streamOptions: Record<string, unknown>) => {
        calls.push({
          system: typeof streamOptions.system === 'string' ? streamOptions.system : '',
          messages: Array.isArray(streamOptions.messages) ? streamOptions.messages : [],
          tools: Array.isArray(streamOptions.tools) ? streamOptions.tools : [],
        })
        return (async function* () {
          await gate
          const body = verdict({ status: 'drifting', confidence: 'high', alignment: 'drifted', finding: 'f', nudge: 'n' })
          yield { type: 'text-delta', index: 0, text: body }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
        })()
      },
    })
    const controller = new SideEvalController({
      llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: CARD,
      deliver: () => undefined,
      cooldownMs: 0,
    })
    feedSixSteps(controller)
    await settle(() => calls.length === 1)
    assert.equal(calls.length, 1, 'the first trigger opened one call')
    feedSixSteps(controller)
    await delay(30)
    assert.equal(calls.length, 1, 'a trigger while in flight must not open a second call')
    release?.()
    await settle(() => controller.snapshot().stepsSinceLastEval === 0)
    assert.equal(calls.length, 1)
  })

  test('dispose aborts the in-flight request immediately and never delivers', async () => {
    const calls: StreamCall[] = []
    const delivered: string[] = []
    const events: CapturedEvent[] = []
    const prepareCall: PrepareJudgeCall = async (config) => ({
      config,
      stream: (streamOptions: Record<string, unknown>) => {
        calls.push({
          system: typeof streamOptions.system === 'string' ? streamOptions.system : '',
          messages: Array.isArray(streamOptions.messages) ? streamOptions.messages : [],
          tools: Array.isArray(streamOptions.tools) ? streamOptions.tools : [],
        })
        const signal = streamOptions.signal
        return (async function* () {
          await new Promise<void>((_resolve, reject) => {
            if (signal instanceof AbortSignal) {
              if (signal.aborted) { reject(new Error('aborted')); return }
              signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
            }
          })
        })()
      },
    })
    const controller = new SideEvalController({
      llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: CARD,
      deliver: (message: string) => { delivered.push(message) },
      onEvent: (item: CapturedEvent) => { events.push(item) },
      cooldownMs: 0,
    })
    feedSixSteps(controller)
    await settle(() => calls.length === 1)
    assert.equal(calls.length, 1)
    const disposedAt = Date.now()
    controller.dispose()
    await settle(() => events.some(item => item.type === 'side_eval.skipped'), scaledTimeout(500))
    const elapsed = Date.now() - disposedAt
    assert.ok(events.some(item => item.type === 'side_eval.skipped'), 'dispose records a skipped event')
    assert.equal(events.some(item => item.type === 'side_eval.done'), false)
    assert.equal(delivered.length, 0, 'nothing is delivered after dispose')
    assert.ok(elapsed < 300, `dispose settled in ${elapsed}ms`)
  })

  test('malformed JSON and missing fields are skipped without throwing', async () => {
    const broken = harnessOf('not-json-at-all')
    broken.controller.observe(turnStart())
    assert.doesNotThrow(() => {
      for (let index = 0; index < SIDE_EVAL_TRIGGER_STEPS; index += 1) broken.controller.observe(stepStart(index + 1))
    })
    await settle(() => broken.events.some(item => item.type === 'side_eval.skipped'))
    assert.ok(broken.events.some(item => item.type === 'side_eval.skipped'))
    assert.equal(broken.delivered.length, 0)

    const missing = harnessOf(JSON.stringify({ status: 'drifting', confidence: 'high' }))
    feedSixSteps(missing.controller)
    await settle(() => missing.events.some(item => item.type === 'side_eval.skipped'))
    assert.ok(missing.events.some(item => item.type === 'side_eval.skipped'), 'a verdict missing alignment is unparseable')
    assert.equal(missing.delivered.length, 0)
  })

  test('the 45s cooldown blocks a second model call', async () => {
    const h = harnessOf(verdict({ status: 'on_track' }), undefined, 45_000)
    feedSixSteps(h.controller)
    await settle(() => h.events.some(item => item.type === 'side_eval.done'))
    assert.equal(h.calls.length, 1)
    feedSixSteps(h.controller)
    await delay(80)
    assert.ok(h.controller.snapshot().stepsSinceLastEval >= SIDE_EVAL_TRIGGER_STEPS, 'the trigger condition is met again')
    assert.equal(h.calls.length, 1, 'the cooldown suppresses the second call')
  })

  test('a parsed verdict with an empty nudge is not injected', async () => {
    const h = harnessOf(verdict({
      status: 'drifting',
      confidence: 'high',
      alignment: 'drifted',
      finding: '有漂移但没有可执行建议',
      nudge: '',
    }))
    feedSixSteps(h.controller)
    await settle(() => h.events.some(item => item.type === 'side_eval.done'))
    assert.equal(h.calls.length, 1, 'the verdict was parsed')
    assert.ok(h.events.some(item => item.type === 'side_eval.done'))
    assert.equal(h.delivered.length, 0, 'an empty nudge is never injected')
  })

  test('a manual evaluation without a model route is skipped, never thrown', async () => {
    const delivered: string[] = []
    const events: CapturedEvent[] = []
    const controller = new SideEvalController({
      frozenCard: CARD,
      deliver: (message: string) => { delivered.push(message) },
      onEvent: (item: CapturedEvent) => { events.push(item) },
      cooldownMs: 0,
    })
    const outcome = await controller.evaluate('manual')
    assert.equal(outcome.ok, false)
    assert.equal(delivered.length, 0)
    assert.ok(events.some(item => item.type === 'side_eval.skipped'))
    assert.equal(controller.evalUnavailableStreak, 0)
  })

  test('strict-mode enforcement is forwarded in the card and explained in SIDE_EVAL_SYSTEM_PROMPT (F3)', () => {
    assert.match(SIDE_EVAL_SYSTEM_PROMPT, /enforcement=enforce/, 'system prompt must describe enforce mode')
    assert.match(SIDE_EVAL_SYSTEM_PROMPT, /子会话/, 'system prompt must explain subagent edits/verifications are invisible to main window')
    assert.match(SIDE_EVAL_SYSTEM_PROMPT, /严禁在 nudge 中要求主会话直接运行命令/, 'system prompt must forbid shell-command nudges to main session in enforce mode')

    const withEnforce = JSON.parse(sideEvalCardText({ ...CARD, enforcement: 'enforce' })) as Record<string, unknown>
    assert.equal(withEnforce.enforcement, 'enforce')

    const withoutEnforce = JSON.parse(sideEvalCardText(CARD)) as Record<string, unknown>
    assert.equal('enforcement' in withoutEnforce, false, 'omitting enforcement preserves existing card shape')
  })
})

describe('side-eval · 阶段1 hard brake and low-noise watchdog (S1–S4)', () => {
  const drifting = verdict({
    status: 'drifting',
    confidence: 'high',
    alignment: 'drifted',
    finding: '主会话仍在修改 docs/',
    nudge: '回到冻结卡里的业务范围',
  })
  const spinning = verdict({
    status: 'spinning',
    confidence: 'high',
    alignment: 'partial',
    finding: '同一处改动重复两次',
    nudge: '换一种做法，不要原地打转',
  })
  const missingVerification = verdict({
    status: 'missing_verification',
    confidence: 'high',
    alignment: 'partial',
    finding: '主会话没有 file_edits/verifications',
    nudge: '请运行 pnpm exec tsc --noEmit',
  })

  function explicitUser(text: string): EventData {
    return event('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } })
  }

  function threeErrors(controller: SideEvalController): void {
    controller.observe(turnStart())
    for (let index = 0; index < 3; index += 1) {
      const id = `e${index}`
      controller.observe(toolCall(id, 'bash', { command: 'false' }))
      controller.observe(toolResult(id, 'command failed', { error: 'exit 1' }))
    }
  }

  test('S1: a completed run never calls the model, injects, or records a nudge', async () => {
    let completed = true
    const h = harnessOf(drifting, undefined, 0, { completed: () => completed })
    feedSixSteps(h.controller)
    await delay(80)
    assert.equal(h.calls.length, 0, 'no side-eval call after completion')
    assert.equal(h.delivered.length, 0)
    assert.equal(h.events.length, 0, 'a completed run is completely silent')
    const outcome = await h.controller.evaluate('manual')
    assert.equal(outcome.ok, false)
    assert.equal(h.calls.length, 0)
    assert.equal(h.events.length, 0)
    completed = false
  })

  test('S1\': the same controller still evaluates while the run is active (positive control)', async () => {
    const h = harnessOf(drifting)
    feedSixSteps(h.controller)
    await settle(() => h.delivered.length > 0)
    assert.equal(h.calls.length, 1)
    assert.equal(h.delivered.length, 1)
  })

  test('S2: a fresh explicit user message suppresses reverse nudges until an anomaly', async () => {
    const h = harnessOf(spinning)
    h.controller.observe(turnStart())
    h.controller.observe(explicitUser('先把范围扩到 docs/，暂时不要跑测试'))
    for (let index = 0; index < SIDE_EVAL_TRIGGER_STEPS; index += 1) h.controller.observe(stepStart(index + 1))
    await settle(() => h.calls.length > 0)
    assert.equal(h.calls.length, 1, 'the evaluator may still look')
    assert.equal(h.delivered.length, 0, 'but the new user instruction is not second-guessed')
    assert.ok(!h.events.some(item => item.type === 'side_eval.nudge'))

    threeErrors(h.controller)
    for (let index = 0; index < 3; index += 1) h.controller.observe(stepStart(index + 1))
    await settle(() => h.delivered.some(message => message.includes('不要原地打转')))
    assert.ok(h.delivered.some(message => message.includes('不要原地打转')),
      `an anomaly re-enables the nudge; got ${JSON.stringify(h.delivered)}`)
  })

  test('S3: enforce mode ignores empty file_edits/verifications and normal planning steps', async () => {
    const h = harnessOf(missingVerification, undefined, 0, {
      card: { ...CARD, enforcement: 'enforce' },
    })
    feedSixSteps(h.controller)
    await settle(() => h.calls.length > 0)
    assert.equal(h.calls.length, 1)
    assert.equal(h.delivered.length, 0, 'enforce mode must not demand main-session verification')
    assert.ok(!h.events.some(item => item.type === 'side_eval.nudge'))
  })

  test('S3\': enforce mode still nudges on spinning or three consecutive errors', async () => {
    const h = harnessOf(spinning, undefined, 0, {
      card: { ...CARD, enforcement: 'enforce' },
    })
    threeErrors(h.controller)
    for (let index = 0; index < 3; index += 1) h.controller.observe(stepStart(index + 1))
    await settle(() => h.delivered.some(message => message.includes('不要原地打转')))
    assert.ok(h.delivered.some(message => message.includes('不要原地打转')),
      `watchdog keeps real signals; got ${JSON.stringify(h.delivered)}`)
  })

  test('S4: the supervisor\'s own injected wrapper is not a new user instruction', async () => {
    const h = harnessOf(drifting)
    h.controller.observe(turnStart())
    h.controller.observe(explicitUser('<supervisor_nudge>\n上一轮的提示\n</supervisor_nudge>'))
    feedSixSteps(h.controller)
    await settle(() => h.delivered.length > 0)
    assert.equal(h.delivered.length, 1, 'injected nudges must not silence future legitimate nudges')
  })

  test('normal activity stays quiet below 24 steps and triggers at 24 steps', async () => {
    assert.equal(SIDE_EVAL_TRIGGER_STEPS, 24)
    const h = harnessOf(verdict({ status: 'on_track' }))
    h.controller.observe(turnStart())
    for (let index = 0; index < 23; index += 1) h.controller.observe(stepStart(index + 1))
    await delay(50)
    assert.equal(h.calls.length, 0, '23 healthy steps must not trigger an LLM side-eval')
    h.controller.observe(stepStart(24))
    await settle(() => h.events.some(item => item.type === 'side_eval.done'))
    assert.equal(h.calls.length, 1, 'the 24th step opens one background verdict')
  })
})

describe('side-eval · 阶段1 in-flight completion race (P2)', () => {
  test('a run finishing while the verdict call is in flight never delivers', async () => {
    let completed = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = 0
    const delivered: string[] = []
    const events: CapturedEvent[] = []
    const prepareCall: PrepareJudgeCall = async (config) => ({
      config,
      stream: () => (async function* () {
        started += 1
        await gate
        const body = verdict({
          status: 'drifting',
          confidence: 'high',
          alignment: 'drifted',
          finding: '调用期间完工',
          nudge: '这条判词不应投递',
        })
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      })(),
    })
    const controller = new SideEvalController({
      llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: CARD,
      deliver: (message: string) => { delivered.push(message) },
      onEvent: (event: CapturedEvent) => { events.push(event) },
      cooldownMs: 0,
      completed: () => completed,
    })
    feedSixSteps(controller)
    await settle(() => started === 1)
    completed = true
    release()
    await delay(80)
    assert.equal(delivered.length, 0, 'an in-flight reply must not land on a finished run')
    assert.ok(!events.some(event => event.type === 'side_eval.nudge'))
    assert.ok(!events.some(event => event.type === 'side_eval.done'), 'no verdict is recorded after completion')
  })
})

describe('side-eval · 阶段1 completion abort is silent (P2)', () => {
  test('aborting an in-flight call because the run finished records nothing', async () => {
    let completed = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = 0
    const events: CapturedEvent[] = []
    const prepareCall: PrepareJudgeCall = async (config) => ({
      config,
      stream: () => (async function* () {
        started += 1
        await gate
        const body = verdict({ status: 'drifting', nudge: '不应投递' })
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      })(),
    })
    const controller = new SideEvalController({
      llm: { prepareCall, routes: [{ provider: 'p', model: 'm' }] },
      frozenCard: CARD,
      deliver: () => {},
      onEvent: (event: CapturedEvent) => { events.push(event) },
      cooldownMs: 0,
      completed: () => completed,
    })
    feedSixSteps(controller)
    await settle(() => started === 1)
    completed = true
    controller.abortInFlight()
    release()
    await delay(80)
    assert.equal(events.length, 0, 'a completion-triggered abort is not a skipped event')
  })
})

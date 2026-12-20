/**
 * 台账记录一切：子代理、销毁溯源、判定者（X1–X7）。
 *
 * 这些用例只读真实落盘的 `tasks.json` / `state.jsonl` / 状态摘要：台账是唯一真相源，
 * 所以每一格断言都必须能在磁盘上指认，不能只看内存里的事件处理结果。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { attachSupervisor, forgetSessionAttachments } from '../../src/host/goal-supervisor/attach'
import { disposeFramesOf, disposeTraceOf } from '../../src/host/goal-supervisor/disposal'
import { reviewMilestone } from '../../src/host/goal-supervisor/milestone'
import { judgeRecordLabel, type GuardState } from '../../src/host/goal-supervisor/schema'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GuardStore, renderTasksMarkdown } from '../../src/host/goal-supervisor/store'
import { subagentsOf } from '../../src/host/goal-supervisor/subagent-ledger'

const roots: string[] = []
const SESSIONS = ['s-ledger', 's-ledger-done', 's-ledger-old', 's-ledger-x5', 's-ledger-x6']

afterEach(async () => {
  for (const sessionId of SESSIONS) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-ledger-'))
  roots.push(root)
  return root
}

async function prepared(cwd: string): Promise<string> {
  const run = await prepareGuardRun(cwd, {
    goal: '把台账补全',
    acceptance: '子代理、销毁溯源与判定者都记在台账上',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 状态落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
  })
  return run.runId
}

interface AttachedRig {
  readonly cwd: string
  readonly runId: string
  readonly store: GuardStore
  readonly fire: (name: string, ...args: unknown[]) => Promise<void>
  readonly dispose: (agentId: string, parentSession?: string) => Promise<void>
}

/** Mount a real supervisor on a real prepared run, with the host event hooks captured. */
async function attachRig(agentId: string): Promise<AttachedRig> {
  const cwd = await workspace()
  const runId = await prepared(cwd)
  const agentHandlers: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const ctxHandlers: Record<string, ((payload: unknown) => unknown)[]> = {}
  const agentCtx = {
    get() { return undefined },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      (agentHandlers[name] ??= []).push(handler)
      return () => undefined
    },
  }
  const ctx = {
    get() { return undefined },
    on(name: string, handler: (payload: unknown) => unknown) {
      (ctxHandlers[name] ??= []).push(handler)
      return () => undefined
    },
  }
  await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: { id: agentId } as never,
    runId,
    cwd,
  })
  return {
    cwd,
    runId,
    store: new GuardStore(join(cwd, 'docs', 'guard', runId)),
    fire: async (name, ...args) => {
      for (const handler of agentHandlers[name] ?? []) await handler(...args)
    },
    dispose: async (id, parentSession?: string) => {
      const agent = {
        id,
        ...(parentSession === undefined ? {} : { session: { header: { parentSession } } }),
      }
      for (const handler of ctxHandlers['agent/disposed'] ?? []) await handler({ agent })
    },
  }
}

async function eventsOf(store: GuardStore): Promise<Record<string, unknown>[]> {
  const text = await readFile(store.eventsPath, 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function settledNotice(childId: string, childName: string, closing: string): Record<string, unknown> {
  return {
    type: 'user/message',
    data: {
      source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: childId },
      content: [
        { type: 'text', text: `Background subagent ${childName} finished and will do no further work unless you send it more.` },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: closing },
      ],
    },
  }
}

describe('goal-supervisor · 台账记录一切（子代理）', () => {
  test('X1 派发 → 台账出现 running 条目（名字/用途/状态）', async () => {
    const rig = await attachRig('s-ledger')
    await rig.fire('session/event', { sessionId: 's-ledger' }, {
      type: 'tool/call',
      data: {
        callId: 'call-1',
        name: 'subagent',
        arguments: JSON.stringify({ description: '核对台账', name: 'w1', prompt: '只读核对' }),
      },
    })
    const state = await rig.store.readState()
    assert.ok(state !== null)
    const entries = state.subagents ?? []
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.ok(entry !== undefined)
    assert.equal(entry.name, 'w1')
    assert.equal(entry.purpose, '核对台账')
    assert.equal(entry.status, 'running')
    assert.ok(entry.startedAt > 0)
    // catalog 是宿主对名字与会话 id 的权威确认：条目被补上 id，用途不变。
    await rig.fire('session/event', { sessionId: 's-ledger' }, {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'c1', name: 'w1', mode: 'continuable', label: '核对台账' },
    })
    const after = await rig.store.readState()
    assert.ok(after !== null)
    assert.equal(after.subagents?.[0]?.sessionId, 'c1')
    assert.equal(after.subagents?.[0]?.status, 'running')
    const summary = await findSupervisorRun(rig.cwd, 's-ledger')
    assert.equal(summary?.subagentCount, 1, '摘要必须说出有几个子代理')
  })

  test('X2 收口 → settled，结论与证据原样保留', async () => {
    const rig = await attachRig('s-ledger')
    await rig.fire('session/event', { sessionId: 's-ledger' }, {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'c1', name: 'w1', mode: 'continuable', label: '核对台账' },
    })
    await rig.fire('session/event', { sessionId: 's-ledger' }, settledNotice(
      'c1', 'w1', 'X1–X7 全绿；证据：/tmp/ev/report.json 与 evidence/ledger.md',
    ))
    const state = await rig.store.readState()
    assert.ok(state !== null)
    const entry = state.subagents?.[0]
    assert.ok(entry !== undefined)
    assert.equal(entry.status, 'settled')
    assert.equal(entry.sessionId, 'c1')
    assert.equal(entry.stopReason, 'completed')
    assert.ok(entry.conclusion?.includes('X1–X7 全绿'), '结论必须来自子会话回传的正文')
    assert.deepEqual(entry.evidencePaths, ['/tmp/ev/report.json', 'evidence/ledger.md'])
    assert.ok((entry.endedAt ?? 0) > 0)
  })
})

describe('goal-supervisor · 销毁溯源', () => {
  test('X3 活跃 run 的主会话 disposed → state.jsonl 出现带栈帧的 agent.disposed', async () => {
    const rig = await attachRig('s-ledger')
    await rig.dispose('s-ledger')
    const events = await eventsOf(rig.store)
    const disposed = events.find(event => event.type === 'agent.disposed')
    assert.ok(disposed !== undefined, '活跃 run 的 disposed 必须留下溯源事件')
    assert.equal(disposed.runId, rig.runId)
    assert.equal(disposed.agentId, 's-ledger')
    const frames = disposed.frames
    assert.ok(Array.isArray(frames) && frames.length > 0, '事件里必须带调用栈')
    assert.ok(frames.length <= 20, '栈必须截断到 20 帧')
    assert.ok(frames.every(frame => typeof frame === 'string' && frame.length <= 200), '每帧必须截断到 200 字符')
    assert.equal(typeof disposed.trigger, 'string')
    assert.ok(disposed.trigger !== '' && disposed.trigger !== 'unknown', '测试栈里能指认触发者')
  })

  test('X3b 栈截断：30 帧 → 20 帧，每帧 ≤200 字符', () => {
    const frames = Array.from({ length: 30 }, (_unused, index) => `    at frame${index} (${'/x'.repeat(300)}/f.ts:1:1)`)
    const kept = disposeFramesOf(`Error\n${frames.join('\n')}`)
    assert.equal(kept.length, 20)
    assert.ok(kept.every(frame => frame.length <= 200))
    const trace = disposeTraceOf(['Error', '    at Context.emit (/app/node_modules/@deepseek-ai/cordis/index.js:1:1)', '    at watchDog (/app/watchdog.js:9:9)'].join('\n'))
    assert.equal(trace.trigger, 'at watchDog (/app/watchdog.js:9:9)')
    // 开发工作树里的源码帧也在本插件根目录下，不能被当成“谁触发的”。
    const nested = disposeTraceOf([
      'Error',
      '    at listener (file:///r/dsh-context-redline/.agents/worktrees/wt/src/host/goal-supervisor/attach.ts:1:1)',
      '    at watchDog (/app/watchdog.js:9:9)',
    ].join('\n'))
    assert.equal(nested.trigger, 'at watchDog (/app/watchdog.js:9:9)')
    assert.equal(disposeTraceOf(undefined).trigger, 'unknown')
  })

  test('X3c 子代理进程内 disposed → 台账 disposed，摘要标记 subagentDisposed', async () => {
    const rig = await attachRig('s-ledger')
    await rig.fire('session/event', { sessionId: 's-ledger' }, {
      type: 'subagent/catalog',
      data: { version: 3, childId: 'c9', name: 'w9', mode: 'continuable', label: '被回收的子代理' },
    })
    await rig.dispose('c9', 's-ledger')
    const state = await rig.store.readState()
    assert.ok(state !== null)
    const entry = state.subagents?.[0]
    assert.ok(entry !== undefined)
    assert.equal(entry.status, 'disposed')
    assert.ok((entry.endedAt ?? 0) > 0)
    const summary = await findSupervisorRun(rig.cwd, 's-ledger')
    assert.equal(summary?.subagentCount, 1)
    assert.equal(summary?.subagentDisposed, true, '被销毁必须能在摘要上看见')
  })

  test('X4 非活跃 run 的 disposed 不写事件（反例）', async () => {
    const rig = await attachRig('s-ledger-done')
    await rig.store.mutate(state => ({ ...state, status: 'completed' as const, updatedAt: Date.now() }))
    await rig.dispose('s-ledger-done')
    const events = await eventsOf(rig.store)
    assert.equal(events.filter(event => event.type === 'agent.disposed').length, 0, '正常收尾后的 disposed 不是溯源')
  })
})

/** One fake provider route that answers with one JSON text block. */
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

const PASS_BODY = JSON.stringify({ verdict: 'pass', reasons: [], defects: [] })

function answerWith(body: string): AsyncIterable<unknown> {
  return (async function* () {
    yield { type: 'text-delta', index: 0, text: body }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
  })()
}

const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }

async function preparedLedger(): Promise<{ store: GuardStore; state: GuardState }> {
  const cwd = await workspace()
  const runId = await prepared(cwd)
  const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
  const state = await store.readState()
  assert.ok(state !== null)
  return { store, state }
}

describe('goal-supervisor · 判定者记录', () => {
  test('X5 回退判官判定 → judgedBy.path = fallback 且 model 是回退模型', async () => {
    const { store, state } = await preparedLedger()
    const ctx = llmOf((model, signal) => {
      if (model !== 'primary') return answerWith(PASS_BODY)
      // 主判官静默：内核在 idleTimeoutMs 后放弃并切到回退路由。
      return (async function* () {
        yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
        })
      })()
    })
    const review = await reviewMilestone(ctx as never, agent, {
      ...state,
      evaluator: { provider: 'p', model: 'primary' },
      evaluatorFallback: { provider: 'p2', model: 'fallback' },
    }, state.tasks, 1, store, { idleTimeoutMs: 30, totalTimeoutMs: 5_000 })
    assert.ok(review !== null)
    assert.equal(review.verdict, 'pass')
    assert.equal(review.model, 'p2/fallback')
    assert.deepEqual(review.judgedBy, { provider: 'p2', model: 'fallback', path: 'fallback' })
  })

  test('X6 主判官判定 → judgedBy.path = primary', async () => {
    const { store, state } = await preparedLedger()
    const ctx = llmOf(() => answerWith(PASS_BODY))
    const review = await reviewMilestone(ctx as never, agent, {
      ...state,
      evaluator: { provider: 'p', model: 'primary' },
    }, state.tasks, 1, store)
    assert.ok(review !== null)
    assert.equal(review.verdict, 'pass')
    assert.deepEqual(review.judgedBy, { provider: 'p', model: 'primary', path: 'primary' })
  })
})

describe('goal-supervisor · 旧台账兼容', () => {
  test('X7 旧台账（无 subagents / judgedBy）不报错：摘要 0、判定者未记录', async () => {
    const rig = await attachRig('s-ledger-old')
    const state = await rig.store.readState()
    assert.ok(state !== null)
    assert.equal(state.subagents, undefined, '旧台账不会被补写一个空数组')
    assert.deepEqual(subagentsOf(state), [])
    const summary = await findSupervisorRun(rig.cwd, 's-ledger-old')
    assert.ok(summary !== null)
    // 旧台账的摘要键集不得增长（N4 向后兼容门）：缺席读成 0 条 / 未销毁。
    assert.equal('subagentCount' in summary, false)
    assert.equal('subagentDisposed' in summary, false)
    const rendered = renderTasksMarkdown(state)
    assert.ok(!rendered.includes('## 子代理'))
    assert.equal(judgeRecordLabel(state.tasks[0]?.lastAcceptance?.judgedBy), '未记录')
    // 旧 `review.milestone` 事件没有 judgedBy：读出来是 undefined，不是一次判定。
    await rig.store.appendEvents([{ type: 'review.milestone', at: 1, round: 1, verdict: 'pass' }])
    const events = await eventsOf(rig.store)
    const review = events.find(event => event.type === 'review.milestone')
    assert.ok(review !== undefined)
    assert.equal(review.judgedBy, undefined)
  })
})

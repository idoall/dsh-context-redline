// The surviving client transport to our own route (`src/client/redlineChannel.ts`) —
// the CLIENT-LOGIC lane: our client-side logic, runnable without a browser.
//
// Locks the A12 path contract (the URL the browser POSTs is the shared route constant),
// the failure-as-value contract, the node.read row read, the carrier model catalog read,
// and the guard.preflight wire mapping consumed by the handoff Action Card.
// Old panel / L0 / draft-editing client functions and their specs retired in WP3.

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { carrierModelsOf, preflight, readCarrierModels, readRow } from '../../src/client/redlineChannel'
import {
  handoffGuardPreflightFieldsOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
} from '../../src/shared/redline-action-card'

interface Call { url: string, init: RequestInit | undefined }

const calls: Call[] = []

/** Install a fetch stub answering `responder`, and record every call. */
function stubFetch(responder: (call: Call) => Response | Promise<Response> | never): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init }
    calls.push(call)
    return await responder(call)
  }) as typeof fetch
}

const envelope = (value: unknown): Response =>
  Response.json({ ok: true, value }, { headers: { 'cache-control': 'no-store' } })

const failure = (code: string, message: string): Response =>
  Response.json({ ok: false, error: { code, message } })

/** The JSON body a stub call carried. */
function bodyOf(call: Call): Record<string, unknown> {
  assert.equal(typeof call.init?.body, 'string')
  return JSON.parse(call.init!.body as string) as Record<string, unknown>
}

afterEach(() => { calls.length = 0 })

describe('A12 · the client POSTs our one namespaced route', () => {
  test('every surviving op goes to REDLINE_CHANNEL_ROUTE as a POST with a JSON body', async () => {
    stubFetch(() => envelope({}))
    await readRow('s1', 7)
    await readCarrierModels('s1')
    await preflight('s1', { tasks: [], probes: [], acceptance: 'ok' })
    assert.equal(calls.length, 3)
    for (const call of calls) {
      assert.equal(call.url, REDLINE_CHANNEL_ROUTE, 'the path is the shared constant, never a literal')
      assert.equal(call.init?.method, 'POST')
      assert.equal((call.init?.headers as Record<string, string>)['content-type'], 'application/json')
    }
    assert.deepEqual(calls.map(c => bodyOf(c).op), ['node.read', 'carrier.models', 'guard.preflight'])
  })

  test('the route constant is the host-registered one (one source for both halves)', () => {
    assert.equal(REDLINE_CHANNEL_ROUTE, '/api/dsh-context-redline/redline')
  })
})

// 迁移自基线 tests/client-logic/child-rows.spec.ts（WP3 删除旧 spec 时丢失的
// 唯一 carrierModelsOf 畸形目录守卫）：对不可信 RPC 目录只保留可证明的条目。
describe('模型目录的运行时校验（carrierModelsOf）', () => {
  test('只保留可证明的模型与推理档，不让坏 RPC 数据炸掉发起前确认', () => {
    assert.deepEqual(carrierModelsOf([
      { provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: [{ id: 'high', name: 'High' }, { id: 1, name: 'bad' }], defaultEffort: 'high' },
      null,
      { provider: '', providerName: 'bad', model: 'x', modelName: 'X', efforts: [] },
    ]), [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }])
  })

  test('反例：非数组 / null / 缺字段 / 非法 efforts 一律过滤，不猜默认值', () => {
    assert.deepEqual(carrierModelsOf(undefined), [])
    assert.deepEqual(carrierModelsOf(null), [])
    assert.deepEqual(carrierModelsOf({ provider: 'p' }), [])
    assert.deepEqual(carrierModelsOf([
      null, 'nope', [],
      { provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: 'high' },
      { provider: '', providerName: 'P', model: 'm', modelName: 'M', efforts: [] },
      { provider: 'p', providerName: 'P', model: '', modelName: 'M', efforts: [] },
      { provider: 'p', model: 'm', modelName: 'M', efforts: [] },
      { provider: 'p', providerName: 'P', model: 'm', efforts: [] },
    ]), [])
    assert.deepEqual(carrierModelsOf([
      { provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: [null, 'x', { id: '', name: 'Empty' }, { id: 'low', name: 7 }, { id: 'high', name: 'High' }], defaultEffort: 1 },
    ]), [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: [{ id: 'high', name: 'High' }] }])
  })
})

describe('success envelopes come back as values', () => {
  test('node.read yields the row, unchanged (the diagnostics full text reads THIS text)', async () => {
    const row = { seq: 7, type: 'user/message', text: '第一段\n\n第二段', reasoning: '想法', isError: false }
    stubFetch(() => envelope(row))
    const result = await readRow('s1', 7)
    assert.deepEqual(result, { ok: true, value: row })
    assert.deepEqual(bodyOf(calls[0]!), { op: 'node.read', sessionId: 's1', seq: 7 })
  })

  test('carrier.models without a session keeps the historical body; with one it forwards sessionId', async () => {
    stubFetch(() => envelope({ models: [] }))
    assert.equal((await readCarrierModels()).ok, true)
    assert.deepEqual(bodyOf(calls[0]!), { op: 'carrier.models' })
    await readCarrierModels('s1')
    assert.deepEqual(bodyOf(calls[1]!), { op: 'carrier.models', sessionId: 's1' })
  })
})

describe('refusals are values, never exceptions', () => {
  test('a host refusal passes its stable code through', async () => {
    stubFetch(() => failure(REDLINE_ERROR.notLive, 'wire text'))
    const result = await readRow('s1', 7)
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.notLive)
    assert.equal(result.message, 'wire text')
  })

  test('an HTTP error becomes the transport code, not a throw', async () => {
    stubFetch(() => new Response('boom', { status: 500 }))
    const result = await readRow('s1', 7)
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.transport)
    assert.ok(result.message.length > 0)
  })

  test('a non-JSON or non-envelope body becomes the transport code', async () => {
    for (const body of ['not json', '{}', '{"ok":"maybe"}', '[]']) {
      stubFetch(() => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
      const result = await readRow('s1', 7)
      assert.equal(result.ok, false, body)
      if (result.ok) continue
      assert.equal(result.code, REDLINE_ERROR.transport, body)
    }
  })

  test('a network failure (fetch rejects) becomes the transport code', async () => {
    stubFetch(() => { throw new Error('offline') })
    const result = await readRow('s1', 7)
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.transport)
    assert.match(result.message, /offline/)
  })
})
// ── F14（第三轮复审）：预检转发不许静默剥掉字段 ─────────────────────────────
//
// R4/R5：同一条计划在任何入口被判定，结论必须一致；卡片第一次展示给用户时，
// 计划性问题一律不该出现。`handoffActionCard.tsx` 挂载时把
// `handoffPreflightTasksOf(details.tasks)`（含 `carryIn` / `acceptance`）交给
// `preflightGuard`，而通道曾经只保留 id/scope/dependsOn：
//
//   · 少了 `carryIn` → 探针指向「上一轮引入」的脚本被当成不存在，卡片一上来就是红灯；
//     写域提示也会说「由 T1 新建」，而不是「发车后由 T1 引入」（完全不同的运行期事实）；
//   · 少了 `acceptance` → 验收写域一致性（R3）在卡片预检里永远沉默。
//
// 这条测试断言的是**真正发出去的请求体**：有值时透传，无值时键根本不出现
// （老调用方的载荷必须逐字节不变）。
describe('F14 · 卡片预检的请求体透传 carryIn / acceptance', () => {
  const report = { ok: true as const, checks: [], elapsedMs: 1 }

  test('有值时原样透传，且顺序与内容都不变', async () => {
    stubFetch(() => envelope(report))
    const answer = await preflight('s1', {
      tasks: [
        {
          id: 'T1',
          scope: ['apps/web/src'],
          carryIn: [{ from: '/tmp/previous-checkout/verify-home-redesign.mjs', path: 'apps/web/scripts/verify-home-redesign.mjs' }],
          acceptance: 'evidence/T1/done.txt 存在；props 探针退出 0',
        },
      ],
      probes: [],
      acceptance: '全部验收通过',
    })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const body = bodyOf(calls[0]!)
    assert.equal(body.op, 'guard.preflight')
    assert.deepEqual(body.tasks, [{
      id: 'T1',
      scope: ['apps/web/src'],
      carryIn: [{ from: '/tmp/previous-checkout/verify-home-redesign.mjs', path: 'apps/web/scripts/verify-home-redesign.mjs' }],
      acceptance: 'evidence/T1/done.txt 存在；props 探针退出 0',
    }])
  })

  test('反例：没有这两个字段时请求体里不出现这两个键（老载荷逐字节不变）', async () => {
    stubFetch(() => envelope(report))
    await preflight('s1', {
      tasks: [{ id: 'T1', scope: ['apps/web/src'] }],
      probes: [{ id: 'T1', cmd: 'node', args: ['x.mjs'] }],
      acceptance: '全部验收通过',
    })
    const body = bodyOf(calls[0]!)
    const task = (body.tasks as Record<string, unknown>[])[0]!
    assert.deepEqual(task, { id: 'T1', scope: ['apps/web/src'] })
    assert.equal('carryIn' in task, false, 'carryIn 无值时不出现')
    assert.equal('acceptance' in task, false, 'acceptance 无值时不出现')
  })

  test('F14 kind 有值时原样透传，无值时键不出现（refactor/experiment 缺探针的规则不能沉默）', async () => {
    stubFetch(() => envelope(report))
    await preflight('s1', {
      tasks: [{ id: 'T1', scope: ['src'], kind: 'refactor' }],
      probes: [],
      acceptance: '全部验收通过',
    })
    const body = bodyOf(calls[0]!)
    const task = (body.tasks as Record<string, unknown>[])[0]!
    assert.equal(task.kind, 'refactor', 'kind 必须随任务行发给宿主')

    calls.length = 0
    stubFetch(() => envelope(report))
    await preflight('s1', {
      tasks: [{ id: 'T1', scope: ['src'] }],
      probes: [],
      acceptance: '全部验收通过',
    })
    const plainTask = (bodyOf(calls[0]!).tasks as Record<string, unknown>[])[0]!
    assert.equal('kind' in plainTask, false, '没声明 kind 时请求体里不出现这个键')
  })
})

describe('guard.preflight 报告不可读不得静默', () => {
  test('畸形 exam（存在但读不懂）让 preflight 返回可观察的 internal 失败，而不是当作通过', async () => {
    stubFetch(() => envelope({ ok: true, checks: [], elapsedMs: 1, exam: { broken: true } }))
    const answer = await preflight('s1', {
      tasks: [{ id: 'T1', scope: ['src'] }],
      probes: [],
      acceptance: '全部验收通过',
      goal: '把导出功能做成可验证的端到端切片',
    })
    assert.equal(answer.ok, false)
    if (answer.ok) return
    assert.equal(answer.code, REDLINE_ERROR.internal)
    assert.match(answer.message, /unreadable report/)
  })

  test('畸形 checks 同样返回可观察失败，保留 code/message', async () => {
    stubFetch(() => envelope({ ok: true, checks: [{ id: 'x' }], elapsedMs: 1 }))
    const answer = await preflight('s1', {
      tasks: [{ id: 'T1', scope: ['src'] }],
      probes: [],
      acceptance: '全部验收通过',
    })
    assert.equal(answer.ok, false)
    if (answer.ok) return
    assert.equal(answer.code, REDLINE_ERROR.internal)
    assert.match(answer.message, /unreadable report/)
  })
})

// ---------------------------------------------------------------------------
// P3-2：shared plan→guard.preflight 派生字段必须被 channel 的 wire 映射逐一转发，
// 不许多、不许少（visualEnabled → visual.enabled 的映射保留）。
// ---------------------------------------------------------------------------

describe('P3-2 · guard.preflight wire 字段集合与共享派生对齐', () => {
  test('共享派生出的每个字段都进入请求体，visual 包装与字段集合完全对齐', async () => {
    const details = supervisedHandoffDetailsSchema.safeParse({
      firstTask: '先读计划再开工',
      goal: '把导出功能做成可验证的一条端到端切片',
      acceptance: 'pnpm exec tsc --noEmit 退出码 0',
      discipline: '证据真实',
      costEstimate: '约 5 万 tokens / 半天',
      tasks: [{ id: 'T1', title: '导出切片', acceptance: ['src/export.csv 存在'], scope: ['src'] }],
      probes: [{ taskId: 'T1', command: 'node --version' }],
    })
    assert.equal(details.success, true)
    if (!details.success) return
    const payloadRaw = {
      useWorktree: true,
      visualEnabled: true,
      dangerFullAccess: true,
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      worktreeFrom: 'dev',
      costEstimate: '约 9 万 tokens / 半天',
    }
    const payload = supervisedHandoffPayloadSchema.safeParse(payloadRaw)
    assert.equal(payload.success, true)
    if (!payload.success) return
    const plan = supervisedHandoffPlanOf(details.data, payload.data)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    const fields = handoffGuardPreflightFieldsOf(plan.plan, details.data)
    stubFetch(() => envelope({ ok: true, checks: [], elapsedMs: 1 }))
    const answer = await preflight('s1', { ...fields, cardId: 'card-wire' })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    const body = bodyOf(calls[0]!)
    const expectedKeys = [
      'op', 'sessionId', 'tasks', 'probes', 'evaluator', 'evaluatorFallback', 'visual', 'worktree',
      'worktreeFrom', 'acceptance', 'goal', 'costEstimate', 'guardTier', 'permissionPreset', 'cardId',
    ].sort()
    assert.deepEqual(Object.keys(body).sort(), expectedKeys, '请求体字段集合必须与共享派生映射完全对齐')
    assert.deepEqual(body.tasks, fields.tasks)
    assert.deepEqual(body.probes, fields.probes)
    assert.deepEqual(body.evaluator, fields.evaluator)
    assert.deepEqual(body.evaluatorFallback, fields.evaluatorFallback)
    assert.deepEqual(body.visual, { enabled: fields.visualEnabled })
    assert.equal(body.worktree, fields.worktree)
    assert.equal(body.worktreeFrom, fields.worktreeFrom)
    assert.equal(body.acceptance, fields.acceptance)
    assert.equal(body.goal, fields.goal)
    assert.equal(body.costEstimate, fields.costEstimate)
    assert.equal(body.guardTier, fields.guardTier)
    assert.equal(body.permissionPreset, fields.permissionPreset)
    assert.equal(body.cardId, 'card-wire')
  })
})

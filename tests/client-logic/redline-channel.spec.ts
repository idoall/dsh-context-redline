// The panel's transport to our own route (`src/client/redlineChannel.ts`) — the
// CLIENT-LOGIC lane: our client-side logic, runnable without a browser.
//
// This is `docs/05-test-plan.md` §2.5 **A12** on the client side: the URL the
// browser actually POSTs must be the SAME constant the host registers
// (`REDLINE_CHANNEL_ROUTE`), because a hand-written path on either side is how the
// earlier attempt produced a silent 404. The `channel` lane asserts the host's
// registered path is exactly that constant; this file asserts the client uses it.
//
// It also locks the failure contract the editor depends on: the transport NEVER
// throws — every failure comes back as a stable code the UI maps to a sentence
// (`docs/03` R3.5 "保存失败时保留输入，并在编辑器内显示原因").

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { dropDraft, listDrafts, planAnchor, planChild, preflight, readCarrierModels, readRow, saveDraft, startAnchor, startChild } from '../../src/client/redlineChannel'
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
  test('every op goes to REDLINE_CHANNEL_ROUTE as a POST with a JSON body', async () => {
    stubFetch(() => envelope({}))
    await readRow('s1', 7)
    await listDrafts('s1')
    await saveDraft('s1', 7, { text: 'x', reasoning: '', isError: false })
    await dropDraft('s1', 7)
    assert.equal(calls.length, 4)
    for (const call of calls) {
      assert.equal(call.url, REDLINE_CHANNEL_ROUTE, 'the path is the shared constant, never a literal')
      assert.equal(call.init?.method, 'POST')
      assert.equal((call.init?.headers as Record<string, string>)['content-type'], 'application/json')
    }
    assert.deepEqual(calls.map(c => bodyOf(c).op), ['node.read', 'draft.list', 'draft.update', 'draft.drop'])
  })

  test('the route constant is the host-registered one (one source for both halves)', () => {
    assert.equal(REDLINE_CHANNEL_ROUTE, '/api/dsh-context-redline/redline')
  })
})

describe('success envelopes come back as values', () => {
  test('node.read yields the row, unchanged (the editor prefills THIS text)', async () => {
    const row = { seq: 7, type: 'user/message', text: '第一段\n\n第二段', reasoning: '想法', isError: false }
    stubFetch(() => envelope(row))
    const result = await readRow('s1', 7)
    assert.deepEqual(result, { ok: true, value: row })
    assert.deepEqual(bodyOf(calls[0]!), { op: 'node.read', sessionId: 's1', seq: 7 })
  })

  test('draft.list / update / drop yield the table', async () => {
    const table = { '7': { seq: 7, text: 'a', reasoning: '', isError: false, updatedAt: '2026-10-04T00:00:00.000Z' } }
    stubFetch(() => envelope(table))
    assert.deepEqual(await listDrafts('s1'), { ok: true, value: table })
    assert.deepEqual(await saveDraft('s1', 7, { text: 'a', reasoning: '', isError: false }), { ok: true, value: table })
    assert.deepEqual(await dropDraft('s1', 7), { ok: true, value: table })
    assert.deepEqual(bodyOf(calls[1]!), { op: 'draft.update', sessionId: 's1', seq: 7, edit: { text: 'a', reasoning: '', isError: false } })
    assert.deepEqual(bodyOf(calls[2]!), { op: 'draft.drop', sessionId: 's1', seq: 7 })
  })
})

describe('refusals are values, never exceptions (the editor shows the reason)', () => {
  test('a host refusal passes its stable code through', async () => {
    for (const code of [REDLINE_ERROR.noChange, REDLINE_ERROR.emptyContent, REDLINE_ERROR.notLive]) {
      stubFetch(() => failure(code, 'wire text'))
      const result = await saveDraft('s1', 7, { text: '', reasoning: '', isError: false })
      assert.equal(result.ok, false)
      if (result.ok) continue
      assert.equal(result.code, code)
      assert.equal(result.message, 'wire text')
    }
  })

  test('an HTTP error becomes the transport code, not a throw', async () => {
    stubFetch(() => new Response('boom', { status: 500 }))
    const result = await listDrafts('s1')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.transport)
    assert.ok(result.message.length > 0)
  })

  test('a non-JSON or non-envelope body becomes the transport code', async () => {
    for (const body of ['not json', '{}', '{"ok":"maybe"}', '[]']) {
      stubFetch(() => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
      const result = await listDrafts('s1')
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

describe('open an ordinary carrier session (the ONLY migration write point)', () => {
  test('planChild posts carrier.plan to OUR route and returns the five items verbatim', async () => {
    calls.length = 0
    stubFetch(() => envelope({
      items: [{ label: '从哪儿开始', text: '…' }, { label: '取消', text: '什么都不发生' }],
      carriedSeqs: [3358],
      excludedSeqs: [],
      draftRevision: 'd1-plan',
      prompt: '继续\n\n改好的正文',
      refusal: null,
    }))
    const result = await planChild('sv-1', '继续')
    assert.equal(result.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, REDLINE_CHANNEL_ROUTE)
    assert.equal(bodyOf(calls[0]).op, 'carrier.plan')
    assert.equal(bodyOf(calls[0]).sessionId, 'sv-1')
    assert.equal(bodyOf(calls[0]).humanTask, '继续')
    if (result.ok) {
      assert.equal(result.value.items.length, 2)
      assert.deepEqual(result.value.carriedSeqs, [3358])
      assert.equal(result.value.refusal, null)
    }
  })

  test('startChild posts carrier.start with the opaque confirmation token; refusal is a stable value', async () => {
    calls.length = 0
    stubFetch(() => failure(REDLINE_ERROR.emptyTask, '子会话的第一句话必须由你自己写'))
    const refused = await startChild('sv-1', '   ', 'd1-plan')
    assert.equal(refused.ok, false)
    if (!refused.ok) {
      assert.equal(refused.code, REDLINE_ERROR.emptyTask)
      assert.ok(refused.message.includes('自己写'), refused.message)
    }
    assert.equal(bodyOf(calls[0]).op, 'carrier.start')
    assert.equal(bodyOf(calls[0]).confirmationToken, 'd1-plan')
  })

  test('model catalog and exact final bytes/config use carrier ops without touching source selection', async () => {
    calls.length = 0
    stubFetch(() => envelope({ models: [] }))
    assert.equal((await readCarrierModels()).ok, true)
    assert.equal(bodyOf(calls[0]).op, 'carrier.models')

    calls.length = 0
    const receipt = { childId: '66da37b9', messageId: 'aeb5e73b' }
    stubFetch(() => envelope({ label: '上下文批改 · x', prompt: '最终全文', carriedSeqs: [], started: receipt }))
    const started = await startChild('sv-1', '继续', 'd1-plan', '最终全文', {
      provider: 'provider-b', model: 'model-b', reasoningEffort: 'high',
    })
    assert.equal(started.ok, true)
    if (started.ok) assert.deepEqual(started.value.started, receipt)
    assert.deepEqual(bodyOf(calls[0]), {
      op: 'carrier.start', sessionId: 'sv-1', humanTask: '继续', confirmationToken: 'd1-plan',
      finalText: '最终全文', config: { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' },
    })
  })
})

describe('首尾锚点（0.2.0）的线路层', () => {
  test('提供锚点时随 carrier.plan / carrier.start 一起发送；不提供时旧请求体不变', async () => {
    calls.length = 0
    stubFetch(() => envelope({ items: [], carriedSeqs: [], excludedSeqs: [], draftRevision: 'd1', prompt: 'p', metrics: null, refusal: null }))
    await planChild('sv-1', '继续')
    assert.equal(Object.hasOwn(bodyOf(calls[0]), 'anchor'), false, '空锚点不改变旧请求体')
    await planChild('sv-1', '继续', '必须用 TypeScript')
    assert.equal(bodyOf(calls[1]).anchor, '必须用 TypeScript')

    calls.length = 0
    stubFetch(() => envelope({ label: 'x', prompt: 'p', carriedSeqs: [], started: null }))
    await startChild('sv-1', '继续', 'd1', 'p', undefined, '必须用 TypeScript')
    assert.equal(bodyOf(calls[0]).anchor, '必须用 TypeScript')
  })
})

describe('运行时规则模式（0.3.0）的线路层', () => {
  test('只在运行时模式下发送 anchorMode；消息模式保持旧请求体', async () => {
    calls.length = 0
    stubFetch(() => envelope({ items: [], carriedSeqs: [], excludedSeqs: [], draftRevision: 'd1', prompt: 'p', metrics: null, refusal: null }))
    await planChild('sv-1', '继续', '锚点 A')
    assert.equal(Object.hasOwn(bodyOf(calls[0]), 'anchorMode'), false, 'message mode omits anchorMode')
    await planChild('sv-1', '继续', '锚点 A', 'runtime')
    assert.equal(bodyOf(calls[1]).anchorMode, 'runtime')

    calls.length = 0
    stubFetch(() => envelope({ label: 'x', prompt: 'p', carriedSeqs: [], started: null }))
    await startChild('sv-1', '继续', 'd1', 'p', undefined, '锚点 A', 'runtime')
    assert.equal(bodyOf(calls[0]).anchorMode, 'runtime')
    assert.equal(bodyOf(calls[0]).anchor, '锚点 A')
  })
})

describe('锚定会话（0.4.0）的线路层', () => {
  const input = { task: '任务', goal: '目标', acceptance: '验收', discipline: '纪律' }
  test('planAnchor / startAnchor 走 anchor.*，原样带四段与两个指纹', async () => {
    calls.length = 0
    stubFetch(() => envelope({
      snapshot: '目标：目标\n\n验收：验收\n\n纪律：纪律', snapshotFingerprint: 'sf', requestFingerprint: 'rf',
      title: '目标', workspaceId: 'w', config: { provider: 'p', model: 'm' },
    }))
    const planned = await planAnchor('sv-1', input)
    assert.equal(planned.ok, true)
    assert.equal(bodyOf(calls[0]).op, 'anchor.plan')
    assert.deepEqual(bodyOf(calls[0]), { op: 'anchor.plan', sessionId: 'sv-1', ...input })

    calls.length = 0
    stubFetch(() => envelope({ sessionId: 'session-anchor-1', title: '目标', mode: 'created', delivery: 'sent', messageId: 'm1' }))
    const started = await startAnchor('sv-1', 'op-1', input, 'sf', 'rf')
    assert.equal(started.ok, true)
    assert.deepEqual(bodyOf(calls[0]), {
      op: 'anchor.start', sessionId: 'sv-1', operationId: 'op-1', ...input,
      snapshotFingerprint: 'sf', requestFingerprint: 'rf',
    })
  })
})

// ── T4 · L0（纯净迁移）可选 DSH 工作树：同一条 carrier 通道 ──────────────────
//
// 需求（T4-A1/A3）要求 L0 也能把工作树意图发给宿主，而 L0 的特征是**没有**
// guardTier / guardRunId。这条断言锁住"意图能过去、档位不会凭空长出来"，
// 否则界面勾了工作树、宿主收到的却是一份老形状请求。
describe('T4 · L0 工作树意图的线路层', () => {
  test('L0 的 plan/start 带 worktree(+worktreeFrom)，且绝不凭空发 guardTier/guardRunId', async () => {
    calls.length = 0
    stubFetch(() => envelope({
      items: [], carriedSeqs: [], excludedSeqs: [], draftRevision: 'd1', prompt: 'p', metrics: null, refusal: null,
    }))
    await planChild('sv-1', '继续', '', 'message', undefined, undefined, { worktree: true, worktreeFrom: 'dev' })
    const plan = bodyOf(calls[0]!)
    assert.equal(plan.op, 'carrier.plan')
    assert.equal(plan.worktree, true)
    assert.equal(plan.worktreeFrom, 'dev')
    assert.equal('guardTier' in plan, false, 'L0 不许被线路层升成 L1/L2')
    assert.equal('guardRunId' in plan, false, 'L0 没有台账')

    calls.length = 0
    stubFetch(() => envelope({ label: 'x', prompt: 'p', carriedSeqs: [], started: null }))
    await startChild('sv-1', '继续', 'd1', 'p', undefined, '', 'message', undefined, undefined, { worktree: true })
    const start = bodyOf(calls[0]!)
    assert.equal(start.op, 'carrier.start')
    assert.equal(start.worktree, true)
    assert.equal('worktreeFrom' in start, false, '空白基础分支被丢掉，绝不作为空 ref 发出去')
    assert.equal('guardTier' in start, false)
    assert.equal('guardRunId' in start, false)
  })

  test('不传意图时请求体逐字节保持老形状（一个 worktree 键都不出现）', async () => {
    calls.length = 0
    stubFetch(() => envelope({
      items: [], carriedSeqs: [], excludedSeqs: [], draftRevision: 'd1', prompt: 'p', metrics: null, refusal: null,
    }))
    await planChild('sv-1', '继续')
    assert.deepEqual(Object.keys(bodyOf(calls[0]!)).sort(), ['humanTask', 'op', 'sessionId'])

    calls.length = 0
    stubFetch(() => envelope({ label: 'x', prompt: 'p', carriedSeqs: [], started: null }))
    await startChild('sv-1', '继续', 'd1')
    const start = bodyOf(calls[0]!)
    for (const key of ['worktree', 'worktreeFrom', 'guardTier', 'guardRunId']) {
      assert.equal(key in start, false, `${key} must stay absent on the legacy shape`)
    }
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

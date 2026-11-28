// C15 + C16（`docs/20`）—— 「上下文体检」卡的**真 React + jsdom** 自有门禁 lane。
//
// 这份 spec 钉住合同里最容易漂移的几件事：
//   ① 六态 + 未跑过的 idle 各自有话说；覆盖率与 unknown 原因**永远**可见；
//   ② 不完整 ⟹ 禁止新的裁剪且给出理由；stale ⟹ 决定不生效、**没有**沿用旧报告的按钮；
//   ③ 首屏最多 20 组，「显示更多」一个 finding 都不丢；
//   ④ 定位失败（retention/被移除）明确解释 + 按身份读全文，**不伪造定位成功**；
//   ⑤ 裁剪要**第二次本地确认**：精确 sourceKey + 可展开全文 + 只影响迁移副本；取消零写入；
//   ⑥ keep/dismiss/撤销/清除 语义分开；冲突**重读**而不是盲目重发；重复点击只发一次；
//   ⑦ 切会话后迟到的回答不污染新会话；
//   ⑧ 没有健康分、没有未经选择的"省了多少 token"；
//   ⑨ 承载会话卡的统计（carried/deleted/有效 trim/明确 keep）与"手改后降级为默认方案参考"。
//
// 一切请求都走**真实传输**（stub 掉 fetch），与 `tests/client-logic/diagnostics.spec.ts` 同一口径。

import { act, createElement as h } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { makeDiagnosticsCard, type DiagnosticsCardProps } from '../../src/client/components/diagnostics'
import { makeChildCard, type ChildCardProps } from '../../src/client/components/childCard'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import { REDLINE_DIAGNOSTIC_RULES_VERSION, REDLINE_DIAGNOSTIC_SCHEMA_VERSION } from '../../src/shared/redline-diagnostics'
import { makeKit, click, flush, mount, query, queryAll, text, until, type Mounted } from '../client/helpers/kit'

const kit = makeKit()
const DiagnosticsCard = makeDiagnosticsCard(kit)
const ChildCard = makeChildCard(kit)

// ── fetch 桩（按 op 分派） ────────────────────────────────────────────────────

interface Recorded { readonly op: string; readonly body: Record<string, unknown> }
const calls: Recorded[] = []
type Responder = (body: Record<string, unknown>) => Response | Promise<Response>

function stubOps(table: Record<string, Responder | undefined>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    calls.push({ op: String(body.op), body })
    const responder = table[String(body.op)]
    if (responder === undefined) throw new Error(`no stub for op ${String(body.op)}`)
    return await responder(body)
  }) as typeof fetch
}

const ok = (value: unknown): Response => Response.json({ ok: true, value })
const err = (code: string, message: string): Response => Response.json({ ok: false, error: { code, message } })
const callsOf = (op: string): Recorded[] => calls.filter(c => c.op === op)

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

afterEach(() => { calls.length = 0 })

// ── 夹具 ─────────────────────────────────────────────────────────────────────

const KEY = 'event:sv-1:7:user/message'

const finding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'F-1',
  ruleId: 'D02',
  severity: 'notice',
  kind: 'large-text',
  sourceKeys: [KEY],
  evidence: [{ code: 'codepoints', value: 9000 }],
  actions: ['trim', 'keep', 'dismiss'],
  i18nKey: 'diag.kind.large-text',
  ...over,
})

function report(over: Record<string, unknown> = {}): Record<string, unknown> {
  const findings = (over.findings as Record<string, unknown>[] | undefined) ?? [finding()]
  return {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    sessionId: 'sv-1',
    capturedThroughSeq: 12,
    surfaceFingerprint: 'fp-1',
    draftRevision: 'dr-1',
    reportRevision: 'dr1-abc',
    coverage: {
      checkedEvents: 3, uncheckedEvents: 0, complete: true, textBytesChecked: 120,
      limits: { maxEvents: 2000, maxTextBytes: 4194304 }, unknownReasons: [],
    },
    measurements: [],
    findings,
    migrationBlockers: [],
    incomplete: false,
    readOnly: false,
    live: true,
    turnOpen: false,
    counts: {
      entries: 3,
      findings: findings.length,
      high: findings.filter(f => f.severity === 'high').length,
      notice: findings.filter(f => f.severity === 'notice').length,
      info: findings.filter(f => f.severity === 'info').length,
      blockers: 0,
    },
    ...over,
  }
}

const decisions = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  revision: 2, stale: false, entries: [], counts: { trim: 0, keep: 0, dismiss: 0 }, ...over,
})

const IDLE_TURN = { known: true, open: false }

/** 默认桩表：合法报告 + live 且轮次已闭合。 */
function stubHappy(readReport: unknown = report(), readDecisions: unknown = decisions()): void {
  stubOps({
    'diagnostic.read': () => ok({ report: readReport, decisions: readDecisions }),
    'turnState': () => ok(IDLE_TURN),
    'diagnostic.decide': (body) => ok({
      changed: true,
      decisions: decisions({
        revision: 3,
        entries: [{
          key: body.sourceKey !== undefined ? `${String((body.sourceKey as Record<string, unknown>).kind)}:sv-1:7:user/message` : String(body.findingId),
          action: body.action, findingId: body.findingId, ruleId: 'D02', reason: 'host reason', decidedAt: '2026-10-17T00:00:00.000Z',
        }],
        counts: { trim: body.action === 'trim' ? 1 : 0, keep: body.action === 'keep' ? 1 : 0, dismiss: body.action === 'dismiss' ? 1 : 0 },
      }),
    }),
    'diagnostic.clear': () => ok({ changed: true, decisions: decisions({ revision: 4 }) }),
    'node.read': () => ok({ seq: 7, type: 'user/message', text: '完整正文\n第二段', reasoning: '', isError: false }),
  })
}

async function openCard(props: Partial<DiagnosticsCardProps> = {}, reportValue: unknown = report(), decisionsValue: unknown = decisions()): Promise<Mounted> {
  stubHappy(reportValue, decisionsValue)
  return await mount(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => true, ...props }))
}

/** 点「运行体检」并等到结果落地。 */
async function run(m: Mounted): Promise<void> {
  await click(query(m.container, '[data-redline-diag-run]'))
  await until(() => queryAll(m.container, '[data-redline-diag-loading]').length === 0
    && queryAll(m.container, '[data-redline-diag-run]').length > 0, '体检没有落地')
}

// ── ① 七态 ──────────────────────────────────────────────────────────────────

describe('C15 · idle：挂载不自动读，只有人点「运行体检」', () => {
  test('首次渲染只有运行按钮，一次 fetch 都不发', async () => {
    const m = await openCard()
    assert.equal(queryAll(m.container, '[data-redline-diag-idle]').length, 1, '初值是"运行体检"')
    assert.equal(queryAll(m.container, '[data-redline-diag-run]').length, 1)
    assert.ok(text(m.container).includes(DICT_EN['diag.idle.hint']))
    assert.equal(calls.length, 0, '挂载不自动体检（没有轮询、没有预热请求）')
    await flush()
    assert.equal(calls.length, 0, 'flush 之后也不多发')
    await m.unmount()
  })
})

describe('C15 · loading / ready / empty / incomplete / error / stale', () => {
  test('loading：读还没回来时显示 loading，回来后才显示结果', async () => {
    const gate = deferred<Response>()
    stubOps({
      'diagnostic.read': () => gate.promise,
      'turnState': () => ok(IDLE_TURN),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await click(query(m.container, '[data-redline-diag-run]'))
    await until(() => queryAll(m.container, '[data-redline-diag-loading]').length === 1, 'loading 未显示')
    assert.ok(text(m.container).includes(DICT_EN['diag.loading']))
    gate.resolve(ok({ report: report(), decisions: decisions() }))
    await until(() => queryAll(m.container, '[data-redline-diag-finding]').length === 1, '结果没落地')
    assert.equal(queryAll(m.container, '[data-redline-diag-loading]').length, 0)
    await m.unmount()
  })

  test('ready：发现按 high→notice→info 排、证据/身份/覆盖都在，清单一组不丢', async () => {
    const m = await openCard({}, report({
      findings: [
        finding({ id: 'i', ruleId: 'D07', severity: 'info', kind: 'unknown' }),
        finding({ id: 'h', ruleId: 'D06', severity: 'high', kind: 'migration-blocker', i18nKey: 'diag.kind.migration-blocker' }),
        finding({ id: 'n', ruleId: 'D02', severity: 'notice' }),
      ],
    }))
    await run(m)
    const order = queryAll(m.container, '[data-redline-diag-finding]').map(e => e.getAttribute('data-redline-diag-finding'))
    assert.deepEqual(order, ['h', 'n', 'i'], 'high → notice → info')
    assert.ok(text(m.container).includes('codepoints'), '证据码要显示，不能只给结论')
    assert.ok(text(m.container).includes(DICT_EN['diag.kind.large-text']), 'finding 用宿主给的 i18nKey')
    const coverage = query(m.container, '[data-redline-diag-coverage]')
    assert.ok(text(coverage).includes('3'), '覆盖率（已检查条目数）必须可见')
    assert.equal(query(m.container, '[data-redline-diag-version]').getAttribute('data-redline-diag-version'), 'd1/1', '顶部要写规则/格式版本（stale 判据之一）')
    await m.unmount()
  })

  test('empty：说"在已检查范围内未发现这些结构性信号"，绝不说健康；覆盖率仍然可见', async () => {
    const m = await openCard({}, report({
      findings: [],
      counts: { entries: 0, findings: 0, high: 0, notice: 0, info: 0, blockers: 0 },
    }))
    await run(m)
    const body = text(m.container)
    assert.ok(body.includes(DICT_EN['diag.empty']), 'empty 有专门的话')
    // 没有分数（"这不是健康评分"这句免责说明本身是允许的，禁的是真给一个分数）。
    assert.equal(queryAll(m.container, '[data-redline-diag-health]').length, 0)
    assert.equal(queryAll(m.container, '[data-redline-diag-score]').length, 0)
    assert.equal(/score\s*[:：]\s*\d|健康分\s*[:：]\s*\d/i.test(body), false, '不许出现健康分数字')
    assert.equal(queryAll(m.container, '[data-redline-diag-coverage]').length, 1, '没发现 ≠ 没检查：覆盖率仍要显示')
    await m.unmount()
  })

  test('incomplete：说明覆盖不完整与原因，禁用新的裁剪并给出理由（keep/dismiss 仍可用）', async () => {
    const incomplete = report({
      incomplete: true,
      // 生产口径：宿主的 readOnly 是"轮次/存活/覆盖"的并集，覆盖不完整时它也是 true。
      readOnly: true,
      coverage: {
        checkedEvents: 2000, uncheckedEvents: 40, complete: false, textBytesChecked: 300,
        limits: { maxEvents: 2000, maxTextBytes: 4194304 },
        unknownReasons: ['event-limit-exceeded', 'identity-unverified'],
      },
    })
    const m = await openCard({}, incomplete)
    await run(m)
    const body = text(m.container)
    assert.ok(body.includes(DICT_EN['diag.incomplete']), 'incomplete 要有一句话')
    assert.ok(body.includes(DICT_EN['diag.unknown.event-limit-exceeded']), 'unknown 原因要翻成人话')
    assert.ok(body.includes(DICT_EN['diag.unknown.identity-unverified']))
    for (const reason of queryAll(m.container, '[data-redline-diag-unknown]')) {
      assert.ok((reason.textContent ?? '').length > 0)
    }
    const trim = query<HTMLButtonElement>(m.container, '[data-redline-diag-trim]')
    assert.equal(trim.disabled, true, '不完整 ⟹ 不能接受新的裁剪')
    assert.ok(body.includes(DICT_EN['diag.gate.incomplete']), '禁用要带理由（而且理由是"覆盖"，不是"只读"）')
    assert.equal(
      query(m.container, '[data-redline-diag-gate]').getAttribute('data-redline-gate-kind'),
      'soft',
      '软分流：只是这次不能裁剪',
    )
    assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-diag-keep]').disabled, false)
    await m.unmount()
  })

  test('轮次未闭合：这是"现在不能提交"（硬门禁），与这一条无关，且不给裁剪按钮', async () => {
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions() }),
      'turnState': () => ok({ known: true, open: true }),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => true }))
    await run(m)
    const gate = query(m.container, '[data-redline-diag-gate]')
    assert.equal(gate.getAttribute('data-redline-gate-kind'), 'hard', '硬门禁：现在什么都不许写')
    assert.ok((gate.textContent ?? '').includes(DICT_EN['diag.gate.turn-open']))
    assert.ok((gate.textContent ?? '').includes('nothing to do with this item'), '要说清"与这一条无关"')
    // 硬门禁下裁剪动作要么被宿主从 actions 里撤掉（真实运行中会话就是如此），要么按钮被禁用；
    // 两种情况都不允许“看起来能点”。
    for (const button of queryAll<HTMLButtonElement>(m.container, '[data-redline-diag-trim]')) {
      assert.equal(button.disabled, true, '硬门禁下裁剪按钮不可点')
    }
    await m.unmount()
  })

  test('error：读出失败时给出可操作的原因（码 + 宿主原文），不是一句泛泛的失败', async () => {
    stubOps({
      'diagnostic.read': () => err('redline/diagnostic-unavailable', 'no sessionQuery service in this runtime'),
      'turnState': () => ok(IDLE_TURN),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    const alert = query(m.container, '[data-redline-diag-error]')
    assert.equal(alert.getAttribute('role'), 'alert')
    const body = text(alert)
    assert.ok(body.includes(DICT_EN['redline.err.diagnostic-unavailable']), '本地化句子')
    assert.ok(body.includes('no sessionQuery service in this runtime'), '宿主原文不能被吃掉')
    await m.unmount()
  })

  test('stale：决定不生效要明说；没有"沿用旧报告"的按钮；trim/keep/dismiss 禁用但可清除', async () => {
    const m = await openCard({}, report(), decisions({
      revision: 7, stale: true,
      entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
      counts: { trim: 1, keep: 0, dismiss: 0 },
    }))
    await run(m)
    const body = text(m.container)
    assert.ok(body.includes(DICT_EN['diag.stale']), 'stale 要说"这些决定不生效"')
    assert.equal(queryAll(m.container, '[data-redline-diag-reuse]').length, 0, '禁止沿用旧报告')
    assert.equal(queryAll(m.container, 'button').some(b => /reuse|old report|沿用/i.test(b.textContent ?? '')), false)
    assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-diag-trim]').disabled, true)
    assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-diag-keep]').disabled, true)
    assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-diag-clear]').disabled, false, '清除是允许的')
    await m.unmount()
  })
})

// ── ② 首屏 20 组 + 无健康分/无虚假节省 ──────────────────────────────────────

describe('C15 · 超过 20 组用「显示更多」展开，一个 finding 都不丢', () => {
  test('25 组先给 20 组 + 剩余数，展开后 25 组全在', async () => {
    const many = Array.from({ length: 25 }, (_, i) => finding({ id: `F-${String(i)}`, ruleId: 'D02' }))
    const m = await openCard({}, report({ findings: many }))
    await run(m)
    assert.equal(queryAll(m.container, '[data-redline-diag-finding]').length, 20)
    const more = query<HTMLButtonElement>(m.container, '[data-redline-diag-more]')
    assert.ok(text(more).includes('5'), '说清还有几组没显示')
    assert.equal(more.getAttribute('aria-expanded'), 'false')
    await click(more)
    assert.equal(queryAll(m.container, '[data-redline-diag-finding]').length, 25, '展开后一个都不丢')
    assert.equal(queryAll(m.container, '[data-redline-diag-more]').length, 0, '没有第二页了')
    await m.unmount()
  })

  test('卡片里没有健康分，也没有未经选择的"省了多少 token"', async () => {
    const m = await openCard()
    await run(m)
    const body = text(m.container)
    // 免责句里可以出现 "not ... savings" 这样的说明；禁的是**给出一个缩减数字**或分数。
    assert.equal(/\b(saved|savings|省)\b[^。.\n]{0,12}\d+\s*(token|tokens)?/i.test(body), false, '不许承诺账单节省')
    assert.equal(/健康分\s*[:：]|\bhealth score\s*[:：]/i.test(body), false)
    assert.equal(queryAll(m.container, '[data-redline-diag-savings]').length, 0)
    await m.unmount()
  })
})

// ── ③ 定位与按身份读全文 ────────────────────────────────────────────────────

describe('C15 · 定位；定位不到就解释并按身份读全文（不伪造成功）', () => {
  test('定位成功：把身份交给浏览器，不显示失败提示', async () => {
    const located: string[] = []
    const m = await openCard({ onLocate: (key) => { located.push(JSON.stringify(key)); return true } })
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    assert.equal(located.length, 1)
    assert.match(located[0]!, /"seq":7/)
    assert.equal(queryAll(m.container, '[data-redline-diag-locate-failed]').length, 0)
    await m.unmount()
  })

  test('定位失败（retention/被移除）：解释清楚 + 提供按身份读全文，绝不写"已定位"', async () => {
    const m = await openCard({ onLocate: () => false })
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    const failed = query(m.container, '[data-redline-diag-locate-failed]')
    assert.ok(text(failed).includes(DICT_EN['diag.locate.failed']), '说明为什么没定位到')
    assert.equal(/已定位|located successfully/i.test(text(m.container)), false, '不许伪造定位成功')
    const full = query<HTMLButtonElement>(failed, '[data-redline-diag-fulltext]')
    await click(full)
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-body]').length === 1, '全文没读回来')
    assert.ok(text(query(m.container, '[data-redline-diag-fulltext-body]')).includes('完整正文'), '按身份读到的是完整正文')
    assert.deepEqual(callsOf('node.read').map(c => c.body), [{ op: 'node.read', sessionId: 'sv-1', seq: 7 }])
    assert.equal(queryAll(m.container, '[data-redline-diag-locate-failed]').length, 1, '定位失败这件事仍然如实留着')
    await m.unmount()
  })

  test('按身份也读不回来时显示宿主的原因（not-found），不显示空正文', async () => {
    stubHappy()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ op: String(body.op), body })
      if (body.op === 'node.read') return err('redline/not-found', 'that seq is not in this session log')
      if (body.op === 'diagnostic.read') return ok({ report: report(), decisions: decisions() })
      return ok(IDLE_TURN)
    }) as typeof fetch
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => false }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await click(query(m.container, '[data-redline-diag-fulltext]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-error]').length === 1, '错误没显示')
    assert.ok(text(query(m.container, '[data-redline-diag-fulltext-error]')).includes(DICT_EN['redline.err.not-found']))
    assert.equal(queryAll(m.container, '[data-redline-diag-fulltext-body]').length, 0, '读不回来就不给正文')
    await m.unmount()
  })
})

// ── ④ 裁剪的第二次本地确认 ──────────────────────────────────────────────────

describe('C16 · 「本次不迁移」要第二次局部确认（精确身份 + 可展开全文 + 只影响迁移副本）', () => {
  test('确认框写明精确 sourceKey 与作用范围；确认才写，且只写一条 trim', async () => {
    const m = await openCard()
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    const confirm = query(m.container, '[data-redline-diag-trim-confirm]')
    assert.equal(query(m.container, '[data-redline-diag-trim-key]').textContent, KEY, '必须是精确的完整身份')
    assert.ok(text(confirm).includes(DICT_EN['diag.trim.scope']), '说明只影响迁移副本')
    assert.ok(text(confirm).includes(DICT_EN['diag.trim.cancel']), '可以取消')
    assert.equal(callsOf('diagnostic.decide').length, 0, '打开确认框不写任何东西')

    await click(query(confirm, '[data-redline-diag-trim-ok]'))
    await until(() => callsOf('diagnostic.decide').length === 1, '确认后没有写')
    assert.deepEqual(callsOf('diagnostic.decide')[0]!.body, {
      op: 'diagnostic.decide',
      sessionId: 'sv-1',
      reportRevision: 'dr1-abc',
      expectedDecisionRevision: 2,
      action: 'trim',
      findingId: 'F-1',
      sourceKey: { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' },
    })
    await m.unmount()
  })

  test('取消零写入：不新增任何请求，也不留下决定', async () => {
    const m = await openCard()
    await run(m)
    const before = calls.length
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-cancel]'))
    assert.equal(calls.length, before, '取消之后没有任何新请求')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 0)
    assert.equal(queryAll(m.container, '[data-redline-diag-undo]').length, 0, '没有留下决定')
    await m.unmount()
  })

  test('确认框里能展开完整正文（按身份读，不是列表预览）', async () => {
    const m = await openCard()
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-body]').length === 1, '全文没展开')
    assert.ok(text(query(m.container, '[data-redline-diag-trim-body]')).includes('完整正文'))
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'true')
    await m.unmount()
  })

  test('重复点击只写一次（飞行中的同一条直接忽略）', async () => {
    const gate = deferred<Response>()
    const m = await openCard()
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ op: String(body.op), body })
      if (body.op === 'diagnostic.decide') return await gate.promise
      return ok({ report: report(), decisions: decisions() })
    }) as typeof fetch
    const okButton = query<HTMLButtonElement>(m.container, '[data-redline-diag-trim-ok]')
    await click(okButton)
    await click(okButton)
    assert.equal(callsOf('diagnostic.decide').length, 1, '同一条在飞行中不重复写')
    gate.resolve(ok({
      changed: true,
      decisions: decisions({ revision: 3, entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }] }),
    }))
    await until(() => queryAll(m.container, '[data-redline-diag-undo]').length === 1, '决定没落地')
    await m.unmount()
  })

  test('已被人工编辑覆盖的裁剪：明确标注"裁剪决定被人工编辑覆盖"', async () => {
    const m = await openCard({
      drafts: { '7': { seq: 7, text: '我改过了', reasoning: '', isError: false, updatedAt: 'x' } },
    }, report(), decisions({
      revision: 3,
      entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
      counts: { trim: 1, keep: 0, dismiss: 0 },
    }))
    await run(m)
    const overridden = query(m.container, '[data-redline-diag-trim-overridden]')
    assert.ok(text(overridden).includes(DICT_EN['diag.trim.overridden']))
    await m.unmount()
  })

  test('keep / dismiss / 撤销 / 清除 各自只发对应的 action，含义分开', async () => {
    const m = await openCard()
    await run(m)
    await click(query(m.container, '[data-redline-diag-keep]'))
    await until(() => callsOf('diagnostic.decide').length === 1, 'keep 没写')
    assert.equal(callsOf('diagnostic.decide')[0]!.body.action, 'keep')
    assert.deepEqual(callsOf('diagnostic.decide')[0]!.body.sourceKey, { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' })
    await m.unmount()

    calls.length = 0
    const d = await openCard()
    await run(d)
    await click(query(d.container, '[data-redline-diag-dismiss]'))
    await until(() => callsOf('diagnostic.decide').length === 1, 'dismiss 没写')
    assert.equal(callsOf('diagnostic.decide')[0]!.body.action, 'dismiss')
    assert.equal('sourceKey' in callsOf('diagnostic.decide')[0]!.body, false, 'dismiss 隐藏的是一条 finding，不带来源身份')
    await d.unmount()
  })

  test('已有决定：显示决定内容并提供「撤销」；「清除全部决定」发 diagnostic.clear 且带 CAS revision', async () => {
    const m = await openCard({}, report(), decisions({
      revision: 5,
      entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'host reason', decidedAt: 'x' }],
      counts: { trim: 1, keep: 0, dismiss: 0 },
    }))
    await run(m)
    assert.ok(text(m.container).includes('host reason'), '服务端给的理由要显示')
    await click(query(m.container, '[data-redline-diag-undo]'))
    await until(() => callsOf('diagnostic.decide').length === 1, '撤销没写')
    assert.equal(callsOf('diagnostic.decide')[0]!.body.action, 'clear')
    await m.unmount()
  })

  test('dismiss 是 finding 级决定：撤销时不带 sourceKey（否则会撤到别的键上）', async () => {
    const m = await openCard({}, report(), decisions({
      revision: 3,
      entries: [{ key: 'finding:F-1', action: 'dismiss', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
      counts: { trim: 0, keep: 0, dismiss: 1 },
    }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-undo]'))
    await until(() => callsOf('diagnostic.decide').length === 1, '撤销没写')
    assert.equal(callsOf('diagnostic.decide')[0]!.body.action, 'clear')
    assert.equal('sourceKey' in callsOf('diagnostic.decide')[0]!.body, false, 'finding 级撤销不带来源身份')
    await m.unmount()
  })

  test('清除全部决定：diagnostic.clear + 已读到的 revision', async () => {
    const m = await openCard({}, report(), decisions({
      revision: 6,
      entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
      counts: { trim: 1, keep: 0, dismiss: 0 },
    }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-clear]'))
    await until(() => callsOf('diagnostic.clear').length === 1, '清除没发')
    assert.deepEqual(callsOf('diagnostic.clear')[0]!.body, { op: 'diagnostic.clear', sessionId: 'sv-1', expectedDecisionRevision: 6 })
    await m.unmount()
  })

  test('CAS 冲突：重读当前状态（不盲目重发），并把冲突原因显示出来', async () => {
    let reads = 0
    stubOps({
      'diagnostic.read': () => { reads += 1; return ok({ report: report(), decisions: decisions({ revision: reads === 1 ? 2 : 9 }) }) },
      'turnState': () => ok(IDLE_TURN),
      'diagnostic.decide': () => err('redline/diagnostic-conflict', 'another decision landed first'),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-keep]'))
    await until(() => queryAll(m.container, '[data-redline-diag-notice]').length === 1, '冲突提示没出现')
    assert.equal(callsOf('diagnostic.decide').length, 1, '冲突后不重发同一个决定')
    assert.equal(callsOf('diagnostic.read').length, 2, '冲突后重读一次当前状态')
    const notice = query(m.container, '[data-redline-diag-notice]')
    assert.ok(text(notice).includes(DICT_EN['redline.err.diagnostic-conflict']))
    assert.ok(text(notice).includes('another decision landed first'), '宿主原文保留')
    await m.unmount()
  })
})

// ── ⑤ 切会话：迟到的回答不污染 ──────────────────────────────────────────────

describe('C16 · 切会话后迟到的回答不得污染新会话', () => {
  test('A 的读在切到 B 之后才回来：B 保持 idle，不显示 A 的报告', async () => {
    const gate = deferred<Response>()
    stubOps({
      'diagnostic.read': () => gate.promise,
      'turnState': () => ok(IDLE_TURN),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-A' }))
    await click(query(m.container, '[data-redline-diag-run]'))
    await until(() => queryAll(m.container, '[data-redline-diag-loading]').length === 1, 'A 的 loading 没显示')
    await m.update(h(DiagnosticsCard, { sessionId: 'sv-B' }))
    assert.equal(queryAll(m.container, '[data-redline-diag-idle]').length, 1, '切会话回到"运行体检"')
    gate.resolve(ok({ report: report({ sessionId: 'sv-A' }), decisions: decisions() }))
    await flush()
    await until(() => queryAll(m.container, '[data-redline-diag-finding]').length === 0, 'A 的结果污染了 B')
    assert.equal(queryAll(m.container, '[data-redline-diag-idle]').length, 1)
    assert.equal(queryAll(m.container, '[data-redline-diag-error]').length, 0)
    await m.unmount()
  })
})

// ── ⑥ 承载会话卡的统计 ──────────────────────────────────────────────────────

const PLAN_BASE = {
  items: [{ label: '取消', text: '取消就是什么都不发生。' }],
  carriedSeqs: [7879],
  excludedSeqs: [],
  draftRevision: 'd1-plan',
  prompt: '默认全文',
  metrics: { bytes: 120, lines: 3, edits: 1 },
  refusal: null,
  config: { agentPreset: 'standard', provider: 'p', model: 'm' },
}

async function openChild(planOver: Record<string, unknown> = {}): Promise<Mounted> {
  const plan = { ...PLAN_BASE, ...planOver }
  const props = {
    sessionId: 'sv-1',
    rows: [],
    live: true,
    turnOpen: false,
    carriedCount: 1,
    models: [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M', efforts: [] }],
    plan: () => Promise.resolve({ ok: true as const, value: plan }),
    start: () => Promise.resolve({ ok: false as const, code: 'redline/internal', message: 'not used' }),
  } as unknown as ChildCardProps
  const m = await mount(h(ChildCard, props))
  await act(async () => { (query<HTMLButtonElement>(m.container, '[data-redline-spawn]')).click() })
  await act(async () => { await new Promise(r => setTimeout(r, 300)) })
  return m
}

describe('C16 · 承载会话卡的确认统计（宿主算，客户端不重算）', () => {
  test('显示 carried / deleted / 有效 trim / 明确 keep，并说明不是账单节省', async () => {
    const m = await openChild({
      counts: { total: 9, carried: 4, edited: 2, deleted: 1, trimmed: 3, kept: 1 },
    })
    const line = query(m.container, '[data-redline-plan-counts]')
    const body = text(line)
    for (const n of ['4', '1', '3', '1']) assert.ok(body.includes(n), `统计里要有 ${n}`)
    assert.ok(body.includes(DICT_EN['child.counts.line']) || body.includes('4'), '整行文案在')
    assert.ok(text(m.container).includes(DICT_EN['child.counts.noSavings']), '不得把缩减说成账单节省')
    // 统计行里不许出现一个"省了多少"的数字。
    assert.equal(/\b(saved|savings|省)\b[^。.\n]{0,12}\d+/i.test(text(line)), false)
    await m.unmount()
  })

  test('手改最终全文后：条目统计降级标注为"仅默认方案参考"，实际文本仍逐字投递', async () => {
    const m = await openChild({ counts: { total: 9, carried: 4, edited: 2, deleted: 1, trimmed: 3, kept: 1 } })
    assert.equal(queryAll(m.container, '[data-redline-plan-counts-degraded]').length, 0, '没手改就不降级')
    const final = query<HTMLTextAreaElement>(m.container, '[data-redline-final]')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(final, '我手改后的全文')
      final.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const degraded = query(m.container, '[data-redline-plan-counts-degraded]')
    assert.ok(text(degraded).includes(DICT_EN['child.counts.defaultOnly']))
    await m.unmount()
  })

  test('诊断决定 stale：承载卡也要说"不生效"', async () => {
    const m = await openChild({
      counts: { total: 2, carried: 1, edited: 1, deleted: 0, trimmed: 0, kept: 0 },
      diagnosticStale: true,
    })
    assert.ok(text(query(m.container, '[data-redline-plan-stale]')).includes(DICT_EN['child.counts.stale']))
    await m.unmount()
  })

  test('老宿主没有 counts：只显示草稿读数并明确标注（不编造 trim/keep）', async () => {
    const m = await openChild({})
    const legacy = query(m.container, '[data-redline-plan-counts-legacy]')
    // 断言"插值后的句子"：模板里的 {carried} 会被换成真实条数。
    assert.ok(text(legacy).includes('no checkup counts'), '明确标注这是"没有体检统计"的降级显示')
    assert.ok(text(legacy).includes(String(1)), '只说已带入的本地改动条数')
    assert.equal(queryAll(m.container, '[data-redline-plan-counts]').length, 0)
    await m.unmount()
  })
})

// ── ⑦ 双语文案与样式闭包（源码级） ──────────────────────────────────────────

describe('C17 · 文案与样式（源码级门禁）', () => {
  test('集成顺序：上下文浏览器 → 上下文体检 → 承载会话卡；其他卡一个都不少', () => {
    const src = readFileSync(join(process.cwd(), 'src/client/components/contextView.tsx'), 'utf8')
    const masonry = src.indexOf('className="redline-masonry"')
    const browser = src.indexOf('{browserCard}', masonry)
    const diagnostics = src.indexOf('<DiagnosticsCard', masonry)
    const child = src.indexOf('<ChildCard', masonry)
    assert.ok(masonry >= 0 && browser >= masonry, '右列必须先有浏览器卡')
    assert.ok(diagnostics > browser, '体检卡在上下文浏览器**下**')
    assert.ok(child > diagnostics, '体检卡在承载会话卡**上**')
    for (const tag of ['StatsContext', 'TrendChart', 'EventList', 'ContextBrowser', 'ChildCard']) {
      assert.ok(src.includes('<' + tag), `原有卡不能消失：${tag}`)
    }
    assert.equal(src.includes('<PluginInfo'), false, '不恢复已删除的洞察面/上游卡')
    const index = readFileSync(join(process.cwd(), 'src/client/index.ts'), 'utf8')
    assert.ok(index.includes("import './styles/diagnostics.css'"), 'diagnostics.css 要被客户端入口 import')
  })

  test('体检卡的每条文案 zh/en 都是人话（不是键名）', () => {
    const keys = Object.keys(DICT_ZH).filter(k => k.startsWith('diag.'))
    assert.ok(keys.length > 20, '体检文案要有一定规模')
    for (const key of keys) {
      assert.notEqual(DICT_ZH[key], key, `zh 缺句子：${key}`)
      assert.notEqual(DICT_EN[key], key, `en 缺句子：${key}`)
    }
  })

  test('样式闭包：所有选择器都只命中 redline- 类，且有深/浅主题与窄屏规则', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/styles/diagnostics.css'), 'utf8')
    const selectors = [...css.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map(m => m[2]!.trim()).filter(s => s !== '' && !s.startsWith('@'))
    assert.ok(selectors.length > 0)
    for (const sel of selectors) {
      assert.match(sel, /redline-/, `选择器没有我们自己的类：${sel}`)
    }
    assert.ok(/@media[^{]*prefers-color-scheme/.test(css), '要有深/浅主题（或使用宿主令牌）')
    assert.ok(/@media[^{]*max-width/.test(css) || /@container/.test(css), '要有窄屏规则')
  })
})

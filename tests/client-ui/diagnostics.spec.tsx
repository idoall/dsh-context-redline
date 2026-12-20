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
//   ⑨ 独立组件契约：无 onLocate 自动按身份读全文、同 sourceKey 双 finding 确认框隔离、
//      消费 diagnostic.read 的 overriddenKeys/turnOpen（兼容老宿主缺省），零旧面板 import。
//
// 一切请求都走**真实传输**（stub 掉 fetch），与 `tests/client-logic/diagnostics.spec.ts` 同一口径。

import { act, createElement as h } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { makeDiagnosticsCard, type DiagnosticsCardProps } from '../../src/client/components/diagnostics'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import { REDLINE_DIAGNOSTIC_RULES_VERSION, REDLINE_DIAGNOSTIC_SCHEMA_VERSION } from '../../src/shared/redline-diagnostics'
import { makeKit, click, flush, keydown, mount, query, queryAll, text, until, type Mounted } from '../client/helpers/kit'

const kit = makeKit()
const DiagnosticsCard = makeDiagnosticsCard(kit)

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

/** 默认桩表：合法报告 + live 且轮次已闭合。 */
function stubHappy(readReport: unknown = report(), readDecisions: unknown = decisions(), readExtra: Record<string, unknown> = {}): void {
  const topTurnOpen = typeof readReport === 'object' && readReport !== null
    && typeof (readReport as Record<string, unknown>).turnOpen === 'boolean'
    ? (readReport as Record<string, unknown>).turnOpen
    : undefined
  stubOps({
    'diagnostic.read': () => ok({
      report: readReport,
      decisions: readDecisions,
      overriddenKeys: [],
      ...(topTurnOpen === undefined ? {} : { turnOpen: topTurnOpen }),
      ...readExtra,
    }),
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

async function openCard(
  props: Partial<DiagnosticsCardProps> = {},
  reportValue: unknown = report(),
  decisionsValue: unknown = decisions(),
  readExtra: Record<string, unknown> = {},
): Promise<Mounted> {
  stubHappy(reportValue, decisionsValue, readExtra)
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
      'diagnostic.read': () => ok({
        report: report({ turnOpen: true }),
        decisions: decisions(),
        overriddenKeys: [],
        turnOpen: true,
      }),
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
    assert.equal(callsOf('turnState').length, 0, '不再依赖独立的 turnState 门禁来源')
    await m.unmount()
  })

  test('error：读出失败时给出可操作的原因（码 + 宿主原文），不是一句泛泛的失败', async () => {
    stubOps({
      'diagnostic.read': () => err('redline/diagnostic-unavailable', 'no sessionQuery service in this runtime'),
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

  test('畸形 overriddenKeys / turnOpen：显示字段级原因，不显示“决定文件损坏请删除”的文案', async () => {
    const malformed: Record<string, unknown>[] = [
      { overriddenKeys: 'event:sv-1:7:user/message', turnOpen: false },
      { overriddenKeys: [], turnOpen: true },
    ]
    for (const extra of malformed) {
      stubOps({
        'diagnostic.read': () => ok({ report: report(), decisions: decisions(), ...extra }),
      })
      const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
      await run(m)
      const body = text(query(m.container, '[data-redline-diag-error]'))
      assert.ok(body.includes(DICT_EN['redline.err.diagnostic-read-invalid']), '必须用字段形状错误的专用文案')
      assert.ok(body.includes('read-overridden-keys') || body.includes('read-turn-open'), '字段级解析码必须可见')
      assert.ok(body.includes('overriddenKeys is not an array') || body.includes('contradicts report.turnOpen'),
        '字段级原因必须可见')
      assert.equal(body.includes(DICT_EN['redline.err.diagnostic-corrupt']), false, '不得误报决定文件损坏')
      assert.equal(/deleting it rebuilds|删掉它|删除它/i.test(body), false, '不得建议删除健康的决定文件')
      await m.unmount()
    }
  })

  test('报告/决定本身损坏仍显示原“决定文件损坏”文案（既有语义不回归）', async () => {
    stubOps({
      'diagnostic.read': () => ok({ report: report({ schemaVersion: 99 }), decisions: decisions() }),
    })
    const brokenReport = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(brokenReport)
    const reportText = text(query(brokenReport.container, '[data-redline-diag-error]'))
    assert.ok(reportText.includes(DICT_EN['redline.err.diagnostic-corrupt']), '坏报告仍走 corrupt 文案')
    assert.equal(reportText.includes(DICT_EN['redline.err.diagnostic-read-invalid']), false)
    await brokenReport.unmount()

    stubOps({
      'diagnostic.read': () => ok({
        report: report(),
        decisions: {
          revision: 1,
          stale: false,
          entries: [
            { key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' },
            { key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' },
          ],
        },
      }),
    })
    const brokenDecisions = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(brokenDecisions)
    const decisionsText = text(query(brokenDecisions.container, '[data-redline-diag-error]'))
    assert.ok(decisionsText.includes(DICT_EN['redline.err.diagnostic-corrupt']), '坏决定状态仍走 corrupt 文案')
    assert.equal(decisionsText.includes(DICT_EN['redline.err.diagnostic-read-invalid']), false)
    await brokenDecisions.unmount()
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
      return err('redline/internal', `unexpected op ${String(body.op)}`)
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

  test('未传 onLocate：点击定位直接降级为按身份读全文，不停在"定位失败"等第二次点击', async () => {
    stubHappy()
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-body]').length === 1, '全文没有自动读回来')
    assert.ok(text(query(m.container, '[data-redline-diag-fulltext-body]')).includes('完整正文'))
    assert.equal(queryAll(m.container, '[data-redline-diag-locate-failed]').length, 0, '没有 onLocate 不是"定位失败"')
    assert.equal(queryAll(m.container, '[data-redline-diag-fulltext]').length, 0, '不需要用户再点一次按身份读全文')
    assert.equal(/已定位|located successfully/i.test(text(m.container)), false, '不许伪造定位成功')
    assert.deepEqual(callsOf('node.read').map(c => c.body), [{ op: 'node.read', sessionId: 'sv-1', seq: 7 }])
    await m.unmount()
  })

  test('onLocate 由失败转成功：定位成功后清掉旧的按身份全文，不再显示在行下', async () => {
    const m = await openCard({ onLocate: () => false })
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await click(query(m.container, '[data-redline-diag-fulltext]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-body]').length === 1, '全文没读回来')
    await m.update(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => true }))
    await click(query(m.container, '[data-redline-diag-locate]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-locate-failed]').length, 0, '定位成功不再显示失败提示')
    assert.equal(queryAll(m.container, '[data-redline-diag-fulltext-body]').length, 0, '定位成功后旧正文必须清掉')
    await m.unmount()
  })

  test('onLocate 由失败转成功：定位成功后清掉旧的全文错误', async () => {
    stubHappy()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ op: String(body.op), body })
      if (body.op === 'node.read') return err('redline/not-found', 'that seq is not in this session log')
      if (body.op === 'diagnostic.read') return ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false })
      return err('redline/internal', `unexpected op ${String(body.op)}`)
    }) as typeof fetch
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => false }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await click(query(m.container, '[data-redline-diag-fulltext]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-error]').length === 1, '错误没显示')
    await m.update(h(DiagnosticsCard, { sessionId: 'sv-1', onLocate: () => true }))
    await click(query(m.container, '[data-redline-diag-locate]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-locate-failed]').length, 0)
    assert.equal(queryAll(m.container, '[data-redline-diag-fulltext-error]').length, 0, '定位成功后旧错误必须清掉')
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

  test('无 onLocate 自动读全文与确认框展开并发：两路各自完成，互不取消', async () => {
    const first = deferred<Response>()
    const second = deferred<Response>()
    let reads = 0
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'node.read': () => { reads += 1; return reads === 1 ? first.promise : second.promise },
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-loading]').length === 1, '自动读全文没进入 loading')
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '确认框全文没进入 loading')
    second.resolve(ok({ seq: 7, type: 'user/message', text: '确认框正文', reasoning: '', isError: false }))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-body]').length === 1, '确认框全文没完成')
    first.resolve(ok({ seq: 7, type: 'user/message', text: '行下正文', reasoning: '', isError: false }))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-body]').length === 1, '行下全文没完成')
    assert.ok(text(query(m.container, '[data-redline-diag-fulltext-body]')).includes('行下正文'))
    assert.ok(text(query(m.container, '[data-redline-diag-trim-body]')).includes('确认框正文'))
    assert.equal(queryAll(m.container, '[data-redline-diag-fulltext-loading]').length, 0)
    await m.unmount()
  })

  // ── 确认框正文读取的代次隔离（并发回归） ──────────────────────────────────
  // 确认框正文是全卡唯一一份状态，异步读取却可能迟到：所有让旧读取失效的路径
  // （切到另一条确认框、取消、Escape、收起）都必须让在飞的旧响应作废。
  const KEY_B = 'event:sv-1:8:user/message'
  const twoKeysReport = (): Record<string, unknown> => report({
    findings: [
      finding({ id: 'F-A', sourceKeys: [KEY] }),
      finding({ id: 'F-B', ruleId: 'D03', kind: 'duplicate', i18nKey: 'diag.kind.duplicate', sourceKeys: [KEY_B] }),
    ],
  })
  const rowOf = (m: Mounted, id: string): HTMLElement => query(m.container, `[data-redline-diag-finding="${id}"]`)
  const settle = async (): Promise<void> => {
    await flush()
    await new Promise(resolve => setTimeout(resolve, 0))
    await flush()
  }

  test('A 确认框正文还在飞时切到 B：A 的迟到正文不得写进 B 的确认框', async () => {
    const readA = deferred<Response>()
    const readB = deferred<Response>()
    stubOps({
      'diagnostic.read': () => ok({ report: twoKeysReport(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'node.read': body => Number(body.seq) === 7 ? readA.promise : readB.promise,
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    const rowA = (): HTMLElement => rowOf(m, 'F-A')
    const rowB = (): HTMLElement => rowOf(m, 'F-B')
    await click(query(rowA(), '[data-redline-diag-trim]'))
    await click(query(rowA(), '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, 'A 确认框正文没有进入 loading')
    await click(query(rowB(), '[data-redline-diag-trim]'))
    assert.equal(query(m.container, '[data-redline-diag-trim-confirm]').getAttribute('data-redline-diag-trim-confirm'), KEY_B, '当前确认框应是 F-B')
    readA.resolve(ok({ seq: 7, type: 'user/message', text: 'A 的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(rowB(), '[data-redline-diag-trim-body]').length, 0, 'B 的确认框不得显示 A 的迟到正文')
    assert.equal(query(rowB(), '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false', 'B 的展开区保持收起')
    // B 自己的展开仍能正常读到自己的全文。
    await click(query(rowB(), '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(rowB(), '[data-redline-diag-trim-loading]').length === 1, 'B 确认框正文没有进入 loading')
    readB.resolve(ok({ seq: 8, type: 'user/message', text: 'B 自己的正文', reasoning: '', isError: false }))
    await until(() => queryAll(rowB(), '[data-redline-diag-trim-body]').length === 1, 'B 自己的正文没落地')
    const bodyText = text(query(rowB(), '[data-redline-diag-trim-body]'))
    assert.ok(bodyText.includes('B 自己的正文'))
    assert.equal(bodyText.includes('A 的迟到正文'), false, 'A 的正文不得混进 B')
    await m.unmount()
  })

  test('取消确认框后，迟到的正文响应不得让正文重新出现', async () => {
    const late = deferred<Response>()
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'node.read': () => late.promise,
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '确认框正文没有进入 loading')
    await click(query(m.container, '[data-redline-diag-trim-cancel]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 0)
    await click(query(m.container, '[data-redline-diag-trim]'))
    late.resolve(ok({ seq: 7, type: 'user/message', text: '取消后的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0, '取消后迟到的正文不得重新出现')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-loading]').length, 0)
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false')
    await m.unmount()
  })

  test('Escape 关闭确认框后，迟到的正文响应不得让正文重新出现', async () => {
    const late = deferred<Response>()
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'node.read': () => late.promise,
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '确认框正文没有进入 loading')
    await keydown('Escape', query(m.container, '[data-redline-diag-trim-confirm]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 0, 'Escape 应关闭确认框')
    await click(query(m.container, '[data-redline-diag-trim]'))
    late.resolve(ok({ seq: 7, type: 'user/message', text: 'Escape 后的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0, 'Escape 后迟到的正文不得重新出现')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-loading]').length, 0)
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false')
    await m.unmount()
  })

  test('收起确认框正文后，迟到的正文响应不得让展开区重新出现', async () => {
    const late = deferred<Response>()
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'node.read': () => late.promise,
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '确认框正文没有进入 loading')
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false', '再次点击应收起')
    late.resolve(ok({ seq: 7, type: 'user/message', text: '收起后的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0, '收起后迟到的正文不得重新出现')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-loading]').length, 0)
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false')
    await m.unmount()
  })

  test('同会话报告换代：旧确认框的在飞正文读取迟到，不得污染新报告下重开的确认框正文', async () => {
    const oldRead = deferred<Response>()
    const newRead = deferred<Response>()
    let nodeReads = 0
    let reportReads = 0
    stubOps({
      'diagnostic.read': () => {
        reportReads += 1
        return ok({
          report: report({ reportRevision: reportReads === 1 ? 'dr1-abc' : 'dr2-def' }),
          decisions: decisions(),
          overriddenKeys: [],
          turnOpen: false,
        })
      },
      'node.read': () => {
        nodeReads += 1
        return nodeReads === 1 ? oldRead.promise : newRead.promise
      },
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '旧确认框正文没有进入 loading')

    // 同一会话重新体检：reportRevision 换代，旧确认框与旧正文状态必须失效。
    await click(query(m.container, '[data-redline-diag-run]'))
    await until(() => callsOf('diagnostic.read').length === 2
      && queryAll(m.container, '[data-redline-diag-loading]').length === 0
      && queryAll(m.container, '[data-redline-diag-trim-confirm]').length === 0, '新报告没落地或旧确认框没清')
    await settle()

    // 在新报告下重开确认框并展开，随后旧报告的在飞读取迟到。
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '新确认框正文没有进入 loading')
    oldRead.resolve(ok({ seq: 7, type: 'user/message', text: '旧报告的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0, '旧报告的迟到正文不得污染新报告下重开的确认框')
    assert.ok(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded') === 'true')

    newRead.resolve(ok({ seq: 7, type: 'user/message', text: '新报告下的正文', reasoning: '', isError: false }))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-body]').length === 1, '新确认框正文没落地')
    const bodyText = text(query(m.container, '[data-redline-diag-trim-body]'))
    assert.ok(bodyText.includes('新报告下的正文'))
    assert.equal(bodyText.includes('旧报告的迟到正文'), false, '旧正文不得混进新确认框')
    await m.unmount()
  })

  test('确认提交成功关闭后有在飞正文读取：迟到响应不得重开旧正文，也不改变下一次打开的初态', async () => {
    const late = deferred<Response>()
    const fresh = deferred<Response>()
    let nodeReads = 0
    stubOps({
      'diagnostic.read': () => ok({ report: report(), decisions: decisions(), overriddenKeys: [], turnOpen: false }),
      'diagnostic.decide': (body) => ok({
        changed: true,
        decisions: decisions({
          revision: 3,
          entries: [{
            key: KEY, action: 'trim', findingId: body.findingId, ruleId: 'D02', reason: 'host reason', decidedAt: 'x',
          }],
          counts: { trim: 1, keep: 0, dismiss: 0 },
        }),
      }),
      'node.read': () => {
        nodeReads += 1
        return nodeReads === 1 ? late.promise : fresh.promise
      },
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    await click(query(m.container, '[data-redline-diag-trim]'))
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '确认框正文没有进入 loading')
    await click(query(m.container, '[data-redline-diag-trim-ok]'))
    await until(() => callsOf('diagnostic.decide').length === 1
      && queryAll(m.container, '[data-redline-diag-trim-confirm]').length === 0, '确认提交成功后确认框应关闭')

    // 成功关闭之后，旧的在飞读取才返回。
    late.resolve(ok({ seq: 7, type: 'user/message', text: '成功关闭后的迟到正文', reasoning: '', isError: false }))
    await settle()
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 0, '迟到响应不得重新打开确认框')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0, '迟到响应不得重新渲染正文')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-loading]').length, 0)

    // 下一次打开必须是干净初态（收起、无旧正文），展开后读到的是新读取的正文。
    await click(query(m.container, '[data-redline-diag-trim]'))
    assert.equal(query(m.container, '[data-redline-diag-trim-expand]').getAttribute('aria-expanded'), 'false', '下一次打开应为收起初态')
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-body]').length, 0)
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-loading]').length, 0)
    await click(query(m.container, '[data-redline-diag-trim-expand]'))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-loading]').length === 1, '下一次展开没有进入 loading')
    fresh.resolve(ok({ seq: 7, type: 'user/message', text: '下一次打开的正文', reasoning: '', isError: false }))
    await until(() => queryAll(m.container, '[data-redline-diag-trim-body]').length === 1, '下一次打开的正文没落地')
    const bodyText = text(query(m.container, '[data-redline-diag-trim-body]'))
    assert.ok(bodyText.includes('下一次打开的正文'))
    assert.equal(bodyText.includes('成功关闭后的迟到正文'), false)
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
    const m = await openCard({}, report(), decisions({
      revision: 3,
      entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
      counts: { trim: 1, keep: 0, dismiss: 0 },
    }), { overriddenKeys: [KEY] })
    await run(m)
    const overridden = query(m.container, '[data-redline-diag-trim-overridden]')
    assert.ok(text(overridden).includes(DICT_EN['diag.trim.overridden']))
    await m.unmount()
  })

  test('老宿主省略 overriddenKeys / turnOpen：不伪造覆盖徽标，表卡仍可用', async () => {
    stubOps({
      'diagnostic.read': () => ok({
        report: report(),
        decisions: decisions({
          revision: 3,
          entries: [{ key: KEY, action: 'trim', findingId: 'F-1', ruleId: 'D02', reason: 'r', decidedAt: 'x' }],
          counts: { trim: 1, keep: 0, dismiss: 0 },
        }),
      }),
    })
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-overridden]').length, 0, '缺省不等同于已覆盖')
    assert.equal(queryAll(m.container, '[data-redline-diag-gate]').length, 0, '兼容老宿主后仍可操作')
    await m.unmount()
  })

  test('同 sourceKey 的两个 finding：确认框只属于被点击的那一条，提交归属正确', async () => {
    const shared = report({
      findings: [
        finding({ id: 'F-A' }),
        finding({ id: 'F-B', ruleId: 'D03', kind: 'duplicate', i18nKey: 'diag.kind.duplicate' }),
      ],
    })
    const m = await openCard({}, shared)
    await run(m)
    const rowA = () => query(m.container, '[data-redline-diag-finding="F-A"]')
    const rowB = () => query(m.container, '[data-redline-diag-finding="F-B"]')
    await click(query(rowA(), '[data-redline-diag-trim]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 1, '只能出现一个确认框')
    assert.equal(queryAll(rowA(), '[data-redline-diag-trim-confirm]').length, 1, '确认框属于被点击的 F-A')
    assert.equal(queryAll(rowB(), '[data-redline-diag-trim-confirm]').length, 0, '同一 sourceKey 的 F-B 不得串框')
    assert.equal(queryAll(rowA(), '[data-redline-diag-trim-ok]').length, 1)
    await click(query(rowA(), '[data-redline-diag-trim-ok]'))
    await until(() => callsOf('diagnostic.decide').length === 1, '确认后没有提交决定')
    const body = callsOf('diagnostic.decide')[0]!.body
    assert.equal(body.action, 'trim')
    assert.equal(body.findingId, 'F-A', '提交必须归属于被点击的 finding')
    assert.deepEqual(body.sourceKey, { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' })
    await m.unmount()
  })

  test('同 sourceKey 的两个 finding：先点 F-B 也只显示 F-B 的确认框', async () => {
    const shared = report({
      findings: [
        finding({ id: 'F-A' }),
        finding({ id: 'F-B', ruleId: 'D03', kind: 'duplicate', i18nKey: 'diag.kind.duplicate' }),
      ],
    })
    const m = await openCard({}, shared)
    await run(m)
    await click(query(query(m.container, '[data-redline-diag-finding="F-B"]'), '[data-redline-diag-trim]'))
    assert.equal(queryAll(m.container, '[data-redline-diag-trim-confirm]').length, 1)
    assert.equal(queryAll(query(m.container, '[data-redline-diag-finding="F-B"]'), '[data-redline-diag-trim-confirm]').length, 1)
    assert.equal(queryAll(query(m.container, '[data-redline-diag-finding="F-A"]'), '[data-redline-diag-trim-confirm]').length, 0)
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

// ── ⑦ 独立组件契约（不读旧面板源码） ────────────────────────────────────────

describe('C17 · 文案与样式（源码级门禁）', () => {
  test('独立组件契约：不传 onLocate、不传 drafts 仅传 sessionId 即可完成体检与按身份读全文', async () => {
    stubHappy()
    const m = await mount(h(DiagnosticsCard, { sessionId: 'sv-1' }))
    await run(m)
    assert.equal(queryAll(m.container, '[data-redline-diag-finding]').length, 1)
    await click(query(m.container, '[data-redline-diag-locate]'))
    await until(() => queryAll(m.container, '[data-redline-diag-fulltext-body]').length === 1, '独立组件无法按身份读全文')
    assert.ok(text(query(m.container, '[data-redline-diag-fulltext-body]')).includes('完整正文'))
    const index = readFileSync(join(process.cwd(), 'src/client/index.ts'), 'utf8')
    assert.ok(index.includes("import './styles/diagnostics.css'"), 'diagnostics.css 要被客户端入口 import')
    await m.unmount()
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

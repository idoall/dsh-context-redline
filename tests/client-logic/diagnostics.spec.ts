// C14（`docs/20`）—— 上下文体检的**客户端传输与视图状态**，跑在 client-logic lane
// （纯 node + stubbed fetch，没有 jsdom、没有 React 渲染）。
//
// 这份 spec 钉住五件事：
//   ① 三个 op 走**同一条**现有路由（`REDLINE_CHANNEL_ROUTE`），不新开 route；
//   ② 宿主的回答**一律**被共享层的严格解析器重新证明（客户端不算第二份结论）；
//   ③ 失败是**值**不是异常，且细节不被压成一句泛泛的话；
//   ④ 排序/分页/门禁/身份解析这些纯函数（卡片与统计都靠它们）；
//   ⑤ **没有轮询**：源码里不许出现定时器。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { REDLINE_ERROR, isRedlineErrorCode } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import {
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
  type DiagnosticFinding,
  type DiagnosticReport,
} from '../../src/shared/redline-diagnostics'
import {
  clearDiagnostics,
  decideDiagnostic,
  readDiagnostics,
} from '../../src/client/redlineChannel'
import {
  DIAGNOSTIC_FINDINGS_PAGE,
  diagnosticEventSeqOf,
  diagnosticFindingsPage,
  diagnosticGateOf,
  diagnosticsStatusOf,
  sortDiagnosticFindings,
} from '../../src/client/redlineDiagnostics'

interface Call { url: string, init: RequestInit | undefined }

const calls: Call[] = []

function stubFetch(responder: (call: Call) => Response | Promise<Response> | never): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init }
    calls.push(call)
    return await responder(call)
  }) as typeof fetch
}

const envelope = (value: unknown): Response => Response.json({ ok: true, value })
const failure = (code: string, message: string): Response => Response.json({ ok: false, error: { code, message } })

function bodyOf(call: Call): Record<string, unknown> {
  assert.equal(typeof call.init?.body, 'string')
  return JSON.parse(call.init!.body as string) as Record<string, unknown>
}

afterEach(() => { calls.length = 0 })

// ── 夹具：一份**合法**的报告（解析器是严格的，夹具必须真的过） ────────────────

const finding = (over: Partial<DiagnosticFinding> = {}): DiagnosticFinding => ({
  id: 'F-1',
  ruleId: 'D02',
  severity: 'notice',
  kind: 'large-text',
  sourceKeys: ['event:sv-1:7:user/message'],
  evidence: [{ code: 'codepoints', value: 9000 }],
  actions: ['trim', 'keep', 'dismiss'],
  i18nKey: 'diag.kind.large',
  ...over,
})

function report(over: Partial<DiagnosticReport> = {}): DiagnosticReport {
  const findings = over.findings ?? [finding()]
  const counts = {
    entries: 3,
    findings: findings.length,
    high: findings.filter(f => f.severity === 'high').length,
    notice: findings.filter(f => f.severity === 'notice').length,
    info: findings.filter(f => f.severity === 'info').length,
    blockers: 0,
  }
  return {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    sessionId: 'sv-1',
    capturedThroughSeq: 12,
    surfaceFingerprint: 'fp-1',
    draftRevision: 'dr-1',
    reportRevision: 'dr1-abc',
    coverage: {
      checkedEvents: 3, uncheckedEvents: 0, complete: true, textBytesChecked: 100,
      limits: { maxEvents: 2000, maxTextBytes: 4 * 1024 * 1024 }, unknownReasons: [],
    },
    measurements: [],
    findings,
    migrationBlockers: [],
    incomplete: false,
    readOnly: false,
    live: true,
    turnOpen: false,
    counts,
    ...over,
  }
}

const DECISIONS = { revision: 2, stale: false, entries: [], counts: { trim: 0, keep: 0, dismiss: 0 } }
const EMPTY_DECISIONS = { revision: 0, stale: false, entries: [], counts: { trim: 0, keep: 0, dismiss: 0 } }

// ── ① 同一条路由 ────────────────────────────────────────────────────────────

describe('C14 · 三个体检 op 走同一条现有 channel', () => {
  test('read / decide / clear 都 POST 到 REDLINE_CHANNEL_ROUTE，且携带 JSON body', async () => {
    stubFetch(() => envelope({ report: report(), decisions: DECISIONS }))
    await readDiagnostics('sv-1')
    await decideDiagnostic('sv-1', {
      reportRevision: 'dr1-abc', expectedDecisionRevision: 2, action: 'trim', findingId: 'F-1',
      sourceKey: { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' },
    })
    await clearDiagnostics('sv-1', 2)
    assert.equal(calls.length, 3)
    for (const call of calls) {
      assert.equal(call.url, REDLINE_CHANNEL_ROUTE, '路径必须是共享常量，不许手写')
      assert.equal(call.init?.method, 'POST')
      assert.equal((call.init?.headers as Record<string, string>)['content-type'], 'application/json')
    }
    assert.deepEqual(calls.map(c => bodyOf(c).op), ['diagnostic.read', 'diagnostic.decide', 'diagnostic.clear'])
  })

  test('请求体字段名与宿主冻结的一致（sourceKey 是完整对象，不是字符串）', async () => {
    stubFetch(() => envelope({ decisions: DECISIONS, changed: true }))
    await decideDiagnostic('sv-1', {
      reportRevision: 'dr1-abc', expectedDecisionRevision: 5, action: 'trim', findingId: 'F-1',
      sourceKey: { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' },
    })
    assert.deepEqual(bodyOf(calls[0]!), {
      op: 'diagnostic.decide',
      sessionId: 'sv-1',
      reportRevision: 'dr1-abc',
      expectedDecisionRevision: 5,
      action: 'trim',
      findingId: 'F-1',
      sourceKey: { kind: 'event', sourceSessionId: 'sv-1', seq: 7, type: 'user/message' },
    })
    calls.length = 0
    stubFetch(() => envelope({ decisions: DECISIONS, changed: true }))
    await clearDiagnostics('sv-1', 9)
    assert.deepEqual(bodyOf(calls[0]!), { op: 'diagnostic.clear', sessionId: 'sv-1', expectedDecisionRevision: 9 })
  })
})

// ── ② 严格重新证明 ──────────────────────────────────────────────────────────

describe('C14 · 宿主的回答由共享解析器重新证明', () => {
  test('合法回答原样成为报告 + 决定状态（解析器算出的 counts 就是显示要用的那份）', async () => {
    stubFetch(() => envelope({ report: report(), decisions: DECISIONS }))
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.value.report.sessionId, 'sv-1')
    assert.equal(result.value.report.reportRevision, 'dr1-abc')
    assert.equal(result.value.report.counts.findings, 1)
    assert.deepEqual(result.value.decisions, DECISIONS)
  })

  test('别的会话的报告被拒绝（切会话/串会话防线），原因保留在 message 里', async () => {
    stubFetch(() => envelope({ report: report({ sessionId: 'sv-OTHER' }), decisions: DECISIONS }))
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.diagnosticCorrupt)
    assert.match(result.message, /sv-OTHER/, '必须说出是哪个会话，不许压成一句话')
  })

  test('新宿主字段 overriddenKeys / turnOpen 通过严格解析并可被消费', async () => {
    stubFetch(() => envelope({
      report: report(),
      decisions: DECISIONS,
      overriddenKeys: ['event:sv-1:7:user/message'],
      turnOpen: false,
    }))
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.value.overriddenKeys, ['event:sv-1:7:user/message'])
    assert.equal(result.value.turnOpen, false)
  })

  test('老宿主省略新字段：保持缺失（不猜成空列表、不伪造 turnOpen），解析仍成功', async () => {
    stubFetch(() => envelope({ report: report(), decisions: DECISIONS }))
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal('overriddenKeys' in result.value, false)
    assert.equal('turnOpen' in result.value, false)
    assert.equal(result.value.report.turnOpen, false)
  })

  test('新字段形状非法（类型/元素/重复/与报告矛盾）被拒绝为字段级错误，带明确 code 与原因', async () => {
    const badValues: Record<string, unknown>[] = [
      { overriddenKeys: 'event:sv-1:7:user/message' },
      { overriddenKeys: null },
      { overriddenKeys: [1] },
      { overriddenKeys: [''] },
      { overriddenKeys: ['event:sv-1:7:user/message', 'event:sv-1:7:user/message'] },
      { turnOpen: 'yes' },
      { turnOpen: 1 },
      { turnOpen: null },
      { turnOpen: true },
    ]
    for (const extra of badValues) {
      stubFetch(() => envelope({ report: report(), decisions: DECISIONS, ...extra }))
      const result = await readDiagnostics('sv-1')
      assert.equal(result.ok, false, JSON.stringify(extra))
      if (result.ok) continue
      assert.equal(result.code, REDLINE_ERROR.diagnosticReadInvalid, '新字段形状失败不是决定文件损坏')
      assert.equal(isRedlineErrorCode(result.code), true, '新码必须纳入共享错误码表')
      assert.notEqual(result.code, REDLINE_ERROR.diagnosticCorrupt)
      assert.match(result.message, /read-(overridden|turn)/, `明确 code: ${result.message}`)
      assert.match(result.message, /(not an array|not a non-empty string|duplicate overridden key|not a boolean|contradicts)/,
        `字段级原因必须可见: ${result.message}`)
    }
  })

  test('报告/决定本身损坏仍走 diagnosticCorrupt（既有语义不回归）', async () => {
    stubFetch(() => envelope({ report: report({ schemaVersion: 99 }), decisions: DECISIONS }))
    const badReport = await readDiagnostics('sv-1')
    assert.equal(badReport.ok, false)
    if (!badReport.ok) {
      assert.equal(badReport.code, REDLINE_ERROR.diagnosticCorrupt)
      assert.match(badReport.message, /report-schema/)
    }

    stubFetch(() => envelope({
      report: report(),
      decisions: {
        revision: 1,
        stale: false,
        entries: [
          { key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' },
          { key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' },
        ],
      },
    }))
    const badDecisions = await readDiagnostics('sv-1')
    assert.equal(badDecisions.ok, false)
    if (!badDecisions.ok) {
      assert.equal(badDecisions.code, REDLINE_ERROR.diagnosticCorrupt)
      assert.match(badDecisions.message, /duplicate/)
    }
  })

  test('未知 schema / 坏决定状态都是值，不是异常', async () => {
    stubFetch(() => envelope({ report: report({ schemaVersion: 99 }), decisions: DECISIONS }))
    const bad = await readDiagnostics('sv-1')
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.message, /report-schema/)

    stubFetch(() => envelope({ report: report(), decisions: { revision: 1, stale: false, entries: [{ key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' }, { key: 'k', action: 'keep', findingId: 'F-1', ruleId: 'D02', reason: '', decidedAt: '' }] } }))
    const dup = await readDiagnostics('sv-1')
    assert.equal(dup.ok, false)
    if (!dup.ok) assert.match(dup.message, /duplicate/)

    stubFetch(() => envelope({ decisions: DECISIONS, changed: true }))
    calls.length = 0
    const goodMutation = await decideDiagnostic('sv-1', {
      reportRevision: 'r', expectedDecisionRevision: 0, action: 'clear', findingId: 'F-1',
    })
    assert.equal(goodMutation.ok, true)
    if (goodMutation.ok) assert.equal(goodMutation.value.changed, true)

    // 形状不对的 mutation 回答（缺 changed / 缺 decisions）同样是**值**，不是异常。
    for (const bad of [{ decisions: DECISIONS }, { changed: true }, { changed: 1, decisions: DECISIONS }]) {
      stubFetch(() => envelope(bad))
      const result = await clearDiagnostics('sv-1', 0)
      assert.equal(result.ok, false, JSON.stringify(bad))
      if (!result.ok) assert.equal(result.code, REDLINE_ERROR.diagnosticCorrupt)
    }
  })
})

// ── ③ 失败是值，细节可见 ────────────────────────────────────────────────────

describe('C14 · 失败细节不被折叠', () => {
  test('宿主拒绝码与 wire 文案原样透出（conflict / changed / incomplete / not-live）', async () => {
    for (const code of [REDLINE_ERROR.diagnosticConflict, REDLINE_ERROR.diagnosticChanged, REDLINE_ERROR.diagnosticIncomplete, REDLINE_ERROR.notLive]) {
      stubFetch(() => failure(code, `wire: ${code}`))
      const result = await decideDiagnostic('sv-1', {
        reportRevision: 'r', expectedDecisionRevision: 1, action: 'trim', findingId: 'F-1',
      })
      assert.equal(result.ok, false)
      if (result.ok) continue
      assert.equal(result.code, code)
      assert.match(result.message, new RegExp(code.replace('/', '\\/')))
    }
  })

  test('传输层失败带 HTTP 状态与原因，不是一个空码', async () => {
    stubFetch(() => new Response('boom', { status: 500 }))
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.code, REDLINE_ERROR.transport)
    assert.match(result.message, /500/)
  })

  test('fetch 直接失败也带原始信息', async () => {
    stubFetch(() => { throw new Error('offline-42') })
    const result = await readDiagnostics('sv-1')
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.message, /offline-42/)
  })
})

// ── ④ 纯函数：排序 / 分页 / 门禁 / 身份 ──────────────────────────────────────

describe('C14 · 发现排序与分页（卡片首屏最多 20 组）', () => {
  test('high → notice → info，同级按规则 ID，同级同规则保持 surface 顺序', () => {
    const input: DiagnosticFinding[] = [
      finding({ id: 'i2', ruleId: 'D07', severity: 'info' }),
      finding({ id: 'h2', ruleId: 'D06', severity: 'high' }),
      finding({ id: 'n2', ruleId: 'D03', severity: 'notice' }),
      finding({ id: 'h1', ruleId: 'D01', severity: 'high' }),
      finding({ id: 'n1', ruleId: 'D02', severity: 'notice' }),
      finding({ id: 'h3', ruleId: 'D06', severity: 'high' }),
    ]
    assert.deepEqual(sortDiagnosticFindings(input).map(f => f.id), ['h1', 'h2', 'h3', 'n1', 'n2', 'i2'])
    assert.deepEqual(input.map(f => f.id), ['i2', 'h2', 'n2', 'h1', 'n1', 'h3'], '不许改传入数组')
  })

  test('25 组只显示 20 组，「显示更多」后才全给（一个 finding 都不丢）', () => {
    const many = Array.from({ length: 25 }, (_, i) => finding({ id: `F-${String(i)}`, ruleId: 'D02' }))
    const first = diagnosticFindingsPage(many, false)
    assert.equal(first.visible.length, DIAGNOSTIC_FINDINGS_PAGE)
    assert.equal(first.hidden, 5)
    const all = diagnosticFindingsPage(many, true)
    assert.equal(all.visible.length, 25)
    assert.equal(all.hidden, 0)
  })

  test('20 组以内不分页', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => finding({ id: `F-${String(i)}` }))
    assert.deepEqual(diagnosticFindingsPage(twenty, false), { visible: twenty, hidden: 0 })
  })
})

describe('C14 · 决定门禁（incomplete 禁裁剪 / stale 不生效 / 轮次与 live 门禁）', () => {
  test('完整、非 stale、live 且轮次已闭合：三种决定 + 撤销都允许', () => {
    const gate = diagnosticGateOf(report(), EMPTY_DECISIONS)
    assert.deepEqual([...gate.allow].sort(), ['clear', 'dismiss', 'keep', 'trim'])
    assert.equal(gate.blockedReason, null)
  })

  test('coverage 不完整：禁止新的 trim，但仍可保留/忽略/撤销（理由可显示）', () => {
    // ⚠️ 生产夹具：宿主的 `readOnly` 是"轮次/存活/覆盖"三件事的并集，所以一份
    //    覆盖不完整的报告 **readOnly 也是 true**。如果先判 readOnly，就会把原因说错成
    //    "会话运行中或未加载"，还会把宿主明明允许的 keep/dismiss 一起禁掉。
    const incomplete = report({
      incomplete: true,
      readOnly: true,
      coverage: {
        checkedEvents: 3, uncheckedEvents: 40, complete: false, textBytesChecked: 1,
        limits: { maxEvents: 2000, maxTextBytes: 4 * 1024 * 1024 }, unknownReasons: ['event-limit-exceeded'],
      },
    })
    const gate = diagnosticGateOf(incomplete, EMPTY_DECISIONS)
    assert.deepEqual([...gate.allow].sort(), ['clear', 'dismiss', 'keep'])
    assert.equal(gate.blockedReason, 'incomplete', '原因是覆盖，不是"只读"')
    assert.equal(gate.kind, 'soft', '不完整是"这次不能裁剪"，不是"现在什么都不许做"')
  })

  test('硬门禁与软分流必须分得开（用户要知道"等一会儿能不能做"）', () => {
    // 硬：现在什么都不许写（与这一条无关）
    assert.equal(diagnosticGateOf(report({ turnOpen: true }), EMPTY_DECISIONS).kind, 'hard')
    assert.equal(diagnosticGateOf(report({ live: false }), EMPTY_DECISIONS).kind, 'hard')
    assert.equal(diagnosticGateOf(report({ turnKnown: false }), EMPTY_DECISIONS).kind, 'hard')
    assert.equal(diagnosticGateOf(report({ readOnly: true }), EMPTY_DECISIONS).kind, 'hard')
    assert.deepEqual(diagnosticGateOf(report({ turnOpen: true }), EMPTY_DECISIONS).allow, [], '硬门禁一个动作都不放')
    // 软：这次不能这么做，但别的动作还在
    assert.equal(diagnosticGateOf(report({ incomplete: true, readOnly: true }), EMPTY_DECISIONS).kind, 'soft')
    assert.equal(
      diagnosticGateOf(report(), { ...EMPTY_DECISIONS, stale: true, revision: 3 }).kind,
      'soft',
    )
    assert.deepEqual(diagnosticGateOf(report(), { ...EMPTY_DECISIONS, stale: true, revision: 3 }).allow, ['clear'])
  })

  test('轮次门禁来自 diagnostic.read 的 turnOpen（顶层优先；缺省回退报告字段），不再接收独立 TurnState', () => {
    assert.equal(diagnosticGateOf(report(), EMPTY_DECISIONS, true).blockedReason, 'turn-open')
    assert.equal(diagnosticGateOf(report(), EMPTY_DECISIONS, true).kind, 'hard')
    assert.equal(diagnosticGateOf(report({ turnOpen: true }), EMPTY_DECISIONS).blockedReason, 'turn-open')
    assert.equal(diagnosticGateOf(report(), EMPTY_DECISIONS, false).blockedReason, null)
  })

  test('stale 决定不生效：trim/keep/dismiss 全禁，只允许清除（旧报告按钮必须没有）', () => {
    const gate = diagnosticGateOf(report(), { revision: 4, stale: true, entries: [], counts: { trim: 1, keep: 0, dismiss: 0 } })
    assert.deepEqual([...gate.allow], ['clear'])
    assert.equal(gate.blockedReason, 'stale')
  })

  test('运行中 / 不在本进程 / 还没跑过：禁止一切写入并给出理由', () => {
    assert.equal(diagnosticGateOf(report({ turnOpen: true }), EMPTY_DECISIONS).blockedReason, 'turn-open')
    assert.deepEqual(diagnosticGateOf(report({ turnOpen: true }), EMPTY_DECISIONS).allow, [])
    assert.equal(diagnosticGateOf(report({ live: false }), EMPTY_DECISIONS).blockedReason, 'not-live')
    assert.equal(diagnosticGateOf(report({ turnKnown: false }), EMPTY_DECISIONS).blockedReason, 'not-live')
    assert.equal(diagnosticGateOf(null, null).blockedReason, 'no-report')
    assert.deepEqual(diagnosticGateOf(null, null).allow, [])
  })
})

describe('C14 · 来源身份的字符串形式（定位/按身份读全文要它）', () => {
  test('event 身份解出 seq 与 type（type 里的冒号也不截断）', () => {
    assert.deepEqual(diagnosticEventSeqOf('event:sv-1:42:user/message'), { seq: 42, type: 'user/message' })
    assert.deepEqual(diagnosticEventSeqOf('event:sv:1:tool/result:extra'), { seq: 1, type: 'tool/result:extra' })
  })

  test('request-material 与非事件形状读不出 seq（如实返回 null，不猜一个位置）', () => {
    assert.equal(diagnosticEventSeqOf('request-material:sv:req:epoch:system:block'), null)
    assert.equal(diagnosticEventSeqOf('event:sv:not-a-number:x'), null)
    assert.equal(diagnosticEventSeqOf('garbage'), null)
  })
})

describe('C14 · 视图状态判定', () => {
  const decisions = { revision: 0, stale: false, entries: [], counts: { trim: 0, keep: 0, dismiss: 0 } }
  test('完整且有发现 = ready；无发现 = empty（不是"健康"）', () => {
    assert.equal(diagnosticsStatusOf({ report: report(), decisions }), 'ready')
    assert.equal(diagnosticsStatusOf({
      report: report({ findings: [], counts: { entries: 0, findings: 0, high: 0, notice: 0, info: 0, blockers: 0 } }),
      decisions,
    }), 'empty')
  })

  test('不完整优先于 empty/stale；stale 覆盖 ready', () => {
    assert.equal(diagnosticsStatusOf({
      report: report({ incomplete: true, coverage: { checkedEvents: 0, uncheckedEvents: 5, complete: false, textBytesChecked: 0, limits: { maxEvents: 2000, maxTextBytes: 4 * 1024 * 1024 }, unknownReasons: ['event-limit-exceeded'] } }),
      decisions,
    }), 'incomplete')
    assert.equal(diagnosticsStatusOf({ report: report(), decisions: { ...decisions, stale: true } }), 'stale')
    assert.equal(diagnosticsStatusOf({
      report: report({ findings: [], counts: { entries: 0, findings: 0, high: 0, notice: 0, info: 0, blockers: 0 } }),
      decisions: { ...decisions, stale: true },
    }), 'stale', 'stale 决定比"没有发现"更需要人看见')
  })
})

// ── ⑤ 无轮询 ────────────────────────────────────────────────────────────────

describe('C14 · 没有轮询、没有后台循环', () => {
  test('传输/状态模块里没有任何定时器', () => {
    const source = readFileSync(join(process.cwd(), 'src/client/redlineDiagnostics.ts'), 'utf8')
    assert.equal(/\bsetInterval\b/.test(source), false, '体检不许轮询')
    assert.equal(/\bsetTimeout\b/.test(source), false, '体检不许用定时器重试')
    const channel = readFileSync(join(process.cwd(), 'src/client/redlineChannel.ts'), 'utf8')
    assert.equal(/\bsetInterval\b/.test(channel), false)
  })
})

describe('WP1 · 诊断模块与旧面板/草稿表零依赖（源码守卫）', () => {
  const panelModules = ['contextView', 'browser', 'redlineDrafts', 'childCard']

  test('诊断 Hook 与组件不 import contextView / browser / redlineDrafts / childCard（含 type import）', () => {
    for (const rel of ['src/client/redlineDiagnostics.ts', 'src/client/components/diagnostics.tsx']) {
      const source = readFileSync(join(process.cwd(), rel), 'utf8')
      const specifiers = [...source.matchAll(/(?:import|export)\s+(?:type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g)]
        .map(match => match[1] ?? match[2] ?? match[3] ?? '')
      assert.ok(specifiers.length > 0, `${rel} has imports`)
      for (const specifier of specifiers) {
        for (const panel of panelModules) {
          assert.equal(specifier.toLowerCase().includes(panel.toLowerCase()), false,
            `${rel} 不得依赖旧面板模块 ${panel}（发现 ${specifier}）`)
        }
      }
    }
    const css = readFileSync(join(process.cwd(), 'src/client/styles/diagnostics.css'), 'utf8')
    const imports = [...css.matchAll(/@import\s+[^;]*['"]([^'"]+)['"]/g)].map(match => match[1] ?? '')
    for (const specifier of imports) {
      for (const panel of panelModules) {
        assert.equal(specifier.toLowerCase().includes(panel.toLowerCase()), false,
          `diagnostics.css 不得依赖旧面板样式 ${panel}（发现 ${specifier}）`)
      }
    }
  })

  test('诊断 Hook/组件不再持有草稿表与独立 turnState 门禁', () => {
    const hook = readFileSync(join(process.cwd(), 'src/client/redlineDiagnostics.ts'), 'utf8')
    for (const banned of ['DraftTable', 'LocalEdit', 'useRedlineDrafts', 'readTurnState', 'diagnosticTrimOverriddenByEdit', 'TurnState']) {
      assert.equal(hook.includes(banned), false, `redlineDiagnostics.ts 不得再出现 ${banned}`)
    }
    const component = readFileSync(join(process.cwd(), 'src/client/components/diagnostics.tsx'), 'utf8')
    for (const banned of ['DraftTable', 'useRedlineDrafts', 'readTurnState', 'diagnosticTrimOverriddenByEdit', 'drafts']) {
      assert.equal(new RegExp(`\\b${banned}\\b`).test(component), false, `diagnostics.tsx 不得再出现 ${banned}`)
    }
  })
})

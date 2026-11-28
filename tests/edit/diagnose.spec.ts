/**
 * C05/C06 — 纯诊断器的口径层（`docs/19` §4/§5，`docs/20` C05+C06）。
 *
 * 这一层必须一直是**行为断言**：它描述"什么样的输入产出什么样的发现"，而不是实现细节。
 * 三条口径各有专门反例：
 *   · unknown ≠ 0：缺测量保持 `null`，绝不折算成 0，也绝不写成"健康"；
 *   · 大块/重复只是候选整理理由：给定位与证据，不预选去留，不给一键批量；
 *   · 覆盖不完整或身份不可核验 ⟹ 禁用裁剪（报告 incomplete + readOnly）。
 *
 * D01–D07 的阈值是冻结合同（`docs/19` §5）：8192、0.8、0.95、0.5 一个都不许改。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  DIAGNOSTIC_UNKNOWN,
  diagnosticFingerprint,
  diagnosticSourceKeyOf,
  parseDiagnosticReport,
  type DiagnosticCoverage,
  type DiagnosticEntry,
  type DiagnosticFinding,
  type DiagnosticInput,
  type DiagnosticMeasurement,
  type DiagnosticReport,
  type DiagnosticRuleId,
} from '../../src/shared/redline-diagnostics'
import { diagnose } from '../../src/redline/diagnose'
import { manifestKeyOf, stableFingerprint } from '../../src/redline/manifest'

const SESSION = 'session-diagnose-c05'

function coverage(over: Partial<DiagnosticCoverage> = {}): DiagnosticCoverage {
  return {
    checkedEvents: 3,
    uncheckedEvents: 0,
    complete: true,
    textBytesChecked: 120,
    limits: { maxEvents: 2000, maxTextBytes: 4 * 1024 * 1024 },
    unknownReasons: [],
    ...over,
  }
}

function measurement(over: Partial<DiagnosticMeasurement> & { readonly id: string }): DiagnosticMeasurement {
  return {
    value: 0,
    unit: 'tokens',
    source: 'contextPressure',
    estimated: false,
    asOfSeq: 10,
    ...over,
  }
}

/** 一条可迁移的 inject user-message（缺省没有任何"大块/重复/媒体"信号）。 */
function eventEntry(over: Partial<DiagnosticEntry> & { readonly seq: number }): DiagnosticEntry {
  const { seq, ...rest } = over
  const type = rest.type ?? 'user/message'
  const sourceKey = { kind: 'event', sourceSessionId: SESSION, seq, type } as const
  return {
    key: diagnosticSourceKeyOf(sourceKey),
    sourceKey,
    type,
    sourceRole: 'inject',
    order: seq,
    sourceText: `body-${seq}`,
    text: `body-${seq}`,
    sourceReasoning: '',
    reasoning: '',
    isError: false,
    imageBlocks: 0,
    deleted: false,
    edited: false,
    migratable: true,
    producer: 'producer-a',
    hasRejectedMedia: false,
    unpairedTool: false,
    ...rest,
  }
}

function diagnoseInput(over: Partial<DiagnosticInput> = {}): DiagnosticInput {
  return {
    sessionId: SESSION,
    capturedThroughSeq: 10,
    surfaceFingerprint: 'fp-surface-1',
    draftRevision: 'd1-00000001',
    coverage: coverage(),
    measurements: [],
    entries: [],
    blockers: [],
    live: true,
    turnOpen: false,
    ...over,
  }
}

function rulesOf(report: DiagnosticReport, ruleId: DiagnosticRuleId): DiagnosticFinding[] {
  return report.findings.filter(finding => finding.ruleId === ruleId)
}

function codesOf(finding: DiagnosticFinding): string[] {
  return finding.evidence.map(item => item.code)
}

function evidenceValue(finding: DiagnosticFinding, code: string): string | number | boolean | null | undefined {
  return finding.evidence.find(item => item.code === code)?.value
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

const occupancyOf = (value: number | null, over: Partial<DiagnosticMeasurement> = {}): DiagnosticMeasurement =>
  measurement({ id: 'context-occupancy', value, ...over })
const windowOf = (value: number | null, over: Partial<DiagnosticMeasurement> = {}): DiagnosticMeasurement =>
  measurement({ id: 'context-window', value, ...over })

describe('D01 容量比例：同口径才相除，缺数据不冒充 0', () => {
  test('80% 给 notice；79.9% 不给任何比例发现', () => {
    const notice = diagnose(diagnoseInput({ measurements: [occupancyOf(800), windowOf(1000)] }))
    assert.equal(rulesOf(notice, 'D01').length, 1)
    assert.equal(rulesOf(notice, 'D01')[0]?.severity, 'notice')

    const below = diagnose(diagnoseInput({ measurements: [occupancyOf(799), windowOf(1000)] }))
    assert.equal(rulesOf(below, 'D01').length, 0)
  })

  test('95% 给 high；94.9% 只给 notice', () => {
    const high = diagnose(diagnoseInput({ measurements: [occupancyOf(950), windowOf(1000)] }))
    assert.equal(rulesOf(high, 'D01')[0]?.severity, 'high')

    const notice = diagnose(diagnoseInput({ measurements: [occupancyOf(949), windowOf(1000)] }))
    assert.equal(rulesOf(notice, 'D01')[0]?.severity, 'notice')
  })

  test('窗口为 0 时不相除：窗口事实进 D07，比例不出现', () => {
    const report = diagnose(diagnoseInput({ measurements: [occupancyOf(30), windowOf(0)] }))

    assert.equal(rulesOf(report, 'D01').length, 0)
    const unknown = rulesOf(report, 'D07')
    assert.ok(unknown.some(finding => evidenceValue(finding, 'windowNotPositive') === 0), '窗口为 0 必须显式说明')
  })

  test('占用或窗口未知（null）不折算成 0', () => {
    const report = diagnose(diagnoseInput({ measurements: [occupancyOf(null), windowOf(1000)] }))

    assert.equal(rulesOf(report, 'D01').length, 0)
    assert.equal(report.measurements.find(item => item.id === 'context-occupancy')?.value, null)
    assert.ok(rulesOf(report, 'D07').length > 0, '缺测量必须显式报未知')
  })

  test('不同口径（单位不同、快照不同）不相除', () => {
    const unitMismatch = diagnose(diagnoseInput({
      measurements: [occupancyOf(900), windowOf(1000, { unit: 'bytes' })],
    }))
    assert.equal(rulesOf(unitMismatch, 'D01').length, 0)
    assert.ok(rulesOf(unitMismatch, 'D07').some(finding => evidenceValue(finding, 'measurementBasisMismatch') !== undefined))

    const sliceMismatch = diagnose(diagnoseInput({
      measurements: [occupancyOf(900, { asOfSeq: 10 }), windowOf(1000, { asOfSeq: 11 })],
    }))
    assert.equal(rulesOf(sliceMismatch, 'D01').length, 0)
    assert.ok(rulesOf(sliceMismatch, 'D07').some(finding => evidenceValue(finding, 'measurementBasisMismatch') !== undefined))
  })

  // 2026-10-17 对抗式审查 D3：D01 曾经只看单位不只看来源，于是"计量服务的占用 ÷ 别处来的窗口"
  // 也能算出一个比例（同一份数据里的两个不同切面相除）。`docs/19` §4.2 明确禁止这件事。
  test('不同来源的占用与窗口不相除（不把两个切面拼成比例）', () => {
    const sourceMismatch = diagnose(diagnoseInput({
      measurements: [
        occupancyOf(900, { source: 'tokenMeter', asOfSeq: 11 }),
        windowOf(1000, { source: 'modelInfo', asOfSeq: 11 }),
      ],
    }))
    assert.equal(rulesOf(sourceMismatch, 'D01').length, 0)
    assert.ok(rulesOf(sourceMismatch, 'D07').some(finding => evidenceValue(finding, 'measurementBasisMismatch') !== undefined))
  })

  test('一边有快照、另一边没有也不相除', () => {
    const halfKnown = diagnose(diagnoseInput({
      measurements: [occupancyOf(900, { asOfSeq: null }), windowOf(1000, { asOfSeq: 11 })],
    }))
    assert.equal(rulesOf(halfKnown, 'D01').length, 0)
    assert.ok(rulesOf(halfKnown, 'D07').some(finding => evidenceValue(finding, 'measurementBasisMismatch') !== undefined))
  })

  test('容量发现不可裁剪：全局身份 + 非空全局证据 + actions 不含 trim', () => {
    const finding = rulesOf(diagnose(diagnoseInput({ measurements: [occupancyOf(900), windowOf(1000)] })), 'D01')[0]
    assert.ok(finding)
    assert.deepEqual(finding.sourceKeys, [], '容量是全局事实，不是某一条正文')
    assert.ok(finding.evidence.length > 0, '全局发现必须有全局证据')
    assert.equal(finding.actions.includes('trim'), false)
    assert.deepEqual(finding.actions, ['dismiss'])
  })
})

describe('D02 大块文本：>8192 码点只是提示，不是无用判定', () => {
  test('8192 码点不触发；8193 触发', () => {
    const at = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: 'a'.repeat(8192) })] }))
    assert.equal(rulesOf(at, 'D02').length, 0, '8192 不触发')

    const over = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: 'a'.repeat(8193) })] }))
    assert.equal(rulesOf(over, 'D02').length, 1)
    assert.equal(rulesOf(over, 'D02')[0]?.severity, 'notice')
    assert.equal(evidenceValue(rulesOf(over, 'D02')[0] as DiagnosticFinding, 'codepoints'), 8193)
  })

  test('emoji 按 Unicode 码点计数，不按 UTF-16 单元', () => {
    const at = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: '😀'.repeat(8192) })] }))
    assert.equal((('😀'.repeat(8192)).length), 16384, '前提：UTF-16 单元是码点的两倍')
    assert.equal(rulesOf(at, 'D02').length, 0, '8192 个 emoji 仍然只是 8192 个码点')

    const over = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: '😀'.repeat(8193) })] }))
    assert.equal(rulesOf(over, 'D02').length, 1)
  })

  test('有效正文与 reasoning 合并计数', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: 'a'.repeat(4000), reasoning: 'b'.repeat(4193) })],
    }))
    assert.equal(rulesOf(report, 'D02').length, 1)
    assert.equal(evidenceValue(rulesOf(report, 'D02')[0] as DiagnosticFinding, 'reasoningCodepoints'), 4193)
  })

  test('已删除与不可迁移的条目不参与', () => {
    const deleted = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: 'a'.repeat(9000), deleted: true })] }))
    assert.equal(rulesOf(deleted, 'D02').length, 0)

    const notMigratable = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: 'a'.repeat(9000), migratable: false })] }))
    assert.equal(rulesOf(notMigratable, 'D02').length, 0)
  })

  test('大块允许逐条裁剪：给出定位身份、码点证据，且不预选任何条目', () => {
    const entry = eventEntry({ seq: 4, text: 'a'.repeat(8193) })
    const finding = rulesOf(diagnose(diagnoseInput({ entries: [entry] })), 'D02')[0]
    assert.ok(finding)
    assert.deepEqual(finding.sourceKeys, [entry.key])
    assert.ok(finding.actions.includes('trim'), '逐条"本次不迁移"是用户可选动作')
    assert.ok(finding.actions.includes('keep'))
    assert.ok(finding.actions.includes('dismiss'))
    assert.ok(codesOf(finding).includes('codepoints'))
    assert.equal(evidenceValue(finding, 'threshold'), 8192)
  })
})

describe('D04 工具结果占比：同口径且完整才算，缺数据是未知', () => {
  const toolShare = (tool: number | null, total: number | null, over: Partial<DiagnosticMeasurement> = {}) => [
    measurement({ id: 'tool-result-tokens', value: tool, ...over }),
    measurement({ id: 'surface-total-tokens', value: total, ...over }),
  ]

  test('≥50% 给 info；49.9% 不给', () => {
    const at = diagnose(diagnoseInput({ measurements: toolShare(500, 1000) }))
    assert.equal(rulesOf(at, 'D04').length, 1)
    assert.equal(rulesOf(at, 'D04')[0]?.severity, 'info')

    const below = diagnose(diagnoseInput({ measurements: toolShare(499, 1000) }))
    assert.equal(rulesOf(below, 'D04').length, 0)
  })

  test('口径不同（来源、单位、快照）不相除', () => {
    for (const measurements of [
      [measurement({ id: 'tool-result-tokens', value: 900, source: 'tokenMeter' }), measurement({ id: 'surface-total-tokens', value: 1000, source: 'contextPressure' })],
      [measurement({ id: 'tool-result-tokens', value: 900 }), measurement({ id: 'surface-total-tokens', value: 1000, unit: 'bytes' })],
      [measurement({ id: 'tool-result-tokens', value: 900, asOfSeq: 10 }), measurement({ id: 'surface-total-tokens', value: 1000, asOfSeq: 11 })],
    ]) {
      const report = diagnose(diagnoseInput({ measurements }))
      assert.equal(rulesOf(report, 'D04').length, 0)
      assert.ok(rulesOf(report, 'D07').some(finding => evidenceValue(finding, 'measurementBasisMismatch') !== undefined))
    }
  })

  test('total=0 是 unknown，不是 0%', () => {
    const report = diagnose(diagnoseInput({ measurements: toolShare(0, 0) }))
    assert.equal(rulesOf(report, 'D04').length, 0)
    assert.ok(rulesOf(report, 'D07').some(finding => evidenceValue(finding, 'totalNotPositive') === 0))
  })

  test('缺测量 → 两个 id 都点名，不自行估值补齐', () => {
    const report = diagnose(diagnoseInput({ measurements: [] }))
    assert.equal(rulesOf(report, 'D04').length, 0)
    const missing = rulesOf(report, 'D07').find(finding => evidenceValue(finding, 'missingMeasurements') !== undefined)
    assert.ok(missing)
    const named = String(evidenceValue(missing, 'missingMeasurements'))
    assert.ok(named.includes('tool-result-tokens'))
    assert.ok(named.includes('surface-total-tokens'))
  })

  test('估算值不算可靠口径', () => {
    const report = diagnose(diagnoseInput({ measurements: toolShare(900, 1000, { estimated: true }) }))
    assert.equal(rulesOf(report, 'D04').length, 0)
    assert.ok(rulesOf(report, 'D07').some(finding => evidenceValue(finding, 'measurementEstimated') !== undefined))
  })

  test('覆盖不完整时不给占比', () => {
    const report = diagnose(diagnoseInput({
      coverage: coverage({ complete: false, unknownReasons: [DIAGNOSTIC_UNKNOWN.eventLimitExceeded] }),
      measurements: toolShare(900, 1000),
    }))
    assert.equal(rulesOf(report, 'D04').length, 0)
  })

  test('占比只读：actions 不含 trim', () => {
    const finding = rulesOf(diagnose(diagnoseInput({ measurements: toolShare(900, 1000) })), 'D04')[0]
    assert.ok(finding)
    assert.equal(finding.actions.includes('trim'), false)
    assert.deepEqual(finding.sourceKeys, [])
    assert.ok(finding.evidence.length > 0)
  })
})

describe('D07 未知与覆盖：缺数据不是零，也不是健康', () => {
  test('没有任何测量时只报未知，不编 0', () => {
    const report = diagnose(diagnoseInput({ measurements: [] }))
    assert.equal(rulesOf(report, 'D01').length, 0)
    assert.equal(rulesOf(report, 'D04').length, 0)
    const unknown = rulesOf(report, 'D07')
    assert.ok(unknown.length > 0)
    for (const finding of unknown) assert.equal(finding.severity, 'info')
  })

  test('覆盖超限与身份原因逐个显式出现，报告 incomplete 且只读', () => {
    const reasons = [DIAGNOSTIC_UNKNOWN.eventLimitExceeded, DIAGNOSTIC_UNKNOWN.textLimitExceeded]
    const report = diagnose(diagnoseInput({
      coverage: coverage({ complete: false, uncheckedEvents: 12, unknownReasons: reasons }),
    }))

    const named = rulesOf(report, 'D07')
      .map(finding => evidenceValue(finding, 'unknownReason'))
      .filter(value => typeof value === 'string')
    for (const reason of reasons) assert.ok(named.includes(reason), `必须点名 ${reason}`)
    assert.equal(report.incomplete, true)
    assert.equal(report.readOnly, true)
  })

  test('每个发现要么有身份要么有全局证据（不许空身份空证据）', () => {
    const report = diagnose(diagnoseInput({
      measurements: [occupancyOf(900), windowOf(1000)],
      entries: [eventEntry({ seq: 1, text: 'a'.repeat(8193) }), eventEntry({ seq: 2, hasRejectedMedia: true })],
    }))
    assert.ok(report.findings.length > 0)
    for (const finding of report.findings) {
      if (finding.sourceKeys.length === 0) {
        assert.ok(finding.evidence.length > 0, `${finding.id} 是全局发现但没有全局证据`)
      }
    }
  })

  test('报告能通过冻结层的严格解析（且串会话被拒）', () => {
    const report = diagnose(diagnoseInput({
      measurements: [occupancyOf(900), windowOf(1000)],
      entries: [eventEntry({ seq: 1, text: 'a'.repeat(8193) })],
    }))
    assert.equal(parseDiagnosticReport(report).ok, true)
    assert.equal(parseDiagnosticReport(report, SESSION).ok, true)
    assert.equal(parseDiagnosticReport(report, 'another-session').ok, false)
  })

  test('确定性：同一输入两次深相等；深冻结的输入不被修改', () => {
    const input = deepFreeze(diagnoseInput({
      measurements: [occupancyOf(900), windowOf(1000)],
      entries: [
        eventEntry({ seq: 1, text: 'a'.repeat(8193) }),
        eventEntry({ seq: 2, imageBlocks: 2, hasRejectedMedia: true }),
      ],
    }))
    const before = JSON.stringify(input)
    const first = diagnose(input)
    const second = diagnose(input)

    assert.deepEqual(first, second)
    assert.equal(JSON.stringify(input), before, '诊断器不得改动传入对象')
    assert.equal(Object.isFrozen(input.entries), true)
  })

  test('排序：high→notice→info，再规则 ID，再 surface 顺序', () => {
    const report = diagnose(diagnoseInput({
      entries: [
        eventEntry({ seq: 7, text: 'b'.repeat(8193) }),
        eventEntry({ seq: 3, hasRejectedMedia: true }),
        eventEntry({ seq: 4, imageBlocks: 1 }),
        eventEntry({ seq: 2, text: 'a'.repeat(8193) }),
      ],
    }))
    const order = report.findings.map(finding => `${finding.severity}:${finding.ruleId}`)
    const firstD06 = order.findIndex(value => value.startsWith('high'))
    const firstNotice = order.findIndex(value => value.startsWith('notice'))
    const firstInfo = order.findIndex(value => value.startsWith('info'))
    assert.ok(firstD06 < firstNotice && firstNotice < firstInfo, `严重级别必须单调：${order.join(' → ')}`)

    const large = rulesOf(report, 'D02')
    assert.equal(large.length, 2)
    assert.deepEqual(large.map(finding => finding.sourceKeys[0]), ['event:session-diagnose-c05:2:user/message', 'event:session-diagnose-c05:7:user/message'])
  })

  test('计数与报告自洽', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 3, hasRejectedMedia: true }), eventEntry({ seq: 4, imageBlocks: 1 }), eventEntry({ seq: 8 })],
      measurements: [occupancyOf(950), windowOf(1000)],
    }))
    assert.equal(report.counts.entries, 3)
    assert.equal(report.counts.findings, report.findings.length)
    assert.equal(report.counts.high, report.findings.filter(finding => finding.severity === 'high').length)
    assert.equal(report.counts.notice, report.findings.filter(finding => finding.severity === 'notice').length)
    assert.equal(report.counts.info, report.findings.filter(finding => finding.severity === 'info').length)
    assert.equal(report.counts.blockers, report.migrationBlockers.length)
    assert.equal(report.schemaVersion, 1)
    assert.equal(report.sessionId, SESSION)
    assert.match(report.reportRevision, /^dr1-[0-9a-f]{64}$/)
  })

  test('与 manifest 的指纹/身份口径逐字一致（客户端不许各写一份）', () => {
    for (const text of ['', 'a', '中文😀', 'x'.repeat(1000), '\u0000\u0000']) {
      assert.equal(diagnosticFingerprint(text), stableFingerprint(text), JSON.stringify(text))
    }
    const event = { kind: 'event', sourceSessionId: SESSION, seq: 7, type: 'user/message' } as const
    assert.equal(diagnosticSourceKeyOf(event), manifestKeyOf(event))
    const material = {
      kind: 'request-material',
      sourceSessionId: SESSION,
      requestIdentity: 'req-1',
      headerEpochIdentity: 'epoch-1',
      section: 'injection',
      blockIdentity: 'block-1',
    } as const
    assert.equal(diagnosticSourceKeyOf(material), manifestKeyOf(material))
  })
})

// ── C06 ──────────────────────────────────────────────────────────────────────

/** 与 `src/redline/diagnose.ts` 的桶哈希同一算法：只为证明"碰撞桶仍做全文比较"。 */
function bucketHashOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
  }
  return hash >>> 0
}

/** 一个真实的 FNV-1a 32 位碰撞对（载荷 `producer-a|inject|user/message|<text>|`）。 */
const COLLISION_A = 'ex8j25c'
const COLLISION_B = 'etg3atcziho'

describe('D03 完全重复：≥2 条同 producer 的 inject/skill 纯文本才成组', () => {
  test('同正文、同 reasoning、同 producer、同角色成组，列出全部身份（surface 顺序）', () => {
    const report = diagnose(diagnoseInput({
      entries: [
        eventEntry({ seq: 9, text: 'same body', reasoning: 'same think' }),
        eventEntry({ seq: 2, text: 'same body', reasoning: 'same think' }),
        eventEntry({ seq: 5, text: 'same body', reasoning: 'same think' }),
      ],
    }))
    const groups = rulesOf(report, 'D03')
    assert.equal(groups.length, 1)
    const finding = groups[0] as DiagnosticFinding
    assert.equal(finding.severity, 'notice')
    assert.deepEqual(finding.sourceKeys, [
      `${SESSION}:2:user/message`,
      `${SESSION}:5:user/message`,
      `${SESSION}:9:user/message`,
    ].map(key => `event:${key}`))
    assert.equal(evidenceValue(finding, 'duplicateCount'), 3)
    assert.equal(evidenceValue(finding, 'producer'), 'producer-a')
    assert.ok(finding.evidence.length > 0)
  })

  test('单条不构成组', () => {
    const report = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 1, text: 'alone' })] }))
    assert.equal(rulesOf(report, 'D03').length, 0)
  })

  test('普通 user/assistant 角色不参加自动分组', () => {
    for (const sourceRole of ['user', 'assistant'] as const) {
      const report = diagnose(diagnoseInput({
        entries: [eventEntry({ seq: 1, sourceRole, producer: null }), eventEntry({ seq: 2, sourceRole, producer: null })],
      }))
      assert.equal(rulesOf(report, 'D03').length, 0, `${sourceRole} 不该被自动分组`)
    }
  })

  test('tool-result 技能（带 toolLink / 配对缺失）不参加', () => {
    const toolLink = { callId: 'call-1', name: 'bash', argsSummary: 'ls' }
    for (const over of [{ toolLink }, { unpairedTool: true }]) {
      const report = diagnose(diagnoseInput({
        entries: [eventEntry({ seq: 1, text: 'same', ...over }), eventEntry({ seq: 2, text: 'same', ...over })],
      }))
      assert.equal(rulesOf(report, 'D03').length, 0)
    }
  })

  test('图片/附件条目不参加自动分组', () => {
    for (const over of [{ imageBlocks: 1 }, { hasRejectedMedia: true }]) {
      const report = diagnose(diagnoseInput({
        entries: [eventEntry({ seq: 1, text: 'same', ...over }), eventEntry({ seq: 2, text: 'same', ...over })],
      }))
      assert.equal(rulesOf(report, 'D03').length, 0)
    }
  })

  test('producer 未知不参加分组，并显式报 D07 producer-unknown', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: 'same', producer: null }), eventEntry({ seq: 2, text: 'same', producer: null })],
    }))
    assert.equal(rulesOf(report, 'D03').length, 0)
    const unknown = rulesOf(report, 'D07').find(finding => finding.id === 'D07:producer-unknown')
    assert.ok(unknown, 'producer 未知影响重复检查，必须显式说明')
    assert.deepEqual(unknown.sourceKeys, [`event:${SESSION}:1:user/message`, `event:${SESSION}:2:user/message`])
  })

  test('角色 / producer / 空白 / reasoning / 来源形态不同都不合并', () => {
    const base = { text: 'same body', reasoning: '' }
    const cases: readonly (readonly [Partial<DiagnosticEntry>, Partial<DiagnosticEntry>])[] = [
      [{}, { sourceRole: 'skill' }],
      [{}, { producer: 'producer-b' }],
      [{}, { text: 'same body ' }],
      [{}, { reasoning: 'think' }],
      [{}, { type: 'assistant/message' }],
    ]
    for (const [left, right] of cases) {
      const report = diagnose(diagnoseInput({
        entries: [
          eventEntry({ seq: 1, ...base, ...left }),
          eventEntry({ seq: 2, ...base, ...right }),
        ],
      }))
      assert.equal(rulesOf(report, 'D03').length, 0, `不该合并：${JSON.stringify([left, right])}`)
    }
  })

  test('空文本不构成重复信号', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: '' }), eventEntry({ seq: 2, text: '' })],
    }))
    assert.equal(rulesOf(report, 'D03').length, 0)
  })

  test('已删除与不可迁移的条目不参与重复分组', () => {
    const deleted = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: 'same', deleted: true }), eventEntry({ seq: 2, text: 'same', deleted: true })],
    }))
    assert.equal(rulesOf(deleted, 'D03').length, 0)

    const notMigratable = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: 'same', migratable: false }), eventEntry({ seq: 2, text: 'same', migratable: false })],
    }))
    assert.equal(rulesOf(notMigratable, 'D03').length, 0)
  })

  test('桶哈希碰撞仍做全文比较：不因摘要相同就合并', () => {
    const prefix = 'producer-a\u0000inject\u0000user/message\u0000'
    const suffix = '\u0000'
    assert.notEqual(COLLISION_A, COLLISION_B)
    assert.equal(
      bucketHashOf(`${prefix}${COLLISION_A}${suffix}`),
      bucketHashOf(`${prefix}${COLLISION_B}${suffix}`),
      '前提：这两段正文的桶哈希真的相同',
    )

    const collided = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 1, text: COLLISION_A }), eventEntry({ seq: 2, text: COLLISION_B })],
    }))
    assert.equal(rulesOf(collided, 'D03').length, 0, '哈希只加速分组，相等必须看完整正文')

    const grouped = diagnose(diagnoseInput({
      entries: [
        eventEntry({ seq: 1, text: COLLISION_A }),
        eventEntry({ seq: 2, text: COLLISION_B }),
        eventEntry({ seq: 3, text: COLLISION_A }),
      ],
    }))
    const groups = rulesOf(grouped, 'D03')
    assert.equal(groups.length, 1, '碰撞桶里真正相同的两条仍要成组')
    assert.equal(groups[0]?.sourceKeys.length, 2)
  })
})

describe('D05 图片遗漏：报告事实，不裁剪图片', () => {
  test('有图片块 → notice + 遗漏数量 + 不给裁剪动作', () => {
    const entry = eventEntry({ seq: 3, imageBlocks: 2, text: '看这张图' })
    const finding = rulesOf(diagnose(diagnoseInput({ entries: [entry] })), 'D05')[0]
    assert.ok(finding)
    assert.equal(finding.severity, 'notice')
    assert.deepEqual(finding.sourceKeys, [entry.key])
    assert.equal(evidenceValue(finding, 'omittedImages'), 2)
    assert.equal(finding.actions.includes('trim'), false, '不提供裁剪图片动作')
    assert.ok(finding.actions.includes('dismiss'))
  })

  test('纯图片不伪造文本候选：仍给图片事实，但没有任何大块/重复信号', () => {
    const pure = eventEntry({ seq: 4, text: '', sourceText: '', imageBlocks: 1 })
    const report = diagnose(diagnoseInput({ entries: [pure] }))

    const finding = rulesOf(report, 'D05')[0]
    assert.ok(finding)
    assert.equal(evidenceValue(finding, 'pureImage'), true)
    assert.equal(evidenceValue(finding, 'textCodepoints'), 0)
    assert.equal(rulesOf(report, 'D02').length, 0)
    assert.equal(rulesOf(report, 'D03').length, 0)
  })

  test('已删除的条目不报图片遗漏（它本来就不迁移）', () => {
    const report = diagnose(diagnoseInput({ entries: [eventEntry({ seq: 5, imageBlocks: 3, deleted: true })] }))
    assert.equal(rulesOf(report, 'D05').length, 0)
  })
})

describe('D06 迁移阻断：high + blocker，不许绕过/静默丢弃/自动修复', () => {
  test('被拒绝的富媒体 → high + blocker，且不给 trim', () => {
    const entry = eventEntry({ seq: 5, hasRejectedMedia: true })
    const report = diagnose(diagnoseInput({ entries: [entry] }))

    const finding = rulesOf(report, 'D06')[0]
    assert.ok(finding)
    assert.equal(finding.severity, 'high')
    assert.equal(finding.actions.includes('trim'), false)
    assert.equal(finding.actions.includes('keep'), false)
    // 2026-10-17：宿主与纯诊断器统一用同一个码（`unsupported-media`），不再一物两名。
    assert.deepEqual(report.migrationBlockers.map(blocker => blocker.code), ['unsupported-media'])
    assert.deepEqual(report.migrationBlockers[0]?.sourceKeys, [entry.key])
  })

  test('孤立的工具结果 → high + blocker', () => {
    const entry = eventEntry({ seq: 6, type: 'tool/result', sourceRole: 'tool', unpairedTool: true })
    const report = diagnose(diagnoseInput({ entries: [entry] }))

    assert.equal(rulesOf(report, 'D06')[0]?.severity, 'high')
    assert.deepEqual(report.migrationBlockers.map(blocker => blocker.code), ['unpaired-tool-result'])
  })

  test('非法身份 → high + blocker，报告 incomplete/readOnly，且不参与条目级规则', () => {
    const broken = { ...eventEntry({ seq: 7, text: 'a'.repeat(9000) }), key: 'event:wrong:key' }
    const report = diagnose(diagnoseInput({ entries: [broken] }))

    assert.equal(rulesOf(report, 'D06')[0]?.severity, 'high')
    assert.deepEqual(report.migrationBlockers.map(blocker => blocker.code), ['invalid-identity'])
    assert.equal(report.incomplete, true)
    assert.equal(report.readOnly, true)
    assert.equal(report.coverage.complete, false)
    assert.ok(report.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.equal(rulesOf(report, 'D02').length, 0, '身份不可核验的条目不能成为任何建议目标')
    assert.equal(
      report.findings.every(finding => !finding.actions.includes('trim')),
      true,
      'incomplete 报告禁止新的裁剪决定',
    )
  })

  test('重复身份 → 阻断且不静默合并', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 7, text: 'a'.repeat(9000) }), eventEntry({ seq: 7, text: 'a'.repeat(9000) })],
    }))

    assert.deepEqual(report.migrationBlockers.map(blocker => blocker.code), ['duplicate-identity'])
    assert.equal(report.incomplete, true)
    assert.equal(rulesOf(report, 'D02').length, 0)
  })

  test('宿主给的 blockers 原样进入报告（含 detail），并各有一条 high 发现', () => {
    const hostBlocker = {
      code: 'unsupported-attachment',
      sourceKeys: [`event:${SESSION}:5:tool/result`],
      detail: 'file block cannot be migrated',
    }
    const report = diagnose(diagnoseInput({ blockers: [hostBlocker] }))

    assert.deepEqual(report.migrationBlockers, [hostBlocker])
    const finding = rulesOf(report, 'D06')[0]
    assert.ok(finding)
    assert.equal(finding.severity, 'high')
    assert.equal(evidenceValue(finding, 'blocker'), 'unsupported-attachment')
    assert.equal(evidenceValue(finding, 'detail'), 'file block cannot be migrated')
    assert.deepEqual(finding.sourceKeys, hostBlocker.sourceKeys)
  })

  test('阻断身份不许悬空：blocker 里不能出现空字符串身份', () => {
    const report = diagnose(diagnoseInput({
      entries: [{ ...eventEntry({ seq: 8 }), key: '' }, eventEntry({ seq: 9, hasRejectedMedia: true })],
    }))
    for (const blocker of report.migrationBlockers) {
      for (const key of blocker.sourceKeys) assert.notEqual(key, '')
    }
  })

  test('只读报告（未闭合/非本进程）不给任何裁剪动作', () => {
    for (const over of [{ turnOpen: true }, { live: false }]) {
      const report = diagnose(diagnoseInput({
        ...over,
        entries: [eventEntry({ seq: 1, text: 'a'.repeat(8193) }), eventEntry({ seq: 2, imageBlocks: 1 })],
      }))
      assert.equal(report.readOnly, true)
      assert.equal(report.findings.every(finding => !finding.actions.includes('trim')), true)
    }
  })
})

describe('对抗负例：确定、纯净、不越界', () => {
  test('未知绝不出现为 0：占用量不到时报告里没有任何 ratio 证据', () => {
    const report = diagnose(diagnoseInput({ measurements: [occupancyOf(null), windowOf(1000)] }))

    assert.equal(report.measurements.find(item => item.id === 'context-occupancy')?.value, null)
    assert.equal(
      report.findings.every(finding => finding.evidence.every(item => item.code !== 'ratio')),
      true,
      '读不到占用时一个比例都不许出现（不编 0）',
    )
  })

  test('报告持有自己的数组与对象（不把调用方数组直接挂上去）', () => {
    const measurements = [occupancyOf(900), windowOf(1000)]
    const input = diagnoseInput({ measurements })
    const report = diagnose(input)

    assert.notEqual(report.measurements, measurements)
    assert.notEqual(report.measurements[0], measurements[0])
    assert.deepEqual(report.measurements, measurements)
  })

  test('条目输入顺序不影响发现与 revision（确定性）', () => {
    const entries = [
      eventEntry({ seq: 3, text: 'same', producer: 'producer-a' }),
      eventEntry({ seq: 1, text: 'same', producer: 'producer-a' }),
      eventEntry({ seq: 2, text: 'a'.repeat(8193) }),
    ]
    const forward = diagnose(diagnoseInput({ entries }))
    const reversed = diagnose(diagnoseInput({ entries: [...entries].reverse() }))

    assert.deepEqual(reversed, forward)
  })

  test('重复组的身份按 surface 顺序，与输入顺序无关', () => {
    const report = diagnose(diagnoseInput({
      entries: [
        eventEntry({ seq: 9, text: 'same' }),
        eventEntry({ seq: 2, text: 'same' }),
        eventEntry({ seq: 5, text: 'same' }),
      ],
    }))
    assert.deepEqual(rulesOf(report, 'D03')[0]?.sourceKeys, [
      `event:${SESSION}:2:user/message`,
      `event:${SESSION}:5:user/message`,
      `event:${SESSION}:9:user/message`,
    ])
  })

  test('覆盖不完整但没有任何原因时也要点名 incomplete', () => {
    const report = diagnose(diagnoseInput({ coverage: coverage({ complete: false, unknownReasons: [] }) }))

    assert.equal(report.incomplete, true)
    assert.ok(rulesOf(report, 'D07').some(finding => evidenceValue(finding, 'coverageIncomplete') === true))
  })

  test('已删除的富媒体条目不产生迁移阻断（它根本不在迁移副本里）', () => {
    const report = diagnose(diagnoseInput({
      entries: [eventEntry({ seq: 4, hasRejectedMedia: true, deleted: true })],
    }))

    assert.deepEqual(report.migrationBlockers, [])
    assert.equal(rulesOf(report, 'D06').length, 0)
  })

  test('只读时 D02 仍报告事实，但 trim 被撤掉（keep/dismiss 保留）', () => {
    const report = diagnose(diagnoseInput({
      turnOpen: true,
      entries: [eventEntry({ seq: 1, text: 'a'.repeat(8193) })],
    }))

    const finding = rulesOf(report, 'D02')[0]
    assert.ok(finding)
    assert.equal(finding.actions.includes('trim'), false)
    assert.deepEqual(finding.actions, ['keep', 'dismiss'])
  })

  test('丰富的报告仍能通过冻结层严格解析', () => {
    const report = diagnose(diagnoseInput({
      measurements: [occupancyOf(900), windowOf(1000), measurement({ id: 'tool-result-tokens', value: 600 }), measurement({ id: 'surface-total-tokens', value: 1000 })],
      entries: [
        eventEntry({ seq: 1, text: 'same' }),
        eventEntry({ seq: 2, text: 'same' }),
        eventEntry({ seq: 3, text: 'a'.repeat(8193) }),
        eventEntry({ seq: 4, imageBlocks: 2 }),
        eventEntry({ seq: 5, hasRejectedMedia: true }),
        eventEntry({ seq: 6, text: 'same', producer: null }),
        { ...eventEntry({ seq: 7 }), key: 'event:forged:7' },
      ],
    }))

    const parsed = parseDiagnosticReport(report, SESSION)
    assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.message)
    if (parsed.ok) {
      assert.equal(parsed.value.findings.length, report.findings.length)
      assert.equal(parsed.value.migrationBlockers.length, report.migrationBlockers.length)
    }
  })
})

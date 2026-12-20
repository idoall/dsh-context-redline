/**
 * C02/C08 — 上下文体检共享合同的守卫（`docs/19` §4.2/§5/§6，`docs/20` C02+C08）。
 *
 * 这文件必须一直是**行为断言**：它描述"什么样的报告能被两半接受"以及"本地决定的状态机怎么走"，
 * 而不是实现细节。三条口径各自有专门的反例：
 *   · unknown ≠ 0（缺测量必须保持 null，而不是被折叠成 0）；
 *   · 全局发现要全局证据，条目级发现不许悬空 identity；
 *   · `dismiss` 不改变 delivery（未接受的建议不能改变投递）。
 */

import { describe, expect, it } from 'vitest'
import {
  DIAGNOSTIC_LARGE_TEXT_CODEPOINTS,
  DIAGNOSTIC_UNKNOWN,
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
  applyDiagnosticDecision,
  clearDiagnosticDecisions,
  diagnosticDecisionEffect,
  diagnosticDecisionEntryOf,
  diagnosticFileName,
  diagnosticFingerprint,
  diagnosticReportRevisionOf,
  diagnosticSourceKeyOf,
  emptyDiagnosticDecisions,
  isDiagnosticDecisionStale,
  isKnownNonNegativeInt,
  parseDiagnosticDecisions,
  parseDiagnosticReport,
  serializeDiagnosticDecisions,
  type DiagnosticCoverage,
  type DiagnosticDecisionFile,
  type DiagnosticReport,
} from '../../src/shared/redline-diagnostics'
import { manifestKeyOf, stableFingerprint } from '../../src/redline/manifest'

const coverage: DiagnosticCoverage = {
  checkedEvents: 3,
  uncheckedEvents: 0,
  complete: true,
  textBytesChecked: 120,
  limits: { maxEvents: 2000, maxTextBytes: 4 * 1024 * 1024 },
  unknownReasons: [],
}

function reportOf(overrides: Partial<DiagnosticReport> = {}): DiagnosticReport {
  return {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    sessionId: 'session-a',
    capturedThroughSeq: 9,
    surfaceFingerprint: 'fp-surface',
    draftRevision: 'd1-00000001',
    reportRevision: 'dr1-00000002',
    coverage,
    measurements: [],
    findings: [],
    migrationBlockers: [],
    incomplete: false,
    readOnly: false,
    live: true,
    turnOpen: false,
    counts: { entries: 3, findings: 0, high: 0, notice: 0, info: 0, blockers: 0 },
    ...overrides,
  }
}

describe('shared diagnostics contract', () => {
  it('uses the same fingerprint and identity spellings as the manifest module', () => {
    // 两份实现必须在客户端不能 import src/redline 的前提下给出**同一串**：
    // 否则决定、裁剪与 manifest 合并会命中不同的身份。
    expect(diagnosticFingerprint('上下文体检 V1')).toBe(stableFingerprint('上下文体检 V1'))
    expect(diagnosticFingerprint('')).toBe(stableFingerprint(''))

    const eventKey = { kind: 'event' as const, sourceSessionId: 's-1', seq: 42, type: 'user/message' }
    expect(diagnosticSourceKeyOf(eventKey)).toBe(manifestKeyOf(eventKey))

    const materialKey = {
      kind: 'request-material' as const,
      sourceSessionId: 's-1',
      requestIdentity: 'req-1',
      headerEpochIdentity: 'epoch-1',
      section: 'injection' as const,
      blockIdentity: 'block-7',
    }
    expect(diagnosticSourceKeyOf(materialKey)).toBe(manifestKeyOf(materialKey))
  })

  it('keeps unknown measurements as null and never folds them to zero', () => {
    const report = reportOf({
      measurements: [
        { id: 'context-window', value: null, unit: 'tokens', source: 'contextPressure', estimated: false, asOfSeq: null },
        { id: 'surface-total-tokens', value: 0, unit: 'tokens', source: 'tokenMeter', estimated: false, asOfSeq: 9 },
      ],
    })
    const parsed = parseDiagnosticReport(report)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    // 0 是"测到 0"，null 是"没测到"：两者必须保持可分。
    expect(parsed.value.measurements[0]?.value).toBeNull()
    expect(parsed.value.measurements[1]?.value).toBe(0)
  })

  it('rejects non-finite, negative and mis-typed measurement values', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      const parsed = parseDiagnosticReport(reportOf({
        measurements: [{ id: 'surface-total-tokens', value: bad, unit: 'tokens', source: 'tokenMeter', estimated: false, asOfSeq: null }],
      }))
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.code).toBe('measurement-value')
    }
    const noFlag = parseDiagnosticReport(reportOf({
      measurements: [{ id: 'x', value: 1, unit: 'tokens', source: 'tokenMeter', estimated: 'yes' as unknown as boolean, asOfSeq: null }],
    }))
    expect(noFlag.ok).toBe(false)
  })

  it('rejects forged or dangling identities', () => {
    const forged = parseDiagnosticReport(reportOf({
      findings: [{
        id: 'f1', ruleId: 'D02', severity: 'notice', kind: 'large-text',
        // 空字符串 key 是悬空 identity：条目级发现必须能定位到真实来源。
        sourceKeys: [''], evidence: [{ code: 'codepoints', value: 9000 }],
        actions: ['trim', 'keep', 'dismiss'], i18nKey: 'diag.find.large-text',
      }],
    }))
    expect(forged.ok).toBe(false)
    if (!forged.ok) expect(forged.code).toBe('finding-sources')

    const badRule = parseDiagnosticReport(reportOf({
      findings: [{
        id: 'f1', ruleId: 'D09' as never, severity: 'notice', kind: 'x',
        sourceKeys: ['event:s:1:user/message'], evidence: [{ code: 'e' }],
        actions: [], i18nKey: 'k',
      }],
    }))
    expect(badRule.ok).toBe(false)
  })

  it('requires global evidence for a global finding while allowing an empty identity list', () => {
    const globalWithoutEvidence = parseDiagnosticReport(reportOf({
      findings: [{
        id: 'g1', ruleId: 'D07', severity: 'info', kind: 'unknown',
        sourceKeys: [], evidence: [], actions: [], i18nKey: 'diag.find.unknown',
      }],
    }))
    expect(globalWithoutEvidence.ok).toBe(false)
    if (!globalWithoutEvidence.ok) expect(globalWithoutEvidence.code).toBe('finding-global-evidence')

    const globalWithEvidence = parseDiagnosticReport(reportOf({
      findings: [{
        id: 'g1', ruleId: 'D07', severity: 'info', kind: 'unknown',
        sourceKeys: [], evidence: [{ code: 'no-token-meter' }], actions: [], i18nKey: 'diag.find.unknown',
      }],
    }))
    expect(globalWithEvidence.ok).toBe(true)
  })

  it('refuses a report from another session and an unknown schema', () => {
    expect(parseDiagnosticReport(reportOf(), 'session-b').ok).toBe(false)
    expect(parseDiagnosticReport(reportOf({ schemaVersion: 99 })).ok).toBe(false)
    expect(parseDiagnosticReport(reportOf(), 'session-a').ok).toBe(true)
  })

  it('refuses a report that contradicts its own coverage', () => {
    const contradictory = parseDiagnosticReport(reportOf({
      coverage: { ...coverage, complete: false, uncheckedEvents: 5, unknownReasons: [DIAGNOSTIC_UNKNOWN.eventLimitExceeded] },
      incomplete: false,
    }))
    expect(contradictory.ok).toBe(false)
    if (!contradictory.ok) expect(contradictory.code).toBe('report-consistency')
    // 正确自认 incomplete 的报告必须能通过。
    expect(parseDiagnosticReport(reportOf({
      coverage: { ...coverage, complete: false, uncheckedEvents: 5, unknownReasons: [DIAGNOSTIC_UNKNOWN.eventLimitExceeded] },
      incomplete: true,
      readOnly: true,
    })).ok).toBe(true)
  })

  it('derives a clock-free report revision that depends on versions and evidence', () => {
    const parts = {
      sessionId: 'session-a',
      capturedThroughSeq: 9,
      surfaceFingerprint: 'fp-surface',
      draftRevision: 'd1-00000001',
      rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
      measurements: [{ id: 'context-window', value: 1000, unit: 'tokens' as const, source: 'contextPressure', estimated: false, asOfSeq: 9 }],
      evidence: ['event:session-a:3:user/message'],
    }
    const first = diagnosticReportRevisionOf(parts)
    expect(diagnosticReportRevisionOf({ ...parts, measurements: [...parts.measurements] })).toBe(first)
    expect(diagnosticReportRevisionOf({ ...parts, evidence: [...parts.evidence].reverse() })).toBe(first)
    expect(diagnosticReportRevisionOf({ ...parts, draftRevision: 'd1-00000002' })).not.toBe(first)
    expect(diagnosticReportRevisionOf({ ...parts, capturedThroughSeq: 10 })).not.toBe(first)
    expect(diagnosticReportRevisionOf({ ...parts, evidence: ['event:session-a:4:user/message'] })).not.toBe(first)
  })

  it('keeps the code-point threshold at 8192 with 8193 as the first trigger', () => {
    expect(DIAGNOSTIC_LARGE_TEXT_CODEPOINTS).toBe(8192)
    expect(isKnownNonNegativeInt(0)).toBe(true)
    expect(isKnownNonNegativeInt(8193)).toBe(true)
    expect(isKnownNonNegativeInt(-1)).toBe(false)
    expect(isKnownNonNegativeInt(1.5)).toBe(false)
  })

  it('names decision files without colliding with the draft files', () => {
    expect(diagnosticFileName('session-a')).toMatch(/^redline-diagnostics-session-a-[0-9a-f]{8}\.json$/)
    expect(diagnosticFileName('session-a')).not.toBe(diagnosticFileName('session-b'))
    // 大小写不敏感的文件系统（macOS 默认）上不能收敛到同一个文件。
    expect(diagnosticFileName('Session-A')).not.toBe(diagnosticFileName('session-a'))
  })
})

describe('diagnostic decisions state machine', () => {
  const scope = {
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    reportRevision: 'dr1-aaaa',
    surfaceFingerprint: 'fp-surface',
    draftRevision: 'd1-00000001',
  }

  it('walks trim / keep / dismiss / clear with a monotone revision', () => {
    let file = emptyDiagnosticDecisions('session-a', scope)
    expect(file.revision).toBe(0)

    file = applyDiagnosticDecision(file, {
      key: 'event:session-a:3:user/message', action: 'trim',
      findingId: 'f-large', ruleId: 'D02', reason: '大块文本', decidedAt: '2026-10-17T00:00:00.000Z',
    })
    expect(file.revision).toBe(1)
    expect(diagnosticDecisionEntryOf(file, 'event:session-a:3:user/message')?.action).toBe('trim')

    // 重复提交同一状态：不产生额外 revision，也不改时间。
    const again = applyDiagnosticDecision(file, {
      key: 'event:session-a:3:user/message', action: 'trim',
      findingId: 'f-large', ruleId: 'D02', reason: '大块文本', decidedAt: '2026-10-17T09:00:00.000Z',
    })
    expect(again).toBe(file)
    expect(again.revision).toBe(1)

    // 改成 keep：+1。
    file = applyDiagnosticDecision(file, {
      key: 'event:session-a:3:user/message', action: 'keep', reason: '保留', decidedAt: '2026-10-17T01:00:00.000Z',
    })
    expect(file.revision).toBe(2)
    expect(diagnosticDecisionEntryOf(file, 'event:session-a:3:user/message')?.action).toBe('keep')

    // 撤销回未处理：+1，且条目消失。
    file = applyDiagnosticDecision(file, {
      key: 'event:session-a:3:user/message', action: 'clear', decidedAt: '2026-10-17T02:00:00.000Z',
    })
    expect(file.revision).toBe(3)
    expect(diagnosticDecisionEntryOf(file, 'event:session-a:3:user/message')).toBeUndefined()

    // 撤销一个不存在的条目：完全无副作用。
    expect(applyDiagnosticDecision(file, { key: 'event:session-a:9:user/message', action: 'clear', decidedAt: 'x' })).toBe(file)
  })

  it('never lets dismiss change delivery', () => {
    const file = applyDiagnosticDecision(emptyDiagnosticDecisions('session-a', scope), {
      key: 'event:session-a:3:user/message', action: 'dismiss',
      findingId: 'f-large', ruleId: 'D02', reason: '忽略', decidedAt: '2026-10-17T00:00:00.000Z',
    })
    const effect = diagnosticDecisionEffect(file, scope)
    expect(effect.stale).toBe(false)
    expect(effect.trimmed).toEqual([])
    expect(effect.kept).toEqual([])
    expect(effect.dismissed).toEqual(['f-large'])
  })

  it('splits trim and keep into the manifest effect and sorts them deterministically', () => {
    let file = emptyDiagnosticDecisions('session-a', scope)
    file = applyDiagnosticDecision(file, { key: 'event:session-a:7:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r7', decidedAt: 't' })
    file = applyDiagnosticDecision(file, { key: 'event:session-a:3:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r3', decidedAt: 't' })
    file = applyDiagnosticDecision(file, { key: 'event:session-a:5:user/message', action: 'keep', decidedAt: 't' })
    const effect = diagnosticDecisionEffect(file, scope)
    expect(effect.trimmed).toEqual([
      { key: 'event:session-a:3:user/message', reason: 'r3' },
      { key: 'event:session-a:7:user/message', reason: 'r7' },
    ])
    expect(effect.kept).toEqual(['event:session-a:5:user/message'])
  })

  it('invalidates the whole decision set when rules, source, draft or report move', () => {
    const file = applyDiagnosticDecision(emptyDiagnosticDecisions('session-a', scope), {
      key: 'event:session-a:3:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r', decidedAt: 't',
    })
    expect(isDiagnosticDecisionStale(file, scope)).toBe(false)
    // 即使只是新增了一条来源消息（capturedThroughSeq 变化 ⟹ surfaceFingerprint 变化）也必须整体失效。
    expect(isDiagnosticDecisionStale(file, { ...scope, surfaceFingerprint: 'fp-surface-2' })).toBe(true)
    expect(isDiagnosticDecisionStale(file, { ...scope, draftRevision: 'd1-00000002' })).toBe(true)
    expect(isDiagnosticDecisionStale(file, { ...scope, reportRevision: 'dr1-bbbb' })).toBe(true)
    expect(isDiagnosticDecisionStale(file, { ...scope, rulesVersion: 'd2' })).toBe(true)
    // stale 的决定不能改变 delivery。
    expect(diagnosticDecisionEffect(file, { ...scope, surfaceFingerprint: 'fp-surface-2' })).toEqual({
      stale: true, trimmed: [], kept: [], dismissed: [],
    })
  })

  it('clears every decision for the session with a revision bump', () => {
    const file = applyDiagnosticDecision(emptyDiagnosticDecisions('session-a', scope), {
      key: 'event:session-a:3:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r', decidedAt: 't',
    })
    const cleared = clearDiagnosticDecisions(file, scope)
    expect(cleared.entries).toEqual([])
    expect(cleared.revision).toBe(file.revision + 1)
    // 已经空且同版本：无副作用。
    expect(clearDiagnosticDecisions(cleared, scope)).toBe(cleared)
  })

  it('round-trips deterministically and refuses corrupt or foreign files', () => {
    const file = applyDiagnosticDecision(emptyDiagnosticDecisions('session-a', scope), {
      key: 'event:session-a:3:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r', decidedAt: 't',
    })
    const raw = serializeDiagnosticDecisions(file)
    const parsed = parseDiagnosticDecisions(raw, 'session-a', REDLINE_DIAGNOSTIC_RULES_VERSION)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.value).toEqual(file)

    // 文件不存在 ⟹ 空决定集（不是错误）。
    expect(parseDiagnosticDecisions(null).ok).toBe(true)

    for (const bad of ['{', '[]', '{"schemaVersion":99}', '{"schemaVersion":1,"sessionId":"session-a"}']) {
      expect(parseDiagnosticDecisions(bad, 'session-a').ok).toBe(false)
    }
    // 串会话：文件名被改过、或另一个会话的 id 收敛到同一文件名时，必须拒绝而不是当成本会话的空表。
    expect(parseDiagnosticDecisions(raw, 'session-b').ok).toBe(false)
    // 未知 rulesVersion：拒绝（调用方按 stale/不受支持处理，不合并进新报告）。
    expect(parseDiagnosticDecisions(raw, 'session-a', 'd2').ok).toBe(false)
    // 重复身份：拒绝。
    const duplicated = JSON.parse(raw) as { entries: unknown[] }
    duplicated.entries = [duplicated.entries[0], duplicated.entries[0]]
    expect(parseDiagnosticDecisions(JSON.stringify(duplicated), 'session-a').ok).toBe(false)
  })

  it('is a pure function: inputs are never mutated', () => {
    const file: DiagnosticDecisionFile = emptyDiagnosticDecisions('session-a', scope)
    const frozen = Object.freeze({ ...file, entries: Object.freeze([]) as readonly never[] })
    const next = applyDiagnosticDecision(frozen as DiagnosticDecisionFile, {
      key: 'event:session-a:1:user/message', action: 'keep', decidedAt: 't',
    })
    expect(frozen.entries).toEqual([])
    expect(next).not.toBe(frozen)
    expect(next.entries).toHaveLength(1)
  })
})

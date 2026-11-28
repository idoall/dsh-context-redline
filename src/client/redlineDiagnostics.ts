/**
 * 上下文体检的客户端纯层：视图状态、排序、分页、门禁、身份字符串解析，以及**唯一**的
 * 读取 hook（`docs/19` §3/§6.3/§7，`docs/20` C14）。
 *
 * 四条硬口径：
 *   1. **客户端只显示宿主证据**：报告与决定状态一律由共享层的严格解析器重新证明
 *      （`parseDiagnosticReadValue` / `parseDiagnosticMutationValue` 在 `redlineChannel.ts`
 *      里执行），这里从不读会话日志去算第二份结论。本文件唯一"解析"的东西是
 *      `diagnosticSourceKeyOf` 的字符串形式（定位与"撤销"需要把字符串还成身份对象），
 *      它是同一条身份的另一种写法，不是另一份判断。
 *   2. **没有轮询**：只有人点「运行体检」才发一次读；读完不自动重读、不后台循环、
 *      不 stale-while-revalidate。切会话只重置为 idle（重新给人一个按钮），不自动跑。
 *   3. **迟到的回答不许污染新会话**：每次读/写带一个代次，回答回来时代次不对就丢弃。
 *   4. **冲突不盲目重发**：`redline/diagnostic-conflict` / `-changed` 一律**重读**当前
 *      状态后再让人复核（`docs/19` §6.2）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type DiagnosticDecideAction,
  type DiagnosticDecisionState,
  type DiagnosticFinding,
  type DiagnosticReadValue,
  type DiagnosticReport,
  type DiagnosticSourceKey,
} from '../shared/redline-diagnostics'
import { REDLINE_ERROR } from '../shared/redline-errors'
import type { DraftTable, LocalEdit } from '../shared/redline-drafts'
import type { TurnState } from '../shared/redline-turn'
import {
  clearDiagnostics,
  decideDiagnostic,
  readDiagnostics,
  readTurnState,
  type RedlineResult,
} from './redlineChannel'

/** 列表首屏最多显示多少组；「显示更多」展开已有结果，一个 finding 都不丢。 */
export const DIAGNOSTIC_FINDINGS_PAGE = 20

/** 卡片的主状态。`idle` = 还没跑过（只有「运行体检」按钮）。 */
export type DiagnosticsStatus = 'idle' | 'loading' | 'ready' | 'incomplete' | 'error' | 'stale' | 'empty'

/** 一条决定被拒绝的原因（机器码 → 界面翻成 `diag.gate.<reason>`）。 */
export type DiagnosticBlockReason = 'no-report' | 'incomplete' | 'stale' | 'read-only' | 'turn-open' | 'not-live'

/**
 * 拒绝的两种性质 —— 界面上必须说清，用户才知道"等一会儿能不能做"：
 *   · `hard`：**现在**什么都不许写（会话不在本进程 / 轮次未闭合 / 报告只读）。与这一条无关，
 *     等状态变了就行；
 *   · `soft`：**这次**不能这么做（覆盖不完整 → 不许新增裁剪；决定过期 → 只能清除）。
 *     别的动作仍然可以做。
 */
export type DiagnosticGateKind = 'hard' | 'soft'

export interface DiagnosticGate {
  readonly allow: readonly DiagnosticDecideAction[]
  readonly blockedReason: DiagnosticBlockReason | null
  /** `blockedReason === null` 时没有意义（恒为 `'hard'`，不会被展示）。 */
  readonly kind: DiagnosticGateKind
}

const SEVERITY_RANK = { high: 0, notice: 1, info: 2 } as const

/**
 * 主状态判定（`docs/19` §7 的六态 + `idle`）。
 *
 * 优先级：incomplete（覆盖率问题最要紧，且它会禁用新裁剪）→ stale（旧决定不生效）→
 * empty（**在已检查范围内**没发现信号，绝不说"健康"）→ ready。错误态由调用方在
 * 传输失败时置位，不从这里推出。
 */
export function diagnosticsStatusOf(read: DiagnosticReadValue): DiagnosticsStatus {
  const { report, decisions } = read
  if (report.incomplete) return 'incomplete'
  if (decisions.stale) return 'stale'
  if (report.counts.findings === 0) return 'empty'
  return 'ready'
}

/**
 * 稳定排序：high → notice → info，同级按规则 ID，同级同规则保持**来源顺序**
 * （排序是稳定的，所以捕获顺序就是视觉顺序）。
 */
export function sortDiagnosticFindings(findings: readonly DiagnosticFinding[]): DiagnosticFinding[] {
  return findings
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const bySeverity = SEVERITY_RANK[left.item.severity] - SEVERITY_RANK[right.item.severity]
      if (bySeverity !== 0) return bySeverity
      const byRule = left.item.ruleId.localeCompare(right.item.ruleId)
      if (byRule !== 0) return byRule
      return left.index - right.index
    })
    .map(entry => entry.item)
}

/** 首屏分页：超过 20 组时只给 20 组 + 剩余数（展开后全给）。 */
export function diagnosticFindingsPage(
  findings: readonly DiagnosticFinding[],
  expanded: boolean,
): { readonly visible: DiagnosticFinding[]; readonly hidden: number } {
  if (expanded || findings.length <= DIAGNOSTIC_FINDINGS_PAGE) {
    return { visible: [...findings], hidden: 0 }
  }
  return { visible: findings.slice(0, DIAGNOSTIC_FINDINGS_PAGE), hidden: findings.length - DIAGNOSTIC_FINDINGS_PAGE }
}

/**
 * 谁能对当前报告做什么（`docs/19` §6.2/§6.3/§7）。
 *
 * · 决定文件 stale ⟹ 旧决定不生效：trim/keep/dismiss 全禁（不许"沿用旧报告"），只留"清除"。
 * · coverage 不完整 ⟹ **禁止新的 trim**（理由要显示）；keep/dismiss 不动 delivery，仍允许。
 * · 运行中（报告只读 / 轮次未闭合 / 不在本进程）⟹ 本地写一律先禁，界面说明原因。
 */
export function diagnosticGateOf(
  report: DiagnosticReport | null,
  decisions: DiagnosticDecisionState | null,
  turn: TurnState,
): DiagnosticGate {
  if (report === null) return { allow: [], blockedReason: 'no-report', kind: 'hard' }
  if (!turn.known) return { allow: [], blockedReason: 'not-live', kind: 'hard' }
  if (turn.open) return { allow: [], blockedReason: 'turn-open', kind: 'hard' }
  // ⚠️ 顺序很重要：宿主的 `readOnly` 是"轮次/存活/覆盖"三件事的**并集**，
  //    所以不能先判 `readOnly` 再判 `incomplete` —— 否则一份"覆盖不完整"的报告会被
  //    说成"会话运行中或未加载"（原因说错），还会把宿主明明允许的"保留/忽略"一起禁掉。
  //    这里按**成因**逐个判，`readOnly` 只作最后的兜底。
  if (!report.live) return { allow: [], blockedReason: 'not-live', kind: 'hard' }
  if (report.turnKnown === false) return { allow: [], blockedReason: 'not-live', kind: 'hard' }
  if (decisions !== null && decisions.stale) return { allow: ['clear'], blockedReason: 'stale', kind: 'soft' }
  if (report.incomplete) return { allow: ['keep', 'dismiss', 'clear'], blockedReason: 'incomplete', kind: 'soft' }
  if (report.readOnly) return { allow: ['clear'], blockedReason: 'read-only', kind: 'hard' }
  return { allow: ['trim', 'keep', 'dismiss', 'clear'], blockedReason: null, kind: 'hard' }
}

/** 来源身份的字符串形式 → 事件身份（定位与按身份读全文需要）。非事件形状返回 null。 */
export function diagnosticEventSeqOf(key: string): { readonly seq: number; readonly type: string } | null {
  if (!key.startsWith('event:')) return null
  const rest = key.slice('event:'.length)
  const first = rest.indexOf(':')
  if (first <= 0) return null
  const second = rest.indexOf(':', first + 1)
  if (second < 0) return null
  const seqText = rest.slice(first + 1, second)
  const type = rest.slice(second + 1)
  if (type === '' || !/^\d+$/.test(seqText)) return null
  return { seq: Number(seqText), type }
}

/**
 * 字符串身份 → 完整身份对象（`diagnostic.decide` 要求对象形状）。
 *
 * 与共享层的 `diagnosticSourceKeyOf` **互为逆运算**：字段顺序相同，最后一个字段
 * （`blockIdentity`）允许含 `:`（用 `slice` 还原），前四个身份 token 由宿主生成、
 * 不含分隔符。读不出完整身份时返回 null（界面据此禁用动作，而不是编一个身份）。
 */
export function diagnosticSourceKeyFromString(key: string): DiagnosticSourceKey | null {
  if (key.startsWith('event:')) {
    const event = diagnosticEventSeqOf(key)
    if (event === null) return null
    const sessionStart = 'event:'.length
    const sessionEnd = key.indexOf(':', sessionStart)
    const sourceSessionId = key.slice(sessionStart, sessionEnd)
    if (sourceSessionId === '') return null
    return { kind: 'event', sourceSessionId, seq: event.seq, type: event.type }
  }
  if (key.startsWith('request-material:')) {
    const parts = key.split(':')
    const section = parts[4]
    if (parts.length < 6 || (section !== 'system' && section !== 'tools' && section !== 'injection' && section !== 'skill')) {
      return null
    }
    return {
      kind: 'request-material',
      sourceSessionId: parts[1] ?? '',
      requestIdentity: parts[2] ?? '',
      headerEpochIdentity: parts[3] ?? '',
      section,
      blockIdentity: parts.slice(5).join(':'),
    }
  }
  return null
}

/**
 * 这条裁剪是否**被人工编辑覆盖**（`docs/19` §6.1：编辑优先于已接受裁剪）。
 *
 * 判据是"这条 seq 上真的有一份非空编辑正文" —— 只看插件本地草稿，不读会话日志，
 * 也不算第二份结论。删除优先于编辑，那一类会由删除自己的标签说明。
 */
export function diagnosticTrimOverriddenByEdit(key: string, drafts: DraftTable): boolean {
  const event = diagnosticEventSeqOf(key)
  if (event === null) return false
  const slot = String(event.seq)
  if (!Object.prototype.hasOwnProperty.call(drafts, slot)) return false
  const edit: LocalEdit = drafts[slot]
  return edit.text.trim() !== '' && edit.deleted !== true && edit.excluded !== true
}

export interface DiagnosticsController {
  readonly status: DiagnosticsStatus
  readonly report: DiagnosticReport | null
  readonly decisions: DiagnosticDecisionState | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly busy: boolean
  /** 正在写的那一条（finding id 或来源 key）；重复点击据此被忽略。 */
  readonly busyKey: string | null
  /** 冲突/失效后的提示（已重读过，等人复核）。 */
  readonly notice: { readonly code: string; readonly message: string } | null
  readonly gate: DiagnosticGate
  /** 人点「运行体检」——**唯一**发起读的地方。 */
  run(): void
  decide(
    action: DiagnosticDecideAction,
    target: { readonly findingId: string; readonly key?: string },
  ): Promise<boolean>
  clear(): Promise<boolean>
}

const TURN_UNKNOWN: TurnState = { known: false, open: false }

/**
 * 一个会话的体检控制器（`docs/19` §7）。
 *
 * 挂载/切会话**不自动读**：初值 idle，等人点按钮。人的每一次读/写都有代次守卫，
 * 迟到的回答（切了会话、或已发起了新的一次读）一律丢弃。
 */
export function useDiagnostics(sessionId: string | undefined): DiagnosticsController {
  const [status, setStatus] = useState<DiagnosticsStatus>('idle')
  const [read, setRead] = useState<DiagnosticReadValue | null>(null)
  const [error, setError] = useState<{ code: string; message: string } | null>(null)
  const [notice, setNotice] = useState<{ code: string; message: string } | null>(null)
  const [turn, setTurn] = useState<TurnState>({ known: true, open: false })
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const generation = useRef(0)
  const inflight = useRef(new Set<string>())

  useEffect(() => {
    generation.current += 1
    inflight.current.clear()
    setStatus('idle')
    setRead(null)
    setError(null)
    setNotice(null)
    setTurn({ known: true, open: false })
    setBusyKey(null)
  }, [sessionId])

  const adopt = useCallback((answer: RedlineResult<DiagnosticReadValue>) => {
    if (!answer.ok) {
      setRead(null)
      setError({ code: answer.code, message: answer.message })
      setStatus('error')
      return
    }
    setRead(answer.value)
    setError(null)
    setNotice(null)
    setStatus(diagnosticsStatusOf(answer.value))
  }, [])

  const run = useCallback(() => {
    if (sessionId === undefined || sessionId === '') return
    generation.current += 1
    const mine = generation.current
    setError(null)
    setNotice(null)
    setStatus('loading')
    void (async () => {
      // 只读两问：报告/决定状态 + 这台运行的编辑门禁（决定是本地写，门禁要如实显示）。
      const [answer, turnState] = await Promise.all([readDiagnostics(sessionId), readTurnState(sessionId)])
      if (generation.current !== mine) return
      setTurn(turnState.ok ? turnState.value : TURN_UNKNOWN)
      adopt(answer)
    })()
  }, [adopt, sessionId])

  const decide = useCallback(async (
    action: DiagnosticDecideAction,
    target: { readonly findingId: string; readonly key?: string },
  ): Promise<boolean> => {
    if (sessionId === undefined || sessionId === '' || read === null) return false
    const slot = `${action}:${target.key ?? target.findingId}`
    // 重复点击：同一条还在飞行就直接忽略，不发第二个请求。
    if (inflight.current.has(slot)) return false
    const sourceKey = target.key === undefined
      ? undefined
      : (diagnosticSourceKeyFromString(target.key) ?? undefined)
    if (target.key !== undefined && sourceKey === undefined) {
      setNotice({ code: REDLINE_ERROR.invalidTarget, message: `unreadable source identity: ${target.key}` })
      return false
    }
    const current = read
    generation.current += 1
    const mine = generation.current
    inflight.current.add(slot)
    setBusyKey(target.key ?? target.findingId)
    setError(null)
    try {
      const answer = await decideDiagnostic(sessionId, {
        reportRevision: current.report.reportRevision,
        expectedDecisionRevision: current.decisions.revision,
        action,
        findingId: target.findingId,
        ...(sourceKey === undefined ? {} : { sourceKey }),
      })
      if (generation.current !== mine) return false
      if (answer.ok) {
        setRead({ report: current.report, decisions: answer.value.decisions })
        setNotice(null)
        setStatus(diagnosticsStatusOf({ report: current.report, decisions: answer.value.decisions }))
        return true
      }
      // CAS 冲突 / 报告已换代：**重读**确认已落地的状态，绝不盲目重发（`docs/19` §6.2）。
      if (answer.code === REDLINE_ERROR.diagnosticConflict || answer.code === REDLINE_ERROR.diagnosticChanged) {
        const fresh = await readDiagnostics(sessionId)
        if (generation.current !== mine) return false
        adopt(fresh)
        setNotice({ code: answer.code, message: answer.message })
        return false
      }
      setNotice({ code: answer.code, message: answer.message })
      return false
    } finally {
      inflight.current.delete(slot)
      setBusyKey(currentKey => (currentKey === (target.key ?? target.findingId) ? null : currentKey))
    }
  }, [adopt, read, sessionId])

  const clear = useCallback(async (): Promise<boolean> => {
    if (sessionId === undefined || sessionId === '' || read === null) return false
    const slot = 'clear:all'
    if (inflight.current.has(slot)) return false
    const current = read
    generation.current += 1
    const mine = generation.current
    inflight.current.add(slot)
    setBusyKey(slot)
    setError(null)
    try {
      const answer = await clearDiagnostics(sessionId, current.decisions.revision)
      if (generation.current !== mine) return false
      if (answer.ok) {
        setRead({ report: current.report, decisions: answer.value.decisions })
        setNotice(null)
        setStatus(diagnosticsStatusOf({ report: current.report, decisions: answer.value.decisions }))
        return true
      }
      if (answer.code === REDLINE_ERROR.diagnosticConflict || answer.code === REDLINE_ERROR.diagnosticChanged) {
        const fresh = await readDiagnostics(sessionId)
        if (generation.current !== mine) return false
        adopt(fresh)
        setNotice({ code: answer.code, message: answer.message })
        return false
      }
      setNotice({ code: answer.code, message: answer.message })
      return false
    } finally {
      inflight.current.delete(slot)
      setBusyKey(currentKey => (currentKey === slot ? null : currentKey))
    }
  }, [adopt, read, sessionId])

  const report = read === null ? null : read.report
  const decisions = read === null ? null : read.decisions
  const gate = useMemo(() => diagnosticGateOf(report, decisions, turn), [report, decisions, turn])

  return useMemo(
    () => ({
      status,
      report,
      decisions,
      error,
      busy: busyKey !== null,
      busyKey,
      notice,
      gate,
      run,
      decide,
      clear,
    }),
    [status, report, decisions, error, busyKey, notice, gate, run, decide, clear],
  )
}

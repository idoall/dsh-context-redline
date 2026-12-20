/**
 * 「上下文体检」卡（`docs/19` §7、`docs/20` C15/C16）—— 解耦后独立的上下文体检卡模块，
 * 不依附旧面板，等待后续独立入口挂载。
 *
 * 这张卡**只显示宿主证据**：报告与决定状态全部来自 `diagnostic.read` 并经共享解析器重新
 * 证明（传输在 `redlineChannel.ts`，状态机在 `redlineDiagnostics.ts`）。它不读会话日志、
 * 不算第二份结论、不新增模型工具、不写任何会话 —— 唯一的写是人对某一条明确操作后的
 * 插件本地决定（`diagnostic.decide` / `diagnostic.clear`）。
 *
 * 几条必须被看见的口径：
 *   · coverage 与 unknown 原因**永远**显示；没发现 ≠ 健康，也不给分数。
 *   · 覆盖不完整 ⟹ 不能接受新的「本次不迁移」，按钮禁用并写明理由。
 *   · 决定 stale ⟹ 明说"不生效"，且**没有**沿用旧报告的按钮（只能重新体检或清除）。
 *   · 定位失败（保留范围外/已被移除）必须解释，并回退到"按身份读全文"，
 *     绝不把失败写成"已定位"。
 *   · 「本次不迁移」要第二次局部确认：精确 sourceKey + 可展开完整正文 + 说明它只影响迁移副本；
 *     取消什么都不写。
 */

import { createElement as h, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { ViewKit } from '../viewkit'
import type { DiagnosticDecisionState, DiagnosticFinding, DiagnosticSourceKey } from '../../shared/redline-diagnostics'
import { REDLINE_ERROR } from '../../shared/redline-errors'
import {
  diagnosticEventSeqOf,
  diagnosticFindingsPage,
  diagnosticSourceKeyFromString,
  sortDiagnosticFindings,
  useDiagnostics,
} from '../redlineDiagnostics'
import { readRow, type RedlineResult, type RedlineRow } from '../redlineChannel'

export interface DiagnosticsCardProps {
  /** The session under checkup. */
  readonly sessionId?: string
  /**
   * 在上下文浏览器里定位一条来源；返回 `false` = 它不在当前服务窗口里
   * （retention/被移除）⟹ 卡片解释原因并回退到按身份读全文。
   * 省略时定位能力不可用：点击定位直接按身份读全文，不等用户二次点击。
   */
  readonly onLocate?: (sourceKey: DiagnosticSourceKey) => boolean
  /** 按身份读取完整正文（默认走现有 `node.read`）。 */
  readonly readFullText?: (seq: number) => Promise<RedlineResult<RedlineRow>>
}

/** 按身份读全文的结果（展开区用）。 */
type BodyState =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly text: string }
  | { readonly state: 'error'; readonly code: string; readonly message: string }

/** 一条 finding 当前的落地决定（trim/keep 按来源 key，dismiss 按 finding）。 */
function decisionOf(
  decisions: DiagnosticDecisionState | null,
  finding: DiagnosticFinding,
  key: string | null,
): { action: 'trim' | 'keep' | 'dismiss'; reason: string } | null {
  if (decisions === null) return null
  for (const entry of decisions.entries) {
    if (entry.action === 'dismiss') {
      if (entry.findingId === finding.id) return { action: 'dismiss', reason: entry.reason }
      continue
    }
    if (key !== null && entry.key === key) return { action: entry.action, reason: entry.reason }
  }
  return null
}

/** 错误码 → 人话（缺句子时退回键本身，界面仍看得出是什么码）。 */
function errorSentence(t: ViewKit['t'], code: string, message: string): string {
  if (!code.startsWith('redline/')) return message === '' ? code : `${code}：${message}`
  const key = `redline.err.${code.slice('redline/'.length)}`
  const sentence = t(key)
  if (message === '' || message === sentence) return sentence
  return `${sentence}（${message}）`
}

/** 确认框正文读取的固定代次槽位：全卡只有一份 confirmBody，所以只有一条读取代次线。 */
const CONFIRM_GEN_SLOT = 'confirm'

export function makeDiagnosticsCard(kit: ViewKit): (props: DiagnosticsCardProps) => ReactElement {
  const { t } = kit

  return function DiagnosticsCard(props): ReactElement {
    const diagnostics = useDiagnostics(props.sessionId)
    const [expanded, setExpanded] = useState(false)
    const [confirm, setConfirm] = useState<{ readonly findingId: string; readonly key: string } | null>(null)
    const [confirmBody, setConfirmBody] = useState<BodyState | null>(null)
    // 定位失败 → 该身份可展开的完整正文（按 seq 读；`null` = 还没点过）。
    const [locateFailed, setLocateFailed] = useState<Record<string, boolean>>({})
    const [texts, setTexts] = useState<Partial<Record<string, BodyState | null>>>({})
    const cancelRef = useRef<HTMLButtonElement | null>(null)
    const loadGenRef = useRef<Map<string, number>>(new Map())
    const sessionRef = useRef(props.sessionId)
    sessionRef.current = props.sessionId

    // 切会话/重新体检：局部展开状态不跨会话残留。
    useEffect(() => {
      // 不直接清空槽位：清空后新读取会从 1 重新计数，与在飞旧读取的代次撞号，迟到响应会被误收。
      for (const [slot, gen] of [...loadGenRef.current]) loadGenRef.current.set(slot, gen + 1)
      setExpanded(false)
      setConfirm(null)
      setConfirmBody(null)
      setLocateFailed({})
      setTexts({})
    }, [props.sessionId, diagnostics.report?.reportRevision])

    useEffect(() => {
      if (confirm !== null) cancelRef.current?.focus()
    }, [confirm])

    const readFullText = useCallback(async (seq: number): Promise<RedlineResult<RedlineRow>> => {
      if (props.readFullText !== undefined) return await props.readFullText(seq)
      if (props.sessionId === undefined || props.sessionId === '') {
        return { ok: false, code: REDLINE_ERROR.notLive, message: 'no session' }
      }
      return await readRow(props.sessionId, seq)
    }, [props.readFullText, props.sessionId])

    const loadInto = useCallback(async (
      genSlot: string,
      storeKey: string,
      seq: number,
      set: (
        value: Partial<Record<string, BodyState | null>>
          | ((prev: Partial<Record<string, BodyState | null>>) => Partial<Record<string, BodyState | null>>),
      ) => void,
      single: ((value: BodyState | null) => void) | null,
    ): Promise<void> => {
      const gen = (loadGenRef.current.get(genSlot) ?? 0) + 1
      loadGenRef.current.set(genSlot, gen)
      const sessionAtStart = props.sessionId
      const apply = (value: BodyState | null): void => {
        if (loadGenRef.current.get(genSlot) !== gen || sessionRef.current !== sessionAtStart) return
        if (single !== null) { single(value); return }
        set(prev => ({ ...prev, [storeKey]: value }))
      }
      apply({ state: 'loading' })
      const answer = await readFullText(seq)
      if (answer.ok) { apply({ state: 'ready', text: answer.value.text }); return }
      apply({ state: 'error', code: answer.code, message: answer.message })
    }, [readFullText, props.sessionId])

    const runCheckup = useCallback(() => { diagnostics.run() }, [diagnostics])

    // 任何让确认框旧正文读取失效的路径都要递增这一代次（单例正文状态，单一槽位）。
    const invalidateConfirm = useCallback(() => {
      loadGenRef.current.set(CONFIRM_GEN_SLOT, (loadGenRef.current.get(CONFIRM_GEN_SLOT) ?? 0) + 1)
    }, [])

    const openConfirm = useCallback((findingId: string, key: string) => {
      invalidateConfirm()
      setConfirm({ findingId, key })
      setConfirmBody(null)
    }, [invalidateConfirm])

    const locate = useCallback((key: string) => {
      const sourceKey = diagnosticSourceKeyFromString(key)
      if (sourceKey === null) {
        setLocateFailed(prev => ({ ...prev, [key]: true }))
        return
      }
      if (props.onLocate === undefined) {
        // 没有定位桥：定位不可用 ⟹ 直接按身份读全文（不伪造定位成功，也不停在失败态）。
        const event = diagnosticEventSeqOf(key)
        if (event === null) {
          setLocateFailed(prev => ({ ...prev, [key]: true }))
          return
        }
        setLocateFailed((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          Reflect.deleteProperty(next, key)
          return next
        })
        void loadInto(`locate:${key}`, key, event.seq, setTexts, null)
        return
      }
      const found = props.onLocate(sourceKey)
      setLocateFailed(prev => ({ ...prev, [key]: !found }))
      // 定位结果变化（含失败转成功）：旧的按身份全文/错误与仍在飞的读取都失效。
      loadGenRef.current.set(`locate:${key}`, (loadGenRef.current.get(`locate:${key}`) ?? 0) + 1)
      setTexts((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        Reflect.deleteProperty(next, key)
        return next
      })
    }, [props.onLocate, loadInto])

    const report = diagnostics.report
    const decisions = diagnostics.decisions
    const gate = diagnostics.gate
    const can = (action: 'trim' | 'keep' | 'dismiss' | 'clear'): boolean => gate.allow.includes(action)
    const blockedText = gate.blockedReason === null ? null : t(`diag.gate.${gate.blockedReason}`)

    const sorted = report === null ? [] : sortDiagnosticFindings(report.findings)
    const page = diagnosticFindingsPage(sorted, expanded)

    const coverageBlock = report === null ? null : h('div', {
      className: 'redline-diag-coverage',
      'data-redline-diag-coverage': String(report.coverage.checkedEvents),
    },
    h('span', null, t('diag.coverage', {
      checked: report.coverage.checkedEvents,
      unchecked: report.coverage.uncheckedEvents,
      max: report.coverage.limits.maxEvents,
    })),
    h('span', null, t('diag.coverage.bytes', {
      bytes: report.coverage.textBytesChecked,
      max: report.coverage.limits.maxTextBytes,
    })),
    report.coverage.unknownReasons.length === 0
      ? h('span', { className: 'redline-diag-unknown-none' }, t('diag.coverage.unknownNone'))
      : report.coverage.unknownReasons.map(reason => h('span', {
        key: reason,
        className: 'redline-diag-unknown',
        'data-redline-diag-unknown': reason,
      }, t(`diag.unknown.${reason}`))),
    )

    const countsBlock = report === null ? null : h('div', { className: 'redline-diag-counts' },
      (['high', 'notice', 'info'] as const).map(severity => h('span', {
        key: severity,
        className: 'redline-diag-count redline-diag-count-' + severity,
        'data-redline-diag-count': severity,
      }, t(`diag.count.${severity}`, { n: report.counts[severity] }))),
      h('span', {
        className: 'redline-diag-count',
        'data-redline-diag-count': 'blockers',
      }, t('diag.blockers', { n: report.counts.blockers })),
      h('span', {
        className: 'redline-diag-count',
        'data-redline-diag-count': 'entries',
      }, t('diag.entries', { n: report.counts.entries })),
    )

    const blockersBlock = report === null || report.migrationBlockers.length === 0 ? null : h('div', {
      className: 'redline-diag-blockers',
      'data-redline-diag-blockers': String(report.migrationBlockers.length),
    },
    report.migrationBlockers.map(blocker => h('div', {
      key: blocker.code + blocker.sourceKeys.join(','),
      className: 'redline-diag-blocker',
      'data-redline-diag-blocker': blocker.code,
    }, h('strong', null, t('diag.blocker.detail') + '：'), h('span', null, blocker.detail ?? blocker.code),
    h('span', { className: 'redline-diag-blocker-keys' }, blocker.sourceKeys.join(' · ')))),
    h('span', { className: 'redline-diag-cap' }, t('diag.blockers.unknown')))

    const noticeBlock = diagnostics.notice === null ? null : h('div', {
      className: 'redline-diag-notice',
      'data-redline-diag-notice': diagnostics.notice.code,
      role: 'status',
    }, errorSentence(t, diagnostics.notice.code, diagnostics.notice.message))

    const fullTextBlock = (key: string): ReactElement | null => {
      const state = texts[key]
      if (state === undefined || state === null) return null
      if (state.state === 'loading') return h('div', { className: 'redline-diag-body', 'data-redline-diag-fulltext-loading': key }, t('diag.fulltext.loading'))
      if (state.state === 'error') {
        return h('div', {
          className: 'redline-diag-body redline-diag-body-error',
          'data-redline-diag-fulltext-error': state.code,
          role: 'alert',
        }, errorSentence(t, state.code, state.message))
      }
      return h('pre', { className: 'redline-diag-body', 'data-redline-diag-fulltext-body': key }, state.text)
    }

    const trimConfirm = (finding: DiagnosticFinding, key: string): ReactElement => h('div', {
      className: 'redline-diag-trim-confirm',
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': t('diag.trim.confirmTitle'),
      'data-redline-diag-trim-confirm': key,
      onKeyDown: (event: { key: string }) => {
        if (event.key !== 'Escape') return
        invalidateConfirm()
        setConfirm(null)
        setConfirmBody(null)
      },
    },
    h('p', { className: 'redline-diag-trim-title' }, t('diag.trim.confirmTitle')),
    h('div', { className: 'redline-diag-trim-keyrow' },
      h('span', { className: 'redline-diag-cap' }, t('diag.trim.key')),
      h('code', { className: 'redline-diag-key', 'data-redline-diag-trim-key': key }, key)),
    h('button', {
      type: 'button',
      className: 'redline-diag-link',
      'data-redline-diag-trim-expand': key,
      'aria-expanded': confirmBody !== null,
      onClick: () => {
        if (confirmBody !== null) {
          invalidateConfirm()
          setConfirmBody(null)
          return
        }
        const event = diagnosticEventSeqOf(key)
        if (event === null) { setConfirmBody({ state: 'error', code: REDLINE_ERROR.historyUnavailable, message: '' }); return }
        void loadInto(CONFIRM_GEN_SLOT, key, event.seq, () => {}, setConfirmBody)
      },
    }, t('diag.trim.body')),
    confirmBody !== null && confirmBody.state === 'loading'
      ? h('div', { className: 'redline-diag-body', 'data-redline-diag-trim-loading': key }, t('diag.fulltext.loading'))
      : null,
    confirmBody !== null && confirmBody.state === 'ready'
      ? h('pre', { className: 'redline-diag-body', 'data-redline-diag-trim-body': key }, confirmBody.text)
      : null,
    confirmBody !== null && confirmBody.state === 'error'
      ? h('div', { className: 'redline-diag-body redline-diag-body-error', 'data-redline-diag-trim-body-error': confirmBody.code, role: 'alert' },
        errorSentence(t, confirmBody.code, confirmBody.message))
      : null,
    h('p', { className: 'redline-diag-trim-scope' }, t('diag.trim.scope')),
    h('div', { className: 'redline-diag-trim-foot' },
      h('button', {
        ref: cancelRef,
        type: 'button',
        className: 'redline-diag-btn',
        'data-redline-diag-trim-cancel': key,
        onClick: () => {
          invalidateConfirm()
          setConfirm(null)
          setConfirmBody(null)
        },
      }, t('diag.trim.cancel')),
      h('button', {
        type: 'button',
        className: 'redline-diag-btn redline-diag-btn-danger',
        'data-redline-diag-trim-ok': key,
        disabled: diagnostics.busyKey === key || !can('trim'),
        onClick: () => {
          void (async () => {
            const done = await diagnostics.decide('trim', { findingId: finding.id, key })
            if (done) {
              invalidateConfirm()
              setConfirm(null)
              setConfirmBody(null)
            }
          })()
        },
      }, t('diag.trim.ok'))))

    const findingRow = (finding: DiagnosticFinding): ReactElement => {
      const keys: (string | null)[] = finding.sourceKeys.length === 0 ? [null] : [...finding.sourceKeys]
      return h('div', {
        className: 'redline-diag-item',
        role: 'listitem',
        key: finding.id,
        'data-redline-diag-finding': finding.id,
      },
      h('div', { className: 'redline-diag-head' },
        h('span', { className: 'redline-diag-sev redline-diag-sev-' + finding.severity, 'data-redline-diag-severity': finding.severity }, finding.severity),
        h('span', { className: 'redline-diag-rule', 'data-redline-diag-rule': finding.ruleId }, finding.ruleId),
        h('span', { className: 'redline-diag-label' }, t(finding.i18nKey === '' ? `diag.kind.${finding.kind}` : finding.i18nKey))),
      h('div', { className: 'redline-diag-evidence', 'data-redline-diag-evidence': finding.id },
        h('span', { className: 'redline-diag-cap' }, t('diag.evidence') + '：'),
        finding.evidence.length === 0
          ? h('span', null, '—')
          : finding.evidence.map(item => h('code', {
            key: item.code,
            className: 'redline-diag-ev',
          }, item.value === undefined ? item.code : `${item.code}=${String(item.value)}`))),
      keys.map((key) => {
        const decision = decisionOf(decisions, finding, key)
        const event = key === null ? null : diagnosticEventSeqOf(key)
        const overridden = key !== null && decision?.action === 'trim'
          && (diagnostics.overriddenKeys?.includes(key) ?? false)
        const failed = key !== null && locateFailed[key]
        return h('div', { className: 'redline-diag-keyrow', key: key ?? 'global', 'data-redline-diag-key': key ?? '' },
          key === null
            ? h('span', { className: 'redline-diag-cap', 'data-redline-diag-global': finding.id }, t('diag.global'))
            : h('div', { className: 'redline-diag-identity' },
              h('span', { className: 'redline-diag-cap' }, t('diag.sources') + '：'),
              h('code', { className: 'redline-diag-key', 'data-redline-diag-source': key }, key)),
          h('div', { className: 'redline-diag-actions', 'data-redline-diag-actions': key ?? finding.id },
            event !== null
              ? h('button', {
                type: 'button',
                className: 'redline-diag-link',
                'data-redline-diag-locate': key ?? '',
                onClick: () => { locate(key ?? '') },
              }, t('diag.locate'))
              : null,
            finding.actions.includes('trim')
              ? h('button', {
                type: 'button',
                className: 'redline-diag-btn',
                'data-redline-diag-trim': key ?? finding.id,
                disabled: !can('trim') || key === null,
                title: key !== null && can('trim') ? undefined : (blockedText ?? t('diag.gate.no-report')),
                onClick: () => { if (key !== null) openConfirm(finding.id, key) },
              }, t('diag.trim'))
              : null,
            finding.actions.includes('keep')
              ? h('button', {
                type: 'button',
                className: 'redline-diag-btn',
                'data-redline-diag-keep': key ?? finding.id,
                disabled: !can('keep') || key === null,
                title: can('keep') ? t('diag.keep.tip') : (blockedText ?? t('diag.gate.no-report')),
                onClick: () => {
                  if (key === null) return
                  void diagnostics.decide('keep', { findingId: finding.id, key })
                },
              }, t('diag.keep'))
              : null,
            finding.actions.includes('dismiss')
              ? h('button', {
                type: 'button',
                className: 'redline-diag-btn',
                'data-redline-diag-dismiss': finding.id,
                disabled: !can('dismiss'),
                title: can('dismiss') ? t('diag.dismiss.tip') : (blockedText ?? t('diag.gate.no-report')),
                onClick: () => { void diagnostics.decide('dismiss', { findingId: finding.id }) },
              }, t('diag.dismiss'))
              : null),
          decision !== null
            ? h('div', { className: 'redline-diag-decided', 'data-redline-diag-decided': decision.action },
              h('span', null, t(`diag.decided.${decision.action}`)),
              decision.reason === '' ? null : h('span', { className: 'redline-diag-reason' }, ' · ' + decision.reason),
              h('button', {
                type: 'button',
                className: 'redline-diag-link',
                'data-redline-diag-undo': key ?? finding.id,
                disabled: !can('clear'),
                onClick: () => {
                  // ⚠️ dismiss 是 **finding 级**决定（宿主键 `finding:<id>`）：撤销它时不能带
                  // sourceKey，否则宿主会去撤销一条根本不存在的行级决定，用户看到"点了没反应"。
                  const target = decision.action === 'dismiss' || key === null
                    ? { findingId: finding.id }
                    : { findingId: finding.id, key }
                  void diagnostics.decide('clear', target)
                },
              }, t('diag.undo')))
            : null,
          overridden
            ? h('div', { className: 'redline-diag-overridden', 'data-redline-diag-trim-overridden': key }, t('diag.trim.overridden'))
            : null,
          failed
            ? h('div', { className: 'redline-diag-locate-failed', 'data-redline-diag-locate-failed': key, role: 'status' },
              h('p', null, t('diag.locate.failed')),
              event === null
                ? h('span', { className: 'redline-diag-cap' }, t('diag.fulltext.unavailable'))
                : h('button', {
                  type: 'button',
                  className: 'redline-diag-link',
                  'data-redline-diag-fulltext': key,
                  onClick: () => { void loadInto(`locate:${key}`, key, event.seq, setTexts, null) },
                }, t('diag.fulltext')),
              h('span', { className: 'redline-diag-cap' }, t('diag.fulltext.hint')),
              null)
            : null,
          key === null ? null : fullTextBlock(key),
          confirm !== null && key !== null && confirm.findingId === finding.id && confirm.key === key ? trimConfirm(finding, key) : null)
      }))
    }

    return h('div', { className: 'redline-card redline-diag', 'data-redline-card': 'diagnostics' },
      h('div', { className: 'redline-card-title' },
        h('span', { className: 'redline-card-title-text' }, t('diag.title')),
        report === null
          ? null
          : h('span', { className: 'redline-card-scale', 'data-redline-diag-summary': String(report.counts.findings) },
            t('diag.summary', { n: report.counts.findings })),
        // 版本提示（`docs/19` §7）：报告用的是哪一版规则与 wire schema —— 决定 stale 的判据之一。
        report === null
          ? null
          : h('span', {
            className: 'redline-diag-version',
            'data-redline-diag-version': `${report.rulesVersion}/${String(report.schemaVersion)}`,
          }, t('diag.version', { rules: report.rulesVersion, schema: report.schemaVersion })),
        // 还没跑过时按钮在下面的 idle 块里（只出现一次）；loading 时不给按钮，避免"重复点击"。
        diagnostics.status === 'loading' || diagnostics.status === 'idle'
          ? null
          : h('button', {
            type: 'button',
            className: 'redline-diag-btn',
            'data-redline-diag-run': '1',
            disabled: diagnostics.busy,
            onClick: runCheckup,
          }, report === null ? t('diag.run') : t('diag.rerun'))),

      diagnostics.status === 'idle'
        ? h('div', { className: 'redline-diag-idle', 'data-redline-diag-idle': '1' },
          h('p', null, t('diag.idle.hint')),
          h('button', {
            type: 'button',
            className: 'redline-diag-btn redline-diag-btn-primary',
            'data-redline-diag-run': 'idle',
            onClick: runCheckup,
          }, t('diag.run')))
        : null,

      diagnostics.status === 'loading'
        ? h('div', { className: 'redline-diag-loading', 'data-redline-diag-loading': '1', role: 'status', 'aria-live': 'polite' }, t('diag.loading'))
        : null,

      diagnostics.error !== null
        ? h('div', { className: 'redline-diag-error', 'data-redline-diag-error': diagnostics.error.code, role: 'alert' },
          errorSentence(t, diagnostics.error.code, diagnostics.error.message))
        : null,

      decisions !== null && decisions.stale
        ? h('div', { className: 'redline-diag-stale', 'data-redline-diag-stale': String(decisions.revision), role: 'status' }, t('diag.stale'))
        : null,

      report !== null && report.incomplete
        ? h('div', { className: 'redline-diag-incomplete', 'data-redline-diag-incomplete': '1', role: 'status' }, t('diag.incomplete'))
        : null,

      blockedText === null || report === null
        ? null
        : h('div', {
          className: 'redline-diag-gate',
          'data-redline-diag-gate': gate.blockedReason ?? '',
          'data-redline-gate-kind': gate.kind,
        }, blockedText),

      noticeBlock,
      coverageBlock,
      countsBlock,
      blockersBlock,

      report !== null && sorted.length === 0
        ? h('div', { className: 'redline-diag-empty', 'data-redline-diag-empty': '1' }, t('diag.empty'))
        : null,

      report !== null && sorted.length > 0
        ? h('div', { className: 'redline-diag-list', role: 'list', 'aria-label': t('diag.title') }, page.visible.map(findingRow))
        : null,

      page.hidden > 0
        ? h('button', {
          type: 'button',
          className: 'redline-diag-btn redline-diag-more',
          'data-redline-diag-more': String(page.hidden),
          'aria-expanded': expanded,
          onClick: () => { setExpanded(true) },
        }, t('diag.more', { n: page.hidden }))
        : null,

      decisions !== null && decisions.entries.length > 0
        ? h('div', { className: 'redline-diag-clear-row' },
          h('span', { className: 'redline-diag-cap' }, t('diag.clear.tip')),
          h('button', {
            type: 'button',
            className: 'redline-diag-btn',
            'data-redline-diag-clear': String(decisions.revision),
            disabled: !can('clear') || diagnostics.busy,
            title: can('clear') ? t('diag.clear.tip') : (blockedText ?? t('diag.gate.no-report')),
            onClick: () => { void diagnostics.clear() },
          }, t('diag.clear')))
        : null)
  }
}

/**
 * 任务完成汇总卡：总耗时 + 总 Token + 四桶构成 + 主任务/子任务明细。
 *
 * 只在摘要带 `completionSummary`（运行 status=completed 且宿主能读会话投影）时渲染；
 * 旧摘要/旧宿主没有这个键 = 返回 null，既有卡片保持原样。
 */

import { createElement as h, type ReactElement } from 'react'
import type { Translate } from '../i18n'
import type { SupervisorStatusSummary } from '../redlineChannel'
import type { SupervisorCompletionSession, SupervisorCompletionSummary } from '../../shared/redline-supervisor'

/** 墙钟耗时：HH:MM:SS，小时不截断（超过两位也照常显示）。 */
export function formatCompletionDuration(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
}

/** Token 千分位格式（不依赖运行环境的 locale）。 */
export function formatCompletionTokens(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const text = String(Math.max(0, value))
  const dot = text.indexOf('.')
  const whole = dot >= 0 ? text.slice(0, dot) : text
  const fraction = dot >= 0 ? text.slice(dot + 1) : undefined
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

function percentOf(part: number | undefined, total: number | undefined): string {
  if (part === undefined || total === undefined || !Number.isFinite(part) || !Number.isFinite(total)) return '—'
  if (total <= 0) return part === 0 ? '0%' : '—'
  const pct = (part / total) * 100
  if (pct >= 10) return `${pct.toFixed(1)}%`
  if (pct >= 1) return `${pct.toFixed(1)}%`
  if (pct > 0) return `${pct.toFixed(2)}%`
  return '0%'
}

function widthOf(part: number | undefined, total: number | undefined): string {
  if (part === undefined || total === undefined || !Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return '0%'
  return `${Math.max(0, Math.min(100, (part / total) * 100))}%`
}

function tokenCellOf(row: SupervisorCompletionSession, pick: (row: SupervisorCompletionSession) => number | undefined): string {
  if (!row.tokensAvailable) return '—'
  const value = pick(row)
  return value === undefined ? '—' : formatCompletionTokens(value)
}

function rowIdentityOf(row: SupervisorCompletionSession, t: Translate): { readonly label: string; readonly purpose?: string } {
  if (row.role === 'main') {
    return { label: row.name ?? t('supervisor.completion.mainName') }
  }
  const label = row.name ?? row.purpose ?? t('supervisor.completion.unnamed')
  return row.name !== undefined && row.purpose !== undefined
    ? { label, purpose: row.purpose }
    : { label }
}

function sessionRowOf(row: SupervisorCompletionSession, index: number, t: Translate): ReactElement {
  const identity = rowIdentityOf(row, t)
  const roleLabel = row.role === 'main' ? t('supervisor.completion.role.main') : t('supervisor.completion.role.subagent')
  return h('tr', {
    key: row.sessionId ?? `row-${index}`,
    className: row.role === 'main' ? 'redline-completion-row-main' : 'redline-completion-row-sub',
    'data-redline-completion-row': row.role,
    ...(row.tokensAvailable ? {} : { 'data-redline-completion-row-missing': '1' }),
  },
  h('td', { className: 'redline-completion-cell-source' },
    h('span', { className: `redline-completion-role redline-completion-role-${row.role}` },
      h('span', { className: 'redline-completion-badge' }, roleLabel),
      h('span', { className: 'redline-completion-name', ...(row.sessionId === undefined ? {} : { title: row.sessionId }) }, identity.label)),
    identity.purpose === undefined
      ? null
      : h('span', { className: 'redline-completion-purpose', 'data-redline-completion-purpose': '1' }, identity.purpose)),
  h('td', { className: 'redline-completion-cell-model' }, row.model ?? '—'),
  h('td', { className: 'redline-completion-num' }, row.elapsedMs === undefined ? '—' : formatCompletionDuration(row.elapsedMs)),
  h('td', { className: 'redline-completion-num' }, tokenCellOf(row, item => item.inputTokens)),
  h('td', { className: 'redline-completion-num' }, tokenCellOf(row, item => item.outputTokens)),
  h('td', { className: 'redline-completion-num' }, tokenCellOf(row, item => item.cacheReadTokens)),
  h('td', { className: 'redline-completion-num' }, tokenCellOf(row, item => item.cacheWriteTokens)),
  h('td', { className: 'redline-completion-num redline-completion-cell-total' },
    row.tokensAvailable ? tokenCellOf(row, item => item.totalTokens) : t('supervisor.completion.unavailable')))
}

function metricOf(label: string, value: string, hint: string, extra?: Record<string, string>): ReactElement {
  return h('div', { className: 'redline-completion-metric', ...extra },
    h('div', { className: 'redline-completion-metric-label' }, label),
    h('div', { className: 'redline-completion-metric-value' }, value),
    h('div', { className: 'redline-completion-metric-hint' }, hint))
}

function legendItemOf(
  key: 'input' | 'output' | 'cacheRead' | 'cacheWrite',
  label: string,
  value: number | undefined,
  total: number | undefined,
  t: Translate,
): ReactElement {
  const amount = value === undefined ? '—' : formatCompletionTokens(value)
  return h('div', { className: 'redline-completion-legend-item', 'data-redline-completion-bucket': key },
    h('div', { className: 'redline-completion-legend-key' },
      h('span', { className: `redline-completion-swatch redline-completion-swatch-${key}` }),
      label),
    h('div', { className: 'redline-completion-legend-value' }, amount),
    h('div', { className: 'redline-completion-legend-pct' },
      value === undefined ? '—' : percentOf(value, total)),
    value === undefined
      ? h('span', { className: 'redline-completion-hidden' }, t('supervisor.completion.unavailable'))
      : null)
}

function completionViewOf(completion: SupervisorCompletionSummary, t: Translate): ReactElement {
  const total = completion.totalTokens
  const unavailableCount = Math.max(
    completion.sessions.filter(row => !row.tokensAvailable).length,
    completion.missingSessions?.length ?? 0,
  )
  const legend: readonly { readonly key: 'input' | 'output' | 'cacheRead' | 'cacheWrite'; readonly label: string; readonly value: number | undefined }[] = [
    { key: 'input', label: t('supervisor.completion.input'), value: completion.inputTokens },
    { key: 'output', label: t('supervisor.completion.output'), value: completion.outputTokens },
    { key: 'cacheRead', label: t('supervisor.completion.cacheRead'), value: completion.cacheReadTokens },
    { key: 'cacheWrite', label: t('supervisor.completion.cacheWrite'), value: completion.cacheWriteTokens },
  ]
  const columns: readonly (readonly [string, string])[] = [
    ['source', t('supervisor.completion.col.source')],
    ['model', t('supervisor.completion.col.model')],
    ['elapsed', t('supervisor.completion.col.elapsed')],
    ['input', t('supervisor.completion.col.input')],
    ['output', t('supervisor.completion.col.output')],
    ['cacheRead', t('supervisor.completion.col.cacheRead')],
    ['cacheWrite', t('supervisor.completion.col.cacheWrite')],
    ['total', t('supervisor.completion.col.total')],
  ]
  const numericColumns = new Set(['elapsed', 'input', 'output', 'cacheRead', 'cacheWrite', 'total'])
  const head = h('thead', null,
    h('tr', null,
      ...columns.map(([key, label]) => h('th', {
        key,
        className: numericColumns.has(key) ? 'redline-completion-num' : undefined,
      }, label))))
  const body = h('tbody', null,
    ...completion.sessions.map((row, index) => sessionRowOf(row, index, t)),
    h('tr', { className: 'redline-completion-row-grand-total', 'data-redline-completion-total-row': '1' },
      h('td', { className: 'redline-completion-cell-source' }, t('supervisor.completion.totalRow')),
      h('td', null, '—'),
      h('td', { className: 'redline-completion-num' }, formatCompletionDuration(completion.elapsedMs)),
      ...(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const).map((key) => {
        const value = completion[key]
        return h('td', {
          key,
          className: 'redline-completion-num',
        }, value === undefined ? '—' : formatCompletionTokens(value))
      })))
  const composition = h('div', { className: 'redline-completion-section' },
    h('div', { className: 'redline-completion-subhead' }, t('supervisor.completion.composition')),
    h('div', { className: 'redline-completion-stack', 'aria-label': t('supervisor.completion.composition') },
      ...legend.map(item => h('div', {
        key: item.key,
        className: `redline-completion-seg redline-completion-seg-${item.key}`,
        style: { width: widthOf(item.value, completion.totalTokens) },
      }))),
    h('div', { className: 'redline-completion-legend' },
      ...legend.map(item => legendItemOf(item.key, item.label, item.value, completion.totalTokens, t))))
  const details = h('div', { className: 'redline-completion-section' },
    h('div', { className: 'redline-completion-subhead' }, t('supervisor.completion.details')),
    h('div', { className: 'redline-completion-tablewrap' },
      h('table', { className: 'redline-completion-table' }, head, body)))
  return h('div', {
    className: 'redline-completion',
    'data-redline-completion-summary': '1',
    'data-redline-completion-complete': completion.complete ? '1' : '0',
  },
  h('div', { className: 'redline-completion-head' },
    h('span', { className: 'redline-completion-title' }, t('supervisor.completion.title')),
    h('span', { className: 'redline-completion-note' }, t('supervisor.completion.noPrice'))),
  h('div', { className: 'redline-completion-metrics' },
    metricOf(t('supervisor.completion.elapsed'), formatCompletionDuration(completion.elapsedMs),
      t('supervisor.completion.elapsedHint'), { 'data-redline-completion-elapsed': '1' }),
    metricOf(t('supervisor.completion.totalTokens'), total === undefined ? '—' : formatCompletionTokens(total),
      t('supervisor.completion.totalTokensHint'), { 'data-redline-completion-total-tokens': '1' })),
  completion.complete
    ? null
    : h('div', {
      className: 'redline-guard-alert redline-guard-alert-warn',
      role: 'status',
      'data-redline-completion-incomplete': '1',
      'data-redline-completion-missing-count': String(unavailableCount),
    }, t('supervisor.completion.incomplete', { count: unavailableCount })),
  composition,
  details)
}

/** 完成汇总视图：只有摘要带 `completionSummary` 时才画。 */
export function SupervisorCompletionSummaryView(props: {
  readonly summary: SupervisorStatusSummary
  readonly t: Translate
}): ReactElement | null {
  const completion = props.summary.completionSummary
  if (completion === undefined) return null
  return completionViewOf(completion, props.t)
}

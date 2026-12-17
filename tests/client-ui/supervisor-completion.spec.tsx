/**
 * 任务完成汇总卡的客户端呈现：dock 与 contextView 状态卡同一份组件。
 * 断言只读 DOM 文本 / data 属性 / boolean，不对 live React 元素做 equality/deep 比较。
 */

import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { makeSupervisorDock } from '../../src/client/components/supervisorDock'
import { makeContextView } from '../../src/client/components/contextView'
import { formatCompletionDuration, formatCompletionTokens } from '../../src/client/components/supervisorCompletion'
import { createContextSettings } from '../../src/client/settings'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import type { SupervisorCompletionSummary } from '../../src/shared/redline-supervisor'
import type { SupervisorStatusSummary } from '../../src/client/redlineChannel'
import { asClientCtx, TestClientCtx } from '../client/helpers/harness'
import { makeKit, mount, text, until } from '../client/helpers/kit'

const kitEn = makeKit('en')
const kitZh = makeKit('zh')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function completionOf(over: Partial<SupervisorCompletionSummary> = {}): SupervisorCompletionSummary {
  return {
    elapsedMs: 3_723_000,
    createdAt: 1_000_000,
    completedAt: 4_723_000,
    inputTokens: 1_234_567,
    outputTokens: 89_012,
    cacheReadTokens: 45_000_000,
    cacheWriteTokens: 678_901,
    totalTokens: 47_002_480,
    complete: true,
    sessions: [
      {
        role: 'main', sessionId: 's-main', model: 'm-main', elapsedMs: 3_723_000,
        inputTokens: 1_000_000, outputTokens: 80_000, cacheReadTokens: 40_000_000, cacheWriteTokens: 600_000,
        totalTokens: 41_680_000, tokensAvailable: true,
      },
      {
        role: 'subagent', sessionId: 's-child', name: 'worker', purpose: '实现功能', model: 'm-child',
        elapsedMs: 120_000, inputTokens: 234_567, outputTokens: 9_012, cacheReadTokens: 5_000_000,
        cacheWriteTokens: 78_901, totalTokens: 5_322_480, tokensAvailable: true,
      },
    ],
    ...over,
  }
}

function summaryOf(over: Partial<SupervisorStatusSummary> = {}): SupervisorStatusSummary {
  return {
    runId: '20261217-completion',
    phase: 'completed',
    status: 'completed',
    goal: '把完成汇总看清楚',
    parallel: 1,
    enforcement: 'enforce',
    done: 1,
    total: 1,
    tasks: [{ id: 'T1', title: '实现', status: 'DONE' }],
    pendingRequests: 0,
    updatedAt: 4_723_000,
    ...over,
  } as SupervisorStatusSummary
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mountDock(summary: SupervisorStatusSummary, kit = kitEn) {
  const Dock = makeSupervisorDock(kit, {
    readSupervisor: async () => ({ ok: true, value: summary }),
    pollMs: 0,
  })
  const m = await mount(h(Dock, { sessionId: 'sess-completion' }))
  await flush()
  return m
}

function completionTextOf(container: ParentNode): string | null {
  const el = container.querySelector<HTMLElement>('[data-redline-completion-summary]')
  return el === null ? null : el.textContent ?? ''
}

describe('completion summary formatting', () => {
  test('duration is HH:MM:SS and hours are never truncated past 99', () => {
    assert.equal(formatCompletionDuration(0), '00:00:00')
    assert.equal(formatCompletionDuration(3_723_000), '01:02:03')
    assert.equal(formatCompletionDuration(360_000_000), '100:00:00')
    assert.equal(formatCompletionDuration(-5), '00:00:00')
  })

  test('tokens use thousands separators', () => {
    assert.equal(formatCompletionTokens(0), '0')
    assert.equal(formatCompletionTokens(1234), '1,234')
    assert.equal(formatCompletionTokens(47_002_480), '47,002,480')
  })
})

describe('SupervisorDock completion summary', () => {
  test('dock shows total elapsed, total tokens, four buckets and main/subtask rows', async () => {
    const m = await mountDock(summaryOf({ completionSummary: completionOf() }))
    const body = completionTextOf(m.container)
    assert.ok(body !== null, 'completion summary renders in the expanded dock body')
    assert.ok(body.includes(DICT_EN['supervisor.completion.title']))
    assert.ok(body.includes('01:02:03'), 'elapsed formatted HH:MM:SS')
    assert.ok(body.includes('47,002,480'), 'total tokens grouped')
    assert.ok(body.includes('1,234,567') && body.includes('89,012') && body.includes('45,000,000') && body.includes('678,901'),
      'all four buckets shown')
    assert.ok(body.includes(DICT_EN['supervisor.completion.input']))
    assert.ok(body.includes(DICT_EN['supervisor.completion.output']))
    assert.ok(body.includes(DICT_EN['supervisor.completion.cacheRead']))
    assert.ok(body.includes(DICT_EN['supervisor.completion.cacheWrite']))
    assert.ok(body.includes('m-main'))
    assert.ok(body.includes('worker'))
    assert.ok(body.includes('实现功能'))
    const rows = m.container.querySelectorAll('[data-redline-completion-row]')
    assert.equal(rows.length, 2, 'one main row + one subtask row')
    assert.equal(rows[0]?.getAttribute('data-redline-completion-row'), 'main')
    assert.equal(rows[1]?.getAttribute('data-redline-completion-row'), 'subagent')
    assert.ok(m.container.querySelector('[data-redline-completion-total-row]') !== null, 'grand total row renders')
    assert.equal(m.container.querySelector('[data-redline-completion-incomplete]'), null, 'complete summary has no warning')
    assert.equal(m.container.querySelector('[data-redline-completion-summary]')?.getAttribute('data-redline-completion-complete'), '1')
    await m.unmount()
  })

  test('incomplete summary shows the warning with missing count and renders missing rows without inventing zeros', async () => {
    const incomplete = completionOf({
      complete: false,
      missingSessions: ['s-child', 's-lost'],
      sessions: [
        {
          role: 'main', sessionId: 's-main', model: 'm-main', elapsedMs: 3_723_000,
          inputTokens: 1_000_000, outputTokens: 80_000, cacheReadTokens: 40_000_000, cacheWriteTokens: 600_000,
          totalTokens: 41_680_000, tokensAvailable: true,
        },
        { role: 'subagent', sessionId: 's-child', name: 'worker', tokensAvailable: false },
      ],
      inputTokens: 1_000_000, outputTokens: 80_000, cacheReadTokens: 40_000_000, cacheWriteTokens: 600_000,
      totalTokens: 41_680_000,
    })
    const m = await mountDock(summaryOf({ completionSummary: incomplete }), kitZh)
    const body = completionTextOf(m.container)
    assert.ok(body !== null)
    const warning = m.container.querySelector<HTMLElement>('[data-redline-completion-incomplete]')
    assert.ok(warning !== null, 'incomplete warning renders')
    assert.equal(warning.getAttribute('data-redline-completion-missing-count'), '2', 'count includes missingSessions ids')
    assert.ok((warning.textContent ?? '').includes(DICT_ZH['supervisor.completion.incomplete'].replace('{count}', '2')))
    assert.ok((warning.textContent ?? '').includes('部分子会话用量不可读，合计可能偏小'))
    const missingRow = m.container.querySelector<HTMLElement>('[data-redline-completion-row-missing]')
    assert.ok(missingRow !== null, 'missing row is marked')
    assert.ok((missingRow.textContent ?? '').includes(DICT_ZH['supervisor.completion.unavailable']))
    assert.equal(m.container.querySelector('[data-redline-completion-summary]')?.getAttribute('data-redline-completion-complete'), '0')
    await m.unmount()
  })

  test('legacy summary without completionSummary renders no completion card', async () => {
    const m = await mountDock(summaryOf())
    assert.equal(completionTextOf(m.container), null, 'old host / old summary has no summary key → no card')
    await m.unmount()
  })
})

const TIMELINE = {
  ok: true,
  current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
  requests: [], events: [], nodes: [], droppedNodes: 0, archive: [],
}

function stubGuardSupervisor(summary: SupervisorStatusSummary): void {
  vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }) => {
    if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (body.op === 'guard.supervisor') {
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, value: summary }) } as Response)
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ ok: false, code: 'redline/unknown-op', message: String(body.op) }),
    } as Response)
  })
}

describe('contextView supervisor status card completion summary', () => {
  test('contextView status card renders the completion summary too', async () => {
    stubGuardSupervisor(summaryOf({ completionSummary: completionOf() }))
    const View = makeContextView(asClientCtx(new TestClientCtx()), kitEn, createContextSettings())
    const m = await mount(h(View, {
      sessionId: 'session-card',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    await until(() => m.container.querySelector('[data-redline-supervisor-card]') !== null, 'status card appears')
    const body = completionTextOf(m.container)
    assert.ok(body !== null, 'completion summary is inside the status card')
    assert.ok(body.includes(DICT_EN['supervisor.completion.title']))
    assert.ok(body.includes('01:02:03'))
    assert.ok(body.includes('47,002,480'))
    assert.ok(body.includes('worker') && body.includes('m-main'))
    assert.equal(m.container.querySelectorAll('[data-redline-completion-row]').length, 2)
    await m.unmount()
  })

  test('contextView legacy completed summary has no completion card', async () => {
    stubGuardSupervisor(summaryOf())
    const View = makeContextView(asClientCtx(new TestClientCtx()), kitEn, createContextSettings())
    const m = await mount(h(View, {
      sessionId: 'session-card-legacy',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    await until(() => m.container.querySelector('[data-redline-supervisor-card]') !== null, 'status card appears')
    assert.equal(completionTextOf(m.container), null)
    await m.unmount()
  })
})

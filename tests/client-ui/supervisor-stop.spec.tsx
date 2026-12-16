/**
 * 停机 / 花费异常 / 子代理被销毁在界面上必须看得见（行为表 P1–P6）。
 *
 * 三条纪律落在断言里：
 *   1. 停机原因与「下一步」不是客户端写的：这里用宿主 runtime-copy.ts 的真实返回值
 *      当输入，卡上出现的就是同一份 copy（客户端换一套说法即红）；
 *   2. 判据只读摘要字段（phase / spend / subagent*），不解析宿主文案猜状态；
 *   3. 旧摘要缺这些字段 = 什么都不画，且不报错（缺省 ≠ 0，缺省 ≠ stopped）。
 */

import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { makeSupervisorDock, shouldAutoExpandSupervisorDock } from '../../src/client/components/supervisorDock'
import { supervisorSummaryOf, type SupervisorStatusSummary } from '../../src/client/redlineChannel'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import {
  progressFuseCopyOf, reviewBlockedCopyOf, spendAlertCopyOf, spendLimitCopyOf,
} from '../../src/host/goal-supervisor/runtime-copy'
import { makeKit, mount, query } from '../client/helpers/kit'
import { openFileVia, sessionFileAddressOf, type ClientCtx } from '../../src/client/services'

const kitEn = makeKit('en')
const kitZh = makeKit('zh')

function summaryOf(over: Partial<SupervisorStatusSummary> = {}): SupervisorStatusSummary {
  return {
    runId: '20261212-stop-run',
    phase: 'running',
    status: 'active',
    goal: '把停机看清楚',
    parallel: 1,
    enforcement: 'warn-only',
    done: 1,
    total: 3,
    currentTaskId: 'T2',
    tasks: [
      { id: 'T1', title: '基线', status: 'DONE' },
      { id: 'T2', title: '拆四模块', status: 'IN_PROGRESS' },
      { id: 'T3', title: '文档收口', status: 'TODO' },
    ],
    pendingRequests: 0,
    updatedAt: 1,
    ...over,
  } as SupervisorStatusSummary
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mountDock(
  summary: SupervisorStatusSummary,
  kit = kitEn,
  deps: { readonly openPath?: (path: string, sessionId?: string) => void } = {},
) {
  const Dock = makeSupervisorDock(kit, {
    readSupervisor: async () => ({ ok: true, value: summary }),
    pollMs: 0,
    ...(deps.openPath === undefined ? {} : { openPath: deps.openPath }),
  })
  const m = await mount(h(Dock, { sessionId: 'sess-stop' }))
  await flushMicrotasks()
  return m
}

/** 一块可见提示的文本；不存在时返回 null（不用 undefined 混同「空字符串」）。 */
function noticeText(m: { container: HTMLElement }, selector: string): string | null {
  const el = m.container.querySelector<HTMLElement>(selector)
  return el === null ? null : el.textContent ?? ''
}

/**
 * 提示是否出现。刻意返回 boolean 而不是元素：断言失败时把**活的 React 元素**塞进
 * assert 的 actual 会让 vitest 的失败序列化吃掉 8GB 内存并杀死 worker
 * （2026-12-12 实测：P4 的变异证据第一次跑就是这样炸的），false 同样能证明「没出现」。
 */
function hasNotice(m: { container: HTMLElement }, selector: string): boolean {
  return m.container.querySelector(selector) !== null
}

describe('P1 · 熔断停机（phase=blocked）', () => {
  test('P1: blocked + stall 显示「已停止」、停在哪条任务、三类信号结果与怎么继续', async () => {
    // 三类检查结果就在宿主 copy 里：客户端只负责把它摆到卡上。
    const fuse = progressFuseCopyOf({
      rounds: 2,
      newChange: false,
      newEvidence: false,
      newCommand: false,
      reason: '探针未全部通过',
      missing: ['P1'],
    })
    const summary = summaryOf({
      phase: 'blocked',
      status: 'active',
      blockCategory: 'human-gate',
      tasks: [
        { id: 'T1', title: '基线', status: 'DONE' },
        { id: 'T2', title: '拆四模块', status: 'BLOCKED', blockedReason: fuse.reason },
      ],
    })
    const m = await mountDock(summary, kitEn)
    const root = query<HTMLElement>(m.container, '[data-redline-supervisor-dock="1"]')
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '1',
      'a stopped run must auto-expand: the stop text may not hide behind a collapsed bar')

    const stopped = noticeText(m, '[data-redline-supervisor-stopped="1"]')
    assert.ok(stopped !== null, 'the stopped area must render for phase=blocked')
    assert.ok(stopped.includes(DICT_EN['supervisor.stopped']), 'the area says 已停止 / Stopped')
    assert.ok(stopped.includes('T2 · 拆四模块'), 'it names the task it stopped at')
    assert.ok(stopped.includes('连续 2 轮没有产生新东西'), 'it quotes the host stop copy')
    assert.ok(stopped.includes('① 工作区/提交 diff：没有新改动'), 'signal 1 (diff) is shown verbatim')
    assert.ok(stopped.includes('② 证据文件：没有新增'), 'signal 2 (evidence) is shown verbatim')
    assert.ok(stopped.includes('③ 命令执行：没有新记录'), 'signal 3 (commands) is shown verbatim')
    assert.ok(stopped.includes('How to continue:'), 'it says how to continue')
    assert.ok(stopped.includes('先补一件真东西'), 'the next step is the host copy, not a client sentence')
    await m.unmount()
  })

  test('P1b: phase=blocked without a recorded reason still says 已停止 (old ledger shape)', async () => {
    const m = await mountDock(summaryOf({
      phase: 'blocked',
      tasks: [
        { id: 'T1', title: '基线', status: 'DONE' },
        { id: 'T2', title: '拆四模块', status: 'BLOCKED' },
      ],
    }), kitEn)
    const stopped = noticeText(m, '[data-redline-supervisor-stopped="1"]')
    assert.ok(stopped !== null)
    assert.ok(stopped.includes(DICT_EN['supervisor.stopped.noReason']), 'a missing reason is said out loud, not invented')
    await m.unmount()
  })

  test('P1c: a blocked milestone review exposes a clickable link to its report', async () => {
    const copy = reviewBlockedCopyOf({
      final: false, round: 1, completed: 3, path: 'review/round-1.md', autoReworkAttempts: 5,
    })
    const reportPath = '/tmp/guard-run/review/round-1.md'
    const opened: string[] = []
    const m = await mountDock(summaryOf({
      phase: 'blocked',
      status: 'blocked',
      blockedReason: copy.reason,
      goalBlockKind: 'milestone',
      reviewReportPath: reportPath,
    }), kitZh, { openPath: (path) => { opened.push(path) } })
    const button = m.container.querySelector<HTMLButtonElement>('[data-redline-supervisor-review-report="1"]')
    assert.ok(button !== null, 'the stop card must render a report link when the host provides its path')
    assert.equal(button.textContent, DICT_ZH['supervisor.stopped.openReviewReport'])
    assert.equal(button.title, reportPath, 'the full absolute path is available as a tooltip')
    await act(async () => { button.click() })
    assert.deepEqual(opened, [reportPath], 'clicking opens the exact report file the host named')
    await m.unmount()
  })

  test('P1d: an old summary without reviewReportPath renders no dead link', async () => {
    const copy = reviewBlockedCopyOf({ final: false, round: 1, completed: 3, path: 'review/round-1.md' })
    const m = await mountDock(summaryOf({
      phase: 'blocked', status: 'blocked', blockedReason: copy.reason, goalBlockKind: 'milestone',
    }), kitZh, { openPath: () => {} })
    assert.equal(hasNotice(m, '[data-redline-supervisor-review-report="1"]'), false)
    assert.ok((noticeText(m, '[data-redline-supervisor-stopped="1"]') ?? '').includes('review/round-1.md'),
      'the legacy reason text still carries the relative path')
    await m.unmount()
  })


  test('P1f: the report link prefers the right-sidebar session preview', async () => {
    const copy = reviewBlockedCopyOf({ final: false, round: 1, completed: 3, path: 'review/round-1.md', autoReworkAttempts: 5 })
    const reportPath = '/tmp/guard-run/review/round-1.md'
    const opened: string[] = []
    const rpcCalls: string[] = []
    const services: Record<string, unknown> = {
      sidebarRight: { openResource: (address: string) => { opened.push(address) } },
      connection: { rpc: { call: (_channel: string, endpoint: string) => { rpcCalls.push(endpoint); return Promise.resolve({ ok: true }) } } },
    }
    const ctx = { get: (name: string) => services[name] } as unknown as ClientCtx
    const opener = openFileVia(ctx)
    assert.ok(opener !== undefined)
    const m = await mountDock(summaryOf({
      phase: 'blocked', status: 'blocked', blockedReason: copy.reason, goalBlockKind: 'milestone', reviewReportPath: reportPath,
    }), kitZh, { openPath: (path, sessionId) => { opener(path, sessionId) } })
    const button = m.container.querySelector<HTMLButtonElement>('[data-redline-supervisor-review-report="1"]')
    assert.ok(button !== null)
    await act(async () => { button.click() })
    assert.deepEqual(opened, [sessionFileAddressOf('sess-stop', reportPath)])
    assert.deepEqual(opened, ['dsh-resource://file/session/sess-stop//tmp/guard-run/review/round-1.md'])
    assert.deepEqual(rpcCalls, [], 'sidebar preview wins over the desktop opener')
    await m.unmount()
  })

  test('P1g: a refusing or missing sidebar falls back to desktopFiles/open', async () => {
    const copy = reviewBlockedCopyOf({ final: false, round: 1, completed: 3, path: 'review/round-1.md', autoReworkAttempts: 5 })
    const reportPath = '/tmp/guard-run/review/round-1.md'
    for (const sidebar of [undefined, { openResource: () => { throw new Error('refused') } }]) {
      const rpcCalls: { endpoint: string; payload: unknown }[] = []
      const services: Record<string, unknown> = {
        connection: {
          rpc: {
            call: (_channel: string, endpoint: string, payload: unknown) => {
              rpcCalls.push({ endpoint, payload })
              return Promise.resolve({ ok: true, value: { opened: true } })
            },
          },
        },
      }
      if (sidebar !== undefined) services.sidebarRight = sidebar
      const ctx = { get: (name: string) => services[name] } as unknown as ClientCtx
      const opener = openFileVia(ctx)
      assert.ok(opener !== undefined)
      const m = await mountDock(summaryOf({
        phase: 'blocked', status: 'blocked', blockedReason: copy.reason, goalBlockKind: 'milestone', reviewReportPath: reportPath,
      }), kitZh, { openPath: (path, sessionId) => { opener(path, sessionId) } })
      const button = m.container.querySelector<HTMLButtonElement>('[data-redline-supervisor-review-report="1"]')
      assert.ok(button !== null)
      await act(async () => {
        button.click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      assert.deepEqual(rpcCalls, [{
        endpoint: 'desktopFiles/open',
        payload: { args: { request: { path: reportPath } } },
      }])
      await m.unmount()
    }
  })

  test('P1h: desktopFiles/open failure falls back to the legacy session opener', async () => {
    const copy = reviewBlockedCopyOf({ final: false, round: 1, completed: 3, path: 'review/round-1.md', autoReworkAttempts: 5 })
    const reportPath = '/tmp/guard-run/review/round-1.md'
    for (const failure of ['non-ok', 'throw'] as const) {
      const rpcCalls: string[] = []
      const services: Record<string, unknown> = {
        connection: {
          rpc: {
            call: (_channel: string, endpoint: string) => {
              rpcCalls.push(endpoint)
              if (endpoint === 'desktopFiles/open') {
                return failure === 'throw' ? Promise.reject(new Error('missing')) : Promise.resolve({ ok: false })
              }
              return Promise.resolve({ ok: true, value: { opened: true } })
            },
          },
        },
      }
      const ctx = { get: (name: string) => services[name] } as unknown as ClientCtx
      const opener = openFileVia(ctx)
      assert.ok(opener !== undefined)
      const m = await mountDock(summaryOf({
        phase: 'blocked', status: 'blocked', blockedReason: copy.reason, goalBlockKind: 'milestone', reviewReportPath: reportPath,
      }), kitZh, { openPath: (path, sessionId) => { opener(path, sessionId) } })
      const button = m.container.querySelector<HTMLButtonElement>('[data-redline-supervisor-review-report="1"]')
      assert.ok(button !== null)
      await act(async () => {
        button.click()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      assert.deepEqual(rpcCalls, ['desktopFiles/open', 'session/openWorkspacePath'], failure)
      await m.unmount()
    }
  })
  test('P1e: the summary parser keeps only a real string for reviewReportPath', () => {
    const base = summaryOf()
    assert.equal(supervisorSummaryOf({ ...base, reviewReportPath: '/runs/a/review/round-1.md' })?.reviewReportPath,
      '/runs/a/review/round-1.md')
    assert.equal(supervisorSummaryOf({ ...base, reviewReportPath: 123 })?.reviewReportPath, undefined)
    assert.equal(supervisorSummaryOf({ ...base, reviewReportPath: '   ' })?.reviewReportPath, undefined)
    assert.equal(supervisorSummaryOf(base)?.reviewReportPath, undefined, 'legacy host omits the key')
  })
})

describe('P2 · 花费提醒（只提醒不停）', () => {
  test('P2: over 2x estimate while running shows the alert and never says 已停止', async () => {
    const alert = spendAlertCopyOf({ estimate: 100_000, actual: 210_000 })
    const m = await mountDock(summaryOf({
      phase: 'running',
      status: 'active',
      spend: { actual: 210_000, estimate: 100_000, alert },
    }), kitEn)
    const text = noticeText(m, '[data-redline-supervisor-spend-alert="1"]')
    assert.ok(text !== null, 'the spend alert must be on the card')
    assert.ok(text.includes('100,000'), 'it names the estimate')
    assert.ok(text.includes('210,000'), 'it names the actual spend')
    assert.ok(text.includes('运行不会因为这条提醒停下'), 'it says the run keeps going')
    assert.equal(hasNotice(m, '[data-redline-supervisor-stopped="1"]'), false,
      'an alert is not a stop: no stopped area')
    await m.unmount()
  })
})

describe('P3 · 子代理被销毁', () => {
  test('P3: a disposed count renders the count and the consequence, in Chinese', async () => {
    const m = await mountDock(summaryOf({
      phase: 'running',
      subagentCount: 3,
      subagentDisposed: 2,
    }), kitZh)
    const text = noticeText(m, '[data-redline-supervisor-subagent-disposed="1"]')
    assert.ok(text !== null, 'disposed subagents must be visible, not only in state.jsonl')
    assert.ok(text.includes('有 2 个子代理被销毁'), 'it names how many were disposed')
    assert.ok(text.includes('它们的会话已结束'), 'it says the sessions ended')
    assert.ok(text.includes('台账里有调用栈'), 'it says where the stack lives')
    await m.unmount()
  })

  test('P3b: the host today only reports true (count unknown) and that still renders', async () => {
    const m = await mountDock(summaryOf({
      phase: 'running',
      subagentCount: 1,
      subagentDisposed: true,
    }), kitZh)
    const text = noticeText(m, '[data-redline-supervisor-subagent-disposed="1"]')
    assert.ok(text !== null)
    assert.equal(text, DICT_ZH['supervisor.subagentDisposed'], 'no fabricated number when the host does not send one')
    await m.unmount()
  })
})

describe('P4 · 正常运行的安静', () => {
  test('P4: running with no anomaly renders none of the three areas', async () => {
    const m = await mountDock(summaryOf({ phase: 'running', status: 'active' }), kitEn)
    assert.equal(hasNotice(m, '[data-redline-supervisor-stopped="1"]'), false)
    assert.equal(hasNotice(m, '[data-redline-supervisor-spend-alert="1"]'), false)
    assert.equal(hasNotice(m, '[data-redline-supervisor-subagent-disposed="1"]'), false)
    const body = noticeText(m, '[data-redline-supervisor-dock-body="1"]')
    assert.ok(body === null || !body.includes(DICT_EN['supervisor.stopped']), 'a healthy run never says Stopped')
    await m.unmount()
  })
})

describe('P5 · 旧数据不炸', () => {
  test('P5: a legacy summary (no phase / spend / subagent keys) keeps its old blocked row and adds nothing', async () => {
    const legacy = supervisorSummaryOf({
      runId: '20261101-legacy-run',
      status: 'blocked',
      goal: '老台账',
      parallel: 1,
      enforcement: 'warn-only',
      done: 0,
      total: 1,
      currentTaskId: 'T1',
      tasks: [{ id: 'T1', title: '旧任务', status: 'BLOCKED', blockedReason: '评估器不可用' }],
      blockedReason: '评估器不可用',
      pendingRequests: 0,
      updatedAt: 1,
    })
    assert.ok(legacy !== null)
    const m = await mountDock(legacy as SupervisorStatusSummary, kitEn)
    const body = noticeText(m, '[data-redline-supervisor-dock-body="1"]')
    assert.ok(body !== null)
    assert.ok(body.includes(DICT_EN['supervisor.blocked'].replace('{reason}', '评估器不可用')),
      'old data keeps rendering the historical row')
    assert.equal(hasNotice(m, '[data-redline-supervisor-stopped="1"]'), false,
      'without the new phase field nothing claims the run was stopped by the new path')
    assert.equal(hasNotice(m, '[data-redline-supervisor-spend-alert="1"]'), false)
    assert.equal(hasNotice(m, '[data-redline-supervisor-subagent-disposed="1"]'), false)
    await m.unmount()
  })

  test('P5 wire: malformed subagent keys are dropped, never turned into a notice', () => {
    const base = {
      runId: 'r1', status: 'active', goal: 'g', parallel: 1, enforcement: 'warn-only',
      done: 0, total: 1, tasks: [{ id: 'T1', title: 't', status: 'TODO' }], pendingRequests: 0, updatedAt: 1,
    }
    const junk = supervisorSummaryOf({ ...base, subagentCount: -1, subagentDisposed: 'yes' })
    assert.ok(junk !== null)
    assert.equal('subagentCount' in junk, false, 'a negative count is not a fact')
    assert.equal('subagentDisposed' in junk, false, 'a string is not a disposal fact')
    const legacy = supervisorSummaryOf(base)
    assert.ok(legacy !== null)
    assert.equal('spend' in legacy, false)
    assert.equal('phase' in legacy, false, 'an old host reply simply has no phase key')
  })
})

describe('P6 · 硬上限停机点名两个数', () => {
  test('P6: a spend-limit stop names the cap and the actual spend', async () => {
    const stop = spendLimitCopyOf({ limit: 500_000, actual: 600_000 })
    const m = await mountDock(summaryOf({
      phase: 'blocked',
      status: 'blocked',
      goalBlockKind: 'spend-limit',
      blockedReason: stop.reason,
      spend: { actual: 600_000, limit: 500_000, stopReason: stop.reason },
    }), kitEn)
    const stopped = noticeText(m, '[data-redline-supervisor-stopped="1"]')
    assert.ok(stopped !== null)
    assert.ok(stopped.includes('500,000'), 'the cap is named')
    assert.ok(stopped.includes('600,000'), 'the actual spend is named')
    assert.ok(stopped.includes('上限') && stopped.includes('实际已花'), 'both numbers are labelled')
    assert.ok(stopped.includes('发车人确认'), 'the next step is the host copy')
    await m.unmount()
  })
})

describe('dock auto-expand policy for the three new facts', () => {
  test('each new fact expands the dock; a healthy run still does not', () => {
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ phase: 'running' })), false)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ phase: 'blocked' })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({
      phase: 'running',
      spend: { actual: 210_000, estimate: 100_000, alert: 'alert' },
    })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ phase: 'running', subagentDisposed: true })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ phase: 'running', subagentDisposed: 2 })), true)
  })
})

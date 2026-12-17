// review-execution P2-2 · 状态卡「继续」对 insufficient 重试审阅、对 fail 才显式放行。
// 只断言可观察的发送体与按钮文案，不读组件内部状态。
import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { expireActionNoticesOf, makeContextView } from '../../src/client/components/contextView'
import { makeSupervisorDock } from '../../src/client/components/supervisorDock'
import {
  endMergeAction, mergeActionBusyOf, mergeActionSummaryObservationOf, notifyMergeActionRefresh,
  startMergeAction, subscribeMergeActionRefresh,
} from '../../src/client/components/mergeActionBus'
import { createContextSettings } from '../../src/client/settings'
import { DICT_EN } from '../../src/client/i18n'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { asClientCtx, TestClientCtx } from '../client/helpers/harness'
import { click, makeKit, mount, text, until, type Mounted } from '../client/helpers/kit'

const kit = makeKit()

const TIMELINE = {
  ok: true,
  current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
  requests: [], events: [], nodes: [], droppedNodes: 0, archive: [],
}

function cardSummaryOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-review-gate',
    phase: 'blocked',
    status: 'blocked',
    guardTier: 'supervised',
    goal: '把交付验完',
    parallel: 1,
    enforcement: 'warn-only',
    done: 1,
    total: 2,
    tasks: [
      { id: 'T1', title: '一', status: 'DONE' },
      { id: 'T2', title: '二', status: 'TODO' },
    ],
    pendingRequests: 0,
    updatedAt: 1_700_000_000_000,
    agentLive: true,
    ...over,
  }
}

function stubSupervisor(
  summary: Record<string, unknown> | (() => Record<string, unknown>),
  onCall: (body: Record<string, unknown>) => Record<string, unknown> | undefined,
): void {
  vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }) => {
    if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const custom = onCall(body)
    if (custom !== undefined) return Promise.resolve({ ok: true, json: async () => custom } as Response)
    if (body.op === 'guard.supervisor') {
      const value = typeof summary === 'function' ? summary() : summary
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, value }) } as Response)
    }
    return Promise.resolve({ ok: true, json: async () => ({ ok: false, code: 'redline/unknown-op', message: String(body.op) }) } as Response)
  })
}

async function mountStatusCard(
  summary: Record<string, unknown> | (() => Record<string, unknown>),
  onCall: (body: Record<string, unknown>) => Record<string, unknown> | undefined,
): Promise<Mounted> {
  stubSupervisor(summary, onCall)
  const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
  const m = await mount(h(View, {
    sessionId: 'session-card',
    useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
  } as never))
  await until(
    () => m.container.querySelector('[data-redline-supervisor-card]') !== null,
    '督导状态卡没有渲染出来：' + text(m.container).slice(0, 200),
  )
  return m
}

describe('P2-2 · 审阅闸门继续交互', () => {
  test('insufficient：一次普通继续即重试审阅，不发送 overrideMilestone', async () => {
    const calls: Record<string, unknown>[] = []
    const summary = cardSummaryOf({
      goalBlockKind: 'milestone',
      blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论，本批尚未被证明通过',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
      blockCategory: 'evidence-gap',
      suggestedActionId: 'review',
    })
    const m = await mountStatusCard(summary, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') {
        return {
          ok: true,
          value: cardSummaryOf({ status: 'active', phase: 'running', tasks: [{ id: 'T1', title: '一', status: 'DONE' }] }),
        }
      }
      return undefined
    })
    const btn = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(btn !== null, '阻塞的审阅闸门必须提供继续按钮')
    assert.doesNotMatch(text(btn), /Override milestone|人工放行/i, 'insufficient 不能展示人工放行文案')
    assert.match(text(btn), /继续运行（重试审阅）|Continue \(retry review\)/, '普通继续按钮明确是重试审阅')
    const overrideBtn = m.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement | null
    assert.ok(overrideBtn !== null, 'insufficient 也必须有一条显式人工放行入口')
    assert.match(text(overrideBtn), /人工放行本轮|Override this round/, '显式放行有清晰且不同的文案')
    await click(btn)
    const sent = calls.filter(call => call.op === 'guard.continue')
    assert.equal(sent.length, 1, '一次点击就发送普通继续，不需要二次确认')
    assert.notEqual(sent[0]?.overrideMilestone, true, 'insufficient 绝不能携带 overrideMilestone')
    await m.unmount()
  })

  test('insufficient：显式「人工放行本轮」二次确认后才发送 overrideMilestone: true', async () => {
    const calls: Record<string, unknown>[] = []
    const summary = cardSummaryOf({
      goalBlockKind: 'milestone',
      blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论，本批尚未被证明通过',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
    })
    const m = await mountStatusCard(summary, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') {
        return {
          ok: true,
          value: cardSummaryOf({ status: 'active', phase: 'running', tasks: [{ id: 'T1', title: '一', status: 'DONE' }] }),
        }
      }
      return undefined
    })
    const overrideBtn = m.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement | null
    assert.ok(overrideBtn !== null, 'insufficient 必须提供显式人工放行本轮按钮')
    assert.match(text(overrideBtn), /人工放行本轮|Override this round/)
    await click(overrideBtn)
    assert.equal(calls.filter(call => call.op === 'guard.continue').length, 0, '首次点击只进入确认态')
    assert.match(text(overrideBtn), /再点一次确认放行本轮|Click again to confirm overriding this round/)
    await click(overrideBtn)
    const sent = calls.filter(call => call.op === 'guard.continue')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.overrideMilestone, true, '显式放行带 overrideMilestone: true')
    await m.unmount()
  })

  test('fail 耗尽：仍需二次确认并发送 overrideMilestone: true', async () => {
    const calls: Record<string, unknown>[] = []
    const summary = cardSummaryOf({
      goalBlockKind: 'milestone',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
      blockCategory: 'human-gate',
      suggestedActionId: 'review',
    })
    const m = await mountStatusCard(summary, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') {
        return {
          ok: true,
          value: cardSummaryOf({ status: 'active', phase: 'running', tasks: [{ id: 'T1', title: '一', status: 'DONE' }] }),
        }
      }
      return undefined
    })
    const btn = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(btn !== null, 'fail 闸门必须提供人工放行按钮')
    assert.equal(text(btn), DICT_EN['supervisor.stopped.review.override'],
      'fail/旧台账的人工放行按钮与指引同文')
    assert.equal(m.container.querySelector('[data-redline-supervisor-override]') !== null, true)
    await click(btn)
    assert.equal(calls.filter(call => call.op === 'guard.continue').length, 0, '首次点击只进入确认态')
    assert.equal(text(btn), DICT_EN['supervisor.stopped.review.overrideArmed'],
      'fail/旧台账的武装文案与「人工放行本轮」同一套键')
    await click(btn)
    const sent = calls.filter(call => call.op === 'guard.continue')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.overrideMilestone, true, 'fail 仍保持显式人工放行语义')
    await m.unmount()
  })

  test('P2-1: 先点回退一次再点普通继续，回退不得仍处于确认态', async () => {
    const calls: Record<string, unknown>[] = []
    const summary = cardSummaryOf({
      goalBlockKind: 'milestone',
      blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
    })
    const active = cardSummaryOf({ status: 'active', phase: 'running' })
    const m = await mountStatusCard(summary, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') return { ok: true, value: active }
      return undefined
    })
    const rollback = m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
    assert.ok(rollback !== null)
    await click(rollback)
    assert.match(text(rollback), /Click again to confirm rollback/, '第一次点击回退进入确认态')
    const resume = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(resume !== null)
    await click(resume)
    assert.equal(calls.filter(call => call.op === 'guard.continue').length, 1, '普通继续已发送')
    const rollbackAfter = m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
    assert.ok(rollbackAfter !== null, '继续后仍可看到回退入口')
    assert.equal(text(rollbackAfter), DICT_EN['supervisor.rollback'],
      '继续动作开始后回退确认态必须清零，不能一次点击就回退')
    await click(rollbackAfter)
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '再次点击回退只进入确认态，不直接执行 guard.rollback')
    await m.unmount()
  })

  test('P2-1: 先点回退一次再点人工放行，回退与放行确认态互斥', async () => {
    const calls: Record<string, unknown>[] = []
    const summary = cardSummaryOf({
      goalBlockKind: 'milestone',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
    })
    const active = cardSummaryOf({ status: 'active', phase: 'running' })
    const m = await mountStatusCard(summary, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') return { ok: true, value: active }
      return undefined
    })
    const rollback = m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
    const resume = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(rollback !== null && resume !== null)
    await click(rollback)
    assert.match(text(rollback), /Click again to confirm rollback/)
    await click(resume)
    assert.equal(calls.filter(call => call.op === 'guard.continue').length, 0, '首次点击只武装放行')
    assert.equal(text(m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement),
      DICT_EN['supervisor.rollback'], '武装放行必须清掉回退确认态')
    await click(m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement)
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0, '回退只重新进入确认态')
    await m.unmount()
  })

  test('武装放在统一确认态里：换气与回退互斥，动作开始/快照更新即清零', async () => {
    const calls: Record<string, unknown>[] = []
    let active = cardSummaryOf({
      status: 'active',
      phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed' },
    })
    const m = await mountStatusCard(() => active, (body) => {
      calls.push(body)
      if (body.op === 'guard.continue') return { ok: true, value: active }
      return undefined
    })
    const breatheBtn = (): HTMLButtonElement => m.container.querySelector('[data-redline-supervisor-breathe]') as HTMLButtonElement
    const rollbackBtn = (): HTMLButtonElement => m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    const resumeBtn = (): HTMLButtonElement => m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement
    assert.ok(breatheBtn() !== null && rollbackBtn() !== null && resumeBtn() !== null)
    await click(breatheBtn())
    assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'], '换气首次点击进入确认态')
    await click(rollbackBtn())
    assert.equal(text(breatheBtn()), DICT_EN['supervisor.breathe'], '武装回退必须清掉换气确认态')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'])
    await click(breatheBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '武装换气必须清掉回退确认态')
    assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'])
    await click(resumeBtn())
    assert.equal(calls.filter(call => call.op === 'guard.continue').length, 1, '普通继续已发送')
    assert.equal(text(breatheBtn()), DICT_EN['supervisor.breathe'], '动作开始后换气确认态必须清零')
    // 真正驱动一次轮询快照更新（visibilitychange 触发宿主重读），确认换气与回退
    // 两个确认态都不跨快照残留。
    await click(breatheBtn())
    assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'], '再次点击换气进入确认态')
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '回退进入确认态')
    active = cardSummaryOf({
      status: 'active',
      phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed' },
      updatedAt: 1_700_000_000_001,
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await until(
      () => text(breatheBtn()) === DICT_EN['supervisor.breathe']
        && text(rollbackBtn()) === DICT_EN['supervisor.rollback'],
      '轮询带来新快照后换气与回退确认态必须清零',
    )
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '快照更新后再点回退只进入确认态，不直接执行 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '快照更新后的首次点击只武装回退')
    await m.unmount()
  })

  test('P2-1: 完成运行轮询已停，先武装回退再清理成功后刷新必须清零确认态', async () => {
    const calls: Record<string, unknown>[] = []
    let current = cardSummaryOf({
      status: 'completed',
      phase: 'completed',
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
      merged: {
        from: 'guard/run-review-gate', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
        mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
      },
    })
    const m = await mountStatusCard(() => current, (body) => {
      calls.push(body)
      if (body.op === 'guard.cleanup') {
        // 清理成功后宿主摘要多出 cleaned；随后 onRefresh → refreshSupervisorNow 重读。
        current = cardSummaryOf({
          ...current,
          cleaned: { at: 1_700_000_000_001, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
        })
        return { ok: true, value: { runId: 'run-review-gate', alreadyClean: false, cleaned: current.cleaned } }
      }
      return undefined
    })
    const rollbackBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    const cleanupBtn = (): HTMLButtonElement | null =>
      m.container.querySelector('[data-testid="cleanup-run"]')
    assert.ok(cleanupBtn() !== null, '已合并未清理的完工卡必须给出清理入口')
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '第一次点击回退进入确认态')
    await click(cleanupBtn() as HTMLButtonElement)
    await until(
      () => m.container.querySelector('[data-testid="cleanup-done"]') !== null,
      '清理成功后的宿主刷新没有到达',
    )
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'],
      '清理触发的快照刷新必须清零回退确认态')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '刷新后第一次点击回退只能进入确认态，不得直接执行 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '刷新后点击回退进入确认态')
    await m.unmount()
  })

  test('P2-1 r6: 清理失败后先前武装的回退确认态必须清零，下一次点击只重新武装', async () => {
    const calls: Record<string, unknown>[] = []
    const current = cardSummaryOf({
      status: 'completed',
      phase: 'completed',
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
      merged: {
        from: 'guard/run-review-gate', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
        mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
      },
    })
    const m = await mountStatusCard(() => current, (body) => {
      calls.push(body)
      if (body.op === 'guard.cleanup') {
        return { ok: false, code: 'redline/dirty', message: '工作树有未提交改动（dirty）' }
      }
      return undefined
    })
    const rollbackBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    const cleanupBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '第一次点击回退进入确认态')
    await click(cleanupBtn())
    await until(
      () => m.container.querySelector('[data-testid="cleanup-error"]') !== null,
      '清理失败文案没有出现',
    )
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'],
      '清理一开始就必须清零此前武装的回退确认态，失败后也不得残留')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '清理失败后第一次点击回退只能重新武装，不得直接执行 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '重新点击进入确认态')
    await m.unmount()
  })

  test('P2-1 r6: 合并失败后先前武装的回退确认态必须清零，下一次点击只重新武装', async () => {
    const calls: Record<string, unknown>[] = []
    const current = cardSummaryOf({
      status: 'completed',
      phase: 'completed',
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
    })
    const m = await mountStatusCard(() => current, (body) => {
      calls.push(body)
      if (body.op === 'guard.merge.preview') {
        return {
          ok: true,
          value: {
            canMerge: true, reasonCode: 'ready', runId: 'run-review-gate',
            sourceBranch: 'guard/run-review-gate', sourceHeadSha: 'a'.repeat(40),
            targetBranch: 'dev', targetHeadSha: 'b'.repeat(40), aheadCount: 1,
            conflictFiles: [], dirtyFiles: [], mergeToken: 'tok-dev',
            commandPreview: 'git merge guard/run-review-gate',
          },
        }
      }
      if (body.op === 'guard.merge.apply') {
        return { ok: false, code: 'redline/merge-conflict', message: '合并冲突：a.ts' }
      }
      return undefined
    })
    const rollbackBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '第一次点击回退进入确认态')
    await click(m.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement)
    await until(
      () => m.container.querySelector('[data-testid="merge-confirm"]') !== null,
      '合并预览弹窗没有出现',
    )
    await click(m.container.querySelector('[data-testid="merge-confirm"]') as HTMLButtonElement)
    await until(
      () => m.container.querySelector('[data-testid="merge-apply-error"]') !== null,
      '合并失败文案没有出现',
    )
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'],
      '确认合并一开始就必须清零此前武装的回退确认态，失败后也不得残留')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '合并失败后第一次点击回退只能重新武装，不得直接执行 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '重新点击进入确认态')
    await m.unmount()
  })

  test('P2-1 r6: 刷新读失败时确认态已清零，不依赖 readSupervisor 成功', async () => {
    const calls: Record<string, unknown>[] = []
    let supervisorReads = 0
    const current = cardSummaryOf({
      status: 'completed',
      phase: 'completed',
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
      merged: {
        from: 'guard/run-review-gate', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
        mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
      },
    })
    const m = await mountStatusCard(() => current, (body) => {
      calls.push(body)
      if (body.op === 'guard.cleanup') {
        return { ok: true, value: { runId: 'run-review-gate', alreadyClean: false } }
      }
      if (body.op === 'guard.supervisor') {
        supervisorReads += 1
        if (supervisorReads > 1) return { ok: false, code: 'redline/internal', message: '刷新读取失败' }
      }
      return undefined
    })
    const rollbackBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '第一次点击回退进入确认态')
    await click(m.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement)
    await until(
      () => text(rollbackBtn()) === DICT_EN['supervisor.rollback'],
      '清理成功后的刷新即使读失败，也必须先清零回退确认态',
    )
    assert.equal(supervisorReads > 1, true, '清理成功后确实发起了刷新读取')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '刷新读失败后第一次点击回退只能重新武装，不得直接执行 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '重新点击进入确认态')
    await m.unmount()
  })

  test('P2-1 r6: 清理在途时回退按钮被禁用且武装态清零，结算后解除禁用', async () => {
    const calls: Record<string, unknown>[] = []
    let releaseCleanup: (() => void) | null = null
    let current = cardSummaryOf({
      status: 'completed',
      phase: 'completed',
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
      merged: {
        from: 'guard/run-review-gate', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
        mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
      },
    })
    const fetchStub = (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.cleanup') {
        return new Promise<Response>((resolve) => {
          releaseCleanup = () => {
            current = cardSummaryOf({
              ...current,
              cleaned: { at: 1_700_000_000_001, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
            })
            resolve({ ok: true, json: async () => ({ ok: true, value: { runId: 'run-review-gate', alreadyClean: false } }) } as Response)
          }
        })
      }
      if (body.op === 'guard.supervisor') {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, value: current }) } as Response)
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: false, code: 'redline/unknown-op', message: String(body.op) }) } as Response)
    }
    vi.stubGlobal('fetch', fetchStub)
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const m = await mount(h(View, {
      sessionId: 'session-card',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    await until(
      () => m.container.querySelector('[data-redline-supervisor-card]') !== null,
      '督导状态卡没有渲染出来',
    )
    const rollbackBtn = (): HTMLButtonElement =>
      m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
    await click(rollbackBtn())
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '第一次点击回退进入确认态')
    await click(m.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement)
    await until(() => releaseCleanup !== null, '清理请求没有发出')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '清理一开始回退确认态即清零')
    assert.equal(rollbackBtn().disabled, true, '清理在途时回退按钮必须禁用，不得并发触发不可逆动作')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '清理在途时点击回退不得发送 guard.rollback')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '清理在途时点击回退不得进入确认态')
    await act(async () => {
      releaseCleanup?.()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await until(
      () => m.container.querySelector('[data-testid="cleanup-done"]') !== null,
      '清理成功后的宿主刷新没有到达',
    )
    assert.equal(rollbackBtn().disabled, false, '清理结算后回退按钮重新可用')
    assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '刷新后仍保持未武装')
    await click(rollbackBtn())
    assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
      '清理结算后第一次点击回退只能重新武装')
    await m.unmount()
  })

  test('P3-1 r6: expireActionNoticesOf 统一判定旧动作提示过期与解除阻塞', () => {
    type SummaryArg = NonNullable<Parameters<typeof expireActionNoticesOf>[1]>
    const summary = (over: Record<string, unknown>): SummaryArg => cardSummaryOf(over) as never
    const active = summary({ status: 'active', phase: 'running', done: 1 })
    const completed = summary({ status: 'completed', phase: 'completed', done: 2 })
    const blocked = summary({
      status: 'blocked', phase: 'blocked', done: 1, blockedReason: '阻塞',
    })
    const unblocked = summary({ status: 'active', phase: 'running', done: 1 })
    const stillBlocked = summary({
      status: 'active', phase: 'running', done: 1,
      tasks: [{ id: 'T1', title: '一', status: 'BLOCKED' }],
    })
    assert.deepEqual(expireActionNoticesOf({ status: 'active', done: 1 }, null), { stale: true, unblocked: false },
      '运行消失（null）让旧提示过期')
    assert.deepEqual(expireActionNoticesOf({ status: 'active', done: 1 }, completed), { stale: true, unblocked: false },
      'completed 让旧提示过期')
    assert.deepEqual(expireActionNoticesOf({ status: 'active', done: 1 }, active), { stale: false, unblocked: false },
      '未前进且未完成时提示保留')
    assert.deepEqual(expireActionNoticesOf({ status: 'active', done: 1 }, { ...active, done: 2 }),
      { stale: true, unblocked: false }, 'done 前进让旧提示过期')
    assert.deepEqual(expireActionNoticesOf({ status: 'blocked', done: 1 }, blocked), { stale: false, unblocked: false },
      '仍处于阻塞时拒绝提示保留')
    assert.deepEqual(expireActionNoticesOf({ status: 'blocked', done: 1 }, unblocked), { stale: false, unblocked: true },
      '阻塞被解除（状态非 blocked 且无 blockedReason/BLOCKED 任务）时判为 unblocked')
    assert.deepEqual(expireActionNoticesOf({ status: 'blocked', done: 1 }, stillBlocked),
      { stale: false, unblocked: false }, '仍有 BLOCKED 任务时不算解除阻塞')
    assert.deepEqual(expireActionNoticesOf(null, unblocked), { stale: false, unblocked: false },
      '没有阻塞基线就不算解除阻塞')
  })
})

/**
 * 已合并未清理的完工摘要：状态卡与 Dock 都会渲染「清理」入口，且状态卡有回退按钮，
 * 用来验证同一会话两块挂载面的在途禁用、确认态清零与跨面刷新（r7 P2-2/P2-3）。
 */
function mergeCompletedSummaryOf(runId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return cardSummaryOf({
    runId,
    status: 'completed',
    phase: 'completed',
    done: 1,
    total: 1,
    tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    worktreeMode: 'dsh',
    worktreeBranch: `guard/${runId}`,
    mergeTargets: [{ branch: 'dev' }],
    merged: {
      from: `guard/${runId}`, fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
      mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
    },
    ...over,
  })
}

function mergeFetchResponse(value: unknown, ok = true): Response {
  return { ok: true, json: async () => (ok ? { ok: true, value } : value) } as Response
}

async function expandDockForTest(dock: Mounted): Promise<void> {
  if (dock.container.querySelector('[data-redline-supervisor-dock-body="1"]') !== null) return
  const toggle = dock.container.querySelector('[data-redline-supervisor-dock-toggle="1"]') as HTMLButtonElement | null
  assert.ok(toggle !== null, 'Dock 必须有展开按钮')
  await click(toggle)
}

describe('P2-2 r7 · Dock 与状态卡共享合并/清理在途状态', () => {
  test('Dock 发起清理在途：状态卡回退/清理按钮禁用、武装清零；结算后跨面刷新并恢复', async () => {
    const calls: Record<string, unknown>[] = []
    let current = mergeCompletedSummaryOf('run-review-gate')
    let releaseCleanup: (() => void) | null = null
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') return Promise.resolve(mergeFetchResponse(current))
      if (body.op === 'guard.cleanup') {
        return new Promise<Response>((resolve) => {
          releaseCleanup = () => {
            current = mergeCompletedSummaryOf('run-review-gate', {
              cleaned: { at: 1_700_000_000_001, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
            })
            resolve(mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false }))
          }
        })
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const card = await mount(h(View, {
      sessionId: 'session-card',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    const Dock = makeSupervisorDock(kit, { pollMs: 0 })
    const dock = await mount(h(Dock, { sessionId: 'session-card' } as never))
    try {
      await until(() => card.container.querySelector('[data-redline-supervisor-card]') !== null, '督导状态卡没有渲染出来')
      await until(() => dock.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
      await expandDockForTest(dock)
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const cardCleanup = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      assert.ok(cardRollback() !== null && cardCleanup() !== null && dockCleanup() !== null,
        '状态卡与 Dock 都必须渲染回退/清理入口')
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '状态卡回退先进入武装态')
      await click(dockCleanup())
      await until(() => releaseCleanup !== null, 'Dock 清理请求没有发出')
      assert.equal(cardRollback().disabled, true, 'Dock 清理在途时状态卡回退按钮必须禁用')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'], 'Dock 清理一开始状态卡回退武装态即清零')
      assert.equal(cardCleanup().disabled, true, 'Dock 清理在途时状态卡清理按钮也必须禁用')
      await click(cardRollback())
      assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
        '禁用时点击状态卡回退不得发送 guard.rollback')
      await act(async () => {
        releaseCleanup?.()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => card.container.querySelector('[data-testid="cleanup-done"]') !== null,
        'Dock 清理成功后状态卡没有收到跨面刷新（完成态轮询已停）')
      await until(() => dock.container.querySelector('[data-testid="cleanup-done"]') !== null,
        'Dock 清理成功后自身也没有刷新出已清理状态')
      assert.equal(cardRollback().disabled, false, '清理结算后状态卡回退按钮恢复可用')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'], '结算后仍保持未武装')
      await click(cardRollback())
      assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
        '结算后第一次点击状态卡回退只能重新武装')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('状态卡发起清理在途：Dock 清理按钮禁用；结算后 Dock 收到刷新并恢复', async () => {
    const calls: Record<string, unknown>[] = []
    let current = mergeCompletedSummaryOf('run-review-gate')
    let releaseCleanup: (() => void) | null = null
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') return Promise.resolve(mergeFetchResponse(current))
      if (body.op === 'guard.cleanup') {
        return new Promise<Response>((resolve) => {
          releaseCleanup = () => {
            current = mergeCompletedSummaryOf('run-review-gate', {
              cleaned: { at: 1_700_000_000_001, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
            })
            resolve(mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false }))
          }
        })
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const card = await mount(h(View, {
      sessionId: 'session-card-reverse',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    const Dock = makeSupervisorDock(kit, { pollMs: 0 })
    const dock = await mount(h(Dock, { sessionId: 'session-card-reverse' } as never))
    try {
      await until(() => card.container.querySelector('[data-redline-supervisor-card]') !== null, '督导状态卡没有渲染出来')
      await until(() => dock.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
      await expandDockForTest(dock)
      const cardCleanup = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      assert.ok(cardCleanup() !== null && dockCleanup() !== null, '状态卡与 Dock 都必须渲染清理入口')
      await click(cardCleanup())
      await until(() => releaseCleanup !== null, '状态卡清理请求没有发出')
      assert.equal(dockCleanup().disabled, true, '状态卡清理在途时 Dock 清理按钮必须禁用')
      await click(dockCleanup())
      assert.equal(calls.filter(call => call.op === 'guard.cleanup').length, 1,
        '禁用时点击 Dock 清理不得再发 guard.cleanup')
      await act(async () => {
        releaseCleanup?.()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dock.container.querySelector('[data-testid="cleanup-done"]') !== null,
        '状态卡清理成功后 Dock 没有收到跨面刷新')
      assert.equal(dock.container.querySelector('[data-testid="cleanup-run"]'), null,
        '清理结算后 Dock 的清理入口随摘要更新消失')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('Dock 发起合并在途：状态卡回退/合并按钮禁用、武装清零；结算后跨面刷新并恢复', async () => {
    const calls: Record<string, unknown>[] = []
    const previewRaw = {
      canMerge: true, reasonCode: 'ready', runId: 'run-review-gate',
      sourceBranch: 'guard/run-review-gate', sourceHeadSha: 'a'.repeat(40),
      targetBranch: 'dev', targetHeadSha: 'b'.repeat(40), aheadCount: 1,
      conflictFiles: [], dirtyFiles: [], mergeToken: 'tok-dev',
      commandPreview: 'git merge guard/run-review-gate',
    }
    const appliedRaw = {
      mergeSha: 'c'.repeat(40), sourceBranch: 'guard/run-review-gate', targetBranch: 'dev', preview: previewRaw,
    }
    let current = cardSummaryOf({
      runId: 'run-review-gate',
      status: 'completed', phase: 'completed', done: 1, total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh', worktreeBranch: 'guard/run-review-gate',
      mergeTargets: [{ branch: 'dev' }],
    })
    let releaseApply: (() => void) | null = null
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') return Promise.resolve(mergeFetchResponse(current))
      if (body.op === 'guard.merge.preview') return Promise.resolve(mergeFetchResponse(previewRaw))
      if (body.op === 'guard.merge.apply') {
        return new Promise<Response>((resolve) => {
          releaseApply = () => {
            current = cardSummaryOf({
              runId: 'run-review-gate',
              status: 'completed', phase: 'completed', done: 1, total: 1,
              tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
              worktreeMode: 'dsh', worktreeBranch: 'guard/run-review-gate',
              mergeTargets: [{ branch: 'dev' }],
              merged: {
                from: 'guard/run-review-gate', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
                mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
              },
            })
            resolve(mergeFetchResponse(appliedRaw))
          }
        })
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const card = await mount(h(View, {
      sessionId: 'session-card-merge',
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    const Dock = makeSupervisorDock(kit, { pollMs: 0 })
    const dock = await mount(h(Dock, { sessionId: 'session-card-merge' } as never))
    try {
      await until(() => card.container.querySelector('[data-redline-supervisor-card]') !== null, '督导状态卡没有渲染出来')
      await until(() => dock.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
      await expandDockForTest(dock)
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const cardTarget = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement
      const dockTarget = dock.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement | null
      assert.ok(cardRollback() !== null && cardTarget() !== null && dockTarget !== null,
        '状态卡与 Dock 都必须渲染合并/回退入口')
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'])
      await click(dockTarget)
      await until(() => document.body.querySelector('[data-testid="merge-confirm-dialog"]') !== null,
        'Dock 的合并确认弹窗没有打开')
      const confirm = document.body.querySelector('[data-testid="merge-confirm"]') as HTMLButtonElement
      await click(confirm)
      await until(() => releaseApply !== null, 'Dock 合并请求没有发出')
      assert.equal(cardRollback().disabled, true, 'Dock 合并在途时状态卡回退按钮必须禁用')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'], 'Dock 合并一开始状态卡回退武装态即清零')
      assert.equal(cardTarget().disabled, true, 'Dock 合并在途时状态卡合并入口也必须禁用')
      await click(cardRollback())
      assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
        '禁用时点击状态卡回退不得发送 guard.rollback')
      await act(async () => {
        releaseApply?.()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => card.container.querySelector('[data-testid="merge-applied-badge"]') !== null,
        'Dock 合并成功后状态卡没有收到跨面刷新')
      assert.equal(cardRollback().disabled, false, '合并结算后状态卡回退按钮恢复可用')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'], '结算后仍保持未武装')
      await click(cardRollback())
      assert.equal(calls.filter(call => call.op === 'guard.rollback').length, 0,
        '结算后第一次点击状态卡回退只能重新武装')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('Dock 的放行确认态同样被同会话其他挂载面的动作清零（共享总线订阅）', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: cardSummaryOf({
          runId: 'run-dock-armed', status: 'blocked', phase: 'blocked',
          blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
          goalBlockKind: 'milestone',
          reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
          tasks: [
            { id: 'T1', title: '一', status: 'DONE' },
            { id: 'T2', title: '二', status: 'TODO' },
          ],
        }) as never,
      }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-dock-armed-r7' } as never))
    try {
      const override = m.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement | null
      assert.ok(override !== null)
      await click(override)
      assert.equal(text(override), DICT_EN['supervisor.stopped.review.overrideArmed'], '首次点击进入放行武装态')
      let token: ReturnType<typeof startMergeAction> | null = null
      await act(async () => { token = startMergeAction('sess-dock-armed-r7', 'run-dock-armed') })
      await until(() => override.disabled === true, '另一挂载面开始合并/清理后 Dock 放行按钮必须禁用')
      assert.equal(text(override), DICT_EN['supervisor.stopped.review.override'], 'Dock 武装态必须清零')
      await act(async () => { if (token !== null) endMergeAction(token) })
      await until(() => override.disabled === false, '动作结算后 Dock 放行按钮恢复可用')
    } finally {
      await m.unmount()
    }
  })
})

describe('P2-3 r7 · 跨会话迟到回包不得解除新会话动作的在途禁用', () => {
  test('A 清理在途 → 切到 B → B 清理在途 → A 结算后 B 按钮仍禁用，B 回包正常恢复', async () => {
    const calls: Record<string, unknown>[] = []
    const summaries = new Map<string, Record<string, unknown>>([
      ['session-A', mergeCompletedSummaryOf('run-A')],
      ['session-B', mergeCompletedSummaryOf('run-B')],
    ])
    const releases = new Map<string, () => void>()
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      const sid = String(body.sessionId ?? '')
      if (body.op === 'guard.supervisor') {
        return Promise.resolve(mergeFetchResponse(summaries.get(sid) ?? null))
      }
      if (body.op === 'guard.cleanup') {
        return new Promise<Response>((resolve) => {
          releases.set(sid, () => {
            summaries.set(sid, mergeCompletedSummaryOf(String(body.runId), {
              cleaned: { at: 1_700_000_000_001, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
            }))
            resolve(mergeFetchResponse({ runId: body.runId, alreadyClean: false }))
          })
        })
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const renderCard = (sid: string): ReturnType<typeof h> => h(View, {
      sessionId: sid,
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never)
    const m = await mount(renderCard('session-A'))
    try {
      const cleanupBtn = (): HTMLButtonElement | null =>
        m.container.querySelector('[data-testid="cleanup-run"]')
      const rollbackBtn = (): HTMLButtonElement =>
        m.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await until(() => cleanupBtn() !== null, 'A 的清理入口没有渲染出来')
      await click(cleanupBtn() as HTMLButtonElement)
      await until(() => releases.has('session-A'), 'A 的清理请求没有发出')
      assert.equal(rollbackBtn().disabled, true, 'A 清理在途时 A 回退按钮禁用')
      await m.update(renderCard('session-B'))
      await until(() => (m.container.querySelector('[data-redline-supervisor-branch]')?.textContent ?? '').includes('guard/run-B'),
        '状态卡没有切到 B 的摘要')
      await until(() => cleanupBtn() !== null, 'B 的清理入口没有渲染出来')
      await click(cleanupBtn() as HTMLButtonElement)
      await until(() => releases.has('session-B'), 'B 的清理请求没有发出')
      assert.equal(rollbackBtn().disabled, true, 'B 清理在途时 B 回退按钮禁用')
      assert.equal((cleanupBtn() as HTMLButtonElement).disabled, true, 'B 清理在途时 B 清理按钮禁用')
      assert.equal(text(cleanupBtn() as HTMLButtonElement), DICT_EN['merge.cleaning'], 'B 清理按钮显示进行中文案')
      // A 的旧请求现在以成功回包结算：不得清掉 B 的在途 busy，也不得把 A 的结果画到 B 上。
      await act(async () => {
        releases.get('session-A')?.()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(rollbackBtn().disabled, true, 'A 旧回包结算后 B 回退按钮仍必须禁用')
      assert.equal((cleanupBtn() as HTMLButtonElement).disabled, true, 'A 旧回包结算后 B 清理按钮仍必须禁用')
      assert.equal(text(cleanupBtn() as HTMLButtonElement), DICT_EN['merge.cleaning'], 'B 仍显示清理进行中')
      assert.equal(m.container.querySelector('[data-testid="cleanup-done"]'), null, 'A 的成功回包不得把 B 画成已清理')
      assert.equal(m.container.querySelector('[data-testid="cleanup-error"]'), null, 'A 的回包不得在 B 上留下错误')
      // B 自己的回包：正常恢复并跨面刷新出已清理状态。
      await act(async () => {
        releases.get('session-B')?.()
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => m.container.querySelector('[data-testid="cleanup-done"]') !== null,
        'B 清理成功后状态卡没有刷新出已清理状态')
      assert.equal(rollbackBtn().disabled, false, 'B 清理结算后回退按钮恢复可用')
    } finally {
      await m.unmount()
    }
  })
})

describe('r8 · 跨挂载面共享写动作锁 / 卸载不结算 / 同步 start 清零', () => {
  interface Deferred<T> { readonly promise: Promise<T>; resolve(value: T): void }
  function deferredOf<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }

  function previewPayloadOf(runId: string): Record<string, unknown> {
    return {
      canMerge: true, reasonCode: 'ready', runId,
      sourceBranch: `guard/${runId}`, sourceHeadSha: 'a'.repeat(40),
      targetBranch: 'dev', targetHeadSha: 'b'.repeat(40), aheadCount: 1,
      conflictFiles: [], dirtyFiles: [], mergeToken: 'tok-dev',
      commandPreview: `git merge guard/${runId}`,
    }
  }

  function mergeBlockedOver(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      status: 'completed', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
      ...over,
    }
  }

  function mergedRecordOf(runId: string): Record<string, unknown> {
    return {
      from: `guard/${runId}`, fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40),
      mergeSha: 'c'.repeat(40), at: 1_700_000_000_000,
    }
  }

  function cardSummaryWithWorktree(runId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return cardSummaryOf({
      runId,
      done: 1, total: 1,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      worktreeMode: 'dsh', worktreeBranch: `guard/${runId}`,
      mergeTargets: [{ branch: 'dev' }],
      ...over,
    })
  }

  async function mountCardForTest(options: {
    readonly sessionId: string
    readonly summary: Record<string, unknown> | (() => Record<string, unknown>)
    readonly calls: Record<string, unknown>[]
    readonly onCall?: (body: Record<string, unknown>) => Promise<Response> | Response | undefined
  }): Promise<Mounted> {
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      options.calls.push(body)
      const custom = options.onCall?.(body)
      if (custom !== undefined) return Promise.resolve(custom)
      if (body.op === 'guard.supervisor') {
        const value = typeof options.summary === 'function' ? options.summary() : options.summary
        return Promise.resolve(mergeFetchResponse(value))
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
    const m = await mount(h(View, {
      sessionId: options.sessionId,
      useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
    } as never))
    await until(
      () => m.container.querySelector('[data-redline-supervisor-card]') !== null,
      '督导状态卡没有渲染出来：' + text(m.container).slice(0, 200),
    )
    return m
  }

  function makeDockForTest(options: {
    readonly summary: Record<string, unknown>
    readonly calls?: Record<string, unknown>[]
    readonly resume?: (override?: boolean) => Promise<unknown>
    readonly rollback?: () => Promise<unknown>
    readonly cleanup?: () => Promise<unknown>
    readonly apply?: () => Promise<unknown>
  }): ReturnType<typeof makeSupervisorDock> {
    const calls = options.calls ?? []
    return makeSupervisorDock(kit, {
      readSupervisor: (async () => ({ ok: true, value: options.summary as never })) as never,
      // 注意：这里刻意写成同步函数而非 async，才能让 options 里的同步 throw 真正
      // 同步穿透到 WorktreeMergeArea 的 try/catch（r8 P2-3 要求同批处理 start→throw→end）。
      resumeSupervisor: ((_sid: string, _runId: string, opts?: { overrideMilestone?: boolean }) => {
        calls.push({ op: 'dock.resume', override: opts?.overrideMilestone === true })
        if (options.resume !== undefined) return options.resume(opts?.overrideMilestone === true)
        return Promise.resolve({ ok: true, value: null })
      }) as never,
      rollbackSupervisor: (() => {
        calls.push({ op: 'dock.rollback' })
        if (options.rollback !== undefined) return options.rollback()
        return Promise.resolve({ ok: true, value: null })
      }) as never,
      cleanup: (() => {
        calls.push({ op: 'dock.cleanup' })
        if (options.cleanup !== undefined) return options.cleanup()
        return Promise.resolve({ ok: true, value: { alreadyClean: false } })
      }) as never,
      previewMerge: (async (sid: string) => ({
        ok: true, value: { sessionId: sid, preview: previewPayloadOf('run-review-gate') },
      })) as never,
      applyMerge: ((sid: string) => {
        calls.push({ op: 'dock.apply' })
        if (options.apply !== undefined) return options.apply()
        return Promise.resolve({ ok: true, value: { sessionId: sid, applied: { mergeSha: 'c'.repeat(40), sourceBranch: 'guard/run-review-gate', targetBranch: 'dev' } } })
      }) as never,
      pollMs: 0,
    })
  }

  async function mountDockForTest(dock: ReturnType<typeof makeSupervisorDock>, sessionId: string): Promise<Mounted> {
    const m = await mount(h(dock, { sessionId } as never))
    await until(() => m.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
    await expandDockForTest(m)
    return m
  }

  async function clickBypassingDisabled(el: HTMLButtonElement | null): Promise<void> {
    assert.ok(el !== null, '要点击的按钮必须存在')
    assert.equal(el.disabled, true, '按钮必须处于禁用态，才能验证 handler 入口拒绝')
    el.disabled = false
    await click(el)
    // 恢复 disabled，让共享锁释放后的 React 重渲染能重新写回 false 供观察。
    el.disabled = true
  }

  test('P2-1: 状态卡清理在途时卸载 → Dock 仍禁用，请求自身 finally 结算后才释放', async () => {
    const sessionId = 'session-r8-unmount'
    const calls: Record<string, unknown>[] = []
    const pending = deferredOf<Response>()
    const summary = mergeCompletedSummaryOf('run-review-gate')
    const card = await mountCardForTest({
      sessionId, summary, calls,
      onCall: (body) => (body.op === 'guard.cleanup' ? pending.promise : undefined),
    })
    const dock = await mountDockForTest(makeDockForTest({ summary }), sessionId)
    let cardAlive = true
    try {
      const cardCleanup = card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement | null
      assert.ok(cardCleanup !== null, '状态卡必须渲染清理入口')
      await click(cardCleanup)
      await until(() => calls.some(body => body.op === 'guard.cleanup'), '状态卡清理请求没有发出')
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      assert.equal(dockCleanup().disabled, true, '状态卡清理在途时 Dock 清理按钮禁用')
      await card.unmount()
      cardAlive = false
      assert.equal(dockCleanup().disabled, true, '状态卡卸载后 Dock 仍必须禁用（卸载不是结算）')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(calls.filter(body => body.op === 'guard.cleanup').length, 1,
        '卸载后 Dock 清理按钮入口仍被共享锁拒绝')
      await act(async () => {
        pending.resolve(mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false }))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false, '请求 finally 结算后 Dock 清理按钮才释放')
      assert.equal(calls.filter(body => body.op === 'guard.cleanup').length, 1, '释放过程不重发清理')
    } finally {
      if (cardAlive) await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-3: 状态卡先武装回退 → Dock 发起同步抛错清理 → 状态卡武装态同步清零，下一次点击只重新武装', async () => {
    const sessionId = 'session-r8-sync-rollback'
    const summary = mergeCompletedSummaryOf('run-review-gate')
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.rollback' ? mergeFetchResponse(summary) : undefined),
    })
    const dock = await mountDockForTest(makeDockForTest({
      summary,
      cleanup: () => { throw new Error('sync cleanup boom') },
    }), sessionId)
    try {
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '状态卡回退先进入武装态')
      const dockCleanup = dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement | null
      assert.ok(dockCleanup !== null, 'Dock 必须渲染清理入口')
      await click(dockCleanup)
      const cleanupError = dock.container.querySelector('[data-testid="cleanup-error"]')
      assert.ok(cleanupError !== null, '同步抛错必须留下错误文案')
      assert.match(text(cleanupError as HTMLElement), /sync cleanup boom/, '同步抛错的原文必须可见')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'],
        'Dock 同步抛错清理开始即同步清零状态卡回退武装态')
      await click(cardRollback())
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback').length, 0,
        '武装态清零后第一次点击只能重新进入确认态，不得发送 guard.rollback')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '第一次点击只重新武装')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-3: 状态卡先武装放行 → Dock 发起同步抛错清理 → 状态卡放行武装态清零，下一次点击只重新武装', async () => {
    const sessionId = 'session-r8-sync-override'
    const cardSummary = cardSummaryOf(mergeBlockedOver())
    const dockSummary = mergeCompletedSummaryOf('run-review-gate')
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.continue' ? mergeFetchResponse(cardSummary) : undefined),
    })
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary,
      cleanup: () => { throw new Error('sync cleanup boom override') },
    }), sessionId)
    try {
      const cardOverride = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      assert.ok(cardOverride() !== null, '状态卡必须渲染放行按钮')
      await click(cardOverride())
      assert.equal(text(cardOverride()), DICT_EN['supervisor.stopped.review.overrideArmed'], '状态卡放行先进入武装态')
      const dockCleanup = dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement | null
      assert.ok(dockCleanup !== null, 'Dock 必须渲染清理入口')
      await click(dockCleanup)
      assert.equal(text(cardOverride()), DICT_EN['supervisor.stopped.review.override'],
        'Dock 同步抛错清理开始即同步清零状态卡放行武装态')
      await click(cardOverride())
      assert.equal(cardCalls.filter(body => body.op === 'guard.continue').length, 0,
        '武装态清零后第一次点击只能重新进入确认态，不得发送 guard.continue')
      assert.equal(text(cardOverride()), DICT_EN['supervisor.stopped.review.overrideArmed'], '第一次点击只重新武装放行')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-3: 状态卡先武装回退 → Dock 发起同步抛错合并 → 状态卡武装态同步清零', async () => {
    const sessionId = 'session-r8-sync-merge'
    const cardSummary = mergeCompletedSummaryOf('run-review-gate')
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', { merged: undefined })
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.rollback' ? mergeFetchResponse(cardSummary) : undefined),
    })
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary,
      apply: () => { throw new Error('sync merge boom') },
    }), sessionId)
    try {
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '状态卡回退先进入武装态')
      const dockTarget = dock.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement | null
      assert.ok(dockTarget !== null, 'Dock 必须渲染合并入口')
      await click(dockTarget)
      await until(() => document.body.querySelector('[data-testid="merge-confirm-dialog"]') !== null,
        'Dock 合并确认弹窗没有打开')
      const confirm = document.body.querySelector('[data-testid="merge-confirm"]') as HTMLButtonElement
      await click(confirm)
      const applyError = document.body.querySelector('[data-testid="merge-apply-error"]')
      assert.ok(applyError !== null, '同步抛错必须显示合并失败')
      assert.match(text(applyError as HTMLElement), /sync merge boom/, '同步抛错的原文必须可见')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'],
        'Dock 同步抛错合并开始即同步清零状态卡回退武装态')
      await click(cardRollback())
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback').length, 0,
        '武装态清零后第一次点击只能重新进入确认态，不得发送 guard.rollback')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '第一次点击只重新武装')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: 状态卡回退在途时 Dock 合并确认/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-card-rollback-dock'
    const cardSummary = mergeCompletedSummaryOf('run-review-gate')
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', {
      merged: undefined,
      ...mergeBlockedOver(),
    })
    const cardCalls: Record<string, unknown>[] = []
    const pendingRollback = deferredOf<Response>()
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.rollback' ? pendingRollback.promise : undefined),
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    try {
      const dockTarget = dock.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement | null
      assert.ok(dockTarget !== null && !dockTarget.disabled, '空闲时 Dock 合并入口可用')
      await click(dockTarget)
      await until(() => document.body.querySelector('[data-testid="merge-confirm-dialog"]') !== null,
        'Dock 合并确认弹窗没有打开')
      const dockConfirm = (): HTMLButtonElement =>
        document.body.querySelector('[data-testid="merge-confirm"]') as HTMLButtonElement
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '状态卡回退先进入武装态')
      await click(cardRollback())
      await until(() => cardCalls.some(body => body.op === 'guard.rollback'), '状态卡回退请求没有发出')
      assert.equal(dockTarget.disabled, true, '状态卡回退在途时 Dock 合并入口禁用')
      assert.equal(dockConfirm().disabled, true, '状态卡回退在途时 Dock 合并确认按钮禁用')
      assert.equal(dockOverride().disabled, true, '状态卡回退在途时 Dock 放行按钮禁用')
      assert.equal(dockRollback().disabled, true, '状态卡回退在途时 Dock 回退按钮禁用')
      await clickBypassingDisabled(dockConfirm())
      assert.equal(dockCalls.filter(body => body.op === 'dock.apply').length, 0,
        '绕过 disabled 时合并确认 handler 必须拒绝')
      await clickBypassingDisabled(dockOverride())
      assert.equal(dockCalls.filter(body => body.op === 'dock.resume').length, 0,
        '绕过 disabled 时 Dock 放行 handler 必须拒绝')
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.override'],
        'Dock 放行按钮不得进入武装态')
      await clickBypassingDisabled(dockRollback())
      assert.equal(dockCalls.filter(body => body.op === 'dock.rollback').length, 0,
        '绕过 disabled 时 Dock 回退 handler 必须拒绝')
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollback'],
        'Dock 回退按钮不得进入武装态')
      await act(async () => {
        pendingRollback.resolve(mergeFetchResponse(cardSummary))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockOverride().disabled === false && dockRollback().disabled === false
        && dockConfirm().disabled === false, '状态卡回退结算后 Dock 写入口没有恢复可用')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: 状态卡回退在途时 Dock 清理禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-card-rollback-dock-cleanup'
    const summary = mergeCompletedSummaryOf('run-review-gate')
    const cardCalls: Record<string, unknown>[] = []
    const pending = deferredOf<Response>()
    const card = await mountCardForTest({
      sessionId, summary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.rollback' ? pending.promise : undefined),
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary, calls: dockCalls }), sessionId)
    try {
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      assert.ok(dockCleanup() !== null, 'Dock 必须渲染清理入口')
      await click(cardRollback())
      await click(cardRollback())
      await until(() => cardCalls.some(body => body.op === 'guard.rollback'), '状态卡回退请求没有发出')
      assert.equal(dockCleanup().disabled, true, '状态卡回退在途时 Dock 清理按钮禁用')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(dockCalls.filter(body => body.op === 'dock.cleanup').length, 0,
        '绕过 disabled 时 Dock 清理 handler 必须拒绝')
      await act(async () => {
        pending.resolve(mergeFetchResponse(summary))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false, '状态卡回退结算后 Dock 清理按钮恢复可用')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: Dock 放行在途时状态卡清理/继续/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-dock-override-card'
    const dockSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
    })
    const cardSummary = cardSummaryWithWorktree('run-review-gate', {
      ...mergeBlockedOver(),
      merged: mergedRecordOf('run-review-gate'),
    })
    const pending = deferredOf<Record<string, unknown>>()
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary, calls: dockCalls,
      resume: async () => await pending.promise,
    }), sessionId)
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op === 'guard.cleanup') return mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false })
        if (body.op === 'guard.continue') return mergeFetchResponse(cardSummary)
        if (body.op === 'guard.rollback') return mergeFetchResponse(cardSummary)
        return undefined
      },
    })
    try {
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      assert.ok(dockOverride() !== null, 'Dock 必须渲染放行按钮')
      await click(dockOverride())
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.overrideArmed'], 'Dock 放行先进入武装态')
      await click(dockOverride())
      await until(() => dockCalls.some(body => body.op === 'dock.resume'), 'Dock 放行请求没有发出')
      assert.equal(dockCalls.find(body => body.op === 'dock.resume')?.override, true, 'Dock 放行携带 overrideMilestone')
      const cardCleanup = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const cardResume = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement
      const cardOverride = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      assert.ok(cardCleanup() !== null && cardResume() !== null && cardOverride() !== null && cardRollback() !== null,
        '状态卡必须渲染清理/继续/放行/回退入口')
      assert.equal(cardCleanup().disabled, true, 'Dock 放行在途时状态卡清理按钮禁用')
      assert.equal(cardResume().disabled, true, 'Dock 放行在途时状态卡继续按钮禁用')
      assert.equal(cardOverride().disabled, true, 'Dock 放行在途时状态卡放行按钮禁用')
      assert.equal(cardRollback().disabled, true, 'Dock 放行在途时状态卡回退按钮禁用')
      await clickBypassingDisabled(cardCleanup())
      assert.equal(cardCalls.filter(body => body.op === 'guard.cleanup').length, 0,
        '绕过 disabled 时状态卡清理 handler 必须拒绝')
      await clickBypassingDisabled(cardResume())
      assert.equal(cardCalls.filter(body => body.op === 'guard.continue').length, 0,
        '绕过 disabled 时状态卡继续 handler 必须拒绝')
      assert.equal(text(cardResume()), DICT_EN['supervisor.stopped.review.override'],
        '状态卡放行/继续 handler 入口必须拒绝，不得进入武装态')
      await clickBypassingDisabled(cardRollback())
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback').length, 0,
        '绕过 disabled 时状态卡回退 handler 必须拒绝')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'],
        '状态卡回退 handler 入口必须拒绝，不得进入武装态')
      await act(async () => {
        pending.resolve({ ok: true, value: dockSummary })
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => cardCleanup().disabled === false && cardResume().disabled === false
        && cardRollback().disabled === false, 'Dock 放行结算后状态卡写入口没有恢复可用')
    } finally {
      await dock.unmount()
      await card.unmount()
    }
  })

  test('P2-2: Dock 放行在途时状态卡合并入口/确认禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-dock-override-card-merge'
    const dockSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
    })
    const cardSummary = cardSummaryWithWorktree('run-review-gate', mergeBlockedOver())
    const pending = deferredOf<Record<string, unknown>>()
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary, calls: dockCalls,
      resume: async () => await pending.promise,
    }), sessionId)
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op === 'guard.merge.preview') return mergeFetchResponse(previewPayloadOf('run-review-gate'))
        if (body.op === 'guard.merge.apply') return mergeFetchResponse({ mergeSha: 'c'.repeat(40), sourceBranch: 'guard/run-review-gate', targetBranch: 'dev' })
        if (body.op === 'guard.continue' || body.op === 'guard.rollback') return mergeFetchResponse(cardSummary)
        return undefined
      },
    })
    try {
      const cardTarget = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="merge-target-dev"]') as HTMLButtonElement
      assert.ok(cardTarget() !== null && !cardTarget().disabled, '空闲时状态卡合并入口可用')
      await click(cardTarget())
      await until(() => card.container.querySelector('[data-testid="merge-confirm-dialog"]') !== null,
        '状态卡合并确认弹窗没有打开')
      const cardConfirm = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="merge-confirm"]') as HTMLButtonElement
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      await click(dockOverride())
      await click(dockOverride())
      await until(() => dockCalls.some(body => body.op === 'dock.resume'), 'Dock 放行请求没有发出')
      assert.equal(cardTarget().disabled, true, 'Dock 放行在途时状态卡合并入口禁用')
      assert.equal(cardConfirm().disabled, true, 'Dock 放行在途时状态卡合并确认按钮禁用')
      await clickBypassingDisabled(cardConfirm())
      assert.equal(cardCalls.filter(body => body.op === 'guard.merge.apply').length, 0,
        '绕过 disabled 时状态卡确认合并 handler 必须拒绝')
      await act(async () => {
        pending.resolve({ ok: true, value: dockSummary })
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => cardConfirm().disabled === false, 'Dock 放行结算后状态卡确认按钮恢复可用')
    } finally {
      await dock.unmount()
      await card.unmount()
    }
  })

  test('P2-2: 状态卡换气在途时 Dock 清理/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-card-breathe'
    const cardSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'active', phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed' },
    })
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', mergeBlockedOver())
    const pending = deferredOf<Response>()
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.breathe' ? pending.promise : undefined),
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    try {
      const cardBreathe = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-breathe]') as HTMLButtonElement
      assert.ok(cardBreathe() !== null, '状态卡必须渲染换气按钮')
      await click(cardBreathe())
      assert.equal(text(cardBreathe()), DICT_EN['supervisor.breatheArmed'], '换气先进入武装态')
      await click(cardBreathe())
      await until(() => cardCalls.some(body => body.op === 'guard.breathe'), '状态卡换气请求没有发出')
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      assert.equal(dockCleanup().disabled, true, '状态卡换气在途时 Dock 清理按钮禁用')
      assert.equal(dockOverride().disabled, true, '状态卡换气在途时 Dock 放行按钮禁用')
      assert.equal(dockRollback().disabled, true, '状态卡换气在途时 Dock 回退按钮禁用')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(dockCalls.filter(body => body.op === 'dock.cleanup').length, 0,
        '绕过 disabled 时 Dock 清理 handler 必须拒绝')
      await clickBypassingDisabled(dockOverride())
      assert.equal(dockCalls.filter(body => body.op === 'dock.resume').length, 0,
        '绕过 disabled 时 Dock 放行 handler 必须拒绝')
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.override'],
        'Dock 放行 handler 入口必须拒绝，不得武装')
      await clickBypassingDisabled(dockRollback())
      assert.equal(dockCalls.filter(body => body.op === 'dock.rollback').length, 0,
        '绕过 disabled 时 Dock 回退 handler 必须拒绝')
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollback'],
        'Dock 回退 handler 入口必须拒绝，不得武装')
      await act(async () => {
        pending.resolve(mergeFetchResponse({ sessionId: 'session-r8-breathed', runId: 'run-review-gate' }))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false && dockOverride().disabled === false
        && dockRollback().disabled === false, '状态卡换气结算后 Dock 写入口没有恢复可用')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: 状态卡切模型在途时 Dock 清理/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-card-switch'
    const cardSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
      executorModel: 'provider-a/model-a',
      executorFallbackModel: 'provider-b/model-b',
      activeExecutorModel: 'provider-a/model-a',
    })
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', mergeBlockedOver())
    const pending = deferredOf<Response>()
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => (body.op === 'guard.switch' ? pending.promise : undefined),
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    try {
      const cardSwitch = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-switch-executor]') as HTMLButtonElement
      assert.ok(cardSwitch() !== null, '状态卡必须渲染切换执行模型按钮')
      await click(cardSwitch())
      await until(() => cardCalls.some(body => body.op === 'guard.switch'), '状态卡切模型请求没有发出')
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      assert.equal(dockCleanup().disabled, true, '状态卡切模型在途时 Dock 清理按钮禁用')
      assert.equal(dockOverride().disabled, true, '状态卡切模型在途时 Dock 放行按钮禁用')
      assert.equal(dockRollback().disabled, true, '状态卡切模型在途时 Dock 回退按钮禁用')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(dockCalls.filter(body => body.op === 'dock.cleanup').length, 0,
        '绕过 disabled 时 Dock 清理 handler 必须拒绝')
      await clickBypassingDisabled(dockOverride())
      assert.equal(dockCalls.filter(body => body.op === 'dock.resume').length, 0,
        '绕过 disabled 时 Dock 放行 handler 必须拒绝')
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.override'],
        'Dock 放行 handler 入口必须拒绝，不得武装')
      await clickBypassingDisabled(dockRollback())
      assert.equal(dockCalls.filter(body => body.op === 'dock.rollback').length, 0,
        '绕过 disabled 时 Dock 回退 handler 必须拒绝')
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollback'],
        'Dock 回退 handler 入口必须拒绝，不得武装')
      await act(async () => {
        pending.resolve(mergeFetchResponse(cardSummary))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false && dockOverride().disabled === false
        && dockRollback().disabled === false, '状态卡切模型结算后 Dock 写入口没有恢复可用')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: Dock 继续在途时状态卡清理/继续/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-dock-retry'
    const dockSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
    })
    const pending = deferredOf<Record<string, unknown>>()
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary, calls: dockCalls,
      resume: async () => await pending.promise,
    }), sessionId)
    const cardSummary = cardSummaryWithWorktree('run-review-gate', {
      ...mergeBlockedOver(),
      merged: mergedRecordOf('run-review-gate'),
    })
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op === 'guard.cleanup') return mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false })
        if (body.op === 'guard.continue' || body.op === 'guard.rollback') return mergeFetchResponse(cardSummary)
        return undefined
      },
    })
    try {
      const dockRetry = dock.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(dockRetry !== null, 'Dock 必须渲染普通继续按钮')
      await click(dockRetry)
      await until(() => dockCalls.some(body => body.op === 'dock.resume'), 'Dock 继续请求没有发出')
      assert.equal(dockCalls.find(body => body.op === 'dock.resume')?.override, false,
        '普通继续不携带 overrideMilestone')
      const cardCleanup = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const cardResume = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      assert.equal(cardCleanup().disabled, true, 'Dock 继续在途时状态卡清理按钮禁用')
      assert.equal(cardResume().disabled, true, 'Dock 继续在途时状态卡继续/放行按钮禁用')
      assert.equal(cardRollback().disabled, true, 'Dock 继续在途时状态卡回退按钮禁用')
      await clickBypassingDisabled(cardCleanup())
      assert.equal(cardCalls.filter(body => body.op === 'guard.cleanup').length, 0,
        '绕过 disabled 时状态卡清理 handler 必须拒绝')
      await clickBypassingDisabled(cardResume())
      assert.equal(cardCalls.filter(body => body.op === 'guard.continue').length, 0,
        '绕过 disabled 时状态卡继续 handler 必须拒绝')
      assert.equal(text(cardResume()), DICT_EN['supervisor.stopped.review.override'],
        '状态卡放行/继续 handler 入口必须拒绝，不得进入武装态')
      await clickBypassingDisabled(cardRollback())
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback').length, 0,
        '绕过 disabled 时状态卡回退 handler 必须拒绝')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'],
        '状态卡回退 handler 入口必须拒绝，不得进入武装态')
      await act(async () => {
        pending.resolve({ ok: true, value: dockSummary })
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => cardCleanup().disabled === false && cardResume().disabled === false
        && cardRollback().disabled === false, 'Dock 继续结算后状态卡写入口没有恢复可用')
    } finally {
      await dock.unmount()
      await card.unmount()
    }
  })

  test('P2-2: 状态卡继续/放行在途时 Dock 清理/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-card-continue'
    const cardSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
    })
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', mergeBlockedOver())
    const continuePending = deferredOf<Response>()
    const overridePending = deferredOf<Response>()
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op !== 'guard.continue') return undefined
        return body.overrideMilestone === true ? overridePending.promise : continuePending.promise
      },
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    try {
      const cardResume = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement
      const cardOverride = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockCleanup = (): HTMLButtonElement =>
        dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(cardResume())
      await until(() => cardCalls.some(body => body.op === 'guard.continue'), '状态卡继续请求没有发出')
      assert.equal(cardCalls.find(body => body.op === 'guard.continue')?.overrideMilestone, undefined,
        '普通继续不得携带 overrideMilestone')
      assert.equal(dockCleanup().disabled, true, '状态卡继续在途时 Dock 清理按钮禁用')
      assert.equal(dockOverride().disabled, true, '状态卡继续在途时 Dock 放行按钮禁用')
      assert.equal(dockRollback().disabled, true, '状态卡继续在途时 Dock 回退按钮禁用')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(dockCalls.filter(body => body.op === 'dock.cleanup').length, 0,
        '绕过 disabled 时 Dock 清理 handler 必须拒绝')
      await clickBypassingDisabled(dockOverride())
      assert.equal(dockCalls.filter(body => body.op === 'dock.resume').length, 0,
        '绕过 disabled 时 Dock 放行 handler 必须拒绝')
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.override'],
        'Dock 放行 handler 入口必须拒绝，不得武装')
      await clickBypassingDisabled(dockRollback())
      assert.equal(dockCalls.filter(body => body.op === 'dock.rollback').length, 0,
        '绕过 disabled 时 Dock 回退 handler 必须拒绝')
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollback'],
        'Dock 回退 handler 入口必须拒绝，不得武装')
      await act(async () => {
        continuePending.resolve(mergeFetchResponse(cardSummary))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false && dockOverride().disabled === false
        && dockRollback().disabled === false, '状态卡继续结算后 Dock 写入口没有恢复可用')
      await click(cardOverride())
      assert.equal(text(cardOverride()), DICT_EN['supervisor.stopped.review.overrideArmed'], '放行先进入武装态')
      await click(cardOverride())
      await until(() => cardCalls.some(body => body.op === 'guard.continue' && body.overrideMilestone === true),
        '状态卡放行请求没有发出')
      assert.equal(dockCleanup().disabled, true, '状态卡放行在途时 Dock 清理按钮禁用')
      assert.equal(dockOverride().disabled, true, '状态卡放行在途时 Dock 放行按钮禁用')
      await clickBypassingDisabled(dockCleanup())
      assert.equal(dockCalls.filter(body => body.op === 'dock.cleanup').length, 0,
        '状态卡放行在途时绕过 disabled 的 Dock 清理 handler 必须拒绝')
      await act(async () => {
        overridePending.resolve(mergeFetchResponse(cardSummary))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => dockCleanup().disabled === false, '状态卡放行结算后 Dock 写入口没有恢复可用')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-2: Dock 回退在途时状态卡清理/继续/放行/回退禁用且 handler 拒绝', async () => {
    const sessionId = 'session-r8-dock-rollback'
    const dockSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
    })
    const pending = deferredOf<Record<string, unknown>>()
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({
      summary: dockSummary, calls: dockCalls,
      rollback: async () => await pending.promise,
    }), sessionId)
    const cardSummary = cardSummaryWithWorktree('run-review-gate', {
      ...mergeBlockedOver(),
      merged: mergedRecordOf('run-review-gate'),
    })
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op === 'guard.cleanup') return mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false })
        if (body.op === 'guard.continue' || body.op === 'guard.rollback') return mergeFetchResponse(cardSummary)
        return undefined
      },
    })
    try {
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(dockRollback())
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollbackArmed'], 'Dock 回退先进入武装态')
      await click(dockRollback())
      await until(() => dockCalls.some(body => body.op === 'dock.rollback'), 'Dock 回退请求没有发出')
      const cardCleanup = (): HTMLButtonElement =>
        card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const cardResume = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      assert.equal(cardCleanup().disabled, true, 'Dock 回退在途时状态卡清理按钮禁用')
      assert.equal(cardResume().disabled, true, 'Dock 回退在途时状态卡继续/放行按钮禁用')
      assert.equal(cardRollback().disabled, true, 'Dock 回退在途时状态卡回退按钮禁用')
      await clickBypassingDisabled(cardCleanup())
      assert.equal(cardCalls.filter(body => body.op === 'guard.cleanup').length, 0,
        '绕过 disabled 时状态卡清理 handler 必须拒绝')
      await clickBypassingDisabled(cardResume())
      assert.equal(cardCalls.filter(body => body.op === 'guard.continue').length, 0,
        '绕过 disabled 时状态卡继续 handler 必须拒绝')
      assert.equal(text(cardResume()), DICT_EN['supervisor.stopped.review.override'],
        '状态卡放行/继续 handler 入口必须拒绝，不得进入武装态')
      await clickBypassingDisabled(cardRollback())
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback').length, 0,
        '绕过 disabled 时状态卡回退 handler 必须拒绝')
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollback'],
        '状态卡回退 handler 入口必须拒绝，不得进入武装态')
      await act(async () => {
        pending.resolve({ ok: true, value: dockSummary })
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => cardCleanup().disabled === false && cardResume().disabled === false
        && cardRollback().disabled === false, 'Dock 回退结算后状态卡写入口没有恢复可用')
    } finally {
      await dock.unmount()
      await card.unmount()
    }
  })

  test('r8 P2-2: 同批处理竞态下 handler 入口同步复查共享 busy，不只依赖未重渲染的 disabled/快照', async () => {
    const sessionId = 'session-r8-same-tick'
    const cardSummary = cardSummaryWithWorktree('run-review-gate', {
      ...mergeBlockedOver(),
      merged: mergedRecordOf('run-review-gate'),
    })
    const dockSummary = mergeCompletedSummaryOf('run-review-gate', mergeBlockedOver())
    const cardCalls: Record<string, unknown>[] = []
    const card = await mountCardForTest({
      sessionId, summary: cardSummary, calls: cardCalls,
      onCall: (body) => {
        if (body.op === 'guard.cleanup') return mergeFetchResponse({ runId: 'run-review-gate', alreadyClean: false })
        if (body.op === 'guard.continue' || body.op === 'guard.rollback') return mergeFetchResponse(cardSummary)
        return undefined
      },
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    try {
      const cardRollback = card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const cardCleanup = card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      const dockOverride = dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      const dockCleanup = dock.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement
      assert.equal(cardRollback.disabled, false, '空闲时状态卡回退可用')
      assert.equal(cardCleanup.disabled, false, '空闲时状态卡清理可用')
      assert.equal(dockOverride.disabled, false, '空闲时 Dock 放行可用')
      assert.equal(dockRollback.disabled, false, '空闲时 Dock 回退可用')
      assert.equal(dockCleanup.disabled, false, '空闲时 Dock 清理可用')
      await act(async () => {
        // 外部 token 在同一个事件批处理里登记：React 还没重渲染，按钮 DOM 仍可用、
        // 闭包里的 sharedBusy 也仍是 false；只有 handler 入口同步复查 mergeActionBusyOf 能挡住。
        const token = startMergeAction(sessionId, 'run-review-gate')
        cardRollback.click()
        cardCleanup.click()
        dockOverride.click()
        dockRollback.click()
        dockCleanup.click()
        endMergeAction(token)
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      assert.equal(cardCalls.filter(body => body.op === 'guard.rollback' || body.op === 'guard.cleanup').length, 0,
        '同一批处理内状态卡回退/清理 handler 必须被共享锁拒绝')
      assert.equal(dockCalls.filter(body => body.op === 'dock.resume' || body.op === 'dock.rollback' || body.op === 'dock.cleanup').length, 0,
        '同一批处理内 Dock 放行/回退/清理 handler 必须被共享锁拒绝')
      assert.equal(text(cardRollback), DICT_EN['supervisor.rollback'], '状态卡回退不得进入武装态')
      assert.equal(text(dockOverride), DICT_EN['supervisor.stopped.review.override'], 'Dock 放行不得进入武装态')
      assert.equal(text(dockRollback), DICT_EN['supervisor.stopped.review.rollback'], 'Dock 回退不得进入武装态')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('P2-3 反向: Dock 先武装回退/放行 → 状态卡发起同步抛错清理 → Dock 武装态同步清零', async () => {
    const sessionId = 'session-r8-sync-reverse'
    const dockSummary = cardSummaryOf({
      runId: 'run-review-gate', status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
    })
    const dockCalls: Record<string, unknown>[] = []
    const dock = await mountDockForTest(makeDockForTest({ summary: dockSummary, calls: dockCalls }), sessionId)
    const cardSummary = mergeCompletedSummaryOf('run-review-gate')
    const cardCalls: Record<string, unknown>[] = []
    try {
      const dockOverride = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(dockOverride())
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.overrideArmed'], 'Dock 放行进入武装态')
      await click(dockRollback())
      assert.equal(text(dockOverride()), DICT_EN['supervisor.stopped.review.override'], '武装回退清掉放行武装态')
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollbackArmed'], 'Dock 回退进入武装态')
      // 状态卡用真实通道发起清理，但 fetch 的响应在调用时同步 throw：start→同步 throw→end 同一批处理。
      const card = await mountCardForTest({
        sessionId, summary: cardSummary, calls: cardCalls,
        onCall: (body) => {
          if (body.op === 'guard.cleanup') throw new Error('sync cleanup boom card')
          return undefined
        },
      })
      try {
        const cardCleanup = card.container.querySelector('[data-testid="cleanup-run"]') as HTMLButtonElement | null
        assert.ok(cardCleanup !== null, '状态卡必须渲染清理入口')
        await click(cardCleanup)
        const cleanupError = card.container.querySelector('[data-testid="cleanup-error"]')
        assert.ok(cleanupError !== null, '状态卡同步抛错必须留下错误文案')
        assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollback'],
          '状态卡同步抛错清理开始即同步清零 Dock 回退武装态')
        await click(dockRollback())
        assert.equal(dockCalls.filter(body => body.op === 'dock.rollback').length, 0,
          '武装态清零后第一次点击 Dock 回退只能重新进入确认态')
        assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollbackArmed'], 'Dock 第一次点击只重新武装')
      } finally {
        await card.unmount()
      }
    } finally {
      await dock.unmount()
    }
  })

})

// r9 · P1 共享刷新与 P2-1 同会话 runId 代次：都在真实的全局通道桩上挂载
// 状态卡与 Dock，只通过可观察的 DOM 文案/按钮状态断言。
interface R9Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}
function r9DeferredOf<T>(): R9Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function r9ActiveSummaryOf(runId: string, marker: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return cardSummaryOf({
    runId,
    status: 'active',
    phase: 'running',
    done: 1,
    total: 2,
    currentTaskId: 'T1',
    tasks: [
      { id: 'T1', title: marker, status: 'IN_PROGRESS' },
      { id: 'T2', title: '二', status: 'TODO' },
    ],
    hostGoal: { phase: 'active', activation: 'armed' },
    ...over,
  })
}

function r9BlockedCompletedSummaryOf(
  runId: string,
  outcome: 'insufficient' | 'fail',
  marker: string,
): Record<string, unknown> {
  const insufficient = outcome === 'insufficient'
  return cardSummaryOf({
    runId,
    status: 'completed',
    phase: 'blocked',
    done: 1,
    total: 2,
    currentTaskId: 'T2',
    tasks: [
      { id: 'T1', title: '一', status: 'DONE' },
      { id: 'T2', title: '二', status: 'TODO' },
    ],
    blockedReason: insufficient
      ? `里程碑审阅不可用（第 1 轮）：${marker}`
      : `里程碑审阅未通过（第 1 轮）：${marker}`,
    goalBlockKind: 'milestone',
    reviewGate: { outcome, round: 1, final: false, retryable: insufficient },
  })
}

function r9StubHost(
  initial: Record<string, unknown> | null,
  onWrite: (
    body: Record<string, unknown>,
    state: { current: Record<string, unknown> | null },
  ) => Response | Promise<Response>,
  options: { readonly holdSupervisor?: () => boolean } = {},
): { state: { current: Record<string, unknown> | null }; calls: Record<string, unknown>[] } {
  const state = { current: initial }
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
    if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push(body)
    if (body.op === 'guard.supervisor') {
      // holdSupervisor：让动作后的刷新读取挂起，隔离「迟到回包本身必须被丢弃」的断言，
      // 避免刷新读回当前摘要把未被丢弃的旧回包覆盖掉、掩盖变异。
      if (options.holdSupervisor?.() === true) return new Promise<Response>(() => {})
      return Promise.resolve(mergeFetchResponse(state.current))
    }
    return Promise.resolve(onWrite(body, state))
  })
  return { state, calls }
}

async function r9MountCard(sessionId: string): Promise<Mounted> {
  const View = makeContextView(asClientCtx(new TestClientCtx()), kit, createContextSettings())
  const card = await mount(h(View, {
    sessionId,
    useProjection: (key: string) => (key === 'redlineTimeline' ? TIMELINE : undefined),
  } as never))
  await until(() => card.container.querySelector('[data-redline-supervisor-card]') !== null, '状态卡没有渲染出来')
  return card
}

async function r9MountCardAndDock(sessionId: string): Promise<{ card: Mounted; dock: Mounted }> {
  const card = await r9MountCard(sessionId)
  const Dock = makeSupervisorDock(kit, { pollMs: 0 })
  const dock = await mount(h(Dock, { sessionId } as never))
  await until(() => dock.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
  await expandDockForTest(dock)
  return { card, dock }
}

describe('r9 P1 · 督导写动作成功后跨挂载面共享刷新', () => {
  test('Dock 继续成功 → 状态卡摘要更新且按钮正确', async () => {
    const sessionId = 'session-r9-p1-dock-resume'
    const initial = r9BlockedCompletedSummaryOf('run-r9', 'insufficient', '初始阻塞')
    const updated = r9ActiveSummaryOf('run-r9', 'Dock 继续后的摘要')
    const { calls } = r9StubHost(initial, (body, state) => {
      if (body.op === 'guard.continue') {
        state.current = updated
        return mergeFetchResponse(updated)
      }
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      const dockRetry = dock.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(dockRetry !== null, 'Dock 必须提供继续（重试审阅）按钮')
      await click(dockRetry)
      await until(() => (card.container.querySelector('.redline-guard-chip')?.textContent ?? '') === DICT_EN['supervisor.status.active'],
        'Dock 继续成功后状态卡摘要没有刷新为进行中')
      assert.ok(text(card.container).includes('Dock 继续后的摘要'), '状态卡必须显示动作后的新摘要')
      assert.equal(card.container.querySelector('[data-redline-supervisor-resume]'), null,
        '摘要更新后旧的阻塞继续按钮必须消失')
      assert.equal(card.container.querySelector('[data-redline-supervisor-override]'), null,
        '摘要更新后旧的人工放行按钮必须消失')
      const cardRollback = card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
      assert.ok(cardRollback !== null, '进行中且有已完成任务时状态卡仍提供回退入口')
      assert.equal(cardRollback.disabled, false, '刷新后状态卡回退按钮可用')
      assert.equal(calls.filter(body => body.op === 'guard.continue').length, 1, 'Dock 继续请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('Dock 回退成功 → 状态卡摘要更新且按钮正确', async () => {
    const sessionId = 'session-r9-p1-dock-rollback'
    const initial = r9BlockedCompletedSummaryOf('run-r9', 'fail', '初始阻塞')
    const updated = r9ActiveSummaryOf('run-r9', 'Dock 回退后的摘要')
    const { calls } = r9StubHost(initial, (body, state) => {
      if (body.op === 'guard.rollback') {
        state.current = updated
        return mergeFetchResponse(updated)
      }
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      const dockRollback = (): HTMLButtonElement =>
        dock.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(dockRollback())
      assert.equal(text(dockRollback()), DICT_EN['supervisor.stopped.review.rollbackArmed'], '首次点击进入回退武装态')
      await click(dockRollback())
      await until(() => (card.container.querySelector('.redline-guard-chip')?.textContent ?? '') === DICT_EN['supervisor.status.active'],
        'Dock 回退成功后状态卡摘要没有刷新为进行中')
      assert.ok(text(card.container).includes('Dock 回退后的摘要'), '状态卡必须显示回退后的新摘要')
      assert.equal(card.container.querySelector('[data-redline-supervisor-resume]'), null, '旧阻塞继续按钮必须消失')
      assert.equal(card.container.querySelector('[data-redline-supervisor-override]'), null, '旧人工放行按钮必须消失')
      const cardRollback = card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
      assert.ok(cardRollback !== null && cardRollback.disabled === false, '刷新后状态卡回退按钮可用')
      assert.equal(calls.filter(body => body.op === 'guard.rollback').length, 1, 'Dock 回退请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('状态卡回退成功 → Dock 摘要更新且旧阻塞动作消失', async () => {
    const sessionId = 'session-r9-p1-card-rollback'
    const initial = r9BlockedCompletedSummaryOf('run-r9', 'fail', '初始阻塞')
    const updated = r9ActiveSummaryOf('run-r9', '状态卡回退后的摘要')
    const { calls } = r9StubHost(initial, (body, state) => {
      if (body.op === 'guard.rollback') {
        state.current = updated
        return mergeFetchResponse(updated)
      }
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      const cardRollback = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement
      await click(cardRollback())
      assert.equal(text(cardRollback()), DICT_EN['supervisor.rollbackArmed'], '状态卡首次点击进入回退武装态')
      await click(cardRollback())
      await until(() => (dock.container.querySelector('.redline-guard-chip')?.textContent ?? '') === DICT_EN['supervisor.status.active'],
        '状态卡回退成功后 Dock 摘要没有刷新为进行中')
      assert.ok(text(dock.container).includes('状态卡回退后的摘要'), 'Dock 必须显示状态卡动作后的新摘要')
      assert.equal(dock.container.querySelector('[data-redline-supervisor-override]'), null,
        '刷新后 Dock 旧人工放行动作必须消失')
      assert.equal(dock.container.querySelector('[data-redline-supervisor-rollback]'), null,
        '刷新后 Dock 旧停机回退动作必须消失')
      assert.equal(calls.filter(body => body.op === 'guard.rollback').length, 1, '状态卡回退请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('状态卡换气成功 → Dock 收到共享刷新并清掉旧摘要', async () => {
    const sessionId = 'session-r9-p1-card-breathe'
    const initial = r9ActiveSummaryOf('run-r9', '换气前的摘要')
    const { calls } = r9StubHost(initial, (body, state) => {
      if (body.op === 'guard.breathe') {
        state.current = null
        return mergeFetchResponse({ sessionId: 'session-r9-breathed', runId: 'run-r9' })
      }
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      const cardBreathe = (): HTMLButtonElement =>
        card.container.querySelector('[data-redline-supervisor-breathe]') as HTMLButtonElement
      assert.ok(cardBreathe() !== null, '状态卡必须提供换气按钮')
      await click(cardBreathe())
      await click(cardBreathe())
      await until(() => dock.container.querySelector('[data-redline-supervisor-dock="1"]') === null,
        '状态卡换气成功后 Dock 没有收到共享刷新并清掉旧摘要')
      assert.equal(calls.filter(body => body.op === 'guard.breathe').length, 1, '换气请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })

  test('状态卡切模型成功 → Dock 摘要更新且旧阻塞动作消失', async () => {
    const sessionId = 'session-r9-p1-card-switch'
    const modelFields = {
      executorModel: 'provider-a/model-a',
      executorFallbackModel: 'provider-b/model-b',
      activeExecutorModel: 'provider-a/model-a',
    }
    const initial = r9BlockedCompletedSummaryOf('run-r9', 'fail', '初始阻塞')
    Object.assign(initial, modelFields)
    const updated = r9ActiveSummaryOf('run-r9', '切模型后的摘要', {
      executorModel: 'provider-a/model-a',
      executorFallbackModel: 'provider-b/model-b',
      activeExecutorModel: 'provider-b/model-b',
    })
    const { calls } = r9StubHost(initial, (body, state) => {
      if (body.op === 'guard.switch') {
        state.current = updated
        return mergeFetchResponse(updated)
      }
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      const cardSwitch = card.container.querySelector('[data-redline-supervisor-switch-executor]') as HTMLButtonElement | null
      assert.ok(cardSwitch !== null, '状态卡必须提供切换执行模型按钮')
      await click(cardSwitch)
      await until(() => (dock.container.querySelector('[data-redline-supervisor-dock-active-executor]')?.textContent ?? '')
        .includes('provider-b/model-b'), '状态卡切模型成功后 Dock 没有刷新出新的执行模型')
      assert.ok(text(dock.container).includes('切模型后的摘要'), 'Dock 必须显示切模型后的新摘要')
      assert.equal(dock.container.querySelector('[data-redline-supervisor-override]'), null,
        '刷新后 Dock 旧人工放行动作必须消失')
      assert.equal((dock.container.querySelector('.redline-guard-chip')?.textContent ?? '') === DICT_EN['supervisor.status.active'], true,
        '刷新后 Dock 状态应为进行中')
      assert.equal(calls.filter(body => body.op === 'guard.switch').length, 1, '切模型请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })
})

describe('r9 P2-1 · 状态卡写动作回包校验当前 runId', () => {
  test('同会话 runId 切换后旧成功回包被丢弃，不把状态卡改回旧 run 摘要', async () => {
    const sessionId = 'session-r9-card-runid-success'
    const pending = r9DeferredOf<Response>()
    const initial = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A 初始阻塞')
    const runB = r9ActiveSummaryOf('run-B', 'run-B 新摘要')
    const staleReply = r9BlockedCompletedSummaryOf('run-A-LATE', 'fail', 'A 迟到摘要')
    let holdRefresh = false
    const { state, calls } = r9StubHost(initial, (body) => {
      if (body.op === 'guard.continue') return pending.promise
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    }, { holdSupervisor: () => holdRefresh })
    const card = await r9MountCard(sessionId)
    try {
      const resumeA = card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resumeA !== null, '状态卡必须提供继续按钮')
      await click(resumeA)
      await until(() => calls.some(body => body.op === 'guard.continue'), 'A 的继续请求没有发出')
      state.current = runB
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => text(card.container).includes('run-B 新摘要'), '同会话轮询没有切到 run-B 摘要')
      holdRefresh = true
      await act(async () => {
        pending.resolve(mergeFetchResponse(staleReply))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.ok(text(card.container).includes('run-B 新摘要'), 'runId 已切换时旧成功回包不得覆盖当前摘要')
      assert.equal(text(card.container).includes('A 迟到摘要'), false, '旧 run 摘要不得落在当前状态卡上')
      assert.equal(card.container.querySelector('.redline-guard-chip')?.textContent, DICT_EN['supervisor.status.active'],
        '状态卡仍显示 run-B 的进行中状态')
      assert.equal(card.container.querySelector('[data-redline-supervisor-resume]'), null,
        '旧 run 的阻塞按钮不得被画到当前 run 上')
      assert.equal(card.container.querySelector('[data-redline-supervisor-override]'), null,
        '旧 run 的放行按钮不得被画到当前 run 上')
    } finally {
      await card.unmount()
    }
  })

  test('同会话 runId 切换后旧失败回包被丢弃，不显示旧 run 错误', async () => {
    const sessionId = 'session-r9-card-runid-failure'
    const pending = r9DeferredOf<Response>()
    const initial = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A 初始阻塞')
    const runB = r9ActiveSummaryOf('run-B', 'run-B 新摘要')
    const { state, calls } = r9StubHost(initial, (body) => {
      if (body.op === 'guard.continue') return pending.promise
      return mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false)
    })
    const card = await r9MountCard(sessionId)
    try {
      const resumeA = card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resumeA !== null, '状态卡必须提供继续按钮')
      await click(resumeA)
      await until(() => calls.some(body => body.op === 'guard.continue'), 'A 的继续请求没有发出')
      state.current = runB
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => text(card.container).includes('run-B 新摘要'), '同会话轮询没有切到 run-B 摘要')
      await act(async () => {
        pending.resolve(mergeFetchResponse({ ok: false, error: { code: 'redline/old', message: 'OLD-RUN-FAILURE' } }, false))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(text(card.container).includes('OLD-RUN-FAILURE'), false, '旧 run 的失败回包不得在当前卡片显示错误')
      assert.ok(text(card.container).includes('run-B 新摘要'), '当前卡片仍显示 run-B 摘要')
      assert.equal(card.container.querySelector('.redline-guard-chip')?.textContent, DICT_EN['supervisor.status.active'],
        '状态卡仍显示 run-B 的进行中状态')
      assert.equal(card.container.querySelector('[data-redline-supervisor-resume]'), null,
        '旧 run 的阻塞按钮不得被画到当前 run 上')
    } finally {
      await card.unmount()
    }
  })
})

// r10 · P2-1 跨面刷新推进 Dock 轮询代次：迟到的旧轮询不得覆盖状态卡写成功后的新摘要。
describe('r10 P2-1 · Dock 跨面刷新推进代次，旧轮询迟到不得覆盖新摘要', () => {
  test('Dock 轮询 R1 在途，状态卡写成功触发 Dock refreshNow R2 先返回新摘要；R1 迟到旧摘要被丢弃', async () => {
    const sessionId = 'session-r10-p1-dock-refresh'
    const initial = r9ActiveSummaryOf('run-r10-p1', 'INITIAL-OLD')
    const fresh = r9ActiveSummaryOf('run-r10-p1', 'FRESH-NEW', {
      status: 'completed',
      phase: 'completed',
      done: 2,
      total: 2,
      tasks: [
        { id: 'T1', title: 'FRESH-NEW', status: 'DONE' },
        { id: 'T2', title: '二', status: 'DONE' },
      ],
    })
    const stalePoll = r9ActiveSummaryOf('run-r10-p1', 'STALE-POLL-OLD')
    let holdSupervisor = false
    let serveFresh = false
    const held: { resolve: (response: Response) => void }[] = []
    const calls: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') {
        if (serveFresh) {
          serveFresh = false
          return Promise.resolve(mergeFetchResponse(fresh))
        }
        if (holdSupervisor) {
          return new Promise<Response>((resolve) => { held.push({ resolve }) })
        }
        return Promise.resolve(mergeFetchResponse(initial))
      }
      if (body.op === 'guard.rollback') {
        serveFresh = true
        return Promise.resolve(mergeFetchResponse(fresh))
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const { card, dock } = await r9MountCardAndDock(sessionId)
    try {
      await until(() => text(dock.container).includes('INITIAL-OLD') && text(card.container).includes('INITIAL-OLD'),
        '初始旧摘要没有渲染出来')
      holdSupervisor = true
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => held.length >= 2, 'Dock 与状态卡的旧轮询请求没有挂起')
      const cardRollback = card.container.querySelector('[data-redline-supervisor-rollback]') as HTMLButtonElement | null
      assert.ok(cardRollback !== null, '状态卡必须提供回退按钮')
      await click(cardRollback)
      await click(cardRollback)
      await until(() => calls.some(body => body.op === 'guard.rollback'), '状态卡回退请求没有发出')
      await until(() => text(dock.container).includes('FRESH-NEW') && text(card.container).includes('FRESH-NEW'),
        '状态卡写成功后 Dock 的 refreshNow 没有先返回新摘要')
      assert.equal(dock.container.querySelector('.redline-guard-chip')?.textContent, DICT_EN['supervisor.status.completed'],
        'refreshNow 应用的新摘要应为 completed')
      // 先在途的旧轮询 R1 迟到返回一份与初始摘要不同的旧摘要（旧实现会 applySnapshot 覆盖）。
      await act(async () => {
        for (const item of held) item.resolve(mergeFetchResponse(stalePoll))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.ok(text(dock.container).includes('FRESH-NEW'), 'Dock 仍必须保留 refreshNow 的新摘要')
      assert.equal(text(dock.container).includes('STALE-POLL-OLD'), false, '迟到的旧轮询不得覆盖新摘要')
      assert.equal(dock.container.querySelector('.redline-guard-chip')?.textContent, DICT_EN['supervisor.status.completed'],
        '完成态不得被旧轮询覆盖回旧状态')
      assert.ok(text(card.container).includes('FRESH-NEW'), '状态卡也必须保留动作后的新摘要')
      assert.equal(calls.filter(body => body.op === 'guard.rollback').length, 1, '回退请求只发一次')
    } finally {
      await card.unmount()
      await dock.unmount()
    }
  })
})

// r10 · P2-2 状态卡自己的 applySupervisorSnapshot 也要在 runId 变化时作废旧 run token；
// run-A → null → run-B 会把 WorktreeMergeArea 卸载再重挂，它的 scopeRef 早已丢失。
describe('r10 P2-2 · 状态卡 runId 变化直接作废旧 run token', () => {
  test('同会话 run-A → null → run-B：旧 token 不锁新 run，新 run 按钮可用且 handler 放行', async () => {
    const sessionId = 'session-r10-p2-card-null-new'
    const initial = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A-INITIAL')
    const runB = r9BlockedCompletedSummaryOf('run-B', 'insufficient', 'B-NEW')
    const runBResumed = r9ActiveSummaryOf('run-B', 'B-RESUMED')
    const staleA = r9BlockedCompletedSummaryOf('run-A', 'fail', 'A-LATE')
    const pendingA = r9DeferredOf<Response>()
    let current: Record<string, unknown> | null = initial
    const calls: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') return Promise.resolve(mergeFetchResponse(current))
      if (body.op === 'guard.continue') {
        if (body.runId === 'run-A') return pendingA.promise
        current = runBResumed
        return Promise.resolve(mergeFetchResponse(runBResumed))
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const card = await r9MountCard(sessionId)
    try {
      await until(() => text(card.container).includes('A-INITIAL'), 'A 的阻塞摘要没有渲染')
      const resumeA = card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resumeA !== null, '状态卡必须提供 A 的继续按钮')
      await click(resumeA)
      await until(() => calls.some(body => body.op === 'guard.continue' && body.runId === 'run-A'),
        'A 的继续请求没有发出')
      assert.equal(mergeActionBusyOf(sessionId), true, 'A 的写动作在途必须锁定同会话')
      // 同会话摘要先变 null（WorktreeMergeArea 随之卸载），再出现新 run-B。
      current = null
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => card.container.querySelector('[data-redline-supervisor-card]') === null,
        '摘要为 null 时状态卡应隐藏')
      current = runB
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => text(card.container).includes('B-NEW'), 'run-B 摘要没有渲染')
      assert.equal(mergeActionBusyOf(sessionId), false, 'runId 变化（old→null→new）必须作废 run-A 的 token')
      const resumeB = card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resumeB !== null, 'run-B 必须提供继续按钮')
      assert.equal(resumeB.disabled, false, 'run-B 的继续按钮必须可用')
      await click(resumeB)
      await until(() => calls.some(body => body.op === 'guard.continue' && body.runId === 'run-B'),
        'run-B 的写动作必须被 handler 放行')
      await until(() => text(card.container).includes('B-RESUMED'), 'run-B 的动作回包没有应用')
      // 旧 run-A 的迟到回包不得覆盖当前 run-B。
      await act(async () => {
        pendingA.resolve(mergeFetchResponse(staleA))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.ok(text(card.container).includes('B-RESUMED'), 'run-B 摘要仍保留')
      assert.equal(text(card.container).includes('A-LATE'), false, '旧 run-A 的回包不得覆盖当前卡片')
      assert.equal(calls.filter(body => body.op === 'guard.continue' && body.runId === 'run-A').length, 1,
        'A 的请求只发一次')
    } finally {
      await card.unmount()
    }
  })
})

// r11 P2 · 跨挂载面摘要观察顺序：状态卡已观察 B 且 B token 在途时，Dock 迟到的旧 A
// 轮询（发起序号早于状态卡观察到 B 的序号）必须整份丢弃，不得作废 B token 或覆盖摘要。
describe('r11 P2 · 跨挂载面乱序旧摘要不得作废当前 run token', () => {
  test('状态卡先观察 B 且 B token 在途 → Dock 迟到旧 A 轮询返回：B 仍锁定、Dock 仍显示 B', async () => {
    const sessionId = 'session-r11-p2-summary-order'
    const summaryA0 = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A-INITIAL')
    const summaryBFresh = r9BlockedCompletedSummaryOf('run-B', 'insufficient', 'B-FRESH')
    const summaryALate = r9BlockedCompletedSummaryOf('run-A', 'fail', 'A-LATE')
    let hostSummary = summaryA0
    let holdNextSupervisor = false
    const held: { resolve: (response: Response) => void }[] = []
    const calls: Record<string, unknown>[] = []
    const pendingContinue = r9DeferredOf<Response>()
    let continueSettled = false
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') {
        if (holdNextSupervisor) {
          holdNextSupervisor = false
          return new Promise<Response>((resolve) => { held.push({ resolve }) })
        }
        return Promise.resolve(mergeFetchResponse(hostSummary))
      }
      if (body.op === 'guard.continue') return pendingContinue.promise
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const Dock = makeSupervisorDock(kit, { pollMs: 0 })
    const dock = await mount(h(Dock, { sessionId } as never))
    let card: Mounted | null = null
    try {
      await until(() => text(dock.container).includes('A-INITIAL'), 'Dock 初始摘要没有渲染')
      // 宿主摘要 A→B：Dock 先拿到 B。
      hostSummary = summaryBFresh
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => text(dock.container).includes('B-FRESH'), 'Dock 没有切到 B 摘要')
      // Dock 发出一次之后会迟到返回旧 A 的轮询并挂起（此时状态卡尚未挂载）。
      holdNextSupervisor = true
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => held.length === 1, 'Dock 的旧轮询没有挂起')
      // 状态卡挂载后先观察到 B（发起序号晚于 Dock 的旧轮询），并在 B 上发起写动作。
      card = await r9MountCard(sessionId)
      await until(() => text(card!.container).includes('B-FRESH'), '状态卡没有观察到 B')
      const resumeButton = (): HTMLButtonElement | null =>
        card!.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      const resumeB = resumeButton()
      assert.ok(resumeB !== null, '状态卡 B 必须提供继续按钮')
      await click(resumeB)
      await until(() => calls.some(body => body.op === 'guard.continue' && body.runId === 'run-B'),
        'B 的写请求没有发出')
      assert.equal(mergeActionBusyOf(sessionId), true, 'B 的写动作在途必须锁定同会话')
      assert.equal(resumeB.disabled, true, 'B 在途时继续按钮必须禁用')
      // 现在让 Dock 迟到的旧 A 轮询返回。
      await act(async () => {
        held[0].resolve(mergeFetchResponse(summaryALate))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(mergeActionBusyOf(sessionId), true, '迟到旧 A 不得作废 B 的在途 token')
      assert.ok(text(dock.container).includes('B-FRESH'), 'Dock 仍必须显示 B 摘要')
      assert.equal(text(dock.container).includes('A-LATE'), false, 'Dock 不得把旧 A 摘要写回当前会话')
      assert.ok(text(card.container).includes('B-FRESH'), '状态卡仍必须显示 B 摘要')
      const resumeStillB = resumeButton()
      assert.ok(resumeStillB !== null, 'B 的继续按钮仍在')
      assert.equal(resumeStillB.disabled, true, '旧 A 返回后 B 继续按钮仍必须禁用')
      resumeStillB.disabled = false
      await click(resumeStillB)
      assert.equal(calls.filter(body => body.op === 'guard.continue').length, 1,
        '旧 A 返回后绕过 disabled 的点击仍必须被 handler 入口拒绝')
      // B 请求自身结算后写锁才释放。
      continueSettled = true
      await act(async () => {
        pendingContinue.resolve(mergeFetchResponse(summaryBFresh))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      await until(() => mergeActionBusyOf(sessionId) === false, 'B 请求自身 finally 结算后写锁才释放')
    } finally {
      if (!continueSettled) pendingContinue.resolve(mergeFetchResponse(hostSummary))
      for (const item of held) item.resolve(mergeFetchResponse(summaryALate))
      if (card !== null) await card.unmount()
      await dock.unmount()
    }
  })
})

// r12 P2 · 状态卡方向对称：Dock 先观察 B 且持有 B 写 token 时，状态卡更早发起的
// 旧 A 轮询/刷新迟到返回都必须按观察序号整份丢弃，不能作废 B token 或覆盖摘要。
describe('r12 P2 · 状态卡方向对称：Dock 先观察 B 后状态卡迟到旧 A 回包被拒', () => {
  test('状态卡旧 A 刷新与轮询回包迟到：B token 仍锁定、Dock 仍显示 B、状态卡不被旧 A 覆盖', async () => {
    const sessionId = 'session-r12-p2-card-stale-a'
    const summaryA0 = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A-INITIAL')
    const summaryBFresh = r9BlockedCompletedSummaryOf('run-B', 'insufficient', 'B-FRESH')
    const summaryALate = r9BlockedCompletedSummaryOf('run-A', 'fail', 'A-LATE')
    let hostSummary = summaryA0
    let holdSupervisor = 0
    const held: { resolve: (response: Response) => void }[] = []
    const calls: Record<string, unknown>[] = []
    const pendingContinue = r9DeferredOf<Response>()
    let continueSettled = false
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') {
        if (holdSupervisor > 0) {
          holdSupervisor -= 1
          return new Promise<Response>((resolve) => { held.push({ resolve }) })
        }
        return Promise.resolve(mergeFetchResponse(hostSummary))
      }
      if (body.op === 'guard.continue') return pendingContinue.promise
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const card = await r9MountCard(sessionId)
    let dock: Mounted | null = null
    let cardAlive = true
    try {
      await until(() => text(card.container).includes('A-INITIAL'), '状态卡 A 初始摘要没有渲染')
      // 旧 A 刷新先发起并挂起（它推进代次后，随后的轮询与之共享同一代次）。
      holdSupervisor = 1
      await act(async () => {
        notifyMergeActionRefresh(sessionId)
        await Promise.resolve()
      })
      await until(() => held.length === 1, '状态卡旧 A 刷新没有挂起')
      holdSupervisor = 1
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => held.length === 2, '状态卡旧 A 轮询没有挂起')
      // 宿主摘要切到 B；Dock 先观察到 B，并在 B 上发起写动作持有 token。
      hostSummary = summaryBFresh
      const Dock = makeSupervisorDock(kit, { pollMs: 0 })
      dock = await mount(h(Dock, { sessionId } as never))
      await until(() => text(dock!.container).includes('B-FRESH'), 'Dock 没有观察到 B 摘要')
      const resumeB = dock.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resumeB !== null, 'Dock 的 B 摘要必须提供继续按钮')
      await click(resumeB)
      await until(() => calls.some(body => body.op === 'guard.continue' && body.runId === 'run-B'),
        'B 的写请求没有发出')
      assert.equal(mergeActionBusyOf(sessionId), true, 'B 写动作在途必须锁定同会话')
      await act(async () => {
        for (const item of held) item.resolve(mergeFetchResponse(summaryALate))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(mergeActionBusyOf(sessionId), true, '迟到旧 A 不得作废 Dock 的 B token')
      assert.ok(text(dock.container).includes('B-FRESH'), 'Dock 仍必须显示 B 摘要')
      assert.equal(text(card.container).includes('A-LATE'), false,
        '状态卡迟到的旧 A 刷新/轮询不得覆盖当前摘要')
      assert.ok(text(card.container).includes('A-INITIAL'), '未被新观察覆盖前状态卡仍保留自己的初始摘要')
      continueSettled = true
      await act(async () => {
        pendingContinue.resolve(mergeFetchResponse(summaryBFresh))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      await until(() => mergeActionBusyOf(sessionId) === false, 'B 请求自身结算后写锁才释放')
    } finally {
      if (!continueSettled) pendingContinue.resolve(mergeFetchResponse(summaryBFresh))
      for (const item of held) item.resolve(mergeFetchResponse(summaryALate))
      if (dock !== null) await dock.unmount()
      if (cardAlive) {
        await card.unmount()
        cardAlive = false
      }
    }
  })
})

// r12 P2 · 状态卡卸载后迟到的刷新/写回包不得继续 claim / observe / setState / notify。
describe('r12 P2 · 状态卡卸载后迟到摘要回包被丢弃', () => {
  test('refreshSupervisorNow 在途时卸载并启动新 run token：迟到旧摘要不得作废新 token', async () => {
    const sessionId = 'session-r12-card-refresh-unmount'
    const summaryA = r9ActiveSummaryOf('run-A', 'A-INITIAL')
    let hostSummary: Record<string, unknown> = summaryA
    let holdSupervisor = 0
    const held: { resolve: (response: Response) => void }[] = []
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (body.op === 'guard.supervisor') {
        if (holdSupervisor > 0) {
          holdSupervisor -= 1
          return new Promise<Response>((resolve) => { held.push({ resolve }) })
        }
        return Promise.resolve(mergeFetchResponse(hostSummary))
      }
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const card = await r9MountCard(sessionId)
    let cardAlive = true
    let token: ReturnType<typeof startMergeAction> | null = null
    try {
      await until(() => text(card.container).includes('A-INITIAL'), '状态卡初始摘要没有渲染')
      holdSupervisor = 1
      await act(async () => {
        notifyMergeActionRefresh(sessionId)
        await Promise.resolve()
      })
      await until(() => held.length === 1, '状态卡刷新没有挂起')
      await card.unmount()
      cardAlive = false
      token = startMergeAction(sessionId, 'run-B')
      assert.equal(mergeActionBusyOf(sessionId), true, 'run-B 写 token 在途')
      await act(async () => {
        hostSummary = r9ActiveSummaryOf('run-A', 'A-LATE')
        held[0].resolve(mergeFetchResponse(hostSummary))
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(mergeActionBusyOf(sessionId), true,
        '卸载后的旧 refreshSupervisorNow 回包不得作废 run-B 的在途 token')
    } finally {
      if (cardAlive) await card.unmount()
      if (token !== null) endMergeAction(token)
    }
  })

  test('runSupervisorWrite 在途时卸载：迟到成功回包不得 claim/observe，也不得通知其它面刷新', async () => {
    const sessionId = 'session-r12-card-write-unmount'
    const summaryA = r9BlockedCompletedSummaryOf('run-A', 'insufficient', 'A-INITIAL')
    const pending = r9DeferredOf<Response>()
    const calls: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }): Promise<Response> => {
      if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push(body)
      if (body.op === 'guard.supervisor') return Promise.resolve(mergeFetchResponse(summaryA))
      if (body.op === 'guard.continue') return pending.promise
      return Promise.resolve(mergeFetchResponse({ ok: false, code: 'redline/unknown-op', message: String(body.op) }, false))
    })
    const card = await r9MountCard(sessionId)
    let cardAlive = true
    let settled = false
    try {
      await until(() => text(card.container).includes('A-INITIAL'), '状态卡阻塞摘要没有渲染')
      const resume = card.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
      assert.ok(resume !== null, '状态卡必须提供继续按钮')
      await click(resume)
      await until(() => calls.some(body => body.op === 'guard.continue'), '写请求没有发出')
      assert.equal(mergeActionBusyOf(sessionId), true, '写请求在途 token 已登记')
      const before = mergeActionSummaryObservationOf(sessionId)?.lastObservedSequence
      let refreshNotified = 0
      const offSpy = subscribeMergeActionRefresh(sessionId, () => { refreshNotified += 1 })
      await card.unmount()
      cardAlive = false
      await act(async () => {
        pending.resolve(mergeFetchResponse(r9ActiveSummaryOf('run-A', 'A-RESOLVED')))
        settled = true
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      offSpy()
      assert.equal(refreshNotified, 0, '卸载后迟到写回包不得通知其它挂载面刷新')
      assert.equal(mergeActionSummaryObservationOf(sessionId)?.lastObservedSequence, before,
        '卸载后迟到写回包不得 claim/observe 推进摘要观察序号')
    } finally {
      if (cardAlive) await card.unmount()
      if (!settled) pending.resolve(mergeFetchResponse(r9ActiveSummaryOf('run-A', 'A-RESOLVED')))
    }
  })
})

afterEach(() => { vi.unstubAllGlobals() })

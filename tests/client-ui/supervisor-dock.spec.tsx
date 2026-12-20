import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  makeSupervisorDock,
  shouldAutoExpandSupervisorDock,
} from '../../src/client/components/supervisorDock'
import type {
  MergeAppliedSnapshot,
  MergePreviewSnapshot,
  SupervisorStatusSummary,
  SupervisorSwitchInput,
} from '../../src/client/redlineChannel'
import { DICT_EN } from '../../src/client/i18n'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeKit, mount, query, text, until, type Mounted } from '../client/helpers/kit'
import {
  endMergeAction, mergeActionBusyOf, mergeActionSummaryObservationOf, notifyMergeActionRefresh,
  startMergeAction, subscribeMergeActionRefresh,
} from '../../src/client/components/mergeActionBus'

const kit = makeKit()

function summaryOf(overrides: Partial<SupervisorStatusSummary> = {}): SupervisorStatusSummary {
  return {
    runId: '20261205-demo-run',
    status: 'active',
    guardTier: 'supervised',
    done: 1,
    total: 4,
    currentTaskId: 'T2',
    tasks: [
      { id: 'T1', title: '基线', status: 'DONE' },
      { id: 'T2', title: '拆四模块', status: 'IN_PROGRESS' },
      { id: 'T3', title: '文档收口', status: 'TODO' },
      { id: 'T4', title: '真网关回归', status: 'TODO' },
    ],
    worktreeBranch: 'guard/20261205-demo-run',
    worktreeMode: 'dsh',
    originBranch: 'dev',
    mergeTargets: [
      { branch: 'dev' },
      { branch: 'main' },
    ],
    evaluatorModel: 'dimagent-oauth/deepseek-v4.1-flash (high)',
    executorModel: 'dimagent-oauth/deepseek-v4.1-flash (high)',
    visualWitness: true,
    ...overrides,
  } as SupervisorStatusSummary
}

function previewOf(sessionId: string, branch: string): MergePreviewSnapshot {
  return {
    sessionId,
    preview: {
      runId: '20261205-demo-run',
      sourceBranch: 'guard/20261205-demo-run',
      sourceHeadSha: '147cd66000000000000000000000000000000000',
      targetBranch: branch,
      targetHeadSha: '23c5386000000000000000000000000000000000',
      aheadCount: 4,
      canMerge: true,
      reasonCode: 'ready',
      commandPreview: `git checkout ${branch} && git merge --no-ff guard/20261205-demo-run`,
      mergeToken: 'tok-merge-1',
      conflictFiles: [],
      dirtyFiles: [],
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('SupervisorDock (conversation.input.dock, R6-R12)', () => {
  test('shouldAutoExpandSupervisorDock pure policy: active/paused false, completed/blocked/missing true', () => {
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ status: 'active' })), false)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ status: 'paused' })), false)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ status: 'completed', done: 4 })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ status: 'blocked' })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({ status: 'active', worktreeMissing: true })), true)
    assert.equal(shouldAutoExpandSupervisorDock(summaryOf({
      status: 'active',
      tasks: [{ id: 'T1', title: '基线', status: 'BLOCKED', blockedReason: '探针红灯' }],
    })), true)
  })

  test('P1-11 a completed run that was already merged stays folded on reopen', () => {
    const merged = {
      from: 'guard/20261206-demo-run',
      fromSha: 'a'.repeat(40),
      to: 'dev',
      toSha: 'b'.repeat(40),
      mergeSha: 'c'.repeat(40),
      at: 1,
    }
    assert.equal(
      shouldAutoExpandSupervisorDock(summaryOf({ status: 'completed', merged })),
      false,
      'merged runs must not re-expand every time the session is opened',
    )
    assert.equal(
      shouldAutoExpandSupervisorDock(summaryOf({ status: 'completed', merged: { ...merged, to: 'main' } })),
      false,
      'the target branch is not hard-coded',
    )
    assert.equal(
      shouldAutoExpandSupervisorDock(summaryOf({ status: 'completed', merged: { ...merged, to: '' } })),
      true,
      'a malformed merge record still expands so the human can act',
    )
    assert.equal(
      shouldAutoExpandSupervisorDock(summaryOf({ status: 'blocked', merged })),
      true,
      'blocked outranks merged',
    )
    assert.equal(
      shouldAutoExpandSupervisorDock(summaryOf({ status: 'completed', merged, worktreeMissing: true })),
      true,
      'a missing checkout always needs attention',
    )
  })

  test('R6 (negative): ordinary session (readSupervisor returns null) renders nothing', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: null }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-ordinary' }))
    await flushMicrotasks()
    assert.equal(m.container.innerHTML, '')
    await m.unmount()
  })

  test('R7: active supervised run renders compact collapsed bar above composer and toggles open on click', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: summaryOf({ status: 'active' }) }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-active' }))
    await flushMicrotasks()
    const root = query<HTMLElement>(m.container, '[data-redline-supervisor-dock="1"]')
    assert.ok(root !== null)
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '0')
    assert.equal(m.container.querySelector('[data-redline-supervisor-dock-body="1"]'), null)
    assert.ok((root.textContent ?? '').includes('1/4'))
    assert.ok((root.textContent ?? '').includes('T2 · 拆四模块'))

    const toggle = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]')
    assert.ok(toggle !== null)
    await act(async () => { toggle.click() })
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '1')
    assert.ok(query(m.container, '[data-redline-supervisor-dock-body="1"]') !== null)
    await m.unmount()
  })

  test('R8 & R11: completed run auto-expands with merge confirmation and portals modal to document.body', async () => {
    const completed = summaryOf({
      status: 'completed',
      done: 4,
      total: 4,
      currentTaskId: undefined,
      tasks: [
        { id: 'T1', title: '基线', status: 'DONE' },
        { id: 'T2', title: '拆四模块', status: 'DONE' },
        { id: 'T3', title: '文档收口', status: 'DONE' },
        { id: 'T4', title: '真网关回归', status: 'DONE' },
      ],
    })
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: completed }),
      previewMerge: async (sid, input) => ({ ok: true, value: previewOf(sid, input.targetBranch) }),
      applyMerge: async (sid, input): Promise<{ ok: true; value: MergeAppliedSnapshot }> => ({
        ok: true,
        value: {
          sessionId: sid,
          applied: {
            sourceBranch: 'guard/20261205-demo-run',
            targetBranch: input.targetBranch,
            mergeSha: 'abcdef1234567890',
            preview: previewOf(sid, input.targetBranch).preview,
          },
        },
      }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-done' }))
    await flushMicrotasks()
    const root = query<HTMLElement>(m.container, '[data-redline-supervisor-dock="1"]')
    assert.ok(root !== null)
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '1')
    const devBtn = query<HTMLButtonElement>(m.container, '[data-testid="merge-target-dev"]')
    assert.ok(devBtn !== null, 'completed dock shows merge-to-origin button')
    assert.ok(query(m.container, '[data-testid="merge-target-main"]') !== null)

    await act(async () => { devBtn.click() })
    await flushMicrotasks()
    // Portal check (R11): modal must live in document.body, NOT inside the dock container.
    assert.equal(m.container.querySelector('[data-testid="merge-confirm-dialog"]'), null, 'dialog is portaled out of dock container')
    const portaled = document.body.querySelector('[data-testid="merge-confirm-dialog"]')
    assert.ok(portaled !== null, 'dialog is mounted in document.body')
    await m.unmount()
  })

  test('R9: blocked run auto-expands with alert message', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({ status: 'blocked', blockedReason: '里程碑检查未通过' }),
      }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-blocked' }))
    await flushMicrotasks()
    const root = query<HTMLElement>(m.container, '[data-redline-supervisor-dock="1"]')
    assert.ok(root !== null)
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '1')
    assert.ok((root.textContent ?? '').includes('里程碑检查未通过'))
    await m.unmount()
  })

  test('R10: active -> completed transition auto-expands the dock', async () => {
    let current = summaryOf({ status: 'active' })
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      pollMs: 20,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-transition' }))
    await flushMicrotasks()
    const root = query<HTMLElement>(m.container, '[data-redline-supervisor-dock="1"]')
    assert.ok(root !== null)
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '0')

    current = summaryOf({ status: 'completed', done: 4, total: 4, currentTaskId: undefined })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 60))
    })
    assert.equal(root.getAttribute('data-redline-supervisor-dock-expanded'), '1')
    await m.unmount()
  })

  test('R12: switching sessionId clears previous session state immediately', async () => {
    const map = new Map<string, SupervisorStatusSummary | null>([
      ['sess-A', summaryOf({ status: 'completed', done: 4, total: 4 })],
      ['sess-B', null],
    ])
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async sid => ({ ok: true, value: map.get(sid) ?? null }),
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-A' }))
    await flushMicrotasks()
    assert.ok(query(m.container, '[data-redline-supervisor-dock="1"]') !== null)

    await m.update(h(Dock, { sessionId: 'sess-B' }))
    await flushMicrotasks()
    assert.equal(m.container.querySelector('[data-redline-supervisor-dock="1"]'), null)
    await m.unmount()
  })
})

// WP2：旧状态卡独有的督导能力收口到 Dock —— 阻塞原因行 / hostGoal / 模型切换 /
// 换气 / 通用回退 / 本地化失败提示 / 共享写锁与武装态清零。断言只取 bool/string。
describe('WP2 · SupervisorDock 承接旧状态卡督导能力', () => {
  async function mountWith(
    summary: SupervisorStatusSummary,
    deps: Parameters<typeof makeSupervisorDock>[1] = {},
    sessionId = 'sess-wp2-dock',
  ): Promise<Mounted> {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: summary }),
      pollMs: 0,
      ...deps,
    })
    const m = await mount(h(Dock, { sessionId } as never))
    await until(() => m.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
    if (m.container.querySelector('[data-redline-supervisor-dock-body="1"]') === null) {
      const toggle = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]')
      await act(async () => { toggle.click() })
    }
    return m
  }

  test('hostGoal 阻塞显示 blocked 芯片/原因行/继续入口；L1 忽略 hostGoal 且不画回退', async () => {
    const resumes: (string | undefined)[] = []
    const blocked = summaryOf({
      status: 'active', phase: 'running',
      hostGoal: {
        phase: 'blocked', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256,
        blockedCode: 'round-limit', blockedMessage: 'Goal reached its configured limit of 256 rounds.',
      },
    })
    const m = await mountWith(blocked, {
      resumeSupervisor: async (_sid, runId, options) => {
        resumes.push(`${runId}:${options?.overrideMilestone === true ? 'override' : 'plain'}`)
        return { ok: true, value: blocked }
      },
    })
    try {
      const root = m.container.querySelector('[data-redline-supervisor-dock="1"]') as HTMLElement
      const rootText = text(root)
      assert.ok(rootText.includes(DICT_EN['supervisor.status.blocked']), '宿主目标阻塞时芯片必须是 blocked')
      assert.equal(rootText.includes(DICT_EN['supervisor.status.active']), false, '停摆的运行不得仍叫 running')
      const note = m.container.querySelector('[data-redline-supervisor-host-goal="blocked"]')
      assert.equal(note !== null, true, 'hostGoal 原因行必须渲染')
      assert.ok(text(note as HTMLElement).includes('round-limit'))
      const resume = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      await act(async () => { resume.click() })
      await until(() => resumes.length === 1, '继续请求没有发出')
      assert.deepEqual(resumes, ['20261205-demo-run:plain'])
    } finally { await m.unmount() }

    const l1 = await mountWith(summaryOf({
      runId: 'l1:wp2', guardTier: 'side-eval', status: 'completed', phase: 'completed',
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
      hostGoal: { phase: 'paused', activation: 'disarmed' },
    }))
    try {
      assert.equal(l1.container.querySelector('[data-redline-supervisor-host-goal]') === null, true)
      assert.equal(l1.container.querySelector('[data-redline-supervisor-rollback]') === null, true)
      assert.equal(l1.container.querySelector('[data-redline-supervisor-resume]') === null, true)
    } finally { await l1.unmount() }
  })

  test('阻塞原因行绑定固定文案与动作 id；未知分类只读；换气两次确认后跳新会话', async () => {
    const switched: SupervisorSwitchInput[] = []
    const coder = summaryOf({
      status: 'active', phase: 'running', blockedReason: '评估器连续 3 次不可用',
      blockCategory: 'infra-quota' as SupervisorStatusSummary['blockCategory'],
      suggestedAction: '换执行回退模型并继续', suggestedActionId: 'switch-executor',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder',
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge-fb',
    })
    const m = await mountWith(coder, {
      switchSupervisor: async (_sid, input) => { switched.push(input); return { ok: true, value: coder } },
    })
    try {
      const row = m.container.querySelector('[data-redline-supervisor-block-category="infra-quota"]')
      assert.equal(row !== null, true, '阻塞原因行必须带已知分类')
      assert.ok(text(row as HTMLElement).includes(DICT_EN['supervisor.block.infra-quota']))
      assert.ok(text(row as HTMLElement).includes('换执行回退模型并继续'))
      const action = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-block-action="switch-executor"]')
      await act(async () => { action.click() })
      await until(() => switched.length === 1, '阻塞行动作没有派发 guard.switch')
      assert.deepEqual(switched[0], { runId: '20261205-demo-run', role: 'executor', resume: true })
    } finally { await m.unmount() }

    const unknown = await mountWith(summaryOf({ blockedReason: '未知', blockCategory: 'mystery' as never, suggestedActionId: 'mystery-action' }))
    try {
      assert.equal(unknown.container.querySelector('[data-redline-supervisor-block-unknown="1"]') !== null, true)
      assert.equal(unknown.container.querySelectorAll('[data-redline-supervisor-block-action]').length, 0, '未知动作不得变成按钮')
    } finally { await unknown.unmount() }

    const opened: string[] = []
    const breaths: string[] = []
    const active = summaryOf({ status: 'active', phase: 'running' })
    const b = await mountWith(active, {
      breatheSupervisor: async (_sid, runId) => { breaths.push(runId); return { ok: true, value: { sessionId: 'sess-breathed', runId } } },
      openSession: (sid: string) => { opened.push(sid) },
    })
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(b.container, '[data-redline-supervisor-breathe]')
      assert.equal(text(btn()), DICT_EN['supervisor.breathe'])
      await act(async () => { btn().click() })
      assert.equal(breaths.length, 0, '第一次点击只武装')
      assert.equal(text(btn()), DICT_EN['supervisor.breatheArmed'])
      await act(async () => { btn().click() })
      await until(() => breaths.length === 1, '换气请求没有发出')
      assert.deepEqual(breaths, ['20261205-demo-run'])
      await until(() => opened.includes('sess-breathed'), '换气成功后没有跳转新会话')
      await until(() => b.container.querySelector('[data-redline-supervisor-dock="1"]') === null, '换气成功后旧卡片必须清空')
    } finally { await b.unmount() }
  })

  test('通用回退两击确认；失败原因本地化；工作树缺失不误画；非审阅停机保留通用继续/回退', async () => {
    const rollbacks: string[] = []
    const completed = summaryOf({
      status: 'completed', phase: 'completed', done: 4, total: 4,
      currentTaskId: undefined,
      tasks: [
        { id: 'T1', title: '一', status: 'DONE' }, { id: 'T2', title: '二', status: 'DONE' },
        { id: 'T3', title: '三', status: 'DONE' }, { id: 'T4', title: '四', status: 'DONE' },
      ],
    })
    const m = await mountWith(completed, {
      rollbackSupervisor: async (_sid, runId) => { rollbacks.push(runId); return { ok: true, value: summaryOf({ status: 'active', phase: 'running', tasks: completed.tasks }) } },
    })
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-rollback]')
      assert.equal(text(btn()), DICT_EN['supervisor.rollback'])
      await act(async () => { btn().click() })
      assert.equal(rollbacks.length, 0, '第一次点击只武装')
      assert.equal(text(btn()), DICT_EN['supervisor.rollbackArmed'])
      await act(async () => { btn().click() })
      await until(() => rollbacks.length === 1, '通用回退没有发出')
    } finally { await m.unmount() }

    const failing = await mountWith(completed, {
      rollbackSupervisor: async () => ({ ok: false, code: 'redline/turn-open', message: 'the session has an open turn' }),
    })
    try {
      const btn = query<HTMLButtonElement>(failing.container, '[data-redline-supervisor-rollback]')
      await act(async () => { btn.click() })
      await act(async () => { btn.click() })
      const expected = DICT_EN['supervisor.actionFailedDetail']
        .replace('{action}', DICT_EN['supervisor.rollbackFailed'])
        .replace('{reason}', DICT_EN['redline.err.turn-open'])
      await until(() => text(failing.container).includes(expected), 'turn-open 拒绝必须本地化')
      assert.equal(failing.container.querySelector('[data-redline-supervisor-error="1"]') !== null, true)
    } finally { await failing.unmount() }

    const missing = await mountWith(summaryOf({ status: 'completed', phase: 'completed', worktreeMissing: true }))
    try {
      assert.equal(missing.container.querySelector('[data-redline-supervisor-rollback]') === null, true, '工作树缺失时不得出现回退')
    } finally { await missing.unmount() }

    const fuseCalls: string[] = []
    const fuse = await mountWith(summaryOf({
      status: 'blocked', phase: 'blocked', goalBlockKind: undefined, done: 1, total: 3,
      blockedReason: '连续 2 轮没有产生新东西',
    }), {
      resumeSupervisor: async (_sid, runId) => {
        fuseCalls.push('resume:' + runId)
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
      rollbackSupervisor: async (_sid, runId) => {
        fuseCalls.push('rollback:' + runId)
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
    })
    try {
      const resume = query<HTMLButtonElement>(fuse.container, '[data-redline-supervisor-resume]')
      assert.equal(text(resume), DICT_EN['supervisor.resume'], '非审阅停机仍给通用继续')
      await act(async () => { resume.click() })
      await until(() => fuseCalls.length === 1, '非审阅停机的继续请求没有发出')
      assert.deepEqual(fuseCalls, ['resume:20261205-demo-run'])
      const rollback = (): HTMLButtonElement => query<HTMLButtonElement>(fuse.container, '[data-redline-supervisor-rollback]')
      assert.equal(text(rollback()), DICT_EN['supervisor.rollback'], '非审阅停机仍给通用回退')
      await act(async () => { rollback().click() })
      assert.equal(text(rollback()), DICT_EN['supervisor.rollbackArmed'], '通用回退第一次点击只武装')
      await act(async () => { rollback().click() })
      await until(() => fuseCalls.length === 2, '非审阅停机的回退请求没有发出')
      assert.deepEqual(fuseCalls, ['resume:20261205-demo-run', 'rollback:20261205-demo-run'])
    } finally { await fuse.unmount() }
  })

  test('武装清零与并发互斥：外部 action-start 清空回退/换气/放行；忙时绕过 disabled 的点击被入口拒绝', async () => {
    const sessionId = 'sess-wp2-lock'
    const active = summaryOf({
      status: 'active', phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed' },
    })
    const m = await mountWith(active, { readSupervisor: async () => ({ ok: true, value: active }) }, sessionId)
    try {
      const breathe = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-breathe]')
      const rollback = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-rollback]')
      await act(async () => { breathe().click() })
      assert.equal(text(breathe()), DICT_EN['supervisor.breatheArmed'])
      await act(async () => { rollback().click() })
      assert.equal(text(breathe()), DICT_EN['supervisor.breathe'], '回退武装必须清掉换气确认态')
      assert.equal(text(rollback()), DICT_EN['supervisor.rollbackArmed'])
      let token: ReturnType<typeof startMergeAction> | null = null
      await act(async () => { token = startMergeAction(sessionId, active.runId) })
      await until(() => text(rollback()) === DICT_EN['supervisor.rollback'], '外部 action-start 必须同步清零回退武装态')
      assert.equal(rollback().disabled, true)
      assert.equal(breathe().disabled, true)
      rollback().disabled = false
      await act(async () => { rollback().click() })
      assert.equal(text(rollback()), DICT_EN['supervisor.rollback'], '忙时点击不得重新武装')
      await act(async () => { if (token !== null) endMergeAction(token) })
      await until(() => rollback().disabled === false && breathe().disabled === false, '结算后解除禁用')
    } finally { await m.unmount() }
  })
})

// The dock sits in the composer's footer band. Its host siblings (TodoPanel,
// quick replies) never paint full width there: the panel is the composer card
// minus side clearance and both dock insets, centered. A bare `width: 100%`
// rendered full-bleed and visibly wider than the input box (user 2026-12-05:
// 「在输入框上面太宽了，是100%…要参考快捷回复一样的宽度设置」).
describe('SupervisorDock geometry (composer width, not full bleed)', () => {
  const CSS = readFileSync(join(process.cwd(), 'src/client/styles/stats.css'), 'utf8')

  /** The declaration block of one flat selector, or '' when absent. */
  function ruleOf(selector: string): string {
    const start = CSS.indexOf(`${selector} {`)
    if (start < 0) return ''
    const end = CSS.indexOf('}', start)
    return end < 0 ? '' : CSS.slice(start, end)
  }

  test('the dock card is clamped and centered by the composer tokens', () => {
    const rule = ruleOf('.redline-supervisor-dock')
    assert.notEqual(rule, '', 'the dock rule must exist')
    assert.match(rule, /var\(--dsh-composer-side-clearance, 16px\)/, 'side clearance token')
    assert.match(rule, /var\(--dsh-composer-dock-inset, 8px\)/, 'dock inset token')
    assert.match(rule, /var\(--dsh-composer-card-max-width, 840px\)/, 'composer card max width token')
    assert.match(rule, /margin: 0 auto/, 'centered like the host dock siblings')
    assert.match(rule, /box-sizing: border-box/, 'the width calc includes the borders')
  })

  test('negative: the dock never falls back to a bare 100% width', () => {
    const rule = ruleOf('.redline-supervisor-dock')
    assert.doesNotMatch(rule, /width:\s*100%/, 'full-bleed width is the regression this pins')
    assert.doesNotMatch(rule, /max-width:\s*100%/)
  })

  test('the expanded dock clamps height and scrolls its body vertically on mobile', () => {
    const dock = ruleOf('.redline-supervisor-dock')
    const bar = ruleOf('.redline-supervisor-dock-bar')
    const body = ruleOf('.redline-supervisor-dock-body')
    assert.match(dock, /max-height:\s*min\(/, 'dock must clamp max-height so the header never clips off screen')
    assert.match(dock, /overflow:\s*hidden/, 'dock clips outer shell while body scrolls')
    assert.match(bar, /flex:\s*0 0 auto/, 'header bar stays pinned above the scrolling body')
    assert.match(body, /overflow-y:\s*auto/, 'body must scroll vertically')
    assert.match(body, /min-height:\s*0/, 'flex child needs min-height: 0 to shrink and scroll')
    assert.match(body, /overscroll-behavior:\s*contain/, 'prevent scroll chaining on mobile')
    assert.match(CSS, /@media\s*\(max-width:\s*640px\)/, 'mobile viewport clamp must exist')
  })

  // The host seats this card inside `.composerSeat` (`position: sticky; bottom: 0`)
  // in the transcript scrollport, so the card's height is taken straight out of the
  // band the chat can be swiped in. Real-machine report 2026-12-06: the card scrolled
  // internally but the transcript did not move at all.
  test('the dock never claims more than a third of a phone viewport', () => {
    const capOf = (block: string): number => {
      const match = /max-height:\s*min\((\d+(?:\.\d+)?)dvh/.exec(block)
      assert.ok(match !== null, `expected a dvh max-height, got: ${block.slice(0, 160)}`)
      return Number(match[1])
    }
    const blockAfter = (marker: string): string => {
      const start = CSS.indexOf(marker)
      assert.ok(start >= 0, `${marker} must exist`)
      const open = CSS.indexOf('{', start)
      const close = CSS.indexOf('}', open)
      return CSS.slice(open, close)
    }
    const phone = blockAfter('@media (max-width: 640px)') + blockAfter('@media (max-height: 720px)')
    assert.ok(capOf(ruleOf('.redline-supervisor-dock') + '}') <= 52, 'desktop cap stays at most 52dvh')
    const phoneCaps = [...phone.matchAll(/max-height:\s*min\((\d+(?:\.\d+)?)dvh/g)].map(m => Number(m[1]))
    assert.ok(phoneCaps.length >= 2, `both phone rules must cap the dock: ${phone}`)
    for (const cap of phoneCaps) {
      assert.ok(cap <= 32, `a phone cap of ${cap}dvh leaves no transcript to swipe`)
    }
    assert.match(CSS, /@media\s*\(max-height:\s*720px\)/, 'short viewports need their own, smaller cap')
  })


  // R3 · 切换过执行模型之后，摘要里两个字段都可能存在：真正在跑的是
  // activeExecutorModel。只画 executorModel 会让卡片报一个已经不在工作的路由；
  // 两个值相同时不重复画（老宿主没有 active 值时渲染逐字不变）。
  test('R3 shows the active executor (with its effort) only when it differs from the frozen route', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({
          status: 'active',
          executorModel: 'dimagent-oauth/deepseek-v4.1-flash (high)',
          activeExecutorModel: 'dimagent-oauth/deepseek-v4.1-pro (max)',
        }),
      }),
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-active-exec' }))
    await flushMicrotasks()
    const toggle = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]')
    await act(async () => { toggle.click() })
    await flushMicrotasks()
    const active = m.container.querySelector('[data-redline-supervisor-dock-active-executor="1"]')
    assert.ok(active !== null, 'the running route must be visible')
    assert.match(active.textContent ?? '', /deepseek-v4\.1-pro \(max\)/)
    await m.unmount()

    const same = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({
          status: 'active',
          executorModel: 'dimagent-oauth/deepseek-v4.1-flash (high)',
          activeExecutorModel: 'dimagent-oauth/deepseek-v4.1-flash (high)',
        }),
      }),
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const sameMount = await mount(h(same, { sessionId: 'sess-same-exec' }))
    await flushMicrotasks()
    const sameToggle = query<HTMLButtonElement>(sameMount.container, '[data-redline-supervisor-dock-toggle="1"]')
    await act(async () => { sameToggle.click() })
    await flushMicrotasks()
    assert.equal(
      sameMount.container.querySelector('[data-redline-supervisor-dock-active-executor="1"]'),
      null,
      'an unchanged route is not printed twice',
    )
    await sameMount.unmount()
  })

  test('shows visual witness trigger count transparently when enabled', async () => {
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async (id) => ({
        ok: true,
        value: summaryOf({
          status: 'completed',
          phase: 'completed',
          done: 2,
          total: 2,
          visualWitness: true,
          visualWitnessCount: id === 'sess-zero' ? 0 : 2,
        }),
      }),
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-zero' }))
    await flushMicrotasks()
    const zeroText = query<HTMLElement>(m.container, '[data-redline-supervisor-dock-visual="1"]').textContent ?? ''
    assert.match(zeroText, /not triggered yet|尚未触发/)

    await m.update(h(Dock, { sessionId: 'sess-two' }))
    await flushMicrotasks()
    const twoText = query<HTMLElement>(m.container, '[data-redline-supervisor-dock-visual="1"]').textContent ?? ''
    assert.match(twoText, /2 run\(s\)|已取证 2 次/)
    await m.unmount()
  })
})

describe('P2-2 · dock 继续按钮区分 insufficient 与 fail', () => {
  test('insufficient：一次点击发普通继续，不携带 overrideMilestone', async () => {
    const calls: (string | undefined)[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({
          status: 'blocked',
          phase: 'blocked',
          blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
          goalBlockKind: 'milestone',
          reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
          tasks: [
            { id: 'T1', title: '基线', status: 'DONE' },
            { id: 'T2', title: '拆四模块', status: 'TODO' },
          ],
        }),
      }),
      resumeSupervisor: async (_sessionId, _runId, options) => {
        calls.push(options?.overrideMilestone === true ? 'override' : 'plain')
        return {
          ok: true,
          value: summaryOf({ status: 'active', phase: 'running' }),
        }
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-insufficient' }))
    await flushMicrotasks()
    const btn = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(btn !== null, '审阅停机卡片必须提供继续按钮')
    const btnText = btn.textContent ?? ''
    assert.match(btnText, /继续运行（重试审阅）|Continue \(retry review\)/, '普通继续的文案必须是重试审阅，不是人工放行')
    assert.doesNotMatch(btnText, /人工放行|Override this round|Override & continue/, 'dock 不再用 override 文案渲染普通继续')
    const overrideBtn = m.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement | null
    assert.ok(overrideBtn !== null, 'insufficient 还必须提供显式人工放行入口')
    assert.match(overrideBtn.textContent ?? '', /人工放行本轮|Override this round/)
    await act(async () => { btn.click() })
    await flushMicrotasks()
    assert.deepEqual(calls, ['plain'], 'insufficient 必须一次普通继续，绝不能发 override')
    await m.unmount()
  })

  test('insufficient：显式人工放行需二次确认，第二次才发 overrideMilestone', async () => {
    const calls: (string | undefined)[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({
          status: 'blocked',
          phase: 'blocked',
          blockedReason: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
          goalBlockKind: 'milestone',
          reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
          tasks: [
            { id: 'T1', title: '基线', status: 'DONE' },
            { id: 'T2', title: '拆四模块', status: 'TODO' },
          ],
        }),
      }),
      resumeSupervisor: async (_sessionId, _runId, options) => {
        calls.push(options?.overrideMilestone === true ? 'override' : 'plain')
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-insufficient-override' }))
    await flushMicrotasks()
    const overrideBtn = m.container.querySelector('[data-redline-supervisor-override]') as HTMLButtonElement | null
    assert.ok(overrideBtn !== null, 'insufficient 必须有显式放行按钮')
    assert.match(overrideBtn.textContent ?? '', /人工放行本轮|Override this round/)
    await act(async () => { overrideBtn.click() })
    await flushMicrotasks()
    assert.deepEqual(calls, [], '首次点击只进入确认态')
    assert.match(overrideBtn.textContent ?? '', /再点一次确认放行本轮|Click again to confirm overriding this round/)
    await act(async () => { overrideBtn.click() })
    await flushMicrotasks()
    assert.deepEqual(calls, ['override'], '第二次点击才发送 overrideMilestone: true')
    await m.unmount()
  })

  test('fail 耗尽：首次点击只确认，第二次才发 overrideMilestone', async () => {
    const calls: (string | undefined)[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({
        ok: true,
        value: summaryOf({
          status: 'blocked',
          phase: 'blocked',
          blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽',
          goalBlockKind: 'milestone',
          reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
          tasks: [
            { id: 'T1', title: '基线', status: 'DONE' },
            { id: 'T2', title: '拆四模块', status: 'TODO' },
          ],
        }),
      }),
      resumeSupervisor: async (_sessionId, _runId, options) => {
        calls.push(options?.overrideMilestone === true ? 'override' : 'plain')
        return {
          ok: true,
          value: summaryOf({ status: 'active', phase: 'running' }),
        }
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-fail-gate' }))
    await flushMicrotasks()
    const btn = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(btn !== null, 'fail 闸门必须提供人工放行按钮')
    assert.match(btn.textContent ?? '', /人工放行本轮|Override this round/, 'fail 的显式放行文案与 insufficient 的显式放行一致')
    assert.equal(m.container.querySelector('[data-redline-supervisor-override]') !== null, true)
    assert.doesNotMatch(btn.textContent ?? '', /继续运行（重试审阅）|Continue \(retry review\)/, 'fail 不提供普通重试（宿主会拒绝）')
    await act(async () => { btn.click() })
    await flushMicrotasks()
    assert.deepEqual(calls, [], '首次点击只进入确认态')
    await act(async () => { btn.click() })
    await flushMicrotasks()
    assert.deepEqual(calls, ['override'], 'fail 仍保持显式 override 语义')
    await m.unmount()
  })
})

describe('P2-3 · dock 动作回包必须校验会话代次', () => {
  interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
  }
  function deferredOf<T>(): Deferred<T> {
    let resolve: (value: T) => void = () => {}
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }
  function blockedSummary(runId: string, reason: string): SupervisorStatusSummary {
    return summaryOf({
      runId,
      status: 'blocked',
      phase: 'blocked',
      blockedReason: reason,
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
      tasks: [
        { id: 'T1', title: '基线', status: 'DONE' },
        { id: 'T2', title: '拆四模块', status: 'TODO' },
      ],
    })
  }

  test('请求在途切换会话后旧成功回包被丢弃，新会话 dock 不显示旧 run', async () => {
    const pending = deferredOf<{ ok: true; value: SupervisorStatusSummary }>()
    const bySession = new Map<string, SupervisorStatusSummary>([
      ['sess-A', blockedSummary('run-A', 'A 的里程碑审阅未通过')],
      ['sess-B', blockedSummary('run-B', 'B 的里程碑审阅未通过')],
    ])
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async (sid) => ({ ok: true, value: bySession.get(sid) ?? null }),
      resumeSupervisor: async () => await pending.promise,
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-A' }))
    await flushMicrotasks()
    const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
    await act(async () => { retryA.click() })
    assert.ok((m.container.textContent ?? '').includes('run-A'), 'A 的卡片发起请求')
    await m.update(h(Dock, { sessionId: 'sess-B' }))
    await flushMicrotasks()
    assert.ok((m.container.textContent ?? '').includes('run-B'), '已切到 B 的卡片')
    await act(async () => {
      pending.resolve({ ok: true, value: blockedSummary('run-A-LATE', 'A 迟到的回包') })
      await Promise.resolve()
      await Promise.resolve()
    })
    const body = m.container.textContent ?? ''
    assert.ok(body.includes('run-B'), '新会话 dock 仍显示 B 的 run')
    assert.equal(body.includes('run-A-LATE'), false, '旧会话的迟到回包不得覆盖新会话摘要')
    assert.equal(body.includes('A 的里程碑审阅未通过'), false, '旧会话的阻塞原因不得残留到新会话')
    await m.unmount()
  })

  test('请求在途切换会话后旧失败回包被丢弃，新会话不出现旧错误', async () => {
    const pending = deferredOf<{ ok: false; code: string; message: string }>()
    const bySession = new Map<string, SupervisorStatusSummary>([
      ['sess-A', blockedSummary('run-A', 'A 的里程碑审阅未通过')],
      ['sess-B', blockedSummary('run-B', 'B 的里程碑审阅未通过')],
    ])
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async (sid) => ({ ok: true, value: bySession.get(sid) ?? null }),
      resumeSupervisor: async () => await pending.promise,
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-A' }))
    await flushMicrotasks()
    const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
    await act(async () => { retryA.click() })
    await m.update(h(Dock, { sessionId: 'sess-B' }))
    await flushMicrotasks()
    await act(async () => {
      pending.resolve({ ok: false, code: 'redline/old', message: 'OLD-SESSION-FAILURE' })
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(m.container.querySelector('[data-redline-supervisor-stopped-error="1"]') !== null, false,
      '旧会话的失败回包不得在新会话 dock 上画出错误')
    assert.equal((m.container.textContent ?? '').includes('OLD-SESSION-FAILURE'), false)
    await m.unmount()
  })

  test('r9 P2-1: 同会话 runId 切换后旧成功回包被丢弃，不把卡片改回旧 run 摘要', async () => {
    let current = blockedSummary('run-A', 'A 的里程碑审阅未通过')
    let holdRefresh = false
    const pending = deferredOf<{ ok: true; value: SupervisorStatusSummary }>()
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => {
        if (holdRefresh) return await new Promise<never>(() => {})
        return { ok: true, value: current }
      },
      resumeSupervisor: async () => await pending.promise,
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-same-runid' }))
    try {
      await until(() => (m.container.textContent ?? '').includes('run-A'), 'A 的卡片没有渲染出来')
      const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      await act(async () => { retryA.click() })
      assert.ok((m.container.textContent ?? '').includes('run-A'), 'A 的卡片发起请求')
      current = blockedSummary('run-B', 'B 的里程碑审阅未通过')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => (m.container.textContent ?? '').includes('run-B'), '同会话轮询没有切到 run-B 摘要')
      holdRefresh = true
      await act(async () => {
        pending.resolve({ ok: true, value: blockedSummary('run-A-LATE', 'A 迟到的回包') })
        await Promise.resolve()
        await Promise.resolve()
      })
      const body = m.container.textContent ?? ''
      assert.ok(body.includes('run-B'), 'runId 已切换时旧成功回包不得把卡片改回旧 run')
      assert.equal(body.includes('run-A-LATE'), false, '旧 run 的成功摘要不得落在当前卡片上')
      assert.equal(body.includes('A 迟到的回包'), false, '旧 run 的阻塞原因不得残留到新 run')
    } finally {
      await m.unmount()
    }
  })

  test('r9 P2-1: 同会话 runId 切换后旧失败回包被丢弃，不显示旧 run 错误', async () => {
    let current = blockedSummary('run-A', 'A 的里程碑审阅未通过')
    const pending = deferredOf<{ ok: false; code: string; message: string }>()
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      resumeSupervisor: async () => await pending.promise,
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: 'sess-same-runid-fail' }))
    try {
      await until(() => (m.container.textContent ?? '').includes('run-A'), 'A 的卡片没有渲染出来')
      const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      await act(async () => { retryA.click() })
      current = blockedSummary('run-B', 'B 的里程碑审阅未通过')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => (m.container.textContent ?? '').includes('run-B'), '同会话轮询没有切到 run-B 摘要')
      await act(async () => {
        pending.resolve({ ok: false, code: 'redline/old', message: 'OLD-RUN-FAILURE' })
        await Promise.resolve()
        await Promise.resolve()
      })
      assert.equal(m.container.querySelector('[data-redline-supervisor-stopped-error="1"]') !== null, false,
        '旧 run 的失败回包不得在当前 run 的卡片上画出错误')
      assert.equal((m.container.textContent ?? '').includes('OLD-RUN-FAILURE'), false)
      assert.ok((m.container.textContent ?? '').includes('run-B'), '当前卡片仍显示 run-B')
    } finally {
      await m.unmount()
    }
  })
})

// r10 · P2-2 同会话 runId 切换时写锁作废不能只靠条件挂载的 WorktreeMergeArea：
// Dock 折叠会卸载它，切会话再切回时它的上一轮 scope 属于别的会话。
describe('r10 P2-2 · Dock 折叠与切会话期间 runId 切换作废旧 run token', () => {
  interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
  }
  function deferredOf<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }

  function blockedSummary(runId: string, marker: string): SupervisorStatusSummary {
    return summaryOf({
      runId,
      status: 'blocked',
      phase: 'blocked',
      done: 1,
      total: 2,
      currentTaskId: 'T2',
      blockedReason: `里程碑审阅不可用（第 1 轮）：${marker}`,
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
      tasks: [
        { id: 'T1', title: marker, status: 'DONE' },
        { id: 'T2', title: marker, status: 'TODO' },
      ],
      worktreeBranch: `guard/${runId}`,
    })
  }

  function activeSummary(runId: string, marker: string): SupervisorStatusSummary {
    return summaryOf({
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
      worktreeBranch: `guard/${runId}`,
    })
  }

  test('Dock 折叠期间 runId 从 run-A 切到 run-B：新 run 按钮可用、handler 放行，旧 token 不锁新 run', async () => {
    const sessionId = 'sess-r10-collapsed-run-switch'
    let current = blockedSummary('run-A', 'A-RUN-MARKER')
    const pendingA = deferredOf<{ ok: true; value: SupervisorStatusSummary | null }>()
    const pendingB = deferredOf<{ ok: true; value: SupervisorStatusSummary | null }>()
    const resumed: string[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      resumeSupervisor: async (_sid, runId) => {
        resumed.push(runId)
        return await (runId === 'run-A' ? pendingA.promise : pendingB.promise)
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId }))
    try {
      await until(() => (m.container.textContent ?? '').includes('A-RUN-MARKER'), 'A 摘要没有渲染出来')
      const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      await act(async () => { retryA.click() })
      await until(() => resumed.length === 1, 'A 的写请求没有发出')
      assert.equal(mergeActionBusyOf(sessionId), true, 'A 的写动作在途必须锁定同会话')
      assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]').disabled, true,
        'A 的写动作在途时继续按钮禁用')
      // 折叠 Dock：WorktreeMergeArea 被整体卸载，它保存的 scopeRef 也一并丢失。
      await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]').click() })
      assert.equal(m.container.querySelector('[data-redline-supervisor-dock-body="1"]'), null, 'Dock 应已折叠')
      assert.equal(mergeActionBusyOf(sessionId), true, '折叠/卸载不得提前释放 A 的在途 token')
      // 折叠期间同一会话摘要切到 run-B。
      current = blockedSummary('run-B', 'B-RUN-MARKER')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => (m.container.textContent ?? '').includes('B-RUN-MARKER'), 'Dock 没有切到 run-B 摘要')
      assert.equal(mergeActionBusyOf(sessionId), false, '同会话 runId 切换必须作废 run-A 的在途 token')
      // 重新展开：run-B 的按钮必须可用，handler 入口也必须放行。
      await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]').click() })
      const retryB = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      assert.equal(retryB.disabled, false, 'run-B 的继续按钮必须可用')
      await act(async () => { retryB.click() })
      await until(() => resumed.includes('run-B'), 'run-B 的写动作必须被 handler 放行')
      assert.equal(resumed.filter(id => id === 'run-B').length, 1, 'run-B 的继续请求只发一次')
      assert.equal(mergeActionBusyOf(sessionId), true, 'run-B 自己在途的写锁必须保留')
      // 旧 run-A 的请求迟到结算，不能解开 run-B 的锁，也不能覆盖当前摘要。
      await act(async () => {
        pendingA.resolve({ ok: true, value: blockedSummary('run-A', 'A-LATE') })
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      assert.equal(mergeActionBusyOf(sessionId), true, '旧 run-A 的迟到 finally 不得解开 run-B 的写锁')
      assert.equal((m.container.textContent ?? '').includes('A-LATE'), false, '旧 run-A 的回包不得覆盖 run-B')
      await act(async () => {
        pendingB.resolve({ ok: true, value: activeSummary('run-B', 'B-RESUMED') })
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => (m.container.textContent ?? '').includes('B-RESUMED'), 'run-B 的动作回包没有应用')
      assert.equal(mergeActionBusyOf(sessionId), false, 'run-B 自己的请求结算后写锁释放')
    } finally {
      await m.unmount()
    }
  })

  test('切到 B 期间 A 的 runId 切到 run-A2，切回 A 后新 run 按钮可用、handler 放行', async () => {
    const sessionA = 'sess-r10-switch-away-a'
    const sessionB = 'sess-r10-switch-away-b'
    const summaries = new Map<string, SupervisorStatusSummary>([
      [sessionA, blockedSummary('run-A1', 'A1-MARKER')],
      [sessionB, blockedSummary('run-B1', 'B1-MARKER')],
    ])
    const pendingA1 = deferredOf<{ ok: true; value: SupervisorStatusSummary | null }>()
    const resumed: string[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async sid => ({ ok: true, value: summaries.get(sid) ?? null }),
      resumeSupervisor: async (_sid, runId) => {
        resumed.push(runId)
        if (runId === 'run-A1') return await pendingA1.promise
        return { ok: true, value: activeSummary(runId, `${runId}-RESUMED`) }
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: sessionA }))
    try {
      await until(() => (m.container.textContent ?? '').includes('A1-MARKER'), 'A1 摘要没有渲染出来')
      await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]').click() })
      await until(() => resumed.includes('run-A1'), 'A1 的写请求没有发出')
      assert.equal(mergeActionBusyOf(sessionA), true, 'A1 的写动作在途')
      // 切到会话 B：A1 的在途 token 保留；B 自己不受影响。
      await m.update(h(Dock, { sessionId: sessionB }))
      await until(() => (m.container.textContent ?? '').includes('B1-MARKER'), '没有切到会话 B 的摘要')
      assert.equal(mergeActionBusyOf(sessionA), true, '切到 B 不得提前释放 A1 的在途 token')
      assert.equal(mergeActionBusyOf(sessionB), false, 'A1 的在途 token 不得锁住会话 B')
      // 离开 A 期间，A 的 runId 从 run-A1 换成 run-A2。
      summaries.set(sessionA, blockedSummary('run-A2', 'A2-MARKER'))
      await m.update(h(Dock, { sessionId: sessionA }))
      await until(() => (m.container.textContent ?? '').includes('A2-MARKER'), '切回 A 后没有显示 run-A2 摘要')
      assert.equal(mergeActionBusyOf(sessionA), false, '切回 A 发现 runId 已切换必须作废 run-A1 的 token')
      const retryA2 = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      assert.equal(retryA2.disabled, false, 'run-A2 的继续按钮必须可用')
      await act(async () => { retryA2.click() })
      await until(() => resumed.includes('run-A2'), 'run-A2 的写动作必须被 handler 放行')
      assert.equal(resumed.filter(id => id === 'run-A1').length, 1, '旧 run-A1 不得重发')
      assert.equal((m.container.textContent ?? '').includes('run-A2-RESUMED'), true, 'run-A2 的动作回包应被应用')
    } finally {
      await m.unmount()
    }
  })

  test('切到 B 再切回 A 且 runId 未变：A 的在途 token 保留直到请求自身结算（r9 P2-2）', async () => {
    const sessionA = 'sess-r10-switch-same-a'
    const sessionB = 'sess-r10-switch-same-b'
    const summaries = new Map<string, SupervisorStatusSummary>([
      [sessionA, blockedSummary('run-A', 'A-MARKER')],
      [sessionB, blockedSummary('run-B', 'B-MARKER')],
    ])
    const pendingA = deferredOf<{ ok: true; value: SupervisorStatusSummary | null }>()
    const resumed: string[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async sid => ({ ok: true, value: summaries.get(sid) ?? null }),
      resumeSupervisor: async (_sid, runId) => {
        resumed.push(runId)
        return await pendingA.promise
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId: sessionA }))
    try {
      await until(() => (m.container.textContent ?? '').includes('A-MARKER'), 'A 摘要没有渲染出来')
      await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]').click() })
      await until(() => resumed.includes('run-A'), 'A 的写请求没有发出')
      await m.update(h(Dock, { sessionId: sessionB }))
      await until(() => (m.container.textContent ?? '').includes('B-MARKER'), '没有切到会话 B 的摘要')
      await m.update(h(Dock, { sessionId: sessionA }))
      await until(() => (m.container.textContent ?? '').includes('A-MARKER'), '没有切回会话 A 的摘要')
      assert.equal(mergeActionBusyOf(sessionA), true, 'runId 未变时切回 A 必须保留在途 token')
      const retryA = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      assert.equal(retryA.disabled, true, '切回 A 后在途写锁仍应禁用按钮')
      retryA.disabled = false
      await act(async () => { retryA.click() })
      assert.equal(resumed.filter(id => id === 'run-A').length, 1, '绕过 disabled 的点击仍必须被 handler 入口拒绝')
      await act(async () => {
        pendingA.resolve({ ok: true, value: blockedSummary('run-A', 'A-RESOLVED') })
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      await until(() => mergeActionBusyOf(sessionA) === false, '请求自身 finally 结算后写锁才释放')
      assert.equal(query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]').disabled, false,
        '请求结算后继续按钮恢复可用')
    } finally {
      await m.unmount()
    }
  })
})

// r11 P2 · 摘要观察顺序按发起序列裁决：A→B→A 回到同 runId 的新轮次必须被接受，
// 不能被「runId 与上次不同就拒绝」之类的判重逻辑误杀。
describe('r11 P2 · Dock 按观察顺序接受同 runId 的新轮次', () => {
  test('A→B→A：回到 run-A 的新摘要在 B 之后仍被接受并渲染', async () => {
    const sessionId = 'sess-r11-aba-summary-order'
    const activeOf = (runId: string, marker: string): SupervisorStatusSummary => summaryOf({
      runId,
      status: 'active',
      currentTaskId: 'T1',
      tasks: [
        { id: 'T1', title: marker, status: 'IN_PROGRESS' },
        { id: 'T2', title: '二', status: 'TODO' },
      ],
      worktreeBranch: `guard/${runId}`,
    })
    let current = activeOf('run-A', 'A-FIRST')
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId }))
    try {
      await until(() => (m.container.textContent ?? '').includes('A-FIRST'), 'A-FIRST 摘要没有渲染出来')
      current = activeOf('run-B', 'B-MIDDLE')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => (m.container.textContent ?? '').includes('B-MIDDLE'), '没有切到 B 摘要')
      current = activeOf('run-A', 'A-SECOND')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => (m.container.textContent ?? '').includes('A-SECOND'),
        'A→B→A 回到同 runId 的新轮次必须被接受并渲染')
      assert.equal((m.container.textContent ?? '').includes('B-MIDDLE'), false, '当前摘要应已是新的 A 轮次')
    } finally {
      await m.unmount()
    }
  })
})

// r12 P2 · 卸载后的迟到摘要回包不得继续 claim / observe / notify：
// 卸载时旧观察必须失效，不能作废重开后新 run 的在途 token，也不能触发跨面刷新。
describe('r12 P2 · Dock 卸载后迟到摘要回包被丢弃', () => {
  interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
  }
  function deferredOf<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }

  test('refreshNow 在途时卸载并启动新 run token：迟到旧摘要不得作废新 token', async () => {
    const sessionId = 'sess-r12-dock-refresh-unmount'
    const pending = deferredOf<{ ok: true; value: SupervisorStatusSummary }>()
    let holdRefresh = false
    const activeA = summaryOf({
      runId: 'run-A',
      status: 'active',
      currentTaskId: 'T1',
      tasks: [
        { id: 'T1', title: 'A-INITIAL', status: 'IN_PROGRESS' },
        { id: 'T2', title: '待办', status: 'TODO' },
      ],
    })
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => {
        if (holdRefresh) return await pending.promise
        return { ok: true, value: activeA }
      },
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId }))
    let token: ReturnType<typeof startMergeAction> | null = null
    let alive = true
    try {
      await until(() => (m.container.textContent ?? '').includes('A-INITIAL'), '初始摘要没有渲染出来')
      holdRefresh = true
      await act(async () => {
        notifyMergeActionRefresh(sessionId)
        await Promise.resolve()
      })
      await act(async () => { await m.unmount() })
      alive = false
      token = startMergeAction(sessionId, 'run-B')
      assert.equal(mergeActionBusyOf(sessionId), true, 'run-B 写 token 在途')
      await act(async () => {
        pending.resolve({ ok: true, value: summaryOf({ runId: 'run-A-LATE', status: 'active' }) })
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(mergeActionBusyOf(sessionId), true,
        '卸载后的旧 refreshNow 回包不得作废 run-B 的在途 token')
    } finally {
      if (alive) await m.unmount()
      if (token !== null) endMergeAction(token)
    }
  })

  test('runDockWrite 在途时卸载：迟到成功回包不得 claim/observe，也不得通知其它面刷新', async () => {
    const sessionId = 'sess-r12-dock-write-unmount'
    const pending = deferredOf<{ ok: true; value: SupervisorStatusSummary }>()
    const blocked = summaryOf({
      runId: 'run-A',
      status: 'blocked',
      phase: 'blocked',
      blockedReason: '里程碑审阅不可用（第 1 轮）：模型不可用',
      goalBlockKind: 'milestone',
      reviewGate: { outcome: 'insufficient', round: 1, final: false, retryable: true },
      tasks: [
        { id: 'T1', title: '基线', status: 'DONE' },
        { id: 'T2', title: '待办', status: 'TODO' },
      ],
    })
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: blocked }),
      resumeSupervisor: async () => await pending.promise,
      previewMerge: async () => { throw new Error('unused') },
      applyMerge: async () => { throw new Error('unused') },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId }))
    let alive = true
    let settled = false
    try {
      await until(() => (m.container.textContent ?? '').includes('run-A'), '阻塞摘要没有渲染出来')
      const retry = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      await act(async () => { retry.click() })
      await until(() => mergeActionBusyOf(sessionId) === true, '写请求在途 token 没有登记')
      const before = mergeActionSummaryObservationOf(sessionId)?.lastObservedSequence
      let refreshNotified = 0
      const offSpy = subscribeMergeActionRefresh(sessionId, () => { refreshNotified += 1 })
      await act(async () => { await m.unmount() })
      alive = false
      await act(async () => {
        pending.resolve({
          ok: true,
          value: summaryOf({ runId: 'run-A', status: 'active', currentTaskId: 'T2', tasks: blocked.tasks }),
        })
        settled = true
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      offSpy()
      assert.equal(refreshNotified, 0, '卸载后迟到写回包不得通知其它挂载面刷新')
      assert.equal(mergeActionSummaryObservationOf(sessionId)?.lastObservedSequence, before,
        '卸载后迟到写回包不得 claim/observe 推进摘要观察序号')
    } finally {
      if (alive) await m.unmount()
      if (!settled) {
        pending.resolve({ ok: true, value: summaryOf({ runId: 'run-A', status: 'active' }) })
      }
    }
  })
})

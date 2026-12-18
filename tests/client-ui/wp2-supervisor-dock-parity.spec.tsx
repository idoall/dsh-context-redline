import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  makeSupervisorDock, type SupervisorDockDeps,
} from '../../src/client/components/supervisorDock'
import type { RedlineResult, SupervisorStatusSummary, SupervisorSwitchInput } from '../../src/client/redlineChannel'
import { DICT_EN } from '../../src/client/i18n'
import { click, makeKit, mount, query, text, until, type Mounted } from '../client/helpers/kit'
import { endMergeAction, mergeActionBusyOf, startMergeAction } from '../../src/client/components/mergeActionBus'

const kit = makeKit()

function summaryOf(overrides: Partial<SupervisorStatusSummary> = {}): SupervisorStatusSummary {
  return {
    runId: 'run-wp2',
    status: 'active',
    phase: 'running',
    guardTier: 'supervised',
    done: 1,
    total: 4,
    currentTaskId: 'T2',
    tasks: [
      { id: 'T1', title: '基线', status: 'DONE' },
      { id: 'T2', title: '拆四模块', status: 'IN_PROGRESS' },
      { id: 'T3', title: '文档收口', status: 'TODO' },
    ],
    worktreeBranch: 'guard/run-wp2',
    worktreeMode: 'dsh',
    originBranch: 'dev',
    mergeTargets: [{ branch: 'dev' }],
    evaluatorModel: 'p/judge',
    executorModel: 'p/coder',
    visualWitness: false,
    ...overrides,
  } as SupervisorStatusSummary
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mountDock(
  summary: SupervisorStatusSummary | (() => SupervisorStatusSummary | null),
  deps: Partial<SupervisorDockDeps> = {},
  sessionId = 'sess-wp2',
): Promise<Mounted> {
  const Dock = makeSupervisorDock(kit, {
    readSupervisor: async () => ({ ok: true, value: typeof summary === 'function' ? summary() : summary }),
    pollMs: 0,
    ...deps,
  })
  const m = await mount(h(Dock, { sessionId } as never))
  await until(() => m.container.querySelector('[data-redline-supervisor-dock="1"]') !== null, 'Dock 没有渲染出来')
  return m
}

async function expand(m: Mounted): Promise<void> {
  if (m.container.querySelector('[data-redline-supervisor-dock-body="1"]') !== null) return
  const toggle = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]')
  await click(toggle)
}

function byAttr(m: Mounted, selector: string): HTMLElement | null {
  return m.container.querySelector<HTMLElement>(selector)
}

describe('WP2 · Dock 补齐旧状态卡督导能力', () => {
  test('hostGoal：blocked 显示阻塞芯片/原因行并可继续；disarmed 读成已暂停并显示轮次；armed 安静；L1 忽略', async () => {
    const resumes: { runId: string; override: boolean }[] = []
    const blockedHost = summaryOf({
      status: 'active', phase: 'running',
      hostGoal: { phase: 'blocked', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256, blockedCode: 'round-limit', blockedMessage: 'Goal reached its configured limit of 256 rounds.' },
    })
    const m = await mountDock(blockedHost, {
      resumeSupervisor: async (_sid, runId, options) => {
        resumes.push({ runId, override: options?.overrideMilestone === true })
        return { ok: true, value: blockedHost }
      },
    })
    await expand(m)
    try {
      const root = byAttr(m, '[data-redline-supervisor-dock="1"]') as HTMLElement
      assert.ok(text(root).includes(DICT_EN['supervisor.status.blocked']), '宿主目标阻塞时芯片必须显示 blocked，不能继续叫 running')
      assert.equal(text(root).includes(DICT_EN['supervisor.status.active']), false)
      const note = byAttr(m, '[data-redline-supervisor-host-goal="blocked"]')
      assert.ok(note !== null, 'hostGoal 原因行必须渲染')
      assert.ok(text(note as HTMLElement).includes('round-limit'))
      const resume = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      assert.ok(resume !== null, '宿主目标停摆时必须给出继续入口')
      assert.equal(text(resume), DICT_EN['supervisor.resume'])
      await click(resume)
      await until(() => resumes.length === 1, '继续请求没有发出')
      assert.deepEqual(resumes[0], { runId: 'run-wp2', override: false })
    } finally { await m.unmount() }

    const disarmed = await mountDock(summaryOf({
      status: 'active', phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed', roundsStarted: 12, maxGoalRounds: 2000 },
    }))
    await expand(disarmed)
    try {
      const root = byAttr(disarmed, '[data-redline-supervisor-dock="1"]') as HTMLElement
      assert.ok(text(root).includes(DICT_EN['supervisor.status.paused']), 'disarmed 的宿主目标必须显示 paused')
      const expected = DICT_EN['supervisor.hostGoalStopped'].replace('{rounds}', '（12/2000）')
      assert.ok(text(root).includes(expected), `轮次消耗必须显示：${expected}`)
      assert.ok(byAttr(disarmed, '[data-redline-supervisor-host-goal="active"]') !== null)
    } finally { await disarmed.unmount() }

    const armed = await mountDock(summaryOf({
      status: 'active', phase: 'running',
      hostGoal: { phase: 'active', activation: 'armed', roundsStarted: 12, maxGoalRounds: 2000 },
    }))
    await expand(armed)
    try {
      const root = byAttr(armed, '[data-redline-supervisor-dock="1"]') as HTMLElement
      assert.ok(text(root).includes(DICT_EN['supervisor.status.active']))
      assert.equal(byAttr(armed, '[data-redline-supervisor-host-goal]') === null, true, '健康的宿主目标不画警告行')
    } finally { await armed.unmount() }

    const l1 = await mountDock(summaryOf({
      runId: 'l1:anchor-wp2', guardTier: 'side-eval', status: 'active', phase: 'running',
      tasks: [], currentTaskId: undefined, done: 0, total: 0,
      hostGoal: { phase: 'paused', activation: 'disarmed', roundsStarted: 12, maxGoalRounds: 2000 },
    }))
    await expand(l1)
    try {
      const root = byAttr(l1, '[data-redline-supervisor-dock="1"]') as HTMLElement
      assert.ok(text(root).includes(DICT_EN['supervisor.status.active']), 'L1 不因伪造的 hostGoal 改状态')
      assert.equal(text(root).includes(DICT_EN['supervisor.status.paused']), false)
      assert.equal(byAttr(l1, '[data-redline-supervisor-host-goal]') === null, true, 'L1 不渲染宿主目标行')
      assert.equal(byAttr(l1, '[data-redline-supervisor-resume]') === null, true, 'L1 没有继续按钮')
      assert.equal(byAttr(l1, '[data-redline-supervisor-rollback]') === null, true, 'L1 没有回退按钮')
      assert.equal(byAttr(l1, '[data-redline-merge-section]') === null, true, 'L1 没有合并区')
    } finally { await l1.unmount() }
  })

  test('阻塞原因行：已知分类绑定固定文案并按 suggestedActionId 派发；未知分类/动作只读；忙碌/未加载/回合开时禁用', async () => {
    const switches: { sessionId: string; input: SupervisorSwitchInput }[] = []
    const calls: string[] = []
    const blocked = summaryOf({
      status: 'active', phase: 'running', done: 1, total: 2,
      tasks: [{ id: 'T1', title: '基线', status: 'DONE' }, { id: 'T2', title: '收尾', status: 'IN_PROGRESS' }],
      blockedReason: '评估器连续 3 次不可用',
      blockCategory: 'infra-timeout', suggestedAction: '换一个可用评估模型', suggestedActionId: 'switch-evaluator',
      evaluatorFallbackModel: 'p/judge-fb',
    })
    const m = await mountDock(blocked, {
      switchSupervisor: async (sessionId, input) => { switches.push({ sessionId, input }); return { ok: true, value: blocked } },
      resumeSupervisor: async () => { calls.push('resume'); return { ok: true, value: blocked } },
    })
    await expand(m)
    try {
      const row = byAttr(m, '[data-redline-supervisor-block-category="infra-timeout"]')
      assert.ok(row !== null, '阻塞原因行必须渲染并带已知分类')
      assert.ok(text(row as HTMLElement).includes(DICT_EN['supervisor.block.infra-timeout']))
      assert.ok(text(row as HTMLElement).includes('换一个可用评估模型'))
      const action = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-block-action="switch-evaluator"]')
      assert.ok(action !== null, '已知动作必须绑定按钮')
      await click(action)
      await until(() => switches.length === 1, '阻塞行按钮没有派发 guard.switch')
      assert.deepEqual(switches[0], { sessionId: 'sess-wp2', input: { runId: 'run-wp2', role: 'evaluator', resume: true } })
    } finally { await m.unmount() }

    const unknown = await mountDock(summaryOf({
      blockedReason: '未知原因',
      blockCategory: 'mystery' as unknown as SupervisorStatusSummary['blockCategory'],
      suggestedActionId: 'mystery-action',
    }))
    await expand(unknown)
    try {
      assert.ok(byAttr(unknown, '[data-redline-supervisor-block-unknown="1"]') !== null)
      assert.equal(unknown.container.querySelectorAll('[data-redline-supervisor-block-action]').length, 0, '未知动作不得变成按钮')
    } finally { await unknown.unmount() }

    // 三态负例：忙碌（共享写锁被占）、未加载（agentLive=false）、回合未关闭时，阻塞行动按钮必须真实禁用。
    const actionSummary = {
      status: 'active' as const, phase: 'running' as const, done: 1, total: 2,
      tasks: [{ id: 'T1', title: '基线', status: 'DONE' as const }, { id: 'T2', title: '收尾', status: 'IN_PROGRESS' as const }],
      blockedReason: '评估器连续 3 次不可用',
      blockCategory: 'infra-timeout' as const, suggestedAction: '换一个可用评估模型', suggestedActionId: 'switch-evaluator',
      evaluatorFallbackModel: 'p/judge-fb',
    }
    let busyCalls = 0
    const busy = await mountDock(summaryOf(actionSummary), {
      switchSupervisor: async () => { busyCalls += 1; return { ok: true, value: summaryOf(actionSummary) } },
    })
    await expand(busy)
    try {
      let token: ReturnType<typeof startMergeAction> | null = null
      await act(async () => { token = startMergeAction('sess-wp2', 'run-wp2') })
      const blockAction = (): HTMLButtonElement => query<HTMLButtonElement>(busy.container, '[data-redline-supervisor-block-action="switch-evaluator"]')
      await until(() => blockAction().disabled === true, '忙碌时阻塞行动按钮必须禁用')
      blockAction().disabled = false
      await click(blockAction())
      assert.equal(busyCalls, 0, '忙碌时绕过 disabled 的点击必须被入口拒绝')
      await act(async () => { if (token !== null) endMergeAction(token) })
      await until(() => blockAction().disabled === false, '结算后阻塞行动按钮恢复可用')
    } finally { await busy.unmount() }

    const unloaded = await mountDock(summaryOf({ ...actionSummary, agentLive: false }))
    await expand(unloaded)
    try {
      const blockAction = query<HTMLButtonElement>(unloaded.container, '[data-redline-supervisor-block-action="switch-evaluator"]')
      assert.equal(blockAction.disabled, true, '未加载会话时阻塞行动按钮必须禁用')
    } finally { await unloaded.unmount() }

    const turnOpen = await mountDock(summaryOf({ ...actionSummary, turnOpen: true }))
    await expand(turnOpen)
    try {
      const blockAction = query<HTMLButtonElement>(turnOpen.container, '[data-redline-supervisor-block-action="switch-evaluator"]')
      assert.equal(blockAction.disabled, true, '回合未关闭时阻塞行动按钮必须禁用')
    } finally { await turnOpen.unmount() }

  })

  test('模型切换：回退按钮调用 switchSupervisor(role,resume:true)，已在回退上会隐藏；显式评估模型选择器带推理等级', async () => {
    const switches: { sessionId: string; input: SupervisorSwitchInput }[] = []
    const blocked = summaryOf({
      status: 'blocked', phase: 'blocked', done: 1, total: 2,
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽', goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }, { id: 'T2', title: '二', status: 'TODO' }],
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge-fb',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder',
    })
    const m = await mountDock(blocked, {
      switchSupervisor: async (sessionId, input) => {
        switches.push({ sessionId, input })
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running', tasks: blocked.tasks }) }
      },
    })
    try {
      const evalSwitch = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-evaluator]')
      const execSwitch = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-executor]')
      assert.ok(evalSwitch !== null && execSwitch !== null, '配置了回退模型时必须给出切换按钮')
      assert.equal(text(evalSwitch), DICT_EN['supervisor.switchEvaluator'])
      await click(execSwitch)
      await until(() => switches.length === 1, '执行模型回退切换没有发出')
      assert.deepEqual(switches[0], { sessionId: 'sess-wp2', input: { runId: 'run-wp2', role: 'executor', resume: true } })
      await until(() => byAttr(m, '[data-redline-supervisor-switch-executor]') === null, '切换成功后旧回退入口应随摘要更新消失')
    } finally { await m.unmount() }

    const onFallback = await mountDock(summaryOf({
      status: 'blocked', phase: 'blocked',
      blockedReason: '评估器不可用', goalBlockKind: 'milestone',
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder-fb',
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    }))
    try {
      assert.equal(byAttr(onFallback, '[data-redline-supervisor-switch-evaluator]') === null, true, '评估模型已在回退上时不再给 no-op 按钮')
      assert.equal(byAttr(onFallback, '[data-redline-supervisor-switch-executor]') === null, true, '执行模型已在回退上时不再给 no-op 按钮')
    } finally { await onFallback.unmount() }

    const models = [{
      provider: 'dimagent-oauth', providerName: 'DimAgent', model: 'kimi-k3', modelName: 'Kimi K3',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }]
    let modelReads = 0
    const picks: SupervisorSwitchInput[] = []
    const pick = await mountDock(summaryOf({
      status: 'active', phase: 'running', blockedReason: '评估器不可用', done: 1, total: 2,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }, { id: 'T2', title: '二', status: 'IN_PROGRESS' }],
    }), {
      readCarrierModels: async () => { modelReads += 1; return { ok: true, value: { models } } },
      switchSupervisor: async (_sid, input) => {
        picks.push(input)
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
    })
    try {
      await until(() => byAttr(pick, '[data-redline-supervisor-switch-target]') !== null, '阻塞运行时必须加载显式评估模型选择器')
      assert.ok(modelReads >= 1)
      const select = byAttr(pick, '[data-redline-supervisor-switch-target]') as HTMLSelectElement
      const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      await act(async () => {
        setValue?.call(select, 'dimagent-oauth/kimi-k3')
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const effort = byAttr(pick, '[data-redline-supervisor-switch-effort]') as HTMLSelectElement
      assert.ok(effort !== null, '有推理等级目录的模型必须显示等级选择')
      await act(async () => {
        setValue?.call(effort, 'high')
        effort.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const apply = query<HTMLButtonElement>(pick.container, '[data-redline-supervisor-switch-apply]')
      assert.equal(apply.disabled, false)
      await click(apply)
      await until(() => picks.length === 1, '显式选择模型没有发出 guard.switch')
      assert.deepEqual(picks[0], {
        runId: 'run-wp2', role: 'evaluator',
        route: { provider: 'dimagent-oauth', model: 'kimi-k3', reasoningEffort: 'high' },
        resume: true,
      })
      await flushMicrotasks()
      const keptSelect = byAttr(pick, '[data-redline-supervisor-switch-target]') as HTMLSelectElement | null
      assert.ok(keptSelect !== null, '切换成功后已加载模型目录必须保留（等价旧状态卡），直到切会话/run')
      assert.equal(keptSelect.value, '', '切换成功后选择目标清零')
      assert.equal(query<HTMLButtonElement>(pick.container, '[data-redline-supervisor-switch-apply]').disabled, true,
        '未重新选择模型前应用按钮禁用')
      assert.equal(modelReads, 1, '同一 run 内摘要更新不得重新读取或清空目录')
    } finally { await pick.unmount() }

    let downReads = 0
    const down = await mountDock(summaryOf({
      status: 'blocked', phase: 'blocked', agentLive: false, blockedReason: '评估器不可用',
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    }), {
      readCarrierModels: async () => { downReads += 1; return { ok: true, value: { models } } },
    })
    try {
      await flushMicrotasks()
      assert.equal(downReads, 0, '未加载会话不得读取模型目录')
      assert.equal(byAttr(down, '[data-redline-supervisor-switch-target]') === null, true)
    } finally { await down.unmount() }
  })

  test('换气：两次确认、成功后清卡片并跳新会话；失败保留卡片并显示本地化原因；不可交接的运行不渲染', async () => {
    const calls: { sessionId: string; runId: string }[] = []
    const opened: string[] = []
    const active = summaryOf({ status: 'active', phase: 'running' })
    const m = await mountDock(active, {
      breatheSupervisor: async (sessionId, runId) => {
        calls.push({ sessionId, runId })
        return { ok: true, value: { sessionId: 'sess-new', runId } }
      },
      openSession: (sessionId: string) => { opened.push(sessionId) },
    })
    await expand(m)
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-breathe]')
      assert.equal(text(btn()), DICT_EN['supervisor.breathe'])
      await click(btn())
      assert.equal(calls.length, 0, '第一次点击只武装')
      assert.equal(text(btn()), DICT_EN['supervisor.breatheArmed'])
      await click(btn())
      await until(() => calls.length === 1, '换气请求没有发出')
      assert.deepEqual(calls[0], { sessionId: 'sess-wp2', runId: 'run-wp2' })
      await until(() => opened.includes('sess-new'), '换气成功后必须跳转到新会话')
      await until(() => byAttr(m, '[data-redline-supervisor-dock="1"]') === null, '换气成功后旧卡片必须清空，避免旧轮询重画')
    } finally { await m.unmount() }

    const failed = await mountDock(active, {
      breatheSupervisor: async () => ({ ok: false, code: 'redline/boom', message: 'boom detail' }),
      openSession: () => { throw new Error('failure must not navigate') },
    })
    await expand(failed)
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(failed.container, '[data-redline-supervisor-breathe]')
      await click(btn())
      await click(btn())
      const expected = DICT_EN['supervisor.actionFailedDetail']
        .replace('{action}', DICT_EN['supervisor.breatheFailed'])
        .replace('{reason}', 'boom detail')
      await until(() => text(failed.container).includes(expected), `换气失败原因必须本地化：${expected}`)
      assert.ok(byAttr(failed, '[data-redline-supervisor-dock="1"]') !== null, '失败时保留原卡片')
      assert.equal(byAttr(failed, '[data-redline-supervisor-error="1"]') !== null, true)
      assert.equal(text(byAttr(failed, '[data-redline-supervisor-breathe]') as HTMLElement), DICT_EN['supervisor.breathe'], '失败后武装态清零')
    } finally { await failed.unmount() }

    const negatives: Partial<SupervisorStatusSummary>[] = [
      { runId: 'l1:x', guardTier: 'side-eval' },
      { phase: 'setup-failed' },
      { blockedReason: '评估器不可用' },
      { worktreeMissing: true },
      { status: 'completed', phase: 'completed' },
      { status: 'blocked', phase: 'blocked' },
    ]
    for (const over of negatives) {
      const s = summaryOf({ ...over, tasks: [{ id: 'T1', title: '一', status: 'TODO' }] })
      const neg = await mountDock(s)
      try {
        await expand(neg)
        assert.equal(neg.container.querySelector('[data-redline-supervisor-breathe]') === null, true, `不可交接的运行不得出现换气按钮: ${JSON.stringify(over)}`)
      } finally { await neg.unmount() }
    }

    const down = await mountDock(summaryOf({ status: 'active', phase: 'running', agentLive: false }))
    await expand(down)
    try {
      assert.equal(query<HTMLButtonElement>(down.container, '[data-redline-supervisor-breathe]').disabled, true, '未加载会话的换气按钮禁用')
    } finally { await down.unmount() }
  })

  test('通用回退：有已完成任务且工作树正常时两击确认发送 rollback；缺失/L1 不画；非审阅停机保留通用继续/回退；失败原因本地化且空消息只画一次标题', async () => {
    const calls: { sessionId: string; runId: string }[] = []
    const completed = summaryOf({
      status: 'completed', phase: 'completed', done: 1, total: 1, currentTaskId: undefined,
      tasks: [{ id: 'T1', title: '落盘', status: 'DONE' }],
    })
    const m = await mountDock(completed, {
      rollbackSupervisor: async (sessionId, runId) => {
        calls.push({ sessionId, runId })
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
    })
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-rollback]')
      assert.equal(text(btn()), DICT_EN['supervisor.rollback'])
      await click(btn())
      assert.equal(calls.length, 0, '第一次点击只武装')
      assert.equal(text(btn()), DICT_EN['supervisor.rollbackArmed'])
      await click(btn())
      await until(() => calls.length === 1, '通用回退没有发出')
      assert.deepEqual(calls[0], { sessionId: 'sess-wp2', runId: 'run-wp2' })
    } finally { await m.unmount() }

    const missing = await mountDock(summaryOf({
      status: 'completed', phase: 'completed', tasks: [{ id: 'T1', title: '一', status: 'DONE' }], worktreeMissing: true,
    }))
    try {
      assert.equal(byAttr(missing, '[data-redline-supervisor-rollback]') === null, true, '工作树缺失时不得出现回退按钮')
    } finally { await missing.unmount() }

    const l1 = await mountDock(summaryOf({
      runId: 'l1:done', guardTier: 'side-eval', status: 'completed', phase: 'completed',
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    }))
    try {
      assert.equal(byAttr(l1, '[data-redline-supervisor-rollback]') === null, true, 'L1 不画回退按钮')
    } finally { await l1.unmount() }

    const nonReviewCalls: string[] = []
    const nonReviewStop = await mountDock(summaryOf({
      status: 'blocked', phase: 'blocked', blockedReason: '连续 2 轮没有产生新东西', goalBlockKind: undefined,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }, { id: 'T2', title: '二', status: 'IN_PROGRESS' }],
    }), {
      resumeSupervisor: async (sessionId, runId) => {
        nonReviewCalls.push(`resume:${sessionId}:${runId}`)
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
      rollbackSupervisor: async (sessionId, runId) => {
        nonReviewCalls.push(`rollback:${sessionId}:${runId}`)
        return { ok: true, value: summaryOf({ status: 'active', phase: 'running' }) }
      },
    })
    try {
      await expand(nonReviewStop)
      const resumeBtn = query<HTMLButtonElement>(nonReviewStop.container, '[data-redline-supervisor-resume]')
      assert.equal(text(resumeBtn), DICT_EN['supervisor.resume'], '非审阅停机仍保留通用继续入口')
      await click(resumeBtn)
      await until(() => nonReviewCalls.length === 1, '非审阅停机的继续请求没有发出')
      assert.deepEqual(nonReviewCalls[0], 'resume:sess-wp2:run-wp2')
      const rollbackBtn = (): HTMLButtonElement => query<HTMLButtonElement>(nonReviewStop.container, '[data-redline-supervisor-rollback]')
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '非审阅停机仍保留通用回退入口')
      await click(rollbackBtn())
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'], '通用回退第一次点击只武装')
      assert.equal(nonReviewCalls.length, 1)
      await click(rollbackBtn())
      await until(() => nonReviewCalls.length === 2, '非审阅停机的回退请求没有发出')
      assert.deepEqual(nonReviewCalls[1], 'rollback:sess-wp2:run-wp2')
    } finally { await nonReviewStop.unmount() }

    const localized = await mountDock(completed, {
      rollbackSupervisor: async () => ({ ok: false, code: 'redline/turn-open', message: 'the session has an open turn' }),
    })
    try {
      const btn = query<HTMLButtonElement>(localized.container, '[data-redline-supervisor-rollback]')
      await click(btn)
      await click(btn)
      const expected = DICT_EN['supervisor.actionFailedDetail']
        .replace('{action}', DICT_EN['supervisor.rollbackFailed'])
        .replace('{reason}', DICT_EN['redline.err.turn-open'])
      await until(() => text(localized.container).includes(expected), 'turn-open 拒绝必须本地化')
      assert.ok(byAttr(localized, '[data-redline-supervisor-error="1"]') !== null)
    } finally { await localized.unmount() }

    const empty = await mountDock(completed, {
      rollbackSupervisor: async () => ({ ok: false, code: 'redline/bad-request', message: '' }),
    })
    try {
      const btn = query<HTMLButtonElement>(empty.container, '[data-redline-supervisor-rollback]')
      await click(btn)
      await click(btn)
      await until(() => text(empty.container).includes(DICT_EN['supervisor.rollbackFailed']), '空失败消息也必须显示标题')
      const errorNode = byAttr(empty, '[data-redline-supervisor-error="1"]')
      assert.ok(errorNode !== null)
      assert.equal(text(errorNode as HTMLElement), DICT_EN['supervisor.rollbackFailed'], '空消息只渲染标题一次，不带分隔符')
    } finally { await empty.unmount() }
  })

  test('武装态与并发互斥：换气/回退/放行互斥，动作开始/快照/折叠清零；忙时入口拒绝；两挂载面共享锁', async () => {
    let active = summaryOf({
      status: 'active', phase: 'running',
      hostGoal: { phase: 'active', activation: 'disarmed' },
    })
    const resumes: string[] = []
    const m = await mountDock(() => active, {
      resumeSupervisor: async (_sid, runId) => { resumes.push(runId); return { ok: true, value: active } },
    })
    await expand(m)
    try {
      const breatheBtn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-breathe]')
      const rollbackBtn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-rollback]')
      const resumeBtn = (): HTMLButtonElement => query<HTMLButtonElement>(m.container, '[data-redline-supervisor-resume]')
      assert.ok(breatheBtn() !== null && rollbackBtn() !== null && resumeBtn() !== null)
      await click(breatheBtn())
      assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'])
      await click(rollbackBtn())
      assert.equal(text(breatheBtn()), DICT_EN['supervisor.breathe'], '武装回退必须清掉换气确认态')
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollbackArmed'])
      await click(breatheBtn())
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '武装换气必须清掉回退确认态')
      assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'])
      await click(resumeBtn())
      await until(() => resumes.length === 1, '继续请求没有发出')
      assert.equal(text(breatheBtn()), DICT_EN['supervisor.breathe'], '动作开始后换气确认态清零')
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '动作开始后回退确认态清零')
      await click(breatheBtn())
      await click(rollbackBtn())
      active = summaryOf({
        status: 'active', phase: 'running',
        hostGoal: { phase: 'active', activation: 'disarmed' },
        updatedAt: 1_700_000_000_001,
      } as Partial<SupervisorStatusSummary>)
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => text(breatheBtn()) === DICT_EN['supervisor.breathe'] && text(rollbackBtn()) === DICT_EN['supervisor.rollback'], '轮询新快照必须清零确认态')
      await click(rollbackBtn())
      await click(query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]'))
      await click(query<HTMLButtonElement>(m.container, '[data-redline-supervisor-dock-toggle="1"]'))
      assert.equal(text(rollbackBtn()), DICT_EN['supervisor.rollback'], '折叠/展开必须清零确认态')
      await click(breatheBtn())
      assert.equal(text(breatheBtn()), DICT_EN['supervisor.breatheArmed'])
      let token: ReturnType<typeof startMergeAction> | null = null
      await act(async () => { token = startMergeAction('sess-wp2', 'run-wp2') })
      await until(() => text(breatheBtn()) === DICT_EN['supervisor.breathe'], '另一挂载面开始动作必须同步清零武装态')
      assert.equal(breatheBtn().disabled, true)
      assert.equal(rollbackBtn().disabled, true)
      await act(async () => { if (token !== null) endMergeAction(token) })
      await until(() => breatheBtn().disabled === false && rollbackBtn().disabled === false, '结算后解除禁用')
    } finally { await m.unmount() }

    // 放行武装态同样受共享 action-start 清零，且忙碌时绕过 disabled 的点击被入口拒绝。
    const overrides: (string | undefined)[] = []
    const blocked = summaryOf({
      status: 'blocked', phase: 'blocked',
      blockedReason: '里程碑审阅未通过（第 1 轮）：返工次数耗尽', goalBlockKind: 'milestone',
      reviewGate: { outcome: 'fail', round: 1, final: false, retryable: false },
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }, { id: 'T2', title: '二', status: 'TODO' }],
    })
    const m2 = await mountDock(blocked, {
      resumeSupervisor: async (_sid, _runId, options) => {
        overrides.push(options?.overrideMilestone === true ? 'override' : 'plain')
        return { ok: true, value: blocked }
      },
    })
    try {
      const override = (): HTMLButtonElement => query<HTMLButtonElement>(m2.container, '[data-redline-supervisor-override]')
      assert.equal(text(override()), DICT_EN['supervisor.stopped.review.override'])
      await click(override())
      assert.equal(text(override()), DICT_EN['supervisor.stopped.review.overrideArmed'])
      let token: ReturnType<typeof startMergeAction> | null = null
      await act(async () => { token = startMergeAction('sess-wp2', 'run-wp2') })
      await until(() => text(override()) === DICT_EN['supervisor.stopped.review.override'], '外部动作开始必须清零放行武装态')
      assert.equal(override().disabled, true)
      override().disabled = false
      await click(override())
      assert.equal(overrides.length, 0, '忙碌时绕过 disabled 的点击必须被入口拒绝，既不发送也不重新武装')
      assert.equal(text(override()), DICT_EN['supervisor.stopped.review.override'])
      await act(async () => { if (token !== null) endMergeAction(token) })
      await until(() => override().disabled === false, '结算后放行按钮恢复')
    } finally { await m2.unmount() }
  })

  test('两挂载面共享写锁：A 回退在途时 B 回退/继续禁用并拒绝绕过点击，A 结算后才恢复', async () => {
    const sessionId = 'sess-wp2-two-surfaces'
    let resolveRollback!: (value: RedlineResult<SupervisorStatusSummary | null>) => void
    const calls: string[] = []
    const summary = summaryOf({
      status: 'completed', phase: 'completed', done: 1, total: 1, tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    })
    const deps: Partial<SupervisorDockDeps> = {
      readSupervisor: async () => ({ ok: true, value: summary }),
      rollbackSupervisor: async () => { calls.push('rollback'); return await new Promise(resolve => { resolveRollback = resolve }) },
      resumeSupervisor: async () => { calls.push('resume'); return { ok: true, value: summary } },
    }
    const a = await mountDock(summary, deps, sessionId)
    const b = await mountDock(summary, deps, sessionId)
    try {
      const aRollback = query<HTMLButtonElement>(a.container, '[data-redline-supervisor-rollback]')
      await click(aRollback)
      await click(aRollback)
      await until(() => calls.includes('rollback'), 'A 的回退请求没有发出')
      const bRollback = (): HTMLButtonElement => query<HTMLButtonElement>(b.container, '[data-redline-supervisor-rollback]')
      assert.equal(bRollback().disabled, true, 'A 在途时 B 回退按钮禁用')
      assert.equal(b.container.querySelector('[data-redline-supervisor-resume]') === null, true, '完工卡没有继续按钮')
      bRollback().disabled = false
      await click(bRollback())
      assert.deepEqual(calls, ['rollback'], 'B 绕过 disabled 的回退必须被入口拒绝')
      await act(async () => {
        resolveRollback({ ok: true, value: summaryOf({ status: 'active', phase: 'running', tasks: summary.tasks }) })
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => bRollback().disabled === false, 'A 结算后 B 按钮恢复可用')
    } finally {
      await a.unmount()
      await b.unmount()
    }
  })

  test('显式模型目录：阻塞解除保留目录/目标/等级，切 run 或切会话才清空；旧目标失效时不可静默提交', async () => {
    const sessionId = 'sess-wp2-catalog'
    const modelsA = [{
      provider: 'p', providerName: 'P', model: 'm1', modelName: 'M1',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }]
    const modelsB = [{
      provider: 'p', providerName: 'P', model: 'm2', modelName: 'M2',
      efforts: [{ id: 'max', name: 'Max' }],
    }]
    const modelFields = {
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge-fb',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder',
    }
    const tasks = [{ id: 'T1', title: '一', status: 'DONE' as const }, { id: 'T2', title: '二', status: 'IN_PROGRESS' as const }]
    const blocked = (runId = 'run-wp2') => summaryOf({
      runId, status: 'active', phase: 'running', blockedReason: '评估器不可用', ...modelFields, tasks,
    })
    const active = (runId = 'run-wp2', branch = 'guard/run-wp2') => summaryOf({
      runId, status: 'active', phase: 'running', worktreeBranch: branch, ...modelFields, tasks,
    })
    let current = blocked('run-wp2')
    let models = modelsA
    let reads = 0
    const picks: SupervisorSwitchInput[] = []
    const otherSummary = active('run-other', 'guard/run-other')
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async (sid) => ({ ok: true, value: sid === sessionId ? current : otherSummary }),
      readCarrierModels: async () => { reads += 1; return { ok: true, value: { models } } },
      switchSupervisor: async (_sid, input) => { picks.push(input); return { ok: true, value: active('run-wp2') } },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId } as never))
    const setSelect = async (selector: string, value: string): Promise<void> => {
      const select = query<HTMLSelectElement>(m.container, selector)
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    try {
      await until(() => byAttr(m, '[data-redline-supervisor-switch-target]') !== null, '阻塞运行时必须加载显式评估模型选择器')
      assert.equal(reads, 1)
      await setSelect('[data-redline-supervisor-switch-target]', 'p/m1')
      await setSelect('[data-redline-supervisor-switch-effort]', 'high')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, 'p/m1')

      // 1) 同一 run 解除阻塞：目录、已选目标与推理等级都保留，不重新读目录。
      current = active('run-wp2', 'guard/run-unblocked')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => text(m.container).includes('guard/run-unblocked'), '解除阻塞的新摘要没有落地')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-target]') !== null, true, '阻塞解除后已加载模型目录必须保留')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, 'p/m1', '阻塞解除后已选目标保留')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-effort]').value, 'high', '阻塞解除后推理等级保留')
      assert.equal(reads, 1, '阻塞解除不得重新读取模型目录')

      // 2) 同一 run 再次阻塞但目录换了：旧目标不在新目录 → 目标清零、应用禁用，不得静默 no-op。
      models = modelsB
      current = blocked('run-wp2')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => [...m.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .some(option => option.value === 'p/m2'), '同一 run 重新阻塞后新目录没有加载')
      await flushMicrotasks()
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, '', '旧目标不在新目录时必须清零')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-effort]') === null, true, '旧目标清空后等级选择器不再显示')
      const staleApply = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-apply]')
      assert.equal(staleApply.disabled, true, '没有有效目标时应用按钮必须禁用')
      staleApply.disabled = false
      await click(staleApply)
      await flushMicrotasks()
      assert.equal(picks.length, 0, '旧目标失效时强制点击应用也不得发出旧路由')
      assert.equal(reads, 2, '同一 run 重新进入阻塞时刷新目录')
      await setSelect('[data-redline-supervisor-switch-target]', 'p/m2')
      const freshApply = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-apply]')
      assert.equal(freshApply.disabled, false)
      await click(freshApply)
      await until(() => picks.length === 1, '新目录的有效模型应能提交')
      assert.deepEqual(picks[0], { runId: 'run-wp2', role: 'evaluator', route: { provider: 'p', model: 'm2' }, resume: true })

      // 3) 同会话切 run：清空目录，不再渲染选择器。
      current = active('run-wp2-next', 'guard/run-next')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await until(() => text(m.container).includes('guard/run-next'), '切 run 的新摘要没有落地')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-target]') === null, true, '切 run 必须清空模型目录')
      assert.equal(reads, 2, '切到未阻塞的新 run 不额外读取目录')
    } finally { await m.unmount() }

    // 4) 切会话：即使新会话摘要仍可操作，也必须清空上一会话的目录。
    const completedB = summaryOf({
      runId: 'run-b', status: 'completed', phase: 'completed', worktreeBranch: 'b-branch', ...modelFields, tasks,
    })
    const Dock2 = makeSupervisorDock(kit, {
      readSupervisor: async (sid) => ({ ok: true, value: sid === 'sess-wp2-cat-a' ? blocked('run-a') : completedB }),
      readCarrierModels: async () => ({ ok: true, value: { models: modelsA } }),
      pollMs: 0,
    })
    const m2 = await mount(h(Dock2, { sessionId: 'sess-wp2-cat-a' } as never))
    try {
      await until(() => m2.container.querySelector('[data-redline-supervisor-switch-target]') !== null, '会话 A 的目录未加载')
      await m2.update(h(Dock2, { sessionId: 'sess-wp2-cat-b' } as never))
      await until(() => text(m2.container).includes('b-branch'), '会话 B 的摘要未落地')
      assert.equal(m2.container.querySelector('[data-redline-supervisor-switch-target]') === null, true, '切会话必须清空模型目录')
    } finally { await m2.unmount() }
  })

  test('写动作异常保真：同步 throw 与 Promise reject 的非 Error 值都保留原始原因', async () => {
    const completed = summaryOf({
      status: 'completed', phase: 'completed', done: 1, total: 1, currentTaskId: undefined,
      tasks: [{ id: 'T1', title: '一', status: 'DONE' }],
    })
    const expectedFor = (actionKey: string, reason: string): string => DICT_EN['supervisor.actionFailedDetail']
      .replace('{action}', DICT_EN[actionKey])
      .replace('{reason}', reason)

    const sync = await mountDock(completed, {
      rollbackSupervisor: () => { throw 'sync-boom' },
    }, 'sess-wp2-sync-non-error')
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(sync.container, '[data-redline-supervisor-rollback]')
      await click(btn())
      await click(btn())
      await until(() => text(sync.container).includes('sync-boom'), '同步 throw 的非 Error 原因必须显示，不得变成空串')
      assert.ok(text(sync.container).includes(expectedFor('supervisor.rollbackFailed', 'sync-boom')), '同步 throw 原因必须本地化保留')
    } finally { await sync.unmount() }

    const rejected = await mountDock(completed, {
      rollbackSupervisor: async () => { throw 'reject-boom' },
    }, 'sess-wp2-reject-non-error')
    try {
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(rejected.container, '[data-redline-supervisor-rollback]')
      await click(btn())
      await click(btn())
      await until(() => text(rejected.container).includes('reject-boom'), 'Promise reject 的非 Error 原因必须显示，不得变成空串')
      assert.ok(text(rejected.container).includes(expectedFor('supervisor.rollbackFailed', 'reject-boom')), 'Promise reject 原因必须本地化保留')
    } finally { await rejected.unmount() }
  })

  test('onAnswer 抛错：显示为动作错误、不当作成功，且写锁由 finally 释放', async () => {
    const sessionId = 'sess-wp2-onanswer-throw'
    const expected = DICT_EN['supervisor.actionFailedDetail']
      .replace('{action}', DICT_EN['supervisor.breatheFailed'])
      .replace('{reason}', 'navigation refused')
    const breathe = await mountDock(summaryOf({ status: 'active', phase: 'running' }), {
      breatheSupervisor: async (_sid, runId) => ({ ok: true, value: { sessionId: 'sess-new', runId } }),
      openSession: () => { throw new Error('navigation refused') },
    }, sessionId)
    try {
      await expand(breathe)
      const btn = (): HTMLButtonElement => query<HTMLButtonElement>(breathe.container, '[data-redline-supervisor-breathe]')
      await click(btn())
      await click(btn())
      await until(() => text(breathe.container).includes(expected), 'onAnswer 抛错必须显示为动作错误，不得吞掉或当作成功')
      await until(() => mergeActionBusyOf(sessionId) === false, 'onAnswer 抛错后写锁必须由 finally 释放')
      assert.equal(btn().disabled, false, '写锁释放后换气按钮恢复可用')
      assert.equal(text(btn()), DICT_EN['supervisor.breathe'], '抛错后确认态已清零')
    } finally { await breathe.unmount() }
  })

  test('模型目录竞态：run A 的迟到回包不得写回非阻塞 run B，B 不显示旧选择器且不可提交', async () => {
    const sessionId = 'sess-wp2-catalog-race'
    const modelsA = [{
      provider: 'p', providerName: 'P', model: 'm-old', modelName: 'M-Old',
      efforts: [{ id: 'low', name: 'Low' }],
    }]
    const tasks = [{ id: 'T1', title: '一', status: 'DONE' as const }]
    let current = summaryOf({
      runId: 'run-A', status: 'active', phase: 'running', blockedReason: '评估器不可用',
      worktreeBranch: 'guard/run-A', tasks,
    })
    const pending: Array<(value: RedlineResult<{ models: typeof modelsA }>) => void> = []
    let reads = 0
    const picks: SupervisorSwitchInput[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      readCarrierModels: () => {
        reads += 1
        return new Promise(resolve => { pending.push(resolve) })
      },
      switchSupervisor: async (_sid, input) => { picks.push(input); return { ok: true, value: current } },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId } as never))
    try {
      await until(() => reads === 1, 'run A 阻塞时必须发起模型目录读取')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-target]') === null, true, '目录未回包前不显示选择器')
      current = summaryOf({
        runId: 'run-B', status: 'active', phase: 'running',
        worktreeBranch: 'guard/run-B', tasks,
      })
      // 同一个 act 内：刷新摘要切到 run B（applySnapshot 清空目录），随后 run A 的旧回包才 resolve；
      // 此时 React 的 passive cleanup 还没跑，旧实现只用 cancelled 标志会漏放。
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        pending[0]({ ok: true, value: { models: modelsA } })
        await Promise.resolve()
        await Promise.resolve()
      })
      await until(() => text(m.container).includes('guard/run-B'), 'run B 摘要没有落地')
      await flushMicrotasks()
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-target]') === null, true, 'run B 不得显示 run A 的迟到目录')
      assert.equal(m.container.querySelectorAll('[data-redline-supervisor-switch-target] option').length, 0, 'run B 不得出现 run A 的模型选项')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-apply]') === null, true, 'run B 不得出现可提交的选择器')
      assert.equal(picks.length, 0, 'run B 不得提交 run A 的旧模型')
    } finally { await m.unmount() }
  })

  test('失效目标校正：目录 A→B→A 回切后已清零的旧目标不得复活，应用按钮保持禁用', async () => {
    const sessionId = 'sess-wp2-catalog-revive'
    const modelsA = [{
      provider: 'p', providerName: 'P', model: 'm1', modelName: 'M1',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }]
    const modelsB = [{
      provider: 'p', providerName: 'P', model: 'm2', modelName: 'M2',
      efforts: [{ id: 'max', name: 'Max' }],
    }]
    const modelFields = {
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge-fb',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder',
    }
    const tasks = [{ id: 'T1', title: '一', status: 'DONE' as const }, { id: 'T2', title: '二', status: 'IN_PROGRESS' as const }]
    const blocked = () => summaryOf({
      runId: 'run-wp2', status: 'active', phase: 'running', blockedReason: '评估器不可用', ...modelFields, tasks,
    })
    const active = (branch: string) => summaryOf({
      runId: 'run-wp2', status: 'active', phase: 'running', worktreeBranch: branch, ...modelFields, tasks,
    })
    let current = blocked()
    let models = modelsA
    let reads = 0
    const picks: SupervisorSwitchInput[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      readCarrierModels: async () => { reads += 1; return { ok: true, value: { models } } },
      switchSupervisor: async (_sid, input) => { picks.push(input); return { ok: true, value: active('guard/run-wp2') } },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId } as never))
    const setSelect = async (selector: string, value: string): Promise<void> => {
      const select = query<HTMLSelectElement>(m.container, selector)
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    const triggerRefresh = async (): Promise<void> => {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
    }
    try {
      await until(() => byAttr(m, '[data-redline-supervisor-switch-target]') !== null, '首次阻塞目录未加载')
      await setSelect('[data-redline-supervisor-switch-target]', 'p/m1')
      await setSelect('[data-redline-supervisor-switch-effort]', 'high')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, 'p/m1')
      current = active('guard/run-unblocked-1')
      await triggerRefresh()
      await until(() => text(m.container).includes('guard/run-unblocked-1'), '解除阻塞的新摘要没有落地')
      models = modelsB
      current = blocked()
      await triggerRefresh()
      await until(() => [...m.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .some(option => option.value === 'p/m2'), '目录 B 未加载')
      await flushMicrotasks()
      assert.equal(reads, 2, '重新阻塞应再次读取目录')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, '', '目录 B 中已失效目标必须清零')
      current = active('guard/run-unblocked-2')
      await triggerRefresh()
      await until(() => text(m.container).includes('guard/run-unblocked-2'), '第二次解除阻塞的新摘要没有落地')
      models = modelsA
      current = blocked()
      await triggerRefresh()
      await until(() => [...m.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .some(option => option.value === 'p/m1'), '目录 A 回切后未加载')
      await flushMicrotasks()
      assert.equal(reads, 3, '目录回切 A 应再次读取目录')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, '', '旧目标清零后目录回切 A 不得自动复活')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-effort]') === null, true, '失效的推理等级同样不得复活')
      const apply = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-apply]')
      assert.equal(apply.disabled, true, '回切后未重新选择目标前应用按钮必须禁用')
      apply.disabled = false
      await click(apply)
      await flushMicrotasks()
      assert.equal(picks.length, 0, '旧目标已失效，强制点击不得提交')
    } finally { await m.unmount() }
  })

  test('失效目标校正：同 run 目录变空后旧目标与等级清零，目录恢复 A 也不得复活或提交', async () => {
    const sessionId = 'sess-wp2-catalog-empty'
    const modelsA = [{
      provider: 'p', providerName: 'P', model: 'm1', modelName: 'M1',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }]
    const modelFields = {
      evaluatorModel: 'p/judge', evaluatorFallbackModel: 'p/judge-fb',
      executorModel: 'p/coder', executorFallbackModel: 'p/coder-fb', activeExecutorModel: 'p/coder',
    }
    const tasks = [{ id: 'T1', title: '一', status: 'DONE' as const }, { id: 'T2', title: '二', status: 'IN_PROGRESS' as const }]
    const blocked = () => summaryOf({
      runId: 'run-wp2', status: 'active', phase: 'running', blockedReason: '评估器不可用', ...modelFields, tasks,
    })
    const active = (branch: string) => summaryOf({
      runId: 'run-wp2', status: 'active', phase: 'running', worktreeBranch: branch, ...modelFields, tasks,
    })
    let current = blocked()
    let models: Array<{ provider: string; providerName: string; model: string; modelName: string; efforts: { id: string; name: string }[] }> = modelsA
    let reads = 0
    const picks: SupervisorSwitchInput[] = []
    const Dock = makeSupervisorDock(kit, {
      readSupervisor: async () => ({ ok: true, value: current }),
      readCarrierModels: async () => { reads += 1; return { ok: true, value: { models } } },
      switchSupervisor: async (_sid, input) => { picks.push(input); return { ok: true, value: active('guard/run-wp2') } },
      pollMs: 0,
    })
    const m = await mount(h(Dock, { sessionId } as never))
    const setSelect = async (selector: string, value: string): Promise<void> => {
      const select = query<HTMLSelectElement>(m.container, selector)
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    const triggerRefresh = async (): Promise<void> => {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
    }
    try {
      await until(() => byAttr(m, '[data-redline-supervisor-switch-target]') !== null, '首次阻塞目录未加载')
      await setSelect('[data-redline-supervisor-switch-target]', 'p/m1')
      await setSelect('[data-redline-supervisor-switch-effort]', 'high')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, 'p/m1')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-effort]').value, 'high')

      // 1) 同一 run 解除阻塞：既有规则保留目录/目标/等级。
      current = active('guard/run-unblocked-1')
      await triggerRefresh()
      await until(() => text(m.container).includes('guard/run-unblocked-1'), '解除阻塞的新摘要没有落地')
      assert.equal(query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]').value, 'p/m1')

      // 2) 同一 run 重新阻塞，宿主目录读取成功但为空（所有 provider 列举失败或无 provider）。
      models = []
      current = blocked()
      await triggerRefresh()
      await until(() => reads === 2, '空目录刷新应再次读取模型目录')
      await until(() => byAttr(m, '[data-redline-supervisor-switch-target]') === null, '空目录不显示选择器')
      await flushMicrotasks()

      // 3) 同 run 目录恢复 A：旧目标/等级必须已在空目录时清零，不得复活或提交。
      models = modelsA
      current = active('guard/run-unblocked-2')
      await triggerRefresh()
      await until(() => text(m.container).includes('guard/run-unblocked-2'), '第二次解除阻塞的新摘要没有落地')
      current = blocked()
      await triggerRefresh()
      await until(() => [...m.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .some(option => option.value === 'p/m1'), '目录 A 恢复后未加载')
      await flushMicrotasks()
      assert.equal(reads, 3, '目录恢复 A 应再次读取目录')
      const target = query<HTMLSelectElement>(m.container, '[data-redline-supervisor-switch-target]')
      assert.equal(target.value, '', '空目录后恢复 A，旧目标不得复活')
      assert.equal(byAttr(m, '[data-redline-supervisor-switch-effort]') === null, true, '空目录后恢复 A，旧推理等级不得复活')
      const apply = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-switch-apply]')
      assert.equal(apply.disabled, true, '空目录后未重新选择目标前应用按钮必须禁用')
      apply.disabled = false
      await click(apply)
      await flushMicrotasks()
      assert.equal(picks.length, 0, '旧目标已在空目录时失效，强制点击不得提交旧路由')
    } finally { await m.unmount() }
  })

  test('模型目录竞态：同 run agentDown 与快速切到阻塞 run B 时，旧回包都不得落面', async () => {
    const tasks = [{ id: 'T1', title: '一', status: 'DONE' as const }]
    const modelsA = [{
      provider: 'p', providerName: 'P', model: 'm-stale', modelName: 'M-Stale',
      efforts: [{ id: 'low', name: 'Low' }],
    }]
    const modelsB = [{
      provider: 'p', providerName: 'P', model: 'm-fresh', modelName: 'M-Fresh',
      efforts: [{ id: 'max', name: 'Max' }],
    }]
    const blockedA = summaryOf({
      runId: 'run-A', status: 'active', phase: 'running', blockedReason: '评估器不可用',
      worktreeBranch: 'guard/run-A', tasks,
    })
    type Pending = (value: RedlineResult<{ models: typeof modelsA }>) => void
    const setup = (sessionId: string) => {
      let current: SupervisorStatusSummary = blockedA
      const pending: Pending[] = []
      let reads = 0
      const Dock = makeSupervisorDock(kit, {
        readSupervisor: async () => ({ ok: true, value: current }),
        readCarrierModels: () => {
          reads += 1
          return new Promise(resolve => { pending.push(resolve) })
        },
        pollMs: 0,
      })
      return {
        setCurrent: (value: SupervisorStatusSummary) => { current = value },
        pending,
        reads: () => reads,
        Dock,
      }
    }

    // (a) 同一 run 转入 agentDown：旧 run 的在途目录不得在 agentDown 后显示
    const a = setup('sess-wp2-catalog-agent-down')
    const ma = await mount(h(a.Dock, { sessionId: 'sess-wp2-catalog-agent-down' } as never))
    try {
      await until(() => a.reads() === 1, 'run A 阻塞时必须发起模型目录读取')
      assert.equal(byAttr(ma, '[data-redline-supervisor-dock-body="1"]') !== null, true, '阻塞摘要应展开以显示选择器')
      a.setCurrent(summaryOf({
        runId: 'run-A', status: 'active', phase: 'running', blockedReason: '评估器不可用',
        worktreeBranch: 'guard/run-A', tasks, agentLive: false,
      }))
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        a.pending[0]({ ok: true, value: { models: modelsA } })
        await Promise.resolve()
        await Promise.resolve()
      })
      await until(() => byAttr(ma, '[data-redline-supervisor-down="1"]') !== null, 'agentDown 摘要没有落地')
      await flushMicrotasks()
      assert.equal(byAttr(ma, '[data-redline-supervisor-switch-target]') === null, true, 'agentDown 后不得显示旧 run 的迟到目录')
      assert.equal(ma.container.querySelectorAll('[data-redline-supervisor-switch-target] option').length, 0)
    } finally { await ma.unmount() }

    // (b) 快速切到另一个仍阻塞的 run B：A 的迟到回包不得冒充 B 的目录，B 自己的回包才可展示
    const b = setup('sess-wp2-catalog-rapid-switch')
    const mb = await mount(h(b.Dock, { sessionId: 'sess-wp2-catalog-rapid-switch' } as never))
    try {
      await until(() => b.reads() === 1, 'run A 阻塞时必须发起模型目录读取')
      assert.equal(byAttr(mb, '[data-redline-supervisor-dock-body="1"]') !== null, true, '阻塞摘要应展开以显示选择器')
      b.setCurrent(summaryOf({
        runId: 'run-B', status: 'active', phase: 'running', blockedReason: '评估器不可用',
        worktreeBranch: 'guard/run-B-rapid', tasks,
      }))
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        b.pending[0]({ ok: true, value: { models: modelsA } })
        await Promise.resolve()
        await Promise.resolve()
      })
      await until(() => text(mb.container).includes('guard/run-B-rapid'), 'run B 摘要没有落地')
      await until(() => b.reads() === 2, 'run B 阻塞时必须发起自己的模型目录读取')
      await flushMicrotasks()
      assert.equal(byAttr(mb, '[data-redline-supervisor-switch-target]') === null, true, 'run B 自己目录未回包前不得显示 A 的迟到目录')
      assert.equal(mb.container.querySelectorAll('[data-redline-supervisor-switch-target] option').length, 0)
      b.pending[1]({ ok: true, value: { models: modelsB } })
      await until(() => [...mb.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .some(option => option.value === 'p/m-fresh'), 'run B 自己的目录未展示')
      const values = [...mb.container.querySelectorAll<HTMLOptionElement>('[data-redline-supervisor-switch-target] option')]
        .map(option => option.value)
      assert.equal(values.includes('p/m-stale'), false, 'run B 不得混入 run A 的旧目录')
      assert.equal(values.includes('p/m-fresh'), true)
    } finally { await mb.unmount() }
  })
})

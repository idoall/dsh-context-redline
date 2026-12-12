// U18 · M5 客户端 UI（护栏档位 / Preflight / 快捷探针 / 旁路轨迹 / 分类修复）—— 真 React + jsdom。
//
// 先红灯再实现（docs/21 §4.11，docs/22 U18 行）：
//   ① 迁移弹窗没有 L0/L1/L2 档位选择；带规则对话默认 L1、勾督导升 L2；
//   ② 发车前没有 guard.preflight 面板（绿/黄/红/灰 + 实测耗时 + 按 check id 一键修补）；
//   ③ 规则/督导表单里没有快捷探针模板；
//   ④ 状态卡没有旁路轨迹折叠区，也没有按 suggestedActionId 绑定的一键修复。
//
// 负例与红线（同一份文件）：取消确认零写入、L0 老路径不变、窄屏/深色可访问、
// 客户端零 Host runtime import、未知分类/动作不崩、Preflight RPC 失败可读且不静默放行。

import { act, createElement as h } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  GuardTierPicker, PROBE_TEMPLATES, PreflightPanel, makeChildCard, probeLineOf,
  type ChildCardProps,
} from '../../src/client/components/childCard'
import {
  canBreatheSupervisor, SupervisorBlockRow, SupervisorBreatheButton,
} from '../../src/client/components/contextView'
import {
  preflightReportOf,
  type GuardPrepareInput, type GuardPreflightInput, type PreflightReport, type SupervisorBlockCategory,
} from '../../src/client/redlineChannel'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import { REDLINE_EXAM_ITEMS, examReportOfItems, type ExamItem } from '../../src/shared/redline-exam'
import { click, makeKit, makeTranslate, mount, query, queryAll, text, type Mounted } from '../client/helpers/kit'

const kit = makeKit()
const Card = makeChildCard(kit)
const t = kit.t

const CHILD_CSS = readFileSync(join(process.cwd(), 'src/client/styles/childCard.css'), 'utf8')
const STATS_CSS = readFileSync(join(process.cwd(), 'src/client/styles/stats.css'), 'utf8')

function ruleOf(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css)?.[1] ?? ''
}

const MODELS = [{ provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'A', efforts: [] }]

const PLAN = {
  items: [{ label: '从哪儿开始', text: '从最后聊完的那一轮开始。' }],
  carriedSeqs: [1], excludedSeqs: [], draftRevision: 'd1-u18', prompt: '任务 A',
  metrics: { bytes: 10, lines: 1, edits: 1 }, refusal: null,
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

const ANCHOR_PLAN = {
  snapshot: '目标：目标 A\n\n验收：验收 A\n\n纪律：纪律 A',
  snapshotFingerprint: 'sf-u18', requestFingerprint: 'rf-u18', title: '目标 A', workspaceId: 'workspace',
  cwd: '/repo',
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

/** 一份全绿体检：8 项判据来自共享常量，客户端测试不复制词表。 */
const GREEN_EXAM = examReportOfItems(REDLINE_EXAM_ITEMS.map(item => ({
  id: item.id, level: 'green' as const, title: item.title, detail: '通过',
} as ExamItem)))

const GREEN: PreflightReport = {
  ok: true, elapsedMs: 42, exam: GREEN_EXAM,
  checks: [{ id: 'models.evaluator', level: 'green', title: '评估模型探活', detail: 'provider-a/model-a 最小 JSON 探活成功', elapsedMs: 42 }],
}

const YELLOW: PreflightReport = {
  ok: true, elapsedMs: 55, exam: GREEN_EXAM,
  checks: [{
    id: 'rules.visual', level: 'yellow', title: '视觉验收一致性',
    detail: '验收点名截图，但 visual.enabled 未开启', fix: '开启视觉见证，或从验收里删掉截图要求',
  }],
}

const RED: PreflightReport = {
  ok: true, elapsedMs: 70, exam: GREEN_EXAM,
  checks: [{
    id: 'models.evaluator', level: 'red', title: '评估模型探活',
    detail: 'provider-a/model-a 最小 JSON 探活失败（70 ms）', fix: '换一个可用的评估模型后再发车',
  }],
}

async function openCard(props: Partial<ChildCardProps> = {}): Promise<Mounted> {
  const full = {
    sessionId: 'session-parent', rows: [], live: true, turnOpen: false, carriedCount: 1, models: MODELS,
    plan: () => Promise.resolve({ ok: true as const, value: PLAN }),
    start: () => Promise.resolve({
      ok: true as const,
      value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null },
    }),
    planAnchor: () => Promise.resolve({ ok: true as const, value: ANCHOR_PLAN }),
    prepareGuard: () => Promise.resolve({ ok: true as const, value: { runId: 'run-u18', root: '/r', files: ['tasks.json'] } }),
    startAnchor: () => Promise.resolve({
      ok: true as const,
      value: { sessionId: 'session-anchor-u18', title: '目标 A', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm1' },
    }),
    openSession: () => {},
    ...props,
  } as unknown as ChildCardProps
  return await mount(h(Card, full))
}

async function setArea(root: ParentNode, selector: string, value: string): Promise<void> {
  const area = query<HTMLTextAreaElement>(root, selector)
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(area, value)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** The dialog debounces plan by 220 ms; every step that feeds it needs one settle. */
async function settle(ms = 320): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
}

async function openChildDialog(m: Mounted, task = '任务 A'): Promise<HTMLElement> {
  await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-spawn]').click() })
  await setArea(m.container, '[data-redline-task]', task)
  await settle()
  return m.container
}

async function openAnchorDialog(m: Mounted, task = '任务 A', acceptance = '验收 A'): Promise<HTMLElement> {
  await act(async () => { query<HTMLButtonElement>(m.container, '[data-redline-anchor-open]').click() })
  const modal = query<HTMLElement>(m.container, '[data-redline-anchor-modal]')
  await setArea(modal, '[data-redline-anchor-task]', task)
  await setArea(modal, '[data-redline-anchor-acceptance]', acceptance)
  await settle()
  return modal
}

async function clickAndSettle(el: HTMLElement, ms = 40): Promise<void> {
  await act(async () => { el.click() })
  await settle(ms)
}

function buttonByText(root: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find(button => text(button) === label)
}

describe('U18 · 迁移弹窗护栏档位（L0/L2；L1 已从界面移除）', () => {
  test('两档选择控件存在、默认 L0、L1 不再渲染', async () => {
    const m = await openCard()
    const root = await openChildDialog(m)
    const picker = query(root, '[role="radiogroup"][data-redline-guard-tier-picker="child"]')
    const radios = queryAll<HTMLInputElement>(picker, '[data-redline-guard-tier]')
    assert.equal(radios.length, 2, 'L0/L2 两档可选（L1 已从界面移除）')
    assert.deepEqual(radios.map(radio => radio.value), ['none', 'supervised'])
    assert.deepEqual(radios.filter(radio => radio.checked).map(radio => radio.value), ['none'], '默认 L0')
    assert.ok(text(picker).includes(DICT_EN['guard.tier.none.label']))
    // 负例：L1 的选项与它的文案都不许再出现 —— 「除了 L0 都渲染」的实现会在这里红。
    assert.equal(queryAll<HTMLInputElement>(picker, '[data-redline-guard-tier="side-eval"]').length, 0, 'L1 不再可选')
    assert.ok(!text(picker).includes(DICT_EN['guard.tier.side-eval.label']), 'L1 文案也不出现')
    await clickAndSettle(query<HTMLInputElement>(picker, '[data-redline-guard-tier="supervised"]'))
    assert.deepEqual(queryAll<HTMLInputElement>(picker, '[data-redline-guard-tier]').filter(r => r.checked).map(r => r.value), ['supervised'])
    await m.unmount()
  })

  test('L1 档位标题与提示都讲现状：只提兼容旧卡，不承诺护航', () => {
    // 档位已从界面移除，但这一档仍会被旧会话 / 旧 run 的「本次护栏」行读到，
    // 所以标题和提示说的都必须是现在会发生的事（`docs/12`「旁路观察器（已移除）」）。
    // 标题比提示更短更致命：用户常常只看标题。负例是删除前的原文，恢复任一句这里必须红。
    const copies = [
      ['zh.label', DICT_ZH['guard.tier.side-eval.label'] ?? ''],
      ['en.label', DICT_EN['guard.tier.side-eval.label'] ?? ''],
      ['zh.hint', DICT_ZH['guard.tier.side-eval.hint'] ?? ''],
      ['en.hint', DICT_EN['guard.tier.side-eval.hint'] ?? ''],
    ] as const
    assert.ok(copies[2][1].includes('仅兼容旧卡'), '中文提示必须点明「仅兼容旧卡」')
    assert.ok(copies[3][1].includes('Compatibility only'), '英文提示必须点明 “Compatibility only”')
    // 判定表：任一处渲染这一档的标题 / 提示，都不得再出现「Side-Eval / 护航 / 旁路」。
    for (const [where, copy] of copies) {
      for (const banned of ['Side-Eval', '护航', '旁路']) {
        assert.equal(copy.includes(banned), false, where + ' 不得再出现「' + banned + '」')
      }
    }
  })

  test('L1 的拒绝文案可执行：两种语言都点名 L0 与 L2', () => {
    // 拒绝码是 `redline/l1-retired`，界面按它取本地化文案（宿主那条英文 wire message 只是兜底）。
    // 判据：用户读完必须知道下一步点哪个档位 —— 只写「已停用」等于把人晾在原地。
    for (const [locale, dict] of [['zh', DICT_ZH], ['en', DICT_EN]] as const) {
      const copy = dict['redline.err.l1-retired'] ?? ''
      assert.ok(copy.includes('L0'), locale + ' 的拒绝文案必须给出 L0：' + copy)
      assert.ok(copy.includes('L2'), locale + ' 的拒绝文案必须给出 L2：' + copy)
      assert.ok(copy.includes('L1'), locale + ' 的拒绝文案必须点明是 L1 停用：' + copy)
    }
  })

  test('默认档位列表渲染 L1 时，标题与提示同样不出现「Side-Eval / 护航 / 旁路」', async () => {
    // 为什么渲染一遍：`GuardTierPicker` 不传 `tiers` 时默认就是三档，加上旧 L1 卡片的
    // 「本次护栏」行，这一档随时可能被摆到用户面前 —— 只看词典不等于界面上看不到。
    for (const locale of ['zh', 'en'] as const) {
      const t = makeTranslate(locale)
      const m = await mount(h(GuardTierPicker, {
        value: 'side-eval', onChange: () => undefined, t, name: 'sideeval-' + locale,
      }))
      const picker = query(m.container, '[data-redline-guard-tier-picker="sideeval-' + locale + '"]')
      const option = queryAll(picker, '[data-redline-guard-tier-option]')
        .find(el => el.getAttribute('data-redline-guard-tier-option') === 'side-eval')
      assert.ok(option !== undefined, '默认三档里应当渲染出 L1 这一档')
      const copy = text(option as HTMLElement)
      assert.ok(copy.includes(t('guard.tier.side-eval.label')), locale + ' 标题用词典里的现行文案')
      for (const banned of ['Side-Eval', '护航', '旁路']) {
        assert.equal(copy.includes(banned), false, locale + ' 渲染出的 L1 标题/提示不得出现「' + banned + '」')
      }
      await m.unmount()
    }
  })

  test('L2 需要目标/验收/纪律与任务表：缺失时主按钮禁用并点名缺哪一项', async () => {
    const m = await openCard()
    const root = await openChildDialog(m)
    await clickAndSettle(query<HTMLInputElement>(root, '[data-redline-guard-tier="supervised"]'))
    const ok = query<HTMLButtonElement>(root, '[data-redline-confirm-ok]')
    assert.equal(ok.disabled, true, '缺必填时不许发车')
    const reason = query(root, '[data-redline-guard-missing]')
    assert.ok(text(reason).includes(DICT_EN['guard.field.goal']), '原因点名缺哪个字段')
    await setArea(root, '[data-redline-child-goal]', '目标 A')
    await setArea(root, '[data-redline-child-acceptance]', '验收 A')
    await setArea(root, '[data-redline-child-discipline]', '纪律 A')
    await settle()
    // 三字段齐了还不够：L2 的任务表是发车条件，原因改成点名任务表。
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, true)
    assert.ok(text(query(root, '[data-redline-guard-missing]')).includes(DICT_EN['guard.child.tasksLabel']))
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    const next = text(query(root, '[data-redline-guard-missing]'))
    for (const field of ['guard.field.goal', 'guard.field.acceptance', 'guard.field.discipline', 'guard.child.tasksLabel']) {
      assert.ok(!next.includes(DICT_EN[field]), '字段都齐了，不该再点名 ' + field)
    }
    assert.ok(next.includes(DICT_EN['guard.child.runMissing']), '下一关是准备台账')
    await m.unmount()
  })

  test('L0 迁移：档位默认 none，提交形状不变 —— 收窄不许把 L0 误升成 L2', async () => {
    const plans: unknown[][] = []
    const starts: unknown[][] = []
    const m = await openCard({
      plan: (...args: unknown[]) => { plans.push(args); return Promise.resolve({ ok: true as const, value: PLAN }) },
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null } })
      },
    })
    const root = await openChildDialog(m)
    assert.equal(
      query<HTMLElement>(root, '[data-redline-child-guard]').getAttribute('data-redline-child-guard'),
      'none',
      '默认档位仍是 L0',
    )
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]'))
    assert.equal(starts.length, 1)
    const args = starts[0] ?? []
    assert.equal(args.length, 4, 'L0 老调用形状：不追加档位参数')
    assert.equal(args.includes('supervised'), false, 'L1 下线不许把 L0 误升成 L2')
    assert.equal(args.includes('side-eval'), false, 'L1 也不许从界面漏出来')
    assert.equal((plans.at(-1) ?? []).length, 5, '预览同样保持 L0 的老形状')
    await m.unmount()
  })

  test('L2 迁移：先准备督导台账，再带 guardTier+guardRunId 预览与发车', async () => {
    const prepared: GuardPrepareInput[] = []
    const plans: unknown[][] = []
    const starts: unknown[][] = []
    const preflights: GuardPreflightInput[] = []
    const m = await openCard({
      prepareGuard: (input) => {
        prepared.push(input)
        return Promise.resolve({
          ok: true as const,
          value: { runId: '20261129-run', root: '/repo/.guard/runs/20261129-run', files: ['tasks.json', 'TASKS.md'] },
        })
      },
      plan: (...args: unknown[]) => { plans.push(args); return Promise.resolve({ ok: true as const, value: PLAN }) },
      preflight: (input) => { preflights.push(input); return Promise.resolve({ ok: true as const, value: GREEN }) },
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null } })
      },
    })
    const root = await openChildDialog(m)
    await clickAndSettle(query<HTMLInputElement>(root, '[data-redline-guard-tier="supervised"]'))
    await setArea(root, '[data-redline-child-goal]', '目标 A')
    await setArea(root, '[data-redline-child-acceptance]', '验收 A')
    await setArea(root, '[data-redline-child-discipline]', '纪律 A')
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在 | src/client')
    await settle()
    const beforePrepare = plans.length
    // 还没有台账：主按钮禁用 + 原因；旧的「本路径不支持」节点彻底消失
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, true)
    assert.ok(text(query(root, '[data-redline-guard-missing]')).includes(DICT_EN['guard.child.runMissing']))
    assert.equal(queryAll(root, '[data-redline-guard-unsupported]').length, 0, 'L2 不再是“本路径禁用发车”')
    assert.equal(plans.length, beforePrepare, '没有 runId 时不去要一份注定被拒的预览')
    // 第一步：准备台账（任务表原样交给宿主，不在这里改写）
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-child-prepare]'))
    // runId 进确认指纹 ⟹ 重新预览（220ms 防抖）后才允许发车。
    await settle()
    assert.equal(prepared.length, 1)
    assert.equal(prepared[0]?.tasks, 'T1 | 落盘 | 文件存在 | src/client')
    assert.equal(prepared[0]?.goal, '目标 A')
    assert.equal(query<HTMLInputElement>(root, '[data-redline-child-run-id]').value, '20261129-run')
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, false)
    // 预览与发车用同一对 (tier, runId)
    assert.deepEqual((plans.at(-1) ?? []).slice(3), ['supervised', '20261129-run'])
    // 第二步：体检 + 发车
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]'))
    assert.equal(starts.length, 1)
    const args = starts[0] ?? []
    assert.equal(args.length, 8, 'L2 在档位之后再带 runId')
    assert.deepEqual(args.slice(6), ['supervised', '20261129-run'])
    assert.equal(args[5], 'runtime', '规则仍按每轮运行时规则注册')
    assert.ok(String(args[4]).includes(DICT_EN['guard.rule.goal'] + '目标 A'))
    // 顺序改成了「先体检、再建台账」：准备台账时一次（产出 exam），发车前再一次。
    assert.equal(preflights.length, 2, 'L2 准备台账与发车前各体检一次')
    assert.deepEqual(preflights[0]?.tasks, [{ id: 'T1', scope: ['src/client'] }])
    assert.deepEqual(preflights[1]?.tasks, [{ id: 'T1', scope: ['src/client'] }])
    await m.unmount()
  })

  test('L2 迁移：准备后改任务表 → 台账失效，主按钮重新禁用并说明', async () => {
    const m = await openCard({
      prepareGuard: () => Promise.resolve({
        ok: true as const,
        value: { runId: '20261129-run', root: '/repo/.guard/runs/20261129-run', files: ['tasks.json'] },
      }),
      preflight: () => Promise.resolve({ ok: true as const, value: GREEN }),
    })
    const root = await openChildDialog(m)
    await clickAndSettle(query<HTMLInputElement>(root, '[data-redline-guard-tier="supervised"]'))
    await setArea(root, '[data-redline-child-goal]', '目标 A')
    await setArea(root, '[data-redline-child-acceptance]', '验收 A')
    await setArea(root, '[data-redline-child-discipline]', '纪律 A')
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-child-prepare]'))
    await settle()
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, false)
    // 改了任务表 ⟹ 这份台账不再描述当前确认内容
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在\nT2 | 收口 | 测试全绿')
    await settle()
    assert.equal(query<HTMLInputElement>(root, '[data-redline-child-run-id]').value, '', '台账被清掉')
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, true)
    assert.ok(text(query(root, '[data-redline-guard-missing]')).includes(DICT_EN['guard.child.runMissing']))
    await m.unmount()
  })

  test('L2 迁移：准备失败时禁用发车、错误可读，并给出「新建带规则的对话」出路', async () => {
    const m = await openCard({
      prepareGuard: () => Promise.resolve({ ok: false as const, code: 'redline/bad-request', message: 'run creation failed' }),
    })
    const root = await openChildDialog(m)
    await clickAndSettle(query<HTMLInputElement>(root, '[data-redline-guard-tier="supervised"]'))
    await setArea(root, '[data-redline-child-goal]', '目标 A')
    await setArea(root, '[data-redline-child-acceptance]', '验收 A')
    await setArea(root, '[data-redline-child-discipline]', '纪律 A')
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, true)
    assert.ok(query(root, '[data-redline-guard-switch-anchor]'), '拿不到 runId 时才给「新建带规则对话」出路')
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-child-prepare]'))
    assert.ok(text(query(root, '[data-redline-child-prepare-error]')).includes('run creation failed'), '准备失败要可读')
    assert.equal(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]').disabled, true, '没有台账绝不放行')
    await m.unmount()
  })

  test('取消确认零写入：不 prepare、不发车、不体检', async () => {
    const calls: string[] = []
    const m = await openCard({
      preflight: () => { calls.push('preflight'); return Promise.resolve({ ok: true as const, value: GREEN }) },
      prepareGuard: () => { calls.push('prepare'); return Promise.resolve({ ok: true as const, value: { runId: 'r', root: '/r', files: [] } }) },
      start: () => { calls.push('start'); return Promise.resolve({ ok: true as const, value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null } }) },
      startAnchor: () => { calls.push('anchor'); return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } }) },
    })
    const root = await openChildDialog(m)
    const cancel = buttonByText(root, DICT_EN['child.confirm.cancel'])
    assert.ok(cancel, '确认框要有取消按钮')
    await clickAndSettle(cancel)
    assert.deepEqual(calls, [], '取消 = 什么都不发生')
    await m.unmount()
  })
})

describe('U18 · 带规则对话的档位（L2 是唯一执行路径）', () => {
  test('没有勾选框：档位行恒为 L2，对话框里也不再提供档位选择器', async () => {
    const m = await openCard()
    const modal = await openAnchorDialog(m)
    assert.equal(queryAll(modal, '[data-redline-anchor-supervisor]').length, 0, '勾选框下线')
    assert.equal(queryAll(modal, '[data-redline-anchor-supervisor-toggle]').length, 0, '整行开关下线')
    const row = query(modal, '[data-redline-anchor-guard-tier]')
    assert.equal(row.getAttribute('data-redline-anchor-guard-tier'), 'supervised', '带规则对话只有 L2')
    assert.ok(text(row).includes(DICT_EN['guard.tier.supervised.label']))
    // 负例：既没有「降回 L1」的开关，也没有任何档位选择器。
    assert.equal(queryAll(modal, '[data-redline-guard-tier-picker]').length, 0, '不提供档位选择器')
    assert.ok(!text(modal).includes(DICT_EN['guard.tier.side-eval.label']), 'L1 文案不出现')
    await m.unmount()
  })
})

describe('U18 · 发车前 Preflight', () => {
  test('绿灯：确认前调用一次 guard.preflight，展示绿灯与实测耗时后发车', async () => {
    const calls: GuardPreflightInput[] = []
    const starts: unknown[][] = []
    let finish: ((value: { ok: true, value: { sessionId: string, title: string, mode: 'created', delivery: 'sent', messageId: string } }) => void) | undefined
    const m = await openCard({
      preflight: (input) => { calls.push(input); return Promise.resolve({ ok: true as const, value: GREEN }) },
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return new Promise(resolve => {
          finish = resolve as typeof finish
        })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.equal(calls.length, 1, '点击最终确认前体检一次')
    assert.equal(calls[0]?.acceptance, '验收 A')
    // 绿灯也在发车完成之前留在面板上：绿行 + 报告给的实测耗时（不在客户端重算）。
    assert.ok(query(modal, '[data-redline-preflight="done"]'))
    assert.equal(query(modal, '[data-redline-preflight-check="models.evaluator"]').getAttribute('data-level'), 'green')
    assert.ok(text(query(modal, '[data-redline-preflight-elapsed]')).includes('42'))
    assert.equal(starts.length, 1, '绿灯直接发车')
    await act(async () => {
      finish?.({ ok: true, value: { sessionId: 's', title: 't', mode: 'created', delivery: 'sent', messageId: 'm' } })
    })
    await settle(40)
    assert.equal(queryAll(m.container, '[data-redline-anchor-modal]').length, 0, '发车成功后关闭确认框')
    await m.unmount()
  })

  test('黄灯：不静默放行；按 check id 一键修补（visual 开关）后复检并发车', async () => {
    const inputs: GuardPreflightInput[] = []
    const starts: unknown[][] = []
    let round = 0
    const m = await openCard({
      preflight: (input) => {
        inputs.push(input)
        round += 1
        return Promise.resolve({ ok: true as const, value: round === 1 ? YELLOW : GREEN })
      },
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    // 视觉见证只存在于督导运行里 —— 而这个对话框恒为督导运行，黄灯能真的被一键修。
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.equal(round, 1)
    assert.equal(starts.length, 0, '黄灯不静默放行，先给人看')
    assert.ok(query(modal, '[data-redline-preflight="done"]'), '面板留在确认框里')
    assert.ok(text(query(modal, '[data-redline-preflight-elapsed]')).includes('55'), '展示实测耗时 ms')
    assert.ok(text(query(modal, '[data-redline-preflight-check="rules.visual"]')).includes('截图'))
    const fix = query<HTMLButtonElement>(modal, '[data-redline-preflight-fix="rules.visual"]')
    assert.ok(fix.getAttribute('aria-label'), '修补按钮要有无障碍名字')
    await clickAndSettle(fix)
    assert.equal(round, 2, '修补后复检')
    assert.equal(inputs[1]?.visualEnabled, true, '一键开启视觉见证')
    assert.equal(starts.length, 1, '复检干净后发车')
    await m.unmount()
  })

  test('红灯：不静默放行，显示明细并要求人工确认，确认后才发车', async () => {
    const starts: unknown[][] = []
    const m = await openCard({
      preflight: () => Promise.resolve({ ok: true as const, value: RED }),
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.equal(starts.length, 0, '红灯绝不放行')
    const row = query(modal, '[data-redline-preflight-check="models.evaluator"]')
    assert.equal(row.getAttribute('data-level'), 'red')
    assert.ok(text(row).includes('探活失败'))
    const override = query<HTMLButtonElement>(modal, '[data-redline-preflight-override]')
    assert.ok(override.getAttribute('aria-label'))
    await clickAndSettle(override)
    assert.equal(starts.length, 1, '人工确认后才发车')
    await m.unmount()
  })

  test('灰灯（跳过）如实说“已跳过”，不算通过', async () => {
    const starts: unknown[][] = []
    const m = await openCard({
      preflight: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, elapsedMs: 3, exam: GREEN_EXAM, checks: [{ id: 'tasks.scope', level: 'gray' as const, title: '任务 scope 路径', detail: '未配置，已跳过' }] },
      }),
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.equal(starts.length, 1, '灰灯不拦发车')
    await m.unmount()
  })

  test('锚点对话恒为 L2：视觉黄灯给的是真的一键开关，不是一句人工建议', async () => {
    // 反过来的同一格：L1 的「只能人工改」在这里必须不成立 —— 见证真的存在，
    // 给一个点了会开开关的按钮才是诚实的；降级成 manual 文案就是假装做不到。
    const m = await openCard({ preflight: () => Promise.resolve({ ok: true as const, value: YELLOW }) })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.ok(text(query(modal, '[data-redline-preflight-check="rules.visual"]')).includes('visual.enabled'))
    assert.equal(queryAll(modal, '[data-redline-preflight-fix="rules.visual"]').length, 1, '一键开关是真的')
    assert.equal(queryAll(modal, '[data-redline-preflight-manual="rules.visual"]').length, 0, '不降级成人工建议')
    await m.unmount()
  })

  test('迁移 L2 红灯：不静默发车，人工确认后才带着档位与 runId 发车', async () => {
    const starts: unknown[][] = []
    const m = await openCard({
      preflight: () => Promise.resolve({ ok: true as const, value: RED }),
      prepareGuard: () => Promise.resolve({
        ok: true as const,
        value: { runId: 'run-red', root: '/repo/.guard/runs/run-red', files: ['tasks.json'] },
      }),
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null } })
      },
    })
    const root = await openChildDialog(m)
    await clickAndSettle(query<HTMLInputElement>(root, '[data-redline-guard-tier="supervised"]'))
    await setArea(root, '[data-redline-child-goal]', '目标 A')
    await setArea(root, '[data-redline-child-acceptance]', '验收 A')
    await setArea(root, '[data-redline-child-discipline]', '纪律 A')
    await setArea(root, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-child-prepare]'))
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]'))
    assert.equal(starts.length, 0, '迁移路径的红灯同样不许静默放行')
    assert.ok(query(root, '[data-redline-preflight-check="models.evaluator"]'))
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-preflight-override]'))
    assert.equal(starts.length, 1)
    assert.equal((starts[0] ?? [])[6], 'supervised', '人工放行后仍然带档位')
    assert.equal((starts[0] ?? [])[7], 'run-red', 'L2 还要带台账 runId')
    await m.unmount()
  })

  test('RPC 失败：显示可读错误、不静默发车；重试成功后发车', async () => {
    const starts: unknown[][] = []
    let round = 0
    const m = await openCard({
      preflight: () => {
        round += 1
        return Promise.resolve(round === 1
          ? { ok: false as const, code: 'redline/internal', message: '模型目录不可用' }
          : { ok: true as const, value: GREEN })
      },
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.equal(starts.length, 0, '体检失败不能当绿灯')
    assert.ok(text(query(modal, '[data-redline-preflight-error]')).includes('模型目录不可用'), '错误要可读')
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-preflight-retry]'))
    assert.equal(round, 2)
    assert.equal(starts.length, 1, '重试成功后照常发车')
    await m.unmount()
  })

  test('L5 · 体检红灯：发车按钮禁用，并在按钮上方逐条列出红灯（标题 + 怎么改）', async () => {
    const RED_EXAM = examReportOfItems(REDLINE_EXAM_ITEMS.map(item => item.id === 'probes.ran'
      ? {
        id: item.id, level: 'red' as const, title: item.title,
        detail: '探针 T1（node probe.mjs）退出码 1：boom',
        fix: '把跑不过的探针修到退出码 0，或删掉这条检查',
      }
      : { id: item.id, level: 'green' as const, title: item.title, detail: '通过' } as ExamItem))
    const starts: unknown[][] = []
    const prepared: GuardPrepareInput[] = []
    const m = await openCard({
      preflight: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, elapsedMs: 9, checks: [], exam: RED_EXAM },
      }),
      prepareGuard: (input) => { prepared.push(input); return Promise.resolve({ ok: true as const, value: { runId: 'r', root: '/r', files: [] } }) },
      startAnchor: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    // 红灯 = 硬门：不 prepare、不 start，按钮自己变成 disabled。
    assert.equal(prepared.length, 0, '体检红灯绝不许 prepare')
    assert.equal(starts.length, 0, '体检红灯绝不许发车')
    assert.equal(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]').disabled, true)
    const red = query(modal, '[data-redline-exam-red="probes.ran"]')
    assert.ok(red, '红灯项必须逐条列出')
    assert.ok(text(red).includes(REDLINE_EXAM_ITEMS.find(item => item.id === 'probes.ran')?.title ?? ''), '列出标题')
    assert.ok(text(red).includes('把跑不过的探针修到退出码 0'), '列出怎么改')
    assert.equal(queryAll(modal, '[data-redline-preflight-override]').length, 0, '体检红灯没有「仍要发车」')
    await m.unmount()
  })

  test('L6 · 体检全绿：先 preflight 再 prepare，且 prepare 载荷带本轮 exam', async () => {
    const order: string[] = []
    const prepared: GuardPrepareInput[] = []
    const m = await openCard({
      preflight: () => { order.push('preflight'); return Promise.resolve({ ok: true as const, value: GREEN }) },
      prepareGuard: (input) => {
        order.push('prepare')
        prepared.push(input)
        return Promise.resolve({ ok: true as const, value: { runId: 'run-l6', root: '/r', files: ['tasks.json'] } })
      },
      startAnchor: () => {
        order.push('anchor')
        return Promise.resolve({ ok: true as const, value: { sessionId: 's', title: 't', mode: 'created' as const, delivery: 'sent' as const, messageId: 'm' } })
      },
    })
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle()
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-anchor-confirm]'))
    assert.deepEqual(order.slice(0, 3), ['preflight', 'prepare', 'anchor'], '顺序必须是先体检、再 prepare')
    assert.equal(prepared.length, 1)
    assert.equal(prepared[0]?.exam?.fingerprint, GREEN_EXAM.fingerprint, 'prepare 载荷必须带本轮体检的指纹')
    await m.unmount()
  })

  test('报告严格解析：形状不可信一律拒绝（绝不伪造绿灯）', () => {
    assert.equal(preflightReportOf({ ok: true, checks: [], elapsedMs: 1 })?.checks.length, 0)
    assert.equal(preflightReportOf({ ok: true, checks: [{ id: 'x', level: 'blue', title: 't', detail: 'd' }], elapsedMs: 1 }), null)
    assert.equal(preflightReportOf({ ok: false, checks: [], elapsedMs: 1 }), null)
    assert.equal(preflightReportOf({ ok: true, checks: 'nope', elapsedMs: 1 }), null)
    assert.equal(preflightReportOf({ ok: true, checks: [], elapsedMs: '1' }), null)
    assert.equal(preflightReportOf(null), null)
  })
})

describe('U18 · 快捷探针模板', () => {
  test('四个常用模板一键填入命令行与 args（绑定当前任务 id）', async () => {
    const m = await openCard()
    const modal = await openAnchorDialog(m)
    await setArea(modal, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    const templates = queryAll<HTMLButtonElement>(modal, '[data-redline-probe-template]')
    assert.equal(templates.length, 4, '3–5 个常用模板')
    for (const template of templates) assert.ok(template.getAttribute('aria-label'))
    await clickAndSettle(query<HTMLButtonElement>(modal, '[data-redline-probe-template="tsc"]'))
    const probes = query<HTMLTextAreaElement>(modal, '[data-redline-anchor-supervisor-probes]')
    assert.equal(probes.value, 'T1 | pnpm exec tsc --noEmit')
    const tsc = PROBE_TEMPLATES.find(template => template.id === 'tsc')
    assert.ok(tsc)
    assert.equal(probeLineOf(tsc, 'T1'), 'T1 | pnpm exec tsc --noEmit')
    assert.deepEqual(tsc.args, ['exec', 'tsc', '--noEmit'])
    await m.unmount()
  })

  test('没有任务表时模板禁用，并说明先写任务', async () => {
    const m = await openCard()
    const modal = await openAnchorDialog(m)
    const tsc = query<HTMLButtonElement>(modal, '[data-redline-probe-template="tsc"]')
    assert.equal(tsc.disabled, true)
    assert.ok(tsc.getAttribute('title')?.includes(DICT_EN['guard.probe.needTask']))
    await m.unmount()
  })
})

describe('U18 · 状态卡：分类一键修复', () => {
  test('六类中断各有固定文案', async () => {
    const categories: SupervisorBlockCategory[] = ['infra-timeout', 'infra-quota', 'evidence-gap', 'drift-detected', 'scope-violation', 'human-gate']
    for (const category of categories) {
      const m = await mount(h(SupervisorBlockRow, { category, suggestedAction: '建议', suggestedActionId: 'review', t, onAct: () => {} }))
      assert.ok(text(m.container).includes(DICT_EN['supervisor.block.' + category]), category + ' 缺少固定文案')
      await m.unmount()
    }
  })

  test('已知 suggestedActionId 各自绑定按钮并回调该 id', async () => {
    const pairs: [SupervisorBlockCategory, string][] = [
      ['infra-timeout', 'switch-evaluator'], ['infra-quota', 'switch-executor'], ['evidence-gap', 'resume'],
      ['drift-detected', 'rollback'], ['human-gate', 'review'],
    ]
    for (const [category, id] of pairs) {
      const acts: string[] = []
      const m = await mount(h(SupervisorBlockRow, { category, suggestedAction: '建议', suggestedActionId: id, t, onAct: (next) => { acts.push(String(next)) } }))
      const button = query<HTMLButtonElement>(m.container, '[data-redline-supervisor-block-action="' + id + '"]')
      await clickAndSettle(button, 0)
      assert.deepEqual(acts, [id], id + ' 要绑定成按钮')
      await m.unmount()
    }
  })

  test('未知分类/动作 id 降级为只读文案，不崩也不渲染按钮', async () => {
    const m = await mount(h(SupervisorBlockRow, {
      category: 'mystery-category' as unknown as SupervisorBlockCategory,
      suggestedAction: '未知建议',
      suggestedActionId: 'mystery-action',
      t,
      onAct: () => { throw new Error('unknown action must not be clickable') },
    }))
    assert.ok(query(m.container, '[data-redline-supervisor-block-unknown]'))
    assert.ok(text(m.container).includes('未知建议'))
    assert.equal(queryAll(m.container, '[data-redline-supervisor-block-action]').length, 0)
    await m.unmount()
  })
})

describe('U18 · 负例与红线', () => {
  test('L0 老路径不变：没有规则必填项、不体检、start 保持旧调用形状', async () => {
    const starts: unknown[][] = []
    const preflights: unknown[] = []
    const m = await openCard({
      preflight: () => { preflights.push(1); return Promise.resolve({ ok: true as const, value: GREEN }) },
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({ ok: true as const, value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null } })
      },
    })
    const root = await openChildDialog(m)
    assert.equal(queryAll(root, '[data-redline-child-goal]').length, 0, 'L0 不出现规则必填项')
    assert.equal(queryAll(root, '[data-redline-guard-missing]').length, 0)
    await clickAndSettle(query<HTMLButtonElement>(root, '[data-redline-confirm-ok]'))
    assert.equal(preflights.length, 0, 'L0 不是护栏发车，不体检')
    assert.equal(starts.length, 1)
    assert.equal((starts[0] ?? []).length, 4, 'L0（空锚点）调用形状与旧版一致：不追加档位参数')
    await m.unmount()
  })

  test('客户端零 Host runtime import（U18 改动的三个文件）', () => {
    for (const file of ['src/client/components/childCard.tsx', 'src/client/components/contextView.tsx', 'src/client/redlineChannel.ts']) {
      const body = readFileSync(join(process.cwd(), file), 'utf8')
      assert.ok(!/from\s+'[^']*\/host\//.test(body), file + ' 不许 import src/host')
      assert.ok(!/from\s+'\.\.\/\.\.\/host/.test(body), file + ' 不许 import src/host')
    }
    // 卡片必须真的把两块新 UI 接上（否则组件本身绿了、卡片还是旧样子）。
    const view = readFileSync(join(process.cwd(), 'src/client/components/contextView.tsx'), 'utf8')
    assert.ok(view.includes('h(SupervisorBlockRow'), '状态卡要渲染分类修复行')
    // 档位与台账必须真的穿过 contextView 这一跳（少传一个参数 = L2 悄悄退化成 L1）。
    assert.ok(view.includes('guardRunId'), 'contextView 的封装必须转发 guardRunId')
    assert.ok(view.includes('guardTier'), 'contextView 的封装必须转发 guardTier')
  })

  test('窄屏与深色：新增控件都有无障碍名字，样式有收窄规则且不写死颜色', async () => {
    const m = await mount(h(GuardTierPicker, { value: 'none', onChange: () => {}, t, name: 'probe' }))
    const radios = queryAll<HTMLInputElement>(m.container, '[data-redline-guard-tier]')
    assert.equal(radios.length, 3)
    for (const radio of radios) assert.ok(radio.getAttribute('aria-label'), '每个档位都要有 aria-label')
    assert.ok(query(m.container, '[role="radiogroup"]').getAttribute('aria-label'))
    await m.unmount()

    const panel = await mount(h(PreflightPanel, { status: 'done', report: YELLOW, t, onFix: () => {}, onProceed: () => {} }))
    assert.ok(query(panel.container, '[data-redline-preflight]').getAttribute('aria-label'))
    assert.ok(query(panel.container, '[data-redline-preflight-fix="rules.visual"]').getAttribute('aria-label'))
    await panel.unmount()

    const redPanel = await mount(h(PreflightPanel, { status: 'done', report: RED, t, onFix: () => {}, onProceed: () => {} }))
    assert.ok(query(redPanel.container, '[data-redline-preflight-override]').getAttribute('aria-label'), '红灯的人工确认要能被读屏器读到')
    await redPanel.unmount()

    const region: string = CHILD_CSS.slice(CHILD_CSS.indexOf('U18'))
    assert.ok(/@media\s*\(max-width:\s*420px\)/.test(region), '窄屏（≤420px）要有收窄规则')
    assert.ok(/flex-wrap:\s*wrap/.test(region), '档位/体检行要能换行，不能横向溢出')
    assert.ok(!/#(?:fff|ffffff|000|000000)\b/i.test(region), '深色主题下不许写死颜色，只用别名令牌')
    assert.ok(/var\(--dsw-alias-/.test(region), '颜色取宿主别名令牌（深浅色自适应）')
    assert.ok(ruleOf(STATS_CSS, '.redline-guard-block') !== '', '分类样式要在样式目录里定义')
  })

  test('迁移/锚定两条确认路径都不在客户端 import Host runtime', () => {
    const body = readFileSync(join(process.cwd(), 'src/client/components/childCard.tsx'), 'utf8')
    assert.ok(!body.includes("src/host"), '组件里连字符串都不该出现 host 路径')
  })

  test('换气按钮：两次确认、忙/停用不可点，中英文文案齐全', async () => {
    let clicks = 0
    const on = (): void => { clicks += 1 }
    const mounted = await mount(h(SupervisorBreatheButton, { t, armed: false, onClick: on }))
    const button = query<HTMLButtonElement>(mounted.container, '[data-redline-supervisor-breathe]')
    assert.ok(text(mounted.container).includes(DICT_EN['supervisor.breathe']))
    assert.equal(button.disabled, false)
    await click(button)
    assert.equal(clicks, 1)
    await mounted.update(h(SupervisorBreatheButton, { t, armed: true, onClick: on }))
    assert.ok(text(mounted.container).includes(DICT_EN['supervisor.breatheArmed']), '第二次点击前要变成确认文案')
    await mounted.unmount()

    const busy = await mount(h(SupervisorBreatheButton, { t, armed: false, busy: true }))
    assert.equal(query<HTMLButtonElement>(busy.container, '[data-redline-supervisor-breathe]').disabled, true)
    await busy.unmount()
    const stopped = await mount(h(SupervisorBreatheButton, { t, armed: false, disabled: true }))
    assert.equal(query<HTMLButtonElement>(stopped.container, '[data-redline-supervisor-breathe]').disabled, true)
    await stopped.unmount()

    // The two dictionaries document one product: both languages must carry the
    // handoff copy, and it must say the run/worktree survive.
    assert.ok((DICT_ZH['supervisor.breathe'] ?? '').includes('换气'))
    assert.match(DICT_ZH['supervisor.breatheArmed'] ?? '', /runId/)
    assert.match(DICT_ZH['supervisor.breatheArmed'] ?? '', /工作树/)
    assert.match(DICT_EN['supervisor.breatheArmed'] ?? '', /same run/)
    assert.equal(DICT_ZH['supervisor.breatheFailed'], '换气失败')
  })

  test('换气入口只在可交接的运行上出现：L1/失败/阻塞/工作树缺失都不给按钮', () => {
    const running = { status: 'active' as const, phase: 'running' as const }
    assert.equal(canBreatheSupervisor(running, false), true)
    assert.equal(canBreatheSupervisor(running, true), false, 'L1 has no runId to hand over')
    assert.equal(canBreatheSupervisor({ ...running, phase: 'setup-failed' }, false), false)
    assert.equal(canBreatheSupervisor({ ...running, blockedReason: '评估器不可用' }, false), false)
    assert.equal(canBreatheSupervisor({ ...running, worktreeMissing: true }, false), false)
    assert.equal(canBreatheSupervisor({ ...running, status: 'completed' }, false), false)
    assert.equal(canBreatheSupervisor({ ...running, status: 'blocked' }, false), false)
  })
})

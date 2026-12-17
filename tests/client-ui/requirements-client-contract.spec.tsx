// N5 · 客户端交互契约（`docs/23` §4.6）—— 只从需求判定表出发。
//
// 这份文件**不参考实现**定预期值。每个格子先按判定表写出「可观测期望」，
// 再设计输入/状态，最后才看实现能不能过：
//
//   N5.1 工作树选项：L0 可选（服务可用才渲染，缺服务禁用并说明）、L2 恒有，L1 已从界面移除
//   N5.2 文案随 `guard.repo.worktreeServiceAvailable` 切换
//   N5.3 基础分支下拉来自 `repo.localBranches`、默认当前分支、当前分支不回传
//   N5.4 无服务时锚点（L2）仍可选（L1 那层“禁用承诺”随 L1 一起消失）
//   N5.5 合并区准入：completed + worktreeBranch + 非 L1 + 非 worktreeMissing → 渲染
//   N5.6 未点确认绝不 apply；取消零写、不残留
//   N5.7 迟到回答不跨会话落地（预览 / 复制 / 合并；切会话与卸载）
//   N5.8 worktreeMissing → 只读提示存在，合并区与回滚按钮都不存在
//   N5.9 L1 只显示分支徽标，绝不渲染合并区，也不出现 L2 的「继续运行」
//
// 每个「应拒绝」的格子都同时有一条「应放行」的正例：否则「永远不渲染」
// 也能全绿，测试就失去了判别力。

import { act, createElement as h, type ReactElement } from 'react'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { makeChildCard, type ChildCardProps } from '../../src/client/components/childCard'
import {
  makeContextView,
  WorktreeMergeArea,
  type WorktreeMergeSummary,
} from '../../src/client/components/contextView'
import { createContextSettings } from '../../src/client/settings'
import { DICT_EN } from '../../src/client/i18n'
import type {
  GuardPrepareInput,
  MergePreviewSnapshot,
  MergePreviewValue,
  RepoFacts,
} from '../../src/client/redlineChannel'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { asClientCtx, TestClientCtx } from '../client/helpers/harness'
import { makeKit, mount, query, queryAll, text, until, type Mounted } from '../client/helpers/kit'

const kit = makeKit()
const Card = makeChildCard(kit)

// ── 对话框夹具（真实 props 形状，假数据）──────────────────────────────────────

const PLAN = {
  items: [{ label: '从哪儿开始', text: '从最后聊完的那一轮开始。' }],
  carriedSeqs: [1], excludedSeqs: [], draftRevision: 'd1-n5', prompt: '任务 A',
  metrics: { bytes: 10, lines: 1, edits: 1 }, refusal: null,
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

const ANCHOR_PLAN = {
  snapshot: '目标：目标 A\n\n验收：验收 A\n\n纪律：纪律 A',
  snapshotFingerprint: 'sf-n5', requestFingerprint: 'rf-n5', title: '目标 A', workspaceId: 'workspace',
  cwd: '/repo',
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

const MODELS = [{ provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'A', efforts: [] }]

function propsOf(over: Partial<ChildCardProps> = {}): ChildCardProps {
  return {
    sessionId: 'session-n5',
    rows: [],
    live: true,
    turnOpen: false,
    carriedCount: 0,
    models: MODELS,
    plan: () => Promise.resolve({ ok: true as const, value: PLAN }),
    start: () => Promise.resolve({
      ok: true as const,
      value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null },
    }),
    planAnchor: () => Promise.resolve({ ok: true as const, value: ANCHOR_PLAN }),
    prepareGuard: () => Promise.resolve({
      ok: true as const,
      value: { runId: 'run-n5', root: '/repo/.guard/runs/run-n5', files: ['tasks.json'] },
    }),
    startAnchor: () => Promise.resolve({
      ok: true as const,
      value: {
        sessionId: 'session-anchor-n5', title: '目标 A', mode: 'created' as const,
        delivery: 'sent' as const, messageId: 'm1',
      },
    }),
    openSession: () => {},
    ...over,
  } as unknown as ChildCardProps
}

async function settle(ms = 40): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
}

async function click(el: Element | undefined | null, ms = 40): Promise<void> {
  assert.ok(el !== undefined && el !== null, '要点击的元素不存在')
  await act(async () => { (el as HTMLElement).click() })
  await settle(ms)
}

function byTestId<T extends Element = HTMLElement>(root: ParentNode, id: string): T | null {
  return root.querySelector<T>(`[data-testid="${id}"]`)
}

function allByTestId<T extends Element = HTMLElement>(root: ParentNode, id: string): T[] {
  return [...root.querySelectorAll<T>(`[data-testid="${id}"]`)]
}

async function setArea(root: ParentNode, selector: string, value: string): Promise<void> {
  const area = query<HTMLTextAreaElement>(root, selector)
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(area, value)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function openCard(over: Partial<ChildCardProps> = {}): Promise<Mounted> {
  return await mount(h(Card, propsOf(over)))
}

async function openAnchorDialog(m: Mounted): Promise<HTMLElement> {
  await click(query<HTMLButtonElement>(m.container, '[data-redline-anchor-open]'), 30)
  return query<HTMLElement>(m.container, '[data-redline-anchor-modal]')
}

async function openChildDialog(m: Mounted): Promise<HTMLElement> {
  await click(query<HTMLButtonElement>(m.container, '[data-redline-spawn]'), 30)
  return query<HTMLElement>(m.container, '[data-redline-confirm]')
}

/**
 * 带规则对话（L2）在 git 仓库里**默认**就勾好工作树，所以这里不再点击（点一下等于取消），
 * 只确认它已经勾上并等仓库读数落定。
 */
async function tickWorktree(dialog: ParentNode): Promise<HTMLInputElement> {
  await settle(60)
  const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
  assert.equal(box.checked, true, 'L2 默认勾好工作树')
  return box
}

// ── N5.1 / N5.2 / N5.3 / N5.4 的仓库读数 ─────────────────────────────────────

/** DSN 原生服务可用：`worktreeServiceAvailable: true` + 两个本地分支。 */
const REPO_DSH: RepoFacts = {
  isGit: true,
  branch: 'dev',
  defaultBranch: 'main',
  localBranches: ['main', 'dev'],
  worktreeServiceAvailable: true,
}

/** 只有插件的 `.guard/worktrees` 兼容模式（服务不可用）。 */
const REPO_COMPAT: RepoFacts = {
  isGit: true,
  branch: 'dev',
  defaultBranch: 'main',
  localBranches: ['main', 'dev'],
  worktreeServiceAvailable: false,
}

describe('N5.1 · 工作树选项：L0 可选、L2 恒有（L1 已从界面移除）', () => {
  test('N5.1a 带规则对话（L2）必须渲染工作树行', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(80)
    const row = byTestId(dialog, 'anchor-worktree-row')
    assert.ok(row !== null, 'L2 必须显示工作树勾选行')
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.checked, true, 'L2 在 git 仓库里默认勾上隔离检出')
    await click(box)
    assert.equal(box.checked, false, 'L2 的工作树行必须真的可切换（不是装饰）')
    await click(box)
    assert.equal(box.checked, true, '再点一次能回来（不是单向锁死）')
    await m.unmount()
  })

  test('N5.1b 工作树行只有一份控件，且与基础分支选择器一起出现', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(80)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, '只有一份控件')
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.checked, true, '默认勾上工作树')
    assert.ok(byTestId(dialog, 'anchor-worktree-base') !== null, '勾选后出现基础分支选择器')
    await click(box)
    assert.equal(box.checked, false, '取消后这一行仍然在（只收起选择器）')
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, '取消不复制/不销毁第二份')
    await m.unmount()
  })

  test('N5.1c L0（迁移弹窗默认纯净新会话）在服务可用时渲染**可选**的 DSH 工作树行，默认不勾', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openChildDialog(m)
    await settle(60)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, 'L0 必须渲染工作树行（T4-C6）')
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, false, '服务可用时 L0 的开关真的可用')
    assert.equal(box.checked, false, 'L0 是可选：默认原地跑')

    // 负例（否则「永远禁用/永远渲染」也能过）：L0 + 服务不可用 → 禁用并说明原因。
    const noService = await openCard({
      readRepo: () => Promise.resolve({ ok: true, value: REPO_COMPAT }),
    })
    const compatDialog = await openChildDialog(noService)
    await settle(60)
    const compatBox = query<HTMLInputElement>(compatDialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(compatBox.disabled, true, 'L0 没有兼容回落，缺服务必须禁用')
    const reason = byTestId(compatDialog, 'anchor-worktree-disabled')
    assert.ok(reason !== null, '禁用必须说明原因')
    assert.ok(text(reason).includes('DSH'), '原因要点名缺的是 DSH 工作树服务：' + text(reason))
    assert.ok(compatDialog.querySelector('[data-redline-anchor-worktree-base]') === null, '禁用时不许给基础分支')
    await noService.unmount()

    // 正例（否则「永远不渲染」也能过这一格）：迁移弹窗的 L2 必须渲染同一行。
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, '迁移 L2 是这一格里真正的放行正例')
    await m.unmount()
  })

  test('N5.1d 迁移弹窗不再提供 L1：既没有那一档，也就没有「迁移 L1 + 工作树」这一格', async () => {
    // 判定表原本要证明「迁移 L1 不许渲染工作树行」。L1 从界面移除后这一格**不可达**，
    // 但判据不能跟着消失：只要迁移弹窗又把 L1 放回来，这条就红。
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openChildDialog(m)
    assert.equal(
      queryAll(dialog, '[data-redline-guard-tier="side-eval"]').length,
      0,
      '迁移弹窗不再渲染 L1 档位',
    )
    // L0/L2 各自只有一份控件：档位切换不许叠成两行（否则"哪一份生效"就说不清）。
    await settle(60)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, '默认档位 L0 只渲染一份')
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, '切到 L2 仍然只有一份')
    await m.unmount()
  })
})

describe('N5.2 · 文案随 worktreeServiceAvailable 切换', () => {
  test('N5.2a 服务可用：文案写明 DSH 工作树 / .agents/worktrees', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(60)
    const row = byTestId(dialog, 'anchor-worktree-row')
    assert.ok(row !== null)
    const body = text(row)
    assert.ok(
      body.includes('DSH') || body.includes('.agents/worktrees'),
      '服务可用时文案必须指向 DSH 原生工作树池：' + body,
    )
    assert.ok(!body.includes('.guard/worktrees'), '服务可用时不许出现兼容模式目录：' + body)
    await m.unmount()
  })

  test('N5.2b 服务不可用：文案写明兼容模式 .guard/worktrees', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_COMPAT }) })
    const dialog = await openAnchorDialog(m)
    await settle(60)
    const row = byTestId(dialog, 'anchor-worktree-row')
    assert.ok(row !== null)
    const body = text(row)
    assert.ok(body.includes('.guard/worktrees'), '服务不可用时文案必须写明 .guard/worktrees：' + body)
    assert.ok(!body.includes('.agents/worktrees'), '不许把兼容模式说成共享池：' + body)
    await m.unmount()
  })

  test('N5.2c 同一个控件在迁移弹窗 L2 也按同一读数切换', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_COMPAT }) })
    const dialog = await openChildDialog(m)
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    await settle(60)
    const row = byTestId(dialog, 'anchor-worktree-row')
    assert.ok(row !== null, '迁移 L2 要渲染工作树行')
    assert.ok(text(row).includes('.guard/worktrees'), text(row))
    await m.unmount()
  })
})

describe('N5.3 · 基础分支下拉与 worktreeFrom 回传', () => {
  test('N5.3a 选项集合 = repo.localBranches，默认值 = repo.branch', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(60)
    await tickWorktree(dialog)
    const picker = byTestId<HTMLSelectElement>(dialog, 'anchor-worktree-from')
    assert.ok(picker !== null, '勾选后必须出现基础分支选择器')
    assert.deepEqual(
      [...picker.querySelectorAll('option')].map(option => option.value),
      ['main', 'dev'],
      '选项必须就是 localBranches（不发明分支、不漏分支）',
    )
    assert.equal(picker.value, 'dev', '默认值必须是当前分支 repo.branch')
    await m.unmount()
  })

  test('N5.3b 选中当前分支时不回传 worktreeFrom（发车/台账两条宿主 body）', async () => {
    const anchors: unknown[][] = []
    const prepares: GuardPrepareInput[] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }),
      prepareGuard: (input) => {
        prepares.push(input)
        return Promise.resolve({
          ok: true as const,
          value: { runId: 'run-n5', root: '/repo/.guard/runs/run-n5', files: ['tasks.json'] },
        })
      },
      startAnchor: (...args: unknown[]) => {
        anchors.push(args)
        return Promise.resolve({
          ok: true as const,
          value: {
            sessionId: 'session-anchor-n5', title: '目标 A', mode: 'created' as const,
            delivery: 'sent' as const, messageId: 'm1',
          },
        })
      },
    })
    const dialog = await openAnchorDialog(m)
    await setArea(dialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(dialog, '[data-redline-anchor-acceptance]', '验收 A')
    await settle(320)

    // L2：台账 + 预检 + 发车三条 body 都必须没有 worktreeFrom。
    await setArea(dialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.checked, true, 'L2 默认勾上工作树，默认基础分支就是当前分支')
    await click(query<HTMLButtonElement>(dialog, '[data-redline-anchor-confirm]'), 120)

    assert.ok(anchors.length === 1, '发车必须恰好一次')
    assert.ok(prepares.length >= 1, 'L2 发车前必须准备台账（否则台账 body 的断言是空转）')
    const body = anchors[0]?.[1] as Record<string, unknown>
    assert.equal(body.worktree, true, '勾了工作树就要真的发 worktree:true')
    assert.equal(
      Object.prototype.hasOwnProperty.call(body, 'worktreeFrom'),
      false,
      '选中当前分支时 body 里不许有 worktreeFrom（宿主默认当前分支）',
    )
    for (const input of prepares) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(input, 'worktreeFrom'),
        false,
        '台账 body 同样不许带当前分支：' + JSON.stringify(input),
      )
    }
    await m.unmount()
  })

  test('N5.3c 显式改成别的分支时必须回传 worktreeFrom（否则「永不发送」也能过）', async () => {
    const anchors: unknown[][] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }),
      startAnchor: (...args: unknown[]) => {
        anchors.push(args)
        return Promise.resolve({
          ok: true as const,
          value: {
            sessionId: 'session-anchor-n5', title: '目标 A', mode: 'created' as const,
            delivery: 'sent' as const, messageId: 'm1',
          },
        })
      },
    })
    const dialog = await openAnchorDialog(m)
    await setArea(dialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(dialog, '[data-redline-anchor-acceptance]', '验收 A')
    await setArea(dialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    await tickWorktree(dialog)
    const picker = query<HTMLSelectElement>(dialog, '[data-testid="anchor-worktree-from"]')
    await act(async () => {
      picker.value = 'main'
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle(320)
    await click(query<HTMLButtonElement>(dialog, '[data-redline-anchor-confirm]'), 120)
    assert.equal(anchors.length, 1)
    const body = anchors[0]?.[1] as Record<string, unknown>
    assert.equal(body.worktree, true)
    assert.equal(body.worktreeFrom, 'main', '显式改基础分支后必须发 worktreeFrom')
    await m.unmount()
  })

  test('N5.3c2 迁移弹窗 L2 选 main → prepareGuard 带 worktreeFrom:main（§4.6-1 迁移链路）', async () => {
    // 迁移链路的基础分支有两个出口：台账（`guard.prepare`）和发车（`carrier.start`）。
    // 只测创建弹窗时，「迁移链路上永远不发 worktreeFrom」会全绿 —— 而迁移 L2 的台账
    // 恰恰是靠这个字段决定检出从哪条分支开。
    const prepares: GuardPrepareInput[] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }),
      prepareGuard: (input) => {
        prepares.push(input)
        return Promise.resolve({
          ok: true as const,
          value: { runId: 'run-n5', root: '/repo/.guard/runs/run-n5', files: ['tasks.json'] },
        })
      },
    })
    const dialog = await openChildDialog(m)
    await settle(60)
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    await settle(60)
    await setArea(dialog, '[data-redline-child-goal]', '目标 A')
    await setArea(dialog, '[data-redline-child-acceptance]', '验收 A')
    await setArea(dialog, '[data-redline-child-discipline]', '纪律 A')
    await setArea(dialog, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在 | src/**')
    await settle(60)

    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    // 迁移 L2 不默认勾工作树：人必须显式选择（默认值本身也是需求的一部分）。
    assert.equal(box.checked, false, '迁移弹窗默认不勾工作树')
    await click(box, 40)
    await settle(60)
    const picker = byTestId<HTMLSelectElement>(dialog, 'anchor-worktree-from')
    assert.ok(picker !== null, '勾上之后必须有基础分支选择器')
    assert.equal(picker!.value, 'dev', '默认值仍是当前分支')
    await act(async () => {
      picker!.value = 'main'
      picker!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle(60)

    await click(query<HTMLButtonElement>(dialog, '[data-redline-child-prepare]'), 120)
    assert.ok(prepares.length >= 1, '迁移 L2 必须先准备台账')
    const last = prepares.at(-1)!
    assert.equal(last.worktree, true, '勾了就真的要求台账建工作树')
    assert.equal(last.worktreeFrom, 'main', '显式选 main 必须进台账 body：' + JSON.stringify(last))
    assert.equal(last.worktreeMode, 'dsh', '服务可用时台账模式由服务探测决定')
    await m.unmount()
  })
})

describe('N5.4 · 无服务时锚点（L2）仍可选：兼容模式是真的', () => {
  test('N5.4a L2 + service:false → 复选框可用且**没有**禁用说明', async () => {
    // 旧判定表的这一格是「L1 不许承诺工作树」。L1 下线后承诺的主体变成 L2：它的
    // `.guard/worktrees` 兼容布局真的能建，所以这里既不能禁用，也不许留一条假说明。
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_COMPAT }) })
    const dialog = await openAnchorDialog(m)
    await settle(80)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, false, 'L2 没有原生服务时必须走兼容布局，而不是禁用')
    assert.ok(byTestId(dialog, 'anchor-worktree-disabled') === null, '可用时不许留禁用说明')
    await m.unmount()
  })

  test('N5.4b 同一读数下工作树开关双向可切换（不是单向锁死）', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_COMPAT }) })
    const dialog = await openAnchorDialog(m)
    await settle(80)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    const initial = box.checked
    await click(box)
    assert.equal(box.checked, !initial, '工作树开关必须真的可切换')
    await click(box)
    assert.equal(box.checked, initial, '再点一次回到原值（不是单向锁死）')
    await m.unmount()
  })

  test('N5.4c 正例：服务可用时开关同样可用（否则「永远禁用」也能过 N5.4a）', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true, value: REPO_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(80)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, false, '有服务时必须能选')
    assert.ok(byTestId(dialog, 'anchor-worktree-disabled') === null, '有服务时不留禁用说明')
    await m.unmount()
  })
})

// ── N5.5 ~ N5.9：完工合并区与状态卡 ─────────────────────────────────────────

function summaryOf(over: Record<string, unknown> = {}): WorktreeMergeSummary {
  return {
    runId: 'run-n5',
    status: 'completed',
    guardTier: 'supervised',
    worktreeMode: 'dsh',
    worktreeBranch: 'guard/run-n5',
    mergeTargets: [{ branch: 'dev' }, { branch: 'main', checkedOutAt: '/repo/main' }],
    ...over,
  } as unknown as WorktreeMergeSummary
}

function previewOf(over: Partial<MergePreviewValue> = {}): MergePreviewValue {
  return {
    canMerge: true,
    reasonCode: 'ready',
    runId: 'run-n5',
    sourceBranch: 'guard/run-n5',
    sourceHeadSha: 'abc1234def5678',
    targetBranch: 'dev',
    targetHeadSha: '9876543fedcba',
    aheadCount: 3,
    targetWorktreePath: '/repo/dev',
    conflictFiles: [],
    dirtyFiles: [],
    mergeToken: 'tok-n5',
    commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-n5',
    ...over,
  }
}

function previewSnapshot(sessionId: string, over: Partial<MergePreviewValue> = {}): MergePreviewSnapshot {
  return { sessionId, preview: previewOf(over) }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface MergeStubs {
  readonly previews: { sessionId: string; input: { runId: string; targetBranch: string } }[]
  readonly applies: { sessionId: string; input: { runId: string; targetBranch: string; mergeToken: string } }[]
  readonly refreshes: number
  readonly props: {
    readonly previewMerge: (sessionId: string, input: { runId: string; targetBranch: string }) => Promise<never>
    readonly applyMerge: (sessionId: string, input: { runId: string; targetBranch: string; mergeToken: string }) => Promise<never>
    readonly cleanup: (sessionId: string, input: { runId: string; force?: boolean }) => Promise<never>
    readonly onRefresh: () => void
  }
}

function mergeHarness(options: {
  readonly preview?: (sessionId: string, input: { runId: string; targetBranch: string }) => Promise<unknown>
  readonly apply?: (sessionId: string, input: { runId: string; targetBranch: string; mergeToken: string }) => Promise<unknown>
} = {}): MergeStubs {
  const stubs = {
    previews: [] as MergeStubs['previews'],
    applies: [] as MergeStubs['applies'],
    refreshes: 0,
  }
  return {
    get previews() { return stubs.previews },
    get applies() { return stubs.applies },
    get refreshes() { return stubs.refreshes },
    props: {
      previewMerge: ((sessionId: string, input: { runId: string; targetBranch: string }) => {
        stubs.previews.push({ sessionId, input })
        const answer = options.preview?.(sessionId, input)
          ?? Promise.resolve({ ok: true as const, value: previewSnapshot(sessionId) })
        return answer as Promise<never>
      }) as never,
      applyMerge: ((sessionId: string, input: { runId: string; targetBranch: string; mergeToken: string }) => {
        stubs.applies.push({ sessionId, input })
        const answer = options.apply?.(sessionId, input)
          ?? Promise.resolve({
            ok: true as const,
            value: {
              sessionId,
              applied: {
                mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-n5', targetBranch: 'dev',
                preview: previewOf(),
              },
            },
          })
        return answer as Promise<never>
      }) as never,
      cleanup: ((() => Promise.resolve({ ok: true as const, value: { alreadyClean: false } })) as never),
      onRefresh: () => { stubs.refreshes += 1 },
    },
  }
}

function mergeAreaElement(
  sessionId: string,
  summary: WorktreeMergeSummary,
  stubs: MergeStubs,
): ReactElement {
  return h(WorktreeMergeArea, {
    sessionId,
    summary,
    t: kit.t,
    previewMerge: stubs.props.previewMerge,
    applyMerge: stubs.props.applyMerge,
    cleanup: stubs.props.cleanup,
    onRefresh: stubs.props.onRefresh,
  })
}

async function mountMergeArea(
  summary: WorktreeMergeSummary,
  stubs: MergeStubs,
  sessionId = 'session-merge',
): Promise<Mounted> {
  return await mount(mergeAreaElement(sessionId, summary, stubs))
}

function targetButton(root: ParentNode, branch: string): HTMLElement | null {
  return byTestId(root, `merge-target-${branch}`)
}

function confirmButton(root: ParentNode): HTMLButtonElement | null {
  return byTestId<HTMLButtonElement>(root, 'merge-confirm')
}

describe('N5.5 · 合并区准入', () => {
  test('N5.5a completed + worktreeBranch + 非 L1 + 非缺失 → 渲染（判定表最小集合）', async () => {
    const stubs = mergeHarness()
    // 判定表列出的四个条件，别的字段一概不给：多出来的隐含条件不算「需求」。
    const minimal = {
      runId: 'run-n5-min',
      status: 'completed',
      guardTier: 'supervised',
      worktreeBranch: 'guard/run-n5-min',
    } as unknown as WorktreeMergeSummary
    const m = await mountMergeArea(minimal, stubs)
    assert.ok(byTestId(m.container, 'merge-section') !== null, '满足判定表的四个条件就必须渲染合并区')
    await m.unmount()
  })

  test('N5.5b 同一字段的实际宿主形状（带 worktreeMode/mergeTargets）→ 渲染（正例）', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    assert.ok(byTestId(m.container, 'merge-section') !== null, '完工 L2 必须渲染合并区')
    assert.ok(targetButton(m.container, 'dev') !== null)
    assert.ok(targetButton(m.container, 'main') !== null)
    await m.unmount()
  })

  test('N5.5c 未完成（status != completed）→ 不渲染', async () => {
    for (const status of ['active', 'blocked', 'paused'] as const) {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf({ status }), stubs)
      assert.ok(byTestId(m.container, 'merge-section') === null, `status=${status} 不许给合并入口`)
      assert.equal(queryAll(m.container, 'button').length, 0)
      await m.unmount()
    }
  })

  test('N5.5d L1（side-eval）→ 不渲染（即使完工且有分支）', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf({ guardTier: 'side-eval' }), stubs)
    assert.ok(byTestId(m.container, 'merge-section') === null, 'L1 不许渲染合并区')
    await m.unmount()
  })

  test('N5.5e worktreeMissing:true → 不渲染', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf({ worktreeMissing: true }), stubs)
    assert.ok(byTestId(m.container, 'merge-section') === null, '工作树不在时不许给合并入口')
    await m.unmount()
  })

  test('N5.5f worktreeBranch 缺失 → 不渲染（判定表把 worktreeBranch 列为准入条件）', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf({ worktreeBranch: undefined }), stubs)
    assert.ok(byTestId(m.container, 'merge-section') === null, '没有源分支就没有可合并的东西')
    assert.equal(queryAll(m.container, 'button').length, 0)
    await m.unmount()
  })

  test('N5.5g worktreeBranch 是空串 → 不渲染（空串不是分支）', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf({ worktreeBranch: '' }), stubs)
    assert.ok(byTestId(m.container, 'merge-section') === null, '空串不能被当成「有分支」')
    assert.equal(queryAll(m.container, 'button').length, 0)
    await m.unmount()
  })

  test('N5.5h guardTier:none（L0）→ 不渲染（非 L1 条件不等于「除 L1 以外都渲染」）', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf({ guardTier: 'none' }), stubs)
    assert.ok(byTestId(m.container, 'merge-section') === null, 'L0 没有 run，就没有合并上下文')
    assert.equal(queryAll(m.container, 'button').length, 0)
    await m.unmount()
  })
})

describe('N5.6 · 未点确认绝不 apply；取消零写', () => {
  test('N5.6a 点目标分支只 preview 一次、apply 零次', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1, '点目标分支 → 只读预览恰好一次')
    assert.deepEqual(stubs.previews[0], {
      sessionId: 'session-merge',
      input: { runId: 'run-n5', targetBranch: 'dev' },
    })
    assert.equal(stubs.applies.length, 0, '没点二次确认时 apply 必须为 0')
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, '预览后出现显式确认弹窗')
    await m.unmount()
  })

  test('N5.6b 点「取消」→ apply 仍 0、不重新预览、预览与报错都不残留', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1)
    await click(byTestId(m.container, 'merge-cancel'), 40)
    assert.equal(stubs.applies.length, 0, '取消 = 零写入')
    assert.equal(stubs.previews.length, 1, '取消不重新预览')
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, '取消关闭弹窗')
    assert.ok(byTestId(m.container, 'merge-section-error') === null, '取消后不留报错')
    assert.ok(byTestId(m.container, 'merge-section-note') === null, '取消后不留提示')
    assert.ok(byTestId(m.container, 'merge-apply-error') === null)
    assert.ok(byTestId(m.container, 'merge-applied-badge') === null)
    await m.unmount()
  })

  test('N5.6c canMerge:false（冲突）→ 确认按钮禁用、冲突文件逐条渲染、声明仍在、apply 0 次', async () => {
    // `docs/23` §4.6-2 第 2 条：仅当 `canMerge === true` 才启用「确认本地合并」，
    // 冲突时要**逐条**列出文件。只测 canMerge:true 时，一个「永远可点」的实现全绿。
    const stubs = mergeHarness({
      preview: sessionId => Promise.resolve({
        ok: true as const,
        value: {
          sessionId,
          preview: previewOf({ canMerge: false, reasonCode: 'conflict', conflictFiles: ['f.txt'] }),
        },
      }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1, '点目标分支仍只读预览一次')

    const confirm = confirmButton(m.container)
    assert.ok(confirm !== null, '拒绝态也要给出确认弹窗（人必须看见原因）')
    assert.equal(confirm.disabled, true, 'canMerge:false 时「确认本地合并」必须禁用')

    const files = byTestId(m.container, 'merge-conflict-files')
    assert.ok(files !== null, '冲突必须逐条列出文件')
    const items = [...m.container.querySelectorAll<HTMLElement>('[data-redline-merge-conflict]')].map(node => text(node))
    assert.deepEqual(items, ['f.txt'], '冲突文件必须逐个渲染，而不是一句「有冲突」')
    assert.ok(byTestId(m.container, 'merge-declaration') !== null, '合并声明在任何状态下都必须可见')
    // 状态行自己也要说清 reason（否则人只看到红灯不知道是冲突还是脏树）。
    const status = byTestId(m.container, 'merge-status')
    assert.ok(status !== null)
    assert.equal(status?.getAttribute('data-merge-reason'), 'conflict')

    // 禁用的按钮点不动：仍然零写入。
    await click(confirm, 40)
    assert.equal(stubs.applies.length, 0, '被禁用的确认按钮绝不许触发 apply')
    await m.unmount()
  })

  test('N5.6d 点确认 → applyMerge 实参精确为 {runId,targetBranch,mergeToken}（不含 confirm）', async () => {
    // 断言强度：只数「调用了一次」时，一个多塞了 `confirm`、或把 `targetBranch` 写成
    // 别的东西的实现也能过。确认词是宿主固定常量，客户端不许自称「已确认」。
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    await click(confirmButton(m.container), 60)
    assert.equal(stubs.applies.length, 1, '确认后恰好一次 apply')
    assert.equal(stubs.applies[0]!.sessionId, 'session-merge')
    assert.deepEqual(
      Object.keys(stubs.applies[0]!.input).sort(),
      ['mergeToken', 'runId', 'targetBranch'],
      'body 只许有三个字段：' + JSON.stringify(stubs.applies[0]!.input),
    )
    assert.deepEqual(stubs.applies[0]!.input, {
      runId: 'run-n5',
      targetBranch: 'dev',
      mergeToken: 'tok-n5',
    })
    await m.unmount()
  })
})

describe('N5.7 · 迟到回答不跨会话落地', () => {
  test('N5.7a 预览在途时切会话：新会话零报错，B 的弹窗不受 A 的影响', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({
      preview: sessionId => (sessionId === 'session-a'
        ? pending.promise as never
        : Promise.resolve({
          ok: true as const,
          value: previewSnapshot(sessionId, {
            commandPreview: 'git -C "/repo/b" merge --no-ff guard/run-b',
            targetWorktreePath: '/repo/b',
          }),
        })),
    })
    const m = await mountMergeArea(summaryOf(), stubs, 'session-a')
    await click(targetButton(m.container, 'dev'), 30)
    assert.ok(byTestId(m.container, 'merge-previewing') !== null, 'A 的预览真的在途')

    await m.update(mergeAreaElement('session-b', summaryOf(), stubs))
    await settle(20)
    await click(targetButton(m.container, 'dev'), 30)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'B 自己的预览照常开弹窗')

    await act(async () => { pending.resolve({ ok: true as const, value: previewSnapshot('session-a') }) })
    await settle(20)
    assert.ok(byTestId(m.container, 'merge-section-error') === null, 'A 的迟到成功不许变成 B 的报错')
    const dialog = byTestId(m.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null, 'A 的迟到快照不许关掉 B 的弹窗')
    assert.ok(text(dialog as HTMLElement).includes('/repo/b'), 'B 的弹窗仍是 B 的数据')
    await m.unmount()
  })

  test('N5.7b 复制在途时切会话：新会话零剪贴板回执、零降级文本', async () => {
    const writes: string[] = []
    const gates: Deferred<void>[] = []
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText(value: string): Promise<void> {
          writes.push(value)
          const gate = deferred<void>()
          gates.push(gate)
          return gate.promise
        },
      },
    })
    try {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf(), stubs, 'session-a')
      await click(byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only'), 30)
      assert.equal(gates.length, 1, 'A 真的把命令交给剪贴板')

      await m.update(mergeAreaElement('session-b', summaryOf(), stubs))
      await settle(20)
      await act(async () => { gates[0]?.resolve() })
      await settle(30)
      assert.ok(byTestId(m.container, 'merge-copied') === null, 'A 的「已复制」不许长到 B 的卡上')
      assert.ok(byTestId(m.container, 'merge-command-selectable') === null, 'A 的降级文本不许长到 B 的卡上')
      assert.ok(byTestId(m.container, 'merge-section-note') === null)
      await m.unmount()
    } finally {
      Reflect.deleteProperty(window.navigator, 'clipboard')
    }
  })

  test('N5.7c 合并在途时切会话：新的合并按钮不被锁死，零「已合并」徽标', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({ apply: () => pending.promise as never })
    const m = await mountMergeArea(summaryOf(), stubs, 'session-a')
    await click(targetButton(m.container, 'dev'), 30)
    await click(confirmButton(m.container), 30)
    assert.equal(stubs.applies.length, 1, 'A 的 apply 真的在途')

    await m.update(mergeAreaElement('session-b', summaryOf(), stubs))
    await settle(20)
    const next = targetButton(m.container, 'dev') as HTMLButtonElement | null
    assert.ok(next !== null)
    assert.equal(next.disabled, false, 'B 的合并按钮不许被 A 的在途请求锁死')

    await act(async () => {
      pending.resolve({
        ok: true as const,
        value: {
          sessionId: 'session-a',
          applied: {
            mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-n5', targetBranch: 'dev',
            preview: previewOf(),
          },
        },
      })
    })
    await settle(20)
    assert.ok(byTestId(m.container, 'merge-applied-badge') === null, 'A 的「已合并」不许挂到 B 的卡上')
    await m.unmount()
  })

  test('N5.7d 预览在途时卸载组件：回答到达后零剪贴板写入、零报错', async () => {
    const writes: string[] = []
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { writes.push(value) } },
    })
    try {
      const pending = deferred<unknown>()
      const stubs = mergeHarness({ preview: () => pending.promise as never })
      const m = await mountMergeArea(summaryOf(), stubs)
      await click(byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only'), 30)
      assert.equal(writes.length, 0, '预览还没回包，剪贴板一次都没被写')
      await m.unmount()
      await act(async () => {
        pending.resolve({
          ok: true as const,
          value: previewSnapshot('session-merge', {
            commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-n5',
          }),
        })
      })
      await settle(30)
      assert.deepEqual(writes, [], '组件已卸载：这条回答连剪贴板都不许碰')
    } finally {
      Reflect.deleteProperty(window.navigator, 'clipboard')
    }
  })
})

// ── 状态卡（N5.8 / N5.9 需要「回滚」「继续运行」按钮的真实宿主）──────────────

/** Route the plugin channel by op; `guard.supervisor` answers the given summary. */
function stubSupervisor(
  summary: Record<string, unknown>,
  onCall?: (body: Record<string, unknown>) => Record<string, unknown> | undefined,
): void {
  vi.stubGlobal('fetch', (url: unknown, init?: { body?: unknown }) => {
    if (!String(url).includes(REDLINE_CHANNEL_ROUTE)) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response)
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const custom = onCall?.(body)
    if (custom !== undefined) {
      return Promise.resolve({
        ok: true,
        json: async () => custom,
      } as Response)
    }
    if (body.op === 'guard.supervisor') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ ok: true, value: summary }),
      } as Response)
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ ok: false, code: 'redline/unknown-op', message: String(body.op) }),
    } as Response)
  })
}

const TIMELINE = {
  ok: true,
  current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
  requests: [], events: [], nodes: [], droppedNodes: 0, archive: [],
}

async function mountStatusCard(
  summary: Record<string, unknown>,
  options?: { readonly onCall?: (body: Record<string, unknown>) => Record<string, unknown> | undefined },
): Promise<Mounted> {
  stubSupervisor(summary, options?.onCall)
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

function cardSummaryOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-n5',
    phase: 'completed',
    status: 'completed',
    guardTier: 'supervised',
    goal: '把工作树收口',
    parallel: 1,
    enforcement: 'warn-only',
    done: 1,
    total: 1,
    tasks: [{ id: 'T1', title: '落盘', status: 'DONE' }],
    pendingRequests: 0,
    updatedAt: 1_700_000_000_000,
    worktreeMode: 'dsh',
    worktreeBranch: 'guard/run-n5',
    mergeTargets: [{ branch: 'dev' }],
    ...over,
  }
}

describe('N5.8 · worktreeMissing 的只读提示与入口收口', () => {
  test('N5.8a 醒目只读提示存在，且合并区与回滚按钮都不存在', async () => {
    const m = await mountStatusCard(cardSummaryOf({ worktreeMissing: true }))
    const notice = m.container.querySelector('[data-testid="worktree-missing"]')
    assert.ok(notice !== null, '工作树被移除时必须给出醒目只读提示')
    assert.ok(text(notice as HTMLElement).trim() !== '')
    assert.ok(
      m.container.querySelector('[data-redline-merge-section]') === null,
      '缺失时不许有合并区',
    )
    assert.ok(
      m.container.querySelector('[data-redline-supervisor-rollback]') === null,
      '缺失时不许有回滚按钮',
    )
    await m.unmount()
  })

  test('N5.8b 正例：同一张卡、同一批任务，只是未缺失 → 合并区与回滚按钮都在', async () => {
    const m = await mountStatusCard(cardSummaryOf())
    assert.ok(m.container.querySelector('[data-testid="worktree-missing"]') === null, '正常时不出只读提示')
    assert.ok(m.container.querySelector('[data-redline-merge-section]') !== null, '正常完工卡必须有合并区')
    assert.ok(
      m.container.querySelector('[data-redline-supervisor-rollback]') !== null,
      '有已完成任务且工作树正常时回滚按钮必须存在（否则 N5.8a 只是空转）',
    )
    await m.unmount()
  })
})

describe('N5.9 · L1 卡片只有徽标', () => {
  test('N5.9a L1（runId l1:… / side-eval）→ 分支徽标在，合并区、合并按钮、继续运行都不在', async () => {
    const m = await mountStatusCard(cardSummaryOf({
      runId: 'l1:anchor-n5',
      guardTier: 'side-eval',
      status: 'active',
      phase: 'running',
      worktreeMode: undefined,
      worktreeBranch: 'guard/h5a-l1',
      mergeTargets: undefined,
      done: 0,
      total: 0,
      tasks: [],
    }))
    const badge = m.container.querySelector('[data-redline-supervisor-branch]')
    assert.ok(badge !== null, 'L1 卡必须显示工作树分支徽标')
    assert.ok(text(badge as HTMLElement).includes('guard/h5a-l1'), text(badge as HTMLElement))
    assert.ok(m.container.querySelector('[data-redline-merge-section]') === null, 'L1 绝不渲染合并区')
    assert.equal(queryAll(m.container, '[data-redline-merge-target]').length, 0, 'L1 不出现合并按钮')
    assert.ok(
      m.container.querySelector('[data-redline-supervisor-resume]') === null,
      'L1 不许出现 L2 的「继续运行」',
    )
    await m.unmount()
  })

  test('N5.9c 完工状态的 L1 摘要同样不许渲染合并区（此时只有档位能挡住它）', async () => {
    const m = await mountStatusCard(cardSummaryOf({
      runId: 'l1:anchor-n5-done',
      guardTier: 'side-eval',
      status: 'completed',
      phase: 'completed',
      worktreeMode: 'dsh',
      worktreeBranch: 'guard/l1-done',
      mergeTargets: [{ branch: 'dev' }, { branch: 'main' }],
      done: 1,
      total: 1,
      tasks: [{ id: 'T1', title: '落盘', status: 'DONE' }],
    }))
    const badge = m.container.querySelector('[data-redline-supervisor-branch]')
    assert.ok(badge !== null, 'L1 卡必须显示分支徽标')
    assert.ok(
      m.container.querySelector('[data-redline-merge-section]') === null,
      '完工的 L1 也不许出现合并区',
    )
    assert.equal(queryAll(m.container, '[data-redline-merge-target]').length, 0, '不出现任何合并按钮')
    assert.ok(
      m.container.querySelector('[data-redline-supervisor-resume]') === null,
      '完工的 L1 也不许出现「继续运行」',
    )
    await m.unmount()
  })

  test('N5.9b 正例：L2 阻塞运行时「继续运行」确实会出现（证明上一条的判据不是空转）', async () => {
    const m = await mountStatusCard(cardSummaryOf({
      status: 'blocked',
      phase: 'running',
      blockedReason: '评估器连续 3 次不可用',
      tasks: [{ id: 'T1', title: '落盘', status: 'BLOCKED' }],
      agentLive: true,
    }))
    assert.ok(
      m.container.querySelector('[data-redline-supervisor-resume]') !== null,
      'L2 阻塞运行必须给出「继续运行」，否则 N5.9a 无法区分「L1 被规则挡住」与「组件永远不渲染」',
    )
    await m.unmount()
  })

  test('B3-5: 里程碑阻塞时点击继续需二次确认放行并发送 overrideMilestone: true', async () => {
    const calls: Record<string, unknown>[] = []
    const m = await mountStatusCard(cardSummaryOf({
      status: 'blocked',
      phase: 'running',
      blockedReason: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      goalBlockKind: 'milestone',
      blockCategory: 'human-gate',
      suggestedActionId: 'review',
      tasks: [
        { id: 'T1', title: '一', status: 'DONE' },
        { id: 'T2', title: '二', status: 'TODO' },
      ],
      agentLive: true,
    }), {
      onCall: (body) => {
        calls.push(body)
        if (body.op === 'guard.continue') {
          return {
            ok: true,
            value: cardSummaryOf({
              status: 'active',
              phase: 'running',
              tasks: [
                { id: 'T1', title: '一', status: 'DONE' },
                { id: 'T2', title: '二', status: 'TODO' },
              ],
              agentLive: true,
            }),
          }
        }
        return undefined
      },
    })
    const btn = m.container.querySelector('[data-redline-supervisor-resume]') as HTMLButtonElement | null
    assert.ok(btn !== null, '里程碑阻塞必须展示人工放行按钮')
    assert.equal(text(btn), DICT_EN['supervisor.stopped.review.override'],
      '按钮与卡片指引使用同一套「人工放行本轮」文案')

    // First click arms confirmation; must NOT send guard.continue yet.
    await click(btn)
    assert.equal(calls.filter(c => c.op === 'guard.continue').length, 0, '首次点击仅进入二次确认态')
    assert.equal(text(btn), DICT_EN['supervisor.stopped.review.overrideArmed'],
      '二次确认文案与「人工放行本轮」一致')

    // Second click sends guard.continue with overrideMilestone: true.
    await click(btn)
    const sent = calls.filter(c => c.op === 'guard.continue')
    assert.equal(sent.length, 1, '二次点击发送一次 guard.continue')
    assert.equal(sent[0]?.overrideMilestone, true, '必须携带 overrideMilestone: true')
    await m.unmount()
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

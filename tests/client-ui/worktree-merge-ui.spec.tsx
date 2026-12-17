// W11 · 客户端 UI：工作树选项（L1/L2 共用）与完工「合并确认」区（`docs/23` §4.6、`docs/24` W11）。
//
// 先红灯再实现。红灯必须是**真行为**缺失，而不是缺导出/类型错：
//   ① 迁移弹窗只有 L2 有工作树勾选行（L0 没有；L1 已从界面移除，无从渲染）；
//   ② 完工卡没有合并确认区，点了目标分支直接 `guard.merge.apply`（或者干脆没有入口）；
//   ③ 冲突预览照样给出可点的「确认本地合并」；
//   ④ 取消会重新预览、`worktreeMissing` 仍给合并按钮、L1 卡也出现合并区。
//
// 负例与红线（同一份文件）：未点二次确认零 apply、取消零写入且不重新预览、
// `mergeToken`/`commandPreview` 为空不等于「可合并」（只看 `canMerge`）、
// 迟到回答必须经 `mergePreviewFor` 过滤、apply 失败原文可见且可重试。

import { act, createElement as h, type ReactElement } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { PREFLIGHT_FIXABLE, makeChildCard, type ChildCardProps } from '../../src/client/components/childCard'
import { REDLINE_EXAM_ITEMS, examReportOfItems, type ExamItem } from '../../src/shared/redline-exam'
import { WorktreeMergeArea, WorktreeMissingNotice, type WorktreeMergeSummary } from '../../src/client/components/contextView'
import {
  endMergeAction, startMergeAction, type MergeActionToken,
} from '../../src/client/components/mergeActionBus'
import {
  DICT_EN, DICT_ZH,
} from '../../src/client/i18n'
import type {
  GuardPrepareInput, GuardPreflightInput, MergeAppliedSnapshot, MergePreviewSnapshot, MergePreviewValue,
  RepoFacts,
} from '../../src/client/redlineChannel'
import { keydown, makeKit, mount, query, queryAll, text, type Mounted } from '../client/helpers/kit'

/** 全绿体检：客户端只看 level，8 项标题来自共享常量。 */
const EXAM_GREEN = examReportOfItems(REDLINE_EXAM_ITEMS.map(item => ({
  id: item.id, level: 'green' as const, title: item.title, detail: '通过',
} as ExamItem)))

const kit = makeKit()
const Card = makeChildCard(kit)
const t = kit.t

const PLAN = {
  items: [{ label: '从哪儿开始', text: '从最后聊完的那一轮开始。' }],
  carriedSeqs: [1], excludedSeqs: [], draftRevision: 'd1-w11', prompt: '任务 A',
  metrics: { bytes: 10, lines: 1, edits: 1 }, refusal: null,
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

const ANCHOR_PLAN = {
  snapshot: '目标：目标 A\n\n验收：验收 A\n\n纪律：纪律 A',
  snapshotFingerprint: 'sf-w11', requestFingerprint: 'rf-w11', title: '目标 A', workspaceId: 'workspace',
  cwd: '/repo',
  config: { agentPreset: 'standard', provider: 'provider-a', model: 'model-a' },
}

const MODELS = [{ provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'A', efforts: [] }]

async function openCard(props: Partial<ChildCardProps> = {}): Promise<Mounted> {
  const full = {
    sessionId: 'session-parent',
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
      value: { runId: 'run-w11', root: '/repo/.guard/runs/run-w11', files: ['tasks.json'] },
    }),
    startAnchor: () => Promise.resolve({
      ok: true as const,
      value: {
        sessionId: 'session-anchor-w11', title: '目标 A', mode: 'created' as const,
        delivery: 'sent' as const, messageId: 'm1',
      },
    }),
    openSession: () => {},
    ...props,
  } as unknown as ChildCardProps
  return await mount(h(Card, full))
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

async function openAnchorDialog(m: Mounted): Promise<HTMLElement> {
  await click(query<HTMLButtonElement>(m.container, '[data-redline-anchor-open]'), 30)
  return query<HTMLElement>(m.container, '[data-redline-anchor-modal]')
}

async function openChildDialog(m: Mounted): Promise<HTMLElement> {
  await click(query<HTMLButtonElement>(m.container, '[data-redline-spawn]'), 30)
  return query<HTMLElement>(m.container, '[data-redline-confirm]')
}

// ── 完工合并区的桩数据 ────────────────────────────────────────────────────────

const REPO_WITH_DSH: RepoFacts = {
  isGit: true, branch: 'dev', defaultBranch: 'main', localBranches: ['main', 'dev'],
  worktreeServiceAvailable: true,
}

function summaryOf(extra: Record<string, unknown> = {}): WorktreeMergeSummary {
  return {
    runId: 'run-merge',
    status: 'completed',
    guardTier: 'supervised',
    worktreeMode: 'dsh',
    worktreeBranch: 'guard/run-merge',
    mergeTargets: [{ branch: 'dev' }, { branch: 'main', checkedOutAt: '/repo/main' }],
    ...extra,
  } as unknown as WorktreeMergeSummary
}

function previewOf(over: Partial<MergePreviewValue> = {}): MergePreviewValue {
  return {
    canMerge: true,
    reasonCode: 'ready',
    runId: 'run-merge',
    sourceBranch: 'guard/run-merge',
    sourceHeadSha: 'abc1234def5678',
    targetBranch: 'dev',
    targetHeadSha: '9876543fedcba',
    aheadCount: 3,
    targetWorktreePath: '/repo/dev',
    conflictFiles: [],
    dirtyFiles: [],
    mergeToken: 'tok-dev',
    commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-merge',
    ...over,
  }
}

function previewSnapshot(sessionId: string, over: Partial<MergePreviewValue> = {}): MergePreviewSnapshot {
  return { sessionId, preview: previewOf(over) }
}

interface MergeStubs {
  readonly previews: { sessionId: string; input: { runId: string; targetBranch: string } }[]
  readonly applies: { sessionId: string; input: { runId: string; targetBranch: string; mergeToken: string } }[]
  readonly cleanups: { sessionId: string; input: { runId: string; force?: boolean } }[]
  readonly refreshes: number
}

function mergeHarness(options: {
  readonly preview?: (sessionId: string, input: { runId: string; targetBranch: string }) => Promise<unknown>
  readonly apply?: (sessionId: string, input: { runId: string; targetBranch: string; mergeToken: string }) => Promise<unknown>
  readonly cleanup?: (sessionId: string, input: { runId: string; force?: boolean }) => Promise<unknown>
} = {}): MergeStubs & {
  props: {
    previewMerge: (sessionId: string, input: { runId: string; targetBranch: string }) => Promise<never>
    applyMerge: (sessionId: string, input: { runId: string; targetBranch: string; mergeToken: string }) => Promise<never>
    cleanup: (sessionId: string, input: { runId: string; force?: boolean }) => Promise<never>
    onRefresh: () => void
  }
} {
  const stubs = {
    previews: [] as MergeStubs['previews'],
    applies: [] as MergeStubs['applies'],
    cleanups: [] as MergeStubs['cleanups'],
    refreshes: 0,
  }
  return {
    ...stubs,
    get refreshes() { return stubs.refreshes },
    get previews() { return stubs.previews },
    get applies() { return stubs.applies },
    get cleanups() { return stubs.cleanups },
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
                mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev',
                preview: previewOf(),
              },
            },
          })
        return answer as Promise<never>
      }) as never,
      cleanup: ((sessionId: string, input: { runId: string; force?: boolean }) => {
        stubs.cleanups.push({ sessionId, input })
        const answer = options.cleanup?.(sessionId, input)
          ?? Promise.resolve({ ok: true as const, value: { alreadyClean: false } })
        return answer as Promise<never>
      }) as never,
      onRefresh: () => { stubs.refreshes += 1 },
    },
  }
}

function mergeAreaElement(
  sessionId: string,
  summary: WorktreeMergeSummary,
  stubs: ReturnType<typeof mergeHarness>,
  translate: typeof t = t,
): ReactElement {
  return h(WorktreeMergeArea, {
    sessionId,
    summary,
    t: translate,
    previewMerge: stubs.props.previewMerge,
    applyMerge: stubs.props.applyMerge,
    cleanup: stubs.props.cleanup,
    onRefresh: stubs.props.onRefresh,
  })
}

async function mountMergeArea(
  summary: WorktreeMergeSummary,
  stubs: ReturnType<typeof mergeHarness>,
  translate: typeof t = t,
): Promise<Mounted> {
  return await mount(mergeAreaElement('session-merge', summary, stubs, translate))
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

/** A promise the test resolves by hand: the only way to hold an RPC in flight. */
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function targetButton(root: ParentNode, branch: string): HTMLElement | null {
  return byTestId(root, `merge-target-${branch}`)
}

function confirmButton(root: ParentNode): HTMLButtonElement | null {
  return byTestId<HTMLButtonElement>(root, 'merge-confirm')
}

// ── ① 工作树选项：带规则对话恒为 L2，迁移弹窗仅 L2 渲染 ──────────────────────

describe('W11 · 工作树选项（L0 可选、L2 恒有、无 L1）', () => {
  test('① 带规则对话（L2）显示可勾选的工作树行，迁移弹窗只有 L2 渲染', async () => {
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }),
    })
    // 带规则对话恒为 L2：工作树行就在那里，而且默认已按仓库读数勾上。
    const anchor = await openAnchorDialog(m)
    assert.ok(byTestId(anchor, 'anchor-worktree-row') !== null, 'L2 必须显示工作树勾选行')
    const box = query<HTMLInputElement>(anchor, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.checked, true, 'L2 在 git 仓库里默认勾上隔离检出')
    await click(box)
    assert.equal(box.checked, false, '这一行真的可点（不是只读展示）')
    await click(box)
    assert.equal(box.checked, true)
    assert.equal(allByTestId(anchor, 'anchor-worktree-row').length, 1, '只有一份控件，不重复渲染')
    assert.equal(byTestId(anchor, 'merge-section'), null, '创建弹窗永远不出现合并区')
    await m.unmount()

    // 迁移弹窗：L0 现在**也**渲染这一行（T4-C6：纯净迁移可选用 DSH 工作树，服务可用时
    // 出现且默认不勾），L1 已经不在可选集合里。L0 与 L2 各只有一份控件，不会叠两行。
    const m2 = await openCard({ readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }) })
    const childDialog = await openChildDialog(m2)
    await settle(80)
    assert.equal(allByTestId(childDialog, 'anchor-worktree-row').length, 1, 'L0 在服务可用时渲染工作树行')
    assert.equal(
      query<HTMLInputElement>(childDialog, '[data-redline-anchor-supervisor-worktree]').checked,
      false,
      'L0 的开关是可选：默认不勾',
    )
    assert.equal(
      queryAll(childDialog, '[data-redline-guard-tier="side-eval"]').length,
      0,
      '迁移弹窗不再提供 L1（所以「迁移 L1 不渲染」这一格无从发生）',
    )
    await click(query<HTMLInputElement>(childDialog, '[data-redline-guard-tier="supervised"]'), 60)
    assert.equal(allByTestId(childDialog, 'anchor-worktree-row').length, 1, '迁移 L2 同样是这一行，只有一份')
    await m2.unmount()
  })

  test('①b 迁移弹窗两种档位各渲染一份工作树行：L0 可选且默认不勾，L2 可勾选', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }) })
    const dialog = await openChildDialog(m)
    await settle(80)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, 'L0（默认档位）渲染一份')
    const l0Box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(l0Box.disabled, false, '服务可用时 L0 的开关真的可用')
    assert.equal(l0Box.checked, false, 'L0 默认原地跑（纯净迁移是默认行为）')
    assert.equal(byTestId(dialog, 'anchor-worktree-base'), null, '没勾就没有基础分支行')
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    assert.equal(allByTestId(dialog, 'anchor-worktree-row').length, 1, 'L2 渲染且只有一份（不叠两行）')
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    await click(box)
    assert.equal(box.checked, true, 'L2 的开关真的可勾选')
    assert.ok(byTestId(dialog, 'anchor-worktree-base') !== null, '勾选后出现基础分支选择器')
    await m.unmount()
  })

  test('①c 迁移弹窗从 L2 切回 L0 后，carrier.plan/start 的参数不含 worktree（老形状逐字节一致）', async () => {
    const plans: unknown[][] = []
    const starts: unknown[][] = []
    const m = await openCard({
      plan: (...args: unknown[]) => {
        plans.push(args)
        return Promise.resolve({ ok: true as const, value: PLAN })
      },
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({
          ok: true as const,
          value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null },
        })
      },
      prepareGuard: () => Promise.resolve({
        ok: true as const,
        value: { runId: 'run-l2', root: '/repo/.guard/runs/run-l2', files: ['tasks.json'] },
      }),
    })
    const dialog = await openChildDialog(m)

    // L2：勾工作树 + 准备台账 → 预览真的带上工作树意图（第 6 个参数）。
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="supervised"]'), 60)
    await setArea(dialog, '[data-redline-child-goal]', '目标 A')
    await setArea(dialog, '[data-redline-child-acceptance]', '验收 A')
    await setArea(dialog, '[data-redline-child-discipline]', '纪律 A')
    await setArea(dialog, '[data-redline-child-tasks]', 'T1 | 落盘 | 文件存在 | src/client')
    await settle(320)
    await click(query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]'))
    await click(query<HTMLButtonElement>(dialog, '[data-redline-child-prepare]'), 60)
    await settle(320)
    assert.ok(plans.length > 0, 'L2 准备后必须重新预览')
    const l2Plan = plans.at(-1) ?? []
    assert.equal(l2Plan.length, 6, 'L2 的预览带工作树意图')
    assert.deepEqual(l2Plan[5], { worktree: true })

    // 切回 L0（迁移弹窗的另一档）。这份夹具**没有**仓库读数（`readRepo` 缺省），
    // 所以 L0 不画一个措辞都不确定的开关；而"残留勾选必须被清掉"仍可观测：
    // 预览回到老形状（5 个参数），L2 那一轮勾过的工作树意图没有被偷偷带过来。
    await click(query<HTMLInputElement>(dialog, '[data-redline-guard-tier="none"]'), 60)
    await settle(320)
    assert.equal(byTestId(dialog, 'anchor-worktree-row'), null, '没有仓库读数时 L0 不凭空画开关')
    const l0Plan = plans.at(-1) ?? []
    assert.equal(l0Plan.length, 5, 'L0 的预览不带第 6 个参数（老形状）')
    assert.equal(l0Plan[5], undefined)

    // 发车：L0 的老调用形状（4 个参数、不追加档位），没有任何 worktree 字段。
    await click(query<HTMLButtonElement>(dialog, '[data-redline-confirm-ok]'), 80)
    assert.equal(starts.length, 1)
    const args = starts[0] ?? []
    assert.equal(args.length, 4, 'L0 发车参数与老版逐字节一致（不追加档位）')
    assert.equal(args.includes('supervised'), false, '收窄不许把 L0 误升成 L2')
    assert.equal(
      args.some(value => typeof value === 'object' && value !== null && 'worktree' in (value as object)),
      false,
      'L0 不许再发 worktree / worktreeFrom',
    )
    await m.unmount()
  })

  test('⑨ 文案随 worktreeServiceAvailable 切换：DSH 工作树 / 兼容模式', async () => {
    assert.ok(DICT_ZH['worktree.dsh'].includes('DSH 工作树'), '中文 DSH 文案含「DSH 工作树」')
    assert.ok(DICT_ZH['worktree.plugin'].includes('兼容模式'), '中文兼容模式文案含「兼容模式」')

    const dsh = await openCard({ readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }) })
    const dshDialog = await openAnchorDialog(dsh)
    assert.ok(text(byTestId(dshDialog, 'anchor-worktree-row') ?? dshDialog).includes(DICT_EN['worktree.dsh']))
    assert.ok(!text(dshDialog).includes(DICT_EN['worktree.plugin']))
    await dsh.unmount()

    const compat = await openCard({
      readRepo: () => Promise.resolve({ ok: true as const, value: { isGit: true, branch: 'dev' } }),
    })
    const compatDialog = await openAnchorDialog(compat)
    assert.ok(text(byTestId(compatDialog, 'anchor-worktree-row') ?? compatDialog).includes(DICT_EN['worktree.plugin']))
    assert.ok(!text(compatDialog).includes(DICT_EN['worktree.dsh']))
    await compat.unmount()
  })

  // H5b · 「L1 + 缺原生服务 + worktree」曾是一句假承诺（宿主会硬拒），所以旧界面
  // 在 L1 上禁用这个开关。L1 从界面移除后这条路径不可达：锚点对话框恒为 L2，它的
  // `.guard/worktrees` 兼容布局是真的，所以这个开关永远可用、也永远不需要禁用说明。
  test('⑨b 缺原生工作树服务时锚点（L2）仍可选：走兼容模式，且没有禁用说明', async () => {
    const noService = { isGit: true, branch: 'dev', localBranches: ['main', 'dev'] }

    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true as const, value: noService }) })
    const dialog = await openAnchorDialog(m)
    await settle(60)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, false, 'L2 keeps the real .guard/worktrees fallback')
    assert.equal(byTestId(dialog, 'anchor-worktree-disabled'), null, '能用就不许挂一条禁用说明')
    assert.ok(text(dialog).includes(DICT_EN['worktree.plugin']), '文案指向兼容模式')
    await click(box)
    assert.equal(box.checked, false, '这一行真的能取消')
    await m.unmount()
  })

  test('⑩ 基础分支选择器来自 localBranches 并默认当前分支；缺省只有一个占位选项', async () => {
    const m = await openCard({ readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }) })
    const dialog = await openAnchorDialog(m)
    await settle(60)
    const picker = byTestId<HTMLSelectElement>(dialog, 'anchor-worktree-from')
    assert.ok(picker !== null, '勾选后必须出现基础分支选择器')
    const options = [...picker.querySelectorAll('option')]
    assert.deepEqual(options.map(option => option.value), ['main', 'dev'], '选项就是 localBranches（不发明分支）')
    assert.equal(picker.value, 'dev', '默认选中当前分支 repo.branch')
    await m.unmount()

    const noList = await openCard({
      readRepo: () => Promise.resolve({ ok: true as const, value: { isGit: true, branch: 'dev', worktreeServiceAvailable: true } }),
    })
    const noListDialog = await openAnchorDialog(noList)
    await settle(60)
    const placeholder = byTestId<HTMLSelectElement>(noListDialog, 'anchor-worktree-from')
    assert.ok(placeholder !== null)
    const placeholderOptions = [...placeholder.querySelectorAll('option')]
    assert.equal(placeholderOptions.length, 1, 'localBranches 缺省时只有一个占位选项')
    assert.equal(placeholderOptions[0]?.value, '')
    assert.ok(text(placeholderOptions[0] as unknown as HTMLElement).includes('dev'), '占位项写明当前分支名')
    await noList.unmount()
  })

  test('⑩b 只有显式改基础分支才发送 worktreeFrom；取消工作树时整层意图都不发', async () => {
    const prepared: GuardPrepareInput[] = []
    const anchors: unknown[][] = []
    const stubProps = {
      readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }),
      prepareGuard: (input: GuardPrepareInput) => {
        prepared.push(input)
        return Promise.resolve({
          ok: true as const,
          value: { runId: 'run-w11', root: '/repo/.guard/runs/run-w11', files: ['tasks.json'] },
        })
      },
      startAnchor: (...args: unknown[]) => {
        anchors.push(args)
        return Promise.resolve({
          ok: true as const,
          value: {
            sessionId: 'session-anchor-w11', title: '目标 A', mode: 'created' as const,
            delivery: 'sent' as const, messageId: 'm1',
          },
        })
      },
    }

    // L2 + 手动取消隔离工作树：原地跑，台账与发车都不带工作树意图。
    const m = await openCard(stubProps)
    const dialog = await openAnchorDialog(m)
    await setArea(dialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(dialog, '[data-redline-anchor-acceptance]', '验收 A')
    await setArea(dialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    await click(query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]'))
    await click(query<HTMLButtonElement>(dialog, '[data-redline-anchor-confirm]'), 60)
    assert.equal(prepared.length, 1, 'L2 发车前准备台账')
    assert.equal(prepared[0]?.worktree, false, '取消工作树就真的不勾这层意图')
    assert.equal(anchors.length, 1)
    const inPlaceInput = anchors[0]?.[1] as { worktree?: boolean; worktreeFrom?: string }
    assert.equal(inPlaceInput.worktree, undefined, '原地跑不交工作树路径')
    assert.equal(inPlaceInput.worktreeFrom, undefined, '默认当前分支不显式发送')
    await m.unmount()

    // L2：显式改基础分支 → worktreeMode + worktreeFrom 一起进台账。
    const l2 = await openCard(stubProps)
    const l2Dialog = await openAnchorDialog(l2)
    await setArea(l2Dialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(l2Dialog, '[data-redline-anchor-acceptance]', '验收 A')
    await setArea(l2Dialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    const picker = byTestId<HTMLSelectElement>(l2Dialog, 'anchor-worktree-from')
    assert.ok(picker !== null, 'L2 勾选后有基础分支选择器')
    await act(async () => {
      picker.value = 'main'
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle(320)
    await click(query<HTMLButtonElement>(l2Dialog, '[data-redline-anchor-confirm]'), 80)
    assert.equal(prepared.length, 2, '改基础分支后重新准备台账')
    assert.equal(prepared[1]?.worktree, true)
    assert.equal(prepared[1]?.worktreeMode, 'dsh', '服务可用时走 DSH 工作树')
    assert.equal(prepared[1]?.worktreeFrom, 'main')
    assert.equal(anchors.length, 2)
    const l2Input = anchors[1]?.[1] as { worktree?: boolean; worktreeFrom?: string }
    assert.equal(l2Input.worktree, true)
    assert.equal(l2Input.worktreeFrom, 'main')
    await l2.unmount()

    // L2 默认基础分支（= 当前分支）：worktreeMode 有、worktreeFrom 不发。
    const dflt = await openCard(stubProps)
    const dfltDialog = await openAnchorDialog(dflt)
    await setArea(dfltDialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(dfltDialog, '[data-redline-anchor-acceptance]', '验收 A')
    await setArea(dfltDialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    await click(query<HTMLButtonElement>(dfltDialog, '[data-redline-anchor-confirm]'), 80)
    assert.equal(prepared.length, 3)
    assert.equal(prepared[2]?.worktreeMode, 'dsh')
    assert.equal(prepared[2]?.worktreeFrom, undefined, '默认当前分支不显式发送')
    await dflt.unmount()
  })

  test('⑥b Preflight 的 worktree.service 行有稳定 testid，未知 id 的一键修补不崩', async () => {
    const preflights: GuardPreflightInput[] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }),
      preflight: (input) => {
        preflights.push(input)
        return Promise.resolve({
          ok: true as const,
          value: {
            ok: true as const, elapsedMs: 12, exam: EXAM_GREEN,
            checks: [{
              id: 'worktree.service', level: 'yellow', title: '工作树服务', detail: '基础分支不存在',
              fix: '换一个本地分支',
            }],
          },
        })
      },
    })
    const dialog = await openAnchorDialog(m)
    await setArea(dialog, '[data-redline-anchor-task]', '任务 A')
    await setArea(dialog, '[data-redline-anchor-acceptance]', '验收 A')
    await setArea(dialog, '[data-redline-anchor-supervisor-tasks]', 'T1 | 落盘 | 文件存在')
    await settle(320)
    assert.equal(
      query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]').checked,
      true,
      'L2 在 git 仓库里默认勾上工作树（无需点击）',
    )
    await click(query<HTMLButtonElement>(dialog, '[data-redline-anchor-confirm]'), 120)
    assert.equal(preflights.length, 1, '发车前体检')
    assert.equal(preflights[0]?.worktree, true, '体检要把工作树意图一起送过去')
    const row = byTestId(dialog, 'preflight-worktree-service')
    assert.ok(row !== null, 'worktree.service 行有稳定的 data-testid')
    assert.ok(text(row).includes('基础分支不存在'), '原文细节可见')
    // 这一行客户端**不能**一键修好：绝不能给一个点了只会返回 null 的假按钮。
    assert.equal(PREFLIGHT_FIXABLE.includes('worktree.service'), false, '工作树行不提供假的一键修补')
    await m.unmount()
  })
})

// ── ② 完工「合并确认」区 ──────────────────────────────────────────────────────

describe('W11 · 完工合并确认区', () => {
  test('② 完工卡渲染两个目标按钮；点「合并到 dev」只预览，绝不 apply', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    assert.ok(byTestId(m.container, 'merge-section') !== null, '完工 L2 卡必须渲染合并区')
    assert.ok(targetButton(m.container, 'dev') !== null)
    assert.ok(targetButton(m.container, 'main') !== null)
    assert.equal(stubs.applies.length, 0, '进入卡片时零写入')

    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1, '点目标分支只调只读预览一次')
    assert.deepEqual(stubs.previews[0], { sessionId: 'session-merge', input: { runId: 'run-merge', targetBranch: 'dev' } })
    assert.equal(stubs.applies.length, 0, '未点二次确认时 apply 必须为 0')
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, '预览后弹出二次确认对话框')
    await m.unmount()
  })

  test('③ 冲突预览逐条列出冲突文件，确认按钮禁用且零 apply', async () => {
    const stubs = mergeHarness({
      preview: sessionId => Promise.resolve({
        ok: true as const,
        value: previewSnapshot(sessionId, {
          canMerge: false, reasonCode: 'conflict', conflictFiles: ['a.txt', 'b.txt'],
          mergeToken: '', commandPreview: '', targetWorktreePath: undefined,
        }),
      }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    const dialog = byTestId(m.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null)
    const body = text(dialog)
    assert.ok(body.includes('a.txt') && body.includes('b.txt'), '冲突文件必须逐条列出')
    assert.ok(body.includes(DICT_EN['merge.status.conflict']), '要有红色的「存在冲突」状态')
    assert.equal(confirmButton(dialog)?.disabled, true, '冲突时不许点确认')
    assert.equal(stubs.applies.length, 0)
    await m.unmount()
  })

  test('④ 就绪预览确认后 apply 恰好一次（不含 confirm），成功显示「已合并到 dev（abc1234）」', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    const dialog = query<HTMLElement>(m.container, '[data-testid="merge-confirm-dialog"]')
    const confirm = confirmButton(dialog)
    assert.ok(confirm !== null)
    assert.equal(confirm.disabled, false, 'canMerge=true 时确认按钮可用')
    assert.ok(text(dialog).includes(DICT_EN['merge.declaration']), '必须有「不 push / 不 tag / 不删分支」声明')

    await click(confirm, 80)
    assert.equal(stubs.applies.length, 1, '确认后恰好 apply 一次')
    const args = stubs.applies[0]?.input ?? { runId: '', targetBranch: '', mergeToken: '' }
    assert.deepEqual(args, { runId: 'run-merge', targetBranch: 'dev', mergeToken: 'tok-dev' })
    assert.equal(Object.prototype.hasOwnProperty.call(args, 'confirm'), false, '客户端不传 confirm（通道内部写死）')
    assert.equal(byTestId(m.container, 'merge-confirm-dialog'), null, '成功后关闭弹窗')
    const badge = byTestId(m.container, 'merge-applied-badge')
    assert.ok(badge !== null)
    assert.ok(text(badge).includes(DICT_EN['merge.applied'].replace('{branch}', 'dev').replace('{sha}', 'abc1234')))
    assert.equal(stubs.refreshes, 1, '成功后刷新 status，而不是本地伪造 merged')
    await m.unmount()
  })

  test('④b lib 重建提醒：合并成功后明确要求先 tsdown 再重启，缺失时不出现', async () => {
    const withHint = mergeHarness({
      apply: (sessionId: string) => Promise.resolve({
        ok: true as const,
        value: {
          sessionId,
          applied: {
            mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev',
            libRebuildRequired: true, preview: previewOf(),
          },
        },
      }),
    })
    const shown = await mountMergeArea(summaryOf(), withHint)
    await click(targetButton(shown.container, 'dev'), 60)
    const dialog = query<HTMLElement>(shown.container, '[data-testid="merge-confirm-dialog"]')
    const confirm = confirmButton(dialog)
    assert.ok(confirm !== null)
    await click(confirm, 80)
    const hint = byTestId(shown.container, 'merge-lib-rebuild')
    assert.ok(hint !== null, 'a lib/ project must tell the human to rebuild')
    const copy = text(hint)
    assert.ok(copy.includes(DICT_EN['merge.libRebuildHint']), copy)
    assert.ok(copy.includes('pnpm exec tsdown'), 'the exact command must be visible')
    assert.ok(copy.includes('dsh web'), 'the restart step must be visible')
    await shown.unmount()

    const withoutHint = mergeHarness()
    const plain = await mountMergeArea(summaryOf(), withoutHint)
    await click(targetButton(plain.container, 'dev'), 60)
    const plainConfirm = confirmButton(query<HTMLElement>(plain.container, '[data-testid="merge-confirm-dialog"]'))
    assert.ok(plainConfirm !== null)
    await click(plainConfirm, 80)
    assert.equal(byTestId(plain.container, 'merge-lib-rebuild'), null, 'no lib/ means no reminder')
    await plain.unmount()
  })

  test('④c 持久化 lib 提醒：刷新后从 summary.merged 仍能提示重建', async () => {
    const summary = summaryOf({
      merged: {
        from: 'guard/run-merge', fromSha: 'aaaa1111', to: 'dev', toSha: 'bbbb2222',
        mergeSha: 'abc1234def5678', at: 1, libRebuildRequired: true,
      },
    })
    const m = await mountMergeArea(summary, mergeHarness())
    const hint = byTestId(m.container, 'merge-lib-rebuild')
    assert.ok(hint !== null, 'a refreshed card reads the durable flag, not only the in-memory answer')
    assert.ok(text(hint).includes('pnpm exec tsdown'))
    await m.unmount()
  })

  test('⑤ 取消零写入，且不会重新预览', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1)
    const cancel = byTestId(m.container, 'merge-cancel')
    assert.ok(cancel !== null)
    await click(cancel, 40)
    assert.equal(byTestId(m.container, 'merge-confirm-dialog'), null, '取消关闭弹窗')
    assert.equal(stubs.applies.length, 0, '取消 = 零写入')
    assert.equal(stubs.previews.length, 1, '取消不重新预览')
    await m.unmount()
  })

  test('⑥ worktreeMissing 时显示只读提示且合并区不存在', async () => {
    const stubs = mergeHarness()
    const summary = summaryOf({ worktreeMissing: true })
    const notice = await mount(h(WorktreeMissingNotice, { summary, t }))
    const alert = byTestId(notice.container, 'worktree-missing')
    assert.ok(alert !== null, '工作树被移除时必须给出醒目只读提示')
    assert.ok(text(alert).includes(DICT_EN['merge.missing']))
    await notice.unmount()

    const healthy = await mount(h(WorktreeMissingNotice, { summary: summaryOf(), t }))
    assert.equal(byTestId(healthy.container, 'worktree-missing'), null, '工作树正常时不出提示')
    await healthy.unmount()

    const m = await mountMergeArea(summary, stubs)
    assert.equal(byTestId(m.container, 'merge-section'), null, '工作树不在时没有合并入口')
    assert.equal(queryAll(m.container, 'button').length, 0, '也不给任何合并按钮')
    await m.unmount()
  })

  test('⑦ L1 卡只有工作树分支徽标，绝不渲染合并区', async () => {
    const stubs = mergeHarness()
    const l1 = summaryOf({
      guardTier: 'side-eval', worktreeMode: undefined, mergeTargets: undefined, merged: undefined,
    })
    const m = await mountMergeArea(l1, stubs)
    assert.equal(byTestId(m.container, 'merge-section'), null, 'L1 绝不渲染合并区')
    assert.equal(queryAll(m.container, 'button').length, 0, 'L1 卡不出现任何合并按钮')
    assert.equal(stubs.previews.length, 0)
    assert.equal(stubs.applies.length, 0)
    await m.unmount()

    // H5a · `guard.supervisor` 现在会对 L1 规则会话答一份只读摘要（`l1:` 前缀的
    // 伪 runId + 工作树分支徽标）。徽标归状态卡，这一块**仍然**必须一个入口都不给：
    // 合同的 §4.6-2 第 2 条就是「L1 只展示规则状态与分支徽标，绝不渲染合并区」。
    const hostShaped = await mountMergeArea(summaryOf({
      runId: 'l1:anchor01',
      guardTier: 'side-eval',
      worktreeMode: undefined,
      worktreeBranch: 'guard/h5a-l1',
      mergeTargets: undefined,
      merged: undefined,
    }), stubs)
    assert.equal(byTestId(hostShaped.container, 'merge-section'), null, 'the real L1 summary renders no merge area')
    assert.equal(byTestId(hostShaped.container, 'merge-copy-command-only'), null)
    assert.equal(queryAll(hostShaped.container, 'button').length, 0)
    assert.equal(stubs.previews.length, 0)
    assert.equal(stubs.applies.length, 0)
    await hostShaped.unmount()

    // 同一条负例必须能区分「L1 被规则挡住」与「组件永远不渲染」：L2 完工要渲染出来。
    const l2 = await mountMergeArea(summaryOf(), mergeHarness())
    assert.ok(byTestId(l2.container, 'merge-section') !== null, 'L2 完工时合并区必须存在（否则这条负例只是空转）')
    await l2.unmount()

    const running = summaryOf({ status: 'active' })
    const m2 = await mountMergeArea(running, stubs)
    assert.equal(byTestId(m2.container, 'merge-section'), null, '未完工的运行不给合并入口')
    await m2.unmount()

    // 接线证据：状态卡真的挂上了合并区，创建弹窗里没有任何合并区。
    const view = readFileSync(join(process.cwd(), 'src/client/components/contextView.tsx'), 'utf8')
    assert.ok(view.includes('h(WorktreeMergeArea'), '状态卡要接上合并区')
    assert.ok(view.includes('previewMerge') && view.includes('applyMerge'), '两条通道函数都接上')
    const card = readFileSync(join(process.cwd(), 'src/client/components/childCard.tsx'), 'utf8')
    assert.ok(!card.includes("'merge-section'"), '创建弹窗不渲染合并区')
  })

  test('⑧ already-merged 为灰色状态、确认按钮禁用、文案含「已包含」', async () => {
    const stubs = mergeHarness({
      preview: sessionId => Promise.resolve({
        ok: true as const,
        value: previewSnapshot(sessionId, {
          canMerge: false, reasonCode: 'already-merged', aheadCount: 0, mergeToken: '', commandPreview: '',
        }),
      }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'main'), 60)
    const dialog = query<HTMLElement>(m.container, '[data-testid="merge-confirm-dialog"]')
    const status = byTestId(dialog, 'merge-status')
    assert.ok(status !== null)
    assert.equal(status.getAttribute('data-merge-tone'), 'muted', '已合并是灰色，不是红/绿')
    assert.ok(text(dialog).includes(DICT_EN['merge.status.alreadyMerged']))
    assert.equal(confirmButton(dialog)?.disabled, true)
    assert.equal(stubs.applies.length, 0)
    await m.unmount()
  })

  test('⑪ 迟到的旧会话预览被 mergePreviewFor 丢弃，不展示任何弹窗内容', async () => {
    const stubs = mergeHarness({
      preview: () => Promise.resolve({ ok: true as const, value: previewSnapshot('session-other') }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.equal(stubs.previews.length, 1)
    assert.equal(byTestId(m.container, 'merge-confirm-dialog'), null, '旧会话的预览不许渲染到新会话卡上')
    const note = byTestId(m.container, 'merge-section-error')
    assert.ok(note !== null, '丢弃必须可观测，而不是静默当成成功')
    assert.ok(text(note).includes(DICT_EN['merge.stale']))
    assert.equal(stubs.applies.length, 0)
    await m.unmount()
  })

  test('⑫ apply 失败时弹窗保持打开、宿主原文可见、确认按钮仍可用', async () => {
    const stubs = mergeHarness({
      apply: () => Promise.resolve({ ok: false as const, code: 'redline/conflict', message: '冲突：a.txt' }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    const dialog = query<HTMLElement>(m.container, '[data-testid="merge-confirm-dialog"]')
    await click(confirmButton(dialog), 80)
    assert.equal(stubs.applies.length, 1)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, '失败后弹窗保持打开以便重新预览')
    assert.ok(text(m.container).includes('冲突：a.txt'), '宿主的细节必须原样显示')
    assert.equal(confirmButton(m.container)?.disabled, false, '允许重试')
    await m.unmount()
  })

  // M6-1 · 切换会话时必须把上一轮的预览残留清干净：`mergePreviewFor` 只过滤"渲染时
  // 仍在状态里的那份快照"，`sectionError`/`applyError` 这些字段属于组件状态，不跟着
  // 会话走，旧会话的报错会挂在新会话的卡片上。
  test('⑬ 切换 sessionId 后旧报错与弹窗都不残留', async () => {
    const stubs = mergeHarness({
      preview: () => Promise.resolve({ ok: false as const, code: 'redline/internal', message: 'boom' }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.ok(byTestId(m.container, 'merge-section-error') !== null, 'the failure is visible first')

    // A different conversation is selected in the same panel.
    await m.update(h(WorktreeMergeArea, {
      sessionId: 'session-other',
      summary: summaryOf(),
      t,
      previewMerge: stubs.props.previewMerge,
      applyMerge: stubs.props.applyMerge,
      cleanup: stubs.props.cleanup,
      onRefresh: stubs.props.onRefresh,
    }))
    await settle(60)
    // Boolean comparisons on purpose: `assert.equal(<element>, null)` would make a
    // FAILING assertion serialise a whole jsdom node into the reporter, which the
    // worker cannot marshal (it dies instead of printing the failure).
    const leaked = byTestId(m.container, 'merge-section-error')
    assert.ok(leaked === null, `the old session failure must not survive: ${leaked === null ? '' : text(leaked)}`)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, 'and no dialog is left open')
    await m.unmount()
  })

  // M6-2 · 就绪预览上没有冲突/脏文件，却照样渲染两个空区块（标题 + 空 ul）。
  test('⑭ 无冲突、无脏文件时就绪预览不渲染那两个空区块', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    const dialog = byTestId(m.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null)
    // Boolean on purpose: a failing `assert.equal(<element>, null)` serialises a
    // jsdom node into the reporter, which kills the worker instead of reporting.
    assert.ok(byTestId(dialog, 'merge-conflict-files') === null, 'a ready preview has no conflict block')
    assert.ok(byTestId(dialog, 'merge-dirty-files') === null, 'and no dirty-file block')
    await m.unmount()

    // …and they DO appear when there really is something to list.
    const conflicted = mergeHarness({
      preview: sessionId => Promise.resolve({
        ok: true as const,
        value: previewSnapshot(sessionId, {
          canMerge: false, reasonCode: 'conflict', conflictFiles: ['a.txt'], dirtyFiles: ['b.txt'],
          mergeToken: '', commandPreview: '',
        }),
      }),
    })
    const m2 = await mountMergeArea(summaryOf(), conflicted)
    await click(targetButton(m2.container, 'dev'), 60)
    const dialog2 = byTestId(m2.container, 'merge-confirm-dialog')
    assert.ok(dialog2 !== null)
    assert.ok(byTestId(dialog2, 'merge-conflict-files') !== null)
    assert.ok(byTestId(dialog2, 'merge-dirty-files') !== null)
    await m2.unmount()
  })

  // M6-3 · 弹窗用的是同一张 `.redline-merge-section` 外层容器，等于把同一块区域
  // 套了两层（样式叠加、选择器不再唯一）。
  test('⑮ 弹窗打开时只有一层 redline-merge-section', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    assert.equal(queryAll(m.container, '.redline-merge-section').length, 1, 'the closed card has exactly one section')
    await click(targetButton(m.container, 'dev'), 60)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null)
    assert.equal(queryAll(m.container, '.redline-merge-section').length, 1, 'the dialog shell is not a second section')
    await m.unmount()
  })

  // L4 · 「仅复制合并命令」固定复制第一个目标：多目标时按钮必须说明复制到哪个分支，
  // 而且这条路径永远只预览 + 剪贴板，绝不 apply。
  test('⑯ 多目标时的「仅复制命令」写明目标分支，且零 apply', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(summaryOf(), stubs)
    const copy = byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only')
    assert.ok(copy !== null)
    assert.ok(text(copy).includes(DICT_EN['merge.copyOnlyNamed'].replace('{branch}', 'dev')), text(copy))

    await click(copy, 60)
    assert.equal(stubs.previews.length, 1, 'the command still needs one read-only preview')
    assert.deepEqual(stubs.previews[0]?.input, { runId: 'run-merge', targetBranch: 'dev' })
    assert.equal(stubs.applies.length, 0, 'copy-only must never apply')
    assert.equal(byTestId(m.container, 'merge-confirm-dialog'), null, 'and never open the confirmation dialog')
    await m.unmount()

    // A single target keeps the plain wording (nothing to disambiguate).
    const single = await mountMergeArea(summaryOf({ mergeTargets: [{ branch: 'dev' }] }), mergeHarness())
    const plain = byTestId<HTMLButtonElement>(single.container, 'merge-copy-command-only')
    assert.ok(plain !== null)
    assert.equal(text(plain), DICT_EN['merge.copyOnly'])
    await single.unmount()
  })

  // R5 P1-7 · 合并区的准入只有 `docs/23` §4.6-2 第 2 条列出的那几个，但两个「空壳」
  // 能透传上来：
  //   ① `worktreeBranch` 是**空串**（`redlineChannel` 不对这个字段做 `nonEmptyString`，
  //      老宿主/半写坏的回答可以给 `''`），旧判据只挡 `undefined`；
  //   ② L1 的伪 run 只能靠 `guardTier` 认（`l1SummaryOf` 给的是 `l1:` 前缀 runId），
  //      缺 `guardTier` 的 L1 回答会漏进来。
  // 正例同时钉住「缺 `worktreeMode` ≠ 不能合并」（§4.2：历史行为解释为 `plugin`）。
  test('⑯b 空串分支与 l1: 前缀都不给合并区，缺 worktreeMode 的普通 L2 仍渲染', async () => {
    const stubs = mergeHarness()

    const blank = await mountMergeArea(summaryOf({ worktreeBranch: '' }), stubs)
    assert.equal(byTestId(blank.container, 'merge-section'), null, 'an empty branch is not a branch')
    assert.equal(queryAll(blank.container, 'button').length, 0, 'and it gets no merge button either')
    await blank.unmount()

    const absent = await mountMergeArea(summaryOf({ worktreeBranch: undefined }), stubs)
    assert.equal(byTestId(absent.container, 'merge-section'), null, 'a missing branch is still no branch')
    await absent.unmount()

    // 双保险：宿主用 `l1:` 前缀标 L1 伪 run（`src/host/redline-channel.ts`），客户端
    // 不再只靠 `guardTier` —— 一个漏掉档位的 L1 摘要也必须被挡住。
    const l1Shaped = await mountMergeArea(summaryOf({
      runId: 'l1:abcd1234', guardTier: undefined, worktreeMode: undefined,
    }), stubs)
    assert.equal(byTestId(l1Shaped.container, 'merge-section'), null, 'an l1: runId never gets the merge area')
    assert.equal(queryAll(l1Shaped.container, 'button').length, 0)
    await l1Shaped.unmount()

    // 正例：老台账没有 `worktreeMode`，但分支非空、档位是 `supervised` —— 必须渲染
    // （否则这条负例只是「组件永远不画」的空转）。
    const legacy = await mountMergeArea(summaryOf({ worktreeMode: undefined }), mergeHarness())
    assert.ok(byTestId(legacy.container, 'merge-section') !== null, 'a missing worktreeMode means plugin, not "no merge"')
    await legacy.unmount()

    assert.equal(stubs.previews.length, 0, 'none of the refused summaries may even preview')
  })
})

// M6-4 · P1-2 的回归：`asked = sessionId` 只是把渲染时常量改了个名，`.then()` 里
// 比较 `asked === asked` 恒真。真正的判据必须是「代次」：会话/run 一变就 +1，
// 在途回答的代次对不上就必须原样丢弃 —— 连剪贴板、busy 和「已合并」都不许越界。
describe('W11 · 在途合并请求不跨会话（P1-2 代次）', () => {
  test('⑰ 挂起的预览在切到新会话后才回包：弹窗与快照不受影响，且零报错', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({
      preview: sessionId => (sessionId === 'session-merge'
        ? pending.promise as never
        : Promise.resolve({
          ok: true as const,
          value: previewSnapshot(sessionId, {
            commandPreview: 'git -C "/repo/other" merge --no-ff guard/run-merge',
            targetWorktreePath: '/repo/other',
          }),
        })),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 30)
    assert.ok(byTestId(m.container, 'merge-previewing') !== null, 'A 的预览真的在途')

    // The human selects another conversation while A's preview is still running,
    // and B opens its own dialog with its own snapshot.
    await m.update(mergeAreaElement('session-other', summaryOf(), stubs))
    await settle(20)
    await click(targetButton(m.container, 'dev'), 30)
    const dialog = byTestId(m.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null, 'B 自己的预览照常打开弹窗')
    assert.ok(text(dialog as HTMLElement).includes('/repo/other'), 'B 的预览数据已经渲染')

    // A's late SUCCESS must not touch B's card.
    await act(async () => { pending.resolve({ ok: true as const, value: previewSnapshot('session-merge') }) })
    await settle(20)
    assert.ok(byTestId(m.container, 'merge-section-error') === null, 'A 的迟到成功不许变成 B 的报错')
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'A 的快照不许覆盖 B 的预览（弹窗会被 preview===null 关掉）')
    assert.ok(text(byTestId(m.container, 'merge-confirm-dialog') as HTMLElement).includes('/repo/other'), 'B 的快照仍然是 B 的')
    await m.unmount()
  })

  test('⑰b 挂起的预览以失败回包：新会话零 merge-section-error，弹窗不被关掉', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({
      preview: sessionId => (sessionId === 'session-merge'
        ? pending.promise as never
        : Promise.resolve({ ok: true as const, value: previewSnapshot(sessionId) })),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 30)

    await m.update(mergeAreaElement('session-other', summaryOf(), stubs))
    await settle(20)
    await click(targetButton(m.container, 'dev'), 30)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'B 的弹窗开着')

    await act(async () => {
      pending.resolve({ ok: false as const, code: 'redline/internal', message: 'A 的旧失败' })
    })
    await settle(20)
    assert.ok(byTestId(m.container, 'merge-section-error') === null, 'A 的失败回包不许挂到 B 身上')
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'A 的失败回包不许关掉 B 的弹窗')
    await m.unmount()
  })

  test('⑱ 挂起的「仅复制命令」在切换后才回包：零剪贴板写入、零已复制回执', async () => {
    const writes: string[] = []
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { writes.push(value) } },
    })
    try {
      const pending = deferred<unknown>()
      const stubs = mergeHarness({ preview: () => pending.promise as never })
      const m = await mountMergeArea(summaryOf(), stubs)
      const copy = byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only')
      assert.ok(copy !== null)
      await click(copy, 30)

      await m.update(mergeAreaElement('session-other', summaryOf(), stubs))
      await settle(20)
      await act(async () => {
        pending.resolve({ ok: true as const, value: previewSnapshot('session-merge', {
          commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-merge',
        }) })
      })
      await settle(30)

      assert.deepEqual(writes, [], 'A 的合并命令绝不许写进剪贴板')
      assert.ok(byTestId(m.container, 'merge-copied') === null, 'B 上不许出现「已复制」')
      assert.ok(byTestId(m.container, 'merge-section-error') === null)
      await m.unmount()
    } finally {
      Reflect.deleteProperty(window.navigator, 'clipboard')
    }
  })

  test('⑲ 挂起的 apply 在切换后才回包：新会话的按钮不被锁死，零「已合并」徽标', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({ apply: () => pending.promise as never })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 30)
    await click(confirmButton(m.container), 30)
    assert.equal(stubs.applies.length, 1, 'A 的 apply 真的在途')

    await m.update(mergeAreaElement('session-other', summaryOf(), stubs))
    await settle(20)
    // 旧实现在会话切换时没有复位 `busy`，B 的合并按钮会被 A 的在途请求锁死。
    const nextTarget = targetButton(m.container, 'dev') as HTMLButtonElement | null
    assert.ok(nextTarget !== null)
    assert.equal(nextTarget.disabled, false, 'B 的合并按钮不许被 A 的在途 apply 锁死')

    await act(async () => {
      pending.resolve({
        ok: true as const,
        value: {
          sessionId: 'session-merge',
          applied: {
            mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev',
            preview: previewOf(),
          },
        },
      })
    })
    await settle(20)
    assert.ok(byTestId(m.container, 'merge-applied-badge') === null, 'A 的「已合并」不许长到 B 的卡上')

    // B can still preview and confirm on its own.
    await click(nextTarget, 30)
    const dialog = byTestId(m.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null, 'B 的预览没有被 A 的回包打断')
    assert.equal(confirmButton(m.container)?.disabled, false, 'B 的确认按钮可用')
    assert.ok(byTestId(m.container, 'merge-applied-badge') === null)
    await m.unmount()
  })
})

// M6-5 · R2 P1-A / P2-D 的回归：`copyCommand` 的异步剪贴板回调没有代次守卫，
// `.then()` 没有 `.catch()`，`Escape` 在 `busy` 时仍能关窗并解锁。
//
// 三个都是同一类错误的三种外观：一条**已经不属于这张卡**的回答仍然改了状态。
//   · 剪贴板回包比会话切换晚一步 → A 的 `git merge` 命令长到 B 的卡片上；
//   · 组件已经卸载、请求还在途 → 仍然写剪贴板（人已看不见回执）；
//   · transport 直接 reject（不是 `{ok:false}`）→ `previewing`/`busy` 永远卡住；
//   · `applyMerge` 在途时按 Escape → 弹窗关掉、`busy` 复位，同一次合并的
//     回包随后到达，`setBusy(false)` 已无可信归属。
describe('W11 · 仅复制命令/在途请求的代次与异常（R2 P1-A/P2-D）', () => {
  interface ClipboardControl {
    readonly writes: string[]
    readonly pending: Deferred<void>[]
    restore(): void
  }

  /** A clipboard whose every `writeText` is held until the test settles it. */
  function controlledClipboard(): ClipboardControl {
    const writes: string[] = []
    const pending: Deferred<void>[] = []
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText(value: string): Promise<void> {
          writes.push(value)
          const gate = deferred<void>()
          pending.push(gate)
          return gate.promise
        },
      },
    })
    return { writes, pending, restore() { Reflect.deleteProperty(window.navigator, 'clipboard') } }
  }

  test('⑳ A 的剪贴板回包不许落到 B 的卡上（成功与失败两条分支）', async () => {
    const clip = controlledClipboard()
    try {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf(), stubs)
      const copy = byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only')
      assert.ok(copy !== null)
      await click(copy, 30)
      assert.equal(clip.pending.length, 1, 'A 真的把命令交给了剪贴板')

      // The human switches conversations while the write is still in flight.
      await m.update(mergeAreaElement('session-other', summaryOf(), stubs))
      await settle(20)

      // Reject branch: "clipboard unavailable" must not become B's fallback text.
      await act(async () => { clip.pending[0]?.reject(new Error('clipboard denied')) })
      await settle(30)
      assert.ok(byTestId(m.container, 'merge-section-note') === null, 'A 的降级提示不许长到 B 的卡上')
      assert.ok(byTestId(m.container, 'merge-command-selectable') === null, 'A 的命令不许渲染成 B 的可选中文本')
      assert.ok(byTestId(m.container, 'merge-copied') === null)

      // Resolve branch on a fresh mount: no "copied" receipt for B either.
      const ok = mergeHarness()
      const m2 = await mountMergeArea(summaryOf(), ok)
      await click(byTestId<HTMLButtonElement>(m2.container, 'merge-copy-command-only'), 30)
      assert.equal(clip.pending.length, 2, 'second mount really reached the clipboard')
      await m2.update(mergeAreaElement('session-other', summaryOf(), ok))
      await settle(20)
      await act(async () => { clip.pending[1]?.resolve() })
      await settle(30)
      assert.ok(byTestId(m2.container, 'merge-copied') === null, 'A 的「已复制」不许长到 B 的卡上')
      assert.ok(byTestId(m2.container, 'merge-command-selectable') === null)
      await m.unmount()
      await m2.unmount()
    } finally {
      clip.restore()
    }
  })

  test('㉑ 卸载后到达的预览不许再写剪贴板（在途请求随组件作废）', async () => {
    const clip = controlledClipboard()
    try {
      const pending = deferred<unknown>()
      const stubs = mergeHarness({ preview: () => pending.promise as never })
      const m = await mountMergeArea(summaryOf(), stubs)
      await click(byTestId<HTMLButtonElement>(m.container, 'merge-copy-command-only'), 30)
      assert.equal(clip.writes.length, 0, '预览还没回包，剪贴板一次都没被写')

      await m.unmount()
      await act(async () => {
        pending.resolve({
          ok: true as const,
          value: previewSnapshot('session-merge', {
            commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-merge',
          }),
        })
      })
      await settle(30)
      assert.deepEqual(clip.writes, [], '组件已经卸载：这条回答连剪贴板都不许碰')
    } finally {
      clip.restore()
    }
  })

  test('㉒ transport 直接 reject 时复位 previewing/busy 并把宿主错误原文带上（不卡死、不吞细节）', async () => {
    const previewStubs = mergeHarness({ preview: () => Promise.reject(new Error('socket closed')) })
    const m = await mountMergeArea(summaryOf(), previewStubs)
    await click(targetButton(m.container, 'dev'), 30)
    assert.equal(byTestId(m.container, 'merge-previewing'), null, 'in-flight notice is cleared, not stuck')
    const error = byTestId(m.container, 'merge-section-error')
    assert.ok(error !== null, 'a rejected transport is reported, never swallowed')
    // The reason has to stay observable: a fixed token threw away the only text
    // that says WHICH transport failure this was.
    assert.ok(text(error).includes('socket closed'), text(error))
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, 'no dialog without a preview')
    assert.equal(
      (targetButton(m.container, 'dev') as HTMLButtonElement | null)?.disabled,
      false,
      'the target button is usable again',
    )
    await m.unmount()

    // The same contract for the write path: a rejected apply must unlock.
    const applyStubs = mergeHarness({ apply: () => Promise.reject(new Error('socket closed')) })
    const m2 = await mountMergeArea(summaryOf(), applyStubs)
    await click(targetButton(m2.container, 'dev'), 30)
    await click(confirmButton(m2.container), 30)
    const dialog = byTestId(m2.container, 'merge-confirm-dialog')
    assert.ok(dialog !== null, 'the dialog stays open for a retry')
    const applyError = byTestId(m2.container, 'merge-apply-error')
    assert.ok(applyError !== null, 'the failed write is reported')
    assert.ok(text(applyError).includes('socket closed'), text(applyError))
    assert.equal(confirmButton(m2.container)?.disabled, false, 'the confirm button is not locked forever')
    await m2.unmount()
  })

  // …and when the rejection carries no message at all (an empty `Error`, or a
  // non-Error throw), the reason must be a LOCALIZED fallback sentence: a Chinese
  // card that prints an English token is the one sentence the dictionaries exist
  // to prevent.
  test('㉒b 空消息的 transport 失败渲染本地化兜底文案（读/写两条路径）', async () => {
    const zh = makeKit('zh')
    const previewStubs = mergeHarness({ preview: () => Promise.reject(new Error('')) })
    const m = await mountMergeArea(summaryOf(), previewStubs, zh.t)
    await click(targetButton(m.container, 'dev'), 30)
    const error = byTestId(m.container, 'merge-section-error')
    assert.ok(error !== null, 'a rejected transport is still reported')
    assert.ok(text(error).includes(DICT_ZH['merge.transportError']), text(error))
    assert.equal(text(error).includes('transport error'), false, 'no hard-coded English reason in the card')
    await m.unmount()

    const applyStubs = mergeHarness({ apply: () => Promise.reject(new Error('   ')) })
    const m2 = await mountMergeArea(summaryOf(), applyStubs, zh.t)
    await click(targetButton(m2.container, 'dev'), 30)
    await click(confirmButton(m2.container), 30)
    const applyError = byTestId(m2.container, 'merge-apply-error')
    assert.ok(applyError !== null)
    assert.ok(text(applyError).includes(DICT_ZH['merge.transportError']), text(applyError))
    assert.equal(confirmButton(m2.container)?.disabled, false)
    await m2.unmount()
  })

  test('㉓ applyMerge 在途时 Escape 不关窗、不解锁；回包后正常关闭', async () => {
    const pending = deferred<unknown>()
    const stubs = mergeHarness({ apply: () => pending.promise as never })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 30)
    await click(confirmButton(m.container), 30)
    assert.equal(stubs.applies.length, 1, 'the merge really is in flight')
    assert.equal(confirmButton(m.container)?.disabled, true, 'busy locks the confirm button')

    await keydown('Escape')
    await settle(30)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'Escape must not close a busy dialog')
    assert.equal(confirmButton(m.container)?.disabled, true, 'and must not unlock it either')

    await act(async () => {
      pending.resolve({
        ok: true as const,
        value: {
          sessionId: 'session-merge',
          applied: {
            mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev',
            preview: previewOf(),
          },
        },
      })
    })
    await settle(30)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, 'a successful merge closes the dialog')
    assert.ok(byTestId(m.container, 'merge-applied-badge') !== null, 'and the receipt is shown')
    await m.unmount()
  })

  // R3 P2-4 ① · 取消不是「关掉一个 div」，而是作废这一代请求：`writeText` 是异步
  // 的，回包时弹窗已经不在了，可旧实现仍然 `setCopied`/`setSectionNote`，于是被
  // 取消的卡片上冒出「已复制」或降级 textarea。
  test('㉔ 取消弹窗作废在途的剪贴板回调（不冒「已复制」，也不降级成可选中文本）', async () => {
    const clip = controlledClipboard()
    try {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf(), stubs)
      await click(targetButton(m.container, 'dev'), 60)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'the dialog really opened')
      await click(byTestId(m.container, 'merge-copy-command'), 30)
      assert.equal(clip.pending.length, 1, 'the dialog really handed the command to the clipboard')
      await click(byTestId(m.container, 'merge-cancel'), 30)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, 'cancel closes the dialog')
      await act(async () => { clip.pending[0]?.resolve() })
      await settle(40)
      assert.ok(byTestId(m.container, 'merge-copied') === null, 'a cancelled dialog must not paint a receipt')
      assert.ok(byTestId(m.container, 'merge-command-selectable') === null)

      // The failure branch must not paint the fallback textarea either.
      await click(targetButton(m.container, 'dev'), 60)
      await click(byTestId(m.container, 'merge-copy-command'), 30)
      assert.equal(clip.pending.length, 2, 'the second dialog reached the clipboard too')
      await click(byTestId(m.container, 'merge-cancel'), 30)
      await act(async () => { clip.pending[1]?.reject(new Error('clipboard denied')) })
      await settle(40)
      assert.ok(byTestId(m.container, 'merge-command-selectable') === null, 'no fallback textarea after a cancel')
      assert.ok(byTestId(m.container, 'merge-section-note') === null, 'and no fallback note either')
      // A fresh dialog in the SAME session is not poisoned by the bump.
      await click(targetButton(m.container, 'dev'), 60)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'the next preview still works')
      await m.unmount()
    } finally {
      clip.restore()
    }
  })

  // R3 P2-4 ② · `mergeSectionOf(summary)` 翻假会让整个区域 `return null` 隐藏，但
  // `useEscapeClose(dialogOpen, …)` 仍拿着 `dialogOpen === true`：下一次全局 Escape
  // 被一张看不见的卡片吞掉，而在途的 `copyOnly` 回包照样写剪贴板。
  test('㉕ 卡片隐藏时作废在途请求，且不再吞掉 Escape', async () => {
    const disappeared = summaryOf({ worktreeMissing: true })
    // A bubble-phase probe: the hook stops the event in its CAPTURE phase on
    // window, so a listener that never runs proves Escape is still being eaten
    // for a card that is no longer on screen.
    const escapes: string[] = []
    const probe = (event: KeyboardEvent): void => { if (event.key === 'Escape') escapes.push(event.key) }
    window.addEventListener('keydown', probe)
    const clip = controlledClipboard()
    try {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf(), stubs)
      await click(targetButton(m.container, 'dev'), 60)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'the dialog really opened')

      await m.update(mergeAreaElement('session-merge', disappeared, stubs))
      await settle(30)
      assert.equal(byTestId(m.container, 'merge-section'), null, 'the whole merge area is gone')

      escapes.length = 0
      await keydown('Escape', document.body)
      assert.deepEqual(escapes, ['Escape'], 'a hidden card must not swallow the next global Escape')

      // The other half: a `copyOnly` preview that lands after the card vanished
      // must not reach the clipboard.
      const pending = deferred<unknown>()
      const stubs2 = mergeHarness({ preview: () => pending.promise as never })
      const m2 = await mountMergeArea(summaryOf(), stubs2)
      await click(byTestId<HTMLButtonElement>(m2.container, 'merge-copy-command-only'), 30)
      assert.equal(clip.writes.length, 0, 'the preview has not answered yet')
      await m2.update(mergeAreaElement('session-merge', disappeared, stubs2))
      await settle(20)
      await act(async () => {
        pending.resolve({
          ok: true as const,
          value: previewSnapshot('session-merge', {
            commandPreview: 'git -C "/repo/dev" merge --no-ff guard/run-merge',
          }),
        })
      })
      await settle(30)
      assert.deepEqual(clip.writes, [], 'a card that left the screen must not write the clipboard')
      await m.unmount()
      await m2.unmount()
    } finally {
      window.removeEventListener('keydown', probe)
      clip.restore()
    }
  })

  // R4 A4 ① · ㉔ 只证明「取消**之后**才 reject 的回包被丢弃」。这里钉的是另一半：
  // 弹窗内点「复制」→ `writeText` **先**失败 → `setSectionNote('无法写入剪贴板…')`
  // 已经落在卡片上 → 再点「取消」。`closeDialog` 当时清了 `copied` 却没清
  // `sectionNote`，于是被取消的卡片上永久留着一句「无法写入剪贴板」。
  test('㉖ 弹窗内复制失败后取消：降级提示随取消一起消失', async () => {
    const clip = controlledClipboard()
    try {
      const stubs = mergeHarness()
      const m = await mountMergeArea(summaryOf(), stubs)
      await click(targetButton(m.container, 'dev'), 60)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'the dialog really opened')
      await click(byTestId(m.container, 'merge-copy-command'), 20)
      assert.equal(clip.pending.length, 1, 'the dialog handed the command to the clipboard')

      // The rejection lands BEFORE the cancel: the note is really on screen.
      await act(async () => { clip.pending[0]?.reject(new Error('clipboard denied')) })
      await settle(40)
      const note = byTestId(m.container, 'merge-section-note')
      assert.ok(note !== null, 'the fallback is reported first')
      assert.ok(text(note).includes(DICT_EN['merge.copyFallback']), text(note))
      assert.ok(byTestId(m.container, 'merge-dialog-command-selectable') !== null, 'and the command is selectable')

      await click(byTestId(m.container, 'merge-cancel'), 30)
      assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null, 'cancel closes the dialog')
      assert.ok(byTestId(m.container, 'merge-section-note') === null, 'a cancelled dialog leaves no clipboard scar')
      assert.ok(byTestId(m.container, 'merge-dialog-command-selectable') === null)
      await m.unmount()
    } finally {
      clip.restore()
    }
  })

  // R4 A4 ② · 取消是**清场**，不是留疤：卡片级的 `sectionError` 也一样。
  //
  // 说明（写在这里以免后来者误读「为什么不是 openTarget」）：`openTarget` 失败时
  // 会 `setOpenBranch(null)`，弹窗当场关掉，人根本没有「取消」可点。所以「弹窗
  // 开着 + sectionError 可见」的真实入口是弹窗打开后「仅复制合并命令」的失败
  // 回包 —— 它只写 `sectionError`，不动 `openBranch`。那正是取消必须收走的诊断。
  test('㉗ 取消是清场：sectionError 取消前必须可见，取消后不留疤', async () => {
    let failCopyPreview = false
    const stubs = mergeHarness({
      preview: () => failCopyPreview
        ? Promise.resolve({ ok: false as const, code: 'redline/internal', message: 'copy preview exploded' })
        : Promise.resolve({ ok: true as const, value: previewSnapshot('session-merge') }),
    })
    const m = await mountMergeArea(summaryOf(), stubs)
    await click(targetButton(m.container, 'dev'), 60)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'the dialog really opened')

    failCopyPreview = true
    await click(byTestId(m.container, 'merge-copy-command-only'), 40)
    const error = byTestId(m.container, 'merge-section-error')
    assert.ok(error !== null, 'the failure is visible first')
    assert.ok(text(error).includes('copy preview exploded'), text(error))
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') !== null, 'and the dialog is still open to be cancelled')

    await click(byTestId(m.container, 'merge-cancel'), 30)
    assert.ok(byTestId(m.container, 'merge-confirm-dialog') === null)
    assert.ok(byTestId(m.container, 'merge-section-error') === null, 'cancel wipes the card-level diagnosis too')
    await m.unmount()
  })
})

// ── T4-C5/C6 · 文案精简 + 迁移弹窗 L0 开放 DSH 工作树 ────────────────────────
describe('T4-C5 · 工作树文案精简（zh/en 同步，旧冗长片段不残留）', () => {
  const OLD_ZH = [
    '在 DSH 工作树中运行（共享 .agents/worktrees 池，归档自动回收）',
    '由 DSH 的 worktrees 服务创建独立检出：它写在共享池里，会话归档时自动回收。提交不会自动合入，完成后在状态卡里确认合并。',
    '在当前工作区的 .guard/worktrees/<runId> 建隔离检出与 guard/<runId> 分支（该目录已本地忽略，不会进提交；会话仍归当前工作区，运行目录切到检出），提交不会自动合入，完成后需手动 merge。',
  ]
  const OLD_EN = [
    'Run in a DSH worktree (shared .agents/worktrees pool, auto-reclaimed on archive)',
    'it lives in the shared pool and is reclaimed when the session is archived',
    'no new DSH workspace — the session stays grouped under this workspace and its working directory moves to the checkout',
  ]

  test('C5 zh/en 四段文案都变短，且关键含义（共享池/归档回收/不会自动合入）保留', () => {
    for (const old of OLD_ZH) assert.equal(Object.values(DICT_ZH).includes(old), false, `旧中文片段必须消失：${old}`)
    for (const old of OLD_EN) assert.equal(Object.values(DICT_EN).includes(old), false, `旧英文片段必须消失：${old}`)

    const oldZhLengths = [OLD_ZH[0].length, OLD_ZH[1].length, OLD_ZH[2].length]
    const newZh = [DICT_ZH['worktree.dsh']!, DICT_ZH['worktree.dshHint']!, DICT_ZH['worktree.pluginHint']!]
    newZh.forEach((copy, index) => {
      assert.ok(copy.length < oldZhLengths[index]!, `${copy} 必须比旧文案更短`)
    })

    assert.ok(DICT_ZH['worktree.dsh']!.includes('DSH 工作树'))
    assert.ok(DICT_ZH['worktree.dshHint']!.includes('共享池'), '保留「共享池」')
    assert.ok(DICT_ZH['worktree.dshHint']!.includes('归档'), '保留「归档回收」')
    assert.ok(DICT_ZH['worktree.dshHint']!.includes('不会自动合入'), '保留「不会自动合并」')
    assert.ok(DICT_ZH['worktree.plugin']!.includes('兼容模式'))
    assert.ok(DICT_ZH['worktree.pluginHint']!.includes('.guard/worktrees'))
    assert.ok(DICT_ZH['worktree.pluginHint']!.includes('不会自动合入'))

    assert.ok(DICT_EN['worktree.dshHint']!.includes('shared pool'))
    assert.ok(DICT_EN['worktree.dshHint']!.toLowerCase().includes('archiv'))
    assert.ok(DICT_EN['worktree.dshHint']!.includes('not merged back'))
    assert.ok(DICT_EN['worktree.pluginHint']!.includes('not merged back'))
  })

  test('E1 新增 key 同时写进 zh/en 字典（SSOT 是 i18n.ts，不是 locale/*.json）', () => {
    const added = [
      'worktree.dirtyTitle', 'worktree.dirtyHint', 'worktree.dirtyMore', 'worktree.dirtyNoList',
      'worktree.recheck', 'worktree.rechecking', 'worktree.dirtyBlocked', 'worktree.l0NeedsService',
      'merge.targetOrigin',
    ]
    for (const key of added) {
      assert.equal(typeof DICT_ZH[key], 'string', `${key} 缺中文`)
      assert.equal(typeof DICT_EN[key], 'string', `${key} 缺英文`)
      assert.ok((DICT_ZH[key] ?? '').length > 0 && (DICT_EN[key] ?? '').length > 0, `${key} 不许空文案`)
    }
    assert.equal(Object.keys(DICT_ZH).length, Object.keys(DICT_EN).length, 'zh/en 键集必须一一对应')
  })
})

describe('T4-C6 · 迁移弹窗 L0 可选 DSH 工作树', () => {
  async function pickBase(root: ParentNode, branch: string): Promise<void> {
    const select = query<HTMLSelectElement>(root, '[data-redline-anchor-worktree-from]')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(select, branch)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  test('C6 服务可用 → L0 显示 DSH 工作树开关与基础分支；plan/start/preflight 都带 worktree+worktreeFrom', async () => {
    const plans: unknown[][] = []
    const starts: unknown[][] = []
    const preflights: GuardPreflightInput[] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({ ok: true as const, value: REPO_WITH_DSH }),
      plan: (...args: unknown[]) => {
        plans.push(args)
        return Promise.resolve({ ok: true as const, value: PLAN })
      },
      start: (...args: unknown[]) => {
        starts.push(args)
        return Promise.resolve({
          ok: true as const,
          value: { label: 'x', prompt: 'p', carriedSeqs: [], started: null },
        })
      },
      preflight: (input: GuardPreflightInput) => {
        preflights.push(input)
        return Promise.resolve({ ok: true as const, value: { ok: true as const, checks: [], elapsedMs: 3, exam: EXAM_GREEN } })
      },
    })
    const dialog = await openChildDialog(m)
    await settle(80)

    const row = byTestId(dialog, 'anchor-worktree-row')
    assert.ok(row !== null, 'L0 在服务可用时必须显示工作树开关')
    assert.ok(text(row).includes(DICT_EN['worktree.dsh']), 'L0 只能走 DSH 原生池，文案必须是 DSH 那份')
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, false)
    assert.equal(box.checked, false, 'L0 的开关是**可选**，默认不勾')
    await click(box)
    assert.equal(box.checked, true)
    assert.ok(byTestId(dialog, 'anchor-worktree-base') !== null, '勾选后出现基础分支选择器')
    await pickBase(dialog, 'main')
    await settle(320)

    const latestPlan = plans.at(-1) ?? []
    assert.equal(latestPlan.length, 6, 'L0 预览要把工作树意图作为第 6 个参数发出去')
    assert.deepEqual(latestPlan[5], { worktree: true, worktreeFrom: 'main' })
    assert.equal(latestPlan[3], undefined, 'L0 不许被误升成 L1/L2')
    assert.equal(latestPlan[4], undefined, 'L0 没有 guardRunId')

    await click(query<HTMLButtonElement>(dialog, '[data-redline-confirm-ok]'), 120)
    assert.equal(preflights.length, 1, 'L0 勾了工作树也必须跑 worktree.service 体检')
    assert.equal(preflights[0]?.worktree, true)
    assert.equal(preflights[0]?.worktreeFrom, 'main')
    assert.equal(starts.length, 1)
    const args = starts[0] ?? []
    assert.equal(args.length, 9, '意图走最后一个位置参数，中间只放 undefined')
    assert.deepEqual(args[8], { worktree: true, worktreeFrom: 'main' })
    assert.equal(args[6], undefined, 'L0 不带档位')
    assert.equal(args[7], undefined, 'L0 不带 guardRunId')
    await m.unmount()
  })

  test('C6b 服务不可用 → L0 开关禁用并说明原因，绝不发工作树意图', async () => {
    const plans: unknown[][] = []
    const m = await openCard({
      readRepo: () => Promise.resolve({
        ok: true as const,
        value: { isGit: true, branch: 'dev', localBranches: ['main', 'dev'], worktreeServiceAvailable: false },
      }),
      plan: (...args: unknown[]) => {
        plans.push(args)
        return Promise.resolve({ ok: true as const, value: PLAN })
      },
    })
    const dialog = await openChildDialog(m)
    await settle(80)
    const box = query<HTMLInputElement>(dialog, '[data-redline-anchor-supervisor-worktree]')
    assert.equal(box.disabled, true, 'L0 没有兼容回落，缺服务就必须禁用')
    const reason = byTestId(dialog, 'anchor-worktree-disabled')
    assert.ok(reason !== null, '禁用必须说明原因')
    assert.ok(text(reason).includes(DICT_EN['worktree.l0NeedsService']))
    await click(box)
    assert.equal(box.checked, false, '禁用的开关不能被勾上')
    await settle(320)
    const latestPlan = plans.at(-1) ?? []
    assert.equal(latestPlan.length, 5, '不许发出工作树意图')
    assert.equal(latestPlan[3], undefined)
    await m.unmount()
  })
})

// ── T4-D · 完工合并卡「合并回原分支」置顶 ────────────────────────────────────
describe('T4-D · 完工合并卡的 originBranch 强调', () => {
  test('D1 首目标 === originBranch → 「合并回原分支」+ 强调 class/data，其余目标保持旧文案', async () => {
    const stubs = mergeHarness()
    const m = await mountMergeArea(
      summaryOf({ originBranch: 'dev', mergeTargets: [{ branch: 'dev' }, { branch: 'main', checkedOutAt: '/repo/main' }] }),
      stubs,
    )
    const dev = targetButton(m.container, 'dev')
    assert.ok(dev !== null)
    assert.equal(text(dev), DICT_EN['merge.targetOrigin'].replace('{branch}', 'dev'))
    assert.equal(dev.getAttribute('data-redline-merge-origin'), '1', '稳定的 data 属性（样式与测试共用）')
    assert.ok(dev.className.includes('redline-merge-target-origin'), '强调样式类')

    const main = targetButton(m.container, 'main')
    assert.ok(main !== null)
    assert.equal(text(main), DICT_EN['merge.target'].replace('{branch}', 'main'), '其余目标仍是旧文案')
    assert.equal(main.getAttribute('data-redline-merge-origin'), null)
    assert.equal(main.className.includes('redline-merge-target-origin'), false)
    await m.unmount()
  })

  test('D2 originBranch 缺席 / 不在首位 / 与首目标不同 → 全部按钮保持旧文案', async () => {
    const cases: { label: string; summary: WorktreeMergeSummary }[] = [
      { label: '老台账没有 originBranch', summary: summaryOf({}) },
      {
        label: 'originBranch 与首目标不同',
        summary: summaryOf({ originBranch: 'release/1.x', mergeTargets: [{ branch: 'dev' }, { branch: 'main' }] }),
      },
      {
        label: 'originBranch 不是首位',
        summary: summaryOf({ originBranch: 'dev', mergeTargets: [{ branch: 'main' }, { branch: 'dev' }] }),
      },
      {
        label: 'originBranch 是空串（不是分支）',
        summary: summaryOf({ originBranch: '', mergeTargets: [{ branch: 'dev' }] }),
      },
    ]
    for (const testCase of cases) {
      const stubs = mergeHarness()
      const m = await mountMergeArea(testCase.summary, stubs)
      for (const target of testCase.summary.mergeTargets ?? []) {
        const button = targetButton(m.container, target.branch)
        assert.ok(button !== null, `${testCase.label}: 目标 ${target.branch} 仍在`)
        assert.equal(text(button), DICT_EN['merge.target'].replace('{branch}', target.branch), testCase.label)
        assert.equal(button.getAttribute('data-redline-merge-origin'), null, testCase.label)
      }
      assert.equal(allByTestId(m.container, 'merge-target-origin').length, 0)
      await m.unmount()
    }
  })

  test('D3 已合并徽标 / 无目标 / worktreeMissing 的既有渲染不变', async () => {
    const mergedSummary = summaryOf({
      originBranch: 'dev',
      merged: {
        from: 'guard/run-merge', fromSha: 'abc1234', to: 'dev', toSha: 'def5678',
        mergeSha: 'fedcba9', at: 1_700_000_000_000,
      },
    })
    const m = await mountMergeArea(mergedSummary, mergeHarness())
    assert.ok(byTestId(m.container, 'merge-applied-badge') !== null, '已合并徽标照旧')
    assert.equal(allByTestId(m.container, 'merge-target-dev').length, 0, '已合并就不再给目标按钮')
    await m.unmount()

    const empty = await mountMergeArea(summaryOf({ originBranch: 'dev', mergeTargets: [] }), mergeHarness())
    assert.ok(byTestId(empty.container, 'merge-no-targets') !== null, '没有目标时仍然是那句话')
    await empty.unmount()
  })
})

// ---------------------------------------------------------------------------
// Q5/Q10/Q12 · 合并之后的显式清理入口（docs/26 §二十二）
//
// 只看三件事：按钮在什么时候出现、第一次点击是不是安全的那个版本、脏被拒绝之后
// 会不会给出一次明确的二次确认。
// ---------------------------------------------------------------------------

describe('explicit worktree cleanup (docs/26 §二十二)', () => {
  test('Q12 the button appears only after a merge, before cleaning, and only with a worktree', async () => {
    const merged = { merged: { from: 'guard/run-merge', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 } }

    // 已合并 + 未清理 + 有工作树 → 有按钮。
    const offered = await mountMergeArea(summaryOf(merged), mergeHarness())
    assert.ok(byTestId(offered.container, 'cleanup-run') !== null, '合并之后必须能清理')
    assert.equal(byTestId(offered.container, 'cleanup-done'), null)

    // 已清理 → 只显示状态，不再给按钮。
    const cleaned = await mountMergeArea(summaryOf({
      ...merged,
      cleaned: { at: 9, worktreeRemoved: true, branchDeleted: true, deletedTags: [] },
    }), mergeHarness())
    assert.equal(byTestId(cleaned.container, 'cleanup-run'), null, '已清理的运行不再提供按钮')
    assert.ok(byTestId(cleaned.container, 'cleanup-done') !== null, '清理过就要说出来')

    // 没有工作树的运行 → 没有可清理的对象，也就没有按钮。
    const noWorktree = await mountMergeArea(
      summaryOf({ ...merged, worktreeBranch: undefined, worktreeMode: undefined }),
      mergeHarness(),
    )
    assert.equal(byTestId(noWorktree.container, 'cleanup-run'), null, '没有工作树就没有可清理的对象')
  })

  test('Q5/Q10 the first click is never forced; a dirty refusal offers one explicit confirmation', async () => {
    const stubs = mergeHarness({
      cleanup: async (_sessionId, input) => (input.force === true
        ? { ok: true as const, value: { alreadyClean: false } }
        : { ok: false as const, code: 'redline/badRequest', message: '检出里还有 1 个未提交的改动（dirty）；未提交：uncommitted.txt' }),
    })
    const m = await mountMergeArea(summaryOf({ merged: {
      from: 'guard/run-merge', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1,
    } }), stubs)

    await click(byTestId(m.container, 'cleanup-run'), 10)
    await settle(20)
    assert.deepEqual(stubs.cleanups[0]?.input, { runId: 'run-merge' }, '第一次点击绝不带 force')
    assert.ok(byTestId(m.container, 'cleanup-error') !== null, '拒绝原因要看得见')

    // 脏是唯一会多给一个按钮的拒绝：人看过清单之后可以二次确认。
    const force = byTestId(m.container, 'cleanup-run-force')
    assert.ok(force !== null, '脏被拒绝之后必须给一次明确的二次确认')
    await click(force, 10)
    await settle(20)
    assert.deepEqual(stubs.cleanups[1]?.input, { runId: 'run-merge', force: true })
    assert.equal(stubs.refreshes > 0, true, '成功之后让卡片重新读一次宿主状态')
  })
})

describe('r7 · 合并/清理动作 token 释放与异常路径', () => {
  test('cleanup 同步 throw 与 rejected Promise 都释放 token、复位 busy 并显示错误原文', async () => {
    const merged = {
      merged: { from: 'guard/run-merge', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
    }
    let call = 0
    let ended = 0
    const m = await mount(h(WorktreeMergeArea, {
      sessionId: 'session-merge-token-release',
      summary: summaryOf(merged),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot('session-merge-token-release') }),
      applyMerge: () => Promise.resolve({
        ok: true as const,
        value: {
          sessionId: 'session-merge-token-release',
          applied: { mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev' },
        } as unknown as MergeAppliedSnapshot,
      }),
      cleanup: (() => {
        call += 1
        if (call === 1) throw new Error('sync boom')
        return Promise.reject(new Error('async boom'))
      }) as never,
      onActionStart: () => {},
      onActionEnd: () => { ended += 1 },
    }))
    try {
      const cleanupBtn = (): HTMLButtonElement => byTestId<HTMLButtonElement>(m.container, 'cleanup-run') as HTMLButtonElement
      await click(cleanupBtn(), 10)
      await settle(20)
      assert.equal(call, 1, '第一次点击调用 cleanup')
      assert.equal(ended, 1, '同步 throw 后 token 仍被释放（onActionEnd 收到当前代 token）')
      assert.equal(cleanupBtn().disabled, false, '同步 throw 后清理按钮复位可用')
      assert.match(text(byTestId(m.container, 'cleanup-error') as HTMLElement), /sync boom/, '同步 throw 的错误原文必须可见')
      await click(cleanupBtn(), 10)
      await settle(20)
      assert.equal(call, 2, '第二次点击再次调用 cleanup')
      assert.equal(ended, 2, 'rejected Promise 后 token 仍被释放')
      assert.equal(cleanupBtn().disabled, false, 'rejected Promise 后清理按钮复位可用')
      assert.match(text(byTestId(m.container, 'cleanup-error') as HTMLElement), /async boom/, 'rejected Promise 的错误原文必须可见')
    } finally {
      await m.unmount()
    }
  })

  test('applyMerge 同步 throw 也释放 token、复位 busy 并显示错误原文', async () => {
    const merged = {
      merged: { from: 'guard/run-merge', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
    }
    let ended = 0
    const m = await mount(h(WorktreeMergeArea, {
      sessionId: 'session-merge-apply-sync-throw',
      summary: summaryOf({ ...merged, merged: undefined }),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot('session-merge-apply-sync-throw') }),
      applyMerge: (() => { throw new Error('apply sync boom') }) as never,
      cleanup: () => Promise.resolve({ ok: true as const, value: { alreadyClean: false } }),
      onActionStart: () => {},
      onActionEnd: () => { ended += 1 },
    }))
    try {
      await click(targetButton(m.container, 'dev') as HTMLElement, 10)
      await settle(20)
      const confirm = confirmButton(document.body)
      assert.ok(confirm !== null, '预览弹窗必须打开')
      await click(confirm, 10)
      await settle(20)
      assert.equal(ended, 1, 'applyMerge 同步 throw 后 token 仍被释放')
      const error = byTestId(document.body, 'merge-apply-error')
      assert.ok(error !== null, '同步 throw 的错误必须显示')
      assert.match(text(error as HTMLElement), /apply sync boom/)
      const confirmAfter = confirmButton(document.body) as HTMLButtonElement
      assert.equal(confirmAfter.disabled, false, '同步 throw 后确认按钮不被 busy 卡死')
    } finally {
      await m.unmount()
    }
  })

  test('同会话 run 切换后 A 的迟到清理回包不得复位 B 的 busy/错误（代次丢弃）', async () => {
    const merged = {
      merged: { from: 'guard/run-A', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
    }
    const pending = new Map<string, Deferred<{ ok: true; value: { alreadyClean: boolean } } | { ok: false; code: string; message: string }>>()
    const started: MergeActionToken[] = []
    const ended: MergeActionToken[] = []
    const cleanup = ((_sid: string, input: { runId: string }) => {
      const d = deferred<{ ok: true; value: { alreadyClean: boolean } } | { ok: false; code: string; message: string }>()
      pending.set(input.runId, d)
      return d.promise
    }) as never
    const render = (runId: string): ReactElement => h(WorktreeMergeArea, {
      sessionId: 'session-run-switch',
      summary: summaryOf({ runId, ...merged }),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot('session-run-switch') }),
      applyMerge: () => Promise.resolve({
        ok: true as const,
        value: { sessionId: 'session-run-switch', applied: { mergeSha: 'abc1234def5678', sourceBranch: `guard/${runId}`, targetBranch: 'dev' } } as unknown as MergeAppliedSnapshot,
      }),
      cleanup,
      onActionStart: (token) => { started.push(token) },
      onActionEnd: (token) => { ended.push(token) },
    })
    const m = await mount(render('run-A'))
    try {
      const cleanupBtn = (): HTMLButtonElement => byTestId<HTMLButtonElement>(m.container, 'cleanup-run') as HTMLButtonElement
      await click(cleanupBtn(), 10)
      assert.ok(pending.has('run-A'), 'run-A 的清理请求在途')
      assert.equal(started.length, 1, 'run-A 清理进入 onActionStart 一次')
      assert.equal(started[0]?.sessionId, 'session-run-switch', 'token 记录发起会话')
      assert.equal(started[0]?.runId, 'run-A', 'token 记录发起 run')
      assert.equal(cleanupBtn().disabled, true)
      // 同一会话切到 run-B：旧 cleanupBusy 必须随 run 变化清掉，B 可以发起自己的清理。
      await m.update(render('run-B'))
      await settle(10)
      assert.equal(cleanupBtn().disabled, false, '换 run 后旧 cleanupBusy 必须复位')
      await click(cleanupBtn(), 10)
      assert.ok(pending.has('run-B'), 'run-B 的清理请求在途')
      assert.equal(started.length, 2, 'run-B 清理进入 onActionStart 一次')
      assert.equal(started[1]?.runId, 'run-B', 'run-B token 记录自己的 run')
      assert.equal(started[1]?.generation !== started[0]?.generation, true, '换 run 推进了总线代次')
      assert.equal(cleanupBtn().disabled, true, 'B 清理在途时按钮禁用')
      assert.equal(text(cleanupBtn()), DICT_EN['merge.cleaning'], 'B 显示清理进行中')
      // A 的迟到拒绝回包：不得清掉 B 的 busy，也不得把 A 的拒绝文案画到 B 上。
      await act(async () => {
        pending.get('run-A')?.resolve({ ok: false, code: 'redline/dirty', message: 'A dirty' })
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(cleanupBtn().disabled, true, 'A 迟到回包后 B 仍必须禁用')
      assert.equal(text(cleanupBtn()), DICT_EN['merge.cleaning'], 'B 仍显示清理进行中')
      assert.equal(byTestId(m.container, 'cleanup-error'), null, 'A 的拒绝文案不得落在 B 上')
      assert.equal(byTestId(m.container, 'cleanup-run-force'), null, 'A 的 dirty 态不得落到 B 上')
      assert.equal(ended.length, 0, 'A 迟到结算的旧代 token 不得回调 onActionEnd')
      // B 自己的成功回包正常解除禁用。
      await act(async () => {
        pending.get('run-B')?.resolve({ ok: true, value: { alreadyClean: false } })
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      assert.equal(cleanupBtn().disabled, false, 'B 自己结算后按钮恢复可用')
      assert.equal(byTestId(m.container, 'cleanup-error'), null, 'B 自己成功不出现错误')
      assert.equal(ended.length, 1, '只有 B 自己的结算才回调 onActionEnd')
      assert.equal(ended[0]?.sessionId, 'session-run-switch', 'onActionEnd 收到发起会话')
      assert.equal(ended[0]?.runId, 'run-B', 'onActionEnd 收到的是 B 的 run token')
      assert.equal(ended[0]?.generation, started[1]?.generation, 'onActionEnd 收到当前代 token')
      assert.equal(ended[0], started[1], 'onActionEnd 收到的是 B 的 owner token 本体')
    } finally {
      await m.unmount()
    }
  })
})

describe('r8 · 共享写动作锁与 handler 入口拒绝（P2-2）', () => {
  test('共享写锁在途时 cleanup 按钮禁用，绕过 disabled 点击也在 handler 入口被拒绝', async () => {
    const sessionId = 'session-r8-handler-cleanup'
    const merged = {
      merged: { from: 'guard/run-merge', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
    }
    let cleanups = 0
    const token = startMergeAction(sessionId, 'run-merge')
    const m = await mount(h(WorktreeMergeArea, {
      sessionId,
      summary: summaryOf(merged),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot(sessionId) }),
      applyMerge: () => Promise.resolve({ ok: true as const, value: { sessionId, applied: { mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev' } } as unknown as MergeAppliedSnapshot }),
      cleanup: (() => { cleanups += 1; return Promise.resolve({ ok: true as const, value: { alreadyClean: false } }) }) as never,
    }))
    try {
      const cleanupBtn = byTestId<HTMLButtonElement>(m.container, 'cleanup-run')
      assert.ok(cleanupBtn !== null, '已合并未清理必须有清理入口')
      assert.equal(cleanupBtn.disabled, true, '共享写锁在途时清理按钮禁用')
      // 绕过 disabled：handler 入口必须同步复查共享锁，不能只靠按钮属性。
      cleanupBtn.disabled = false
      await click(cleanupBtn, 10)
      assert.equal(cleanups, 0, '绕过 disabled 点击也必须在 handler 入口被拒绝')
      await act(async () => { endMergeAction(token) })
      await settle(10)
      assert.equal(cleanupBtn.disabled, false, '共享锁结算后清理按钮恢复可用')
      await click(cleanupBtn, 10)
      assert.equal(cleanups, 1, '共享锁释放后清理才真正发出')
    } finally {
      endMergeAction(token)
      await m.unmount()
    }
  })

  test('共享写锁在途时 confirmMerge 按钮禁用，绕过 disabled 点击也在 handler 入口被拒绝', async () => {
    const sessionId = 'session-r8-handler-merge'
    let applies = 0
    const m = await mount(h(WorktreeMergeArea, {
      sessionId,
      summary: summaryOf({ merged: undefined }),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot(sessionId) }),
      applyMerge: (() => {
        applies += 1
        return Promise.resolve({ ok: true as const, value: { sessionId, applied: { mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev' } } as unknown as MergeAppliedSnapshot })
      }) as never,
      cleanup: (() => Promise.resolve({ ok: true as const, value: { alreadyClean: false } })) as never,
    }))
    let token: MergeActionToken | null = null
    try {
      await click(targetButton(m.container, 'dev') as HTMLElement, 10)
      const confirm = confirmButton(document.body)
      assert.ok(confirm !== null, '预览弹窗必须打开')
      await act(async () => { token = startMergeAction(sessionId, 'run-merge') })
      await settle(10)
      const confirmBusy = confirmButton(document.body)
      assert.ok(confirmBusy !== null)
      assert.equal(confirmBusy.disabled, true, '共享写锁在途时确认合并按钮禁用')
      confirmBusy.disabled = false
      await click(confirmBusy, 10)
      assert.equal(applies, 0, '绕过 disabled 点击也必须在确认合并 handler 入口被拒绝')
      await act(async () => { if (token !== null) endMergeAction(token); token = null })
      await settle(10)
      const confirmReady = confirmButton(document.body)
      assert.ok(confirmReady !== null)
      assert.equal(confirmReady.disabled, false, '共享锁结算后确认按钮恢复可用')
      await click(confirmReady, 10)
      assert.equal(applies, 1, '共享锁释放后合并才真正发出')
    } finally {
      if (token !== null) endMergeAction(token)
      await m.unmount()
    }
  })

  test('r9 P2-2: 会话 A 写动作在途 → 切 B（先带旧 summary 的瞬态）→ 切回 A：按钮仍禁用且 handler 拒绝，请求 finally 后才解锁', async () => {
    const sessionA = 'session-p22-a'
    const sessionB = 'session-p22-b'
    const mergedOf = (runId: string): Record<string, unknown> => ({
      runId,
      merged: { from: `guard/${runId}`, fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
    })
    const pendingA = deferred<{ ok: true; value: { alreadyClean: boolean } }>()
    let cleanupsA = 0
    const cleanup = ((sid: string) => {
      if (sid === sessionA) {
        cleanupsA += 1
        return pendingA.promise
      }
      return Promise.resolve({ ok: true as const, value: { alreadyClean: false } })
    }) as never
    const render = (sessionId: string, runId: string): ReactElement => h(WorktreeMergeArea, {
      sessionId,
      summary: summaryOf({ ...mergedOf(runId), worktreeBranch: `guard/${runId}` }),
      t,
      previewMerge: () => Promise.resolve({ ok: true as const, value: previewSnapshot(sessionId) }),
      applyMerge: () => Promise.resolve({ ok: true as const, value: { sessionId, applied: { mergeSha: 'abc1234def5678', sourceBranch: `guard/${runId}`, targetBranch: 'dev' } } as unknown as MergeAppliedSnapshot }),
      cleanup,
    })
    const m = await mount(render(sessionA, 'run-A'))
    try {
      const cleanupBtn = (): HTMLButtonElement => byTestId<HTMLButtonElement>(m.container, 'cleanup-run') as HTMLButtonElement
      await click(cleanupBtn(), 10)
      assert.equal(cleanupsA, 1, 'A 的清理请求在途')
      assert.equal(cleanupBtn().disabled, true, 'A 清理在途时 A 清理按钮禁用')
      // 切到 B：模拟「新 sessionId B + 旧 summary A」的瞬态渲染。旧实现会在这里
      // invalidate A 并清空 A 的在途 token，导致切回 A 时按钮提前可用。
      await m.update(render(sessionB, 'run-A'))
      await m.update(render(sessionB, 'run-B'))
      await settle(10)
      const bBtn = cleanupBtn()
      assert.ok(bBtn !== null, 'B 的清理入口存在')
      assert.equal(bBtn.disabled, false, 'A 的在途 token 不锁 B（条目按 sessionId 隔离）')
      // 切回 A：A 的请求仍挂起，按钮必须仍禁用，绕过 disabled 的 handler 也必须拒绝。
      await m.update(render(sessionA, 'run-A'))
      await settle(10)
      assert.ok(cleanupBtn() !== null, '切回 A 后清理入口存在')
      assert.equal(cleanupBtn().disabled, true, '切回 A 后在途请求仍必须禁用清理按钮')
      const btn = cleanupBtn()
      btn.disabled = false
      await click(btn, 10)
      assert.equal(cleanupsA, 1, '绕过 disabled 点击也必须在 handler 入口被拒绝')
      // 只有请求自身 finally 结算后才解锁。
      await act(async () => {
        pendingA.resolve({ ok: true, value: { alreadyClean: false } })
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      await settle(10)
      assert.equal(cleanupBtn().disabled, false, 'A 请求自身 finally 结算后清理按钮才恢复可用')
    } finally {
      await m.unmount()
    }
  })
})

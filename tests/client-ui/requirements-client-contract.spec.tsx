// N5 · 客户端交互契约（合并区与状态卡部分，`docs/23` §4.6）—— 只从需求判定表出发。
// WP3 下线旧面板后，原 N5.1–N5.4 的迁移弹窗工作树用例已随 childCard.tsx 删除。
//
// 这份文件**不参考实现**定预期值。每个格子先按判定表写出「可观测期望」，
// 再设计输入/状态，最后才看实现能不能过：
//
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
import { makeSupervisorDock } from '../../src/client/components/supervisorDock'
import { WorktreeMergeArea, type WorktreeMergeSummary } from '../../src/client/components/worktreeMerge'
import { DICT_EN } from '../../src/client/i18n'
import type {
  MergePreviewSnapshot,
  MergePreviewValue,
} from '../../src/client/redlineChannel'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { makeKit, mount, query, queryAll, text, until, type Mounted } from '../client/helpers/kit'

const kit = makeKit()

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

async function mountStatusCard(
  summary: Record<string, unknown>,
  options?: { readonly onCall?: (body: Record<string, unknown>) => Record<string, unknown> | undefined },
): Promise<Mounted> {
  stubSupervisor(summary, options?.onCall)
  const Dock = makeSupervisorDock(kit, { pollMs: 0 })
  const m = await mount(h(Dock, { sessionId: 'session-card' } as never))
  await until(
    () => m.container.querySelector('[data-redline-supervisor-dock="1"]') !== null,
    '督导 Dock 没有渲染出来：' + text(m.container).slice(0, 200),
  )
  if (m.container.querySelector('[data-redline-supervisor-dock-body="1"]') === null) {
    const toggle = m.container.querySelector<HTMLButtonElement>('[data-redline-supervisor-dock-toggle="1"]')
    assert.ok(toggle !== null, 'Dock 必须有展开按钮')
    await click(toggle)
  }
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
    const badge = m.container.querySelector('[data-redline-supervisor-dock-branch="1"]')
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
    const badge = m.container.querySelector('[data-redline-supervisor-dock-branch="1"]')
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

// 共享解耦（evidence/review-2026-12-17 §6.4）：工作树合并区拆到独立模块，
// 待下线的旧入口 contextView 只从 worktreeMerge 导入复用、不再 re-export；Dock 不再依赖 contextView。
import { Suspense, act, createElement as h, startTransition } from 'react'
import { createRoot } from 'react-dom/client'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as worktreeMerge from '../../src/client/components/worktreeMerge'
import {
  beginSummaryObservation, claimSummaryObservation, endMergeAction, invalidateMergeActionScope,
  mergeActionBusyOf, mergeActionEntryCount, mergeActionSummaryObservationOf,
  notifyMergeActionRefresh, observeMergeActionSummaryRun, startMergeAction,
  subscribeMergeAction, subscribeMergeActionRefresh, subscribeMergeActionStart,
  useMergeActionRefresh, useMergeActionStart,
} from '../../src/client/components/mergeActionBus'
import type { MergePreviewSnapshot, MergeAppliedSnapshot } from '../../src/client/redlineChannel'
import { makeKit, mount, query, click, keydown } from '../client/helpers/kit'
import { definesLocal, importsModule, moduleSpecifiers } from '../helpers/sourceGuard'

const DOCK_PATH = join(process.cwd(), 'src/client/components/supervisorDock.tsx')
const WORKTREE_MERGE_PATH = join(process.cwd(), 'src/client/components/worktreeMerge.tsx')
const CONTEXT_VIEW_PATH = join(process.cwd(), 'src/client/components/contextView.tsx')
const CONTROLS_PATH = join(process.cwd(), 'src/client/components/supervisorControls.tsx')
const DOCK = readFileSync(DOCK_PATH, 'utf8')
const WORKTREE_MERGE_SOURCE = readFileSync(WORKTREE_MERGE_PATH, 'utf8')
const CONTROLS_SOURCE = readFileSync(CONTROLS_PATH, 'utf8')
// 方向守卫：共享模块（工作树合并 / 督导控件 / Dock）不得依赖待删的旧面板 contextView。
// 否则把实现搬回 contextView、让新模块反向转出时，行为与身份断言仍会全绿。
const WORKTREE_MERGE_NAMES = ['WorktreeMergeArea', 'WorktreeMissingNotice', 'mergeSectionOf'] as const

describe('worktreeMerge module decoupling', () => {
  test('the merge area and missing notice live in worktreeMerge.tsx', () => {
    assert.equal(typeof worktreeMerge.WorktreeMergeArea, 'function')
    assert.equal(typeof worktreeMerge.WorktreeMissingNotice, 'function')
    assert.equal(typeof worktreeMerge.mergeSectionOf, 'function')
    assert.ok(!importsModule(WORKTREE_MERGE_SOURCE, WORKTREE_MERGE_PATH, CONTEXT_VIEW_PATH), 'worktreeMerge 不得 import/re-export contextView（否则 Dock→worktreeMerge→contextView 传递依赖回归）')
  })

  test('shared modules do not depend on the retiring contextView and keep one implementation', () => {
    assert.ok(importsModule(DOCK, DOCK_PATH, WORKTREE_MERGE_PATH), 'Dock 必须从 worktreeMerge 导入合并区')
    assert.ok(!importsModule(DOCK, DOCK_PATH, CONTEXT_VIEW_PATH), 'Dock 不得依赖 contextView')
    assert.ok(!importsModule(CONTROLS_SOURCE, CONTROLS_PATH, CONTEXT_VIEW_PATH), '督导共享控件不得依赖 contextView')
    assert.ok(!importsModule(WORKTREE_MERGE_SOURCE, WORKTREE_MERGE_PATH, CONTEXT_VIEW_PATH), 'worktreeMerge 不得依赖 contextView')
    const contextViewPath = join(process.cwd(), 'src/client/components/contextView.tsx')
    if (existsSync(contextViewPath)) {
      const contextViewSource = readFileSync(contextViewPath, 'utf8')
      assert.ok(!definesLocal(contextViewSource, WORKTREE_MERGE_NAMES), 'contextView 不得保留合并区组件的第二份定义')
      assert.ok(importsModule(contextViewSource, contextViewPath, WORKTREE_MERGE_PATH), 'contextView 如仍存在只能从 worktreeMerge 复用')
    }
  })

  test('supervisorDock imports the worktree components from the new module, never from contextView', () => {
    assert.ok(importsModule(DOCK, DOCK_PATH, WORKTREE_MERGE_PATH), 'Dock 要从新模块导入')
    assert.ok(!importsModule(DOCK, DOCK_PATH, CONTEXT_VIEW_PATH), 'Dock 不许再依赖 contextView')
  })

  test('source guard covers compact/options/template specifier variants, regex/JSX text, and ignores comments', () => {
    const retiredPath = join(process.cwd(), 'src/client/components/retiredPanel.tsx')
    const variants = [
      "import { WorktreeMergeArea } from './retiredPanel'",
      'import { WorktreeMergeArea } from "./retiredPanel"',
      "import{WorktreeMergeArea}from'./retiredPanel'",
      'import{WorktreeMergeArea}from"./retiredPanel"',
      "export { WorktreeMergeArea } from '../components/retiredPanel'",
      "export*from'./retiredPanel'",
      "export * from '../components/retiredPanel.tsx'",
      "import('../components/retiredPanel')",
      "import('./retiredPanel', { with: { type: 'json' } })",
      "import('./retiredPanel', {})",
      "import('../components/retiredPanel',)",
      "import(`./${'retiredPanel'}`)",
      "import(`./retiredPanel`, { with: { type: 'json' } })",
      "import(`./retiredPanel`)",
      "require('../components/retiredPanel')",
      "require(`./retiredPanel`,)",
      "import x = require('./retiredPanel')",
      "import './retiredPanel'",
    ]
    for (const variant of variants) {
      assert.ok(importsModule(variant, DOCK_PATH, retiredPath), `变体必须被拦截: ${variant}`)
    }
    // 字符串内的 // 不是注释，真正的 import 仍要被看见。
    assert.ok(importsModule("const url = 'http://example.com'\nimport { X } from './retiredPanel'", DOCK_PATH, retiredPath))
    // 正则字面量里的 //、/*、引号不是注释/字符串边界，后续真实 import 仍要被看见。
    assert.ok(importsModule(String.raw`const u = /https?:\/\//; import { X } from './retiredPanel'`, DOCK_PATH, retiredPath), '正则里的 // 不得吞掉同一行的真实 import')
    assert.ok(importsModule("const r = /[/*]/; import { X } from './retiredPanel'", DOCK_PATH, retiredPath), '正则里的 /* 不得开启块注释')
    assert.ok(importsModule("const q = /'/; import { X } from './retiredPanel'", DOCK_PATH, retiredPath), '正则里的引号不得吞掉真实 import')
    // JSX 文本里的 URL、撇号、注释符号不是 JS/注释状态。
    const jsxWithImport = [
      "const view = <p>it's https://example.com // not a comment /* still text */</p>",
      "import { X } from './retiredPanel'",
    ].join('\n')
    assert.ok(importsModule(jsxWithImport, DOCK_PATH, retiredPath), 'JSX 文本里的撇号/URL 不得破坏后续 import 解析')
    assert.ok(importsModule("const view = <p>https://example.com</p>; import { X } from './retiredPanel'", DOCK_PATH, retiredPath), 'JSX 文本里的 URL 不得吞掉同一行的真实 import')
    assert.ok(importsModule("const view = <p>it's</p>; import { X } from './retiredPanel'", DOCK_PATH, retiredPath), 'JSX 文本里的撇号不得破坏同一行的真实 import')
    const commented = [
      "// import { WorktreeMergeArea } from './retiredPanel'",
      "/* export * from '../components/retiredPanel' */",
      "const url = 'http://example.com'",
      "const q = /'/; // import { X } from './retiredPanel'",
      "const note = `// import { X } from './retiredPanel' /*`",
      String.raw`const re = /import\(.*retiredPanel.*\)/`,
      "const view = <p>import { X } from './retiredPanel'</p>",
      "export { WorktreeMergeArea, WorktreeMissingNotice, mergeSectionOf } from './worktreeMerge'",
    ].join('\n')
    assert.ok(!importsModule(commented, DOCK_PATH, retiredPath), '注释里的路径不算依赖')
    assert.ok(!importsModule("const q = /'/; // import { X } from './retiredPanel'", DOCK_PATH, retiredPath), '正则里的引号加注释不得造成假依赖')
    assert.ok(importsModule(commented, DOCK_PATH, WORKTREE_MERGE_PATH), '剥注释后仍要识别真实转出')
    assert.equal(moduleSpecifiers(commented, DOCK_PATH).length, 1)
    const jsxOnly = "const view = <p>import { X } from './retiredPanel'</p>"
    assert.equal(moduleSpecifiers(jsxOnly, DOCK_PATH).length, 0, 'JSX 文本里的 import 字样不算依赖')
  })

  test('definition guard covers declarations, assignments, destructuring, CommonJS and abstract class but ignores comments/strings/JSX text', () => {
    const variants = [
      'function WorktreeMergeArea() { return null }',
      'export function WorktreeMissingNotice() { return null }',
      'export async function WorktreeMergeArea() { return null }',
      'const mergeSectionOf = (summary) => true',
      'export const WorktreeMergeArea = (props) => null',
      'let WorktreeMissingNotice = () => null',
      'var mergeSectionOf = () => false',
      'class WorktreeMergeArea {}',
      'export abstract class WorktreeMergeArea {}',
      'WorktreeMergeArea = (p) => null',
      'exports.WorktreeMergeArea = (p) => null',
      'module.exports.WorktreeMissingNotice = () => null',
      'module.exports = { mergeSectionOf: () => true }',
      'const { WorktreeMergeArea } = makeMerge()',
      'const { area: WorktreeMergeArea } = makeMerge()',
      'let [WorktreeMissingNotice] = arr',
      'var { mergeSectionOf: mergeSectionOf } = obj',
      '({ WorktreeMergeArea } = makeMerge())',
    ]
    for (const variant of variants) {
      assert.ok(definesLocal(variant, WORKTREE_MERGE_NAMES), `定义形式必须被拦截: ${variant}`)
    }
    const commented = "// function WorktreeMergeArea moved\n/* const mergeSectionOf = () => true */\nexport { WorktreeMergeArea } from './worktreeMerge'"
    assert.ok(!definesLocal(commented, WORKTREE_MERGE_NAMES), '注释里的定义文字不得误杀')
    const inert = [
      "import { WorktreeMergeArea } from './worktreeMerge'",
      "export { WorktreeMergeArea } from './worktreeMerge'",
      "const text = 'function WorktreeMergeArea() { return null }'",
      "const tpl = `const mergeSectionOf = () => true`",
      "const obj = { WorktreeMergeArea: (p) => null }",
      "const ref: WorktreeMergeArea | null = null",
    ].join('\n')
    assert.ok(!definesLocal(inert, WORKTREE_MERGE_NAMES), '字符串/模板/属性键/类型引用/import 不得误判为本地定义')
    assert.ok(!definesLocal("const view = <p>function WorktreeMergeArea() {}</p>", WORKTREE_MERGE_NAMES, DOCK_PATH), 'JSX 文本里的代码字样不得误判')
  })

  test('the new module renders the merge section and closes the portal dialog with Escape', async () => {
    const kit = makeKit()
    const summary = {
      runId: 'run-merge', status: 'completed', guardTier: 'supervised', worktreeMode: 'dsh',
      worktreeBranch: 'guard/run-merge', mergeTargets: [{ branch: 'dev' }],
    } as unknown as worktreeMerge.WorktreeMergeSummary
    const previewMerge = (): Promise<{ ok: true; value: MergePreviewSnapshot }> => Promise.resolve({
      ok: true,
      value: {
        sessionId: 'session-1',
        preview: {
          canMerge: true, reasonCode: 'ready', runId: 'run-merge', sourceBranch: 'guard/run-merge',
          sourceHeadSha: 'abc1234def5678', targetBranch: 'dev', targetHeadSha: '9876543fedcba',
          aheadCount: 1, conflictFiles: [], dirtyFiles: [], mergeToken: 'tok-dev',
          commandPreview: 'git merge guard/run-merge',
        },
      },
    })
    const applyMerge = (): Promise<{ ok: true; value: MergeAppliedSnapshot }> => Promise.resolve({
      ok: true,
      value: { sessionId: 'session-1', applied: { mergeSha: 'abc1234def5678', sourceBranch: 'guard/run-merge', targetBranch: 'dev' } } as unknown as MergeAppliedSnapshot,
    })
    const m = await mount(h(worktreeMerge.WorktreeMergeArea, {
      sessionId: 'session-1',
      summary,
      t: kit.t,
      previewMerge,
      applyMerge,
      cleanup: () => Promise.resolve({ ok: true as const, value: { alreadyClean: false } }),
      portalDialog: true,
    }))
    try {
      assert.ok(m.container.querySelector('[data-testid="merge-section"]') !== null, '新模块要渲染合并区')
      await click(query<HTMLButtonElement>(m.container, '[data-testid="merge-target-dev"]'))
      const dialog = document.body.querySelector('[data-testid="merge-confirm-dialog"]')
      assert.ok(dialog !== null, '点击目标后弹窗要 portal 到 body')
      await keydown('Escape')
      assert.equal(document.body.querySelector('[data-testid="merge-confirm-dialog"]'), null, 'Escape 仍能关闭弹窗')
    } finally {
      await m.unmount()
    }
  })
})

describe('r8 · 共享写动作总线契约（P2-3 / P2-4 / P3-2）', () => {
  test('subscribeMergeActionStart 在 start 栈内同步触发，start→同步 end 也不丢失', () => {
    const session = 'bus-start-sync-contract'
    const seen: boolean[] = []
    const off = subscribeMergeActionStart(session, () => { seen.push(mergeActionBusyOf(session)) })
    try {
      const token = startMergeAction(session, 'run-1')
      assert.deepEqual(seen, [true], 'start 通知在 startMergeAction 栈内同步触发，且此时 token 已登记')
      assert.equal(endMergeAction(token), true)
      assert.deepEqual(seen, [true], 'end 不再触发 start 通知')
      // 同一事件批处理：start 后立刻同步结算（同步 throw 路径），start 通知仍必须发生过。
      const token2 = startMergeAction(session, 'run-1')
      assert.equal(endMergeAction(token2), true)
      assert.deepEqual(seen, [true, true], 'start/end 同批处理后 start 通知没有丢失')
    } finally {
      off()
    }
  })

  test('endMergeAction 拒绝旧 generation / 旧 runId / 已删除条目的 token，返回 false 且不 emit', () => {
    const session = 'bus-old-token-contract'
    let events = 0
    const off = subscribeMergeAction(session, () => { events += 1 })
    try {
      const tokenA = startMergeAction(session, 'run-A')
      const tokenB = startMergeAction(session, 'run-B')
      events = 0
      assert.equal(endMergeAction(tokenA), false, '旧 run token 返回 false')
      assert.equal(events, 0, '旧 run token 不得 emit')
      assert.equal(mergeActionBusyOf(session), true, '新 run 的 busy 不受旧 token 影响')
      // 同 run 换代：invalidate 后旧 generation token 被拒绝，不能解开新动作。
      invalidateMergeActionScope(session, 'run-B')
      const tokenC = startMergeAction(session, 'run-B')
      assert.equal(tokenB.generation !== tokenC.generation, true, 'invalidate 推进了代次')
      events = 0
      assert.equal(endMergeAction(tokenB), false, '旧 generation token 返回 false')
      assert.equal(events, 0, '旧 generation token 不得 emit')
      assert.equal(mergeActionBusyOf(session), true, '新 generation busy 仍为 true')
      assert.equal(endMergeAction(tokenC), true)
      assert.equal(events, 1, '当前 token 结算才 emit')
      assert.equal(mergeActionBusyOf(session), false)
    } finally {
      off()
    }
    // 无订阅、无 token → 条目删除；之后重建同 session/run 的条目 generation 从 1 重新开始，
    // 旧 token 因不在新 Set 中仍被拒绝（保留代次语义）。
    const oldToken = startMergeAction(session, 'run-Z')
    assert.equal(endMergeAction(oldToken), true)
    let freshEvents = 0
    const offFresh = subscribeMergeAction(session, () => { freshEvents += 1 })
    try {
      const newToken = startMergeAction(session, 'run-Z')
      assert.equal(newToken.generation, oldToken.generation, '新条目的 generation 从 1 重新开始')
      freshEvents = 0
      assert.equal(endMergeAction(oldToken), false, '已删除条目的旧 token 仍返回 false')
      assert.equal(freshEvents, 0, '已删除条目的旧 token 不 emit')
      assert.equal(mergeActionBusyOf(session), true, '新条目的 busy 不被旧 token 解开')
      assert.equal(endMergeAction(newToken), true)
      assert.equal(freshEvents, 1)
      assert.equal(mergeActionBusyOf(session), false)
    } finally {
      offFresh()
    }
  })

  test('长周期多会话：订阅/取消/结算后 entries 不残留（P3-2）', () => {
    const base = mergeActionEntryCount()
    assert.equal(base, 0, '前置：测试开始前总线无残留条目')
    const sessions = Array.from({ length: 20 }, (_, index) => `bus-cleanup-${index}`)
    const offs = new Map<string, (() => void)[]>()
    for (const s of sessions) {
      const offBusy = subscribeMergeAction(s, () => {})
      const offRefresh = subscribeMergeActionRefresh(s, () => {})
      const offStart = subscribeMergeActionStart(s, () => {})
      offs.set(s, [offBusy, offRefresh, offStart])
      startMergeAction(s, 'run')
    }
    assert.equal(mergeActionEntryCount(), base + sessions.length, '每个会话各有一个条目')
    let remaining = base + sessions.length
    for (const s of sessions) {
      // 清掉在途 token 后订阅仍在：条目保留；取消全部订阅才删除。
      const offList = offs.get(s) ?? []
      invalidateMergeActionScope(s, 'run')
      assert.equal(mergeActionBusyOf(s), false)
      assert.equal(mergeActionEntryCount(), remaining, '仅剩订阅时条目仍在')
      for (const off of offList) off()
      remaining -= 1
      assert.equal(mergeActionEntryCount(), remaining, '订阅全部取消且无 token 后条目删除')
    }
    assert.equal(mergeActionEntryCount(), base)
    // token-only 路径：开始→结算后无订阅条目也删除。
    const tokenOnly = startMergeAction('bus-token-only', 'run')
    assert.equal(mergeActionEntryCount(), base + 1)
    assert.equal(endMergeAction(tokenOnly), true)
    assert.equal(mergeActionEntryCount(), base)
    // invalidate 路径同样回收：有订阅时保留，取消最后一个订阅后删除。
    const offInv = subscribeMergeAction('bus-invalidate-only', () => {})
    startMergeAction('bus-invalidate-only', 'run')
    assert.equal(mergeActionEntryCount(), base + 1)
    invalidateMergeActionScope('bus-invalidate-only', 'run')
    assert.equal(mergeActionBusyOf('bus-invalidate-only'), false)
    assert.equal(mergeActionEntryCount(), base + 1, '仍有订阅时条目保留')
    offInv()
    assert.equal(mergeActionEntryCount(), base)
  })

  test('hook 只在提交后同步回调 ref：被 Suspense 挂起的并发渲染不得污染已提交订阅', async () => {
    const session = 'bus-hook-commit-only'
    const log: string[] = []
    let ready = false
    let resolve!: () => void
    const thenable = new Promise<void>((r) => { resolve = () => { ready = true; r() } })
    function Suspender({ gate }: { gate: Promise<void> }): null {
      if (!ready) throw gate
      return null
    }
    function Probe({ label, suspend }: { label: string; suspend: boolean }): ReturnType<typeof h> {
      useMergeActionStart(session, () => { log.push(`start:${label}`) })
      useMergeActionRefresh(session, () => { log.push(`refresh:${label}`) })
      return h(Suspense, { fallback: null }, suspend ? h(Suspender, { gate: thenable }) : null)
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => { root.render(h(Probe, { label: 'A', suspend: false })) })
      const tokenA = startMergeAction(session, 'run')
      notifyMergeActionRefresh(session)
      assert.deepEqual(log, ['start:A', 'refresh:A'], '已提交的 A 回调能收到通知')
      assert.equal(endMergeAction(tokenA), true)
      log.length = 0
      // 以 transition 渲染新回调 B，但子树挂起：这次渲染不会提交，旧界面仍是 A。
      // transition 渲染一次但子树挂起、不提交；act 在旧界面保持时返回，不等待该挂起 promise。
      await act(async () => {
        startTransition(() => { root.render(h(Probe, { label: 'B', suspend: true })) })
        await new Promise(r => setTimeout(r, 30))
      })
      const tokenStillA = startMergeAction(session, 'run')
      notifyMergeActionRefresh(session)
      assert.deepEqual(log, ['start:A', 'refresh:A'],
        '被丢弃的并发渲染不得把 start/refresh 的已提交订阅回调改成 B')
      assert.equal(endMergeAction(tokenStillA), true)
      log.length = 0
      resolve()
      await act(async () => { await thenable })
      const tokenB = startMergeAction(session, 'run')
      notifyMergeActionRefresh(session)
      assert.deepEqual(log, ['start:B', 'refresh:B'], 'B 真正提交后回调才更新为 B')
      assert.equal(endMergeAction(tokenB), true)
    } finally {
      resolve()
      await act(async () => { root.unmount() })
      container.remove()
    }
  })
})

// r11 P2 · 摘要观察顺序：另一挂载面已观察到更新的摘要后，迟到的旧 run 快照整份丢弃，
// 不倒退 lastSummaryRunId、不调用 invalidateMergeActionScope 作废当前新 run 的在途 token。
describe('r11 P2 · 摘要观察序列（跨挂载面乱序）', () => {
  test('过期旧序号不改变 lastSummaryRunId、不作废当前 run token，且 A→B→A 新轮次被接受', () => {
    const session = 'bus-summary-observation-order'
    const off = subscribeMergeAction(session, () => {})
    try {
      const staleSeq = beginSummaryObservation(session)
      const freshSeq = beginSummaryObservation(session)
      assert.equal(observeMergeActionSummaryRun(session, 'run-B', freshSeq), true,
        '新的观察序列必须被接受')
      const tokenB = startMergeAction(session, 'run-B')
      assert.equal(mergeActionBusyOf(session), true, 'run-B 写动作在途')
      assert.equal(observeMergeActionSummaryRun(session, 'run-A', staleSeq), false,
        '更早发起的旧 run 快照必须整份丢弃')
      assert.equal(mergeActionBusyOf(session), true,
        '丢弃过期快照不得作废当前 run-B 的在途 token')
      assert.equal(endMergeAction(tokenB), true, 'run-B token 仍可正常结算')
      assert.equal(mergeActionBusyOf(session), false)

      // A→B→A 回到同 runId 的新轮次：必须按序列接受，不能用「runId 不同/相同」代替顺序。
      const seqA1 = beginSummaryObservation(session)
      assert.equal(observeMergeActionSummaryRun(session, 'run-A', seqA1), true)
      const seqB = beginSummaryObservation(session)
      assert.equal(observeMergeActionSummaryRun(session, 'run-B', seqB), true)
      const seqA2 = beginSummaryObservation(session)
      assert.equal(observeMergeActionSummaryRun(session, 'run-A', seqA2), true,
        'A→B→A 同 runId 的新轮次必须被接受')
      assert.equal(observeMergeActionSummaryRun(session, 'run-B', seqB), false,
        '已被更新序列越过的旧观察之后迟到也必须被拒绝')

      // claim 用于错误回包/无变化回包的顺序裁决，且与随后同序号的 observe 兼容。
      const seqClaim = beginSummaryObservation(session)
      assert.equal(claimSummaryObservation(session, seqClaim), true, '新序列可被 claim')
      assert.equal(claimSummaryObservation(session, seqA1), false, '旧序列 claim 必须被拒绝')
      assert.equal(observeMergeActionSummaryRun(session, 'run-A', seqClaim), true,
        '同一观察先 claim 再 observe 不得被误判为过期')
    } finally {
      off()
    }
  })
})

// r12 P2 · 摘要观察序状态不得随可回收条目归零：旧面板在条目回收前发起的号码，
// 面板关闭重开后仍必须被拒绝，不能作废新 run 在途 token 或改写已观察 runId。
describe('r12 P2 · 摘要观察序号跨条目回收持续单调', () => {
  test('开始观察→取消全部订阅回收条目→重建订阅并观察新 run→旧序号观察被拒、新 token 不被作废', () => {
    const session = 'bus-r12-reclaimed-summary-sequence'
    const baseEntries = mergeActionEntryCount()
    const offOld = subscribeMergeAction(session, () => {})
    beginSummaryObservation(session)
    beginSummaryObservation(session)
    const oldSeq = beginSummaryObservation(session)
    assert.equal(oldSeq, 3, '前置：旧面板取得的观察序号为 3')
    offOld()
    assert.equal(mergeActionEntryCount(), baseEntries, '取消全部订阅且无 token 后旧条目必须已回收')
    const offNew = subscribeMergeAction(session, () => {})
    try {
      const newSeq = beginSummaryObservation(session)
      assert.equal(newSeq > oldSeq, true, '条目重建后新观察序号必须继续单调，不能从 0 重置')
      assert.equal(observeMergeActionSummaryRun(session, 'run-NEW', newSeq), true,
        '重建条目后的新 run 观察必须被接受')
      const snapshotBefore = mergeActionSummaryObservationOf(session)
      assert.equal(snapshotBefore?.lastSummaryRunId, 'run-NEW', '已观察摘要 runId 应为 run-NEW')
      const tokenNew = startMergeAction(session, 'run-NEW')
      assert.equal(mergeActionBusyOf(session), true, 'run-NEW 写 token 在途')
      // 旧面板迟到的响应：旧序号 + 旧 runId。必须整份丢弃。
      assert.equal(observeMergeActionSummaryRun(session, 'run-OLD', oldSeq), false,
        '条目回收重建后旧序号观察必须永远被拒绝')
      assert.equal(claimSummaryObservation(session, oldSeq), false,
        '旧序号 claim 也必须被拒绝')
      assert.equal(mergeActionBusyOf(session), true,
        '旧观察不得作废 run-NEW 的在途 token')
      const snapshotAfter = mergeActionSummaryObservationOf(session)
      assert.equal(snapshotAfter?.lastSummaryRunId, 'run-NEW',
        '旧 runId 不得落入/覆盖已观察摘要 runId')
      assert.equal(snapshotAfter?.lastObservedSequence, newSeq,
        '旧观察不得回退已观察序号')
      assert.equal(endMergeAction(tokenNew), true, 'run-NEW token 仍可正常结算')
      assert.equal(mergeActionBusyOf(session), false)
    } finally {
      offNew()
    }
  })
})

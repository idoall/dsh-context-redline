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
} from '../../src/client/redlineChannel'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeKit, mount, query } from '../client/helpers/kit'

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

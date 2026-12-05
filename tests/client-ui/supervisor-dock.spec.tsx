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

// 方案 A 的督导 Action Card（`src/client/components/handoffActionCard.tsx`）——
// 用真实 React 在 jsdom 里渲染，断言来自需求判定表 C1–C7。
//
// 这里渲染的是 DSH 会交给 Body 的那套 props（proposal/decision/summary/fallback/
// Folded/act/t），只有 `act` 与模型目录的传输是桩：卡片自己的行为必须真实。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test, vi } from 'vitest'
import { act, createElement as h } from 'react'
import { HANDOFF_PREFS_KEY } from '../../src/client/actionCardPrefs'
import { COST_ESTIMATE_DEBOUNCE_MS, makeHandoffActionCard, type HandoffCardFrameProps } from '../../src/client/components/handoffActionCard'
import type { ClientCtx } from '../../src/client/services'
import { SUPERVISED_HANDOFF_ACTION } from '../../src/shared/redline-action-card'
import { REDLINE_EXAM_ITEMS, REDLINE_EXAM_VERSION } from '../../src/shared/redline-exam'
import { DANGER_FULL_ACCESS, HANDOFF_DANGER_FULL_ACCESS_DEFAULT } from '../../src/shared/redline-permission'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { click, flush, makeTranslate, mount, query, queryAll, text, until } from '../client/helpers/kit'

const details = {
  firstTask: '先读计划再开工',
  goal: '把导出功能做成一条可验证的端到端切片',
  acceptance: 'pnpm exec tsc --noEmit 退出码 0；evidence/ 有报告',
  discipline: '证据真实；不扩范围',
  tasks: [
    { id: 'T1', title: '导出切片', acceptance: ['CSV 文件存在'], scope: ['src'] },
    { id: 'T2', title: '门禁全绿', acceptance: ['退出码 0'], scope: ['src'], dependsOn: ['T1'] },
  ],
  probes: [{ taskId: 'T1', command: 'node --version' }],
}

const CATALOG = {
  models: [
    { provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'Model A', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
    { provider: 'provider-b', providerName: 'B', model: 'model-b', modelName: 'Model B', efforts: [] },
  ],
}

interface ActCall {
  readonly verb: string
  readonly payload: Record<string, unknown> | undefined
}

/** The frame's props, with `act` recording every click. */
function frameProps(over: Partial<HandoffCardFrameProps> = {}, calls: ActCall[] = []): HandoffCardFrameProps {
  return {
    proposal: {
      cardId: 'card-1',
      action: SUPERVISED_HANDOFF_ACTION,
      title: '督导交接卡',
      brief: '一句话说明',
      details: details as unknown as Readonly<Record<string, unknown>>,
    },
    decision: undefined,
    sessionId: 'source-session',
    summary: h('div', { className: 'frame-summary' }, 'FRAME-SUMMARY'),
    fallback: h('div', { className: 'frame-fallback' }, 'FRAME-FALLBACK'),
    Folded: (props: { text: string }) => h('span', null, props.text),
    act: async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    },
    t: makeTranslate('zh'),
    ...over,
  } as HandoffCardFrameProps
}

/** A client context with only the faces this card reads. */
function fakeCtx(opened: string[] = []): ClientCtx {
  return {
    get(name: string) {
      if (name === 'uiWorkspace') return { openSession: (id: string) => { opened.push(id) } }
      return undefined
    },
  } as unknown as ClientCtx
}

const mounted: { unmount(): Promise<void> }[] = []

/**
 * A deterministic `localStorage`.
 *
 * Node 26 defines a global `localStorage` that is `undefined` without
 * `--localstorage-file`, and vitest's jsdom population does not replace it, so
 * the plugin's storage lookup would answer "absent". Installing the browser
 * contract here keeps the test on the real code path.
 */
function installStorage(): void {
  const bag = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => { bag.set(key, value) },
      removeItem: (key: string) => { bag.delete(key) },
      clear: () => { bag.clear() },
    },
  })
}

beforeEach(() => { installStorage() })

afterEach(async () => {
  for (const item of mounted.splice(0)) await item.unmount()
  localStorage.clear()
  delete (globalThis as { fetch?: unknown }).fetch
})

/**
 * Stub the two read-only answers this card asks for on mount:
 * `carrier.models` (the catalogue) and `guard.supervisor` (whether this session
 * already has a completed + merged run, which folds the card to one line).
 */
function stubCatalog(
  models: unknown = CATALOG,
  supervisor: unknown = null,
  preflightChecks: readonly { id: string; level: 'green' | 'yellow' | 'red' | 'gray'; title: string; detail: string; fix?: string }[] = [],
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: supervisor })
    if (body.op === 'guard.preflight') {
      return Response.json({ ok: true, value: { ok: true, checks: preflightChecks, elapsedMs: 12 } })
    }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: models })
  }) as typeof fetch
}

/** A minimal completed + merged supervision run, as the dock reports it. */
const MERGED_RUN = {
  runId: '20261206-demo-run',
  phase: 'completed',
  status: 'completed',
  goal: '已完成并合并',
  parallel: 1,
  enforcement: 'warn-only',
  done: 2,
  total: 2,
  tasks: [
    { id: 'T1', title: '导出切片', status: 'DONE' },
    { id: 'T2', title: '门禁全绿', status: 'DONE' },
  ],
  pendingRequests: 0,
  updatedAt: 1,
  merged: { from: 'guard/20261206-demo-run', fromSha: 'a'.repeat(40), to: 'dev', toSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), at: 1 },
}

/** Mount the body and wait until the catalogue (when stubbed) has arrived. */
async function render(props: HandoffCardFrameProps, ctx: ClientCtx = fakeCtx()) {
  const view = await mount(h(makeHandoffActionCard(ctx), props))
  mounted.push(view)
  return view
}

function checkbox(container: HTMLElement, id: string): HTMLInputElement {
  return query<HTMLInputElement>(container, `[id$="-redline-handoff-switch-${id}"]`)
}

function modelTrigger(container: HTMLElement, pickerKey: string): HTMLButtonElement {
  return query<HTMLButtonElement>(container, `[data-redline-handoff-picker="${pickerKey}"]`)
}

function effortTrigger(container: HTMLElement, pickerKey: string): HTMLButtonElement {
  return query<HTMLButtonElement>(container, `[data-redline-handoff-effort="${pickerKey}"]`)
}

async function pickModel(container: HTMLElement, pickerKey: string, optionValue: string): Promise<void> {
  await click(modelTrigger(container, pickerKey))
  const option = query<HTMLButtonElement>(document.body, `[data-redline-handoff-menu="${pickerKey}"] [data-redline-handoff-option="${optionValue}"]`)
  await click(option)
}

async function pickEffort(container: HTMLElement, pickerKey: string, effortId: string): Promise<void> {
  await click(effortTrigger(container, pickerKey))
  const option = query<HTMLButtonElement>(document.body, `[data-redline-handoff-menu="${pickerKey}"] [data-redline-handoff-effort-option="${effortId}"]`)
  await click(option)
}

describe('supervised handoff card — collapsed body', () => {
  test('C1 the default card shows the goal, the two counts, the three models in priority order and the four switches', async () => {
    stubCatalog()
    const view = await render(frameProps())
    const body = text(view.container)
    assert.match(body, /FRAME-SUMMARY/)
    assert.match(body, /把导出功能做成一条可验证的端到端切片/)
    assert.match(body, /任务数/)
    assert.match(body, /探针数/)
    assert.match(body, /监督 \/ 评估模型/)
    assert.match(body, /执行模型/)
    assert.match(body, /视觉取证模型/)
    assert.match(body, /开启 danger-full-access 权限/)
    assert.match(body, /严格模式/)
    assert.match(body, /独立 worktree/)
    assert.match(body, /视觉取证/)
    assert.match(body, /预检并创建/)
    assert.match(body, /暂不创建/)
    assert.match(body, /展开细看/)
    // R1: main models are ordered evaluator -> executor -> visual.
    const mainPickers = queryAll<HTMLButtonElement>(view.container, '.redline-handoff-models [data-redline-handoff-picker]')
      .map(button => button.dataset.redlineHandoffPicker)
    assert.deepEqual(mainPickers, ['eval', 'exec', 'visual'])
    // R2: visual model picker is disabled while visual switch is unchecked.
    assert.equal(modelTrigger(view.container, 'visual').disabled, true)
    // Collapsed means the heavy tables are NOT rendered yet.
    assert.equal(body.includes('任务表'), false)
    assert.equal(body.includes('高级模型'), false)
  })

  test('R1-1/R1-2 danger-full-access is ticked by default and the whole row toggles it', async () => {
    const view = await render(frameProps())
    const box = checkbox(view.container, 'danger-full-access')
    assert.equal(HANDOFF_DANGER_FULL_ACCESS_DEFAULT, true)
    assert.equal(box.checked, true, 'the default card must not start without the permission')
    // The row is a <label for=...> around the text, so clicking the TEXT toggles it.
    const label = query<HTMLLabelElement>(view.container, `label[for="${box.id}"]`)
    assert.ok(label !== null)
    assert.match(text(label), /danger-full-access/)
    await click(label)
    assert.equal(box.checked, false)
    await click(label)
    assert.equal(box.checked, true)
  })

  test('C2 严格模式不再是勾选框：只读显示系统判定，结论跟着形状变', async () => {
    // 单任务、无引入、不用工作树 → 仅警告；勾上工作树 → 严格模式。人不需要知道
    // 「什么时候该开」，只需要看见系统判了什么（`docs/26` §十七）。
    const single = { ...details, tasks: [details.tasks[0]], probes: [] }
    const props = frameProps({
      proposal: {
        cardId: 'card-1',
        action: SUPERVISED_HANDOFF_ACTION,
        title: 't',
        brief: 'b',
        details: {
          ...single,
          recommendations: { wantStrict: true, wantWorktree: false, wantVisualWitness: true, executorEffort: 'high' },
        } as unknown as Readonly<Record<string, unknown>>,
      },
    })
    const view = await render(props)
    assert.equal(queryAll(view.container, '[id$="-redline-handoff-switch-strict"]').length, 0, '严格模式不再是勾选框')
    const note = query<HTMLElement>(view.container, '[data-redline-strict-mode]')
    assert.ok(note !== null)
    assert.equal(note.dataset.redlineStrictMode, 'warn-only', '单任务、不用工作树 → 仅警告')
    assert.match(text(note), /系统判定/, '模式不静默启动：结论必须写出来')
    // 勾上工作树：同一条判定跟着形状走，文字当场变成严格模式。
    await click(checkbox(view.container, 'worktree'))
    const after = query<HTMLElement>(view.container, '[data-redline-strict-mode]')
    assert.ok(after !== null)
    assert.equal(after.dataset.redlineStrictMode, 'enforce', '用隔离工作树 → 严格模式')
    assert.match(text(after), /严格模式/)
    assert.equal(checkbox(view.container, 'visual').checked, false, 'visual evidence is never pre-ticked')
  })

  test('C3 expanding reveals the task table, the probes, the frozen fields and the advanced models', async () => {
    stubCatalog()
    const view = await render(frameProps())
    const expand = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')
    assert.ok(expand !== undefined)
    await click(expand)
    const body = text(view.container)
    assert.match(body, /验收标准/)
    assert.match(body, /执行纪律/)
    assert.match(body, /任务表/)
    assert.match(body, /导出切片/)
    assert.match(body, /CSV 文件存在/)
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'node --version')
    assert.match(body, /高级模型/)
    assert.match(body, /评估回退模型/)
    assert.match(body, /执行回退模型/)
    assert.match(body, /收起/)
    // R3: advanced section contains evaluator fallback -> executor fallback only (visual moved to main area).
    const detailPickers = queryAll<HTMLButtonElement>(view.container, '.redline-handoff-detail [data-redline-handoff-picker]')
      .map(button => button.dataset.redlineHandoffPicker)
    assert.deepEqual(detailPickers, ['eval-fallback', 'exec-fallback'])
  })
})

describe('supervised handoff card — models and memory', () => {
  test('C4 the live catalogue fills the provider-grouped pickers and a remembered pick is restored', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallback: { provider: 'provider-a', model: 'model-a' },
    }))
    const view = await render(frameProps())
    await until(
      () => modelTrigger(view.container, 'eval').dataset.redlineHandoffValue === '1',
      'the remembered evaluator row was never restored',
    )
    assert.match(modelTrigger(view.container, 'eval').textContent ?? '', /Model B/)
    assert.equal(text(view.container).includes('已不在本机目录'), false)
  })

  test('C4 a remembered model that vanished falls back to "follow" and says so', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-gone', model: 'model-gone' },
    }))
    const view = await render(frameProps())
    await until(() => text(view.container).includes('已不在本机目录'), 'the stale preference was never reported')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1')
    assert.match(text(view.container), /provider-gone\/model-gone/)
  })

  test('C4 an unreadable catalogue degrades to "follow" with a readable note', async () => {
    globalThis.fetch = (async () => Response.json({ ok: false, error: { code: 'redline/transport', message: 'down' } })) as typeof fetch
    const view = await render(frameProps())
    await until(() => text(view.container).includes('模型目录读取失败'), 'the failure note never appeared')
    assert.equal(modelTrigger(view.container, 'exec').dataset.redlineHandoffValue, '-1')
  })
})

describe('supervised handoff card — actions and decisions', () => {
  test('C8 「预检并创建」 sends one explicit payload and remembers the pick', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await click(modelTrigger(view.container, 'eval'))
    await until(
      () => queryAll<HTMLButtonElement>(document.body, '[data-redline-handoff-menu="eval"] [data-redline-handoff-option="0"]').length === 1,
      'catalogue missing',
    )
    // Pick the first catalogue row as the evaluator and set effort via the effort pill, then launch.
    await click(query<HTMLButtonElement>(document.body, '[data-redline-handoff-menu="eval"] [data-redline-handoff-option="0"]'))
    await pickEffort(view.container, 'eval', 'high')
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.verb, 'launch')
    const payload = calls[0]?.payload ?? {}
    assert.equal('strict' in payload, false, '严格模式不再由载荷决定，点击不再发送这个字段')
    assert.equal(payload.useWorktree, false)
    assert.equal(payload.visualEnabled, false)
    assert.equal(payload.dangerFullAccess, HANDOFF_DANGER_FULL_ACCESS_DEFAULT, 'the tick travels with the click')
    assert.deepEqual(payload.evaluator, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
    assert.equal(payload.executor, undefined, 'the executor follows the session unless the human picks one')
    // The pick is remembered for the next card.
    assert.equal(String(localStorage.getItem(HANDOFF_PREFS_KEY)).includes('provider-a'), true)
  })

  test('C5 a red pre-flight is shown check by check with its reason', async () => {
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          checks: [
            { id: 'probes.commands', level: 'red', title: '探针命令', detail: '在 PATH 里找不到命令：missing-xyz' },
            { id: 'tasks.scope', level: 'green', title: '任务 scope 路径', detail: '1 条 scope 路径都存在' },
          ],
        },
      },
    }))
    const body = text(view.container)
    assert.match(body, /预检未通过/)
    assert.match(body, /找不到命令：missing-xyz/)
    assert.match(body, /任务 scope 路径/)
    assert.match(body, /红灯必须处理/)
    assert.equal(queryAll<HTMLElement>(view.container, '[data-redline-handoff-level="red"]').length > 0, true)
  })

  test('C6 a launched card disables creating and opens the created session', async () => {
    const opened: string[] = []
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'launched',
        data: { sessionId: 'session-anchor-abc', runId: '20261206-demo', worktreeBranch: 'guard/20261206-demo' },
      },
    }), fakeCtx(opened))
    const body = text(view.container)
    assert.match(body, /督导会话已创建/)
    assert.match(body, /20261206-demo/)
    assert.match(body, /guard\/20261206-demo/)
    assert.equal(body.includes('预检并创建'), false, 'a launched card must not offer a second create')
    const open = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '打开督导会话')
    assert.ok(open !== undefined)
    await click(open)
    assert.deepEqual(opened, ['session-anchor-abc'])
  })

  test('C7 malformed details render the frame fallback instead of a blank or a crash', async () => {
    const view = await render(frameProps({
      proposal: {
        cardId: 'card-1',
        action: SUPERVISED_HANDOFF_ACTION,
        title: 't',
        brief: 'b',
        details: { goal: 'only one field' },
      },
    }))
    assert.match(text(view.container), /FRAME-FALLBACK/)
    assert.equal(text(view.container).includes('预检并创建'), false)
  })

  test('a refused verb keeps the host reason visible', async () => {
    const view = await render(frameProps({
      act: async () => ({ status: 'refused', reason: 'supervisor run is missing' }),
    }))
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.match(text(view.container), /supervisor run is missing/)
  })

  test('a lost reply says the result is unconfirmed', async () => {
    const view = await render(frameProps({ act: async () => undefined }))
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.match(text(view.container), /结果未确认|No reply/)
  })

  test('「暂不创建」 dismisses through the frame verb without overwriting stored model prefs', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-b', model: 'model-b' },
    }))
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await until(() => modelTrigger(view.container, 'eval').dataset.redlineHandoffValue === '1', 'pref not loaded')
    await pickModel(view.container, 'eval', '0')
    const dismiss = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '暂不创建')
    assert.ok(dismiss !== undefined)
    await click(dismiss)
    assert.equal(calls[0]?.verb, 'dismiss')
    assert.equal(calls[0]?.payload, undefined)
    assert.equal(String(localStorage.getItem(HANDOFF_PREFS_KEY)).includes('provider-b'), true)
  })

  test('P0-3 failed and preflight-failed (without checks) phases surface decision.data.error in an alert', async () => {
    const failedView = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'failed',
        data: { stage: 'prepare', error: 'dirty workspace blocks isolated worktree' },
      },
    }))
    assert.match(text(query(failedView.container, '[role="alert"]')), /dirty workspace blocks isolated worktree/)

    const rpcFailedView = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: { error: 'preflight rpc timed out' },
      },
    }))
    assert.match(text(query(rpcFailedView.container, '[role="alert"]')), /preflight rpc timed out/)
  })

  test('P0-4 & P2-9 dismissed hides controls and actions; launching locks actions', async () => {
    const dismissedView = await render(frameProps({
      decision: { cardId: 'card-1', phase: 'dismissed' },
    }))
    const dismissedText = text(dismissedView.container)
    assert.match(dismissedText, /已忽略/)
    assert.equal(queryAll(dismissedView.container, '[data-redline-handoff-picker]').length, 0)
    assert.equal(queryAll(dismissedView.container, 'input[type="checkbox"]').length, 0)
    assert.equal(dismissedText.includes('预检并创建'), false)
    assert.equal(dismissedText.includes('暂不创建'), false)

    const launchingView = await render(frameProps({
      decision: { cardId: 'card-1', phase: 'launching' },
    }))
    const primary = query<HTMLButtonElement>(launchingView.container, '.redline-handoff-primary')
    assert.equal(primary.disabled, true)
    assert.match(primary.textContent ?? '', /正在预检并创建/)
  })

  test('P1-5 two cards in the same conversation keep isolated DOM ids and switches', async () => {
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h('div', null,
      h(Card, frameProps({ proposal: { ...frameProps().proposal, cardId: 'card-first' } })),
      h(Card, frameProps({ proposal: { ...frameProps().proposal, cardId: 'card-second' } })),
    ))
    mounted.push(view)
    // 严格模式那条开关已经撤掉，用仍在的视觉取证开关验证 DOM id 隔离。
    const visualInputs = queryAll<HTMLInputElement>(view.container, '[id$="-redline-handoff-switch-visual"]')
    assert.equal(visualInputs.length, 2)
    assert.notEqual(visualInputs[0].id, visualInputs[1].id, 'sibling cards must never collide on DOM id')
    const secondLabel = query<HTMLLabelElement>(view.container, `label[for="${visualInputs[1].id}"]`)
    await click(secondLabel)
    assert.equal(visualInputs[0].checked, false, 'clicking card 2 must not toggle card 1')
    assert.equal(visualInputs[1].checked, true)
  })

  test('P1-6 suggested reasoning effort stays visible and is applied when picking a supporting model', async () => {
    stubCatalog()
    const view = await render(frameProps({
      proposal: {
        ...frameProps().proposal,
        details: {
          ...details,
          recommendations: { executorEffort: 'high' },
        } as unknown as Readonly<Record<string, unknown>>,
      },
    }))
    assert.match(text(view.container), /卡片建议等级：high/)
    await click(modelTrigger(view.container, 'exec'))
    await until(
      () => queryAll<HTMLButtonElement>(document.body, '[data-redline-handoff-menu="exec"] [data-redline-handoff-option="0"]').length === 1,
      'catalogue missing',
    )
    await click(query<HTMLButtonElement>(document.body, '[data-redline-handoff-menu="exec"] [data-redline-handoff-option="0"]'))
    assert.equal(effortTrigger(view.container, 'exec').dataset.redlineHandoffValue, 'high')
  })

  test('P1-7 probes can be edited inline in the expanded view and sent in payload.probes', async () => {
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    const expand = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')
    assert.ok(expand !== undefined)
    await click(expand)
    const probeInput = query<HTMLInputElement>(view.container, '.redline-handoff-probe-input')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(probeInput, 'pnpm exec tsc --noEmit')
      probeInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.deepEqual(calls[0]?.payload?.probes, [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }])
  })

  test('P1-8 & P2-10 switching back to follow-session clears remembered prefs and flags stale checks', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-a', model: 'model-a' },
    }))
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: { checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }] },
      },
    }))
    await until(() => modelTrigger(view.container, 'eval').dataset.redlineHandoffValue === '0', 'pref not loaded')
    await pickModel(view.container, 'eval', '-1')
    assert.match(text(view.container), /配置已变更/)
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null)
  })

  test('R2 visual model picker is disabled when visual switch is off, enables when ticked, and closes open menu when unticked', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await until(() => modelTrigger(view.container, 'eval').disabled === false, 'eval trigger ready')
    // Unchecked by default: disabled and clicking does not open a portal menu.
    assert.equal(checkbox(view.container, 'visual').checked, false)
    assert.equal(modelTrigger(view.container, 'visual').disabled, true)
    await click(modelTrigger(view.container, 'visual'))
    assert.equal(queryAll(document.body, '[data-redline-handoff-menu="visual"]').length, 0)

    // Tick visual switch: picker becomes enabled, can select model and effort.
    await click(checkbox(view.container, 'visual'))
    assert.equal(modelTrigger(view.container, 'visual').disabled, false)
    await pickModel(view.container, 'visual', '0')
    await pickEffort(view.container, 'visual', 'high')
    assert.equal(effortTrigger(view.container, 'visual').disabled, false)

    // Open visual menu, then untick visual switch: menu closes and both triggers disable.
    await click(modelTrigger(view.container, 'visual'))
    assert.equal(queryAll(document.body, '[data-redline-handoff-menu="visual"]').length, 1)
    await click(checkbox(view.container, 'visual'))
    assert.equal(queryAll(document.body, '[data-redline-handoff-menu="visual"]').length, 0)
    assert.equal(modelTrigger(view.container, 'visual').disabled, true)
    assert.equal(effortTrigger(view.container, 'visual').disabled, true)

    // Re-tick and launch: payload carries visual with effort.
    await click(checkbox(view.container, 'visual'))
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.equal(calls[0]?.payload?.visualEnabled, true)
    assert.deepEqual(calls[0]?.payload?.visual, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
  })

  test('R3 & R5 fallback models support reasoning effort in payload and restore from localStorage', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    const expand = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')
    assert.ok(expand !== undefined)
    await click(expand)
    await pickModel(view.container, 'eval-fallback', '0')
    await pickEffort(view.container, 'eval-fallback', 'high')
    await pickModel(view.container, 'exec-fallback', '0')
    await pickEffort(view.container, 'exec-fallback', 'low')

    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.deepEqual(calls[0]?.payload?.evaluatorFallback, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
    assert.deepEqual(calls[0]?.payload?.executorFallback, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })

    // Second card restores both fallback models and their efforts from localStorage.
    const second = await render(frameProps())
    const expand2 = queryAll<HTMLButtonElement>(second.container, 'button').find(button => button.textContent === '展开细看')
    assert.ok(expand2 !== undefined)
    await click(expand2)
    await until(() => modelTrigger(second.container, 'eval-fallback').dataset.redlineHandoffValue === '0', 'evalFallback restored')
    assert.equal(effortTrigger(second.container, 'eval-fallback').dataset.redlineHandoffValue, 'high')
    assert.equal(modelTrigger(second.container, 'exec-fallback').dataset.redlineHandoffValue, '0')
    assert.equal(effortTrigger(second.container, 'exec-fallback').dataset.redlineHandoffValue, 'low')
  })

  test('R4 picker menus render in a document.body portal with fixed positioning so card overflow cannot clip them', async () => {
    stubCatalog()
    const view = await render(frameProps())
    await click(modelTrigger(view.container, 'eval'))
    const portalMenu = query<HTMLDivElement>(document.body, '[data-redline-handoff-menu="eval"]')
    assert.equal(view.container.contains(portalMenu), false, 'menu must live outside the card container to avoid overflow clipping')
    assert.equal(portalMenu.parentElement, document.body)
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'styles', 'handoffActionCard.css'), 'utf8')
    const menuRule = /\.redline-handoff-picker-menu\s*\{([^}]*)\}/.exec(css)
    assert.ok(menuRule !== null)
    assert.match(menuRule[1], /position:\s*fixed/)
  })
})

describe('supervised handoff card — folded when the run is already merged', () => {
  test('P1-9 a completed + merged run folds the launch card to one line, and Show restores it', async () => {
    stubCatalog(CATALOG, MERGED_RUN)
    const view = await render(frameProps())
    await until(
      () => text(view.container).includes('这张发车卡已收起'),
      'the card never folded after reading the merged run',
    )
    const folded = text(view.container)
    assert.match(folded, /20261206-demo-run → dev/)
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length, 0, 'a folded card shows no controls')
    assert.equal(queryAll(view.container, 'input[type="checkbox"]').length, 0)
    assert.equal(folded.includes('预检并创建'), false)

    const show = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开')
    assert.ok(show !== undefined)
    await click(show)
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true, 'Show restores the full card')
    assert.match(text(view.container), /预检并创建/)
  })

  test('P1-9 a run that is completed but NOT merged never folds the card', async () => {
    stubCatalog(CATALOG, { ...MERGED_RUN, merged: undefined })
    const view = await render(frameProps())
    await until(
      () => queryAll(view.container, '[data-redline-handoff-picker]').length > 0,
      'picker missing',
    )
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true)
  })

  test('P1-10 the three switches stack one per row and the card body owns inset padding', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'styles', 'handoffActionCard.css'), 'utf8')
    const switchesRule = /\.redline-handoff-switches\s*\{([^}]*)\}/.exec(css)
    assert.ok(switchesRule !== null, 'the switch row must own a CSS rule')
    assert.match(switchesRule[1], /flex-direction:\s*column/, 'the three switches are one per row')
    const rootRule = /\.redline-handoff\s*\{([^}]*)\}/.exec(css)
    assert.ok(rootRule !== null, 'the card body root must own a CSS rule')
    assert.match(rootRule[1], /padding:\s*16px\s+20px\s+20px/, 'custom body must supply inset padding inside DSH zero-padding card frame')
  })

  test('P1-11 action buttons never wrap: no shrivel in a squeezed flex row, no line break in any locale', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'styles', 'handoffActionCard.css'), 'utf8')
    for (const name of ['primary', 'secondary', 'ghost']) {
      const rule = new RegExp(`\\.redline-handoff-${name}\\s*\\{([^}]*)\\}`).exec(css)
      assert.ok(rule !== null, `.redline-handoff-${name} must own a CSS rule`)
      assert.match(
        rule[1],
        /white-space:\s*nowrap/,
        `.redline-handoff-${name} must not break its label across lines (展开 / Expand must stay one line)`,
      )
      assert.match(
        rule[1],
        /flex:\s*0\s+0\s+auto/,
        `.redline-handoff-${name} must not be shrunk to a sliver by the flex row that holds it`,
      )
    }
  })

  test('automatic static preflight surfaces red lights on mount and shows a compact note when green', async () => {
    stubCatalog(CATALOG, null, [
      { id: 'probes.commands', level: 'red', title: '探针命令', detail: '探针脚本不存在', fix: '请改路径' },
      { id: 'tasks.scope', level: 'green', title: '任务 scope 路径', detail: 'ok' },
    ])
    const redView = await render(frameProps())
    await until(() => text(redView.container).includes('探针脚本不存在'), 'auto preflight red light never appeared')
    assert.match(text(redView.container), /自动静态预检发现红灯/)

    stubCatalog(CATALOG, null, [
      { id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' },
      { id: 'tasks.scope', level: 'green', title: '任务 scope 路径', detail: 'ok' },
    ])
    const greenView = await render(frameProps())
    await until(() => text(greenView.container).includes('静态预检已通过'), 'auto preflight green note never appeared')
    assert.equal(queryAll(greenView.container, '.redline-handoff-check').length, 0, 'green static preflight stays compact')
  })

  test('automatic static preflight does not fire on launched or dismissed cards', async () => {
    let preflightCalls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.preflight') preflightCalls += 1
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      return Response.json({ ok: true, value: CATALOG })
    }) as typeof fetch
    await render(frameProps({ decision: { cardId: 'card-1', phase: 'dismissed' } }))
    await render(frameProps({ decision: { cardId: 'card-1', phase: 'launched', data: { sessionId: 's-1' } } }))
    assert.equal(preflightCalls, 0)
  })
})

describe('supervised handoff card — repository rules', () => {
  test('the body stylesheet is a real stylesheet with our namespace only', () => {
    const cssPath = join(import.meta.dirname, '..', '..', 'src', 'client', 'styles', 'handoffActionCard.css')
    assert.equal(existsSync(cssPath), true, 'the sheet exists and is imported by the client entry')
    const css = readFileSync(cssPath, 'utf8')
    assert.match(css, /\.redline-handoff\b/)
    // The client entry must ship it: an unloaded sheet renders an unstyled card.
    const entry = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'index.ts'), 'utf8')
    assert.ok(entry.includes("import './styles/handoffActionCard.css'"))
  })
})

// ---------------------------------------------------------------------------
// 展开后的预检反馈位置（用户实测反馈）
//
// 症状：展开「展开细看」后，验收标准 / 任务表 / 探针 / 高级模型会把卡片拉长，
// 预检清单若留在顶部，点完「仅预检」时红黄灯全在屏幕外，等于没反馈。
// 断言两件事：清单必须排在展开内容【之后】且紧贴操作按钮【之前】；拿到新结果后
// 必须把它滚进可视区（只对人为点击，不让挂载时的静默预检抢滚动条）。
// ---------------------------------------------------------------------------
describe('supervised handoff card — preflight feedback placement', () => {
  const checks = [
    { id: 'permission.ledger', level: 'yellow' as const, title: '会话权限', detail: '台账在工作区外', fix: '勾选 danger-full-access' },
  ]

  test('the check list sits after the expanded details and right before the action buttons', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: { cardId: 'card-1', phase: 'preflight-ok', data: { checks } },
    }))
    const container = view.container
    const list = query<HTMLElement>(container, '.redline-handoff-checks')
    assert.ok(list !== null, 'the preflight list must render')
    assert.match(text(list), /会话权限/)

    // 展开后才有「高级模型」那一段：清单必须在它之后，否则展开就把结果顶出屏幕。
    await click(queryAll<HTMLButtonElement>(container, 'button').find(button => button.textContent === '展开细看')!)
    const detail = query<HTMLElement>(container, '.redline-handoff-detail')
    assert.ok(detail !== null)
    assert.equal(
      (detail.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      true,
      'the list must come AFTER the expanded details',
    )

    const actions = query<HTMLElement>(container, '.redline-handoff-actions')
    assert.ok(actions !== null)
    assert.equal(
      (list.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      true,
      'the list must come BEFORE the action row so it is visible when you click',
    )
  })

  test('a human-triggered preflight scrolls the fresh result into view, the mount-time one does not', async () => {
    stubCatalog()
    const scrolled: string[] = []
    Object.defineProperty(globalThis.Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: function scrollIntoView(this: Element) { scrolled.push(this.className) },
    })
    try {
      const view = await render(frameProps({
        decision: { cardId: 'card-1', phase: 'preflight-ok', data: { checks } },
      }))
      assert.deepEqual(scrolled, [], 'the silent mount-time preflight must not steal the scroll')

      // 「仅预检」只在展开态提供：先展开，再点它（正是用户出问题的那个路径）。
      await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
      const preflightOnly = queryAll<HTMLButtonElement>(view.container, 'button')
        .find(button => button.textContent === '仅预检')
      assert.ok(preflightOnly !== undefined)
      await click(preflightOnly)
      await until(() => scrolled.length > 0, 'a clicked preflight never scrolled its result into view')
      assert.match(scrolled.at(-1) ?? '', /redline-handoff-checks/)
    } finally {
      delete (globalThis.Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    }
  })
})

// ---------------------------------------------------------------------------
// E2–E9 · 执行模型默认跟随发起会话（docs/26 §二十）
//
// 三个可观察量：carrier.models 请求里有没有 sessionId、执行模型控件的
// data-redline-handoff-value、以及 localStorage 里到底写了什么。
// ---------------------------------------------------------------------------

interface ModelsCall {
  readonly op: string
  readonly sessionId?: string
}

function stubCatalogWithSession(
  sessionModel: unknown,
  calls: ModelsCall[],
  models: unknown = CATALOG,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string; sessionId?: string }
    calls.push({ op: String(body.op), ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }) })
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
    if (body.op === 'guard.preflight') {
      return Response.json({ ok: true, value: { ok: true, checks: [], elapsedMs: 1 } })
    }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: { ...(models as object), ...(sessionModel === undefined ? {} : { sessionModel }) } })
  }) as typeof fetch
}

function execValue(container: HTMLElement): string {
  return modelTrigger(container, 'exec').dataset.redlineHandoffValue ?? ''
}

describe('supervised handoff card — the executor follows the source session (docs/26 §二十)', () => {
  test('E2/E5 the card asks for the source session model and preselects it', async () => {
    const calls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-b', model: 'model-b' }, calls)
    const view = await render(frameProps())
    await until(() => execValue(view.container) === '1', 'the session model must be preselected')
    const modelsCall = calls.find(call => call.op === 'carrier.models')
    assert.equal(modelsCall?.sessionId, 'source-session', '必须带上发起会话的 id，否则宿主不知道问谁')
    assert.match(text(view.container), /跟随发起会话的模型/, '跟随是一句可见的事实，不是一个隐藏的默认值')
  })

  test('E9 merely following writes NOTHING to the preferences', async () => {
    const calls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-b', model: 'model-b' }, calls)
    const view = await render(frameProps())
    await until(() => execValue(view.container) === '1', 'the session model must be preselected')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null, '自动跟随不等于把那个模型钉死')
  })

  test('E3 a session model the catalogue does not list stays unselected and says why', async () => {
    const calls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-gone', model: 'model-gone' }, calls)
    const view = await render(frameProps())
    await until(() => calls.some(call => call.op === 'carrier.models'), 'the catalogue must arrive')
    await until(() => query<HTMLElement>(view.container, '[data-redline-exec-session-model]') !== null, 'the hint must appear')
    assert.equal(execValue(view.container), '-1', '绝不乱选第一个模型')
    const hint = query<HTMLElement>(view.container, '[data-redline-exec-session-model]')
    assert.equal(hint.dataset.redlineExecSessionModel, 'unavailable')
    assert.match(text(hint), /不可作为执行模型/)
  })

  test('E7/E8 an explicit pick is remembered; "follow the session" clears it and returns', async () => {
    const calls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-b', model: 'model-b' }, calls)
    const view = await render(frameProps())
    await until(() => execValue(view.container) === '1', 'the session model must be preselected')

    // E7 · 显式改选 → 立刻记住。
    await pickModel(view.container, 'exec', '0')
    assert.equal(execValue(view.container), '0')
    const stored = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: { provider: string; model: string }
    }
    assert.deepEqual(stored.executor, { provider: 'provider-a', model: 'model-a' }, '人选的必须写下来')

    // E8 · 菜单顶部的「跟随当前会话」→ 清除偏好、立刻回到会话模型（provider-b）。
    await click(modelTrigger(view.container, 'exec'))
    const follow = query<HTMLButtonElement>(document.body,
      '[data-redline-handoff-menu="exec"] [data-redline-handoff-option="-1"]')
    assert.match(text(follow), /跟随当前会话/, '菜单顶部必须是"跟随当前会话"，不是干巴巴的"跟随"')
    await click(follow)
    assert.equal(execValue(view.container), '1', '清除偏好之后立刻回到会话模型')
    const cleared = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: unknown
      executorEffort?: unknown
    }
    assert.equal(cleared.executor, undefined)
    assert.equal(cleared.executorEffort, undefined)
  })
})

// ---------------------------------------------------------------------------
// K1–K3/K6 · 本会话上一张同类卡的三态比对（docs/26 §二十一）
//
// 只观察三样东西：卡面上有没有那条对比、它的 data 值、以及「预检并创建」是否照常可点。
// ---------------------------------------------------------------------------

/** 与卡片自己的 details 逐字一致的「上一张卡」投影（= same）。 */
const SAME_PREVIOUS_PLAN = {
  goal: '把导出功能做成一条可验证的端到端切片',
  acceptance: 'pnpm exec tsc --noEmit 退出码 0；evidence/ 有报告',
  discipline: '证据真实；不扩范围',
  tasks: [
    { id: 'T1', title: '导出切片', scope: ['src'], dependsOn: [], carryIn: [] },
    { id: 'T2', title: '门禁全绿', scope: ['src'], dependsOn: ['T1'], carryIn: [] },
  ],
  probes: [{ taskId: 'T1', command: 'node --version' }],
}

function stubPreflightWith(previousPlan: unknown, calls: ModelsCall[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
    calls.push({ op: String(body.op) })
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
    if (body.op === 'guard.preflight') {
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [],
          elapsedMs: 1,
          ...(previousPlan === undefined ? {} : { previousPlan }),
        },
      })
    }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: CATALOG })
  }) as typeof fetch
}

describe('supervised handoff card — the previous card in this session (docs/26 §二十一)', () => {
  test('K1 without a previous card nothing is shown at all', async () => {
    const calls: ModelsCall[] = []
    stubPreflightWith(undefined, calls)
    const view = await render(frameProps())
    await until(() => calls.some(call => call.op === 'guard.preflight'), 'the automatic preflight must run')
    await flush()
    assert.equal(view.container.querySelector('[data-redline-card-comparison]'), null, 'fresh 不显示任何对比')
  })

  test('K2 an identical previous plan is one read-only line', async () => {
    const calls: ModelsCall[] = []
    stubPreflightWith(SAME_PREVIOUS_PLAN, calls)
    const view = await render(frameProps())
    await until(() => query<HTMLElement>(view.container, '[data-redline-card-comparison]') !== null,
      'the comparison line must appear')
    const note = query<HTMLElement>(view.container, '[data-redline-card-comparison]')
    assert.equal(note.dataset.redlineCardComparison, 'same')
    assert.match(text(note), /与本会话上一张卡计划一致/)
  })

  test('K3 a changed field is listed by name and still never blocks creation', async () => {
    const calls: ModelsCall[] = []
    stubPreflightWith({ ...SAME_PREVIOUS_PLAN, goal: '上一版的目标', discipline: '上一版的纪律' }, calls)
    const view = await render(frameProps())
    await until(() => query<HTMLElement>(view.container, '[data-redline-card-comparison]') !== null,
      'the comparison must appear')
    const block = query<HTMLElement>(view.container, '[data-redline-card-comparison]')
    assert.equal(block.dataset.redlineCardComparison, 'diff')
    const fields = queryAll<HTMLElement>(view.container, '[data-redline-card-diff]')
      .map(item => item.dataset.redlineCardDiff)
    assert.deepEqual(fields, ['goal', 'discipline'], '只列出真正不同的类别')
    assert.match(text(block), /目标/)
    assert.match(text(block), /纪律/)
    // K6：差异不拦截 —— 创建按钮仍在，点下去照样发车。
    const launch = query<HTMLButtonElement>(view.container, '.redline-handoff-primary')
    assert.equal(launch.disabled, false)
    await click(launch)
    await until(() => calls.length > 0 && query<HTMLButtonElement>(view.container, '.redline-handoff-primary') !== null,
      'the click must be handled')
    const acts = queryAll<HTMLButtonElement>(view.container, '.redline-handoff-primary')
    assert.ok(acts.length > 0)
  })
})

// ---------------------------------------------------------------------------
// 体检 8 项上卡片（R3）
//
// 判据只有一处：宿主 `guard.preflight` 回答里的 `exam`（`docs/30`）。卡片**只读**
// `items[].level`，把红/黄并进既有的检查清单；红灯禁用「发车」与「定时」——
// 2026-12-16 的定时卡就是没在出卡时看见红灯，到点才在 `guard.prepare` 发现
// 「什么都没发生」。
// ---------------------------------------------------------------------------

/** 一份完整的 8 项报告：`over` 逐项改等级，其余取绿。 */
function examOf(over: Partial<Record<string, 'green' | 'yellow' | 'red' | 'gray'>> = {}) {
  const levels = Object.values(over)
  return {
    version: REDLINE_EXAM_VERSION,
    fingerprint: 'f'.repeat(64),
    ok: !levels.includes('red'),
    items: REDLINE_EXAM_ITEMS.map(item => ({
      id: item.id,
      level: over[item.id] ?? 'green',
      title: item.title,
      detail: item.title + ' 的体检说明',
      ...(over[item.id] === 'red' ? { fix: '按体检建议改好这一项' } : {}),
    })),
  }
}

/** 桩：`guard.preflight` 回答同时带 `checks` 与 `exam`，并把请求体记下来。 */
function stubPreflightAnswer(
  exam: unknown,
  options: {
    readonly checks?: readonly unknown[]
    readonly bodies?: Record<string, unknown>[]
  } = {},
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    options.bodies?.push(body)
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
    if (body.op === 'guard.preflight') {
      return Response.json({
        ok: true,
        value: { ok: true, checks: options.checks ?? [], elapsedMs: 5, exam },
      })
    }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: CATALOG })
  }) as typeof fetch
}

function primaryOf(container: HTMLElement): HTMLButtonElement {
  return query<HTMLButtonElement>(container, '.redline-handoff-primary')
}

describe('supervised handoff card — 体检 8 项上卡（docs/30 · R3）', () => {
  test('体检红灯逐条显示（id/说明/怎么改），并禁用「发车」与「定时」', async () => {
    stubPreflightAnswer(examOf({ 'cost.estimate': 'red' }), {
      checks: [{ id: 'worktree.service', level: 'green', title: '工作树服务', detail: '可用' }],
    })
    const view = await render(frameProps())
    await until(() => text(view.container).includes('成本量级写进卡'), 'the exam red light never appeared')
    // 红灯那一条在既有清单里，带 red 等级、标题、说明与「怎么改」。
    const reds = queryAll<HTMLElement>(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]')
    assert.equal(reds.length, 1, 'only the exam red is red')
    assert.match(text(reds[0]!), /成本量级写进卡/)
    assert.match(text(reds[0]!), /按体检建议改好这一项/)
    // 说法是「体检红灯改卡」，不是「改探针」。
    assert.match(text(view.container), /发车前体检有红灯/)
    // 这一个按钮同时是「发车」与「定时执行」的入口：红灯两种都不许点。
    assert.equal(primaryOf(view.container).disabled, true)
  })

  test('体检只有黄灯：照样列出来，但不拦发车（黄 = 提醒，不是红）', async () => {
    stubPreflightAnswer(examOf({ 'deps.available': 'yellow' }))
    const view = await render(frameProps())
    await until(() => text(view.container).includes('依赖（命令/接口/凭据）现在就有'), 'the exam yellow never appeared')
    const yellows = queryAll<HTMLElement>(view.container, '.redline-handoff-check[data-redline-handoff-level="yellow"]')
    assert.equal(yellows.length, 1)
    assert.match(text(view.container), /自动静态预检有提醒项/)
    assert.equal(primaryOf(view.container).disabled, false, 'a yellow light never blocks the launch')
  })

  test('体检全绿：清单保持紧凑、可以发车', async () => {
    stubPreflightAnswer(examOf(), {
      checks: [{ id: 'worktree.service', level: 'green', title: '工作树服务', detail: '可用' }],
    })
    const view = await render(frameProps())
    await until(() => text(view.container).includes('静态预检已通过'), 'the green note never appeared')
    assert.equal(queryAll(view.container, '.redline-handoff-check').length, 0, 'green exam items are never listed')
    assert.equal(text(view.container).includes('发车前体检有红灯'), false)
    assert.equal(primaryOf(view.container).disabled, false)
  })

  test('卡上的 costEstimate 真的传进了预检调用（不传就等于把这张卡判红）', async () => {
    const bodies: Record<string, unknown>[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const proposal = frameProps().proposal as unknown as { details: Record<string, unknown> }
    const view = await render(frameProps({
      proposal: {
        ...(frameProps().proposal as unknown as Record<string, unknown>),
        details: { ...proposal.details, costEstimate: '约 8 万 tokens / 半天' },
      } as never,
    }))
    await until(() => bodies.some(body => body.op === 'guard.preflight'), 'the auto pre-flight never ran')
    const call = bodies.find(body => body.op === 'guard.preflight')
    assert.equal(call?.costEstimate, '约 8 万 tokens / 半天')
    assert.equal(primaryOf(view.container).disabled, false)
  })

  test('反例：卡上没有 costEstimate 时，请求里不出现这个键（不替人编一个值）', async () => {
    const bodies: Record<string, unknown>[] = []
    stubPreflightAnswer(examOf({ 'cost.estimate': 'red' }), { bodies })
    await render(frameProps())
    await until(() => bodies.some(body => body.op === 'guard.preflight'), 'the auto pre-flight never ran')
    const call = bodies.find(body => body.op === 'guard.preflight')
    assert.equal(Object.hasOwn(call ?? {}, 'costEstimate'), false)
  })
})

// ---------------------------------------------------------------------------
// P2-1 · 决策记录里的体检不能被丢掉
//
// 现场：这张卡点过「仅预检」或失败重试过之后，记录里的 `checks` 非空，自动预检被
// 跳过；过去只解析 `checks`、不解析 `exam`，于是记录里的红灯既看不见也拦不住 ——
// 「发车 / 定时」按钮会重新可用。这里把记录里的体检也变成同一份清单与同一个禁用态。
// ---------------------------------------------------------------------------

describe('supervised handoff card — 决策记录里的体检（P2-1）', () => {
  test('记录里有红体检 + 非空 checks：红灯可见且「发车/定时」禁用', async () => {
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'failed',
        data: {
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam: examOf({ 'cost.estimate': 'red' }),
        },
      },
    }))
    await until(() => text(view.container).includes('成本量级写进卡'), '记录里的体检红灯没有出现在卡上')
    const reds = queryAll<HTMLElement>(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]')
    assert.equal(reds.length, 1, '记录里的红灯只画一次')
    assert.match(text(reds[0]!), /按体检建议改好这一项/)
    assert.equal(primaryOf(view.container).disabled, true, '记录里的体检红灯必须继续禁用主按钮')
    assert.match(text(view.container), /发车前体检有红灯/)
  })

  test('记录里的体检全绿：非空 checks 照常显示，按钮可用', async () => {
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: {
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam: examOf(),
        },
      },
    }))
    await flush()
    assert.equal(queryAll(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 0)
    assert.equal(primaryOf(view.container).disabled, false)
  })

  test('历史卡（记录里没有 exam）：行为与改动前一致', async () => {
    // 老记录只有预检行：它照常显示，但不新增「体检红灯」那句、也不禁用重试 ——
    // 与改动前逐字相同的行为，正是「形状缺 exam 时历史记录不变」要守住的。
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: { checks: [{ id: 'probes.commands', level: 'red', title: '探针命令', detail: '找不到命令：missing-xyz' }] },
      },
    }))
    await flush()
    assert.equal(queryAll(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 1)
    assert.equal(text(view.container).includes('发车前体检有红灯'), false)
    assert.equal(primaryOf(view.container).disabled, false)
  })
})

// ---------------------------------------------------------------------------
// P2-2 · 成本量级的人工入口
//
// 模型漏写/写错 `costEstimate` 时，人必须能在卡上补/改，而不是回会话让模型重出卡。
// 人工值（非空）优先；清空 = 不写空键，回落到卡里的值。
// ---------------------------------------------------------------------------

function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  return act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('supervised handoff card — 成本量级的人工入口（P2-2）', () => {
  test('在卡上填成本 → 自动预检请求与发车载荷都带这个值', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const view = await render(frameProps({}, calls))
    await until(() => bodies.some(body => body.op === 'guard.preflight'), '自动预检没有跑')
    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    assert.equal(input.value, '', '卡里没有值时，输入框也不许替人编一个')
    await setInputValue(input, '约 12 万 tokens / 半天')
    await until(
      () => bodies.some(body => body.op === 'guard.preflight' && body.costEstimate === '约 12 万 tokens / 半天'),
      '人工填写的成本没有进预检请求',
    )
    await click(primaryOf(view.container))
    await until(() => calls.length > 0, 'the launch click never reached act')
    assert.equal(calls[0]?.payload?.costEstimate, '约 12 万 tokens / 半天', '发车载荷必须带同一个人工值')
  })

  test('清空输入 → 请求里不出现这个键（不写空键）', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const view = await render(frameProps({}, calls))
    await until(() => bodies.some(body => body.op === 'guard.preflight'), '自动预检没有跑')
    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    await setInputValue(input, '约 12 万 tokens / 半天')
    await until(
      () => bodies.some(body => body.op === 'guard.preflight' && body.costEstimate === '约 12 万 tokens / 半天'),
      '人工值没有进预检请求',
    )
    await setInputValue(input, '')
    await until(() => {
      const callsWithPreflight = bodies.filter(body => body.op === 'guard.preflight')
      const last = callsWithPreflight.at(-1)
      return last !== undefined && !Object.hasOwn(last, 'costEstimate')
    }, '清空之后预检请求里仍然带着 costEstimate')
    await click(primaryOf(view.container))
    await until(() => calls.length > 0, 'the launch click never reached act')
    assert.equal(Object.hasOwn(calls[0]?.payload ?? {}, 'costEstimate'), false, '清空后不许把空串写进载荷')
  })

  test('默认值来自卡里的值；清空后回落到卡里的值', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const base = frameProps().proposal as unknown as { details: Record<string, unknown> }
    const cardCost = '约 8 万 tokens / 半天'
    const view = await render(frameProps({
      act: async (verb: string, payload?: Record<string, unknown>) => {
        calls.push({ verb, payload })
        return { status: 'settled' }
      },
      proposal: {
        ...(frameProps().proposal as unknown as Record<string, unknown>),
        details: { ...base.details, costEstimate: cardCost },
      } as never,
    }))
    await until(() => bodies.some(body => body.op === 'guard.preflight'), '自动预检没有跑')
    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    assert.equal(input.value, cardCost, '模型写的值作默认值')
    assert.equal(bodies.find(body => body.op === 'guard.preflight')?.costEstimate, cardCost)
    await setInputValue(input, '')
    // 清空人工值 = 撤掉覆盖：载荷里不出现这个键，宿主按卡里的值合并（回落到默认）。
    await click(primaryOf(view.container))
    await until(() => calls.length > 0, 'the launch click never reached act')
    assert.equal(Object.hasOwn(calls[0]?.payload ?? {}, 'costEstimate'), false, '清空后回落到卡里的值，不写空键')
  })
})

// ---------------------------------------------------------------------------
// P3 · 成本输入的防抖（约 400ms）
//
// 症状：成本是一个逐字变化的 text input，而每次自动预检都要读盘、解析探针、跑依赖
// 检查 —— 「约 25 万 tokens / 半天」这样一句话会连发约 20 次 `guard.preflight`，
// 卡界面也白烧宿主 IO。这里钉三件事：窗口内不跑；停顿后恰好跑一次且带完整文本；
// 窗口内点「发车」用的仍是当前输入值（不是 timer 捕获的旧值）。
// ---------------------------------------------------------------------------

/** 在 act 内推进假时钟：timer 里的 setState 与随后的 effect 一起落地后才返回。 */
async function tick(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
  await flush()
}

function preflightBodiesOf(bodies: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return bodies.filter(body => body.op === 'guard.preflight')
}

describe('supervised handoff card — 成本输入防抖（P3）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  test('连敲 5 个字符：窗口内一次都不预检；停顿后恰好一次，且带最后那串完整文本', async () => {
    const bodies: Record<string, unknown>[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const view = await render(frameProps())
    await flush()
    const baseline = preflightBodiesOf(bodies).length
    assert.equal(baseline, 1, '挂载时的那次自动预检照旧立即跑（防抖只作用于成本输入）')

    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    const typed = ['约', '约 ', '约 2', '约 25', '约 25 万 tokens / 半天']
    for (const value of typed) await setInputValue(input, value)
    assert.equal(input.value, typed.at(-1), '输入框受控：值立刻更新，不掉字')

    await tick(COST_ESTIMATE_DEBOUNCE_MS - 1)
    assert.equal(preflightBodiesOf(bodies).length, baseline, '防抖窗口内敲字不许触发预检')

    await tick(1)
    const calls = preflightBodiesOf(bodies)
    assert.equal(calls.length, baseline + 1, '停顿后恰好补跑一次，不是每个字符一次')
    assert.equal(calls.at(-1)?.costEstimate, '约 25 万 tokens / 半天', '预检请求里是最后那串完整文本')
  })

  test('防抖窗口内点「发车」：载荷里的 costEstimate 是最新输入值', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubPreflightAnswer(examOf(), { bodies })
    const view = await render(frameProps({}, calls))
    await flush()
    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    await setInputValue(input, '约 25 万')
    await setInputValue(input, '约 25 万 tokens / 半天')
    // 仍在窗口内：自动预检还没跟上这次输入，但人已经点了发车。
    await tick(COST_ESTIMATE_DEBOUNCE_MS - 1)
    assert.equal(preflightBodiesOf(bodies).length, 1, '窗口内自动预检还没重跑')
    await click(primaryOf(view.container))
    assert.equal(calls.length, 1, '发车必须立刻发出')
    assert.equal(calls[0]?.payload?.costEstimate, '约 25 万 tokens / 半天', '载荷读当前状态，不是 timer 捕获值')
  })

  test('反例：没有成本输入时，挂载只跑一次预检且请求里没有这个键', async () => {
    const bodies: Record<string, unknown>[] = []
    stubPreflightAnswer(examOf({ 'cost.estimate': 'red' }), { bodies })
    await render(frameProps())
    await flush()
    await tick(1_000)
    const calls = preflightBodiesOf(bodies)
    assert.equal(calls.length, 1, '没有输入就没有可防抖的变化：只跑挂载那一次')
    assert.equal(Object.hasOwn(calls[0] ?? {}, 'costEstimate'), false)
  })
})

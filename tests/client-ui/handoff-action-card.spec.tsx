// 方案 A 的督导 Action Card（`src/client/components/handoffActionCard.tsx`）——
// 用真实 React 在 jsdom 里渲染，断言来自需求判定表 C1–C7。
//
// 这里渲染的是 DSH 会交给 Body 的那套 props（proposal/decision/summary/fallback/
// Folded/act/t），只有 `act` 与模型目录的传输是桩：卡片自己的行为必须真实。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test, vi } from 'vitest'
import { Suspense, act, createElement as h, startTransition, useLayoutEffect } from 'react'
import { HANDOFF_PREFS_KEY } from '../../src/client/actionCardPrefs'
import { COST_ESTIMATE_DEBOUNCE_MS, autoPreflightInputOf, makeHandoffActionCard, type HandoffCardFrameProps } from '../../src/client/components/handoffActionCard'
import type { ClientCtx } from '../../src/client/services'
import {
  SUPERVISED_HANDOFF_ACTION,
  handoffGuardPreflightFieldsOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
} from '../../src/shared/redline-action-card'
import { REDLINE_EXAM_ITEMS, REDLINE_EXAM_VERSION } from '../../src/shared/redline-exam'
import { DANGER_FULL_ACCESS, HANDOFF_DANGER_FULL_ACCESS_DEFAULT } from '../../src/shared/redline-permission'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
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
    // r6 P2-2：记录里 checks 含红灯但 data.error 缺失（C5 / 历史形状）时主按钮同样必须禁用，不能只展示不拦截。
    assert.equal(primaryOf(view.container).disabled, true, '红灯记录即使没有 data.error 也必须禁用主按钮')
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
    stubCatalog()
    const view = await render(frameProps({
      act: async () => ({ status: 'refused', reason: 'supervisor run is missing' }),
    }))
    await until(() => primaryOf(view.container).disabled === false, 'auto preflight did not settle')
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)
    assert.match(text(view.container), /supervisor run is missing/)
  })

  test('a lost reply says the result is unconfirmed', async () => {
    stubCatalog()
    const view = await render(frameProps({ act: async () => undefined }))
    await until(() => primaryOf(view.container).disabled === false, 'auto preflight did not settle')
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
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await until(() => primaryOf(view.container).disabled === false, 'auto preflight did not settle')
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

  test('历史卡（记录里没有 exam）的红灯同样拦截：不新增体检说法，但主按钮禁用', async () => {
    // 老记录只有预检行：红灯照常显示；缺 exam 不新增「体检红灯」说法，
    // 但 checks 里的红灯必须 fail-closed 禁用主按钮（r6 P2-2）。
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
    assert.equal(primaryOf(view.container).disabled, true, '历史记录里的预检红灯必须拦截发车')
  })

  test('记录 checks 与 exam 同 id（cost.estimate）：只渲染一行，不重复画红灯', async () => {
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'failed',
        data: {
          checks: [{
            id: 'cost.estimate',
            level: 'red',
            title: '预估花费',
            detail: '记录里的预检红灯',
            fix: '记录里的改法',
          }],
          exam: examOf({ 'cost.estimate': 'red' }),
        },
      },
    }))
    await flush()
    const rows = queryAll<HTMLElement>(view.container, '.redline-handoff-check')
    assert.equal(rows.length, 1, 'same id is only rendered once')
    assert.match(text(rows[0]!), /记录里的改法/)
    assert.equal(text(view.container).includes('按体检建议改好这一项'), false, 'exam duplicate is not appended')
    assert.equal(primaryOf(view.container).disabled, true)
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

// ---------------------------------------------------------------------------
// P1（2026-12-17 审查 §2.2 第 2–4 条）：自动预检与当前 plan 同源、失败不静默、
// 父组件重渲染不重置用户编辑。
//
// 这里不再用「固定回同一答案」的桩：每个请求都按请求体决定回答，并断言请求体
// 带的是用户当前控件值（goal / kind / editedProbes / worktree / acceptance /
// costEstimate）。漏传任一字段，桩就会回红或断言失败。
// ---------------------------------------------------------------------------

type DynamicPreflightAnswer =
  | { readonly rpcError: { readonly code: string; readonly message: string } }
  | { readonly raw: unknown }
  | { readonly checks?: readonly unknown[]; readonly exam?: unknown; readonly previousPlan?: unknown }

/** 按请求体动态回答的 `guard.preflight` 桩；把每个请求体记进 `bodies`。 */
function stubDynamicPreflight(
  decide: (body: Record<string, unknown>) => DynamicPreflightAnswer,
  bodies: Record<string, unknown>[],
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    bodies.push(body)
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
    if (body.op === 'guard.preflight') {
      const answer = decide(body)
      if ('rpcError' in answer) return Response.json({ ok: false, error: answer.rpcError })
      if ('raw' in answer) return Response.json({ ok: true, value: answer.raw })
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: answer.checks ?? [],
          elapsedMs: 5,
          ...(answer.exam === undefined ? {} : { exam: answer.exam }),
          ...(answer.previousPlan === undefined ? {} : { previousPlan: answer.previousPlan }),
        },
      })
    }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: CATALOG })
  }) as typeof fetch
}

function proposalWith(cardDetails: Record<string, unknown>): HandoffCardFrameProps['proposal'] {
  return {
    cardId: 'card-1',
    action: SUPERVISED_HANDOFF_ACTION,
    title: '督导交接卡',
    brief: '一句话说明',
    details: cardDetails as unknown as Readonly<Record<string, unknown>>,
  }
}

/** 不用 act 包住渲染时，按真实 macrotask 轮询 React 提交与异步回执。 */
async function untilReal(fn: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(message)
}
describe('supervised handoff card — 自动预检与当前 plan 同源（P1）', () => {
  test('请求体带 goal/kind/当前探针/worktree/acceptance/costEstimate；编辑探针后自动预检重算、红灯消失', async () => {
    const bodies: Record<string, unknown>[] = []
    const goal = '把导出功能做成可验证的一条端到端切片'
    const acceptance = 'pnpm exec tsc --noEmit 退出码 0；src/export.csv 存在'
    const costEstimate = '约 5 万 tokens / 半天'
    const cardDetails = {
      ...details,
      goal,
      acceptance,
      costEstimate,
      tasks: [{ id: 'T1', title: '导出切片', acceptance: ['src/export.csv 存在'], scope: ['src'], kind: 'refactor' }],
      probes: [{ taskId: 'T1', command: 'definitely-missing-xyz --version' }],
    }
    stubDynamicPreflight((body) => {
      const probes = body.probes as { cmd?: string; args?: string[] }[] | undefined
      const bad = (probes ?? []).some(probe => probe.cmd === 'definitely-missing-xyz')
      return {
        checks: [{ id: 'probes.commands', level: bad ? 'red' : 'green', title: '探针命令', detail: bad ? '探针脚本不存在' : '探针可解析' }],
        exam: examOf(),
      }
    }, bodies)
    const view = await render(frameProps({ proposal: proposalWith(cardDetails) }))
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === true,
      '第一次自动预检没有跑或没有禁用主按钮')
    const first = preflightBodiesOf(bodies)[0]!
    assert.equal(first.goal, goal, 'goal 必须原样进自动预检')
    assert.equal(first.acceptance, acceptance)
    assert.equal(first.costEstimate, costEstimate)
    assert.equal(first.cardId, 'card-1')
    assert.equal(first.guardTier, 'supervised')
    assert.equal(first.worktree, false)
    assert.equal(first.permissionPreset, DANGER_FULL_ACCESS)
    assert.equal((first.tasks as Record<string, unknown>[])[0]?.kind, 'refactor', 'kind 必须随自动预检任务行发出')
    assert.deepEqual((first.probes as { id?: string; cmd: string; args: string[] }[])[0],
      { id: 'T1', cmd: 'definitely-missing-xyz', args: ['--version'] })

    // 后端 ok=true 的红灯是「预检红灯」，不是 RPC 失败：状态是 ok，不出现失败文案。
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '红灯结果没有落到 ok 状态')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight-error]'), null,
      '后端红灯不得混成 RPC 失败')
    assert.match(text(view.container), /自动静态预检发现红灯/)
    assert.equal(primaryOf(view.container).disabled, true)

    // 编辑探针 → 自动预检按 editedProbes 重算 → 红灯消失、按钮放开。
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    const probeInput = query<HTMLInputElement>(view.container, '.redline-handoff-probe-input')
    await setInputValue(probeInput, 'node --version')
    await until(() => {
      const last = preflightBodiesOf(bodies).at(-1)
      const probes = last?.probes as { cmd?: string; args?: string[] }[] | undefined
      return probes?.[0]?.cmd === 'node' && probes?.[0]?.args?.[0] === '--version'
    }, '编辑后的探针没有进入自动预检请求')
    await until(() => primaryOf(view.container).disabled === false && !text(view.container).includes('探针脚本不存在'),
      '改对探针后红灯没有消失')
    assert.equal(queryAll(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 0)
  })

  test('取消 worktree 勾选后自动预检按本地 worktree 状态重算，红灯结果更新', async () => {
    const bodies: Record<string, unknown>[] = []
    const cardDetails = { ...details, recommendations: { wantWorktree: true } }
    stubDynamicPreflight((body) => ({
      checks: [{
        id: 'worktree.service',
        level: body.worktree === true ? 'red' : 'green',
        title: '工作树服务',
        detail: body.worktree === true ? '工作树服务不可用' : '工作树服务可用',
      }],
      exam: examOf(),
    }), bodies)
    const view = await render(frameProps({ proposal: proposalWith(cardDetails) }))
    await until(() => preflightBodiesOf(bodies).some(body => body.worktree === true) && primaryOf(view.container).disabled === true,
      '初始自动预检没有按勾选的 worktree 跑')
    assert.equal(checkbox(view.container, 'worktree').checked, true)
    assert.match(text(view.container), /工作树服务不可用/)

    await click(checkbox(view.container, 'worktree'))
    await until(() => preflightBodiesOf(bodies).some(body => body.worktree === false), '取消勾选后自动预检没有重算')
    await until(() => primaryOf(view.container).disabled === false && !text(view.container).includes('工作树服务不可用'),
      '取消 worktree 后红灯没有消失')
    assert.equal(preflightBodiesOf(bodies).at(-1)?.worktree, false)
  })

  test('goal.readable 红（短目标）时显示体检红灯并禁用主按钮；goal 原样进自动预检', async () => {
    const bodies: Record<string, unknown>[] = []
    const shortGoal = '短目标'
    const cardDetails = { ...details, goal: shortGoal }
    stubDynamicPreflight((body) => ({
      checks: [{ id: 'tasks.scope', level: 'green', title: '任务 scope 路径', detail: 'ok' }],
      // 只有请求里真的带着短目标，才判 goal.readable 红；漏传 goal 的旧实现会拿到绿。
      exam: examOf(typeof body.goal === 'string' && body.goal.trim().length >= 8 ? {} : { 'goal.readable': 'red' }),
    }), bodies)
    const view = await render(frameProps({ proposal: proposalWith(cardDetails) }))
    await until(() => preflightBodiesOf(bodies).some(body => body.goal === shortGoal), 'goal 没有进自动预检请求')
    await until(() => primaryOf(view.container).disabled === true && text(view.container).includes('目标外人能听懂'),
      'goal.readable 红灯没有显示或没有禁用主按钮')
    assert.match(text(view.container), /发车前体检有红灯/)
  })

  test('自动预检 RPC 失败：显示 code/message 与失败状态、禁用主按钮、不显示通过；重试成功后恢复可发车', async () => {
    const bodies: Record<string, unknown>[] = []
    let attempts = 0
    stubDynamicPreflight(() => {
      attempts += 1
      if (attempts === 1) {
        return { rpcError: { code: REDLINE_ERROR.transport, message: 'preflight timed out' } }
      }
      return {
        checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: '探针可解析' }],
        exam: examOf(),
      }
    }, bodies)
    const view = await render(frameProps())
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="failed"]') !== null,
      '自动预检失败状态没有出现')
    const errorAlert = query<HTMLElement>(view.container, '[data-redline-handoff-auto-preflight-error]')
    assert.match(text(errorAlert), new RegExp(REDLINE_ERROR.transport), '失败文案必须保留稳定 code')
    assert.match(text(errorAlert), /preflight timed out/, '失败文案必须保留原始 message')
    // P3 文案：主按钮已禁用且没有「明确选择发车」入口，失败文案只能提示修正原因后重试。
    assert.match(text(errorAlert), /请按提示修正原因后重试/, '失败文案必须与 fail-closed 一致')
    assert.equal(text(errorAlert).includes('明确选择发车'), false, '不得提示一个不存在的发车入口')
    const enCopy = makeTranslate('en')('guard.preflight.error', { reason: 'x' })
    assert.match(enCopy, /fix the cause and retry/)
    assert.equal(enCopy.includes('explicitly choose to launch'), false, '英文文案同步去除不存在的入口')
    assert.equal(primaryOf(view.container).disabled, true, '预检 RPC 失败必须禁用发车（fail-closed）')
    assert.equal(text(view.container).includes('静态预检已通过'), false, '失败时不得显示通过')

    await click(query<HTMLButtonElement>(view.container, '[data-redline-handoff-auto-retry]'))
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '重试成功后没有恢复可发车')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight-error]') === null, true)
    assert.equal(text(view.container).includes('静态预检已通过'), true)
    assert.equal(preflightBodiesOf(bodies).length, 2)
  })

  test('自动预检报告不可读：显示 internal 错误与原因、禁用主按钮、不显示通过', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({ raw: { ok: true, checks: 'broken', elapsedMs: 5 } }), bodies)
    const view = await render(frameProps())
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="failed"]') !== null,
      '不可读报告没有变成可观察失败')
    const errorAlert = query<HTMLElement>(view.container, '[data-redline-handoff-auto-preflight-error]')
    assert.match(text(errorAlert), new RegExp(REDLINE_ERROR.internal))
    assert.match(text(errorAlert), /unreadable report/)
    assert.equal(primaryOf(view.container).disabled, true, '报告不可读必须禁用发车')
    assert.equal(text(view.container).includes('静态预检已通过'), false, '报告不可读不得显示通过')
  })

  test('编辑探针/成本后父组件用新 decision 重渲染：输入仍在且发车载荷带编辑值；真正换卡仍初始化', async () => {
    stubPreflightAnswer(examOf(), { checks: [] })
    const calls: ActCall[] = []
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({}, calls)))
    mounted.push(view)
    await until(() => primaryOf(view.container).disabled === false, '初始自动预检未完成')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    const probeInput = query<HTMLInputElement>(view.container, '.redline-handoff-probe-input')
    await setInputValue(probeInput, 'pnpm exec tsc --noEmit')
    const costInput = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    await setInputValue(costInput, '约 12 万 tokens / 半天')

    // 模拟父组件在决策写入后重渲染：新 decision prop + 重新解析出的 details 新引用。
    const decision = {
      cardId: 'card-1',
      phase: 'preflight-ok',
      data: {
        checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
        exam: examOf(),
      },
    }
    await view.update(h(Card, frameProps({
      decision,
      proposal: {
        ...frameProps().proposal,
        details: JSON.parse(JSON.stringify(details)) as Readonly<Record<string, unknown>>,
      },
    }, calls)))
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'pnpm exec tsc --noEmit',
      '父组件重渲染不得重置探针编辑')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]').value, '约 12 万 tokens / 半天',
      '决策更新不得重置成本输入')

    await click(primaryOf(view.container))
    await until(() => calls.length > 0, '发车点击没有到达 act')
    assert.equal(calls[0]?.verb, 'launch')
    assert.deepEqual(calls[0]?.payload?.probes, [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }])
    assert.equal(calls[0]?.payload?.costEstimate, '约 12 万 tokens / 半天')

    // 真正换卡（cardId + 内容变化）仍按新卡初始化。
    const nextDetails = {
      ...details,
      costEstimate: '约 3 万 tokens / 1 小时',
      probes: [{ taskId: 'T1', command: 'node --version' }],
    }
    await view.update(h(Card, frameProps({
      proposal: proposalWith(nextDetails),
      decision: { cardId: 'card-2', phase: 'preflight-ok', data: decision.data },
    }, calls)))
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'node --version',
      '换卡必须回到新卡探针')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]').value, '约 3 万 tokens / 1 小时',
      '换卡必须回到新卡成本')
  })
})

// ---------------------------------------------------------------------------
// review 2026-12-17 修复：自动预检与点击同源（模型选择进请求）、换卡重置、
// preflight-failed fail-closed、畸形决策 exam、stale 清理。
// ---------------------------------------------------------------------------

describe('supervised handoff card — 自动预检携带评估模型/回退模型（P1）', () => {
  test('选择不可用评估模型后自动预检重算为红并禁用主按钮，请求体带 evaluator', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight((body) => {
      const evaluator = body.evaluator as { provider?: string; model?: string } | undefined
      const bad = evaluator?.provider === 'provider-b' && evaluator?.model === 'model-b'
      return {
        checks: [{
          id: 'models.evaluator',
          level: bad ? 'red' : 'green',
          title: '评估模型',
          detail: bad ? '评估模型不可用' : '评估模型可用',
        }],
        exam: examOf(),
      }
    }, bodies)
    const view = await render(frameProps())
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '初始自动预检未通过/未启用')
    const initial = preflightBodiesOf(bodies)[0]!
    assert.equal(Object.hasOwn(initial, 'evaluator'), false, '未选评估模型时不带这个键')

    await pickModel(view.container, 'eval', '1')
    await until(() => {
      const evaluator = preflightBodiesOf(bodies).at(-1)?.evaluator as { provider?: string; model?: string } | undefined
      return evaluator?.provider === 'provider-b' && evaluator?.model === 'model-b'
    }, '评估模型选择没有进入自动预检请求体')
    await until(() => primaryOf(view.container).disabled === true && text(view.container).includes('评估模型不可用'),
      '选择不可用评估模型后自动预检没有重算为红/禁用主按钮')
    assert.deepEqual(preflightBodiesOf(bodies).at(-1)?.evaluator, { provider: 'provider-b', model: 'model-b' })
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null, true)
  })

  test('选择不可用评估回退模型（含 effort）后自动预检重算为红并禁用主按钮，请求体带 evaluatorFallback', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight((body) => {
      const fallback = body.evaluatorFallback as { provider?: string; model?: string; reasoningEffort?: string } | undefined
      const bad = fallback?.provider === 'provider-a' && fallback?.model === 'model-a'
        && fallback?.reasoningEffort === 'high'
      return {
        checks: [{
          id: 'models.evaluator-fallback',
          level: bad ? 'red' : 'green',
          title: '评估回退模型',
          detail: bad ? '评估回退模型不可用' : '评估回退模型可用',
        }],
        exam: examOf(),
      }
    }, bodies)
    const view = await render(frameProps())
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '初始自动预检未通过/未启用')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await pickModel(view.container, 'eval-fallback', '0')
    await pickEffort(view.container, 'eval-fallback', 'high')
    await until(() => {
      const fallback = preflightBodiesOf(bodies).at(-1)?.evaluatorFallback as
        { provider?: string; model?: string; reasoningEffort?: string } | undefined
      return fallback?.provider === 'provider-a' && fallback?.model === 'model-a'
        && fallback?.reasoningEffort === 'high'
    }, '评估回退模型（及 effort）没有进入自动预检请求体')
    await until(() => primaryOf(view.container).disabled === true && text(view.container).includes('评估回退模型不可用'),
      '选择不可用评估回退模型后自动预检没有重算为红/禁用主按钮')
    assert.deepEqual(preflightBodiesOf(bodies).at(-1)?.evaluatorFallback, {
      provider: 'provider-a', model: 'model-a', reasoningEffort: 'high',
    })
  })
})

describe('supervised handoff card — preflight-failed 记录 fail-closed（P2）', () => {
  test('checks 全绿 + exam 指纹不符：展示 data.error 并禁用主按钮', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          error: '体检规则版本不一致（体检 1:00000000 / 运行 1:ffffffff），请重新体检',
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam: examOf(),
        },
      },
    }))
    await flush()
    assert.match(text(view.container), /体检规则版本不一致/, 'data.error 不得被非空 checks 隐藏')
    assert.equal(primaryOf(view.container).disabled, true, 'preflight-failed 必须禁用发车')
  })

  test('checks 全绿 + 缺 exam：展示 data.error 并禁用主按钮', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          error: 'the pre-flight returned no exam report',
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
        },
      },
    }))
    await flush()
    assert.match(text(view.container), /no exam report/, '缺 exam 的失败原因必须展示')
    assert.equal(primaryOf(view.container).disabled, true, '缺 exam 必须禁用发车')
  })

  test('checks 全绿 + exam 无红但 ok:false：宿主记的 data.error 同样展示并禁用', async () => {
    stubCatalog()
    const exam = { ...examOf(), ok: false }
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          error: 'the pre-flight exam is not ok',
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam,
        },
      },
    }))
    await flush()
    assert.match(text(view.container), /the pre-flight exam is not ok/)
    assert.equal(primaryOf(view.container).disabled, true)
  })
})

describe('supervised handoff card — 畸形决策 exam 与过期提示（P3）', () => {
  test('决策记录 exam 键存在但畸形：展示错误并禁用发车（不是旧记录兼容）', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: {
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam: { version: '1', fingerprint: 'x' },
        },
      },
    }))
    await flush()
    const alert = query<HTMLElement>(view.container, '[data-redline-handoff-exam-unreadable]')
    assert.match(text(alert), /体检报告读不懂/)
    assert.equal(primaryOf(view.container).disabled, true, '畸形 exam 不可被当成没有体检而放行')
  })

  test('编辑后红灯仍在：新自动预检结果被接受时 stale 提示消失、红灯仍禁用', async () => {
    let preflightCalls = 0
    let releaseSecond: (() => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'guard.preflight') {
        preflightCalls += 1
        const answer = {
          ok: true,
          value: {
            ok: true,
            checks: [{ id: 'probes.commands', level: 'red', title: '探针命令', detail: '探针脚本不存在' }],
            elapsedMs: 5,
            exam: examOf(),
          },
        }
        if (preflightCalls === 1) return Response.json(answer)
        await new Promise<void>((resolve) => { releaseSecond = resolve })
        return Response.json(answer)
      }
      return Response.json({ ok: true, value: CATALOG })
    }) as typeof fetch
    const view = await render(frameProps())
    await until(() => text(view.container).includes('探针脚本不存在') && primaryOf(view.container).disabled === true,
      '初始红灯未出现')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    const probeInput = query<HTMLInputElement>(view.container, '.redline-handoff-probe-input')
    await setInputValue(probeInput, 'pnpm exec tsc --noEmit')
    await until(() => text(view.container).includes('配置已变更'), '新预检挂起时 stale 提示没有出现')
    assert.equal(releaseSecond !== undefined, true, '第二次自动预检应已发出并挂起')
    releaseSecond!()
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && text(view.container).includes('配置已变更') === false, '新结果被接受后 stale 提示没有消失')
    assert.match(text(view.container), /探针脚本不存在/, '红灯仍在')
    assert.equal(primaryOf(view.container).disabled, true, '红灯仍在时主按钮保持禁用')
  })
})

describe('supervised handoff card — 换卡后首次自动预检（P2）', () => {
  test('换卡后首次自动预检请求带新卡成本/新探针，不返回旧卡绿结果', async () => {
    const bodies: Record<string, unknown>[] = []
    const oldCost = '约 1 万 tokens / 半天'
    const newCost = '约 7 万 tokens / 半天'
    const oldDetails = { ...details, costEstimate: oldCost, probes: [{ taskId: 'T1', command: 'node --version' }] }
    const newDetails = { ...details, costEstimate: newCost, probes: [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }] }
    stubDynamicPreflight((body) => {
      const probes = body.probes as { cmd?: string; args?: string[] }[] | undefined
      const isNew = body.costEstimate === newCost
        && probes?.[0]?.cmd === 'pnpm' && probes?.[0]?.args?.[0] === 'exec' && probes?.[0]?.args?.[1] === 'tsc'
      return {
        checks: [{
          id: 'probes.commands',
          level: isNew ? 'red' : 'green',
          title: '探针命令',
          detail: isNew ? '新卡探针红灯' : '旧卡探针可解析',
        }],
        exam: examOf(),
      }
    }, bodies)
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(oldDetails) })))
    mounted.push(view)
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '旧卡初始绿结果未落地')
    const beforeSwitch = preflightBodiesOf(bodies).length

    await view.update(h(Card, frameProps({ proposal: proposalWith(newDetails) })))
    await until(() => preflightBodiesOf(bodies).length > beforeSwitch, '换卡后自动预检没有重新跑')
    const firstAfter = preflightBodiesOf(bodies)[beforeSwitch]!
    assert.equal(firstAfter.costEstimate, newCost, '换卡后首次自动预检必须带新卡成本（不是旧卡 settled 值）')
    const probe = (firstAfter.probes as { cmd?: string; args?: string[] }[] | undefined)?.[0]
    assert.equal(probe?.cmd, 'pnpm', '换卡后首次自动预检必须带新卡探针')
    assert.deepEqual(probe?.args, ['exec', 'tsc', '--noEmit'])
    await until(() => text(view.container).includes('新卡探针红灯') && primaryOf(view.container).disabled === true,
      '新卡红灯没有生效（疑似沿用了旧卡绿结果）')
  })
})

// ---------------------------------------------------------------------------
// review-action-card-r2 修复：决策记录后的编辑重算、换卡重置全部按卡状态、
// await 后卡代次校验、自动通过文案与错误不共存。
// ---------------------------------------------------------------------------

describe('supervised handoff card — 决策记录后的编辑自动重算（P2-1）', () => {
  test('记录 preflight-failed（exam 红）→ 卡上改成本 → 自动重算红灯消失、按钮放开', async () => {
    const bodies: Record<string, unknown>[] = []
    const proposal = proposalWith({ ...details })
    stubDynamicPreflight(body => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: '探针可解析' }],
      exam: examOf(typeof body.costEstimate === 'string' && body.costEstimate.trim() !== ''
        ? {}
        : { 'cost.estimate': 'red' }),
    }), bodies)
    const view = await render(frameProps({
      proposal,
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          error: '体检有红灯：cost.estimate',
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          exam: examOf({ 'cost.estimate': 'red' }),
        },
      },
    }))
    await flush()
    assert.equal(preflightBodiesOf(bodies).length, 0, '有决策记录且人未改控件时沿用记录，不自动重跑')
    assert.equal(primaryOf(view.container).disabled, true)
    assert.match(text(view.container), /成本量级写进卡/, '记录里的 exam 红灯必须可见')
    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    await setInputValue(input, '约 12 万 tokens / 半天')
    await until(() => preflightBodiesOf(bodies).some(body => body.costEstimate === '约 12 万 tokens / 半天'),
      '决策记录已有 checks 时，编辑控件后没有触发自动预检')
    await until(() => primaryOf(view.container).disabled === false
      && !text(view.container).includes('成本量级写进卡'),
      '新的自动预检绿灯没有覆盖记录派生的红灯/禁用态')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null, true)
    assert.equal(text(view.container).includes('发车前体检有红灯'), false)
    assert.equal(queryAll(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 0)
    assert.equal(text(view.container).includes('体检有红灯：cost.estimate'), false,
      '新结论覆盖后旧记录的失败原因不应继续同屏')
  })
})

describe('supervised handoff card — 换卡重置全部按卡状态（P2-2）', () => {
  test('换卡前改开关/定时模式与日期并触发错误：换卡后请求体与 UI 回到新卡默认值', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return verb === 'preflight'
        ? { status: 'refused', reason: '旧卡预检失败原因' }
        : { status: 'settled' }
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const detailsA = { ...details, costEstimate: '约 1 万 tokens / 半天' }
    const detailsB = { ...details, costEstimate: '约 9 万 tokens / 半天' }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(detailsA), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '旧卡自动预检未完成')

    // 旧卡上改三个开关、定时模式和日期时间，并人为制造一条错误提示。
    await click(checkbox(view.container, 'worktree'))
    await click(checkbox(view.container, 'visual'))
    await click(checkbox(view.container, 'danger-full-access'))
    assert.equal(checkbox(view.container, 'worktree').checked, true)
    assert.equal(checkbox(view.container, 'visual').checked, true)
    assert.equal(checkbox(view.container, 'danger-full-access').checked, false)
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), '2026-12-20')
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '10:30')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')!)
    await until(() => text(view.container).includes('旧卡预检失败原因'), '旧卡手动预检失败没有上屏')

    const beforeSwitch = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({
      proposal: { ...proposalWith(detailsB), cardId: 'card-2' },
      act: cardAct,
    }, calls)))
    await until(() => preflightBodiesOf(bodies).length > beforeSwitch, '新卡没有重新自动预检')
    await until(() => primaryOf(view.container).disabled === false, '新卡自动预检后仍被旧卡状态拦住')
    assert.equal(text(view.container).includes('旧卡预检失败原因'), false, '换卡必须清掉旧卡错误')
    assert.equal(checkbox(view.container, 'worktree').checked, false, 'worktree 必须回到新卡默认值')
    assert.equal(checkbox(view.container, 'visual').checked, false, 'visualEnabled 必须回到新卡默认值')
    assert.equal(checkbox(view.container, 'danger-full-access').checked, HANDOFF_DANGER_FULL_ACCESS_DEFAULT,
      'dangerFullAccess 必须回到默认值')
    assert.equal(query<HTMLElement>(view.container, '[data-redline-handoff-schedule-mode]').dataset.redlineHandoffScheduleMode,
      'immediate', '定时模式必须回到新卡默认的立即执行')

    const newCardPreflight = preflightBodiesOf(bodies)[beforeSwitch]!
    assert.equal(newCardPreflight.costEstimate, '约 9 万 tokens / 半天', '新卡首次预检必须带新卡成本')
    assert.equal(newCardPreflight.worktree, false, '新卡首次预检的 worktree 必须是新卡默认值')
    assert.equal((newCardPreflight.visual as { enabled?: boolean } | undefined)?.enabled, false,
      '新卡首次预检必须发 visual.enabled=false')
    assert.equal(Object.hasOwn(newCardPreflight, 'permissionPreset'), true, '默认 dangerFullAccess 开时仍带预设')

    // 新卡切到定时，日期与时间也必须是空（旧卡的日期没有带过来）。
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]').value, '')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]').value, '')
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="immediate"]'))
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), '新卡发车点击没有到达 act')
    const launch = calls.find(call => call.verb === 'launch')!
    assert.equal(launch.payload?.useWorktree, false)
    assert.equal(launch.payload?.visualEnabled, false)
    assert.equal(launch.payload?.dangerFullAccess, true)
    assert.equal(launch.payload?.mode, 'immediate')
    assert.equal(Object.hasOwn(launch.payload ?? {}, 'scheduledAt'), false, '旧卡定时日期不得进入新卡请求体')
    assert.equal(Object.hasOwn(launch.payload ?? {}, 'label'), false, '旧卡定时 label 不得进入新卡请求体')
  })
})

// ---------------------------------------------------------------------------
// review-action-card-r4 P2-1：同一挂载实例换卡时必须重新派生模型选择状态。
// 卡 A 上选了但没点击（不会写入 localStorage）的评估/回退/视觉模型，不得被
// 带进卡 B 的自动预检与发车载荷。
// ---------------------------------------------------------------------------
describe('supervised handoff card — 换卡后未点击的模型选择不泄漏（P2-1）', () => {
  test('卡 A 选 eval/回退/visual → 不点击 → 换卡 B：自动预检与发车载荷不带 A 的选择', async () => {
    const bodies: Record<string, unknown>[] = []
    // 卡 B 的目录重取故意挂起：换卡后的同步重置必须自己完成，不能依赖新目录迟到才清掉旧选择。
    const catalogValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    let catalogCalls = 0
    let resolveCatalogB: ((response: Response) => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (catalogCalls === 1) return Response.json({ ok: true, value: catalogValue })
        return await new Promise<Response>((resolve) => { resolveCatalogB = resolve })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          elapsedMs: 1,
          exam: examOf(),
        },
      })
    }) as typeof fetch
    const recommendations = { evaluatorEffort: 'low', executorEffort: 'low' }
    const detailsA = { ...details, goal: '卡 A 的目标：导出切片', recommendations }
    const detailsB = { ...details, goal: '卡 B 的目标：把交接卡修好', costEstimate: '约 9 万 tokens / 半天', recommendations }
    const Card = makeHandoffActionCard(fakeCtx())
    const calls: ActCall[] = []
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(detailsA), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => execValue(view.container) === '1'
      && preflightBodiesOf(bodies).some(body => body.goal === detailsA.goal)
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '卡 A 目录/自动预检未落地')

    // 在卡 A 上选择评估、评估回退、执行回退、视觉模型（并打开视觉开关），但不点任何动词。
    await pickModel(view.container, 'eval', '0')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await pickModel(view.container, 'eval-fallback', '0')
    await pickModel(view.container, 'exec-fallback', '1')
    await click(checkbox(view.container, 'visual'))
    await pickModel(view.container, 'visual', '0')
    await until(() => preflightBodiesOf(bodies).some(body =>
      body.goal === detailsA.goal
      && (body.evaluator as { model?: string } | undefined)?.model === 'model-a'
      && (body.evaluatorFallback as { model?: string } | undefined)?.model === 'model-a'), '卡 A 的选择没有生效')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null, '未点击的选择不应写入本地偏好')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '0', '卡 A 评估模型选择应生效')
    assert.equal(modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue, '0', '卡 A 评估回退选择应生效')
    assert.equal(modelTrigger(view.container, 'exec-fallback').dataset.redlineHandoffValue, '1', '卡 A 执行回退选择应生效')
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '0', '卡 A 视觉模型选择应生效')

    const beforeSwitch = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({
      proposal: { ...proposalWith(detailsB), cardId: 'card-2' },
      act: cardAct,
    }, calls)))
    await until(() => preflightBodiesOf(bodies).slice(beforeSwitch).some(body => body.goal === detailsB.goal)
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false,
      '卡 B 自动预检未落地')
    await flush()
    // 换卡是整张重新挂载（r6 P2-4/P2-5）：展开态也回到默认，重新展开后再断言高级模型选择器。
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)

    const bBodies = preflightBodiesOf(bodies).slice(beforeSwitch).filter(body => body.goal === detailsB.goal)
    assert.ok(bBodies.length >= 1)
    for (const body of bBodies) {
      for (const key of ['evaluator', 'evaluatorFallback', 'executorFallback']) {
        assert.equal(Object.hasOwn(body, key), false, '卡 B 自动预检不得带卡 A 的 ' + key)
      }
      // 预检线上的 visual 只包 enabled 布尔（路由不进预检）；卡 A 打开的开关不得漏过来。
      assert.deepEqual(body.visual, { enabled: false }, '卡 B 自动预检的 visual 不得沿用卡 A 的开关')
    }
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', '卡 B 评估模型必须回到默认')
    assert.equal(modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue, '-1', '卡 B 评估回退模型必须回到默认')
    assert.equal(modelTrigger(view.container, 'exec-fallback').dataset.redlineHandoffValue, '-1', '卡 B 执行回退模型必须回到默认')
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '-1', '卡 B 视觉模型必须回到默认')
    assert.equal(checkbox(view.container, 'visual').checked, false, '卡 B 视觉开关必须回到默认')

    // 卡 B 打开视觉开关但不选模型：发车载荷里不得出现卡 A 的视觉模型。
    await click(checkbox(view.container, 'visual'))
    await until(() => preflightBodiesOf(bodies).some(body => body.goal === detailsB.goal
      && (body.visual as { enabled?: boolean } | undefined)?.enabled === true)
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false,
      '卡 B 打开视觉后的自动预检未落地')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), '卡 B 发车没有到达 act')
    const launch = calls.find(call => call.verb === 'launch')!
    for (const key of ['evaluator', 'evaluatorFallback', 'executorFallback', 'visual']) {
      assert.equal(Object.hasOwn(launch.payload ?? {}, key), false, '卡 B 发车载荷不得带卡 A 的 ' + key)
    }
    assert.equal(launch.payload?.visualEnabled, true, '卡 B 自己打开视觉开关仍生效')
    // 收尾：让挂起的卡 B 目录请求落地，避免测试留下未完成请求。
    if (resolveCatalogB !== undefined) {
      await act(async () => { resolveCatalogB!(Response.json({ ok: true, value: catalogValue })) })
      await flush()
    }
  })
})

describe('supervised handoff card — 换卡后旧请求迟到（P2-3）', () => {
  test('卡 A 的发车在途时换到卡 B：A 的迟到成功不覆盖 B 的 previousPlan/busy，也不写旧模型偏好', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const calls: ActCall[] = []
    const pending: { resolve(value: unknown): void; reject(error: unknown): void }[] = []
    const cardAct = (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      if (verb !== 'launch') return Promise.resolve({ status: 'settled' })
      return new Promise<unknown>((resolve, reject) => { pending.push({ resolve, reject }) })
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const detailsA = { ...details, costEstimate: '约 1 万 tokens / 半天' }
    const detailsB = { ...details, costEstimate: '约 9 万 tokens / 半天' }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(detailsA), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '卡 A 自动预检未完成')
    await flush()
    await pickModel(view.container, 'eval', '1')
    await click(primaryOf(view.container))
    await until(() => pending.length === 1, '卡 A 的发车请求没有进入在途状态')
    assert.equal(primaryOf(view.container).disabled, true, '卡 A 在途时主按钮应禁用')

    // 父组件换到卡 B。
    await view.update(h(Card, frameProps({
      proposal: { ...proposalWith(detailsB), cardId: 'card-2' },
      act: cardAct,
    }, calls)))
    await until(() => primaryOf(view.container).disabled === false, '卡 B 自动预检后仍未恢复可点')
    // 卡 B 自己也发一次车（在途），用来验证 A 的迟到 finally 不会清掉 B 的 busy。
    await click(primaryOf(view.container))
    await until(() => pending.length === 2, '卡 B 的发车请求没有进入在途状态')
    assert.equal(primaryOf(view.container).disabled, true)

    const foreignPlan = {
      goal: '完全不同的旧卡目标',
      acceptance: '旧卡验收标准',
      discipline: '旧卡纪律',
      tasks: [{ id: 'T9', title: '旧卡任务', scope: ['old'], dependsOn: [], carryIn: [] }],
      probes: [],
    }
    await act(async () => {
      pending[0]!.resolve({
        status: 'settled',
        decision: { cardId: 'card-1', phase: 'preflight-ok', data: { previousPlan: foreignPlan } },
      })
    })
    await flush()
    assert.equal(primaryOf(view.container).disabled, true, '卡 B 自己的发车仍在途，不能被卡 A 的迟到 finally 解锁')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') !== null, false,
      '卡 A 的 previousPlan 不得写到卡 B')
    const stored = localStorage.getItem(HANDOFF_PREFS_KEY)
    assert.equal(stored === null || !stored.includes('provider-b'), true,
      '卡 A 的迟到成功不得用旧闭包写模型偏好')

    await act(async () => { pending[1]!.resolve({ status: 'settled' }) })
    await flush()
    assert.equal(primaryOf(view.container).disabled, false, '卡 B 自己的响应到达后应恢复')
  })

  test('卡 A 的迟到拒绝不把错误写到卡 B', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const pending: { resolve(value: unknown): void; reject(error: unknown): void }[] = []
    const cardAct = (verb: string) => {
      if (verb !== 'launch') return Promise.resolve({ status: 'settled' })
      return new Promise<unknown>((resolve, reject) => { pending.push({ resolve, reject }) })
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details }), act: cardAct })))
    mounted.push(view)
    await until(() => preflightBodiesOf(bodies).length >= 1 && primaryOf(view.container).disabled === false,
      '卡 A 自动预检未完成')
    await click(primaryOf(view.container))
    await until(() => pending.length === 1, '卡 A 的发车请求没有进入在途状态')
    await view.update(h(Card, frameProps({
      proposal: { ...proposalWith({ ...details, costEstimate: '约 9 万 tokens / 半天' }), cardId: 'card-2' },
      act: cardAct,
    })))
    await until(() => primaryOf(view.container).disabled === false, '卡 B 自动预检后仍未恢复可点')
    await act(async () => { pending[0]!.reject(new Error('旧卡迟到的网络错误')) })
    await flush()
    assert.equal(text(view.container).includes('旧卡迟到的网络错误'), false, '旧卡错误不得写到新卡')
    assert.equal(view.container.querySelector('.redline-handoff-error') !== null, false,
      '新卡不应出现任何旧卡错误提示')
    assert.equal(primaryOf(view.container).disabled, false, '新卡不应被旧卡的失败锁住')
  })
})

describe('supervised handoff card — 自动通过文案不与错误共存（P3-1）', () => {
  test('preflight-failed 带 error 且无 checks：自动预检有效绿结果覆盖旧记录错误并放开主按钮', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: { error: 'the pre-flight returned no exam report', checks: [] },
      },
    }))
    await until(() => preflightBodiesOf(bodies).length >= 1
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '自动预检绿灯没有落地')
    assert.equal(text(view.container).includes('no exam report'), false,
      '有效的自动预检绿结果必须覆盖记录里只有 error 没有 checks 的旧失败')
    assert.equal(text(view.container).includes('静态预检已通过'), true, '覆盖后应显示自动预检已通过')
    assert.equal(primaryOf(view.container).disabled, false, '覆盖后主按钮必须放开')
  })

  test('记录 exam 不可读且 checks 为空时，自动预检有效绿结果覆盖畸形记录并放开主按钮', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: { checks: [], exam: { broken: true } },
      },
    }))
    await until(() => preflightBodiesOf(bodies).length >= 1
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '自动预检绿灯没有落地')
    assert.equal(text(view.container).includes('体检报告读不懂'), false,
      '有效的自动预检绿结果必须覆盖空 checks 的畸形 exam 记录')
    assert.equal(text(view.container).includes('静态预检已通过'), true)
    assert.equal(primaryOf(view.container).disabled, false, '覆盖后主按钮必须放开')
  })

  test('自动预检绿后手动「仅预检」RPC 失败：错误可见，且不再显示「已通过」', async () => {
    stubPreflightAnswer(examOf(), {
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
    })
    const calls: ActCall[] = []
    const view = await render(frameProps({
      act: async (verb: string, payload?: Record<string, unknown>) => {
        calls.push({ verb, payload })
        return { status: 'refused', reason: '手动预检 RPC 失败' }
      },
    }, calls))
    await until(() => text(view.container).includes('静态预检已通过')
      && primaryOf(view.container).disabled === false, '初始自动预检绿灯未落地')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')!)
    await until(() => text(view.container).includes('手动预检 RPC 失败'), '手动预检失败原因没有上屏')
    assert.equal(text(view.container).includes('静态预检已通过'), false,
      '手动预检 RPC 失败后不得继续显示自动预检已通过')
  })
})


describe('supervised handoff card — review-action-card-r3 修复', () => {
  test('P2-1 记录 preflight-failed 空 checks → 改控件后自动重检绿 → 旧错误消失、主按钮放开并能发车', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    stubDynamicPreflight((body) => {
      const hasCost = typeof body.costEstimate === 'string' && body.costEstimate.trim() !== ''
      return {
        checks: [{
          id: 'probes.commands',
          level: hasCost ? 'green' : 'red',
          title: '探针命令',
          detail: hasCost ? '探针可解析' : '新预检红灯',
        }],
        exam: examOf(),
      }
    }, bodies)
    const view = await render(frameProps({
      act: async (verb, payload) => {
        calls.push({ verb, payload })
        return { status: 'settled' }
      },
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: { error: '旧记录：宿主预检 RPC 超时', checks: [] },
      },
    }, calls))
    await until(() => preflightBodiesOf(bodies).length >= 1
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '挂载后的自动预检结果没有落地')
    assert.equal(text(view.container).includes('旧记录：宿主预检 RPC 超时'), false,
      '空 checks 的旧记录错误必须被当前 plan 的新自动预检结果覆盖')
    assert.equal(text(view.container).includes('新预检红灯'), true, '新预检的红灯应显示')
    assert.equal(primaryOf(view.container).disabled, true, '新预检红灯仍须禁用主按钮')

    const input = query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]')
    await setInputValue(input, '约 12 万 tokens / 半天')
    await until(() => preflightBodiesOf(bodies).some(body => body.costEstimate === '约 12 万 tokens / 半天'),
      '改控件后没有按新 plan 重跑自动预检')
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && text(view.container).includes('新预检红灯') === false
      && primaryOf(view.container).disabled === false,
      '新预检绿灯没有覆盖旧记录的禁用态/旧结论')
    assert.match(text(view.container), /静态预检已通过/)
    assert.equal(text(view.container).includes('旧记录：宿主预检 RPC 超时'), false)
    assert.equal(queryAll(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 0)

    await click(primaryOf(view.container))
    await until(() => calls.length > 0, '主按钮放开后点击没有到达 act')
    assert.equal(calls[0]?.verb, 'launch')
    assert.equal(calls[0]?.payload?.costEstimate, '约 12 万 tokens / 半天')
  })

  test('P2-1 反例：空报告不覆盖旧记录错误（无 checks/无 exam 红黄项），仍 fail-closed', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({ checks: [], exam: examOf() }), bodies)
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: { error: '旧记录错误：没有可用的新报告', checks: [] },
      },
    }))
    await until(() => preflightBodiesOf(bodies).length >= 1
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '空报告的自动预检状态没有落地')
    assert.match(text(view.container), /旧记录错误：没有可用的新报告/, '空报告不得覆盖旧记录错误')
    assert.equal(text(view.container).includes('静态预检已通过'), false, '空报告不得显示已通过')
    assert.equal(primaryOf(view.container).disabled, true, '空报告不得放开主按钮')
  })

  test('P2-1 手动仅预检成功写回记录后能发车（手动路径不受记录错误阻塞）', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({ rpcError: { code: REDLINE_ERROR.transport, message: 'auto timeout' } }), bodies)
    const calls: ActCall[] = []
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const cardDetails = { ...details, costEstimate: '约 3 万 tokens / 半天' }
    const view = await mount(h(Card, frameProps({
      proposal: proposalWith(cardDetails),
      decision: { cardId: 'card-1', phase: 'preflight-failed', data: { error: '旧记录错误', checks: [] } },
      act: cardAct,
    }, calls)))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="failed"]') !== null,
      '自动预检 RPC 失败没有落地')
    assert.equal(primaryOf(view.container).disabled, true)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')!)
    await until(() => calls.length === 1, '手动仅预检没有到达 act')
    assert.equal(calls[0]?.verb, 'preflight')
    assert.equal(calls[0]?.payload?.costEstimate, '约 3 万 tokens / 半天')
    await flush()
    await view.update(h(Card, frameProps({
      proposal: proposalWith(cardDetails),
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: {
          checks: [{ id: 'probes.commands', level: 'green', title: '手动预检写回的清单', detail: 'ok' }],
          exam: examOf(),
        },
      },
      act: cardAct,
    }, calls)))
    await flush()
    assert.match(text(view.container), /手动预检写回的清单/, '手动预检成功写回的新记录必须显示')
    assert.equal(primaryOf(view.container).disabled, false, '手动预检写回后主按钮必须可用')
    await click(primaryOf(view.container))
    await until(() => calls.length === 2, '手动预检后点击发车没有到达 act')
    assert.equal(calls[1]?.verb, 'launch')
    assert.equal(calls[1]?.payload?.costEstimate, '约 3 万 tokens / 半天')
  })

  test('P2-2 X high → Y 无档 → X → 重开/下一张卡不再带 high', async () => {
    const modelsCalls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-b', model: 'model-b' }, modelsCalls)
    const actCalls: ActCall[] = []
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      actCalls.push({ verb, payload })
      return { status: 'settled' }
    }
    const view = await render(frameProps({ act: cardAct }, actCalls))
    await until(() => execValue(view.container) === '1', '初始执行模型没有跟随会话模型')

    // X（支持档位）选 high：写进偏好。
    await pickModel(view.container, 'exec', '0')
    await until(() => effortTrigger(view.container, 'exec').dataset.redlineHandoffValue === '', 'X 的默认档位未出现')
    await pickEffort(view.container, 'exec', 'high')
    assert.equal(effortTrigger(view.container, 'exec').dataset.redlineHandoffValue, 'high')
    const afterHigh = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: { provider: string; model: string }
      executorEffort?: string
    }
    assert.deepEqual(afterHigh.executor, { provider: 'provider-a', model: 'model-a' })
    assert.equal(afterHigh.executorEffort, 'high')

    // Y（无推理档）：选 Y 后旧 high 必须从存储里消失（不能只是不写入）。
    await pickModel(view.container, 'exec', '1')
    await until(() => execValue(view.container) === '1', '选 Y 后执行模型下标未更新')
    const afterY = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: { provider: string; model: string }
      executorEffort?: string
    }
    assert.deepEqual(afterY.executor, { provider: 'provider-b', model: 'model-b' })
    assert.equal(Object.hasOwn(afterY, 'executorEffort'), false, '无档位模型不得留下旧 executorEffort')

    // 换回 X：effort 不回到未经选择的 high。
    await pickModel(view.container, 'exec', '0')
    await until(() => execValue(view.container) === '0', '换回 X 后执行模型下标未更新')
    assert.equal(effortTrigger(view.container, 'exec').dataset.redlineHandoffValue, '',
      '换回 X 后不得静默套用旧的 high')
    const afterX = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: { provider: string; model: string }
      executorEffort?: string
    }
    assert.deepEqual(afterX.executor, { provider: 'provider-a', model: 'model-a' })
    assert.equal(Object.hasOwn(afterX, 'executorEffort'), false, 'X 的偏好不得带回旧 high')
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '换回 X 后自动预检未落地')
    await click(primaryOf(view.container))
    await until(() => actCalls.some(call => call.verb === 'launch'), '发车点击未到达 act')
    assert.deepEqual(actCalls.find(call => call.verb === 'launch')?.payload?.executor,
      { provider: 'provider-a', model: 'model-a' }, '载荷不得带 reasoningEffort: high')

    // 重开/下一张卡：不再带 high。
    const second = await render(frameProps({ act: cardAct }, actCalls))
    await until(() => modelTrigger(second.container, 'exec').dataset.redlineHandoffValue === '0'
      && second.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '下一张卡没有恢复 X 且自动预检未落地')
    assert.equal(effortTrigger(second.container, 'exec').dataset.redlineHandoffValue, '',
      '下一张卡不得从 localStorage 恢复旧的 high')
    await click(primaryOf(second.container))
    await until(() => actCalls.filter(call => call.verb === 'launch').length >= 2, '下一张卡发车点击未到达 act')
    assert.deepEqual(actCalls.filter(call => call.verb === 'launch')[1]?.payload?.executor,
      { provider: 'provider-a', model: 'model-a' }, '下一张卡载荷不得带 reasoningEffort: high')
  })

  test('P2-2 remember() 丢弃已失效执行档：旧存储 high 对当前模型不合法时发车写回不含 high', async () => {
    const narrowCatalog = {
      models: [{
        provider: 'provider-a',
        providerName: 'A',
        model: 'model-a',
        modelName: 'Model A',
        efforts: [{ id: 'low', name: 'Low' }],
        defaultEffort: 'low',
      }],
    }
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      executor: { provider: 'provider-a', model: 'model-a' },
      executorEffort: 'high',
    }))
    const modelsCalls: ModelsCall[] = []
    stubCatalogWithSession({ provider: 'provider-a', model: 'model-a' }, modelsCalls, narrowCatalog)
    const actCalls: ActCall[] = []
    const view = await render(frameProps({
      act: async (verb, payload) => {
        actCalls.push({ verb, payload })
        return { status: 'settled' }
      },
    }, actCalls))
    await until(() => execValue(view.container) === '0'
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '执行模型或自动预检未落地')
    assert.equal(effortTrigger(view.container, 'exec').dataset.redlineHandoffValue, '',
      '当前模型不支持 high 时控件不得显示 high')
    await click(primaryOf(view.container))
    await until(() => actCalls.some(call => call.verb === 'launch'), '发车点击未到达 act')
    await flush()
    const stored = JSON.parse(String(localStorage.getItem(HANDOFF_PREFS_KEY) ?? '{}')) as {
      executor?: { provider: string; model: string }
      executorEffort?: string
    }
    assert.deepEqual(stored.executor, { provider: 'provider-a', model: 'model-a' })
    assert.equal(Object.hasOwn(stored, 'executorEffort'), false,
      'remember() 不得把对当前模型已失效的 executorEffort 透传回存储')
  })

  test('P2-3 换卡窗口：旧卡 A 在途自动预检在 B 提交后落地，不写进不需要自动预检的卡 B（不泄漏旧对比）', async () => {
    let resolveA: ((response: Response) => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') return Response.json({ ok: true, value: CATALOG })
      assert.equal(body.op, 'guard.preflight')
      return await new Promise<Response>((resolve) => { resolveA = resolve })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const Host = ({ cardProps, onCommit }: { readonly cardProps: HandoffCardFrameProps; readonly onCommit?: () => void }) => {
      useLayoutEffect(() => { onCommit?.() }, [onCommit])
      return h(Card, cardProps)
    }
    const view = await mount(h(Host, {
      cardProps: frameProps({ proposal: proposalWith({ ...details, costEstimate: '约 1 万 tokens / 半天' }) }),
    }))
    mounted.push(view)
    await until(() => resolveA !== undefined, '卡 A 的自动预检没有发出')

    // 换到卡 B：在 B 的 layout 阶段（旧 effect cleanup 之前）解析 A 的迟到响应。
    // 渲染不包在 act 里，React 才会在提交后先跑微任务、再跑旧 effect 的 cleanup。
    view.root.render(h(Host, {
      cardProps: frameProps({
        proposal: { ...proposalWith({ ...details, costEstimate: '约 9 万 tokens / 半天' }), cardId: 'card-2' },
        decision: {
          cardId: 'card-2',
          phase: 'preflight-ok',
          data: { checks: [{ id: 'b.check', level: 'green', title: 'B 自己的清单', detail: 'ok' }] },
        },
      }),
      onCommit: () => {
        resolveA!(Response.json({
          ok: true,
          value: {
            ok: true,
            checks: [{ id: 'a.check', level: 'red', title: 'A 旧卡红灯', detail: '来自卡 A' }],
            elapsedMs: 5,
            exam: examOf(),
            previousPlan: SAME_PREVIOUS_PLAN,
          },
        }))
      },
    }))
    await untilReal(() => text(view.container).includes('B 自己的清单') && primaryOf(view.container).disabled === false,
      '卡 B 没有提交')
    await new Promise(resolve => setTimeout(resolve, 40))
    const bodyText = text(view.container)
    assert.equal(bodyText.includes('A 旧卡红灯'), false, '卡 A 的迟到自动预检清单不得写进卡 B')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') === null, true,
      '卡 A 的 previousPlan 不得写进卡 B（不需要自动预检的 B 也不得显示旧对比）')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight]')?.getAttribute('data-redline-handoff-auto-preflight'),
      'idle', 'B 不需要自动预检时应回到 idle')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight-error]') === null, true)
    assert.match(bodyText, /B 自己的清单/)
    assert.equal(primaryOf(view.container).disabled, false, 'B 自己的记录全绿应可发车')
  })

  test('P2-3 换卡窗口：旧卡 A 迟到自动预检不写进需要自动预检的卡 B（B 挂起时只显示 pending）', async () => {
    let resolveA: ((response: Response) => void) | undefined
    let resolveB: ((response: Response) => void) | undefined
    let preflightCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') return Response.json({ ok: true, value: CATALOG })
      assert.equal(body.op, 'guard.preflight')
      preflightCount += 1
      if (preflightCount === 1) {
        return await new Promise<Response>((resolve) => { resolveA = resolve })
      }
      return await new Promise<Response>((resolve) => { resolveB = resolve })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const Host = ({ cardProps, onCommit }: { readonly cardProps: HandoffCardFrameProps; readonly onCommit?: () => void }) => {
      useLayoutEffect(() => { onCommit?.() }, [onCommit])
      return h(Card, cardProps)
    }
    const view = await mount(h(Host, {
      cardProps: frameProps({ proposal: proposalWith({ ...details, costEstimate: '约 1 万 tokens / 半天' }) }),
    }))
    mounted.push(view)
    await until(() => resolveA !== undefined, '卡 A 的自动预检没有发出')

    view.root.render(h(Host, {
      cardProps: frameProps({
        proposal: { ...proposalWith({ ...details, costEstimate: '约 9 万 tokens / 半天' }), cardId: 'card-2' },
      }),
      onCommit: () => {
        resolveA!(Response.json({
          ok: true,
          value: {
            ok: true,
            checks: [{ id: 'a.check', level: 'red', title: 'A 旧卡红灯', detail: '来自卡 A' }],
            elapsedMs: 5,
            exam: examOf(),
            previousPlan: SAME_PREVIOUS_PLAN,
          },
        }))
      },
    }))
    await untilReal(() => resolveB !== undefined, '卡 B 自己的自动预检没有发出')
    await new Promise(resolve => setTimeout(resolve, 40))
    const pendingText = text(view.container)
    assert.equal(pendingText.includes('A 旧卡红灯'), false, 'B 挂起时不得显示 A 的旧红灯')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') === null, true, 'B 挂起时不得显示 A 的旧对比')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight]')?.getAttribute('data-redline-handoff-auto-preflight'),
      'pending')
    assert.equal(primaryOf(view.container).disabled, true, 'B 自动预检 pending 时主按钮必须 fail-closed')

    resolveB!(Response.json({
      ok: true,
      value: {
        ok: true,
        checks: [{ id: 'b.check', level: 'green', title: 'B 新卡绿灯', detail: 'ok' }],
        elapsedMs: 5,
        exam: examOf(),
      },
    }))
    await untilReal(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false,
      'B 自己的自动预检结果没有落地')
    assert.match(text(view.container), /静态预检已通过/)
    assert.equal(text(view.container).includes('A 旧卡红灯'), false)
  })

  test('P2-3/P3-1 同一张卡记录接管（!autoPreflightNeeded）时清空自动预检状态与旧对比', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'auto.check', level: 'red', title: '旧自动红灯', detail: '旧自动结论' }],
      exam: examOf(),
      previousPlan: SAME_PREVIOUS_PLAN,
    }), bodies)
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details }) })))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && text(view.container).includes('旧自动红灯'), '初始自动预检结果没有落地')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') !== null, true,
      '自动预检返回的 previousPlan 应先显示对比')
    await view.update(h(Card, frameProps({
      proposal: proposalWith({ ...details }),
      decision: {
        cardId: 'card-1',
        phase: 'preflight-ok',
        data: {
          checks: [{ id: 'record.check', level: 'green', title: '记录里的绿灯', detail: 'ok' }],
          exam: examOf(),
        },
      },
    })))
    await flush()
    assert.equal(text(view.container).includes('旧自动红灯'), false, '记录接管后旧自动红灯必须清掉')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') === null, true,
      '记录接管后旧自动预检的 previousPlan 必须清空')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight]')?.getAttribute('data-redline-handoff-auto-preflight'),
      'idle')
    assert.match(text(view.container), /记录里的绿灯/)
    assert.equal(primaryOf(view.container).disabled, false)
  })

  test('r4 P2-2 手动仅预检返回 decision.data.previousPlan：记录接管后仍显示该对比', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'auto.check', level: 'green', title: '自动预检', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const calls: ActCall[] = []
    const decisionData = {
      checks: [{ id: 'manual.check', level: 'green', title: '手动仅预检写回的清单', detail: 'ok' }],
      exam: examOf(),
      previousPlan: SAME_PREVIOUS_PLAN,
    }
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      if (verb === 'preflight') {
        return { status: 'settled', decision: { cardId: 'card-1', phase: 'preflight-ok', data: decisionData } }
      }
      return { status: 'settled' }
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details }), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '自动预检未落地')
    assert.equal(view.container.querySelector('[data-redline-card-comparison]') === null, true,
      '自动预检没有 previousPlan 时不得显示对比')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')!)
    await until(() => calls.some(call => call.verb === 'preflight'), '手动仅预检没有到达 act')
    // 宿主把 decision 写回：记录里有 checks（!autoPreflightNeeded 接管）且带 previousPlan。
    await view.update(h(Card, frameProps({
      proposal: proposalWith({ ...details }),
      decision: { cardId: 'card-1', phase: 'preflight-ok', data: decisionData },
      act: cardAct,
    }, calls)))
    await flush()
    const comparison = query<HTMLElement>(view.container, '[data-redline-card-comparison]')
    assert.equal(comparison.dataset.redlineCardComparison, 'same', '记录接管后必须显示 decision.data.previousPlan 的对比')
    assert.match(text(comparison), /与本会话上一张卡计划一致/)
    assert.match(text(view.container), /手动仅预检写回的清单/, '记录接管后的 checks 必须仍在')
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight]')?.getAttribute('data-redline-handoff-auto-preflight'),
      'idle')
  })

  for (const terminalPhase of ['dismissed', 'cancelled'] as const) {
    test('P3-1 终态 ' + terminalPhase + '：旧自动预检红黄清单不再显示且状态回到 idle', async () => {
      const bodies: Record<string, unknown>[] = []
      stubDynamicPreflight(() => ({
        checks: [{ id: 'probes.commands', level: 'red', title: '旧自动红灯', detail: '旧自动结论' }],
        exam: examOf(),
      }), bodies)
      const Card = makeHandoffActionCard(fakeCtx())
      const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details }) })))
      mounted.push(view)
      await until(() => text(view.container).includes('旧自动红灯') && primaryOf(view.container).disabled === true,
        '初始自动红灯没有出现')
      await view.update(h(Card, frameProps({
        proposal: proposalWith({ ...details }),
        decision: { cardId: 'card-1', phase: terminalPhase },
      })))
      await flush()
      const bodyText = text(view.container)
      assert.equal(bodyText.includes('旧自动红灯'), false, terminalPhase + ' 终态不得再显示旧自动预检清单')
      assert.equal(view.container.querySelector('[data-redline-handoff-checks]') === null, true)
      assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight]')?.getAttribute('data-redline-handoff-auto-preflight'),
        'idle')
    })
  }

  test('P3-2 scheduleMode=once 非 resumable 主按钮显示「预检并排期/正在预检并排期…」，immediate/resumable 文案不变', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    let resolveLaunch: ((value: unknown) => void) | undefined
    const cardAct = (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      if (verb === 'launch') return new Promise<unknown>((resolve) => { resolveLaunch = resolve })
      return Promise.resolve({ status: 'settled' })
    }
    const view = await render(frameProps({ act: cardAct }, calls))
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '自动预检未落地')
    assert.equal(primaryOf(view.container).textContent, '预检并创建', '默认立即执行文案不变')
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    assert.equal(primaryOf(view.container).textContent, '预检并排期', 'once 模式主按钮必须说排期而不是创建')
    assert.equal(primaryOf(view.container).disabled, true, '未选时间时仍禁用')
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const two = (n: number): string => String(n).padStart(2, '0')
    const date = String(tomorrow.getFullYear()) + '-' + two(tomorrow.getMonth() + 1) + '-' + two(tomorrow.getDate())
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), date)
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '10:30')
    assert.equal(primaryOf(view.container).disabled, false)
    assert.equal(primaryOf(view.container).textContent, '预检并排期')
    await click(primaryOf(view.container))
    await until(() => calls.length >= 1, '排期点击没有到达 act')
    assert.equal(calls[0]?.verb, 'launch')
    assert.equal(calls[0]?.payload?.mode, 'once')
    assert.equal(primaryOf(view.container).textContent, '正在预检并排期…', 'once 模式点击后文案必须是正在预检并排期')
    await act(async () => { resolveLaunch?.({ status: 'settled' }) })
    await flush()
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="immediate"]'))
    assert.equal(primaryOf(view.container).textContent, '预检并创建', '切回立即执行文案恢复')

    const en = makeTranslate('en')
    assert.equal(en('handoff.schedule.launch'), 'Pre-flight and schedule')
    assert.equal(en('handoff.schedule.launching'), 'Pre-flighting and scheduling…')
    assert.equal(en('handoff.launch'), 'Pre-flight and create', '既有立即执行英文键语义不变')
  })

  test('P3-2 resumable（已错过）仍显示「立即执行」且点击发 mode=immediate', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({
      decision: { cardId: 'card-1', phase: 'missed', data: { label: '2026-12-17 10:00' } },
      act: async (verb, payload) => {
        calls.push({ verb, payload })
        return { status: 'settled' }
      },
    }, calls))
    await until(() => primaryOf(view.container).disabled === false, 'resumable 主按钮未就绪')
    assert.equal(primaryOf(view.container).textContent, '立即执行')
    await click(primaryOf(view.container))
    await until(() => calls.length > 0, 'resumable 发车没有到达 act')
    assert.equal(calls[0]?.verb, 'launch')
    assert.equal(calls[0]?.payload?.mode, 'immediate')
  })
})


// ---------------------------------------------------------------------------
// review-action-card-r5 修复：自动预检结果与后写回决策记录的代次、换卡目录隔离、
// 目录响应不覆盖用户已改模型选择。所有预期来自任务原文的判定表，不从实现反推。
// ---------------------------------------------------------------------------
describe('supervised handoff card — review-action-card-r5 修复', () => {
  test('P2-1 自动预检绿后宿主写回 settled preflight-failed（空 checks）：错误可见、已通过消失、主按钮禁用', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details }) })))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '初始自动预检绿灯未落地')
    assert.match(text(view.container), /静态预检已通过/)
    await view.update(h(Card, frameProps({
      proposal: proposalWith({ ...details }),
      decision: { cardId: 'card-1', phase: 'preflight-failed', data: { error: '宿主写回：预检 RPC 失败', checks: [] } },
    })))
    await flush()
    assert.match(text(view.container), /宿主写回：预检 RPC 失败/, '后写回的记录错误必须可见')
    assert.equal(text(view.container).includes('静态预检已通过'), false, '旧自动绿灯的已通过文案必须消失')
    assert.equal(primaryOf(view.container).disabled, true, '后写回的失败记录必须禁用主按钮')
  })

  test('P2-1 run() 收到 settled decision 立即作废旧自动绿灯', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const calls: ActCall[] = []
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({
      proposal: proposalWith({ ...details }),
      act: async (verb, payload) => {
        calls.push({ verb, payload })
        return {
          status: 'settled',
          decision: { cardId: 'card-1', phase: 'preflight-failed', data: { error: '宿主拒绝这次预检', checks: [] } },
        }
      },
    }, calls)))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '初始自动预检绿灯未落地')
    await click(primaryOf(view.container))
    await until(() => calls.length === 1, '发车没有到达 act')
    await flush()
    assert.equal(text(view.container).includes('静态预检已通过'), false, 'settled 决策到达后旧自动绿灯必须作废')
    assert.equal(primaryOf(view.container).disabled, true, '作废旧绿灯后主按钮必须 fail-closed 禁用')
  })

  test('P2-2 换卡 B 目录挂起：不带 A 的 executor/旧偏好进自动预检与发车载荷', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    let catalogCalls = 0
    let resolveCatalogB: ((response: Response) => void) | undefined
    const catalogValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (catalogCalls === 1) return Response.json({ ok: true, value: catalogValue })
        return await new Promise<Response>((resolve) => { resolveCatalogB = resolve })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
    }) as typeof fetch
    const detailsA = { ...details, goal: '卡 A 的目标：导出切片' }
    const detailsB = { ...details, goal: '卡 B 的目标：目录挂起时发车', costEstimate: '约 9 万 tokens / 半天' }
    const Card = makeHandoffActionCard(fakeCtx())
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(detailsA), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => execValue(view.container) === '1'
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
    '卡 A 目录/自动预检未落地')
    await pickModel(view.container, 'eval', '0')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '0', '卡 A 评估模型选择未生效')
    const beforeSwitch = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith(detailsB), cardId: 'card-2' }, act: cardAct }, calls)))
    await until(() => preflightBodiesOf(bodies).slice(beforeSwitch).some(body => body.goal === detailsB.goal)
      && primaryOf(view.container).disabled === false, '卡 B 自动预检未落地')
    assert.equal(execValue(view.container), '-1', 'B 目录挂起时执行模型不得沿用 A 的 sessionModel')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', 'B 目录挂起时评估模型不得沿用 A 的未提交选择')
    assert.equal(modelTrigger(view.container, 'exec').disabled, true, 'B 目录挂起期间模型选择器应禁用/保持 pending')
    const bBody = preflightBodiesOf(bodies).slice(beforeSwitch).find(body => body.goal === detailsB.goal)!
    for (const key of ['executor', 'evaluator', 'evaluatorFallback', 'executorFallback']) {
      assert.equal(Object.hasOwn(bBody, key), false, 'B 自动预检不得带 A 的 ' + key)
    }
    assert.deepEqual(bBody.visual, { enabled: false }, 'B 自动预检的 visual 不得沿用 A')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), 'B 发车没有到达 act')
    const launch = calls.find(call => call.verb === 'launch')!
    for (const key of ['executor', 'evaluator', 'evaluatorFallback', 'executorFallback', 'visual']) {
      assert.equal(Object.hasOwn(launch.payload ?? {}, key), false, 'B 发车载荷不得带 A 的 ' + key)
    }
    if (resolveCatalogB !== undefined) {
      await act(async () => { resolveCatalogB!(Response.json({ ok: true, value: catalogValue })) })
      await flush()
    }
  })

  test('P2-2 换卡 B 目录失败：不带 A executor/旧偏好，并显示目录失败提示', async () => {
    const bodies: Record<string, unknown>[] = []
    let catalogCalls = 0
    const catalogValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (catalogCalls === 1) return Response.json({ ok: true, value: catalogValue })
        return Response.json({ ok: false, error: { code: 'redline/transport', message: 'B 目录读取失败' } })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
    }) as typeof fetch
    const detailsA = { ...details, goal: '卡 A 的目标：导出切片' }
    const detailsB = { ...details, goal: '卡 B 的目标：目录失败时发车', costEstimate: '约 9 万 tokens / 半天' }
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(detailsA) })))
    mounted.push(view)
    await until(() => execValue(view.container) === '1'
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
    '卡 A 目录/自动预检未落地')
    await pickModel(view.container, 'eval', '0')
    const beforeSwitch = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith(detailsB), cardId: 'card-2' } })))
    await until(() => text(view.container).includes('模型目录读取失败')
      && preflightBodiesOf(bodies).slice(beforeSwitch).some(body => body.goal === detailsB.goal),
    '卡 B 目录失败提示或自动预检未落地')
    assert.equal(execValue(view.container), '-1', 'B 目录失败时执行模型不得沿用 A 的 sessionModel')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', 'B 目录失败时评估模型不得沿用 A 的未提交选择')
    const bBodies = preflightBodiesOf(bodies).slice(beforeSwitch).filter(body => body.goal === detailsB.goal)
    assert.ok(bBodies.length >= 1)
    for (const body of bBodies) {
      for (const key of ['executor', 'evaluator', 'evaluatorFallback', 'executorFallback']) {
        assert.equal(Object.hasOwn(body, key), false, 'B 自动预检不得带 A 的 ' + key)
      }
      assert.deepEqual(body.visual, { enabled: false }, 'B 自动预检的 visual 不得沿用 A')
    }
  })

  test('P2-2 卡 A 在途目录响应在 B 提交后落地，不写进 B', async () => {
    const bodies: Record<string, unknown>[] = []
    const catalogAValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    const catalogBValue = { ...CATALOG, sessionModel: { provider: 'provider-a', model: 'model-a' } }
    let catalogCalls = 0
    let resolveA: ((response: Response) => void) | undefined
    let resolveB: ((response: Response) => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (catalogCalls === 1) return await new Promise<Response>((resolve) => { resolveA = resolve })
        return await new Promise<Response>((resolve) => { resolveB = resolve })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const Host = ({ cardProps, onCommit }: { readonly cardProps: HandoffCardFrameProps; readonly onCommit?: () => void }) => {
      useLayoutEffect(() => { onCommit?.() }, [onCommit])
      return h(Card, cardProps)
    }
    const detailsB = { ...details, goal: '卡 B 的目标：旧目录迟到', costEstimate: '约 9 万 tokens / 半天' }
    const view = await mount(h(Host, { cardProps: frameProps({ proposal: proposalWith(details) }) }))
    mounted.push(view)
    await until(() => resolveA !== undefined, '卡 A 的目录请求没有发出')
    view.root.render(h(Host, {
      cardProps: frameProps({ proposal: { ...proposalWith(detailsB), cardId: 'card-2' } }),
      onCommit: () => { resolveA!(Response.json({ ok: true, value: catalogAValue })) },
    }))
    await untilReal(() => resolveB !== undefined, '卡 B 的目录请求没有发出')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(execValue(view.container), '-1', '卡 A 的迟到目录不得把 A 的 sessionModel 写进 B')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', '卡 A 的迟到目录不得写进 B 的模型选择')
    for (const body of preflightBodiesOf(bodies).filter(item => item.goal === detailsB.goal)) {
      assert.equal(Object.hasOwn(body, 'executor'), false, 'B 的自动预检不得带 A 的 executor')
    }
    await act(async () => { resolveB!(Response.json({ ok: true, value: catalogBValue })) })
    await flush()
  })

  test('P2-2 卡 A 目录失败 → 换卡 B 目录成功：不显示旧失败提示', async () => {
    let catalogCalls = 0
    const catalogValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'guard.preflight') return Response.json({ ok: true, value: { ok: true, checks: [], elapsedMs: 1, exam: examOf() } })
      assert.equal(body.op, 'carrier.models')
      catalogCalls += 1
      if (catalogCalls === 1) return Response.json({ ok: false, error: { code: 'redline/transport', message: 'A 目录失败' } })
      return Response.json({ ok: true, value: catalogValue })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details, goal: '卡 A 的目标：目录失败' }) })))
    mounted.push(view)
    await until(() => text(view.container).includes('模型目录读取失败'), '卡 A 目录失败提示未出现')
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith({ ...details, goal: '卡 B 的目标：目录成功' }), cardId: 'card-2' } })))
    await until(() => execValue(view.container) === '1', '卡 B 目录成功后未恢复执行模型')
    assert.equal(text(view.container).includes('模型目录读取失败'), false, '卡 B 目录成功后不得继续显示旧卡失败提示')
  })

  test('P2-3 同卡内容变化不因 cardContentKey 重取目录，且保留用户已改的未提交模型选择', async () => {
    const bodies: Record<string, unknown>[] = []
    let catalogCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'guard.preflight') return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
      assert.equal(body.op, 'carrier.models')
      catalogCalls += 1
      return Response.json({ ok: true, value: CATALOG })
    }) as typeof fetch
    const calls: ActCall[] = []
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({
      proposal: proposalWith({ ...details, goal: '同一张卡：编辑内容不重取目录' }),
      act: async (verb, payload) => { calls.push({ verb, payload }); return { status: 'settled' } },
    }, calls)))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
      '自动预检未落地')
    await pickModel(view.container, 'eval', '0')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await pickModel(view.container, 'eval-fallback', '0')
    await pickModel(view.container, 'exec-fallback', '1')
    await click(checkbox(view.container, 'visual'))
    await pickModel(view.container, 'visual', '0')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null, '未点击的选择不应写入本地偏好')
    const catalogBefore = catalogCalls
    const beforeBodies = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({
      proposal: proposalWith({ ...details, goal: '同一张卡：编辑内容不重取目录', costEstimate: '约 9 万 tokens / 半天' }),
      act: async (verb, payload) => { calls.push({ verb, payload }); return { status: 'settled' } },
    }, calls)))
    await click(checkbox(view.container, 'visual'))
    await until(() => preflightBodiesOf(bodies).slice(beforeBodies).some(body => body.costEstimate === '约 9 万 tokens / 半天'),
      '同卡内容变化后自动预检未按新内容重跑')
    await flush()
    assert.equal(catalogCalls, catalogBefore, '目录已属于当前卡时不得因 cardContentKey 额外重取')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '0', '用户评估选择不得被内容更新覆盖')
    assert.equal(modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue, '0', '用户评估回退选择不得被内容更新覆盖')
    assert.equal(modelTrigger(view.container, 'exec-fallback').dataset.redlineHandoffValue, '1', '用户执行回退选择不得被内容更新覆盖')
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '0', '用户视觉模型选择不得被内容更新覆盖')
    await until(() => primaryOf(view.container).disabled === false, '同卡重新预检后主按钮未恢复')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), '发车没有到达 act')
    const launch = calls.find(call => call.verb === 'launch')!
    assert.deepEqual(launch.payload?.evaluator, { provider: 'provider-a', model: 'model-a' })
    assert.deepEqual(launch.payload?.evaluatorFallback, { provider: 'provider-a', model: 'model-a' })
    assert.deepEqual(launch.payload?.executorFallback, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(launch.payload?.visual, { provider: 'provider-a', model: 'model-a' })
  })

  test('P2-3 卡 B 目录挂起时禁用选择器；目录到达后用户对 B 的模型选择进入自动预检与发车载荷', async () => {
    const bodies: Record<string, unknown>[] = []
    const calls: ActCall[] = []
    let catalogCalls = 0
    let resolveCatalogB: ((response: Response) => void) | undefined
    const catalogBValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'guard.preflight') return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
      assert.equal(body.op, 'carrier.models')
      catalogCalls += 1
      if (catalogCalls === 1) return Response.json({ ok: true, value: CATALOG })
      return await new Promise<Response>((resolve) => { resolveCatalogB = resolve })
    }) as typeof fetch
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details, goal: '卡 A 的目标：目录已到达' }), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => preflightBodiesOf(bodies).some(body => body.goal === '卡 A 的目标：目录已到达')
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null,
    '卡 A 自动预检未落地')
    const beforeSwitch = preflightBodiesOf(bodies).length
    const detailsB = { ...details, goal: '卡 B 的目标：目录到达后选模型', costEstimate: '约 9 万 tokens / 半天' }
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith(detailsB), cardId: 'card-2' }, act: cardAct }, calls)))
    await until(() => preflightBodiesOf(bodies).slice(beforeSwitch).some(body => body.goal === detailsB.goal)
      && primaryOf(view.container).disabled === false, 'B 目录挂起期间卡 B 的安全默认自动预检未落地')
    assert.equal(modelTrigger(view.container, 'exec').disabled, true, 'B 目录挂起时执行模型选择器必须禁用')
    assert.equal(modelTrigger(view.container, 'eval').disabled, true, 'B 目录挂起时评估模型选择器必须禁用')
    assert.equal(execValue(view.container), '-1', 'B 目录挂起时不得预选 A 的执行模型')
    const pendingBody = preflightBodiesOf(bodies).slice(beforeSwitch).find(body => body.goal === detailsB.goal)!
    for (const key of ['executor', 'evaluator', 'evaluatorFallback', 'executorFallback']) {
      assert.equal(Object.hasOwn(pendingBody, key), false, 'B 挂起期间的自动预检不得带 A 的 ' + key)
    }
    await act(async () => { resolveCatalogB!(Response.json({ ok: true, value: catalogBValue })) })
    await until(() => execValue(view.container) === '1'
      && modelTrigger(view.container, 'eval').disabled === false, 'B 目录到达后未恢复 B 的执行模型/选择器')
    await pickModel(view.container, 'eval', '0')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await pickModel(view.container, 'eval-fallback', '0')
    await pickModel(view.container, 'exec-fallback', '1')
    await click(checkbox(view.container, 'visual'))
    await pickModel(view.container, 'visual', '0')
    await until(() => preflightBodiesOf(bodies).some(body => body.goal === detailsB.goal
      && (body.evaluator as { model?: string } | undefined)?.model === 'model-a'
      && (body.evaluatorFallback as { model?: string } | undefined)?.model === 'model-a')
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, 'B 自己的模型选择没有进入自动预检')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), 'B 发车没有到达 act')
    const launch = calls.find(call => call.verb === 'launch')!
    assert.deepEqual(launch.payload?.executor, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(launch.payload?.evaluator, { provider: 'provider-a', model: 'model-a' })
    assert.deepEqual(launch.payload?.evaluatorFallback, { provider: 'provider-a', model: 'model-a' })
    assert.deepEqual(launch.payload?.executorFallback, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(launch.payload?.visual, { provider: 'provider-a', model: 'model-a' })
  })

  test('P2-3 换卡后 localStorage 已持久化的合法执行/评估偏好随新目录恢复', async () => {
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      executor: { provider: 'provider-a', model: 'model-a' },
      evaluator: { provider: 'provider-b', model: 'model-b' },
    }))
    const bodies: Record<string, unknown>[] = []
    let catalogCalls = 0
    const catalogValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'guard.preflight') return Response.json({ ok: true, value: { ok: true, checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }], elapsedMs: 1, exam: examOf() } })
      assert.equal(body.op, 'carrier.models')
      catalogCalls += 1
      return Response.json({ ok: true, value: catalogValue })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith({ ...details, goal: '卡 A 偏好恢复' }) })))
    mounted.push(view)
    await until(() => execValue(view.container) === '0' && catalogCalls === 1, '卡 A 未恢复持久化执行偏好')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '1', '卡 A 未恢复持久化评估偏好')
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith({ ...details, goal: '卡 B 偏好恢复' }), cardId: 'card-2' } })))
    await until(() => catalogCalls === 2 && execValue(view.container) === '0',
      '卡 B 新目录到达后未恢复合法执行偏好')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '1', '卡 B 新目录到达后未恢复合法评估偏好')
    assert.equal(view.container.querySelector('[data-redline-exec-session-model]') === null, true,
      '执行模型已显式偏好时不应显示跟随会话提示')
  })
})

// ---------------------------------------------------------------------------
// review-action-card-r6 修复（P2-1 ～ P2-5）
//
// 期望全部来自 r6 复审结论，不从实现反推：
// · P2-1 换卡（尤其 sessionId 变化）不得残留上一张卡的自动收起态；
// · P2-2 记录 checks 含红灯但缺 data.error（C5 / 历史形状）必须禁用主按钮；
// · P2-3 目录 pending/failed 时发车/仅预检不得改写既有 localStorage 偏好，
//          并提供目录失败重试入口，目录就绪后合法偏好恢复并进入载荷；
// · P2-4 被并发的保存丢弃的渲染不得推进代次/残留抑制，迟到响应仍能清 busy；
// · P2-5 换到已有空 checks 失败记录的卡应与首次挂载一致自动重跑并恢复。
// ---------------------------------------------------------------------------

describe('supervised handoff card — review-action-card-r6 修复', () => {
  test('P2-1 会话 A 已合并自动收起 → 只换 sessionId 到 B 无合并运行：新卡完整展开、全部按卡状态回到首次挂载值', async () => {
    const bodies: Record<string, unknown>[] = []
    const catalogRequests: string[] = []
    let supervisorCalls = 0
    let resolveSupervisorA: ((response: Response) => void) | undefined
    let resolveSupervisorB: ((response: Response) => void) | undefined
    const catalogA = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    const catalogB = { ...CATALOG, sessionModel: { provider: 'provider-a', model: 'model-a' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') {
        supervisorCalls += 1
        if (body.sessionId === 'session-a') {
          return await new Promise<Response>((resolve) => { resolveSupervisorA = resolve })
        }
        return await new Promise<Response>((resolve) => { resolveSupervisorB = resolve })
      }
      if (body.op === 'carrier.models') {
        catalogRequests.push(typeof body.sessionId === 'string' ? body.sessionId : '')
        return Response.json({ ok: true, value: body.sessionId === 'session-a' ? catalogA : catalogB })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          elapsedMs: 1,
          exam: examOf(),
        },
      })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ sessionId: 'session-a' })))
    mounted.push(view)
    await until(() => execValue(view.container) === '1' && modelTrigger(view.container, 'eval').disabled === false,
      '会话 A 的目录未到达')
    // 在 A 的 supervisor 响应返回前改全部按卡状态：成本、探针、未点击的模型、展开态、开关、定时模式/日期/时间。
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]'), '约 12 万 tokens / 半天')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await setInputValue(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input'), 'node --version && echo edited')
    await pickModel(view.container, 'eval', '0')
    await pickModel(view.container, 'eval-fallback', '1')
    await click(checkbox(view.container, 'worktree'))
    await click(checkbox(view.container, 'visual'))
    await click(checkbox(view.container, 'danger-full-access'))
    await pickModel(view.container, 'visual', '1')
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), '2026-12-20')
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '10:30')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]').value, '约 12 万 tokens / 半天')
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'node --version && echo edited')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '0')
    assert.equal(modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue, '1')
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '1')
    assert.equal(checkbox(view.container, 'worktree').checked, true)
    assert.equal(checkbox(view.container, 'visual').checked, true)
    assert.equal(checkbox(view.container, 'danger-full-access').checked, false)
    assert.equal(query<HTMLElement>(view.container, '[data-redline-handoff-schedule-mode]').dataset.redlineHandoffScheduleMode, 'once')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]').value, '2026-12-20')
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]').value, '10:30')
    assert.equal(queryAll(view.container, '.redline-handoff-detail').length, 1, 'A 应已展开细看')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null, '未点击的模型选择不应写入本地偏好')
    // A 的 supervisor 现在才返回已合并运行 → A 自动收起。
    await act(async () => { resolveSupervisorA!(Response.json({ ok: true, value: MERGED_RUN })) })
    await until(() => view.container.querySelector('[data-redline-handoff-collapsed]') !== null,
      '已合并运行没有把会话 A 的卡自动收起')
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length, 0, '收起态不显示控件')
    // 同一个 cardId 与同一份 details，只换 sessionId：旧实现复用实例时 priorRun/全部按卡状态都残留。
    await view.update(h(Card, frameProps({ sessionId: 'session-b' })))
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true,
      '换到会话 B 后旧自动收起态必须立刻清除（不等 B 的 supervisor 响应）')
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true, 'B 首次挂载应显示控件')
    await until(() => resolveSupervisorB !== undefined && catalogRequests.filter(id => id === 'session-b').length === 1
      && execValue(view.container) === '0' && modelTrigger(view.container, 'eval').disabled === false,
    '换到会话 B 后未按 sessionId=session-b 重取一次目录并派生 B 的默认模型')
    assert.deepEqual(catalogRequests, ['session-a', 'session-b'], 'A/B 各只发一次 carrier.models')
    assert.equal(supervisorCalls >= 2, true, '换卡后应重新读取新会话的督导运行')
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true)
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true)
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    // B 首次挂载值：成本/探针/模型下标/开关/展开态/定时模式全部回到默认，不得残留 A 的修改。
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]').value, '', 'B 成本必须回到卡默认值')
    assert.equal(checkbox(view.container, 'worktree').checked, false, 'B worktree 必须回到默认')
    assert.equal(checkbox(view.container, 'visual').checked, false, 'B visualEnabled 必须回到默认')
    assert.equal(checkbox(view.container, 'danger-full-access').checked, HANDOFF_DANGER_FULL_ACCESS_DEFAULT,
      'B dangerFullAccess 必须回到默认')
    assert.equal(query<HTMLElement>(view.container, '[data-redline-handoff-schedule-mode]').dataset.redlineHandoffScheduleMode,
      'immediate', 'B 定时模式必须回到默认的立即执行')
    assert.equal(queryAll(view.container, '[data-redline-handoff-schedule-date]').length, 0, 'B 默认不显示日期字段')
    assert.equal(queryAll(view.container, '[data-redline-handoff-schedule-time]').length, 0, 'B 默认不显示时间字段')
    assert.equal(queryAll(view.container, '.redline-handoff-detail').length, 0, 'B 展开态必须回到默认收起')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', 'B 评估模型必须回到默认')
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '-1', 'B 视觉模型必须回到默认')
    assert.equal(execValue(view.container), '0', 'B 执行模型必须跟随 B 自己的会话模型')
    // 展开 B 才看得到探针输入，值必须是卡默认命令而非 A 的编辑。
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'node --version',
      'B 探针命令必须回到卡默认值')
    assert.equal(modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue, '-1', 'B 评估回退模型必须回到默认')
    // B 的 supervisor 响应（非合并）返回后保持展开，且 B 的自动预检不带 A 的修改。
    await act(async () => { resolveSupervisorB!(Response.json({ ok: true, value: null })) })
    await flush()
    await until(() => preflightBodiesOf(bodies).some(body => body.sessionId === 'session-b' && body.goal === details.goal)
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false,
    '换到会话 B 后自动预检未落地或被 A 的残留状态拦住')
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true)
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    assert.equal(text(view.container).includes('预检并创建'), true)
    const bBodies = preflightBodiesOf(bodies).filter(body => body.sessionId === 'session-b')
    assert.ok(bBodies.length >= 1)
    for (const body of bBodies) {
      assert.equal(Object.hasOwn(body, 'costEstimate'), false, 'B 自动预检不得带 A 改的成本')
      assert.equal(body.worktree, false, 'B 自动预检 worktree 必须为默认 false')
      assert.deepEqual(body.visual, { enabled: false }, 'B 自动预检 visual 必须为默认关闭')
      const probes = body.probes as { cmd?: string; args?: string[] }[] | undefined
      assert.equal(probes?.[0]?.cmd, 'node', 'B 自动预检探针命令必须是卡默认值')
      assert.deepEqual(probes?.[0]?.args, ['--version'], 'B 自动预检探针参数必须是卡默认值')
      for (const key of ['evaluator', 'evaluatorFallback']) {
        assert.equal(Object.hasOwn(body, key), false, 'B 自动预检不得带 A 未提交的 ' + key)
      }
    }
  })

  test('P2-1 新 supervisor 返回非合并结果不残留自动收起态（同一会话换新卡也会重新判断，全部按卡状态重置）', async () => {
    const bodies: Record<string, unknown>[] = []
    let supervisorCalls = 0
    let resolveFirst: ((response: Response) => void) | undefined
    let resolveSecond: ((response: Response) => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') {
        supervisorCalls += 1
        if (supervisorCalls === 1) {
          return await new Promise<Response>((resolve) => { resolveFirst = resolve })
        }
        return await new Promise<Response>((resolve) => { resolveSecond = resolve })
      }
      if (body.op === 'carrier.models') return Response.json({ ok: true, value: CATALOG })
      assert.equal(body.op, 'guard.preflight')
      return Response.json({ ok: true, value: { ok: true, checks: [], elapsedMs: 1, exam: examOf() } })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(details) })))
    mounted.push(view)
    await until(() => resolveFirst !== undefined && modelTrigger(view.container, 'eval').disabled === false,
      '首张卡的目录/监督请求未发出')
    // 先在首张卡上改成本/探针/开关/定时模式/展开态。
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]'), '约 12 万 tokens / 半天')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    await setInputValue(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input'), 'echo edited')
    await click(checkbox(view.container, 'worktree'))
    await click(checkbox(view.container, 'visual'))
    await click(checkbox(view.container, 'danger-full-access'))
    await click(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), '2026-12-20')
    await setInputValue(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '10:30')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), null)
    // 首张卡的 supervisor 返回已合并运行 → 收起。
    await act(async () => { resolveFirst!(Response.json({ ok: true, value: MERGED_RUN })) })
    await until(() => view.container.querySelector('[data-redline-handoff-collapsed]') !== null,
      '首张卡未因已合并运行收起')
    const beforeSwitch = preflightBodiesOf(bodies).length
    // 同一会话换新 cardId：新 supervisor 响应尚未返回时，旧收起态与旧控件值就必须清除。
    await view.update(h(Card, frameProps({ proposal: { ...proposalWith(details), cardId: 'card-2' } })))
    await until(() => resolveSecond !== undefined, '换新卡后未重新读取督导运行')
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true,
      '新 supervisor 响应尚未返回时旧自动收起态就必须清除')
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true)
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-cost]').value, '', '新卡成本必须回到卡默认值')
    assert.equal(checkbox(view.container, 'worktree').checked, false, '新卡 worktree 必须回到默认')
    assert.equal(checkbox(view.container, 'visual').checked, false, '新卡 visualEnabled 必须回到默认')
    assert.equal(checkbox(view.container, 'danger-full-access').checked, HANDOFF_DANGER_FULL_ACCESS_DEFAULT,
      '新卡 dangerFullAccess 必须回到默认')
    assert.equal(query<HTMLElement>(view.container, '[data-redline-handoff-schedule-mode]').dataset.redlineHandoffScheduleMode,
      'immediate', '新卡定时模式必须回到默认的立即执行')
    assert.equal(queryAll(view.container, '.redline-handoff-detail').length, 0, '新卡展开态必须回到默认收起')
    // 新 supervisor 返回非合并结果后保持展开，且新卡预检不带旧卡改动。
    await act(async () => { resolveSecond!(Response.json({ ok: true, value: null })) })
    await flush()
    await until(() => supervisorCalls >= 2
      && view.container.querySelector('[data-redline-handoff-collapsed]') === null
      && queryAll(view.container, '[data-redline-handoff-picker]').length > 0,
    '新 supervisor 返回非合并结果后仍残留自动收起态')
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    assert.equal(text(view.container).includes('预检并创建'), true)
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    assert.equal(query<HTMLInputElement>(view.container, '.redline-handoff-probe-input').value, 'node --version',
      '新卡探针命令必须回到卡默认值')
    const newCardBodies = preflightBodiesOf(bodies).slice(beforeSwitch)
    assert.ok(newCardBodies.length >= 1)
    for (const body of newCardBodies) {
      assert.equal(Object.hasOwn(body, 'costEstimate'), false, '新卡自动预检不得带旧卡成本')
      assert.equal(body.worktree, false, '新卡自动预检 worktree 必须为默认 false')
      assert.deepEqual(body.visual, { enabled: false }, '新卡自动预检 visual 必须为默认关闭')
      const probes = body.probes as { cmd?: string; args?: string[] }[] | undefined
      assert.equal(probes?.[0]?.cmd, 'node', '新卡自动预检探针命令必须是卡默认值')
      assert.deepEqual(probes?.[0]?.args, ['--version'], '新卡自动预检探针参数必须是卡默认值')
    }
  })

  test('P2-1 只换 sessionId：A 的迟到目录与监督响应不写入 B，B 仍按自己的目录与督导结果', async () => {
    const bodies: Record<string, unknown>[] = []
    let catalogCalls = 0
    let supervisorCalls = 0
    let resolveCatalogA: ((response: Response) => void) | undefined
    let resolveCatalogB: ((response: Response) => void) | undefined
    let resolveSupervisorA: ((response: Response) => void) | undefined
    let resolveSupervisorB: ((response: Response) => void) | undefined
    const catalogAValue = { ...CATALOG, sessionModel: { provider: 'provider-b', model: 'model-b' } }
    const catalogBValue = { ...CATALOG, sessionModel: { provider: 'provider-a', model: 'model-a' } }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      if (body.op === 'guard.supervisor') {
        supervisorCalls += 1
        if (body.sessionId === 'session-a') {
          return await new Promise<Response>((resolve) => { resolveSupervisorA = resolve })
        }
        return await new Promise<Response>((resolve) => { resolveSupervisorB = resolve })
      }
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (body.sessionId === 'session-a') {
          return await new Promise<Response>((resolve) => { resolveCatalogA = resolve })
        }
        return await new Promise<Response>((resolve) => { resolveCatalogB = resolve })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          elapsedMs: 1,
          exam: examOf(),
        },
      })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({ sessionId: 'session-a' })))
    mounted.push(view)
    await until(() => resolveCatalogA !== undefined && resolveSupervisorA !== undefined,
      '会话 A 的目录/监督请求没有发出')
    assert.equal(catalogCalls, 1)
    // 同一个 cardId 与同一份 details，只换 sessionId：必须重新读取 B 的目录与督导运行。
    await view.update(h(Card, frameProps({ sessionId: 'session-b' })))
    await until(() => resolveCatalogB !== undefined && resolveSupervisorB !== undefined,
      '会话 B 的目录/监督请求没有发出（换 sessionId 后必须重新读取目录）')
    assert.deepEqual(bodies.filter(body => body.op === 'carrier.models').map(body => body.sessionId),
      ['session-a', 'session-b'], 'carrier.models 必须带各自会话的 sessionId，各只发一次')
    assert.equal(catalogCalls, 2)
    assert.equal(supervisorCalls, 2)
    // B 的目录先到：执行模型跟随 B 的会话模型 model-a（下标 0）。
    await act(async () => { resolveCatalogB!(Response.json({ ok: true, value: catalogBValue })) })
    await until(() => execValue(view.container) === '0' && modelTrigger(view.container, 'eval').disabled === false,
      'B 的目录到达后未派生 B 的执行模型')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1')
    // A 的迟到目录（会话模型 model-b）与迟到监督响应（已合并）随后到达，都不得写进 B。
    await act(async () => {
      resolveCatalogA!(Response.json({ ok: true, value: catalogAValue }))
      resolveSupervisorA!(Response.json({ ok: true, value: MERGED_RUN }))
    })
    await flush()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.equal(execValue(view.container), '0', 'A 的迟到目录不得把 A 的 sessionModel 写进 B')
    assert.equal(modelTrigger(view.container, 'eval').dataset.redlineHandoffValue, '-1', 'A 的迟到目录不得改写 B 的模型选择')
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true,
      'A 的迟到已合并督导响应不得把 B 收起')
    assert.equal(text(view.container).includes('这张发车卡已收起'), false)
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length > 0, true)
    // B 自己的非合并督导响应到达后仍保持展开。
    await act(async () => { resolveSupervisorB!(Response.json({ ok: true, value: null })) })
    await flush()
    assert.equal(view.container.querySelector('[data-redline-handoff-collapsed]') === null, true)
    assert.equal(execValue(view.container), '0')
  })

  test('P2-2 记录 checks 含红灯但缺 data.error：红灯只展示不拦截是旧 bug，主按钮必须禁用', async () => {
    const view = await render(frameProps({
      decision: {
        cardId: 'card-1',
        phase: 'preflight-failed',
        data: {
          checks: [
            { id: 'probes.commands', level: 'red', title: '探针命令', detail: '找不到命令：missing-xyz' },
            { id: 'tasks.scope', level: 'green', title: '任务 scope 路径', detail: '1 条 scope 路径都存在' },
          ],
        },
      },
    }))
    await flush()
    assert.equal(queryAll<HTMLElement>(view.container, '.redline-handoff-check[data-redline-handoff-level="red"]').length, 1)
    assert.equal(primaryOf(view.container).disabled, true, 'checks 红灯记录即使没有 data.error 也必须禁用主按钮')
    assert.match(text(view.container), /红灯必须处理/, '禁用同时仍要有红灯说明')
  })

  test('P2-3 目录挂起（pending）时发车/仅预检不改动既有 localStorage 偏好', async () => {
    const stored = JSON.stringify({
      executor: { provider: 'provider-b', model: 'model-b' },
      evaluator: { provider: 'provider-a', model: 'model-a' },
      evaluatorEffort: 'high',
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      executorFallback: { provider: 'provider-a', model: 'model-a' },
      visual: { provider: 'provider-a', model: 'model-a' },
    })
    localStorage.setItem(HANDOFF_PREFS_KEY, stored)
    const calls: ActCall[] = []
    let resolveCatalog: ((response: Response) => void) | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        return await new Promise<Response>((resolve) => { resolveCatalog = resolve })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          elapsedMs: 1,
          exam: examOf(),
        },
      })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(details), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '目录挂起时自动预检/主按钮未就绪')
    assert.equal(modelTrigger(view.container, 'eval').disabled, true, '目录挂起时模型选择器应禁用')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), '挂起目录下发车未到达 act')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), stored, '挂起目录下发车不得改写既有 localStorage 偏好')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    const preflightOnly = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')
    assert.ok(preflightOnly !== undefined, '展开后应有仅预检按钮')
    await click(preflightOnly)
    await until(() => calls.some(call => call.verb === 'preflight'), '挂起目录下仅预检未到达 act')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), stored, '挂起目录下仅预检不得改写既有 localStorage 偏好')
    if (resolveCatalog !== undefined) {
      await act(async () => { resolveCatalog!(Response.json({ ok: true, value: CATALOG })) })
      await flush()
    }
  })

  test('P2-3 目录失败时发车/仅预检不改既有偏好；重试成功恢复合法偏好并进入发车载荷', async () => {
    const stored = JSON.stringify({
      executor: { provider: 'provider-b', model: 'model-b' },
      evaluator: { provider: 'provider-a', model: 'model-a' },
      evaluatorEffort: 'high',
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      executorFallback: { provider: 'provider-a', model: 'model-a' },
      visual: { provider: 'provider-a', model: 'model-a' },
    })
    localStorage.setItem(HANDOFF_PREFS_KEY, stored)
    const calls: ActCall[] = []
    let catalogMode: 'failed' | 'ready' = 'failed'
    let catalogCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
      const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
      if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
      if (body.op === 'carrier.models') {
        catalogCalls += 1
        if (catalogMode === 'failed') {
          return Response.json({ ok: false, error: { code: 'redline/transport', message: '目录暂时读取失败' } })
        }
        return Response.json({ ok: true, value: { ...CATALOG, sessionModel: { provider: 'provider-a', model: 'model-a' } } })
      }
      assert.equal(body.op, 'guard.preflight')
      return Response.json({
        ok: true,
        value: {
          ok: true,
          checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
          elapsedMs: 1,
          exam: examOf(),
        },
      })
    }) as typeof fetch
    const Card = makeHandoffActionCard(fakeCtx())
    const cardAct = async (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return { status: 'settled' }
    }
    const view = await mount(h(Card, frameProps({ proposal: proposalWith(details), act: cardAct }, calls)))
    mounted.push(view)
    await until(() => text(view.container).includes('模型目录读取失败')
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '目录失败提示/自动预检未就绪')
    await click(primaryOf(view.container))
    await until(() => calls.some(call => call.verb === 'launch'), '目录失败下发车未到达 act')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), stored, '目录失败下发车不得改写既有 localStorage 偏好')
    await click(queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '展开细看')!)
    const preflightOnly = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '仅预检')
    assert.ok(preflightOnly !== undefined, '展开后应有仅预检按钮')
    await click(preflightOnly)
    await until(() => calls.some(call => call.verb === 'preflight'), '目录失败下仅预检未到达 act')
    assert.equal(localStorage.getItem(HANDOFF_PREFS_KEY), stored, '目录失败下仅预检不得改写既有 localStorage 偏好')

    // 目录失败重试入口：重试成功后按新目录恢复合法的全部偏好。
    catalogMode = 'ready'
    const retry = query<HTMLButtonElement>(view.container, '[data-redline-handoff-catalog-retry]')
    await click(retry)
    await until(() => catalogCalls === 2
      && modelTrigger(view.container, 'eval').dataset.redlineHandoffValue === '0'
      && modelTrigger(view.container, 'eval-fallback').dataset.redlineHandoffValue === '1'
      && modelTrigger(view.container, 'exec').dataset.redlineHandoffValue === '1'
      && modelTrigger(view.container, 'exec-fallback').dataset.redlineHandoffValue === '0'
      && modelTrigger(view.container, 'exec').disabled === false, '目录重试成功后合法偏好未恢复')
    assert.equal(effortTrigger(view.container, 'eval').dataset.redlineHandoffValue, 'high', '评估 effort 偏好未恢复')
    assert.equal(text(view.container).includes('模型目录读取失败'), false, '重试成功后旧失败提示应消失')
    await click(checkbox(view.container, 'visual'))
    assert.equal(modelTrigger(view.container, 'visual').dataset.redlineHandoffValue, '0', '视觉模型偏好未恢复')
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '目录就绪后自动预检未就绪')
    const launchesBefore = calls.filter(call => call.verb === 'launch').length
    await click(primaryOf(view.container))
    await until(() => calls.filter(call => call.verb === 'launch').length > launchesBefore, '重试后发车未到达 act')
    const launch = calls.filter(call => call.verb === 'launch').at(-1)!
    assert.deepEqual(launch.payload?.executor, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(launch.payload?.evaluator, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
    assert.deepEqual(launch.payload?.evaluatorFallback, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(launch.payload?.executorFallback, { provider: 'provider-a', model: 'model-a' })
    assert.deepEqual(launch.payload?.visual, { provider: 'provider-a', model: 'model-a' })
  })

  test('P2-4 被并发丢弃的同卡内容渲染不推进代次：旧卡在途发车回执迟到仍能清 busy', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    let resolveAct: ((value: unknown) => void) | undefined
    const calls: ActCall[] = []
    const cardAct = (verb: string, payload?: Record<string, unknown>) => {
      calls.push({ verb, payload })
      return new Promise((resolve) => { resolveAct = resolve })
    }
    let probeRenders = 0
    const Probe = () => { probeRenders += 1; return h('span', null, 'probe') }
    const never = new Promise<never>(() => {})
    const Gate = ({ suspend }: { readonly suspend: boolean }) => {
      if (suspend) throw never
      return null
    }
    // 卡片与挂起的兄弟节点分属不同边界：兄弟节点让整个过渡渲染保持未提交，
    // 卡片本身不被 Suspense fallback 替换，旧卡的迟到回执仍能提交到已挂载的卡。
    const Host = ({ cardProps, suspend }: { readonly cardProps: HandoffCardFrameProps; readonly suspend: boolean }) =>
      h('div', null, h(Card, cardProps), h(Suspense, { fallback: null }, h(Gate, { suspend })))
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Host, {
      cardProps: frameProps({ proposal: proposalWith(details), summary: h(Probe), act: cardAct }, calls),
      suspend: false,
    }))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '卡 A 自动预检未落地')
    await click(primaryOf(view.container))
    await until(() => calls.length === 1 && resolveAct !== undefined, '发车未进入在途')
    assert.equal(primaryOf(view.container).disabled, true, '发车在途时主按钮锁定')
    const before = probeRenders
    startTransition(() => {
      view.root.render(h(Host, {
        cardProps: frameProps({
          // 同一张卡的内容更新进入被挂起的过渡渲染：同实例 work-in-progress 渲染被丢弃，
          // 若实现在渲染期推进代次/改抑制标记，就会污染已提交的卡（r6 P2-4）。
          proposal: proposalWith({ ...details, goal: '同一张卡的内容更新：这次渲染会被丢弃' }),
          summary: h(Probe),
          act: cardAct,
        }, calls),
        suspend: true,
      }))
    })
    await untilReal(() => probeRenders > before, '被丢弃的并发渲染没有执行到卡片')
    // 被挂起的过渡渲染不会提交，已提交的卡 A 仍是在途状态；直接让旧卡发车回执迟到。
    await act(async () => {
      resolveAct!({ status: 'settled' })
      await Promise.resolve()
    })
    await flush()
    assert.equal(primaryOf(view.container).disabled, false,
      '被丢弃渲染推进了代次，迟到回执被当旧卡丢弃导致 busy 卡死')
    assert.match(text(primaryOf(view.container)), /预检并创建/)
  })

  test('P2-4 被丢弃渲染里的决策更新不残留：已绿的卡不得变成 idle/被抑制', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    let probeRenders = 0
    const Probe = () => { probeRenders += 1; return h('span', null, 'probe') }
    const never = new Promise<never>(() => {})
    const Gate = ({ suspend }: { readonly suspend: boolean }) => {
      if (suspend) throw never
      return null
    }
    const Host = ({ cardProps, suspend }: { readonly cardProps: HandoffCardFrameProps; readonly suspend: boolean }) =>
      h('div', null, h(Card, cardProps), h(Suspense, { fallback: null }, h(Gate, { suspend })))
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Host, {
      cardProps: frameProps({ proposal: proposalWith(details), summary: h(Probe) }),
      suspend: false,
    }))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '卡 A 自动预检未落地')
    const before = probeRenders
    const discardedDecision = {
      cardId: 'card-1',
      phase: 'preflight-failed',
      data: { error: '被丢弃渲染里的失败记录', checks: [] },
    }
    startTransition(() => {
      view.root.render(h(Host, {
        cardProps: frameProps({
          proposal: proposalWith(details),
          decision: discardedDecision,
          summary: h(Probe),
        }),
        suspend: true,
      }))
    })
    await untilReal(() => probeRenders > before, '被丢弃的并发渲染没有执行到卡片')
    // 高优先级提交回已提交状态（同卡同 decision，只换 summary 迫使重渲染）。
    await act(async () => {
      view.root.render(h(Host, {
        cardProps: frameProps({ proposal: proposalWith(details), summary: h(Probe) }),
        suspend: false,
      }))
    })
    await flush()
    assert.equal(view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null, true,
      '被丢弃渲染里的 decision 残留成已写回抑制，已绿卡变成了 idle')
    assert.equal(text(view.container).includes('被丢弃渲染里的失败记录'), false)
    assert.equal(primaryOf(view.container).disabled, false)
  })

  test('P2-5 换到已有 preflight-failed（空 checks）失败记录的卡：与首次挂载一致自动重跑并恢复可发车', async () => {
    const bodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), bodies)
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h(Card, frameProps({
      proposal: proposalWith({ ...details, goal: '卡 A：尚无决策记录' }),
    })))
    mounted.push(view)
    await until(() => view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false, '卡 A 初始自动预检未完成')
    const failedDecision = {
      cardId: 'card-2',
      phase: 'preflight-failed',
      data: { error: '宿主写回：预检 RPC 失败', checks: [] },
    }
    const detailsB = { ...details, goal: '卡 B：已有空 checks 失败记录' }
    const before = preflightBodiesOf(bodies).length
    await view.update(h(Card, frameProps({
      proposal: { ...proposalWith(detailsB), cardId: 'card-2' },
      decision: failedDecision,
    })))
    await until(() => preflightBodiesOf(bodies).slice(before).some(body => body.goal === detailsB.goal)
      && view.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(view.container).disabled === false,
    '换到已有空 checks 失败记录的卡后自动预检被错误抑制，未像首次挂载一样重跑并恢复可发车')
    await flush()
    assert.equal(text(view.container).includes('宿主写回：预检 RPC 失败'), false,
      '有效自动预检覆盖空 checks 失败记录后旧错误应消失')
    assert.match(text(view.container), /静态预检已通过/)

    // 对照：首次挂载同一张带空 checks 失败记录的卡，同样会自动重跑并恢复可发车。
    const freshBodies: Record<string, unknown>[] = []
    stubDynamicPreflight(() => ({
      checks: [{ id: 'probes.commands', level: 'green', title: '探针命令', detail: 'ok' }],
      exam: examOf(),
    }), freshBodies)
    const fresh = await render(frameProps({
      proposal: { ...proposalWith(detailsB), cardId: 'card-2' },
      decision: failedDecision,
    }))
    await until(() => fresh.container.querySelector('[data-redline-handoff-auto-preflight="ok"]') !== null
      && primaryOf(fresh.container).disabled === false
      && preflightBodiesOf(freshBodies).some(body => body.goal === detailsB.goal),
    '首次挂载同一张带失败记录的卡未自动重跑')
  })
})

// ---------------------------------------------------------------------------
// P3-2：客户端自动预检输入与共享 plan→guard.preflight 派生逐字段对齐。
// 字段集合由显式期望清单钉住，漏字段/多字段都会红；客户端只允许比共享派生多 cardId。
// ---------------------------------------------------------------------------

describe('supervised handoff card — autoPreflightInputOf uses shared preflight fields', () => {
  test('全字段载荷：input 等于共享派生 + cardId，字段集合与期望清单一致', () => {
    const parsedDetails = supervisedHandoffDetailsSchema.safeParse({
      ...details,
      costEstimate: '约 5 万 tokens / 半天',
    })
    assert.equal(parsedDetails.success, true)
    if (!parsedDetails.success) return
    const payloadRaw = {
      useWorktree: true,
      visualEnabled: true,
      dangerFullAccess: true,
      evaluator: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      evaluatorFallback: { provider: 'provider-b', model: 'model-b' },
      worktreeFrom: 'dev',
      costEstimate: '约 9 万 tokens / 半天',
    }
    const parsedPayload = supervisedHandoffPayloadSchema.safeParse(payloadRaw)
    assert.equal(parsedPayload.success, true)
    if (!parsedPayload.success) return
    const plan = supervisedHandoffPlanOf(parsedDetails.data, parsedPayload.data)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    const fields = handoffGuardPreflightFieldsOf(plan.plan, parsedDetails.data)
    assert.deepEqual(Object.keys(fields).sort(), [
      'acceptance', 'costEstimate', 'evaluator', 'evaluatorFallback', 'goal', 'guardTier',
      'permissionPreset', 'probes', 'tasks', 'visualEnabled', 'worktree', 'worktreeFrom',
    ], '共享派生的字段集合必须与 guard.preflight 的期望清单一致')
    assert.equal(fields.worktree, true)
    assert.equal(fields.visualEnabled, true)
    assert.equal(fields.costEstimate, '约 9 万 tokens / 半天', '人工成本覆盖必须进共享派生')
    assert.equal(fields.permissionPreset, DANGER_FULL_ACCESS)
    assert.equal(fields.guardTier, 'supervised')
    assert.deepEqual(fields.evaluator, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
    assert.equal(fields.worktreeFrom, 'dev')

    const input = autoPreflightInputOf(parsedDetails.data, payloadRaw, 'card-x')
    assert.equal(input.ok, true)
    if (!input.ok) return
    assert.deepEqual(Object.keys(input.input).sort(), [...Object.keys(fields), 'cardId'].sort())
    assert.deepEqual(input.input, { ...fields, cardId: 'card-x' })
  })

  test('缺省载荷：可选字段不出现，字段集合仍与共享派生一致', () => {
    const parsedDetails = supervisedHandoffDetailsSchema.safeParse(details)
    assert.equal(parsedDetails.success, true)
    if (!parsedDetails.success) return
    const payloadRaw = { useWorktree: false, visualEnabled: false, dangerFullAccess: false }
    const parsedPayload = supervisedHandoffPayloadSchema.safeParse(payloadRaw)
    assert.equal(parsedPayload.success, true)
    if (!parsedPayload.success) return
    const plan = supervisedHandoffPlanOf(parsedDetails.data, parsedPayload.data)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    const fields = handoffGuardPreflightFieldsOf(plan.plan, parsedDetails.data)
    assert.deepEqual(Object.keys(fields).sort(), [
      'acceptance', 'goal', 'guardTier', 'probes', 'tasks', 'visualEnabled', 'worktree',
    ])
    const input = autoPreflightInputOf(parsedDetails.data, payloadRaw, 'card-y')
    assert.equal(input.ok, true)
    if (!input.ok) return
    assert.deepEqual(input.input, { ...fields, cardId: 'card-y' })
  })
})

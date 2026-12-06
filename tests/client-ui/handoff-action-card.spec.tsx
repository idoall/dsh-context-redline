// 方案 A 的督导 Action Card（`src/client/components/handoffActionCard.tsx`）——
// 用真实 React 在 jsdom 里渲染，断言来自需求判定表 C1–C7。
//
// 这里渲染的是 DSH 会交给 Body 的那套 props（proposal/decision/summary/fallback/
// Folded/act/t），只有 `act` 与模型目录的传输是桩：卡片自己的行为必须真实。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { act, createElement as h } from 'react'
import { HANDOFF_PREFS_KEY } from '../../src/client/actionCardPrefs'
import { makeHandoffActionCard, type HandoffCardFrameProps } from '../../src/client/components/handoffActionCard'
import type { ClientCtx } from '../../src/client/services'
import { SUPERVISED_HANDOFF_ACTION } from '../../src/shared/redline-action-card'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { click, makeTranslate, mount, query, queryAll, text, until } from '../client/helpers/kit'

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

/** Stub the host catalogue answer the card reads on mount. */
function stubCatalog(models: unknown = CATALOG): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: models })
  }) as typeof fetch
}

/** Mount the body and wait until the catalogue (when stubbed) has arrived. */
async function render(props: HandoffCardFrameProps, ctx: ClientCtx = fakeCtx()) {
  const view = await mount(h(makeHandoffActionCard(ctx), props))
  mounted.push(view)
  return view
}

function checkbox(container: HTMLElement, id: string): HTMLInputElement {
  return query<HTMLInputElement>(container, `#redline-handoff-switch-${id}`)
}

describe('supervised handoff card — collapsed body', () => {
  test('C1 the default card shows the goal, the two counts, the two models and the three switches', async () => {
    stubCatalog()
    const view = await render(frameProps())
    const body = text(view.container)
    assert.match(body, /FRAME-SUMMARY/)
    assert.match(body, /把导出功能做成一条可验证的端到端切片/)
    assert.match(body, /任务数/)
    assert.match(body, /探针数/)
    assert.match(body, /执行模型/)
    assert.match(body, /监督 \/ 评估模型/)
    assert.match(body, /严格模式/)
    assert.match(body, /独立 worktree/)
    assert.match(body, /视觉取证/)
    assert.match(body, /预检并创建/)
    assert.match(body, /暂不创建/)
    assert.match(body, /展开细看/)
    // Collapsed means the heavy tables are NOT rendered yet.
    assert.equal(body.includes('任务表'), false)
    assert.equal(body.includes('高级模型'), false)
  })

  test('C2 strict starts OFF even when the card recommends it; the worktree hint still applies', async () => {
    const props = frameProps({
      proposal: {
        cardId: 'card-1',
        action: SUPERVISED_HANDOFF_ACTION,
        title: 't',
        brief: 'b',
        details: {
          ...details,
          recommendations: { wantStrict: true, wantWorktree: true, wantVisualWitness: true, executorEffort: 'high' },
        } as unknown as Readonly<Record<string, unknown>>,
      },
    })
    const view = await render(props)
    assert.equal(checkbox(view.container, 'strict').checked, false, 'a recommendation must never tick strict')
    assert.equal(checkbox(view.container, 'worktree').checked, true, 'the recommended worktree is the default')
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
    assert.match(body, /node --version/)
    assert.match(body, /高级模型/)
    assert.match(body, /执行回退模型/)
    assert.match(body, /评估回退模型/)
    assert.match(body, /视觉取证模型/)
    assert.match(body, /收起/)
  })
})

describe('supervised handoff card — models and memory', () => {
  test('C4 the live catalogue fills the dropdowns and a remembered pick is restored', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-b', model: 'model-b' },
      evaluatorFallback: { provider: 'provider-a', model: 'model-a' },
    }))
    const view = await render(frameProps())
    await until(
      () => queryAll<HTMLOptionElement>(view.container, 'option').some(option => option.textContent === 'provider-b/model-b'),
      'the catalogue never reached the card',
    )
    const evaluator = query<HTMLSelectElement>(view.container, '#redline-handoff-eval-model')
    assert.equal(evaluator.value, '1', 'the remembered evaluator row is selected (catalogue index 1)')
    assert.equal(text(view.container).includes('已不在本机目录'), false)
  })

  test('C4 a remembered model that vanished falls back to "follow" and says so', async () => {
    stubCatalog()
    localStorage.setItem(HANDOFF_PREFS_KEY, JSON.stringify({
      evaluator: { provider: 'provider-gone', model: 'model-gone' },
    }))
    const view = await render(frameProps())
    await until(() => text(view.container).includes('已不在本机目录'), 'the stale preference was never reported')
    const evaluator = query<HTMLSelectElement>(view.container, '#redline-handoff-eval-model')
    assert.equal(evaluator.value, '-1', 'an unlisted model falls back to following the main session')
    assert.match(text(view.container), /provider-gone\/model-gone/)
  })

  test('C4 an unreadable catalogue degrades to "follow" with a readable note', async () => {
    globalThis.fetch = (async () => Response.json({ ok: false, error: { code: 'redline/transport', message: 'down' } })) as typeof fetch
    const view = await render(frameProps())
    await until(() => text(view.container).includes('模型目录读取失败'), 'the failure note never appeared')
    assert.equal(query<HTMLSelectElement>(view.container, '#redline-handoff-exec-model').value, '-1')
  })
})

describe('supervised handoff card — actions and decisions', () => {
  test('C8 「预检并创建」 sends one explicit payload and remembers the pick', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await until(
      () => queryAll<HTMLOptionElement>(view.container, 'option').some(option => option.textContent === 'provider-a/model-a'),
      'catalogue missing',
    )
    // Pick the first catalogue row as the evaluator, then launch.
    const evaluator = query<HTMLSelectElement>(view.container, '#redline-handoff-eval-model')
    await act(async () => {
      evaluator.value = '0'
      evaluator.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const launch = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '预检并创建')
    assert.ok(launch !== undefined)
    await click(launch)

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.verb, 'launch')
    const payload = calls[0]?.payload ?? {}
    assert.equal(payload.strict, false, 'strict is explicitly false, never omitted and never inferred')
    assert.equal(payload.useWorktree, false)
    assert.equal(payload.visualEnabled, false)
    assert.deepEqual(payload.evaluator, { provider: 'provider-a', model: 'model-a' })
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

  test('「暂不创建」 dismisses through the frame verb', async () => {
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    const dismiss = queryAll<HTMLButtonElement>(view.container, 'button').find(button => button.textContent === '暂不创建')
    assert.ok(dismiss !== undefined)
    await click(dismiss)
    assert.equal(calls[0]?.verb, 'dismiss')
    assert.equal(calls[0]?.payload, undefined)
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

// 一张 Action Card 的「什么时候开跑」（`docs/29` R1 / R2 / R4 / R6 / R7 / R10 / R11 / R14）。
//
// 渲染的是 DSH 交给 Body 的那套 props，只有 `act` 与两个只读请求是桩：卡片自己的换算
// （本地墙钟 → UTC 瞬时 + label）、禁用理由、四种终态的渲染必须真实。
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { act, createElement as h } from 'react'
import { makeHandoffActionCard, type HandoffCardFrameProps } from '../../src/client/components/handoffActionCard'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import type { ClientCtx } from '../../src/client/services'
import { SUPERVISED_HANDOFF_ACTION } from '../../src/shared/redline-action-card'
import { HANDOFF_DANGER_FULL_ACCESS_DEFAULT } from '../../src/shared/redline-permission'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { click, makeTranslate, mount, query, queryAll, text } from '../client/helpers/kit'

const details = {
  firstTask: '先读计划再开工',
  goal: '把导出功能做成一条可验证的端到端切片',
  acceptance: 'pnpm exec tsc --noEmit 退出码 0；evidence/ 有报告',
  discipline: '证据真实；不扩范围',
  tasks: [{ id: 'T1', title: '导出切片', acceptance: ['CSV 文件存在'], scope: ['src'] }],
  probes: [{ taskId: 'T1', command: 'node --version' }],
}

const CATALOG = {
  models: [
    { provider: 'provider-a', providerName: 'A', model: 'model-a', modelName: 'Model A', efforts: [], defaultEffort: 'low' },
  ],
}

interface ActCall {
  readonly verb: string
  readonly payload: Record<string, unknown> | undefined
}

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

function fakeCtx(opened: string[] = []): ClientCtx {
  return {
    get(name: string) {
      if (name === 'uiWorkspace') return { openSession: (id: string) => { opened.push(id) } }
      return undefined
    },
  } as unknown as ClientCtx
}

const mounted: { unmount(): Promise<void> }[] = []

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

/** 卡片挂载时问的两个只读问题：模型目录与「本会话是否已有督导运行」。 */
function stubCatalog(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), REDLINE_CHANNEL_ROUTE)
    const body = JSON.parse(String(init?.body ?? '{}')) as { op?: string }
    if (body.op === 'guard.supervisor') return Response.json({ ok: true, value: null })
    if (body.op === 'guard.preflight') return Response.json({ ok: true, value: { ok: true, checks: [], elapsedMs: 1 } })
    assert.equal(body.op, 'carrier.models')
    return Response.json({ ok: true, value: CATALOG })
  }) as typeof fetch
}

async function render(props: HandoffCardFrameProps, ctx: ClientCtx = fakeCtx()) {
  const view = await mount(h(makeHandoffActionCard(ctx), props))
  mounted.push(view)
  return view
}

/** React 受控输入：走原生 value setter，再派发 input（React 的 onChange 监听它）。 */
async function fill(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const found = queryAll<HTMLButtonElement>(container, 'button').find(button => (button.textContent ?? '') === label)
  assert.ok(found !== undefined, `按钮不存在：${label}`)
  return found
}

const two = (value: number): string => String(value).padStart(2, '0')
/** 本地 `YYYY-MM-DD`（测试自己算，不借实现的格式化器）。 */
const localDate = (at: Date): string => `${String(at.getFullYear())}-${two(at.getMonth() + 1)}-${two(at.getDate())}`

/** 系统时区在该时刻的偏移，用平台 API 独立算（不重复实现的符号推导）。 */
function utcNameOf(at: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZoneName: 'longOffset' }).formatToParts(at)
    .find(item => item.type === 'timeZoneName')
  return (part?.value ?? 'GMT+00:00').replace('GMT', 'UTC')
}

/** 一个安全的未来时刻：两小时后、整分钟（不会在测试跑动中变成过去）。 */
function futureAt(): Date {
  const at = new Date(Date.now() + 2 * 60 * 60 * 1000)
  at.setSeconds(0, 0)
  return at
}

const scheduleDecision = (phase: string, data: Record<string, unknown>) => ({
  cardId: 'card-1',
  phase,
  data,
})

describe('card schedule — 确认态（R1 / R2 / R4）', () => {
  test('R1 默认「立即执行」；二选一在「预检并创建」上方；点下去只多发一个 mode', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    const body = text(view.container)
    assert.match(body, /立即执行/)
    assert.match(body, /仅一次定时执行/)
    assert.equal(queryAll(view.container, '[data-redline-handoff-schedule-fields]').length, 0, '立即执行不展开时间输入')

    const chooser = query(view.container, '[data-redline-handoff-schedule-mode]')
    const primary = buttonByText(view.container, '预检并创建')
    assert.ok((chooser.compareDocumentPosition(primary) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      '二选一必须排在主按钮上方')

    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="immediate"]').checked, true)
    assert.equal(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]').checked, false)

    await click(primary)
    assert.equal(calls[0]?.verb, 'launch')
    const payload = calls[0]?.payload ?? {}
    assert.equal(payload.mode, 'immediate')
    assert.equal('scheduledAt' in payload, false, '立即执行不带定时字段')
    assert.equal('label' in payload, false)
    assert.equal(payload.dangerFullAccess, HANDOFF_DANGER_FULL_ACCESS_DEFAULT, '今天的预检字段原样保留')
  })

  test('R2 选「仅一次定时执行」才展开日期 + 时间，时区只读显示系统时区与 UTC 偏移', async () => {
    stubCatalog()
    const view = await render(frameProps())
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    const fields = query(view.container, '[data-redline-handoff-schedule-fields]')
    const date = query<HTMLInputElement>(fields, '[data-redline-handoff-schedule-date]')
    const time = query<HTMLInputElement>(fields, '[data-redline-handoff-schedule-time]')
    assert.equal(date.type, 'date')
    assert.equal(time.type, 'time')
    assert.match(date.min, /^\d{4}-\d{2}-\d{2}$/, '日期输入带下限（过去不可选）')
    assert.match(date.max, /^\d{4}-\d{2}-\d{2}$/, '日期输入带上限（30 天）')
    const zone = text(query(fields, '[data-redline-handoff-schedule-zone]'))
    assert.ok(zone.includes(Intl.DateTimeFormat().resolvedOptions().timeZone), '只读显示系统时区：' + zone)
    assert.match(zone, /UTC[+-]\d{2}:\d{2}/, '只读显示 UTC 偏移：' + zone)
  })

  test('R2 定时点击发出 mode=once + UTC 瞬时 + 系统时区写法的 label，并保留原有预检字段', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    const at = futureAt()
    const date = localDate(at)
    const time = `${two(at.getHours())}:${two(at.getMinutes())}`
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), date)
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), time)

    const primary = buttonByText(view.container, '预检并排期')
    assert.equal(primary.disabled, false, '合法未来时刻必须可点')
    await click(primary)

    assert.equal(calls[0]?.verb, 'launch')
    const payload = calls[0]?.payload ?? {}
    assert.equal(payload.mode, 'once')
    assert.equal(typeof payload.scheduledAt, 'string')
    assert.equal(Date.parse(String(payload.scheduledAt)), at.getTime(), 'scheduledAt 是 UTC 瞬时')
    assert.match(String(payload.scheduledAt), /Z$/, 'UTC ISO 写法')
    assert.equal(payload.label, `${date} ${time}（${utcNameOf(at)}）`, 'label 由系统时区格式化')
    assert.equal(payload.useWorktree, false, '定时走同一套预检字段')
    assert.equal(payload.dangerFullAccess, HANDOFF_DANGER_FULL_ACCESS_DEFAULT)
  })

  test('R4 过去的时间：禁用主按钮并写明共享函数给的原因，点了也不发', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({}, calls))
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), '2020-01-01')
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '00:00')
    const primary = buttonByText(view.container, '预检并排期')
    assert.equal(primary.disabled, true)
    assert.match(text(view.container), /该时间已过去/, '过去的时间要说明原因')
    await click(primary)
    assert.equal(calls.length, 0, '禁用时不许发请求')
  })

  test('R4 超过 30 天：禁用并写明上限', async () => {
    stubCatalog()
    const view = await render(frameProps())
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    const far = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), localDate(far))
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '09:00')
    assert.equal(buttonByText(view.container, '预检并排期').disabled, true)
    assert.match(text(view.container), /30 天以内/)
  })

  test('R4 缺日期或缺时间：禁用并要求先选时间', async () => {
    stubCatalog()
    const view = await render(frameProps())
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    assert.equal(buttonByText(view.container, '预检并排期').disabled, true)
    assert.match(text(view.container), /请选择日期和时间/)
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), localDate(futureAt()))
    assert.equal(buttonByText(view.container, '预检并排期').disabled, true, '只有日期还不够')
  })

  test('两张卡并排时二选一的 radio 不串组（DOM name 带卡片前缀）', async () => {
    const Card = makeHandoffActionCard(fakeCtx())
    const view = await mount(h('div', null,
      h(Card, frameProps({ proposal: { ...frameProps().proposal, cardId: 'card-first' } })),
      h(Card, frameProps({ proposal: { ...frameProps().proposal, cardId: 'card-second' } })),
    ))
    mounted.push(view)
    const radios = queryAll<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-mode-option="once"]')
    assert.equal(radios.length, 2)
    assert.notEqual(radios[0].name, radios[1].name, '并排两张卡不能共用一个 radio 组')
    await click(radios[1])
    assert.equal(radios[0].checked, false, '点第二张卡不能选中第一张')
    assert.equal(radios[1].checked, true)
  })
})

describe('card schedule — 排期态与终态（R6 / R7 / R10 / R11 / R14）', () => {
  const SCHEDULED_AT = '2026-12-12T16:30:00.000Z'
  const SCHEDULED_LABEL = '2026-12-13 00:30（UTC+08:00）'

  /** R3 的句子由 Host 生成（`scheduleNoticeOf`）：客户端只原样上屏，不得自己拼。 */
  const SCHEDULED_NOTICE = `任务已改成定时启动，启动时间 · ${SCHEDULED_LABEL}`

  test('R3 notice 存在时原样渲染 Host 的句子，且不再渲染本地回退文案', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: scheduleDecision('scheduled', {
        scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL, notice: SCHEDULED_NOTICE,
      }),
    }))
    const line = query(view.container, '[data-redline-handoff-scheduled] [role="status"]')
    assert.equal(text(line), SCHEDULED_NOTICE, '主行必须是 Host 给的那句话原文')
    // 视觉强调：这一行必须带自己的类与钩子，CSS 才有地方只作用在它身上。
    assert.equal(line.getAttribute('data-redline-handoff-schedule-status'), '1', '状态行有强调钩子')
    assert.match(String(line.className), /redline-handoff-schedule-status/, '状态行带强调类')
    assert.equal(text(view.container).includes('⏱ 已排期'), false, '有 notice 时不许再渲染本地回退文案')
    assert.match(text(view.container), /到点自动启动/, '小字提示不变')
    assert.ok(buttonByText(view.container, '取消排期') !== undefined)
  })

  test('R3 notice 缺失时回退到本地「⏱ 已排期 · label」', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: scheduleDecision('scheduled', { scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL }),
    }))
    const line = query(view.container, '[data-redline-handoff-scheduled] [role="status"]')
    assert.equal(text(line), `⏱ 已排期 · ${SCHEDULED_LABEL}`, '没有 notice 才用回退文案')
  })

  test('R6 排期态只给「取消排期」：显示 ⏱ 已排期 · label 与「不补跑」小字，没有任何创建按钮', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({
      decision: scheduleDecision('scheduled', { scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL }),
    }, calls))
    const body = text(view.container)
    assert.ok(body.includes(`⏱ 已排期 · ${SCHEDULED_LABEL}`), '排期状态行：' + body)
    assert.match(body, /到点自动启动/)
    assert.match(body, /不补跑/)
    assert.equal(body.includes('预检并创建'), false, '排期中不许出现创建入口')
    assert.equal(body.includes('预检并排期'), false, '排期中不许出现排期入口')
    assert.equal(body.includes('立即执行'), false)
    assert.equal(queryAll(view.container, '[data-redline-handoff-picker]').length, 0, '排期中控件收起')
    assert.equal(queryAll(view.container, '[data-redline-handoff-schedule-mode-option]').length, 0)

    await click(buttonByText(view.container, '取消排期'))
    assert.equal(calls[0]?.verb, 'cancel-schedule')
    assert.equal(calls[0]?.payload, undefined, '取消不带载荷')
  })

  test('R7 已取消是只读终态：指回这张卡之前的那轮对话重新生成，没有任何动作', async () => {
    stubCatalog()
    const view = await render(frameProps({
      decision: scheduleDecision('cancelled', { scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL }),
    }))
    const body = text(view.container)
    assert.ok(body.includes('要重新创建，请回到这张卡之前的那轮对话，点击「在新对话中分支」再生成一次卡片'), body)
    assert.equal(body.includes('预检并创建'), false)
    assert.equal(body.includes('预检并排期'), false)
    assert.equal(body.includes('立即执行'), false)
    assert.equal(body.includes('取消排期'), false)
    assert.equal(queryAll(view.container, 'button').length, 0, '只读态不提供任何按钮')
  })

  test('R10 已错过：写原因 + 「立即执行」，点击发 mode=immediate 且不带定时字段', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({
      decision: scheduleDecision('missed', {
        scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL, error: '宿主要在 12-13 00:30 运行才会触发',
      }),
    }, calls))
    const body = text(view.container)
    assert.match(body, /已错过/)
    assert.ok(body.includes('宿主要在 12-13 00:30 运行才会触发'), '原因必须来自 decision.data：' + body)
    assert.equal(body.includes('预检并创建'), false)
    assert.equal(body.includes('预检并排期'), false)
    await click(buttonByText(view.container, '立即执行'))
    assert.equal(calls[0]?.verb, 'launch')
    assert.equal(calls[0]?.payload?.mode, 'immediate')
    assert.equal('scheduledAt' in (calls[0]?.payload ?? {}), false)
  })

  test('R11 启动失败：原因来自 decision.data.error，且只给「立即执行」', async () => {
    stubCatalog()
    const calls: ActCall[] = []
    const view = await render(frameProps({
      decision: scheduleDecision('launch-failed', {
        scheduleId: 'sched-1', scheduledAt: SCHEDULED_AT, label: SCHEDULED_LABEL, error: '首条消息发送超时',
      }),
    }, calls))
    const body = text(view.container)
    assert.match(body, /启动失败/)
    assert.ok(body.includes('首条消息发送超时'), body)
    assert.equal(body.includes('预检并创建'), false)
    assert.equal(body.includes('预检并排期'), false)
    await click(buttonByText(view.container, '立即执行'))
    assert.equal(calls[0]?.payload?.mode, 'immediate')
  })

  test('R14 定时到点创建的卡：✔ 已启动 + 打开会话，不再有创建按钮', async () => {
    stubCatalog()
    const opened: string[] = []
    const view = await render(frameProps({
      decision: scheduleDecision('launched', {
        sessionId: 'session-anchor-abc', runId: '20261213-demo', scheduleId: 'sched-1',
      }),
    }), fakeCtx(opened))
    const body = text(view.container)
    assert.match(body, /✔ 已启动/, '排期到点创建的卡才显示已启动')
    assert.match(body, /督导会话已创建/)
    assert.equal(body.includes('预检并创建'), false)
    assert.equal(body.includes('预检并排期'), false)
    assert.equal(body.includes('立即执行'), false)
    await click(buttonByText(view.container, '打开督导会话'))
    assert.deepEqual(opened, ['session-anchor-abc'])
  })

  test('R14 立即创建的卡不显示「✔ 已启动」（没有排期证据就不是 R14）', async () => {
    stubCatalog()
    const opened: string[] = []
    const view = await render(frameProps({
      decision: scheduleDecision('launched', { sessionId: 'session-anchor-abc', runId: '20261213-demo' }),
    }), fakeCtx(opened))
    const body = text(view.container)
    assert.equal(queryAll(view.container, '[data-redline-handoff-launched]').length, 0, '立即创建的卡保持原观感')
    assert.equal(body.includes('✔ 已启动'), false, '没有排期证据就不许声称「已启动」')
    assert.match(body, /督导会话已创建/, '原有的已创建回执不变')
    await click(buttonByText(view.container, '打开督导会话'))
    assert.deepEqual(opened, ['session-anchor-abc'])
  })
})

describe('card schedule — 文案与换算', () => {
  test('排期文案 zh/en 成对存在，且不留原始 key', () => {
    const keys = Object.keys(DICT_ZH).filter(key => key.startsWith('handoff.schedule.'))
    assert.ok(keys.length >= 10, '排期文案家族至少 10 个键：' + String(keys.length))
    for (const key of keys) {
      assert.equal(typeof DICT_EN[key], 'string', `en 缺句子：${key}`)
      assert.notEqual(DICT_ZH[key], key, `zh 缺句子：${key}`)
      assert.notEqual(DICT_EN[key], key, `en 缺句子：${key}`)
      assert.equal((DICT_ZH[key] ?? '').length > 0 && (DICT_EN[key] ?? '').length > 0, true, `${key} 不许空文案`)
    }
  })

  test('本地墙钟换算拒绝滚动的日期（2 月 31 日不是 3 月 3 日）', async () => {
    const view = await render(frameProps())
    await click(query(view.container, '[data-redline-handoff-schedule-mode-option="once"]'))
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-date]'), '2026-02-31')
    await fill(query<HTMLInputElement>(view.container, '[data-redline-handoff-schedule-time]'), '10:00')
    assert.equal(buttonByText(view.container, '预检并排期').disabled, true, '滚动出来的日期不是人给的那个时刻')
    assert.equal(text(view.container).includes('UTC'), true)
  })
})

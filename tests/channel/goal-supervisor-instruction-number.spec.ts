/**
 * 督导指令编号（N1–N6）：新指令作废旧指令，而且这件事在消息里看得见。
 *
 * 判定表（行为格）：
 *   N1 第一次导航                → 消息以「【第 1 条指令 · 取代之前所有】」开头
 *   N2 第二次导航                → 第 2 条；正文点名「第 1 条已被取代」；旧事件文本不变
 *   N3 同一 turn 连发两条通知     → 编号连续（1、2），无重复无跳号
 *   N4 重启后（新实例读同一台账） → 下一次编号 = 磁盘上的指令数 + 1
 *   N5 没有 navigation 事件的老台账 → 第一条仍是 1，不报错
 *   N6 任何一条编号消息           → 不含「stall / 原地打转 / unknown」等内部词
 *
 * 这些用例都走真实的 attachSupervisor + GuardStore，不测某个内部小函数：
 * 编号必须由「注入的那一刻」决定，否则同一回合里的两条消息可能拿到同一个号。
 */
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { attachSupervisor, forgetSessionAttachments } from '../../src/host/goal-supervisor/attach'
import type { AttachedSupervisor } from '../../src/host/goal-supervisor/attach'
import { stopCopyProblemsOf } from '../../src/host/goal-supervisor/runtime-copy'

const SESSIONS = ['instr-n1', 'instr-n2', 'instr-n3', 'instr-n4', 'instr-n4b', 'instr-n5', 'instr-n6']
const roots: string[] = []

/** 删除临时根目录时容忍异步落盘：与 attach 测试同一条理由。 */
async function removeRoot(root: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 5) throw error
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
}

afterEach(async () => {
  for (const sessionId of SESSIONS) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(removeRoot))
})

interface InstructionRun {
  readonly cwd: string
  readonly runId: string
  readonly root: string
}

/** 两条任务：T1 通过后切到 T2；T2 的探针文件不写就打回。 */
async function twoTaskRun(): Promise<InstructionRun> {
  const cwd = await mkdtemp(join(tmpdir(), 'guard-instr-'))
  roots.push(cwd)
  const run = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
    probes: [
      { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
      { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
    ],
  })
  return { cwd, runId: run.runId, root: run.root }
}

/** 只收文本块，模拟宿主的 `agent.inject`。 */
interface InjectedMessage { readonly content?: readonly { readonly text?: string }[] }

function collectInto(injected: string[]) {
  return (message: InjectedMessage): void => {
    for (const block of message.content ?? []) {
      if (typeof block.text === 'string') injected.push(block.text)
    }
  }
}

interface MountedRun extends InstructionRun {
  readonly injected: string[]
  readonly attached: AttachedSupervisor
}

async function mountRun(sessionId: string, run: InstructionRun, injected: string[] = []): Promise<MountedRun> {
  const attached = await attachSupervisor({
    ctx: { get: () => undefined } as never,
    agentCtx: { get: () => undefined, on() { return () => undefined } } as never,
    agent: { id: sessionId, inject: collectInto(injected) } as never,
    runId: run.runId,
    cwd: run.cwd,
  })
  return { ...run, injected, attached }
}

interface NotificationRun extends MountedRun {
  /** 宿主 `session/event` 的投递口。 */
  readonly fire: (event: unknown) => void
}

/** 同时接上 `session/event`：扩域审批的通知就从这条事件里来。 */
async function mountWithEvents(sessionId: string, run: InstructionRun): Promise<NotificationRun> {
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const record = (name: string, handler: (...args: unknown[]) => unknown): (() => void) => {
    handlers[name] = [...(handlers[name] ?? []), handler]
    return () => undefined
  }
  const injected: string[] = []
  const attached = await attachSupervisor({
    ctx: { get: () => undefined, on: record } as never,
    agentCtx: { get: () => undefined, on: record } as never,
    agent: { id: sessionId, inject: collectInto(injected) } as never,
    runId: run.runId,
    cwd: run.cwd,
  })
  return {
    ...run,
    injected,
    attached,
    fire: (event: unknown) => {
      for (const handler of handlers['session/event'] ?? []) void handler(undefined, event)
    },
  }
}

/** 写两份申请：一份缺字段（要报「没读懂」），一份合法（会被自动批准）。 */
async function writeScopeNotices(run: InstructionRun): Promise<void> {
  const requests = join(run.root, 'requests')
  await mkdir(requests, { recursive: true })
  await writeFile(join(requests, 'T1-bad.json'), '{"version":1,"status":"pending","taskId":"T1","id":"bad"}\n', 'utf8')
  await writeFile(join(requests, 'T1-ok.json'), `${JSON.stringify({
    version: 1, status: 'pending', taskId: 'T1', id: 'ok-1', addedPaths: ['src/b.ts'],
  })}\n`, 'utf8')
}

/** 按真实宿主的顺序投递一次「写了申请文件」的调用。 */
function fireScopeWrite(run: InstructionRun, fire: (event: unknown) => void, file: string): void {
  const callId = `call-${file}`
  fire({
    type: 'tool/call',
    data: {
      callId,
      name: 'write',
      arguments: JSON.stringify({ file_path: join(run.root, 'requests', file) }),
    },
  })
  fire({ type: 'tool/result', data: { callId, message: { toolCallId: callId } } })
}

const POLL_BUDGET_MS = 4_000

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = POLL_BUDGET_MS): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for: ${what}`)
}

interface NavEvent {
  readonly type?: string
  readonly seq?: number
  readonly reason?: string
  readonly message?: string
}

async function navEvents(root: string): Promise<NavEvent[]> {
  let raw = ''
  try {
    raw = await readFile(join(root, 'state.jsonl'), 'utf8')
  } catch {
    return []
  }
  return raw.split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as NavEvent)
    .filter(event => event.type === 'navigation.appended')
}

async function waitForNavs(root: string, count: number): Promise<NavEvent[]> {
  await until(async () => (await navEvents(root)).length >= count, `${String(count)} navigation events on disk`)
  return await navEvents(root)
}

/** 一条编号消息必须满足的三件事：开头编号、人话取代、没有内部词。 */
function assertNumbered(text: string, seq: number): void {
  assert.ok(text.startsWith(`【第 ${seq} 条指令 · 取代之前所有】`), `第 ${String(seq)} 条的编号头不对：${text}`)
  assert.deepEqual(stopCopyProblemsOf(text), [], `内部词泄漏进编号消息：${text}`)
  if (seq === 2) assert.match(text, /此前第 1 条已被取代/)
  if (seq > 2) assert.match(text, new RegExp(`此前第 1 至第 ${String(seq - 1)} 条已被取代`))
}

describe('督导指令编号（N1–N6）', () => {
  test('N1 第一次导航以「第 1 条指令 · 取代之前所有」开头', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    await writeFile(join(run.cwd, 'b.ts'), 'b')
    const mounted = await mountRun('instr-n1', run)
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 1, '一次任务切换只导航一次')
    assertNumbered(mounted.injected[0] ?? '', 1)
    assert.match(mounted.injected[0] ?? '', /【督导导航 · 任务切换】/)
    const navs = await waitForNavs(run.root, 1)
    assert.equal(navs[0]?.seq, 1, '台账记录的编号与注入的一致')
    assert.equal(navs[0]?.message, mounted.injected[0], '台账记录的是逐字注入的那条消息')
  })

  test('N2 第二次导航点名第 1 条已被取代，且旧消息文本不变', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    const mounted = await mountRun('instr-n2', run)
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 1)
    const first = mounted.injected[0] ?? ''
    assertNumbered(first, 1)

    // T2 的探针文件始终不存在：下一次审计打回，于是有第二条导航。
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 2, '一次打回只导航一次')
    assertNumbered(mounted.injected[1] ?? '', 2)
    assert.match(mounted.injected[1] ?? '', /此前第 1 条已被取代/)
    assert.equal(mounted.injected[0], first, '旧消息不被改写')

    const navs = await waitForNavs(run.root, 2)
    assert.deepEqual(navs.map(event => event.seq), [1, 2], '两条指令各占一个号')
    assert.equal(navs[0]?.message, first, '磁盘上的第 1 条仍是原来那段字节')
    assert.notEqual(navs[0]?.message, navs[1]?.message, '第 2 条不是第 1 条的副本')
  })

  test('N3 同一回合连发两条通知：编号连续、不重不跳', async () => {
    const run = await twoTaskRun()
    await writeScopeNotices(run)
    const mounted = await mountWithEvents('instr-n3', run)

    fireScopeWrite(run, mounted.fire, 'T1-ok.json')
    await until(() => mounted.injected.length >= 2, '两条扩域通知')

    assertNumbered(mounted.injected[0] ?? '', 1)
    assertNumbered(mounted.injected[1] ?? '', 2)
    assert.match(mounted.injected[0] ?? '', /扩域申请没读懂/, '第 1 条是没读懂的那条')
    assert.match(mounted.injected[1] ?? '', /扩域已批准/, '第 2 条是批准的那条')
    assert.notEqual(mounted.injected[0], mounted.injected[1])

    const navs = await waitForNavs(run.root, 2)
    assert.deepEqual(navs.map(event => event.seq), [1, 2])
    assert.deepEqual(navs.map(event => event.reason), ['notice', 'notice'], '通知也落盘，重启才接得上号')
  })

  test('N4 重启后接着磁盘上的编号 +1（新实例读同一份 state.jsonl）', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    const before = await mountRun('instr-n4', run)
    await before.attached.handler()
    assert.equal(before.injected.length, 1)
    assertNumbered(before.injected[0] ?? '', 1)
    await waitForNavs(run.root, 1)

    // 模拟宿主重启：旧附件销毁，进程内不再有任何计数；新实例只能从磁盘读。
    forgetSessionAttachments('instr-n4')
    const injected: string[] = []
    const after = await mountRun('instr-n4', run, injected)
    await after.attached.handler()

    assert.equal(injected.length, 1)
    assertNumbered(injected[0] ?? '', 2)
    assert.match(injected[0] ?? '', /此前第 1 条已被取代/)
    const navs = await waitForNavs(run.root, 2)
    assert.deepEqual(navs.map(event => event.seq), [1, 2])
  })

  test('N4b 老台账的导航事件没有 seq 时，编号仍按事件条数续（不是按最大 seq）', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    // 旧版本写下的两条导航事件：只追加过、没有 seq 字段。
    const legacy = { type: 'navigation.appended', at: 1_700_000_000_000, reason: 'switch', message: '旧的导航消息（没有编号）' }
    await appendFile(
      join(run.root, 'state.jsonl'),
      `${JSON.stringify(legacy)}\n${JSON.stringify({ ...legacy, at: legacy.at + 1 })}\n`,
      'utf8',
    )
    const mounted = await mountRun('instr-n4b', run)
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 1)
    // 磁盘上已有 2 条指令事件 → 本条是第 3 条；若按「最大 seq」读会退回第 1 条。
    assertNumbered(mounted.injected[0] ?? '', 3)
    const navs = await waitForNavs(run.root, 3)
    assert.deepEqual(navs.map(event => event.seq), [undefined, undefined, 3])
  })

  test('N5 没有 navigation 事件的老台账：第一条仍是 1，不报错', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    await writeFile(join(run.cwd, 'b.ts'), 'b')
    // 老台账可能连这份审计流水都没有：读不到 = 0 条，不是异常。
    await rm(join(run.root, 'state.jsonl'), { force: true })
    const mounted = await mountRun('instr-n5', run)
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 1)
    assertNumbered(mounted.injected[0] ?? '', 1)
    const navs = await waitForNavs(run.root, 1)
    assert.equal(navs[0]?.seq, 1)
  })

  test('N6 任何一条编号消息都不含内部词（同一张词表：stall / 原地打转 / unknown）', async () => {
    const run = await twoTaskRun()
    await writeFile(join(run.cwd, 'a.ts'), 'a')
    await writeScopeNotices(run)
    const mounted = await mountWithEvents('instr-n6', run)

    fireScopeWrite(run, mounted.fire, 'T1-ok.json')
    await until(() => mounted.injected.length >= 2, '两条扩域通知')
    // 通知之后接着一次任务切换：三种消息共用同一条编号序列。
    await mounted.attached.handler()
    assert.equal(mounted.injected.length, 3, '两条通知 + 一条任务切换导航')

    for (const [index, text] of mounted.injected.entries()) {
      assertNumbered(text, index + 1)
    }
    assert.deepEqual(mounted.injected.flatMap(text => stopCopyProblemsOf(text)), [])
    const navs = await waitForNavs(run.root, 3)
    assert.deepEqual(navs.map(event => event.seq), [1, 2, 3])
  })
})

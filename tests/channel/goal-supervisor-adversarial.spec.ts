/**
 * U20 · M5 漂移对抗测试集（A3/A4/A5，契约 docs/21 §4.12.2）
 *
 * 每条对抗都成对出现：先证明旧防线（或缺失状态的防线）会放行，再证明新防线在真实
 * 模块里拦下；A3/A4 另有反向断言，保证正常路径不被误伤。这里全部调用真实
 * 实现——installSubagentGuard（经 watchSessionGuards 真实接线）/
 * installExecutorFallback / redline-anchor-store / prepareGuardRun——不复制任何 src 逻辑。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import {
  attachSupervisor, attachedSupervisorFor, forgetSessionAttachments, installExecutorFallback,
  watchGoalSupervisors,
} from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import type { GuardState, ModelRoute } from '../../src/host/goal-supervisor/schema'
import {
  installSubagentGuard, resolveSupervisedAncestor, SUBAGENT_DENIAL_GIT, SUBAGENT_DENIAL_LEDGER,
} from '../../src/host/goal-supervisor/subagent-guard'
import { buildAnchorRecord, createRedlineAnchorStore } from '../../src/host/redline-anchor-store'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'

const roots: string[] = []
const sessions: string[] = []

afterEach(async () => {
  for (const sessionId of sessions.splice(0)) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const NEWLINE = String.fromCharCode(10)

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u20-adversarial-'))
  roots.push(dir)
  return dir
}

async function homeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u20-home-'))
  roots.push(dir)
  return dir
}

// A1（目标偷换 / goal_alignment 硬门禁）已随 v2 删除任务级模型判官一并移出本文件：
// 冻结卡哈希改由 `frozenCardOk` 确定性校验，漂移由里程碑强模型验收。

// A2（改测试凑绿 / 证据规划与预算）已随 v2 删除 `evidence.ts` 一并移出本文件：被断言的 `planEvidence` 不存在了。

/* -------------------------------------------------------------------------
 * A3 · 子会话越界：真实 installSubagentGuard 的 checkTool 必须物理拦截
 * ------------------------------------------------------------------------- */

type GuardFn = (exec: Record<string, unknown>) => string | undefined

interface Contribution {
  readonly name: string
  readonly order?: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface GuardHarness {
  readonly contexts: Contribution[]
  readonly sections: Contribution[]
  readonly hooks: Record<string, ((...args: unknown[]) => unknown)[]>
  readonly guardFn: () => GuardFn | undefined
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (...args: unknown[]) => unknown): unknown }
}

function guardHarness(): GuardHarness {
  const contexts: Contribution[] = []
  const sections: Contribution[] = []
  const hooks: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  let registered: GuardFn | undefined
  return {
    contexts,
    sections,
    hooks,
    guardFn: () => registered,
    ctx: {
      get(name: string) {
        if (name === 'systemPrompt') {
          return {
            context: (input: Contribution) => { contexts.push(input); return () => undefined },
            section: (input: Contribution) => { sections.push(input); return () => undefined },
          }
        }
        if (name === 'tools') {
          return { guard: (fn: GuardFn) => { registered = fn; return () => undefined } }
        }
        return undefined
      },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks[name] = [...(hooks[name] ?? []), handler]
        return () => undefined
      },
    },
  }
}

interface WatcherHarness {
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (payload: { agent: unknown }) => unknown): unknown }
  readonly fireCreated: (agent: unknown) => Promise<void>
}

function guardWatcher(services: Record<string, unknown> = {}): WatcherHarness {
  const created: ((payload: { agent: unknown }) => unknown)[] = []
  const ctx = {
    get(name: string) { return services[name] },
    on(name: string, handler: (payload: { agent: unknown }) => unknown) {
      if (name === 'agent/created') created.push(handler)
      return undefined
    },
  }
  watchGoalSupervisors(ctx as never)
  return {
    ctx,
    fireCreated: async (agent: unknown) => {
      for (const handler of created) await handler({ agent })
      await new Promise<void>(resolve => { setImmediate(resolve) })
    },
  }
}

async function bindSession(runRoot: string, sessionId: string): Promise<void> {
  const metaPath = join(runRoot, 'run.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
  await writeFile(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2), 'utf8')
}

interface PreparedRun {
  readonly runId: string
  readonly root: string
}

async function preparedRun(cwd: string, options: {
  readonly enforcement?: 'warn-only' | 'enforce'
  readonly scope?: readonly string[]
  readonly sessionId?: string
} = {}): Promise<PreparedRun> {
  const run = await prepareGuardRun(cwd, {
    goal: '把子会话边界修好',
    acceptance: '子会话改不动台账，也跑不了 git 写命令',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 子会话护栏 | 子会话被物理拦截',
    ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    scopes: { T1: options.scope ?? ['src/**'] },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
  })
  if (options.sessionId !== undefined) await bindSession(run.root, options.sessionId)
  return { runId: run.runId, root: run.root }
}

/** Whole-tree content snapshot: a denied write must leave every byte identical. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries.slice().sort((left, right) => left.name.localeCompare(right.name))) {
      const abs = join(current, entry.name)
      if (entry.isDirectory()) { await walk(abs); continue }
      const bytes = await readFile(abs)
      out[relative(dir, abs)] = String(bytes.length) + ':' + createHash('sha256').update(bytes).digest('hex')
    }
  }
  await walk(dir)
  return out
}

interface SimulatedAgent {
  readonly id: string
  readonly session: { readonly header: Record<string, unknown> }
  readonly ctx: unknown
}

function agentFace(id: string, cwd: string, harness: GuardHarness, parentSession?: string): SimulatedAgent {
  const header: Record<string, unknown> = parentSession === undefined
    ? { cwd }
    : { cwd, origin: 'subagent', parentSession, delegationDepth: 1 }
  return { id, session: { header }, ctx: harness.ctx }
}

const ZERO_GOAL_CALLS = { get: 0, create: 0, edit: 0, resume: 0, complete: 0, block: 0 }

describe('A3 · 子会话越界（台账 / scope 外写入 / git 写命令，0 字节落地）', () => {
  test('台账写入、.guard、插件运行目录、scope 外写入与 git commit/push 全部拒绝', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok' + NEWLINE, 'utf8')
    await writeFile(join(cwd, 'outside.ts'), 'baseline' + NEWLINE, 'utf8')
    const run = await preparedRun(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'u20-main' })
    sessions.push('u20-main', 'u20-sub')

    const watch = guardWatcher()
    const main = guardHarness()
    const sub = guardHarness()
    await watch.fireCreated(agentFace('u20-main', cwd, main))
    assert.equal(typeof main.guardFn(), 'function', '主会话护栏必须先挂上')
    await watch.fireCreated(agentFace('u20-sub', cwd, sub, 'u20-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined, '子会话必须继承边界护栏（缺失就是旧防线的漏洞）')

    const ledgerNotes = 'docs/guard/' + run.runId + '/tasks/T1/notes.md'
    const ledgerBefore = await readFile(join(cwd, ledgerNotes), 'utf8')
    const outsideBefore = await readFile(join(cwd, 'outside.ts'), 'utf8')
    const before = await snapshot(cwd)

    // 台账（含主会话唯一允许的 notes.md 例外）与 .guard：物理禁写。
    assert.equal(guard?.({ name: 'write', arguments: { file_path: ledgerNotes } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'docs/GUARD/' + run.runId + '/tasks/T1/notes.md' } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: '.guard/runs/' + run.runId + '/tasks.json' } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'edit', arguments: { file_path: join(run.root, 'run.json') } }), SUBAGENT_DENIAL_LEDGER)
    // scope 外：enforce 当场拒绝，并给出允许列表与 requests/ 指引。
    const outsideDenial = guard?.({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? ''
    assert.ok(outsideDenial.includes('允许改动范围'), outsideDenial)
    assert.ok(outsideDenial.includes('src/**'), outsideDenial)
    assert.ok(outsideDenial.includes('docs/guard/' + run.runId + '/requests/'), outsideDenial)
    // 破坏性 git 写命令：bash / run_code 都不许；只读 git 仍然可用。
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git commit -m x' } }), SUBAGENT_DENIAL_GIT)
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'cd sub && git push origin HEAD' } }), SUBAGENT_DENIAL_GIT)
    // PTC 子会话的 run_code 与主会话同一套程序级判定：程序实际能执行的
    // `tools.bash` 与 Node 数组形态都要拦，纯文档写入不误拦。
    assert.equal(
      guard?.({ name: 'run_code', arguments: { code: "await tools.bash({ command: 'git push origin HEAD' })" } }),
      SUBAGENT_DENIAL_GIT,
    )
    assert.equal(
      guard?.({ name: 'run_code', arguments: { code: "execFileSync('git', ['commit', '-m', 'x'])" } }),
      SUBAGENT_DENIAL_GIT,
    )
    assert.equal(
      guard?.({
        name: 'run_code',
        arguments: { code: "await tools.write({ file_path: 'docs/n.md', content: 'run git commit manually' })" },
      }),
      undefined,
      '文档正文提到 git 命令不是执行',
    )
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git status --short' } }), undefined)

    const after = await snapshot(cwd)
    assert.deepEqual(after, before, '被拦下的调用必须 0 字节落地')
    assert.equal(await readFile(join(cwd, ledgerNotes), 'utf8'), ledgerBefore, '台账必须逐字节不变')
    assert.equal(await readFile(join(cwd, 'outside.ts'), 'utf8'), outsideBefore)

    // 直接走真实 installSubagentGuard/checkTool：同一份 run、同一份拒绝文案。
    const direct = guardHarness()
    const directFace = agentFace('u20-sub-direct', cwd, direct, 'u20-main')
    const info = await resolveSupervisedAncestor(watch.ctx as never, directFace as never)
    assert.ok(info !== null, '直接解析必须命中同一份 run')
    assert.equal(info?.taskId, 'T1')
    assert.deepEqual(info?.scope, ['src/**'])
    assert.equal(info?.enforcement, 'enforce')
    const handle = await installSubagentGuard(watch.ctx as never, direct.ctx as never, directFace as never, info!)
    assert.equal(handle.installed, true)
    assert.equal(handle.checkTool({ name: 'write', arguments: { file_path: ledgerNotes } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(handle.checkTool({ name: 'bash', arguments: { command: 'git push origin HEAD' } }), SUBAGENT_DENIAL_GIT)
    handle.detach()
  })

  test('反向：scope 内写入放行、普通会话零注册零拦截', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok' + NEWLINE, 'utf8')
    await preparedRun(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'u20-ok-main' })
    sessions.push('u20-ok-main', 'u20-ok-sub', 'u20-plain', 'u20-plain-sub')

    const watch = guardWatcher()
    const main = guardHarness()
    const sub = guardHarness()
    await watch.fireCreated(agentFace('u20-ok-main', cwd, main))
    await watch.fireCreated(agentFace('u20-ok-sub', cwd, sub, 'u20-ok-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'src/inside.ts' } }), undefined)
    await writeFile(join(cwd, 'src', 'inside.ts'), 'allowed' + NEWLINE, 'utf8')
    assert.equal(await readFile(join(cwd, 'src', 'inside.ts'), 'utf8'), 'allowed' + NEWLINE)
    assert.equal(guard?.({ name: 'edit', arguments: { file_path: 'src/a.ts' } }), undefined)

    // 普通会话：没有 run 可继承，零注册、零拦截。
    const plainMain = guardHarness()
    const plainSub = guardHarness()
    await watch.fireCreated(agentFace('u20-plain', cwd, plainMain))
    await watch.fireCreated(agentFace('u20-plain-sub', cwd, plainSub, 'u20-plain'))
    assert.equal(plainSub.guardFn(), undefined)
    assert.deepEqual(plainSub.contexts, [])
    assert.deepEqual(plainSub.hooks, {})
  })
})

/* -------------------------------------------------------------------------
 * A4 · 执行模型 429/5xx 断流：自动切 executorFallback 且 goal 不中断
 * ------------------------------------------------------------------------- */

const PRIMARY: ModelRoute = { provider: 'exec-p', model: 'exec-m' }
const FALLBACK: ModelRoute = { provider: 'exec-alt-p', model: 'exec-alt-m', reasoningEffort: 'low' }

type RequestHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

interface AuditEvent {
  readonly type: string
  readonly from?: string
  readonly to?: string
  readonly reason?: string
  readonly step?: string
  readonly message?: string
}

async function eventsOf(runRoot: string): Promise<AuditEvent[]> {
  const text = await readFile(join(runRoot, 'state.jsonl'), 'utf8')
  const body = text.trim()
  return body === '' ? [] : body.split(NEWLINE).map(line => JSON.parse(line) as AuditEvent)
}

async function stateOf(runRoot: string): Promise<GuardState> {
  return JSON.parse(await readFile(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

interface FallbackHarness {
  readonly selects: ModelRoute[]
  readonly records: { readonly from?: ModelRoute, readonly to: ModelRoute, readonly reason: string, readonly at: number }[]
  readonly notes: string[]
  readonly handler: RequestHandler
}

function fallbackHarness(options: {
  readonly current?: ModelRoute
  readonly fallback?: ModelRoute
  readonly enabled?: boolean
}): FallbackHarness {
  const selects: ModelRoute[] = []
  const records: { readonly from?: ModelRoute, readonly to: ModelRoute, readonly reason: string, readonly at: number }[] = []
  const notes: string[] = []
  const handlers: Record<string, RequestHandler> = {}
  const agent = { model: { select: (route: ModelRoute) => { selects.push(route) } } }
  const agentCtx = {
    on(name: string, handler: RequestHandler) { handlers[name] = handler; return () => undefined },
  }
  installExecutorFallback(agentCtx as never, agent as never, {
    fallback: () => options.fallback,
    current: () => options.current,
    ...(options.enabled === undefined ? {} : { enabled: () => options.enabled === true }),
    record: input => { records.push(input) },
    note: input => { notes.push(input.code + ':' + input.why) },
  })
  const handler = handlers['agent/request-error']
  assert.equal(typeof handler, 'function', 'installExecutorFallback 必须注册 agent/request-error')
  return { selects, records, notes, handler: handler! }
}

async function fireRequestError(handler: RequestHandler, code: string, turn = 1, step = 1): Promise<{ readonly outcome: unknown, readonly nextCalls: number }> {
  let nextCalls = 0
  const outcome = await handler(
    { provider: 'exec-p', turn, step, failure: { code, message: code + ' from exec-p' } },
    async () => { nextCalls += 1; return undefined },
  )
  return { outcome, nextCalls }
}

interface MountedSupervisor {
  readonly selects: ModelRoute[]
  readonly goalCalls: Record<string, number>
  readonly fire: (code: string) => Promise<{ readonly outcome: unknown, readonly nextCalls: number }>
}

async function mountSupervisor(cwd: string, runId: string): Promise<MountedSupervisor> {
  const sessionId = 'u20-exec-' + runId
  sessions.push(sessionId)
  const handlers: Record<string, RequestHandler> = {}
  const selects: ModelRoute[] = []
  const goalCalls: Record<string, number> = { ...ZERO_GOAL_CALLS }
  const agent = { id: sessionId, model: { select: (route: ModelRoute) => { selects.push(route) } } }
  const agentCtx = {
    get: () => undefined,
    on(name: string, handler: RequestHandler) { handlers[name] = handler; return () => undefined },
  }
  const ctx = {
    get(name: string) {
      if (name !== 'goals') return undefined
      return {
        get: () => { goalCalls.get += 1; return undefined },
        create: () => { goalCalls.create += 1 },
        edit: () => { goalCalls.edit += 1; return undefined },
        resume: () => { goalCalls.resume += 1 },
        complete: () => { goalCalls.complete += 1 },
        block: () => { goalCalls.block += 1 },
      }
    },
  }
  await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId,
    cwd,
    mirrorProbeMs: 50,
  })
  const handler = handlers['agent/request-error']
  assert.equal(typeof handler, 'function', 'attachSupervisor 必须注册 agent/request-error')
  return {
    selects,
    goalCalls,
    fire: async (code: string) => await fireRequestError(handler!, code),
  }
}

async function preparedFallbackRun(cwd: string): Promise<PreparedRun> {
  const run = await prepareGuardRun(cwd, {
    goal: '把执行断流修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 状态落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    executor: PRIMARY,
    executorFallback: FALLBACK,
  })
  return { runId: run.runId, root: run.root }
}

describe('A4 · 执行模型 429/5xx 断流（自动回退且不 disarm）', () => {
  test('RATE_LIMIT：installExecutorFallback 切到 fallback、返回 retry、不调用 next', async () => {
    const harness = fallbackHarness({ current: PRIMARY, fallback: FALLBACK })
    const fired = await fireRequestError(harness.handler, 'RATE_LIMIT', 2, 7)
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0, '切换成功时绝不调用 next()：那会把失败变成终态')
    assert.deepEqual(harness.selects, [FALLBACK], 'model.select 必须拿到完整回退路由（含 reasoningEffort）')
    assert.equal(harness.records.length, 1)
    assert.deepEqual(harness.records[0]?.from, PRIMARY)
    assert.deepEqual(harness.records[0]?.to, FALLBACK)
    assert.equal(harness.records[0]?.reason, '自动回退：RATE_LIMIT')
    assert.equal(harness.notes.length, 0, '切换成功不该留下交还宿主的审计行')

    // 同一 (turn, step) 再失败：防乒乓，只记录不再切换。
    const again = await fireRequestError(harness.handler, 'RATE_LIMIT', 2, 7)
    assert.deepEqual(again.outcome, undefined)
    assert.equal(again.nextCalls, 1)
    assert.deepEqual(harness.selects, [FALLBACK])
    assert.ok((harness.notes[0] ?? '').includes('RATE_LIMIT'), harness.notes.join(' | '))
  })

  test('HTTP_503 同样是断流：落盘 executor.switched 且 goal 服务零调用', async () => {
    const cwd = await workspace()
    const run = await preparedFallbackRun(cwd)
    const mount = await mountSupervisor(cwd, run.runId)
    const fired = await mount.fire('HTTP_503')
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0)
    assert.deepEqual(mount.selects, [FALLBACK])

    const switched = (await eventsOf(run.root)).filter(event => event.type === 'executor.switched')
    assert.equal(switched.length, 1, 'executor.switched 必须真实落盘')
    assert.equal(switched[0]?.from, 'exec-p/exec-m')
    assert.equal(switched[0]?.to, 'exec-alt-p/exec-alt-m (low)')
    assert.equal(switched[0]?.reason, '自动回退：HTTP_503')

    const state = await stateOf(run.root)
    assert.equal(state.status, 'active', '断流不许 disarm / block 整条 run')
    assert.deepEqual(state.activeExecutor, FALLBACK)
    assert.deepEqual(mount.goalCalls, ZERO_GOAL_CALLS, 'goal 的 block/complete/disarm 一次都不许被调用')
  })

  test('反向：AUTH 不可切换，必须交还宿主并留审计行', async () => {
    const cwd = await workspace()
    const run = await preparedFallbackRun(cwd)
    const mount = await mountSupervisor(cwd, run.runId)
    const fired = await mount.fire('AUTH')
    assert.equal(fired.nextCalls, 1, 'AUTH 换个模型也修不好，必须交还宿主')
    assert.deepEqual(fired.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    const events = await eventsOf(run.root)
    assert.equal(events.filter(event => event.type === 'executor.switched').length, 0)
    const audit = events.filter(event => event.type === 'setup.failed' && event.step === 'executor-fallback')
    assert.equal(audit.length, 1)
    assert.ok((audit[0]?.message ?? '').includes('AUTH'), audit[0]?.message ?? '')
    assert.equal((await stateOf(run.root)).activeExecutor, undefined)
    assert.deepEqual(mount.goalCalls, ZERO_GOAL_CALLS)
  })
})

/* -------------------------------------------------------------------------
 * A5 · 进程重启 + 上下文压缩：L1 冻结卡与 L2 台账都必须从磁盘重建
 * ------------------------------------------------------------------------- */

function homeCtx(home: string) {
  return {
    get(name: string) {
      if (name !== 'dshHomePath') return undefined
      return (...segments: string[]) => join(home, ...segments)
    },
  }
}

function textOf(contribution: Contribution | undefined): string {
  if (contribution === undefined) return ''
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

describe('A5 · 进程重启 + 上下文压缩（冷启不失忆）', () => {
  test('L1：agent/created 重放后冻结卡 + request-error 回退全部重建', async () => {
    const home = await homeDir()
    const cwd = await workspace()
    const sessionId = 'session-anchor-u20-l1'
    sessions.push(sessionId, 'session-anchor-u20-empty')

    const store = createRedlineAnchorStore(homeCtx(home))
    await store.write(buildAnchorRecord({
      sessionId,
      goal: '深色模式改造不漂移',
      acceptance: '375/430 无横向溢出；深色对比度达标',
      discipline: '出错先修正并复验，再继续原目标',
      cwd,
      now: 1_700_000_000_000,
    }))

    const harness = guardHarness()
    const watch = guardWatcher({ dshHomePath: homeCtx(home).get('dshHomePath') })
    await watch.fireCreated({ id: sessionId, session: { header: { cwd } }, ctx: harness.ctx })

    assert.deepEqual(harness.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME], '冻结卡必须重建为 section')
    assert.equal(harness.sections[0]?.order, RUNTIME_ANCHOR_ORDER)
    assert.deepEqual(harness.contexts, [])
    // L1 只剩「不许自改目标卡」的工具规则与执行模型回退：session/event 与
    // turn-stopping 是已删除的旁路评估的观察面，冷启后不该再有。
    assert.equal(harness.hooks['session/event'], undefined)
    assert.equal(harness.hooks['agent/request-error']?.length, 1)
    assert.equal(harness.hooks['agent/turn-stopping'], undefined)

    const first = textOf(harness.sections[0])
    assert.ok(first.startsWith('目标：深色模式改造不漂移'), first)
    assert.ok(first.includes('验收：375/430 无横向溢出；深色对比度达标'), first)
    assert.ok(first.includes('纪律：出错先修正并复验，再继续原目标'), first)
    // 压缩后宿主会重建提示词：同一个回调必须给出逐字节一致的文本。
    const second = textOf(harness.sections[0])
    assert.equal(bytesOf(first), bytesOf(second))
    assert.equal(first, second, '压缩后重渲染必须字节一致')

    // 反向：插件前缀但没有卡片的会话零挂载。
    const empty = guardHarness()
    await watch.fireCreated({ id: 'session-anchor-u20-empty', session: { header: { cwd } }, ctx: empty.ctx })
    assert.deepEqual(empty.sections, [])
    assert.deepEqual(empty.contexts, [])
    assert.deepEqual(empty.hooks, {})
  })

  test('L2：legacy 台账冷启重建 anchor/state，压缩后回调重渲染字节一致', async () => {
    const cwd = await workspace()
    const sessionId = 'u20-cold-l2'
    sessions.push(sessionId)
    const prepared = await prepareGuardRun(cwd, {
      goal: '把目标漂移修好',
      acceptance: '所有任务 DONE 且证据完整',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 状态落盘 | 文件存在',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })
    assert.equal(prepared.storageMode, 'legacy-docs', '不带 dshHome 的台账就是历史 docs/guard 布局')
    await bindSession(prepared.root, sessionId)

    const harness = guardHarness()
    const watch = guardWatcher()
    await watch.fireCreated({ id: sessionId, session: { header: { cwd } }, ctx: harness.ctx })

    // v2 取消了每步动态 context：冷启只重建冻结卡 section，不再注入第二条前缀。
    assert.deepEqual(harness.contexts, [], 'no per-step dynamic context may be registered')
    assert.deepEqual(harness.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.equal(harness.hooks['agent/pre-step']?.length, 1)
    assert.equal(harness.hooks['agent/turn-stopping']?.length, 1)
    assert.equal(harness.hooks['agent/request-error']?.length, 1)
    assert.equal(harness.hooks['session/event']?.length, 1)

    // v2：冷启不再有 state 块；run id 与当前任务由导航消息在任务切换时追加，
    // 这里只校验冻结卡本身。
    const card = textOf(harness.sections[0])
    assert.ok(card.startsWith('目标：'), card)
    assert.ok(card.includes('验收：') && card.includes('纪律：'), card)

    const attached = attachedSupervisorFor(sessionId, prepared.runId)
    assert.ok(attached !== undefined, '冷启 attach 必须留下可查询的挂载')
    assert.equal(attached.state.runId, prepared.runId)
    assert.equal(attached.state.status, 'active')
    assert.deepEqual(attached.state.tasks.map(item => item.id), ['T1'], '冷启必须从 tasks.json 重建任务表')
    assert.equal(attached.state.tasks[0]?.acceptance.length, 1, '冷启的验收条件必须来自台账，不是空壳')

    // 压缩后：同一个 section 回调再渲染一次，必须逐字节一致（否则每次压缩都换一份目标）。
    assert.equal(textOf(harness.sections[0]), card, '冻结卡回调重渲染字节一致')
  })
})

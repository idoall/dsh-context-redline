/**
 * 需求驱动穷举测试 · v4.1 工作树「创建 / 生命周期 / 冷启」判定表（N1 全部 + N2 全部）
 *
 * 唯一依据是 `docs/23` 的冻结合同（§1.3-1、§1.3-2、§4.3、§4.4）。**先写可观测期望，再看实现**；
 * 预期值只来自三处：① 判定表原文；② 跨入口一致（同一磁盘状态 `guard.preflight` /
 * `anchor.start` / `carrier.plan` 同结论）；③ 不变量（拒绝时零写入、台账字节不变、必须可诊断）。
 *
 * ── 判定表 → 可观测期望（先冻结，再写夹具） ───────────────────────────────────
 *
 * N1.1 期望：`worktrees.create` 恰 1 次；`<源仓>/.guard/worktrees` 不存在；L1 规则卡
 *           `cwd === created.path`（并冻结 `worktreeBranch` / `repositoryRoot`）。
 * N1.2 期望：同一条 L2 发车链路；`<源仓>/.guard` 整个不存在；`.git/info/exclude` 与
 *           `git status --porcelain` 在发车前后的原始字节逐字节相同。
 * N1.3 期望：迁移入口（`carrier.plan` + `carrier.start`）达成同一磁盘状态：恰 1 次
 *           `worktrees.create`、零 `.guard/worktrees`、无插件检出。
 * N1.4 期望：`worktreeFrom:'dev'` ⇒ 宿主收到的请求里 `from === 'dev'`，且落盘
 *           `baseCommit === git rev-parse refs/heads/dev`；省略 ⇒ 宿主请求里**没有** `from`
 *           键，且 `baseCommit === git rev-parse HEAD`。
 * N1.5 期望：无 `worktrees` 服务 ⇒ 回落 `<源仓>/.guard/worktrees/<runId>`：该目录真实存在，
 *           且 `git status --porcelain` 前后逐字节不变（该目录已被本地忽略）。
 *
 * N2.1 期望：正常 L2 + dsh 的调用序恰为 `preset → create → finalize → attach → followup →
 *           goal`；`attach.cwd === created.path` 且 `!== sourceCwd`。
 * N2.2 期望：任意 `WORKTREE_*` 失败 ⇒ `run.json.phase === 'setup-failed'`、
 *           `setup.failedStep === 'worktree'`；`followup` 0、`goals.create` 0、`attach` 0。
 * N2.3 期望：同一请求重跑 ⇒ `worktrees.create` 累计恒 1（幂等），会话仍可用。
 * N2.4 期望：复用已有检出时必须把会话搬进去 ⇒ `workingDirectory.set` 恰 1 次、参数=检出；
 *           `followup` 1 次（会话真的在新位置开工）。
 * N2.5 期望：复用判定 = 仍在 + 仍是 git 检出 + 仍是本仓；三种破坏（删除 / 空目录软链 /
 *           异仓软链）都不得复用 ⇒ 会新建检出（`create` 累计 +1），且绝不把会话搬进坏目录。
 * N2.6 期望：冷启按 `effectiveCwd` 恢复；检出被删时绝不回落源仓：L2 / L1 / 子会话三者
 *           挂载 0 次、`goals.create` 0 次、状态卡 `worktreeMissing === true`。
 * N2.7 期望：已 finalize 但检出被删 ⇒ `anchor.start` 硬拒 `badRequest`，message 含
 *           `directory is missing`；`agents.create` 0、`worktrees.create` 0、`run.json`
 *           逐字节不变。
 * N2.8 期望：已 finalize 但检出被换成异仓 ⇒ 同上，但 message 含 `another repository`。
 * N2.9 期望：`tasks.json` 被删的台账不得被当成「可复用」：`guard.preflight` 红且 detail 含
 *           「台账已损坏」；`anchor.start` 拒绝且零会话。
 * N2.10 期望：坏检出（异仓 / 空目录软链）时合并入口也必须拒：`guard.merge.preview` 与
 *           `guard.merge.apply` 均 `badRequest`，且被测窗口内 git 写命令 0 次；覆盖
 *           `worktreeMode:'dsh'` 与 `'plugin'`，活会话处于「header=源仓、workingDirectory=检出」。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'
import { apply, inject, name } from '../../src/host/index'
import { finalizeDshWorktreeRun, markSetupFailed, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import type { GuardState, RunMeta } from '../../src/host/goal-supervisor/schema'
import {
  attachedL1For, attachedSupervisorFor, forgetSessionAttachments, watchSessionGuards,
} from '../../src/host/goal-supervisor/attach'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { buildAnchorRecord, createRedlineAnchorStore } from '../../src/host/redline-anchor-store'
import {
  createRedlineSessionControl,
  type CarrierSessionControlContext,
  type CarrierSessionControlOptions,
  type CarrierSessionRequest,
  type CarrierStartResult,
} from '../../src/host/redline-session-control'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'

// ── git 调用记录器（只用于 N2.10 的「git 写调用 0 次」判据） ──────────────────
//
// `merge.ts` 自己直接 `execFile('git', …)`，`git.ts` 也走同一个进程内入口，所以只包
// 这个入口才能同时覆盖引擎的两条路径。包装器逐字委托真实实现，夹具里的真实 git 因此
// 一字不差地照常工作（`promisify` 的 custom 入口也一并保留）。
const gitCalls = vi.hoisted(() => ({ log: [] as string[][] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  // `promisify` 必须在这里动态取：`vi.mock` 的工厂被提升到文件顶部，任何模块级
  // 绑定（包括 import 进来的 `promisify`）在这个时刻都还没初始化。
  const { promisify: promisifyOf } = await import('node:util')
  const record = (args: unknown): void => {
    if (Array.isArray(args) && args.every(entry => typeof entry === 'string')) {
      gitCalls.log.push([...(args as string[])])
    }
  }
  const custom = (actual.execFile as unknown as Record<symbol, unknown>)[promisifyOf.custom] as
    | ((file: string, args: readonly string[], options?: unknown) => unknown)
    | undefined
  const execFile = ((file: string, args: readonly string[], options: unknown, callback?: unknown) => {
    record(args)
    return (actual.execFile as unknown as (...a: unknown[]) => unknown)(file, args, options, callback)
  }) as unknown as typeof actual.execFile
  if (custom !== undefined) {
    Object.defineProperty(execFile, promisifyOf.custom, {
      value: (file: string, args: readonly string[], options?: unknown) => {
        record(args)
        return custom(file, args, options)
      },
    })
  }
  return { ...actual, execFile }
})

type GitExec = (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string, stderr: string }>
const run = promisify(execFile) as unknown as GitExec

/** 让 `git` 的写命令**无法**藏在 `-C` / `-c` / `--git-dir` 这类前缀后面。 */
function subcommandOf(args: readonly string[]): string | undefined {
  const withValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (withValue.has(arg)) { index += 1; continue }
    if (arg.startsWith('-')) continue
    return arg
  }
  return undefined
}

/** 会改动 refs / index / 工作区 / 对象库的 git 子命令（`merge-tree --write-tree` 视为只读预检）。 */
const GIT_WRITE_SUBCOMMANDS = new Set([
  'merge', 'commit-tree', 'update-ref', 'checkout', 'switch', 'reset', 'clean', 'branch', 'tag',
  'push', 'add', 'commit', 'stash', 'rm', 'mv', 'worktree', 'rebase', 'cherry-pick', 'revert', 'gc', 'prune',
])

function gitWriteCalls(): string[][] {
  return gitCalls.log.filter(args => {
    const sub = subcommandOf(args)
    return sub !== undefined && GIT_WRITE_SUBCOMMANDS.has(sub)
  })
}

// ── 基础夹具 ────────────────────────────────────────────────────────────────

const roots: string[] = []
const mounted = new Set<string>()

afterEach(() => {
  for (const id of mounted) forgetSessionAttachments(id)
  mounted.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const plugin = { name, inject, apply } as never

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd })
  return stdout.trim()
}

/** 原始 stdout，不做 trim：`git status --porcelain` 的逐字节判据要的是原文。 */
async function gitRaw(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd })
  return stdout
}

/** 真实仓库：`main` 是当前分支，另有一个真实本地 `dev`（N1.4 的基础分支）。 */
async function gitRepo(): Promise<string> {
  const cwd = tempRoot('req-repo-')
  await git(cwd, ['init', '-q'])
  await git(cwd, ['config', 'user.email', 'req@test'])
  await git(cwd, ['config', 'user.name', 'req'])
  await git(cwd, ['config', 'commit.gpgsign', 'false'])
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const base = 1\n')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-qm', 'base'])
  await git(cwd, ['branch', '-M', 'main'])
  // `dev` must NOT point at the same commit as HEAD, otherwise「基线是 dev」与
  // 「基线是 HEAD」在磁盘上无法区分，N1.4 的判据会变成同义反复。
  await git(cwd, ['branch', 'dev'])
  await git(cwd, ['checkout', '-q', 'dev'])
  writeFileSync(join(cwd, 'dev-only.txt'), 'dev base\n')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-qm', 'dev base'])
  await git(cwd, ['checkout', '-q', 'main'])
  return cwd
}

async function headSha(cwd: string): Promise<string> {
  return await git(cwd, ['rev-parse', 'HEAD'])
}

function bytesOf(path: string): Buffer {
  try { return readFileSync(path) } catch { return Buffer.from('<missing>') }
}

function sameBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && left.equals(right)
}

/** 一棵树的确定性快照（含文件 SHA-256），用来证明「一个字节都没动」。 */
function treeSnapshot(dir: string): string {
  const out: string[] = []
  const walk = (current: string, prefix: string): void => {
    let names: string[] = []
    try { names = readdirSync(current) } catch { return }
    for (const entry of [...names].sort((a, b) => a.localeCompare(b))) {
      const rel = prefix === '' ? entry : `${prefix}/${entry}`
      const absolute = join(current, entry)
      let stat
      try { stat = statSync(absolute) } catch { continue }
      if (stat.isDirectory()) { out.push(`d ${rel}`); walk(absolute, rel); continue }
      if (stat.isSymbolicLink()) { out.push(`l ${rel}`); continue }
      out.push(`f ${rel} ${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`)
    }
  }
  walk(dir, '')
  return out.join('\n')
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

const CARD = {
  goal: '把 DSH 工作树收口',
  acceptance: '所有任务 DONE',
  discipline: '主会话只规划/分派/审查',
} as const

const ANCHOR = {
  task: '把 DSH 工作树收口',
  ...CARD,
}

const TASKS = 'T1 | 落盘 | 文件存在 | src/**'
const HUMAN_TASK = '继续完成当前任务'

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function failure(reply: Record<string, unknown>): { readonly code: string, readonly message: string } {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return reply.error as { readonly code: string, readonly message: string }
}

// ── 通道级夹具（真实入口 + 记录型宿主服务；台账/检出都是真的） ────────────────

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface ChannelOps {
  readonly ctx: Context
  readonly home: string
  readonly cwd: string
  readonly pool: string
  readonly sessionId: string
  readonly creates: Record<string, unknown>[]
  readonly worktreeRequests: Record<string, unknown>[]
  /** 可选 forgePanel 的 request 调用，按时间顺序。 */
  readonly forgeRequests: {
    readonly session: unknown
    readonly from: unknown
    readonly name: unknown
    readonly signal: unknown
  }[]
  /** 可选 forgePanel 的 cancel 调用，按时间顺序。 */
  readonly forgeCancels: { readonly session: unknown; readonly signal: unknown }[]
  /** 只记录编排序（`forge-request` / `create` / `forge-cancel`）。 */
  readonly calls: string[]
  readonly created: DshCreatedWorktree[]
  readonly workingDirectorySets: { readonly agent: unknown, readonly path: string }[]
  readonly attachments: string[]
  readonly goalCreates: { count: number }
  readonly live: { cwd: string | undefined }
  createError: string | undefined
  sessionRecords: DshCreatedWorktree[]
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

/**
 * 启动真实入口，只把宿主侧服务换成记录型 fake。
 *
 * `worktrees` 的 fake 真的执行 `git worktree add`：`created.path` 是真目录，
 * `baseCommit` 是所选基线的真实 sha，所以「卡落在检出上」「baseCommit 等于 dev」
 * 都是真判据，而不是把实现返回值抄回来的同义反复。
 */
async function bootChannel(
  options: { readonly worktrees?: boolean, readonly home?: boolean, readonly forge?: true | 'request-only' } = {},
): Promise<ChannelOps> {
  const home = tempRoot('req-home-')
  const pool = tempRoot('req-pool-')
  const cwd = await gitRepo()
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  const forgeRequests: ChannelOps['forgeRequests'] = []
  const forgeCancels: ChannelOps['forgeCancels'] = []
  const calls: string[] = []
  const created: DshCreatedWorktree[] = []
  const workingDirectorySets: { agent: unknown, path: string }[] = []
  const attachments: string[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const liveAgents = new Map<string, unknown>()
  const goalCreates = { count: 0 }
  const live: { cwd: string | undefined } = { cwd: undefined }
  const surface = [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: '用户原话：保留完整上下文。' }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手原话：逐字执行。' }] } } },
  ]
  const capturedThroughSeq: number | null = 12
  let createCount = 0
  let sessionRecords: DshCreatedWorktree[] = []

  const systemPrompt = {
    context() { return () => {} },
    section() { return () => {} },
  }
  const agentCtxOf = (): Record<string, unknown> => ({
    get(serviceName: string) { return serviceName === 'systemPrompt' ? systemPrompt : undefined },
  })

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  if (options.home !== false) ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = sourceSession.id as unknown as string

  const sourceAgent = {
    id: sessionId,
    session: sourceSession,
    ctx,
    options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup() { /* the source agent is never the child */ },
  }

  ctx.provide('sessionQuery', {
    async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq, events: structuredClone(surface) }
    },
    async readSession(id: string) {
      if (id === sessionId) return { session: { id }, events: [] }
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
    async observeSession(id: string) {
      if (id !== sessionId || sessionRecords.length === 0) return { events: [] }
      return {
        events: sessionRecords.map(entry => ({
          ignorable: true,
          type: 'plugin:worktree/created',
          data: { worktree: entry },
        })),
      }
    },
  })

  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels() { return [{ id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        id: model,
        name: 'Model A',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      }
    },
  })

  ctx.provide('agentPresets', {
    presetForSession() { return 'preset-a' },
    async resolve(preset: string) { return { id: preset } },
    async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
    composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
  })

  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    get(id: string) {
      if (id !== 'ws-1') return undefined
      return { path: cwd, async attachSession(child: string) { attachments.push(child) } }
    },
  })

  ctx.provide('workingDirectory', {
    get() { return live.cwd },
    async set(agent: unknown, path: string) {
      workingDirectorySets.push({ agent, path })
      live.cwd = path
      return path
    },
  })

  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', systemPrompt)

  ctx.provide('goals', {
    get() { return undefined },
    create() {
      goalCreates.count += 1
      return { id: 'goal-req', phase: 'active', activation: 'armed', revision: 1 }
    },
  })

  ctx.provide('permissionPresets', {
    set() { return undefined },
  })

  ctx.provide('agents', {
    get(id: string) {
      if (id === sessionId) return sourceAgent
      return liveAgents.get(id)
    },
    async create(request: Record<string, unknown>) {
      creates.push(request)
      const id = String(request.sessionId)
      const log: unknown[] = []
      carrierLogs.set(id, log)
      const meta = request.meta as { readonly cwd?: unknown } | undefined
      const headerCwd = typeof meta?.cwd === 'string' && meta.cwd !== '' ? meta.cwd : cwd
      const agentCtx = agentCtxOf()
      const agent = {
        id,
        session: { id, header: { cwd: headerCwd } },
        options: request.agentOptions,
        ctx: { ...agentCtx, preset: String((meta as { agentPreset?: unknown } | undefined)?.agentPreset) },
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
        followup(message: unknown) {
          log.push({ type: 'user/message', data: { message } })
          agent.inbox.nextTurn.push(message)
        },
      }
      liveAgents.set(id, agent)
      const setup = request.setup
      assert.equal(typeof setup, 'function')
      await (setup as (ctx: unknown, child: unknown) => Promise<void>)(agentCtx, agent)
      return { agent, async dispose() { /* the harness owns teardown */ } }
    },
    async resume() { throw new Error('req spec did not expect a resume') },
  })

  if (options.worktrees === true) {
    ctx.provide('worktrees', {
      async create(_agent: unknown, request?: { readonly name?: string, readonly from?: string }) {
        calls.push('create')
        worktreeRequests.push({ ...(request ?? {}) })
        createCount += 1
        const ops = channelHandle
        if (ops.createError !== undefined) {
          throw Object.assign(new Error('worktree service failed'), { code: ops.createError })
        }
        // 宿主在池里造检出。`--detach` 让「同名分支已存在」不干扰本文件的判据：
        // 这里测的是「有没有走宿主 / 落在哪 / 基线是谁」。
        const directory = join(pool, `wt-${createCount}`)
        const base = request?.from ?? 'HEAD'
        await git(cwd, ['worktree', 'add', '-q', '--detach', directory, base])
        const entry: DshCreatedWorktree = {
          path: directory,
          branch: request?.name ?? `dsh-auto-${createCount}`,
          baseCommit: await git(cwd, ['rev-parse', base]),
          repositoryRoot: cwd,
        }
        created.push(entry)
        sessionRecords = [...sessionRecords, entry]
        return entry
      },
    })
  }

  if (options.forge !== undefined) {
    // The optional panel only lights its UI; it never creates the checkout.
    ctx.provide('forgePanel', {
      async requestWorktree(session: unknown, from: string | null, name: string | null, signal: AbortSignal) {
        calls.push('forge-request')
        forgeRequests.push({ session, from, name, signal })
      },
      ...(options.forge === 'request-only'
        ? {}
        : {
          async cancelWorktree(session: unknown, signal: AbortSignal) {
            calls.push('forge-cancel')
            forgeCancels.push({ session, signal })
          },
        }),
    })
  }

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  const channelHandle: ChannelOps = {
    ctx,
    home,
    cwd,
    pool,
    sessionId,
    creates,
    worktreeRequests,
    forgeRequests,
    forgeCancels,
    calls,
    created,
    workingDirectorySets,
    attachments,
    goalCreates,
    live,
    createError: undefined,
    get sessionRecords() { return sessionRecords },
    set sessionRecords(next: DshCreatedWorktree[]) { sessionRecords = next },
    async call(body) {
      const response = await channel.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
  }
  return channelHandle
}

function anchorCardOf(ops: ChannelOps, sessionId: string): Record<string, unknown> {
  const path = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors', `${sessionId}.json`)
  assert.ok(existsSync(path), `the L1 rule card must exist at ${path}`)
  return readJson<Record<string, unknown>>(path)
}

async function prepareDshRun(ops: ChannelOps, runId: string, over: Record<string, unknown> = {}): Promise<string> {
  const prepared = await prepareGuardRun(ops.cwd, {
    ...CARD,
    tasks: TASKS,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: ops.home,
    ...over,
    runId,
  })
  return prepared.root
}

/**
 * 同一个台账，经**真实**的 `guard.prepare` RPC 准备（对话框走的那一条）。
 *
 * 直接调 `prepareGuardRun(… worktreeMode: 'dsh')` 是手传实现参数：一个把
 * `dshWorktreeAvailable` 忽略掉、只在显式 `worktreeMode` 时才走 dsh 的实现同样能过。
 * 这里只给 `worktree:true`，模式必须由宿主服务探测出来。
 */
async function prepareRunViaRpc(ops: ChannelOps, runId: string, over: Record<string, unknown> = {}): Promise<string> {
  const prepared = value(await ops.call({
    op: 'guard.prepare',
    sessionId: ops.sessionId,
    ...ANCHOR,
    tasks: TASKS,
    worktree: true,
    ...over,
    runId,
  }))
  const root = String(prepared.root)
  const meta = readJson<RunMeta>(join(root, 'run.json'))
  assert.equal(meta.worktreeMode, 'dsh', 'the dialog sends no worktreeMode: the host service decides the mode')
  assert.equal(meta.worktreePending, true, 'a freshly prepared dsh run must still be pending')
  return root
}

/** 另一个真实仓库里的同名 run，与本源仓共用同一个插件 home（plugin-data 是全局的）。 */
async function prepareForeignRun(repo: string, home: string, runId: string): Promise<string> {
  const prepared = await prepareGuardRun(repo, {
    ...CARD,
    tasks: TASKS,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: home,
    runId,
  })
  return prepared.root
}

async function startAnchorL1(ops: ChannelOps, over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
  return await ops.call({
    op: 'anchor.start',
    sessionId: ops.sessionId,
    ...ANCHOR,
    snapshotFingerprint: preview.snapshotFingerprint,
    requestFingerprint: preview.requestFingerprint,
    ...over,
  })
}

async function startAnchorL2(ops: ChannelOps, runId: string, over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
  return await ops.call({
    op: 'anchor.start',
    sessionId: ops.sessionId,
    ...ANCHOR,
    operationId: `req-anchor-${runId}`,
    guardTier: 'supervised',
    guardRunId: runId,
    snapshotFingerprint: preview.snapshotFingerprint,
    requestFingerprint: preview.requestFingerprint,
    ...over,
  })
}

function finishRun(root: string): void {
  const statePath = join(root, 'tasks.json')
  const metaPath = join(root, 'run.json')
  const state = readJson<GuardState>(statePath)
  writeJson(statePath, {
    ...state,
    status: 'completed',
    activeTaskIds: [],
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' })),
    updatedAt: Date.now(),
  })
  const meta = readJson<RunMeta>(metaPath)
  writeJson(metaPath, { ...meta, phase: 'completed', updatedAt: Date.now() })
}

/** 台账里 `worktree.created` 事件的条数（每次 finalize 恰一条）。 */
function createdEventCount(root: string): number {
  return readFileSync(join(root, 'state.jsonl'), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .filter(line => (JSON.parse(line) as { type?: string }).type === 'worktree.created')
    .length
}

function bindRunSession(root: string, sessionId: string): void {
  const path = join(root, 'run.json')
  const meta = readJson<Record<string, unknown>>(path)
  writeJson(path, { ...meta, sessionId })
}

// ── 编排级夹具（`control.start` 的注入接缝；落盘仍走真实实现） ────────────────

interface ControlKnobs {
  readonly createError?: string
  readonly currentWorkingDirectory?: string
  readonly hideSessionRecords?: boolean
}

interface ControlRig {
  readonly sourceCwd: string
  readonly home: string
  readonly pool: string
  readonly runId: string
  readonly root: string
  readonly branch: string
  readonly calls: string[]
  readonly createRequests: Record<string, unknown>[]
  readonly created: DshCreatedWorktree[]
  readonly attachCalls: { readonly cwd: string, readonly runId: string }[]
  readonly failureCalls: { readonly step: string, readonly message: string }[]
  readonly workingDirectorySets: { readonly agent: unknown, readonly path: string }[]
  readonly followups: string[]
  readonly goalsCreated: { count: number }
  readonly records: DshCreatedWorktree[]
  readonly current: { cwd: string | undefined, hidden: boolean }
  start(patch?: Partial<CarrierSessionRequest>): Promise<CarrierStartResult>
  meta(): RunMeta
  state(): GuardState
  /** 破坏当前检出：删除 / 空目录软链 / 异仓软链。 */
  breakCheckout(kind: 'delete' | 'empty' | 'foreign'): Promise<string>
  checkoutPath(): string
}

/**
 * 真实 `control.start` + 真实 `prepareGuardRun(worktreeMode:'dsh')`。
 *
 * `worktrees.create` 用真实 `git worktree add` 造检出（池在仓库外），`finalize` /
 * `markSetupFailed` 的注入接缝只记录一次再**委托真实实现**，所以台账判据仍然是文件判据。
 * 每次 `start` 都新建 controller：重试/冷恢复本来就是新进程。
 */
async function makeControlRig(knobs: ControlKnobs = {}): Promise<ControlRig> {
  const sourceCwd = await gitRepo()
  const home = tempRoot('req-ctl-home-')
  const pool = tempRoot('req-ctl-pool-')
  const prepared = await prepareGuardRun(sourceCwd, {
    ...CARD,
    tasks: TASKS,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: home,
  })
  const branch = prepared.worktreeBranch ?? `guard/${prepared.runId}`
  const carrierId = 'carrier-req'

  const calls: string[] = []
  const createRequests: Record<string, unknown>[] = []
  const created: DshCreatedWorktree[] = []
  const attachCalls: { cwd: string, runId: string }[] = []
  const failureCalls: { step: string, message: string }[] = []
  const workingDirectorySets: { agent: unknown, path: string }[] = []
  const followups: string[] = []
  const goalsCreated = { count: 0 }
  const records: DshCreatedWorktree[] = []
  const current: { cwd: string | undefined, hidden: boolean } = {
    cwd: knobs.currentWorkingDirectory,
    hidden: knobs.hideSessionRecords === true,
  }
  const persistedEvents: unknown[] = []
  let createCount = 0
  let live = false
  let sessionExists = false

  const agent = {
    id: carrierId,
    session: { id: carrierId },
    options: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' },
    ctx: { preset: 'coding' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup(message: unknown): void {
      calls.push('followup')
      followups.push(JSON.stringify(message))
      agent.inbox.nextTurn.push(message)
    },
  }
  const handle = { agent, async dispose(): Promise<void> { /* the rig owns teardown */ } }

  const systemPrompt = {
    context(_contribution: unknown): unknown { return () => {} },
    section(_contribution: unknown): unknown { return () => {} },
  }
  const agentCtx = { get(serviceName: string): unknown { return serviceName === 'systemPrompt' ? systemPrompt : undefined }, systemPrompt }

  const worktrees = {
    async create(_agent: unknown, request?: { readonly name?: string, readonly from?: string }): Promise<DshCreatedWorktree> {
      calls.push('create')
      createCount += 1
      createRequests.push({ ...(request ?? {}) })
      if (knobs.createError !== undefined) {
        throw Object.assign(new Error('host worktree service failed'), { code: knobs.createError })
      }
      const directory = join(pool, `wt-${createCount}`)
      const base = request?.from ?? 'HEAD'
      await git(sourceCwd, ['worktree', 'add', '-q', '--detach', directory, base])
      const entry: DshCreatedWorktree = {
        path: directory,
        branch: request?.name ?? `dsh-auto-${createCount}`,
        baseCommit: await git(sourceCwd, ['rev-parse', base]),
        repositoryRoot: sourceCwd,
      }
      created.push(entry)
      records.push(entry)
      return entry
    },
  }

  const presets = { set(_session: unknown, _preset: string): void { calls.push('preset') } }
  const goals = {
    get(): undefined { return undefined },
    create(): Record<string, unknown> {
      calls.push('goal')
      goalsCreated.count += 1
      return { id: 'goal-req', phase: 'active', activation: 'armed', revision: 1 }
    },
  }

  const setupOf = (request: Record<string, unknown>): ((ctx: unknown, child: unknown) => Promise<void>) =>
    request.setup as (ctx: unknown, child: unknown) => Promise<void>

  const ctx: CarrierSessionControlContext = {
    systemPrompt,
    agents: {
      get(id: string) { return live && id === carrierId ? agent : undefined },
      async create(request: Record<string, unknown>) {
        await setupOf(request)(agentCtx, agent)
        live = true
        sessionExists = true
        return handle
      },
      async resume(request: Record<string, unknown>) {
        await setupOf(request)(agentCtx, agent)
        live = true
        sessionExists = true
        return handle
      },
    },
    agentPresets: {
      async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
      composedPreset(): string { return 'coding' },
    },
    sessionQuery: {
      async readSession() { return { events: persistedEvents } },
      async observeSession() {
        if (current.hidden || !sessionExists || records.length === 0) throw notFound()
        return {
          events: records.map(entry => ({ ignorable: true, type: 'plugin:worktree/created', data: { worktree: entry } })),
        }
      },
    },
    workspaceRegistry: {
      get() {
        return { path: sourceCwd, async attachSession(): Promise<void> { /* grouping only */ } }
      },
    },
    sessionTitle: { rename(_session: unknown, _title: string): undefined { return undefined } },
    sessions: {
      async flush(): Promise<boolean> {
        for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
          const seen = persistedEvents.some((event) => {
            const data = (event as { data?: { message?: { source?: { rpcId?: unknown } } } }).data
            return data?.message?.source?.rpcId === (message as { source?: { rpcId?: unknown } }).source?.rpcId
          })
          if (!seen) persistedEvents.push({ type: 'user/message', data: { message } })
        }
        return true
      },
    },
    workingDirectory: {
      get(): unknown { return current.cwd },
      async set(_agent: unknown, path: string) {
        calls.push('wdset')
        workingDirectorySets.push({ agent: _agent, path })
      },
    },
    get(serviceName: string): unknown {
      if (serviceName === 'worktrees') return worktrees
      if (serviceName === 'permissionPresets') return presets
      if (serviceName === 'goals') return goals
      if (serviceName === 'sessionQuery') return ctx.sessionQuery
      if (serviceName === 'dshHomePath') return (...segments: string[]) => join(home, ...segments)
      return undefined
    },
  }

  const options: CarrierSessionControlOptions = {
    sleep: async () => {},
    coldReadDelays: [],
    attachSupervisor: async (deps) => {
      calls.push(`attach:${deps.cwd}`)
      attachCalls.push({ cwd: deps.cwd, runId: deps.runId })
      return {} as never
    },
    finalizeWorktree: async (input) => {
      calls.push('finalize')
      return await finalizeDshWorktreeRun(input)
    },
    markSetupFailed: async (cwd, runId, step, message, homePath) => {
      calls.push(`failed:${step}`)
      failureCalls.push({ step, message })
      return await markSetupFailed(cwd, runId, step, message, homePath)
    },
  }

  const request = (patch: Partial<CarrierSessionRequest> = {}): CarrierSessionRequest => ({
    carrierId,
    cwd: sourceCwd,
    agentPreset: 'coding',
    agentOptions: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' },
    workspaceId: 'workspace-req',
    title: '↳ req · dsh worktree',
    promptRequestId: 'prompt-req-lifecycle',
    promptText: 'VERBATIM migrated context',
    ...patch,
  })

  const rig: ControlRig = {
    sourceCwd,
    home,
    pool,
    runId: prepared.runId,
    root: prepared.root,
    branch,
    calls,
    createRequests,
    created,
    attachCalls,
    failureCalls,
    workingDirectorySets,
    followups,
    goalsCreated,
    records,
    current,
    start: async (patch = {}) => {
      const control = createRedlineSessionControl(ctx, options)
      return await control.start(request(patch))
    },
    meta: () => readJson<RunMeta>(join(prepared.root, 'run.json')),
    state: () => readJson<GuardState>(join(prepared.root, 'tasks.json')),
    checkoutPath: () => {
      const state = readJson<GuardState>(join(prepared.root, 'tasks.json'))
      return state.worktree.path ?? ''
    },
    async breakCheckout(kind) {
      const checkout = rig.checkoutPath()
      assert.notEqual(checkout, '', 'the ledger must already record a checkout')
      if (kind === 'delete') {
        rmSync(checkout, { recursive: true, force: true })
        return checkout
      }
      rmSync(checkout, { recursive: true, force: true })
      if (kind === 'empty') {
        const target = tempRoot('req-empty-')
        mkdirSync(target, { recursive: true })
        symlinkSync(target, checkout, 'dir')
        return checkout
      }
      const foreign = await gitRepo()
      symlinkSync(foreign, checkout, 'dir')
      return checkout
    },
  }
  return rig
}

/** 一个真实 dsh run：prepare → 宿主造检出 → finalize。 */
interface DshRig {
  readonly sourceCwd: string
  readonly home: string
  readonly pool: string
  readonly runId: string
  readonly root: string
  readonly created: DshCreatedWorktree
}

async function dshRig(runId: string): Promise<DshRig> {
  const sourceCwd = await gitRepo()
  const home = tempRoot('req-cold-home-')
  const pool = tempRoot('req-cold-pool-')
  const prepared = await prepareGuardRun(sourceCwd, {
    ...CARD,
    tasks: TASKS,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: home,
    runId,
  })
  const checkout = join(pool, 'checkout')
  await git(sourceCwd, ['worktree', 'add', '-q', '-b', `guard/${runId}`, checkout, 'HEAD'])
  const created: DshCreatedWorktree = {
    path: checkout,
    branch: `guard/${runId}`,
    baseCommit: await headSha(sourceCwd),
    repositoryRoot: sourceCwd,
  }
  await finalizeDshWorktreeRun({ home, runId, created })
  return { sourceCwd, home, pool, runId, root: prepared.root, created }
}

function homePathOf(home: string): (...segments: string[]) => string {
  return (...segments: string[]) => join(home, ...segments)
}

interface Contribution {
  readonly name: string
  readonly text: string | (() => string)
}

interface AgentHarness {
  readonly sections: Contribution[]
  readonly contexts: Contribution[]
  readonly hooks: Record<string, unknown[]>
  readonly guards: unknown[]
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (...args: unknown[]) => unknown): unknown }
}

function agentHarness(): AgentHarness {
  const sections: Contribution[] = []
  const contexts: Contribution[] = []
  const hooks: Record<string, unknown[]> = {}
  const guards: unknown[] = []
  const systemPrompt = {
    section(input: Contribution) { sections.push(input); return () => undefined },
    context(input: Contribution) { contexts.push(input); return () => undefined },
  }
  const ctx = {
    get(serviceName: string) {
      if (serviceName === 'systemPrompt') return systemPrompt
      if (serviceName === 'tools') return { guard(fn: unknown) { guards.push(fn); return () => undefined } }
      return undefined
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      hooks[event] = [...(hooks[event] ?? []), handler]
      return () => undefined
    },
  }
  return { sections, contexts, hooks, guards, ctx }
}

interface WatcherHarness {
  readonly ctx: {
    get(name: string): unknown
    on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>): unknown
    readonly logger: { warn(message: string): unknown }
  }
  readonly created: ((payload: { agent: unknown }) => void | Promise<void>)[]
  readonly warns: string[]
}

function watcherHarness(services: Record<string, unknown>): WatcherHarness {
  const created: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
  const warns: string[] = []
  const ctx = {
    get(serviceName: string) { return services[serviceName] },
    on(event: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
      if (event === 'agent/created') created.push(handler)
      return () => undefined
    },
    logger: { warn(message: string) { warns.push(message); return undefined } },
  }
  return { ctx, created, warns }
}

async function quiet(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) await new Promise<void>(resolve => { setTimeout(resolve, 10) })
}

function writeL1Card(home: string, sessionId: string, cwd: string, over: Record<string, unknown> = {}): void {
  const store = createRedlineAnchorStore({ get: () => homePathOf(home) })
  const record = buildAnchorRecord({
    sessionId,
    goal: '深色模式改造不漂移',
    acceptance: '375/430 无横向溢出',
    discipline: '出错先修正并复验',
    cwd,
    now: 1_700_000_000_000,
    ...over,
  })
  mkdirSync(store.directory, { recursive: true })
  writeFileSync(join(store.directory, `${sessionId}.json`), JSON.stringify(record, null, 2), 'utf8')
}

// ══════════════════════════════════════════════════════════════════════════
// N1 · 单一工作树池（docs/23 §1.3-1）
// ══════════════════════════════════════════════════════════════════════════

describe('N1 · 单一工作树池', () => {
  test('N1.1 L1 + worktree:true 走宿主 worktrees.create 恰 1 次，零 .guard/worktrees，规则卡落在检出', async () => {
    const ops = await bootChannel({ worktrees: true })
    const started = value(await startAnchorL1(ops, {
      guardTier: 'side-eval',
      operationId: 'req-n11',
      worktree: true,
      worktreeFrom: 'dev',
    }))

    // ① 宿主服务被调用，且恰好一次。
    assert.equal(ops.worktreeRequests.length, 1, JSON.stringify(ops.worktreeRequests))
    assert.equal(ops.created.length, 1)
    const created = ops.created[0]!

    // ② 零新建 `<repo>/.guard/worktrees`（判据是磁盘，不是返回值）。
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false, 'a dsh L1 start must not create .guard/worktrees')

    // ③ L1 规则卡的 cwd 是宿主创建的检出，不是源项目。
    const card = anchorCardOf(ops, String(started.sessionId))
    assert.equal(card.cwd, created.path)
    assert.notEqual(card.cwd, ops.cwd)
    assert.equal(card.worktreeBranch, created.branch)
    assert.equal(card.repositoryRoot, created.repositoryRoot)

    // ④ 会话本身仍然分组在源项目（header 永留源仓），检出由宿主搬。
    const create = ops.creates[0]!
    assert.equal((create.meta as { cwd?: string }).cwd, ops.cwd)

    // ⑤ L1 只把「人选的基线分支」传下去，绝不替宿主起名字：`name` 一旦被插件
    //    发明出来，宿主就会用这个名字建分支，而 L1 没有台账能证明那是不是本 run 的。
    assert.equal(ops.worktreeRequests[0]!.from, 'dev', 'the chosen base branch must reach the host verbatim')
    assert.equal(
      Object.hasOwn(ops.worktreeRequests[0]!, 'name'),
      false,
      `an L1 start must not invent a worktree name: ${JSON.stringify(ops.worktreeRequests[0])}`,
    )
  })

  test('N1.2 L2 anchor.start：.guard 整体不存在，.git/info/exclude 与 git status 逐字节不变', async () => {
    const ops = await bootChannel({ worktrees: true })
    const runId = 'req-n12'

    // 快照取在整条链路之前：prepare 也属于「新建 L2 督导会话开启工作树」的发车流程。
    const excludePath = join(ops.cwd, '.git', 'info', 'exclude')
    const excludeBefore = bytesOf(excludePath)
    const statusBefore = await gitRaw(ops.cwd, ['status', '--porcelain'])
    // 台账经真实 `guard.prepare` RPC 准备：`worktreeMode` 由宿主服务探测决定。
    await prepareRunViaRpc(ops, runId)

    const started = await startAnchorL2(ops, runId)
    assert.equal(started.ok, true, JSON.stringify(started))

    assert.equal(ops.worktreeRequests.length, 1, JSON.stringify(ops.worktreeRequests))
    assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'a dsh L2 start must not create .guard at all')
    assert.equal(sameBytes(bytesOf(excludePath), excludeBefore), true, '.git/info/exclude changed')
    assert.equal(await gitRaw(ops.cwd, ['status', '--porcelain']), statusBefore, 'the source tree changed')
  })

  test('N1.3 迁移 L2（carrier.plan + carrier.start）：同一磁盘状态，恰 1 次 create，零 .guard/worktrees', async () => {
    const ops = await bootChannel({ worktrees: true })
    const runId = 'req-n13'
    // 同一条迁移链路，台账经真实 `guard.prepare` RPC 准备（不手传 worktreeMode）。
    await prepareRunViaRpc(ops, runId)

    const planned = value(await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: runId,
    }))
    const started = value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: runId,
      confirmationToken: planned.draftRevision,
    }))
    assert.ok(String(started.carrierId).length > 0 || String(started.operationId).length > 0)

    assert.equal(ops.worktreeRequests.length, 1, JSON.stringify(ops.worktreeRequests))
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false, 'carrier.start must not fall back to the plugin pool')
    const created = ops.created[0]!
    // 跨入口一致：迁移入口的检出与 L1/L2 是同一个池语义（路径由宿主给出）。
    assert.equal(existsSync(created.path), true)

    // 负例（同一入口、同一插件 home，只换台账归属）：另一个真实仓库里的同名 run
    // 绝不能被本仓的迁移入口当成自己的 —— plugin-data 是全局目录，`runId` 是唯一的
    // 隔离键，认错仓库就会在这个仓里建一条属于别人 run 的分支。
    const foreignCwd = await gitRepo()
    const foreignRunId = 'req-n13-foreign'
    const foreignRoot = await prepareForeignRun(foreignCwd, ops.home, foreignRunId)
    assert.equal(existsSync(join(foreignRoot, 'run.json')), true, 'the foreign ledger must really be on disk')
    const beforeForeign = ops.worktreeRequests.length
    const crossPlan = await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: foreignRunId,
    })
    const crossFailure = failure(crossPlan)
    assert.equal(crossFailure.code, REDLINE_ERROR.badRequest, JSON.stringify(crossPlan))
    assert.match(crossFailure.message, /missing|另一个|another|workspace/i, crossFailure.message)
    assert.equal(ops.worktreeRequests.length, beforeForeign, 'a foreign run must never reach the host worktree service')
  })

  test('N1.4 发车前可选基础分支：from=dev 传到宿主且 baseCommit=dev；省略则无 from 且 baseCommit=HEAD', async () => {
    const ops = await bootChannel({ worktrees: true })
    const devSha = await git(ops.cwd, ['rev-parse', 'refs/heads/dev'])
    const headBefore = await headSha(ops.cwd)
    assert.notEqual(devSha, '', 'the fixture needs a real dev branch')
    assert.notEqual(devSha, headBefore, 'dev and HEAD must be different commits, or this cell proves nothing')

    const withFrom = 'req-n14-from'
    const firstRoot = await prepareDshRun(ops, withFrom, { worktreeFrom: 'dev' })
    value(await startAnchorL2(ops, withFrom))

    assert.equal(ops.worktreeRequests.length, 1)
    assert.equal(ops.worktreeRequests[0]!.from, 'dev', 'the chosen base branch must reach the host verbatim')
    const firstState = readJson<GuardState>(join(firstRoot, 'tasks.json'))
    assert.equal(firstState.worktree.baseCommit, devSha, 'the recorded baseCommit must be refs/heads/dev')

    const withoutFrom = 'req-n14-plain'
    const secondRoot = await prepareDshRun(ops, withoutFrom)
    value(await startAnchorL2(ops, withoutFrom))

    assert.equal(ops.worktreeRequests.length, 2)
    assert.equal(Object.hasOwn(ops.worktreeRequests[1]!, 'from'), false, 'an omitted base branch must not invent a from')
    const secondState = readJson<GuardState>(join(secondRoot, 'tasks.json'))
    assert.equal(secondState.worktree.baseCommit, headBefore, 'the default base is HEAD')
  })

  test('N1.5 无 worktrees 服务时回落 .guard/worktrees/<runId>，旧行为不变且 git status 不变', async () => {
    const ops = await bootChannel()
    const runId = 'req-n15'
    const statusBefore = await gitRaw(ops.cwd, ['status', '--porcelain'])

    const prepared = value(await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: TASKS,
      worktree: true,
      runId,
    }))
    const root = String(prepared.root)

    const checkout = join(ops.cwd, '.guard', 'worktrees', runId)
    assert.equal(existsSync(checkout), true, 'the fallback checkout must really exist on disk')
    assert.equal(await gitRaw(ops.cwd, ['status', '--porcelain']), statusBefore, 'the ignored pool must not dirty the source tree')

    const state = readJson<GuardState>(join(root, 'tasks.json'))
    assert.equal(state.worktree.enabled, true)
    assert.equal(state.worktree.mode ?? 'plugin', 'plugin', 'without the service the historical plugin mode is the only mode')
    assert.equal(state.worktree.path, checkout)
    assert.equal(ops.worktreeRequests.length, 0, 'no host service means no host call')
  })
})

// ══════════════════════════════════════════════════════════════════════════
// N2 · 零半挂 / 幂等 / 冷启（docs/23 §1.3-2、§4.3、§4.4-4）
// ══════════════════════════════════════════════════════════════════════════

describe('N2 · 零半挂 / 幂等 / 冷启', () => {
  test('N2.1 七步原子序：preset → create → finalize → attach(created.path) → followup → goal', async () => {
    const rig = await makeControlRig()
    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch, from: 'dev' },
    })
    if (!result.ok) assert.fail(`control.start failed: ${result.cause}`)

    const ordered = rig.calls.filter(entry => entry === 'preset' || entry === 'create'
      || entry === 'finalize' || entry === 'followup' || entry.startsWith('attach:'))
    assert.deepEqual(
      ordered.map(entry => (entry.startsWith('attach:') ? 'attach' : entry)),
      ['preset', 'create', 'finalize', 'attach', 'followup'],
    )
    assert.deepEqual(rig.calls, [
      'preset',
      'create',
      'finalize',
      `attach:${rig.created[0]!.path}`,
      'followup',
      'goal',
    ])

    const attach = rig.attachCalls[0]!
    assert.equal(attach.cwd, rig.created[0]!.path, 'the supervisor must mount in the checkout')
    assert.notEqual(attach.cwd, rig.sourceCwd, 'never in the source project')
    assert.equal(attach.runId, rig.runId)
    assert.equal(rig.goalsCreated.count, 1)
  })

  test('N2.2 worktrees.create 失败：setup-failed(worktree)，零 followup / 零 goal / 零 attach', async () => {
    for (const code of ['WORKTREE_ALREADY_EXISTS', 'WORKTREE_INVALID_ARGUMENT', 'WORKTREE_TIMEOUT', 'WORKTREE_COMMAND_FAILED']) {
      const rig = await makeControlRig({ createError: code })
      const result = await rig.start({
        guardRunId: rig.runId,
        permissionPreset: 'danger-full-access',
        dshWorktree: { name: rig.branch },
      })

      assert.equal(result.ok, false, `${code}: a failed create must fail the start`)
      assert.match(String(result.cause), /worktree-create-failed/, `${code}: cause must name the step`)
      assert.match(String(result.cause), new RegExp(code), `${code}: the host code must survive verbatim`)

      const meta = rig.meta()
      assert.equal(meta.phase, 'setup-failed', `${code}: run.json.phase`)
      assert.equal(meta.setup.failedStep, 'worktree', `${code}: setup.failedStep`)
      assert.equal(rig.failureCalls.filter(entry => entry.step === 'worktree').length, 1, `${code}: markSetupFailed(worktree)`)
      assert.equal(rig.followups.length, 0, `${code}: no first message`)
      assert.equal(rig.goalsCreated.count, 0, `${code}: no goal`)
      assert.equal(rig.attachCalls.length, 0, `${code}: no supervisor mount`)
      // 没有任何检出被搬进会话。
      assert.equal(rig.workingDirectorySets.length, 0, `${code}: the session must not move anywhere`)
    }
  })

  test('N2.3 同一请求重跑：worktrees.create 累计恒 1（幂等）', async () => {
    const rig = await makeControlRig()
    const first = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!first.ok) assert.fail(`first start failed: ${first.cause}`)
    assert.equal(rig.createRequests.length, 1)

    const second = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      // 复用是一次**新发车**（例如崩溃后重派）：换一个请求 id，重放去重才不会
      // 把「没发过的首条消息」误判成已投递。
      promptRequestId: 'prompt-req-reuse',
    })
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)
    assert.equal(rig.createRequests.length, 1, 'a retry must reuse the recorded checkout, never create a second one')
    assert.equal(rig.meta().worktreePending, false)
  })

  test('N2.3+ 复用不得重复记账：重试只写一条 worktree.created', async () => {
    // 判定表只钉「create 累计恒 1」；这一条钉同一件事的账本面。§4.3 第 4 步说复用是
    // 「直接复用」，第 5 步的 finalize 是给**新建**检出回写的：在复用路径上再跑一次
    // finalize，审计日志就会声称这个检出被创建了两次。
    const rig = await makeControlRig()
    const first = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!first.ok) assert.fail(`first start failed: ${first.cause}`)
    assert.equal(createdEventCount(rig.root), 1)

    const second = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      promptRequestId: 'prompt-req-ledger',
    })
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)

    assert.equal(rig.createRequests.length, 1, 'still exactly one host create')
    assert.equal(createdEventCount(rig.root), 1, 'a reuse must not append a second worktree.created')
  })

  test('N2.3# 复用不得重算基线：run 自己改脏的文件不能变成「本来就脏」', async () => {
    // R2 的重算基线只为**全新干净检出**清洗「源仓脏文件污染」。复用路径上重算，
    // 会把 run 自己刚写的文件吸收进 `baselineDirty`，后续 scope 审计就会误豁免它。
    const rig = await makeControlRig()
    const first = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!first.ok) assert.fail(`first start failed: ${first.cause}`)
    const checkout = rig.created[0]!.path
    assert.deepEqual({ ...(rig.state().baselineDirty ?? {}) }, {}, 'a new clean checkout has no baseline dirt')

    writeFileSync(join(checkout, 'src', 'app.ts'), 'export const changed = 2\n')

    const second = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      promptRequestId: 'prompt-req-baseline',
    })
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)

    assert.deepEqual(
      { ...(rig.state().baselineDirty ?? {}) },
      {},
      "the run's own edit must not be absorbed into the baseline",
    )
  })

  test('N2.3* create→finalize 崩溃窗口：会话日志有记录、台账仍 pending，重试必须补跑 finalize', async () => {
    // §4.3 第 4 步的「直接复用」有一个例外：`worktrees.create` 成功、`finalize` 还没跑完
    // 就崩溃。此时台账仍是 `pending:true`，检出只存在于会话日志里 —— 重试必须把这一笔
    // 账补上，否则这个 run 永远停在「准备中」，而它的检出已经在磁盘上了。
    const rig = await makeControlRig()
    const checkout = join(rig.pool, 'crash-checkout')
    await git(rig.sourceCwd, ['worktree', 'add', '-q', '--detach', checkout, 'HEAD'])
    const record = {
      path: checkout,
      branch: rig.branch,
      baseCommit: await headSha(rig.sourceCwd),
      repositoryRoot: rig.sourceCwd,
    }
    // 上一个进程留下的唯一证据：会话日志里的 `plugin:worktree/created`。
    rig.records.push(record)
    rig.current.cwd = rig.sourceCwd
    assert.equal(rig.meta().worktreePending, true, 'the ledger must still be pending: finalize never ran')
    assert.equal(createdEventCount(rig.root), 0, 'no worktree.created may exist before the retry')

    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!result.ok) assert.fail(`the crash-window retry must succeed: ${result.cause}`)

    assert.equal(rig.createRequests.length, 0, 'the logged checkout must be reused, not created a second time')
    assert.equal(rig.meta().worktreePending, false, 'the retry must write the ledger back')
    assert.equal(rig.state().worktree.path, checkout, 'the ledger must point at the reused checkout')
    assert.equal(createdEventCount(rig.root), 1, 'exactly one worktree.created: the owed finalize ran exactly once')
    assert.equal(rig.calls.filter(entry => entry === 'finalize').length, 1, 'the owed Step 5 must run')
    assert.equal(rig.workingDirectorySets.length, 1, 'the session must be moved into the reused checkout')
    assert.equal(rig.workingDirectorySets[0]!.path, checkout)
    assert.equal(rig.followups.length, 1, 'and then really work there')
  })

  test('N2.3** 源目录是子目录或另一检出时重试仍不重复 finalize', async () => {
    // 复用的归属判据是「同一个**仓库**」，不是「同一个目录」（`docs/23` §1.2 R4）：
    // 源会话可能坐在子目录里，也可能坐在同仓的另一个 linked checkout 里。两种情况都必须
    // 认出这条台账是自己的，于是复用检出、只搬会话，**不再跑**一次 Step 5。
    const rig = await makeControlRig()
    const first = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!first.ok) assert.fail(`first start failed: ${first.cause}`)
    const checkout = rig.created[0]!.path
    assert.equal(createdEventCount(rig.root), 1)
    assert.equal(rig.calls.filter(entry => entry === 'finalize').length, 1)

    const subdir = join(rig.sourceCwd, 'src')
    assert.equal(statSync(subdir).isDirectory(), true, 'the fixture needs a real subdirectory')
    const sibling = join(rig.pool, 'sibling-checkout')
    await git(rig.sourceCwd, ['worktree', 'add', '-q', '--detach', sibling, 'HEAD'])

    for (const [label, cwd] of [['subdir', subdir], ['sibling checkout', sibling]] as const) {
      const setsBefore = rig.workingDirectorySets.length
      // 一次重试就是一个新会话，它此刻所在的目录就是请求里的 cwd。
      rig.current.cwd = cwd
      const result = await rig.start({
        cwd,
        // 侧栏分组（`workspaceRegistry` 按目录精确匹配）是与本格无关的另一道门：
        // 这里要测的是「同仓不同目录仍认出这条台账」，所以不声明工作区归属。
        workspaceId: undefined,
        guardRunId: rig.runId,
        permissionPreset: 'danger-full-access',
        dshWorktree: { name: rig.branch },
        promptRequestId: `prompt-req-${label === 'subdir' ? 'subdir' : 'sibling'}`,
      })
      if (!result.ok) assert.fail(`the retry from the ${label} must succeed: ${result.cause}`)
      assert.equal(rig.createRequests.length, 1, `no second create from the ${label}`)
      assert.equal(createdEventCount(rig.root), 1, `no second worktree.created from the ${label}`)
      assert.equal(rig.calls.filter(entry => entry === 'finalize').length, 1, `finalize must not run again from the ${label}`)
      assert.equal(rig.workingDirectorySets.length, setsBefore + 1, `the session must enter the checkout from the ${label}`)
      assert.equal(rig.workingDirectorySets.at(-1)!.path, checkout, `never the ${label} itself`)
    }
  })

  test('N2.4 复用已有检出必须把会话搬进去：workingDirectory.set 恰 1 次且=检出，followup 1 次', async () => {
    const rig = await makeControlRig()

    // 崩溃窗口的真实形态（§4.3 第 5→7 步之间）：台账已经 finalize、检出真实存在，
    // 而首条消息还没发出去；会话（宿主口径）仍停在源仓。
    const checkout = join(rig.pool, 'reuse-checkout')
    await git(rig.sourceCwd, ['worktree', 'add', '-q', '--detach', checkout, 'HEAD'])
    await finalizeDshWorktreeRun({
      home: rig.home,
      runId: rig.runId,
      created: {
        path: checkout,
        branch: rig.branch,
        baseCommit: await headSha(rig.sourceCwd),
        repositoryRoot: rig.sourceCwd,
      },
    })
    rig.records.push({
      path: checkout,
      branch: rig.branch,
      baseCommit: await headSha(rig.sourceCwd),
      repositoryRoot: rig.sourceCwd,
    })
    rig.current.cwd = rig.sourceCwd
    assert.equal(rig.meta().worktreePending, false)

    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
    })
    if (!result.ok) assert.fail(`reuse start failed: ${result.cause}`)

    assert.equal(rig.createRequests.length, 0, 'the reuse path must not call the host at all')
    assert.equal(rig.workingDirectorySets.length, 1, `exactly one move, got ${JSON.stringify(rig.workingDirectorySets)}`)
    assert.equal(rig.workingDirectorySets[0]!.path, checkout, 'the move must land in the recorded checkout')
    assert.equal(rig.followups.length, 1, 'the session really works: one first message')
  })

  test('N2.5a 检出被删：绝不复用，新建检出且绝不把会话搬进坏目录', async () => {
    const rig = await makeControlRig()
    await rig.start({ guardRunId: rig.runId, permissionPreset: 'danger-full-access', dshWorktree: { name: rig.branch } })
    const broken = await rig.breakCheckout('delete')
    assert.equal(existsSync(broken), false, 'the fixture must really be gone')

    rig.current.cwd = rig.sourceCwd
    const setsBefore = rig.workingDirectorySets.length
    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      promptRequestId: 'prompt-req-rebuild',
    })
    if (!result.ok) assert.fail(`a broken checkout must not fail the start: ${result.cause}`)

    assert.equal(rig.createRequests.length, 2, 'the deleted checkout must NOT be reused')
    const fresh = rig.created[1]!
    assert.notEqual(fresh.path, broken)
    assert.equal(existsSync(fresh.path), true)
    for (const move of rig.workingDirectorySets.slice(setsBefore)) {
      assert.notEqual(move.path, broken, 'the session must never be moved into the broken path')
    }
    assert.equal(rig.followups.length, 2, 'the session still works after rebuilding')
  })

  test('N2.5b 检出换成指向空目录的软链：绝不复用，且绝不把会话搬进去', async () => {
    const rig = await makeControlRig()
    await rig.start({ guardRunId: rig.runId, permissionPreset: 'danger-full-access', dshWorktree: { name: rig.branch } })
    const broken = await rig.breakCheckout('empty')
    assert.equal(lstatSync(broken).isSymbolicLink(), true)

    rig.current.cwd = rig.sourceCwd
    const setsBefore = rig.workingDirectorySets.length
    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      promptRequestId: 'prompt-req-rebuild',
    })
    if (!result.ok) assert.fail(`a symlinked empty dir must not fail the start: ${result.cause}`)

    assert.equal(rig.createRequests.length, 2, 'an empty directory is not a checkout and must not be reused')
    for (const move of rig.workingDirectorySets.slice(setsBefore)) assert.notEqual(move.path, broken)
    assert.notEqual(rig.checkoutPath(), broken)
    assert.equal(existsSync(rig.checkoutPath()), true, 'the session must end up in a real new checkout')
  })

  test('N2.5c 检出换成指向另一 git 仓库的软链：绝不复用，且绝不把会话搬进去', async () => {
    const rig = await makeControlRig()
    await rig.start({ guardRunId: rig.runId, permissionPreset: 'danger-full-access', dshWorktree: { name: rig.branch } })
    const broken = await rig.breakCheckout('foreign')
    assert.equal(lstatSync(broken).isSymbolicLink(), true)

    rig.current.cwd = rig.sourceCwd
    const setsBefore = rig.workingDirectorySets.length
    const result = await rig.start({
      guardRunId: rig.runId,
      permissionPreset: 'danger-full-access',
      dshWorktree: { name: rig.branch },
      promptRequestId: 'prompt-req-rebuild',
    })
    if (!result.ok) assert.fail(`a foreign checkout must not fail the start: ${result.cause}`)

    assert.equal(rig.createRequests.length, 2, 'another repository is not this run and must not be reused')
    for (const move of rig.workingDirectorySets.slice(setsBefore)) assert.notEqual(move.path, broken)
    // 最终工作目录必须是一个真实的新检出，而不是那条软链。
    assert.notEqual(rig.checkoutPath(), broken)
    assert.equal(existsSync(rig.checkoutPath()), true, 'the session must end up in a real new checkout')
  })

  test('N2.6 冷启按 effectiveCwd 恢复；检出被删时 L2/L1/子会话零挂载且状态卡 worktreeMissing', async () => {
    const rig = await dshRig('20261129-req-n26')
    const l2 = 'req-n26-l2'
    const child = 'req-n26-child'
    const l1 = 'session-anchor-req-n26'
    for (const id of [l2, child, l1]) mounted.add(id)
    bindRunSession(rig.root, l2)
    writeL1Card(rig.home, l1, rig.created.path, {
      worktreeBranch: `guard/${rig.runId}`,
      repositoryRoot: rig.sourceCwd,
    })
    rmSync(rig.created.path, { recursive: true, force: true })
    assert.equal(existsSync(rig.created.path), false, 'the fixture checkout must really be gone')

    const parentAgent = agentHarness()
    const parentFace = { id: l2, session: { id: l2, header: { cwd: rig.sourceCwd } }, ctx: parentAgent.ctx }
    const childAgent = agentHarness()
    const childFace = {
      id: child,
      session: { id: child, header: { cwd: rig.sourceCwd, origin: 'subagent', parentSession: l2 } },
      ctx: childAgent.ctx,
    }
    const l1Agent = agentHarness()
    const l1Face = { id: l1, session: { id: l1, header: { cwd: rig.sourceCwd } }, ctx: l1Agent.ctx }
    const goals = { creates: 0 }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      workingDirectory: {
        get: (session: { readonly id?: string } | undefined) =>
          (session?.id === l1 ? rig.sourceCwd : rig.created.path),
      },
      goals: { get: () => undefined, create: () => { goals.creates += 1 } },
      agents: { get: (id: string) => (id === l2 ? parentFace : id === child ? childFace : id === l1 ? l1Face : undefined) },
    })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: parentFace })
    await watcher.created[0]!({ agent: childFace })
    await watcher.created[0]!({ agent: l1Face })
    await quiet()

    // 零挂载：三个会话都没有任何提示面 / 监听 / 工具护栏。
    assert.equal(attachedSupervisorFor(l2, rig.runId), undefined, 'no L2 mount')
    assert.equal(attachedL1For(l2), undefined)
    assert.equal(attachedL1For(child), undefined, 'a child must not inherit a source-project boundary')
    assert.equal(attachedL1For(l1), undefined, 'no L1 mount')
    assert.equal(goals.creates, 0, 'a missing checkout must never arm a goal')
    for (const agent of [parentAgent, childAgent, l1Agent]) {
      assert.deepEqual(
        { sections: agent.sections.length, contexts: agent.contexts.length, guards: agent.guards.length, hooks: Object.keys(agent.hooks) },
        { sections: 0, contexts: 0, guards: 0, hooks: [] },
      )
    }
    // 必须可诊断：三条跳过各留一条 warn，且点名丢失的目录。
    assert.equal(watcher.warns.length, 3, JSON.stringify(watcher.warns))
    for (const warn of watcher.warns) {
      assert.match(warn, /is missing|missing/, warn)
      assert.match(warn, new RegExp(rig.created.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), warn)
    }
    // 状态卡仍然可读，并明确标记缺失。
    const summary = await findSupervisorRun(rig.created.path, l2, rig.home)
    assert.ok(summary !== null, 'a missing checkout must still render its card')
    assert.equal(summary.worktreeMissing, true)
    assert.equal(summary.worktreePath, rig.created.path)
  })

  test('N2.6+ 同一夹具、检出未删：L2 挂载、L1 卡恢复、子会话继承边界，worktreeMissing 不置真', async () => {
    // 判据必须是「目录在 → 恢复正常」，否则一个「一律不挂载」的实现也能过 N2.6 的负例。
    // 磁盘状态与 N2.6 完全相同，唯一的差别是检出还在。
    const rig = await dshRig('20261129-req-n26-ok')
    const l2 = 'req-n26-ok-l2'
    const child = 'req-n26-ok-child'
    const l1 = 'session-anchor-req-n26-ok'
    for (const id of [l2, child, l1]) mounted.add(id)
    bindRunSession(rig.root, l2)
    writeL1Card(rig.home, l1, rig.created.path, {
      worktreeBranch: `guard/${rig.runId}`,
      repositoryRoot: rig.sourceCwd,
    })
    assert.equal(existsSync(rig.created.path), true, 'this fixture keeps its checkout on purpose')

    const parentAgent = agentHarness()
    const parentFace = { id: l2, session: { id: l2, header: { cwd: rig.sourceCwd } }, ctx: parentAgent.ctx }
    const childAgent = agentHarness()
    const childFace = {
      id: child,
      session: { id: child, header: { cwd: rig.sourceCwd, origin: 'subagent', parentSession: l2 } },
      ctx: childAgent.ctx,
    }
    const l1Agent = agentHarness()
    const l1Face = { id: l1, session: { id: l1, header: { cwd: rig.sourceCwd } }, ctx: l1Agent.ctx }
    const goals = { creates: 0 }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      workingDirectory: {
        get: (session: { readonly id?: string } | undefined) =>
          (session?.id === l1 ? rig.sourceCwd : rig.created.path),
      },
      goals: { get: () => undefined, create: () => { goals.creates += 1 } },
      agents: { get: (id: string) => (id === l2 ? parentFace : id === child ? childFace : id === l1 ? l1Face : undefined) },
    })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: parentFace })
    await watcher.created[0]!({ agent: childFace })
    await watcher.created[0]!({ agent: l1Face })
    await quiet()

    // ① L2：挂载真的发生在检出里，且动态状态块被装到 L2 会话上。
    assert.ok(attachedSupervisorFor(l2, rig.runId) !== undefined, 'the L2 run must be restored in its checkout')
    assert.ok(parentAgent.contexts.length >= 1, 'the L2 mount must install its dynamic state block')
    assert.ok(parentAgent.guards.length >= 1, 'the L2 mount must install its tool guard')

    // ② L1：规则卡按卡片记录的检出恢复（而不是按 header 的源仓）。
    assert.ok(attachedL1For(l1) !== undefined, 'the L1 rule card must be restored')
    assert.ok(
      l1Agent.contexts.length + l1Agent.sections.length >= 1,
      'the L1 mount must declare its frozen card again after a cold start',
    )

    // ③ 子会话：沿 parentSession 继承所属 L2 的边界护栏（上下文 + 工具护栏）。
    assert.ok(childAgent.contexts.length >= 1, 'a child must inherit the boundary context')
    assert.ok(childAgent.guards.length >= 1, 'a child must inherit the boundary tool guard')

    // ④ 可诊断性：健康冷启不留任何「跳过恢复」的 warn。
    assert.deepEqual(watcher.warns, [], 'a healthy cold start must not report a skipped restore')

    // ⑤ 状态卡：目录在，就绝不能标成缺失（`undefined`，不是 `false`：字段是可选的）。
    const summary = await findSupervisorRun(rig.created.path, l2, rig.home)
    assert.ok(summary !== null, 'a live run must render its card')
    assert.equal(summary.worktreeMissing, undefined, 'an existing checkout must not be flagged missing')
  })

  test('N2.7 已 finalize 但检出被删：anchor.start 硬拒 directory is missing，零副作用且 run.json 逐字节不变', async () => {
    const ops = await bootChannel({ worktrees: true })
    const runId = 'req-n27'
    const root = await prepareDshRun(ops, runId)
    const checkout = join(ops.pool, 'n27-checkout')
    await git(ops.cwd, ['worktree', 'add', '-q', '-b', `guard/${runId}`, checkout, 'HEAD'])
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: checkout, branch: `guard/${runId}`, baseCommit: await headSha(ops.cwd), repositoryRoot: ops.cwd },
    })
    rmSync(checkout, { recursive: true, force: true })
    assert.equal(existsSync(checkout), false)

    const runJsonBefore = bytesOf(join(root, 'run.json'))
    const reply = await startAnchorL2(ops, runId)
    const refused = failure(reply)
    assert.equal(refused.code, REDLINE_ERROR.badRequest, JSON.stringify(reply))
    assert.match(refused.message, /directory is missing/)

    assert.equal(ops.creates.length, 0, 'no session may be created')
    assert.equal(ops.worktreeRequests.length, 0, 'no checkout may be created')
    assert.equal(sameBytes(bytesOf(join(root, 'run.json')), runJsonBefore), true, 'run.json must not change')
  })

  test('N2.8 已 finalize 但检出被换成异仓：anchor.start 硬拒 another repository，同样零副作用', async () => {
    const ops = await bootChannel({ worktrees: true })
    const runId = 'req-n28'
    const root = await prepareDshRun(ops, runId)
    const checkout = join(ops.pool, 'n28-checkout')
    await git(ops.cwd, ['worktree', 'add', '-q', '-b', `guard/${runId}`, checkout, 'HEAD'])
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: checkout, branch: `guard/${runId}`, baseCommit: await headSha(ops.cwd), repositoryRoot: ops.cwd },
    })
    const foreign = await gitRepo()
    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(foreign, checkout, 'dir')

    const runJsonBefore = bytesOf(join(root, 'run.json'))
    const reply = await startAnchorL2(ops, runId)
    const refused = failure(reply)
    assert.equal(refused.code, REDLINE_ERROR.badRequest, JSON.stringify(reply))
    assert.match(refused.message, /another repository/)

    assert.equal(ops.creates.length, 0)
    assert.equal(ops.worktreeRequests.length, 0)
    assert.equal(sameBytes(bytesOf(join(root, 'run.json')), runJsonBefore), true)
  })

  test('N2.9 台账损坏不得当可复用：tasks.json 被删 → guard.preflight 红「台账已损坏」，anchor.start 拒', async () => {
    const ops = await bootChannel({ worktrees: true })
    const runId = 'req-n29'
    const root = await prepareDshRun(ops, runId)
    // 「可复用」的前提是一个已 finalize 的检出；然后把台账弄坏。
    const checkout = join(ops.pool, 'n29-checkout')
    await git(ops.cwd, ['worktree', 'add', '-q', '-b', `guard/${runId}`, checkout, 'HEAD'])
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: checkout, branch: `guard/${runId}`, baseCommit: await headSha(ops.cwd), repositoryRoot: ops.cwd },
    })
    rmSync(join(root, 'tasks.json'), { force: true })
    assert.equal(existsSync(join(root, 'tasks.json')), false)

    const report = value(await ops.call({
      op: 'guard.preflight',
      sessionId: ops.sessionId,
      runId,
      worktree: true,
      tasks: [],
      probes: [],
    })) as { checks: { id: string, level: string, detail: string }[] }
    const worktreeCheck = report.checks.find(entry => entry.id === 'worktree.service')
    assert.ok(worktreeCheck !== undefined, JSON.stringify(report.checks.map(entry => entry.id)))
    assert.equal(worktreeCheck.level, 'red', JSON.stringify(worktreeCheck))
    assert.match(worktreeCheck.detail, /台账已损坏/, JSON.stringify(worktreeCheck))

    // 跨入口一致：同一磁盘状态，anchor.start 也不能把会话发出去。
    const reply = await startAnchorL2(ops, runId)
    assert.equal(reply.ok, false, 'a damaged ledger must never be reused')
    assert.equal(ops.creates.length, 0, 'and never creates a session')
  })

  test('N2.10a dsh 模式：坏检出时 merge.preview / merge.apply 均 badRequest 且零 git 写调用', async () => {
    await mergeRejectCase('dsh', 'foreign')
  })

  test('N2.10b dsh 模式：检出换成空目录时合并入口同样硬拒', async () => {
    await mergeRejectCase('dsh', 'empty')
  })

  test('N2.10c plugin 模式：坏检出时 merge.preview / merge.apply 均 badRequest 且零 git 写调用', async () => {
    await mergeRejectCase('plugin', 'foreign')
  })

  test('N2.10d plugin 模式：检出换成空目录时合并入口同样硬拒', async () => {
    await mergeRejectCase('plugin', 'empty')
  })
})

/**
 * N2.10 的共用夹具：一个已完工的 run、一个真实的 feature 提交、活会话处于
 * 「header=源仓、workingDirectory=检出」的真实运行态；先取一次健康 preview 的 token，
 * 再把检出换成坏目录，然后要求两条合并入口都硬拒且 git 写命令 0 次。
 */
async function mergeRejectCase(mode: 'dsh' | 'plugin', breakage: 'empty' | 'foreign'): Promise<void> {
  const ops = await bootChannel({ worktrees: true })
  const runId = `20261129-req-n210-${mode}-${breakage}`
  const sourceBranch = `guard/${runId}`

  let checkout: string
  let root: string
  if (mode === 'dsh') {
    const pool = tempRoot('req-n210-pool-')
    root = await prepareDshRun(ops, runId, { worktreeFrom: 'dev' })
    checkout = join(pool, 'checkout')
    await git(ops.cwd, ['worktree', 'add', '-q', '-b', sourceBranch, checkout, 'dev'])
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: checkout, branch: sourceBranch, baseCommit: await git(ops.cwd, ['rev-parse', 'dev']), repositoryRoot: ops.cwd },
    })
  } else {
    const prepared = await prepareGuardRun(ops.cwd, {
      ...CARD,
      tasks: TASKS,
      worktree: true,
      worktreeMode: 'plugin',
      dshHome: ops.home,
      runId,
    })
    root = prepared.root
    checkout = join(ops.cwd, '.guard', 'worktrees', runId)
    assert.equal(existsSync(checkout), true, 'the plugin fixture must really create its checkout')
    assert.ok(existsSync(join(prepared.root, 'tasks.json')))
  }

  // 一个真实的 feature 提交：preview 有东西可合并。
  writeFileSync(join(checkout, 'feature.txt'), 'feature\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'feature commit'])

  bindRunSession(root, ops.sessionId)
  finishRun(root)

  // 真实运行态：header 永留源仓，运动会话在检出里。
  ops.live.cwd = checkout

  const healthy = await ops.call({
    op: 'guard.merge.preview',
    sessionId: ops.sessionId,
    runId,
    targetBranch: 'dev',
  })
  const healthyValue = value(healthy) as { canMerge?: boolean, mergeToken?: string, reasonCode?: string }
  assert.equal(healthyValue.canMerge, true, `healthy preview must be ready: ${JSON.stringify(healthyValue)}`)
  const token = healthyValue.mergeToken
  assert.equal(typeof token, 'string')

  // 破坏检出：换成空目录软链 / 异仓软链。
  rmSync(checkout, { recursive: true, force: true })
  let foreignRepo: string | undefined
  let foreignRefsBefore = ''
  let foreignStatusBefore = ''
  if (breakage === 'empty') {
    const target = tempRoot('req-n210-empty-')
    mkdirSync(target, { recursive: true })
    symlinkSync(target, checkout, 'dir')
  } else {
    const foreign = await gitRepo()
    symlinkSync(foreign, checkout, 'dir')
    foreignRepo = foreign
    // 异仓也是一个必须毫发无伤的受害仓：合并入口连它的 ref 都不许动。
    foreignRefsBefore = await git(foreign, ['for-each-ref', '--format=%(refname) %(objectname)'])
    foreignStatusBefore = await git(foreign, ['status', '--porcelain'])
  }

  const ledgerBefore = treeSnapshot(root)
  const targetHeadBefore = await git(ops.cwd, ['rev-parse', 'refs/heads/dev'])
  const sourceHeadBefore = await git(ops.cwd, ['rev-parse', `refs/heads/${sourceBranch}`])

  // 先证明拦截器真的在工作：健康预览那一段必须已经记到 git 调用，
  // 否则下面「写命令 0 次」可能只是「一条都没记到」。
  assert.ok(gitCalls.log.length > 0, `the git interceptor must record real calls: ${JSON.stringify(gitCalls.log)}`)
  gitCalls.log.length = 0

  const preview = await ops.call({
    op: 'guard.merge.preview',
    sessionId: ops.sessionId,
    runId,
    targetBranch: 'dev',
  })
  const previewError = failure(preview)
  assert.equal(previewError.code, REDLINE_ERROR.badRequest, `preview: ${JSON.stringify(preview)}`)
  // 必须可诊断：拒绝要把「检出」这件事说出来，而不是一句通用的 bad request。
  assert.match(previewError.message, /worktree|检出/i, `preview message: ${previewError.message}`)

  const apply = await ops.call({
    op: 'guard.merge.apply',
    sessionId: ops.sessionId,
    runId,
    targetBranch: 'dev',
    mergeToken: token,
    confirm: 'merge',
  })
  const applyError = failure(apply)
  assert.equal(applyError.code, REDLINE_ERROR.badRequest, `apply: ${JSON.stringify(apply)}`)
  assert.match(applyError.message, /worktree|检出/i, `apply message: ${applyError.message}`)

  // 判据：被测窗口内没有任何会改仓库的 git 子命令。
  assert.deepEqual(gitWriteCalls(), [], `a rejected merge must run zero git writes: ${JSON.stringify(gitWriteCalls())}`)

  // 零写入的旁证：整本台账（含 state.jsonl）逐字节不变、两个 ref 都没有前进。
  assert.equal(treeSnapshot(root), ledgerBefore, 'the run ledger changed during a refused merge')
  assert.equal(await git(ops.cwd, ['rev-parse', 'refs/heads/dev']), targetHeadBefore, 'target ref moved')
  assert.equal(await git(ops.cwd, ['rev-parse', `refs/heads/${sourceBranch}`]), sourceHeadBefore, 'source ref moved')
  // 异仓也必须毫发无伤：一个把「坏软链」当成目标仓的实现在这里会动它的 ref。
  if (foreignRepo !== undefined) {
    assert.equal(
      await git(foreignRepo, ['for-each-ref', '--format=%(refname) %(objectname)']),
      foreignRefsBefore,
      'the foreign repository must not be touched either',
    )
    assert.equal(await git(foreignRepo, ['status', '--porcelain']), foreignStatusBefore, 'the foreign worktree must stay clean')
  }
  // 会话没有被搬进坏目录。
  assert.equal(ops.workingDirectorySets.every(entry => entry.path !== checkout), true)
}

/**
 * N8 · 可选宿主 `forgePanel` 点亮（T1，`docs/23` §4.1）—— 通道级端到端。
 *
 * 与编排级 `T1-B*` 的分工：那组直接驱动 `control.start`，这一组走**真实入口**
 * `anchor.start`（L1）与完整 RPC 通道，证明 `dshWorktree` 从通道到编排一路不被改写、
 * 且面板失败/缺失都不改变建树结果。
 *
 *   N8.1 L1 + worktree:true + 面板存在 ⇒ `requestWorktree` 恰 1 次、先于 create、
 *        参数 `(session, 'refs/heads/dev', null, signal)`；成功路径零 cancel。
 *   N8.2 无面板 ⇒ 同一条 L1 发车照常成功（旧宿主逐字不变）。
 *   N8.3 L2 create 失败 ⇒ `cancelWorktree` 恰 1 次；通道错误仍以原
 *        `worktree-create-failed:<code>` 为原因，零挂载 / 零 goal。
 */
describe('N8 · 可选 forgePanel 点亮（T1）', () => {
  test('N8.1 L1 发车：requestWorktree 先于 create，参数为 (session, refs/heads/dev, null, signal)', async () => {
    const ops = await bootChannel({ worktrees: true, forge: true })
    value(await startAnchorL1(ops, {
      guardTier: 'side-eval',
      operationId: 'req-n81',
      worktree: true,
      worktreeFrom: 'dev',
    }))

    assert.equal(ops.forgeRequests.length, 1, JSON.stringify(ops.forgeRequests))
    const request = ops.forgeRequests[0]!
    assert.equal(typeof request.session, 'object', 'the host session object is passed, never a string id')
    assert.notEqual(request.session, null)
    assert.equal(request.from, 'refs/heads/dev', 'a local base branch becomes a full ref')
    assert.equal(request.name, null, 'L1 never invents a branch name; the host generates it')
    assert.ok(request.signal instanceof AbortSignal)

    const announce = ops.calls.indexOf('forge-request')
    const create = ops.calls.indexOf('create')
    assert.ok(announce >= 0 && create >= 0)
    assert.ok(announce < create, `the panel is announced before the checkout: ${JSON.stringify(ops.calls)}`)
    assert.equal(ops.forgeCancels.length, 0, 'a successful start is never cancelled')
    assert.equal(ops.worktreeRequests.length, 1)
  })

  test('N8.2 无 forgePanel 宿主：L1 发车照常成功，零面板调用（兼容路径）', async () => {
    const ops = await bootChannel({ worktrees: true })
    const started = value(await startAnchorL1(ops, {
      guardTier: 'side-eval',
      operationId: 'req-n82',
      worktree: true,
      worktreeFrom: 'dev',
    }))

    assert.equal(ops.worktreeRequests.length, 1, 'the checkout is still created')
    assert.equal(ops.created.length, 1)
    assert.equal(ops.forgeRequests.length, 0)
    assert.equal(ops.forgeCancels.length, 0)
    const card = anchorCardOf(ops, String(started.sessionId))
    assert.equal(card.cwd, ops.created[0]!.path, 'the L1 card still lands on the checkout')
  })

  test('N8.3 L2 create 失败：cancel 恰 1 次，通道原因仍是原 worktree-create-failed', async () => {
    const ops = await bootChannel({ worktrees: true, forge: true })
    const runId = 'req-n83'
    await prepareDshRun(ops, runId)
    ops.createError = 'WORKTREE_TIMEOUT'

    const error = failure(await startAnchorL2(ops, runId))
    assert.equal(error.code, REDLINE_ERROR.internal)
    assert.match(error.message, /worktree-create-failed:WORKTREE_TIMEOUT/, 'the host cause survives the cancel')

    assert.equal(ops.forgeRequests.length, 1, 'the request was made before the failed create')
    assert.equal(ops.forgeCancels.length, 1, 'the dangling request is withdrawn exactly once')
    assert.equal(ops.created.length, 0, 'no checkout on disk')
    assert.equal(ops.attachments.length, 0, 'never half-attached')
    assert.equal(ops.goalCreates.count, 0, 'never arms a goal')
  })
})

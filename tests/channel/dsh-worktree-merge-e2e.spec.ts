/**
 * W12 · 端到端集成与 6 类对抗验收（`docs/24` §3 W12 行 + §4 矩阵 12 行）。
 *
 * 为什么这些断言值得写：前面每张卡都只证明了自己那一层 —— W03 的台账、W04 的
 * 七步时序、W05 的三条入口、W08 的合并引擎、W09 的两个 op。v4.1 要消灭的失败
 * 模式全都长在**接缝**上，而接缝只有把整条链一次性跑起来才会露出来：
 *
 *   1. **闭环**：`guard.prepare(worktreeMode:'dsh')` 只登记意图；`worktrees.create`
 *      才真的建检出；`finalizeDshWorktreeRun` 才把台账指过去；完工后
 *      `guard.merge.preview` → `guard.merge.apply` 才把分支合回 `dev` / `main`。
 *      中间任何一环没接上，链条都会断在"审核通过但合不回去"。
 *   2. **A1 失败不半挂**：建树失败必须 `setup-failed(worktree)`，且绝不发首条
 *      消息、绝不动 goal —— 否则留下一个跑在源仓库里的僵尸会话。
 *   3. **A2 源仓脏文件不污染基线**：`prepare` 时记下的是**源仓**的脏文件（那只是
 *      占位），`finalize` 必须在全新检出里重算成 `{}`，否则第一个任务的 scope
 *      审计会把别人的脏文件算成"预先存在的改动"。
 *   4. **A3/A4 零改动**：冲突与脏目标都必须零字节改动、零 ref 移动 —— 这是合并
 *      引擎存在的全部理由。
 *   5. **A5 不切用户分支**：`dev` 未检出时必须走 `commit-tree` + CAS `update-ref`，
 *      绝不 `checkout` 到用户主仓。
 *   6. **A6 零越权**：整份 e2e 的 git argv 里 `push`/`tag`/`reset`/`clean`/
 *      `checkout`/`branch`/`worktree remove` 恒为 0。
 *   7. **C1 冷启**：L1 卡 + `agent/created` 必须挂到 `created.path`；目录被删后
 *      零挂载 + 一条 warn（绝不静默回落源仓库）。
 *   8. **C2 未完成/未确认**：`status:'active'` 或缺少 `confirm:'merge'` 必须硬拒
 *      且零写入。
 *
 * 夹具全是真的：真实 `mkdtemp` git 仓（`main` + `dev`，`dev` 可检出在独立
 * worktree）、真实 `git worktree add`（池在仓库之外，R4 禁止硬编码
 * `.agents/worktrees`）、真实 plugin-data 台账、真实 `git merge-tree` /
 * `--no-ff` 合并。所有 op 都走**真实注册的路由**（`watchRedlineChannel` 捕获），
 * 所以「已验证」「已合并」都是真的落盘事实。
 *
 * A6 的记录器：把 `git` 变成一个记录 argv 再 `exec` 真 git 的 shim，只在**产品
 * 代码**的调用窗口内生效（夹具/断言自己的 git 命令显式绕过 shim）。这样一来
 * 「整份 e2e 累计的 argv」就是插件自己跑过的 argv，`tag -l` 之类断言用的命令
 * 不会把自己算进违规计数里。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeAll, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { stableFingerprint } from '../../src/redline/manifest'
import { RUNTIME_ANCHOR_NAME } from '../../src/shared/redline-carrier'
import { finalizeDshWorktreeRun, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import {
  attachedL1For, forgetSessionAttachments, watchSessionGuards,
} from '../../src/host/goal-supervisor/attach'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'
import type { GuardEvent, GuardState, RunMeta } from '../../src/host/goal-supervisor/schema'

// ── the git argv recorder (A6) ───────────────────────────────────────────────

/**
 * The real PATH, captured before this file ever touches it.
 *
 * Every fixture and assertion command runs with EXACTLY this PATH, so the recorder
 * below only ever sees the argv of the code under test.
 */
const ORIGINAL_PATH: string = process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'

interface GitOut { readonly stdout: string }
type GitExec = (file: string, args: readonly string[], options: {
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
}) => Promise<GitOut>
const runGit = promisify(execFile) as unknown as GitExec

const roots: string[] = []
/** Session ids this file mounts, so the process-wide attachment maps stay clean. */
const mounted = new Set<string>()

let recorderRoot = ''
let argvLog = ''

/**
 * A `git` that appends its argv, then runs the real binary.
 *
 * `printf` with a tab separator keeps the parser trivial and survives the Chinese
 * paths of this repository; every argument this suite passes is single-line.
 */
const SHIM_LINES: readonly string[] = [
  '#!/bin/sh',
  '{',
  '  printf \'C\\t%s\\n\' "$PWD"',
  '  for a in "$@"; do printf \'A\\t%s\\n\' "$a"; done',
  '  printf \'E\\n\'',
  '} >> "$DSH_GIT_ARGV_LOG"',
  'exec /usr/bin/git "$@"',
  '',
]

beforeAll(() => {
  recorderRoot = mkdtempSync(join(tmpdir(), 'w12-recorder-'))
  argvLog = join(recorderRoot, 'argv.log')
  writeFileSync(argvLog, '')
  const bin = join(recorderRoot, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), SHIM_LINES.join('\n'), { mode: 0o755 })
})

/** Route every `git` the PRODUCT spawns through the recorder. */
function enableRecorder(): void {
  process.env.DSH_GIT_ARGV_LOG = argvLog
  process.env.PATH = `${join(recorderRoot, 'bin')}:${ORIGINAL_PATH}`
}

function disableRecorder(): void {
  process.env.PATH = ORIGINAL_PATH
}

interface Recorded {
  readonly cwd: string
  readonly argv: readonly string[]
}

/** Every invocation the product made so far, oldest first. */
function recordedCalls(): Recorded[] {
  let text = ''
  try { text = readFileSync(argvLog, 'utf8') } catch { return [] }
  const calls: Recorded[] = []
  let cwd = ''
  let argv: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('C\t')) {
      cwd = line.slice(2)
      argv = []
      continue
    }
    if (line.startsWith('A\t')) {
      argv.push(line.slice(2))
      continue
    }
    if (line === 'E') {
      calls.push({ cwd, argv })
      cwd = ''
      argv = []
    }
  }
  return calls
}

/** `subcommand → count` over one slice of the record. */
function subcommandCounts(calls: readonly Recorded[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const call of calls) {
    const command = call.argv[0] ?? '(none)'
    counts[command] = (counts[command] ?? 0) + 1
  }
  return counts
}

/** The subcommands a local, human-confirmed merge must never run (`docs/24` §4 row 12). */
const FORBIDDEN: readonly string[] = ['push', 'tag', 'reset', 'clean', 'checkout', 'branch']

function forbiddenCalls(calls: readonly Recorded[]): readonly string[] {
  return calls
    .filter(call => FORBIDDEN.includes(call.argv[0] ?? ''))
    .map(call => call.argv.join(' '))
}

function worktreeRemovals(calls: readonly Recorded[]): readonly string[] {
  return calls
    .filter(call => call.argv[0] === 'worktree' && call.argv[1] === 'remove')
    .map(call => call.argv.join(' '))
}

// ── test-owned git (bypasses the recorder on purpose) ────────────────────────

/**
 * `git` for the fixture and for every "unchanged" claim.
 *
 * `PATH` is set explicitly to the ORIGINAL one, so neither the recorder's shim nor
 * a leftover `process.env.PATH` mutation can leak a test command into A6's tally.
 * No `push`/`tag`/`reset`/`clean`/`checkout`/`branch` is ever used here: branches
 * are born from `init -b` / `worktree add -b` / `update-ref`, precisely so that
 * A6's zero-count is a real fact rather than an artifact of scoping.
 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await runGit('git', args, { cwd, env: { ...process.env, PATH: ORIGINAL_PATH } })
  return stdout.trim()
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

afterEach(() => {
  disableRecorder()
  for (const id of mounted) forgetSessionAttachments(id)
  mounted.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// ── the real repository ─────────────────────────────────────────────────────

/**
 * A real repository: one commit on `main`, `f.txt` (the conflict line), plus `dev`.
 *
 * `dev` is created through `worktree add -b`, never `git branch`: the recorder is
 * armed for the whole run, and A6 asserts `branch` is never called.
 */
async function gitRepo(root: string, devCheckedOut: boolean): Promise<{ readonly cwd: string, readonly devWorktree: string }> {
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.email', 'w12@test')
  await git(cwd, 'config', 'user.name', 'w12')
  await git(cwd, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  writeFileSync(join(cwd, 'f.txt'), 'line-1\nline-2\n')
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const base = 1\n')
  await git(cwd, 'add', '.')
  await git(cwd, 'commit', '-qm', 'base')
  const devWorktree = join(root, 'wt-dev')
  if (devCheckedOut) {
    await git(cwd, 'worktree', 'add', '-q', '-b', 'dev', devWorktree, 'main')
  } else {
    // A branch that exists but is checked out NOWHERE (matrix row 11).
    await git(cwd, 'update-ref', 'refs/heads/dev', await git(cwd, 'rev-parse', 'main'))
  }
  return { cwd, devWorktree: devCheckedOut ? devWorktree : '' }
}

// ── the host boot ───────────────────────────────────────────────────────────

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface SurfaceEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
}

interface BootOptions {
  /** `false` leaves `dev` checked out nowhere (A5 / matrix row 11). */
  readonly devCheckedOut?: boolean
  /** Error code the fake host returns from `worktrees.create` (A1). */
  readonly createError?: string
}

interface Ops {
  readonly ctx: Context
  readonly root: string
  readonly home: string
  readonly cwd: string
  /** The host's worktree pool: outside the repository, like DSH's real one. */
  readonly pool: string
  /** The checkout `dev` lives in ('' when it is checked out nowhere). */
  readonly devWorktree: string
  readonly sessionId: string
  /** Every `agents.create` payload. */
  readonly creates: Record<string, unknown>[]
  /** Every `worktrees.create` request the fake host received. */
  readonly worktreeRequests: Record<string, unknown>[]
  /** Every checkout the fake host REALLY created, in order. */
  readonly created: DshCreatedWorktree[]
  /** Every first message sent to a child session. */
  readonly followups: { readonly sessionId: string, readonly message: unknown }[]
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
  setCreateError(code: string | undefined): void
  createAttempts(): number
  goalCreates(): number
  /**
   * Move the live session into `path`, the way the HOST does after it created a
   * DSH worktree (`workingDirectory.set`). The plugin never performs this move
   * itself; a card that reads the effective directory needs it done.
   */
  moveInto(path: string): void
}

const CARD = {
  task: '把 v4.1 工作树与合并确认跑通',
  goal: '端到端闭环与 6 类对抗全部通过',
  acceptance: '所有任务 DONE',
  discipline: '只做本地 --no-ff 合并，不 push、不 tag',
} as const
const TASKS = 'T1 | 落盘 | 文件存在 | src/**'
const HUMAN_TASK = '继续完成当前任务'
const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'

/**
 * Boot the REAL entry over recording fakes for the host services it consumes.
 *
 * `worktrees.create` is the only fake that has to be more than a spy: it really
 * runs `git worktree add -b <name> <pool>/<name> <from>` and returns the four
 * fields the host promises, because every downstream assertion ("finalize moved
 * the ledger", "the merge landed on this branch") has to be a real git fact.
 */
async function boot(options: BootOptions = {}): Promise<Ops> {
  const root = tempRoot('w12-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const pool = join(root, 'pool')
  mkdirSync(pool, { recursive: true })
  const repo = await gitRepo(root, options.devCheckedOut !== false)

  enableRecorder()

  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  const created: DshCreatedWorktree[] = []
  const followups: { readonly sessionId: string, readonly message: unknown }[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const liveAgents = new Map<string, unknown>()
  const goals = { creates: 0 }
  let createError = options.createError
  let createAttempts = 0
  const capturedThroughSeq: number | null = 12
  const surface: SurfaceEvent[] = [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]

  const systemPrompt = {
    section(_contribution: Record<string, unknown>): unknown { return () => undefined },
    context(_contribution: Record<string, unknown>): unknown { return () => undefined },
  }
  /** One agent ctx: the frozen card registers a section, the supervisor registers hooks. */
  const agentCtxOf = (): {
    preset: string
    get(name: string): unknown
    on(event: string, handler: (...args: unknown[]) => unknown): () => void
  } => ({
    preset: 'preset-a',
    get(name: string) { return name === 'systemPrompt' ? systemPrompt : undefined },
    on(_event: string, _handler: (...args: unknown[]) => unknown) { return () => undefined },
  })

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => undefined } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = createSession(ctx, undefined, { meta: { cwd: repo.cwd } })
  const sessionId = sourceSession.id as unknown as string

  const sourceAgent = {
    id: sessionId,
    session: sourceSession,
    ctx,
    options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup(message: unknown) { this.inbox.nextTurn.push(message) },
  }

  ctx.provide('sessionQuery', {
    // A closed turn for every session: every guard write needs a turn boundary.
    async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return {
        session: { id },
        inheritedEventCount: 0,
        capturedThroughSeq,
        events: structuredClone(surface),
      }
    },
    async readSession(id: string) {
      if (id === sessionId) return { session: { id }, events: [] }
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
    async observeSession(id: string) {
      if (id === sessionId) return { events: [] }
      return { events: [] }
    },
  })

  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels() { return [{ id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      if (provider !== 'provider-a' || model !== 'model-a') throw new Error('unknown model')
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
      return { path: repo.cwd, async attachSession(_sessionId: string) { /* grouping only */ } }
    },
  })

  // A DSH checkout is entered by the HOST, never by this plugin: the service is
  // here only so the historical plugin path would still have somewhere to go.
  let effectiveCwd: string | undefined
  ctx.provide('workingDirectory', {
    get(_session: unknown) { return effectiveCwd },
    async set(_agent: unknown, path: string) {
      effectiveCwd = path
      return path
    },
  })

  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', systemPrompt)

  ctx.provide('goals', {
    get(_agent: unknown) { return undefined },
    create(_agent: unknown, _options: Record<string, unknown>) {
      goals.creates += 1
      return { id: 'goal-w12', phase: 'active', activation: 'armed', revision: 1 }
    },
  })

  ctx.provide('agents', {
    get(id: string) {
      if (id === sessionId) return sourceAgent
      return liveAgents.get(id)
    },
    async create(request: Record<string, unknown>) {
      creates.push(request)
      const id = String(request.sessionId)
      const meta = request.meta as { readonly cwd?: unknown } | undefined
      const headerCwd = typeof meta?.cwd === 'string' && meta.cwd !== '' ? meta.cwd : repo.cwd
      const log: unknown[] = []
      carrierLogs.set(id, log)
      const agentCtx = agentCtxOf()
      const agent = {
        id,
        session: { id, header: { cwd: headerCwd } },
        options: request.agentOptions,
        ctx: agentCtx,
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
        followup(message: unknown) {
          log.push({ type: 'user/message', data: { message } })
          followups.push({ sessionId: id, message })
          agent.inbox.nextTurn.push(message)
        },
      }
      liveAgents.set(id, agent)
      const setup = request.setup
      assert.equal(typeof setup, 'function')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)(agentCtx, agent)
      return { agent, async dispose() { /* the harness owns teardown */ } }
    },
    async resume() {
      throw new Error('w12 spec did not expect a resume')
    },
  })

  ctx.provide('worktrees', {
    async create(_agent: unknown, request?: { readonly name?: string, readonly from?: string }) {
      worktreeRequests.push({ ...(request ?? {}) })
      createAttempts += 1
      if (createError !== undefined) {
        throw Object.assign(new Error('worktree already exists'), { code: createError })
      }
      const branch = request?.name ?? 'dsh-generated-1'
      const directory = join(pool, branch.replace(/\//g, '-'))
      const base = request?.from ?? 'HEAD'
      await git(repo.cwd, 'worktree', 'add', '-q', '-b', branch, directory, base)
      const entry: DshCreatedWorktree = {
        path: directory,
        branch,
        baseCommit: await git(repo.cwd, 'rev-parse', base),
        repositoryRoot: repo.cwd,
      }
      created.push(entry)
      return entry
    },
  })

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  return {
    ctx,
    root,
    home,
    cwd: repo.cwd,
    pool,
    devWorktree: repo.devWorktree,
    sessionId,
    creates,
    worktreeRequests,
    created,
    followups,
    async call(body) {
      const response = await channel.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
    setCreateError(code) { createError = code },
    createAttempts() { return createAttempts },
    goalCreates() { return goals.creates },
    moveInto(path) { effectiveCwd = path },
  }
}

const plugin = { name, inject, apply } as never

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function failure(reply: Record<string, unknown>): { readonly code: string, readonly message: string } {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return reply.error as { readonly code: string, readonly message: string }
}

// ── ledger helpers ──────────────────────────────────────────────────────────

function runRootOf(ops: Ops, runId: string): string {
  return join(ops.home, REDLINE_DATA_DIR_NAME, 'runs', runId)
}

function readState(runRoot: string): GuardState {
  return JSON.parse(readFileSync(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

function readMeta(runRoot: string): RunMeta {
  return JSON.parse(readFileSync(join(runRoot, 'run.json'), 'utf8')) as RunMeta
}

function eventsOf(runRoot: string): GuardEvent[] {
  let text = ''
  try { text = readFileSync(join(runRoot, 'state.jsonl'), 'utf8') } catch { return [] }
  return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as GuardEvent)
}

function lastEvent(runRoot: string): GuardEvent {
  const lines = readFileSync(join(runRoot, 'state.jsonl'), 'utf8').trimEnd().split('\n')
  return JSON.parse(lines[lines.length - 1] ?? '{}') as GuardEvent
}

/** Mark the ledger the way the driver does once every task is DONE. */
async function finish(runRoot: string): Promise<void> {
  const store = new GuardStore(runRoot)
  const state = await store.readState()
  assert.ok(state !== null, 'the prepared ledger is readable')
  await store.update({
    ...state,
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' as const })),
    status: 'completed',
    updatedAt: Date.now(),
  })
  const meta = await store.readMeta()
  assert.ok(meta !== null, 'the prepared run record is readable')
  await store.writeMeta({ ...meta, phase: 'completed', updatedAt: Date.now() })
}

/** The bytes of one file, as a hash: "unchanged" has to mean byte-identical. */
function hashOf(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Every entry below `dir` with its hash, sorted: a whole-tree byte snapshot. */
function treeOf(dir: string, base: string = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry)
    const stat = statSync(full)
    const rel = relative(base, full)
    if (stat.isDirectory()) {
      out.push(`d ${rel}`)
      out.push(...treeOf(full, base))
      continue
    }
    out.push(`f ${rel} ${hashOf(full)}`)
  }
  return out
}

function filesOnly(snapshot: readonly string[]): string[] {
  return snapshot.filter(line => line.startsWith('f '))
}

/** Commit one file inside a checkout, the way a finished task would. */
async function commitFile(cwd: string, file: string, content: string, message: string): Promise<string> {
  writeFileSync(join(cwd, file), content)
  await git(cwd, 'add', '--', file)
  await git(cwd, 'commit', '-qm', message)
  return await git(cwd, 'rev-parse', 'HEAD')
}

// ── the run fixture ─────────────────────────────────────────────────────────

interface Prepared {
  readonly runId: string
  readonly runRoot: string
}

/** `guard.prepare(worktree:true)` through the real route, exactly like the dialog. */
async function prepareRun(ops: Ops, options: { readonly from: string, readonly runId: string }): Promise<Prepared> {
  const prepared = value(await ops.call({
    op: 'guard.prepare',
    sessionId: ops.sessionId,
    ...CARD,
    tasks: TASKS,
    worktree: true,
    worktreeFrom: options.from,
    runId: options.runId,
  }))
  const runId = String(prepared.runId)
  const runRoot = String(prepared.root)
  // The ledger belongs to plugin data, never to the checkout: that is what makes
  // a clean-baseline run possible at all (`docs/23` R3).
  assert.equal(runRoot, runRootOf(ops, runId))
  assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'prepare never writes a plugin checkout')
  return { runId, runRoot }
}

interface RunFixture extends Prepared {
  readonly ops: Ops
  readonly sourceBranch: string
  /** The checkout the host really created (`created.path`). */
  readonly runCwd: string
  /** The child session the run is supervised in (the caller of the merge ops). */
  readonly sessionId: string
}

/**
 * Start one prepared run through the real `anchor.start` (L2, `guardRunId`).
 *
 * Both steps of the dialog are replayed: `anchor.plan` freezes the bytes and
 * `anchor.start` must echo them, so a start that drifted would answer
 * `draftsChanged` instead of opening a session.
 */
async function startPrepared(ops: Ops, prepared: Prepared, label: string): Promise<RunFixture> {
  const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...CARD }))
  const started = value(await ops.call({
    op: 'anchor.start',
    sessionId: ops.sessionId,
    ...CARD,
    snapshotFingerprint: preview.snapshotFingerprint,
    requestFingerprint: preview.requestFingerprint,
    operationId: `op-w12-${label}`,
    guardTier: 'supervised',
    guardRunId: prepared.runId,
  }))
  const sessionId = String(started.sessionId)
  mounted.add(sessionId)
  // The merge ops take the RUN's session id and require it to be live: register
  // it in the real store so `sessions.get` answers (the fake agent factory does
  // not own a real session, exactly like `agents.create` in a unit rig).
  try { createSession(ops.ctx, sessionId as never, { meta: { cwd: ops.cwd } }) } catch { /* already live */ }
  const state = readState(prepared.runRoot)
  return {
    ops,
    runId: prepared.runId,
    runRoot: prepared.runRoot,
    sourceBranch: `guard/${prepared.runId}`,
    runCwd: String(state.worktree.path),
    sessionId,
  }
}

/** `guard.prepare` + `anchor.start` in one go. */
async function startedRun(ops: Ops, options: { readonly from: string, readonly runId: string }): Promise<RunFixture> {
  const prepared = await prepareRun(ops, options)
  return await startPrepared(ops, prepared, options.runId)
}

/** The card's two clicks: read-only preview, then the confirmed apply. */
async function previewMerge(fixture: RunFixture, targetBranch: string): Promise<Record<string, unknown>> {
  return await fixture.ops.call({
    op: 'guard.merge.preview',
    sessionId: fixture.sessionId,
    runId: fixture.runId,
    targetBranch,
  })
}

async function applyMerge(
  fixture: RunFixture,
  targetBranch: string,
  patch: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return await fixture.ops.call({
    op: 'guard.merge.apply',
    sessionId: fixture.sessionId,
    runId: fixture.runId,
    targetBranch,
    confirm: 'merge',
    ...patch,
  })
}

/** Decode the confirmation token a `carrier.plan`/`anchor.plan` hands the dialog. */
function confirmationOf(planned: Record<string, unknown>): Record<string, unknown> {
  const raw = String(planned.draftRevision)
  return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>
}

// ── C0 · the full closure, on both target branches ──────────────────────────

describe('C0 · 完整闭环：prepare(dsh) → worktrees.create → anchor.start → 完工 → preview → apply', () => {
  test('C0-a 合并到 dev（dev 检出在独立 worktree，分支 A）：台账、双亲合并、审计事件全部对上', async () => {
    const ops = await boot()
    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-c0dev' })

    // ── the checkout really exists, outside the repository, and the ledger says so
    assert.notEqual(fixture.runCwd, ops.cwd, 'the run works in its own checkout')
    assert.ok(existsSync(fixture.runCwd), 'the host really created the checkout')
    assert.deepEqual(ops.worktreeRequests, [{ name: `guard/${fixture.runId}`, from: 'dev' }],
      'the ledger intent reaches the host verbatim (name + base branch)')
    assert.equal(ops.createAttempts(), 1, 'a first start creates exactly one checkout')
    assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'dsh mode never writes .guard in the source project')

    const state = readState(fixture.runRoot)
    assert.equal(state.worktree.pending, false, 'the ledger stops claiming a pending checkout')
    assert.equal(state.worktree.path, fixture.runCwd)
    assert.equal(state.worktree.branch, fixture.sourceBranch)
    assert.equal(state.worktree.from, 'dev')
    assert.equal(state.worktree.repositoryRoot, ops.cwd)

    const meta = readMeta(fixture.runRoot)
    assert.equal(meta.workspace, fixture.runCwd, 'run.json points at the host checkout')
    assert.equal(meta.sourceWorkspace, ops.cwd)
    assert.equal(meta.worktreePending, false)
    assert.equal(meta.setup.worktree, true)

    const createdEvents = eventsOf(fixture.runRoot).filter(event => event.type === 'worktree.created')
    assert.equal(createdEvents.length, 1)
    assert.equal(createdEvents[0].type === 'worktree.created' ? createdEvents[0].path : '', fixture.runCwd)

    // ── the task really works and commits in that checkout
    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const mainBefore = await git(ops.cwd, 'rev-parse', 'main')
    const sourceHead = await git(fixture.runCwd, 'rev-parse', 'HEAD')

    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.sourceBranch, fixture.sourceBranch)
    assert.equal(preview.sourceHeadSha, sourceHead)
    assert.equal(preview.targetHeadSha, devBefore)
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.targetWorktreePath, await realpath(ops.devWorktree))
    assert.deepEqual(preview.conflictFiles, [])

    const applied = value(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.match(mergeSha, /^[0-9a-f]{40}$/)
    assert.equal(applied.sourceBranch, fixture.sourceBranch)
    assert.equal(applied.targetBranch, 'dev')

    // ── a real two-parent merge commit on `dev`, and only there
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), mergeSha)
    const parents = (await git(ops.cwd, 'rev-list', '--parents', '-n', '1', 'dev')).split(' ')
    assert.equal(parents.length, 3, `dev must be a two-parent merge commit: ${parents.join(' ')}`)
    assert.equal(parents[1], devBefore, 'first parent is the previous dev tip')
    assert.equal(parents[2], sourceHead, 'second parent is the run branch')
    assert.equal(await git(ops.devWorktree, 'rev-parse', 'HEAD'), mergeSha, 'the dev checkout moved with its branch')
    assert.equal(await git(ops.cwd, 'rev-parse', 'main'), mainBefore, 'only the confirmed target moves')
    assert.equal(await git(ops.cwd, 'status', '--porcelain'), '', 'the main checkout stays clean')
    assert.equal(await git(ops.cwd, 'show', 'dev:feature.txt'), 'feature', 'the task work really landed on dev')

    // ── the ledger and the append-only audit agree with git
    const mergedState = readState(fixture.runRoot)
    assert.equal(mergedState.merged?.mergeSha, mergeSha)
    assert.equal(mergedState.merged?.from, fixture.sourceBranch)
    assert.equal(mergedState.merged?.to, 'dev')
    assert.equal(mergedState.merged?.fromSha, sourceHead)
    assert.equal(mergedState.merged?.toSha, devBefore)
    const mergedEvents = eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged')
    assert.equal(mergedEvents.length, 1)
    const last = lastEvent(fixture.runRoot)
    assert.equal(last.type, 'run.merged', 'the audit log ends with the merge')
    assert.equal(last.type === 'run.merged' ? last.mergeSha : '', mergeSha)
  })

  test('C0-b 合并到 main（main 检出在主仓，分支 A），并把冻结的 dshWorktree 证明在确认 token 里', async () => {
    const ops = await boot()
    const prepared = await prepareRun(ops, { from: 'main', runId: '20261129-w12-c0main' })

    // ── the migration dialog's preview freezes the checkout into the token
    const planned = value(await ops.call({
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: prepared.runId,
    }))
    assert.equal(
      confirmationOf(planned).taskFingerprint,
      stableFingerprint(
        `${HUMAN_TASK}\u0000guard-tier\u0000supervised\u0000guard-run\u0000${prepared.runId}`
        + `\u0000dsh-worktree\u0000guard/${prepared.runId}\u0000main`,
      ),
      'the confirmation token must name the exact checkout the human approved',
    )

    const fixture = await startPrepared(ops, prepared, 'c0main')
    const state = readState(fixture.runRoot)
    assert.equal(state.worktree.pending, false)
    assert.equal(state.worktree.from, 'main', 'the base branch the human picked is the one the host used')
    assert.equal(readMeta(fixture.runRoot).workspace, fixture.runCwd)

    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    const mainBefore = await git(ops.cwd, 'rev-parse', 'main')
    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const sourceHead = await git(fixture.runCwd, 'rev-parse', 'HEAD')

    const preview = value(await previewMerge(fixture, 'main'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.targetHeadSha, mainBefore)
    // `main` is checked out in the main repository itself: branch A.
    assert.equal(preview.targetWorktreePath, await realpath(ops.cwd))

    const applied = value(await applyMerge(fixture, 'main', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.equal(await git(ops.cwd, 'rev-parse', 'main'), mergeSha)
    assert.equal(await git(ops.cwd, 'rev-parse', 'HEAD'), mergeSha, 'the main checkout is on the merge commit')
    const parents = (await git(ops.cwd, 'rev-list', '--parents', '-n', '1', 'main')).split(' ')
    assert.equal(parents.length, 3)
    assert.equal(parents[1], mainBefore)
    assert.equal(parents[2], sourceHead)
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), devBefore, 'the other target branch stays where it was')
    assert.equal(await git(ops.cwd, 'show', 'main:feature.txt'), 'feature')

    const mergedState = readState(fixture.runRoot)
    assert.equal(mergedState.merged?.mergeSha, mergeSha)
    assert.equal(mergedState.merged?.to, 'main')
    assert.equal(mergedState.merged?.targetWorktreePath, await realpath(ops.cwd))
    assert.equal(lastEvent(fixture.runRoot).type, 'run.merged')
  })
})

// ── A1 · a failed create never hangs half a session ─────────────────────────

describe('A1 · 建树失败不半挂（docs/24 §4 row 4）', () => {
  test('worktrees.create 抛 WORKTREE_ALREADY_EXISTS：0 followup / 0 goal / setup-failed(worktree)，且重试可恢复', async () => {
    const ops = await boot({ createError: 'WORKTREE_ALREADY_EXISTS' })
    const prepared = await prepareRun(ops, { from: 'dev', runId: '20261129-w12-a1' })
    const worktreesBefore = await git(ops.cwd, 'worktree', 'list', '--porcelain')
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...CARD }))

    const refused = await ops.call({
      op: 'anchor.start',
      sessionId: ops.sessionId,
      ...CARD,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
      operationId: 'op-w12-a1',
      guardTier: 'supervised',
      guardRunId: prepared.runId,
    })
    const error = failure(refused)
    assert.equal(error.code, REDLINE_ERROR.internal)
    assert.match(error.message, /worktree-create-failed/, 'the failure must name the step')
    assert.match(error.message, /WORKTREE_ALREADY_EXISTS/, 'the host error code must survive verbatim')

    // Never half-attached: no first message, no goal, no checkout.
    assert.deepEqual(ops.followups, [], 'a failed checkout never sends the first message')
    assert.equal(ops.goalCreates(), 0, 'a failed checkout never arms a goal')
    assert.equal(ops.created.length, 0)
    assert.equal(ops.createAttempts(), 1)
    assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'no plugin checkout directory either')
    assert.deepEqual(readdirSync(ops.pool), [], 'the host pool stays empty')
    assert.equal(await git(ops.cwd, 'worktree', 'list', '--porcelain'), worktreesBefore, 'no checkout was registered')

    // The ledger records the failure and keeps claiming "pending", not "created".
    const meta = readMeta(prepared.runRoot)
    assert.equal(meta.phase, 'setup-failed')
    assert.equal(meta.setup.failedStep, 'worktree')
    assert.match(String(meta.setup.errorMessage ?? ''), /WORKTREE_ALREADY_EXISTS/)
    const failedEvents = eventsOf(prepared.runRoot).filter(event => event.type === 'setup.failed')
    assert.equal(failedEvents.length, 1)
    assert.equal(failedEvents[0].type === 'setup.failed' ? failedEvents[0].step : '', 'worktree')
    const state = readState(prepared.runRoot)
    assert.equal(state.worktree.pending, true)
    assert.equal(Object.hasOwn(state.worktree, 'path'), false, 'a checkout that does not exist is never recorded')
    assert.equal(state.worktree.branch, `guard/${prepared.runId}`)

    // ── the positive direction: the very same start recovers once the host works
    ops.setCreateError(undefined)
    const fixture = await startPrepared(ops, prepared, 'a1-retry')
    assert.equal(ops.createAttempts(), 2, 'the retry really asked the host again')
    assert.equal(ops.created.length, 1, 'exactly one checkout was created in the end')
    assert.equal((await ops.worktreeRequests).length, 2)
    const recovered = readState(prepared.runRoot)
    assert.equal(recovered.worktree.pending, false)
    assert.equal(recovered.worktree.path, fixture.runCwd)
    assert.notEqual(readMeta(prepared.runRoot).phase, 'setup-failed', 'a successful retry clears the failed phase')
    assert.equal(readMeta(prepared.runRoot).setup.worktree, true)
    assert.equal(ops.followups.length, 1, 'the first message is sent exactly once, on the successful attempt')
    assert.equal(ops.goalCreates(), 1)
  })
})

// ── A2 · source dirt never becomes the new checkout's baseline ──────────────

describe('A2 · 源仓脏文件不污染新检出基线（docs/24 §4 row 3）', () => {
  test('prepare 记下源仓脏文件 → real finalize 在干净检出里重算：键被删除、每 task 为 {}、检出干净', async () => {
    const ops = await boot()
    // The user's own uncommitted work, exactly what must not be blamed on a task.
    writeFileSync(join(ops.cwd, 'dirty-in-source.txt'), 'unrelated local work\n')

    // The channel entry point now REFUSES to start a worktree run on a dirty
    // source checkout (T2), so this cell drives the library directly: the
    // invariant under test is finalize's re-baseline, not the admission gate.
    const prepared = await prepareGuardRun(ops.cwd, {
      ...CARD,
      tasks: TASKS,
      worktree: true,
      worktreeMode: 'dsh',
      worktreeFrom: 'dev',
      runId: '20261129-w12-a2',
      dshHome: ops.home,
    })
    assert.equal(prepared.root, runRootOf(ops, prepared.runId),
      'the ledger belongs to plugin data, never to the checkout')
    assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'prepare never writes a plugin checkout')
    const pending = readState(prepared.root)
    assert.notEqual(pending.baselineDirty, undefined, 'the source dirt is recorded at prepare time')
    assert.ok(Object.hasOwn(pending.baselineDirty ?? {}, 'dirty-in-source.txt'),
      `the dirty file must be listed: ${JSON.stringify(pending.baselineDirty)}`)
    for (const task of pending.tasks) {
      assert.ok(Object.hasOwn(task.baselineDirty, 'dirty-in-source.txt'),
        `${task.id} must mirror the recorded baseline`)
    }

    // The host really creates the checkout, and the real finalize re-baselines it.
    const checkout = join(ops.pool, 'a2-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', '-b', `guard/${prepared.runId}`, checkout, 'dev')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId: prepared.runId,
      created: {
        path: checkout,
        branch: `guard/${prepared.runId}`,
        baseCommit: await git(ops.cwd, 'rev-parse', 'dev'),
        repositoryRoot: ops.cwd,
      },
    })

    const finalized = readState(prepared.root)
    assert.equal(Object.hasOwn(finalized, 'baselineDirty'), false,
      'the source repository\'s dirt must be gone from the run baseline')
    for (const task of finalized.tasks) {
      assert.deepEqual(task.baselineDirty, {}, `${task.id} must start with an empty baseline`)
    }
    assert.equal(finalized.worktree.path, checkout)
    assert.equal(finalized.worktree.pending, false)
    assert.equal(await git(checkout, 'status', '--porcelain'), '',
      'the fresh checkout must be byte-clean: no source dirt is copied into it')
    assert.equal(existsSync(join(checkout, 'dirty-in-source.txt')), false)
    // …and the positive control: the source repository STILL has its own dirty file.
    assert.ok(existsSync(join(ops.cwd, 'dirty-in-source.txt')), 'the plugin never touches the user\'s own work')
  })
})

// ── A3 · a conflict changes nothing ─────────────────────────────────────────

describe('A3 · 冲突零改动（docs/24 §4 row 9）', () => {
  test('dev 与 guard/<runId> 改同一行：preview 报 conflict 且冲突清单恰为 f.txt，apply 硬拒，目标字节与 ref 全不变', async () => {
    const ops = await boot()
    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-a3' })
    // Both branches touch the SAME line: a real content conflict, not a rename.
    await commitFile(fixture.runCwd, 'f.txt', 'guard-change\nline-2\n', 'guard edit')
    await commitFile(ops.devWorktree, 'f.txt', 'dev-change\nline-2\n', 'dev edit')
    await finish(fixture.runRoot)

    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const devTreeBefore = treeOf(ops.devWorktree)
    const devStatusBefore = await git(ops.devWorktree, 'status', '--porcelain')
    const conflictFileBefore = hashOf(join(ops.devWorktree, 'f.txt'))
    const ledgerBefore = treeOf(fixture.runRoot)

    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, false, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'conflict')
    assert.deepEqual(preview.conflictFiles, ['f.txt'], 'the conflict list must name the real path')
    assert.notEqual(String(preview.mergeToken), '')

    const refused = failure(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    assert.equal(refused.code, REDLINE_ERROR.conflict)
    assert.match(refused.message, /conflict/)
    assert.match(refused.message, /f\.txt/, 'the refusal must name the conflicting file')

    // Zero writes: the target checkout, the target ref and the audit stay as they were.
    assert.equal(await git(ops.devWorktree, 'status', '--porcelain'), devStatusBefore,
      'the target checkout status must be byte-identical')
    assert.deepEqual(treeOf(ops.devWorktree), devTreeBefore, 'every file in the dev checkout keeps its bytes')
    assert.equal(hashOf(join(ops.devWorktree, 'f.txt')), conflictFileBefore, 'f.txt must not be touched')
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), devBefore, 'refs/heads/dev must not move')
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
    assert.deepEqual(treeOf(fixture.runRoot), ledgerBefore, 'the ledger keeps its bytes too')

    // The positive control: the SAME run merges cleanly into a branch that does not
    // conflict, so the refusal above came from the conflict, not from the fixture.
    const clean = value(await previewMerge(fixture, 'main'))
    assert.equal(clean.canMerge, true, JSON.stringify(clean))
    assert.equal(clean.reasonCode, 'ready')
    assert.deepEqual(clean.conflictFiles, [])
  })
})

// ── A4 · a dirty target changes nothing ─────────────────────────────────────

describe('A4 · 目标脏树零改动（docs/24 §4 row 10）', () => {
  test('dev 的检出里放未提交文件：preview 报 target-dirty，apply 硬拒，所有文件 SHA-256 前后一致', async () => {
    const ops = await boot()
    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-a4' })
    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    // Somebody left work in the dev checkout.
    writeFileSync(join(ops.devWorktree, 'scratch.txt'), 'unsaved\n')
    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const treeBefore = treeOf(ops.devWorktree)
    const statusBefore = await git(ops.devWorktree, 'status', '--porcelain')
    assert.notEqual(statusBefore, '', 'the fixture must really be dirty')

    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, false, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'target-dirty')
    assert.deepEqual(preview.dirtyFiles, ['scratch.txt'], 'the dirty list must be exact')

    const refused = failure(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /target-dirty/)
    assert.match(refused.message, /scratch\.txt/, 'the refusal must name the dirty file')

    // Every file, hashes included, is untouched; the ref did not move.
    assert.deepEqual(treeOf(ops.devWorktree), treeBefore, 'the dirty checkout keeps every byte')
    assert.deepEqual(filesOnly(treeOf(ops.devWorktree)), filesOnly(treeBefore))
    assert.equal(await git(ops.devWorktree, 'status', '--porcelain'), statusBefore)
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), devBefore)
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])

    // The positive control: cleaning the checkout makes the same preview ready.
    rmSync(join(ops.devWorktree, 'scratch.txt'), { force: true })
    const clean = value(await previewMerge(fixture, 'dev'))
    assert.equal(clean.canMerge, true, JSON.stringify(clean))
    assert.equal(clean.reasonCode, 'ready')
  })
})

// ── A5 · a target checked out nowhere never moves the main checkout ─────────

describe('A5 · 未检出目标不切主仓分支（docs/24 §4 row 11）', () => {
  test('dev 未在任何 worktree 检出：合并成功但主仓仍在 main、工作区零变化、零 checkout/branch', async () => {
    const ops = await boot({ devCheckedOut: false })
    assert.equal(ops.devWorktree, '')
    const listed = await git(ops.cwd, 'worktree', 'list', '--porcelain')
    assert.equal(listed.includes('refs/heads/dev'), false, 'the fixture must have dev checked out nowhere')

    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-a5' })
    assert.notEqual(fixture.runCwd, ops.cwd)
    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const mainBefore = await git(ops.cwd, 'rev-parse', 'main')
    const statusBefore = await git(ops.cwd, 'status', '--porcelain')
    const branchBefore = await git(ops.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
    assert.equal(branchBefore, 'main')
    // Record only the merges' own argv: the "recording runner" window opens here.
    const mark = recordedCalls().length

    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.targetWorktreePath, undefined, 'an unchecked-out target has no checkout to merge in')
    assert.match(String(preview.commandPreview), /git checkout dev && git merge --no-ff/,
      'the manual command is offered for copying, never executed')

    const applied = value(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.match(mergeSha, /^[0-9a-f]{40}$/)
    assert.equal(applied.targetWorktreePath, undefined)

    // Branch B: `commit-tree` + CAS `update-ref`.
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), mergeSha)
    assert.equal(await git(ops.cwd, 'rev-parse', 'main'), mainBefore)
    const parents = (await git(ops.cwd, 'rev-list', '--parents', '-n', '1', 'dev')).split(' ')
    assert.equal(parents.length, 3)
    assert.equal(parents[1], devBefore)
    assert.equal(parents[2], String(preview.sourceHeadSha))
    assert.equal(await git(ops.cwd, 'show', 'dev:feature.txt'), 'feature')

    // The user's own checkout never left `main`, and nothing in it changed.
    assert.equal(await git(ops.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main',
      'the main repository must still be on main')
    assert.equal(await git(ops.cwd, 'status', '--porcelain'), statusBefore,
      'the main working tree must be byte-identical')
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged').length, 1)

    // The recording runner: this merge never checked a branch out anywhere.
    const during = recordedCalls().slice(mark)
    assert.ok(during.length > 0, 'the recorder must have seen the merge work at all')
    assert.deepEqual(forbiddenCalls(during).filter(call => call.startsWith('checkout') || call.startsWith('branch')), [],
      `zero checkout/branch in ${during.length} recorded invocations: ${JSON.stringify(subcommandCounts(during))}`)
  })
})

// ── C1 · the L1 rule card survives a restart on the checkout ────────────────

interface Contribution {
  readonly name: string
  readonly order: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface AgentHarness {
  readonly sections: Contribution[]
  readonly contexts: Contribution[]
  readonly hooks: Record<string, ((...args: unknown[]) => unknown)[]>
  readonly guards: ((exec: Record<string, unknown>) => string | undefined)[]
  readonly ctx: {
    get(name: string): unknown
    on(name: string, handler: (...args: unknown[]) => unknown): unknown
  }
}

/** One agent ctx: captures every prompt contribution, hook and tool guard. */
function agentHarness(): AgentHarness {
  const sections: Contribution[] = []
  const contexts: Contribution[] = []
  const hooks: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const guards: ((exec: Record<string, unknown>) => string | undefined)[] = []
  const systemPrompt = {
    section(input: Contribution) { sections.push(input); return () => undefined },
    context(input: Contribution) { contexts.push(input); return () => undefined },
  }
  const ctx = {
    get(name: string) { return name === 'systemPrompt' ? systemPrompt : undefined },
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
    get(name: string) { return services[name] },
    on(event: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
      if (event === 'agent/created') created.push(handler)
      return () => undefined
    },
    logger: { warn(message: string) { warns.push(message); return message } },
  }
  return { ctx, created, warns }
}

function textOf(contribution: Contribution): string {
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Let any wrongly-scheduled mount happen, so a "zero mount" assertion is worth something. */
async function quiet(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

describe('C1 · L1 规则会话工作树冷启（docs/24 §4 row 6）', () => {
  test('L1 卡落在 created.path（含 branch/repositoryRoot）→ 重启后冻结卡与 request-error 兜底自动挂到该检出；目录被删后零挂载 + 一条 warn', async () => {
    const ops = await boot()
    const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...CARD }))
    const started = value(await ops.call({
      op: 'anchor.start',
      sessionId: ops.sessionId,
      ...CARD,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
      operationId: 'op-w12-c1',
      guardTier: 'side-eval',
      worktree: true,
      worktreeFrom: 'dev',
    }))
    const l1SessionId = String(started.sessionId)
    mounted.add(l1SessionId)
    assert.equal(ops.created.length, 1)
    const checkout = ops.created[0].path
    const branch = ops.created[0].branch
    assert.notEqual(checkout, ops.cwd)
    assert.ok(existsSync(checkout))

    // The card names the checkout, not the project it was started from.
    const cardPath = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors', `${l1SessionId}.json`)
    assert.ok(existsSync(cardPath), `the L1 card must exist at ${cardPath}`)
    const card = JSON.parse(readFileSync(cardPath, 'utf8')) as Record<string, unknown>
    assert.equal(card.cwd, checkout)
    assert.equal(card.worktreeBranch, branch)
    assert.equal(card.repositoryRoot, ops.cwd)

    // ── restart: a brand-new process knows only the card and the moved directory
    forgetSessionAttachments(l1SessionId)
    const agent = agentHarness()
    const face = { id: l1SessionId, session: { id: l1SessionId, header: { cwd: ops.cwd } }, ctx: agent.ctx }
    const watcher = watcherHarness({
      dshHomePath: (...segments: string[]) => join(ops.home, ...segments),
      workingDirectory: { get: () => checkout },
    })
    watchSessionGuards(watcher.ctx as never)
    const emit = watcher.created[0]
    assert.ok(emit !== undefined, 'the watcher subscribed to agent/created')
    await emit({ agent: face })

    const attached = attachedL1For(l1SessionId)
    assert.ok(attached !== undefined, 'the L1 card must come back after a restart')
    assert.equal(attached.anchor.cwd, checkout, 'the restored card must point at the checkout')
    assert.equal(attached.anchor.worktreeBranch, branch)
    assert.equal(attached.anchor.repositoryRoot, ops.cwd)
    // The frozen card comes back, and so does the executor fallback listener.
    // v2 deleted the Side-Eval controller and its turn-stopping pull-back, so an
    // L1 mount is exactly the card plus `agent/request-error`.
    assert.deepEqual(agent.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.match(textOf(agent.sections[0]), /^目标：/)
    assert.equal(agent.hooks['agent/request-error']?.length ?? 0, 1)
    assert.equal(agent.hooks['session/event'], undefined, 'no Side-Eval event listener')
    assert.equal(agent.hooks['agent/turn-stopping'], undefined, 'no turn-stopping pull-back')
    assert.equal(agent.contexts.length, 0, 'an L1 session gets a section, never a second copy as a context')
    assert.deepEqual(watcher.warns, [])

    // ── the checkout is archived away: mount nothing, say why
    rmSync(checkout, { recursive: true, force: true })
    assert.equal(existsSync(checkout), false, 'the fixture checkout must really be gone')
    forgetSessionAttachments(l1SessionId)
    const restarted = agentHarness()
    const restartedFace = {
      id: l1SessionId,
      session: { id: l1SessionId, header: { cwd: ops.cwd } },
      ctx: restarted.ctx,
    }
    const second = watcherHarness({
      dshHomePath: (...segments: string[]) => join(ops.home, ...segments),
      workingDirectory: { get: () => checkout },
    })
    watchSessionGuards(second.ctx as never)
    const emitAgain = second.created[0]
    assert.ok(emitAgain !== undefined)
    await emitAgain({ agent: restartedFace })
    await quiet()

    assert.equal(attachedL1For(l1SessionId), undefined, 'a vanished checkout must mount nothing')
    assert.deepEqual({
      sections: restarted.sections.length,
      contexts: restarted.contexts.length,
      guards: restarted.guards.length,
      hooks: Object.keys(restarted.hooks),
    }, { sections: 0, contexts: 0, guards: 0, hooks: [] })
    assert.equal(second.warns.length, 1, JSON.stringify(second.warns))
    assert.match(second.warns[0], /guard restore skipped/)
    assert.match(second.warns[0], new RegExp(escapeRegExp(checkout)))
    assert.match(second.warns[0], /is missing/)
  })
})

// ── C2 · unfinished or unconfirmed merges are refused ───────────────────────

describe('C2 · 未完成/未确认硬拒（docs/24 §4 row 8）', () => {
  test('status:active 与缺 confirm 都硬拒且零写；恢复 completed 后同一个 token 才成功', async () => {
    const ops = await boot()
    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-c2' })
    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    const devBefore = await git(ops.cwd, 'rev-parse', 'dev')
    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    const ledgerBefore = treeOf(fixture.runRoot)

    // 1 · no explicit confirmation: refused before any git write.
    const unconfirmed = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
    }))
    assert.equal(unconfirmed.code, REDLINE_ERROR.badRequest)
    assert.equal(unconfirmed.message, 'merge needs an explicit confirmation')
    assert.deepEqual(treeOf(fixture.runRoot), ledgerBefore, 'a refused merge writes nothing')
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), devBefore)

    // 2 · the run stopped being completed after the dialog opened.
    const store = new GuardStore(fixture.runRoot)
    const state = await store.readState()
    assert.ok(state !== null)
    await store.update({ ...state, status: 'active', updatedAt: Date.now() })
    const activeLedger = treeOf(fixture.runRoot)
    const refused = failure(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /not-completed/, refused.message)
    assert.deepEqual(treeOf(fixture.runRoot), activeLedger, 'a not-completed run keeps every byte')
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), devBefore)
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])

    // 3 · the positive direction: completed again → the same pair merges.
    const reopened = await store.readState()
    assert.ok(reopened !== null)
    await store.update({ ...reopened, status: 'completed', updatedAt: Date.now() })
    const applied = value(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), mergeSha)
    assert.equal(readState(fixture.runRoot).merged?.mergeSha, mergeSha)
    assert.equal(lastEvent(fixture.runRoot).type, 'run.merged')
  })
})

// ── A6 · the whole e2e's git argv, aggregated ───────────────────────────────

/**
 * Declared LAST on purpose: `recordedCalls()` is cumulative for the whole file, so
 * this test is the one place that can assert over every git invocation the plugin
 * made while the nine scenarios above ran.
 */
describe('A6 · 零 push/tag/删分支（docs/24 §4 row 12）', () => {
  test('整份 e2e 的 argv 里 push/tag/reset/clean/checkout/branch 与 worktree remove 全为 0，且合并不删源分支', async () => {
    const ops = await boot()
    const tagsBefore = await git(ops.cwd, 'tag', '-l')
    const fixture = await startedRun(ops, { from: 'dev', runId: '20261129-w12-a6' })
    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)
    const sourceHead = await git(fixture.runCwd, 'rev-parse', 'HEAD')

    const preview = value(await previewMerge(fixture, 'dev'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    const applied = value(await applyMerge(fixture, 'dev', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.equal(await git(ops.cwd, 'rev-parse', 'dev'), mergeSha)

    // ── the merge never deletes the source branch, and never creates a tag
    assert.equal(await git(ops.cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`),
      sourceHead, 'the run branch must still exist after the merge')
    assert.equal(await git(ops.cwd, 'tag', '-l'), tagsBefore, 'no tag is ever created')

    // ── the aggregate over the WHOLE file
    const all = recordedCalls()
    const counts = subcommandCounts(all)
    const forbidden = forbiddenCalls(all)
    const removals = worktreeRemovals(all)
    // Printed on purpose: the hand-off quotes these lines verbatim (`docs/24` W12).
    console.log('[W12 A6] recorded git invocations:', all.length)
    console.log('[W12 A6] subcommand counts:', JSON.stringify(counts))
    console.log('[W12 A6] forbidden calls:', JSON.stringify(forbidden))
    console.log('[W12 A6] worktree remove calls:', JSON.stringify(removals))

    // Prove the recorder has teeth before asserting zeros: a broken shim would
    // otherwise make "no forbidden command" true for the wrong reason.
    assert.ok(all.length >= 50, `the recorder must have captured the run: ${all.length}`)
    for (const command of ['rev-parse', 'status', 'merge-tree', 'merge']) {
      assert.ok((counts[command] ?? 0) > 0, `the recorder must have seen ${command}: ${JSON.stringify(counts)}`)
    }
    assert.deepEqual(forbidden, [], `zero forbidden git subcommands: ${JSON.stringify(counts)}`)
    for (const command of FORBIDDEN) {
      assert.equal(counts[command] ?? 0, 0, `${command} must never run: ${JSON.stringify(counts)}`)
    }
    assert.deepEqual(removals, [], 'the merge never removes a worktree')
    // Every recorded invocation really is a git subcommand, not a stray fixture call.
    assert.equal(counts['(none)'] ?? 0, 0)
  })
})

// ── E1 · merge back into the branch this very run started from ──────────────

/**
 * 周期 E1：从一条**自定义**分支 `feature/base` 开工作树，完工后合并回去。
 *
 * 这一格把「台账冻结启动分支 → 状态卡置顶目标 → preview → apply」串成一条链：
 * 前四张卡各自只证明自己那一段，而「合不回启动分支」正是链条断在接缝上的病。
 * `feature/base` 不在任何 worktree 检出（matrix row 11），所以合并必须走
 * `commit-tree` + CAS `update-ref`，绝不能 checkout 到用户的任何检出。
 */
describe('E1 · 完工合并回启动原分支（自定义 feature/base）', () => {
  test('feature/base 开树 → 卡片首个目标是它 → preview/apply 落成双亲合并提交，源分支与检出字节不动', async () => {
    const ops = await boot()
    // A local branch that is checked out NOWHERE. `update-ref` keeps the fixture
    // free of `git branch`/`checkout`, which the file-wide A6 tally forbids.
    await git(ops.cwd, 'update-ref', 'refs/heads/feature/base', await git(ops.cwd, 'rev-parse', 'main'))
    const fixture = await startedRun(ops, { from: 'feature/base', runId: '20261129-w12-e1' })

    // 1. The ledger froze the branch this run was STARTED from.
    const preparedState = readState(fixture.runRoot)
    assert.equal(preparedState.worktree.originBranch, 'feature/base', 'the run records its origin branch')
    assert.equal(preparedState.worktree.from, 'feature/base', 'the explicit base keeps its own key too')

    await commitFile(fixture.runCwd, 'feature.txt', 'feature\n', 'feature commit')
    await finish(fixture.runRoot)

    // 2. The completion card: the first offered target is the origin branch.
    //    The host moved the session into its checkout; the card reads that pair.
    ops.moveInto(fixture.runCwd)
    const store = new GuardStore(fixture.runRoot)
    const meta = readMeta(fixture.runRoot)
    await store.writeMeta({ ...meta, sessionId: fixture.sessionId })
    const card = value(await ops.call({ op: 'guard.supervisor', sessionId: fixture.sessionId }))
    const targets = (card.mergeTargets as { readonly branch: string }[] | undefined) ?? []
    assert.equal(card.originBranch, 'feature/base', 'the shared summary exposes the origin branch')
    assert.equal(targets[0]?.branch, 'feature/base', `the origin branch must lead the card: ${JSON.stringify(card)}`)
    assert.deepEqual(targets.map(target => target.branch), ['feature/base', 'dev', 'main'],
      'the historical targets stay behind it')

    const sourceBefore = await git(ops.cwd, 'rev-parse', `refs/heads/${fixture.sourceBranch}`)
    const targetBefore = await git(ops.cwd, 'rev-parse', 'refs/heads/feature/base')
    const runTreeBefore = treeOf(fixture.runCwd)
    const recordedBefore = recordedCalls().length

    // 3. Preview + confirmed apply through the real route.
    const preview = value(await previewMerge(fixture, 'feature/base'))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    const applied = value(await applyMerge(fixture, 'feature/base', { mergeToken: preview.mergeToken }))
    const mergeSha = String(applied.mergeSha)
    assert.match(mergeSha, /^[0-9a-f]{40,64}$/)

    // 4. Real git facts: two parents, target advanced, source untouched, bytes intact.
    const parents = (await git(ops.cwd, 'rev-list', '--parents', '-n', '1', mergeSha)).split(' ')
    assert.deepEqual(parents.slice(1), [targetBefore, sourceBefore],
      'the merge commit joins the old target head and the reviewed source head')
    assert.equal(await git(ops.cwd, 'rev-parse', 'refs/heads/feature/base'), mergeSha,
      'refs/heads/feature/base moved to the merge commit')
    assert.equal(await git(ops.cwd, 'rev-parse', `refs/heads/${fixture.sourceBranch}`), sourceBefore,
      'the run branch did not move')
    assert.equal(await git(ops.cwd, 'show', 'feature/base:feature.txt'), 'feature',
      'the target tree really carries the task bytes')
    assert.deepEqual(treeOf(fixture.runCwd), runTreeBefore,
      'the run checkout keeps every byte: no checkout/reset/clean happened')

    // 5. Whitelist over exactly this scenario.
    const calls = recordedCalls().slice(recordedBefore)
    assert.ok(calls.length > 0, 'the recorder saw this scenario')
    assert.deepEqual(forbiddenCalls(calls), [], 'no push/tag/reset/clean/checkout/branch')
    assert.deepEqual(worktreeRemovals(calls), [], 'no worktree remove')
  })
})

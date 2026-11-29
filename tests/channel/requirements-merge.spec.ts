/**
 * `docs/23` §1.3-3 / §1.3-4 / §4.5 / §2.2 —— v4.1「完工人工确认合并」与「全量向后兼容」的
 * 需求穷举测试（N3 全部 + N4 全部，共 17 格）。
 *
 * 写法的唯一出发点是对外可观测的期望，不是实现：
 *
 *   · **先读需求格**，把每格翻成一句「可观测期望」，再设计输入/状态，最后才看实现能否过。
 *   · oracle 只允许三种：① `docs/23` §4.5 判定表；② 跨入口一致（同一状态
 *     `guard.merge.preview` 与 `guard.merge.apply` 必须同结论）；③ 不变量
 *     （拒绝时零 git 写、目标 worktree 字节不变、必须可诊断）。
 *   · **应放行与应拒绝同测**：每格既有 `canMerge:true/ok:true` 的形状，也有拒绝的形状，
 *     这样「一律拒绝」的实现也会红。
 *   · 每格都回答过：「如果实现做错了，这条会不会红？」
 *
 * 夹具是真实临时 git 仓库（`mkdtemp`）、真实分支、真实 `git worktree add`、真实同文件冲突；
 * 引擎侧用注入的记录型 `GitRunner`（先证明它真的记录到了调用，再断言禁用命令为 0 次）；
 * 通道侧用 `PATH` 上的记录型 `git` 垫片，因为通道自己 `execFile('git', …)`。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { createRedlineSessionControl, type CarrierAgentOptions } from '../../src/host/redline-session-control'
import { applyRunMerge, previewRunMerge, type MergeApplyInput, type MergeApplyResult, type MergePreview, type MergePreviewInput } from '../../src/host/goal-supervisor/merge'
import type { GitResult, GitRunner } from '../../src/host/goal-supervisor/git'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type RunMeta, type TaskStatus } from '../../src/host/goal-supervisor/schema'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { prepareGuardRun, finalizeDshWorktreeRun } from '../../src/host/goal-supervisor/create'
import { stableFingerprint } from '../../src/redline/manifest'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { carrierFileName } from '../../src/shared/redline-carrier'

const exec = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  // `withGitRecorder` restores `PATH` itself; no test may leak a shim into the next one.
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

// ── 真实 git 夹具 ───────────────────────────────────────────────────────────

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 })
  return stdout
}

/** A symlink-free temp root (macOS resolves `/var` to `/private/var`). */
async function tempRoot(label: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `req-merge-${label}-`)))
  roots.push(root)
  return root
}

async function initRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'src'), { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main', '.')
  await git(repo, 'config', 'user.email', 'req@test')
  await git(repo, 'config', 'user.name', 'req')
  await git(repo, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(repo, 'f.txt'), 'base\n')
  await writeFile(join(repo, 'src', 'app.ts'), 'export const base = 1\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'base')
  return repo
}

async function commitFile(cwd: string, file: string, content: string, message: string): Promise<string> {
  await writeFile(join(cwd, file), content)
  await git(cwd, 'add', '--', file)
  await git(cwd, 'commit', '-qm', message)
  return (await git(cwd, 'rev-parse', 'HEAD')).trim()
}

async function headOf(cwd: string): Promise<string> {
  return (await git(cwd, 'rev-parse', 'HEAD')).trim()
}

async function branchSha(cwd: string, branch: string): Promise<string> {
  return (await git(cwd, 'rev-parse', `refs/heads/${branch}`)).trim()
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await git(cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
    return true
  } catch {
    return false
  }
}

async function parentsOf(cwd: string, sha: string): Promise<string[]> {
  const text = await git(cwd, 'cat-file', '-p', sha)
  return text.split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice('parent '.length).trim())
}

async function isAncestor(cwd: string, maybeAncestor: string, of: string): Promise<boolean> {
  try {
    await git(cwd, 'merge-base', '--is-ancestor', maybeAncestor, of)
    return true
  } catch {
    return false
  }
}

/** 目标检出的一棵「字节」快照：`git status --porcelain` + 每个文件的 SHA-256。 */
interface Snapshot {
  readonly status: string
  readonly files: Readonly<Record<string, string>>
}

async function listFiles(dir: string, base: string = dir): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await listFiles(full, base))
    else found.push(relative(base, full))
  }
  return found.sort()
}

async function snapshot(dir: string): Promise<Snapshot> {
  const status = (await git(dir, 'status', '--porcelain')).trimEnd()
  const files: Record<string, string> = {}
  for (const path of await listFiles(dir)) {
    files[path] = createHash('sha256').update(await readFile(join(dir, path))).digest('hex')
  }
  return { status, files }
}

// ── 记录型 GitRunner ────────────────────────────────────────────────────────

/** 真 git 的回答，和引擎默认 runner 看到的完全一样。 */
async function realAnswer(cwd: string, args: readonly string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec('git', [...args], { cwd, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { readonly code?: unknown; readonly stdout?: unknown; readonly stderr?: unknown }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' ? failure.stderr : '',
    }
  }
}

interface Recorder {
  readonly runner: GitRunner
  /** 每个被调用 argv 的副本（可变数组，测试里随调用增长）。 */
  readonly calls: string[][]
}

/** 记录每个 argv，然后真的执行它：只有真执行，白名单断言才有意义。 */
function recorder(): Recorder {
  const calls: string[][] = []
  const runner: GitRunner = async (cwd, args) => {
    const argv = [...args]
    calls.push(argv)
    return await realAnswer(cwd, argv)
  }
  return { runner, calls }
}

/** 会改 ref / 索引 / 检出的子命令：拒绝时必须一次都没有。 */
const WRITE_SUBCOMMANDS = new Set(['add', 'branch', 'checkout', 'commit', 'commit-tree', 'fetch', 'merge', 'push', 'rebase', 'reset', 'restore', 'switch', 'tag', 'update-index', 'update-ref'])

function writeCalls(calls: readonly (readonly string[])[]): string[] {
  return calls.filter(argv => WRITE_SUBCOMMANDS.has(argv[0] ?? '')).map(argv => argv.join(' '))
}

function countOf(calls: readonly (readonly string[])[], first: string, second?: string): number {
  return calls.filter(argv => argv[0] === first && (second === undefined || argv[1] === second)).length
}

// ── 台账夹具（真实 tasks.json / run.json，经插件自己的 store 写入） ───────────

function guardTask(id: string, status: TaskStatus): GuardTask {
  return {
    id,
    title: `${id} task`,
    status,
    scope: ['src/**'],
    dependsOn: [],
    acceptance: ['file exists'],
    probes: [],
    requiredProbes: [],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
  }
}

interface SeedInput {
  readonly runRoot: string
  readonly runId: string
  readonly sourceBranch: string
  readonly worktreePath: string
  readonly status?: GuardState['status']
  readonly phase?: RunMeta['phase']
  readonly taskStatuses?: readonly TaskStatus[]
  readonly worktreeEnabled?: boolean
  readonly branch?: string
  readonly storageMode?: 'plugin-data' | 'workspace-ignored' | 'legacy-docs'
  readonly workspace?: string
}

async function seedRun(input: SeedInput): Promise<void> {
  const store = new GuardStore(input.runRoot)
  const state: GuardState = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    goal: '把完工的 guard 分支合回本地开发分支',
    acceptance: '只有一个本地 --no-ff 合并提交，没有 push/tag',
    discipline: '不 push、不 tag、不切别人的分支',
    goalHash: 'req-goal-hash',
    tasks: (input.taskStatuses ?? ['DONE']).map((status, index) => guardTask(`T${index + 1}`, status)),
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: {
      enabled: input.worktreeEnabled ?? true,
      mode: 'dsh',
      pending: false,
      path: input.worktreePath,
      branch: input.branch ?? input.sourceBranch,
    },
    milestoneEvery: 1,
    status: input.status ?? 'completed',
    createdAt: 1,
    updatedAt: 2,
  }
  await store.update(state)
  const meta: RunMeta = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    epoch: 1,
    goalHash: 'req-goal-hash',
    ...(input.storageMode === undefined ? {} : { storageMode: input.storageMode }),
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    phase: input.phase ?? 'completed',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true, worktree: true },
    mirror: { mode: 'off' },
    createdAt: 1,
    updatedAt: 2,
  }
  await store.writeMeta(meta)
}

async function patchState(runRoot: string, patch: (state: GuardState) => GuardState): Promise<void> {
  const store = new GuardStore(runRoot)
  const state = await store.readState()
  assert.ok(state !== null, 'the run ledger must be readable before it is patched')
  await store.update(patch(state))
}

async function patchMeta(runRoot: string, patch: (meta: RunMeta) => RunMeta): Promise<void> {
  const store = new GuardStore(runRoot)
  const meta = await store.readMeta()
  assert.ok(meta !== null, 'the run record must be readable before it is patched')
  await store.writeMeta(patch(meta))
}

async function readStateFile(runRoot: string): Promise<GuardState> {
  return JSON.parse(await readFile(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

async function readEventsIfAny(runRoot: string): Promise<Record<string, unknown>[]> {
  try {
    const text = await readFile(join(runRoot, 'state.jsonl'), 'utf8')
    return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

// ── 合并夹具 ────────────────────────────────────────────────────────────────

interface MergeFixture {
  readonly root: string
  readonly repo: string
  /** 检出 `dev` 的第二个工作树（分支 A 的目标）。 */
  readonly devWorktree: string
  /** run 自己的检出：`guard/<runId>`（合并源）。 */
  readonly runCwd: string
  readonly runRoot: string
  readonly runId: string
  readonly sourceBranch: string
  readonly recorder: Recorder
}

function previewInputOf(fixture: MergeFixture, targetBranch = 'dev'): MergePreviewInput {
  return {
    runRoot: fixture.runRoot,
    runCwd: fixture.runCwd,
    runId: fixture.runId,
    targetBranch,
    gitRun: fixture.recorder.runner,
  }
}

function applyInputOf(fixture: MergeFixture, preview: MergePreview, targetBranch = 'dev'): MergeApplyInput {
  return { ...previewInputOf(fixture, targetBranch), mergeToken: preview.mergeToken, confirm: 'merge' }
}

/** 分支 A 形状：`dev` 已检出在干净工作树；run 检出基于 dev 且有一个真实提交。 */
async function branchAFixture(label: string, options: { readonly commitSource?: boolean } = {}): Promise<MergeFixture> {
  const root = await tempRoot(label)
  const repo = await initRepo(root)
  await git(repo, 'branch', 'dev')
  const devWorktree = join(root, 'wt-dev')
  await git(repo, 'worktree', 'add', '-q', devWorktree, 'dev')
  const runId = `req-${label}`
  const sourceBranch = `guard/${runId}`
  const runCwd = join(root, 'wt-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'dev')
  if (options.commitSource !== false) await commitFile(runCwd, 'feature.txt', 'feature\n', 'feature commit')
  const runRoot = join(root, 'run')
  await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
  return { root, repo, devWorktree, runCwd, runRoot, runId, sourceBranch, recorder: recorder() }
}

/** 分支 B 形状：`dev` 存在但不在任何工作树检出。 */
async function branchBFixture(label: string): Promise<MergeFixture> {
  const root = await tempRoot(label)
  const repo = await initRepo(root)
  await git(repo, 'branch', 'dev')
  const runId = `req-${label}`
  const sourceBranch = `guard/${runId}`
  const runCwd = join(root, 'wt-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'dev')
  await commitFile(runCwd, 'feature.txt', 'feature\n', 'feature commit')
  const runRoot = join(root, 'run')
  await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
  return { root, repo, devWorktree: '', runCwd, runRoot, runId, sourceBranch, recorder: recorder() }
}

/** 只有 `main` 的仓（没有 `dev`）：用来证明「目标不是本仓存在的本地分支」被拒。 */
async function mainOnlyFixture(label: string): Promise<MergeFixture> {
  const root = await tempRoot(label)
  const repo = await initRepo(root)
  const runId = `req-${label}`
  const sourceBranch = `guard/${runId}`
  const runCwd = join(root, 'wt-guard')
  await git(repo, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'main')
  await commitFile(runCwd, 'feature.txt', 'feature\n', 'feature commit')
  const runRoot = join(root, 'run')
  await seedRun({ runRoot, runId, sourceBranch, worktreePath: runCwd })
  return { root, repo, devWorktree: '', runCwd, runRoot, runId, sourceBranch, recorder: recorder() }
}

// ── 通道 hamess（真实入口 + 记录型宿主服务） ────────────────────────────────

interface CapturedRoute {
  readonly path: string
  fetch(request: Request): Promise<Response>
}

interface ChannelOps {
  readonly ctx: Context
  readonly root: string
  readonly home: string
  readonly cwd: string
  readonly sessionId: string
  readonly creates: Record<string, unknown>[]
  readonly worktreeRequests: Record<string, unknown>[]
  readonly workingDirectorySets: { readonly agent: unknown; readonly path: string }[]
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

/** Boot the real entry; every host service the channel touches is a recording fake. */
async function boot(): Promise<ChannelOps> {
  const root = await tempRoot('boot')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const cwd = await initRepo(root)
  await git(cwd, 'branch', 'dev')

  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  const workingDirectorySets: { agent: unknown; path: string }[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const liveAgents = new Map<string, unknown>()
  const live = { cwd: undefined as string | undefined }

  const systemPrompt = {
    context() { return () => {} },
    section() { return () => {} },
  }
  const agentCtxOf = () => ({
    get(name: string) { return name === 'systemPrompt' ? systemPrompt : undefined },
    preset: 'preset-a',
  })

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = ctx.sessions.create(undefined, { meta: { cwd } })
  const sessionId = sourceSession.id as unknown as string

  const sourceAgent = {
    id: sessionId,
    session: sourceSession,
    ctx,
    options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup() { /* the source session never receives a carrier write here */ },
  }

  ctx.provide('sessionQuery', {
    // 已关闭的轮次：每个合并 op 都要求轮次边界。
    async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] }
    },
    async readSession(id: string) {
      const events = carrierLogs.get(id)
      // A never-created session is `SESSION_QUERY_SESSION_NOT_FOUND`; a created one
      // with an empty log is a real (empty) snapshot.
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
    async observeSession() { return { events: [] } },
  })

  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels() { return [{ id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        model,
        reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
        inputModalities: ['text'],
      }
    },
    async prepareCall(config: Record<string, unknown>) {
      return {
        config: { ...config },
        stream: () => (async function* () { yield { type: 'text-delta', index: 0, text: '{"ok":true}' } })(),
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
      return { path: cwd, async attachSession() { /* not exercised here */ } }
    },
  })

  ctx.provide('workingDirectory', {
    get: () => live.cwd,
    async set(agent: unknown, path: string) {
      workingDirectorySets.push({ agent, path })
      live.cwd = path
      return path
    },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', systemPrompt)

  ctx.provide('agents', {
    get(id: string) {
      if (id === sessionId) return sourceAgent
      return liveAgents.get(id)
    },
    async create(options: Record<string, unknown>) {
      creates.push(options)
      const id = String(options.sessionId)
      const log: unknown[] = []
      carrierLogs.set(id, log)
      const meta = options.meta as { agentPreset?: unknown } | undefined
      const agent = {
        id,
        session: { id },
        options: options.agentOptions,
        ctx: { ...agentCtxOf(), preset: String(meta?.agentPreset) },
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
        followup(message: unknown) {
          log.push({ type: 'user/message', data: { message } })
          agent.inbox.nextTurn.push(message)
        },
      }
      liveAgents.set(id, agent)
      const setup = options.setup
      assert.equal(typeof setup, 'function', 'the host runs the carrier setup before the session is live')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)(agentCtxOf(), agent)
      return { agent, async dispose() {} }
    },
    async resume() {
      throw new Error('this spec only creates carrier sessions')
    },
  })

  // 记录型宿主工作树服务：任何一次 create 都必须被 N4 的断言看到。
  ctx.provide('worktrees', {
    async create(_agent: unknown, request?: Record<string, unknown>) {
      worktreeRequests.push({ ...(request ?? {}) })
      throw new Error('this spec never lets the host create a worktree')
    },
  })

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin({ name, inject, apply } as never, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  return {
    ctx,
    root,
    home,
    cwd,
    sessionId,
    creates,
    worktreeRequests,
    workingDirectorySets,
    async call(body: Record<string, unknown>) {
      const response = await channel.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
  }
}

function valueOf(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function failureOf(reply: Record<string, unknown>): { readonly code: string; readonly message: string } {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  const error = reply.error as { code: string; message: string }
  return { code: error.code, message: error.message }
}

/** The frozen carrier operation (preview or authorized) on disk. */
function carrierOperationOf(ops: ChannelOps, operationId: string): Record<string, unknown> {
  const path = join(ops.home, REDLINE_DATA_DIR_NAME, carrierFileName(operationId))
  assert.ok(existsSync(path), `the carrier ledger must exist at ${path}`)
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function confirmTokenOf(planned: Record<string, unknown>): Record<string, unknown> {
  const raw = String(planned.draftRevision)
  return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>
}

function planBody(ops: ChannelOps, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '按确认的形状继续做当前任务', ...over }
}

/** 一条完成的真实 run：真实检出 + 真实提交 + 已完工台账。 */
const channelMergeFixture = async (label: string): Promise<ChannelOps & { readonly runId: string; readonly sourceBranch: string; readonly runCwd: string; readonly runRoot: string; readonly devWorktree: string }> => {
  const ops = await boot()
  const devWorktree = join(ops.root, 'wt-dev')
  await git(ops.cwd, 'worktree', 'add', '-q', devWorktree, 'dev')
  const runId = `req-${label}`
  const sourceBranch = `guard/${runId}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把完工结果合回 dev',
    acceptance: '所有任务 DONE',
    discipline: '只做本地 --no-ff 合并',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'dsh',
    worktreeFrom: 'dev',
    dshHome: ops.home,
    storageMode: 'plugin-data',
    runId,
  })
  const runCwd = join(ops.root, 'wt-guard')
  await git(ops.cwd, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, 'dev')
  await finalizeDshWorktreeRun({
    home: ops.home,
    runId,
    created: { path: runCwd, branch: sourceBranch, baseCommit: await headOf(ops.cwd), repositoryRoot: ops.cwd },
  })
  await commitFile(runCwd, 'feature.txt', 'feature\n', 'feature commit')
  await patchState(prepared.root, state => ({
    ...state,
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' as const })),
    status: 'completed',
  }))
  await patchMeta(prepared.root, meta => ({ ...meta, phase: 'completed' }))
  return Object.assign(ops, { runId, sourceBranch, runCwd, runRoot: prepared.root, devWorktree })
}

/** Run `body` with a recording `git` in front of `PATH` (the channel spawns the real binary). */
async function withGitRecorder<T>(root: string, body: (calls: () => Promise<string[]>) => Promise<T>): Promise<T> {
  const bin = join(root, 'git-shim')
  const log = join(root, 'git-shim.log')
  mkdirSync(bin, { recursive: true })
  const { stdout } = await exec('/bin/sh', ['-c', 'command -v git'], { cwd: root })
  const real = stdout.trim()
  assert.notEqual(real, '', 'the real git must be on PATH')
  writeFileSync(log, '')
  writeFileSync(join(bin, 'git'), [
    '#!/bin/sh',
    'cwd=$(pwd)',
    `printf '%s\\t%s\\n' "$cwd" "$*" >> '${log.replaceAll("'", `'\\''`)}'`,
    `exec '${real}' "$@"`,
    '',
  ].join('\n'))
  chmodSync(join(bin, 'git'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous ?? ''}`
  try {
    return await body(async () => readFileSync(log, 'utf8').split('\n').filter(line => line !== ''))
  } finally {
    process.env.PATH = previous
  }
}

// ── N3 · 完工人工确认合并（docs/23 §1.3-3、§4.5） ───────────────────────────

describe('N3 · 完工人工确认合并（docs/23 §4.5）', () => {
  /**
   * 格 N3.1 — 可观测期望：缺 `confirm:'merge'` 或缺 `mergeToken` 的调用被立即判为
   * `badRequest` 而**不启动任何 git 进程**（更不用说写）。
   */
  it('N3.1 缺 confirm / 缺 mergeToken → 立即 badRequest，git 调用 0 次', async () => {
    const ops = await boot()
    await withGitRecorder(ops.root, async calls => {
      // 先证明记录器真的看到了 git 进程，否则「0 次」是空断言。
      await exec('git', ['--version'], { cwd: ops.cwd })
      const proof = await calls()
      assert.ok(proof.some(line => line.includes('--version')), `the recorder must see a git process: ${JSON.stringify(proof)}`)
      const baseline = (await calls()).length

      const withoutConfirm = failureOf(await ops.call({
        op: 'guard.merge.apply',
        sessionId: ops.sessionId,
        runId: 'req-n31',
        targetBranch: 'dev',
        mergeToken: 'a-preview-token',
      }))
      assert.equal(withoutConfirm.code, REDLINE_ERROR.badRequest, withoutConfirm.message)
      assert.match(withoutConfirm.message, /confirmation/i)

      const withoutToken = failureOf(await ops.call({
        op: 'guard.merge.apply',
        sessionId: ops.sessionId,
        runId: 'req-n31',
        targetBranch: 'dev',
        confirm: 'merge',
      }))
      assert.equal(withoutToken.code, REDLINE_ERROR.badRequest, withoutToken.message)
      assert.match(withoutToken.message, /token/i)

      assert.equal((await calls()).length, baseline, 'the confirmation gate must run before any git process')
    })
  })

  /**
   * 格 N3.2 — 可观测期望：`completed` / 全任务 DONE / 有 worktree / 有 branch 四项缺一即拒绝，
   * 且拒绝发生在第一次写调用之前。
   */
  it('N3.2 准入四项缺一即拒绝（未 completed / 任务非 DONE / 无 worktree / 无 branch），git 写 0 次', async () => {
    // ① 未 completed（正例见 N3.6/N3.10：同样形状改回 completed 即 canMerge:true）
    const notCompleted = await branchAFixture('n32a')
    await patchState(notCompleted.runRoot, state => ({ ...state, status: 'active' }))
    const a = await previewRunMerge(previewInputOf(notCompleted))
    assert.equal(a.canMerge, false, 'a run that is not completed has nothing to merge')
    assert.notEqual(a.reasonCode, 'ready')
    assert.deepEqual(writeCalls(notCompleted.recorder.calls), [])

    // ② 有任务不是 DONE
    const unfinished = await branchAFixture('n32b')
    await patchState(unfinished.runRoot, state => ({
      ...state,
      tasks: state.tasks.map((task, index) => index === 0 ? { ...task, status: 'TODO' as const } : task),
    }))
    const b = await previewRunMerge(previewInputOf(unfinished))
    assert.equal(b.canMerge, false, 'a run with an unfinished task must not merge')
    assert.notEqual(b.reasonCode, 'ready')
    assert.deepEqual(writeCalls(unfinished.recorder.calls), [])

    // ③ 没有 worktree
    const noWorktree = await branchAFixture('n32c')
    await patchState(noWorktree.runRoot, state => ({ ...state, worktree: { ...state.worktree, enabled: false } }))
    const c = await previewRunMerge(previewInputOf(noWorktree))
    assert.equal(c.canMerge, false, 'a run without an isolated worktree has no branch to merge')
    assert.notEqual(c.reasonCode, 'ready')
    assert.deepEqual(writeCalls(noWorktree.recorder.calls), [])

    // ④ 有 worktree 但没有 branch
    const noBranch = await branchAFixture('n32d')
    await patchState(noBranch.runRoot, state => ({ ...state, worktree: { ...state.worktree, branch: '' } }))
    const d = await previewRunMerge(previewInputOf(noBranch))
    assert.equal(d.canMerge, false, 'a run with no recorded branch has nothing to merge')
    assert.notEqual(d.reasonCode, 'ready')
    assert.deepEqual(writeCalls(noBranch.recorder.calls), [])
  })

  /**
   * 格 N3.3 — 可观测期望：四类非法目标（非法 ref、等于源分支、`guard/` 前缀、不是本仓存在的
   * 本地分支）全部拒绝；同时合法的 `dev` 在这一格里必须仍是 ready（否则「一律拒绝」也会绿）。
   */
  it('N3.3 targetBranch 四类非法全部拒绝，git 写 0 次；合法 dev 同时为 ready', async () => {
    const fixture = await branchAFixture('n33')
    await git(fixture.repo, 'branch', 'topic') // 存在但不是受支持的合并目标
    const cases: { readonly label: string; readonly target: string }[] = [
      { label: 'illegal ref name', target: 'bad..ref' },
      { label: 'the source branch itself', target: fixture.sourceBranch },
      { label: 'a guard branch', target: 'guard/some-other-run' },
      { label: 'an existing branch that is not a merge target', target: 'topic' },
    ]
    for (const item of cases) {
      const preview = await previewRunMerge(previewInputOf(fixture, item.target))
      assert.equal(preview.canMerge, false, `${item.label} must be refused`)
      assert.notEqual(preview.reasonCode, 'ready', `${item.label} must not be ready`)
    }
    // 同一夹具上的合法目标仍要放行：拒绝不是靠「全都拒绝」得到的。
    const ready = await previewRunMerge(previewInputOf(fixture, 'dev'))
    assert.equal(ready.canMerge, true, ready.reason ?? 'a legal local dev branch must be mergeable')
    assert.equal(ready.reasonCode, 'ready')

    // ④ 的另一半：`dev` 不在本仓（只有 main）→ 拒绝。
    const mainOnly = await mainOnlyFixture('n33b')
    assert.equal(await branchExists(mainOnly.repo, 'dev'), false, 'this fixture must not have a dev branch')
    const missing = await previewRunMerge(previewInputOf(mainOnly, 'dev'))
    assert.equal(missing.canMerge, false, 'a target branch that does not exist locally must be refused')
    assert.notEqual(missing.reasonCode, 'ready')

    assert.deepEqual(writeCalls(mainOnly.recorder.calls), [])
  })

  /**
   * 格 N3.4 — 可观测期望：源检出排除台账目录后必须干净；有未提交改动 → `source-dirty` 且
   * `dirtyFiles` 点名那个文件；台账目录自身的文件不算脏。
   */
  it('N3.4 源树脏 → source-dirty + dirtyFiles 点名；台账目录不计入', async () => {
    const dirty = await branchAFixture('n34a')
    await writeFile(join(dirty.runCwd, 'dirty.txt'), 'uncommitted work\n')
    const preview = await previewRunMerge(previewInputOf(dirty))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'source-dirty', preview.reason ?? '')
    assert.deepEqual([...preview.dirtyFiles], ['dirty.txt'])
    assert.deepEqual(writeCalls(dirty.recorder.calls), [])

    // 台账目录里的文件（收据/日志）不是任务的工作：排除后仍应 ready。
    const ledgerInside = await branchAFixture('n34b')
    const ledgerRoot = join(ledgerInside.runCwd, '.guard', 'runs', ledgerInside.runId)
    await seedRun({
      runRoot: ledgerRoot,
      runId: ledgerInside.runId,
      sourceBranch: ledgerInside.sourceBranch,
      worktreePath: ledgerInside.runCwd,
      storageMode: 'workspace-ignored',
      workspace: ledgerInside.repo,
    })
    await ledgerInside.recorder.calls.splice(0)
    await writeFile(join(ledgerRoot, 'notes.txt'), 'ledger scratch\n')
    const clean = await previewRunMerge({ ...previewInputOf(ledgerInside), runRoot: ledgerRoot })
    assert.equal(clean.canMerge, true, `the ledger directory must be excluded from the dirty scan: ${clean.reason ?? ''}`)
    assert.deepEqual([...clean.dirtyFiles], [], 'ledger files are never task work')

    // …但同一个检出台账目录之外多一个文件时，仍然必须是 source-dirty。
    await writeFile(join(ledgerInside.runCwd, 'real-work.txt'), 'not committed\n')
    const nowDirty = await previewRunMerge({ ...previewInputOf(ledgerInside), runRoot: ledgerRoot })
    assert.equal(nowDirty.canMerge, false)
    assert.equal(nowDirty.reasonCode, 'source-dirty')
    assert.deepEqual([...nowDirty.dirtyFiles], ['real-work.txt'], 'the ledger filter must not swallow real work')
  })

  /**
   * 格 N3.5 — 可观测期望：目标检出脏，或处于 merge/rebase/cherry-pick 中间态 → `target-dirty`，
   * 且目标检出的字节（status + 每个文件哈希）前后完全一致。
   */
  it('N3.5 目标树脏或目标检出中间态 → target-dirty，目标检出字节不变', async () => {
    const dirtyTarget = await branchAFixture('n35a')
    await writeFile(join(dirtyTarget.devWorktree, 'leftover.txt'), 'someone else work\n')
    const beforeDirty = await snapshot(dirtyTarget.devWorktree)
    const dirtyPreview = await previewRunMerge(previewInputOf(dirtyTarget))
    assert.equal(dirtyPreview.canMerge, false)
    assert.equal(dirtyPreview.reasonCode, 'target-dirty', dirtyPreview.reason ?? '')
    assert.ok(dirtyPreview.dirtyFiles.includes('leftover.txt'), `dirtyFiles must name the leftover, got ${JSON.stringify(dirtyPreview.dirtyFiles)}`)
    assert.deepEqual(await snapshot(dirtyTarget.devWorktree), beforeDirty, 'a refused preview must not touch the target checkout')
    assert.deepEqual(writeCalls(dirtyTarget.recorder.calls), [])

    const midMerge = await branchAFixture('n35b')
    const mergeHeadPath = (await git(midMerge.devWorktree, 'rev-parse', '--git-path', 'MERGE_HEAD')).trim()
    const mergeHead = resolve(midMerge.devWorktree, mergeHeadPath)
    await writeFile(mergeHead, `${await branchSha(midMerge.repo, midMerge.sourceBranch)}\n`)
    const beforeMid = await snapshot(midMerge.devWorktree)
    const midPreview = await previewRunMerge(previewInputOf(midMerge))
    assert.equal(midPreview.canMerge, false)
    assert.equal(midPreview.reasonCode, 'target-dirty', midPreview.reason ?? '')
    assert.deepEqual(await snapshot(midMerge.devWorktree), beforeMid, 'an in-progress checkout must stay byte-identical')
    assert.deepEqual(writeCalls(midMerge.recorder.calls), [])
    assert.ok(existsSync(mergeHead), 'the engine must not delete the marker it refused on')
  })

  /**
   * 格 N3.6 — 可观测期望：真冲突 → `conflict` + 逐条冲突文件；目标检出 `f.txt` 的 SHA-256 与
   * `git status --porcelain` 前后相同（零污染）。跨入口：apply 同结论。
   */
  it('N3.6 真冲突 → conflict + 冲突文件，目标检出字节零变化', async () => {
    const fixture = await branchAFixture('n36')
    // 两条分支都从 base 改同一个文件 → 真冲突。
    await commitFile(fixture.devWorktree, 'f.txt', 'target side\n', 'target edits f.txt')
    await commitFile(fixture.runCwd, 'f.txt', 'source side\n', 'source edits f.txt')
    await fixture.recorder.calls.splice(0)

    const before = await snapshot(fixture.devWorktree)
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false)
    assert.equal(preview.reasonCode, 'conflict', preview.reason ?? '')
    assert.deepEqual([...preview.conflictFiles], ['f.txt'])
    assert.deepEqual(await snapshot(fixture.devWorktree), before, 'a conflicted preview must not rewrite one byte of the target checkout')
    assert.equal(createHash('sha256').update(await readFile(join(fixture.devWorktree, 'f.txt'))).digest('hex'), before.files['f.txt'])

    // 跨入口一致：apply 用同一个（已失败的）令牌也必须报冲突，且仍然零改动。
    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, false)
    assert.equal((applied as Extract<MergeApplyResult, { ok: false }>).reasonCode, 'conflict')
    assert.deepEqual([...(applied as Extract<MergeApplyResult, { ok: false }>).conflictFiles ?? []], ['f.txt'])
    assert.deepEqual(await snapshot(fixture.devWorktree), before, 'a refused apply must not rewrite one byte either')
    // 预检本身只写对象库（docs/23 §4.5-2「纯对象库计算，磁盘工作区零修改」）：
    // 不许出现任何改 ref / 索引 / 检出的调用。
    assert.deepEqual(writeCalls(fixture.recorder.calls), [])
    assert.ok(countOf(fixture.recorder.calls, 'merge-tree') > 0, 'the conflict was predicted with the zero-write pre-check')
  })

  /**
   * 格 N3.7 — 可观测期望：源分支没有目标缺的提交（aheadCount 0），或源已是目标的祖先 →
   * `already-merged`，零写。
   */
  it('N3.7 aheadCount===0 或源已是目标祖先 → already-merged', async () => {
    const empty = await branchAFixture('n37a', { commitSource: false })
    const equal = await previewRunMerge(previewInputOf(empty))
    assert.equal(equal.canMerge, false)
    assert.equal(equal.reasonCode, 'already-merged', equal.reason ?? '')
    assert.equal(equal.aheadCount, 0)
    assert.deepEqual(writeCalls(empty.recorder.calls), [])

    // 源仍是祖先：目标又前进了一个提交，源没有任何目标缺的东西。
    await commitFile(empty.devWorktree, 'later.txt', 'later\n', 'target moves ahead')
    const ancestor = await previewRunMerge(previewInputOf(empty))
    assert.equal(ancestor.canMerge, false)
    assert.equal(ancestor.reasonCode, 'already-merged', ancestor.reason ?? '')
    assert.equal(ancestor.aheadCount, 0)
    assert.deepEqual(writeCalls(empty.recorder.calls), [])
  })

  /**
   * 格 N3.8 — 可观测期望：预览到确认之间**任何**一侧分支前进 → `guard.merge.apply` 拒绝
   * （通道答 `redline/conflict`），目标 ref 不动，未审提交没有并入。
   */
  it('N3.8 令牌 CAS：预览后源或目标分支被推进 → 拒绝且目标 ref 不动', async () => {
    // ① 通道入口：源（guard/<runId>）在预览后被推进。
    const ops = await channelMergeFixture('n38')
    const preview = valueOf(await ops.call({
      op: 'guard.merge.preview', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
    })) as unknown as MergePreview
    const targetHead = await branchSha(ops.cwd, 'dev')
    assert.equal(preview.targetHeadSha, targetHead)
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    const reviewedSourceSha = preview.sourceHeadSha

    const unreviewed = await commitFile(ops.runCwd, 'unreviewed.txt', 'sneaked in\n', 'unreviewed commit')
    assert.notEqual(unreviewed, reviewedSourceSha)

    const refused = failureOf(await ops.call({
      op: 'guard.merge.apply', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
      mergeToken: preview.mergeToken, confirm: 'merge',
    }))
    assert.equal(refused.code, REDLINE_ERROR.conflict, refused.message)
    assert.equal(await branchSha(ops.cwd, 'dev'), targetHead, 'the target ref must not move')
    assert.equal(await isAncestor(ops.cwd, unreviewed, targetHead), false, 'the unreviewed commit must not be merged')
    assert.equal(await isAncestor(ops.cwd, reviewedSourceSha, targetHead), false)

    // ② 引擎入口：目标（dev）在预览后被推进。
    const fixture = await branchAFixture('n38b')
    const first = await previewRunMerge(previewInputOf(fixture))
    assert.equal(first.canMerge, true, first.reason ?? '')
    const moved = await commitFile(fixture.devWorktree, 'moved.txt', 'moved\n', 'target moves after the preview')
    assert.notEqual(moved, first.targetHeadSha)
    const after = await applyRunMerge(applyInputOf(fixture, first))
    assert.equal(after.ok, false)
    assert.equal((after as Extract<MergeApplyResult, { ok: false }>).reasonCode, 'token-mismatch')
    assert.equal(await branchSha(fixture.repo, 'dev'), moved, 'the target ref must stay at the unreviewed-for commit')
    assert.equal(await isAncestor(fixture.repo, first.sourceHeadSha, moved), false, 'nothing was merged in')
    assert.equal((await parentsOf(fixture.repo, moved)).length, 1, 'no merge commit may be created')
  })

  /**
   * 格 N3.9 — 可观测期望：分支 A 用**锁定的提交**合并；`merge` 失败 → `merge --abort` 且恢复
   * 后 `git status` 干净、无 `MERGE_HEAD`、不写 `run.merged`；恢复无法验证时消息必须含
   * `could not be restored clean`，不得声称已恢复。
   */
  it('N3.9 分支 A 用锁定提交合并；失败即 abort 并验证恢复，无法验证时不得声称已恢复', async () => {
    // ① 可验证的恢复。
    const fixture = await branchAFixture('n39')
    const calls: string[][] = []
    const runner: GitRunner = async (cwd, args) => {
      const argv = [...args]
      calls.push(argv)
      if (argv[0] === 'merge' && !argv.includes('--abort')) {
        return { code: 1, stdout: '', stderr: 'simulated hook refusal' }
      }
      return await realAnswer(cwd, argv)
    }
    const fixturePreview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: runner })
    assert.equal(fixturePreview.canMerge, true, fixturePreview.reason ?? '')
    const applied = await applyRunMerge({ ...applyInputOf(fixture, fixturePreview), gitRun: runner })
    assert.equal(applied.ok, false)
    const failed = applied as Extract<MergeApplyResult, { ok: false }>
    assert.match(failed.message, /restored/i, failed.message)
    assert.doesNotMatch(failed.message, /could not be restored clean/)

    // 用的是锁定的提交，不是可变分支名。
    const mergeArgv = calls.find(argv => argv[0] === 'merge' && !argv.includes('--abort'))
    assert.ok(mergeArgv !== undefined, 'the merge command must have been attempted')
    assert.equal(mergeArgv?.at(-1), fixturePreview.sourceHeadSha, 'branch A must merge the locked commit id')
    assert.notEqual(mergeArgv?.at(-1), fixture.sourceBranch)
    assert.ok(calls.some(argv => argv[0] === 'merge' && argv.includes('--abort')), 'a failed merge must abort')

    // 恢复后的判据是事实，不是退出码：status 干净、无 MERGE_HEAD、HEAD 仍是目标提交。
    assert.equal((await git(fixture.devWorktree, 'status', '--porcelain')).trim(), '', 'the target checkout must be clean again')
    const mergeHeadPath = (await git(fixture.devWorktree, 'rev-parse', '--git-path', 'MERGE_HEAD')).trim()
    assert.equal(existsSync(resolve(fixture.devWorktree, mergeHeadPath)), false, 'no MERGE_HEAD may survive the abort')
    assert.equal(await headOf(fixture.devWorktree), fixturePreview.targetHeadSha, 'the checkout must be back at the target commit')
    const stateAfterFailure = await readStateFile(fixture.runRoot)
    assert.equal(stateAfterFailure.merged, undefined, 'a failed merge must not be audited')
    assert.equal((await readEventsIfAny(fixture.runRoot)).filter(event => event.type === 'run.merged').length, 0)

    // ② 恢复无法验证：status 读不出来时，消息必须自己说清「无法证明已恢复」。
    const blind = await branchAFixture('n39b')
    let breakStatus = false
    const blindRunner: GitRunner = async (cwd, args) => {
      const argv = [...args]
      if (argv[0] === 'merge' && !argv.includes('--abort')) {
        breakStatus = true
        return { code: 1, stdout: '', stderr: 'simulated hook refusal' }
      }
      if (argv[0] === 'status' && breakStatus) {
        return { code: 128, stdout: '', stderr: 'fatal: unable to read index' }
      }
      return await realAnswer(cwd, argv)
    }
    const blindPreview = await previewRunMerge({ ...previewInputOf(blind), gitRun: blindRunner })
    assert.equal(blindPreview.canMerge, true, blindPreview.reason ?? '')
    const blindResult = await applyRunMerge({ ...applyInputOf(blind, blindPreview), gitRun: blindRunner })
    assert.equal(blindResult.ok, false)
    assert.match((blindResult as Extract<MergeApplyResult, { ok: false }>).message, /could not be restored clean/)
    assert.match((blindResult as Extract<MergeApplyResult, { ok: false }>).message, /status exit 128/)
    assert.equal((await readStateFile(blind.runRoot)).merged, undefined, 'an unverified restore must not be audited either')
  })

  /**
   * 格 N3.10 — 可观测期望：目标未检出时走 `merge-tree` + `commit-tree` + CAS `update-ref`，
   * `checkout` 0 次，主仓仍在原分支，目标 ref 前进为双亲提交。
   */
  it('N3.10 分支 B（目标未检出）→ merge-tree + commit-tree + CAS update-ref，checkout 0 次', async () => {
    const fixture = await branchBFixture('n310')
    const mainHead = await headOf(fixture.repo)
    const targetHead = await branchSha(fixture.repo, 'dev')
    const worktreesBefore = (await git(fixture.repo, 'worktree', 'list', '--porcelain')).trim()

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    assert.equal(preview.targetWorktreePath, undefined, 'dev is checked out nowhere')
    assert.match(preview.commandPreview, /git checkout dev/)

    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, true, JSON.stringify(applied))
    const done = applied as Extract<MergeApplyResult, { ok: true }>
    assert.equal('targetWorktreePath' in done, false, 'branch B has no target worktree to report')

    const newTarget = await branchSha(fixture.repo, 'dev')
    assert.equal(newTarget, done.mergeSha, 'the target ref must point at the merge commit')
    assert.deepEqual(await parentsOf(fixture.repo, done.mergeSha), [targetHead, preview.sourceHeadSha], 'the merge commit has exactly the two reviewed parents')
    assert.equal((await git(fixture.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'main', 'the human checkout keeps its branch')
    assert.equal(await headOf(fixture.repo), mainHead, 'the human checkout keeps its commit')
    assert.equal((await git(fixture.repo, 'status', '--porcelain')).trim(), '', 'the human checkout keeps its bytes')
    assert.equal((await git(fixture.repo, 'worktree', 'list', '--porcelain')).trim(), worktreesBefore, 'no worktree was added or removed')

    assert.equal(countOf(fixture.recorder.calls, 'checkout'), 0, 'branch B must never check a branch out')
    assert.equal(countOf(fixture.recorder.calls, 'switch'), 0)
    assert.equal(countOf(fixture.recorder.calls, 'merge'), 0, 'branch B merges in the object database, not in a checkout')
    assert.ok(countOf(fixture.recorder.calls, 'merge-tree') >= 1, 'the tree came from the zero-write pre-check')
    assert.equal(countOf(fixture.recorder.calls, 'commit-tree'), 1)
    assert.equal(countOf(fixture.recorder.calls, 'update-ref'), 1)
    const cas = fixture.recorder.calls.find(argv => argv[0] === 'update-ref')
    assert.equal(cas?.[2], done.mergeSha, 'the CAS names the new commit')
    assert.equal(cas?.[3], targetHead, 'the CAS names the commit it expects to replace')
  })

  /**
   * 格 N3.11 — 可观测期望：整个合并生命周期里 `push`/`tag`/`reset`/`clean`/`checkout`/`branch`/
   * `worktree remove` 恒 0 次；但必须先证明记录器真的记录到了调用（否则是空断言）。
   */
  it('N3.11 白名单：push/tag/reset/clean/checkout/branch/worktree remove 恒 0 次', async () => {
    const checkedOut = await branchAFixture('n311a')
    const previewA = await previewRunMerge(previewInputOf(checkedOut))
    assert.equal(previewA.canMerge, true, previewA.reason ?? '')
    assert.equal((await applyRunMerge(applyInputOf(checkedOut, previewA))).ok, true)

    const notCheckedOut = await branchBFixture('n311b')
    const previewB = await previewRunMerge(previewInputOf(notCheckedOut))
    assert.equal(previewB.canMerge, true, previewB.reason ?? '')
    assert.equal((await applyRunMerge(applyInputOf(notCheckedOut, previewB))).ok, true)

    const all = [...checkedOut.recorder.calls, ...notCheckedOut.recorder.calls]
    // 记录器有效性：这些只读/受控命令真的发生过。
    assert.ok(countOf(all, 'rev-parse') > 0, `rev-parse must be recorded, got ${all.length} calls`)
    assert.ok(countOf(all, 'status') > 0, 'the dirty scan must be recorded')
    assert.ok(countOf(all, 'merge-tree') > 0, 'the zero-write pre-check must be recorded')
    assert.ok(countOf(all, 'merge') > 0, 'branch A really merged')
    assert.ok(countOf(all, 'commit-tree') > 0, 'branch B really built a merge commit')
    assert.ok(countOf(all, 'update-ref') > 0, 'branch B really moved the ref')

    for (const forbidden of ['push', 'tag', 'reset', 'clean', 'checkout', 'branch']) {
      assert.equal(countOf(all, forbidden), 0, `${forbidden} must never be called, got ${all.filter(argv => argv[0] === forbidden).map(argv => argv.join(' ')).join(' | ')}`)
    }
    assert.equal(all.filter(argv => argv[0] === 'worktree' && argv.includes('remove')).length, 0, 'worktree remove must never be called')
    assert.equal(all.filter(argv => argv[0] === 'worktree' && argv.includes('add')).length, 0, 'worktree add must never be called')
    assert.equal(all.filter(argv => argv[0] === 'worktree' && argv.includes('prune')).length, 0)
  })

  /**
   * 格 N3.12 — 可观测期望：成功后 `state.merged` 六字段齐全、`state.jsonl` 末行 `run.merged`；
   * 合并期间另一个写者改台账，该并发写必须被保留（不得整表覆盖）。
   */
  it('N3.12 审计 state.merged 字段齐全 + state.jsonl 末行 run.merged，并发写被保留', async () => {
    const fixture = await branchBFixture('n312')
    const at = 1_764_000_000_000
    const store = new GuardStore(fixture.runRoot)
    const calls: string[][] = []
    let concurrentWrote = false
    const runner: GitRunner = async (cwd, args) => {
      const argv = [...args]
      calls.push(argv)
      if (argv[0] === 'update-ref' && !concurrentWrote) {
        concurrentWrote = true
        // 合并正在落盘时另一个写者（运行时改模型/记阻塞）写台账。
        await store.mutate(current => ({ state: { ...current, goalBlocked: 'concurrent-writer', updatedAt: at - 1 } }))
      }
      return await realAnswer(cwd, argv)
    }
    const preview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: runner })
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    const applied = await applyRunMerge({ ...applyInputOf(fixture, preview), gitRun: runner, now: at })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(concurrentWrote, true, 'the fixture must really have written during the merge')

    const state = await readStateFile(fixture.runRoot)
    assert.ok(state.merged !== undefined, 'a successful merge must be audited')
    const merged = state.merged as NonNullable<GuardState['merged']>
    assert.deepEqual(
      { from: merged.from, fromSha: merged.fromSha, to: merged.to, toSha: merged.toSha, mergeSha: merged.mergeSha, at: merged.at },
      {
        from: preview.sourceBranch,
        fromSha: preview.sourceHeadSha,
        to: 'dev',
        toSha: preview.targetHeadSha,
        mergeSha: (applied as Extract<MergeApplyResult, { ok: true }>).mergeSha,
        at,
      },
    )
    assert.equal(state.goalBlocked, 'concurrent-writer', 'a concurrent ledger write must survive the audit')

    const events = await readEventsIfAny(fixture.runRoot)
    const last = events.at(-1)
    assert.ok(last !== undefined, 'state.jsonl must have a last line')
    assert.equal(last.type, 'run.merged', 'the audit event must be the last line')
    assert.equal(last.from, merged.from)
    assert.equal(last.fromSha, merged.fromSha)
    assert.equal(last.to, merged.to)
    assert.equal(last.toSha, merged.toSha)
    assert.equal(last.mergeSha, merged.mergeSha)
    assert.equal(last.at, at)
    assert.equal(events.filter(event => event.type === 'run.merged').length, 1, 'exactly one audit event per merge')
  })

  /**
   * 格 N3.13 — 可观测期望：合并不删源分支、不删工作树：`refs/heads/guard/<runId>` 仍在且
   * 指向原提交，`worktree remove` 0 次。
   */
  it('N3.13 合并不删源分支、不删工作树', async () => {
    const fixture = await branchAFixture('n313')
    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    const applied = await applyRunMerge(applyInputOf(fixture, preview))
    assert.equal(applied.ok, true, JSON.stringify(applied))

    assert.equal(await branchExists(fixture.repo, fixture.sourceBranch), true, 'the source branch must survive the merge')
    assert.equal(await branchSha(fixture.repo, preview.sourceBranch), preview.sourceHeadSha, 'and still point at the commit that was merged')
    assert.equal(existsSync(fixture.runCwd), true, 'the run worktree directory must survive')
    assert.equal(existsSync(join(fixture.runCwd, 'feature.txt')), true, 'its bytes must survive too')
    assert.equal(statSync(fixture.runCwd).isDirectory(), true)
    assert.equal(fixture.recorder.calls.filter(argv => argv[0] === 'worktree' && argv.includes('remove')).length, 0, 'worktree remove must be 0 calls')
    assert.equal(countOf(fixture.recorder.calls, 'branch'), 0, 'branch -D must be 0 calls')
    assert.equal(await isAncestor(fixture.repo, preview.sourceHeadSha, await branchSha(fixture.repo, 'dev')), true, 'the merge really landed')
  })
})

// ── N4 · 全量向后兼容（docs/23 §1.3-4、§2.2） ──────────────────────────────

/** 手写一份 v4.0 形状的台账：没有 v4.1 引入的任何字段。 */
async function writeLegacyLedger(input: {
  readonly root: string
  readonly runId: string
  readonly sessionId?: string
  readonly phase: RunMeta['phase']
  readonly status: GuardState['status']
  readonly worktree?: GuardState['worktree']
}): Promise<void> {
  await mkdir(input.root, { recursive: true })
  const state = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    goal: '老台账的目标：把漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    goalHash: 'legacy-goal-hash',
    tasks: [
      {
        id: 'T1',
        title: '落盘',
        status: 'DONE',
        scope: ['src/**'],
        dependsOn: [],
        acceptance: ['文件存在'],
        probes: [],
        requiredProbes: [],
        probeResults: {},
        evidence: [],
        attempts: [],
        scopeApprovedCount: 0,
        baselineDirty: {},
      },
      {
        id: 'T2',
        title: '复查',
        status: 'DONE',
        scope: ['src/**'],
        dependsOn: ['T1'],
        acceptance: ['测试通过'],
        probes: [],
        requiredProbes: [],
        probeResults: {},
        evidence: [],
        attempts: [],
        scopeApprovedCount: 0,
        baselineDirty: {},
      },
    ],
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: input.worktree ?? { enabled: false },
    milestoneEvery: 1,
    status: input.status,
    createdAt: 1,
    updatedAt: 7,
  }
  await writeFile(join(input.root, 'tasks.json'), JSON.stringify(state, null, 2))
  const meta = {
    version: GUARD_SCHEMA_VERSION,
    runId: input.runId,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    epoch: 1,
    goalHash: 'legacy-goal-hash',
    phase: input.phase,
    setup: { goal: true, anchors: true, guard: true, firstMessage: true },
    mirror: { mode: 'off' },
    createdAt: 1,
    updatedAt: 7,
  }
  await writeFile(join(input.root, 'run.json'), JSON.stringify(meta, null, 2))
}

describe('N4 · 全量向后兼容（docs/23 §1.3-4、§2.2）', () => {
  /**
   * 格 N4.1 — 可观测期望：手写的老台账（无 `worktreeMode`/`worktreePending`/`sourceWorkspace`）
   * 可读、摘要不掺 v4.1 字段，启动走旧链路（`worktrees.create` 0 次）。
   */
  it('N4.1 老台账可读、摘要不掺 v4.1 字段、启动不调 worktrees.create', async () => {
    const ops = await boot()
    const runId = 'req-legacy-n41'
    const runRoot = join(ops.cwd, 'docs', 'guard', runId)
    await writeLegacyLedger({ root: runRoot, runId, sessionId: ops.sessionId, phase: 'ready', status: 'active' })

    const summary = await findSupervisorRun(ops.cwd, ops.sessionId, ops.home)
    assert.ok(summary !== null, 'a handwritten legacy ledger must stay readable')
    assert.equal(summary.runId, runId)
    assert.equal(summary.status, 'active')
    assert.equal(summary.goal, '老台账的目标：把漂移修好')
    assert.equal(summary.done, 2)
    assert.equal(summary.total, 2)
    assert.deepEqual(summary.tasks.map(task => task.id), ['T1', 'T2'])
    assert.equal(summary.updatedAt, 7)

    // v4.1 新增的四个可选字段不得凭空出现在老台账上（docs/23 §4.6-2 / §4.2）。
    for (const key of ['worktreeMode', 'worktreeMissing', 'merged', 'mergeTargets']) {
      assert.equal(key in summary, false, `${key} must not be invented for a legacy ledger`)
    }
    assert.equal('worktreeBranch' in summary, false)
    assert.equal('worktreePath' in summary, false)
    assert.deepEqual(
      Object.keys(summary).sort(),
      ['done', 'enforcement', 'goal', 'parallel', 'pendingRequests', 'phase', 'runId', 'status', 'tasks', 'total', 'trajectory', 'updatedAt'],
      'the legacy summary key set must not grow',
    )

    // 启动：老台账走旧链路 —— 不建宿主工作树、不搬家，header 就是源仓。
    //
    // 发车用的老台账另写一份：它已经绑在某个 carrier 上（`run.json.sessionId` 是
    // `carrier.plan` 会算出的那个确定 id），这正是「上一次发车留下的老台账」的形状。
    const startupRunId = 'req-legacy-n41-start'
    await writeLegacyLedger({
      root: join(ops.cwd, 'docs', 'guard', startupRunId),
      runId: startupRunId,
      // 未绑定过任何会话：老台账里最常见的「已准备、还没发车」形状。
      phase: 'ready',
      status: 'active',
    })
    const planned = valueOf(await ops.call(planBody(ops, { guardTier: 'supervised', guardRunId: startupRunId })))
    assert.equal(ops.worktreeRequests.length, 0, 'a legacy ledger must never create a host worktree')

    const started = valueOf(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      confirmationToken: planned.draftRevision,
      humanTask: '按确认的形状继续做当前任务',
      guardTier: 'supervised',
      guardRunId: startupRunId,
    }))
    assert.equal(typeof (started.started as { sessionId?: unknown }).sessionId, 'string', 'the carrier session really started')
    const previewInput = carrierOperationOf(ops, String(planned.operationId)).executionInput as Record<string, unknown>
    assert.equal(previewInput.cwd, ops.cwd, 'a legacy non-worktree run works in the source project')
    assert.equal('projectCwd' in previewInput, false, 'no new field may be added to a legacy execution input')
    assert.equal('dshWorktree' in previewInput, false, 'a legacy ledger has no host worktree intent')
    assert.equal(ops.worktreeRequests.length, 0, 'startup must not call worktrees.create for a legacy ledger')
    assert.equal(ops.workingDirectorySets.length, 0, 'the legacy chain moves nobody: the run already works in its project')
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, ops.cwd)
  })

  /**
   * 格 N4.2 — 可观测期望：没有 `worktrees` 服务时 plugin 链路逐字不变：
   * `workingDirectory.set` 恰好 1 次、header 是源仓、`attachSupervisor` 在 setup 内被调用。
   */
  it('N4.2 无 worktrees 服务 → set 1 次、header=源仓、attachSupervisor 在 setup 内', async () => {
    const root = await tempRoot('n42')
    const repo = await initRepo(root)
    await git(repo, 'branch', 'dev')
    const checkout = join(root, '.guard', 'worktrees', 'req-n42')
    const runId = 'req-n42'
    await git(repo, 'worktree', 'add', '-q', '-b', `guard/${runId}`, checkout, 'dev')

    const order: string[] = []
    const workingDirectorySets: { readonly agent: unknown; readonly path: string }[] = []
    const creates: Record<string, unknown>[] = []
    const logs = new Map<string, unknown[]>()
    const seen = new Set<string>()
    const carrierId = 'session-redline-n42'
    const promptText = '按老链路发车的第一句话'

    const control = createRedlineSessionControl({
      agents: {
        get() { return undefined },
        async create(options: Record<string, unknown>) {
          order.push('create-begin')
          creates.push(options)
          const log: unknown[] = []
          logs.set(carrierId, log)
          const agent = {
            id: carrierId,
            session: { id: carrierId },
            options: options.agentOptions as CarrierAgentOptions,
            ctx: { preset: String((options.meta as { agentPreset?: string }).agentPreset) },
            inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
            followup(message: unknown) {
              log.push({ type: 'user/message', data: { message } })
              agent.inbox.nextTurn.push(message)
            },
          }
          const setup = options.setup as (agentCtx: unknown, agent: unknown) => Promise<void>
          await setup({
            get(title: string) {
              return title === 'systemPrompt' ? { section() { return () => {} }, context() { return () => {} } } : undefined
            },
          }, agent)
          order.push('create-end')
          return { agent, async dispose() {} }
        },
        async resume() { throw new Error('not used') },
      },
      agentPresets: {
        async mount() { return {} },
        async resolve() { return {} },
        composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
      },
      sessionQuery: {
        async readSession(id: string) {
          // 第一次读用来判 `created`（会话根本不存在）；之后就是同一份日志的冷读。
          if (!seen.has(id)) {
            seen.add(id)
            throw notFound()
          }
          return { session: { id }, events: structuredClone(logs.get(id) ?? []) }
        },
      },
      workspaceRegistry: {
        get() { return undefined },
      },
      sessionTitle: { rename() { return undefined } },
      sessions: { async flush() { return true } },
      workingDirectory: {
        get() { return undefined },
        async set(agent: unknown, path: string) {
          workingDirectorySets.push({ agent, path })
          return path
        },
      },
      // 组合里根本没有 `worktrees` 服务（也没有 dshHomePath）：这正是要证明的旧宿主形状。
      get(name: string) {
        if (name === 'worktrees') return undefined
        if (name === 'systemPrompt') return { section() { return () => {} }, context() { return () => {} } }
        return undefined
      },
      systemPrompt: { section() { return () => {} }, context() { return () => {} } },
    }, {
      attachSupervisor: (async (deps: { readonly cwd: string }) => {
        order.push(`attach:${deps.cwd}`)
      }) as never,
    })

    const result = await control.start({
      carrierId,
      cwd: checkout,
      projectCwd: repo,
      agentPreset: 'preset-a',
      agentOptions: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
      title: '↳ legacy carrier',
      promptRequestId: 'redline-prompt-n42',
      promptText,
      runtimeAnchor: '运行时规则',
      guardTier: 'supervised',
      guardRunId: runId,
    })

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(creates.length, 1, 'exactly one carrier session is created')
    assert.equal((creates[0]?.meta as { cwd?: string }).cwd, repo, 'the header names the SOURCE project')
    assert.equal('dshWorktree' in (creates[0] ?? {}), false, 'the plugin chain never passes a host worktree intent')
    assert.deepEqual(workingDirectorySets.map(entry => entry.path), [checkout], 'the plugin chain moves the session exactly once, into its own checkout')
    assert.equal(order.filter(step => step.startsWith('attach:')).length, 1, 'attachSupervisor is called once')
    assert.equal(order.findIndex(step => step.startsWith('attach:')) > order.indexOf('create-begin'), true, 'attachSupervisor runs inside the setup step')
    assert.equal(order.findIndex(step => step.startsWith('attach:')) < order.indexOf('create-end'), true)
    assert.equal(order.at(-1), 'create-end')
    await control.dispose()
  })

  /**
   * 格 N4.3 — 可观测期望：老 carrier 台账（execution input 里没有 `projectCwd`/`dshWorktree`）
   * 的确认令牌与旧算法逐字节一致；新字段一旦参与，令牌必须变（否则这条是空断言）。
   */
  it('N4.3 老 carrier 台账无新字段 → 确认令牌与旧算法逐字节一致', async () => {
    const ops = await boot()
    const task = '对于老台账，逐字任务：继续把漂移修好'

    const legacy = valueOf(await ops.call(planBody(ops, { humanTask: task })))

    // docs/13 §「确认令牌」：空锚点、message 模式下指纹就是 `stableFingerprint(任务)`。
    const legacyFingerprint = confirmTokenOf(legacy).taskFingerprint
    assert.equal(typeof legacyFingerprint, 'string')
    assert.equal(legacyFingerprint, stableFingerprint(task), 'the legacy token must be byte-identical to the old algorithm')

    // 冻结后的 execution input（老台账形状）必须一个字节都不多。
    valueOf(await ops.call({
      op: 'carrier.start', sessionId: ops.sessionId, confirmationToken: legacy.draftRevision, humanTask: task,
    }))
    const legacyInput = carrierOperationOf(ops, String(legacy.operationId)).executionInput as Record<string, unknown>
    assert.equal('projectCwd' in legacyInput, false, 'a legacy carrier input must not grow projectCwd')
    assert.equal('dshWorktree' in legacyInput, false, 'a legacy carrier input must not grow dshWorktree')
    assert.equal('guardTier' in legacyInput, false)

    // 反向控制：同一个任务只要多出一个档位字段，令牌就必须不同 —— 证明上面那条不是恒真。
    const tiered = valueOf(await ops.call(planBody(ops, {
      humanTask: task, guardTier: 'side-eval',
    })))
    const tieredFingerprint = confirmTokenOf(tiered).taskFingerprint
    assert.notEqual(tieredFingerprint, legacyFingerprint, 'a new field that really takes part must change the token')
    assert.equal(tieredFingerprint, stableFingerprint(`${task}\u0000guard-tier\u0000side-eval`))
  })

  /**
   * 格 N4.4 — 可观测期望：历史 `plugin` 检出（`.guard/worktrees/<runId>`）仍可迁移与发车：
   * `carrier.plan` 命中并冻结 `cwd=检出` / `projectCwd=源仓`，`carrier.start` 按旧链路搬家一次，
   * 且不调 `worktrees.create`。
   */
  it('N4.4 历史 plugin 检出（.guard/worktrees/<runId>）仍可迁移与发车', async () => {
    const ops = await boot()
    const runId = 'req-n44'
    const sourceBranch = `guard/${runId}`
    const checkout = join(ops.cwd, '.guard', 'worktrees', runId)
    await git(ops.cwd, 'worktree', 'add', '-q', '-b', sourceBranch, checkout, 'dev')
    await commitFile(checkout, 'feature.txt', 'feature\n', 'feature commit')
    // v4.0 形状：台账在检出自己的 docs/guard 下，没有 workspace/storageMode/worktreeMode。
    await writeLegacyLedger({
      root: join(checkout, 'docs', 'guard', runId),
      runId,
      phase: 'ready',
      status: 'active',
      worktree: { enabled: true, path: checkout, branch: sourceBranch },
    })

    const planned = valueOf(await ops.call(planBody(ops, { guardTier: 'supervised', guardRunId: runId })))
    assert.equal(ops.worktreeRequests.length, 0, 'planning must not create a host worktree')

    // 确认时调用方必须带上与预览相同的档位/run（否则指纹对不上，`redline/drafts-changed`）。
    const started = valueOf(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      confirmationToken: planned.draftRevision,
      humanTask: '按确认的形状继续做当前任务',
      guardTier: 'supervised',
      guardRunId: runId,
    }))
    assert.equal(typeof (started.started as { sessionId?: unknown }).sessionId, 'string', 'the carrier session really started')
    // 冻结并真正用于发车的 execution input：cwd = 检出，projectCwd = 源仓。
    const frozen = carrierOperationOf(ops, String(planned.operationId)).executionInput as Record<string, unknown>
    assert.equal(frozen.cwd, checkout, 'the frozen cwd must be the historical checkout')
    assert.equal(frozen.projectCwd, ops.cwd, 'the header must stay on the source project')
    assert.equal('dshWorktree' in frozen, false, 'a plugin checkout is not a host worktree')
    assert.equal(ops.worktreeRequests.length, 0, 'a historical plugin checkout must never ask the host for a worktree')
    assert.equal(ops.workingDirectorySets.length, 1, 'the historical chain moves the session exactly once')
    assert.equal(ops.workingDirectorySets[0]?.path, checkout, 'and moves it into the checkout')
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, ops.cwd, 'the header keeps the source project')
    assert.equal(existsSync(join(checkout, 'feature.txt')), true, 'the historical checkout keeps its bytes')
    assert.equal(await branchExists(ops.cwd, sourceBranch), true, 'the historical branch is untouched')
  })
})

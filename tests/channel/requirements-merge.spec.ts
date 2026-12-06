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
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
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

/**
 * 把一个空目录做成「`main` + 一个基线提交」的仓库。
 *
 * 这是模板仓库的唯一形状定义：`beforeAll` 只会执行它一次，之后每个夹具靠
 * `fs.cp` 拿一份独立副本。
 */
async function seedRepository(repo: string): Promise<void> {
  await mkdir(join(repo, 'src'), { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main', '.')
  await git(repo, 'config', 'user.email', 'req@test')
  await git(repo, 'config', 'user.name', 'req')
  await git(repo, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(repo, 'f.txt'), 'base\n')
  await writeFile(join(repo, 'src', 'app.ts'), 'export const base = 1\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'base')
}

/**
 * Template repo pattern：一次 `git init` + `config` + `add` + `commit`，之后每个
 * 夹具只做一次 `fs.cp`。
 *
 * 为什么值得：这套用例的每个夹具原本都要重新 fork 6–7 次 `git`（init、3×config、
 * add、commit），拆细 N3.2 之后一个文件里就有二十几次。低配机 / Windows 上
 * 「进程创建」正是最贵的一段，重复的种子步骤只是把同一件事做很多遍。
 *
 * 隔离性不打折：副本有自己的目录、自己的 `.git`（refs / objects / config 全在副本里），
 * 模板本身在 `beforeAll` 之后只被读取，任何用例都不可能改到兄弟用例的仓库。
 */
let templateRepo = ''

beforeAll(async () => {
  // 故意不进 `roots`：`afterEach` 会清空 `roots`，模板必须活过整个文件。
  const root = await realpath(await mkdtemp(join(tmpdir(), 'req-merge-template-')))
  templateRepo = join(root, 'repo')
  await seedRepository(templateRepo)
})

afterAll(async () => {
  if (templateRepo !== '') await rm(dirname(templateRepo), { recursive: true, force: true })
})

/** 一份完全独立的仓库副本：独立目录、独立 `.git`，与模板和兄弟用例互不影响。 */
async function initRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  await cp(templateRepo, repo, { recursive: true })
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

interface RecordedCall {
  readonly cwd: string
  readonly argv: string[]
}

interface Recorder {
  readonly runner: GitRunner
  /** 每个被调用 argv 的副本（可变数组，测试里随调用增长）。 */
  readonly calls: string[][]
  /** 同上，但连 `cwd` 一起记：`merge --abort` 必须在目标检出里执行，否则它在别处 abort 也能过。 */
  readonly entries: RecordedCall[]
}

/** 记录每个 argv（和 cwd），然后真的执行它：只有真执行，白名单断言才有意义。 */
function recorder(): Recorder {
  const calls: string[][] = []
  const entries: RecordedCall[] = []
  const runner: GitRunner = async (cwd, args) => {
    const argv = [...args]
    calls.push(argv)
    entries.push({ cwd, argv })
    return await realAnswer(cwd, argv)
  }
  return { runner, calls, entries }
}

/**
 * git 的全局前缀各自吃掉后面一个值，真实子命令在它们之后。
 *
 * 判据必须是「解析出的子命令」，不是 `argv[0]`：`-C <path> merge …`、`-c k=v merge …`、
 * `--git-dir=<dir> merge …` 的 `argv[0]` 分别是 `-C` / `-c` / `--git-dir`，用 `argv[0]`
 * 断零等于让一条禁令可以被一个前缀绕开（也等于让 `countOf` 数不到真实调用）。
 */
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])
const GIT_GLOBAL_INLINE = ['--git-dir=', '--work-tree=', '--namespace=', '--exec-path=', '--config-env=']

/** 真实子命令在 argv 里的位置；`undefined` = 这串参数里没有子命令。 */
function subcommandIndex(argv: readonly string[]): number | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (GIT_GLOBAL_WITH_VALUE.has(arg)) { index += 1; continue }
    if (GIT_GLOBAL_INLINE.some(prefix => arg.startsWith(prefix))) continue
    if (arg.startsWith('-')) continue
    return index
  }
  return undefined
}

/**
 * 一行 `PATH` 垫片日志（`<cwd>\t<argv 拼成一行>`）里真正执行的子命令。
 *
 * 垫片只能把 argv 用空格拼起来，所以这里只取「第一个非选项 token」——它正好是 git 的子命令，
 * 后面紧跟着的 `-m <commit message>`（含空格）不会影响判定。
 */
function recordedSubcommandOf(line: string): string | undefined {
  const tab = line.indexOf('\t')
  if (tab < 0) return undefined
  const args = line.slice(tab + 1).split(/\s+/).filter(token => token !== '')
  const index = subcommandIndex(args)
  return index === undefined ? undefined : args[index]
}

/** 会改 ref / 索引 / 检出的子命令：拒绝时必须一次都没有。 */
const WRITE_SUBCOMMANDS = new Set(['add', 'branch', 'checkout', 'commit', 'commit-tree', 'fetch', 'merge', 'push', 'rebase', 'reset', 'restore', 'switch', 'tag', 'update-index', 'update-ref'])

function writeCalls(calls: readonly (readonly string[])[]): string[] {
  return calls.filter(argv => {
    const index = subcommandIndex(argv)
    return index !== undefined && WRITE_SUBCOMMANDS.has(argv[index] ?? '')
  }).map(argv => argv.join(' '))
}

function countOf(calls: readonly (readonly string[])[], first: string, second?: string): number {
  return calls.filter(argv => {
    const index = subcommandIndex(argv)
    if (index === undefined || argv[index] !== first) return false
    return second === undefined || argv[index + 1] === second
  }).length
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
async function boot(options: {
  /** An OPEN turn: every merge entry point must refuse to act inside one. */
  readonly turnOpen?: boolean
} = {}): Promise<ChannelOps> {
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
  const sourceSession = createSession(ctx, undefined, { meta: { cwd } })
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
    // 已关闭的轮次（默认）：每个合并 op 都要求轮次边界。`turnOpen` 是反面的输入。
    async listEvents() {
      return options.turnOpen === true
        ? [{ type: 'turn/start' }]
        : [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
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
const channelMergeFixture = async (
  label: string,
  options: { readonly turnOpen?: boolean } = {},
): Promise<ChannelOps & { readonly runId: string; readonly sourceBranch: string; readonly runCwd: string; readonly runRoot: string; readonly devWorktree: string }> => {
  const ops = await boot(options)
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

      // 「缺」还有两种更常见的写法，判定表 §4.5-3 的措辞是「缺 `confirm: 'merge'` 或
      // 缺 `mergeToken` → 立即 badRequest」：一个存在但**不是** `merge` 的确认词，和
      // 一个只有空格的令牌，都不是确认。只测「键不存在」时，一个把任意非空字符串当成
      // 确认、把空白令牌当成令牌的实现会全绿。
      const wrongConfirm = failureOf(await ops.call({
        op: 'guard.merge.apply',
        sessionId: ops.sessionId,
        runId: 'req-n31',
        targetBranch: 'dev',
        mergeToken: 'a-preview-token',
        confirm: 'yes',
      }))
      assert.equal(wrongConfirm.code, REDLINE_ERROR.badRequest, wrongConfirm.message)
      assert.match(wrongConfirm.message, /confirmation/i)

      const blankToken = failureOf(await ops.call({
        op: 'guard.merge.apply',
        sessionId: ops.sessionId,
        runId: 'req-n31',
        targetBranch: 'dev',
        mergeToken: '   ',
        confirm: 'merge',
      }))
      assert.equal(blankToken.code, REDLINE_ERROR.badRequest, blankToken.message)
      assert.match(blankToken.message, /token/i)

      assert.equal((await calls()).length, baseline, 'the confirmation gate must run before any git process')
    })
  })

  /**
   * 格 N3.2 — 可观测期望：`completed` / 全任务 DONE / 有 worktree / 有 branch 四项缺一即拒绝，
   * 且拒绝发生在第一次写调用之前。
   *
   * 判据必须精确到 `reasonCode`（`not-completed` / `no-worktree`），不是 `!== 'ready'`：
   * 后者会被「一律回 not-completed」的实现骗过。归属（`ownershipGate`）与轮次
   * （`anchorGate`）是 §4.5-1 第一条硬前置，只在通道层存在，所以单独走 RPC。
   */
  // 判定表把四类准入归到两个 code：前两项是「还没完工」，后两项是「没有可合并的工作树」。
  //
  // 六个引擎子场景**彼此独立**——每个都自建夹具、自改台账——所以各占一个 `it()`：
  // 一格失败只红一格并直接点名（`$slug`），兄弟场景照常执行。原来挤在一个 `it()` 里，
  // 一次失败会吞掉后面所有子场景，报告里也看不出是哪一格坏的。
  const n32EngineCases: {
    readonly slug: string
    readonly code: 'not-completed' | 'no-worktree'
    readonly patch: (state: GuardState) => GuardState
    readonly patchMeta?: (meta: RunMeta) => RunMeta
  }[] = [
    {
      slug: 'n32a-not-completed',
      code: 'not-completed',
      patch: state => ({ ...state, status: 'active' }),
    },
    {
      slug: 'n32b-task-todo',
      code: 'not-completed',
      patch: state => ({
        ...state,
        tasks: state.tasks.map((task, index) => index === 0 ? { ...task, status: 'TODO' as const } : task),
      }),
    },
    // 追加：状态是 completed 但记录里 phase 还不是 completed —— §4.5-1 要求两者同时成立。
    {
      slug: 'n32c-phase-running',
      code: 'not-completed',
      patch: state => state,
      patchMeta: meta => ({ ...meta, phase: 'running' }),
    },
    // 追加：`tasks.length > 0` 是硬前置；空任务表没有「全部 DONE」可言。
    {
      slug: 'n32d-no-tasks',
      code: 'not-completed',
      patch: state => ({ ...state, tasks: [], activeTaskIds: [] }),
    },
    {
      slug: 'n32e-no-worktree',
      code: 'no-worktree',
      patch: state => ({ ...state, worktree: { ...state.worktree, enabled: false } }),
    },
    {
      slug: 'n32f-empty-branch',
      code: 'no-worktree',
      patch: state => ({ ...state, worktree: { ...state.worktree, branch: '' } }),
    },
  ]

  it.each(n32EngineCases)('N3.2 准入四项缺一即拒绝 · $slug → $code（git 写 0 次）', async item => {
    const fixture = await branchAFixture(item.slug)
    await patchState(fixture.runRoot, item.patch)
    if (item.patchMeta !== undefined) await patchMeta(fixture.runRoot, item.patchMeta)
    await fixture.recorder.calls.splice(0)

    const preview = await previewRunMerge(previewInputOf(fixture))
    assert.equal(preview.canMerge, false, `${item.slug}: nothing to merge`)
    assert.equal(preview.reasonCode, item.code, `${item.slug}: ${preview.reason ?? ''}`)
    assert.deepEqual(writeCalls(fixture.recorder.calls), [], `${item.slug}: a refused preview writes nothing`)

    // 跨入口一致：同一条台账、同一个目标，apply 必须给出**同一个** code 且同样零写。
    const applied = await applyRunMerge({ ...applyInputOf(fixture, preview), mergeToken: 'not-a-preview-token' })
    assert.equal(applied.ok, false, `${item.slug}: apply must refuse too`)
    const refusedApply = applied as Extract<MergeApplyResult, { ok: false }>
    assert.equal(refusedApply.reasonCode, item.code, `${item.slug}: apply said ${refusedApply.reasonCode} (${refusedApply.message})`)
    assert.deepEqual(writeCalls(fixture.recorder.calls), [], `${item.slug}: a refused apply writes nothing`)
  })

  it('N3.2 ⑤ 归属闸门：台账属于另一个会话 → 预览与 apply 都 badRequest，目标 ref 不动', async () => {
    // 先证明同一夹具本来是 ready，否则「这条通道一律拒绝」也能过。
    const foreignOps = await channelMergeFixture('n32-owner')
    const healthy = valueOf(await foreignOps.call({
      op: 'guard.merge.preview', sessionId: foreignOps.sessionId, runId: foreignOps.runId, targetBranch: 'dev',
    })) as unknown as MergePreview
    assert.equal(healthy.canMerge, true, healthy.reason ?? 'the ownership fixture must be mergeable first')
    const devBefore = await branchSha(foreignOps.cwd, 'dev')
    await patchMeta(foreignOps.runRoot, meta => ({ ...meta, sessionId: 'another-session' }))
    const foreignPreview = failureOf(await foreignOps.call({
      op: 'guard.merge.preview', sessionId: foreignOps.sessionId, runId: foreignOps.runId, targetBranch: 'dev',
    }))
    assert.equal(foreignPreview.code, REDLINE_ERROR.badRequest, foreignPreview.message)
    const foreignApply = failureOf(await foreignOps.call({
      op: 'guard.merge.apply', sessionId: foreignOps.sessionId, runId: foreignOps.runId, targetBranch: 'dev',
      mergeToken: healthy.mergeToken, confirm: 'merge',
    }))
    assert.equal(foreignApply.code, REDLINE_ERROR.badRequest, foreignApply.message)
    assert.equal(await branchSha(foreignOps.cwd, 'dev'), devBefore, 'an unowned run must not move the target ref')
  })

  it('N3.2 ⑥ 开轮次闸门：轮次未关闭 → 预览与 apply 都 turnOpen，目标 ref 不动', async () => {
    // `anchorGate`，§4.5-1 第一条：合并必须落在轮次边界上。
    const busyOps = await channelMergeFixture('n32-turn', { turnOpen: true })
    const busyDevBefore = await branchSha(busyOps.cwd, 'dev')
    const busyPreview = failureOf(await busyOps.call({
      op: 'guard.merge.preview', sessionId: busyOps.sessionId, runId: busyOps.runId, targetBranch: 'dev',
    }))
    assert.equal(busyPreview.code, REDLINE_ERROR.turnOpen, busyPreview.message)
    const busyApply = failureOf(await busyOps.call({
      op: 'guard.merge.apply', sessionId: busyOps.sessionId, runId: busyOps.runId, targetBranch: 'dev',
      mergeToken: 'a-preview-token', confirm: 'merge',
    }))
    assert.equal(busyApply.code, REDLINE_ERROR.turnOpen, busyApply.message)
    assert.equal(await branchSha(busyOps.cwd, 'dev'), busyDevBefore, 'an open turn must not move the target ref')
  })

  /**
   * 格 N3.3 — 可观测期望：四类非法目标（非法 ref、等于源分支、`guard/` 前缀、不是本仓存在的
   * 本地分支）全部拒绝；同时合法的 `dev` 在这一格里必须仍是 ready（否则「一律拒绝」也会绿）。
   *
   * 判据精确到 `invalid-target`：判定表把四类非法输入归到这一个 code，`!== 'ready'` 会让
   * 「一律回 not-completed」通过。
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
      assert.equal(preview.reasonCode, 'invalid-target', `${item.label}: ${preview.reason ?? ''}`)
      // 跨入口一致（同一条台账、同一个目标）：apply 也必须回 invalid-target，且零写。
      const applied = await applyRunMerge({ ...applyInputOf(fixture, preview, item.target), mergeToken: 'not-a-preview-token' })
      assert.equal(applied.ok, false, `${item.label}: apply must refuse too`)
      assert.equal(
        (applied as Extract<MergeApplyResult, { ok: false }>).reasonCode,
        'invalid-target',
        `${item.label}: apply said ${(applied as Extract<MergeApplyResult, { ok: false }>).reasonCode}`,
      )
    }
    assert.deepEqual(writeCalls(fixture.recorder.calls), [], 'refusing an illegal target writes nothing')

    // 同一夹具上的合法目标仍要放行：拒绝不是靠「全都拒绝」得到的。
    const ready = await previewRunMerge(previewInputOf(fixture, 'dev'))
    assert.equal(ready.canMerge, true, ready.reason ?? 'a legal local dev branch must be mergeable')
    assert.equal(ready.reasonCode, 'ready')

    // ④ 的另一半：`dev` 不在本仓（只有 main）→ 拒绝。
    const mainOnly = await mainOnlyFixture('n33b')
    assert.equal(await branchExists(mainOnly.repo, 'dev'), false, 'this fixture must not have a dev branch')
    const missing = await previewRunMerge(previewInputOf(mainOnly, 'dev'))
    assert.equal(missing.canMerge, false, 'a target branch that does not exist locally must be refused')
    assert.equal(missing.reasonCode, 'invalid-target', missing.reason ?? '')
    const missingApply = await applyRunMerge({ ...applyInputOf(mainOnly, missing, 'dev'), mergeToken: 'not-a-preview-token' })
    assert.equal(missingApply.ok, false)
    assert.equal((missingApply as Extract<MergeApplyResult, { ok: false }>).reasonCode, 'invalid-target')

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
  // ①/② 是两条**独立**入口（各自的夹具、各自的分支、互不共享状态），所以各占一个
  // `it()`：任何一条红都精确指向「哪一侧被推进后错了」，而不是「N3.8 错了」。
  it('N3.8① 令牌 CAS（通道入口）：预览后源分支被推进 → conflict，目标 ref 不动', async () => {
    // 源（guard/<runId>）在预览后被推进。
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
  })

  it('N3.8② 令牌 CAS（引擎入口）：预览后目标分支被推进 → token-mismatch，不产生合并提交', async () => {
    // 目标（dev）在预览后被推进。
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
   *
   * 失败必须是**真的**：让 runner 直接回 `{code:1}` 不会在磁盘上留下任何东西，于是
   * 「abort 后干净」是一条空断言（本来就是干净的），也验证不了 abort 的 cwd。这里装一个
   * 真实的 `pre-merge-commit` hook 让它退出 1：git 会真的留下 `MERGE_HEAD` 与已暂存的
   * 改动，只有真的 `git -C <目标检出> merge --abort` 能把逐字节状态还回来。
   */
  it('N3.9 分支 A 用锁定提交合并；失败即 abort 并验证恢复，无法验证时不得声称已恢复', async () => {
    // ① 可验证的恢复：真实 hook 拒绝，磁盘上真的留下中间态。
    const fixture = await branchAFixture('n39')
    const mergeHeadPath = (await git(fixture.devWorktree, 'rev-parse', '--git-path', 'MERGE_HEAD')).trim()
    const mergeHead = resolve(fixture.devWorktree, mergeHeadPath)
    assert.equal(existsSync(mergeHead), false, 'the fixture must start without a merge in progress')
    // hooks 在 common dir（linked worktree 的 `.git` 是一个文件）。
    const hook = join(fixture.repo, '.git', 'hooks', 'pre-merge-commit')
    writeFileSync(hook, '#!/bin/sh\necho "police: refusing merge commit" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    const before = await snapshot(fixture.devWorktree)

    /** 引擎跑完 `merge` 之后、`merge --abort` 之前，磁盘上到底有什么。 */
    let residue: { readonly mergeHead: boolean; readonly status: string } | undefined
    const runner: GitRunner = async (cwd, args) => {
      const argv = [...args]
      fixture.recorder.calls.push(argv)
      fixture.recorder.entries.push({ cwd, argv })
      const answer = await realAnswer(cwd, argv)
      if (argv[0] === 'merge' && !argv.includes('--abort') && residue === undefined) {
        residue = {
          mergeHead: existsSync(mergeHead),
          status: (await git(cwd, 'status', '--porcelain')).trim(),
        }
      }
      return answer
    }
    const fixturePreview = await previewRunMerge({ ...previewInputOf(fixture), gitRun: runner })
    assert.equal(fixturePreview.canMerge, true, fixturePreview.reason ?? '')
    const applied = await applyRunMerge({ ...applyInputOf(fixture, fixturePreview), gitRun: runner })
    assert.equal(applied.ok, false)
    const failed = applied as Extract<MergeApplyResult, { ok: false }>
    assert.match(failed.message, /restored/i, failed.message)
    assert.doesNotMatch(failed.message, /could not be restored clean/)

    // 前提（少一条这句就退化成空断言）：失败真的在磁盘上留下了 git 中间态。
    assert.ok(residue !== undefined, 'the merge attempt must have been observed')
    assert.equal(residue.mergeHead, true, 'a refused merge commit leaves MERGE_HEAD behind; without it the abort assertions are vacuous')
    assert.notEqual(residue.status, '', 'a refused merge commit leaves staged changes behind; without them the abort assertions are vacuous')

    // 用的是锁定的提交，不是可变分支名。
    const mergeArgv = fixture.recorder.calls.find(argv => argv[0] === 'merge' && !argv.includes('--abort'))
    assert.ok(mergeArgv !== undefined, 'the merge command must have been attempted')
    assert.equal(mergeArgv?.at(-1), fixturePreview.sourceHeadSha, 'branch A must merge the locked commit id')
    assert.notEqual(mergeArgv?.at(-1), fixture.sourceBranch)

    // abort 必须在**目标检出**里执行：在别的目录 abort 只会报「没有可中止的合并」，
    // 「恢复干净」就成了巧合（残留本来就不在那里）。
    const abortEntry = fixture.recorder.entries.find(entry => entry.argv[0] === 'merge' && entry.argv.includes('--abort'))
    assert.ok(abortEntry !== undefined, 'a failed merge must abort')
    assert.equal(abortEntry?.cwd, fixture.devWorktree, 'merge --abort must run in the target checkout')

    // 恢复后的判据是事实，不是退出码：逐字节回到失败前（status + 每个文件哈希）。
    assert.deepEqual(await snapshot(fixture.devWorktree), before, 'the target checkout must be byte-identical again')
    assert.equal((await git(fixture.devWorktree, 'status', '--porcelain')).trim(), '', 'the target checkout must be clean again')
    assert.equal(existsSync(mergeHead), false, 'no MERGE_HEAD may survive the abort')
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
   * 格 N3.11+ — 同一条禁令，换一条**不经过注入 runner**的路径。
   *
   * 引擎侧的记录器看不到通道自己 `execFile` 出来的 git 进程，所以「通道没有任何禁用命令」
   * 需要一个真正的前缀：`PATH` 上的 git 垫片。这条用例把「预览 → 失败（令牌过期）→
   * 再预览 → 成功」全跑一遍，证明通道的每一条路径都没偷偷 push/checkout/branch。
   */
  it('N3.11+ 通道全路径（预览 + 失败 + 合并）经 PATH 垫片：禁用子命令恒 0 次', async () => {
    const ops = await channelMergeFixture('n311plus')
    await withGitRecorder(ops.root, async calls => {
      const preview = valueOf(await ops.call({
        op: 'guard.merge.preview', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
      })) as unknown as MergePreview
      assert.equal(preview.canMerge, true, preview.reason ?? '')
      const targetBefore = await branchSha(ops.cwd, 'dev')

      // 失败路径：预览之后源分支被推进，令牌作废 —— 通道必须拒，且不写。
      const moved = await commitFile(ops.runCwd, 'late.txt', 'late\n', 'commit after the preview')
      const refused = failureOf(await ops.call({
        op: 'guard.merge.apply', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
        mergeToken: preview.mergeToken, confirm: 'merge',
      }))
      assert.equal(refused.code, REDLINE_ERROR.conflict, refused.message)
      assert.equal(await branchSha(ops.cwd, 'dev'), targetBefore, 'the refused attempt must not move the target')

      // 成功路径：重新预览（现在看得到新提交）后真的合并。
      const again = valueOf(await ops.call({
        op: 'guard.merge.preview', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
      })) as unknown as MergePreview
      assert.equal(again.sourceHeadSha, moved, 'the new preview sees the moved source')
      assert.equal(again.canMerge, true, again.reason ?? '')
      const applied = valueOf(await ops.call({
        op: 'guard.merge.apply', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
        mergeToken: again.mergeToken, confirm: 'merge',
      })) as unknown as Record<string, unknown>
      const mergeSha = String(applied.mergeSha ?? '')
      assert.notEqual(mergeSha, '', 'the successful path really merged')

      // 记录器有效性：垫片真的看到了通道 spawn 的 git，且真的走到 merge。
      const lines = await calls()
      assert.ok(lines.length > 0, 'the shim must record the channel git processes')
      const seen = lines.map(recordedSubcommandOf).filter((name): name is string => name !== undefined)
      assert.ok(seen.includes('merge-tree'), `the zero-write pre-check must be recorded: ${JSON.stringify(seen.slice(0, 20))}`)
      assert.ok(seen.includes('merge'), `the successful --no-ff merge must be recorded: ${JSON.stringify(seen.slice(0, 20))}`)
      assert.ok(seen.includes('status'), 'the dirty scans must be recorded')

      for (const forbidden of ['push', 'tag', 'reset', 'clean', 'checkout', 'branch']) {
        assert.equal(seen.filter(name => name === forbidden).length, 0, `${forbidden} must never be called on the channel path`)
      }
      // `worktree remove/add/prune` 同样恒 0：垫片行只保留子命令，所以按行原文判断。
      for (const line of lines) {
        const args = line.slice(line.indexOf('\t') + 1).split(/\s+/).filter(token => token !== '')
        const index = subcommandIndex(args)
        if (index === undefined || args[index] !== 'worktree') continue
        assert.equal(
          ['remove', 'add', 'prune'].some(word => args.includes(word)),
          false,
          `worktree remove/add/prune must never be called on the channel path: ${line}`,
        )
      }
    })
  })

  /**
   * 格 N3.12+ — 跨入口一致 + 审计：通道层 `guard.merge.apply` 的**成功**正例。
   *
   * 需求 §4.5-3 的返回值是 `{ mergeSha, sourceBranch, targetBranch, targetWorktreePath }` 并
   * 落盘 `state.merged` / `run.merged`。本文件的另外三次 apply 全都是失败预期，只测失败时
   * 一个「通道层永远回错误」的实现会全绿。
   */
  it('N3.12+ 通道 guard.merge.apply 成功：mergeSha=目标新 HEAD、state/run 落盘、preview 与预览一致', async () => {
    const ops = await channelMergeFixture('n312plus')
    const targetBefore = await branchSha(ops.cwd, 'dev')
    const preview = valueOf(await ops.call({
      op: 'guard.merge.preview', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
    })) as unknown as MergePreview
    assert.equal(preview.canMerge, true, preview.reason ?? '')
    assert.equal(preview.targetHeadSha, targetBefore)
    assert.equal(preview.targetWorktreePath, ops.devWorktree, 'dev is checked out in the second worktree')

    const applied = valueOf(await ops.call({
      op: 'guard.merge.apply', sessionId: ops.sessionId, runId: ops.runId, targetBranch: 'dev',
      mergeToken: preview.mergeToken, confirm: 'merge',
    })) as unknown as Record<string, unknown> & { readonly preview?: MergePreview }

    // ① 返回契约（§4.5-3）。
    const mergeSha = String(applied.mergeSha ?? '')
    assert.notEqual(mergeSha, '', 'a successful merge must answer with its merge commit')
    assert.equal(applied.sourceBranch, preview.sourceBranch)
    assert.equal(applied.targetBranch, 'dev')
    assert.equal(applied.targetWorktreePath, ops.devWorktree)

    // ② `mergeSha` 就是目标分支的新 HEAD，且是一个双亲的 `--no-ff` 合并提交。
    const targetAfter = await branchSha(ops.cwd, 'dev')
    assert.notEqual(targetAfter, targetBefore, 'the target ref must move forward')
    assert.equal(targetAfter, mergeSha, 'the target branch must now point at mergeSha')
    assert.equal(await headOf(ops.devWorktree), mergeSha, 'the checked-out target worktree is at mergeSha')
    assert.deepEqual(
      await parentsOf(ops.cwd, mergeSha),
      [targetBefore, preview.sourceHeadSha],
      'a real --no-ff merge of the reviewed pair',
    )

    // ③ 落盘审计：`state.merged` + `state.jsonl` 的 `run.merged`。
    const state = await readStateFile(ops.runRoot)
    const merged = state.merged as NonNullable<GuardState['merged']>
    assert.ok(merged !== undefined, 'a successful channel merge must be audited on disk')
    assert.deepEqual(
      { from: merged.from, fromSha: merged.fromSha, to: merged.to, toSha: merged.toSha, mergeSha: merged.mergeSha },
      {
        from: preview.sourceBranch,
        fromSha: preview.sourceHeadSha,
        to: 'dev',
        toSha: preview.targetHeadSha,
        mergeSha,
      },
    )
    const mergedEvents = (await readEventsIfAny(ops.runRoot)).filter(event => event.type === 'run.merged')
    assert.equal(mergedEvents.length, 1, 'exactly one run.merged event')
    assert.equal(mergedEvents[0]!.mergeSha, mergeSha)

    // ④ 返回的 preview 就是人工审阅的那一份（同一对提交、同一个令牌）。
    assert.ok(applied.preview !== undefined, 'apply must return the preview it acted on')
    const echoed = applied.preview as MergePreview
    for (const key of ['canMerge', 'reasonCode', 'sourceBranch', 'sourceHeadSha', 'targetBranch', 'targetHeadSha', 'mergeToken'] as const) {
      assert.deepEqual(echoed[key], preview[key], `apply preview.${key} must match the reviewed preview`)
    }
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

// ── T3 · 合并回启动原分支（docs/23 §4.2 / §4.5 / §4.6-2） ────────────────────
//
// 需求判定表（期望值来自需求，不来自实现）：
//
//   A1 显式 `worktreeFrom` → 台账 `worktree.originBranch` 等于所选分支（dsh / plugin 两模式）。
//   A2 未显式 from → `originBranch` = 创建时源仓 HEAD 的真实分支名；`from` 仍缺席。
//   A3 detached HEAD 且未显式 from → `originBranch` 键缺席，准备仍成功（不得写 `''`/`HEAD`）。
//   A4 老台账无 `originBranch` → 读取 / 状态 / 合并全部兼容（无 origin 目标、不报错）。
//   A5 `finalizeDshWorktreeRun` 之后 `originBranch` 仍在（重试也不得改冻结值）。
//   A6 非 worktree run → 台账 `worktree` 里没有 `originBranch` 键。
//   B1 合法本地 originBranch → `mergeTargets[0].branch` 是它；dev/main/master/default 保留且去重；
//      `checkedOutAt` 只在该分支真的被检出时出现。
//   B2 originBranch 不存在于本地 / 是 `guard/*` / 等于源分支 → 不置顶，顺序回落 dev/main。
//   B3 共享卡 `SupervisorSummary` 暴露 `originBranch`（有则字符串，无则键缺席）。
//   C1 preview target=自定义 originBranch → `canMerge:true`，token 绑定该目标。
//   C2 apply target=自定义 originBranch → 本地 `--no-ff` 合并提交双亲，目标前进、源不动。
//   C3 target=源分支自身 → 拒（invalid-target）。
//   C4 target=`guard/...` → 拒（invalid-target，guard 分支永不是合并目标）。
//   C5 target=originBranch 但本地 ref 不存在 → 拒（invalid-target），零写。
//   C6 老台账（无 originBranch）target=真实存在的自定义分支 → 仍拒（白名单不扩大）。

/** 一个真实通道 run 的公共事实：从某个分支开出、已完工、`originBranch` 已冻结。 */
interface OriginRun {
  readonly ops: ChannelOps
  readonly runId: string
  readonly runRoot: string
  readonly runCwd: string
  readonly sourceBranch: string
  readonly sessionId: string
}

/**
 * 台账里抹掉 `originBranch`：模拟这一版之前的 run（老台账从没有这个键）。
 *
 * 用真台账再删键，而不是手写一份 JSON：`prepare`/`finalize` 写下的其余字段
 * （`repositoryRoot`、`path`、`baseCommit`）必须与真实形状完全一致，否则「兼容」
 * 断言的输入本身就不是老台账。
 */
function withoutOriginBranch(state: GuardState): GuardState {
  const worktree: Record<string, unknown> = { ...state.worktree }
  delete worktree.originBranch
  return { ...state, worktree: worktree as GuardState['worktree'] }
}

/**
 * 一轮真实 run：真 `git worktree add` 的检出、真 `finalizeDshWorktreeRun`、真完工台账。
 *
 * `headBranch` 是「未显式选择 from」这一格的输入：源仓当前 HEAD 是哪个分支，
 * 由夹具自己切过去，期望值就是这个真实分支名（不是 `HEAD` 字面量）。
 */
async function originRun(
  label: string,
  options: {
    readonly from?: string
    readonly headBranch?: string
    readonly branches?: readonly string[]
  } = {},
): Promise<OriginRun> {
  const ops = await boot()
  for (const branch of options.branches ?? []) await git(ops.cwd, 'branch', branch, 'main')
  if (options.headBranch !== undefined) await git(ops.cwd, 'checkout', '-q', options.headBranch)
  const runId = `req-t3-${label}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把完工结果合回启动原分支',
    acceptance: '只有一个本地 --no-ff 合并提交，没有 push/tag',
    discipline: '不 push、不 tag、不切别人的分支',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'dsh',
    ...(options.from === undefined ? {} : { worktreeFrom: options.from }),
    dshHome: ops.home,
    storageMode: 'plugin-data',
    runId,
  })
  const sourceBranch = `guard/${runId}`
  const runCwd = join(ops.root, 'wt-guard')
  // 未显式 from 时宿主从 HEAD 建树，所以夹具也必须从 HEAD 建树（同一事实）。
  const base = options.from ?? (await git(ops.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
  await git(ops.cwd, 'worktree', 'add', '-q', '-b', sourceBranch, runCwd, base)
  await finalizeDshWorktreeRun({
    home: ops.home,
    runId,
    created: {
      path: runCwd,
      branch: sourceBranch,
      baseCommit: (await git(ops.cwd, 'rev-parse', base)).trim(),
      repositoryRoot: ops.cwd,
    },
  })
  await commitFile(runCwd, 'feature.txt', 'feature\n', 'feature commit')
  await patchState(prepared.root, state => ({
    ...state,
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' as const })),
    status: 'completed',
  }))
  await patchMeta(prepared.root, meta => ({ ...meta, phase: 'completed', sessionId: ops.sessionId }))
  return { ops, runId, runRoot: prepared.root, runCwd, sourceBranch, sessionId: ops.sessionId }
}

/** 状态卡读到的摘要（与真实 `guard.supervisor` 同一个入口函数）。 */
async function originSummary(run: OriginRun): Promise<Record<string, unknown>> {
  const summary = await findSupervisorRun(run.runCwd, run.sessionId, run.ops.home, run.ops.cwd)
  assert.ok(summary !== null, 'a completed worktree run must produce a status card')
  return summary as unknown as Record<string, unknown>
}

function mergeTargetBranches(summary: Record<string, unknown>): string[] {
  const targets = (summary.mergeTargets as { readonly branch: string }[] | undefined) ?? []
  return targets.map(target => target.branch)
}

describe('T3 · 合并回启动原分支（docs/23 §4.2 / §4.5 / §4.6-2）', () => {
  /** T3-A1 — 显式 `worktreeFrom` 优先，两种工作树模式都写进台账。 */
  it('T3-A1 显式 from → originBranch 等于所选分支（dsh 与 plugin）', async () => {
    const dsh = await originRun('a1-dsh', { from: 'release/x', branches: ['release/x'] })
    const dshState = await readStateFile(dsh.runRoot)
    assert.equal(dshState.worktree.mode, 'dsh')
    assert.equal(dshState.worktree.originBranch, 'release/x')
    assert.equal(dshState.worktree.from, 'release/x', 'the explicit base keeps its historical key too')

    const ops = await boot()
    await git(ops.cwd, 'branch', 'release/x', 'main')
    const prepared = await prepareGuardRun(ops.cwd, {
      goal: '把完工结果合回启动原分支',
      acceptance: '只有一个本地 --no-ff 合并提交',
      discipline: '不 push、不 tag',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      worktreeFrom: 'release/x',
      dshHome: ops.home,
      storageMode: 'plugin-data',
      runId: 'req-t3-a1-plugin',
    })
    const pluginState = await readStateFile(prepared.root)
    // A plugin checkout keeps the historical ledger shape: `mode` is ABSENT and
    // means 'plugin', so this cell must not start writing it.
    assert.equal(pluginState.worktree.mode, undefined)
    assert.equal(pluginState.worktree.path, join(ops.cwd, '.guard', 'worktrees', 'req-t3-a1-plugin'))
    assert.equal(pluginState.worktree.originBranch, 'release/x')
    assert.equal(pluginState.worktree.from, 'release/x')
  })

  /** T3-A2 — 未显式 from：冻结创建时源仓 HEAD 的真实分支名，而不是 `HEAD` 字面量。 */
  it('T3-A2 未显式 from → originBranch 是源仓创建时的 HEAD 分支名', async () => {
    const onBase = await originRun('a2-main')
    const baseState = await readStateFile(onBase.runRoot)
    assert.equal(baseState.worktree.originBranch, 'main')
    assert.equal(baseState.worktree.from, undefined, 'no explicit from means no from key')

    // 源仓停在一条非默认分支上时，同一个问题必须回答那条分支。
    const onFeature = await originRun('a2-feature', { headBranch: 'feature/base', branches: ['feature/base'] })
    assert.equal((await readStateFile(onFeature.runRoot)).worktree.originBranch, 'feature/base')
  })

  /** T3-A3 — detached HEAD 没有「分支」可记：键缺席，但准备本身仍成功。 */
  it('T3-A3 detached HEAD 且未显式 from → originBranch 缺席，准备成功', async () => {
    const ops = await boot()
    await git(ops.cwd, 'checkout', '-q', '--detach')
    const prepared = await prepareGuardRun(ops.cwd, {
      goal: '把完工结果合回启动原分支',
      acceptance: '只有一个本地 --no-ff 合并提交',
      discipline: '不 push、不 tag',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: ops.home,
      storageMode: 'plugin-data',
      runId: 'req-t3-a3',
    })
    const state = await readStateFile(prepared.root)
    assert.equal(state.runId, 'req-t3-a3', 'the preparation itself still succeeded')
    assert.equal(Object.hasOwn(state.worktree, 'originBranch'), false, 'a detached HEAD names no branch')
    assert.equal(Object.values(state.worktree).includes('HEAD' as never), false, 'neither `HEAD` nor an empty string may be frozen')
    assert.equal(Object.values(state.worktree).includes('' as never), false)
  })

  /** T3-A4 — 老台账（无 originBranch）读取、状态卡、合并全部照旧。 */
  it('T3-A4 老台账无 originBranch → 读取/状态/合并兼容，且卡片不凭空造键', async () => {
    const run = await originRun('a4', { from: 'dev' })
    await patchState(run.runRoot, withoutOriginBranch)
    assert.equal(Object.hasOwn((await readStateFile(run.runRoot)).worktree, 'originBranch'), false)

    const summary = await originSummary(run)
    assert.deepEqual(mergeTargetBranches(summary), ['dev', 'main'], 'a legacy ledger offers exactly the old targets')
    assert.equal(Object.hasOwn(summary, 'originBranch'), false, 'no origin key is invented for a legacy ledger')

    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'dev',
    }))
    assert.equal(preview.reasonCode, 'ready', JSON.stringify(preview))
    assert.equal(preview.canMerge, true, 'a legacy ledger keeps merging into dev')
  })

  /** T3-A5 — 冻结值在「重试 prepare」与「finalize 搬家」两步里都必须透传。 */
  it('T3-A5 prepare 重试与 finalize（含幂等重试）之后 originBranch 仍在', async () => {
    const ops = await boot()
    await git(ops.cwd, 'branch', 'release/x', 'main')
    const card = {
      goal: '把完工结果合回启动原分支',
      acceptance: '只有一个本地 --no-ff 合并提交',
      discipline: '不 push、不 tag',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh' as const,
      dshHome: ops.home,
      storageMode: 'plugin-data' as const,
      runId: 'req-t3-a5',
    }
    const prepared = await prepareGuardRun(ops.cwd, { ...card, worktreeFrom: 'release/x' })
    assert.equal((await readStateFile(prepared.root)).worktree.originBranch, 'release/x')

    // 重试 prepare 也不能用「现在」的 HEAD 覆盖冻结值：换一条分支、且不再传 from，
    // 同一个 run id 的 originBranch 必须还是第一次冻结的那条。
    await git(ops.cwd, 'checkout', '-q', 'main')
    const retry = await prepareGuardRun(ops.cwd, card)
    assert.equal(retry.root, prepared.root)
    assert.equal((await readStateFile(prepared.root)).worktree.originBranch, 'release/x',
      'a retry keeps the branch the run was FIRST started from')
    assert.equal((await readStateFile(prepared.root)).worktree.from, undefined,
      'the latest card wins for `from`, but the frozen origin does not move')

    const runId = prepared.runId
    const runCwd = join(ops.root, 'wt-guard')
    await git(ops.cwd, 'worktree', 'add', '-q', '-b', `guard/${runId}`, runCwd, 'release/x')
    const created = {
      path: runCwd,
      branch: `guard/${runId}`,
      baseCommit: (await git(ops.cwd, 'rev-parse', 'release/x')).trim(),
      repositoryRoot: ops.cwd,
    }
    await finalizeDshWorktreeRun({ home: ops.home, runId, created })
    assert.equal((await readStateFile(prepared.root)).worktree.originBranch, 'release/x')

    // 幂等重试：finalize 再跑一次，不得用当时的 HEAD / 空值覆盖冻结值。
    await finalizeDshWorktreeRun({ home: ops.home, runId, created })
    assert.equal((await readStateFile(prepared.root)).worktree.originBranch, 'release/x')
  })

  /** T3-A6 — 非 worktree run 没有「启动分支」这回事。 */
  it('T3-A6 非 worktree run → 台账没有 originBranch 键', async () => {
    const ops = await boot()
    const prepared = await prepareGuardRun(ops.cwd, {
      goal: '不建工作树的一次运行',
      acceptance: '任务完成',
      discipline: '不 push',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: false,
      dshHome: ops.home,
      storageMode: 'plugin-data',
      runId: 'req-t3-a6',
    })
    const state = await readStateFile(prepared.root)
    assert.equal(state.worktree.enabled, false)
    assert.deepEqual(Object.keys(state.worktree).sort(), ['enabled'])
    assert.equal(Object.hasOwn(state.worktree, 'originBranch'), false)
  })

  /** T3-B1 — 合法 originBranch 置顶，既有目标保留且去重，checkedOutAt 只在检出时出现。 */
  it('T3-B1 合法 originBranch 置顶 mergeTargets，其余目标保留去重', async () => {
    const run = await originRun('b1', { from: 'release/x', branches: ['release/x'] })
    const summary = await originSummary(run)
    assert.equal(summary.originBranch, 'release/x', 'the card exposes the frozen origin branch')
    assert.deepEqual(mergeTargetBranches(summary), ['release/x', 'dev', 'main'], 'the origin target leads, the old targets stay')
    const first = (summary.mergeTargets as { readonly branch: string; readonly checkedOutAt?: string }[])[0]
    assert.equal(Object.hasOwn(first ?? {}, 'checkedOutAt'), false, 'an unchecked-out origin has no checkedOutAt key')

    // originBranch 本身就是 dev：仍是第一位，且绝不出现两次。
    const onDev = await originRun('b1-dev', { from: 'dev' })
    assert.deepEqual(mergeTargetBranches(await originSummary(onDev)), ['dev', 'main'])

    // 真的被检出时，checkedOutAt 就是那个 worktree 的真实路径。
    const checkout = join(run.ops.root, 'wt-origin')
    await git(run.ops.cwd, 'worktree', 'add', '-q', checkout, 'release/x')
    const checked = await originSummary(run)
    const checkedFirst = (checked.mergeTargets as { readonly branch: string; readonly checkedOutAt?: string }[])[0]
    assert.equal(checkedFirst?.branch, 'release/x')
    assert.equal(checkedFirst?.checkedOutAt, await realpath(checkout))
  })

  /** T3-B2 — 非法 / 无本地 ref / 等于源分支：不置顶，顺序回落。 */
  it('T3-B2 origin 非法/不存在/等于源分支 → 不进 mergeTargets，顺序回落', async () => {
    const run = await originRun('b2', { from: 'release/x', branches: ['release/x'] })
    const cases = ['release/missing', 'guard/other', run.sourceBranch]
    for (const illegal of cases) {
      await patchState(run.runRoot, state => ({ ...state, worktree: { ...state.worktree, originBranch: illegal } }))
      const summary = await originSummary(run)
      assert.deepEqual(mergeTargetBranches(summary), ['dev', 'main'], `illegal origin ${JSON.stringify(illegal)} must not lead`)
    }
  })

  /** T3-C1 — 自定义 originBranch 能预览，且 token 绑定的正是这个目标。 */
  it('T3-C1 preview target=自定义 originBranch → canMerge:true，token 绑定目标', async () => {
    const run = await originRun('c1', { from: 'feature/base', branches: ['feature/base'] })
    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'feature/base',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.targetBranch, 'feature/base')
    assert.notEqual(String(preview.mergeToken), '', 'a ready preview must hand out a token')

    const devBefore = await branchSha(run.ops.cwd, 'dev')
    // 同一个令牌 + 另一个（同样合法的）目标 → 必须判为「你审的不是这一对」。
    const wrong = failureOf(await run.ops.call({
      op: 'guard.merge.apply',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    assert.equal(wrong.code, REDLINE_ERROR.conflict, wrong.message)
    assert.match(wrong.message, /preview again/i, 'the repair is to preview again')
    assert.equal(await branchSha(run.ops.cwd, 'dev'), devBefore, 'a token-mismatch writes nothing')
  })

  /** T3-C2 — 真正的本地 `--no-ff` 合并：双亲、目标前进、源不动。 */
  it('T3-C2 apply target=自定义 originBranch → --no-ff 合并提交，目标前进、源不动', async () => {
    const run = await originRun('c2', { from: 'feature/base', branches: ['feature/base'] })
    const sourceBefore = (await git(run.ops.cwd, 'rev-parse', `refs/heads/${run.sourceBranch}`)).trim()
    const targetBefore = await branchSha(run.ops.cwd, 'feature/base')
    const runTreeBefore = await snapshot(run.runCwd)

    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'feature/base',
    }))
    const applied = valueOf(await run.ops.call({
      op: 'guard.merge.apply',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'feature/base',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    const mergeSha = String(applied.mergeSha)
    assert.match(mergeSha, /^[0-9a-f]{40,64}$/)

    // 合并提交有两个父：目标的旧 HEAD 与源分支 HEAD（顺序即 git 的 parent 顺序）。
    const parents = (await git(run.ops.cwd, 'rev-list', '--parents', '-n', '1', mergeSha)).trim().split(' ')
    assert.deepEqual(parents.slice(1), [targetBefore, sourceBefore])

    assert.equal(await branchSha(run.ops.cwd, 'feature/base'), mergeSha, 'the origin branch advanced to the merge commit')
    assert.equal((await git(run.ops.cwd, 'rev-parse', `refs/heads/${run.sourceBranch}`)).trim(), sourceBefore, 'the run branch did not move')
    assert.equal((await git(run.ops.cwd, 'show', 'feature/base:feature.txt')).trim(), 'feature', 'the merged tree carries the task bytes')
    assert.deepEqual(await snapshot(run.runCwd), runTreeBefore, 'the run checkout keeps every byte (no checkout was performed)')

    const state = await readStateFile(run.runRoot)
    assert.equal(state.merged?.to, 'feature/base')
    assert.equal(state.merged?.mergeSha, mergeSha)
  })

  /** T3-C3 — 合并回自己的源分支没有意义，永远是非法目标。 */
  it('T3-C3 target=源分支自身 → 拒（invalid-target），零写', async () => {
    const run = await originRun('c3', { from: 'feature/base', branches: ['feature/base'] })
    const before = await branchSha(run.ops.cwd, run.sourceBranch)
    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: run.sourceBranch,
    }))
    assert.equal(preview.canMerge, false, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'invalid-target')
    assert.match(String(preview.reason), /run branch itself/)
    // 跨入口一致：apply 复验同一份预览，结论仍是 invalid-target（不是「缺令牌」）。
    const applied = failureOf(await run.ops.call({
      op: 'guard.merge.apply',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: run.sourceBranch,
      mergeToken: 'a-token-nobody-previewed',
      confirm: 'merge',
    }))
    assert.equal(applied.code, REDLINE_ERROR.badRequest, applied.message)
    assert.match(applied.message, /invalid-target/)
    assert.equal(await branchSha(run.ops.cwd, run.sourceBranch), before)
  })

  /** T3-C4 — `guard/` 前缀永远不是合并目标，哪怕它被写进了 originBranch。 */
  it('T3-C4 target=guard/* → 拒（invalid-target，guard 分支永不是目标）', async () => {
    const run = await originRun('c4', { from: 'feature/base', branches: ['feature/base'] })
    await patchState(run.runRoot, state => ({ ...state, worktree: { ...state.worktree, originBranch: 'guard/other' } }))
    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'guard/other',
    }))
    assert.equal(preview.canMerge, false, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'invalid-target')
    assert.match(String(preview.reason), /guard branch is never a merge target/i)
    const applied = failureOf(await run.ops.call({
      op: 'guard.merge.apply',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'guard/other',
      mergeToken: 'a-token-nobody-previewed',
      confirm: 'merge',
    }))
    assert.equal(applied.code, REDLINE_ERROR.badRequest, applied.message)
    assert.match(applied.message, /invalid-target/)
    assert.match(applied.message, /guard branch is never a merge target/i)
  })

  /** T3-C5 — 台账说 originBranch，但本地 ref 已不存在：invalid-target，且零写。 */
  it('T3-C5 target=originBranch 但本地 ref 不存在 → invalid-target，零 git 写', async () => {
    const run = await originRun('c5', { from: 'feature/base', branches: ['feature/base'] })
    await patchState(run.runRoot, state => ({ ...state, worktree: { ...state.worktree, originBranch: 'release/missing' } }))
    await withGitRecorder(run.ops.root, async calls => {
      const preview = valueOf(await run.ops.call({
        op: 'guard.merge.preview',
        sessionId: run.sessionId,
        runId: run.runId,
        targetBranch: 'release/missing',
      }))
      assert.equal(preview.canMerge, false, JSON.stringify(preview))
      assert.equal(preview.reasonCode, 'invalid-target')
      assert.match(String(preview.reason), /does not exist/i, 'the refusal must say the local ref is missing')

      const applied = failureOf(await run.ops.call({
        op: 'guard.merge.apply',
        sessionId: run.sessionId,
        runId: run.runId,
        targetBranch: 'release/missing',
        mergeToken: 'a-token-nobody-previewed',
        confirm: 'merge',
      }))
      assert.equal(applied.code, REDLINE_ERROR.badRequest, applied.message)

      const log = await calls()
      assert.ok(log.length > 0, 'the recorder must really have seen the channel\'s git processes')
      const writes = log.filter(line => {
        const sub = recordedSubcommandOf(line)
        return sub !== undefined && WRITE_SUBCOMMANDS.has(sub)
      })
      assert.deepEqual(writes, [], 'a missing target ref must not reach any git write')
      assert.equal(await branchExists(run.ops.cwd, 'release/missing'), false)
    })
  })

  /** T3-C6 — 老台账的白名单不扩大：真实存在的自定义分支也不自动成为目标。 */
  it('T3-C6 老台账 target=真实存在的自定义分支 → 仍拒；dev 仍放行', async () => {
    const run = await originRun('c6', { from: 'feature/base', branches: ['feature/base'] })
    await patchState(run.runRoot, withoutOriginBranch)
    assert.equal(await branchExists(run.ops.cwd, 'feature/base'), true, 'the branch really exists — this is about the allowlist')

    const preview = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'feature/base',
    }))
    assert.equal(preview.canMerge, false, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'invalid-target')
    assert.match(String(preview.reason), /dev, main/, 'the refusal must name the real allowlist')
    const applied = failureOf(await run.ops.call({
      op: 'guard.merge.apply',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'feature/base',
      mergeToken: 'a-token-nobody-previewed',
      confirm: 'merge',
    }))
    assert.equal(applied.code, REDLINE_ERROR.badRequest, applied.message)
    assert.match(applied.message, /invalid-target/)

    const ready = valueOf(await run.ops.call({
      op: 'guard.merge.preview',
      sessionId: run.sessionId,
      runId: run.runId,
      targetBranch: 'dev',
    }))
    assert.equal(ready.canMerge, true, JSON.stringify(ready))
  })
})

/**
 * W05 · `control.start` 的 DSH 工作树全链路接线（`docs/23` §4.4，`docs/24` §3 W05、§4 第 6/7 行）。
 *
 * 为什么这些断言值得写：`control.start` 已经能建 7 步原子编排（W04），但**三条入口**
 * 还没把工作树意图送到它手上，于是本次升级要消灭的三种失败模式都还在：
 *
 *   1. **L1 规则会话**：宿主把会话搬进 `created.path` 之后，规则卡仍写「源项目」，
 *      冷启按卡挂载就落回源仓库跑（第 6 行：规则卡与 Side-Eval 必须落在 `created.path`）；
 *   2. **L2 待创建 run**：迁移弹窗只认「源仓库下的台账」，一个 `worktreePending` 的
 *      run 被答成 `missing for this workspace`，合法的待创建 run 永远迁不过去
 *      （第 7 行：同仓待创建 DSH run / 源会话工作树 run 必须通过）；
 *   3. **确认 token**：`dshWorktree` 不进指纹，确认前把基础分支从 `dev` 改成 `main`
 *      仍然沿用旧确认 —— 人审的和执行的不是同一棵树。
 *
 * 测试全部走**真实入口注册的路由**（`watchRedlineChannel`），只把宿主侧的服务换成
 * 记录型 fake：台账用真实临时 git 仓库 + 真实 `prepareGuardRun`，工作树用真实
 * `git worktree add`，所以「.guard/worktrees 不存在」「卡落盘字节」都是真判据。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { carrierFileName } from '../../src/shared/redline-carrier'
import { stableFingerprint } from '../../src/redline/manifest'
import { finalizeDshWorktreeRun, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { RunMeta } from '../../src/host/goal-supervisor/schema'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'

type GitRun = (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string }>
const run = promisify(execFile) as unknown as GitRun

const plugin = { name, inject, apply } as never
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const CARD = {
  task: '把目标漂移修好',
  goal: '把目标漂移修好',
  acceptance: '所有任务 DONE',
  discipline: '主会话只规划/分派/审查',
}
const TASKS = 'T1 | 落盘 | 文件存在 | src/**'
const HUMAN_TASK = '继续完成当前任务'

const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'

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

interface Ops {
  readonly ctx: Context
  /** Fake harness home; the plugin data directory (`anchors/`, carrier ledger) lives under it. */
  readonly home: string
  /** The source project: a real git repository with one commit and a `dev` branch. */
  readonly cwd: string
  readonly sessionId: string
  /** Every `agents.create` payload (a session created here is a real side effect). */
  readonly creates: Record<string, unknown>[]
  /** Every `worktrees.create` request the host service received. */
  readonly worktreeRequests: Record<string, unknown>[]
  /** Every Host directory move (`workingDirectory.set`). */
  readonly workingDirectorySets: { readonly agent: unknown; readonly path: string }[]
  readonly attachments: string[]
  setCreatedWorktree(created: DshCreatedWorktree): void
  setEffectiveCwd(directory: string): void
  setSessionCreatedWorktrees(records: readonly DshCreatedWorktree[]): void
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd })
  return stdout.trim()
}

/** A real repository: `worktree add`, `git status` and HEAD all have to be real. */
async function gitRepo(): Promise<string> {
  const cwd = tempRoot('w05-repo-')
  await git(cwd, ['init', '-q'])
  await git(cwd, ['config', 'user.email', 'w05@test'])
  await git(cwd, ['config', 'user.name', 'w05'])
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-qm', 'base'])
  // A real base branch, so `worktreeFrom` can name a branch that exists.
  await git(cwd, ['branch', '-q', 'dev'])
  return cwd
}

/** A real linked checkout of `source`, created outside the repository (like the host pool). */
async function linkedWorktree(source: string, name: string, branch = `wt/${name}`): Promise<string> {
  const target = join(tempRoot('w05-wt-'), name)
  await git(source, ['worktree', 'add', '-q', '-b', branch, target])
  return target
}

async function headSha(cwd: string): Promise<string> {
  return await git(cwd, ['rev-parse', 'HEAD'])
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

/** Boot the real entry with recording fakes for the Host services it consumes. */
async function boot(options: { readonly worktrees?: boolean, readonly plainWorkspace?: boolean } = {}): Promise<Ops> {
  const home = tempRoot('w05-home-')
  // A plain (non-repository) workspace exists only to pin the compatibility
  // answer of the T2 facts: a non-git project must not fabricate `dirty:false`.
  const cwd = options.plainWorkspace === true ? tempRoot('w05-plain-') : await gitRepo()
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  const workingDirectorySets: { agent: unknown; path: string }[] = []
  const attachments: string[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const liveAgents = new Map<string, unknown>()
  let createdWorktree: DshCreatedWorktree | undefined
  let effectiveCwd: string | undefined
  let sessionCreatedWorktrees: readonly DshCreatedWorktree[] = []
  const capturedThroughSeq: number | null = 12
  const surface: SurfaceEvent[] = [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]

  const systemPrompt = {
    context() { return () => {} },
    section() { return () => {} },
  }
  const agentCtxOf = () => ({
    get(name: string) { return name === 'systemPrompt' ? systemPrompt : undefined },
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
    followup(message: unknown) { this.inbox.nextTurn.push(message) },
  }

  ctx.provide('sessionQuery', {
    async listEvents() {
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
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
      if (id !== sessionId) return { events: [] }
      return {
        events: sessionCreatedWorktrees.map(created => ({
          ignorable: true,
          type: 'plugin:worktree/created',
          data: { worktree: created },
        })),
      }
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
      return {
        path: cwd,
        async attachSession(id2: string) { attachments.push(id2) },
      }
    },
  })

  // Mounted by `dsh-base`: the historical plugin-worktree run enters its checkout
  // through it; a DSH checkout is moved by the host itself and never lands here.
  ctx.provide('workingDirectory', {
    get() { return effectiveCwd },
    async set(_agent: unknown, path: string) {
      workingDirectorySets.push({ agent: _agent, path })
      effectiveCwd = path
      return path
    },
  })

  ctx.provide('sessionTitle', { rename() { return undefined } })
  // The host face that owns runtime rules; a missing one refuses the start
  // before any session exists (`runtime-context-unavailable`).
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
      assert.equal(typeof setup, 'function')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)(agentCtxOf(), agent)
      return { agent, async dispose() {} }
    },
    async resume() {
      throw new Error('w05 spec did not expect resume')
    },
  })

  if (options.worktrees === true) {
    ctx.provide('worktrees', {
      async create(_agent: unknown, request?: Record<string, unknown>) {
        worktreeRequests.push({ ...(request ?? {}) })
        if (createdWorktree === undefined) throw new Error('the spec did not arm a worktree result')
        return createdWorktree
      },
    })
  }

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  return {
    ctx,
    home,
    cwd,
    sessionId,
    creates,
    worktreeRequests,
    workingDirectorySets,
    attachments,
    setCreatedWorktree(created) { createdWorktree = created },
    setEffectiveCwd(directory) { effectiveCwd = directory },
    setSessionCreatedWorktrees(records) { sessionCreatedWorktrees = records },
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
}

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function failure(reply: Record<string, unknown>): { readonly code: string; readonly message: string } {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  const error = reply.error as { code: string; message: string }
  return { code: error.code, message: error.message }
}

/** The L1 rule card this plugin persisted for one conversation. */
function anchorCardOf(ops: Ops, sessionId: string): Record<string, unknown> {
  const path = join(ops.home, REDLINE_DATA_DIR_NAME, 'anchors', `${sessionId}.json`)
  assert.ok(existsSync(path), `the L1 rule card must exist at ${path}`)
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

/** How many `worktree.created` events one ledger holds (one per `finalize`). */
function createdEventCount(root: string): number {
  return readFileSync(join(root, 'state.jsonl'), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .filter((line) => (JSON.parse(line) as { type?: string }).type === 'worktree.created')
    .length
}

/** The frozen carrier operation (preview or authorized) on disk. */
function carrierOperationOf(ops: Ops, operationId: string): {
  previewExecutionInput?: Record<string, unknown>
  executionInput?: Record<string, unknown>
} {
  const path = join(ops.home, REDLINE_DATA_DIR_NAME, carrierFileName(operationId))
  assert.ok(existsSync(path), `the carrier ledger must exist at ${path}`)
  return JSON.parse(readFileSync(path, 'utf8')) as {
    previewExecutionInput?: Record<string, unknown>
    executionInput?: Record<string, unknown>
  }
}

function confirmationOf(planned: Record<string, unknown>): Record<string, unknown> {
  const raw = String(planned.draftRevision)
  return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>
}

/** Prepare one real ledger; every worktree scenario starts from a real run. */
async function preparedRun(
  ops: Ops,
  cwd: string,
  runId: string,
  over: Record<string, unknown> = {},
): Promise<{ readonly runId: string; readonly root: string }> {
  const prepared = await prepareGuardRun(cwd, {
    goal: CARD.goal,
    acceptance: CARD.acceptance,
    discipline: CARD.discipline,
    tasks: TASKS,
    dshHome: ops.home,
    runId,
    ...over,
  })
  return { runId: prepared.runId, root: prepared.root }
}

async function planBody(ops: Ops, over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: HUMAN_TASK, ...over }
}

/** The dialog's two steps: `anchor.plan` freezes the bytes, `anchor.start` must echo them. */
async function startAnchor(ops: Ops, over: Record<string, unknown>): Promise<Record<string, unknown>> {
  const preview = value(await ops.call({ op: 'anchor.plan', sessionId: ops.sessionId, ...CARD }))
  return await ops.call({
    op: 'anchor.start',
    sessionId: ops.sessionId,
    ...CARD,
    snapshotFingerprint: preview.snapshotFingerprint,
    requestFingerprint: preview.requestFingerprint,
    ...over,
  })
}

/** The dsh-worktree suffix the confirmation token must carry (docs/23 §4.4.3). */
function dshWorktreeSuffix(name: string, from?: string): string {
  return `\u0000dsh-worktree\u0000${name}\u0000${from ?? ''}`
}

// 2026-12-11：显式 `guardTier: 'side-eval'` 不再创建（carrier / anchor 两个入口都拒绝，
// 见 `carrier.spec.ts` A6 与本文件 T2-E0）。这一组验证的是「L1 规则卡 + DSH 工作树」这套
// 机制本身，因此改用仍然合法的老形状 —— 不带 guardTier 的锚定会话；断言一条没减。
describe('W05 · L1 规则会话的 DSH 工作树（docs/23 §4.4.1）', () => {
  test('L1 + worktree:true 落卡的 cwd 是宿主创建的 path，并冻结 branch/repositoryRoot', async () => {
    const ops = await boot({ worktrees: true })
    const worktreePath = join(tempRoot('w05-pool-'), 'l1')
    mkdirSync(worktreePath, { recursive: true })
    ops.setCreatedWorktree({
      path: worktreePath,
      branch: 'dsh-l1-card',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    })

    const started = value(await startAnchor(ops, {
      operationId: 'op-w05-l1',
      worktree: true,
      worktreeFrom: 'dev',
    }))

    const card = anchorCardOf(ops, String(started.sessionId))
    // 关键否定断言：卡片的 cwd 必须是宿主创出来的检出，绝不是源项目 header。
    assert.equal(card.cwd, worktreePath)
    assert.notEqual(card.cwd, ops.cwd)
    assert.equal(card.worktreeBranch, 'dsh-l1-card')
    assert.equal(card.repositoryRoot, ops.cwd)
    assert.equal(started.worktreeBranch, 'dsh-l1-card')
    assert.deepEqual(ops.worktreeRequests, [{ from: 'dev' }], 'L1 不指定名字，由宿主自动生成')
  })

  test('L0 + worktree:true 是 badRequest，且零会话创建', async () => {
    const ops = await boot({ worktrees: true })
    const reply = await startAnchor(ops, {
      operationId: 'op-w05-l0',
      guardTier: 'none',
      worktree: true,
    })
    assert.equal(failure(reply).code, REDLINE_ERROR.badRequest)
    assert.equal(ops.creates.length, 0, 'L0 拒绝必须发生在任何会话副作用之前')
    assert.equal(ops.worktreeRequests.length, 0)
  })

  test('缺宿主 worktrees 服务时 L1 工作树是 badRequest，而不是静默回落源项目', async () => {
    const ops = await boot()
    const reply = await startAnchor(ops, {
      operationId: 'op-w05-l1-noservice',
      worktree: true,
    })
    assert.equal(failure(reply).code, REDLINE_ERROR.badRequest)
    assert.match(failure(reply).message, /worktree service is unavailable/)
    assert.equal(ops.creates.length, 0)
  })

  test('非布尔 worktree 与非法 worktreeFrom 都在任何副作用之前被拒', async () => {
    const ops = await boot({ worktrees: true })
    const notBoolean = await startAnchor(ops, { operationId: 'op-w05-l1-bad', worktree: 'yes' })
    assert.equal(failure(notBoolean).code, REDLINE_ERROR.badRequest)
    const badRef = await startAnchor(ops, {
      operationId: 'op-w05-l1-ref', worktree: true, worktreeFrom: '-evil',
    })
    assert.equal(failure(badRef).code, REDLINE_ERROR.badRequest)
    assert.match(failure(badRef).message, /-evil/)
    assert.equal(ops.creates.length, 0)
  })
})

describe('W05 · L2 待创建 DSH run 的 anchor.start（docs/23 §4.4.2）', () => {
  test('worktreePending 的 run 不再要求 guardWorktreePath，并把冻结的 dshWorktree 交给 control.start', async () => {
    const ops = await boot({ worktrees: true })
    await preparedRun(ops, ops.cwd, 'run-w05-anchor-l2', { worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev' })
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false, 'dsh 模式不碰源仓库')

    const worktreePath = await linkedWorktree(ops.cwd, 'anchor', 'guard/run-w05-anchor-l2')
    ops.setCreatedWorktree({
      path: worktreePath,
      branch: 'guard/run-w05-anchor-l2',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    })

    const started = value(await startAnchor(ops, {
      operationId: 'op-w05-anchor-l2',
      guardTier: 'supervised',
      guardRunId: 'run-w05-anchor-l2',
    }))

    assert.equal(typeof started.sessionId, 'string')
    assert.deepEqual(ops.worktreeRequests, [{ name: 'guard/run-w05-anchor-l2', from: 'dev' }])
    // header 仍留在源项目（侧边栏分组），检出由宿主自己搬。
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, ops.cwd)
    assert.equal(ops.workingDirectorySets.length, 0, 'dsh 链路绝不自己搬家')
  })

  // H1：`control.start` 内部已经把 `run.json.workspace` 改成 `created.path`，所以
  // 绑定首消息标记时必须用**同一个**目录；用源项目回写会让归属比对失败、被静默吞掉，
  // 于是新的 DSH L2 run 的 `setup.firstMessage` 永远不置位。
  test('the first-message marker lands in the finalized checkout ledger, not the source project', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-firstmessage', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    const metaBefore = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(metaBefore.setup.firstMessage, false, 'a prepared run has not delivered its first message')

    const worktreePath = await linkedWorktree(ops.cwd, 'firstmessage', 'guard/run-w05-firstmessage')
    ops.setCreatedWorktree({
      path: worktreePath,
      branch: 'guard/run-w05-firstmessage',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    })

    value(await startAnchor(ops, {
      operationId: 'op-w05-firstmessage',
      guardTier: 'supervised',
      guardRunId: 'run-w05-firstmessage',
    }))

    const metaAfter = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(metaAfter.workspace, worktreePath, 'the ledger followed the host checkout')
    assert.equal(metaAfter.setup.firstMessage, true, 'the first message really arrived, so the marker must be set')
  })

  // L3：已建树但目录被删的 run 必须**直接**给出可诊断的原因，而不是落到下面的
  // 历史 plugin 探测里去答一句"run is missing"（run 明明在，丢的是检出）。
  test('a finalized run whose checkout was deleted is refused with an actionable message', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-deleted', {
      worktree: true, worktreeMode: 'dsh',
    })
    const checkout = await linkedWorktree(ops.cwd, 'deleted', 'guard/run-w05-deleted')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId: 'run-w05-deleted',
      created: {
        path: checkout,
        branch: 'guard/run-w05-deleted',
        baseCommit: await headSha(ops.cwd),
        repositoryRoot: ops.cwd,
      },
    })
    rmSync(checkout, { recursive: true, force: true })

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-w05-deleted', guardTier: 'supervised', guardRunId: 'run-w05-deleted',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.equal(
      refused.message,
      'the run worktree directory is missing; restore or archive this run before starting it again',
    )
    assert.equal(ops.worktreeRequests.length, 0, 'never create a second checkout for a live run id')
    assert.equal(ops.creates.length, 0, 'never open the session in the source project instead')
    const meta = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.workspace, checkout, 'the ledger was not rewritten by the refusal')
  })

  test('历史 plugin worktree run 仍走 .guard/worktrees + projectCwd，且绝不调用宿主建树', async () => {
    const ops = await boot()
    await preparedRun(ops, ops.cwd, 'run-w05-plugin', { worktree: true, worktreeMode: 'plugin' })
    const worktreePath = join(ops.cwd, '.guard', 'worktrees', 'run-w05-plugin')
    assert.ok(existsSync(worktreePath), 'plugin 模式必须真的在源仓库里建出检出')

    const started = value(await startAnchor(ops, {
      operationId: 'op-w05-plugin',
      guardTier: 'supervised',
      guardRunId: 'run-w05-plugin',
      guardWorktreePath: worktreePath,
    }))

    assert.equal(typeof started.sessionId, 'string')
    assert.equal(ops.worktreeRequests.length, 0, '历史路径绝不透传 dshWorktree')
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, ops.cwd)
    assert.equal(ops.workingDirectorySets.length, 1, '历史 plugin 路径恰好搬一次家')
    assert.equal(ops.workingDirectorySets[0]?.path, worktreePath)
  })
})

describe('W05 · 已建树的 DSH run 可从源会话幂等重开（docs/23 §4.4.2/§4.2 item 5）', () => {
  test('worktreePending:false 的 run 复用台账检出并挂载，绝不再报 supervisor run is missing', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-built', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    // The host really created this checkout, then `control.start` finalized it:
    // from now on the ledger's `workspace` names the checkout, not the project.
    const checkout = await linkedWorktree(ops.cwd, 'built', 'guard/run-w05-built')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId: 'run-w05-built',
      created: {
        path: checkout,
        branch: 'guard/run-w05-built',
        baseCommit: await headSha(ops.cwd),
        repositoryRoot: ops.cwd,
      },
    })
    assert.equal(createdEventCount(prepared.root), 1)

    const started = value(await startAnchor(ops, {
      operationId: 'op-w05-built', guardTier: 'supervised', guardRunId: 'run-w05-built',
    }))

    // 幂等：复用台账里的检出，既不再建树，也不换目录。
    assert.equal(ops.worktreeRequests.length, 0, '复用台账检出，绝不第二次建树')
    // `docs/23` §4.3 第 4 步要求复用是「直接复用」，第 5 步的 finalize 是给**新建**
    // 检出回写的（需求测试 N2.3+）。在已 finalize 的台账上重跑，会让审计日志声称
    // 同一个检出被创建了两次，并重算 `baselineDirty`（需求测试 N2.3#）。
    assert.equal(createdEventCount(prepared.root), 1, '台账复用绝不追写第二条 worktree.created')
    // H2 · 旧断言「dsh 链路绝不自己搬家」只对**新建**检出成立：那是宿主
    // `worktrees.create` 搬的。复用检出时宿主什么都不做，而这次 `start` 开出的会话
    // 还在源项目（header），所以复用分支必须自己搬一次 —— 否则督导绑在检出、模型
    // 工具却跑在源仓库。搬一次、搬到同一个检出，才是幂等的正确形状。
    assert.deepEqual(ops.workingDirectorySets.map(entry => entry.path), [checkout], '复用检出时恰好搬进该检出一次')

    const meta = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.workspace, checkout, '台账仍指向同一个检出，没有回落源仓库')
    assert.equal(meta.worktreePending, false)
    assert.equal(meta.setup.anchors, true, '督导真的挂上了')

    // 挂载的绑定只有 `run.json.sessionId` 一份（`docs/26` §十九 G17）：没有任何
    // `supervisor/<sessionId>.json` 索引可以断言，也不需要它。
    const bound = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(bound.sessionId, String(started.sessionId))
    assert.equal(bound.runId, 'run-w05-built')
    assert.equal(
      existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'supervisor')),
      false,
      '不再有任何单槽索引目录',
    )
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false)
  })

  test('检出目录已被删除时仍拒绝，且绝不在源仓库挂载会话', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-built-gone', {
      worktree: true, worktreeMode: 'dsh',
    })
    const checkout = await linkedWorktree(ops.cwd, 'gone', 'guard/run-w05-built-gone')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId: 'run-w05-built-gone',
      created: {
        path: checkout,
        branch: 'guard/run-w05-built-gone',
        baseCommit: await headSha(ops.cwd),
        repositoryRoot: ops.cwd,
      },
    })
    rmSync(checkout, { recursive: true, force: true })

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-w05-built-gone', guardTier: 'supervised', guardRunId: 'run-w05-built-gone',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    // L3 · 旧断言读的是「supervisor run is missing」，而那句话是**错的**：台账就在
    // 插件数据目录里、run 也活着，丢的是它记录的那棵检出。缺陷修成按检出报告原因，
    // 所以这里跟着改成新文案（拒绝本身与零副作用断言一条没动）。
    assert.equal(
      refused.message,
      'the run worktree directory is missing; restore or archive this run before starting it again',
    )
    assert.equal(ops.worktreeRequests.length, 0, '绝不为一个已消失的检出再建一棵树')
    assert.equal(ops.creates.length, 0, '绝不把会话开进源仓库')
    assert.equal(existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'supervisor')), false, 'attachSupervisor 0 次')
    const meta = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.workspace, checkout, '台账没有被这次失败改写')
    assert.equal(meta.sessionId, undefined)
  })

  // R5 P1-1 · L3 修掉了「目录被删」，但判据仍然是 `stat()`，而 `stat` **跟随软链**：
  // 把台账记录的检出换成一个指向 `/tmp/scratch` 这类**非 git 目录**的符号链接，
  // `isDirectoryPath` 照样答「在」。于是发车链路完整走完：Step 4b 把会话
  // `workingDirectory` 切进该目录，Step 5 的 `changedPaths` 对非 git 目录**静默**
  // 返回 `[]`（不报错），Step 6 把 `run.json` 永久写成 `phase:'running'` 并绑定
  // `sessionId`，Step 7 发出首条消息 —— 模型在一个没有 git、没有 scope 审计、没有
  // checkpoint/rollback 的目录里自主运行，而这个 run 的台账再也打不开。
  // 发车前必须硬拒，且零会话、零建树、台账逐字节不变。
  test('检出被换成指向非 git 目录的软链时，anchor.start 硬拒且零副作用', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-linked-scratch', {
      worktree: true, worktreeMode: 'dsh',
    })
    const checkout = await linkedWorktree(ops.cwd, 'linked-scratch', 'guard/run-w05-linked-scratch')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId: 'run-w05-linked-scratch',
      created: {
        path: checkout,
        branch: 'guard/run-w05-linked-scratch',
        baseCommit: await headSha(ops.cwd),
        repositoryRoot: ops.cwd,
      },
    })
    // A real directory, really not a checkout: `stat` follows the link and says
    // "is a directory", which is exactly what the old predicate asked.
    const scratch = join(tempRoot('w05-scratch-'), 'plain')
    mkdirSync(scratch, { recursive: true })
    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(scratch, checkout, 'dir')
    assert.equal(statSync(checkout).isDirectory(), true, 'stat follows the link: the old check read "alive"')
    assert.equal(existsSync(join(checkout, '.git')), false, 'and the target is not a git checkout')

    const metaPath = join(prepared.root, 'run.json')
    const before = readFileSync(metaPath)

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-w05-linked-scratch', guardTier: 'supervised', guardRunId: 'run-w05-linked-scratch',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.equal(
      refused.message,
      'the run worktree directory is missing; restore or archive this run before starting it again',
    )
    assert.equal(ops.creates.length, 0, 'never open the session in the source project instead')
    assert.equal(ops.worktreeRequests.length, 0, 'never create a second checkout for a live run id')
    assert.equal(existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'supervisor')), false, 'attachSupervisor 0 次')
    assert.deepEqual(readFileSync(metaPath), before, 'the ledger is byte-identical: no phase, no sessionId')
    const meta = JSON.parse(before.toString('utf8')) as RunMeta
    assert.notEqual(meta.phase, 'running', 'the run was never marked as working')
    assert.equal(meta.sessionId, undefined)
  })

  // …and the other half of the same defect: a link to ANOTHER repository's real
  // checkout passes "there is a `.git` here" too. It is not "missing" (there is
  // nothing to restore by recreating), so it gets its own wording — and the same
  // zero-side-effect refusal.
  test('检出被换成指向另一个仓库的软链时，anchor.start 用另一句文案硬拒', async () => {
    const ops = await boot({ worktrees: true })
    const runId = 'run-w05-linked-foreign'
    const prepared = await preparedRun(ops, ops.cwd, runId, { worktree: true, worktreeMode: 'dsh' })
    const checkout = await linkedWorktree(ops.cwd, 'linked-foreign', `guard/${runId}`)
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: checkout, branch: `guard/${runId}`, baseCommit: await headSha(ops.cwd), repositoryRoot: ops.cwd },
    })
    const foreign = await gitRepo()
    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(foreign, checkout, 'dir')
    assert.equal(existsSync(join(checkout, '.git')), true, 'the link target really is a git checkout')

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-w05-linked-foreign', guardTier: 'supervised', guardRunId: runId,
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.equal(
      refused.message,
      'the run worktree belongs to another repository; restore it before starting this run again',
    )
    assert.equal(ops.creates.length, 0, 'no session may be opened on another repository')
    assert.equal(ops.worktreeRequests.length, 0, 'and no second checkout may be created')
    const meta = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as RunMeta
    assert.notEqual(meta.phase, 'running')
    assert.equal(meta.sessionId, undefined)
  })
})

describe('W05 · carrierGuardOf 的三种合法归属（docs/23 §4.4.3，§4 第 7 行）', () => {
  test('源会话已在该工作树里：待创建 DSH run 通过，并冻结 dshWorktree 进确认 token', async () => {
    const ops = await boot()
    const worktreePath = await linkedWorktree(ops.cwd, 'l2')
    await preparedRun(ops, worktreePath, 'run-w05-l2', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    ops.setEffectiveCwd(worktreePath)

    const planned = value(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-l2',
    })))

    assert.equal(typeof planned.operationId, 'string')
    // 台账意图（branch 已落在 guard/<runId>，from=dev）必须进指纹，否则确认 token
    // 描述的树和人改过的树不是同一棵。
    assert.equal(
      confirmationOf(planned).taskFingerprint,
      stableFingerprint(`${HUMAN_TASK}\u0000guard-tier\u0000supervised\u0000guard-run\u0000run-w05-l2`
        + dshWorktreeSuffix('guard/run-w05-l2', 'dev')),
    )
  })

  test('会话日志里的同仓 created 记录让已建树的 run 通过', async () => {
    const ops = await boot()
    const worktreePath = await linkedWorktree(ops.cwd, 'logged')
    await preparedRun(ops, worktreePath, 'run-w05-log', { worktree: true, worktreeMode: 'dsh' })
    ops.setSessionCreatedWorktrees([{
      path: worktreePath,
      branch: 'guard/run-w05-log',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    }])

    const planned = value(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-log',
    })))
    assert.equal(
      confirmationOf(planned).taskFingerprint,
      stableFingerprint(`${HUMAN_TASK}\u0000guard-tier\u0000supervised\u0000guard-run\u0000run-w05-log`
        + dshWorktreeSuffix('guard/run-w05-log')),
    )
  })

  test('异仓 created 记录仍被硬拒：跨仓工作树 run 不是这个工作区的 run', async () => {
    const ops = await boot()
    const otherRepo = await gitRepo()
    const foreign = await linkedWorktree(otherRepo, 'foreign')
    await preparedRun(ops, foreign, 'run-w05-foreign', { worktree: true, worktreeMode: 'dsh' })
    assert.ok(existsSync(foreign), 'the foreign checkout really exists')
    ops.setSessionCreatedWorktrees([{
      path: foreign,
      branch: 'guard/run-w05-foreign',
      baseCommit: await headSha(otherRepo),
      repositoryRoot: otherRepo,
    }])

    const refused = failure(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-foreign',
    })))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /run-w05-foreign is missing for this workspace/)
  })

  test('已挂载到另一个会话的 run 仍被硬拒', async () => {
    const ops = await boot()
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-taken', { worktree: true, worktreeMode: 'dsh' })
    const store = new GuardStore(prepared.root)
    const meta = await store.readMeta()
    assert.ok(meta !== null)
    await store.writeMeta({ ...meta, sessionId: 'session-somebody-else' } satisfies RunMeta)

    const refused = failure(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-taken',
    })))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /already mounted by another session/)
  })

  // H4a · 历史 plugin 检出（`<源仓>/.guard/worktrees/<runId>`）的 run 也是这个工作区的
  // run：它的 `run.json.workspace` 指着那棵检出，所以"按源仓找台账"永远找不到，迁移
  // 弹窗会答一句 `missing for this workspace`。命中的分支还必须把检出目录冻结进
  // 执行输入（`cwd`），否则会话会在源仓库里开起来。
  test('历史 plugin 检出的 run 在迁移弹窗命中，并冻结 cwd=检出 / projectCwd=源仓', async () => {
    // No `worktrees` service: this is the compatibility mode the old host has.
    const ops = await boot()
    const runId = 'run-w05-plugin-plan'
    await preparedRun(ops, ops.cwd, runId, { worktree: true, worktreeMode: 'plugin' })
    const checkout = join(ops.cwd, '.guard', 'worktrees', runId)
    assert.ok(existsSync(checkout), 'plugin 模式必须真的在源仓库里建出检出')

    // The dialog's first step: `carrier.plan` must accept the run it was given.
    const planned = value(await ops.call(await planBody(ops, { guardTier: 'supervised', guardRunId: runId })))
    assert.equal(typeof planned.operationId, 'string')

    // …and the confirmation freezes the checkout as `cwd`, the source as header.
    const started = value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: runId,
      confirmationToken: planned.draftRevision,
    }))
    const frozen = carrierOperationOf(ops, String(started.operationId)).executionInput ?? {}
    assert.equal(frozen.cwd, checkout, 'the frozen execution input works in the checkout')
    assert.equal(frozen.projectCwd, ops.cwd, 'and keeps the header on the source project')
    assert.equal(Object.hasOwn(frozen, 'dshWorktree'), false, 'a plugin run never grows a host checkout')
    assert.deepEqual(ops.workingDirectorySets.map(entry => entry.path), [checkout], 'the session really moved into the checkout')
  })

  // 对抗用例：`<源仓>/.guard/worktrees/<runId>` 若是**符号链接**指向另一个仓库的
  // 同名检出，历史 plugin 分支的 `isDirectoryPath` + `realpathOrSelf` 会让它通过
  // 归属校验，随后 `carrier.start` 把会话 `workingDirectory.set` 切进异仓执行督导。
  // 边界必须和 `anchorStart` 一样：解析后的候选必须逐字等于 `<worktrees 根>/<runId>`。
  test('异仓 plugin 检出的符号链接不能冒充本仓 run', async () => {
    const ops = await boot()
    // `mkdtemp` answers the `/var` spelling while `realpath` answers `/private/var`:
    // resolve it once so the recorded ledger owner and the symlink target agree.
    const otherCwd = await realpath(await gitRepo())
    const runId = 'run-w05-symlink-escape'
    await preparedRun(ops, otherCwd, runId, { worktree: true, worktreeMode: 'plugin' })
    const foreign = join(otherCwd, '.guard', 'worktrees', runId)
    assert.ok(existsSync(foreign), 'the foreign checkout really exists')

    mkdirSync(join(ops.cwd, '.guard', 'worktrees'), { recursive: true })
    symlinkSync(foreign, join(ops.cwd, '.guard', 'worktrees', runId), 'dir')

    const refused = failure(await ops.call(await planBody(ops, { guardTier: 'supervised', guardRunId: runId })))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /run-w05-symlink-escape is missing for this workspace/)
    assert.equal(ops.creates.length, 0, 'a foreign checkout must never open a session')
    assert.equal(ops.workingDirectorySets.length, 0, 'and the session is never moved into it')
  })

  // R2 P0-A · 上一轮的用例只钉住**叶子**软链。父目录软链仍然是 100% 的跨仓逃逸：
  // 旧实现先 `realpath(worktreesRoot)`，软链于是把「根」解析到异仓，随后
  // `resolvedCandidate === join(resolvedRoot, runId)` 比较的是「异仓内部路径 vs 由它
  // 自己拼出的路径」——恒真。共享 `plugin-data` 下 `owner = resolvedCandidate` 正好
  // 命中异仓台账，`sameRealDirectory(recorded, resolvedCandidate)` 也为真，整条归属
  // 校验被穿透，会话随后被搬进异仓。锚点必须是**源仓自己**的 realpath。
  test('父目录软链（.guard/worktrees 指向异仓）不能冒充本仓 run', async () => {
    const ops = await boot()
    const otherCwd = await realpath(await gitRepo())
    const runId = 'run-w05-symlink-parent'
    await preparedRun(ops, otherCwd, runId, { worktree: true, worktreeMode: 'plugin' })
    assert.ok(existsSync(join(otherCwd, '.guard', 'worktrees', runId)), 'the foreign checkout really exists')

    // 源仓的 `.guard` 是真的，`worktrees` 整体指向异仓那一棵。
    mkdirSync(join(ops.cwd, '.guard'), { recursive: true })
    symlinkSync(join(otherCwd, '.guard', 'worktrees'), join(ops.cwd, '.guard', 'worktrees'), 'dir')

    const refused = failure(await ops.call(await planBody(ops, { guardTier: 'supervised', guardRunId: runId })))
    assert.equal(refused.code, REDLINE_ERROR.badRequest, JSON.stringify(refused))
    assert.match(refused.message, /run-w05-symlink-parent is missing for this workspace/)
    assert.equal(ops.creates.length, 0, 'a foreign checkout must never open a session')
    assert.equal(ops.workingDirectorySets.length, 0, 'and the session is never moved into it')
  })

  test('`.guard` 本身是软链时同样不能冒充本仓 run', async () => {
    const ops = await boot()
    const otherCwd = await realpath(await gitRepo())
    const runId = 'run-w05-symlink-guard'
    await preparedRun(ops, otherCwd, runId, { worktree: true, worktreeMode: 'plugin' })
    assert.ok(existsSync(join(otherCwd, '.guard', 'worktrees', runId)), 'the foreign checkout really exists')

    // 整棵 `.guard` 是异仓的软链：`.guard/worktrees/<runId>` 路径存在，但不是本仓的。
    symlinkSync(join(otherCwd, '.guard'), join(ops.cwd, '.guard'), 'dir')

    const refused = failure(await ops.call(await planBody(ops, { guardTier: 'supervised', guardRunId: runId })))
    assert.equal(refused.code, REDLINE_ERROR.badRequest, JSON.stringify(refused))
    assert.match(refused.message, /run-w05-symlink-guard is missing for this workspace/)
    assert.equal(ops.creates.length, 0, 'a foreign checkout must never open a session')
    assert.equal(ops.workingDirectorySets.length, 0, 'and the session is never moved into it')
  })

  // 同一个洞的第二个入口：`anchor.start` 的 `guardWorktreePath` 直接拿客户端给的
  // 路径去过归属校验，旧实现同样只比较「realpath(检出) === realpath(期望)」，软链
  // 父目录把两边一起解析到异仓 → 通过。必须在零会话时拒绝。
  test('父目录软链下的 guardWorktreePath 仍被拒（零建会话、零搬家）', async () => {
    const ops = await boot()
    const otherCwd = await realpath(await gitRepo())
    const runId = 'run-w05-anchor-parent'
    await preparedRun(ops, otherCwd, runId, { worktree: true, worktreeMode: 'plugin' })
    mkdirSync(join(ops.cwd, '.guard'), { recursive: true })
    symlinkSync(join(otherCwd, '.guard', 'worktrees'), join(ops.cwd, '.guard', 'worktrees'), 'dir')

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-w05-anchor-parent',
      guardTier: 'supervised',
      guardRunId: runId,
      // 客户端会对着软链下的这条路径发动；解析后是异仓检出。
      guardWorktreePath: join(ops.cwd, '.guard', 'worktrees', runId),
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest, JSON.stringify(refused))
    assert.match(refused.message, /worktree does not belong to this run|worktree is unavailable/)
    assert.equal(ops.creates.length, 0, 'no session may be opened for a foreign checkout')
    assert.equal(ops.workingDirectorySets.length, 0, 'and none may be moved into it')
  })
})

describe('W05 · 确认 token 与冻结的迁移输入（docs/23 §4.4.3/§4.4.4）', () => {
  test('确认前把 worktreeFrom 从 dev 改成 main 触发 draftsChanged，且零会话创建', async () => {
    const ops = await boot()
    const prepared = await preparedRun(ops, ops.cwd, 'run-w05-from', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    const planned = value(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-from',
    })))

    const store = new GuardStore(prepared.root)
    const state = await store.readState()
    assert.ok(state !== null)
    await store.update({
      ...state,
      worktree: { ...state.worktree, from: 'main' },
      updatedAt: Date.now(),
    })

    const refused = failure(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: 'run-w05-from',
      confirmationToken: planned.draftRevision,
    }))
    assert.equal(refused.code, REDLINE_ERROR.draftsChanged)
    assert.equal(ops.creates.length, 0, '被拒的确认绝不创建会话')
  })

  // P2-2 · plugin 检出不进 `dshWorktree`，但它的 `worktreeCwd` 同样决定「会话在
  // 哪棵树里跑」。不把它算进确认指纹，就等于让一个确认过的 token 去执行一棵人没
  // 看过的检出（同一个 runId 在预览后被重新准备成 plugin worktree）。
  test('预览之后把同一个 run 重新准备成 plugin 检出：旧 token 必须 draftsChanged', async () => {
    const ops = await boot()
    const runId = 'run-w05-wt-fingerprint'
    await preparedRun(ops, ops.cwd, runId, {})
    const planned = value(await ops.call(await planBody(ops, { guardTier: 'supervised', guardRunId: runId })))

    await preparedRun(ops, ops.cwd, runId, { worktree: true, worktreeMode: 'plugin' })
    assert.ok(existsSync(join(ops.cwd, '.guard', 'worktrees', runId)), 'the run really works in a plugin checkout now')

    const refused = failure(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: runId,
      confirmationToken: planned.draftRevision,
    }))
    assert.equal(refused.code, REDLINE_ERROR.draftsChanged)
    assert.equal(ops.creates.length, 0, 'a stale confirmation must not create a session')
  })

  test('L2 迁移开工同时传 projectCwd 与 dshWorktree，并把两者冻结进台账', async () => {
    const ops = await boot({ worktrees: true })
    await preparedRun(ops, ops.cwd, 'run-w05-start', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    const planned = value(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-start',
    })))

    const worktreePath = await linkedWorktree(ops.cwd, 'start', 'guard/run-w05-start')
    ops.setCreatedWorktree({
      path: worktreePath,
      branch: 'guard/run-w05-start',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    })

    const started = value(await ops.call({
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: 'run-w05-start',
      confirmationToken: planned.draftRevision,
    }))

    assert.deepEqual(ops.worktreeRequests, [{ name: 'guard/run-w05-start', from: 'dev' }])
    // projectCwd 让 header 留在源项目：侧边栏分组不变，检出由宿主搬。
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, ops.cwd)
    assert.equal(ops.workingDirectorySets.length, 0)
    const operation = carrierOperationOf(ops, String(started.operationId))
    assert.equal(operation.executionInput?.projectCwd, ops.cwd)
    assert.deepEqual(operation.executionInput?.dshWorktree, { name: 'guard/run-w05-start', from: 'dev' })
  })

  test('旧 carrier 台账零退化：两个新键缺席，确认指纹与不含 dshWorktree 时逐字节相同', async () => {
    const ops = await boot()
    const plain = value(await ops.call(await planBody(ops)))
    // 旧算法（无 tier/run/dsh 后缀）逐字节复算：多写一个 NUL 段这里就会红。
    assert.equal(confirmationOf(plain).taskFingerprint, stableFingerprint(HUMAN_TASK))
    value(await ops.call({
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: HUMAN_TASK,
      confirmationToken: plain.draftRevision,
    }))
    const plainInput = carrierOperationOf(ops, String(plain.operationId)).executionInput ?? {}
    assert.equal('projectCwd' in plainInput, false)
    assert.equal('dshWorktree' in plainInput, false)

    await preparedRun(ops, ops.cwd, 'run-w05-legacy', {})
    const supervised = value(await ops.call(await planBody(ops, {
      guardTier: 'supervised', guardRunId: 'run-w05-legacy',
    })))
    assert.equal(
      confirmationOf(supervised).taskFingerprint,
      stableFingerprint(`${HUMAN_TASK}\u0000guard-tier\u0000supervised\u0000guard-run\u0000run-w05-legacy`),
    )
    value(await ops.call({
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: HUMAN_TASK,
      guardTier: 'supervised', guardRunId: 'run-w05-legacy',
      confirmationToken: supervised.draftRevision,
    }))
    const legacyInput = carrierOperationOf(ops, String(supervised.operationId)).executionInput ?? {}
    assert.equal('projectCwd' in legacyInput, false)
    assert.equal('dshWorktree' in legacyInput, false)
  })
})

describe('W05 · guard.prepare 的工作树透传与自动探测（docs/23 §4.4 + §4.2 item 4）', () => {
  test('宿主有 worktrees 服务时自动选 dsh 待创建模式，且不落 .guard/worktrees', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true,
    }))

    assert.equal(prepared.worktreeMode, 'dsh')
    assert.equal(prepared.worktreePending, true)
    assert.equal(prepared.worktreeBranch, `guard/${String(prepared.runId)}`)
    assert.equal(prepared.worktreePath, undefined)
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false)
    assert.equal(ops.worktreeRequests.length, 0, 'prepare 只登记意图，绝不建树')
  })

  test('宿主没有 worktrees 服务时回落到插件内置 .guard/worktrees，且回包不带 worktreeMode', async () => {
    const ops = await boot()
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true,
    }))

    assert.equal('worktreeMode' in prepared, false)
    assert.equal('worktreePending' in prepared, false)
    assert.equal(prepared.worktreePath, join(ops.cwd, '.guard', 'worktrees', String(prepared.runId)))
    assert.ok(existsSync(String(prepared.worktreePath)))
  })

  test('非法 worktreeFrom 在 guard.prepare 也是 badRequest，文案含原值', async () => {
    const ops = await boot({ worktrees: true })
    const refused = failure(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true, worktreeFrom: '-evil',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /-evil/)
    assert.equal(ops.ctx.get('dshHomePath') !== undefined, true)
  })

  test('非法 worktreeMode 是 badRequest，而不是静默降级成 plugin', async () => {
    const ops = await boot({ worktrees: true })
    const refused = failure(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true, worktreeMode: 'nope',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
  })

  test('非法 gates 返回带明细的 badRequest，而不是泛化的「prepare fields are invalid」', async () => {
    const ops = await boot()
    const cases = [
      { gates: [{ id: 'G1', scenario: '', probe: 'P1', required: true }], pattern: /gate G1 has no scenario/ },
      { gates: [{ id: 'G1', scenario: '正常', probe: 'NOPE', required: true }], pattern: /gate G1 does not match a confirmed probe/ },
    ]
    for (const item of cases) {
      const refused = failure(await ops.call({
        op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, gates: item.gates,
      }))
      assert.equal(refused.code, REDLINE_ERROR.badRequest)
      assert.match(refused.message, item.pattern)
      assert.doesNotMatch(refused.message, /prepare fields are invalid/)
    }
  })
})

// ── T2 · 新建工作树前证明源仓干净（fail-closed）─────────────────────────────
//
// 需求（L0）：新建带规则对话增加源分支未提交内容（含 untracked）前后端拦截。
// 工作树会把源仓的**当前状态**复制进检出：脏着的源仓一旦建树，新会话就在一份
// 没人确认过的内容上开工。所以三个「真的要新建工作树」的入口都必须先证明干净：
//
//   T2-B  guard.repo 透传只读事实（干净 false/[]，脏 true/准确清单）
//   T2-D  guard.prepare：勾 worktree 才拦；dsh 与 plugin 两种模式都拦；零台账副作用
//   T2-E  anchor.start：L1 勾选 / L2 待创建，都在任何会话之前拦；未勾选保持历史行为
//
// 反例同样重要：未勾工作树、干净源仓、历史 plugin 已建树三条路径都不得被这次
// 拦截改变行为，否则「为了安全把功能关掉」也能让正例全绿。

/** 让源仓变脏：一个 staged 文件 + 一个 untracked 文件（含 untracked 是需求原文）。 */
async function dirtySource(ops: Ops): Promise<void> {
  writeFileSync(join(ops.cwd, 'staged.txt'), 'staged\n')
  await git(ops.cwd, ['add', 'staged.txt'])
  writeFileSync(join(ops.cwd, 'notes.md'), 'untracked\n')
}

/** Every file below `dir` with its full text: "unchanged" means byte-identical. */
function treeOf(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort((a, b) => a.localeCompare(b))) {
      const full = join(current, name)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      if (statSync(full).isDirectory()) { walk(full, rel); continue }
      out.push(`${rel}:${readFileSync(full, 'utf8')}`)
    }
  }
  walk(dir, '')
  return out
}

describe('T2 · 源仓未提交内容的只读事实（guard.repo）', () => {
  test('T2-B1 干净 → dirty:false + 空数组', async () => {
    const ops = await boot({ worktrees: true })
    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.dirty, false, JSON.stringify(facts))
    assert.deepEqual(facts.dirtyFiles, [])
  })

  test('T2-B2 脏 → dirty:true + 准确清单（staged 与 untracked 都在）', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.dirty, true, JSON.stringify(facts))
    assert.deepEqual([...(facts.dirtyFiles as string[])], ['notes.md', 'staged.txt'])
  })

  test('T2-B3 非 git 工作区不伪造 false/[]：两个键都不出现', async () => {
    // 插件必须仍能为一个非仓库工作区回答 isGit:false（历史行为），但「干净」这个
    // 结论在非仓库里根本不成立，所以两个键必须缺席，而不是 false / []。
    const ops = await boot({ worktrees: true, plainWorkspace: true })
    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.isGit, false, JSON.stringify(facts))
    assert.equal('dirty' in facts, false, '非仓库不得伪造 dirty:false')
    assert.equal('dirtyFiles' in facts, false, '非仓库不得伪造空清单')
  })
})

describe('T2 · guard.prepare 在台账写入之前拒绝（D）', () => {
  test('T2-D1 勾 worktree + 脏 → badRequest，零台账 / 零 .guard / 零工作树', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const homeBefore = treeOf(ops.home)

    const refused = failure(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true, runId: '20261203-t2-d1',
    }))

    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.ok(refused.message.includes('notes.md'), '清单必须列出 untracked 文件：' + refused.message)
    assert.ok(refused.message.includes('staged.txt'), '清单必须列出 staged 文件：' + refused.message)
    assert.ok(refused.message.includes('提交或清理'), '必须给出动作：' + refused.message)
    assert.ok(refused.message.includes('untracked'), '必须点明含 untracked：' + refused.message)
    // 零副作用：这是「在写入之前拒绝」的唯一可观测证据。
    assert.deepEqual(treeOf(ops.home), homeBefore, '拒绝前不得写任何台账')
    assert.equal(existsSync(join(ops.cwd, '.guard')), false, 'plugin 模式不得留下 .guard/worktrees')
    assert.equal(await git(ops.cwd, ['branch', '--list', 'guard/*']), '', '不得创建 guard/<runId> 分支')
    assert.equal(ops.worktreeRequests.length, 0, '不得调用 worktrees.create')
  })

  test('T2-D2 勾 worktree + 干净 → 既有成功路径不变（dsh 待创建）', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, worktree: true, runId: '20261203-t2-d2',
    }))
    assert.equal(prepared.worktreeMode, 'dsh')
    assert.equal(prepared.worktreePending, true)
    assert.equal(prepared.worktreePath, undefined)
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false)
  })

  test('T2-D3 未勾 worktree + 脏 → 不拒绝（历史非工作树路径不变）', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const prepared = value(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS, runId: '20261203-t2-d3',
    }))
    assert.equal(typeof prepared.runId, 'string')
    assert.equal('worktreeMode' in prepared, false)
    assert.equal('worktreePath' in prepared, false)
  })

  test('T2-D4 plugin 模式（无 worktrees 服务）+ 脏 → 同样拒绝', async () => {
    const ops = await boot()
    await dirtySource(ops)
    const refused = failure(await ops.call({
      op: 'guard.prepare', sessionId: ops.sessionId, ...CARD, tasks: TASKS,
      worktree: true, worktreeMode: 'plugin', runId: '20261203-t2-d4',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.ok(refused.message.includes('notes.md'), refused.message)
    assert.equal(existsSync(join(ops.cwd, '.guard', 'worktrees')), false, 'plugin 模式也一样：拒绝发生在建树之前')
  })
})

describe('T2 · anchor.start 在任何会话之前拒绝（E）', () => {
  test('T2-E1 L1 worktree:true + 脏 → badRequest，零会话 / 零 worktrees.create / 零台账', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const homeBefore = treeOf(ops.home)

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-t2-e1', worktree: true, worktreeFrom: 'dev',
    }))

    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.ok(refused.message.includes('notes.md'), refused.message)
    assert.ok(refused.message.includes('提交或清理'), refused.message)
    assert.equal(ops.creates.length, 0, '拒绝必须发生在 agents.create 之前')
    assert.equal(ops.worktreeRequests.length, 0, '拒绝必须发生在 worktrees.create 之前')
    assert.deepEqual(treeOf(ops.home), homeBefore, '拒绝不得落规则卡或任何台账')
  })

  test('T2-E0 显式 L1（side-eval）不再创建：anchor.start 在建会话之前拒绝，并给出改选方案', async () => {
    const ops = await boot({ worktrees: true })
    const homeBefore = treeOf(ops.home)
    const refused = failure(await startAnchor(ops, {
      operationId: 'op-t2-e0', guardTier: 'side-eval', worktree: true, worktreeFrom: 'dev',
    }))
    // 产品决定（2026-12-11）：L1 唯一的能力（旁路观察器）已删除，名字也不再承诺它，
    // 所以它停止新建；旧卡仍走 attachL1Anchor 冷启恢复。
    assert.equal(refused.code, REDLINE_ERROR.l1Retired)
    assert.match(refused.message, /L0/, '文案必须指出可改用的档位：' + refused.message)
    assert.match(refused.message, /L2/, '文案必须指出可改用的档位：' + refused.message)
    assert.equal(ops.creates.length, 0, '拒绝必须发生在 agents.create 之前')
    assert.equal(ops.worktreeRequests.length, 0, '也绝不建树')
    assert.deepEqual(treeOf(ops.home), homeBefore, '拒绝不得落规则卡或任何台账')
  })

  test('T2-E2 L1 worktree:false + 脏 → 不拒绝（历史路径不变）', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const started = value(await startAnchor(ops, {
      operationId: 'op-t2-e2', worktree: false,
    }))
    assert.equal(typeof started.sessionId, 'string')
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.worktreeRequests.length, 0, '未勾工作树绝不建树')
  })

  test('T2-E3 L2 worktreePending:true + 脏 → 在建会话之前拒绝，且台账不被改写', async () => {
    const ops = await boot({ worktrees: true })
    const prepared = await preparedRun(ops, ops.cwd, 'run-t2-e3', {
      worktree: true, worktreeMode: 'dsh', worktreeFrom: 'dev',
    })
    const homeBefore = treeOf(ops.home)
    const metaBefore = readFileSync(join(prepared.root, 'run.json'), 'utf8')
    await dirtySource(ops)

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-t2-e3', guardTier: 'supervised', guardRunId: 'run-t2-e3',
    }))

    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.ok(refused.message.includes('notes.md'), refused.message)
    assert.equal(ops.creates.length, 0, '拒绝必须发生在 agents.create 之前')
    assert.equal(ops.worktreeRequests.length, 0, '拒绝必须发生在 worktrees.create 之前')
    assert.equal(readFileSync(join(prepared.root, 'run.json'), 'utf8'), metaBefore, '拒绝不得改写 run.json')
    // 唯一允许的变化是 dirtySource 自己写进仓库的两个文件；home 里一字节都不许动。
    assert.deepEqual(treeOf(ops.home), homeBefore, '拒绝不得写台账')
  })

  test('T2-E4 L1 worktree:true + 干净 → 成功路径不变，宿主真的收到建树请求', async () => {
    const ops = await boot({ worktrees: true })
    const worktreePath = join(tempRoot('w05-pool-'), 't2-clean')
    mkdirSync(worktreePath, { recursive: true })
    ops.setCreatedWorktree({
      path: worktreePath,
      branch: 't2-clean-branch',
      baseCommit: await headSha(ops.cwd),
      repositoryRoot: ops.cwd,
    })
    const started = value(await startAnchor(ops, {
      operationId: 'op-t2-e4', worktree: true, worktreeFrom: 'dev',
    }))
    assert.equal(typeof started.sessionId, 'string')
    assert.deepEqual(ops.worktreeRequests, [{ from: 'dev' }])
    assert.equal(anchorCardOf(ops, String(started.sessionId)).cwd, worktreePath)
  })

  test('T2-E5 脏清单只拼展示文本：文件名里的 shell 片段不会被解释，也不泄露绝对路径', async () => {
    const ops = await boot({ worktrees: true })
    const hostile = '$(touch pwned-marker).txt'
    writeFileSync(join(ops.cwd, hostile), 'hostile\n')

    const refused = failure(await startAnchor(ops, {
      operationId: 'op-t2-e5', worktree: true,
    }))

    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    // 原样展示 = 只做字符串拼接；任何「先执行再展示」都会在这里变形或触发副作用。
    assert.ok(refused.message.includes(hostile), '文件名必须原样出现在文案里：' + refused.message)
    assert.equal(existsSync(join(ops.cwd, 'pwned-marker')), false, '清单绝不进 shell')
    assert.equal(refused.message.includes(ops.cwd), false, '文案不得泄露绝对路径：' + refused.message)
    assert.equal(ops.creates.length, 0)
  })
})

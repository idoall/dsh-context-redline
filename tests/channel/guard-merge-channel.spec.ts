/**
 * W09 · 把 `guard.repo` 扩展 / `guard.preflight` 第 7 项 / 合并两个 op 接到宿主通道上
 * （`docs/23` §M3 + §M4/§4.5，`docs/24` §3 W09 行、§4 矩阵第 8 行）。
 *
 * 为什么这些断言值得写：合并是这套插件里**唯一会改写用户分支**的动作，它的三条入口
 * 只要有一条没接对，就会出现本次升级要消灭的失败模式：
 *
 *   1. **预检漏项**：`guard.preflight` 只报 6 项时，人在发车前看不到「基础分支不存在」
 *      和「`guard/<runId>` 已存在」，错误要等到建树那一步才炸（第 7 项是发车前的唯一闸门）；
 *   2. **确认可绕过**：`guard.merge.apply` 不校验 `confirm:'merge'` / `mergeToken` 时，
 *      缺参调用照样会真合并 —— 矩阵第 8 行要求「缺确认硬拒且 0 次 git 写」；
 *   3. **只读不纯**：`guard.merge.preview` / `guard.preflight` 若在预览时写台账或动 ref，
 *      预览就不再是「只读预览」，取消按钮也就没有意义。
 *
 * 测试全部走**真实入口注册的路由**（`watchRedlineChannel` 捕获），台账用真实
 * `prepareGuardRun(worktreeMode:'dsh')` + 真实 `finalizeDshWorktreeRun`，检出用真实
 * `git worktree add`，冲突/落后用真实 git 判定，所以「字节未变」「ref 未前进」都是真判据。
 */

import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync, cpSync, realpathSync, symlinkSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { finalizeDshWorktreeRun, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { CleanupIntent, GuardEvent, GuardState } from '../../src/host/goal-supervisor/schema'
import type { PreflightCheck, PreflightReport } from '../../src/host/redline-channel'

type GitExec = (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string }>
const runGit = promisify(execFile) as unknown as GitExec

const plugin = { name, inject, apply } as never
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** `git` for real: every "unchanged" claim below has to be a real git fact. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await runGit('git', args, { cwd })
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

// ── the host boot ───────────────────────────────────────────────────────────

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface Ops {
  readonly ctx: Context
  /** Temp root holding the fake home, the repo and every worktree of one fixture. */
  readonly root: string
  /** Fake harness home: the plugin-data ledger lives under it. */
  readonly home: string
  /** The source project: a real repository with `main` checked out and a `dev` branch. */
  readonly cwd: string
  readonly sessionId: string
  /** The live source session: its header keeps naming the SOURCE project. */
  readonly session: { readonly header: { readonly cwd: string } }
  /**
   * What `workingDirectory.get(session)` answers — the ONE piece of live state a
   * real supervisor session has, and the reason `effectiveCwdOf` stops naming
   * the source project once `control.start` moved the session into the checkout.
   * `undefined` keeps the pre-move composition every other fixture expects.
   */
  readonly live: { cwd: string | undefined }
  /** Live agent table: tests can delete the entry to simulate a cold start after a restart. */
  readonly liveAgents: Map<string, unknown>
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

/** A fresh temp root with `home/` and a real `repo/` (one commit, `main` + `dev`). */
async function gitRepo(root: string): Promise<string> {
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.email', 'w09@test')
  await git(cwd, 'config', 'user.name', 'w09')
  await git(cwd, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const base = 1\n')
  await git(cwd, 'add', '.')
  await git(cwd, 'commit', '-qm', 'base')
  await git(cwd, 'branch', 'dev')
  return cwd
}

/**
 * A project that is NOT a repository, reached through a second spelling.
 *
 * `plain-alias` is a symlink to `plain`, so the header and the effective
 * directory name one directory in two ways — the macOS `/var` → `/private/var`
 * shape of the same problem, made deterministic. There is no `.git` anywhere, so
 * any code that asks "is this a checkout" must answer WITHOUT a repository:
 * a project that never had checkouts cannot have lost one.
 */
function plainProject(root: string): string {
  const real = join(root, 'plain')
  mkdirSync(join(real, 'src'), { recursive: true })
  writeFileSync(join(real, 'README.md'), 'not a repository\n')
  const alias = join(root, 'plain-alias')
  symlinkSync(real, alias, 'dir')
  return alias
}

/**
 * Boot the real entry over recording fakes.
 *
 * `worktrees: true` composes the host worktree service — the ONE difference that
 * decides `guard.repo.worktreeServiceAvailable` and the preflight green/yellow
 * level, so each fixture can ask for the composition it means to test.
 *
 * `plain: true` swaps the fixture project for a directory that is NOT a
 * repository, reached through a second spelling (a symlink): the one shape in
 * which "the session moved" must be answered without any git at all.
 */
async function boot(options: { readonly worktrees?: boolean, readonly home?: boolean, readonly plain?: boolean } = {}): Promise<Ops> {
  const root = tempRoot('w09-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const cwd = options.plain === true ? plainProject(root) : await gitRepo(root)

  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const live: { cwd: string | undefined } = { cwd: undefined }

  const systemPrompt = {
    context() { return () => {} },
    section() { return () => {} },
  }

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  // `home: false` is a composition WITHOUT a harness home: the historical
  // `docs/guard` layout inside the checkout is then the only ledger there is.
  if (options.home !== false) {
    ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  }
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
    followup() { /* this spec never opens a child session */ },
  }
  const liveAgents = new Map<string, unknown>([[sessionId, sourceAgent]])

  ctx.provide('sessionQuery', {
    // A closed turn: every merge op requires a turn boundary (`anchorGate`).
    async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return { session: { id, cwd }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] }
    },
    async readSession(id: string) {
      // 冷启动定位台账读的是会话 header 的 cwd；真实服务从 SessionLogSnapshot.session 返回它。
      if (id === sessionId) return { session: { id, cwd }, events: [] }
      const events = carrierLogs.get(id)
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
      return { path: cwd, async attachSession() { /* not reached by these ops */ } }
    },
  })

  ctx.provide('workingDirectory', { get: () => live.cwd, async set() { return undefined } })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', systemPrompt)
  ctx.provide('agents', {
    get(id: string) { return liveAgents.get(id) },
    async create() { throw new Error('w09 spec does not create sessions') },
    async resume() { throw new Error('w09 spec does not resume sessions') },
  })

  if (options.worktrees === true) {
    ctx.provide('worktrees', {
      async create() { throw new Error('w09 spec never creates a worktree through the service') },
    })
  }

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  return {
    ctx,
    root,
    home,
    cwd,
    sessionId,
    session: sourceSession as unknown as { readonly header: { readonly cwd: string } },
    live,
    liveAgents,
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

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function failure(reply: Record<string, unknown>): { readonly code: string, readonly message: string } {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return reply.error as { readonly code: string, readonly message: string }
}

/**
 * 真正模拟一次重启后的冷启动：既没有 live agent，`ctx.sessions.get(sessionId)` 也为 undefined。
 * 只删 liveAgents 会让 turnStateOfSession 仍读到 known:true，`!turn.known` 分支就永远测不到。
 */
function simulateRestart(ops: Ops): void {
  ops.liveAgents.delete(ops.sessionId)
  const sessions = ops.ctx.sessions as unknown as { readonly store?: Map<string, unknown> }
  assert.ok(sessions.store instanceof Map, 'the test session store exposes its live map')
  sessions.store.delete(ops.sessionId)
  assert.equal(ops.ctx.sessions.get(ops.sessionId as never), undefined, 'the session is really not live')
  assert.equal(ops.liveAgents.has(ops.sessionId), false, 'no live agent remains')
}

// ── the run fixture ─────────────────────────────────────────────────────────

interface MergeFixture {
  readonly ops: Ops
  readonly runId: string
  readonly sourceBranch: string
  /** The run's own checkout (`created.path` of the DSH worktree). */
  readonly runCwd: string
  readonly runRoot: string
  /** The checkout that has `dev` checked out (branch A target). */
  readonly devWorktree: string
}

/** Mark the prepared ledger as a finished run, exactly the way the driver would. */
async function finishRun(runRoot: string): Promise<void> {
  const store = new GuardStore(runRoot)
  const state = await store.readState()
  assert.ok(state !== null, 'the prepared ledger is readable')
  const done: GuardState = {
    ...state,
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' as const })),
    status: 'completed',
    updatedAt: Date.now(),
  }
  await store.update(done)
  const meta = await store.readMeta()
  assert.ok(meta !== null, 'the prepared run record is readable')
  await store.writeMeta({ ...meta, phase: 'completed', updatedAt: Date.now() })
}

/**
 * One completed `'dsh'` run: real ledger, real worktree, real feature commit.
 *
 * `dev` is checked out in its own worktree by default, because that is the only
 * shape in which the merge engine can merge WITHOUT checking a branch out of
 * somebody else's directory.
 */
async function mergeFixture(
  label: string,
  options: { readonly worktrees?: boolean, readonly commitFeature?: boolean, readonly checkedOutTarget?: boolean } = {},
): Promise<MergeFixture> {
  const ops = await boot(options.worktrees === undefined ? {} : { worktrees: options.worktrees })
  let devWorktree = ''
  if (options.checkedOutTarget !== false) {
    devWorktree = join(ops.root, 'wt-dev')
    await git(ops.cwd, 'worktree', 'add', '-q', devWorktree, 'dev')
  }
  const runId = `20261129-${label}`
  const sourceBranch = `guard/${runId}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把本地合并确认接到宿主通道上',
    acceptance: '所有任务 DONE',
    discipline: '只做本地 --no-ff 合并，不 push、不 tag',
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
  const baseCommit = await git(ops.cwd, 'rev-parse', 'dev')
  await finalizeDshWorktreeRun({
    home: ops.home,
    runId,
    created: { path: runCwd, branch: sourceBranch, baseCommit, repositoryRoot: ops.cwd },
  })
  if (options.commitFeature !== false) {
    writeFileSync(join(runCwd, 'feature.txt'), 'feature\n')
    await git(runCwd, 'add', '.')
    await git(runCwd, 'commit', '-qm', 'feature commit')
  }
  await finishRun(prepared.root)
  return { ops, runId, sourceBranch, runCwd, runRoot: prepared.root, devWorktree }
}

function readStateFile(runRoot: string): GuardState {
  return JSON.parse(readFileSync(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

/**
 * One completed `'plugin'` run: the plugin created the checkout itself at
 * `<repo>/.guard/worktrees/<runId>`, and the ledger records no `sourceWorkspace`
 * (that field is what `finalizeDshWorktreeRun` freezes for a DSH run).
 *
 * This is the shape whose OWNER was mis-resolved: `sourceWorkspace` is absent, so
 * the fallback decided `ownerCwd` — and the fallback was the session's current
 * directory, which a live run has already moved into the checkout.
 */
async function pluginMergeFixture(label: string): Promise<MergeFixture> {
  const ops = await boot()
  const devWorktree = join(ops.root, 'wt-dev')
  await git(ops.cwd, 'worktree', 'add', '-q', devWorktree, 'dev')
  const runId = `20261129-${label}`
  const sourceBranch = `guard/${runId}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把本地合并确认接到宿主通道上',
    acceptance: '所有任务 DONE',
    discipline: '只做本地 --no-ff 合并，不 push、不 tag',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'plugin',
    worktreeFrom: 'dev',
    dshHome: ops.home,
    storageMode: 'plugin-data',
    runId,
  })
  const runCwd = join(ops.cwd, '.guard', 'worktrees', runId)
  const state = JSON.parse(readFileSync(join(prepared.root, 'tasks.json'), 'utf8')) as GuardState
  assert.equal(state.worktree.mode ?? 'plugin', 'plugin', 'a plugin run records no dsh mode')
  assert.equal(state.worktree.path, runCwd, 'the ledger points at the checkout the plugin created')
  const meta = JSON.parse(readFileSync(join(prepared.root, 'run.json'), 'utf8')) as { sourceWorkspace?: string }
  assert.equal(meta.sourceWorkspace, undefined, 'a plugin run never freezes a sourceWorkspace')
  writeFileSync(join(runCwd, 'feature.txt'), 'feature\n')
  await git(runCwd, 'add', '.')
  await git(runCwd, 'commit', '-qm', 'feature commit')
  await finishRun(prepared.root)
  return { ops, runId, sourceBranch, runCwd, runRoot: prepared.root, devWorktree }
}

function eventsOf(runRoot: string): GuardEvent[] {
  let text = ''
  try { text = readFileSync(join(runRoot, 'state.jsonl'), 'utf8') } catch { return [] }
  return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as GuardEvent)
}

/** The bytes of one file, as a hash: "unchanged" has to mean byte-identical. */
function hashOf(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Every entry below `dir` with its size (files) or a `d` marker, sorted. */
function treeOf(dir: string, base: string = dir): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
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

/** Only the file entries of a {@link treeOf} snapshot (the hashes, without the `d` markers). */
function filesOnly(snapshot: readonly string[]): string[] {
  return snapshot.filter(line => line.startsWith('f '))
}

function checkOf(report: PreflightReport, id: string): PreflightCheck {
  const check = report.checks.find(entry => entry.id === id)
  assert.ok(check !== undefined, `missing preflight check ${id}: ${JSON.stringify(report.checks.map(entry => entry.id))}`)
  return check
}

function reportOf(reply: Record<string, unknown>): PreflightReport {
  return value(reply) as unknown as PreflightReport
}

// ── 1. the seventh preflight check ──────────────────────────────────────────

describe('guard.preflight · worktree.service (docs/23 §M3-2)', () => {
  // 红灯 A：天真实现（只有 6 项）必须在这里被抓住 —— 发车前看不到工作树风险。
  test('reports the seventh worktree.service check', async () => {
    const fixture = await mergeFixture('seven')
    const report = reportOf(await fixture.ops.call({
      op: 'guard.preflight',
      cwd: fixture.ops.cwd,
      worktree: true,
      worktreeFrom: 'dev',
      runId: '20261129-seven-fresh',
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '文件存在',
    }))
    assert.equal(report.checks.length, 7, JSON.stringify(report.checks.map(entry => entry.id)))
    assert.ok(report.checks.some(entry => entry.id === 'worktree.service'))
    // Every historical check keeps answering: the new one is ADDITIVE.
    for (const id of ['models.evaluator', 'models.evaluator-fallback', 'probes.commands', 'tasks.scope', 'rules.visual', 'rules.evaluator-fallback']) {
      checkOf(report, id)
    }
  })

  // 红灯 B：四个层级 + 参数守卫。
  test('levels: red for a bad base ref and an existing guard branch, gray when off, green with the service, yellow without it', async () => {
    // `worktrees: true` on purpose: a red light must win over the green service.
    const fixture = await mergeFixture('levels', { worktrees: true })
    const base = { op: 'guard.preflight', cwd: fixture.ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: '文件存在' }

    // 0 · 老调用方（根本不传 `worktree`）零行为变化：只多一行灰的「跳过」。
    const untouched = checkOf(reportOf(await fixture.ops.call({ ...base })), 'worktree.service')
    assert.equal(untouched.level, 'gray')
    assert.equal(untouched.detail, '未启用独立工作树，跳过')
    assert.equal(untouched.fix, undefined, 'a skipped check never suggests a repair')

    // 1 · not ticked → gray, and a gray skip carries no fix. This also proves the
    //     gray branch is decided BEFORE any of the red/green ones.
    const gray = checkOf(reportOf(await fixture.ops.call({ ...base, worktree: false, worktreeFrom: 'nope', runId: 'x' })), 'worktree.service')
    assert.equal(gray.level, 'gray')
    assert.equal(gray.title, '工作树')
    assert.ok(gray.detail.includes('未启用'), gray.detail)
    assert.equal(gray.fix, undefined, 'a skipped check never suggests a repair')

    // 2 · a base ref that does not exist locally → red, with the picker entries.
    const missingBase = checkOf(reportOf(await fixture.ops.call({ ...base, worktree: true, worktreeFrom: 'nope' })), 'worktree.service')
    assert.equal(missingBase.level, 'red', JSON.stringify(missingBase))
    assert.ok(missingBase.detail.includes('nope'), missingBase.detail)
    assert.ok(missingBase.detail.includes('不存在或不合法'), missingBase.detail)
    assert.ok((missingBase.fix ?? '').includes('dev'), String(missingBase.fix))
    assert.ok((missingBase.fix ?? '').includes('main'), String(missingBase.fix))

    // 3 · an unsafe base ref is refused by the same rule (it would reach git).
    const unsafeBase = checkOf(reportOf(await fixture.ops.call({ ...base, worktree: true, worktreeFrom: '--force' })), 'worktree.service')
    assert.equal(unsafeBase.level, 'red', JSON.stringify(unsafeBase))

    // 4 · 旧断言在这里问的是 fixture 里那个**已完工**的 run：它曾经被答成 green，
    //     而那正是 P1-1 的缺陷 —— 发车前判 green，`worktrees.create` 却必然撞
    //     `WORKTREE_ALREADY_EXISTS`（完工 run 的分支和检出都还在）。绿灯必须改成
    //     红灯，并说清「刷新 runId」；正常可发车的同类正例见下面 ①/② 两条。
    const own = checkOf(reportOf(await fixture.ops.call({ ...base, worktree: true, worktreeFrom: 'dev', runId: fixture.runId })), 'worktree.service')
    assert.equal(own.level, 'red', JSON.stringify(own))
    assert.ok(own.detail.includes('已被别的运行占用'), own.detail)

    // 5 · service + home → green (the native pool).
    const green = checkOf(reportOf(await fixture.ops.call({ ...base, worktree: true, worktreeFrom: 'dev', runId: '20261129-fresh' })), 'worktree.service')
    assert.equal(green.level, 'green', JSON.stringify(green))
    assert.ok(green.detail.includes('.agents/worktrees'), green.detail)
    assert.equal(green.fix, undefined)

    // 6 · no service → yellow (plugin fallback, no archive reclamation).
    const fallback = await mergeFixture('levels-noservice')
    const yellow = checkOf(reportOf(await fallback.ops.call({
      op: 'guard.preflight',
      cwd: fallback.ops.cwd,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '文件存在',
      worktree: true,
      worktreeFrom: 'dev',
      runId: '20261129-fresh',
    })), 'worktree.service')
    assert.equal(yellow.level, 'yellow', JSON.stringify(yellow))
    assert.ok(yellow.detail.includes('.guard/worktrees'), yellow.detail)
    assert.ok((yellow.fix ?? '').includes('dsh-experimental-worktree'), String(yellow.fix))

    // 7 · an illegal parameter is a structured refusal, never a silent skip.
    const badWorktree = failure(await fixture.ops.call({ ...base, worktree: 'yes' }))
    assert.equal(badWorktree.code, REDLINE_ERROR.badRequest)
    assert.equal(badWorktree.message, 'worktree must be a boolean')
    const badFrom = failure(await fixture.ops.call({ ...base, worktree: true, worktreeFrom: 42 }))
    assert.equal(badFrom.code, REDLINE_ERROR.badRequest)
    assert.equal(badFrom.message, 'worktreeFrom must be a string')
    const badRunId = failure(await fixture.ops.call({ ...base, worktree: true, runId: 42 }))
    assert.equal(badRunId.code, REDLINE_ERROR.badRequest)
    assert.equal(badRunId.message, 'runId must be a string')
  })
})

// H4b 的另一半：把「本 run 自己的分支」排除掉之后，审计不能因此瘫掉 ——
// 同名分支存在但台账不存在，仍然是「已被别的运行占用」的红灯。
test('a same-named guard branch that belongs to no run is still red', async () => {
  const fixture = await mergeFixture('orphanbranch', { worktrees: true })
  const orphanRunId = '20261129-orphan-branch'
  await git(fixture.ops.cwd, 'branch', `guard/${orphanRunId}`)

  const check = checkOf(reportOf(await fixture.ops.call({
    op: 'guard.preflight',
    cwd: fixture.ops.cwd,
    worktree: true,
    worktreeFrom: 'dev',
    runId: orphanRunId,
    tasks: [{ id: 'T1', scope: ['src'] }],
    acceptance: '文件存在',
  })), 'worktree.service')

  assert.equal(check.level, 'red', JSON.stringify(check))
  assert.ok(check.detail.includes(`guard/${orphanRunId}`), check.detail)
  assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  assert.equal(check.fix, '重新生成 runId')
})

// ── 1b. 「这条分支是本 run 自己的」判据：归属 + 阶段 + 模式 ──────────────────
//
// P1-1 · 只问「同一 dshHome 里有没有同名台账」会同时犯三个错：跨仓误绿（仓 B
// 的台账替仓 A 的孤儿分支背书）、待建 DSH run 误绿（分支已存在 ⟹ 建树必撞
// WORKTREE_ALREADY_EXISTS）、无 dshHome 的 plugin 检出恒红（台账在检出里，
// 按源仓永远查不到）。下面每条都钉一种真实场景。

/** A real plugin checkout + ledger, exactly what `guard.prepare` leaves behind. */
async function preparePluginRun(
  ops: Ops,
  label: string,
  options: { readonly home?: boolean } = {},
): Promise<{ readonly runId: string, readonly checkout: string }> {
  const runId = `20261129-${label}`
  await prepareGuardRun(ops.cwd, {
    goal: '把分支占用判据修正',
    acceptance: '所有任务 DONE',
    discipline: '只改判据，不新建第二条台账',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'plugin',
    runId,
    ...(options.home === false ? {} : { dshHome: ops.home }),
  })
  return { runId, checkout: join(ops.cwd, '.guard', 'worktrees', runId) }
}

/**
 * The resolved common git directory of one checkout.
 *
 * "Same repository" is exactly this value: the main checkout and every linked
 * worktree of one repository share it, while two unrelated repositories never do.
 * The fixture proves itself with it before asking the pre-flight anything.
 */
async function commonDirOf(cwd: string): Promise<string> {
  return await realpath(resolve(cwd, await git(cwd, 'rev-parse', '--git-common-dir')))
}

/**
 * Whether `guard/<runId>` exists as a local branch, asked the way the host asks.
 *
 * `baseRefExists` probes `rev-parse --verify --quiet` with a non-zero exit for
 * "no such ref", so a rejected `execFile` is the fixture's proof — not a `branch
 * --list` substring, which would answer for a tag or a remote ref as well.
 */
async function branchExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await git(cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${ref}`)
    return true
  } catch {
    return false
  }
}

/** One string, safe to paste into a `#!/bin/sh` script. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The subcommands that may move a ref, a branch, an index or a checkout: exactly
 * the merge engine's write surface (`docs/23` §M4-3). Reads stay readable.
 */
const GIT_WRITE_SUBCOMMANDS = new Set([
  'add', 'branch', 'checkout', 'commit', 'commit-tree', 'fetch', 'merge', 'push',
  'rebase', 'reset', 'restore', 'switch', 'tag', 'update-index', 'update-ref', 'worktree',
])

/** The recorded calls whose first argv element may write, verbatim. */
function writesOf(calls: readonly string[]): string[] {
  return calls.filter(line => {
    const argv = line.split('\t')[1] ?? ''
    return GIT_WRITE_SUBCOMMANDS.has(argv.trim().split(' ')[0] ?? '')
  })
}

/**
 * Run `body` with a recording `git` in front of `PATH`.
 *
 * The channel spawns the real binary (`execFile('git', …)`), so a channel-level
 * spec can only prove "zero git writes" / "zero repository-identity probes" by
 * intercepting the binary itself. Every spawn appends `<cwd>\t<argv…>` to the
 * log and then execs the real git, so behaviour is unchanged.
 */
async function withGitRecorder<T>(
  root: string,
  body: (calls: () => Promise<string[]>) => Promise<T>,
): Promise<T> {
  const bin = join(root, 'git-shim')
  const log = join(root, 'git-shim.log')
  mkdirSync(bin, { recursive: true })
  const { stdout } = await runGit('/bin/sh', ['-c', 'command -v git'], { cwd: root })
  const real = stdout.trim()
  assert.notEqual(real, '', 'the real git is on PATH')
  writeFileSync(log, '')
  writeFileSync(join(bin, 'git'), [
    '#!/bin/sh',
    'cwd=$(pwd)',
    `printf '%s\\t%s\\n' "$cwd" "$*" >> ${shellQuote(log)}`,
    `exec ${shellQuote(real)} "$@"`,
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

async function worktreeCheckOf(ops: Ops, runId: string): Promise<PreflightCheck> {
  return checkOf(reportOf(await ops.call({
    op: 'guard.preflight',
    cwd: ops.cwd,
    tasks: [{ id: 'T1', scope: ['src'] }],
    acceptance: '文件存在',
    worktree: true,
    worktreeFrom: 'dev',
    runId,
  })), 'worktree.service')
}

/** The same check, asked from an explicit workspace spelling (a symlinked `cwd`). */
async function worktreeCheckAt(ops: Ops, cwd: string, runId: string): Promise<PreflightCheck> {
  return checkOf(reportOf(await ops.call({
    op: 'guard.preflight',
    cwd,
    tasks: [{ id: 'T1', scope: ['src'] }],
    acceptance: '文件存在',
    worktree: true,
    worktreeFrom: 'dev',
    runId,
  })), 'worktree.service')
}

/**
 * One `'dsh'` run that was really finalized (ledger in plugin data, `phase: ready`,
 * checkout on disk) but never started: the shape `anchor.start` re-opens.
 */
async function finalizedDshRun(
  ops: Ops,
  label: string,
): Promise<{ readonly runId: string, readonly runCwd: string, readonly runRoot: string }> {
  const runId = `20261129-${label}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把分支占用判据修正',
    acceptance: '所有任务 DONE',
    discipline: '只改判据',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'dsh',
    worktreeFrom: 'dev',
    dshHome: ops.home,
    runId,
  })
  const runCwd = join(ops.root, `wt-${label}`)
  await git(ops.cwd, 'worktree', 'add', '-q', '-b', `guard/${runId}`, runCwd, 'dev')
  const baseCommit = await git(ops.cwd, 'rev-parse', 'dev')
  await finalizeDshWorktreeRun({
    home: ops.home,
    runId,
    created: { path: runCwd, branch: `guard/${runId}`, baseCommit, repositoryRoot: ops.cwd },
  })
  return { runId, runCwd, runRoot: prepared.root }
}

/**
 * Drop `run.json.sourceWorkspace` the way a pre-field build (or a hand edit) does.
 *
 * The frozen owner is what `ledgerOwnsPendingBranch` reads; without it the record
 * has no answer to "which project owns this checkout", and the fallback decides —
 * which is exactly the reading under test. The stripped value is returned so the
 * test can prove it really was the source project.
 */
async function stripSourceWorkspace(runRoot: string): Promise<string> {
  const store = new GuardStore(runRoot)
  const meta = await store.readMeta()
  assert.ok(meta !== null, 'the run record is readable')
  assert.equal(typeof meta.sourceWorkspace, 'string', 'finalize froze the source project')
  const frozen = meta.sourceWorkspace as string
  const stripped: Record<string, unknown> = { ...meta }
  delete stripped.sourceWorkspace
  await store.writeMeta(stripped as unknown as typeof meta)
  return frozen
}

/**
 * The PRODUCTION call shape: a live session and no `cwd`.
 *
 * This is the shape in which `guardPreflight` has to resolve the directory itself
 * (`effectiveCwdOf`), which is why it is the one where "the session's current
 * directory" and "the session's project" can disagree — a supervised worktree run
 * has already moved the session into its own checkout.
 */
async function worktreeCheckOfSession(ops: Ops, runId: string): Promise<PreflightCheck> {
  return checkOf(reportOf(await ops.call({
    op: 'guard.preflight',
    sessionId: ops.sessionId,
    tasks: [{ id: 'T1', scope: ['src'] }],
    acceptance: '文件存在',
    worktree: true,
    worktreeFrom: 'dev',
    runId,
  })), 'worktree.service')
}

describe('guard.preflight · 本 run 自己的分支（P1-1 归属/阶段/模式）', () => {
  test('① 有 dshHome 的 plugin 检出：本仓未发车的 run 不报占用', async () => {
    const ops = await boot({ worktrees: true })
    const { runId, checkout } = await preparePluginRun(ops, 'plugin-own')
    assert.ok(existsSync(checkout), 'the plugin checkout really exists')

    const check = await worktreeCheckOf(ops, runId)
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
  })

  test('② 没有 dshHome 的 plugin 检出（台账在检出内 docs/guard）同样不报占用', async () => {
    const ops = await boot({ home: false })
    const { runId, checkout } = await preparePluginRun(ops, 'plugin-nohome', { home: false })
    assert.ok(
      existsSync(join(checkout, 'docs', 'guard', runId)),
      'the compatibility layout keeps its ledger INSIDE the checkout',
    )

    const check = await worktreeCheckOf(ops, runId)
    // No native service in this composition → yellow fallback, but never red.
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
  })

  test('③ 待创建的 DSH run 遇到仓库里已有的同名孤儿分支仍是红灯', async () => {
    const ops = await boot({ worktrees: true })
    const runId = '20261129-dsh-pending-orphan'
    await prepareGuardRun(ops.cwd, {
      goal: '把分支占用判据修正',
      acceptance: '所有任务 DONE',
      discipline: '只改判据',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh',
      worktreeFrom: 'dev',
      dshHome: ops.home,
      runId,
    })
    // `worktreePending` means git has NO branch yet; this one is an orphan.
    await git(ops.cwd, 'branch', `guard/${runId}`)

    const check = await worktreeCheckOf(ops, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes(`guard/${runId}`), check.detail)
    assert.equal(check.fix, '重新生成 runId')
  })

  test('④ 已完工 run 的同名分支不再被答成可发车', async () => {
    const fixture = await mergeFixture('finished-own-branch', { worktrees: true })
    const check = await worktreeCheckOf(fixture.ops, fixture.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.equal(check.fix, '重新生成 runId')
  })

  // R2 P2-A · 这条用例原来用 `worktreeMode: 'dsh'`（`worktreePending: true`），于是
  // 它在**模式**判据上就已经被否掉，根本没有走到 `workspace` 归属判据 —— 一条
  // 通过了但没测到目标的断言。改成 plugin 检出（`worktreePending` 不存在、检出真的
  // 存在）后，唯一还能把它判红的就是「这个台账不属于本仓」。
  test('⑤ 另一个仓库在同一 dshHome 的同名 run 不能为这个仓库的分支背书', async () => {
    const ops = await boot({ worktrees: true })
    const otherCwd = await gitRepo(tempRoot('w09-foreign-'))
    const runId = '20261129-cross-repo'
    await prepareGuardRun(otherCwd, {
      goal: '另一个仓库的活动',
      acceptance: '所有任务 DONE',
      discipline: '不碰本仓',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      runId,
      dshHome: ops.home,
    })
    // The foreign ledger really exists and really names its own checkout.
    assert.ok(existsSync(join(otherCwd, '.guard', 'worktrees', runId)), 'the foreign checkout really exists')
    await git(ops.cwd, 'branch', `guard/${runId}`)

    const check = await worktreeCheckOf(ops, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  })

  // R2 P2-A · 「Step 5 已 finalize、Step 6 落 setup-failed」的 run：`run.json.workspace`
  // 已经指着宿主建的检出，只有 `sourceWorkspace` 还写着源项目。归属判据必须跟
  // `probeGuardRunRoot` 1b 同源（`sourceWorkspace`），否则源仓发起 preflight 时把
  // 自己 run 的分支答成「已被别的运行占用」，人就被自己挡住了。
  //
  // 这条同时是 `/var` 与 `/private/var` 的拼写混用回归：台账按 realpath 拼写记下
  // `sourceWorkspace`，而 header 仍是 `mkdtemp` 的 `/var` 拼写。
  test('⑤b 已 finalize 的本 run 分支：源仓 preflight 判绿（含 /var 与 realpath 拼写混用）',
    async () => {
      const ops = await boot({ worktrees: true })
      const spelled = await realpath(ops.cwd)
      const runId = '20261129-finalized-own'
      await prepareGuardRun(spelled, {
        goal: '把分支占用判据修正',
        acceptance: '所有任务 DONE',
        discipline: '只改判据',
        tasks: 'T1 | 落盘 | 文件存在 | src/**',
        worktree: true,
        worktreeMode: 'dsh',
        worktreeFrom: 'dev',
        dshHome: ops.home,
        runId,
      })
      const runCwd = join(ops.root, 'wt-finalized')
      await git(ops.cwd, 'worktree', 'add', '-q', '-b', `guard/${runId}`, runCwd, 'dev')
      const baseCommit = await git(ops.cwd, 'rev-parse', 'dev')
      await finalizeDshWorktreeRun({
        home: ops.home,
        runId,
        created: { path: runCwd, branch: `guard/${runId}`, baseCommit, repositoryRoot: spelled },
      })
      // The run never started working: its phase is still startable.
      const meta = JSON.parse(readFileSync(
        join(ops.home, 'dsh-context-redline', 'runs', runId, 'run.json'), 'utf8',
      )) as { workspace?: string, sourceWorkspace?: string, phase?: string }
      assert.equal(meta.workspace, runCwd, 'finalize moved the recorded workspace to the checkout')
      assert.equal(meta.sourceWorkspace, spelled, 'and only sourceWorkspace still names the project')
      assert.notEqual(meta.workspace, ops.cwd, 'the preflight workspace is a different spelling, not the same string')

      const check = await worktreeCheckOf(ops, runId)
      assert.equal(check.level, 'green', JSON.stringify(check))
      assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
    })

  // P2-2 ① · 已 finalize 的 DSH run：`run.json.workspace` 指着宿主建的检出。检出被
  // 手工删掉（或归档回收）而 `guard/<runId>` 分支仍在时，旧判据只看「阶段 + 模式 +
  // 未发车」就答绿 —— 而 `anchor.start` 随后以 `the run worktree directory is
  // missing` 硬拒：**preflight 撒谎**。可复用必须包含「那棵目录还在」。
  test('⑥ 已 finalize 但检出目录被删、分支仍在 → preflight 报红并说清缺失', async () => {
    const ops = await boot({ worktrees: true })
    const runId = '20261129-finalized-gone'
    await prepareGuardRun(ops.cwd, {
      goal: '把分支占用判据修正',
      acceptance: '所有任务 DONE',
      discipline: '只改判据',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh',
      worktreeFrom: 'dev',
      dshHome: ops.home,
      runId,
    })
    const runCwd = join(ops.root, 'wt-gone')
    await git(ops.cwd, 'worktree', 'add', '-q', '-b', `guard/${runId}`, runCwd, 'dev')
    const baseCommit = await git(ops.cwd, 'rev-parse', 'dev')
    await finalizeDshWorktreeRun({
      home: ops.home,
      runId,
      created: { path: runCwd, branch: `guard/${runId}`, baseCommit, repositoryRoot: ops.cwd },
    })
    // The human (or an archive sweep) removes the checkout by hand.
    rmSync(runCwd, { recursive: true, force: true })
    assert.equal(existsSync(runCwd), false)
    assert.notEqual(await git(ops.cwd, 'branch', '--list', `guard/${runId}`), '', 'the branch really outlives the checkout')

    const check = await worktreeCheckOf(ops, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('缺失'), check.detail)
    assert.ok((check.fix ?? '').includes('归档'), String(check.fix))
  })

  // P2-2 ② · `ledgerOwnsPendingBranch` 里那处 `sameRealDirectory(checkout, join(cwd,
  // '.guard', 'worktrees', runId))` 没有像其他四处那样锚定在 `realpath(cwd)` 上。
  // 把本仓的 `.guard` 手工做成指向**另一个仓库**的同名检出时，两侧都经软链解析
  // 成同一个目录 —— 于是本仓的 preflight 为一条属于异仓的检出判绿（`anchor.start`
  // / `carrier.plan` 随后拦，但发车前的绿灯已经是谎话）。
  test('⑦ 本仓 `.guard` 是软链指向异仓时，异仓的同名台账不能替本仓分支背书', async () => {
    const ops = await boot({ worktrees: true })
    const { runId } = await preparePluginRun(ops, 'symlinked-guard')
    // A historical ledger of the same run, readable from the source project: the
    // real code wrote it, this test only relocates it to the legacy layout and
    // drops the `workspace` field a pre-`workspace` build never recorded.
    const ledgerRoot = join(ops.home, 'dsh-context-redline', 'runs', runId)
    const legacyRoot = join(ops.cwd, 'docs', 'guard', runId)
    mkdirSync(join(ops.cwd, 'docs', 'guard'), { recursive: true })
    cpSync(ledgerRoot, legacyRoot, { recursive: true })
    const legacyMetaPath = join(legacyRoot, 'run.json')
    const legacyMeta = JSON.parse(readFileSync(legacyMetaPath, 'utf8')) as Record<string, unknown>
    delete legacyMeta.workspace
    writeFileSync(legacyMetaPath, JSON.stringify({ ...legacyMeta, storageMode: 'legacy-docs' }, null, 2))
    // The foreign repository owns a run with the SAME id, so it really has a
    // checkout of that name.
    const foreignCwd = await gitRepo(tempRoot('w09-foreign-'))
    const foreignHome = join(ops.root, 'foreign-home')
    mkdirSync(foreignHome, { recursive: true })
    await prepareGuardRun(foreignCwd, {
      goal: '另一个仓库的活动',
      acceptance: '所有任务 DONE',
      discipline: '不碰本仓',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      runId,
      dshHome: foreignHome,
    })
    const foreignCheckout = join(foreignCwd, '.guard', 'worktrees', runId)
    assert.ok(existsSync(foreignCheckout), 'the foreign checkout really exists')
    assert.ok(existsSync(join(foreignHome, 'dsh-context-redline', 'runs', runId)), 'and so does its ledger')

    // The human replaces this repository's `.guard` with a link into the foreign one.
    rmSync(join(ops.cwd, '.guard'), { recursive: true, force: true })
    symlinkSync(join(foreignCwd, '.guard'), join(ops.cwd, '.guard'), 'dir')
    assert.equal(
      realpathSync(join(ops.cwd, '.guard', 'worktrees', runId)),
      realpathSync(foreignCheckout),
      'the link really resolves this repository\'s expected checkout into the foreign one',
    )

    const check = await worktreeCheckOf(ops, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  })

  // R4 A1 · preflight 与 `anchor.start` 曾经用**两套不同的**「检出在哪」的真相：
  // preflight 的 DSH 分支是 `state?.worktree.path ?? meta.workspace`，而
  // `probeGuardRunRoot.materialize`（`anchor.start` 走的那条）**只**取
  // `state?.worktree.path`。于是台账损坏（`tasks.json` 被删，`state === null`）时
  // 两套真相分叉：preflight 拿 `run.json.workspace` 答绿，`anchor.start` 随后以
  // `the run worktree directory is missing` / `supervisor run is missing` 硬拒 ——
  // **preflight 撒谎**。损坏必须自己成为一种归属，而不是被当成「可复用」。
  test('⑧ 已 finalize 的 DSH run 台账损坏（tasks.json 缺失）→ preflight 报红并说清台账已损坏', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'damaged-ledger')
    // The intact run really is reusable: the damage below is the only variable.
    const intact = await worktreeCheckOf(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    // The human (or a half-written sweep) loses the ledger's only source of truth.
    // Its bytes are kept: restoring them is the repair asserted at the end.
    const savedTasks = readFileSync(join(run.runRoot, 'tasks.json'))
    rmSync(join(run.runRoot, 'tasks.json'))
    assert.equal(existsSync(join(run.runRoot, 'tasks.json')), false)
    assert.ok(existsSync(run.runCwd), 'the checkout run.json.workspace names is still there')

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('台账已损坏'), check.detail)
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
    // P2-1 · 修复指引必须是**真的能做到**的动作。旧 fix 写的是「guard.prepare 用同一个
    // runId 会重写目录」，而那条路从任何公开入口都不通：从源会话调会被
    // `run already exists for another workspace` 拒（台账现在属于检出），从检出内调
    // 会把 `worktreePending` 写回 `true`、再没有公开 RPC 能 finalize，随后的 preflight
    // 反而变 `'no'`、`control.start` 撞 `WORKTREE_ALREADY_EXISTS`。指引改成真实可行的
    // 两条：恢复 tasks.json 文件本身，或归档/删除这个运行后换新 runId。
    assert.equal(String(check.fix ?? '').includes('guard.prepare'), false, String(check.fix))
    assert.ok(String(check.fix ?? '').includes('tasks.json'), String(check.fix))
    assert.ok(String(check.fix ?? '').includes('state.jsonl'), String(check.fix))
    assert.ok(String(check.fix ?? '').includes('归档'), String(check.fix))

    // …and here is the proof that the OLD advice was a dead end: re-preparing the
    // same run id from the source session is refused, and the refusal writes
    // nothing at all. This is the path a human really takes.
    const metaPath = join(run.runRoot, 'run.json')
    const metaBefore = readFileSync(metaPath)
    const refused = failure(await ops.call({
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      task: '把分支占用判据修正',
      goal: '把分支占用判据修正',
      acceptance: '所有任务 DONE',
      discipline: '只改判据',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh',
      worktreeFrom: 'dev',
      runId: run.runId,
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /run already exists for another workspace/)
    assert.deepEqual(readFileSync(metaPath), metaBefore, 'the refused prepare rewrote no byte of run.json')
    assert.equal(existsSync(join(run.runRoot, 'tasks.json')), false, 'and it did not recreate the ledger')

    // The repair the red light really names: put the ledger FILE back. Only that
    // (never an internal helper) proves the self-heal the copy promises.
    writeFileSync(join(run.runRoot, 'tasks.json'), savedTasks)
    const healed = await worktreeCheckOf(ops, run.runId)
    assert.equal(healed.level, 'green', JSON.stringify(healed))
  })

  // R4 A2 · 已删的 plugin 检出在「两种拼写」下被答成**别人的**分支。`anchor` 是
  // `join(await realpath(cwd), '.guard', 'worktrees', runId)`（macOS 上是
  // `/private/var/…`），而台账记录的是 `join(cwd, …)`（`/var/…`）：检出被删后
  // `realpath` 抛错，旧判据只比 `anchor` 这一种拼写 → 不等 → `'no'`，红灯从
  // 「目录已缺失（可修复）」退化成「已被别的运行占用（刷新 runId）」。两种拼写
  // 都是本仓的同一个路径，都必须算 `'gone'`。
  test('⑨ 已删 plugin 检出 + 两种拼写：红灯说「目录已缺失」而不是「已被别的运行占用」', async () => {
    const ops = await boot({ worktrees: true })
    // The session header keeps the spelling it was started with; the git/probe
    // side resolves it. A link is how a real host ends up with two spellings.
    const spelled = join(ops.root, 'repo-alias')
    symlinkSync(ops.cwd, spelled, 'dir')
    const runId = '20261129-plugin-vanish'
    await prepareGuardRun(spelled, {
      goal: '把分支占用判据修正',
      acceptance: '所有任务 DONE',
      discipline: '只改判据',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      dshHome: ops.home,
      runId,
    })
    const checkout = join(spelled, '.guard', 'worktrees', runId)
    assert.ok(existsSync(checkout), 'the plugin checkout really exists')
    // A pre-`workspace` build left a copy inside the checkout's project without the
    // owner field, so the ledger outlives the checkout: that is the whole point.
    const legacyRoot = join(ops.cwd, 'docs', 'guard', runId)
    mkdirSync(join(ops.cwd, 'docs', 'guard'), { recursive: true })
    cpSync(join(ops.home, 'dsh-context-redline', 'runs', runId), legacyRoot, { recursive: true })
    const legacyMetaPath = join(legacyRoot, 'run.json')
    const legacyMeta = JSON.parse(readFileSync(legacyMetaPath, 'utf8')) as Record<string, unknown>
    delete legacyMeta.workspace
    writeFileSync(legacyMetaPath, JSON.stringify({ ...legacyMeta, storageMode: 'legacy-docs' }, null, 2))

    rmSync(checkout, { recursive: true, force: true })
    assert.equal(existsSync(checkout), false)
    assert.notEqual(await git(ops.cwd, 'branch', '--list', `guard/${runId}`), '', 'the branch really outlives the checkout')
    // The fixture really is the two-spelling case: the anchored expectation is not
    // the spelling the ledger recorded, so only the second comparison can save it.
    const anchored = join(await realpath(spelled), '.guard', 'worktrees', runId)
    assert.notEqual(checkout, anchored, 'the fixture must exercise two spellings of one path')

    const check = await worktreeCheckAt(ops, spelled, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
    assert.ok(String(check.fix ?? '').includes('恢复'), String(check.fix))
  })

  // R4 A3 · DSH 分支的存活检查用 `isDirectoryPath`（`stat`，**跟随软链**），于是
  // 「台账记录的检出」被换成指向任意目录的软链后仍然判「在」。这里钉两半：
  //   ① 指向一个**普通非 git 目录**的软链 → 必须 `'gone'`（红灯、可修复）；
  //   ② 指向**同一仓库的另一棵真实 git worktree**的软链 → 仍然允许 `'own'`。
  // ② 是刻意的取舍：DSH 检出住在宿主池里，与源仓不同根，所以判据不能是与某个锚定串
  // 相等 —— 宿主把检出等价重挂（归档池搬迁、同一仓库的另一棵 worktree）时，人应该还
  // 能发车。但「同一仓库」必须被真正证明（`git rev-parse --git-common-dir`），不能只
  // 看「这里有没有 `.git`」：R5 P1-2 就是那条太弱的判据（见下面的 ⑩b/⑩c）。
  //
  // 旧断言错在②的软链目标：它用的是 `gitRepo()` 现造的**无关仓库**，然后断言 `green`。
  // 那条断言把「异仓检出」写成了合法重挂，把缺陷固化成了契约。
  test('⑩ DSH 检出被换成软链：指向普通目录报缺失，指向本仓的另一棵检出仍允许', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'symlinked-checkout')
    const intact = await worktreeCheckOf(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    // ① The checkout is replaced by a link to a directory that is NOT a checkout.
    const scratch = join(ops.root, 'scratch-dir')
    mkdirSync(scratch, { recursive: true })
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(scratch, run.runCwd, 'dir')
    assert.equal(statSync(run.runCwd).isDirectory(), true, 'stat follows the link: the old check read "alive"')
    assert.equal(existsSync(join(run.runCwd, '.git')), false, 'and it is not a git checkout')

    const linked = await worktreeCheckOf(ops, run.runId)
    assert.equal(linked.level, 'red', JSON.stringify(linked))
    assert.ok(linked.detail.includes('缺失'), linked.detail)

    // ② …and a genuine re-mount stays usable: a link to ANOTHER real worktree of
    //    the SAME repository (an archive/pool move), which is what `green` means.
    const remountRoot = tempRoot('w09-remount-')
    const other = join(remountRoot, 'same-repo-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', '-b', 'remount-same-repo', other, 'dev')
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(other, run.runCwd, 'dir')
    assert.equal(existsSync(join(run.runCwd, '.git')), true, 'the remount really is a git checkout')
    assert.equal(
      await commonDirOf(other),
      await commonDirOf(ops.cwd),
      'and it really belongs to the SAME repository as the run',
    )
    const remounted = await worktreeCheckOf(ops, run.runId)
    assert.equal(remounted.level, 'green', JSON.stringify(remounted))
    assert.ok(!remounted.detail.includes('缺失'), remounted.detail)
  })

  // R5 P1-2 · `.git` 存在还不够。软链指向**另一个仓库**的真实检出时那里也有 `.git`，
  // 旧判据于是把它答成 `'own'`：preflight 判绿，`anchor.start` 随后拒绝发车 —— 发车前
  // 的绿灯是谎话，而人看到的诊因是「可发车」。仓库身份只能由
  // `git rev-parse --git-common-dir` 证明，不能靠「这里有 `.git`」。
  test('⑩b DSH 检出被换成指向另一个仓库的软链 → 红灯并说清「另一个仓库」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'foreign-repo-link')
    const intact = await worktreeCheckOf(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    const foreign = await gitRepo(tempRoot('w09-foreign-'))
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(foreign, run.runCwd, 'dir')
    assert.equal(statSync(join(run.runCwd, '.git')).isDirectory(), true, 'the link target really is a git checkout')
    assert.notEqual(
      await commonDirOf(foreign),
      await commonDirOf(ops.cwd),
      'and it is a DIFFERENT repository',
    )

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
    assert.ok(String(check.fix ?? '').includes('恢复'), String(check.fix))
  })

  // …and the branch of the foreign repository is irrelevant: even when the OTHER
  // repository happens to own `guard/<runId>` as well, this run's branch never
  // becomes startable again through that accident.
  test('⑩c 异仓里恰好也有 guard/<runId> 分支时，同样不能为这个 run 背书', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'foreign-repo-same-branch')
    const foreign = await gitRepo(tempRoot('w09-foreign-branch-'))
    await git(foreign, 'branch', `guard/${run.runId}`)
    assert.notEqual(
      await git(foreign, 'branch', '--list', `guard/${run.runId}`),
      '',
      'the foreign repository really has the same-named branch',
    )
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(foreign, run.runCwd, 'dir')

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
  })

  // R6 P2-A · 归属探测被 `baseRefExists(cwd, 'guard/'+runId)` 门控：分支一旦被删，
  // 整段判断就被跳过，preflight 直接落到「将使用 DSH 原生工作树池」的**绿灯**，而
  // `anchor.start` 随后以 `the run worktree directory is missing` 硬拒 —— 发车前的
  // 绿灯是谎话。
  //
  // 真实路径：Step 5 finalize 之后 Step 6 落 `setup-failed`，对话框仍持有 runId；人在
  // 终端 `git worktree remove <checkout> && git branch -D guard/<runId>` 清理；回来点
  // 「重新体检」→ 绿 → 发车即炸。分支在不在与「这个 run 的检出还在不在」无关，所以
  // 探测不能再挂在分支存活上。
  test('⑪ 已 finalize 的 run：检出与分支都被清理 → 仍报红，并说清分支也已不在本仓', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'branch-and-checkout-gone')
    // The intact shape really is startable: the cleanup below is the only variable.
    const intact = await worktreeCheckOf(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    // The human's cleanup, in the order the terminal really does it.
    await git(ops.cwd, 'worktree', 'remove', '--force', run.runCwd)
    await git(ops.cwd, 'branch', '-D', `guard/${run.runId}`)
    assert.equal(existsSync(run.runCwd), false, 'the checkout really is gone')
    // Proved the way the host proves it, not by grepping `branch --list`.
    assert.equal(await branchExists(ops.cwd, `guard/${run.runId}`), false, 'the branch really is gone too')

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
    // The wording has to say BOTH losses: "restore the directory" is still the
    // repair, but the human must not go looking for a branch that no longer exists.
    assert.ok(check.detail.includes(`guard/${run.runId}`), check.detail)
    assert.ok(check.detail.includes('已不在本仓'), check.detail)
    assert.ok((check.fix ?? '').includes('归档'), String(check.fix))
  })

  // The same deletion with the checkout replaced by a link into ANOTHER repository:
  // the answer must stay `'foreign'` (a present, foreign checkout), never "missing"
  // and never the green pool promise — `anchor.start` refuses this shape too.
  test('⑪b 同上但检出换成指向异仓的软链、分支已删 → 仍报红并说清「另一个仓库」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'foreign-link-no-branch')
    const foreign = await gitRepo(tempRoot('w09-foreign-nobranch-'))

    await git(ops.cwd, 'worktree', 'remove', '--force', run.runCwd)
    await git(ops.cwd, 'branch', '-D', `guard/${run.runId}`)
    symlinkSync(foreign, run.runCwd, 'dir')
    assert.equal(await branchExists(ops.cwd, `guard/${run.runId}`), false, 'the branch really is gone')
    assert.equal(statSync(join(run.runCwd, '.git')).isDirectory(), true, 'the link target is a real checkout')
    assert.notEqual(await commonDirOf(foreign), await commonDirOf(ops.cwd), 'and it is a DIFFERENT repository')

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
  })

  // …and asking about a run nobody has ever heard of must stay FREE. `'no'` is the
  // common path (a fresh id, `worktreePending: true`), so the unconditional probe
  // may not buy a repository-identity check for it: `checkoutUsability` is the only
  // spawner of `rev-parse --git-common-dir` in the pre-flight, and it must run 0 times.
  test('⑪c 全新 runId（无台账、无分支）仍按服务可用性判绿，且零次仓库身份探测', async () => {
    const ops = await boot({ worktrees: true })
    const runId = '20261129-brand-new-run'
    assert.equal(await branchExists(ops.cwd, `guard/${runId}`), false)
    assert.equal(existsSync(join(ops.home, 'dsh-context-redline', 'runs', runId)), false, 'no ledger either')

    const { check, calls } = await withGitRecorder(ops.root, async recorded => {
      const check = await worktreeCheckOf(ops, runId)
      return { check, calls: await recorded() }
    })
    assert.equal(check.level, 'green', JSON.stringify(check))
    // Printed on purpose (this repo's evidence style): the hand-off quotes the exact
    // argv a fresh id costs, so "zero identity probes" is a readable fact and not a
    // claim about the implementation.
    console.log('[R6 P2-A 11c] git calls for a fresh runId:', JSON.stringify(calls))
    const identityProbes = calls.filter(line => line.includes('--git-common-dir'))
    assert.deepEqual(
      identityProbes,
      [],
      `a fresh runId must not cost a repository identity probe:\n${calls.join('\n')}`,
    )
  })

  // R6 P2-B · 归属判据 `'own'` 只证明「检出还在、是这个仓的」，它从不看分支。于是
  // 「检出还在、`tasks.json` 完好、只有 `guard/<runId>` 被删」这条最常见的清理形状
  // 仍然判绿：人可以发车，但这个 run 的工作树分支已经不存在，
  // `guard.merge.preview` / 合并 / checkpoint 的分支语义全部落空 —— 绿是谎话，红又
  // 过头（检出可用、运行还能继续）。它必须是**黄**：说清缺的是隔离分支，而不是缺
  // 检出或检出属于别人。
  //
  // 这个形状只能这样造出来：git 拒绝删除正被某棵工作树检出的分支
  // （`error: cannot delete branch 'guard/<runId>' used by worktree at …`），所以
  // 先把该检出的 HEAD 摘开、再真正执行 `git branch -D` —— 检出原样保留，只有分支
  // ref 消失，这与人工清理「分支没了、目录还在」的终态完全一致。
  test('⑫ 已 finalize 的 run：检出仍在、只删了 guard/<runId> 分支 → 报黄并说清分支已不在本仓', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'branch-only-gone')
    // The intact shape really is startable: dropping only the branch is the variable.
    const intact = await worktreeCheckOf(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    // The human's cleanup: detach the checkout so git lets the branch go, then drop
    // the branch. The checkout itself is NOT touched.
    await git(run.runCwd, 'checkout', '--detach')
    await git(ops.cwd, 'branch', '-D', `guard/${run.runId}`)
    // Re-checked the way the host checks it (`rev-parse --verify --quiet`), not by
    // grepping `branch --list`: the assertion must not be able to pass on a tag.
    assert.equal(await branchExists(ops.cwd, `guard/${run.runId}`), false, 'the branch really is gone')
    assert.equal(existsSync(join(run.runCwd, '.git')), true, 'and the checkout really outlives it')

    const check = await worktreeCheckOf(ops, run.runId)
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('已不在本仓'), check.detail)
    assert.ok(check.detail.includes(`guard/${run.runId}`), check.detail)
    assert.ok(String(check.fix ?? '').includes('git branch'), String(check.fix))
  })

  // R4 A2b · A2 的同一句话在**最常见的形状**里也得成立：plugin run 的台账住在
  // plugin data（不在检出里），所以检出被删后台账还在、`run.json.workspace` 记的
  // 却是那条已不存在的路径。`locateRunRoot` 的归属判据要求记录可解析（`ownedBy`
  // → `realpath`），于是它根本不会返回这条台账，`ledgerOwnsPendingBranch` 的
  // 两种拼写判据也就永远走不到 —— 红灯仍然说「已被别的运行占用」。
  test('⑨b plugin-data 台账 + 已删检出（没有 legacy 副本）：同样说「目录已缺失」', async () => {
    const ops = await boot({ worktrees: true })
    const spelled = join(ops.root, 'repo-alias')
    symlinkSync(ops.cwd, spelled, 'dir')
    const runId = '20261129-plugin-data-vanish'
    await prepareGuardRun(spelled, {
      goal: '把分支占用判据修正',
      acceptance: '所有任务 DONE',
      discipline: '只改判据',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      dshHome: ops.home,
      runId,
    })
    const checkout = join(spelled, '.guard', 'worktrees', runId)
    assert.ok(existsSync(checkout), 'the plugin checkout really exists')
    const checkRoot = join(ops.home, 'dsh-context-redline', 'runs', runId)
    assert.equal(
      (JSON.parse(readFileSync(join(checkRoot, 'run.json'), 'utf8')) as { workspace?: string }).workspace,
      checkout,
      'the ledger really records the checkout it works in',
    )
    rmSync(checkout, { recursive: true, force: true })
    assert.equal(existsSync(checkout), false)
    assert.ok(existsSync(join(checkRoot, 'run.json')), 'and the ledger really outlives it')

    const check = await worktreeCheckAt(ops, spelled, runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)

    // R6 P2-A · the same run with its BRANCH deleted too: the plugin layout keeps
    // the identical diagnosis, and the wording now names both losses (the matrix in
    // P2-A: `'gone'` × `branchExists === false`), instead of silently turning green
    // the way the gated probe used to.
    await git(ops.cwd, 'worktree', 'prune')
    await git(ops.cwd, 'branch', '-D', `guard/${runId}`)
    assert.equal(await branchExists(ops.cwd, `guard/${runId}`), false)
    const both = await worktreeCheckAt(ops, spelled, runId)
    assert.equal(both.level, 'red', JSON.stringify(both))
    assert.ok(both.detail.includes('目录已缺失'), both.detail)
    assert.ok(both.detail.includes('已不在本仓'), both.detail)
  })

  // R7 P1（preflight 侧）· `guardPreflight` 把「会话当前目录」当成了本仓。
  //
  // 真实运行中的 worktree 会话里 `header.cwd` 才是源项目，`workingDirectory.get(session)`
  // 已经指向检出（`control.start` 就是靠搬动工作目录进检出的）。台账缺 `sourceWorkspace`
  // 时（历史台账 / 手工改写），`ledgerOwnsPendingBranch` 的兜底取 `cwd` —— 而 `cwd`
  // **就是检出本身**，于是 `checkoutUsability(cwd, checkout)` 两端自比，恒等 `'ok'`：
  // 异仓软链被判成 `'own'`，preflight 给出绿灯，而 `anchor.start` 随后硬拒。
  // 判据必须是 `ownerCwd = header.cwd`：唯一从头到尾没被搬动过的源项目。
  test('⑬ 台账缺 sourceWorkspace + 会话已搬进检出：检出被换成异仓软链 → 红灯并说清「另一个仓库」',
    async () => {
      const ops = await boot({ worktrees: true })
      const run = await finalizedDshRun(ops, 'lost-owner-foreign')
      // A record written before the field existed (or damaged by hand): the frozen
      // owner is gone, so the fallback decides. It was the self-comparing directory.
      const frozen = await stripSourceWorkspace(run.runRoot)
      assert.equal(frozen, ops.cwd, 'the stripped owner was the SOURCE project')
      const meta = JSON.parse(readFileSync(join(run.runRoot, 'run.json'), 'utf8')) as {
        workspace?: string, sourceWorkspace?: string
      }
      assert.equal(meta.sourceWorkspace, undefined, 'the ledger no longer names an owner')
      assert.equal(meta.workspace, run.runCwd, 'it still names the checkout it works in')

      // Exactly the shape `control.start` leaves behind: the header keeps the source
      // project, the working directory already IS the run's own checkout.
      ops.live.cwd = run.runCwd
      assert.equal(ops.session.header.cwd, ops.cwd, 'the header still names the SOURCE project')
      // The intact shape really is startable: the retarget below is the only variable.
      const intact = await worktreeCheckOfSession(ops, run.runId)
      assert.equal(intact.level, 'green', JSON.stringify(intact))

      // A DIFFERENT repository that also owns `guard/<runId>` and `dev`: "the branch
      // exists" and "the directory exists" both stay useless as evidence.
      const foreign = await gitRepo(tempRoot('w09-owner-lost-'))
      await git(foreign, 'branch', `guard/${run.runId}`, 'dev')
      assert.notEqual(await commonDirOf(foreign), await commonDirOf(ops.cwd), 'different repositories')
      assert.equal(await branchExists(foreign, `guard/${run.runId}`), true)

      rmSync(run.runCwd, { recursive: true, force: true })
      symlinkSync(foreign, run.runCwd, 'dir')
      assert.equal(statSync(join(run.runCwd, '.git')).isDirectory(), true, 'the link target is a real checkout')

      const check = await worktreeCheckOfSession(ops, run.runId)
      assert.equal(check.level, 'red', JSON.stringify(check))
      assert.ok(check.detail.includes('另一个仓库'), check.detail)
      assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
    })

  // The fix must not turn "the owner is the source project" into "never green".
  test('⑬b 同一形状但检出没被替换 → 仍判绿', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'lost-owner-intact')
    await stripSourceWorkspace(run.runRoot)
    ops.live.cwd = run.runCwd

    const check = await worktreeCheckOfSession(ops, run.runId)
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)
  })

  // …and the OLD call shape (an explicit `cwd`, no live session) keeps its answer:
  // with nothing but a `cwd` there is no header to prefer, so that `cwd` IS the owner
  // — the one trade-off this fix takes, because a caller that names no session has
  // named its workspace and nothing else.
  test('⑬c 显式 cwd、无活会话的老调用形状：本仓检出仍按今天的行为判绿', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'lost-owner-legacy-cwd')
    // No session at all: `sessionIdOf(call)` is null, which is the historical caller.
    const check = await worktreeCheckAt(ops, ops.cwd, run.runId)
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(!check.detail.includes('已被别的运行占用'), check.detail)

    // The same legacy call still refuses a retargeted checkout: the `cwd` it named
    // is the source project, and it is not the repository the checkout belongs to.
    const foreign = await gitRepo(tempRoot('w09-owner-lost-legacy-'))
    await git(foreign, 'branch', `guard/${run.runId}`, 'dev')
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(foreign, run.runCwd, 'dir')
    const retargeted = await worktreeCheckAt(ops, ops.cwd, run.runId)
    assert.equal(retargeted.level, 'red', JSON.stringify(retargeted))
    assert.ok(retargeted.detail.includes('另一个仓库'), retargeted.detail)
  })

  // The plugin layout has the same split, and it is where the anchor change bites:
  // a plugin checkout IS `<project>/.guard/worktrees/<runId>`, so asking `<cwd>/.guard/…`
  // while `cwd` is the checkout asked the checkout for a `.guard` of its own — the
  // live run then read as somebody else's branch. Anchored on the owner it is `own`.
  test('⑬d 会话已搬进 plugin 检出：仍判绿；检出被换成异仓软链后仍报红', async () => {
    const ops = await boot({ worktrees: true })
    const { runId, checkout } = await preparePluginRun(ops, 'live-plugin-own')
    assert.equal(await branchExists(ops.cwd, `guard/${runId}`), true, 'a plugin run always has its branch')
    ops.live.cwd = checkout

    const live = await worktreeCheckOfSession(ops, runId)
    assert.equal(live.level, 'green', JSON.stringify(live))
    assert.ok(!live.detail.includes('已被别的运行占用'), live.detail)

    const foreign = await gitRepo(tempRoot('w09-live-plugin-'))
    await git(foreign, 'branch', `guard/${runId}`, 'dev')
    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(foreign, checkout, 'dir')
    const retargeted = await worktreeCheckOfSession(ops, runId)
    assert.equal(retargeted.level, 'red', JSON.stringify(retargeted))
    assert.ok(retargeted.detail.includes(`guard/${runId}`), retargeted.detail)
  })

  // N6.5h · P1-2 · `preflightWorktreeCheck` 拿**坏检出**去查分支。
  //
  // 活会话形态是 `header.cwd = ownerCwd`（源项目，从没被搬动过）+
  // `workingDirectory.get = cwd`（`control.start` 已经把会话搬进检出）。
  // 检出被换成空目录软链后，`baseRefExists(cwd, from)` 在空目录里必然失败，于是
  // 函数**抢先**报「基础分支 dev 不存在」——把真正该报的「本 run 的工作树目录已
  // 缺失」整个掩盖掉，人拿着错误的修复指引（重选基础分支）去修一棵已经不在的检出。
  // 分支事实属于**源仓**，必须问 `ownerCwd`。
  test('N6.5h 活会话 + 检出被换成空目录：红灯说「目录已缺失」而不是「基础分支」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'n65h-empty')
    ops.live.cwd = run.runCwd
    assert.equal(ops.session.header.cwd, ops.cwd, 'the header still names the SOURCE project')
    // 正例守门：同一夹具、检出正常、`worktreeFrom:'dev'` → 仍绿。下面把检出换掉
    // 是唯一的变量，否则红灯可能来自夹具本身。
    const intact = await worktreeCheckOfSession(ops, run.runId)
    assert.equal(intact.level, 'green', JSON.stringify(intact))

    const scratch = join(ops.root, 'n65h-scratch')
    mkdirSync(scratch, { recursive: true })
    assert.equal(existsSync(join(scratch, '.git')), false, 'the replacement is not a checkout at all')
    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(scratch, run.runCwd, 'dir')
    assert.equal(await branchExists(ops.cwd, 'dev'), true, 'the base branch really lives in the SOURCE repository')

    const check = await worktreeCheckOfSession(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
    assert.ok(!check.detail.includes('基础分支'), 'the base branch is not the diagnosis here: ' + check.detail)
  })

  // N6.5i · the same damage one step further: the checkout is replaced by a REAL
  // checkout of ANOTHER repository — one that has no `dev` (the ordinary freshly
  // initialized project). The old probe asked the foreign checkout for the base
  // branch, so it answered "基础分支 dev 不存在" and hid "已被替换成另一个仓库".
  test('N6.5i 活会话 + 检出被换成异仓检出（异仓没有 dev）：红灯说「另一个仓库」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'n65i-foreign')
    ops.live.cwd = run.runCwd

    const foreign = join(tempRoot('w09-n65i-'), 'repo')
    mkdirSync(foreign, { recursive: true })
    await git(foreign, 'init', '-q', '-b', 'main')
    await git(foreign, 'config', 'user.email', 'n65@test')
    await git(foreign, 'config', 'user.name', 'n65')
    await git(foreign, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(foreign, 'README.md'), 'foreign\n')
    await git(foreign, 'add', '.')
    await git(foreign, 'commit', '-qm', 'foreign base')
    assert.equal(await branchExists(foreign, 'dev'), false, 'the foreign checkout has no dev: the old probe only failed here')
    assert.equal(await branchExists(foreign, `guard/${run.runId}`), false)
    assert.notEqual(await commonDirOf(foreign), await commonDirOf(ops.cwd), 'different repositories')

    rmSync(run.runCwd, { recursive: true, force: true })
    symlinkSync(foreign, run.runCwd, 'dir')
    assert.equal(statSync(join(run.runCwd, '.git')).isDirectory(), true, 'the link target is a real checkout')

    const check = await worktreeCheckOfSession(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
    assert.ok(!check.detail.includes('基础分支'), 'the base branch is not the diagnosis here: ' + check.detail)
  })

  // N6.5j · the third lie of the same probe: the checkout is gone but the branch
  // survived in the source repository. `baseRefExists(cwd, runBranch)` asked the
  // DELETED directory, so the detail claimed「分支 … 也已不在本仓」 — the human then
  // goes looking for a branch that is right there. The branch is a fact of the
  // source repository, so it has to be asked there.
  test('N6.5j 检出被删但源仓仍保留 guard/<runId>：detail 如实说分支仍在', async () => {
    const ops = await boot({ worktrees: true })
    const run = await finalizedDshRun(ops, 'n65j-deleted')
    ops.live.cwd = run.runCwd
    rmSync(run.runCwd, { recursive: true, force: true })
    assert.equal(existsSync(run.runCwd), false, 'the checkout really is gone')
    assert.equal(
      await branchExists(ops.cwd, `guard/${run.runId}`),
      true,
      'the branch really outlives the checkout in the SOURCE repository',
    )

    const check = await worktreeCheckOfSession(ops, run.runId)
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
    assert.ok(check.detail.includes('仍在'), 'the surviving branch must be reported as surviving: ' + check.detail)
    assert.ok(
      !check.detail.includes('也已不在本仓'),
      'and the detail must not claim a branch that is still there is gone: ' + check.detail,
    )
  })
})

// ── 2. the confirmation gate ────────────────────────────────────────────────

// H5b · 对话框在 L1 上仍然展示「兼容模式 .guard/worktrees」复选框，而宿主对
// L1 + 缺服务是硬拒的：体检必须把这条承诺变成红灯，而不是一句黄色"将回落"。
describe('guard.preflight · the tier decides the worktree verdict (H5b)', () => {
  test('L1 without the native service is red, an untiered caller keeps the yellow answer', async () => {
    // No `worktrees` service: the compatibility host.
    const fixture = await mergeFixture('tierl1')
    const base = {
      op: 'guard.preflight',
      cwd: fixture.ops.cwd,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '文件存在',
      worktree: true,
    }

    const l1 = checkOf(reportOf(await fixture.ops.call({
      ...base, guardTier: 'side-eval', runId: '20261129-tier-l1',
    })), 'worktree.service')
    assert.equal(l1.level, 'red', JSON.stringify(l1))
    assert.equal(l1.detail, 'L1 规则会话需要 DSH 原生工作树服务；当前宿主不可用')
    assert.ok((l1.fix ?? '').includes('dsh-experimental-worktree'), String(l1.fix))

    // An L2 run really does fall back to `.guard/worktrees`, so yellow stays right.
    const l2 = checkOf(reportOf(await fixture.ops.call({
      ...base, guardTier: 'supervised', runId: '20261129-tier-l2',
    })), 'worktree.service')
    assert.equal(l2.level, 'yellow', JSON.stringify(l2))
    assert.ok(l2.detail.includes('.guard/worktrees'), l2.detail)

    // …and an older caller that sends no tier keeps exactly today's behaviour.
    const legacy = checkOf(reportOf(await fixture.ops.call({
      ...base, runId: '20261129-tier-none',
    })), 'worktree.service')
    assert.equal(legacy.level, 'yellow', JSON.stringify(legacy))

    // An illegal tier is a structured refusal, never a silent skip.
    const refused = failure(await fixture.ops.call({ ...base, guardTier: 'L1' }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    assert.match(refused.message, /档位|guard.?tier/i)
  })
})

describe('guard.merge.apply · the explicit confirmation (docs/23 §M4-3, docs/24 §4 row 8)', () => {
  // 红灯 C：天真实现会「缺 confirm 也照合并」。
  test('a missing confirm or an empty mergeToken is refused with badRequest and zero git writes', async () => {
    const fixture = await mergeFixture('confirm')
    const ledgerBefore = hashOf(join(fixture.runRoot, 'tasks.json'))
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')
    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    const token = String(preview.mergeToken)

    const unconfirmed = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: token,
    }))
    assert.equal(unconfirmed.code, REDLINE_ERROR.badRequest)
    assert.equal(unconfirmed.message, 'merge needs an explicit confirmation')

    const emptyToken = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      confirm: 'merge',
      mergeToken: '',
    }))
    assert.equal(emptyToken.code, REDLINE_ERROR.badRequest)

    // Zero git writes: the ledger, the target ref and the audit log are untouched.
    assert.equal(hashOf(join(fixture.runRoot, 'tasks.json')), ledgerBefore, 'tasks.json must keep its bytes')
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), devBefore, 'refs/heads/dev must not move')
    assert.equal(await git(fixture.devWorktree, 'rev-parse', 'HEAD'), devBefore, 'the dev checkout must not move')
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })

  // 矩阵第 8 行的第一项：`status='active'` 的运行必须硬拒，且原因可诊断。
  test('a run that stopped being completed between preview and apply is refused without writing', async () => {
    const fixture = await mergeFixture('notcompleted')
    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))

    // The driver reopened the run after the human opened the dialog.
    const store = new GuardStore(fixture.runRoot)
    const state = await store.readState()
    assert.ok(state !== null)
    await store.update({ ...state, status: 'active', updatedAt: Date.now() })
    const ledgerBefore = hashOf(join(fixture.runRoot, 'tasks.json'))
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')

    const refused = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    assert.equal(refused.code, REDLINE_ERROR.badRequest)
    // The reason code rides inside the message (the envelope shape is frozen), so
    // the card can still say WHY instead of a generic refusal.
    assert.ok(refused.message.includes('not-completed'), refused.message)
    assert.equal(hashOf(join(fixture.runRoot, 'tasks.json')), ledgerBefore)
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), devBefore)
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 3. ownership ────────────────────────────────────────────────────────────

describe('guard.merge.* · ownership (docs/23 §M4-1)', () => {
  test('a ledger owned by another session is refused and keeps its bytes', async () => {
    const fixture = await mergeFixture('owner')
    const store = new GuardStore(fixture.runRoot)
    const meta = await store.readMeta()
    assert.ok(meta !== null)
    await store.writeMeta({ ...meta, sessionId: 'someone-else' })
    const ledgerBefore = hashOf(join(fixture.runRoot, 'tasks.json'))
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')

    const preview = failure(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.code, REDLINE_ERROR.badRequest)

    const applied = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: 'any-token',
      confirm: 'merge',
    }))
    assert.equal(applied.code, REDLINE_ERROR.badRequest)

    assert.equal(hashOf(join(fixture.runRoot, 'tasks.json')), ledgerBefore)
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), devBefore)
    assert.deepEqual(
      eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'),
      [],
      'a foreign run is never merged',
    )
  })
})

// ── 4. illegal targets ──────────────────────────────────────────────────────

describe('guard.merge.* · illegal targets (docs/23 §5 item 4)', () => {
  test('preview diagnoses every illegal target and apply refuses with badRequest without writing', async () => {
    const fixture = await mergeFixture('targets')
    const ledgerBefore = hashOf(join(fixture.runRoot, 'tasks.json'))
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')

    for (const targetBranch of ['--force', 'guard/foo', 'nonexistent']) {
      const preview = value(await fixture.ops.call({
        op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch,
      }))
      // A preview is a DIAGNOSTIC: the refusal is a value, not an RPC failure.
      assert.equal(preview.canMerge, false, `${targetBranch}: ${JSON.stringify(preview)}`)
      assert.equal(preview.reasonCode, 'invalid-target', `${targetBranch}: ${JSON.stringify(preview)}`)

      const applied = failure(await fixture.ops.call({
        op: 'guard.merge.apply',
        sessionId: fixture.ops.sessionId,
        runId: fixture.runId,
        targetBranch,
        mergeToken: 'stale-token',
        confirm: 'merge',
      }))
      assert.equal(applied.code, REDLINE_ERROR.badRequest, `${targetBranch}: ${JSON.stringify(applied)}`)
    }

    assert.equal(hashOf(join(fixture.runRoot, 'tasks.json')), ledgerBefore)
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), devBefore)
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 4b. the run checkout must still BE this repository ──────────────────────

// R6 P2-B · `mergeRunTargetOf` 只判「目录还在」（`isDirectoryPath` → `stat`，**跟随
// 软链**）。完工后若有人把检出软链改指到**恰好也有同名 `guard/<runId>` 和目标分支**
// 的异仓，合并预览/应用就会落到异仓：`docs/23` §M4 的「只合并本 run 的检出」失守，
// 而 `docs/23` §M4-1 的归属校验只看台账，看不见检出已经被换掉。
describe('guard.merge.* · the run checkout must still belong to this repository (P2-B)', () => {
  test('a run checkout retargeted at another repository refuses preview and apply with zero git writes',
    async () => {
      const fixture = await mergeFixture('foreign-checkout')
      const foreign = await gitRepo(tempRoot('w09-merge-foreign-'))
      // The foreign repository really carries the same branch name AND the merge
      // target, so neither "the branch exists" nor "the directory exists" decides.
      await git(foreign, 'branch', `guard/${fixture.runId}`)
      assert.notEqual(await git(foreign, 'branch', '--list', `guard/${fixture.runId}`), '')
      assert.notEqual(await git(foreign, 'branch', '--list', 'dev'), '')
      assert.notEqual(
        await commonDirOf(foreign),
        await commonDirOf(fixture.ops.cwd),
        'the link target really is a DIFFERENT repository',
      )
      const foreignDevBefore = await git(foreign, 'rev-parse', 'dev')

      // Somebody retargets the run's checkout at that repository.
      rmSync(fixture.runCwd, { recursive: true, force: true })
      symlinkSync(foreign, fixture.runCwd, 'dir')
      assert.equal(statSync(fixture.runCwd).isDirectory(), true, 'stat follows the link: the old check read "alive"')

      const { preview, applied, writes } = await withGitRecorder(fixture.ops.root, async recorded => {
        const preview = failure(await fixture.ops.call({
          op: 'guard.merge.preview',
          sessionId: fixture.ops.sessionId,
          runId: fixture.runId,
          targetBranch: 'dev',
        }))
        const applied = failure(await fixture.ops.call({
          op: 'guard.merge.apply',
          sessionId: fixture.ops.sessionId,
          runId: fixture.runId,
          targetBranch: 'dev',
          mergeToken: 'stale-token',
          confirm: 'merge',
        }))
        return { preview, applied, writes: writesOf(await recorded()) }
      })

      const message = 'the run worktree belongs to another repository; nothing can be merged'
      assert.equal(preview.code, REDLINE_ERROR.badRequest)
      assert.equal(preview.message, message)
      assert.equal(applied.code, REDLINE_ERROR.badRequest)
      assert.equal(applied.message, message)
      // The refusal is decided BEFORE the first write of the merge engine.
      console.log('[R6 P2-B] git write calls on the refusal path:', JSON.stringify(writes))
      assert.deepEqual(writes, [], `the refusal must not write:\n${writes.join('\n')}`)
      assert.equal(await git(foreign, 'rev-parse', 'dev'), foreignDevBefore, 'the foreign target must not move')
      assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
    })
})

// ── 4c. the owner is the SOURCE project, not the session's current directory ─

// R7 P1 · `mergeRunTargetOf` 把「本仓」取成了**会话当前目录**。真实运行中的 worktree
// 会话里 `header.cwd` 才是源项目，`workingDirectory.get(session)` 已经指向检出
// （`control.start` 就是靠搬动工作目录进检出的），于是 `sourceCwd === runCwd`：
// `checkoutUsability(ownerCwd, runCwd)` 两端自比，恒等 `'ok'`。plugin 模式（以及
// 没有 `sourceWorkspace` 的 DSH 兜底分支）因此把异仓当成「本仓」，合并会在异仓里
// 预览并落地。判据必须是 `headerCwd`：那是唯一一直没被搬动过的源项目。
describe('guard.merge.* · a live plugin run is owned by its SOURCE project (R7 P1)', () => {
  test('a session already moved into the run checkout refuses a checkout retargeted at another repository',
    async () => {
      const fixture = await pluginMergeFixture('live-foreign')
      const ops = fixture.ops
      // Exactly the shape `control.start` leaves behind: the header keeps the
      // source project, the working directory is the run's own checkout.
      assert.equal(ops.session.header.cwd, ops.cwd, 'the header still names the SOURCE project')
      ops.live.cwd = fixture.runCwd
      assert.equal(statSync(fixture.runCwd).isDirectory(), true)

      const foreign = await gitRepo(tempRoot('w09-live-foreign-'))
      // The foreign repository carries the same branch name AND the same target,
      // and its run branch is ahead of `dev`, so a merge there would really move
      // refs — "the branch exists" and "the directory exists" both stay useless.
      await git(foreign, 'checkout', '-q', '-b', `guard/${fixture.runId}`, 'dev')
      writeFileSync(join(foreign, 'foreign.txt'), 'foreign\n')
      await git(foreign, 'add', '.')
      await git(foreign, 'commit', '-qm', 'foreign feature')
      await git(foreign, 'checkout', '-q', 'main')
      assert.notEqual(
        await commonDirOf(foreign),
        await commonDirOf(ops.cwd),
        'the link target really is a DIFFERENT repository',
      )
      assert.notEqual(await git(foreign, 'branch', '--list', `guard/${fixture.runId}`), '')
      assert.notEqual(await git(foreign, 'branch', '--list', 'dev'), '')
      assert.notEqual(await git(foreign, 'rev-list', '--count', `dev..guard/${fixture.runId}`), '0')
      const foreignDevBefore = await git(foreign, 'rev-parse', 'dev')

      // Somebody retargets the run's checkout at that repository.
      rmSync(fixture.runCwd, { recursive: true, force: true })
      symlinkSync(foreign, fixture.runCwd, 'dir')
      assert.equal(statSync(fixture.runCwd).isDirectory(), true, 'stat follows the link: a plain stat check still says "alive"')

      const { preview, applied, writes } = await withGitRecorder(ops.root, async recorded => {
        const preview = failure(await ops.call({
          op: 'guard.merge.preview', sessionId: ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
        }))
        const applied = failure(await ops.call({
          op: 'guard.merge.apply',
          sessionId: ops.sessionId,
          runId: fixture.runId,
          targetBranch: 'dev',
          mergeToken: 'stale-token',
          confirm: 'merge',
        }))
        return { preview, applied, writes: writesOf(await recorded()) }
      })

      const message = 'the run worktree belongs to another repository; nothing can be merged'
      assert.equal(preview.code, REDLINE_ERROR.badRequest)
      assert.equal(preview.message, message)
      assert.equal(applied.code, REDLINE_ERROR.badRequest)
      assert.equal(applied.message, message)
      // Decided BEFORE the first write of the merge engine.
      console.log('[R7 P1] git write calls on the refusal path:', JSON.stringify(writes))
      assert.deepEqual(writes, [], `the refusal must not write:\n${writes.join('\n')}`)
      assert.equal(await git(foreign, 'rev-parse', 'dev'), foreignDevBefore, 'the foreign target must not move')
      assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
    })

  // The fix must not turn "the owner is the source project" into "a live run can
  // never merge": the same live shape still merges when the checkout is really
  // this repository.
  test('the same live plugin run still previews and applies when the checkout IS this repository', async () => {
    const fixture = await pluginMergeFixture('live-same')
    fixture.ops.live.cwd = fixture.runCwd

    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'ready', JSON.stringify(preview))

    const applied = value(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    const mergeSha = await git(fixture.ops.cwd, 'rev-parse', 'dev')
    assert.equal(applied.mergeSha, mergeSha, 'the source project is the repository that moves')
    assert.equal(await git(fixture.devWorktree, 'rev-parse', 'HEAD'), mergeSha)
    assert.equal(
      eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged').length,
      1,
      'the merge is audited in the run ledger',
    )
  })

  // The other half of the same line: a DSH ledger that lost `sourceWorkspace`
  // (a record written by a build before the field existed, or a damaged one) has
  // no frozen owner either — and it used to fall back to the same self-comparing
  // directory.
  test('a DSH run whose ledger lost sourceWorkspace is anchored to the header as well', async () => {
    const fixture = await mergeFixture('dsh-nosource')
    const store = new GuardStore(fixture.runRoot)
    const meta = await store.readMeta()
    assert.ok(meta !== null)
    assert.equal(meta.sourceWorkspace, fixture.ops.cwd, 'finalize froze the source project')
    const stripped: Record<string, unknown> = { ...meta }
    delete stripped.sourceWorkspace
    await store.writeMeta(stripped as unknown as typeof meta)
    fixture.ops.live.cwd = fixture.runCwd

    const foreign = await gitRepo(tempRoot('w09-live-foreign-dsh-'))
    await git(foreign, 'checkout', '-q', '-b', `guard/${fixture.runId}`, 'dev')
    writeFileSync(join(foreign, 'foreign.txt'), 'foreign\n')
    await git(foreign, 'add', '.')
    await git(foreign, 'commit', '-qm', 'foreign feature')
    await git(foreign, 'checkout', '-q', 'main')
    const foreignDevBefore = await git(foreign, 'rev-parse', 'dev')
    rmSync(fixture.runCwd, { recursive: true, force: true })
    symlinkSync(foreign, fixture.runCwd, 'dir')

    const preview = failure(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.code, REDLINE_ERROR.badRequest)
    assert.equal(preview.message, 'the run worktree belongs to another repository; nothing can be merged')
    assert.equal(await git(foreign, 'rev-parse', 'dev'), foreignDevBefore, 'the foreign target must not move')
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 5. preview and preflight are read-only ──────────────────────────────────

describe('guard.merge.preview + guard.preflight · zero writes (docs/23 §M3-2)', () => {
  test('the ledger tree, git status and refs/heads/dev are identical before and after', async () => {
    const fixture = await mergeFixture('readonly')
    const ledgerBefore = treeOf(fixture.runRoot)
    const statusBefore = await git(fixture.ops.cwd, 'status', '--porcelain')
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')

    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))

    const report = reportOf(await fixture.ops.call({
      op: 'guard.preflight',
      cwd: fixture.ops.cwd,
      worktree: true,
      worktreeFrom: 'dev',
      runId: '20261129-readonly-fresh',
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '文件存在',
    }))
    checkOf(report, 'worktree.service')

    // Read the ledger twice: a snapshot taken before the comparison would hide a
    // write that happened between the two ops.
    const after = treeOf(fixture.runRoot)
    const statusAfter = await git(fixture.ops.cwd, 'status', '--porcelain')
    const devAfter = await git(fixture.ops.cwd, 'rev-parse', 'dev')
    // Printed on purpose (this repo's evidence style): the hand-off quotes these
    // lines, and re-running the file reproduces the same hashes.
    console.log('[W09 readonly] ledger before:', filesOnly(ledgerBefore).join(' | '))
    console.log('[W09 readonly] ledger after: ', filesOnly(after).join(' | '))
    console.log('[W09 readonly] status:', JSON.stringify(statusAfter), 'refs/heads/dev:', devBefore, '->', devAfter)

    assert.deepEqual(after, ledgerBefore, 'the ledger tree must be byte-identical')
    assert.equal(statusAfter, statusBefore, 'the checkout must stay clean')
    assert.equal(devAfter, devBefore, 'refs/heads/dev must not move')
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 6. the real merge ───────────────────────────────────────────────────────

describe('guard.merge.apply · one local --no-ff merge (docs/23 §M4-3)', () => {
  test('a clean completed run previews ready, then applies one merge into dev', async () => {
    const fixture = await mergeFixture('ready')
    const devBefore = await git(fixture.ops.cwd, 'rev-parse', 'dev')
    const mainBefore = await git(fixture.ops.cwd, 'rev-parse', 'main')
    const sourceHead = await git(fixture.runCwd, 'rev-parse', 'HEAD')

    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    assert.equal(preview.reasonCode, 'ready')
    assert.equal(preview.sourceBranch, fixture.sourceBranch)
    assert.equal(preview.sourceHeadSha, sourceHead)
    assert.equal(preview.targetHeadSha, devBefore)
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.targetWorktreePath, await realpath(fixture.devWorktree))
    assert.notEqual(String(preview.mergeToken), '')
    assert.ok(String(preview.commandPreview).includes('merge --no-ff'), String(preview.commandPreview))
    assert.deepEqual(preview.conflictFiles, [])

    const applied = value(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    const mergeSha = String(applied.mergeSha)
    assert.match(mergeSha, /^[0-9a-f]{40}$/)
    assert.equal(applied.sourceBranch, fixture.sourceBranch)
    assert.equal(applied.targetBranch, 'dev')

    // The merge really happened, in the checkout that had `dev`, and nowhere else.
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), mergeSha)
    assert.equal(await git(fixture.devWorktree, 'rev-parse', 'HEAD'), mergeSha)
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'main'), mainBefore, 'only the confirmed target moves')
    assert.equal(await git(fixture.ops.cwd, 'status', '--porcelain'), '', 'the source checkout stays clean')
    assert.deepEqual(await git(fixture.ops.cwd, 'tag', '--list'), '', 'no tag is ever created')
    assert.equal(await git(fixture.ops.cwd, 'for-each-ref', '--format=%(refname)', 'refs/remotes/'), '', 'nothing is pushed')

    // tasks.json is the source of truth; state.jsonl is the append-only audit.
    const state = readStateFile(fixture.runRoot)
    assert.equal(state.merged?.mergeSha, mergeSha)
    assert.equal(state.merged?.to, 'dev')
    assert.equal(state.merged?.from, fixture.sourceBranch)
    const merged = eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged')
    assert.equal(merged.length, 1)
    assert.equal(merged[0]?.type === 'run.merged' ? merged[0].mergeSha : '', mergeSha)
    const text = readFileSync(join(fixture.runRoot, 'state.jsonl'), 'utf8').trimEnd().split('\n')
    assert.equal(JSON.parse(text[text.length - 1] ?? '{}').type, 'run.merged')
  })
})

// ── 7. a stale token ────────────────────────────────────────────────────────

describe('guard.merge.apply · the token is a CAS (docs/23 §M4-3)', () => {
  test('a token from a stale preview is refused with redline/conflict and writes nothing', async () => {
    const fixture = await mergeFixture('stale')
    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    // The human opened the dialog, then somebody else committed on `dev`.
    writeFileSync(join(fixture.devWorktree, 'outside.txt'), 'outside\n')
    await git(fixture.devWorktree, 'add', '.')
    await git(fixture.devWorktree, 'commit', '-qm', 'outside commit')
    const movedDev = await git(fixture.ops.cwd, 'rev-parse', 'dev')
    const ledgerBefore = hashOf(join(fixture.runRoot, 'tasks.json'))

    const stale = failure(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    // The literal wire code is pinned on purpose: the constant alone would let a
    // missing entry answer `undefined` and still compare equal to itself.
    assert.equal(stale.code, 'redline/conflict')
    assert.equal(await git(fixture.ops.cwd, 'rev-parse', 'dev'), movedDev)
    assert.equal(hashOf(join(fixture.runRoot, 'tasks.json')), ledgerBefore)
    assert.deepEqual(eventsOf(fixture.runRoot).filter(event => event.type === 'run.merged'), [])
  })
})

// ── 8. guard.repo ───────────────────────────────────────────────────────────

describe('guard.repo · the read-only facts the dialog needs (docs/23 §M3-1)', () => {
  test('answers worktreeServiceAvailable, localBranches and only real mergeTargets', async () => {
    const fixture = await mergeFixture('repo')
    const plain = value(await fixture.ops.call({ op: 'guard.repo', sessionId: fixture.ops.sessionId }))
    assert.equal(plain.isGit, true)
    assert.equal(plain.worktreeServiceAvailable, false, 'no worktrees service composed in this boot')

    const branches = (plain.localBranches as string[] | undefined) ?? []
    assert.ok(branches.includes('dev'), JSON.stringify(branches))
    assert.ok(branches.includes('main'), JSON.stringify(branches))
    // Every name offered must really exist, or the picker offers a broken choice.
    const real = (await git(fixture.ops.cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).split('\n')
    for (const name of branches) assert.ok(real.includes(name), `${name} is not a real local branch`)

    const targets = (plain.mergeTargets as { readonly branch: string, readonly checkedOutAt?: string }[] | undefined) ?? []
    assert.deepEqual(targets.map(entry => entry.branch), ['dev', 'main'])
    for (const entry of targets) {
      assert.notEqual(
        await git(fixture.ops.cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`),
        '',
        `${entry.branch} must really exist`,
      )
    }
    const dev = targets.find(entry => entry.branch === 'dev')
    assert.equal(dev?.checkedOutAt, await realpath(fixture.devWorktree))

    // The same probe with the host service composed must say so.
    const served = await mergeFixture('repo-service', { worktrees: true })
    const withService = value(await served.ops.call({ op: 'guard.repo', sessionId: served.ops.sessionId }))
    assert.equal(withService.worktreeServiceAvailable, true)
  })
})

// ── 8b. guard.repo 的「项目」是源项目，不是运行时检出 ───────────────────────
//
// 同一处的镜像问题（`docs/23` §M3-1）。`guard.repo` 是**创建/迁移对话框**的事实源：
// 它回答的是「这个项目能不能开工作树、基于哪个本地分支」。旧实现拿
// `effectiveCwdOf(...)` 的 `cwd` 去 `repoFacts`，而活会话的 `cwd` 已经是检出目录；
// 检出被外部删掉、或被换成一个**异仓**软链之后，对话框就开始把异仓的分支清单当成
// 源项目的事实展示，人据此选一个只存在于异仓的「基础分支」，`guard.prepare` 直到
// 在源仓里建树那一刻才发现分支不存在。检出的存活状态由 `guard.supervisor` 的
// `worktreeMissing` 表达，`guard.repo` 只需要把「运行目录已不可用」这个只读事实
// 透出来（`runCheckoutMissing`），不需要也不应该替它下结论。
describe('guard.repo · 事实属于源项目，不属于运行时检出（N6.8）', () => {
  /**
   * A REAL checkout of ANOTHER repository, with only its own branches.
   *
   * `trunk` instead of `main` on purpose: then every source-project fact
   * (`dev`, `main`) is absent here, so an answer read from this directory is
   * distinguishable by content, not only by count.
   */
  async function alienRepo(): Promise<string> {
    const foreign = join(tempRoot('w09-n68-alien-'), 'repo')
    mkdirSync(foreign, { recursive: true })
    await git(foreign, 'init', '-q', '-b', 'trunk')
    await git(foreign, 'config', 'user.email', 'n68@test')
    await git(foreign, 'config', 'user.name', 'n68')
    await git(foreign, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(foreign, 'README.md'), 'alien\n')
    await git(foreign, 'add', '.')
    await git(foreign, 'commit', '-qm', 'alien base')
    await git(foreign, 'branch', 'feature-x')
    return foreign
  }

  test('N6.8a 活会话检出被换成异仓：guard.repo 报源项目的分支，并标记 runCheckoutMissing', async () => {
    const ops = await boot()
    const checkout = join(ops.root, 'run-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', checkout, 'dev')
    ops.live.cwd = checkout
    assert.equal(ops.session.header.cwd, ops.cwd, 'the header still names the SOURCE project')

    const foreign = await alienRepo()
    assert.equal(await branchExists(foreign, 'feature-x'), true, 'the alien branch really exists')
    assert.equal(await branchExists(foreign, 'dev'), false, 'the alien repository has no dev')
    assert.equal(await branchExists(ops.cwd, 'feature-x'), false, 'and the source project has no feature-x')
    assert.notEqual(await commonDirOf(foreign), await commonDirOf(ops.cwd), 'these are two different repositories')

    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(foreign, checkout, 'dir')
    assert.equal(statSync(join(checkout, '.git')).isDirectory(), true, 'the link target is a real checkout')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.isGit, true, 'the SOURCE project is a repository')
    // The source project has `main` checked out and the alien one `trunk`: the
    // answer must be the source project's HEAD, never the directory we run in.
    assert.equal(facts.branch, 'main', 'the branch is the SOURCE project’s HEAD')
    const branches = (facts.localBranches as string[] | undefined) ?? []
    assert.ok(branches.includes('dev'), JSON.stringify(branches))
    assert.ok(branches.includes('main'), JSON.stringify(branches))
    assert.ok(
      !branches.includes('feature-x'),
      'an alien branch must never reach the base picker: ' + JSON.stringify(branches),
    )
    const targets = (facts.mergeTargets as { readonly branch: string }[] | undefined) ?? []
    assert.deepEqual(targets.map(entry => entry.branch), ['dev', 'main'], 'the merge targets are the source project’s too')
    // …and the runtime damage is still reportable, as a fact rather than a verdict.
    assert.equal(facts.runCheckoutMissing, true)
  })

  test('N6.8b 检出正常时 runCheckoutMissing 不出现', async () => {
    const ops = await boot()
    const checkout = join(ops.root, 'run-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', checkout, 'dev')
    ops.live.cwd = checkout
    assert.equal(await commonDirOf(checkout), await commonDirOf(ops.cwd), 'the checkout belongs to the source project')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(
      Object.hasOwn(facts, 'runCheckoutMissing'),
      false,
      'a healthy checkout must not carry a damage flag: ' + JSON.stringify(facts),
    )
    // The checkout has `dev` checked out, the source project `main` — the answer
    // is still the project's HEAD, which is what the dialog words its checkbox on.
    assert.equal(facts.branch, 'main', 'a healthy checkout still answers the SOURCE project')
    const branches = (facts.localBranches as string[] | undefined) ?? []
    assert.ok(branches.includes('dev'), JSON.stringify(branches))
    assert.ok(branches.includes('main'), JSON.stringify(branches))
    const targets = (facts.mergeTargets as { readonly branch: string, readonly checkedOutAt?: string }[] | undefined) ?? []
    assert.deepEqual(targets.map(entry => entry.branch), ['dev', 'main'])
    // `dev` is checked out in the checkout: that path is a genuine merge-target fact.
    assert.equal(targets.find(entry => entry.branch === 'dev')?.checkedOutAt, await realpath(checkout))
  })

  test('N6.8c 普通会话（header === 当前目录）行为逐字不变', async () => {
    const ops = await boot()
    assert.equal(ops.live.cwd, undefined, 'no working-directory answer: the header IS the current directory')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    // The key set is the historical one plus T2's fail-closed dirty scan — and
    // nothing else. `dirty`/`dirtyFiles` are the admission facts `guard.prepare`
    // now refuses on, so they belong to this contract too.
    assert.deepEqual(
      Object.keys(facts).sort(),
      ['branch', 'defaultBranch', 'dirty', 'dirtyFiles', 'isGit', 'localBranches', 'mergeTargets', 'worktreeServiceAvailable'],
      JSON.stringify(facts),
    )
    assert.equal(facts.isGit, true)
    assert.equal(facts.branch, 'main')
    assert.equal(facts.defaultBranch, 'main')
    assert.equal(facts.worktreeServiceAvailable, false, 'no worktrees service composed in this boot')
    assert.equal(facts.dirty, false, 'a fixture checkout with nothing uncommitted is reported clean')
    assert.deepEqual(facts.dirtyFiles, [], 'and the dirty list is an exact empty list, never undefined')
    assert.equal(Object.hasOwn(facts, 'runCheckoutMissing'), false)
    const branches = (facts.localBranches as string[] | undefined) ?? []
    assert.deepEqual(branches, ['main', 'dev'], 'the pinned order is unchanged')
    const targets = (facts.mergeTargets as { readonly branch: string }[] | undefined) ?? []
    assert.deepEqual(targets.map(entry => entry.branch), ['dev', 'main'])
  })
  // ── N6.8d–g · 只有「真的换了一个不可用的检出」才算缺失 ───────────────────
  //
  // `runCheckoutMissing` 曾经是 `cwd !== headerCwd && checkoutUsability(...) !== 'ok'`。
  // 两个方向都会误报：① 活会话停在**源仓的子目录**（`/repo/src` 自己没有 `.git`）；
  // ② 非 git 项目在 macOS 上 `/var` 与 `/private/var` 是同一目录的两种拼写。
  // 误报的代价不是文案不精确：对话框据它把「在独立 worktree 中运行」说成修复动作，
  // 而人真正该做的是换目录。判定的顺序因此是：先比较**两端 realpath**（同一目录就不是
  // moved），再看源项目是不是一个仓（不是就没有检出可言），最后才比 git common dir。

  test('N6.8d 会话在源仓子目录：不报 runCheckoutMissing', async () => {
    const ops = await boot()
    const sub = join(ops.cwd, 'src')
    assert.equal(statSync(sub).isDirectory(), true, 'the fixture really has a subdirectory')
    ops.live.cwd = sub
    assert.notEqual(sub, ops.session.header.cwd, 'the two directories differ literally')
    assert.equal(existsSync(join(sub, '.git')), false, 'and the subdirectory has no `.git` of its own')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(
      Object.hasOwn(facts, 'runCheckoutMissing'),
      false,
      'a subdirectory of the SOURCE project is not a broken checkout: ' + JSON.stringify(facts),
    )
    assert.equal(facts.isGit, true, 'the project is still a repository')
    assert.equal(facts.branch, 'main')
  })

  test('N6.8e 非 git 项目 + 两种拼写：不报', async () => {
    const ops = await boot({ plain: true })
    assert.equal(ops.session.header.cwd, ops.cwd, 'the header names the project')
    const real = realpathSync(ops.cwd)
    assert.notEqual(real, ops.cwd, 'the fixture reaches one directory through two spellings')
    ops.live.cwd = real

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.isGit, false, 'the project is not a repository at all')
    assert.equal(
      Object.hasOwn(facts, 'runCheckoutMissing'),
      false,
      'a project that never had a checkout cannot have lost one: ' + JSON.stringify(facts),
    )
  })

  test('N6.8f 检出被删：仍报 true', async () => {
    const ops = await boot()
    const checkout = join(ops.root, 'run-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', checkout, 'dev')
    ops.live.cwd = checkout
    rmSync(checkout, { recursive: true, force: true })
    assert.equal(existsSync(checkout), false, 'the checkout is really gone')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.runCheckoutMissing, true, 'a deleted checkout is a missing one: ' + JSON.stringify(facts))
    assert.equal(facts.isGit, true, 'and the project itself is still a repository')
    assert.equal(facts.branch, 'main')
  })

  test('N6.8g 检出换成异仓：仍报 true', async () => {
    const ops = await boot()
    const checkout = join(ops.root, 'run-checkout')
    await git(ops.cwd, 'worktree', 'add', '-q', checkout, 'dev')
    ops.live.cwd = checkout
    const foreign = await alienRepo()
    assert.notEqual(await commonDirOf(foreign), await commonDirOf(ops.cwd), 'the replacement is another repository')

    rmSync(checkout, { recursive: true, force: true })
    symlinkSync(foreign, checkout, 'dir')
    assert.equal(statSync(join(checkout, '.git')).isDirectory(), true, 'the link target is a real checkout')

    const facts = value(await ops.call({ op: 'guard.repo', sessionId: ops.sessionId }))
    assert.equal(facts.runCheckoutMissing, true, 'another repository is not this run’s checkout: ' + JSON.stringify(facts))
  })
})

// ── 9. guard.cleanup · idempotency and cold start ───────────────────────────

describe('guard.cleanup · idempotency and cold start (docs/26 §二十二 Q10 / R8-P0-1)', () => {
  /** One merged run: preview + confirmed apply into `dev`. */
  async function mergedRun(label: string): Promise<MergeFixture> {
    const fixture = await mergeFixture(label)
    const preview = value(await fixture.ops.call({
      op: 'guard.merge.preview', sessionId: fixture.ops.sessionId, runId: fixture.runId, targetBranch: 'dev',
    }))
    assert.equal(preview.canMerge, true, JSON.stringify(preview))
    const applied = value(await fixture.ops.call({
      op: 'guard.merge.apply',
      sessionId: fixture.ops.sessionId,
      runId: fixture.runId,
      targetBranch: 'dev',
      mergeToken: preview.mergeToken,
      confirm: 'merge',
    }))
    assert.match(String(applied.mergeSha), /^[0-9a-f]{40}$/)
    // 真实督导运行在 attach 时把会话 id 写进 run.json；清理的归属校验读的就是它。
    const store = new GuardStore(fixture.runRoot)
    const meta = await store.readMeta()
    assert.ok(meta !== null, 'the prepared run record is readable')
    await store.writeMeta({ ...meta, sessionId: fixture.ops.sessionId })
    return fixture
  }

  test('cleaning twice answers alreadyClean with the same record after the checkout is deleted', async () => {
    const fixture = await mergedRun('cleanup-twice')
    const first = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(first.alreadyClean, false)
    const cleaned = first.cleaned as Record<string, unknown>
    assert.equal(cleaned.worktreeRemoved, true)
    assert.equal(existsSync(fixture.runCwd), false, 'the checkout really is gone')
    assert.equal(existsSync(join(fixture.runRoot, 'tasks.json')), true, 'the ledger stays')

    const second = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(second.alreadyClean, true)
    assert.equal(second.runId, fixture.runId)
    assert.deepEqual(second.cleaned, cleaned, 'the recorded cleanup is returned unchanged')
  })

  test('after a restart with no live agent an already-cleaned run still answers alreadyClean', async () => {
    const fixture = await mergedRun('cleanup-cold')
    const first = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(first.alreadyClean, false)
    const cleaned = first.cleaned as Record<string, unknown>

    // 重启后：没有 live agent，检出也已经在第一次清理时删除。
    simulateRestart(fixture.ops)
    assert.equal(existsSync(fixture.runCwd), false)

    const second = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(second.alreadyClean, true)
    assert.equal(second.runId, fixture.runId)
    assert.deepEqual(second.cleaned, cleaned)
  })

  test('another session cannot read an already-cleaned run without a live agent', async () => {
    const fixture = await mergedRun('cleanup-owner')
    value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    simulateRestart(fixture.ops)
    const other = await fixture.ops.call({
      op: 'guard.cleanup', sessionId: 'session-other', runId: fixture.runId,
    })
    assert.equal(other.ok, false, 'ownership is still enforced on the cold-start path')
  })

  test('a dirty run refuses without force and discards only when force=true', async () => {
    const fixture = await mergedRun('cleanup-force')
    writeFileSync(join(fixture.runCwd, 'dirty.txt'), 'uncommitted\n')
    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(refused.message.includes('dirty.txt'), refused.message)
    assert.ok(refused.message.includes('dirty'), refused.message)
    assert.equal(existsSync(fixture.runCwd), true, 'refusal deletes nothing')
    assert.equal(existsSync(join(fixture.runCwd, 'dirty.txt')), true)

    const forced = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId, force: true,
    }))
    assert.equal(forced.alreadyClean, false)
    assert.equal(existsSync(fixture.runCwd), false, 'force=true discards the dirty checkout')
  })

  test('a failed git status refuses the cleanup, reports git stderr and deletes nothing', async () => {
    const fixture = await mergedRun('cleanup-status')
    const index = resolve(fixture.runCwd, await git(fixture.runCwd, 'rev-parse', '--git-path', 'index'))
    writeFileSync(index, 'corrupt index')
    const gitStatus = spawnSync('git', ['status', '--porcelain=v1', '-z'], { cwd: fixture.runCwd, encoding: 'utf8' })
    assert.notEqual(gitStatus.status, 0, 'the fixture really makes git status fail')
    const stderr = (gitStatus.stderr ?? '').trim()
    assert.notEqual(stderr, '', 'git reports why it failed')

    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId, force: true,
    }))
    assert.ok(refused.message.includes('status-failed'), refused.message)
    assert.ok(refused.message.includes(stderr), refused.message)
    assert.equal(existsSync(fixture.runCwd), true, 'status failure deletes nothing even with force')
    assert.equal(readStateFile(fixture.runRoot).cleaned, undefined)
    const branch = await git(fixture.ops.cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`)
    assert.match(branch, /^[0-9a-f]{40}$/)
  })

  /** 把一条已合并运行的台账搬到工作区布局，模拟重启后插件数据里没有副本。 */
  function relocateLedger(fixture: MergeFixture, mode: 'workspace-ignored' | 'legacy-docs'): string {
    const targetRoot = mode === 'workspace-ignored'
      ? join(fixture.ops.cwd, '.guard', 'runs', fixture.runId)
      : join(fixture.ops.cwd, 'docs', 'guard', fixture.runId)
    mkdirSync(dirname(targetRoot), { recursive: true })
    cpSync(fixture.runRoot, targetRoot, { recursive: true })
    const meta = JSON.parse(readFileSync(join(targetRoot, 'run.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(targetRoot, 'run.json'), JSON.stringify({ ...meta, storageMode: mode }, null, 2))
    rmSync(fixture.runRoot, { recursive: true, force: true })
    return targetRoot
  }

  /** 模拟「清理意图已落盘、检出已删除、cleaned 还没写」的中断残态。 */
  async function persistCleanupIntent(
    fixture: MergeFixture,
    options: { readonly removeCheckout?: boolean } = {},
  ): Promise<void> {
    const store = new GuardStore(fixture.runRoot)
    const state = await store.readState()
    assert.ok(state !== null, 'the ledger is readable')
    assert.ok(state.merged !== undefined, 'the fixture is merged')
    const intent: CleanupIntent = {
      version: 1,
      runId: fixture.runId,
      worktreePath: fixture.runCwd,
      branch: fixture.sourceBranch,
      fromSha: state.merged.fromSha,
      to: state.merged.to,
      startedAt: Date.now(),
      tags: [`guard/${fixture.runId}/T1`],
    }
    await store.update({ ...state, cleanup: intent })
    if (options.removeCheckout !== false) {
      rmSync(fixture.runCwd, { recursive: true, force: true })
      assert.equal(existsSync(fixture.runCwd), false)
    }
  }

  test('a persisted cleanup intent lets a retry finish after the checkout is already gone', async () => {
    const fixture = await mergedRun('cleanup-intent')
    // 让源仓 HEAD（main）也包含这次合并，`git branch -d` 才会真的删分支（Q7 的安全删除）。
    await git(fixture.ops.cwd, 'merge', '--ff-only', 'dev')
    await git(fixture.ops.cwd, 'tag', `guard/${fixture.runId}/T1`, fixture.sourceBranch)
    await persistCleanupIntent(fixture)

    const retried = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(retried.alreadyClean, false)
    const cleaned = retried.cleaned as Record<string, unknown>
    assert.equal(cleaned.worktreeRemoved, true)
    assert.equal(cleaned.branchDeleted, true)
    assert.deepEqual(cleaned.deletedTags, [`guard/${fixture.runId}/T1`])
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.notEqual(branch.status, 0, 'the branch is deleted')
    const tag = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/guard/${fixture.runId}/T1`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.notEqual(tag.status, 0, 'the tag is deleted')
    const saved = readStateFile(fixture.runRoot) as GuardState & { cleanup?: unknown }
    assert.equal(saved.cleaned?.worktreeRemoved, true)
    assert.equal(saved.cleanup, undefined, 'the intent is cleared once cleaned is recorded')
  })

  test('another session cannot continue a cleanup from a persisted intent', async () => {
    const fixture = await mergedRun('cleanup-intent-other')
    await git(fixture.ops.cwd, 'tag', `guard/${fixture.runId}/T1`, fixture.sourceBranch)
    await persistCleanupIntent(fixture)
    const other = await fixture.ops.call({
      op: 'guard.cleanup', sessionId: 'session-other', runId: fixture.runId,
    })
    assert.equal(other.ok, false, 'ownership is still enforced for intent continuation')
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(branch.status, 0, 'the branch survives')
    const tag = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/guard/${fixture.runId}/T1`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(tag.status, 0, 'the tag survives')
    assert.equal(readStateFile(fixture.runRoot).cleaned, undefined)
  })

  test('a persisted intent cannot clean an unmerged run', async () => {
    const fixture = await mergeFixture('cleanup-intent-unmerged')
    const store = new GuardStore(fixture.runRoot)
    const meta = await store.readMeta()
    assert.ok(meta !== null)
    await store.writeMeta({ ...meta, sessionId: fixture.ops.sessionId })
    const state = await store.readState()
    assert.ok(state !== null)
    await store.update({
      ...state,
      cleanup: {
        version: 1,
        runId: fixture.runId,
        worktreePath: fixture.runCwd,
        branch: fixture.sourceBranch,
        fromSha: 'a'.repeat(40),
        to: 'dev',
        startedAt: 1,
        tags: [],
      },
    } as GuardState)
    rmSync(fixture.runCwd, { recursive: true, force: true })
    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(refused.message.includes('not-merged'), refused.message)
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(branch.status, 0, 'the branch survives an unmerged run')
  })

  for (const mode of ['workspace-ignored', 'legacy-docs'] as const) {
    test(`after a restart an already-cleaned run in the ${mode} layout still answers alreadyClean`, async () => {
      const fixture = await mergedRun(`cleanup-cold-${mode}`)
      const first = value(await fixture.ops.call({
        op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
      }))
      assert.equal(first.alreadyClean, false)
      const cleaned = first.cleaned as Record<string, unknown>
      relocateLedger(fixture, mode)
      simulateRestart(fixture.ops)

      const second = value(await fixture.ops.call({
        op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
      }))
      assert.equal(second.alreadyClean, true)
      assert.equal(second.runId, fixture.runId)
      assert.deepEqual(second.cleaned, cleaned)
    })

    test(`another session is refused for a cold cleaned run in the ${mode} layout`, async () => {
      const fixture = await mergedRun(`cleanup-cold-owner-${mode}`)
      value(await fixture.ops.call({
        op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
      }))
      relocateLedger(fixture, mode)
      simulateRestart(fixture.ops)
      const other = await fixture.ops.call({
        op: 'guard.cleanup', sessionId: 'session-other', runId: fixture.runId,
      })
      assert.equal(other.ok, false, 'ownership is still enforced on the cold-start path')
    })
  }

  test('after a restart an uncleaned run in a workspace layout still requires a live agent', async () => {
    const fixture = await mergedRun('cleanup-cold-uncleaned')
    relocateLedger(fixture, 'legacy-docs')
    simulateRestart(fixture.ops)
    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(refused.message.length > 0)
    assert.equal(existsSync(fixture.runCwd), true, 'the checkout survives')
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(branch.status, 0, 'the branch survives')
  })

  test('a live session whose probe fails falls back to the plugin-data ledger by sessionId', async () => {
    const fixture = await mergedRun('cleanup-probe-fallback')
    const first = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(first.alreadyClean, false)
    const elsewhere = join(fixture.ops.root, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    fixture.ops.live.cwd = elsewhere
    const second = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(second.alreadyClean, true)
    assert.deepEqual(second.cleaned, first.cleaned)
  })

  test('after a restart a persisted intent with the checkout missing finishes and writes cleaned', async () => {
    const fixture = await mergedRun('cleanup-cold-intent-missing')
    // 让源仓 HEAD（main）也包含这次合并，`git branch -d` 才会真的删分支（Q7 的安全删除）。
    await git(fixture.ops.cwd, 'merge', '--ff-only', 'dev')
    await git(fixture.ops.cwd, 'tag', `guard/${fixture.runId}/T1`, fixture.sourceBranch)
    await persistCleanupIntent(fixture)
    simulateRestart(fixture.ops)
    assert.equal(fixture.ops.ctx.sessions.get(fixture.ops.sessionId as never), undefined, 'the session is cold')
    assert.equal(existsSync(fixture.runCwd), false)

    const retried = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(retried.alreadyClean, false)
    const cleaned = retried.cleaned as Record<string, unknown>
    assert.equal(cleaned.worktreeRemoved, true)
    assert.equal(cleaned.branchDeleted, true)
    assert.deepEqual(cleaned.deletedTags, [`guard/${fixture.runId}/T1`])
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.notEqual(branch.status, 0, 'the branch is deleted')
    const tag = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/guard/${fixture.runId}/T1`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.notEqual(tag.status, 0, 'the tag is deleted')
    const saved = readStateFile(fixture.runRoot)
    assert.equal(saved.cleaned?.worktreeRemoved, true)
    assert.equal(saved.cleanup, undefined, 'the intent is cleared once cleaned is recorded')
    assert.equal(eventsOf(fixture.runRoot).some(event => event.type === 'run.cleaned'), true, 'run.cleaned 事件已写入')
  })

  test('after a restart a persisted intent with the checkout still present is refused without deleting anything', async () => {
    const fixture = await mergedRun('cleanup-cold-intent-present')
    await persistCleanupIntent(fixture, { removeCheckout: false })
    simulateRestart(fixture.ops)
    assert.equal(existsSync(fixture.runCwd), true, 'the checkout is still there')

    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(refused.message.includes('回合状态'), refused.message)
    assert.equal(existsSync(fixture.runCwd), true, 'refusal deletes nothing')
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(branch.status, 0, 'the branch survives')
    const saved = readStateFile(fixture.runRoot)
    assert.equal(saved.cleaned, undefined)
    assert.ok(saved.cleanup !== undefined, 'the intent stays on disk')
    assert.equal(eventsOf(fixture.runRoot).some(event => event.type === 'run.cleaned'), false)
  })

  test('a cleaned ledger with a failed event append recovers the missing run.cleaned on retry, idempotently', async () => {
    const fixture = await mergedRun('cleanup-event-recovery')
    const eventsPath = join(fixture.runRoot, 'state.jsonl')
    // 让 appendEvents 失败（目录占据 state.jsonl），但 tasks.json 仍会被先写入 cleaned。
    rmSync(eventsPath, { force: true })
    mkdirSync(eventsPath, { recursive: true })
    const first = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(first.message.includes('ledger-write-failed'), first.message)
    const saved = readStateFile(fixture.runRoot)
    assert.ok(saved.cleaned !== undefined, 'tasks.json 已写入 cleaned')
    assert.equal(saved.cleanup, undefined)
    assert.equal(existsSync(fixture.runCwd), false, 'the checkout is deleted')

    rmSync(eventsPath, { recursive: true, force: true })
    const retried = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(retried.alreadyClean, true)
    assert.deepEqual(retried.cleaned, saved.cleaned)
    const cleanedEvents = eventsOf(fixture.runRoot).filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, '缺失的 run.cleaned 事件被补写且只补一次')
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, fixture.runId)
    assert.equal((cleanedEvents[0] as { at?: number }).at, saved.cleaned?.at)
    const again = value(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.equal(again.alreadyClean, true)
    assert.equal(eventsOf(fixture.runRoot).filter(event => event.type === 'run.cleaned').length, 1, '幂等不重复追加')
  })

  test('concurrent guard.cleanup on a cleaned ledger with a missing run.cleaned appends it exactly once', async () => {
    const fixture = await mergedRun('cleanup-event-concurrent')
    const eventsPath = join(fixture.runRoot, 'state.jsonl')
    rmSync(eventsPath, { force: true })
    mkdirSync(eventsPath, { recursive: true })
    const first = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(first.message.includes('ledger-write-failed'), first.message)
    const saved = readStateFile(fixture.runRoot)
    assert.ok(saved.cleaned !== undefined, 'tasks.json 已写入 cleaned')
    rmSync(eventsPath, { recursive: true, force: true })

    // 两路并发走已清理/幂等入口：检查与追加必须同在一把锁内，最终恰好一条事件。
    const [a, b] = await Promise.all([
      fixture.ops.call({ op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId }),
      fixture.ops.call({ op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId }),
    ])
    for (const result of [a, b]) {
      const ok = value(result)
      assert.equal(ok.alreadyClean, true)
      assert.deepEqual(ok.cleaned, saved.cleaned)
    }
    const cleanedEvents = eventsOf(fixture.runRoot).filter(event => event.type === 'run.cleaned')
    assert.equal(cleanedEvents.length, 1, '并发 guard.cleanup 最终恰好一条 run.cleaned')
    assert.equal((cleanedEvents[0] as { runId?: string }).runId, fixture.runId)
    assert.equal((cleanedEvents[0] as { at?: number }).at, saved.cleaned?.at)
  })

  test('a live cleanup without an intent reports missing-checkout instead of merge wording when the checkout is gone', async () => {
    const fixture = await mergedRun('cleanup-missing-wording')
    rmSync(fixture.runCwd, { recursive: true, force: true })
    assert.equal(existsSync(fixture.runCwd), false)
    const refused = failure(await fixture.ops.call({
      op: 'guard.cleanup', sessionId: fixture.ops.sessionId, runId: fixture.runId,
    }))
    assert.ok(refused.message.includes('missing-checkout'), refused.message)
    assert.equal(refused.message.includes('nothing can be merged'), false, refused.message)
    const saved = readStateFile(fixture.runRoot)
    assert.equal(saved.cleaned, undefined)
    assert.equal(saved.cleanup, undefined)
    const branch = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${fixture.sourceBranch}`], {
      cwd: fixture.ops.cwd, encoding: 'utf8',
    })
    assert.equal(branch.status, 0, 'the branch survives')
  })
})

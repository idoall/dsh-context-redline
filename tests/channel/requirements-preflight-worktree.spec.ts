// N6 · `guard.preflight` 第 7 项 `worktree.service`（`docs/23` §4.6-1、M3-2）—— 只从需求判定表出发。
//
// 每一格先按判定表写出「可观测期望」，再设计磁盘/仓库状态，最后才看实现：
//
//   N6.1 未勾选 worktree → gray
//   N6.2 worktreeFrom 不存在/非法 → red，fix 里含可选本地分支清单
//   N6.3 guard/<runId> 存在且属于别的运行（孤儿分支，本仓无台账）→ red「已被别的运行占用」
//   N6.4 guard/<runId> 属于本次待发车的 run → 不因「已存在」报红
//   N6.5 已 finalize 但检出被删 / 被换成异仓 → red（「目录已缺失」/「另一个仓库」），分支在不在都报
//   N6.6 服务可用 → 绿；不可用 → 黄
//   N6.7 100% 只读：零写入、worktrees.create 0 次、台账文件逐字节不变
//
// 全部走真实入口注册的路由（`watchRedlineChannel` 捕获），台账用真实
// `prepareGuardRun` / `finalizeDshWorktreeRun`，检出用真实 `git worktree add`，
// 所以「字节未变」「分支在/不在」都是真实磁盘事实，不是桩。

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { finalizeDshWorktreeRun, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import type { PreflightCheck, PreflightReport } from '../../src/host/redline-channel'

type GitExec = (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string }>
const runGit = promisify(execFile) as unknown as GitExec

const plugin = { name, inject, apply } as never
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** `git` for real: every "the branch is/isn't there" claim below is a disk fact. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await runGit('git', args, { cwd })
  return stdout.trim()
}

async function gitOk(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await git(cwd, ...args)
    return true
  } catch {
    return false
  }
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

// ── the host boot ───────────────────────────────────────────────────────────

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface Ops {
  readonly root: string
  readonly home: string
  /** The source project: a real repository with `main` checked out and a `dev` branch. */
  readonly cwd: string
  /** The live source session (so a cell can ask the session instead of passing `cwd`). */
  readonly sessionId: string
  /** Every `worktrees.create` the plugin attempted through the host service. */
  readonly worktreeCreates: string[]
  /** The live session's effective directory (what `workingDirectory.get` answers). */
  readonly live: { cwd: string | undefined }
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
}

/** A fresh temp root with `home/` and a real `repo/` (one commit, `main` + `dev`). */
async function gitRepo(root: string): Promise<string> {
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.email', 'n6@test')
  await git(cwd, 'config', 'user.name', 'n6')
  await git(cwd, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const base = 1\n')
  await git(cwd, 'add', '.')
  await git(cwd, 'commit', '-qm', 'base')
  await git(cwd, 'branch', 'dev')
  return cwd
}

/**
 * Boot the real plugin entry over recording fakes.
 *
 * `worktrees: true` composes the host worktree service — the ONE difference the
 * requirement table calls "服务可用" for green vs yellow. The service records
 * every `create` so N6.7 can prove the preflight never builds anything.
 */
async function boot(options: { readonly worktrees?: boolean } = {}): Promise<Ops> {
  const root = tempRoot('n6-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const cwd = await gitRepo(root)
  const routes: CapturedRoute[] = []
  const worktreeCreates: string[] = []
  const live: { cwd: string | undefined } = { cwd: undefined }

  const ctx = new Context()
  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string

  const notFound = (): Error => Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  ctx.provide('sessionQuery', {
    async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] },
    async readSurface(id: string) {
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] }
    },
    async readSession(_id: string) { throw notFound() },
  })
  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'A' }] },
    async listModels(provider: string) { return [{ provider, id: 'model-a', name: 'A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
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
    get() { return undefined },
    async create(path: string) { return { id: 'ws-new', path } },
  })
  ctx.provide('workingDirectory', { get: () => live.cwd, async set() { return undefined } })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', {
    context() { return () => {} },
    section() { return () => {} },
  })
  ctx.provide('agents', {
    get(id: string) {
      if (id !== sessionId) return undefined
      return {
        id: sessionId,
        session,
        ctx,
        options: { provider: 'provider-a', model: 'model-a' },
        inbox: { nextTurn: [], nextStep: [] },
        followup() { /* this spec never opens a child session */ },
      }
    },
    async create() { throw new Error('n6 spec does not create sessions') },
    async resume() { throw new Error('n6 spec does not resume sessions') },
  })
  if (options.worktrees === true) {
    ctx.provide('worktrees', {
      async create(...args: unknown[]) {
        worktreeCreates.push(JSON.stringify(args))
        throw new Error('N6.7: the preflight must never call worktrees.create')
      },
    })
  }
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')

  return {
    root,
    home,
    cwd,
    sessionId,
    worktreeCreates,
    live,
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

function reportOf(reply: Record<string, unknown>): PreflightReport {
  return value(reply) as unknown as PreflightReport
}

function checkOf(report: PreflightReport, id = 'worktree.service'): PreflightCheck {
  const check = report.checks.find(entry => entry.id === id)
  assert.ok(check !== undefined, `missing preflight check ${id}: ${JSON.stringify(report.checks.map(e => e.id))}`)
  return check
}

/**
 * One `guard.preflight` call whose only interest is the seventh check.
 *
 * `omitCwd` asks the SESSION the question (no explicit `cwd`), which is the shape a
 * live worktree run has: the header names the source project while
 * `workingDirectory` has already moved the session into its checkout.
 */
async function worktreeCheck(
  ops: Ops,
  input: {
    readonly worktree?: boolean
    readonly worktreeFrom?: string
    readonly runId?: string
    readonly guardTier?: string
    readonly omitCwd?: boolean
  },
): Promise<PreflightCheck> {
  const { omitCwd, ...rest } = input
  return checkOf(reportOf(await ops.call({
    op: 'guard.preflight',
    ...(omitCwd === true ? { sessionId: ops.sessionId } : { cwd: ops.cwd }),
    tasks: [{ id: 'T1', scope: ['src'] }],
    acceptance: '所有任务 DONE',
    ...rest,
  })))
}

/** Edit `run.json` in place (the shape a mount or a hand edit leaves behind). */
function patchRunMeta(runRoot: string, patch: (meta: Record<string, unknown>) => Record<string, unknown>): void {
  const path = join(runRoot, 'run.json')
  const meta = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  writeFileSync(path, JSON.stringify(patch(meta), null, 2))
}

/** A real, second repository with one commit and a `dev` branch (same style as `gitRepo`). */
async function secondRepo(root: string, name: string): Promise<string> {
  const cwd = join(root, name)
  mkdirSync(join(cwd, 'src'), { recursive: true })
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.email', 'n6@test')
  await git(cwd, 'config', 'user.name', 'n6')
  await git(cwd, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(cwd, 'README.md'), `${name}\n`)
  await git(cwd, 'add', '.')
  await git(cwd, 'commit', '-qm', `${name} base`)
  await git(cwd, 'branch', 'dev')
  return cwd
}

// ── run fixtures: real ledgers, real checkouts ──────────────────────────────

interface RunFixture {
  readonly runId: string
  readonly runRoot: string
  /** The run's own checkout (the path the ledger records). */
  readonly runCwd: string
}

/**
 * One `'dsh'` run that was really finalized by the host: ledger in plugin data,
 * `phase: ready`, `worktreePending: false`, checkout on disk, `guard/<runId>`
 * in git. This is the shape `anchor.start` re-opens (M3-2 / N6.4).
 */
async function dshRun(ops: Ops, label: string): Promise<RunFixture> {
  const runId = `20261130-${label}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把工作树预检收口',
    acceptance: '所有任务 DONE',
    discipline: '只改预检，不建分支',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'dsh',
    worktreeFrom: 'dev',
    dshHome: ops.home,
    storageMode: 'plugin-data',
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
  return { runId, runRoot: prepared.root, runCwd }
}

/**
 * One `'plugin'` run the dialog prepares through `guard.prepare(worktree:true)`:
 * the plugin itself already created `.guard/worktrees/<runId>` and
 * `guard/<runId>` (M3-2's "plugin 模式 `guard.prepare` 已建分支").
 */
async function pluginRun(ops: Ops, label: string): Promise<RunFixture> {
  const runId = `20261130-${label}`
  const prepared = await prepareGuardRun(ops.cwd, {
    goal: '把工作树预检收口',
    acceptance: '所有任务 DONE',
    discipline: '只改预检，不建分支',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    worktree: true,
    worktreeMode: 'plugin',
    worktreeFrom: 'dev',
    dshHome: ops.home,
    storageMode: 'plugin-data',
    runId,
  })
  const runCwd = join(ops.cwd, '.guard', 'worktrees', runId)
  assert.ok(existsSync(join(runCwd, '.git')), 'guard.prepare really created the plugin checkout')
  assert.ok(await gitOk(ops.cwd, 'rev-parse', '--verify', `refs/heads/guard/${runId}`), 'guard.prepare really created the branch')
  return { runId, runRoot: prepared.root, runCwd }
}

/** A checkout that belongs to ANOTHER repository, planted at the recorded path. */
async function replaceWithForeignCheckout(ops: Ops, runCwd: string): Promise<void> {
  rmSync(runCwd, { recursive: true, force: true })
  await git(ops.cwd, 'worktree', 'prune')
  const other = join(ops.root, 'other-repo')
  mkdirSync(join(other, 'src'), { recursive: true })
  await git(other, 'init', '-q', '-b', 'main')
  await git(other, 'config', 'user.email', 'n6@test')
  await git(other, 'config', 'user.name', 'n6')
  await git(other, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(other, 'README.md'), 'other\n')
  await git(other, 'add', '.')
  await git(other, 'commit', '-qm', 'other base')
  await git(other, 'worktree', 'add', '-q', '-b', 'foreign', runCwd, 'main')
  assert.ok(existsSync(join(runCwd, '.git')), 'the foreign checkout really exists at the recorded path')
}

/** Remove the checkout the ledger records, then optionally delete `guard/<runId>`. */
async function damageCheckout(ops: Ops, run: RunFixture, branch: 'present' | 'absent'): Promise<void> {
  rmSync(run.runCwd, { recursive: true, force: true })
  await git(ops.cwd, 'worktree', 'prune')
  if (branch === 'absent') await git(ops.cwd, 'branch', '-D', `guard/${run.runId}`)
}

/** Every file below `dir` with its SHA-256: "unchanged" means byte-identical. */
function treeHashes(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort((a, b) => a.localeCompare(b))) {
      const full = join(current, name)
      const stat = statSync(full)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      if (stat.isDirectory()) { walk(full, rel); continue }
      out.push(`f ${rel} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`)
    }
  }
  walk(dir, '')
  return out
}

function refsOf(dir: string): Promise<string> {
  return git(dir, 'for-each-ref', '--format=%(refname) %(objectname)')
}

function statusOf(dir: string): Promise<string> {
  return git(dir, 'status', '--porcelain')
}

// ── N6.1 ────────────────────────────────────────────────────────────────────

describe('N6.1 · 未勾选 worktree → gray', () => {
  test('N6.1a 老调用方完全不传 worktree → gray「跳过」且不给修复建议', async () => {
    const ops = await boot({ worktrees: true })
    const check = checkOf(reportOf(await ops.call({
      op: 'guard.preflight',
      cwd: ops.cwd,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '所有任务 DONE',
    })))
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.fix, undefined, '灰灯 = 跳过，不提供修复')
  })

  test('N6.1b 显式 worktree:false → 仍 gray（即使 worktreeFrom/runId 是垃圾值）', async () => {
    const ops = await boot({ worktrees: false })
    const check = await worktreeCheck(ops, {
      worktree: false,
      worktreeFrom: 'definitely-not-a-branch',
      runId: 'whatever',
    })
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.fix, undefined)
  })

  test('N6.1c 正例：勾上 worktree 就不再是 gray（否则「永远 gray」也能过上面两条）', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-fresh' })
    assert.notEqual(check.level, 'gray', JSON.stringify(check))
  })
})

// ── N6.2 ────────────────────────────────────────────────────────────────────

describe('N6.2 · worktreeFrom 不存在或非法 → red + 可选分支清单', () => {
  test('N6.2a 不存在的本地分支 → red，fix 含可选本地分支清单', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'nope-branch' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('nope-branch'), check.detail)
    const fix = check.fix ?? ''
    assert.ok(fix.includes('dev'), 'fix 必须列出可选的本地分支 dev：' + fix)
    assert.ok(fix.includes('main'), 'fix 必须列出可选的本地分支 main：' + fix)
  })

  test('N6.2b 非法 ref（参数注入形状 --force）→ red，同样给出可选清单', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: '--force' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    const fix = check.fix ?? ''
    assert.ok(fix.includes('dev') && fix.includes('main'), fix)
  })

  test('N6.2c 正例：真实存在的本地分支不报红（否则「有无分支都 red」也能过）', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-fresh' })
    assert.equal(check.level, 'green', JSON.stringify(check))
  })
})

// ── N6.3 ────────────────────────────────────────────────────────────────────

describe('N6.3 · 孤儿 guard/<runId>（本仓无台账）→ red 占用', () => {
  test('N6.3a 同名分支只是被别人建了 → red「已被别的运行占用」', async () => {
    const ops = await boot({ worktrees: true })
    const orphan = '20261130-orphan'
    await git(ops.cwd, 'branch', `guard/${orphan}`)
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: orphan })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes(`guard/${orphan}`), check.detail)
    assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  })

  test('N6.3b 分支在、同名台账属于另一个真实仓库（共享同一个 home）：本仓仍按占用报红', async () => {
    const ops = await boot({ worktrees: true })
    const runId = '20261130-other-repo'
    // 本仓真实事实：这个名字的分支已经存在。
    await git(ops.cwd, 'branch', `guard/${runId}`)
    // 另一个真实 git 仓为**同一个 runId** 准备了台账，落在同一个 home 的 plugin-data 里
    // （plugin-data 是全局目录，runId 是唯一的隔离键）。
    const other = await secondRepo(ops.root, 'other-repo')
    const foreignRoot = (await prepareGuardRun(other, {
      goal: '另一个仓库的同名运行',
      acceptance: '所有任务 DONE',
      discipline: '不属于本仓',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'plugin',
      dshHome: ops.home,
      storageMode: 'plugin-data',
      runId,
    })).root
    assert.ok(existsSync(join(foreignRoot, 'run.json')), 'the foreign ledger must really be on disk')
    assert.ok(await gitOk(other, 'rev-parse', '--verify', `refs/heads/guard/${runId}`), 'the foreign repo really made its own branch')

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes(`guard/${runId}`), check.detail)
    // 判据是「这个分支属于**本仓**的哪个运行」，不是「有没有一条同 id 的台账」。
    assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  })

  test('N6.3a2 dsh run 仍 worktreePending:true（宿主尚未建树）+ 同名分支已存在 → 红', async () => {
    // `worktrees.create` 一定会撞 `WORKTREE_ALREADY_EXISTS`：pending 的 dsh run 根本不该
    // 有一个已存在的同名分支，出现了就是别人的。
    const ops = await boot({ worktrees: true })
    const runId = '20261130-pending-collision'
    const root = (await prepareGuardRun(ops.cwd, {
      goal: '把工作树预检收口',
      acceptance: '所有任务 DONE',
      discipline: '只改预检，不建分支',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      worktreeMode: 'dsh',
      worktreeFrom: 'dev',
      dshHome: ops.home,
      storageMode: 'plugin-data',
      runId,
    })).root
    const meta = JSON.parse(readFileSync(join(root, 'run.json'), 'utf8')) as { worktreePending?: boolean }
    assert.equal(meta.worktreePending, true, 'this fixture must be the pending shape')
    await git(ops.cwd, 'branch', `guard/${runId}`)

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('已被别的运行占用'), check.detail)
  })

  test('N6.3c 已绑定 sessionId（已挂载/已完工）的 run 撞同名分支 → 红', async () => {
    // 已经挂载过的 run 不能再被当成「本次待发车」的 run：它的分支属于一个已经存在的
    // 会话，再发一次车只会得到一个没有台账的孤儿检出。
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'mounted-collision')
    const before = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(before.level, 'green', JSON.stringify(before), 'the same run without a session is its own run (positive control)')

    patchRunMeta(run.runRoot, meta => ({ ...meta, sessionId: 'session-already-mounted' }))
    const after = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(after.level, 'red', JSON.stringify(after))
    assert.ok(after.detail.includes('已被别的运行占用'), after.detail)
  })
})

// ── N6.4 ────────────────────────────────────────────────────────────────────

describe('N6.4 · 本 run 自己的 guard/<runId> 不因「已存在」报红', () => {
  test('N6.4a plugin 模式 guard.prepare 已建分支 → 不红（服务可用时 green）', async () => {
    const ops = await boot({ worktrees: true })
    const run = await pluginRun(ops, 'plugin-own')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.notEqual(check.level, 'red', JSON.stringify(check))
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.detail.includes('已被别的运行占用'), false, check.detail)
  })

  test('N6.4b plugin 模式 + 无原生服务 → 不红（回落到 .guard/worktrees，yellow）', async () => {
    const ops = await boot({ worktrees: false })
    const run = await pluginRun(ops, 'plugin-noservice')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.notEqual(check.level, 'red', JSON.stringify(check))
    assert.equal(check.level, 'yellow', JSON.stringify(check))
  })

  test('N6.4c 已 finalize 且检出在（分支也在）→ 不红，服务可用 green', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'finalized-own')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.notEqual(check.level, 'red', JSON.stringify(check))
    assert.equal(check.level, 'green', JSON.stringify(check))
  })

  test('N6.4d 同一个 runId：红/不红必须双向成立（N6.3 孤儿 vs N6.4 本 run）', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'two-way')
    const own = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(own.level, 'green', JSON.stringify(own))

    // 删掉台账后，同一分支就变成别人的：红。两格必须同时成立，
    // 否则「一律红」或「一律绿」都能单独骗过其中一格。
    rmSync(run.runRoot, { recursive: true, force: true })
    const orphan = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(orphan.level, 'red', JSON.stringify(orphan))
    assert.ok(orphan.detail.includes('已被别的运行占用'), orphan.detail)
  })
})

// ── N6.5 ────────────────────────────────────────────────────────────────────

describe('N6.5 · 已 finalize 但检出被删/被换成异仓 → red（分支在不在都报）', () => {
  test('N6.5a 检出被删 + 分支仍在 → red「目录已缺失」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'gone-branch')
    await damageCheckout(ops, run, 'present')
    assert.ok(await gitOk(ops.cwd, 'rev-parse', '--verify', `refs/heads/guard/${run.runId}`), '分支真的还在')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
  })

  test('N6.5b 检出被删 + 分支已删 → 仍 red，且仍说清「目录已缺失」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'gone-nobranch')
    await damageCheckout(ops, run, 'absent')
    assert.equal(await gitOk(ops.cwd, 'rev-parse', '--verify', `refs/heads/guard/${run.runId}`), false, '分支真的不在了')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
  })

  test('N6.5c 检出被换成异仓 + 分支仍在 → red「另一个仓库」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'foreign-branch')
    await replaceWithForeignCheckout(ops, run.runCwd)
    assert.ok(await gitOk(ops.cwd, 'rev-parse', '--verify', `refs/heads/guard/${run.runId}`), '分支真的还在')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
  })

  test('N6.5d 检出被换成异仓 + 分支已删 → 仍 red，且仍说清「另一个仓库」', async () => {
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'foreign-nobranch')
    await damageCheckout(ops, run, 'absent')
    await replaceWithForeignCheckout(ops, run.runCwd)
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
  })

  test('N6.5e 活会话（sessionId + workingDirectory=检出）+ 检出换异仓 → red（ownerCwd 不得自比）', async () => {
    // 活的工作树 run 有两个目录：header 停在源仓，`workingDirectory` 已经把会话搬进检出。
    // 问「这还是本仓的检出吗」必须用 header，用会话当前目录就是拿检出和它自己比，
    // 任何异仓都会被判成 `ok`（灰/绿），指向一个无法发车的 run。
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'live-foreign')
    // 正例：同一条会话、同一个检出，未破坏时不能是红灯。
    // （这一格只问「这还是不是本仓的检出」：显式 `worktreeFrom` 会在坏检出里先撞上
    //   N6.2 的基础分支检查，掩盖本格要看的归属结论。）
    ops.live.cwd = run.runCwd
    const healthy = await worktreeCheck(ops, { worktree: true, runId: run.runId, omitCwd: true })
    assert.equal(healthy.level, 'green', JSON.stringify(healthy))

    await replaceWithForeignCheckout(ops, run.runCwd)
    ops.live.cwd = run.runCwd
    const check = await worktreeCheck(ops, { worktree: true, runId: run.runId, omitCwd: true })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另一个仓库'), check.detail)
  })

  test('N6.5f plugin 模式的检出被删 → 仍 red「目录已缺失」', async () => {
    // 兼容模式的检出同样属于一个 run：删掉它，发车就只剩「没有台账的孤儿分支」。
    const ops = await boot({ worktrees: false })
    const run = await pluginRun(ops, 'plugin-gone')
    rmSync(run.runCwd, { recursive: true, force: true })
    assert.equal(existsSync(run.runCwd), false, 'the plugin checkout must really be gone')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
  })

  test('N6.5g 检出被换成指向空目录的软链 → 仍 red「目录已缺失」', async () => {
    // 一个目录存在但里面没有 `.git`，不是「仍在」，而是比删除更糟的假象。
    const ops = await boot({ worktrees: true })
    const run = await dshRun(ops, 'empty-link')
    rmSync(run.runCwd, { recursive: true, force: true })
    const empty = join(ops.root, 'empty-target')
    mkdirSync(empty, { recursive: true })
    symlinkSync(empty, run.runCwd, 'dir')
    assert.equal(existsSync(run.runCwd), true, 'the directory name resolves (that is the trap)')
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('目录已缺失'), check.detail)
  })
})

// ── N6.6 ────────────────────────────────────────────────────────────────────

describe('N6.6 · 服务可用 → 绿；不可用 → 黄', () => {
  test('N6.6a 服务可用（全新 runId）→ green，指向原生工作树池', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-green' })
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.fix, undefined, '绿灯不需要修复')
    assert.ok(check.detail.includes('.agents/worktrees') || check.detail.includes('DSH'), check.detail)
  })

  test('N6.6b 服务不可用（全新 runId）→ yellow，指向 .guard/worktrees 兼容模式', async () => {
    const ops = await boot({ worktrees: false })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-yellow' })
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('.guard/worktrees'), check.detail)
  })

  test('N6.6c 红灯优先于绿灯：服务可用但有孤儿分支 → red，不是 green', async () => {
    const ops = await boot({ worktrees: true })
    const orphan = '20261130-red-wins'
    await git(ops.cwd, 'branch', `guard/${orphan}`)
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: orphan })
    assert.equal(check.level, 'red', JSON.stringify(check))
  })
})

// ── N5.4 · 无服务时 L1 不得承诺工作树（判定表要求「复选框禁用 + preflight 红」）──
//
// 判定表第 5 行（`docs/24` §8.5）的两半：客户端那一半在
// `requirements-client-contract.spec.tsx`（复选框禁用 + 说明），preflight 这一半只能在
// 这里测 —— 一个只在 UI 上禁用、宿主仍然放行的实现会让发车在半路失败。

describe('N5.4 · 无服务时 L1 的 preflight 必须红（同一条件 L2 仍是 yellow）', () => {
  test('N5.4d L1（guardTier:side-eval）+ 勾 worktree + 无服务 → red，并给出修复', async () => {
    const ops = await boot({ worktrees: false })
    const check = await worktreeCheck(ops, {
      worktree: true,
      guardTier: 'side-eval',
      runId: '20261130-l1-noservice',
    })
    assert.equal(check.level, 'red', JSON.stringify(check))
    const fix = check.fix ?? ''
    assert.notEqual(fix.trim(), '', 'a red light must say what to repair: ' + JSON.stringify(check))
    assert.ok(
      fix.includes('dsh-experimental-worktree') || check.detail.includes('原生工作树'),
      'the repair must name the host service: ' + JSON.stringify(check),
    )
  })

  test('N5.4e 对照：同一宿主、同一勾选，L2（supervised）仍是 yellow —— 红灯只属于 L1', async () => {
    const ops = await boot({ worktrees: false })
    const check = await worktreeCheck(ops, {
      worktree: true,
      guardTier: 'supervised',
      runId: '20261130-l2-noservice',
    })
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.ok(check.detail.includes('.guard/worktrees'), check.detail)
  })

  test('N5.4f 对照：服务可用时 L1 不是 red（否则「L1 一律红」也能过 N5.4d）', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, {
      worktree: true,
      guardTier: 'side-eval',
      runId: '20261130-l1-service',
    })
    assert.equal(check.level, 'green', JSON.stringify(check))
  })
})

// ── N6.7 ────────────────────────────────────────────────────────────────────

describe('N6.7 · 整项 100% 只读', () => {
  test('N6.7a 服务可用：四种灯全跑一遍，台账 7 个文件逐字节不变、零 create、refs 不动', async () => {
    const ops = await boot({ worktrees: true })
    const pluginFixture = await pluginRun(ops, 'readonly-plugin')
    const dshFixture = await dshRun(ops, 'readonly-dsh')

    // 7 个关键台账文件（真实 prepare 的产物）：tasks.json / state.jsonl /
    // run.json / TASKS.md / tasks/T1/notes.md / probes/T1.json / logs/.gitignore
    const ledgerBefore = treeHashes(pluginFixture.runRoot)
    const dshBefore = treeHashes(dshFixture.runRoot)
    assert.equal(ledgerBefore.length, 7, 'plugin 台账应有 7 个关键文件：' + JSON.stringify(ledgerBefore))
    assert.equal(dshBefore.length, 7, 'dsh 台账应有 7 个关键文件：' + JSON.stringify(dshBefore))
    const statusBefore = await statusOf(ops.cwd)

    // 灰 / 红（基础分支）/ 红（孤儿分支）/ 绿 / 本 run 自己 —— 一次跑全。
    const orphan = '20261130-readonly-orphan'
    await git(ops.cwd, 'branch', `guard/${orphan}`)
    const refsBeforeCalls = await refsOf(ops.cwd)

    // 每一次调用都必须是真实的诊断回答（ok:true），而不是一个被拒的请求：
    // 结构化拒绝同样零写入，但它不能证明「诊断本身是只读的」。
    value(await ops.call({ op: 'guard.preflight', cwd: ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: 'x' }))
    value(await ops.call({
      op: 'guard.preflight', cwd: ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: 'x',
      worktree: true, worktreeFrom: 'nope',
    }))
    value(await ops.call({
      op: 'guard.preflight', cwd: ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: 'x',
      worktree: true, worktreeFrom: 'dev', runId: orphan,
    }))
    value(await ops.call({
      op: 'guard.preflight', cwd: ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: 'x',
      worktree: true, worktreeFrom: 'dev', runId: pluginFixture.runId,
    }))
    value(await ops.call({
      op: 'guard.preflight', cwd: ops.cwd, tasks: [{ id: 'T1', scope: ['src'] }], acceptance: 'x',
      worktree: true, worktreeFrom: 'dev', runId: dshFixture.runId,
    }))

    assert.deepEqual(treeHashes(pluginFixture.runRoot), ledgerBefore, 'plugin 台账被写过了')
    assert.deepEqual(treeHashes(dshFixture.runRoot), dshBefore, 'dsh 台账被写过了')
    assert.deepEqual(ops.worktreeCreates, [], 'preflight 不许调用 worktrees.create')
    assert.equal(await refsOf(ops.cwd), refsBeforeCalls, 'preflight 不许动 ref')
    assert.equal(await statusOf(ops.cwd), statusBefore, 'preflight 不许在仓库里落任何文件')
  })

  test('N6.7b 服务不可用（yellow 分支）：同样零写入、零 create', async () => {
    const ops = await boot({ worktrees: false })
    const run = await pluginRun(ops, 'readonly-yellow')
    const before = treeHashes(run.runRoot)
    assert.equal(before.length, 7)
    const refsBefore = await refsOf(ops.cwd)
    const statusBefore = await statusOf(ops.cwd)

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-yellow-fresh' })
    assert.equal(check.level, 'yellow', JSON.stringify(check))

    assert.deepEqual(treeHashes(run.runRoot), before, 'yellow 分支也不许写台账')
    assert.deepEqual(ops.worktreeCreates, [], 'preflight 不许调用 worktrees.create')
    assert.equal(await refsOf(ops.cwd), refsBefore)
    assert.equal(await statusOf(ops.cwd), statusBefore)
  })

  test('N6.7c 只读的不变量还包含「没有任何 git 子命令是写操作」：分支/检出数量不变', async () => {
    const ops = await boot({ worktrees: true })
    await pluginRun(ops, 'readonly-counts')
    const branchesBefore = await git(ops.cwd, 'branch', '--format=%(refname)')
    const worktreesBefore = await git(ops.cwd, 'worktree', 'list', '--porcelain')
    const runsDir = join(ops.home, REDLINE_DATA_DIR_NAME, 'runs')
    const ledgerRootsBefore = readdirSync(runsDir).sort()

    await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261130-fresh-counts' })
    await worktreeCheck(ops, { worktree: true, worktreeFrom: 'nope', runId: '20261130-fresh-counts' })

    assert.equal(await git(ops.cwd, 'branch', '--format=%(refname)'), branchesBefore, '分支集合被改过')
    assert.equal(await git(ops.cwd, 'worktree', 'list', '--porcelain'), worktreesBefore, '检出集合被改过')
    assert.deepEqual(readdirSync(runsDir).sort(), ledgerRootsBefore, '新增了 run 台账目录')
  })
})

// ── T2 · 源仓未提交内容（dirty）→ 第 7 项红灯 ────────────────────────────────
//
// 需求：新建工作树会把源仓当前状态复制进检出，所以「源仓干净」必须在发车前被证明。
//
//   T2-C1 勾 worktree + 源仓脏（staged/unstaged/untracked）→ red，detail 列文件，fix 给修复
//   T2-C2 同一宿主、干净 → 既有绿/黄结论逐字不变（红只属于脏树）
//   T2-C3 未勾 worktree + 脏 → 仍 gray「跳过」，不得新增红
//   T2-C4 勾 worktree + `git status` 失败 → fail-closed 红灯，detail 说「无法确认」
//   T2-C5 脏红灯 100% 只读：台账 7 文件逐字节不变、refs/检出数不变、零 create

/** 让源仓变脏：一个已暂存文件 + 一个未暂存修改 + 一个新目录里的 untracked 文件。 */
async function dirtySource(ops: Ops): Promise<void> {
  writeFileSync(join(ops.cwd, 'staged.txt'), 'staged\n')
  await git(ops.cwd, 'add', 'staged.txt')
  writeFileSync(join(ops.cwd, 'README.md'), 'changed\n')
  mkdirSync(join(ops.cwd, 'fresh', 'deep'), { recursive: true })
  writeFileSync(join(ops.cwd, 'fresh', 'deep', 'new.txt'), 'untracked\n')
}

describe('T2-C1 · 勾 worktree + 源仓脏 → worktree.service 红灯', () => {
  test('T2-C1a 三种脏都列出来，fix 要求「提交或清理（含 untracked）后重新检查」', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dirty' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    // 文件名是修复清单的全部内容：少一个，人就会漏清一个。
    for (const path of ['staged.txt', 'README.md', 'fresh/deep/new.txt']) {
      assert.ok(check.detail.includes(path), `detail 必须列出 ${path}：${check.detail}`)
    }
    const fix = check.fix ?? ''
    assert.ok(fix.includes('提交'), 'fix 必须给出动作「提交」：' + fix)
    assert.ok(fix.includes('清理'), 'fix 必须给出「清理」：' + fix)
    assert.ok(fix.includes('untracked'), 'fix 必须点明含 untracked：' + fix)
    assert.ok(fix.includes('重新检查'), 'fix 必须说清修好之后的重试动作：' + fix)
    // 绝对路径不进展示文本（会泄露 home 布局，也让文案不可复制）。
    assert.equal(check.detail.includes(ops.root), false, 'detail 不得包含绝对路径：' + check.detail)
    assert.equal(fix.includes(ops.root), false, 'fix 不得包含绝对路径：' + fix)
  })

  test('T2-C1b 不传 cwd、由活会话回答时同样红灯（header 才是「源项目」）', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)

    const check = await worktreeCheck(ops, {
      worktree: true, worktreeFrom: 'dev', runId: '20261203-dirty-session', omitCwd: true,
    })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('staged.txt'), check.detail)
  })

  test('T2-C1c 清单过长时截断并留省略标记（不给几十个文件名撑爆卡片）', async () => {
    const ops = await boot({ worktrees: true })
    for (let index = 0; index < 14; index += 1) {
      writeFileSync(join(ops.cwd, `dirty-${String(index).padStart(2, '0')}.txt`), 'x\n')
    }
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-many' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('另有'), '截断必须有省略标记：' + check.detail)
    assert.ok(!check.detail.includes('dirty-13.txt'), '第 11 个之后不该再逐个列：' + check.detail)
  })
})

describe('T2-C2 · 干净源仓：既有绿/黄结论逐字不变', () => {
  test('T2-C2a 服务可用 + 干净 → 仍是那条绿，且没有修复建议', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-clean' })
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.detail, '将使用 DSH 原生工作树池（.agents/worktrees，归档自动回收）')
    assert.equal(check.fix, undefined)
  })

  test('T2-C2b 服务不可用 + 干净 → 仍是那条黄（兼容回落），不是红', async () => {
    const ops = await boot({ worktrees: false })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-clean-noservice' })
    assert.equal(check.level, 'yellow', JSON.stringify(check))
    assert.equal(check.detail, '未发现 DSH 工作树服务：将回落到插件内置 .guard/worktrees（无归档自动回收）')
    assert.equal(check.fix, '在 profile 中启用 @deepseek-ai/dsh-experimental-worktree')
  })
})

describe('T2-C3 · 未勾 worktree：脏树也不得新增红灯', () => {
  test('T2-C3a 老调用方完全不传 worktree + 脏 → gray「跳过」，无 fix', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const check = checkOf(reportOf(await ops.call({
      op: 'guard.preflight',
      cwd: ops.cwd,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '所有任务 DONE',
    })))
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.detail, '未启用独立工作树，跳过')
    assert.equal(check.fix, undefined)
  })

  test('T2-C3b 显式 worktree:false + 脏（且 worktreeFrom/runId 是垃圾值）→ 仍 gray', async () => {
    const ops = await boot({ worktrees: true })
    await dirtySource(ops)
    const check = await worktreeCheck(ops, {
      worktree: false,
      worktreeFrom: 'definitely-not-a-branch',
      runId: 'whatever',
    })
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.fix, undefined)
  })
})

describe('T2-C4 · `git status` 失败 → fail-closed 红灯', () => {
  test('T2-C4a 同一仓：干净时绿，索引损坏后红且说「无法确认」', async () => {
    const ops = await boot({ worktrees: true })
    const before = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-broken' })
    assert.equal(before.level, 'green', JSON.stringify(before), 'positive control: this host really answers green when it can read the tree')

    // A corrupt `.git/index` makes a REAL `git status` exit non-zero — no stub.
    writeFileSync(join(ops.cwd, '.git', 'index'), 'this is not an index')

    const after = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-broken' })
    assert.equal(after.level, 'red', JSON.stringify(after))
    assert.ok(after.detail.includes('无法确认'), 'detail 必须说明无法确认源仓状态：' + after.detail)
    assert.ok((after.fix ?? '').length > 0, '红灯必须给修复建议')
  })
})

describe('T2-C5 · 脏红灯 100% 只读', () => {
  test('T2-C5a 台账 7 文件逐字节不变、refs/检出数不变、零 create', async () => {
    const ops = await boot({ worktrees: true })
    const run = await pluginRun(ops, 't2-readonly')
    const ledgerBefore = treeHashes(run.runRoot)
    assert.equal(ledgerBefore.length, 7, 'plugin 台账应有 7 个关键文件：' + JSON.stringify(ledgerBefore))
    await dirtySource(ops)

    const refsBefore = await refsOf(ops.cwd)
    const statusBefore = await statusOf(ops.cwd)
    const worktreesBefore = await git(ops.cwd, 'worktree', 'list', '--porcelain')

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: run.runId })
    assert.equal(check.level, 'red', JSON.stringify(check))

    assert.deepEqual(treeHashes(run.runRoot), ledgerBefore, '脏检查写了台账')
    assert.deepEqual(ops.worktreeCreates, [], '脏检查调用了 worktrees.create')
    assert.equal(await refsOf(ops.cwd), refsBefore, '脏检查动了 ref')
    assert.equal(await statusOf(ops.cwd), statusBefore, '脏检查在仓库里落了新文件')
    assert.equal(await git(ops.cwd, 'worktree', 'list', '--porcelain'), worktreesBefore, '脏检查增删了检出')
  })
})

describe('T2-C1d · 插件自己的台账不算未提交内容', () => {
  test('只有 docs/guard/<runId> 与 .guard 时仍是绿灯（不会因自己的台账挡住下一次发车）', async () => {
    const ops = await boot({ worktrees: true })
    mkdirSync(join(ops.cwd, 'docs', 'guard', 'old-run', 'tasks'), { recursive: true })
    writeFileSync(join(ops.cwd, 'docs', 'guard', 'old-run', 'run.json'), '{"runId":"old-run"}\n')
    writeFileSync(join(ops.cwd, 'docs', 'guard', 'old-run', 'tasks', 'T1.json'), '{}\n')
    mkdirSync(join(ops.cwd, '.guard', 'worktrees', 'old-run'), { recursive: true })
    writeFileSync(join(ops.cwd, '.guard', 'worktrees', 'old-run', 'tasks.json'), '{}\n')
    // 正例控制：这些文件真的在磁盘上、git 也真的看得见（必须用 all，否则新目录
    // 只会报成 `docs/`，这条控制就成了自证）。
    const raw = await git(ops.cwd, 'status', '--porcelain', '--untracked-files=all')
    assert.ok(raw.includes('docs/guard/old-run/run.json'), raw)

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-own-records' })
    assert.equal(check.level, 'green', JSON.stringify(check))
  })

  test('台账旁边有一个人的真实文件时仍然红灯，且只列人的文件', async () => {
    const ops = await boot({ worktrees: true })
    mkdirSync(join(ops.cwd, 'docs', 'guard', 'old-run'), { recursive: true })
    writeFileSync(join(ops.cwd, 'docs', 'guard', 'old-run', 'run.json'), '{}\n')
    writeFileSync(join(ops.cwd, 'notes.md'), 'mine\n')

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-mixed' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('notes.md'), check.detail)
    assert.equal(check.detail.includes('docs/guard'), false, '插件台账不该出现在修复清单里：' + check.detail)
  })
})

describe('T2-C1e · 台账排除只锚定在仓库根', () => {
  test('嵌套 sub/.guard 与 docs/guardian 里的文件仍算脏 → 红灯，且被列出来', async () => {
    const ops = await boot({ worktrees: true })
    mkdirSync(join(ops.cwd, 'sub', '.guard'), { recursive: true })
    writeFileSync(join(ops.cwd, 'sub', '.guard', 'keep.txt'), 'x\n')
    mkdirSync(join(ops.cwd, 'docs', 'guardian'), { recursive: true })
    writeFileSync(join(ops.cwd, 'docs', 'guardian', 'keep.txt'), 'x\n')

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-nested' })
    assert.equal(check.level, 'red', JSON.stringify(check))
    assert.ok(check.detail.includes('sub/.guard/keep.txt'), check.detail)
    assert.ok(check.detail.includes('docs/guardian/keep.txt'), check.detail)
  })
})

// ── T5-C · 勾工作树时的依赖安装提示（只读探测，绝不跑包管理器）───────────────
//
// 判定表（先冻结）：
//
//   C1 worktree:true + 源仓有 package.json **且有** lockfile → detail 追加对应的
//      冻结安装命令（pnpm-lock.yaml → `pnpm install --frozen-lockfile`；
//      package-lock.json → `npm ci`；yarn.lock → `yarn install --frozen-lockfile`；
//      bun.lockb → `bun install --frozen-lockfile`）。灯色仍是提示（这里保持原来的
//      绿灯，绝不因此变红），也绝不新增 fix（绿灯没有「一键修补」）。
//   C2 未勾 worktree / 显式 false → 一个提示都不出现（既有 gray 逐字不变）。
//   C3 有 package.json 无 lockfile → 明确降级文案（依赖没冻结，不能依赖冻结安装）。
//      无 package.json → 没有任何安装提示，也绝不误报「需要 frozen install」。
//   C4 只读：探测不写、不改 package.json / lockfile，仓库仍然干净。

/** Commit fixture files so the source tree stays CLEAN (the dirty gate runs first). */
async function commitFiles(cwd: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), content)
  }
  await git(cwd, 'add', '-A')
  await git(cwd, 'commit', '-qm', 't5 fixture')
}

const MANIFEST = JSON.stringify({ name: 't5-fixture', private: true }, null, 2)

describe('T5-C1 · 有 manifest + 有 lockfile → 给出对应的冻结安装命令', () => {
  test('C1a pnpm-lock.yaml → `pnpm install --frozen-lockfile`，灯色仍是绿', async () => {
    const ops = await boot({ worktrees: true })
    await commitFiles(ops.cwd, { 'package.json': MANIFEST, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dep-pnpm' })
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(check.detail.includes('pnpm install --frozen-lockfile'), check.detail)
    assert.ok(check.detail.includes('pnpm-lock.yaml'), check.detail)
    assert.equal(check.detail.includes('npm ci'), false, '只提示真实存在的那把锁：' + check.detail)
    assert.equal(check.fix, undefined, '绿灯不提供「一键修补」')
    // 既有那句绿必须原样在前：提示是追加，不是替换。
    assert.ok(
      check.detail.startsWith('将使用 DSH 原生工作树池（.agents/worktrees，归档自动回收）'),
      check.detail,
    )
  })

  test('C1b npm / yarn / bun 三把锁各自给出正确命令', async () => {
    const cases: { lock: string, install: string }[] = [
      { lock: 'package-lock.json', install: 'npm ci' },
      { lock: 'yarn.lock', install: 'yarn install --frozen-lockfile' },
      { lock: 'bun.lockb', install: 'bun install --frozen-lockfile' },
    ]
    for (const item of cases) {
      const ops = await boot({ worktrees: true })
      await commitFiles(ops.cwd, { 'package.json': MANIFEST, [item.lock]: 'lock\n' })
      const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dep-lock' })
      assert.equal(check.level, 'green', `${item.lock}: ${JSON.stringify(check)}`)
      assert.ok(check.detail.includes(item.install), `${item.lock} → ${item.install}: ${check.detail}`)
      assert.ok(check.detail.includes(item.lock), `${item.lock}: ${check.detail}`)
    }
  })
})

describe('T5-C2 · 未勾工作树 → 不显示依赖提示', () => {
  test('C2a 老调用方不传 worktree + 真有 lockfile → 仍是那条 gray，且没有一个 install 字样', async () => {
    const ops = await boot({ worktrees: true })
    await commitFiles(ops.cwd, { 'package.json': MANIFEST, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" })
    const check = checkOf(reportOf(await ops.call({
      op: 'guard.preflight',
      cwd: ops.cwd,
      tasks: [{ id: 'T1', scope: ['src'] }],
      acceptance: '所有任务 DONE',
    })))
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.detail, '未启用独立工作树，跳过')
    assert.equal(check.detail.includes('install'), false)
  })

  test('C2b 显式 worktree:false → 同样不提示', async () => {
    const ops = await boot({ worktrees: true })
    await commitFiles(ops.cwd, { 'package.json': MANIFEST, 'package-lock.json': 'lock\n' })
    const check = await worktreeCheck(ops, { worktree: false })
    assert.equal(check.level, 'gray', JSON.stringify(check))
    assert.equal(check.detail, '未启用独立工作树，跳过')
  })
})

describe('T5-C3 · 降级文案：不误报「需要 frozen install」', () => {
  test('C3a 有 package.json 无 lockfile → 说明依赖没冻结，不能依赖冻结安装', async () => {
    const ops = await boot({ worktrees: true })
    await commitFiles(ops.cwd, { 'package.json': MANIFEST })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dep-nolock' })
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.ok(check.detail.includes('没有锁文件'), check.detail)
    assert.ok(check.detail.includes('不能依赖冻结安装'), check.detail)
    assert.equal(check.detail.includes('--frozen-lockfile'), false, '没有锁就不许要求冻结安装：' + check.detail)
  })

  test('C3b 无 package.json → 没有任何安装提示（逐字等于历史绿灯）', async () => {
    const ops = await boot({ worktrees: true })
    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dep-none' })
    assert.equal(check.level, 'green', JSON.stringify(check))
    assert.equal(check.detail, '将使用 DSH 原生工作树池（.agents/worktrees，归档自动回收）')
    assert.equal(check.detail.includes('install'), false)
  })
})

describe('T5-C4 · 依赖提示只读', () => {
  test('C4a 探测前后 manifest / lockfile 逐字节不变，仓库仍干净，零 create', async () => {
    const ops = await boot({ worktrees: true })
    await commitFiles(ops.cwd, { 'package.json': MANIFEST, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" })
    const manifestBefore = readFileSync(join(ops.cwd, 'package.json'), 'utf8')
    const lockBefore = readFileSync(join(ops.cwd, 'pnpm-lock.yaml'), 'utf8')
    const statusBefore = await statusOf(ops.cwd)

    const check = await worktreeCheck(ops, { worktree: true, worktreeFrom: 'dev', runId: '20261203-dep-ro' })
    assert.ok(check.detail.includes('pnpm install --frozen-lockfile'), check.detail)

    assert.equal(readFileSync(join(ops.cwd, 'package.json'), 'utf8'), manifestBefore)
    assert.equal(readFileSync(join(ops.cwd, 'pnpm-lock.yaml'), 'utf8'), lockBefore)
    assert.equal(await statusOf(ops.cwd), statusBefore, '依赖探测在仓库里落了文件')
    assert.deepEqual(ops.worktreeCreates, [], '依赖探测调用了 worktrees.create')
  })
})

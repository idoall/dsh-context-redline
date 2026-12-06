/**
 * W06 · 冷启恢复与工作树目录被删除的防崩溃处理（`docs/23` §4.4 第 4 条、
 * `docs/24` §3 W06 行 / §4 矩阵第 6 行）。
 *
 * 为什么这些断言值得写。一个 DSH 工作树 run 的会话头永远停在**源项目**，
 * 真正的工作目录记在宿主的 `workingDirectory`（`workspace-root/change`）里：
 *
 *   1. 进程重启后 `agent/created` 再发一次，必须按 `effectiveCwdOf` 找到
 *      `created.path` 下的 L2 台账与 L1 卡，把规则、Side-Eval 和守卫重新挂上；
 *   2. 工作树目录被外部删除或归档回收时，**绝不**回落到 `headerCwd` 继续挂载
 *      ——那等于让督导在源仓库里执行（合同明文禁止的静默回落）；正确行为是
 *      什么都不挂、留一条可诊断的 warn，并让状态卡给出 `worktreeMissing`；
 *   3. 这个提前返回必须发生在子会话祖先解析之前，否则子会话会被错误地装上
 *      「源仓库里那个 run」的边界护栏；
 *   4. 状态卡多出的字段（`worktreeMode` / `worktreeBranch` / `worktreePath` /
 *      `worktreeMissing` / `merged`）只能是**纯读**，老台账的键集合逐字不变。
 *   5. 完工卡片的合并目标（`mergeTargets`）是同一类有 IO 的事实：只对**已完成**
 *      且有工作树的 run 探测，进行中的 run 一次 git 都不跑；`checkedOutAt` 只在
 *      该分支真的检出在某处时出现，绝不会以 `undefined` 的身份混进 wire 形状。
 *
 * 夹具全部是真的：真实临时 git 仓、真实 `git worktree add`、真实
 * `prepareGuardRun({ worktreeMode: 'dsh' })` + `finalizeDshWorktreeRun` 的
 * plugin-data 台账。「目录缺失」就是把 `created.path` 真删掉，不打桩。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, realpathSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'
import { finalizeDshWorktreeRun, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  SUPERVISOR_ANCHOR_STATE, attachedL1For, attachedSupervisorFor, forgetSessionAttachments, watchSessionGuards,
} from '../../src/host/goal-supervisor/attach'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type RunMeta } from '../../src/host/goal-supervisor/schema'
import { buildAnchorRecord, createRedlineAnchorStore } from '../../src/host/redline-anchor-store'
import { RUNTIME_ANCHOR_NAME } from '../../src/shared/redline-carrier'

/**
 * Every `repoFacts` probe, counted, with the directory it was asked about.
 *
 * The merge-target question is the one status read that shells out to git, so
 * "an in-flight run costs zero git calls" has to be MEASURED, not inferred from
 * a missing field: a naive implementation that probed unconditionally would
 * still return the same summary for an active run. The recorded directory is the
 * second half of the same question (R7 P1): the facts of a run belong to the
 * SOURCE project, never to the runtime checkout a session was moved into, and
 * `cwd` is the only place that difference is visible. The wrapper delegates to
 * the real implementation, so every fixture stays real.
 */
const gitProbes = vi.hoisted(() => ({ repoFacts: 0, cwds: [] as string[], fail: false }))
vi.mock('../../src/host/goal-supervisor/git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/host/goal-supervisor/git')>()
  return {
    ...actual,
    repoFacts: async (cwd: string) => {
      gitProbes.repoFacts += 1
      gitProbes.cwds.push(cwd)
      if (gitProbes.fail) throw new Error('the facts probe is broken')
      return await actual.repoFacts(cwd)
    },
  }
})

const run = promisify(execFile)

/** The real entry, as the harness loads it (one route registration, no config). */
const plugin = { name, inject, apply } as never

const roots: string[] = []
/** Every session id a test mounts, so the process-wide attachment maps stay clean. */
const sessions = new Set<string>()

afterEach(async () => {
  for (const id of sessions) forgetSessionAttachments(id)
  sessions.clear()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/**
 * A real repository with one commit on `main` (plus any extra local branches).
 *
 * `git worktree add` and `dirtyHashes` need a real HEAD; the merge-target probes
 * need real `refs/heads/main` / `refs/heads/dev`, so the initial branch is
 * renamed instead of depending on `init.defaultBranch`.
 */
async function gitRepo(branches: readonly string[] = []): Promise<string> {
  const cwd = await tempRoot('w06-repo-')
  await run('git', ['init', '-q'], { cwd })
  await run('git', ['config', 'user.email', 'w06@test'], { cwd })
  await run('git', ['config', 'user.name', 'w06'], { cwd })
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await run('git', ['add', '.'], { cwd })
  await run('git', ['commit', '-qm', 'base'], { cwd })
  await run('git', ['branch', '-M', 'main'], { cwd })
  for (const branch of branches) await run('git', ['branch', branch], { cwd })
  return cwd
}

async function headSha(cwd: string): Promise<string> {
  return (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

const CARD = {
  goal: '把 DSH 工作树冷启恢复接通',
  acceptance: '重启后规则与守卫全部恢复',
  discipline: '主会话只规划/分派/审查',
  tasks: 'T1 | 登记台账 | 文件存在',
} as const

/** Bind a prepared run to one session id, exactly what `attachSupervisor` records on mount. */
async function bindSession(ledgerRoot: string, sessionId: string): Promise<void> {
  const path = join(ledgerRoot, 'run.json')
  const meta = await readJson<Record<string, unknown>>(path)
  await writeFile(path, JSON.stringify({ ...meta, sessionId }, null, 2), 'utf8')
}

async function patchState(ledgerRoot: string, patch: (state: GuardState) => GuardState): Promise<void> {
  const path = join(ledgerRoot, 'tasks.json')
  await writeFile(path, JSON.stringify(patch(await readJson<GuardState>(path)), null, 2), 'utf8')
}

async function patchMeta(ledgerRoot: string, patch: (meta: RunMeta) => RunMeta): Promise<void> {
  const path = join(ledgerRoot, 'run.json')
  await writeFile(path, JSON.stringify(patch(await readJson<RunMeta>(path)), null, 2), 'utf8')
}

/** The ledger shape a finished run has: every task DONE, phase completed. */
async function completeRun(ledgerRoot: string): Promise<void> {
  await patchState(ledgerRoot, state => ({
    ...state,
    status: 'completed',
    activeTaskIds: [],
    tasks: state.tasks.map(task => ({ ...task, status: 'DONE' })),
  }))
  await patchMeta(ledgerRoot, meta => ({ ...meta, phase: 'completed' }))
}

/** One directory, with the macOS `/var` → `/private/var` aliasing resolved away. */
function realDir(path: string): string {
  return realpathSync(path)
}

/** The home the plugin's own services expose (`dshHomePath(...segments)`). */
function homePathOf(home: string): (...segments: string[]) => string {
  return (...segments: string[]) => join(home, ...segments)
}

interface DshRig {
  readonly sourceCwd: string
  readonly home: string
  readonly created: DshCreatedWorktree
  readonly runId: string
  readonly ledgerRoot: string
}

/**
 * A real `'dsh'` run whose checkout really exists.
 *
 * `prepareGuardRun(worktreeMode:'dsh')` only registers the run; the checkout is
 * created by the host, and `finalizeDshWorktreeRun` is the only place those four
 * fields are trusted. The pool lives OUTSIDE the repository (R4: never hard-code
 * `.agents/worktrees`).
 */
async function dshRig(runId: string): Promise<DshRig> {
  const sourceCwd = await gitRepo()
  const home = await tempRoot('w06-home-')
  const pool = await tempRoot('w06-pool-')
  const prepared = await prepareGuardRun(sourceCwd, {
    ...CARD,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: home,
    scopes: { T1: ['src/**'] },
    enforcement: 'enforce',
    runId,
  })
  const path = join(pool, 'checkout')
  await run('git', ['worktree', 'add', '-q', '-b', `guard/${runId}`, path, 'HEAD'], { cwd: sourceCwd })
  const created: DshCreatedWorktree = {
    path,
    branch: `guard/${runId}`,
    baseCommit: await headSha(sourceCwd),
    repositoryRoot: sourceCwd,
  }
  await finalizeDshWorktreeRun({ home, runId, created })
  return { sourceCwd, home, created, runId, ledgerRoot: prepared.root }
}

interface MergeRig extends DshRig {
  /** The worktree `dev` is checked out in (the "merge into dev" target). */
  readonly devWorktree: string
  /** The main repository, where `main` stays checked out. */
  readonly mainWorktree: string
}

/**
 * The shape a finished DSH run has when it offers a merge.
 *
 * `main` stays checked out in the main repository and `dev` lives in its own
 * linked worktree — the two rows the completion card has to tell apart, because
 * the host merges in the worktree each branch is actually checked out in.
 */
async function dshMergeRig(runId: string, options: { readonly devCheckedOut?: boolean } = {}): Promise<MergeRig> {
  const sourceCwd = await gitRepo(['dev'])
  const home = await tempRoot('w06-home-')
  const pool = await tempRoot('w06-pool-')
  const prepared = await prepareGuardRun(sourceCwd, {
    ...CARD,
    worktree: true,
    worktreeMode: 'dsh',
    dshHome: home,
    scopes: { T1: ['src/**'] },
    enforcement: 'enforce',
    runId,
  })
  const path = join(pool, 'checkout')
  await run('git', ['worktree', 'add', '-q', '-b', `guard/${runId}`, path, 'HEAD'], { cwd: sourceCwd })
  const devWorktree = join(pool, 'dev-checkout')
  if (options.devCheckedOut !== false) {
    await run('git', ['worktree', 'add', '-q', devWorktree, 'dev'], { cwd: sourceCwd })
  }
  const created: DshCreatedWorktree = {
    path,
    branch: `guard/${runId}`,
    baseCommit: await headSha(sourceCwd),
    repositoryRoot: sourceCwd,
  }
  await finalizeDshWorktreeRun({ home, runId, created })
  return { sourceCwd, home, created, runId, ledgerRoot: prepared.root, devWorktree, mainWorktree: sourceCwd }
}

// ── harnesses ────────────────────────────────────────────────────────────────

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
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (...args: unknown[]) => unknown): unknown }
}

/** One agent ctx: captures every prompt contribution, hook and tool guard. */
function agentHarness(surfaces: { section?: boolean, context?: boolean, tools?: boolean } = { section: true, context: true }): AgentHarness {
  const sections: Contribution[] = []
  const contexts: Contribution[] = []
  const hooks: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const guards: ((exec: Record<string, unknown>) => string | undefined)[] = []
  const systemPrompt = {
    ...(surfaces.section === true
      ? { section: (input: Contribution) => { sections.push(input); return () => undefined } }
      : {}),
    ...(surfaces.context === true
      ? { context: (input: Contribution) => { contexts.push(input); return () => undefined } }
      : {}),
  }
  const tools = surfaces.tools === true
    ? { guard(fn: (exec: Record<string, unknown>) => string | undefined) { guards.push(fn); return () => undefined } }
    : undefined
  const ctx = {
    get(name: string) {
      if (name === 'systemPrompt') return systemPrompt
      if (name === 'tools') return tools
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

function watcherHarness(
  services: Record<string, unknown>,
  warnOverride?: (message: string) => unknown,
): WatcherHarness {
  const created: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
  const warns: string[] = []
  const warn = warnOverride ?? ((message: string) => { warns.push(message) })
  const ctx = {
    get(name: string) { return services[name] },
    on(event: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
      if (event === 'agent/created') created.push(handler)
      return () => undefined
    },
    logger: {
      warn(message: string) {
        return warn(message)
      },
    },
  }
  return { ctx, created, warns }
}

function textOf(contribution: Contribution): string {
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Wait for a `setImmediate` branch (goal arming) without a fixed sleep. */
async function settled(done: () => boolean, budgetMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!done() && Date.now() - startedAt < budgetMs) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

/** Let any wrongly-scheduled mount happen, so a "zero mount" assertion is worth something. */
async function quiet(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

async function writeL1Card(
  home: string,
  sessionId: string,
  cwd: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const store = createRedlineAnchorStore({ get: () => homePathOf(home) })
  const record = buildAnchorRecord({
    sessionId,
    goal: '深色模式改造不漂移',
    acceptance: '375/430 无横向溢出',
    discipline: '出错先修正并复验',
    cwd,
    now: 1_700_000_000_000,
    ...overrides,
  })
  await store.write(record)
  return join(store.directory, sessionId + '.json')
}

const MERGED = {
  from: 'guard/20261129-w06-status',
  fromSha: 'a'.repeat(40),
  to: 'dev',
  toSha: 'b'.repeat(40),
  mergeSha: 'c'.repeat(40),
  at: 1_700_000_000_999,
  targetWorktreePath: '/pool/target-dev',
} as const

// ── A · 重启后 L2 恢复 ───────────────────────────────────────────────────────

describe('L2 cold start on a DSH worktree (docs/23 §4.4-4)', () => {
  test('A · a restarted L2 session re-attaches at the checkout, never at the source project', async () => {
    const rig = await dshRig('20261129-w06-l2-restart')
    const sessionId = 'w06-l2-restart'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)

    const agent = agentHarness()
    const face = { id: sessionId, session: { header: { cwd: rig.sourceCwd } }, ctx: agent.ctx }
    const goals = { creates: 0 }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      // The host moved this session into the checkout; the header never changes.
      workingDirectory: { get: () => rig.created.path },
      goals: { get: () => undefined, create: () => { goals.creates += 1 } },
      agents: { get: (id: string) => (id === sessionId ? face : undefined) },
    })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: face })

    // The mount directory is observable: the state block names the run directory
    // `attachSupervisor` was given. A source-project mount would name headerCwd.
    const block = agent.contexts.find(item => item.name === SUPERVISOR_ANCHOR_STATE)
    assert.ok(block !== undefined, 'the L2 dynamic state block must be re-registered')
    const stateText = textOf(block)
    assert.match(stateText, new RegExp(`运行目录：${escapeRegExp(rig.created.path)}`))
    assert.equal(stateText.includes(rig.sourceCwd), false, 'the source project must never be the run directory')
    assert.equal(agent.sections.some(item => item.name === RUNTIME_ANCHOR_NAME), true, 'the frozen card comes back')
    assert.ok(attachedSupervisorFor(sessionId, rig.runId) !== undefined, 'the run is attached')

    // `armSupervisorGoal` runs one `setImmediate` later, past the goal service's
    // own `agent/created` disarm.
    await settled(() => goals.creates > 0)
    assert.equal(goals.creates, 1, 'a restored run re-arms its goal exactly once')

    // No L1 card exists for this id: the L1 tier must mount nothing at all.
    assert.equal(attachedL1For(sessionId), undefined)
    assert.deepEqual(watcher.warns, [], 'a healthy restore warns about nothing')
  })

  // ── B · 重启后 L1 恢复 ────────────────────────────────────────────────────
  test('B · a restarted L1 rule session mounts its frozen card and Side-Eval from the checkout', async () => {
    const rig = await dshRig('20261129-w06-l1-restart')
    const sessionId = 'session-anchor-w06-l1'
    sessions.add(sessionId)
    await writeL1Card(rig.home, sessionId, rig.created.path, {
      worktreeBranch: `guard/${rig.runId}`,
      repositoryRoot: rig.sourceCwd,
    })

    const agent = agentHarness()
    const face = { id: sessionId, session: { header: { cwd: rig.sourceCwd } }, ctx: agent.ctx }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      workingDirectory: { get: () => rig.created.path },
    })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: face })

    const attached = attachedL1For(sessionId)
    assert.ok(attached !== undefined, 'the L1 card must come back')
    // The card keeps the checkout it was created in, including its branch.
    assert.equal(attached.anchor.cwd, rig.created.path)
    assert.equal(attached.anchor.worktreeBranch, `guard/${rig.runId}`)
    assert.equal(attached.anchor.repositoryRoot, rig.sourceCwd)
    assert.deepEqual({
      sections: agent.sections.map(item => item.name),
      sessionEvents: agent.hooks['session/event']?.length ?? 0,
      requestErrors: agent.hooks['agent/request-error']?.length ?? 0,
      turnStopping: agent.hooks['agent/turn-stopping']?.length ?? 0,
    }, {
      sections: [RUNTIME_ANCHOR_NAME],
      sessionEvents: 1,
      requestErrors: 1,
      turnStopping: 1,
    })
    assert.match(textOf(agent.sections[0]!), /^目标：深色模式改造不漂移/)
    assert.deepEqual(watcher.warns, [])
  })
})

// ── C · 目录被删：零静默回落 ─────────────────────────────────────────────────

describe('a deleted checkout never silently falls back to the source project', () => {
  test('C · a deleted checkout skips every mount instead of silently running in the source project', async () => {
    const rig = await dshRig('20261129-w06-missing')
    const l2 = 'w06-l2-missing'
    const child = 'w06-sub-missing'
    const l1 = 'session-anchor-w06-missing'
    for (const id of [l2, child, l1]) sessions.add(id)
    await bindSession(rig.ledgerRoot, l2)
    await writeL1Card(rig.home, l1, rig.created.path, { worktreeBranch: `guard/${rig.runId}` })
    // The real failure this card is about: the checkout was archived/collected.
    await rm(rig.created.path, { recursive: true, force: true })
    assert.equal(existsSync(rig.created.path), false, 'the fixture must really be gone')

    const parentAgent = agentHarness({ tools: true })
    const parentFace = { id: l2, session: { id: l2, header: { cwd: rig.sourceCwd } }, ctx: parentAgent.ctx }
    const childAgent = agentHarness({ tools: true })
    const childFace = {
      id: child,
      session: { id: child, header: { cwd: rig.sourceCwd, origin: 'subagent', parentSession: l2 } },
      ctx: childAgent.ctx,
    }
    const l1Agent = agentHarness({ tools: true })
    // This one is the "host forgot the moved directory" shape: its effective
    // directory is the header again, so only the CARD can name the lost checkout.
    const l1Face = { id: l1, session: { id: l1, header: { cwd: rig.sourceCwd } }, ctx: l1Agent.ctx }
    const goals = { creates: 0 }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      workingDirectory: {
        get: (session: { readonly id?: string }) => (session?.id === l1 ? rig.sourceCwd : rig.created.path),
      },
      goals: { get: () => undefined, create: () => { goals.creates += 1 } },
      agents: {
        get: (id: string) => (id === l2 ? parentFace : id === child ? childFace : id === l1 ? l1Face : undefined),
      },
    })
    watchSessionGuards(watcher.ctx as never)
    // The supervised main session, then its subagent: neither may mount, and the
    // subagent must NOT inherit the boundary of "the run in the source project".
    await watcher.created[0]!({ agent: parentFace })
    await watcher.created[0]!({ agent: childFace })
    await watcher.created[0]!({ agent: l1Face })
    await quiet()

    assert.equal(attachedSupervisorFor(l2, rig.runId), undefined, 'no supervisor mount')
    assert.equal(goals.creates, 0, 'no goal is armed')
    assert.equal(attachedL1For(l2), undefined)
    assert.equal(attachedL1For(child), undefined)
    assert.equal(attachedL1For(l1), undefined, 'the L1 card is not mounted either')
    // Zero prompt surfaces, zero listeners, zero tool guards on all three.
    for (const agent of [parentAgent, childAgent, l1Agent]) {
      assert.deepEqual(
        { sections: agent.sections.length, contexts: agent.contexts.length, guards: agent.guards.length, hooks: Object.keys(agent.hooks) },
        { sections: 0, contexts: 0, guards: 0, hooks: [] },
      )
    }
    // The skip is diagnosable, and it names the checkout that vanished.
    assert.equal(watcher.warns.length, 3, JSON.stringify(watcher.warns))
    assert.match(watcher.warns[0]!, new RegExp(`guard restore skipped for ${l2}: worktree ${escapeRegExp(rig.created.path)} is missing`))
    assert.match(watcher.warns[1]!, new RegExp(`for ${child}: worktree`))
    assert.match(watcher.warns[2]!, /L1 card/)
    assert.match(watcher.warns[2]!, new RegExp(escapeRegExp(rig.created.path)))
    assert.match(watcher.warns[2]!, /is missing/)
  })
})

// ── 状态卡字段（纯读）─────────────────────────────────────────────────────

describe('the status card carries the DSH worktree facts', () => {
  test('the status card carries the DSH worktree fields and flags a deleted checkout without losing the rest', async () => {
    const rig = await dshRig('20261129-w06-status')
    const sessionId = 'w06-status'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    // `state.merged` is written by the merge engine (W08); the status read only
    // has to carry it verbatim.
    await patchState(rig.ledgerRoot, state => ({ ...state, merged: MERGED }))

    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null)
    assert.equal(summary.worktreeMode, 'dsh')
    assert.equal(summary.worktreeBranch, `guard/${rig.runId}`)
    assert.equal(summary.worktreePath, rig.created.path)
    assert.deepEqual(summary.merged, MERGED)
    // `worktreeMissing` is decided by the IO caller, never by the pure summary.
    assert.equal('worktreeMissing' in summary, false)

    await rm(rig.created.path, { recursive: true, force: true })

    const after = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(after !== null, 'a missing checkout must still render its card')
    assert.equal(after.worktreeMissing, true)
    // The rest of the card survives: a deleted checkout is a warning, not a wipe.
    assert.equal(after.worktreeMode, 'dsh')
    assert.equal(after.worktreeBranch, `guard/${rig.runId}`)
    assert.equal(after.worktreePath, rig.created.path)
    assert.deepEqual(after.merged, MERGED)
    assert.equal(after.runId, rig.runId)
    assert.equal(after.total, 1)
    assert.equal(after.done, 0)
    assert.equal(after.goal, CARD.goal)
  })

  test('a legacy ledger keeps its exact key set and defaults the worktree mode to plugin', async () => {
    const cwd = await tempRoot('w06-legacy-')
    const home = await tempRoot('w06-legacy-home-')
    const runId = '20261129-w06-legacy'
    const root = join(cwd, 'docs', 'guard', runId)
    await mkdir(root, { recursive: true })
    const sessionId = 'w06-legacy'
    sessions.add(sessionId)

    const legacyState = (worktree: GuardState['worktree']): GuardState => ({
      version: GUARD_SCHEMA_VERSION,
      runId,
      goal: '老台账的目标',
      acceptance: '老台账的验收',
      discipline: '老台账的纪律',
      goalHash: 'h',
      tasks: [
        {
          id: 'T1', title: '一', status: 'IN_PROGRESS', scope: ['src/**'], dependsOn: [], acceptance: ['文件存在'],
          probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0,
          baselineDirty: {},
        },
      ],
      activeTaskIds: ['T1'],
      parallel: 1,
      enforcement: 'warn-only',
      worktree,
      milestoneEvery: 3,
      status: 'active',
      createdAt: 1,
      updatedAt: 5,
    })
    const legacyMeta: RunMeta = {
      version: GUARD_SCHEMA_VERSION,
      runId,
      sessionId,
      epoch: 1,
      goalHash: 'h',
      phase: 'running',
      setup: { goal: false, anchors: false, guard: false, firstMessage: false },
      mirror: { mode: 'auto' },
      createdAt: 1,
      updatedAt: 5,
    }
    await writeFile(join(root, 'run.json'), JSON.stringify(legacyMeta), 'utf8')

    // 1. An in-place legacy run: not one byte of key shape may change.
    await writeFile(join(root, 'tasks.json'), JSON.stringify(legacyState({ enabled: false })), 'utf8')
    const plain = await findSupervisorRun(cwd, sessionId, home)
    assert.ok(plain !== null)
    assert.deepEqual(Object.keys(plain).sort(), [
      'currentTaskId', 'done', 'enforcement', 'goal', 'parallel', 'pendingRequests',
      'phase', 'runId', 'status', 'tasks', 'total', 'trajectory', 'updatedAt',
    ])
    assert.equal('worktreeMode' in plain, false)
    assert.equal('worktreePath' in plain, false)
    assert.equal('merged' in plain, false)

    // 2. A historical plugin worktree run: the mode is inferred, never invented.
    const pluginPath = join(cwd, '.guard', 'worktrees', runId)
    await writeFile(join(root, 'tasks.json'), JSON.stringify(legacyState({
      enabled: true,
      path: pluginPath,
      branch: `guard/${runId}`,
    })), 'utf8')
    const plugin = await findSupervisorRun(cwd, sessionId, home)
    assert.ok(plugin !== null)
    assert.equal(plugin.worktreeMode, 'plugin')
    assert.equal(plugin.worktreePath, pluginPath)
    assert.equal(plugin.worktreeBranch, `guard/${runId}`)
    assert.equal('merged' in plugin, false)
    // The declared plugin checkout was never created in this fixture, and the card
    // says so. Both modes are asked (`docs/23` §4.4-4 does not restrict the rule
    // to `'dsh'`): a plugin checkout can be archived or retargeted exactly like a
    // host one, and "the directory is not there" is the same read-only warning
    // either way. What stays unchanged is the MODE: inferred from the ledger,
    // never invented (R7 P1 widened this probe, it did not soften it).
    assert.equal(plugin.worktreeMissing, true)
    assert.equal(plugin.worktreeMode, 'plugin', 'the warning must not rewrite the mode')
  })
})

// ── 完工卡片的合并目标（docs/23 §4.6-2）──────────────────────────────────────

describe('the completion card\'s merge targets (docs/23 §4.6-2)', () => {
  test('a finished DSH run advertises the branches a human can merge into, with their checkouts', async () => {
    const rig = await dshMergeRig('20261129-w06-targets')
    const sessionId = 'w06-targets'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null)
    // `master` does not exist in this repository, so it is not offered: a button
    // whose merge is guaranteed to fail is worse than no button.
    // T3: the branch this run was started from (`main`, the fixture HEAD) leads.
    const origin = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rig.sourceCwd })).stdout.trim()
    assert.deepEqual(summary.mergeTargets?.map(target => target.branch), [origin, ...['dev', 'main'].filter(branch => branch !== origin)])
    const dev = summary.mergeTargets.find(target => target.branch === 'dev')
    const main = summary.mergeTargets.find(target => target.branch === 'main')
    assert.ok(dev !== undefined)
    assert.ok(main !== undefined)
    // Each target names the worktree it is checked out in — that is what decides
    // whether the host merges in place or through the no-checkout CAS path.
    assert.equal(realDir(dev.checkedOutAt!), realDir(rig.devWorktree))
    assert.equal(realDir(main.checkedOutAt!), realDir(rig.mainWorktree))
    assert.deepEqual(Object.keys(dev).sort(), ['branch', 'checkedOutAt'])
    assert.deepEqual(Object.keys(main).sort(), ['branch', 'checkedOutAt'])
  })

  test('an in-flight run pays for zero git probes and advertises no merge target', async () => {
    const rig = await dshMergeRig('20261129-w06-targets-active')
    const sessionId = 'w06-targets-active'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)

    gitProbes.repoFacts = 0
    const active = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(active !== null)
    assert.equal('mergeTargets' in active, false)
    assert.equal(active.status, 'active')
    // The card polls this read every few seconds; a plain git probe per poll is
    // exactly the cost this gate exists to remove.
    assert.equal(gitProbes.repoFacts, 0, 'an active run must not shell out to git')

    // …and the counter is proven to count, so the zero above is not a dead stub.
    await completeRun(rig.ledgerRoot)
    const done = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.equal(gitProbes.repoFacts, 1, 'a completed run probes exactly once')
    // T3: `main` (this fixture's HEAD) leads, then the historical targets.
    const origin = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rig.sourceCwd })).stdout.trim()
    assert.deepEqual(done?.mergeTargets?.map(target => target.branch), [origin, ...['dev', 'main'].filter(branch => branch !== origin)])
  })

  test('a finished ledger outside any repository keeps its card and offers no merge target', async () => {
    const cwd = await tempRoot('w06-nogit-')
    const home = await tempRoot('w06-nogit-home-')
    const runId = '20261129-w06-nogit'
    const root = join(cwd, 'docs', 'guard', runId)
    await mkdir(root, { recursive: true })
    const sessionId = 'w06-nogit'
    sessions.add(sessionId)
    const state: GuardState = {
      version: GUARD_SCHEMA_VERSION,
      runId,
      goal: '非 git 目录里的完工台账',
      acceptance: '卡片照常渲染',
      discipline: '不崩',
      goalHash: 'h',
      tasks: [
        {
          id: 'T1', title: '一', status: 'DONE', scope: ['src/**'], dependsOn: [], acceptance: ['文件存在'],
          probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0,
          baselineDirty: {},
        },
      ],
      activeTaskIds: [],
      parallel: 1,
      enforcement: 'warn-only',
      worktree: { enabled: true, mode: 'dsh', pending: false, path: cwd, branch: `guard/${runId}` },
      milestoneEvery: 3,
      status: 'completed',
      createdAt: 1,
      updatedAt: 9,
    }
    const meta: RunMeta = {
      version: GUARD_SCHEMA_VERSION,
      runId,
      sessionId,
      epoch: 1,
      goalHash: 'h',
      phase: 'completed',
      setup: { goal: true, anchors: true, guard: true, firstMessage: true, worktree: true },
      mirror: { mode: 'auto' },
      createdAt: 1,
      updatedAt: 9,
    }
    await writeFile(join(root, 'tasks.json'), JSON.stringify(state), 'utf8')
    await writeFile(join(root, 'run.json'), JSON.stringify(meta), 'utf8')

    gitProbes.repoFacts = 0
    const summary = await findSupervisorRun(cwd, sessionId, home)
    assert.ok(summary !== null, 'an unusable checkout never drops the summary')
    // The declared checkout is a plain directory: it is not a checkout at all, so
    // it is decided by `checkoutUsability` (a realpath + a `.git` access) BEFORE
    // any facts probe. Asking git about facts of a directory that is not even a
    // checkout is the expense this gate removes — and, since R7 P1, it is also the
    // only way a foreign repository could ever reach the card.
    assert.equal(gitProbes.repoFacts, 0, 'a checkout that is not a checkout is decided without asking for facts')
    assert.equal('mergeTargets' in summary, false)
    // Everything else on the card is still there.
    assert.equal(summary.runId, runId)
    assert.equal(summary.status, 'completed')
    assert.equal(summary.done, 1)
    assert.equal(summary.total, 1)
    assert.equal(summary.worktreeMode, 'dsh')
    assert.equal(summary.worktreePath, cwd)
    assert.equal(summary.worktreeMissing, true, 'and the card says why there is nothing to merge')
  })

  test('a throwing facts probe never drops the card (the read must degrade, not vanish)', async () => {
    const rig = await dshMergeRig('20261129-w06-targets-boom')
    const sessionId = 'w06-targets-boom'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    gitProbes.repoFacts = 0
    gitProbes.fail = true
    try {
      const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
      assert.ok(summary !== null, 'a probe that throws is "no targets", never "no card"')
      assert.equal(gitProbes.repoFacts, 1, 'the probe really ran and really threw')
      assert.equal('mergeTargets' in summary, false)
      assert.equal('worktreeMissing' in summary, false, 'a healthy checkout stays healthy')
      assert.equal(summary.status, 'completed')
      assert.equal(summary.runId, rig.runId)
    } finally {
      gitProbes.fail = false
    }
  })

  // M8：状态卡每 3 秒轮询一次。已建树 run 的目录被删掉后，`worktreeMissing` 已经是
  // 结论，再为"合并目标"跑一遍 `repoFacts`（一串 git 子进程）纯属白烧；而且那棵树上
  // 也不可能再合并任何东西。
  test('N6.9b a completed run whose checkout is gone pays for zero git probes', async () => {
    const rig = await dshMergeRig('20261129-w06-targets-gone')
    const sessionId = 'w06-targets-gone'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    // The checkout was archived/removed behind our back.
    await rm(rig.created.path, { recursive: true, force: true })

    gitProbes.repoFacts = 0
    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null, 'a missing checkout must still render its card')
    assert.equal(summary.worktreeMissing, true)
    assert.equal(gitProbes.repoFacts, 0, 'a missing checkout must not shell out to git for merge targets')
    assert.equal('mergeTargets' in summary, false, 'and it must not advertise a target it cannot merge')
  })

  test('a target that is checked out nowhere omits the key instead of writing undefined', async () => {
    const rig = await dshMergeRig('20261129-w06-targets-unchecked', { devCheckedOut: false })
    const sessionId = 'w06-targets-unchecked'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null)
    // T3: the run started on `main`, so it leads; `dev` still follows, unchecked-out.
    const origin = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rig.mainWorktree })).stdout.trim()
    assert.deepEqual(summary.mergeTargets?.map(target => target.branch), [origin, ...['dev', 'main'].filter(branch => branch !== origin)])
    const dev = summary.mergeTargets.find(target => target.branch === 'dev')
    assert.ok(dev !== undefined)
    // `dev` exists but no worktree has it checked out: the card must know that
    // (it merges through the CAS path), and the wire shape must stay clean.
    assert.deepEqual(Object.keys(dev).sort(), ['branch'])
    assert.equal('checkedOutAt' in dev, false)
    assert.equal(dev.checkedOutAt, undefined)
    const main = summary.mergeTargets.find(target => target.branch === 'main')
    assert.equal(realDir(main!.checkedOutAt!), realDir(rig.mainWorktree))
  })
})

// ── R7 P1：状态卡的事实必须来自源项目，而不是运行时检出 ──────────────────────

describe('the status card never lets a runtime checkout speak for the project (R7 P1)', () => {
  /**
   * A run whose checkout path now points at ANOTHER repository.
   *
   * This is the exact shape of the defect: `stat` follows a symlink, so a
   * retargeted checkout looked "present", and the completion card then read the
   * FOREIGN repository's `dev`/`main` and offered them as merge targets — a card
   * stating facts about a repository this run has nothing to do with. The foreign
   * fixture deliberately carries the same two branch names, so "no merge target"
   * cannot pass because the other repository happened to be empty.
   */
  test('N6.9a a completed run whose checkout was retargeted at another repository reports worktreeMissing and no merge target', async () => {
    const rig = await dshMergeRig('20261129-n69a')
    const sessionId = 'n69a'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    const foreign = await gitRepo(['dev'])
    const foreignBranches = (await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: foreign }))
      .stdout.split('\n').map(line => line.trim()).filter(line => line !== '').sort()
    assert.deepEqual(foreignBranches, ['dev', 'main'], 'the foreign repository really has the branches a naive card would offer')
    assert.notEqual(realDir(foreign), realDir(rig.sourceCwd), 'and it is a different repository')

    await rm(rig.created.path, { recursive: true, force: true })
    symlinkSync(foreign, rig.created.path)
    assert.equal(realDir(rig.created.path), realDir(foreign), 'the runtime checkout is another repository now')

    gitProbes.repoFacts = 0
    gitProbes.cwds.length = 0
    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null, 'a retargeted checkout must still render its card')
    // The run promised a checkout of ITS OWN repository; a checkout of a foreign
    // one is not "present", it is unusable, and the card must say so.
    assert.equal(summary.worktreeMissing, true, 'another repository is not this run\'s checkout')
    assert.equal('mergeTargets' in summary, false, 'and the foreign dev/main must never be offered')
    assert.equal(gitProbes.repoFacts, 0, 'an unusable checkout costs zero facts probes')
    assert.equal(gitProbes.cwds.length, 0)
    // The rest of the card survives: a broken checkout is a warning, not a wipe.
    assert.equal(summary.worktreeMode, 'dsh')
    assert.equal(summary.worktreeBranch, `guard/${rig.runId}`)
    assert.equal(summary.worktreePath, rig.created.path)
    assert.equal(summary.status, 'completed')
  })

  test('N6.9c an intact checkout reports no worktreeMissing and takes its merge targets from the SOURCE project', async () => {
    const rig = await dshMergeRig('20261129-n69c')
    const sessionId = 'n69c'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await completeRun(rig.ledgerRoot)

    gitProbes.repoFacts = 0
    gitProbes.cwds.length = 0
    const summary = await findSupervisorRun(rig.created.path, sessionId, rig.home)
    assert.ok(summary !== null)
    assert.equal('worktreeMissing' in summary, false, 'an intact checkout must not be flagged missing')
    assert.equal(gitProbes.repoFacts, 1, 'a completed run probes the facts exactly once')
    // The question is about the PROJECT. Answering it by looking at the checkout
    // is what let a retargeted symlink write a foreign repository's branches onto
    // this card; the recorded directory is where that difference shows up.
    assert.equal(realDir(gitProbes.cwds[0]!), realDir(rig.sourceCwd), 'the facts were read from the source project')
    // T3: origin first (`main` is this fixture's HEAD), historical targets after it.
    const origin = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rig.sourceCwd })).stdout.trim()
    assert.deepEqual(summary.mergeTargets?.map(target => target.branch), [origin, ...['dev', 'main'].filter(branch => branch !== origin)])
    const dev = summary.mergeTargets.find(target => target.branch === 'dev')
    const main = summary.mergeTargets.find(target => target.branch === 'main')
    assert.equal(realDir(dev!.checkedOutAt!), realDir(rig.devWorktree))
    assert.equal(realDir(main!.checkedOutAt!), realDir(rig.mainWorktree))
  })
})

// ── N7.7：plugin 模式 worktree run 的 owner 不是检出本身 ─────────────────────

/**
 * A `'plugin'` worktree run that really completed.
 *
 * This is the layout the R7 P1 fix missed. `prepareGuardRun({worktreeMode:'plugin'})`
 * creates `<repo>/.guard/worktrees/<runId>` and records it in `meta.workspace`
 * — the checkout ITSELF — and never writes `sourceWorkspace`. The historical
 * owner expression (`sourceWorkspace ?? workspace ?? cwd`) therefore resolved to
 * the checkout, and `checkoutUsability(owner, path)` compared one directory with
 * itself: an intact tree and a tree swapped for another repository both answered
 * `'ok'`, so `worktreeMissing` never fired and the foreign `dev`/`main` reached
 * the completion card.
 *
 * The fixture is real in every part: a real temporary repository, a real
 * `git worktree add` for the run, a real `guard/<runId>` branch, and the
 * retarget is a real symlink at another real repository.
 */
interface PluginRig {
  readonly sourceCwd: string
  readonly home: string
  readonly checkout: string
  readonly ledgerRoot: string
  readonly runId: string
  /** The worktree `dev` is checked out in — a real merge-target fact of the source project. */
  readonly devWorktree: string
}

async function pluginRig(runId: string): Promise<PluginRig> {
  const sourceCwd = await gitRepo(['dev'])
  const home = await tempRoot('w06-n77-home-')
  const prepared = await prepareGuardRun(sourceCwd, {
    ...CARD,
    worktree: true,
    worktreeMode: 'plugin',
    dshHome: home,
    scopes: { T1: ['src/**'] },
    enforcement: 'enforce',
    runId,
  })
  const checkout = prepared.worktreePath
  assert.ok(checkout !== undefined && existsSync(checkout), 'the plugin worktree really exists')
  const devWorktree = join(await tempRoot('w06-n77-dev-'), 'dev-checkout')
  await run('git', ['worktree', 'add', '-q', devWorktree, 'dev'], { cwd: sourceCwd })
  return { sourceCwd, home, checkout, ledgerRoot: prepared.root, runId, devWorktree }
}

interface SupervisorChannel {
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>
  readonly live: { cwd: string | undefined }
  readonly sessionId: string
}

/** One route the real entry registered on the fake `connection` service. */
interface CapturedSupervisorRoute {
  readonly path: string
  fetch(request: Request): Promise<Response>
}

/**
 * The real entry over a live session, for `guard.supervisor` only.
 *
 * The one piece of live state a supervised session really has: the header keeps
 * naming the SOURCE project forever, and `workingDirectory` names where the run
 * actually works. `guard.supervisor` reads that pair through `effectiveCwdOf`,
 * which is why the defect was invisible to every fixture that called
 * `findSupervisorRun` directly.
 */
async function supervisorChannel(input: {
  readonly home: string
  readonly sourceCwd: string
}): Promise<SupervisorChannel> {
  const ctx = new Context()
  const routes: CapturedSupervisorRoute[] = []
  const live: { cwd: string | undefined } = { cwd: undefined }
  ctx.provide('connection', {
    fetch: {
      register(route: CapturedSupervisorRoute) {
        routes.push(route)
        return () => {}
      },
    },
  })
  ctx.provide('dshHomePath', homePathOf(input.home))
  ctx.provide('sessionQuery', { async listEvents() { return [{ type: 'turn/start' }, { type: 'turn/end' }] } })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const session = createSession(ctx, undefined, { meta: { cwd: input.sourceCwd } })
  const sessionId = session.id as unknown as string
  const agent = { id: sessionId, session, ctx }
  ctx.provide('agents', { get: (id: string) => (id === sessionId ? agent : undefined) })
  ctx.provide('workingDirectory', { get: () => live.cwd, async set() { return undefined } })
  await ctx.plugin(plugin, {} as never)
  const route = routes.find(entry => entry.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(route !== undefined, 'the real host plugin registered its redline route')
  return {
    live,
    sessionId,
    async call(body: Record<string, unknown>) {
      const response = await route.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200)
      return await response.json() as Record<string, unknown>
    },
  }
}

function summaryValue(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const summary = reply.value
  assert.ok(summary !== null && typeof summary === 'object', 'the run renders a summary')
  return summary as Record<string, unknown>
}

/** A completed plugin run, mounted on a live session whose header is the SOURCE project. */
async function livePluginRun(runId: string): Promise<{ rig: PluginRig, channel: SupervisorChannel }> {
  const rig = await pluginRig(runId)
  const channel = await supervisorChannel({ home: rig.home, sourceCwd: rig.sourceCwd })
  sessions.add(channel.sessionId)
  await bindSession(rig.ledgerRoot, channel.sessionId)
  await completeRun(rig.ledgerRoot)
  channel.live.cwd = rig.checkout
  return { rig, channel }
}

describe('a plugin worktree run is owned by its SOURCE project, not by its checkout (N7.7)', () => {
  test('N7.7 plugin 模式完工 run 的检出被换成异仓：worktreeMissing 为真、不报异仓合并目标', async () => {
    const { rig, channel } = await livePluginRun('20261130-n77')
    assert.equal(await channel.call({ op: 'guard.supervisor', sessionId: channel.sessionId }).then(reply => reply.ok), true)

    const foreign = await gitRepo(['dev'])
    const alienBranches = (await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: foreign }))
      .stdout.split('\n').map(line => line.trim()).filter(line => line !== '').sort()
    assert.deepEqual(alienBranches, ['dev', 'main'], 'the alien repository really offers the branches a naive card would take')
    assert.notEqual(realDir(foreign), realDir(rig.sourceCwd), 'and it is a different repository')

    await rm(rig.checkout, { recursive: true, force: true })
    symlinkSync(foreign, rig.checkout)
    assert.equal(realDir(rig.checkout), realDir(foreign), 'the runtime checkout is another repository now')

    gitProbes.repoFacts = 0
    gitProbes.cwds.length = 0
    const summary = summaryValue(await channel.call({ op: 'guard.supervisor', sessionId: channel.sessionId }))
    assert.equal(summary.worktreeMissing, true, 'another repository is not this run’s checkout')
    assert.equal('mergeTargets' in summary, false, 'and the foreign dev/main must never be offered')
    assert.equal(gitProbes.repoFacts, 0, 'an unusable checkout costs zero facts probes')
    assert.equal(gitProbes.cwds.length, 0)
    // The card survives the damage: this is a warning, not a wipe.
    assert.equal(summary.status, 'completed')
    assert.equal(summary.worktreePath, rig.checkout)
  })

  test('N7.7b 同一 run 检出正常时仍绿', async () => {
    const { rig, channel } = await livePluginRun('20261130-n77b')

    gitProbes.repoFacts = 0
    gitProbes.cwds.length = 0
    const summary = summaryValue(await channel.call({ op: 'guard.supervisor', sessionId: channel.sessionId }))
    assert.equal('worktreeMissing' in summary, false, 'an intact checkout must not be flagged missing')
    assert.equal(gitProbes.repoFacts, 1, 'a completed run probes the facts exactly once')
    assert.equal(realDir(gitProbes.cwds[0]!), realDir(rig.sourceCwd), 'the facts were read from the SOURCE project')
    // T3: `main` (this fixture's HEAD) leads; the historical targets follow.
    const origin = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rig.sourceCwd })).stdout.trim()
    assert.deepEqual(
      summary.mergeTargets ? (summary.mergeTargets as { branch: string }[]).map(target => target.branch) : undefined,
      [origin, ...['dev', 'main'].filter(branch => branch !== origin)],
    )
    const targets = summary.mergeTargets as { readonly branch: string, readonly checkedOutAt?: string }[]
    const dev = targets.find(target => target.branch === 'dev')
    const main = targets.find(target => target.branch === 'main')
    assert.equal(realDir(dev!.checkedOutAt!), realDir(rig.devWorktree), 'dev is checked out in its own worktree')
    assert.equal(realDir(main!.checkedOutAt!), realDir(rig.sourceCwd), 'main is checked out in the source project')
  })

  test('N7.7c 不传 ownerCwd 的旧调用形状逐字节不变', async () => {
    const rig = await pluginRig('20261130-n77c')
    sessions.add('n77c-direct')
    await bindSession(rig.ledgerRoot, 'n77c-direct')
    await completeRun(rig.ledgerRoot)

    // The shape a caller that knows the owner gets: no damage, real targets.
    const owned = await findSupervisorRun(rig.checkout, 'n77c-direct', rig.home, rig.sourceCwd)
    assert.ok(owned !== null)
    assert.equal('worktreeMissing' in owned, false)

    // The historical three-argument call must answer EXACTLY what it answers
    // today: the same key set, and the owner still taken from the ledger's
    // `workspace` (a plugin run records its checkout there). That is the defect
    // N7.7 fixes for the channel — pinned so the new parameter is additive only.
    const foreign = await gitRepo()
    const alienBranches = (await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: foreign }))
      .stdout.split('\n').map(line => line.trim()).filter(line => line !== '').sort()
    assert.deepEqual(alienBranches, ['main'], 'the replacement repository has only its own main')
    await rm(rig.checkout, { recursive: true, force: true })
    symlinkSync(foreign, rig.checkout)

    gitProbes.repoFacts = 0
    gitProbes.cwds.length = 0
    const legacy = await findSupervisorRun(rig.checkout, 'n77c-direct', rig.home)
    assert.ok(legacy !== null)
    assert.deepEqual(
      Object.keys(legacy).sort(),
      Object.keys(owned).sort(),
      'omitting ownerCwd keeps the historical summary shape',
    )
    assert.equal('worktreeMissing' in legacy, false, 'the legacy call keeps its old verdict')
    assert.deepEqual(
      legacy.mergeTargets?.map(target => target.branch),
      ['main'],
      'and its old owner (the ledger workspace) — unchanged, even though it is the defect the channel no longer commits',
    )
    assert.equal(gitProbes.repoFacts, 1)
    assert.equal(realDir(gitProbes.cwds[0]!), realDir(rig.checkout), 'the legacy owner really is the checkout')
  })
})

// ── 负例：plugin 模式仍在、旧宿主仍在、warn 不抛 ──────────────────────────────

describe('negative paths (W06)', () => {
  test('a historical plugin worktree still attaches at its existing checkout', async () => {
    const sourceCwd = await gitRepo()
    const home = await tempRoot('w06-plugin-home-')
    const runId = '20261129-w06-plugin'
    const prepared = await prepareGuardRun(sourceCwd, { ...CARD, worktree: true, dshHome: home, runId })
    assert.equal(prepared.worktreeMode, undefined, 'no mode recorded keeps the historical plugin meaning')
    const checkout = prepared.worktreePath
    assert.ok(checkout !== undefined && existsSync(checkout), 'the plugin worktree really exists')
    const sessionId = 'w06-plugin-mode'
    sessions.add(sessionId)
    await bindSession(prepared.root, sessionId)

    const agent = agentHarness()
    const face = { id: sessionId, session: { header: { cwd: sourceCwd } }, ctx: agent.ctx }
    const goals = { creates: 0 }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(home),
      workingDirectory: { get: () => checkout },
      goals: { get: () => undefined, create: () => { goals.creates += 1 } },
      agents: { get: (id: string) => (id === sessionId ? face : undefined) },
    })
    watchSessionGuards(watcher.ctx as never)
    await watcher.created[0]!({ agent: face })

    const block = agent.contexts.find(item => item.name === SUPERVISOR_ANCHOR_STATE)
    assert.ok(block !== undefined)
    assert.match(textOf(block), new RegExp(`运行目录：${escapeRegExp(checkout)}`))
    assert.ok(attachedSupervisorFor(sessionId, runId) !== undefined, 'the historical path still mounts')
    await settled(() => goals.creates > 0)
    assert.equal(goals.creates, 1)
    assert.deepEqual(watcher.warns, [])
  })

  test('a host without a working-directory service keeps the old cold-start path', async () => {
    const cwd = await tempRoot('w06-legacy-host-')
    await run('git', ['init', '-q'], { cwd })
    await run('git', ['config', 'user.email', 'w06@test'], { cwd })
    await run('git', ['config', 'user.name', 'w06'], { cwd })
    await writeFile(join(cwd, 'README.md'), 'base\n')
    await run('git', ['add', '.'], { cwd })
    await run('git', ['commit', '-qm', 'base'], { cwd })
    const home = await tempRoot('w06-legacy-host-home-')

    const mount = async (runId: string, sessionId: string, workingDirectory?: unknown): Promise<AgentHarness> => {
      sessions.add(sessionId)
      const prepared = await prepareGuardRun(cwd, { ...CARD, dshHome: home, runId })
      await bindSession(prepared.root, sessionId)
      const agent = agentHarness()
      const face = { id: sessionId, session: { header: { cwd } }, ctx: agent.ctx }
      const goals = { creates: 0 }
      const watcher = watcherHarness({
        dshHomePath: homePathOf(home),
        ...(workingDirectory === undefined ? {} : { workingDirectory }),
        goals: { get: () => undefined, create: () => { goals.creates += 1 } },
        agents: { get: (id: string) => (id === sessionId ? face : undefined) },
      })
      watchSessionGuards(watcher.ctx as never)
      await watcher.created[0]!({ agent: face })
      const block = agent.contexts.find(item => item.name === SUPERVISOR_ANCHOR_STATE)
      assert.ok(block !== undefined, 'an older host still mounts the run')
      assert.match(textOf(block), new RegExp(`运行目录：${escapeRegExp(cwd)}`))
      await settled(() => goals.creates > 0)
      assert.equal(goals.creates, 1)
      assert.deepEqual(watcher.warns, [])
      return agent
    }

    // The service is absent …
    await mount('20261129-w06-old-host', 'w06-old-host')
    // … and a service that throws must degrade exactly the same way.
    await mount('20261129-w06-broken-host', 'w06-broken-host', { get: () => { throw new Error('boom') } })
  })

  test('a throwing logger cannot reject the cold start', async () => {
    const rig = await dshRig('20261129-w06-warn-throws')
    const sessionId = 'w06-warn-throws'
    sessions.add(sessionId)
    await bindSession(rig.ledgerRoot, sessionId)
    await rm(rig.created.path, { recursive: true, force: true })

    const agent = agentHarness()
    const face = { id: sessionId, session: { header: { cwd: rig.sourceCwd } }, ctx: agent.ctx }
    const watcher = watcherHarness({
      dshHomePath: homePathOf(rig.home),
      workingDirectory: { get: () => rig.created.path },
    }, () => { throw new Error('logger is broken') })
    watchSessionGuards(watcher.ctx as never)
    await assert.doesNotReject(async () => { await watcher.created[0]!({ agent: face }) })
    // The failure still must not turn into a mount on the source project.
    assert.equal(attachedSupervisorFor(sessionId, rig.runId), undefined)
    assert.deepEqual({ sections: agent.sections.length, hooks: Object.keys(agent.hooks) }, { sections: 0, hooks: [] })
    assert.deepEqual(watcher.warns, [], 'the warning sink itself threw; nothing was recorded')
  })
})

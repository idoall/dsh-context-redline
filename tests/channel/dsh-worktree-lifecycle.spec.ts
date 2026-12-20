/**
 * W04 · `control.start` 的 DSH 工作树 7 步原子编排（`docs/23` §4.3，`docs/24` §4 第 2/4/5 行）。
 *
 * 为什么这些断言值得写：宿主 `worktrees.create` 会把会话真正搬进新检出，所以
 *
 *   1. 能力探测必须发生在**任何**会话副作用之前（缺 `worktrees` 时零建会话）；
 *   2. 顺序必须是 `permissionPresets.set` → `worktrees.create` →
 *      `finalizeDshWorktreeRun` → `attachSupervisor(created.path)` → `followup`
 *      → `armSupervisorGoal`：早一步绑定督导就会让 Turn 1 跑在源仓库，晚一步
 *      设权限就会让第一条消息撞上旧沙箱策略；
 *   3. `worktrees.create` 失败必须落 `setup-failed(step:'worktree')` 并**绝不**
 *      发首条消息/激活 goal，否则留下半挂僵尸会话；
 *   4. 重试与冷恢复只能复用已落盘的工作树（幂等），绝不二次 create 撞
 *      `WORKTREE_ALREADY_EXISTS`。
 *
 * 台账部分用**真实临时 git 仓库 + 真实 plugin-data 台账**（`prepareGuardRun`），
 * 工作树用真实 `git worktree add` 造在仓库之外的池里（宿主也是这样，R4 禁止硬编码
 * `.agents/worktrees`）。编排本身用注入接缝记录顺序，注入的 `finalizeWorktree` /
 * `markSetupFailed` 会**再委托真实实现**，所以落盘断言仍然是真判据。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  authorizeCarrier,
  carrierConfigFingerprint,
  carrierContentFingerprint,
  createCarrierPreview,
  type CarrierConfirmedConfig,
  type CarrierExecutionInput,
  type CarrierOperation,
} from '../../src/shared/redline-carrier'
import type { DshCreatedWorktree } from '../../src/host/dsh-worktree'
import { finalizeDshWorktreeRun, markSetupFailed, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import type { GuardState, RunMeta } from '../../src/host/goal-supervisor/schema'
import { attachSupervisor } from '../../src/host/goal-supervisor/attach'
import { harnessHomeOf } from '../../src/host/goal-supervisor/run-location'
import {
  createRedlineSessionControl,
  type CarrierSessionControlContext,
  type CarrierSessionControlOptions,
  type CarrierSessionRequest,
  type CarrierStartResult,
} from '../../src/host/redline-session-control'
import { requestOf } from '../../src/host/redline-carrier-recovery'

const run = promisify(execFile)

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** 真实仓库：`worktree add` / `dirtyHashes` 都需要真的 HEAD 与真的干净树。 */
async function gitRepo(): Promise<string> {
  const cwd = await tempRoot('w04-repo-')
  await run('git', ['init', '-q'], { cwd })
  await run('git', ['config', 'user.email', 'w04@test'], { cwd })
  await run('git', ['config', 'user.name', 'w04'], { cwd })
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await run('git', ['add', '.'], { cwd })
  await run('git', ['commit', '-qm', 'base'], { cwd })
  // A real base branch, so `dshWorktree.from` can be passed through verbatim.
  await run('git', ['branch', '-q', 'dev'], { cwd })
  return cwd
}

async function headSha(cwd: string): Promise<string> {
  return (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
}

/**
 * The directory a live session's header really names (`docs/23` §1.2 R4).
 *
 * `'root'` is the repository top, which is what every earlier fixture used. A real
 * session is not obliged to sit there: the operator may have opened a SUBDIRECTORY
 * of the project, or another `git worktree` checkout of the SAME repository. Both
 * spellings are supported scenarios, and both used to break the ledger ownership
 * proof (it compared the run's checkout against the source directory literally).
 */
async function sourceCwdOf(
  repoRoot: string,
  kind: 'root' | 'subdir' | 'linked',
): Promise<string> {
  if (kind === 'root') return repoRoot
  if (kind === 'subdir') {
    // A directory that really exists inside the repository, with a tracked file:
    // `git status` and `git rev-parse` must answer from here, not only from the top.
    const nested = join(repoRoot, 'packages', 'inner', 'src')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'index.ts'), 'export const inSubdir = 1\n')
    await run('git', ['add', '.'], { cwd: repoRoot })
    await run('git', ['commit', '-qm', 'subdir'], { cwd: repoRoot })
    return nested
  }
  // A real linked checkout of the same repository: same `--git-common-dir`, a
  // different working directory and a different `--show-toplevel`.
  const base = await tempRoot('w04-linked-')
  const checkout = join(base, 'checkout')
  await run('git', ['worktree', 'add', '-q', '--detach', checkout, 'HEAD'], { cwd: repoRoot })
  return checkout
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

/**
 * How many `worktree.created` events the append-only ledger holds.
 *
 * The whole R1 symptom is a COUNT (`1` expected, `2` observed after a reuse), so
 * the assertion reads the event stream itself rather than any derived state.
 */
async function createdEventCount(root: string): Promise<number> {
  const raw = await readFile(join(root, 'state.jsonl'), 'utf8')
  return raw
    .split('\n')
    .filter(line => line.trim() !== '')
    .filter((line) => (JSON.parse(line) as { type?: string }).type === 'worktree.created')
    .length
}

/**
 * SHA-256 of one file, byte for byte.
 *
 * The R6 defect is a WRITE to somebody else's ledger, so "unchanged" has to be
 * stronger than "it still parses": a reformatted `run.json` is a rewrite too.
 */
async function sha256Of(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

const CARD = {
  goal: '把 DSH 工作树接通',
  acceptance: '所有任务 DONE',
  discipline: '主会话只规划/分派/审查',
  tasks: 'T1 | 登记台账 | 文件存在',
} as const

/** 宿主风格的创建工作树：池在仓库之外，绝不落 `.agents/worktrees`（R4）。 */
async function createHostWorktree(
  repositoryRoot: string,
  pool: string,
  branch: string,
  from: string | undefined,
): Promise<DshCreatedWorktree> {
  const path = join(pool, branch.replace(/\//g, '-'))
  await run('git', ['worktree', 'add', '-q', '-b', branch, path, from ?? 'HEAD'], { cwd: repositoryRoot })
  return { path, branch, baseCommit: await headSha(repositoryRoot), repositoryRoot }
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

interface RigKnobs {
  /** `false` must behave like a host that never mounted the experimental plugin. */
  readonly serviceAvailable?: boolean
  /** `false` behaves like a host without the sandbox-policy service. */
  readonly presetAvailable?: boolean
  /** `false` behaves like a host that exposes no harness home at all. */
  readonly homeService?: boolean
  /**
   * Records the finalize call WITHOUT touching a ledger.
   *
   * Only for the no-home case: a `dsh` run's ledger is plugin-data, so without a
   * home there is no layout to write to (`prepareGuardRun` refuses that pairing
   * outright). The seam is what that case is about — the home must travel as
   * `null` and the orchestration must not fail because of it.
   */
  readonly stubFinalize?: boolean
  /**
   * Same seam, but only for the FIRST finalize call.
   *
   * That is the crash window `docs/23` §4.3 steps 4→5 describe: the host really
   * created the checkout (so the session log names it) and the ledger was never
   * moved into it (`worktreePending: true`). The second start is the recovery,
   * and it must still perform the owed write-back exactly once.
   */
  readonly stubFinalizeOnce?: boolean
  /** Error code the fake `worktrees.create` rejects with. */
  readonly createError?: string
  /**
   * Mount the optional `forgePanel` host service (`docs/23` §4.1).
   *
   * `true` = a full face (request + cancel); `'request-only'` = a host that can
   * light the UI but exposes no `cancelWorktree`; `'invalid'` = a face with no
   * `requestWorktree` (it must be treated as "no panel at all").
   */
  readonly forgePanel?: true | 'request-only' | 'invalid'
  /** The fake `requestWorktree` rejects with this error code (UI-only failure). */
  readonly forgeRequestError?: string
  /** The fake `cancelWorktree` rejects with this error code (must not mask the create cause). */
  readonly forgeCancelError?: string
  /** `create()` answers this instead of a created worktree, like a broken host face. */
  readonly createInvalid?: boolean
  /** Makes the injected supervisor mount reject. */
  readonly attachError?: string
  /** First `sessions.flush` answers false, exactly like an unconfirmed write. */
  readonly flushFailsOnce?: boolean
  /** Thrown by the injected `workingDirectory.set`, like a host that refuses the move. */
  readonly workingDirectorySetError?: string
  /**
   * The directory the Host's `workingDirectory.get` reports.
   *
   * `undefined` is the shape of a freshly created / cold-resumed session whose
   * directory the host has not (yet) committed; a string is a session that is
   * really somewhere.
   */
  readonly currentWorkingDirectory?: string
  /** `true` removes `workingDirectory.set`, as a host without the service would. */
  readonly dropWorkingDirectorySet?: boolean
  /**
   * Thrown by the injected `markSetupFailed`, the way a ledger write that cannot
   * land behaves (read-only store, full disk, a rejected rename).
   */
  readonly markSetupFailedError?: string
  /**
   * Removes `run.json` AFTER the phase probe read it and BEFORE the write runs.
   *
   * That is the TOCTOU window `markSetupFailed` has to answer honestly: the call
   * does not throw, it simply writes nothing, so only its RETURN VALUE can tell
   * "recorded" from "there was no ledger left to record into".
   */
  readonly dropLedgerOnMark?: boolean
  /**
   * Which directory the source session really sits in (`docs/23` §1.2 R4).
   *
   * `'root'` (the default) is the repository top. `'subdir'` is a real
   * SUBDIRECTORY of it, `'linked'` another `git worktree` checkout of the SAME
   * repository. The last two are spellings a live session really has, and the
   * ones the ledger ownership proof has to survive.
   */
  readonly sourceKind?: 'root' | 'subdir' | 'linked'
  /** Reuse an existing repository instead of a fresh one. */
  readonly repoRoot?: string
  /**
   * Reuse an existing harness home.
   *
   * Plugin data is shared by every project, so a home may already hold a run of
   * ANOTHER repository under the same id — which is exactly what the ownership
   * proof must refuse.
   */
  readonly home?: string
  /**
   * An already-prepared, already-finalized ledger: skip `prepareGuardRun`.
   *
   * Building one is `prepareGuardRun` + `finalizeDshWorktreeRun`, both real; the
   * rig only stops writing a SECOND ledger for a run id that already has one.
   */
  readonly ledger?: { readonly runId: string; readonly root: string; readonly branch: string }
}

interface Rig {
  readonly sourceCwd: string
  /** The repository top: what a DSH host reports as `created.repositoryRoot`. */
  readonly repoRoot: string
  readonly home: string
  readonly runWorktree: string
  readonly ledger: { readonly runId: string; readonly root: string; readonly branch: string }
  /** Orchestration events only, in the order production code produced them. */
  readonly calls: string[]
  readonly agentCreates: Record<string, unknown>[]
  readonly agentResumes: Record<string, unknown>[]
  readonly worktreeRequests: Record<string, unknown>[]
  /** Every optional `forgePanel.requestWorktree` call, in order. */
  readonly forgeRequests: {
    readonly session: unknown
    readonly from: unknown
    readonly name: unknown
    readonly signal: unknown
  }[]
  /** Every optional `forgePanel.cancelWorktree` call, in order. */
  readonly forgeCancels: { readonly session: unknown; readonly signal: unknown }[]
  /** The session object the fake host agent really carries (`requestWorktree`'s first arg). */
  readonly session: unknown
  readonly attachCalls: { readonly cwd: string; readonly runId: string; readonly agentCtx: unknown }[]
  readonly finalizeCalls: { readonly home: string | null; readonly runId: string; readonly created: DshCreatedWorktree }[]
  readonly failureCalls: { readonly cwd: string; readonly runId: string; readonly step: string; readonly message: string }[]
  readonly workspaceAttaches: string[]
  /** Every `workingDirectory.set` the orchestration issued, with its argument. */
  readonly workingDirectorySets: { readonly agent: unknown; readonly path: string }[]
  /** Exactly the `agentCtx` the host handed to `setup` — what `attachSupervisor` must receive. */
  readonly setupCtx: unknown
  createCount: number
  goalCount: number
  createdPath: string
  request(patch?: Partial<CarrierSessionRequest>): CarrierSessionRequest
  start(patch?: Partial<CarrierSessionRequest>): Promise<CarrierStartResult>
  setLive(value: boolean): void
  /** The directory a later `workingDirectory.get` answers (a host that moved the session). */
  setCurrentWorkingDirectory(value: string | undefined): void
  hideSessionRecords(): void
  meta(): Promise<RunMeta | null>
  state(): Promise<GuardState | null>
}

async function makeRig(knobs: RigKnobs = {}): Promise<Rig> {
  const repoRoot = knobs.repoRoot ?? await gitRepo()
  const sourceCwd = await sourceCwdOf(repoRoot, knobs.sourceKind ?? 'root')
  const home = knobs.home ?? await tempRoot('w04-home-')
  const pool = await tempRoot('w04-pool-')
  const runWorktree = await tempRoot('w04-run-')
  const prepared: { runId: string; root: string; worktreeBranch?: string } = knobs.ledger === undefined
    ? await prepareGuardRun(sourceCwd, {
      ...CARD,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
    })
    : { runId: knobs.ledger.runId, root: knobs.ledger.root, worktreeBranch: knobs.ledger.branch }
  const branch = prepared.worktreeBranch ?? `guard/${prepared.runId}`
  const carrierId = 'carrier-w04'

  const calls: string[] = []
  const agentCreates: Record<string, unknown>[] = []
  const agentResumes: Record<string, unknown>[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  const forgeRequests: Rig['forgeRequests'] = []
  const forgeCancels: Rig['forgeCancels'] = []
  const attachCalls: Rig['attachCalls'] = []
  const finalizeCalls: Rig['finalizeCalls'] = []
  const failureCalls: Rig['failureCalls'] = []
  const workspaceAttaches: string[] = []
  const workingDirectorySets: { agent: unknown; path: string }[] = []
  const records: DshCreatedWorktree[] = []
  const persistedEvents: unknown[] = []

  let createCount = 0
  let goalCount = 0
  let createdPath = ''
  let live = false
  let sessionExists = false
  let recordsHidden = false
  let currentWorkingDirectory = knobs.currentWorkingDirectory
  let flushFails = knobs.flushFailsOnce === true

  const agent = {
    id: carrierId,
    session: { id: carrierId },
    options: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' },
    ctx: { preset: 'coding' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup(message: unknown): void {
      calls.push('followup')
      agent.inbox.nextTurn.push(message)
    },
  }
  const handle = { agent, async dispose(): Promise<void> {} }

  const systemPrompt = {
    context(_contribution: Record<string, unknown>): unknown { return () => {} },
    section(_contribution: Record<string, unknown>): unknown { return () => {} },
  }
  const agentCtx = {
    get(name: string): unknown { return name === 'systemPrompt' ? systemPrompt : undefined },
    systemPrompt,
  }

  const worktrees = {
    async create(_agent: unknown, request?: { readonly name?: string; readonly from?: string }): Promise<DshCreatedWorktree> {
      calls.push('create')
      createCount += 1
      worktreeRequests.push({ ...(request ?? {}) })
      if (knobs.createError !== undefined) {
        throw Object.assign(new Error('worktree already exists'), { code: knobs.createError })
      }
      if (knobs.createInvalid === true) return {} as DshCreatedWorktree
      // The host creates its checkout from the REPOSITORY, the way it reports
      // `created.repositoryRoot`: the source session may sit in a subdirectory or
      // in another linked checkout of the same repository.
      const created = await createHostWorktree(repoRoot, pool, request?.name ?? 'dsh-generated-1', request?.from)
      createdPath = created.path
      records.push(created)
      return created
    },
  }

  // The optional panel: recording only, exactly like the host's remote face
  // (session, from|null, name|null, signal). Nothing here creates a checkout.
  const forgePanel = {
    async requestWorktree(
      session: unknown,
      from: string | null,
      name: string | null,
      signal: AbortSignal,
    ): Promise<void> {
      calls.push('forge-request')
      forgeRequests.push({ session, from, name, signal })
      if (knobs.forgeRequestError !== undefined) {
        throw Object.assign(new Error('forge request failed'), { code: knobs.forgeRequestError })
      }
    },
    ...(knobs.forgePanel === 'request-only'
      ? {}
      : {
        async cancelWorktree(session: unknown, signal: AbortSignal): Promise<void> {
          calls.push('forge-cancel')
          forgeCancels.push({ session, signal })
          if (knobs.forgeCancelError !== undefined) {
            throw Object.assign(new Error('forge cancel failed'), { code: knobs.forgeCancelError })
          }
        },
      }),
  }
  /** A face that must be rejected by the adapter: no `requestWorktree` at all. */
  const forgeWithoutRequest = {
    async cancelWorktree(session: unknown, signal: AbortSignal): Promise<void> {
      calls.push('forge-cancel')
      forgeCancels.push({ session, signal })
    },
  }

  const presets = {
    set(_session: unknown, _preset: string): void { calls.push('preset') },
  }

  const goals = {
    get(_agent: unknown): undefined { return undefined },
    create(_agent: unknown, _options: Record<string, unknown>): Record<string, unknown> {
      calls.push('goal')
      goalCount += 1
      return { id: 'goal-w04', phase: 'active', activation: 'armed', revision: 1 }
    },
  }

  const setupOf = (options: Record<string, unknown>): ((ctx: unknown, child: unknown) => Promise<void>) =>
    options.setup as (ctx: unknown, child: unknown) => Promise<void>

  const ctx: CarrierSessionControlContext = {
    systemPrompt,
    agents: {
      get(id: string) { return live && id === carrierId ? agent : undefined },
      async create(options: Record<string, unknown>) {
        agentCreates.push(options)
        await setupOf(options)(agentCtx, agent)
        live = true
        sessionExists = true
        return handle
      },
      async resume(options: Record<string, unknown>) {
        agentResumes.push(options)
        await setupOf(options)(agentCtx, agent)
        live = true
        sessionExists = true
        return handle
      },
    },
    agentPresets: {
      async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
      composedPreset(_agentCtx: unknown): string { return 'coding' },
    },
    sessionQuery: {
      async readSession(_id: string) {
        if (!sessionExists) throw notFound()
        return { events: persistedEvents }
      },
      async observeSession(_id: string) {
        if (recordsHidden || !sessionExists || records.length === 0) throw notFound()
        return {
          events: records.map(worktree => ({ ignorable: true, type: 'plugin:worktree/created', data: { worktree } })),
        }
      },
    },
    workspaceRegistry: {
      get(_id: string) {
        return {
          path: sourceCwd,
          async attachSession(id: string) { workspaceAttaches.push(id) },
        }
      },
    },
    sessionTitle: {
      rename(_session: unknown, _title: string): undefined { return undefined },
    },
    sessions: {
      async flush(_session: unknown): Promise<boolean> {
        if (flushFails) { flushFails = false; return false }
        for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
          const seen = persistedEvents.some((event) => {
            const data = (event as { data?: { message?: unknown } }).data
            return rpcIdOf(data?.message) === rpcIdOf(message)
          })
          if (!seen) persistedEvents.push({ type: 'user/message', data: { message } })
        }
        return true
      },
    },
    workingDirectory: {
      get(_session: unknown): unknown { return currentWorkingDirectory },
      ...(knobs.dropWorkingDirectorySet === true
        ? {}
        : {
          async set(_agent: unknown, path: string) {
            calls.push('wdset')
            if (knobs.workingDirectorySetError !== undefined) throw new Error(knobs.workingDirectorySetError)
            workingDirectorySets.push({ agent: _agent, path })
          },
        }),
    },
    get(name: string): unknown {
      if (name === 'worktrees') return knobs.serviceAvailable === false ? undefined : worktrees
      if (name === 'forgePanel') {
        if (knobs.forgePanel === undefined) return undefined
        return knobs.forgePanel === 'invalid' ? forgeWithoutRequest : forgePanel
      }
      if (name === 'permissionPresets') return knobs.presetAvailable === false ? undefined : presets
      if (name === 'goals') return goals
      // The production host resolves `sessionQuery` through the registry, and the
      // idempotency probe reads the session's `plugin:worktree/created` records
      // through it. Answering `undefined` here made that whole reuse path
      // unreachable from this rig (`hideSessionRecords()` would have been moot).
      if (name === 'sessionQuery') return ctx.sessionQuery
      if (name === 'dshHomePath') {
        return knobs.homeService === false ? undefined : (...segments: string[]) => join(home, ...segments)
      }
      return undefined
    },
  }

  const attach: typeof attachSupervisor = async (deps) => {
    calls.push(`attach:${deps.cwd}`)
    attachCalls.push({ cwd: deps.cwd, runId: deps.runId, agentCtx: deps.agentCtx })
    if (knobs.attachError !== undefined) throw new Error(knobs.attachError)
    return {} as never
  }

  const options: CarrierSessionControlOptions = {
    sleep: async () => {},
    coldReadDelays: [],
    attachSupervisor: attach,
    // Record, then delegate: the ledger assertions below stay on real files.
    finalizeWorktree: async (input) => {
      calls.push('finalize')
      finalizeCalls.push({ home: input.home, runId: input.runId, created: input.created })
      if (knobs.stubFinalize === true) return { root: 'stub-run-root' }
      if (knobs.stubFinalizeOnce === true && finalizeCalls.length === 1) return { root: 'stub-run-root' }
      return await finalizeDshWorktreeRun(input)
    },
    markSetupFailed: async (cwd, runId, step, message, homePath) => {
      calls.push(`failed:${step}`)
      failureCalls.push({ cwd, runId, step, message })
      if (knobs.markSetupFailedError !== undefined) throw new Error(knobs.markSetupFailedError)
      if (knobs.dropLedgerOnMark === true) await rm(join(prepared.root, 'run.json'), { force: true })
      // The answer travels verbatim: `false` means "the ledger was gone, nothing
      // was written", which the caller must be able to tell apart from "written".
      return await markSetupFailed(cwd, runId, step, message, homePath)
    },
  }

  const request = (patch: Partial<CarrierSessionRequest> = {}): CarrierSessionRequest => ({
    carrierId,
    cwd: sourceCwd,
    agentPreset: 'coding',
    agentOptions: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' },
    workspaceId: 'workspace-w04',
    title: '↳ w04 · dsh worktree',
    promptRequestId: 'prompt-w04-lifecycle',
    promptText: 'VERBATIM migrated context',
    ...patch,
  })

  return {
    sourceCwd,
    repoRoot,
    home,
    runWorktree,
    ledger: { runId: prepared.runId, root: prepared.root, branch },
    calls,
    agentCreates,
    agentResumes,
    worktreeRequests,
    forgeRequests,
    forgeCancels,
    session: agent.session,
    attachCalls,
    finalizeCalls,
    failureCalls,
    workspaceAttaches,
    workingDirectorySets,
    setupCtx: agentCtx,
    get createCount() { return createCount },
    get goalCount() { return goalCount },
    get createdPath() { return createdPath },
    request,
    /** A FRESH controller per call: a retry/recovery is a new process. */
    async start(patch = {}) {
      const control = createRedlineSessionControl(ctx, options)
      return await control.start(request(patch))
    },
    setLive(value: boolean) { live = value },
    setCurrentWorkingDirectory(value: string | undefined) { currentWorkingDirectory = value },
    hideSessionRecords() { recordsHidden = true },
    async meta() {
      return await readJson<RunMeta>(join(prepared.root, 'run.json'))
    },
    async state() {
      return await readJson<GuardState>(join(prepared.root, 'tasks.json'))
    },
  }
}

function rpcIdOf(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return undefined
  const source = (value as { source?: unknown }).source
  return source !== null && typeof source === 'object' ? (source as { rpcId?: unknown }).rpcId : undefined
}

/** The ledger fixture `requestOf` is given: a frozen carrier execution input. */
function operation(execution: Partial<CarrierExecutionInput> = {}): CarrierOperation {
  const config: CarrierConfirmedConfig = {
    agentPreset: 'coding',
    provider: 'test-provider',
    model: 'test-model',
    reasoningEffort: 'high',
    inheritedFrom: 'confirmation',
  }
  // Same bytes and same request id as the rig's request, so a recovery finds the
  // already-delivered message instead of resending it (`prompt-request-id-…`).
  const content = 'VERBATIM migrated context'
  const preview = createCarrierPreview({
    opId: 'op-w04-lifecycle',
    carrierId: 'carrier-w04',
    mainSessionId: 'session-w04-source',
    plannedTitle: 'w04',
    surfaceAsOfSeq: 12,
    surfaceFingerprint: 'surface-w04',
    manifestFingerprint: 'manifest-w04',
    promptRequestId: 'prompt-w04-lifecycle',
    returnRequestId: 'return-w04',
  })
  return authorizeCarrier(preview, {
    userConfirmedAt: '2026-01-01T00:00:00.000Z',
    manifestFingerprint: 'manifest-w04',
    configFingerprint: carrierConfigFingerprint(config),
    sourceSessionId: 'session-w04-source',
    returnSessionId: 'session-w04-source',
  }, {
    deliveryContent: content,
    contentFingerprint: carrierContentFingerprint(content),
    workspaceId: 'workspace-w04',
    cwd: '/workspace/w04-source',
    confirmedConfig: config,
    attachments: [],
    ...execution,
  })
}

const dshRequest = (rig: Rig, patch: Partial<CarrierSessionRequest> = {}): Partial<CarrierSessionRequest> => ({
  guardRunId: rig.ledger.runId,
  permissionPreset: 'danger-full-access',
  dshWorktree: { name: rig.ledger.branch },
  ...patch,
})

describe('W04 · control.start 的 DSH 工作树 7 步编排', () => {
  test('W04-A 成功路径严格按 preset → create → finalize → attach(created.path) → followup → goal 排序', async () => {
    const rig = await makeRig()
    const result = await rig.start(dshRequest(rig, { dshWorktree: { name: rig.ledger.branch, from: 'dev' } }))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    // The 7-step order, captured verbatim: this is the R1/R2 red line. `attach`
    // is normalized so the shape is readable on its own; the cwd binding is
    // asserted separately below.
    const ordered = rig.calls.filter(call => call === 'preset' || call === 'create'
      || call === 'finalize' || call === 'followup' || call.startsWith('attach:'))
    assert.deepEqual(
      ordered.map(call => (call.startsWith('attach:') ? 'attach' : call)),
      ['preset', 'create', 'finalize', 'attach', 'followup'],
    )

    // …and the whole orchestration, path included, with nothing extra.
    assert.deepEqual(rig.calls, [
      'preset',
      'create',
      'finalize',
      `attach:${rig.createdPath}`,
      'followup',
      'goal',
    ])

    assert.equal(rig.createCount, 1)
    assert.equal(rig.worktreeRequests.length, 1)
    assert.equal(rig.worktreeRequests[0].name, rig.ledger.branch, 'the frozen run branch reaches the host verbatim')
    assert.equal(rig.worktreeRequests[0].from, 'dev', 'the chosen base branch reaches the host verbatim')
    assert.equal(rig.createdPath, result.createdWorktree?.path, 'the created checkout is reported back')
    assert.ok(existsSync(result.createdWorktree?.path ?? ''), 'the host checkout exists on disk')
    assert.equal(result.createdWorktree?.branch, rig.ledger.branch)

    assert.equal(rig.attachCalls.length, 1)
    assert.equal(rig.attachCalls[0].cwd, rig.createdPath, 'the supervisor binds the HOST checkout')
    assert.notEqual(rig.attachCalls[0].cwd, rig.sourceCwd, 'the supervisor never binds the source project')
    assert.equal(rig.attachCalls[0].runId, rig.ledger.runId)
    assert.equal(rig.attachCalls[0].agentCtx, rig.setupCtx, 'the captured setup context, not agent.ctx')
  })

  test('W04-B worktrees.create 失败：零挂载、零首消息、零 goal，并落 setup-failed(worktree)', async () => {
    const rig = await makeRig({ createError: 'WORKTREE_ALREADY_EXISTS' })
    const result = await rig.start(dshRequest(rig))

    assert.deepEqual(rig.calls.filter(call => call.startsWith('attach:')), [], 'never half-attached')
    assert.equal(rig.calls.includes('followup'), false, 'never sends the first message')
    assert.equal(rig.goalCount, 0, 'never arms a goal')
    assert.equal(rig.finalizeCalls.length, 0, 'nothing to finalize')

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a failed checkout must not report success')
    assert.match(result.cause, /^worktree-create-failed:/)
    assert.match(result.cause, /WORKTREE_ALREADY_EXISTS/, 'the host error code must survive verbatim')

    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(rig.failureCalls[0].cwd, rig.sourceCwd, 'the failure is recorded on the source project')

    const meta = await rig.meta()
    assert.equal(meta?.phase, 'setup-failed')
    assert.equal(meta?.setup.failedStep, 'worktree')
    assert.match(meta?.setup.errorMessage ?? '', /WORKTREE_ALREADY_EXISTS/)
  })

  test('W04-C worktrees 服务缺失：零建会话、零恢复、零副作用', async () => {
    const rig = await makeRig({ serviceAvailable: false })
    const result = await rig.start(dshRequest(rig))

    assert.equal(rig.agentCreates.length, 0, 'agents.create must never run')
    assert.equal(rig.agentResumes.length, 0, 'agents.resume must never run')
    assert.equal(rig.createCount, 0, 'not even a checkout is attempted')
    assert.deepEqual(rig.calls, [])

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a missing service must not start a session')
    assert.equal(result.cause, 'worktree-service-unavailable')
  })

  test('W04-1 重试不重复建树：第二次 start 复用已有工作树，create 总数仍为 1', async () => {
    const rig = await makeRig({ flushFailsOnce: true })
    const patch = dshRequest(rig)

    const first = await rig.start(patch)
    assert.equal(first.ok, false)
    if (!first.ok) assert.equal(first.cause, 'prompt-flush-unconfirmed')
    assert.equal(rig.createCount, 1)

    const second = await rig.start(patch)
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)
    assert.equal(rig.createCount, 1, 'a retry must never create a second checkout')
    assert.equal(rig.worktreeRequests.length, 1)
    assert.equal(second.mode, 'live')
    // `docs/23` §4.3 step 4/5（需求测试 N2.3+ / N2.3# 钉住）：台账复用是「直接复用」，
    // 第 5 步的 finalize 只属于**新建**检出。重跑它会在 append-only 台账里再写一条
    // `worktree.created`，并把 run 自己改脏的文件洗成 `baselineDirty`。这条断言
    // 以前把「重跑两次」当成幂等形状，那正是 R1/R2 的实现缺陷。
    assert.deepEqual(rig.finalizeCalls.map(call => call.created.path), [rig.createdPath], 'a ledger reuse must not re-finalize')
  })

  // R1/R2 · 台账复用必须**跳过**第 5 步（`docs/23` §4.3 第 4/5 步；需求测试
  // N2.3+ / N2.3#）。第 5 步的职责是给**全新**检出清洗源仓污染；复用检出自己就是
  // 工作现场，重跑它只会做两件错事：在 append-only 台账里追写第二条
  // `worktree.created`（R1），以及把 run 自己改脏的文件重算成 `baselineDirty`
  // （R2，后续 scope 审计会把这些改动误判成非越界）。
  test('W04-R1 台账复用不重跑 finalize：worktree.created 仍 1 条，baselineDirty 逐字节不变', async () => {
    const rig = await makeRig()
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.finalizeCalls.length, 1, 'a brand-new checkout is finalized exactly once')
    assert.equal(await createdEventCount(rig.ledger.root), 1)

    // 复用检出里已经有 run 自己的改动：重算基线会把它吸收成「本来就脏」。
    const checkout = rig.createdPath
    await writeFile(join(checkout, 'README.md'), 'the run changed this file\n')
    const tasksPath = join(rig.ledger.root, 'tasks.json')
    const before = await readFile(tasksPath, 'utf8')
    const beforeBaseline = JSON.stringify((JSON.parse(before) as GuardState).baselineDirty ?? {})

    const second = await rig.start(dshRequest(rig, { promptRequestId: 'prompt-w04-ledger-reuse' }))
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)

    assert.equal(rig.createCount, 1, 'the ledger checkout is reused, never re-created')
    assert.equal(rig.finalizeCalls.length, 1, 'a finalized ledger must not be finalized a second time')
    assert.equal(await createdEventCount(rig.ledger.root), 1, 'exactly one worktree.created survives the reuse')
    const after = await readFile(tasksPath, 'utf8')
    assert.equal(
      JSON.stringify((JSON.parse(after) as GuardState).baselineDirty ?? {}),
      beforeBaseline,
      "the run's own edit must not be absorbed into baselineDirty",
    )
    // 更强的形状：第 5 步整个不跑，所以 `tasks.json` 一个字节都不该被重写。
    assert.equal(after, before, 'Step 5 is skipped, so the ledger file is not rewritten at all')
    assert.equal((await rig.meta())?.worktreePending, false)
  })

  // R1 · 会话日志复用 ≠ 台账复用：它是 `worktrees.create` 成功、`finalize` 没跑完的
  // 崩溃窗口（`docs/23` §4.3 第 4→5 步）。台账仍是 `pending: true`，这次回写**欠着**，
  // 所以必须补，而且只补一次。
  test('W04-R2 会话日志复用（create 与 finalize 之间崩溃）仍必须补 finalize', async () => {
    const rig = await makeRig({ stubFinalizeOnce: true })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    // 崩溃窗口的真实形状：检出存在、会话日志有记录，但台账从未被搬进去。
    assert.equal((await rig.meta())?.worktreePending, true, 'the crash window leaves the ledger pending')
    assert.equal(await createdEventCount(rig.ledger.root), 0, 'no worktree.created was written')

    const second = await rig.start(dshRequest(rig, { promptRequestId: 'prompt-w04-crash-recovery' }))
    if (!second.ok) assert.fail(`recovery failed: ${second.cause}`)

    assert.equal(rig.createCount, 1, 'the session log is enough evidence to reuse the checkout')
    assert.equal(rig.finalizeCalls.length, 2, 'the owed write-back really runs on the recovery')
    assert.equal(rig.finalizeCalls[1]?.created.path, rig.createdPath, 'it finalizes the reused checkout')
    assert.equal(await createdEventCount(rig.ledger.root), 1, 'the crash window costs exactly one worktree.created')
    assert.equal((await rig.meta())?.worktreePending, false, 'run.json is settled by the recovery')
    assert.equal((await rig.state())?.worktree.pending, false, 'tasks.json is settled by the recovery')
  })

  /**
   * The shared body of R3/R4: a real retry from a source directory whose only
   * thing in common with the ledger's checkout is the REPOSITORY.
   *
   * `finalizeDshWorktreeRun` rewrites `run.json.workspace` to the checkout and
   * `run.json.sourceWorkspace` to the repository root, so the old "same
   * directory" ownership proof can never hold again for a source session that
   * sits in a subdirectory or in another linked checkout — neither of the two
   * recorded spellings equals the source directory. The retry then fell through
   * to the session-log branch (which always answers `alreadyFinalized: false`)
   * and Step 5 ran a second time: a second `worktree.created` (R1) and the run's
   * own edits laundered into `baselineDirty` (R2), verbatim.
   */
  async function assertLedgerReuseAcross(kind: 'subdir' | 'linked', requestId: string): Promise<void> {
    const rig = await makeRig({ sourceKind: kind })
    assert.notEqual(rig.sourceCwd, rig.repoRoot, 'the fixture must really live away from the repository top')

    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.finalizeCalls.length, 1, 'a brand-new checkout is finalized exactly once')
    assert.equal(await createdEventCount(rig.ledger.root), 1)
    // The ledger now names the checkout, and the source REPOSITORY — never the
    // source directory this session was started from.
    const finalized = await rig.meta()
    assert.equal(finalized?.workspace, rig.createdPath)
    assert.equal(finalized?.sourceWorkspace, rig.repoRoot)

    // The run's own edit inside the checkout: recomputing the baseline would
    // absorb it as "dirty before we started" (R2).
    await writeFile(join(rig.createdPath, 'README.md'), 'the run changed this file\n')
    const tasksPath = join(rig.ledger.root, 'tasks.json')
    const before = await readFile(tasksPath, 'utf8')

    const second = await rig.start(dshRequest(rig, { promptRequestId: requestId }))
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)

    assert.equal(rig.createCount, 1, 'the checkout this run already owns is reused, never re-created')
    assert.equal(rig.finalizeCalls.length, 1, 'the ledger still owns this checkout: Step 5 stays skipped')
    assert.equal(await createdEventCount(rig.ledger.root), 1, 'exactly one worktree.created survives the reuse')
    assert.equal(
      await readFile(tasksPath, 'utf8'),
      before,
      'Step 5 is skipped, so the run ledger is not rewritten at all',
    )
  }

  // R4（`docs/23` §1.2）· 源会话目录是**仓库子目录**：这是现场最常见的形状（人在
  // 子项目里开会话），而归属判据当时要求「与台账记录的某个路径是同一个目录」。
  test('W04-R3 源目录是仓库子目录时，复用仍按台账判定（不重复 finalize）', async () => {
    await assertLedgerReuseAcross('subdir', 'prompt-w04-subdir-reuse')
  })

  // R4 · 源会话目录是**同仓另一棵 worktree** 的检出：共享 `--git-common-dir`，
  // 但 top-level 不同。只比目录同样会漏，按仓库比才对。
  test('W04-R4 源目录是另一个 worktree 时，同样按台账判定', async () => {
    await assertLedgerReuseAcross('linked', 'prompt-w04-linked-reuse')
  })

  // 反例：判据从「同一个目录」放宽到「同一个仓库」，**不能**因此放宽成「任意
  // 仓库」。插件数据是所有项目共用的一份目录，所以一个同名的 run 完全可能属于
  // 另一个仓库；把它当成自己的，就会把本仓会话搬进别人的活动里、并跳过它欠着的
  // 第 5 步。
  //
  // 夹具形状是刻意的：异仓台账记录的那棵检出**属于本仓**（真实 `git worktree`
  // 检出）。否则 `checkoutUsability` 会先把它判成 `'foreign'`，用例就算没有归属
  // 判据也能通过 —— 那样的负例只测到另一个更弱的门（`guard-merge-channel` ⑤ 的
  // 同一条教训：判据必须在唯一能拦住它的地方被测）。
  test('W04-R5 异仓同名 run 绝不被当成自己的', async () => {
    const home = await tempRoot('w04-home-')
    const runId = 'run-w04-r5-foreign'
    const foreignRepo = await gitRepo()
    const foreignLedger = await prepareGuardRun(foreignRepo, {
      ...CARD,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId,
    })

    const localRepo = await gitRepo()
    const hijackable = join(await tempRoot('w04-r5-pool-'), 'checkout')
    await run('git', ['worktree', 'add', '-q', '--detach', hijackable, 'HEAD'], { cwd: localRepo })
    // The foreign run finalizes "its" checkout — a directory `git` attributes to
    // THIS repository, which is the only shape where the ownership proof is the
    // last line of defence.
    await finalizeDshWorktreeRun({
      home,
      runId,
      created: {
        path: hijackable,
        branch: `guard/${runId}`,
        baseCommit: await headSha(localRepo),
        repositoryRoot: foreignRepo,
      },
    })
    const foreignMeta = await readJson<RunMeta>(join(foreignLedger.root, 'run.json'))
    assert.equal(foreignMeta.sourceWorkspace, foreignRepo, 'the ledger in the shared home belongs to ANOTHER repository')
    assert.equal(foreignMeta.worktreePending, false, 'and it really is finalized, so only ownership can refuse it')

    const rig = await makeRig({
      repoRoot: localRepo,
      home,
      ledger: { runId, root: foreignLedger.root, branch: `guard/${runId}` },
    })
    const result = await rig.start(dshRequest(rig))

    assert.equal(rig.createCount, 1, 'a same-named run of another repository is not this run: a checkout is created')
    assert.equal(rig.worktreeRequests.length, 1)
    assert.equal(rig.worktreeRequests[0].name, `guard/${runId}`)
    assert.equal(rig.workingDirectorySets.length, 0, 'zero moves: a freshly created checkout is entered by the host')
    assert.notEqual(rig.createdPath, hijackable, "the foreign ledger's checkout is never adopted")

    // Step 5 then has nothing of ITS OWN to finalize: the only ledger in the shared
    // home belongs to another repository. It must refuse rather than adopt it —
    // so the run reports a structured failure (R6 pins the byte-level half).
    //
    // This assertion used to be `result.ok === true`, and that expectation was
    // reachable ONLY by rewriting the foreign ledger: `finalizeDshWorktreeRun`
    // located it through `locateRunRoot({ cwd: created.repositoryRoot, runId, home })`
    // (no `workspace`, so `ownedBy` answered true), moved its two path fields onto
    // this checkout and appended a `worktree.created` to its append-only stream.
    // Removing that write is what makes this start fail, and failing is the honest
    // outcome: nothing of this repository's run was ever written.
    assert.equal(result.ok, false, 'there is no ledger of THIS repository to finalize')
    if (result.ok) assert.fail('a foreign-ledger-only home must not report a successful start')
    assert.match(result.cause, /^worktree-finalize-failed:/)
    assert.match(result.cause, /another repository/)
    assert.equal(rig.calls.filter(call => call === 'followup').length, 0, 'no first message')
    assert.equal(rig.goalCount, 0, 'and no goal')
  })

  /**
   * W04-R6 · 第 5 步的归属门：**另一个仓库的同名台账，一个字节都不许被改写**。
   *
   * R5 只钉住了「复用」那一半：`reusableDshWorktree` 认出了异仓台账，于是走「新建
   * 检出不复用」。但 Step 5 的 `finalizeDshWorktreeRun({ home, runId, created })`
   * 内部用 `locateRunRoot({ cwd: created.repositoryRoot, runId, home })` 定位台账，
   * **不传 `workspace`**（`ownedBy` 因此恒真），而 plugin-data 是所有项目共用的一份
   * 目录 —— 于是它找到了**另一个仓库**的同名 run，把那条 run 的
   * `workspace`/`sourceWorkspace` 改成本仓刚建的检出，并给它的 append-only
   * `state.jsonl` 追写一条 `worktree.created`。取证输出：
   *
   *   {"workspace":"…/w04-pool-…/guard-run-w04-r5-foreign",
   *    "sourceWorkspace":"…/w04-repo-…","setupWorktree":true,"events":2}
   *
   * 这是**跨仓写坏别人的台账**：别人的 run 从此指着本仓的检出，事件流里多出一条
   * 它从未创建过的 `worktree.created`。所以归属必须在**写任何东西之前**先证明，
   * 判据是「同一个仓库」（`git rev-parse --git-common-dir`），不是「同一个目录」。
   *
   * 失败阶段说明（写在这里，供断言对照）：归属判定发生在 Step 5，所以本仓的会话
   * 与检出**已经**建好（`agents.create` 1 次、`worktrees.create` 1 次），但绝不发首条
   * 消息、绝不激活 goal、绝不挂督导，也绝不在本仓凭空造一份台账。
   */
  test('W04-R6 异仓同名台账在 Step 5 绝不被改写', async () => {
    const home = await tempRoot('w04-r6-home-')
    const runId = 'run-w04-r6-foreign'

    // 1) 一条真实、已完工的**异仓**台账（真实 `prepareGuardRun` + 真实 `finalize`）。
    const foreignRepo = await gitRepo()
    const foreignLedger = await prepareGuardRun(foreignRepo, {
      ...CARD,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId,
    })
    const foreignCheckout = await createHostWorktree(
      foreignRepo,
      await tempRoot('w04-r6-foreign-pool-'),
      `guard/${runId}`,
      undefined,
    )
    await finalizeDshWorktreeRun({ home, runId, created: foreignCheckout })
    assert.equal(
      (await readJson<RunMeta>(join(foreignLedger.root, 'run.json'))).sourceWorkspace,
      foreignRepo,
      'the shared home really holds a run of ANOTHER repository',
    )

    const foreignMetaPath = join(foreignLedger.root, 'run.json')
    const foreignEventsPath = join(foreignLedger.root, 'state.jsonl')
    const beforeMeta = await readFile(foreignMetaPath, 'utf8')
    const beforeSha = { meta: await sha256Of(foreignMetaPath), events: await sha256Of(foreignEventsPath) }
    const beforeEvents = await createdEventCount(foreignLedger.root)
    assert.equal(beforeEvents, 1, 'the foreign ledger finalized exactly once, on its own checkout')

    // 2) 本仓用**同一个 runId** 开工：plugin-data 里那一条属于别人，所以必须新建检出。
    const localRepo = await gitRepo()
    const rig = await makeRig({
      repoRoot: localRepo,
      home,
      ledger: { runId, root: foreignLedger.root, branch: `guard/${runId}` },
    })
    const result = await rig.start(dshRequest(rig))

    // 3) 结构化失败：调用方必须能一眼看出这是「异仓台账」，而不是缺台账/缺权限。
    assert.equal(result.ok, false, "another repository's ledger must never be finalized by this one")
    if (result.ok) assert.fail('a foreign ledger must not be rewritten as if it were ours')
    assert.match(result.cause, /^worktree-finalize-failed:/)
    assert.match(result.cause, /another repository/)
    assert.match(result.cause, new RegExp(runId))

    // 4) 那条异仓台账**逐字节**未变（`run.json` 与 append-only 的 `state.jsonl` 都是）。
    assert.equal(await readFile(foreignMetaPath, 'utf8'), beforeMeta, "another repository's run.json is not rewritten")
    assert.equal(await sha256Of(foreignMetaPath), beforeSha.meta, 'the foreign run.json keeps its exact bytes')
    assert.equal(await sha256Of(foreignEventsPath), beforeSha.events, 'and so does its append-only state.jsonl')
    assert.equal(await createdEventCount(foreignLedger.root), beforeEvents, 'no worktree.created is appended to it')
    const foreignAfter = await readJson<RunMeta>(foreignMetaPath)
    assert.equal(foreignAfter.workspace, foreignCheckout.path, 'it still points at ITS OWN checkout')
    assert.equal(foreignAfter.sourceWorkspace, foreignRepo, 'and at ITS OWN repository')
    assert.notEqual(foreignAfter.setup.failedStep, 'worktree', 'a foreign ledger is never relabelled as OUR failed setup')

    // 5) 本仓没有半途开工：失败发生在 Step 5，所以会话与检出已建，但零首消息、
    //    零 goal、零督导、也没有在本仓凭空写一份台账。
    assert.equal(rig.createCount, 1, 'the ownership refusal is at step 5: the host checkout already exists')
    assert.equal(rig.agentCreates.length, 1, 'the session itself was created before step 5 (see comment above)')
    assert.equal(rig.calls.filter(call => call === 'followup').length, 0, 'the first message is never delivered')
    assert.equal(rig.goalCount, 0, 'and no goal is armed')
    assert.deepEqual(rig.attachCalls, [], 'the supervisor is never bound to a half-prepared run')
    assert.equal(
      existsSync(join(rig.sourceCwd, 'docs', 'guard', runId)),
      false,
      'no ledger is invented in this repository either',
    )
  })

  /**
   * W04-R6b · 同一条缺陷的**第二条路径**：`markSetupFailed` 自己定位台账。
   *
   * Step 5 的 catch 分支会 `markSetupFailedOf(headerCwd, runId, 'worktree', …)`，
   * 而 `markSetupFailed` 内部的 `runStoreFor` 用 `locateRunRoot({ cwd, runId, home,
   * workspace: cwd })` 定位 —— 那条 `workspace` 在**同一目录**意义上是对的，但对
   * 「共用一份 plugin-data」这件事没有证明力：一条 `run.json` 里没有 `workspace`
   * 的台账（`prepareGuardRun` 只在 plugin-data 布局写这个字段，旧版本与手工台账都
   * 可能没有）会让 `ownedBy` 直接判真，于是「不写异仓台账」的承诺从这条路径破掉：
   * 别人的 run 会被改成 `setup-failed`，并追写一条 `setup.failed`。
   *
   * 所以归属门必须在**写入口**上，和 `finalizeDshWorktreeRun` 用同一条判据。
   */
  test('W04-R6b markSetupFailed 绝不写异仓台账（共用 plugin-data，无 workspace 字段）', async () => {
    const home = await tempRoot('w04-r6b-home-')
    const runId = 'run-w04-r6b-foreign'
    const foreignRepo = await gitRepo()
    const foreignLedger = await prepareGuardRun(foreignRepo, {
      ...CARD,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      runId,
    })
    // The pre-`workspace` ledger shape: a build (or a hand edit) that recorded the
    // phase and the setup flags but not the owning workspace. `ownedBy` answers
    // "yes" for it from ANY directory, which is the hole this gate closes.
    const metaPath = join(foreignLedger.root, 'run.json')
    const stripped = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    assert.equal(typeof stripped.workspace, 'string', 'plugin-data ledgers normally record their owner')
    delete stripped.workspace
    await writeFile(metaPath, `${JSON.stringify(stripped, null, 2)}\n`, 'utf8')
    const before = { meta: await sha256Of(metaPath), events: await sha256Of(join(foreignLedger.root, 'state.jsonl')) }

    const localRepo = await gitRepo()
    assert.equal(
      await markSetupFailed(localRepo, runId, 'worktree', 'worktrees.create failed: WORKTREE_TIMEOUT', home),
      false,
      'a ledger owned by another repository is not written, and false says so',
    )

    assert.equal(await sha256Of(metaPath), before.meta, "another repository's run.json keeps its exact bytes")
    assert.equal(
      await sha256Of(join(foreignLedger.root, 'state.jsonl')),
      before.events,
      'and nothing is appended to its append-only event stream',
    )
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.notEqual(after.phase, 'setup-failed', 'the foreign run is never relabelled')
    assert.equal(after.setup.failedStep, undefined, 'and no failed step is invented for it')
  })

  /**
   * W04-R6c · 归属门的**另一半**：本仓 `docs/guard` 里的历史台账（不记录 owner）照常
   * 可以 finalize。
   *
   * 这条用例守的是门的形状，不是门本身。`prepareGuardRun` 只在 `plugin-data` 布局里
   * 写 `workspace`（那是唯一被所有项目共用的一份目录），所以 `legacy-docs` 与
   * `workspace-ignored` 的台账永远是「没有 owner」（`prepareGuardRun` 甚至不允许
   * `'dsh'` 模式落在 plugin-data 之外，下面的台账按仓库自己的文档化形状**搬**过去：
   * 一次历史迁移把 run 放进检出自己的 `docs/guard`）。若把「没有 owner」直接判成
   * 「异仓」，一次收紧就会让所有历史 run 再也无法回写 —— 那不是修复，是把另一批
   * 运行弄坏。判据因此按**布局**分：in-workspace 的台账，文件自己的位置就是归属证明。
   */
  test('W04-R6c 本仓 docs/guard 的历史台账（无 owner 字段）仍可 finalize', async () => {
    const repo = await gitRepo()
    const home = await tempRoot('w04-r6c-home-')
    const prepared = await prepareGuardRun(repo, {
      ...CARD,
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
    })
    // The documented historical shape: the plugin-owned ledger relocated into the
    // project's own `docs/guard`, with the plugin-data owner field dropped.
    const legacyRoot = join(repo, 'docs', 'guard', prepared.runId)
    await cp(prepared.root, legacyRoot, { recursive: true })
    const legacyMetaPath = join(legacyRoot, 'run.json')
    const relocated = JSON.parse(await readFile(legacyMetaPath, 'utf8')) as Record<string, unknown>
    delete relocated.workspace
    delete relocated.storageMode
    await writeFile(legacyMetaPath, `${JSON.stringify(relocated, null, 2)}\n`, 'utf8')
    assert.equal((await readJson<RunMeta>(legacyMetaPath)).workspace, undefined, 'a legacy ledger claims no owner')

    const checkout = await createHostWorktree(repo, await tempRoot('w04-r6c-pool-'), `guard/${prepared.runId}`, undefined)
    const { root } = await finalizeDshWorktreeRun({ home: null, runId: prepared.runId, created: checkout })
    assert.equal(root, legacyRoot, 'the in-workspace ledger is found by its layout, not by an owner field')

    const meta = await readJson<RunMeta>(join(root, 'run.json'))
    assert.equal(meta.workspace, checkout.path, 'the historical ledger is still pointed at its own checkout')
    assert.equal(meta.sourceWorkspace, repo)
    assert.equal(await createdEventCount(root), 1)
  })

  // P2-2 · `worktreePending: false` 一个人说不了算。它有两个合法的写者
  // （`finalize` 先写 `tasks.json` 再写 `run.json`，中间崩了就是 `pending:false` +
  // `worktreePending:true`），也可能被人手改出来：把 `workspace` 留在源仓、只把
  // `worktreePending` 改成 `false`，旧判据就当「第 5 步已经跑完」而跳过回写 ——
  // 台账从此指着源仓，而会话在检出里开工。
  test('W04-P2 手改 run.json 谎称已 finalize（workspace 还在源仓）时必须补跑第 5 步', async () => {
    const rig = await makeRig()
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.finalizeCalls.length, 1)

    // The hand edit: `pending: false` + `worktreePending: false`, but the ledger
    // still names the SOURCE project and carries no `setup.worktree` proof.
    const metaPath = join(rig.ledger.root, 'run.json')
    const honest = await readJson<RunMeta>(metaPath)
    const { worktree: _setupWorktree, ...setupWithoutWorktree } = honest.setup
    await writeFile(metaPath, `${JSON.stringify({
      ...honest,
      workspace: rig.sourceCwd,
      setup: setupWithoutWorktree,
    }, null, 2)}\n`, 'utf8')

    const second = await rig.start(dshRequest(rig, { promptRequestId: 'prompt-w04-forged-finalize' }))
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)

    assert.equal(rig.createCount, 1, 'the checkout is still reused: only the write-back is owed')
    assert.equal(rig.finalizeCalls.length, 2, 'a forged "already finalized" must not skip Step 5')
    assert.equal((await rig.meta())?.workspace, rig.createdPath, 'and the ledger is repaired to name the checkout')
    assert.equal((await rig.meta())?.setup.worktree, true, 'with the honest proof the real finalize wrote')
  })

  test('W04-2 finalize 恰好一次，且透传 home / runId / created', async () => {
    const rig = await makeRig()
    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.finalizeCalls.length, 1)
    assert.equal(rig.finalizeCalls[0].runId, rig.ledger.runId)
    assert.equal(rig.finalizeCalls[0].home, rig.home, 'the harness home is resolved for the ledger write')
    assert.equal(rig.finalizeCalls[0].created.path, rig.createdPath)

    const state = await rig.state()
    assert.equal(state?.worktree.pending, false)
    assert.equal(state?.worktree.path, rig.createdPath)
    assert.equal(state?.worktree.branch, rig.ledger.branch)
    const meta = await rig.meta()
    assert.equal(meta?.workspace, rig.createdPath)
    assert.equal(meta?.worktreePending, false)
  })

  test('W04-3 attach 失败：不发首条消息，cause 前缀 supervisor-attach-failed，落 step=anchors', async () => {
    const rig = await makeRig({ attachError: 'supervisor run is missing' })
    const result = await rig.start(dshRequest(rig))

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a failed mount must not report success')
    assert.match(result.cause, /^supervisor-attach-failed:/)
    assert.equal(rig.calls.includes('followup'), false, 'no first message after a failed mount')
    assert.equal(rig.goalCount, 0)
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['anchors'])
    assert.equal(rig.failureCalls[0].cwd, rig.createdPath, 'the anchors failure is recorded in the checkout')

    const meta = await rig.meta()
    assert.equal(meta?.phase, 'setup-failed')
    assert.equal(meta?.setup.failedStep, 'anchors')
  })

  test('W04-4 dsh 路径零 workingDirectory.set（含 cwd≠projectCwd 的请求形状）', async () => {
    const samePath = await makeRig()
    const first = await samePath.start(dshRequest(samePath))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(samePath.calls.includes('wdset'), false, 'the host already moved the session')

    const moved = await makeRig()
    const second = await moved.start(dshRequest(moved, {
      // A caller that names both the header project and an intended directory.
      cwd: join(moved.runWorktree, 'not-created-yet'),
      projectCwd: moved.sourceCwd,
    }))
    if (!second.ok) assert.fail(`start failed: ${second.cause}`)
    assert.equal(moved.calls.includes('wdset'), false, 'a dsh checkout is entered by the host, never twice')
  })

  // H2 · 复用已有检出时，宿主**不会**再搬一次会话：如果活会话还在源仓库，就会出现
  // 「督导绑在检出、模型工具在源仓库」的分裂。复用分支必须自己把会话搬进检出。
  test('W04-4b 复用已有检出时把活会话搬进该目录（恰好一次，参数是检出路径）', async () => {
    const rig = await makeRig()
    // The first start CREATES the checkout: the host moved the session itself.
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.deepEqual(rig.calls.filter(call => call === 'wdset'), [], 'a freshly created checkout is entered by the host')

    // A retry / cold recovery REUSES it — the host does nothing this time.
    const second = await rig.start(dshRequest(rig))
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)
    assert.equal(rig.calls.filter(call => call === 'wdset').length, 1, 'the reused checkout is entered exactly once')
    assert.deepEqual(rig.workingDirectorySets.map(entry => entry.path), [rig.createdPath])
  })

  test('W04-4c 活会话已在检出里时复用不再搬一次（只读判断，不重复写盘）', async () => {
    const rig = await makeRig()
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    // The host remembered the move: the session already works in the checkout.
    rig.setCurrentWorkingDirectory(rig.createdPath)

    const second = await rig.start(dshRequest(rig))
    if (!second.ok) assert.fail(`retry failed: ${second.cause}`)
    assert.equal(rig.calls.filter(call => call === 'wdset').length, 0, 'an already-moved session is not moved again')
  })

  test('W04-4d 复用时的目录搬迁失败：working-directory-failed 且零首消息', async () => {
    const rig = await makeRig({ workingDirectorySetError: 'the host refused the move' })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.calls.includes('followup'), true, 'the first start really delivered its prompt')

    // Second start (reuse) must fail LOUDLY instead of leaving the model in the
    // source repository while the supervisor is bound to the checkout.
    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) assert.fail('a refused move must not report success')
    assert.match(second.cause, /^working-directory-failed:/)
    assert.match(second.cause, /the host refused the move/)
    assert.equal(rig.calls.filter(call => call === 'followup').length, 1, 'no second first-message after a failed move')
    assert.equal(rig.goalCount, 1, 'and no second goal')
  })

  // P2-4 · Step 4b 的搬迁失败同样是一次「开工失败」：台账还停在可开工的阶段时必须
  // 落 `setup-failed(worktree)`，否则这个 run 永远显示「准备中」而没人知道为什么。
  test('W04-4e 复用搬迁失败时，未开工的台账落 setup-failed(worktree)', async () => {
    // The checkout really exists (finalize ran) and the run never started working
    // (the mount failed), which is the recoverable shape a crash between step 5
    // and step 6 leaves behind: phase stays `setup-failed`, no goal, no turn.
    const rig = await makeRig({
      attachError: 'the supervisor could not mount',
      workingDirectorySetError: 'the host refused the move',
    })
    const first = await rig.start(dshRequest(rig))
    assert.equal(first.ok, false)
    assert.equal(first.ok ? '' : first.cause, 'supervisor-attach-failed:the supervisor could not mount')
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['anchors'], 'the checkout exists, nothing is working yet')
    assert.equal((await rig.meta())?.phase, 'setup-failed')

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) assert.fail('a refused move must not report success')
    assert.match(second.cause, /^working-directory-failed:/)

    assert.deepEqual(rig.failureCalls.map(call => call.step), ['anchors', 'worktree'])
    assert.equal(rig.failureCalls[1]?.runId, rig.ledger.runId)
    const meta = await rig.meta()
    assert.equal(meta?.phase, 'setup-failed', 'the human must be able to see that setup failed')
    assert.equal(meta?.setup.failedStep, 'worktree')
  })

  // …but a run that already started working is NOT a setup failure: marking it
  // would overwrite a live phase and make the card report a lie.
  test('W04-4f 已开工（running）的 run 搬迁失败时不被改成 setup-failed', async () => {
    const rig = await makeRig({ workingDirectorySetError: 'the host refused the move' })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    const metaPath = join(rig.ledger.root, 'run.json')
    const before = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({ ...before, phase: 'running' }), 'utf8')

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    assert.deepEqual(rig.failureCalls, [], 'a running run must not be dirtied by a setup failure')
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(after.phase, 'running')
    assert.equal(after.setup.failedStep, undefined)
  })

  // R2 P2-B · Step 4b 的 `setupPhaseOf` 用黑名单判定，于是 `phase: undefined`
  // （手工/半写台账）和 `aborted` 都会被写成 `setup-failed` —— 一次目录搬迁失败
  // 就能改写一个已中止的 run 的人生。判据必须是**白名单**：只有
  // creating / ready / setup-failed 这三个可开工的阶段才允许被改成失败。
  test('W04-4g 台账 phase 为 undefined / aborted 时绝不写 setup-failed', async () => {
    for (const phase of [undefined, 'aborted'] as const) {
      const rig = await makeRig({ workingDirectorySetError: 'the host refused the move' })
      const first = await rig.start(dshRequest(rig))
      if (!first.ok) assert.fail(`start failed: ${first.cause}`)
      const metaPath = join(rig.ledger.root, 'run.json')
      const raw = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
      const patched: Record<string, unknown> = { ...raw }
      if (phase === undefined) Reflect.deleteProperty(patched, 'phase')
      else patched.phase = phase
      await writeFile(metaPath, JSON.stringify(patched), 'utf8')

      const second = await rig.start(dshRequest(rig))
      assert.equal(second.ok, false)
      assert.deepEqual(rig.failureCalls, [], `phase ${String(phase)} must never be relabelled`)
      const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
      assert.equal(after.phase, phase, 'the ledger keeps the phase it had')
      assert.equal(after.setup.failedStep, undefined, 'and no failed step is invented')
    }
  })

  // …and the whitelist must still WRITE for a run that has not really begun:
  // `creating` is the phase a host-created checkout leaves behind.
  test('W04-4h phase 为 creating 时仍落 setup-failed(worktree)', async () => {
    const rig = await makeRig({ workingDirectorySetError: 'the host refused the move' })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    const metaPath = join(rig.ledger.root, 'run.json')
    const raw = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({ ...raw, phase: 'creating' }), 'utf8')

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(rig.failureCalls[0]?.cwd, rig.createdPath, 'the ledger lives in the checkout')
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(after.phase, 'setup-failed')
    assert.equal(after.setup.failedStep, 'worktree')
  })

  // R2 P2-B · Step 4 与 Step 5 之间的崩溃窗口：宿主真的建出了检出（会话日志里有
  // `plugin:worktree.created`），但 `finalizeDshWorktreeRun` 一次都没跑，于是台账
  // 仍属于**源项目**（`workspace = 源仓`、`worktreePending: true`），在检出里
  // `locateRunRoot` 什么也找不到。搬迁失败仍然必须落 setup-failed(worktree)，写
  // 到能定位它的 header 目录上 —— 否则这个 run 永远停在「准备中」而没人知道为什么。
  test('W04-4i 台账只能在 headerCwd 定位时，Step 4b 失败仍写 setup-failed(worktree)', async () => {
    // `stubFinalize` is exactly the crash: the checkout exists in the session log,
    // the ledger was never moved into it.
    const rig = await makeRig({
      workingDirectorySetError: 'the host refused the move',
      stubFinalize: true,
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    // The ledger still says "pending and owned by the source project".
    assert.equal((await rig.meta())?.worktreePending, true)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false, 'a refused move must not report success')
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(rig.failureCalls[0]?.cwd, rig.sourceCwd, 'the write is located through the header project')
    assert.equal((await rig.meta())?.phase, 'setup-failed')
    assert.equal((await rig.meta())?.setup.failedStep, 'worktree')
  })

  // …and when NEITHER directory can locate the ledger, nothing is written but the
  // cause still says so: "we could not find the ledger" is a diagnosis, not a
  // silent success.
  test('W04-4j 两处都定位不到台账时不写，但 cause 里写明未定位', async () => {
    const rig = await makeRig({
      workingDirectorySetError: 'the host refused the move',
      stubFinalize: true,
      homeService: false,
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) return
    assert.match(second.cause, /^working-directory-failed:/)
    assert.match(second.cause, /ledger not located at /)
    assert.deepEqual(rig.failureCalls, [], 'no phase is invented when the ledger cannot be found')
  })

  // R2 P2-B · `typeof ctx.workingDirectory?.set !== 'function'` 的早退分支同样
  // 是一次「开工失败」：它以前既不写台账也照样返回，run 就永远停在「准备中」。
  // 白名单规则同样适用 —— 并且要用 headerCwd 定位（检出里通常还没有台账）。
  test('W04-4k 宿主没有 workingDirectory.set 时也落 setup-failed(worktree)', async () => {
    const rig = await makeRig({
      dropWorkingDirectorySet: true,
      stubFinalize: true,
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) return
    assert.equal(second.cause, 'working-directory-failed:the host exposes no working-directory service')
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(rig.failureCalls[0]?.cwd, rig.sourceCwd)
    const meta = await rig.meta()
    assert.equal(meta?.phase, 'setup-failed')
    assert.match(String(meta?.setup.errorMessage), /working-directory service/)
  })

  // R3 P2-6 · 早退分支（宿主没有 `workingDirectory.set`）当时把 `recordFailedSetup`
  // 的返回值丢掉了，于是它与 `catch` 分支不对称：同样「两处都定位不到台账」，
  // catch 会说 `ledger not located at …`，早退分支只说一句「没有服务」。诊断信息
  // 丢了，而这个 run 恰恰停在一个谁也看不出原因的状态里。
  test('W04-4l 没有 workingDirectory.set 且两处都定位不到台账时，cause 里写明未定位与两个路径', async () => {
    const rig = await makeRig({
      dropWorkingDirectorySet: true,
      stubFinalize: true,
      homeService: false,
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) return
    assert.match(second.cause, /^working-directory-failed:/)
    assert.match(second.cause, /ledger not located at /)
    assert.ok(second.cause.includes(rig.createdPath), `the checkout path must be named: ${second.cause}`)
    assert.ok(second.cause.includes(rig.sourceCwd), `and so must the header project: ${second.cause}`)
    assert.deepEqual(rig.failureCalls, [], 'no phase is invented when the ledger cannot be found')
  })

  // …and the other half of the same asymmetry: the ledger WAS located but its phase
  // is not a setup phase (`running`). Nothing is written (that would dirty a live
  // run), but the cause must say WHY no `setup-failed` was recorded.
  test('W04-4m 没有 workingDirectory.set 且 phase 为 running 时，cause 里写明该 phase 不可标记', async () => {
    const rig = await makeRig({ dropWorkingDirectorySet: true })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    const metaPath = join(rig.ledger.root, 'run.json')
    const raw = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({ ...raw, phase: 'running' }), 'utf8')

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false)
    if (second.ok) return
    assert.match(second.cause, /^working-directory-failed:/)
    assert.match(second.cause, /ledger phase running is not a setup phase/)
    assert.deepEqual(rig.failureCalls, [], 'a running run must not be relabelled as a failed setup')
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(after.phase, 'running')
    assert.equal(after.setup.failedStep, undefined)
  })

  // R4 A5 · `markSetupFailedOf(...).catch(() => undefined)` 把**写入失败**吞成了
  // 与「已写」和「无需写」完全一样的沉默：`setupFailureNote` 返回 `''`，调用方
  // 于是以为诊断已经落盘。三位一体的诊断必须是三句不同的话：没定位到台账、
  // 台账的 phase 不可标记、**本可标记但写入失败**。
  test('W04-4n setup-failed 写入抛错时，cause 明说没落盘（而不是假装已记录）', async () => {
    const rig = await makeRig({
      dropWorkingDirectorySet: true,
      stubFinalize: true,
      markSetupFailedError: 'the ledger store is read-only',
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false, 'a failed setup never reports success')
    if (second.ok) return
    assert.equal(
      second.cause,
      'working-directory-failed:the host exposes no working-directory service; setup-failed write failed',
    )
    // The write was really attempted (and really failed): this is not "nothing to do".
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    const meta = await rig.meta()
    assert.notEqual(meta?.phase, 'setup-failed', 'a failed write must not look like a recorded one')
  })

  // R5 P2 · A5 把「写入抛错」和「已写」分开了，但 `markSetupFailed` 还有第二种沉默：
  // TOCTOU 下 `updateMeta` 返回 `null`（`run.json` 在 phase 探测之后消失），当前实现
  // 直接 `return`。调用方当时用「调用没抛错」判断 `wrote`，于是这次**什么都没写**的
  // 调用被记成 `wrote: true`——假成功。只有返回值能区分这两件事。
  test('W04-4o setup-failed 写入时台账已消失（TOCTOU）：明说没落盘，不假装已记录', async () => {
    const rig = await makeRig({
      dropWorkingDirectorySet: true,
      stubFinalize: true,
      dropLedgerOnMark: true,
    })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)

    const second = await rig.start(dshRequest(rig))
    assert.equal(second.ok, false, 'a failed setup never reports success')
    if (second.ok) return
    assert.equal(
      second.cause,
      'working-directory-failed:the host exposes no working-directory service; setup-failed write failed',
    )
    // The write really was attempted on a ledger the probe had just read: this is
    // neither "no ledger could be found" nor "the phase may not be relabelled".
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(existsSync(join(rig.ledger.root, 'run.json')), false, 'the ledger really is gone')
  })

  test('W04-5 无 dshWorktree：零行为变化（零 create、一次 set、setup 内 attach、preset 在末尾）', async () => {
    const rig = await makeRig()
    const result = await rig.start({
      cwd: rig.runWorktree,
      projectCwd: rig.sourceCwd,
      guardRunId: rig.ledger.runId,
      permissionPreset: 'danger-full-access',
    })
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(Object.hasOwn(result, 'createdWorktree'), false, 'an ordinary worktree run has no host result')
    assert.equal(rig.createCount, 0)
    assert.deepEqual(rig.calls.filter(call => call === 'wdset'), ['wdset'])
    assert.equal(rig.finalizeCalls.length, 0)
    assert.equal(rig.attachCalls.length, 1, 'the historical attach still runs inside setup')
    assert.equal(rig.attachCalls[0].cwd, rig.runWorktree, 'and still binds the run checkout it was given')

    const attachIndex = rig.calls.indexOf(`attach:${rig.runWorktree}`)
    const presetIndex = rig.calls.indexOf('preset')
    assert.ok(attachIndex >= 0 && presetIndex > attachIndex, `historical order kept: ${rig.calls.join(',')}`)
    assert.equal(rig.calls.includes('create'), false)
  })

  test('W04-6 header 保持源项目，attach 指向 created.path', async () => {
    const rig = await makeRig()
    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    const meta = rig.agentCreates[0].meta as { cwd?: string }
    assert.equal(meta.cwd, rig.sourceCwd, 'the sidebar group stays on the source project')
    assert.equal(rig.attachCalls[0].cwd, rig.createdPath)
    assert.notEqual(rig.createdPath, rig.sourceCwd, 'the checkout is somewhere else entirely')
    assert.deepEqual(rig.workspaceAttaches, [rig.request().carrierId])
  })

  test('W04-7 requestOf 完整透传 projectCwd/dshWorktree，旧台账两键都不存在', () => {
    const frozen = operation({
      projectCwd: '/workspace/source',
      dshWorktree: { name: 'guard/20260101-a', from: 'dev' },
    })
    const request = requestOf(frozen)
    if (request === null) assert.fail('a complete execution input must yield a request')
    assert.equal(request.projectCwd, '/workspace/source')
    assert.deepEqual(request.dshWorktree, { name: 'guard/20260101-a', from: 'dev' })

    const legacy = requestOf(operation())
    if (legacy === null) assert.fail('an old ledger must still yield a request')
    assert.equal(Object.hasOwn(legacy, 'projectCwd'), false)
    assert.equal(Object.hasOwn(legacy, 'dshWorktree'), false)
  })

  test('W04-8 冷恢复不重复建树：台账 pending:false + 目录存在即复用', async () => {
    const rig = await makeRig()
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.createCount, 1)
    const state = await rig.state()
    assert.equal(state?.worktree.pending, false)
    assert.equal(state?.worktree.path, rig.createdPath)

    // Cold start: no live agent, and the session log cannot answer (only the ledger can).
    rig.setLive(false)
    rig.hideSessionRecords()

    const recoveredRequest = requestOf(operation({
      cwd: rig.sourceCwd,
      projectCwd: rig.sourceCwd,
      guardRunId: rig.ledger.runId,
      dshWorktree: { name: rig.ledger.branch },
    }))
    if (recoveredRequest === null) assert.fail('the ledger must yield a recovery request')
    const recovered = await rig.start(recoveredRequest)
    if (!recovered.ok) assert.fail(`cold recovery failed: ${recovered.cause}`)

    assert.equal(rig.createCount, 1, 'the finalized ledger must be reused, never re-created')
    assert.equal(recovered.mode, 'resumed')
    assert.equal(recovered.delivery, 'already-present')
    assert.equal(rig.attachCalls.at(-1)?.cwd, rig.createdPath, 'the recovered mount still binds the checkout')
  })

  test('W04-9 L1 形状：省略 name 交给宿主生成，createdWorktree 回传，且不挂督导', async () => {
    const rig = await makeRig()
    const result = await rig.start({ dshWorktree: { from: 'dev' } })
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.createCount, 1)
    assert.equal(Object.hasOwn(rig.worktreeRequests[0], 'name'), false, 'an omitted name is the host\'s to mint')
    assert.equal(rig.worktreeRequests[0].from, 'dev')
    assert.equal(result.createdWorktree?.branch, 'dsh-generated-1')
    assert.equal(rig.finalizeCalls.length, 0, 'no ledger to finalize')
    assert.equal(rig.attachCalls.length, 0, 'no supervisor on an L1 request')
    assert.equal(rig.goalCount, 0)
  })

  test('W04-10 权限预设服务缺失：在 create 之前失败，零检出、零首消息', async () => {
    const rig = await makeRig({ presetAvailable: false })
    const result = await rig.start(dshRequest(rig))

    // Step 3 must really precede step 4: a missing sandbox service stops the run
    // BEFORE a checkout is created, so no half-built tree is left behind.
    assert.equal(rig.createCount, 0, 'no checkout may be created without the sandbox policy')
    assert.equal(rig.calls.includes('followup'), false)

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a missing preset service must not report success')
    assert.equal(result.cause, 'permission-preset-unavailable')
  })

  test('W04-11 台账指向的目录已消失：绝不静默复用，也不静默在源仓库开工', async () => {
    const rig = await makeRig()
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.createCount, 1)

    // The checkout was archived/removed behind our back.
    await rm(rig.createdPath, { recursive: true, force: true })
    rig.setLive(false)
    rig.hideSessionRecords()

    const recovered = await rig.start(dshRequest(rig))
    assert.equal(recovered.ok, false)
    if (recovered.ok) assert.fail('a vanished checkout must never be silently adopted')
    // It tried to create a fresh one (never "reuse" a path that is gone) and the
    // run is reported as failed — the session is never pointed at the source repo.
    assert.equal(rig.createCount, 2)
    assert.match(recovered.cause, /^worktree-create-failed:/)
    assert.equal(rig.calls.filter(call => call === 'followup').length, 1, 'no second first-message')
  })

  // R5 P1-1 · 台账说 `pending:false`、目录 `stat` 也「在」，但那条目录已经被换成指向
  // 一个**非 git 目录**的软链。旧判据是 `isDirectory(path)`（`stat` 跟随软链），于是
  // 这条检出被当成「可复用」：宿主这次什么都不做，Step 4b 把会话搬进那个没有 git 的
  // 目录，Step 5 的 `changedPaths` 静默返回 `[]`，Step 6 把督导绑在一棵假树上。
  //
  // 复用是不可逆的（台账随后被 finalize 改写成那棵假树），所以这里必须**不复用**、
  // 继续往下走创建新检出 —— 建新树是这条路径的正确兜底，失败才是错的。为了让断言
  // 只测量「是否复用」这一件事，夹具把旧分支一并释放（否则宿主建树会撞同名分支）。
  test('W04-11b 台账记录的检出被换成指向非 git 目录的软链：绝不复用，改为一棵新检出', async () => {
    const rig = await makeRig()
    // 一棵真实检出，但放在宿主池之外：宿主接下来要建的那条路径仍是**空的**，
    // 所以「新建」与「复用」在路径上可区分。
    const earlier = join(await tempRoot('w04-earlier-'), 'checkout')
    await run('git', ['worktree', 'add', '-q', '-b', rig.ledger.branch, earlier], { cwd: rig.sourceCwd })
    await finalizeDshWorktreeRun({
      home: rig.home,
      runId: rig.ledger.runId,
      created: {
        path: earlier,
        branch: rig.ledger.branch,
        baseCommit: await headSha(rig.sourceCwd),
        repositoryRoot: rig.sourceCwd,
      },
    })
    assert.equal((await rig.state())?.worktree.pending, false, 'the ledger offers this checkout for reuse')

    // 人（或一次搬迁）把那条检出换成了指向普通目录的软链。
    const scratch = await tempRoot('w04-scratch-')
    await rm(earlier, { recursive: true, force: true })
    await symlink(scratch, earlier, 'dir')
    assert.equal((await stat(earlier)).isDirectory(), true, 'stat follows the link: the old check read "reusable"')
    assert.equal(existsSync(join(earlier, '.git')), false, 'and the target is not a git checkout')
    // 只释放分支：本用例测量的是「复用与否」，不是分支冲突。
    await run('git', ['worktree', 'prune'], { cwd: rig.sourceCwd })
    await run('git', ['branch', '-D', rig.ledger.branch], { cwd: rig.sourceCwd })

    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`a fresh checkout must be created instead of reusing a linked directory: ${result.cause}`)

    assert.equal(rig.worktreeRequests.length, 1, 'the host is asked for a fresh checkout instead of reusing the link')
    assert.equal(rig.createdPath, result.createdWorktree?.path)
    assert.notEqual(rig.createdPath, earlier, 'the run is moved to a NEW checkout, never into the linked directory')
    assert.equal(existsSync(join(rig.createdPath, '.git')), true, 'and that new checkout really is a git checkout')
    assert.equal(rig.workingDirectorySets.length, 0, 'a freshly created checkout is entered by the host, never twice')
    assert.equal(rig.finalizeCalls.length, 1, 'the ledger is finalized against the new checkout exactly once')
    assert.equal(rig.finalizeCalls[0].created.path, rig.createdPath)
    assert.equal((await rig.state())?.worktree.path, rig.createdPath, 'the ledger follows the new checkout')
    assert.equal(rig.attachCalls.at(-1)?.cwd, rig.createdPath, 'the supervisor binds the new checkout')
  })

  test('W04-12 run-location.harnessHomeOf 的三种边界：抛错的 registry / 空串与纯空白 / 需要 trim', () => {
    // 1) a registry that throws is not a home
    assert.equal(harnessHomeOf({ get(): unknown { throw new Error('registry is gone') } }), null)
    // 2) an empty or whitespace-only answer is not a home
    assert.equal(harnessHomeOf({ get: () => () => '' }), null)
    assert.equal(harnessHomeOf({ get: () => () => '   \t\n ' }), null)
    // 3) a real path is trimmed, because it is about to become a path segment
    assert.equal(harnessHomeOf({ get: () => () => '  /x/y  ' }), '/x/y')
    // …and a missing service is null, never `defaultDshHome()`
    assert.equal(harnessHomeOf({ get: () => undefined }), null)
    assert.equal(harnessHomeOf({}), null)
    assert.equal(harnessHomeOf(null), null)
    assert.equal(harnessHomeOf(undefined), null)
    // A joiner that throws on use (not on lookup) is null as well.
    assert.equal(harnessHomeOf({ get: () => () => { throw new Error('no home') } }), null)
  })

  test('W04-13 ctx 完全没有 dshHomePath：dsh 路径照常启动，finalize 收到 home=null', async () => {
    const rig = await makeRig({ homeService: false, stubFinalize: true })
    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.finalizeCalls.length, 1)
    assert.equal(rig.finalizeCalls[0].home, null, 'an absent home travels as null, never a guessed default')
    assert.deepEqual(rig.calls, ['preset', 'create', 'finalize', `attach:${rig.createdPath}`, 'followup'])
    // Nothing to arm: without a home no ledger is reachable, and that is not a failure.
    assert.equal(rig.calls.includes('goal'), false)
    assert.equal(rig.attachCalls[0].cwd, rig.createdPath)
  })
})

/**
 * T1 · 可选宿主 `forgePanel` 点亮（`docs/23` §4.1）。
 *
 * ── 需求判定表（先冻结，再写断言；期望值只来自需求与宿主契约） ──────────────
 *
 *   T1-A1  `dshForgePanelOf`：face 含 `requestWorktree` ⇒ 返回该 face；缺
 *          `cancelWorktree` 仍返回（调用方跳过 cancel）。—— 见 adapter spec。
 *   T1-A2  无服务 / get 抛错 / 非对象 / 缺 `requestWorktree` / 非函数 ⇒ `undefined`
 *          且不抛。—— 见 adapter spec。
 *   T1-B1  新建 L2（name='guard/<runId>'，from='dev'）：`requestWorktree` 在
 *          `worktrees.create` **之前**被调用，参数恰为
 *          `(session, 'refs/heads/dev', 'guard/<runId>', signal)`。
 *   T1-B2  新建 L1（name/from 均省略）：参数为 `(session, null, null, signal)`。
 *   T1-B3  `from` 为空字符串：按 `null` 传（宿主对空串抛 invalid-branch）。
 *   T1-B4  `name` 为空字符串：按 `null` 传（与 create 的省略语义一致；不允许把
 *          空串交给宿主换一个 invalid-name）。
 *   T1-C1  `worktrees.create` 抛错 ⇒ `cancelWorktree` 恰 1 次，最终仍返回原
 *          `worktree-create-failed:<原 cause>`，零 followup / 零 attach / 零 goal。
 *   T1-C2  `create` 返回非法对象 ⇒ `cancelWorktree` 恰 1 次，返回
 *          `worktree-create-failed:the host returned an invalid worktree`。
 *   T1-D1  无 `forgePanel` 宿主 ⇒ create 照常成功，零报错（行为与今天一致）。
 *   T1-D2  `requestWorktree` 抛错 ⇒ create 照常成功（UI 增强不得阻断建树）。
 *   T1-D3  `cancelWorktree` 抛错 ⇒ 原始 create 失败 cause 不被覆盖。
 *   T1-E1  幂等复用路径（reusable 命中）⇒ 该次 start 的 request 与 cancel 均 0 次
 *          （累计 request 仍只有首次建树那 1 次）。
 */
describe('T1 · 可选宿主 forgePanel 点亮（docs/23 §4.1）', () => {
  const signaled = (value: unknown): boolean => value instanceof AbortSignal

  test('T1-B1 新建 L2：request 先于 create，参数为 (session, refs/heads/dev, guard/<runId>, signal)', async () => {
    const rig = await makeRig({ forgePanel: true })
    const result = await rig.start(dshRequest(rig, { dshWorktree: { name: rig.ledger.branch, from: 'dev' } }))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.forgeRequests.length, 1, 'one announcement per brand-new checkout')
    const [request] = rig.forgeRequests
    assert.equal(request.session, rig.session, 'the host session object, not the agent wrapper')
    assert.equal(request.from, 'refs/heads/dev', 'a LOCAL branch travels as a full ref')
    assert.equal(request.name, rig.ledger.branch, 'the frozen run branch reaches the panel verbatim')
    assert.equal(signaled(request.signal), true, 'the request carries an AbortSignal')

    const announce = rig.calls.indexOf('forge-request')
    const create = rig.calls.indexOf('create')
    assert.ok(announce >= 0, 'the panel must really be announced')
    assert.ok(announce < create, 'the request must precede worktrees.create')
    assert.equal(rig.createCount, 1)
    assert.equal(rig.forgeCancels.length, 0, 'a successful creation is never cancelled')

    // …and the rest of the seven-step order is untouched.
    assert.deepEqual(rig.calls, [
      'preset',
      'forge-request',
      'create',
      'finalize',
      `attach:${rig.createdPath}`,
      'followup',
      'goal',
    ])
  })

  test('T1-B2 新建 L1（name/from 均省略）：参数为 (session, null, null, signal)', async () => {
    const rig = await makeRig({ forgePanel: true })
    const result = await rig.start({ dshWorktree: {} })
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.forgeRequests.length, 1)
    const [request] = rig.forgeRequests
    assert.equal(request.session, rig.session)
    assert.equal(request.from, null, 'an omitted base is HEAD: null, never an empty string')
    assert.equal(request.name, null, 'the host generates the L1 branch')
    assert.equal(signaled(request.signal), true)
    assert.equal(rig.forgeCancels.length, 0)
  })

  test('T1-B3 from 为空字符串：按 null 传（宿主的 invalid-branch 边界）', async () => {
    const rig = await makeRig({ forgePanel: true })
    const result = await rig.start(dshRequest(rig, { dshWorktree: { name: rig.ledger.branch, from: '' } }))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.forgeRequests.length, 1)
    assert.equal(rig.forgeRequests[0].from, null, 'an empty base must never reach the host')
    assert.equal(rig.forgeRequests[0].name, rig.ledger.branch)
    // The create call keeps its historical shape: no `from` key at all.
    assert.equal(Object.hasOwn(rig.worktreeRequests[0], 'from'), false)
  })

  test('T1-B4 name 为空字符串：按 null 传，不让宿主抛 invalid-name', async () => {
    const rig = await makeRig({ forgePanel: true })
    const result = await rig.start(dshRequest(rig, { dshWorktree: { name: '', from: 'dev' } }))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.forgeRequests.length, 1)
    assert.equal(rig.forgeRequests[0].name, null)
    assert.equal(rig.forgeRequests[0].from, 'refs/heads/dev')
    assert.equal(Object.hasOwn(rig.worktreeRequests[0], 'name'), false, 'create also omits an empty name')
  })

  test('T1-C1 create 抛错：cancel 恰 1 次，原 cause / setup-failed 判据不变', async () => {
    const rig = await makeRig({ forgePanel: true, createError: 'WORKTREE_ALREADY_EXISTS' })
    const result = await rig.start(dshRequest(rig))

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a failed checkout must not report success')
    assert.match(result.cause, /^worktree-create-failed:/)
    assert.match(result.cause, /WORKTREE_ALREADY_EXISTS/, 'the original cause survives the cancel')

    assert.equal(rig.forgeCancels.length, 1, 'the dangling request is withdrawn exactly once')
    assert.equal(rig.forgeCancels[0].session, rig.session)
    assert.equal(signaled(rig.forgeCancels[0].signal), true)

    assert.deepEqual(rig.calls.filter(call => call.startsWith('attach:')), [], 'never half-attached')
    assert.equal(rig.calls.includes('followup'), false, 'never sends the first message')
    assert.equal(rig.goalCount, 0, 'never arms a goal')
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.equal(rig.failureCalls[0].cwd, rig.sourceCwd)
    assert.equal((await rig.meta())?.phase, 'setup-failed')
  })

  test('T1-C2 create 返回非法对象：cancel 恰 1 次并返回 worktree-create-failed', async () => {
    const rig = await makeRig({ forgePanel: true, createInvalid: true })
    const result = await rig.start(dshRequest(rig))

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('an invalid worktree must not report success')
    assert.equal(result.cause, 'worktree-create-failed:the host returned an invalid worktree')
    assert.equal(rig.forgeCancels.length, 1)
    assert.equal(rig.calls.includes('followup'), false)
    assert.equal(rig.goalCount, 0)
  })

  test('T1-D1 无 forgePanel 宿主：create 照常成功，零报错（兼容路径）', async () => {
    const rig = await makeRig()
    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.createCount, 1)
    assert.deepEqual(rig.forgeRequests, [])
    assert.deepEqual(rig.forgeCancels, [])
    assert.equal(rig.attachCalls.length, 1)
  })

  test('T1-D1b forgePanel 缺 requestWorktree：视同无宿主，行为零变化', async () => {
    const rig = await makeRig({ forgePanel: 'invalid' })
    const result = await rig.start(dshRequest(rig))
    if (!result.ok) assert.fail(`start failed: ${result.cause}`)

    assert.equal(rig.createCount, 1)
    assert.deepEqual(rig.forgeRequests, [])
    assert.deepEqual(rig.forgeCancels, [], 'a face without requestWorktree is never called at all')
    assert.deepEqual(rig.calls, ['preset', 'create', 'finalize', `attach:${rig.createdPath}`, 'followup', 'goal'])
  })

  test('T1-D2 requestWorktree 抛错：不阻断建树，create 照常成功', async () => {
    const rig = await makeRig({ forgePanel: true, forgeRequestError: 'forgePanel/session-started' })
    const result = await rig.start(dshRequest(rig))

    if (!result.ok) assert.fail(`a UI-only failure must not block the checkout: ${result.cause}`)
    assert.equal(rig.createCount, 1)
    assert.equal(rig.createdPath, result.createdWorktree?.path)
    assert.equal(rig.forgeCancels.length, 0, 'a failed request does not need a cancel')
    assert.equal(rig.attachCalls[0].cwd, rig.createdPath, 'the seven-step order still ran to the end')
    assert.equal(rig.goalCount, 1)
  })

  test('T1-D3 cancelWorktree 抛错：原始 create 失败 cause 不被覆盖', async () => {
    const rig = await makeRig({
      forgePanel: true,
      createError: 'WORKTREE_TIMEOUT',
      forgeCancelError: 'forgePanel/session-busy',
    })
    const result = await rig.start(dshRequest(rig))

    assert.equal(result.ok, false)
    if (result.ok) assert.fail('a failed checkout must not report success')
    assert.match(result.cause, /^worktree-create-failed:/)
    assert.match(result.cause, /WORKTREE_TIMEOUT/, 'the create cause is the one that is reported')
    assert.equal(result.cause.includes('forgePanel/session-busy'), false, 'the cancel error never leaks into the cause')
    assert.equal(rig.forgeCancels.length, 1, 'the cancel was attempted')
    assert.deepEqual(rig.failureCalls.map(call => call.step), ['worktree'])
    assert.match(rig.failureCalls[0].message, /WORKTREE_TIMEOUT/)
  })

  test('T1-E1 复用已有检出：该次 start 的 request / cancel 均为 0 次', async () => {
    const rig = await makeRig({ forgePanel: true })
    const first = await rig.start(dshRequest(rig))
    if (!first.ok) assert.fail(`start failed: ${first.cause}`)
    assert.equal(rig.forgeRequests.length, 1, 'the one real creation is announced once')

    const second = await rig.start(dshRequest(rig, { promptRequestId: 'prompt-t1-forge-reuse' }))
    if (!second.ok) assert.fail(`reuse failed: ${second.cause}`)

    assert.equal(rig.createCount, 1, 'the reuse path really ran (no second create)')
    assert.equal(rig.forgeRequests.length, 1, 'a reused checkout must not be announced again')
    assert.equal(rig.forgeCancels.length, 0, 'a successful reuse is never cancelled')
  })
})

/** Public-service bridge for ordinary zero-history root carrier sessions. */

import type { Context } from '@deepseek-ai/cordis'
import { realpath } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { attachSupervisor, armSupervisorGoal } from './goal-supervisor/attach'
import { carryInLandingRefusalOf, finalizeDshWorktreeRun, markSetupFailed } from './goal-supervisor/create'
import { checkoutUsability, gitCommonDir } from './goal-supervisor/git'
import { harnessHomeOf, locateRunRoot } from './goal-supervisor/run-location'
import { GuardStore } from './goal-supervisor/store'
import type { RunMeta } from './goal-supervisor/schema'
import {
  dshForgePanelOf,
  dshWorktreeServiceOf,
  isDshCreatedWorktree,
  readSessionCreatedWorktrees,
  type DshCreatedWorktree,
  type DshWorktreeServiceFace,
} from './dsh-worktree'
import { SessionId } from '@deepseek-ai/dsh-session'
import { currentModelSelection, type RedlineModelAgent } from './redline-model-selection'
import { warmupWorktree } from './worktree-warmup'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../shared/redline-carrier'
import type { GuardTier } from '../shared/redline-guard-tier'

export interface CarrierAgentOptions {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly maxTokens?: number
}

interface CarrierUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly unknown[]
  readonly source: { readonly kind: string; readonly rpcId?: string }
}

export interface CarrierAgent extends RedlineModelAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly options?: CarrierAgentOptions
  readonly ctx?: unknown
  readonly inbox: { readonly nextTurn: readonly unknown[]; readonly nextStep: readonly unknown[] }
  followup(message: unknown): void
  whenIdle?(): Promise<void>
}

interface CarrierAgentHandle { readonly agent: CarrierAgent; dispose(): Promise<void> }

export interface CarrierSessionControlContext {
  readonly agents: {
    get(id: string): CarrierAgent | undefined
    create(options: Record<string, unknown>): Promise<CarrierAgentHandle>
    resume(options: Record<string, unknown>): Promise<CarrierAgentHandle>
  }
  readonly agentPresets: {
    mount(agentCtx: unknown, preset: string): Promise<unknown>
    resolve?(preset: string): Promise<{ readonly broken?: string }>
    composedPreset?(agentCtx: unknown): string | undefined
  }
  readonly sessionQuery: {
    readSession(id: string): Promise<unknown>
    /**
     * Observation lease over one session log, used to read the host's
     * `plugin:worktree/created` records. Optional: the adapter degrades to "no
     * records" when a composition exposes none.
     */
    observeSession?(id: string, options: { readonly projectionMode: 'all' }): Promise<unknown>
  }
  readonly workspaceRegistry: { get(id: string): { readonly path?: string; attachSession(id: string): Promise<void> } | undefined }
  readonly sessionTitle: { rename(session: unknown, title: string): unknown }
  readonly sessions: { flush(session: unknown): Promise<boolean> }
  /**
   * Host service that moves one live Session's effective directory. A supervisor
   * worktree is entered through it: the header keeps naming the source project,
   * which is what DSH matches against a workspace path when it groups the
   * sidebar. Optional because an older composition mounts no such service.
   */
  readonly workingDirectory?: {
    get?(session: unknown): unknown
    set?(agent: unknown, path: string, signal?: AbortSignal): Promise<unknown>
  }
  /** Present on the Host context; the carrier setup registers its opt-in runtime rule there. */
  readonly get?: (name: string) => unknown
  readonly systemPrompt?: {
    context?(contribution: {
      readonly name: string
      readonly order: number
      readonly text: string
      readonly interpolate: boolean
      readonly required: boolean
    }): unknown
    /**
     * The section face (U10): a supervised run's frozen card is a SECTION, and the
     * carrier copy must use the same face so one name never stacks twice.
     */
    section?(contribution: {
      readonly name: string
      readonly order: number
      readonly text: string
      readonly interpolate: boolean
      readonly required: boolean
    }): unknown
  }
}

export interface CarrierSessionRequest {
  readonly carrierId: string
  /** Effective directory the session works in: the run worktree for a supervised run. */
  readonly cwd: string
  readonly agentPreset: string
  readonly agentOptions: CarrierAgentOptions
  /**
   * Workspace the new session belongs to. DSH ties a session to a workspace only
   * when their paths match exactly, so a supervisor worktree run is created with
   * its SOURCE project as the header directory (and is grouped there) and then
   * moved into the worktree through `workingDirectory.set`.
   */
  readonly workspaceId?: string
  /**
   * Directory recorded in the session header — its DSH workspace and sidebar
   * group. Present only when {@link cwd} is a supervisor worktree: the header
   * names the source project while the session actually works in the run
   * checkout.
   */
  readonly projectCwd?: string
  readonly title: string
  readonly promptRequestId: string
  readonly promptText: string
  /** Opt-in runtime rule re-asserted after compaction; never part of the first message. */
  readonly runtimeAnchor?: string
  /**
   * 护栏档位：`none`（L0）不注册运行时规则；`side-eval` / `supervised` 注册。
   * 缺省 = 旧请求形状，保持历史行为（给了锚点就注册），否则老台账恢复后会掉规则。
   */
  readonly guardTier?: GuardTier
  /** Prepared supervisor run id; when present the run directory already exists. */
  readonly guardRunId?: string
  /** Optional explicit permission preset applied to the newly created session. */
  readonly permissionPreset?: 'danger-full-access'
  /**
   * 只在宿主提供了 `worktrees` 服务时由调用方带上（`docs/23` §4.3）。
   *
   * 一旦出现，这次 `start` 就改走「延迟 DSH 工作树」链路：7 步原子编排、由宿主
   * 把会话搬进新检出、header 仍留源项目。缺省（`undefined`）保持历史行为一字节不
   * 变：插件自建 `.guard/worktrees` 的 run 仍走 `projectCwd` + `workingDirectory.set`。
   */
  readonly dshWorktree?: {
    /** L2 固定 `guard/<runId>`；省略则交给宿主自动生成。 */
    readonly name?: string
    /** 基础分支（如 `dev` / `main`），省略即当前 HEAD。 */
    readonly from?: string
  }
}

export interface CarrierReturnRequest {
  readonly sessionId: string
  readonly agentPreset: string
  readonly agentOptions: CarrierAgentOptions
  readonly requestId: string
  readonly text: string
}

export type CarrierDeliveryResult =
  | { readonly ok: true; readonly delivery: 'sent' | 'already-present'; readonly messageId: string; readonly flushed: boolean }
  | { readonly ok: false; readonly state: 'unknown'; readonly cause: string }

export type CarrierStartResult =
  | {
    readonly ok: true
    readonly mode: 'live' | 'created' | 'resumed'
    readonly delivery: 'sent' | 'already-present'
    readonly messageId: string
    readonly flushed: boolean
    readonly titleStatus: 'succeeded' | 'failed'
    /**
     * 宿主真正创建的工作树（四字段真相，`docs/23` §4.3）。只有 `dshWorktree`
     * 请求会带回它：`anchor.start` 用它把 L1 规则卡落到 `created.path`。
     */
    readonly createdWorktree?: DshCreatedWorktree
  }
  | { readonly ok: false; readonly state: 'unknown'; readonly cause: string }

function codeOf(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function messageIdOf(value: unknown): string | undefined {
  return value !== null && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
    ? (value as { id: string }).id
    : undefined
}

function rpcIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const source = (value as { source?: unknown }).source
  return source !== null && typeof source === 'object' && typeof (source as { rpcId?: unknown }).rpcId === 'string'
    ? (source as { rpcId: string }).rpcId
    : undefined
}

function logMessages(snapshot: unknown): unknown[] {
  if (snapshot === null || typeof snapshot !== 'object') return []
  const events = (snapshot as { events?: unknown }).events
  if (!Array.isArray(events)) return []
  const entered: unknown[] = []
  const inbox: Record<'next-turn' | 'next-step', unknown[]> = { 'next-turn': [], 'next-step': [] }
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const bag = event as { type?: unknown; data?: unknown }
    const data = bag.data
    if (data === null || typeof data !== 'object') continue
    const record = data as Record<string, unknown>
    if (bag.type === 'user/message') entered.push(record.message ?? data)
    if (bag.type === 'agent/inbox/spliced') {
      const target = record.target === 'next-turn' || record.target === 'next-step' ? record.target : null
      if (target === null) continue
      const queue = inbox[target]
      const start = typeof record.start === 'number' && Number.isSafeInteger(record.start) ? record.start : queue.length
      const removedCount = typeof record.removedCount === 'number' && Number.isSafeInteger(record.removedCount) ? record.removedCount : 0
      const inserted: unknown[] = Array.isArray(record.inserted) ? record.inserted as unknown[] : []
      queue.splice(start, removedCount, ...inserted)
    }
  }
  return [...entered, ...inbox['next-step'], ...inbox['next-turn']]
}

type MessageMatch = { readonly kind: 'absent' } | { readonly kind: 'exact'; readonly id: string } | { readonly kind: 'conflict' }

function exactUserText(message: unknown, expectedText: string): boolean {
  if (message === null || typeof message !== 'object') return false
  const bag = message as { role?: unknown; content?: unknown }
  if (bag.role !== 'user' || !Array.isArray(bag.content) || bag.content.length !== 1) return false
  const content = bag.content as unknown[]
  const block = content[0]
  return block !== null && typeof block === 'object'
    && (block as { type?: unknown }).type === 'text'
    && (block as { text?: unknown }).text === expectedText
}

function classifyMessages(messages: readonly unknown[], requestId: string, expectedText: string): MessageMatch {
  let exactId: string | undefined
  for (const message of messages) {
    if (rpcIdOf(message) !== requestId) continue
    const id = messageIdOf(message)
    if (id === undefined || !exactUserText(message, expectedText)) return { kind: 'conflict' }
    exactId = id
  }
  return exactId === undefined ? { kind: 'absent' } : { kind: 'exact', id: exactId }
}

function coldMatch(snapshot: unknown, requestId: string, expectedText: string): MessageMatch {
  return classifyMessages(logMessages(snapshot), requestId, expectedText)
}

/** 生产用真实定时器；单元测试注入一个只记录不等待的实现。 */
function realSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Read back for exact persistence, but allow the just-flushed event to be
 * briefly invisible: a bounded re-read, not a weaker verdict.
 *
 * Only `absent` is retried; `exact` and `conflict` are definite and return
 * immediately. The retry budget is finite, and a final `absent` still fails —
 * nothing is reported as persisted merely because time passed, and no message
 * is ever resent.
 */
async function coldMatchWithRetry(
  ctx: CarrierSessionControlContext,
  sessionId: string,
  requestId: string,
  expectedText: string,
  delays: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<MessageMatch> {
  let match = coldMatch(await ctx.sessionQuery.readSession(SessionId(sessionId)), requestId, expectedText)
  for (const delay of delays) {
    if (match.kind !== 'absent') return match
    await sleep(delay)
    match = coldMatch(await ctx.sessionQuery.readSession(SessionId(sessionId)), requestId, expectedText)
  }
  return match
}

/** Post-flush re-read schedule; tests can inject a zero-delay schedule. */
export const DEFAULT_COLD_READ_DELAYS: readonly number[] = [200, 500, 1000]

export interface CarrierSessionControlOptions {
  readonly sleep?: (ms: number) => Promise<void>
  readonly coldReadDelays?: readonly number[]
  /** 测试注入用；默认即真实 attachSupervisor。 */
  readonly attachSupervisor?: typeof attachSupervisor
  /** 测试注入用；默认即真实 finalizeDshWorktreeRun。 */
  readonly finalizeWorktree?: typeof finalizeDshWorktreeRun
  /** 测试注入用；默认即真实 markSetupFailed。 */
  readonly markSetupFailed?: typeof markSetupFailed
}

function inboxMatch(agent: CarrierAgent, requestId: string, expectedText: string): MessageMatch {
  return classifyMessages([...agent.inbox.nextStep, ...agent.inbox.nextTurn], requestId, expectedText)
}

function failureCause(error: unknown): string {
  return codeOf(error) ?? (error instanceof Error ? error.message : String(error))
}

/**
 * True when two spellings name the same directory.
 *
 * A ledger records what `git` answered (`/private/var/...` on macOS) while a
 * session header may carry the symlinked spelling (`/var/...`); comparing the
 * literal strings would call one project two. A path that cannot be resolved is
 * simply "not the same", never a thrown error.
 */
async function sameDirectory(recorded: string | undefined, expected: string): Promise<boolean> {
  if (recorded === undefined || recorded === '') return false
  if (recorded === expected) return true
  try {
    return await realpath(recorded) === await realpath(expected)
  } catch {
    return false
  }
}

/**
 * True when both directories are checkouts of the SAME repository.
 *
 * "Same directory" is the wrong question for ledger ownership (`docs/23` §1.2
 * R4). A live session may sit in a SUBDIRECTORY of the project or in another
 * linked checkout of it, and `finalizeDshWorktreeRun` rewrites the ledger's two
 * path fields to the host's answers — `workspace` becomes the checkout and
 * `sourceWorkspace` the repository root. Neither is ever the source directory
 * again, so a literal comparison silently answered "not mine" for a run whose
 * own checkout was right there: the retry then fell through to the session-log
 * branch, Step 5 ran a second time and re-appended `worktree.created` while
 * laundering the run's own edits into `baselineDirty` (the exact R1/R2 relapse
 * this replaced).
 *
 * `git rev-parse --git-common-dir` is the cheapest POSITIVE proof of "one
 * repository": the main checkout and every linked worktree of a repository share
 * ONE common git directory, and two unrelated repositories never do. A
 * subdirectory answers with its repository's common directory, which is the
 * whole point.
 *
 * Fail-closed on purpose: either side being unresolvable (`null` — not a git
 * checkout, git missing, an unreadable directory) answers `false`. Ownership is
 * a claim, and a claim needs proof, never a guess.
 */
async function ownedByRepoOf(left: string, right: string): Promise<boolean> {
  if (left === '' || right === '') return false
  const own = await gitCommonDir(left)
  if (own === null) return false
  const other = await gitCommonDir(right)
  if (other === null) return false
  return own === other
}

/** The one wording a host without the directory service gets, on every path. */
const NO_WORKING_DIRECTORY_SERVICE = 'the host exposes no working-directory service'

/** The one failure shape every pre-message step answers. */
type CarrierStartFailure = { readonly ok: false; readonly state: 'unknown'; readonly cause: string }
/** A step that only had to not fail. */
type StepOutcome = { readonly ok: true } | CarrierStartFailure

interface ReusableWorktreeInput {
  readonly ctx: unknown
  readonly carrierId: string
  readonly runId: string | undefined
  readonly sourceCwd: string
  readonly home: string | null
  readonly name: string | undefined
}

/** A reused checkout, plus WHERE the proof came from — Step 5 depends on it. */
/**
 * 回收一个**本次调用刚建、零改动**的检出（F3）。
 *
 * 资格由宿主自己复核：仍是该仓的已注册检出、停在记录的分支上、`git status` 干净、
 * 没有子模块。任何一条不满足就返回 `false` 并原样保留 —— 拿不到「删错」的机会。
 * 分支不删（那是另一件事，写进失败原因让人自己处理）。
 */
export async function recycleCreatedWorktreeOf(
  worktrees: DshWorktreeServiceFace,
  created: DshCreatedWorktree,
): Promise<boolean> {
  if (typeof worktrees.removeCheckout !== 'function') return false
  return await worktrees.removeCheckout(
    {
      path: created.path,
      branch: created.branch,
      baseCommit: created.baseCommit,
      repositoryRoot: created.repositoryRoot,
    },
    undefined,
    () => true,
  )
}

interface ReusableDshWorktree {
  readonly created: DshCreatedWorktree
  /**
   * `true` only when the run's own ledger already recorded the host's result
   * (`worktree.mode: 'dsh'`, `pending: false`, the four host fields, and
   * `run.json.worktreePending: false`).
   *
   * That means `finalizeDshWorktreeRun` — the whole of Step 5 — has already run
   * for this checkout. `false` is the crash window between `worktrees.create` and
   * `finalize`: the host made a checkout, the session log names it, and the
   * ledger still says `pending: true`, so the write-back is still owed.
   */
  readonly alreadyFinalized: boolean
}

/**
 * A checkout this run already owns, or `undefined` when one must be created.
 *
 * Two independent proofs, both required to be on disk (`docs/23` §4.3 step 4):
 *
 *   1. the run's own ledger says `pending: false` and names a live directory —
 *      this is what makes a cold recovery idempotent even without a session log;
 *   2. the session log carries the host's `plugin:worktree/created` record — this
 *      is what makes a plain retry idempotent after `finalize` moved `workspace`.
 *
 * The two proofs are NOT equivalent, and the answer says which one fired: proof 1
 * means Step 5 already ran (so it must not run again — see
 * {@link ReusableDshWorktree.alreadyFinalized}), while proof 2 means the checkout
 * merely exists and the ledger write-back is still owed.
 *
 * A directory that no longer exists is never "reuse": the run would then work in
 * a path nobody can see, so the caller must create a fresh checkout instead.
 */
async function reusableDshWorktree(input: ReusableWorktreeInput): Promise<ReusableDshWorktree | undefined> {
  if (input.runId !== undefined) {
    const located = await locateRunRoot({ cwd: input.sourceCwd, runId: input.runId, home: input.home })
    if (located !== null) {
      const store = new GuardStore(located.root)
      const meta = await store.readMeta()
      const state = await store.readState()
      const path = state?.worktree.path
      const branch = state?.worktree.branch
      const baseCommit = state?.worktree.baseCommit
      const repositoryRoot = state?.worktree.repositoryRoot
      // Ownership is part of the answer: plugin data is shared by every project,
      // so a same-named run of ANOTHER checkout is not this run.
      //
      // And it is "the same REPOSITORY", not "the same directory": the source
      // session may sit in a subdirectory of the project or in another linked
      // checkout of it (`docs/23` §1.2 R4), while `finalize` has already rewritten
      // both path fields to the host's spellings. `sourceWorkspace` is probed
      // first because that IS the repository root once finalize ran; before it
      // ran, both fields hold the source directory, so either spelling answers
      // the same repository.
      //
      // Loosening it to "any repository" would be a different defect: a
      // same-named run of another project would then be adopted as this run's
      // own checkout (see test `W04-R5`).
      const runIdOk = meta !== null && state !== null
        && meta.runId === input.runId && state.runId === input.runId
      const ownedRoot = (typeof meta?.sourceWorkspace === 'string' && meta.sourceWorkspace !== ''
        ? meta.sourceWorkspace
        : meta?.workspace) ?? ''
      const owned = runIdOk && await ownedByRepoOf(ownedRoot, input.sourceCwd)
      const named = input.name === undefined || input.name === ''
        || (typeof branch === 'string' && branch === input.name)
      if (owned && named && state.worktree.pending === false
        && typeof path === 'string' && path !== ''
        && typeof branch === 'string' && branch !== ''
        && typeof baseCommit === 'string' && baseCommit !== ''
        && typeof repositoryRoot === 'string' && repositoryRoot !== ''
        // A directory that merely EXISTS is not a reusable checkout: `stat`
        // follows symlinks, so a link to a scratch directory (or to another
        // repository's checkout) used to pass here, the host was never asked for
        // a fresh tree, and Step 4b moved the session into a directory with no
        // git, no scope audit and no checkpoint. Reuse therefore needs the whole
        // proof: a real directory, a git checkout, and THIS run's repository.
        //
        // An unusable checkout is not a failure here — it is "cannot reuse", and
        // creating a fresh tree (the caller's fallback) is the correct repair.
        && await checkoutUsability(input.sourceCwd, path) === 'ok') {
        // "Finalized" needs BOTH halves of Step 5 to be visible. `finalize` writes
        // `tasks.json` first and `run.json` second, so a crash in that window
        // leaves `pending: false` next to `worktreePending: true`; treating that
        // as complete would strand the run in "preparing" forever, so the
        // repair path (run Step 5 again) is the honest answer there.
        //
        // Those two flags are not enough on their own either: a hand-edited
        // `run.json` can say `worktreePending: false` while `workspace` still
        // names the SOURCE project, because finalize is the only writer that moves
        // both. Requiring `setup.worktree === true` AND `workspace === the recorded
        // checkout` closes that gap without weakening anything — the honest path
        // through `finalizeDshWorktreeRun` has always written exactly that pair.
        return {
          created: { path, branch, baseCommit, repositoryRoot },
          // `setup` is required by the TYPE, but `readMeta` only parses JSON: a
          // hand-edited or half-written `run.json` can omit it, so the proof is
          // re-read as a value instead of trusted through the type.
          alreadyFinalized: state.worktree.mode === 'dsh'
            && meta.worktreePending === false
            && (meta.setup as RunMeta['setup'] | undefined)?.worktree === true
            && await sameDirectory(meta.workspace, path),
        }
      }
    }
  }
  const wanted = input.name
  for (const record of await readSessionCreatedWorktrees(input.ctx, input.carrierId)) {
    if (wanted !== undefined && wanted !== '' && record.branch !== wanted) continue
    // Same proof as the ledger branch: the session log names a checkout the host
    // once created, and a link that no longer leads to this run's repository is
    // not that checkout any more.
    if (await checkoutUsability(input.sourceCwd, record.path) !== 'ok') continue
    // Only the session log can name this checkout, so its ledger write-back has
    // not happened yet: Step 5 must still run.
    return { created: record, alreadyFinalized: false }
  }
  return undefined
}

/**
 * The `from` argument the optional forge panel expects: a FULL ref, or `null`.
 *
 * A blank base means HEAD to this plugin (the create request omits the key), and
 * the host answers `forgePanel/invalid-branch` for an EMPTY string — so blank is
 * normalised to `null` here rather than forwarded verbatim.
 */
function forgeBaseRefOf(from: string | undefined): string | null {
  return from === undefined || from === '' ? null : `refs/heads/${from}`
}

/**
 * The `name` argument the optional forge panel expects: a branch name or `null`.
 *
 * `null` is the host's "generate one per attempt"; a blank name would instead be
 * refused as `forgePanel/invalid-name`, and the create request already treats
 * blank as omitted, so the two paths agree on the same meaning.
 */
function forgeBranchNameOf(name: string | undefined): string | null {
  return name === undefined || name === '' ? null : name
}

/**
 * Light up the host's optional forge panel BEFORE the checkout exists.
 *
 * Purely a UI enhancement (`docs/23` §4.1): the sidebar branch icon, hover card,
 * diff base and recovery all read the panel's own request, while the checkout
 * below is created by `worktrees.create`. Three rules keep it optional:
 *
 *   1. No service, or a face without `requestWorktree`, answers `undefined` and
 *      nothing is called — a host without the panel keeps its exact behavior.
 *   2. A refused request (`forgePanel/session-started`, `session-busy`,
 *      `invalid-name`, …) is swallowed: the announcement must never block the
 *      run that the human actually asked for.
 *   3. Only a path that is about to REALLY create a checkout calls this; a
 *      reused checkout is neither announced nor cancelled.
 */
async function requestForgeWorktree(
  ctx: unknown,
  agent: { readonly session: unknown },
  request: { readonly name?: string; readonly from?: string },
): Promise<void> {
  const forge = dshForgePanelOf(ctx)
  if (forge === undefined) return
  try {
    await forge.requestWorktree(
      agent.session,
      forgeBaseRefOf(request.from),
      forgeBranchNameOf(request.name),
      new AbortController().signal,
    )
  } catch {
    // UI-only: a host that refuses the announcement is not a failed checkout.
  }
}

/**
 * Withdraw the panel request after the checkout could not be created.
 *
 * Best effort in both senses: a face without `cancelWorktree` is skipped, and a
 * cancel that throws is swallowed so the caller's original
 * `worktree-create-failed:<cause>` stays the reason the human sees. The host
 * turns a cancel with no open request into a no-op, so calling it after a
 * request the host already forgot is safe.
 */
async function cancelForgeWorktree(
  ctx: unknown,
  agent: { readonly session: unknown },
): Promise<void> {
  const forge = dshForgePanelOf(ctx)
  if (forge === undefined) return
  if (typeof forge.cancelWorktree !== 'function') return
  try {
    // A METHOD call (not a detached reference), so the face keeps its receiver.
    await forge.cancelWorktree(agent.session, new AbortController().signal)
  } catch {
    // The create failure is the one the human must see; never mask it.
  }
}

/** Narrow an optional service face without asserting on an already-typed union. */
function systemPromptFace(value: unknown): CarrierSessionControlContext['systemPrompt'] {
  return value !== null && typeof value === 'object' ? value : undefined
}

/**
 * The phase of the ledger one REUSED checkout belongs to, or `null` when there is
 * no readable record at that path.
 *
 * A null answer is deliberately NOT "ready": a missing ledger cannot be dirtied,
 * and {@link markSetupFailed} would write nothing for it anyway.
 */
async function setupPhaseOf(cwd: string, runId: string, home: string | null): Promise<RunMeta['phase'] | null> {
  const located = await locateRunRoot({ cwd, runId, home, workspace: cwd })
  if (located === null) return null
  try {
    const meta = await new GuardStore(located.root).readMeta()
    return meta === null ? null : meta.phase
  } catch {
    return null
  }
}

/**
 * The three phases a failed setup may relabel — a WHITELIST, never a blacklist.
 *
 * A phase the host has not written yet (`undefined`), an `aborted` run and a
 * `running` / `completed` one all mean the same thing here: this directory move
 * is not the story of that run, and rewriting it would dirty a ledger that is
 * either dead or already telling the truth about real work. Only a run that has
 * not really begun can honestly become `setup-failed`.
 */
const SETUP_FAILURE_MARKABLE: ReadonlySet<RunMeta['phase']> = new Set(['creating', 'ready', 'setup-failed'])

interface SetupFailureTarget {
  /** The phase the ledger reports, or `null` when no ledger could be read at all. */
  readonly phase: RunMeta['phase'] | null
  /** The directory the ledger was found through, or `null` when it was not found. */
  readonly cwd: string | null
}

/** What one Step 4b failure achieved on disk: where, and whether the write landed. */
interface SetupFailureRecord {
  readonly target: SetupFailureTarget
  /**
   * `null` when no write was attempted (no ledger, or a phase that must not be
   * relabelled); `true`/`false` when `markSetupFailed` really ran. `false` is the
   * only state that means "the diagnosis is NOT on disk".
   */
  readonly wrote: boolean | null
}

/**
 * Locate a run's ledger for a Step 4b failure, trying the checkout and then the
 * header project.
 *
 * The second attempt is not a convenience: between `worktrees.create` (step 4)
 * and `finalizeDshWorktreeRun` (step 5) the ledger still belongs to the SOURCE
 * project (`workspace = source`, `worktreePending: true`), so a lookup inside the
 * freshly created checkout finds nothing. A crash in exactly that window used to
 * leave the run silently stuck in "preparing" with no recorded reason.
 */
async function setupFailureTargetOf(
  runId: string,
  checkout: string,
  headerCwd: string,
  home: string | null,
): Promise<SetupFailureTarget> {
  const phaseInCheckout = await setupPhaseOf(checkout, runId, home)
  if (phaseInCheckout !== null) return { phase: phaseInCheckout, cwd: checkout }
  if (headerCwd !== checkout) {
    const phaseInHeader = await setupPhaseOf(headerCwd, runId, home)
    if (phaseInHeader !== null) return { phase: phaseInHeader, cwd: headerCwd }
  }
  return { phase: null, cwd: null }
}

/** One controller owns live handles and per-carrier critical sections. */
export function createRedlineSessionControl(
  ctx: CarrierSessionControlContext,
  options: CarrierSessionControlOptions = {},
) {
  const coldDelays = options.coldReadDelays ?? DEFAULT_COLD_READ_DELAYS
  const coldSleep = options.sleep ?? realSleep
  // Production always uses the real collaborators; the seam exists so a test can
  // watch the ORDER of the seven steps without a live host.
  const attachSupervisorOf = options.attachSupervisor ?? attachSupervisor
  const finalizeWorktreeOf = options.finalizeWorktree ?? finalizeDshWorktreeRun
  const markSetupFailedOf = options.markSetupFailed ?? markSetupFailed
  const handles = new Map<string, CarrierAgentHandle>()
  const locks = new Map<string, Promise<void>>()

  const locked = async <T>(id: string, operation: () => Promise<T>): Promise<T> => {
    const previous = locks.get(id) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => gate)
    locks.set(id, tail)
    await previous
    try { return await operation() } finally {
      release()
      if (locks.get(id) === tail) locks.delete(id)
    }
  }

  const start = async (request: CarrierSessionRequest): Promise<CarrierStartResult> => await locked(request.carrierId, async () => {
    // ── Step 1 · capability probe, ZERO side effects (`docs/23` §4.3) ────────
    // A `dsh` request is a promise to the host service; without it, creating a
    // session would leave an ungrouped orphan whose checkout nobody can make.
    // Refuse BEFORE `agents.get/create`, so a test can assert 0 sessions.
    const dshWorktree = request.dshWorktree
    const wantsDshWorktree = dshWorktree !== undefined
    const worktrees = wantsDshWorktree ? dshWorktreeServiceOf(ctx) : undefined
    if (wantsDshWorktree && worktrees === undefined) {
      return { ok: false, state: 'unknown', cause: 'worktree-service-unavailable' }
    }
    const guardRunId = request.guardRunId !== undefined && request.guardRunId !== '' ? request.guardRunId : undefined
    // The header directory — and the workspace owner of a worktree run — is the
    // SOURCE project: that is what DSH groups the sidebar by, and what the host's
    // own `worktrees.create` leaves in place while it moves the effective cwd.
    // An empty string is not a directory: fall back exactly like before.
    const headerCwd = typeof request.projectCwd === 'string' && request.projectCwd !== ''
      ? request.projectCwd
      : request.cwd
    const home = harnessHomeOf(ctx)
    let agent = ctx.agents.get(SessionId(request.carrierId))
    let mode: 'live' | 'created' | 'resumed' = 'live'
    let presenceSnapshot: unknown
    let capturedAgentCtx: unknown
    const hostSystemPrompt = systemPromptFace(ctx.get?.('systemPrompt') ?? ctx.systemPrompt)
    // L0 is a clean new session: an explicitly tier-none request never grows a
    // rule card, even if a client echoed an anchor. An ABSENT tier keeps the
    // historical shape (anchor present ⇒ registered) so an old ledger recovers
    // with its rules intact.
    const runtimeAnchor = request.runtimeAnchor
    const wantsRuntimeAnchor = runtimeAnchor !== undefined && request.guardTier !== 'none'
    // A supervised (L2) request freezes its card as a SECTION (U10). Registering
    // the carrier copy as a CONTEXT of the same name would show the model two
    // frozen cards after a cold start, so the supervised path prefers `section`
    // and only falls back to `context` when the host has no section face.
    const supervised = guardRunId !== undefined
    if (wantsRuntimeAnchor
      && !(supervised && typeof hostSystemPrompt?.section === 'function')
      && typeof hostSystemPrompt?.context !== 'function') {
      return { ok: false, state: 'unknown', cause: 'runtime-context-unavailable' }
    }
    // A run worktree is entered through the Host directory move, never by making
    // the header (and therefore the sidebar group) point at the checkout. Refuse
    // BEFORE creating anything when that service is missing: an ungrouped orphan
    // session is worse than an actionable failure.
    //
    // A DSH checkout is the exception: `worktrees.create` moves the session itself,
    // so a second move would fight the host. That branch never touches it.
    const projectCwd = wantsDshWorktree
      ? undefined
      : (typeof request.projectCwd === 'string' && request.projectCwd !== '' && request.projectCwd !== request.cwd
        ? request.projectCwd
        : undefined)
    if (projectCwd !== undefined && typeof ctx.workingDirectory?.set !== 'function') {
      return { ok: false, state: 'unknown', cause: 'working-directory-unavailable' }
    }

    if (agent === undefined) {
      try {
        presenceSnapshot = await ctx.sessionQuery.readSession(SessionId(request.carrierId))
        mode = 'resumed'
      } catch (error) {
        if (codeOf(error) !== 'SESSION_QUERY_SESSION_NOT_FOUND') {
          return { ok: false, state: 'unknown', cause: failureCause(error) }
        }
        mode = 'created'
      }

      if (ctx.agentPresets.resolve !== undefined) {
        const preset = await ctx.agentPresets.resolve(request.agentPreset)
        if (preset.broken !== undefined) return { ok: false, state: 'unknown', cause: `preset-broken:${preset.broken}` }
      }
      const setup = async (agentCtx: unknown, agent: unknown): Promise<void> => {
        // ── Step 2 · preset + frozen card only ───────────────────────────────
        // A `dsh` checkout does not exist yet at this point, so the supervisor
        // cannot be mounted here: binding it to `request.cwd` is exactly the R1
        // defect (Turn 1 would run in the source repository).
        capturedAgentCtx = agentCtx
        await ctx.agentPresets.mount(agentCtx, request.agentPreset)
        if (wantsRuntimeAnchor) {
          const systemPrompt = systemPromptFace((agentCtx as { get?: (name: string) => unknown }).get?.('systemPrompt')
            ?? (agentCtx as { systemPrompt?: unknown }).systemPrompt)
          const contribution = {
            name: RUNTIME_ANCHOR_NAME,
            order: RUNTIME_ANCHOR_ORDER,
            text: runtimeAnchor,
            interpolate: false,
            required: true,
          }
          if (supervised && typeof systemPrompt?.section === 'function') {
            systemPrompt.section(contribution)
          } else if (typeof systemPrompt?.context === 'function') {
            systemPrompt.context(contribution)
          } else {
            throw new Error('runtime-context-unavailable')
          }
        }
        if (!wantsDshWorktree && guardRunId !== undefined) {
          try {
            await attachSupervisorOf({
              ctx: ctx as never,
              agentCtx: agentCtx as never,
              agent: agent as never,
              runId: guardRunId,
              cwd: request.cwd,
            })
          } catch (error) {
            // The run directory exists but cannot be mounted: record it before the
            // session is created so the card can explain the failure.
            const message = error instanceof Error ? error.message : 'supervisor attach failed'
            await markSetupFailedOf(request.cwd, guardRunId, 'anchors', message).catch(() => undefined)
            throw error
          }
        }
      }
      let handle: CarrierAgentHandle
      try {
        handle = mode === 'created'
          ? await ctx.agents.create({
            sessionId: SessionId(request.carrierId),
            // The header names the project the run belongs to; the run worktree
            // is entered right below, once the agent is live.
            meta: { cwd: headerCwd, agentPreset: request.agentPreset },
            agentOptions: request.agentOptions,
            setup,
          })
          : await ctx.agents.resume({
            resumeSessionId: SessionId(request.carrierId),
            agentOptions: request.agentOptions,
            setup,
          })
      } catch (error) {
        return { ok: false, state: 'unknown', cause: `carrier-create-failed:${failureCause(error)}` }
      }
      handles.set(request.carrierId, handle)
      agent = handle.agent
    }

    /** Apply the confirmed permission preset exactly once, wherever the order puts it. */
    const applyPermissionPreset = (target: CarrierAgent): StepOutcome => {
      if (request.permissionPreset === undefined) return { ok: true }
      const presets = ctx.get?.('permissionPresets') as { set?(session: unknown, preset: string): void } | undefined
      if (typeof presets?.set !== 'function') {
        return { ok: false, state: 'unknown', cause: 'permission-preset-unavailable' }
      }
      try {
        presets.set(target.session, request.permissionPreset)
        return { ok: true }
      } catch (error) {
        return { ok: false, state: 'unknown', cause: `permission-preset-failed:${failureCause(error)}` }
      }
    }

    // Where the session actually works from here on: the host checkout for a
    // `dsh` request, the requested cwd (a plugin-owned worktree or the project)
    // for every historical shape.
    let effectiveCwd = request.cwd
    let createdWorktree: DshCreatedWorktree | undefined

    if (wantsDshWorktree && worktrees !== undefined) {
      // ── Step 3 · permission preset BEFORE the checkout exists ──────────────
      // The run's first turn is audited in the checkout; a session still on the
      // old sandbox policy would have its very first tool call refused.
      const presetResult = applyPermissionPreset(agent)
      if (!presetResult.ok) return presetResult

      // ── Step 4 · idempotent checkout ───────────────────────────────────────
      // A retry (or a cold recovery) must reuse what already exists: creating a
      // second checkout for one run id answers WORKTREE_ALREADY_EXISTS, and the
      // operator is left with a zombie run.
      const reusable = await reusableDshWorktree({
        ctx,
        carrierId: request.carrierId,
        runId: guardRunId,
        sourceCwd: headerCwd,
        home,
        name: dshWorktree.name,
      })
      // A checkout this run already owns: `docs/23` §4.3 step 4 says to reuse it
      // directly and never call `worktrees.create` twice. `alreadyFinalized` is
      // reported separately because Step 5 is owed on some reuses and not on
      // others (see `reusableDshWorktree`).
      let created = reusable?.created
      // 这个检出是不是**本次调用**新建的：回收只对它成立（复用的检出可能带着
      // 上一轮的产出，删掉就是毁数据）。
      let createdByThisCall = false
      if (created === undefined) {
        // ── Step 3c · 引入落点必须在建树之前就成立（F3）──────────────────
        // 一条注定被拒的引入不该先花掉一个检出和一次依赖预热：2026-12-09 那次
        // 失败留下了一个 752 MB 的工作树，而拒绝原因在发车前就是确定的事实。
        // 判定用的是与自检 CLI / 卡片预检同一份 `card-lint`（R4），不是第二套规则。
        // 内部错误按「问不出来」处理（继续走），因为最终判定仍在 finalize 落地那一刻。
        if (guardRunId !== undefined) {
          const refusal = await carryInLandingRefusalOf({
            sourceCwd: headerCwd,
            runId: guardRunId,
            home,
            // 判的必须是**这次真正要检出的那棵树**：`dshWorktree.from` 选了别的分支时，
            // 拿 HEAD 去问会给出与落地不同的结论（F32）。
            ...(dshWorktree.from === undefined || dshWorktree.from === '' ? {} : { baseRef: dshWorktree.from }),
          }).catch(() => null)
          if (refusal !== null) {
            await markSetupFailedOf(headerCwd, guardRunId, 'worktree', refusal, home).catch(() => undefined)
            return { ok: false, state: 'unknown', cause: `carry-in-landing-conflict:${refusal}` }
          }
        }
        // ── Step 4 · optional forge panel announcement (`docs/23` §4.1) ─────
        // Only the path that is about to REALLY create a checkout announces it;
        // a reused one is neither announced nor cancelled. The call is placed
        // after the permission preset (step 3) so an already-refused run never
        // leaves a dangling request, and before `create` because the panel needs
        // the request to exist when the checkout appears.
        await requestForgeWorktree(ctx, agent, dshWorktree)
        try {
          created = await worktrees.create(agent, {
            ...(dshWorktree.name === undefined || dshWorktree.name === '' ? {} : { name: dshWorktree.name }),
            ...(dshWorktree.from === undefined || dshWorktree.from === '' ? {} : { from: dshWorktree.from }),
          })
        } catch (error) {
          // Failure isolation: nothing is mounted, no first message, no goal.
          const message = failureCause(error)
          // The checkout will never appear, so the announcement must not stay
          // pending. A cancel that throws is swallowed inside the helper.
          await cancelForgeWorktree(ctx, agent)
          if (guardRunId !== undefined) {
            await markSetupFailedOf(headerCwd, guardRunId, 'worktree', message, home).catch(() => undefined)
          }
          return { ok: false, state: 'unknown', cause: `worktree-create-failed:${message}` }
        }
        if (!isDshCreatedWorktree(created)) {
          const message = 'the host returned an invalid worktree'
          await cancelForgeWorktree(ctx, agent)
          if (guardRunId !== undefined) {
            await markSetupFailedOf(headerCwd, guardRunId, 'worktree', message, home).catch(() => undefined)
          }
          return { ok: false, state: 'unknown', cause: `worktree-create-failed:${message}` }
        }
        createdByThisCall = true
        // Deterministic zero-token warmup (project hook or offline deps); fail-open.
        await warmupWorktree(created.path, created.repositoryRoot)
      }
      createdWorktree = created
      effectiveCwd = created.path

      // ── Step 4b · a REUSED checkout still has to be entered ────────────────
      // `worktrees.create` moves the session itself, so a freshly created
      // checkout needs nothing here. A reused one is the opposite: the host did
      // nothing this time, so a live session can still sit in the source project
      // — the supervisor would then bind the checkout while every model tool ran
      // in the source repository. The move is idempotent, so it is only issued
      // when the session is really somewhere else, and a failure is reported
      // instead of silently continuing in the wrong directory.
      if (reusable !== undefined) {
        let current: unknown
        try {
          current = ctx.workingDirectory?.get?.(agent.session)
        } catch {
          // A throwing reader is "not known to be there": the move below decides.
          current = undefined
        }
        const alreadyThere = typeof current === 'string' && current !== ''
          && await sameDirectory(current, reusable.created.path)
        if (!alreadyThere) {
          /**
           * Record the failure on a ledger that may still be relabelled, and report
           * where that ledger was found (so the caller can say when it was not).
           *
           * `wrote` is `null` when nothing was attempted (no ledger, or a phase that
           * must not be rewritten) and a boolean only when a write really ran. The
           * failure branch used to be swallowed by `.catch(() => undefined)`, which
           * made "the ledger refused the write" indistinguishable from "there was
           * nothing to write" — and let the caller believe the diagnosis was saved.
           */
          const recordFailedSetup = async (message: string): Promise<SetupFailureRecord> => {
            if (guardRunId === undefined) return { target: { phase: null, cwd: null }, wrote: null }
            const target = await setupFailureTargetOf(guardRunId, reusable.created.path, headerCwd, home)
            if (target.cwd !== null && target.phase !== null && SETUP_FAILURE_MARKABLE.has(target.phase)) {
              // `markSetupFailed` ANSWERS whether it wrote: `false` is the TOCTOU
              // window (the record was found by the phase probe and was gone when
              // the write ran). `then(() => true)` used to report that window as a
              // saved diagnosis, which is exactly the lie this branch exists to
              // prevent — "did not throw" is not "recorded".
              const wrote = await markSetupFailedOf(target.cwd, guardRunId, 'worktree', message, home)
                .catch(() => false)
              return { target, wrote }
            }
            return { target, wrote: null }
          }
          /**
           * What the ledger said about recording this Step 4b failure.
           *
           * Three different silences used to look identical to the human: "no ledger
           * could be found", "the ledger is here but its phase must not be
           * rewritten" and "the write was attempted and failed" all produced a bare
           * `working-directory-failed:…`, so a run that stays in "preparing" had no
           * explanation anywhere. All three — and both branches (the missing-service
           * early return and a rejected move) — report it here, `; `-joined.
           */
          const setupFailureNote = (record: SetupFailureRecord): string => {
            if (guardRunId === undefined) return ''
            const notes: string[] = []
            const { target, wrote } = record
            if (target.cwd === null) {
              notes.push(`ledger not located at ${reusable.created.path} or ${headerCwd}`)
            } else if (target.phase === null || !SETUP_FAILURE_MARKABLE.has(target.phase)) {
              notes.push(`ledger phase ${String(target.phase)} is not a setup phase`)
            }
            if (wrote === false) notes.push('setup-failed write failed')
            return notes.map(note => `; ${note}`).join('')
          }
          if (typeof ctx.workingDirectory?.set !== 'function') {
            // The move cannot even be attempted — still a failed setup, and the
            // human must be able to see why instead of reading "preparing" forever.
            const record = await recordFailedSetup(NO_WORKING_DIRECTORY_SERVICE)
            return {
              ok: false,
              state: 'unknown',
              cause: `working-directory-failed:${NO_WORKING_DIRECTORY_SERVICE}${setupFailureNote(record)}`,
            }
          }
          try {
            await ctx.workingDirectory.set(agent, reusable.created.path)
          } catch (error) {
            const message = failureCause(error)
            // A run that has NOT started working yet is a failed setup the human
            // must be able to see (`SETUP_FAILURE_MARKABLE`). A `running` one is
            // NOT: rewriting its phase would dirty a live run over a directory
            // move that failed on a retry, and the ledger would then lie about
            // work already done.
            const record = await recordFailedSetup(message)
            return { ok: false, state: 'unknown', cause: `working-directory-failed:${message}${setupFailureNote(record)}` }
          }
        }
      }

      // ── Step 5 · ledger + clean baseline, in the checkout ─────────────────
      //
      // `finalizeDshWorktreeRun` exists for a checkout THIS call created: its job
      // is to point the ledger at the new tree, to strip the SOURCE repository's
      // pre-existing dirt out of the baseline, and to record `worktree.created`.
      // A checkout reused from an ALREADY-FINALIZED ledger needs none of that —
      // and re-running it is actively wrong in two ways (`docs/23` §4.3 steps 4/5):
      //
      //   R1  the append-only ledger would claim the same checkout was created
      //       twice (`state.jsonl` gains a second, identical `worktree.created`);
      //   R2  `baselineDirty` would be recomputed over the RUN'S OWN WORK, so the
      //       files this run already changed would be laundered into "dirty
      //       before we started" and later scope audits would stop reporting
      //       them as out-of-scope.
      //
      // The distinction is NOT "reuse or not": a checkout reused from the SESSION
      // LOG is the crash window between `worktrees.create` and `finalize`, whose
      // ledger is still `pending: true`. That write-back is very much owed, so
      // only `alreadyFinalized` skips this step.
      if (guardRunId !== undefined && reusable?.alreadyFinalized !== true) {
        try {
          await finalizeWorktreeOf({ home, runId: guardRunId, created })
        } catch (error) {
          const message = error instanceof Error ? error.message : 'worktree finalize failed'
          // F3：本次新建、零改动的检出不该留在盘上。宿主复核不过就保留并写明位置，
          // 让人自己决定 —— 这里绝不 `rm -rf` 一个可能带着别人工作的目录。
          const recycled = createdByThisCall
            ? await recycleCreatedWorktreeOf(worktrees, created).catch(() => false)
            : false
          const note = createdByThisCall
            ? (recycled
              ? `；已回收本次新建的检出（分支 ${created.branch} 保留，可手动删除）`
              : `；检出保留在 ${created.path}（分支 ${created.branch}），可手动删除`)
            : ''
          await markSetupFailedOf(headerCwd, guardRunId, 'worktree', message + note, home).catch(() => undefined)
          return { ok: false, state: 'unknown', cause: `worktree-finalize-failed:${message}${note}` }
        }
      }

      // ── Step 6 · mount the supervisor in the checkout ──────────────────────
      if (guardRunId !== undefined) {
        try {
          await attachSupervisorOf({
            ctx: ctx as never,
            agentCtx: (capturedAgentCtx ?? agent.ctx) as never,
            agent,
            runId: guardRunId,
            cwd: effectiveCwd,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : 'supervisor attach failed'
          await markSetupFailedOf(effectiveCwd, guardRunId, 'anchors', message, home).catch(() => undefined)
          return { ok: false, state: 'unknown', cause: `supervisor-attach-failed:${message}` }
        }
      }
    }

    // Move the live session into its run worktree. The committed change is
    // durable (`workspace-root/change`), so a resumed run stays in its checkout,
    // and the header keeps the source project: the sidebar group does not move.
    // It runs before the first message so turn 1 already sees the run directory.
    if (projectCwd !== undefined && ctx.workingDirectory?.set !== undefined) {
      try {
        await ctx.workingDirectory.set(agent, request.cwd)
      } catch (error) {
        return { ok: false, state: 'unknown', cause: `working-directory-failed:${failureCause(error)}` }
      }
    }

    // Arm the supervisor goal only AFTER the user's first task message is
    // queued/confirmed so `goals.create` does not open turn 1 ahead of the
    // first message and strand it in `next-turn`.
    const armIfSupervised = async (): Promise<void> => {
      if (guardRunId === undefined) return
      await armSupervisorGoal({
        ctx: ctx as never,
        agent,
        cwd: effectiveCwd,
        runId: guardRunId,
      })
    }
    const withWorktree = (result: Extract<CarrierStartResult, { ok: true }>): CarrierStartResult =>
      createdWorktree === undefined ? result : { ...result, createdWorktree }

    const actual = currentModelSelection(agent)
    if (actual === undefined || actual.provider !== request.agentOptions.provider || actual.model !== request.agentOptions.model
      || actual.reasoningEffort !== request.agentOptions.reasoningEffort
      || (request.agentOptions.maxTokens !== undefined && agent.options?.maxTokens !== request.agentOptions.maxTokens)) {
      return { ok: false, state: 'unknown', cause: 'carrier-config-mismatch' }
    }
    if (ctx.agentPresets.composedPreset !== undefined && agent.ctx !== undefined
      && ctx.agentPresets.composedPreset(agent.ctx) !== request.agentPreset) {
      return { ok: false, state: 'unknown', cause: 'carrier-preset-mismatch' }
    }

    if (request.workspaceId !== undefined && request.workspaceId !== '') {
      const workspace = ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) return { ok: false, state: 'unknown', cause: 'workspace-not-found' }
      // Membership is validated against the HEADER directory: the account is
      // recorded by project, not by the checkout the run currently works in.
      if (workspace.path !== undefined && workspace.path !== headerCwd) {
        return { ok: false, state: 'unknown', cause: 'workspace-path-mismatch' }
      }
      try { await workspace.attachSession(SessionId(request.carrierId)) } catch (error) {
        return { ok: false, state: 'unknown', cause: `workspace-attach-failed:${request.carrierId}:${failureCause(error)}` }
      }
    }

    // The historical order keeps the preset here; a `dsh` request already applied
    // it as step 3, before the checkout existed.
    if (!wantsDshWorktree && request.permissionPreset !== undefined) {
      const presetResult = applyPermissionPreset(agent)
      if (!presetResult.ok) return presetResult
    }

    let titleStatus: 'succeeded' | 'failed' = 'succeeded'
    try {
      const returned = ctx.sessionTitle.rename(agent.session, request.title)
      // Public 0.2.1 contract is synchronous. A Promise means a nonconforming adapter; do not claim success.
      if (returned instanceof Promise) { titleStatus = 'failed'; void returned.catch(() => undefined) }
    } catch { titleStatus = 'failed' }

    const before = presenceSnapshot ?? await ctx.sessionQuery.readSession(SessionId(request.carrierId))
    const persisted = coldMatch(before, request.promptRequestId, request.promptText)
    if (persisted.kind === 'conflict') return { ok: false, state: 'unknown', cause: 'prompt-request-id-content-conflict' }
    if (persisted.kind === 'exact') {
      await armIfSupervised()
      return withWorktree({ ok: true, mode, delivery: 'already-present', messageId: persisted.id, flushed: false, titleStatus })
    }
    const queued = inboxMatch(agent, request.promptRequestId, request.promptText)
    if (queued.kind === 'conflict') return { ok: false, state: 'unknown', cause: 'prompt-request-id-content-conflict' }
    if (queued.kind === 'exact') {
      const flushed = await ctx.sessions.flush(agent.session)
      if (!flushed) return { ok: false, state: 'unknown', cause: 'prompt-flush-unconfirmed' }
      const cold = await coldMatchWithRetry(ctx, request.carrierId, request.promptRequestId, request.promptText, coldDelays, coldSleep)
      if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'prompt-request-id-content-conflict' : 'prompt-not-persisted' }
      await armIfSupervised()
      return withWorktree({ ok: true, mode, delivery: 'already-present', messageId: cold.id, flushed: true, titleStatus })
    }

    const message = createUserMessage({
      content: [{ type: 'text', text: request.promptText }],
      source: { kind: 'user', rpcId: request.promptRequestId } as never,
    }) as unknown as CarrierUserMessage
    try {
      agent.followup(message)
    } catch (error) {
      return { ok: false, state: 'unknown', cause: failureCause(error) }
    }
    const flushed = await ctx.sessions.flush(agent.session)
    if (!flushed) return { ok: false, state: 'unknown', cause: 'prompt-flush-unconfirmed' }
    const cold = await coldMatchWithRetry(ctx, request.carrierId, request.promptRequestId, request.promptText, coldDelays, coldSleep)
    if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'prompt-request-id-content-conflict' : 'prompt-not-persisted' }
    await armIfSupervised()
    return withWorktree({ ok: true, mode, delivery: 'sent', messageId: cold.id, flushed, titleStatus })
  })

  const deliverToSession = async (request: CarrierReturnRequest): Promise<CarrierDeliveryResult> =>
    await locked(`return:${request.sessionId}`, async () => {
      let agent = ctx.agents.get(SessionId(request.sessionId))
      let before: unknown
      if (agent === undefined) {
        try { before = await ctx.sessionQuery.readSession(SessionId(request.sessionId)) } catch (error) {
          return { ok: false, state: 'unknown', cause: failureCause(error) }
        }
        const setup = async (agentCtx: unknown): Promise<void> => {
          await ctx.agentPresets.mount(agentCtx, request.agentPreset)
        }
        const handle = await ctx.agents.resume({
          resumeSessionId: SessionId(request.sessionId),
          agentOptions: request.agentOptions,
          setup,
        })
        const previousHandle = handles.get(request.sessionId)
        handles.set(request.sessionId, handle)
        if (previousHandle !== undefined && previousHandle !== handle) {
          void Promise.resolve(previousHandle.dispose()).catch(() => undefined)
        }
        agent = handle.agent
      }
      before ??= await ctx.sessionQuery.readSession(SessionId(request.sessionId))
      const persisted = coldMatch(before, request.requestId, request.text)
      if (persisted.kind === 'conflict') return { ok: false, state: 'unknown', cause: 'return-request-id-content-conflict' }
      if (persisted.kind === 'exact') return { ok: true, delivery: 'already-present', messageId: persisted.id, flushed: false }
      const queued = inboxMatch(agent, request.requestId, request.text)
      if (queued.kind === 'conflict') return { ok: false, state: 'unknown', cause: 'return-request-id-content-conflict' }
      if (queued.kind === 'exact') {
        const flushed = await ctx.sessions.flush(agent.session)
        if (!flushed) return { ok: false, state: 'unknown', cause: 'return-flush-unconfirmed' }
        const cold = await coldMatchWithRetry(ctx, request.sessionId, request.requestId, request.text, coldDelays, coldSleep)
        if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'return-request-id-content-conflict' : 'return-not-persisted' }
        return { ok: true, delivery: 'already-present', messageId: cold.id, flushed: true }
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: request.text }],
        source: { kind: 'user', rpcId: request.requestId } as never,
      }) as unknown as CarrierUserMessage
      try {
        agent.followup(message)
      } catch (error) {
        return { ok: false, state: 'unknown', cause: failureCause(error) }
      }
      const flushed = await ctx.sessions.flush(agent.session)
      if (!flushed) return { ok: false, state: 'unknown', cause: 'return-flush-unconfirmed' }
      const cold = await coldMatchWithRetry(ctx, request.sessionId, request.requestId, request.text, coldDelays, coldSleep)
      if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'return-request-id-content-conflict' : 'return-not-persisted' }
      return { ok: true, delivery: 'sent', messageId: cold.id, flushed }
    })

  const dispose = async (): Promise<void> => {
    const active = [...handles.values()]
    handles.clear()
    await Promise.allSettled(active.map(async (handle) => { await handle.dispose() }))
  }

  return { start, deliverToSession, dispose, handles }
}

const serviceControls = new WeakMap<object, ReturnType<typeof createRedlineSessionControl>>()

function service(ctx: Context, name: string): unknown {
  return (ctx as unknown as { get(key: string): unknown }).get(name)
}

/** Adapter for a real Cordis context. It does no one-time service caching. */
export function contextCarrierServices(ctx: Context): CarrierSessionControlContext {
  const agents = service(ctx, 'agents')
  const agentPresets = service(ctx, 'agentPresets')
  const sessionQuery = service(ctx, 'sessionQuery')
  const workspaceRegistry = service(ctx, 'workspaceRegistry')
  const sessionTitle = service(ctx, 'sessionTitle')
  const sessions = service(ctx, 'sessions')
  const systemPrompt = service(ctx, 'systemPrompt')
  const workingDirectory = service(ctx, 'workingDirectory')
  if (agents === undefined || agentPresets === undefined || sessionQuery === undefined
    || workspaceRegistry === undefined || sessionTitle === undefined || sessions === undefined) {
    throw new Error('carrier services are not composed')
  }
  return {
    agents: agents as CarrierSessionControlContext['agents'],
    agentPresets: agentPresets as CarrierSessionControlContext['agentPresets'],
    sessionQuery: sessionQuery as CarrierSessionControlContext['sessionQuery'],
    workspaceRegistry: workspaceRegistry as CarrierSessionControlContext['workspaceRegistry'],
    sessionTitle: sessionTitle as CarrierSessionControlContext['sessionTitle'],
    sessions: sessions as CarrierSessionControlContext['sessions'],
    get: (name: string) => service(ctx, name),
    ...(systemPrompt === undefined ? {} : { systemPrompt: systemPrompt as CarrierSessionControlContext['systemPrompt'] }),
    ...(workingDirectory === undefined
      ? {}
      : { workingDirectory: workingDirectory as CarrierSessionControlContext['workingDirectory'] }),
  }
}

/** One controller per shared AgentRegistry so route and recovery child contexts share locks and AgentHandle ownership. */
export function redlineSessionControlFor(ctx: Context) {
  const services = contextCarrierServices(ctx)
  const key = services.agents as object
  const existing = serviceControls.get(key)
  if (existing !== undefined) return existing
  const control = createRedlineSessionControl(services)
  serviceControls.set(key, control)
  return control
}

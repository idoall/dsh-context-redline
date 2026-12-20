/**
 * Attach the supervisor to one freshly mounted session.
 *
 * Responsibilities here are deliberately small and observable:
 *   - register the ONE dynamic state block from the live ledger;
 *   - install the tool guard the run's enforcement mode asks for;
 *   - on each turn stop, audit the current task's probes and persist results;
 *   - on each step, stop a blocked run and navigate a host goal round without
 *     rewriting the message the round driver reserved.
 *
 * Creating the host goal is NOT part of this module's attach step: `setup` runs
 * before the agent enters the registry, and the goal service rejects any call
 * for an agent that is not live yet. `armSupervisorGoal` therefore runs from the
 * session-control path *after* `agents.create`/`resume` resolves, and is also
 * what a cold start uses to restore a run that was mounted in a previous
 * process.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  GuardEvent, GuardState, ModelRoute, RunMeta, ScopeChangeRequest, SupervisorSubagent,
} from './schema'
import { disposeTraceOf } from './disposal'
import {
  recordSubagentDisposed, recordSubagentRunning, recordSubagentSettled, subagentClosingOf,
  SUBAGENT_PURPOSE_UNREPORTED,
} from './subagent-ledger'
import { failureAction } from './failure-policy'
import { judgeRouteLabel } from './judge-runtime'
import { frozenCardText, renderInstruction, renderNavigation, renderReviewRework, type AnchorProbeCommand } from './anchor'
import { initialGoalRounds, nextGoalRounds, goalExhausted, GOAL_ROUNDS_INITIAL } from './budget'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../shared/redline-carrier'
import { taskKindNoteOf } from '../../shared/redline-card-plan'
import { pathInScope } from './git'
import { DANGER_FULL_ACCESS } from '../../shared/redline-permission'
import { auditTurn, resumeBlockedRun, runningTasks } from './loop'
import { phaseOfRunState } from './run-phase'
import { HOST_BOOT_ID } from './boot'
import {
  processScopeRequests, scopeRequestHint, takeUnreportedInvalid, takeUnreportedPending,
} from './scope'
import { declaredWritePaths } from './write-paths'
import { forgetLedgerState } from './live-ledger'
import { detectMirror, type MirrorConfig } from './mirror'
import { GuardStore, SerialLock } from './store'
import { guardDirRelOf, harnessHomeOf, locateRunRoot, runDirLabel, scanRuns, type StorageMode } from './run-location'
// `docs/26` §十九：会话与运行的绑定只有 `run.json.sessionId` 一份，不再写挂载索引。
import { destructiveGitProgramDenial, installSubagentGuard, resolveSupervisedAncestor } from './subagent-guard'
import { effectiveCwdOf } from '../effective-cwd'
import { isPtcPreset } from '../redline-domain'
import { AnchorStoreError, createRedlineAnchorStore } from '../redline-anchor-store'
import type { AnchorRecord, RedlineAnchorStore } from '../redline-anchor-store'

/** The appended navigation message a host goal round carries. */
export const SUPERVISOR_ROUND_OVERRIDE_OPEN = '<supervisor_round_override>'
export const SUPERVISOR_ROUND_OVERRIDE_CLOSE = '</supervisor_round_override>'
/**
 * The only hard tool rule an L1 rule conversation keeps (docs/21 §4.1).
 *
 * L1 has no task ledger, no scope and no probe audit, so the model's one
 * forbidden move is rewriting the card it was created with. Business writes and
 * shell calls stay the session's own business — that is exactly what separates
 * L1 from L2's enforce mode.
 */
export const L1_GOAL_DENIAL = 'guard: L1 规则会话不允许自改目标；变更目标请由用户重新发起对话。'

/**
 * 主会话想写一份自己没有权限写的台账时，它听到的话。
 *
 * 运行的台账在插件数据里（`<home>/dsh-context-redline/runs/<id>`），也就是代码
 * 工作区**之外**。在这里放行并不会让写入当场失败：宿主的沙箱会弹一个审批提示，
 * 整个回合就停在那条提示上。提前把话说清楚，才是人唯一能据以处置的结果 ——
 * 而「再申请多点权限」恰恰是**不要**做的那个动作。
 */
export function outsideLedgerDenial(runLabel: string): string {
  return `guard: 这次督导的记录（台账）在工作区外：${runLabel}。本会话没有 danger-full-access 权限，直接写它会被宿主拦下并卡在审批上，所以这里先拒掉。`
    + '下一步：不要再申请提权，也不要重试；把结论写在本回合的回复里，记录由督导自己维护。'
}

/** 这个宿主对一个会话权限的说法；`unknown` 永远不等于「受限」。 */
export type SessionPermission = 'danger-full-access' | 'restricted' | 'unknown'

/**
 * 读这个会话实际生效的权限预设。
 *
 * `unknown` 是一个如实的答案，绝不并进 `restricted`：裸测试组合里没有
 * `permissionPresets` 服务，若在那里把所有写入都判成越权，就等于把「宿主说不清」
 * 变成「这个会话不被允许」。
 */
export function sessionPermissionOf(ctx: unknown, session: unknown): SessionPermission {
  const bag = ctx as { get?(name: string): unknown } | undefined
  if (typeof bag?.get !== 'function') return 'unknown'
  // 手里没有会话就没有「权限预设」这个问题可问：结构体缺字段（测试组合、冷启动）
  // 时把 `undefined` 交给 `permissionPresets.current` 只会得到一个假的 `restricted`，
  // 于是正常的台账写入被判成越权。`unknown` 才是如实的答案。
  if (session === undefined || session === null) return 'unknown'
  let face: { current?(session: unknown): unknown } | undefined
  try {
    face = bag.get('permissionPresets') as { current?(session: unknown): unknown } | undefined
  } catch {
    return 'unknown'
  }
  if (typeof face?.current !== 'function') return 'unknown'
  try {
    return face.current(session) === DANGER_FULL_ACCESS ? 'danger-full-access' : 'restricted'
  } catch {
    return 'unknown'
  }
}

/**
 * 宿主的存活 agent 登记表；宿主没暴露就是 `undefined`。
 *
 * 只当**交叉校验**用，绝不作为唯一信号：登记表已经不认识的子会话 id 算已收口，
 * 但整张登记表缺失时，绝不能被读成「所有子会话都没了」。
 */
function agentRegistryOf(ctx: unknown): { get?(id: string): unknown } | undefined {
  const bag = ctx as { get?(name: string): unknown } | undefined
  if (typeof bag?.get !== 'function') return undefined
  try {
    return bag.get('agents') as { get?(id: string): unknown } | undefined
  } catch {
    return undefined
  }
}

/**
 * 收口通知的首行，给那些不记录 `subagent-settled` 来源的宿主用。
 *
 * 每一种停止原因都刻意匹配上。旧模式只认 `<name> finished`，于是失败、被取消
 * 或跑没空间的子会话永远停在「活跃」上，本会话此后再也不做审计。
 */
const SUBAGENT_SETTLED = /^Background subagent (\S+) (?:finished|was stopped|ran out of room|declined|failed|ended)\b/

/** 派发子代理的工具名；宿主在工具结果里报出名字，插件据此建台账。 */
const SUBAGENT_DISPATCH_TOOLS: ReadonlySet<string> = new Set(['subagent', 'subagent_fork'])
/** 派发结果里的名字：`started subagent <name>`。 */
const STARTED_SUBAGENT = /\bstarted subagent (\S+)/

/** 一次派发调用留下的两个事实：用途（description）与宿主请求的名字（可能没有）。 */
interface PendingSubagentDispatch {
  readonly description: string
  readonly name?: string
}

function subagentDispatchOf(toolName: unknown, args: Record<string, unknown>): PendingSubagentDispatch | null {
  if (typeof toolName !== 'string' || !SUBAGENT_DISPATCH_TOOLS.has(toolName)) return null
  const description = typeof args.description === 'string' ? args.description.trim() : ''
  const requested = typeof args.name === 'string' ? args.name.trim() : ''
  return {
    description: description === '' ? SUBAGENT_PURPOSE_UNREPORTED : description,
    ...(requested === '' ? {} : { name: requested }),
  }
}

/** 工具结果正文里宿主报出的子代理名字；没有就是 undefined。 */
function startedSubagentNameOf(data: Record<string, unknown>): string | undefined {
  const message = data.message !== null && typeof data.message === 'object'
    ? data.message as Record<string, unknown>
    : undefined
  const content = Array.isArray(message?.content) ? message.content : []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as { readonly text?: unknown }).text
    if (typeof text !== 'string') continue
    const match = STARTED_SUBAGENT.exec(text)
    if (match?.[1] !== undefined && match[1] !== '') return match[1]
  }
  return undefined
}

/** 工作区相对的 posix 路径是否指向一个扩范围申请文件。 */
const SCOPE_REQUEST_FILE = /^requests\/[^/]+\.json$/

/** Writes the main session may make inside its own run directory. */
const GUARD_WRITABLE = [
  /^tasks\/[A-Za-z0-9_-]+\/notes\.md$/,
  /^review\/[^/]+\.md$/,
  /^requests\/[^/]+\.json$/,
]

/** Tools that would sidestep the write-scope rules; denied in enforce mode. */
const DENIED_IN_ENFORCE = new Set(['apply_patch', 'str_replace_editor', 'pwsh'])
/**
 * 会写文件的工具名：它们的参数里带目标路径。
 *
 * `apply_patch` 的文件名写在补丁正文里，只看 `file_path` 会漏掉它的多文件写入，
 * 所以路径一律交给 `declaredWritePaths` 读（与子会话护栏同一份定义）。
 */
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'patch'])
/**
 * Shell-shaped tools; the supervisor's whole point is that probes, not the
 * model, run commands.
 *
 * The installed DSH terminal plugin registers `terminal_open` / `terminal_send` /
 * `terminal_signal`, not `terminal` — matching only the bare name left a full
 * shell reachable in strict mode.
 */
const SHELL_TOOLS = new Set(['bash', 'run_code', 'shell', 'exec', 'terminal'])

function isShellTool(name: string): boolean {
  return SHELL_TOOLS.has(name) || /^terminal(?:_|$)/.test(name)
}

/**
 * Tools that stop the run to ask a human a question.
 *
 * A supervised run must make a decision from the evidence it has: a question
 * tool ends the turn, the host round driver asks again, and the run spins
 * between "I need input" and "no input arrived". Blocking them is the point of
 * the rule, so it applies in every enforcement mode.
 */
const QUESTION_TOOLS: ReadonlySet<string> = new Set([
  'ask_user_question',
  'elicitation',
  'request_user_input',
])

/** The one refusal a question tool gets: keep working, or record the blocker. */
export const QUESTION_DENIAL = 'guard: 督导运行中不允许调用提问工具（问了也不会有人答，只会空转一轮）。请基于现有证据和合理假设继续推进；确实做不下去，就把阻塞原因写入任务记录（运行目录下的 tasks/<任务ID>/notes.md），然后停下等人来看。'

/**
 * A destructive git write command found in a PTC program's source text.
 *
 * The nested `tools.*` calls are guarded one by one; this is the extra layer
 * for a program that hands the command to something the tool guard never sees.
 */
const PTC_RUN_CODE_GIT_DENIAL
  = 'guard: run_code 内禁止执行破坏性 git 写命令（commit/push/tag/reset --hard 等）；提交与打标签由督导负责。'

/** The `agent.model.select` surface the fallback listener calls (DSH owns the type). */
interface SupervisorModelFace {
  select?(selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): void
  /**
   * The route in force right now.
   *
   * L1 has no ledger to compare against, so the executor-fallback listener reads
   * the live session selection directly; L2 keeps its ledger snapshot.
   */
  current?(): {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  } | undefined
}

/**
 * The message both `steer` and `inject` accept.
 *
 * The measured host signature is `steer(message: UserMessage): void` /
 * `inject(message: UserMessage): void` (docs/22 §7.1): a structured user
 * message, not a string. `dsh-agent` is not a dependency of this repository, so
 * the shape is taken structurally from the constructor this module already uses
 * — no harness type import.
 */
type UserMessageLike = ReturnType<typeof createUserMessage>

export interface SupervisorAgentFace {
  readonly id: string
  /**
   * The live session handle.
   *
   * `header.agentPreset` is what tells the tool guard whether this session runs
   * in PTC (Code Mode); `header.cwd` is read by the carrier/breathe paths. `id`
   * is declared so every narrower live-agent fixture stays structurally
   * assignable without a cast.
   */
  readonly session?: SupervisorSessionFace
  /**
   * Queue one user message for the next step and WAKE an idle session.
   *
   * This is the only way a listener can keep a turn alive:
   * `agent/turn-stopping` has no return channel, so the loop re-reads its inbox
   * after the listeners resolve and continues only when something was queued
   * with a wakeup.
   */
  steer?(message: UserMessageLike): void
  /** Queue one user message for the next step WITHOUT waking the session. */
  inject?(message: UserMessageLike): void
}

/**
 * A live session as the fallback listener sees it.
 *
 * Kept separate from {@link SupervisorAgentFace}: the real agent object is also
 * passed to `auditTurn` and to the session-control path, which each declare
 * their own, incompatible `model` face. Narrowing to the one method this module
 * calls keeps all three compositions type-checking without a shared union.
 */
export interface ExecutorFallbackAgent {
  readonly model?: SupervisorModelFace
}

/** The session fields this module reads, as the host publishes them. */
export interface SupervisorSessionFace {
  readonly id?: string
  readonly header?: {
    readonly cwd?: string
    readonly agentPreset?: string
  }
}

/** The live agent as the channel sees it: identity plus its session header. */
export type SupervisorAgent = SupervisorAgentFace

interface SystemPromptFace {
  context?(contribution: {
    readonly name: string
    readonly order: number
    readonly text: string | (() => string)
    readonly interpolate: boolean
    readonly required: boolean
  }): unknown
  /**
   * A system-prompt section: written into the prompt itself (once, and again
   * only after compaction), unlike a runtime context that is re-sent as a
   * user-role message on every step. The frozen card belongs here.
   */
  section?(contribution: {
    readonly name: string
    readonly order: number
    readonly text: string | (() => string)
    readonly interpolate?: boolean
  }): unknown
}

interface GoalRef {
  readonly id: string
  readonly revision: number
}

/** The host `GoalView` fields this plugin reads; all optional for older hosts. */
interface GoalViewFace extends GoalRef {
  readonly phase?: string
  readonly activation?: string
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
  readonly blockedReason?: { readonly code?: string; readonly message?: string }
}

interface GoalsFace {
  get?(agent: SupervisorAgentFace): GoalViewFace | undefined
  create?(agent: SupervisorAgentFace, request: { readonly objective: string; readonly maxGoalRounds?: number }): unknown
  edit?(
    agent: SupervisorAgentFace,
    ref: GoalRef,
    request: { readonly objective?: string; readonly maxGoalRounds?: number },
  ): GoalViewFace | undefined
  complete?(agent: SupervisorAgentFace, ref: GoalRef): unknown
  block?(agent: SupervisorAgentFace, ref: GoalRef, reason: { readonly code: string; readonly message: string }): unknown
  resume?(agent: SupervisorAgentFace, ref: GoalRef): unknown
}

/**
 * Raise an exhausted round cap and resume with the NEW revision.
 *
 * `GoalService.resume` refuses a goal whose `roundsStarted >= maxGoalRounds`,
 * and its own error says to raise the cap first. `edit` accepts a `blocked`
 * goal and bumps `revision`, so resume must use the revision `edit` returned.
 */
async function extendAndResume(goals: GoalsFace, agent: SupervisorAgentFace, view: GoalViewFace): Promise<boolean> {
  if (goals.edit === undefined || goals.resume === undefined) return false
  const rounds = typeof view.roundsStarted === 'number' && typeof view.maxGoalRounds === 'number'
    ? { started: view.roundsStarted, max: view.maxGoalRounds }
    : null
  const target = nextGoalRounds(rounds === null ? GOAL_ROUNDS_INITIAL : rounds.max)
  const edited = goals.edit(agent, { id: view.id, revision: view.revision }, { maxGoalRounds: target })
  if (edited !== undefined && typeof edited.revision !== 'number') return false
  const revision = typeof edited?.revision === 'number' ? edited.revision : view.revision + 1
  await goals.resume(agent, { id: view.id, revision })
  return true
}

export interface SupervisorDeps {
  readonly ctx: {
    get(name: string): GoalsFace | { (name: string): string } | undefined
    /**
     * 根上下文事件。这里只读 `agent/disposed`，用来释放那种进程已经消失、
     * 却没留下收口通知的子会话。
     */
    on?(name: string, handler: (payload: unknown) => unknown): unknown
  }
  readonly agentCtx: {
    get?(name: string): SystemPromptFace | undefined
    on?(name: string, handler: (...args: unknown[]) => unknown): unknown
  }
  readonly agent: SupervisorAgentFace
  readonly runId: string
  readonly cwd: string
  /** Override the remote-probe budget; tests use it to prove the degrade path fast. */
  readonly mirrorProbeMs?: number
}

export interface AttachedSupervisor {
  readonly store: GuardStore
  readonly state: GuardState
  readonly handler: () => Promise<void>
  /** Re-read the ledger so a rollback done elsewhere is visible to anchors and guards. */
  readonly refresh: () => Promise<void>
  /** The tool guard's decision for one call; exported for the tests. */
  readonly checkTool: (exec: Record<string, unknown>) => string | undefined
  /** The exact live agent object this attachment belongs to. */
  readonly agent: SupervisorAgentFace
  /** Release the attachment: drop every listener and the card contribution. */
  readonly detach: () => void
}

export interface ArmGoalDeps {
  readonly ctx: { get(name: string): GoalsFace | undefined }
  readonly agent: SupervisorAgentFace
  readonly cwd: string
  readonly runId: string
}

/** Live attachments in this process, keyed by session + workspace + run. */
const ATTACHED = new Map<string, AttachedSupervisor>()

function attachKey(sessionId: string, cwd: string, runId: string): string {
  return `${sessionId}\u0000${cwd}\u0000${runId}`
}

export function attachedSupervisorFor(sessionId: string, runId?: string): AttachedSupervisor | undefined {
  for (const [key, value] of ATTACHED) {
    const [session, , run] = key.split('\u0000')
    if (session !== sessionId) continue
    if (runId !== undefined && run !== runId) continue
    return value
  }
  return undefined
}

export function forgetSupervisor(sessionId: string, cwd: string, runId: string): void {
  const key = attachKey(sessionId, cwd, runId)
  // Dispose BEFORE dropping the slot: the listeners must be gone while the
  // slot is still theirs, so a late event cannot be delivered into a dead
  // session.
  ATTACHED.get(key)?.detach()
  ATTACHED.delete(key)
}

/**
 * Drop every attachment owned by one session id (used on `agent/disposed`).
 *
 * This is also the `agent/disposed` hook: dropping the map entry alone left the
 * attachment's listeners alive on a disposed session.
 */
export function forgetSessionAttachments(sessionId: string): void {
  for (const key of [...ATTACHED.keys()]) {
    const [session] = key.split('\u0000')
    if (session !== sessionId) continue
    ATTACHED.get(key)?.detach()
    ATTACHED.delete(key)
  }
  // L1 has no attach slot of its own: its listeners, card contribution and
  // executor fallback are the only live state, and a disposed session must not
  // keep a live listener path.
  const l1 = ATTACHED_L1.get(sessionId)
  if (l1 !== undefined) {
    l1.detach()
    ATTACHED_L1.delete(sessionId)
  }
}

/** Root + layout of an existing run, whichever layout holds it. */
async function locateRunOf(
  ctx: { get(name: string): unknown },
  cwd: string,
  runId: string,
): Promise<{ root: string; mode: StorageMode } | null> {
  return await locateRunRoot({ cwd, runId, home: harnessHomeOf(ctx), workspace: cwd })
}

/** Store of an existing run, or the historical path so a missing ledger still reads as missing. */
async function storeForRun(
  ctx: { get(name: string): unknown },
  cwd: string,
  runId: string,
): Promise<{ store: GuardStore; root: string; mode: StorageMode }> {
  const located = await locateRunOf(ctx, cwd, runId)
  return located === null
    ? { store: new GuardStore(join(cwd, 'docs', 'guard', runId)), root: join(cwd, 'docs', 'guard', runId), mode: 'legacy-docs' }
    : { store: new GuardStore(located.root), root: located.root, mode: located.mode }
}

function systemPromptOf(agentCtx: SupervisorDeps['agentCtx']): SystemPromptFace | undefined {
  return agentCtx.get?.('systemPrompt')
}

/**
 * Re-declare the frozen card after a process restart.
 *
 * The section lives on the live session's prompt face, so a restart loses the
 * registration even though the card on disk is untouched; without this the
 * model silently loses the acceptance criteria and the discipline it was
 * created with. It is a SECTION, not a runtime context: the
 * card never changes for the life of the run, so it belongs in the prompt
 * (written once, rebuilt after compaction) instead of being re-sent as a
 * user-role message on every single step.
 *
 * A callback, not a string: a rebuilt prompt re-evaluates it against the live
 * ledger and gets byte-identical text for the same state.
 */
function restoreFrozenCard(agentCtx: SupervisorDeps['agentCtx'], state: GuardState): void {
  const systemPrompt = systemPromptOf(agentCtx)
  if (typeof systemPrompt?.section !== 'function') return
  systemPrompt.section({
    name: RUNTIME_ANCHOR_NAME,
    order: RUNTIME_ANCHOR_ORDER,
    text: () => frozenCardText(state),
    interpolate: false,
  })
}

function goalsOf(ctx: SupervisorDeps['ctx']): GoalsFace | undefined {
  const goals = ctx.get('goals')
  return typeof goals === 'function' ? undefined : goals
}

/** Tool arguments are `unknown`; a JSON string is accepted defensively. */
function argsOf(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** Budget for the one shell-out on the mount path (gh/glab auth check). */
const MIRROR_PROBE_MS = 5_000

/** Resolve `task`, or reject after `ms`; the loser is discarded, not awaited. */
function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timed out after ${ms}ms`)) }, ms)
    task.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * Candidate roots of the workspace: the path the caller named and its REAL path.
 *
 * macOS `/tmp` (and therefore every `mkdtemp(tmpdir())` workspace) is itself a
 * symlink, so a tool that reports the canonical `/private/tmp/...` path used to
 * be rejected as "outside the workspace" although the same file was inside it.
 */
function workspaceRoots(cwd: string): string[] {
  const roots = [cwd]
  try {
    // `.native` reports the DISK's own spelling, which is what makes a
    // case-mismatched path (`docs/GUARD/...` on APFS) recognizably different from
    // the declared one. Plain `realpathSync` echoes the caller's case, so the
    // equality check below could never fire.
    const real = nativeRealpath(cwd)
    if (real !== cwd) roots.push(real)
  } catch { /* a missing workspace fails the lexical check below anyway */ }
  return roots
}

/**
 * `realpathSync.native`, or plain `realpathSync` when the runtime has no native
 * variant (a non-Node launcher). The native form is required for the
 * case-insensitive-filesystem check: it resolves to the name on disk.
 */
function nativeRealpath(path: string): string {
  const native = (realpathSync as unknown as { native?: (value: string) => string }).native
  return typeof native === 'function' ? native(path) : realpathSync(path)
}

/**
 * Workspace-relative path, or `null` when it escapes the workspace.
 *
 * Both sides go through `realpath` first, so a symlink inside the workspace that
 * points at the ledger (or outside the checkout) cannot be written through its
 * innocent-looking name.
 */
function relativePathOf(cwd: string, declared: string): string | null {
  for (const root of workspaceRoots(cwd)) {
    const absolute = isAbsolute(declared) ? declared : join(root, declared)
    const path = relative(root, absolute)
    if (path === '') return '.'
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) continue
    const relativePart = path.split(sep).join('/')
    const real = realPathOrNull(root, absolute)
    if (real === null) return null
    if (real !== relativePart) return null
    return relativePart
  }
  return null
}

/**
 * True only when `probe` genuinely does not exist yet.
 *
 * `realpathSync` fails identically for a missing path and for a DANGLING symlink:
 * treating both as "does not exist yet" appended the link's own name and let a
 * `write` create its target outside the workspace through `O_CREAT`. A symlink
 * (any link, dangling or not) and every other stat error are refusals; only
 * `ENOENT` climbs to the parent.
 */
function missingEntry(probe: string): boolean {
  try {
    lstatSync(probe)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * The real, workspace-relative form of `absolute`, or `null` when it resolves
 * outside the workspace.
 *
 * A path that does not exist yet is fine: the nearest existing ancestor is
 * resolved and the remaining segments are appended, which is what a `write` to a
 * new file needs while still catching a symlinked parent.
 */
function realPathOrNull(cwd: string, absolute: string): string | null {
  let realCwd: string
  try {
    realCwd = nativeRealpath(cwd)
  } catch {
    return null
  }
  let probe = absolute
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      // Native resolution: a caller-supplied uppercase spelling of an existing
      // path is NOT the same string, and must not be accepted as the real path.
      const real = nativeRealpath(probe)
      const resolved = tail.length === 0 ? real : join(real, ...tail.reverse())
      const rel = relative(realCwd, resolved)
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    } catch {
      if (!missingEntry(probe)) return null
      const parent = dirname(probe)
      if (parent === probe) return null
      tail.push(basename(probe))
      probe = parent
    }
  }
  return null
}

/**
 * True when this run must not take another model step: a run-level red line
 * (`goalBlocked`, a `blocked` status), a blocked current task, or a batch where
 * every task that is not DONE is BLOCKED.
 *
 * A COMPLETED run is deliberately not rejected: it is an ordinary conversation
 * again, and rejecting its steps would lock the session the human just got back.
 */
function stepRejected(state: GuardState): boolean {
  if (state.status === 'completed') return false
  if (state.goalBlocked !== undefined) return true
  if (state.status === 'blocked') return true
  if (runningTasks(state).some(task => task.status === 'BLOCKED')) return true
  const open = state.tasks.filter(task => task.status !== 'DONE')
  return open.length > 0 && open.every(task => task.status === 'BLOCKED')
}

/** The `messages` of an `agent/pre-step` payload, defensively. */
function stepMessages(payload: unknown): readonly unknown[] {
  if (payload === null || typeof payload !== 'object') return []
  const list = (payload as { readonly messages?: unknown }).messages
  return Array.isArray(list) ? list as readonly unknown[] : []
}

/** How many host `<goal_round>` continuation messages this step carries. */
function goalRoundCount(messages: readonly unknown[]): number {
  let count = 0
  for (const message of messages) {
    const source = (message as { readonly source?: unknown } | null | undefined)?.source
    if (source === null || typeof source !== 'object') continue
    const face = source as { readonly kind?: unknown; readonly round?: unknown }
    if (face.kind === 'goal' && typeof face.round === 'number' && face.round > 0) count += 1
  }
  return count
}

/** The messages a waterfall decision already carries, when it is an `enter`. */
function enteredMessages(decision: unknown): readonly unknown[] | undefined {
  if (decision === null || typeof decision !== 'object') return undefined
  const face = decision as { readonly kind?: unknown; readonly messages?: unknown }
  return face.kind === 'enter' && Array.isArray(face.messages) ? face.messages as readonly unknown[] : undefined
}

function rejectsStep(decision: unknown): boolean {
  return decision !== null && typeof decision === 'object'
    && (decision as { readonly kind?: unknown }).kind === 'reject'
}

/**
 * The one message a driven host goal round carries.
 *
 * Byte-identical on every round: it corrects the host's generic
 * `<goal_round>` instruction ("call update_goal(complete)"), which contradicts
 * the run's protocol. The per-task state is NOT repeated here — a navigation
 * message is appended only when the active task switches or an acceptance is
 * rejected, so this text never changes and the prompt prefix stays reusable.
 */
export function supervisorRoundOverrideText(): string {
  const lines = [
    '本会话由督导托管：上面那段通用的 <goal_round> 只是宿主的续轮提示，其中“自己调用 update_goal(complete) 就能结束”不适用本会话，别执行。',
    '你的职责只有五件事：看计划、把当前任务派给子会话、看子会话回来的结果、写任务笔记、需要扩范围时写扩域申请。',
    '不要自己改业务代码，也不要自己跑命令：命令由插件的探针执行，代码由子会话改。',
    '任务过没过由插件自己判定（改动落在哪些路径、验收点名的文件在不在、探针退出 0、冒烟命令、冻结卡哈希有没有被改）；在笔记里写“已完工”不算数。',
    '只做当前任务：一次派一个，做完再派下一个；不要中途提问，确实卡住就把原因写进本任务笔记（tasks/<任务ID>/notes.md）后停下。',
  ]
  return `${SUPERVISOR_ROUND_OVERRIDE_OPEN}\n${lines.join('\n')}\n${SUPERVISOR_ROUND_OVERRIDE_CLOSE}`
}

/** `undefined` when the write is allowed inside the run directory. */
function guardDirDenial(relativeToRun: string, runLabel: string): string | undefined {
  return GUARD_WRITABLE.some(pattern => pattern.test(relativeToRun))
    ? undefined
    : `guard: 这个记录目录只让写三样：${runLabel}/tasks/<任务ID>/notes.md（任务笔记）、`
      + `${runLabel}/review/*.md（评审）、${runLabel}/requests/*.json（扩域申请）。`
      + '下一步：把这次要写的内容改成这三者之一。'
}

/**
 * Path of `absolute` relative to `root`, or `null` when it escapes it.
 *
 * The same nearest-existing-ancestor walk as `realPathOrNull`, but against an
 * arbitrary root: a plugin-data run directory lives OUTSIDE the workspace, so
 * the workspace-relative check can never identify it.
 */
function relativeUnderRoot(root: string, absolute: string): string | null {
  let realRoot: string
  try {
    realRoot = nativeRealpath(root)
  } catch {
    realRoot = root
  }
  let probe = absolute
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = nativeRealpath(probe)
      const resolved = tail.length === 0 ? real : join(real, ...tail.reverse())
      const rel = relative(realRoot, resolved)
      if (rel === '') return '.'
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    } catch {
      if (!missingEntry(probe)) return null
      const parent = dirname(probe)
      if (parent === probe) return null
      tail.push(basename(probe))
      probe = parent
    }
  }
  return null
}

function objectiveOf(state: GuardState): string {
  // 这份清单是发给执行会话的任务说明：声明了非 behavior 的任务必须在这里看到自己的
  // 类型，否则它要到被打回时才第一次知道「这条任务不许改 src/ 或 tests/」。behavior
  // 是缺省读法，不显示，免得每条任务都多一段噪音。
  const checklist = state.tasks.map((task) => {
    const note = taskKindNoteOf(task)
    return `${task.id} | ${task.title}${note === '' ? '' : ` | ${note}`}`
  }).join('\n')
  return `${state.goal}\n\n任务清单：\n${checklist}`
}

/**
 * Locate a run mounted for one session; `null` when this session has none.
 *
 * All three layouts are searched (newest `run.json` wins), so a cold start finds
 * a plugin-data run and an old ledger alike. `home` is explicit: the caller has
 * the host service, and passing `null` keeps a bare test off the real home.
 */
export async function findRunForSession(
  cwd: string,
  sessionId: string,
  home?: string | null,
): Promise<{ runId: string; meta: RunMeta; mode: StorageMode; root: string } | null> {
  const runs = await scanRuns({ cwd, home, workspace: cwd })
  let best: { runId: string; meta: RunMeta; mode: StorageMode; root: string } | null = null
  for (const run of runs) {
    if (run.meta.sessionId !== sessionId) continue
    if (best === null || run.meta.updatedAt >= best.meta.updatedAt) {
      best = { runId: run.runId, meta: run.meta, mode: run.mode, root: run.root }
    }
  }
  return best
}

/**
 * One classified model-request failure, as `agent/request-error` delivers it.
 *
 * Only the fields this routing decision reads are typed: the host owns the real
 * payload shape, and `failure.code` is the provider-neutral value DSH tells
 * consumers to branch on instead of message text.
 */
export interface ExecutorRequestFailure {
  readonly provider?: string
  readonly turn?: number
  readonly step?: number
  readonly failure?: { readonly code?: string; readonly message?: string }
}

/** `{ kind: 'retry' }` hands the SAME step back to the loop; `undefined` delegates. */
type RequestErrorAction = { readonly kind: 'retry' } | undefined
type RequestErrorNext = () => Promise<unknown>

/** Where an automatic executor switch is persisted, and what it records. */
export interface ExecutorFallbackTarget {
  /**
   * The configured fallback route, read at failure time.
   *
   * A getter (not a value) so a rollback or a human switch that rewrote the
   * ledger mid-run is what the very next failure is routed against.
   */
  readonly fallback: () => ModelRoute | undefined
  /** The route in force right now (`activeExecutor` once a switch happened). */
  readonly current: () => ModelRoute | undefined
  /**
   * Whether this run may still switch at all; defaults to "yes".
   *
   * A completed or paused run stands down exactly like the tool guard does: a
   * follow-up conversation in the same session must not silently change the
   * model the finished run was judged on.
   */
  readonly enabled?: () => boolean
  /** Persist the new route AND the `executor.switched` audit line, under the ledger lock. */
  readonly record: (input: {
    readonly from: ModelRoute | undefined
    readonly to: ModelRoute
    readonly reason: string
    readonly at: number
  }) => Promise<void> | void
  /** Append one structured audit line for a failure that stays the host's. */
  readonly note?: (input: {
    readonly at: number
    readonly code: string
    readonly provider: string
    readonly turn: number
    readonly step: number
    readonly why: string
  }) => Promise<void> | void
}

/**
 * Switch the session to `executorFallback` when one failed model request is
 * recoverable, and retry that same step instead of letting it turn terminal.
 *
 * DSH runs `agent/request-error` as a waterfall after a failed model step closes
 * and before its turn closes: a listener that returns `{ kind: 'retry' }`
 * WITHOUT calling `next()` owns the recovery, so the loop retries the step and
 * no `agent/error` is emitted (which is what disarms the goal round driver).
 *
 * Three rules keep that power from becoming a hot retry loop:
 *   - the switch is decided by `failureAction`, so an `AUTH`, an `INVALID_REQUEST`
 *     or a same-provider `QUOTA` is reported rather than hidden behind a model
 *     swap (a different model on an exhausted account changes nothing);
 *   - a session already running on the fallback route is never switched again;
 *   - one (turn, step) may be auto-switched at most ONCE, because the host's
 *     retry loop has no built-in attempt cap (`dsh-llm-retry` only handles the
 *     bounded retryable codes and calls this listener otherwise).
 *
 * Exported for the L1 attach: it needs the same listener with its own
 * persistence target, and duplicating this decision table is how the two tiers
 * would drift. Pass the live agent — a composition whose own `model` face names
 * other methods may cast to {@link ExecutorFallbackAgent}, exactly as
 * `attachSupervisor` does.
 */
export function installExecutorFallback(
  agentCtx: { on?(name: string, handler: (...args: unknown[]) => unknown): unknown },
  agent: ExecutorFallbackAgent,
  target: ExecutorFallbackTarget,
): () => void {
  if (typeof agentCtx.on !== 'function') return () => undefined
  // (turn, step) keys that already consumed their one automatic switch. Bounded:
  // an unbounded set would grow with every step of a very long run.
  const switchedSteps = new Set<string>()
  const off = agentCtx.on('agent/request-error', async (raw: unknown, next: unknown): Promise<RequestErrorAction> => {
    const delegate = async (): Promise<RequestErrorAction> => (
      typeof next === 'function' ? await (next as RequestErrorNext)() as RequestErrorAction : undefined
    )
    const payload = (raw ?? {}) as ExecutorRequestFailure
    const fallback = target.fallback()
    // Not configured: the listener stays registered but does nothing at all —
    // not even an audit line — so an ordinary run pays for no bookkeeping.
    if (fallback === undefined) return await delegate()
    const code = typeof payload.failure?.code === 'string' ? payload.failure.code : ''
    const provider = typeof payload.provider === 'string' && payload.provider !== ''
      ? payload.provider
      : target.current()?.provider ?? ''
    const turn = typeof payload.turn === 'number' ? payload.turn : -1
    const step = typeof payload.step === 'number' ? payload.step : -1
    const current = target.current()
    /** Record why this failure stays the host's, then hand it back untouched. */
    const handOff = async (why: string): Promise<RequestErrorAction> => {
      // An audit write must never change the failure it documents: a broken or
      // locked ledger would otherwise turn a host-terminated step into a throw.
      try {
        await target.note?.({ at: Date.now(), code, provider, turn, step, why })
      } catch {
        /* the code already reached the caller through the delegated failure */
      }
      return await delegate()
    }
    if (target.enabled !== undefined && !target.enabled()) {
      return await handOff('run 非 active，不再自动切换执行模型')
    }
    if (typeof agent.model?.select !== 'function') {
      return await handOff('当前会话不支持 model.select，无法切换执行模型')
    }
    // Already there: the fallback route failing too is the host's failure, and
    // switching to the route that just failed is the ping-pong this prevents.
    if (current !== undefined
      && current.provider === fallback.provider
      && current.model === fallback.model
      && current.reasoningEffort === fallback.reasoningEffort) {
      return await handOff('已在回退路由上；回退路由也失败，交还宿主')
    }
    const key = `${turn}:${step}`
    if (switchedSteps.has(key)) {
      return await handOff('本步骤已自动切换过一次，不再重复切换（防乒乓）')
    }
    // The routing table, not this listener, decides what another route could fix.
    if (failureAction(code, provider, fallback.provider) !== 'switch') {
      return await handOff('该失败码不可通过切换执行模型解决')
    }
    try {
      agent.model.select({
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
      })
    } catch (error) {
      return await handOff(`切换执行模型失败：${error instanceof Error ? error.message : String(error)}`)
    }
    switchedSteps.add(key)
    if (switchedSteps.size > 8) {
      const oldest = switchedSteps.values().next()
      if (oldest.done !== true) switchedSteps.delete(oldest.value)
    }
    try {
      await target.record({ from: current, to: fallback, reason: `自动回退：${code}`, at: Date.now() })
    } catch {
      // The session ALREADY runs on the fallback route; failing the step because
      // the audit write lost a race would defeat the switch itself.
    }
    return { kind: 'retry' }
  })
  return typeof off === 'function' ? off as () => void : () => undefined
}

/**
 * Cold start: re-declare one L1 rule card on a reopened session (docs/21 §4.2.1).
 *
 * L1 has no ledger and no probes, so the card itself is the whole durable state.
 * Everything the session needs is mounted from it here:
 *   - the frozen card, as a SECTION (the prompt, once, rebuilt after compaction)
 *     and only as a CONTEXT on a host without a section face;
 *   - the goal-only tool rule: `create_goal` and the four self-serving
 *     `update_goal` actions are refused, everything else is allowed;
 *   - the executor fallback, persisting `activeExecutor` back onto the card so a
 *     second restart resumes on the route the first one switched to.
 *
 * No ledger means no dynamic state block and no probe audit: this attach never
 * registers `SUPERVISOR_ANCHOR_STATE` and never reads git.
 */
export function attachL1Anchor(deps: L1AttachDeps): AttachedL1 {
  // Cold start: the carrier's runtime context died with the old process, so the
  // frozen card must be declared again — as a SECTION, never as a second context.
  return mountL1Attachment({ ...deps, registerCard: true })
}

/**
 * Mount the L1 LIVE runtime on a session that was just created in this process.
 *
 * `anchor.start` freezes the card only after the session exists (the write must
 * never strand a creation), which is later than `agent/created`. Without this
 * entry point the first process of an L1 conversation had no frozen card, no
 * goal-only tool rule and no executor fallback until the next restart.
 *
 * The frozen card is NOT re-declared here: first creation already delivered it
 * through the carrier's runtime context, and a section of the same name would
 * show the model two copies. The module map is what makes the following
 * `agent/created` cold-start branch reuse this mount instead of adding a second
 * controller/listener set.
 */
export async function mountL1AnchorRuntime(
  ctx: SupervisorWatcherContext,
  target: string | L1LiveAgent,
): Promise<AttachedL1 | null> {
  const agent = typeof target === 'string' ? lookupLiveAgent(ctx, target) : target
  if (agent === undefined || typeof agent.id !== 'string') return null
  // Without a live ctx there is no place to register `session/event` or the turn
  // hooks; the caller reports that instead of pretending a mount happened.
  if (agent.ctx === undefined || typeof agent.ctx.on !== 'function') return null
  const existing = ATTACHED_L1.get(agent.id)
  if (existing !== undefined && existing.agent === agent) return existing
  const anchor = await readL1AnchorCard(ctx, agent.id)
  if (anchor === null) return null
  return mountL1Attachment({
    ctx: ctx as never,
    agentCtx: agent.ctx,
    agent,
    anchor,
    cwd: anchor.cwd,
    registerCard: false,
  })
}

/** The live agent an L1 runtime mount needs: identity, prompt ctx and model face. */
export interface L1LiveAgent extends SupervisorAgentFace, ExecutorFallbackAgent {
  readonly ctx?: SupervisorDeps['agentCtx']
  readonly session?: { readonly header?: { readonly cwd?: string } }
}

function lookupLiveAgent(ctx: SupervisorWatcherContext, sessionId: string): L1LiveAgent | undefined {
  const registry = (ctx as { get?(name: string): unknown }).get?.('agents') as { get?(id: string): unknown } | undefined
  const found = registry?.get?.(sessionId)
  return found !== null && typeof found === 'object' ? found as L1LiveAgent : undefined
}

/** Paint the card, then wire the runtime; shared by cold start and first creation. */
function mountL1Attachment(deps: L1AttachDeps & { readonly registerCard: boolean }): AttachedL1 {
  const existing = ATTACHED_L1.get(deps.agent.id)
  if (existing !== undefined && existing.agent === deps.agent) return existing
  existing?.detach()

  let anchor = deps.anchor
  // A callback, not a string: a rebuilt prompt gets the same bytes from the same
  // card, and an executor switch never changes the frozen text.
  const cardText = (): string => anchorCardText(anchor)
  const systemPrompt = systemPromptOf(deps.agentCtx)
  let surface: AttachedL1['surface'] = 'none'
  let cardDispose: (() => void) | undefined
  if (!deps.registerCard) {
    // First creation: the carrier's runtime context already carries the card.
  } else if (typeof systemPrompt?.section === 'function') {
    surface = 'section'
    cardDispose = disposerOf(systemPrompt.section({
      name: RUNTIME_ANCHOR_NAME,
      order: RUNTIME_ANCHOR_ORDER,
      text: cardText,
      interpolate: false,
    }))
  } else if (typeof systemPrompt?.context === 'function') {
    // Historical surface, for a host without `systemPrompt.section`.
    surface = 'context'
    cardDispose = disposerOf(systemPrompt.context({
      name: RUNTIME_ANCHOR_NAME,
      order: RUNTIME_ANCHOR_ORDER,
      text: cardText,
      interpolate: false,
      required: true,
    }))
  }

  let store: RedlineAnchorStore | undefined
  try {
    store = createRedlineAnchorStore({ get: (name: string) => (deps.ctx as unknown as { get(name: string): unknown }).get(name) })
  } catch {
    // A composition without a harness home can still run the card it was given;
    // only persisting an executor switch is unavailable.
    store = undefined
  }

  /** The live session selection, used when the card has never been re-routed. */
  const sessionRoute = (): ModelRoute | undefined => {
    let selection: ReturnType<NonNullable<SupervisorModelFace['current']>>
    try {
      selection = deps.agent.model?.current?.()
    } catch {
      return undefined
    }
    if (selection === undefined || selection.provider === undefined || selection.model === undefined) return undefined
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
  }

  let detached = false
  /**
   * L1's ONLY hard tool rule: no self-rewriting the goal card.
   *
   * Deliberately narrower than the L2 `checkTool`: no scope check, no shell ban,
   * no ledger write ban. A follow-up conversation in an L1 session must stay an
   * ordinary conversation; only `create_goal` and the four self-serving
   * `update_goal` actions are refused. A call attributed to another agent is not
   * ours to judge — same convention as the L2 guard.
   */
  const checkGoalOnly = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== deps.agent.id) return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    if (name === 'create_goal') return L1_GOAL_DENIAL
    if (name !== 'update_goal') return undefined
    const action = argsOf(exec.arguments).action
    if (action === 'complete' || action === 'edit' || action === 'pause' || action === 'blocked') return L1_GOAL_DENIAL
    return undefined
  }

  const offs: (() => void)[] = []
  // Register the goal-only guard on the session's own ctx. The host's `tools`
  // face is optional; a composition without it simply has no tool interposition.
  const toolsFace = (deps.agentCtx as unknown as { get?(name: string): unknown; tools?: unknown }).get?.('tools')
    ?? (deps.agentCtx as unknown as { tools?: unknown }).tools
  const guardFace = (toolsFace as { guard?: unknown } | undefined)?.guard
  if (typeof guardFace === 'function') {
    const dispose = disposerOf(
      (guardFace as (fn: (exec: Record<string, unknown>) => string | undefined) => unknown).call(toolsFace, checkGoalOnly),
    )
    if (dispose !== undefined) offs.push(dispose)
  }
  offs.push(installExecutorFallback(deps.agentCtx, deps.agent, {
    fallback: () => anchor.executorFallback,
    // A restarted card keeps the route the previous process switched to.
    current: () => anchor.activeExecutor ?? sessionRoute(),
    record: async ({ to, at }) => {
      // Strictly newer than the card we loaded: a card rewritten elsewhere in the
      // meantime still wins on `write`, and the next failure re-reads it.
      const next: AnchorRecord = {
        ...anchor,
        activeExecutor: to,
        updatedAt: Math.max(anchor.updatedAt + 1, at, Date.now()),
      }
      anchor = next
      if (store === undefined) return
      try {
        anchor = (await store.write(next)).anchor
      } catch {
        // The session ALREADY runs on the new route; losing the card write must not
        // fail the retried step. `reportAnchorFailure` is the writer path's job.
      }
    },
  }))

  const detach = (): void => {
    // Flip this FIRST: even a host whose `tools.guard` returned no disposer must
    // stop denying the moment the session is released.
    detached = true
    for (const off of offs.splice(0)) {
      try { off() } catch { /* a host disposer that throws must not break disposal */ }
    }
    try { cardDispose?.() } catch { /* same */ }
    if (ATTACHED_L1.get(deps.agent.id) === attached) ATTACHED_L1.delete(deps.agent.id)
  }
  const attached: AttachedL1 = {
    get anchor(): AnchorRecord { return anchor },
    surface,
    agent: deps.agent,
    detach,
  }
  ATTACHED_L1.set(deps.agent.id, attached)
  return attached
}

/** The frozen L1 card text: the one renderer, so L1 and L2 cannot drift apart. */
export function anchorCardText(anchor: {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
}): string {
  return frozenCardText(anchor)
}

function disposerOf(value: unknown): (() => void) | undefined {
  return typeof value === 'function' ? value as () => void : undefined
}

export interface L1AttachDeps {
  readonly ctx: SupervisorDeps['ctx']
  readonly agentCtx: SupervisorDeps['agentCtx']
  readonly agent: SupervisorAgentFace & ExecutorFallbackAgent
  readonly anchor: AnchorRecord
  /** The session's effective directory (kept for parity with the L2 attach). */
  readonly cwd: string
}

export interface AttachedL1 {
  /** The card as it stands now: an automatic switch updates `activeExecutor`. */
  readonly anchor: AnchorRecord
  /** Which prompt surface received the frozen card, if any. */
  readonly surface: 'section' | 'context' | 'none'
  /** The exact live agent object this attachment belongs to. */
  readonly agent: SupervisorAgentFace
  /** Release the card contribution, every listener and the bypass controller. */
  readonly detach: () => void
}

/** Live L1 attachments in this process, keyed by session id. */
const ATTACHED_L1 = new Map<string, AttachedL1>()

export function attachedL1For(sessionId: string): AttachedL1 | undefined {
  return ATTACHED_L1.get(sessionId)
}

/**
 * The phase the live closure should carry after one ledger update.
 *
 * `run.json.phase` is sticky only while the run is finished. A rollback turns a
 * completed run back into `active`, and keeping the old `completed` phase would
 * keep the finished-run silence forever (P2 review). Pure so the transition is
 * testable
 * without mounting a whole session.
 */
export function nextRunPhase(
  current: RunMeta['phase'] | undefined,
  status: GuardState['status'],
  observed?: RunMeta['phase'],
): RunMeta['phase'] | undefined {
  // `tasks.json.status === 'completed'` is one half of the OR; a freshly read
  // `run.json.phase` is the other. When both disagree, either one saying
  // completed keeps a finished run quiet (no navigation, no audit). A rollback
  // writes `phase: 'running'`, and that observation is what lifts the silence —
  // never infer it from `active`
  // alone, which would also suppress a genuine split state.
  if (status === 'completed') return 'completed'
  if (observed !== undefined) {
    if (observed === 'completed') return 'completed'
    // 台账已经写 blocked 时，一个更旧的 running 观测不能把它说回去；
    // aborted / setup-failed 这类终态仍然按观测值保留。
    if (status === 'blocked') return 'blocked'
    return observed
  }
  if (status === 'blocked') return 'blocked'
  return current
}

/**
 * Attach anchors, tool guard and the probe audit; throws only when the run is unusable.
 */
/**
 * 冷启动挂载时该把 `run.json.phase` 写成什么。
 *
 * 挂载**不是**“开始跑”：一个暂停的台账（重启留下的、或人停的）挂载后仍然是暂停。
 * 无条件写 `running` 会让三处磁盘状态再次互相矛盾——正是 2026-12-11 修掉的那类不一致。
 */
export function mountPhaseOf(status: GuardState['status']): RunMeta['phase'] {
  if (status === 'completed') return 'completed'
  if (status === 'paused') return 'paused'
  if (status === 'blocked') return 'blocked'
  return 'running'
}

/**
 * 磁盘上已经落盘的督导指令条数（也就是下一次编号的前一条）。
 *
 * 为什么数**事件**而不是读进程变量：宿主重启后新进程没有任何历史，从 1 重新
 * 编号会让两条不同的指令都自称「第 1 条」，模型和人都不知哪条还有效。`state.jsonl`
 * 是只追加的指令流水，数它就是数「已经说出去过多少条」。
 *
 * 没有这份流水（老台账）读成 0 条，第一条仍从 1 开始；坏行跳过，不清零、不抛错。
 */
async function instructionCountOnDisk(root: string): Promise<number> {
  let raw: string
  try {
    raw = await readFile(join(root, 'state.jsonl'), 'utf8')
  } catch {
    return 0
  }
  let count = 0
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      const event = JSON.parse(line) as { readonly type?: unknown }
      if (event.type === 'navigation.appended') count += 1
    } catch {
      /* 一行坏 JSON 不能吞掉其余流水，也不能被算成一条指令 */
    }
  }
  return count
}

export async function attachSupervisor(deps: SupervisorDeps): Promise<AttachedSupervisor> {
  const key = attachKey(deps.agent.id, deps.cwd, deps.runId)
  const existing = ATTACHED.get(key)
  if (existing !== undefined && existing.agent === deps.agent) return existing
  // A run's layout is a fact on disk, not a guess: resolve it once and use the
  // same root for the store, the guard and every path the model is shown.
  const located = await locateRunOf(deps.ctx, deps.cwd, deps.runId)
  const mode: StorageMode = located?.mode ?? 'legacy-docs'
  const root = located?.root ?? join(deps.cwd, 'docs', 'guard', deps.runId)
  const runLabel = runDirLabel(mode, root, deps.runId)
  const guardDir = guardDirRelOf(mode, deps.runId)
  const store = new GuardStore(root)
  const initial = await store.readState()
  if (initial === null) throw new Error('supervisor run is missing')
  let live = initial
  /**
   * 督导指令编号器：起点是磁盘上已落盘的指令条数，之后每次注入同步 +1。
   *
   * 不用进程内从 1 开始的计数器，正是为了重启续号；也不在注入时每次重读整份
   * 流水（导航一回合最多一次，但状态卡是在事件循环里被调用的）。同一回合注入多条
   * 时的连续性由「注入前在同一同步调用里取号」保证，不依赖异步落盘顺序。
   */
  const instructionSeq = { value: await instructionCountOnDisk(root) }
  /** 一次「会话内继续」正在进行：pre-step 不得重入。 */
  const revival = { running: false }
  const anchorOptions = { cwd: deps.cwd, runDir: runLabel }
  /**
   * The frozen card lives in the PROMPT, not in a per-step runtime context.
   *
   * A section is written once and rebuilt after compaction, so its bytes are
   * identical for the whole run and a provider's prefix cache can reuse them.
   * It is declared here AND on a cold start through the same function, so a
   * restart cannot produce a second, slightly different card.
   */
  const systemPrompt = systemPromptOf(deps.agentCtx)
  const anchorsAvailable = typeof systemPrompt?.section === 'function'
  restoreFrozenCard(deps.agentCtx, initial)
  if (!anchorsAvailable) {
    // A host without a section face gets the audit but no frozen card; record
    // the degraded mount instead of silently dropping the acceptance criteria.
    await store.appendEvents([{ type: 'setup.failed', at: Date.now(), step: 'anchors', message: 'systemPrompt.section is unavailable' }])
  }

  const meta = await store.readMeta()
  // `run.json.phase` and `tasks.json.status` are two independent completion
  // facts (docs/17 §23.2 S1). The controller reads this pair on every event;
  // `status` is always live, the phase is refreshed here when it is first read.
  let runPhase = meta?.phase
  // Probing the remote shells out to gh/glab (`auth status`). It runs inside
  // `setup` and inside the SERIAL `agent/created` dispatch, so a hung CLI would
  // hold up every later session: give the probe its own short budget and fall
  // back to "off" instead of the 60s mirror timeout.
  const mirror = await withTimeout(detectMirror(deps.cwd), deps.mirrorProbeMs ?? MIRROR_PROBE_MS)
    .catch((): MirrorConfig => ({ mode: 'off', reason: 'remote probe timed out' }))
  if (meta !== null) {
    // Merge into the latest meta under the store lock: the probe above shells out
    // to `gh`/`glab` and a concurrent first-message marker must not be erased.
    await store.updateMeta(current => ({
      ...current,
      sessionId: deps.agent.id,
      // 任务级 BLOCKED 也要挂成 blocked：只看 run.status 会把“卡住的任务”
      // 在冷启动时重新说成 running。
      phase: phaseOfRunState(initial),
      // A successful mount clears the previous failure: a red "mount incomplete"
      // line that never goes away is worse than no line at all.
      setup: { ...current.setup, anchors: anchorsAvailable, guard: true, failedStep: undefined, errorMessage: undefined },
      mirror: {
        // Keep the durable issue identity and retry state: re-attaching after a
        // restart must not make the next DONE create a second issue.
        ...current.mirror,
        mode: mirror.mode,
        ...(mirror.provider === undefined ? {} : { provider: mirror.provider }),
        ...(mirror.host === undefined ? {} : { host: mirror.host }),
        // A successful probe clears the old failure: a cold start that timed out
        // once kept `'remote probe timed out'` on a healthy `auto` mirror forever.
        ...(mirror.mode === 'auto' ? { reason: undefined } : mirror.reason === undefined ? {} : { reason: mirror.reason }),
      },
      updatedAt: Date.now(),
    }))
  }

  /**
   * 本会话派出去、还没看到收口的子会话。
   *
   * 值（VALUE）是子会话的持久会话 id —— 只要宿主告诉过我们（`subagent/catalog`
   * v2+ 会带上它，收口通知的 `senderSessionId` 也会）。裸名字既没法跟宿主的登记表
   * 对上，也没法跟处置事件对上，所以 id 要在这里记下来。
   */
  const activeSubagents = new Map<string, string | undefined>()
  /**
   * 名字 → 子会话 id 的持久映射（首轮结束后仍然保留）。
   *
   * 子会话首轮结束时 `activeSubagents` 里那条会被删掉；主会话再用 `send_message`
   * 续跑同一个子会话时，条目只能从「还活着的条目」里取，取不到就成了 `undefined`，
   * 于是 `subagent-settled.senderSessionId`、`agent/disposed` 与 `pruneSettledSubagents`
   * 这三条兜底清理全部失效。这里把 id 记久一点，续跑时用它恢复。
   */
  const knownChildIds = new Map<string, string>()
  /** 有界：一次长跑派出的子会话名不该无限增长（超出后整表重来）。 */
  const KNOWN_CHILD_IDS_LIMIT = 256
  /** 记住一个子会话名字和它的 id（宿主没给 id 时不覆盖已有的记忆）。 */
  const rememberChildId = (name: string, childId: string | undefined): void => {
    if (name === '' || childId === undefined) return
    if (knownChildIds.size >= KNOWN_CHILD_IDS_LIMIT && !knownChildIds.has(name)) knownChildIds.clear()
    knownChildIds.set(name, childId)
  }
  /**
   * 恢复某条子会话的活跃状态，用「当下活着的 id」优先，其次用记下来的 id。
   *
   * 续跑的语义就是这样：主会话 `send_message` 唤回一个已经首轮结束的子会话，
   * 它的 id 还在，只是不在活跃表里。
   */
  const reviveSubagent = (name: string): void => {
    activeSubagents.set(name, activeSubagents.get(name) ?? knownChildIds.get(name))
  }
  /** 释放子会话 id 为 `childId` 的那一条（收口或处置）。 */
  const forgetSubagentByChild = (childId: string): void => {
    for (const [name, id] of [...activeSubagents]) {
      if (id === childId) activeSubagents.delete(name)
    }
  }
  const pendingSendMessages = new Map<string, string>()
  /** 此刻正在写 `requests/*.json` 的工具调用 id。 */
  const pendingScopeWrites = new Set<string>()
  /**
   * 派发子代理的调用：callId → 派发事实。
   *
   * 工具参数里的 `name` 只是**请求值**（宿主可以不写、也可能改写），所以它只作兜底；
   * 名字以工具结果里的 `started subagent <name>` 或 `subagent/catalog.name` 为准。
   */
  const pendingSubagentCalls = new Map<string, PendingSubagentDispatch>()
  /** 名字 → 派发时的 description：老宿主的 catalog 没有 label 时用它补上用途。 */
  const pendingSubagentLabels = new Map<string, string>()

  /**
   * 把一条子代理事实写进台账。
   *
   * 只经 `GuardStore`：读-改-写在同一个锁里完成，审计那一侧永远以锁内最新台账为基，
   * 不会把这里刚写进去的记录覆盖掉。`apply` 返回 `null` 表示没有变化，不重写文件。
   */
  const writeSubagents = async (
    apply: (list: readonly SupervisorSubagent[]) => readonly SupervisorSubagent[] | null,
  ): Promise<void> => {
    await store.mutate((state) => {
      const next = apply(state.subagents ?? [])
      if (next === null) return null
      return { ...state, subagents: next, updatedAt: Date.now() }
    }).catch(() => undefined)
  }
  const activeTaskKey = (state: GuardState): string => runningTasks(state).map(task => task.id).join(',')
  /** 这次调用是否往本运行的台账里写一份扩范围申请。 */
  const isScopeRequestWrite = (toolName: string, args: Record<string, unknown>): boolean => {
    if (!WRITE_TOOL_NAMES.has(toolName)) return false
    // 路径读取走 `declaredWritePaths`：`apply_patch` 的文件名在补丁正文里，
    // 只看 `file_path` 会让它写 `requests/*.json` 时不被识别成扩域申请。
    for (const path of declaredWritePaths(toolName, args)) {
      const absolute = isAbsolute(path) ? path : join(deps.cwd, path)
      const inside = relativeUnderRoot(root, absolute)
      if (inside !== null && SCOPE_REQUEST_FILE.test(inside)) return true
    }
    return false
  }

  const applyLiveState = (next: GuardState | null, observedPhase?: RunMeta['phase']): void => {
    if (next === null) return
    const switched = activeTaskKey(next) !== activeTaskKey(live)
    live = next
    runPhase = nextRunPhase(runPhase, next.status, observedPhase)
    if (switched) {
      activeSubagents.clear()
      pendingSendMessages.clear()
      pendingSubagentCalls.clear()
      pendingSubagentLabels.clear()
    }
  }

  /**
   * 注入一条**编号**督导指令，并把逐字相同的字节记进审计流水。
   *
   * 编号与事件放在同一个函数里，是因为编号的唯一来源就是已落盘的
   * `navigation.appended` 条数：注入的消息与落盘的消息必须是同一段字节，
   * 否则重启续出的号会与模型看到的历史对不上。取号在注入前的同步调用里完成，
   * 所以同一回合连续注入的多条消息按实际顺序拿到连续编号。
   *
   * 注入失败（会话收不了消息）不消耗号、也不落事件：没有说出去的指令不该占号。
   */
  const injectInstruction = (
    body: string,
    reason: 'switch' | 'rejected' | 'notice',
    taskId?: string,
  ): void => {
    if (typeof deps.agent.inject !== 'function') return
    const seq = instructionSeq.value + 1
    const message = renderInstruction(seq, body)
    try {
      deps.agent.inject(createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } }))
    } catch {
      return
    }
    instructionSeq.value = seq
    void store.appendEvents([{
      type: 'navigation.appended',
      at: Date.now(),
      ...(taskId === undefined ? {} : { taskId }),
      reason,
      seq,
      message,
    }]).catch(() => undefined)
  }

  /**
   * 在途任务声明过的冻结探针：id 一定给；命令型探针把命令原话一并给导航。
   *
   * 读数走 `GuardStore.readProbeFileState`（形状校验只有那一份）：文件读不到或形状
   * 不对时只留下 id 指针，导航因此永远不会编一条命令，也不会替人类猜判据。非命令型
   * 探针没有"命令"，只给 id —— 导航只承诺指针与命令，不重写探针语义。
   */
  const probeCommandsOf = async (state: GuardState): Promise<readonly AnchorProbeCommand[]> => {
    const out: AnchorProbeCommand[] = []
    for (const task of runningTasks(state)) {
      if (task.probes.length === 0) continue
      const file = await store.readProbeFileState(task.id).catch(() => null)
      const probes = file?.kind === 'ok' ? file.file.probes : []
      for (const id of task.probes) {
        const probe = probes.find(item => item.id === id)
        // 冻结文件里标了 `enabled: false` 的探针，审计本来就会跳过（loop 的探针
        // 判定只跑 enabled 的）。导航不能把它交给子会话：那会要求子会话跑完一条
        // 督导根本不会验收的探针。文件读不到（probe === undefined）不是禁用，仍然
        // 留下 id 指针 —— 原来的 fail-closed 行为不变。
        if (probe !== undefined && !probe.enabled) {
          out.push({ taskId: task.id, id, disabled: true })
          continue
        }
        const command = probe?.spec.kind === 'command' ? [probe.spec.cmd, ...probe.spec.args].join(' ') : undefined
        out.push({
          taskId: task.id,
          id,
          ...(command === undefined || command.trim() === '' ? {} : { command }),
        })
      }
    }
    return out
  }

  /**
   * Append ONE navigation message to the end of the session.
   *
   * Two triggers only — a task switch and an acceptance rejection — because the
   * whole point of v2 is that nothing is re-sent while the model is simply
   * working. `inject` (not `steer`) never interrupts a running tool step and
   * never wakes a session on its own.
   */
  const navigate = async (reason: 'switch' | 'rejected'): Promise<void> => {
    if (typeof deps.agent.inject !== 'function') return
    // 先锁定这次要渲染的状态：读盘期间下一条审计可能已经改写了 `live`，探针与
    // 导航文案必须出自同一份快照，否则会读到「探针属于 T1、文案属于 T2」。
    const snapshot = live
    if (isDetached()) return
    const probes = await probeCommandsOf(snapshot)
    // 读盘期间会话可能已被卸载。向一个已经不存在的会话 inject，不但消息没人收到，
    // 还会在账本里留下一条 navigation.appended —— 先检查再发。
    if (isDetached()) return
    injectInstruction(
      renderNavigation(snapshot, reason, { ...anchorOptions, ...(probes.length === 0 ? {} : { probes }) }),
      reason,
      runningTasks(snapshot).at(0)?.id,
    )
  }

  const auditLock = new SerialLock()
  /** True when an audit just rejected one of these tasks (a fresh verdict). */
  const rejectedSince = (before: GuardState, after: GuardState): boolean => after.tasks.some((task) => {
    const prior = before.tasks.find(item => item.id === task.id)
    const last = task.lastAcceptance
    if (last === undefined || last.passed) return false
    // `at` alone is not enough: two audits in the same millisecond produce the
    // same timestamp, and the model was then never told about the second one.
    if (prior === undefined) return true
    const priorLast = prior.lastAcceptance
    if (priorLast === undefined) return true
    return priorLast.at !== last.at
      || priorLast.reason !== last.reason
      // Compared by attempt INDEX, not by window length: `attempts` is capped at
      // the last 20 (`slice(-20)`), so once a task has 20 attempts both windows
      // have the same length forever and a newer rejection went unseen.
      || task.attempts.at(-1)?.index !== prior.attempts.at(-1)?.index
  })

  const handler = async (): Promise<void> => {
    await auditLock.run(async () => {
      const before = live
      const next = await auditTurn({
        ctx: deps.ctx,
        agent: deps.agent,
        cwd: deps.cwd,
        runId: deps.runId,
        store,
        mirror,
        mirrorAsync: true,
        guardDir,
        runLabel,
      })
      const switched = next !== null && activeTaskKey(next) !== activeTaskKey(before)
      const rejected = next !== null && !switched && rejectedSince(before, next)
      const reworkChanged = next !== null && next.status === 'active' && next.reviewRework !== undefined
        && (before.reviewRework === undefined
          || before.reviewRework.round !== next.reviewRework.round
          || before.reviewRework.final !== next.reviewRework.final
          || before.reviewRework.attempt !== next.reviewRework.attempt)
      // 返工刚通过、运行仍在继续：即使 activeTaskIds 尚未推进，也要把主会话
      // 导航到下一个可执行任务（runningTasks 会挑出可启动的 TODO；为空时
      // 不调用 renderNavigation，避免输出「当前没有在途任务」的误导文案）。
      const reworkPassed = before.reviewRework !== undefined && next !== null
        && next.status === 'active' && next.reviewRework === undefined
      // 普通恢复 insufficient 后待重审标记通过：before/next 的在途任务可能都是同一个
      // T3（activeTaskKey 未变），也没有返工态可清，但主会话必须收到下一任务导航，
      // 否则会继续按上一批 T1/T2 工作（review-execution-r4 P2-2）。
      const gatePassed = before.reviewGate?.outcome === 'insufficient' && next !== null
        && next.status === 'active' && next.reviewGate === undefined && next.reviewRework === undefined
      applyLiveState(next)
      // The only two moments a navigation message is appended: a task switch and
      // an acceptance rejection. Everything else stays quiet on purpose.
      // A finished or blocked run has nothing to navigate to: "no task in flight,
      // wait for the supervisor to close out" is exactly the misleading message
      // that woke a session whose work was already over (or stopped).
      if (next !== null && next.status === 'active') {
        if (reworkChanged) injectInstruction(renderReviewRework(next, anchorOptions), 'notice')
        else if (reworkPassed || gatePassed) {
          if (runningTasks(next).length > 0) await navigate('switch')
        }
        else if (switched && runningTasks(next).length > 0) await navigate('switch')
        else if (rejected) await navigate('rejected')
      }
    })
  }

  /**
   * 在对话末尾追加一条短消息（同样是编号督导指令），但绝不因此唤醒会话。
   *
   * 解除暂停、继续运行、扩域结论都是同一类指令：它们会改变模型下一步做什么，
   * 所以与导航共用一条编号序列，也必须落盘 —— 否则重启后号会撞上历史。
   */
  const injectText = (text: string): void => {
    injectInstruction(text, 'notice')
  }

  /**
   * 扩范围申请一落到盘上就批准（或挂起）。
   *
   * 为什么这不是 `handler`：子会话在跑的时候 `auditTurn` 会被跳过 —— 在那儿审计
   * 会对半成品跑重探针 —— 而那恰恰是写扩范围申请时的状态。等子会话退出再批，
   * 意味着子会话在等一个只有它退出之后才会发生的批准：死锁，两边都解不开。
   *
   * 所以这里只跑确定性的那一半（`processScopeRequests`：解析、敏感路径规则、
   * 兄弟任务冲突、三次批准预算），在同一个审计锁下把结论写进 `tasks.json`，
   * 再告诉主会话现在可以派什么。不跑探针，不做验收。
   */
  const scopeApproval = async (): Promise<void> => {
    if (detached) return
    await auditLock.run(async () => {
      if (detached) return
      const current = await store.readState()
      if (current === null || current.status !== 'active') return
      const tasks = runningTasks(current)
      if (tasks.length === 0) return
      let state = current
      const events: GuardEvent[] = []
      const approved: ScopeChangeRequest[] = []
      const waiting: ScopeChangeRequest[] = []
      const broken = new Map<string, string>()
      for (const task of tasks) {
        const siblings = state.tasks
          .filter(item => item.id !== task.id && state.activeTaskIds.includes(item.id))
          .map(item => item.scope)
        const outcome = await processScopeRequests(store, state, task, siblings)
        state = outcome.state
        events.push(...outcome.events)
        approved.push(...outcome.approved)
        waiting.push(...outcome.pending)
        for (const bad of outcome.invalid) broken.set(bad.file, bad.reason)
      }
      const invalid = takeUnreportedInvalid(root, [...broken].map(([file, reason]) => ({ file, reason })))
      // 转人工审批的申请只提醒一次：文件仍留在磁盘上，下一轮扫描还会读到它。
      const notified = takeUnreportedPending(root, waiting)
      for (const bad of invalid) {
        events.push({
          type: 'setup.failed',
          at: Date.now(),
          step: 'scope-request',
          message: `扩域申请 requests/${bad.file} 没读懂：${bad.reason}`,
        })
      }
      if (events.length === 0) return
      const saved = await store.mutate(() => ({ state, events }))
      if (saved === null) return
      applyLiveState(saved)
      if (invalid.length > 0) {
        injectText([
          '【扩域申请没读懂，没有生效】',
          ...invalid.map(bad => `- requests/${bad.file}：${bad.reason}`),
          scopeRequestHint(),
        ].join('\n'))
      }
      if (approved.length > 0) {
        const lines = approved.map(request => `- ${request.taskId}：新增可改 ${request.addedPaths.join('、')}（已写进台账）`)
        injectText(['【扩域已批准】', ...lines, '下一步：告诉正在等这件事的子会话，可以继续改这些文件了。'].join('\n'))
      }
      if (notified.length > 0) {
        // 敏感路径、整仓通配、与并行任务相交、或本任务已扩过 3 次：这些不自动批，
        // 要人点头。旧实现把结论写进文件就什么也不说，子会话只能干等。
        const lines = notified.map((request) => {
          const why = request.decisionNote === undefined || request.decisionNote === ''
            ? '需要人工批准'
            : request.decisionNote
          return `- ${request.taskId}：新增可改 ${request.addedPaths.join('、')}（${why}）`
        })
        injectText([
          '【扩域申请已转人工审批，暂时还不能改】',
          ...lines,
          '下一步：等用户在宿主界面确认这条申请；在批准之前，别让子会话重试这些路径，也别自己造替代文件。',
        ].join('\n'))
      }
    })
  }

  const refresh = async (): Promise<void> => {
    // Re-read the phase too: a rollback (or an external completion) writes
    // `run.json`, and a stale local phase would either silence a live run or
    // resurrect noise on a finished one.
    const currentMeta = await store.readMeta()
    const next = await store.readState()
    applyLiveState(next, currentMeta?.phase)
  }

  /**
   * 记下哪些子会话还在干活，哪些刚刚收口。
   *
   * 宿主能报的每一种结束都处理了。`subagent-settled` 来源带着子会话的会话 id，
   * 所以失败 / 取消 / 中止释放的是和正常完成**同一条**记录；给没有该来源的宿主
   * 用的兜底文案匹配也已经覆盖所有停止原因，而不只是「finished」。
   */
  const trackSubagentEvent = async (raw: unknown): Promise<void> => {
    if (raw === null || typeof raw !== 'object') return
    const record = raw as Record<string, unknown>
    const type = typeof record.type === 'string' ? record.type : ''
    const data = record.data !== null && typeof record.data === 'object' ? record.data as Record<string, unknown> : undefined
    if (data === undefined) return
    if (type === 'subagent/catalog') {
      const name = typeof data.name === 'string' ? data.name.trim() : ''
      if (name === '') return
      const childId = typeof data.childId === 'string' && data.childId !== '' ? data.childId : undefined
      activeSubagents.set(name, childId)
      // 首轮结束后 `activeSubagents` 会被清空，这里另存一份 id 供续跑恢复。
      rememberChildId(name, childId)
      // v3 catalog 的 `label` 就是派发时的 `description`（宿主自己给出的用途事实）。
      // 老宿主的 catalog 没有 label 时，才用派发调用里记下的那条。
      const label = typeof data.label === 'string' ? data.label.trim() : ''
      const pendingLabel = pendingSubagentLabels.get(name)
      pendingSubagentLabels.delete(name)
      await writeSubagents(list => recordSubagentRunning(list, {
        name,
        purpose: label !== '' ? label : (pendingLabel ?? SUBAGENT_PURPOSE_UNREPORTED),
        at: Date.now(),
        ...(childId === undefined ? {} : { sessionId: childId }),
      }))
      return
    }
    if (type === 'tool/call') {
      const callId = typeof data.callId === 'string' ? data.callId : ''
      const args = argsOf(data.arguments)
      // 派发子代理：先记下用途与请求名。真正的名字以工具结果或 catalog 为准，
      // 所以这里只建「宿主已经确认过名字」的那一条，绝不按调用顺序猜。
      const dispatch = subagentDispatchOf(data.name, args)
      if (dispatch !== null) {
        if (callId !== '') pendingSubagentCalls.set(callId, dispatch)
        const requested = dispatch.name
        if (requested !== undefined) {
          pendingSubagentLabels.set(requested, dispatch.description)
          await writeSubagents(list => recordSubagentRunning(list, {
            name: requested,
            purpose: dispatch.description,
            at: Date.now(),
          }))
        }
        return
      }
      if (data.name === 'send_message') {
        const target = typeof args.agent === 'string' ? args.agent.trim() : ''
        if (callId !== '' && target !== '') pendingSendMessages.set(callId, target)
        return
      }
      // 往 `requests/` 写，是唯一能让一个等扩范围的子会话继续走下去的动作：
      // 先记下这次调用，等字节落盘后再审计。
      if (callId !== '' && isScopeRequestWrite(typeof data.name === 'string' ? data.name : '', args)) {
        pendingScopeWrites.add(callId)
      }
      return
    }
    // PTC（代码模式）：同样的调用以 `subCallId` 为键的嵌套派发形式到达；
    // 派发开始时记下事实，派发落定后才算得到证实。
    if (type === 'tool/ptc-dispatch-start') {
      const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
      const args = argsOf(data.arguments)
      const dispatch = subagentDispatchOf(data.name, args)
      if (dispatch !== null) {
        if (subCallId !== '') pendingSubagentCalls.set(subCallId, dispatch)
        const requested = dispatch.name
        if (requested !== undefined) {
          pendingSubagentLabels.set(requested, dispatch.description)
          await writeSubagents(list => recordSubagentRunning(list, {
            name: requested,
            purpose: dispatch.description,
            at: Date.now(),
          }))
        }
        return
      }
      if (data.name === 'send_message') {
        const target = typeof args.agent === 'string' ? args.agent.trim() : ''
        if (subCallId !== '' && target !== '') pendingSendMessages.set(subCallId, target)
        return
      }
      if (subCallId !== '' && isScopeRequestWrite(typeof data.name === 'string' ? data.name : '', args)) {
        pendingScopeWrites.add(subCallId)
      }
      return
    }
    if (type === 'tool/ptc-dispatch') {
      const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
      const wasScopeWrite = subCallId !== '' && pendingScopeWrites.delete(subCallId)
      let target = subCallId === '' ? undefined : pendingSendMessages.get(subCallId)
      if (subCallId !== '') pendingSendMessages.delete(subCallId)
      // A truncated stream can lose the start event; the settled dispatch
      // repeats the arguments, so the target is still recoverable.
      if (target === undefined && data.name === 'send_message') {
        const args = argsOf(data.arguments)
        const recovered = typeof args.agent === 'string' ? args.agent.trim() : ''
        if (recovered !== '') target = recovered
      }
      const failed = data.isError === true || data.error !== undefined
      const dispatch = subCallId === '' ? undefined : pendingSubagentCalls.get(subCallId)
      if (dispatch !== undefined && subCallId !== '') {
        pendingSubagentCalls.delete(subCallId)
        const resolved = failed ? undefined : startedSubagentNameOf(data)
        const name = resolved ?? dispatch.name
        if (name !== undefined) {
          pendingSubagentLabels.delete(name)
          await writeSubagents(list => recordSubagentRunning(list, {
            name,
            purpose: dispatch.description,
            at: Date.now(),
          }))
        }
      }
      if (wasScopeWrite && !failed) void scopeApproval()
      if (target === undefined) return
      if (!failed) reviveSubagent(target)
      return
    }
    if (type === 'tool/result') {
      const message = data.message !== null && typeof data.message === 'object' ? data.message as Record<string, unknown> : undefined
      const callId = typeof data.callId === 'string'
        ? data.callId
        : typeof data.toolCallId === 'string'
          ? data.toolCallId
          : typeof message?.toolCallId === 'string'
            ? message.toolCallId
            : ''
      if (callId === '') return
      const failed = data.isError === true || data.error !== undefined || message?.isError === true
      const dispatch = pendingSubagentCalls.get(callId)
      if (dispatch !== undefined) {
        pendingSubagentCalls.delete(callId)
        const resolved = failed ? undefined : startedSubagentNameOf(data)
        const name = resolved ?? dispatch.name
        if (name !== undefined) {
          pendingSubagentLabels.delete(name)
          await writeSubagents(list => recordSubagentRunning(list, {
            name,
            purpose: dispatch.description,
            at: Date.now(),
          }))
        }
      }
      if (pendingScopeWrites.delete(callId) && !failed) void scopeApproval()
      const target = pendingSendMessages.get(callId)
      if (target === undefined) return
      pendingSendMessages.delete(callId)
      if (!failed) reviveSubagent(target)
      return
    }
    if (type === 'user/message') {
      const source = data.source !== null && typeof data.source === 'object'
        ? data.source as Record<string, unknown>
        : undefined
      const senderId = typeof source?.senderSessionId === 'string' ? source.senderSessionId : ''
      if (source?.kind === 'subagent-settled' && senderId !== '') forgetSubagentByChild(senderId)
      const content = Array.isArray(data.content) ? data.content : []
      let settledName: string | undefined
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        const text = (block as { text?: unknown }).text
        if (typeof text !== 'string') continue
        const match = SUBAGENT_SETTLED.exec(text)
        if (match?.[1] !== undefined) {
          activeSubagents.delete(match[1])
          settledName ??= match[1]
        }
      }
      // 收口是台账上的一等事实：状态、结论、证据路径都写在这里。结论只取子会话的
      // 正文（`subagent-settled` 通知的 closing message），取不到就不写，绝不编一句。
      if (source?.kind === 'subagent-settled' || settledName !== undefined) {
        const conclusion = source?.kind === 'subagent-settled' ? subagentClosingOf(content) : undefined
        const stopReason = typeof source?.stopReason === 'string' ? source.stopReason : undefined
        await writeSubagents(list => recordSubagentSettled(list, {
          at: Date.now(),
          ...(senderId === '' ? {} : { sessionId: senderId }),
          ...(settledName === undefined ? {} : { name: settledName }),
          ...(conclusion === undefined ? {} : { conclusion }),
          ...(stopReason === undefined ? {} : { stopReason }),
        }))
      }
    }
  }
  let detached = false
  /**
   * 读一次卸载标记。
   *
   * 直接读 `detached` 时，类型检查会把「`await` 之前已经确认是 false」的控制流窄化
   * 带到 `await` 之后，把第二次检查判成永远为假。走一次函数调用才是真实的「现在
   * 再看一眼」：`await` 期间回调里的 `detach()` 可能已经把它翻成 true。
   */
  const isDetached = (): boolean => detached
  const l2Disposers: (() => void)[] = []
  const registerDisposer = (raw: unknown): void => {
    if (typeof raw === 'function') {
      l2Disposers.push(raw as () => void)
      return
    }
    if (raw !== null && typeof raw === 'object' && typeof (raw as { dispose?: unknown }).dispose === 'function') {
      l2Disposers.push(() => { (raw as { dispose(): void }).dispose() })
    }
  }
  const detach = (): void => {
    if (detached) return
    detached = true
    activeSubagents.clear()
    knownChildIds.clear()
    pendingSendMessages.clear()
    pendingSubagentCalls.clear()
    pendingSubagentLabels.clear()
    // 这份进程内台账缓存是「本进程写过的最新状态」。会话已解绑后它就不再属于任何
    // 活的护栏：留着会让同一个目录被重新挂载时从一个已经不该相信的快照回答。
    forgetLedgerState(root)
    for (const dispose of l2Disposers.splice(0)) {
      try { dispose() } catch { /* disposer error must not break detach */ }
    }
  }

  /**
   * 在相信「某个子会话还在忙」之前，先和宿主自己的登记表对一遍。
   *
   * 收口通知是主信号，但一个被杀掉的子会话、或收口始终没送到本会话的子会话，
   * 不能把审计永久锁死。登记表已经不认识的子会话 id 就是已收口，没有例外；
   * 还没有 id 的条目保留（没有任何东西能替它回答）。
   */
  const pruneSettledSubagents = (): void => {
    if (activeSubagents.size === 0) return
    const registry = agentRegistryOf(deps.ctx)
    if (typeof registry?.get !== 'function') return
    for (const [name, childId] of [...activeSubagents]) {
      if (childId === undefined) continue
      let known: unknown
      try {
        known = registry.get(childId)
      } catch {
        return
      }
      if (known === undefined) activeSubagents.delete(name)
    }
  }

  /**
   * 每次回合结束都审计。
   *
   * 审计是确定性的（探针 + scope + 证据 + 冻结卡），所以没有等谁主张的事，也没有
   * 可以抢跑的转向。后台子会话还在跑，说明主会话正让出给它的唤醒点：此时审计会
   * 对空工作跑重探针。「还在跑」要和登记表对照着判，所以一个死掉的子会话无法
   * 把这扇门一直关着。
   */
  const turnStopping = async (): Promise<void> => {
    if (detached) return
    pruneSettledSubagents()
    if (activeSubagents.size > 0) return
    await handler()
  }

  // Historical path spelling, kept for the case-insensitive APFS alias check. A
  // plugin-data run has nothing inside the workspace, so these never match it.
  const legacyGuardDir = join('docs', 'guard', deps.runId).split(sep).join('/')
  const legacyGuardDirLower = legacyGuardDir.toLowerCase()

  /** The tool guard's decision; `undefined` means the call is allowed. */
  const checkTool = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== deps.agent.id) return undefined
    // Once the supervised run has completed, stand down completely so follow-up
    // conversation in the same session is not locked read-only forever. A later
    // human rollback calls `refresh()` and reopens `status` to `'active'`,
    // which immediately re-engages every rule below.
    if (live.status === 'completed') return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    if (QUESTION_TOOLS.has(name)) return QUESTION_DENIAL
    const args = argsOf(exec.arguments)
    if (name === 'create_goal') {
      return 'guard: 这次运行已经有督导目标；不要另建 goal。'
    }
    if (name === 'update_goal') {
      if (args.action === 'complete') {
        // Name the exact file and the exact next action. The old sentence
        // ("还有任务未通过") was read as "this session has no guard tool" by a
        // bridged model, which then spun `update_goal(complete)` for 200+ rounds.
        const pending = live.tasks.filter(task => task.status !== 'DONE')
        const current = runningTasks(live)
        const focus = (current.length > 0 ? current : pending).slice(0, 3).map(task => task.id)
        const paths = focus.map(id => `${runLabel}/tasks/${id}/notes.md`).join('、')
        const count = `${pending.length}/${live.tasks.length}`
        const where = focus.length === 0 ? '' : `（当前：${focus.join('、')}）`
        return `guard: 还有 ${count} 个任务未通过${where}，不能标记目标完成。继续做完当前任务（探针退出 0、证据落盘），由插件自己判定是否通过；不要调用 update_goal(complete)。记录写在 ${paths}。`
      }
      if (args.action === 'edit') return 'guard: 目标变更必须由用户确认。'
      // `pause` disarms the host goal just like `blocked`: a model-initiated
      // stop leaves the ledger `active` with nothing on the card that explains
      // it. Pausing is the human's decision, from the host UI.
      if (args.action === 'pause') return 'guard: 暂停只能由用户在宿主界面发起；不要自行暂停目标。'
      // `blocked` is recorded only by the supervisor loop, which also writes the
      // reason the card shows.
      if (args.action === 'blocked') {
        const focus = (runningTasks(live).length > 0 ? runningTasks(live) : live.tasks).slice(0, 3).map(task => task.id)
        const paths = focus.map(id => `${runLabel}/tasks/${id}/notes.md`).join('、')
        return `guard: 只有督导循环可以判定阻塞；请把卡点写进 ${paths}（督导允许主会话写入的例外），然后继续尝试。`
      }
      return undefined
    }
    // DSH 0.2.3-alpha.4 PTC (Code Mode): `run_code` is the only directly
    // callable entry, and every nested `tools.*` call comes back through this
    // guard with a `parent`. Admit the outer program in enforce mode — its
    // nested calls are still guarded one by one — but never one whose own text
    // writes git history: commits and tags belong to the supervisor.
    if (name === 'run_code' && exec.parent === undefined && isPtcPreset(deps.agent.session?.header?.agentPreset ?? '')) {
      if (destructiveGitProgramDenial(typeof args.code === 'string' ? args.code : '') !== undefined) {
        return PTC_RUN_CODE_GIT_DENIAL
      }
      if (live.enforcement === 'enforce') return undefined
    }
    // 即使在只警告模式下，台账也是本会话**必须**完成的那一种写（它的笔记和它的
    // 扩范围申请）。若宿主会因为缺少完全权限预设而拒掉它，就在这里说清楚，别让
    // 沙箱把回合停在一条没人看着的审批提示上。
    if (WRITE_TOOL_NAMES.has(name) && mode === 'plugin-data') {
      // 路径来源与 enforce 分支同一个读者：`apply_patch` 的目标写在补丁正文里，
      // 旧代码只看 `file_path`，于是它可以绕过这条「台账在工作区外」的提前拒绝。
      const targetsLedger = declaredWritePaths(name, args).some((path) => {
        const absolute = isAbsolute(path) ? path : join(deps.cwd, path)
        return relativeUnderRoot(root, absolute) !== null
      })
      if (targetsLedger && sessionPermissionOf(deps.ctx, deps.agent.session) === 'restricted') {
        return outsideLedgerDenial(runLabel)
      }
    }
    if (live.enforcement !== 'enforce') return undefined
    if (DENIED_IN_ENFORCE.has(name) || isShellTool(name)) {
      return isShellTool(name)
        ? 'guard: 主会话不直接执行命令；交给子会话或插件的探针。'
        : `guard: ${name} 不在严格模式允许的工具内；改用 write/edit，或交子会话。`
    }
    if (name === 'write' || name === 'edit') {
      const raw = typeof args.file_path === 'string' ? args.file_path : ''
      if (raw === '') return 'guard: 这次写入没说要改哪个文件。下一步：补上 file_path 再调用。'
      // The run directory FIRST, wherever it lives: a plugin-data ledger is
      // outside the workspace, so its absolute path must be recognized before
      // the workspace-relative rule rejects it. Its three record files stay the
      // only writable entries — the ledger itself is never the model's to change.
      const absolute = isAbsolute(raw) ? raw : join(deps.cwd, raw)
      const insideRun = relativeUnderRoot(root, absolute)
      if (insideRun !== null) return guardDirDenial(insideRun, runLabel)
      const path = relativePathOf(deps.cwd, raw)
      if (path === null) return 'guard: 只允许写工作区内的文件（这次给的是工作区外路径）。'
      // Historical `docs/guard` spelling, including the case-alias form: on APFS
      // `docs/GUARD/...` is the same directory as the plugin's own ledger.
      if (path === legacyGuardDir) return guardDirDenial('', runLabel)
      if (path.startsWith(`${legacyGuardDir}/`)) return guardDirDenial(path.slice(legacyGuardDir.length + 1), runLabel)
      const lower = path.toLowerCase()
      if (lower === legacyGuardDirLower) return guardDirDenial('', runLabel)
      if (lower.startsWith(`${legacyGuardDirLower}/`)) return guardDirDenial(path.slice(legacyGuardDir.length + 1), runLabel)
      const tasks = runningTasks(live)
      if (tasks.some(task => pathInScope(path, task.scope))) return undefined
      const names = tasks.map(task => task.id).join('、')
      return `guard: ${path} 不在当前任务的允许改动范围${names === '' ? '' : `（${names}）`}内，这次写入没放行。`
        + `下一步：把 ${path} 这个具体路径写进 ${runLabel}/requests/<名字>.json 申请扩大范围，批准后再改。`
    }
    return undefined
  }

  const tools = (deps.agentCtx as unknown as { get?(name: string): unknown; tools?: unknown }).get?.('tools')
    ?? (deps.agentCtx as unknown as { tools?: unknown }).tools
  if (typeof (tools as { guard?: unknown } | undefined)?.guard === 'function') {
    registerDisposer((tools as { guard(fn: (exec: Record<string, unknown>) => string | undefined): unknown }).guard(checkTool))
  }

  if (typeof deps.agentCtx.on === 'function') {
    // The host emits `session/event` with TWO positional arguments; wiring the
    // controller method directly keeps that signature without an adapter.
    registerDisposer(deps.agentCtx.on('session/event', async (_session: unknown, event: unknown) => {
      if (detached) return
      await trackSubagentEvent(event)
    }))
    registerDisposer(deps.agentCtx.on('agent/turn-stopping', () => turnStopping()))
    // 子会话可能不留收口通知就消失（进程被杀、工作区被归档）。处置事件会点名
    // 子会话和它的父会话，这足以确定性地释放那条记录。
    if (typeof deps.ctx.on === 'function') {
      registerDisposer(deps.ctx.on('agent/disposed', async (payload: unknown) => {
        if (detached) return
        const child = (payload as {
          agent?: {
            readonly id?: unknown
            readonly session?: { readonly header?: { readonly parentSession?: unknown } }
          }
        } | undefined)?.agent
        const childId = child?.id
        if (typeof childId !== 'string' || childId === '') return
        if (child?.session?.header?.parentSession !== deps.agent.id) return
        forgetSubagentByChild(childId)
        // 台账上那条 running 记录也要跟着变成 disposed：进程内 disposed 不写收口正文，
        // 但它确实是一条“这个子代理没正常收口”的事实。
        await writeSubagents(list => recordSubagentDisposed(list, { sessionId: childId, at: Date.now() }))
      }))
      // 主会话自己被处置（看门狗重启、宿主回收、插件卸载）：运行仍活跃时留下销毁溯源。
      // 子会话的 disposed 与这里不是同一件事：那条只更新子代理记录，这里回答“谁杀了运行”。
      registerDisposer(deps.ctx.on('agent/disposed', async (payload: unknown) => {
        try {
          const victim = (payload as { readonly agent?: { readonly id?: unknown } } | undefined)?.agent
          if (typeof victim?.id !== 'string' || victim.id !== deps.agent.id) return
          // 先取栈：await 之后 V8 已不保留触发者的同步帧。
          const trace = disposeTraceOf(new Error().stack)
          const state = await store.readState()
          // 非活跃运行的 disposed 是正常收尾噪音（例如 run 已 completed 后会话关闭）。
          if (state === null || state.status !== 'active') return
          await store.appendEvents([{
            type: 'agent.disposed',
            at: Date.now(),
            runId: deps.runId,
            agentId: deps.agent.id,
            trigger: trace.trigger,
            frames: trace.frames,
          }])
        } catch {
          /* 溯源失败不能反过来影响宿主的处置流程 */
        }
      }))
    }
    registerDisposer(deps.agentCtx.on('agent/pre-step', async (payload: unknown, next: unknown) => {
      if (detached) return typeof next === 'function' ? await (next as () => unknown)() : undefined
      // 会话内继续：暂停的 run 只有真的有人开口（新回合）才会走到这一步——
      // 导航用 `inject`，而 `inject` 不唤醒会话。这一步替代面板按钮。
      if (!revival.running) {
        revival.running = true
        try {
          const outcome = await reviveRunFromConversation({ ctx: deps.ctx as never, agent: deps.agent, cwd: deps.cwd, runId: deps.runId })
          if (outcome.code === 'resumed') {
            applyLiveState(await store.readState())
            injectText('【已按你的指令继续】暂停已解除，按台账推进；已经提交的步骤不要重做。')
          } else if (outcome.code === 'blocked') {
            injectText(`【没有自动继续】${outcome.reason ?? ''}：这一步需要你明确放行。`)
          }
        } finally {
          revival.running = false
        }
      }
      // A blocked run must not burn a model round on a step the audit refuses
      // anyway: a milestone rejection, a human red line, a dead batch.
      if (stepRejected(live)) return { kind: 'reject' }
      const incoming = stepMessages(payload)
      const base = typeof next === 'function' ? await (next as () => unknown)() : undefined
      // A finished run is an ordinary conversation again: no navigation.
      if (live.status === 'completed' || rejectsStep(base)) return base
      if (goalRoundCount(incoming) === 0) return base
      const override = createUserMessage({
        content: [{ type: 'text', text: supervisorRoundOverrideText() }],
        source: { kind: 'user' },
      })
      const outbound = enteredMessages(base) ?? incoming
      return { kind: 'enter' as const, messages: [...outbound, override] }
    }))
  }

  // A failed model request is where `executorFallback` used to be a promise with
  // no mechanism: the ledger recorded it and nothing ever selected it. The
  // listener lives on the session's own ctx, so a restart re-installs it from
  // the same attach path.
  registerDisposer(installExecutorFallback(deps.agentCtx, deps.agent as unknown as ExecutorFallbackAgent, {
    // Getter, not a snapshot: a rollback can rewrite the fallback mid-run.
    fallback: () => live.executorFallback,
    current: () => live.activeExecutor ?? live.executor,
    // Same stand-down rule as `checkTool`: only a live run may be re-routed.
    enabled: () => live.status === 'active',
    record: async ({ from, to, reason, at }) => {
      // Under the store lock: an audit racing this switch must not write back a
      // stale `activeExecutor`, and the rendered page must show the new route.
      const next = await store.mutate(current => ({
        state: { ...current, activeExecutor: to, updatedAt: Date.now() },
        events: [{
          type: 'executor.switched' as const,
          at,
          from: from === undefined ? '（未设置）' : judgeRouteLabel(from),
          to: judgeRouteLabel(to),
          reason,
        }],
      }))
      if (next !== null) live = next
    },
    note: async ({ at, code, provider, turn, step, why }) => {
      // The event union has no runtime-failure variant yet (schema.ts belongs to
      // another card), so the structured code rides the append-only audit line
      // whose stage field is free-form and which never touches `run.json`: the
      // card a human reads is unchanged.
      await store.appendEvents([{
        type: 'setup.failed',
        at,
        step: 'executor-fallback',
        message: `自动回退未执行：${code}（provider=${provider}，turn=${turn}，step=${step}）：${why}`,
      }])
    },
  }))

  const attached: AttachedSupervisor = {
    store,
    get state(): GuardState { return live },
    handler,
    refresh,
    checkTool,
    agent: deps.agent,
    detach,
  }
  ATTACHED.set(key, attached)
  return attached
}

/**
 * Create the host goal for an already-live agent.
 *
 * Must be called after `agents.create`/`resume` resolves: the goal service
 * throws `GOAL_AGENT_NOT_LIVE` for any agent still inside its `setup` callback.
 * A failure is recorded on the run instead of thrown, so a mounted session is
 * never destroyed by a goal-service problem.
 */
export async function armSupervisorGoal(deps: ArmGoalDeps): Promise<boolean> {
  const store = (await storeForRun(deps.ctx, deps.cwd, deps.runId)).store
  const meta = await store.readMeta()
  const state = await store.readState()
  if (meta === null || state === null) return false
  // A finished or blocked run must not grow a fresh goal: opening its session to
  // read the record would otherwise arm a goal that nothing ever completes. A
  // rollback clears `goalBlocked` and sets `active` first.
  //
  // `paused` deliberately passes: it can be a real restart's pause (decided
  // below by the boot id) or one this plugin wrote on a same-process rebuild,
  // and the second one has to be able to heal itself.
  if (state.status === 'completed' || state.status === 'blocked' || state.goalBlocked !== undefined) return false
  const goals = goalsOf(deps.ctx)
  if (goals?.create === undefined) return false
  let existing: GoalViewFace | undefined
  try {
    existing = goals.get?.(deps.agent)
  } catch {
    existing = undefined
  }
  // A completed goal is not "already armed": only `create` replaces it, which is
  // exactly what a rollback back into a finished run needs.
  if (existing !== undefined && existing.phase !== 'complete') {
    // An exhausted `round-limit` block is different: it was not a human decision
    // and `resume` refuses it at the cap, so `extendAndResume` raises the cap
    // with `edit` and then resumes with the revision `edit` returned. A refusal
    // there is a real failure and is recorded as setup-failed — without that,
    // reopening this session after a long run leaves a ledger that says "active"
    // with a goal that can never drive another turn.
    //
    // RESTART = PAUSED (v2). A goal the host disarmed on `agent/created` is
    // exactly the "this process was restarted" signal, and resuming it there
    // meant a crash at 03:00 silently continued the run without a human. Such a
    // restart records `run.paused` and returns above; its `run.json.phase` must
    // NOT be flipped back to 'running' by `markGoalReady`.
    const disarmed = existing.phase === 'active' && existing.activation === 'disarmed'
    // Only a DIFFERENT process is a restart. The same process rebuilds an agent
    // whenever a session is opened or recycled, and the host disarms the goal it
    // finds on every `agent/created`; pausing on that signal is what stopped a
    // scheduled launch 2 minutes in (2026-12-11). A legacy ledger has no boot
    // id: it is treated as a restart once and stamped, so the next rebuild in
    // this process heals instead of pausing.
    const restart = disarmed && (meta.bootId === undefined || meta.bootId !== HOST_BOOT_ID)
    if (restart) {
      await pauseRunOf(store, RESTART_PAUSE_REASON)
      // The goal step itself is satisfied (the goal already exists on this host),
      // but the run is paused: record that without claiming it is running.
      await markGoalArmed(store)
      return true
    }
    if (disarmed) {
      // 已经暂停的 run：同进程重建也不解除暂停——暂停是人（或重启）留下的闸门，
      // 不是“重建”的产物；解除只有两条路：面板「继续」或会话里一句话。
      if (state.status === 'paused') {
        await markGoalArmed(store)
        return true
      }
      // 同一进程里的重建：把“武装”还回去，绝不把 run 停掉。
      if (!await rearmGoal(goals, deps.agent, existing)) {
        await markGoalArmed(store)
        return true
      }
      await markGoalReady(store)
      return true
    }
    // A HUMAN pause is the same run-level fact and gets the same record. Falling
    // through to `markGoalReady` for a paused goal wrote `phase: 'running'` over a
    // goal nobody re-armed: a run that read as alive and could never drive a turn.
    if (existing.phase === 'paused') {
      await pauseRunOf(store, HOST_PAUSE_REASON)
      await markGoalArmed(store)
      return true
    }
    if (existing.phase === 'blocked' && goalExhausted(existing)) {
      try {
        if (!await extendAndResume(goals, deps.agent, existing)) {
          await recordGoalFailure(store, 'goal round budget exhausted and the host cannot raise it')
          return false
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'goal resume failed'
        await recordGoalFailure(store, message)
        return false
      }
    }
    // The goal is still armed while the ledger says paused (the model, or another
    // path, resumed it): a pause must never outlive the goal it was protecting.
    if (state.status === 'paused') await resumeRunOf(store, SAME_BOOT_RESUME_REASON)
    await markGoalReady(store)
    return true
  }
  try {
    goals.create(deps.agent, {
      objective: objectiveOf(state),
      maxGoalRounds: initialGoalRounds(state.tasks.length),
    })
  } catch (error) {
    await recordGoalFailure(store, error instanceof Error ? error.message : 'goal creation failed')
    return false
  }
  await markGoalReady(store)
  return true
}

/** Why the run paused itself: the host disarmed a goal it found on `agent/created`. */
/**
 * Ask the host to arm an existing goal again, WITHOUT pausing on refusal.
 *
 * Only used for a same-process rebuild: the goal was disarmed by the host's
 * `agent/created` listener, not by a human, so arming it again is restoring the
 * state the run already had. A service without `resume` answers false and the
 * caller keeps the ledger as it is instead of pretending the goal is live.
 */
async function rearmGoal(goals: GoalsFace, agent: SupervisorAgentFace, goal: GoalViewFace): Promise<boolean> {
  if (goals.resume === undefined) return false
  try {
    await goals.resume(agent, { id: goal.id, revision: goal.revision })
  } catch {
    return false
  }
  if (typeof goals.get !== 'function') return true
  try {
    const after = goals.get(agent)
    return after !== undefined && after.activation === 'armed'
  } catch {
    return false
  }
}

const RESTART_PAUSE_REASON = '会话恢复/进程重启后不自动续跑：等待用户点击「继续运行」或明确指令'
/** Why the run paused itself: the host goal is paused (a human pause, or a cold re-arm). */
const HOST_PAUSE_REASON = '宿主 goal 已暂停：等待用户点击「继续运行」或明确指令'
/** Why the run moved back to active: a human asked for it. */
const RESUME_REASON = '用户点击「继续运行」：恢复督导运行'
/** Why a same-process rebuild does not pause: it is not a restart. */
const SAME_BOOT_RESUME_REASON = '同一宿主进程内的会话重建：自动恢复，不是重启'
/** Why the ledger moved back to active from inside the conversation. */
const CONVERSATION_RESUME_REASON = '会话内继续：用户在会话里发来消息'

/**
 * Record the run as paused — in the LEDGER, in `run.json` and in the audit log.
 *
 * The pause used to be one `state.jsonl` line: `tasks.json` kept saying `active`
 * and the rendered `TASKS.md` repeated it, so the only place a human could read
 * the truth was the session card (and the card had to guess the split state).
 * One commit now moves all three. A repeated arm of the same paused run is a
 * no-op instead of a second record, so the ledger keeps exactly one pause.
 *
 * `blocked` and `completed` are stronger facts and are never overwritten: a
 * restart that finds either one leaves it alone.
 */
async function pauseRunOf(store: GuardStore, reason: string): Promise<void> {
  const paused = await store.mutate((state) => {
    if (state.status !== 'active') return null
    return {
      state: { ...state, status: 'paused' as const },
      events: [{ type: 'run.paused' as const, at: Date.now(), reason }],
    }
  })
  if (paused === null) return
  // Stamp the process that decided the pause — even when the ledger was ALREADY
  // paused (a legacy pause, or the second open of the same run). Without the
  // stamp every open keeps looking like a restart, and a same-process rebuild
  // can never stop being mistaken for one.
  await store.updateMeta(current => ({ ...current, phase: 'paused', bootId: HOST_BOOT_ID, updatedAt: Date.now() }))
}

/** The inverse of `pauseRunOf`: the human said continue, so every surface moves. */
async function resumeRunOf(store: GuardStore, reason: string): Promise<void> {
  const flip = { done: false }
  const resumed = await store.mutate((state) => {
    if (state.status !== 'paused') return null
    flip.done = true
    return {
      state: { ...state, status: 'active' as const },
      events: [{ type: 'run.resumed' as const, at: Date.now(), reason }],
    }
  })
  if (!flip.done || resumed === null) return
  await store.updateMeta(current => ({ ...current, phase: 'running', updatedAt: Date.now() }))
}

/** Persist "the goal is armed" onto the latest `run.json` under the store lock. */
async function markGoalReady(store: GuardStore): Promise<void> {
  await store.updateMeta(current => ({
    ...current,
    phase: 'running',
    setup: { ...current.setup, goal: true, failedStep: undefined, errorMessage: undefined },
    updatedAt: Date.now(),
  }))
}

/**
 * Record that the goal step found its goal, WITHOUT changing `run.json.phase`.
 *
 * A restart leaves the run paused, and `markGoalReady` writes `phase: 'running'`,
 * which made the card and the cold start believe a run that recorded
 * `run.paused` was still driving turns — the exact state inconsistency the
 * restart rule exists to prevent. The pause is now also a ledger fact
 * (`pauseRunOf`), so this path must not touch `phase` and must not be reached
 * for a paused goal or a paused ledger.
 */
async function markGoalArmed(store: GuardStore): Promise<void> {
  await store.updateMeta(current => ({
    ...current,
    setup: { ...current.setup, goal: true, failedStep: undefined, errorMessage: undefined },
    updatedAt: Date.now(),
  }))
}

/** Record a goal-service refusal without throwing away the mounted session. */
async function recordGoalFailure(store: GuardStore, message: string): Promise<void> {
  const clipped = message.slice(0, 500)
  await store.updateMeta(current => ({
    ...current,
    phase: 'setup-failed',
    setup: { ...current.setup, goal: false, failedStep: 'goal', errorMessage: clipped },
    updatedAt: Date.now(),
  }))
  await store.appendEvents([{ type: 'setup.failed', at: Date.now(), step: 'goal', message: clipped }])
}

/**
 * Make sure the host goal can continue after a rollback reopened a task.
 *
 * A blocked, paused, disarmed or completed goal does not drive rounds, so the
 * reopened task would never run. The run's own ledger has just been reset to
 * `active`; this brings the host side back in line with it.
 *
 * The ledger gate comes FIRST, exactly like `armSupervisorGoal`: a sibling-only
 * rollback deliberately keeps a milestone block (`status:'blocked'` +
 * `goalBlocked`), and resuming then drove turns that `auditTurn` immediately
 * refuses to supervise — the model wrote files with no audit, probes or
 * evaluator behind it.
 */
export async function resumeSupervisorGoal(deps: ArmGoalDeps): Promise<boolean> {
  const goals = goalsOf(deps.ctx)
  const store = (await storeForRun(deps.ctx, deps.cwd, deps.runId)).store
  const state = await store.readState()
  // A paused ledger is the run's own record of "a human has to say continue".
  // Refusing it here made 「继续运行」 a no-op on exactly the runs this plugin's
  // restart rule had paused — the one action the card offers did nothing.
  if (state === null || (state.status !== 'active' && state.status !== 'paused') || state.goalBlocked !== undefined) return false
  const ledgerPaused = state.status === 'paused'
  let current: GoalViewFace | undefined
  try {
    current = goals?.get?.(deps.agent)
  } catch {
    current = undefined
  }
  // No goal, or a completed one: only `create` can put the run back in motion.
  if (current === undefined || current.phase === 'complete') {
    const armed = await armSupervisorGoal(deps)
    if (armed && ledgerPaused) await resumeRunOf(store, RESUME_REASON)
    return armed
  }
  if (current.phase === 'active' && current.activation === 'armed') {
    if (ledgerPaused) await resumeRunOf(store, RESUME_REASON)
    return true
  }
  if (goals?.resume === undefined) return false
  try {
    // An exhausted round budget is the one case `resume` cannot fix: raise the
    // cap through `edit` and resume on the revision it returns.
    if (goalExhausted(current)) {
      const resumed = await extendAndResume(goals, deps.agent, current)
      if (resumed && ledgerPaused) await resumeRunOf(store, RESUME_REASON)
      return resumed
    }
    await goals.resume(deps.agent, { id: current.id, revision: current.revision })
    if (ledgerPaused) await resumeRunOf(store, RESUME_REASON)
    return true
  } catch {
    return false
  }
}

/** 会话内“继续”的结果；`not-paused`/`not-blocked` 是最常见的无操作。 */
export type ReviveCode = 'resumed' | 'not-paused' | 'not-blocked' | 'missing' | 'blocked' | 'goal-refused'

/** 里程碑阻塞的记号：它只能被显式放行，不能被一句「继续」解除。 */
const MILESTONE_BLOCK_MARKERS = ['里程碑审阅未通过', '最终验收未通过', '里程碑']

/**
 * 会话内继续：把「暂停」或「任务级阻塞」按一次人类指令复活。
 *
 * 面板按钮（`guard.continue`）不能是唯一的复位入口——插件正在往“面板可撤”的方向走，
 * 而台账一旦真的记成 `paused` / `blocked`，审计和回合处理都会直接返回。这样的 run 只有
 * 真的有人开口（新回合）才会走到这里：插件的导航用 `inject`，`inject` 不唤醒会话，所以
 * 一条新回合只能来自人的消息——正是暂停文案里的「明确指令」。
 *
 * 与按钮走同一条转换：`resumeBlockedRun` 重开 BLOCKED 任务、清 stall、写
 * `task.unblocked` / `run.resumed`；随后 `resumeSupervisorGoal` 重新武装宿主 goal。
 *
 * 边界（有意）：**任务级**阻塞（停顿熔断、任务被判阻塞）可被一句话解除；**里程碑 /
 * 最终验收**阻塞不行——那是人的单独决定，消息不能替代它。
 */
export async function reviveRunFromConversation(deps: ArmGoalDeps): Promise<{ readonly code: ReviveCode; readonly reason?: string }> {
  const store = (await storeForRun(deps.ctx, deps.cwd, deps.runId)).store
  const state = await store.readState()
  if (state === null) return { code: 'missing' }
  if (state.status !== 'paused' && state.status !== 'blocked') return { code: 'not-paused' }
  if (state.status === 'blocked') {
    // 审阅不可用（insufficient）只是「未证明」，不是审阅判了失败：一句人话
    // 继续与面板普通继续同义，重试审阅而不永久放行（reviewGate 由
    // resumeBlockedRun 保留为待重审标记并交给下一次 auditTurn/settle 先重审，
    // 不写 milestoneOverride）；只有 fail 耗尽才必须显式人工放行，消息不能替代
    // 这个决定（review-execution P2-2 / P1-1）。
    const insufficientGate = state.reviewGate?.outcome === 'insufficient'
    const milestone = state.goalBlockKind === 'milestone'
      || MILESTONE_BLOCK_MARKERS.some(marker => state.goalBlocked?.includes(marker) === true)
    if (milestone && !insufficientGate) {
      return { code: 'blocked', reason: '里程碑/最终验收阻塞需要显式放行，一条消息不能替代这个决定' }
    }
  }
  const outcome = await resumeBlockedRun(store, CONVERSATION_RESUME_REASON)
  if (!outcome.ok && outcome.code !== 'not-blocked') return { code: 'blocked', reason: outcome.reason }
  // `not-blocked` is the plain restart pause: no BLOCKED row to reopen, and
  // `resumeSupervisorGoal` flips `paused → active` on its own ledger branch.
  const armed = await resumeSupervisorGoal(deps)
  if (!armed) return { code: 'goal-refused' }
  return { code: 'resumed' }
}

export interface SupervisorWatcherContext {
  on?(name: string, handler: (payload: { readonly agent: unknown }) => void | Promise<void>): unknown
  get?(name: string): unknown
  /** Advisory diagnostics sink; a broken logger must never fail a cold start. */
  readonly logger?: { warn?(message: string): unknown }
}

/**
 * True when `path` is not a directory on disk right now.
 *
 * Every failure counts as missing: a checkout the restore cannot SEE is not a
 * checkout to mount into. The caller turns that into "skip", never into "run in
 * the source project instead".
 */
async function directoryMissing(path: string): Promise<boolean> {
  try {
    return !(await stat(path)).isDirectory()
  } catch {
    return true
  }
}

/** One advisory warning that can never throw into the session-created dispatch. */
function warnOf(ctx: SupervisorWatcherContext, message: string): void {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    /* the warning is advisory: its own failure must not break the caller */
  }
}

/** Session-id families this plugin mints; only they can own an L1 rule card. */
const PLUGIN_SESSION_PREFIXES = ['session-anchor-', 'session-redline-'] as const

/**
 * True when a session id was minted by this plugin.
 *
 * `anchor.start` always creates `session-anchor-<hash>`, and the carrier path
 * `session-redline-<hash>`. An id outside both families can never own an anchor
 * card (the store is keyed by the exact session id), so an ordinary session pays
 * for no L1 lookup at all — not even a failed read under the harness home.
 */
export function isPluginMintedSessionId(sessionId: string): boolean {
  return PLUGIN_SESSION_PREFIXES.some(prefix => sessionId.startsWith(prefix))
}

/** The durable L1 card, or `null` when missing/unreadable. Never throws. */
async function readL1AnchorCard(ctx: SupervisorWatcherContext, sessionId: string): Promise<AnchorRecord | null> {
  let store: RedlineAnchorStore
  try {
    store = createRedlineAnchorStore({
      get: (name: string) => (ctx as { get?(key: string): unknown }).get?.(name),
    })
  } catch {
    // No harness home in this composition: there is nothing durable to read.
    return null
  }
  try {
    return await store.read(sessionId)
  } catch (error) {
    // A damaged card is not an empty card: skip THIS session and never rewrite
    // it. The failure stays visible instead of reading as "no rules".
    try {
      (ctx as { logger?: { warn?(message: string): unknown } }).logger?.warn?.(
        `dsh-context-redline: L1 rule card for ${sessionId} is unusable (${error instanceof AnchorStoreError ? error.code : 'unknown'}): ${error instanceof Error ? error.message : String(error)}`,
      )
    } catch { /* the warning is advisory */ }
    return null
  }
}

/**
 * Cold start: when a guarded session is reopened (fresh process, or cleared and
 * resumed), re-attach exactly what it was created with.
 *
 * Order matters: an L2 run ledger wins over an L1 card for the same session id,
 * because a supervised session must never come back as a rule-only conversation
 * (its goal and task ledger would silently detach). Only when no run owns the
 * session is the L1 card consulted. A subagent that owns neither still inherits
 * its L2 ancestor's boundary guard (U14).
 *
 * The listener must never fail session creation, so every failure is swallowed
 * after it is recorded where a human can see it.
 */
export function watchSessionGuards(ctx: SupervisorWatcherContext): void {
  if (typeof ctx.on !== 'function') return
  ctx.on('agent/created', async ({ agent }) => {
    const face = agent as {
      readonly id?: unknown
      readonly session?: { readonly header?: { readonly cwd?: string } }
      readonly ctx?: unknown
    }
    if (typeof face.id !== 'string' || face.ctx === undefined) return
    const headerCwd = face.session?.header?.cwd
    if (headerCwd === undefined) return
    // A worktree run keeps its header on the source project and records the
    // checkout as a working-directory change; the ledger lives in the checkout.
    const cwd = effectiveCwdOf(ctx, face.session, headerCwd)
    try {
      // The checkout may be GONE: deleted by hand, archived, or collected by the
      // host's worktree pool. Falling back to `headerCwd` here would mount the run
      // (or its inherited boundary) in the source project — silently executing in
      // a checkout this session never agreed to work in, which the contract
      // forbids. Skip the whole restore instead: the status card still renders
      // from the ledger and marks `worktreeMissing`.
      if (cwd !== headerCwd && await directoryMissing(cwd)) {
        warnOf(ctx, `dsh-context-redline: guard restore skipped for ${face.id}: worktree ${cwd} is missing`)
        return
      }
      const found = await findRunForSession(cwd, face.id, harnessHomeOf(ctx))
      if (found === null) {
        // L2 owns this session first; only then may an L1 card mount. A card left
        // behind for a session that became supervised is never mounted beside the
        // run (two controllers would observe, nudge and steer the same turn).
        if (isPluginMintedSessionId(face.id)) {
          const anchor = await readL1AnchorCard(ctx, face.id)
          if (anchor !== null) {
            // The card records the CHECKOUT it was created in. If that directory
            // is gone, mounting the card re-declares rules for a checkout that no
            // longer exists, and scanning `headerCwd` would attach them to the
            // source project — the exact fallback the L2 branch above refuses.
            if (anchor.cwd !== headerCwd && await directoryMissing(anchor.cwd)) {
              warnOf(ctx, `dsh-context-redline: guard restore skipped for ${face.id}: L1 card worktree ${anchor.cwd} is missing`)
              return
            }
            const known = ATTACHED_L1.get(face.id)
            if (known !== undefined && known.agent === face) return
            attachL1Anchor({
              ctx: ctx as never,
              agentCtx: face.ctx as never,
              agent: face as never,
              anchor,
              cwd,
            })
            return
          }
        }
        // U14: 不是主督导会话时，沿 parentSession 继承所属 L2 主会话的边界护栏
        // （resolve 返回 null 时零开销、零注册，普通会话完全不受影响）。
        // 工作树缺失的返回发生在这一句之前，所以子会话不会被错误地装上
        // 「源仓库里那个 run」的边界护栏。
        const ancestor = await resolveSupervisedAncestor(ctx, face as never, cwd)
        if (ancestor !== null) await installSubagentGuard(ctx, face.ctx as never, face as never, ancestor)
        return
      }
      const slot = ATTACHED.get(attachKey(face.id, cwd, found.runId))
      if (slot !== undefined && slot.agent === face) return
      const attached = await attachSupervisor({
        ctx: ctx as never,
        agentCtx: face.ctx as never,
        agent: face as never,
        runId: found.runId,
        cwd,
      })
      await attached.refresh()
      // A cold start must rebuild the rendered page from the ledger: the run may
      // have been changed by another process or interrupted mid-write.
      await attached.store.refreshRendered()
      // The frozen card was already declared by `attachSupervisor` above with the
      // same function and bytes; a second `section()` call here registered the
      // same card twice in every prompt (measured: sections = [name, name]).
      // `GoalService` also listens on `agent/created` and DISARMS the goal it
      // sees there. Listeners run in registration order, so arming inside this
      // one loses whenever the goal service registered later. Defer past the
      // serial dispatch and re-check that this is still the live agent.
      setImmediate(() => {
        const registry = (ctx as {
          get?(name: string): { get?(id: string): unknown } | undefined
        }).get?.('agents')
        if (registry?.get?.(face.id as string) !== face) return
        // `setImmediate` callbacks cannot reject to anyone: swallow so a goal
        // service failure never becomes an unhandled rejection.
        void armSupervisorGoal({ ctx: ctx as never, agent: face as never, cwd, runId: found.runId })
          .catch(() => undefined)
      })
    } catch (error) {
      // A run or card that cannot be restored must not break the session itself;
      // the reason still belongs somewhere a human can find it.
      warnOf(ctx, `dsh-context-redline: guard restore failed for ${face.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  // A disposed session frees its slot; the next open re-attaches from run.json.
  ctx.on('agent/disposed', ({ agent }) => {
    const id = (agent as { readonly id?: unknown }).id
    if (typeof id === 'string') forgetSessionAttachments(id)
  })
}

/**
 * Historical name, kept so existing callers do not have to change.
 *
 * The behaviour is `watchSessionGuards`: one watcher now recovers both tiers.
 */
export const watchGoalSupervisors = watchSessionGuards

/** Public-service bridge for ordinary zero-history root carrier sessions. */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { attachSupervisor, armSupervisorGoal } from './goal-supervisor/attach'
import { markSetupFailed } from './goal-supervisor/create'
import { SessionId } from '@deepseek-ai/dsh-session'
import { currentModelSelection, type RedlineModelAgent } from './redline-model-selection'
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
  readonly sessionQuery: { readSession(id: string): Promise<unknown> }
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
}

function inboxMatch(agent: CarrierAgent, requestId: string, expectedText: string): MessageMatch {
  return classifyMessages([...agent.inbox.nextStep, ...agent.inbox.nextTurn], requestId, expectedText)
}

function failureCause(error: unknown): string {
  return codeOf(error) ?? (error instanceof Error ? error.message : String(error))
}

/** Narrow an optional service face without asserting on an already-typed union. */
function systemPromptFace(value: unknown): CarrierSessionControlContext['systemPrompt'] {
  return value !== null && typeof value === 'object' ? value : undefined
}

/** One controller owns live handles and per-carrier critical sections. */
export function createRedlineSessionControl(
  ctx: CarrierSessionControlContext,
  options: CarrierSessionControlOptions = {},
) {
  const coldDelays = options.coldReadDelays ?? DEFAULT_COLD_READ_DELAYS
  const coldSleep = options.sleep ?? realSleep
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
    let agent = ctx.agents.get(SessionId(request.carrierId))
    let mode: 'live' | 'created' | 'resumed' = 'live'
    let presenceSnapshot: unknown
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
    const supervised = request.guardRunId !== undefined && request.guardRunId !== ''
    if (wantsRuntimeAnchor
      && !(supervised && typeof hostSystemPrompt?.section === 'function')
      && typeof hostSystemPrompt?.context !== 'function') {
      return { ok: false, state: 'unknown', cause: 'runtime-context-unavailable' }
    }
    // A run worktree is entered through the Host directory move, never by making
    // the header (and therefore the sidebar group) point at the checkout. Refuse
    // BEFORE creating anything when that service is missing: an ungrouped orphan
    // session is worse than an actionable failure.
    const projectCwd = typeof request.projectCwd === 'string' && request.projectCwd !== '' && request.projectCwd !== request.cwd
      ? request.projectCwd
      : undefined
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
        if (request.guardRunId !== undefined && request.guardRunId !== '') {
          try {
            await attachSupervisor({
              ctx: ctx as never,
              agentCtx: agentCtx as never,
              agent: agent as never,
              runId: request.guardRunId,
              cwd: request.cwd,
            })
          } catch (error) {
            // The run directory exists but cannot be mounted: record it before the
            // session is created so the card can explain the failure.
            const message = error instanceof Error ? error.message : 'supervisor attach failed'
            await markSetupFailed(request.cwd, request.guardRunId, 'anchors', message).catch(() => undefined)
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
            meta: { cwd: projectCwd ?? request.cwd, agentPreset: request.agentPreset },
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
      if (request.guardRunId === undefined || request.guardRunId === '') return
      await armSupervisorGoal({
        ctx: ctx as never,
        agent,
        cwd: request.cwd,
        runId: request.guardRunId,
      })
    }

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
      if (workspace.path !== undefined && workspace.path !== (projectCwd ?? request.cwd)) {
        return { ok: false, state: 'unknown', cause: 'workspace-path-mismatch' }
      }
      try { await workspace.attachSession(SessionId(request.carrierId)) } catch (error) {
        return { ok: false, state: 'unknown', cause: `workspace-attach-failed:${request.carrierId}:${failureCause(error)}` }
      }
    }

    if (request.permissionPreset !== undefined) {
      const presets = ctx.get?.('permissionPresets') as { set?(session: unknown, preset: string): void } | undefined
      if (typeof presets?.set !== 'function') {
        return { ok: false, state: 'unknown', cause: 'permission-preset-unavailable' }
      }
      try {
        presets.set(agent.session, request.permissionPreset)
      } catch (error) {
        return { ok: false, state: 'unknown', cause: `permission-preset-failed:${failureCause(error)}` }
      }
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
      return { ok: true, mode, delivery: 'already-present', messageId: persisted.id, flushed: false, titleStatus }
    }
    const queued = inboxMatch(agent, request.promptRequestId, request.promptText)
    if (queued.kind === 'conflict') return { ok: false, state: 'unknown', cause: 'prompt-request-id-content-conflict' }
    if (queued.kind === 'exact') {
      const flushed = await ctx.sessions.flush(agent.session)
      if (!flushed) return { ok: false, state: 'unknown', cause: 'prompt-flush-unconfirmed' }
      const cold = await coldMatchWithRetry(ctx, request.carrierId, request.promptRequestId, request.promptText, coldDelays, coldSleep)
      if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'prompt-request-id-content-conflict' : 'prompt-not-persisted' }
      await armIfSupervised()
      return { ok: true, mode, delivery: 'already-present', messageId: cold.id, flushed: true, titleStatus }
    }

    const message = createUserMessage({
      content: [{ type: 'text', text: request.promptText }],
      source: { kind: 'user', rpcId: request.promptRequestId } as never,
    }) as unknown as CarrierUserMessage
    agent.followup(message)
    const flushed = await ctx.sessions.flush(agent.session)
    if (!flushed) return { ok: false, state: 'unknown', cause: 'prompt-flush-unconfirmed' }
    const cold = await coldMatchWithRetry(ctx, request.carrierId, request.promptRequestId, request.promptText, coldDelays, coldSleep)
    if (cold.kind !== 'exact') return { ok: false, state: 'unknown', cause: cold.kind === 'conflict' ? 'prompt-request-id-content-conflict' : 'prompt-not-persisted' }
    await armIfSupervised()
    return { ok: true, mode, delivery: 'sent', messageId: cold.id, flushed, titleStatus }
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
        handles.set(request.sessionId, handle)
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
      agent.followup(message)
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

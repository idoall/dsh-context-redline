/**
 * The single judge call kernel.
 *
 * The supervisor makes four kinds of judge calls: the task evaluator, the
 * progress evaluator, the milestone reviewers/adjudicator and the visual
 * witness. Each one used to carry its own copy of the same streaming loop —
 * prepareCall, configure the reasoning effort, read `BlockAssembler`, classify
 * a terminal finish, retry once, sometimes downgrade, sometimes switch route.
 * Four copies drifted: the milestone reviewer never downgraded a truncated
 * reply, the visual witness neither, and every call shared one hard 60 s wall
 * that killed a JSON reply which was still streaming.
 *
 * This module is the one implementation of that loop:
 *
 * - **Two independent timers per attempt.** `idleTimeoutMs` aborts the call as
 *   soon as the stream stops emitting chunks (reasoning and text both count),
 *   which detects a dead provider or a wedged adapter quickly;
 *   `totalTimeoutMs` bounds the whole attempt even while tokens keep flowing,
 *   so a long, healthy reply is never cut off mid-JSON by a fixed wall.
 * - **One decision table.** A definitive provider failure (`AUTH`,
 *   `UNKNOWN_MODEL`, `INVALID_REQUEST`, `CONTEXT_WINDOW_EXCEEDED`, ...) is
 *   reported after exactly one request; `MAX_TOKENS` first drops to the
 *   adapter's lowest reasoning effort on the same route; a `TIMEOUT` switches
 *   immediately when a fallback exists, otherwise downgrades (explicit effort)
 *   or retries once. This is the pre-existing `isDefinitiveFailure` /
 *   `failureAction` / `timeoutNextStep` semantics, kept intact.
 * - **Prefix-cache friendly messages.** The kernel accepts an ordered
 *   `RequestMessage[]` and never flattens it into one string, so a judge can
 *   send a byte-identical static prefix (frozen goal card), a semi-static
 *   middle (probe specs, diff stat) and a dynamic tail. Providers that cache
 *   prompt prefixes then pay for the static part once per run.
 *
 * The kernel performs no JSON parsing of its own: a caller passes a `decode`
 * callback and keeps ownership of its verdict shape (contract §4.7).
 */

import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { failureAction, isDefinitiveFailure } from './failure-policy'

/** Consecutive chunk-less milliseconds after which a stream is abandoned. */
export const JUDGE_IDLE_TIMEOUT_MS = 30_000

/** Whole-attempt ceiling; a stream that keeps emitting may use all of it. */
export const JUDGE_TOTAL_TIMEOUT_MS = 120_000

/** Attempts one route may take: the first call plus one recovery. */
export const JUDGE_MAX_ATTEMPTS = 2

/** The failure text every judge renders for a reply it could not decode. */
export const UNPARSEABLE_MESSAGE = '评估返回了不可解析的结果'

/** The failure text for a provider that ended a normal stream with no text. */
export const EMPTY_RESPONSE_MESSAGE = '模型未返回任何文本（EMPTY_RESPONSE）'

/** The failure text for a reply truncated by the provider's output ceiling. */
export const MAX_TOKENS_MESSAGE = '输出达到模型输出上限（MAX_TOKENS）'

/** One model a judge may call; the reasoning level is part of its identity. */
export interface JudgeRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** The budget problem that justified a same-route effort downgrade. */
export type JudgeDowngrade = 'MAX_TOKENS' | 'TIMEOUT'

/** One route the judge moved on from, and why. */
export interface JudgeFallback {
  readonly from: string
  readonly to: string
  readonly code: string
}

/** Token accounting for one answering attempt. */
export interface JudgeUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** The `prepareCall` configure callback shape DSH exposes. */
export type ConfigureJudgeCall = (
  controls: Record<string, unknown>,
  model: Record<string, unknown>,
) => Record<string, unknown>

/** What `prepareCall` resolves to: a resolved config and a lazy chunk stream. */
export interface JudgePrepared {
  readonly config: Record<string, unknown>
  /**
   * Declared input modalities of the resolved model. Absent means "unknown",
   * NOT "text only"; an array without `image` is authoritative and the adapter
   * would quietly replace an image with a text placeholder.
   */
  readonly inputModalities?: readonly string[]
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}

/** The mounted `llm.prepareCall` surface, kept structural for tests. */
export type PrepareJudgeCall = (
  config: Record<string, unknown>,
  signal?: AbortSignal,
  configure?: ConfigureJudgeCall,
) => Promise<JudgePrepared>

/** A route refused before any stream was opened (e.g. a text-only vision model). */
export interface JudgeVeto {
  readonly failure: string
  readonly code?: string
}

/** The per-attempt budgets; explicit values win over the legacy single knob. */
export interface JudgeBudgetOptions {
  readonly idleTimeoutMs?: number
  readonly totalTimeoutMs?: number
  /** Legacy single-budget knob: used for BOTH timers when neither is given. */
  readonly timeoutMs?: number
}

/** Resolved per-attempt budgets. */
export interface JudgeBudget {
  readonly idleTimeoutMs: number
  readonly totalTimeoutMs: number
}

/** One route's request: everything the kernel needs and nothing judge-specific. */
export interface JudgeRequest<T> extends JudgeBudgetOptions {
  readonly prepareCall: PrepareJudgeCall
  readonly route: JudgeRoute
  readonly system: string
  /** Ordered request messages; a judge keeps its static prefix first. */
  readonly messages: readonly RequestMessage[]
  /** Judge-owned JSON decoder; `null` means "unparseable, retry the route". */
  readonly decode?: (text: string) => T | null
  /** The reason line reported when `decode` refuses the reply. */
  readonly unparseableMessage?: string
  /** True when another route is configured behind this one. */
  readonly hasAlternate?: boolean
  /** A pre-dispatch veto the caller owns (visual modality check). */
  readonly inspect?: (prepared: JudgePrepared) => JudgeVeto | null
  /** The reason line used when a thrown error carries no message. */
  readonly errorMessage?: string
  /** Declared tools; every judge is read-only and passes none. */
  readonly tools?: readonly unknown[]
  /** Override the default attempt ceiling (used when a preceding tool step already burned attempt 1). */
  readonly maxAttempts?: number
}

/** What one route returned: the reply (or its decode), or the classified reason. */
export type JudgeRouteResult<T> =
  | {
    readonly ok: true
    readonly text: string
    /** Set when the caller supplied a `decode` callback. */
    readonly value?: T
    readonly usage: JudgeUsage
    readonly model: string
    readonly downgraded?: JudgeDowngrade
    readonly attempts: number
    readonly fallbacks?: readonly JudgeFallback[]
  }
  | {
    readonly ok: false
    readonly failure: string
    readonly code?: string
    readonly model: string
    readonly attempts: number
    /** Which budget expired, when `code === 'TIMEOUT'`; callers word it their way. */
    readonly timeoutMs?: number
    readonly downgraded?: JudgeDowngrade
    readonly fallbacks?: readonly JudgeFallback[]
  }

/** A whole chain's request: the same shape, plus the ordered routes to try. */
export interface JudgeChainRequest<T> extends Omit<JudgeRequest<T>, 'route' | 'hasAlternate' | 'maxAttempts'> {
  readonly routes: readonly JudgeRoute[]
  /** Attempt cap for `routes[0]` only (fallback routes still get the full ceiling). */
  readonly firstRouteMaxAttempts?: number
}

/** `provider/model (effort)` — the reasoning level is part of the identity. */
export function judgeRouteLabel(route: {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}): string {
  return route.reasoningEffort === undefined
    ? `${route.provider}/${route.model}`
    : `${route.provider}/${route.model} (${route.reasoningEffort})`
}

/** Label for a same-route retry at the lowest reasoning effort. */
export function downgradedRouteLabel(route: JudgeRoute): string {
  return `${route.provider}/${route.model} (auto-lower-effort)`
}

/**
 * Pick the lowest selectable reasoning effort advertised by the adapter.
 *
 * Reasoning tokens share `maxTokens` with the JSON reply; leaving a reasoning
 * model on its default/high effort lets thinking exhaust the budget before any
 * text block is emitted, which used to surface as "unparseable output".
 */
export function configureLowestReasoning(
  controls: Record<string, unknown>,
  modelInfo: Record<string, unknown>,
): Record<string, unknown> {
  const reasoning = modelInfo.reasoning as { readonly efforts?: readonly { readonly id?: unknown }[] } | undefined
  const lowest = reasoning?.efforts?.[0]?.id
  return typeof lowest === 'string' && lowest !== ''
    ? { ...controls, reasoningEffort: lowest }
    : { ...controls }
}

/**
 * Configure reasoning effort for a judge call: honour an explicit
 * operator-selected effort, otherwise pick the lowest selectable effort.
 */
export function configureEvaluatorReasoning(
  explicitEffort?: string,
): ConfigureJudgeCall {
  const trimmed = explicitEffort?.trim()
  if (trimmed !== undefined && trimmed !== '') {
    return controls => ({ ...controls, reasoningEffort: trimmed })
  }
  return configureLowestReasoning
}

/**
 * What a timed-out attempt should do next.
 *
 * `switch` — a fallback route is configured: the operator already named the
 * recovery, so spending a second full budget on the same route is pure waiting.
 * `downgrade` — no alternate, but an explicit effort was selected: the retry
 * drops to the adapter's lowest effort, exactly like the MAX_TOKENS path.
 * `retry` — no alternate and no explicit effort: a transient hang may recover
 * and the retry is the only lever left (the pre-existing contract).
 */
export function timeoutNextStep(
  route: Pick<JudgeRoute, 'reasoningEffort'>,
  hasAlternate: boolean,
  downgraded: JudgeDowngrade | undefined,
): 'switch' | 'downgrade' | 'retry' {
  if (hasAlternate) return 'switch'
  const explicit = route.reasoningEffort !== undefined && route.reasoningEffort.trim() !== ''
  if (explicit && downgraded === undefined) return 'downgrade'
  return 'retry'
}

/** `60000` → `60s`, `20` → `20ms`: the reason line must name the budget that ran out. */
export function judgeTimeoutLabel(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`
}

/** `调用超时（60s）` / `调用超时（60s×2）`: the attempt count is part of the fact. */
export function judgeTimeoutFailure(timeoutMs: number, attempts: number): string {
  const budget = judgeTimeoutLabel(timeoutMs)
  return attempts > 1 ? `调用超时（${budget}×${attempts}）` : `调用超时（${budget}）`
}

/** Resolve the two timers; an explicit value wins over the legacy single knob. */
export function judgeBudget(options: JudgeBudgetOptions = {}): JudgeBudget {
  const legacy = options.timeoutMs
  return {
    idleTimeoutMs: options.idleTimeoutMs ?? legacy ?? JUDGE_IDLE_TIMEOUT_MS,
    totalTimeoutMs: options.totalTimeoutMs ?? legacy ?? JUDGE_TOTAL_TIMEOUT_MS,
  }
}

/** One terminal stream failure, keeping the provider-neutral code DSH classified. */
export interface JudgeFailure {
  readonly message: string
  readonly code?: string
}

function finishFailure(finish: unknown): JudgeFailure | null {
  if (finish === null || typeof finish !== 'object') return null
  const row = finish as {
    readonly kind?: unknown
    readonly failure?: { readonly message?: unknown; readonly code?: unknown }
    readonly error?: { readonly message?: unknown; readonly code?: unknown }
  }
  if (row.kind !== 'error' && row.kind !== 'aborted') return null
  const message = typeof row.failure?.message === 'string' && row.failure.message.trim() !== ''
    ? row.failure.message.trim()
    : typeof row.error?.message === 'string' && row.error.message.trim() !== ''
      ? row.error.message.trim()
      : row.kind
  const code = typeof row.failure?.code === 'string' && row.failure.code !== ''
    ? row.failure.code
    : typeof row.error?.code === 'string' && row.error.code !== ''
      ? row.error.code
      : undefined
  return { message: message.slice(0, 200), ...(code === undefined ? {} : { code }) }
}

/** The configure callback for one attempt. */
function configureFor(route: JudgeRoute, downgraded: boolean): ConfigureJudgeCall {
  return downgraded ? configureLowestReasoning : configureEvaluatorReasoning(route.reasoningEffort)
}

/** One attempt's two timers plus the abort race, so a wedged stream cannot hang. */
interface AttemptClock {
  readonly signal: AbortSignal
  /** Restart the idle countdown; called after every received chunk. */
  armIdle(): void
  /** Await `value`, abandoning it as soon as a budget expires. */
  race<V>(value: Promise<V>): Promise<V>
  /** Which budget expired, if any. */
  expired(): 'idle' | 'total' | undefined
  /** Clear both timers; safe to call more than once. */
  dispose(): void
}

function startClock(budget: JudgeBudget): AttemptClock {
  const controller = new AbortController()
  let expired: 'idle' | 'total' | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const expire = (kind: 'idle' | 'total'): void => {
    if (expired !== undefined) return
    expired = kind
    controller.abort()
  }
  // The race is what actually bounds a stream: an adapter that ignores the
  // abort signal would otherwise keep the judge waiting forever.
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => {
      reject(new Error(expired === 'total' ? 'judge total timeout' : 'judge idle timeout'))
    }, { once: true })
  })
  // A rejection nobody awaits must never surface as an unhandled rejection.
  void aborted.catch(() => {})
  const totalTimer = setTimeout(() => { expire('total') }, budget.totalTimeoutMs)
  return {
    signal: controller.signal,
    armIdle: () => {
      if (expired !== undefined) return
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => { expire('idle') }, budget.idleTimeoutMs)
    },
    race: value => Promise.race([value, aborted]),
    expired: () => expired,
    dispose: () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      clearTimeout(totalTimer)
    },
  }
}

/**
 * Run one judge route: the single streaming loop, the single decision table.
 *
 * Never throws: every failure is returned classified, because a judge outage is
 * `insufficient`, never `pass`.
 */
export async function callJudgeRoute<T>(request: JudgeRequest<T>): Promise<JudgeRouteResult<T>> {
  const route = request.route
  const model = judgeRouteLabel(route)
  const budget = judgeBudget(request)
  const unparseable = request.unparseableMessage ?? UNPARSEABLE_MESSAGE
  let failure = unparseable
  let code: string | undefined
  let downgraded: JudgeDowngrade | undefined
  let usage: JudgeUsage = { inputTokens: 0, outputTokens: 0 }
  let attempts = 0
  let timeoutMs: number | undefined
  const maxAttempts = request.maxAttempts === undefined
    ? JUDGE_MAX_ATTEMPTS
    : Math.max(1, Math.min(JUDGE_MAX_ATTEMPTS, Math.trunc(request.maxAttempts)))
  for (let round = 0; round < maxAttempts; round += 1) {
    attempts += 1
    const clock = startClock(budget)
    let iterator: AsyncIterator<unknown> | undefined
    try {
      // Arm the idle clock before `prepareCall` so a wedged provider/auth init
      // fails at `idleTimeoutMs` instead of hanging for the full `totalTimeoutMs`.
      clock.armIdle()
      const prepared = await clock.race(request.prepareCall(
        { provider: route.provider, model: route.model, temperature: 0 },
        clock.signal,
        configureFor(route, downgraded !== undefined),
      ))
      const veto = request.inspect?.(prepared) ?? null
      if (veto !== null) {
        failure = veto.failure
        code = veto.code
        break
      }
      // The idle clock starts when the stream opens, exactly as the contract
      // describes: "no chunk for idleTimeoutMs after the stream opened".
      clock.armIdle()
      const assembler = new BlockAssembler()
      const stream = prepared.stream({
        ...prepared.config,
        signal: clock.signal,
        system: request.system,
        messages: request.messages,
        tools: request.tools ?? [],
      })
      iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const step = await clock.race(iterator.next())
        if (step.done === true) break
        // Reasoning deltas count: a model that is thinking is not stuck.
        clock.armIdle()
        assembler.push(step.value as never)
      }
      usage = {
        inputTokens: assembler.usage?.inputTokens ?? 0,
        outputTokens: assembler.usage?.outputTokens ?? 0,
      }
      if (clock.expired() !== undefined) {
        // A provider may end the stream with `aborted` after the deadline; the
        // budget that actually ran out is the fact worth reporting.
        const kind = clock.expired()
        timeoutMs = kind === 'total' ? budget.totalTimeoutMs : budget.idleTimeoutMs
        failure = judgeTimeoutFailure(timeoutMs, attempts)
        code = 'TIMEOUT'
      } else {
        const terminal = finishFailure(assembler.finish)
        if (terminal !== null) {
          code = terminal.code
          failure = terminal.code === 'EMPTY_RESPONSE' ? EMPTY_RESPONSE_MESSAGE : terminal.message
        } else if (assembler.finish.kind === 'max-tokens') {
          code = 'MAX_TOKENS'
          failure = MAX_TOKENS_MESSAGE
          // A judge configured at high/Max effort shares its output budget with
          // reasoning, so the JSON never starts. Retry THIS route once at the
          // adapter's lowest effort before declaring the judge unavailable —
          // that is a configuration problem, not a run-level failure.
          if (downgraded === undefined
            && route.reasoningEffort !== undefined && route.reasoningEffort.trim() !== '') {
            downgraded = 'MAX_TOKENS'
            continue
          }
          break
        } else {
          const text = assembler.blocks().flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
          if (text.trim() === '') {
            code = 'EMPTY_RESPONSE'
            failure = EMPTY_RESPONSE_MESSAGE
          } else {
            const decoded = request.decode === undefined ? undefined : request.decode(text)
            if (request.decode !== undefined && decoded === null) {
              code = 'UNPARSEABLE'
              failure = unparseable
            } else {
              return {
                ok: true,
                text,
                ...(decoded === undefined ? {} : { value: decoded as T }),
                usage,
                model,
                attempts,
                ...(downgraded === undefined ? {} : { downgraded }),
              }
            }
          }
        }
      }
    } catch (error) {
      // Best effort: an abandoned stream never gets to run its own cleanup,
      // and a broken iterator must not replace the real classification.
      try {
        void Promise.resolve(iterator?.return?.()).catch(() => undefined)
      } catch { /* the timeout/error classification stands */ }
      const kind = clock.expired()
      if (kind !== undefined) {
        timeoutMs = kind === 'total' ? budget.totalTimeoutMs : budget.idleTimeoutMs
        failure = judgeTimeoutFailure(timeoutMs, attempts)
        code = 'TIMEOUT'
      } else {
        const thrown = (error as { code?: unknown } | null)?.code
        code = typeof thrown === 'string' && thrown !== '' ? thrown : undefined
        const message = error instanceof Error ? error.message.trim() : ''
        failure = message !== '' ? message.slice(0, 200) : (request.errorMessage ?? '调用失败')
      }
    } finally {
      clock.dispose()
    }
    // Retrying a quota/auth/model problem on the same route cannot help.
    if (isDefinitiveFailure(code)) break
    if (code === 'TIMEOUT') {
      const next = timeoutNextStep(route, request.hasAlternate === true, downgraded)
      if (next === 'switch') break
      if (next === 'downgrade') downgraded = 'TIMEOUT'
    }
  }
  return {
    ok: false,
    failure,
    ...(code === undefined ? {} : { code }),
    model,
    attempts,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(downgraded === undefined ? {} : { downgraded }),
  }
}

/**
 * Try the configured routes in order, applying the shared switch policy.
 *
 * A route that answers wins; a downgrade on the answering route is recorded as
 * a fallback entry so the ledger shows the effort that actually judged. A
 * failed route is only replaced when `failureAction` says another route can
 * help — a quota exhausted on the same provider is reported, not hidden.
 */
export async function callJudge<T>(request: JudgeChainRequest<T>): Promise<JudgeRouteResult<T>> {
  const fallbacks: JudgeFallback[] = []
  const routes = request.routes
  let last: JudgeRouteResult<T> | undefined
  if (routes.length === 0) {
    return {
      ok: false,
      failure: request.unparseableMessage ?? UNPARSEABLE_MESSAGE,
      model: '',
      attempts: 0,
      fallbacks,
    }
  }
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index]
    const outcome = await callJudgeRoute({
      ...request,
      route,
      hasAlternate: index + 1 < routes.length,
      ...(index === 0 && request.firstRouteMaxAttempts !== undefined
        ? { maxAttempts: request.firstRouteMaxAttempts }
        : {}),
    })
    last = outcome
    if (outcome.ok) {
      if (outcome.downgraded !== undefined) {
        fallbacks.push({
          from: judgeRouteLabel(route),
          to: downgradedRouteLabel(route),
          code: outcome.downgraded,
        })
      }
      return { ...outcome, fallbacks }
    }
    if (index + 1 >= routes.length) break
    const next = routes[index + 1]
    if (failureAction(outcome.code, route.provider, next.provider) !== 'switch') break
    // `judgeRouteLabel` keeps the reasoning level: the same model at a
    // different level is a different route, and `from === to` would hide it.
    fallbacks.push({ from: judgeRouteLabel(route), to: judgeRouteLabel(next), code: outcome.code ?? 'UNKNOWN' })
  }
  const failed = last as Extract<JudgeRouteResult<T>, { ok: false }>
  return { ...failed, fallbacks }
}

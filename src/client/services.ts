/**
 * Client-side harness boundary — the API surface the surviving client modules consume
 * from the harness web half: the minimal cordis faces (locale, slots, sidebar resource),
 * the framework standard session props, the session/file opener helpers, and the
 * one record guard used at this boundary.
 *
 * The INTERFACES are type-only (the runtime services come from the user's harness);
 * `openFileVia` / `openSessionVia` are the runtime verbs the Supervisor Dock and the
 * handoff Action Card call.
 */

import type { Context } from '@deepseek-ai/cordis'


export interface LocaleService {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
  getLocale?(): { active: string }
}

export interface SlotRegistration {
  name: string
  /** List slots dispatch on id + order. */
  id?: string
  order?: number
  /** Keyed slots dispatch on the entry key. */
  key?: string
  /** optional dictionary namespace; the framework then synthesizes the `t` seat. */
  locale?: string
  label?: () => string
  /** optional business face factory; a `hooks` compartment binds selector hooks onto props. */
  inject?: (sessionId?: string) => unknown
}

export interface SlotsService {
  inject(name: string, callback: () => unknown): unknown
  register(
    registration: SlotRegistration,
    component: (props: { sessionId?: string } & Record<string, unknown>) => unknown,
  ): unknown
}

/**
 * The right Sidebar's navigation face (`ctx.sidebarRight`), as far as this
 * plugin consumes it: `openResource` claims a `dsh-resource://file/…` address
 * through the shipped preview type and reveals the column in the same step.
 * The face is optional at the boundary; the caller re-proves the verb at
 * runtime and falls back to the system opener when it is absent or refuses
 * the address.
 */
export interface SidebarResourceFace {
  openResource(address: string): void | boolean
}

/**
 * The `useChat` standard seat (the finalized chat nodes live on a per-view
 * `ChatSnapshot` whose `legacy` slice keeps the plain `ConversationNode[]`).
 * Minimally typed: the selector receives the harness snapshot (untrusted —
 * re-proved outside), and the slice it returns must be reference-stable so
 * the framework's selector-hook equality can gate re-renders.
 */
export type UseChatLike = <T>(selector: (snapshot: unknown) => T) => T

/**
 * The framework standard kit of a session-scope slot component, as far as
 * this plugin consumes it: the resolve session id and the key-addressed
 * projection reader that delivers the `redlineTimeline` value (undefined =
 * the host unit is absent or no value has arrived yet).
 */
export interface SessionStandardProps {
  sessionId?: string
  useProjection?: (key: string) => unknown
  /** The chat-view snapshot seat (see {@link UseChatLike}). */
  useChat?: UseChatLike
}

export type ClientCtx = Context & {
  locale: LocaleService
  slots: SlotsService
}

/**
 * Narrow an unknown projection value to a string-keyed record, or null when
 * it is not one. The boundary type is Record<string, unknown> on purpose:
 * every field read below must re-prove itself (the no-white-screen
 * guarantee), so no field may borrow the wire type before its check.
 * File-internal record guard shared by the RPC/opener helpers below
 * (`rpcCallOf`, `openPathVia`, `openResourceVia`, `openSessionVia`).
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || typeof value !== 'object') return null
  return value as Record<string, unknown>
}

/**
 * The connection service face, as far as this plugin consumes it: the
 * generic Connection RPC caller (the harness's unary channel transport)
 * plus the loopback fact the harness's own open affordances gate on.
 */
export interface ConnectionFace {
  /** Whether the page reaches the Host on the operator's own machine. */
  isLoopback?: boolean
  rpc?: {
    call?(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
  }
}

const OPEN_CHANNEL = '/api'
const OPEN_ENDPOINTS = ['desktopFiles/open', 'session/openWorkspacePath'] as const

/**
 * The connection's bound generic-RPC caller, or undefined when the service
 * is absent or hostile — every read is guarded, so this can never throw.
 */
export function rpcCallOf(ctx: ClientCtx): ((channel: string, endpoint: string, payload: unknown) => Promise<unknown>) | undefined {
  try {
    const rpc = asRecord((ctx.get('connection') as ConnectionFace | undefined)?.rpc)
    const fn = rpc?.call
    if (rpc !== null && typeof fn === 'function') {
      return (fn as (channel: string, endpoint: string, payload: unknown) => Promise<unknown>).bind(rpc)
    }
  } catch { /* absent or hostile connection — the caller degrades off */ }
  return undefined
}

/**
 * The system path opener over the session controller's open remote, or
 * undefined when the connection carries no RPC caller. Fire-and-forget:
 * rejections (unknown path, no desktop, offline) swallow — the affordance
 * is best-effort by nature.
 */
export function openPathVia(ctx: ClientCtx): ((path: string) => void) | undefined {
  const call = rpcCallOf(ctx)
  if (call === undefined) return undefined
  return (path: string): void => {
    // `args` is a plain object keyed by the remote's declared parameter names
    // (the gateway's wire contract — an array is rejected host-side).
    const payload = { args: { request: { path } } }
    const attempt = async (index: number): Promise<void> => {
      if (index >= OPEN_ENDPOINTS.length) return
      const endpoint = OPEN_ENDPOINTS[index]
      try {
        const result = await call(OPEN_CHANNEL, endpoint, payload)
        const r = asRecord(result)
        if (r !== null && r.ok === true) return
      } catch { /* this endpoint failed — try the older spelling */ }
      await attempt(index + 1)
    }
    void attempt(0).catch(() => { /* the open is best-effort; a failure stays silent */ })
  }
}

/**
 * The session-scoped file resource address the right Sidebar preview reads.
 *
 * Mirrors `@deepseek-ai/dsh-util-workspace-path`'s `sessionFileAddress`: the
 * path is normalized to `/`, leading `./` prefixes are dropped, and each path
 * segment is encoded while keeping `:` literal (Windows drive letters). A POSIX
 * absolute path keeps its leading empty segment, so `/Users/a.ts` produces the
 * double slash after the session id that `parseFileAddress` decodes back to an
 * absolute path.
 */
export function sessionFileAddressOf(sessionId: string, path: string): string {
  const encodeSegment = (segment: string): string => encodeURIComponent(segment).replace(/%3A/gi, ':')
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encodedPath = normalized.split('/').map(encodeSegment).join('/')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encodedPath}`
}

/**
 * Open a host-side file the best way this deployment can: prefer the right
 * Sidebar's Markdown preview when a session id and resource opener are
 * available (it works in remote browsers and keeps the file in context), and
 * fall back to the desktop opener when the preview refuses or is absent.
 * Returns undefined only when neither path can work.
 */
export function openFileVia(ctx: ClientCtx): ((path: string, sessionId?: string) => void) | undefined {
  if (rpcCallOf(ctx) === undefined && openResourceVia(ctx) === undefined) return undefined
  return (path: string, sessionId?: string): void => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const openResource = openResourceVia(ctx)
      if (openResource !== undefined) {
        try {
          if (openResource(sessionFileAddressOf(sessionId, path))) return
        } catch { /* fall through to the desktop opener */ }
      }
    }
    openPathVia(ctx)?.(path)
  }
}

/**
 * The right Sidebar's resource opener over `ctx.sidebarRight`, or undefined
 * when this harness serves no such column (every line older than 0.1.5-rc.1) or
 * the face is hostile — the caller then keeps its system-open degradation.
 * Synchronous, and it reports whether the column took the address: `openResource`
 * throws for a no-type-claims address or with no session surface mounted, and an
 * unwired preview must fall back rather than become an inert click. The face is
 * re-proved at call time (the service can land or be revoked across an HMR
 * reload), so the returned closure reads it per open.
 */
export function openResourceVia(ctx: ClientCtx): ((address: string) => boolean) | undefined {
  // The face is untrusted at the boundary, so the raw service is re-proved as a
  // record with a callable `openResource` (never trusted off the cast).
  const faceOf = (): SidebarResourceFace | undefined => {
    try {
      const face = asRecord(ctx.get('sidebarRight'))
      return face !== null && typeof face.openResource === 'function'
        ? face as unknown as SidebarResourceFace
        : undefined
    } catch {
      return undefined
    }
  }
  if (faceOf() === undefined) return undefined
  return (address: string): boolean => {
    const face = faceOf()
    if (face === undefined) return false
    try {
      return face.openResource(address) !== false
    } catch {
      // No preview type claims it, or no session surface is mounted: the caller
      // falls back instead of showing an inert affordance.
      return false
    }
  }
}

/**
 * Jump to one session — the harness's own session-selection verb (issue #90).
 * Every supported line selects through the view owner (`uiWorkspace`
 * .openSession, the sidebar row click's own verb); the sessions service's own
 * `open` is the retired spelling (still served through the 0.1.5 line, gone
 * since the 0.1.6 selection refactor) and stays as the degradation path for a
 * composition without the workspace module. Both faces are re-proved per call
 * (a service can land or be revoked across an HMR reload) and the verb is
 * invoked bound (the service instance reads its own state); a generation
 * serving neither, or a hostile face, swallows — the jump is best-effort by
 * nature.
 */
export function openSessionVia(ctx: ClientCtx, id: string): void {
  try {
    const workspace = asRecord(ctx.get('uiWorkspace'))
    const open = workspace?.openSession
    if (typeof open === 'function') {
      open.call(workspace, id)
      return
    }
    const sessions = asRecord(ctx.get('sessions'))
    const legacy = sessions?.open
    if (typeof legacy === 'function') legacy.call(sessions, id)
  } catch { /* absent or hostile face — the jump is best-effort */ }
}

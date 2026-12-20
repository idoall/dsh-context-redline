/**
 * The redline channel — OUR ONLY wiring file into the upstream host
 * (`docs/11` D3.1, `UPSTREAM.md` §3.3). Everything rides the single namespaced
 * route `REDLINE_CHANNEL_ROUTE`, discriminated by `op` (`docs/02` §5.1/§5.2):
 * adding an op never adds a route, so the "two plugins must not register the same
 * path" trap (`docs/01` F1) can only be sprung by editing the shared constant,
 * which the namespace contract watches.
 *
 * ── What lives here (M2) ────────────────────────────────────────────────────
 *   `node.read`    — one row's COMPLETE content (full text, never the 80-char
 *                    preview; `docs/01` F35). Reads go through `ctx.sessionQuery`
 *                    (`docs/01` F5: the sync event readers are banned for new code).
 *   `draft.list`   — the plugin's local edits for a session.
 *   `draft.update` — validate (empty-content / no-change) then write OUR file.
 *   `draft.drop`   — forget one row's local edit.
 *
 * ── The hard constraint ────────────────────────────────────────────────────
 * The three `draft.*` ops write ONE json file under our data directory and
 * NOTHING else: no `Session.append`, no `flush`, no projection write. The current
 * session's model keeps seeing exactly what it saw before (`docs/11` D15). The one
 * and only write point is opening a child session (M5). The `redline-ops` spec
 * proves the zero-write claim by spying on the session's write faces.
 *
 * ── Why the registration is defensive ──────────────────────────────────────
 * The route arms only while the `connection` service is composed (load order is
 * never assumed), the registration rides the injected fiber (an unloaded plugin
 * withdraws it), and a registry that rejects leaves the plugin otherwise intact.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RedlineOpHandler } from './redline-domain'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE } from '../shared/redline-errors'
import {
  REDLINE_CHANNEL_ROUTE,
  asRedlineCall,
  redlineFailure,
  type RedlineCall,
  type RedlineEnvelope,
} from '../shared/redline-route'
import { anchorPlan, anchorStart } from './redline-anchor-ops'
import {
  breatheSupervisor,
  planCarrier,
  planChild,
  readCapacity,
  readCarrierModels,
  readCarriers,
  readOrigins,
  startCarrier,
  startChild,
} from './redline-carrier-ops'
import { DIAGNOSTIC_OPS } from './redline-diagnostic-ops'
import { dropDraft, excludeDraft, listDrafts, readRow, readTurnState, updateDraft } from './redline-draft-ops'
import {
  applyMergedRun,
  cleanupMergedRun,
  guardPrepare,
  guardRollback,
  previewMergedRun,
  readGuardRepo,
  readSupervisor,
  resumeSupervisor,
  switchSupervisorModel,
} from './redline-guard-ops'
import { guardPreflightWithExam } from './preflight-exam'

export type { RedlineOpContext, RedlineOpHandler } from './redline-domain'
export { PREFLIGHT_SLOW_ROUTE_MS, PREFLIGHT_PING_TOTAL_MS } from './redline-preflight-ops'
export type { PreflightLevel, PreflightCheck, PreflightReport } from './redline-preflight-ops'

/** The host `connection` service, as far as this route consumes it. */
interface ConnectionHostFace {
  fetch?: {
    register?(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => void
  }
}

// ── the ops ─────────────────────────────────────────────────────────────────

/**
 * The op table. M2's entries; M3/M5 add theirs here and nowhere else.
 */
const OPS = new Map<string, RedlineOpHandler>([
  ['node.read', readRow],
  ['turnState', readTurnState],
  ['draft.list', listDrafts],
  ['draft.update', updateDraft],
  ['draft.drop', dropDraft],
  ['draft.exclude', excludeDraft],
  ['child.capacity', readCapacity],
  ['child.origins', readOrigins],
  ['child.plan', planChild],
  ['child.start', startChild],
  ['carrier.plan', planCarrier],
  ['carrier.start', startCarrier],
  ['carrier.list', readCarriers],
  ['carrier.models', readCarrierModels],
  ['anchor.plan', anchorPlan],
  ['anchor.start', anchorStart],
  ['guard.repo', readGuardRepo],
  ['guard.prepare', guardPrepare],
  ['guard.preflight', guardPreflightWithExam],
  ['guard.merge.preview', previewMergedRun],
  ['guard.merge.apply', applyMergedRun],
  ['guard.cleanup', cleanupMergedRun],
  ['guard.supervisor', readSupervisor],
  ['guard.continue', resumeSupervisor],
  ['guard.switch', switchSupervisorModel],
  ['guard.breathe', breatheSupervisor],
  ['guard.rollback', guardRollback],
])

/**
 * 体检的三个 op（`docs/20` C07/C10）：只读 `diagnostic.read` + 本地写
 * `diagnostic.decide` / `diagnostic.clear`。表由 `redline-diagnostic-ops.ts` 拥有，
 * 这里只接线 —— **不新增 route、不新增模型工具**（`docs/19` §2）。
 */
for (const [op, handler] of DIAGNOSTIC_OPS) OPS.set(op, handler)

/** One JSON reply on the channel. `no-store` matches every other plugin route. */
function reply(envelope: RedlineEnvelope<unknown>): Response {
  return Response.json(envelope, { headers: { 'cache-control': 'no-store' } })
}

/** Route one already-parsed call through the op table. */
async function dispatch(ctx: Context, call: RedlineCall): Promise<RedlineEnvelope<unknown>> {
  const handler = OPS.get(call.op)
  if (handler === undefined) {
    return redlineFailure(REDLINE_ERROR.unknownOp, `${REDLINE_ERROR_MESSAGE[REDLINE_ERROR.unknownOp]}: ${call.op}`)
  }
  try {
    return await handler({ ctx, call })
  } catch (error) {
    return redlineFailure(
      REDLINE_ERROR.internal,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Arm the channel while the `connection` service is composed. The registration's
 * own disposer rides the injected fiber.
 *
 * @param ctx - the host context the plugin was applied to.
 */
export function watchRedlineChannel(ctx: Context): void {
  ctx.inject(['connection'], (c) => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    // Bind at extraction: an unbound hand-off loses `this` on the real face.
    const register = typeof connection?.fetch?.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (register === undefined) return

    const fetch = async (request: Request): Promise<Response> => {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, 'body is not JSON'))
      }
      const call = asRedlineCall(body)
      if (call === null) {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, REDLINE_ERROR_MESSAGE[REDLINE_ERROR.badRequest]))
      }
      return reply(await dispatch(c, call))
    }

    c.effect(() => register({
      path: REDLINE_CHANNEL_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch,
    }), 'dsh-context-redline: redline channel route')
  })
}

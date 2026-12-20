/**
 * C07/C10 — the three diagnostic channel ops (`docs/19` §6.3, `docs/20` C07/C10).
 *
 * Registered by the Lead in `src/host/redline-channel.ts`'s OPS table (this module
 * deliberately does not import that file — that would be a runtime cycle). Each
 * handler is a plain async function over `{ctx, call}`, matching `RedlineOpHandler`.
 *
 * ── What the host must re-prove, every single call ──────────────────────────
 * The client is a display layer; nothing it sends is trusted.
 *
 *   · the target session is live and its turn is closed (existing write gate);
 *   · the echoed `reportRevision` still describes the PRESENT surface + drafts
 *     (a fresh capture recomputes it — any source/draft/rules move refuses);
 *   · the finding id exists in THIS report, and the requested action is one that
 *     finding offers (a forged pair is `invalid-target`);
 *   · for a per-row target, the FULL sourceKey parses, belongs to this session,
 *     and is named by that very finding (no foreign, no invented identity);
 *   · an INCOMPLETE report refuses a new `trim` (`diagnostic-incomplete`) while
 *     still allowing `keep` / `dismiss` / `clear` — "we could not check everything"
 *     must not silently become "the user accepted a trim";
 *   · `expectedDecisionRevision` is compared INSIDE the store's per-session
 *     mutation, so two clients cannot interleave.
 *
 * `diagnostic.read` is strictly side-effect free: it observes, reads our decision
 * file, and answers. No mkdir, no write, no session/agent/llm/compaction call.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  applyDiagnosticDecision,
  clearDiagnosticDecisions,
  diagnosticSourceKeyOf,
  emptyDiagnosticDecisions,
  isDiagnosticDecisionStale,
  parseDiagnosticSourceKey,
  type DiagnosticDecideAction,
  type DiagnosticDecisionFile,
  type DiagnosticDecisionScope,
  type DiagnosticDecisionState,
  type DiagnosticFinding,
  type DiagnosticMutationValue,
  type DiagnosticReadValue,
  type DiagnosticReport,
} from '../shared/redline-diagnostics'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE, isRedlineErrorCode } from '../shared/redline-errors'
import { redlineFailure, redlineOk, type RedlineCall, type RedlineEnvelope } from '../shared/redline-route'
import { runDiagnostic, runDiagnosticWithOverrides } from './redline-diagnostics'
import { DiagnosticStoreError, createRedlineDiagnosticStore, type RedlineDiagnosticStore } from './redline-diagnostic-store'

/** One op call, matching `RedlineOpHandler`'s input without importing that module. */
export interface DiagnosticOpInput {
  readonly ctx: Context
  readonly call: RedlineCall
}

export type DiagnosticOpHandler = (input: DiagnosticOpInput) => Promise<RedlineEnvelope<unknown>>

// ── small helpers ───────────────────────────────────────────────────────────

function fail(code: string, message?: string): RedlineEnvelope<never> {
  return redlineFailure(code, message ?? (isRedlineErrorCode(code) ? REDLINE_ERROR_MESSAGE[code] : code))
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function revisionArg(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

const DECIDE_ACTIONS: readonly DiagnosticDecideAction[] = ['trim', 'keep', 'dismiss', 'clear']

function decideActionOf(value: unknown): DiagnosticDecideAction | null {
  return typeof value === 'string' && (DECIDE_ACTIONS as readonly string[]).includes(value)
    ? value as DiagnosticDecideAction
    : null
}

/** Our store error codes → the channel's stable codes (`docs/19` §6.3). */
function storeFailure(error: unknown): RedlineEnvelope<never> {
  if (error instanceof DiagnosticStoreError) {
    if (error.code === 'corrupt' || error.code === 'schema' || error.code === 'rules' || error.code === 'identity') {
      return fail(REDLINE_ERROR.diagnosticCorrupt, error.message)
    }
    return fail(REDLINE_ERROR.diagnosticUnavailable, error.message)
  }
  return fail(REDLINE_ERROR.diagnosticUnavailable, error instanceof Error ? error.message : String(error))
}

function openStore(ctx: Context): RedlineEnvelope<RedlineDiagnosticStore> {
  try {
    return redlineOk(createRedlineDiagnosticStore(ctx))
  } catch (error) {
    return storeFailure(error)
  }
}

function scopeOf(report: DiagnosticReport): DiagnosticDecisionScope {
  return {
    rulesVersion: report.rulesVersion,
    reportRevision: report.reportRevision,
    surfaceFingerprint: report.surfaceFingerprint,
    draftRevision: report.draftRevision,
  }
}

/**
 * The wire state of a decision file.
 *
 * `stale` is only meaningful when there IS a decision to be stale: an empty file
 * (including "this session has never decided anything") is never "stale", or the
 * panel would show a scary badge on a session nobody has touched.
 */
function decisionStateOf(file: DiagnosticDecisionFile, scope: DiagnosticDecisionScope): DiagnosticDecisionState {
  const counts = { trim: 0, keep: 0, dismiss: 0 }
  for (const entry of file.entries) counts[entry.action] += 1
  return {
    revision: file.revision,
    stale: file.entries.length > 0 && isDiagnosticDecisionStale(file, scope),
    entries: file.entries.map(entry => ({ ...entry })),
    counts,
  }
}

/**
 * The base a mutation writes onto: the current file, or — when the current file
 * describes a report that no longer exists — an empty file at the PRESENT scope
 * that keeps the revision sequence monotonic.
 *
 * This is `docs/19` §6.2 "不自动迁移到新报告": old trims never silently apply to
 * a new surface. The revision is preserved so the store's "advance exactly once"
 * check and the CAS contract still hold.
 */
function refreshedBase(
  current: DiagnosticDecisionFile,
  sessionId: string,
  scope: DiagnosticDecisionScope,
): DiagnosticDecisionFile {
  if (!isDiagnosticDecisionStale(current, scope)) return current
  return { ...emptyDiagnosticDecisions(sessionId, scope), revision: current.revision }
}

/** Thrown inside a store mutation to surface a CAS conflict without a partial write. */
class DecisionConflictError extends Error {
  constructor() {
    super('another diagnostic decision landed first')
    this.name = 'DecisionConflictError'
  }
}

interface ResolvedTarget {
  readonly key: string
  readonly finding: DiagnosticFinding
}

/**
 * Re-prove a submitted target against THIS report.
 *
 * @returns the decision key, or a ready-made refusal envelope.
 */
function resolveTarget(
  call: RedlineCall,
  report: DiagnosticReport,
  sessionId: string,
  action: DiagnosticDecideAction,
): ResolvedTarget | RedlineEnvelope<never> {
  const findingId = nonEmptyString(call.findingId)
  if (findingId === null) return fail(REDLINE_ERROR.invalidTarget, 'a decision needs a finding id')
  const finding = report.findings.find(candidate => candidate.id === findingId)
  if (finding === undefined) return fail(REDLINE_ERROR.invalidTarget, `finding ${findingId} is not in this report`)

  if (action === 'dismiss') {
    // A finding-level decision: it hides one finding and can never reach delivery.
    if (!finding.actions.includes('dismiss')) {
      return fail(REDLINE_ERROR.invalidTarget, `finding ${findingId} does not offer dismiss`)
    }
    return { key: `finding:${finding.id}`, finding }
  }

  if (action === 'clear') {
    // Undo one decision: a per-row key when one was submitted, else the finding key.
    if (call.sourceKey === undefined || call.sourceKey === null) {
      if (!finding.actions.includes('dismiss')) {
        return fail(REDLINE_ERROR.invalidTarget, `finding ${findingId} does not offer a finding-level decision`)
      }
      return { key: `finding:${finding.id}`, finding }
    }
    return resolveSourceKeyTarget(call.sourceKey, finding, sessionId)
  }

  // trim | keep: a per-row decision over a full source identity.
  if (!finding.actions.includes(action)) {
    return fail(REDLINE_ERROR.invalidTarget, `finding ${findingId} does not offer ${action}`)
  }
  if (call.sourceKey === undefined || call.sourceKey === null) {
    return fail(REDLINE_ERROR.invalidTarget, `${action} needs a full sourceKey`)
  }
  const resolved = resolveSourceKeyTarget(call.sourceKey, finding, sessionId)
  if ('ok' in resolved) return resolved
  if (!finding.sourceKeys.includes(resolved.key)) {
    return fail(REDLINE_ERROR.invalidTarget, `${resolved.key} is not named by finding ${findingId}`)
  }
  return resolved
}

function resolveSourceKeyTarget(
  raw: unknown,
  finding: DiagnosticFinding,
  sessionId: string,
): ResolvedTarget | RedlineEnvelope<never> {
  const parsed = parseDiagnosticSourceKey(raw)
  if (!parsed.ok) return fail(REDLINE_ERROR.invalidTarget, parsed.message)
  if (parsed.value.sourceSessionId !== sessionId) {
    return fail(REDLINE_ERROR.invalidTarget, 'the source key belongs to another session')
  }
  return { key: diagnosticSourceKeyOf(parsed.value), finding }
}

/** Run one guarded mutation, mapping CAS conflicts and store refusals to envelopes. */
async function mutateDecisions(
  store: RedlineDiagnosticStore,
  sessionId: string,
  updater: (current: DiagnosticDecisionFile) => DiagnosticDecisionFile,
  onChanged: (changed: boolean) => void,
): Promise<{ readonly file: DiagnosticDecisionFile } | RedlineEnvelope<never>> {
  try {
    const file = await store.mutate(sessionId, (current) => {
      const next = updater(current)
      onChanged(next !== current)
      return next
    })
    return { file }
  } catch (error) {
    if (error instanceof DecisionConflictError) return fail(REDLINE_ERROR.diagnosticConflict, error.message)
    return storeFailure(error)
  }
}

// ── diagnostic.read ─────────────────────────────────────────────────────────

export const diagnosticRead: DiagnosticOpHandler = async ({ ctx, call }) => {
  const sessionId = nonEmptyString(call.sessionId)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const captured = await runDiagnosticWithOverrides(ctx, sessionId)
  if (!captured.ok) return captured
  const report = captured.value.report
  const store = openStore(ctx)
  if (!store.ok) return store
  let file: DiagnosticDecisionFile
  try {
    file = await store.value.read(sessionId)
  } catch (error) {
    return storeFailure(error)
  }
  const value: DiagnosticReadValue = {
    report,
    decisions: decisionStateOf(file, scopeOf(report)),
    overriddenKeys: captured.value.overriddenKeys,
    ...(captured.value.turnOpen === undefined ? {} : { turnOpen: captured.value.turnOpen }),
  }
  return redlineOk(value)
}

// ── diagnostic.decide ───────────────────────────────────────────────────────

export const diagnosticDecide: DiagnosticOpHandler = async ({ ctx, call }) => {
  const sessionId = nonEmptyString(call.sessionId)
  const expectedRevision = revisionArg(call.expectedDecisionRevision)
  const reviewedReportRevision = nonEmptyString(call.reportRevision)
  const action = decideActionOf(call.action)
  const findingId = nonEmptyString(call.findingId)
  if (sessionId === null || expectedRevision === null || reviewedReportRevision === null || action === null || findingId === null) {
    return fail(REDLINE_ERROR.badRequest)
  }

  const report = await runDiagnostic(ctx, sessionId)
  if (!report.ok) return report
  const current = report.value
  if (!current.live) return fail(REDLINE_ERROR.notLive)
  // 边界读不出来 = 现有草稿门禁的 `!known` ⟹ 与它一样按 not-live 拒绝（`docs/19` §6.3）。
  if (current.turnKnown === false) return fail(REDLINE_ERROR.notLive)
  if (current.turnOpen) return fail(REDLINE_ERROR.turnOpen)
  if (current.reportRevision !== reviewedReportRevision) {
    return fail(REDLINE_ERROR.diagnosticChanged, 'the reviewed report no longer describes the present surface and drafts')
  }
  if (action === 'trim' && (current.incomplete || !current.coverage.complete)) {
    return fail(REDLINE_ERROR.diagnosticIncomplete)
  }

  const target = resolveTarget(call, current, sessionId, action)
  if (!('key' in target)) return target

  const store = openStore(ctx)
  if (!store.ok) return store
  const scope = scopeOf(current)
  const decidedAt = new Date().toISOString()
  const reason = `${target.finding.ruleId}:${target.finding.kind}`

  let changed = false
  const outcome = await mutateDecisions(store.value, sessionId, (file) => {
    if (file.revision !== expectedRevision) throw new DecisionConflictError()
    const base = refreshedBase(file, sessionId, scope)
    const next = applyDiagnosticDecision(base, {
      key: target.key,
      action,
      findingId: target.finding.id,
      ruleId: target.finding.ruleId,
      reason,
      decidedAt,
    })
    if (next === base) {
      // Nothing changed for this key. If the scope itself had to be refreshed, the
      // file still moves forward (old decisions dropped, revision +1).
      if (base === file) return file
      return { ...base, revision: file.revision + 1 }
    }
    return next
  }, (value) => { changed = value })
  if ('ok' in outcome) return outcome

  const value: DiagnosticMutationValue = {
    decisions: decisionStateOf(outcome.file, scope),
    changed,
  }
  return redlineOk(value)
}

// ── diagnostic.clear ────────────────────────────────────────────────────────

export const diagnosticClear: DiagnosticOpHandler = async ({ ctx, call }) => {
  const sessionId = nonEmptyString(call.sessionId)
  const expectedRevision = revisionArg(call.expectedDecisionRevision)
  if (sessionId === null || expectedRevision === null) return fail(REDLINE_ERROR.badRequest)

  const report = await runDiagnostic(ctx, sessionId)
  if (!report.ok) return report
  const current = report.value
  if (!current.live) return fail(REDLINE_ERROR.notLive)
  // 边界读不出来 = 现有草稿门禁的 `!known` ⟹ 与它一样按 not-live 拒绝（`docs/19` §6.3）。
  if (!current.turnKnown) return fail(REDLINE_ERROR.notLive)
  if (current.turnOpen) return fail(REDLINE_ERROR.turnOpen)

  const store = openStore(ctx)
  if (!store.ok) return store
  const scope = scopeOf(current)

  let changed = false
  const outcome = await mutateDecisions(store.value, sessionId, (file) => {
    if (file.revision !== expectedRevision) throw new DecisionConflictError()
    if (file.entries.length === 0) return file
    const base = refreshedBase(file, sessionId, scope)
    const cleared = clearDiagnosticDecisions(base, scope)
    return cleared === base ? { ...base, revision: file.revision + 1 } : cleared
  }, (value) => { changed = value })
  if ('ok' in outcome) return outcome

  const value: DiagnosticMutationValue = {
    decisions: decisionStateOf(outcome.file, scope),
    changed,
  }
  return redlineOk(value)
}

/** The op table this module hands to `redline-channel.ts` (the Lead registers it). */
export const DIAGNOSTIC_OPS: ReadonlyMap<string, DiagnosticOpHandler> = new Map([
  ['diagnostic.read', diagnosticRead],
  ['diagnostic.decide', diagnosticDecide],
  ['diagnostic.clear', diagnosticClear],
])

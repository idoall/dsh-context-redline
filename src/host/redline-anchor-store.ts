/**
 * L1 rule-card persistence (`docs/21` §4.2.1).
 *
 * An anchored conversation keeps its frozen card (goal / acceptance / discipline) in
 * the PLUGIN data directory — `<dshHome>/dsh-context-redline/anchors/<safeSessionId>.json` —
 * never in the user's repository. That is the whole point of L1: a cold start must be
 * able to re-declare the same card without leaving a single file under `cwd`.
 *
 * Three invariants drive this module:
 *
 *   1. **A damaged file is not an empty table.** `read()` answers `null` only for a
 *      genuinely missing file; unparsable JSON, a foreign session id, a foreign schema
 *      version and an invalid field all produce a structured error. `write()` refuses to
 *      replace such a file, so corruption can never be silently laundered into a card.
 *   2. **One card per session, written atomically.** Temp file + rename inside the anchors
 *      directory, serialized per session (shared across store instances, because route and
 *      cold-start recovery construct their own stores). A concurrent write whose
 *      `updatedAt` is older than the stored one loses and reports `persisted: false`; the
 *      file therefore always holds the newest complete card, never a half-written one.
 *   3. **The session id is a validated filename, not a path.** `../x`, `/abs`, `''`, `..`,
 *      separators, control characters and overlong ids are rejected outright. Nothing is
 *      ever created outside the anchors directory.
 *
 * `SerialLock` is re-implemented here on purpose: importing `goal-supervisor/store.ts`
 * would drag the whole guard ledger (git, rendering, probes) into every consumer of the
 * L1 anchor path.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { ANCHOR_FIELD_LIMIT } from '../shared/redline-anchor'
import { carrierContentFingerprint } from '../shared/redline-carrier'
import { REDLINE_DATA_DIR_NAME } from '../shared/redline-paths'

/** The `schemaVersion` of an anchors file; bumped only when the shape changes. */
export const ANCHOR_STORE_VERSION = 1

/** The only guard tier an L1 rule card may carry. */
export const ANCHOR_GUARD_TIER = 'side-eval'

/** Sub-directory under the plugin data directory. */
export const ANCHOR_DIR_NAME = 'anchors'

/**
 * Durable sibling record of cards that could not be written.
 *
 * A card write happens AFTER the session exists, so the session must survive the
 * failure — but silently losing the rule card is exactly the "restart forgets my
 * rules" bug this store exists to kill. One JSON line per failure keeps the
 * reason visible (session, store error code, message) without pretending the
 * card was stored.
 */
export const ANCHOR_FAILURE_LOG = 'anchor-failures.jsonl'

/** One model route (executor fallback / side-eval judge). */
export interface AnchorModelRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/**
 * Side-Eval settings frozen with the card (defaults mirror `docs/21` §4.3).
 *
 * Numbers are milliseconds for the timeouts and the nudge cooldown. `evaluator`
 * absent means “follow the session's model”; `evaluatorFallback` absent means “no
 * route switch for the bypass judge”.
 */
export interface AnchorSideEvalConfig {
  readonly enabled: boolean
  readonly everySteps: number
  readonly cooldownMs: number
  readonly idleTimeoutMs: number
  readonly totalTimeoutMs: number
  readonly evaluator?: AnchorModelRoute
  readonly evaluatorFallback?: AnchorModelRoute
}

export const DEFAULT_ANCHOR_SIDE_EVAL: AnchorSideEvalConfig = Object.freeze({
  enabled: true,
  everySteps: 24,
  cooldownMs: 45_000,
  idleTimeoutMs: 20_000,
  totalTimeoutMs: 45_000,
})

/**
 * The durable L1 card. `goalHash` covers exactly the three frozen fields, so a
 * hand-edited goal cannot ride in under an unchanged hash.
 */
export interface AnchorRecord {
  readonly version: typeof ANCHOR_STORE_VERSION
  readonly sessionId: string
  readonly guardTier: typeof ANCHOR_GUARD_TIER
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly goalHash: string
  readonly cwd: string
  /** The DSH worktree branch this anchored conversation runs in (optional). */
  readonly worktreeBranch?: string
  /** The repository root of that worktree; an absolute path (optional). */
  readonly repositoryRoot?: string
  readonly sideEvalConfig: AnchorSideEvalConfig
  readonly executorFallback?: AnchorModelRoute
  /**
   * The route the executor was auto-switched to (docs/21 §4.5).
   *
   * Persisted so a restart resumes on the route the run actually ran on instead
   * of routing the very next failure through the same broken primary again.
   */
  readonly activeExecutor?: AnchorModelRoute
  readonly createdAt: number
  readonly updatedAt: number
}

export interface AnchorRecordInput {
  readonly sessionId: string
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly cwd: string
  readonly worktreeBranch?: string
  readonly repositoryRoot?: string
  readonly sideEvalConfig?: AnchorSideEvalConfig
  readonly executorFallback?: AnchorModelRoute
  readonly activeExecutor?: AnchorModelRoute
  /** Epoch milliseconds; omitted = now. Kept injectable so tests are deterministic. */
  readonly now?: number
}

export type AnchorStoreErrorCode = 'unsafe-session-id' | 'corrupt' | 'schema' | 'identity' | 'io' | 'unavailable'

export class AnchorStoreError extends Error {
  constructor(readonly code: AnchorStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AnchorStoreError'
  }
}

export interface AnchorStoreContext {
  get(name: string): unknown
}

export interface AnchorWriteResult {
  readonly anchor: AnchorRecord
  /** false when a newer card was already stored and this write was dropped. */
  readonly persisted: boolean
}

export interface RedlineAnchorStore {
  /** Absolute `<dshHome>/dsh-context-redline/anchors`. */
  readonly directory: string
  read(sessionId: string): Promise<AnchorRecord | null>
  write(record: AnchorRecord): Promise<AnchorWriteResult>
}

const MAX_SESSION_ID_LENGTH = 120
const MAX_IDENTIFIER_LENGTH = 200
const MAX_EVERY_STEPS = 100
const MAX_COOLDOWN_MS = 600_000
const MAX_TIMEOUT_MS = 1_800_000
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

const RECORD_FIELDS: ReadonlySet<string> = new Set([
  'version', 'sessionId', 'guardTier', 'goal', 'acceptance', 'discipline',
  'goalHash', 'cwd', 'worktreeBranch', 'repositoryRoot',
  'sideEvalConfig', 'executorFallback', 'activeExecutor', 'createdAt', 'updatedAt',
])
const SIDE_EVAL_FIELDS: ReadonlySet<string> = new Set([
  'enabled', 'everySteps', 'cooldownMs', 'idleTimeoutMs', 'totalTimeoutMs',
  'evaluator', 'evaluatorFallback',
])
const ROUTE_FIELDS: ReadonlySet<string> = new Set(['provider', 'model', 'reasoningEffort'])

function schemaError(message: string): AnchorStoreError {
  return new AnchorStoreError('schema', message)
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return '[array]'
  return '[unserializable]'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT'
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw schemaError('unknown field "' + key + '" in anchor ' + where)
  }
}

function integerIn(value: unknown, min: number, max: number, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw schemaError('anchor ' + where + ' must be an integer in [' + String(min) + ', ' + String(max) + ']')
  }
  return value
}

function identifierOf(value: unknown, where: string): string {
  if (typeof value !== 'string') throw schemaError('anchor ' + where + ' must be a string')
  if (value === '' || value !== value.trim()) throw schemaError('anchor ' + where + ' must be a non-empty trimmed string')
  if (Array.from(value).length > MAX_IDENTIFIER_LENGTH) throw schemaError('anchor ' + where + ' is too long')
  if (CONTROL_CHARACTERS.test(value)) throw schemaError('anchor ' + where + ' contains a control character')
  return value
}

function anchorFieldOf(value: unknown, name: string): string {
  if (typeof value !== 'string') throw schemaError('anchor ' + name + ' must be a string')
  const trimmed = value.trim()
  if (trimmed === '') throw schemaError('anchor ' + name + ' must not be empty')
  if (trimmed.length > ANCHOR_FIELD_LIMIT) throw schemaError('anchor ' + name + ' exceeds ' + String(ANCHOR_FIELD_LIMIT) + ' characters')
  if (trimmed !== value) throw schemaError('anchor ' + name + ' must be trimmed')
  return trimmed
}

function trimmedFieldOf(value: unknown, name: string): string {
  if (typeof value !== 'string') throw schemaError('anchor ' + name + ' must be a string')
  return anchorFieldOf(value.trim(), name)
}

function cwdOf(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw schemaError('anchor cwd must be a non-empty absolute path')
  if (value !== value.trim()) throw schemaError('anchor cwd must be trimmed')
  if (!isAbsolute(value)) throw schemaError('anchor cwd must be an absolute path')
  return value
}

/**
 * A DSH worktree branch recorded on an L1 card.
 *
 * It is a ref name, not a path: an absolute value or a control character is a
 * corrupted card, not something to sanitize.
 */
function worktreeBranchOf(value: unknown): string {
  const branch = identifierOf(value, 'worktreeBranch')
  if (isAbsolute(branch)) throw schemaError('anchor worktreeBranch must not be an absolute path')
  return branch
}

/** The repository root of a worktree card; unlike a branch, it must be absolute. */
function repositoryRootOf(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw schemaError('anchor repositoryRoot must be a non-empty absolute path')
  if (value !== value.trim()) throw schemaError('anchor repositoryRoot must be trimmed')
  if (!isAbsolute(value)) throw schemaError('anchor repositoryRoot must be an absolute path')
  return value
}

function timestampOf(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw schemaError('anchor ' + name + ' must be a non-negative integer timestamp')
  }
  return value
}

function routeOf(value: unknown, where: string): AnchorModelRoute {
  if (!isRecord(value)) throw schemaError('anchor ' + where + ' must be an object')
  rejectUnknownFields(value, ROUTE_FIELDS, where)
  const provider = identifierOf(value.provider, where + '.provider')
  const model = identifierOf(value.model, where + '.model')
  const reasoningEffort = value.reasoningEffort === undefined
    ? undefined
    : identifierOf(value.reasoningEffort, where + '.reasoningEffort')
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function sideEvalConfigOf(value: unknown): AnchorSideEvalConfig {
  if (!isRecord(value)) throw schemaError('anchor sideEvalConfig must be an object')
  rejectUnknownFields(value, SIDE_EVAL_FIELDS, 'sideEvalConfig')
  if (typeof value.enabled !== 'boolean') throw schemaError('anchor sideEvalConfig.enabled must be a boolean')
  const everySteps = integerIn(value.everySteps, 1, MAX_EVERY_STEPS, 'sideEvalConfig.everySteps')
  const cooldownMs = integerIn(value.cooldownMs, 0, MAX_COOLDOWN_MS, 'sideEvalConfig.cooldownMs')
  const idleTimeoutMs = integerIn(value.idleTimeoutMs, 1, MAX_TIMEOUT_MS, 'sideEvalConfig.idleTimeoutMs')
  const totalTimeoutMs = integerIn(value.totalTimeoutMs, 1, MAX_TIMEOUT_MS, 'sideEvalConfig.totalTimeoutMs')
  if (idleTimeoutMs > totalTimeoutMs) throw schemaError('anchor sideEvalConfig.idleTimeoutMs must not exceed totalTimeoutMs')
  const evaluator = value.evaluator === undefined ? undefined : routeOf(value.evaluator, 'sideEvalConfig.evaluator')
  const evaluatorFallback = value.evaluatorFallback === undefined
    ? undefined
    : routeOf(value.evaluatorFallback, 'sideEvalConfig.evaluatorFallback')
  return {
    enabled: value.enabled,
    everySteps,
    cooldownMs,
    idleTimeoutMs,
    totalTimeoutMs,
    ...(evaluator === undefined ? {} : { evaluator }),
    ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
  }
}

/**
 * One session id → one safe filename component.
 *
 * Rejection (not sanitization) is deliberate: a mangled id would silently point at a
 * different session's card, while a rejection is visible and actionable.
 */
function unsafeSessionId(reason: string): never {
  throw new AnchorStoreError('unsafe-session-id', 'unsafe anchor session id: ' + reason)
}

export function safeAnchorSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string') unsafeSessionId('not a string')
  if (sessionId === '') unsafeSessionId('empty')
  if (sessionId !== sessionId.trim()) unsafeSessionId('surrounding whitespace')
  if (sessionId === '.' || sessionId === '..') unsafeSessionId('relative segment')
  if (sessionId.includes('/') || sessionId.includes('\\')) unsafeSessionId('path separator')
  if (CONTROL_CHARACTERS.test(sessionId)) unsafeSessionId('control character')
  if (isAbsolute(sessionId)) unsafeSessionId('absolute path')
  if (/^[A-Za-z]:/.test(sessionId)) unsafeSessionId('drive prefix')
  if (Array.from(sessionId).length > MAX_SESSION_ID_LENGTH) unsafeSessionId('too long')
  return sessionId
}

/** Canonical hash over the three frozen fields (trimmed, fixed key order). */
export function anchorGoalHash(card: { readonly goal: string; readonly acceptance: string; readonly discipline: string }): string {
  return carrierContentFingerprint(JSON.stringify({
    goal: card.goal.trim(),
    acceptance: card.acceptance.trim(),
    discipline: card.discipline.trim(),
  }))
}

/**
 * Build a durable card from confirmed text.
 *
 * Fields are trimmed here because the frozen-card renderer (`frozenCardText`) and
 * `composeAnchor` both speak trimmed text; storing untrimmed text would make the
 * restored card differ from the one the user confirmed by invisible whitespace.
 */
export function buildAnchorRecord(input: AnchorRecordInput): AnchorRecord {
  const goal = trimmedFieldOf(input.goal, 'goal')
  const acceptance = trimmedFieldOf(input.acceptance, 'acceptance')
  const discipline = trimmedFieldOf(input.discipline, 'discipline')
  const cwd = cwdOf(input.cwd)
  const worktreeBranch = input.worktreeBranch === undefined ? undefined : worktreeBranchOf(input.worktreeBranch)
  const repositoryRoot = input.repositoryRoot === undefined ? undefined : repositoryRootOf(input.repositoryRoot)
  const now = timestampOf(input.now ?? Date.now(), 'updatedAt')
  const sideEvalConfig = input.sideEvalConfig === undefined
    ? DEFAULT_ANCHOR_SIDE_EVAL
    : sideEvalConfigOf(input.sideEvalConfig)
  const executorFallback = input.executorFallback === undefined
    ? undefined
    : routeOf(input.executorFallback, 'executorFallback')
  const activeExecutor = input.activeExecutor === undefined
    ? undefined
    : routeOf(input.activeExecutor, 'activeExecutor')
  return {
    version: ANCHOR_STORE_VERSION,
    sessionId: input.sessionId,
    guardTier: ANCHOR_GUARD_TIER,
    goal,
    acceptance,
    discipline,
    goalHash: anchorGoalHash({ goal, acceptance, discipline }),
    cwd,
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
    ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
    sideEvalConfig,
    ...(executorFallback === undefined ? {} : { executorFallback }),
    ...(activeExecutor === undefined ? {} : { activeExecutor }),
    createdAt: now,
    updatedAt: now,
  }
}

function normalizeRecord(value: unknown, expectedSessionId: string | null): AnchorRecord {
  if (!isRecord(value)) throw schemaError('anchor record must be an object')
  rejectUnknownFields(value, RECORD_FIELDS, 'record')
  if (value.version !== ANCHOR_STORE_VERSION) {
    throw schemaError('unsupported anchor schema version ' + describe(value.version))
  }
  if (typeof value.sessionId !== 'string') throw schemaError('anchor sessionId must be a string')
  const sessionId = safeAnchorSessionId(value.sessionId)
  if (expectedSessionId !== null && sessionId !== expectedSessionId) {
    throw new AnchorStoreError('identity', 'anchor file belongs to ' + sessionId + ' (expected ' + expectedSessionId + ')')
  }
  if (value.guardTier !== ANCHOR_GUARD_TIER) {
    throw schemaError('anchor guardTier must be side-eval (L1), got ' + describe(value.guardTier))
  }
  const goal = anchorFieldOf(value.goal, 'goal')
  const acceptance = anchorFieldOf(value.acceptance, 'acceptance')
  const discipline = anchorFieldOf(value.discipline, 'discipline')
  if (typeof value.goalHash !== 'string' || value.goalHash === '') {
    throw schemaError('anchor goalHash must be a non-empty string')
  }
  if (value.goalHash !== anchorGoalHash({ goal, acceptance, discipline })) {
    throw new AnchorStoreError('identity', 'anchor goalHash does not match the frozen card')
  }
  const cwd = cwdOf(value.cwd)
  const worktreeBranch = value.worktreeBranch === undefined ? undefined : worktreeBranchOf(value.worktreeBranch)
  const repositoryRoot = value.repositoryRoot === undefined ? undefined : repositoryRootOf(value.repositoryRoot)
  const sideEvalConfig = sideEvalConfigOf(value.sideEvalConfig)
  const executorFallback = value.executorFallback === undefined
    ? undefined
    : routeOf(value.executorFallback, 'executorFallback')
  const activeExecutor = value.activeExecutor === undefined
    ? undefined
    : routeOf(value.activeExecutor, 'activeExecutor')
  const createdAt = timestampOf(value.createdAt, 'createdAt')
  const updatedAt = timestampOf(value.updatedAt, 'updatedAt')
  return {
    version: ANCHOR_STORE_VERSION,
    sessionId,
    guardTier: ANCHOR_GUARD_TIER,
    goal,
    acceptance,
    discipline,
    goalHash: value.goalHash,
    cwd,
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
    ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
    sideEvalConfig,
    ...(executorFallback === undefined ? {} : { executorFallback }),
    ...(activeExecutor === undefined ? {} : { activeExecutor }),
    createdAt,
    updatedAt,
  }
}

function parseAnchor(raw: string, expectedSessionId: string): AnchorRecord {
  if (raw.trim() === '') throw new AnchorStoreError('corrupt', 'anchor file is empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new AnchorStoreError('corrupt', 'anchor file is not valid JSON', { cause: error })
  }
  return normalizeRecord(parsed, expectedSessionId)
}

function serializeRecord(record: AnchorRecord): string {
  const config = record.sideEvalConfig
  return JSON.stringify({
    version: record.version,
    sessionId: record.sessionId,
    guardTier: record.guardTier,
    goal: record.goal,
    acceptance: record.acceptance,
    discipline: record.discipline,
    goalHash: record.goalHash,
    cwd: record.cwd,
    ...(record.worktreeBranch === undefined ? {} : { worktreeBranch: record.worktreeBranch }),
    ...(record.repositoryRoot === undefined ? {} : { repositoryRoot: record.repositoryRoot }),
    sideEvalConfig: {
      enabled: config.enabled,
      everySteps: config.everySteps,
      cooldownMs: config.cooldownMs,
      idleTimeoutMs: config.idleTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      ...(config.evaluator === undefined ? {} : { evaluator: config.evaluator }),
      ...(config.evaluatorFallback === undefined ? {} : { evaluatorFallback: config.evaluatorFallback }),
    },
    ...(record.executorFallback === undefined ? {} : { executorFallback: record.executorFallback }),
    ...(record.activeExecutor === undefined ? {} : { activeExecutor: record.activeExecutor }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }, null, 2) + '\n'
}

/** Serializes async operations; a rejected task does not poison the chain. */
class SerialLock {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release: () => void = () => {}
    this.tail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }
}

/**
 * One lock per anchors directory + session id, shared by every store instance in this
 * process. Route confirmation and startup recovery each build their own store; without
 * a shared lock they could interleave two rewrites of the same card.
 */
const LOCKS = new Map<string, SerialLock>()

function lockFor(key: string): SerialLock {
  const existing = LOCKS.get(key)
  if (existing !== undefined) return existing
  const created = new SerialLock()
  LOCKS.set(key, created)
  return created
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Temp file in the SAME directory, then rename: a reader never sees a partial card. */
async function writeFileAtomic(target: string, data: string): Promise<void> {
  const dir = dirname(target)
  const temp = join(dir, '.' + String(process.pid) + '.' + randomUUID() + '.tmp')
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(temp, data, 'utf8')
    await syncPath(temp)
    await rename(temp, target)
    await syncPath(dir)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw new AnchorStoreError('io', 'failed to write the anchor ' + basename(target), { cause: error })
  }
}

type HomePath = (...segments: string[]) => string

export function createRedlineAnchorStore(ctx: AnchorStoreContext): RedlineAnchorStore {
  const homePath: unknown = ctx.get('dshHomePath')
  if (typeof homePath !== 'function') throw new AnchorStoreError('unavailable', 'the harness home is not available')
  let directory: string
  try {
    directory = join((homePath as HomePath)(REDLINE_DATA_DIR_NAME), ANCHOR_DIR_NAME)
  } catch (error) {
    throw new AnchorStoreError('unavailable', 'the harness home is not available', { cause: error })
  }

  const targetOf = (sessionId: string): string => {
    const name = safeAnchorSessionId(sessionId) + '.json'
    const target = join(directory, name)
    if (dirname(target) !== directory || basename(target) !== name) {
      throw new AnchorStoreError('unsafe-session-id', 'anchor path escapes the anchors directory')
    }
    return target
  }

  const existingOf = async (target: string, sessionId: string): Promise<AnchorRecord | null> => {
    let raw: string
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (isMissing(error)) return null
      throw new AnchorStoreError('io', 'failed to read the anchor for ' + sessionId, { cause: error })
    }
    return parseAnchor(raw, sessionId)
  }

  const readAnchor = async (sessionId: string): Promise<AnchorRecord | null> => {
    const target = targetOf(sessionId)
    return await existingOf(target, sessionId)
  }

  const writeAnchor = async (record: AnchorRecord): Promise<AnchorWriteResult> => {
    const normalized = normalizeRecord(record, null)
    const target = targetOf(normalized.sessionId)
    const lock = lockFor(directory + '\u0000' + normalized.sessionId)
    const result = await lock.run(async (): Promise<AnchorWriteResult> => {
      const existing = await existingOf(target, normalized.sessionId)
      if (existing !== null && existing.updatedAt > normalized.updatedAt) {
        return { anchor: existing, persisted: false }
      }
      await writeFileAtomic(target, serializeRecord(normalized))
      return { anchor: normalized, persisted: true }
    })
    return result
  }

  return { directory, read: readAnchor, write: writeAnchor }
}
/** One durable line describing a card write that did not happen. */
export interface AnchorFailureEntry {
  readonly at: number
  readonly sessionId: string
  readonly code: string
  readonly message: string
}

/**
 * Record one failed card write where a human can find it.
 *
 * Two independent sinks on purpose, each best-effort: the harness logger is the
 * live view, and the JSONL file survives the process so a restart can explain
 * why a session came back without its rule card. A failure to report must never
 * become a second failure, so every step is swallowed.
 */
export async function reportAnchorFailure(
  ctx: AnchorStoreContext & { logger?: { warn?(message: string): unknown } },
  sessionId: unknown,
  error: unknown,
): Promise<AnchorFailureEntry> {
  const entry: AnchorFailureEntry = {
    at: Date.now(),
    sessionId: typeof sessionId === 'string' ? sessionId.slice(0, MAX_SESSION_ID_LENGTH) : '',
    code: error instanceof AnchorStoreError ? error.code : 'unknown',
    message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
  }
  try {
    ctx.logger?.warn?.('dsh-context-redline: L1 rule card was not persisted (' + entry.code + ', ' + entry.sessionId + '): ' + entry.message)
  } catch { /* a throwing logger is not a second failure worth reporting */ }
  const home = ctx.get('dshHomePath')
  if (typeof home !== 'function') return entry
  try {
    const dir = join((home as HomePath)(REDLINE_DATA_DIR_NAME))
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, ANCHOR_FAILURE_LOG), JSON.stringify(entry) + '\n', 'utf8')
  } catch { /* the durable report is advisory too */ }
  return entry
}

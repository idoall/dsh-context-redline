/**
 * C09 — durable local diagnostic decisions (`docs/19` §6.2, `docs/20` C09).
 *
 * One JSON file per session, shaped by the frozen shared layer
 * (`src/shared/redline-diagnostics.ts`). This module owns exactly four things:
 *
 *   ① **拒绝，不当空表** — corrupt JSON, an unknown schema/rules version, a file
 *      that belongs to another session: all throw `DiagnosticStoreError`. A
 *      decision is the only copy of a human choice; reading it as "no decisions"
 *      would silently re-enable content the user removed (`docs/19` §6.2).
 *   ② **原子写** — temp file + `fsync` + rename + directory `fsync`. A crash or a
 *      failed write leaves the previous version whole.
 *   ③ **每会话串行 mutation + CAS** — `mutate` runs one read-modify-write at a
 *      time per session (a MODULE-level queue, so two store instances in one
 *      process still serialize). The updater is handed the freshly read file, so
 *      the CAS revision check inside it cannot race another writer.
 *   ④ **幂等不涨 revision** — when the updater returns the SAME object identity
 *      (what the shared pure state machine does for a repeated state), nothing is
 *      written and no revision is spent (`docs/19` §6.2).
 *
 * It never touches the draft v1 file: the decision file has its own
 * `redline-diagnostics-` prefix (`diagnosticFileName`), so the two can never be
 * confused even though both live in the plugin data directory.
 *
 * Mirrors `src/host/redline-carrier-store.ts` in spirit (same error-code union,
 * same fs seam for tests, same queue discipline).
 */

import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  diagnosticFileName,
  emptyDiagnosticDecisions,
  parseDiagnosticDecisions,
  serializeDiagnosticDecisions,
  type DiagnosticDecisionFile,
  type DiagnosticDecisionScope,
} from '../shared/redline-diagnostics'
import { REDLINE_DATA_DIR_NAME } from '../shared/redline-paths'

export type DiagnosticStoreErrorCode =
  | 'corrupt' | 'schema' | 'identity' | 'rules' | 'io' | 'updater' | 'unavailable'

export class DiagnosticStoreError extends Error {
  readonly code: DiagnosticStoreErrorCode

  constructor(code: DiagnosticStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DiagnosticStoreError'
    this.code = code
  }
}

/** The fs seam: the real `node:fs/promises` in production, a spy in tests. */
export interface DiagnosticStoreFileSystem {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(path: string, options: { force: true }): Promise<unknown>
  syncFile?(path: string): Promise<void>
  syncDirectory?(path: string): Promise<void>
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

const nodeFileSystem: DiagnosticStoreFileSystem = {
  mkdir, readFile, writeFile, rename, rm,
  syncFile: syncPath,
  syncDirectory: syncPath,
}

/**
 * Shared across every store instance in this process: the route handler, the
 * carrier plan and recovery must serialize together, not merely per instance.
 */
const mutationQueues = new Map<string, Promise<void>>()

type HomePath = (...segments: string[]) => string

export interface DiagnosticStoreOptions {
  readonly fs?: DiagnosticStoreFileSystem
}

export interface RedlineDiagnosticStore {
  readonly fileSystem: DiagnosticStoreFileSystem
  /** The session's decisions; a missing file is an empty set at the CURRENT rules version. */
  read(sessionId: string): Promise<DiagnosticDecisionFile>
  write(file: DiagnosticDecisionFile): Promise<void>
  mutate(sessionId: string, updater: (current: DiagnosticDecisionFile) => DiagnosticDecisionFile): Promise<DiagnosticDecisionFile>
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function storeError(code: DiagnosticStoreErrorCode, message: string, cause?: unknown): DiagnosticStoreError {
  return new DiagnosticStoreError(code, message, cause === undefined ? undefined : { cause })
}

/** The scope of a file that does not exist yet: empty, at the current rules version. */
export function emptyDiagnosticScope(): DiagnosticDecisionScope {
  return {
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    reportRevision: '',
    surfaceFingerprint: '',
    draftRevision: '',
  }
}

/** Map the shared strict-parse codes onto the store's own union. */
function parseCodeOf(code: string): DiagnosticStoreErrorCode {
  if (code === 'decision-schema') return 'schema'
  if (code === 'decision-rules') return 'rules'
  if (code === 'decision-corrupt') return 'corrupt'
  return 'corrupt'
}

export function createRedlineDiagnosticStore(
  ctx: Context,
  options: DiagnosticStoreOptions = {},
): RedlineDiagnosticStore {
  const fs = options.fs ?? nodeFileSystem
  const homePath: unknown = ctx.get('dshHomePath')
  if (typeof homePath !== 'function') throw storeError('unavailable', 'the harness home is not available')

  let dataDir: string
  try {
    dataDir = join((homePath as HomePath)(REDLINE_DATA_DIR_NAME))
  } catch (error) {
    throw storeError('unavailable', 'the harness home is not available', error)
  }

  const targetOf = (sessionId: string) => join(dataDir, diagnosticFileName(sessionId))

  async function readDecisions(sessionId: string): Promise<DiagnosticDecisionFile> {
    const name = diagnosticFileName(sessionId)
    const target = join(dataDir, name)
    let raw: string
    try {
      raw = await fs.readFile(target, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        // Missing = nothing decided yet. Read it as empty WITHOUT creating anything.
        return emptyDiagnosticDecisions(sessionId, emptyDiagnosticScope())
      }
      throw storeError('io', `failed to read diagnostic decisions for ${sessionId}`, error)
    }
    // Parse WITHOUT the expected session id first, so a foreign owner is reported
    // as an identity failure rather than folded into "corrupt".
    // ⚠️ 也**不**把当前 rulesVersion 当期望值：`docs/19` §6.2 明说"rulesVersion 任一变化后旧决定
    //    整体 stale（旧条目可查看/清除，但不继续影响 delivery）"。拒绝它会让那条 stale 通路永远
    //    不可达，并把这个文件降级成 corrupt。缺 rulesVersion / 非法结构仍由解析器拒绝。
    const parsed = parseDiagnosticDecisions(raw, undefined, undefined)
    if (!parsed.ok) throw storeError(parseCodeOf(parsed.code), parsed.message)
    if (parsed.value.sessionId !== sessionId) {
      throw storeError('identity', `diagnostic decision file ${name} belongs to another session (${parsed.value.sessionId})`)
    }
    if (diagnosticFileName(parsed.value.sessionId) !== name) {
      throw storeError('identity', `diagnostic decision filename identity mismatch: ${name}`)
    }
    return parsed.value
  }

  async function writeDecisions(file: DiagnosticDecisionFile): Promise<void> {
    const serialized = serializeDiagnosticDecisions(file)
    const checked = parseDiagnosticDecisions(serialized, file.sessionId, REDLINE_DIAGNOSTIC_RULES_VERSION)
    if (!checked.ok) throw storeError(parseCodeOf(checked.code), checked.message)

    const target = targetOf(file.sessionId)
    const temp = `${target}.tmp-${process.pid}-${randomUUID()}`
    try {
      await fs.mkdir(dataDir, { recursive: true })
      await fs.writeFile(temp, serialized, 'utf8')
      await fs.syncFile?.(temp)
      await fs.rename(temp, target)
      await fs.syncDirectory?.(dataDir)
    } catch (error) {
      try {
        await fs.rm(temp, { force: true })
      } catch {
        // Best-effort cleanup: the original write/rename error is the one that matters.
      }
      throw storeError('io', `failed to write diagnostic decisions for ${file.sessionId}`, error)
    }
  }

  async function mutate(
    sessionId: string,
    updater: (current: DiagnosticDecisionFile) => DiagnosticDecisionFile,
  ): Promise<DiagnosticDecisionFile> {
    const previous = mutationQueues.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.catch(() => {}).then(() => gate)
    mutationQueues.set(sessionId, tail)
    await previous.catch(() => {})

    try {
      const current = await readDecisions(sessionId)
      const updated = updater(current)
      if (updated === current) return current
      if (updated.sessionId !== sessionId) {
        throw storeError('identity', 'the diagnostic updater changed the session identity')
      }
      if (updated.revision !== current.revision + 1) {
        throw storeError('updater', 'the diagnostic updater must advance revision exactly once')
      }
      // Re-parse the updater's output before it becomes durable: a hand-built file
      // with a bad shape must fail here, not on the next read.
      const checked = parseDiagnosticDecisions(
        serializeDiagnosticDecisions(updated),
        sessionId,
        REDLINE_DIAGNOSTIC_RULES_VERSION,
      )
      if (!checked.ok) throw storeError(parseCodeOf(checked.code), checked.message)
      await writeDecisions(updated)
      return updated
    } finally {
      release()
      if (mutationQueues.get(sessionId) === tail) mutationQueues.delete(sessionId)
    }
  }

  return { fileSystem: fs, read: readDecisions, write: writeDecisions, mutate }
}

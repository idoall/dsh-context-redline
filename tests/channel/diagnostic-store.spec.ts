// C09 — the diagnostic decision store (`docs/20` C09, `docs/19` §6.2).
//
// The decision file is the only durable copy of a human choice, so its failure
// modes are the loud ones: a corrupt/foreign/unknown-schema file is REFUSED
// (never silently read as an empty table), a failed write keeps the previous
// version, two clients cannot interleave a read-modify-write, and repeating the
// same state does not burn a revision.
//
// And one absolute: this store never touches the draft v1 file. The decision file
// has its own `redline-diagnostics-` prefix precisely so the two can never be
// confused, and this spec pins that.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  applyDiagnosticDecision,
  diagnosticDecisionEffect,
  diagnosticFileName,
  emptyDiagnosticDecisions,
  isDiagnosticDecisionStale,
  serializeDiagnosticDecisions,
  type DiagnosticDecisionFile,
  type DiagnosticDecisionScope,
} from '../../src/shared/redline-diagnostics'
import { draftFileName } from '../../src/shared/redline-drafts'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  DiagnosticStoreError,
  createRedlineDiagnosticStore,
  type DiagnosticStoreErrorCode,
  type DiagnosticStoreFileSystem,
  type RedlineDiagnosticStore,
} from '../../src/host/redline-diagnostic-store'

const SESSION = 'session-under-test'
const DECIDED_AT = '2026-10-17T00:00:00.000Z'

const SCOPE: DiagnosticDecisionScope = {
  rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
  reportRevision: 'dr1-aaaa',
  surfaceFingerprint: 'fp-1',
  draftRevision: 'd1-00000001',
}

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function boot(): { ctx: Context, home: string, dataDir: string, target: string } {
  const home = mkdtempSync(join(tmpdir(), 'redline-diagnostic-store-'))
  homes.push(home)
  const ctx = new Context()
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  const dataDir = join(home, REDLINE_DATA_DIR_NAME)
  return { ctx, home, dataDir, target: join(dataDir, diagnosticFileName(SESSION)) }
}

interface FsSpy {
  readonly calls: string[]
  readonly fs: DiagnosticStoreFileSystem
}

function spyFs(overrides: Partial<DiagnosticStoreFileSystem> = {}): FsSpy {
  const calls: string[] = []
  const fs: DiagnosticStoreFileSystem = {
    async mkdir(path, options) { calls.push(`mkdir:${path}`); return await mkdir(path, options) },
    async readFile(path, encoding) { calls.push(`readFile:${path}`); return await readFile(path, encoding) },
    async writeFile(path, data, encoding) { calls.push(`writeFile:${path}`); return await writeFile(path, data, encoding) },
    async rename(from, to) { calls.push(`rename:${from}->${to}`); return await rename(from, to) },
    async rm(path, options) { calls.push(`rm:${path}`); return await rm(path, options) },
    async syncFile(path) { calls.push(`syncFile:${path}`) },
    async syncDirectory(path) { calls.push(`syncDirectory:${path}`) },
    ...overrides,
  }
  return { calls, fs }
}

async function storeError(promise: Promise<unknown>, expected: DiagnosticStoreErrorCode): Promise<DiagnosticStoreError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof DiagnosticStoreError, `expected a DiagnosticStoreError, got ${String(error)}`)
    assert.equal(error.code, expected, error.message)
    return error
  }
  throw new Error(`expected a DiagnosticStoreError(${expected}), but the call succeeded`)
}

const seed = (file: DiagnosticDecisionFile): string => serializeDiagnosticDecisions(file)

function writeRaw(target: string, raw: string): void {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, raw, 'utf8')
}

describe('C09 — read: missing means empty, unreadable means refused', () => {
  test('a missing file reads as an empty decision set and creates nothing', async () => {
    const { ctx, dataDir, target } = boot()
    const store = createRedlineDiagnosticStore(ctx)
    const file = await store.read(SESSION)
    assert.equal(file.sessionId, SESSION)
    assert.equal(file.revision, 0)
    assert.deepEqual(file.entries, [])
    assert.equal(file.rulesVersion, REDLINE_DIAGNOSTIC_RULES_VERSION)
    assert.equal(existsSync(target), false, 'read must never create the file')
    assert.equal(existsSync(dataDir), false, 'read must never create the directory')
  })

  test('corrupt JSON is refused, never read as an empty table', async () => {
    const { ctx, target } = boot()
    writeRaw(target, '{ this is not json')
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.read(SESSION), 'corrupt')
  })

  test('an unknown schemaVersion is refused with its own code', async () => {
    const { ctx, target } = boot()
    writeRaw(target, JSON.stringify({ ...emptyDiagnosticDecisions(SESSION, SCOPE), schemaVersion: 99 }))
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.read(SESSION), 'schema')
  })

  test('a file belonging to another session is refused (identity)', async () => {
    const { ctx, target } = boot()
    writeRaw(target, seed(emptyDiagnosticDecisions('some-other-session', SCOPE)))
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.read(SESSION), 'identity')
  })

  // ⚠️ 2026-10-17 修正（对抗式审查 D2）：旧口径把"rulesVersion 变了"当成 corrupt 拒掉，
  //    于是 `docs/19` §6.2「rulesVersion 任一变化后旧决定整体 stale（旧条目可查看/清除，但不继续
  //    影响 delivery）」这条通路永远不可达。正确的分界是：
  //      · **缺** rulesVersion / 非法结构 / 未知 schema / 串会话 ⟹ 拒绝（"未知版本拒绝"指的是格式版本）；
  //      · **变了但格式完好**的 rulesVersion ⟹ 读得出来，并由 stale 判定让它不生效。
  test('a changed rulesVersion is readable and stale, not refused as corrupt', async () => {
    const { ctx, target } = boot()
    const older = applyDiagnosticDecision(
      { ...emptyDiagnosticDecisions(SESSION, SCOPE), rulesVersion: 'd0' },
      { key: 'event:s:1:user/message', action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r', decidedAt: 't' },
    )
    writeRaw(target, seed(older))
    const store = createRedlineDiagnosticStore(ctx)
    const read = await store.read(SESSION)
    assert.equal(read.rulesVersion, 'd0', 'the older file is still viewable')
    assert.equal(read.entries.length, 1, 'its entries are preserved for display/undo')
    assert.equal(isDiagnosticDecisionStale(read, SCOPE), true, 'and it is stale, so it cannot affect delivery')
    assert.equal(diagnosticDecisionEffect(read, SCOPE).trimmed.length, 0, 'a stale decision never reaches the manifest')
  })

  test('a MISSING rulesVersion is still refused (unknown format)', async () => {
    const { ctx, target } = boot()
    const broken = JSON.parse(serializeDiagnosticDecisions(emptyDiagnosticDecisions(SESSION, SCOPE))) as Record<string, unknown>
    delete broken.rulesVersion
    writeRaw(target, JSON.stringify(broken))
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.read(SESSION), 'corrupt')
  })

  test('without the harness home the store cannot exist at all (unavailable)', () => {
    const ctx = new Context()
    assert.throws(() => createRedlineDiagnosticStore(ctx), (error: unknown) => {
      assert.ok(error instanceof DiagnosticStoreError)
      assert.equal(error.code, 'unavailable')
      return true
    })
  })
})

describe('C09 — write: atomic, durable, and never the draft file', () => {
  test('write round-trips through disk and uses temp+fsync+rename', async () => {
    const { ctx, dataDir, target } = boot()
    const spy = spyFs()
    const store = createRedlineDiagnosticStore(ctx, { fs: spy.fs })
    const file = emptyDiagnosticDecisions(SESSION, SCOPE)
    await store.write(file)

    assert.ok(existsSync(target))
    assert.deepEqual(await store.read(SESSION), file)
    assert.ok(spy.calls.some(call => call.startsWith('writeFile:') && call.includes('.tmp-')), spy.calls.join('\n'))
    assert.ok(spy.calls.some(call => call.startsWith('syncFile:')), 'the temp file is fsynced before rename')
    assert.ok(spy.calls.some(call => call.startsWith('rename:')), spy.calls.join('\n'))
    assert.ok(spy.calls.some(call => call.startsWith('syncDirectory:') && call.endsWith(dataDir)), 'the directory entry is fsynced')
    assert.deepEqual(spy.calls.filter(call => call.includes(draftFileName(SESSION))), [], 'never the draft file')
  })

  test('a failed write keeps the previous version on disk', async () => {
    const { ctx, target } = boot()
    const first = emptyDiagnosticDecisions(SESSION, SCOPE)
    const okStore = createRedlineDiagnosticStore(ctx)
    await okStore.write(first)
    const before = readFileSync(target, 'utf8')

    const failing = spyFs({
      async writeFile() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) },
    })
    const store = createRedlineDiagnosticStore(ctx, { fs: failing.fs })
    await storeError(store.write({ ...first, revision: 3 }), 'io')
    assert.equal(readFileSync(target, 'utf8'), before, 'the durable version is untouched')
    assert.deepEqual(await store.read(SESSION), first)
  })

  test('the draft v1 file is neither created, read, nor modified by this store', async () => {
    const { ctx, dataDir, target } = boot()
    const draftTarget = join(dataDir, draftFileName(SESSION))
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(draftTarget, '{"schemaVersion":1,"sessionId":"session-under-test","edits":[]}\n', 'utf8')
    const before = readFileSync(draftTarget, 'utf8')

    const spy = spyFs()
    const store = createRedlineDiagnosticStore(ctx, { fs: spy.fs })
    await store.write(emptyDiagnosticDecisions(SESSION, SCOPE))
    await store.mutate(SESSION, current => applyDiagnosticDecision(current, {
      key: 'event:session-under-test:1:user/message',
      action: 'trim',
      findingId: 'D02-1',
      ruleId: 'D02',
      reason: 'too large',
      decidedAt: DECIDED_AT,
    }))

    assert.equal(readFileSync(draftTarget, 'utf8'), before, 'the drafts are byte-identical')
    assert.deepEqual(spy.calls.filter(call => call.includes(draftTarget)), [])
    assert.ok(existsSync(target))
  })

  test('an unsafe session id cannot escape the data directory', async () => {
    const { ctx, dataDir } = boot()
    const store = createRedlineDiagnosticStore(ctx)
    const nasty = '../../../../etc/passwd'
    const file = emptyDiagnosticDecisions(nasty, SCOPE)
    await store.write(file)
    const expected = join(dataDir, diagnosticFileName(nasty))
    assert.ok(existsSync(expected), 'the file lands under the data directory')
    assert.equal(readFileSync(expected, 'utf8'), seed(file))
    // The encoded name carries no path separator and resolves inside the data dir.
    assert.equal(diagnosticFileName(nasty).includes('/'), false)
    assert.equal(relative(dataDir, expected).startsWith('..'), false)
  })
})

describe('C09 — mutate: CAS, serialization, idempotence', () => {
  test('two store instances on one session serialize: both decisions survive', async () => {
    const { ctx, target } = boot()
    const a = createRedlineDiagnosticStore(ctx)
    const b = createRedlineDiagnosticStore(ctx)
    const decide = (store: RedlineDiagnosticStore, key: string, findingId: string) => store.mutate(SESSION, current =>
      applyDiagnosticDecision(current, { key, action: 'trim', findingId, ruleId: 'D02', reason: 'r', decidedAt: DECIDED_AT }))
    const [first, second] = await Promise.all([
      decide(a, 'event:session-under-test:1:user/message', 'D02-1'),
      decide(b, 'event:session-under-test:2:user/message', 'D02-2'),
    ])
    assert.equal(first.revision, 1)
    assert.equal(second.revision, 2, 'the second mutation saw the first one (module-level queue)')
    const stored = JSON.parse(readFileSync(target, 'utf8')) as DiagnosticDecisionFile
    assert.deepEqual(stored.entries.map(entry => entry.key).sort(), [
      'event:session-under-test:1:user/message',
      'event:session-under-test:2:user/message',
    ])
    assert.equal(stored.revision, 2)
  })

  test('repeating the SAME state is a no-op: no write, no revision bump', async () => {
    const { ctx } = boot()
    const spy = spyFs()
    const store = createRedlineDiagnosticStore(ctx, { fs: spy.fs })
    const key = 'event:session-under-test:1:user/message'
    const first = await store.mutate(SESSION, current => applyDiagnosticDecision(current, {
      key, action: 'trim', findingId: 'D02-1', ruleId: 'D02', reason: 'r', decidedAt: DECIDED_AT,
    }))
    assert.equal(first.revision, 1)
    const writesAfterFirst = spy.calls.filter(call => call.startsWith('writeFile:')).length
    const second = await store.mutate(SESSION, current => applyDiagnosticDecision(current, {
      key, action: 'trim', findingId: 'D02-1', ruleId: 'D02', reason: 'r', decidedAt: '2027-01-01T00:00:00.000Z',
    }))
    assert.equal(second.revision, 1, 'the same state does not burn a revision')
    assert.deepEqual(second.entries, first.entries)
    assert.equal(spy.calls.filter(call => call.startsWith('writeFile:')).length, writesAfterFirst, 'no second write')
  })

  test('an updater that does not advance revision exactly once is refused', async () => {
    const { ctx } = boot()
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.mutate(SESSION, current => ({ ...current })), 'updater')
    await storeError(store.mutate(SESSION, current => ({ ...current, revision: current.revision + 2 })), 'updater')
  })

  test('an updater that changes the session identity is refused', async () => {
    const { ctx } = boot()
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.mutate(SESSION, current => ({ ...current, revision: current.revision + 1, sessionId: 'elsewhere' })), 'identity')
  })

  test('a corrupt file is refused by mutate too (never repaired into an empty table)', async () => {
    const { ctx, target } = boot()
    writeRaw(target, 'not json at all')
    const store = createRedlineDiagnosticStore(ctx)
    await storeError(store.mutate(SESSION, current => ({ ...current, revision: current.revision + 1 })), 'corrupt')
  })
})

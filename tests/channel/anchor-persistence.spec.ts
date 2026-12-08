import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import {
  AnchorStoreError,
  anchorGoalHash,
  buildAnchorRecord,
  createRedlineAnchorStore,
  type AnchorRecord,
  type AnchorRecordInput,
  type RedlineAnchorStore,
} from '../../src/host/redline-anchor-store'
import { createRedlineCarrierStore } from '../../src/host/redline-carrier-store'
import { recoverCarrierOperation } from '../../src/host/redline-carrier-recovery'
import {
  GUARD_TIERS,
  guardTierLabel,
  guardTierLevel,
  guardTierOf,
  isGuardTier,
  parseGuardTier,
} from '../../src/shared/redline-guard-tier'
import {
  RUNTIME_ANCHOR_NAME,
  RUNTIME_ANCHOR_ORDER,
  authorizeCarrier,
  carrierConfigFingerprint,
  carrierContentFingerprint,
  createCarrierPreview,
  type CarrierConfirmedConfig,
  type CarrierExecutionInput,
  type CarrierOperation,
} from '../../src/shared/redline-carrier'

const LIVE_ANCHOR = '目标：ship the frozen goal\n\n验收：pnpm test is green\n\n纪律：never rewrite the goal'
const PROMPT_TEXT = 'VERBATIM migrated context'
const CARRIER_ID = 'carrier-cold-start-1'
const CWD = '/workspace/project'

const homes: string[] = []
const workingDirs: string[] = []
afterEach(async () => {
  await Promise.all([...homes.splice(0), ...workingDirs.splice(0)].map(path => rm(path, { recursive: true, force: true })))
})

interface RuntimeContextContribution {
  readonly name?: string
  readonly order?: number
  readonly text?: string
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface RecoveryHarness {
  readonly ctx: { get(name: string): unknown }
  readonly operation: CarrierOperation
  readonly runtimeContexts: RuntimeContextContribution[]
  readonly creates: Record<string, unknown>[]
}

function confirmedConfig(): CarrierConfirmedConfig {
  return { agentPreset: 'coding', provider: 'test-provider', model: 'test-model', reasoningEffort: 'not-specified', inheritedFrom: 'confirmation-selection' }
}

function authorizedOperation(executionPatch: Partial<CarrierExecutionInput> = {}): CarrierOperation {
  const preview = createCarrierPreview({
    opId: 'op-cold-start-1',
    carrierId: CARRIER_ID,
    mainSessionId: 'main-session-1',
    plannedTitle: '↳ main · guided task',
    surfaceAsOfSeq: 7,
    surfaceFingerprint: 'surface-fingerprint',
    manifestFingerprint: 'manifest-fingerprint',
    promptRequestId: 'prompt-request-1',
    returnRequestId: 'return-request-1',
  })
  const config = confirmedConfig()
  const executionInput: CarrierExecutionInput = {
    deliveryContent: PROMPT_TEXT,
    contentFingerprint: carrierContentFingerprint(PROMPT_TEXT),
    workspaceId: 'workspace-1',
    cwd: CWD,
    confirmedConfig: config,
    attachments: [],
    ...executionPatch,
  }
  return authorizeCarrier(preview, {
    userConfirmedAt: '2026-11-29T00:00:00.000Z',
    manifestFingerprint: preview.manifestFingerprint,
    configFingerprint: carrierConfigFingerprint(config),
    sourceSessionId: 'main-session-1',
    returnSessionId: 'main-session-1',
  }, executionInput)
}

/**
 * Cold-start recovery intentionally starts from the durable ledger only: no live
 * Agent, no in-memory anchor. Everything the re-created session sees must come
 * back from `executionInput`.
 */
async function recoveryHarness(executionPatch: Partial<CarrierExecutionInput> = {}): Promise<RecoveryHarness> {
  const home = await mkdtemp(join(tmpdir(), 'redline-anchor-recovery-'))
  homes.push(home)
  const runtimeContexts: RuntimeContextContribution[] = []
  const creates: Record<string, unknown>[] = []
  let created = false
  const snapshot = {
    session: { id: CARRIER_ID },
    events: [{
      type: 'user/message',
      data: {
        message: {
          id: 'msg-prompt-1',
          role: 'user',
          content: [{ type: 'text', text: PROMPT_TEXT }],
          source: { kind: 'user', rpcId: 'prompt-request-1' },
        },
      },
    }],
  }
  const agent = {
    id: CARRIER_ID,
    session: { id: CARRIER_ID },
    options: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'not-specified' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup(message: unknown) { agent.inbox.nextTurn.push(message) },
  }
  const handle = { agent, async dispose() {} }
  const services: Record<string, unknown> = {
    dshHomePath: (...segments: string[]) => join(home, ...segments),
    systemPrompt: {
      context(contribution: RuntimeContextContribution) {
        runtimeContexts.push(contribution)
        return () => {}
      },
    },
    agents: {
      get() { return undefined },
      async create(options: Record<string, unknown>) {
        creates.push(options)
        created = true
        await (options.setup as (agentCtx: unknown, child: unknown) => Promise<void>)({ systemPrompt: services.systemPrompt }, agent)
        return handle
      },
      async resume() { throw new Error('recovery must not resume a live carrier') },
    },
    agentPresets: { async mount() {}, composedPreset() { return 'coding' } },
    sessionQuery: {
      async readSession() {
        if (!created) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return snapshot
      },
    },
    workspaceRegistry: { get(id: string) { return { path: id === 'workspace-1' ? CWD : undefined, async attachSession() {} } } },
    sessionTitle: { rename() { return undefined } },
    sessions: { async flush() { return true } },
  }
  const ctx = { get(name: string) { return services[name] } }
  const store = createRedlineCarrierStore(ctx)
  const operation = authorizedOperation(executionPatch)
  await store.write(operation)
  return { ctx, operation, runtimeContexts, creates }
}

describe('L1 anchor carrier recovery', () => {
  test('cold recovery re-declares the anchor frozen in the execution input', async () => {
    const harness = await recoveryHarness({
      runtimeAnchor: LIVE_ANCHOR,
      runtimeAnchorFingerprint: carrierContentFingerprint(LIVE_ANCHOR),
    })
    await recoverCarrierOperation(harness.ctx as never, createRedlineCarrierStore(harness.ctx), harness.operation.opId)
    assert.equal(harness.creates.length, 1, 'recovery re-creates the carrier session')
    const create = harness.creates[0] as {
      readonly sessionId?: string
      readonly meta?: unknown
      readonly agentOptions?: unknown
    }
    assert.equal(create.sessionId, CARRIER_ID)
    assert.deepEqual(create.meta, { cwd: CWD, agentPreset: 'coding' })
    assert.deepEqual(create.agentOptions, { provider: 'test-provider', model: 'test-model' })
    assert.deepEqual(harness.runtimeContexts, [{
      name: RUNTIME_ANCHOR_NAME,
      order: RUNTIME_ANCHOR_ORDER,
      text: LIVE_ANCHOR,
      interpolate: false,
      required: true,
    }])
  })

  test('recovery without a frozen anchor registers no runtime rule', async () => {
    const harness = await recoveryHarness()
    await recoverCarrierOperation(harness.ctx as never, createRedlineCarrierStore(harness.ctx), harness.operation.opId)
    assert.equal(harness.creates.length, 1)
    assert.deepEqual(harness.runtimeContexts, [], 'a plain carrier must not gain an anchor it never froze')
  })
})

// ── L1 rule-card persistence ────────────────────────────────────────────────

interface StoreHarness {
  readonly home: string
  readonly dir: string
  readonly store: RedlineAnchorStore
}

async function storeHarness(): Promise<StoreHarness> {
  const home = await mkdtemp(join(tmpdir(), 'redline-anchor-store-'))
  homes.push(home)
  const ctx = {
    get(name: string) {
      return name === 'dshHomePath' ? (...segments: string[]) => join(home, ...segments) : undefined
    },
  }
  return { home, dir: join(home, 'dsh-context-redline', 'anchors'), store: createRedlineAnchorStore(ctx) }
}

function anchorInput(patch: Partial<AnchorRecordInput> = {}): AnchorRecordInput {
  return {
    sessionId: 'session-1',
    goal: 'ship the frozen goal',
    acceptance: 'pnpm test is green',
    discipline: 'never rewrite the goal',
    cwd: CWD,
    now: 1_700_000_000_000,
    ...patch,
  }
}

function anchorFile(dir: string, sessionId: string): string {
  return join(dir, sessionId + '.json')
}

async function rejectsAnchor(promise: Promise<unknown>, code: string): Promise<AnchorStoreError> {
  try {
    await promise
    assert.fail('expected AnchorStoreError(' + code + ')')
  } catch (error) {
    assert.ok(error instanceof AnchorStoreError, 'expected AnchorStoreError, got ' + String(error))
    assert.equal(error.code, code)
    return error
  }
}

describe('guard tier vocabulary', () => {
  test('parses the three canonical tiers', () => {
    assert.deepEqual([...GUARD_TIERS], ['none', 'side-eval', 'supervised'])
    for (const tier of ['none', 'side-eval', 'supervised'] as const) {
      const parsed = parseGuardTier(tier)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.ok ? parsed.tier : '', tier)
      assert.equal(isGuardTier(tier), true)
    }
  })

  test('invalid values are rejected instead of silently downgrading to L0', () => {
    const invalid: unknown[] = [undefined, null, '', 'None', 'l1', 'L2', 'L1', ' supervised', 'supervised ', 0, false, {}, []]
    for (const value of invalid) {
      assert.equal(isGuardTier(value), false)
      const parsed = parseGuardTier(value)
      assert.equal(parsed.ok, false)
      assert.equal(parsed.ok ? 'ok' : parsed.code, 'invalid-guard-tier')
      assert.equal(parsed.ok ? 'ok' : typeof parsed.message, 'string')
    }
    assert.throws(() => guardTierOf('l1'), (error: unknown) => error instanceof Error && /guard tier/i.test(error.message))
    assert.equal(guardTierOf('supervised'), 'supervised')
  })

  test('Chinese labels and ordinal levels follow the frozen table', () => {
    assert.equal(guardTierLabel('none'), 'L0 · 纯净新会话')
    assert.equal(guardTierLabel('side-eval'), 'L1 · 规则 + Side-Eval 护航')
    assert.equal(guardTierLabel('supervised'), 'L2 · 全托管督导运行')
    assert.deepEqual(GUARD_TIERS.map(tier => guardTierLevel(tier)), [0, 1, 2])
  })
})

describe('L1 anchor store', () => {
  test('writes one atomic anchor file under the plugin data dir and reads it back', async () => {
    const { home, dir, store } = await storeHarness()
    const record = buildAnchorRecord(anchorInput())
    const written = await store.write(record)
    assert.equal(written.persisted, true)
    assert.deepEqual(written.anchor, record)
    assert.equal(store.directory, dir)
    assert.deepEqual(await readdir(home), ['dsh-context-redline'])
    assert.deepEqual(await readdir(dir), ['session-1.json'])
    assert.deepEqual(await store.read('session-1'), record)
    const raw = JSON.parse(await readFile(anchorFile(dir, 'session-1'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(raw), [
      'version', 'sessionId', 'guardTier', 'goal', 'acceptance', 'discipline',
      'goalHash', 'cwd', 'createdAt', 'updatedAt',
    ])
  })

  test('a missing anchor reads as null and creates nothing', async () => {
    const { home, store } = await storeHarness()
    assert.equal(await store.read('never-written'), null)
    assert.deepEqual(await readdir(home), [])
  })

  test('refuses corrupt JSON instead of treating it as an empty table', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    await writeFile(anchorFile(dir, 'session-1'), '{\n')
    await rejectsAnchor(store.read('session-1'), 'corrupt')
    await rejectsAnchor(store.write(buildAnchorRecord(anchorInput({ now: 2_000 }))), 'corrupt')
    assert.equal(await readFile(anchorFile(dir, 'session-1'), 'utf8'), '{\n', 'a corrupt file is never silently overwritten')
  })

  test('refuses an unsupported anchor schema version', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput())
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify({ ...record, version: 2 }))
    await rejectsAnchor(store.read('session-1'), 'schema')
  })

  test.each(['none', 'supervised'])('refuses a %s card under the L1 anchor path', async (guardTier) => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput())
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify({ ...record, guardTier }))
    await rejectsAnchor(store.read('session-1'), 'schema')
  })

  test('refuses an anchor stored under another session identity', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    await writeFile(anchorFile(dir, 'session-2'), JSON.stringify(buildAnchorRecord(anchorInput())))
    await rejectsAnchor(store.read('session-2'), 'identity')
  })

  test('refuses a tampered goal card whose hash no longer matches', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput())
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify({ ...record, goal: 'a different goal' }))
    await rejectsAnchor(store.read('session-1'), 'identity')
  })

  test('refuses unknown and missing fields', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput())
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify({ ...record, extra: true }))
    await rejectsAnchor(store.read('session-1'), 'schema')
    const { cwd: _cwd, ...withoutCwd } = record
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify(withoutCwd))
    await rejectsAnchor(store.read('session-1'), 'schema')
  })

  test('refuses a write that is not an L1 side-eval card', async () => {
    const { store } = await storeHarness()
    const record = { ...buildAnchorRecord(anchorInput()), guardTier: 'supervised' } as unknown as AnchorRecord
    await rejectsAnchor(store.write(record), 'schema')
  })

  test.each([
    '',
    '../escape',
    '/abs/session',
    '..',
    '.',
    'a/b',
    'a\\b',
    'bad\u0000id',
    'bad\nid',
    'session-1 ',
    'x'.repeat(200),
  ])('refuses unsafe session id %j', async (sessionId) => {
    const { home, dir, store } = await storeHarness()
    await rejectsAnchor(store.read(sessionId), 'unsafe-session-id')
    await rejectsAnchor(store.write(buildAnchorRecord(anchorInput({ sessionId }))), 'unsafe-session-id')
    assert.deepEqual(await readdir(home), [], 'nothing may be created for an unsafe id')
    assert.deepEqual(await readdir(dir).catch(() => []), [])
  })

  test('serializes 20 concurrent writes and keeps the newest updatedAt whole', async () => {
    const { dir, store } = await storeHarness()
    const records = Array.from({ length: 20 }, (_, index) => buildAnchorRecord(anchorInput({ now: 1_000 + index })))
    const order = records.map(record => record).sort((left, right) => ((left.updatedAt * 31) % 20) - ((right.updatedAt * 31) % 20))
    await Promise.all(order.map(async record => await store.write(record)))
    assert.deepEqual(await readdir(dir), ['session-1.json'], 'no temporary or half-written file survives')
    const parsed = JSON.parse(await readFile(anchorFile(dir, 'session-1'), 'utf8')) as AnchorRecord
    assert.equal(parsed.updatedAt, 1_019)
    assert.deepEqual(parsed, records[19])
    assert.deepEqual(await store.read('session-1'), records[19])
  })

  test('a stale write never replaces a newer frozen card', async () => {
    const { store } = await storeHarness()
    const newer = buildAnchorRecord(anchorInput({ now: 5_000 }))
    const stale = buildAnchorRecord(anchorInput({ now: 4_000 }))
    await store.write(newer)
    const result = await store.write(stale)
    assert.equal(result.persisted, false)
    assert.deepEqual(result.anchor, newer)
    assert.deepEqual(await store.read('session-1'), newer)
  })

  test('never writes inside the session cwd', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'redline-anchor-cwd-'))
    workingDirs.push(cwd)
    const { home, dir, store } = await storeHarness()
    const record = buildAnchorRecord(anchorInput({ cwd, now: 9_000 }))
    await store.write(record)
    assert.deepEqual(await readdir(cwd), [], 'the user repository receives zero files')
    assert.ok(dir.startsWith(home), 'the anchor dir lives under the harness home')
    assert.ok(!dir.startsWith(cwd), 'the anchor dir is outside the user repository')
    assert.ok(!anchorFile(dir, 'session-1').startsWith(cwd))
    assert.deepEqual(await store.read('session-1'), record)
  })

  test('buildAnchorRecord derives the canonical hash, defaults and frozen tier', () => {
    const record = buildAnchorRecord(anchorInput({ goal: '  ship it  ', now: 777 }))
    assert.equal(record.version, 1)
    assert.equal(record.guardTier, 'side-eval')
    assert.equal(record.goal, 'ship it')
    assert.equal(record.goalHash, anchorGoalHash({ goal: 'ship it', acceptance: 'pnpm test is green', discipline: 'never rewrite the goal' }))
    assert.equal(record.createdAt, 777)
    assert.equal(record.updatedAt, 777)
    assert.equal('executorFallback' in record, false)
    const changed = buildAnchorRecord(anchorInput({ goal: 'another goal', now: 777 }))
    assert.notEqual(changed.goalHash, record.goalHash)
    const routed = buildAnchorRecord(anchorInput({
      executorFallback: { provider: 'fallback-provider', model: 'fallback-model', reasoningEffort: 'high' },
      now: 778,
    }))
    assert.deepEqual(routed.executorFallback, { provider: 'fallback-provider', model: 'fallback-model', reasoningEffort: 'high' })
  })

  test.each<[string, Partial<AnchorRecordInput>]>([
    ['an empty goal', { goal: '   ' }],
    ['an overlong acceptance', { acceptance: 'x'.repeat(4_001) }],
    ['a relative cwd', { cwd: 'relative/path' }],
  ])('buildAnchorRecord refuses %s', (_name, patch) => {
    assert.throws(() => buildAnchorRecord(anchorInput(patch)), (error: unknown) => error instanceof AnchorStoreError && error.code === 'schema')
  })

  test('round-trips a custom executor fallback exactly', async () => {
    const { dir, store } = await storeHarness()
    const record = buildAnchorRecord(anchorInput({
      executorFallback: { provider: 'exec-provider', model: 'exec-model' },
      now: 1_234,
    }))
    await store.write(record)
    assert.deepEqual(await store.read('session-1'), record)
    const raw = JSON.parse(await readFile(anchorFile(dir, 'session-1'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(raw), [
      'version', 'sessionId', 'guardTier', 'goal', 'acceptance', 'discipline',
      'goalHash', 'cwd', 'executorFallback', 'createdAt', 'updatedAt',
    ])
  })

  test('a card written before the Side-Eval removal is migrated on read, never rejected', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput({ now: 1_234 }))
    // The exact on-disk shape an older build left behind: the whole card plus the
    // removed `sideEvalConfig` block. Refusing it would lose the user's frozen
    // rules on the next cold start, so the key is dropped instead.
    const legacy = {
      ...record,
      sideEvalConfig: {
        enabled: true,
        everySteps: 24,
        cooldownMs: 45_000,
        idleTimeoutMs: 20_000,
        totalTimeoutMs: 45_000,
      },
    }
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify(legacy, null, 2) + '\n')

    const read = await store.read('session-1')
    assert.deepEqual(read, record, 'the frozen card must survive the key removal unchanged')
    assert.equal(read !== null && 'sideEvalConfig' in read, false, 'the removed key must not come back on the record')

    const rewritten = JSON.parse(await readFile(anchorFile(dir, 'session-1'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(rewritten), [
      'version', 'sessionId', 'guardTier', 'goal', 'acceptance', 'discipline',
      'goalHash', 'cwd', 'createdAt', 'updatedAt',
    ], 'the migrated card is written back once without the legacy key')
    assert.deepEqual(await store.read('session-1'), record, 'a second read is already clean')
  })

  test('the migration does not become a loophole for any other unknown key', async () => {
    const { dir, store } = await storeHarness()
    await mkdir(dir, { recursive: true })
    const record = buildAnchorRecord(anchorInput({ now: 1_234 }))
    await writeFile(anchorFile(dir, 'session-1'), JSON.stringify({
      ...record,
      sideEvalConfig: { enabled: true },
      supervisorTrajectory: [],
    }))
    await rejectsAnchor(store.read('session-1'), 'schema')
  })

  test('is unavailable when the harness home is not composed', () => {
    assert.throws(() => createRedlineAnchorStore({ get() { return undefined } }), (error: unknown) => error instanceof AnchorStoreError && error.code === 'unavailable')
  })
})

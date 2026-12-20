// SPIKE — decision support, not a product behaviour and not a gate lane.
//
// Question: can the carrier session open with an *edited or condensed* opening
// history instead of today's single verbatim first message? The product passes
// no seed at `ctx.agents.create({ sessionId, meta, agentOptions, setup })`
// (src/host/redline-session-control.ts), and the seam it calls also accepts
// `seed` (dsh-agent `CreateAgentOptions.seed`), which the loop forwards
// unchanged into `sessions.prepare(id, { seed, meta })` (dsh-agent-loop
// `createAgent`). `SessionStore.prepare` reaches `Session.create`, so the
// validator exercised here is the exact gate a plugin-authored seed must pass.
//
// Scope boundary, deliberate: this lane proves seed legality, verbatim
// round-trip, root-session identity, and the condensation edit at the Session
// layer. It does NOT compose a live Agent/Loop (dsh-agent, dsh-agent-loop and
// dsh-tools are not devDependencies of this repository) and it never reaches an
// LLM. The forwarding step is a six-line read of `createAgent`, cited above.
//
// Run: ./node_modules/.bin/vitest run --project spike

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildSessionHeader,
  buildForkSeed,
  checkSessionLog,
  deriveEventMessage,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session, foldSurface } from '@deepseek-ai/dsh-session-store'

const PROVIDER = 'spike-provider'
const MODEL = 'spike-model'
const WORKSPACE = '/spike/workspace'

/** Material the user keeps — a CJK/Latin/emoji mix, so verbatim means byte-verbatim. */
const KEEP_A = 'REDLINE_KEEP_A_7F3A 保留段：中文 + ASCII "quoted" + emoji 🚩'
const KEEP_B = 'REDLINE_KEEP_B_7F3A 第二段保留材料'
/** Material the user marks as "do not migrate". */
const DROPPED = 'REDLINE_DROPPED_7F3A 这一段在批改里被标记为不迁移'

/**
 * Mint seed events the supported way: drive a real Session, whose `append`
 * runs the same envelope/data/surface validation the seed boundary re-runs.
 * Hand-written JSON is what this spike is trying to avoid relying on.
 */
function scratchEvents(): SessionEvent[] {
  const sessionId = SessionId('session-spike-scratch')
  const log = checkSessionLog(sessionId, buildSessionHeader(sessionId), undefined, undefined, 'snapshot')
  const session = Session.fromData(new ArraySessionData(log), { mode: 'create' })
  session.append('request/header', {
    header: { config: { provider: PROVIDER, model: MODEL } },
    reason: 'initial',
  })
  for (const text of [KEEP_A, DROPPED, KEEP_B]) {
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } as never }),
      { surfaceOp: 'append' },
    )
  }
  return [...session.snapshotEvents()]
}

/** Condense by dropping an event and renumbering: the durable contract is `seq === index`. */
function renumber(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((event, index) => ({ ...event, seq: index }) as SessionEvent)
}

/** The accept side: the header `SessionStore.prepare` builds from a partial `meta`. */
function openCarrier(seed: readonly SessionEvent[]): Session {
  // The alpha.4 construction path builds data first, then hands it to the
  // Session; the header the old `Session.create` spelled out is now the
  // `buildSessionHeader` shape the service path produces.
  const sessionId = SessionId('session-spike-carrier')
  const header = buildSessionHeader(sessionId, { cwd: WORKSPACE })
  const log = checkSessionLog(sessionId, header, seed, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log), { mode: 'create' })
}

/** Model-visible text in surface order — what the model would actually read. */
function surfaceTexts(events: readonly SessionEvent[]): string[] {
  const folded = foldSurface(events)
  const texts: string[] = []
  for (const seq of folded.nodes) {
    const message = deriveEventMessage(events[seq as number]!, folded.projectedMessages)
    const content = (message as { content?: readonly { type?: string; text?: string }[] } | null)?.content ?? []
    const text = content
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('')
    if (text.length > 0) texts.push(text)
  }
  return texts
}

describe('carrier seed spike: the seed is legal', () => {
  test('a Session-minted seed is contiguous from 0 and opens with its route header', () => {
    const seed = scratchEvents()
    assert.deepEqual(seed.map(event => event.seq), [0, 1, 2, 3])
    assert.equal(seed[0]?.type, 'request/header')
    assert.deepEqual(surfaceTexts(seed), [KEEP_A, DROPPED, KEEP_B])
  })
})

describe('carrier seed spike: the opening history is the edited context', () => {
  test('the seed becomes the carrier own history, verbatim, not an inherited prefix', () => {
    const seed = scratchEvents()
    const carrier = openCarrier(seed)
    const events = [...carrier.snapshotEvents()]

    assert.equal(carrier.inheritedEventCount, 0, 'a root carrier owns its seeded events; nothing is excluded as inherited')
    assert.deepEqual(events.slice(0, seed.length), seed, 'the seeded prefix survives cloning byte-for-byte')
    assert.deepEqual(surfaceTexts(events), [KEEP_A, DROPPED, KEEP_B])
  })

  test('the carrier stays an ordinary root session, with no subagent lineage', () => {
    const carrier = openCarrier(scratchEvents())
    const header = carrier.header

    assert.equal(header.parentSession, undefined)
    assert.equal(header.origin, undefined, 'origin: "subagent" is what a spawned child would carry instead')
    assert.equal(header.delegationDepth, undefined)
    assert.equal(header.isSeeded, false, 'nothing was inherited, so the fork marker stays false')
    assert.equal(header.cwd, WORKSPACE, 'the carrier keeps the workspace it was created in')
  })

  test('the constructor seals the seed with an untagged end-seed marker', () => {
    const seed = scratchEvents()
    const carrier = openCarrier(seed)
    const events = [...carrier.snapshotEvents()]
    const marker = events.at(-1)

    assert.equal(events.length, seed.length + 1, 'exactly one marker is appended')
    assert.equal(marker?.type, 'session/end-seed')
    assert.notEqual((marker?.data as { inherited?: unknown } | undefined)?.inherited, true)
  })
})

describe('carrier seed spike: the condensation edit', () => {
  test('contrast: the fork path looks different — inherited, marked, and counted', () => {
    const source = scratchEvents()
    const forkSeed = buildForkSeed(source, SessionSeq(source.length - 1))
    const forkId = SessionId('session-spike-fork')
    const forkHeader = buildSessionHeader(forkId, {
      parentSession: SessionId('session-spike-scratch'),
      isSeeded: true,
    })
    const forkLog = checkSessionLog(forkId, forkHeader, forkSeed, SessionLogOffset(source.length), 'snapshot')
    const fork = Session.fromData(new ArraySessionData(forkLog), { mode: 'create' })
    const marker = [...fork.snapshotEvents()][source.length]

    assert.equal(fork.header.isSeeded, true)
    assert.equal(fork.header.parentSession, 'session-spike-scratch')
    assert.ok(fork.inheritedEventCount > 0, 'a fork seed is excluded from own history; the condensation seed is not')
    assert.equal((marker?.data as { inherited?: unknown } | undefined)?.inherited, true)
  })

  test('dropping marked material and renumbering stays legal and drops exactly that material', () => {
    const condensed = renumber(scratchEvents().filter((_event, index) => index !== 2))
    const carrier = openCarrier(condensed)
    const events = [...carrier.snapshotEvents()]

    assert.deepEqual(events.map(event => event.seq), [0, 1, 2, 3], 'renumbered events are contiguous again')
    assert.deepEqual(surfaceTexts(events), [KEEP_A, KEEP_B])
    assert.ok(!surfaceTexts(events).some(text => text.includes('REDLINE_DROPPED_7F3A')), 'the dropped paragraph never reaches the surface')
  })
})

describe('carrier seed spike: what the seed boundary refuses', () => {
  test('rejects a seed whose seqs are not contiguous from 0', () => {
    const gapped = scratchEvents().map((event): SessionEvent => (event.seq === 2 ? ({ ...event, seq: 3 } as SessionEvent) : event))
    assert.throws(() => openCarrier(gapped), /contiguous from 0/)
  })

  test('rejects a seed whose request header lost its route', () => {
    const headerless = scratchEvents().map((event): SessionEvent =>
      event.type === 'request/header'
        ? ({ ...event, data: { header: { config: {} }, reason: 'initial' } } as SessionEvent)
        : event,
    )
    assert.throws(() => openCarrier(headerless), /lacks provider\/model/)
  })

  test('rejects a seed event that is not losslessly JSON-serializable', () => {
    // Deliberately hostile: a structurally valid envelope whose payload carries
    // `undefined`, which the seed boundary must refuse rather than coerce.
    const tainted = scratchEvents().map((event): SessionEvent =>
      event.type === 'user/message'
        ? ({ ...event, data: { ...(event.data as object), content: [{ type: 'text', text: undefined }] } } as unknown as SessionEvent)
        : event,
    )
    assert.throws(() => openCarrier(tainted), /not losslessly JSON-serializable/)
  })
})

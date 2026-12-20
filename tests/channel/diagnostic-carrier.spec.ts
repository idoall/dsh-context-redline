/**
 * C12/C13 — 体检决定接入唯一的 manifest/carrier 路径（`docs/19` §6.4）。
 *
 * 这些断言全部走**真实**的宿主路由（和 tests/channel/carrier.spec.ts 同一套做法）：
 * 决定文件写在插件数据目录里，plan 与 start 都是真的 HTTP 调用。
 *
 * 两个最容易漂移的点各有一组专门断言：
 *   · **未接受的建议不能改变 delivery**：没有决定时旧行为逐字不变；stale 决定等于没有决定。
 *   · **确认后冻结**：确认后再改/弄坏决定文件，既不改已冻结的 `executionInput`，也不让恢复重新读决定。
 */

import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  applyDiagnosticDecision,
  diagnosticFileName,
  emptyDiagnosticDecisions,
  serializeDiagnosticDecisions,
  type DiagnosticDecisionFile,
} from '../../src/shared/redline-diagnostics'
import {
  authorizeCarrier,
  carrierConfigFingerprint,
  carrierContentFingerprint,
  carrierDecisionSnapshotFingerprint,
  createCarrierPreview,
  parseCarrierOperation,
} from '../../src/shared/redline-carrier'

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface SurfaceEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}

interface Ops {
  readonly sessionId: string
  readonly home: string
  readonly creates: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly sourceAgent: { readonly options: Record<string, unknown> }
  setSurface(events: readonly SurfaceEvent[], capturedThroughSeq: number | null): void
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'
const EDITED_USER = '用户改稿：只带这一版。'
const WORKSPACE_PATH = '/workspace/diagnostic-carrier-spec'
const USER_SEQ = 0
const ASSISTANT_SEQ = 1

function sourceEvents(): SurfaceEvent[] {
  return [
    { seq: USER_SEQ, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: ASSISTANT_SEQ, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]
}

/** 夹具期望值由 DSH 规范实现 `foldSurface` 计算（不复制生产折叠逻辑）。 */
function currentSurfaceOf(rawEvents: readonly SurfaceEvent[]): SurfaceEvent[] {
  const nodes = foldSurface(rawEvents as never).nodes
  return nodes.map(seq => rawEvents[seq]!)
}

function lastSeqOf(events: readonly SurfaceEvent[]): number {
  let seq = -1
  for (const event of events) if (event.seq > seq) seq = event.seq
  return seq
}

function textOfMessage(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const content = (value as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const first = content.at(0)
  return first !== null && typeof first === 'object' && typeof (first as { text?: unknown }).text === 'string'
    ? (first as { text: string }).text
    : undefined
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

async function boot(options: {
  readonly events?: readonly SurfaceEvent[]
  /** 真实形状：observeSession.events 返回全量原始日志，surface 由同源过滤得到。 */
  readonly rawEvents?: readonly SurfaceEvent[]
  /** 固定会话身份：跨两次捕获模拟同一会话的历史变化。 */
  readonly sessionId?: string
  readonly capturedThroughSeq?: number
  /** Omit `listEvents`: a hosted session whose turn boundary cannot be read. */
  readonly noBoundary?: boolean
} = {}): Promise<Ops & { channel: CapturedRoute }> {
  const home = mkdtempSync(join(tmpdir(), 'redline-diagnostic-carrier-'))
  homes.push(home)
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const followups: unknown[] = []
  // 承载会话自己的冷日志：`redline-session-control` 会在 followup 之后**冷读**它来证明
  // 首条消息真的落盘了。没有这本日志，真实契约就无法被这条 spec 走通。
  const carrierLogs = new Map<string, unknown[]>()
  const carrierAgents = new Map<string, unknown>()
  const rawLog: readonly SurfaceEvent[] = options.rawEvents !== undefined
    ? structuredClone(options.rawEvents)
    : options.events === undefined ? sourceEvents() : structuredClone(options.events)
  let surface: readonly SurfaceEvent[] = options.rawEvents !== undefined
    ? currentSurfaceOf(rawLog)
    : structuredClone(rawLog)
  let capturedThroughSeq: number | null = options.capturedThroughSeq
    ?? (options.rawEvents === undefined ? ASSISTANT_SEQ : lastSeqOf(rawLog))

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))

  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = createSession(ctx, options.sessionId as never)
  const sourceAgent = {
    options: { provider: 'provider-exact', model: 'model-exact', reasoningEffort: 'high' },
    session: { id: sourceSession.id, header: { cwd: WORKSPACE_PATH, agentPreset: 'preset-exact' } },
  }

  ctx.provide('sessionQuery', {
    ...(options.noBoundary === true ? {} : {
      async listEvents(id: string) {
        if (id !== sourceSession.id && !carrierLogs.has(id)) throw notFound()
        return [{ type: 'turn/start' }, { type: 'turn/end' }]
      },
    }),
    async readSurface(id: string) {
      if (id === sourceSession.id) {
        return { session: { id }, inheritedEventCount: 0, capturedThroughSeq, events: structuredClone(surface) }
      }
      if (carrierLogs.has(id)) {
        return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: null, events: structuredClone(carrierLogs.get(id) ?? []) }
      }
      throw notFound()
    },
    async readSession(id: string) {
      if (id === sourceSession.id) {
        return { session: { id }, events: structuredClone(surface).filter(event => event.type === 'tool/call') }
      }
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
    async readEvent(request: { sessionId: string; seq: number }) {
      const target = request.sessionId === sourceSession.id
        ? surface.find(event => event.seq === request.seq)
        : (carrierLogs.get(request.sessionId) ?? []).find(event => (event as { seq?: number }).seq === request.seq)
      return { session: { id: request.sessionId }, inheritedEventCount: 0, target, events: [], startSeq: request.seq, endSeq: request.seq }
    },
    // 体检捕获用的是**一个**观察 lease（`observeSession`），所以闭环 spec 必须按真实契约提供它。
    async observeSession(id: string) {
      if (id !== sourceSession.id) throw notFound()
      return {
        source: 'prepared' as const,
        header: { id },
        inheritedEventCount: 0,
        cursor: capturedThroughSeq,
        events: structuredClone(rawLog),
        [Symbol.dispose]() { return undefined },
      }
    },
  })
  ctx.provide('agentPresets', {
    async resolve(preset: string) { return { id: preset } },
    async mount(_agentCtx: unknown, preset: string) { return { id: preset } },
    composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
  })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return path === WORKSPACE_PATH ? { id: 'workspace-exact', path } : undefined },
    get(id: string) {
      return id === 'workspace-exact'
        ? { path: WORKSPACE_PATH, async attachSession() { return undefined } }
        : undefined
    },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('agents', {
    get(id: string) {
      if (id === sourceSession.id) return sourceAgent
      return carrierAgents.get(id)
    },
    async create(options: Record<string, unknown>) {
      creates.push(options)
      const id = String(options.sessionId)
      const setup = options.setup as (agentCtx: unknown) => Promise<void>
      await setup({ scope: 'carrier-created' })
      carrierLogs.set(id, [])
      const agent = {
        id,
        session: { id },
        options: options.agentOptions as Record<string, unknown>,
        ctx: { preset: String((options.meta as { agentPreset?: unknown }).agentPreset) },
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
        followup(message: unknown) {
          followups.push(message)
          agent.inbox.nextTurn.push(message)
          carrierLogs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      carrierAgents.set(id, agent)
      return { agent, async dispose() {} }
    },
    async resume() { throw new Error('this spec did not expect resume') },
  })
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')
  return {
    channel, sessionId: sourceSession.id, home, creates, followups, sourceAgent,
    setSurface(events, next) { surface = structuredClone(events); capturedThroughSeq = next },
  }
}

async function call(ops: Ops & { channel: CapturedRoute }, body: unknown): Promise<Record<string, unknown>> {
  const response = await ops.channel.fetch(new Request(`http://dsh.test${REDLINE_CHANNEL_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  assert.equal(response.status, 200)
  return await response.json() as Record<string, unknown>
}

function value(reply: Record<string, unknown>): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value as Record<string, unknown>
}

function code(reply: Record<string, unknown>): string {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return (reply.error as { code: string }).code
}

function plan(ops: Ops & { channel: CapturedRoute }): Promise<Record<string, unknown>> {
  return call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续完成当前任务' })
    .then(value)
}

/**
 * 决定文件必须用**体检捕获**（`diagnostic.read`）的版本写，因为 carrier.plan 的 stale 判定
 * 用的就是那一份观察。用别的指纹写出来的文件在 plan 眼里永远是 stale —— 这正是本 spec 要挡住
 * 的一种真实串接错误。
 */
async function readScope(ops: Ops & { channel: CapturedRoute }): Promise<{
  rulesVersion: string
  reportRevision: string
  surfaceFingerprint: string
  draftRevision: string
}> {
  const read = value(await call(ops, { op: 'diagnostic.read', sessionId: ops.sessionId }))
  const report = read.report as {
    rulesVersion: string
    reportRevision: string
    surfaceFingerprint: string
    draftRevision: string
  }
  return {
    rulesVersion: report.rulesVersion,
    reportRevision: report.reportRevision,
    surfaceFingerprint: report.surfaceFingerprint,
    draftRevision: report.draftRevision,
  }
}

async function writeDecisions(
  ops: Ops & { channel: CapturedRoute },
  build: (file: DiagnosticDecisionFile) => DiagnosticDecisionFile,
  override: Partial<{
    rulesVersion: string
    reportRevision: string
    surfaceFingerprint: string
    draftRevision: string
  }> = {},
): Promise<void> {
  const file = build(emptyDiagnosticDecisions(ops.sessionId, { ...await readScope(ops), ...override }))
  const dir = join(ops.home, REDLINE_DATA_DIR_NAME)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, diagnosticFileName(ops.sessionId)), serializeDiagnosticDecisions(file), 'utf8')
}

function eventKey(sessionId: string, seq: number, type: string): string {
  return `event:${sessionId}:${String(seq)}:${type}`
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('carrier plan wired to local diagnostic decisions', () => {
  test('with no decision file the preview is byte-identical to the pre-diagnostics behaviour', async () => {
    const ops = await boot()
    const preview = await plan(ops)
    assert.equal(preview.diagnosticRevision, '')
    assert.equal(preview.diagnosticStale, false)
    assert.deepEqual(preview.counts, { total: 2, carried: 2, edited: 0, deleted: 0, trimmed: 0, kept: 0 })
    const prompt = String(preview.prompt)
    assert.ok(prompt.includes(ORIGINAL_USER))
    assert.ok(prompt.includes(ORIGINAL_ASSISTANT))
    assert.deepEqual(preview.carriedSeqs, [USER_SEQ, ASSISTANT_SEQ])
  })

  test('an accepted trim removes exactly that row from delivery and is counted as effective', async () => {
    const ops = await boot()
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'),
      action: 'trim', findingId: 'f-large', ruleId: 'D02', reason: '大块文本，本次不迁移',
      decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const preview = await plan(ops)
    const prompt = String(preview.prompt)
    assert.equal(prompt.includes(ORIGINAL_USER), false, 'the trimmed row is not delivered')
    assert.ok(prompt.includes(ORIGINAL_ASSISTANT), 'every other row is untouched')
    assert.deepEqual(preview.counts, { total: 2, carried: 1, edited: 0, deleted: 0, trimmed: 1, kept: 0 })
    assert.notEqual(preview.diagnosticRevision, '', 'an effective decision is bound into the confirmation')
    assert.equal(preview.diagnosticStale, false)
    assert.deepEqual(preview.carriedSeqs, [ASSISTANT_SEQ])
  })

  test('a manual edit wins over an accepted trim, which is then not counted as effective', async () => {
    const ops = await boot()
    const saved = await call(ops, {
      op: 'draft.update', sessionId: ops.sessionId, seq: USER_SEQ,
      edit: { text: EDITED_USER, reasoning: '', isError: false },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    // 决定文件是用**没有草稿**的版本写的，所以这里必须按带草稿的版本重写 scope。
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'),
      action: 'trim', findingId: 'f-large', ruleId: 'D02', reason: '大块文本',
      decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const preview = await plan(ops)
    const prompt = String(preview.prompt)
    assert.ok(prompt.includes(EDITED_USER), 'the human edit is what gets delivered')
    assert.equal(prompt.includes(ORIGINAL_USER), false)
    assert.equal((preview.counts as { trimmed: number }).trimmed, 0, 'a trim overridden by an edit is not an effective trim')
    assert.equal((preview.counts as { edited: number }).edited, 1)
  })

  test('an explicit keep still loses to a delete, and never resurrects the row', async () => {
    const ops = await boot()
    const deleted = await call(ops, { op: 'draft.exclude', sessionId: ops.sessionId, seq: USER_SEQ, excluded: true })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'keep', decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const preview = await plan(ops)
    assert.equal(String(preview.prompt).includes(ORIGINAL_USER), false)
    assert.deepEqual(preview.counts, { total: 2, carried: 1, edited: 0, deleted: 1, trimmed: 0, kept: 0 })
  })

  test('a stale decision never trims and is reported as stale', async () => {
    const ops = await boot()
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'trim', findingId: 'f', ruleId: 'D02', reason: 'r', decidedAt: 't',
    }), { surfaceFingerprint: 'fp-from-an-older-surface' })

    const preview = await plan(ops)
    assert.ok(String(preview.prompt).includes(ORIGINAL_USER), 'a stale trim must not change delivery')
    assert.equal((preview.counts as { trimmed: number }).trimmed, 0)
    assert.equal(preview.diagnosticStale, true)
    assert.equal(preview.diagnosticRevision, '', 'a stale decision set is not bound as an effective revision')
  })

  test('a corrupt decision file refuses the plan instead of silently ignoring it', async () => {
    const ops = await boot()
    const dir = join(ops.home, REDLINE_DATA_DIR_NAME)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, diagnosticFileName(ops.sessionId)), '{ not json', 'utf8')
    const reply = await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续完成当前任务' })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticCorrupt)
  })
})

describe('carrier start is gated by the reviewed diagnostic revision', () => {
  test('a decision-only change after preview rejects the old confirmation', async () => {
    const ops = await boot()
    const reviewed = await plan(ops)
    // 只加一条 `dismiss`：它**不进** manifest，所以 manifestFingerprint 逐字不变，
    // 唯一变化就是决定版本。这样就能证明是诊断版本那道门在拒绝，而不是别的指纹。
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'dismiss',
      findingId: 'f-large', ruleId: 'D02', reason: '只是隐藏这条发现', decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const after = await plan(ops)
    assert.equal(after.manifestFingerprint, reviewed.manifestFingerprint, 'a dismiss must not move the manifest fingerprint')
    assert.notEqual(after.diagnosticRevision, reviewed.diagnosticRevision)

    const stale = await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: reviewed.draftRevision,
    })
    assert.equal(code(stale), REDLINE_ERROR.draftsChanged)
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.followups.length, 0)
  })

  test('a token minted without any decision is still accepted while no decision exists', async () => {
    const ops = await boot()
    const reviewed = await plan(ops)
    assert.equal(reviewed.diagnosticRevision, '')
    value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: reviewed.draftRevision,
    }))
    assert.equal(ops.creates.length, 1)
  })
})

describe('per-item decision audit (why an item did not travel)', () => {
  test('the plan lists every item and its destination; the ledger freezes that list', async () => {
    const ops = await boot()
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'trim',
      findingId: 'f-large', ruleId: 'D02', reason: 'D02:large-text', decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const preview = await plan(ops)
    const snapshot = preview.decisionSnapshot as { key: string; action: string; reason?: string }[]
    assert.equal(snapshot.length, 2, '每一条来源都有去向，不只是被排除的')
    const trimmed = snapshot.find(entry => entry.key === eventKey(ops.sessionId, USER_SEQ, 'user/message'))
    assert.equal(trimmed?.action, 'trimmed', '被接受裁剪的那一条要说是"被裁剪"')
    assert.equal(trimmed?.reason, 'D02:large-text', '而且带理由')
    const carried = snapshot.find(entry => entry.key === eventKey(ops.sessionId, ASSISTANT_SEQ, 'assistant/message'))
    assert.equal(carried?.action, 'keep')

    value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }))
    const names = readdirSync(join(ops.home, REDLINE_DATA_DIR_NAME)).filter(name => name.startsWith('redline-carrier-'))
    assert.equal(names.length, 1)
    const ledger = JSON.parse(readFileSync(join(ops.home, REDLINE_DATA_DIR_NAME, names[0]!), 'utf8')) as {
      executionInput: { decisionSnapshot: unknown; decisionSnapshotFingerprint: string }
    }
    assert.deepEqual(ledger.executionInput.decisionSnapshot, snapshot, '台账里冻结的就是审过的那份清单')
    assert.equal(
      ledger.executionInput.decisionSnapshotFingerprint,
      carrierDecisionSnapshotFingerprint(snapshot as never),
      '而且带确定性指纹，事后被改能查出来',
    )
  })

  test('a tampered or half-frozen snapshot is refused; a ledger without one still reads', async () => {
    const config = { agentPreset: 'p', provider: 'pr', model: 'm', reasoningEffort: 'high', inheritedFrom: 'source-session-explicit-config' }
    const snapshot = [
      { key: 'event:s:11:user/message', action: 'trimmed' as const, reason: 'D02:large-text' },
      { key: 'event:s:12:assistant/message', action: 'keep' as const },
    ]
    const build = (executionInput: Record<string, unknown>) => {
      const preview = createCarrierPreview({
        opId: 'op-audit', carrierId: 'session-redline-audit', mainSessionId: 's',
        plannedTitle: 't', surfaceAsOfSeq: 1, surfaceFingerprint: 'f', manifestFingerprint: 'm',
        promptRequestId: 'p', returnRequestId: 'r',
        previewExecutionInput: executionInput as never,
      })
      return authorizeCarrier(preview, {
        userConfirmedAt: 't', manifestFingerprint: 'm',
        configFingerprint: carrierConfigFingerprint(config),
        sourceSessionId: 's', returnSessionId: 's',
      }, executionInput as never)
    }
    const base = {
      deliveryContent: '正文', contentFingerprint: carrierContentFingerprint('正文'),
      workspaceId: 'w', cwd: '/w', confirmedConfig: config,
      attachments: [] as { id: string; fingerprint: string }[],
    }

    // 有快照 + 指纹：可读。
    const good = build({ ...base, decisionSnapshot: snapshot, decisionSnapshotFingerprint: carrierDecisionSnapshotFingerprint(snapshot) })
    assert.equal(parseCarrierOperation(JSON.stringify(good), 'op-audit').ok, true)

    // 快照被改（action 换成别的）但指纹没跟着改：必须拒绝。
    const tampered = JSON.parse(JSON.stringify(good)) as { executionInput: { decisionSnapshot: { action: string }[] } }
    tampered.executionInput.decisionSnapshot[0]!.action = 'keep'
    assert.equal(parseCarrierOperation(JSON.stringify(tampered), 'op-audit').ok, false)

    // 只有快照、没有指纹（或反过来）：形状不自洽，拒绝。
    const half = build({ ...base, decisionSnapshot: snapshot })
    assert.equal(parseCarrierOperation(JSON.stringify(half), 'op-audit').ok, false)

    // 老台账（完全没有这两个字段）必须照旧可读。
    const legacy = build(base)
    assert.equal(parseCarrierOperation(JSON.stringify(legacy), 'op-audit').ok, true)
  })
})

describe('carrier freeze and recovery never re-run diagnostics', () => {
  test('corrupting or removing the decision file after confirmation cannot change the frozen input', async () => {
    const ops = await boot()
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'trim',
      findingId: 'f-large', ruleId: 'D02', reason: '大块文本', decidedAt: '2026-10-17T00:00:00.000Z',
    }))
    const reviewed = await plan(ops)
    const frozenPrompt = String(reviewed.prompt)
    assert.equal(frozenPrompt.includes(ORIGINAL_USER), false)

    const request = {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: reviewed.draftRevision,
    }
    const started = value(await call(ops, request))
    assert.equal(started.prompt, frozenPrompt)
    assert.equal(textOfMessage(ops.followups[0]), frozenPrompt)

    // 确认之后再动决定文件：弄坏、再删掉。
    const decisionPath = join(ops.home, REDLINE_DATA_DIR_NAME, diagnosticFileName(ops.sessionId))
    await writeFile(decisionPath, '{ destroyed', 'utf8')
    const replayAfterCorrupt = value(await call(ops, request))
    assert.equal(replayAfterCorrupt.carrierId, started.carrierId)
    assert.equal(replayAfterCorrupt.prompt, frozenPrompt)

    rmSync(decisionPath, { force: true })
    const replayAfterDelete = value(await call(ops, request))
    assert.equal(replayAfterDelete.prompt, frozenPrompt)
    assert.equal(ops.creates.length, 1, 'recovery replays the frozen operation instead of rebuilding it')
    assert.equal(ops.followups.length, 1)
  })

  test('an old ledger without a diagnostic revision still parses and stays readable', async () => {
    const config = { agentPreset: 'p', provider: 'pr', model: 'm', reasoningEffort: 'high', inheritedFrom: 'source-session-explicit-config' }
    const legacyInput = {
      deliveryContent: '旧账本正文',
      contentFingerprint: carrierContentFingerprint('旧账本正文'),
      workspaceId: 'w',
      cwd: '/w',
      confirmedConfig: config,
      attachments: [] as { id: string; fingerprint: string }[],
    }
    const preview = createCarrierPreview({
      opId: 'op-legacy', carrierId: 'session-redline-legacy', mainSessionId: 's-legacy',
      plannedTitle: 't', surfaceAsOfSeq: 1, surfaceFingerprint: 'f', manifestFingerprint: 'm',
      promptRequestId: 'p', returnRequestId: 'r', previewExecutionInput: legacyInput,
    })
    const authorized = authorizeCarrier(preview, {
      userConfirmedAt: 't', manifestFingerprint: 'm',
      configFingerprint: carrierConfigFingerprint(config),
      sourceSessionId: 's-legacy', returnSessionId: 's-legacy',
    }, legacyInput)
    assert.equal('diagnosticRevision' in legacyInput, false, 'the legacy execution input really has no such field')
    const parsed = parseCarrierOperation(JSON.stringify(authorized), 'op-legacy')
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    if (parsed.ok) assert.equal(parsed.operation.executionInput?.diagnosticRevision, undefined)
  })
})

// ── docs/20 §6 的闭环验收 ───────────────────────────────────────────────────
//
// 一条**真正**的通路：宿主体检报告 → 用户明确接受一条裁剪 → 唯一的 manifest
// 合并算法 → 确认创建 → 恢复。前面每个环节都有各自的卡，这一条把它们串起来，
// 证明"读→发现→人工决定→plan→confirm→恢复"不是四段互不相通的实现。

describe('closed loop: read → decide → plan → confirm → recovery', () => {
  test('one human-accepted trim travels from the report into the frozen delivery', async () => {
    // 8193 个 Unicode 码点：D02 的分界点以上（8192 不触发）。
    const LONG = '长'.repeat(8193)
    const ops = await boot({
      events: [
        { seq: USER_SEQ, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: LONG }] } },
        { seq: ASSISTANT_SEQ, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
      ],
      capturedThroughSeq: ASSISTANT_SEQ,
    })

    // ① 读：体检是只读的，报告里出现 D02 条目，且没有自认不完整。
    const read = value(await call(ops, { op: 'diagnostic.read', sessionId: ops.sessionId }))
    const report = read.report as {
      reportRevision: string
      incomplete: boolean
      findings: { id: string; ruleId: string; kind: string; sourceKeys: string[]; actions: string[] }[]
    }
    assert.equal(report.incomplete, false)
    const large = report.findings.find(finding => finding.ruleId === 'D02')
    assert.ok(large !== undefined, `no D02 finding: ${JSON.stringify(report.findings.map(f => f.kind))}`)
    assert.ok(large.actions.includes('trim'), 'D02 is the case that may be trimmed per item')
    assert.deepEqual(large.sourceKeys, [eventKey(ops.sessionId, USER_SEQ, 'user/message')])

    // ② 人工决定：确认前没有任何东西被写进 delivery。
    const beforeDecide = await plan(ops)
    assert.equal(String(beforeDecide.prompt).includes(LONG), true, 'an unaccepted finding must not change delivery')
    assert.equal((beforeDecide.counts as { trimmed: number }).trimmed, 0)

    const decisionsRevision = (read.decisions as { revision: number }).revision
    const decided = value(await call(ops, {
      op: 'diagnostic.decide',
      sessionId: ops.sessionId,
      expectedDecisionRevision: decisionsRevision,
      reportRevision: report.reportRevision,
      action: 'trim',
      findingId: large.id,
      sourceKey: { kind: 'event', sourceSessionId: ops.sessionId, seq: USER_SEQ, type: 'user/message' },
    }))
    assert.equal((decided.decisions as { counts: { trim: number } }).counts.trim, 1)

    // ③ plan：唯一那套合并算法把这条裁掉，并且确认 token 记住了所审的决定版本。
    const preview = await plan(ops)
    assert.equal(String(preview.prompt).includes(LONG), false, 'the accepted trim removes exactly that row')
    assert.ok(String(preview.prompt).includes(ORIGINAL_ASSISTANT), 'the other row still travels')
    assert.equal((preview.counts as { trimmed: number }).trimmed, 1)
    assert.equal((preview.counts as { carried: number }).carried, 1)
    assert.notEqual(preview.diagnosticRevision, '', 'the reviewed decision revision is bound into the token')

    // ④ confirm：投递字节等于审过的预览字节。
    const started = value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }))
    assert.equal(started.prompt, preview.prompt)
    assert.equal(textOfMessage(ops.followups[0]), preview.prompt)
    assert.equal(ops.creates.length, 1)

    // ⑤ 恢复：此后决定文件再变（甚至坏掉）都改不动已冻结的输入，也不重跑诊断。
    const decisionPath = join(ops.home, REDLINE_DATA_DIR_NAME, diagnosticFileName(ops.sessionId))
    await writeFile(decisionPath, '{ destroyed', 'utf8')
    const replay = value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }))
    assert.equal(replay.prompt, preview.prompt)
    assert.equal(textOfMessage(ops.followups[0]), preview.prompt)
    assert.equal(ops.creates.length, 1, 'recovery replays the frozen operation instead of rebuilding it')
    assert.equal(ops.followups.length, 1)
  })
  test('an accepted trim stays effective when the raw log carries shadowed old events, even if that history changes', async () => {
    const LONG = '长'.repeat(8193)
    const OLD_USER_SEQ = 3
    const OLD_ASSISTANT_SEQ = 4
    const oldHistory = (label: string): SurfaceEvent[] => [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'file', name: 'old.pdf' }, { type: 'text', text: label }] } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '旧'.repeat(9000) }] } },
      { seq: 2, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1], data: { content: [{ type: 'text', text: '压缩摘要' }] } },
      { seq: OLD_USER_SEQ, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: LONG }] } },
      { seq: OLD_ASSISTANT_SEQ, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
    ]
    const SESSION_ID = 'test-session-shadowed-history'
    const first = await boot({ sessionId: SESSION_ID, rawEvents: oldHistory('旧附件版本 A'), capturedThroughSeq: OLD_ASSISTANT_SEQ })
    const read = value(await call(first, { op: 'diagnostic.read', sessionId: first.sessionId }))
    const report = read.report as {
      reportRevision: string
      incomplete: boolean
      readOnly: boolean
      counts: { entries: number }
      findings: { id: string; ruleId: string; kind: string; sourceKeys: string[]; actions: string[] }[]
      migrationBlockers: unknown[]
    }
    assert.equal(report.incomplete, false)
    assert.equal(report.readOnly, false)
    assert.equal(report.counts.entries, 3, 'only current-surface rows enter the report')
    assert.deepEqual(report.migrationBlockers, [], 'the shadowed old attachment is not a blocker')
    const large = report.findings.find(finding => finding.ruleId === 'D02')
    assert.ok(large !== undefined, JSON.stringify(report.findings.map(finding => finding.id)))
    assert.deepEqual(large.sourceKeys, [eventKey(first.sessionId, OLD_USER_SEQ, 'user/message')])
    const decided = value(await call(first, {
      op: 'diagnostic.decide',
      sessionId: first.sessionId,
      expectedDecisionRevision: (read.decisions as { revision: number }).revision,
      reportRevision: report.reportRevision,
      action: 'trim',
      findingId: large.id,
      sourceKey: { kind: 'event', sourceSessionId: first.sessionId, seq: OLD_USER_SEQ, type: 'user/message' },
    }))
    assert.equal((decided.decisions as { counts: { trim: number } }).counts.trim, 1)

    // 影子化历史内容变了、当前 surface 与 cursor 不变：旧事件指纹不得让决定 stale。
    const second = await boot({ sessionId: SESSION_ID, rawEvents: oldHistory('旧附件版本 B，完全不同的历史正文'), capturedThroughSeq: OLD_ASSISTANT_SEQ })
    const decisionFile = readFileSync(join(first.home, REDLINE_DATA_DIR_NAME, diagnosticFileName(first.sessionId)), 'utf8')
    await mkdir(join(second.home, REDLINE_DATA_DIR_NAME), { recursive: true })
    await writeFile(join(second.home, REDLINE_DATA_DIR_NAME, diagnosticFileName(second.sessionId)), decisionFile, 'utf8')
    const after = value(await call(second, { op: 'diagnostic.read', sessionId: second.sessionId }))
    assert.equal((after.decisions as { stale: boolean }).stale, false, 'shadowed history must not make the decision stale')
    const preview = await plan(second)
    assert.equal(String(preview.prompt).includes(LONG), false, 'the accepted trim still removes the current row')
    assert.ok(String(preview.prompt).includes('压缩摘要'))
    assert.equal((preview.counts as { trimmed: number }).trimmed, 1)
    assert.equal(preview.diagnosticStale, false)
  })
})

// ── 对抗式审查 D1 / D2 的回归断言 ───────────────────────────────────────────
//
// D1：一个**在进程中托管、但轮次边界读不出来**的会话，连普通草稿都不许写；体检必须沿用
//     同一条门禁，否则它会成为唯一一个能在"轮次未闭合"的会话上接受裁剪的入口。
// D2：rulesVersion 变化必须是"旧决定整体 stale（可查看/清除、不影响投递）"，不是"文件损坏"。

describe('review regressions: the write gate and a changed rulesVersion', () => {
  test('D1: an unreadable turn boundary is read-only and refuses every local write', async () => {
    const LONG = '长'.repeat(8193)
    const ops = await boot({
      noBoundary: true,
      events: [
        { seq: USER_SEQ, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: LONG }] } },
        { seq: ASSISTANT_SEQ, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
      ],
      capturedThroughSeq: ASSISTANT_SEQ,
    })
    const read = value(await call(ops, { op: 'diagnostic.read', sessionId: ops.sessionId }))
    const report = read.report as {
      readOnly: boolean
      turnKnown?: boolean
      incomplete: boolean
      reportRevision: string
      findings: { id: string; ruleId: string; actions: string[] }[]
    }
    assert.equal(report.turnKnown, false, 'the boundary could not be read')
    assert.equal(report.readOnly, true, 'so the report is read-only even though coverage is complete')
    assert.equal(report.incomplete, false, 'an unreadable boundary is not a coverage problem')
    const large = report.findings.find(finding => finding.ruleId === 'D02')
    assert.ok(large !== undefined)
    assert.equal(large.actions.includes('trim'), false, 'a guaranteed-refused action must not be offered')

    const refused = await call(ops, {
      op: 'diagnostic.decide',
      sessionId: ops.sessionId,
      expectedDecisionRevision: (read.decisions as { revision: number }).revision,
      reportRevision: report.reportRevision,
      action: 'trim',
      findingId: large.id,
      sourceKey: { kind: 'event', sourceSessionId: ops.sessionId, seq: USER_SEQ, type: 'user/message' },
    })
    assert.equal(code(refused), REDLINE_ERROR.notLive, 'the same refusal the draft gate gives for !known')

    // 并且**零写**：没有决定文件被造出来。
    assert.equal(existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, diagnosticFileName(ops.sessionId))), false)
    const after = value(await call(ops, { op: 'diagnostic.read', sessionId: ops.sessionId }))
    assert.equal((after.decisions as { entries: unknown[] }).entries.length, 0)
  })

  test('D2: a decision file written under older rules is stale, not a corrupt preview', async () => {
    const ops = await boot()
    await writeDecisions(ops, file => applyDiagnosticDecision(file, {
      key: eventKey(ops.sessionId, USER_SEQ, 'user/message'), action: 'trim',
      findingId: 'f-large', ruleId: 'D02', reason: 'r', decidedAt: 't',
    }), { rulesVersion: 'd0' })

    // 旧决定必须仍然可见（可查看/可清除），并且**不影响投递**。
    const read = value(await call(ops, { op: 'diagnostic.read', sessionId: ops.sessionId }))
    assert.equal((read.decisions as { stale: boolean }).stale, true)
    assert.equal((read.decisions as { entries: unknown[] }).entries.length, 1, 'the older entry stays viewable')

    const preview = await plan(ops)
    assert.equal(String(preview.prompt).includes(ORIGINAL_USER), true, 'an old-rules decision must not trim')
    assert.equal((preview.counts as { trimmed: number }).trimmed, 0)
    assert.equal(preview.diagnosticStale, true)
    assert.equal(preview.diagnosticRevision, '')
  })
})

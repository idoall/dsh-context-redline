import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { createRedlineCarrierStore } from '../../src/host/redline-carrier-store'
import { recoverCarrierOperation } from '../../src/host/redline-carrier-recovery'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface SurfaceEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
}

interface CarrierAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly options: Record<string, unknown>
  readonly ctx: { readonly preset: string }
  readonly inbox: { readonly nextTurn: unknown[]; readonly nextStep: unknown[] }
  followup(message: unknown): void
}

interface CarrierOps {
  readonly ctx: Context
  readonly channel: CapturedRoute
  readonly sessionId: string
  /** The isolated harness home (`dshHomePath` points inside it). */
  readonly home: string
  readonly creates: Record<string, unknown>[]
  readonly resumes: Record<string, unknown>[]
  readonly mounts: { receiver: unknown; agentCtx: unknown; preset: string }[]
  readonly attachments: string[]
  readonly workspaceCreates: { readonly path: string; readonly name?: string }[]
  /** Every Host directory move a worktree run performed, in call order. */
  readonly workingDirectorySets: { readonly agent: unknown; readonly path: string }[]
  /** Every `worktrees.create` request the host service received, in call order. */
  readonly worktreeRequests: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly flushes: unknown[]
  readonly sourceAgent: {
    readonly options: Record<string, unknown>
    readonly session: { readonly id: string; readonly header: { readonly cwd: string; readonly agentPreset: string } }
  }
  setSurface(events: readonly SurfaceEvent[], capturedThroughSeq: number | null): void
  /** Arm the result the fake `worktrees.create` answers with. */
  setCreatedWorktree(created: {
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  }): void
  /** The `plugin:worktree/created` records this session log already carries. */
  setSessionCreatedWorktrees(records: readonly {
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  }[]): void
  readonly runtimeContexts: Record<string, unknown>[]
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const exec = promisify(execFile)

const ORIGINAL_USER = '用户原话：保留完整上下文。'
const ORIGINAL_ASSISTANT = '助手原话：逐字执行并报告结果。'
const EDITED_USER = '用户改稿：只带这一版。'
const WORKSPACE_PATH = '/workspace/carrier-route-spec'

function textOfMessage(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const content = (value as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const first = content.at(0)
  return first !== null && typeof first === 'object' && typeof (first as { text?: unknown }).text === 'string'
    ? (first as { text: string }).text
    : undefined
}

function requestIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const source = (value as { source?: unknown }).source
  return source !== null && typeof source === 'object' && typeof (source as { rpcId?: unknown }).rpcId === 'string'
    ? (source as { rpcId: string }).rpcId
    : undefined
}

function messageIdOf(value: unknown): string | undefined {
  return value !== null && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
    ? (value as { id: string }).id
    : undefined
}

function sourceEvents(): SurfaceEvent[] {
  return [
    { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: ORIGINAL_USER }] } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ORIGINAL_ASSISTANT }] } } },
  ]
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

async function boot(
  workspacePath = WORKSPACE_PATH,
  sourceCwd = workspacePath,
  withWorkingDirectory = true,
  options: { readonly worktrees?: boolean } = {},
): Promise<CarrierOps> {
  const home = mkdtempSync(join(tmpdir(), 'redline-carrier-route-'))
  homes.push(home)
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const creates: Record<string, unknown>[] = []
  const resumes: Record<string, unknown>[] = []
  const mounts: { receiver: unknown; agentCtx: unknown; preset: string }[] = []
  const attachments: string[] = []
  const workspaceCreates: { readonly path: string; readonly name?: string }[] = []
  const workingDirectorySets: { readonly agent: unknown; readonly path: string }[] = []
  const worktreeRequests: Record<string, unknown>[] = []
  let createdWorktree: {
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  } | undefined
  let sessionCreatedWorktrees: readonly {
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  }[] = []
  let workingDirectoryCurrent: string | undefined
  const followups: unknown[] = []
  const flushes: unknown[] = []
  const carrierAgents = new Map<string, CarrierAgent>()
  const carrierLogs = new Map<string, unknown[]>()
  const runtimeContexts: Record<string, unknown>[] = []
  let surface: readonly SurfaceEvent[] = sourceEvents()
  let capturedThroughSeq: number | null = 12

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))

  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = createSession(ctx, )
  const sourceAgent = {
    options: { provider: 'provider-exact', model: 'model-exact', reasoningEffort: 'high' },
    session: { id: sourceSession.id, header: { cwd: sourceCwd, agentPreset: 'preset-exact' } },
  }

  ctx.provide('sessionQuery', {
    async listEvents(id: string) {
      if (id !== sourceSession.id) throw notFound()
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      if (id !== sourceSession.id) throw notFound()
      return {
        session: { id },
        inheritedEventCount: 0,
        capturedThroughSeq,
        events: structuredClone(surface),
      }
    },
    async readSession(id: string) {
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
    async readEvent(request: { sessionId: string; seq: number }) {
      const target = request.sessionId === sourceSession.id ? surface.find(event => event.seq === request.seq) : undefined
      return { session: { id: request.sessionId }, inheritedEventCount: 0, target, events: [], startSeq: request.seq, endSeq: request.seq }
    },
    // A DSH checkout is recorded in the session's own log (`plugin:worktree/created`),
    // which is how a retry/replay finds it without a guard ledger.
    async observeSession() {
      return {
        events: sessionCreatedWorktrees.map(created => ({
          ignorable: true,
          type: 'plugin:worktree/created',
          data: { worktree: created },
        })),
      }
    },
  })

  if (options.worktrees === true) {
    ctx.provide('worktrees', {
      async create(_agent: unknown, request?: Record<string, unknown>) {
        worktreeRequests.push({ ...(request ?? {}) })
        if (createdWorktree === undefined) throw new Error('the spec did not arm a worktree result')
        return createdWorktree
      },
    })
  }

  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-exact', name: 'Exact Provider' }, { id: 'provider-alt', name: 'Alternate Provider' }] },
    async listModels(provider: string) {
      return provider === 'provider-alt'
        ? [{ provider, id: 'model-alt', name: 'Alternate Model' }]
        : [{ provider, id: 'model-exact', name: 'Exact Model' }]
    },
    async resolveModelInfo(provider: string, model: string) {
      if (provider === 'provider-alt' && model === 'model-alt') {
        return { provider, id: model, name: 'Alternate Model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } }
      }
      if (provider === 'provider-exact' && model === 'model-exact') return { provider, id: model, name: 'Exact Model' }
      throw new Error('unknown model')
    },
  })

  ctx.provide('agentPresets', {
    async resolve(preset: string) { return { id: preset } },
    async mount(agentCtx: unknown, preset: string) {
      mounts.push({ receiver: this, agentCtx, preset })
      return { id: preset }
    },
    composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
  })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) {
      return path === workspacePath ? { id: 'workspace-exact', path } : undefined
    },
    get(id: string) {
      if (id !== 'workspace-exact') return undefined
      return {
        path: workspacePath,
        async attachSession(sessionId: string) { attachments.push(sessionId) },
      }
    },
    async create(path: string, name?: string) {
      workspaceCreates.push({ path, ...(name === undefined ? {} : { name }) })
      return { id: `workspace-extra-${workspaceCreates.length}`, path }
    },
  })
  // Mounted by `dsh-base`; a worktree run enters its checkout through it instead
  // of pointing the session header (and its sidebar group) at the run directory.
  if (withWorkingDirectory) {
    ctx.provide('workingDirectory', {
      get() { return workingDirectoryCurrent },
      async set(agent: unknown, path: string) {
        workingDirectorySets.push({ agent, path })
        workingDirectoryCurrent = path
        return path
      },
    })
  }
  ctx.provide('sessionTitle', { rename() { return undefined } })
  const systemPrompt = { context(contribution: Record<string, unknown>) { runtimeContexts.push(contribution); return () => {} } }
  ctx.provide('systemPrompt', systemPrompt)
  ctx.provide('agents', {
    get(id: string) {
      if (id === sourceSession.id) return sourceAgent
      return carrierAgents.get(id)
    },
    async create(options: Record<string, unknown>) {
      creates.push(options)
      const id = String(options.sessionId)
      const meta = options.meta as { agentPreset?: unknown }
      const agent: CarrierAgent = {
        id,
        session: { id },
        options: options.agentOptions as Record<string, unknown>,
        ctx: { preset: String(meta.agentPreset) },
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: unknown) {
          followups.push(message)
          agent.inbox.nextTurn.push(message)
          carrierLogs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      carrierLogs.set(id, [])
      const setup = options.setup
      assert.equal(typeof setup, 'function')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)({ scope: 'carrier-created', systemPrompt }, agent)
      carrierAgents.set(id, agent)
      return { agent, async dispose() {} }
    },
    async resume(options: Record<string, unknown>) {
      resumes.push(options)
      throw new Error('carrier route spec did not expect resume')
    },
  })

  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async (session: unknown) => { flushes.push(session); return true }

  await ctx.plugin(plugin, {} as never)
  const channel = routes.find(route => route.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(channel !== undefined, 'the real host plugin registered its redline route')
  return {
    ctx,
    channel,
    sessionId: sourceSession.id,
    home,
    creates,
    resumes,
    mounts,
    attachments,
    workspaceCreates,
    workingDirectorySets,
    worktreeRequests,
    followups,
    flushes,
    sourceAgent,
    runtimeContexts,
    setCreatedWorktree(created) { createdWorktree = created },
    setSessionCreatedWorktrees(records) { sessionCreatedWorktrees = records },
    setSurface(events, nextCapturedThroughSeq) {
      surface = structuredClone(events)
      capturedThroughSeq = nextCapturedThroughSeq
    },
  }
}

async function call(ops: CarrierOps, body: unknown): Promise<Record<string, unknown>> {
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

async function plan(ops: CarrierOps, humanTask = '继续完成当前任务', anchor?: string): Promise<Record<string, unknown>> {
  return value(await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask, ...(anchor === undefined ? {} : { anchor }) }))
}

async function saveUserEdit(ops: CarrierOps, text: string): Promise<void> {
  const reply = await call(ops, {
    op: 'draft.update',
    sessionId: ops.sessionId,
    seq: 11,
    edit: { text, reasoning: '', isError: false },
  })
  assert.equal(reply.ok, true, JSON.stringify(reply))
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('carrier.plan through the real host plugin route', () => {
  test('preview reads the current model selection, not stale startup options', async () => {
    const ops = await boot()
    Object.assign(ops.sourceAgent, { model: { current: () => ({ provider: 'provider-alt', model: 'model-alt' }) } })
    const preview = await plan(ops)
    assert.deepEqual(preview.config, { agentPreset: 'preset-exact', provider: 'provider-alt', model: 'model-alt' })
    assert.equal(ops.sourceAgent.options.reasoningEffort, 'high', 'source options are never mutated')
    assert.equal(ops.creates.length, 0)
  })

  test('preview uses the selected preset rather than the immutable creation header', async () => {
    const ops = await boot()
    Object.assign(ops.ctx.get('agentPresets') as object, { presetForSession: () => 'preset-selected' })
    const preview = await plan(ops)
    assert.equal((preview.config as { agentPreset: string }).agentPreset, 'preset-selected')
    assert.equal(ops.sourceAgent.session.header.agentPreset, 'preset-exact')
    assert.equal(ops.creates.length, 0)
  })

  test('an unresolved authoritative preset never revives the creation preset', async () => {
    const ops = await boot()
    Object.assign(ops.ctx.get('agentPresets') as object, { presetForSession: () => null })
    const response = await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: 'check' })
    assert.equal(response.ok, false)
    assert.equal(ops.creates.length, 0)
  })

  test('an unavailable current selection does not fall back to stale options', async () => {
    const ops = await boot()
    Object.assign(ops.sourceAgent, { model: { current: () => undefined } })
    const response = await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: 'check' })
    assert.equal(response.ok, false)
    assert.equal(ops.creates.length, 0)
  })

  test('returns one opaque confirmation token, exactly five items, and a full role-labelled prompt', async () => {
    const ops = await boot()
    const preview = await plan(ops)
    assert.equal((preview.items as unknown[]).length, 5)
    assert.equal(typeof preview.draftRevision, 'string')
    assert.ok(String(preview.draftRevision).length > 40, 'confirmation is an opaque nontrivial token')
    assert.equal(String(preview.draftRevision).includes('redline-op-'), false, 'wire token does not expose operation identity')
    const prompt = String(preview.prompt)
    assert.ok(prompt.includes(ORIGINAL_USER), 'full user text is present')
    assert.ok(prompt.includes(ORIGINAL_ASSISTANT), 'full assistant text is present')
    assert.ok(prompt.includes('原角色：user'), 'user role is preserved as an explicit source label')
    assert.ok(prompt.includes('原角色：assistant'), 'assistant role is preserved as an explicit source label')
    assert.deepEqual(preview.carriedSeqs, [11, 12])
    assert.equal(ops.creates.length, 0, 'preview is read-only')
  })

  test('an empty source session still plans a human-only zero-history carrier', async () => {
    const ops = await boot()
    ops.setSurface([], null)
    const preview = await plan(ops, '只执行这句任务')
    assert.equal(preview.prompt, '只执行这句任务')
    assert.deepEqual(preview.carriedSeqs, [])
  })

  test('lists selectable models and reasoning efforts without changing the source session', async () => {
    const ops = await boot()
    const reply = value(await call(ops, { op: 'carrier.models' }))
    assert.deepEqual(reply.models, [
      { provider: 'provider-exact', providerName: 'Exact Provider', model: 'model-exact', modelName: 'Exact Model', efforts: [] },
      { provider: 'provider-alt', providerName: 'Alternate Provider', model: 'model-alt', modelName: 'Alternate Model', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
    ])
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.followups.length, 0)
  })

  test('a source message with text plus image keeps its text and clearly reports the omitted image', async () => {
    const ops = await boot()
    ops.setSurface([
      { seq: 21, type: 'user/message', data: { content: [
        { type: 'text', text: '保留这段图片说明' },
        { type: 'image', attachment: { attachmentId: 'image-1', mediaType: 'image/png', bytes: 12, width: 1, height: 1 } },
      ] } },
    ], 21)
    const preview = await plan(ops, '继续处理')
    assert.ok(String(preview.prompt).includes('保留这段图片说明'))
    assert.ok((preview.items as { label: string; text: string }[]).some(item => item.text.includes('图片 1 个未迁移')))
    assert.equal(ops.creates.length, 0)
  })

  test('a locally deleted row is completely absent from delivery text', async () => {
    const ops = await boot()
    const deleted = await call(ops, { op: 'draft.exclude', sessionId: ops.sessionId, seq: 11, excluded: true })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    const preview = await plan(ops)
    const prompt = String(preview.prompt)
    assert.equal(prompt.includes(ORIGINAL_USER), false)
    assert.equal(prompt.includes('#11'), false)
    assert.equal(prompt.includes('不要采用'), false)
    assert.deepEqual(preview.excludedSeqs, [11])
    assert.deepEqual(preview.carriedSeqs, [12])
  })
})

describe('carrier.start through the real host plugin route', () => {
  test('creates the exact ordinary root, mounts its preset, attaches its workspace, and sends the frozen preview bytes', async () => {
    const ops = await boot()
    const preview = await plan(ops)
    const prompt = String(preview.prompt)
    const started = value(await call(ops, {
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }))

    assert.equal(ops.creates.length, 1)
    const create = ops.creates[0]!
    assert.deepEqual(Object.keys(create).sort(), ['agentOptions', 'meta', 'sessionId', 'setup'])
    for (const forbidden of ['parent', 'parentSession', 'seed', 'origin']) assert.equal(Object.hasOwn(create, forbidden), false, forbidden)
    assert.deepEqual(create.meta, { cwd: WORKSPACE_PATH, agentPreset: 'preset-exact' })
    assert.deepEqual(create.agentOptions, ops.sourceAgent.options)
    assert.equal(ops.resumes.length, 0)
    assert.equal(ops.mounts.length, 1)
    assert.equal(ops.mounts[0]!.preset, 'preset-exact')
    assert.deepEqual(ops.attachments, [started.carrierId])
    assert.equal(ops.followups.length, 1)
    assert.equal(textOfMessage(ops.followups[0]), prompt, 'delivered bytes equal the reviewed preview')
    assert.equal(started.prompt, prompt)
    assert.equal(started.via, 'ordinary-session')
    assert.equal(ops.flushes.length, 1)
  })

  test('freezes the edited final bytes and selected model only into the new session', async () => {
    const ops = await boot()
    const preview = await plan(ops, '原任务')
    const finalText = '用户直接编辑后的完整第一句话\n不再重新拼接'
    const started = value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '原任务',
      confirmationToken: preview.draftRevision, finalText,
      config: { provider: 'provider-alt', model: 'model-alt', reasoningEffort: 'high' },
    }))
    assert.equal(started.prompt, finalText)
    assert.equal(textOfMessage(ops.followups[0]), finalText)
    assert.deepEqual(ops.creates[0]?.agentOptions, { provider: 'provider-alt', model: 'model-alt', reasoningEffort: 'high' })
    assert.deepEqual(ops.sourceAgent.options, { provider: 'provider-exact', model: 'model-exact', reasoningEffort: 'high' }, 'source session config is untouched')
  })

  test('大量历史正文逐字投递：大文档不截断，尾部标记仍在', async () => {
    const ops = await boot()
    const head = '开头标记-BEGIN\n'
    const body = '这是一段需要逐字带过去的大文档内容。'.repeat(20_000)
    const tail = '\n尾部标记-END'
    ops.setSurface([
      { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: `${head}${body}${tail}` }] } },
    ], 11)
    const preview = await plan(ops)
    const prompt = String(preview.prompt)
    assert.ok(prompt.includes(head), '开头标记必须保留')
    assert.ok(prompt.includes(tail), '尾部标记必须保留（只截开头会丢掉它）')
    assert.ok(prompt.includes(body), '正文必须逐字完整')
    assert.ok(prompt.length >= body.length)
    value(await call(ops, {
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }))
    const delivered = String(textOfMessage(ops.followups[0]))
    assert.equal(delivered, prompt, '投递字节必须等于已确认预览')
    assert.ok(delivered.includes(tail), '投递后尾部标记仍在')
  })

  test('a model-default reasoning selection freezes the adapter default before the root is created', async () => {
    const ops = await boot()
    const preview = await plan(ops, '默认推理档')
    await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '默认推理档',
      confirmationToken: preview.draftRevision, finalText: '最终全文',
      config: { provider: 'provider-alt', model: 'model-alt' },
    })
    assert.deepEqual(ops.creates[0]?.agentOptions, { provider: 'provider-alt', model: 'model-alt', reasoningEffort: 'low' })
  })

  test('refuses an unavailable model or reasoning effort before creating a session', async () => {
    for (const config of [
      { provider: 'missing', model: 'missing' },
      { provider: 'provider-alt', model: 'model-alt', reasoningEffort: 'impossible' },
    ]) {
      const ops = await boot()
      const preview = await plan(ops, '配置拒绝')
      const reply = await call(ops, {
        op: 'carrier.start', sessionId: ops.sessionId, humanTask: '配置拒绝',
        confirmationToken: preview.draftRevision, finalText: '最终全文', config,
      })
      assert.equal(code(reply), REDLINE_ERROR.badRequest)
      assert.equal(ops.creates.length, 0)
      assert.equal(ops.followups.length, 0)
    }
  })

  test('changing either the draft or source surface after preview rejects the old token before creation', async () => {
    const draftOps = await boot()
    const draftPreview = await plan(draftOps)
    await saveUserEdit(draftOps, EDITED_USER)
    const staleDraft = await call(draftOps, {
      op: 'carrier.start', sessionId: draftOps.sessionId, humanTask: '继续完成当前任务', confirmationToken: draftPreview.draftRevision,
    })
    assert.equal(code(staleDraft), REDLINE_ERROR.draftsChanged)
    assert.equal(draftOps.creates.length, 0)

    const surfaceOps = await boot()
    const surfacePreview = await plan(surfaceOps)
    surfaceOps.setSurface([
      ...sourceEvents(),
      { seq: 13, type: 'user/message', data: { content: [{ type: 'text', text: '预览之后的新内容' }] } },
    ], 13)
    const staleSurface = await call(surfaceOps, {
      op: 'carrier.start', sessionId: surfaceOps.sessionId, humanTask: '继续完成当前任务', confirmationToken: surfacePreview.draftRevision,
    })
    assert.equal(code(staleSurface), REDLINE_ERROR.draftsChanged)
    assert.equal(surfaceOps.creates.length, 0)
  })

  test('迁移锚点超过 2000 字符：点名上限与当前长度，且不建会话', async () => {
    const ops = await boot()
    const refused = await call(ops, {
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续',
      anchor: 'x'.repeat(2001),
    })
    assert.equal((refused.error as { code: string }).code, 'redline/anchor-invalid')
    const message = String((refused.error as { message?: string }).message ?? '')
    assert.match(message, /迁移锚点/)
    assert.match(message, /2001/)
    assert.match(message, /2000/)
    assert.equal(ops.creates.length, 0)
  })

  test('自动锚点超过 2000 字符：确认前就被拒绝，不报 generic bad-request', async () => {
    const ops = await boot()
    const preview = value(await call(ops, {
      op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续',
    }))
    const refused = await call(ops, {
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续',
      confirmationToken: preview.draftRevision,
      anchor: 'x'.repeat(2001),
    })
    assert.equal((refused.error as { code: string }).code, 'redline/anchor-invalid')
    const message = String((refused.error as { message?: string }).message ?? '')
    assert.match(message, /迁移锚点/)
    assert.match(message, /2001/)
    assert.match(message, /2000/)
    assert.equal(ops.creates.length, 0)
  })

  test('非法 anchorMode 报自己的原因，不再误报成 too long', async () => {
    const ops = await boot()
    const refused = await call(ops, {
      op: 'carrier.plan',
      sessionId: ops.sessionId,
      humanTask: '继续',
      anchorMode: 'bogus',
    })
    assert.equal((refused.error as { code: string }).code, 'redline/anchor-invalid')
    assert.match(String((refused.error as { message?: string }).message ?? ''), /投递方式/)
  })

  test('the confirmation token binds the reviewed human task, including empty-task refusal', async () => {
    const ops = await boot()
    const preview = await plan(ops, '任务 A')
    const changed = await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '任务 B', confirmationToken: preview.draftRevision,
    })
    assert.equal(code(changed), REDLINE_ERROR.draftsChanged)
    const empty = await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '   ', confirmationToken: preview.draftRevision,
    })
    assert.equal(code(empty), REDLINE_ERROR.emptyTask)
    assert.equal(ops.creates.length, 0)
  })

  test('retrying the same opaque token creates once and follows up exactly once', async () => {
    const ops = await boot()
    const preview = await plan(ops)
    const request = {
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '继续完成当前任务',
      confirmationToken: preview.draftRevision,
    }
    const first = value(await call(ops, request))
    const second = value(await call(ops, request))
    assert.equal(first.carrierId, second.carrierId)
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.resumes.length, 0)
    assert.equal(ops.followups.length, 1)
    assert.ok((requestIdOf(ops.followups[0])?.length ?? 0) > 0, 'the single followup carries its stable request id')
    assert.equal((first.started as { messageId: string }).messageId, (second.started as { messageId: string }).messageId)
    assert.ok(messageIdOf(ops.followups[0]) !== undefined)
  })
})

// ── T4 · L0（纯净迁移）可选 DSH 工作树（`docs/23` §4.4.3）─────────────────────
//
// 判定表（期望值来自需求，不来自实现）：
//   A1 L0(none/未指定) + worktree:true + 宿主有 worktrees 服务 → plan 放行，
//      不要求 guardRunId；worktreeFrom 进确认指纹（改了就作废旧令牌）。
//   A2 L0 + worktree:true + 无服务 → 明确 badRequest（点名服务、说明不能回落
//      `.guard/worktrees`），零台账写入。
//   A3 L0 + worktree:true + 服务 → start 把 dshWorktree 交给 control.start，
//      不带 guardRunId；会话头仍是源项目（宿主建树并搬家），零督导挂载。
//   A4 旧形状：L0 不传 worktree（或 false）→ 台账/请求里**没有** worktree 键。
//   A5 非法 worktreeFrom / 非布尔 worktree → badRequest，零副作用。
//   A6 L1(side-eval) 历史行为不变：带 worktree 被拒，不带则照旧。
//   A7 已冻结的 L0 台账重放（冷恢复同一条路径）：不二次建树、不丢 dshWorktree。
describe('T4 · carrier L0 可选 DSH 工作树', () => {
  const TASK = '把工作树链路接通'
  const CREATED = Object.freeze({
    path: '/host/pool/l0-checkout',
    branch: 'dsh-l0-checkout',
    baseCommit: 'abc1234',
    repositoryRoot: WORKSPACE_PATH,
  })

  async function poolOps(): Promise<CarrierOps> {
    const ops = await boot(WORKSPACE_PATH, WORKSPACE_PATH, true, { worktrees: true })
    ops.setCreatedWorktree(CREATED)
    return ops
  }

  async function planCall(ops: CarrierOps, extra: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: TASK, ...extra })
  }

  async function startCall(ops: CarrierOps, extra: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await call(ops, { op: 'carrier.start', sessionId: ops.sessionId, humanTask: TASK, ...extra })
  }

  function messageOf(reply: Record<string, unknown>): string {
    return String((reply.error as { message?: unknown }).message ?? '')
  }

  test('A1 L0 + worktree:true + 服务可用 → plan 放行（不要求 guardRunId），基础分支进确认指纹', async () => {
    const ops = await poolOps()
    // guardTier 显式 none 与"未指定"都是 L0：两者都必须放行。
    const explicit = await planCall(ops, { guardTier: 'none', worktree: true, worktreeFrom: 'dev' })
    assert.equal(explicit.ok, true, JSON.stringify(explicit))
    const implicit = await planCall(ops, { worktree: true })
    assert.equal(implicit.ok, true, '未指定 guardTier 仍是 L0，不要求 guardRunId')

    const token = String(value(explicit).draftRevision)
    // 基础分支是确认内容的一部分：plan 说 dev、start 说 main ⟹ 旧令牌作废。
    const wrongFrom = await startCall(ops, {
      confirmationToken: token, guardTier: 'none', worktree: true, worktreeFrom: 'main',
    })
    assert.equal(code(wrongFrom), REDLINE_ERROR.draftsChanged, '换基础分支必须重新确认')
    // 意图整个消失同样作废：确认过的检出不能静默退回源项目。
    const dropped = await startCall(ops, { confirmationToken: token, guardTier: 'none' })
    assert.equal(code(dropped), REDLINE_ERROR.draftsChanged, '丢掉工作树意图必须重新确认')
    assert.equal(ops.creates.length, 0, '预览与拒绝都不建会话')
    assert.equal(ops.worktreeRequests.length, 0, '预览绝不建树')
  })

  test('A2 L0 + worktree:true + 无服务 → 明确 badRequest，零台账写入', async () => {
    const ops = await boot()
    const reply = await planCall(ops, { guardTier: 'none', worktree: true })
    assert.equal(code(reply), REDLINE_ERROR.badRequest)
    const message = messageOf(reply)
    assert.match(message, /worktree service is unavailable/i, '要点名缺的就是宿主工作树服务')
    assert.match(message, /\.guard\/worktrees/, '要明说不能回落兼容布局')
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.worktreeRequests.length, 0)
    const store = createRedlineCarrierStore(ops.ctx)
    assert.deepEqual(await store.listOperationIds(), [], '被拒的 plan 不写任何台账')
  })

  test('A3 L0 + worktree:true + 服务 → start 透传 dshWorktree 且不带 guardRunId，零督导挂载', async () => {
    const ops = await poolOps()
    const preview = value(await planCall(ops, { worktree: true, worktreeFrom: 'dev' }))
    const started = value(await startCall(ops, {
      confirmationToken: preview.draftRevision, worktree: true, worktreeFrom: 'dev',
    }))
    assert.equal(typeof started.carrierId, 'string')
    assert.equal((started.started as { sessionId?: unknown }).sessionId, started.carrierId)
    assert.deepEqual(ops.worktreeRequests, [{ from: 'dev' }], '宿主服务收到基础分支，名字由宿主生成')
    assert.equal(ops.creates.length, 1)
    // 会话头（侧栏分组）仍是源项目：检出由宿主建并搬进去，插件不许把 header 指到池里。
    assert.deepEqual(ops.creates[0]?.meta, { cwd: WORKSPACE_PATH, agentPreset: 'preset-exact' })
    assert.deepEqual(
      ops.workingDirectorySets, [],
      '新建检出由宿主搬家；插件自己再搬一次就会把会话从检出拖回源项目',
    )
    assert.equal(
      existsSync(join(ops.home, REDLINE_DATA_DIR_NAME, 'supervisor')),
      false,
      'L0 绝不挂督导',
    )
    assert.equal(ops.followups.length, 1)
  })

  test('A4 旧形状：L0 不传 worktree（或 false）→ 台账没有 worktree 键，一个字节都不多发', async () => {
    for (const extra of [{}, { worktree: false }] as const) {
      const ops = await poolOps()
      const preview = value(await planCall(ops, { guardTier: 'none', ...extra }))
      const started = value(await startCall(ops, { confirmationToken: preview.draftRevision, guardTier: 'none', ...extra }))
      const stored = await createRedlineCarrierStore(ops.ctx).read(String(started.operationId))
      assert.equal(stored.ok, true)
      const input = (stored as { ok: true; operation: { executionInput?: Record<string, unknown> } }).operation.executionInput
      assert.ok(input !== undefined)
      assert.equal(Object.hasOwn(input!, 'dshWorktree'), false, '没有工作树意图就不许出现这个键')
      assert.equal(Object.hasOwn(input!, 'projectCwd'), false, '也不许出现 projectCwd')
      assert.deepEqual(ops.worktreeRequests, [], '绝不调用宿主建树')
      assert.deepEqual(ops.workingDirectorySets, [])
    }
  })

  test('A5 非法 worktreeFrom 与非布尔 worktree 都在任何副作用之前被拒', async () => {
    const ops = await poolOps()
    const forced = await planCall(ops, { guardTier: 'none', worktree: true, worktreeFrom: '--force' })
    assert.equal(code(forced), REDLINE_ERROR.badRequest)
    assert.match(messageOf(forced), /--force/, '把非法文本原样返回，界面才能指着它说')
    const notBoolean = await planCall(ops, { guardTier: 'none', worktree: 'yes' })
    assert.equal(code(notBoolean), REDLINE_ERROR.badRequest)
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.worktreeRequests.length, 0)
    const store = createRedlineCarrierStore(ops.ctx)
    assert.deepEqual(await store.listOperationIds(), [], '拒绝不写台账')
  })

  test('A6 显式 L1（side-eval）不再创建：plan 与 start 都在任何副作用之前拒绝，并指出可改用的档位', async () => {
    // 产品决定（2026-12-11）：L1 唯一的能力（旁路观察器）已删除，档位名也不再承诺它，
    // 因此它停止新建。这里同时验 plan 与 start 两个入口 —— 只堵 plan 等于没堵。
    const ops = await poolOps()
    const planned = await planCall(ops, { guardTier: 'side-eval' })
    assert.equal(code(planned), REDLINE_ERROR.l1Retired, '预览阶段就要拒绝，不能等到建会话才说')
    assert.match(messageOf(planned), /L0/, '文案必须给出替代：' + messageOf(planned))
    assert.match(messageOf(planned), /L2/, '文案必须给出替代：' + messageOf(planned))

    // 换一个真实令牌再试 start：没有令牌会先被参数校验挡住，那样就测不到这条规则了。
    const legacyPreview = value(await planCall(ops, {}))
    const started = await startCall(ops, {
      confirmationToken: legacyPreview.draftRevision, guardTier: 'side-eval', worktree: false,
    })
    assert.equal(code(started), REDLINE_ERROR.l1Retired, 'start 也不许绕过 plan')
    assert.equal(ops.creates.length, 0, '拒绝必须发生在建会话之前')
    assert.equal(ops.worktreeRequests.length, 0, '也绝不建树')
    const store = createRedlineCarrierStore(ops.ctx)
    assert.deepEqual(await store.listOperationIds(), [], '被拒的调用不写任何台账')
  })

  test('A6b 既有 L1（老形状）仍可创建与冷恢复：决定只关「新建显式档位」，不关恢复', async () => {
    // 旧客户端 / 旧台账不带 guardTier：这是锚定会话的兼容形状，必须逐字照旧。
    // 冷恢复走 `requestOf` + `control.start` 重放冻结的 executionInput，从不经过
    // `carrierGuardOf`，所以上面那条拒绝碰不到它 —— 这条用例就是那个事实的证据。
    const ops = await poolOps()
    const RULE = '目标：把链路接通；不得改公开接口。'
    const preview = value(await planCall(ops, { anchor: RULE, anchorMode: 'runtime' }))
    const started = value(await startCall(ops, {
      confirmationToken: preview.draftRevision,
      anchor: RULE,
      anchorMode: 'runtime',
    }))
    const store = createRedlineCarrierStore(ops.ctx)
    const operationId = String(started.operationId)
    const stored = await store.read(operationId)
    assert.equal(stored.ok, true)
    const operation = (stored as { ok: true; operation: { executionInput?: Record<string, unknown> } }).operation
    assert.equal('guardTier' in (operation.executionInput ?? {}), false, '老形状不许多出档位字段')
    assert.equal(operation.executionInput?.runtimeAnchor, RULE)

    // 冷恢复：只凭台账重建会话，规则逐字回到运行时上下文。
    const createsBefore = ops.creates.length
    await recoverCarrierOperation(ops.ctx, store, operationId)
    assert.ok(ops.creates.length >= createsBefore, '恢复会重建会话')
  })

  test('A7 已冻结的 L0 台账重放：不二次建树、不丢 dshWorktree，并搬进记录的检出', async () => {
    // A REAL repository + a REAL linked worktree: the reuse branch proves the
    // checkout is usable (`checkoutUsability`) before it adopts it, so a fake
    // path would make this cell pass for the wrong reason (nothing to reuse).
    const repo = mkdtempSync(join(tmpdir(), 'redline-t4-l0-repo-'))
    homes.push(repo)
    await exec('git', ['init', '-q'], { cwd: repo })
    await exec('git', ['config', 'user.email', 'g@test'], { cwd: repo })
    await exec('git', ['config', 'user.name', 'g'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), 'base')
    await exec('git', ['add', '.'], { cwd: repo })
    await exec('git', ['commit', '-qm', 'base'], { cwd: repo })
    const pool = mkdtempSync(join(tmpdir(), 'redline-t4-l0-pool-'))
    homes.push(pool)
    const checkout = join(pool, 'l0-checkout')
    await exec('git', ['worktree', 'add', '-q', '-b', 'dsh-l0-checkout', checkout, 'HEAD'], { cwd: repo })
    const baseCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()
    const created = {
      path: checkout, branch: 'dsh-l0-checkout', baseCommit, repositoryRoot: repo,
    }

    const ops = await boot(repo, repo, true, { worktrees: true })
    ops.setCreatedWorktree(created)
    const preview = value(await planCall(ops, { worktree: true, worktreeFrom: 'dev' }))
    const started = value(await startCall(ops, {
      confirmationToken: preview.draftRevision, worktree: true, worktreeFrom: 'dev',
    }))
    const store = createRedlineCarrierStore(ops.ctx)
    const operationId = String(started.operationId)
    const stored = await store.read(operationId)
    assert.equal(stored.ok, true)
    const input = (stored as { ok: true; operation: { executionInput?: Record<string, unknown> } }).operation.executionInput
    assert.deepEqual(input?.dshWorktree, { from: 'dev' }, '工作树意图必须冻结进台账')
    assert.equal(Object.hasOwn(input!, 'guardRunId'), false, 'L0 台账里没有督导 run id')
    assert.equal(input?.projectCwd, repo)
    assert.equal(ops.workingDirectorySets.length, 0, '首次建树由宿主搬家')

    // 冷恢复读的就是这一份台账：宿主已经把检出记进会话日志，重放必须复用。
    ops.setSessionCreatedWorktrees([created])
    await recoverCarrierOperation(ops.ctx, store, operationId)
    assert.equal(ops.creates.length, 1, '重放不建第二个会话')
    assert.deepEqual(ops.worktreeRequests, [{ from: 'dev' }], '重放绝不二次建树')
    assert.deepEqual(
      ops.workingDirectorySets.map(entry => entry.path), [created.path],
      '复用时必须把会话搬进台账记录的检出（这就是"进入 created.path"的入口逻辑）',
    )
    assert.equal(ops.followups.length, 1, '首条消息按 requestId 去重，不重复投递')
  })
})

describe('首尾锚点（0.2.0）', () => {
  const ANCHOR = '必须用 TypeScript；不要改公开接口。'

  test('锚点同时出现在首条消息开头与迁移内容之后，并列入确认项', async () => {
    const ops = await boot()
    const preview = await plan(ops, '继续完成当前任务', ANCHOR)
    const prompt = String(preview.prompt)
    assert.ok(prompt.startsWith(`继续完成当前任务\n\n【锚点】\n${ANCHOR}\n\n`))
    assert.ok(prompt.endsWith(`【锚点重申】\n${ANCHOR}`))
    assert.equal(prompt.split(ANCHOR).length - 1, 2)
    const item = (preview.items as { label: string, text: string }[]).find(entry => entry.label === '锚点（首尾各一次）')
    assert.equal(item?.text, ANCHOR)
    assert.equal(ops.creates.length, 0, 'preview remains read-only')
  })

  test('锚点变化使旧确认失效，不误用旧令牌创建', async () => {
    const ops = await boot()
    const preview = await plan(ops, '原任务', '锚点 A')
    const refused = await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '原任务', anchor: '锚点 B',
      confirmationToken: preview.draftRevision,
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, 'redline/drafts-changed')
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.followups.length, 0)
  })

  test('确认后按同一锚点冻结首尾字节', async () => {
    const ops = await boot()
    const preview = await plan(ops, '继续', ANCHOR)
    const started = value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续', anchor: ANCHOR,
      confirmationToken: preview.draftRevision,
    }))
    const delivered = textOfMessage(ops.followups[0])
    assert.equal(delivered, String(preview.prompt))
    assert.ok(delivered?.endsWith(`【锚点重申】\n${ANCHOR}`))
    assert.equal(started.prompt, delivered)
  })
})

describe('运行时规则模式（0.3.0）', () => {
  const ANCHOR = '保持用户意图优先级；所有修改必须做过有头 UAT。'

  test('运行时模式不把锚点写进首条消息，确认项改为运行时规则', async () => {
    const ops = await boot()
    const preview = value(await call(ops, {
      op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续完成当前任务',
      anchor: ANCHOR, anchorMode: 'runtime',
    }))
    const prompt = String(preview.prompt)
    assert.equal(prompt.includes(ANCHOR), false, 'runtime mode keeps the anchor out of the first message')
    const item = (preview.items as { label: string, text: string }[]).find(entry => entry.label === '运行时规则（每次请求前提供）')
    assert.equal(item?.text, ANCHOR)
    assert.equal(ops.creates.length, 0)
  })

  test('确认后把锚点注册到承载会话的运行时上下文，不注册到来源会话', async () => {
    const ops = await boot()
    const preview = value(await call(ops, {
      op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续', anchor: ANCHOR, anchorMode: 'runtime',
    }))
    value(await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续', anchor: ANCHOR,
      anchorMode: 'runtime', confirmationToken: preview.draftRevision,
    }))
    assert.deepEqual(ops.runtimeContexts, [{
      name: 'dsh-context-redline:anchor',
      order: 10000,
      text: ANCHOR,
      interpolate: false,
      required: true,
    }])
    assert.equal(ops.creates.length, 1)
  })

  test('改生效方式会使旧确认失效，消息模式仍保持首尾锚点', async () => {
    const ops = await boot()
    const preview = value(await call(ops, {
      op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续', anchor: ANCHOR,
    }))
    const refused = await call(ops, {
      op: 'carrier.start', sessionId: ops.sessionId, humanTask: '继续', anchor: ANCHOR,
      anchorMode: 'runtime', confirmationToken: preview.draftRevision,
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, 'redline/drafts-changed')
    assert.ok(String(preview.prompt).startsWith(`继续\n\n【锚点】\n${ANCHOR}`))
    assert.ok(String(preview.prompt).endsWith(`【锚点重申】\n${ANCHOR}`))
    assert.equal(ops.creates.length, 0)
  })

  test('运行时模式必须提供非空锚点', async () => {
    const ops = await boot()
    const refused = await call(ops, {
      op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续', anchorMode: 'runtime',
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, 'redline/anchor-invalid')
    assert.match(String((refused.error as { message?: string }).message ?? ''), /运行时锚点不能为空/)
  })
})

describe('锚定会话（0.4.0）', () => {
  const ANCHOR = {
    task: '把设置页改成深色模式，并补齐移动端断点。',
    goal: '把设置页改成深色模式',
    acceptance: '375/430 无横向溢出；深色对比度达标；有头 UAT 通过。',
    discipline: '出错时修正并复验，继续原目标；完成前不换目标。',
  }
  const SNAPSHOT = '目标：把设置页改成深色模式\n\n验收：375/430 无横向溢出；深色对比度达标；有头 UAT 通过。\n\n纪律：出错时修正并复验，继续原目标；完成前不换目标。'

  test('plan 只组合快照与配置，不建会话、不读上下文', async () => {
    const ops = await boot()
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    assert.equal(preview.snapshot, SNAPSHOT)
    assert.equal(preview.title, '把设置页改成深色模式')
    // The dialog shows this read-only: probes and relative paths resolve here.
    assert.equal(preview.cwd, WORKSPACE_PATH)
    assert.ok(String(preview.snapshotFingerprint).length > 0)
    assert.ok(String(preview.requestFingerprint).length > 0)
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.followups.length, 0)
  })

  test('超长规则字段点名是哪一段与上限，不再统一报 incomplete', async () => {
    const ops = await boot()
    const refused = await call(ops, {
      op: 'anchor.plan',
      sessionId: ops.sessionId,
      ...ANCHOR,
      discipline: 'x'.repeat(4001),
    })
    assert.equal((refused.error as { code: string }).code, REDLINE_ERROR.anchorInvalid)
    const message = String((refused.error as { message?: string }).message ?? '')
    assert.match(message, /执行纪律/)
    assert.match(message, /4001/)
    assert.match(message, /4000/)
    assert.equal(ops.creates.length, 0)
  })

  test('anchor.start 超长字段同样点名，不只 plan', async () => {
    const ops = await boot()
    const refused = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-too-long',
      ...ANCHOR,
      discipline: 'x'.repeat(4001),
    })
    assert.equal((refused.error as { code: string }).code, REDLINE_ERROR.anchorInvalid)
    const message = String((refused.error as { message?: string }).message ?? '')
    assert.match(message, /执行纪律/)
    assert.match(message, /4001/)
    assert.match(message, /4000/)
    assert.equal(ops.creates.length, 0)
  })

  test('start 建普通 root 会话：首条消息是任务，运行时快照是目标/验收/纪律，且没有回程', async () => {
    const ops = await boot()
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const started = value(await call(ops, {
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'anchor-op-1', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }))
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
    assert.equal(textOfMessage(ops.followups[0]), ANCHOR.task)
    assert.deepEqual(ops.runtimeContexts, [{
      name: 'dsh-context-redline:anchor',
      order: 10000,
      text: SNAPSHOT,
      interpolate: false,
      required: true,
    }])
    assert.equal(started.title, '把设置页改成深色模式')
    assert.equal(String(started.sessionId).startsWith('session-anchor-'), true)
    assert.equal(ops.creates[0]?.agentOptions !== undefined, true)
  })

  test('同一 operationId 重试只建一次、只发一次', async () => {
    const ops = await boot()
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const request = {
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'anchor-op-retry', ...ANCHOR,
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    }
    const first = value(await call(ops, request))
    const second = value(await call(ops, request))
    assert.equal(first.sessionId, second.sessionId)
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
  })

  test('任一字段变化或成对指纹不符都要求重看，不创建', async () => {
    const ops = await boot()
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const refused = await call(ops, {
      op: 'anchor.start', sessionId: ops.sessionId, operationId: 'anchor-op-changed',
      ...ANCHOR, goal: '换成另一个目标',
      snapshotFingerprint: preview.snapshotFingerprint, requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, 'redline/drafts-changed')
    assert.equal(ops.creates.length, 0)
    assert.equal(ops.followups.length, 0)
  })

  test('空的目标/验收/纪律直接拒绝', async () => {
    const ops = await boot()
    for (const key of ['goal', 'acceptance', 'discipline'] as const) {
      const refused = await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR, [key]: '   ' })
      assert.equal(refused.ok, false)
      assert.equal((refused.error as { code: string }).code, 'redline/anchor-invalid')
      assert.match(String((refused.error as { message?: string }).message ?? ''), /不能为空/)
    }
  })

  test('勾选 worktree 运行时在 .guard/worktrees 建隔离检出，规范化路径且绝不注册新的 DSH 工作区', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'redline-anchor-worktree-'))
    homes.push(repo)
    await exec('git', ['init', '-q'], { cwd: repo })
    await exec('git', ['config', 'user.email', 'g@test'], { cwd: repo })
    await exec('git', ['config', 'user.name', 'g'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), 'base')
    await exec('git', ['add', '.'], { cwd: repo })
    await exec('git', ['commit', '-qm', 'base'], { cwd: repo })

    const ops = await boot(repo)
    const prepared = value(await call(ops, {
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: 'T1 | 改设置页 | 文件存在 | src/**',
      worktree: true,
    }))
    const runId = String(prepared.runId)
    const worktree = String(prepared.worktreePath)
    assert.equal(worktree, join(repo, '.guard', 'worktrees', runId))
    // The user's own checkout keeps its branch.
    assert.equal((await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo })).stdout.trim(), 'main')

    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    // Explicit valid guardWorktreePath (even with trailing slash / dot segment) is normalized to the canonical worktree path.
    const explicit = value(await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-worktree-explicit',
      ...ANCHOR,
      guardRunId: runId,
      guardWorktreePath: `${worktree}/./`,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    }))
    assert.equal(ops.workspaceCreates.length, 0, 'must never register a second DSH workspace')
    assert.equal(ops.creates.length, 1)
    // The header keeps the source project, so DSH groups the session under it…
    assert.equal((ops.creates[0]?.meta as { cwd?: string }).cwd, repo)
    // …and the run checkout is entered through the Host directory move.
    assert.deepEqual(ops.workingDirectorySets.map(set => set.path), [worktree])
    // The session is accounted by its project workspace, never left ungrouped.
    assert.deepEqual(ops.attachments, [String(explicit.sessionId)])

    // Omitting guardWorktreePath still resolves to the worktree when only the worktree ledger exists.
    const preparedFallback = value(await call(ops, {
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: 'T1 | 改设置页 | 文件存在 | src/**',
      worktree: true,
    }))
    const fallbackRunId = String(preparedFallback.runId)
    const fallbackWorktree = String(preparedFallback.worktreePath)
    value(await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-worktree-fallback',
      ...ANCHOR,
      guardRunId: fallbackRunId,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    }))
    assert.equal((ops.creates[1]?.meta as { cwd?: string }).cwd, repo)
    assert.deepEqual(ops.workingDirectorySets.map(set => set.path), [worktree, fallbackWorktree])
    assert.equal(ops.attachments.length, 2)

    // If a stale worktree ledger AND a main-workspace ledger exist for the same runId, omitting guardWorktreePath must refuse instead of silently hijacking.
    mkdirSync(join(repo, 'docs', 'guard', fallbackRunId), { recursive: true })
    const ambiguous = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-ambiguous',
      ...ANCHOR,
      guardRunId: fallbackRunId,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(ambiguous.ok, false)
    assert.equal((ambiguous.error as { code: string }).code, REDLINE_ERROR.badRequest)

    // A stray directory under .guard/worktrees/<id> without .git must not be treated as a worktree.
    const brokenRunId = '20261127-no-git'
    mkdirSync(join(repo, '.guard', 'worktrees', brokenRunId, 'docs', 'guard', brokenRunId), { recursive: true })
    const noGit = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-no-git',
      ...ANCHOR,
      guardRunId: brokenRunId,
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(noGit.ok, false)
    assert.equal(ops.creates.length, 2)

    const refused = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-bad-wt',
      ...ANCHOR,
      guardRunId: runId,
      guardWorktreePath: join(repo, '.guard', 'worktrees', 'someone-else'),
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, REDLINE_ERROR.badRequest)
    assert.equal(ops.workspaceCreates.length, 0)
  })

  test('anchor.start refuses a run already owned by another session and never rewrites its ledger', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'redline-anchor-owned-'))
    homes.push(repo)
    const ops = await boot(repo)
    const prepared = value(await call(ops, {
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: 'T1 | 改设置页 | 文件存在 | src/**',
    }))
    const root = String(prepared.root)
    const metaPath = join(root, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    // Another session mounted this run: its ledger already has an executor
    // freeze that a new start must not overwrite.
    writeFileSync(metaPath, JSON.stringify({ ...meta, phase: 'running', sessionId: 'session-other' }), 'utf8')
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const refused = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-owned',
      ...ANCHOR,
      guardRunId: String(prepared.runId),
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(refused.ok, false)
    assert.equal(code(refused), REDLINE_ERROR.badRequest)
    assert.match(((refused.error as { message?: string }).message ?? ''), /already mounted/)
    assert.equal(ops.creates.length, 0, 'no session is created for a run it cannot own')
    const ledger = JSON.parse(readFileSync(join(root, 'tasks.json'), 'utf8')) as { activeExecutor?: unknown }
    assert.equal(ledger.activeExecutor, undefined, 'the refused start must not rewrite the ledger')
  })

  test('anchor.start refuses a run whose phase is no longer startable', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'redline-anchor-phase-'))
    homes.push(repo)
    const ops = await boot(repo)
    const prepared = value(await call(ops, {
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: 'T1 | 改设置页 | 文件存在 | src/**',
    }))
    const root = String(prepared.root)
    const metaPath = join(root, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    // A finished/aborted run with no bound session is not a fresh ledger.
    writeFileSync(metaPath, JSON.stringify({ ...meta, phase: 'completed' }), 'utf8')
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const refused = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-finished',
      ...ANCHOR,
      guardRunId: String(prepared.runId),
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(refused.ok, false)
    assert.equal(code(refused), REDLINE_ERROR.badRequest)
    assert.match(((refused.error as { message?: string }).message ?? ''), /not startable/)
    assert.equal(ops.creates.length, 0)
    const ledger = JSON.parse(readFileSync(join(root, 'tasks.json'), 'utf8')) as { activeExecutor?: unknown }
    assert.equal(ledger.activeExecutor, undefined)
  })

  test('缺少 workingDirectory 服务时，worktree 运行在建会话前就失败，不留下未归组的孤儿会话', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'redline-no-workdir-'))
    homes.push(repo)
    await exec('git', ['init', '-q'], { cwd: repo })
    await exec('git', ['config', 'user.email', 'g@test'], { cwd: repo })
    await exec('git', ['config', 'user.name', 'g'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), 'base')
    await exec('git', ['add', '.'], { cwd: repo })
    await exec('git', ['commit', '-qm', 'base'], { cwd: repo })

    const ops = await boot(repo, repo, false)
    const prepared = value(await call(ops, {
      op: 'guard.prepare',
      sessionId: ops.sessionId,
      ...ANCHOR,
      tasks: 'T1 | 改设置页 | 文件存在 | src/**',
      worktree: true,
    }))
    const preview = value(await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR }))
    const refused = await call(ops, {
      op: 'anchor.start',
      sessionId: ops.sessionId,
      operationId: 'anchor-op-no-workdir',
      ...ANCHOR,
      guardRunId: String(prepared.runId),
      guardWorktreePath: String(prepared.worktreePath),
      snapshotFingerprint: preview.snapshotFingerprint,
      requestFingerprint: preview.requestFingerprint,
    })
    assert.equal(refused.ok, false)
    assert.equal((refused.error as { code: string }).code, REDLINE_ERROR.internal)
    assert.match((refused.error as { message: string }).message, /working-directory-unavailable/)
    assert.equal(ops.creates.length, 0, 'nothing is created when the run checkout cannot be entered')
    assert.deepEqual(ops.attachments, [])
    // The route is frozen BEFORE the session exists: recording it afterwards
    // raced the first turn's audit, which could write the ledger back without it.
    // The ledger lives where `guard.prepare` put it (plugin data unless the human
    // explicitly asked for a workspace copy); the checkout is not its home.
    const ledgerPath = join(String(prepared.root), 'tasks.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { activeExecutor?: { provider: string, model: string, reasoningEffort?: string } }
    assert.deepEqual(ledger.activeExecutor, {
      provider: 'provider-exact', model: 'model-exact', reasoningEffort: 'high',
    })
  })

  test('从无工作区归属的 worktree 会话发起新对话时，给出明确可操作提示而不是内部报错', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'redline-ungrouped-wt-'))
    homes.push(repo)
    const wtCwd = join(repo, '.guard', 'worktrees', '20261127-demo')
    mkdirSync(wtCwd, { recursive: true })
    const ops = await boot(repo, wtCwd)

    const anchorReply = await call(ops, { op: 'anchor.plan', sessionId: ops.sessionId, ...ANCHOR })
    assert.equal(anchorReply.ok, false)
    assert.equal((anchorReply.error as { code: string }).code, REDLINE_ERROR.badRequest)
    assert.match((anchorReply.error as { message: string }).message, /worktree/i)

    const carrierReply = await call(ops, { op: 'carrier.plan', sessionId: ops.sessionId, humanTask: '继续收尾' })
    assert.equal(carrierReply.ok, false)
    assert.equal((carrierReply.error as { code: string }).code, REDLINE_ERROR.badRequest)
    assert.match((carrierReply.error as { message: string }).message, /worktree/i)
  })
})

describe('carrier.list through the real host plugin route', () => {
  test('rejects missing or empty sessionId with badRequest', async () => {
    const ops = await boot()
    assert.equal(code(await call(ops, { op: 'carrier.list' })), REDLINE_ERROR.badRequest)
    assert.equal(code(await call(ops, { op: 'carrier.list', sessionId: '' })), REDLINE_ERROR.badRequest)
  })

  test('returns empty rows before any carrier starts, then lists only started own carriers ordered newest-first with title failure copy', async () => {
    const ops = await boot()
    const empty = value(await call(ops, { op: 'carrier.list', sessionId: ops.sessionId }))
    assert.deepEqual(empty.rows, [])

    const preview = await plan(ops, '主线新建载体')
    const started = value(await call(ops, {
      op: 'carrier.start',
      sessionId: ops.sessionId,
      humanTask: '主线新建载体',
      confirmationToken: preview.draftRevision,
    }))
    const startedOpId = String(started.operationId)
    const startedCarrierId = String(started.carrierId)

    const store = createRedlineCarrierStore(ops.ctx)
    const baseRead = await store.read(startedOpId)
    assert.equal(baseRead.ok, true)
    if (!baseRead.ok) return
    const base = baseRead.operation

    // Update the real started op to a known newer timestamp, and seed four
    // ledger neighbors: an older title-failed own carrier (included), a
    // previewed own op (excluded), a creating own op (excluded), and a started
    // carrier belonging to another session (excluded).
    await store.write({
      ...base,
      authorization: base.authorization === undefined ? undefined : {
        ...base.authorization,
        userConfirmedAt: '2026-12-01T12:00:00.000Z',
      },
    })
    await store.write({
      ...base,
      opId: 'op-older-title-failed',
      carrierId: 'session-carrier-older',
      plannedTitle: '较早的载体',
      titleStatus: 'failed',
      authorization: base.authorization === undefined ? undefined : {
        ...base.authorization,
        userConfirmedAt: '2026-12-01T11:00:00.000Z',
      },
    })
    await store.write({
      ...base,
      opId: 'op-still-previewed',
      carrierId: 'session-carrier-previewed',
      taskState: 'previewed',
    })
    await store.write({
      ...base,
      opId: 'op-still-creating',
      carrierId: 'session-carrier-creating',
      taskState: 'creating',
    })
    await store.write({
      ...base,
      opId: 'op-foreign-session',
      carrierId: 'session-carrier-foreign',
      mainSessionId: 'session-other-source',
      authorization: base.authorization === undefined ? undefined : {
        ...base.authorization,
        sourceSessionId: 'session-other-source',
        returnSessionId: 'session-other-source',
      },
    })

    const listed = value(await call(ops, { op: 'carrier.list', sessionId: ops.sessionId }))
    assert.deepEqual(listed.rows, [
      {
        id: startedCarrierId,
        label: base.plannedTitle,
        mode: 'continuable',
        createdAt: Date.parse('2026-12-01T12:00:00.000Z'),
        via: 'ordinary-session',
      },
      {
        id: 'session-carrier-older',
        label: '较早的载体（命名失败；左侧可能显示默认标题）',
        mode: 'continuable',
        createdAt: Date.parse('2026-12-01T11:00:00.000Z'),
        via: 'ordinary-session',
      },
    ])
  })
})

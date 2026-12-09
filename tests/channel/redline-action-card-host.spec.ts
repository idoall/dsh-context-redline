/**
 * The supervised-handoff Action Card — Host half, exercised against the REAL
 * plugin entry and the REAL op pipeline (`guard.preflight` → `guard.prepare` →
 * `anchor.plan` → `anchor.start`).
 *
 * The `actionCards` service is the only fake: DSH's own registry is not part of
 * this repository, so the kind it would register is captured and its `act` is
 * called exactly the way the registry calls it (validated details, a payload
 * from the click). Everything else — the pre-flight probes, the run ledger, the
 * anchor fingerprints, the created session — is the production code path.
 *
 * Cells: H1–H8 of `evidence/action-card-launch/requirement-table.md`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { pluginDataRunRoot, pluginDataRunsRoot } from '../../src/host/goal-supervisor/run-location'
import { DANGER_FULL_ACCESS, permissionPresetOf } from '../../src/shared/redline-permission'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  SUPERVISED_HANDOFF_ACTION,
  supervisedHandoffDetailsSchema,
  type SupervisedHandoffDetails,
} from '../../src/shared/redline-action-card'
import SessionStore, { createSession } from '../helpers/session-store'

interface CapturedRoute {
  readonly path: string
  fetch(request: Request): Promise<Response>
}

interface CardDecision {
  readonly cardId: string
  readonly action: string
  readonly phase: string
  readonly data?: Record<string, unknown>
}

interface CapturedKind {
  readonly action: string
  readonly openPhases: readonly string[]
  readonly verbs: Record<string, { readonly writes?: true }>
  readonly act: (
    agent: { readonly id: string; readonly session: unknown },
    proposal: { readonly cardId: string; readonly action: string; readonly details: SupervisedHandoffDetails },
    verb: string,
    payload: Record<string, unknown> | undefined,
  ) => Promise<{ readonly status: string; readonly decision?: CardDecision; readonly reason?: string }>
}

interface Ops {
  readonly home: string
  readonly cwd: string
  readonly kinds: CapturedKind[]
  /** Every `permissionPresets.set` the host performed, in order. */
  readonly presets: { readonly preset: string }[]
  /** Every decision the kind recorded, in order. */
  readonly decisions: CardDecision[]
  readonly creates: Record<string, unknown>[]
  readonly followups: unknown[]
  readonly agent: { readonly id: string; readonly session: unknown }
  /** Flip the live agent off, as a closed tab would. */
  setAgentLive(live: boolean): void
  /** Make the host refuse session creation, so `anchor.start` fails. */
  setCreateFails(fails: boolean): void
}

const plugin = { name, inject, apply } as never
const homes: string[] = []
const workspaces: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function gitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'redline-card-ws-'))
  workspaces.push(cwd)
  const git = (args: string[]): void => { execFileSync('git', args, { cwd }) }
  git(['init', '-q'])
  git(['config', 'user.email', 'g@test'])
  git(['config', 'user.name', 'g'])
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const x = 1\n')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  git(['add', '.'])
  git(['commit', '-qm', 'base'])
  return cwd
}

/** The card the model would have written (validated through the real schema). */
function detailsOf(over: Record<string, unknown> = {}): SupervisedHandoffDetails {
  const candidate = {
    firstTask: '先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码',
    goal: '把导出功能做成可验证的一条端到端切片',
    acceptance: 'pnpm exec tsc --noEmit 退出码 0；evidence/ 有报告',
    discipline: '证据真实；不扩范围；状态以磁盘为准',
    tasks: [
      { id: 'T1', title: '导出切片', acceptance: ['CSV 文件存在'], scope: ['src'] },
      { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码 0'], scope: ['src'], dependsOn: ['T1'] },
    ],
    probes: [{ taskId: 'T1', command: 'node --version' }],
    ...over,
  }
  const parsed = supervisedHandoffDetailsSchema.safeParse(candidate)
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  return parsed.success ? parsed.data : (undefined as never)
}

/** A probe the pre-flight must refuse: the binary is not on PATH. */
const RED_DETAILS = { probes: [{ taskId: 'T1', command: 'definitely-missing-binary-xyz --version' }] }

const PAYLOAD = { strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }
/** The same click with the permission box cleared. */
const NO_PERMISSION = { ...PAYLOAD, dangerFullAccess: false }

async function boot(): Promise<Ops> {
  const home = mkdtempSync(join(tmpdir(), 'redline-card-home-'))
  homes.push(home)
  const cwd = gitRepo()
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const kinds: CapturedKind[] = []
  const decisions: CardDecision[] = []
  const creates: Record<string, unknown>[] = []
  const followups: unknown[] = []
  const presets: { readonly preset: string }[] = []

  ctx.provide('connection', {
    fetch: {
      register(route: CapturedRoute) {
        routes.push(route)
        return () => {}
      },
    },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  // The session control applies the confirmed preset through this service; a
  // missing one makes the launch fail loudly (`permission-preset-unavailable`),
  // which is why the card's own suite needs it too.
  ctx.provide('permissionPresets', {
    current() { return 'workspace-write' },
    set(_session: unknown, preset: string) { presets.push({ preset }) },
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)

  const session = createSession(ctx, undefined, { meta: { cwd } })
  const sessionId = session.id as unknown as string
  let agentLive = true
  let createFails = false
  // Every id that has a durable log: the source session, plus each created one.
  // `carrierControl.start` cold-reads the fresh id AFTER creating it and verifies
  // the first message landed, so the fake log must record the followup too.
  const logs = new Map<string, unknown[]>([[sessionId, []]])

  ctx.provide('sessionQuery', {
    async listEvents(id: string) {
      if (id !== sessionId) throw notFound()
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return { session: { id }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] }
    },
    async readSession(id: string) {
      // `carrierControl.start` asks this before creating: a live session id it
      // does not know is a definite absence, which is what lets it create.
      const events = logs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: [...events] }
    },
  })
  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels(provider: string) { return [{ provider, id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
        inputModalities: ['text', 'image'],
      }
    },
  })
  // `carrierControl.start` mounts the resolved preset on the new session, so the
  // face needs `mount` exactly like the real registry.
  ctx.provide('agentPresets', {
    presetForSession: () => 'standard',
    async resolve(preset: string) { return { id: preset } },
    async mount() { return { id: 'standard' } },
    composedPreset() { return 'standard' },
  })
  ctx.provide('workingDirectory', { get: () => undefined, async set() { return undefined } })
  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    async create(path: string) { return { id: 'ws-1', path } },
    // `carrierControl.start` attaches the created session to this workspace, so
    // the face must answer with a real record instead of undefined.
    get(id: string) {
      return id === 'ws-1' ? { path: cwd, async attachSession() { return undefined } } : undefined
    },
  })
  ctx.provide('sessionTitle', { rename() { return undefined } })
  ctx.provide('systemPrompt', {
    context() { return () => {} },
    section() { return () => {} },
  })
  const sourceAgent = {
    id: sessionId,
    session,
    options: { provider: 'provider-a', model: 'model-a' },
  }
  ctx.provide('agents', {
    get(id: string) {
      if (!agentLive) return undefined
      return id === sessionId ? sourceAgent : undefined
    },
    async create(options: Record<string, unknown>) {
      if (createFails) throw new Error('the host refused to create this session')
      creates.push(options)
      const id = String(options.carrierId ?? options.sessionId)
      logs.set(id, [])
      const agent = {
        id,
        session: { id, header: { cwd: options.cwd } },
        options: options.agentOptions,
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: unknown) {
          followups.push(message)
          logs.get(id)?.push({ type: 'user/message', data: { message } })
        },
      }
      const setup = options.setup
      assert.equal(typeof setup, 'function')
      await (setup as (agentCtx: unknown, agent: unknown) => Promise<void>)({ scope: 'card-created', systemPrompt: ctx.get('systemPrompt') }, agent)
      return { agent, async dispose() {} }
    },
    async resume() { throw new Error('the card never resumes an existing session in this spec') },
  })
  const sessions = ctx.sessions as unknown as { flush(session: unknown): Promise<boolean> }
  sessions.flush = async () => true

  // The one fake: DSH's own card registry, captured exactly as the kind hands it over.
  ctx.provide('actionCards', {
    register(kind: CapturedKind) { kinds.push(kind); return () => {} },
    record(_agent: unknown, decision: CardDecision) { decisions.push(decision) },
    view() {
      const byCard: Record<string, CardDecision> = {}
      for (const decision of decisions) byCard[decision.cardId] = decision
      return { proposals: {}, decisions: byCard }
    },
  })

  await ctx.plugin(plugin, {} as never)
  assert.ok(routes.length > 0, 'the real host plugin registered its routes')
  assert.equal(kinds.length, 1, 'the card kind was registered once through the optional inject')

  return {
    home,
    cwd,
    kinds,
    presets,
    decisions,
    creates,
    followups,
    agent: sourceAgent,
    setAgentLive(live) { agentLive = live },
    setCreateFails(fails) { createFails = fails },
  }
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

/** Call the kind's `act` the way the DSH registry does. */
async function act(
  ops: Ops,
  verb: string,
  payload: Record<string, unknown> | undefined,
  options: { readonly cardId?: string; readonly details?: SupervisedHandoffDetails } = {},
) {
  const kind = ops.kinds[0]
  assert.ok(kind !== undefined)
  return await kind.act(ops.agent, {
    cardId: options.cardId ?? 'card-1',
    action: SUPERVISED_HANDOFF_ACTION,
    details: options.details ?? detailsOf(),
  }, verb, payload)
}

function runDir(ops: Ops, runId: string): string {
  return pluginDataRunRoot(ops.home, runId)
}

function metaOf(ops: Ops, runId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir(ops, runId), 'run.json'), 'utf8')) as Record<string, unknown>
}

function stateOf(ops: Ops, runId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir(ops, runId), 'tasks.json'), 'utf8')) as Record<string, unknown>
}

describe('supervised handoff card — registration', () => {
  test('H1 a host without actionCards never throws and never registers', async () => {
    const ctx = new Context()
    ctx.provide('dshHomePath', (...segments: string[]) => join(tmpdir(), 'unused', ...segments))
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    // No `actionCards` service: the plugin must still apply cleanly.
    await ctx.plugin(plugin, {} as never)
    assert.equal(ctx.get('actionCards'), undefined)
    // A hostile registry that throws on register must not take the panel down either.
    const hostile = new Context()
    hostile.provide('actionCards', { register() { throw new Error('duplicate action') }, record() {}, view() { return { proposals: {}, decisions: {} } } })
    await assert.doesNotReject(async () => { await hostile.plugin(plugin, {} as never) })
  })
})

describe('supervised handoff card — preflight', () => {
  test('H2 a green pre-flight is recorded as preflight-ok and creates nothing', async () => {
    const ops = await boot()
    const result = await act(ops, 'preflight', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-ok')
    const checks = result.decision?.data?.checks as { id: string, level: string }[]
    assert.ok(Array.isArray(checks) && checks.length > 0, 'the checks travel with the decision')
    assert.equal(checks.some(check => check.level === 'red'), false)
    assert.equal(ops.creates.length, 0, 'a pre-flight never creates a session')
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'a pre-flight never writes a ledger')
  })

  test('H3 a red pre-flight is recorded as preflight-failed with the reason', async () => {
    const ops = await boot()
    const result = await act(ops, 'preflight', PAYLOAD, { details: detailsOf(RED_DETAILS) })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed')
    const checks = result.decision?.data?.checks as { id: string, level: string, detail: string }[]
    const red = checks.find(check => check.level === 'red')
    assert.ok(red !== undefined, 'the red light is kept, not collapsed into "failed"')
    assert.match(red.detail, /找不到命令/)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false)
  })

  /**
   * H9/H10 —— 卡片自己的预检 verb（docs/26 R4 的“三处之一”）。
   *
   * 真实事故：T1 从另一个检出引入验收脚本，并把其中一个当探针。带 `carryIn` 时
   * 卡片预检必须记 `preflight-ok`；把声明删掉，同一张卡必须记 `preflight-failed`
   * 并保留那条红灯。这里走的是注册进 `actionCards` 的真实 kind，不是库函数。
   */
  test('H9 a carry-in card passes the card pre-flight and names the introduction', async () => {
    const ops = await boot()
    const source = mkdtempSync(join(tmpdir(), 'card-carry-'))
    workspaces.push(source)
    const script = join(source, 'verify-home-redesign.mjs')
    writeFileSync(script, "console.log('ok')\n")
    const details = detailsOf({
      tasks: [{
        id: 'T1',
        title: '接管验收入口',
        acceptance: ['探针退出 0'],
        // 写域里没有 apps/web/scripts：这条路径只能靠 carryIn 进入写域。
        scope: ['src'],
        carryIn: [{ from: script, path: 'apps/web/scripts/verify-home-redesign.mjs' }],
      }],
      probes: [{ taskId: 'T1', command: 'node apps/web/scripts/verify-home-redesign.mjs' }],
    })
    const result = await act(ops, 'preflight', PAYLOAD, { details })
    assert.equal(result.decision?.phase, 'preflight-ok', JSON.stringify(result.decision?.data))
    const checks = result.decision?.data?.checks as { id: string, level: string, detail: string }[]
    assert.equal(checks.some(check => check.level === 'red'), false, JSON.stringify(checks))
    const probeRow = checks.find(check => check.id === 'probes.commands')
    assert.ok(probeRow !== undefined)
    assert.ok(probeRow.detail.includes('发车后由 T1 引入'), probeRow.detail)
  })

  test('H10 the same card without carryIn is recorded as preflight-failed', async () => {
    const ops = await boot()
    const details = detailsOf({
      tasks: [{ id: 'T1', title: '接管验收入口', acceptance: ['探针退出 0'], scope: ['src'] }],
      probes: [{ taskId: 'T1', command: 'node apps/web/scripts/verify-home-redesign.mjs' }],
    })
    const result = await act(ops, 'preflight', PAYLOAD, { details })
    assert.equal(result.decision?.phase, 'preflight-failed')
    const checks = result.decision?.data?.checks as { id: string, level: string }[]
    assert.ok(checks.some(check => check.id === 'probes.commands' && check.level === 'red'), JSON.stringify(checks))
  })
})

describe('supervised handoff card — launch', () => {
  test('H4 a red pre-flight blocks the launch before any ledger or session exists', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD, { details: detailsOf(RED_DETAILS) })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'preflight-failed')
    assert.equal(ops.creates.length, 0, 'anchor.start must never run on a red light')
    assert.equal(ops.followups.length, 0)
    assert.equal(existsSync(pluginDataRunsRoot(ops.home)), false, 'guard.prepare must never run on a red light')
    assert.equal(ops.decisions.some(decision => decision.phase === 'launching'), false)
  })

  test('H5 a green pre-flight launches one L2 session and records launched', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'launched')
    const data = result.decision?.data ?? {}
    assert.equal(typeof data.sessionId, 'string')
    assert.ok(String(data.sessionId).startsWith('session-anchor-'), `deterministic anchored id, got ${String(data.sessionId)}`)
    assert.equal(typeof data.runId, 'string')

    // The ledger is real, frozen from the card, and warn-only (strict was off).
    const runId = String(data.runId)
    const meta = metaOf(ops, runId)
    assert.equal(meta.guardTier, 'supervised')
    assert.equal(meta.phase, 'running')
    const state = stateOf(ops, runId)
    assert.equal(state.enforcement, 'warn-only')
    assert.deepEqual((state.tasks as { id: string, scope: string[] }[]).map(task => task.id), ['T1', 'T2'])
    assert.deepEqual((state.tasks as { scope: string[] }[])[0]?.scope, ['src'])

    // One session, one first message, and the recorded sequence says so.
    assert.equal(ops.creates.length, 1)
    assert.equal(ops.followups.length, 1)
    assert.deepEqual(ops.decisions.map(decision => decision.phase), ['launching', 'launched'])
    // A pre-flight report never leaves the card silent about what it checked.
    const checks = (ops.decisions[1]?.data?.checks ?? []) as { level: string }[]
    assert.equal(checks.some(check => check.level === 'red'), false)
  })

  test('H6 strict comes from the click only — a card recommendation never enables it', async () => {
    // The card recommends strict; the human did NOT tick it.
    const recommended = detailsOf({ recommendations: { wantStrict: true, wantWorktree: true } })
    const off = await boot()
    const offResult = await act(off, 'launch', { strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }, { details: recommended })
    assert.equal(offResult.decision?.phase, 'launched')
    const offRun = String(offResult.decision?.data?.runId)
    assert.equal(stateOf(off, offRun).enforcement, 'warn-only', 'a recommendation must never switch strict on')
    assert.equal(metaOf(off, offRun).worktreeMode, undefined, 'a recommended worktree must never be created')

    // The same card, with the human's explicit tick.
    const on = await boot()
    const onResult = await act(on, 'launch', { strict: true, useWorktree: false, visualEnabled: false, dangerFullAccess: true }, { details: recommended })
    assert.equal(onResult.decision?.phase, 'launched')
    const onRun = String(onResult.decision?.data?.runId)
    assert.equal(stateOf(on, onRun).enforcement, 'enforce', 'the explicit tick is the only way strict turns on')
  })

  test('H7 a launched card is idempotent: a second click creates no second session', async () => {
    const ops = await boot()
    const first = await act(ops, 'launch', PAYLOAD)
    assert.equal(first.decision?.phase, 'launched')
    const recorded = ops.decisions.length

    const second = await act(ops, 'launch', PAYLOAD)
    assert.equal(second.status, 'settled')
    assert.equal(second.decision?.phase, 'launched')
    assert.equal(second.decision?.data?.sessionId, first.decision?.data?.sessionId)
    assert.equal(ops.creates.length, 1, 'a second click must never create a second conversation')
    assert.equal(ops.followups.length, 1)
    assert.equal(ops.decisions.length, recorded, 'a settled card records nothing new')
  })

  test('H8 a failed start is recorded as failed with the readable reason', async () => {
    const ops = await boot()
    ops.setCreateFails(true)
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'failed')
    const data = result.decision?.data ?? {}
    assert.equal(data.stage, 'start')
    assert.match(String(data.error), /refused to create this session/)
    // The run directory exists (prepare ran), but no session does — the retry path.
    assert.equal(ops.creates.length, 0)
    assert.equal(typeof data.runId, 'string')
  })

  test('an invalid click is refused, never guessed', async () => {
    const ops = await boot()
    const refused = await act(ops, 'launch', { strict: false })
    assert.equal(refused.status, 'refused')
    assert.match(String(refused.reason), /do not match the card contract/)
    assert.equal(ops.decisions.length, 0)
    assert.equal(ops.creates.length, 0)

    const unknown = await act(ops, 'teleport', PAYLOAD)
    assert.equal(unknown.status, 'refused')

    const badVerb = await act(ops, 'preflight', undefined)
    assert.equal(badVerb.status, 'refused')
  })

  test('an edited task table is re-checked as a pair before launch', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', {
      ...PAYLOAD,
      // Drop T1 while the card's probe still names it.
      tasks: [{ id: 'T2', title: '门禁全绿', acceptance: ['命令退出码 0'], scope: ['src'] }],
    })
    assert.equal(result.status, 'refused')
    assert.match(String(result.reason), /T1/)
    assert.equal(ops.creates.length, 0)
  })
})

describe('supervised handoff card — the recorded kind contract', () => {
  test('the kind publishes exactly the two verbs, the open phases and no dismiss', async () => {
    const ops = await boot()
    const kind = ops.kinds[0]
    assert.equal(kind.action, SUPERVISED_HANDOFF_ACTION)
    assert.deepEqual(Object.keys(kind.verbs).sort(), ['launch', 'preflight'])
    assert.equal(kind.verbs.launch?.writes, true, 'launch writes and must carry the shared write checks')
    assert.equal(Object.hasOwn(kind.verbs, 'dismiss'), false, 'dismiss is DSH-built-in and must not be declared')
    assert.deepEqual([...kind.openPhases], ['preflight-ok', 'preflight-failed', 'failed'])
  })

  test('the data directory name the card writes under stays ours', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    const runId = String(result.decision?.data?.runId)
    assert.ok(runDir(ops, runId).includes(`/${REDLINE_DATA_DIR_NAME}/`))
  })

  test('P0-1 the executor model and reasoning effort picked on the card reach the created session', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', {
      ...PAYLOAD,
      executor: { provider: 'provider-exec', model: 'model-exec', reasoningEffort: 'high' },
    })
    assert.equal(result.status, 'settled')
    assert.equal(result.decision?.phase, 'launched')
    assert.equal(ops.creates.length, 1)
    const createdOptions = ops.creates[0]?.agentOptions as { provider?: string; model?: string; reasoningEffort?: string } | undefined
    assert.deepEqual(createdOptions, {
      provider: 'provider-exec',
      model: 'model-exec',
      reasoningEffort: 'high',
    })
  })

  test('P2-11 retrying after a failed start reuses the prepared runId instead of creating an orphan run', async () => {
    const ops = await boot()
    ops.setCreateFails(true)
    const first = await act(ops, 'launch', PAYLOAD)
    assert.equal(first.decision?.phase, 'failed')
    const firstRunId = String(first.decision?.data?.runId)
    assert.ok(firstRunId.length > 0)

    ops.setCreateFails(false)
    const second = await act(ops, 'launch', PAYLOAD)
    assert.equal(second.decision?.phase, 'launched')
    assert.equal(second.decision?.data?.runId, firstRunId)
  })

  test('planned node probe scripts inside the task scope pass preflight; unowned missing scripts stay red', async () => {
    const ops = await boot()
    const plannedDetails = detailsOf({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['脚本存在'], scope: ['src', 'scripts/verify-new.mjs'] },
      ],
      probes: [{ taskId: 'T1', command: 'node scripts/verify-new.mjs' }],
    })
    const green = await act(ops, 'preflight', PAYLOAD, { details: plannedDetails, cardId: 'card-planned-ok' })
    assert.equal(green.status, 'settled')
    assert.equal(green.decision?.phase, 'preflight-ok')
    const checks = (green.decision?.data?.checks ?? []) as { id: string; level: string; detail: string }[]
    const probeCheck = checks.find(check => check.id === 'probes.commands')
    assert.equal(probeCheck?.level, 'green')
    assert.match(probeCheck?.detail ?? '', /由 T1 新建/)

    const unownedDetails = detailsOf({
      tasks: [
        { id: 'T1', title: '导出切片', acceptance: ['脚本存在'], scope: ['src'] },
      ],
      probes: [{ taskId: 'T1', command: 'node scripts/missing-unowned.mjs' }],
    })
    const red = await act(ops, 'launch', PAYLOAD, { details: unownedDetails, cardId: 'card-planned-red' })
    assert.equal(red.status, 'settled')
    assert.equal(red.decision?.phase, 'preflight-failed')
    assert.equal(ops.creates.length, 0, 'an unowned missing script must still block launch')
  })
})

// ---------------------------------------------------------------------------
// R1 · the human's permission tick
//
// The defect this pins: the card launched a supervised run whose ledger lives
// OUTSIDE the workspace, without forwarding `danger-full-access` — so the first
// note the main session wrote asked the host for an approval and the run parked
// there. The old dialog has always forwarded the value; the card must too, and
// both must use the one shared spelling.
// ---------------------------------------------------------------------------

describe('supervised handoff card — permission preset (R1)', () => {
  test('R1-3 a ticked box forwards the ONE shared preset to anchor.start', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', PAYLOAD)
    assert.equal(result.decision?.phase, 'launched')

    // `anchor.start` forwards `permissionPreset` and the session control applies
    // it through `permissionPresets.set`, so observing the applied value is the
    // end-to-end proof that the field survived the whole chain.
    assert.deepEqual(ops.presets.map(entry => entry.preset), [permissionPresetOf(true)],
      'the created session must receive the shared preset')
    assert.deepEqual(ops.presets.map(entry => entry.preset), [DANGER_FULL_ACCESS])
  })

  test('R1-4 an empty box omits the preset everywhere — "off" is never silently on', async () => {
    const ops = await boot()
    const result = await act(ops, 'launch', NO_PERMISSION)
    assert.equal(result.decision?.phase, 'launched')

    assert.deepEqual(ops.presets, [], 'no permission was applied to the new session')
    assert.equal(ops.creates.length, 1, 'the run still starts; only the permission is left at the host default')
    assert.equal(permissionPresetOf(false), undefined, 'the shared helper agrees on "off"')
  })

  test('R1-5 the payload refuses a click that forgets the switch', async () => {
    const ops = await boot()
    const refused = await act(ops, 'launch', { strict: false, useWorktree: false, visualEnabled: false })
    assert.equal(refused.status, 'refused')
    assert.match(String(refused.reason), /dangerFullAccess/)
    assert.equal(ops.creates.length, 0)
  })

  test('R1-6 an empty box turns the pre-flight yellow: the ledger is outside the workspace', async () => {
    const ops = await boot()
    const off = await act(ops, 'preflight', NO_PERMISSION)
    assert.equal(off.decision?.phase, 'preflight-ok', 'a warning row is not a red light')
    const offChecks = (off.decision?.data?.checks ?? []) as { id: string, level: string, detail: string, fix?: string }[]
    const row = offChecks.find(check => check.id === 'permission.ledger')
    assert.ok(row !== undefined, 'the unticked box must not read as an all-green report')
    assert.equal(row.level, 'yellow')
    assert.match(row.detail, /工作区外/)
    assert.match(row.detail, /danger-full-access/)
    assert.equal(typeof row.fix, 'string')

    // Positive control: a ticked box keeps the historical seven rows.
    const on = await act(ops, 'preflight', PAYLOAD)
    const onChecks = (on.decision?.data?.checks ?? []) as { id: string }[]
    assert.equal(onChecks.some(check => check.id === 'permission.ledger'), false,
      'a granted permission is not a warning')
  })
})

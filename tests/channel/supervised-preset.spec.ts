/**
 * PTC (Code Mode) supervision keeps the source agent preset. DSH 0.2.3-alpha.4
 * routes every nested `tools.*` call through `ctx.tools.guard()`, so a
 * supervised run no longer has to be downgraded to `standard`:
 *
 *   - R1: `anchor.plan` / `anchor.start` keep `agentPreset: 'ptc'` and never
 *         report `presetFrom`; the new session mounts `ptc` exactly like the
 *         source session, even when no `standard` preset is registered.
 *   - R2: L2 supervised `carrier.plan` / `carrier.start` keep `ptc` for the new
 *         carrier AND for `returnConfig`; the summary line says `ptc`.
 *   - R3: `standard` (and any custom non-PTC preset) stays byte-identical to
 *         the pre-change behavior: unchanged preset, no `presetFrom`.
 *   - negative: an unreadable source preset still fails closed with zero
 *         sessions created (the handoff never guesses a preset).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { createSession } from '../helpers/session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { apply, inject, name } from '../../src/host/index'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { anchorRequestFingerprint, composeAnchorOrProblem } from '../../src/shared/redline-anchor'

type GitRun = (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string }>
const run = promisify(execFile) as unknown as GitRun

const plugin = { name, inject, apply } as never
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const CARD = {
  task: '完成任务 T1',
  goal: '完成目标',
  acceptance: '单测与检查全绿',
  discipline: '主会话只规划分派审查',
}
const TASKS = 'T1 | 核心改动 | 文件存在 | src/**'
const HUMAN_TASK = '继续执行 T1'

interface CapturedRoute {
  readonly path: string
  readonly methods: readonly string[]
  fetch(request: Request): Promise<Response>
}

interface HarnessOptions {
  readonly sourcePreset: string
  /** The host's preset registry cannot name this session's preset. */
  readonly presetUnknown?: boolean
  /** Kept to prove a PTC supervised run never depends on `standard` existing. */
  readonly standardAvailable?: boolean
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd })
  return stdout.trim()
}

async function gitRepo(): Promise<string> {
  const cwd = tempRoot('preset-repo-')
  await git(cwd, ['init', '-q'])
  await git(cwd, ['config', 'user.email', 'preset@test'])
  await git(cwd, ['config', 'user.name', 'preset'])
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-qm', 'base'])
  return cwd
}

function notFound(): Error & { code: string } {
  return Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
}

async function boot(options: HarnessOptions) {
  const home = tempRoot('preset-home-')
  const cwd = await gitRepo()
  const ctx = new Context()
  const routes: CapturedRoute[] = []
  const mountedPresets: string[] = []
  const createdMetas: Record<string, unknown>[] = []
  const carrierLogs = new Map<string, unknown[]>()
  const liveAgents = new Map<string, unknown>()

  const systemPrompt = {
    context() { return () => {} },
    section() { return () => {} },
  }

  ctx.provide('connection', {
    fetch: { register(route: CapturedRoute) { routes.push(route); return () => {} } },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  ctx.provide('systemPrompt', systemPrompt)
  await ctx.plugin(SessionStore)
  ;(ctx.sessions as unknown as { flush: () => Promise<boolean> }).flush = async () => true
  await ctx.plugin(SessionProjectionRegistry)
  const sourceSession = createSession(ctx, undefined, { meta: { cwd, agentPreset: options.sourcePreset } })
  const sessionId = sourceSession.id as unknown as string

  const sourceAgent = {
    id: sessionId,
    session: sourceSession,
    ctx,
    options: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    followup(message: unknown) { this.inbox.nextTurn.push(message) },
  }

  ctx.provide('sessionQuery', {
    async listEvents() {
      return [{ type: 'turn/start' }, { type: 'turn/end' }]
    },
    async readSurface(id: string) {
      if (id !== sessionId) throw notFound()
      return {
        session: { id },
        inheritedEventCount: 0,
        capturedThroughSeq: 2,
        events: [
          { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '用户原话' }] } },
          { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手原话' }] } } },
        ],
      }
    },
    async readSession(id: string) {
      if (id === sessionId) return { session: { id }, events: [] }
      const events = carrierLogs.get(id)
      if (events === undefined) throw notFound()
      return { session: { id }, events: structuredClone(events) }
    },
  })

  ctx.provide('llm', {
    listProviders() { return [{ id: 'provider-a', name: 'Provider A' }] },
    async listModels() { return [{ id: 'model-a', name: 'Model A' }] },
    async resolveModelInfo(provider: string, model: string) {
      return {
        provider,
        id: model,
        name: 'Model A',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      }
    },
  })

  const standardAvailable = options.standardAvailable ?? true
  ctx.provide('agentPresets', {
    presetForSession() { return options.presetUnknown === true ? null : options.sourcePreset },
    async resolve(preset: string) {
      if (preset === 'standard' && !standardAvailable) return undefined
      return { id: preset }
    },
    async mount(_agentCtx: unknown, preset: string) {
      mountedPresets.push(preset)
      return { id: preset }
    },
    composedPreset(agentCtx: unknown) { return (agentCtx as { preset?: string }).preset },
  })

  ctx.provide('workspaceRegistry', {
    async resolveByPath(path: string) { return { id: 'ws-1', path } },
    get(id: string) {
      if (id !== 'ws-1') return undefined
      return { path: cwd, async attachSession() {} }
    },
  })

  ctx.provide('sessionTitle', {
    async set() {},
  })

  ctx.provide('agents', {
    get(id: string) {
      if (id === sessionId) return sourceAgent
      return liveAgents.get(id)
    },
    async create(createOptions: Record<string, unknown>) {
      const id = String(createOptions.sessionId)
      const meta = (createOptions.meta ?? {}) as Record<string, unknown>
      createdMetas.push(meta)
      const agentCtx = {
        preset: String(meta.agentPreset ?? ''),
        get(serviceName: string) { return serviceName === 'systemPrompt' ? systemPrompt : undefined },
      }
      const events: unknown[] = []
      carrierLogs.set(id, events)
      const created = {
        id,
        ctx: agentCtx,
        session: { id, header: { cwd: String(meta.cwd ?? cwd), agentPreset: String(meta.agentPreset ?? '') } },
        options: createOptions.agentOptions ?? { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
        inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
        followup(message: unknown) {
          this.inbox.nextTurn.push(message)
          events.push({ type: 'user/message', data: { message } })
        },
      }
      liveAgents.set(id, created)
      const setup = createOptions.setup as ((aCtx: unknown, ag: unknown) => Promise<void>) | undefined
      if (typeof setup === 'function') await setup(agentCtx, created)
      return { agent: created, async dispose() {} }
    },
  })

  await ctx.plugin(plugin, {} as never)
  const route = routes.find(item => item.path === REDLINE_CHANNEL_ROUTE)
  assert.ok(route !== undefined, 'channel route must register')

  const call = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const request = new Request(`http://localhost${REDLINE_CHANNEL_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const response = await route.fetch(request)
    return await response.json() as Record<string, unknown>
  }

  return { ctx, home, cwd, sessionId, mountedPresets, createdMetas, call }
}

describe('supervised preset preservation (PTC support)', () => {
  test('R1: anchor.plan and anchor.start keep ptc and never report presetFrom', async () => {
    const h = await boot({ sourcePreset: 'ptc' })
    const planned = await h.call({ op: 'anchor.plan', sessionId: h.sessionId, ...CARD })
    assert.equal(planned.ok, true)
    const planValue = planned.value as {
      snapshotFingerprint: string
      requestFingerprint: string
      config: { agentPreset: string; presetFrom?: string }
    }
    assert.equal(planValue.config.agentPreset, 'ptc', 'anchor.plan must keep the source ptc preset')
    assert.equal(planValue.config.presetFrom, undefined, 'a preserved preset has no downgrade to report')

    const started = await h.call({
      op: 'anchor.start',
      sessionId: h.sessionId,
      operationId: 'op-ptc-anchor-1',
      snapshotFingerprint: planValue.snapshotFingerprint,
      requestFingerprint: planValue.requestFingerprint,
      ...CARD,
    })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.deepEqual(h.mountedPresets, ['ptc'], 'anchor.start must mount ptc, never standard')
    assert.equal(h.createdMetas[0]?.agentPreset, 'ptc')
  })

  test('R1: a ptc anchored start succeeds even when the host has no standard preset', async () => {
    const h = await boot({ sourcePreset: 'ptc', standardAvailable: false })
    const planned = await h.call({ op: 'anchor.plan', sessionId: h.sessionId, ...CARD })
    assert.equal(planned.ok, true, JSON.stringify(planned))
    const planValue = planned.value as { snapshotFingerprint: string; requestFingerprint: string; config: { agentPreset: string } }
    assert.equal(planValue.config.agentPreset, 'ptc')
    const started = await h.call({
      op: 'anchor.start',
      sessionId: h.sessionId,
      operationId: 'op-ptc-no-standard',
      snapshotFingerprint: planValue.snapshotFingerprint,
      requestFingerprint: planValue.requestFingerprint,
      ...CARD,
    })
    assert.equal(started.ok, true, 'a missing standard preset must not block a ptc supervised run')
    assert.deepEqual(h.mountedPresets, ['ptc'])
  })

  test('R2: L2 supervised carrier.plan and carrier.start keep ptc for the carrier and returnConfig', async () => {
    const h = await boot({ sourcePreset: 'ptc' })
    const runPrepared = await prepareGuardRun(h.cwd, {
      goal: CARD.goal,
      acceptance: CARD.acceptance,
      discipline: CARD.discipline,
      tasks: TASKS,
      dshHome: h.home,
      enforcement: 'enforce',
      worktree: false,
    })

    const planned = await h.call({
      op: 'carrier.plan',
      sessionId: h.sessionId,
      humanTask: HUMAN_TASK,
      guardTier: 'supervised',
      guardRunId: runPrepared.runId,
    })
    assert.equal(planned.ok, true, JSON.stringify(planned))
    const planValue = planned.value as {
      operationId: string
      draftRevision: string
      prompt: string
      config: { agentPreset: string; presetFrom?: string }
      items: { label: string; text: string }[]
    }
    assert.equal(planValue.config.agentPreset, 'ptc', 'L2 carrier.plan must keep ptc')
    assert.equal(planValue.config.presetFrom, undefined)
    const configItem = planValue.items.find(item => item.label === '新会话配置与回程')
    assert.ok(configItem !== undefined && configItem.text.includes('ptc'), 'summary item must show ptc')

    const started = await h.call({
      op: 'carrier.start',
      sessionId: h.sessionId,
      humanTask: HUMAN_TASK,
      confirmationToken: planValue.draftRevision,
      finalText: planValue.prompt,
      guardTier: 'supervised',
      guardRunId: runPrepared.runId,
    })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.deepEqual(h.mountedPresets, ['ptc'], 'L2 carrier.start must mount ptc')
    assert.equal(h.createdMetas[0]?.agentPreset, 'ptc')

    // The frozen ledger is the return-path authority: both the carrier and the
    // config it will hand back must carry the untouched `ptc` preset.
    const dataDir = join(h.home, 'dsh-context-redline')
    const carrierFiles = (await readdir(dataDir)).filter(file => file.startsWith('redline-carrier-'))
    assert.equal(carrierFiles.length, 1, 'exactly one carrier operation must be persisted')
    const stored = JSON.parse(await readFile(join(dataDir, carrierFiles[0] as string), 'utf8')) as {
      executionInput: { confirmedConfig: { agentPreset: string }; returnConfig: { agentPreset: string } }
    }
    assert.equal(stored.executionInput.confirmedConfig.agentPreset, 'ptc')
    assert.equal(stored.executionInput.returnConfig.agentPreset, 'ptc')
  })

  test('R3: standard preset stays unchanged without presetFrom', async () => {
    const h = await boot({ sourcePreset: 'standard' })
    const planned = await h.call({ op: 'anchor.plan', sessionId: h.sessionId, ...CARD })
    assert.equal(planned.ok, true)
    const planValue = planned.value as { config: { agentPreset: string; presetFrom?: string } }
    assert.equal(planValue.config.agentPreset, 'standard')
    assert.equal(planValue.config.presetFrom, undefined)
  })

  test('R3: a custom non-PTC preset is preserved verbatim', async () => {
    const h = await boot({ sourcePreset: 'redline-custom' })
    const planned = await h.call({ op: 'anchor.plan', sessionId: h.sessionId, ...CARD })
    assert.equal(planned.ok, true)
    const planValue = planned.value as {
      snapshotFingerprint: string
      requestFingerprint: string
      config: { agentPreset: string; presetFrom?: string }
    }
    assert.equal(planValue.config.agentPreset, 'redline-custom')
    assert.equal(planValue.config.presetFrom, undefined)
    const started = await h.call({
      op: 'anchor.start',
      sessionId: h.sessionId,
      operationId: 'op-custom-preset',
      snapshotFingerprint: planValue.snapshotFingerprint,
      requestFingerprint: planValue.requestFingerprint,
      ...CARD,
    })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.deepEqual(h.mountedPresets, ['redline-custom'])
  })

  test('negative: an unreadable source preset fails closed and creates nothing', async () => {
    const h = await boot({ sourcePreset: 'ptc', presetUnknown: true })
    const planned = await h.call({ op: 'anchor.plan', sessionId: h.sessionId, ...CARD })
    assert.equal(planned.ok, false)
    assert.equal((planned.error as { code: string }).code, REDLINE_ERROR.internal)
    assert.match(String((planned.error as { message?: string }).message ?? ''), /incomplete/i)

    const composed = composeAnchorOrProblem(CARD)
    assert.equal(composed.ok, true)
    const started = await h.call({
      op: 'anchor.start',
      sessionId: h.sessionId,
      operationId: 'op-unknown-preset',
      snapshotFingerprint: composed.value.fingerprint,
      requestFingerprint: anchorRequestFingerprint(CARD),
      ...CARD,
    })
    assert.equal(started.ok, false)
    assert.equal(h.createdMetas.length, 0, 'no session may be created without a known preset')
  })
})

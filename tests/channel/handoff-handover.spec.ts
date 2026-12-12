/**
 * 督导全流程交接 · 跨模块集成测试（R2–R6）。
 *
 * 这里不走"某个函数的单元测试"，而是把真实联动装起来跑：
 *
 *   attachSupervisor（主会话护栏）  ·  GuardStore（台账）  ·  processScopeRequests（扩域审批）
 *   ·  installSubagentGuard（子会话护栏）  ·  host 事件（session/event、agent/disposed）
 *
 * 每个用例都写明"改回旧行为会怎样变红"，否则它不是守卫。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { scaledTimeout } from '../shared/test-budget'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  attachSupervisor, forgetSessionAttachments, outsideLedgerDenial, sessionPermissionOf,
} from '../../src/host/goal-supervisor/attach'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import {
  destructiveGitDenial, installSubagentGuard, resolveSupervisedAncestor, SUBAGENT_DENIAL_GIT,
} from '../../src/host/goal-supervisor/subagent-guard'
import {
  forgetReportedPending, parseScopeRequest, scopeRequestExample, scopeRequestHint, SCOPE_REQUEST_REQUIRED_FIELDS,
} from '../../src/host/goal-supervisor/scope'
import { liveLedgerSeqOf } from '../../src/host/goal-supervisor/live-ledger'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

const roots: string[] = []
const SESSIONS = ['main-1', 'main-2', 'main-3', 'main-4', 'sub-1']

/** 删除一个临时根目录，容忍子代理台账的异步落盘（与 attach 的清理同一条理由）。 */
async function removeRoot(root: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 5) throw error
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
}

afterEach(async () => {
  for (const sessionId of SESSIONS) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(removeRoot))
})

async function tmpRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

interface Mounted {
  readonly runId: string
  readonly root: string
  readonly cwd: string
  readonly attached: Awaited<ReturnType<typeof attachSupervisor>>
  readonly injected: string[]
  readonly fire: (event: unknown) => void
  readonly fireDisposed: (agent: unknown) => void
  /** Run the host's turn-stop hook, precisely like the harness does. */
  readonly turnStop: () => Promise<void>
  readonly permission: ReturnType<typeof sessionPermissionOf>
  readonly attachedRoot: string
  readonly ctx: unknown
}

interface MountOptions {
  readonly permission?: 'danger-full-access' | 'workspace-write' | 'none'
  readonly storageMode?: 'plugin-data' | 'legacy-docs'
  readonly scope?: readonly string[]
  readonly tasks?: string
  /** Enforce mode is what turns the write rules on; warn-only stands down. */
  readonly enforcement?: 'enforce' | 'warn-only'
  /** Child ids the fake registry still knows. */
  readonly knownChildren?: readonly string[]
}

/** Mount one supervisor exactly the way the host does, with only the faces it reads. */
async function mount(options: MountOptions = {}): Promise<Mounted> {
  const cwd = await tmpRoot('handover-ws-')
  const home = await tmpRoot('handover-home-')
  const run = await prepareGuardRun(cwd, {
    goal: '把交接链路修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: options.tasks ?? 'T1 | 交接 | 文件存在',
    ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    scopes: { T1: options.scope ?? ['src/**'] },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    ...(options.storageMode === 'legacy-docs' ? {} : { dshHome: home }),
  })
  // Bind the run to the main session (what a real attach writes into run.json),
  // then mount with that session id.
  const store = new GuardStore(run.root)
  const bound = await store.updateMeta(current => ({ ...current, sessionId: 'main-1' }))
  assert.ok(bound !== null)
  await mkdir(join(run.root, 'requests'), { recursive: true })

  const injected: string[] = []
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const presets = options.permission === undefined || options.permission === 'none'
    ? undefined
    : { current: () => options.permission }
  const known = new Set(options.knownChildren ?? [])
  const ctx = {
    get(name: string) {
      if (name === 'dshHomePath') return (...segments: string[]) => join(home, ...segments)
      if (name === 'permissionPresets' && presets !== undefined) return presets
      if (name === 'agents') return { get: (id: string) => (known.has(id) ? { id } : undefined) }
      return undefined
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers[name] = [...(handlers[name] ?? []), handler]
      return () => undefined
    },
  }
  const agentCtx = {
    get() { return undefined },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers[name] = [...(handlers[name] ?? []), handler]
      return () => undefined
    },
  }
  const agent = {
    id: 'main-1',
    session: { header: { cwd } },
    inject(message: { content?: readonly { text?: string }[] }) {
      for (const block of message.content ?? []) if (typeof block.text === 'string') injected.push(block.text)
    },
  }
  const attached = await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId: run.runId,
    cwd,
  })
  return {
    runId: run.runId,
    root: run.root,
    cwd,
    attached,
    injected,
    fire: (event: unknown) => { for (const handler of handlers['session/event'] ?? []) handler(undefined, event) },
    fireDisposed: (payload: unknown) => { for (const handler of handlers['agent/disposed'] ?? []) handler(payload) },
    turnStop: async () => {
      for (const handler of handlers['agent/turn-stopping'] ?? []) await handler()
    },
    permission: sessionPermissionOf(ctx, agent.session),
    attachedRoot: attached.store.root,
    ctx,
  }
}

/** Poll one predicate; a timeout is a failed assertion, not a flaky pass. */
const POLL_BUDGET_MS = scaledTimeout(4_000)

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = POLL_BUDGET_MS): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for: ${what}`)
}

async function stateOf(root: string): Promise<GuardState> {
  const raw = await readFile(join(root, 'tasks.json'), 'utf8')
  return JSON.parse(raw) as GuardState
}

async function eventsOf(root: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(join(root, 'state.jsonl'), 'utf8')
  return raw.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

// ---------------------------------------------------------------------------
// R2 · the main session's guard agrees with the host sandbox
// ---------------------------------------------------------------------------

describe('R2 · main-session ledger writes match the session permission', () => {
  test('R2-1 a plugin-data ledger write is refused while the session is workspace-write', async () => {
    const m = await mount({ permission: 'workspace-write' })
    assert.equal(m.permission, 'restricted')
    assert.equal(m.attachedRoot, m.root)
    const notes = join(m.root, 'tasks', 'T1', 'notes.md')
    const denial = m.attached.checkTool({ name: 'write', arguments: { file_path: notes } })
    assert.equal(denial, outsideLedgerDenial(join(m.root)))
    assert.match(denial ?? '', /工作区外/)
    assert.match(denial ?? '', /danger-full-access/)
    assert.match(denial ?? '', /不要再申请提权/)
    // The refusal must not pretend the ledger itself is writable.
    assert.equal(m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'run.json') } }) !== undefined, true)
  })

  test('R2-2 the same write is allowed once the session holds the preset', async () => {
    const m = await mount({ permission: 'danger-full-access', enforcement: 'enforce' })
    assert.equal(m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'tasks', 'T1', 'notes.md') } }), undefined)
    assert.equal(m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'requests', 'T1-1.json') } }), undefined)
    // The whitelist still wins over the permission: the ledger itself never opens.
    assert.match(
      m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'run.json') } }) ?? '',
      /只让写三样/,
    )
  })

  test('R2-3 a host that cannot answer stays exactly as before (unknown is not "restricted")', async () => {
    const m = await mount({ permission: 'none' })
    assert.equal(sessionPermissionOf({ get: () => undefined }, {}), 'unknown')
    assert.equal(sessionPermissionOf(undefined, {}), 'unknown')
    assert.equal(m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'tasks', 'T1', 'notes.md') } }), undefined)
  })

  test('R2-4 an in-workspace ledger needs no extra permission', async () => {
    const m = await mount({ permission: 'workspace-write', storageMode: 'legacy-docs', enforcement: 'enforce' })
    const notes = join(m.cwd, 'docs', 'guard', m.runId, 'tasks', 'T1', 'notes.md')
    assert.equal(m.attached.checkTool({ name: 'write', arguments: { file_path: notes } }), undefined)
  })

  test('R2-5 the permission never opens the whitelist, and a denied path stays denied', async () => {
    const m = await mount({ permission: 'danger-full-access', enforcement: 'enforce' })
    assert.match(
      m.attached.checkTool({ name: 'write', arguments: { file_path: join(m.root, 'tasks', 'T1', 'evil.md') } }) ?? '',
      /只让写三样/,
    )
    assert.match(
      m.attached.checkTool({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? '',
      /允许改动范围/,
    )
  })
})

// ---------------------------------------------------------------------------
// R3 + R4 · the scope deadlock: approve while the child is still alive
// ---------------------------------------------------------------------------

/** Fire the events a real main session produces when it writes one request file. */
async function writeRequestThroughEvents(m: Mounted, file: string, body: unknown): Promise<void> {
  const callId = `call-${file}`
  m.fire({
    type: 'tool/call',
    data: {
      callId,
      name: 'write',
      arguments: JSON.stringify({ file_path: join(m.root, 'requests', file), content: JSON.stringify(body) }),
    },
  })
  await writeFile(join(m.root, 'requests', file), JSON.stringify(body, null, 2), 'utf8')
  m.fire({ type: 'tool/result', data: { callId, message: { toolCallId: callId } } })
}

function requestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    status: 'pending',
    taskId: 'T1',
    id: 'r1',
    addedPaths: ['src/b.ts'],
    ...overrides,
  }
}

describe('R3 · a request written while a child is alive is decided immediately', () => {
  test('R3-1/R3-4 the approval lands in tasks.json and the main session is told', async () => {
    const m = await mount({ enforcement: 'enforce', knownChildren: ['child-live', 'child-gone'] })
    // A child is alive: the turn-end audit is skipped, which is exactly why the
    // approval may NOT wait for it.
    m.fire({ type: 'subagent/catalog', data: { version: 3, childId: 'child-live', name: 'worker', mode: 'continuable', label: 'w' } })

    await writeRequestThroughEvents(m, 'T1-r1.json', requestBody())

    await until(async () => (await stateOf(m.root)).tasks[0]?.scope.includes('src/b.ts') === true, 'scope approval')
    const state = await stateOf(m.root)
    assert.deepEqual(state.tasks[0]?.scope, ['src/**', 'src/b.ts'])
    const events = await eventsOf(m.root)
    assert.equal(events.some(event => event.type === 'scope.approved'), true, 'the approval is on the audit trail')
    await until(() => m.injected.some(text => text.includes('扩域已批准')), 'the main session was told')
    assert.match(m.injected.join('\n'), /src\/b\.ts/)
  })

  test('R3-2 a sensitive request is parked for a human, never auto-approved', async () => {
    const m = await mount({ enforcement: 'enforce' })
    await writeRequestThroughEvents(m, 'T1-secret.json', requestBody({ id: 'r2', addedPaths: ['.env'] }))
    await until(() => m.injected.length > 0 || true, 'settle')
    await new Promise(resolve => setTimeout(resolve, 50))
    const state = await stateOf(m.root)
    assert.deepEqual(state.tasks[0]?.scope, ['src/**'], 'a sensitive path is not granted')
    const parked = JSON.parse(await readFile(join(m.root, 'requests', 'T1-secret.json'), 'utf8')) as { requiresHuman?: boolean }
    assert.equal(parked.requiresHuman, true)
    const events = await eventsOf(m.root)
    assert.equal(events.some(event => event.type === 'scope.request'), true)
  })

  test('R3-3 no request file, no approval work at all', async () => {
    const m = await mount({ enforcement: 'enforce' })
    m.fire({ type: 'tool/call', data: { callId: 'c9', name: 'write', arguments: JSON.stringify({ file_path: 'src/in-scope.ts' }) } })
    m.fire({ type: 'tool/result', data: { callId: 'c9' } })
    await new Promise(resolve => setTimeout(resolve, 60))
    const events = await eventsOf(m.root)
    assert.equal(events.some(event => event.type === 'scope.approved'), false)
    assert.deepEqual((await stateOf(m.root)).tasks[0]?.scope, ['src/**'])
  })
})

describe('R4 · the child guard sees the approval on its very next call', () => {
  test('R4-1/R4-2 no one-second stale snapshot can reject freshly allowed work', async () => {
    const m = await mount({ enforcement: 'enforce', scope: ['src/**'] })
    const subCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: () => undefined }
        if (name === 'systemPrompt') return { context: () => () => undefined }
        return undefined
      },
      on() { return () => undefined },
    }
    const subAgent = { id: 'sub-1', session: { header: { cwd: m.cwd, origin: 'subagent', parentSession: 'main-1' } } }
    const info = await resolveSupervisedAncestor(m.ctx as never, subAgent as never, m.cwd)
    assert.ok(info !== null, 'the child must resolve the run that owns its parent')
    const guard = (await installSubagentGuard(m.ctx as never, subCtx as never, subAgent as never, info)).checkTool
    assert.match(guard({ name: 'write', arguments: { file_path: 'tools/b.ts' } }) ?? '', /允许改动范围/)

    // The main session writes the request; the SAME process approves it.
    await writeRequestThroughEvents(m, 'T1-r1.json', requestBody({ addedPaths: ['tools/b.ts'] }))
    await until(async () => (await stateOf(m.root)).tasks[0]?.scope.includes('tools/b.ts') === true, 'scope approval')

    // No `refresh()`, no sleep: the published state is adopted synchronously.
    assert.equal(guard({ name: 'write', arguments: { file_path: 'tools/b.ts' } }), undefined)
  })
})

// ---------------------------------------------------------------------------
// R5 · activeSubagents cannot leak
// ---------------------------------------------------------------------------

function catalog(m: Mounted, name: string, childId: string): void {
  m.fire({ type: 'subagent/catalog', data: { version: 3, childId, name, mode: 'continuable', label: name } })
}

function settlement(name: string, sentence: string, childId?: string): Record<string, unknown> {
  return {
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: `Background subagent ${name} ${sentence}` }],
      ...(childId === undefined ? {} : { source: { kind: 'subagent-settled', form: 'notice', stopReason: 'error', senderSessionId: childId } }),
    },
  }
}

async function auditRan(root: string): Promise<boolean> {
  const events = await eventsOf(root)
  return events.some(event => event.type === 'probe.run')
    || events.some(event => event.type === 'task.started')
    || events.some(event => event.type === 'acceptance.passed')
}

describe('R5 · a child that dies can never lock the audit out', () => {
  test('R5-1/R5-2 a running child holds the audit, and a clean finish releases it', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    await m.turnStop()
    await new Promise(resolve => setTimeout(resolve, 40))
    const before = await eventsOf(m.root)
    assert.equal(before.some(event => event.type === 'acceptance.passed'), false, 'a live child must hold the audit')

    m.fire(settlement('worker', 'finished and will do no further work unless you send it more.', 'child-live'))
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return (await eventsOf(m.root)).some(event => event.type === 'acceptance.passed')
    }, 'the audit after a clean finish')
  })

  test('R5-3 a child that FAILED also releases it (the old regex only knew "finished")', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    m.fire(settlement('worker', 'failed before it finished.'))
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditRan(m.root)
    }, 'the audit after a failure settlement')
  })

  test('R5-4 a cancelled child releases it through the settlement source', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    m.fire(settlement('worker', 'was stopped before it finished.', 'child-live'))
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditRan(m.root)
    }, 'the audit after a cancelled settlement')
  })

  test('R5-5 a disposal event with the right parent releases it even with no notice at all', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    m.fireDisposed({ agent: { id: 'child-live', session: { header: { parentSession: 'main-1' } } } })
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditRan(m.root)
    }, 'the audit after a disposal')
  })

  test('R5-6 the registry cross-check drops a child the host no longer knows', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    // The registry knows another child, not this one: it has settled.
    catalog(m, 'ghost', 'child-gone')
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditRan(m.root)
    }, 'the audit after the registry cross-check')
  })
})

// ---------------------------------------------------------------------------
// R6 · the request protocol is readable, and git denial does not misfire
// ---------------------------------------------------------------------------

describe('R6 · scope requests explain themselves', () => {
  test('R6-4 the sample and the checker share one definition (round trip)', () => {
    const sample = scopeRequestExample('T1')
    const parsed = parseScopeRequest(sample, 'T1')
    assert.equal(parsed.ok, true, 'the documented minimum MUST be legal, or the guidance lies')
    if (parsed.ok) assert.deepEqual(parsed.request.addedPaths, ['src/your-file.ts'])
    for (const field of SCOPE_REQUEST_REQUIRED_FIELDS) assert.ok(sample.includes(`"${field}"`), `sample names ${field}`)
    assert.ok(scopeRequestHint('T1').includes(sample), 'the hint quotes the same sample')
  })

  test('R6-1/R6-2/R6-3 broken requests say exactly what is wrong', () => {
    const missing = parseScopeRequest(JSON.stringify({ status: 'pending', taskId: 'T1', id: 'x' }), 'T1')
    assert.equal(missing.ok, false)
    assert.match(missing.ok ? '' : missing.reason, /缺字段 version/)

    const brokenJson = parseScopeRequest('{ not json', 'T1')
    assert.match(brokenJson.ok ? '' : brokenJson.reason, /不是合法 JSON/)

    const wrongTask = parseScopeRequest(JSON.stringify(requestBody({ taskId: 'T9' })), 'T1')
    assert.match(wrongTask.ok ? '' : wrongTask.reason, /T9/)

    const unsafe = parseScopeRequest(JSON.stringify(requestBody({ addedPaths: ['/etc/passwd'] })), 'T1')
    assert.match(unsafe.ok ? '' : unsafe.reason, /\/etc\/passwd/)

    const empty = parseScopeRequest(JSON.stringify(requestBody({ addedPaths: [] })), 'T1')
    assert.match(empty.ok ? '' : empty.reason, /空数组/)

    const badStatus = parseScopeRequest(JSON.stringify(requestBody({ status: 'approved' })), 'T1')
    assert.match(badStatus.ok ? '' : badStatus.reason, /pending/)
  })

  test('R6-4b an unreadable file on disk is recorded, not silently dropped', async () => {
    const m = await mount({ enforcement: 'enforce' })
    await writeFile(join(m.root, 'requests', 'T1-broken.json'), '{ nope', 'utf8')
    await writeRequestThroughEvents(m, 'T1-broken2.json', requestBody({ id: 'r-broken', addedPaths: ['src/c.ts'] }))
    await until(
      async () => (await eventsOf(m.root)).some(event => String(event.message ?? '').includes('没读懂')),
      'the unreadable request is reported',
    )
    const events = await eventsOf(m.root)
    const report = events.find(event => String(event.message ?? '').includes('没读懂'))
    assert.match(String(report?.message), /requests\/T1-broken\.json|requests\/T1-broken2\.json/)
    assert.match(String(report?.message), /不是合法 JSON|缺字段|taskId/)
  })
})

describe('R6 · destructive git denial does not misfire', () => {
  test('R6-5 a document that merely mentions git is not an execution', () => {
    // A heredoc body is DATA: prose that says "git commit" is not one.
    assert.equal(destructiveGitDenial("cat > notes.md <<'EOF'\n禁止 git commit -m x\nEOF"), undefined)
    // The same words in command position are still refused.
    assert.equal(destructiveGitDenial('cat > notes.md <<EOF\nEOF\ngit commit -m x'), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial('git commit -m x'), SUBAGENT_DENIAL_GIT)
    // And `bash -lc '...'` is a real execution, not data.
    assert.equal(destructiveGitDenial("bash -lc 'git push origin HEAD'"), SUBAGENT_DENIAL_GIT)
    assert.match(SUBAGENT_DENIAL_GIT, /下一步/)
  })

  test('R6-6 restoring a build tool own output is allowed, source code is not', () => {
    assert.equal(destructiveGitDenial('git checkout -- next-env.d.ts'), undefined)
    assert.equal(destructiveGitDenial('git checkout -- app/next-env.d.ts'), undefined)
    assert.equal(destructiveGitDenial('git checkout -- tsconfig.tsbuildinfo'), undefined)
    assert.equal(destructiveGitDenial('git checkout -- src/app.ts'), SUBAGENT_DENIAL_GIT)
    assert.match(SUBAGENT_DENIAL_GIT, /下一步/)
    // History rewrites stay refused whatever the paths look like.
    assert.equal(destructiveGitDenial('git commit -m x'), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial('git reset --hard HEAD'), SUBAGENT_DENIAL_GIT)
  })

  test('R6-8 the denial is plain: what happened, and the one next move', () => {
    assert.doesNotMatch(SUBAGENT_DENIAL_GIT, /enforce|warn-only|scope\b/)
    assert.match(SUBAGENT_DENIAL_GIT, /下一步：/)
  })
})

// ---------------------------------------------------------------------------
// R7 · 申请文件的三态：已经有结论的、属于别的任务的，都不许再报「没读懂」
//
// 旧行为：`parseScopeRequest` 把 `status !== 'pending'` 与 `taskId !== 当前任务`
// 一律判成非法，于是「刚批准完」立刻触发一次 `setup.failed` 并注入
// 「【扩域申请没读懂，没有生效】」——申请已经生效，却告诉人没生效。
// ---------------------------------------------------------------------------

/** The audit starts with its probes; nothing else runs before them. */
async function auditStarted(root: string): Promise<boolean> {
  return (await eventsOf(root)).some(event => event.type === 'probe.run')
}

describe('R7 · a decided or foreign request file is silent, a broken one is not', () => {
  test('R7-1 an approved request is not re-reported on the next scan', async () => {
    const m = await mount({ enforcement: 'enforce' })
    // 第一次：正常批准，文件被写回 status: 'approved'。
    await writeRequestThroughEvents(m, 'T1-r1.json', requestBody())
    await until(async () => (await stateOf(m.root)).tasks[0]?.scope.includes('src/b.ts') === true, 'the first approval')
    // 第二次：同一个目录里已经有结论的文件 + 一条新的申请 → 只会批准新的那条。
    await writeRequestThroughEvents(m, 'T1-r2.json', requestBody({ id: 'r2', addedPaths: ['src/c.ts'] }))
    await until(async () => (await stateOf(m.root)).tasks[0]?.scope.includes('src/c.ts') === true, 'the second approval')

    assert.equal(m.injected.some(text => text.includes('没读懂')), false, 'an approved file is history, not a syntax error')
    const scopeFailures = (root_: Record<string, unknown>[]): number =>
      root_.filter(event => event.type === 'setup.failed' && event.step === 'scope-request').length
    assert.equal(scopeFailures(await eventsOf(m.root)), 0, 'a successful approval must not fail setup')
    // 回合末审计也会再扫一遍同一个目录，同样必须安静。
    await m.attached.handler()
    assert.equal(scopeFailures(await eventsOf(m.root)), 0)
  })

  test('R7-2 a request that belongs to another legal task is skipped, not reported', async () => {
    const m = await mount({
      enforcement: 'enforce',
      tasks: 'T1 | 交接 | 文件存在\nT2 | 第二步 | 文件存在',
    })
    // T2 还没开跑，但它是本次 run 的合法任务：T1 这一轮扫描不该把它当成坏文件。
    m.fire({
      type: 'tool/call',
      data: {
        callId: 'c-foreign',
        name: 'write',
        arguments: JSON.stringify({ file_path: join(m.root, 'requests', 'T2-r1.json') }),
      },
    })
    await writeFile(join(m.root, 'requests', 'T2-r1.json'), JSON.stringify(requestBody({ taskId: 'T2', id: 'r2' })), 'utf8')
    m.fire({ type: 'tool/result', data: { callId: 'c-foreign', message: { toolCallId: 'c-foreign' } } })
    await new Promise(resolve => setTimeout(resolve, 60))

    assert.equal(m.injected.some(text => text.includes('没读懂')), false, 'a sibling task request is not a broken file')
    const events = await eventsOf(m.root)
    assert.equal(events.some(event => event.step === 'scope-request'), false)
    // 它也没有被当成 T1 的扩域：T1 的 scope 一动不动，文件仍然是 pending。
    assert.deepEqual((await stateOf(m.root)).tasks[0]?.scope, ['src/**'])
    const parked = JSON.parse(await readFile(join(m.root, 'requests', 'T2-r1.json'), 'utf8')) as { status: string }
    assert.equal(parked.status, 'pending', 'T2 own request must stay pending for T2')
  })

  test('R7-3 a request for a task this run never had is still reported', async () => {
    const m = await mount({ enforcement: 'enforce' })
    await writeFile(join(m.root, 'requests', 'T999-r1.json'), JSON.stringify(requestBody({ taskId: 'T999' })), 'utf8')
    // 触发一次扫描：写一条正常申请即可（同一个目录会被一起读到）。
    await writeRequestThroughEvents(m, 'T1-r1.json', requestBody())
    await until(
      async () => (await eventsOf(m.root)).some(event => String(event.message ?? '').includes('没读懂')),
      'the unknown task is reported',
    )
    const report = (await eventsOf(m.root)).find(event => String(event.message ?? '').includes('没读懂'))
    assert.match(String(report?.message), /T999-r1\.json/)
    assert.match(String(report?.message), /T999/)
    await until(() => m.injected.some(text => text.includes('没读懂')), 'the main session is told')
  })
})

// ---------------------------------------------------------------------------
// R8 · 转人工审批的申请必须让主会话知道（旧实现只写文件，一句话都不说）
// ---------------------------------------------------------------------------
describe('R8 · a request parked for a human is announced, once', () => {
  test('R8-1 the main session is told which request waits for a human, and not told twice', async () => {
    const m = await mount({ enforcement: 'enforce' })
    // 敏感路径 → 转人工审批，scope 不动。
    await writeRequestThroughEvents(m, 'T1-secret.json', requestBody({ id: 'r-secret', addedPaths: ['.env'] }))
    await until(() => m.injected.some(text => text.includes('已转人工审批')), 'the main session is told about the human round-trip')
    const notices = m.injected.filter(text => text.includes('已转人工审批'))
    assert.equal(notices.length, 1, 'one request is one notice')
    assert.match(notices[0] ?? '', /\.env/, 'the notice names the exact path')
    assert.match(notices[0] ?? '', /人工批准|等待/, 'and says what is being waited on')
    assert.deepEqual((await stateOf(m.root)).tasks[0]?.scope, ['src/**'], 'a parked request never widens the scope')

    // 第二轮扫描（另一条申请被处理）不得把同一条通知再刷一遍。
    await writeRequestThroughEvents(m, 'T1-r2.json', requestBody({ id: 'r2', addedPaths: ['src/c.ts'] }))
    await until(async () => (await stateOf(m.root)).tasks[0]?.scope.includes('src/c.ts') === true, 'the later approval')
    assert.equal(
      m.injected.filter(text => text.includes('已转人工审批')).length,
      1,
      'the same parked request must not be announced on every scan',
    )

    // 去重的单位是「这一条申请」，不是「这个进程」：清掉记录后同一条申请会重新提醒
    // （文件还在磁盘上等人工，人没有处理完之前它一直是未决定状态）。
    forgetReportedPending()
    await writeRequestThroughEvents(m, 'T1-r3.json', requestBody({ id: 'r3', addedPaths: ['src/d.ts'] }))
    await until(
      () => m.injected.filter(text => text.includes('已转人工审批')).length === 2,
      'a fresh scan re-announces the still-undecided request',
    )
  })
})

// ---------------------------------------------------------------------------
// R9 · `send_message` 续跑的子会话仍然带着 childId（否则三条兜底清理全部失效）
// ---------------------------------------------------------------------------
describe('R9 · a resumed subagent keeps its child id', () => {
  /** 主会话用 send_message 把已经首轮结束的子会话续跑起来。 */
  function resumeThroughEvents(m: Mounted, name: string): void {
    m.fire({
      type: 'tool/call',
      data: { callId: 'c-send', name: 'send_message', arguments: JSON.stringify({ agent: name, message: '继续' }) },
    })
    m.fire({ type: 'tool/result', data: { callId: 'c-send', message: { toolCallId: 'c-send' } } })
  }

  test('R9-1 a disposal with the right parent releases the RESUMED child', async () => {
    const m = await mount({ knownChildren: ['child-live'] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    // 首轮结束：活跃表里那条被删掉，正是旧代码丢掉 childId 的那一刻。
    m.fire(settlement('worker', 'finished and will do no further work unless you send it more.', 'child-live'))
    resumeThroughEvents(m, 'worker')

    // 续跑期间这台子会话仍然占着审计（证明它真的被恢复成活跃条目）。
    await m.turnStop()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(await auditStarted(m.root), false, 'a resumed child still holds the audit')

    // 之后它只在 `agent/disposed` 里消失，没有任何文案通知。
    m.fireDisposed({ agent: { id: 'child-live', session: { header: { parentSession: 'main-1' } } } })
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditStarted(m.root)
    }, 'the audit after the disposal of a resumed child')
  })

  test('R9-2 a resumed child the registry no longer knows is pruned, and the audit resumes', async () => {
    // 注册表里没有这个 id：续跑回来的子会话在下一轮 turn-stopping 被交叉核对清掉。
    const m = await mount({ knownChildren: [] })
    await writeFile(join(m.cwd, 'a.ts'), 'ok\n')
    catalog(m, 'worker', 'child-live')
    m.fire(settlement('worker', 'failed before it finished.', 'child-live'))
    resumeThroughEvents(m, 'worker')
    await until(async () => {
      await m.turnStop()
      await new Promise(resolve => setTimeout(resolve, 10))
      return auditStarted(m.root)
    }, 'the audit after the registry cross-check drops a resumed child')
  })
})

// ---------------------------------------------------------------------------
// R10 · 边界防御：缺会话不冒充「受限」、apply_patch 不绕过台账权限、解绑清缓存
// ---------------------------------------------------------------------------
describe('R10 · boundary defence around the ledger permission', () => {
  test('R10-1 an absent session is "unknown", never "restricted"', () => {
    // 宿主的权限断言只看会话：没有会话就没有结论，不能默认成「被限制」——
    // 那会把每一次正常台账写入都判成越权。
    const presets = { current: () => 'workspace-write' }
    const ctx = { get: () => presets }
    assert.equal(sessionPermissionOf(ctx, { id: 's1' }), 'restricted', 'a real session is still judged')
    assert.equal(sessionPermissionOf(ctx, undefined), 'unknown', 'no session ⇒ no permission fact')
    assert.equal(sessionPermissionOf(ctx, null), 'unknown')
  })

  test('R10-2 apply_patch cannot slip past the out-of-workspace ledger check', async () => {
    // 会话只有 workspace-write：台账（在工作区外）这条提前拒绝必须同样拦住补丁，
    // 否则 apply_patch 只是换了个工具名就绕过了。
    const m = await mount({ permission: 'workspace-write' })
    const patch = [
      '*** Begin Patch',
      `*** Update File: ${join(m.root, 'tasks', 'T1', 'notes.md')}`,
      '@@',
      '-x',
      '+y',
      '*** End Patch',
    ].join('\n')
    assert.equal(m.attached.checkTool({ name: 'apply_patch', arguments: { input: patch } }), outsideLedgerDenial(join(m.root)))
    // 工作区内的补丁不归这条规则管（它由 scope 规则判定）。
    const inside = ['*** Begin Patch', '*** Add File: src/ok.ts', '+x', '*** End Patch'].join('\n')
    assert.notEqual(m.attached.checkTool({ name: 'apply_patch', arguments: { input: inside } }), outsideLedgerDenial(join(m.root)))
  })

  test('R10-4 an apply_patch that lands a request file also triggers the approval', async () => {
    // warn-only 下主会话可以用 apply_patch；它的目标路径写在补丁正文里，所以
    // 「这次写入是不是一条扩域申请」必须用同一个路径读者判断，否则批准永远不来。
    const m = await mount()
    const target = join(m.root, 'requests', 'T1-patch.json')
    m.fire({
      type: 'tool/call',
      data: {
        callId: 'c-patch',
        name: 'apply_patch',
        arguments: JSON.stringify({
          input: ['*** Begin Patch', `*** Add File: ${target}`, '+{ "status": "pending" }', '*** End Patch'].join('\n'),
        }),
      },
    })
    await writeFile(target, JSON.stringify(requestBody({ id: 'r-patch', addedPaths: ['src/patch.ts'] })), 'utf8')
    m.fire({ type: 'tool/result', data: { callId: 'c-patch', message: { toolCallId: 'c-patch' } } })
    await until(
      async () => (await stateOf(m.root)).tasks[0]?.scope.includes('src/patch.ts') === true,
      'the apply_patch write is recognized as a scope request',
    )
  })

  test('R10-3 detach drops the process-wide ledger snapshot for that run', async () => {
    const m = await mount({ enforcement: 'enforce' })
    assert.ok(liveLedgerSeqOf(m.root) > 0, 'the store published when it wrote the ledger')
    m.attached.detach()
    assert.equal(liveLedgerSeqOf(m.root), 0, 'a detached attachment must not answer from its own snapshot')
  })
})

// ---------------------------------------------------------------------------
// R11 · heredoc 正文只在「真的只是数据」时才被跳过
//
// 旧实现无条件跳过 heredoc 正文，于是 `sh <<'EOF'`、`bash <<EOF`、
// `cat > x <<EOF` + `$(git push)` 里的 git 写命令整段隐形，破坏性 git 拦截被一行
// heredoc 直接绕过。这里钉住「什么时候跳过、什么时候必须继续扫」。
// ---------------------------------------------------------------------------
describe('R11 · a heredoc body is data only when it really is data', () => {
  test('R11-1 a quoted delimiter for a NON-interpreter command stays data', () => {
    // 正例：文档正文里提到 git commit，命令是 cat，分隔符加引号 → 放行。
    assert.equal(destructiveGitDenial("cat > notes.md <<'EOF'\n禁止 git commit -m x\nEOF"), undefined)
    assert.equal(destructiveGitDenial('cat > notes.md <<"EOF"\n禁止 git commit -m x\nEOF'), undefined)
    assert.equal(destructiveGitDenial('cat > notes.md <<\\EOF\n禁止 git commit -m x\nEOF'), undefined)
    // 命令位里的文档名带 `node`/`sh` 这种词不算解释器入口（那是文件名，不是命令）。
    assert.equal(destructiveGitDenial("cat > node-notes.md <<'EOF'\ngit commit -m x\nEOF"), undefined)
  })

  test('R11-2 a body handed to a shell/interpreter is scanned even when quoted', () => {
    assert.equal(destructiveGitDenial("sh <<'EOF'\ngit reset --hard HEAD\nEOF"), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial("bash <<'EOF'\ngit commit -m x\nEOF"), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial("sudo bash <<'EOF'\ngit tag v1\nEOF"), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial("cat > x <<'EOF' && sh <<'EOF'\ngit push\nEOF"), SUBAGENT_DENIAL_GIT)
    // 解释器把 stdin 当脚本的其他形状同样算执行。
    assert.equal(destructiveGitDenial("python3 - <<'EOF'\nimport os\nos.system('git push')\nEOF"), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial("node <<'EOF'\nrequire('child_process').execSync('git commit -m x')\nEOF"), SUBAGENT_DENIAL_GIT)
  })

  test('R11-3 an unquoted body is expanded, so it is never data', () => {
    assert.equal(destructiveGitDenial('bash <<EOF\ngit commit -m x\nEOF'), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial('cat > notes.md <<EOF\n$(git push)\nEOF'), SUBAGENT_DENIAL_GIT)
    assert.equal(destructiveGitDenial('cat > notes.md <<-EOF\n\tgit reset --hard HEAD\nEOF'), SUBAGENT_DENIAL_GIT)
  })

  // 前缀/选项/子壳/版本号：命令位被它们挡住时旧实现直接 `break`，于是
  // `sudo -u root bash <<'EOF'` 这类「真的交给解释器」的形状整段隐形。
  test('R11-4 an interpreter hidden behind prefixes, options, a subshell or a version number is still found', () => {
    // `sudo -u root bash`：`-u` 的取值 `root` 不是命令，命令是后面的 bash。
    assert.equal(destructiveGitDenial("sudo -u root bash <<'EOF'\ngit reset --hard\nEOF"), SUBAGENT_DENIAL_GIT)
    // `env -i` 是开关（不取值），命令仍是 sh。
    assert.equal(destructiveGitDenial("env -i sh <<'EOF'\ngit reset --hard\nEOF"), SUBAGENT_DENIAL_GIT)
    // 子壳的 `(` 和命令名连在一起，剥掉分组记号后才认得出 bash。
    assert.equal(destructiveGitDenial("(bash <<'EOF'\ngit commit -m x\nEOF)"), SUBAGENT_DENIAL_GIT)
    // 带小版本号的解释器名同样是解释器。
    assert.equal(
      destructiveGitDenial("python3.11 <<'EOF'\nimport os; os.system('git push')\nEOF"),
      SUBAGENT_DENIAL_GIT,
    )
    assert.equal(destructiveGitDenial("python2.7 <<'EOF'\nimport os; os.system('git tag v1')\nEOF"), SUBAGENT_DENIAL_GIT)
    // 重定向词挡在命令前面时，命令位仍在它后面。
    assert.equal(destructiveGitDenial("2>/dev/null bash <<'EOF'\ngit commit -m x\nEOF"), SUBAGENT_DENIAL_GIT)
    // 反例：普通的文档写入仍然是数据，不能被这些放宽误杀。
    assert.equal(destructiveGitDenial("cat > notes.md <<'EOF'\n禁止 git commit\nEOF"), undefined)
    assert.equal(destructiveGitDenial("cat > node-notes.md <<'EOF'\n禁止 git commit\nEOF"), undefined)
  })
})

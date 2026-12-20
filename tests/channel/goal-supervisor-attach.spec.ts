import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  armSupervisorGoal, attachSupervisor, attachedSupervisorFor, forgetSupervisor, forgetSessionAttachments,
  mountPhaseOf, nextRunPhase, resumeSupervisorGoal, reviveRunFromConversation, watchGoalSupervisors,
} from '../../src/host/goal-supervisor/attach'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { GuardState, RunMeta } from '../../src/host/goal-supervisor/schema'

const git = promisify(execFile)
const roots: string[] = []

/**
 * 删除一个临时根目录，容忍第二条写入路径。
 *
 * 子代理台账在 `session/event` 里异步落盘；测试体结束后那条写可能还在进行，立刻 `rm`
 * 会撞上 ENOTEMPTY（目录被重新创建）。重试几次，等它写完再删。
 */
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
  for (const sessionId of [
    'session-supervisor', 's', 's-bg', 's-bg-claimed', 'session-cold', 'session-reopen', 'session-mirror',
    's-nav', 's-nav-blocked', 's-nav-same-ms', 's-nav-attempts', 's-nav-probe',
    's-nav-detach', 's-nav-disabled', 's-nav-probe-missing', 's-nav-gate',
  ]) {
    forgetSessionAttachments(sessionId)
  }
  await Promise.all(roots.splice(0).map(removeRoot))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-attach-'))
  roots.push(root)
  return root
}

async function prepared(cwd: string): Promise<string> {
  const run = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 状态落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
  })
  return run.runId
}

/**
 * 把这条 run 伪装成“上一个宿主进程写的”：同一个台账，不同的 bootId。
 *
 * `prepareGuardRun` 会写下当前进程的 bootId，所以不伪装的话，arm 看到的是
 * “同一进程里的重建”，按新规则不该暂停。
 */
async function simulateRestart(cwd: string, runId: string): Promise<void> {
  const path = join(cwd, 'docs', 'guard', runId, 'run.json')
  const meta = JSON.parse(await readFile(path, 'utf8')) as RunMeta
  await writeFile(path, `${JSON.stringify({ ...meta, bootId: 'boot-before-restart' }, null, 2)}\n`, 'utf8')
}

describe('goal-supervisor attach', () => {
  test('registers the frozen card as a section, arms the goal after mount and audits light probes', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')

    const contexts: { name: string; order: number; text: () => string }[] = []
    const sections: { name: string; order: number; text: () => string }[] = []
    const handlers: Record<string, () => void | Promise<void>> = {}
    let created: { objective: string } | undefined
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => undefined,
          create: (_agent: unknown, request: { objective: string }) => { created = request },
        }
      },
    }
    const agentCtx = {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          context: (input: { name: string; order: number; text: () => string }) => { contexts.push(input) },
          section: (input: { name: string; order: number; text: () => string }) => { sections.push(input) },
        }
      },
      on(name: string, handler: () => void | Promise<void>) { handlers[name] = handler },
    }

    const attached = await attachSupervisor({
      ctx: ctx as never,
      agentCtx: agentCtx as never,
      agent: { id: 'session-supervisor' } as never,
      runId,
      cwd,
    })

    // v2: no per-step runtime context at all. The frozen card is written ONCE as
    // a prompt section, in full, so the provider's prefix cache can reuse it.
    assert.deepEqual(contexts, [], 'no per-step state context is injected')
    assert.deepEqual(sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.deepEqual(sections.map(item => item.order), [RUNTIME_ANCHOR_ORDER])
    assert.equal(
      sections[0]!.text(),
      '目标：把目标漂移修好\n\n验收：所有任务 DONE\n\n纪律：主会话只规划/分派/审查',
      'the registered text is the whole card, verbatim',
    )
    // Attaching never touches the goal service: `setup` runs before the agent is live.
    // (Snapshotted, because `assert.equal` narrows the live variable.)
    const createdBeforeArm = created as { objective: string } | undefined
    assert.equal(createdBeforeArm, undefined)

    const beforeArm = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(beforeArm.sessionId, 'session-supervisor')
    assert.equal(beforeArm.setup.goal, false)
    assert.equal(beforeArm.setup.anchors, true)

    // Arming after the agent entered the registry is what creates the goal.
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 'session-supervisor' } as never, cwd, runId })
    assert.equal(armed, true)
    const createdAfterArm = created as { objective: string } | undefined
    assert.ok(createdAfterArm?.objective.includes('把目标漂移修好'))

    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'running')
    assert.equal(meta.setup.goal, true)

    assert.equal(typeof handlers['agent/turn-stopping'], 'function')
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    // v2: the audit is the plugin's own deterministic acceptance — one passing
    // probe and nothing out of scope is enough, with no claim and no model call.
    assert.deepEqual(state.activeTaskIds, [], 'the task finished without staying in flight')
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.tasks[0]?.probeResults.P1?.result, 'pass')
    assert.equal(state.tasks[0]?.lastAcceptance?.passed, true)

    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
    assert.ok(events.some(line => (JSON.parse(line) as { type: string }).type === 'probe.run'))
  })

  test('H3 发给执行会话的任务清单带上 kind：只有非 behavior 的任务多一段', async () => {
    const cwd = await workspace()
    const runId = await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 写代码 | 文件存在\nT2 | 写文档 | 文件存在',
      taskKinds: { T2: 'docs' },
    }).then(result => result.runId)
    let created: { objective: string } | undefined
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => undefined,
          create: (_agent: unknown, request: { objective: string }) => { created = request },
        }
      },
    }
    const armed = await armSupervisorGoal({
      ctx: ctx as never,
      agent: { id: 'session-supervisor' } as never,
      cwd,
      runId,
    })
    assert.equal(armed, true)
    const objective = (created as { objective: string } | undefined)?.objective ?? ''
    assert.match(objective, /T2 \| 写文档 \| 类型：docs（只写文档与证据，改动只能是 \.md 或落在 evidence\/ 里）/)
    assert.ok(!/T1 \| 写代码 \| 类型：/.test(objective), 'behavior 是缺省读法，不进清单噪音')
  })

  test('enforce mode denies writes outside the task scope and all shell commands', async () => {
    const cwd = await workspace()
    const runId = await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    }).then(result => result.runId)
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'systemPrompt') return undefined
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd })
    assert.ok(guardFn !== undefined)
    const inside = guardFn?.({ name: 'write', arguments: { file_path: 'src/a.ts' } })
    assert.equal(inside, undefined)
    const outside = guardFn?.({ name: 'write', arguments: { file_path: 'docs/x.md' } })
    assert.match(outside ?? '', /允许改动范围/)
    const guardPath = guardFn?.({ name: 'write', arguments: { file_path: `docs/guard/${runId}/tasks/T1/notes.md` } })
    assert.equal(guardPath, undefined)
    assert.match(guardFn?.({ name: 'bash', arguments: { command: 'rm -rf /' } }) ?? '', /子会话/)
    assert.match(guardFn?.({ name: 'update_goal', arguments: { action: 'complete' } }) ?? '', /不能标记目标完成/)
  })

  test('enforce mode allows only notes, review and request files inside the run directory', async () => {
    const cwd = await workspace()
    const runId = await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
      enforcement: 'enforce',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    }).then(result => result.runId)
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd })
    const deny = (filePath: string): string | undefined => guardFn?.({ name: 'write', arguments: { file_path: filePath } })
    // The three legal record files stay allowed.
    assert.equal(deny(`docs/guard/${runId}/tasks/T1/notes.md`), undefined)
    assert.equal(deny(`docs/guard/${runId}/review/round-1.md`), undefined)
    assert.equal(deny(`docs/guard/${runId}/requests/scope-T1-1.json`), undefined)
    // Everything else inside the run directory is the plugin's own ledger.
    assert.match(deny(`docs/guard/${runId}/tasks.json`) ?? '', /只让写三样/)
    assert.match(deny(`docs/guard/${runId}/run.json`) ?? '', /只让写三样/)
    assert.match(deny(`docs/guard/${runId}/state.jsonl`) ?? '', /只让写三样/)
    assert.match(deny(`docs/guard/${runId}/probes/T1.json`) ?? '', /只让写三样/)
    // Path traversal never becomes a write.
    assert.match(deny('../outside.ts') ?? '', /工作区内/)
    assert.match(deny('/etc/passwd') ?? '', /工作区内/)
  })

  test('denies create_goal, apply_patch and stringified arguments are understood', async () => {
    const cwd = await workspace()
    const runId = await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    }).then(result => result.runId)
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd })
    assert.match(guardFn?.({ name: 'create_goal', arguments: { objective: '别的目标' } }) ?? '', /不要另建 goal/)
    assert.match(guardFn?.({ name: 'apply_patch', arguments: { input: '*** Begin Patch' } }) ?? '', /严格模式/)
    assert.match(guardFn?.({ name: 'str_replace_editor', arguments: {} }) ?? '', /严格模式/)
    assert.match(guardFn?.({ name: 'pwsh', arguments: { command: 'ls' } }) ?? '', /严格模式/)
    // A JSON-string argument object must be parsed, not silently treated as empty.
    assert.match(guardFn?.({ name: 'write', arguments: JSON.stringify({ file_path: 'docs/x.md' }) }) ?? '', /允许改动范围/)
    assert.equal(guardFn?.({ name: 'write', arguments: JSON.stringify({ file_path: 'src/a.ts' }) }), undefined)
    // A guard is scoped to its own session even if another agent's call reaches it.
    assert.equal(guardFn?.({ name: 'bash', arguments: {}, agent: { id: 'other-session' } }), undefined)
  })

  test('armSupervisorGoal records setup-failed when the goal service refuses', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => undefined,
          create: () => { throw new Error('GOAL_AGENT_NOT_LIVE: not live in this registry') },
        }
      },
    }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, false)
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'setup-failed')
    assert.equal(meta.setup.failedStep, 'goal')
    assert.match(meta.setup.errorMessage ?? '', /GOAL_AGENT_NOT_LIVE/)
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
    assert.ok(events.some(line => (JSON.parse(line) as { type: string }).type === 'setup.failed'))
  })

  test('a cold start re-attaches anchors and the audit from run.json', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    // First mount in "this process": registers the session id in run.json.
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 'session-cold' } as never,
      runId,
      cwd,
    })
    forgetSupervisor('session-cold', cwd, runId)

    const contexts: string[] = []
    const sections: string[] = []
    const texts: Record<string, string> = {}
    const handlers: Record<string, () => void | Promise<void>> = {}
    const listeners: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
    const agent = {
      id: 'session-cold',
      session: { header: { cwd } },
      ctx: {
        get(name: string) {
          if (name !== 'systemPrompt') return undefined
          return {
            context: (input: { name: string; text: string | (() => string) }) => {
              contexts.push(input.name)
              texts[input.name] = typeof input.text === 'function' ? input.text() : input.text
            },
            section: (input: { name: string; text: string | (() => string) }) => {
              sections.push(input.name)
              texts[input.name] = typeof input.text === 'function' ? input.text() : input.text
            },
          }
        },
        on(name: string, handler: () => void | Promise<void>) { handlers[name] = handler },
      },
    }
    const ctx = {
      get: () => undefined,
      on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
        if (name === 'agent/created') listeners.push(handler)
      },
    }
    watchGoalSupervisors(ctx as never)
    assert.equal(listeners.length, 1)
    await listeners[0]!({ agent })
    // v2: the frozen card is a SECTION and there is no per-step context at all.
    assert.deepEqual(contexts, [], 'no per-step state context survives a restart')
    assert.deepEqual(sections, [RUNTIME_ANCHOR_NAME])
    // A cold start must give the model the same frozen card, not a shortened state.
    assert.match(texts[RUNTIME_ANCHOR_NAME] ?? '', /^目标：/)
    assert.match(texts[RUNTIME_ANCHOR_NAME] ?? '', /验收：/)
    assert.match(texts[RUNTIME_ANCHOR_NAME] ?? '', /纪律：/)
    assert.equal(typeof handlers['agent/turn-stopping'], 'function')
  })

  test('a cold start re-attaches a worktree run through the effective directory', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    // Move the run into its isolated checkout: the header keeps the project,
    // which no longer holds the ledger at all.
    const worktree = join(cwd, '.guard', 'worktrees', runId)
    await mkdir(join(worktree, 'docs', 'guard'), { recursive: true })
    await rename(join(cwd, 'docs', 'guard', runId), join(worktree, 'docs', 'guard', runId))
    await writeFile(join(worktree, 'a.ts'), 'ok')
    // `run.json.sessionId` is what binds a re-opened session to its run.
    const metaPath = join(worktree, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'session-cold-worktree' }, null, 2), 'utf8')

    const contexts: string[] = []
    const sections: string[] = []
    const handlers: Record<string, () => void | Promise<void>> = {}
    const listeners: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
    const agent = {
      id: 'session-cold-worktree',
      session: { header: { cwd } },
      ctx: {
        get(name: string) {
          if (name !== 'systemPrompt') return undefined
          return {
            context: (input: { name: string }) => { contexts.push(input.name) },
            section: (input: { name: string }) => { sections.push(input.name) },
          }
        },
        on(name: string, handler: () => void | Promise<void>) { handlers[name] = handler },
      },
    }
    const ctx = {
      // The Host moved this session into the checkout after it was created.
      get(name: string) {
        return name === 'workingDirectory' ? { get: () => worktree } : undefined
      },
      on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
        if (name === 'agent/created') listeners.push(handler)
      },
    }
    watchGoalSupervisors(ctx as never)
    await listeners[0]!({ agent })
    assert.deepEqual(sections, [RUNTIME_ANCHOR_NAME], 'the ledger is found in the checkout')
    assert.deepEqual(contexts, [])
    assert.equal(typeof handlers['agent/turn-stopping'], 'function')
  })

  test('a cold start defers arming the goal past the serial agent/created dispatch', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    // `run.json.sessionId` is what binds a re-opened session to its run.
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'session-cold-arm' }, null, 2), 'utf8')

    let created = 0
    const listeners: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
    const agent = {
      id: 'session-cold-arm',
      session: { header: { cwd } },
      // No systemPrompt/tools faces: the mount degrades but still arms the goal.
      ctx: { get: () => undefined, on: () => {} },
    }
    const ctx = {
      get(name: string) {
        if (name === 'goals') {
          return { get: () => undefined, create: () => { created += 1 } }
        }
        // The registry must hand back the SAME object, or the deferred arm
        // correctly decides this is no longer the live agent.
        if (name === 'agents') return { get: () => agent }
        return undefined
      },
      on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
        if (name === 'agent/created') listeners.push(handler)
      },
    }
    watchGoalSupervisors(ctx as never)
    await listeners[0]!({ agent })
    assert.equal(created, 0, 'GoalService disarms inside the dispatch; arming must not race it')
    for (let tick = 0; tick < 100 && created === 0; tick += 1) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }
    assert.equal(created, 1, 'the deferred arm creates the goal once the dispatch is over')
  })

  test('refuses to attach to a run that was never prepared', async () => {
    const cwd = await workspace()
    await assert.rejects(() => attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: {} as never,
      agent: { id: 's' } as never,
      runId: 'missing',
      cwd,
    }), /missing/)
  })

  test('disposing a session frees its attachment so a re-opened one re-mounts', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const listeners: Record<string, ((payload: { agent: unknown }) => void | Promise<void>)[]> = {}
    const ctx = {
      get: () => undefined,
      on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
        listeners[name] = [...(listeners[name] ?? []), handler]
      },
    }
    watchGoalSupervisors(ctx as never)
    const first = {
      id: 'session-reopen',
      session: { header: { cwd } },
      ctx: { get: () => undefined, on: () => {} },
    }
    // The run must remember this session before the watcher can find it.
    await attachSupervisor({ ctx: ctx as never, agentCtx: first.ctx as never, agent: first as never, runId, cwd })
    assert.ok(attachedSupervisorFor('session-reopen', runId) !== undefined)
    // The session is unloaded: the slot must be released …
    listeners['agent/disposed'][0]!({ agent: first })
    assert.equal(attachedSupervisorFor('session-reopen', runId), undefined)
    // … and a re-opened session (a DIFFERENT object, same id) mounts again.
    let remounted = 0
    const second = {
      id: 'session-reopen',
      session: { header: { cwd } },
      ctx: {
        get(name: string) {
          // v2 registers the frozen card as a section, not a runtime context.
          if (name === 'systemPrompt') return { section: () => { remounted += 1 } }
          return undefined
        },
        on: () => {},
      },
    }
    await listeners['agent/created'][0]!({ agent: second })
    assert.ok(remounted >= 1, 'the frozen card is registered again')
  })

  test('re-attaching keeps the durable mirror issue identity', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({
      ...meta,
      mirror: { mode: 'auto', provider: 'gitlab', host: 'lionm4', issueNumber: 42, issueUrl: 'http://lionm4/ai/app/-/work_items/42' },
    }, null, 2), 'utf8')
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 'session-mirror' } as never,
      runId,
      cwd,
    })
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(after.mirror.issueNumber, 42, 're-attaching must not forget the issue')
    assert.equal(after.mirror.issueUrl, 'http://lionm4/ai/app/-/work_items/42')
  })

  test('resumeSupervisorGoal resumes a blocked goal and recreates a completed one', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const makeCtx = (view: Record<string, unknown> | undefined) => {
      const calls = { resume: 0, create: 0 }
      return {
        calls,
        ctx: {
          get(name: string) {
            if (name !== 'goals') return undefined
            return {
              get: () => view,
              resume: () => { calls.resume += 1 },
              create: () => { calls.create += 1 },
            }
          },
        },
      }
    }
    // A blocked goal is resumed, not recreated.
    const blocked = makeCtx({ id: 'goal-1', revision: 2, phase: 'blocked', activation: 'disarmed' })
    assert.equal(await resumeSupervisorGoal({ ctx: blocked.ctx as never, agent: { id: 's' } as never, cwd, runId }), true)
    assert.deepEqual(blocked.calls, { resume: 1, create: 0 })
    // A completed goal cannot be resumed; `create` replaces it.
    const complete = makeCtx({ id: 'goal-1', revision: 3, phase: 'complete', activation: 'disarmed' })
    await resumeSupervisorGoal({ ctx: complete.ctx as never, agent: { id: 's2' } as never, cwd, runId })
    assert.deepEqual(complete.calls, { resume: 0, create: 1 })
    // An armed active goal needs nothing.
    const armed = makeCtx({ id: 'goal-1', revision: 4, phase: 'active', activation: 'armed' })
    assert.equal(await resumeSupervisorGoal({ ctx: armed.ctx as never, agent: { id: 's3' } as never, cwd, runId }), true)
    assert.deepEqual(armed.calls, { resume: 0, create: 0 })
  })

  test('resumeSupervisorGoal refuses a ledger the milestone gate still blocks', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      goalBlockKind: 'milestone',
    }, null, 2), 'utf8')

    const calls = { resume: 0, create: 0 }
    const ctx = {
      get: (name: string) => (name === 'goals'
        ? {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'blocked', activation: 'disarmed' }),
          resume: () => { calls.resume += 1 },
          create: () => { calls.create += 1 },
        }
        : undefined),
    }
    assert.equal(await resumeSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId }), false)
    // Waking this goal drove turns that `auditTurn` refuses to supervise; a
    // fresh `create` would hide the deliberate gate the same way.
    assert.deepEqual(calls, { resume: 0, create: 0 }, 'a gate the ledger keeps closed is not reopened')
  })

  test('armSupervisorGoal refuses a run that is not active', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      status: 'completed',
      tasks: state.tasks.map(task => ({ ...task, status: 'DONE' })),
    }, null, 2), 'utf8')

    const calls = { create: 0 }
    const ctx = {
      get: (name: string) => (name === 'goals'
        ? { get: () => undefined, create: () => { calls.create += 1 } }
        : undefined),
    }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, false)
    assert.equal(calls.create, 0, 'opening a finished run must not arm a goal nothing will complete')
  })

  test('a goalBlocked run does not arm a new goal on cold start', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const stored = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...stored,
      status: 'active',
      goalBlocked: 'scope 外改动',
      tasks: stored.tasks.map(task => ({ ...task, status: 'BLOCKED', blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: 1 } })),
    }, null, 2), 'utf8')

    const calls = { create: 0 }
    const ctx = { get: (name: string) => (name === 'goals' ? { get: () => undefined, create: () => { calls.create += 1 } } : undefined) }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, false, 'a stopped run stays stopped')
    assert.equal(calls.create, 0)
  })

  test('a successful mount clears a stale setup error', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    await writeFile(metaPath, JSON.stringify({
      ...meta,
      phase: 'setup-failed',
      setup: { ...meta.setup, goal: false, failedStep: 'goal', errorMessage: 'provider down' },
    }, null, 2), 'utf8')

    const ctx = { get: (name: string) => (name === 'goals' ? { get: () => undefined, create: () => {} } : undefined) }
    await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
    assert.equal(after.phase, 'running')
    assert.equal(after.setup.failedStep, undefined, 'the old failure is not carried forward')
    assert.equal(after.setup.errorMessage, undefined)
  })
})

describe('goal-supervisor enforce path checks', () => {
  async function guarded(): Promise<{ cwd: string; runId: string; check: (exec: Record<string, unknown>) => string | undefined }> {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | src/**',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd,
    })
    return { cwd, runId, check: (exec) => attached.checkTool(exec) }
  }

  test('a write to a brand-new nested file is not false-rejected by realpath', async () => {
    const { cwd, check } = await guarded()
    // Neither `src/`, nor `src/new/`, nor the file exist: the nearest existing
    // ancestor is the workspace root and the rest must be appended.
    assert.equal(check({ name: 'write', arguments: { file_path: 'src/new/deep/file.ts' } }), undefined)
    assert.equal(check({ name: 'write', arguments: { file_path: './src/a.ts' } }), undefined)
    assert.equal(check({ name: 'write', arguments: { file_path: join(cwd, 'src', 'a.ts') } }), undefined, 'an absolute in-workspace path is accepted')
    assert.match(check({ name: 'write', arguments: { file_path: 'docs/outside.md' } }) ?? '', /允许改动范围/)
  })

  test('update_goal cannot mark the run blocked or edited by itself', async () => {
    const { check } = await guarded()
    assert.match(check({ name: 'update_goal', arguments: { action: 'blocked' } }) ?? '', /只有督导循环/)
    assert.match(check({ name: 'update_goal', arguments: { action: 'edit' } }) ?? '', /用户确认/)
    // A model-initiated pause silently stops the host goal while the ledger stays
    // `active`: only the human may pause from the host UI.
    assert.match(check({ name: 'update_goal', arguments: { action: 'pause' } }) ?? '', /暂停/)
    assert.equal(check({ name: 'update_goal', arguments: { action: 'resume' } }), undefined)
  })

  test('a dangling symlink inside the scope is refused instead of followed', async () => {
    const { cwd, check } = await guarded()
    await mkdir(join(cwd, 'src'), { recursive: true })
    // `realpathSync` fails for a dangling link exactly as for a missing file; the
    // old fallback then rebuilt the literal name and let `write` create the
    // target OUTSIDE the workspace through O_CREAT.
    await symlink('../escaped-target.txt', join(cwd, 'src', 'escape.txt'))
    const denial = check({ name: 'write', arguments: { file_path: 'src/escape.txt' } })
    assert.ok(denial !== undefined, 'writing through a dangling symlink must be refused')
    assert.match(String(denial), /工作区/)
  })

})

// Round-10 P0-1: on macOS's case-insensitive APFS `docs/GUARD/<runId>/tasks.json`
// is the SAME file as `docs/guard/<runId>/tasks.json`, but `realpathSync` echoes
// the caller's spelling while the guard comparison is case-sensitive. A scope of
// `docs/**` then let the model overwrite the plugin's own ledger.
describe('goal-supervisor case-insensitive guard paths', () => {
  async function docsScoped(): Promise<{ cwd: string; runId: string; check: (exec: Record<string, unknown>) => string | undefined }> {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | docs/**',
      enforcement: 'enforce',
      scopes: { T1: ['docs/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's' } as never,
      runId,
      cwd,
    })
    return { cwd, runId, check: (exec) => attached.checkTool(exec) }
  }

  test('an uppercase guard directory cannot overwrite the ledger', async () => {
    const { runId, check } = await docsScoped()
    for (const filePath of [
      `docs/GUARD/${runId}/tasks.json`,
      `docs/Guard/${runId}/run.json`,
      `docs/GUARD/${runId}/state.jsonl`,
      `docs/guard/${runId.toUpperCase()}/tasks.json`,
    ]) {
      assert.ok(
        check({ name: 'write', arguments: { file_path: filePath } }) !== undefined,
        `${filePath} must be refused, not read as ordinary docs work`,
      )
    }
    // The three legal record files keep working through their real spelling.
    assert.equal(check({ name: 'write', arguments: { file_path: `docs/guard/${runId}/tasks/T1/notes.md` } }), undefined)
  })

  test('a not-yet-created file under the uppercase guard path is refused too', async () => {
    const { runId, check } = await docsScoped()
    // Nothing named `evil.json` exists yet: the guard comparison must be
    // case-insensitive on the path itself, not only on what realpath returns.
    assert.ok(check({ name: 'write', arguments: { file_path: `docs/GUARD/${runId}/tasks/T1/evil.json` } }) !== undefined)
  })
})

// Round-9 fixes: a cold start must re-arm a goal the host disarmed, a dangling
// symlink must not carry a write outside the workspace, and a workspace reached
// through a symlink must accept the canonical absolute path its tools report.
describe('goal-supervisor arming and path hardening', () => {
  test('a cold start that the host disarmed is recorded as PAUSED, never auto-resumed', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await simulateRestart(cwd, runId)
    let resumeCalls = 0
    let createCalls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          // The host disarms a goal it finds on `agent/created`: that is the
          // "this process was restarted" signal.
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: 'disarmed' }),
          create: () => { createCalls += 1 },
          resume: () => { resumeCalls += 1 },
        }
      },
    }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, true, 'the ledger is still the live goal of this session')
    // RESTART = PAUSED (v2): resuming here meant a crash at 03:00 silently
    // continued the run without a human.
    assert.equal(resumeCalls, 0, 'a restart must not resume the goal')
    assert.equal(createCalls, 0, 'an existing goal is never replaced')
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.setup.goal, true, 'the goal step is satisfied: the goal already exists on this host')
    // The pause is the state of this run: `run.json`, the ledger and the rendered
    // page must all say it. A lone `run.paused` line left `tasks.json` on
    // `active` and TASKS.md repeating it, so the only surface telling the truth
    // was the session card.
    assert.equal(meta.phase, 'paused', 'a paused restart must not claim the run is driving turns')
    const ledger = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(ledger.status, 'paused', 'the ledger is the source of truth and must carry the pause')
    const rendered = await readFile(join(cwd, 'docs', 'guard', runId, 'TASKS.md'), 'utf8')
    assert.match(rendered, /^- 状态：paused$/m, 'the page repeats the ledger, never a stale active')
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; reason?: string })
    const paused = events.filter(event => event.type === 'run.paused')
    assert.equal(paused.length, 1, 'exactly one pause record per restart')
    assert.match(paused[0]?.reason ?? '', /不自动续跑|等待用户/)
    // Opening the session a second time must not append a second pause: the run
    // is already paused, and the ledger keeps exactly one record of why.
    await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    const again = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(again.filter(event => event.type === 'run.paused').length, 1, 'a repeated arm is a no-op')
  })

  test('继续运行 resumes a run the restart rule paused, on every surface', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await simulateRestart(cwd, runId)
    const goalsOf = (resume: () => void) => ({
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume,
        }
      },
    })
    await armSupervisorGoal({ ctx: goalsOf(() => {}) as never, agent: { id: 's' } as never, cwd, runId })
    const paused = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(paused.status, 'paused')
    let resumeCalls = 0
    // The human presses 继续运行 on a paused LEDGER: this used to be refused
    // (`status !== 'active'`), so the button that exists for this state was a
    // no-op.
    const resumed = await resumeSupervisorGoal({
      ctx: goalsOf(() => { resumeCalls += 1 }) as never,
      agent: { id: 's' } as never,
      cwd,
      runId,
    })
    assert.equal(resumed, true)
    assert.equal(resumeCalls, 1, 'the host goal is resumed, not recreated')
    const ledger = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(ledger.status, 'active', 'the ledger is active again')
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'running', 'and so is the meta the cold start reads')
    const rendered = await readFile(join(cwd, 'docs', 'guard', runId, 'TASKS.md'), 'utf8')
    assert.match(rendered, /^- 状态：active$/m)
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.filter(event => event.type === 'run.resumed').length, 1, 'the resume is audited once')
  })

  test('a rebuild in the SAME host process re-arms instead of pausing', async () => {
    const cwd = await workspace()
    // `prepared` stamps THIS process's boot id: the host disarming the goal on
    // `agent/created` is a rebuild, not a restart.
    const runId = await prepared(cwd)
    let resumeCalls = 0
    let armed = false
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: armed ? 'armed' : 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume: () => { resumeCalls += 1; armed = true },
        }
      },
    }
    assert.equal(await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId }), true)
    assert.equal(resumeCalls, 1, 'the goal is armed again: the session was merely re-created')
    const ledger = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(ledger.status, 'active', 'a same-process rebuild must not pause an unattended run')
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'running', 'the run is still driving turns')
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.filter(event => event.type === 'run.paused').length, 0, 'no pause record for a rebuild')
  })

  test('会话内继续 revives a paused run without the panel', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await simulateRestart(cwd, runId)
    let armed = false
    const ctxOf = () => ({
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: armed ? 'armed' : 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume: () => { armed = true },
        }
      },
    })
    await armSupervisorGoal({ ctx: ctxOf() as never, agent: { id: 's' } as never, cwd, runId })
    const before = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(before.status, 'paused', 'the restart pause is on disk')

    // 一条人类消息 = 一次明确指令：与面板按钮走同一条转换。
    const outcome = await reviveRunFromConversation({ ctx: ctxOf() as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(outcome.code, 'resumed')
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.status, 'active', 'the ledger is live again')
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'running')
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'run.resumed'), 'the revival is audited')
    // 已经 active 时再来一次是空操作。
    const again = await reviveRunFromConversation({ ctx: ctxOf() as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(again.code, 'not-paused')
  })

  test('会话内继续 also clears a TASK-level block (stall) — no panel needed', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    await store.mutate(state => ({
      state: {
        ...state,
        status: 'blocked' as const,
        goalBlocked: 'T1 已阻塞：连续 3 轮同一原因（判定为原地打转）：验收项对应的证据文件缺失',
        tasks: state.tasks.map(task => task.id === 'T1' ? { ...task, status: 'BLOCKED' as const } : task),
      },
      events: [{ type: 'run.blocked' as const, at: Date.now(), reason: 'T1 已阻塞：原地打转' }],
    }))
    let armed = false
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: armed ? 'armed' : 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume: () => { armed = true },
        }
      },
    }
    const outcome = await reviveRunFromConversation({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(outcome.code, 'resumed')
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.status, 'active', '任务级阻塞可以被一句人话解除')
    assert.equal(after.tasks.find(task => task.id === 'T1')?.status, 'IN_PROGRESS')
    assert.equal(after.goalBlocked, undefined)
  })

  test('one message never clears a milestone block', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    await store.mutate(state => ({
      state: {
        ...state,
        status: 'blocked' as const,
        goalBlockKind: 'milestone' as const,
        goalBlocked: '里程碑审阅未通过：交付验收未过',
      },
      events: [{ type: 'run.blocked' as const, at: Date.now(), reason: '里程碑审阅未通过' }],
    }))
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'blocked', activation: 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume: () => { throw new Error('must not resume a milestone block') },
        }
      },
    }
    const outcome = await reviveRunFromConversation({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(outcome.code, 'blocked')
    assert.match(outcome.reason ?? '', /显式放行/)
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.status, 'blocked', '里程碑阻塞必须由人显式放行')
    assert.match(String(after.goalBlocked), /里程碑/)
  })

  test('P2-2: 会话内继续 retries an insufficient review gate without overriding; fail gate stays blocked', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    await store.mutate(state => ({
      state: {
        ...state,
        status: 'blocked' as const,
        goalBlockKind: 'milestone' as const,
        goalBlocked: '里程碑审阅不可用（第 1 轮）：审阅模型没有给出可用结论',
        reviewGate: { round: 1, final: false, outcome: 'insufficient' as const, at: Date.now() },
      },
      events: [{ type: 'run.blocked' as const, at: Date.now(), reason: '里程碑审阅不可用' }],
    }))
    let armed = false
    let resumeCalls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({
            id: 'goal-1', revision: 2,
            phase: armed ? 'active' : 'blocked',
            activation: armed ? 'armed' : 'disarmed',
          }),
          create: () => { throw new Error('must not create') },
          resume: () => { resumeCalls += 1; armed = true },
        }
      },
    }
    const outcome = await reviveRunFromConversation({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(outcome.code, 'resumed', 'insufficient is a retryable gate, a message may retry it')
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.status, 'active')
    // P1-1：普通恢复不是清掉闸门，而是保留“这一轮还没重审”的待重审标记；
    // 下一次 auditTurn/settle 必须先对原批次重跑审阅，不能直接调度后续任务/写 completed。
    assert.equal(after.reviewGate?.outcome, 'insufficient', 'the retry keeps the pending re-review marker')
    assert.equal(after.reviewGate?.round, 1)
    assert.equal(after.reviewGate?.final, false)
    assert.equal(after.milestoneOverride, undefined, 'retrying insufficient must not record an override')
    assert.equal(resumeCalls, 1)
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'review.overridden'), 'no permanent waiver is recorded')

    // fail 耗尽的闸门仍必须由人显式放行，一条消息不能替代。
    await store.mutate(state => ({
      state: {
        ...state,
        status: 'blocked' as const,
        goalBlockKind: 'milestone' as const,
        goalBlocked: '里程碑审阅未通过：返工次数耗尽',
        reviewGate: { round: 1, final: false, outcome: 'fail' as const, at: Date.now() },
      },
      events: [{ type: 'run.blocked' as const, at: Date.now(), reason: '里程碑审阅未通过' }],
    }))
    armed = false
    const refused = await reviveRunFromConversation({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(refused.code, 'blocked', 'a failed review still requires explicit human override')
    assert.match(refused.reason ?? '', /显式放行/)
    const still = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(still.status, 'blocked')
    assert.equal(still.reviewGate?.outcome, 'fail')
  })


  test('mounting a paused ledger keeps `run.json.phase` paused', () => {
    // 挂载不是“开始跑”：一张暂停台账在冷启动挂载后仍然是暂停。无条件写 running
    // 会让三处磁盘状态再次互相矛盾（2026-12-11 修的就是这类不一致）。
    assert.equal(mountPhaseOf('paused'), 'paused')
    assert.equal(mountPhaseOf('active'), 'running')
    assert.equal(mountPhaseOf('completed'), 'completed')
  })

  test('a rebuild in the same process never resumes a paused run', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    await simulateRestart(cwd, runId)
    let resumeCalls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: 'disarmed' }),
          create: () => { throw new Error('must not create') },
          resume: () => { resumeCalls += 1 },
        }
      },
    }
    // 第一次 arm 是“真重启”：暂停 + 盖本进程的章。
    await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    const paused = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(paused.status, 'paused')
    const stamped = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.ok(stamped.bootId !== undefined && stamped.bootId !== 'boot-before-restart', '重启暂停会盖上本进程的章')

    // 第二次是同一进程内的重建：只承认 goal 已武装，不解除暂停。
    await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.status, 'paused', '只有人能让暂停解除')
    assert.equal(resumeCalls, 0, '重建不得自动续跑')
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'paused')
  })



  test('a blocked ledger is never downgraded to paused by a cold start', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    await store.mutate(state => ({
      state: { ...state, status: 'blocked' as const },
      events: [{ type: 'run.blocked' as const, at: Date.now(), reason: '人工判定' }],
    }))
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return { get: () => ({ id: 'goal-1', revision: 2, phase: 'active', activation: 'disarmed' }) }
      },
    }
    await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    const ledger = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(ledger.status, 'blocked', 'a stronger run-level fact is never overwritten by a pause')
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.filter(event => event.type === 'run.paused').length, 0, 'no pause record either')
  })

  test('a paused goal is not auto-resumed on cold start', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    let resumeCalls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          get: () => ({ id: 'goal-1', revision: 2, phase: 'paused', activation: 'paused' }),
          create: () => { throw new Error('must not create') },
          resume: () => { resumeCalls += 1 },
        }
      },
    }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, true)
    assert.equal(resumeCalls, 0, 'a human pause is respected')
  })

  test('an exhausted round cap that the goal service refuses to raise is recorded, not reported as armed', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const ctx = {
      get(name: string) {
        if (name !== 'goals') return undefined
        return {
          // The one auto-resume v2 keeps: a round-limit block is not a human
          // decision and cannot be cleared from the UI, so the cap is raised —
          // but a refusal there is a real failure and must be recorded.
          get: () => ({ id: 'goal-1', revision: 2, phase: 'blocked', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 256 }),
          edit: () => ({ id: 'goal-1', revision: 3, phase: 'blocked', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: 2000 }),
          create: () => { throw new Error('must not create') },
          resume: () => { throw new Error('round budget exhausted') },
        }
      },
    }
    const armed = await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId })
    assert.equal(armed, false)
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
    assert.equal(meta.phase, 'setup-failed')
    assert.equal(meta.setup.failedStep, 'goal')
    assert.match(meta.setup.errorMessage ?? '', /round budget/)
  })

  test('a workspace reached through a symlink accepts the canonical absolute path', async () => {
    const real = await workspace()
    const holder = await workspace()
    const alias = join(holder, 'ws-link')
    await symlink(real, alias)
    const runId = (await prepareGuardRun(alias, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | src/**',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's' } as never,
      runId,
      cwd: alias,
    })
    const canonical = realpathSync(alias)
    assert.notEqual(canonical, alias, 'the fixture really is reached through a symlink')
    assert.equal(
      attached.checkTool({ name: 'write', arguments: { file_path: join(canonical, 'src', 'a.ts') } }),
      undefined,
      'the canonical absolute path of the same workspace is inside it',
    )
  })
})

// Round-9 P2-4: a `gh`/`glab` that never answers must degrade the mirror to
// local-only within the mount budget, never hold the serial `agent/created`
// dispatch (and every later session) hostage.
describe('goal-supervisor mirror probe budget', () => {
  test('a hung remote probe degrades to mirror off within its budget', async () => {
    const cwd = await workspace()
    await git('git', ['init', '-q'], { cwd })
    await git('git', ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'], { cwd })
    const bin = join(cwd, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'gh'), '#!/bin/sh\nsleep 1\n')
    await chmod(join(bin, 'gh'), 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${bin}:${previous ?? ''}`
    try {
      const runId = await prepared(cwd)
      const started = Date.now()
      await attachSupervisor({
        ctx: { get: () => undefined } as never,
        agentCtx: { get: () => undefined, on() {} } as never,
        agent: { id: 's' } as never,
        runId,
        cwd,
        mirrorProbeMs: 50,
      })
      const elapsed = Date.now() - started
      const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as RunMeta
      assert.equal(meta.mirror.mode, 'off')
      assert.match(meta.mirror.reason ?? '', /timed out/)
      assert.ok(elapsed < 2000, `the mount degraded instead of waiting for the CLI (${elapsed}ms)`)
    } finally {
      process.env.PATH = previous
    }
  })

  test('a successful re-probe clears the stale timeout reason', async () => {
    const cwd = await workspace()
    await git('git', ['init', '-q'], { cwd })
    await git('git', ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'], { cwd })
    const bin = join(cwd, 'bin')
    await mkdir(bin, { recursive: true })
    // `auth status` succeeds on the retry (the probe only shells out to `gh`).
    await writeFile(join(bin, 'gh'), '#!/bin/sh\nexit 0\n')
    await chmod(join(bin, 'gh'), 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${bin}:${previous ?? ''}`
    try {
      const runId = await prepared(cwd)
      const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
      const before = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
      // The previous cold start timed out and degraded to local-only.
      await writeFile(metaPath, JSON.stringify({
        ...before,
        mirror: { mode: 'off', reason: 'remote probe timed out' },
      }, null, 2), 'utf8')

      await attachSupervisor({
        ctx: { get: () => undefined } as never,
        agentCtx: { get: () => undefined, on() {} } as never,
        agent: { id: 's' } as never,
        runId,
        cwd,
      })
      const after = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta
      assert.equal(after.mirror.mode, 'auto', 'the retry restored the remote mirror')
      assert.equal(after.mirror.reason, undefined, 'the stale timeout text is not kept forever')
    } finally {
      process.env.PATH = previous
    }
  })
})

describe('goal-supervisor single-turn boundary and pre-step audit', () => {
  // 该行为已在 v2 删除：旧用例断言「写了 ## 完成声明 就拒绝派发子会话、并由 pre-step
  // 立刻审计」。v2 没有完成声明这一入口——验收由插件在 turn-stopping 跑确定性检查，
  // pre-step 只负责追加静态 round override。取而代之的接线断言见下一条用例。
  test('a turn boundary is audited on turn-stopping without any completion claim', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'done\n')

    const hooks = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: {
        get: () => undefined,
        on(event: string, fn: (...args: unknown[]) => unknown) {
          const list = hooks.get(event) ?? []
          list.push(fn)
          hooks.set(event, list)
        },
      } as never,
      agent: { id: 's', options: { provider: 'p', model: 'm' } } as never,
      runId,
      cwd,
    })

    // A free-form record is just a note: it neither gates a tool nor triggers work.
    const notesPath = join(cwd, 'docs', 'guard', runId, 'tasks', 'T1', 'notes.md')
    await writeFile(notesPath, `${await readFile(notesPath, 'utf8')}\n## 记录（自由格式）\n\n已写好 a.ts\n`)

    const preSteps = hooks.get('agent/pre-step') ?? []
    assert.equal(preSteps.length, 1, 'attaches a pre-step listener')
    let nextCalls = 0
    const nextResult = await preSteps[0]!({}, async () => { nextCalls += 1; return { kind: 'enter', messages: [] } })
    assert.equal(nextCalls, 1)
    assert.deepEqual(nextResult, { kind: 'enter', messages: [] })
    assert.equal(attached.state.tasks[0]?.status, 'TODO', 'pre-step never audits')
    assert.deepEqual(attached.state.tasks[0]?.probeResults, {}, 'no probe runs from the pre-step')

    // The audit is the plugin's own work, done when the turn stops.
    await attached.handler()
    const audited = attached.state.tasks[0]
    assert.equal(audited?.status, 'DONE', 'the deterministic audit accepts the task on its own')
    assert.equal(audited?.probeResults.P1?.result, 'pass', 'the deterministic probe ran, no claim needed')
    assert.equal(audited?.lastAcceptance?.passed, true)
  })

  test('re-attaching a completed run preserves run.json phase as completed', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '目标', acceptance: '验收', discipline: '纪律', tasks: 'T1 | 一 | 通过 | a.ts',
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as Record<string, unknown>
    await writeFile(tasksPath, JSON.stringify({ ...state, status: 'completed', activeTaskIds: [] }, null, 2), 'utf8')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    await writeFile(metaPath, JSON.stringify({ ...meta, phase: 'completed', sessionId: 's-done' }, null, 2), 'utf8')

    await attachSupervisor({
      ctx: { get: () => undefined },
      agentCtx: { get: () => ({ context: () => undefined }), on: () => undefined } as never,
      agent: { id: 's-done' },
      runId,
      cwd,
    })
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as { phase: string }
    assert.equal(after.phase, 'completed', 'cold-start re-attach must not regress a completed run to running')
  })

  test('enforce mode stands down once the run completes, stays active while blocked, and re-engages if reopened', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const attached = await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: {
        get(name: string) {
          return name === 'tools' ? { guard: (fn: typeof guardFn) => { guardFn = fn } } : undefined
        },
        on() {},
      } as never,
      agent: { id: 's' } as never,
      runId,
      cwd,
    })

    // While active, out-of-scope edits, shell commands, and new goals are denied.
    assert.match(guardFn?.({ name: 'edit', arguments: { file_path: 'tmp/README.md' } }) ?? '', /允许改动范围/)
    assert.match(guardFn?.({ name: 'bash', arguments: { command: 'ls' } }) ?? '', /子会话/)
    assert.match(guardFn?.({ name: 'create_goal', arguments: { objective: 'next' } }) ?? '', /不要另建 goal/)

    // While blocked, enforce must NOT stand down.
    const raw = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({ ...raw, status: 'blocked', activeTaskIds: [] }, null, 2), 'utf8')
    await attached.refresh()
    assert.match(guardFn?.({ name: 'edit', arguments: { file_path: 'tmp/README.md' } }) ?? '', /允许改动范围/)
    assert.match(guardFn?.({ name: 'bash', arguments: { command: 'ls' } }) ?? '', /子会话/)
    assert.match(guardFn?.({ name: 'update_goal', arguments: { action: 'complete' } }) ?? '', /不能标记目标完成/)

    // Once completed, the supervised run is done and the session is usable again.
    await writeFile(tasksPath, JSON.stringify({
      ...raw,
      status: 'completed',
      activeTaskIds: [],
      tasks: raw.tasks.map(task => ({ ...task, status: 'DONE' })),
    }, null, 2), 'utf8')
    await attached.refresh()
    assert.equal(guardFn?.({ name: 'edit', arguments: { file_path: 'tmp/README.md' } }), undefined)
    assert.equal(guardFn?.({ name: 'write', arguments: { file_path: 'docs/x.md' } }), undefined)
    assert.equal(guardFn?.({ name: 'bash', arguments: { command: 'ls' } }), undefined)
    assert.equal(guardFn?.({ name: 'create_goal', arguments: { objective: 'follow-up' } }), undefined)

    // If a human rolls back / reopens the run, refresh() must re-engage the guard.
    await writeFile(tasksPath, JSON.stringify({ ...raw, status: 'active', activeTaskIds: ['T1'] }, null, 2), 'utf8')
    await attached.refresh()
    assert.match(guardFn?.({ name: 'edit', arguments: { file_path: 'tmp/README.md' } }) ?? '', /允许改动范围/)
    assert.match(guardFn?.({ name: 'bash', arguments: { command: 'ls' } }) ?? '', /子会话/)
  })
})

// A long run must not die on the host's default 256-round cap, and the denial
// that stops `update_goal(complete)` must name the one file that unblocks it.
describe('goal-supervisor long-run goal budget', () => {
  test('armSupervisorGoal arms the host goal with a multi-thousand round budget', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    let created: { objective: string; maxGoalRounds?: number } | undefined
    const ctx = {
      get: (name: string) => (name === 'goals'
        ? {
          get: () => undefined,
          create: (_agent: unknown, request: { objective: string; maxGoalRounds?: number }) => { created = request },
        }
        : undefined),
    }
    assert.equal(await armSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId }), true)
    assert.ok((created?.maxGoalRounds ?? 0) >= 2000, `armed with a long-run budget, got ${String(created?.maxGoalRounds)}`)
  })

  test('resumeSupervisorGoal raises an exhausted round cap before resuming', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const calls: { edit?: number; resumeRevision?: number } = {}
    const ctx = {
      get: (name: string) => (name === 'goals'
        ? {
          get: () => ({
            id: 'goal-1', revision: 3, phase: 'blocked', activation: 'disarmed',
            roundsStarted: 256, maxGoalRounds: 256, blockedReason: { code: 'round-limit', message: 'exhausted' },
          }),
          edit: (_agent: unknown, _ref: unknown, request: { maxGoalRounds?: number }) => {
            calls.edit = request.maxGoalRounds
            return { id: 'goal-1', revision: 4, phase: 'blocked', activation: 'disarmed', roundsStarted: 256, maxGoalRounds: request.maxGoalRounds }
          },
          resume: (_agent: unknown, ref: { revision: number }) => { calls.resumeRevision = ref.revision },
        }
        : undefined),
    }
    assert.equal(await resumeSupervisorGoal({ ctx: ctx as never, agent: { id: 's' } as never, cwd, runId }), true)
    assert.equal(calls.edit, 2000, 'an exhausted 256 cap rolls up to the long-run base')
    assert.equal(calls.resumeRevision, 4, 'resume must use the revision edit returned')
  })

  test('the complete denial names the notes file that unblocks the task', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd })
    const denial = guardFn?.({ name: 'update_goal', arguments: { action: 'complete' } }) ?? ''
    assert.match(denial, /不能标记目标完成/)
    assert.ok(denial.includes(`docs/guard/${runId}/tasks/T1/notes.md`), denial)
    // It names the two things the plugin actually checks, not a claim ritual.
    assert.match(denial, /探针退出 0/)
    assert.doesNotMatch(denial, /完成声明/)
  })

  test('every question tool is hard-denied with the continue-on-evidence instruction', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    let guardFn: ((exec: Record<string, unknown>) => string | undefined) | undefined
    const agentCtx = {
      get(name: string) {
        if (name === 'tools') return { guard: (fn: typeof guardFn) => { guardFn = fn } }
        return undefined
      },
      on() {},
    }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: { id: 's' } as never, runId, cwd })
    for (const name of ['ask_user_question', 'elicitation', 'request_user_input']) {
      const denial = guardFn?.({ name, arguments: {} }) ?? ''
      assert.match(denial, /不允许调用提问工具/, `${name} must be denied`)
      assert.match(denial, /基于现有证据和合理假设继续推进/, `${name} must say how to continue`)
      assert.ok(denial.includes('notes.md'), `${name} must name the record file for a real blocker`)
    }
    // The denial is a tool guard, not a session lock: writing stays allowed.
    assert.equal(guardFn?.({ name: 'write', arguments: { file_path: 'a.ts' } }), undefined)
  })
})

describe('goal-supervisor turn-stopping skips premature audit while background subagents are active', () => {
  test('appends exactly one navigation message when the active task switches, and stays quiet otherwise', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const injected: { content?: { type: string; text?: string }[] }[] = []
    // A configured passing evaluator: without a model the closing review is
    // `insufficient` and blocks, which is not what this navigation test exercises.
    const passingCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => ({
            config,
            stream: async function* () {
              const body = JSON.stringify({ verdict: 'pass', reasons: ['通过'], defects: [] })
              yield { type: 'text-delta', index: 0, text: body }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
            },
          }),
        }
      },
    }
    await attachSupervisor({
      ctx: passingCtx as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: {
        id: 's-nav',
        model: { current: () => ({ provider: 'p', model: 'm' }) },
        inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) },
      } as never,
      runId,
      cwd,
    })
    const attachAgain = attachedSupervisorFor('s-nav', runId)
    assert.ok(attachAgain !== undefined)

    // T1 finishes, so the run's focus moves on: exactly one navigation message,
    // appended at the END of the session (never per step).
    await attachAgain.handler()
    assert.equal(injected.length, 1, 'one switch, one message')
    const text = (injected[0]?.content ?? []).map(block => block.text ?? '').join('')
    assert.match(text, /【督导导航 · 任务切换】/)
    assert.match(text, /当前任务：T2/)
    // The event is appended off the audit's critical path (`void appendEvents`),
    // so give the writer a bounded window instead of racing it.
    type NavEvent = { type: string; reason?: string; message?: string }
    let navs: NavEvent[] = []
    for (let tick = 0; tick < 100 && navs.length === 0; tick += 1) {
      const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as NavEvent)
      navs = events.filter(event => event.type === 'navigation.appended')
      if (navs.length === 0) await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }
    assert.equal(navs.length, 1, 'one switch is one ledger record')
    assert.equal(navs[0]?.reason, 'switch')
    assert.equal(navs[0]?.message, text, 'the ledger records the exact bytes that were injected')

    // The last task finishing completes the run. There is no next task to
    // navigate to, so the old "当前没有在途任务：等待督导收口" message — which
    // woke a session whose work was already over — must NOT be appended.
    await attachAgain.handler()
    assert.equal(injected.length, 1, 'a completed run has nothing to navigate to')
    const allText = injected.map(message => (message.content ?? []).map(block => block.text ?? '').join('')).join('\n')
    assert.doesNotMatch(allText, /等待督导收口/, 'no navigation message may tell a finished run to wait for the supervisor')
    const stateAfter = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(stateAfter.status, 'completed')

    // A finished run audits nothing at all, so it appends nothing either: the
    // quiet turns are what keep the prompt prefix cacheable.
    await attachAgain.handler()
    assert.equal(injected.length, 1, 'a finished run appends nothing more')
  })

  // R2：导航必须带出在途任务的冻结探针命令。命令来自发车时冻结的
  // `probes/<任务>.json`，由 attach 读出后交给 renderNavigation；导航本身不读盘。
  test('R2 任务切换的导航带出冻结探针命令原话（命令型探针）', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'command', cmd: process.execPath, args: ['-e', '0'] }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const injected: { content?: { type: string; text?: string }[] }[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-probe', inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-probe', runId)
    assert.ok(attached !== undefined)
    await attached.handler()
    assert.equal(injected.length, 1, 'one switch, one message')
    const text = (injected[0]?.content ?? []).map(block => block.text ?? '').join('')
    assert.match(text, /本任务冻结探针：P2 \| /)
    assert.ok(text.includes(process.execPath + ' -e 0'), text)
  })

  // P2-1：导航在 await probeCommandsOf(...) 期间，会话可能已经被 detach()。
  // 读盘一结束就 inject，等于向一个已经不存在的会话发消息，还在账本里写一条没人
  // 收到的 navigation.appended。
  test('P2-1 导航读探针期间 detach()：不再向已卸载会话 inject', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const injected: unknown[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-detach', inject: (message: unknown) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-detach', runId)
    assert.ok(attached !== undefined)

    // 审计先并行读两条任务的探针文件（第 1、2 次），随后 navigate 再读在途那条
    // （第 3 次）。在第三次读取期间 detach：正好落在 `await probeCommandsOf(...)`
    // 的等待窗口里，而不是导航开始之前。
    const real = GuardStore.prototype.readProbeFileState
    let reads = 0
    const spy = vi.spyOn(GuardStore.prototype, 'readProbeFileState').mockImplementation(async function (
      this: GuardStore,
      taskId: string,
    ) {
      reads += 1
      if (reads === 3) attached.detach()
      return await real.call(this, taskId)
    })
    try {
      await attached.handler()
    } finally {
      spy.mockRestore()
    }
    assert.equal(reads, 3, '测试前提：第 3 次探针读取发生在导航里')
    assert.equal(injected.length, 0, 'detach() 之后不得再 inject')
    const events = (await readFile(join(cwd, 'docs', 'guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.filter(event => event.type === 'navigation.appended').length, 0, '没发出去的消息不得落账')
  })

  // P2-2：`enabled: false` 的探针审计自己都跳过（loop 的探针判定），导航却仍把命令
  // 原话塞给子会话，并要求它「跑完不过不许交差」。禁用即不存在于导航。
  test('P2-2 导航不带出已禁用（enabled: false）的冻结探针', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'command', cmd: process.execPath, args: ['-e', '0'] }, enabled: true },
        { id: 'P3', taskId: 'T2', weight: 'light', spec: { kind: 'command', cmd: process.execPath, args: ['-e', '1'] }, enabled: false },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const injected: { content?: { type: string; text?: string }[] }[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-disabled', inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-disabled', runId)
    assert.ok(attached !== undefined)
    await attached.handler()
    assert.equal(injected.length, 1, 'one switch, one message')
    const text = (injected[0]?.content ?? []).map(block => block.text ?? '').join('')
    // 同一任务里 enabled 的那条照常出命令原话；禁用那条连 id 都不出现。
    assert.match(text, /本任务冻结探针：P2 \| /)
    assert.ok(text.includes(process.execPath + ' -e 0'), text)
    assert.ok(!text.includes('P3'), text)
    assert.ok(!text.includes(process.execPath + ' -e 1'), text)
  })

  // P2-2 的 fail-closed 反例：探针文件缺失不等于「被禁用」——仍要留下 id 指针，
  // 让子会话知道有一条读不到的冻结探针，而不是静默地当作没有。
  test('P2-2 探针文件缺失时仍保留 id 指针（不标 disabled）', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 一步 | a.ts 存在 | a.ts',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'command', cmd: process.execPath, args: ['-e', '0'] }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await rm(join(cwd, 'docs', 'guard', runId, 'probes', 'T1.json'))
    const injected: { content?: { type: string; text?: string }[] }[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-probe-missing', inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-probe-missing', runId)
    assert.ok(attached !== undefined)
    await attached.handler()
    assert.equal(injected.length, 1, 'the missing probe definition rejects the task and navigates once')
    const text = (injected[0]?.content ?? []).map(block => block.text ?? '').join('')
    assert.match(text, /本任务冻结探针：P1/)
    assert.ok(!text.includes('P1 |'), 'a missing definition must never invent a command')
  })
  test('a run that stalls into blocked appends no "wait for the supervisor" navigation', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 一步 | src/report.md 存在 | src/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a')
    // The promised evidence never appears, so every audit rejects identically and
    // the third one trips the stall fuse.
    const injected: { content?: { type: string; text?: string }[] }[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-blocked', inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-blocked', runId)
    assert.ok(attached !== undefined)

    // 第一轮探针首次执行是新的命令记录；接下来连续两轮没有新东西，第三次
    // 审计触发熔断。熔断本身不再导航，所以只有前两次打回各一条。
    for (let round = 0; round < 4; round += 1) await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'blocked', 'identical rejections must eventually pause the run')
    const texts = injected.map(message => (message.content ?? []).map(block => block.text ?? '').join(''))
    assert.equal(texts.length, 2, 'only the two real rejections navigate; the fuse itself does not')
    assert.ok(texts.every(text => text.includes('【督导导航 · 验收打回】')))
    assert.ok(!texts.some(text => /等待督导收口/.test(text)), 'a stopped run must not be told to wait for close-out')
  })

  test('P2-2: pending 重审通过后注入「当前任务：T3」的切换导航（主会话不滞留上一批任务）', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 第一步 | 文件存在 | a.ts\nT2 | 第二步 | 文件存在 | b.ts\nT3 | 第三步 | 文件存在 | c.ts',
      milestoneEvery: 2,
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    await writeFile(join(cwd, 'c.ts'), 'c')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const initial = await store.readState()
    assert.ok(initial !== null)
    // 上一批 T1/T2 已完成、审阅不可用，普通恢复后在 active 台账上保留待重审标记；
    // 当前在途/可启动任务一直是 T3（前后 activeTaskKey 不变）。
    await store.update({
      ...initial,
      status: 'active',
      tasks: initial.tasks.map(task => task.id === 'T1' || task.id === 'T2'
        ? { ...task, status: 'DONE' as const }
        : task),
      doneOrder: ['T1', 'T2'],
      activeTaskIds: [],
      reviewGate: { round: 1, final: false, outcome: 'insufficient', at: 1 },
      reviewRework: undefined,
      updatedAt: initial.updatedAt + 1,
    })
    const injected: { content?: { type: string; text?: string }[] }[] = []
    const passingCtx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async (config: Record<string, unknown>) => ({
            config,
            stream: async function* () {
              const body = JSON.stringify({ verdict: 'pass', reasons: ['通过'], defects: [] })
              yield { type: 'text-delta', index: 0, text: body }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
            },
          }),
        }
      },
    }
    await attachSupervisor({
      ctx: passingCtx as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: {
        id: 's-nav-gate',
        model: { current: () => ({ provider: 'p', model: 'm' }) },
        inject: (message: { content?: { type: string; text?: string }[] }) => { injected.push(message) },
      } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-gate', runId)
    assert.ok(attached !== undefined)
    await attached.handler()
    const after = await store.readState()
    assert.equal(after?.reviewGate, undefined, '重审通过后待重审标记已清')
    assert.equal(after?.tasks.find(task => task.id === 'T3')?.status, 'TODO')
    assert.equal(injected.length, 1, 'pending 重审通过后必须向主会话注入下一次任务导航')
    const text = (injected[0]?.content ?? []).map(block => block.text ?? '').join('')
    assert.match(text, /【督导导航 · 任务切换】/)
    assert.match(text, /当前任务：T3/)
  })

  test('two rejections in the same millisecond still both reach the session', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 一步 | src/report.md 存在 | src/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a')
    const injected: unknown[] = []
    await attachSupervisor({
      ctx: { get: () => undefined } as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 's-nav-same-ms', inject: (message: unknown) => { injected.push(message) } } as never,
      runId,
      cwd,
    })
    const attached = attachedSupervisorFor('s-nav-same-ms', runId)
    assert.ok(attached !== undefined)

    const realNow = Date.now
    Date.now = () => 1_700_000_000_000
    try {
      await attached.handler()
      await attached.handler()
    } finally {
      Date.now = realNow
    }
    // Same `at`, same reason: the attempts counter is the proof that a NEW
    // verdict landed, so the second rejection must not be silenced.
    assert.equal(injected.length, 2, 'a same-millisecond second rejection is still news')
  })

  test('a rejection past the 20-attempt window still reaches the session', async () => {
    const cwd = await workspace()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 一步 | src/report.md 存在 | src/**',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a')
    const injected: unknown[] = []
    const mount = async (): Promise<void> => {
      await attachSupervisor({
        ctx: { get: () => undefined } as never,
        agentCtx: { get: () => undefined, on() {} } as never,
        agent: { id: 's-nav-attempts', inject: (message: unknown) => { injected.push(message) } } as never,
        runId,
        cwd,
      })
    }
    const realNow = Date.now
    const pinned = 1_700_000_000_000
    Date.now = () => pinned
    try {
      await mount()
      const first = attachedSupervisorFor('s-nav-attempts', runId)
      assert.ok(first !== undefined)
      await first.handler()
      assert.equal(injected.length, 1, 'the first rejection is news')

      const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
      const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
      const live = state.tasks[0]
      assert.ok(live !== undefined)
      assert.equal(live.lastAcceptance?.passed, false, 'the rejection is on the ledger')
      // A task that has already filled the whole 20-entry window: the NEXT
      // rejection appends index 21 and the window still holds exactly 20 rows.
      const padded = Array.from({ length: 20 }, (_unused, index) => ({
        index: index + 1, at: pinned, signature: 'sig', probeVector: {}, evidenceIds: [],
      }))
      await writeFile(tasksPath, JSON.stringify({ ...state, tasks: [{ ...live, attempts: padded }] }, null, 2), 'utf8')
      // A fresh mount reads that window. The next audit produces the SAME `at`
      // (pinned) and the SAME reason (the same missing evidence file), so the
      // only difference between the two verdicts is the attempt index.
      await mount()
      const second = attachedSupervisorFor('s-nav-attempts', runId)
      assert.ok(second !== undefined)
      await second.handler()
    } finally {
      Date.now = realNow
    }
    assert.equal(injected.length, 2, 'a rejection at attempt 21 is still news')
    const after = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.tasks[0]?.attempts.length, 20, 'the window is full: its length cannot be the signal')
    assert.equal(after.tasks[0]?.attempts.at(-1)?.index, 21)
  })

  test('skips probes while a background subagent is running, then audits once it finishes', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const handlers: Record<string, (...args: unknown[]) => unknown> = {}
    const steers: unknown[] = []
    const agentCtx = {
      get() { return undefined },
      on(event: string, fn: (...args: unknown[]) => unknown) { handlers[event] = fn },
    }
    const agent = { id: 's-bg', steer: (msg: unknown) => { steers.push(msg) } }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: agent as never, cwd, runId })

    // Subagent spawned in background via subagent/catalog.
    handlers['session/event']?.({ sessionId: 's-bg' }, {
      type: 'subagent/catalog',
      data: { childId: 'c1', name: 't1-worker', mode: 'continuable' },
    })

    // Main session yields turn to wait for background subagent.
    await handlers['agent/turn-stopping']?.({ turn: 1 })
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const duringBg = await store.readState()
    assert.equal(duringBg?.tasks[0]?.attempts.length ?? 0, 0, '后台子会话运行时不得提前跑探针记 attempt')
    assert.equal(Object.keys(duringBg?.tasks[0]?.probeResults ?? {}).length, 0, '后台子会话运行时不得提前跑探针')
    assert.equal(steers.length, 0, '后台子会话运行时不得发 supervisor_steer')

    // Background subagent finishes.
    handlers['session/event']?.({ sessionId: 's-bg' }, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'Background subagent t1-worker finished and will do no further work unless you send it more.' }] },
    })

    // Now turn-stopping must run probes normally.
    await handlers['agent/turn-stopping']?.({ turn: 1 })
    const afterBg = await store.readState()
    assert.ok(
      (afterBg?.tasks[0]?.attempts.length ?? 0) > 0 || Object.keys(afterBg?.tasks[0]?.probeResults ?? {}).length > 0,
      '后台子会话结束后 turn-stopping 必须恢复正常审计',
    )
  })

  test('a running background subagent skips the audit even when the notes file was just written', async () => {
    const cwd = await workspace()
    const runId = await prepared(cwd)
    const handlers: Record<string, (...args: unknown[]) => unknown> = {}
    const agentCtx = {
      get() { return undefined },
      on(event: string, fn: (...args: unknown[]) => unknown) { handlers[event] = fn },
    }
    const agent = { id: 's-bg-claimed' }
    await attachSupervisor({ ctx: { get: () => undefined } as never, agentCtx: agentCtx as never, agent: agent as never, cwd, runId })

    handlers['session/event']?.({ sessionId: 's-bg-claimed' }, {
      type: 'subagent/catalog',
      data: { childId: 'c1', name: 't1-worker', mode: 'continuable' },
    })
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    // v2: notes are a record, not a trigger — so a freshly written note cannot
    // cut in front of a subagent the main session is still waiting on.
    await writeFile(store.notesPath('T1'), '## 记录（自由格式）\n\nT1 改完了\n', 'utf8')
    await handlers['agent/turn-stopping']?.({ turn: 1 })
    const after = await store.readState()
    assert.equal(after?.tasks[0]?.attempts.length ?? 0, 0, 'no probe record while a subagent is running')
    assert.deepEqual(Object.keys(after?.tasks[0]?.probeResults ?? {}), [], 'no probe ran while a subagent is running')
  })
})


describe('goal-supervisor run phase transition (P2 rollback)', () => {
  test('completion is sticky only until a rollback makes the run active again', () => {
    assert.equal(nextRunPhase('running', 'completed'), 'completed')
    assert.equal(nextRunPhase('completed', 'completed'), 'completed')
    // A rollback writes `run.json.phase = running`; that observation lifts the
    // silence even though the caller only sees an `active` task ledger.
    assert.equal(nextRunPhase('completed', 'active', 'running'), 'running')
    // The OR contract: a fresh `run.json.phase = completed` must stay silent
    // even when `tasks.json.status` is still `active` (a genuine split state).
    assert.equal(nextRunPhase('running', 'active', 'completed'), 'completed')
    assert.equal(nextRunPhase('completed', 'active'), 'completed', 'no observation means no inferred rollback')
    // An aborted/setup-failed phase is not silently rewritten by an active state.
    assert.equal(nextRunPhase('aborted', 'active'), 'aborted')
    assert.equal(nextRunPhase(undefined, 'active', 'aborted'), 'aborted')
    assert.equal(nextRunPhase(undefined, 'active'), undefined)
  })
})

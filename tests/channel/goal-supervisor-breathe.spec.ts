// G3 · 主会话“无痛换气”：把进行中的 L2 督导运行交接到一个干净的新指挥会话。
//
// 行为格（docs/17 阶段 3 判定表）：
//   G3a 新会话沿用同一个 runId / 工作树，台账与检查点零改动；
//   G3b run.json.sessionId 切到新会话，老会话失主并被解绑（Attachment 释放）；
//   G3c 老会话的宿主 goal 被 pause（不再抢同一个台账）；
//   G3d 新会话第一条消息是冷启三步指针（tasks.json → 域 A 索引 → notes/summary）；
//   G3e 重复点击幂等：run 已绑定同一目标时返回 reused 且不再次 start。
//
// 这里用 fake session controller：换气只负责“算清请求 + 交接绑定”，真正的建会话
// 由已覆盖 seven-step 的 `redline-session-control` 负责。

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  breathePointerText, breatheSessionId, breatheSupervisorRun, type BreatheRunDeps,
} from '../../src/host/redline-carrier-ops'
import { attachSupervisor, attachedSupervisorFor, forgetSessionAttachments } from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { GuardState } from '../../src/host/goal-supervisor/schema'
import type { CarrierSessionRequest } from '../../src/host/redline-session-control'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'

const exec = promisify(execFile)
const roots: string[] = []
const sessions: string[] = []

afterEach(async () => {
  for (const id of sessions.splice(0)) forgetSessionAttachments(id)
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function repo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'guard-breathe-'))
  roots.push(cwd)
  await exec('git', ['init', '-q'], { cwd })
  await exec('git', ['config', 'user.email', 'breathe@test'], { cwd })
  await exec('git', ['config', 'user.name', 'breathe'], { cwd })
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await exec('git', ['add', '.'], { cwd })
  await exec('git', ['commit', '-qm', 'base'], { cwd })
  return cwd
}

interface FakeGoalCall {
  readonly kind: 'pause' | 'block'
  readonly reason?: string
}

interface Harness {
  readonly ctx: Record<string, unknown>
  readonly agent: Record<string, unknown>
  readonly store: GuardStore
  readonly runId: string
  readonly goalCalls: FakeGoalCall[]
  readonly requests: CarrierSessionRequest[]
  readonly cwd: string
  /** Flipped when the old session's tool guard is released by the handoff. */
  readonly released: { readonly value: boolean }
  /** Every `tools.guard` callback the old session's ctx received. */
  readonly guards: unknown[]
  readonly home?: string
}

async function harness(options: {
  readonly cwd?: string
  readonly worktree?: { readonly path: string }
  readonly home?: string
  readonly permission?: string
} = {}): Promise<Harness> {
  const cwd = options.cwd ?? await repo()
  const runId = (await prepareGuardRun(cwd, {
    goal: '把长跑做完', acceptance: '全部任务 DONE', discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts',
    enforcement: 'enforce',
    scopes: { T1: ['a.ts'], T2: ['b.ts'] },
  })).runId
  const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
  const state = await store.readState()
  assert.ok(state !== null)
  // T1 landed earlier; T2 is the live task. The checkpoint is part of the state
  // the handoff must never reset.
  await store.update({
    ...state,
    tasks: [
      { ...state.tasks[0]!, status: 'DONE', checkpointRef: `guard/${runId}/T1` },
      { ...state.tasks[1]!, status: 'IN_PROGRESS' },
    ],
    activeTaskIds: ['T2'],
    ...(options.worktree === undefined
      ? {}
      : { worktree: { enabled: true, path: options.worktree.path, branch: `guard/${runId}`, mode: 'plugin' as const } }),
  })
  const oldSession = `breathe-old-${runId}`
  sessions.push(oldSession)
  const goalCalls: FakeGoalCall[] = []
  const requests: CarrierSessionRequest[] = []
  const contexts: unknown[] = []
  const guards: unknown[] = []
  const released = { value: false }
  const homeDir = options.home
  const agent = {
    id: oldSession,
    session: { header: { cwd, agentPreset: 'standard' } },
    model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) },
    ctx: {
      get(name: string) {
        if (name === 'tools') {
          // The observable half of "the old seat is released": its tool guard is
          // unregistered when the handoff drops the attachment. (v2's frozen card
          // is a prompt SECTION whose disposer the L2 mount does not keep, so the
          // card itself cannot serve as the signal.)
          return {
            guard: (fn: unknown) => {
              guards.push(fn)
              return () => { released.value = true }
            },
          }
        }
        if (name !== 'systemPrompt') return undefined
        return {
          section: (input: unknown) => {
            contexts.push(input)
            return () => { released.value = true }
          },
        }
      },
      on() { /* the guard listeners are not what this test measures */ },
    },
    inject() {},
    steer() {},
  }
  const ctx = {
    get(name: string) {
      if (name === 'agents') return { get: (id: string) => (id === oldSession ? agent : undefined) }
      if (name === 'sessions') return { get: (id: string) => (id === oldSession ? agent : undefined) }
      if (name === 'sessionQuery') return { listEvents: async () => [] }
      if (name === 'agentPresets') return undefined
      if (name === 'permissionPresets') {
        return { current: () => options.permission ?? 'workspace-write' }
      }
      if (name === 'dshHomePath' && homeDir !== undefined) {
        return (plugin?: string) => (plugin === undefined ? homeDir : join(homeDir, plugin))
      }
      if (name === 'workspaceRegistry') return { resolveByPath: async (path: string) => ({ id: 'ws', path }) }
      if (name === 'goals') {
        return {
          get: () => ({ id: 'goal-1', revision: 1, phase: 'active', activation: 'armed' }),
          pause: (_agent: unknown, _ref: unknown) => { goalCalls.push({ kind: 'pause' }) },
          block: (_agent: unknown, _ref: unknown, reason: { message: string }) => {
            goalCalls.push({ kind: 'block', reason: reason.message })
          },
        }
      }
      return undefined
    },
  }
  // A real attachment: the handoff must release THIS object, not just rewrite a file.
  await attachSupervisor({ ctx: ctx as never, agentCtx: agent.ctx as never, agent: agent as never, runId, cwd })
  const deps: BreatheRunDeps = {
    ctx: ctx as never,
    sessionId: oldSession,
    runId,
    control: {
      start: async (request) => { requests.push(request); return { ok: true } },
    },
  }
  return {
    ctx: { ...ctx, get: ctx.get, __deps: deps } as never,
    agent,
    store,
    runId,
    goalCalls,
    requests,
    cwd,
    released,
    guards,
    ...(options.home === undefined ? {} : { home: options.home }),
  }
}

function depsOf(harness: Harness): BreatheRunDeps {
  return (harness.ctx as unknown as { readonly __deps: BreatheRunDeps }).__deps
}

describe('goal-supervisor breathe (G3)', () => {
  test('the session id is deterministic and the pointer names the three cold-start steps', () => {
    const a = breatheSessionId('run-1', 'session-old')
    assert.equal(a, breatheSessionId('run-1', 'session-old'))
    assert.notEqual(a, breatheSessionId('run-1', 'session-other'))
    assert.match(a, /^session-breathe-[a-f0-9]{24}$/)
    const pointer = breathePointerText({
      runId: 'run-1', runDir: '/home/.dsh/dsh-context-redline/runs/run-1',
      done: 2, total: 5, currentTaskId: 'T3', currentTitle: '收尾',
    })
    assert.match(pointer, /任务：T3 \| 收尾/)
    assert.match(pointer, /进度：2\/5/)
    assert.match(pointer, /① 读 .*\/runs\/run-1\/tasks\.json/)
    assert.match(pointer, /② 读域 A 的 docs\/<topic>\/index\.md/)
    assert.match(pointer, /③ 读 .*\/runs\/run-1\/tasks\/<ID>\/notes\.md 与 evidence\/<topic>\/<ID>\/summary\.md/)
    assert.match(pointer, /不要新建第二个 worktree/)
    // A pointer is not a task replay and never claims work was thrown away.
    assert.ok(!pointer.includes('重新开始'))
  })

  test('hands the binding over, releases the old seat and keeps the ledger untouched', async () => {
    const h = await harness()
    const tasksPath = join(h.store.root, 'tasks.json')
    const before = await readFile(tasksPath, 'utf8')
    const answer = await breatheSupervisorRun(depsOf(h))
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
    if (!answer.ok) return
    const value = answer.value as { sessionId: string; runId: string; reused: boolean }
    assert.equal(value.reused, false)
    assert.equal(value.runId, h.runId)
    assert.equal(value.sessionId, breatheSessionId(h.runId, (h.agent as { id: string }).id))
    // Exactly one start request, no worktree creation, same run id.
    assert.equal(h.requests.length, 1)
    const request = h.requests[0]!
    assert.equal(request.guardRunId, h.runId)
    assert.equal(request.guardTier, 'supervised')
    assert.equal(request.dshWorktree, undefined, 'a handoff never creates a second worktree')
    assert.equal(request.carrierId, value.sessionId)
    const meta = JSON.parse(await readFile(join(h.store.root, 'run.json'), 'utf8')) as { sessionId?: string }
    assert.equal(meta.sessionId, value.sessionId, 'the binding is written to run.json')
    // The first message is the cold-start pointer, and the frozen card travels.
    assert.match(request.promptText, /【督导换气 · 冷启三步】/)
    assert.match(request.promptText, /① 读 /)
    assert.match(request.runtimeAnchor ?? '', /目标：把长跑做完/)
    // Ledger bytes are untouched: DONE rows, checkpoint refs and T2's state survive.
    assert.equal(await readFile(tasksPath, 'utf8'), before)
    // The old seat is released and its goal paused.
    assert.equal(attachedSupervisorFor((h.agent as { id: string }).id, h.runId), undefined)
    assert.equal(h.released.value, true, 'the old session\'s tool guard is released')
    assert.deepEqual(h.goalCalls, [{ kind: 'pause' }])
    // The old session no longer owns a card; the new one does.
    assert.equal(await findSupervisorRun(h.cwd, (h.agent as { id: string }).id), null)
  })

  test('a repeated handoff is idempotent: it reuses the binding and starts nothing', async () => {
    const h = await harness()
    const first = await breatheSupervisorRun(depsOf(h))
    assert.equal(first.ok, true)
    const second = await breatheSupervisorRun(depsOf(h))
    assert.equal(second.ok, true, second.ok ? '' : second.error.message)
    if (!second.ok) return
    assert.equal((second.value as { reused: boolean }).reused, true)
    assert.equal(h.requests.length, 1, 'the second click must not create a second session')
  })

  test('reuses the existing worktree path and never asks the host for a new one', async () => {
    const cwd = await repo()
    const worktree = join(cwd, '.guard', 'worktrees', 'run-wt')
    await mkdir(join(cwd, '.guard', 'worktrees'), { recursive: true })
    await exec('git', ['worktree', 'add', '-q', worktree, '-b', 'guard/run-wt'], { cwd })
    const h = await harness({ cwd, worktree: { path: worktree } })
    const request = await breatheSupervisorRun(depsOf(h)).then((answer) => {
      assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
      return h.requests[0]!
    })
    assert.equal(request.cwd, worktree, 'the new session works in the run OWN worktree')
    assert.equal(request.projectCwd, cwd, 'the header keeps the source project (sidebar group)')
    assert.equal(request.dshWorktree, undefined, 'no second worktree is requested')
    // The ledger still points at the same checkout.
    const state = JSON.parse(await readFile(join(h.store.root, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.worktree.path, worktree)
  })

  test('a failed start restores the old binding and forgives the half-built target', async () => {
    const h = await harness()
    const oldSession = (h.agent as { id: string }).id
    const before = JSON.parse(await readFile(join(h.store.root, 'run.json'), 'utf8')) as { sessionId?: string }
    assert.equal(before.sessionId, oldSession)
    const deps = depsOf(h)
    const answer = await breatheSupervisorRun({
      ...deps,
      control: {
        start: async (request) => {
          // `control.start` attaches inside its creation setup, so the binding
          // moves before a later step fails.
          await h.store.updateMeta(meta => ({ ...meta, sessionId: request.carrierId }))
          return { ok: false, cause: 'prompt-not-persisted' }
        },
      },
    })
    assert.equal(answer.ok, false)
    if (!answer.ok) assert.match(answer.error.message, /prompt-not-persisted/)
    const after = JSON.parse(await readFile(join(h.store.root, 'run.json'), 'utf8')) as { sessionId?: string }
    assert.equal(after.sessionId, oldSession, 'a half handoff must not steal the binding')
    // The retry now reaches the real ownership/status checks again instead of
    // being answered by the idempotent early return.
    const retry = await breatheSupervisorRun(deps)
    assert.equal(retry.ok, true, retry.ok ? '' : retry.error.message)
    assert.equal((retry.value as { reused: boolean }).reused, false)
  })

  test('completed, blocked, goal-blocked and missing-worktree runs refuse a handoff', async () => {
    const completed = await harness()
    const completedState = JSON.parse(await readFile(join(completed.store.root, 'tasks.json'), 'utf8')) as GuardState
    await writeFile(join(completed.store.root, 'tasks.json'), JSON.stringify({
      ...completedState,
      status: 'completed',
      tasks: completedState.tasks.map(task => ({ ...task, status: 'DONE' })),
    }, null, 2), 'utf8')
    const done = await breatheSupervisorRun(depsOf(completed))
    assert.equal(done.ok, false)
    if (!done.ok) assert.match(done.error.message, /进行中/)

    const blocked = await harness()
    const blockedState = JSON.parse(await readFile(join(blocked.store.root, 'tasks.json'), 'utf8')) as GuardState
    await writeFile(join(blocked.store.root, 'tasks.json'), JSON.stringify({
      ...blockedState,
      goalBlocked: '里程碑审阅未通过',
    }, null, 2), 'utf8')
    const blockedAnswer = await breatheSupervisorRun(depsOf(blocked))
    assert.equal(blockedAnswer.ok, false)

    const missing = await harness({ worktree: { path: join(tmpdir(), 'guard-breathe-no-such-worktree') } })
    const missingAnswer = await breatheSupervisorRun(depsOf(missing))
    assert.equal(missingAnswer.ok, false)
    if (!missingAnswer.ok) assert.match(missingAnswer.error.message, /worktree is missing/)
    assert.equal(missing.requests.length, 0, 'a missing checkout is refused before any session is created')
  })

  test('a session that does not own the run cannot hand it over', async () => {
    const h = await harness()
    const metaPath = join(h.store.root, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'other-owner' }), 'utf8')
    const answer = await breatheSupervisorRun(depsOf(h))
    assert.equal(answer.ok, false)
    if (!answer.ok) assert.match(answer.error.message, /owner|会话|session/i)
    assert.equal(h.requests.length, 0)
  })

  /**
   * G16/G17 —— 换气只移动 `run.json.sessionId`，不维护第二份绑定（`docs/26` §十九）。
   *
   * 旧行为写两处：`updateMeta` 改 `run.json`，再写/删一个 `supervisor/<sessionId>.json`
   * 索引。两处一旦不一致，读卡的人无从判断该信哪个；而"旧会话不再拥有这条运行"本来就是
   * `run.json.sessionId` 已经说完的事。
   */
  test('the new session inherits danger-full-access and the binding moves with the ledger', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-breathe-home-'))
    roots.push(home)
    const h = await harness({ home, permission: 'danger-full-access' })
    const oldSession = (h.agent as { id: string }).id
    const answer = await breatheSupervisorRun(depsOf(h))
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
    if (!answer.ok) return
    const target = (answer.value as { sessionId: string }).sessionId
    const request = h.requests[0]!
    assert.equal(request.permissionPreset, 'danger-full-access')

    const meta = JSON.parse(await readFile(join(h.store.root, 'run.json'), 'utf8')) as { sessionId?: string }
    assert.equal(meta.sessionId, target, '运行现在挂载在新会话上')
    assert.notEqual(oldSession, target)
    assert.equal(
      existsSync(join(home, REDLINE_DATA_DIR_NAME, 'supervisor')),
      false,
      '换气不再写任何单槽索引',
    )
  })

  test('a handoff leaves no trace of the old session anywhere in plugin data', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-breathe-home-'))
    roots.push(home)
    const h = await harness({ home })
    const oldSession = (h.agent as { id: string }).id
    const answer = await breatheSupervisorRun(depsOf(h))
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.message)
    if (!answer.ok) return
    // 旧会话没有任何"记住了的挂载"残留：插件数据目录下不许出现以会话名为文件名的索引。
    const supervisor = join(home, REDLINE_DATA_DIR_NAME, 'supervisor')
    assert.equal(existsSync(join(supervisor, `${oldSession}.json`)), false)
  })
})

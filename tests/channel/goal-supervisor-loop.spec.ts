import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { guardHashOf, markFirstMessageDelivered, prepareGuardRun, probeSeedOf, taskKindSeedOf } from '../../src/host/goal-supervisor/create'
import { renderNavigation } from '../../src/host/goal-supervisor/anchor'
import { attachSupervisor } from '../../src/host/goal-supervisor/attach'
import { MILESTONE_REWORK_LIMIT, PROGRESS_FUSE_LIMIT, auditTask, auditTurn, canResume, frozenCardOk, mergeRuntimeConfig, resumeBlockedRun, runningTasks, taskAcceptanceOf, type TaskAcceptance } from '../../src/host/goal-supervisor/loop'
import { stopCopyProblemsOf } from '../../src/host/goal-supervisor/runtime-copy'
import { rollbackRun } from '../../src/host/goal-supervisor/rollback'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type ProbeDef } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-loop-'))
  roots.push(root)
  await run('git', ['init', '-q'], { cwd: root })
  await run('git', ['config', 'user.email', 'guard@test'], { cwd: root })
  await run('git', ['config', 'user.name', 'guard'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-qm', 'base'], { cwd: root })
  return root
}

/**
 * Notes are a free-form record in v2 (see `notesSkeleton`): there is no
 * completion-declaration gate and no model judges the note. These helpers only
 * keep the fixtures realistic — a run whose tasks were worked on leaves a note
 * behind — so the ledger a test reads back looks like the one a human would see.
 */
async function noteProgress(
  cwd: string,
  runId: string,
  text = '本轮已复核产物。',
  taskIds?: readonly string[],
): Promise<void> {
  const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
  // Default: the active task(s) plus the first unfinished one.
  const firstUnfinished = state.tasks.find(task => task.status !== 'DONE')?.id
  const targets = state.tasks.filter(task => taskIds === undefined
    ? task.status === 'IN_PROGRESS' || task.id === firstUnfinished
    : taskIds.includes(task.id))
  for (const task of targets) {
    const path = join(cwd, 'docs/guard', runId, `tasks/${task.id}/notes.md`)
    const notes = await readFile(path, 'utf8')
    if (notes.includes('## 记录（自由格式）\n\n本轮已复核产物。')) continue
    await writeFile(path, `${notes}\n## 记录（自由格式）\n\n${text}\n`, 'utf8')
  }
}

/** Attach a supervisor to a prepared run whose tasks already carry a note. */
async function attachRun(fake: unknown, cwd: string, runId: string): Promise<ReturnType<typeof attachSupervisor>> {
  await noteProgress(cwd, runId)
  return await attachSupervisor({ ...(fake as Record<string, unknown>), cwd, runId } as never)
}

async function prepared(cwd: string, probePath = 'a.ts', note = true): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: probePath }, enabled: true }],
  })
  if (note) await noteProgress(cwd, result.runId)
  return result.runId
}

async function preparedTwo(cwd: string): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 落盘 | 文件存在\nT2 | 收尾 | 文件存在',
    probes: [
      { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
      { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
    ],
  })
  await noteProgress(cwd, result.runId, "本轮已复核产物。", ["T1", "T2"])
  return result.runId
}

/**
 * Assert one deterministic acceptance rejection caused by a path outside the
 * task's declared scope.
 *
 * v2 does not block the task on the spot: the ledger records `lastAcceptance`,
 * the next navigation message tells the model exactly what is outside its
 * scope, and only a REAL loop (STALL_LIMIT identical audits) or the attempt
 * ceiling stops the run.
 */
function assertScopeRejected(task: GuardTask | undefined, label: string): void {
  assert.equal(task?.status, 'IN_PROGRESS', label)
  assert.equal(task?.lastAcceptance?.passed, false, label)
  assert.match(task?.lastAcceptance?.reason ?? '', /不在本任务 scope 内/, label)
  assert.ok((task?.lastAcceptance?.missing ?? []).length > 0, `${label}: ${JSON.stringify(task?.lastAcceptance)}`)
}

interface LoopHooks {
  readonly complete?: () => void
  readonly block?: (reason: { code: string; message: string }) => void
  /** Host goal view reported by the `goals` service. */
  readonly goal?: {
    readonly phase?: 'active' | 'paused' | 'blocked' | 'complete'
    readonly activation?: 'armed' | 'disarmed'
    readonly roundsStarted?: number
    readonly maxGoalRounds?: number
  }
  /** Milestone reviewer verdicts, cycled per call; defaults to `pass`. */
  readonly reviewers?: readonly ('pass' | 'fail' | 'insufficient')[]
  /** Milestone adjudicator verdict when the reviewers split. */
  readonly adjudicate?: 'pass' | 'fail' | 'insufficient'
  /** Verbatim reviewer output, used to exercise the unparseable path. */
  readonly reviewerPayload?: string
  /**
   * 审阅模型响应前触发：测试在 reviewMilestone 执行期间注入并发写入
   * （例如 pauseRunOf 只改 status 的暂停），验证审阅落盘冲突判定。
   */
  readonly onReviewerCall?: () => Promise<void> | void
  /**
   * Serve the visual witness: an `attachments` service plus a vision answer for
   * the witness seat. Off by default, so every other case keeps exactly the two
   * model seats it asserts.
   */
  readonly visual?: boolean
}

/** One tiny valid PNG (1x1), so the witness reads real bytes. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function deps(cwd: string, runId: string, hooks: LoopHooks | (() => void) = {}) {
  const resolved: LoopHooks = typeof hooks === 'function' ? { complete: hooks } : hooks
  let reviewerCalls = 0
  let witnessCalls = 0
  let witnessImageBlocks = 0
  const goalEdits: { maxGoalRounds?: number }[] = []
  const state = {
    get reviewerCalls(): number { return reviewerCalls },
    get witnessCalls(): number { return witnessCalls },
    get witnessImageBlocks(): number { return witnessImageBlocks },
    goalEdits,
  }
  const api = {
    views: state,
    ctx: {
      get(name: string) {
        if (name === 'attachments') {
          // The witness is the only consumer of `saveImages`; a run that did not
          // ask for visual evidence gets no such service at all.
          return resolved.visual === true
            ? {
              saveImages: async (inputs: readonly unknown[]) =>
                inputs.map((_input: unknown, index: number) => ({ attachmentId: `att-${index}` })),
            }
            : undefined
        }
        if (name === 'llm') {
          return {
            prepareCall: async (config: Record<string, unknown>) => ({
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: config.maxTokens },
              inputModalities: ['text', 'image'],
              // v2 has no per-task judge and no progress auditor: the only model
              // seats left are the milestone reviewer panel, its adjudicator, and
              // the observation-only visual witness.
              stream: (options: { system?: string; messages?: readonly unknown[] }) => (async function* () {
                const system = options?.system ?? ''
                let payload: string
                if (system.includes('视觉取证员')) {
                  witnessCalls += 1
                  witnessImageBlocks = (options?.messages ?? []).reduce<number>((count, message) => {
                    const content = (message as { content?: unknown }).content
                    if (!Array.isArray(content)) return count
                    return count + content.filter(block => (block as { type?: unknown }).type === 'image').length
                  }, 0)
                  payload = JSON.stringify({
                    findings: [{ criterion: '首页截图无错位', severity: 'info', what: '画面干净', where: '整页' }],
                    summary: '未发现错位',
                  })
                } else if (system.includes('里程碑裁决者')) {
                  payload = JSON.stringify({ verdict: resolved.adjudicate ?? 'fail', why: '裁决理由' })
                } else if (system.includes('位审阅者')) {
                  // Seat line: `<reviewer system>\n你是第 N 位审阅者。` — stable across
                  // wording changes, and it still excludes the adjudicator above.
                  const verdicts = resolved.reviewers ?? ['pass']
                  reviewerCalls += 1
                  payload = resolved.reviewerPayload
                    ?? JSON.stringify({ verdict: verdicts[(reviewerCalls - 1) % verdicts.length], reasons: ['审阅理由'], defects: [] })
                  // 先按同步顺序算好本轮 verdict 再等待注入钩子，避免并发审阅者
                  // 在 await 之后读取共享计数导致每个座位拿到同一个 verdict。
                  await resolved.onReviewerCall?.()
                } else {
                  payload = JSON.stringify({ verdict: 'pass', pass: true, reason: 'other seat' })
                }
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })(),
            }),
          }
        }
        if (name === 'goals') {
          return {
            get: () => ({
              id: 'goal-1',
              revision: 1,
              phase: resolved.goal?.phase ?? 'active',
              activation: resolved.goal?.activation ?? 'armed',
              roundsStarted: resolved.goal?.roundsStarted ?? 0,
              maxGoalRounds: resolved.goal?.maxGoalRounds ?? 2000,
            }),
            edit: (_agent: unknown, _ref: unknown, request: { maxGoalRounds?: number }) => {
              goalEdits.push(request)
              return { id: 'goal-1', revision: 2, phase: 'active', activation: 'armed', ...request }
            },
            complete: () => { resolved.complete?.() },
            block: (_agent: unknown, _ref: unknown, reason: { code: string; message: string }) => { resolved.block?.(reason) },
          }
        }
        if (name === 'sessionQuery') {
          return { readSession: async () => ({ events: [
            { seq: 1, type: 'tool/call', data: { name: 'subagent' } },
            { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
          ] }) }
        }
        return undefined
      },
    },
    agentCtx: { get: () => undefined, on: () => {} },
    agent: { id: 'session-supervisor', model: { current: () => ({ provider: 'p', model: 'm' }) } },
  }
  return api
}

describe('goal-supervisor loop', () => {
  test('a passing task is committed, tagged and completed', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    let completed = 0
    const attached = await attachRun(deps(cwd, runId, () => { completed += 1 }), cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.status, 'completed')
    assert.equal(typeof state.completedAt, 'number', 'completion time is written to the ledger')
    assert.ok((state.completedAt ?? 0) >= state.createdAt, 'completedAt is a real timestamp, not before creation')
    assert.equal(state.tasks[0]?.checkpointRef, `guard/${runId}/T1`)
    assert.equal(completed, 1)

    const log = await run('git', ['log', '--oneline'], { cwd })
    assert.match(log.stdout, /T1 DONE/)
    const tags = await run('git', ['tag', '-l', `guard/${runId}/T1`], { cwd })
    assert.match(tags.stdout, /T1/)
  })

  test('parallel tasks with disjoint scopes both finish in one audit', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      parallel: 2,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const attached = await attachRun(deps(cwd, runId, () => {}), cwd, runId)
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T2'])
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.tasks[1]?.status, 'DONE')
    const log = await run('git', ['log', '--oneline'], { cwd })
    const guardCommits = log.stdout.split('\n').filter(line => /guard\(/.test(line))
    assert.equal(guardCommits.length, 2)
    const tags = await run('git', ['tag', '-l', `guard/${runId}/*`], { cwd })
    assert.equal(tags.stdout.trim().split('\n').length, 2)
  })

  test('a failing smoke command keeps the task open', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在',
      smokeCommand: { cmd: process.execPath, args: ['-e', 'process.exit(1)'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const attached = await attachRun(deps(cwd, runId, () => {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE')
    assert.equal(state.tasks[0]?.probeResults.smoke?.result, 'fail')
    assert.ok((state.tasks[0]?.attempts.length ?? 0) >= 1)
  })

  test('the progress fuse blocks after two consecutive rounds with nothing new, and not before', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'missing.ts')
    const attached = await attachRun(deps(cwd, runId, () => {}), cwd, runId)
    const read = async (): Promise<GuardState> =>
      JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState

    // 第一轮探针第一次跑，命令记录是新的 → streak 0。之后连续
    // PROGRESS_FUSE_LIMIT 轮没有新改动/证据/命令，最后一轮熔断。
    await attached.handler()
    let state = await read()
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(state.tasks[0]?.stall?.streak, 0, 'the first probe run is new information')
    for (let round = 1; round <= PROGRESS_FUSE_LIMIT; round += 1) {
      await attached.handler()
      state = await read()
      if (round < PROGRESS_FUSE_LIMIT) {
        assert.equal(state.tasks[0]?.status, 'IN_PROGRESS', `round ${String(round)} must keep the task open`)
        assert.equal(state.tasks[0]?.stall?.streak, round, `round ${String(round)} records the streak`)
      }
    }
    const blocked = await read()
    assert.equal(blocked.tasks[0]?.status, 'BLOCKED', 'two empty rounds pause the task instead of spinning')
    const reason = blocked.tasks[0]?.blocked?.reason ?? ''
    assert.match(reason, /连续 2 轮没有产生新东西/)
    assert.deepEqual(stopCopyProblemsOf(reason), [], `stop copy must stay human: ${reason}`)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; streak?: number })
    assert.ok(events.some(event => event.type === 'stall.paused' && event.streak === PROGRESS_FUSE_LIMIT))
  })

  test('a failed commit keeps the task IN_PROGRESS and records the failure', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    // A pre-commit hook that always fails is the cheapest honest commit failure.
    await writeFile(join(cwd, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(state.tasks[0]?.checkpointRef, undefined)
    assert.notEqual(state.status, 'completed')
    const tags = await run('git', ['tag', '-l', `guard/${runId}/*`], { cwd })
    assert.equal(tags.stdout.trim(), '')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => (JSON.parse(line) as { type: string }).type)
    assert.ok(events.includes('commit.failed'), 'commit.failed recorded')
    assert.ok(events.includes('task.reopened'), 'task.reopened recorded')
  })

  test('a checkpoint tag that already exists blocks the task instead of lying about DONE', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    await run('git', ['tag', `guard/${runId}/T1`], { cwd })
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'BLOCKED')
    assert.match(state.tasks[0]?.blocked?.reason ?? '', /已存在/)
  })

  test('P1-4: the checkpoint-collision block merges the ledger it finds under the lock', async () => {
    const cwd = await repo()
    const runId = await preparedTwo(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    await run('git', ['tag', `guard/${runId}/T1`], { cwd })
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    // A human pins a checkpoint on the SIBLING task while T1's audit runs. The
    // collision block lands after seconds of probes, so it must merge the ledger
    // it finds under the lock instead of writing this audit's snapshot back.
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: (state: GuardState) => unknown): Promise<GuardState | null> => {
            const current = await target.readState()
            if (current === null) return null
            let base = current
            if (!injected) {
              injected = true
              base = {
                ...current,
                tasks: current.tasks.map(task => task.id === 'T2' ? { ...task, checkpointRef: 'guard/human/T2' } : task),
                updatedAt: current.updatedAt + 1,
              }
              await target.update(base)
            }
            const applied = apply(base) as
              | GuardState
              | { readonly state: GuardState; readonly events?: readonly never[] }
              | null
            if (applied === null) return base
            const next = 'state' in applied ? applied.state : applied
            await target.update(next, 'state' in applied ? applied.events ?? [] : [])
            return next
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    const outcome = await auditTask({ ...deps(cwd, runId, {}), cwd, runId, store: racing }, 'T1')

    assert.ok(outcome !== null)
    const after = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.tasks.find(task => task.id === 'T1')?.status, 'BLOCKED')
    assert.match(after.tasks.find(task => task.id === 'T1')?.blocked?.reason ?? '', /已存在/)
    assert.equal(
      after.tasks.find(task => task.id === 'T2')?.checkpointRef,
      'guard/human/T2',
      'the concurrent human change must survive the collision block',
    )
  })

  // 该行为已在 v2 删除：完成声明与完成偏移量（lastEvalOffset）都已删除；任务只按四项确定性检查验收

  // 该行为已在 v2 删除：进度评估（advancing/spinning）已删除；原地打转改由 stall 保险丝判定

  // 该行为已在 v2 删除：进度评估及其豁免额度已删除；连续不变由 STALL_LIMIT 收口

  test('the 50-attempt ceiling is reachable even though the attempt window is 20', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'missing.ts')
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const before = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    const filled = {
      ...before,
      tasks: before.tasks.map(task => ({
        ...task,
        attempts: Array.from({ length: 20 }, (_, index) => ({
          index: 30 + index, at: Date.now(), signature: `s-${index}`, probeVector: {}, evidenceIds: [],
        })),
      })),
    }
    await writeFile(tasksPath, JSON.stringify(filled, null, 2), 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'BLOCKED')
    assert.match(state.tasks[0]?.blocked?.reason ?? '', /50 次上限/)
  })

  test('a run with no runnable task asks the host goal to stop, once', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'missing.ts')
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const before = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...before,
      tasks: before.tasks.map(task => ({ ...task, status: 'BLOCKED', blocked: { reason: '需要人工', next: '看看', remainingCandidates: [], at: Date.now() } })),
    }, null, 2), 'utf8')
    const reasons: { code: string; message: string }[] = []
    const attached = await attachRun(deps(cwd, runId, { block: reason => reasons.push(reason) }), cwd, runId)
    await attached.handler()
    await attached.handler()
    assert.equal(reasons.length, 1, 'the block is idempotent')
    assert.equal(reasons[0]?.code, 'supervisor-blocked')
    assert.match(reasons[0]?.message ?? '', /T1/)
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.match(state.goalBlocked ?? '', /T1/)
    // The milestone block writes `status: 'blocked'`; a settle block that left the
    // run `active` made the card show "in progress + blocked" at the same time.
    assert.equal(state.status, 'blocked')
  })

  test('parallel tasks do not blame each other for their own scope in enforce mode', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      parallel: 2,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T2'])
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.tasks[1]?.status, 'DONE')
    const log = await run('git', ['log', '--oneline'], { cwd })
    const guardCommits = log.stdout.split('\n').filter(line => /guard\(/.test(line))
    assert.equal(guardCommits.length, 2)
  })

  test('a file that was already dirty before the run is not blamed on the task', async () => {
    const cwd = await repo()
    // Pre-existing local edit outside the task scope, present BEFORE prepare.
    await writeFile(join(cwd, 'scratch.md'), 'local notes')
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'ok')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE', 'the pre-existing dirty file is not an out-of-scope change')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => (JSON.parse(line) as { type: string }).type)
    assert.ok(!events.includes('scope.violation'))
    // The scratch file is still there: a baseline entry is never committed or deleted.
    assert.equal(await readFile(join(cwd, 'scratch.md'), 'utf8'), 'local notes')
  })

  test('a failing probe writes its output into the task evidence directory', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 命令通过',
      probes: [{
        id: 'P1', taskId: 'T1', weight: 'light', enabled: true,
        spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'console.error("boom"); process.exit(3)'] },
      }],
    })).runId
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    const evidence = state.tasks[0]?.evidence ?? []
    const probeEvidence = evidence.find(item => item.kind === 'probe')
    assert.ok(probeEvidence !== undefined, 'the failing probe kept its output')
    assert.equal(probeEvidence?.exitCode, 3)
    const text = await readFile(join(cwd, 'docs/guard', runId, probeEvidence?.path ?? ''), 'utf8')
    assert.match(text, /boom/)
  })

  test('a worktree run commits and tags inside the worktree, leaving the source checkout untouched', async () => {
    const cwd = await repo()
    const sourceBranch = (await run('git', ['branch', '--show-current'], { cwd })).stdout.trim()
    const sourceHead = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const prepared = await prepareGuardRun(cwd, {
      goal: 'worktree 模式', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 落盘 | 文件存在 | src/**',
      worktree: true,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })
    const worktree = prepared.worktreePath ?? ''
    assert.notEqual(worktree, '')
    await mkdir(join(worktree, 'src'), { recursive: true })
    await writeFile(join(worktree, 'src/a.ts'), 'export const a = 1\n')
    await writeFile(join(prepared.root, 'tasks/T1/notes.md'), '# T1\n\n## 记录（自由格式）\n\nsrc/a.ts 已写好\n', 'utf8')
    const attached = await attachSupervisor({ ...deps(worktree, prepared.runId, {}), cwd: worktree, runId: prepared.runId } as never)
    await attached.handler()

    const state = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal((await run('git', ['branch', '--show-current'], { cwd: worktree })).stdout.trim(), `guard/${prepared.runId}`)
    assert.match((await run('git', ['log', '--oneline', '-1'], { cwd: worktree })).stdout, /T1 DONE/)
    assert.match((await run('git', ['tag', '-l'], { cwd: worktree })).stdout, new RegExp(`guard/${prepared.runId}/T1`))
    // The source checkout keeps its branch and gains nothing.
    assert.equal((await run('git', ['rev-parse', sourceBranch], { cwd })).stdout.trim(), sourceHead)
    assert.equal((await run('git', ['branch', '--show-current'], { cwd })).stdout.trim(), sourceBranch)
    assert.equal((await run('git', ['status', '--porcelain'], { cwd })).stdout.trim(), '')
  })

  test('a milestone review runs every N completed tasks and writes review/round-<n>.md', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const fake = deps(cwd, runId, { reviewers: ['pass'] })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()

    // T1 is DONE but T2 is still pending, so the milestone fired for round 1.
    assert.equal(fake.views.reviewerCalls, 3)
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /第 1 轮/)
    assert.match(report, /结论：pass/)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string; judgedBy?: unknown })
    const milestone = events.find(event => event.type === 'review.milestone' && event.verdict === 'pass')
    assert.ok(milestone !== undefined)
    // 判定者跟着事件落盘：这次是主判官（会话自己的模型 p/m）做的。
    assert.deepEqual(milestone.judgedBy, { provider: 'p', model: 'm', path: 'primary' })
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.status, 'active', 'a passing milestone does not stop the run')
  })

  /**
   * The end-to-end closure of the visual-evidence feature: the review called the
   * witness, the ledger recorded it, and the status card can count it. Before
   * this, `state.visual` persisted and the card said "已启用" while
   * `runVisualWitness` had no caller anywhere in the repository.
   */
  test('visual evidence: the milestone records visual.witness and the status card counts it', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '首页改版', acceptance: '页面可用', discipline: '先验证再交付',
      tasks: 'T1 | 首页改版 | 首页截图无错位',
      milestoneEvery: 1,
      visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
      scopes: { T1: ['docs/**'] },
      probes: [{
        id: 'P1', taskId: 'T1', weight: 'light',
        spec: { kind: 'file_exists', path: 'docs/uat/home.png' }, enabled: true,
      }],
    })).runId
    await mkdir(join(cwd, 'docs', 'uat'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'uat', 'home.png'), PNG)
    const fake = deps(cwd, runId, { reviewers: ['pass'], visual: true })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.status, 'completed')
    assert.equal(fake.views.witnessCalls, 1, 'the milestone really called the vision model')
    assert.equal(fake.views.witnessImageBlocks, 1, 'the screenshot travelled as an image attachment')

    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as {
        type: string
        taskId?: string
        result?: string
        model?: string
        images?: readonly { path: string; sha256: string }[]
        findings?: number
      })
    const witness = events.find(event => event.type === 'visual.witness')
    assert.ok(witness !== undefined, 'visual.witness is appended to state.jsonl')
    assert.equal(witness?.taskId, 'T1')
    assert.equal(witness?.result, 'ok')
    assert.equal(witness?.model, 'vision/eyes')
    assert.equal(witness?.images?.[0]?.path, 'docs/uat/home.png')
    assert.match(witness?.images?.[0]?.sha256 ?? '', /^[0-9a-f]{64}$/)
    assert.equal(witness?.findings, 1)

    // The status card is a READER of `state.jsonl`: this is the assertion that
    // fails when the append is removed, whatever the review decided internally.
    const summary = await findSupervisorRun(cwd, 'session-supervisor', null)
    assert.equal(summary?.visualWitness, true)
    assert.equal(summary?.visualWitnessCount, 1, '「仅观察，已取证 N 次」 counts a real observation')

    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /## 视觉取证/)
    assert.match(report, /docs\/uat\/home\.png/)
  })

  test('a split milestone review is settled by the adjudicator, and a fail enters bounded auto-rework', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const blocks: { code: string; message: string }[] = []
    const fake = deps(cwd, runId, { reviewers: ['pass', 'fail', 'pass'], adjudicate: 'fail', block: reason => blocks.push(reason) })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()

    const reworking = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(reworking.status, 'active', 'a repairable review failure does not stop the run')
    assert.equal(reworking.reviewRework?.round, 1)
    assert.equal(reworking.reviewRework?.attempt, 1)
    assert.equal(reworking.reviewRework?.reportPath, 'review/round-1.md')
    assert.deepEqual(runningTasks(reworking).map(task => task.id), ['T1'],
      'the completed batch stays the writable scope while it is being repaired')
    assert.equal(blocks.length, 0)
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /## 裁决/)
    for (let i = 0; i < MILESTONE_REWORK_LIMIT; i += 1) await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'blocked', 'the bounded automatic rework ends in a human-visible stop')
    assert.match(state.goalBlocked ?? '', /里程碑审阅未通过/)
    // The stop card must be able to open the report the host already wrote.
    const summary = await findSupervisorRun(cwd, 'session-supervisor', null)
    const expectedReport = join(cwd, 'docs/guard', runId, 'review', 'round-1.md')
    assert.equal(summary?.reviewReportPath, expectedReport, 'the host summary exposes an absolute report path')
    assert.ok(existsSync(expectedReport), 'the linked report really exists on disk')
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0]?.code, 'supervisor-blocked')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.equal(events.filter(event => event.type === 'review.rework').length, MILESTONE_REWORK_LIMIT)
    // A blocked run no longer audits.
    const before = fake.views.reviewerCalls
    await attached.handler()
    assert.equal(fake.views.reviewerCalls, before)
  })

  test('M1: a process-only milestone fail with all probes green is advisory and does not block', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const fake = deps(cwd, runId, {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      }),
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.status, 'completed', 'an advisory fail must not stop the run')
    assert.equal(completed, 1, 'the goal completes because the probes proved the work')
    assert.equal(blocks.length, 0, 'no host goal block for a process-only defect')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; severity?: string; blocking?: boolean })
    const review = events.find(event => event.type === 'review.milestone')
    assert.equal(review?.severity, 'advisory')
    assert.equal(review?.blocking, false)
    assert.ok(!events.some(event => event.type === 'run.blocked'))
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /严重级别：advisory/)
  })

  test('M2: a functional milestone fail with all probes green auto-repairs, then completes on a passing re-review', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: 'a.ts 的行为回归' }],
      }),
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'active', 'functional defects are implementation rework, not a human stop')
    assert.equal(state.reviewRework?.attempt, 1)
    assert.deepEqual(state.reviewRework?.defects, ['a.ts 的行为回归'])
    assert.equal(state.goalBlocked, undefined)
    assert.equal(completed, 0)
    assert.equal(blocks.length, 0)
    // The repair lands; the next audit re-runs the same round and lets the run close.
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const fixed = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(fixed.status, 'completed')
    assert.equal(fixed.reviewRework, undefined, 'a passing re-review clears the rework state')
    assert.equal(completed, 1)
    assert.equal(blocks.length, 0)
  })


  test('P1-2: a passing periodic rework is committed clean so the next task is not scope-blocked', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: 'a.ts 的行为回归' }],
      }),
    }
    const attached = await attachRun(deps(cwd, runId, hooks), cwd, runId)
    await attached.handler()
    const reworking = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(reworking.status, 'active')
    assert.equal(reworking.reviewRework?.attempt, 1)
    // Repair inside T1's allowed scope, then pass the re-review.
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const passed = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(passed.status, 'active', 'the run continues to the next task')
    assert.equal(passed.reviewRework, undefined, 'the passing re-review clears the rework state')
    assert.equal(passed.tasks.find(task => task.id === 'T1')?.status, 'DONE')
    assert.equal(passed.tasks.find(task => task.id === 'T2')?.status, 'TODO')
    assert.equal((await run('git', ['status', '--porcelain'], { cwd })).stdout.trim(), '',
      'the rework fix and its ledger are committed before advancing')
    const headFile = await run('git', ['show', 'HEAD:a.ts'], { cwd })
    assert.match(headFile.stdout, /a-fixed/, 'the rework fix is in the HEAD commit')
    const log = await run('git', ['log', '--oneline'], { cwd })
    assert.match(log.stdout, /review round-1 rework/, 'the rework commit is recorded')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; taskId?: string; checkpointRef?: string })
    const commit = events.filter(event => event.type === 'commit.done').at(-1)
    assert.equal(commit?.taskId, 'T1')
    assert.equal(commit?.checkpointRef, '', 'a rework commit carries no task checkpoint tag')

    // T2 touches only its own scope: the committed T1 fix must not look like an
    // out-of-scope change in T2's audit.
    await writeFile(join(cwd, 'b.ts'), 'b')
    await attached.handler()
    const next = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(next.tasks.find(task => task.id === 'T2')?.status, 'DONE', 'T2 is not blocked by T1 rework leftovers')
    assert.equal(next.tasks.find(task => task.id === 'T2')?.lastAcceptance?.passed, true,
      'T2 passed its own audit without an out-of-scope rejection')
  })

  test('P1-2: a passed closing rework is committed before completion and leaves the worktree clean', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 文件存在',
      milestoneEvery: 3,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['主路径不通'],
        defects: [{ kind: 'functional', detail: '点击后不跳转' }],
      }),
    }
    const attached = await attachRun(deps(cwd, runId, hooks), cwd, runId)
    await attached.handler()
    const reworking = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(reworking.reviewRework?.final, true)
    assert.equal(reworking.status, 'active')
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const done = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(done.status, 'completed')
    assert.equal(done.reviewRework, undefined)
    const headFile = await run('git', ['show', 'HEAD:a.ts'], { cwd })
    assert.match(headFile.stdout, /a-fixed/, 'the closing rework fix is in the HEAD commit')
    assert.equal((await run('git', ['status', '--porcelain'], { cwd })).stdout.trim(), '',
      'the final ledger write is folded into the rework commit; the worktree is clean')
    const log = await run('git', ['log', '-1', '--format=%s'], { cwd })
    assert.match(log.stdout, /review final rework/, 'HEAD remains the closing rework commit')
  })

  test('P1-2 negative: an out-of-scope dirty file during rework is not committed or passed through', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: 'a.ts 的行为回归' }],
      }),
    }
    const attached = await attachRun(deps(cwd, runId, hooks), cwd, runId)
    await attached.handler()
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    await writeFile(join(cwd, 'stray.ts'), 'out of scope')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const held = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(held.status, 'active', 'the run stays active in fail-closed rework, never completed')
    assert.ok(held.reviewRework !== undefined, 'the rework state is kept for the out-of-scope file')
    assert.match(held.reviewRework?.defects.join('\n') ?? '', /stray\.ts/, 'the out-of-scope file is named as a rework defect')
    assert.equal((await run('git', ['ls-files', '--error-unmatch', 'stray.ts'], { cwd }).then(() => 'tracked', () => 'untracked')), 'untracked',
      'the out-of-scope file was never committed')
    const stillOld = await run('git', ['show', 'HEAD:a.ts'], { cwd })
    assert.match(stillOld.stdout, /^a$/, 'in-scope fixes are held back together with the refused commit')
    assert.equal(held.tasks.find(task => task.id === 'T2')?.status, 'TODO')

    // Removing the stray file lets the next re-review commit the in-scope fix and advance.
    await rm(join(cwd, 'stray.ts'), { force: true })
    await attached.handler()
    const passed = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(passed.reviewRework, undefined)
    assert.equal(passed.status, 'active')
    assert.equal((await run('git', ['status', '--porcelain'], { cwd })).stdout.trim(), '')
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
  })
  test('rework re-review pass re-runs probes and holds a repair that broke a probe', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: 'a.ts 的行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const reworking = await store.readState()
    assert.equal(reworking?.reviewRework?.attempt, 1)
    const probeRunsBefore = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string; probeId?: string })
      .filter(event => event.type === 'probe.run' && event.probeId === 'P1').length

    // The reviewer now says pass, but the repair deleted the file the probe checks.
    await rm(join(cwd, 'a.ts'), { force: true })
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const held = await store.readState()
    assert.equal(held?.status, 'active', 'a broken repair must not complete the run')
    assert.ok(held?.reviewRework !== undefined, 'the rework state is kept when deterministic acceptance fails')
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /返工后确定性验收未通过/, 'the new defect names the failed check')
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /探针未全部通过/, 'the probe failure detail is observable')
    assert.equal(held?.reviewRework?.attempt, 2, 'the failed deterministic re-check counts as a rework round')
    assert.equal((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, 'a',
      'the broken deletion is not committed as a passing repair')
    const probeRunsAfter = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string; probeId?: string })
      .filter(event => event.type === 'probe.run' && event.probeId === 'P1').length
    assert.ok(probeRunsAfter > probeRunsBefore, 'the plugin itself re-ran the probe during the rework re-check')

    // Restoring the probe target lets the same re-review pass the re-check and commit.
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(done?.reviewRework, undefined)
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
  })

  test('rework re-review pass holds a repair that broke an acceptance evidence file', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | src/report.md 存在',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts', 'src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'src', 'report.md'), '证据\n')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const attached = await attachRun(deps(cwd, runId, hooks), cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await store.readState())?.reviewRework?.attempt, 1)

    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    await rm(join(cwd, 'src', 'report.md'), { force: true })
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const held = await store.readState()
    assert.equal(held?.status, 'active')
    assert.ok(held?.reviewRework !== undefined, 'missing evidence keeps the rework state')
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /返工后确定性验收未通过/)
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /证据文件缺失|证据文件/, 'the evidence failure is named')
    assert.equal((await run('git', ['cat-file', '-e', 'HEAD:src/report.md'], { cwd }).then(() => 'present', () => 'missing')),
      'present', 'the evidence deletion was not committed as a passing repair')

    await writeFile(join(cwd, 'src', 'report.md'), '证据已恢复\n')
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(done?.reviewRework, undefined)
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
  })

  test('a continuously failing rework commit increments the attempt, stays bounded and blocks', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const blocks: { code: string; message: string }[] = []
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
      goal: { roundsStarted: 1800, maxGoalRounds: 2000 },
      block: reason => blocks.push(reason),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await store.readState())?.reviewRework?.attempt, 1)
    const callsAfterFirst = fake.views.reviewerCalls

    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    // Every rework commit now fails (identity/hook/permission class of failure).
    await writeFile(join(cwd, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    let state = await store.readState()
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2; i += 1) {
      if (state?.status !== 'active' || state.reviewRework === undefined) break
      await attached.handler()
      state = await store.readState()
    }
    assert.equal(state?.status, 'blocked', 'a continuously failing commit must eventually block, not re-review forever')
    assert.equal(state?.reviewRework, undefined)
    assert.match(state?.goalBlocked ?? '', /已自动返工 5 轮/)
    assert.equal(blocks.length, 1, 'the host goal is blocked once')
    assert.ok(fake.views.reviewerCalls - callsAfterFirst <= MILESTONE_REWORK_LIMIT,
      'the number of re-reviews is bounded by the rework limit')
    assert.equal(fake.views.goalEdits.length, 0, 'a failing rework loop must not extend the goal round budget')
  })

  test('a passing rework commits the fix before clearing the rework state', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const api = deps(cwd, runId, hooks)
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let inRework = false
    let headAtClear: string | undefined
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: (state: GuardState) => unknown, missing?: GuardState): Promise<GuardState | null> =>
            await target.mutate((current) => {
              const applied = apply(current) as GuardState | { readonly state: GuardState } | null
              const next = applied === null ? null : ('state' in applied ? applied.state : applied)
              if (next !== null) {
                if (next.reviewRework !== undefined) inRework = true
                else if (inRework && next.status !== 'blocked') {
                  inRework = false
                  headAtClear = execFileSync('git', ['show', 'HEAD:a.ts'], { cwd, encoding: 'utf8' })
                }
              }
              return applied as never
            }, missing)
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...api, cwd, runId, store: racing })
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await auditTurn({ ...api, cwd, runId, store: racing })
    assert.equal((await real.readState())?.status, 'completed')
    assert.match(headAtClear ?? '', /a-fixed/, 'when reviewRework is cleared, the fix is already committed in HEAD')
  })

  test('review conclusion preserves a concurrent human scope widening', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const api = deps(cwd, runId, hooks)
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current !== null
                && current.reviewRework === undefined
                && current.tasks.find(task => task.id === 'T1')?.status === 'DONE') {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, scope: [...task.scope, 'extra.ts'], scopeApprovedCount: 1 }
                    : task),
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    const outcome = await auditTurn({ ...api, cwd, runId, store: racing })
    assert.equal(injected, true)
    const after = await real.readState()
    assert.equal(after?.reviewRework?.attempt, 1, 'the review conclusion is applied')
    assert.equal(outcome?.reviewRework?.attempt, 1)
    const t1 = after?.tasks.find(task => task.id === 'T1')
    assert.ok(t1?.scope.includes('extra.ts'), 'the concurrent scope widening survives the review write')
    assert.equal(t1?.scopeApprovedCount, 1)
  })

  test('review conclusion does not overwrite a concurrent human rollback', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const api = deps(cwd, runId, hooks)
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current !== null
                && current.reviewRework === undefined
                && current.tasks.find(task => task.id === 'T1')?.status === 'DONE') {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...api, cwd, runId, store: racing })
    assert.equal(injected, true)
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', 'the rollback wins over the stale review snapshot')
    assert.equal(after?.reviewRework, undefined, 'no stale rework state is written onto the rolled-back ledger')
    assert.equal(after?.status, 'active')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'review.rework'), 'a stale review verdict does not start rework')
    assert.ok(!events.some(event => event.type === 'review.milestone'),
      'a conflicted review write must not leave an unpersisted review.milestone verdict event')
  })

  test('P2-2 r6: reviewMilestone 期间仅改 status 的暂停 → 审阅结束后仍 paused、无返工与 review 事件', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    let pausedAt = -1
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
      onReviewerCall: async () => {
        if (injected) return
        injected = true
        const current = await real.readState()
        assert.ok(current !== null)
        pausedAt = current.updatedAt
        // 与 pauseRunOf 同一形状：只改 status，不推进 updatedAt。
        await real.update({ ...current, status: 'paused' }, [
          { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
        ])
        await real.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
      },
    }
    await auditTurn({ ...deps(cwd, runId, hooks), cwd, runId, store: real })
    assert.equal(injected, true, 'reviewMilestone 执行期间注入了并发暂停')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', '审阅结束后续用锁内 paused，不被旧 active 快照复活')
    assert.equal(after?.updatedAt, pausedAt, '暂停未推进 updatedAt，冲突判据仍必须识别')
    assert.equal(after?.reviewRework, undefined, '旧审阅快照的 fail/rework 不得写到暂停台账上')
    assert.equal(after?.reviewGate, undefined, '旧审阅快照的闸门字段不得写到暂停台账上')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'run.paused'), 'pauseRunOf 的 run.paused 事件保留')
    assert.ok(!events.some(event => event.type === 'review.milestone'), '冲突的审阅结论不得留下 review.milestone 事件')
    assert.ok(!events.some(event => event.type === 'review.rework'), '冲突的审阅结论不得留下 review.rework 事件')
  })

  test('P2-2 r6: reviewMilestone 期间仅改 status 的暂停 → insufficient 冲突不 blockGoal、不写 blocked 事件', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    let blockedCalls = 0
    const hooks: LoopHooks = {
      reviewers: ['insufficient'],
      reviewerPayload: JSON.stringify({ verdict: 'insufficient', reasons: ['审阅模型超时'], defects: [] }),
      block: () => { blockedCalls += 1 },
      onReviewerCall: async () => {
        if (injected) return
        injected = true
        const current = await real.readState()
        assert.ok(current !== null)
        await real.update({ ...current, status: 'paused' }, [
          { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
        ])
        await real.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
      },
    }
    await auditTurn({ ...deps(cwd, runId, hooks), cwd, runId, store: real })
    assert.equal(injected, true, 'reviewMilestone 执行期间注入了并发暂停')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', '冲突的 insufficient 结论不得把 paused 改成 blocked')
    assert.equal(after?.goalBlocked, undefined, '冲突的审阅结论不得写入阻塞原因')
    assert.equal(after?.reviewGate, undefined, '冲突的审阅结论不得写入 reviewGate')
    assert.equal(blockedCalls, 0, '冲突的审阅结论不得调用 blockGoal 停掉宿主目标')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'run.paused'), 'pauseRunOf 的 run.paused 事件保留')
    assert.ok(!events.some(event => event.type === 'review.milestone'), '冲突的审阅结论不得留下 review.milestone 事件')
    assert.ok(!events.some(event => event.type === 'run.blocked'), '冲突的审阅结论不得留下 run.blocked 事件')
  })

  test('P1-3: passing a periodic rework navigates the main session to the next task even with empty activeTaskIds', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const injected: string[] = []
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: 'a.ts 的行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    ;(fake.agent as { inject?: (message: { content?: readonly { text?: string }[] }) => void }).inject = (message) => {
      injected.push((message.content ?? []).map(block => block.text ?? '').join(''))
    }
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    assert.equal(injected.length, 1, 'the failing review injects one rework instruction')
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'active')
    assert.equal(state.reviewRework, undefined)
    assert.deepEqual(state.activeTaskIds, [], 'activeTaskIds has not advanced yet')
    assert.equal(state.tasks.find(task => task.id === 'T2')?.status, 'TODO')
    assert.equal(injected.length, 2, 'rework passed injects one navigation instruction')
    const navigation = injected[1] ?? ''
    assert.match(navigation, /任务切换/)
    assert.match(navigation, /当前任务：T2/)
    assert.doesNotMatch(navigation, /当前没有在途任务|等待督导收口/, 'never emits the misleading empty-in-flight message')
  })
  test('automatic rework injects the report path and named defects into the session', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const injected: string[] = []
    const fake = deps(cwd, runId, {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['a.ts 的行为与验收不符'],
        defects: [{ kind: 'functional', detail: '点击生成后没有进入我的命书页' }],
      }),
    })
    const attached = await attachSupervisor({
      ...fake,
      agent: {
        ...fake.agent,
        inject: (message: { content?: readonly { text?: string }[] }) => {
          injected.push((message.content ?? []).map(block => block.text ?? '').join(''))
        },
      },
      cwd,
      runId,
    } as never)
    await attached.handler()
    assert.equal(injected.length, 1, 'one rework decision produces one instruction')
    assert.match(injected[0] ?? '', /里程碑审阅自动返工/)
    assert.match(injected[0] ?? '', /review\/round-1\.md/, 'the model is given the report path to read')
    assert.match(injected[0] ?? '', /点击生成后没有进入我的命书页/, 'the named defect travels with the instruction')
    assert.match(injected[0] ?? '', /第 1\/5 次/)
    assert.doesNotMatch(injected[0] ?? '', /任务切换/, 'the repair is not mistaken for a new task')
  })

  test('an unparseable milestone review records insufficient instead of passing', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    // Reviewers answer prose instead of JSON: the review cannot be produced.
    const fake = deps(cwd, runId, { reviewerPayload: '我觉得还行，但没有结论。' })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string; path?: string; reason?: string })
    const milestone = events.find(event => event.type === 'review.milestone')
    assert.ok(milestone !== undefined)
    assert.equal(milestone?.verdict, 'insufficient')
    assert.equal(milestone?.path, 'review/round-1.md')
    assert.match(milestone?.reason ?? '', /不可解析/)
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /不可解析/)
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'blocked', 'an unproven review must block completion')
    assert.equal(state.goalBlockKind, 'milestone')
    assert.equal(state.reviewRework, undefined, 'insufficient is not a functional-defect rework')
    assert.ok(!events.some(event => event.type === 'review.rework'), 'insufficient must not consume rework attempts')
  })

  test('an `insufficient` milestone blocks without rework attempts and can be retried to completion', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      enforcement: 'enforce',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const hooks: LoopHooks = {
      reviewers: ['insufficient'],
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const blocked = await store.readState()
    assert.equal(blocked?.status, 'blocked', 'insufficient must not complete the run')
    assert.equal(blocked?.goalBlockKind, 'milestone')
    assert.equal(blocked?.reviewRework, undefined, 'insufficient must not enter functional rework')
    assert.equal(completed, 0, 'the host goal must not be completed on insufficient')
    assert.equal(blocks.length, 1, 'the host goal is blocked with a human-readable reason')
    const eventsAfterBlock = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string; blocking?: boolean })
    const review = eventsAfterBlock.find(event => event.type === 'review.milestone')
    assert.equal(review?.verdict, 'insufficient')
    assert.equal(review?.blocking, true, 'the insufficient review event is recorded as blocking')
    assert.ok(!eventsAfterBlock.some(event => event.type === 'review.rework'), 'no rework attempt is consumed')

    // Retry without waiving: resume clears the block, the next audit re-reviews,
    // and only a real passing review completes the run.
    const resumed = await resumeBlockedRun(store)
    assert.equal(resumed.ok, true, 'an insufficient gate is retryable without overrideMilestone')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({ verdict: 'pass', reasons: ['已恢复'], defects: [] })
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed', 'a passing retry completes the run')
    assert.equal(completed, 1)
    assert.equal(done?.reviewRework, undefined)
    const eventsAfterRetry = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!eventsAfterRetry.some(event => event.type === 'review.rework'), 'retry never turned insufficient into rework')
  })

  test('an overridden insufficient gate records a persisted waiver and completes without re-review', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      enforcement: 'enforce',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const fake = deps(cwd, runId, { reviewers: ['insufficient'] })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const blocked = await store.readState()
    assert.equal(blocked?.status, 'blocked')
    const callsBefore = fake.views.reviewerCalls
    const overridden = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(overridden.ok, true)
    const waived = await store.readState()
    assert.equal(waived?.milestoneOverride?.round, 1)
    assert.equal(waived?.milestoneOverride?.final, false)
    assert.equal(typeof waived?.milestoneOverride?.at, 'number')
    // Keep the reviewer in `insufficient` mode: if the gate were re-run it would
    // block again. The persisted waiver must let the next audit complete directly.
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed', 'a persisted override lets the next audit complete')
    assert.equal(done?.reviewRework, undefined)
    assert.equal(fake.views.reviewerCalls, callsBefore, 'the waived round is not re-reviewed')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; round?: number; final?: boolean })
    assert.ok(events.some(event => event.type === 'review.overridden' && event.round === 1),
      'the waived gate is recorded as an audit event')
  })

  test('an insufficient re-review blocks without incrementing the active rework attempt', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过', milestoneEvery: 1,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await store.readState())?.reviewRework?.attempt, 1)

    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'insufficient', reasons: ['审阅模型超时'], defects: [],
    })
    await attached.handler()
    const held = await store.readState()
    assert.equal(held?.status, 'blocked')
    assert.equal(held?.reviewGate?.outcome, 'insufficient')
    assert.equal(held?.reviewRework?.attempt, 1, 'insufficient must not consume a rework attempt')
    assert.equal(fake.views.goalEdits.length, 0)

    // Normal continue retries the same rework attempt; a passing review completes.
    const resumed = await resumeBlockedRun(store)
    assert.equal(resumed.ok, true)
    assert.equal((await store.readState())?.reviewRework?.attempt, 1, 'retry keeps the rework state and attempt')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(done?.reviewRework, undefined)
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
  })

  test('an approved scope expansion survives the rest of the audit and the commit', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 落盘 | 文件存在 | src/a.ts',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'other/b.ts' }, enabled: true }],
    })).runId
    // The task needs a file its own scope does not cover: it must ask for it.
    await mkdir(join(cwd, 'other'), { recursive: true })
    await writeFile(join(cwd, 'other/b.ts'), 'ok')
    await mkdir(join(cwd, 'docs/guard', runId, 'requests'), { recursive: true })
    await writeFile(join(cwd, 'docs/guard', runId, 'requests', 'r1.json'), JSON.stringify({
      version: 1, id: 'r1', taskId: 'T1', requestedBy: 'main', reason: 'need b',
      addedPaths: ['other/b.ts'], evidenceIds: [], requiresHuman: false, status: 'pending', createdAt: 1,
    }), 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE', 'the approved scope must survive into the commit')
    assert.ok(state.tasks[0]?.scope.includes('other/b.ts'), 'the ledger keeps the approved scope')
    assert.ok(state.tasks[0]?.scopeApprovedCount === 1)
    const log = await run('git', ['show', '--stat', '--oneline', 'HEAD'], { cwd })
    assert.match(log.stdout, /other\/b\.ts/)
  })

  // 该行为已在 v2 删除：notes 骨架不再触发审计（没有「完成声明」这道入口）

  // 完成声明有效性门禁（模板 / 阻断小节 / 偏移量，docs/17 §23.1）已在 v2 删除：
  // 验收只看四项确定性检查，notes 不再触发也不阻塞任何审计。相关四条用例
  // （D2 / D2b / D3 / D4）与被测行为一起删除。

  test('a failing smoke command is retried on the next turn instead of being latched', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在',
      smokeCommand: { cmd: process.execPath, args: ['-e', 'process.exit(1)'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    await attached.handler()
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; probeId?: string })
    const smokeRuns = events.filter(event => event.type === 'probe.run' && event.probeId === 'smoke')
    assert.equal(smokeRuns.length, 2, 'the smoke gate runs again while it keeps failing')
  })

  test('a milestone review also runs for the final batch, before the goal is completed', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 文件存在',
      milestoneEvery: 1,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const fake = deps(cwd, runId, { reviewers: ['pass'], complete: () => { completed += 1 } })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /结论：pass/)
    assert.equal(completed, 1, 'the review runs before the goal is completed')
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'completed')
  })

  test('a failing final milestone goes to automatic rework instead of completing the goal', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 文件存在',
      enforcement: 'enforce',
      milestoneEvery: 1,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const fake = deps(cwd, runId, { reviewers: ['pass', 'fail', 'pass'], adjudicate: 'fail', complete: () => { completed += 1 } })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    assert.equal(completed, 0, 'a failed final review must not complete the goal')
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'active')
    assert.equal(state.reviewRework?.final, false, 'milestoneEvery=1 runs the periodic gate, not a separate closing review')
    assert.equal(state.reviewRework?.attempt, 1)
    assert.equal(state.goalBlocked, undefined)
  })

  test('a passing re-review of the closing gate completes without a duplicate final review', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 文件存在',
      // A partial final batch: milestoneEvery=3 means the closing review is the
      // ONLY gate, so a duplicate call would be a second round-final review.
      milestoneEvery: 3,
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['主路径不通'], defects: [{ kind: 'functional', detail: '点击后不跳转' }],
      }),
      complete: () => { completed += 1 },
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const reworking = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(reworking.status, 'active')
    assert.equal(reworking.reviewRework?.final, true)
    assert.equal(reworking.reviewRework?.attempt, 1)
    const callsAfterFail = fake.views.reviewerCalls

    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const done = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(done.status, 'completed')
    assert.equal(done.reviewRework, undefined)
    assert.equal(completed, 1)
    assert.equal(fake.views.reviewerCalls - callsAfterFail, 1,
      'the passing closing review is reused, not paid for twice')
  })

  test('the adjudicator keeps its reason and insufficient is never upgraded by a split', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const split = deps(cwd, runId, { reviewers: ['pass', 'fail', 'pass'], adjudicate: 'fail' })
    const attached = await attachRun(split, cwd, runId)
    await attached.handler()
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /- 理由：裁决理由/, 'the adjudicator reason is rendered, not dropped')

    const cwd2 = await repo()
    const runId2 = (await prepareGuardRun(cwd2, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      enforcement: 'enforce',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd2, 'a.ts'), 'a')
    const mixed = deps(cwd2, runId2, { reviewers: ['pass', 'pass', 'insufficient'], adjudicate: 'pass' })
    const attached2 = await attachSupervisor({ ...mixed, cwd: cwd2, runId: runId2 } as never)
    await noteProgress(cwd2, runId2)
    await attached2.handler()
    const events = (await readFile(join(cwd2, 'docs/guard', runId2, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string })
    const milestone = events.filter(event => event.type === 'review.milestone').at(-1)
    assert.equal(milestone?.verdict, 'insufficient', 'a missing-evidence reviewer cannot be outvoted')
  })

  test('a subagent commit outside the scope is still caught in enforce mode', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | src/**',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    // First turn: start the task (records baseCommit) and keep it open on a failing probe.
    await attached.handler()
    const started = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(typeof started.tasks[0]?.baseCommit, 'string', 'the task records its base commit')
    // A subagent writes outside the scope and commits it itself: the worktree is clean.
    await writeFile(join(cwd, 'straggler.ts'), 'out of scope')
    await run('git', ['add', 'straggler.ts'], { cwd })
    await run('git', ['commit', '-qm', 'subagent did this'], { cwd })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'ok')
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[0], 'the committed out-of-scope file still blocks the task')
  })

  test('a sibling that finished in an earlier turn is not blamed on this task', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      parallel: 2,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T2'])

    // Turn 1: nothing exists yet, so BOTH tasks start and share one base commit.
    await attached.handler()
    const started = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(started.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(started.tasks[1]?.status, 'IN_PROGRESS')
    assert.equal(started.tasks[0]?.baseCommit, started.tasks[1]?.baseCommit, 'one shared base commit')

    // Turn 2: only T1 becomes ready, so its commit lands INSIDE T2's range.
    await writeFile(join(cwd, 'a.ts'), 'a')
    await attached.handler()
    const afterSecond = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(afterSecond.tasks[0]?.status, 'DONE')
    assert.equal(afterSecond.tasks[1]?.status, 'IN_PROGRESS', 'T2 is still open')
    assert.match((await run('git', ['log', '-1', '--format=%s'], { cwd })).stdout, new RegExp(`guard\\(${runId}\\): T1 DONE`))

    // Turn 3: T2 finishes. T1's commit sits inside its range and must not count.
    await writeFile(join(cwd, 'b.ts'), 'b')
    await attached.handler()
    const afterThird = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(afterThird.tasks[1]?.status, 'DONE', 'the sibling commit is not an out-of-scope change')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'scope.violation'), 'no false violation is recorded')
  })

  test('a restart never moves baseCommit onto the undone DONE commit', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    const baseCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    // T1 already shipped 'bad' as a plugin commit, then was reopened to TODO by a
    // rollback: the ledger keeps the ORIGINAL base commit and HEAD still holds the
    // undone commit.
    await writeFile(join(cwd, 'a.ts'), 'bad')
    await run('git', ['add', 'a.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T1 DONE`], { cwd })
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [{ ...state.tasks[0]!, status: 'TODO', baseCommit }],
    }, null, 2), 'utf8')
    assert.notEqual(baseCommit, (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim())

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const restarted = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(restarted.tasks[0]?.baseCommit, baseCommit, 'the original base commit survives the restart')
  })

  test('an out-of-scope subagent commit is revertible and the retry then passes', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    const baseCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    // A subagent commits an out-of-scope file; the audit blocks in enforce mode.
    await writeFile(join(cwd, 'straggler.ts'), 'bad')
    await run('git', ['add', 'straggler.ts'], { cwd })
    await run('git', ['commit', '-qm', 'subagent did this'], { cwd })
    await writeFile(join(cwd, 'a.ts'), 'ok')
    await attached.handler()
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const blocked = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(blocked.tasks[0], 'an out-of-scope subagent commit is rejected')
    assert.equal(blocked.tasks[0]?.baseCommit, baseCommit, 'the base commit does not move on a rejection')

    // Roll back: the reckless commit is reverted and the base commit advances.
    // The run must be bound to the asking session first.
    const metaPath = join(cwd, 'docs/guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'session-owner' }), 'utf8')
    const outcome = await rollbackRun({ cwd, runId, sessionId: 'session-owner' })
    assert.equal(outcome.ok, true, outcome.ok ? 'OK' : outcome.reason)
    const reopened = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(reopened.tasks[0]?.status, 'TODO')
    assert.notEqual(reopened.tasks[0]?.baseCommit, baseCommit, 'the base commit follows the revert')

    // The rollback also removed the in-scope file it had created, so the retry
    // writes it again — and only that. It must reach DONE, not a scope block.
    await writeFile(join(cwd, 'a.ts'), 'ok again')
    await attached.handler()
    const retried = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(
      retried.tasks[0]?.status, 'DONE',
      `the reverted file is not blamed again: status=${retried.tasks[0]?.status} blocked=${JSON.stringify(retried.tasks[0]?.blocked)} attempts=${retried.tasks[0]?.attempts.length}`,
    )
  })

  // 该行为已在 v2 删除：进度评估器已删除；打转由 stall 保险丝 + STALL_LIMIT 处理

  test('enforce denies the real terminal tools and a symlinked escape', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | src/**',
      enforcement: 'enforce',
      scopes: { T1: ['src/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'ok')
    // The DSH terminal plugin registers these exact names.
    for (const tool of ['terminal_open', 'terminal_send', 'terminal_signal']) {
      const denial = attached.checkTool({ name: tool, arguments: {} })
      assert.match(String(denial), /不直接执行命令/, `${tool} must be denied in enforce mode`)
    }
    // A symlink inside the scope that points at the ledger must not be writable.
    const link = join(cwd, 'src/escape.json')
    await symlink(join(cwd, 'docs', 'guard', runId, 'tasks.json'), link).catch(() => undefined)
    const denied = attached.checkTool({ name: 'write', arguments: { file_path: 'src/escape.json' } })
    assert.ok(denied !== undefined, 'writing through the symlink is refused')
  })
})

describe('goal-supervisor test-only automatic scope in enforce mode (G2)', () => {
  /** A repo whose base commit already holds one unit-test file. */
  async function specRepo(): Promise<string> {
    const cwd = await repo()
    await mkdir(join(cwd, 'tests'), { recursive: true })
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// base\n')
    await run('git', ['add', '.'], { cwd })
    await run('git', ['commit', '-qm', 'base spec'], { cwd })
    return cwd
  }

  /** Enforce run: T1 owns only `src/a.ts`; T2 may be blocked on the same spec. */
  async function enforceRun(cwd: string, withBlockedSibling = false): Promise<string> {
    const tasks = withBlockedSibling ? 'T1 | 一 | 通过 | src/a.ts\nT2 | 二 | 通过 | tests/existing.spec.ts' : 'T1 | 一 | 通过 | src/a.ts'
    const result = await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks, enforcement: 'enforce',
      scopes: withBlockedSibling
        ? { T1: ['src/a.ts'], T2: ['tests/existing.spec.ts'] }
        : { T1: ['src/a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })
    if (withBlockedSibling) {
      const tasksPath = join(cwd, 'docs/guard', result.runId, 'tasks.json')
      const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
      await writeFile(tasksPath, JSON.stringify({
        ...state,
        tasks: state.tasks.map(task => task.id === 'T2'
          ? {
            ...task,
            status: 'BLOCKED',
            blocked: { reason: '探针失败', next: '回退', remainingCandidates: [], at: 1 },
          }
          : task),
      }, null, 2), 'utf8')
    }
    return result.runId
  }

  test('an existing tests/ spec adaptation is auto-approved, audited and committed', async () => {
    const cwd = await specRepo()
    const runId = await enforceRun(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok\n')
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// adapted one line\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    const t1 = state.tasks[0]
    assert.equal(t1?.status, 'DONE', JSON.stringify(t1?.blocked))
    assert.equal(t1?.autoScopeApprovedCount, 1)
    assert.deepEqual(t1?.scope, ['src/a.ts', 'tests/existing.spec.ts'])
    // The audit file is the human-auditable half of the decision.
    const audit = JSON.parse(await readFile(
      join(cwd, 'docs/guard', runId, 'requests', 'scope-auto-T1-1.json'), 'utf8',
    )) as { status: string; decidedBy: string; addedPaths: string[] }
    assert.equal(audit.status, 'approved')
    assert.equal(audit.decidedBy, 'auto')
    assert.deepEqual(audit.addedPaths, ['tests/existing.spec.ts'])
    // The append-only ledger carries the matching event.
    const log = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
    assert.match(log, /"type":"scope\.auto_approved"/)
    // Both the product file and the adapted test are in the checkpoint commit.
    const show = await run('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd })
    assert.match(show.stdout, /src\/a\.ts/)
    assert.match(show.stdout, /tests\/existing\.spec\.ts/)
  })

  test('one src/ path still hard-blocks the whole set', async () => {
    const cwd = await specRepo()
    const runId = await enforceRun(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok\n')
    await writeFile(join(cwd, 'src', 'b.ts'), 'out of scope\n')
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// adapted\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[0], 'one out-of-scope src file rejects the whole adaptation set')
    const log = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
    assert.match(log, /"type":"scope\.violation".*src\/b\.ts/)
    assert.ok(!existsSync(join(cwd, 'docs/guard', runId, 'requests', 'scope-auto-T1-1.json')))
  })

  test('a NEW test file is a deliverable, not an adaptation, and stays blocked', async () => {
    const cwd = await specRepo()
    const runId = await enforceRun(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok\n')
    await writeFile(join(cwd, 'tests', 'brand-new.spec.ts'), '// new\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[0], 'a brand-new test file is never auto-approved')
    const log = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
    assert.match(log, /"type":"scope\.violation".*brand-new\.spec\.ts/)
  })

  test('a test file owned by another unfinished task stays blocked', async () => {
    const cwd = await specRepo()
    const runId = await enforceRun(cwd, true)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok\n')
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// adapted\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[0], 'a test file owned by another task cannot be auto-approved')
    const log = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
    assert.match(log, /"type":"scope\.violation"/)
    assert.ok(!existsSync(join(cwd, 'docs/guard', runId, 'requests', 'scope-auto-T1-1.json')))
  })
})

// Round-8 regression: two consecutive `DONE` rollbacks used to leave the second
// task's restored-to-checkpoint file dirty in the shared worktree, and the first
// task's retry then saw it as its own out-of-scope change (enforce => BLOCKED).
// Round-9 fixes: finishing a task must stage only what is dirty NOW, and the
// mirror's slow CLI call must not erase a concurrent `run.json` update.
describe('goal-supervisor finish and meta races', () => {
  test('a task whose deletion a subagent already committed can still finish', async () => {
    const cwd = await repo()
    // The task's scope names a tracked file it is going to delete.
    await writeFile(join(cwd, 'a.ts'), 'to be removed')
    await run('git', ['add', 'a.ts'], { cwd })
    await run('git', ['commit', '-qm', 'add a.ts'], { cwd })
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 删掉 a.ts | 通过 | a.ts',
      scopes: { T1: ['a.ts'] },
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    // The task is already in flight, measured from the commit before the work.
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [{ ...state.tasks[0]!, status: 'IN_PROGRESS', baseCommit: base }],
      activeTaskIds: ['T1'],
    }, null, 2), 'utf8')
    // A subagent removes the file and commits the removal itself: nothing named
    // by `a.ts` remains in the worktree OR the index.
    await run('git', ['rm', '-q', 'a.ts'], { cwd })
    await run('git', ['commit', '-qm', 'subagent removes a.ts'], { cwd })

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(after.tasks[0]?.status, 'DONE', JSON.stringify(after.tasks[0]?.blocked))
    assert.ok(after.tasks[0]?.checkpointRef !== undefined, 'the checkpoint tag was written')
    const tags = await run('git', ['tag', '--list', `guard/${runId}/T1`], { cwd })
    assert.equal(tags.stdout.trim(), `guard/${runId}/T1`)
  })

  test('a mirror sync does not erase the first-message marker written while the CLI ran', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    // A fake `gh` that blocks long enough for the marker write to interleave.
    const bin = join(cwd, 'bin')
    await mkdir(bin, { recursive: true })
    const marker = join(bin, 'started')
    const gh = join(bin, 'gh')
    await writeFile(gh, `#!/bin/sh\ncase "$1 $2" in\n  "issue create") touch "${marker}"; sleep 0.3; echo https://github.com/acme/repo/issues/7 ;;\n  *) exit 0 ;;\nesac\n`)
    await chmod(gh, 0o755)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const auditing = auditTurn({
      ...deps(cwd, runId, {}),
      cwd,
      runId,
      store,
      mirror: { mode: 'auto', provider: 'github', host: 'github.com', command: gh },
    })
    for (let tick = 0; tick < 300 && !existsSync(marker); tick += 1) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }
    assert.ok(existsSync(marker), 'the mirror CLI is mid-call')
    await markFirstMessageDelivered(cwd, runId)
    await auditing
    const meta = JSON.parse(await readFile(join(cwd, 'docs', 'guard', runId, 'run.json'), 'utf8')) as {
      setup: { firstMessage: boolean }
      mirror: { provider?: string, host?: string, issueNumber?: number }
    }
    assert.equal(meta.setup.firstMessage, true, 'the marker survives the mirror write')
    assert.equal(meta.mirror.issueNumber, 7)
    assert.equal(meta.mirror.provider, 'github')
    assert.equal(meta.mirror.host, 'github.com')
  })

  test('a slow mirror CLI cannot stamp the run with a pre-call timestamp', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const bin = join(cwd, 'bin')
    await mkdir(bin, { recursive: true })
    const marker = join(bin, 'commented')
    // `issue create` answers immediately; the status comment blocks for a moment
    // and then fails, so the failure branch is the one that writes the timestamps.
    const gh = join(bin, 'gh')
    await writeFile(gh, `#!/bin/sh\ncase "$1 $2" in\n  "issue create") echo https://github.com/acme/repo/issues/7 ;;\n  *) touch "${marker}"; sleep 0.4; echo "rate limited" >&2; exit 1 ;;\nesac\n`)
    await chmod(gh, 0o755)
    const store = new GuardStore(join(cwd, 'docs', 'guard', runId))
    const auditing = auditTurn({
      ...deps(cwd, runId, {}),
      cwd,
      runId,
      store,
      mirror: { mode: 'auto', provider: 'github', host: 'github.com', command: gh },
    })
    for (let tick = 0; tick < 400 && !existsSync(marker); tick += 1) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }
    assert.ok(existsSync(marker), 'the mirror CLI is mid-call')
    // Another writer serializes a `run.json` update while the CLI is running. Its
    // timestamp is later than the pre-call instant the audit captured, so writing
    // that instant back afterwards moves `updatedAt` BACKWARDS in time.
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const during = Date.now()
    const live = JSON.parse(await readFile(metaPath, 'utf8')) as { updatedAt: number }
    await writeFile(metaPath, JSON.stringify({ ...live, updatedAt: during }, null, 2), 'utf8')
    await auditing
    const after = JSON.parse(await readFile(metaPath, 'utf8')) as { updatedAt: number; mirror: { lastError?: string } }
    assert.match(after.mirror.lastError ?? '', /rate limited/)
    assert.ok(after.updatedAt >= during, `updatedAt moved backwards: ${after.updatedAt} < ${during}`)
  })
})

describe('goal-supervisor cross-task rollback residue', () => {
  /** C0 -> T1 DONE (a.ts) -> T2 DONE (b.ts), then both rolled back newest-first. */
  async function twoDoneTasksRolledBack(): Promise<{ cwd: string; runId: string; tasksPath: string; c0: string }> {
    const cwd = await repo()
    // `a.ts` has to exist at the base commit: the probe needs it present after
    // T1's scope is restored to that commit.
    await writeFile(join(cwd, 'a.ts'), 'base')
    await run('git', ['add', 'a.ts'], { cwd })
    await run('git', ['commit', '-qm', 'base with a.ts'], { cwd })
    const c0 = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    // T1 DONE: its own commit plus checkpoint tag.
    await writeFile(join(cwd, 'a.ts'), 'T1 work')
    await run('git', ['add', 'a.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T1 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T1`, '-m', 'T1'], { cwd })
    const c1 = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    // T2 DONE: the next commit, measured from T1's checkpoint.
    await writeFile(join(cwd, 'b.ts'), 'T2 work')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T2 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T2`, '-m', 'T2'], { cwd })

    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'DONE', checkpointRef: `guard/${runId}/T1`, baseCommit: c0 },
        { ...state.tasks[1]!, status: 'DONE', checkpointRef: `guard/${runId}/T2`, baseCommit: c1 },
      ],
      activeTaskIds: [],
    }, null, 2), 'utf8')
    const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 'session-supervisor' }), 'utf8')

    const first = await rollbackRun({ cwd, runId, sessionId: 'session-supervisor' })
    assert.equal(first.ok, true, first.ok ? '' : first.reason)
    if (!first.ok) return { cwd, runId, tasksPath, c0 }
    assert.equal(first.report.taskId, 'T2')
    await assert.rejects(() => readFile(join(cwd, 'b.ts'), 'utf8'), 'b.ts is removed from the worktree')

    const second = await rollbackRun({ cwd, runId, sessionId: 'session-supervisor' })
    assert.equal(second.ok, true, second.ok ? '' : second.reason)
    if (!second.ok) return { cwd, runId, tasksPath, c0 }
    assert.equal(second.report.taskId, 'T1')
    assert.equal(await readFile(join(cwd, 'a.ts'), 'utf8'), 'base', 'T1 scope goes back to its base commit')
    return { cwd, runId, tasksPath, c0 }
  }

  test('a rolled-back DONE task is not blamed on the task retried after it', async () => {
    const { cwd, runId, tasksPath } = await twoDoneTasksRolledBack()
    // T1's retry: HEAD still contains b.ts, so the worktree diff over C0 names it.
    // It is T2's rollback residue, not T1's change.
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(
      after.tasks[0]?.status, 'DONE',
      `T1 must not be re-blocked by T2's residue: ${JSON.stringify(after.tasks[0]?.blocked)}`,
    )
  })

  test('a residue no longer excuses an out-of-scope deletion after a sibling rewrote the file', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'd.ts'), 'd')
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts\nT3 | 三 | 通过 | b.ts\nT4 | 四 | 通过 | d.ts',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['b.ts'], T4: ['d.ts'] },
      probes: [{ id: 'P4', taskId: 'T4', weight: 'light', spec: { kind: 'file_exists', path: 'd.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    // T2 ships b.ts, then the human rolls it back: b.ts is removed and recorded
    // as this task's residue.
    await writeFile(join(cwd, 'b.ts'), 'T2 work')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T2 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T2`, '-m', 'T2'], { cwd })
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'TODO', baseCommit: base },
        { ...state.tasks[1]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T2` },
        { ...state.tasks[2]!, status: 'TODO', baseCommit: base },
        { ...state.tasks[3]!, status: 'TODO', baseCommit: base },
      ],
      activeTaskIds: [],
      doneOrder: ['T2'],
    }, null, 2), 'utf8')
    const first = await rollbackRun({ cwd, runId, sessionId: 'session-owner' })
    assert.equal(first.ok, true, first.ok ? '' : first.reason)
    const roled = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    const residue = roled.tasks[1]?.rollbackResidue
    assert.equal(residue?.['b.ts']?.worktreeHash, 'deleted', 'the rollback recorded the deletion')
    assert.equal(typeof residue?.['b.ts']?.headBlob, 'string', 'and the HEAD blob it was deleted from')

    // T3 legitimately recreates and commits the same path (a sibling's own DONE),
    // then T4 deletes it even though its scope never allowed b.ts.
    await writeFile(join(cwd, 'b.ts'), 'T3 work')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T3 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T3`, '-m', 'T3'], { cwd })
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const staged = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...staged,
      tasks: [
        { ...staged.tasks[0]!, status: 'TODO', baseCommit: base },
        { ...staged.tasks[1]!, status: 'BLOCKED', baseCommit: base, blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() } },
        { ...staged.tasks[2]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T3` },
        { ...staged.tasks[3]!, status: 'IN_PROGRESS', baseCommit: head },
      ],
      activeTaskIds: ['T4'],
      doneOrder: ['T2', 'T3'],
    }, null, 2), 'utf8')
    // The out-of-scope deletion leaves the worktree matching the old residue hash.
    await rm(join(cwd, 'b.ts'), { force: true })

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(after.tasks[3], 'the deletion is blamed on T4, not excused by T2')
  })

  test('a DONE commit clears the same path from another task residue', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts\nT3 | 三 | 通过 | b.ts',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['b.ts'] },
      probes: [{ id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'TODO', baseCommit: head },
        {
          ...state.tasks[1]!, status: 'BLOCKED', baseCommit: head,
          rollbackResidue: { 'b.ts': { headBlob: 'absent', worktreeHash: 'deleted' } },
          blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() },
        },
        { ...state.tasks[2]!, status: 'IN_PROGRESS', baseCommit: head },
      ],
      activeTaskIds: ['T3'],
      doneOrder: [],
    }, null, 2), 'utf8')
    await writeFile(join(cwd, 'b.ts'), 'T3 ships it')

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(after.tasks[2]?.status, 'DONE')
    assert.equal(after.tasks[1]?.rollbackResidue, undefined, 'the commit took ownership of the path')
  })

  test('the residue exemption stops as soon as the path content changes', async () => {
    const { cwd, runId, tasksPath } = await twoDoneTasksRolledBack()
    // A subagent recreates b.ts with different content and commits it. The
    // recorded residue hash ('deleted') no longer matches, so this is a real
    // out-of-scope change again and enforce must still catch it.
    await writeFile(join(cwd, 'b.ts'), 'sneaky new work')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', 'subagent recreates b.ts'], { cwd })
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(after.tasks[0], 'a scope violation is rejected, not accepted')
  })
})

// Round-10 P1-3: a subagent can commit its own work, so the finishing task's
// paths are not dirty and the old cleanup — which only looked at `staged` —
// cleared nothing. A stale residue then excused a later out-of-scope deletion.
describe('goal-supervisor self-committed residue', () => {
  test('a self-committed path clears a sibling residue even when nothing is dirty', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts\nT3 | 三 | 通过 | b.ts\nT4 | 四 | 通过 | d.ts',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['b.ts'], T4: ['d.ts'] },
      probes: [{ id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    // `b.ts` ships once, then a rollback removes it from the worktree and records
    // the residue (HEAD blob + `deleted`).
    await writeFile(join(cwd, 'b.ts'), 'same blob')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', 'ships b.ts'], { cwd })
    const blob = (await run('git', ['rev-parse', 'HEAD:b.ts'], { cwd })).stdout.trim()
    await rm(join(cwd, 'b.ts'))
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'TODO', baseCommit: base },
        {
          ...state.tasks[1]!, status: 'BLOCKED', baseCommit: base,
          rollbackResidue: { 'b.ts': { headBlob: blob, worktreeHash: 'deleted' } },
          blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() },
        },
        // T3 is measured from the run's own base: its `changed` set still names
        // b.ts (T2's ship commit is inside base..HEAD), even though the file is
        // byte-identical in HEAD right now.
        { ...state.tasks[2]!, status: 'IN_PROGRESS', baseCommit: base },
        { ...state.tasks[3]!, status: 'TODO', baseCommit: head },
      ],
      activeTaskIds: ['T3'],
      doneOrder: [],
    }, null, 2), 'utf8')
    // T3's subagent recreates the file with the SAME content: for git that is a
    // no-op (HEAD's blob is unchanged and the worktree is clean), which is exactly
    // why `staged` is empty here while the path is still the task's own.
    await writeFile(join(cwd, 'b.ts'), 'same blob')

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const afterT3 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(afterT3.tasks[2]?.status, 'DONE', JSON.stringify(afterT3.tasks[2]?.blocked))
    assert.equal(afterT3.tasks[1]?.rollbackResidue, undefined, 'the self-commit took ownership of the path')

    // A later task may not delete the path it never declared.
    const tail = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const current = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...current,
      tasks: current.tasks.map((task, index) => index === 3
        ? { ...task, status: 'IN_PROGRESS', baseCommit: tail }
        : task),
      activeTaskIds: ['T4'],
    }, null, 2), 'utf8')
    await rm(join(cwd, 'b.ts'), { force: true })
    const next = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await next.handler()
    const afterT4 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(afterT4.tasks[3], 'the stale residue must not excuse the deletion')
  })
})

// Round-7 fix: the milestone batch must be sliced by completion order, not by
// the task table (parallel batches finish out of order).
describe('goal-supervisor milestone batch order', () => {
  test('the review sees completion order, not table order', async () => {
    const cwd = await repo()
    // Four tasks with `milestoneEvery: 2`: the second review fires at four DONE
    // and must look at the LAST two completed, in the order they landed.
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在\nT3 | 三 | 文件存在\nT4 | 四 | 文件存在',
      milestoneEvery: 2,
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'], T4: ['d.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
        { id: 'P4', taskId: 'T4', weight: 'light', spec: { kind: 'file_exists', path: 'd.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'd.ts'), 'd')
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T1` },
        { ...state.tasks[1]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T2` },
        { ...state.tasks[2]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T3` },
        { ...state.tasks[3]!, status: 'IN_PROGRESS', baseCommit: base },
      ],
      activeTaskIds: ['T4'],
      // Completion order was T3, T2, T1; the table lists them T1, T2, T3.
      doneOrder: ['T3', 'T2', 'T1'],
    }, null, 2), 'utf8')

    const attached = await attachRun(deps(cwd, runId, { reviewers: ['pass'] }), cwd, runId)
    await attached.handler()
    const report = await readFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-2.md'), 'utf8')
    assert.match(report, /- 本批任务：T1、T4/, report)
  })
})

// Round-11 P1-2: a DONE retry can ship a path BACK to the very blob HEAD already
// holds (a rollback deleted it, the retry restores the same content). For git the
// worktree is clean and `baseCommit === HEAD`, so `changed` is EMPTY; the old
// cleanup only ran for `changed.length > 0` and the stale residue survived. A
// later task could then delete that path and match both halves of the record —
// `headBlob` unchanged and `worktreeHash: 'deleted'` again — so `enforce` excused
// a genuine out-of-scope deletion.
describe('goal-supervisor stale residue on a clean retry', () => {
  test('a DONE retry that restores the same blob still clears the residue', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts\nT3 | 三 | 通过 | b.ts\nT4 | 四 | 通过 | d.ts',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['b.ts'], T4: ['d.ts'] },
      probes: [{ id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    // T2 shipped b.ts, then a rollback removed it from the worktree and recorded
    // the residue while HEAD still held the blob (the opened task is not reverted).
    await writeFile(join(cwd, 'b.ts'), 'same blob')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T2 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T2`, '-m', 'T2'], { cwd })
    const blob = (await run('git', ['rev-parse', 'HEAD:b.ts'], { cwd })).stdout.trim()
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await rm(join(cwd, 'b.ts'))
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'TODO', baseCommit: head },
        {
          ...state.tasks[1]!, status: 'BLOCKED', baseCommit: head,
          rollbackResidue: { 'b.ts': { headBlob: blob, worktreeHash: 'deleted' } },
          blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() },
        },
        // T3 starts naturally HERE, so its baseCommit is the rollback-era HEAD.
        { ...state.tasks[2]!, status: 'IN_PROGRESS', baseCommit: head },
        { ...state.tasks[3]!, status: 'TODO', baseCommit: head },
      ],
      activeTaskIds: ['T3'],
      doneOrder: [],
    }, null, 2), 'utf8')
    // T3 restores the exact blob HEAD holds: no worktree change, nothing to commit.
    await writeFile(join(cwd, 'b.ts'), 'same blob')

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const afterT3 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(afterT3.tasks[2]?.status, 'DONE', JSON.stringify(afterT3.tasks[2]?.blocked))
    assert.equal(afterT3.tasks[1]?.rollbackResidue, undefined, 'the DONE retry took the path back even though nothing was dirty')

    // T4 may not delete a path its scope never declared. The stale record used to
    // match again here (same HEAD blob, `deleted`), excusing the deletion.
    const tail = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const current = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...current,
      tasks: current.tasks.map((task, index) => index === 3
        ? { ...task, status: 'IN_PROGRESS', baseCommit: tail }
        : task),
      activeTaskIds: ['T4'],
    }, null, 2), 'utf8')
    await rm(join(cwd, 'b.ts'), { force: true })
    const next = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await next.handler()
    const afterT4 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(afterT4.tasks[3], 'the out-of-scope deletion is caught')
  })
})

// Round-11 P2-2: `doneOrder` may repeat an id (a ledger written by a version that
// did not remove it on reopen). The milestone batch mapped the array verbatim, so
// a duplicated recent id filled the batch twice while an older completed task was
// never reviewed. The rollback path already ranked by the LAST occurrence.
describe('goal-supervisor milestone duplicate doneOrder', () => {
  test('a duplicated doneOrder id is reviewed once and does not crowd out a finished task', async () => {
    const cwd = await repo()
    // Three completed tasks with `milestoneEvery: 3` fire the first review; T3 is
    // the one finishing in this turn and is appended to `doneOrder`.
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在\nT3 | 三 | 文件存在\nT4 | 四 | 文件存在',
      milestoneEvery: 3,
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'], T4: ['d.ts'] },
      probes: [{ id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'c.ts'), 'c')
    const base = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T1` },
        { ...state.tasks[1]!, status: 'DONE', baseCommit: base, checkpointRef: `guard/${runId}/T2` },
        { ...state.tasks[2]!, status: 'IN_PROGRESS', baseCommit: base },
        { ...state.tasks[3]!, status: 'TODO', baseCommit: base },
      ],
      activeTaskIds: ['T3'],
      // T2 appears twice: mapping this verbatim gave the batch [T2, T2, T3] and
      // reviewed T2 twice while T1 was never looked at.
      doneOrder: ['T1', 'T2', 'T2'],
    }, null, 2), 'utf8')

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const report = await readFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-1.md'), 'utf8')
    assert.match(report, /- 本批任务：T1、T2、T3/, report)
  })
})

// Round-12 P1-3: `settleResidue` only checked stale records that fell inside the
// FINISHING task's scope. A sibling residue restored to HEAD while an unrelated
// task completed therefore survived, and a later out-of-scope deletion matched
// it again — `enforce` excused the deletion. Staleness is objective: if the
// recorded worktree hash or HEAD blob no longer matches, no task can use it.
describe('goal-supervisor residue outside the finishing scope', () => {
  test('a restored residue is settled even when the finishing task does not own it', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过 | a.ts\nT2 | 二 | 通过 | b.ts\nT3 | 三 | 通过 | c.ts\nT4 | 四 | 通过 | d.ts',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'], T4: ['d.ts'] },
      probes: [{ id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    // T2 shipped b.ts, then a rollback removed it: the residue remembers the HEAD
    // blob it was deleted from plus the worktree hash `deleted`.
    await writeFile(join(cwd, 'b.ts'), 'same blob')
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', `guard(${runId}): T2 DONE`], { cwd })
    await run('git', ['tag', '-a', `guard/${runId}/T2`, '-m', 'T2'], { cwd })
    const blob = (await run('git', ['rev-parse', 'HEAD:b.ts'], { cwd })).stdout.trim()
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await rm(join(cwd, 'b.ts'))
    // `git checkout HEAD -- b.ts` (or a warn-only restore) put the file back with
    // the very content HEAD holds: the recorded `deleted` hash is now stale for
    // every task, including one whose scope never mentions b.ts.
    await writeFile(join(cwd, 'b.ts'), 'same blob')
    await writeFile(join(cwd, 'c.ts'), 'c')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        { ...state.tasks[0]!, status: 'TODO', baseCommit: head },
        {
          ...state.tasks[1]!, status: 'BLOCKED', baseCommit: head,
          rollbackResidue: { 'b.ts': { headBlob: blob, worktreeHash: 'deleted' } },
          blocked: { reason: 'x', next: 'y', remainingCandidates: [], at: Date.now() },
        },
        // T3 owns only c.ts.
        { ...state.tasks[2]!, status: 'IN_PROGRESS', baseCommit: head },
        { ...state.tasks[3]!, status: 'TODO', baseCommit: head },
      ],
      activeTaskIds: ['T3'],
      doneOrder: [],
    }, null, 2), 'utf8')

    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const afterT3 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(afterT3.tasks[2]?.status, 'DONE', JSON.stringify(afterT3.tasks[2]?.blocked))
    assert.equal(
      afterT3.tasks[1]?.rollbackResidue, undefined,
      'a residue restored to HEAD is objectively stale even outside the finishing task scope',
    )

    // T4 may not delete a path its scope never declared. The stale record used to
    // match again here (same HEAD blob, `deleted`), excusing the deletion.
    const tail = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const current = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...current,
      tasks: current.tasks.map((task, index) => index === 3
        ? { ...task, status: 'IN_PROGRESS', baseCommit: tail }
        : task),
      activeTaskIds: ['T4'],
    }, null, 2), 'utf8')
    await rm(join(cwd, 'b.ts'), { force: true })
    const next = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await next.handler()
    const afterT4 = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(afterT4.tasks[3], 'the stale residue must not excuse the deletion')
  })

  test('preparing the next task file early is not blamed on the running task', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | src/a.ts\nT2 | 二 | 文件存在 | src/b.ts',
      // sequential: T2 is not in this turn's batch, so it is not a "sibling" —
      // but its scope is still a declared claim on src/b.ts.
      parallel: 1,
      enforcement: 'enforce',
      scopes: { T1: ['src/a.ts'], T2: ['src/b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'a')
    // The agent also prepares T2's file in the same turn.
    await writeFile(join(cwd, 'src/b.ts'), 'b')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE', 'a later task\'s declared file is not this task\'s violation')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'scope.violation'))
  })

  test('modifying a FINISHED task file is still a violation', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | src/a.ts\nT2 | 二 | 文件存在 | src/b.ts',
      parallel: 1,
      enforcement: 'enforce',
      scopes: { T1: ['src/a.ts'], T2: ['src/b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'src/b.ts' }, enabled: true },
      ],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'a')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T2'])
    await attached.handler()
    // T2 now runs and stomps on T1's finished file.
    await writeFile(join(cwd, 'src/b.ts'), 'b')
    await writeFile(join(cwd, 'src/a.ts'), 'tampered')
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[1], 'a DONE task\'s file is not a free pass')
  })

  test('a task a rollback reopened owns its files again even without a base commit', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts\nT2 | 二 | 文件存在 | b.ts',
      parallel: 1,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    const tasksPath = join(cwd, 'docs', 'guard', runId, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    // A ledger a rollback edited: T2 is back to TODO, and this workspace has no
    // commit to advance it to, so it has no baseCommit. It still owns b.ts.
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        state.tasks[0],
        { ...state.tasks[1]!, status: 'TODO', reopenedAt: Date.now(), scope: ['b.ts'] },
      ],
      activeTaskIds: [],
    }, null, 2), 'utf8')
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'stomped by the retry')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assertScopeRejected(after.tasks[0], 'a reopened task is not an excuse')
  })

  test('a committed write to a future task scope is NOT excused in enforce mode', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | src/a.ts\nT2 | 二 | 文件存在 | src/b.ts',
      parallel: 1,
      enforcement: 'enforce',
      scopes: { T1: ['src/a.ts'], T2: ['src/b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    // Turn 1: start T1 and record its baseCommit while probe fails.
    await attached.handler()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'a')
    // A subagent commits T2's file while T1 is running: letting T1 tag above it
    // would move T2's baseCommit past src/b.ts and break T2's audit/rollback.
    await writeFile(join(cwd, 'src/b.ts'), 'committed early')
    await run('git', ['add', 'src/b.ts'], { cwd })
    await run('git', ['commit', '-qm', 'subagent committed T2 file'], { cwd })
    await attached.handler()

    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(state.tasks[0], 'a committed future-task file must block T1')
  })
})

describe('goal-supervisor deterministic acceptance and evidence', () => {
  // 该行为已在 v2 删除：任务级评估器已删除，evaluator outage / evalUnavailableStreak 概念不再存在

  // 该行为已在 v2 删除：任务级评估器已删除；该文案只属于里程碑/收口座席

  test('a hand-edited goal card is rejected before any probe is trusted', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const stored = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    // The frozen card is the goal/acceptance/discipline text plus the raw task
    // table it was hashed from; editing the goal by hand must be detected.
    await writeFile(tasksPath, JSON.stringify({ ...stored, goal: '被篡改的目标' }, null, 2), 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE', 'a tampered card never passes acceptance')
    assert.equal(state.tasks[0]?.lastAcceptance?.passed, false)
    const last = state.tasks[0]?.lastAcceptance
    assert.match(last?.reason ?? '', /冻结目标卡哈希已变/)
    // 运行级失败：卡被改动不是「还差哪一项」，64 位哈希不许再进 missing（review-2 新发现 4）。
    assert.deepEqual(last?.missing, [], '冻结卡不是「还差这一项」，导航不许叫它去补哈希')
    assert.doesNotMatch(last?.reason ?? '', new RegExp(stored.goalHash), '理由里也不许出现那串哈希')
    assert.match(last?.reason ?? '', /冻结卡被改动，这条任务按卡无法通过验收/)
    assert.match(last?.reason ?? '', /把卡改回冻结时的内容后重新发车/)
    // 没有代码真的停机：处在一轮轮审计里，写成「已停」就是没有兜底的承诺（review-3 T1）。
    assert.doesNotMatch(last?.reason ?? '', /已停/, '文案不许承诺停机')
    assert.equal(last?.humanOnly, true, '「只能由发车人处理」这一事实要落盘：导航据此把下一步说给发车人')
    // It is a deterministic verdict, not a retryable outage: one audit is enough
    // and no failure counter is invented.
    assert.equal(state.tasks[0]?.attempts.length, 1)
  })

  // 该行为已在 v2 删除：进度评估已删除；同一工作区的收敛由 stall 保险丝负责

  // 该行为已在 v2 删除：任务级评估器已删除；探针结果只写进 ledger 与证据文件

  test('a workspace with over 200 pre-existing dirty files does not trigger false enforce violations or bloat task rows', async () => {
    const cwd = await repo()
    await mkdir(join(cwd, '.next-cache'), { recursive: true })
    await Promise.all(Array.from({ length: 220 }, (_, i) =>
      writeFile(join(cwd, '.next-cache', `chunk-${String(i).padStart(3, '0')}.js`), `chunk-${i}`)))
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | src/a.ts\nT2 | 二 | 文件存在 | src/b.ts',
      enforcement: 'enforce',
      scopes: { T1: ['src/a.ts'], T2: ['src/b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    const before = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(Object.keys(before.baselineDirty ?? {}).length, 220, 'run-level baseline holds every dirty path')
    assert.equal(Object.keys(before.tasks[0]?.baselineDirty ?? {}).length, 0, 'large baseline is not duplicated onto every task')

    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'export const a = 1\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const after = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.tasks[0]?.status, 'DONE', `pre-existing cache must not block T1: ${JSON.stringify(after.tasks[0]?.blocked)}`)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'scope.violation'))

    // Negative case: when T2 really writes outside scope, the task still blocks,
    // but blocking captures NO patch any more (U03): the working tree is not
    // touched by a block, so a patch only duplicated a dirty file that is still
    // on disk — and 220 baseline cache files must certainly never be swept into
    // one. The blocked row and its reason remain the observable record.
    await writeFile(join(cwd, 'src/b.ts'), 'export const b = 2\n')
    await writeFile(join(cwd, 'rogue.ts'), 'outside scope\n')
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T2'])
    await attached.handler()
    const afterT2 = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assertScopeRejected(afterT2.tasks[1], 'a real out-of-scope write is rejected for T2')
    assert.equal(afterT2.tasks[1]?.evidence.some(item => item.kind === 'patch'), false, 'blocking captures no patch')
    const evidenceFiles = await readdir(join(cwd, 'docs/guard', runId, 'tasks', 'T2', 'evidence'))
    assert.deepEqual(evidenceFiles.filter(name => name.endsWith('.patch')), [], 'no blocked patch file is written')
    assert.equal(existsSync(join(cwd, 'rogue.ts')), true, 'a block never removes the work it reports')
  })

  // 该行为已在 v2 删除：任务级评估器的证据摘要已删除；scopeFingerprint 仍服务于 stall 保险丝

  test('a turn audits exactly one task: the next row stays TODO until the next turn', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts\nT2 | 二 | 文件存在 | b.ts\nT3 | 三 | 文件存在 | c.ts',
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a\n')
    await writeFile(join(cwd, 'b.ts'), 'b\n')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    const read = async (): Promise<GuardState> =>
      JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState

    // v2 audits one task per turn (parallel > 1 is the only way to audit more),
    // and it needs no completion claim: the probes decide.
    await attached.handler()
    let state = await read()
    assert.equal(state.tasks[0]?.status, 'DONE')
    assert.equal(state.tasks[1]?.status, 'TODO', 'the next task is not audited in the same turn')
    assert.equal(state.tasks[2]?.status, 'TODO')

    await attached.handler()
    state = await read()
    assert.equal(state.tasks[1]?.status, 'DONE')
    assert.equal(state.tasks[2]?.status, 'TODO', 'T3 still waits for its own turn')
  })

  test('ignoredScopeExcerpt prioritizes the newest gitignored text artifacts over older alphabetically earlier files', async () => {
    const { utimes } = await import('node:fs/promises')
    const { ignoredScopeExcerpt, ignoredScopeSnapshot } = await import('../../src/host/goal-supervisor/git')
    const cwd = await repo()
    await writeFile(join(cwd, '.gitignore'), 'tmp/\n', 'utf8')
    await run('git', ['add', '.gitignore'], { cwd })
    await run('git', ['commit', '-m', 'ignore tmp'], { cwd })

    await mkdir(join(cwd, 'tmp/work/00-old'), { recursive: true })
    await mkdir(join(cwd, 'tmp/work/zz-docs'), { recursive: true })
    const oldTime = new Date('2026-01-01T00:00:00Z')
    for (let i = 0; i < 32; i += 1) {
      const name = join(cwd, 'tmp/work/00-old', `artifact-${String(i).padStart(2, '0')}.md`)
      await writeFile(name, `old filler ${i} `.repeat(30), 'utf8')
      await utimes(name, oldTime, oldTime)
    }
    const freshPath = join(cwd, 'tmp/work/zz-docs/fresh-report.md')
    await writeFile(freshPath, '# Fresh Report\nANCHOR_MAPPING_VERIFIED: 0x10148a914 -> 0x101487bb4\n', 'utf8')
    const freshTime = new Date('2026-11-26T20:00:00Z')
    await utimes(freshPath, freshTime, freshTime)

    // Even a brand-new binary file must be skipped without blocking the newest text artifact.
    const binPath = join(cwd, 'tmp/work/zz-docs/newest.bin')
    await writeFile(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]))
    const newestTime = new Date('2026-11-26T20:05:00Z')
    await utimes(binPath, newestTime, newestTime)

    const snapshot = await ignoredScopeSnapshot(cwd, ['tmp/work'], 'docs/guard/r1')
    // Snapshot itself stays alphabetically sorted so scopeFingerprint remains deterministic.
    assert.deepEqual(
      snapshot.map(item => item.path),
      [...snapshot.map(item => item.path)].sort((a, b) => a.localeCompare(b)),
    )
    assert.ok(snapshot.every(item => typeof item.mtimeMs === 'number' && Number.isFinite(item.mtimeMs)))

    const excerpt = await ignoredScopeExcerpt(cwd, snapshot, 2500)
    assert.ok(excerpt.includes('tmp/work/zz-docs/fresh-report.md'), `newest artifact must appear in excerpt: ${excerpt}`)
    assert.ok(excerpt.includes('ANCHOR_MAPPING_VERIFIED'), `newest artifact body must not be squeezed out: ${excerpt}`)
    assert.ok(!excerpt.includes('\u0000'), 'binary files must never leak NUL bytes')

    // Fallback: entries without mtimeMs still produce deterministic path-ordered output.
    const synthetic = [
      { path: 'tmp/work/zz-docs/fresh-report.md', size: 64, fingerprint: 'a' },
      { path: 'tmp/work/00-old/artifact-00.md', size: 64, fingerprint: 'b' },
    ]
    const fallback = await ignoredScopeExcerpt(cwd, synthetic, 2500)
    assert.ok(
      fallback.indexOf('00-old/artifact-00.md') < fallback.indexOf('zz-docs/fresh-report.md'),
      'missing mtimeMs falls back to alphabetical order',
    )
  })

  // 该行为已在 v2 删除：insufficient 判决已删除；notes 不再触发任何评估

  // 该行为已在 v2 删除：「评估次数」概念已删除；notes 不触发审计
})

describe('goal-supervisor 任务类型与「证据之外的真改动」（R1）', () => {
  /**
   * 判定表的 cell 直接写成期望值，不从实现反推：
   *
   *   E2b 任何 kind：evidence/ 之外一条改动都没有 → 红；有一条 → 绿。
   *   E3  kind=docs 却动了 src/ 或 tests/ → 红（声明与事实不符）；同一份 diff 声明成
   *       behavior → 绿（正向控制：红必须由声明引起，不是由 diff 引起）。
   *   E1  台账没有 kind 字段 → 与显式 behavior 同一判定。
   */
  async function decide(input: {
    readonly kind?: GuardTask['kind']
    readonly changed: readonly string[]
    /** 自定义 scope：默认是一张「什么都能改」的宽卡（review-4 P3-4）。 */
    readonly scope?: readonly string[]
  }): Promise<TaskAcceptance> {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-kind-'))
    roots.push(cwd)
    const task: GuardTask = {
      id: 'T1',
      title: '一',
      status: 'IN_PROGRESS',
      scope: input.scope ?? ['src/**', 'tests/**', 'docs/**', 'evidence/**'],
      dependsOn: [],
      acceptance: ['命令退出码 0'],
      probes: [],
      requiredProbes: [],
      probeResults: {},
      evidence: [],
      attempts: [],
      scopeApprovedCount: 0,
      baselineDirty: {},
      ...(input.kind === undefined ? {} : { kind: input.kind }),
    }
    const state: GuardState = {
      version: GUARD_SCHEMA_VERSION,
      runId: '20261210-kind',
      goal: 'g',
      acceptance: 'a',
      discipline: 'd',
      goalHash: 'hash-not-checked',
      tasks: [task],
      activeTaskIds: ['T1'],
      parallel: 1,
      enforcement: 'warn-only',
      worktree: { enabled: false },
      milestoneEvery: 3,
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    }
    return await taskAcceptanceOf({
      cwd,
      runRoot: join(cwd, '.guard', 'runs', '20261210-kind'),
      state,
      task,
      probes: [],
      results: {},
      outsideScope: [],
      changed: input.changed,
    })
  }

  test('E2b 只写了证据的行为任务判红：理由点名「只有证据、没有代码改动」并给出怎么改', async () => {
    const result = await decide({ kind: 'behavior', changed: ['evidence/t1/report.md'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /只改了 evidence\/，没有产品改动/)
    assert.match(result.reason, /只有证据、没有代码改动/)
    assert.match(result.reason, /怎么改/)
    assert.match(result.reason, /kind:'docs'/)
    assert.match(result.reason, /evidence\//)
    assert.deepEqual(result.missing, [], '没有「还没做的项」：改法在 reason 里')
  })

  test('E2b 正向控制：证据之外改了一处代码 → 通过（规则只拦「全是证据」）', async () => {
    const result = await decide({ kind: 'behavior', changed: ['evidence/t1/report.md', 'src/a.ts'] })
    assert.equal(result.passed, true, result.reason)
  })

  test('E2b 判定不按 kind 分叉：docs 卡只写证据同样判红（改法另按 kind 分叉，见 S1b）', async () => {
    const result = await decide({ kind: 'docs', changed: ['evidence/t1/report.md'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /只有证据、没有代码改动/)
  })

  // ── S1（review-2 新发现 3）· 「只写了证据」的改法按 kind 分叉 ──────────────
  // 判定表：
  //   S1a 非 docs 任务只写证据 → 文案仍是「去改代码 / 在卡里声明成 docs」两条路（逐字不变）
  //   S1b docs 任务只写证据 → 文案不再叫它声明 docs，只说把文档写成 .md
  //   S1c 正常任务文案逐字不变（缺 kind 的老台账同句；通过句不变）
  test('S1a 非 docs 任务只写证据：仍旧给「改代码」或「声明成 docs」两条路，文案逐字不变', async () => {
    const result = await decide({ kind: 'behavior', changed: ['evidence/t1/report.md'] })
    assert.equal(
      result.reason,
      '只改了 evidence/，没有产品改动（只有证据、没有代码改动）：这次任务的 1 条改动全在 evidence/ 里。'
        + '怎么改：要么去改代码或测试，把真正的产出落在 evidence/ 之外；'
        // 第二条路是发车人的动作：卡跑起来就冻结，kind 已进哈希，子会话自己改不了
        // （review-4 P3-3）。
        + "要么在卡里把这条任务声明成 kind:'docs'（只写文档与证据，改动只能是 .md 或落在 evidence/ 里）——卡跑起来就冻结，改 kind 要发车人改卡并重新发车——把文档写成 .md（例如 docs/…）"
        // 第三段：把 scope 里非证据的路径点名出来。没有它，一张 scope 里只有
        // evidence/ 和一份 .md、没有源码目录的卡会陷入死路 —— 它不能改 scope（卡已冻结），
        // 也没被告知自己还有哪条路可走（交接技能那张基线任务就是这种 scope）。
        + '（本任务 scope 里非证据的路径：src/**、tests/**、docs/** —— 把产出落在这些路径上）',
    )
  })

  // S1d 是 S1a「点名非证据路径」那一半的可被变异打红版：S1a 用整句钉死一种写法，
  // S1d 让三种 evidence 写法各判一次。少认一种（例如过滤条件只认 evidence/**），
  // hint 就会把证据目录当成「可落产出的路径」点名出来 —— 而它正是要提醒子会话别只写
  // 证据的地方（review-4 P3-4）。
  // 五种写法都要各判一次：前三种走 `startsWith('evidence/')`，后两种折完是裸 `evidence`，
  // 只由 `entry !== 'evidence'` 那一支挡住 —— 少了它这两个用例必须变红（review-5 遗留）。
  for (const entry of ['evidence/t1/', './evidence/t1/', 'evidence/**', 'evidence', './evidence/']) {
    test(`S1d scope 里的证据路径写成「${entry}」也不许被点名`, async () => {
      const result = await decide({
        kind: 'behavior',
        changed: ['evidence/t1/report.md'],
        scope: [entry, 'src/**'],
      })
      assert.equal(result.passed, false)
      assert.ok(
        result.reason.endsWith('（本任务 scope 里非证据的路径：src/** —— 把产出落在这些路径上）'),
        `证据路径不许进 hint：${result.reason}`,
      )
    })
  }

  test('S1d 反例：scope 里的 .md 必须被点名（过滤的是证据路径，不是所有路径）', async () => {
    const result = await decide({
      kind: 'behavior',
      changed: ['evidence/t1/report.md'],
      scope: ['evidence/t1/', 'docs/t1.md'],
    })
    assert.match(result.reason, /本任务 scope 里非证据的路径：[^）]*docs\/t1\.md/)
  })

  test('S1b docs 任务只写证据：不再叫它去声明 docs，只叫它把文档写成 .md', async () => {
    const result = await decide({ kind: 'docs', changed: ['evidence/t1/report.md'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /越过的是 docs 的白名单/)
    assert.match(result.reason, /\.md/)
    // 第二条改法必须可执行：改动不归属任务，「移出本任务」做不到（review-3 T2）。
    assert.match(result.reason, /只当证据的那份改动删掉/)
    // 落点必须限定在本任务 scope 里：一张 scope 没有 .md 路径的 docs 卡照「写成 docs/ 下的
    // .md」做也做不到（review-4 P3-3）。
    assert.match(result.reason, /把文档写成 \.md，且落在本任务 scope 里的路径上/)
    assert.doesNotMatch(result.reason, /移出本任务/, '「移出本任务」不可执行')
    assert.doesNotMatch(result.reason, /声明成/, '它已经声明过了：照这句做等于去改一张冻结卡')
    assert.deepEqual(result.missing, [], '改法在 reason 里，不是「还没做的项」')
  })

  test('S1c 正常任务文案逐字不变：缺 kind 的老台账与显式 behavior 同句，通过句不变', async () => {
    const legacy = await decide({ changed: ['evidence/t1/report.md'] })
    const explicit = await decide({ kind: 'behavior', changed: ['evidence/t1/report.md'] })
    assert.equal(legacy.reason, explicit.reason)
    assert.equal((await decide({ kind: 'behavior', changed: ['src/a.ts'] })).reason, '确定性检查全部通过')
  })

  test('边界（有意）：一处也没改的任务不由这条规则判红，判定权仍在探针与验收文件', async () => {
    // 为什么空 diff 放行：这条规则挡的是「自称完成」，不是「无事发生」。空 diff 没有
    // 证据可伪造，它是「什么都没做」；而既有回滚/复核语义里它还有正当用法 ——
    // `a DONE retry that restores the same blob` 那条既有用例把回滚残留的清账挂在
    // 这次通过上（把文件恢复成 HEAD 内容，diff 本来就必须为空）。
    const result = await decide({ kind: 'behavior', changed: [] })
    assert.equal(result.passed, true, result.reason)
  })

  test('E1 台账里没有 kind 字段 → 按 behavior 判：动了 src/ 不会被当成 docs 卡', async () => {
    const changed = ['docs/baseline.md', 'src/a.ts']
    const legacy = await decide({ changed })
    const explicit = await decide({ kind: 'behavior', changed })
    assert.equal(legacy.passed, true, legacy.reason)
    assert.equal(legacy.reason, explicit.reason, '缺字段与显式 behavior 必须逐字同判')
    // 同一份 diff 声明成 docs 就红：差别只来自「缺字段读成 behavior」这一条约定。
    assert.equal((await decide({ kind: 'docs', changed })).passed, false)
  })

  test('E3 docs 卡只写文档与证据 → 通过', async () => {
    const result = await decide({ kind: 'docs', changed: ['docs/baseline.md', 'evidence/t1/report.md'] })
    assert.equal(result.passed, true, result.reason)
  })

  test('E3 docs 卡动了 src/ → 判红：声明与事实不符，并说清两条改法', async () => {
    const result = await decide({ kind: 'docs', changed: ['docs/baseline.md', 'src/a.ts'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /声明与事实不符/)
    assert.match(result.reason, /kind:'docs'/)
    assert.match(result.reason, /'behavior'/)
    assert.deepEqual(result.missing, [], '多改的路径不是「还没做的项」')
  })

  test('E3 对照：同一份 diff 声明成 behavior → 通过（红由声明引起，不是 diff 引起）', async () => {
    const result = await decide({ kind: 'behavior', changed: ['docs/baseline.md', 'src/a.ts'] })
    assert.equal(result.passed, true, result.reason)
  })

  // ── W2（review-1 P3-5）· docs 的语义是「只写文档」，不是「不动 src/tests」 ─────
  // 判定表：
  //   W2a docs 卡只改 docs/**.md 与 evidence/ → 绿
  //   W2b docs 卡改 scripts/x.mjs → 红并点名
  //   W2c docs 卡改 package.json → 红
  //   W2d behavior 任务改同样路径 → 绿（对照）
  test('W2a docs 卡只改 .md 与 evidence/（含非 .md 证据）→ 通过', async () => {
    const result = await decide({ kind: 'docs', changed: ['docs/guide.md', 'evidence/t1/report.json'] })
    assert.equal(result.passed, true, result.reason)
  })

  test('W2b docs 卡改 scripts/x.mjs → 判红并点名违规路径', async () => {
    const result = await decide({ kind: 'docs', changed: ['docs/guide.md', 'scripts/x.mjs'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /声明与事实不符/)
    assert.match(result.reason, /scripts\/x\.mjs/)
    assert.match(result.reason, /'behavior'/, '第一条改法：改回 behavior')
    assert.match(result.reason, /\.md/, '第二条改法：文档写进 .md')
    assert.deepEqual(result.missing, [], '多改的路径不是「还没做的项」')
  })

  test('W2c docs 卡改 package.json → 判红', async () => {
    const result = await decide({ kind: 'docs', changed: ['package.json'] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /package\.json/)
    assert.deepEqual(result.missing, [])
  })

  test('W2d 对照：behavior 任务改同样的路径 → 通过', async () => {
    const result = await decide({ kind: 'behavior', changed: ['scripts/x.mjs', 'package.json'] })
    assert.equal(result.passed, true, result.reason)
  })

  test('E5 没有 kind 的卡：冻结哈希与这次改动前的字面值逐字相同', async () => {
    // 改动前这张卡的哈希（用当时的实现算出的字面值硬编码在这里）。kind 只在显式
    // 声明时才改变种子，所以老台账、老卡、五列文本表的哈希一律不变。
    const before = guardHashOf({ goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts' })
    assert.equal(before, '073c61e9d4a1be098609890483a577b8ac7e959939f001615815bf36e31cd1b2')
    // 反过来：写了 kind 就必须改变冻结哈希（kind 属于卡片内容）。
    const withKind = guardHashOf({
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts',
      kinds: taskKindSeedOf([{ id: 'T1', kind: 'docs' }]),
    })
    assert.notEqual(withKind, before)
  })

  test('E5 手改台账里的 kind → 冻结哈希不一致（按既有篡改规则处理）', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | src/a.ts',
      scopes: { T1: ['src/a.ts'] },
      taskKinds: { T1: 'docs' },
    })).runId
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const stored = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(stored.tasks[0]?.kind, 'docs', '卡里的 kind 必须进台账')
    assert.equal(frozenCardOk(stored), true, '台账与冻结哈希此刻一致')
    await writeFile(tasksPath, JSON.stringify({
      ...stored,
      tasks: stored.tasks.map(task => ({ ...task, kind: 'behavior' })),
    }, null, 2), 'utf8')
    const edited = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(frozenCardOk(edited), false, '改了 kind 就是改了卡片内容')
  })

  test('端到端：审计一个只写了证据的任务不通过（改动集来自 audit，不另算一套 diff）', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 落盘 | evidence/t1/report.md 存在 | evidence/t1/report.md,src/a.ts',
      scopes: { T1: ['evidence/t1/report.md', 'src/a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'evidence/t1/report.md' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'evidence/t1'), { recursive: true })
    await writeFile(join(cwd, 'evidence/t1/report.md'), '# 报告\n全都做完了\n', 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE', '只写证据不能判绿')
    assert.equal(state.tasks[0]?.lastAcceptance?.passed, false)
    assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /只有证据、没有代码改动/)
  })

  test('端到端：声明的 kind=docs 从卡一路进台账，并由它判红（动 src/ 与声明不符）', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 落盘 | docs/baseline.md 存在 | docs/baseline.md,src/a.ts',
      scopes: { T1: ['docs/baseline.md', 'src/a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'docs/baseline.md' }, enabled: true }],
      taskKinds: { T1: 'docs' },
    })).runId
    await mkdir(join(cwd, 'docs'), { recursive: true })
    await writeFile(join(cwd, 'docs/baseline.md'), '# 基线\n', 'utf8')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'export const a = 1\n', 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE')
    assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /声明与事实不符/)
  })
})

describe('探针定义：读不到不许当没有（review P2-4）', () => {
  /**
   * 同一份台账、同一份 diff，只改「台账有没有声明探针」与「读到的定义有几条」。
   *
   * 期望值来自判定表 H1 行：声明过探针而文件读不到 → 红；本来就没声明 → 行为不变。
   */
  async function acceptanceOf(input: {
    readonly declared: readonly string[]
    readonly loaded: readonly ProbeDef[]
  }): Promise<TaskAcceptance> {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-probes-'))
    roots.push(cwd)
    const task: GuardTask = {
      id: 'T1',
      title: '一',
      status: 'IN_PROGRESS',
      scope: [],
      dependsOn: [],
      acceptance: ['命令退出码 0'],
      probes: input.declared,
      requiredProbes: input.declared,
      probeResults: {},
      evidence: [],
      attempts: [],
      scopeApprovedCount: 0,
      baselineDirty: {},
    }
    const state: GuardState = {
      version: GUARD_SCHEMA_VERSION,
      runId: '20261210-probes',
      goal: 'g',
      acceptance: 'a',
      discipline: 'd',
      goalHash: 'hash-not-checked',
      tasks: [task],
      activeTaskIds: ['T1'],
      parallel: 1,
      enforcement: 'warn-only',
      worktree: { enabled: false },
      milestoneEvery: 3,
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    }
    return await taskAcceptanceOf({
      cwd,
      runRoot: join(cwd, '.guard', 'runs', '20261210-probes'),
      state,
      task,
      probes: input.loaded,
      results: {},
      outsideScope: [],
      changed: [],
    })
  }

  test('H1 台账声明过探针、probes/<任务>.json 读不到 → 验收红，说清「未知不等于通过」并给修法', async () => {
    const result = await acceptanceOf({ declared: ['P1'], loaded: [] })
    assert.equal(result.passed, false)
    assert.match(result.reason, /探针定义读不到/)
    assert.match(result.reason, /未知不等于通过/)
    assert.match(result.reason, /probes\/T1\.json/)
    assert.match(result.reason, /重建运行/)
    // 补探针文件是发车人的活：missing 为空，导航才不会叫子会话「只补上面差这一项」
    // （review-4 W1）。缺的是哪几条探针，理由里已经点名。
    assert.deepEqual(result.missing, [])
    assert.equal(result.humanOnly, true)
  })

  test('H1 反例：本来就没声明探针的任务照旧通过（缺文件不是问题）', async () => {
    const result = await acceptanceOf({ declared: [], loaded: [] })
    assert.equal(result.passed, true, result.reason)
  })

  test('H1 端到端：探针文件被删掉的任务不会因为「零探针」被放行', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await rm(join(cwd, 'docs/guard', runId, 'probes/T1.json'))
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE', '零探针不能等于全部通过')
    assert.equal(state.tasks[0]?.lastAcceptance?.passed, false)
    assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /探针定义读不到/)
  })

  test('H1 端到端：探针文件解析不了也是红，而不是一个把审计打崩的异常', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'docs/guard', runId, 'probes/T1.json'), '{ 这不是 JSON', 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE')
    assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /探针定义读不到/)
  })
})

// ---------------------------------------------------------------------------
// W1（review-4 P2）· 探针文件读不到/形状不对，也是「发车人修、不是会话修」
//
// 判定表：
//   W1a 删掉 probes/<任务>.json 后打回 → 导航不出现「差这一项」「只补」，出现「等发车人处理」
//   W1b probes 形状不对 → 同上
//   W1c 手改冻结卡 → 同上（anchor 的 S2a）
//   W1d 真正缺证据文件 → 仍「差这一项」+「只补上面差这一项」（anchor 的 S2c，反例必须保住）
//
// 打回本身是好的（读不到就判红），错的是下一步：运行目录里的探针文件不在子会话允许改的
// 路径里，叫它「只补这一项」只会让它反复改代码，直到 ATTEMPT_LIMIT 才停。
// ---------------------------------------------------------------------------
describe('探针文件读不到/形状不对：下一步说给发车人（review-4 W1）', () => {
  /** 真审计一次，把落盘的打回记录渲染成导航（判定与导航都走真代码）。 */
  async function rejectionAfterProbeDamage(
    damage: (cwd: string, runId: string) => Promise<void>,
  ): Promise<{ readonly text: string; readonly last: GuardTask['lastAcceptance'] }> {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await damage(cwd, runId)
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    return { text: renderNavigation(state, 'rejected'), last: state.tasks[0]?.lastAcceptance }
  }

  function assertHumanOnly(text: string, last: GuardTask['lastAcceptance']): void {
    assert.equal(last?.passed, false)
    assert.equal(last?.humanOnly, true, '补探针文件是发车人的活，不许落成「这条任务差点什么」')
    assert.deepEqual(last?.missing, [], '探针 id 不是「还差这一项」：理由里已经点名了')
    assert.doesNotMatch(text, /差这一项/, text)
    assert.doesNotMatch(text, /只补/, text)
    assert.match(text, /等发车人处理/)
  }

  test('W1a 探针文件被删掉后打回：导航改说「等发车人处理」', async () => {
    const { text, last } = await rejectionAfterProbeDamage((cwd, runId) =>
      rm(join(cwd, 'docs/guard', runId, 'probes/T1.json')))
    assert.match(text, /探针定义读不到/)
    assertHumanOnly(text, last)
  })

  test('W1b 探针文件形状不对：导航同样改说「等发车人处理」', async () => {
    const { text, last } = await rejectionAfterProbeDamage((cwd, runId) =>
      writeFile(join(cwd, 'docs/guard', runId, 'probes/T1.json'), '{"probes":{}}', 'utf8'))
    assert.match(text, /探针文件形状不对/)
    assertHumanOnly(text, last)
  })
})

// ---------------------------------------------------------------------------
// W4（review-1 P3-7）· 探针文件形状不对不许抛
//
// 判定表：
//   W4a probes 是对象/字符串/数字 → 红且不抛，理由说清「探针文件形状不对」并定位到任务
//   W4b 文件缺失 → 仍走既有判红（H1 那两条）
//   W4c 合法数组 → 正常
// ---------------------------------------------------------------------------
describe('探针文件形状不对（review-1 P3-7）', () => {
  for (const [label, payload] of [
    ['对象', '{"probes":{}}'],
    ['字符串', '{"probes":"x"}'],
    ['数字', '{"probes":42}'],
  ] as const) {
    test(`W4a probes 是${label} → 判红且不抛，理由说清形状不对`, async () => {
      const cwd = await repo()
      const runId = await prepared(cwd)
      await writeFile(join(cwd, 'docs/guard', runId, 'probes/T1.json'), payload, 'utf8')
      const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
      // 关键断言之一：审计异常不许冒到 handler（那会让会话拿不到任何打回导航）。
      await attached.handler()
      const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
      assert.notEqual(state.tasks[0]?.status, 'DONE')
      assert.equal(state.tasks[0]?.lastAcceptance?.passed, false)
      assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /探针文件形状不对/)
      assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /probes\/T1\.json/)
    })
  }

  test('W4c 合法数组 → 正常（对照）', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.tasks[0]?.status, 'DONE')
  })
})

describe('探针定义进冻结哈希（review P3-5）', () => {
  const PROBE: ProbeDef = {
    id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true,
  }

  test('H2 没有探针的老台账哈希逐字不变；探针定义进种子后哈希改变并被字面值钉住', () => {
    const before = guardHashOf({ goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts' })
    assert.equal(before, '073c61e9d4a1be098609890483a577b8ac7e959939f001615815bf36e31cd1b2')
    assert.equal(probeSeedOf([]), '', '没有探针时种子是空串')
    assert.equal(
      guardHashOf({
        goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts', probes: '',
      }),
      before,
      '空种子整个省掉：老台账、没有探针的卡哈希逐字不变',
    )
    const seeded = guardHashOf({
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 一 | 文件存在 | a.ts',
      probes: probeSeedOf([{ taskId: 'T1', probes: [PROBE] }]),
    })
    assert.notEqual(seeded, before, '探针定义属于卡片内容，必须改变冻结哈希')
    assert.equal(seeded, '67178cf3be6af0de76c70a73c09343b1a4ab32728a375ef948e0b21c8b049f20')
  })

  test('H2 手改 probes/<任务>.json → 冻结卡判定不一致；没有 probeSeed 的老台账不追溯', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      scopes: { T1: ['a.ts'] },
      probes: [PROBE],
    })).runId
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const stored = await store.readState()
    assert.ok(stored !== null)
    assert.equal(typeof stored.probeSeed, 'string', '发车时探针定义必须冻结进台账')
    const file = await store.readProbeFile('T1')
    assert.ok(file !== null)
    const seedOf = (probes: readonly ProbeDef[]): string => probeSeedOf([{ taskId: 'T1', probes }])
    assert.equal(frozenCardOk(stored, seedOf(file.probes)), true, '台账与探针文件此刻一致')
    const edited: ProbeDef[] = [{
      ...file.probes[0]!,
      spec: { kind: 'file_exists', path: 'b.ts' },
    }]
    assert.equal(frozenCardOk(stored, seedOf(edited)), false, '手改探针命令就是改冻结卡')
    assert.equal(frozenCardOk(stored), false, '没有读到定义也不算通过（未知不等于通过）')
    // 向后兼容：这次改动之前写下的台账没有 `probeSeed`，探针定义涨落不得被当成篡改。
    const legacy = {
      ...stored,
      probeSeed: undefined,
      goalHash: guardHashOf({
        goal: stored.goal,
        acceptance: stored.acceptance,
        discipline: stored.discipline,
        tasks: stored.taskTable ?? '',
        kinds: taskKindSeedOf(stored.tasks),
      }),
    }
    assert.equal(frozenCardOk(legacy as GuardState, seedOf(edited)), true, '老台账没有冻结过探针定义')
  })

  test('H2 端到端：改掉探针命令的任务被打回，理由是探针定义与冻结卡不一致', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在 | a.ts',
      scopes: { T1: ['a.ts'] },
      probes: [PROBE],
    })).runId
    const probePath = join(cwd, 'docs/guard', runId, 'probes/T1.json')
    const file = JSON.parse(await readFile(probePath, 'utf8')) as { probes: ProbeDef[] }
    const edited = [{ ...file.probes[0]!, spec: { kind: 'file_exists', path: 'b.ts' } }]
    await writeFile(probePath, JSON.stringify({ ...file, probes: edited }, null, 2), 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(state.tasks[0]?.status, 'DONE')
    assert.match(state.tasks[0]?.lastAcceptance?.reason ?? '', /探针定义与冻结卡不一致/)
  })
})

// ---------------------------------------------------------------------------
// W5（review-1 P3-8）· 探针种子不一致要点名是哪条任务
//
// 判定表：
//   W5a 改 T2 的探针文件、审计 T1 → 文案点名 T2
//   W5b 改 T1 → 点名 T1
//   W5c 超过 3 条 → 列前 3 条再「等 N 条」
// ---------------------------------------------------------------------------
describe('探针种子不一致点名任务（review-1 P3-8）', () => {
  async function editProbeSpec(cwd: string, runId: string, taskId: string): Promise<void> {
    const probePath = join(cwd, 'docs/guard', runId, `probes/${taskId}.json`)
    const file = JSON.parse(await readFile(probePath, 'utf8')) as { readonly probes: readonly ProbeDef[] }
    const edited = file.probes.map(probe => ({ ...probe, spec: { kind: 'file_exists', path: 'edited.ts' } }))
    await writeFile(probePath, JSON.stringify({ ...file, probes: edited }, null, 2), 'utf8')
  }

  async function auditReasonOf(cwd: string, runId: string, taskId: string): Promise<string> {
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    return state.tasks.find(task => task.id === taskId)?.lastAcceptance?.reason ?? ''
  }

  test('W5a 改 T2 的探针文件、审计 T1 → 文案点名 T2', async () => {
    const cwd = await repo()
    const runId = await preparedTwo(cwd)
    await editProbeSpec(cwd, runId, 'T2')
    const reason = await auditReasonOf(cwd, runId, 'T1')
    assert.match(reason, /探针定义与冻结卡不一致/)
    assert.match(reason, /T2/, reason)
    assert.doesNotMatch(reason, /T1/, '不能把无辜的 T1 也算进被改的任务里')
  })

  test('W5b 改 T1 → 点名 T1', async () => {
    const cwd = await repo()
    const runId = await preparedTwo(cwd)
    await editProbeSpec(cwd, runId, 'T1')
    const reason = await auditReasonOf(cwd, runId, 'T1')
    assert.match(reason, /探针定义与冻结卡不一致/)
    assert.match(reason, /T1/)
  })

  test('W5c 超过 3 条 → 列前 3 条再「等 N 条」', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在\nT3 | 三 | 文件存在\nT4 | 四 | 文件存在',
      parallel: 4,
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'], T4: ['d.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
        { id: 'P4', taskId: 'T4', weight: 'light', spec: { kind: 'file_exists', path: 'd.ts' }, enabled: true },
      ],
    })).runId
    for (const taskId of ['T1', 'T2', 'T3', 'T4']) await editProbeSpec(cwd, runId, taskId)
    const reason = await auditReasonOf(cwd, runId, 'T1')
    assert.match(reason, /探针定义与冻结卡不一致/)
    assert.match(reason, /T1、T2、T3 等 4 条/, reason)
  })
})

describe('goal-supervisor settle and resume', () => {
  test('settle writes run.json phase completed when every task is already DONE', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const before = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    // A ledger that is finished but whose run record was never advanced (the
    // batch is empty, so `settle` is the only place that can finish it).
    await writeFile(tasksPath, JSON.stringify({
      ...before,
      status: 'active',
      activeTaskIds: [],
      tasks: before.tasks.map(task => ({ ...task, status: 'DONE' })),
    }, null, 2), 'utf8')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()
    const meta = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'run.json'), 'utf8')) as { phase: string }
    assert.equal(meta.phase, 'completed', 'a finished ledger must not leave run.json phase stuck at running')
    const after = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    assert.equal(after.status, 'completed')
  })

  test('resumeBlockedRun refuses a milestone-blocked all-DONE run with a structured code', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      tasks: before.tasks.map(task => ({ ...task, status: 'DONE' })),
    })
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.ok === false ? outcome.code : '', 'milestone-pending')
    assert.match(outcome.ok === false ? outcome.reason : '', /里程碑审阅未通过/)
    const after = await store.readState()
    assert.equal(after?.status, 'blocked', 'the refused resume must not reopen the ledger')
    assert.ok(after?.goalBlocked !== undefined)
  })

  test('resumeBlockedRun still resumes a run that has a BLOCKED task', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: 'T1 已阻塞：评估器不可用',
      tasks: before.tasks.map(task => ({ ...task, status: 'BLOCKED' })),
    })
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, true)
    const after = await store.readState()
    assert.equal(after?.status, 'active')
    assert.equal(after?.tasks[0]?.status, 'IN_PROGRESS')
  })

  test('a pure status-blocked ledger (no goalBlocked, no BLOCKED row) is resumable', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    // The card treats `status: 'blocked'` as blocked and offers "continue"; the
    // backend used to answer `not-blocked` for exactly this ledger, so the button
    // was a guaranteed no-op.
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: undefined,
      goalBlockKind: undefined,
      tasks: before.tasks.map(task => ({ ...task, status: 'TODO' })),
      activeTaskIds: [],
    })
    const state = await store.readState()
    assert.ok(state !== null)
    assert.deepEqual(canResume(state), { ok: true })
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, true)
    const after = await store.readState()
    assert.equal(after?.status, 'active')
    assert.equal(after?.tasks[0]?.status, 'TODO', 'there was no BLOCKED row to reopen')
  })
})


describe('goal-supervisor milestone gate', () => {
  /** A run whose first milestone review fails while later tasks are still open. */
  async function milestoneBlockedRun(reviewers: readonly ('pass' | 'fail')[]): Promise<{
    readonly cwd: string
    readonly runId: string
    readonly store: GuardStore
  }> {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const attached = await attachRun(deps(cwd, runId, { reviewers }), cwd, runId)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    await attached.handler()
    // A failing review enters bounded automatic rework; keep driving the audit
    // until the budget is exhausted so the gate tests see the blocked terminal state.
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2; i += 1) {
      const current = await store.readState()
      if (current === null || current.status !== 'active' || current.reviewRework === undefined) break
      await attached.handler()
    }
    return { cwd, runId, store }
  }

  test('a mid-run milestone failure records its source and cannot be continued past the gate', async () => {
    const { store, runId } = await milestoneBlockedRun(['fail'])
    const blocked = await store.readState()
    assert.equal(blocked?.status, 'blocked')
    assert.equal(blocked?.goalBlockKind, 'milestone', 'the block carries its source, not just prose')
    assert.match(blocked?.goalBlocked ?? '', /里程碑审阅未通过/)
    // T2 is still TODO. The old all-DONE guard let `guard.continue` clear this
    // block and run on, silently skipping the failed review.
    assert.equal(blocked?.tasks[1]?.status, 'TODO')

    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.ok === false ? outcome.code : '', 'milestone-pending')
    const after = await store.readState()
    assert.equal(after?.status, 'blocked', 'the refused resume leaves the ledger blocked')
    assert.ok(after?.goalBlocked !== undefined)
    // The run id is exercised so a future refactor cannot stop reading it.
    assert.equal(after?.runId, runId)
  })

  test('a legacy mid-run milestone block (prose only, no goalBlockKind) is still refused', async () => {
    const { cwd, runId } = await milestoneBlockedRun(['pass'])
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    // A ledger written before `goalBlockKind` existed: one task DONE, one TODO,
    // a run-level block whose reason is the only evidence of a failed review.
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      tasks: before.tasks.map((task, index) => ({ ...task, status: index === 0 ? 'DONE' : 'TODO' })),
    })
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.ok === false ? outcome.code : '', 'milestone-pending')
  })

  test('a parallel BLOCKED sibling cannot carry a milestone block past the gate', async () => {
    const { cwd, runId } = await milestoneBlockedRun(['pass'])
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    // A parallel batch: T1 blocked while sibling T2 finished and a later review
    // failed. The block's PROSE deliberately avoids the legacy Chinese phrase —
    // only `goalBlockKind` classifies it, and the old gate skipped its check
    // whenever any BLOCKED row existed.
    const milestone = 'milestone review failed (round 1): see review/round-1.md'
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: milestone,
      goalBlockKind: 'milestone',
      tasks: [
        {
          ...before.tasks[0]!,
          status: 'BLOCKED',
          blocked: { reason: '评估器不可用', next: '继续', remainingCandidates: [], at: 1 },
        },
        { ...before.tasks[1]!, status: 'DONE' },
      ],
      activeTaskIds: [],
    })
    const tasksPath = join(cwd, 'docs/guard', runId, 'tasks.json')
    const eventsPath = join(cwd, 'docs/guard', runId, 'state.jsonl')
    const ledgerBefore = await readFile(tasksPath, 'utf8')
    const eventsBefore = await readFile(eventsPath, 'utf8')
    const fixture = await store.readState()
    assert.ok(fixture !== null)
    assert.deepEqual(canResume(fixture), {
      ok: false,
      code: 'milestone-pending',
      reason: '里程碑审阅未通过：请先回退并重开相关任务修复缺陷，不能直接继续',
    })
    // The BLOCKED sibling is exactly what the old gate treated as "resumable":
    // it cleared the milestone flag and reopened T1 without the review passing.
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.ok === false ? outcome.code : '', 'milestone-pending')
    assert.equal(await readFile(tasksPath, 'utf8'), ledgerBefore, 'the refused resume is not a side effect')
    assert.equal(await readFile(eventsPath, 'utf8'), eventsBefore, 'no run.resumed event is written')
    const after = await store.readState()
    assert.equal(after?.status, 'blocked')
    assert.equal(after?.goalBlockKind, 'milestone')
    assert.equal(after?.tasks[0]?.status, 'BLOCKED', 'the sibling is not reopened past the gate')
  })

  test('resuming a run-level unrunnable block clears the kind so it does not linger', async () => {
    const { cwd, runId } = await milestoneBlockedRun(['pass'])
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: '没有可执行的任务',
      goalBlockKind: 'unrunnable',
      tasks: before.tasks.map(task => ({ ...task, status: 'TODO' })),
    })
    const outcome = await resumeBlockedRun(store)
    assert.equal(outcome.ok, true)
    assert.equal((await store.readState())?.goalBlockKind, undefined, 'the resume flag does not survive recovery')
  })

  test('B3-2/B3-3: explicit overrideMilestone clears a milestone block while still refusing completed/not-blocked', async () => {
    const { cwd, runId } = await milestoneBlockedRun(['fail'])
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const before = await store.readState()
    assert.ok(before !== null)
    // Mid-run milestone block: T1 DONE, T2 TODO.
    await store.update({
      ...before,
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      goalBlockKind: 'milestone',
      tasks: [
        { ...before.tasks[0]!, status: 'DONE' },
        { ...before.tasks[1]!, status: 'TODO' },
      ],
      activeTaskIds: [],
    })
    // Default (no override) still refuses.
    const refused = await resumeBlockedRun(store)
    assert.equal(refused.ok, false)
    assert.equal(refused.ok === false ? refused.code : '', 'milestone-pending')

    // Explicit human override clears the milestone block and writes an auditable event.
    const overridden = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(overridden.ok, true, 'explicit milestone override must succeed')
    const after = await store.readState()
    assert.equal(after?.status, 'active')
    assert.equal(after?.goalBlocked, undefined)
    assert.equal(after?.goalBlockKind, undefined)
    const eventsRaw = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
    assert.match(eventsRaw, /"type":"run\.resumed".*里程碑/, 'override resume must be auditable in state.jsonl')

    // B3-3 (negative): overrideMilestone must NOT bypass not-blocked or completed.
    const notBlocked = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(notBlocked.ok, false)
    assert.equal(notBlocked.ok === false ? notBlocked.code : '', 'not-blocked')

    await store.update({ ...after!, status: 'completed' })
    const completed = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(completed.ok, false)
    assert.equal(completed.ok === false ? completed.code : '', 'completed')
  })

  test('final-acceptance override is persisted and the next audit completes without re-review or rework', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      // milestoneEvery=3 means the closing acceptance is the only gate for T1.
      milestoneEvery: 3, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['主路径不通'], defects: [{ kind: 'functional', detail: '点击后不跳转' }],
      }),
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    }
    const api = deps(cwd, runId, hooks)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    let state = await auditTurn({ ...api, cwd, runId, store })
    assert.equal(state?.reviewRework?.final, true)
    assert.equal(state?.reviewRework?.attempt, 1)
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2 && state?.status === 'active'; i += 1) {
      state = await auditTurn({ ...api, cwd, runId, store })
    }
    assert.equal(state?.status, 'blocked')
    assert.equal(state?.goalBlockKind, 'milestone')
    assert.equal(state?.reviewGate?.final, true)
    assert.equal(state?.reviewGate?.outcome, 'fail')
    const callsAtBlock = api.views.reviewerCalls
    const blocksAtBlock = blocks.length
    const reviewEventsAtBlock = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string }).filter(event => event.type === 'review.milestone').length

    const overridden = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(overridden.ok, true)
    const waived = await store.readState()
    assert.equal(waived?.status, 'active')
    assert.equal(waived?.milestoneOverride?.round, 1)
    assert.equal(waived?.milestoneOverride?.final, true)
    assert.equal(typeof waived?.milestoneOverride?.at, 'number')
    assert.equal(waived?.reviewRework, undefined)

    // Next audit: reviewers are still configured to fail, so any re-review would
    // block again. The persisted override must make this audit complete directly.
    const finished = await auditTurn({ ...api, cwd, runId, store })
    assert.equal(finished?.status, 'completed', 'the overridden final gate must not block the next audit again')
    assert.equal(finished?.reviewRework, undefined)
    assert.equal(api.views.reviewerCalls, callsAtBlock, 'the waived final round is not re-reviewed')
    assert.equal(blocks.length, blocksAtBlock, 'no second block is raised for the waived round')
    assert.equal(completed, 1, 'the host goal completes on the next audit')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; round?: number; final?: boolean })
    assert.equal(events.filter(event => event.type === 'review.milestone').length, reviewEventsAtBlock,
      'no duplicate review is recorded for the waived round')
    assert.ok(events.some(event => event.type === 'review.overridden' && event.round === 1 && event.final === true),
      'the override is written as an audit event')
  })

  test('a periodic milestone override only waives its own round', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const api = deps(cwd, runId, hooks)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    let state = await auditTurn({ ...api, cwd, runId, store })
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2 && state?.status === 'active'; i += 1) {
      state = await auditTurn({ ...api, cwd, runId, store })
    }
    assert.equal(state?.status, 'blocked')
    assert.equal(state?.reviewGate?.round, 1)
    assert.equal(state?.reviewGate?.final, false)
    const callsAtBlock = api.views.reviewerCalls
    const overridden = await resumeBlockedRun(store, undefined, { overrideMilestone: true })
    assert.equal(overridden.ok, true)
    const waived = await store.readState()
    assert.equal(waived?.milestoneOverride?.round, 1)
    assert.equal(waived?.milestoneOverride?.final, false)

    // T2 completes and triggers round 2: the round-1 waiver must not cover it.
    await writeFile(join(cwd, 'b.ts'), 'b')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'fail', reasons: ['第二轮的缺陷'], defects: [{ kind: 'functional', detail: 'T2 回归' }],
    })
    const afterT2 = await auditTurn({ ...api, cwd, runId, store })
    assert.ok(api.views.reviewerCalls > callsAtBlock, 'round 2 is reviewed instead of inheriting round 1 override')
    assert.equal(afterT2?.reviewRework?.round, 2, 'round 2 fail enters normal rework')
    assert.equal(afterT2?.status, 'active')
  })

  test('a stale override does not waive a re-done task batch', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 3, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const api = deps(cwd, runId, hooks)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    let state = await auditTurn({ ...api, cwd, runId, store })
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2 && state?.status === 'active'; i += 1) {
      state = await auditTurn({ ...api, cwd, runId, store })
    }
    assert.equal(state?.status, 'blocked')
    assert.equal((await resumeBlockedRun(store, undefined, { overrideMilestone: true })).ok, true)
    const callsAfterResume = api.views.reviewerCalls
    // Simulate a human rollback + redo that changes the batch identity while the
    // old waiver snapshot is still on the ledger.
    const current = await store.readState()
    assert.ok(current !== null)
    await store.update({
      ...current,
      tasks: current.tasks.map(task => task.id === 'T1'
        ? { ...task, reopenedAt: Date.now(), checkpointRef: task.checkpointRef }
        : task),
      updatedAt: current.updatedAt + 1,
    })
    const after = await auditTurn({ ...api, cwd, runId, store })
    assert.ok(api.views.reviewerCalls > callsAfterResume, 'the stale waiver must not skip the re-done batch review')
    assert.equal(after?.status, 'active', 'the fresh failing review enters rework instead of completing')
    assert.ok(after?.reviewRework !== undefined)
  })
})

describe('goal-supervisor runtime config merge', () => {
  function runtimeState(over: Partial<GuardState> = {}): GuardState {
    return {
      version: 1, runId: 'r1', goal: 'g', acceptance: 'a', discipline: 'd', goalHash: 'h',
      tasks: [], activeTaskIds: [], parallel: 1, enforcement: 'warn-only', worktree: { enabled: false },
      milestoneEvery: 3, status: 'active', createdAt: 1, updatedAt: 1, ...over,
    }
  }

  test('an audit snapshot never overwrites a concurrent runtime switch', () => {
    // The audit read this snapshot, then spent seconds on probes/evaluation.
    const stale = runtimeState({ status: 'blocked', updatedAt: 20 })
    // Meanwhile `guard.switch` wrote these six fields under the store lock.
    const current = runtimeState({
      evaluator: { provider: 'p-eval', model: 'm-eval' },
      evaluatorFallback: { provider: 'p-eval-fb', model: 'm-eval-fb' },
      executor: { provider: 'p-exec', model: 'm-exec' },
      executorFallback: { provider: 'p-exec-fb', model: 'm-exec-fb' },
      activeExecutor: { provider: 'p-live', model: 'm-live', reasoningEffort: 'high' },
      visual: { enabled: true },
      updatedAt: 30,
    })
    const merged = mergeRuntimeConfig(stale, current)
    assert.deepEqual(merged.evaluator, current.evaluator)
    assert.deepEqual(merged.evaluatorFallback, current.evaluatorFallback)
    assert.deepEqual(merged.executor, current.executor)
    assert.deepEqual(merged.executorFallback, current.executorFallback)
    assert.deepEqual(merged.activeExecutor, current.activeExecutor)
    assert.deepEqual(merged.visual, current.visual)
    // Everything else is what this audit computed.
    assert.equal(merged.status, 'blocked')
    assert.equal(merged.updatedAt, 20)
  })

  test('P2-3: 并发 pause 改变运行级 status 时，旧审计快照整体作废并返回锁内最新台账', () => {
    const taskOf = (id: string, status: GuardTask['status'], over: Partial<GuardTask> = {}): GuardTask => ({
      id, title: id, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
      probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {}, ...over,
    })
    const base = runtimeState({
      status: 'active', updatedAt: 1,
      tasks: [taskOf('T1', 'IN_PROGRESS')], activeTaskIds: ['T1'], doneOrder: [],
    })
    const next = runtimeState({
      status: 'active', updatedAt: 5,
      tasks: [taskOf('T1', 'DONE')], activeTaskIds: [], doneOrder: ['T1'],
    })
    const current = runtimeState({
      ...base, status: 'paused', updatedAt: 6,
    })
    const merged = mergeRuntimeConfig(next, current, { base, auditedTaskId: 'T1' })
    assert.equal(merged.status, 'paused', '并发写入的 paused 不得被旧审计的 active 覆盖')
    assert.equal(merged.tasks.find(task => task.id === 'T1')?.status, 'IN_PROGRESS',
      '强状态冲突时整份旧快照作废，不把任务写回 DONE')
    assert.equal(merged, current, '冲突返回锁内最新台账本身，调用方据此停止后续副作用')
  })

  test('P2-3: 并发回退兄弟任务时 activeTaskIds/doneOrder 与回退残态一致', () => {
    const taskOf = (id: string, status: GuardTask['status'], over: Partial<GuardTask> = {}): GuardTask => ({
      id, title: id, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
      probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {}, ...over,
    })
    const base = runtimeState({
      updatedAt: 1,
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T2', 'DONE')],
      activeTaskIds: ['T1'], doneOrder: ['T2'],
    })
    const next = runtimeState({
      updatedAt: 5,
      tasks: [taskOf('T1', 'DONE'), taskOf('T2', 'DONE')],
      activeTaskIds: [], doneOrder: ['T2', 'T1'],
    })
    const current = runtimeState({
      updatedAt: 6,
      tasks: [
        taskOf('T1', 'IN_PROGRESS'),
        taskOf('T2', 'TODO', {
          reopenedAt: 7, checkpointRef: undefined,
          rollbackResidue: { 'b.ts': { headBlob: 'absent', worktreeHash: 'deleted' } },
        }),
      ],
      activeTaskIds: ['T1'], doneOrder: [],
    })
    const merged = mergeRuntimeConfig(next, current, { base, auditedTaskId: 'T1' })
    const mergedT2 = merged.tasks.find(task => task.id === 'T2')
    assert.equal(mergedT2?.status, 'TODO', '并发回退的兄弟任务保持 TODO')
    assert.equal(mergedT2?.reopenedAt, 7, '兄弟任务的重开时间戳保留')
    assert.ok(mergedT2?.rollbackResidue !== undefined, '兄弟任务回退残态保留')
    assert.equal(merged.tasks.find(task => task.id === 'T1')?.status, 'DONE', '本次审计完成的任务仍记 DONE')
    assert.deepEqual(merged.activeTaskIds, [], 'activeTaskIds 不留任何已不在进行中的任务')
    assert.deepEqual(merged.doneOrder, ['T1'], 'doneOrder 移除被回退的兄弟任务并保留本次完成的 T1')
  })

  test('P2-3 r6: activeTaskIds 三路合并保留并发新增/仍在进行的兄弟 id，移除被审计移除与并发移除的 id', () => {
    const taskOf = (id: string, status: GuardTask['status']): GuardTask => ({
      id, title: id, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
      probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {},
    })
    // 用例一（复审原形）：base ['T1']，next []（审计完成/移除 T1），
    // current ['T1','T3']（并发加入仍在进行的 T3，旧审计快照里没有 T3）。
    const baseOne = runtimeState({
      updatedAt: 1, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: ['T1'], doneOrder: [],
    })
    const nextOne = runtimeState({
      updatedAt: 5, status: 'active',
      tasks: [taskOf('T1', 'DONE'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: [], doneOrder: ['T1'],
    })
    const currentOne = runtimeState({
      updatedAt: 6, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: ['T1', 'T3'], doneOrder: [],
    })
    const mergedOne = mergeRuntimeConfig(nextOne, currentOne, { base: baseOne, auditedTaskId: 'T1' })
    assert.deepEqual(mergedOne.activeTaskIds, ['T3'],
      '保留并发加入的 T3，移除被审计完成的 T1；不能退回 next.activeTaskIds=[] 或原样 current')

    // 用例二：current 已移除兄弟 T2（base 有、next 仍保留），三路合并不得把 T2 写回来。
    const baseTwo = runtimeState({
      updatedAt: 1, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T2', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: ['T1', 'T2'], doneOrder: [],
    })
    const nextTwo = runtimeState({
      updatedAt: 5, status: 'active',
      tasks: [taskOf('T1', 'DONE'), taskOf('T2', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: ['T2'], doneOrder: ['T1'],
    })
    const currentTwo = runtimeState({
      updatedAt: 6, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T2', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS')],
      activeTaskIds: ['T1', 'T3'], doneOrder: [],
    })
    const mergedTwo = mergeRuntimeConfig(nextTwo, currentTwo, { base: baseTwo, auditedTaskId: 'T1' })
    assert.deepEqual(mergedTwo.activeTaskIds, ['T3'],
      '并发从 activeTaskIds 移除的 T2 不得因 next 仍保留而被写回，T3 必须保留，T1 被审计移除')

    // 用例三：本次审计新加入的 active id（next 相对 base 新增）也必须并入合并结果。
    const baseThree = runtimeState({
      updatedAt: 1, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS'), taskOf('T4', 'IN_PROGRESS')],
      activeTaskIds: ['T1'], doneOrder: [],
    })
    const nextThree = runtimeState({
      updatedAt: 5, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS'), taskOf('T4', 'IN_PROGRESS')],
      activeTaskIds: ['T1', 'T4'], doneOrder: [],
    })
    const currentThree = runtimeState({
      updatedAt: 6, status: 'active',
      tasks: [taskOf('T1', 'IN_PROGRESS'), taskOf('T3', 'IN_PROGRESS'), taskOf('T4', 'IN_PROGRESS')],
      activeTaskIds: ['T1', 'T3'], doneOrder: [],
    })
    const mergedThree = mergeRuntimeConfig(nextThree, currentThree, { base: baseThree, auditedTaskId: 'T1' })
    assert.deepEqual(mergedThree.activeTaskIds, ['T1', 'T3', 'T4'],
      '三路合并同时保留 current 的 T3 与审计新增的 T4')
  })

  test('P2-2 r6: mergeRuntimeConfig 在 updatedAt 相同、仅 status 变化时仍以锁内 paused 为胜', () => {
    const base = runtimeState({ status: 'active', updatedAt: 1 })
    const next = runtimeState({ status: 'active', updatedAt: 5 })
    const current = runtimeState({ ...base, status: 'paused' })
    const merged = mergeRuntimeConfig(next, current, { base, auditedTaskId: 'T1' })
    assert.equal(merged.status, 'paused', 'updatedAt 相同也不能用旧 active 快照覆盖并发 paused')
    assert.equal(merged, current, '强状态冲突返回锁内最新台账本身，调用方据此停止后续副作用')
  })

  test('a pass write merges the runtime fields of the ledger it found under the lock', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    // The audit read its snapshot, then a `guard.switch` lands while probes and
    // the evaluator run. The locked write must merge the CURRENT route fields
    // instead of writing the stale snapshot back over them.
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: (state: GuardState) => unknown): Promise<GuardState | null> => {
            const current = await target.readState()
            if (current === null) return null
            const switched: GuardState = {
              ...current,
              evaluator: { provider: 'p-live', model: 'm-live' },
              updatedAt: Date.now(),
            }
            await target.update(switched)
            const applied = apply(switched) as
              | GuardState
              | { readonly state: GuardState; readonly events?: readonly never[] }
              | null
            if (applied === null) return switched
            const next = 'state' in applied ? applied.state : applied
            await target.update(next, 'state' in applied ? applied.events ?? [] : [])
            return next
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    const outcome = await auditTask({ ...deps(cwd, runId, {}), cwd, runId, store: racing }, 'T1')
    assert.ok(outcome !== null, 'the pass write completed')
    const after = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.deepEqual(after.evaluator, { provider: 'p-live', model: 'm-live' },
      'the concurrent switch survives the audit write')
    assert.equal(after.tasks[0]?.status, 'DONE')
  })

  test('a rejected write keeps a human change that landed during the audit', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | docs/t1-report.md 存在 | src/**\nT2 | 二 | 文件存在 | docs/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'a')
    // T1's acceptance names an evidence file that is never written, so the audit
    // ends in the REJECTED branch — the write that used to miss `mergeOptions`.
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: (state: GuardState) => unknown): Promise<GuardState | null> => {
            const current = await target.readState()
            if (current === null) return null
            let base = current
            if (!injected) {
              injected = true
              // A human pins a checkpoint on the SIBLING task while T1's audit is
              // running. The rejected write must not write the stale sibling back.
              base = {
                ...current,
                tasks: current.tasks.map(task => task.id === 'T2'
                  ? { ...task, checkpointRef: 'guard/human/T2' }
                  : task),
                updatedAt: current.updatedAt + 1,
              }
              await target.update(base)
            }
            const applied = apply(base) as
              | GuardState
              | { readonly state: GuardState; readonly events?: readonly never[] }
              | null
            if (applied === null) return base
            const next = 'state' in applied ? applied.state : applied
            await target.update(next, 'state' in applied ? applied.events ?? [] : [])
            return next
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    const outcome = await auditTask({ ...deps(cwd, runId, {}), cwd, runId, store: racing }, 'T1')
    assert.ok(outcome !== null)
    const after = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(after.tasks.find(item => item.id === 'T1')?.status, 'IN_PROGRESS')
    assert.equal(
      after.tasks.find(item => item.id === 'T2')?.checkpointRef,
      'guard/human/T2',
      'the concurrent human change must survive the rejected ledger write',
    )
  })

  test('a vanished ledger aborts the pass write before any commit or tag', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let completed = 0
    // The ledger is deleted between the audit's read and its write: `mutate`
    // answers null, which must abort the audit instead of pretending the
    // computed DONE was committed.
    const vanishing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') return async () => null
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    const outcome = await auditTask({ ...deps(cwd, runId, () => { completed += 1 }), cwd, runId, store: vanishing }, 'T1')
    assert.equal(outcome, null, 'the audit reports the missing ledger instead of a state')
    assert.equal(completed, 0, 'the host goal is not completed')
    const log = await run('git', ['log', '--oneline'], { cwd })
    assert.equal(log.stdout.trim().split('\n').length, 1, 'no task commit was created')
    const tags = await run('git', ['tag', '-l'], { cwd })
    assert.equal(tags.stdout.trim(), '', 'no checkpoint tag was created')
    const after = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.notEqual(after.tasks[0]?.status, 'DONE', 'the on-disk ledger is untouched')
  })
})

// Round-14 P2-1: a vanished ledger must propagate as "no result" through the
// WHOLE audit turn, and a host-side block is a consequence of a persisted block,
// never a side effect that runs before the write.
describe('goal-supervisor audit turn and null ledgers', () => {
  test('auditTurn returns null when a task audit loses the ledger instead of settling a stale snapshot', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let completed = 0
    let blocked = 0
    // Every write is lost (the ledger vanished between the audit's read and its
    // write). `auditTask` correctly answers null — `auditTurn` must pass that on
    // instead of settling the pre-audit snapshot and reporting success.
    const vanishing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') return async () => null
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    const outcome = await auditTurn({
      ...deps(cwd, runId, { complete: () => { completed += 1 }, block: () => { blocked += 1 } }),
      cwd,
      runId,
      store: vanishing,
    })
    assert.equal(outcome, null, 'a vanished ledger is not a successfully settled turn')
    assert.equal(completed, 0, 'the host goal is not completed from a stale snapshot')
    assert.equal(blocked, 0)
  })

  test('a ledger that vanishes before the blocked write must not stop the host goal', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd)
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    const stored = await real.readState()
    assert.ok(stored !== null)
    // No runnable task, so `settle` wants to stop the run and write a blocked
    // ledger. The block flag is still cleared: this is an ordinary stall.
    await real.update({
      ...stored,
      status: 'active',
      goalBlocked: undefined,
      goalBlockKind: undefined,
      activeTaskIds: [],
      tasks: stored.tasks.map(task => ({
        ...task,
        status: 'BLOCKED',
        blocked: { reason: '卡住', next: '回退', remainingCandidates: [], at: 1 },
      })),
    })
    let reads = 0
    // The audit reads its one snapshot, then the ledger disappears before the
    // blocked write can land (another process, or a revert of a commit carrying
    // tasks.json).
    const vanishing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'readState') {
          return async () => {
            const state = await target.readState()
            if (++reads === 1) await rm(target.tasksPath)
            return state
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    let blocked = 0
    const outcome = await auditTurn({
      ...deps(cwd, runId, { block: () => { blocked += 1 } }),
      cwd,
      runId,
      store: vanishing,
    })
    assert.equal(outcome, null, 'the missing ledger is reported, not a settled state')
    assert.equal(blocked, 0, 'the host goal is not stopped when its block cannot be persisted')
  })

  test('a milestone block that cannot be persisted does not stop the host goal', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    // 审阅结论随返工/阻塞状态同一次锁内提交：在审阅状态落盘前删掉台账，
    // 让那次写入返回 null，宿主目标必须保持不动（没有落盘的结论不能停目标）。
    const vanishing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            const current = await target.readState()
            if (current !== null
              && current.reviewRework === undefined
              && current.reviewGate === undefined
              && current.tasks.find(task => task.id === 'T1')?.status === 'DONE') {
              await rm(target.tasksPath)
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore

    let blocked = 0
    await noteProgress(cwd, runId)
    const outcome = await auditTurn({
      ...deps(cwd, runId, { reviewers: ['fail'], block: () => { blocked += 1 } }),
      cwd,
      runId,
      store: vanishing,
    })
    assert.equal(outcome, null, 'a failed review whose ledger write vanished is not an audit result')
    assert.equal(blocked, 0, 'the host goal is not stopped by an unrecorded milestone failure')
  })
})




// A supervised run must survive thousands of rounds without a human, and must
// NOT burn them on a task that produces nothing. These tests pin both halves.
describe('goal-supervisor long-run budget and idle convergence', () => {
  test('the progress fuse pauses a task whose diff, evidence and commands never change', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      probes: [{ id: 'H1', taskId: 'T1', weight: 'heavy', spec: { kind: 'file_exists', path: 'missing.ts' }, enabled: true }],
    })).runId
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const d = { ...deps(cwd, runId, {}), cwd, runId, store }

    // 第一轮 heavy 探针首次执行 = 新命令记录；之后才是连续空轮。
    await auditTask(d, 'T1')
    let state = await store.readState()
    assert.equal(state?.tasks[0]?.stall?.streak, 0, 'the first probe run is new information')
    for (let round = 1; round <= PROGRESS_FUSE_LIMIT; round += 1) {
      await auditTask(d, 'T1')
      state = await store.readState()
      if (round < PROGRESS_FUSE_LIMIT) {
        assert.equal(state?.tasks[0]?.status, 'IN_PROGRESS', 'a few identical rounds are not a fuse yet')
        assert.equal(state?.tasks[0]?.stall?.streak, round)
      }
    }
    assert.equal(state?.tasks[0]?.status, 'BLOCKED', 'an unchanged task blocks instead of spinning forever')
    const reason = state?.tasks[0]?.blocked?.reason ?? ''
    assert.match(reason, /连续 2 轮没有产生新东西/)
    assert.deepEqual(stopCopyProblemsOf(reason), [], `stop copy must stay human: ${reason}`)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'stall.paused'))
  })

  test('one real change resets stall.streak before the fuse can fire', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在 | a.ts',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'H1', taskId: 'T1', weight: 'heavy', spec: { kind: 'file_exists', path: 'missing.ts' }, enabled: true }],
    })).runId
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const d = { ...deps(cwd, runId, {}), cwd, runId, store }

    // Two identical audits: the streak grows to 1.
    await auditTask(d, 'T1')
    await auditTask(d, 'T1')
    const stalled = await store.readState()
    assert.equal(stalled?.tasks[0]?.stall?.streak, 1, 'two identical audits accumulate one repeat')
    const stalledHash = stalled?.tasks[0]?.stall?.diffHash
    assert.equal(typeof stalledHash, 'string')

    // A real change inside the declared scope is enough: the diff hash moves, so
    // the streak drops back to zero even though the probe still fails.
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'a.ts'), 'real work\n')
    await auditTask(d, 'T1')
    const after = await store.readState()
    assert.equal(after?.tasks[0]?.status, 'IN_PROGRESS', 'the task stays open, it is not a loop')
    assert.equal(after?.tasks[0]?.stall?.streak, 0, 'a changed byte resets the fuse')
    assert.notEqual(after?.tasks[0]?.stall?.diffHash, stalledHash)
  })

  test('a progressing run rolls the host goal round budget forward', async () => {
    const cwd = await repo()
    const runId = await preparedTwo(cwd)
    await writeFile(join(cwd, 'a.ts'), 'ok')
    const api = deps(cwd, runId, {
      goal: { phase: 'active', activation: 'armed', roundsStarted: 1800, maxGoalRounds: 2000 },
    })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const d = { ...api, cwd, runId, store }

    await auditTurn(d)

    assert.equal(api.views.goalEdits.length, 1, 'the low budget is extended once')
    assert.equal(api.views.goalEdits[0]?.maxGoalRounds, 3000, 'the next cap is the roll-over target')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string; from?: number; to?: number })
    const extended = events.find(event => event.type === 'goal.extended')
    assert.ok(extended !== undefined, 'the roll-over is auditable in the event log')
    assert.equal(extended?.from, 2000)
    assert.equal(extended?.to, 3000)
  })

  test('a paused run does not buy more rounds, while an active low-budget run does', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '把目标漂移修好', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      probes: [{ id: 'H1', taskId: 'T1', weight: 'heavy', spec: { kind: 'file_exists', path: 'missing.ts' }, enabled: true }],
    })).runId
    const api = deps(cwd, runId, { goal: { phase: 'active', activation: 'armed', roundsStarted: 1900, maxGoalRounds: 2000 } })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const d = { ...api, cwd, runId, store }

    // The run is still active and the budget is nearly gone, so the roll-over is
    // allowed: a long run must not die on the host's default cap.
    await auditTurn(d)
    assert.ok(api.views.goalEdits.length >= 1, 'an active low-budget run rolls its cap forward')
    const extended = api.views.goalEdits.at(-1)?.maxGoalRounds ?? 0
    assert.equal(extended, 3000, 'the cap grows by one step')

    // Drive identical rounds until the stall fuse pauses the run.
    for (let round = 0; round < PROGRESS_FUSE_LIMIT + 2; round += 1) await auditTurn(d)
    const paused = await store.readState()
    assert.equal(paused?.status, 'blocked', 'the fuse pauses the run')

    // From then on nothing may buy more rounds for it: a blocked run has no work
    // to pay for, and a human decides whether it continues.
    api.views.goalEdits.length = 0
    await auditTurn(d)
    assert.equal(api.views.goalEdits.length, 0, 'a paused run must not buy more rounds')
  })
})

describe('goal-supervisor rejection is visible in the next message', () => {
  // 该行为已在 v2 删除：任务级判官的证据窗口已删除

  test('a deterministic rejection is recorded on the ledger and shown in the next navigation message', async () => {
    const cwd = await repo()
    // The probe names a file nobody creates, so the acceptance rejects on check ③.
    const runId = await prepared(cwd, 'missing.ts')
    const attached = await attachRun(deps(cwd, runId, {}), cwd, runId)
    await attached.handler()

    const ledger = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    const last = ledger.tasks[0]?.lastAcceptance
    assert.equal(last?.passed, false)
    assert.equal(last?.reason, '探针未全部通过')
    assert.deepEqual(last?.missing, ['P1'], 'the probe id is what is missing')
    const message = renderNavigation(ledger, 'rejected')
    assert.match(message, /没过（T1）：探针未全部通过/)
    assert.match(message, /差这一项：P1/, '下一次醒来必须知道缺什么')
  })
})




describe('goal-supervisor loop: scope-approval skip (F4) & empty-stdout probe evidence (F5)', () => {
  test('F4: auto-approving a scope request on an unchanged workspace persists the widened scope without burning an evaluator attempt', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'a.ts', false)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    // Mirror the real T2 scenario: heavy passing probe on clean workspace + explicit scope ['a.ts'].
    await writeFile(join(store.root, 'probes', 'T1.json'), JSON.stringify({
      version: 1,
      taskId: 'T1',
      confirmedAt: Date.now(),
      probes: [{
        id: 'C1',
        taskId: 'T1',
        weight: 'heavy',
        spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
        enabled: true,
      }],
    }, null, 2))
    const initial = await store.readState()
    assert.ok(initial !== null)
    // 上面刚换掉的 `probes/<任务>.json` 属于冻结卡（R14-A）：发车之后再改它就是改卡，
    // 那一轮一条探针都不跑、也不会处理扩域申请。这条用例要测的是「申请刚批完、工作区还
    // 空的时侯静默 resume」，所以换过的定义必须**一起冻进台账**（种子与哈希同时更新），
    // 模拟「发车时就确认了 C1」。产品代码不为此让步。
    const frozenProbes: ProbeDef[] = [{
      id: 'C1',
      taskId: 'T1',
      weight: 'heavy',
      spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
      enabled: true,
    }]
    const probeSeed = probeSeedOf([{ taskId: 'T1', probes: frozenProbes }])
    await store.update({
      ...initial,
      probeSeed,
      goalHash: guardHashOf({
        goal: initial.goal,
        acceptance: initial.acceptance,
        discipline: initial.discipline,
        tasks: initial.taskTable ?? '',
        kinds: taskKindSeedOf(initial.tasks),
        probes: probeSeed,
      }),
      tasks: initial.tasks.map(t => (t.id === 'T1' ? { ...t, scope: ['a.ts'], probes: ['C1'], requiredProbes: ['C1'] } : t)),
    })
    await mkdir(join(store.root, 'requests'), { recursive: true })
    await writeFile(join(store.root, 'requests', 'scope-T1-1.json'), JSON.stringify({
      version: 1,
      id: 't1-widen',
      taskId: 'T1',
      requestedBy: 'main',
      reason: 'shared helper lives in b.ts',
      addedPaths: ['b.ts'],
      evidenceIds: [],
      requiresHuman: false,
      status: 'pending',
      createdAt: Date.now(),
    }, null, 2))

    let evaluatorCalls = 0
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => {
            evaluatorCalls += 1
            throw new Error('evaluator must not be called when scope was just approved on an empty workspace')
          },
        }
      },
    }
    const agent = { id: 'sess-f4', model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const after = await auditTurn({ ctx: ctx as never, agent: agent as never, cwd, runId, store })
    assert.ok(after !== null)
    const t1 = after.tasks.find(t => t.id === 'T1')
    assert.ok(t1 !== undefined)
    assert.equal(t1.status, 'IN_PROGRESS')
    assert.ok(t1.scope.includes('b.ts'), 'approved path must be merged into task scope')
    assert.equal(t1.scopeApprovedCount, 1)
    assert.equal(t1.attempts.length, 0, 'must not burn an attempt on empty workspace right after scope approval')
    assert.equal(evaluatorCalls, 0, 'must not invoke evaluator right after scope approval with zero edits and no claim')
  })

  test('F4 negative: auto-approving a scope request when in-scope files already changed still runs evaluation', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'a.ts')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const initial = await store.readState()
    assert.ok(initial !== null)
    await store.update({
      ...initial,
      tasks: initial.tasks.map(t => (t.id === 'T1' ? { ...t, scope: ['a.ts'] } : t)),
    })
    await writeFile(join(cwd, 'a.ts'), 'export const changed = 1\n')
    await mkdir(join(store.root, 'requests'), { recursive: true })
    await writeFile(join(store.root, 'requests', 'scope-T1-1.json'), JSON.stringify({
      version: 1,
      id: 't1-widen-dirty',
      taskId: 'T1',
      requestedBy: 'main',
      reason: 'need b.ts too',
      addedPaths: ['b.ts'],
      evidenceIds: [],
      requiresHuman: false,
      status: 'pending',
      createdAt: Date.now(),
    }, null, 2))

    let evaluatorCalls = 0
    const passReply = JSON.stringify({
      goal_hash: initial.goalHash, goal_alignment: 'aligned', verdict: 'pass',
      criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => {
            evaluatorCalls += 1
            return {
              config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 400 },
              stream: () => (async function* () {
                yield { type: 'text-delta', index: 0, text: passReply }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: passReply } }
              })(),
            }
          },
        }
      },
    }
    const agent = { id: 'sess-f4-neg', model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const after = await auditTurn({ ctx: ctx as never, agent: agent as never, cwd, runId, store })
    assert.ok(after !== null)
    assert.equal(evaluatorCalls, 1, 'real in-scope changes must still trigger evaluation even when scope was approved')
    assert.equal(after.tasks[0]?.status, 'DONE')
  })

  test('F5: a passing heavy probe with empty stdout/stderr still writes a deterministic evidence .log file', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'a.ts')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    // Replace T1 probes with a heavy command that exits 0 with completely empty stdout and stderr (like tsc --noEmit).
    await writeFile(join(store.root, 'probes', 'T1.json'), JSON.stringify({
      version: 1,
      taskId: 'T1',
      confirmedAt: Date.now(),
      probes: [{
        id: 'C1',
        taskId: 'T1',
        weight: 'heavy',
        spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
        enabled: true,
      }],
    }, null, 2))
    const initial = await store.readState()
    assert.ok(initial !== null)
    // R14-A：`probes/<任务>.json` 属于冻结卡。发车之后才改它 = 改卡，那一轮一条探针
    // 都不会跑；这条用例要测的是「沉默的重探针照样留证据」，所以改过的定义必须
    // **一起冻进台账**（种子与哈希同时更新），模拟「发车时就确认了 C1」。
    const frozenProbes: ProbeDef[] = [{
      id: 'C1',
      taskId: 'T1',
      weight: 'heavy',
      spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
      enabled: true,
    }]
    const probeSeed = probeSeedOf([{ taskId: 'T1', probes: frozenProbes }])
    await store.update({
      ...initial,
      probeSeed,
      goalHash: guardHashOf({
        goal: initial.goal,
        acceptance: initial.acceptance,
        discipline: initial.discipline,
        tasks: initial.taskTable ?? '',
        kinds: taskKindSeedOf(initial.tasks),
        probes: probeSeed,
      }),
      tasks: initial.tasks.map(t => (t.id === 'T1' ? { ...t, probes: ['C1'], requiredProbes: ['C1'] } : t)),
    })
    await writeFile(join(cwd, 'a.ts'), 'export const silentOk = true\n')

    const passReply = JSON.stringify({
      goal_hash: initial.goalHash, goal_alignment: 'aligned', verdict: 'pass',
      criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 400 },
            stream: () => (async function* () {
              yield { type: 'text-delta', index: 0, text: passReply }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: passReply } }
            })(),
          }),
        }
      },
    }
    const agent = { id: 'sess-f5', model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const after = await auditTurn({ ctx: ctx as never, agent: agent as never, cwd, runId, store })
    assert.ok(after !== null)
    const t1 = after.tasks.find(t => t.id === 'T1')
    assert.ok(t1 !== undefined)
    assert.equal(t1.probeResults.C1?.result, 'pass')
    assert.ok(t1.probeResults.C1?.evidenceId !== undefined, 'silent passing heavy probe must record an evidenceId')
    const ev = t1.evidence.find(item => item.probeId === 'C1')
    assert.ok(ev !== undefined, 'silent passing heavy probe must append an EvidenceRef')
    assert.equal(ev.exitCode, 0)
    const logText = await readFile(join(store.root, ev.path), 'utf8')
    assert.match(logText, /exit 0/, 'evidence log must contain exit status')
    assert.match(logText, /no stdout\/stderr/, 'evidence log must explicitly note empty output')
  })
})

// Round-2 review P1-1/P1-2/P1-3: the completion gate is a SAFETY gate, so every
// path that can write `completed` must re-run the review it skipped and must
// decide on the ledger it finds UNDER the lock, not on an earlier snapshot.
describe('goal-supervisor completion gate', () => {
  /** Three tasks, `milestoneEvery: 3`, every probe satisfiable on disk. */
  async function threeTaskRun(cwd: string): Promise<string> {
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 文件存在\nT2 | 二 | 文件存在\nT3 | 三 | 文件存在',
      milestoneEvery: 3,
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
    return runId
  }

  function tasksPathOf(cwd: string, runId: string): string {
    return join(cwd, 'docs', 'guard', runId, 'tasks.json')
  }

  /**
   * Reproduce a run whose last `finishTask` died between "last task DONE" and
   * "milestone reviewed": every task is DONE, the ledger is still `active`, and
   * no review report or `review.milestone` event exists.
   */
  async function markAllDoneWithoutReview(cwd: string, runId: string): Promise<void> {
    const path = tasksPathOf(cwd, runId)
    const state = JSON.parse(await readFile(path, 'utf8')) as GuardState
    await writeFile(path, JSON.stringify({
      ...state,
      tasks: state.tasks.map(task => ({
        ...task,
        status: 'DONE',
        probeResults: Object.fromEntries(task.requiredProbes.map(id => [id, { result: 'pass', at: 1 }])),
      })),
      activeTaskIds: [],
      status: 'active',
    }, null, 2), 'utf8')
  }

  /**
   * Append raw ledger events, byte-for-byte what the loop writes.
   *
   * `milestoneReviewRecorded` is defined by ORDER, so a fixture must be able to
   * reproduce "a verdict that a later `task.done`/`task.reopened` invalidated"
   * — impossible through the public API, which never rewrites history.
   */
  async function appendLedgerEvents(
    cwd: string,
    runId: string,
    events: readonly Record<string, unknown>[],
  ): Promise<void> {
    await mkdir(join(cwd, 'docs', 'guard', runId), { recursive: true })
    await appendFile(
      join(cwd, 'docs', 'guard', runId, 'state.jsonl'),
      events.map(event => `${JSON.stringify(event)}\n`).join(''),
      'utf8',
    )
  }

  /** The three completions a fully DONE table must have recorded. */
  function taskDoneEvents(): Record<string, unknown>[] {
    return ['T1', 'T2', 'T3'].map((taskId, index) => ({
      type: 'task.done', at: 1_700_000_000_000 + index, taskId, checkpointRef: `guard/g/T${String(index + 1)}`,
    }))
  }

  /** A periodic (non-final) review verdict for round 1, as the loop appends it. */
  function periodicReviewEvent(blocking: boolean): Record<string, unknown> {
    return {
      type: 'review.milestone',
      at: 1_700_000_001_000,
      round: 1,
      verdict: blocking ? 'fail' : 'pass',
      path: 'review/round-1.md',
      severity: blocking ? 'blocking' : 'pass',
      blocking,
    }
  }

  test('P1-1: a resumed all-DONE run runs the MISSING milestone review before completing', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    const api = deps(cwd, runId, { reviewers: ['pass'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'the skipped round-1 review must actually run')
    assert.equal(outcome?.status, 'completed', 'a passing review closes the run')
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review', 'round-1.md'), 'utf8')
    assert.match(report, /结论：pass/, 'the resumed review writes the same round-1 report')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; round?: number })
    assert.ok(events.some(event => event.type === 'review.milestone' && event.round === 1),
      'the resumed review is auditable in state.jsonl')
  })

  test('P1-1-negative: a run whose milestone review already ran is not reviewed twice', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // The review for round 1 really ran: its report is on disk AND its verdict is
    // in the ledger AFTER the last `task.done`. Only the completion write was
    // missing. A bare report file is deliberately NOT enough — see the P1 tests
    // below, where the same file exists for a failed, a rolled-back, and a
    // final-only history.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-1.md'), '# round 1\n结论：pass\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [...taskDoneEvents(), periodicReviewEvent(false)])
    const api = deps(cwd, runId, { reviewers: ['pass'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.equal(api.views.reviewerCalls, 0, 'a recorded review is never paid for twice')
    assert.equal(outcome?.status, 'completed')
  })

  test('P1-A: a FAILED milestone review plus its report is not a recorded pass', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // The crash window: `review/round-1.md` was written and the blocking verdict
    // was appended, then the process died before `persist(blocked)`.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-1.md'), '# round 1\n结论：fail\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [...taskDoneEvents(), periodicReviewEvent(true)])
    const api = deps(cwd, runId, { reviewers: ['fail'], block: () => {} })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'a failed review must be re-run, never read back as a pass')
    assert.notEqual(outcome?.status, 'completed', 'a failed review never completes the run')
    assert.equal(outcome?.status, 'active', 'the re-run failing review enters automatic repair')
    assert.equal(outcome?.reviewRework?.round, 1)
    assert.equal(outcome?.reviewRework?.attempt, 1)
  })

  test('P1-A-insufficient: an `insufficient` review event is never read back as a recorded pass', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // Old ledgers could record insufficient with blocking:false. On resume that
    // must still be re-reviewed instead of treated as an already-reviewed pass.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-1.md'), '# round 1\n结论：insufficient\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [
      ...taskDoneEvents(),
      {
        type: 'review.milestone', at: 1_700_000_001_000, round: 1, verdict: 'insufficient',
        path: 'review/round-1.md', severity: 'insufficient', blocking: false,
      },
    ])
    const api = deps(cwd, runId, { reviewers: ['insufficient'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'an insufficient verdict is not a recorded pass: the review runs again')
    assert.equal(outcome?.status, 'blocked', 'a re-run insufficient review blocks completion')
    assert.equal(outcome?.reviewRework, undefined)
  })

  test('P1-B: a pass recorded before a human rollback and repair is stale', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // pass → human rollback of T3 → T3 done again. The old report is still on
    // disk and still says pass, but it describes the code BEFORE the repair.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-1.md'), '# round 1\n结论：pass\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [
      ...taskDoneEvents(),
      periodicReviewEvent(false),
      { type: 'task.reopened', at: 1_700_000_002_000, taskId: 'T3', reason: '人工回滚' },
      { type: 'task.done', at: 1_700_000_003_000, taskId: 'T3', checkpointRef: 'guard/g/T3' },
    ])
    const api = deps(cwd, runId, { reviewers: ['pass'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'the repaired code must be reviewed again')
    assert.equal(outcome?.status, 'completed', 'a fresh passing review closes the run')
  })

  test('P1-C: a FINAL review does not answer for the periodic review of the same round', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // `round-final-1` and periodic `round-1` both carry `round: 1` (the completed
    // count), so only the `final` marker can keep them apart.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-final-1.md'), '# final\n结论：pass\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [
      ...taskDoneEvents(),
      {
        type: 'review.milestone',
        at: 1_700_000_001_000,
        round: 1,
        verdict: 'pass',
        path: 'review/round-final-1.md',
        severity: 'pass',
        blocking: false,
        final: true,
      },
    ])
    const api = deps(cwd, runId, { reviewers: ['pass'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'the periodic round-1 review has not run yet')
    assert.equal(outcome?.status, 'completed')
  })

  test('P1-C-negative: a final review WITHOUT the marker is still excluded by its path', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    // Ledgers written before the `final` field existed must be readable too.
    await mkdir(join(cwd, 'docs', 'guard', runId, 'review'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'guard', runId, 'review', 'round-final-1.md'), '# final\n结论：pass\n', 'utf8')
    await appendLedgerEvents(cwd, runId, [
      ...taskDoneEvents(),
      {
        type: 'review.milestone',
        at: 1_700_000_001_000,
        round: 1,
        verdict: 'pass',
        path: 'review/round-final-1.md',
        severity: 'pass',
        blocking: false,
      },
    ])
    const api = deps(cwd, runId, { reviewers: ['pass'] })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    const outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'a legacy final event is not a periodic review either')
    assert.equal(outcome?.status, 'completed')
  })

  test('P1-1: the resumed review is a GATE — a failing panel blocks the run instead of completing it', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    const blocks: { code: string; message: string }[] = []
    let completed = 0
    const api = deps(cwd, runId, {
      reviewers: ['fail'],
      block: reason => { blocks.push(reason) },
      complete: () => { completed += 1 },
    })
    const store = new GuardStore(join(cwd, 'docs/guard', runId))

    let outcome = await auditTurn({ ...api, cwd, runId, store })

    assert.ok(api.views.reviewerCalls > 0, 'the review runs before any completion write')
    assert.equal(outcome?.status, 'active', 'the first failed review goes back for repair, never completes')
    assert.equal(outcome?.reviewRework?.round, 1)
    assert.equal(completed, 0, 'a failed review never completes the host goal')
    for (let i = 0; i < MILESTONE_REWORK_LIMIT && outcome?.reviewRework !== undefined; i += 1) {
      outcome = await auditTurn({ ...api, cwd, runId, store })
    }
    assert.equal(outcome?.status, 'blocked')
    assert.match(outcome?.goalBlocked ?? '', /里程碑审阅未通过（第 1 轮）/)
    assert.equal(completed, 0, 'a failed review never completes the host goal')
    const after = JSON.parse(await readFile(tasksPathOf(cwd, runId), 'utf8')) as GuardState
    assert.equal(after.status, 'blocked', 'the ledger records the block, never `completed`')
    assert.equal(blocks.length, 1)
  })

  test('P1-2: a rollback that lands before the completion write wins over it', async () => {
    const cwd = await repo()
    const runId = await threeTaskRun(cwd)
    await markAllDoneWithoutReview(cwd, runId)
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let completed = 0
    let injected = false
    // The completion gate decides inside the store lock: a rollback committed by
    // another writer between this audit's snapshot and its lock must survive.
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: (state: GuardState) => unknown): Promise<GuardState | null> => {
            if (!injected) {
              injected = true
              const current = await target.readState()
              if (current !== null) {
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T3' ? { ...task, status: 'IN_PROGRESS' } : task),
                })
              }
            }
            return await target.mutate(apply as never)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    const api = deps(cwd, runId, { reviewers: ['pass'], complete: () => { completed += 1 } })

    const outcome = await auditTurn({ ...api, cwd, runId, store: racing })

    assert.equal(outcome?.status, 'active', 'the gate must not overwrite the concurrent rollback')
    assert.equal(outcome?.tasks.find(task => task.id === 'T3')?.status, 'IN_PROGRESS')
    assert.equal(completed, 0, 'a run the rollback reopened never completes the host goal')
    const after = await real.readState()
    assert.equal(after?.status, 'active')
    assert.equal(after?.tasks.find(task => task.id === 'T3')?.status, 'IN_PROGRESS')
  })

  test('P1-3: an empty task table is stuck, never completed', async () => {
    const cwd = await repo()
    const runId = await preparedTwo(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const initial = await store.readState()
    assert.ok(initial !== null)
    await store.update({ ...initial, tasks: [], activeTaskIds: [] })
    const blocks: { code: string; message: string }[] = []
    let completed = 0
    const api = deps(cwd, runId, { block: reason => { blocks.push(reason) }, complete: () => { completed += 1 } })

    const outcome = await auditTask({ ...api, cwd, runId, store })

    assert.equal(outcome?.status, 'blocked', 'an empty table cannot be `completed`')
    assert.match(outcome?.goalBlocked ?? '', /任务表为空/)
    assert.equal(completed, 0, 'nothing is completed for a run with no tasks')
    const after = await store.readState()
    assert.equal(after?.status, 'blocked')
    assert.equal(blocks.length, 1)
  })
})

// review-execution 复审（2026-12-17）成立项：返工重验 / 视觉缺失 / 回退清闸门 /
// 并发合并按值比较 / 审计事件可追溯。每个正例都配一条会抓住旧实现的负例。
describe('goal-supervisor review-execution fixes', () => {
  test('P1-1: rework verifyOnly re-runs a sibling task heavy probe and refuses the broken build', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 构建 | 通过\nT2 | 收尾 | 通过',
      enforcement: 'enforce',
      milestoneEvery: 2,
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        {
          id: 'H1', taskId: 'T1', weight: 'heavy',
          spec: {
            kind: 'command', cmd: process.execPath,
            args: ['-e', "const fs=require('fs'); process.exit(fs.readFileSync('b.ts','utf8').includes('good')?0:1)"],
          },
          enabled: true,
        },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'good')
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T1', 'T2'])
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['实现不符'], defects: [{ kind: 'functional', detail: '构建行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const reworking = await store.readState()
    assert.equal(reworking?.reviewRework?.attempt, 1)
    assert.deepEqual([...(reworking?.reviewRework?.taskIds ?? [])].sort(), ['T1', 'T2'])
    const eventsBefore = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type?: string; probeId?: string })
    const h1Before = eventsBefore.filter(event => event.type === 'probe.run' && event.probeId === 'H1').length
    // 返工只改 T2 的写域（b.ts），把 T1 的 heavy 构建探针弄坏；T1 的 scope 指纹没动。
    await writeFile(join(cwd, 'b.ts'), 'bad')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const held = await store.readState()
    assert.equal(held?.status, 'active', 'a broken sibling build must not complete the run')
    assert.ok(held?.reviewRework !== undefined, 'the rework state is kept for the failed deterministic re-check')
    assert.equal(held?.reviewRework?.attempt, 2, 'the failed verifyOnly counts as a rework round')
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /返工后确定性验收未通过/)
    assert.match(held?.reviewRework?.defects.join('\n') ?? '', /探针未全部通过/)
    assert.equal((await run('git', ['show', 'HEAD:b.ts'], { cwd })).stdout, 'good',
      'the broken build was not committed as a passing repair')
    const eventsAfter = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    const h1After = eventsAfter.filter(event => event.type === 'probe.run' && event.probeId === 'H1').length
    assert.ok(h1After > h1Before, 'verifyOnly re-ran the heavy probe even though T1 scope did not move')
    const lastRework = eventsAfter.filter(event => event.type === 'review.rework').at(-1) as
      | { defects?: string[] }
      | undefined
    assert.ok(Array.isArray(lastRework?.defects)
      && lastRework.defects.some(detail => detail.includes('返工后确定性验收未通过')),
    'review.rework event records the verifyOnly failure reason (P3-2)')
    const rejected = eventsAfter.filter(event => event.type === 'acceptance.rejected').at(-1) as
      | { taskId?: string; reason?: string; missing?: string[] }
      | undefined
    assert.equal(rejected?.taskId, 'T1')
    assert.equal(rejected?.reason, '探针未全部通过')
    assert.ok(rejected?.missing?.includes('H1'), 'acceptance.rejected carries the failed probe id')

    // 正例：恢复共享构建产物后，返工重审通过并提交修复。
    await writeFile(join(cwd, 'b.ts'), 'good-fixed')
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(done?.reviewRework, undefined)
    assert.equal((await run('git', ['show', 'HEAD:b.ts'], { cwd })).stdout, 'good-fixed')
  })

  test('P1-2: fail + process-only defects + green probes still blocks when required visual evidence is missing', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '首页改版', acceptance: '页面截图无错位', discipline: '先验证再交付',
      tasks: 'T1 | 首页改版 | 页面截图无错位',
      milestoneEvery: 1,
      visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
      scopes: { T1: ['docs/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'docs/note.md' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'docs'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'note.md'), 'note')
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const fake = deps(cwd, runId, {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      }),
      visual: true,
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'blocked', 'missing visual evidence must block even when the text verdict is fail/process-only')
    assert.equal(state.reviewGate?.outcome, 'insufficient')
    assert.equal(state.goalBlockKind, 'milestone')
    assert.equal(completed, 0)
    assert.equal(blocks.length, 1)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string; severity?: string; blocking?: boolean; reason?: string })
    const review = events.find(event => event.type === 'review.milestone')
    assert.equal(review?.verdict, 'insufficient')
    assert.equal(review?.severity, 'insufficient')
    assert.equal(review?.blocking, true)
    assert.match(review?.reason ?? '', /视觉验收缺少可用取证/)
    const report = await readFile(join(cwd, 'docs/guard', runId, 'review/round-1.md'), 'utf8')
    assert.match(report, /结论：insufficient/)
    assert.match(report, /不可用原因/)
  })

  test('P1-2 positive: fail + process-only defects + green probes stays advisory when visual evidence is available', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: '首页改版', acceptance: '首页截图无错位', discipline: '先验证再交付',
      tasks: 'T1 | 首页改版 | 首页截图无错位',
      milestoneEvery: 1,
      visual: { enabled: true, route: { provider: 'vision', model: 'eyes' } },
      scopes: { T1: ['docs/**'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'docs/note.md' }, enabled: true }],
    })).runId
    await mkdir(join(cwd, 'docs', 'uat'), { recursive: true })
    await writeFile(join(cwd, 'docs', 'note.md'), 'note')
    await writeFile(join(cwd, 'docs', 'uat', 'home.png'), PNG)
    let completed = 0
    const blocks: { code: string; message: string }[] = []
    const fake = deps(cwd, runId, {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      }),
      visual: true,
      complete: () => { completed += 1 },
      block: reason => blocks.push(reason),
    })
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const state = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(state.status, 'completed', 'with real visual evidence a process-only fail stays advisory')
    assert.equal(completed, 1)
    assert.equal(blocks.length, 0)
    assert.ok(fake.views.witnessCalls >= 1, 'the witness really inspected the screenshot')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string; severity?: string; blocking?: boolean })
    const review = events.find(event => event.type === 'review.milestone')
    assert.equal(review?.verdict, 'fail')
    assert.equal(review?.severity, 'advisory')
    assert.equal(review?.blocking, false)
  })

  test('P1-3: final acceptance fail -> rollback reopens DONE task -> redo -> pass -> completed', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 文件存在',
      milestoneEvery: 3,
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['主路径不通'], defects: [{ kind: 'functional', detail: '点击后不跳转' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    for (let i = 0; i < MILESTONE_REWORK_LIMIT + 2; i += 1) {
      const current = await store.readState()
      if (current?.status === 'blocked') break
      await attached.handler()
    }
    const blocked = await store.readState()
    assert.equal(blocked?.status, 'blocked')
    assert.equal(blocked?.reviewGate?.outcome, 'fail')
    assert.equal(blocked?.reviewGate?.final, true)
    assert.equal(blocked?.goalBlockKind, 'milestone')
    // 旧人工放行凭据也要在重开时失效。
    await store.mutate(current => ({
      state: {
        ...current,
        milestoneOverride: {
          round: blocked?.reviewGate?.round ?? 1,
          final: true,
          at: Date.now(),
          reason: '旧放行',
          tasks: [],
          taskCount: current.tasks.length,
        },
      },
    }))
    const rolled = await rollbackRun({ cwd, runId })
    assert.equal(rolled.ok, true)
    if (!rolled.ok) return
    assert.equal(rolled.report.taskId, 'T1')
    const afterRollback = await store.readState()
    assert.equal(afterRollback?.status, 'active')
    assert.equal(afterRollback?.reviewGate, undefined, 'rollback clears the stale review gate')
    assert.equal(afterRollback?.milestoneOverride, undefined, 'rollback clears the stale override')
    assert.equal(afterRollback?.tasks.find(task => task.id === 'T1')?.status, 'TODO')
    // 重做并通过审阅：完成闸门不能再被旧 reviewGate 拦住。
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed', 'a reworked and re-reviewed run must be able to complete')
    assert.equal(done?.reviewGate, undefined)
    assert.equal(done?.reviewRework, undefined)
    assert.equal(typeof done?.completedAt, 'number')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string })
    assert.ok(events.some(event => event.type === 'review.milestone' && event.verdict === 'pass'))
    assert.ok(!events.some(event => event.type === 'review.overridden'), 'the old override must not skip the new review')
  })

  test('P2-1: rework re-review preserves concurrent scope widening, model switch and subagent update', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, scope: [...task.scope, 'extra.ts'], scopeApprovedCount: 1 }
                    : task),
                  evaluator: { provider: 'p-live', model: 'm-live' },
                  subagents: [{
                    name: 'worker', purpose: '并行子任务', status: 'running', startedAt: Date.now(),
                  }],
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true)
    const after = await real.readState()
    assert.equal(after?.reviewRework, undefined, 'the review conclusion is applied despite concurrent writes')
    assert.equal(after?.status, 'completed')
    const t1 = after?.tasks.find(task => task.id === 'T1')
    assert.ok(t1?.scope.includes('extra.ts'), 'the concurrent scope widening survives the review write')
    assert.equal(t1?.scopeApprovedCount, 1)
    assert.deepEqual(after?.evaluator, { provider: 'p-live', model: 'm-live' }, 'the model switch survives')
    assert.equal(after?.subagents?.length, 1, 'the subagent ledger update survives')
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'the passing rework still records its commit')
  })

  test('P2-1 conflict: a concurrent human rollback during rework re-review wins and no commit.done is appended', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                  reviewRework: undefined,
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true)
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', 'the rollback wins over the stale review snapshot')
    assert.equal(after?.reviewRework, undefined)
    assert.equal(after?.status, 'active')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'a conflicted review write must not append the rework commit.done side effect')
  })

  test('P1-1: periodic insufficient → ordinary resume keeps pending re-review and blocks later batches until it passes', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过\nT3 | 三 | 通过',
      milestoneEvery: 2,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    let completed = 0
    const hooks: LoopHooks = {
      reviewers: ['insufficient'],
      reviewerPayload: JSON.stringify({ verdict: 'insufficient', reasons: ['审阅模型超时'], defects: [] }),
      complete: () => { completed += 1 },
    }
    const fakeDeps = deps(cwd, runId, hooks)
    const attached = await attachRun(fakeDeps, cwd, runId)
    await attached.handler() // T1 DONE
    await attached.handler() // T2 DONE → 第 1 轮周期审阅
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const blocked = await store.readState()
    assert.equal(blocked?.tasks.find(task => task.id === 'T2')?.status, 'DONE')
    assert.equal(blocked?.status, 'blocked')
    assert.equal(blocked?.reviewGate?.outcome, 'insufficient')
    assert.equal(blocked?.reviewGate?.round, 1)
    assert.equal(blocked?.reviewGate?.final, false)
    assert.equal(blocked?.tasks.find(task => task.id === 'T3')?.status, 'TODO')

    // 普通继续（不带 override）：必须保留「这一轮还没重审」的标记。
    const resumed = await resumeBlockedRun(store)
    assert.equal(resumed.ok, true)
    const pending = await store.readState()
    assert.equal(pending?.status, 'active')
    assert.equal(pending?.reviewGate?.outcome, 'insufficient', 'ordinary resume keeps the pending re-review marker')
    assert.equal(pending?.reviewGate?.round, 1)
    assert.equal(pending?.reviewGate?.final, false)
    assert.equal(pending?.milestoneOverride, undefined, 'ordinary resume must not record an override')

    // 审阅仍不可用：下一回合必须先重审原批次（第 1 轮），T3 不得被调度，运行不得 completed。
    const callsBeforeResume = fakeDeps.views.reviewerCalls
    await attached.handler()
    const stillBlocked = await store.readState()
    assert.equal(fakeDeps.views.reviewerCalls > callsBeforeResume, true, 'the original batch must be re-reviewed')
    assert.equal(stillBlocked?.status, 'blocked', 'an unproven batch can never complete the run')
    assert.equal(stillBlocked?.reviewGate?.outcome, 'insufficient')
    assert.equal(stillBlocked?.tasks.find(task => task.id === 'T3')?.status, 'TODO',
      'no later task is scheduled before the original batch passes')
    assert.equal(completed, 0)

    // 再次普通继续，审阅恢复：只有重审通过才清标记，剩余任务留给后续回合。
    const resumedAgain = await resumeBlockedRun(store)
    assert.equal(resumedAgain.ok, true)
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({ verdict: 'pass', reasons: ['已恢复'], defects: [] })
    const callsBeforePass = fakeDeps.views.reviewerCalls
    await attached.handler()
    const passedBatch = await store.readState()
    assert.equal(fakeDeps.views.reviewerCalls > callsBeforePass, true, 'passing re-review runs the same original batch')
    assert.equal(passedBatch?.status, 'active')
    assert.equal(passedBatch?.reviewGate, undefined, 'the pending marker clears only after the re-review passed')
    assert.equal(passedBatch?.reviewRework, undefined)
    assert.equal(passedBatch?.tasks.find(task => task.id === 'T3')?.status, 'TODO')

    // 后续任务完成后，最终收口仍要真实过审才 completed。
    await writeFile(join(cwd, 'c.ts'), 'c')
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T3'])
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(completed, 1)
  })

  test('P2-1: a human rollback that wins the lock before the rework commit never lands in HEAD', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fakeDeps = deps(cwd, runId, hooks)
    const attached = await attachRun(fakeDeps, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            // 返工重审的 verifyOnly 阶段会把探针结果与 probe.run 事件一起落锁：
            // 在通过审阅、即将 commitPaths 之前模拟人工回退已在锁内获胜。
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                  reviewRework: undefined,
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fakeDeps, cwd, runId, store: racing })
    assert.equal(injected, true, 'the rollback injection point was reached')
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', 'the human rollback wins')
    assert.equal(after?.reviewRework, undefined)
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /^a\s*$/, 'the old rework must not overwrite HEAD')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'no rework commit.done after the conflicting rollback')
    const log = await run('git', ['log', '--oneline'], { cwd })
    assert.doesNotMatch(log.stdout, /review round-1 rework/, 'no orphan rework commit in history')
  })

  test('P2-1: a rollback winning the lock after the rework commit is detected and the commit is undone', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fakeDeps = deps(cwd, runId, hooks)
    const attached = await attachRun(fakeDeps, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    const hookFiles = await installPostCommitHook(cwd)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            // 预检通过、提交落地之后、清态写锁之前，人工回退赢下台账锁。
            if (!injected && existsSync(hookFiles.headAfter)) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                  reviewRework: undefined,
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fakeDeps, cwd, runId, store: racing })
    assert.equal(injected, true, 'the rollback injection point was reached')
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', 'the human rollback wins')
    assert.equal(after?.reviewRework, undefined)
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /^a\s*$/, 'the post-commit conflict undoes the rework commit')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'no rework commit.done after the conflicting rollback')
    const log = await run('git', ['log', '--oneline'], { cwd })
    assert.doesNotMatch(log.stdout, /review round-1 rework/, 'the orphan rework commit is not in history')
  })

  /**
   * 装 post-commit hook 记下返工提交的 sha：测试据此在提交创建之后、
   * 清态落锁之前注入并发人工回退（命中撤销分支，而不是提交前预检）。
   */
  async function installPostCommitHook(cwd: string): Promise<{ readonly headAfter: string }> {
    const hookDir = join(cwd, '.git', 'hooks')
    await mkdir(hookDir, { recursive: true })
    const headAfter = join(cwd, '.rework-commit-head')
    await writeFile(
      join(hookDir, 'post-commit'),
      `#!/bin/sh\nprintf '%s' "$(git rev-parse HEAD)" > "${headAfter}"\n`,
      'utf8',
    )
    await chmod(join(hookDir, 'post-commit'), 0o755)
    return { headAfter }
  }

  /**
   * 用 PATH 上的 git shim 把「并发提交」精确插在 priorHead 读取之后、commitPaths
   * 之前：第一次 git rev-parse HEAD 仍返回旧 HEAD，但同时把真实 HEAD 前进到并发提交。
   */
  async function withStaleHeadGit(
    cwd: string,
    runWith: () => Promise<void>,
  ): Promise<{ readonly concurrentSha: string }> {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const shimRoot = await mkdtemp(join(tmpdir(), 'guard-git-shim-'))
    roots.push(shimRoot)
    const binDir = join(shimRoot, 'bin')
    await mkdir(binDir, { recursive: true })
    const concurrentSha = join(shimRoot, 'concurrent.sha')
    const triggered = join(shimRoot, 'triggered')
    const script = [
      '#!/bin/sh',
      'set -e',
      `if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ] && [ ! -f "${triggered}" ]; then`,
      `  old="$("${realGit}" rev-parse HEAD)"`,
      `  tree="$("${realGit}" rev-parse "$old^{tree}")"`,
      `  c="$(echo concurrent | "${realGit}" commit-tree "$tree" -p "$old")"`,
      `  "${realGit}" update-ref HEAD "$c" "$old"`,
      `  printf '%s' "$c" > "${concurrentSha}"`,
      `  : > "${triggered}"`,
      '  printf "%s\n" "$old"',
      '  exit 0',
      'fi',
      `exec "${realGit}" "$@"`,
      '',
    ].join('\n')
    const shim = join(binDir, 'git')
    await writeFile(shim, script, 'utf8')
    await chmod(shim, 0o755)
    const oldPath = process.env.PATH ?? ''
    process.env.PATH = `${binDir}:${oldPath}`
    try {
      await runWith()
    } finally {
      process.env.PATH = oldPath
    }
    return { concurrentSha }
  }

  /**
   * 让提交创建之后紧跟的那次 `git rev-parse HEAD` 失败：commitPaths 因此返回
   * { created: true, sha: null }，调用方把 sha 归一成空串。用来覆盖「返工提交已创建
   * 但 SHA 缺失」时冲突撤销路径的可追溯事件（P3-2 r6）。
   */
  async function withHeadReadFailureAfterCommit(cwd: string, runWith: () => Promise<void>): Promise<void> {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const shimRoot = await mkdtemp(join(tmpdir(), 'guard-git-head-fail-'))
    roots.push(shimRoot)
    const binDir = join(shimRoot, 'bin')
    await mkdir(binDir, { recursive: true })
    const flag = join(shimRoot, 'after-commit')
    const script = [
      '#!/bin/sh',
      'if [ "$1" = "commit" ]; then',
      '  "' + realGit + '" "$@"',
      '  code=$?',
      '  : > "' + flag + '"',
      '  exit $code',
      'fi',
      'if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ] && [ -f "' + flag + '" ]; then',
      '  rm -f "' + flag + '"',
      '  exit 128',
      'fi',
      'exec "' + realGit + '" "$@"',
      '',
    ].join('\n')
    const shim = join(binDir, 'git')
    await writeFile(shim, script, 'utf8')
    await chmod(shim, 0o755)
    const oldPath = process.env.PATH ?? ''
    process.env.PATH = binDir + ':' + oldPath
    try {
      await runWith()
    } finally {
      process.env.PATH = oldPath
    }
  }

  function conflictRollbackProxy(real: GuardStore, ready: () => boolean): {
    readonly store: GuardStore
    readonly state: { injected: boolean }
  } {
    const state = { injected: false }
    const store = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!state.injected && ready()) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                state.injected = true
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                  reviewRework: undefined,
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    return { store, state }
  }

  test('P2-2: priorHead 读取后插入并发提交，冲突撤销不得丢弃并发提交', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{
        id: 'H1', taskId: 'T1', weight: 'heavy',
        spec: {
          kind: 'command', cmd: process.execPath,
          args: ['-e', "const fs=require('fs'); process.exit(fs.readFileSync('a.ts','utf8').includes('good')?0:1)"],
        },
        enabled: true,
      }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    const baseHead = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await writeFile(join(cwd, 'a.ts'), 'good-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    const hookFiles = await installPostCommitHook(cwd)
    const racing = conflictRollbackProxy(real, () => existsSync(hookFiles.headAfter))
    const { concurrentSha } = await withStaleHeadGit(cwd, async () => {
      await auditTurn({ ...fake, cwd, runId, store: racing.store })
    })
    assert.equal(racing.state.injected, true, 'the conflict rollback injection point was reached')
    const concurrent = (await readFile(concurrentSha, 'utf8')).trim()
    const reworkHead = (await readFile(hookFiles.headAfter, 'utf8')).trim()
    assert.equal(concurrent.length, 40, 'the concurrent commit really landed')
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const ancestor = await run('git', ['merge-base', '--is-ancestor', concurrent, 'HEAD'], { cwd })
      .then(() => 0, () => 1)
    assert.equal(ancestor, 0, 'the concurrent commit must remain in HEAD history, not be discarded')
    const reworkReachable = await run('git', ['merge-base', '--is-ancestor', reworkHead, 'HEAD'], { cwd })
      .then(() => 0, () => 1)
    assert.equal(reworkReachable, 1, 'the conflicting rework commit must no longer be reachable from HEAD')
    assert.equal(head, concurrent, 'undo moves HEAD back to the rework commit direct parent (the concurrent commit)')
    assert.notEqual(head, baseHead, 'HEAD keeps the concurrent commit instead of resetting to priorHead')
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /^good\s*$/,
      'the undone rework change is reverted while the concurrent tree stays')
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', 'the human rollback still wins the ledger')
    assert.equal(after?.reviewRework, undefined)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string; message?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'the conflicting rework still records no commit.done')
    assert.ok(!events.some(event => event.type === 'commit.failed' && event.message?.includes(reworkHead) === true),
      'a successful atomic undo records no leftover-commit conflict event')
  })

  test('P2-2 negative: HEAD 已前进时无法安全撤销，必须落可追溯冲突事件并保留旧提交', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'good-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    const hookFiles = await installPostCommitHook(cwd)
    let injected = false
    let observedReworkHead = ''
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected && existsSync(hookFiles.headAfter)) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                observedReworkHead = (await readFile(hookFiles.headAfter, 'utf8')).trim()
                // 返工提交落盘之前，另一条并发提交接在它上面：HEAD 已前进，
                // 撤销无法安全移动 HEAD，旧返工提交仍留在历史里。
                await run('git', ['commit', '--allow-empty', '-m', 'concurrent after rework'], { cwd })
                const latest = await target.readState()
                assert.ok(latest !== null)
                await target.update({
                  ...latest,
                  tasks: latest.tasks.map(task => task.id === 'T1'
                    ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                    : task),
                  doneOrder: (latest.doneOrder ?? []).filter(id => id !== 'T1'),
                  reviewRework: undefined,
                  updatedAt: latest.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true, 'the post-commit conflict injection point was reached')
    const reworkHead = observedReworkHead
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    assert.notEqual(head, reworkHead, 'HEAD advanced past the rework commit')
    const reworkReachable = await run('git', ['merge-base', '--is-ancestor', reworkHead, 'HEAD'], { cwd })
      .then(() => 0, () => 1)
    assert.equal(reworkReachable, 0, 'the un-undone rework commit remains reachable from HEAD')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string; message?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'the conflicting rework is never recorded as commit.done')
    assert.ok(events.some(event => event.type === 'commit.failed' && event.message?.includes(reworkHead) === true),
      'the failed undo must leave a traceable conflict event naming the leftover commit')
  })

  test('P2-2 positive: 父提交就是 priorHead 时，提交后冲突仍可安全撤销返工提交', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    const baseHead = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    const hookFiles = await installPostCommitHook(cwd)
    const racing = conflictRollbackProxy(real, () => existsSync(hookFiles.headAfter))
    await auditTurn({ ...fake, cwd, runId, store: racing.store })
    assert.equal(racing.state.injected, true, 'the post-commit conflict injection point was reached')
    const reworkHead = (await readFile(hookFiles.headAfter, 'utf8')).trim()
    assert.notEqual(reworkHead, baseHead, 'the rework commit was really created')
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    assert.equal(head, baseHead, 'with parent == priorHead the rework commit is safely undone')
    const reachable = await run('git', ['merge-base', '--is-ancestor', reworkHead, 'HEAD'], { cwd })
      .then(() => 0, () => 1)
    assert.equal(reachable, 1, 'the undone rework commit is no longer in HEAD history')
    const show = await run('git', ['show', 'HEAD:a.ts'], { cwd })
    assert.match(show.stdout, /^a\s*$/, 'the reworked change was reverted')
  })

  test('P3-2 r6: 返工提交 created=true 但 sha 缺失 → 冲突时落 commit.failed(missing-sha)，不写 commit.done', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                const subject = await run('git', ['log', '-1', '--format=%s'], { cwd })
                  .then(result => result.stdout.trim(), () => '')
                if (subject.includes('review round-1 rework')) {
                  injected = true
                  await target.update({
                    ...current,
                    tasks: current.tasks.map(task => task.id === 'T1'
                      ? { ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined }
                      : task),
                    doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T1'),
                    reviewRework: undefined,
                    updatedAt: current.updatedAt + 1,
                  })
                }
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await withHeadReadFailureAfterCommit(cwd, async () => {
      await auditTurn({ ...fake, cwd, runId, store: racing })
    })
    assert.equal(injected, true, '返工提交落地后、清态写锁前注入了人工回退冲突')
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', '人工回退获胜')
    assert.equal(after?.reviewRework, undefined, '旧返工态不残留')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string; message?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      'sha 缺失的冲突返工提交不得写 commit.done')
    assert.ok(events.some(event => event.type === 'commit.failed' && event.message?.includes('missing-sha') === true),
      'created=true 且 sha 为空时必须落可追溯的 commit.failed（missing-sha），不能静默跳过')
  })

  test('P3-2: 返工成功清态后 tasks.json 的探针时间与证据引用和 probe.run 事件一致', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{
        id: 'H1', taskId: 'T1', weight: 'heavy',
        spec: {
          kind: 'command', cmd: process.execPath,
          args: ['-e', "const fs=require('fs'); process.exit(fs.readFileSync('a.ts','utf8').includes('good')?0:1)"],
        },
        enabled: true,
      }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const reworking = await store.readState()
    assert.equal(reworking?.reviewRework?.attempt, 1)
    const beforeTask = reworking?.tasks.find(task => task.id === 'T1')
    const beforeProbe = beforeTask?.probeResults.H1
    assert.ok(beforeTask !== undefined && beforeProbe !== undefined, 'initial audit recorded H1')
    await new Promise(resolve => setTimeout(resolve, 5))
    await writeFile(join(cwd, 'a.ts'), 'good-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const done = await store.readState()
    assert.equal(done?.status, 'completed')
    assert.equal(done?.reviewRework, undefined)
    const task = done?.tasks.find(item => item.id === 'T1')
    const probe = task?.probeResults.H1
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; probeId?: string; at?: number; taskId?: string })
    const probeEvents = events.filter(event => event.type === 'probe.run' && event.taskId === 'T1' && event.probeId === 'H1')
    const lastEvent = probeEvents.at(-1)
    assert.ok(probe !== undefined && lastEvent?.at !== undefined, 'rework rerun recorded a new probe.run event and result')
    assert.equal(probe.result, 'pass')
    assert.ok(probe.at > (beforeProbe.at), 'probeResults timestamp is updated after rework verification')
    assert.equal(probe.at, lastEvent.at, 'probeResults timestamp matches the persisted probe.run event')
    assert.equal(probe.evidenceId, `probe-H1-${lastEvent.at}`, 'probeResults points at the fresh evidence ref')
    const evidence = task?.evidence.find(ref => ref.id === probe.evidenceId)
    assert.ok(evidence !== undefined, 'the new evidence ref is merged into the task evidence list')
    assert.equal(evidence.at, lastEvent.at)
    assert.equal(evidence.probeId, 'H1')
    assert.ok(existsSync(join(cwd, 'docs/guard', runId, evidence.path)), 'the referenced evidence file exists on disk')
    assert.ok((task?.lastEvalAt ?? 0) > (beforeTask.lastEvalAt ?? 0), 'lastEvalAt is updated after rework verification')
    assert.notEqual(task?.lastEvalScopeHash, beforeTask.lastEvalScopeHash, 'lastEvalScopeHash reflects the reworked scope')
    const commitDone = events.filter(event => event.type === 'commit.done').at(-1)
    assert.ok((done?.updatedAt ?? 0) >= (lastEvent.at ?? 0),
      'verifyOnly 完成后的清态 updatedAt 不得早于 probe.run.at')
    assert.ok((commitDone?.at ?? 0) >= (lastEvent.at ?? 0),
      'verifyOnly 完成后的 commit.done 时间不得早于 probe.run.at')
  })

  test('P3-2 failure: 返工确定性验收失败时 tasks.json 同样记录实际探针结果与证据引用', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{
        id: 'H1', taskId: 'T1', weight: 'heavy',
        spec: {
          kind: 'command', cmd: process.execPath,
          args: ['-e', "const fs=require('fs'); process.exit(fs.readFileSync('a.ts','utf8').includes('good')?0:1)"],
        },
        enabled: true,
      }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const reworking = await store.readState()
    const beforeTask = reworking?.tasks.find(task => task.id === 'T1')
    const beforeProbe = beforeTask?.probeResults.H1
    assert.ok(beforeTask !== undefined && beforeProbe !== undefined)
    await new Promise(resolve => setTimeout(resolve, 5))
    await writeFile(join(cwd, 'a.ts'), 'bad')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    await attached.handler()
    const held = await store.readState()
    assert.equal(held?.status, 'active', 'failed deterministic re-check keeps the run active')
    assert.ok(held?.reviewRework !== undefined, 'rework state is kept after a failed re-check')
    const task = held?.tasks.find(item => item.id === 'T1')
    const probe = task?.probeResults.H1
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; probeId?: string; at?: number; taskId?: string })
    const lastEvent = events.filter(event => event.type === 'probe.run' && event.taskId === 'T1' && event.probeId === 'H1').at(-1)
    assert.ok(probe !== undefined && lastEvent?.at !== undefined)
    assert.equal(probe.result, 'fail', 'the failed probe result is persisted in tasks.json')
    assert.ok(probe.at > (beforeProbe.at), 'failed rework verification updates the probe timestamp')
    assert.equal(probe.at, lastEvent.at, 'failed-path probeResults timestamp matches probe.run')
    assert.equal(probe.evidenceId, `probe-H1-${lastEvent.at}`)
    const evidence = task?.evidence.find(ref => ref.id === probe.evidenceId)
    assert.ok(evidence !== undefined, 'the failed probe evidence ref is persisted too')
    assert.ok(existsSync(join(cwd, 'docs/guard', runId, evidence.path)))
    assert.ok((task?.lastEvalAt ?? 0) > (beforeTask.lastEvalAt ?? 0), 'lastEvalAt is updated on the failed path')
    assert.notEqual(task?.lastEvalScopeHash, beforeTask.lastEvalScopeHash, 'lastEvalScopeHash reflects the failed re-evaluation')
  })

  test('P2-1: verifyOnly 期间人工回退清掉 reviewGate/milestoneOverride 后不得被旧快照写回复活，TODO 可继续调度', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await noteProgress(cwd, runId, '本轮已复核产物。', ['T1', 'T2'])
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    const reworking = await real.readState()
    assert.equal(reworking?.reviewRework?.attempt, 1)
    // 预置一条不匹配本轮的人工放行凭据：回退会把它清掉，在途 verifyOnly 不得把它写回来。
    await real.update({
      ...reworking!,
      milestoneOverride: {
        round: 99,
        final: false,
        at: 1,
        reason: '旧放行',
        tasks: [],
        taskCount: reworking!.tasks.length,
      },
      updatedAt: reworking!.updatedAt + 1,
    })

    // 返工中审阅不可用 → 普通恢复保留返工态 + 待重审标记。
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'insufficient', reasons: ['审阅模型超时'], defects: [],
    })
    await attached.handler()
    const held = await real.readState()
    assert.equal(held?.status, 'blocked')
    assert.equal(held?.reviewGate?.outcome, 'insufficient')
    assert.equal(held?.reviewRework?.attempt, 1, 'insufficient 不消耗返工次数')
    const resumed = await resumeBlockedRun(real)
    assert.equal(resumed.ok, true)
    const pending = await real.readState()
    assert.equal(pending?.status, 'active')
    assert.equal(pending?.reviewGate?.outcome, 'insufficient')
    assert.equal(pending?.reviewRework?.attempt, 1)
    assert.equal(pending?.milestoneOverride?.round, 99, '普通恢复保留既有放行记录')

    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            // verifyOnly 已读过台账并跑完探针，落盘前人工回退赢下锁（真实回退：
            // 撤销检查点提交/tag、重开 T1，并清掉 reviewGate/milestoneOverride/reviewRework）。
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined && current.reviewGate?.outcome === 'insufficient') {
                injected = true
                const rolled = await rollbackRun({ cwd, runId })
                assert.equal(rolled.ok, true, '注入的人工回退必须成功')
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true, 'verifyOnly 落盘前注入的人工回退已执行')
    const after = await real.readState()
    assert.equal(after?.reviewGate, undefined, '回退清掉的 reviewGate 不得被在途审计写回复活')
    assert.equal(after?.milestoneOverride, undefined, '回退清掉的 milestoneOverride 不得被旧快照写回')
    assert.equal(after?.reviewRework, undefined, '回退清掉的 reviewRework 不得残留')
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', '人工重开 T1 获胜')
    assert.equal(after?.status, 'active')

    // 闸门确实已清：下一回合能调度被重开的 T1，而不是卡在待重审空转。
    await writeFile(join(cwd, 'a.ts'), 'a-after-rollback')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['通过'], defects: [],
    })
    await attached.handler()
    const scheduled = await real.readState()
    assert.equal(scheduled?.tasks.find(task => task.id === 'T1')?.status, 'DONE',
      'reviewGate 未被复活后，TODO/重开任务可以继续调度验收')
  })

  test('P2-1 正例：verifyOnly 期间并发切换模型与子代理台账被保留且返工正常收口', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'a-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.reviewRework !== undefined) {
                injected = true
                await target.update({
                  ...current,
                  evaluator: { provider: 'p-live', model: 'm-live' },
                  subagents: [{
                    name: 'worker', purpose: '并行子任务', status: 'running', startedAt: Date.now(),
                  }],
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true)
    const after = await real.readState()
    assert.equal(after?.status, 'completed')
    assert.equal(after?.reviewRework, undefined)
    assert.equal(after?.reviewGate, undefined)
    assert.deepEqual(after?.evaluator, { provider: 'p-live', model: 'm-live' }, '并发模型切换被保留')
    assert.equal(after?.subagents?.length, 1, '并发子代理台账被保留')
    assert.match((await run('git', ['show', 'HEAD:a.ts'], { cwd })).stdout, /a-fixed/)
  })

  test('P2-3: 审计在途并发暂停运行，落盘后 status 仍 paused 且无 commit.done/调度', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    const headBefore = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.status === 'active') {
                injected = true
                // 与 pauseRunOf 同一形状：锁内台账 paused + run.paused 事件 + run.json paused。
                await target.update({ ...current, status: 'paused' }, [
                  { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
                ])
                await target.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    let completed = 0
    const outcome = await auditTurn({
      ...deps(cwd, runId, { complete: () => { completed += 1 } }), cwd, runId, store: racing,
    })
    assert.equal(injected, true, 'pause injection point was reached')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', '落盘后 status 仍是并发写入的 paused，不被旧 active 快照复活')
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'TODO', '旧审计快照不得把任务写成 DONE')
    assert.equal(outcome?.status, 'paused')
    assert.equal(completed, 0, '暂停后不再完成宿主目标/调度后续任务')
    const meta = JSON.parse(await readFile(join(cwd, 'docs/guard', runId, 'run.json'), 'utf8')) as { phase?: string }
    assert.equal(meta.phase, 'paused', 'run.json 的 phase 不被 syncRunPhase 改回 running')
    const headAfter = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    assert.equal(headAfter, headBefore, '暂停后不得继续提交任务')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(events.some(event => event.type === 'run.paused'), 'pauseRunOf 的 run.paused 事件已落盘')
    assert.ok(!events.some(event => event.type === 'commit.done'), '暂停后不再写 commit.done')
  })

  test('P2-3: verifyOnly/返工重验在途并发暂停，不得提交返工修复或写 commit.done', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd', tasks: 'T1 | 唯一 | 通过',
      milestoneEvery: 1, enforcement: 'enforce', scopes: { T1: ['a.ts'] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'good')
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail', reasons: ['缺陷'], defects: [{ kind: 'functional', detail: '行为回归' }],
      }),
    }
    const fake = deps(cwd, runId, hooks)
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    assert.equal((await real.readState())?.reviewRework?.attempt, 1)
    await writeFile(join(cwd, 'a.ts'), 'good-fixed')
    ;(hooks as { reviewerPayload?: string }).reviewerPayload = JSON.stringify({
      verdict: 'pass', reasons: ['已修复'], defects: [],
    })
    const headBefore = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.status === 'active' && current.reviewRework !== undefined) {
                injected = true
                await target.update({ ...current, status: 'paused' }, [
                  { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
                ])
                await target.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...fake, cwd, runId, store: racing })
    assert.equal(injected, true, 'verifyOnly persist 期间的暂停注入已执行')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', 'verifyOnly 冲突后 status 保持 paused')
    assert.equal(after?.reviewRework?.attempt, 1, '旧返工态未被旧快照清掉')
    const headAfter = (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()
    assert.equal(headAfter, headBefore, '暂停后不得提交返工修复')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; checkpointRef?: string })
    assert.ok(!events.some(event => event.type === 'commit.done' && event.checkpointRef === ''),
      '暂停后的返工提交不得写 commit.done')
  })

  test('P2-3: 审计在途并发回退兄弟任务，合并后 activeTaskIds/doneOrder 与残态一致', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    await writeFile(join(cwd, 'b.ts'), 'b')
    // 兄弟任务 T2 的产物已提交，工作区里只有本任务 T1 的 a.ts 改动，避免把 b.ts 误算成越界。
    await run('git', ['add', 'b.ts'], { cwd })
    await run('git', ['commit', '-qm', 'sibling T2 work'], { cwd })
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    const initial = await real.readState()
    assert.ok(initial !== null)
    await real.update({
      ...initial,
      tasks: initial.tasks.map(task => task.id === 'T2'
        ? { ...task, status: 'DONE' as const, checkpointRef: `guard/${runId}/T2` }
        : task),
      activeTaskIds: [],
      doneOrder: ['T2'],
      updatedAt: initial.updatedAt + 1,
    })
    let injected = false
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'mutate') {
          return async (apply: unknown, missing?: unknown): Promise<unknown> => {
            if (!injected) {
              const current = await target.readState()
              if (current?.tasks.find(task => task.id === 'T2')?.status === 'DONE') {
                injected = true
                // 人工回退兄弟任务 T2 的锁内结果：重开 TODO、带残态、从 doneOrder 移除。
                await target.update({
                  ...current,
                  tasks: current.tasks.map(task => task.id === 'T2'
                    ? {
                      ...task, status: 'TODO' as const, reopenedAt: Date.now(), checkpointRef: undefined,
                      // gone.ts 在 HEAD 与工作区都不存在（absent/deleted），残态在结算后仍保持匹配。
                      rollbackResidue: { 'gone.ts': { headBlob: 'absent', worktreeHash: 'deleted' } },
                    }
                    : task),
                  doneOrder: (current.doneOrder ?? []).filter(id => id !== 'T2'),
                  updatedAt: current.updatedAt + 1,
                })
              }
            }
            return await (target.mutate as unknown as (a: unknown, m?: unknown) => Promise<unknown>)(apply, missing)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    }) as unknown as GuardStore
    await auditTurn({ ...deps(cwd, runId, {}), cwd, runId, store: racing })
    assert.equal(injected, true, '并发回退注入已执行')
    const after = await real.readState()
    assert.equal(after?.tasks.find(task => task.id === 'T1')?.status, 'DONE', '本次审计的 T1 正常完成')
    const t2 = after?.tasks.find(task => task.id === 'T2')
    assert.equal(t2?.status, 'TODO', '并发回退的 T2 保持 TODO')
    assert.ok(t2?.reopenedAt !== undefined, 'T2 重开时间保留')
    assert.ok(t2?.rollbackResidue !== undefined, 'T2 回退残态保留')
    assert.equal(after?.activeTaskIds.includes('T1'), false, 'activeTaskIds 不含已完成 T1')
    assert.equal(after?.activeTaskIds.includes('T2'), false, 'activeTaskIds 不含已回退 T2')
    assert.deepEqual(after?.doneOrder, ['T1'], 'doneOrder 移除回退的 T2，并记录本次完成的 T1')
  })

  test('Pending 闸门重审通过（仍有 TODO）后为低预算 goal 续回合', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过\nT3 | 三 | 通过',
      milestoneEvery: 2,
      enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'], T3: ['c.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
        { id: 'P3', taskId: 'T3', weight: 'light', spec: { kind: 'file_exists', path: 'c.ts' }, enabled: true },
      ],
    })).runId
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const initial = await store.readState()
    assert.ok(initial !== null)
    await store.update({
      ...initial,
      status: 'active',
      tasks: initial.tasks.map(task => task.id === 'T1' || task.id === 'T2'
        ? { ...task, status: 'DONE' as const }
        : task),
      doneOrder: ['T1', 'T2'],
      activeTaskIds: [],
      reviewGate: { round: 1, final: false, outcome: 'insufficient', at: 1 },
      updatedAt: initial.updatedAt + 1,
    })
    const api = deps(cwd, runId, {
      reviewers: ['pass'],
      reviewerPayload: JSON.stringify({ verdict: 'pass', reasons: ['已恢复'], defects: [] }),
      goal: { phase: 'active', activation: 'armed', roundsStarted: 1800, maxGoalRounds: 2000 },
    })
    const outcome = await auditTurn({ ...api, cwd, runId, store })
    assert.equal(outcome?.reviewGate, undefined, 'pending 重审通过清除待重审标记')
    assert.equal(outcome?.tasks.find(task => task.id === 'T3')?.status, 'TODO', '剩余任务留给后续回合')
    assert.equal(api.views.goalEdits.length, 1, '重审通过但没有完成全部任务时也应延长 goal 预算')
    assert.equal(api.views.goalEdits[0]?.maxGoalRounds, 3000)
  })

  test('P2-1 r7: advisory/pass 审阅期间仅改 status 的暂停 → 返回 paused、无 review 事件、不续预算不导航', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let pausedAt = -1
    const injected: string[] = []
    const hooks: LoopHooks = {
      reviewers: ['pass'],
      reviewerPayload: JSON.stringify({ verdict: 'pass', reasons: ['通过'], defects: [] }),
      goal: { phase: 'active', activation: 'armed', roundsStarted: 1800, maxGoalRounds: 2000 },
      onReviewerCall: async () => {
        if (pausedAt !== -1) return
        const current = await real.readState()
        assert.ok(current !== null)
        pausedAt = current.updatedAt
        // 与 pauseRunOf 同一形状：只改 status，不推进 updatedAt。
        await real.update({ ...current, status: 'paused' }, [
          { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
        ])
        await real.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
      },
    }
    const fake = deps(cwd, runId, hooks)
    ;(fake.agent as { inject?: (message: { content?: readonly { text?: string }[] }) => void }).inject = (message) => {
      injected.push((message.content ?? []).map(block => block.text ?? '').join(''))
    }
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    assert.equal(pausedAt !== -1, true, 'reviewMilestone 执行期间注入了并发暂停')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', '审阅结束后续用锁内 paused，不被旧 active 快照复活')
    assert.equal(after?.updatedAt, pausedAt, '暂停未推进 updatedAt，冲突判据仍必须识别')
    assert.equal(after?.reviewRework, undefined, '旧审阅快照不得写入 reviewRework')
    assert.equal(after?.reviewGate, undefined, '旧审阅快照不得写入 reviewGate')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'run.paused'), '并发暂停事件保留')
    assert.ok(!events.some(event => event.type === 'review.milestone'),
      '冲突的 pass/advisory 审阅结论不得留下 review.milestone 事件')
    assert.equal(fake.views.goalEdits.length, 0, '暂停后不得为旧 active 快照续 goal 预算')
    assert.ok(!events.some(event => event.type === 'goal.extended'), '不得落 goal.extended 事件')
    assert.equal(injected.length, 0, '暂停后不得注入导航/返工指令')
  })

  test('P2-1 r7: 非阻断 advisory fail 审阅期间仅改 status 的暂停 → 同样不追加事件不续预算不导航', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let pausedAt = -1
    const injected: string[] = []
    const hooks: LoopHooks = {
      reviewers: ['fail'],
      reviewerPayload: JSON.stringify({
        verdict: 'fail',
        reasons: ['任务记录不规范'],
        defects: [{ kind: 'process', detail: '任务记录缺少小节标题' }],
      }),
      goal: { phase: 'active', activation: 'armed', roundsStarted: 1800, maxGoalRounds: 2000 },
      onReviewerCall: async () => {
        if (pausedAt !== -1) return
        const current = await real.readState()
        assert.ok(current !== null)
        pausedAt = current.updatedAt
        await real.update({ ...current, status: 'paused' }, [
          { type: 'run.paused', at: Date.now(), reason: '并发暂停' },
        ])
        await real.updateMeta(meta => ({ ...meta, phase: 'paused', updatedAt: Date.now() }))
      },
    }
    const fake = deps(cwd, runId, hooks)
    ;(fake.agent as { inject?: (message: { content?: readonly { text?: string }[] }) => void }).inject = (message) => {
      injected.push((message.content ?? []).map(block => block.text ?? '').join(''))
    }
    const attached = await attachRun(fake, cwd, runId)
    await attached.handler()
    assert.equal(pausedAt !== -1, true, 'reviewMilestone 执行期间注入了并发暂停')
    const after = await real.readState()
    assert.equal(after?.status, 'paused', '非阻断 advisory fail 冲突也保留 paused')
    assert.equal(after?.updatedAt, pausedAt, '暂停未推进 updatedAt')
    assert.equal(after?.reviewRework, undefined, 'advisory 不得写 reviewRework')
    assert.equal(after?.reviewGate, undefined, 'advisory 不得写 reviewGate')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'run.paused'), '并发暂停事件保留')
    assert.ok(!events.some(event => event.type === 'review.milestone'),
      '冲突的 advisory 审阅结论不得留下 review.milestone 事件')
    assert.equal(fake.views.goalEdits.length, 0, '暂停后不得为旧 active 快照续 goal 预算')
    assert.ok(!events.some(event => event.type === 'goal.extended'), '不得落 goal.extended 事件')
    assert.equal(injected.length, 0, '暂停后不得注入导航/返工指令')
  })

  test('P3 persist 审阅合并保留并发推进的 updatedAt：纯事件 pass 分支不回拨盘上时间戳', async () => {
    const cwd = await repo()
    const runId = (await prepareGuardRun(cwd, {
      goal: 'g', acceptance: 'a', discipline: 'd',
      tasks: 'T1 | 一 | 通过\nT2 | 二 | 通过',
      milestoneEvery: 1, enforcement: 'enforce',
      scopes: { T1: ['a.ts'], T2: ['b.ts'] },
      probes: [
        { id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true },
        { id: 'P2', taskId: 'T2', weight: 'light', spec: { kind: 'file_exists', path: 'b.ts' }, enabled: true },
      ],
    })).runId
    await writeFile(join(cwd, 'a.ts'), 'a')
    const real = new GuardStore(join(cwd, 'docs/guard', runId))
    let injectedAt: number | null = null
    const hooks: LoopHooks = {
      reviewers: ['pass'],
      reviewerPayload: JSON.stringify({ verdict: 'pass', reasons: ['通过'], defects: [] }),
      onReviewerCall: async () => {
        if (injectedAt !== null) return
        const current = await real.readState()
        assert.ok(current !== null)
        injectedAt = current.updatedAt + 60_000
        // 审阅期并发无冲突写入（子代理台账 + 切模型）把锁内 updatedAt 推进到 T2。
        // 审阅合并必须取 max(current.updatedAt, next.updatedAt)，不能用旧快照回拨时间戳。
        await real.update({
          ...current,
          evaluator: { provider: 'p-live', model: 'm-live' },
          subagents: [{
            name: 'worker', purpose: '并发子任务', status: 'running', startedAt: Date.now(),
          }],
          updatedAt: injectedAt,
        })
      },
    }
    const outcome = await auditTurn({ ...deps(cwd, runId, hooks), cwd, runId, store: real })
    assert.equal(injectedAt !== null, true, '审阅期间已注入并发无冲突更新')
    assert.ok(outcome !== null)
    const after = await real.readState()
    assert.ok(after !== null)
    const expectedAt = Number(injectedAt)
    assert.equal(after.updatedAt >= expectedAt, true,
      `tasks.json.updatedAt 不得回拨：${after.updatedAt} < ${expectedAt}`)
    assert.equal(after.evaluator?.model, 'm-live', '并发切模型被保留')
    assert.equal(after.subagents?.length, 1, '并发子代理台账被保留')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type: string; verdict?: string })
    assert.ok(events.some(event => event.type === 'review.milestone' && event.verdict === 'pass'),
      '无冲突的 pass 审阅事件仍要落盘')
  })
})

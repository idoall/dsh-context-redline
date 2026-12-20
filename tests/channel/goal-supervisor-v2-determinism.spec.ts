import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { frozenCardText } from '../../src/host/goal-supervisor/anchor'
import { armSupervisorGoal, attachSupervisor, forgetSessionAttachments } from '../../src/host/goal-supervisor/attach'
import { guardHashOf, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { PROGRESS_FUSE_LIMIT, acceptancePathsOf, auditTask, auditTurn, resumeBlockedRun } from '../../src/host/goal-supervisor/loop'
import { stopCopyProblemsOf } from '../../src/host/goal-supervisor/runtime-copy'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

/**
 * V2 determinism contract.
 *
 * The v2 supervisor removed the model judge from the task boundary and from the
 * "did we make progress" question. What is left must be provable WITHOUT a
 * model: four deterministic task checks, a closed-loop stall fuse that only
 * fires on a genuinely unchanged tree, a dead completion-declaration ritual, a
 * frozen card that is never clipped, a hard block on question tools, and a
 * restart that pauses instead of silently resuming.
 *
 * Every expected value below is derived from the product requirement, never
 * from the implementation: the fixtures decide the input state, and the
 * assertions name the property the user asked for.
 */

const gitRun = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  for (const sessionId of ['v2-supervisor']) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A real repository: task acceptance commits and tags, so git must work. */
async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'v2-determinism-'))
  roots.push(root)
  await gitRun('git', ['init', '-q'], { cwd: root })
  await gitRun('git', ['config', 'user.email', 'guard@test'], { cwd: root })
  await gitRun('git', ['config', 'user.name', 'guard'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base')
  await gitRun('git', ['add', '.'], { cwd: root })
  await gitRun('git', ['commit', '-qm', 'base'], { cwd: root })
  return root
}

const PASSING_PROBE = { kind: 'command', cmd: 'sh', args: ['-c', 'exit 0'] } as const
const FAILING_PROBE = { kind: 'command', cmd: 'sh', args: ['-c', 'exit 1'] } as const

async function prepared(
  cwd: string,
  overrides: Record<string, unknown> = {},
): Promise<{ runId: string; store: GuardStore }> {
  const result = await prepareGuardRun(cwd, {
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    // The third cell names a real file, which is what the evidence check reads.
    tasks: 'T1 | 落盘 | src/report.md 存在 | src/**',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    ...overrides,
  } as never)
  return { runId: result.runId, store: new GuardStore(result.root) }
}

/** An in-process evaluator surface, so a milestone/final review can be driven. */
function llmSaying(verdict: 'pass' | 'fail' | 'insufficient', defects: unknown[] = []) {
  return {
    prepareCall: async (config: Record<string, unknown>) => ({
      config,
      stream: async function* () {
        const body = JSON.stringify({ verdict, reasons: ['reviewer reason'], defects })
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
      },
    }),
  }
}

function ctxWith(parts: Record<string, unknown>) {
  return { get: (name: string) => parts[name] }
}

function depsOf(ctx: unknown, cwd: string, runId: string, store: GuardStore) {
  return {
    ctx: ctx as never,
    agent: { id: 'v2-supervisor', model: { current: () => ({ provider: 'p', model: 'm' }) } },
    cwd,
    runId,
    store,
  }
}

async function stateOf(store: GuardStore): Promise<GuardState> {
  const state = await store.readState()
  assert.ok(state !== null, 'the ledger must exist after an audit')
  return state
}

async function eventsOf(store: GuardStore): Promise<{ type: string }[]> {
  try {
    const raw = await readFile(store.eventsPath, 'utf8')
    return raw.trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as { type: string })
  } catch {
    return []
  }
}

const silentCtx = ctxWith({})

describe('v2 · task acceptance is deterministic (no model judge)', () => {
  test('positive: in-scope change + probe exit 0 + non-empty evidence file + intact card hash → DONE', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.equal(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, true)
    assert.equal(task?.lastAcceptance?.reason, '确定性检查全部通过')
    // No evaluator route is configured, so the closing review records itself as
    // `insufficient` — an unproven delivery must NOT be written as completed.
    assert.equal(after?.status, 'blocked', 'missing evaluator model is insufficient, never a pass')
    assert.equal(after?.reviewRework, undefined, 'insufficient is not a functional-defect rework')
    assert.equal(after?.goalBlockKind, 'milestone')
    const events = await eventsOf(store)
    assert.ok(events.some(event => event.type === 'review.milestone' && (event as { verdict?: string }).verdict === 'insufficient'))
    assert.ok(!events.some(event => event.type === 'review.rework'), 'insufficient must not consume the 5-round rework budget')
  })

  test('negative: a change outside the declared scope is not DONE and names the scope check', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, 'docs'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')
    await writeFile(join(cwd, 'docs', 'outside.md'), '越界\n')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /scope/)
  })

  test('negative: a missing evidence file is not DONE and names the evidence check', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /证据文件缺失/)
    assert.deepEqual(task?.lastAcceptance?.missing, ['src/report.md'])
  })

  test('negative: a zero-byte evidence file is not proof either', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /证据文件缺失/)
  })

  test('positive: a removal acceptance item does not require the deleted path to exist', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 清理 | 删除 src/old.ts 后构建通过 | src/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    // `src/old.ts` deliberately never exists: that is what the item promises.
    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.equal(task?.status, 'DONE', `a removal item must not reject correct work: ${String(task?.lastAcceptance?.reason)}`)
  })

  test('negative: an item naming a source path AND an evidence path checks the evidence too', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 落盘 | 修改 src/a.ts，证据落盘到 evidence/t1/report.json | src/**,evidence/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')

    // The old single-path reader stopped at `src/a.ts` and never looked for the
    // evidence file the item also promises.
    assert.deepEqual(
      acceptancePathsOf('修改 src/a.ts，证据落盘到 evidence/t1/report.json'),
      ['src/a.ts', 'evidence/t1/report.json'],
    )
    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.match(String(task?.lastAcceptance?.reason), /证据文件缺失/)
    assert.deepEqual(task?.lastAcceptance?.missing, ['evidence/t1/report.json'])
  })

  test('positive: every evidence path of a multi-path item must exist before DONE', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 落盘 | 修改 src/a.ts，证据落盘到 evidence/t1/report.json | src/**,evidence/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, 'evidence', 't1'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'evidence', 't1', 'report.json'), '{"ok":true}\n')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.equal(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, true)
  })

  test('a red light probe skips the smoke command instead of burning its timeout', async () => {
    const cwd = await repo()
    const markerDir = await mkdtemp(join(tmpdir(), 'v2-smoke-skip-'))
    roots.push(markerDir)
    const marker = join(markerDir, 'ran')
    const { runId, store } = await prepared(cwd, {
      tasks: 'T1 | 落盘 | 构建通过 | src/**',
      smokeCommand: { cmd: 'sh', args: ['-c', `touch ${marker}`] },
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    })
    const deps = depsOf(silentCtx, cwd, runId, store)

    const rejected = await auditTurn(deps)
    assert.notEqual(rejected?.tasks.find(item => item.id === 'T1')?.status, 'DONE')
    assert.equal(existsSync(marker), false, 'the light probe already rejects this round: smoke must not run')

    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    const passed = await auditTurn(deps)
    assert.equal(passed?.tasks.find(item => item.id === 'T1')?.status, 'DONE')
    assert.equal(existsSync(marker), true, 'once the light probes pass, the smoke gate runs')
  })

  test('negative: a non-zero probe exit is not DONE and names the probe check', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: FAILING_PROBE, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /探针未全部通过/)
    assert.deepEqual(task?.lastAcceptance?.missing, ['P1'])
  })

  test('negative: hand-editing the frozen goal card breaks the hash and is not DONE', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    // A human purposefully rewrites the objective but keeps the old task table
    // (the ledger records `taskTable`, which is what the hash is recomputed from).
    const before = await stateOf(store)
    await writeFile(store.tasksPath, JSON.stringify({
      ...before,
      goal: `${before.goal}（偷改）`,
      goalHash: guardHashOf({
        goal: before.goal, acceptance: before.acceptance, discipline: before.discipline,
        tasks: before.taskTable ?? '',
      }),
    }, null, 2), 'utf8')

    const after = await auditTask(depsOf(silentCtx, cwd, runId, store), 'T1')
    const task = after?.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
    assert.equal(task?.lastAcceptance?.passed, false)
    assert.match(String(task?.lastAcceptance?.reason), /冻结目标卡哈希已变/)
  })
})

describe('v2 · the closed-loop stall fuse fires only on a genuinely unchanged tree', () => {
  test('positive: two consecutive empty rounds pause the run', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    // Scope and probe are fine, the evidence file is never written: every round
    // is rejected for the SAME reason over the SAME bytes.
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    const deps = depsOf(silentCtx, cwd, runId, store)

    let state = await stateOf(store)
    for (let round = 0; round < PROGRESS_FUSE_LIMIT + 2 && state.status === 'active'; round += 1) {
      const next = await auditTurn(deps)
      assert.ok(next !== null)
      state = next
    }

    assert.equal(state.status, 'blocked')
    const reason = String(state.goalBlocked)
    assert.match(reason, /连续 2 轮没有产生新东西/)
    assert.deepEqual(stopCopyProblemsOf(reason), [], `stop copy must stay human: ${reason}`)
    const events = await eventsOf(store)
    assert.ok(events.some(event => event.type === 'stall.paused'), 'the fuse must be recorded as an event')
    assert.ok(events.some(event => event.type === 'run.blocked'), 'the run-level pause must be recorded')
  })

  test('negative: any round with a REAL change must never trigger the fuse', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    await mkdir(join(cwd, 'src'), { recursive: true })
    const deps = depsOf(silentCtx, cwd, runId, store)

    let state = await stateOf(store)
    for (let round = 0; round < PROGRESS_FUSE_LIMIT + 3; round += 1) {
      // The acceptance still fails (no evidence file), but the tree really moves.
      await writeFile(join(cwd, 'src', 'a.ts'), `export const a = ${String(round)}\n`)
      const next = await auditTurn(deps)
      assert.ok(next !== null)
      state = next
      assert.notEqual(next.status, 'blocked', `round ${String(round)} changed real bytes and must not pause the run`)
    }

    const events = await eventsOf(store)
    assert.ok(!events.some(event => event.type === 'stall.paused'), 'a moving tree is not a loop')
    const task = state.tasks.find(item => item.id === 'T1')
    assert.notEqual(task?.status, 'DONE')
  })

  test('negative: a changed smoke verdict counts as progress and resets the fuse', async () => {
    const cwd = await repo()
    const flagDir = await mkdtemp(join(tmpdir(), 'v2-smoke-flag-'))
    roots.push(flagDir)
    const flag = join(flagDir, 'flag')
    await writeFile(flag, 'ok')
    const { runId, store } = await prepared(cwd, {
      // The smoke verdict flips without touching a single byte inside the
      // workspace: only `probeVector` can see the difference.
      smokeCommand: { cmd: 'sh', args: ['-c', `test -f ${flag}`] },
      tasks: 'T1 | 落盘 | src/report.md 存在 | src/**',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: PASSING_PROBE, enabled: true }],
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    const deps = depsOf(silentCtx, cwd, runId, store)

    let state = await stateOf(store)
    for (let round = 0; round < PROGRESS_FUSE_LIMIT + 2; round += 1) {
      if (round % 2 === 0) await rm(flag, { force: true })
      else await writeFile(flag, 'ok')
      const next = await auditTurn(deps)
      assert.ok(next !== null)
      state = next
      assert.notEqual(next.status, 'blocked', `round ${String(round)}: a flipping smoke result is real change`)
    }
    assert.notEqual(state.tasks.find(item => item.id === 'T1')?.status, 'DONE')
  })
})

describe('v2 · the completion-declaration ritual is dead', () => {
  test('writing `## 完成声明` changes nothing: same deterministic verdict, no anchor switch', async () => {
    const withoutClaim = await repo()
    const without = await prepared(withoutClaim)
    await mkdir(join(withoutClaim, 'src'), { recursive: true })
    await writeFile(join(withoutClaim, 'src', 'a.ts'), 'export const a = 1\n')
    const plain = await auditTask(depsOf(silentCtx, withoutClaim, without.runId, without.store), 'T1')

    const withClaim = await repo()
    const declared = await prepared(withClaim)
    await mkdir(join(withClaim, 'src'), { recursive: true })
    await writeFile(join(withClaim, 'src', 'a.ts'), 'export const a = 1\n')
    // A very explicit, very large claim: under v1 this alone could close a task.
    const claim = `\n## 完成声明\n\n${'本轮已核验全部产物。'.repeat(200)}\n`
    await writeFile(declared.store.notesPath('T1'), claim, 'utf8')
    const withClaimState = await auditTask(depsOf(silentCtx, withClaim, declared.runId, declared.store), 'T1')

    const plainTask = plain?.tasks.find(item => item.id === 'T1')
    const claimTask = withClaimState?.tasks.find(item => item.id === 'T1')
    assert.notEqual(claimTask?.status, 'DONE', 'a declaration is not a verdict')
    assert.equal(claimTask?.status, plainTask?.status)
    assert.equal(claimTask?.lastAcceptance?.passed, false)
    assert.equal(claimTask?.lastAcceptance?.reason, plainTask?.lastAcceptance?.reason)
    assert.equal(plainTask?.lastAcceptance?.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')
  })

  test('no `src/` file still mentions the removed ritual', async () => {
    // The literal contract: `grep -rn "完成声明" src/` must be empty. grep exits 1
    // on "no match", so a missing entry is the PASSING state here.
    let stdout = ''
    let code = 0
    try {
      const result = await gitRun('grep', ['-rn', '完成声明', 'src/'], { cwd: process.cwd() })
      stdout = result.stdout
    } catch (error) {
      const failure = error as { code?: number; stdout?: string }
      code = failure.code ?? 0
      stdout = failure.stdout ?? ''
    }
    assert.equal(stdout.trim(), '', `no source file may still name the dead ritual:\n${stdout}`)
    assert.equal(code, 1, 'grep must report "no match"')
  })
})

describe('v2 · the frozen card is injected verbatim', () => {
  test('a very long goal / acceptance / discipline comes back byte-for-byte, with no ellipsis', () => {
    const goal = `目标段。${'G'.repeat(20_000)}`
    const acceptance = `验收段。${'A'.repeat(20_000)}`
    const discipline = `纪律段。${'D'.repeat(20_000)}`
    const text = frozenCardText({ goal, acceptance, discipline })

    assert.equal(text, `目标：${goal}\n\n验收：${acceptance}\n\n纪律：${discipline}`)
    assert.equal(text.length, goal.length + acceptance.length + discipline.length + '目标：\n\n验收：\n\n纪律：'.length)
    // A clipped card shows up as an ellipsis or a shorter string; neither may appear.
    assert.ok(!text.includes('…'), 'the frozen card must not be clipped')
    assert.ok(!text.includes('...'), 'the frozen card must not be clipped')
    assert.ok(text.includes(goal), 'the whole goal survives')
    assert.ok(text.includes(acceptance), 'the whole acceptance survives')
    assert.ok(text.includes(discipline), 'the whole discipline survives')
  })
})

describe('v2 · question tools are hard-blocked', () => {
  test('ask_user_question / elicitation / request_user_input are refused with the pinned guidance', async () => {
    const cwd = await repo()
    const { runId } = await prepared(cwd)
    const attached = await attachSupervisor({
      ctx: ctxWith({}) as never,
      agentCtx: { get: () => undefined, on() {} } as never,
      agent: { id: 'v2-supervisor', model: { current: () => ({ provider: 'p', model: 'm' }) } } as never,
      runId,
      cwd,
    })
    try {
      for (const name of ['ask_user_question', 'elicitation', 'request_user_input']) {
        const denial = attached.checkTool({ name, arguments: {} })
        assert.ok(denial !== undefined, `${name} must be refused`)
        assert.match(String(denial), /基于现有证据和合理假设继续推进/, `${name}: the model is told to keep going`)
        // The operative clause: the blocker goes into the task record, not into a
        // question. The surrounding wording is `将…写入` (see the report).
        assert.match(String(denial), /阻塞原因写入任务记录/, `${name}: the model is told to record the blocker`)
        assert.match(String(denial), /notes\.md/, `${name}: the record is a concrete path`)
      }
    } finally {
      attached.detach()
    }
  })
})

describe('v2 · a restart pauses instead of resuming', () => {
  test('an active-but-disarmed goal is never resumed and records `run.paused`', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd)
    // “重启”的判据是宿主进程代次（`run.json.bootId`），不是 disarm 本身：
    // 把这条台账伪装成上一个进程写的，才是本用例要复现的“重启”。
    const beforeRestart = await store.readMeta()
    assert.ok(beforeRestart !== null)
    await store.writeMeta({ ...beforeRestart, bootId: 'boot-before-restart' })
    const goals = {
      get: () => ({ id: 'goal-1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 500 }),
      create: () => ({ id: 'goal-1', revision: 1, phase: 'active', activation: 'armed' }),
      edit: () => ({ id: 'goal-1', revision: 4, phase: 'active', activation: 'armed' }),
      resume: () => { resumes += 1 },
      block: () => {},
      complete: () => {},
    }
    let resumes = 0

    const armed = await armSupervisorGoal({
      ctx: ctxWith({ goals }) as never,
      agent: { id: 'v2-supervisor' } as never,
      cwd,
      runId,
    })

    assert.equal(armed, true, 'the run is still mounted, it just is not driven')
    assert.equal(resumes, 0, 'a disarmed goal is the restart signal and must not be auto-resumed')
    const events = await eventsOf(store)
    assert.ok(events.some(event => event.type === 'run.paused'), 'the pause must be recorded for the human')
  })
})

describe('v2 · closing acceptance gates the final delivery', () => {
  test('a partial last milestone gets its own final review, and a fail blocks completion', async () => {
    const cwd = await repo()
    // milestoneEvery = 3 with a single task: no periodic milestone ever runs, so
    // the closing review is the only gate before "completed".
    const { runId, store } = await prepared(cwd, {
      milestoneEvery: 3,
      enforcement: 'enforce',
      evaluator: { provider: 'p', model: 'm' },
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    const deps = depsOf(ctxWith({ llm: llmSaying('fail') }), cwd, runId, store)
    const after = await auditTask(deps, 'T1')
    assert.equal(after?.tasks.find(item => item.id === 'T1')?.status, 'DONE', 'the task itself did pass its checks')
    assert.equal(after?.status, 'active', 'a failing final acceptance first goes back to the model for repair')
    assert.equal(after?.reviewRework?.final, true, 'the repair keeps the final-acceptance identity')
    assert.equal(after?.reviewRework?.attempt, 1)
    assert.equal(after?.goalBlocked, undefined, 'a repairable defect must not stop the host goal')
    let outcome: GuardState | null = after
    for (let i = 0; i < 6 && outcome?.reviewRework !== undefined; i += 1) {
      outcome = await auditTurn(deps)
    }
    assert.equal(outcome?.status, 'blocked', 'when automatic repair is exhausted the final gate still blocks')
    assert.match(String(outcome?.goalBlocked), /最终验收未通过/)
    assert.match(String(outcome?.goalBlocked), /已自动返工 5 轮/)
    const reviews = await readdir(join(store.root, 'review'))
    assert.deepEqual(reviews.filter(name => name.startsWith('round-final-')), ['round-final-1.md'])
    assert.ok(!reviews.includes('round-1.md'), 'a partial batch is not a milestone round')
  })

  test('an `insufficient` closing review blocks completion, consumes no rework attempt, and can be retried', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      milestoneEvery: 3,
      enforcement: 'enforce',
      evaluator: { provider: 'p', model: 'm' },
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    const after = await auditTask(depsOf(ctxWith({ llm: llmSaying('insufficient') }), cwd, runId, store), 'T1')
    assert.equal(after?.status, 'blocked', 'an insufficient closing review must never write completed')
    assert.equal(after?.tasks.find(item => item.id === 'T1')?.status, 'DONE', 'the task itself passed its deterministic checks')
    assert.equal(after?.goalBlockKind, 'milestone')
    assert.equal(after?.reviewRework, undefined, 'insufficient is not a functional-defect rework')
    assert.equal(after?.goalBlocked?.includes('已自动返工'), false, 'insufficient must not claim automatic rework rounds')
    const events = await eventsOf(store)
    const review = events.find(event => event.type === 'review.milestone') as { verdict?: string; blocking?: boolean } | undefined
    assert.equal(review?.verdict, 'insufficient')
    assert.equal(review?.blocking, true, 'insufficient is blocking: merge preview only accepts completed')
    assert.ok(!events.some(event => event.type === 'review.rework'), 'no rework attempt is consumed by insufficient')

    // Retry: an insufficient gate is resumable without waiving it; the next audit
    // re-runs the same closing review and only a real pass may complete the run.
    const resumed = await resumeBlockedRun(store)
    assert.equal(resumed.ok, true, 'an insufficient gate can be retried without overrideMilestone')
    const retried = await auditTask(depsOf(ctxWith({ llm: llmSaying('pass') }), cwd, runId, store))
    assert.equal(retried?.status, 'completed', 'a passing retry of the closing review completes the run')
  })

  test('while the closing review is running, tasks.json is still active on disk', async () => {
    const cwd = await repo()
    // milestoneEvery = 3 with one task: the closing review is the ONLY review,
    // so its model call is unambiguous.
    const { runId, store } = await prepared(cwd, {
      milestoneEvery: 3,
      enforcement: 'enforce',
      evaluator: { provider: 'p', model: 'm' },
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let entered: () => void = () => {}
    const started = new Promise<void>((resolve) => { entered = resolve })
    const llm = {
      prepareCall: async (config: Record<string, unknown>) => ({
        config,
        stream: async function* () {
          entered()
          await gate
          const body = JSON.stringify({ verdict: 'pass', reasons: ['慢审阅'], defects: [] })
          yield { type: 'text-delta', index: 0, text: body }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
        },
      }),
    }

    const pending = auditTask(depsOf(ctxWith({ llm }), cwd, runId, store), 'T1')
    await started
    const during = await stateOf(store)
    assert.equal(during.status, 'active', 'the closing gate has not decided yet: the disk must NOT say completed')
    assert.equal(during.tasks.find(item => item.id === 'T1')?.status, 'DONE', 'the task itself is already committed')
    release()
    const after = await pending
    assert.equal(after?.status, 'completed', 'completion is written only after the review lets it through')
  })

  test('a failed closing review never writes completed to the ledger', async () => {
    const cwd = await repo()
    const { runId, store } = await prepared(cwd, {
      milestoneEvery: 3,
      enforcement: 'enforce',
      evaluator: { provider: 'p', model: 'm' },
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    // Record every status this audit asks the store to persist, in order.
    const written: string[] = []
    const realMutate = store.mutate.bind(store)
    store.mutate = async (apply, missing) => realMutate((current) => {
      const next = apply(current)
      if (next !== null) written.push('state' in next ? next.state.status : next.status)
      return next
    }, missing)

    const after = await auditTask(depsOf(ctxWith({ llm: llmSaying('fail') }), cwd, runId, store), 'T1')
    assert.equal(after?.status, 'active', 'the failure enters automatic repair instead of completing')
    assert.equal(after?.reviewRework?.final, true)
    assert.ok(!written.includes('completed'), `no write may claim completion while the gate failed: ${written.join(' → ')}`)
  })

  test('when the run ends exactly on a milestone, the periodic review already ran and no duplicate follows', async () => {
    const cwd = await repo()
    // milestoneEvery = 1 with a single task: the periodic review IS the closing gate.
    const { runId, store } = await prepared(cwd, {
      milestoneEvery: 1,
      enforcement: 'enforce',
      evaluator: { provider: 'p', model: 'm' },
    })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'report.md'), '落盘证据\n')

    const after = await auditTask(depsOf(ctxWith({ llm: llmSaying('pass') }), cwd, runId, store), 'T1')
    assert.equal(after?.status, 'completed')
    const reviews = await readdir(join(store.root, 'review'))
    assert.deepEqual(reviews, ['round-1.md'], 'exactly one review, named as the milestone round')
    const milestoneEvents = (await eventsOf(store)).filter(event => event.type === 'review.milestone')
    assert.equal(milestoneEvents.length, 1, 'the closing gate must not review the same batch twice')
  })
})

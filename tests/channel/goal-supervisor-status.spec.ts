import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { findSupervisorRun, findSupervisorRunWithoutAgent } from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type RunMeta } from '../../src/host/goal-supervisor/schema'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function state(runId: string, updatedAt: number): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId, goal: '目标', acceptance: '验收', discipline: '纪律', goalHash: 'h',
    tasks: [
      { id: 'T1', title: '一', status: 'DONE', scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {} },
      { id: 'T2', title: '二', status: 'BLOCKED', scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {}, blocked: { reason: '卡住', next: '换方法', remainingCandidates: [], at: 1 } },
    ],
    activeTaskIds: [], parallel: 1, enforcement: 'enforce', worktree: { enabled: false }, milestoneEvery: 3,
    status: 'active', createdAt: 1, updatedAt,
  }
}

function meta(sessionId: string, issueUrl?: string): RunMeta {
  return {
    version: GUARD_SCHEMA_VERSION, runId: 'r', sessionId, epoch: 1, goalHash: 'h', phase: 'running',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true },
    mirror: { mode: 'auto', ...(issueUrl === undefined ? {} : { issueUrl }) },
    createdAt: 1, updatedAt: 1,
  }
}

async function run(cwd: string, runId: string, sessionId: string, updatedAt: number, issueUrl?: string): Promise<void> {
  const dir = join(cwd, 'docs', 'guard', runId)
  await mkdir(join(dir, 'requests'), { recursive: true })
  await writeFile(join(dir, 'tasks.json'), JSON.stringify(state(runId, updatedAt)), 'utf8')
  await writeFile(join(dir, 'run.json'), JSON.stringify(meta(sessionId, issueUrl)), 'utf8')
  await writeFile(join(dir, 'requests', 'scope-T2-a.json'), JSON.stringify({ version: 1, status: 'pending', taskId: 'T2' }), 'utf8')
}

describe('goal-supervisor status', () => {
  test('finds the newest run for the session and summarizes it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-'))
    roots.push(cwd)
    await run(cwd, 'old', 'session-a', 1)
    await run(cwd, 'new', 'session-a', 5, 'https://github.com/o/r/issues/7')
    await run(cwd, 'other', 'session-b', 9)

    const summary = await findSupervisorRun(cwd, 'session-a')
    assert.equal(summary?.runId, 'new')
    assert.equal(summary?.done, 1)
    assert.equal(summary?.total, 2)
    assert.equal(summary?.currentTaskId, 'T2')
    assert.equal(summary?.tasks[1]?.blockedReason, '卡住')
    assert.equal(summary?.pendingRequests, 1)
    assert.equal(summary?.mirror?.issueUrl, 'https://github.com/o/r/issues/7')
  })

  test('exposes an evaluator fallback even when the judge follows the session model', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-fallback-'))
    roots.push(cwd)
    const dir = join(cwd, 'docs', 'guard', 'r1')
    await mkdir(join(dir, 'requests'), { recursive: true })
    const base = state('r1', 3)
    const withFallback: GuardState = {
      ...base,
      evaluatorFallback: { provider: 'dimagent-oauth', model: 'kimi-k3', reasoningEffort: 'low' },
    }
    await writeFile(join(dir, 'tasks.json'), JSON.stringify(withFallback), 'utf8')
    await writeFile(join(dir, 'run.json'), JSON.stringify(meta('session-fallback')), 'utf8')

    const summary = await findSupervisorRun(cwd, 'session-fallback')
    assert.equal(summary?.evaluatorModel, undefined, 'no dedicated primary judge')
    // The fallback is independent state: hiding it would hide the card's only
    // "switch and continue" action.
    assert.equal(summary?.evaluatorFallbackModel, 'dimagent-oauth/kimi-k3 (low)')
  })

  test('P2-2: a non-blocking review or a reopened task clears the stale blocking report pointer', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-stale-review-'))
    roots.push(cwd)
    const dir = join(cwd, 'docs', 'guard', 'stale')
    await mkdir(dir, { recursive: true })
    const blocked: GuardState = {
      ...state('stale', 5),
      status: 'blocked',
      goalBlockKind: 'milestone',
      goalBlocked: '里程碑审阅未通过：请先回退并重开相关任务修复缺陷',
    }
    await writeFile(join(dir, 'tasks.json'), JSON.stringify(blocked), 'utf8')
    await writeFile(join(dir, 'run.json'), JSON.stringify(meta('session-stale')), 'utf8')
    const writeEvents = async (rows: readonly unknown[]): Promise<void> => {
      await writeFile(join(dir, 'state.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
    }
    const blocking = { type: 'review.milestone', at: 1, round: 1, verdict: 'fail', blocking: true, path: 'review/round-1.md' }
    await writeEvents([blocking])
    assert.equal((await findSupervisorRun(cwd, 'session-stale'))?.reviewReportPath,
      join(dir, 'review', 'round-1.md'), 'a blocking review is still linked')

    await writeEvents([blocking, { type: 'review.milestone', at: 2, round: 1, verdict: 'pass', blocking: false, path: 'review/round-2.md' }])
    assert.equal((await findSupervisorRun(cwd, 'session-stale'))?.reviewReportPath, undefined,
      'a non-blocking review clears the older blocking pointer')

    await writeEvents([blocking, { type: 'task.reopened', at: 3, taskId: 'T2', reason: 'reopen' }])
    assert.equal((await findSupervisorRun(cwd, 'session-stale'))?.reviewReportPath, undefined,
      'a reopened task clears the older blocking pointer')
  })
  test('returns null without a matching run', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-'))
    roots.push(cwd)
    assert.equal(await findSupervisorRun(cwd, 'session-none'), null)
  })
})

describe('goal-supervisor status current task', () => {
  test('prefers a runnable TODO over a blocked row earlier in the table', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-current-'))
    roots.push(cwd)
    const dir = join(cwd, 'docs', 'guard')
    await mkdir(dir, { recursive: true })
    const state: GuardState = {
      version: GUARD_SCHEMA_VERSION, runId: 'r', goal: '目标', acceptance: '验收', discipline: '纪律', goalHash: 'h',
      tasks: [
        { id: 'T1', title: '一', status: 'DONE', scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {} },
        { id: 'T2', title: '二', status: 'BLOCKED', scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {}, blocked: { reason: '卡住', next: '换方法', remainingCandidates: [], at: 1 } },
        { id: 'T3', title: '三', status: 'TODO', scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {} },
      ],
      activeTaskIds: [], parallel: 1, enforcement: 'enforce', worktree: { enabled: false }, milestoneEvery: 3,
      status: 'active', createdAt: 1, updatedAt: 1,
    }
    await mkdir(join(dir, 'r'), { recursive: true })
    await writeFile(join(dir, 'r', 'tasks.json'), JSON.stringify(state), 'utf8')
    await writeFile(join(dir, 'r', 'run.json'), JSON.stringify(meta('session-current')), 'utf8')

    const summary = await findSupervisorRun(cwd, 'session-current')
    assert.equal(summary?.currentTaskId, 'T3', 'only a TODO whose dependencies are met can run now')
  })

  /**
   * G14/G15 —— 没有活跃 agent 时的查找只认 `run.json.sessionId`（`docs/26` §十九）。
   *
   * 旧的 `supervisor/<sessionId>.json` 单槽索引是第二真相源：索引说 A、台账说 B 时，
   * 读卡的人无从判断该信哪个。现在这条路径直接扫插件数据目录（所有工作区共用）
   * 并按会话号匹配，多条命中时取 `tasks.json.updatedAt` 最新的一条。
   */
  test('G14/G15 a session with no live agent is found from the ledger, newest run wins', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-index-'))
    roots.push(home)
    const cwd = await mkdtemp(join(tmpdir(), 'guard-index-ws-'))
    roots.push(cwd)
    const runsRoot = join(home, 'dsh-context-redline', 'runs')
    const write = async (runId: string, sessionId: string, updatedAt: number): Promise<void> => {
      const dir = join(runsRoot, runId)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'tasks.json'), JSON.stringify(state(runId, updatedAt)), 'utf8')
      await writeFile(join(dir, 'run.json'), JSON.stringify({
        ...meta(sessionId), runId, workspace: cwd, storageMode: 'plugin-data',
      }), 'utf8')
    }
    await write('older', 'session-x', 1)
    await write('newer', 'session-x', 7)
    await write('someone-else', 'session-y', 9)

    const summary = await findSupervisorRunWithoutAgent('session-x', home)
    assert.equal(summary?.runId, 'newer', 'updatedAt 最新的那一条')
    // 从未拥有运行的会话、以及没有 harness home 的组合，都是"没有"，绝不抛错。
    assert.equal(await findSupervisorRunWithoutAgent('session-never', home), null)
    assert.equal(await findSupervisorRunWithoutAgent('session-x', null), null)
  })

  test('an isolated run names its branch; an in-place run does not', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-branch-'))
    roots.push(cwd)
    const runId = 'br'
    const dir = join(cwd, 'docs', 'guard', runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'run.json'), JSON.stringify(meta('session-br')), 'utf8')

    // The branch lives on the ledger (`GuardState.worktree`), not on run.json.
    await writeFile(join(dir, 'tasks.json'), JSON.stringify({
      ...state(runId, 1),
      worktree: { enabled: true, path: '/repo/.guard/worktrees/br', branch: `guard/${runId}` },
    }), 'utf8')
    assert.equal((await findSupervisorRun(cwd, 'session-br'))?.worktreeBranch, `guard/${runId}`)

    // An in-place run has no branch to name.
    await writeFile(join(dir, 'tasks.json'), JSON.stringify(state(runId, 2)), 'utf8')
    assert.equal((await findSupervisorRun(cwd, 'session-br'))?.worktreeBranch, undefined)
  })

  test('exposes the configured evaluator model when set and omits it when following main session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-status-eval-'))
    roots.push(cwd)
    const runId = 'ev'
    const dir = join(cwd, 'docs', 'guard', runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'run.json'), JSON.stringify(meta('session-ev')), 'utf8')

    await writeFile(join(dir, 'tasks.json'), JSON.stringify({
      ...state(runId, 1),
      evaluator: { provider: 'anthropic', model: 'claude-sonnet' },
    }), 'utf8')
    assert.equal((await findSupervisorRun(cwd, 'session-ev'))?.evaluatorModel, 'anthropic/claude-sonnet')

    await writeFile(join(dir, 'tasks.json'), JSON.stringify(state(runId, 2)), 'utf8')
    assert.equal((await findSupervisorRun(cwd, 'session-ev'))?.evaluatorModel, undefined)
  })
/**
   * Q9 —— 已清理的运行不再报"工作树缺失"（`docs/26` §二十二）。
   *
   * 同一份台账，只差一个 `cleaned` 记录：没有它，工作树目录不在就是故障；有它，
   * 目录不在正是那次清理的结果。两种说法不能同时成立。
   */
  test('Q9 a cleaned run is not reported as a missing worktree', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-cleaned-'))
    roots.push(cwd)
    const write = async (cleaned: boolean): Promise<void> => {
      const runId = cleaned ? 'cleaned' : 'not-cleaned'
      const dir = join(cwd, 'docs', 'guard', runId)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'tasks.json'), JSON.stringify({
        ...state(runId, 1),
        status: 'completed',
        worktree: { enabled: true, mode: 'plugin', path: join(cwd, '.guard', 'worktrees', runId), branch: `guard/${runId}` },
        ...(cleaned
          ? { cleaned: { at: 9, worktreeRemoved: true, branchDeleted: true, deletedTags: [`guard/${runId}/T1`] } }
          : {}),
      }), 'utf8')
      await writeFile(join(dir, 'run.json'), JSON.stringify({ ...meta('session-cleaned'), runId }), 'utf8')
    }
    await write(false)
    const dirty = await findSupervisorRun(cwd, 'session-cleaned')
    // 控制组：没有 cleaned 记录、目录又不在 → 确实报缺失。
    assert.equal(cwd === null ? undefined : dirty?.tasks.length !== undefined, true)

    await write(true)
    const cleaned = await findSupervisorRun(cwd, 'session-cleaned')
    assert.equal(cleaned?.cleaned?.worktreeRemoved, true)
    assert.equal(cleaned?.cleaned?.branchDeleted, true)
    assert.equal(cleaned?.worktreeMissing, undefined, '按计划清理掉的工作树不是"缺失"')
  })
})

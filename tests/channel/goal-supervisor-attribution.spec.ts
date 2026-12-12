// 停机归因（Y1–Y6）：三类判定、只报告不询问、旧台账读成 unknown。
//
// 行为表：
//   Y1 evidence-gap（验收要的文件拿不到） → requirement + 回去改卡
//   Y2 infra-timeout / 缺命令 / 凭据缺失  → research + 补进发车体检清单
//   Y3 尝试上限 / drift-detected          → execution + 正常返工
//   Y4 三条都不沾                         → unknown，不猜
//   Y5 每条停机文案                       → 不含 请确认/请选择/要不要/是否继续，且末尾带归因行
//   Y6 旧台账 / 旧事件没有 attribution    → unknown，不报错

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { auditTask, auditTurn } from '../../src/host/goal-supervisor/loop'
import { recordedAttributionOf, stopAttributionOf } from '../../src/host/goal-supervisor/attribution'
import {
  attemptLimitCopyOf, blockedStopCopyOf, progressFuseCopyOf, reviewBlockedCopyOf,
  spendLimitCopyOf, stopCopyProblemsOf,
} from '../../src/host/goal-supervisor/runtime-copy'
import { findSupervisorRun, recordedAttributionFor } from '../../src/host/goal-supervisor/status'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import type { GuardState, GuardTask } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-attribution-'))
  roots.push(root)
  await run('git', ['init', '-q'], { cwd: root })
  await run('git', ['config', 'user.email', 'guard@test'], { cwd: root })
  await run('git', ['config', 'user.name', 'guard'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-qm', 'base'], { cwd: root })
  return root
}

function fakeCtx(actualSpend: number | undefined) {
  return {
    get(name: string) {
      if (name === 'sessions') return { get: () => ({ id: 's-attr' }) }
      if (name === 'sessionProjections') {
        return {
          stateOf: () => actualSpend === undefined
            ? {}
            : { cost: { p: { m: { peak: { uncached: actualSpend, cacheRead: 0, cacheWrite: 0, output: 0 } } } } },
        }
      }
      if (name === 'goals') {
        return {
          get: () => ({ id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 2000 }),
          block: () => undefined,
        }
      }
      return undefined
    },
  }
}

function depsOf(cwd: string, runId: string, ctx: unknown) {
  return {
    ctx: ctx as { get(name: string): unknown },
    agent: { id: 's-attr' },
    cwd,
    runId,
    store: new GuardStore(join(cwd, 'docs/guard', runId)),
  }
}

async function prepared(cwd: string, goal: string): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal,
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 落盘 | src/report.md 存在；src/other.md 存在 | src/**',
  })
  return result.runId
}

async function stateOf(store: GuardStore): Promise<GuardState> {
  const state = await store.readState()
  assert.ok(state !== null, 'the ledger must exist')
  return state
}

async function eventsOf(cwd: string, runId: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8')
  return text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('Y1 · 卡要不到 → 需求不完善', () => {
  test('Y1: an evidence gap is a requirement defect whose next step is to fix the card', () => {
    const attribution = stopAttributionOf({
      category: 'evidence-gap',
      reason: '验收要的文件拿不到',
      missing: ['evidence/t1/report.md'],
    })
    assert.equal(attribution.kind, 'requirement')
    assert.equal(attribution.label, '需求不完善')
    assert.match(attribution.next, /改卡/)
    assert.match(attribution.line, /这次停机属于：需求不完善/)
  })

  test('Y1 copy: a blocked stop copy ends with the requirement attribution line', () => {
    const copy = blockedStopCopyOf(
      '验收点名的证据文件读不到',
      '补齐证据后重新验收',
      ['evidence/t1/report.md'],
    )
    assert.equal(copy.attribution.kind, 'requirement')
    assert.ok(copy.reason.endsWith(copy.attribution.line), 'the line sits at the end of the copy')
    assert.match(copy.reason, /需求不完善/)
    assert.match(copy.attribution.next, /改卡/)
  })
})

describe('Y2 · 环境前置没摸清 → 技术调研不足', () => {
  test('Y2: timeout categories and missing commands / credentials point at the preflight checklist', () => {
    const timeout = stopAttributionOf({ category: 'infra-timeout' })
    assert.equal(timeout.kind, 'research')
    assert.match(timeout.line, /这次停机属于：技术调研不足/)
    assert.match(timeout.next, /补进发车体检清单/)

    const command = stopAttributionOf({ reason: '缺少命令 pnpm' })
    assert.equal(command.kind, 'research')

    const credential = stopAttributionOf({ reason: '凭据缺失：GITHUB_TOKEN 未设置' })
    assert.equal(credential.kind, 'research')
  })

  test('Y2 copy: a missing command is reported as research, not as a question', () => {
    const copy = blockedStopCopyOf('缺少命令 pnpm', '装好命令后重新发车')
    assert.equal(copy.attribution.kind, 'research')
    assert.match(copy.reason, /这次停机属于：技术调研不足/)
    assert.match(copy.reason, /补进发车体检清单/)
  })
})

describe('Y3 · 执行侧返工 → 实现问题（正常返工）', () => {
  test('Y3: attempt limit and drift are execution causes, not card defects', () => {
    const attempt = stopAttributionOf({ category: 'attempt-limit' })
    assert.equal(attempt.kind, 'execution')
    assert.match(attempt.label, /正常返工/)
    assert.match(attempt.line, /实现问题（正常返工）/)

    const drift = stopAttributionOf({ category: 'drift-detected', reason: '目标漂移' })
    assert.equal(drift.kind, 'execution')
  })

  test('Y3 copy: the attempt-limit copy carries the execution attribution', () => {
    const copy = attemptLimitCopyOf({
      limit: 50, taskId: 'T1', reason: '探针未全部通过', missing: ['src/other.md'],
    })
    assert.equal(copy.attribution.kind, 'execution')
    assert.match(copy.reason, /这次停机属于：实现问题（正常返工）/)
  })
})

describe('Y4 · 判不出 → unknown（不猜）', () => {
  test('Y4: a human-gate reason that matches no rule stays unknown', () => {
    const attribution = stopAttributionOf({ category: 'human-gate', reason: '人工红线：等待批复' })
    assert.equal(attribution.kind, 'unknown')
    assert.equal(attribution.label, '未判定')
    assert.doesNotMatch(attribution.line, /需求不完善|技术调研不足|实现问题/)
    assert.match(attribution.explanation, /不猜/)
  })

  test('Y4: empty facts never fabricate a cause', () => {
    assert.equal(stopAttributionOf({}).kind, 'unknown')
    assert.equal(stopAttributionOf({ reason: '' }).kind, 'unknown')
  })
})

describe('Y5 · 只报告、不询问', () => {
  const banned = ['请确认', '请选择', '要不要', '是否继续']

  test('Y5: every stop copy ends with an attribution line and asks the human nothing', () => {
    const copies = [
      progressFuseCopyOf({
        rounds: 2, newChange: false, newEvidence: false, newCommand: false,
        reason: '探针未全部通过', missing: ['P1'],
      }),
      attemptLimitCopyOf({ limit: 50, taskId: 'T1', reason: '探针未全部通过', missing: ['P1'] }),
      blockedStopCopyOf('范围变更等待人工批准', '在界面上批准或拒绝该请求', ['人工批准或拒绝这份扩域申请']),
      reviewBlockedCopyOf({ final: false, round: 1, completed: 0, path: 'review/round-1.md' }),
      spendLimitCopyOf({ limit: 500000, actual: 600000 }),
    ]
    for (const copy of copies) {
      for (const text of [copy.reason, copy.next, copy.attribution.line, copy.attribution.next]) {
        for (const phrase of banned) {
          assert.equal(text.includes(phrase), false, `${phrase} must never appear in a stop copy: ${text}`)
        }
      }
      assert.ok(copy.reason.trimEnd().endsWith(copy.attribution.line), `missing attribution line: ${copy.reason}`)
      assert.match(copy.reason, /这次停机属于：/)
      assert.deepEqual(stopCopyProblemsOf(copy.reason), [], `internal word in: ${copy.reason}`)
    }
  })
})

describe('Y6 · 旧台账 / 旧事件读成 unknown', () => {
  test('Y6 pure: missing or invalid attribution fields never throw and read as unknown', () => {
    assert.equal(recordedAttributionOf(undefined), 'unknown')
    assert.equal(recordedAttributionOf({ reason: '卡住', next: '换方法' }), 'unknown')
    assert.equal(recordedAttributionOf({ blocked: { reason: '卡住' } }), 'unknown')
    assert.equal(recordedAttributionOf({ attribution: 'bogus' }), 'unknown')
    assert.equal(recordedAttributionOf({ attribution: 'requirement' }), 'requirement')
    assert.equal(recordedAttributionOf({ blocked: { attribution: 'execution' } }), 'execution')
  })

  test('Y6 reader: a blocked run with no attribution reads as unknown, then falls back to the event', () => {
    const oldTask: GuardTask = {
      id: 'T1', title: '一', status: 'BLOCKED', scope: [], dependsOn: [], acceptance: [],
      probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [],
      scopeApprovedCount: 0, baselineDirty: {},
      blocked: { reason: '卡住', next: '换方法', remainingCandidates: [], at: 1 },
    }
    assert.equal(recordedAttributionFor({ tasks: [oldTask] }, []), 'unknown')
    assert.equal(recordedAttributionFor({ tasks: [], attribution: undefined }, [
      { type: 'run.blocked', reason: '卡住' },
    ]), 'unknown')
    assert.equal(recordedAttributionFor({ tasks: [], attribution: undefined }, [
      { type: 'run.blocked', reason: '卡住', attribution: 'research' },
    ]), 'research')
  })

  test('Y6 integration: a legacy ledger without attribution is readable and reports unknown', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'guard-attribution-legacy-'))
    roots.push(cwd)
    const runId = 'legacy-attribution'
    const dir = join(cwd, 'docs', 'guard', runId)
    await mkdir(join(dir, 'requests'), { recursive: true })
    // 手写老台账：没有 `attribution`，也没有 `state.jsonl`。
    const legacyState = {
      version: 1, runId, goal: '老目标', acceptance: '老验收', discipline: '老纪律',
      tasks: [{
        id: 'T1', title: '一', status: 'BLOCKED', scope: [], dependsOn: [], acceptance: [],
        probes: [], requiredProbes: [], probeResults: {}, evidence: [], attempts: [],
        scopeApprovedCount: 0, baselineDirty: {},
        blocked: { reason: '人工红线：等待批复', next: '按老办法处理', remainingCandidates: [], at: 1 },
      }],
      activeTaskIds: [], parallel: 1, enforcement: 'enforce', worktree: { enabled: false },
      milestoneEvery: 3, status: 'blocked', goalBlocked: '人工红线：等待批复',
      goalBlockKind: 'unrunnable', createdAt: 1, updatedAt: 2,
    }
    const legacyMeta = {
      version: 1, runId, sessionId: 's-legacy', epoch: 1, phase: 'blocked',
      setup: { goal: true, anchors: true, guard: true, firstMessage: true },
      mirror: { mode: 'off' }, createdAt: 1, updatedAt: 2,
    }
    await writeFile(join(dir, 'tasks.json'), JSON.stringify(legacyState), 'utf8')
    await writeFile(join(dir, 'run.json'), JSON.stringify(legacyMeta), 'utf8')

    const summary = await findSupervisorRun(cwd, 's-legacy')
    assert.ok(summary !== null, 'an old ledger must stay readable')
    assert.equal(summary.attribution, 'unknown', 'no record is not a guessed cause')
    assert.equal(summary.blockCategory, 'human-gate')
  })

  test('Y6 integration: a new blocked run persists its attribution on the task, the run and both events', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    await store.updateMeta(meta => (meta === null ? null : { ...meta, sessionId: 's-attr' }))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    await auditTurn(deps)
    await auditTurn(deps)
    const state = await stateOf(store)
    assert.equal(state.status, 'blocked')
    assert.equal(state.tasks[0]?.blocked?.attribution, 'execution', 'the fuse is normal rework')
    assert.equal(state.attribution, 'execution', 'the run records the same fact')

    const events = await eventsOf(cwd, runId)
    const taskBlocked = events.find(event => event.type === 'task.blocked')
    const runBlocked = events.find(event => event.type === 'run.blocked')
    assert.equal(taskBlocked?.attribution, 'execution')
    assert.equal(runBlocked?.attribution, 'execution')
    assert.match(String(taskBlocked?.reason), /这次停机属于：实现问题（正常返工）/)

    const summary = await findSupervisorRun(cwd, 's-attr')
    assert.equal(summary?.attribution, 'execution')
  })

  test('Y6 integration: a spend stop persists research and the copy asks nothing', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '预估花费 500k；最多花 500k tokens；把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    await store.updateMeta(meta => (meta === null ? null : { ...meta, sessionId: 's-attr' }))
    const deps = depsOf(cwd, runId, fakeCtx(600000))

    await auditTask(deps, 'T1')
    const state = await stateOf(store)
    assert.equal(state.status, 'blocked')
    assert.equal(state.goalBlockKind, 'spend-limit')
    assert.equal(state.attribution, 'research')
    assert.match(state.goalBlocked ?? '', /这次停机属于：技术调研不足/)
    assert.equal(['请确认', '请选择', '要不要', '是否继续'].some(phrase => (state.goalBlocked ?? '').includes(phrase)), false)

    const runBlocked = (await eventsOf(cwd, runId)).find(event => event.type === 'run.blocked')
    assert.equal(runBlocked?.attribution, 'research')
  })
})

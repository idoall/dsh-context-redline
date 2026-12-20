import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { auditTask, auditTurn, canResume, resumeBlockedRun } from '../../src/host/goal-supervisor/loop'
import {
  EXPERIMENT_PROGRESS_FUSE_LIMIT, PROGRESS_FUSE_LIMIT, nextProgressOf, progressFuseLimitOf,
  type ProgressSignals,
} from '../../src/host/goal-supervisor/progress'
import { spendDecisionOf, spendPolicyOf } from '../../src/host/goal-supervisor/spend'
import {
  attemptLimitCopyOf, blockedStopCopyOf, progressFuseCopyOf, reviewBlockedCopyOf,
  spendAlertCopyOf, spendLimitCopyOf, stopCopyProblemsOf,
} from '../../src/host/goal-supervisor/runtime-copy'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-fuse-'))
  roots.push(root)
  await run('git', ['init', '-q'], { cwd: root })
  await run('git', ['config', 'user.email', 'guard@test'], { cwd: root })
  await run('git', ['config', 'user.name', 'guard'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-qm', 'base'], { cwd: root })
  return root
}

const EMPTY: ProgressSignals = { evidence: [], commands: [] }

/**
 * One fake host context. `actualSpend` is what the session-cost projection
 * reports; `undefined` means the host cannot answer (unknown != 0).
 */
function fakeCtx(actualSpend: number | undefined, onBlock?: (message: string) => void) {
  return {
    get(name: string) {
      if (name === 'sessions') return { get: () => ({ id: 's-runtime' }) }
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
          block: (_agent: unknown, _ref: unknown, reason: { code: string; message: string }) => { onBlock?.(reason.message) },
        }
      }
      return undefined
    },
  }
}

function depsOf(cwd: string, runId: string, ctx: unknown) {
  return {
    ctx: ctx as { get(name: string): unknown },
    agent: { id: 's-runtime' },
    cwd,
    runId,
    store: new GuardStore(join(cwd, 'docs/guard', runId)),
  }
}

async function prepared(cwd: string, goal: string, acceptance = 'src/report.md 存在；src/other.md 存在'): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal,
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: `T1 | 落盘 | ${acceptance} | src/**`,
  })
  return result.runId
}

/**
 * R5 · 一条声明成 experiment、且带一条会一直失败的探针的任务。
 *
 * 命令信号第一轮是新的（`P1:fail`），之后完全不变；没有任何证据文件，也不写文件，
 * 所以从第二轮起每轮都「没有新东西」——唯一的变量就是任务类型和熔断阈值。
 */
async function preparedExperiment(cwd: string): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal: '把调优实验跑到位', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 调优 | src/report.md 存在 | src/**',
    taskKinds: { T1: 'experiment' },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'missing.ts' }, enabled: true }],
  })
  return result.runId
}

/**
 * R5 · 一条**只能靠内容指纹发现**进展的实验任务。
 *
 * 验收证据落在运行目录里（`runRoot/logs/result.json`）：它不在工作区 diff 里，也不在
 * 任务写域里，所以改它的内容时 `changeHash` 一动不动 —— 唯一能看见「新一轮真实数据」
 * 的信号就是证据内容指纹。另一条验收（`src/missing.md`）一直缺失，保证任务每次都被
 * 判红、走效率熔断那条分支。
 */
async function preparedEvidence(cwd: string): Promise<string> {
  const result = await prepareGuardRun(cwd, {
    goal: '把实验数据写进同一份证据', acceptance: '所有任务 DONE', discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 实验 | logs/result.json 存在；src/missing.md 存在 | src/**',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'missing.ts' }, enabled: true }],
  })
  return result.runId
}

async function stateOf(store: GuardStore): Promise<GuardState> {
  const state = await store.readState()
  assert.ok(state !== null, 'the ledger must exist')
  return state
}

async function metaPhase(store: GuardStore): Promise<string | undefined> {
  const meta = await store.readMeta()
  return meta?.phase
}

describe('S1–S3 · progress fuse counts the first empty round and resets on anything new', () => {
  test('S1 pure: the first round with no signal is one strike, not a fuse', () => {
    const verdict = nextProgressOf(undefined, EMPTY)
    assert.equal(verdict.progressed, false)
    assert.equal(verdict.streak, 1)
  })

  test('S2 pure: two consecutive empty rounds reach the fuse', () => {
    const first = nextProgressOf(undefined, EMPTY)
    const second = nextProgressOf({ signals: EMPTY, streak: first.streak }, EMPTY)
    assert.equal(second.progressed, false)
    assert.equal(second.streak, PROGRESS_FUSE_LIMIT)
    assert.equal(second.streak, 2, 'the table pins two rounds')
  })

  test('S3 pure: a new evidence file alone resets the streak', () => {
    const first = nextProgressOf(undefined, EMPTY)
    const second = nextProgressOf(
      { signals: EMPTY, streak: first.streak },
      { evidence: ['file:evidence/t1/report.json'], commands: [] },
    )
    assert.equal(second.newEvidence, true)
    assert.equal(second.newChange, false)
    assert.equal(second.newCommand, false)
    assert.equal(second.progressed, true)
    assert.equal(second.streak, 0)
  })

  test('S3b pure: a new command record alone resets the streak; a repeated one does not', () => {
    const previous = { signals: { evidence: [], commands: ['P1:fail'] }, streak: 1 }
    assert.equal(nextProgressOf(previous, { evidence: [], commands: ['P1:fail'] }).streak, 2)
    const flipped = nextProgressOf(previous, { evidence: [], commands: ['P1:pass'] })
    assert.equal(flipped.newCommand, true)
    assert.equal(flipped.streak, 0)
  })

  test('S1/S2 integration: one empty audit keeps running, the second one blocks', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    await auditTurn(deps)
    let state = await stateOf(store)
    assert.equal(state.status, 'active')
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(state.tasks[0]?.stall?.streak, 1,
      'the first round with nothing new counts once instead of being a free baseline')

    await auditTurn(deps)
    state = await stateOf(store)
    assert.equal(state.status, 'blocked')
    assert.equal(state.tasks[0]?.status, 'BLOCKED')
    const reason = state.tasks[0]?.blocked?.reason ?? ''
    assert.match(reason, /连续 2 轮没有产生新东西/)
    assert.match(reason, /工作区\/提交 diff/)
    assert.match(reason, /证据文件/)
    assert.match(reason, /命令执行/)
    assert.deepEqual(stopCopyProblemsOf(reason), [], `stop copy must stay human: ${reason}`)
  })

  test('S3 integration: a new evidence file on round two resets the counter', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 1)

    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'report.md'), 'real evidence\n')
    await auditTurn(deps)
    const state = await stateOf(store)
    assert.notEqual(state.status, 'blocked', 'new evidence must not trip the fuse')
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS', 'the task is still missing src/other.md')
    assert.equal(state.tasks[0]?.stall?.streak, 0, 'a new evidence file clears the streak')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string })
    assert.ok(!events.some(event => event.type === 'stall.paused'), 'no fuse event on the reset round')
  })
})

// ---------------------------------------------------------------------------
// R5 · 阈值按任务类型：普通任务 2 轮，实验/调优 4 轮
//
// 判定表：
//   R5a 唯一判据 `progressFuseLimitOf`：experiment → 4，其余（含缺省）→ 2；
//   R5b experiment 连续 2 轮没有新东西**不**熔断，连续 4 轮才熔断；
//   R5c behavior（既有用例 S1/S2）仍然 2 轮熔断（反向控制，不许整体放宽）。
// ---------------------------------------------------------------------------
describe('R5 · the fuse limit follows the declared task kind', () => {
  test('R5a pure: one function owns the limit (experiment 4, everything else 2)', () => {
    assert.equal(EXPERIMENT_PROGRESS_FUSE_LIMIT, 4)
    assert.equal(progressFuseLimitOf('experiment'), 4)
    for (const kind of ['behavior', 'refactor', 'docs', undefined] as const) {
      assert.equal(progressFuseLimitOf(kind), PROGRESS_FUSE_LIMIT, String(kind))
    }
  })

  test('R5b integration: an experiment task survives two empty rounds and fuses on the fourth', async () => {
    const cwd = await repo()
    const runId = await preparedExperiment(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    // Round 1 is a baseline: the first probe run is a new command record.
    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 0)

    // Two empty rounds are NOT enough for an experiment task.
    for (const expected of [1, 2]) {
      await auditTurn(deps)
      const state = await stateOf(store)
      assert.equal(state.tasks[0]?.status, 'IN_PROGRESS', `streak ${expected} must keep the experiment open`)
      assert.equal(state.tasks[0]?.stall?.streak, expected)
    }

    // The fourth consecutive empty round is the fuse.
    await auditTurn(deps)
    await auditTurn(deps)
    const blocked = await stateOf(store)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.tasks[0]?.status, 'BLOCKED')
    const reason = blocked.tasks[0]?.blocked?.reason ?? ''
    assert.match(reason, /连续 4 轮没有产生新东西/)
    assert.deepEqual(stopCopyProblemsOf(reason), [], reason)
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string; streak?: number })
    assert.ok(events.some(event => event.type === 'stall.paused' && event.streak === 4))
  })
})

// ---------------------------------------------------------------------------
// R5 · 验收证据按**内容指纹**判进展（路径相同、内容变了 = 新进展）
//
// 判定表：
//   R5d 往同一个验收证据文件写进新内容 → 连击归零（实验/调优的正常动作）；
//   R5e 原地重复写相同内容 → 仍然算没有进展，连击继续累加并熔断；
//   R5f 只改 notes.md 不是逃生通道：连击继续累加并熔断。
// ---------------------------------------------------------------------------
describe('R5 · acceptance evidence counts by content, not by path', () => {
  test('R5d + R5e integration: new bytes reset the streak, identical bytes do not', async () => {
    const cwd = await repo()
    const runId = await preparedEvidence(cwd)
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))
    // 运行目录里的证据：不在 diff 里，只有内容指纹能发现它变了。
    const report = join(store.root, 'logs', 'result.json')

    await mkdir(join(store.root, 'logs'), { recursive: true })
    await writeFile(report, 'round 1\n')
    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 0, 'the first evidence is new information')

    // Same bytes again: not progress.
    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 1)

    // New bytes in the SAME file: progress, the streak resets.
    await writeFile(report, 'round 2\n')
    await auditTurn(deps)
    const afterNewBytes = await stateOf(store)
    assert.equal(afterNewBytes.status, 'active')
    assert.equal(afterNewBytes.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(afterNewBytes.tasks[0]?.stall?.streak, 0, 'new evidence content resets the fuse')

    // Identical bytes accumulate again and reach the ordinary limit.
    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 1)
    await auditTurn(deps)
    const blocked = await stateOf(store)
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.tasks[0]?.blocked?.reason ?? '', /连续 2 轮没有产生新东西/)
  })

  test('R5f integration: rewriting notes.md alone never resets the fuse', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, 'missing.ts')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    // 这条 run 没有探针：第一轮就是「没有信号」的基线，记 1 连击。
    await auditTurn(deps)
    assert.equal((await stateOf(store)).tasks[0]?.stall?.streak, 1)

    // 换一份笔记内容再审计：笔记不是进展信号，连击继续加到 2 并熔断。
    // 若把 notes.md 当逃生通道，这里会看到 streak 0 / IN_PROGRESS。
    await writeFile(store.notesPath('T1'), '## 记录（自由格式）\n\n本轮假设：也许只是缓存。写成这样也算干过活吗？\n', 'utf8')
    await auditTurn(deps)
    const blocked = await stateOf(store)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.tasks[0]?.status, 'BLOCKED', blocked.tasks[0]?.blocked?.reason ?? '')
    assert.match(blocked.tasks[0]?.blocked?.reason ?? '', /连续 2 轮没有产生新东西/)
  })
})

describe('S4–S6 · spend is an alert by default and a stop only when the card says so', () => {
  test('S4 pure: 2.1x the estimate alerts without stopping', () => {
    const policy = spendPolicyOf('预估花费 100k tokens；把目标漂移修好')
    assert.equal(policy.estimate, 100000)
    const decision = spendDecisionOf(policy, 210000)
    assert.equal(decision.stop, undefined, 'no card limit means no stop')
    assert.match(decision.alert ?? '', /花费异常/)
    assert.match(decision.alert ?? '', /100,000/)
    assert.match(decision.alert ?? '', /210,000/)
    assert.match(decision.alert ?? '', /建议换策略/)
  })

  test('S5 pure: 10x the estimate still does not stop; there is no hidden ceiling', () => {
    const policy = spendPolicyOf('预估花费 100k tokens')
    assert.equal(policy.limit, undefined)
    const decision = spendDecisionOf(policy, 1_000_000)
    assert.equal(decision.stop, undefined, '没有写上限就永远不因花费调停')
    assert.match(decision.alert ?? '', /1,000,000/)
  })

  test('S6 guard: a time phrase is not a spend cap', () => {
    assert.equal(spendPolicyOf('最多花 5 分钟').limit, undefined)
    const mixed = spendPolicyOf('最多花 5 分钟；预估花费 100k')
    assert.equal(mixed.limit, undefined, '5 分钟 must never become a hard cost limit')
    assert.equal(mixed.estimate, 100000)
  })

  test('S6 pure: an explicit 最多花 500k stops at 600k and names both numbers', () => {
    const policy = spendPolicyOf('预估花费 500k；最多花 500k tokens')
    assert.equal(policy.limit, 500000)
    const decision = spendDecisionOf(policy, 600000)
    assert.ok(decision.stop !== undefined, 'an explicit cap is a hard guard')
    assert.match(decision.stop?.reason ?? '', /500,000/)
    assert.match(decision.stop?.reason ?? '', /600,000/)
    assert.deepEqual(stopCopyProblemsOf(decision.stop?.reason ?? ''), [])
  })

  test('S4 integration: a real audit writes the alert, keeps running and keeps phase running', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '预估花费 100k tokens；把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(210000))

    await auditTask(deps, 'T1')
    const state = await stateOf(store)
    assert.equal(state.status, 'active', 'the alert must not stop the run')
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(state.spend?.actual, 210000)
    assert.match(state.spend?.alert ?? '', /花费异常/)
    assert.match(state.spend?.alert ?? '', /建议换策略/)
    assert.equal(state.spend?.stopReason, undefined)
    assert.equal(await metaPhase(store), 'running')
    const events = (await readFile(join(cwd, 'docs/guard', runId, 'state.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string })
    assert.ok(events.some(event => event.type === 'spend.alert'), 'the crossing is auditable')
  })

  test('S5 integration: 10x with no card limit neither stops nor changes phase', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '预估花费 100k tokens；把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(1_000_000))

    await auditTask(deps, 'T1')
    const state = await stateOf(store)
    assert.equal(state.status, 'active', '10x without a limit must still run')
    assert.equal(state.tasks[0]?.status, 'IN_PROGRESS')
    assert.equal(state.spend?.limit, undefined)
    assert.equal(state.spend?.stopReason, undefined)
    assert.equal(await metaPhase(store), 'running')
  })

  test('S6 integration: an explicit cap stops the run, names the numbers and blocks phase', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '预估花费 500k；最多花 500k tokens；把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    let goalBlocked: string | undefined
    const deps = depsOf(cwd, runId, fakeCtx(600000, message => { goalBlocked = message }))

    await auditTask(deps, 'T1')
    const state = await stateOf(store)
    assert.equal(state.status, 'blocked', 'an explicit cap is enforced')
    assert.equal(state.goalBlockKind, 'spend-limit')
    assert.match(state.goalBlocked ?? '', /500,000/)
    assert.match(state.goalBlocked ?? '', /600,000/)
    assert.match(goalBlocked ?? '', /500,000/)
    assert.deepEqual(stopCopyProblemsOf(state.goalBlocked ?? ''), [])
    assert.equal(await metaPhase(store), 'blocked')
    assert.equal(canResume(state).ok, false, 'a spend stop is not cleared by a plain continue')
  })
})

describe('S7–S8 · run.json phase expresses blocked and returns to running', () => {
  test('S7 integration: a blocked task writes phase blocked and a readable summary category', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    await store.updateMeta(meta => (meta === null ? null : { ...meta, sessionId: 's-runtime' }))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    await auditTurn(deps)
    await auditTurn(deps)
    const state = await stateOf(store)
    assert.equal(state.status, 'blocked')
    assert.equal(await metaPhase(store), 'blocked')

    const summary = await findSupervisorRun(cwd, 's-runtime')
    assert.ok(summary !== null, 'the run must remain readable')
    assert.equal(summary?.phase, 'blocked')
    assert.equal(typeof summary?.blockCategory, 'string', 'the card can name why it stopped')
    assert.notEqual(summary?.blockCategory, undefined)
  })

  test('S8 integration: resuming blocked returns phase to running and never rewrites old events', async () => {
    const cwd = await repo()
    const runId = await prepared(cwd, '把目标漂移修好')
    const store = new GuardStore(join(cwd, 'docs/guard', runId))
    const deps = depsOf(cwd, runId, fakeCtx(undefined))

    await auditTurn(deps)
    await auditTurn(deps)
    const blocked = await stateOf(store)
    assert.equal(blocked.status, 'blocked')
    assert.equal(await metaPhase(store), 'blocked')

    const logPath = join(cwd, 'docs/guard', runId, 'state.jsonl')
    const before = await readFile(logPath, 'utf8')
    const resumed = await resumeBlockedRun(store, '人工继续：测试恢复')
    assert.equal(resumed.ok, true)
    assert.equal((await stateOf(store)).status, 'active')
    assert.equal(await metaPhase(store), 'running')
    const after = await readFile(logPath, 'utf8')
    assert.ok(after.startsWith(before), 'state.jsonl is append-only: every old byte stays')
    assert.match(after.slice(before.length), /"type":"run\.resumed"/)
    assert.match(after.slice(before.length), /"type":"task\.unblocked"/)
  })
})

describe('S9 · every stop copy is human and free of internal vocabulary', () => {
  const banned = ['原地打转', 'stall', 'unknown', 'spinning']
  test('S9: fuse / attempt / block / spend copy never leaks an internal word', () => {
    const fuse = progressFuseCopyOf({
      rounds: 2, newChange: false, newEvidence: false, newCommand: false,
      reason: '探针未全部通过', missing: ['P1'],
    })
    const attempt = attemptLimitCopyOf({ limit: 50, taskId: 'T1', reason: '探针未全部通过', missing: ['P1'] })
    const block = blockedStopCopyOf('范围变更等待人工批准', '在界面上批准或拒绝该请求', ['人工批准或拒绝这份扩域申请'])
    const spendStop = spendLimitCopyOf({ limit: 500000, actual: 600000 })
    const spendAlert = spendAlertCopyOf({ estimate: 100000, actual: 210000 })
    const review = reviewBlockedCopyOf({ final: false, round: 1, completed: 0, path: 'review/round-1.md' })
    const texts = [fuse.reason, fuse.next, attempt.reason, attempt.next, block.reason, block.next,
      spendStop.reason, spendStop.next, spendAlert, review.reason, review.next]
    for (const text of texts) {
      assert.deepEqual(stopCopyProblemsOf(text), [], `internal word in: ${text}`)
      for (const word of banned) assert.equal(text.includes(word), false, `${word} leaked into: ${text}`)
    }
    assert.match(fuse.reason, /连续 2 轮没有产生新东西/)
    assert.match(fuse.reason, /检查结果/)
    assert.match(spendAlert, /运行不会因为这条提醒停下/)
  })

  test('S9 negative: the detector itself catches a retired phrase', () => {
    assert.deepEqual(stopCopyProblemsOf('判定为原地打转'), ['原地打转'])
    assert.deepEqual(stopCopyProblemsOf('stall detected'), ['stall'])
    assert.deepEqual(stopCopyProblemsOf('result is unknown'), ['unknown'])
  })
})

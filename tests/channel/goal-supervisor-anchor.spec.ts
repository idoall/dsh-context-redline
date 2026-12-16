import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  evidenceDirOf, evidenceDirsOf, evidenceRootFilesOf, frozenCardText, renderNavigation,
} from '../../src/host/goal-supervisor/anchor'
import { acceptancePathsOf, taskAcceptanceOf, type TaskAcceptance } from '../../src/host/goal-supervisor/loop'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'
import { guardHashOf, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  attachSupervisor, forgetSessionAttachments, supervisorRoundOverrideText,
} from '../../src/host/goal-supervisor/attach'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'

function taskOf(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1',
    title: '状态落盘',
    status: 'IN_PROGRESS',
    scope: ['src/host/goal-supervisor'],
    dependsOn: [],
    acceptance: ['文件存在', '测试通过'],
    probes: ['P1'],
    requiredProbes: ['P1'],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
    ...overrides,
  }
}

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261124-demo',
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    goalHash: '0123456789abcdef0123456789abcdef',
    tasks: [taskOf()],
    activeTaskIds: ['T1'],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

/** The card the requirement describes, written out here so the test owns the oracle. */
function expectedCard(goal: string, acceptance: string, discipline: string): string {
  return `目标：${goal}\n\n验收：${acceptance}\n\n纪律：${discipline}`
}

describe('goal-supervisor frozen goal card', () => {
  test('renders goal, acceptance and discipline verbatim, in that order', () => {
    const text = frozenCardText(state())
    assert.equal(text, expectedCard('把目标漂移修好', '所有任务 DONE', '主会话只规划/分派/审查'))
    assert.ok(text.startsWith('目标：'))
    assert.ok(text.includes('\n\n验收：'))
    assert.ok(text.includes('\n\n纪律：'))
  })

  test('a very long card is delivered whole: no clipping, no ellipsis, equal length', () => {
    const goal = '很长的目标描述。'.repeat(400)
    const acceptance = '很长的验收标准。'.repeat(300)
    const discipline = '很长的纪律要求。'.repeat(200)
    const text = frozenCardText(state({ goal, acceptance, discipline }))
    const expected = expectedCard(goal, acceptance, discipline)
    assert.equal(text, expected)
    assert.equal(Buffer.byteLength(text, 'utf8'), Buffer.byteLength(expected, 'utf8'))
    // Truncation is the failure this test exists to catch: a clipped render
    // either loses the tail or leaves a marker behind.
    assert.ok(!text.includes('…'), 'no ellipsis is inserted')
    assert.ok(text.endsWith(`纪律：${discipline}`), 'the discipline tail is intact')
    assert.ok(text.includes(goal.slice(-30)), 'the goal tail is intact')
    assert.ok(text.includes(acceptance.slice(-30)), 'the acceptance tail is intact')
  })

  test('the same ledger renders byte-identical text twice, and an edited card does not', () => {
    const first = frozenCardText(state())
    const second = frozenCardText(state())
    assert.equal(first, second)
    // Negative control: the equality above is not "the function ignores its input".
    assert.notEqual(frozenCardText(state({ goal: '被篡改的目标' })), first)
    assert.notEqual(frozenCardText(state({ acceptance: '被改写的验收' })), first)
    assert.notEqual(frozenCardText(state({ discipline: '被改写的纪律' })), first)
  })
})

describe('goal-supervisor navigation message', () => {
  test('a task switch names the task, its acceptance, its scope and the next step', () => {
    const text = renderNavigation(state(), 'switch')
    assert.match(text, /【督导导航 · 任务切换】/)
    assert.match(text, /当前任务：T1 \| 状态落盘/)
    assert.match(text, /本任务验收：文件存在；测试通过/)
    assert.match(text, /本任务允许改：src\/host\/goal-supervisor/)
    assert.match(text, /下一步：把这一件交给子会话去做/)
  })

  test('H3 导航消息带上非 behavior 的类型；behavior 与旧台账逐字不变', () => {
    const legacy = renderNavigation(state(), 'switch')
    const behavior = renderNavigation(state({ tasks: [taskOf({ kind: 'behavior' })] }), 'switch')
    assert.equal(behavior, legacy, 'behavior 是缺省读法，不许多出内容')
    const docs = renderNavigation(state({ tasks: [taskOf({ kind: 'docs' })] }), 'switch')
    assert.match(docs, /当前任务：T1 \| 状态落盘 \| 类型：docs（只写文档与证据，改动只能是 \.md 或落在 evidence\/ 里）/)
    const parallel = renderNavigation(state({ tasks: [taskOf({ id: 'T1', kind: 'docs' }), taskOf({ id: 'T2', title: '收尾' })], activeTaskIds: ['T1', 'T2'], parallel: 2 }), 'switch')
    assert.match(parallel, /- T1 \| 状态落盘 \| 类型：docs（只写文档与证据，改动只能是 \.md 或落在 evidence\/ 里） \| 允许改：/)
    assert.match(parallel, /- T2 \| 收尾 \| 允许改：/, 'behavior 任务不带类型段')
  })

  test('a task switch points at the evidence the acceptance NAMES, plus the notes file', () => {
    const ledger = state({
      tasks: [taskOf({ acceptance: ['导出报告落在 evidence/T1/report.json', 'pnpm test 退出码 0'] })],
    })
    const text = renderNavigation(ledger, 'switch')
    assert.match(text, /记录和证据位置/)
    // The auditor reads `acceptancePathsOf`, so the pointer must come from there.
    assert.deepEqual(evidenceDirsOf(ledger.tasks[0]!), ['evidence/T1/'])
    assert.match(text, /evidence\/T1\//)
    assert.match(text, /笔记：docs\/guard\/20261124-demo\/tasks\/T1\/notes\.md/)
    assert.ok(!text.includes('evidence/t1/T1/'), 'the hard-coded convention must be gone')
  })

  test('R7-2 a task whose acceptance names no file gets an honest note, never an invented directory', () => {
    const text = renderNavigation(state(), 'switch')
    assert.equal(evidenceDirOf(taskOf()), undefined)
    assert.match(text, /验收没有点名任何文件/)
    assert.ok(!text.includes('evidence/'), text)
  })

  test('an explicit run directory replaces the default docs/guard path', () => {
    const text = renderNavigation(state(), 'switch', { runDir: '.guard/runs/20261124-demo' })
    assert.match(text, /笔记：\.guard\/runs\/20261124-demo\/tasks\/T1\/notes\.md/)
    assert.ok(!text.includes('docs/guard/20261124-demo/tasks/T1/notes.md'))
  })

  test('an acceptance rejection names the failed check, what is missing and how to retry', () => {
    const rejected = state({
      tasks: [taskOf({
        lastAcceptance: { passed: false, reason: '探针未全部通过', missing: ['P1', 'P2'], at: 1 },
      })],
    })
    const text = renderNavigation(rejected, 'rejected')
    assert.match(text, /【督导导航 · 验收打回】/)
    assert.match(text, /没过（T1）：探针未全部通过/)
    assert.match(text, /差这一项：P1、P2/)
    assert.match(text, /下一步：让子会话只补上面「差这一项」/)
    assert.match(text, /不要为了变绿去删测试或改探针/)
  })

  test('a rejection with no recorded failure still names the task and the retry rule', () => {
    const text = renderNavigation(state(), 'rejected')
    assert.match(text, /【督导导航 · 验收打回】/)
    assert.match(text, /当前任务：T1/)
    assert.ok(!text.includes('没过（'), 'nothing failed, so no rejection line is invented')
    assert.match(text, /下一步：让子会话只补上面「差这一项」/)
  })

  // ── W3（review-1 P3-6）· 不许叫模型「去补」它多改的路径 ────────────────────
  // 判定表：
  //   W3a 只写证据被打回 → 导航只显示「只改了 evidence/…」这类原因，不出现「只补这一项」
  //   W3b docs 越界 → 同上并点名路径
  // 这两类失败没有「还没做的项」，改法写在 reason 里；`missing` 为空时导航只显示 reason。
  /**
   * 打回状态由**真正的判定**产生，而不是手写一份 lastAcceptance：否则「把违规路径
   * 塞回 missing」这个变异不会被这条用例抓到（渲染层看不出 missing 是怎么来的）。
   */
  async function rejectionOf(
    kind: GuardTask['kind'],
    changed: readonly string[],
  ): Promise<{ readonly text: string; readonly missing: readonly string[] }> {
    const base = state({
      tasks: [taskOf({
        ...(kind === undefined ? {} : { kind }),
        probes: [],
        requiredProbes: [],
      })],
    })
    const task = base.tasks[0]!
    const acceptance = await taskAcceptanceOf({
      cwd: tmpdir(),
      runRoot: join(tmpdir(), 'guard-nav-run'),
      state: base,
      task,
      probes: [],
      results: {},
      outsideScope: [],
      changed,
    })
    assert.equal(acceptance.passed, false)
    const rejected = {
      ...base,
      tasks: [{
        ...task,
        lastAcceptance: { passed: false, reason: acceptance.reason, missing: acceptance.missing, at: 1 },
      }],
    }
    return { text: renderNavigation(rejected, 'rejected'), missing: acceptance.missing }
  }

  test('W3a 只写证据被打回：导航只显示原因，不叫模型去补它刚写完的文件', async () => {
    const { text, missing } = await rejectionOf('behavior', ['evidence/t1/report.md'])
    assert.deepEqual(missing, [], '多写的路径不是「还差」的项')
    assert.match(text, /没过（T1）：只改了 evidence\//)
    assert.match(text, /怎么改/)
    assert.doesNotMatch(text, /差这一项/, text)
    assert.doesNotMatch(text, /只补/, text)
    assert.doesNotMatch(text, /evidence\/t1\/report\.md/, text)
  })

  test('W3b docs 越界被打回：导航只显示原因并点名路径，不叫模型去补多改的文件', async () => {
    const { text, missing } = await rejectionOf('docs', ['scripts/x.mjs'])
    assert.deepEqual(missing, [], '多改的路径不是「还差」的项')
    assert.match(text, /没过（T1）：声明与事实不符/)
    assert.match(text, /scripts\/x\.mjs/)
    assert.doesNotMatch(text, /差这一项/, text)
    assert.doesNotMatch(text, /只补/, text)
  })

  // ── S2（review-2 新发现 4 + review-3 T1/T3 + review-4 W1）· 「只能发车人修」按事实说 ──
  // 判定表：
  //   S2a 手改冻结卡 → 导航不出现那串哈希、不出现「差这一项 / 只补」，也不承诺停机；
  //       下一步是通用那句「等发车人处理」，原因逐字在紧邻的「没过」行里（W1c）。
  //       探针文件读不到/形状不对这两类走同一句（见 loop spec 的 W1a/W1b）。
  //   S2b 混合批次（一条 docs 越界 + 一条只写证据）→ 两条各拿自己那句下一步。
  //   S2b2 混合批次（一条真缺证据 + 一条 docs 越界）→ 只有真缺的那条说「只补这一项」；
  //       多条时「差这一项」带任务前缀，单条时逐字不变。
  //   S2c 真的缺证据文件 → 仍旧「差这一项」+「只补上面差这一项」（反例）。

  /** 打回记录由真正的判定产生，`missing` 与「只能由发车人处理」这一事实都从判定里带出来。 */
  function rejectedOf(base: GuardState, task: GuardTask, acceptance: TaskAcceptance): GuardState {
    return {
      ...base,
      tasks: [{
        ...task,
        lastAcceptance: {
          passed: false,
          reason: acceptance.reason,
          missing: acceptance.missing,
          ...(acceptance.humanOnly === true ? { humanOnly: true } : {}),
          at: 1,
        },
      }],
    }
  }

  test('S2a 手改冻结卡：导航不出现哈希串，也不叫它「只补这一项」', async () => {
    const frozen = {
      goal: '把目标漂移修好',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 状态落盘 | 文件存在；测试通过 | src/host/goal-supervisor',
    }
    const base = state({
      goal: '被人手改过的目标',
      goalHash: guardHashOf(frozen),
      taskTable: frozen.tasks,
      tasks: [taskOf({ probes: [], requiredProbes: [] })],
    })
    const task = base.tasks[0]!
    const acceptance = await taskAcceptanceOf({
      cwd: await workspaceDir(),
      runRoot: join(tmpdir(), 'guard-nav-run'),
      state: base,
      task,
      probes: [],
      results: {},
      outsideScope: [],
      changed: ['src/host/goal-supervisor/loop.ts'],
    })
    assert.equal(acceptance.passed, false)
    assert.deepEqual(acceptance.missing, [], '冻结卡不是「还差这一项」')
    const text = renderNavigation(rejectedOf(base, task, acceptance), 'rejected')
    assert.match(text, /没过（T1）：冻结目标卡哈希已变/)
    assert.match(text, /冻结卡被改动，这条任务按卡无法通过验收/)
    assert.ok(!text.includes(base.goalHash), '64 位哈希不是待办项，导航里不许出现')
    assert.doesNotMatch(text, /差这一项/)
    assert.doesNotMatch(text, /只补/)
    // 没有任何代码真的停机：这句只许陈述「按卡过不了验收」（review-3 T1）。
    assert.doesNotMatch(text, /已停/, '导航不许承诺停机')
    // 这一句不点具体原因：走到这一位的三类事实（卡被改动 / 探针文件读不到 / 形状不对）
    // 各有自己的「没过」行，写死其中一类就会对另外两类说错话（review-4 W1）。
    assert.match(text, /^下一步：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），处理完再继续。$/m)
    assert.doesNotMatch(text, /下一步：冻结卡被改动/, '通用句不许再只对「卡被改动」这一类成立')
  })

  /** 一批里两条不同的打回，每条都由真实判定造出来。 */
  async function mixedBatchOf(
    specs: readonly { readonly task: GuardTask; readonly changed: readonly string[] }[],
  ): Promise<string> {
    const cwd = await workspaceDir()
    const base = state({ tasks: specs.map(spec => spec.task), activeTaskIds: specs.map(spec => spec.task.id), parallel: specs.length })
    const rejected: GuardTask[] = []
    for (const spec of specs) {
      const acceptance = await taskAcceptanceOf({
        cwd,
        runRoot: join(tmpdir(), 'guard-nav-run'),
        state: base,
        task: spec.task,
        probes: [],
        results: {},
        outsideScope: [],
        changed: spec.changed,
      })
      assert.equal(acceptance.passed, false, `${spec.task.id} 应当判红`)
      rejected.push(rejectedOf(base, spec.task, acceptance).tasks[0]!)
    }
    return renderNavigation({ ...base, tasks: rejected }, 'rejected')
  }

  test('S2b 混合批次（docs 越界 + 只写证据）：两条各拿自己那句下一步', async () => {
    const text = await mixedBatchOf([
      { task: taskOf({ id: 'T1', kind: 'docs', probes: [], requiredProbes: [] }), changed: ['scripts/x.mjs'] },
      { task: taskOf({ id: 'T2', title: '写报告', probes: [], requiredProbes: [] }), changed: ['evidence/t2/report.md'] },
    ])
    assert.match(text, /没过（T1）：声明与事实不符/)
    assert.match(text, /没过（T2）：只改了 evidence\//)
    assert.match(text, /下一步（T1）：让子会话按上面 T1 那条「没过」的原因改/)
    assert.match(text, /下一步（T2）：让子会话按上面 T2 那条「没过」的原因改/)
    assert.equal(text.match(/下一步/g)?.length, 2, '每条打回各拿自己那句，不是整批一句')
    assert.doesNotMatch(text, /差这一项/)
    assert.doesNotMatch(text, /只补/)
  })

  test('S2d 一批两条都只能由发车人处理：各带任务前缀，不重复同一句', async () => {
    // humanOnly 的三类打回（卡被改 / 探针读不到 / 形状不对）共用同一句「下一步」。
    // 多条时若不点名，读卡的人只看得到两句一模一样的话，不知道哪句对应哪条任务。
    const text = await mixedBatchOf([
      { task: taskOf({ id: 'T1', probes: ['p1'], requiredProbes: [] }), changed: ['src/a.ts'] },
      { task: taskOf({ id: 'T2', title: '二', probes: ['p2'], requiredProbes: [] }), changed: ['src/b.ts'] },
    ])
    assert.match(text, /^下一步（T1）：这条打回不是子会话能补的/m)
    assert.match(text, /^下一步（T2）：这条打回不是子会话能补的/m)
    assert.equal(text.match(/下一步/g)?.length, 2, '两条各一句，不许整批重复同一句')
  })
  test('S2b2 混合批次（真缺证据 + docs 越界）：只有真缺的那条说「只补这一项」', async () => {
    const text = await mixedBatchOf([
      { task: taskOf({ id: 'T1', acceptance: ['报告落在 evidence/t1/report.json'], probes: [], requiredProbes: [] }), changed: ['src/a.ts'] },
      { task: taskOf({ id: 'T2', title: '写文档', kind: 'docs', probes: [], requiredProbes: [] }), changed: ['scripts/x.mjs'] },
    ])
    // 多条打回时这一行也带任务前缀，否则它和上一行的「没过」靠上下文定界（review-3 T3）。
    assert.match(text, /^（T1）差这一项：evidence\/t1\/report\.json$/m)
    assert.match(text, /下一步（T1）：让子会话只补上面 T1 那条「差这一项」/)
    assert.match(text, /下一步（T2）：让子会话按上面 T2 那条「没过」的原因改/)
    const t2Step = text.split('\n').find(line => line.startsWith('下一步（T2）')) ?? ''
    assert.doesNotMatch(t2Step, /只补/, `T2 那条没有「还没做的项」，不许收到相反的下一步：${t2Step}`)
  })

  test('S2c 真的缺证据文件：仍旧「差这一项」+「只补上面差这一项」', async () => {
    const text = await mixedBatchOf([
      { task: taskOf({ acceptance: ['报告落在 evidence/t1/report.json'], probes: [], requiredProbes: [] }), changed: ['src/a.ts'] },
    ])
    // 单条打回：这一行与旧导航逐字相同，不许多出任务前缀（review-3 T3）。
    assert.match(text, /^差这一项：evidence\/t1\/report\.json$/m)
    assert.doesNotMatch(text, /（T1）差这一项/)
    assert.match(text, /下一步：让子会话只补上面「差这一项」/)
    assert.doesNotMatch(text, /冻结卡|无法通过验收/, '真缺失不许被说成卡被改动')
  })

  test('says so plainly when there is no task in flight', () => {
    const done = state({ tasks: [], activeTaskIds: [], status: 'completed' })
    const text = renderNavigation(done, 'switch')
    assert.match(text, /当前没有在途任务/)
    assert.ok(!text.includes('evidence/'), 'no task, no path pointer')
  })

  test('a parallel batch lists every running task with its own scope', () => {
    const parallel = state({
      tasks: [
        taskOf({ id: 'T1', scope: ['a.ts'] }),
        taskOf({ id: 'T2', title: '并行第二条', scope: ['b.ts'] }),
      ],
      activeTaskIds: ['T1', 'T2'],
      parallel: 2,
    })
    const text = renderNavigation(parallel, 'switch')
    assert.match(text, /并行在途 2 条：T1、T2/)
    assert.match(text, /- T1 \| 状态落盘 \| 允许改：a\.ts/)
    assert.match(text, /- T2 \| 并行第二条 \| 允许改：b\.ts/)
    assert.match(text, /- T1：验收没有点名任何文件/)
    assert.match(text, /- T2：验收没有点名任何文件/)
  })

  // ── R2 · 导航带出冻结探针与自验 / 账本指引 ────────────────────────────────
  // 判定表：
  //   N1 单任务声明了探针 → 导航列出命令；没传命令时只给 id 指针，绝不编命令；
  //   N2 并行在途 → 每条任务一行，没声明探针的任务不出现；
  //   N3 笔记提示带四行迭代账本格式（唯一词表）；
  //   N4 非 humanOnly 的下一步要求派发时交底、子会话当前回合内自验闭环；
  //   N5 humanOnly 的下一步逐字不变，且绝不叫子会话去自验。
  test('N1 单任务：列出冻结探针命令；调用方没给命令时只留 id 指针', () => {
    const withCommand = renderNavigation(state(), 'switch', {
      probes: [{ taskId: 'T1', id: 'P1', command: 'pnpm exec tsc --noEmit' }],
    })
    assert.match(withCommand, /本任务冻结探针：P1 \| pnpm exec tsc --noEmit/)
    const pointerOnly = renderNavigation(state(), 'switch')
    assert.match(pointerOnly, /本任务冻结探针：P1/)
    assert.doesNotMatch(pointerOnly, /P1 \|/)
    // 调用方多给的、任务没声明的 id 不许凭空出现在导航里。
    const unknown = renderNavigation(state(), 'switch', {
      probes: [{ taskId: 'T1', id: 'P9', command: 'rm -rf /' }],
    })
    assert.match(unknown, /本任务冻结探针：P1/)
    assert.ok(!unknown.includes('rm -rf /'), unknown)
  })

  test('N2 并行：每条任务一行，只列声明过探针的任务', () => {
    const parallel = state({
      tasks: [
        taskOf({ id: 'T1', probes: ['P1'], requiredProbes: ['P1'] }),
        taskOf({ id: 'T2', title: '收尾', probes: [], requiredProbes: [] }),
      ],
      activeTaskIds: ['T1', 'T2'],
      parallel: 2,
    })
    const text = renderNavigation(parallel, 'switch', {
      probes: [{ taskId: 'T1', id: 'P1', command: 'node scripts/check.mjs' }],
    })
    assert.match(text, /各任务冻结探针：/)
    assert.match(text, /- T1：P1 \| node scripts\/check\.mjs/)
    assert.ok(!text.includes('- T2：P'), text)
  })

  // N6：`enabled: false` 的探针审计自己都跳过（loop 只跑 enabled 的探针），导航也
  // 不能把它交给子会话 —— 否则子会话被要求跑一条督导根本不会验收的探针。
  test('N6 被禁用的冻结探针不出现在导航里', () => {
    // 单任务、全部禁用：不输出探针小节，且绝不带出命令原话。
    const allDisabled = renderNavigation(state(), 'switch', {
      probes: [{ taskId: 'T1', id: 'P1', disabled: true, command: 'pnpm exec tsc --noEmit' }],
    })
    assert.ok(!allDisabled.includes('本任务冻结探针'), allDisabled)
    assert.ok(!allDisabled.includes('pnpm exec tsc --noEmit'), allDisabled)

    // 同一任务一条 enabled、一条 disabled：只出现 enabled 那条。
    const mixed = state({ tasks: [taskOf({ probes: ['P1', 'P2'], requiredProbes: ['P1'] })] })
    const text = renderNavigation(mixed, 'switch', {
      probes: [
        { taskId: 'T1', id: 'P1', command: 'pnpm exec tsc --noEmit' },
        { taskId: 'T1', id: 'P2', disabled: true, command: 'node scripts/disabled.mjs' },
      ],
    })
    assert.match(text, /本任务冻结探针：P1 \| pnpm exec tsc --noEmit/)
    assert.ok(!text.includes('P2'), text)
    assert.ok(!text.includes('scripts/disabled.mjs'), text)
  })

  test('N7 并行：整条任务的探针全被禁用时不出该任务行；全部禁用时不出探针小节', () => {
    const parallel = state({
      tasks: [
        taskOf({ id: 'T1', probes: ['P1'], requiredProbes: ['P1'] }),
        taskOf({ id: 'T2', title: '收尾', probes: ['P2'], requiredProbes: ['P2'] }),
      ],
      activeTaskIds: ['T1', 'T2'],
      parallel: 2,
    })
    const text = renderNavigation(parallel, 'switch', {
      probes: [
        { taskId: 'T1', id: 'P1', disabled: true, command: 'node scripts/disabled.mjs' },
        { taskId: 'T2', id: 'P2', command: 'node scripts/check.mjs' },
      ],
    })
    assert.match(text, /各任务冻结探针：/)
    assert.match(text, /- T2：P2 \| node scripts\/check\.mjs/)
    assert.ok(!text.includes('- T1：P'), text)
    assert.ok(!text.includes('scripts/disabled.mjs'), text)

    const none = renderNavigation(parallel, 'switch', {
      probes: [
        { taskId: 'T1', id: 'P1', disabled: true },
        { taskId: 'T2', id: 'P2', disabled: true },
      ],
    })
    assert.ok(!none.includes('各任务冻结探针'), none)
  })

  test('N3 笔记提示带四行迭代账本格式（词表只有一份）', () => {
    const text = renderNavigation(state(), 'switch')
    assert.match(text, /「本轮假设 \/ 实测证据 \/ 差距分析 \/ 下轮调整」四行滚动记录/)
    assert.match(text, /笔记：docs\/guard\/20261124-demo\/tasks\/T1\/notes\.md/)
  })

  test('N4 非 humanOnly 的下一步：交底验收与探针、当前回合内自验闭环', () => {
    const switchText = renderNavigation(state(), 'switch')
    assert.match(switchText, /把本任务验收与上面列出的冻结探针命令一并交给子会话/)
    assert.match(switchText, /当前回合内/)
    assert.match(switchText, /没全绿不许提前交差/)
    const missing = state({
      tasks: [taskOf({ lastAcceptance: { passed: false, reason: '探针未全部通过', missing: ['P1'], at: 1 } })],
    })
    const retry = renderNavigation(missing, 'rejected')
    assert.match(retry, /下一步：让子会话只补上面「差这一项」/)
    assert.match(retry, /把本任务验收与上面列出的冻结探针命令一并交给子会话/)
    assert.match(retry, /当前回合内/)
  })

  test('N5 humanOnly 的下一步逐字不变，也不叫子会话去自验', () => {
    const rejected = state({
      tasks: [taskOf({
        lastAcceptance: { passed: false, reason: '冻结目标卡哈希已变', missing: [], humanOnly: true, at: 1 },
      })],
    })
    const text = renderNavigation(rejected, 'rejected')
    assert.match(text, /^下一步：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），处理完再继续。$/m)
    assert.doesNotMatch(text, /当前回合内/)
    assert.doesNotMatch(text, /一并交给子会话/)
  })

  test('carries no byte-budget concept at all', () => {
    for (const reason of ['switch', 'rejected'] as const) {
      const text = renderNavigation(state(), reason)
      assert.doesNotMatch(text, /预算/, text)
      assert.doesNotMatch(text, /字节/, text)
      assert.doesNotMatch(text, /byte|budget/i, text)
      assert.doesNotMatch(text, /…/)
    }
  })

  test('is a pointer, not a second copy of the frozen card', () => {
    const ledger = state()
    const text = renderNavigation(ledger, 'switch')
    // The card's own lines must not be re-sent: that is exactly the per-step
    // duplication v2 removed, and it is what invalidates the prompt prefix.
    assert.doesNotMatch(text, /^目标：/m)
    assert.doesNotMatch(text, /^验收：/m)
    assert.doesNotMatch(text, /^纪律：/m)
    assert.ok(!text.includes(frozenCardText(ledger)))
  })

  test('evidenceDirOf is derived from the task declaration, one source with the auditor', () => {
    const declared = taskOf({
      acceptance: ['报告写 evidence/export/report.json', '日志写 logs/run/t1.log', '测试通过'],
    })
    assert.deepEqual(evidenceDirsOf(declared), ['evidence/export/', 'logs/run/'])
    assert.equal(evidenceDirOf(declared), 'evidence/export/')
    // The reader is the auditor's own: whatever `acceptancePathsOf` sees is what
    // the navigation points at, so the two can never disagree.
    const declaredPaths = declared.acceptance.flatMap(item => acceptancePathsOf(item))
    for (const path of declaredPaths) assert.ok(path.startsWith(evidenceDirOf(declared) ?? '') || evidenceDirsOf(declared).some(dir => path.startsWith(dir)))
    // No declaration → no fabricated folder.
    assert.equal(evidenceDirOf(taskOf({ acceptance: ['按钮文案正确'] })), undefined)
  })
})

// ---------------------------------------------------------------------------
// The pre-step hook: a driven host goal round keeps its bytes, and exactly one
// static override message is appended after it.
//
// v2 removed the per-step state context, so the override text no longer carries
// the live task table — it is the same bytes on every round.
// ---------------------------------------------------------------------------

interface SectionContribution {
  readonly name: string
  readonly order: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
}

type Hook = (...args: unknown[]) => unknown

interface MountedRun {
  readonly cwd: string
  readonly runId: string
  readonly tasksPath: string
  readonly sections: SectionContribution[]
  readonly hooks: Map<string, Hook[]>
  readonly attached: Awaited<ReturnType<typeof attachSupervisor>>
}

const roots: string[] = []
const sessions: string[] = []
let seq = 0

afterEach(async () => {
  for (const id of sessions.splice(0)) forgetSessionAttachments(id)
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function workspaceDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'guard-nav-'))
  roots.push(dir)
  return dir
}

/** Mount one prepared run and capture the prompt contributions it registers. */
async function mountRun(): Promise<MountedRun> {
  const cwd = await workspaceDir()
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
  const sections: SectionContribution[] = []
  const hooks = new Map<string, Hook[]>()
  const sessionId = `nav-anchor-${seq += 1}`
  sessions.push(sessionId)
  const attached = await attachSupervisor({
    ctx: { get: () => undefined } as never,
    agentCtx: {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          section: (input: SectionContribution) => { sections.push(input) },
        }
      },
      on(event: string, hook: Hook) {
        hooks.set(event, [...(hooks.get(event) ?? []), hook])
      },
    } as never,
    agent: { id: sessionId } as never,
    runId,
    cwd,
  })
  return { cwd, runId, tasksPath: join(cwd, 'docs', 'guard', runId, 'tasks.json'), sections, hooks, attached }
}

function textOf(contribution: { readonly text: string | (() => string) }): string {
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

async function patchState(path: string, patch: (state: GuardState) => GuardState): Promise<void> {
  const current = JSON.parse(await readFile(path, 'utf8')) as GuardState
  await writeFile(path, JSON.stringify(patch(current), null, 2), 'utf8')
}

interface StepMessage {
  readonly id: string
  readonly role: string
  readonly content: readonly { readonly type: string; readonly text: string }[]
  readonly source: { readonly kind: string; readonly round?: number; readonly goalId?: string; readonly revision?: number }
}

/** The host `<goal_round>` message `goal-round-driver` injects for a driven round. */
function goalRoundMessage(round: number): StepMessage {
  return {
    id: `goal-round-${round}`,
    role: 'user',
    content: [{
      type: 'text',
      text: `<goal_round round="${round}">\n目标：把目标漂移修好\n完成目标后调用 update_goal(complete)。\n</goal_round>`,
    }],
    source: { kind: 'goal', goalId: 'goal-1', revision: 3, round },
  }
}

function userMessage(id: string, text: string): StepMessage {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * The two checks `goal-round-driver` makes after `next()` resolves
 * (`validReservation` → `sameQueued`): the reserved round still identifies this
 * goal, and the submitted content is byte-identical to the claim.
 */
function validReservation(messages: readonly unknown[], claim: StepMessage): boolean {
  const submitted = messages.find(message =>
    (message as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'goal') as StepMessage | undefined
  if (submitted === undefined) return false
  return submitted.source.goalId === claim.source.goalId
    && submitted.source.revision === claim.source.revision
    && submitted.source.round === claim.source.round
    && isDeepStrictEqual(submitted.content, claim.content)
}

function messageText(message: unknown): string {
  const content = (message as { readonly content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    const face = block as { readonly type?: unknown; readonly text?: unknown }
    return face.type === 'text' && typeof face.text === 'string' ? face.text : ''
  }).join('')
}

async function preStep(mounted: MountedRun, messages: readonly unknown[], next: () => unknown): Promise<unknown> {
  const hook = mounted.hooks.get('agent/pre-step')?.[0]
  assert.ok(hook !== undefined, 'attach installs an agent/pre-step listener')
  return await hook({ agent: {}, messages, turn: 2, step: 1 }, next)
}

describe('goal-supervisor frozen card is a prompt section', () => {
  test('the mount registers the card as a systemPrompt SECTION with its full text', async () => {
    const mounted = await mountRun()
    assert.deepEqual(mounted.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.deepEqual(mounted.sections.map(item => item.order), [RUNTIME_ANCHOR_ORDER])
    assert.equal(mounted.sections[0]?.interpolate, false)
    const card = textOf(mounted.sections[0]!)
    assert.equal(card, expectedCard('把目标漂移修好', '所有任务 DONE', '主会话只规划/分派/审查'))
  })

  test('a rebuilt prompt re-renders the same card bytes, and a task switch does not touch them', async () => {
    const mounted = await mountRun()
    const section = mounted.sections[0]
    assert.ok(section !== undefined)
    const once = textOf(section)
    await patchState(mounted.tasksPath, current => {
      const first = current.tasks[0]!
      return {
        ...current,
        tasks: [
          { ...first, status: 'DONE' as const },
          { ...current.tasks[1]!, status: 'IN_PROGRESS' as const },
        ],
        activeTaskIds: ['T2'],
      }
    })
    await mounted.attached.refresh()
    assert.equal(textOf(section), once, 'a task switch must not rewrite the cached card bytes')
  })
})

describe('goal-supervisor pre-step round override (v2: static text)', () => {
  test('a BLOCKED run rejects the step instead of burning a model round', async () => {
    const mounted = await mountRun()
    await patchState(mounted.tasksPath, current => ({
      ...current,
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）',
      activeTaskIds: [],
    }))
    await mounted.attached.refresh()
    let nextCalls = 0
    const decision = await preStep(mounted, [userMessage('u1', '继续')], () => {
      nextCalls += 1
      return { kind: 'enter', messages: [] }
    })
    assert.deepEqual(decision, { kind: 'reject' })
    assert.equal(nextCalls, 0, 'a rejected step never reaches the model')
  })

  test('a run whose every remaining task is BLOCKED rejects the step too', async () => {
    const mounted = await mountRun()
    await patchState(mounted.tasksPath, current => ({
      ...current,
      status: 'active',
      goalBlocked: undefined,
      activeTaskIds: [],
      tasks: current.tasks.map(task => ({
        ...task,
        status: 'BLOCKED' as const,
        blocked: { reason: '探针一直失败', next: '回退后换个思路', remainingCandidates: [], at: 1 },
      })),
    }))
    await mounted.attached.refresh()
    let nextCalls = 0
    const decision = await preStep(mounted, [userMessage('u1', '继续')], () => {
      nextCalls += 1
      return { kind: 'enter', messages: [] }
    })
    assert.deepEqual(decision, { kind: 'reject' }, 'a human-blocked batch is not a step')
    assert.equal(nextCalls, 0)
  })

  test('a completed run is not rejected: it is an ordinary conversation again', async () => {
    const mounted = await mountRun()
    await patchState(mounted.tasksPath, current => ({
      ...current,
      status: 'completed',
      activeTaskIds: [],
      tasks: current.tasks.map(task => ({ ...task, status: 'DONE' as const })),
    }))
    await mounted.attached.refresh()
    const messages = [userMessage('u1', '继续')]
    const base = { kind: 'enter', messages }
    let nextCalls = 0
    const decision = await preStep(mounted, messages, () => {
      nextCalls += 1
      return base
    })
    assert.equal(nextCalls, 1)
    assert.deepEqual(decision, base, 'a finished run keeps its ordinary behaviour')
  })

  test('the host goal round is preserved byte-for-byte and ONE static override is appended', async () => {
    const mounted = await mountRun()
    const round = goalRoundMessage(1)
    const claim = structuredClone(round)
    const plain = userMessage('m0', '上次的说明')
    const messages = [plain, round]
    let nextCalls = 0
    const decision = await preStep(mounted, messages, () => {
      nextCalls += 1
      return { kind: 'enter', messages }
    }) as { kind: string; messages: unknown[] }
    assert.equal(nextCalls, 1, 'the waterfall still runs')
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 3, 'exactly one navigation message is appended')
    // Zero change on every submitted message: `validReservation` re-checks them.
    assert.ok(isDeepStrictEqual(decision.messages[0], plain))
    assert.ok(isDeepStrictEqual(decision.messages[1], round))
    assert.equal(decision.messages[1], round, 'the goal message object is reused, not copied')
    assert.ok(validReservation(decision.messages, claim), 'validReservation still passes')
    // The control: the naive in-place rewrite is exactly what the host rejects.
    const naive = decision.messages.map(message =>
      (message as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'goal'
        ? {
          ...(message as StepMessage),
          content: [...(message as StepMessage).content, { type: 'text', text: '覆盖' }],
        }
        : message)
    assert.equal(validReservation(naive, claim), false, 'rewriting the round message breaks validReservation')
    const appended = decision.messages[2] as StepMessage
    assert.deepEqual(appended.source, { kind: 'user' }, 'the override never forges a goal source')
    // The override is the module's own text, byte for byte: no per-round state.
    assert.equal(messageText(appended), supervisorRoundOverrideText())
    assert.match(messageText(appended), /<supervisor_round_override>/)
    assert.match(messageText(appended), /<\/supervisor_round_override>/)
    // Plain words only: the main session is told its job, not an internal name.
    assert.match(messageText(appended), /督导托管/)
    assert.match(messageText(appended), /只规划|职责/)
    assert.doesNotMatch(messageText(appended), /scope/i, 'no internal vocabulary in the round override')
    assert.match(messageText(appended), /update_goal\(complete\)/)
    assert.doesNotMatch(messageText(appended), /当前任务：T\d/, 'the task table stays out of the round override')
  })

  test('several goal rounds all survive and only one override is appended', async () => {
    const mounted = await mountRun()
    const first = goalRoundMessage(1)
    const second = goalRoundMessage(2)
    const messages = [first, userMessage('m1', '中间说明'), second]
    const decision = await preStep(mounted, messages, () => ({ kind: 'enter', messages })) as {
      kind: string
      messages: unknown[]
    }
    assert.equal(decision.messages.length, 4)
    assert.ok(isDeepStrictEqual(decision.messages.slice(0, 3), messages), 'every round is untouched')
    assert.equal(decision.messages[0], first)
    assert.equal(decision.messages[2], second)
    const overrides = decision.messages.filter(message => messageText(message).includes('<supervisor_round_override>'))
    assert.equal(overrides.length, 1, 'one override, not one per round')
    assert.equal(decision.messages[3], overrides[0], 'the override is the LAST message')
  })

  test('without a goal round the pre-step appends nothing and audits nothing', async () => {
    const mounted = await mountRun()
    const notesPath = join(mounted.cwd, 'docs', 'guard', mounted.runId, 'tasks', 'T1', 'notes.md')
    await writeFile(join(mounted.cwd, 'a.ts'), 'ok')
    // v2: notes are free-form records, not a trigger. Appending one must not make
    // the pre-step run probes — the audit happens on turn-stopping.
    await writeFile(notesPath, `${await readFile(notesPath, 'utf8')}\n## 记录（自由格式）\n\n已写好 a.ts\n`)
    const messages = [userMessage('m0', '继续')]
    const base = { kind: 'enter', messages }
    let nextCalls = 0
    const decision = await preStep(mounted, messages, () => {
      nextCalls += 1
      return base
    })
    assert.equal(nextCalls, 1)
    assert.deepEqual(decision, base, 'no message is appended without a goal round')
    const untouched = mounted.attached.state.tasks[0]
    assert.equal(untouched?.status, 'TODO', 'a pre-step never audits the task')
    assert.deepEqual(untouched?.probeResults, {}, 'no probe ran from the pre-step')
  })
})

// ---------------------------------------------------------------------------
// P2 · 验收点名「仓库根目录文件」（没有 `/`）时不许说「没点名任何文件」
//
// 旧实现只把带 `/` 的路径当证据目录，`REPORT.md` 这样的根目录文件被整个丢掉，
// 于是导航对着一个明确点了名的验收说「验收没有点名任何文件」。
// ---------------------------------------------------------------------------
describe('goal-supervisor navigation · root-level evidence', () => {
  test('a root-level file the acceptance names is listed, not denied', () => {
    const task = taskOf({ acceptance: ['REPORT.md 写出结论并含数字阈值', 'pnpm test 退出码 0'] })
    assert.deepEqual(evidenceRootFilesOf(task), ['REPORT.md'])
    // 根目录用 `''` 表示目录：不能像旧代码那样把它过滤掉。
    assert.deepEqual(evidenceDirsOf(task), [''])
    assert.equal(evidenceDirOf(task), '')
    const text = renderNavigation(state({ tasks: [task] }), 'switch')
    assert.match(text, /仓库根目录（REPORT\.md）/)
    assert.match(text, /笔记：docs\/guard\/20261124-demo\/tasks\/T1\/notes\.md/)
    assert.doesNotMatch(text, /验收没有点名任何文件/, text)
  })

  test('a slashed declaration is not double-counted as a root file', () => {
    const task = taskOf({ acceptance: ['报告写 evidence/T1/report.json，清单写 docs/notes.md'] })
    assert.deepEqual(evidenceRootFilesOf(task), [], 'a path with a directory belongs to the path reader')
    assert.deepEqual(evidenceDirsOf(task), ['docs/', 'evidence/T1/'])
    const text = renderNavigation(state({ tasks: [task] }), 'switch')
    assert.match(text, /evidence\/T1\//)
    assert.doesNotMatch(text, /仓库根目录/, text)
  })

  test('a task that names no file keeps the honest note (no invented root file)', () => {
    // `e.g` / `v0.10.0` 这类文字不是文件名：收窄的规则不能让它们变成必须存在的东西。
    const task = taskOf({ acceptance: ['按钮文案正确', '版本 v0.10.0 发布（e.g. 灰度）'] })
    assert.deepEqual(evidenceRootFilesOf(task), [])
    assert.deepEqual(evidenceDirsOf(task), [])
    const text = renderNavigation(state({ tasks: [task] }), 'switch')
    assert.match(text, /验收没有点名任何文件/)
    assert.doesNotMatch(text, /仓库根目录/, text)
  })

  test('a root file and a declared directory are both pointed at', () => {
    const task = taskOf({ acceptance: ['REPORT.md 与 evidence/T1/data.json 都要有'] })
    assert.deepEqual(evidenceDirsOf(task), ['', 'evidence/T1/'])
    const text = renderNavigation(state({ tasks: [task] }), 'switch')
    assert.match(text, /evidence\/T1\//)
    assert.match(text, /仓库根目录（REPORT\.md）/)
  })
})

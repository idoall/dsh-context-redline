import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  ANCHOR_BUDGET_BYTES, ANCHOR_DYNAMIC_MARKER, ANCHOR_PREFIX_BUDGET_BYTES,
  renderAnchor, renderAnchorDetailed, renderAnchorParts, renderAnchorUnclipped,
} from '../../src/host/goal-supervisor/anchor'
import { GUARD_SCHEMA_VERSION, type GuardState } from '../../src/host/goal-supervisor/schema'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  attachSupervisor, forgetSessionAttachments, SUPERVISOR_ANCHOR_STATE, watchGoalSupervisors,
} from '../../src/host/goal-supervisor/attach'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261124-demo',
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    goalHash: '0123456789abcdef0123456789abcdef',
    tasks: [{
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
    }],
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

describe('goal-supervisor anchor', () => {
  test('pins the task, scope, rules and stop conditions', () => {
    const text = renderAnchor(state())
    assert.match(text, /目标守卫 · 锚点/)
    assert.match(text, /当前任务：T1 \| 状态落盘/)
    assert.match(text, /本任务 scope：src\/host\/goal-supervisor/)
    assert.match(text, /硬规则：/)
    assert.match(text, /停止条件：/)
    assert.ok(text.includes('0123456789abcdef'))
  })

  test('stays within the byte budget and never drops the rules', () => {
    const long = state({
      goal: '很长的目标'.repeat(400),
      tasks: [{ ...state().tasks[0]!, title: '长标题'.repeat(200), acceptance: ['长验收'.repeat(300)] }],
    })
    const text = renderAnchor(long)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES, String(Buffer.byteLength(text, 'utf8')))
    assert.match(text, /硬规则：/)
    assert.match(text, /停止条件：/)
  })

  test('says everything is done when no task remains', () => {
    const done = state({ tasks: [], activeTaskIds: [], status: 'completed' })
    assert.match(renderAnchor(done), /当前任务：（全部完成）/)
  })

  test('a parallel batch lists every running task with its own scope', async () => {
    const only = state().tasks[0]
    assert.ok(only !== undefined)
    const next = { ...only, id: 'T2', title: '并行第二条', scope: ['b.ts'] }
    const parallel = state({
      tasks: [{ ...only, status: 'IN_PROGRESS', scope: ['a.ts'] }, next],
      activeTaskIds: ['T1', 'T2'],
      parallel: 2,
    })
    const text = renderAnchor(parallel)
    assert.match(text, /并行在途 2 条：T1、T2/)
    assert.match(text, /- T1 .*scope：a\.ts/)
    assert.match(text, /- T2 .*scope：b\.ts/)
  })
})

describe('goal-supervisor anchor budget priority', () => {
  /** A ledger with a long future-task scope list, one blocked sibling and one running task. */
  function crowded(goalLength = 6): GuardState {
    const only = state().tasks[0]!
    const upcoming = Array.from({ length: 12 }, (_, index) => ({
      ...only,
      id: `T${index + 2}`,
      title: `未来任务 ${index + 2}`,
      status: 'TODO' as const,
      scope: [`very/long/declared/scope/segment-${index}`, 'another/long/declared/path', 'third/long/declared/path'],
      dependsOn: [],
    }))
    const blocked = {
      ...only,
      id: 'B1',
      title: '被阻塞的兄弟',
      status: 'BLOCKED' as const,
      scope: ['src/blocked'],
      blocked: { reason: '探针一直失败', next: '回退后换个思路', remainingCandidates: [], at: 1 },
    }
    return state({
      goal: '很长的目标描述。'.repeat(goalLength),
      tasks: [{ ...only, scope: ['src/task-one'] }, ...upcoming, blocked],
      activeTaskIds: ['T1'],
      status: 'active',
    })
  }

  test('a crowded ledger keeps the running task, progress and correction; only other-task scopes give way', () => {
    const text = renderAnchor(crowded())
    assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES, String(Buffer.byteLength(text, 'utf8')))
    assert.match(text, /当前任务：T1/)
    assert.match(text, /本任务 scope：src\/task-one/)
    assert.match(text, /进度：0\/14/)
    assert.match(text, /状态：active/)
    assert.match(text, /纠正（B1）：探针一直失败 → 回退后换个思路/)
    assert.match(text, /目标：/)
    assert.match(text, /硬规则：/)
    assert.match(text, /停止条件：/)
  })

  test('reports the true untruncated size instead of clamping the accounting to the budget', () => {
    const ledger = crowded(80)
    const full = renderAnchorUnclipped(ledger)
    const rendered = renderAnchorDetailed(ledger)
    assert.ok(rendered.truncated, 'the crowded ledger must be reported as truncated')
    assert.equal(
      rendered.originalBytes,
      Buffer.byteLength(full, 'utf8'),
      'originalBytes is the size of the untruncated rendering',
    )
    assert.ok(rendered.originalBytes > ANCHOR_BUDGET_BYTES + 200, `original=${rendered.originalBytes}`)
    assert.equal(rendered.keptBytes, Buffer.byteLength(rendered.text, 'utf8'))
    assert.ok(rendered.keptBytes <= ANCHOR_BUDGET_BYTES)
  })

  test('a rendering that fits reports no truncation and equal byte counts', () => {
    const rendered = renderAnchorDetailed(state())
    assert.equal(rendered.truncated, false)
    assert.equal(rendered.originalBytes, rendered.keptBytes)
    assert.equal(rendered.text, renderAnchorUnclipped(state()))
  })
})

describe('goal-supervisor anchor after the run completes', () => {
  /** A run whose tasks are all DONE: the guard must stop being a supervisor. */
  function completed(): GuardState {
    const only = state().tasks[0]!
    return state({
      tasks: [
        { ...only, status: 'DONE', checkpointRef: 'guard/20261124-demo/T1' },
        { ...only, id: 'T2', title: '第二条', status: 'DONE', checkpointRef: 'guard/20261124-demo/T2' },
      ],
      activeTaskIds: [],
      status: 'completed',
    })
  }

  test('stops imposing scope and completion-claim rules and lets new work run normally', () => {
    const text = renderAnchor(completed(), { cwd: '/repo' })
    assert.match(text, /全部完成 2\/2/)
    assert.match(text, /已收口/)
    assert.match(text, /普通会话/)
    assert.match(text, /可以直接改文件/)
    // The run-scoped rules must be gone, or the model refuses the next request.
    assert.ok(!text.includes('只改本任务 scope 内的文件'), text)
    assert.ok(!text.includes('不得让子会话代写'), text)
    assert.ok(!text.includes('工具守卫已硬拦'), text)
    assert.ok(!text.includes('写入后立刻结束本回合'), text)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES)
  })

  test('a blocked run still carries the task rules and the correction', () => {
    const only = state().tasks[0]!
    const blocked = state({
      tasks: [{ ...only, status: 'BLOCKED', blocked: { reason: '探针失败', next: '回退重试', remainingCandidates: [], at: 1 } }],
      activeTaskIds: [],
      status: 'blocked',
    })
    const text = renderAnchor(blocked)
    assert.match(text, /纠正（T1）：探针失败 → 回退重试/)
    assert.match(text, /只改本任务 scope 内的文件/)
    assert.ok(!text.includes('已收口'))
  })
})

describe('goal-supervisor anchor completion claims', () => {
  test('a run whose tasks are all BLOCKED is not reported as complete', () => {
    const blocked = state({
      tasks: [{
        ...state().tasks[0]!,
        status: 'BLOCKED',
        blocked: { reason: '探针一直失败', next: '回退后换个思路', remainingCandidates: [], at: 1 },
      }],
      activeTaskIds: [],
    })
    const text = renderAnchor(blocked)
    assert.ok(!text.includes('全部完成'), text)
    assert.match(text, /已阻塞，等待人工介入/)
    // The correction line is read straight off the ledger; a blocked task is
    // never in `runningTasks`, so collecting from there left it empty.
    assert.match(text, /纠正（T1）：探针一直失败 → 回退后换个思路/)
  })

  test('a half-finished run is not reported as complete either', () => {
    const first = state().tasks[0]!
    const half = state({
      tasks: [
        { ...first, status: 'DONE' },
        { ...first, id: 'T2', title: '还没做', status: 'TODO' },
      ],
      activeTaskIds: [],
    })
    const text = renderAnchor(half)
    assert.ok(!text.includes('全部完成'), text)
    assert.match(text, /进度：1\/2/)
  })

  test('a pending task declares its scope, and the rules forbid stopping to ask', () => {
    const only = state().tasks[0]
    assert.ok(only !== undefined)
    const pending = { ...only, id: 'T2', title: '后面那条', status: 'TODO' as const, scope: ['src/b.ts'] }
    const text = renderAnchor(state({ tasks: [{ ...only, scope: ['src/a.ts'] }, pending] }))
    // The running task may not write src/b.ts, and it can only know that if the
    // anchor says whose file it is.
    assert.match(text, /其他任务 scope（不是你的）：T2 src\/b\.ts/)
    // A finished task's scope is closed, not an invitation.
    const finished = { ...pending, status: 'DONE' as const }
    const afterDone = renderAnchor(state({ tasks: [{ ...only, scope: ['src/a.ts'] }, finished] }))
    assert.ok(!afterDone.includes('其他任务 scope'), 'a DONE scope is not listed')
    // The rule the user keeps asking for: no mid-run confirmation.
    assert.match(text, /不要中途向用户提问/)
  })

  test('does not list the currently starting TODO task under other tasks scope', () => {
    const first = state().tasks[0]!
    const turnOne = state({
      tasks: [
        { ...first, id: 'T1', status: 'TODO', scope: ['src/a.ts'] },
        { ...first, id: 'T2', title: '后面那条', status: 'TODO', scope: ['src/b.ts'] },
      ],
      activeTaskIds: [],
    })
    const textOne = renderAnchor(turnOne)
    assert.match(textOne, /当前任务：T1/)
    assert.match(textOne, /本任务 scope：src\/a\.ts/)
    assert.match(textOne, /其他任务 scope（不是你的）：T2 src\/b\.ts/)
    assert.ok(!/其他任务 scope（不是你的）：[^\n]*T1/.test(textOne), `T1 must not be listed as another task: ${textOne}`)

    const transition = state({
      tasks: [
        { ...first, id: 'T1', status: 'DONE', scope: ['src/a.ts'] },
        { ...first, id: 'T2', title: '后面那条', status: 'TODO', scope: ['src/b.ts'] },
      ],
      activeTaskIds: [],
    })
    const textTwo = renderAnchor(transition)
    assert.match(textTwo, /当前任务：T2/)
    assert.ok(!textTwo.includes('其他任务 scope'), `T2 is the active task, not another task: ${textTwo}`)
  })

  test('states the turn-boundary protocol and adapts rules to enforcement without overriding milestone discipline', () => {
    const warnText = renderAnchor(state({ enforcement: 'warn-only' }))
    assert.match(warnText, /## 完成声明/)
    assert.match(warnText, /立刻结束本回合/)
    assert.match(warnText, /提醒模式/)
    assert.ok(!warnText.includes('工具守卫已硬拦'), 'warn-only must not claim shell calls are hard-blocked')
    assert.match(warnText, /若目标或纪律明确要求/)

    const enforceText = renderAnchor(state({ enforcement: 'enforce' }))
    assert.match(enforceText, /立刻结束本回合/)
    assert.match(enforceText, /工具守卫已硬拦/)
    assert.ok(Buffer.byteLength(enforceText, 'utf8') <= ANCHOR_BUDGET_BYTES)
  })

  test('requires the main session to write the completion claim after review and forbids subagents from doing so', () => {
    for (const enforcement of ['warn-only', 'enforce'] as const) {
      const text = renderAnchor(state({ enforcement }), { cwd: '/tmp/demo' })
      assert.match(text, /主会话审查/)
      assert.match(text, /亲自写入/)
      assert.match(text, /不得让子会话代写/)
      assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES)
    }
  })

  test('names the run directory the probes execute in and forbids leaving the workspace', () => {
    const cwd = '/Volumes/SSD/Home/lionm4/my_project/_AI/x9Copy'
    const text = renderAnchor(state(), { cwd })
    assert.match(text, /运行目录：/)
    assert.ok(text.includes(cwd), `the anchor must name the run directory: ${text}`)
    assert.match(text, /只限运行目录/)
    assert.match(text, /跨工作区/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES)
    // Backwards compatibility: callers that cannot name a directory render the
    // same block as before instead of a half-empty "运行目录：" line.
    assert.ok(!renderAnchor(state()).includes('运行目录：'))
  })

  test('B2-1/B2-2: blocked run shows goalBlocked reason instead of advancing to the next TODO task', () => {
    const first = state().tasks[0]!
    const blockedRun = state({
      status: 'blocked',
      goalBlocked: '里程碑审阅未通过（第 1 轮）：见 review/round-1.md',
      goalBlockKind: 'milestone',
      activeTaskIds: [],
      goal: `${'很长的目标描述。'.repeat(60)}`,
      tasks: [
        { ...first, id: 'T1', status: 'DONE', scope: ['src/a.ts'] },
        { ...first, id: 'T2', title: '下一条任务', status: 'TODO', scope: ['src/b.ts'] },
      ],
    })
    const blockedText = renderAnchor(blockedRun)
    assert.match(blockedText, /当前任务：（已阻塞，等待人工介入）/, 'B2-1: 阻塞态不得把下一条 TODO 标成当前任务')
    assert.ok(!blockedText.includes('当前任务：T2'), `B2-1: 阻塞态不得提前切到 T2:\n${blockedText}`)
    assert.match(blockedText, /阻塞原因：里程碑审阅未通过（第 1 轮）：见 review\/round-1\.md/, 'B2-1: 必须透出 goalBlocked 原因')
    assert.ok(Buffer.byteLength(blockedText, 'utf8') <= ANCHOR_BUDGET_BYTES)

    // B2-2 (negative): normal active run still advances to T2 and omits 阻塞原因.
    const activeRun = state({
      status: 'active',
      goalBlocked: undefined,
      goalBlockKind: undefined,
      activeTaskIds: [],
      tasks: [
        { ...first, id: 'T1', status: 'DONE', scope: ['src/a.ts'] },
        { ...first, id: 'T2', title: '下一条任务', status: 'TODO', scope: ['src/b.ts'] },
      ],
    })
    const activeText = renderAnchor(activeRun)
    assert.match(activeText, /当前任务：T2/)
    assert.ok(!activeText.includes('阻塞原因：'))
  })

  test('a long run directory is clipped and never squeezes out the task or the rules', () => {
    const text = renderAnchor(state(), { cwd: `/very/${'long/'.repeat(80)}workspace` })
    assert.ok(Buffer.byteLength(text, 'utf8') <= ANCHOR_BUDGET_BYTES, String(Buffer.byteLength(text, 'utf8')))
    assert.match(text, /运行目录：/)
    assert.match(text, /当前任务：T1/)
    assert.match(text, /硬规则：/)
    assert.match(text, /停止条件：/)
  })
})

// 长跑的两个失败面：条目卡住空转却不自知，以及主会话因为“不改 docs/guard/**”
// 而不敢写完成声明。锚点必须把这两件事说清楚。
describe('goal-supervisor anchor — long run guidance', () => {
  test('an idle task is told exactly how to stop spinning', () => {
    const text = renderAnchor(state({
      tasks: [{ ...state().tasks[0]!, idleStreak: 2 }],
    }))
    assert.match(text, /待验收（T1）/)
    assert.match(text, /连续 2 轮/)
    assert.match(text, /docs\/guard\/20261124-demo\/tasks\/T1\/notes\.md/)
  })

  test('the completion declaration names its path and the ledger exception', () => {
    const text = renderAnchorUnclipped(state())
    assert.match(text, /docs\/guard\/20261124-demo\/tasks\/<ID>\/notes\.md/)
    assert.match(text, /例外/)
  })
})

// ---------------------------------------------------------------------------
// U10 · one dynamic state block (§4.6) and the pre-step round override (§4.3.5)
//
// The run's prompt used to carry two byte-identical `<system-reminder>` anchors
// (head + tail) plus the frozen card as a runtime CONTEXT, so every step re-sent
// the same block twice. The contract is one dynamic `SUPERVISOR_ANCHOR_STATE`
// context plus one static frozen-card SECTION, and a pre-step that navigates a
// host goal round WITHOUT touching the message `goal-round-driver` reserved.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 阶段 3 · G1: the one state block is split at ONE cache boundary.
//
// A prompt cache is a prefix cache: the first byte a step changes invalidates
// everything after it. The frozen goal card (goal/acceptance/discipline), the
// run-scoped rules and the stop conditions never change during a run, so they
// live in a stable prefix; only the live task/progress/gaps move, and only
// after `ANCHOR_DYNAMIC_MARKER`.
// ---------------------------------------------------------------------------

const prefixOf = (text: string): string => {
  const head = text.split(ANCHOR_DYNAMIC_MARKER)[0] ?? text
  // The marker is joined to the prefix by one newline; the prefix itself does
  // not carry that separator, so the helper drops exactly one.
  return head.endsWith('\n') ? head.slice(0, -1) : head
}
const dynamicOf = (text: string): string => text.slice(prefixOf(text).length)

describe('goal-supervisor anchor frozen prefix (G1)', () => {
  function twoTasks(): { t1: GuardState; t2: GuardState } {
    const t1 = state()
    const only = t1.tasks[0]!
    const t2 = state({
      tasks: [
        { ...only, status: 'DONE', checkpointRef: 'guard/20261124-demo/T1' },
        { ...only, id: 'T2', title: '第二步', scope: ['src/other'], status: 'IN_PROGRESS' },
      ],
      activeTaskIds: ['T2'],
    })
    return { t1, t2 }
  }

  test('T1 -> T2 keeps the frozen prefix byte-identical and moves only the tail', () => {
    const { t1, t2 } = twoTasks()
    const options = { cwd: '/repo', runDir: 'docs/guard/20261124-demo' }
    const a = renderAnchorParts(t1, options)
    const b = renderAnchorParts(t2, options)
    assert.equal(a.prefix, b.prefix, 'the frozen prefix must not change on a task switch')
    assert.notEqual(a.dynamic, b.dynamic, 'the tail is the only part a task switch may rewrite')
    assert.match(a.dynamic, /当前任务：T1/)
    assert.match(b.dynamic, /当前任务：T2/)
    // The frozen goal card really is in the stable prefix.
    assert.match(a.prefix, /目标：把目标漂移修好/)
    assert.match(a.prefix, /验收：所有任务 DONE/)
    assert.match(a.prefix, /纪律：主会话只规划\/分派\/审查/)
    assert.match(a.prefix, /硬规则：/)
    assert.match(a.prefix, /停止条件：/)
    // The joined text is exactly prefix + boundary + tail.
    const text = renderAnchor(t1, options)
    assert.ok(text.startsWith(a.prefix), 'the rendered block starts with the frozen prefix')
    assert.equal(text, `${a.prefix}\n${ANCHOR_DYNAMIC_MARKER}\n${a.dynamic}`)
    assert.equal(prefixOf(text), a.prefix)
    assert.equal(dynamicOf(text), `\n${ANCHOR_DYNAMIC_MARKER}\n${a.dynamic}`)
  })

  test('per-step facts never leak into the frozen prefix', () => {
    const only = state().tasks[0]!
    const parts = renderAnchorParts(state({
      tasks: [{
        ...only,
        idleStreak: 2,
        lastEval: { verdict: 'insufficient', missing: ['截图'], correction: '补图', reason: '缺证据', at: 1, model: 'm' },
      }],
    }))
    assert.ok(!parts.prefix.includes('待验收'), 'idle streak belongs to the tail')
    assert.ok(!parts.prefix.includes('上次评估'), 'the judge gap belongs to the tail')
    assert.ok(!parts.prefix.includes('进度：'), 'progress belongs to the tail')
    assert.match(parts.dynamic, /待验收（T1）/)
    assert.match(parts.dynamic, /上次评估（T1）/)
    // A run-level block reason is per-step too.
    const blocked = renderAnchorParts(state({ status: 'blocked', goalBlocked: '里程碑未过' }))
    assert.ok(!blocked.prefix.includes('阻塞原因'), 'the block reason belongs to the tail')
    assert.match(blocked.dynamic, /阻塞原因：里程碑未过/)
  })

  test('a mutated frozen card changes the prefix; a switched task does not', () => {
    const { t1, t2 } = twoTasks()
    const options = { cwd: '/repo' }
    assert.equal(renderAnchorParts(t1, options).prefix, renderAnchorParts(t2, options).prefix)
    // Negative control: the assertion above is not "prefix ignores everything".
    const edited = state({ goal: '被篡改的目标' })
    assert.notEqual(renderAnchorParts(t1, options).prefix, renderAnchorParts(edited, options).prefix)
    // Instrumentation control: the two states really do render different tails,
    // so equality of the prefix is a property of the split, not of empty output.
    assert.notEqual(renderAnchorParts(t1, options).dynamic, renderAnchorParts(t2, options).dynamic)
  })

  test('a crowded tail cannot shrink the fixed prefix budget', () => {
    const only = state().tasks[0]!
    const crowded = state({
      tasks: [
        { ...only, scope: ['src/one', 'src/two', 'src/three'] },
        ...Array.from({ length: 12 }, (_, index) => ({
          ...only,
          id: `T${index + 2}`,
          title: `未来任务 ${index + 2}`,
          status: 'TODO' as const,
          scope: [`very/long/declared/scope/segment-${index}`, 'another/long/declared/path'],
        })),
      ],
      activeTaskIds: ['T1'],
    })
    const plain = renderAnchorParts(state(), { cwd: '/repo' })
    const fat = renderAnchorParts(crowded, { cwd: '/repo' })
    assert.equal(fat.prefix, plain.prefix, 'the tail must never feed back into the prefix')
    assert.ok(Buffer.byteLength(fat.prefix, 'utf8') <= ANCHOR_PREFIX_BUDGET_BYTES)
    // The tail itself is still bounded by the remaining block budget.
    assert.ok(Buffer.byteLength(fat.prefix, 'utf8') + Buffer.byteLength(fat.dynamic, 'utf8')
      + Buffer.byteLength(ANCHOR_DYNAMIC_MARKER, 'utf8') + 2 <= ANCHOR_BUDGET_BYTES)
  })

  test('a realistic long run directory still leaves rules and a non-empty card', () => {
    const cwd = '/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-2617ca45-2faf'
    const runDir = '/Users/lionm4/.dsh/dsh-context-redline/runs/20261204-stage3-long-run'
    const parts = renderAnchorParts(state({
      discipline: '主会话只规划/分派/审查，不直接写业务代码；严格按需求判定表验收',
    }), { cwd, runDir })
    assert.ok(Buffer.byteLength(parts.prefix, 'utf8') <= ANCHOR_PREFIX_BUDGET_BYTES)
    assert.match(parts.prefix, /硬规则：/)
    assert.match(parts.prefix, /停止条件：/)
    // The fixed 45/35/20 split used to leave too little for discipline;
    // the tightened fixed part plus 40/35/25 keeps the actual value readable.
    assert.match(parts.prefix, /纪律：主会话只规划/)
  })

  test('a pinned prefix still reports the true untruncated size', () => {
    const long = state({ goal: '很长的目标描述。'.repeat(40) })
    const options = { cwd: '/repo', runDir: 'docs/guard/20261124-demo' }
    const pinned = renderAnchorParts(long, options).prefix
    const rendered = renderAnchorDetailed(long, { ...options, frozenPrefix: pinned })
    assert.ok(rendered.text.startsWith(pinned))
    assert.ok(rendered.truncated, 'a clipped prefix must still be reported as truncated after pinning')
    assert.ok(rendered.originalBytes > rendered.keptBytes, `original=${rendered.originalBytes} kept=${rendered.keptBytes}`)
    assert.equal(rendered.originalBytes, Buffer.byteLength(renderAnchorUnclipped(long, options), 'utf8'))
  })

  test('a pinned prefix survives an edited ledger: the cache bytes are authoritative', () => {
    const pinned = renderAnchorParts(state()).prefix
    const edited = state({ goal: '外部改写的目标', acceptance: '外部改写的验收' })
    const rendered = renderAnchorDetailed(edited, { frozenPrefix: pinned })
    assert.ok(rendered.text.startsWith(pinned), 'the pinned bytes are served verbatim')
    assert.match(prefixOf(rendered.text), /目标：把目标漂移修好/)
    assert.ok(!rendered.text.includes('外部改写的目标'))
  })

  test('a completed run has its own stable prefix and drops the task rules', () => {
    const only = state().tasks[0]!
    const completed = (updatedAt: number): GuardState => state({
      tasks: [{ ...only, status: 'DONE' }],
      activeTaskIds: [],
      status: 'completed',
      updatedAt,
    })
    const a = renderAnchorParts(completed(1), { cwd: '/repo' })
    const b = renderAnchorParts(completed(2), { cwd: '/repo' })
    assert.equal(a.prefix, b.prefix)
    assert.ok(!a.prefix.includes('只改本任务 scope 内的文件'))
    assert.match(a.dynamic, /已收口/)
    assert.match(renderAnchor(completed(2), { cwd: '/repo' }), /全部完成 1\/1/)
  })

  test('a mounted run pins the prefix across task switches and ledger edits', async () => {
    const mounted = await mountRun()
    const context = mounted.contexts[0]
    assert.ok(context !== undefined)
    const before = textOfContribution(context)
    const pinned = prefixOf(before)
    await patchState(mounted.tasksPath, current => {
      const only = current.tasks[0]!
      return {
        ...current,
        tasks: [
          { ...only, status: 'DONE' },
          { ...current.tasks[1]!, status: 'IN_PROGRESS' },
        ],
        activeTaskIds: ['T2'],
      }
    })
    await mounted.attached.refresh()
    const afterSwitch = textOfContribution(context)
    assert.equal(prefixOf(afterSwitch), pinned, 'a task switch must not rewrite the cached bytes')
    assert.match(dynamicOf(afterSwitch), /当前任务：T2/)
    // Even a hand-edited frozen card cannot rewrite the bytes mid-run: the
    // attachment captured them once and serves that exact string.
    await patchState(mounted.tasksPath, current => ({ ...current, goal: '外部改写的目标' }))
    await mounted.attached.refresh()
    const afterEdit = textOfContribution(context)
    assert.equal(prefixOf(afterEdit), pinned)
    assert.ok(!afterEdit.includes('外部改写的目标'), 'the pinned prefix is authoritative')
  })

  test('finishing the run is the one legitimate prefix change: the rules disappear', async () => {
    const mounted = await mountRun()
    const context = mounted.contexts[0]
    assert.ok(context !== undefined)
    assert.match(prefixOf(textOfContribution(context)), /只改本任务 scope 内的文件/)
    await patchState(mounted.tasksPath, current => ({
      ...current,
      tasks: current.tasks.map(task => ({ ...task, status: 'DONE' as const })),
      activeTaskIds: [],
      status: 'completed',
    }))
    await mounted.attached.refresh()
    const after = textOfContribution(context)
    assert.ok(!prefixOf(after).includes('只改本任务 scope 内的文件'), 'a finished run must drop the task rules')
    assert.match(dynamicOf(after), /已收口/)
    assert.match(dynamicOf(after), /全部完成 2\/2/)
  })
})

interface ContextContribution {
  readonly name: string
  readonly order: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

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
  readonly contexts: ContextContribution[]
  readonly sections: SectionContribution[]
  readonly hooks: Map<string, Hook[]>
  readonly attached: Awaited<ReturnType<typeof attachSupervisor>>
}

const u10Roots: string[] = []
const u10Sessions: string[] = []
let u10Seq = 0

afterEach(async () => {
  for (const id of u10Sessions.splice(0)) forgetSessionAttachments(id)
  await Promise.all(u10Roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function workspaceDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'guard-u10-'))
  u10Roots.push(dir)
  return dir
}

/** Mount one prepared run and capture every prompt contribution it registers. */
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
  const contexts: ContextContribution[] = []
  const sections: SectionContribution[] = []
  const hooks = new Map<string, Hook[]>()
  const sessionId = `u10-anchor-${u10Seq += 1}`
  u10Sessions.push(sessionId)
  const attached = await attachSupervisor({
    ctx: { get: () => undefined } as never,
    agentCtx: {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          context: (input: ContextContribution) => { contexts.push(input) },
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
  return { cwd, runId, tasksPath: join(cwd, 'docs', 'guard', runId, 'tasks.json'), contexts, sections, hooks, attached }
}

function textOfContribution(contribution: { readonly text: string | (() => string) }): string {
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

async function patchState(path: string, patch: (state: GuardState) => GuardState): Promise<void> {
  const current = JSON.parse(await readFile(path, 'utf8')) as GuardState
  await writeFile(path, JSON.stringify(patch(current), null, 2), 'utf8')
}

interface ColdStarted {
  readonly contexts: ContextContribution[]
  readonly sections: SectionContribution[]
}

/** Reopen a run in a fresh process: only `run.json.sessionId` binds it. */
async function coldStart(sessionId: string): Promise<ColdStarted> {
  const cwd = await workspaceDir()
  const runId = (await prepareGuardRun(cwd, {
    goal: '把目标漂移修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 第一步 | 文件存在 | a.ts',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
  })).runId
  const metaPath = join(cwd, 'docs', 'guard', runId, 'run.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
  await writeFile(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2), 'utf8')
  const contexts: ContextContribution[] = []
  const sections: SectionContribution[] = []
  const listeners: ((payload: { agent: unknown }) => void | Promise<void>)[] = []
  const agent = {
    id: sessionId,
    session: { header: { cwd } },
    ctx: {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          context: (input: ContextContribution) => { contexts.push(input) },
          section: (input: SectionContribution) => { sections.push(input) },
        }
      },
      on() { /* the handler set is not what this test measures */ },
    },
  }
  const ctx = {
    get(name: string) {
      // The deferred `armSupervisorGoal` must not see this agent as live.
      return name === 'agents' ? { get: () => undefined } : undefined
    },
    on(name: string, handler: (payload: { agent: unknown }) => void | Promise<void>) {
      if (name === 'agent/created') listeners.push(handler)
    },
  }
  u10Sessions.push(sessionId)
  watchGoalSupervisors(ctx as never)
  assert.equal(listeners.length, 1)
  await listeners[0]!({ agent })
  return { contexts, sections }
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

describe('goal-supervisor single state anchor (U10 §4.6)', () => {
  test('registers exactly one dynamic state block instead of duplicate head/tail anchors', async () => {
    const mounted = await mountRun()
    assert.deepEqual(
      mounted.contexts.map(item => item.name),
      [SUPERVISOR_ANCHOR_STATE],
      'the run must declare ONE dynamic state block',
    )
    assert.deepEqual(mounted.contexts.map(item => item.order), [900])
    assert.equal(mounted.contexts[0]?.interpolate, false)
    assert.equal(mounted.contexts[0]?.required, true)
    // The old composition registered the SAME text twice (head + tail): two
    // identical runtime blocks per step. A merged block has no byte-identical twin.
    const rendered = mounted.contexts.map(textOfContribution)
    assert.equal(new Set(rendered).size, 1, 'no duplicate anchor is injected twice')
    assert.match(rendered[0] ?? '', /目标守卫 · 锚点/)
    assert.ok(
      !mounted.contexts.some(item => /head|tail/.test(item.name)),
      `no head/tail halves survive: ${mounted.contexts.map(item => item.name).join(', ')}`,
    )
  })

  test('a cold start declares the frozen card as a SECTION, not a second context', async () => {
    const started = await coldStart('u10-cold-one')
    assert.deepEqual(started.contexts.map(item => item.name), [SUPERVISOR_ANCHOR_STATE])
    assert.deepEqual(started.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.equal(started.sections[0]?.order, RUNTIME_ANCHOR_ORDER)
    assert.equal(started.sections[0]?.interpolate, false)
    const card = textOfContribution(started.sections[0]!)
    assert.match(card, /^目标：/)
    assert.match(card, /验收：/)
    assert.match(card, /纪律：/)
    // The merged state block is not a second copy of the frozen card.
    const stateText = textOfContribution(started.contexts[0]!)
    assert.ok(!stateText.includes(card), 'the state block does not repeat the frozen card')
  })

  test('the frozen card and the state block re-render byte-identically after compaction', async () => {
    const started = await coldStart('u10-cold-rebuild')
    const section = started.sections[0]
    const context = started.contexts[0]
    assert.ok(section !== undefined && context !== undefined)
    // A rebuilt prompt re-evaluates both contributions from the same live
    // ledger: the bytes the model already saw must come back unchanged.
    const cardOnce = textOfContribution(section!)
    const cardAgain = textOfContribution(section!)
    assert.equal(cardOnce, cardAgain)
    assert.match(cardOnce, /把目标漂移修好/)
    const stateOnce = textOfContribution(context!)
    const stateAgain = textOfContribution(context!)
    assert.equal(stateOnce, stateAgain)
    assert.match(stateOnce, /当前任务：T1/)
    assert.match(stateOnce, /硬规则：/)
    assert.match(stateOnce, /停止条件：/)
    assert.ok(Buffer.byteLength(stateOnce, 'utf8') <= 2400, String(Buffer.byteLength(stateOnce, 'utf8')))
  })
})

describe('goal-supervisor state anchor budget (U10: one merged block)', () => {
  test('the single-block budget is 2400 bytes, not two 2048-byte sides', () => {
    assert.equal(ANCHOR_BUDGET_BYTES, 2400)
  })

  test('a ledger whose full block fits 2400 B is rendered untruncated', () => {
    const base = state()
    const only = base.tasks[0]!
    let title = only.title
    let full = renderAnchorUnclipped(state({ tasks: [{ ...only, title }] }))
    // Grow the one running task until the UNCLIPPED block sits just under the
    // merged budget: the retired 2048-per-side budget cut this block, the single
    // 2400-byte block must deliver it whole.
    while (Buffer.byteLength(full, 'utf8') < 2300) {
      title += '长'
      full = renderAnchorUnclipped(state({ tasks: [{ ...only, title }] }))
    }
    assert.ok(
      Buffer.byteLength(full, 'utf8') <= ANCHOR_BUDGET_BYTES,
      `${Buffer.byteLength(full, 'utf8')} <= ${ANCHOR_BUDGET_BYTES}`,
    )
    const rendered = renderAnchorDetailed(state({ tasks: [{ ...only, title }] }))
    assert.equal(rendered.truncated, false, `kept=${rendered.keptBytes} original=${rendered.originalBytes}`)
    assert.equal(rendered.text, full)
    assert.match(rendered.text, /本任务 scope：src\/host\/goal-supervisor/)
    assert.match(rendered.text, /本任务验收：文件存在；测试通过/)
  })

  test('an oversized ledger is clipped to 2400 B with the core fields intact', () => {
    const only = state().tasks[0]!
    const extra = Array.from({ length: 14 }, (_, index) => ({
      ...only,
      id: `T${index + 2}`,
      title: `未来任务 ${index + 2}`,
      status: 'TODO' as const,
      dependsOn: [],
      scope: Array.from({ length: 4 }, (_, slot) => `very/long/declared/scope/segment-${index}-${slot}`),
      acceptance: ['验收'.repeat(40)],
      evidence: Array.from({ length: 30 }, (_, id) => ({
        id: `E${index}-${id}`,
        kind: 'probe' as const,
        path: `probes/ev-${index}-${id}.json`,
        at: 1,
      })),
    }))
    const running = {
      ...only,
      status: 'IN_PROGRESS' as const,
      scope: ['src/task-one'],
      acceptance: ['文件存在', '测试通过'],
      lastEval: {
        verdict: 'insufficient' as const,
        reason: '证据不足'.repeat(10),
        missing: Array.from({ length: 12 }, (_, index) => `缺项 ${index + 1}`),
        correction: '补跑探针'.repeat(20),
        at: 1,
        model: 'p/m',
      },
    }
    const ledger = state({
      goal: '很长的目标描述。'.repeat(120),
      tasks: [running, ...extra],
      activeTaskIds: ['T1'],
    })
    const text = renderAnchor(ledger)
    assert.ok(Buffer.byteLength(text, 'utf8') <= 2400, String(Buffer.byteLength(text, 'utf8')))
    assert.match(text, /当前任务：T1/)
    assert.match(text, /本任务 scope：src\/task-one/)
    assert.match(text, /本任务验收：文件存在；测试通过/)
    assert.match(text, /上次评估（T1）：insufficient/)
    assert.match(text, /硬规则：/)
    assert.match(text, /停止条件：/)
    const detailed = renderAnchorDetailed(ledger)
    assert.ok(detailed.truncated, 'the oversized ledger is reported as truncated')
    assert.ok(detailed.originalBytes > ANCHOR_BUDGET_BYTES)
    assert.ok(detailed.keptBytes <= ANCHOR_BUDGET_BYTES)
  })
})

describe('goal-supervisor pre-step round override (U10 §4.3.5)', () => {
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

  test('the host goal round is preserved byte-for-byte and ONE override is appended', async () => {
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
    const text = messageText(appended)
    assert.match(text, /<supervisor_round_override>/)
    assert.match(text, /<\/supervisor_round_override>/)
    assert.match(text, /Goal Supervisor/)
    assert.match(text, /update_goal\(complete\)/)
    assert.match(text, /当前任务：T1/)
    assert.match(text, /完成声明/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= 1200, String(Buffer.byteLength(text, 'utf8')))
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

  test('without a goal round the pre-step keeps its audit behaviour and appends nothing', async () => {
    const mounted = await mountRun()
    const notesPath = join(mounted.cwd, 'docs', 'guard', mounted.runId, 'tasks', 'T1', 'notes.md')
    await writeFile(join(mounted.cwd, 'a.ts'), 'ok')
    await writeFile(notesPath, `${await readFile(notesPath, 'utf8')}\n## 完成声明\nT1 完成\n`)
    const messages = [userMessage('m0', '继续')]
    const base = { kind: 'enter', messages }
    let nextCalls = 0
    const decision = await preStep(mounted, messages, () => {
      nextCalls += 1
      return base
    })
    assert.equal(nextCalls, 1)
    assert.deepEqual(decision, base, 'no message is appended without a goal round')
    // The audit still runs: the probe really executed and the task started,
    // even though no evaluator route is composed here to pass it.
    const audited = mounted.attached.state.tasks[0]
    assert.equal(audited?.status, 'IN_PROGRESS', 'the completion claim starts the audit in pre-step')
    assert.equal(audited?.probeResults.P1?.result, 'pass', 'the probe behind the claim ran')
  })
})

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import {
  evidenceDirOf, evidenceDirsOf, evidenceRootFilesOf, frozenCardText, renderNavigation,
} from '../../src/host/goal-supervisor/anchor'
import { acceptancePathsOf } from '../../src/host/goal-supervisor/loop'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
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

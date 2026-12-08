import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import {
  forgetSessionAttachments, watchGoalSupervisors,
} from '../../src/host/goal-supervisor/attach'
import { RUNTIME_ANCHOR_NAME } from '../../src/shared/redline-carrier'
import {
  installSubagentGuard, MAX_ANCESTOR_HOPS, resolveSupervisedAncestor,
  SUBAGENT_ANCHOR_ORDER, SUBAGENT_ANCHOR_STATE, SUBAGENT_DENIAL_LEDGER,
  type SupervisedAncestor,
} from '../../src/host/goal-supervisor/subagent-guard'
import type { GuardState } from '../../src/host/goal-supervisor/schema'

/**
 * U14 · 子会话护栏继承（docs/21 §4.4，docs/22 U14）。
 *
 * 受督导主会话派出的子会话过去没有任何护栏：它可以改写 `docs/guard/**` 的台账，
 * 或用 `git commit/push` 绕过检查点（v2 已删掉「完成声明」这条入口）。这里按真实接线
 * （`watchGoalSupervisors` 的 `agent/created`）断言继承结果，并用负例守住
 * 「普通会话零干扰 / 嵌套受控 / 循环不死循环 / 收口解除 / 无宿主降级」。
 */

const ALL_SESSIONS = [
  'main-1', 'sub-1',
  'warn-main', 'warn-sub',
  'plain-1', 'plain-sub',
  'fork-main', 'fork-sub',
  'nested-main', 'nested-a', 'nested-b', 'nested-c',
  'par-main', 'par-sub-t2',
  'cycle-main', 'cycle-a', 'cycle-b',
  'done-main', 'done-sub',
  'own-main', 'own-sub',
  'degraded-main', 'degraded-sub',
  'detach-main', 'detach-sub',
  'wt-main', 'wt-sub',
  'deny-main', 'deny-sub',
  'ledger-main', 'ledger-sub',
  'spec-main', 'spec-sub', 'spec-sibling-main', 'spec-sibling-sub',
]

/**
 * The subagent boundary hint is injected into a CHILD session's prompt, so it has
 * to stay a short block instead of a second goal card. v2 dropped the exported
 * byte constant with the anchor budgets; the bound is a product requirement, so
 * the test owns the number.
 */
const SUBAGENT_BOUNDARY_MAX_BYTES = 400

const roots: string[] = []

afterEach(async () => {
  for (const sessionId of ALL_SESSIONS) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-subagent-'))
  roots.push(root)
  return root
}

interface Prepared {
  readonly runId: string
  readonly root: string
}

async function prepared(cwd: string, options: {
  readonly enforcement?: 'warn-only' | 'enforce'
  readonly scope?: readonly string[]
  readonly sessionId?: string
} = {}): Promise<Prepared> {
  const run = await prepareGuardRun(cwd, {
    goal: '把子会话边界修好',
    acceptance: '子会话不能改台账',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 子会话护栏 | 子会话被拦截',
    ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    scopes: { T1: options.scope ?? ['src/**'] },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
  })
  if (options.sessionId !== undefined) await bind(run.root, options.sessionId)
  return { runId: run.runId, root: run.root }
}

/** Bind a prepared run to a session id, exactly what a real attach writes into run.json. */
async function bind(root: string, sessionId: string): Promise<void> {
  const metaPath = join(root, 'run.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
  await writeFile(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2), 'utf8')
}

/** Rewrite the ledger's run status (what the audit writes when a run finishes or blocks). */
async function setStatus(root: string, status: GuardState['status']): Promise<void> {
  const tasksPath = join(root, 'tasks.json')
  const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
  await writeFile(tasksPath, JSON.stringify({
    ...state,
    status,
    tasks: state.tasks.map(task => (status === 'completed' ? { ...task, status: 'DONE' } : task)),
  }, null, 2), 'utf8')
}

type GuardFn = (exec: Record<string, unknown>) => string | undefined

interface Contribution {
  readonly name: string
  readonly order?: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface AgentHarness {
  readonly contexts: Contribution[]
  readonly sections: Contribution[]
  readonly guardFn: () => GuardFn | undefined
  readonly guardRegistrations: number
  readonly ctx: Record<string, unknown>
}

function agentHarness(options: { readonly guard?: boolean; readonly prompt?: boolean } = {}): AgentHarness {
  const contexts: Contribution[] = []
  const sections: Contribution[] = []
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  let guard: GuardFn | undefined
  let registrations = 0
  return {
    contexts,
    sections,
    guardFn: () => guard,
    get guardRegistrations() { return registrations },
    ctx: {
      get(name: string) {
        if (name === 'systemPrompt' && options.prompt !== false) {
          return {
            context: (input: Contribution) => { contexts.push(input) },
            section: (input: Contribution) => { sections.push(input) },
          }
        }
        if (name === 'tools' && options.guard !== false) {
          return { guard: (fn: GuardFn) => { guard = fn; registrations += 1 } }
        }
        return undefined
      },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        handlers[name] = [...(handlers[name] ?? []), handler]
      },
    },
  }
}

interface WatcherHarness {
  readonly ctx: Record<string, unknown>
  readonly fireCreated: (agent: unknown) => Promise<void>
  readonly fireDisposed: (agent: unknown) => void
}

function watcher(registries: {
  readonly agents?: Record<string, unknown>
  /** The host's effective checkout for every session (a worktree run's real root). */
  readonly workingDirectory?: string
} = {}): WatcherHarness {
  const created: ((payload: { agent: unknown }) => unknown)[] = []
  const disposed: ((payload: { agent: unknown }) => unknown)[] = []
  const ctx = {
    get(name: string) {
      if (name === 'agents' && registries.agents !== undefined) {
        return { get: (id: string) => registries.agents?.[id] }
      }
      if (name === 'workingDirectory' && registries.workingDirectory !== undefined) {
        return { get: () => registries.workingDirectory }
      }
      return undefined
    },
    on(name: string, handler: (payload: { agent: unknown }) => unknown) {
      if (name === 'agent/created') created.push(handler)
      if (name === 'agent/disposed') disposed.push(handler)
    },
  }
  watchGoalSupervisors(ctx as never)
  return {
    ctx,
    fireCreated: async (agent: unknown) => {
      for (const handler of created) await handler({ agent })
      // The cold-start arm is deferred through `setImmediate`; let it settle.
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    },
    fireDisposed: (agent: unknown) => {
      for (const handler of disposed) handler({ agent })
    },
  }
}

interface SimulatedAgent {
  readonly id: string
  readonly session: { readonly header: Record<string, unknown> }
  readonly ctx: unknown
}

function mainAgent(id: string, cwd: string, harness: AgentHarness): SimulatedAgent {
  return { id, session: { header: { cwd } }, ctx: harness.ctx }
}

function subAgent(
  id: string,
  cwd: string,
  harness: AgentHarness,
  parentSession: string,
  depth = 1,
): SimulatedAgent {
  return {
    id,
    session: { header: { cwd, origin: 'subagent', parentSession, delegationDepth: depth } },
    ctx: harness.ctx,
  }
}

/** Run one write through the guard exactly as the host would: denial means zero bytes on disk. */
async function writeThrough(cwd: string, guard: GuardFn | undefined, filePath: string): Promise<string | undefined> {
  const denial = guard?.({ name: 'write', arguments: { file_path: filePath } })
  if (denial !== undefined) return denial
  await writeFile(join(cwd, filePath), 'subagent wrote this\n', 'utf8')
  return undefined
}

function textOf(contribution: Contribution | undefined): string {
  if (contribution === undefined) return ''
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

/**
 * G1 · 子会话越界拒词与边界声明的自相矛盾。
 *
 * 修复前的两句话都把一个子会话不该自己做的事推给它自己：`scopeDenial` 写
 * 「请把申请写到 …/requests/*.json」，边界声明写「扩范围写 requests/」。
 * 但台账（含 `requests/`、`review/`、`final-regression/`）对子会话是物理禁写的，
 * 于是「照提示去做」必然撞墙。这里先用正则自检能命中旧文案（否则下面那句
 * 「真实输出零命中」可能只是正则写错的自我安慰），再断言真实输出零命中。
 */
const HISTORICAL_SCOPE_DENIAL = /请把申请写到/
const HISTORICAL_BOUNDARY_HINT = /扩范围写 requests\//
/** 修复前的真实输出样本（逐字取自 0.10.x 的 scopeDenial 与边界声明）。 */
const SCOPE_DENIAL_SAMPLE = 'guard: outside.ts 不在当前任务（T1）scope 内。允许：src/**。'
  + '需要扩大范围时，请把申请写到 docs/guard/x/requests/*.json，由主线确认后再改。'
const BOUNDARY_SAMPLE = '<subagent_boundary>\n'
  + '禁 git 写：commit/push/tag/reset --hard/checkout --/clean/rebase/merge；扩范围写 requests/\n'
  + '</subagent_boundary>'

describe('goal-supervisor subagent guard (U14)', () => {
  test('a subagent of a supervised main session inherits the boundary guard', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'main-1' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()

    await watch.fireCreated(mainAgent('main-1', cwd, main))
    assert.equal(typeof main.guardFn(), 'function', 'the main session mounts its own guard')

    await watch.fireCreated(subAgent('sub-1', cwd, sub, 'main-1'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined, 'a subagent of a supervised run must inherit a tool guard')

    // 台账物理禁写：包括主会话唯一允许的 notes.md 例外，子会话一律不得代写。
    const notesPath = join(run.root, 'tasks', 'T1', 'notes.md')
    const notesBefore = await readFile(notesPath, 'utf8')
    const notes = await writeThrough(cwd, guard, `docs/guard/${run.runId}/tasks/T1/notes.md`)
    assert.match(notes ?? '', /台账|guard|子会话/)
    assert.equal(await readFile(notesPath, 'utf8'), notesBefore, 'denied write leaves the ledger byte-identical')
    const forged = await writeThrough(cwd, guard, `docs/guard/${run.runId}/tasks/T1/subagent.md`)
    assert.match(forged ?? '', /台账|guard|子会话/)
    await assert.rejects(
      () => readFile(join(run.root, 'tasks', 'T1', 'subagent.md'), 'utf8'),
      'a denied write must leave zero bytes on disk',
    )
    // 插件运行目录（绝对路径）同样禁写。
    assert.match(guard?.({ name: 'write', arguments: { file_path: join(run.root, 'run.json') } }) ?? '', /台账|guard/)
    // 大小写别名与 `.guard/**` 也不能绕过（APFS 上 docs/GUARD 就是同一目录）。
    assert.match(guard?.({ name: 'write', arguments: { file_path: 'docs/GUARD/x/notes.md' } }) ?? '', /台账|guard/)
    assert.match(guard?.({ name: 'write', arguments: { file_path: '.guard/runs/x/tasks.json' } }) ?? '', /台账|guard/)

    // 破坏性 git 写命令：bash / run_code / terminal_* 都不许。
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git commit -m x' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'cd sub && /usr/bin/git -C . push origin HEAD' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git -c core.hooksPath=/dev/null tag guard/x' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git reset --hard HEAD~1' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git checkout -- src/a.ts' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git clean -fd' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git rebase main' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'bash', arguments: { command: 'git merge feature' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'run_code', arguments: { code: 'await tools.bash({ command: "git push" })' } }) ?? '', /git/)
    assert.match(guard?.({ name: 'terminal_send', arguments: { text: 'git commit -am wip' } }) ?? '', /git/)
    // 只读 git 仍然可用：子会话本来就要跑测试和 diff。
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git status --short' } }), undefined)
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git log --grep commit -n 5' } }), undefined)
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git checkout main' } }), undefined)
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'pnpm test' } }), undefined)

    // enforce：越界写被当场拒绝，并给出允许的 scope 与 requests/ 指引。
    const outside = guard?.({ name: 'write', arguments: { file_path: 'outside.ts' } })
    assert.match(outside ?? '', /允许改动范围/)
    assert.match(outside ?? '', /requests\//)
    assert.match(outside ?? '', /src\/\*\*/)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'src/inside.ts' } }), undefined)
    assert.equal(guard?.({ name: 'edit', arguments: { file_path: 'src/a.ts' } }), undefined)
    // apply_patch 的补丁体也被读：越界文件在打补丁前就被拒。
    const patch = guard?.({
      name: 'apply_patch',
      arguments: { input: '*** Begin Patch\n*** Update File: outside.ts\n@@\n-x\n+y\n*** End Patch' },
    })
    assert.match(patch ?? '', /允许改动范围/)
    assert.equal(guard?.({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch' } }), undefined)
    // 只拦自己的会话：别的 agent 调用同一个 guard 时不受影响。
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'outside.ts' }, agent: { id: 'other' } }), undefined)

    // 轻量边界上下文：≤400 B，点名当前任务与 scope，不灌主会话编排规则。
    assert.equal(sub.contexts.length, 1, 'one boundary context, no main-session orchestration rules')
    assert.equal(sub.contexts[0]!.name, SUBAGENT_ANCHOR_STATE)
    assert.equal(sub.contexts[0]!.order, SUBAGENT_ANCHOR_ORDER)
    assert.equal(sub.contexts[0]!.required, false)
    assert.equal(sub.contexts[0]!.interpolate, false)
    const text = textOf(sub.contexts[0])
    assert.ok(Buffer.byteLength(text, 'utf8') <= SUBAGENT_BOUNDARY_MAX_BYTES, `boundary must stay under 400 B: ${text}`)
    assert.match(text, /<subagent_boundary>/)
    assert.match(text, /T1/)
    assert.match(text, /src\/\*\*/)
    assert.match(text, /main-1/)
    assert.match(text, /git/)
    assert.equal(sub.sections.length, 0, 'the frozen card stays on the main session')
  })

  test('enforce lets a subagent adapt an EXISTING tests/ spec but still blocks new files and symlinks', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'tests'), { recursive: true })
    await writeFile(join(cwd, 'tests', 'existing.spec.ts'), '// base\n', 'utf8')
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'spec-main' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('spec-main', cwd, main))
    await watch.fireCreated(subAgent('spec-sub', cwd, sub, 'spec-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)

    // The real G2 path: the worker may adapt a file that already exists.
    assert.equal(guard({ name: 'edit', arguments: { file_path: 'tests/existing.spec.ts' } }), undefined)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'tests/existing.spec.ts' } }), undefined)
    // A NEW test file is a deliverable, not an adaptation.
    assert.match(guard({ name: 'write', arguments: { file_path: 'tests/new.spec.ts' } }) ?? '', /允许改动范围/)
    // A symlink swapped in for an existing spec must not become a write window.
    await symlink(join(cwd, 'README.md'), join(cwd, 'tests', 'linked.spec.ts'))
    assert.match(guard({ name: 'edit', arguments: { file_path: 'tests/linked.spec.ts' } }) ?? '', /允许改动范围/)
    // A real product file is still denied, and the ledger stays denied in every mode.
    assert.match(guard({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? '', /允许改动范围/)
    assert.match(guard({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }) ?? '', /台账/)
  })

  test('enforce refuses a tests/ spec that another task declared in its scope', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'tests'), { recursive: true })
    await writeFile(join(cwd, 'tests', 'owned.spec.ts'), '// base\n', 'utf8')
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'spec-sibling-main' })
    const tasksPath = join(run.root, 'tasks.json')
    const state = JSON.parse(await readFile(tasksPath, 'utf8')) as GuardState
    await writeFile(tasksPath, JSON.stringify({
      ...state,
      tasks: [
        ...state.tasks,
        {
          ...state.tasks[0]!,
          id: 'T2',
          title: '同批兄弟',
          status: 'TODO',
          scope: ['tests/owned.spec.ts'],
          dependsOn: [],
        },
      ],
    }, null, 2), 'utf8')
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('spec-sibling-main', cwd, main))
    await watch.fireCreated(subAgent('spec-sibling-sub', cwd, sub, 'spec-sibling-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)
    assert.match(guard({ name: 'edit', arguments: { file_path: 'tests/owned.spec.ts' } }) ?? '', /允许改动范围/)
  })

  test('the out-of-scope denial routes the child through the main session instead of telling it to write requests/', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'deny-main' })
    const runLabel = `docs/guard/${run.runId}`
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('deny-main', cwd, main))
    await watch.fireCreated(subAgent('deny-sub', cwd, sub, 'deny-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)

    // 自检：这两个正则确实命中「修复前」的真实文案（否则零命中是假的）。
    assert.match(SCOPE_DENIAL_SAMPLE, HISTORICAL_SCOPE_DENIAL, 'the regex must catch the historical denial')
    assert.match(BOUNDARY_SAMPLE, HISTORICAL_BOUNDARY_HINT, 'the regex must catch the historical hint')

    // ① scopeDenial：说清「没放行 / 现在允许什么 / 下一步唯一动作」，
    //    扩范围的动作明确归主会话（子会话写不了 requests/，也就不该被指使去写）。
    const denial = guard({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? ''
    assert.match(denial, /没放行/)
    assert.match(denial, /允许改动范围/)
    assert.match(denial, /src\/\*\*/)
    assert.ok(denial.includes(`${runLabel}/requests/`), denial)
    assert.match(denial, /告诉主会话/)
    assert.match(denial, /下一步/)
    assert.doesNotMatch(denial, HISTORICAL_SCOPE_DENIAL)
    assert.doesNotMatch(denial, HISTORICAL_BOUNDARY_HINT)
    // 幂等：同一份台账、同一份 scope，重复调用给出逐字相同的拒词（无随机/无状态漂移）。
    assert.equal(guard({ name: 'write', arguments: { file_path: 'outside.ts' } }), denial)

    // ② 边界声明：≤400 B，扩范围指引只说「报主线写」，不再让子会话自己动手。
    assert.equal(sub.contexts.length, 1)
    const text = textOf(sub.contexts[0])
    assert.ok(Buffer.byteLength(text, 'utf8') <= SUBAGENT_BOUNDARY_MAX_BYTES, `boundary must stay under 400 B: ${text}`)
    assert.match(text, /扩范围先报主会话具体路径/)
    assert.doesNotMatch(text, HISTORICAL_BOUNDARY_HINT)
    assert.doesNotMatch(text, HISTORICAL_SCOPE_DENIAL)
    // 边界声明里也不能出现「由你写 requests/」这类换句子的等价指令。
    assert.doesNotMatch(text, /(?:请|自行|直接)写\s*requests\//)
  })

  test('requests/, review/ and final-regression/ stay physically unwritable for a subagent', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'ledger-main' })
    const runLabel = `docs/guard/${run.runId}`
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('ledger-main', cwd, main))
    await watch.fireCreated(subAgent('ledger-sub', cwd, sub, 'ledger-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)

    // ③ 台账下这三个子目录都是「主会话的收件箱」，子会话一律 0 字节落地。
    const targets = [
      `${runLabel}/requests/scope-T1-1.json`,
      `${runLabel}/review/T1-review-r1.md`,
      `${runLabel}/final-regression/a.json`,
    ]
    for (const target of targets) {
      assert.equal(
        guard({ name: 'write', arguments: { file_path: target } }),
        SUBAGENT_DENIAL_LEDGER,
        `${target} must stay denied for a subagent`,
      )
      assert.equal(
        guard({ name: 'edit', arguments: { file_path: join(cwd, target) } }),
        SUBAGENT_DENIAL_LEDGER,
        `the absolute spelling of ${target} must stay denied too`,
      )
      await assert.rejects(() => readFile(join(cwd, target), 'utf8'), `${target} must leave zero bytes on disk`)
    }
    // 同一份台账的相对拼写与大小写别名也拦，且不影响 scope 内写入。
    assert.equal(guard({ name: 'write', arguments: { file_path: 'docs/GUARD/x/requests/a.json' } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/inside.ts' } }), undefined)
  })

  test('warn-only still forbids the ledger and destructive git, but allows out-of-scope writes', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'warn-only', scope: ['src/**'], sessionId: 'warn-main' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('warn-main', cwd, main))
    await watch.fireCreated(subAgent('warn-sub', cwd, sub, 'warn-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)

    // warn-only：scope 外文件放行（主会话的审计只记 scope.violation）。
    assert.equal(guard({ name: 'write', arguments: { file_path: 'outside.ts' } }), undefined)
    await assert.rejects(() => readFile(join(cwd, 'outside.ts'), 'utf8'))

    // 但台账与破坏性 git 属物理边界，warn-only 也拦。
    assert.match(guard({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }) ?? '', /台账|guard/)
    // warn-only 也不放开 requests/：扩范围申请只能由主会话落盘。
    assert.equal(
      guard({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/requests/scope-T1-1.json` } }),
      SUBAGENT_DENIAL_LEDGER,
    )
    assert.match(guard({ name: 'bash', arguments: { command: 'git commit -m x' } }) ?? '', /git/)
    const text = textOf(sub.contexts[0])
    assert.ok(Buffer.byteLength(text, 'utf8') <= SUBAGENT_BOUNDARY_MAX_BYTES)
    assert.doesNotMatch(text, /越界写当场拒绝/)
  })

  test('a subagent of a plain session gets no guard, no context and no registrations', async () => {
    const cwd = await workspace()
    const plain = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('plain-1', cwd, plain))
    await watch.fireCreated(subAgent('plain-sub', cwd, sub, 'plain-1'))
    assert.equal(sub.guardFn(), undefined)
    assert.equal(sub.guardRegistrations, 0)
    assert.deepEqual(sub.contexts, [])
    assert.deepEqual(sub.sections, [])
    assert.deepEqual(plain.contexts, [], 'the plain session itself stays untouched')
  })

  test('a fork-like session with a parentSession but origin != subagent is not a subagent', async () => {
    const cwd = await workspace()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'fork-main' })
    const main = agentHarness()
    const fork = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('fork-main', cwd, main))
    // A seeded fork keeps `parentSession`; only `origin: 'subagent'` means a child session.
    await watch.fireCreated({ id: 'fork-sub', session: { header: { cwd, parentSession: 'fork-main' } }, ctx: fork.ctx })
    assert.equal(fork.guardFn(), undefined)
    assert.deepEqual(fork.contexts, [])
  })

  test('nested grandchildren (3 hops) are controlled too', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'nested-main' })
    const main = agentHarness()
    const grandchild = agentHarness()
    const agents: Record<string, unknown> = {
      'nested-a': { session: { header: { cwd, origin: 'subagent', parentSession: 'nested-main', delegationDepth: 1 } } },
      'nested-b': { session: { header: { cwd, origin: 'subagent', parentSession: 'nested-a', delegationDepth: 2 } } },
    }
    const watch = watcher({ agents })
    await watch.fireCreated(mainAgent('nested-main', cwd, main))
    // nested-c → nested-b → nested-a → nested-main (3 hops, the documented ceiling is 5).
    assert.ok(MAX_ANCESTOR_HOPS >= 3)
    await watch.fireCreated(subAgent('nested-c', cwd, grandchild, 'nested-b', 3))
    const guard = grandchild.guardFn()
    assert.ok(guard !== undefined, 'a grandchild must inherit the same boundary')
    assert.match(guard({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }) ?? '', /台账|guard/)
    assert.match(guard({ name: 'bash', arguments: { command: 'git push' } }) ?? '', /git/)
    assert.match(guard({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? '', /允许改动范围/)
    const text = textOf(grandchild.contexts[0])
    assert.match(text, /nested-main/)
    assert.ok(Buffer.byteLength(text, 'utf8') <= SUBAGENT_BOUNDARY_MAX_BYTES)
  })

  test('a subagent whose header still names the source project binds through the effective checkout', async () => {
    const source = await workspace()
    const checkout = await workspace()
    const run = await prepared(checkout, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'wt-main' })
    const main = agentHarness()
    const sub = agentHarness()
    // `dsh-subagent` copies `header.cwd` verbatim: a worktree child keeps the
    // source project forever, so only the host hint names the real checkout.
    const watch = watcher({ workingDirectory: checkout })
    await watch.fireCreated(mainAgent('wt-main', source, main))
    assert.ok(main.guardFn() !== undefined, 'the main session binds through the effective checkout')
    await watch.fireCreated(subAgent('wt-sub', source, sub, 'wt-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined, 'the child must find the ledger in the checkout, not the source project')
    const notes = await writeThrough(checkout, guard, `docs/guard/${run.runId}/tasks/T1/notes.md`)
    assert.match(notes ?? '', /台账|guard/)
    assert.match(guard({ name: 'bash', arguments: { command: 'git commit -m x' } }) ?? '', /git/)
    assert.match(textOf(sub.contexts[0]), new RegExp(run.runId))
  })

  test('a parentSession cycle A→B→A terminates and registers nothing', async () => {
    const cwd = await workspace()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'cycle-main' })
    const main = agentHarness()
    const cycle = agentHarness()
    const agents: Record<string, unknown> = {
      'cycle-a': { session: { header: { cwd, origin: 'subagent', parentSession: 'cycle-b' } } },
      'cycle-b': { session: { header: { cwd, origin: 'subagent', parentSession: 'cycle-a' } } },
    }
    const watch = watcher({ agents })
    await watch.fireCreated(mainAgent('cycle-main', cwd, main))
    await watch.fireCreated(subAgent('cycle-a', cwd, cycle, 'cycle-b'))
    assert.equal(cycle.guardFn(), undefined)
    assert.deepEqual(cycle.contexts, [])
    // 直接调用同样在有限跳内返回，不会挂死。
    const resolved = await resolveSupervisedAncestor(watch.ctx, subAgent('cycle-a', cwd, cycle, 'cycle-b'))
    assert.equal(resolved, null)
  })

  test('a completed run stands the inherited guard down instead of blocking the child', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'done-main' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('done-main', cwd, main))
    const info = await resolveSupervisedAncestor(watch.ctx, subAgent('done-sub', cwd, sub, 'done-main'))
    assert.ok(info !== null)
    assert.equal(info?.taskId, 'T1')
    assert.deepEqual(info?.scope, ['src/**'])
    const handle = await installSubagentGuard(watch.ctx, sub.ctx, subAgent('done-sub', cwd, sub, 'done-main'), info)
    assert.equal(handle.installed, true)
    assert.match(handle.checkTool({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }) ?? '', /台账|guard/)

    await setStatus(run.root, 'completed')
    await handle.refresh()
    assert.equal(handle.contextText().includes('收口'), true)
    assert.equal(
      handle.checkTool({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }),
      undefined,
      'a finished run is an ordinary conversation again (same stand-down rule as the main checkTool)',
    )
    // 收口之后新建的子会话直接零注册：resolve 不再命中。
    assert.equal(await resolveSupervisedAncestor(watch.ctx, subAgent('done-sub', cwd, sub, 'done-main')), null)

    // BLOCKED 不是“收口”：护栏继续生效，绝不放开台账（与主会话 checkTool 同一条规则）。
    await setStatus(run.root, 'blocked')
    await handle.refresh()
    assert.match(handle.checkTool({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T1/notes.md` } }) ?? '', /台账|guard/)
  })

  test('a subagent that is itself a supervised main session takes the main path first', async () => {
    const cwd = await workspace()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'own-main' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('own-main', cwd, main))
    // 同一个 agent 既是子会话、又有一份属于自己的 run：主会话路径优先。
    await watch.fireCreated(subAgent('own-sub', cwd, sub, 'own-main'))
    assert.deepEqual(sub.contexts.map(item => item.name), [SUBAGENT_ANCHOR_STATE])

    const own = agentHarness()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'own-sub' })
    await watch.fireCreated(subAgent('own-sub', cwd, own, 'own-main'))
    // A supervised session mounts its own frozen card as a SECTION (v2: the
    // per-step state context is gone), and never the inherited subagent block.
    assert.deepEqual(own.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME], 'a supervised session mounts its own card')
    assert.equal(own.contexts.some(item => item.name === SUBAGENT_ANCHOR_STATE), false)
  })

  test('a host without tools.guard / systemPrompt.context degrades without throwing', async () => {
    const cwd = await workspace()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'degraded-main' })
    const main = agentHarness()
    const bare = { id: 'degraded-sub', session: { header: { cwd, origin: 'subagent', parentSession: 'degraded-main' } }, ctx: {} }
    const watch = watcher()
    await watch.fireCreated(mainAgent('degraded-main', cwd, main))
    const info = await resolveSupervisedAncestor(watch.ctx, bare)
    assert.ok(info !== null)
    const handle = await installSubagentGuard(watch.ctx, {}, bare, info)
    assert.equal(handle.installed, false)
    assert.equal(handle.checkTool({ name: 'bash', arguments: { command: 'git commit -m x' } }), undefined)
    assert.equal(handle.contextText(), '')
    assert.equal(await installSubagentGuard(watch.ctx, undefined, undefined, info).then(h => h.installed), false)
    // 只在 context 面存在时仍装上下文，不装 guard。
    const contextsOnly = agentHarness({ guard: false })
    const partial = await installSubagentGuard(watch.ctx, contextsOnly.ctx, bare, info)
    assert.equal(partial.installed, true)
    assert.equal(contextsOnly.guardFn(), undefined)
    assert.equal(contextsOnly.contexts.length, 1)
  })

  test('agent/disposed releases the installed guard', async () => {
    const cwd = await workspace()
    await prepared(cwd, { enforcement: 'enforce', sessionId: 'detach-main' })
    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('detach-main', cwd, main))
    const child = subAgent('detach-sub', cwd, sub, 'detach-main')
    const info = await resolveSupervisedAncestor(watch.ctx, child)
    assert.ok(info !== null)
    const handle = await installSubagentGuard(watch.ctx, sub.ctx, child, info)
    assert.equal(handle.installed, true)
    assert.match(handle.contextText(), /<subagent_boundary>/)
    watch.fireDisposed(child)
    assert.equal(handle.contextText(), '')
    assert.equal(handle.checkTool({ name: 'bash', arguments: { command: 'git commit -m x' } }), undefined)
    // 重复清理是幂等的。
    handle.detach()
    assert.equal(handle.checkTool({ name: 'bash', arguments: { command: 'git commit -m x' } }), undefined)
  })

  test('in a parallel batch (activeTaskIds > 1), subagent guard accepts every active task scope and still blocks outside/ledger writes', async () => {
    const cwd = await workspace()
    const run = await prepareGuardRun(cwd, {
      runId: 'parallel-subagent',
      goal: '并行两格',
      acceptance: '两格各自过',
      discipline: '互不越界',
      tasks: [
        'T1 | 格一 | ok | src/** | -',
        'T2 | 格二 | ok | docs/** | -',
      ].join('\n'),
      parallel: 2,
      enforcement: 'enforce',
    })
    const store = new GuardStore(run.root)
    const meta = await store.readMeta()
    assert.ok(meta !== null)
    await store.writeMeta({ ...meta, sessionId: 'par-main', phase: 'running' })
    const before = await store.readState()
    assert.ok(before !== null)
    await store.update({
      ...before,
      activeTaskIds: ['T1', 'T2'],
      tasks: before.tasks.map(item => ({ ...item, status: 'IN_PROGRESS' as const })),
    })

    const main = agentHarness()
    const sub = agentHarness()
    const watch = watcher()
    await watch.fireCreated(mainAgent('par-main', cwd, main))
    await watch.fireCreated(subAgent('par-sub-t2', cwd, sub, 'par-main'))

    const guard = sub.guardFn()
    assert.ok(guard !== undefined)
    // Both active siblings' scopes are writable by subagents in the batch.
    assert.equal(guard({ name: 'write', arguments: { file_path: 'src/a.ts' } }), undefined, 'T1 scope must be allowed')
    assert.equal(guard({ name: 'write', arguments: { file_path: 'docs/b.md' } }), undefined, 'T2 sibling scope must be allowed instead of being locked to T1')
    // Out-of-scope and ledger writes stay strictly denied.
    const outside = guard({ name: 'write', arguments: { file_path: 'outside.ts' } })
    assert.match(outside ?? '', /T1/)
    assert.match(outside ?? '', /T2/)
    assert.match(outside ?? '', /docs\/\*\*/)
    assert.equal(
      guard({ name: 'write', arguments: { file_path: `docs/guard/${run.runId}/tasks/T2/notes.md` } }),
      SUBAGENT_DENIAL_LEDGER,
    )
    const boundary = textOf(sub.contexts[0])
    assert.ok(Buffer.byteLength(boundary, 'utf8') <= SUBAGENT_BOUNDARY_MAX_BYTES, boundary)
    assert.match(boundary, /T1/)
    assert.match(boundary, /T2/)
  })
})

/** 本组竞态用例共用的「所属活跃督导」：enforce + T1 + 只允许 src/**。 */
function ancestorOf(cwd: string, run: { runId: string; root: string }): SupervisedAncestor {
  return {
    runId: run.runId,
    root: run.root,
    taskId: 'T1',
    scope: ['src/**'],
    mainSessionId: 'race-main',
    cwd,
    runLabel: `docs/guard/${run.runId}`,
    enforcement: 'enforce',
    mode: 'legacy-docs',
  }
}

// ---------------------------------------------------------------------------
// P1 · 后台盘读不能把「同毫秒刚发布的新 scope」覆盖回旧快照
//
// `refreshSoon` 在读盘前记住了发布序号，但 `.then` 里只比 `updatedAt`：
// 旧盘读与同进程新发布落在同一毫秒时 `T >= T` 成立，`live` 被覆盖回旧快照，
// 而 `adoptedSeq` 已经是新序号，后续 `adoptPublished()` 全部跳过 ——
// 子会话就被旧 scope 永久卡住。这里用可控的读盘把那一毫秒复现出来。
// ---------------------------------------------------------------------------
describe('goal-supervisor subagent guard · the background read cannot roll a publish back', () => {
  /** Let every pending microtask/timer of the read settle. */
  async function settle(): Promise<void> {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }

  test('a stale same-millisecond disk read never overwrites the freshly published scope', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'race-main' })
    const store = new GuardStore(run.root)
    const initial = await store.readState()
    assert.ok(initial !== null)

    let release: ((state: GuardState | null) => void) | undefined
    const sub = agentHarness()
    const info = ancestorOf(cwd, run)
    const handle = await installSubagentGuard({} as never, sub.ctx, subAgent('race-sub', cwd, sub, 'race-main'), info, {
      readLive: () => new Promise<GuardState | null>((resolve) => { release = resolve }),
    })
    assert.equal(handle.installed, true)
    // 初始快照只允许 src/**，读盘此刻挂在半空中（模拟一次「旧盘读」）。
    assert.match(handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }) ?? '', /允许改动范围/)

    // 同进程立刻发布一个更宽的 scope，时间戳与旧盘读落在同一毫秒。
    const pinned = 1_700_000_000_000
    const published: GuardState = {
      ...initial,
      updatedAt: pinned,
      tasks: initial.tasks.map(task => ({ ...task, scope: ['src/**', 'tools/**'] })),
    }
    await store.update(published)
    // 同步采纳：新 scope 立即放行（这正是 v2 的「批准后下一个调用就能改」）。
    assert.equal(handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }), undefined)

    // 旧盘读现在落回：内容与序号都是发布之前的，`updatedAt` 却同样是 pinned。
    release?.({ ...initial, updatedAt: pinned })
    await settle()

    assert.equal(
      handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }),
      undefined,
      'a stale read that lands late must not roll the fresh scope back',
    )
    assert.match(handle.contextText(), /tools\/\*\*/, 'the boundary text keeps naming the fresh scope')
  })

  test('a locally published scope survives a read that carries a NEWER timestamp', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'race-main' })
    const store = new GuardStore(run.root)
    const initial = await store.readState()
    assert.ok(initial !== null)

    let release: ((state: GuardState | null) => void) | undefined
    const sub = agentHarness()
    const handle = await installSubagentGuard({} as never, sub.ctx, subAgent('race-sub', cwd, sub, 'race-main'), ancestorOf(cwd, run), {
      readLive: () => new Promise<GuardState | null>((resolve) => { release = resolve }),
    })
    assert.match(handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }) ?? '', /允许改动范围/)

    const pinned = 1_700_000_000_000
    const published: GuardState = {
      ...initial,
      updatedAt: pinned,
      tasks: initial.tasks.map(task => ({ ...task, scope: ['src/**', 'tools/**'] })),
    }
    await store.update(published)
    assert.equal(handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }), undefined)

    // 盘上这份快照带一个「更晚」的 `updatedAt`，但没有刚批下来的 scope
    // （另一个进程拿着批准前的台账写回，正是丢失更新后的形状）。
    // 只看时间戳会采信它，把本进程刚发布的批准覆盖掉；
    // 只有「读盘期间同进程发布过就放弃这次盘读」才能保住批准。
    release?.({ ...initial, updatedAt: pinned + 5 })
    await settle()
    assert.equal(
      handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }),
      undefined,
      'a background read must never undo a publish this process already made',
    )
  })

  test('a genuinely newer cross-process snapshot is still adopted', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'race-main' })
    const store = new GuardStore(run.root)
    const initial = await store.readState()
    assert.ok(initial !== null)

    let release: ((state: GuardState | null) => void) | undefined
    const sub = agentHarness()
    const handle = await installSubagentGuard({} as never, sub.ctx, subAgent('race-sub', cwd, sub, 'race-main'), ancestorOf(cwd, run), {
      readLive: () => new Promise<GuardState | null>((resolve) => { release = resolve }),
    })
    assert.match(handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }) ?? '', /允许改动范围/)

    // 没有任何本进程发布：盘上的状态严格更新，就是「另一个进程批了 scope」。
    release?.({
      ...initial,
      updatedAt: initial.updatedAt + 1,
      tasks: initial.tasks.map(task => ({ ...task, scope: ['src/**', 'tools/**'] })),
    })
    await settle()
    assert.equal(
      handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }),
      undefined,
      'a cross-process approval must still reach the child',
    )
  })
})

// ---------------------------------------------------------------------------
// P2 · 初始化读盘期间发布的新 scope 必须被采纳，不能被这次旧盘读盖回去
//
// `installSubagentGuard` 读盘前若**不**采样发布序号，而是读完之后才采样，
// 「读盘期间同进程又发布了一次」就会让 `live` 停在旧盘上、`adoptedSeq` 记成新序号，
// 后续 `adoptPublished()` 依据 `entry.seq <= adoptedSeq` 全部跳过 —— 子会话被旧
// scope 永久卡住。这里用可控的初始化读盘把那个时间窗复现出来。
// ---------------------------------------------------------------------------
describe('goal-supervisor subagent guard · the init read cannot roll a publish back', () => {
  test('a publish made while the init read is in flight is adopted instead of overwritten', async () => {
    const cwd = await workspace()
    const run = await prepared(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'race-main' })
    const store = new GuardStore(run.root)
    // 盘上这份快照是「读盘」将要返回的旧内容，先取到手里。
    const onDisk = await store.readState()
    assert.ok(onDisk !== null)

    let release: ((state: GuardState | null) => void) | undefined
    const sub = agentHarness()
    const installing = installSubagentGuard(
      {} as never,
      sub.ctx,
      subAgent('race-sub', cwd, sub, 'race-main'),
      ancestorOf(cwd, run),
      { readInitial: () => new Promise<GuardState | null>((resolve) => { release = resolve }) },
    )
    // 初始化读盘此刻挂在半空中；同进程随即批准一个更宽的 scope。
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    assert.ok(release !== undefined, 'the init read must be pending')
    const widened: GuardState = {
      ...onDisk,
      updatedAt: onDisk.updatedAt + 1,
      tasks: onDisk.tasks.map(task => ({ ...task, scope: ['src/**', 'tools/**'] })),
    }
    await store.update(widened)
    // 旧盘读现在才落回：内容与序号都是发布之前的。
    release?.(onDisk)
    const handle = await installing

    assert.equal(handle.installed, true)
    assert.equal(
      handle.checkTool({ name: 'write', arguments: { file_path: 'tools/b.ts' } }),
      undefined,
      'a scope approved during the init read must be visible to the child',
    )
    assert.match(handle.contextText(), /tools\/\*\*/, 'the boundary text names the approved scope')
  })
})

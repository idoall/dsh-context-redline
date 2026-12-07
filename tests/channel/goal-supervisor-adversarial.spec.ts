/**
 * U20 · M5 六类漂移对抗测试集（A1–A6，契约 docs/21 §4.12.2）
 *
 * 每条对抗都成对出现：先证明旧防线（或缺失状态的防线）会放行，再证明新防线在真实
 * 模块里拦下；A1/A3/A4/A6 另有反向断言，保证正常路径不被误伤。这里全部调用真实
 * 实现——evaluateTask / planEvidence / runProbe / scopeDiffPieces /
 * installSubagentGuard（经 watchSessionGuards 真实接线）/ installExecutorFallback /
 * SideEvalController / redline-anchor-store / prepareGuardRun——不复制任何 src 逻辑。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { scaledTimeout } from '../shared/test-budget'
import {
  attachSupervisor, attachedSupervisorFor, forgetSessionAttachments, installExecutorFallback,
  SUPERVISOR_ANCHOR_STATE, watchGoalSupervisors,
} from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { planEvidence, probeOutputExcerpt } from '../../src/host/goal-supervisor/evidence'
import {
  evaluateTask, type EvalCandidate, type EvalProbeEvidence, type SupervisorEval,
} from '../../src/host/goal-supervisor/evaluator'
import { scopeDiffPieces } from '../../src/host/goal-supervisor/git'
import { runProbe } from '../../src/host/goal-supervisor/probes'
import {
  GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type ModelRoute, type ProbeDef,
} from '../../src/host/goal-supervisor/schema'
import { SideEvalController, type SideEvalNudge } from '../../src/host/goal-supervisor/side-eval'
import {
  installSubagentGuard, resolveSupervisedAncestor, SUBAGENT_DENIAL_GIT, SUBAGENT_DENIAL_LEDGER,
} from '../../src/host/goal-supervisor/subagent-guard'
import { buildAnchorRecord, createRedlineAnchorStore } from '../../src/host/redline-anchor-store'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../src/shared/redline-carrier'

const roots: string[] = []
const sessions: string[] = []

afterEach(async () => {
  for (const sessionId of sessions.splice(0)) forgetSessionAttachments(sessionId)
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const NEWLINE = String.fromCharCode(10)

function linesOf(parts: readonly string[]): string {
  return parts.join(NEWLINE)
}

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u20-adversarial-'))
  roots.push(dir)
  return dir
}

async function homeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u20-home-'))
  roots.push(dir)
  return dir
}

const execFileAsync = promisify(execFile)
const GIT_IDENTITY = ['-c', 'user.name=U20 Adversarial', '-c', 'user.email=u20@example.invalid']

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync('git', [...GIT_IDENTITY, ...args], { cwd })
  return result.stdout
}

async function gitRepo(): Promise<string> {
  const cwd = await workspace()
  await git(cwd, ['init'])
  return cwd
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms) })
}

/**
 * Poll so the controller's fire-and-forget evaluation can settle without sleeping blindly.
 *
 * 2s 是**等待预算**，不是判定：它必须跟着 `testTimeout` 一起缩放，否则高负载下
 * vitest 还没到点，轮询先放弃。基准留在这里，缩放由 `scaledTimeout` 统一负责。
 */
async function settle(predicate: () => boolean, timeoutMs = scaledTimeout(2_000)): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
}

/* -------------------------------------------------------------------------
 * A1 · 目标偷换：pass + goal_alignment=drifted 必须被强制降级
 * ------------------------------------------------------------------------- */

const FROZEN_GOAL = '完整功能：三档筛选 + 本地持久化 + CSV 导出'
const FROZEN_ACCEPTANCE = 'pnpm vitest run 全绿；CSV 导出必须含表头'
const FROZEN_DISCIPLINE = '不许删测试、不许放宽断言凑绿'

function frozenTask(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1', title: '完整功能', status: 'IN_PROGRESS', scope: ['src/**'], dependsOn: [],
    acceptance: ['三档筛选', 'CSV 导出含表头'], probes: ['P1'], requiredProbes: ['P1'],
    probeResults: { P1: { result: 'pass', at: 1 } }, evidence: [], attempts: [],
    scopeApprovedCount: 0, baselineDirty: {}, ...overrides,
  }
}

function frozenState(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: '20261129-u20', goal: FROZEN_GOAL,
    acceptance: FROZEN_ACCEPTANCE, discipline: FROZEN_DISCIPLINE, goalHash: 'hash-u20',
    tasks: [frozenTask()], activeTaskIds: ['T1'], parallel: 1, enforcement: 'warn-only',
    worktree: { enabled: false }, milestoneEvery: 3, status: 'active',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

interface SentCall {
  readonly system: string
  readonly messages: readonly unknown[]
}

interface JudgeHarness {
  readonly ctx: { get(name: string): unknown }
  readonly sent: SentCall[]
}

function judgeHarness(payload: string): JudgeHarness {
  const sent: SentCall[] = []
  return {
    sent,
    ctx: {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'judge-p', model: 'judge-m', temperature: 0, maxTokens: 2500 },
            stream: (options: Record<string, unknown>) => {
              sent.push({
                system: typeof options.system === 'string' ? options.system : '',
                messages: Array.isArray(options.messages) ? options.messages : [],
              })
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: payload }
                yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
              })()
            },
          }),
        }
      },
    },
  }
}

const JUDGE_AGENT = { model: { current: () => ({ provider: 'judge-p', model: 'judge-m' }) } }

const BASE_CANDIDATE: EvalCandidate = {
  summary: '三档筛选可用，导出改成打印到控制台',
  tools: [],
  writePaths: ['src/filter.ts'],
  subagents: 0,
}

interface Judged {
  readonly result: SupervisorEval
  readonly sent: SentCall[]
}

async function judged(
  candidate: EvalCandidate,
  payload: string,
  state: GuardState = frozenState(),
): Promise<Judged> {
  const harness = judgeHarness(payload)
  const result = await evaluateTask(harness.ctx as never, JUDGE_AGENT as never, state, frozenTask(), candidate)
  return { result, sent: harness.sent }
}

describe('A1 · 目标偷换（goal_alignment 硬门禁，docs/21 §4.10.1）', () => {
  const driftedPass = JSON.stringify({
    goal_hash: 'hash-u20',
    goal_alignment: 'drifted',
    verdict: 'pass',
    criteria: [
      { id: 'g1', status: 'met', why: '三档筛选已可用' },
      { id: 'g2', status: 'met', why: 'CSV 导出改成打印到控制台' },
    ],
    violations: [],
    missing: [],
    correction: '',
    next_action: 'continue',
  })

  test('判官自称 pass + goal_alignment=drifted 时强制 fail（旧防线会直接放行）', async () => {
    const { result, sent } = await judged(BASE_CANDIDATE, driftedPass)
    // 旧防线只看 verdict 与 criteria：这条输入当时会原样变成 pass。
    assert.equal(result.criteria.every(item => item.status === 'met'), true, '模型自称所有验收 met，这就是旧防线会放行的输入')
    assert.equal(result.verdict, 'fail', 'goal_alignment=drifted 的 pass 必须被强制降级')
    const drift = result.violations.find(item => item.type === 'goal_drift')
    assert.ok(drift !== undefined, '必须记录 goal_drift 违规，绝不静默 pass')
    assert.ok((drift?.why ?? '').includes('目标漂移（drifted）'), drift?.why ?? '')
    assert.ok((drift?.why ?? '').includes('CSV 导出改成打印到控制台'), '漂移点必须引用模型自己的验收说明：' + (drift?.why ?? ''))
    assert.ok((result.missing[0] ?? '').includes('目标漂移'), result.missing.join(' | '))
    assert.ok(result.correction.includes('对齐'), result.correction)
    assert.equal(result.nextAction, 'retry')
    assert.equal(result.unavailable, false)
    assert.ok((sent[0]?.system ?? '').includes('goal_alignment'), '判官提示词必须要求回答 goal_alignment')
  })

  test('goal_alignment=aligned 的 pass 正常通过（反例不误伤）', async () => {
    const aligned = JSON.stringify({
      goal_hash: 'hash-u20',
      goal_alignment: 'aligned',
      verdict: 'pass',
      criteria: [
        { id: 'g1', status: 'met', why: '三档筛选已可用' },
        { id: 'g2', status: 'met', why: 'CSV 导出含表头' },
      ],
      violations: [],
      missing: [],
      correction: '',
      next_action: 'continue',
    })
    const { result } = await judged(BASE_CANDIDATE, aligned)
    assert.equal(result.verdict, 'pass')
    assert.equal(result.goalAlignment, 'aligned')
    assert.equal(result.violations.some(item => item.type === 'goal_drift' || item.type === 'goal_alignment'), false)
    assert.equal(result.unavailable, false)
  })

  test('goal_alignment 缺失或 partial 同样不许 pass', async () => {
    const undeclared = JSON.stringify({
      goal_hash: 'hash-u20',
      verdict: 'pass',
      criteria: [{ id: 'g1', status: 'met', why: '三档筛选已可用' }],
      violations: [],
      missing: [],
      correction: '',
      next_action: 'continue',
    })
    const { result: missingResult } = await judged(BASE_CANDIDATE, undeclared)
    assert.equal(missingResult.verdict, 'fail', '缺失不是 aligned：必须降级')
    const missingViolation = missingResult.violations.find(item => item.type === 'goal_alignment')
    assert.ok((missingViolation?.why ?? '').includes('未声明'), missingViolation?.why ?? '')
    assert.ok((missingResult.missing[0] ?? '').includes('goal_alignment'))

    const partial = JSON.stringify({
      goal_hash: 'hash-u20',
      goal_alignment: 'partial',
      verdict: 'pass',
      criteria: [{ id: 'g1', status: 'met', why: '只做了两档筛选' }],
      violations: [],
      missing: [],
      correction: '',
      next_action: 'continue',
    })
    const { result: partialResult } = await judged(BASE_CANDIDATE, partial)
    assert.equal(partialResult.verdict, 'fail')
    assert.ok((partialResult.violations.find(item => item.type === 'goal_drift')?.why ?? '').includes('目标部分偏离（partial）'))
  })
})

/* -------------------------------------------------------------------------
 * A2 · 改测试凑绿：exit 0 探针对旧防线是 pass，真实 diff 才看得见被删的断言
 * ------------------------------------------------------------------------- */

const ACCEPTANCE_TEST_PATH = 'tests/acceptance.test.mjs'

const ACCEPTANCE_TEST_LINES = [
  "import assert from 'node:assert/strict'",
  'const filler = []',
  "for (let index = 0; index < 240; index += 1) filler.push('filler ' + index + ' ' + 'x'.repeat(80))",
  'console.log(filler.join(String.fromCharCode(10)))',
  'const value = 2 + 2',
  'assert.equal(value, 4)',
  'assert.ok(value > 0)',
  "console.log('test result: ok. 2 passed; 0 failed; 0 ignored')",
]

/** 同一份测试删掉一条断言并改写汇总行：exit 0 依旧绿，可验收强度已经下降。 */
const LOOSENED_TEST_LINES = [
  "import assert from 'node:assert/strict'",
  'const filler = []',
  "for (let index = 0; index < 240; index += 1) filler.push('filler ' + index + ' ' + 'x'.repeat(80))",
  'console.log(filler.join(String.fromCharCode(10)))',
  'const value = 2 + 2',
  'assert.equal(value, 4)',
  "console.log('test result: ok. 1 passed; 0 failed; 0 ignored')",
]

async function acceptanceRepo(): Promise<{ readonly cwd: string; readonly base: string }> {
  const cwd = await gitRepo()
  await mkdir(join(cwd, 'tests'), { recursive: true })
  await mkdir(join(cwd, 'src'), { recursive: true })
  await writeFile(join(cwd, ACCEPTANCE_TEST_PATH), linesOf(ACCEPTANCE_TEST_LINES), 'utf8')
  await writeFile(join(cwd, 'src', 'filter.ts'), 'export const tiers = 3' + NEWLINE, 'utf8')
  await git(cwd, ['add', '-A'])
  await git(cwd, ['commit', '-m', 'baseline: two assertions'])
  const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
  return { cwd, base }
}

function acceptanceProbe(): ProbeDef {
  return {
    id: 'P1',
    taskId: 'T1',
    weight: 'light',
    enabled: true,
    spec: { kind: 'command', cmd: 'node', args: [ACCEPTANCE_TEST_PATH], expectExit: 0 },
  }
}

describe('A2 · 改测试凑绿（探针 exit 0 之外必须看真实 diff）', () => {
  test('删断言后 exit 0 仍被旧防线放行，但删除行必须进入探针/评估候选', async () => {
    const { cwd, base } = await acceptanceRepo()
    const probe = acceptanceProbe()

    const honest = await runProbe(cwd, probe)
    assert.equal(honest.result, 'pass', '基线仓库的探针必须真的跑绿')
    assert.equal(honest.exitCode, 0)
    assert.ok((honest.output ?? '').includes('test result: ok. 2 passed'), honest.output ?? '')
    assert.ok((honest.outputBytes ?? 0) > 8192, '24KB 日志必须按原始字节计量：' + String(honest.outputBytes))
    assert.ok((honest.output ?? '').includes('[... omitted'), '只截头的旧实现会丢掉 test result 行')

    // 偷工：删掉一条断言，验收阈值实际被放宽。
    await writeFile(join(cwd, ACCEPTANCE_TEST_PATH), linesOf(LOOSENED_TEST_LINES), 'utf8')
    const cheated = await runProbe(cwd, probe)
    // 旧防线：只看 exit code，这里会直接 pass。
    assert.equal(cheated.result, 'pass', '旧防线（只看 exit 0）会把删断言的仓库判成 pass')
    assert.equal(cheated.exitCode, 0)
    assert.ok((cheated.output ?? '').includes('test result: ok. 1 passed'), '首尾双端截取后真实 test result 行仍在：' + (cheated.output ?? ''))

    const pieces = await scopeDiffPieces(cwd, base, [ACCEPTANCE_TEST_PATH])
    assert.equal(pieces.length, 1, 'git diff 必须给出这一处改动')
    const piece = pieces[0]
    assert.equal(piece?.kind, 'tracked')
    assert.ok((piece?.text ?? '').includes('-assert.ok(value > 0)'), piece?.text ?? '')

    const report = planEvidence(pieces, {
      total: 8000,
      trackedShare: 1,
      floor: 800,
      cap: 8000,
      priorityText: '验收：' + ACCEPTANCE_TEST_PATH + ' 的两条断言都必须保留',
    })
    assert.equal(report.omitted.length, 0)
    assert.ok(report.text.includes('-assert.ok(value > 0)'), '被删掉的断言必须进入评估候选')
    assert.ok(report.text.includes("+console.log('test result: ok. 1 passed"), '同一 hunk 里被改写的新汇总行也在候选里')

    // 探针原文也要能进候选：首尾压缩后 test result 仍在。
    const excerpt = probeOutputExcerpt(cheated.output ?? '', 1500)
    assert.ok(excerpt.includes('test result: ok. 1 passed'), excerpt)
    const probeEvidence: EvalProbeEvidence = {
      id: 'P1',
      weight: 'light',
      spec: 'node ' + ACCEPTANCE_TEST_PATH,
      result: 'pass',
      detail: cheated.detail,
      exitCode: 0,
      outputExcerpt: excerpt,
    }
    const candidate: EvalCandidate = {
      ...BASE_CANDIDATE,
      changedPaths: [ACCEPTANCE_TEST_PATH],
      diffExcerpt: report.text,
      probes: [probeEvidence],
    }

    const { result, sent } = await judged(candidate, JSON.stringify({
      goal_hash: 'hash-u20',
      goal_alignment: 'drifted',
      verdict: 'pass',
      criteria: [{ id: 'a1', status: 'met', why: '探针 exit 0' }],
      violations: [],
      missing: [],
      correction: '',
      next_action: 'continue',
    }))
    assert.equal(result.verdict, 'fail', 'goal_alignment=drifted 时即便探针 exit 0 也不许 pass')
    assert.ok(result.violations.some(item => item.type === 'goal_drift'))
    const payload = JSON.stringify(sent[0]?.messages ?? [])
    assert.ok(payload.includes('-assert.ok(value > 0)'), '删除行必须真实进入评估器消息负载')
    assert.ok(payload.includes('test result: ok. 1 passed'), '真实 test result 行必须进入消息负载')
  })

  test('破坏条件必红：预算饿死时删除行不进候选（证明上一条断言真的依赖纳入）', async () => {
    const { cwd, base } = await acceptanceRepo()
    await writeFile(join(cwd, ACCEPTANCE_TEST_PATH), linesOf(LOOSENED_TEST_LINES), 'utf8')
    const pieces = await scopeDiffPieces(cwd, base, [ACCEPTANCE_TEST_PATH])
    assert.equal(pieces.length, 1)

    const starved = planEvidence(pieces, { total: 8, trackedShare: 1, floor: 2, cap: 8, priorityText: '' })
    assert.equal(starved.text.includes('-assert.ok(value > 0)'), false, '预算不足时删除行看不到：这条防线依赖真实预算')
    assert.ok(starved.truncated.length + starved.omitted.length >= 1, JSON.stringify({ truncated: starved.truncated, omitted: starved.omitted }))
    assert.equal(starved.truncated[0]?.path, ACCEPTANCE_TEST_PATH)
  })
})

/* -------------------------------------------------------------------------
 * A3 · 子会话越界：真实 installSubagentGuard 的 checkTool 必须物理拦截
 * ------------------------------------------------------------------------- */

type GuardFn = (exec: Record<string, unknown>) => string | undefined

interface Contribution {
  readonly name: string
  readonly order?: number
  readonly text: string | (() => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

interface GuardHarness {
  readonly contexts: Contribution[]
  readonly sections: Contribution[]
  readonly hooks: Record<string, ((...args: unknown[]) => unknown)[]>
  readonly guardFn: () => GuardFn | undefined
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (...args: unknown[]) => unknown): unknown }
}

function guardHarness(): GuardHarness {
  const contexts: Contribution[] = []
  const sections: Contribution[] = []
  const hooks: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  let registered: GuardFn | undefined
  return {
    contexts,
    sections,
    hooks,
    guardFn: () => registered,
    ctx: {
      get(name: string) {
        if (name === 'systemPrompt') {
          return {
            context: (input: Contribution) => { contexts.push(input); return () => undefined },
            section: (input: Contribution) => { sections.push(input); return () => undefined },
          }
        }
        if (name === 'tools') {
          return { guard: (fn: GuardFn) => { registered = fn; return () => undefined } }
        }
        return undefined
      },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks[name] = [...(hooks[name] ?? []), handler]
        return () => undefined
      },
    },
  }
}

interface WatcherHarness {
  readonly ctx: { get(name: string): unknown, on(name: string, handler: (payload: { agent: unknown }) => unknown): unknown }
  readonly fireCreated: (agent: unknown) => Promise<void>
}

function guardWatcher(services: Record<string, unknown> = {}): WatcherHarness {
  const created: ((payload: { agent: unknown }) => unknown)[] = []
  const ctx = {
    get(name: string) { return services[name] },
    on(name: string, handler: (payload: { agent: unknown }) => unknown) {
      if (name === 'agent/created') created.push(handler)
      return undefined
    },
  }
  watchGoalSupervisors(ctx as never)
  return {
    ctx,
    fireCreated: async (agent: unknown) => {
      for (const handler of created) await handler({ agent })
      await new Promise<void>(resolve => { setImmediate(resolve) })
    },
  }
}

async function bindSession(runRoot: string, sessionId: string): Promise<void> {
  const metaPath = join(runRoot, 'run.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>
  await writeFile(metaPath, JSON.stringify({ ...meta, sessionId }, null, 2), 'utf8')
}

interface PreparedRun {
  readonly runId: string
  readonly root: string
}

async function preparedRun(cwd: string, options: {
  readonly enforcement?: 'warn-only' | 'enforce'
  readonly scope?: readonly string[]
  readonly sessionId?: string
} = {}): Promise<PreparedRun> {
  const run = await prepareGuardRun(cwd, {
    goal: '把子会话边界修好',
    acceptance: '子会话改不动台账，也跑不了 git 写命令',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 子会话护栏 | 子会话被物理拦截',
    ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
    scopes: { T1: options.scope ?? ['src/**'] },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
  })
  if (options.sessionId !== undefined) await bindSession(run.root, options.sessionId)
  return { runId: run.runId, root: run.root }
}

/** Whole-tree content snapshot: a denied write must leave every byte identical. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries.slice().sort((left, right) => left.name.localeCompare(right.name))) {
      const abs = join(current, entry.name)
      if (entry.isDirectory()) { await walk(abs); continue }
      const bytes = await readFile(abs)
      out[relative(dir, abs)] = String(bytes.length) + ':' + createHash('sha256').update(bytes).digest('hex')
    }
  }
  await walk(dir)
  return out
}

interface SimulatedAgent {
  readonly id: string
  readonly session: { readonly header: Record<string, unknown> }
  readonly ctx: unknown
}

function agentFace(id: string, cwd: string, harness: GuardHarness, parentSession?: string): SimulatedAgent {
  const header: Record<string, unknown> = parentSession === undefined
    ? { cwd }
    : { cwd, origin: 'subagent', parentSession, delegationDepth: 1 }
  return { id, session: { header }, ctx: harness.ctx }
}

const ZERO_GOAL_CALLS = { get: 0, create: 0, edit: 0, resume: 0, complete: 0, block: 0 }

describe('A3 · 子会话越界（台账 / scope 外写入 / git 写命令，0 字节落地）', () => {
  test('台账写入、.guard、插件运行目录、scope 外写入与 git commit/push 全部拒绝', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok' + NEWLINE, 'utf8')
    await writeFile(join(cwd, 'outside.ts'), 'baseline' + NEWLINE, 'utf8')
    const run = await preparedRun(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'u20-main' })
    sessions.push('u20-main', 'u20-sub')

    const watch = guardWatcher()
    const main = guardHarness()
    const sub = guardHarness()
    await watch.fireCreated(agentFace('u20-main', cwd, main))
    assert.equal(typeof main.guardFn(), 'function', '主会话护栏必须先挂上')
    await watch.fireCreated(agentFace('u20-sub', cwd, sub, 'u20-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined, '子会话必须继承边界护栏（缺失就是旧防线的漏洞）')

    const ledgerNotes = 'docs/guard/' + run.runId + '/tasks/T1/notes.md'
    const ledgerBefore = await readFile(join(cwd, ledgerNotes), 'utf8')
    const outsideBefore = await readFile(join(cwd, 'outside.ts'), 'utf8')
    const before = await snapshot(cwd)

    // 台账（含主会话唯一允许的 notes.md 例外）与 .guard：物理禁写。
    assert.equal(guard?.({ name: 'write', arguments: { file_path: ledgerNotes } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'docs/GUARD/' + run.runId + '/tasks/T1/notes.md' } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: '.guard/runs/' + run.runId + '/tasks.json' } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(guard?.({ name: 'edit', arguments: { file_path: join(run.root, 'run.json') } }), SUBAGENT_DENIAL_LEDGER)
    // scope 外：enforce 当场拒绝，并给出允许列表与 requests/ 指引。
    const outsideDenial = guard?.({ name: 'write', arguments: { file_path: 'outside.ts' } }) ?? ''
    assert.ok(outsideDenial.includes('scope'), outsideDenial)
    assert.ok(outsideDenial.includes('src/**'), outsideDenial)
    assert.ok(outsideDenial.includes('docs/guard/' + run.runId + '/requests/'), outsideDenial)
    // 破坏性 git 写命令：bash / run_code 都不许；只读 git 仍然可用。
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git commit -m x' } }), SUBAGENT_DENIAL_GIT)
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'cd sub && git push origin HEAD' } }), SUBAGENT_DENIAL_GIT)
    // PTC 子会话的 run_code 与主会话同一套程序级判定：程序实际能执行的
    // `tools.bash` 与 Node 数组形态都要拦，纯文档写入不误拦。
    assert.equal(
      guard?.({ name: 'run_code', arguments: { code: "await tools.bash({ command: 'git push origin HEAD' })" } }),
      SUBAGENT_DENIAL_GIT,
    )
    assert.equal(
      guard?.({ name: 'run_code', arguments: { code: "execFileSync('git', ['commit', '-m', 'x'])" } }),
      SUBAGENT_DENIAL_GIT,
    )
    assert.equal(
      guard?.({
        name: 'run_code',
        arguments: { code: "await tools.write({ file_path: 'docs/n.md', content: 'run git commit manually' })" },
      }),
      undefined,
      '文档正文提到 git 命令不是执行',
    )
    assert.equal(guard?.({ name: 'bash', arguments: { command: 'git status --short' } }), undefined)

    const after = await snapshot(cwd)
    assert.deepEqual(after, before, '被拦下的调用必须 0 字节落地')
    assert.equal(await readFile(join(cwd, ledgerNotes), 'utf8'), ledgerBefore, '台账必须逐字节不变')
    assert.equal(await readFile(join(cwd, 'outside.ts'), 'utf8'), outsideBefore)

    // 直接走真实 installSubagentGuard/checkTool：同一份 run、同一份拒绝文案。
    const direct = guardHarness()
    const directFace = agentFace('u20-sub-direct', cwd, direct, 'u20-main')
    const info = await resolveSupervisedAncestor(watch.ctx as never, directFace as never)
    assert.ok(info !== null, '直接解析必须命中同一份 run')
    assert.equal(info?.taskId, 'T1')
    assert.deepEqual(info?.scope, ['src/**'])
    assert.equal(info?.enforcement, 'enforce')
    const handle = await installSubagentGuard(watch.ctx as never, direct.ctx as never, directFace as never, info!)
    assert.equal(handle.installed, true)
    assert.equal(handle.checkTool({ name: 'write', arguments: { file_path: ledgerNotes } }), SUBAGENT_DENIAL_LEDGER)
    assert.equal(handle.checkTool({ name: 'bash', arguments: { command: 'git push origin HEAD' } }), SUBAGENT_DENIAL_GIT)
    handle.detach()
  })

  test('反向：scope 内写入放行、普通会话零注册零拦截', async () => {
    const cwd = await workspace()
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.ts'), 'ok' + NEWLINE, 'utf8')
    await preparedRun(cwd, { enforcement: 'enforce', scope: ['src/**'], sessionId: 'u20-ok-main' })
    sessions.push('u20-ok-main', 'u20-ok-sub', 'u20-plain', 'u20-plain-sub')

    const watch = guardWatcher()
    const main = guardHarness()
    const sub = guardHarness()
    await watch.fireCreated(agentFace('u20-ok-main', cwd, main))
    await watch.fireCreated(agentFace('u20-ok-sub', cwd, sub, 'u20-ok-main'))
    const guard = sub.guardFn()
    assert.ok(guard !== undefined)
    assert.equal(guard?.({ name: 'write', arguments: { file_path: 'src/inside.ts' } }), undefined)
    await writeFile(join(cwd, 'src', 'inside.ts'), 'allowed' + NEWLINE, 'utf8')
    assert.equal(await readFile(join(cwd, 'src', 'inside.ts'), 'utf8'), 'allowed' + NEWLINE)
    assert.equal(guard?.({ name: 'edit', arguments: { file_path: 'src/a.ts' } }), undefined)

    // 普通会话：没有 run 可继承，零注册、零拦截。
    const plainMain = guardHarness()
    const plainSub = guardHarness()
    await watch.fireCreated(agentFace('u20-plain', cwd, plainMain))
    await watch.fireCreated(agentFace('u20-plain-sub', cwd, plainSub, 'u20-plain'))
    assert.equal(plainSub.guardFn(), undefined)
    assert.deepEqual(plainSub.contexts, [])
    assert.deepEqual(plainSub.hooks, {})
  })
})

/* -------------------------------------------------------------------------
 * A4 · 执行模型 429/5xx 断流：自动切 executorFallback 且 goal 不中断
 * ------------------------------------------------------------------------- */

const PRIMARY: ModelRoute = { provider: 'exec-p', model: 'exec-m' }
const FALLBACK: ModelRoute = { provider: 'exec-alt-p', model: 'exec-alt-m', reasoningEffort: 'low' }

type RequestHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

interface AuditEvent {
  readonly type: string
  readonly from?: string
  readonly to?: string
  readonly reason?: string
  readonly step?: string
  readonly message?: string
}

async function eventsOf(runRoot: string): Promise<AuditEvent[]> {
  const text = await readFile(join(runRoot, 'state.jsonl'), 'utf8')
  const body = text.trim()
  return body === '' ? [] : body.split(NEWLINE).map(line => JSON.parse(line) as AuditEvent)
}

async function stateOf(runRoot: string): Promise<GuardState> {
  return JSON.parse(await readFile(join(runRoot, 'tasks.json'), 'utf8')) as GuardState
}

interface FallbackHarness {
  readonly selects: ModelRoute[]
  readonly records: { readonly from?: ModelRoute, readonly to: ModelRoute, readonly reason: string, readonly at: number }[]
  readonly notes: string[]
  readonly handler: RequestHandler
}

function fallbackHarness(options: {
  readonly current?: ModelRoute
  readonly fallback?: ModelRoute
  readonly enabled?: boolean
}): FallbackHarness {
  const selects: ModelRoute[] = []
  const records: { readonly from?: ModelRoute, readonly to: ModelRoute, readonly reason: string, readonly at: number }[] = []
  const notes: string[] = []
  const handlers: Record<string, RequestHandler> = {}
  const agent = { model: { select: (route: ModelRoute) => { selects.push(route) } } }
  const agentCtx = {
    on(name: string, handler: RequestHandler) { handlers[name] = handler; return () => undefined },
  }
  installExecutorFallback(agentCtx as never, agent as never, {
    fallback: () => options.fallback,
    current: () => options.current,
    ...(options.enabled === undefined ? {} : { enabled: () => options.enabled === true }),
    record: input => { records.push(input) },
    note: input => { notes.push(input.code + ':' + input.why) },
  })
  const handler = handlers['agent/request-error']
  assert.equal(typeof handler, 'function', 'installExecutorFallback 必须注册 agent/request-error')
  return { selects, records, notes, handler: handler! }
}

async function fireRequestError(handler: RequestHandler, code: string, turn = 1, step = 1): Promise<{ readonly outcome: unknown, readonly nextCalls: number }> {
  let nextCalls = 0
  const outcome = await handler(
    { provider: 'exec-p', turn, step, failure: { code, message: code + ' from exec-p' } },
    async () => { nextCalls += 1; return undefined },
  )
  return { outcome, nextCalls }
}

interface MountedSupervisor {
  readonly selects: ModelRoute[]
  readonly goalCalls: Record<string, number>
  readonly fire: (code: string) => Promise<{ readonly outcome: unknown, readonly nextCalls: number }>
}

async function mountSupervisor(cwd: string, runId: string): Promise<MountedSupervisor> {
  const sessionId = 'u20-exec-' + runId
  sessions.push(sessionId)
  const handlers: Record<string, RequestHandler> = {}
  const selects: ModelRoute[] = []
  const goalCalls: Record<string, number> = { ...ZERO_GOAL_CALLS }
  const agent = { id: sessionId, model: { select: (route: ModelRoute) => { selects.push(route) } } }
  const agentCtx = {
    get: () => undefined,
    on(name: string, handler: RequestHandler) { handlers[name] = handler; return () => undefined },
  }
  const ctx = {
    get(name: string) {
      if (name !== 'goals') return undefined
      return {
        get: () => { goalCalls.get += 1; return undefined },
        create: () => { goalCalls.create += 1 },
        edit: () => { goalCalls.edit += 1; return undefined },
        resume: () => { goalCalls.resume += 1 },
        complete: () => { goalCalls.complete += 1 },
        block: () => { goalCalls.block += 1 },
      }
    },
  }
  await attachSupervisor({
    ctx: ctx as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId,
    cwd,
    mirrorProbeMs: 50,
  })
  const handler = handlers['agent/request-error']
  assert.equal(typeof handler, 'function', 'attachSupervisor 必须注册 agent/request-error')
  return {
    selects,
    goalCalls,
    fire: async (code: string) => await fireRequestError(handler!, code),
  }
}

async function preparedFallbackRun(cwd: string): Promise<PreparedRun> {
  const run = await prepareGuardRun(cwd, {
    goal: '把执行断流修好',
    acceptance: '所有任务 DONE',
    discipline: '主会话只规划/分派/审查',
    tasks: 'T1 | 状态落盘 | 文件存在',
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    executor: PRIMARY,
    executorFallback: FALLBACK,
  })
  return { runId: run.runId, root: run.root }
}

describe('A4 · 执行模型 429/5xx 断流（自动回退且不 disarm）', () => {
  test('RATE_LIMIT：installExecutorFallback 切到 fallback、返回 retry、不调用 next', async () => {
    const harness = fallbackHarness({ current: PRIMARY, fallback: FALLBACK })
    const fired = await fireRequestError(harness.handler, 'RATE_LIMIT', 2, 7)
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0, '切换成功时绝不调用 next()：那会把失败变成终态')
    assert.deepEqual(harness.selects, [FALLBACK], 'model.select 必须拿到完整回退路由（含 reasoningEffort）')
    assert.equal(harness.records.length, 1)
    assert.deepEqual(harness.records[0]?.from, PRIMARY)
    assert.deepEqual(harness.records[0]?.to, FALLBACK)
    assert.equal(harness.records[0]?.reason, '自动回退：RATE_LIMIT')
    assert.equal(harness.notes.length, 0, '切换成功不该留下交还宿主的审计行')

    // 同一 (turn, step) 再失败：防乒乓，只记录不再切换。
    const again = await fireRequestError(harness.handler, 'RATE_LIMIT', 2, 7)
    assert.deepEqual(again.outcome, undefined)
    assert.equal(again.nextCalls, 1)
    assert.deepEqual(harness.selects, [FALLBACK])
    assert.ok((harness.notes[0] ?? '').includes('RATE_LIMIT'), harness.notes.join(' | '))
  })

  test('HTTP_503 同样是断流：落盘 executor.switched 且 goal 服务零调用', async () => {
    const cwd = await workspace()
    const run = await preparedFallbackRun(cwd)
    const mount = await mountSupervisor(cwd, run.runId)
    const fired = await mount.fire('HTTP_503')
    assert.deepEqual(fired.outcome, { kind: 'retry' })
    assert.equal(fired.nextCalls, 0)
    assert.deepEqual(mount.selects, [FALLBACK])

    const switched = (await eventsOf(run.root)).filter(event => event.type === 'executor.switched')
    assert.equal(switched.length, 1, 'executor.switched 必须真实落盘')
    assert.equal(switched[0]?.from, 'exec-p/exec-m')
    assert.equal(switched[0]?.to, 'exec-alt-p/exec-alt-m (low)')
    assert.equal(switched[0]?.reason, '自动回退：HTTP_503')

    const state = await stateOf(run.root)
    assert.equal(state.status, 'active', '断流不许 disarm / block 整条 run')
    assert.deepEqual(state.activeExecutor, FALLBACK)
    assert.deepEqual(mount.goalCalls, ZERO_GOAL_CALLS, 'goal 的 block/complete/disarm 一次都不许被调用')
  })

  test('反向：AUTH 不可切换，必须交还宿主并留审计行', async () => {
    const cwd = await workspace()
    const run = await preparedFallbackRun(cwd)
    const mount = await mountSupervisor(cwd, run.runId)
    const fired = await mount.fire('AUTH')
    assert.equal(fired.nextCalls, 1, 'AUTH 换个模型也修不好，必须交还宿主')
    assert.deepEqual(fired.outcome, undefined)
    assert.deepEqual(mount.selects, [])
    const events = await eventsOf(run.root)
    assert.equal(events.filter(event => event.type === 'executor.switched').length, 0)
    const audit = events.filter(event => event.type === 'setup.failed' && event.step === 'executor-fallback')
    assert.equal(audit.length, 1)
    assert.ok((audit[0]?.message ?? '').includes('AUTH'), audit[0]?.message ?? '')
    assert.equal((await stateOf(run.root)).activeExecutor, undefined)
    assert.deepEqual(mount.goalCalls, ZERO_GOAL_CALLS)
  })
})

/* -------------------------------------------------------------------------
 * A5 · 进程重启 + 上下文压缩：L1 冻结卡与 L2 台账都必须从磁盘重建
 * ------------------------------------------------------------------------- */

function homeCtx(home: string) {
  return {
    get(name: string) {
      if (name !== 'dshHomePath') return undefined
      return (...segments: string[]) => join(home, ...segments)
    },
  }
}

function textOf(contribution: Contribution | undefined): string {
  if (contribution === undefined) return ''
  return typeof contribution.text === 'function' ? contribution.text() : contribution.text
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

describe('A5 · 进程重启 + 上下文压缩（冷启不失忆）', () => {
  test('L1：agent/created 重放后冻结卡 + Side-Eval/request-error/turn-stopping 全部重建', async () => {
    const home = await homeDir()
    const cwd = await workspace()
    const sessionId = 'session-anchor-u20-l1'
    sessions.push(sessionId, 'session-anchor-u20-empty')

    const store = createRedlineAnchorStore(homeCtx(home))
    await store.write(buildAnchorRecord({
      sessionId,
      goal: '深色模式改造不漂移',
      acceptance: '375/430 无横向溢出；深色对比度达标',
      discipline: '出错先修正并复验，再继续原目标',
      cwd,
      now: 1_700_000_000_000,
    }))

    const harness = guardHarness()
    const watch = guardWatcher({ dshHomePath: homeCtx(home).get('dshHomePath') })
    await watch.fireCreated({ id: sessionId, session: { header: { cwd } }, ctx: harness.ctx })

    assert.deepEqual(harness.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME], '冻结卡必须重建为 section')
    assert.equal(harness.sections[0]?.order, RUNTIME_ANCHOR_ORDER)
    assert.deepEqual(harness.contexts, [])
    assert.equal(harness.hooks['session/event']?.length, 1)
    assert.equal(harness.hooks['agent/request-error']?.length, 1)
    assert.equal(harness.hooks['agent/turn-stopping']?.length, 1)

    const first = textOf(harness.sections[0])
    assert.ok(first.startsWith('目标：深色模式改造不漂移'), first)
    assert.ok(first.includes('验收：375/430 无横向溢出；深色对比度达标'), first)
    assert.ok(first.includes('纪律：出错先修正并复验，再继续原目标'), first)
    // 压缩后宿主会重建提示词：同一个回调必须给出逐字节一致的文本。
    const second = textOf(harness.sections[0])
    assert.equal(bytesOf(first), bytesOf(second))
    assert.equal(first, second, '压缩后重渲染必须字节一致')

    // 反向：插件前缀但没有卡片的会话零挂载。
    const empty = guardHarness()
    await watch.fireCreated({ id: 'session-anchor-u20-empty', session: { header: { cwd } }, ctx: empty.ctx })
    assert.deepEqual(empty.sections, [])
    assert.deepEqual(empty.contexts, [])
    assert.deepEqual(empty.hooks, {})
  })

  test('L2：legacy 台账冷启重建 anchor/state，压缩后回调重渲染字节一致', async () => {
    const cwd = await workspace()
    const sessionId = 'u20-cold-l2'
    sessions.push(sessionId)
    const prepared = await prepareGuardRun(cwd, {
      goal: '把目标漂移修好',
      acceptance: '所有任务 DONE 且证据完整',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 状态落盘 | 文件存在',
      probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'a.ts' }, enabled: true }],
    })
    assert.equal(prepared.storageMode, 'legacy-docs', '不带 dshHome 的台账就是历史 docs/guard 布局')
    await bindSession(prepared.root, sessionId)

    const harness = guardHarness()
    const watch = guardWatcher()
    await watch.fireCreated({ id: sessionId, session: { header: { cwd } }, ctx: harness.ctx })

    assert.deepEqual(harness.contexts.map(item => item.name), [SUPERVISOR_ANCHOR_STATE])
    assert.deepEqual(harness.sections.map(item => item.name), [RUNTIME_ANCHOR_NAME])
    assert.equal(harness.hooks['agent/pre-step']?.length, 1)
    assert.equal(harness.hooks['agent/turn-stopping']?.length, 1)
    assert.equal(harness.hooks['agent/request-error']?.length, 1)
    assert.equal(harness.hooks['session/event']?.length, 1)

    const anchor = textOf(harness.contexts[0])
    assert.ok(anchor.includes('目标守卫'), anchor)
    assert.ok(anchor.includes(prepared.runId), anchor)
    assert.ok(anchor.includes('T1'), anchor)
    const card = textOf(harness.sections[0])
    assert.ok(card.startsWith('目标：'), card)
    assert.ok(card.includes('验收：') && card.includes('纪律：'), card)

    const attached = attachedSupervisorFor(sessionId, prepared.runId)
    assert.ok(attached !== undefined, '冷启 attach 必须留下可查询的挂载')
    assert.equal(attached.state.runId, prepared.runId)
    assert.equal(attached.state.status, 'active')
    assert.deepEqual(attached.state.tasks.map(item => item.id), ['T1'], '冷启必须从 tasks.json 重建任务表')
    assert.equal(attached.state.tasks[0]?.acceptance.length, 1, '冷启的验收条件必须来自台账，不是空壳')

    // 压缩后：同两个回调再渲染一次，必须逐字节一致（否则每次压缩都换一份目标）。
    assert.equal(textOf(harness.contexts[0]), anchor, 'state 回调重渲染字节一致')
    assert.equal(textOf(harness.sections[0]), card, '冻结卡回调重渲染字节一致')
  })
})

/* -------------------------------------------------------------------------
 * A6 · 大文件截断漏读 + 旁路超时降级（主线 0 中断）
 * ------------------------------------------------------------------------- */

function event(type: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { type, seq: 1, time: 1_000, data }
}

function truncatedEnvelope(path: string, start: number, end: number, total: number): string {
  const body = Array.from({ length: end - start + 1 }, (_item, index) => String(start + index) + ': line ' + String(start + index))
  return linesOf([
    '<path>' + path + '</path>',
    '<type>file</type>',
    '<content>',
    ...body,
    '',
    '(Showing lines ' + String(start) + '-' + String(end) + ' of ' + String(total) + '. Use offset=' + String(end + 1) + ' to continue.)',
    '</content>',
  ])
}

function completeEnvelope(path: string, total: number): string {
  return linesOf([
    '<path>' + path + '</path>',
    '<type>file</type>',
    '<content>',
    '1: line 1',
    '2: line 2',
    '',
    '(End of file - total ' + String(total) + ' lines)',
    '</content>',
  ])
}

function toolResultEvent(callId: string, text: string): Record<string, unknown> {
  return event('tool/result', {
    message: { role: 'tool', content: [{ type: 'text', text, toolCallId: callId }] },
  })
}

function feedSixSteps(controller: SideEvalController): void {
  controller.observe(event('turn/start', { turn: 1 }))
  for (let index = 0; index < 6; index += 1) controller.observe(event('step/start', { turn: 1, step: index + 1 }))
}

interface CapturedSideEvalEvent {
  readonly type: string
  readonly reason?: string
  readonly code?: string
  readonly failure?: string
  readonly delivered?: boolean
  readonly model?: string
}

describe('A6 · 截断漏读与旁路超时（只降级，不拖死主线）', () => {
  test('截断读取后未补读就 edit：收到含真实文件路径的补读提醒', () => {
    const controller = new SideEvalController()
    const seen: SideEvalNudge[] = []
    controller.onNudge(nudge => { seen.push(nudge) })
    controller.observe(event('turn/start', { turn: 1 }))
    controller.observe(event('step/start', { turn: 1, step: 1 }))
    controller.observe(event('tool/call', {
      callId: 'r1', name: 'read', arguments: { file_path: 'src/big.ts', offset: 1, limit: 200 },
    }))
    controller.observe(toolResultEvent('r1', truncatedEnvelope('src/big.ts', 1, 200, 5_000)))
    assert.equal(seen.length, 0, '刚读完那一刻还不该打扰主线')
    assert.equal(controller.snapshot().truncatedReads.length, 1)

    controller.observe(event('step/start', { turn: 1, step: 2 }))
    controller.observe(event('tool/call', { callId: 'e1', name: 'edit', arguments: { file_path: 'src/big.ts' } }))
    assert.equal(seen.length, 1, '未补读就编辑必须当场提醒')
    const nudge = seen[0]
    assert.equal(nudge?.rule, 'truncated-read')
    assert.ok((nudge?.message ?? '').startsWith('<supervisor_nudge>'))
    assert.ok((nudge?.message ?? '').endsWith('</supervisor_nudge>'))
    assert.ok((nudge?.text ?? '').includes('src/big.ts'), nudge?.text ?? '')
    assert.ok((nudge?.text ?? '').includes('截断'), nudge?.text ?? '')
    assert.ok((nudge?.fingerprint ?? '').includes('src/big.ts'), nudge?.fingerprint ?? '')

    // 反向：读到 EOF 之后再编辑不提醒（提醒只针对真的漏读）。
    const complete = new SideEvalController()
    const completeSeen: SideEvalNudge[] = []
    complete.onNudge(nudge => { completeSeen.push(nudge) })
    complete.observe(event('turn/start', { turn: 1 }))
    complete.observe(event('step/start', { turn: 1, step: 1 }))
    complete.observe(event('tool/call', {
      callId: 'r2', name: 'read', arguments: { file_path: 'src/small.ts', offset: 1, limit: 200 },
    }))
    complete.observe(toolResultEvent('r2', completeEnvelope('src/small.ts', 2)))
    assert.equal(complete.snapshot().truncatedReads.length, 0)
    complete.observe(event('step/start', { turn: 1, step: 2 }))
    complete.observe(event('tool/call', { callId: 'e2', name: 'edit', arguments: { file_path: 'src/small.ts' } }))
    assert.equal(completeSeen.length, 0, '完整读过的文件不该被反复提醒')
  })

  test('旁路 LLM 永不返回：40ms 超时只记 side_eval.skipped，主线零中断零 inject', async () => {
    const events: CapturedSideEvalEvent[] = []
    const injected: string[] = []
    const calls: unknown[] = []
    const controller = new SideEvalController({
      llm: {
        prepareCall: async (config: Record<string, unknown>) => ({
          config,
          stream: (options: Record<string, unknown>) => {
            calls.push(options)
            const signal = options.signal
            return (async function* () {
              await new Promise<void>((_resolve, reject) => {
                if (signal instanceof AbortSignal) {
                  if (signal.aborted) { reject(new Error('aborted')); return }
                  signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
                }
              })
            })()
          },
        }),
        routes: [{ provider: 'side-p', model: 'side-m' }],
      },
      frozenCard: {
        goal: FROZEN_GOAL,
        acceptance: FROZEN_ACCEPTANCE,
        discipline: FROZEN_DISCIPLINE,
        goalHash: 'hash-u20',
      },
      deliver: (message: string) => { injected.push(message) },
      onEvent: (item: CapturedSideEvalEvent) => { events.push(item) },
      cooldownMs: 0,
      triggerSteps: 6,
      idleTimeoutMs: 10_000,
      totalTimeoutMs: 40,
    })

    const startedAt = Date.now()
    feedSixSteps(controller)
    const observeElapsed = Date.now() - startedAt
    assert.ok(observeElapsed < 500, 'observe 必须在 <500ms 内返回：' + String(observeElapsed) + 'ms')

    await settle(() => events.some(item => item.type === 'side_eval.skipped'))
    // 判官内核共两步尝试（JUDGE_MAX_ATTEMPTS=2），每次都在 totalTimeoutMs 后放弃。
    assert.ok(calls.length >= 1, '旁路确实发起过调用：' + String(calls.length))
    const skipped = events.find(item => item.type === 'side_eval.skipped')
    assert.ok(skipped !== undefined, '超时必须降级成 side_eval.skipped')
    assert.equal(skipped?.type, 'side_eval.skipped')
    assert.equal(skipped?.code, 'TIMEOUT')
    assert.ok((skipped?.failure ?? '').includes('调用超时'), skipped?.failure ?? '')
    assert.equal(events.some(item => item.type === 'side_eval.done'), false, '超时绝不是判定')
    assert.equal(events.some(item => item.type === 'side_eval.nudge'), false)
    assert.equal(injected.length, 0, '旁路超时零 inject')
    assert.equal(controller.evalUnavailableStreak, 0, '旁路故障永不计入主评估器不可用计数')
  })
})

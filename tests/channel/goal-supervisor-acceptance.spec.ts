import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  judgeWithTools, readToolsForJudge, routeLabel,
  type JudgeToolLoopInput, type JudgeToolLoopResult, type ReadTools,
} from '../../src/host/goal-supervisor/evaluator'
import type { PrepareJudgeCall } from '../../src/host/goal-supervisor/judge-runtime'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask, type ModelRoute } from '../../src/host/goal-supervisor/schema'
import { findJsonObject } from '../../src/shared/redline-json'

/**
 * The acceptance judge's tool loop (`evaluator.ts`).
 *
 * Every case here is a REQUIREMENT, not a restatement of the code:
 *
 *   R1 the loop has no step ceiling — only the process clock bounds it;
 *   R2 a tool result is returned whole — no line, byte or hit ceiling;
 *   R3 the safety boundaries survive the removed ceilings: scope escape,
 *     sensitive files and binaries are still refused with zero content;
 *   R4 an undecodable reply is never a pass, whatever the route chain;
 *   R5 routes are tried in order and the answering one is named;
 *   R6 `read_git_diff` really runs git and reads a task's own scope;
 *   R7 an absent file is "missing", never a fake permission refusal;
 *   R8 an absent workspace degrades to no tools instead of guessing a root.
 *
 * The judge is driven through the REAL `judgeWithTools` / `readToolsForJudge`
 * with a fake `prepareCall` that only speaks the DSH chunk protocol — no test
 * mocks the logic under test.
 */

const run = promisify(execFile)

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function workspace(prefix = 'acceptance-judge-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** One task whose scope a case can name. */
function task(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1', title: '落盘', status: 'IN_PROGRESS', scope: ['src/**'], dependsOn: [],
    acceptance: ['验收行存在'], probes: ['P1'], requiredProbes: ['P1'],
    probeResults: { P1: { result: 'pass', at: 1 } }, evidence: [], attempts: [],
    scopeApprovedCount: 0, baselineDirty: {}, ...overrides,
  }
}

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId: '20261208-acceptance', goal: '目标', acceptance: '验收',
    discipline: '纪律', goalHash: 'hash-1', tasks: [task()], activeTaskIds: ['T1'], parallel: 1,
    enforcement: 'warn-only', worktree: { enabled: false }, milestoneEvery: 3, status: 'active',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

/** The verdict shape the milestone panel decodes; the loop itself is generic. */
interface Verdict {
  readonly verdict: string
  readonly reasons: readonly string[]
}

/**
 * What the judge must produce for a case: a decodable object.
 *
 * Uses the SAME extractor the milestone panel uses (`findJsonObject`), so a
 * chatty reply is a decode concern here exactly as it is in production.
 */
function decodeVerdict(text: string): Verdict | null {
  const value = findJsonObject(text, obj => obj.verdict === 'pass' || obj.verdict === 'fail' || obj.verdict === 'insufficient')
  if (value === null) return null
  const verdict = value.verdict
  if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'insufficient') return null
  return {
    verdict,
    reasons: Array.isArray(value.reasons) ? value.reasons.filter((item): item is string => typeof item === 'string') : [],
  }
}

const ANSWER_PASS = JSON.stringify({ verdict: 'pass', reasons: ['已核对真实 diff'] })

type Chunk = Record<string, unknown>

function textChunks(text: string): Chunk[] {
  return [
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

interface ToolCallSpec { readonly id: string; readonly name: string; readonly args: unknown }

function toolChunks(calls: readonly ToolCallSpec[]): Chunk[] {
  const chunks: Chunk[] = []
  calls.forEach((call, offset) => {
    const index = offset + 1
    const args = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: args },
      { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: args } },
    )
  })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

/**
 * A reply carrying prose AND tool calls.
 *
 * Some models emit a draft verdict together with a request for evidence. The
 * tool call wins: answering from the draft would be a pass nobody verified.
 */
function mixedChunks(text: string, calls: readonly ToolCallSpec[]): Chunk[] {
  const chunks: Chunk[] = [
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
  calls.forEach((call, offset) => {
    const index = offset + 1
    const args = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: args },
      { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: args } },
    )
  })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

interface FakeBlock { readonly type?: string; readonly text?: string }
interface FakeMessage { readonly role?: string; readonly content?: readonly FakeBlock[] }

interface SeenCall {
  readonly index: number
  readonly provider: string
  readonly model: string
  readonly system: string
  readonly tools: readonly { readonly name: string }[]
  readonly messages: readonly FakeMessage[]
}

/** A `prepareCall` that replays one scripted chunk list per call. */
function fakeJudge(script: (call: SeenCall) => Chunk[] | Error): {
  prepareCall: PrepareJudgeCall
  calls: SeenCall[]
} {
  const calls: SeenCall[] = []
  const prepareCall: PrepareJudgeCall = async (config) => {
    const base: Omit<SeenCall, 'index' | 'system' | 'tools' | 'messages'> = {
      provider: String(config.provider ?? ''),
      model: String(config.model ?? ''),
    }
    return {
      config: { ...config, temperature: 0 },
      stream: (options: {
        readonly messages?: readonly FakeMessage[]
        readonly tools?: readonly { readonly name: string }[]
        readonly system?: string
      }) => {
        const call: SeenCall = {
          index: calls.length,
          ...base,
          system: options.system ?? '',
          tools: options.tools ?? [],
          messages: options.messages ?? [],
        }
        calls.push(call)
        const produced = script(call)
        if (produced instanceof Error) {
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '' }
            throw produced
          })()
        }
        return (async function* () { for (const chunk of produced) yield chunk })()
      },
    }
  }
  return { prepareCall, calls }
}

/** All tool-result text handed back to the model, in order. */
function toolTexts(call: SeenCall | undefined): string {
  if (call === undefined) return ''
  return call.messages
    .filter(message => message.role === 'tool')
    .map(message => (message.content ?? []).map(block => block.text ?? '').join(''))
    .join('\n---\n')
}

const MESSAGES = [createUserMessage({ content: [{ type: 'text', text: '请验收本批' }], source: { kind: 'user' } })]

const ROUTE: ModelRoute = { provider: 'p', model: 'm' }

function inputFor(
  prepareCall: PrepareJudgeCall,
  tools: ReadTools | undefined,
  options: {
    routes?: readonly ModelRoute[]
    decode?: (text: string) => Verdict | null
    totalTimeoutMs?: number
    idleTimeoutMs?: number
  } = {},
): JudgeToolLoopInput<Verdict> {
  return {
    prepareCall,
    routes: options.routes ?? [ROUTE],
    system: 'SYSTEM',
    messages: MESSAGES,
    ...(tools === undefined ? {} : { tools }),
    decode: options.decode ?? decodeVerdict,
    unparseableMessage: '验收返回了不可解析的结果',
    idleTimeoutMs: options.idleTimeoutMs ?? 5_000,
    totalTimeoutMs: options.totalTimeoutMs ?? 30_000,
  }
}

async function toolsFor(
  root: string,
  tasks: readonly GuardTask[],
  options: { evidenceRoot?: string } = {},
): Promise<ReadTools | undefined> {
  return await readToolsForJudge(
    { get: () => undefined },
    { model: { current: () => ({ provider: 'p', model: 'm' }) } },
    state({ tasks, worktree: { enabled: false } }),
    { workspaceRoot: root, ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }), tasks },
  )
}

function assertOk<T>(result: JudgeToolLoopResult<T>): Extract<JudgeToolLoopResult<T>, { ok: true }> {
  assert.equal(result.ok, true, result.ok ? '' : `expected ok, got failure: ${result.failure}`)
  return result as Extract<JudgeToolLoopResult<T>, { ok: true }>
}

/* ------------------------------------------------------------------------- *
 * R1 · no step ceiling
 * ------------------------------------------------------------------------- */

describe('judgeWithTools · the only limit is the process clock', () => {
  test('R1: a judge keeps calling tools past step 4 and still answers', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/a.ts'), 'export const A = 1\n', 'utf8')
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    // Steps 1-5 each ask for one more read; step 6 answers. The old loop stopped
    // at three tool steps and handed off without the evidence it just asked for.
    const { prepareCall, calls } = fakeJudge(call => (call.index < 5
      ? toolChunks([{ id: `c${String(call.index)}`, name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 1 } }])
      : textChunks(ANSWER_PASS)))

    const result = assertOk(await judgeWithTools(inputFor(prepareCall, tools)))
    assert.equal(result.value.verdict, 'pass')
    assert.ok(result.toolSteps >= 5, `5 次工具调用必须全部执行，实际 toolSteps=${String(result.toolSteps)}`)
    assert.equal(calls.length, 6, '5 步工具 + 1 步终判')
    for (const call of calls) {
      assert.deepEqual(
        call.tools.map(tool => tool.name).sort(),
        ['read_file_range', 'read_git_diff', 'read_probe_log', 'search_in_scope'],
        '每一步都必须仍声明全部四个只读工具',
      )
    }
    assert.match(toolTexts(calls[1]), /1\| export const A = 1/)
  })

  test('R1-negative: an endless tool loop is stopped by the process clock, never by a step count', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/a.ts'), 'export const A = 1\n', 'utf8')
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => toolChunks([
      { id: `c${String(call.index)}`, name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 1 } },
    ]))
    const result = await judgeWithTools(inputFor(prepareCall, tools, { totalTimeoutMs: 120 }))
    assert.equal(result.ok, false)
    assert.equal(result.ok ? undefined : result.code, 'TIMEOUT')
    assert.match(result.ok ? '' : result.failure, /预算|超时/)
    assert.ok(calls.length > 3, `进程预算内必须跑过 3 步以上，实际 ${String(calls.length)} 步`)
  })

  test('R1-negative: with no tools available a tool-call reply is a failure, not an infinite loop', async () => {
    const { prepareCall, calls } = fakeJudge(() => toolChunks([
      { id: 'c1', name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 1 } },
    ]))
    const result = await judgeWithTools(inputFor(prepareCall, undefined))
    assert.equal(result.ok, false)
    assert.equal(result.ok ? undefined : result.code, 'UNPARSEABLE')
    assert.equal(calls.length, 1, '无工具时必须单步结束')
    assert.deepEqual(calls[0]?.tools, [], '无工具调用时不得声明任何工具')
  })

  test('R1-negative: a hung git is killed at the process deadline instead of hanging the judge', async () => {
    const root = await workspace()
    const bin = await workspace('acceptance-bin-')
    const fakeGit = join(bin, 'git')
    // `exec` makes the shell hand its pid to `sleep`, so the kill lands on the
    // process that is actually sleeping.
    await writeFile(fakeGit, '#!/bin/sh\nexec sleep 30\n', 'utf8')
    await chmod(fakeGit, 0o755)
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`
    try {
      const { prepareCall } = fakeJudge(call => (call.index === 0
        ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T1' } }])
        : textChunks(ANSWER_PASS)))
      const startedAt = Date.now()
      const result = await judgeWithTools(inputFor(prepareCall, tools, { totalTimeoutMs: 700 }))
      const elapsed = Date.now() - startedAt
      assert.equal(result.ok, false)
      assert.equal(result.ok ? undefined : result.code, 'TIMEOUT')
      assert.ok(elapsed < 5_000, `a hung git must be killed by the process clock, elapsed ${String(elapsed)} ms`)
    } finally {
      process.env.PATH = previousPath
    }
  })
})

/* ------------------------------------------------------------------------- *
 * R2 · results are returned whole
 * ------------------------------------------------------------------------- */

describe('judgeWithTools · tool results are not clipped', () => {
  test('R2: read_file_range returns line 200 of a 200-line file (the old 120-line cap dropped it)', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    const rows = Array.from({ length: 200 }, (_unused, index) => `line ${String(index + 1)}`)
    await writeFile(join(root, 'src/long.ts'), `${rows.join('\n')}\n`, 'utf8')
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'src/long.ts', startLine: 1, endLine: 200 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /200\| line 200/, '第 200 行必须在返回内容里')
    assert.match(fed, /1\| line 1/)
    assert.doesNotMatch(fed, /单次最多/, '不得再出现行数上限说明')
  })

  test('R2: search_in_scope returns every hit past 30 (the old cap sliced at 30)', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    const rows = Array.from({ length: 40 }, (_unused, index) => `const HIT_MARKER_${String(index + 1)} = ${String(index + 1)}`)
    await writeFile(join(root, 'src/hits.ts'), `${rows.join('\n')}\n`, 'utf8')
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'HIT_MARKER_' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.doesNotMatch(fed, /已截断/, '不得再有命中上限截断')
    for (let index = 1; index <= 40; index += 1) {
      assert.match(fed, new RegExp(`HIT_MARKER_${String(index)}\\b`), `第 ${String(index)} 条命中必须返回`)
    }
    assert.match(fed, /命中 40 条/)
  })

  test('R2: read_probe_log tailLines returns exactly the last N lines', async () => {
    const root = await workspace()
    const runRoot = join(root, '.guard/runs/20261208-acceptance')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    const lines = Array.from({ length: 10 }, (_unused, index) => `L${String(index + 1)}`)
    await writeFile(join(runRoot, 'tasks/T1/evidence/P1-run.log'), lines.join('\n'), 'utf8')
    const tools = await toolsFor(root, [task()], { evidenceRoot: runRoot })

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_probe_log', args: { probeId: 'P1', tailLines: 3 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /T1\/P1-run\.log:8-10/, 'three lines means lines 8..10, not 7..10')
    assert.match(fed, /8\| L8/)
    assert.match(fed, /10\| L10/)
    assert.doesNotMatch(fed, /7\| L7/, 'the off-by-one added one extra line')
  })
})

/* ------------------------------------------------------------------------- *
 * R3 · the safety boundaries survive
 * ------------------------------------------------------------------------- */

describe('judgeWithTools · refusals stay hard', () => {
  test('R3: ../ traversal outside the workspace is refused with zero content', async () => {
    const root = await workspace()
    const sibling = await workspace('acceptance-outside-')
    await writeFile(join(sibling, 'secret.txt'), 'OUTSIDE_SECRET\n', 'utf8')
    const escaping = `../${sibling.split('/').at(-1) ?? 'x'}/secret.txt`
    const tools = await toolsFor(root, [task({ scope: ['**'] })])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: escaping, startLine: 1, endLine: 3 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('OUTSIDE_SECRET'), '拒绝必须零内容泄漏')
  })

  test('R3: .env is refused even when the whole workspace is in scope', async () => {
    const root = await workspace()
    await writeFile(join(root, '.env'), 'SUPER_SECRET_TOKEN=do-not-leak\n', 'utf8')
    const tools = await toolsFor(root, [task({ scope: ['**'] })])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: '.env', startLine: 1, endLine: 5 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /敏感/)
    assert.ok(!fed.includes('do-not-leak'), '拒绝必须零内容泄漏')
  })

  test('R3: a file outside the batch scope is refused', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'other'), { recursive: true })
    await writeFile(join(root, 'other/b.ts'), 'OUT_OF_SCOPE_CONTENT\n', 'utf8')
    const tools = await toolsFor(root, [task()])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'other/b.ts', startLine: 1, endLine: 2 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /scope/)
    assert.ok(!fed.includes('OUT_OF_SCOPE_CONTENT'))
  })

  test('R3: a binary file is refused instead of being decoded', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/bin.dat'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x33]))
    const tools = await toolsFor(root, [task()])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'src/bin.dat', startLine: 1, endLine: 3 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /二进制/)
  })

  test('R7: a genuinely absent file reads as missing, NOT as a permission refusal', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    const tools = await toolsFor(root, [task()])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'src/deleted.ts', startLine: 1, endLine: 3 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /文件不存在/)
    assert.doesNotMatch(fed, /已拒绝/, '缺文件不是权限拒绝，两者必须可区分')
  })

  test('R3: read_probe_log refuses a task outside the batch and never reads its evidence', async () => {
    const root = await workspace()
    const runRoot = join(root, '.guard/runs/20261208-acceptance')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    await mkdir(join(runRoot, 'tasks/T2/evidence'), { recursive: true })
    await writeFile(join(runRoot, 'tasks/T1/evidence/P1-run.log'), 'PROBE_TAIL_OK\n', 'utf8')
    await writeFile(join(runRoot, 'tasks/T2/evidence/P9-run.log'), 'OTHER_TASK_SECRET\n', 'utf8')
    const tools = await toolsFor(root, [task()], { evidenceRoot: runRoot })

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([
        { id: 'c1', name: 'read_probe_log', args: { probeId: 'P1' } },
        { id: 'c2', name: 'read_probe_log', args: { probeId: 'P9', taskId: 'T2' } },
        { id: 'c3', name: 'read_probe_log', args: { probeId: '../../etc/passwd' } },
      ])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /PROBE_TAIL_OK/, '本批任务自己的探针日志必须可读')
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('OTHER_TASK_SECRET'), '批次外的任务 evidence 绝不能读')
    assert.ok(!fed.includes('root:x:'), 'traversal 必须零内容泄漏')
  })

  test('R3: search_in_scope never returns a sensitive file, even with an unrestricted scope', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/only.ts'), 'const PUBLIC_HIT = 1\n', 'utf8')
    // `credentials.json` is NOT hidden, so a real `rg` finds it; only the
    // sensitive-path filter stands between its bytes and the provider.
    await writeFile(join(root, 'credentials.json'), '{"token":"LEAKED_CREDENTIAL"}\n', 'utf8')
    const tools = await toolsFor(root, [task({ scope: [] })])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'HIT|CREDENTIAL' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /命中 1 条/, 'the normal hit still comes back')
    assert.match(fed, /src\/only\.ts:1:/)
    assert.ok(!fed.includes('LEAKED_CREDENTIAL'), 'a sensitive file must never leak through a scan')
  })

  test('R3: a .env search returns 0 hits even when the scan falls back to the Node walk', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'only.ts'), 'const PUBLIC = 1\n', 'utf8')
    await writeFile(join(root, '.env'), 'SUPER_SECRET_TOKEN=do-not-leak\n', 'utf8')
    // `rg` skips hidden files by itself, so force the pure-Node fallback the
    // production code would use on a host without rg: there the filter is the
    // ONLY thing between `.env` and the provider.
    const bin = await workspace('acceptance-rg-')
    const fakeRg = join(bin, 'rg')
    await writeFile(fakeRg, '#!/bin/sh\nexit 2\n', 'utf8')
    await chmod(fakeRg, 0o755)
    const tools = await toolsFor(root, [task({ scope: [] })])

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`
    try {
      const { prepareCall, calls } = fakeJudge(call => (call.index === 0
        ? toolChunks([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'SUPER_SECRET_TOKEN' } }])
        : textChunks(ANSWER_PASS)))
      assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

      const fed = toolTexts(calls[1])
      assert.match(fed, /命中 0 条/)
      assert.ok(!fed.includes('do-not-leak'), '.env content must never reach the judge')
    } finally {
      process.env.PATH = previousPath
    }
  })

  test('R3: an oversized probe log is refused instead of being read into memory', async () => {
    const root = await workspace()
    const runRoot = join(root, '.guard/runs/20261208-acceptance')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    const tooBig = 2 * 1024 * 1024 + 1
    await writeFile(join(runRoot, 'tasks/T1/evidence/P1-big.log'), 'x'.repeat(tooBig), 'utf8')
    const tools = await toolsFor(root, [task()], { evidenceRoot: runRoot })

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_probe_log', args: { probeId: 'P1' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /超过 2097152 B/)
  })
})

/* ------------------------------------------------------------------------- *
 * R4 · an undecodable reply is never a pass
 * ------------------------------------------------------------------------- */

describe('judgeWithTools · decode decides, never the transport', () => {
  test('R4: a reply that never decodes is ok:false, never a pass', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/a.ts'), 'export const A = 1\n', 'utf8')
    const tools = await toolsFor(root, [task()])

    const { prepareCall } = fakeJudge(() => textChunks('我看了一下，应该没问题。'))
    const result = await judgeWithTools(inputFor(prepareCall, tools))
    assert.equal(result.ok, false, '不可解析的回复绝不能变成 pass')
    assert.equal(result.ok ? undefined : result.code, 'UNPARSEABLE')
    assert.equal(result.ok ? undefined : result.failure, '验收返回了不可解析的结果')
  })

  test('R4: a prose-wrapped JSON verdict still decodes (chatty models are not failures)', async () => {
    const chatty = `先看 {"path":"src/a.ts"} 再判断。\n${ANSWER_PASS}`
    const { prepareCall } = fakeJudge(() => textChunks(chatty))
    const result = assertOk(await judgeWithTools(inputFor(prepareCall, undefined)))
    assert.equal(result.value.verdict, 'pass')
  })

  test('R4: a reply that carries a draft verdict AND a tool call runs the tool first', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/a.ts'), 'export const EVIDENCE_BEFORE_VERDICT = true\n', 'utf8')
    const tools = await toolsFor(root, [task()])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? mixedChunks(ANSWER_PASS, [{ id: 'c1', name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 1 } }])
      : textChunks(ANSWER_PASS)))
    const result = assertOk(await judgeWithTools(inputFor(prepareCall, tools)))
    assert.equal(result.value.verdict, 'pass')
    assert.equal(result.toolSteps, 1, '请求了证据就必须先执行工具，不能用草稿判决直接收工')
    assert.equal(calls.length, 2)
    assert.match(toolTexts(calls[1]), /EVIDENCE_BEFORE_VERDICT/, '工具结果必须真的回到模型手里')
  })
})

/* ------------------------------------------------------------------------- *
 * R5 · route order and attribution
 * ------------------------------------------------------------------------- */

describe('judgeWithTools · routes', () => {
  test('R5: an empty first route falls through to the second, which is named', async () => {
    const routes: readonly ModelRoute[] = [
      { provider: 'primary', model: 'm1' },
      { provider: 'fallback', model: 'm2' },
    ]
    const { prepareCall, calls } = fakeJudge(call => (call.provider === 'primary'
      ? textChunks('   ')
      : textChunks(ANSWER_PASS)))
    const result = assertOk(await judgeWithTools(inputFor(prepareCall, undefined, { routes })))
    assert.equal(result.model, routeLabel({ provider: 'fallback', model: 'm2' }))
    assert.equal(result.model, 'fallback/m2')
    assert.equal(calls.length, 2, '第一条空回复后必须换路由，各调用一次')
  })

  test('R5: a thrown transport error also falls through and the second route answers', async () => {
    const routes: readonly ModelRoute[] = [
      { provider: 'primary', model: 'm1' },
      { provider: 'fallback', model: 'm2' },
    ]
    const { prepareCall } = fakeJudge(call => (call.provider === 'primary'
      ? Object.assign(new Error('provider exploded'), { code: 'EMPTY_RESPONSE' })
      : textChunks(ANSWER_PASS)))
    const result = assertOk(await judgeWithTools(inputFor(prepareCall, undefined, { routes })))
    assert.equal(result.model, 'fallback/m2')
  })

  test('R5: every route failing reports the LAST classified failure', async () => {
    const routes: readonly ModelRoute[] = [
      { provider: 'primary', model: 'm1' },
      { provider: 'fallback', model: 'm2' },
    ]
    const { prepareCall } = fakeJudge(call => Object.assign(
      new Error(call.provider === 'primary' ? 'first broke' : 'second broke'),
      { code: call.provider === 'primary' ? 'AUTH' : 'QUOTA' },
    ))
    const result = await judgeWithTools(inputFor(prepareCall, undefined, { routes }))
    assert.equal(result.ok, false)
    assert.equal(result.ok ? undefined : result.code, 'QUOTA')
    assert.match(result.ok ? '' : result.failure, /second broke/)
  })
})

/* ------------------------------------------------------------------------- *
 * R6 · read_git_diff really runs git
 * ------------------------------------------------------------------------- */

async function gitRepo(): Promise<{ dir: string; base: string }> {
  const dir = await workspace('acceptance-git-')
  const git = async (args: readonly string[]): Promise<string> => {
    const { stdout } = await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir })
    return stdout
  }
  await git(['init', '-q', '.'])
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, 'docs'), { recursive: true })
  await writeFile(join(dir, 'src/a.ts'), 'export const A = 1\n', 'utf8')
  await writeFile(join(dir, 'docs/note.md'), '# note\n', 'utf8')
  await git(['add', '-A'])
  await git(['commit', '-qm', 'base'])
  const base = (await git(['rev-parse', 'HEAD'])).trim()
  // Task-scope change and an out-of-scope change, both committed after the base.
  await writeFile(join(dir, 'src/a.ts'), 'export const A = 1\nexport const REDLINE_DIFF_LINE = true\n', 'utf8')
  await writeFile(join(dir, 'docs/note.md'), '# note\nOUT_OF_SCOPE_DIFF_LINE\n', 'utf8')
  await git(['add', '-A'])
  await git(['commit', '-qm', 'task'])
  return { dir, base }
}

describe('read_git_diff · the judge reads the real diff', () => {
  test('R6: it returns the task-scope patch lines of baseCommit..HEAD and filters out-of-scope files', async () => {
    const { dir, base } = await gitRepo()
    const tools = await toolsFor(dir, [task({ scope: ['src/**'], baseCommit: base })])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T1' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /\+export const REDLINE_DIFF_LINE = true/, '任务 scope 内的新增行必须出现')
    assert.match(fed, /git diff/, '必须真的执行了 git diff')
    assert.match(fed, /src\/a\.ts/, '--stat 必须点名改动文件')
    assert.ok(!fed.includes('OUT_OF_SCOPE_DIFF_LINE'), 'scope 外的改动不得出现')
  })

  test('R6-negative: a taskId outside the batch is refused and runs no diff', async () => {
    const { dir, base } = await gitRepo()
    const tools = await toolsFor(dir, [task({ scope: ['src/**'], baseCommit: base })])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T9' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /T9/)
    assert.ok(!fed.includes('REDLINE_DIFF_LINE'))
  })

  test('R6: without a baseCommit the tool reports the working-tree diff of the scope', async () => {
    const { dir } = await gitRepo()
    await writeFile(join(dir, 'src/a.ts'), 'export const A = 1\nexport const REDLINE_DIFF_LINE = true\nexport const WORKTREE_LINE = true\n', 'utf8')
    const tools = await toolsFor(dir, [task({ scope: ['src/**'] })])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T1' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))
    assert.match(toolTexts(calls[1]), /\+export const WORKTREE_LINE = true/, '没有 baseCommit 时必须看工作区改动')
  })

  test('R6-negative: a tracked sensitive path leaks neither its patch nor its --stat line', async () => {
    const { dir, base } = await gitRepo()
    await writeFile(join(dir, 'credentials.json'), '{"token":"LEAKED_CREDENTIAL"}\n', 'utf8')
    await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A'], { cwd: dir })
    await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'secret'], { cwd: dir })
    // Empty scope = unrestricted for the scope check, never for sensitive files.
    const tools = await toolsFor(dir, [task({ scope: [], baseCommit: base })])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T1' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.match(fed, /src\/a\.ts/, 'normal files still show up')
    assert.ok(!fed.includes('LEAKED_CREDENTIAL'), 'the sensitive file body must never reach the judge')
    assert.ok(!fed.includes('credentials.json'), 'the --stat block must not even name the sensitive file')
  })
})

/* ------------------------------------------------------------------------- *
 * R8 · the batch scope is a union, and no workspace means no tools
 * ------------------------------------------------------------------------- */

describe('readToolsForJudge · batch scope', () => {
  test('R8: the scope is the union of the batch, so a sibling task path is readable', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'docs'), { recursive: true })
    await writeFile(join(root, 'docs/note.md'), 'SIBLING_SCOPE_CONTENT\n', 'utf8')
    const batch = [task(), task({ id: 'T2', scope: ['docs/**'] })]
    const tools = await toolsFor(root, batch)
    assert.ok(tools !== undefined)
    assert.deepEqual([...tools.scope].sort(), ['docs/**', 'src/**'])
    assert.deepEqual(tools.tasks.map(item => item.id), ['T1', 'T2'])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'docs/note.md', startLine: 1, endLine: 1 } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))
    assert.match(toolTexts(calls[1]), /SIBLING_SCOPE_CONTENT/)
  })

  test('R8-negative: no workspace at all resolves to undefined instead of a guessed root', async () => {
    const tools = await readToolsForJudge(
      { get: () => undefined },
      { model: { current: () => ({ provider: 'p', model: 'm' }) } },
      state(),
      { workspaceRoot: '', tasks: [task()] },
    )
    assert.equal(tools, undefined)
  })

  test('R8: an empty scope is unrestricted, so a search still covers the workspace', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/only.ts'), 'const UNRESTRICTED_HIT = 1\n', 'utf8')
    const tools = await toolsFor(root, [task({ scope: [] })])
    assert.ok(tools !== undefined)
    assert.deepEqual(tools.scope, [])

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'UNRESTRICTED_HIT' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))
    assert.match(toolTexts(calls[1]), /src\/only\.ts:1:/, '空 scope 不得让检索直接拒绝')
  })
})

/* ------------------------------------------------------------------------- *
 * R9 · the sensitive-path check survives normalization and renames
 * ------------------------------------------------------------------------- */

describe('sensitive paths after resolution and across a rename', () => {
  test('R9-negative: `.env/.` and `src/../.env/.` are refused for read AND search with zero leak', async () => {
    const root = await workspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'only.ts'), 'const PUBLIC = 1\n', 'utf8')
    await writeFile(join(root, '.env'), 'SUPER_SECRET_TOKEN=LEAKED_ENV_VALUE\n', 'utf8')
    // An unrestricted scope: `pathInScope` says yes to everything, so only the
    // resolved sensitive-path check stands between `.env` and the provider.
    const tools = await toolsFor(root, [task({ scope: ['**'] })])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([
        { id: 'c1', name: 'read_file_range', args: { path: '.env/.', startLine: 1, endLine: 5 } },
        { id: 'c2', name: 'read_file_range', args: { path: 'src/../.env/.', startLine: 1, endLine: 5 } },
        { id: 'c3', name: 'search_in_scope', args: { pattern: 'SUPER_SECRET', path: '.env/.' } },
        { id: 'c4', name: 'search_in_scope', args: { pattern: 'SUPER_SECRET' } },
      ])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.equal((fed.match(/已拒绝/g) ?? []).length, 3, 'all three traversals are refused')
    assert.match(fed, /敏感/, 'the refusal names the sensitive-file rule')
    assert.ok(!fed.includes('LEAKED_ENV_VALUE'), 'neither the file nor the scan may leak a byte')
  })

  test('R9-negative: a rename OUT of .env leaks neither the old bytes nor the old path', async () => {
    const dir = await workspace('acceptance-git-')
    const git = async (args: readonly string[]): Promise<string> => (await run('git', [
      '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args,
    ], { cwd: dir })).stdout
    await git(['init', '-q', '.'])
    await mkdir(join(dir, 'docs'), { recursive: true })
    await writeFile(join(dir, '.env'), 'SUPER_SECRET_TOKEN=LEAKED_ENV_VALUE\n', 'utf8')
    await writeFile(join(dir, 'docs/a.md'), 'ORIGINAL_NOTE\n', 'utf8')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'base'])
    const base = (await git(['rev-parse', 'HEAD'])).trim()
    // `git mv` plus an edit: git prints the OLD path in `diff --git a/.env b/...`
    // and the sensitive bytes on the removed lines.
    await git(['mv', '.env', 'notes.txt'])
    await writeFile(join(dir, 'notes.txt'), 'SUPER_SECRET_TOKEN=LEAKED_ENV_VALUE\nNOTE=1\n', 'utf8')
    await git(['mv', 'docs/a.md', 'docs/b.md'])
    await writeFile(join(dir, 'docs/b.md'), 'ORIGINAL_NOTE\nRENAMED_NOTE_LINE\n', 'utf8')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'renames'])
    // Empty scope = unrestricted, so only the sensitivity filter can drop a file.
    const tools = await toolsFor(dir, [task({ scope: [], baseCommit: base })])
    assert.ok(tools !== undefined)

    const { prepareCall, calls } = fakeJudge(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_git_diff', args: { taskId: 'T1' } }])
      : textChunks(ANSWER_PASS)))
    assertOk(await judgeWithTools(inputFor(prepareCall, tools)))

    const fed = toolTexts(calls[1])
    assert.ok(!fed.includes('LEAKED_ENV_VALUE'), 'the old .env bytes must never reach the judge')
    assert.ok(!fed.includes('=> notes.txt'), 'the --stat block must not name the renamed sensitive file')
    assert.match(fed, /\+RENAMED_NOTE_LINE/, 'an innocent rename is still shown in full')
  })
})

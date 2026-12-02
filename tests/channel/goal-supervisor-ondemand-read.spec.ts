import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import { evaluateTask, type EvalCandidate, type EvalOptions } from '../../src/host/goal-supervisor/evaluator'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'
import { makeFixture } from '../fixtures/guard-replay/fixture'
import type { ReplayFixture } from '../fixtures/guard-replay/fixture'
import { replayPipeline } from '../fixtures/guard-replay/replay'
import type { ReplayOutputs } from '../fixtures/guard-replay/replay'

/**
 * U07 — the bounded read-only on-demand evidence loop of the task evaluator.
 *
 * The judge used to receive one static excerpt and could only answer
 * `insufficient` when the acceptance line lived outside it. Contract §4.9 gives
 * it three read-only tools (max 3 steps); §4.10.1 makes `goal_hash` mandatory
 * and gates every `pass` on `goal_alignment === 'aligned'`.
 *
 * Every test drives the REAL `evaluateTask` through a fake `llm.prepareCall`
 * whose stream speaks the DSH chunk protocol (`text-delta` / `tool-call-delta`
 * / `block-end` / `finish`), so the tool loop is exercised end to end.
 */

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u07-ondemand-'))
  roots.push(dir)
  return dir
}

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
    version: GUARD_SCHEMA_VERSION, runId: '20261129-u07', goal: '目标', acceptance: '验收',
    discipline: '纪律', goalHash: 'hash-1', tasks: [task()], activeTaskIds: ['T1'], parallel: 1,
    enforcement: 'warn-only', worktree: { enabled: false }, milestoneEvery: 3, status: 'active',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

const candidate: EvalCandidate = { summary: 'done', tools: ['subagent'], writePaths: ['src/a.ts'], subagents: 1 }
const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }

const PASS = JSON.stringify({
  goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'pass',
  criteria: [{ id: 'c1', status: 'met', why: '证据已核实' }],
  violations: [], missing: [], correction: '', next_action: 'continue',
})
const INSUFFICIENT = JSON.stringify({
  goal_hash: 'hash-1', goal_alignment: 'aligned', verdict: 'insufficient',
  criteria: [], violations: [], missing: ['还缺证据'], correction: '', next_action: 'retry',
})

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

interface FakeBlock { readonly type?: string; readonly text?: string; readonly name?: string; readonly arguments?: string }
interface FakeMessage { readonly role?: string; readonly content?: readonly FakeBlock[] }
interface FakeCall {
  readonly index: number
  readonly messages: readonly FakeMessage[]
  readonly tools: readonly { readonly name: string }[]
  readonly system: string
}

function ctxOf(reply: (call: FakeCall) => Chunk[]): { ctx: { get(name: string): unknown }; calls: FakeCall[] } {
  const calls: FakeCall[] = []
  const ctx = {
    get(name: string): unknown {
      if (name !== 'llm') return undefined
      return {
        prepareCall: async () => ({
          config: { provider: 'p', model: 'm', temperature: 0, maxTokens: 4000 },
          stream: (options: {
            readonly messages?: readonly FakeMessage[]
            readonly tools?: readonly { readonly name: string }[]
            readonly system?: string
          }) => {
            const call: FakeCall = {
              index: calls.length,
              messages: options.messages ?? [],
              tools: options.tools ?? [],
              system: options.system ?? '',
            }
            calls.push(call)
            const chunks = reply(call)
            return (async function* () { for (const chunk of chunks) yield chunk })()
          },
        }),
      }
    },
  }
  return { ctx, calls }
}

/** All tool-result text handed back to the model, in order. */
function toolTexts(call: FakeCall | undefined): string {
  if (call === undefined) return ''
  return call.messages
    .filter(message => message.role === 'tool')
    .map(message => (message.content ?? []).map(block => block.text ?? '').join(''))
    .join('\n---\n')
}

function promptText(call: FakeCall | undefined): string {
  if (call === undefined) return ''
  return call.messages.map(message => (message.content ?? []).map(block => block.text ?? '').join('')).join('\n')
}

/** One tool call, then the judge answers. */
function callThenAnswer(calls: readonly ToolCallSpec[], answer = INSUFFICIENT) {
  return (call: FakeCall): Chunk[] => (call.index === 0 ? toolChunks(calls) : textChunks(answer))
}

/** Merge the (up to three) payload segments into one object for assertions. */
function payloadOf(call: FakeCall | undefined): Record<string, unknown> {
  if (call === undefined) return {}
  return Object.assign({}, ...call.messages
    .filter(message => message.role !== 'tool' && message.role !== 'assistant')
    .map(message => JSON.parse((message.content ?? [])[0]?.text ?? '{}') as Record<string, unknown>))
}

describe('U07 · initial payload budget (contract §4.9)', () => {
  // The real U09 fixture: 16 tracked changes + 100 ignored artefacts + a 30 KB
  // probe transcript + a 5-section declaration. Built once for this file.
  let fixture: ReplayFixture
  let replay: ReplayOutputs
  beforeAll(async () => {
    fixture = await makeFixture()
    replay = await replayPipeline(fixture)
  }, 180_000)
  afterAll(async () => { await fixture.cleanup() })

  test('the real-scale fixture payload fits the 8 KB ceiling and keeps every invariant fact', () => {
    const messages = replay.i6.payloadMessages
    assert.equal(messages.length, 3)
    const bytes = Buffer.byteLength(messages.join('\n'), 'utf8')
    assert.ok(bytes <= 8_192, `真实夹具初始 payload 必须 ≤ 8192 B，实测 ${String(bytes)} B`)
    const payload = messages.join('\n')
    // I6: the newest reply survives whole (its marker sits at the very end).
    assert.match(payload, /U09-LATEST-REPLY-END/)
    // I4: the probe tail summary reaches the judge.
    assert.match(payload, /test result: ok\. 145 passed/)
    // The frozen card identity is never dropped.
    assert.match(payload, /replay-goal-hash/)
    assert.match(payload, /"id":"U09"/)
    // I1/I2: acceptance-named paths and the untracked binary are still visible.
    const namedVisible = fixture.namedTracked.filter(path => payload.includes(path))
    assert.ok(namedVisible.length > 0, '至少一个验收点名文件必须仍在 payload 里')
    assert.match(payload, /shots\/run-12\/step-9\.png/)
    assert.match(payload, /因初始 payload 8 KB 预算/)
  })

  test('a synthetic 16-tracked + 100-ignored candidate is capped with explicit omission markers', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const tracked = Array.from({ length: 16 }, (_unused, index) => `src/guard/replay-${String(index + 3)}.ts`)
    const ignored = Array.from({ length: 100 }, (_unused, index) => `aaa-chrome-profile/cache/asset-${String(index)}.bin`)
    const huge: EvalCandidate = {
      ...candidate,
      summary: 'older round one\n\n---\n\nNEWEST-REPLY-END',
      probes: [{
        id: 'P1', weight: 'heavy', spec: 'command: npm test', result: 'fail', exitCode: 1, outputBytes: 30_000,
        outputExcerpt: `${'head '.repeat(600)}\ntest result: 3 failed`,
      }],
      changedPaths: [...tracked, 'shots/run-12/step-9.png'],
      ignoredScopePaths: ignored,
      diffExcerpt: 'x'.repeat(9_377),
      diffStat: [' src/guard/replay-3.ts | 12 +++'.repeat(1), ...tracked.map(path => ` ${path} | 4 +`), ' shots/run-12/step-9.png (2048 B, untracked)'].join('\n'),
      diffTruncated: tracked.map(path => ({ path, shown: 400, total: 4_000 })),
      notesExcerpt: `${'old line\n'.repeat(200)}## 完成声明\nLATEST-DECLARATION-TAIL`,
    }
    await evaluateTask(ctx as never, agent, state(), task(), huge)
    const payload = JSON.stringify(payloadOf(calls[0]))
    const bytes = Buffer.byteLength(promptText(calls[0]), 'utf8')
    assert.ok(bytes <= 8_192, `合成真实规模 payload 必须 ≤ 8192 B，实测 ${String(bytes)} B`)
    assert.match(payload, /NEWEST-REPLY-END/, '最新回复必须完整保留')
    assert.match(payload, /test result: 3 failed/, '探针尾部汇总必须保留')
    assert.match(payload, /LATEST-DECLARATION-TAIL/, '最新完成声明必须保留')
    assert.match(payload, /shots\/run-12\/step-9\.png/)
    assert.match(payload, /因初始 payload 8 KB 预算/, '收缩必须留显式省略标注')
    assert.match(payload, /diff_excerpt 尾部/)
    assert.match(payload, /probe 输出头部/)
    assert.match(payload, /changed_paths 共/)
  })

  test('the visual witness is shrunk before any textual evidence without falsifying ok to unavailable', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const findings = Array.from({ length: 60 }, (_unused, index) => ({
      criterion: `视觉验收 ${String(index)}`,
      severity: 'info' as const,
      what: 'o'.repeat(160),
    }))
    const witness: EvalCandidate = {
      ...candidate,
      diffExcerpt: '+export function multiply(a: number, b: number) { return a * b }',
      notesExcerpt: '## 完成声明\n已新增 multiply',
      visualWitness: {
        result: 'ok',
        model: 'vision/m',
        findings,
        images: [{ path: 'docs/t4/nav.png', sha256: 'abc123' }],
        artifact: 'visual-1796209461876.json',
      },
    }
    await evaluateTask(
      ctx as never,
      agent,
      state({ visual: { enabled: true } }),
      task(),
      witness,
      { evidenceRoot: '/tmp/run-1' },
    )
    const payload = promptText(calls[0])
    const parsed = payloadOf(calls[0]) as {
      candidate?: { visual_witness?: { result?: string; summary?: string; artifact?: string; findings?: unknown[] } }
    }
    assert.ok(Buffer.byteLength(payload, 'utf8') <= 8_192)
    assert.match(payload, /视觉观察因初始 payload 8 KB 预算省略/)
    assert.equal(parsed.candidate?.visual_witness?.result, 'ok', '预算裁剪绝不能把成功的视觉取证伪造成 unavailable')
    assert.deepEqual(parsed.candidate?.visual_witness?.findings, [])
    assert.match(parsed.candidate?.visual_witness?.summary ?? '', /共 60 条观察/)
    assert.equal(
      parsed.candidate?.visual_witness?.artifact,
      '/tmp/run-1/tasks/T1/evidence/visual-1796209461876.json',
      '裁剪后必须保留可供 read_file_range 补读的完整落盘路径',
    )
    assert.match(payload, /export function multiply/, '文字证据不能被视觉优先收缩挤掉')
    assert.match(payload, /已新增 multiply/)
  })

  test('an originally unavailable visual witness remains unavailable under payload budget shrinking', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const witness: EvalCandidate = {
      ...candidate,
      diffExcerpt: 'x'.repeat(12_000),
      visualWitness: { result: 'unavailable', reason: '模型不支持图片输入', images: [] },
    }
    await evaluateTask(ctx as never, agent, state({ visual: { enabled: true } }), task(), witness)
    const parsed = payloadOf(calls[0]) as {
      candidate?: { visual_witness?: { result?: string; reason?: string } }
    }
    assert.equal(parsed.candidate?.visual_witness?.result, 'unavailable')
    assert.equal(parsed.candidate?.visual_witness?.reason, '模型不支持图片输入')
  })

  test('a frozen card larger than the ceiling is sent whole rather than falsified', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const hugeAcceptance = 'A'.repeat(10_000)
    const heavyState = state({ acceptance: hugeAcceptance, discipline: 'D'.repeat(500) })
    const heavyTask = task({ acceptance: ['必须逐条核对这个巨大的验收条目'], scope: ['src/**'] })
    await evaluateTask(ctx as never, agent, heavyState, heavyTask, { ...candidate, diffExcerpt: 'y'.repeat(9_000) })
    const payload = promptText(calls[0])
    assert.ok(Buffer.byteLength(payload, 'utf8') > 8_192, '卡片本身超限时 payload 允许超限')
    assert.match(payload, /AAAA/, 'goal/acceptance 字段绝不能被截断')
    assert.match(payload, /hash-1/)
    assert.match(payload, /"id":"T1"/)
  })
})

describe('U07 · goal_hash is mandatory', () => {
  test('a pass reply with no goal_hash is UNPARSEABLE, never a pass', async () => {
    const { ctx } = ctxOf(() => textChunks(JSON.stringify({
      verdict: 'pass', goal_alignment: 'aligned', criteria: [], violations: [], missing: [],
      correction: '', next_action: 'continue',
    })))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.notEqual(result.verdict, 'pass', '缺 goal_hash 的回复绝不能被放行')
    assert.equal(result.verdict, 'insufficient')
    assert.equal(result.unavailable, true)
    assert.match(result.reason ?? '', /不可解析/)
  })

  test('an empty goal_hash is also unparseable', async () => {
    const { ctx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: '', verdict: 'pass', criteria: [], violations: [], missing: [], correction: '', next_action: 'continue',
    })))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.notEqual(result.verdict, 'pass')
    assert.match(result.reason ?? '', /不可解析/)
  })
})

describe('U07 · U05 deterministic probe records', () => {
  test('empty-stdout probes still reach the judge with exit code, duration, size and hash', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const rich: EvalCandidate = {
      ...candidate,
      probes: [{
        id: 'C1', weight: 'heavy', spec: 'command: npm test --silent', result: 'pass',
        exitCode: 0, durationMs: 42, outputBytes: 0, sha256: 'abc123',
      }],
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), rich)
    assert.equal(result.verdict, 'pass')
    const payload = payloadOf(calls[0])
    const deterministic = payload.deterministic_evidence as { probes?: Record<string, unknown>[] } | undefined
    assert.deepEqual(deterministic?.probes, [{
      id: 'C1', weight: 'heavy', spec: 'command: npm test --silent', result: 'pass',
      exitCode: 0, durationMs: 42, outputBytes: 0, sha256: 'abc123',
    }], '探针的确定性记录必须原样渲染，空 stdout 也不能消失')
  })

  test('a probe output excerpt is rendered next to its verdict', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const rich: EvalCandidate = {
      ...candidate,
      probes: [{
        id: 'C2', weight: 'heavy', spec: 'command: npm test', result: 'fail',
        exitCode: 1, outputBytes: 12_000, sha256: 'deadbeef',
        outputExcerpt: 'head…\n[... omitted …]\n…test result: 3 failed',
      }],
    }
    await evaluateTask(ctx as never, agent, state(), task(), rich)
    const deterministic = payloadOf(calls[0]).deterministic_evidence as { probes?: Record<string, unknown>[] } | undefined
    assert.match(String(deterministic?.probes?.[0]?.outputExcerpt), /test result: 3 failed/)
  })
})

describe('U07 · truncated evidence wording', () => {
  test('the system prompt explains truncation as a marked line/byte range, not a prefix', async () => {
    const systems: string[] = []
    const ctx = {
      get(name: string) {
        if (name !== 'llm') return undefined
        return {
          prepareCall: async () => ({
            config: { provider: 'p', model: 'm' },
            stream: (options: { system?: string }) => {
              systems.push(options.system ?? '')
              return (async function* () { for (const chunk of textChunks(PASS)) yield chunk })()
            },
          }),
        }
      },
    }
    await evaluateTask(ctx as never, agent, state(), task(), candidate)
    const system = systems[0] ?? ''
    assert.match(system, /行段\/字节段/, '截断是标注过的行段/字节段，不再只是前缀')
    assert.match(system, /lines a-b \/ total/)
    assert.match(system, /read_file_range/, '要提示可精确补读')
  })
})
describe('U07 · goal_alignment gate', () => {
  test('a pass that omits goal_alignment is forced down to fail and says the claim is missing', async () => {
    const { ctx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: 'hash-1', verdict: 'pass',
      criteria: [{ id: 'c1', status: 'met', why: '看起来做完了' }],
      violations: [], missing: [], correction: '', next_action: 'continue',
    })))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'fail', '缺失 goal_alignment 的 pass 绝不能被放行')
    assert.equal(result.goalAlignment, undefined)
    assert.match(result.reason ?? '', /未声明/)
    assert.match(result.reason ?? '', /goal_alignment/)
    assert.ok(result.missing.some(item => /goal_alignment 缺失/.test(item)))
    assert.ok(result.violations.some(item => item.type === 'goal_alignment'))
  })

  test('a non-pass verdict without goal_alignment keeps its own verdict', async () => {
    const { ctx: failCtx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: 'hash-1', verdict: 'fail', criteria: [], violations: [], missing: ['没做完'],
      correction: '', next_action: 'retry',
    })))
    const failed = await evaluateTask(failCtx as never, agent, state(), task(), candidate)
    assert.equal(failed.verdict, 'fail')
    assert.match(failed.reason ?? '', /没做完/)
    const { ctx: insufficientCtx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: 'hash-1', verdict: 'insufficient', criteria: [], violations: [], missing: ['缺验收证据'],
      correction: '', next_action: 'retry',
    })))
    const insufficient = await evaluateTask(insufficientCtx as never, agent, state(), task(), candidate)
    assert.equal(insufficient.verdict, 'insufficient')
    assert.match(insufficient.reason ?? '', /缺验收证据/)
  })
  test('goal_alignment=drifted forces a pass down to fail and names the drift', async () => {
    const { ctx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'drifted', verdict: 'pass',
      criteria: [{ id: 'c1', status: 'met', why: '交付了简化版 mock' }],
      violations: [], missing: [], correction: '', next_action: 'continue',
    })))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'fail', 'drifted 不允许 pass')
    assert.equal(result.goalAlignment, 'drifted')
    assert.match(result.reason ?? '', /漂移/)
    assert.match(result.reason ?? '', /mock/)
    assert.ok(result.missing.some(item => /漂移/.test(item)), 'missing 必须点名漂移点，卡片才读得到')
    assert.ok(result.violations.some(item => item.type === 'goal_drift'))
  })

  test('goal_alignment=partial also blocks a pass', async () => {
    const { ctx } = ctxOf(() => textChunks(JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'partial', verdict: 'pass',
      criteria: [{ id: 'c1', status: 'unmet', why: '只做了验收的一半' }],
      violations: [], missing: [], correction: '', next_action: 'continue',
    })))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'fail')
    assert.match(result.reason ?? '', /只做了验收的一半/)
  })

  test('goal_alignment=aligned keeps a pass', async () => {
    const { ctx } = ctxOf(() => textChunks(PASS))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.equal(result.goalAlignment, 'aligned')
  })
})

describe('U07 · read-only on-demand evidence', () => {
  test('a truncated 15 KB file: the judge reads line 300 through search_in_scope + read_file_range and passes', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const filler = Array.from({ length: 400 }, (_unused, index) => `// filler line ${String(index + 1)} ${'x'.repeat(28)}`)
    // The acceptance line lives at 300; it is far outside any 800 B prefix.
    filler[299] = "export const V90_SIZING_PROFILE_ACCEPT = 'v90-accepted'"
    await writeFile(join(dir, 'src/big.ts'), `${filler.join('\n')}\n`, 'utf8')
    const { ctx, calls } = ctxOf(call => {
      if (call.index === 0) {
        return toolChunks([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'V90_SIZING_PROFILE_ACCEPT' } }])
      }
      if (call.index === 1) {
        return toolChunks([{ id: 'c2', name: 'read_file_range', args: { path: 'src/big.ts', startLine: 298, endLine: 302 } }])
      }
      return textChunks(PASS)
    })
    const truncated: EvalCandidate = {
      ...candidate,
      changedPaths: ['src/big.ts'],
      diffExcerpt: '+// filler line 1 xxxx',
      diffStat: ' src/big.ts | 400 ++++++++++++',
      diffTruncated: [{ path: 'src/big.ts', shown: 800, total: 16_940 }],
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), truncated, { workspaceRoot: dir } as EvalOptions)
    assert.equal(result.verdict, 'pass')
    assert.equal(calls.length, 3, '两步工具 + 一步终判')
    assert.deepEqual(calls[0]?.tools.map(tool => tool.name).sort(), ['read_file_range', 'read_probe_log', 'search_in_scope'])
    assert.ok(!promptText(calls[0]).includes('v90-accepted'), '初始 payload 不得包含被截断的文件内容')
    assert.match(toolTexts(calls[1]), /V90_SIZING_PROFILE_ACCEPT/)
    assert.match(toolTexts(calls[1]), /300/)
    assert.match(toolTexts(calls[2]), /v90-accepted/)
    assert.match(toolTexts(calls[2]), /300\|/, '读取结果必须带行号')
  })

  test('the workspace root can also come from the live agent session header', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'export const ACCEPTED = true\n', 'utf8')
    const { ctx, calls } = ctxOf(call => (call.index === 0
      ? toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 2 } }])
      : textChunks(PASS)))
    const liveAgent = {
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      session: { header: { cwd: dir } },
    }
    const result = await evaluateTask(ctx as never, liveAgent, state(), task(), candidate)
    assert.equal(result.verdict, 'pass')
    assert.match(toolTexts(calls[1]), /ACCEPTED/)
  })
})

describe('U07 · tool refusals leak nothing', () => {
  test('read_file_range refuses .env even when the whole workspace is in scope', async () => {
    const dir = await workspace()
    await writeFile(join(dir, '.env'), 'SUPER_SECRET_TOKEN=do-not-leak\n', 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: '.env', startLine: 1, endLine: 5 } }]))
    await evaluateTask(ctx as never, agent, state({ tasks: [task({ scope: ['**'] })] }), task({ scope: ['**'] }), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('do-not-leak'), '拒绝必须零内容泄漏')
  })

  test('read_file_range refuses ../ traversal outside the workspace', async () => {
    const dir = await workspace()
    const sibling = await workspace()
    await writeFile(join(sibling, 'secret.txt'), 'OUTSIDE_SECRET\n', 'utf8')
    const escaping = `../${sibling.split('/').at(-1) ?? 'x'}/secret.txt`
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: escaping, startLine: 1, endLine: 3 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('OUTSIDE_SECRET'))
  })

  test('read_file_range refuses a file outside the task scope', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'other'), { recursive: true })
    await writeFile(join(dir, 'other/b.ts'), 'OUT_OF_SCOPE_CONTENT\n', 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: 'other/b.ts', startLine: 1, endLine: 2 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('OUT_OF_SCOPE_CONTENT'))
  })

  test('read_file_range refuses a binary file', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/bin.dat'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x33]))
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: 'src/bin.dat', startLine: 1, endLine: 3 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /已拒绝/)
    assert.match(fed, /二进制/)
  })

  test('search_in_scope stops at 30 hits and says so', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const rows = Array.from({ length: 40 }, (_unused, index) => `const HIT_MARKER_${String(index + 1)} = ${String(index + 1)}`)
    await writeFile(join(dir, 'src/hits.ts'), `${rows.join('\n')}\n`, 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'HIT_MARKER_' } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    const hitLines = fed.match(/:\d+:/g) ?? []
    assert.ok(hitLines.length <= 30, `最多 30 条命中，实际 ${String(hitLines.length)}`)
    assert.match(fed, /已截断/)
  })

  test('read_probe_log refuses a traversal probe id and another task evidence dir', async () => {
    const dir = await workspace()
    const runRoot = join(dir, '.guard/runs/20261129-u07')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    await mkdir(join(runRoot, 'tasks/T2/evidence'), { recursive: true })
    await writeFile(join(runRoot, 'tasks/T1/evidence/P1-run.log'), 'PROBE_TAIL_OK\n', 'utf8')
    await writeFile(join(runRoot, 'tasks/T2/evidence/P9-run.log'), 'OTHER_TASK_SECRET\n', 'utf8')
    const { ctx, calls } = ctxOf(call => {
      if (call.index === 0) {
        return toolChunks([
          { id: 'c1', name: 'read_probe_log', args: { probeId: 'P1' } },
          { id: 'c2', name: 'read_probe_log', args: { probeId: '../../etc/passwd' } },
          { id: 'c3', name: 'read_probe_log', args: { probeId: 'P9' } },
        ])
      }
      return textChunks(INSUFFICIENT)
    })
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir, evidenceRoot: runRoot } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /PROBE_TAIL_OK/, '本任务自己的探针日志必须可读')
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('OTHER_TASK_SECRET'), '别的任务 evidence 目录绝不能读')
    assert.ok(!fed.includes('root:x:'), 'traversal 必须零内容泄漏')
  })
  test('read_file_range caps one call at 120 lines and says the range was limited', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const rows = Array.from({ length: 400 }, (_unused, index) => `row ${String(index + 1)}`)
    await writeFile(join(dir, 'src/long.ts'), `${rows.join('\n')}\n`, 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: 'src/long.ts', startLine: 1, endLine: 400 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /120\| row 120/)
    assert.ok(!fed.includes('121| row 121'), '第 121 行必须在单次上限之外')
    assert.match(fed, /单次最多 120 行/)
  })

  test('read_file_range keeps one result under 6 KB and marks the clip', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const rows = Array.from({ length: 60 }, (_unused, index) => `${String(index + 1)} ${'y'.repeat(200)}`)
    await writeFile(join(dir, 'src/wide.ts'), `${rows.join('\n')}\n`, 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_file_range', args: { path: 'src/wide.ts', startLine: 1, endLine: 60 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /已截断/)
    assert.ok(Buffer.byteLength(fed, 'utf8') <= 6 * 1024 + 200, '单次结果必须 ≤ 6 KB')
  })

  test('read_file_range may read the current task evidence directory but not another task', async () => {
    const dir = await workspace()
    const runRoot = join(dir, '.guard/runs/20261129-u07')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    await mkdir(join(runRoot, 'tasks/T2/evidence'), { recursive: true })
    await writeFile(join(runRoot, 'tasks/T1/evidence/patch.diff'), 'EVIDENCE_OK\n', 'utf8')
    await writeFile(join(runRoot, 'tasks/T2/evidence/patch.diff'), 'FOREIGN_EVIDENCE\n', 'utf8')
    const mine = join(runRoot, 'tasks/T1/evidence/patch.diff')
    const foreign = join(runRoot, 'tasks/T2/evidence/patch.diff')
    const { ctx, calls } = ctxOf(call => {
      if (call.index === 0) {
        return toolChunks([
          { id: 'c1', name: 'read_file_range', args: { path: mine, startLine: 1, endLine: 3 } },
          { id: 'c2', name: 'read_file_range', args: { path: foreign, startLine: 1, endLine: 3 } },
        ])
      }
      return textChunks(INSUFFICIENT)
    })
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir, evidenceRoot: runRoot } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /EVIDENCE_OK/)
    assert.match(fed, /已拒绝/)
    assert.ok(!fed.includes('FOREIGN_EVIDENCE'), '别的任务 evidence 目录绝不能读')
  })

  test('search_in_scope still works through the bounded Node scan when rg is unavailable', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/only.ts'), 'const NODE_ONLY_HIT = 1\n', 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'search_in_scope', args: { pattern: 'NODE_ONLY_HIT' } }]))
    const saved = process.env.PATH
    process.env.PATH = ''
    try {
      await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    } finally {
      if (saved === undefined) delete process.env.PATH
      else process.env.PATH = saved
    }
    assert.match(toolTexts(calls[1]), /NODE_ONLY_HIT/)
    assert.match(toolTexts(calls[1]), /src\/only\.ts:1:/)
  })
  test('read_probe_log defaults to the log tail and caps tailLines at 120', async () => {
    const dir = await workspace()
    const runRoot = join(dir, '.guard/runs/20261129-u07')
    await mkdir(join(runRoot, 'tasks/T1/evidence'), { recursive: true })
    const rows = Array.from({ length: 200 }, (_unused, index) => `log line ${String(index + 1)}`)
    await writeFile(join(runRoot, 'tasks/T1/evidence/P1-run.log'), `${rows.join('\n')}\n`, 'utf8')
    const { ctx, calls } = ctxOf(callThenAnswer([{ id: 'c1', name: 'read_probe_log', args: { probeId: 'P1', tailLines: 500 } }]))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir, evidenceRoot: runRoot } as EvalOptions)
    const fed = toolTexts(calls[1])
    assert.match(fed, /log line 200/, '默认读尾部')
    assert.ok(!fed.includes('log line 79\n'), 'tailLines 必须被 120 截断，不能整份返回')
    assert.match(fed, /P1-run\.log:/)
  })
})

describe('U07 · the tool loop is bounded', () => {
  test('a model that keeps asking for tools is stopped after 3 steps and judged without tools', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'export const A = 1\n', 'utf8')
    const { ctx, calls } = ctxOf(call => {
      if (call.tools.length > 0) {
        return toolChunks([{ id: `c${String(call.index)}`, name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 2 } }])
      }
      return textChunks(INSUFFICIENT)
    })
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(calls.length, 4, '3 步工具 + 1 步无工具终判，绝不无限循环')
    assert.equal(calls[3]?.tools.length, 0, '最后一步必须不再声明工具')
    assert.equal(result.verdict, 'insufficient')
  })

  test('a model without tool support answers in one step and still passes or fails', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const passCtx = ctxOf(() => textChunks(PASS))
    const pass = await evaluateTask(passCtx.ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(pass.verdict, 'pass')
    assert.equal(passCtx.calls.length, 1, '不支持 tools 的模型退化为 0 步直判')

    const failPayload = JSON.stringify({
      goal_hash: 'hash-1', goal_alignment: 'drifted', verdict: 'fail', criteria: [], violations: [], missing: ['没做完'],
      correction: '', next_action: 'retry',
    })
    const failCtx = ctxOf(() => textChunks(failPayload))
    const fail = await evaluateTask(failCtx.ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(fail.verdict, 'fail')
    assert.equal(failCtx.calls.length, 1)
  })
})

describe('U07 · three-segment evaluator messages by default', () => {
  test('the task payload is sent as three JSON messages that together keep every field', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const rich: EvalCandidate = {
      ...candidate,
      probes: [{ id: 'C1', weight: 'heavy', spec: 'command: grep -q multiply src/math.ts', result: 'pass', detail: 'exit 0' }],
      changedPaths: ['src/math.ts'],
      diffExcerpt: '+export function multiply(a: number, b: number) { return a * b }',
      notesExcerpt: '## 完成声明\n已新增 multiply',
    }
    const result = await evaluateTask(ctx as never, agent, state(), task(), rich)
    assert.equal(result.verdict, 'pass')
    assert.equal(calls[0]?.messages.length, 3, '默认必须拆成 3 条 RequestMessage')
    const segments = (calls[0]?.messages ?? []).map(message => JSON.parse((message.content ?? [])[0]?.text ?? '{}') as Record<string, unknown>)
    assert.equal(segments.length, 3)
    const joined = JSON.stringify(segments)
    assert.match(joined, /grep -q multiply/)
    assert.match(joined, /export function multiply/)
    assert.match(joined, /已新增 multiply/)
    assert.match(joined, /hash-1/)
  })

  test('prefixCache=false keeps the legacy single-message layout', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    await evaluateTask(ctx as never, agent, state(), task(), candidate, { prefixCache: false } as EvalOptions)
    assert.equal(calls[0]?.messages.length, 1)
  })

  test('the initial payload stays inside the 8 KB budget', async () => {
    const { ctx, calls } = ctxOf(() => textChunks(PASS))
    const bounded: EvalCandidate = {
      ...candidate,
      probes: [{ id: 'C1', weight: 'heavy', spec: 'command: npm test', result: 'fail', detail: 'exit 1' }],
      changedPaths: Array.from({ length: 30 }, (_unused, index) => `src/f${String(index)}.ts`),
      diffExcerpt: 'x'.repeat(4_000),
      diffStat: ' 30 files changed',
    }
    await evaluateTask(ctx as never, agent, state(), task(), bounded)
    const payload = Buffer.byteLength(promptText(calls[0]), 'utf8')
    assert.ok(payload <= 8 * 1024, `初始 payload 必须 ≤ 8 KB，实际 ${String(payload)}`)
  })
})

describe('worktree root & tool-loop handoff regressions (session-anchor-c7f482cfad9a5532591b214d)', () => {
  test('read_file_range reads state.worktree.path instead of source agent.session.header.cwd when workspaceRoot is omitted', async () => {
    const sourceDir = await workspace()
    const worktreeDir = await workspace()
    await mkdir(join(sourceDir, 'src'), { recursive: true })
    await mkdir(join(worktreeDir, 'src'), { recursive: true })
    await writeFile(join(sourceDir, 'src', 'a.ts'), 'export const VERSION = "OLD_SOURCE_COPY"\n')
    await writeFile(join(worktreeDir, 'src', 'a.ts'), 'export const VERSION = "NEW_WORKTREE_COPY"\n')

    const { ctx, calls } = ctxOf(call => {
      if (call.index === 0) {
        return toolChunks([{ id: 'c1', name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 5 } }])
      }
      return textChunks(PASS)
    })
    const worktreeAgent = {
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      session: { header: { cwd: sourceDir } },
    }
    const worktreeState = state({
      worktree: { enabled: true, mode: 'dsh', path: worktreeDir, branch: 'guard/r1' },
    })
    const result = await evaluateTask(ctx as never, worktreeAgent, worktreeState, task(), candidate)
    assert.equal(result.verdict, 'pass')
    const seen = toolTexts(calls[1])
    assert.match(seen, /NEW_WORKTREE_COPY/, '判官必须读 worktree 里的改动文件')
    assert.doesNotMatch(seen, /OLD_SOURCE_COPY/, '判官绝不能回落去读源仓库的旧文件')
  })

  test('a leading non-verdict JSON snippet in prose does not make the real verdict UNPARSEABLE', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    const chatty = `Inspecting {"path":"src/a.ts","lines":[1,20]} before judging.\n${PASS}`
    const { ctx } = ctxOf(() => textChunks(chatty))
    const result = await evaluateTask(ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(result.verdict, 'pass')
  })

  test('when the tool loop hands off to callJudge (unparseable prose or step cap), the final message is always a user turn', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'a.ts'), 'line1\nline2\n')

    // Case A: tool step returns unparseable prose (no tool calls) -> handoff to callJudge.
    const proseCtx = ctxOf(call => {
      if (call.index === 0) return textChunks('Let me think about this carefully without JSON yet.')
      return textChunks(PASS)
    })
    const proseRes = await evaluateTask(proseCtx.ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(proseRes.verdict, 'pass')
    assert.equal(proseCtx.calls[1]?.messages.at(-1)?.role, 'user', '转交终判时末尾必须是 user 提示，不能悬空 assistant 消息')

    // Case B: 3 tool steps hit MAX_TOOL_STEPS -> handoff to callJudge without tools.
    const capCtx = ctxOf(call => {
      if (call.tools.length > 0) {
        return toolChunks([{ id: `c${String(call.index)}`, name: 'read_file_range', args: { path: 'src/a.ts', startLine: 1, endLine: 2 } }])
      }
      return textChunks(PASS)
    })
    const capRes = await evaluateTask(capCtx.ctx as never, agent, state(), task(), candidate, { workspaceRoot: dir } as EvalOptions)
    assert.equal(capRes.verdict, 'pass')
    assert.equal(capCtx.calls[3]?.tools.length, 0)
    assert.equal(capCtx.calls[3]?.messages.at(-1)?.role, 'user', '满 3 步工具后转交无工具终判时末尾必须是 user 指令')
  })
})

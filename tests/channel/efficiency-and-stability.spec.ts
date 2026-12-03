import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { runProbes } from '../../src/host/goal-supervisor/probes'
import { committedPathsSince, headCommit, tagCheckpoint } from '../../src/host/goal-supervisor/git'
import { mergeRuntimeConfig } from '../../src/host/goal-supervisor/loop'
import { reviewMilestone } from '../../src/host/goal-supervisor/milestone'
import { GUARD_SCHEMA_VERSION, type GuardState, type ProbeDef } from '../../src/host/goal-supervisor/schema'
import { GuardStore } from '../../src/host/goal-supervisor/store'
import { LiveActivityWindow } from '../../src/host/goal-supervisor/side-eval'

const exec = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function baseState(overrides: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261202-eff-stab',
    goal: '目标',
    acceptance: '验收',
    discipline: '纪律',
    goalHash: 'hash-1',
    tasks: [
      {
        id: 'T1', title: '任务1', status: 'IN_PROGRESS', scope: ['a.ts'], dependsOn: [],
        acceptance: ['a.ts 存在'], probes: ['P1'], requiredProbes: ['P1'],
        probeResults: { P1: { result: 'pass', at: 1 } }, evidence: [], attempts: [],
        scopeApprovedCount: 0, baselineDirty: {},
      },
      {
        id: 'T2', title: '任务2', status: 'TODO', scope: ['b.ts'], dependsOn: ['T1'],
        acceptance: ['b.ts 存在'], probes: [], requiredProbes: [],
        probeResults: {}, evidence: [], attempts: [],
        scopeApprovedCount: 0, baselineDirty: {},
      },
    ],
    activeTaskIds: ['T1'],
    parallel: 1,
    enforcement: 'enforce',
    worktree: { enabled: false },
    milestoneEvery: 2,
    status: 'active',
    createdAt: 1,
    updatedAt: 10,
    ...overrides,
  }
}

describe('efficiency and stability regressions', () => {
  test('runProbes executes independent probes with bounded concurrency', async () => {
    const cwd = await tempDir('probes-conc-')
    const sleepProbe = (id: string): ProbeDef => ({
      id,
      taskId: 'T1',
      weight: 'heavy',
      enabled: true,
      spec: { kind: 'command', cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 250)'] },
    })
    const started = Date.now()
    const outcomes = await runProbes(cwd, [sleepProbe('P1'), sleepProbe('P2'), sleepProbe('P3'), sleepProbe('P4')], 4)
    const elapsed = Date.now() - started
    assert.equal(outcomes.P1.result, 'pass')
    assert.equal(outcomes.P2.result, 'pass')
    assert.equal(outcomes.P3.result, 'pass')
    assert.equal(outcomes.P4.result, 'pass')
    // 4×250ms serial would take >= 1000ms; bounded concurrency 4 finishes well under 900ms.
    assert.ok(elapsed < 900, `expected concurrent probes (<900ms), got ${elapsed}ms`)
  })

  test('committedPathsSince single git-log pass excludes sibling tagged commits and keeps own commits', async () => {
    const cwd = await tempDir('git-log-single-')
    await exec('git', ['init', '-q'], { cwd })
    await exec('git', ['config', 'user.email', 'test@example.com'], { cwd })
    await exec('git', ['config', 'user.name', 'Test'], { cwd })
    await writeFile(join(cwd, 'base.txt'), 'base\n')
    await exec('git', ['add', 'base.txt'], { cwd })
    await exec('git', ['commit', '-qm', 'init'], { cwd })
    const base = await headCommit(cwd)
    assert.ok(base !== null)

    // Sibling commit tagged as guard/<run>/T2
    await writeFile(join(cwd, 'sibling.ts'), 'sibling\n')
    await exec('git', ['add', 'sibling.ts'], { cwd })
    await exec('git', ['commit', '-qm', 'guard(run-1): T2 DONE'], { cwd })
    await tagCheckpoint(cwd, 'guard/run-1/T2', 'T2 done')

    // Own commit for T1
    await writeFile(join(cwd, 'mine.ts'), 'mine\n')
    await exec('git', ['add', 'mine.ts'], { cwd })
    await exec('git', ['commit', '-qm', 'work on T1'], { cwd })

    const paths = await committedPathsSince(cwd, base, '', { runId: 'run-1', taskId: 'T1' })
    assert.deepEqual(paths, ['mine.ts'])
  })

  test('mergeRuntimeConfig preserves concurrent human rollback and scope widening', () => {
    const initial = baseState({ updatedAt: 10 })
    const auditNext = baseState({
      updatedAt: 20,
      tasks: initial.tasks.map(t => t.id === 'T1' ? { ...t, status: 'DONE' as const } : t),
    })
    // Concurrent human rollback reopened T1 while audit was in flight, and widened T2 scope.
    const current = baseState({
      updatedAt: 15,
      tasks: initial.tasks.map((t) => {
        if (t.id === 'T1') return { ...t, status: 'TODO' as const, reopenedAt: 15 }
        return { ...t, scope: ['b.ts', 'c.ts'], scopeApprovedCount: 1 }
      }),
    })
    const merged = mergeRuntimeConfig(auditNext, current, { base: initial, auditedTaskId: 'T1' })
    assert.equal(merged.tasks.find(t => t.id === 'T1')?.status, 'TODO')
    assert.equal(merged.tasks.find(t => t.id === 'T1')?.reopenedAt, 15)
    assert.deepEqual(merged.tasks.find(t => t.id === 'T2')?.scope, ['b.ts', 'c.ts'])
    assert.equal(merged.tasks.find(t => t.id === 'T2')?.scopeApprovedCount, 1)
  })

  test('LiveActivityWindow parses showing-lines footer strings into numeric line bounds', () => {
    const win = new LiveActivityWindow()
    win.observe({ type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: { file_path: 'src/a.ts' } } })
    win.observe({
      type: 'tool/result',
      data: {
        callId: 'c1',
        message: { content: [{ type: 'text', text: 'line 1\n[showing lines 1-50 of 200]' }] },
      },
    })
    const snap1 = win.snapshot()
    assert.equal(snap1.truncatedReads.length, 1)
    assert.equal(snap1.truncatedReads[0].atOffset, 1)

    // Paging forward to lines 51-100 of 200 advances atOffset to 51 (proving parseReadFooter parsed numeric startLine).
    win.observe({ type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: { file_path: 'src/a.ts' } } })
    win.observe({
      type: 'tool/result',
      data: {
        callId: 'c2',
        message: { content: [{ type: 'text', text: 'mid\n[showing lines 51-100 of 200]' }] },
      },
    })
    const snap2 = win.snapshot()
    assert.equal(snap2.truncatedReads.length, 1)
    assert.equal(snap2.truncatedReads[0].atOffset, 51)
  })

  test('reviewMilestone passes material.facts to adjudicator and reuses passing reviewer seats on fallback', async () => {
    const dir = await tempDir('milestone-adj-')
    const store = new GuardStore(dir)
    const state = baseState({
      evaluator: { provider: 'p1', model: 'm1' },
      evaluatorFallback: { provider: 'p2', model: 'm2' },
      tasks: [
        {
          id: 'T1', title: '任务1', status: 'DONE', scope: ['a.ts'], dependsOn: [],
          acceptance: ['a.ts 存在'], probes: ['P1'], requiredProbes: ['P1'],
          probeResults: { P1: { result: 'pass', at: 1 } }, evidence: [], attempts: [],
          scopeApprovedCount: 0, baselineDirty: {},
        },
      ],
    })
    const calls: { provider: string; system: string; messages: unknown[] }[] = []
    let p1Count = 0
    const llm = {
      prepareCall: async (config: Record<string, unknown>) => ({
        config,
        stream: async function* (opts: Record<string, unknown>) {
          const provider = String(config.provider ?? '')
          const system = String(opts.system ?? '')
          const messages = Array.isArray(opts.messages) ? opts.messages : []
          calls.push({ provider, system, messages })
          const emitText = async function* (body: string) {
            yield { type: 'text-delta', index: 0, text: body }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
          }
          if (system.includes('裁决者')) {
            yield* emitText('{"verdict":"pass","why":"探针通过"}')
            return
          }
          if (provider === 'p1') {
            p1Count += 1
            if (p1Count === 1) {
              yield* emitText('{"verdict":"pass","reasons":["ok"]}')
              return
            }
            if (p1Count === 2) {
              yield* emitText('{"verdict":"fail","reasons":["split"]}')
              return
            }
            // Seat 3 fails with a switchable EMPTY_RESPONSE on p1 (retries twice on p1).
            yield { type: 'finish', finish: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } } }
            return
          }
          // Fallback p2 should ONLY be called for the 1 failed seat (+ adjudicator)!
          yield* emitText('{"verdict":"pass","reasons":["fallback ok"]}')
        },
      }),
    }
    const review = await reviewMilestone({ get: name => (name === 'llm' ? llm : undefined) }, {}, state, state.tasks, 1, store)
    assert.ok(review !== null)
    assert.equal(review.verdict, 'pass')
    // Only 1 reviewer seat should have been re-run on p2 (not all 3!).
    const p2ReviewerCalls = calls.filter(c => c.provider === 'p2' && c.system.includes('你是里程碑独立审阅者'))
    assert.equal(p2ReviewerCalls.length, 1)
    // Adjudicator must receive material.facts (probe verdicts) in its messages!
    const adjCall = calls.find(c => c.system.includes('裁决者'))
    assert.ok(adjCall !== undefined)
    const adjText = JSON.stringify(adjCall.messages)
    assert.match(adjText, /P1=pass/)
  })
})

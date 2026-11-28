/**
 * M5 replay gate (U09): six content-loss invariants verified against the
 * real-scale fixture by replaying the shipped evidence/candidate/probe/
 * milestone functions, plus one broken input per invariant.
 *
 * Every negative case mutates ONE collected output and asserts the gate names
 * that exact invariant — a gate that cannot detect the defect it locks is not
 * a gate.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, test } from 'vitest'
import {
  INITIAL_PAYLOAD_BUDGET, LATEST_REPLY_MARKER, replayPipeline, verifyOutputs, verifyReplay,
} from '../fixtures/guard-replay/replay'
import type { ReplayOutputs } from '../fixtures/guard-replay/replay'
import {
  DECLARATION_COUNT, IGNORED_COUNT, LATEST_DECLARATION_FACT, MILESTONE_NOTES_BYTES, MILESTONE_TASK_IDS,
  PNG_BYTES, PROBE_LOG_BYTES, PROBE_LOG_TAIL, TRACKED_COUNT, makeFixture,
} from '../fixtures/guard-replay/fixture'
import type { ReplayFixture } from '../fixtures/guard-replay/fixture'

const exec = promisify(execFile)
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

let fixture!: ReplayFixture
let outputs!: ReplayOutputs

beforeAll(async () => {
  fixture = await makeFixture()
  outputs = await replayPipeline(fixture)
}, 180_000)

afterAll(async () => {
  await fixture.cleanup()
})

/** A private copy per negative case, so one mutation cannot leak into another. */
function brokenOutputs(): ReplayOutputs {
  return structuredClone(outputs)
}

function failureIds(verdict: ReturnType<typeof verifyOutputs>): string[] {
  return [...new Set(verdict.failures.map(failure => failure.invariant))].sort()
}

/** Bytes of the initial evaluator payload, joined exactly as the provider receives it. */
function payloadBytesOf(collected: ReplayOutputs): number {
  return Buffer.byteLength(collected.i6.payloadMessages.join('\n'), 'utf8')
}

async function runGate(env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(process.execPath, [join(REPO_ROOT, 'scripts', 'replay-guard.mjs')], {
      cwd: REPO_ROOT,
      env,
      timeout: 240_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? failure.message ?? '',
    }
  }
}

describe('M5 真实台账回放门禁（U09）', () => {
  test('真实规模夹具生成 16 tracked + 100 ignored + 5 段声明 + 30 KB 日志 + 未跟踪 PNG', async () => {
    assert.equal(outputs.scale.tracked, TRACKED_COUNT)
    assert.equal(outputs.scale.ignored, IGNORED_COUNT)
    assert.equal(outputs.scale.declarations, DECLARATION_COUNT)
    assert.ok(outputs.scale.probeLogBytes >= PROBE_LOG_BYTES)
    assert.equal(outputs.scale.pngBytes, PNG_BYTES)
    assert.equal(outputs.scale.milestoneNotesBytes.length, MILESTONE_TASK_IDS.length)
    for (const bytes of outputs.scale.milestoneNotesBytes) assert.ok(bytes >= MILESTONE_NOTES_BYTES)
    assert.equal(outputs.i2.ignored.length, IGNORED_COUNT)
  })

  test('6 条不变量在回放输出上全部通过', () => {
    const verdict = verifyOutputs(outputs)
    assert.deepEqual(verdict.failures, [])
    assert.equal(verdict.ok, true)
    assert.deepEqual(verdict.checks.map(check => check.id), ['FIXTURE', 'I1', 'I2', 'I3', 'I4', 'I5', 'I6'])
    for (const check of verdict.checks) assert.equal(check.ok, true, `${check.id} 失败：${check.details.join('；')}`)
  })

  test('verifyReplay(fixture) 端到端通过（同一套校验，不依赖测试进程状态）', async () => {
    const verdict = await verifyReplay(fixture)
    assert.equal(verdict.ok, true, verdict.failures.map(failure => `${failure.invariant}: ${failure.detail}`).join('；'))
    assert.deepEqual(verdict.failures, [])
  }, 180_000)

  test('I6 正向：初始 payload 实测 ≤ 8192 B，且最新一条回复逐字完整', () => {
    // Contract §4.9 hard ceiling, aliased from evaluator.ts. Assert BOTH the
    // pinned contract number and the measured payload, so a drifting constant
    // (or a fitter that stops fitting) fails here instead of in production.
    assert.equal(INITIAL_PAYLOAD_BUDGET, 8_192, '契约 §4.9：初始 payload 硬上限 8,192 B')
    const bytes = payloadBytesOf(outputs)
    assert.ok(bytes <= 8_192, `初始 payload ${bytes} B 超过 8192 B`)
    const payload = outputs.i6.payloadMessages.join('\n')
    const encoded = JSON.stringify(outputs.i6.latestReply).slice(1, -1)
    assert.ok(payload.includes(outputs.i6.latestReply) || payload.includes(encoded), '最新回复未完整进入 payload')
    assert.ok(outputs.i6.summary.includes(outputs.i6.latestReply))
  })

  test('I1 反向：验收点名文件被预算丢弃 → 门禁在 I1 变红', () => {
    const broken = brokenOutputs()
    const target = broken.i1.named[1] ?? ''
    assert.notEqual(target, '')
    broken.i1.report.text = broken.i1.report.text.split(`--- ${target} (`)[0] ?? ''
    broken.i1.report.omitted.push({ path: target, bytes: 4_321 })
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I1'])
    assert.ok(verdict.failures.some(failure => failure.detail.includes(target)))
  })

  test('I2 反向：把未跟踪 PNG 从 untracked/diff_stat 移除 → 门禁在 I2 变红', () => {
    const broken = brokenOutputs()
    const png = broken.i2.png
    broken.i2.untracked = []
    broken.i2.merged = broken.i2.merged.filter(path => path !== png)
    broken.i2.diffStat = broken.i2.diffStat.split('\n').filter(line => !line.includes(png)).join('\n')
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I2'])
    assert.ok(verdict.failures.some(failure => failure.detail.includes(png)))
  })

  test('I3 反向：把最新声明换成第一段 → 门禁在 I3 变红', () => {
    const broken = brokenOutputs()
    broken.i3.excerpt = broken.i3.firstDeclaration
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I3'])
    assert.ok(verdict.failures.some(failure => failure.detail.includes('最新')))
    assert.ok(verdict.failures.some(failure => failure.detail.includes('第一段')))
  })

  test('I4 反向：把探针输出截成头部 → 门禁在 I4 变红', () => {
    const broken = brokenOutputs()
    const logProbe = broken.i4.probes.find(probe => probe.id === broken.i4.logProbeId)
    const payloadProbe = broken.i4.payloadProbes.find(probe => probe.id === broken.i4.logProbeId)
    assert.ok(logProbe !== undefined && payloadProbe !== undefined)
    logProbe.outputExcerpt = broken.i4.logHead
    payloadProbe.outputExcerpt = broken.i4.logHead
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I4'])
    assert.ok(verdict.failures.some(failure => failure.detail.includes(PROBE_LOG_TAIL)))
  })

  test('I5 反向：里程碑预算只够前两个任务 → 门禁在 I5 变红并点名第 3 个任务', () => {
    const broken = brokenOutputs()
    const blocks = broken.i5.material.notes.split('\n\n---\n\n')
    assert.ok(blocks.length >= 3)
    broken.i5.material.notes = blocks.slice(0, 2).join('\n\n---\n\n')
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I5'])
    const third = MILESTONE_TASK_IDS[2]
    assert.ok(verdict.failures.some(failure => failure.detail.includes(third)))
  })

  test('I6 反向：旧 `slice(-3).join().slice(0, 4000)` 反向截断 → 门禁在 I6 变红', () => {
    const broken = brokenOutputs()
    // Half of the summary, so the newest reply's tail (and its marker) is gone
    // whatever the summary budget happens to be — this models the legacy
    // "keep the head only" forward clip, not a specific budget number.
    const legacySummary = broken.i6.summary.slice(0, Math.floor(broken.i6.summary.length / 2))
    assert.equal(legacySummary.includes(LATEST_REPLY_MARKER), false)
    const encodedSummary = JSON.stringify(broken.i6.summary).slice(1, -1)
    const encodedLegacy = JSON.stringify(legacySummary).slice(1, -1)
    broken.i6.summary = legacySummary
    broken.i6.payloadMessages = broken.i6.payloadMessages.map(message => message.split(encodedSummary).join(encodedLegacy))
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I6'])
    assert.ok(verdict.failures.some(failure => failure.detail.includes('反向截断')))
  })

  test('I6 反向：payload 追加超过 8192 B 预算 → 门禁在 I6 按预算变红', () => {
    const broken = brokenOutputs()
    const last = broken.i6.payloadMessages.length - 1
    const baseline = payloadBytesOf(broken)
    assert.ok(baseline <= INITIAL_PAYLOAD_BUDGET, `夹具本身已超预算：${baseline} B`)
    // Budget-relative append, pinned by the contract number on both ends: the
    // mutated payload must exceed 8,192 B, not some private copy of the budget.
    broken.i6.payloadMessages[last] = `${broken.i6.payloadMessages[last] ?? ''}${'x'.repeat(INITIAL_PAYLOAD_BUDGET + 1)}`
    assert.ok(payloadBytesOf(broken) > 8_192)
    const verdict = verifyOutputs(broken)
    assert.equal(verdict.ok, false)
    assert.deepEqual(failureIds(verdict), ['I6'])
    assert.ok(verdict.failures.some(failure => /超预算：\d+ B > 8192 B/.test(failure.detail)))
  })

  test('100 ignored 字母序全部靠前时，16 个 tracked 改动与 PNG 仍不被挤出', () => {
    assert.equal(outputs.i2.ignored.length, IGNORED_COUNT)
    const firstThirty = [...outputs.i2.ignored, ...outputs.i2.changed].sort().slice(0, 30)
    assert.equal(firstThirty.length, 30)
    assert.equal(firstThirty.every(path => outputs.i2.ignored.includes(path)), true)
    for (const path of outputs.i2.tracked) assert.ok(outputs.i2.merged.includes(path), `被挤出：${path}`)
    assert.ok(outputs.i2.merged.includes(outputs.i2.png))
    assert.equal(outputs.i2.tracked.length, TRACKED_COUNT)
  })

  test('二进制 PNG 与空 stdout 重型探针不导致门禁异常', async () => {
    const png = await readFile(join(fixture.repo, fixture.png.path))
    assert.equal(png.length, PNG_BYTES)
    assert.ok(png.includes(0))
    const emptyProbe = outputs.i4.probes.find(probe => probe.id === outputs.i4.emptyProbeId)
    assert.ok(emptyProbe !== undefined)
    assert.equal(emptyProbe.outputBytes, 0)
    assert.equal(emptyProbe.exitCode, 0)
    assert.equal(emptyProbe.outputExcerpt, undefined)
    assert.equal(typeof emptyProbe.durationMs, 'number')
    assert.equal(verifyOutputs(outputs).ok, true)
  })

  test('门禁脚本 exit 0 并逐条打印 6 条不变量判定', async () => {
    const run = await runGate(process.env)
    assert.equal(run.code, 0, run.stderr)
    for (const id of ['FIXTURE', 'I1', 'I2', 'I3', 'I4', 'I5', 'I6']) {
      assert.match(run.stdout, new RegExp(`PASS ${id} `))
    }
    assert.match(run.stdout, /6\/6 invariants/)
    const i6Line = run.stdout.split('\n').find(line => line.startsWith('PASS I6 ')) ?? ''
    assert.match(i6Line, /payload \d+ B ≤ 8192 B，最新回复完整/, 'I6 判定行必须打印实测 payload 字节与 8192 B 上限')
  }, 240_000)

  test('夹具缺文件时门禁不崩溃：打印缺失并 exit 1', async () => {
    const run = await runGate({ ...process.env, REPLAY_GUARD_FIXTURE_OMIT: 'probe-log' })
    assert.equal(run.code, 1)
    assert.match(run.stderr, /缺失夹具文件/)
    assert.match(run.stderr, /probe-log/)
    assert.doesNotMatch(run.stderr, /\n\s+at .*\(node:internal/)
  }, 240_000)

  test('最新声明的首要事实与结尾标记确实存在于夹具与摘要中', () => {
    assert.ok(outputs.i3.latestDeclaration.includes(LATEST_DECLARATION_FACT))
    assert.ok(outputs.i3.excerpt.includes(outputs.i3.latestDeclaration))
    assert.equal(outputs.i3.snapshotDeclaration, outputs.i3.latestDeclaration)
    assert.ok(outputs.i6.latestReply.includes(LATEST_REPLY_MARKER))
  })
})

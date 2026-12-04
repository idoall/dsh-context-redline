/**
 * M5 replay gate: replay the real evidence/candidate/probe/milestone pipeline
 * against the de-identified fixture and verify six content-loss invariants.
 *
 * This module owns NO truncation, ranking or budgeting logic — every value it
 * checks comes from the shipped modules:
 *
 *   evidence.ts  planEvidence / mergeCandidatePaths / notesExcerptOf
 *   loop.ts      candidateOf / probeEvidenceOf
 *   probes.ts    runProbe
 *   git.ts       changedPaths / untrackedPaths / ignoredScopeSnapshot /
 *                sortIgnoredScopeByRecency / scopeDiffPieces / scopeDiffStat /
 *                ignoredScopeExcerpt
 *   milestone.ts materialOf
 *   evaluator.ts evaluateTask (the initial payload it sends)
 *
 * `verifyReplay` is the whole gate; `replayPipeline` + `verifyOutputs` are
 * exported so the spec can break one output at a time and prove the gate turns
 * red on that exact invariant.
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { mergeCandidatePaths, notesExcerptOf, planEvidence, probeOutputExcerpt } from '../../../src/host/goal-supervisor/evidence'
import { candidateOf, probeEvidenceOf } from '../../../src/host/goal-supervisor/loop'
import type { EvalCandidate, EvalProbeEvidence } from '../../../src/host/goal-supervisor/evaluator'
import { EVAL_INITIAL_PAYLOAD_BUDGET, evaluateTask } from '../../../src/host/goal-supervisor/evaluator'
import { materialOf } from '../../../src/host/goal-supervisor/milestone'
import { runProbe } from '../../../src/host/goal-supervisor/probes'
import type { ProbeOutcome } from '../../../src/host/goal-supervisor/probes'
import { GuardStore } from '../../../src/host/goal-supervisor/store'
import { GUARD_SCHEMA_VERSION } from '../../../src/host/goal-supervisor/schema'
import type { GuardState, GuardTask, ProbeDef } from '../../../src/host/goal-supervisor/schema'
import {
  changedPaths, ignoredScopeExcerpt, ignoredScopeSnapshot, pathInScope, scopeDiffPieces, scopeDiffStat,
  sortIgnoredScopeByRecency, untrackedPaths,
} from '../../../src/host/goal-supervisor/git'
import {
  DECLARATION_COUNT, FIRST_DECLARATION_MARKER, IGNORED_COUNT, LATEST_DECLARATION_FACT, LATEST_DECLARATION_TAIL,
  MILESTONE_NOTES_BYTES, MILESTONE_TASK_IDS, NAMED_TRACKED_PATHS, PNG_BYTES, PROBE_LOG_BYTES, PROBE_LOG_PATH,
  PROBE_LOG_TAIL, TRACKED_COUNT, PROBE_LOG_PATH as PROBE_LOG, firstDeclarationOf, latestDeclarationOf,
  makeFixture, milestoneMarkerOf,
} from './fixture'
import type { MilestoneTaskId, OmitTarget, ReplayFixture } from './fixture'

/**
 * Ceiling for the evaluator's INITIAL payload (the three cached segments).
 *
 * Aliased from `evaluator.ts` `EVAL_INITIAL_PAYLOAD_BUDGET` (contract §4.9:
 * 5–8 KB) instead of restating the number: the gate and the shipped fitter
 * must never drift into two different budgets. `evaluateTask` fits the
 * candidate down to this ceiling before sending, with an explicit omission
 * marker on every shrunk part, so the replay measures exactly what the judge
 * receives.
 */
export const INITIAL_PAYLOAD_BUDGET = EVAL_INITIAL_PAYLOAD_BUDGET
/** Largest assistant summary the evaluator accepts, in characters (loop.ts). */
export const SUMMARY_CHAR_BUDGET = 4_000
/** Contract §4.8 cap for the whole diff excerpt: 12,000 B plan + 2,400 B ignored. */
export const DIFF_EXCERPT_CAP = 14_400
/**
 * Upper bound for the task judge's notes excerpt: 6,000 B budget plus the
 * head/omission-marker overhead `notesExcerptOf` adds around it.
 */
export const NOTES_EXCERPT_CAP = 6_400
/** Contract §4.8: one probe payload the evaluator receives. */
export const PROBE_EXCERPT_CAP = 1_500
/** `changed_paths` cap the judge reads. */
export const CHANGED_PATHS_CAP = 30

export const INVARIANT_TITLES = {
  FIXTURE: '夹具完整且仍具挤出威胁',
  I1: '验收点名文件必入候选',
  I2: '未跟踪二进制必入 changed_paths 与 diff_stat',
  I3: '最新声明必完整可见',
  I4: '探针尾部汇总必进评估输入',
  I5: '里程碑每任务必有配额',
  I6: '初始 payload 在预算内且无反向截断',
} as const

export type InvariantId = keyof typeof INVARIANT_TITLES

export interface ReplayFailure {
  invariant: InvariantId
  detail: string
}

export interface ReplayCheck {
  id: InvariantId
  title: string
  ok: boolean
  details: string[]
  /** Short measured fact printed on the PASS line (e.g. the payload bytes). */
  note: string
}

export interface ReplayVerdict {
  ok: boolean
  checks: ReplayCheck[]
  failures: ReplayFailure[]
}

/** One probe record as the judge reads it (plain data, so a test can break it). */
export interface ReplayProbe {
  id: string
  weight: string
  spec: string
  result: string
  exitCode?: number
  durationMs?: number
  outputBytes?: number
  outputExcerpt?: string
}

/** The bounded evidence report, copied out of `planEvidence` into plain data. */
export interface ReplayReport {
  text: string
  omitted: { path: string; bytes: number }[]
  truncated: { path: string; shown: number; total: number }[]
}

export interface ReplayOutputs {
  scale: {
    tracked: number
    ignored: number
    declarations: number
    probeLogBytes: number
    pngBytes: number
    milestoneNotesBytes: number[]
  }
  i1: {
    named: string[]
    report: ReplayReport
    priorityText: string
  }
  i2: {
    changed: string[]
    tracked: string[]
    untracked: string[]
    ignored: string[]
    merged: string[]
    diffStat: string
    png: string
    pngSize: number
  }
  i3: {
    firstDeclaration: string
    latestDeclaration: string
    excerpt: string
    snapshotDeclaration: string | null
    firstDeclarationMarker: string
  }
  i4: {
    tail: string
    probes: ReplayProbe[]
    payloadProbes: ReplayProbe[]
    logHead: string
    logProbeId: string
    emptyProbeId: string
  }
  i5: {
    taskIds: string[]
    markers: Record<string, string>
    notesBytes: number[]
    material: { facts: string; notes: string }
  }
  i6: {
    latestReply: string
    summary: string
    payloadMessages: string[]
    budget: number
    parts: { diffExcerptBytes: number; notesExcerptBytes: number; probeExcerptBytes: number[] }
  }
}

export const LATEST_REPLY_MARKER = 'U09-LATEST-REPLY-END'
const GOAL_HASH = 'replay-goal-hash'
const RUN_ID = 'replay-guard-run'
const TASK_ID = 'U09'
const TASK_TITLE = 'M5 真实台账回放门禁'
const LOG_PROBE_ID = 'probe-log-tail'
const EMPTY_PROBE_ID = 'probe-empty-heavy'

/** A ~1.1 KB newest reply; the marker sits at its very end. */
export function latestReplyText(): string {
  const lines = [
    'Round 5 report: the replay gate now drives the shipped evidence, candidate, probe and milestone functions.',
    'Evidence: planEvidence keeps every acceptance-named file, and mergeCandidatePaths lists tracked work first.',
    'Probes: the 30 KB transcript keeps its summary line in the evaluator payload.',
  ]
  while (Buffer.byteLength(lines.join('\n'), 'utf8') < 1_050) {
    lines.push('Detail: deterministic facts outrank prose; the judge reads exact byte counts for every clipped file.')
  }
  lines.push(`Latest conclusion marker: ${LATEST_REPLY_MARKER}`)
  return lines.join('\n')
}

function olderReplyText(index: number): string {
  const lines = [`Round ${index} report: replay evidence round ${index}.`]
  // Four replies of ~1.8 KB are what made the old forward clip
  // (`slice(-3).join('\n').slice(0, 4000)`) cut the NEWEST reply's tail off.
  while (Buffer.byteLength(lines.join('\n'), 'utf8') < 1_800) {
    lines.push(`Older round ${index} detail: probes passed, notes appended, milestone quota still under review.`)
  }
  return lines.join('\n')
}

/** Five assistant replies plus tool calls, as the session log would hold them. */
function sessionEvents(): unknown[] {
  const events: unknown[] = []
  for (let index = 1; index <= 4; index += 1) {
    events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: olderReplyText(index) }] } } })
  }
  events.push({ type: 'tool/call', data: { name: 'write', arguments: { file_path: NAMED_TRACKED_PATHS[0] ?? 'src/guard/replay-03.ts' } } })
  events.push({ type: 'tool/call', data: { name: 'subagent', arguments: {} } })
  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: latestReplyText() }] } } })
  return events
}

function acceptanceOf(fixture: ReplayFixture): string[] {
  return [
    ...fixture.namedTracked.map(path => `验收点名文件必须出现在证据报告：${path}`),
    `未跟踪截图必须进入 changed_paths 与 diff_stat：${fixture.png.path}`,
    `探针尾部汇总必须进入评估输入：${PROBE_LOG_TAIL}`,
    `里程碑每个任务都要有独立配额：${MILESTONE_TASK_IDS.join('、')}`,
  ]
}

function guardTaskOf(fixture: ReplayFixture, id: string, title: string, now: number): GuardTask {
  return {
    id,
    title,
    status: 'DONE',
    scope: ['src'],
    dependsOn: [],
    acceptance: acceptanceOf(fixture),
    probes: [LOG_PROBE_ID],
    requiredProbes: [LOG_PROBE_ID],
    probeResults: { [LOG_PROBE_ID]: { result: 'pass', at: now } },
    evidence: [{ id: `${id}-evidence`, kind: 'probe', path: fixture.png.path, probeId: LOG_PROBE_ID, at: now }],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
    baseCommit: fixture.baseCommit,
  }
}

function guardStateOf(tasks: readonly GuardTask[], acceptance: readonly string[], now: number): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: RUN_ID,
    goal: '用真实规模回放锁死 6 条零丢内容不变量，任何一条回退都必须让门禁变红。',
    acceptance: acceptance.join('\n'),
    discipline: '只改本卡写域；严禁 git 写操作；真 TDD：红灯→实现→反向用例。',
    goalHash: GOAL_HASH,
    tasks,
    activeTaskIds: tasks.map(task => task.id),
    parallel: 1,
    enforcement: 'enforce',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  }
}

function probeDefsOf(fixture: ReplayFixture): ProbeDef[] {
  return [
    {
      id: LOG_PROBE_ID,
      taskId: TASK_ID,
      weight: 'heavy',
      enabled: true,
      spec: { kind: 'command', cmd: 'cat', args: [fixture.probeLog.path] },
    },
    {
      id: EMPTY_PROBE_ID,
      taskId: TASK_ID,
      weight: 'heavy',
      enabled: true,
      spec: {
        kind: 'command',
        cmd: process.execPath,
        args: ['-e', 'let acc = 0; for (let i = 0; i < 2_000_000; i += 1) acc = (acc + i) % 9973; if (acc < 0) process.exit(1)'],
      },
    },
  ]
}

function plainProbeOf(probe: EvalProbeEvidence): ReplayProbe {
  return {
    id: probe.id,
    weight: probe.weight,
    spec: probe.spec,
    result: probe.result,
    ...(probe.exitCode === undefined ? {} : { exitCode: probe.exitCode }),
    ...(probe.durationMs === undefined ? {} : { durationMs: probe.durationMs }),
    ...(probe.outputBytes === undefined ? {} : { outputBytes: probe.outputBytes }),
    ...(probe.outputExcerpt === undefined ? {} : { outputExcerpt: probe.outputExcerpt }),
  }
}

function textFieldOf(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

function numberFieldOf(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key]
  return typeof field === 'number' ? field : undefined
}

/** Read `deterministic_evidence.probes` back out of the captured payload. */
function payloadProbesOf(messages: readonly string[]): ReplayProbe[] {
  for (const message of messages) {
    let parsed: unknown
    try {
      parsed = JSON.parse(message)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const evidence = (parsed as Record<string, unknown>).deterministic_evidence
    if (evidence === null || typeof evidence !== 'object') continue
    const probes = (evidence as Record<string, unknown>).probes
    if (!Array.isArray(probes)) continue
    const rows: ReplayProbe[] = []
    for (const row of probes) {
      if (row === null || typeof row !== 'object') continue
      const value = row as Record<string, unknown>
      const id = textFieldOf(value, 'id')
      if (id === undefined) continue
      const outputExcerpt = textFieldOf(value, 'outputExcerpt')
      const exitCode = numberFieldOf(value, 'exitCode')
      const durationMs = numberFieldOf(value, 'durationMs')
      const outputBytes = numberFieldOf(value, 'outputBytes')
      rows.push({
        id,
        weight: textFieldOf(value, 'weight') ?? '',
        spec: textFieldOf(value, 'spec') ?? '',
        result: textFieldOf(value, 'result') ?? '',
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(outputBytes === undefined ? {} : { outputBytes }),
        ...(outputExcerpt === undefined ? {} : { outputExcerpt }),
      })
    }
    return rows
  }
  return []
}

interface CapturedBlock { type?: string; text?: string }
interface CapturedMessage { content?: CapturedBlock[] }

/** Plain text of one request message, as the provider would receive it. */
function messageTextOf(message: CapturedMessage): string {
  return (message.content ?? []).map(block => (block.type === 'text' ? block.text ?? '' : '')).join('\n')
}

/**
 * Send the real initial payload through `evaluateTask` and keep its text.
 *
 * The fake model answers a valid `pass` immediately, so what is captured is
 * exactly the three cached segments an evaluator call opens with.
 */
async function captureInitialPayload(
  state: GuardState,
  task: GuardTask,
  candidate: EvalCandidate,
): Promise<{ messages: string[] }> {
  const messages: string[] = []
  let captured = false
  const ctx = {
    get(name: string): unknown {
      if (name !== 'llm') return undefined
      return {
        prepareCall: async () => ({
          config: { provider: 'replay', model: 'replay-judge', temperature: 0, maxTokens: 2_600 },
          stream: (options: { messages?: CapturedMessage[] }) => {
            if (!captured) {
              captured = true
              for (const message of options.messages ?? []) messages.push(messageTextOf(message))
            }
            const reply = JSON.stringify({
              goal_hash: GOAL_HASH,
              goal_alignment: 'aligned',
              verdict: 'pass',
              criteria: [],
              violations: [],
              missing: [],
              correction: '',
              next_action: 'continue',
            })
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: reply }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }),
      }
    },
  }
  const agent = { model: { current: () => ({ provider: 'replay', model: 'replay-judge' }) } }
  const evaluation = await evaluateTask(ctx, agent, state, task, candidate, { prefixCache: true })
  if (evaluation.verdict !== 'pass') {
    throw new Error(`replay evaluator did not accept the fixture payload: ${evaluation.reason ?? evaluation.verdict}`)
  }
  return { messages }
}

/** Run the shipped pipeline against the fixture and collect every checked value. */
export async function replayPipeline(fixture: ReplayFixture): Promise<ReplayOutputs> {
  const now = Date.now()
  const guardDir = join(fixture.root, 'guard-mirror')
  const changed = (await changedPaths(fixture.repo, guardDir)).filter(path => pathInScope(path, fixture.scope)).sort()
  const untracked = await untrackedPaths(fixture.repo, changed)
  const ignored = await ignoredScopeSnapshot(fixture.repo, fixture.scope, guardDir)
  const ignoredRecent = sortIgnoredScopeByRecency(ignored)
  const merged = mergeCandidatePaths(changed, ignoredRecent.map(file => file.path), CHANGED_PATHS_CAP)
  const diffStat = await scopeDiffStat(fixture.repo, fixture.baseCommit, changed, untracked)
  const task = guardTaskOf(fixture, TASK_ID, TASK_TITLE, now)
  const priorityText = [task.title, ...acceptanceOf(fixture), ...fixture.scope].join('\n')
  const plan = planEvidence(await scopeDiffPieces(fixture.repo, fixture.baseCommit, changed), {
    total: 12_000,
    trackedShare: 0.7,
    floor: 800,
    cap: 6_000,
    priorityText,
  })
  const notesText = await readFile(fixture.notesPath, 'utf8')
  const notes = notesExcerptOf(notesText)
  const probes = probeDefsOf(fixture)
  const outcomes: Record<string, ProbeOutcome | undefined> = {}
  const durations: Record<string, number> = {}
  for (const probe of probes) {
    const startedAt = Date.now()
    outcomes[probe.id] = await runProbe(fixture.repo, probe)
    durations[probe.id] = Date.now() - startedAt
  }
  const probeEvidence = probeEvidenceOf(probes, outcomes, durations)
  const sessionQuery = { readSession: async () => ({ events: sessionEvents() }) }
  const base = await candidateOf({ get: (name: string) => (name === 'sessionQuery' ? sessionQuery : undefined) }, 'session-replay')
  const ignoredExcerpt = await ignoredScopeExcerpt(fixture.repo, ignored, 2_400)
  const diffExcerpt = [plan.text, ignoredExcerpt].filter(part => part !== '').join('\n\n')
  const candidate: EvalCandidate = {
    ...base,
    probes: probeEvidence,
    changedPaths: merged,
    ignoredScopePaths: ignoredRecent.slice(0, CHANGED_PATHS_CAP).map(file => `${file.path} (${file.size} B)`),
    diffExcerpt,
    diffStat,
    diffOmitted: plan.omitted,
    diffTruncated: plan.truncated,
    notesExcerpt: notes.text,
  }
  const store = new GuardStore(fixture.data)
  const milestoneTasks = MILESTONE_TASK_IDS.map(id => guardTaskOf(fixture, id, `里程碑回放任务 ${id}`, now))
  const material = await materialOf(store, milestoneTasks, { cwd: fixture.repo })
  const state = guardStateOf([task], acceptanceOf(fixture), now)
  const payload = await captureInitialPayload(state, task, candidate)
  const milestoneNotesBytes = await Promise.all(MILESTONE_TASK_IDS.map(async id => (await stat(fixture.milestoneNotes[id])).size))
  const rawLog = await readFile(join(fixture.repo, PROBE_LOG), 'utf8')
  return {
    scale: {
      tracked: fixture.tracked.length,
      ignored: fixture.ignored.length,
      declarations: DECLARATION_COUNT,
      probeLogBytes: (await stat(join(fixture.repo, fixture.probeLog.path))).size,
      pngBytes: (await stat(join(fixture.repo, fixture.png.path))).size,
      milestoneNotesBytes,
    },
    i1: {
      named: [...fixture.namedTracked],
      report: { text: plan.text, omitted: [...plan.omitted], truncated: [...plan.truncated] },
      priorityText,
    },
    i2: {
      changed: [...changed],
      tracked: fixture.tracked.filter(path => changed.includes(path)),
      untracked: [...untracked],
      ignored: ignoredRecent.map(file => file.path),
      merged: [...merged],
      diffStat,
      png: fixture.png.path,
      pngSize: PNG_BYTES,
    },
    i3: {
      firstDeclaration: firstDeclarationOf(notesText),
      latestDeclaration: latestDeclarationOf(notesText),
      excerpt: notes.text,
      snapshotDeclaration: notes.snapshot.declaration,
      firstDeclarationMarker: FIRST_DECLARATION_MARKER,
    },
    i4: {
      tail: PROBE_LOG_TAIL,
      probes: probeEvidence.map(plainProbeOf),
      payloadProbes: payloadProbesOf(payload.messages),
      logHead: probeOutputExcerpt(rawLog.slice(0, PROBE_EXCERPT_CAP)),
      logProbeId: LOG_PROBE_ID,
      emptyProbeId: EMPTY_PROBE_ID,
    },
    i5: {
      taskIds: [...MILESTONE_TASK_IDS],
      markers: Object.fromEntries(MILESTONE_TASK_IDS.map(id => [id, milestoneMarkerOf(id)])),
      notesBytes: milestoneNotesBytes,
      material: { facts: material.facts, notes: material.notes },
    },
    i6: {
      latestReply: latestReplyText(),
      summary: base.summary,
      payloadMessages: [...payload.messages],
      budget: INITIAL_PAYLOAD_BUDGET,
      parts: {
        diffExcerptBytes: Buffer.byteLength(diffExcerpt, 'utf8'),
        notesExcerptBytes: Buffer.byteLength(notes.text, 'utf8'),
        probeExcerptBytes: probeEvidence.map(probe => Buffer.byteLength(probe.outputExcerpt ?? '', 'utf8')),
      },
    },
  }
}

function fixtureDetails(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { scale } = outputs
  if (scale.tracked !== TRACKED_COUNT) details.push(`tracked 改动应为 ${TRACKED_COUNT}，实际 ${scale.tracked}`)
  if (scale.ignored < IGNORED_COUNT) details.push(`ignored 产物应为 ${IGNORED_COUNT}，实际 ${scale.ignored}`)
  if (scale.declarations !== DECLARATION_COUNT) details.push(`完成声明应为 ${DECLARATION_COUNT} 段，实际 ${scale.declarations}`)
  if (scale.probeLogBytes < PROBE_LOG_BYTES) details.push(`探针日志应 ≥ ${PROBE_LOG_BYTES} B，实际 ${scale.probeLogBytes} B`)
  if (scale.pngBytes !== PNG_BYTES) details.push(`PNG 应为 ${PNG_BYTES} B，实际 ${scale.pngBytes} B`)
  for (const [index, bytes] of scale.milestoneNotesBytes.entries()) {
    if (bytes < MILESTONE_NOTES_BYTES) details.push(`里程碑任务 ${index + 1} 的 notes 应 ≥ ${MILESTONE_NOTES_BYTES} B，实际 ${bytes} B`)
  }
  // The fixture only discriminates while the ignored names sort first: if the
  // alphabetically-first 30 paths include a tracked change, a joint sort would
  // not have displaced anything and I2 would pass for the wrong reason.
  const firstThirty = [...outputs.i2.ignored, ...outputs.i2.changed].sort().slice(0, 30)
  if (firstThirty.length === 0 || firstThirty.some(path => outputs.i2.changed.includes(path))) {
    details.push('夹具不再具有挤出威胁：字母序前 30 个路径含 tracked 改动')
  }
  return details
}

function i1Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { report, named } = outputs.i1
  if (report.text === '') details.push('证据报告为空：没有任何文件进入候选')
  for (const path of named) {
    const omitted = report.omitted.find(item => item.path === path)
    if (omitted !== undefined) details.push(`验收点名文件被预算整段丢弃：${path}（${omitted.bytes} B）`)
    else if (!report.text.includes(`--- ${path} (`)) details.push(`验收点名文件未出现在证据报告：${path}`)
  }
  return details
}

function i2Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { merged, png, pngSize, diffStat, untracked, tracked, changed } = outputs.i2
  if (!changed.includes(png)) details.push(`未跟踪二进制不在 git 改动清单：${png}`)
  if (!untracked.includes(png)) details.push(`未跟踪二进制未被 untrackedPaths 识别：${png}`)
  if (!merged.includes(png)) details.push(`未跟踪二进制被挤出 changed_paths：${png}`)
  for (const path of tracked) {
    if (!merged.includes(path)) details.push(`tracked 改动被 ignored 目录挤出 changed_paths：${path}`)
  }
  if (merged.length > CHANGED_PATHS_CAP) details.push(`changed_paths 超过 ${CHANGED_PATHS_CAP} 条：${merged.length}`)
  if (!diffStat.includes(png)) details.push(`diff_stat 未列出未跟踪二进制：${png}`)
  else if (!diffStat.includes(`${png} (${pngSize} B, untracked)`)) {
    details.push(`diff_stat 未标注未跟踪二进制的尺寸：${png}（期望 ${pngSize} B）`)
  }
  return details
}

function i3Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { latestDeclaration, excerpt, snapshotDeclaration, firstDeclarationMarker } = outputs.i3
  if (latestDeclaration === '') details.push('夹具没有生成任何「## 完成声明」')
  else {
    if (!latestDeclaration.includes(LATEST_DECLARATION_FACT)) details.push('最新声明的首要事实不在夹具里')
    if (!latestDeclaration.includes(LATEST_DECLARATION_TAIL)) details.push('最新声明的结尾标记不在夹具里')
    if (!excerpt.includes(latestDeclaration)) details.push('最新（第 5 段）完成声明未被完整展示')
  }
  if (snapshotDeclaration !== latestDeclaration) details.push('notesSnapshot 取到的不是最新一段声明')
  if (excerpt.includes(firstDeclarationMarker)) details.push('notes 摘要退回了第一段声明（旧行为）')
  return details
}

function probeExcerptOf(probes: readonly ReplayProbe[], id: string): string | undefined {
  return probes.find(probe => probe.id === id)?.outputExcerpt
}

function i4Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { probes, payloadProbes, tail, logProbeId, emptyProbeId } = outputs.i4
  const logProbe = probes.find(probe => probe.id === logProbeId)
  if (logProbe === undefined) details.push(`probe evidence 缺少日志探针：${logProbeId}`)
  else {
    const excerpt = logProbe.outputExcerpt
    if (excerpt === undefined) details.push('日志探针没有 outputExcerpt')
    else if (!excerpt.includes(tail)) details.push(`探针尾部汇总未进入 outputExcerpt：${tail}`)
    if ((logProbe.outputBytes ?? 0) === 0) details.push('日志探针 outputBytes 为 0：裁剪后的 payload 没有被记录')
    if (logProbe.exitCode !== 0) details.push(`日志探针 exitCode 应为 0，实际 ${String(logProbe.exitCode)}`)
  }
  const payloadExcerpt = probeExcerptOf(payloadProbes, logProbeId)
  if (payloadExcerpt === undefined) details.push('评估器输入的 deterministic_evidence.probes 缺少日志探针')
  else if (!payloadExcerpt.includes(tail)) details.push(`探针尾部汇总未进入评估器输入：${tail}`)
  const emptyProbe = probes.find(probe => probe.id === emptyProbeId)
  if (emptyProbe === undefined) details.push(`probe evidence 缺少空 stdout 重探针：${emptyProbeId}`)
  else {
    if (emptyProbe.outputBytes !== 0) details.push(`空 stdout 探针 outputBytes 应为 0，实际 ${String(emptyProbe.outputBytes)}`)
    if (emptyProbe.exitCode !== 0) details.push(`空 stdout 探针 exitCode 应为 0，实际 ${String(emptyProbe.exitCode)}`)
    if (emptyProbe.durationMs === undefined) details.push('空 stdout 探针缺少 durationMs：无法区分“跑过”和“没跑”')
    if (emptyProbe.result !== 'pass') details.push(`空 stdout 探针应判 pass，实际 ${emptyProbe.result}`)
  }
  return details
}

function i5Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { material, taskIds, markers, notesBytes } = outputs.i5
  if (taskIds.length < 3) details.push(`里程碑任务应 ≥ 3 个，实际 ${taskIds.length}`)
  for (const [index, id] of taskIds.entries()) {
    if (!material.facts.includes(`## ${id}`)) details.push(`里程碑 facts 缺少任务块：${id}`)
    if (!material.notes.includes(`## ${id}`)) details.push(`里程碑 notes 缺少任务块：${id}`)
    else if (!material.notes.includes(markers[id] ?? '')) details.push(`任务 ${id} 的摘要未出现：notes 配额被 break 丢掉`)
    if ((notesBytes[index] ?? 0) < MILESTONE_NOTES_BYTES) details.push(`任务 ${id} 的 notes 夹具不足 8 KiB`)
  }
  if (material.notes.trim() === '') details.push('里程碑 notes 材料为空')
  if (!material.facts.includes('diff_stat')) details.push('里程碑 facts 缺少 diff_stat')
  return details
}

function i6Details(outputs: ReplayOutputs): string[] {
  const details: string[] = []
  const { payloadMessages, budget, latestReply, summary, parts } = outputs.i6
  const payload = payloadMessages.join('\n')
  const bytes = Buffer.byteLength(payload, 'utf8')
  if (payloadMessages.length !== 3) details.push(`初始 payload 应拆成 3 段前缀缓存消息，实际 ${payloadMessages.length} 段`)
  if (bytes > budget) details.push(`初始 payload 超预算：${bytes} B > ${budget} B`)
  if (parts.diffExcerptBytes > DIFF_EXCERPT_CAP) details.push(`diff_excerpt 超预算：${parts.diffExcerptBytes} B > ${DIFF_EXCERPT_CAP} B`)
  if (parts.notesExcerptBytes > NOTES_EXCERPT_CAP) details.push(`notes_excerpt 超预算：${parts.notesExcerptBytes} B > ${NOTES_EXCERPT_CAP} B`)
  for (const [index, excerptBytes] of parts.probeExcerptBytes.entries()) {
    if (excerptBytes > PROBE_EXCERPT_CAP) details.push(`第 ${index + 1} 个探针 outputExcerpt 超预算：${excerptBytes} B`)
  }
  if (latestReply === '') details.push('夹具没有最新一条 assistant 回复')
  else {
    // The payload is JSON: newlines and quotes inside the reply are escaped there.
    const encoded = JSON.stringify(latestReply).slice(1, -1)
    if (!payload.includes(latestReply) && !payload.includes(encoded)) details.push('最新一条 assistant 回复未完整进入 payload（反向截断）')
  }
  if (!summary.includes(latestReply)) details.push('candidate.summary 丢失了最新一条回复')
  if (summary.length > SUMMARY_CHAR_BUDGET) details.push(`summary 超出 ${SUMMARY_CHAR_BUDGET} 字符预算：${summary.length}`)
  return details
}

function checkOf(id: InvariantId, details: readonly string[], note = ''): ReplayCheck {
  return { id, title: INVARIANT_TITLES[id], ok: details.length === 0, details: [...details], note }
}

/** Bytes of the payload exactly as the provider receives it (segments joined by newlines). */
function payloadBytesOf(outputs: ReplayOutputs): number {
  return Buffer.byteLength(outputs.i6.payloadMessages.join('\n'), 'utf8')
}

/** The measured fact each PASS line prints, so a green gate is not bare. */
function noteOf(id: InvariantId, outputs: ReplayOutputs): string {
  switch (id) {
    case 'FIXTURE':
      return `${String(outputs.scale.tracked)} tracked / ${String(outputs.scale.ignored)} ignored / ${String(outputs.scale.declarations)} 段声明 / ${String(outputs.scale.probeLogBytes)} B 日志 / ${String(outputs.scale.pngBytes)} B PNG`
    case 'I1':
      return `${String(outputs.i1.named.length)}/${String(outputs.i1.named.length)} 个验收点名文件在证据报告（omitted ${String(outputs.i1.report.omitted.length)}）`
    case 'I2':
      return `${String(outputs.i2.tracked.length)} tracked + PNG 均在 changed_paths（${String(outputs.i2.merged.length)} 条），diff_stat 含 ${String(outputs.i2.pngSize)} B 尺寸`
    case 'I3':
      return `第 ${String(DECLARATION_COUNT)} 段声明 ${String(Buffer.byteLength(outputs.i3.latestDeclaration, 'utf8'))} B 完整可见`
    case 'I4':
      return `探针尾部“${outputs.i4.tail}”在 outputExcerpt 与 deterministic_evidence.probes`
    case 'I5':
      return `${String(outputs.i5.taskIds.length)}/${String(outputs.i5.taskIds.length)} 任务各有配额（notes ${String(outputs.i5.material.notes.length)} 字符）`
    case 'I6': {
      // The note states the measured facts, so it stays truthful even when a
      // consumer prints it next to a FAIL line.
      const bytes = payloadBytesOf(outputs)
      const payload = outputs.i6.payloadMessages.join('\n')
      const encoded = JSON.stringify(outputs.i6.latestReply).slice(1, -1)
      const complete = outputs.i6.latestReply !== ''
        && (payload.includes(outputs.i6.latestReply) || payload.includes(encoded))
      const within = bytes <= outputs.i6.budget
      return `payload ${String(bytes)} B ${within ? '≤' : '>'} ${String(outputs.i6.budget)} B，最新回复${complete ? '完整' : '不完整'}`
    }
  }
}

/** Turn one replayed pipeline into the invariant verdicts. */
export function verifyOutputs(outputs: ReplayOutputs): ReplayVerdict {
  const checks: ReplayCheck[] = [
    checkOf('FIXTURE', fixtureDetails(outputs), noteOf('FIXTURE', outputs)),
    checkOf('I1', i1Details(outputs), noteOf('I1', outputs)),
    checkOf('I2', i2Details(outputs), noteOf('I2', outputs)),
    checkOf('I3', i3Details(outputs), noteOf('I3', outputs)),
    checkOf('I4', i4Details(outputs), noteOf('I4', outputs)),
    checkOf('I5', i5Details(outputs), noteOf('I5', outputs)),
    checkOf('I6', i6Details(outputs), noteOf('I6', outputs)),
  ]
  const failures: ReplayFailure[] = checks.flatMap(check => check.details.map(detail => ({ invariant: check.id, detail })))
  return { ok: failures.length === 0, checks, failures }
}

/** Every fixture artefact the replay needs, named so a missing one is printable. */
async function missingArtifacts(fixture: ReplayFixture): Promise<string[]> {
  const missing: string[] = []
  for (const artifact of fixture.artifacts) {
    try {
      await stat(artifact.path)
    } catch {
      missing.push(`缺失夹具文件：${artifact.label}（${artifact.path}）`)
    }
  }
  return missing
}

export interface VerifyReplayOptions {
  fixture?: ReplayFixture
  omit?: OmitTarget[]
  mutate?: (outputs: ReplayOutputs) => void
}

/**
 * The gate entry point: build (or reuse) the fixture, replay the pipeline and
 * verify the invariants. A missing fixture file is reported, never thrown.
 */
export async function verifyReplay(input: ReplayFixture | VerifyReplayOptions = {}): Promise<ReplayVerdict> {
  const options: VerifyReplayOptions = 'repo' in input ? { fixture: input } : input
  const own = options.fixture === undefined
  let fixture: ReplayFixture
  try {
    fixture = options.fixture ?? await makeFixture(options.omit === undefined ? {} : { omit: options.omit })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, checks: [], failures: [{ invariant: 'FIXTURE', detail: `无法生成夹具：${detail}` }] }
  }
  try {
    const missing = await missingArtifacts(fixture)
    if (missing.length > 0) {
      return { ok: false, checks: [checkOf('FIXTURE', missing)], failures: missing.map(detail => ({ invariant: 'FIXTURE', detail })) }
    }
    const outputs = await replayPipeline(fixture)
    options.mutate?.(outputs)
    return verifyOutputs(outputs)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, checks: [], failures: [{ invariant: 'FIXTURE', detail: `回放异常：${detail}` }] }
  } finally {
    if (own) await fixture.cleanup()
  }
}

export { PROBE_LOG_PATH, PROBE_LOG_TAIL, MILESTONE_TASK_IDS }
export type { OmitTarget } from './fixture'
export type { MilestoneTaskId }

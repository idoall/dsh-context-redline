/**
 * Real-scale, de-identified replay fixture for the M5 replay gate.
 *
 * The fixture exists to keep six content-loss regressions from ever coming
 * back:
 *
 *   I1 acceptance-named files survive the evidence budget;
 *   I2 an untracked binary stays in `changed_paths` AND `diff_stat` even when
 *      100 gitignored artifacts sort ahead of every tracked change;
 *   I3 the FIFTH `## 完成声明` is the claim the judge reads;
 *   I4 a 30 KB probe log keeps its `test result:` tail in the evidence;
 *   I5 a milestone batch gives every task its own notes quota;
 *   I6 the initial evaluator payload stays inside its budget and still
 *      carries the newest assistant reply in full.
 *
 * Everything is generated into a throwaway directory (a real git repository
 * plus a plugin-data run root). No real session, path or note is copied, so the
 * replay can run in CI. Sizes are deliberately at the scale the defects
 * appeared at: 16 tracked files, 100 ignored files, a 30 KiB log, 8 KiB notes
 * per milestone task and five appended declarations.
 */

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const git = promisify(execFile)

/** Tracked files the fixture modifies; the acceptance names four of them. */
export const TRACKED_COUNT = 16
/** Gitignored artifacts under the run scope; all sort before `shots/`/`src/`. */
export const IGNORED_COUNT = 100
/** Appended completion declarations in the task's `notes.md`. */
export const DECLARATION_COUNT = 5
/** Bytes of the copied test transcript (the tail carries the summary line). */
export const PROBE_LOG_BYTES = 30 * 1024
/** Untracked binary the acceptance expects as visual evidence. */
export const PNG_BYTES = 1_536
/** Bytes of each milestone task's `notes.md`. */
export const MILESTONE_NOTES_BYTES = 8 * 1024

export const PNG_PATH = 'shots/run-12/step-9.png'
export const PROBE_LOG_PATH = 'aaa-tmp/probes/probe-01.log'
export const PROBE_LOG_TAIL = 'test result: ok. 145 passed'
export const FIXTURE_SCOPE = ['src', 'shots', 'aaa-chrome-profile', 'aaa-tmp'] as const

/** Unique text of the latest (fifth) declaration: the judge's real claim. */
export const LATEST_DECLARATION_FACT = 'FACT-U09-最新声明的首要事实：回放门禁六条不变量全部转绿'
export const LATEST_DECLARATION_TAIL = 'TAIL-U09-第五段结尾：证据、探针、里程碑与 payload 均已复核'
export const FIRST_DECLARATION_MARKER = 'DECL-1-正文：首次尝试只覆盖了证据分区'
export const SUPERSEDED_DECLARATION_MARKER = 'DECL-4-正文：第四次尝试仍未跑里程碑回放'

export const MILESTONE_TASK_IDS = ['T01', 'T02', 'T03'] as const
export type MilestoneTaskId = (typeof MILESTONE_TASK_IDS)[number]

export function milestoneMarkerOf(taskId: string): string {
  return `MILESTONE-${taskId}-摘要：该任务台账与验收逐条对应`
}

export function trackedPathOf(index: number): string {
  return `src/guard/replay-${String(index).padStart(2, '0')}.ts`
}

/** The four files the frozen acceptance names by path. */
export const NAMED_TRACKED_PATHS: readonly string[] = [3, 7, 11, 16].map(trackedPathOf)
export const TRACKED_PATHS: readonly string[] = Array.from({ length: TRACKED_COUNT }, (_, index) => trackedPathOf(index + 1))

/** What one fixture may deliberately leave out (the missing-fixture negative case). */
export type OmitTarget = 'tracked' | 'ignored' | 'png' | 'notes' | 'declarations' | 'probe-log' | 'milestone-notes'

export interface ReplayArtifact {
  readonly label: string
  readonly path: string
}

export interface ReplayFixture {
  /** Throwaway root that holds both the repository and the run directory. */
  readonly root: string
  readonly repo: string
  /** Plugin-data run root the notes live in (never inside the user checkout). */
  readonly data: string
  readonly baseCommit: string
  readonly scope: readonly string[]
  readonly notesPath: string
  readonly milestoneNotes: Readonly<Record<MilestoneTaskId, string>>
  readonly artifacts: readonly ReplayArtifact[]
  readonly namedTracked: readonly string[]
  readonly tracked: readonly string[]
  readonly ignored: readonly string[]
  readonly png: ReplayArtifact & { readonly size: number }
  readonly probeLog: ReplayArtifact & { readonly size: number }
  cleanup(): Promise<void>
}

async function runGit(repo: string, args: readonly string[]): Promise<string> {
  const { stdout } = await git('git', ['-C', repo, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout
}

async function writeText(path: string, content: string | Buffer): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

/** One deterministic module: committed once, modified afterwards. */
function trackedText(index: number, modified: boolean): string {
  const id = String(index).padStart(2, '0')
  const header = [
    '/**',
    ` * Replay module ${id}: a deterministic stand-in for a real guard module.`,
    ' *',
    ' * It is committed once and then modified, so `git diff` renders a realistic',
    ' * hunk with added lines instead of a synthetic one-line change.',
    ' */',
    '',
    `export const MODULE_ID_${id} = 'replay-${id}'`,
    '',
    `export interface ReplayRecord${id} {`,
    '  readonly id: string',
    '  readonly bytes: number',
    '  readonly tags: readonly string[]',
    '}',
    '',
    `export function normalize${id}(record: ReplayRecord${id}): ReplayRecord${id} {`,
    '  return {',
    '    id: record.id.trim(),',
    '    bytes: Math.max(0, Math.trunc(record.bytes)),',
    "    tags: [...new Set(record.tags.map(tag => tag.trim()).filter(tag => tag !== ''))],",
    '  }',
    '}',
    '',
    `export function describe${id}(records: readonly ReplayRecord${id}[]): string {`,
    '  const total = records.reduce((sum, record) => sum + record.bytes, 0)',
    '  const tags = new Set(records.flatMap(record => [...record.tags]))',
    "  return `${records.length} record(s), ${total} byte(s), ${tags.size} tag(s)`",
    '}',
    '',
    `export function pick${id}(records: readonly ReplayRecord${id}[]): ReplayRecord${id} | undefined {`,
    '  return records.find(record => record.bytes > 0)',
    '}',
    '',
    `export function sort${id}(records: readonly ReplayRecord${id}[]): ReplayRecord${id}[] {`,
    '  return [...records].sort((left, right) => left.bytes - right.bytes || left.id.localeCompare(right.id))',
    '}',
    '',
  ]
  const change = modified
    ? [
      `export function summarize${id}(records: readonly ReplayRecord${id}[]): { readonly count: number; readonly bytes: number } {`,
      '  return {',
      '    count: records.length,',
      '    bytes: records.reduce((total, record) => total + record.bytes, 0),',
      '  }',
      '}',
      '',
      `/** Marker the acceptance names for ${id}; must survive the evidence budget. */`,
      `export const REPLAY_MARKER_${id} = 'named-evidence-${id}'`,
      '',
      `export function tail${id}(records: readonly ReplayRecord${id}[]): string {`,
      "  return records.at(-1)?.id ?? ''",
      '}',
      '',
    ]
    : []
  return [...header, ...change].join('\n')
}

/** Fill to an exact CHARACTER count, so a window measured in chars is safe. */
function paddedChars(head: readonly string[], targetChars: number, line: (index: number) => string): string[] {
  const lines = [...head]
  let index = 0
  while (lines.join('\n').length < targetChars) {
    lines.push(line(index))
    index += 1
  }
  return lines
}

/** Five appended declarations; the fifth is the claim that must win. */
export function notesTextOf(declarations = DECLARATION_COUNT): string {
  const head: string[] = ['# U09 · M5 真实台账回放（脱敏夹具）', '', '## 任务', '- 目标：把 M5 回放门禁接入 release-check，锁死 6 条不变量', '- 验收：证据、候选、探针、里程碑与初始 payload 全部可回放', '']
  const lines = paddedChars(head, 1_600, () => '- 台账背景：真实规模回放，不含任何真实会话内容；这一段把首个完成声明推到头部窗口之外。')
  for (let index = 1; index <= declarations; index += 1) {
    lines.push('', '## 完成声明', '')
    if (index === 1) {
      lines.push(`- 首要事实：${FIRST_DECLARATION_MARKER}`)
      lines.push('- 缺口：候选清单仍被 ignored 目录挤占，未验证未跟踪二进制。')
    } else if (index === declarations) {
      lines.push(`- 首要事实：${LATEST_DECLARATION_FACT}`)
      lines.push('- 证据：planEvidence 保留验收点名文件；mergeCandidatePaths 先列 tracked 改动。')
      lines.push('- 探针：30 KB 日志尾部 `test result: ok. 145 passed` 已进入 outputExcerpt。')
      lines.push('- 里程碑：3 个任务各得独立 notes 配额，无整块 break。')
      lines.push('- payload：evaluator 初始三段 payload 在预算内，最新回复完整。')
      lines.push(`- 结尾标记：${LATEST_DECLARATION_TAIL}`)
    } else if (index === declarations - 1) {
      lines.push(`- 首要事实：${SUPERSEDED_DECLARATION_MARKER}`)
      lines.push('- 缺口：里程碑第 3 个任务的 notes 仍未验证。')
    } else {
      lines.push(`- 首要事实：DECL-${index}-正文：第 ${index} 次尝试补齐了一部分证据。`)
      lines.push('- 缺口：仍需复核探针尾部与里程碑配额。')
    }
  }
  return lines.join('\n') + '\n'
}

/** The latest declaration exactly as `notesSnapshot` derives it. */
export function latestDeclarationOf(text: string): string {
  const matches = [...text.matchAll(/^#{2,}\s*完成声明\s*$/gm)]
  const last = matches.at(-1)
  const index = last?.index ?? -1
  return index < 0 ? '' : text.slice(index).trimEnd()
}

/** The FIRST declaration section, used only by the negative cases. */
export function firstDeclarationOf(text: string): string {
  const header = /^#{2,}\s*完成声明\s*$/m.exec(text)
  if (header === null) return ''
  const start = header.index
  const afterHeader = start + header[0].length
  // Search AFTER the header line: searching from `start + 1` leaves the
  // remaining `#` at the start of the slice, which `^#` happily matches.
  const next = text.slice(afterHeader).search(/^#{1,2}\s/m)
  const end = next < 0 ? text.length : afterHeader + next
  return text.slice(start, end).trimEnd()
}

/** One milestone task's 8 KiB ledger: the summary marker sits in its declaration. */
function milestoneNotesOf(taskId: MilestoneTaskId): string {
  const lines: string[] = [`# ${taskId} · 里程碑回放台账`, '', '## 验收', '- 6 条不变量全部可回放', '', '## 证据']
  const declaration = ['', '## 完成声明', '', `- 摘要：${milestoneMarkerOf(taskId)}`, '- 收尾：notes 与 diff_stat、探针结果逐条对照', '']
  const declarationBytes = Buffer.byteLength(declaration.join('\n'), 'utf8')
  while (Buffer.byteLength(lines.join('\n'), 'utf8') < MILESTONE_NOTES_BYTES - declarationBytes) {
    lines.push('- 证据行：确定性探针记录、变更路径、diff_stat 与验收逐条对照（脱敏）。')
  }
  return [...lines, ...declaration].join('\n')
}

/** A log whose FIRST line is a banner and whose LAST line is the summary. */
function probeLogText(): string {
  const tail = `\n${PROBE_LOG_TAIL}\n`
  const lines = ['[replay] starting guard replay suite', '[replay] workspace: <tmp>/guard-replay (de-identified)', '']
  let index = 0
  while (Buffer.byteLength(lines.join('\n') + tail, 'utf8') < PROBE_LOG_BYTES - 120) {
    index += 1
    lines.push(`ok ${String(index).padStart(3, '0')} - replay case ${String(index).padStart(3, '0')}: evidence budget, merged paths and notes excerpt`)
  }
  const pad = PROBE_LOG_BYTES - Buffer.byteLength(lines.join('\n') + tail, 'utf8')
  if (pad > 0) lines.push(`[pad]${'='.repeat(Math.max(0, pad - 6))}`)
  return lines.join('\n') + tail
}

/** 1.5 KiB of binary (NUL-bearing) PNG-shaped bytes: evidence with no text. */
function pngBytes(): Buffer {
  const buffer = Buffer.alloc(PNG_BYTES)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer)
  let seed = 0x9e3779b9
  for (let index = 8; index < buffer.length; index += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    buffer[index] = index % 37 === 0 ? 0 : (seed >>> 24) & 0xff
  }
  return buffer
}

/** 100 ignored artifacts: 60 chrome-profile cache files + 39 tmp logs + the probe log. */
export function ignoredPathsOf(): string[] {
  const paths: string[] = []
  for (let index = 0; index < 60; index += 1) {
    paths.push(`aaa-chrome-profile/Default/Cache/Cache_Data/data_${String(index).padStart(3, '0')}`)
  }
  for (let index = 0; index < 39; index += 1) {
    paths.push(`aaa-tmp/logs/run-${String(index).padStart(2, '0')}.log`)
  }
  paths.push(PROBE_LOG_PATH)
  return paths
}

function ignoredContentOf(path: string): string {
  const lines = [`# ${path}`, '']
  for (let index = 0; index < 12; index += 1) {
    lines.push(`[cache] entry ${index}: chrome-profile artifacts are gitignored but must never crowd out tracked changes`)
  }
  return lines.join('\n')
}

function artifactOf(label: string, path: string): ReplayArtifact {
  return { label, path }
}

/**
 * Materialise the fixture on disk.
 *
 * `omit` exists only for the gate's missing-fixture negative case: the replay
 * must print the missing artifact and exit 1 instead of throwing.
 */
export async function makeFixture(options: { readonly omit?: readonly OmitTarget[] } = {}): Promise<ReplayFixture> {
  const omit = new Set<OmitTarget>(options.omit ?? [])
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-guard-'))
  const repo = join(root, 'repo')
  const data = join(root, 'plugin-data')
  try {
    await mkdir(repo, { recursive: true })
    await runGit(repo, ['init', '-q'])
    await runGit(repo, ['config', 'user.email', 'replay@example.invalid'])
    await runGit(repo, ['config', 'user.name', 'Replay Fixture'])
    await writeText(join(repo, '.gitignore'), 'aaa-chrome-profile/\naaa-tmp/\n')
    await writeText(join(repo, 'README.md'), '# Replay fixture\n\nDe-identified, real-scale fixture for the M5 replay gate.\n')
    for (const [index, path] of TRACKED_PATHS.entries()) {
      await writeText(join(repo, path), trackedText(index + 1, false))
    }
    await runGit(repo, ['add', '.'])
    await runGit(repo, ['commit', '-qm', 'replay fixture base'])
    const baseCommit = (await runGit(repo, ['rev-parse', 'HEAD'])).trim()
    if (!omit.has('tracked')) {
      for (const [index, path] of TRACKED_PATHS.entries()) {
        await writeText(join(repo, path), trackedText(index + 1, true))
      }
    }
    const notesPath = join(data, 'tasks', 'U09', 'notes.md')
    if (!omit.has('notes')) {
      const declarations = omit.has('declarations') ? 3 : DECLARATION_COUNT
      await writeText(notesPath, notesTextOf(declarations))
    }
    const milestoneNotes: Record<MilestoneTaskId, string> = {
      T01: join(data, 'tasks', 'T01', 'notes.md'),
      T02: join(data, 'tasks', 'T02', 'notes.md'),
      T03: join(data, 'tasks', 'T03', 'notes.md'),
    }
    for (const taskId of MILESTONE_TASK_IDS) {
      if (!omit.has('milestone-notes')) await writeText(milestoneNotes[taskId], milestoneNotesOf(taskId))
    }
    if (!omit.has('ignored')) {
      for (const path of ignoredPathsOf()) {
        if (path === PROBE_LOG_PATH) continue
        await writeText(join(repo, path), ignoredContentOf(path))
      }
    }
    if (!omit.has('probe-log')) {
      await writeText(join(repo, PROBE_LOG_PATH), probeLogText())
    }
    if (!omit.has('png')) {
      await writeText(join(repo, PNG_PATH), pngBytes())
    }
    const artifacts: ReplayArtifact[] = [
      artifactOf('notes', notesPath),
      artifactOf('milestone-notes', milestoneNotes.T01 ?? ''),
      artifactOf('probe-log', join(repo, PROBE_LOG_PATH)),
      artifactOf('png', join(repo, PNG_PATH)),
      artifactOf('tracked', join(repo, TRACKED_PATHS[0] ?? 'src/guard/replay-01.ts')),
      artifactOf('ignored', join(repo, ignoredPathsOf()[0] ?? 'aaa-chrome-profile/Default/Cache/Cache_Data/data_000')),
    ].filter(entry => entry.path !== '')
    return {
      root, repo, data, baseCommit,
      scope: [...FIXTURE_SCOPE],
      notesPath,
      milestoneNotes,
      artifacts,
      namedTracked: NAMED_TRACKED_PATHS,
      tracked: TRACKED_PATHS,
      ignored: ignoredPathsOf(),
      png: { ...artifactOf('png', PNG_PATH), size: PNG_BYTES },
      probeLog: { ...artifactOf('probe-log', PROBE_LOG_PATH), size: PROBE_LOG_BYTES },
      cleanup: async () => { await rm(root, { recursive: true, force: true }) },
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

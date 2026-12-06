/**
 * Deterministic evidence assembly for the independent evaluator.
 *
 * The evaluator sees only this module's output, never the session history. Two
 * properties decide whether it can judge at all:
 *
 * 1. **Every file the acceptance names must survive the budget.** The old rule
 *    clipped one concatenated diff at 4000 bytes from the front, so a 10 KB
 *    `README.md` (which sorts first) hid `config.rs` for six consecutive
 *    evaluations, and an honest judge answered `insufficient` six times.
 * 2. **A cut must read as a cut.** A budget that silently drops a file is
 *    indistinguishable from a file that never changed. Every absorbed file is
 *    reported with its full size, and every clipped file carries its shown size.
 *
 * Both rules are pure functions here so they can be tested without git or a
 * model: `planEvidence` (pools, ranking, per-file allocation) and
 * `notesExcerptOf` (declaration-first notes excerpt).
 *
 * A third rule decides HOW one file is cut, because a head-only prefix is not
 * a smaller version of the evidence — it is the half that does not contain the
 * claim:
 *
 * 3. **The cut matches the file's shape.** A code diff keeps every hunk header
 *    and every changed line, shrinking only incidental context; a log, test
 *    transcript or report keeps its head, its END (the `test result:` line and
 *    the last stack frame) and the ±3-line window around each acceptance
 *    keyword. Every cut states its line ranges and total, so a shortened file
 *    is never mistaken for a complete one. All cuts are UTF-8 safe and binary
 *    or empty files are named instead of dropped.
 */

import { createHash } from 'node:crypto'

/** One file's evidence, already read from git or disk. */
export interface EvidencePiece {
  readonly path: string
  /** The full text this piece would show if the budget allowed it. */
  readonly text: string
  readonly kind: 'tracked' | 'untracked'
  /** Bytes of `text`; kept explicit so callers never re-encode giant strings. */
  readonly totalBytes: number
}

export interface EvidenceLimits {
  /** Total bytes for the whole plan, both pools together. */
  readonly total: number
  /** Share of `total` reserved for tracked diffs; the rest goes to untracked. */
  readonly trackedShare: number
  /** Every included file gets at least this many bytes (budget permitting). */
  readonly floor: number
  /** No single file may take more than this. */
  readonly cap: number
  /** Task title + acceptance + scope: a path named here outranks everything. */
  readonly priorityText: string
  /** Extra acceptance keywords whose hits keep their ±3-line window. */
  readonly keywords?: readonly string[]
}

export interface EvidenceReport {
  readonly text: string
  /** Files that received no budget at all. */
  readonly omitted: readonly { readonly path: string; readonly bytes: number }[]
  /** Files shown only partially, with the shown and full byte counts. */
  readonly truncated: readonly { readonly path: string; readonly shown: number; readonly total: number }[]
}

const SOURCE_EXT = new RegExp(
  '\\.(?:rs|ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|kts|rb|c|h|cc|cpp|hpp|cs|swift|m|mm|sh|bash|zsh|ps1|sql|'
  + 'toml|json|jsonc|ya?ml|ini|cfg|conf|env|proto|graphql|vue|svelte)$',
  'i',
)
const NOISE_EXT = /\.(?:lock)$/i
const NOISE_NAME = /^(?:readme|changelog|changes|license|licence|notice|upstream|contributing|codeowners)(?:\.|$)/i

/** True when `path` (or its basename) appears in the frozen card text. */
function namedByCard(path: string, priorityText: string): boolean {
  if (priorityText === '') return false
  const text = priorityText.toLowerCase()
  if (text.includes(path.toLowerCase())) return true
  const base = path.split('/').at(-1) ?? path
  return base.length >= 4 && text.includes(base.toLowerCase())
}

/**
 * Lower sorts first:
 *   0 = source/config named by the card (so `services/.../server.go` always
 *       outranks `docs/.../00-index.md` even when both appear in `scope`)
 *   1 = non-code artifact named by the card (docs, reports, evidence)
 *   2 = other source/config
 *   3 = other artifacts (reports, logs, docs)
 *   4 = repository furniture (README, lockfiles)
 */
export function evidenceRank(piece: Pick<EvidencePiece, 'path'>, priorityText: string): number {
  const path = piece.path
  const base = path.split('/').at(-1) ?? path
  if (namedByCard(path, priorityText)) return SOURCE_EXT.test(base) ? 0 : 1
  if (NOISE_EXT.test(base) || NOISE_NAME.test(base)) return 4
  if (SOURCE_EXT.test(base)) return 2
  return 3
}

/** Clip to a UTF-8 byte budget without splitting a code point. */
export function clipBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > maxBytes) break
    out += char
    used += bytes
  }
  return out
}

/** UTF-8 continuation bytes are `10xxxxxx`; a clip must never start or end on one. */
function isContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000
}

/** The longest suffix of `text` within `maxBytes`, starting on a character boundary. */
export function tailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while (start < bytes.length && isContinuationByte(bytes[start] ?? 0)) start += 1
  return bytes.subarray(start).toString('utf8')
}

function byteLengthOf(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** True when `path` names a source/config file, whose evidence is a diff. */
export function isCodePath(path: string): boolean {
  const base = path.split('/').at(-1) ?? path
  return SOURCE_EXT.test(base)
}

/** A NUL byte is the binary sentinel; such a file has no text to excerpt. */
function isBinaryText(text: string): boolean {
  return text.includes('\u0000')
}

function looksLikeUnifiedDiff(text: string): boolean {
  return /^@@ /m.test(text) || /^diff --git /m.test(text)
}

/**
 * Phrases a log, test transcript or report proves itself with.
 *
 * These are deliberately failure/summary shaped: a hit keeps its ±3-line
 * window, so the budget is spent on the lines a judge can rule on, not on a
 * generic word that appears in every line.
 */
const ACCEPTANCE_MARKERS = [
  'test result', 'failed', 'failure', 'error:', 'panic', 'traceback', 'success',
] as const

/**
 * Keywords whose hit windows must survive an excerpt.
 *
 * Two sources, both from the frozen card: the phrases above, and the
 * identifiers/paths/versions the acceptance itself names. An ordinary English
 * word in the card is NOT a keyword — it would match every line and spend the
 * window budget on noise.
 */
export function evidenceKeywords(priorityText: string, extra: readonly string[] = []): string[] {
  const found = new Set<string>()
  for (const value of [...extra, ...ACCEPTANCE_MARKERS]) {
    const keyword = value.trim().toLowerCase()
    if (keyword !== '') found.add(keyword)
  }
  for (const match of priorityText.matchAll(/[A-Za-z_][A-Za-z0-9_./-]{3,}/g)) {
    const token = match[0]
    if (/(?:[_./\d])/.test(token) || /[A-Z]/.test(token)) found.add(token.toLowerCase())
  }
  return [...found]
}

export interface ExcerptRequest {
  /** UTF-8 byte target for the returned body. */
  readonly maxBytes: number
  /** Acceptance keywords whose hits keep their ±3-line window. */
  readonly keywords?: readonly string[]
  /** Keep complete diff change lines and shrink only incidental context. */
  readonly diff?: boolean
}

export interface ExcerptResult {
  readonly text: string
  /** `lines 1-120, 940-1024 / 1024`; absent when the whole text is returned. */
  readonly coverage?: string
  /** True when anything was dropped. */
  readonly clipped: boolean
}

/** Share of a non-code budget kept from the head: the run's setup. */
const HEAD_SHARE = 0.3
/** Share kept from the tail: `test result:`, the last stack frame, the verdict. */
const TAIL_SHARE = 0.4
/** Context lines kept on each side of an acceptance keyword hit. */
const KEYWORD_RADIUS = 3
/** Room reserved for the omission markers the assembly inserts. */
const MARKER_ALLOWANCE = 240
/** Never keep more windows than this: the budget is tiny and windows are broad. */
const MAX_KEYWORD_WINDOWS = 6
/** Context lines a compressed code hunk keeps. */
const CONTEXT_LINES_PER_HUNK = 3
/** Bytes of a single probe payload the evaluator receives. */
const PROBE_EXCERPT_BYTES = 1500

interface ExcerptUnit {
  readonly text: string
  readonly bytes: number
}

function lineUnitsOf(text: string): ExcerptUnit[] {
  const lines = text.split('\n')
  return lines.map((line, index) => {
    const unit = index === lines.length - 1 ? line : `${line}\n`
    return { text: unit, bytes: byteLengthOf(unit) }
  })
}

/** `lines a-b, c-d / total`: units are lines, so their indexes are line numbers. */
function lineCoverage(units: readonly ExcerptUnit[], keep: readonly boolean[]): string {
  const ranges: string[] = []
  let start = -1
  for (let index = 0; index <= units.length; index += 1) {
    const kept = index < units.length && keep[index]
    if (kept && start < 0) start = index
    if (!kept && start >= 0) {
      ranges.push(start === index - 1 ? `${start + 1}` : `${start + 1}-${index}`)
      start = -1
    }
  }
  return `lines ${ranges.join(', ')} / ${units.length}`
}

function assembleUnits(units: readonly ExcerptUnit[], keep: readonly boolean[]): string {
  const parts: string[] = []
  let index = 0
  while (index < units.length) {
    if (keep[index]) {
      parts.push(units[index]?.text ?? '')
      index += 1
      continue
    }
    let end = index
    let dropped = 0
    while (end < units.length && !keep[end]) {
      dropped += units[end]?.bytes ?? 0
      end += 1
    }
    const marker = `[... 省略 ${end - index} 行 / ${dropped} B ...]`
    const previous = parts.at(-1) ?? ''
    parts.push(previous === '' || previous.endsWith('\n') ? `${marker}\n` : `\n${marker}\n`)
    index = end
  }
  return parts.join('')
}

/**
 * Head + tail + keyword windows over whole lines.
 *
 * The tail always wins: a log's verdict is its last line, and a budget that
 * only keeps the head silently answers "no proof" for a run that passed.
 * Anything still over budget is given up from the head.
 */
function lineWindowExcerpt(text: string, maxBytes: number, keywords: readonly string[]): ExcerptResult {
  const units = lineUnitsOf(text)
  const content = Math.max(64, maxBytes - MARKER_ALLOWANCE)
  const keep = units.map(() => false)
  const headBudget = Math.floor(content * HEAD_SHARE)
  const tailBudget = Math.floor(content * TAIL_SHARE)
  let headUsed = 0
  for (const [index, unit] of units.entries()) {
    if (headUsed > 0 && headUsed + unit.bytes > headBudget) break
    keep[index] = true
    headUsed += unit.bytes
    if (headUsed > content) break
  }
  let tailUsed = 0
  for (const [offset, unit] of [...units].reverse().entries()) {
    if (tailUsed > 0 && tailUsed + unit.bytes > tailBudget) break
    keep[units.length - 1 - offset] = true
    tailUsed += unit.bytes
    if (tailUsed > content) break
  }
  let windowBudget = Math.max(0, content - headUsed - tailUsed)
  if (keywords.length > 0 && windowBudget > 0) {
    const windows: { start: number; end: number }[] = []
    for (let index = 0; index < units.length; index += 1) {
      const line = (units[index]?.text ?? '').toLowerCase()
      if (!keywords.some(keyword => line.includes(keyword))) continue
      const start = Math.max(0, index - KEYWORD_RADIUS)
      const end = Math.min(units.length - 1, index + KEYWORD_RADIUS)
      let already = false
      for (let cursor = start; cursor <= end; cursor += 1) if (keep[cursor]) already = true
      if (already) continue
      windows.push({ start, end })
      if (windows.length >= MAX_KEYWORD_WINDOWS) break
    }
    for (const window of windows) {
      let cost = 0
      for (let index = window.start; index <= window.end; index += 1) cost += units[index]?.bytes ?? 0
      if (cost > windowBudget) continue
      for (let index = window.start; index <= window.end; index += 1) keep[index] = true
      windowBudget -= cost
    }
  }
  let body = assembleUnits(units, keep)
  // Over budget: give up head content, never the tail. A shrink loop instead of
  // a `slice` keeps every code point boundary and every marker intact.
  for (let guard = 0; guard < units.length && byteLengthOf(body) > maxBytes; guard += 1) {
    let lastHead = -1
    for (let index = 0; index < units.length; index += 1) {
      if (keep[index]) lastHead = index
      else break
    }
    if (lastHead <= 0) break
    keep[lastHead] = false
    body = assembleUnits(units, keep)
  }
  return { text: body, clipped: body !== text, coverage: body === text ? undefined : lineCoverage(units, keep) }
}

/**
 * Head + tail + keyword windows over bytes.
 *
 * Used for a single pathological line (a minified report, one 10 KB line):
 * line ranges do not exist there, so the annotation counts bytes instead of
 * pretending to name lines.
 */
function byteWindowExcerpt(text: string, maxBytes: number, keywords: readonly string[]): ExcerptResult {
  const total = byteLengthOf(text)
  const content = Math.max(64, maxBytes - MARKER_ALLOWANCE)
  const head = clipBytes(text, Math.floor(content * HEAD_SHARE))
  const tail = tailBytes(text, Math.floor(content * TAIL_SHARE))
  const headBytes = byteLengthOf(head)
  const tailBytesUsed = byteLengthOf(tail)
  const middleStart = Math.min(head.length, text.length)
  const middleEnd = Math.max(middleStart, text.length - tail.length)
  /** Move an index off a surrogate pair so a slice never splits one. */
  const codePointStart = (index: number): number => {
    if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length))
    const code = text.charCodeAt(index)
    return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index
  }
  const codePointEnd = (index: number): number => {
    if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length))
    const code = text.charCodeAt(index)
    // Landing on a low surrogate: include the pair's second half.
    return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index
  }
  let window: { start: number; end: number } | null = null
  if (keywords.length > 0 && middleEnd > middleStart) {
    const lower = text.toLowerCase()
    for (const keyword of keywords) {
      const at = lower.indexOf(keyword, middleStart)
      if (at < 0 || at >= middleEnd) continue
      const start = codePointStart(Math.max(middleStart, at - 200))
      const end = codePointEnd(Math.min(middleEnd, at + keyword.length + 200))
      if (end > start) { window = { start, end }; break }
    }
  }
  const byteAt = (charIndex: number): number => byteLengthOf(text.slice(0, charIndex)) + 1
  const parts: string[] = [head]
  const ranges: string[] = [headBytes === 0 ? '0-0' : `1-${headBytes}`]
  let cursor = middleStart
  if (window !== null) {
    const before = text.slice(cursor, window.start)
    if (before !== '') parts.push(`\n[... 省略 ${byteLengthOf(before)} B ...]\n`)
    parts.push(text.slice(window.start, window.end))
    ranges.push(`${byteAt(window.start)}-${byteAt(window.end) - 1}`)
    cursor = window.end
  }
  const after = text.slice(cursor, middleEnd)
  if (after !== '') parts.push(`\n[... 省略 ${byteLengthOf(after)} B ...]\n`)
  parts.push(tail)
  if (tailBytesUsed > 0) ranges.push(`${total - tailBytesUsed + 1}-${total}`)
  return { text: parts.join(''), clipped: true, coverage: `bytes ${ranges.join(', ')} / ${total}` }
}

/**
 * A compressed unified diff: every hunk header and every +/- line is kept,
 * incidental context is reduced to a few framing lines per hunk.
 *
 * The old prefix clip cut in the middle of a hunk: the judge saw the first
 * file's change and never the second file, which is exactly the acceptance
 * evidence that sat further down the diff.
 */
function compactUnifiedDiff(text: string): { text: string; dropped: number; hunks: number } {
  const out: string[] = []
  let keptContext = 0
  let inHunk = false
  let hunks = 0
  let dropped = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true
      keptContext = 0
      hunks += 1
      out.push(line)
      continue
    }
    if (/^(?:diff |index |new file|deleted file|old mode|new mode|similarity index|rename |\\ )/.test(line)) {
      inHunk = false
      keptContext = 0
      out.push(line)
      continue
    }
    if (line.startsWith('+') || line.startsWith('-')) {
      out.push(line)
      continue
    }
    if (line.startsWith(' ')) {
      if (inHunk && keptContext >= CONTEXT_LINES_PER_HUNK) {
        dropped += 1
        continue
      }
      keptContext += 1
      out.push(line)
      continue
    }
    out.push(line)
  }
  return { text: out.join('\n'), dropped, hunks }
}

function diffExcerpt(text: string, maxBytes: number): ExcerptResult {
  const compacted = compactUnifiedDiff(text)
  const note = `hunks ${compacted.hunks}${compacted.dropped === 0 ? '' : `, -${compacted.dropped} 上下文行`}`
  if (byteLengthOf(compacted.text) <= maxBytes) {
    return { text: compacted.text, clipped: compacted.text !== text, coverage: note }
  }
  const inner = lineWindowExcerpt(compacted.text, maxBytes, [])
  return { text: inner.text, clipped: true, coverage: inner.coverage === undefined ? note : `${note}；${inner.coverage}` }
}

/**
 * The bounded body of one evidence piece.
 *
 * The shape decides the cut: a diff keeps its change lines, a log/report keeps
 * both ends plus the acceptance windows. Nothing here splits a code point or
 * throws on binary input.
 */
export function excerptBytes(text: string, request: ExcerptRequest): ExcerptResult {
  const total = byteLengthOf(text)
  if (total === 0 || total <= request.maxBytes) return { text, clipped: false }
  if (request.diff === true && looksLikeUnifiedDiff(text)) return diffExcerpt(text, request.maxBytes)
  const lines = text.split('\n')
  const longest = lines.reduce((max, line) => Math.max(max, byteLengthOf(line) + 1), 0)
  if (lines.length <= 1 || longest > request.maxBytes / 2) {
    return byteWindowExcerpt(text, request.maxBytes, request.keywords ?? [])
  }
  return lineWindowExcerpt(text, request.maxBytes, request.keywords ?? [])
}

/**
 * Head+tail clip of one probe payload: the banner first, the verdict last.
 *
 * Same shape as `probes.ts` `outputOf()` (which is the plugin's own log), but
 * bounded to what the evaluator payload can carry.
 */
export function probeOutputExcerpt(text: string, maxBytes: number = PROBE_EXCERPT_BYTES): string {
  const total = byteLengthOf(text)
  if (total <= maxBytes) return text
  const content = Math.max(32, maxBytes - 48)
  const head = clipBytes(text, Math.floor(content * 0.35))
  const tail = tailBytes(text, Math.floor(content * 0.65))
  const omitted = total - byteLengthOf(head) - byteLengthOf(tail)
  return `${head}\n[... 省略 ${omitted} B ...]\n${tail}`
}

/** Give `budget` to one ordered pool: floor for every file, then rank order. */
function allocate(pool: readonly EvidencePiece[], budget: number, floor: number, cap: number): Map<string, number> {
  const allocation = new Map<string, number>()
  if (pool.length === 0 || budget <= 0) {
    for (const piece of pool) allocation.set(piece.path, 0)
    return allocation
  }
  const floorShare = Math.min(floor, Math.floor(budget / pool.length))
  let used = 0
  for (const piece of pool) {
    const share = Math.min(piece.totalBytes, floorShare)
    allocation.set(piece.path, share)
    used += share
  }
  // Remaining budget goes to the highest-ranked files first, up to the cap. A
  // file that cannot use its cap leaves the rest to the next rank instead of
  // wasting it on repository furniture.
  let remaining = budget - used
  for (const piece of pool) {
    if (remaining <= 0) break
    const current = allocation.get(piece.path) ?? 0
    const ceiling = Math.min(piece.totalBytes, cap)
    if (current >= ceiling) continue
    const give = Math.min(ceiling - current, remaining)
    allocation.set(piece.path, current + give)
    remaining -= give
  }
  return allocation
}

/**
 * Build the bounded diff excerpt: pools first, then rank, then per-file floors.
 *
 * `trackedShare` is provisional: when one pool has no files its share is handed
 * to the other pool, so a run without untracked artifacts still gets the whole
 * budget for its diffs.
 */
export function planEvidence(pieces: readonly EvidencePiece[], limits: EvidenceLimits): EvidenceReport {
  const usable = pieces.filter(piece => piece.totalBytes > 0)
  const tracked = usable
    .filter(piece => piece.kind === 'tracked')
    .sort((a, b) => evidenceRank(a, limits.priorityText) - evidenceRank(b, limits.priorityText) || a.path.localeCompare(b.path))
  const untracked = usable
    .filter(piece => piece.kind === 'untracked')
    .sort((a, b) => evidenceRank(a, limits.priorityText) - evidenceRank(b, limits.priorityText) || a.path.localeCompare(b.path))
  const share = Math.min(Math.max(limits.trackedShare, 0), 1)
  let trackedBudget = Math.round(limits.total * share)
  let untrackedBudget = limits.total - trackedBudget
  if (tracked.length === 0) {
    untrackedBudget += trackedBudget
    trackedBudget = 0
  } else if (untracked.length === 0) {
    trackedBudget += untrackedBudget
    untrackedBudget = 0
  }
  const trackedAlloc = allocate(tracked, trackedBudget, limits.floor, limits.cap)
  const untrackedAlloc = allocate(untracked, untrackedBudget, limits.floor, limits.cap)
  // A zero-byte file belongs to no pool (it has no bytes to allocate) but is
  // still named at the end: "no section" must never read as "no such file".
  const ordered = [...tracked, ...untracked, ...pieces.filter(piece => piece.totalBytes === 0)]
  const keywords = evidenceKeywords(limits.priorityText, limits.keywords ?? [])
  const sections: string[] = []
  const omitted: { path: string; bytes: number }[] = []
  const truncated: { path: string; shown: number; total: number }[] = []
  for (const piece of ordered) {
    // An empty file has nothing to show but is still NAMED: a judge must not
    // read "no section" as "no such file".
    if (piece.totalBytes === 0) {
      sections.push(`--- ${piece.path} (${piece.kind}, 0 B)\n[空文件：0 B，没有可展示的内容]`)
      continue
    }
    const allocated = (piece.kind === 'tracked' ? trackedAlloc : untrackedAlloc).get(piece.path) ?? 0
    if (allocated <= 0) {
      omitted.push({ path: piece.path, bytes: piece.totalBytes })
      continue
    }
    // A binary (NUL byte) has no text: name it, say why, and never crash on it.
    if (isBinaryText(piece.text)) {
      sections.push(`--- ${piece.path} (${piece.kind}, ${piece.totalBytes} B, binary)\n[二进制文件：${piece.totalBytes} B，未以文本展示]`)
      continue
    }
    const excerpt = excerptBytes(piece.text, {
      maxBytes: allocated,
      keywords,
      // Only a code file's evidence is a diff; a report that happens to contain
      // a hunk header must still keep its two ends and keyword windows.
      diff: isCodePath(piece.path),
    })
    const shown = byteLengthOf(excerpt.text)
    if (shown < piece.totalBytes) truncated.push({ path: piece.path, shown, total: piece.totalBytes })
    const header = shown < piece.totalBytes
      ? `--- ${piece.path} (${piece.kind}, ${piece.totalBytes} B, shown ${shown} B)`
      : `--- ${piece.path} (${piece.kind}, ${piece.totalBytes} B)`
    const annotated = excerpt.coverage === undefined ? header : `${header} [${excerpt.coverage}]`
    sections.push(`${annotated}\n${excerpt.text}`)
  }
  return { text: sections.join('\n\n'), omitted, truncated }
}

/**
 * The `changed_paths` list the judge reads: git-visible work first, then the
 * gitignored in-scope artifacts (already newest-first), deduped and capped.
 *
 * Sorting both sets together was the bug: `tmp/...` sorts before `x9-sim/...`,
 * so a 100-entry ignored tree filled every slot of a 30-entry cap and the
 * tracked changes — the acceptance evidence itself — were cut off the list.
 */
export function mergeCandidatePaths(
  changed: readonly string[],
  ignored: readonly string[],
  limit: number,
): string[] {
  if (limit <= 0) return []
  const listed: string[] = []
  const seen = new Set<string>()
  for (const path of [...changed, ...ignored]) {
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    listed.push(path)
    if (listed.length >= limit) break
  }
  return listed
}

const DECLARATION_HEADER = /^#{2,}\s*完成声明\s*$/gm
const BLOCKING_HEADER = /^#{2,}\s*阻塞(?:$|[\s（(:：—-])/m

/**
 * The placeholder paragraph `create.ts` seeds into every `notes.md`.
 *
 * A declaration that still contains this sentence is the plugin's own skeleton,
 * not a claim: accepting it lets a half-written notes file reach DONE and only
 * fails later in a milestone review. `notesSnapshot` and `attach.ts`'s steer
 * share THIS literal, so the template and its detector can never drift apart.
 */
export const NOTES_TEMPLATE_MARKER = '本段只能由主会话审查子会话产物后亲自写入'

/** What the latest declaration really is, for the 0 ms pre-gate. */
export type DeclarationState = 'none' | 'template' | 'blocked' | 'real'

export interface NotesSnapshot {
  /** The last `## 完成声明` section (to the end of the file), or null. */
  readonly declaration: string | null
  /** Hash of the declaration section only; '' when there is none. */
  readonly declarationHash: string
  /** Hash of the whole notes file. */
  readonly notesHash: string
  /**
   * `real` only when the latest declaration is an actual claim: not the plugin
   * skeleton (D2) and not overridden by a later `## 阻塞` section (D3). A newer
   * declaration after a blocking section wins (D4), because the snapshot already
   * slices from the LAST header to EOF.
   */
  readonly declarationState: DeclarationState
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Content-addressed view of `notes.md`.
 *
 * The ledger used to detect a new completion declaration by a character offset
 * (`text.slice(lastEvalOffset)`), so inserting evidence at the top of the file
 * shifted the offset and either re-read audited text or missed the new
 * declaration. Hashes of the declaration section and of the whole file are
 * position-independent.
 */
export function notesSnapshot(text: string): NotesSnapshot {
  // The LAST declaration is this attempt's claim. A session that appends a new
  // `## 完成声明` after each rejected evidence round (the R5 shape: five claims)
  // would otherwise have the judge keep reading the superseded first one, while
  // the declaration hash below covers everything from it to EOF and therefore
  // changes on every append — a re-evaluation that could never see what changed.
  let start = -1
  for (const match of text.matchAll(DECLARATION_HEADER)) {
    if (typeof match.index === 'number') start = match.index
  }
  const declaration = start < 0 ? null : text.slice(start).trimEnd()
  const declarationState: DeclarationState = declaration === null
    ? 'none'
    : declaration.includes(NOTES_TEMPLATE_MARKER)
      ? 'template'
      : BLOCKING_HEADER.test(declaration) ? 'blocked' : 'real'
  return {
    declaration,
    declarationHash: declaration === null || declaration.trim() === '' ? '' : sha256(declaration),
    declarationState,
    // Trailing whitespace is not evidence: the ledger's retry rule already
    // ignored a blank append, and hashing `trimEnd()` keeps that behaviour now
    // that the comparison is content-addressed.
    notesHash: sha256(text.trimEnd()),
  }
}

export interface NotesExcerptOptions {
  /** Characters of the file head kept as a summary. */
  readonly head?: number
  /** Characters of the declaration section kept verbatim. */
  readonly declaration?: number
  /** Characters of the tail kept when there is no declaration (legacy shape). */
  readonly tail?: number
  /**
   * Hard UTF-8 byte ceiling for the returned excerpt.
   *
   * A milestone batch divides a fixed review budget by task count, so one long
   * `notes.md` can never spend the whole prompt. The declaration sits at the
   * END of the file, so an over-budget excerpt gives up its head, never its
   * claim.
   */
  readonly budget?: number
}

export interface NotesExcerpt {
  readonly text: string
  readonly snapshot: NotesSnapshot
}

/**
 * Declaration-first notes excerpt.
 *
 * The evaluator needs the claim ("what did you finish?"), and the old excerpt
 * kept only the last 1500 characters — which is exactly where a long evidence
 * section ends, not where the declaration is. Head + declaration keeps the
 * title and the claim; the full evidence stays on disk for a human.
 */
export function notesExcerptOf(text: string, options: NotesExcerptOptions = {}): NotesExcerpt {
  const headChars = options.head ?? 800
  const declarationChars = options.declaration ?? 2400
  const tailChars = options.tail ?? 1500
  const snapshot = notesSnapshot(text)
  if (text.trim() === '') return { text: '', snapshot }
  const head = text.slice(0, headChars)
  if (snapshot.declaration !== null) {
    const index = text.length - snapshot.declaration.length
    if (index <= headChars) {
      // Short file: the whole claim already sits inside the head window.
      return { text: boundNotes(text.slice(0, headChars + declarationChars), options.budget), snapshot }
    }
    // A long claim keeps BOTH ends: the verdict a session states last is worth
    // as much as the heading it opens with, and a silent cut made a truncated
    // claim read as the complete one.
    const declaration = clipCharsWithMarker(snapshot.declaration, declarationChars)
    return { text: boundNotes(`${head}\n…（中段省略）…\n${declaration}`, options.budget), snapshot }
  }
  if (text.length <= headChars + tailChars) return { text: boundNotes(text, options.budget), snapshot }
  return { text: boundNotes(`${head}\n…（中段省略）…\n${text.slice(-tailChars)}`, options.budget), snapshot }
}

/** Keep the head and the tail of `text`, naming how many characters were cut. */
function clipCharsWithMarker(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text
  const headChars = Math.max(1, Math.floor(maxChars * 0.4))
  const tailChars = Math.max(1, maxChars - headChars)
  const omitted = Math.max(0, text.length - headChars - tailChars)
  return `${text.slice(0, headChars)}\n[... 省略 ${omitted} 字 ...]\n${text.slice(-tailChars)}`
}

/**
 * Enforce a byte ceiling without splitting a code point or losing the claim.
 * The tail carries the `## 完成声明` section, so the tail is kept first.
 */
function boundNotes(text: string, budget?: number): string {
  if (budget === undefined || budget <= 0) return text
  const total = byteLengthOf(text)
  if (total <= budget) return text
  const headBudget = Math.floor(budget * 0.35)
  const head = clipBytes(text, headBudget)
  const tail = tailBytes(text, budget - headBudget)
  const omitted = Math.max(0, total - byteLengthOf(head) - byteLengthOf(tail))
  return `${head}\n[... 省略 ${omitted} B ...]\n${tail}`
}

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
 * Lower sorts first. 0 = named by the card, 1 = source/config, 2 = other
 * artifacts (reports, logs, docs), 3 = repository furniture (README, lockfiles).
 */
export function evidenceRank(piece: Pick<EvidencePiece, 'path'>, priorityText: string): number {
  const path = piece.path
  if (namedByCard(path, priorityText)) return 0
  const base = path.split('/').at(-1) ?? path
  if (NOISE_EXT.test(base) || NOISE_NAME.test(base)) return 3
  if (SOURCE_EXT.test(base)) return 1
  return 2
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
  const ordered = [...tracked, ...untracked]
  const sections: string[] = []
  const omitted: { path: string; bytes: number }[] = []
  const truncated: { path: string; shown: number; total: number }[] = []
  for (const piece of ordered) {
    const allocated = (piece.kind === 'tracked' ? trackedAlloc : untrackedAlloc).get(piece.path) ?? 0
    if (allocated <= 0) {
      omitted.push({ path: piece.path, bytes: piece.totalBytes })
      continue
    }
    const shown = allocated < piece.totalBytes ? allocated : piece.totalBytes
    if (shown < piece.totalBytes) truncated.push({ path: piece.path, shown, total: piece.totalBytes })
    const header = shown < piece.totalBytes
      ? `--- ${piece.path} (${piece.kind}, ${piece.totalBytes} B, shown ${shown} B)`
      : `--- ${piece.path} (${piece.kind}, ${piece.totalBytes} B)`
    sections.push(`${header}\n${clipBytes(piece.text, shown)}`)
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

export interface NotesSnapshot {
  /** The last `## 完成声明` section (to the end of the file), or null. */
  readonly declaration: string | null
  /** Hash of the declaration section only; '' when there is none. */
  readonly declarationHash: string
  /** Hash of the whole notes file. */
  readonly notesHash: string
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
  return {
    declaration,
    declarationHash: declaration === null || declaration.trim() === '' ? '' : sha256(declaration),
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
      return { text: text.slice(0, headChars + declarationChars), snapshot }
    }
    const declaration = snapshot.declaration.slice(0, declarationChars)
    return { text: `${head}\n…（中段省略）…\n${declaration}`, snapshot }
  }
  if (text.length <= headChars + tailChars) return { text, snapshot }
  return { text: `${head}\n…（中段省略）…\n${text.slice(-tailChars)}`, snapshot }
}

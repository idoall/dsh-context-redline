/**
 * The ONE scope vocabulary both halves share.
 *
 * PURE MOVE out of `host/goal-supervisor/git.ts` (`normalizeScopePath`) and
 * `host/goal-supervisor/scope.ts` (`isSafeScopePath`, `isBroadScopePath`):
 * every function body below is byte-identical with the definition it replaced,
 * so behaviour is unchanged. The move exists because the Action Card's shared
 * schema must refuse an illegal scope BEFORE the host writes anything, and a
 * second copy of these rules in `src/shared` would be exactly the SSOT drift
 * the maintenance guide forbids.
 *
 * Layering: this file is dependency-free (no `node:*`, no DOM), so the client
 * bundle can import it. `goal-supervisor/git.ts` and `goal-supervisor/scope.ts`
 * re-export these names, which keeps every existing call site byte-identical.
 */

/**
 * One normalization for every scope decision: trim, backslashes, empty
 * segments, `.` segments, leading/trailing slashes.
 *
 * Every producer (`create`, the channel, the scope adjudicator, the Action Card
 * schema) stores its result: a scope saved as `././src/a.ts` or `src\a.ts`
 * would otherwise never match the worktree-relative paths `git status` reports,
 * and would not even be seen as overlapping the same path declared another way.
 *
 * Empty and `.` segments are folded too: `docs//guard/x` and `docs/./guard/x`
 * address exactly the same file, yet the sensitive-directory rules run on the
 * literal string — two separators used to make a guarded path look ordinary.
 * A leading separator is preserved, so an absolute path stays recognizably
 * absolute for `isSafeScopePath`.
 */
export function normalizeScopePath(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/')
  const absolute = trimmed.startsWith('/')
  const segments = trimmed.split('/').filter(segment => segment !== '' && segment !== '.')
  const joined = segments.join('/')
  // The root itself has no segments. Dropping the separator turned `/`, `///` and
  // `/.` into `''`, which every caller read as "no scope": `isSafeScopePath('')`
  // accepted it, `matchesGlob(path, '')` matched everything, and a request adding
  // `/` was parked as an innocuous empty scope. Keep the root recognizable.
  return absolute ? `/${joined}` : joined
}

/**
 * A scope entry that would grant the whole workspace.
 *
 * `src/**` is a directory grant and stays auto-approvable; `**`, `*`, `.`, an
 * empty string, or a wildcard in the FIRST segment (a star followed by a slash)
 * would cover everything and must reach a human. The last case matters: such a
 * pattern also matches `.github/workflows/ci.yml`, `.git/config` and
 * `infra/prod.tf` in one entry.
 */
export function isBroadScopePath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  if (normalized === '' || normalized === '.') return true
  if (normalized.startsWith('**')) return true
  const head = normalized.split('/')[0] ?? ''
  // A wildcard at the top level is no anchor at all.
  if (head === '' || head === '.' || head === '..' || /[*?]/.test(head)) return true
  // Without a separator the glob has no directory anchor: `*`, `?.ts`, `**/*.yml`.
  return !normalized.includes('/') && /[*?]/.test(normalized)
}

/**
 * `node:path.isAbsolute`, inlined because THIS module is imported by the
 * browser bundle (the Action Card body validates `details` itself) and a
 * `node:path` import would fail there.
 *
 * Only the two spellings node accepts at the start of a path matter:
 * a single leading separator, or a Windows drive / UNC prefix. The corpus
 * equivalence with the real `node:path.isAbsolute` is asserted in
 * `tests/channel/redline-action-card-schema.spec.ts`, so this is not a guess.
 */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path)
}

/** A declared path must be relative, non-empty and free of `..` segments. */
export function isSafeScopePath(path: unknown): path is string {
  if (typeof path !== 'string') return false
  const trimmed = path.trim()
  if (trimmed === '') return false
  const normalized = normalizeScopePath(trimmed)
  // `.` and `./` fold to an empty segment list. An empty scope is not a harmless
  // no-op: `matchesGlob(path, '')` accepts every path, so accepting it here would
  // turn a dot request into a whole-workspace grant. The absolute root (`/`)
  // keeps its leading slash and is refused by `isAbsolute` below.
  if (normalized === '') return false
  // `normalizeScopePath('C:/')` drops the trailing separator and returns `'C:'`,
  // which the old `/^[A-Za-z]:\//` test no longer matched — so a Windows drive
  // ROOT was accepted as a safe relative scope. Match the bare drive too.
  if (isAbsolutePath(normalized) || /^[A-Za-z]:(?:\/|$)/.test(normalized)) return false
  // Segment-level check: `src/..` escapes exactly like `../src` does.
  if (normalized.split('/').includes('..')) return false
  return true
}

/* ------------------------------------------------------------------------- *
 * Matching and overlap (PURE MOVE out of `host/goal-supervisor/git.ts`)
 * ------------------------------------------------------------------------- */

/**
 * True when one workspace-relative path matches one declared scope glob.
 *
 * `git.ts` re-exports this name, so every existing caller keeps its import and
 * there is exactly ONE definition: the Action Card schema, the card self-check
 * CLI and the supervisor's own audit must never disagree about whether a path
 * is inside a scope. Nothing here touches the filesystem, which is what lets the
 * browser half (the card body) and the CLI (a plain node process) share it.
 */
export function matchesGlob(path: string, glob: string): boolean {
  const normalized = normalizeScopePath(glob)
  if (normalized === '' || normalized === '.') return true
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    // `**/` spans zero or more directories: `src/**/*.ts` must match `src/a.ts`.
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0000/g, '.*')
  // A pattern that already names a file suffix must not also accept `x.ts/sub`.
  // A dot DIRECTORY (`.github`, `v1.0`) is not a suffix: only a final segment that
  // looks like `name.ext` counts, so `src/v1.0` still matches below itself.
  const last = normalized.split('/').at(-1) ?? ''
  const suffix = /^[^./][^/]*\.[A-Za-z0-9]+$/.test(last)
  const branches = /[^/]$/.test(escaped) && suffix ? '' : '(?:/.*)?'
  const pattern = `^${escaped}${branches}$`
  return new RegExp(pattern).test(path)
}

/** True when `path` is covered by any of the declared scopes (an empty scope matches everything). */
export function pathInScope(path: string, scope: readonly string[]): boolean {
  return scope.length === 0 || scope.some(glob => matchesGlob(path, glob))
}

/* Scope-overlap helpers shared by the batch selector and the scope adjudicator. */

const GLOB_CHARS = /[*?]/

function hasGlob(value: string): boolean {
  return GLOB_CHARS.test(value)
}

/**
 * Everything before the first wildcard, trimmed to its directory.
 *
 * ONE definition, because three callers depend on the same answer: the overlap
 * test (`globsOverlap`), the gitignored-scope snapshot, and the visual witness's
 * on-disk scope walk. A second copy would let the witness look somewhere the
 * other two never do.
 */
export function staticPrefix(glob: string): string {
  const index = glob.search(GLOB_CHARS)
  if (index < 0) return glob
  const prefix = glob.slice(0, index)
  const slash = prefix.lastIndexOf('/')
  return slash < 0 ? '' : prefix.slice(0, slash)
}

/**
 * Conservative overlap test between two declared scopes.
 *
 * A literal path that contains another is an overlap; a wildcard overlaps when
 * the static directory prefixes share a root, which is the only safe answer
 * without expanding the glob against a live tree.
 */
export function globsOverlap(left: string, right: string): boolean {
  const a = normalizeScopePath(left)
  const b = normalizeScopePath(right)
  if (a === '' || b === '' || a === '.' || b === '.') return true
  if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true
  if (!hasGlob(a) && !hasGlob(b)) return false
  const sa = staticPrefix(a)
  const sb = staticPrefix(b)
  if (sa === '' || sb === '') return true
  return sa === sb || sa.startsWith(`${sb}/`) || sb.startsWith(`${sa}/`)
}

/** True when any two entries of the two declared scopes can reach the same path. */
export function scopesOverlap(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return true
  return left.some(a => right.some(b => globsOverlap(a, b)))
}

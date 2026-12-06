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

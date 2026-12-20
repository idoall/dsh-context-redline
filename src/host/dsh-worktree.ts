/**
 * Structural adapter for the host's optional worktree service (`docs/23` §4.1).
 *
 * The host plugin that owns this capability is an experimental, optional
 * package: this module therefore describes only the face it consumes and reads
 * it through `ctx.get('worktrees')` at runtime. Nothing here may import that
 * package, and a host without the service must keep working unchanged.
 *
 * Three rules make the adapter safe for an optional dependency:
 *
 *   1. **Probe, never assume.** A missing service, a throwing service registry
 *      and a face without `create` all answer `undefined`; the caller falls
 *      back to the historical plugin-owned worktree.
 *   2. **Validate the four fields before trusting them.** `plugin:worktree/created`
 *      payloads survive in a session log across builds, so a record is applied
 *      only when path/branch/baseCommit/repositoryRoot are non-empty strings.
 *   3. **Always release the observation lease.** `observeSession` hands out a
 *      disposable view; every path (including a throwing `events` getter, an
 *      invalid payload or a failing disposer) still disposes exactly once.
 */

export interface DshCreatedWorktree {
  readonly path: string
  readonly branch: string
  readonly baseCommit: string
  readonly repositoryRoot: string
}

export interface DshCreateWorktreeRequest {
  readonly name?: string
  readonly from?: string
  readonly fetch?: boolean
}

export interface DshWorktreeServiceFace {
  create(agent: unknown, request?: DshCreateWorktreeRequest, signal?: AbortSignal): Promise<DshCreatedWorktree>
  enter?(agent: unknown, request: { readonly name: string }, signal?: AbortSignal): Promise<unknown>
  /**
   * 回收一个**本插件自己刚建、且零改动**的检出（F3）。
   *
   * 宿主自己做资格检查：必须仍是该仓的已注册检出、停在记录的分支上、`git status`
   * 干净、没有子模块。任何一条不满足就返回 `false` 而不动盘 —— 所以调用方拿不到
   * 「删错了」的机会。分支不会被删（那是另一件事，留给人工）。
   */
  removeCheckout?(
    request: { readonly path: string; readonly branch: string; readonly baseCommit: string; readonly repositoryRoot: string },
    signal: AbortSignal | undefined,
    admit: () => boolean,
  ): Promise<boolean>
}

/** The session-record type the host writes after a checkout was created. */
const CREATED_RECORD = 'plugin:worktree/created'

/** Longest `from` ref this plugin accepts (defensive, not a Git limit). */
const MAX_BRANCH_REF_LENGTH = 120

/** Controls and ASCII whitespace are never part of a branch ref. */
const CONTROL_OR_WHITESPACE = /[\u0000-\u0020\u007f]/

/** Fragments Git forbids in a ref name; each is checked literally. */
const UNSAFE_REF_FRAGMENTS: readonly string[] = ['..', '~', '^', ':', '\\', '@{', '//']

/**
 * Characters `git check-ref-format` rejects outright.
 *
 * `?` `*` `[` are glob characters: a ref containing one is not just illegal, it
 * is INTERPRETED by git as a pattern (`git rev-parse 'a?b'` can match `axb`), so
 * handing one to `worktree add` addresses a branch the human never picked.
 */
const GLOB_OR_ILLEGAL_REF_CHARS = /[?*[]/

/** `git` refuses any path segment that ends in a dot or in `.lock`. */
function unsafeRefSegment(segment: string): boolean {
  return segment === ''
    || segment.startsWith('.')
    || segment.endsWith('.')
    || segment.endsWith('.lock')
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** `ctx.get(name)`, bound to `ctx`; a throwing registry answers `undefined`. */
function serviceOf(ctx: unknown, name: string): unknown {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const get = (ctx as { get?: unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    return (get as (this: unknown, name: string) => unknown).call(ctx, name)
  } catch {
    return undefined
  }
}

/** Release a lease whatever happened; a lease that refuses to release must not mask the answer. */
function disposeOf(observation: unknown): void {
  if (observation === null || typeof observation !== 'object') return
  const dispose = (observation as { [Symbol.dispose]?: unknown })[Symbol.dispose]
  if (typeof dispose === 'function') {
    try {
      ;(dispose as () => void).call(observation)
    } catch {
      // The answer is already decided; a failing disposer is not part of it.
    }
  }
}

/** The `worktrees` service face, or `undefined` when the host does not provide it. */
export function dshWorktreeServiceOf(ctx: unknown): DshWorktreeServiceFace | undefined {
  const face = recordOf(serviceOf(ctx, 'worktrees'))
  if (face === null) return undefined
  if (typeof face.create !== 'function') return undefined
  return face as unknown as DshWorktreeServiceFace
}

/**
 * Structural face of the host's optional `forgePanel` service (`docs/23` §4.1).
 *
 * This face only LIGHTS UP the panel's worktree UI (sidebar branch icon, hover
 * card, diff base, recovery); the checkout itself is still created by
 * `worktrees.create`. `requestWorktree` is required for a face to be usable;
 * `cancelWorktree` is optional because a host may expose the request half only,
 * and the caller then simply skips the cancel.
 *
 * `from` is a FULL ref (`refs/heads/<branch>`) or `null` for HEAD; `name` is a
 * branch name or `null` to let the host generate one. The host refuses an empty
 * `from` (`forgePanel/invalid-branch`) and an illegal `name`
 * (`forgePanel/invalid-name`), so callers normalise blank strings to `null`.
 */
export interface DshForgePanelFace {
  requestWorktree(session: unknown, from: string | null, name: string | null, signal: AbortSignal): Promise<void>
  cancelWorktree?(session: unknown, signal: AbortSignal): Promise<void>
}

/**
 * The optional `forgePanel` face, or `undefined` when the host has no such
 * service (or exposes no callable `requestWorktree`).
 *
 * Same optional-dependency rule as {@link dshWorktreeServiceOf}: a missing
 * service, a non-object face, a missing/non-function `requestWorktree` and a
 * throwing service registry all answer `undefined` without throwing. A host
 * without the panel therefore behaves exactly as it did before this adapter
 * existed; the caller treats `undefined` as "no UI to light up", never as an
 * error.
 */
export function dshForgePanelOf(ctx: unknown): DshForgePanelFace | undefined {
  const face = recordOf(serviceOf(ctx, 'forgePanel'))
  if (face === null) return undefined
  if (typeof face.requestWorktree !== 'function') return undefined
  return face as unknown as DshForgePanelFace
}

/**
 * True when `ref` may be used as the `from` base of a new worktree.
 *
 * This mirrors the rules `git check-ref-format` enforces for a branch name: no
 * leading `-`, no whitespace/control characters, no `..` / `~` / `^` / `:` /
 * `\` / `@{` / `//`, no glob characters (`?` `*` `[`), no leading or trailing
 * `/`, no bare `@`, and no path segment that starts with `.`, ends with `.` or
 * ends with `.lock`. Rejection is deliberate: a base ref is passed to git, so an
 * unvalidated value would become argument injection (or a glob).
 */
export function isSafeBaseBranchRef(ref: unknown): ref is string {
  if (typeof ref !== 'string' || ref === '') return false
  if (Array.from(ref).length > MAX_BRANCH_REF_LENGTH) return false
  if (ref.startsWith('-')) return false
  if (CONTROL_OR_WHITESPACE.test(ref) || /\s/.test(ref)) return false
  if (GLOB_OR_ILLEGAL_REF_CHARS.test(ref)) return false
  if (ref === '@') return false
  if (ref.startsWith('/') || ref.endsWith('/')) return false
  if (UNSAFE_REF_FRAGMENTS.some(fragment => ref.includes(fragment))) return false
  // Every segment, not just the whole string: `x.lock/y` and `a./b` are exactly
  // as illegal as `x.lock` and `a.`, and `git worktree add` would refuse them
  // AFTER the dialog already promised a checkout.
  return ref.split('/').every(segment => !unsafeRefSegment(segment))
}

/** True when `value` carries the four non-empty string fields of a created worktree. */
export function isDshCreatedWorktree(value: unknown): value is DshCreatedWorktree {
  const face = recordOf(value)
  if (face === null) return false
  return typeof face.path === 'string' && face.path !== ''
    && typeof face.branch === 'string' && face.branch !== ''
    && typeof face.baseCommit === 'string' && face.baseCommit !== ''
    && typeof face.repositoryRoot === 'string' && face.repositoryRoot !== ''
}

/**
 * Collect `plugin:worktree/created` payloads from one observation.
 *
 * The projection view wraps each entry as `{ worktree, owned }`, while the raw
 * session record carries the four fields directly; both shapes are accepted so
 * a caller can pass either a projection or a raw event list.
 */
function createdWorktreesOf(observation: unknown): DshCreatedWorktree[] {
  const face = recordOf(observation)
  if (face === null) return []
  let eventsRaw: unknown
  try {
    eventsRaw = face.events
  } catch {
    return []
  }
  if (!Array.isArray(eventsRaw)) return []
  const found: DshCreatedWorktree[] = []
  for (const event of eventsRaw) {
    const record = recordOf(event)
    if (record === null) continue
    if (record.ignorable !== true || record.type !== CREATED_RECORD) continue
    const payload = recordOf(record.data)
    if (payload === null) continue
    const created = recordOf(payload.worktree) ?? payload
    if (!isDshCreatedWorktree(created)) continue
    found.push({
      path: created.path,
      branch: created.branch,
      baseCommit: created.baseCommit,
      repositoryRoot: created.repositoryRoot,
    })
  }
  return found
}

/**
 * The same records, read from the session's `worktree` projection.
 *
 * `observeSession({ projectionMode: 'all' })` already computed them, so walking
 * the raw event list again is wasted work — and an observation that only exposes
 * projections would answer "no checkout" for a session that has one, which turns
 * the idempotency probe into "create another worktree".
 *
 * `undefined` means "this observation carries no projection at all": the caller
 * then falls back to the event list rather than reporting an empty answer.
 */
function projectedWorktreesOf(observation: unknown): DshCreatedWorktree[] | undefined {
  const face = recordOf(observation)
  if (face === null) return undefined
  let projectionsRaw: unknown
  try {
    projectionsRaw = face.projections
  } catch {
    return undefined
  }
  const projections = recordOf(projectionsRaw)
  if (projections === null) return undefined
  let listRaw: unknown
  try {
    listRaw = projections.worktree
  } catch {
    return undefined
  }
  if (!Array.isArray(listRaw)) return undefined
  const found: DshCreatedWorktree[] = []
  for (const entry of listRaw) {
    const record = recordOf(entry)
    if (record === null) continue
    const created = recordOf(record.worktree)
    if (created === null || !isDshCreatedWorktree(created)) continue
    found.push({
      path: created.path,
      branch: created.branch,
      baseCommit: created.baseCommit,
      repositoryRoot: created.repositoryRoot,
    })
  }
  return found
}

/**
 * Worktrees this session created, read from its `plugin:worktree/created` records.
 *
 * Any failure degrades to `[]`: the caller uses this as an idempotency probe,
 * so an unreadable log must mean "create one", never "crash the session owner".
 */
export async function readSessionCreatedWorktrees(ctx: unknown, sessionId: string): Promise<readonly DshCreatedWorktree[]> {
  if (sessionId === '') return []
  const query = recordOf(serviceOf(ctx, 'sessionQuery'))
  if (query === null) return []
  const observe = query.observeSession
  if (typeof observe !== 'function') return []

  let observation: unknown
  try {
    observation = await (observe as (
      sessionId: string,
      options: { projectionMode: 'all' },
    ) => Promise<unknown>).call(query, sessionId, { projectionMode: 'all' })
  } catch {
    return []
  }

  try {
    // The projection is the cheaper and more complete answer; the event list is
    // the fallback for a composition that exposes projections only by name.
    return projectedWorktreesOf(observation) ?? createdWorktreesOf(observation)
  } catch {
    // A payload getter that throws is still a readable-log failure: no records.
    return []
  } finally {
    disposeOf(observation)
  }
}

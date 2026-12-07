/**
 * The Action Card's local model memory.
 *
 * Product requirement (方案 A): the supervised model and the fallback models the
 * human picked once should not be re-picked on every card, but the memory is
 * LOCAL to this browser and namespaced — it must never touch the harness
 * settings or another plugin's storage key.
 *
 * The one authority for the key name is {@link HANDOFF_PREFS_KEY}; the
 * namespace contract test asserts its `dsh-context-redline:` prefix.
 *
 * Stale entries are DROPPED, not trusted: a provider/model that the live
 * catalog no longer lists falls back to "follow the main session" and reports
 * the name, because silently sending a vanished model would fail at launch.
 */

import type { CarrierModelOption } from './redlineChannel'

/** The localStorage key of the card's model memory (namespaced by contract). */
export const HANDOFF_PREFS_KEY = 'dsh-context-redline:action-card-model-prefs'

/** One remembered route: provider+model only; the effort is remembered apart. */
export interface HandoffRoutePref {
  readonly provider: string
  readonly model: string
}

/** What the card remembers between visits. */
export interface HandoffModelPrefs {
  readonly evaluator?: HandoffRoutePref
  readonly evaluatorEffort?: string
  readonly evaluatorFallback?: HandoffRoutePref
  readonly evaluatorFallbackEffort?: string
  readonly executorFallback?: HandoffRoutePref
  readonly executorFallbackEffort?: string
  readonly visual?: HandoffRoutePref
  readonly visualEffort?: string
}

/** The minimal storage face (the real `localStorage`, or a test double). */
export interface PrefStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

/**
 * The browser's storage, or null when it is absent or refuses access.
 *
 * Reading `localStorage` itself THROWS in a sandboxed iframe, so even the
 * property access is inside the guard.
 */
export function browserStorageOf(): PrefStorage | null {
  try {
    // A Node runtime exposes a global `localStorage` that stays undefined without
    // `--localstorage-file`, while the page's real storage hangs off `window`:
    // read both, so a browser and a jsdom test agree.
    const candidates: unknown[] = []
    if (typeof localStorage !== 'undefined') candidates.push(localStorage)
    const windowFace = (globalThis as { window?: { localStorage?: unknown } }).window
    if (windowFace?.localStorage !== undefined) candidates.push(windowFace.localStorage)
    for (const candidate of candidates) {
      const storage = candidate as PrefStorage
      if (typeof storage.getItem === 'function' && typeof storage.setItem === 'function') return storage
    }
    return null
  } catch {
    return null
  }
}

/** A non-empty string, or undefined. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** One stored route, or undefined when it is not a provider/model pair. */
function routeOf(value: unknown): HandoffRoutePref | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const bag = value as { provider?: unknown; model?: unknown }
  const provider = textOf(bag.provider)
  const model = textOf(bag.model)
  return provider === undefined || model === undefined ? undefined : { provider, model }
}

/**
 * Read the memory. Anything unreadable is "no memory": a corrupt entry must
 * never take the card down, and it is never half-trusted field by field.
 */
export function readModelPrefs(storage: PrefStorage | null): HandoffModelPrefs | null {
  if (storage === null) return null
  let raw: string | null = null
  try {
    raw = storage.getItem(HANDOFF_PREFS_KEY)
  } catch {
    return null
  }
  if (raw === null || raw === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const bag = parsed as Record<string, unknown>
  const prefs: HandoffModelPrefs = {
    ...(routeOf(bag.evaluator) === undefined ? {} : { evaluator: routeOf(bag.evaluator) }),
    ...(textOf(bag.evaluatorEffort) === undefined ? {} : { evaluatorEffort: textOf(bag.evaluatorEffort) }),
    ...(routeOf(bag.evaluatorFallback) === undefined ? {} : { evaluatorFallback: routeOf(bag.evaluatorFallback) }),
    ...(textOf(bag.evaluatorFallbackEffort) === undefined ? {} : { evaluatorFallbackEffort: textOf(bag.evaluatorFallbackEffort) }),
    ...(routeOf(bag.executorFallback) === undefined ? {} : { executorFallback: routeOf(bag.executorFallback) }),
    ...(textOf(bag.executorFallbackEffort) === undefined ? {} : { executorFallbackEffort: textOf(bag.executorFallbackEffort) }),
    ...(routeOf(bag.visual) === undefined ? {} : { visual: routeOf(bag.visual) }),
    ...(textOf(bag.visualEffort) === undefined ? {} : { visualEffort: textOf(bag.visualEffort) }),
  }
  return Object.keys(prefs).length === 0 ? null : prefs
}

/** Write the memory; a refusing storage is a silent no-op (best effort). */
export function writeModelPrefs(storage: PrefStorage | null, prefs: HandoffModelPrefs): void {
  if (storage === null) return
  const clean: HandoffModelPrefs = {
    ...(prefs.evaluator === undefined ? {} : { evaluator: prefs.evaluator }),
    ...(textOf(prefs.evaluatorEffort) === undefined ? {} : { evaluatorEffort: textOf(prefs.evaluatorEffort) }),
    ...(prefs.evaluatorFallback === undefined ? {} : { evaluatorFallback: prefs.evaluatorFallback }),
    ...(textOf(prefs.evaluatorFallbackEffort) === undefined ? {} : { evaluatorFallbackEffort: textOf(prefs.evaluatorFallbackEffort) }),
    ...(prefs.executorFallback === undefined ? {} : { executorFallback: prefs.executorFallback }),
    ...(textOf(prefs.executorFallbackEffort) === undefined ? {} : { executorFallbackEffort: textOf(prefs.executorFallbackEffort) }),
    ...(prefs.visual === undefined ? {} : { visual: prefs.visual }),
    ...(textOf(prefs.visualEffort) === undefined ? {} : { visualEffort: textOf(prefs.visualEffort) }),
  }
  try {
    if (Object.keys(clean).length === 0) {
      if (typeof storage.removeItem === 'function') storage.removeItem(HANDOFF_PREFS_KEY)
      else storage.setItem(HANDOFF_PREFS_KEY, '{}')
      return
    }
    storage.setItem(HANDOFF_PREFS_KEY, JSON.stringify(clean))
  } catch { /* quota / private mode: the memory is a convenience, not a contract */ }
}

/** True when the live catalog still lists this provider+model pair. */
export function isListed(route: HandoffRoutePref | undefined, models: readonly CarrierModelOption[]): boolean {
  if (route === undefined) return true
  return models.some(model => model.provider === route.provider && model.model === route.model)
}

export interface ResolvedPrefs {
  readonly prefs: HandoffModelPrefs
  /** Human-readable `provider/model` entries that the catalog no longer lists. */
  readonly stale: readonly string[]
}

/**
 * Drop every remembered route the live catalog no longer offers.
 *
 * The caller shows {@link ResolvedPrefs.stale} as one line ("已回落为跟随主会话"),
 * so a degraded default is visible instead of mysterious.
 */
export function resolvePrefsAgainstCatalog(
  prefs: HandoffModelPrefs | null,
  models: readonly CarrierModelOption[],
): ResolvedPrefs {
  if (prefs === null) return { prefs: {}, stale: [] }
  const stale: string[] = []
  const keep = <T extends HandoffRoutePref | undefined>(route: T): T => {
    if (route === undefined) return route
    if (isListed(route, models)) return route
    stale.push(`${route.provider}/${route.model}`)
    return undefined as T
  }
  const evaluator = keep(prefs.evaluator)
  const evaluatorFallback = keep(prefs.evaluatorFallback)
  const executorFallback = keep(prefs.executorFallback)
  const visual = keep(prefs.visual)
  return {
    prefs: {
      ...(evaluator === undefined ? {} : { evaluator }),
      ...(prefs.evaluatorEffort === undefined || evaluator === undefined ? {} : { evaluatorEffort: prefs.evaluatorEffort }),
      ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
      ...(prefs.evaluatorFallbackEffort === undefined || evaluatorFallback === undefined
        ? {}
        : { evaluatorFallbackEffort: prefs.evaluatorFallbackEffort }),
      ...(executorFallback === undefined ? {} : { executorFallback }),
      ...(prefs.executorFallbackEffort === undefined || executorFallback === undefined
        ? {}
        : { executorFallbackEffort: prefs.executorFallbackEffort }),
      ...(visual === undefined ? {} : { visual }),
      ...(prefs.visualEffort === undefined || visual === undefined ? {} : { visualEffort: prefs.visualEffort }),
    },
    stale,
  }
}

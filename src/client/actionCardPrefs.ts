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

import type { CarrierModelOption, HandoffSessionModel } from './redlineChannel'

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
  /**
   * 显式选过的执行模型（`docs/26` §二十 E7）。
   *
   * **只有人改过执行模型控件时才写这个键**：执行模型默认跟随发起会话，而"跟随"不是
   * 一个值 —— 把它写进存储，等于把当时恰好用着的那个模型钉死，之后用户换了会话模型，
   * 卡片还固执地选旧的那个。
   */
  readonly executor?: HandoffRoutePref
  readonly executorEffort?: string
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
    ...(routeOf(bag.executor) === undefined ? {} : { executor: routeOf(bag.executor) }),
    ...(textOf(bag.executorEffort) === undefined ? {} : { executorEffort: textOf(bag.executorEffort) }),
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
    ...(prefs.executor === undefined ? {} : { executor: prefs.executor }),
    ...(textOf(prefs.executorEffort) === undefined ? {} : { executorEffort: textOf(prefs.executorEffort) }),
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
  const executor = keep(prefs.executor)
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
      ...(executor === undefined ? {} : { executor }),
      ...(prefs.executorEffort === undefined || executor === undefined ? {} : { executorEffort: prefs.executorEffort }),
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

// ---------------------------------------------------------------------------
// 执行模型的四档预选（`docs/26` §二十 E1–E4）
// ---------------------------------------------------------------------------

/** 一次预选的可观察结果：选中谁、什么等级、以及在不在"跟随"状态。 */
export interface ExecutorPreselect {
  /** 目录下标；`-1` = 未选（"跟随"也不能凭空造一个模型出来）。 */
  readonly index: number
  readonly effort: string
  /** true = 没有生效中的显式偏好，执行模型跟着发起会话走。 */
  readonly following: boolean
  /** true = 跟随的目标（发起会话模型）不在目录里，必须请人手动选。 */
  readonly sessionModelUnavailable: boolean
}

/** 目录里某个模型的下标，找不到是 `-1`。 */
function indexOfRouteIn(models: readonly CarrierModelOption[], route: HandoffRoutePref): number {
  return models.findIndex(model => model.provider === route.provider && model.model === route.model)
}

/**
 * 一个模型实际会跑在哪个推理等级上。
 *
 * `preferred` 只在它确实属于这个模型时才被采用 —— 一个模型没有 `high` 时，"上次选过
 * high"不是理由，把 `high` 发给宿主只会得到一句拒绝。`suggested`（卡片推荐）是第二选择，
 * 都不合法就是空（适配器默认）。纯函数与控件共用这一份判定。
 */
export function resolveEffortForModel(
  models: readonly CarrierModelOption[],
  index: number,
  preferred: string,
  suggested = '',
): string {
  const efforts = index < 0 ? [] : models.at(index)?.efforts ?? []
  if (efforts.length === 0) return ''
  if (preferred !== '' && efforts.some(level => level.id === preferred)) return preferred
  if (suggested !== '' && efforts.some(level => level.id === suggested)) return suggested
  return ''
}

/**
 * 执行模型该预选谁（`docs/26` §二十 E1–E4）。
 *
 * 四档，顺序就是优先级，全部在这里判一次；卡片只负责渲染结果：
 *
 *   1. 人显式选过、且目录仍列出 → 用它（effort 取记住的那个，不合法就退回推荐值）；
 *   2. 没选过，但发起会话的模型在目录里 → 用它（effort 优先会话自己的等级，其次推荐值）；
 *   3. 没选过，会话模型**不在**目录里 → 未选 + `sessionModelUnavailable`（让人手动选，
 *      绝不乱选第一个）；
 *   4. 什么都读不到 → 未选，也不编一条提示（没有可解释的对象）。
 *
 * `prefs` 必须是**已经过** {@link resolvePrefsAgainstCatalog} 的那一份：已经消失的条目
 * 不能在这里赢，否则人会被一个目录里根本不存在的模型挡住。
 */
export function preselectExecutorOf(input: {
  readonly models: readonly CarrierModelOption[]
  readonly prefs: ResolvedPrefs
  readonly sessionModel: HandoffSessionModel | undefined
  readonly suggestedEffort?: string
}): ExecutorPreselect {
  const suggested = input.suggestedEffort ?? ''
  const remembered = input.prefs.prefs.executor
  if (remembered !== undefined) {
    const index = indexOfRouteIn(input.models, remembered)
    if (index >= 0) {
      return {
        index,
        effort: resolveEffortForModel(input.models, index, input.prefs.prefs.executorEffort ?? '', suggested),
        following: false,
        sessionModelUnavailable: false,
      }
    }
  }
  const sessionModel = input.sessionModel
  if (sessionModel === undefined) {
    return { index: -1, effort: '', following: true, sessionModelUnavailable: false }
  }
  const index = indexOfRouteIn(input.models, sessionModel)
  if (index < 0) {
    // 会话模型读得到、目录里没有：这不是"跟随便"能解决的问题，必须说出来。
    return { index: -1, effort: '', following: true, sessionModelUnavailable: true }
  }
  return {
    index,
    effort: resolveEffortForModel(input.models, index, sessionModel.reasoningEffort ?? '', suggested),
    following: true,
    sessionModelUnavailable: false,
  }
}

/**
 * 去掉执行模型那一对偏好（`docs/26` §二十 E8）。
 *
 * 为什么要单独一个函数：`writeModelPrefs` 是整体替换，"清除"必须显式地不写这两个键；
 * 而"记住执行模型"与"跟随会话"是同一个控件的两个方向，少写一个键就会让下一次打开
 * 又回到那个被清除的模型上。
 */
export function withoutExecutor(prefs: HandoffModelPrefs): HandoffModelPrefs {
  return {
    ...(prefs.evaluator === undefined ? {} : { evaluator: prefs.evaluator }),
    ...(prefs.evaluatorEffort === undefined ? {} : { evaluatorEffort: prefs.evaluatorEffort }),
    ...(prefs.evaluatorFallback === undefined ? {} : { evaluatorFallback: prefs.evaluatorFallback }),
    ...(prefs.evaluatorFallbackEffort === undefined ? {} : { evaluatorFallbackEffort: prefs.evaluatorFallbackEffort }),
    ...(prefs.executorFallback === undefined ? {} : { executorFallback: prefs.executorFallback }),
    ...(prefs.executorFallbackEffort === undefined ? {} : { executorFallbackEffort: prefs.executorFallbackEffort }),
    ...(prefs.visual === undefined ? {} : { visual: prefs.visual }),
    ...(prefs.visualEffort === undefined ? {} : { visualEffort: prefs.visualEffort }),
  }
}

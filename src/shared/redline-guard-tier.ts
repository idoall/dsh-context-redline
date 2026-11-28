/**
 * 护栏档位（`docs/21` §4.1）：L0 / L1 / L2。
 *
 * 这份词表是**唯一**的：宿主、客户端与磁盘共用 `'none' | 'side-eval' | 'supervised'`，
 * 不接受 `'L1'` 之类的第二套写法（界面上的 L0/L1/L2 只存在于标签里）。非法值必须被
 * 拒绝，而不是被当成 L0——静默降级会让一次配置错误变成“护栏悄悄消失”，正是这次升级
 * 要消除的失败模式。
 *
 * Purity note: this file is imported by BOTH halves, so it must stay dependency-free —
 * no `node:*`, no DOM, no React.
 */

export type GuardTier = 'none' | 'side-eval' | 'supervised'

/** Frozen wire vocabulary, in ordinal order (L0 → L2). */
export const GUARD_TIERS: readonly GuardTier[] = Object.freeze(['none', 'side-eval', 'supervised'])

/** Human labels (Chinese product copy); the L0/L1/L2 prefix is part of the label. */
export const GUARD_TIER_LABELS: Readonly<Record<GuardTier, string>> = Object.freeze({
  none: 'L0 · 纯净新会话',
  'side-eval': 'L1 · 规则 + Side-Eval 护航',
  supervised: 'L2 · 全托管督导运行',
})

export type GuardTierParseResult =
  | { readonly ok: true; readonly tier: GuardTier }
  | {
    readonly ok: false
    readonly code: 'invalid-guard-tier'
    readonly message: string
    /** The exact rejected value, so a caller can log it without guessing. */
    readonly received: unknown
  }

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return '[array]'
  return '[unserializable]'
}

export function isGuardTier(value: unknown): value is GuardTier {
  return value === 'none' || value === 'side-eval' || value === 'supervised'
}

/**
 * Strict parse: only the three canonical values pass. A near miss (`'L1'`, `'none '`,
 * `undefined`, a number) is an error, never an implicit L0.
 */
export function parseGuardTier(value: unknown): GuardTierParseResult {
  if (isGuardTier(value)) return { ok: true, tier: value }
  return {
    ok: false,
    code: 'invalid-guard-tier',
    message: 'unknown guard tier ' + describe(value) + '; expected one of ' + GUARD_TIERS.join(' | '),
    received: value,
  }
}

/** Typed access for callers that must have a tier; refuses to fall back to `none`. */
export function guardTierOf(value: unknown): GuardTier {
  const parsed = parseGuardTier(value)
  if (parsed.ok) return parsed.tier
  throw new TypeError(parsed.message + '; refusing to fall back to "none"')
}

export function guardTierLabel(tier: GuardTier): string {
  switch (tier) {
    case 'none': return GUARD_TIER_LABELS.none
    case 'side-eval': return GUARD_TIER_LABELS['side-eval']
    case 'supervised': return GUARD_TIER_LABELS.supervised
  }
  throw new TypeError('unknown guard tier ' + describe(tier))
}

/** 0 = L0, 1 = L1, 2 = L2; only for ordering, never for capability inference. */
export function guardTierLevel(tier: GuardTier): 0 | 1 | 2 {
  switch (tier) {
    case 'none': return 0
    case 'side-eval': return 1
    case 'supervised': return 2
  }
  throw new TypeError('unknown guard tier ' + describe(tier))
}

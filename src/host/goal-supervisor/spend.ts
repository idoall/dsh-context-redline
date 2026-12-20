/**
 * 卡里写的花费预估 / 硬上限，以及“只提醒不停”的判定。
 *
 * 硬上限**默认关**：只有卡里显式写了「最多花 N」（或「花费上限 N」「成本上限 N」）
 * 才生效；「预算 N」「预估花费 N」只用于 2 倍提醒，绝不当成上限。
 * 实际花费未知时不停（未知不是 0，不能拿来证明超限）。
 */

import { spendAlertCopyOf, spendLimitCopyOf, type StopCopy } from './runtime-copy'

/** 从冻结卡文本里读到的花费口径。 */
export interface SpendPolicy {
  /** 卡里写的预估花费；缺省 = 没写，不做提醒。 */
  readonly estimate?: number
  /** 卡里显式写的硬上限；缺省 = 永远不因花费停。 */
  readonly limit?: number
}

/** 实际花费给到判定后的结果：`alert` 只提醒，`stop` 才停机。 */
export interface SpendDecision {
  readonly alert?: string
  readonly stop?: StopCopy
}

const UNIT: Readonly<Record<string, number>> = {
  k: 1_000,
  '千': 1_000,
  w: 10_000,
  '万': 10_000,
  m: 1_000_000,
  '元': 1,
}

function amountOf(raw: string, unit: string): number | undefined {
  const value = Number.parseFloat(raw.replace(/[,_]/g, ''))
  if (!Number.isFinite(value) || value < 0) return undefined
  const scale = unit === '' ? 1 : UNIT[unit.toLowerCase()]
  return Math.round(value * scale)
}

/**
 * 解析一条金额；`minutes` 之类的单位必须排除，否则「最多花 5 分钟」会被读成上限 5。
 * `(?![年月日时分秒轮次个条步天周])` 就是这道排除。
 */
function firstAmountOf(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text)
  if (match === null) return undefined
  const unit = match[2].trim()
  return amountOf(match[1], unit)
}

const AMOUNT = String.raw`(\d[\d,_]*(?:\.\d+)?)\s*([kKmM千万元]?)(?!\s*[年月日时分秒轮次个条步天周])`

/** 硬上限：只认「最多花 / 花费上限 / 成本上限」这三种明确写法。 */
const LIMIT_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`最多\s*(?:花|花费|用|消耗)\s*[:：]?\s*` + AMOUNT),
  new RegExp(String.raw`(?:花费|成本)\s*上限\s*[:：]?\s*` + AMOUNT),
]

/** 预估：只用于 2 倍提醒，不产生上限。 */
const ESTIMATE_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`预估\s*(?:花费|成本|费用)\s*[:：]?\s*` + AMOUNT),
  new RegExp(String.raw`预计\s*(?:花费|成本|费用)\s*[:：]?\s*` + AMOUNT),
  new RegExp(String.raw`(?:花费|成本|费用)\s*预估\s*[:：]?\s*` + AMOUNT),
  new RegExp(String.raw`预算\s*[:：]?\s*` + AMOUNT),
]

function firstOf(text: string, patterns: readonly RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const value = firstAmountOf(text, pattern)
    if (value !== undefined) return value
  }
  return undefined
}

/** 纯解析：冻结卡的 goal / acceptance / discipline 拼起来读一次。 */
export function spendPolicyOf(cardText: string): SpendPolicy {
  const limit = firstOf(cardText, LIMIT_PATTERNS)
  const estimate = firstOf(cardText, ESTIMATE_PATTERNS)
  return {
    ...(estimate === undefined || estimate <= 0 ? {} : { estimate }),
    ...(limit === undefined ? {} : { limit }),
  }
}

/**
 * 判定实际花费。优先级：显式上限 > 2 倍预估提醒 > 什么都不做。
 * `actual` 未知（undefined）时永远不停，也不提醒。
 */
export function spendDecisionOf(policy: SpendPolicy, actual: number | undefined): SpendDecision {
  if (actual === undefined || !Number.isFinite(actual) || actual < 0) return {}
  if (policy.limit !== undefined && actual > policy.limit) {
    return { stop: spendLimitCopyOf({ limit: policy.limit, actual }) }
  }
  if (policy.estimate !== undefined && policy.estimate > 0 && actual > policy.estimate * 2) {
    return { alert: spendAlertCopyOf({ estimate: policy.estimate, actual }) }
  }
  return {}
}

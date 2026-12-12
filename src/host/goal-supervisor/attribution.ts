/**
 * 停机归因：这条停机属于「需求不完善 / 技术调研不足 / 实现问题」，还是判不出。
 *
 * 唯一一份归因表就在这里：`stopAttributionOf` 是纯函数（无 IO、无时钟、无模型），
 * 输入只有既有的停机类别与台账文案，输出只有四档。别的文件只读它，不再各写一套判据。
 *
 * 判定线按顺序执行，先命中先返回：
 *   1. 执行侧的正常返工（尝试上限 / 漂移 / 效率熔断 / 审阅打回）→ `execution`；
 *   2. 卡本身要不到（验收拿不到 / 产出不在写域 / 冻结卡不可满足 / 证据缺项）→ `requirement`；
 *   3. 环境前置没摸清（缺命令 / 接口不通 / 超时 / 配额 / 凭据权限 / 工作树不可用）→ `research`；
 *   4. 三条都不沾 → `unknown`，不猜。
 *
 * 旧台账 / 旧事件没有 `attribution` 字段：`recordedAttributionOf` 一律读成 `unknown`，
 * 不抛错、不把「没记录」说成任何一类原因。
 */

import type { BlockCategory } from './status'

/** 四档归因；`unknown` = 没判出来，不是第五类原因。 */
export type StopAttributionKind = 'requirement' | 'research' | 'execution' | 'unknown'

/**
 * 停机口径：状态卡已有的六类阻塞，加运行期三类停机。
 *
 * 这里只列「停机来源」，不是归因表本身；来源 → 四档的映射只在本文件的常量里。
 */
export type StopCause =
  | BlockCategory
  | 'attempt-limit'
  | 'progress-fuse'
  | 'review-blocked'
  | 'spend-limit'

/** 判一条停机所需的全部事实；都是台账里已有的字段，不新增采集。 */
export interface StopAttributionFacts {
  /** 停机来源；不认识或没有时只按文案判。 */
  readonly category?: StopCause
  /** 台账里的停机原因 / 打回原因。 */
  readonly reason?: string
  /** 验收还差哪些项。 */
  readonly missing?: readonly string[]
}

/** 一次归因的完整答案：结构化档位 + 一句人话 + 接着补什么 + 现成的一行文案。 */
export interface StopAttribution {
  readonly kind: StopAttributionKind
  /** 人话短名：「需求不完善」/「技术调研不足」/「实现问题（正常返工）」/「未判定」。 */
  readonly label: string
  /** 为什么算这一类。 */
  readonly explanation: string
  /** 接着补什么（只报告，不要求人回答）。 */
  readonly next: string
  /** 停机文案末尾那一整行：`这次停机属于：<label>——<next>`。 */
  readonly line: string
}

interface AttributionWords {
  readonly label: string
  readonly explanation: string
  readonly next: string
}

/** 四档的措辞；唯一一份。 */
const WORDS: Readonly<Record<StopAttributionKind, AttributionWords>> = {
  requirement: {
    label: '需求不完善',
    explanation: '卡上的验收 / 写域和实际能拿到的产出对不上，子会话再努力也补不齐。',
    next: '回去改卡：把验收要的产出写进写域，或把做不到的验收改成做得到的；改完重新发车。',
  },
  research: {
    label: '技术调研不足',
    explanation: '发车前没摸清环境、命令、凭据、权限或外部接口，运行期才撞上。',
    next: '补进发车体检清单：把缺的环境、命令、凭据、权限和预算口径在发车前验一遍；本次运行保持暂停。',
  },
  execution: {
    label: '实现问题（正常返工）',
    explanation: '代码还没做到卡上要求，属于正常返工，不算停机缺陷。',
    next: '按上一条「下一步」继续改，不用改卡。',
  },
  unknown: {
    label: '未判定',
    explanation: '现有规则判不出这条原因属于哪一类，不猜。',
    next: '先按上一条「下一步」处理；同类原因再出现时，把它补成一条可判定的规则。',
  },
}

/** 来源本身就说明是执行侧返工；优先级高于文案。 */
const EXECUTION_CAUSES: ReadonlySet<StopCause> = new Set(['attempt-limit', 'progress-fuse', 'review-blocked', 'drift-detected'])
/** 来源本身就说明卡要不到。 */
const REQUIREMENT_CAUSES: ReadonlySet<StopCause> = new Set(['evidence-gap', 'scope-violation'])
/** 来源本身就说明发车前没摸清环境 / 预算。 */
const RESEARCH_CAUSES: ReadonlySet<StopCause> = new Set(['infra-timeout', 'infra-quota', 'spend-limit'])

/** 执行侧返工的文案特征：尝试次数、漂移、探针红、编译错、连续没有新东西。 */
const EXECUTION_TEXT: readonly RegExp[] = [
  /尝试(?:次数)?(?:到达|达到|超过|已到)/,
  /(?:到达|达到|超过).{0,10}次上限/,
  /漂移/,
  /\bdrift\b/i,
  /探针.{0,10}(?:未|不).{0,6}(?:通过|过)/,
  /探针.{0,8}(?:失败|判红|红了|报错)/,
  /(?:编译|构建|tsc|typecheck|lint).{0,10}(?:失败|错误|报错|未通过)/i,
  /没有产生新东西/,
]

/** 卡本身要不到的文案特征：验收拿不到、产出不在写域、冻结卡、证据缺项、任务表不成形。 */
const REQUIREMENT_TEXT: readonly RegExp[] = [
  /冻结卡/,
  /证据.{0,10}(?:缺|不足|缺失|拿不到|读不到|不存在)/,
  /缺(?:少|失)?证据/,
  /验收.{0,12}(?:拿不到|读不到|无法取得|不可获得|做不到)/,
  /(?:产出|产物).{0,8}(?:不在|超出).{0,4}(?:写域|范围)/,
  /(?:不在|超出|越过).{0,4}(?:写域|授权)/,
  /(?:写域|范围)外/,
  /(?:任务表为空|任务表是空的|没有可执行的任务|前置依赖)/,
]

/** 发车前该摸清的环境前置：命令、接口、超时、配额、凭据权限、工作树。 */
const RESEARCH_TEXT: readonly RegExp[] = [
  /缺(?:少|失)?.{0,6}命令/,
  /命令.{0,6}(?:不存在|未找到|找不到|缺失|不可用)/,
  /\bcommand not found\b/i,
  /\bENOENT\b/,
  /not recognized as an internal or external command/i,
  /接口.{0,6}(?:不通|不可用|连不上|超时)/,
  /\bECONN(?:REFUSED|RESET|ABORTED)\b/i,
  /\bETIMEDOUT\b/,
  /超时/,
  /\btimeout\b/i,
  /\btimed\s+out\b/i,
  /配额/,
  /额度/,
  /限流/,
  /\brate[\s_-]?limit\b/i,
  /(^|\D)429(\D|$)/,
  /凭据/,
  /凭证/,
  /\bcredential/i,
  /\bAPI[\s_-]?key\b/i,
  /(?:未授权|无权限|权限不足|没有权限)/,
  /(^|\D)(?:401|403)(\D|$)/,
  /工作树.{0,10}(?:不可用|缺失|找不到|不在)/,
  /检出.{0,10}(?:不可用|缺失|找不到|不在)/,
  /(?:评估器|模型|接口).{0,6}不可用/,
]

/** 这条文案是否命中任一特征。 */
function mentions(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some(pattern => pattern.test(text))
}

/** 把原因与缺项拼成一段可判的文本；空输入就是空串。 */
function judgeTextOf(facts: StopAttributionFacts): string {
  return [facts.reason ?? '', ...(facts.missing ?? [])].join('\n')
}

/** 从来源与文案判四档；来源是显式的，就压过文案。 */
function kindOf(facts: StopAttributionFacts): StopAttributionKind {
  const category = facts.category
  if (category !== undefined) {
    if (EXECUTION_CAUSES.has(category)) return 'execution'
    if (REQUIREMENT_CAUSES.has(category)) return 'requirement'
    if (RESEARCH_CAUSES.has(category)) return 'research'
    // human-gate 只说「要人处理」，没说原因本身；交给下面的文案判，判不出就是 unknown。
  }
  const text = judgeTextOf(facts)
  if (mentions(EXECUTION_TEXT, text)) return 'execution'
  if (mentions(REQUIREMENT_TEXT, text)) return 'requirement'
  if (mentions(RESEARCH_TEXT, text)) return 'research'
  return 'unknown'
}

/** 四档 → 停机文案末尾那一行；唯一一份拼法。 */
export function attributionLineOf(kind: StopAttributionKind): string {
  const words = WORDS[kind]
  return `这次停机属于：${words.label}——${words.next}`
}

/** 判一条停机；永远有答案（判不出就是 `unknown`）。 */
export function stopAttributionOf(facts: StopAttributionFacts): StopAttribution {
  const kind = kindOf(facts)
  const words = WORDS[kind]
  return {
    kind,
    label: words.label,
    explanation: words.explanation,
    next: words.next,
    line: attributionLineOf(kind),
  }
}

/** 合法档位；其余值（含旧记录里的缺失字段）一律不认。 */
const KINDS: ReadonlySet<string> = new Set(['requirement', 'research', 'execution', 'unknown'])

function candidateOf(raw: unknown): StopAttributionKind | undefined {
  return typeof raw === 'string' && KINDS.has(raw) ? raw as StopAttributionKind : undefined
}

/**
 * 读一条已经落盘的停机记录里的 `attribution`。
 *
 * 认三种形状：字段值本身、`{ attribution }`（运行记录 / 事件）、
 * `{ blocked: { attribution } }`（任务记录）。认不出来、旧台账没有这个字段、
 * 或者值不在四档里，都读成 `unknown`，绝不抛错。
 */
export function recordedAttributionOf(raw: unknown): StopAttributionKind {
  const direct = candidateOf(raw)
  if (direct !== undefined) return direct
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'unknown'
  const bag = raw as Record<string, unknown>
  const own = candidateOf(bag.attribution)
  if (own !== undefined) return own
  const blocked = bag.blocked
  if (blocked !== null && typeof blocked === 'object' && !Array.isArray(blocked)) {
    const nested = candidateOf((blocked as Record<string, unknown>).attribution)
    if (nested !== undefined) return nested
  }
  return 'unknown'
}

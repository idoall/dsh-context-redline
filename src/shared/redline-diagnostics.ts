/**
 * 上下文体检 V1 的共享纯层（`docs/19` §3/§4/§6，`docs/20` C02+C08）。
 *
 * 这里只有三类东西，而且都必须能在任何 JS 环境里跑（**无** `node:*`/DOM/React）：
 *
 *   ① **词表与版本**：规则 ID、级别、动作、未知原因码。两半共用一份，界面不许自造第二套。
 *   ② **报告的形状与严格解析**：宿主产出 `DiagnosticReport`，客户端**重新证明**它（`docs/19` §3
 *      "Client 只显示 Host 证据"）。所以"严格解析"是共享的，而不是每半边各写一份。
 *   ③ **本地决定的状态机**：`trim | keep | dismiss | clear`，含 CAS revision、幂等与过期判定
 *      （`docs/19` §6.1/§6.2）。它是纯函数；落盘与锁在宿主（C09/C10）。
 *
 * ── 三条不可动摇的口径（写进类型里，而不是写在注释里）────────────────────────
 *
 *   · **unknown ≠ 0**。所有"读不到"都用 `null`（或 `known:false`），绝不编 0：`0` 是一个
 *     被测量到的值，而"没有这项测量"不是。`docs/19` D07 就靠这条。
 *   · **全局发现允许 `sourceKeys=[]`，条目级发现不允许悬空 identity**（`docs/19` §4.2）。
 *     解析器会对这两条分别判定，而不是"空数组一律拒绝"。
 *   · **未接受的建议不能改变 delivery**（`docs/19` §6.1）。所以这里只产出"有效决定集"，
 *     是否进入 manifest 由 `src/redline/manifest.ts` 的唯一合并算法决定。
 *
 * 指纹函数与 `src/redline/manifest.ts` 的 `stableFingerprint` 同一算法：8 条 32 位 FNV-1a lane
 * 拼 256 位。为什么在这里重写一份而不是 import：`src/redline/**` 不能被客户端 bundle 引入
 * （`docs/02` §4 面 9）。两份必须给出**同一结果**，由 `tests/edit/diagnose.spec.ts` 交叉断言。
 */

/** 报告/决定文件的磁盘格式版本。只在有迁移时递增；目前没有迁移。 */
export const REDLINE_DIAGNOSTIC_SCHEMA_VERSION = 1

/**
 * 规则版本（`docs/19` §5 那张固定表）。规则阈值或判定条件一变就必须改这个串：
 * 它同时进入 `reportRevision` 与决定文件，所以旧决定会被整体判 stale（§6.2）。
 */
export const REDLINE_DIAGNOSTIC_RULES_VERSION = 'd1'

/** 固定的生产覆盖上限（`docs/19` §4.3）。超过就显式 incomplete，不静默截断。 */
export const DIAGNOSTIC_MAX_SURFACE_EVENTS = 2000
/** 4 MiB 待检查文本（UTF-8 字节）。同样超限即 incomplete。 */
export const DIAGNOSTIC_MAX_TEXT_BYTES = 4 * 1024 * 1024

/** 大块文本的提示阈值：Unicode 码点，不是 token，也不是"无用"判定（`docs/19` §5 D02）。 */
export const DIAGNOSTIC_LARGE_TEXT_CODEPOINTS = 8192

/** D01 的两个容量告警比例（`docs/19` §5 D01）。 */
export const DIAGNOSTIC_CAPACITY_NOTICE_RATIO = 0.8
export const DIAGNOSTIC_CAPACITY_HIGH_RATIO = 0.95

/** D04 的工具结果占比阈值。 */
export const DIAGNOSTIC_TOOL_SHARE_RATIO = 0.5

/** `docs/19` §5 的七条规则。V1 固定，不自行新增。 */
export type DiagnosticRuleId = 'D01' | 'D02' | 'D03' | 'D04' | 'D05' | 'D06' | 'D07'

/**
 * 严重级别。`high` 只给"会阻断迁移的结构性问题"（D06）与容量红线；
 * `notice` 是"值得看一眼"；`info` 是"事实说明"。**没有健康分**（`docs/19` §5 D07）。
 */
export type DiagnosticSeverity = 'high' | 'notice' | 'info'

/** 用户能对这一条做的本地动作。`trim` 只在允许裁剪时出现。 */
export type DiagnosticAction = 'trim' | 'keep' | 'dismiss'

/** 决定文件里能存的三种已落地状态（`clear` 是删除条目，不落成第四个状态）。 */
export type DiagnosticDecisionAction = 'trim' | 'keep' | 'dismiss'

/** 一条决定的提交动作（含撤销）。 */
export type DiagnosticDecideAction = DiagnosticDecisionAction | 'clear'

/** `docs/19` §4.2：报告不得把"缺测量"说成"全文检查不完整"。 */
export interface DiagnosticCoverage {
  /** 已完整检查的 surface 事件数。 */
  readonly checkedEvents: number
  /** 未能检查的事件数（超限时为剩余数；身份不可核验时为已知不可核验数）。 */
  readonly uncheckedEvents: number
  /** 覆盖是否完整。false ⟹ `incomplete`，此时**禁止接受新的裁剪决定**。 */
  readonly complete: boolean
  /** 已检查的待检查文本 UTF-8 字节数（用于 4 MiB 上限的诚实报告）。 */
  readonly textBytesChecked: number
  readonly limits: {
    readonly maxEvents: number
    readonly maxTextBytes: number
  }
  /** 不完整的机器可读原因（见 {@link DIAGNOSTIC_UNKNOWN}）。 */
  readonly unknownReasons: readonly string[]
}

/** 未知/缺失的机器可读原因词表。界面把它们译成句子；宿主不产出用户文案。 */
export const DIAGNOSTIC_UNKNOWN = {
  /** 这台运行时没有本会话的活 Agent / 不可观察。 */
  notLive: 'not-live',
  /** 无法取得同口径的当前占用（token 计量服务未装配）。 */
  noTokenMeter: 'no-token-meter',
  /** 无法取得同口径的上下文窗口（模型信息或投影缺失）。 */
  noContextWindow: 'no-context-window',
  /** 事件数超过固定上限。 */
  eventLimitExceeded: 'event-limit-exceeded',
  /** 待检查文本超过固定字节上限。 */
  textLimitExceeded: 'text-limit-exceeded',
  /** 身份无法核验（缺 seq/type，或 surface 与日志换代）。 */
  identityUnverified: 'identity-unverified',
  /** 某些条目的 producer 无法可靠识别 ⟹ 它们不参与重复分组。 */
  producerUnknown: 'producer-unknown',
  /** 本次迁移的可行性无法判断（存在未枚举的阻断可能）。 */
  migrationFeasibilityUnknown: 'migration-feasibility-unknown',
} as const

export type DiagnosticUnknownReason = (typeof DIAGNOSTIC_UNKNOWN)[keyof typeof DIAGNOSTIC_UNKNOWN]

/**
 * 一条测量。`value === null` 就是"不知道"，**不是 0**。
 *
 * §4.2 要求"不将不同切面的分子分母相除"：所以比例不在测量里存，而由规则在**确认同口径后**计算，
 * 并把所用的两个测量 ID 一起写进证据。
 */
export interface DiagnosticMeasurement {
  /** 稳定 ID：`context-occupancy` / `context-window` / `surface-total-tokens` / `tool-result-tokens` / `source-text-bytes` … */
  readonly id: string
  readonly value: number | null
  readonly unit: 'tokens' | 'bytes' | 'codepoints' | 'ratio'
  /** 值从哪来的：`contextPressure` / `tokenMeter` / `capture`。用于"同口径"判定与界面溯源。 */
  readonly source: string
  /** 是否是估算值。`true` 时界面必须标 ≈，且不得承诺账单节省。 */
  readonly estimated: boolean
  /** 该测量成立到的 seq（取不到就是 null）。 */
  readonly asOfSeq: number | null
}

/** 证据码：一条 finding 的机器可读依据。文案走双语 i18n。 */
export interface DiagnosticEvidence {
  readonly code: string
  readonly value?: string | number | boolean | null
}

/** 来源身份。与 `src/redline/manifest.ts` 的 `ManifestSourceKey` 同形（交叉断言在测试里）。 */
export interface DiagnosticEventSourceKey {
  readonly kind: 'event'
  readonly sourceSessionId: string
  readonly seq: number
  readonly type: string
}

export interface DiagnosticRequestMaterialSourceKey {
  readonly kind: 'request-material'
  readonly sourceSessionId: string
  readonly requestIdentity: string
  readonly headerEpochIdentity: string
  readonly section: 'system' | 'tools' | 'injection' | 'skill'
  readonly blockIdentity: string
}

export type DiagnosticSourceKey = DiagnosticEventSourceKey | DiagnosticRequestMaterialSourceKey

/**
 * 一条来源身份的稳定 key。与 `manifestKeyOf` **逐字一致**（`docs/13` §2 的格式），
 * 因为决定、裁剪与 manifest 合并必须命中同一条身份。一致性由测试交叉断言。
 */
export function diagnosticSourceKeyOf(sourceKey: DiagnosticSourceKey): string {
  if (sourceKey.kind === 'event') {
    return `event:${sourceKey.sourceSessionId}:${String(sourceKey.seq)}:${sourceKey.type}`
  }
  return [
    'request-material',
    sourceKey.sourceSessionId,
    sourceKey.requestIdentity,
    sourceKey.headerEpochIdentity,
    sourceKey.section,
    sourceKey.blockIdentity,
  ].join(':')
}

/** 来源角色（与 `redline-source.ts` 的 `CapturedSourceRole` 同词表；此处复述以免绑定实现文件）。 */
export type DiagnosticSourceRole = 'system' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool'

/** 一条来源条目的"拟迁移副本"视图（已应用本地编辑，未应用删除）。 */
export interface DiagnosticEntry {
  readonly key: string
  readonly sourceKey: DiagnosticSourceKey
  /** 底层 durable 事件类型（`user/message` / `tool/result` …）。 */
  readonly type: string
  readonly sourceRole: DiagnosticSourceRole
  readonly order: number
  /** 捕获时的原文。 */
  readonly sourceText: string
  /** 当前有效正文（编辑优先）。 */
  readonly text: string
  readonly sourceReasoning: string
  /** 当前有效 reasoning。 */
  readonly reasoning: string
  readonly isError: boolean
  readonly toolLink?: { readonly callId: string; readonly name: string; readonly argsSummary: string }
  /** 该条目里的图片块数（文字迁移会遗漏它们）。 */
  readonly imageBlocks: number
  /** 本地删除标记。已删除条目仍会被列出（可撤销），但不参与 D02/D03。 */
  readonly deleted: boolean
  /** 是否存在人工编辑正文。 */
  readonly edited: boolean
  /** 是否支持迁移（既有迁移拒绝条件之外的条目）。 */
  readonly migratable: boolean
  /**
   * inject/skill 的可靠 producer 标识；无法可靠识别时为 null。
   * `null` ⟹ 该条**不参加** D03 自动重复分组（`docs/19` §5 D03）。
   */
  readonly producer: string | null
  /** 是否含被拒绝的富媒体/附件（D06 阻断）。 */
  readonly hasRejectedMedia: boolean
  /** 该条目是否含工具配对缺失（孤立的工具结果）。 */
  readonly unpairedTool: boolean
}

/** 一条迁移阻断（`docs/19` §4.2：必须列全**已发现**的阻断，未扫描部分标未知）。 */
export interface DiagnosticBlocker {
  readonly code: string
  readonly sourceKeys: readonly string[]
  readonly detail?: string
}

/**
 * 纯诊断器的输入。宿主（C03/C04）在同一份稳定捕获与草稿读取上组装它；
 * 纯诊断器（C05/C06）只读不改。
 */
export interface DiagnosticInput {
  readonly sessionId: string
  readonly capturedThroughSeq: number | null
  readonly surfaceFingerprint: string
  readonly draftRevision: string
  readonly coverage: DiagnosticCoverage
  readonly measurements: readonly DiagnosticMeasurement[]
  readonly entries: readonly DiagnosticEntry[]
  readonly blockers: readonly DiagnosticBlocker[]
  /** 本进程是否托管这条会话（false = 只读、且不能用于随后无重验写入）。 */
  readonly live: boolean
  /**
   * 轮次边界是否**读得出来**。`false` ⟹ 无法证明轮次已闭合 ⟹ 与现有草稿门禁一样
   * 拒绝一切本地写（`docs/19` §6.3「沿用现有 live + turn closed 门禁」）。
   * 省略 = "没有边界不可读的证据"，按已知处理（老夹具/老回答缺这个字段时语义不变）。
   */
  readonly turnKnown?: boolean
  /** 当前轮次是否未闭合（运行中）。运行中报告只读。 */
  readonly turnOpen: boolean
}

/** 一条 finding（`docs/19` §4.2）：稳定 ID + 身份 + 证据 + 允许动作。 */
export interface DiagnosticFinding {
  readonly id: string
  readonly ruleId: DiagnosticRuleId
  readonly severity: DiagnosticSeverity
  /** 条目标签（i18n key 的短名，如 `large-text`）。 */
  readonly kind: string
  /** 完整 sourceKey（`diagnosticSourceKeyOf` 的结果）。全局发现为 `[]`，且必须有全局证据。 */
  readonly sourceKeys: readonly string[]
  readonly evidence: readonly DiagnosticEvidence[]
  readonly actions: readonly DiagnosticAction[]
  /** 界面取用的双语文案 key。 */
  readonly i18nKey: string
}

/** 体检报告。客户端严格解析后只做展示与定位。 */
export interface DiagnosticReport {
  readonly schemaVersion: number
  readonly rulesVersion: string
  readonly sessionId: string
  readonly capturedThroughSeq: number | null
  readonly surfaceFingerprint: string
  readonly draftRevision: string
  readonly reportRevision: string
  readonly coverage: DiagnosticCoverage
  readonly measurements: readonly DiagnosticMeasurement[]
  readonly findings: readonly DiagnosticFinding[]
  readonly migrationBlockers: readonly DiagnosticBlocker[]
  /** 覆盖不完整时 true。此时 reports 只读，且**禁止接受新的裁剪决定**。 */
  readonly incomplete: boolean
  /** 运行中/不可写时为 true（只读）。 */
  readonly readOnly: boolean
  readonly live: boolean
  /** 轮次边界可读吗；`false` ⟹ 报告只读且任何本地写都会被拒绝（省略 = 按已知处理）。 */
  readonly turnKnown?: boolean
  readonly turnOpen: boolean
  readonly counts: {
    readonly entries: number
    readonly findings: number
    readonly high: number
    readonly notice: number
    readonly info: number
    readonly blockers: number
  }
}

// ── 指纹 ────────────────────────────────────────────────────────────────────

const FINGERPRINT_LANES = 8
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193
const LANE_SEED_MIX = 0x9e3779b9

/**
 * 与 `src/redline/manifest.ts` 的 `stableFingerprint` 同一算法的确定性指纹。
 *
 * 为什么重复实现：客户端 bundle 不能 import `src/redline/**`。两份必须同结果，
 * 交叉断言在 `tests/edit/diagnose.spec.ts`。
 */
export function diagnosticFingerprint(text: string): string {
  const lane = new Uint32Array(FINGERPRINT_LANES)
  for (let index = 0; index < FINGERPRINT_LANES; index += 1) {
    lane[index] = (FNV_OFFSET_BASIS ^ Math.imul(index + 1, LANE_SEED_MIX)) >>> 0
  }
  for (let position = 0; position < text.length; position += 1) {
    const code = text.charCodeAt(position)
    for (let index = 0; index < FINGERPRINT_LANES; index += 1) {
      const mixed = Math.imul((lane[index] ?? 0) ^ code, FNV_PRIME) >>> 0
      lane[index] = (mixed ^ (mixed >>> 13)) >>> 0
    }
  }
  let out = ''
  for (let index = 0; index < FINGERPRINT_LANES; index += 1) {
    out += (lane[index] ?? 0).toString(16).padStart(8, '0')
  }
  return out
}

/** 参与 `reportRevision` 的那几个版本与证据。 */
export interface DiagnosticReportRevisionParts {
  readonly sessionId: string
  readonly capturedThroughSeq: number | null
  readonly surfaceFingerprint: string
  readonly draftRevision: string
  readonly rulesVersion: string
  readonly measurements: readonly DiagnosticMeasurement[]
  /** 参与诊断的证据身份（含 producer 与媒体身份），保证同输入同 revision、无时钟无随机。 */
  readonly evidence: readonly string[]
}

/**
 * 报告的确定性 revision（`docs/19` §4.2）：无随机 ID、无当前时钟。
 *
 * 测量只取"ID + 值 + 来源 + 估算标志"（`asOfSeq` 与顺序无关），所以重新读同一份数据得到同一串。
 */
export function diagnosticReportRevisionOf(parts: DiagnosticReportRevisionParts): string {
  const measurements = [...parts.measurements]
    .map(item => [item.id, item.value, item.unit, item.source, item.estimated])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const payload = [
    parts.rulesVersion,
    parts.sessionId,
    parts.capturedThroughSeq,
    parts.surfaceFingerprint,
    parts.draftRevision,
    measurements,
    [...parts.evidence].sort(),
  ]
  return `dr1-${diagnosticFingerprint(JSON.stringify(payload))}`
}

// ── 严格解析 ────────────────────────────────────────────────────────────────

/** 解析结果：窄化成功或一个稳定的机器码 + 短消息（文案由客户端本地化）。 */
export type DiagnosticParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 一个"已知的有限非负数"。`unknown`/`NaN`/`Infinity`/负数/小数一律拒绝。
 * 注意：**缺失**要靠调用方用 `null` 表达，绝不在这里折叠成 0。
 */
export function isKnownNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isKnownRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function readMeasurement(raw: unknown): DiagnosticParseResult<DiagnosticMeasurement> {
  if (!isRecord(raw)) return { ok: false, code: 'measurement-not-object', message: 'a measurement is not an object' }
  if (typeof raw.id !== 'string' || raw.id === '') return { ok: false, code: 'measurement-id', message: 'a measurement has no id' }
  if (raw.unit !== 'tokens' && raw.unit !== 'bytes' && raw.unit !== 'codepoints' && raw.unit !== 'ratio') {
    return { ok: false, code: 'measurement-unit', message: `measurement ${raw.id} has an unknown unit` }
  }
  if (typeof raw.source !== 'string' || raw.source === '') {
    return { ok: false, code: 'measurement-source', message: `measurement ${raw.id} has no source` }
  }
  // `null` = 未知（合法）；其余必须是有限非负数。非有限值一律拒绝，绝不落到 0。
  const rawValue: unknown = raw.value
  let value: number | null = null
  if (rawValue !== null) {
    if (raw.unit === 'ratio') {
      if (!isKnownRatio(rawValue)) {
        return { ok: false, code: 'measurement-value', message: `measurement ${raw.id} has a non-finite or negative value` }
      }
      value = rawValue
    } else {
      if (!isKnownNonNegativeInt(rawValue)) {
        return { ok: false, code: 'measurement-value', message: `measurement ${raw.id} has a non-finite or negative value` }
      }
      value = rawValue
    }
  }
  if (typeof raw.estimated !== 'boolean') {
    return { ok: false, code: 'measurement-estimated', message: `measurement ${raw.id} has no estimated flag` }
  }
  if (raw.asOfSeq !== null && !isKnownNonNegativeInt(raw.asOfSeq)) {
    return { ok: false, code: 'measurement-asof', message: `measurement ${raw.id} has an invalid asOfSeq` }
  }
  return {
    ok: true,
    value: {
      id: raw.id,
      value,
      unit: raw.unit,
      source: raw.source,
      estimated: raw.estimated,
      asOfSeq: raw.asOfSeq === null ? null : raw.asOfSeq,
    },
  }
}

/**
 * 严格解析一个来源身份（宿主重验目标、客户端回证身份都用它）。
 * 与 `diagnosticSourceKeyOf` 配对：解析出来的 key 必须能重算成同一个字符串。
 */
export function parseDiagnosticSourceKey(raw: unknown): DiagnosticParseResult<DiagnosticSourceKey> {
  if (!isRecord(raw)) return { ok: false, code: 'source-key-not-object', message: 'a source key is not an object' }
  if (typeof raw.sourceSessionId !== 'string' || raw.sourceSessionId === '') {
    return { ok: false, code: 'source-key-session', message: 'a source key has no session id' }
  }
  if (raw.kind === 'event') {
    if (!isKnownNonNegativeInt(raw.seq) || typeof raw.type !== 'string' || raw.type === '') {
      return { ok: false, code: 'source-key-event', message: 'an event source key has no usable seq/type' }
    }
    return { ok: true, value: { kind: 'event', sourceSessionId: raw.sourceSessionId, seq: raw.seq, type: raw.type } }
  }
  if (raw.kind === 'request-material') {
    if (typeof raw.requestIdentity !== 'string' || typeof raw.headerEpochIdentity !== 'string'
      || typeof raw.blockIdentity !== 'string'
      || (raw.section !== 'system' && raw.section !== 'tools' && raw.section !== 'injection' && raw.section !== 'skill')) {
      return { ok: false, code: 'source-key-material', message: 'a request-material source key is incomplete' }
    }
    return {
      ok: true,
      value: {
        kind: 'request-material',
        sourceSessionId: raw.sourceSessionId,
        requestIdentity: raw.requestIdentity,
        headerEpochIdentity: raw.headerEpochIdentity,
        section: raw.section,
        blockIdentity: raw.blockIdentity,
      },
    }
  }
  return { ok: false, code: 'source-key-kind', message: 'a source key has an unknown kind' }
}

function readEvidence(raw: unknown): DiagnosticParseResult<DiagnosticEvidence> {
  if (!isRecord(raw)) return { ok: false, code: 'evidence-not-object', message: 'an evidence entry is not an object' }
  if (typeof raw.code !== 'string' || raw.code === '') return { ok: false, code: 'evidence-code', message: 'an evidence entry has no code' }
  const value = raw.value
  if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number'
    && typeof value !== 'boolean') {
    return { ok: false, code: 'evidence-value', message: `evidence ${raw.code} has an unserializable value` }
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { ok: false, code: 'evidence-value', message: `evidence ${raw.code} has a non-finite value` }
  }
  if (value === undefined) return { ok: true, value: { code: raw.code } }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { ok: true, value: { code: raw.code, value } }
  }
  return { ok: false, code: 'evidence-value', message: `evidence ${raw.code} has an unserializable value` }
}

function readFinding(raw: unknown, rulesVersion: string): DiagnosticParseResult<DiagnosticFinding> {
  if (!isRecord(raw)) return { ok: false, code: 'finding-not-object', message: 'a finding is not an object' }
  if (typeof raw.id !== 'string' || raw.id === '') return { ok: false, code: 'finding-id', message: 'a finding has no id' }
  if (typeof raw.ruleId !== 'string' || !/^D0[1-7]$/.test(raw.ruleId)) {
    return { ok: false, code: 'finding-rule', message: `finding ${raw.id} has an unknown rule id` }
  }
  if (raw.severity !== 'high' && raw.severity !== 'notice' && raw.severity !== 'info') {
    return { ok: false, code: 'finding-severity', message: `finding ${raw.id} has an unknown severity` }
  }
  if (typeof raw.kind !== 'string' || raw.kind === '') return { ok: false, code: 'finding-kind', message: `finding ${raw.id} has no kind` }
  if (typeof raw.i18nKey !== 'string' || raw.i18nKey === '') {
    return { ok: false, code: 'finding-i18n', message: `finding ${raw.id} has no i18n key` }
  }
  if (!Array.isArray(raw.sourceKeys)) return { ok: false, code: 'finding-sources', message: `finding ${raw.id} has no sourceKeys array` }
  const sourceKeys: string[] = []
  for (const key of raw.sourceKeys) {
    if (typeof key !== 'string' || key === '') return { ok: false, code: 'finding-sources', message: `finding ${raw.id} has a malformed source key` }
    sourceKeys.push(key)
  }
  if (!Array.isArray(raw.evidence)) return { ok: false, code: 'finding-evidence', message: `finding ${raw.id} has no evidence array` }
  const evidence: DiagnosticEvidence[] = []
  for (const item of raw.evidence) {
    const read = readEvidence(item)
    if (!read.ok) return read
    evidence.push(read.value)
  }
  // §4.2：全局发现允许空身份，但**必须有全局证据**；条目级发现不允许悬空 identity。
  if (sourceKeys.length === 0 && evidence.length === 0) {
    return { ok: false, code: 'finding-global-evidence', message: `finding ${raw.id} is global but carries no evidence` }
  }
  if (!Array.isArray(raw.actions)) return { ok: false, code: 'finding-actions', message: `finding ${raw.id} has no actions array` }
  const actions: DiagnosticAction[] = []
  for (const candidate of raw.actions as readonly unknown[]) {
    if (candidate !== 'trim' && candidate !== 'keep' && candidate !== 'dismiss') {
      return { ok: false, code: 'finding-actions', message: `finding ${raw.id} has an unknown action` }
    }
    actions.push(candidate)
  }
  void rulesVersion
  return {
    ok: true,
    value: {
      id: raw.id,
      ruleId: raw.ruleId as DiagnosticRuleId,
      severity: raw.severity,
      kind: raw.kind,
      sourceKeys,
      evidence,
      actions,
      i18nKey: raw.i18nKey,
    },
  }
}

function readBlocker(raw: unknown): DiagnosticParseResult<DiagnosticBlocker> {
  if (!isRecord(raw)) return { ok: false, code: 'blocker-not-object', message: 'a blocker is not an object' }
  if (typeof raw.code !== 'string' || raw.code === '') return { ok: false, code: 'blocker-code', message: 'a blocker has no code' }
  if (!Array.isArray(raw.sourceKeys)) return { ok: false, code: 'blocker-sources', message: `blocker ${raw.code} has no sourceKeys array` }
  const sourceKeys: string[] = []
  for (const key of raw.sourceKeys) {
    if (typeof key !== 'string' || key === '') return { ok: false, code: 'blocker-sources', message: `blocker ${raw.code} has a malformed source key` }
    sourceKeys.push(key)
  }
  return {
    ok: true,
    value: {
      code: raw.code,
      sourceKeys,
      ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    },
  }
}

function readCoverage(raw: unknown): DiagnosticParseResult<DiagnosticCoverage> {
  if (!isRecord(raw)) return { ok: false, code: 'coverage-not-object', message: 'coverage is not an object' }
  if (!isKnownNonNegativeInt(raw.checkedEvents) || !isKnownNonNegativeInt(raw.uncheckedEvents)) {
    return { ok: false, code: 'coverage-counts', message: 'coverage has non-finite counts' }
  }
  if (typeof raw.complete !== 'boolean') return { ok: false, code: 'coverage-complete', message: 'coverage has no complete flag' }
  if (!isKnownNonNegativeInt(raw.textBytesChecked)) {
    return { ok: false, code: 'coverage-bytes', message: 'coverage has a non-finite text byte count' }
  }
  if (!isRecord(raw.limits) || !isKnownNonNegativeInt(raw.limits.maxEvents) || !isKnownNonNegativeInt(raw.limits.maxTextBytes)) {
    return { ok: false, code: 'coverage-limits', message: 'coverage has no usable limits' }
  }
  if (!Array.isArray(raw.unknownReasons)) {
    return { ok: false, code: 'coverage-reasons', message: 'coverage has no unknownReasons array' }
  }
  const unknownReasons: string[] = []
  for (const reason of raw.unknownReasons) {
    if (typeof reason !== 'string' || reason === '') return { ok: false, code: 'coverage-reasons', message: 'coverage has a malformed unknown reason' }
    unknownReasons.push(reason)
  }
  return {
    ok: true,
    value: {
      checkedEvents: raw.checkedEvents,
      uncheckedEvents: raw.uncheckedEvents,
      complete: raw.complete,
      textBytesChecked: raw.textBytesChecked,
      limits: { maxEvents: raw.limits.maxEvents, maxTextBytes: raw.limits.maxTextBytes },
      unknownReasons,
    },
  }
}

/**
 * 严格解析一份来自通道的报告（客户端与测试共用）。
 *
 * @param raw - 通道回答里的 `value`，形状不可信。
 * @param expectedSessionId - 期望的会话身份；给了就必须逐字相同（串会话防线）。
 */
export function parseDiagnosticReport(raw: unknown, expectedSessionId?: string): DiagnosticParseResult<DiagnosticReport> {
  if (!isRecord(raw)) return { ok: false, code: 'report-not-object', message: 'the report is not an object' }
  if (raw.schemaVersion !== REDLINE_DIAGNOSTIC_SCHEMA_VERSION) {
    return { ok: false, code: 'report-schema', message: `unsupported report schemaVersion: ${String(raw.schemaVersion)}` }
  }
  if (typeof raw.rulesVersion !== 'string' || raw.rulesVersion === '') {
    return { ok: false, code: 'report-rules', message: 'the report has no rules version' }
  }
  if (typeof raw.sessionId !== 'string' || raw.sessionId === '') {
    return { ok: false, code: 'report-session', message: 'the report has no session id' }
  }
  if (expectedSessionId !== undefined && raw.sessionId !== expectedSessionId) {
    return { ok: false, code: 'report-session', message: `the report belongs to another session (${raw.sessionId})` }
  }
  if (raw.capturedThroughSeq !== null && !isKnownNonNegativeInt(raw.capturedThroughSeq)) {
    return { ok: false, code: 'report-version', message: 'the report has an invalid capturedThroughSeq' }
  }
  for (const field of ['surfaceFingerprint', 'draftRevision', 'reportRevision'] as const) {
    if (typeof raw[field] !== 'string' || raw[field] === '') {
      return { ok: false, code: 'report-version', message: `the report has no ${field}` }
    }
  }
  const coverage = readCoverage(raw.coverage)
  if (!coverage.ok) return coverage
  if (!Array.isArray(raw.measurements)) return { ok: false, code: 'report-measurements', message: 'the report has no measurements array' }
  const measurements: DiagnosticMeasurement[] = []
  for (const item of raw.measurements) {
    const read = readMeasurement(item)
    if (!read.ok) return read
    measurements.push(read.value)
  }
  if (!Array.isArray(raw.findings)) return { ok: false, code: 'report-findings', message: 'the report has no findings array' }
  const findings: DiagnosticFinding[] = []
  for (const item of raw.findings) {
    const read = readFinding(item, raw.rulesVersion)
    if (!read.ok) return read
    findings.push(read.value)
  }
  if (!Array.isArray(raw.migrationBlockers)) {
    return { ok: false, code: 'report-blockers', message: 'the report has no migrationBlockers array' }
  }
  const migrationBlockers: DiagnosticBlocker[] = []
  for (const item of raw.migrationBlockers) {
    const read = readBlocker(item)
    if (!read.ok) return read
    migrationBlockers.push(read.value)
  }
  if (typeof raw.incomplete !== 'boolean' || typeof raw.readOnly !== 'boolean'
    || typeof raw.live !== 'boolean' || typeof raw.turnOpen !== 'boolean') {
    return { ok: false, code: 'report-flags', message: 'the report has ill-typed state flags' }
  }
  // `turnKnown` 是后加的防线字段：缺失按 `true` 读（缺字段不是"边界读不出来"的证据），
  // 给了就必须是布尔值 —— 老客户端/老夹具因此仍然可解析。
  if (raw.turnKnown !== undefined && typeof raw.turnKnown !== 'boolean') {
    return { ok: false, code: 'report-flags', message: 'the report has an ill-typed turnKnown flag' }
  }
  if (!isRecord(raw.counts)) return { ok: false, code: 'report-counts', message: 'the report has no counts' }
  const countsBag = raw.counts
  for (const field of ['entries', 'findings', 'high', 'notice', 'info', 'blockers'] as const) {
    if (!isKnownNonNegativeInt(countsBag[field])) {
      return { ok: false, code: 'report-counts', message: `the report counts have a non-finite ${field}` }
    }
  }
  // 覆盖不完整 ⟹ 报告必须自认 incomplete。这条不改写数据，只拒绝自相矛盾的报告。
  if (!coverage.value.complete && !raw.incomplete) {
    return { ok: false, code: 'report-consistency', message: 'an incomplete coverage must be reported as incomplete' }
  }
  return {
    ok: true,
    value: {
      schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
      rulesVersion: raw.rulesVersion,
      sessionId: raw.sessionId,
      capturedThroughSeq: raw.capturedThroughSeq === null ? null : raw.capturedThroughSeq,
      surfaceFingerprint: raw.surfaceFingerprint as string,
      draftRevision: raw.draftRevision as string,
      reportRevision: raw.reportRevision as string,
      coverage: coverage.value,
      measurements,
      findings,
      migrationBlockers,
      incomplete: raw.incomplete,
      readOnly: raw.readOnly,
      live: raw.live,
      turnKnown: raw.turnKnown ?? true,
      turnOpen: raw.turnOpen,
      counts: {
        entries: countsBag.entries as number,
        findings: countsBag.findings as number,
        high: countsBag.high as number,
        notice: countsBag.notice as number,
        info: countsBag.info as number,
        blockers: countsBag.blockers as number,
      },
    },
  }
}

// ── 本地决定：状态机（`docs/19` §6.1/§6.2）────────────────────────────────────

/** 一条已落地的本地决定。 */
export interface DiagnosticDecisionEntry {
  /** 命中的完整来源身份 key。 */
  readonly key: string
  readonly action: DiagnosticDecisionAction
  /** 该决定来自哪个 finding（服务端重验的一部分）。 */
  readonly findingId: string
  readonly ruleId: DiagnosticRuleId
  /** 服务端计算的、可给人看的理由。客户端不能自造。 */
  readonly reason: string
  /** 决定落地时间（ISO-8601）。 */
  readonly decidedAt: string
}

/** 决定文件的磁盘形状。独立于草稿 v1 文件（`docs/19` §6.2）。 */
export interface DiagnosticDecisionFile {
  readonly schemaVersion: number
  readonly rulesVersion: string
  readonly sessionId: string
  /** 这份决定所针对的报告 revision。 */
  readonly reportRevision: string
  readonly surfaceFingerprint: string
  readonly draftRevision: string
  /** 单调递增的 CAS revision：任何一次真正改变决定集的操作 +1。 */
  readonly revision: number
  readonly entries: readonly DiagnosticDecisionEntry[]
}

/** 当前报告版本（用于 stale 判定）。 */
export interface DiagnosticDecisionScope {
  readonly rulesVersion: string
  /**
   * 所审报告的 revision。**可选**：能重算它的调用方（`diagnostic.read`）给出它，
   * 只持有来源/草稿版本的一方（`carrier.plan` 的严格捕获）可以省略。
   * 省略时按 `docs/19` §6.2 的字面口径判定：`rulesVersion / source / draft` 任一变化即 stale。
   */
  readonly reportRevision?: string
  readonly surfaceFingerprint: string
  readonly draftRevision: string
}

export function emptyDiagnosticDecisions(sessionId: string, scope: DiagnosticDecisionScope): DiagnosticDecisionFile {
  return {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: scope.rulesVersion,
    sessionId,
    // 省略 `reportRevision` 的调用方（carrier.plan 的严格捕获）落成空串：它仍会比对
    // rulesVersion/source/draft，只是不把 reportRevision 当条件。
    reportRevision: scope.reportRevision ?? '',
    surfaceFingerprint: scope.surfaceFingerprint,
    draftRevision: scope.draftRevision,
    revision: 0,
    entries: [],
  }
}

/**
 * 旧决定是否整体过期（`docs/19` §6.2）：source / draft / rulesVersion 任一变化即 stale；
 * 调用方给出 `reportRevision` 时它也必须相等（能重算它的 `diagnostic.read` 给出，
 * 只持有来源/草稿版本的 `carrier.plan` 可省略）。
 * 保守规则：**即使只是新增了一条来源消息**也判 stale，不把旧决定自动迁移到新报告。
 */
export function isDiagnosticDecisionStale(file: DiagnosticDecisionFile, scope: DiagnosticDecisionScope): boolean {
  return file.rulesVersion !== scope.rulesVersion
    || file.surfaceFingerprint !== scope.surfaceFingerprint
    || file.draftRevision !== scope.draftRevision
    || (scope.reportRevision !== undefined && file.reportRevision !== scope.reportRevision)
}

/** 一条 key 当前的决定（没有就是 undefined = 未处理）。 */
export function diagnosticDecisionEntryOf(
  file: DiagnosticDecisionFile,
  key: string,
): DiagnosticDecisionEntry | undefined {
  return file.entries.find(entry => entry.key === key)
}

/**
 * 落实/撤销一条决定。**纯函数**：返回新文件，不改传入对象。
 *
 * 幂等：同一 key 重复提交**同一状态**时不产生新 revision，也不改 `decidedAt`
 * （`docs/19` §6.2 "通过 CAS 后重复同状态不产生额外 revision"）。
 */
export function applyDiagnosticDecision(
  file: DiagnosticDecisionFile,
  next: {
    readonly key: string
    readonly action: DiagnosticDecideAction
    readonly findingId?: string
    readonly ruleId?: DiagnosticRuleId
    readonly reason?: string
    readonly decidedAt: string
  },
): DiagnosticDecisionFile {
  const existing = diagnosticDecisionEntryOf(file, next.key)
  if (next.action === 'clear') {
    if (existing === undefined) return file
    return {
      ...file,
      revision: file.revision + 1,
      entries: file.entries.filter(entry => entry.key !== next.key),
    }
  }
  if (existing !== undefined && existing.action === next.action
    && existing.findingId === (next.findingId ?? existing.findingId)
    && existing.reason === (next.reason ?? existing.reason)) {
    return file
  }
  const entry: DiagnosticDecisionEntry = {
    key: next.key,
    action: next.action,
    findingId: next.findingId ?? existing?.findingId ?? '',
    ruleId: next.ruleId ?? existing?.ruleId ?? 'D07',
    reason: next.reason ?? existing?.reason ?? '',
    decidedAt: next.decidedAt,
  }
  const entries = existing === undefined
    ? [...file.entries, entry]
    : file.entries.map(candidate => candidate.key === next.key ? entry : candidate)
  entries.sort((left, right) => left.key.localeCompare(right.key))
  return { ...file, revision: file.revision + 1, entries }
}

/** 用户明确清除该会话的所有体检决定（`docs/19` §6.3 `diagnostic.clear`）。 */
export function clearDiagnosticDecisions(file: DiagnosticDecisionFile, scope: DiagnosticDecisionScope): DiagnosticDecisionFile {
  if (file.entries.length === 0 && !isDiagnosticDecisionStale(file, scope)) return file
  return { ...emptyDiagnosticDecisions(file.sessionId, scope), revision: file.revision + 1 }
}

/** manifest 能用的有效决定（stale 时一律为空 ⟹ 不改变 delivery）。 */
export interface DiagnosticDecisionEffect {
  /** 有效（非 stale）的决定集。 */
  readonly stale: boolean
  /** 进入 manifest 的裁剪集（`trim`）。 */
  readonly trimmed: readonly { readonly key: string; readonly reason: string }[]
  /** 明确保留集（`keep`），优先级高于人工编辑。 */
  readonly kept: readonly string[]
  /** 被隐藏的 finding id（`dismiss` 只影响报告展示）。 */
  readonly dismissed: readonly string[]
}

/**
 * 计算决定对 manifest 的效果（`docs/19` §6.1）。
 *
 * `dismiss` **只**影响报告展示：它既不进 `kept` 也不进 `trimmed`，因此不可能改变 delivery。
 */
export function diagnosticDecisionEffect(
  file: DiagnosticDecisionFile,
  scope: DiagnosticDecisionScope,
): DiagnosticDecisionEffect {
  if (isDiagnosticDecisionStale(file, scope)) {
    return { stale: true, trimmed: [], kept: [], dismissed: [] }
  }
  const trimmed: { key: string; reason: string }[] = []
  const kept: string[] = []
  const dismissed: string[] = []
  for (const entry of file.entries) {
    if (entry.action === 'trim') trimmed.push({ key: entry.key, reason: entry.reason })
    else if (entry.action === 'keep') kept.push(entry.key)
    else dismissed.push(entry.findingId)
  }
  trimmed.sort((left, right) => left.key.localeCompare(right.key))
  kept.sort((left, right) => left.localeCompare(right))
  dismissed.sort((left, right) => left.localeCompare(right))
  return { stale: false, trimmed, kept, dismissed }
}

/** 序列化：确定（按 key 排序、2 空格缩进、换行结尾），保证 revision 与磁盘字节稳定。 */
export function serializeDiagnosticDecisions(file: DiagnosticDecisionFile): string {
  const entries = [...file.entries]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(entry => ({
      key: entry.key,
      action: entry.action,
      findingId: entry.findingId,
      ruleId: entry.ruleId,
      reason: entry.reason,
      decidedAt: entry.decidedAt,
    }))
  const wire: DiagnosticDecisionFile = {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: file.rulesVersion,
    sessionId: file.sessionId,
    reportRevision: file.reportRevision,
    surfaceFingerprint: file.surfaceFingerprint,
    draftRevision: file.draftRevision,
    revision: file.revision,
    entries,
  }
  return `${JSON.stringify(wire, null, 2)}\n`
}

/**
 * 严格解析决定文件。坏 JSON / 未知 schema / 身份错位一律**拒绝**，绝不当空表处理
 * （`docs/19` §6.2；与草稿文件同一口径）。
 *
 * @param raw - 文件内容，或 `null`（文件不存在 ⟹ 空决定集）。
 * @param expectedSessionId - 期望的会话身份，给了就必须逐字相同。
 */
export function parseDiagnosticDecisions(
  raw: string | null | undefined,
  expectedSessionId?: string,
  expectedRulesVersion?: string,
): DiagnosticParseResult<DiagnosticDecisionFile> {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return {
      ok: true,
      value: {
        schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
        rulesVersion: expectedRulesVersion ?? REDLINE_DIAGNOSTIC_RULES_VERSION,
        sessionId: expectedSessionId ?? '',
        reportRevision: '',
        surfaceFingerprint: '',
        draftRevision: '',
        revision: 0,
        entries: [],
      },
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'decision-corrupt', message: 'the decision file is not valid JSON' }
  }
  if (!isRecord(parsed)) return { ok: false, code: 'decision-corrupt', message: 'the decision file is not an object' }
  if (parsed.schemaVersion !== REDLINE_DIAGNOSTIC_SCHEMA_VERSION) {
    return { ok: false, code: 'decision-schema', message: `unsupported decision schemaVersion: ${String(parsed.schemaVersion)}` }
  }
  if (typeof parsed.sessionId !== 'string' || parsed.sessionId === '') {
    return { ok: false, code: 'decision-corrupt', message: 'the decision file has no session id' }
  }
  if (expectedSessionId !== undefined && parsed.sessionId !== expectedSessionId) {
    return { ok: false, code: 'decision-corrupt', message: `the decision file belongs to another session (${parsed.sessionId})` }
  }
  if (typeof parsed.rulesVersion !== 'string' || parsed.rulesVersion === '') {
    return { ok: false, code: 'decision-corrupt', message: 'the decision file has no rules version' }
  }
  if (expectedRulesVersion !== undefined && parsed.rulesVersion !== expectedRulesVersion) {
    // 旧规则的决定不能当现状用：调用方把它当"存在但 stale/不受支持"处理，而不是合并进新报告。
    return { ok: false, code: 'decision-rules', message: `unsupported decision rulesVersion: ${parsed.rulesVersion}` }
  }
  if (!isKnownNonNegativeInt(parsed.revision)) {
    return { ok: false, code: 'decision-corrupt', message: 'the decision file has no usable revision' }
  }
  for (const field of ['reportRevision', 'surfaceFingerprint', 'draftRevision'] as const) {
    if (typeof parsed[field] !== 'string') {
      return { ok: false, code: 'decision-corrupt', message: `the decision file has no ${field}` }
    }
  }
  if (!Array.isArray(parsed.entries)) {
    return { ok: false, code: 'decision-corrupt', message: 'the decision file has no entries array' }
  }
  const seen = new Set<string>()
  const entries: DiagnosticDecisionEntry[] = []
  for (const item of parsed.entries) {
    if (!isRecord(item)) return { ok: false, code: 'decision-corrupt', message: 'a decision entry is not an object' }
    if (typeof item.key !== 'string' || item.key === '') {
      return { ok: false, code: 'decision-corrupt', message: 'a decision entry has no source key' }
    }
    if (seen.has(item.key)) {
      return { ok: false, code: 'decision-corrupt', message: `duplicate decision identity: ${item.key}` }
    }
    seen.add(item.key)
    if (item.action !== 'trim' && item.action !== 'keep' && item.action !== 'dismiss') {
      return { ok: false, code: 'decision-corrupt', message: `decision ${item.key} has an unknown action` }
    }
    if (typeof item.findingId !== 'string' || typeof item.reason !== 'string' || typeof item.decidedAt !== 'string'
      || (typeof item.ruleId !== 'string' || !/^D0[1-7]$/.test(item.ruleId))) {
      return { ok: false, code: 'decision-corrupt', message: `decision ${item.key} is incomplete` }
    }
    entries.push({
      key: item.key,
      action: item.action,
      findingId: item.findingId,
      ruleId: item.ruleId as DiagnosticRuleId,
      reason: item.reason,
      decidedAt: item.decidedAt,
    })
  }
  entries.sort((left, right) => left.key.localeCompare(right.key))
  return {
    ok: true,
    value: {
      schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
      rulesVersion: parsed.rulesVersion,
      sessionId: parsed.sessionId,
      reportRevision: parsed.reportRevision as string,
      surfaceFingerprint: parsed.surfaceFingerprint as string,
      draftRevision: parsed.draftRevision as string,
      revision: parsed.revision,
      entries,
    },
  }
}

/**
 * 一个 session id → 决定文件名的安全键。与草稿的 `draftFileName` 同一套
 * "可读前缀 + 短哈希" 口径：macOS 大小写不敏感、超长 id 会撞 255 字节。
 * 文件名前缀不同（`redline-diagnostics-`），所以两种文件永不互相覆盖。
 */
export function diagnosticFileName(sessionId: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index)
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
  }
  const readable = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
  return `redline-diagnostics-${readable}-${hash.toString(16).padStart(8, '0')}.json`
}

// ── 通道线形状（`docs/19` §6.3）───────────────────────────────────────────────
//
// 三个 op（`diagnostic.read` / `diagnostic.decide` / `diagnostic.clear`）都走**现有**
// channel（不新增 route、不新增模型工具）。这里冻结它们的回答形状，宿主与客户端各自
// 严格解析同一份定义，避免"客户端自己算一份结论"（`docs/19` §3）。

/** 决定状态的线上视图：revision + 是否整体 stale + 逐条决定。 */
export interface DiagnosticDecisionState {
  readonly revision: number
  /** true ⟹ 这些决定**不生效**（界面必须明说，且禁止"沿用旧报告"）。 */
  readonly stale: boolean
  readonly entries: readonly DiagnosticDecisionEntry[]
  readonly counts: {
    readonly trim: number
    readonly keep: number
    readonly dismiss: number
  }
}

/** `diagnostic.read` 的回答：只读报告 + 决定状态 + 可选的本地覆盖/轮次附加字段。 */
export interface DiagnosticReadValue {
  readonly report: DiagnosticReport
  readonly decisions: DiagnosticDecisionState
  /**
   * 被本地编辑覆盖（编辑正文胜过裁剪建议）的完整 sourceKey 列表。
   * 省略 = 老宿主未提供（未知，不猜成空列表）；给了就必须是去重的非空字符串数组。
   */
  readonly overriddenKeys?: readonly string[]
  /**
   * 本次读取时的轮次开启状态。省略 = 老宿主未提供，客户端回退到 `report.turnOpen`；
   * 给了就必须与 `report.turnOpen` 一致（同一份捕获的单一真相源）。
   */
  readonly turnOpen?: boolean
}

/** `diagnostic.decide` / `diagnostic.clear` 的回答。 */
export interface DiagnosticMutationValue {
  readonly decisions: DiagnosticDecisionState
  /** 这次调用是否真的改变了决定集（幂等提交或 clear 空表时为 false）。 */
  readonly changed: boolean
}

function readDecisionEntry(raw: unknown): DiagnosticParseResult<DiagnosticDecisionEntry> {
  if (!isRecord(raw)) return { ok: false, code: 'decision-corrupt', message: 'a decision entry is not an object' }
  if (typeof raw.key !== 'string' || raw.key === '') {
    return { ok: false, code: 'decision-corrupt', message: 'a decision entry has no source key' }
  }
  if (raw.action !== 'trim' && raw.action !== 'keep' && raw.action !== 'dismiss') {
    return { ok: false, code: 'decision-corrupt', message: `decision ${raw.key} has an unknown action` }
  }
  if (typeof raw.findingId !== 'string' || typeof raw.reason !== 'string' || typeof raw.decidedAt !== 'string'
    || typeof raw.ruleId !== 'string' || !/^D0[1-7]$/.test(raw.ruleId)) {
    return { ok: false, code: 'decision-corrupt', message: `decision ${raw.key} is incomplete` }
  }
  return {
    ok: true,
    value: {
      key: raw.key,
      action: raw.action,
      findingId: raw.findingId,
      ruleId: raw.ruleId as DiagnosticRuleId,
      reason: raw.reason,
      decidedAt: raw.decidedAt,
    },
  }
}

/** 严格解析决定状态（客户端与宿主重验共用）。 */
export function parseDiagnosticDecisionState(raw: unknown): DiagnosticParseResult<DiagnosticDecisionState> {
  if (!isRecord(raw)) return { ok: false, code: 'decision-corrupt', message: 'the decision state is not an object' }
  if (!isKnownNonNegativeInt(raw.revision)) {
    return { ok: false, code: 'decision-corrupt', message: 'the decision state has no usable revision' }
  }
  if (typeof raw.stale !== 'boolean') {
    return { ok: false, code: 'decision-corrupt', message: 'the decision state has no stale flag' }
  }
  if (!Array.isArray(raw.entries)) {
    return { ok: false, code: 'decision-corrupt', message: 'the decision state has no entries array' }
  }
  const entries: DiagnosticDecisionEntry[] = []
  const seen = new Set<string>()
  for (const item of raw.entries) {
    const read = readDecisionEntry(item)
    if (!read.ok) return read
    if (seen.has(read.value.key)) {
      return { ok: false, code: 'decision-corrupt', message: `duplicate decision identity: ${read.value.key}` }
    }
    seen.add(read.value.key)
    entries.push(read.value)
  }
  const counts = { trim: 0, keep: 0, dismiss: 0 }
  for (const entry of entries) counts[entry.action] += 1
  return { ok: true, value: { revision: raw.revision, stale: raw.stale, entries, counts } }
}

/** 严格解析 `diagnostic.read` 的回答。 */
export function parseDiagnosticReadValue(raw: unknown, expectedSessionId?: string): DiagnosticParseResult<DiagnosticReadValue> {
  if (!isRecord(raw)) return { ok: false, code: 'read-not-object', message: 'the read value is not an object' }
  const report = parseDiagnosticReport(raw.report, expectedSessionId)
  if (!report.ok) return report
  const decisions = parseDiagnosticDecisionState(raw.decisions)
  if (!decisions.ok) return decisions
  let overriddenKeys: readonly string[] | undefined
  if (raw.overriddenKeys !== undefined) {
    if (!Array.isArray(raw.overriddenKeys)) {
      return { ok: false, code: 'read-overridden-keys', message: 'overriddenKeys is not an array' }
    }
    const seen = new Set<string>()
    const keys: string[] = []
    for (const item of raw.overriddenKeys) {
      if (typeof item !== 'string' || item === '') {
        return { ok: false, code: 'read-overridden-keys', message: 'an overridden key is not a non-empty string' }
      }
      if (seen.has(item)) {
        return { ok: false, code: 'read-overridden-keys', message: `duplicate overridden key: ${item}` }
      }
      seen.add(item)
      keys.push(item)
    }
    overriddenKeys = keys
  }
  let turnOpen: boolean | undefined
  if (raw.turnOpen !== undefined) {
    if (typeof raw.turnOpen !== 'boolean') {
      return { ok: false, code: 'read-turn-open', message: 'turnOpen is not a boolean' }
    }
    if (raw.turnOpen !== report.value.turnOpen) {
      return { ok: false, code: 'read-turn-open', message: 'the read turnOpen contradicts report.turnOpen' }
    }
    turnOpen = raw.turnOpen
  }
  return {
    ok: true,
    value: {
      report: report.value,
      decisions: decisions.value,
      ...(overriddenKeys === undefined ? {} : { overriddenKeys }),
      ...(turnOpen === undefined ? {} : { turnOpen }),
    },
  }
}

/** 严格解析 `diagnostic.decide` / `diagnostic.clear` 的回答。 */
export function parseDiagnosticMutationValue(raw: unknown): DiagnosticParseResult<DiagnosticMutationValue> {
  if (!isRecord(raw)) return { ok: false, code: 'mutation-not-object', message: 'the mutation value is not an object' }
  if (typeof raw.changed !== 'boolean') {
    return { ok: false, code: 'mutation-changed', message: 'the mutation value has no changed flag' }
  }
  const decisions = parseDiagnosticDecisionState(raw.decisions)
  if (!decisions.ok) return decisions
  return { ok: true, value: { decisions: decisions.value, changed: raw.changed } }
}

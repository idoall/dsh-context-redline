/**
 * C05/C06 · 纯诊断器（`docs/19` §4/§5，`docs/20` C05+C06）。
 *
 * 输入一份宿主组装好的稳定捕获（`DiagnosticInput`），产出确定性 `DiagnosticReport`：
 * **不 I/O、不注册、不改传入对象、无时钟、无随机**。同一输入必得同一份有序 findings。
 *
 * 三条不可动摇的口径：
 *   · **unknown ≠ 0**：读不到的测量保持 `null`，绝不折算成 0（D07）；
 *   · **只报告事实，不预选去留**：大块（D02）与重复（D03）只是候选整理理由，
 *     逐条决定权在用户；重复不是可删性证明，`dismiss` 只影响展示；
 *   · **覆盖不完整 / 身份不可核验 ⟹ 禁用裁剪**（`docs/19` §4.2）：只读报告的发现
 *     一律不给 `trim` 动作，宿主再按 `report.readOnly` 重验。
 *
 * 固定阈值一律来自 `src/shared/redline-diagnostics.ts`，本文件不写第二份数字。
 * `i18nKey` 固定为 `diag.kind.<kind>`（客户端 `diagnostics.tsx` 的字典族）。
 */

import {
  DIAGNOSTIC_CAPACITY_HIGH_RATIO,
  DIAGNOSTIC_CAPACITY_NOTICE_RATIO,
  DIAGNOSTIC_LARGE_TEXT_CODEPOINTS,
  DIAGNOSTIC_TOOL_SHARE_RATIO,
  DIAGNOSTIC_UNKNOWN,
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
  diagnosticFingerprint,
  diagnosticReportRevisionOf,
  diagnosticSourceKeyOf,
  parseDiagnosticSourceKey,
  type DiagnosticAction,
  type DiagnosticBlocker,
  type DiagnosticCoverage,
  type DiagnosticEntry,
  type DiagnosticEvidence,
  type DiagnosticFinding,
  type DiagnosticInput,
  type DiagnosticMeasurement,
  type DiagnosticReport,
  type DiagnosticSeverity,
  type DiagnosticSourceRole,
} from '../shared/redline-diagnostics'

/** 关键测量的稳定 ID（`docs/19` §4.2 的命名：宿主按同一套词表产出）。 */
const MEASUREMENT_OCCUPANCY = 'context-occupancy'
const MEASUREMENT_WINDOW = 'context-window'
const MEASUREMENT_TOOL_TOKENS = 'tool-result-tokens'
const MEASUREMENT_TOTAL_TOKENS = 'surface-total-tokens'

const SEVERITY_RANK: Record<DiagnosticSeverity, number> = { high: 0, notice: 1, info: 2 }
const SOURCE_ROLES: readonly DiagnosticSourceRole[] = ['system', 'user', 'inject', 'skill', 'assistant', 'tool']
/** 可裁剪的建议（逐条、人工接受）；全局容量/占比与迁移阻断不给裁剪动作。 */
const PER_ENTRY_ACTIONS: readonly DiagnosticAction[] = ['trim', 'keep', 'dismiss']
const REPORT_ONLY_ACTIONS: readonly DiagnosticAction[] = ['dismiss']
const IMAGE_ACTIONS: readonly DiagnosticAction[] = ['keep', 'dismiss']
/** 重复分组的角色门禁（`docs/19` §5 D03）：只有 inject/skill 参与自动分组。 */
const DUPLICATE_ROLES: readonly DiagnosticSourceRole[] = ['inject', 'skill']

/** 一条条目的身份核验结果。`key === null` ⟹ 不能作为任何决定的目标。 */
export interface VerifiedEntry {
  readonly entry: DiagnosticEntry
  readonly key: string | null
  /** 身份不可核验的机器码（`duplicate-identity` / `invalid-identity`）。 */
  readonly defect: string | null
}

/** 身份已核验的条目：`key` 一定非空，可以进入条目级规则。 */
interface Targeted {
  readonly entry: DiagnosticEntry
  readonly key: string
}

/** 一个待组装 finding 的最小描述。 */
interface FindingDraft {
  readonly id: string
  readonly ruleId: DiagnosticFinding['ruleId']
  readonly severity: DiagnosticSeverity
  readonly kind: string
  readonly sourceKeys: readonly string[]
  readonly evidence: readonly DiagnosticEvidence[]
  readonly actions: readonly DiagnosticAction[]
}

const SURROGATE_PAIR = /[\uD800-\uDFFF]/

/** Unicode 码点数（emoji 算 1，不是 UTF-16 单元）。 */
function codepointsOf(text: string): number {
  if (!SURROGATE_PAIR.test(text)) return text.length
  let count = 0
  for (const _ of text) count += 1
  return count
}

/**
 * 分组用的 32 位 FNV-1a 桶哈希（与 `redline-drafts.ts` 的 `stableKeyOf` 同一算法）。
 *
 * ⚠️ 它**只**用于把候选分桶以少比几次；相等判定永远走完整正文比较
 * （`docs/19` §4.2"摘要或 hash 只能加速分组，不能按 hash 删除"）。32 位哈希
 * 在几千条规模上本来就会碰撞，这正是必须全文比较的原因。
 */
function bucketHashOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
  }
  return hash >>> 0
}

function byId(measurements: readonly DiagnosticMeasurement[], id: string): DiagnosticMeasurement | undefined {
  return measurements.find(item => item.id === id)
}

/** 两个测量是否可相除：同一单位 + 快照不冲突。 */
function sameSlice(left: DiagnosticMeasurement, right: DiagnosticMeasurement): boolean {
  if (left.unit !== right.unit) return false
  // 一边有快照、另一边没有 ⟹ 无法证明是同一份观察，**不能相除**（与"unknown ≠ 0"同一条口径）。
  if ((left.asOfSeq === null) !== (right.asOfSeq === null)) return false
  return left.asOfSeq === null || left.asOfSeq === right.asOfSeq
}

/** 同一口径：同一单位 + 同一来源 + 快照不冲突（`docs/19` §4.2 不混切面）。 */
function sameBasis(left: DiagnosticMeasurement, right: DiagnosticMeasurement): boolean {
  return sameSlice(left, right) && left.source === right.source
}

/** 一条可用的已知测量值。 */
function knownValue(measurement: DiagnosticMeasurement | undefined): number | null {
  return measurement === undefined || measurement.value === null ? null : measurement.value
}

function isSourceRole(value: string): value is DiagnosticSourceRole {
  return (SOURCE_ROLES as readonly string[]).includes(value)
}

/**
 * 核验一条条目的身份与结构（D06 的"非法身份/结构"前置检查）。
 *
 * 身份是决定与裁剪的唯一目标：这里的 `key` 必须与 `diagnosticSourceKeyOf` 逐字一致，
 * 否则（或与另一条撞 key）该条**不参与任何条目级规则**，只由 D06 如实报告。
 */
function verifyEntry(entry: DiagnosticEntry): VerifiedEntry {
  const parsed = parseDiagnosticSourceKey(entry.sourceKey)
  if (!parsed.ok) return { entry, key: null, defect: 'invalid-identity' }
  const expected = diagnosticSourceKeyOf(parsed.value)
  if (typeof entry.key !== 'string' || entry.key === '' || entry.key !== expected) {
    return { entry, key: null, defect: 'invalid-identity' }
  }
  if (entry.sourceKey.kind === 'event' && entry.type !== entry.sourceKey.type) {
    return { entry, key: null, defect: 'invalid-identity' }
  }
  if (typeof entry.type !== 'string' || entry.type === '' || !isSourceRole(entry.sourceRole)) {
    return { entry, key: null, defect: 'invalid-identity' }
  }
  if (!Number.isFinite(entry.order) || !Number.isInteger(entry.imageBlocks) || entry.imageBlocks < 0) {
    return { entry, key: null, defect: 'invalid-identity' }
  }
  return { entry, key: entry.key, defect: null }
}

/**
 * 身份与结构核验 + 撞 key 检测：撞 key 的两条都不可作为目标（不静默挑一条）。
 *
 * 单一真相源：D06 的 invalid-identity/duplicate-identity 与宿主 `overriddenKeys`
 * 都必须走这一份核验，不能在宿主侧另抄一份 parse/key 子集。
 */
export function verifyDiagnosticEntries(entries: readonly DiagnosticEntry[]): VerifiedEntry[] {
  const verified = entries.map(verifyEntry)
  const countByKey = new Map<string, number>()
  for (const item of verified) {
    if (item.key !== null) countByKey.set(item.key, (countByKey.get(item.key) ?? 0) + 1)
  }
  return verified.map((item) => {
    if (item.key !== null && (countByKey.get(item.key) ?? 0) > 1) {
      return { entry: item.entry, key: null, defect: 'duplicate-identity' }
    }
    return item
  })
}

/**
 * 可被本地编辑覆盖（编辑正文胜过裁剪建议）的已验证唯一身份，按条目顺序。
 *
 * 与 {@link verifyDiagnosticEntries}/D06 共用同一份身份与结构核验：任何
 * invalid-identity / duplicate-identity 条目都不会进入；删除墓碑/已删除编辑不算覆盖。
 */
export function overridableDiagnosticKeys(entries: readonly DiagnosticEntry[]): string[] {
  const keys: string[] = []
  for (const item of verifyDiagnosticEntries(entries)) {
    if (item.key === null) continue
    if (!(item.entry.edited && !item.entry.deleted)) continue
    keys.push(item.key)
  }
  return keys
}

/** D03 的形状门禁：纯文本 inject/skill user-message（媒体/工具结果/未知 producer 都不参加）。 */
function isDuplicateShape(entry: DiagnosticEntry): boolean {
  return entry.type === 'user/message'
    && DUPLICATE_ROLES.includes(entry.sourceRole)
    && entry.text !== ''
    && entry.imageBlocks === 0
    && !entry.hasRejectedMedia
    && !entry.unpairedTool
    && entry.toolLink === undefined
}

/** 桶哈希的载荷：只做加速，允许碰撞。 */
function duplicateBucketPayload(entry: DiagnosticEntry): string {
  return [
    entry.producer ?? '',
    entry.sourceRole,
    entry.type,
    entry.text,
    entry.reasoning,
  ].join('\u0000')
}

/** 完整相等的判据：有效正文、reasoning、角色、来源形态（JSON 序列化即无损逐字比较）。 */
function duplicateExactKey(entry: DiagnosticEntry): string {
  return JSON.stringify([entry.producer, entry.sourceRole, entry.type, entry.text, entry.reasoning])
}

/** 诊断产物。 */
interface Diagnosis {
  readonly findings: readonly DiagnosticFinding[]
  readonly blockers: readonly DiagnosticBlocker[]
  readonly coverage: DiagnosticCoverage
  readonly incomplete: boolean
  readonly readOnly: boolean
}

function unknownFinding(suffix: string, evidence: readonly DiagnosticEvidence[], sourceKeys: readonly string[] = []): FindingDraft {
  return {
    id: `D07:${suffix}`,
    ruleId: 'D07',
    severity: 'info',
    kind: 'unknown',
    sourceKeys,
    evidence,
    actions: REPORT_ONLY_ACTIONS,
  }
}

function diagnoseRules(input: DiagnosticInput): Diagnosis {
  const verified = verifyDiagnosticEntries(input.entries)
  const targeted: Targeted[] = []
  for (const item of verified) {
    if (item.key !== null) targeted.push({ entry: item.entry, key: item.key })
  }
  const orderByKey = new Map<string, number>()
  for (const item of targeted) orderByKey.set(item.key, item.entry.order)

  // 身份不可核验 ⟹ 不能作为裁剪目标（`docs/19` §4.2）。报告的覆盖必须如实降级，
  // 不能一边说"完整"一边给出无法定位的条目。
  const unverifiable = verified.filter(item => item.key === null)
  const coverage: DiagnosticCoverage = unverifiable.length === 0 ? input.coverage : {
    ...input.coverage,
    complete: false,
    unknownReasons: input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified)
      ? [...input.coverage.unknownReasons]
      : [...input.coverage.unknownReasons, DIAGNOSTIC_UNKNOWN.identityUnverified],
  }
  const incomplete = !coverage.complete
  // 轮次边界读不出来 ⟹ 无法证明轮次已闭合 ⟹ 只读（并撤掉 trim），与宿主写门禁一致。
  const readOnly = !input.live || input.turnKnown === false || input.turnOpen || incomplete

  const drafts: FindingDraft[] = []
  const missingMeasurements: string[] = []
  const push = (draft: FindingDraft): void => { drafts.push(draft) }

  // ── D01 容量比例：占用与窗口都已知、同口径、窗口 > 0 才相除 ─────────────────
  const occupancy = byId(input.measurements, MEASUREMENT_OCCUPANCY)
  const windowMeasurement = byId(input.measurements, MEASUREMENT_WINDOW)
  if (knownValue(occupancy) === null) missingMeasurements.push(MEASUREMENT_OCCUPANCY)
  if (knownValue(windowMeasurement) === null) missingMeasurements.push(MEASUREMENT_WINDOW)
  const occupancyValue = knownValue(occupancy)
  const windowValue = knownValue(windowMeasurement)
  if (occupancyValue !== null && windowValue !== null && occupancy !== undefined && windowMeasurement !== undefined) {
    // `docs/19` §4.2：**不将不同切面的分子分母相除**。所以 D01 与 D04 用同一条同口径判据
    // （同单位 + 同 `source` + 快照不冲突）。宿主两个测量都来自 `contextPressure`，
    // 所以这条收紧不会削弱真实信号，只会挡住"拿计量服务的占用除以别处来的窗口"。
    if (!sameBasis(occupancy, windowMeasurement)) {
      push(unknownFinding('basis-mismatch:capacity', [
        { code: 'measurementBasisMismatch', value: `${occupancy.id}|${windowMeasurement.id}` },
        { code: 'occupancyUnit', value: occupancy.unit },
        { code: 'windowUnit', value: windowMeasurement.unit },
      ]))
    } else if (windowValue <= 0) {
      push(unknownFinding('window-not-positive', [{ code: 'windowNotPositive', value: windowValue }]))
    } else {
      const ratio = occupancyValue / windowValue
      if (ratio >= DIAGNOSTIC_CAPACITY_NOTICE_RATIO) {
        push({
          id: 'D01:capacity',
          ruleId: 'D01',
          severity: ratio >= DIAGNOSTIC_CAPACITY_HIGH_RATIO ? 'high' : 'notice',
          kind: 'capacity',
          sourceKeys: [],
          evidence: [
            { code: 'occupancy', value: occupancyValue },
            { code: 'window', value: windowValue },
            { code: 'ratio', value: ratio },
            { code: 'thresholdNotice', value: DIAGNOSTIC_CAPACITY_NOTICE_RATIO },
            { code: 'thresholdHigh', value: DIAGNOSTIC_CAPACITY_HIGH_RATIO },
            { code: 'estimated', value: occupancy.estimated || windowMeasurement.estimated },
          ],
          actions: REPORT_ONLY_ACTIONS,
        })
      }
    }
  }

  // ── D02 大块文本：>8192 码点只是提示；已删除/不可迁移不参与 ──────────────────
  for (const item of targeted) {
    const entry = item.entry
    if (entry.deleted || !entry.migratable) continue
    const textCodepoints = codepointsOf(entry.text)
    const reasoningCodepoints = codepointsOf(entry.reasoning)
    const total = textCodepoints + reasoningCodepoints
    if (total <= DIAGNOSTIC_LARGE_TEXT_CODEPOINTS) continue
    push({
      id: `D02:${item.key}`,
      ruleId: 'D02',
      severity: 'notice',
      kind: 'large-text',
      sourceKeys: [item.key],
      evidence: [
        { code: 'codepoints', value: total },
        { code: 'threshold', value: DIAGNOSTIC_LARGE_TEXT_CODEPOINTS },
        { code: 'textCodepoints', value: textCodepoints },
        { code: 'reasoningCodepoints', value: reasoningCodepoints },
      ],
      actions: PER_ENTRY_ACTIONS,
    })
  }

  // ── D05 图片遗漏：只报事实，不给裁剪图片的动作；纯图片不伪造文本候选 ─────────
  for (const item of targeted) {
    const entry = item.entry
    if (entry.deleted || entry.imageBlocks <= 0) continue
    push({
      id: `D05:${item.key}`,
      ruleId: 'D05',
      severity: 'notice',
      kind: 'images',
      sourceKeys: [item.key],
      evidence: [
        { code: 'omittedImages', value: entry.imageBlocks },
        { code: 'pureImage', value: entry.text === '' && entry.reasoning === '' },
        { code: 'textCodepoints', value: codepointsOf(entry.text) },
      ],
      actions: IMAGE_ACTIONS,
    })
  }

  // ── D03 完全重复：候选整理，不是可删性证明 ──────────────────────────────────
  const duplicateCandidates: Targeted[] = []
  const producerUnknown: Targeted[] = []
  for (const item of targeted) {
    if (item.entry.deleted || !item.entry.migratable || !isDuplicateShape(item.entry)) continue
    if (item.entry.producer === null) producerUnknown.push(item)
    else duplicateCandidates.push(item)
  }
  const buckets = new Map<number, Targeted[]>()
  for (const item of duplicateCandidates) {
    const bucket = bucketHashOf(duplicateBucketPayload(item.entry))
    const list = buckets.get(bucket)
    if (list === undefined) buckets.set(bucket, [item])
    else list.push(item)
  }
  const groups: Targeted[][] = []
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    // 桶哈希只加速；相等必须比对完整有效正文、reasoning、角色与来源形态。
    const exact = new Map<string, Targeted[]>()
    for (const item of bucket) {
      const key = duplicateExactKey(item.entry)
      const list = exact.get(key)
      if (list === undefined) exact.set(key, [item])
      else list.push(item)
    }
    for (const group of exact.values()) if (group.length >= 2) groups.push(group)
  }
  for (const group of groups) {
    const members = [...group].sort((left, right) =>
      left.entry.order - right.entry.order || left.key.localeCompare(right.key))
    const first = members.at(0)
    if (first === undefined) continue
    push({
      id: `D03:${first.key}`,
      ruleId: 'D03',
      severity: 'notice',
      kind: 'duplicate',
      // 列**全部**身份，并且不预选保留项：去留由用户逐条决定（`docs/19` §5 D03）。
      sourceKeys: members.map(member => member.key),
      evidence: [
        { code: 'duplicateCount', value: members.length },
        { code: 'producer', value: first.entry.producer ?? '' },
        { code: 'sourceRole', value: first.entry.sourceRole },
        { code: 'sourceType', value: first.entry.type },
        { code: 'textCodepoints', value: codepointsOf(first.entry.text) },
        { code: 'contentFingerprint', value: diagnosticFingerprint(duplicateExactKey(first.entry)) },
      ],
      actions: PER_ENTRY_ACTIONS,
    })
  }
  if (producerUnknown.length > 0) {
    const keys = [...producerUnknown]
      .sort((left, right) => left.entry.order - right.entry.order || left.key.localeCompare(right.key))
      .map(item => item.key)
    push(unknownFinding('producer-unknown', [
      { code: 'producerUnknownCount', value: keys.length },
      { code: 'producerUnknown', value: true },
    ], keys))
  }

  // ── D04 工具结果占比：同口径 + 完整 + total > 0 才算 ────────────────────────
  const toolTokens = byId(input.measurements, MEASUREMENT_TOOL_TOKENS)
  const totalTokens = byId(input.measurements, MEASUREMENT_TOTAL_TOKENS)
  if (knownValue(toolTokens) === null) missingMeasurements.push(MEASUREMENT_TOOL_TOKENS)
  if (knownValue(totalTokens) === null) missingMeasurements.push(MEASUREMENT_TOTAL_TOKENS)
  const toolValue = knownValue(toolTokens)
  const totalValue = knownValue(totalTokens)
  if (toolValue !== null && totalValue !== null && toolTokens !== undefined && totalTokens !== undefined) {
    if (!sameBasis(toolTokens, totalTokens)) {
      push(unknownFinding('basis-mismatch:tool-share', [
        { code: 'measurementBasisMismatch', value: `${toolTokens.id}|${totalTokens.id}` },
      ]))
    } else if (toolTokens.estimated || totalTokens.estimated) {
      push(unknownFinding('measurement-estimated:tool-share', [
        { code: 'measurementEstimated', value: `${toolTokens.id}|${totalTokens.id}` },
      ]))
    } else if (totalValue <= 0) {
      push(unknownFinding('total-not-positive', [{ code: 'totalNotPositive', value: totalValue }]))
    } else if (input.coverage.complete) {
      const ratio = toolValue / totalValue
      if (ratio >= DIAGNOSTIC_TOOL_SHARE_RATIO) {
        push({
          id: 'D04:tool-share',
          ruleId: 'D04',
          severity: 'info',
          kind: 'tool-share',
          sourceKeys: [],
          evidence: [
            { code: 'toolResultTokens', value: toolValue },
            { code: 'totalTokens', value: totalValue },
            { code: 'ratio', value: ratio },
            { code: 'threshold', value: DIAGNOSTIC_TOOL_SHARE_RATIO },
          ],
          actions: REPORT_ONLY_ACTIONS,
        })
      }
    }
  }

  // ── D06 迁移阻断：既有严格拒绝条件如实上桌，不绕过、不静默丢弃、不自动修复 ──
  const blockers: DiagnosticBlocker[] = []
  const seenBlockers = new Set<string>()
  const pushBlocker = (code: string, sourceKeys: readonly string[], detail?: string): void => {
    const identity = `${code}|${sourceKeys.join(',')}`
    if (seenBlockers.has(identity)) return
    seenBlockers.add(identity)
    blockers.push({ code, sourceKeys: [...sourceKeys], ...detail === undefined ? {} : { detail } })
  }
  // 宿主扫描到的阻断先上桌（保留它们的 detail），再补条目级派生阻断。
  const alreadyBlocked = new Set<string>()
  for (const blocker of input.blockers) {
    const keys = blocker.sourceKeys.filter(key => typeof key === 'string' && key !== '')
    for (const key of keys) alreadyBlocked.add(key)
    pushBlocker(blocker.code, keys, blocker.detail)
  }
  for (const item of verified) {
    if (item.key === null) {
      const declared = typeof item.entry.key === 'string' ? item.entry.key : ''
      pushBlocker(item.defect ?? 'invalid-identity', declared === '' ? [] : [declared])
      continue
    }
    // 已删除的条目不在迁移副本里，不能拿它吓唬人（`docs/19` §4.1）。
    if (item.entry.deleted) continue
    // ⚠️ 宿主已经为这条身份报过阻断就不再派生一条同名证据之外的第二条：同一个附件
    //    以两个码显示两遍，会让人以为发现了两个问题。身份级去重（`docs/19` §4.2）。
    if (alreadyBlocked.has(item.key)) continue
    // 与宿主扫描用的码保持一致（`unsupported-media`），不要另造一个同义码。
    if (item.entry.hasRejectedMedia) pushBlocker('unsupported-media', [item.key])
    if (item.entry.unpairedTool) pushBlocker('unpaired-tool-result', [item.key])
  }
  for (const blocker of blockers) {
    push({
      id: `D06:${blocker.code}:${blocker.sourceKeys.join(',')}`,
      ruleId: 'D06',
      severity: 'high',
      kind: 'migration-blocker',
      sourceKeys: blocker.sourceKeys,
      evidence: [
        { code: 'blocker', value: blocker.code },
        ...blocker.detail === undefined ? [] : [{ code: 'detail', value: blocker.detail }],
      ],
      actions: REPORT_ONLY_ACTIONS,
    })
  }

  // ── D07 未知与覆盖：缺数据不是零，也不是健康 ────────────────────────────────
  if (missingMeasurements.length > 0) {
    push(unknownFinding('missing-measurements', [
      { code: 'missingMeasurements', value: [...new Set(missingMeasurements)].sort().join(',') },
    ]))
  }
  if (!coverage.complete) {
    if (coverage.unknownReasons.length === 0) {
      push(unknownFinding('coverage-incomplete', [{ code: 'coverageIncomplete', value: true }]))
    }
    for (const reason of [...new Set(coverage.unknownReasons)].sort()) {
      push(unknownFinding(`unknown-reason:${reason}`, [{ code: 'unknownReason', value: reason }]))
    }
    if (!coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.migrationFeasibilityUnknown)) {
      push(unknownFinding('migration-feasibility-unknown', [{ code: 'migrationFeasibilityUnknown', value: true }]))
    }
  }

  return {
    findings: finalizeFindings(drafts, orderByKey, readOnly),
    blockers,
    coverage,
    incomplete,
    readOnly,
  }
}

/**
 * 稳定排序：high→notice→info，再规则 ID，再 surface 顺序，最后 id（完全确定）。
 * `readOnly` 时**撤掉所有 `trim`**：只读报告不得提供一个随后必被拒绝的动作。
 */
function finalizeFindings(drafts: readonly FindingDraft[], orderByKey: Map<string, number>, readOnly: boolean): DiagnosticFinding[] {
  const orderCache = new Map<FindingDraft, number>()
  for (const draft of drafts) {
    let minimum: number | null = null
    for (const key of draft.sourceKeys) {
      const order = orderByKey.get(key)
      if (order !== undefined && (minimum === null || order < minimum)) minimum = order
    }
    orderCache.set(draft, minimum ?? -1)
  }
  return [...drafts]
    .sort((left, right) =>
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]
      || left.ruleId.localeCompare(right.ruleId)
      || (orderCache.get(left) ?? -1) - (orderCache.get(right) ?? -1)
      || left.id.localeCompare(right.id))
    .map(draft => ({
      id: draft.id,
      ruleId: draft.ruleId,
      severity: draft.severity,
      kind: draft.kind,
      sourceKeys: [...draft.sourceKeys],
      evidence: draft.evidence.map(item => ({ ...item })),
      actions: readOnly ? draft.actions.filter(action => action !== 'trim') : [...draft.actions],
      i18nKey: `diag.kind.${draft.kind}`,
    }))
}

/**
 * 纯诊断：`DiagnosticInput` → `DiagnosticReport`。
 *
 * @param input - 同一份稳定捕获 + 草稿读取的纯数据视图。**不被修改**。
 */
export function diagnose(input: DiagnosticInput): DiagnosticReport {
  const diagnosis = diagnoseRules(input)
  const severity = { high: 0, notice: 0, info: 0 }
  for (const finding of diagnosis.findings) severity[finding.severity] += 1
  return {
    schemaVersion: REDLINE_DIAGNOSTIC_SCHEMA_VERSION,
    rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
    sessionId: input.sessionId,
    capturedThroughSeq: input.capturedThroughSeq,
    surfaceFingerprint: input.surfaceFingerprint,
    draftRevision: input.draftRevision,
    reportRevision: diagnosticReportRevisionOf({
      sessionId: input.sessionId,
      capturedThroughSeq: input.capturedThroughSeq,
      surfaceFingerprint: input.surfaceFingerprint,
      draftRevision: input.draftRevision,
      rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
      measurements: input.measurements,
      evidence: diagnosticEvidenceOf(input),
    }),
    coverage: diagnosis.coverage,
    measurements: input.measurements.map(item => ({ ...item })),
    findings: diagnosis.findings,
    migrationBlockers: diagnosis.blockers,
    incomplete: diagnosis.incomplete,
    readOnly: diagnosis.readOnly,
    live: input.live,
    ...(input.turnKnown === undefined ? {} : { turnKnown: input.turnKnown }),
    turnOpen: input.turnOpen,
    counts: {
      entries: input.entries.length,
      findings: diagnosis.findings.length,
      high: severity.high,
      notice: severity.notice,
      info: severity.info,
      blockers: diagnosis.blockers.length,
    },
  }
}

/**
 * 参与 `reportRevision` 的证据身份（`docs/19` §4.2：含 producer 与媒体身份）。
 * 不含正文（正文身份由 `surfaceFingerprint` + `draftRevision` 负责）。
 */
function diagnosticEvidenceOf(input: DiagnosticInput): string[] {
  const evidence: string[] = []
  for (const entry of input.entries) {
    evidence.push([
      `entry:${entry.key}`,
      `producer=${entry.producer ?? 'unknown'}`,
      `images=${String(entry.imageBlocks)}`,
      `deleted=${String(entry.deleted)}`,
      `edited=${String(entry.edited)}`,
      `migratable=${String(entry.migratable)}`,
      `media=${String(entry.hasRejectedMedia)}`,
      `unpaired=${String(entry.unpairedTool)}`,
    ].join('|'))
  }
  for (const blocker of input.blockers) {
    evidence.push(`blocker:${blocker.code}:${blocker.sourceKeys.join(',')}`)
  }
  for (const reason of input.coverage.unknownReasons) evidence.push(`unknown:${reason}`)
  return evidence
}

/** 出口类型再导出，便于本仓另一半（Host/Client）只依赖诊断器也可以拿到形状。 */
export type { DiagnosticEntry, DiagnosticFinding, DiagnosticInput, DiagnosticReport }

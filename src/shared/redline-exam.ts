/**
 * 发车前体检（Pre-flight Exam）的**唯一一份判据**。
 *
 * 为什么这份文件在 `shared/`：体检结论有两个读者 —— 宿主在出卡预检
 * （`guard.preflight`）与发车入口（`guard.prepare`）里算它，运行期还要拿同一份
 * 判据复核；卡片正文、CLI 与测试在读同一份词表。判据一旦复制成两份，出卡时说绿、
 * 运行期说红就只是时间问题（`docs/26` R4 的根因）。
 *
 * 本文件是**纯函数 + 常量**：不读盘、不起进程、不碰时钟。需要 IO 的三项（写域
 * 可写、依赖可解析、探针真跑）在 `host/preflight-exam` 里，用本文件导出的同一批
 * 规则与词表下判断，绝不另写一套。
 *
 * 指纹：`examFingerprint()` 把**版本号 + 8 项标题 + 全部词表/阈值**序列化后取内容
 * 哈希。出卡时算一次写进卡里，运行期再算一次；两个值不同就说明判据换过版本，
 * 旧卡必须重新体检 —— 这正是「运行期判据与出卡预检同一套」的机器表达。
 */
import { carrierContentFingerprint } from './redline-carrier'

/** 判据定义的版本。唯一常量：运行时与出卡读到的是同一个值，不另立一份。 */
export const REDLINE_EXAM_VERSION = '1'

/** 8 项的稳定 id：卡、报告、测试与文档都按它指认，改标题不改 id。 */
export const REDLINE_EXAM_ITEMS = [
  { id: 'goal.readable', title: '目标外人能听懂，且有「完成的样子」' },
  { id: 'acceptance.machine', title: '每条验收都能被机器判定' },
  { id: 'scope.writable', title: '产出物在允许改且可写的路径' },
  { id: 'deps.available', title: '依赖（命令/接口/凭据）现在就有' },
  { id: 'human.steps', title: '卡里不含只能人或 CI 做的事' },
  { id: 'probes.ran', title: '每条自动检查出卡时真跑一次' },
  { id: 'cost.estimate', title: '成本量级写进卡' },
  { id: 'criteria.same-source', title: '运行期判据与出卡预检同一套' },
] as const

export type ExamItemId = (typeof REDLINE_EXAM_ITEMS)[number]['id']

/** 四个灯：gray = 未配置/未启用，**不是**通过（与发车预检的语义一致）。 */
export type ExamLevel = 'green' | 'yellow' | 'red' | 'gray'

/**
 * 四个灯的中文名：报告落盘（`preflight.md`）与自检 CLI 打印读的是**这一份**。
 *
 * 为什么放在 shared：两处都要「红/黄/绿/灰」这一套字，各写一份迟早出现一份说「红」、
 * 另一份说「红灯」；判据本身已经在 shared，显示名跟着它走。
 */
export const EXAM_LEVEL_LABEL: Readonly<Record<ExamLevel, string>> = Object.freeze({
  green: '绿',
  yellow: '黄',
  red: '红',
  gray: '灰',
})

/**
 * 一条结论的机器可读证据。
 *
 * 为什么是固定字段而不是任意 JSON：机器读证据是为了**再判断一次**（哪条命令、哪个
 * 退出码、哪个路径），自由形状的 evidence 等于把解析工作推给下一个读者。
 */
export interface ExamEvidence {
  readonly path?: string
  readonly paths?: readonly string[]
  readonly command?: string
  readonly exitCode?: number | null
  /** 命中的原文片段（第 5 项的人工动作、第 2 项的不可判描述）。 */
  readonly match?: string
  /** 探针输出的前 200 字符（第 6 项真跑）。 */
  readonly output?: string
  /** 说明为什么是灰的（第 6 项未真跑）。 */
  readonly skipped?: string
}

export interface ExamItem {
  readonly id: ExamItemId
  readonly level: ExamLevel
  readonly title: string
  readonly detail: string
  /** 一句话怎么改；红灯必须带。 */
  readonly fix?: string
  readonly evidence?: ExamEvidence
}

export interface ExamReport {
  /** 判据版本（{@link REDLINE_EXAM_VERSION}）。 */
  readonly version: string
  /** 判据内容的哈希（{@link examFingerprint}）。 */
  readonly fingerprint: string
  /** 8 项无红。黄/灰不阻塞发车（用户原话：只提醒，不设上限）。 */
  readonly ok: boolean
  readonly items: readonly ExamItem[]
}

/** 报告落到运行目录时的两个文件名（`docs/30` 与测试共用这一份）。 */
export const EXAM_REPORT_JSON = 'preflight.json'
export const EXAM_REPORT_MD = 'preflight.md'
export const EXAM_REPORT_FILES = [EXAM_REPORT_JSON, EXAM_REPORT_MD] as const

/** 第 6 项真跑的单条超时与整轮上限（判据定义的一部分，进指纹）。 */
export const EXAM_PROBE_TIMEOUT_MS = 20_000
export const EXAM_PROBE_TOTAL_MS = 60_000

/** 第 1 项：少于这个字数就不像一句能让外人听懂的目标。 */
export const EXAM_MIN_GOAL_CHARS = 8

/* ------------------------------------------------------------------------- *
 * 第 1 项 · 目标有「完成的样子」
 * ------------------------------------------------------------------------- */

/** 目标里有一个可指认的对象（反引号代码、拉丁标识符、路径或数字）。 */
const CONCRETE_OBJECT = /`[^`]+`|[A-Za-z][A-Za-z0-9_.-]{2,}|\d/

/**
 * 目标能不能被外人读懂、有没有「完成的样子」。
 *
 * 谁也没法用机器判断「外人听得懂」，所以这里只判**可指认的机器代理**：目标为空、
 * 短到不成句、完全没有任何验收（=没有完成的样子）、短目标里没有任何可指认对象。
 * 返回空数组 = 绿；返回的每句话都点名缺什么，不写「目标不清晰」这种空话。
 */
export function goalProblemsOf(goal: string, acceptance: string): string[] {
  const text = goal.trim()
  const problems: string[] = []
  if (text === '') {
    problems.push('目标为空：外人看不出要做什么，也看不出做到什么算完成')
    return problems
  }
  if (text.length < EXAM_MIN_GOAL_CHARS) {
    problems.push(`目标只有 ${String(text.length)} 个字（「${text}」）：外人看不出要做什么`)
  }
  if (acceptance.trim() === '') {
    problems.push('没有任何验收：目标没有「完成的样子」，运行期无法判定做完没有')
  }
  if (text.length < 16 && !CONCRETE_OBJECT.test(text)) {
    problems.push(`目标里没有可指认的对象（文件、命令、标识符或数字）：「${text}」`)
  }
  return problems
}

/* ------------------------------------------------------------------------- *
 * 第 2 项 · 每条验收都能被机器判定
 * ------------------------------------------------------------------------- */

/**
 * 只有人才判得了的描述。
 *
 * 这是一份**确定性词表**，不调模型：同一个词今天判红，明天还判红。收词的标准是
 * 「这个词单独出现时，任何人都能各说各话」；带阈值/命令/路径的句子由锚点判定，
 * 不靠形容词。
 */
const VAGUE_ACCEPTANCE_TERMS: readonly string[] = [
  '体验流畅', '流畅', '顺畅', '丝滑', '好用', '易用', '美观', '优雅', '友好',
  '满意', '合理', '恰当', '感觉', '体验好', '简洁', '高效', '稳定可靠', '优秀', '良好',
]

/**
 * 机器能复核的锚点：反引号代码、路径、已知命令、退出码、带单位的数字、文件名。
 *
 * 为什么带单位的数字也算：`375/430 无横向溢出` 是能复核的（两个断点、一个结论），
 * 而 `界面不溢出` 不能。
 *
 * 数字 + 单位必须按「ASCII 单位 / 中文单位 / 百分号」拆成三支，不能合成一支再统一加 `\\b`：`\\b` 是 ASCII 词边界，
 * `秒/分钟/个/条/次/字` 与 `%` 都不是 `[A-Za-z0-9_]`，其后再无词字符时 `\\b` 不成立，
 * 旧写法把这几支写成了死代码（`5 秒` / `2 条` / `1%` 全判红）。ASCII 单位仍保留
 * `\\b`（否则 `5pxx` 会把 `px` 截出来），中文单位与 `%` 不带。中文数字（`十分钟`）
 * 与阿拉伯数字是同一条可复核的量，单独一支。
 */
const MACHINE_ANCHOR = new RegExp([
  '`[^`]+`',
  '\\b[\\w.-]+\\/[\\w./@-]+',
  '\\b(?:pnpm|npm|npx|node|tsc|vitest|jest|pytest|cargo|make|bash|sh|git)\\b',
  '退出码|退出状态|exit code',
  // ASCII 单位：保留词边界；`ms` 排在 `s` 前（双字单位先试）。
  '\\b\\d+(?:\\.\\d+)?\\s*(?:ms|s|px|MB|KB|tokens?)\\b',
  // 中文单位：末尾没有词字符，不能加 `\\b`（加了就是死代码）。
  '\\d+(?:\\.\\d+)?\\s*(?:秒|分钟|个|条|次|字)',
  // 百分号同理：`1%` 里的 `%` 后面没有 ASCII 词边界。
  '\\d+(?:\\.\\d+)?\\s*%',
  // 中文数字 + 时间单位：`十分钟` 与 `10 分钟` 是同一条量。只收时间单位——
  // `一个` / `两个` 里的「个」是量词，若把它算成锚点，「做一个页面」也会变绿。
  '[一二两三四五六七八九十百千万]+\\s*(?:秒|分钟)',
  '\\b[\\w-]+\\.(?:ts|tsx|js|mjs|cjs|json|md|css|html|yml|yaml|sh|py|log|txt)\\b',
].join('|'))

/** 一条验收从句的问题：不可判（主观词）或没有可复核锚点。 */
export interface AcceptanceProblem {
  readonly kind: 'vague' | 'unanchored'
  readonly clause: string
  /** 命中的主观词；`unanchored` 时缺省。 */
  readonly match?: string
}

const CLAUSE_SPLIT = /[，,。；;、\n！!？?]/

/** 一句验收里的主观词（命中一个就够红）。 */
export function vagueTermOf(clause: string): string | null {
  for (const term of VAGUE_ACCEPTANCE_TERMS) {
    if (clause.includes(term)) return term
  }
  return null
}

/**
 * 验收文本能不能被机器判。
 *
 * 按「；」先分条（一条验收一项），再按标点分句：每个从句要么带主观词（红），要么至少
 * 有一个可复核锚点。两处都没有 = 「验收不可机器判」，这正是用户要求出卡时就改掉的。
 */
export function acceptanceProblemsOf(texts: readonly string[]): AcceptanceProblem[] {
  const out: AcceptanceProblem[] = []
  const seen = new Set<string>()
  for (const text of texts) {
    for (const item of text.split(/[;；\n]/)) {
      for (const raw of item.split(CLAUSE_SPLIT)) {
        const clause = raw.trim()
        if (clause === '' || seen.has(clause)) continue
        const vague = vagueTermOf(clause)
        if (vague !== null) {
          seen.add(clause)
          out.push({ kind: 'vague', clause, match: vague })
          continue
        }
        if (!MACHINE_ANCHOR.test(clause)) {
          seen.add(clause)
          out.push({ kind: 'unanchored', clause })
        }
      }
    }
  }
  return out
}

/* ------------------------------------------------------------------------- *
 * 第 5 项 · 只能人或 CI 做的事
 * ------------------------------------------------------------------------- */

interface HumanActionTerm {
  readonly id: string
  readonly label: string
  readonly pattern: RegExp
}

/**
 * 确定性的人工动作词表。
 *
 * 只收「这张卡自己无论跑多少轮都做不完、必须有人或 CI 出手」的动作。`发布说明` /
 * `发布记录` 这类**文档名词**不是动作，用否定前瞻排除（否则一张写发布日志的卡会被
 * 误判成要发版）。
 */
const HUMAN_ACTION_TERMS: readonly HumanActionTerm[] = [
  { id: 'publish', label: '发布', pattern: /发布(?!说明|记录|日志|文档)/ },
  { id: 'deploy', label: '部署', pattern: /部署/ },
  { id: 'go-live', label: '上线', pattern: /上线(?!检查)/ },
  { id: 'approval', label: '审批', pattern: /审批/ },
  { id: 'click', label: '点按钮/点确认', pattern: /点(?:击)?(?:按钮|确认|同意)/ },
  { id: 'pull-request', label: '提 PR/MR', pattern: /(?:提|提交|开|发起)\s*(?:PR|MR|pull request|merge request)/i },
  { id: 'merge-main', label: '合并到 main', pattern: /合并(?:到|进|入|至)?\s*(?:main|master)\b/i },
  { id: 'tag', label: '打 tag', pattern: /打\s*(?:tag|标签)/i },
  { id: 'manual', label: '人工操作', pattern: /人工(?:确认|审批|操作|介入|执行)/ },
  { id: 'deploy-en', label: 'deploy to production', pattern: /\b(?:deploy|release)\s+(?:to|into)\s+(?:prod(?:uction)?|staging)\b/i },
]

/**
 * 否定句的判定窗口。
 *
 * 规则（写进测试，别靠感觉）：命中词前 **6 个字**里出现否定词，且否定词与命中词之间
 * 没有另一个分句 = 豁免。为什么是 6：`禁止在周五发布` 的否定词离命中词 3 个字，
 * `不打算在本轮发布` 是 4 个字；再放宽就会把「不熟悉发布流程」里的「发布」也吞掉。
 * 分句先切再判，所以「不发布，但部署到生产」里的「部署」仍然红（否定不管下一句）。
 */
const NEGATION_NEAR = /(?:不|没|无|非|禁止|不得|不要|无需|不用|勿|严禁|避免|不做|不含|免于|不必)[^，,。；;、\n]{0,4}$/

/** 一次人工动作命中：命中词、原句与命中位置。 */
export interface HumanActionHit {
  readonly term: string
  readonly clause: string
  readonly match: string
  readonly index: number
}

function globalOf(pattern: RegExp): RegExp {
  return pattern.global ? pattern : new RegExp(pattern.source, pattern.flags + 'g')
}

/**
 * 扫描一段卡文本里「只能人或 CI 做」的动作。
 *
 * 豁免只认**同一分句内的前置否定**（`不发布` / `禁止部署` / `无需审批`）：否定词出现在
 * 命中词之后、或出现在另一个分句时都不豁免 —— 「发布但不部署」仍然是人工发版。
 */
export function humanActionHitsOf(text: string): HumanActionHit[] {
  const hits: HumanActionHit[] = []
  for (const raw of text.split(CLAUSE_SPLIT)) {
    const clause = raw.trim()
    if (clause === '') continue
    for (const term of HUMAN_ACTION_TERMS) {
      const pattern = globalOf(term.pattern)
      for (const match of clause.matchAll(pattern)) {
        const index = match.index
        const before = clause.slice(0, index)
        if (NEGATION_NEAR.test(before)) continue
        hits.push({ term: term.label, clause, match: match[0], index })
      }
    }
  }
  return hits
}

/* ------------------------------------------------------------------------- *
 * 第 7 项 · 成本量级
 * ------------------------------------------------------------------------- */

/**
 * 预估花费缺失时的说法。只有「缺失」是红：人判断值不值的前提。
 *
 * 红 ≠ 设上限：值本身不参与预算、不封顶，只是缺了就不发车（`docs/30` 第 7 项）。
 */
export function costEstimateProblemsOf(costEstimate: string | undefined): string[] {
  return costEstimate !== undefined && costEstimate.trim() !== ''
    ? []
    : ['卡里没有预估花费（例如「约 20 万 tokens / 半天」）：人无法在发车前判断值不值']
}

/* ------------------------------------------------------------------------- *
 * 指纹与报告
 * ------------------------------------------------------------------------- */

function examSeed(): string {
  return JSON.stringify({
    version: REDLINE_EXAM_VERSION,
    items: REDLINE_EXAM_ITEMS.map(item => [item.id, item.title]),
    humanActions: HUMAN_ACTION_TERMS.map(term => [term.id, term.label, term.pattern.source, term.pattern.flags]),
    negation: NEGATION_NEAR.source,
    vague: VAGUE_ACCEPTANCE_TERMS,
    machineAnchor: MACHINE_ANCHOR.source,
    concreteObject: CONCRETE_OBJECT.source,
    minGoalChars: EXAM_MIN_GOAL_CHARS,
    probeTimeoutMs: EXAM_PROBE_TIMEOUT_MS,
    probeTotalMs: EXAM_PROBE_TOTAL_MS,
    reportFiles: EXAM_REPORT_FILES,
  })
}

let cachedFingerprint: string | null = null

/**
 * 判据内容指纹。缓存的只是「同一进程里同一份常量」的哈希，不是判据的副本：常量改一个
 * 字节，下一次 import 出来的就是新哈希（进程内常量不会变）。
 */
export function examFingerprint(): string {
  cachedFingerprint ??= carrierContentFingerprint(examSeed())
  return cachedFingerprint
}

const EXAM_LEVELS: readonly ExamLevel[] = ['green', 'yellow', 'red', 'gray']

function examLevelOf(raw: unknown): ExamLevel | null {
  return typeof raw === 'string' && (EXAM_LEVELS as readonly string[]).includes(raw) ? raw as ExamLevel : null
}

function examEvidenceOf(raw: unknown): ExamEvidence | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const evidence: ExamEvidence = {
    ...(typeof bag.path === 'string' ? { path: bag.path } : {}),
    ...(Array.isArray(bag.paths) && bag.paths.every(entry => typeof entry === 'string')
      ? { paths: bag.paths }
      : {}),
    ...(typeof bag.command === 'string' ? { command: bag.command } : {}),
    ...(typeof bag.exitCode === 'number' && Number.isFinite(bag.exitCode) ? { exitCode: bag.exitCode } : {}),
    ...(bag.exitCode === null ? { exitCode: null } : {}),
    ...(typeof bag.match === 'string' ? { match: bag.match } : {}),
    ...(typeof bag.output === 'string' ? { output: bag.output } : {}),
    ...(typeof bag.skipped === 'string' ? { skipped: bag.skipped } : {}),
  }
  return Object.keys(evidence).length === 0 ? undefined : evidence
}

/**
 * 严格读回一份体检报告（来自卡、来自旧报告、来自 RPC）。
 *
 * 必须是**完整的 8 项**：少一项就意味着有一项从没被判过，不能当成绿。任何结构不对
 * 都返回 null（调用方据此拒绝发车），绝不补齐、绝不猜等级。
 */
export function examReportOf(raw: unknown): ExamReport | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as Record<string, unknown>
  if (typeof bag.version !== 'string' || bag.version.trim() === '') return null
  if (typeof bag.fingerprint !== 'string' || bag.fingerprint.trim() === '') return null
  if (typeof bag.ok !== 'boolean') return null
  if (!Array.isArray(bag.items)) return null
  const known = new Map(REDLINE_EXAM_ITEMS.map(item => [item.id as string, item.title]))
  const items: ExamItem[] = []
  const seen = new Set<string>()
  for (const entry of bag.items) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
    const item = entry as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id : ''
    const title = known.get(id)
    if (title === undefined || seen.has(id)) return null
    const level = examLevelOf(item.level)
    if (level === null) return null
    if (typeof item.detail !== 'string') return null
    if (item.fix !== undefined && typeof item.fix !== 'string') return null
    const evidence = examEvidenceOf(item.evidence)
    const shaped: ExamItem = {
      id: id as ExamItemId,
      level,
      title,
      detail: item.detail,
      ...(typeof item.fix === 'string' && item.fix.trim() !== '' ? { fix: item.fix } : {}),
      ...(evidence === undefined ? {} : { evidence }),
    }
    seen.add(id)
    items.push(shaped)
  }
  if (seen.size !== REDLINE_EXAM_ITEMS.length) return null
  return { version: bag.version, fingerprint: bag.fingerprint, ok: bag.ok, items }
}

/** 8 项里有几项红。 */
export function examRedCount(report: ExamReport): number {
  return report.items.filter(item => item.level === 'red').length
}

export interface ExamGate {
  readonly code: 'fingerprint' | 'red'
  readonly message: string
}

function shortFingerprint(value: string): string {
  return value.slice(0, 8)
}

/**
 * 双绿门：指纹一致 + 8 项无红。`null` = 放行。
 *
 * 文案必须同时给出**两个版本号**：只说「不一致」的话，人不知道该重新体检还是该查
 * 是哪次发版换了判据；带上 `版本:指纹前缀` 两边就能对照。
 */
export function examGateOf(report: ExamReport, expected: string = examFingerprint()): ExamGate | null {
  if (report.version !== REDLINE_EXAM_VERSION || report.fingerprint !== expected) {
    return {
      code: 'fingerprint',
      message: '体检规则版本不一致（体检 ' + report.version + ':' + shortFingerprint(report.fingerprint)
        + ' / 运行 ' + REDLINE_EXAM_VERSION + ':' + shortFingerprint(expected) + '），请重新体检',
    }
  }
  const red = report.items.filter(item => item.level === 'red')
  if (red.length > 0) {
    return {
      code: 'red',
      message: '体检有 ' + String(red.length) + ' 项红灯（' + red.map(item => item.title).join('、')
        + '），先按体检建议改好卡再发车',
    }
  }
  return null
}

/** 由 8 条判定构造一份报告；`ok` 只由红灯决定，黄/灰不阻塞。 */
export function examReportOfItems(items: readonly ExamItem[]): ExamReport {
  const red = items.some(item => item.level === 'red')
  return {
    version: REDLINE_EXAM_VERSION,
    fingerprint: examFingerprint(),
    ok: !red,
    items,
  }
}

/** 按 id 取一项（报告总是完整 8 项，所以一定找得到）。 */
export function examItemOf(report: ExamReport, id: ExamItemId): ExamItem {
  const item = report.items.find(entry => entry.id === id)
  if (item === undefined) throw new Error('exam report is missing ' + id)
  return item
}

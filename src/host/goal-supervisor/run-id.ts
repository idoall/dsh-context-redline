/**
 * Run-id and ref-segment sanitizing.
 *
 * Git refs reject `: ? * [ ~ ^ \` and friends, and macOS also rejects some
 * characters in tag names. A goal's first line is free text, so every segment
 * that becomes a ref (the run id and the task id in `guard/<run>/<task>`) is
 * normalized here instead of at the call site.
 */

import { createHash, randomBytes } from 'node:crypto'

const MAX_TOPIC = 40
/**
 * 运行 id 的总长上限。
 *
 * 它不是审美：`<runId>` 同时是台账目录名、`guard/<runId>` 分支名、工作树目录名和
 * checkpoint tag 的一段，路径长度预算要在所有平台（含 260 字符的 Windows）里留余地。
 */
export const MAX_RUN_ID = 50
/**
 * 随机尾部的长度与字母表。
 *
 * 纯小写 base36：不靠大小写区分（大小写不敏感的卷上 `A1b2` 与 `a1b2` 是同一个目录，
 * 用大小写当熵就是在制造碰撞），也永远不会出现路径/分支名里的非法字符。
 */
const RUN_SUFFIX_LENGTH = 4
const RUN_SUFFIX = /^[a-z0-9]{4}$/
const RUN_SUFFIX_DRAWS = 8
/** `YYYYMMDD` 的宽度；与 {@link dateStamp} 是同一条事实，写成常量避免两处各算一遍。 */
const DATE_STAMP_WIDTH = 8
/**
 * 主题能占的宽度：`YYYYMMDD-` 与 `-<4 位>` 固定吃掉 9 + 5 = 14 位。
 *
 * `docs/26` §十九 G2：50 - 9 - 5 = 36。
 */
const MAX_RUN_TOPIC = MAX_RUN_ID - DATE_STAMP_WIDTH - 1 - 1 - RUN_SUFFIX_LENGTH
const ALLOWED = /[\p{L}\p{N}_-]/u
const ASCII_ALLOWED = /[A-Za-z0-9_-]/

/**
 * Windows 保留设备名。
 *
 * 一个叫 `CON` 的目录在 Windows 上打不开、也删不掉，落进运行台账就是一块永久垃圾；
 * 只有**整名**匹配才是保留名（`20261210-con-fix` 完全合法）。
 */
const WINDOWS_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/**
 * The run ids the channel and storage layer accept when reading existing runs.
 *
 * Legacy runs on disk may still contain CJK or accented Latin characters, so
 * reading/querying/merging keeps accepting Unicode letters. New runs minted by
 * `buildRunId` always satisfy the stricter {@link ASCII_RUN_ID} below.
 */
export const SAFE_RUN_ID = /^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,49}$/u

/**
 * Strict ASCII run id for newly created runs, worktree directories and git
 * branch names (`guard/<runId>`). Avoiding non-ASCII paths prevents percent-
 * encoding bugs in `new URL(..., import.meta.url).pathname` and cross-platform
 * tooling.
 */
export const ASCII_RUN_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,49}$/

/** Common Chinese engineering/product terms mapped to short English slugs (longest match first). */
const ZH_SLUG_DICT: readonly (readonly [string, string])[] = [
  ['全站接入', 'site-integration'],
  ['上下文', 'context'],
  ['工作树', 'worktree'],
  ['浏览器', 'browser'],
  ['响应式', 'responsive'],
  ['里程碑', 'milestone'],
  ['督导卡', 'supervisor-card'],
  ['任务卡', 'task-card'],
  ['合并确认', 'merge-confirm'],
  ['手机端', 'mobile'],
  ['移动端', 'mobile'],
  ['目标', 'goal'],
  ['漂移', 'drift'],
  ['修复', 'fix'],
  ['重构', 'refactor'],
  ['品牌', 'brand'],
  ['接入', 'integrate'],
  ['迁移', 'migrate'],
  ['升级', 'upgrade'],
  ['优化', 'optimize'],
  ['测试', 'test'],
  ['回归', 'regression'],
  ['督导', 'supervisor'],
  ['合并', 'merge'],
  ['文档', 'docs'],
  ['模块', 'module'],
  ['路由', 'route'],
  ['样式', 'style'],
  ['权限', 'auth'],
  ['清理', 'cleanup'],
  ['验证', 'verify'],
  ['部署', 'deploy'],
  ['配置', 'config'],
  ['页面', 'page'],
  ['接口', 'api'],
  ['卡片', 'card'],
  ['滑动', 'scroll'],
  ['滚动', 'scroll'],
  ['图标', 'icon'],
  ['文案', 'copy'],
  ['性能', 'perf'],
  ['安全', 'security'],
  ['诊断', 'diagnostics'],
  ['探针', 'probe'],
  ['评估', 'eval'],
  ['视觉', 'visual'],
  ['截断', 'truncate'],
  ['命名', 'naming'],
  ['分支', 'branch'],
  ['目录', 'dir'],
  ['编码', 'encoding'],
  ['完成', 'complete'],
  ['新增', 'add'],
  ['支持', 'support'],
  ['实现', 'implement'],
  ['拆分', 'split'],
  ['收口', 'finalize'],
  ['锚点', 'anchor'],
  ['会话', 'session'],
  ['基线', 'baseline'],
  ['全站', 'site'],
]

function normalize(value: string): string {
  return value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/gu, ' ')
}

/** One safe ref segment: letters, digits, `_` and `-`; never empty. */
export function sanitizeRefSegment(value: string, max = MAX_TOPIC): string {
  let cleaned = ''
  for (const char of normalize(value)) {
    if (ALLOWED.test(char)) cleaned += char
    else cleaned += '-'
  }
  cleaned = cleaned.replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  if (cleaned === '') cleaned = 'run'
  const points = Array.from(cleaned)
  if (points.length > max) cleaned = points.slice(0, max).join('').replace(/[-.]+$/g, '')
  return cleaned === '' ? 'run' : cleaned
}

/**
 * Turn a free-text goal topic into a pure ASCII slug (`[a-z0-9_-]`), translating
 * common Chinese terms and folding Latin diacritics (`café` → `cafe`). When no
 * translatable or ASCII tokens exist, falls back to a deterministic `run-<hash>`
 * so distinct non-ASCII goals still get distinct, ASCII-safe directory and
 * branch names.
 */
export function asciiTopicSlug(value: string, max = MAX_TOPIC): string {
  const folded = normalize(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
  const tokens: string[] = []
  let i = 0
  while (i < folded.length) {
    const ch = folded[i] ?? ''
    if (ASCII_ALLOWED.test(ch)) {
      let end = i + 1
      while (end < folded.length && ASCII_ALLOWED.test(folded[end] ?? '')) end += 1
      const raw = folded.slice(i, end).toLowerCase().replace(/-+/g, '-').replace(/^-+|-+$/g, '')
      if (raw !== '') tokens.push(raw)
      i = end
      continue
    }
    let matched = false
    for (const [zh, en] of ZH_SLUG_DICT) {
      if (folded.startsWith(zh, i)) {
        tokens.push(en)
        i += zh.length
        matched = true
        break
      }
    }
    if (!matched) i += 1
  }
  const deduped: string[] = []
  for (const token of tokens) {
    for (const part of token.split('-')) {
      if (part === '') continue
      if (deduped.at(-1) !== part && !deduped.includes(part)) deduped.push(part)
    }
  }
  let slug = deduped.join('-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  if (slug === '') {
    const trimmed = normalize(value).trim()
    if (trimmed === '' || /^[-.\s]+$/.test(trimmed)) return 'run'
    const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 6)
    slug = `run-${digest}`
  }
  if (slug.length > max) {
    slug = slug.slice(0, max).replace(/[-.]+$/g, '')
  }
  return slug === '' ? 'run' : slug
}

function dateStamp(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

/**
 * 生产随机源：4 位小写 base36（36^4 ≈ 168 万种），每次铸造都是新的一段熵。
 *
 * 为什么不用计数器/时间戳当唯一后缀：两次「同一天、同主题」的运行必须能同时存在，
 * 而计数器需要一个跨进程的协调者（这里没有）；`randomBytes` 是每个进程都有的熵源。
 * 取模带来的偏差对「避免碰撞」这个用途毫无影响。
 */
export function defaultRunSuffix(): string {
  const room = 36 ** RUN_SUFFIX_LENGTH
  const value = randomBytes(4).readUInt32BE(0) % room
  return value.toString(36).padStart(RUN_SUFFIX_LENGTH, '0')
}

/** 查重前的归一：大小写不敏感的卷上 `A1B2` 与 `a1b2` 是同一个目录。 */
function foldedTaken(taken: ReadonlySet<string>): Set<string> {
  const folded = new Set<string>()
  for (const id of taken) {
    const key = id.trim().toLowerCase()
    if (key !== '') folded.add(key)
  }
  return folded
}

/** 随机源给出的值能否直接当尾部用；不能就换一次，绝不把垃圾写进路径。 */
function usableSuffix(raw: string): string | null {
  const candidate = raw.trim().toLowerCase()
  return RUN_SUFFIX.test(candidate) ? candidate : null
}

/**
 * `<YYYYMMDD>-<ascii-topic>-<4 位小写 base36>`（`docs/26` §十九 G1–G5）。
 *
 * 三条规则值得写在这里，因为它们是过去真实踩过的坑：
 *
 *   1. **字母表只有 `[a-z0-9-]`**。历史上的运行 id 可以是中文（老台账必须继续可读），
 *      但新铸的 id 要同时当目录名、分支名和 tag 段，非 ASCII 只会在
 *      `new URL(…).pathname` 与跨平台工具里变成百分号编码问题。
 *   2. **查重前全部小写归一**。在忽略大小写的卷上，大写拼写的老目录就是同一个目录；
 *      不做归一就会「查重通过、建目录失败」或者更糟 —— 悄悄复用别人的运行现场。
 *   3. **随机撞了不返回一个已被占用的名字**。先重抽（`RUN_SUFFIX_DRAWS` 次），仍然撞
 *      才降级成时间戳尾部；降级路径也要查重，绝不能返回 `taken` 里的 id。
 *
 * `randomSuffix` 是给测试用的确定性入口（生产用 {@link defaultRunSuffix}），
 * 与 `merge.ts` 的 `gitRun` 是同一个约定。
 */
export function buildRunId(
  date: Date,
  topic: string,
  taken: ReadonlySet<string> = new Set(),
  randomSuffix: () => string = defaultRunSuffix,
): string {
  const stamp = dateStamp(date)
  const slug = asciiTopicSlug(topic, MAX_RUN_TOPIC)
  const used = foldedTaken(taken)
  const candidateOf = (tail: string): string => `${stamp}-${slug}-${tail}`
  const free = (tail: string): boolean => !used.has(candidateOf(tail).toLowerCase())
  for (let draw = 0; draw < RUN_SUFFIX_DRAWS; draw += 1) {
    const tail = usableSuffix(randomSuffix())
    if (tail === null) continue
    if (free(tail)) return candidateOf(tail)
  }
  // 降级：时间戳（含步进）当尾部。仍要查重 —— 一个「降级就返回已占用 id」的实现
  // 比不降级更危险，因为它看起来像成功了。
  for (let step = 0; step < 1000; step += 1) {
    const tail = ((Date.now() + step) >>> 0)
      .toString(36)
      .padStart(RUN_SUFFIX_LENGTH, '0')
      .slice(-RUN_SUFFIX_LENGTH)
    if (free(tail)) return candidateOf(tail)
  }
  // 走到这里说明 1000 个时间戳尾部全被占用：宁可让发车失败，也不返回一个
  // 已知会覆盖别人运行的名字。
  throw new Error('run id space is exhausted for this topic')
}

/**
 * 手工/外部传入的新 run id 是否可用（`docs/26` §十九 G6–G7）。
 *
 * 与 {@link SAFE_RUN_ID} 的分工：这是**新** id 的门槛（发车前校验调用方给的值），
 * 后者是**历史** id 的读取门槛。把两者合并，重启前的老台账就会集体「不存在」。
 */
export function isAcceptableNewRunId(value: string): boolean {
  if (typeof value !== 'string') return false
  if (value === '' || value.length > MAX_RUN_ID) return false
  // 形态已排除结尾点、结尾空格、大写以外的路径危险字符（`.`、空格都不在字母表里）。
  if (!ASCII_RUN_ID.test(value)) return false
  return !WINDOWS_RESERVED_DEVICE.test(value)
}

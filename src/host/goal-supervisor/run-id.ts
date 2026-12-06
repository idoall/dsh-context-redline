/**
 * Run-id and ref-segment sanitizing.
 *
 * Git refs reject `: ? * [ ~ ^ \` and friends, and macOS also rejects some
 * characters in tag names. A goal's first line is free text, so every segment
 * that becomes a ref (the run id and the task id in `guard/<run>/<task>`) is
 * normalized here instead of at the call site.
 */

import { createHash } from 'node:crypto'

const MAX_TOPIC = 40
const MAX_RUN_ID = 50
const ALLOWED = /[\p{L}\p{N}_-]/u
const ASCII_ALLOWED = /[A-Za-z0-9_-]/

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
 * `<YYYYMMDD>-<ascii-topic>`; collisions get `-2`, `-3`, … and the whole id
 * stays ASCII-only and within `MAX_RUN_ID` characters.
 *
 * The fallback keeps walking past 99 with a longer suffix instead of returning
 * a fixed name that may already be taken.
 */
export function buildRunId(date: Date, topic: string, taken: ReadonlySet<string> = new Set()): string {
  const stamp = dateStamp(date)
  const room = MAX_RUN_ID - stamp.length - 1
  const baseTopic = asciiTopicSlug(topic, Math.min(MAX_TOPIC, room))
  const base = `${stamp}-${baseTopic}`
  if (!taken.has(base)) return base
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tail = `-${suffix}`
    const candidateTopic = asciiTopicSlug(baseTopic, Math.max(1, Math.min(MAX_TOPIC, room - tail.length)))
    const candidate = `${stamp}-${candidateTopic}${tail}`
    if (!taken.has(candidate)) return candidate
  }
  return `${stamp}-run-${Date.now().toString(36).slice(-6)}`
}

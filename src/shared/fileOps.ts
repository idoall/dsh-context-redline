/**
 * The file-operation parser — the ONE derivation of "what the agent did to
 * files" from a settled file-tool call. Shared by both halves: the host fold
 * books the op log from the durable tool lifecycle (tool/call +
 * tool/result + tool/ptc-dispatch), and the client's INLINE-generation
 * fallback re-derives ops from the conversation-window join when an older
 * host serves no `fileOps`.
 *
 * Tool coverage matches the harness's built-ins on every supported baseline
 * (0.1.5-rc.1): read / read_image / write / edit (tool-fs) and grep / glob
 * (tool-fs-search), plus the Anthropic-style `str_replace_editor` (view
 * reads, every other command writes). Line deltas are estimates read off the
 * call ARGUMENTS (an edit's old/new strings, a write's content), never off
 * result payloads. A search resolves further when its result's bounded
 * presentation meta names the matched files — the ops then row per real
 * file with the match count, and only a capped (`truncated`) or malformed
 * meta falls back to the call's own target (the narrowing path, else the
 * searched pattern itself).
 */

import type { FileOpRecord } from './types'

/** Parse a call's raw JSON arguments; non-string/malformed/non-record inputs yield null. */
export function parseCallArgs(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** 工具名到文件用途的映射：用 Map 而不是普通对象，避免 constructor/__proto__ 等
 * 原型链属性名被误判为合法工具（P2-2）。 */
const KIND_BY_TOOL: ReadonlyMap<string, FileOpRecord['kind']> = new Map<string, FileOpRecord['kind']>([
  ['read', 'read'],
  ['read_image', 'read'],
  ['write', 'write'],
  ['edit', 'write'],
  ['grep', 'search'],
  ['glob', 'search'],
])

/** The file purpose of a tool, or null for non-file tools (bash, web_search…). */
export function kindOfTool(tool: string | undefined): FileOpRecord['kind'] | null {
  if (tool === undefined) return null
  return KIND_BY_TOOL.get(tool) ?? null
}

/**
 * The file purpose of one executed call. Like {@link kindOfTool} except for
 * the one file tool whose purpose follows its arguments: `str_replace_editor`
 * reads on `view` and writes on every other command (create / str_replace /
 * insert — an unknown command writes too; the call failed and the row keeps
 * its error flag).
 */
export function kindOfCall(tool: string, args: Record<string, unknown> | null): FileOpRecord['kind'] | null {
  if (tool === 'str_replace_editor') return args !== null && args.command === 'view' ? 'read' : 'write'
  return kindOfTool(tool)
}

/**
 * Whether a settled call's arguments can yield an op at all: the file tools
 * plus `str_replace_editor`, whose purpose follows its `command`. The public
 * face of the gate {@link opsOfCall} short-circuits on — callers that decide
 * whether to parse or to KEEP a call's raw arguments ask here instead of
 * restating the tool list.
 */
export function opBearingTool(tool: string): boolean {
  return tool === 'str_replace_editor' || kindOfTool(tool) !== null
}

/**
 * Whether a call's raw arguments must ride the fold state
 * (TimelineState.callNames): every op-bearing tool, plus `run_code`, whose
 * `description` labels the ops its nested dispatches book at flush time.
 */
export function rawArgsNeeded(tool: string): boolean {
  return opBearingTool(tool) || tool === 'run_code'
}

/**
 * 折叠状态里单条待配对调用参数的字符上限（UTF-16 单元）——与旧截断阈值保持一致，
 * 保证待配对 map 最多 256 条时状态体积仍有界。
 */
const CALL_ARGS_MAX_CHARS = 16_384

/**
 * 折叠期从完整参数算出的行增量（宿主拥有的可信派生数据）。参数被投影后不再
 * 携带完整 content/old/new，结果期不能重算行数；它随 callNames 条目上宿主
 * 拥有的 `derived` 字段持久化，绝不放进模型可写的 argsRaw 命名空间。
 */
export interface DerivedDelta {
  added: number
  removed: number
}

/** 只有内容型工具的行增量需要折叠期预计算；read/grep/glob 的增量恒为 0。 */
function deltaBearingTool(tool: string): boolean {
  return tool === 'write' || tool === 'edit' || tool === 'str_replace_editor'
}

/**
 * 单个工具在折叠期保留的字符串字段与关键字段。全局白名单会把无关字段
 * （grep 的 command、write 的 pattern 等）也放进投影并挤占预算（P2-1），
 * 因此按工具拆分：只有该工具真正消费的字段才保留。
 */
interface OpArgSpec {
  /** 保留的字符串字段；数组顺序即预算优先级与输出顺序。 */
  readonly keys: readonly string[]
  /** 关键字段：超限时优先完整保留；不在集合里的保留字段是次要字段。 */
  readonly primary: ReadonlySet<string>
}

function opArgSpecOf(keys: readonly string[], primaryKeys: readonly string[]): OpArgSpec {
  return { keys, primary: new Set(primaryKeys) }
}

/** 路径型工具共有的目标路径字段（按 pathOfArgs 的读取顺序）。 */
const PATH_ARG_KEYS = ['file_path', 'filePath', 'path'] as const

/**
 * 按工具拆分的保留字段白名单：
 * - 路径型工具（read/read_image/write/edit）：只保留 file_path/filePath/path；
 * - grep/glob：pattern 与 path 为关键字段，include 为次要字段；不保留 command 等无关字段；
 * - str_replace_editor：command（决定读/写用途）与路径字段为关键字段；
 * - run_code：结果期只需要 description 作为 program 标注。
 */
const OP_ARG_SPECS: ReadonlyMap<string, OpArgSpec> = new Map<string, OpArgSpec>([
  ['read', opArgSpecOf(PATH_ARG_KEYS, PATH_ARG_KEYS)],
  ['read_image', opArgSpecOf(PATH_ARG_KEYS, PATH_ARG_KEYS)],
  ['write', opArgSpecOf(PATH_ARG_KEYS, PATH_ARG_KEYS)],
  ['edit', opArgSpecOf(PATH_ARG_KEYS, PATH_ARG_KEYS)],
  ['grep', opArgSpecOf(['pattern', 'path', 'include'], ['pattern', 'path'])],
  ['glob', opArgSpecOf(['pattern', 'path', 'include'], ['pattern', 'path'])],
  ['str_replace_editor', opArgSpecOf(['command', ...PATH_ARG_KEYS], ['command', ...PATH_ARG_KEYS])],
  ['run_code', opArgSpecOf(['description'], ['description'])],
])

/** 按 pathOfArgs 的读取顺序返回实际生效的路径键名（跳过空串）。 */
function selectedPathKey(args: Record<string, unknown>): string | null {
  for (const k of PATH_ARG_KEYS) {
    const v = args[k]
    if (typeof v === 'string' && v !== '') return k
  }
  return null
}

/**
 * The operation's target path: the path-ish argument of read/write tools;
 * for searches the narrowing `path`, else the pattern itself (a pathless
 * grep/glob's target IS the pattern — the workspace-wide search text).
 */
export function pathOfArgs(tool: string, args: Record<string, unknown> | null): string | null {
  if (args === null) return null
  if (tool === 'grep' || tool === 'glob') {
    const p = args.path
    if (typeof p === 'string' && p !== '') return p
    const pattern = args.pattern
    return typeof pattern === 'string' && pattern !== '' ? pattern : null
  }
  const key = selectedPathKey(args)
  return key === null ? null : args[key] as string
}

/**
 * 该记录的输出 path 依赖哪些参数键名：实际选中的那个键；如果更靠前的路径键
 * 被截断/舍弃（导致选中键向后漂移），也要把被丢掉的更靠前键计入，避免记录
 * 悄悄换了目标却标 complete。
 */
function pathOutputFields(args: Record<string, unknown>, truncatedFields?: ReadonlySet<string>): string[] {
  const selected = selectedPathKey(args)
  if (selected === null) return []
  const fields: string[] = [selected]
  if (truncatedFields !== undefined) {
    const index = (PATH_ARG_KEYS as readonly string[]).indexOf(selected)
    for (let i = 0; i < index; i++) {
      const earlier = PATH_ARG_KEYS[i]
      if (truncatedFields.has(earlier)) fields.push(earlier)
    }
  }
  return fields
}

/**
 * 搜索目标行实际输出的字段：有 narrowing path 时 path 与 detail(pattern/include)
 * 都可能进入记录；无 path 时记录 path 就是 pattern（detail 不输出）。被截断成空串
 * 而被舍弃的字段名仍能通过 truncatedFields 找回，避免目标行漏标。
 */
function searchTargetFields(args: Record<string, unknown> | null, truncatedFields?: ReadonlySet<string>): string[] {
  if (args === null) return []
  const narrowed = typeof args.path === 'string' && args.path !== ''
  if (!narrowed) {
    const fields = ['pattern']
    if (truncatedFields?.has('path') === true) fields.unshift('path')
    return fields
  }
  const fields = ['path']
  if (hasSearchPattern(args)) {
    fields.push('pattern')
    if ((typeof args.include === 'string' && args.include !== '') || truncatedFields?.has('include') === true) {
      fields.push('include')
    }
  } else if (truncatedFields?.has('pattern') === true) {
    fields.push('pattern')
  }
  return fields
}

/** Rendered line count: '' is 0, a trailing newline closes its own line. */
export function linesOf(s: string): number {
  if (s === '') return 0
  let n = 0
  for (let i = 0; i < s.length; i++) if (s[i] === '\n') n++
  return s.endsWith('\n') ? n : n + 1
}

/** The added/removed pair of one content-bearing argument set, or zeros. */
function pairOf(added: unknown, removed: unknown): { added: number; removed: number } {
  return {
    added: typeof added === 'string' ? linesOf(added) : 0,
    removed: typeof removed === 'string' ? linesOf(removed) : 0,
  }
}

/**
 * The signed line footprint of one call: an edit removes its old string and
 * adds its new one; a write adds its content (the pre-existing body, if any,
 * is unknowable from the arguments — the estimate stays honest about that);
 * `str_replace_editor` splits the same shapes across its commands. Callers
 * reach here only with parsed args (a null parse yields no path).
 */
function deltaOf(tool: string, args: Record<string, unknown>): { added: number; removed: number } {
  if (tool === 'edit') return pairOf(args.new_string, args.old_string)
  if (tool === 'write') return pairOf(args.content, undefined)
  if (tool === 'str_replace_editor') {
    if (args.command === 'str_replace') return pairOf(args.new_str, args.old_str)
    if (args.command === 'insert') return pairOf(args.new_str, undefined)
    if (args.command === 'create') return pairOf(args.file_text, undefined)
  }
  return { added: 0, removed: 0 }
}

/** JSON 编码后（含首尾引号）的字符串长度。 */
function jsonStringLength(s: string): number {
  return JSON.stringify(s).length
}

/**
 * 取 s 的最长前缀，使 JSON 编码后的长度（含首尾引号）不超过 maxEncoded。
 * 以 Unicode code point 为步长推进，绝不拆开代理对（surrogate pair），
 * 因此截断结果里不会出现孤立代理字符。
 */
function truncateJsonString(s: string, maxEncoded: number): string {
  if (maxEncoded <= 2) return ''
  if (jsonStringLength(s) <= maxEncoded) return s
  let encoded = 2 // 首尾引号
  let end = 0
  while (end < s.length) {
    const cp = s.codePointAt(end) ?? 0
    const char = String.fromCodePoint(cp)
    const charEncoded = jsonStringLength(char) - 2
    if (encoded + charEncoded > maxEncoded) break
    encoded += charEncoded
    end += char.length
  }
  return s.slice(0, end)
}

/** 按白名单字段顺序组装投影 JSON；值为 undefined 表示该字段因预算被舍弃。 */
function projectJson(
  entries: readonly [string, string][],
  values: ReadonlyMap<string, string | undefined>,
  limit: number | undefined,
  truncated: boolean,
): string {
  const out: Record<string, unknown> = {}
  for (const [key] of entries) {
    const value = values.get(key)
    if (value !== undefined) out[key] = value
  }
  if (limit !== undefined) out.limit = limit
  if (truncated) out.truncated = true
  return JSON.stringify(out)
}

interface SerializedDerived {
  argsRaw: string
  truncated?: true
  /** 实际被截断或舍弃的白名单字段名（宿主拥有，用于按记录实际输出字段判断 truncated）。 */
  truncatedFields?: string[]
}

/**
 * 把保留字段序列化成不超过 {@link CALL_ARGS_MAX_CHARS} 的合法 JSON 文本。
 * 只输出白名单内的字符串字段、limit 与宿主生成的 truncated 标记；模型自带的
 * 任何保留键都不会进入投影结果。
 *
 * 先按完整白名单字符串序列化，只有总长超限时才收缩：第一遍按优先级（关键字段
 * 在前、次要字段在后，同组保持白名单顺序）贪心完整保留所有能放进总预算的字段；
 * 第二遍把放不下的字段按剩余预算截成代理对安全的前缀（优先级高的先拿预算）。
 * 不再在字段之间均分水填，因此可完整容纳的长字段不会被无谓截断（P2-1）。
 * 确实发生截断/舍弃时返回 truncated: true，调用方另存到宿主拥有的条目字段。
 */
function serializeDerived(
  entries: readonly [string, string][],
  limit: number | undefined,
  primaryKeys: ReadonlySet<string>,
): SerializedDerived {
  const fullValues = new Map<string, string | undefined>()
  for (const [key, value] of entries) fullValues.set(key, value)
  const fullText = projectJson(entries, fullValues, limit, false)
  if (fullText.length <= CALL_ARGS_MAX_CHARS) return { argsRaw: fullText }

  // 优先级顺序：关键字段在前，次要字段在后；同组内保持白名单顺序。
  const ordered = [
    ...entries.filter(([key]) => primaryKeys.has(key)),
    ...entries.filter(([key]) => !primaryKeys.has(key)),
  ]
  const values = new Map<string, string | undefined>()
  const deferred: [string, string][] = []
  const truncatedFields: string[] = []
  // 第一遍：能完整放进总预算的字段全部完整保留。
  for (const [key, value] of ordered) {
    const trial = new Map(values)
    trial.set(key, value)
    if (projectJson(entries, trial, limit, true).length <= CALL_ARGS_MAX_CHARS) {
      values.set(key, value)
      continue
    }
    deferred.push([key, value])
  }
  // 第二遍：放不下的字段按优先级与剩余预算截断；预算用尽后的字段自然被舍弃。
  for (const [key, value] of deferred) {
    const emptyTrial = new Map(values)
    emptyTrial.set(key, '')
    const baseLen = projectJson(entries, emptyTrial, limit, true).length
    const maxEncoded = CALL_ARGS_MAX_CHARS - baseLen + 2
    // 一个字段放不下不代表后面的字段放不下（键名可能更短、首字符编码可能更省）；
    // 用 continue 让后续字段继续尝试剩余预算，而不是整轮 break。
    if (maxEncoded <= 2) {
      if (value !== '') truncatedFields.push(key)
      continue
    }
    const truncatedValue = truncateJsonString(value, maxEncoded)
    if (truncatedValue === '' && value !== '') {
      truncatedFields.push(key)
      continue
    }
    values.set(key, truncatedValue)
    if (truncatedValue !== value) truncatedFields.push(key)
  }
  return {
    argsRaw: projectJson(entries, values, limit, true),
    truncated: true,
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
  }
}

/** 折叠期投影结果：有界参数文本 + 仅内容型工具才有的宿主派生行增量。 */
export interface CompactedCallArgs {
  argsRaw: string
  derived?: DerivedDelta
  /** 确实截断/舍弃了白名单字段时为 true（宿主拥有的可信标记，不读模型参数里的同名键）。 */
  truncated?: true
  /** 被截断/舍弃的字段名清单（宿主拥有）；记录侧据此只标实际用到的输出字段。 */
  truncatedFields?: string[]
}

/**
 * 把超长的原始调用参数投影成有界、可解析的派生参数（JSON 文本），供折叠状态在
 * 结果期重建 FileOpRecord。不超限的原始参数原样返回（普通调用行为不变，宿主
 * 派生增量也不写入）；超长内容型工具的派生行增量由调用方存到宿主拥有的字段；
 * 超长但无法解析成 JSON 对象的参数返回 undefined（不再写入半截非法 JSON）。
 */
export function compactCallArgs(tool: string, raw: string | undefined): CompactedCallArgs | undefined {
  if (raw === undefined) return undefined
  // 工具名不在该工具白名单里（含 constructor/__proto__ 等原型属性名）就不输出参数：
  // 小参数也不能绕过早返回变成“可保留的参数”（P2-2）。
  const spec = OP_ARG_SPECS.get(tool)
  if (spec === undefined) return undefined
  if (raw.length <= CALL_ARGS_MAX_CHARS) return { argsRaw: raw }
  const args = parseCallArgs(raw)
  if (args === null) return undefined
  const strings: [string, string][] = []
  for (const key of spec.keys) {
    const value = args[key]
    if (typeof value === 'string') strings.push([key, value])
  }
  const limit = tool === 'run_code' ? undefined : typeof args.limit === 'number' ? args.limit : undefined
  const derived = deltaBearingTool(tool) ? deltaOf(tool, args) : undefined
  const projected = serializeDerived(strings, limit, spec.primary)
  return {
    argsRaw: projected.argsRaw,
    ...(projected.truncated === true ? { truncated: true as const } : {}),
    ...(projected.truncatedFields !== undefined ? { truncatedFields: projected.truncatedFields } : {}),
    ...(derived !== undefined ? { derived } : {}),
  }
}

/** 校验宿主侧传入的派生行增量；不合法或缺失时返回 null。 */
function hostDeltaOf(derived: unknown): DerivedDelta | null {
  if (derived === null || typeof derived !== 'object') return null
  const d = derived as { added?: unknown; removed?: unknown }
  if (typeof d.added !== 'number' || !Number.isInteger(d.added) || d.added < 0) return null
  if (typeof d.removed !== 'number' || !Number.isInteger(d.removed) || d.removed < 0) return null
  return { added: d.added, removed: d.removed }
}

/**
 * 一次调用的行增量：真实参数仍携带内容型字段时按内容重算；内容字段已被折叠期
 * 投影丢弃时，只采用调用方传入的宿主侧派生增量。模型可写的 args 里任何同名
 * 元数据都不读取；read/grep/glob 等无内容字段的工具永远按参数重算（恒为 0）。
 */
function deltaFor(tool: string, args: Record<string, unknown>, derived: unknown): DerivedDelta {
  const hasContent = tool === 'write'
    ? typeof args.content === 'string'
    : tool === 'edit'
      ? typeof args.old_string === 'string' || typeof args.new_string === 'string'
      : tool === 'str_replace_editor'
        ? typeof args.old_str === 'string' || typeof args.new_str === 'string' || typeof args.file_text === 'string'
        : false
  if (!hasContent && deltaBearingTool(tool)) {
    const host = hostDeltaOf(derived)
    if (host !== null) return host
  }
  return deltaOf(tool, args)
}

/** The exact window a read's result meta reports: `offset` plus the retained
 * `lines` array (the same bounded payload the read card renders from). Null
 * for a foreign or malformed meta. */
function readWindowOf(meta: unknown): { start: number; count: number } | null {
  if (meta === null || typeof meta !== 'object') return null
  const m = meta as { path?: unknown; offset?: unknown; lines?: unknown }
  if (typeof m.path !== 'string' || m.path === '') return null
  if (typeof m.offset !== 'number' || !Number.isFinite(m.offset) || m.offset < 1) return null
  if (!Array.isArray(m.lines) || m.lines.length === 0) return null
  return { start: m.offset, count: m.lines.length }
}

/** The limit estimate: the tool reads up to `limit` lines from `offset`;
 * absent when the call reads unbounded. */
function readEstimateOf(args: Record<string, unknown>): { count: number; est: true } | undefined {
  const limit = args.limit
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? { count: Math.floor(limit), est: true }
    : undefined
}

/** What a read op shows: the exact window off the result meta, else the
 * limit estimate, else nothing (an unbounded read names no footprint). */
function readOf(meta: unknown, args: Record<string, unknown>): { start: number; count: number } | { count: number; est: true } | undefined {
  const win = readWindowOf(meta)
  if (win !== null) return { start: win.start, count: win.count }
  return readEstimateOf(args)
}

/** 投影后 args.pattern 是否为可进入 detail 的非空字符串（searchDetailOf 与截断判定共用）。 */
function hasSearchPattern(args: Record<string, unknown> | null): boolean {
  const pattern = args?.pattern
  return typeof pattern === 'string' && pattern !== ''
}

/**
 * A search op's detail: the pattern, with the include filter appended when
 * one narrowed the call. A patternless (malformed) search has no detail.
 */
function searchDetailOf(args: Record<string, unknown> | null): string | undefined {
  if (!hasSearchPattern(args)) return undefined
  const pattern = args?.pattern as string
  const include = args?.include
  return typeof include === 'string' && include !== '' ? `${pattern} (${include})` : pattern
}

/**
 * The files a search demonstrably reached, read off the result's bounded
 * presentation meta (grep groups matched lines by file; glob lists paths).
 * Only the COMPLETE list attributes: a capped search (`truncated`) names a
 * partial file set, and a malformed meta names none — both fall back to the
 * call's own target. Each entry carries the reported match count.
 */
function searchFilesOf(meta: unknown): { path: string; hits: number }[] | null {
  if (meta === null || typeof meta !== 'object') return null
  const m = meta as { shape?: unknown; truncated?: unknown; files?: unknown; paths?: unknown }
  if (m.truncated !== false) return null
  const files: { path: string; hits: number }[] = []
  if (m.shape === 'matches' && Array.isArray(m.files)) {
    for (const f of m.files) {
      if (f === null || typeof f !== 'object') continue
      const group = f as { path?: unknown; matches?: unknown }
      if (typeof group.path === 'string' && group.path !== '' && Array.isArray(group.matches)) {
        files.push({ path: group.path, hits: group.matches.length })
      }
    }
  } else if (m.shape === 'paths' && Array.isArray(m.paths)) {
    for (const p of m.paths) {
      if (typeof p === 'string' && p !== '') files.push({ path: p, hits: 0 })
    }
  }
  return files.length > 0 ? files : null
}

/**
 * The one-shot per-call op assembly, uniform across every producer: the
 * host's call/result pairing (args off the armed call, meta off the
 * result), the nested Code-Mode settle (no meta exists on a dispatch — the
 * read window and per-file search attribution degrade to the argument-only
 * forms), and the client's inline-generation join fallback. Returns zero to
 * N records: a search with the complete matched-file meta rows per file;
 * any other file call rows once; a non-file tool (or a call whose arguments
 * resolve no target) rows nothing.
 */
export function opsOfCall(input: {
  seq: number
  tool: string
  argsRaw?: unknown
  /** 宿主拥有的派生行增量（折叠期从完整参数算出），与模型可写的 argsRaw 隔离。 */
  derived?: unknown
  meta?: unknown
  err?: boolean
  time?: number
  gone?: number
  parent?: number
  program?: string
  /** 宿主拥有的截断标记（折叠期 compactCallArgs 写入 callNames.truncated）；只认严格的 true，不读模型参数。 */
  truncated?: unknown
  /** 宿主拥有的被截断字段名清单（折叠期 compactCallArgs 写入 callNames.truncatedFields）；按记录实际输出字段判断。 */
  truncatedFields?: unknown
}): FileOpRecord[] {
  // A non-op-bearing tool never rows one — skip its arguments parse entirely
  // (a call's arguments are its largest payload, and the fold may hand a large
  // bash/pwsh call here).
  const hostTruncatedFields: ReadonlySet<string> | undefined = Array.isArray(input.truncatedFields)
    ? new Set<string>(input.truncatedFields.filter((k: unknown): k is string => typeof k === 'string'))
    : undefined
  /**
   * 记录级的截断标记：宿主给出字段清单时，只在该记录实际输出的字段被截断/舍弃
   * 时标记（别名路径键完整、只截了未使用的别名时不误标；搜索命中行 path 来自
   * meta 时也不因 args.path 被截而误标）。没有字段清单的旧调用/直接测试退回
   * 调用方给的 truncated=true 全量标记。
   */
  const truncatedOf = (fields: readonly string[]): { truncated?: true } => {
    if (hostTruncatedFields !== undefined) {
      return fields.some(k => hostTruncatedFields.has(k)) ? { truncated: true as const } : {}
    }
    return input.truncated === true ? { truncated: true as const } : {}
  }
  const args = opBearingTool(input.tool) ? parseCallArgs(input.argsRaw) : null
  const kind = kindOfCall(input.tool, args)
  if (kind === null) return []
  const stamp: FileOpRecord = {
    seq: input.seq,
    kind,
    tool: input.tool,
    err: input.err === true,
    added: 0,
    removed: 0,
    path: '',
    ...(input.time !== undefined ? { time: input.time } : {}),
    ...(input.gone !== undefined ? { gone: input.gone } : {}),
    ...(input.parent !== undefined ? { parent: input.parent } : {}),
    ...(input.program !== undefined ? { program: input.program } : {}),
  }
  // A search whose result meta carries the COMPLETE matched-file list rows
  // its ops per real file — even when the call's own arguments failed to
  // parse (the detail line just drops out). The call's own target (the
  // searched path, or the pattern for a workspace-wide search) rows TOO —
  // "what was searched" and "what got hit" both count; only the degenerate
  // single-file search (the target IS the sole matched file) skips the
  // duplicate target row.
  if (kind === 'search') {
    const files = searchFilesOf(input.meta)
    if (files !== null) {
      const detail = searchDetailOf(args)
      const target = args !== null ? pathOfArgs(input.tool, args) : null
      const narrowed = args !== null && typeof args.path === 'string' && args.path !== ''
      const targetOps: FileOpRecord[] = target !== null && !files.some(f => f.path === target)
        ? [{
          ...stamp,
          path: target,
          ...(narrowed && detail !== undefined ? { detail } : {}),
          ...(narrowed ? {} : { pattern: true as const }),
          ...truncatedOf(searchTargetFields(args, hostTruncatedFields)),
        }]
        : []
      // 命中文件行的 path 来自结果 meta，detail 来自 pattern/include；args.path 被截
      // 不影响这些行，所以只按 detail 的来源字段判断截断。searchDetailOf 仅当投影后
      // args.pattern 为非空字符串时才拼入 include，因此 pattern 为空/缺失时 include
      // 不进入 detail，也不能计入命中行的截断判定（P3）。
      const hitsFields = hasSearchPattern(args) ? ['pattern', 'include'] : ['pattern']
      const hitsTruncated = truncatedOf(hitsFields)
      return [
        ...targetOps,
        ...files.map(f => ({
          ...stamp,
          path: f.path,
          ...(detail !== undefined ? { detail } : {}),
          ...(f.hits > 0 ? { hits: f.hits } : {}),
          ...hitsTruncated,
        })),
      ]
    }
  }
  if (args === null) return []
  const path = pathOfArgs(input.tool, args)
  if (path === null) return []
  const { added, removed } = deltaFor(input.tool, args, input.derived)
  const narrowed = typeof args.path === 'string' && args.path !== ''
  const detail = kind === 'search' && narrowed ? searchDetailOf(args) : undefined
  const read = kind === 'read' ? readOf(input.meta, args) : undefined
  const outputFields = kind === 'search'
    ? searchTargetFields(args, hostTruncatedFields)
    : [
      ...pathOutputFields(args, hostTruncatedFields),
      ...(input.tool === 'str_replace_editor' ? ['command'] : []),
    ]
  return [{
    ...stamp,
    path,
    added,
    removed,
    ...(detail !== undefined ? { detail } : {}),
    ...(read !== undefined ? { read } : {}),
    ...(kind === 'search' && !narrowed ? { pattern: true as const } : {}),
    ...truncatedOf(outputFields),
  }]
}

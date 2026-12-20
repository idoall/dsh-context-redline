/**
 * Scope-change requests: the only legal way for a task to grow its write scope.
 *
 * A request lives in `requests/<file>.json`. Normal business paths are approved
 * deterministically (no human round-trip in an unattended run); sensitive paths,
 * a scope that would grant the whole workspace, or a task that already expanded
 * three times wait for a human.
 *
 * Two properties matter here because the request files are writable by the model:
 *   - a request is only ever written back to the file it was read from, and its
 *     `id` never becomes a path segment (the old code did `scope-${taskId}-${id}`,
 *     so `id: "../../tasks"` escaped the directory);
 *   - a wildcard that would cover everything (`**`, `*`, `.`, empty) is treated
 *     as sensitive, so it can never be auto-approved into a blanket grant.
 */

import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { blobAt, matchesGlob, pathInScope, scopesOverlap } from './git'
import { isBroadScopePath, isSafeScopePath, normalizeScopePath } from '../../shared/redline-scope'
import { GUARD_SCHEMA_VERSION } from './schema'
import type { GuardEvent, GuardState, GuardTask, ScopeChangeRequest } from './schema'
import type { GuardStore } from './store'

/**
 * Directories that must never be granted automatically, matched case-insensitively.
 *
 * The leading `(?:^|\/)` matters: `packages/app/node_modules/**` and
 * `sub/.git/config` reach a guarded tree from a subdirectory, which an anchored
 * `^node_modules` pattern missed. `docs/guard` is separate because it is two
 * segments: granting it would let a task edit another run's ledger.
 */
const SENSITIVE_DIRS: readonly RegExp[] = [
  /(?:^|\/)(?:\.github|\.git|\.guard|infra|vendor|node_modules|\.husky)(?:\/|$)/i,
  /(?:^|\/)docs\/guard(?:\/|$)/i,
]
const SENSITIVE_FILES: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\..*)?$/i,
  /(?:^|\/)docker-compose[^/]*$/i,
  /(?:^|\/)package(?:-lock)?\.json$/i,
  /(?:^|\/)SECURITY[^/]*$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.gitlab-ci\.yml$/i,
]

/**
 * Representative guarded names a wildcard would have to reach.
 *
 * Testing the static NAME PREFIX was both too narrow (`config/?env` and
 * `config/*env*` have an empty prefix) and too wide (`src/s*.ts` was read as a
 * truncated `security`, so ordinary source work waited for a human). Matching
 * the glob against real names answers the only question that matters: can it
 * spell one of them?
 */
const SENSITIVE_SAMPLES: readonly string[] = [
  '.env', '.env.local', '.npmrc', 'package.json', 'package-lock.json',
  'docker-compose.yml', 'SECURITY.md', '.gitlab-ci.yml',
]

/**
 * Representative guarded DIRECTORIES, expressed as one file below each.
 *
 * A wildcard can also TRUNCATE a directory name (`vend*`, `node_mod*`), and a
 * trailing wildcard matches everything below itself, so the literal directory
 * rules are not enough on their own.
 */
const SENSITIVE_DIR_SAMPLES: readonly string[] = [
  '.github/x', '.git/config', '.guard/x', 'infra/x', 'vendor/x', 'node_modules/x', '.husky/x', 'docs/guard/x',
]

/** Single-segment guarded directory names, matched case-insensitively. */
const SENSITIVE_DIR_NAMES: readonly string[] = [
  '.github', '.git', '.guard', 'infra', 'vendor', 'node_modules', '.husky',
]

/** Request and task ids are opaque labels, never path fragments. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * The scope vocabulary is ONE module (`shared/redline-scope`): imported above and
 * re-exported here, so the sensitive check, the matcher, the ledger and the
 * Action Card schema cannot disagree.
 */
export { isBroadScopePath, isSafeScopePath, normalizeScopePath }

/**
 * True when one glob SEGMENT can spell one guarded directory name.
 *
 * macOS's default filesystem is case-insensitive, so the comparison is too:
 * `sub/.G*` + `/config` reaches `sub/.git/config` exactly like the lowercase form.
 */
function segmentSpellsName(segment: string, name: string): boolean {
  return matchesGlob(name.toLowerCase(), segment.toLowerCase())
}

/**
 * True when a DIRECTORY segment of `glob` can spell a guarded directory.
 *
 * The old check looked at the last segment only (and returned early for a
 * trailing `**`), so `docs/g*` + `/**`, `sub/.g*` + `/config` and
 * `packages/node_mod*` + `/**` were all auto-approved: `git status` then
 * reported paths under `.git`, `node_modules` or another run's `docs/guard`. A
 * trailing `**` is still a directory GRANT, not a truncated name, so
 * `docs/**` + `/*.txt` stays ordinary work; the segments BEFORE it are
 * inspected like any other.
 */
function directorySegmentSpellsGuarded(segments: readonly string[]): boolean {
  const dirs = [...segments]
  const last = dirs.at(-1) ?? ''
  // A final `name.ext` segment is a filename pattern, not a directory name.
  if (/^[^./][^/]*\.[A-Za-z0-9]+$/.test(last)) dirs.pop()
  for (let index = 0; index < dirs.length; index += 1) {
    const segment = dirs[index] ?? ''
    if (!/[*?]/.test(segment)) continue
    // `**` is a directory grant, not a name that happens to be empty.
    if (segment === '**') continue
    if (SENSITIVE_DIR_NAMES.some(name => segmentSpellsName(segment, name))) return true
    // `docs` + the NEXT segment is a two-segment guarded name (`docs/guard`).
    if (index > 0 && (dirs[index - 1] ?? '').toLowerCase() === 'docs'
      && segmentSpellsName(segment, 'guard')) return true
  }
  return false
}

/** True when a wildcard entry can spell a guarded file or directory name. */
function wildcardHitsSensitivePath(glob: string): boolean {
  const segments = glob.split('/')
  const last = segments.at(-1) ?? ''
  // Inspect the directory segments FIRST: `docs/g*/**` is a directory grant whose
  // own name still spells `docs/guard`, which the old early return skipped.
  if (directorySegmentSpellsGuarded(segments)) return true
  // A trailing `**` is a directory grant, not a file name pattern: `src/**`
  // stays auto-approvable (`src/.env` itself is still caught by SENSITIVE_FILES).
  if (last === '**') return false
  const slash = glob.lastIndexOf('/')
  const dir = slash < 0 ? '' : glob.slice(0, slash + 1)
  // Case-insensitive on BOTH sides: `src/Package.jso*` names `package.json` on
  // the same case-insensitive disks that made the directory bypass possible.
  const lowerGlob = glob.toLowerCase()
  const hits = (sample: string): boolean => matchesGlob(sample.toLowerCase(), lowerGlob)
    || (dir !== '' && matchesGlob(`${dir}${sample}`.toLowerCase(), lowerGlob))
  return SENSITIVE_SAMPLES.some(hits) || SENSITIVE_DIR_SAMPLES.some(hits)
}

export function isSensitivePath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  // The root keeps its leading slash now (it is no longer folded to `''`), so
  // the empty-string check alone left `isSensitivePath('/')` false while
  // `isBroadScopePath('/')` was already true. Every absolute path reaches the
  // filesystem root; none of them may be auto-approved.
  if (normalized === '' || normalized === '/' || isAbsolute(normalized)) return true
  // A glob can spell a sensitive target without containing its name
  // (`config/.env*`, `src/package.jso*`, `src/?ackage.json`), so any wildcard is
  // checked against representative names and the directory rules.
  if (/[*?]/.test(normalized)) {
    if (SENSITIVE_DIRS.some(pattern => pattern.test(normalized))) return true
    if (wildcardHitsSensitivePath(normalized)) return true
    const asLiteral = normalizeScopePath(normalized.replace(/[*?]+/g, ''))
    if (SENSITIVE_DIRS.some(pattern => pattern.test(asLiteral))) return true
    if (SENSITIVE_FILES.some(pattern => pattern.test(asLiteral))) return true
    return false
  }
  return SENSITIVE_DIRS.some(pattern => pattern.test(normalized))
    || SENSITIVE_FILES.some(pattern => pattern.test(normalized))
}

interface PendingEntry {
  /** File name inside `requests/`; the only name ever written back. */
  readonly file: string
  readonly request: ScopeChangeRequest
}

/**
 * 申请**必须**带的字段，顺序就是坏申请被报出来的顺序。
 *
 * 只有这一份列表：下面的解析器就按这些名字校验，示例文本
 * （`scopeRequestExample`）也由同一组常量生成。若再手写一份样例，写申请的人
 * 就只能靠读插件源码去猜字段名。
 */
export const SCOPE_REQUEST_REQUIRED_FIELDS = ['version', 'status', 'taskId', 'id', 'addedPaths'] as const

/**
 * 最小的合法 `requests/<name>.json`，由解析器接受的取值渲染出来 —— 绝不手写
 * 一份会跟着漂移的拷贝。
 */
export function scopeRequestExample(taskId = 'T1'): string {
  return JSON.stringify({
    version: GUARD_SCHEMA_VERSION,
    status: 'pending',
    taskId,
    id: 'r-001',
    addedPaths: ['src/your-file.ts'],
  }, null, 2)
}

/** 申请被拒时写申请的人看到的唯一一段话：错在哪 + 怎么改。 */
export function scopeRequestHint(taskId?: string): string {
  return '扩域申请要写成运行目录下 requests/<名字>.json，最小合法内容：\n' + scopeRequestExample(taskId)
}

export type ScopeRequestParse =
  | { readonly ok: true; readonly request: ScopeChangeRequest }
  | { readonly ok: false; readonly reason: string }

/**
 * 一条申请文件的判定：待审批 / 跳过 / 非法。
 *
 * 只有 `pending` 会真正进入审批；`skip` 是「这条文件现在不该由我处理」，不是坏文件，
 * 因此既不写 `setup.failed`，也不向主会话注入「没读懂」。
 */
export type ScopeRequestVerdict =
  | { readonly kind: 'pending'; readonly request: ScopeChangeRequest }
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string }

/**
 * 读一个申请文件，回答它**为什么**不能用，而不是甩一个 `null`。
 *
 * 旧的 `null` 让写错的申请彻底隐形：它被静默丢掉，审批从未发生，子会话永远
 * 等下去，台账上也没有一句话说清哪里不对。下面每一种拒绝都点名具体字段，最小
 * 合法形状则由同一组常量生成。
 */
export function parseScopeRequest(raw: string, taskId: string): ScopeRequestParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: '不是合法 JSON（常见原因：多一个逗号、少了引号、用了中文引号）' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '最外层必须是一个 JSON 对象（不能是数组、字符串或 null）' }
  }
  const bag = parsed as Record<string, unknown>
  for (const field of SCOPE_REQUEST_REQUIRED_FIELDS) {
    if (!Object.hasOwn(bag, field)) return { ok: false, reason: `缺字段 ${field}` }
  }
  if (bag.version !== GUARD_SCHEMA_VERSION) {
    return { ok: false, reason: `version 必须写成 ${GUARD_SCHEMA_VERSION}` }
  }
  if (bag.status !== 'pending') {
    return { ok: false, reason: `status 必须是 "pending"（现在写的是 ${JSON.stringify(bag.status)}）` }
  }
  if (bag.taskId !== taskId) {
    return {
      ok: false,
      reason: `taskId 必须是当前在跑的任务 ${taskId}（现在写的是 ${JSON.stringify(bag.taskId)}）`,
    }
  }
  if (typeof bag.id !== 'string' || !SAFE_ID.test(bag.id)) {
    return { ok: false, reason: 'id 只能是 1–64 位字母/数字/_/-' }
  }
  if (!Array.isArray(bag.addedPaths)) {
    return { ok: false, reason: 'addedPaths 必须是路径数组，例如 ["src/a.ts"]' }
  }
  if (bag.addedPaths.length === 0) {
    return { ok: false, reason: 'addedPaths 不能是空数组：至少写一条要新增的路径' }
  }
  for (const entry of bag.addedPaths) {
    if (typeof entry !== 'string' || !isSafeScopePath(entry)) {
      return {
        ok: false,
        reason: `addedPaths 里的 ${JSON.stringify(entry)} 不是安全的工作区相对路径（不能是绝对路径，不能含 ..）`,
      }
    }
  }
  // Store and decide on the normalized form only: `././src/a.ts` and `src\a.ts`
  // used to be approved verbatim and then never match a git-reported path.
  return {
    ok: true,
    request: {
      ...(bag as unknown as ScopeChangeRequest),
      addedPaths: [...new Set((bag.addedPaths as string[]).map(normalizeScopePath))],
    },
  }
}

/**
 * 判断一条申请文件此刻该「审批 / 跳过 / 报错」，而不是把一切都当成坏文件。
 *
 * `requests/` 里躺着的并不都是「等我审批的申请」：
 *   · `writeRequest` 会把已经有结论的申请以 `status: 'approved'` / `'rejected'`
 *     写回同一个文件，`writeAutoTestScopeAudit` 一开始就写 `approved`；
 *   · 并行任务或切走的任务，它的申请也在这个目录里。
 * 旧实现把这两类一律判成 `invalid`，于是刚批准完的申请立刻触发一次 `setup.failed`，
 * 并向主会话注入「扩域申请没读懂」——审批生效了，却告诉人「没生效」。
 *
 * `knownTaskIds` 是本次 run 里**其他**合法任务的 id（调用方传 `state.tasks` 的 id 集合）：
 * 属于它们的申请跳过；完全不属于本次 run 的 taskId（例如 `T999`）才是真的坏文件。
 */
export function classifyScopeRequest(
  raw: string,
  taskId: string,
  knownTaskIds: readonly string[] = [],
): ScopeRequestVerdict {
  // 先做一次宽松解析，只为读出 status / taskId 这两个「这条文件该不该现在处理」的事实；
  // 真正的字段校验仍然走 parseScopeRequest，避免两处规则各说一套（SSOT）。
  let bag: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      bag = parsed as Record<string, unknown>
    }
  } catch {
    // 坏 JSON 交给 parseScopeRequest 给出那句可执行的原因（保留原有文案）。
    bag = null
  }
  if (bag !== null) {
    // 已经有结论的申请是历史记录：静默跳过，不重复审批、不重复报错。
    if (bag.status === 'approved' || bag.status === 'rejected') {
      return { kind: 'skip', reason: `status 已经是 ${bag.status}` }
    }
    const owner = bag.taskId
    // 属于本次 run 里另一个合法任务的申请：不是本任务的，也不是坏文件。
    if (typeof owner === 'string' && owner !== taskId && knownTaskIds.includes(owner)) {
      return { kind: 'skip', reason: `属于任务 ${owner}` }
    }
  }
  const parsed = parseScopeRequest(raw, taskId)
  return parsed.ok ? { kind: 'pending', request: parsed.request } : { kind: 'invalid', reason: parsed.reason }
}

/** 一个读不了的申请文件，附带人能据以处置的原因。 */
export interface InvalidRequest {
  readonly file: string
  readonly reason: string
}

interface PendingScan {
  readonly entries: readonly PendingEntry[]
  readonly invalid: readonly InvalidRequest[]
}

/**
 * 扫描 `requests/*.json`，把每条文件归成「待审批 / 跳过 / 非法」。
 *
 * `knownTaskIds` 由调用方给出（本次 run 的 `state.tasks`）：并行、历史或已决定过的
 * 申请都被跳过，只有真正读不懂的文件才进 `invalid`。
 */
async function scanPendingEntries(
  store: GuardStore,
  taskId: string,
  knownTaskIds: readonly string[] = [],
): Promise<PendingScan> {
  const dir = join(store.root, 'requests')
  let names: string[] = []
  try { names = await readdir(dir) } catch { return { entries: [], invalid: [] } }
  const found: PendingEntry[] = []
  const invalid: InvalidRequest[] = []
  for (const entry of names) {
    if (!entry.endsWith('.json')) continue
    const file = basename(entry)
    try {
      const verdict = classifyScopeRequest(await readFile(join(dir, file), 'utf8'), taskId, knownTaskIds)
      // 三态分流：待审批才进 entries；跳过就静默放回；只有非法才上报。
      if (verdict.kind === 'pending') found.push({ file, request: verdict.request })
      else if (verdict.kind === 'invalid') invalid.push({ file, reason: verdict.reason })
    } catch (error) {
      // 读不出来的**文件**同样要报：「读不了」本身也是一个原因。
      invalid.push({ file, reason: `读不出来：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return { entries: found, invalid }
}

export async function readPendingRequests(
  store: GuardStore,
  taskId: string,
  knownTaskIds: readonly string[] = [],
): Promise<ScopeChangeRequest[]> {
  return (await scanPendingEntries(store, taskId, knownTaskIds)).entries.map(entry => entry.request)
}

/** Write a decided request back to the file it came from. */
async function writeRequest(store: GuardStore, entry: PendingEntry, request: ScopeChangeRequest): Promise<void> {
  const file = basename(entry.file)
  if (!file.endsWith('.json')) return
  await writeFile(join(store.root, 'requests', file), `${JSON.stringify(request, null, 2)}\n`, 'utf8')
}

/**
 * 已经记到审计流水上的无效文件，按文件身份做键。
 *
 * `auditTask` 每次回合结束都跑，而读不了的申请会一直躺在盘上等人修：每个回合
 * 都追加同样一行会把 `state.jsonl` 的其余内容埋掉。所以这里有上限，并按原因
 * 做键：**变了**的失败还会再报一次 —— 沉默只留给逐字重复的那一次。
 */
const REPORTED_INVALID = new Map<string, string>()
const REPORTED_INVALID_LIMIT = 512

/** `invalid` 里还没记过的那部分，并把它记下来。 */
export function takeUnreportedInvalid(root: string, invalid: readonly InvalidRequest[]): InvalidRequest[] {
  const fresh: InvalidRequest[] = []
  for (const item of invalid) {
    const key = `${root}\u0000${item.file}`
    if (REPORTED_INVALID.get(key) === item.reason) continue
    if (REPORTED_INVALID.size >= REPORTED_INVALID_LIMIT) REPORTED_INVALID.clear()
    REPORTED_INVALID.set(key, item.reason)
    fresh.push(item)
  }
  return fresh
}

/** 测试注入点：忘掉已报过的内容（新台账值得重新说一遍）。 */
export function forgetReportedInvalid(): void {
  REPORTED_INVALID.clear()
}

/**
 * 「已转人工审批」已经通知过的申请，键与 `takeUnreportedInvalid` 同构。
 *
 * 转人工的申请在磁盘上仍是 `pending`，每次扫描都会被重新读成「还需要等人工」；
 * 每轮都往主会话注入一遍同一句话就是刷屏。所以只在**第一次**看到时通知，
 * 人的决定（文件被改成 approved/rejected）之后自然不再命中。
 */
const REPORTED_PENDING = new Map<string, string>()
const REPORTED_PENDING_LIMIT = 512

/** 还没通知过「已转人工审批」的申请，并记住它们。 */
export function takeUnreportedPending(
  root: string,
  pending: readonly ScopeChangeRequest[],
): ScopeChangeRequest[] {
  const fresh: ScopeChangeRequest[] = []
  for (const request of pending) {
    // 同一份台账同一个申请 id 只提醒一次；decisionNote 变了说明理由变了，也算新消息。
    const key = `${root}\u0000${request.taskId}\u0000${request.id}`
    const why = request.decisionNote ?? ''
    if (REPORTED_PENDING.get(key) === why) continue
    if (REPORTED_PENDING.size >= REPORTED_PENDING_LIMIT) REPORTED_PENDING.clear()
    REPORTED_PENDING.set(key, why)
    fresh.push(request)
  }
  return fresh
}

/** 测试注入点：忘掉哪些「等待人工批准」的提示已经注入过。 */
export function forgetReportedPending(): void {
  REPORTED_PENDING.clear()
}

export interface ScopeOutcome {
  readonly state: GuardState
  readonly events: GuardEvent[]
  readonly pending: readonly ScopeChangeRequest[]
  readonly approved: readonly ScopeChangeRequest[]
  /**
   * 读不了的申请文件，以及原因。
   *
   * 绝不能「空着又不说话」：调用方会把它们记进 `state.jsonl`，这样写错的申请
   * 会变成一行可读的审计记录，而不是一个永远等下去的子会话。
   */
  readonly invalid: readonly InvalidRequest[]
}

/**
 * Decide pending requests for one task; never touches files outside the request
 * files.
 *
 * `siblings` carries the scopes of tasks audited in the same turn: an approval
 * that intersects another in-flight task would let the first finisher commit a
 * sibling's half-finished file, so such a request goes to a human instead.
 */
export async function processScopeRequests(
  store: GuardStore,
  state: GuardState,
  task: GuardTask,
  siblings: readonly (readonly string[])[] = [],
): Promise<ScopeOutcome> {
  // 本次 run 里所有合法任务 id（含并行任务和历史任务）：它们的申请不属于当前任务，
  // 但也不是坏文件，扫描时跳过，避免「切换任务后把别人的申请报成非法」。
  const knownTaskIds = state.tasks.map(item => item.id)
  const scan = await scanPendingEntries(store, task.id, knownTaskIds)
  const pending = scan.entries
  if (pending.length === 0) {
    return { state, events: [], pending: [], approved: [], invalid: scan.invalid }
  }
  const events: GuardEvent[] = []
  const approved: ScopeChangeRequest[] = []
  const waiting: ScopeChangeRequest[] = []
  // Re-normalize the existing entries too: a ledger written before the shared
  // normalizer existed may still hold `./x` forms that never matched.
  let scope = [...new Set(task.scope.map(normalizeScopePath))]
  let approvedCount = task.scopeApprovedCount
  for (const entry of pending) {
    const { request } = entry
    const sensitive = request.addedPaths.some(path => isSensitivePath(path) || isBroadScopePath(path))
    const conflicts = siblings.some(scope => scopesOverlap(request.addedPaths, scope))
    const needsHuman = sensitive || conflicts || approvedCount >= 3
    const at = Date.now()
    if (needsHuman) {
      const updated: ScopeChangeRequest = {
        ...request,
        requiresHuman: true,
        decisionNote: sensitive
          ? '敏感路径或整仓通配需要人工批准'
          : conflicts ? '与同批并行任务的 scope 相交，等待人工批准' : '扩范围次数已达 3 次',
      }
      await writeRequest(store, entry, updated)
      waiting.push(updated)
      events.push({ type: 'scope.request', at, requestId: request.id, taskId: task.id, paths: [...request.addedPaths] })
      continue
    }
    const updated: ScopeChangeRequest = {
      ...request, requiresHuman: false, status: 'approved', decidedBy: 'adjudicator',
      decisionNote: '常规业务路径，自动批准', decidedAt: at,
    }
    await writeRequest(store, entry, updated)
    approved.push(updated)
    scope = [...new Set([...scope, ...request.addedPaths])]
    approvedCount += 1
    events.push({ type: 'scope.approved', at, requestId: request.id, taskId: task.id, paths: [...request.addedPaths], by: 'adjudicator' })
  }
  // Apply onto the CURRENT task row, not the snapshot the caller captured: the
  // caller may have refreshed status/probe fields in between.
  const current = state.tasks.find(item => item.id === task.id) ?? task
  const tasks = state.tasks.map(item => item.id === task.id
    ? { ...current, scope, scopeApprovedCount: approvedCount }
    : item)
  return { state: { ...state, tasks, updatedAt: Date.now() }, events, pending: waiting, approved, invalid: scan.invalid }
}

// ── test/lint-only automatic adaptation (阶段 3 · G2) ────────────────────────
//
// `enforce` must keep every src/config/doc write 100% hard-blocked. There is one
// class of out-of-scope change that is neither product code nor a scope grab: a
// task's probes fail only because an EXISTING unit-test file needs a one-line
// adaptation (a renamed symbol, a new import, a formatting rule). Stopping the
// whole run and waiting for a human there is pure friction, so this narrow rule
// may approve it — but only when every one of these proofs holds:
//
//   1. every path is an existing `tests/**/*.spec.ts(x)` file at the task's
//      base commit (a NEW test file is a deliverable, not an adaptation);
//   2. no path is inside another task's scope;
//   3. every enabled probe already passed (the adaptation is the last mile,
//      never a way to skip a red probe);
//   4. the task has not exhausted its own automatic budget.
//
// Anything else — one `src/` path, one config, one doc, one new test file —
// falls straight back to the historical hard block.

/** How many test-only adaptations one task may receive automatically. */
export const AUTO_TEST_SCOPE_LIMIT = 3

/** An EXISTING unit-test file under `tests/`, and nothing else. */
const EXISTING_SPEC = /^tests\/(?:[^/]+\/)*[^/]+\.(?:spec|test)\.tsx?$/

/** True when `path` is shaped like one existing unit-test file. */
export function isExistingSpecPath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  // `[^/]+` alone would accept `tests/../src/x.spec.ts`; a path with a `..`
  // segment is never an existing test inside the workspace.
  if (normalized.split('/').includes('..')) return false
  return EXISTING_SPEC.test(normalized)
}

export type AutoTestScopeDecision =
  | { readonly ok: true; readonly paths: readonly string[]; readonly index: number }
  | { readonly ok: false; readonly reason: string }

/**
 * Decide whether one out-of-scope set is exactly the narrow test adaptation.
 *
 * Pure except for the `git cat-file` proof that every file existed at the base
 * commit; the caller owns the probe verdict it passes in.
 */
export async function decideAutoTestScope(input: {
  readonly cwd: string
  readonly task: GuardTask
  readonly tasks: readonly GuardTask[]
  readonly paths: readonly string[]
  readonly baseCommit?: string
  readonly probesAllPass: boolean
}): Promise<AutoTestScopeDecision> {
  const paths = [...new Set(input.paths.map(normalizeScopePath))]
  if (paths.length === 0) return { ok: false, reason: '没有越界文件' }
  if (!input.probesAllPass) return { ok: false, reason: '探针未全部通过' }
  const count = input.task.autoScopeApprovedCount ?? 0
  if (count >= AUTO_TEST_SCOPE_LIMIT) {
    return { ok: false, reason: `本任务自动放行已达 ${AUTO_TEST_SCOPE_LIMIT} 次` }
  }
  if (input.baseCommit === undefined || input.baseCommit === '') {
    return { ok: false, reason: '没有基线提交，无法证明测试文件既存' }
  }
  for (const path of paths) {
    // Same safe-path predicate every other scope decision uses: relative,
    // non-empty, no `..`, no absolute/drive root. Kept BEFORE the shape test so
    // a crafted `tests/../…` never reaches the filesystem or git.
    // Widened on purpose: `isSafeScopePath` is a type predicate, and on a
    // `string` it narrows the false branch to `never` (which the lint treats as
    // an invalid template value).
    const unknownPath: unknown = path
    if (!isSafeScopePath(unknownPath)) return { ok: false, reason: `${String(unknownPath)} 不是安全的相对路径` }
    if (!isExistingSpecPath(path)) return { ok: false, reason: `${path} 不是 tests/ 下的既有单测文件` }
    if (isSensitivePath(path) || isBroadScopePath(path)) return { ok: false, reason: `${path} 属于敏感或整仓路径` }
    if (await blobAt(input.cwd, input.baseCommit, path) === 'absent') {
      return { ok: false, reason: `${path} 不在基线提交中（新建文件不是适配）` }
    }
    // It must still BE there: deleting an existing test is not an adaptation,
    // and `git rev-parse <base>:<path>` alone would happily approve the delete.
    // `lstat`: a symlink swapped in for the spec must not become a write window
    // (the audit's `stat` used to follow it and answer "regular file").
    const present = await lstat(join(input.cwd, path))
      .then(info => info.isFile() && !info.isSymbolicLink())
      .catch(() => false)
    if (!present) return { ok: false, reason: `${path} 已被删除，删除既有测试不是适配` }
    const owner = input.tasks.find(item => item.id !== input.task.id && pathInScope(path, item.scope))
    if (owner !== undefined) return { ok: false, reason: `${path} 落在任务 ${owner.id} 的 scope 内` }
  }
  return { ok: true, paths, index: count + 1 }
}

/**
 * Write the approved audit record `requests/scope-auto-<taskId>-<n>.json`.
 *
 * The file is the human-auditable half of the decision; the same request id is
 * appended to `state.jsonl` by the caller. A task id that is not a safe label
 * never becomes a path segment.
 */
export async function writeAutoTestScopeAudit(
  store: GuardStore,
  taskId: string,
  decision: Extract<AutoTestScopeDecision, { ok: true }>,
): Promise<ScopeChangeRequest> {
  if (!SAFE_ID.test(taskId)) throw new Error('task id is not a safe audit file label')
  const dir = join(store.root, 'requests')
  await mkdir(dir, { recursive: true })
  const at = Date.now()
  const request: ScopeChangeRequest = {
    version: GUARD_SCHEMA_VERSION,
    id: `auto-${taskId}-${decision.index}`,
    taskId,
    requestedBy: 'main',
    reason: 'enforce 模式下 tests/ 既有单测的窄口径适配（探针全过、未触及他人 scope）',
    addedPaths: [...decision.paths],
    evidenceIds: [],
    requiresHuman: false,
    status: 'approved',
    decidedBy: 'auto',
    decisionNote: '自动放行：仅 tests/ 既有单测文件；探针全过；未触及他人 scope',
    createdAt: at,
    decidedAt: at,
  }
  await writeFile(join(dir, `scope-auto-${taskId}-${decision.index}.json`), `${JSON.stringify(request, null, 2)}\n`, 'utf8')
  return request
}

/** Apply an approved test adaptation onto the task's declared scope. */
export function applyAutoTestScope(
  state: GuardState,
  taskId: string,
  decision: Extract<AutoTestScopeDecision, { ok: true }>,
): GuardState {
  return {
    ...state,
    tasks: state.tasks.map(task => task.id === taskId
      ? {
        ...task,
        scope: [...new Set([...task.scope, ...decision.paths])],
        autoScopeApprovedCount: decision.index,
      }
      : task),
    updatedAt: Date.now(),
  }
}

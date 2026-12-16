/**
 * Creation of one supervisor run: turn a frozen goal card into the on-disk
 * ledger that the dialog's second step reports progress for.
 *
 * This module only prepares files; it never creates a session, attaches a
 * guard or touches git. Session creation happens afterwards, and the mount
 * callback re-reads `run.json` by run id.
 *
 * Preparing the same explicit run id twice is a supported retry: the ledger is
 * rewritten from the latest card so a dialog that changed its task table never
 * starts a session against a stale one. Only a run that is already mounted
 * (`phase: running`, or `sessionId` present) refuses to be overwritten.
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { access, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import {
  isTaskKindOf,
  SUPERVISED_HANDOFF_TASK_KINDS,
  type SupervisedHandoffTaskKind,
} from '../../shared/redline-action-card'
import { carrierContentFingerprint } from '../../shared/redline-carrier'
import { parseGuardTier, type GuardTier } from '../../shared/redline-guard-tier'
import { splitTaskRow } from '../../shared/redline-supervisor'
import { GUARD_SCHEMA_VERSION } from './schema'
import { HOST_BOOT_ID } from './boot'
import type {
  EnforcementMode,
  EvaluatorRoute,
  GateSpec,
  GuardEvent,
  GuardState,
  GuardTask,
  ModelRoute,
  ProbeDef,
  RunMeta,
  TaskProbeFile,
  VisualEvidenceConfig,
  WorktreeMode,
} from './schema'
import { isDshCreatedWorktree, isSafeBaseBranchRef } from '../dsh-worktree'
import type { DshCreatedWorktree } from '../dsh-worktree'
import { buildRunId, isAcceptableNewRunId, sanitizeRefSegment } from './run-id'
import {
  guardDirRelOf, isStorageMode, locateRunRoot, pluginDataRunsRoot, readRunMetaAt, runDirLabel, runRootFor,
  WORKSPACE_IGNORED_EXCLUDE,
} from './run-location'
import type { StorageMode } from './run-location'
import { createRunWorktree, dirtyHashes, excludeRunWorktreeRoot, existingGuardBranches, gitCommonDir, hasGit, headCommit, normalizeScopePath, repoFacts } from './git'
import { isBroadScopePath, isSafeScopePath } from './scope'
import { shellishProbeArg } from './probes'
import { resolveGateDeclarations } from './gates'
import { REDLINE_DATA_DIR_NAME } from '../../shared/redline-paths'
import { GuardStore } from './store'
import { landCarryIn, readCarryInPlan, writeCarryInPlan, type CarryInEntry } from './carry-in'
import {
  cardPlanProblemsOf,
  carryInEntryConflictProblemsOf,
  carryInShapeProblemsOf,
  isProbeRequirementProblem,
  type CardPlanTaskView,
} from '../../shared/redline-card-plan'
import { carryInLandingReportOf, carryInSourceProblemsOf, caseInsensitiveFileSystemAt } from '../card-lint'

export interface PrepareRunInput {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  /** Task table: `ID | title | acceptance;acceptance[ | scope,scope[ | dependsOn,dependsOn]]`. */
  readonly tasks: string
  readonly parallel?: number
  readonly enforcement?: EnforcementMode
  readonly milestoneEvery?: number
  /** Optional per-task scope map; merged with the table's fourth field. */
  readonly scopes?: Readonly<Record<string, readonly string[]>>
  /** Probe definitions, typically built from the confirmed command list. */
  readonly probes?: readonly ProbeDef[]
  /**
   * Optional run-level product-scenario acceptance gates.
   *
   * Validated and canonicalized before the first write: an unknown probe, a
   * duplicate id or an ambiguous command refuses the run instead of producing a
   * ledger whose matrix can never be satisfied.
   */
  readonly gates?: readonly GateSpec[]
  /** Optional per-task gates; keys must name tasks in {@link tasks}. */
  readonly taskGates?: Readonly<Record<string, readonly GateSpec[]>>
  /** Project-level compile/smoke command used before a task is marked DONE. */
  readonly smokeCommand?: { readonly cmd: string; readonly args: readonly string[]; readonly timeoutMs?: number }
  /** Optional explicit run id (used when the dialog retries step two). */
  readonly runId?: string
  /**
   * The harness home from `dshHomePath()`. Its presence is what makes a new run
   * plugin-owned (`plugin-data`) instead of writing into the workspace.
   */
  readonly dshHome?: string
  /**
   * Force a layout. `plugin-data` needs {@link dshHome}; omitting both keeps the
   * historical `docs/guard` layout so an old composition keeps working.
   */
  readonly storageMode?: StorageMode
  /** Work in an isolated worktree on its own branch when the workspace is a repo; no extra DSH workspace is created. */
  readonly worktree?: boolean
  /** Which worktree provider owns the checkout (`docs/23` §4.2 item 4). */
  readonly worktreeMode?: WorktreeMode
  /**
   * Base branch/commit the checkout is created from. Validated before any
   * write, because it is passed to git and would otherwise become argument
   * injection.
   */
  readonly worktreeFrom?: string
  /**
   * The caller already probed the host's `worktrees` service. Used ONLY to pick
   * the default mode when {@link worktreeMode} is not explicit.
   */
  readonly dshWorktreeAvailable?: boolean
  /** Optional dedicated evaluator model route; defaults to the session's main model. */
  readonly evaluator?: EvaluatorRoute
  /** Evaluator route tried when the primary judge cannot answer. */
  readonly evaluatorFallback?: ModelRoute
  /** Execution route the human chose for this run (record only; the session owns the live value). */
  readonly executor?: ModelRoute
  /** Execution route to switch to when the primary executor cannot run. */
  readonly executorFallback?: ModelRoute
  /** Observation-only visual witness configuration. */
  readonly visual?: VisualEvidenceConfig
  /**
   * 护栏档位，写进 `run.json`。这个入口只建 L2 全托管运行，所以缺省就是
   * `supervised`；显式给值时必须合法——非法值不静默降级成 `none`（那正好是这次
   * 升级要消灭的失败模式）。
   */
  readonly guardTier?: GuardTier
  /**
   * 显式「引入既有产物」（`docs/26` R1/B1/B4）：把来源文件只读复制到运行目录。
   *
   * 落点会自动并入该任务的 scope：否则运行期它既不可提交、也不在写域里，
   * 「落地」就成了一个半成品。来源与落点的合法性在第一次写盘之前校验。
   */
  readonly carryIn?: readonly CarryInEntry[]
  /**
   * 卡片显式声明的任务类型：`{ 任务ID: behavior|refactor|docs }`。
   *
   * 为什么走侧信道而不是表的第六列：四列表的每一列都有唯一语义，加一列会让
   * 所有既有行的解析都变（第五列是依赖，第六列就得连带定义），而 `kind` 是**卡片
   * 内容**而不是表格语法。这里缺省的键不进台账、也不进冻结哈希，所以一张没写
   * kind 的卡与改动前逐字相同（`taskKindSeedOf` + `guardHashOf`）。
   *
   * 缺省（没有这个对象，或某条任务不在里面）= behavior。
   */
  readonly taskKinds?: Readonly<Record<string, SupervisedHandoffTaskKind>>
}

/**
 * Canonical text of the per-task kinds that were EXPLICITLY declared.
 *
 * `kind` is card content, so it must be able to change the frozen hash — but the
 * four-column task table has no kind column (see `parseSupervisorTable`), and a
 * card that never wrote the field must keep byte-identical hashes and ledgers.
 * This function is that bridge: no declared kind at all yields `''`, which
 * {@link guardHashOf} then omits from the seed entirely, so a ledger written
 * before `kind` existed still verifies against its old `goalHash`.
 *
 * Undeclared tasks are NOT defaulted in here on purpose: defaulting would add
 * `T2=behavior` to every card and change a hash nobody edited.
 */
export function taskKindSeedOf(tasks: readonly Pick<GuardTask, 'id' | 'kind'>[]): string {
  return tasks
    .filter(task => task.kind !== undefined)
    .map((task) => {
      const kind: string = String(task.kind)
      return task.id + '=' + kind
    })
    .join(',')
}

/**
 * Canonical text of the confirmed probe definitions, one group per task.
 *
 * 探针定义（id、命令/判据、开关、权重）是卡片内容：`probes/<任务>.json` 里的
 * `confirmedAt` 是时钟，绝不进种子；这里只拼发车时确认过的那份定义，所以同一张
 * 卡无论何时重算都是同一个字符串。
 *
 * 一组都没有时返回空串，{@link guardHashOf} 会把它整个省掉 —— 没有探针的卡、以及
 * 这次改动之前写下的老台账，冻结哈希逐字不变。
 */
export function probeSeedOf(
  groups: readonly { readonly taskId: string; readonly probes: readonly ProbeDef[] }[],
): string {
  return groups
    .filter(group => group.probes.length > 0)
    .map(group => group.taskId + ':' + group.probes.map(probe => JSON.stringify({
      id: probe.id,
      weight: probe.weight,
      enabled: probe.enabled,
      spec: probe.spec,
      ...(probe.timeoutMs === undefined ? {} : { timeoutMs: probe.timeoutMs }),
    })).join('|'))
    .join('\n')
}

/**
 * Canonical hash over the frozen goal card and task table.
 *
 * `kinds` is the {@link taskKindSeedOf} text and `probes` is the
 * {@link probeSeedOf} text. Each is folded in ONLY when it is non-empty, so every
 * hash computed before that field existed stays exactly the same string — a
 * frozen card is never retroactively「tampered with」by a later change. Nothing
 * but card content enters the seed: no run id, no clock.
 */
export function guardHashOf(seed: {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly tasks: string
  readonly kinds?: string
  readonly probes?: string
}): string {
  return carrierContentFingerprint(JSON.stringify({
    goal: seed.goal.trim(),
    acceptance: seed.acceptance.trim(),
    discipline: seed.discipline.trim(),
    tasks: seed.tasks,
    ...(seed.kinds === undefined || seed.kinds === '' ? {} : { kinds: seed.kinds }),
    ...(seed.probes === undefined || seed.probes === '' ? {} : { probes: seed.probes }),
    planPath: '',
    planHash: '',
  }))
}

export interface PreparedRun {
  readonly runId: string
  readonly root: string
  /** Where the ledger lives; the mount and the audit read this instead of guessing. */
  readonly storageMode: StorageMode
  /** Path label the model may be shown (`docs/guard/<id>`, `.guard/runs/<id>` or absolute). */
  readonly label: string
  readonly files: readonly string[]
  /** Set when the run works in its own `<cwd>/.guard/worktrees/<run-id>` checkout. */
  readonly worktreePath?: string
  /** How the checkout is provisioned; absent keeps the historical meaning (`plugin`). */
  readonly worktreeMode?: WorktreeMode
  /** True while the host worktree is registered but not created yet. */
  readonly worktreePending?: boolean
  /** Branch the host worktree will be created on (`guard/<run-id>`). */
  readonly worktreeBranch?: string
  /** Base branch the host worktree was requested from. */
  readonly worktreeFrom?: string
}

const TASK_LINE = /^([A-Za-z][A-Za-z0-9_-]*)\s*\|\s*(.+)$/

function splitAcceptance(raw: string): string[] {
  return raw.split(/[;；]\s*/).map(item => item.trim()).filter(item => item !== '')
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,，、]\s*/)
    .map(item => item.trim().replace(/^`+|`+$/g, '').trim())
    .filter(item => item !== '')
}

const NO_DEP_SENTINEL = /^(?:-+|—|–|none|n\/a|null|无|无依赖|\(无\)|（无）)$/i

function splitDependsOn(raw: string): string[] {
  const items = splitList(raw)
  if (items.length === 1 && NO_DEP_SENTINEL.test(items[0] ?? '')) return []
  return items
}

type ParsedSupervisorTable =
  | {
    readonly ok: true
    readonly tasks: GuardTask[]
    /** True when at least one row explicitly provided column 5 (even `-` / empty). */
    readonly explicitDependsOn: boolean
  }
  | {
    readonly ok: false
    readonly reason: string
  }

function parseSupervisorTable(
  input: string,
  scopes: Readonly<Record<string, readonly string[]>> = {},
): ParsedSupervisorTable {
  const tasks: GuardTask[] = []
  const ids = new Set<string>()
  const pendingDeps: { readonly lineNo: number; readonly taskId: string; readonly dep: string }[] = []
  let explicitDependsOn = false
  const rawLines = input.split(/\r?\n/)
  for (let index = 0; index < rawLines.length; index += 1) {
    const lineNo = index + 1
    const line = (rawLines[index] ?? '').trim()
    if (line === '') continue
    const match = TASK_LINE.exec(line)
    if (match === null) {
      return { ok: false, reason: `第 ${lineNo} 行格式无效（需以任务 ID 开头，如 T1 | 标题 | 验收 | scope）：${line.slice(0, 48)}` }
    }
    const id = match[1]
    if (id === '' || ids.has(id)) {
      return { ok: false, reason: `第 ${lineNo} 行任务 ID「${id}」重复或为空` }
    }
    const rest = match[2]
    // Quote-aware: an acceptance cell may carry `-run "A|B"`, and a plain split
    // would shift the scope into the dependency column and reject the row.
    const parts = splitTaskRow(rest)
    const title = parts[0] ?? ''
    if (title === '') {
      return { ok: false, reason: `第 ${lineNo} 行（${id}）缺少任务标题` }
    }
    ids.add(id)
    const acceptance = splitAcceptance(parts[1] ?? '完成本任务并提交证据')
    const tableScope = parts.length > 2 ? splitList(parts[2] ?? '') : []
    if (parts.length > 3) explicitDependsOn = true
    const dependsOn = parts.length > 3 ? splitDependsOn(parts[3] ?? '') : []
    const mappedScope = scopes[id] ?? []
    // The table's inline scope column is how the dialog actually declares scope,
    // so it needs the same rules as the programmatic map: relative only, no `..`,
    // and never a blanket grant that would equal "no scope" everywhere else. The
    // stored form is NORMALIZED, because the matcher compares it against
    // worktree-relative paths: `././src/a.ts` would never match `src/a.ts`.
    const mergedScope = [...new Set([...tableScope, ...mappedScope].map(normalizeScopePath))]
    for (const entry of mergedScope) {
      if (!isSafeScopePath(entry) || isBroadScopePath(entry) || entry.length > 300) {
        return {
          ok: false,
          reason: `第 ${lineNo} 行（${id}）的 scope 路径「${entry}」不合法（需为工作区内相对路径，不能含 .. 或全局通配符）`,
        }
      }
    }
    for (const dep of dependsOn) {
      if (dep === id) return { ok: false, reason: `第 ${lineNo} 行（${id}）不能依赖自身` }
      pendingDeps.push({ lineNo, taskId: id, dep })
    }
    tasks.push({
      id,
      title,
      status: 'TODO',
      scope: mergedScope,
      dependsOn,
      acceptance: acceptance.length === 0 ? ['完成本任务并提交证据'] : acceptance,
      probes: [],
      requiredProbes: [],
      probeResults: {},
      evidence: [],
      attempts: [],
      scopeApprovedCount: 0,
      baselineDirty: {},
    })
  }
  if (tasks.length === 0) return { ok: false, reason: '任务表为空' }
  for (const item of pendingDeps) {
    if (!ids.has(item.dep)) {
      return { ok: false, reason: `第 ${item.lineNo} 行（${item.taskId}）的依赖「${item.dep}」不在任务表中` }
    }
  }
  // A cycle (T1 → T2 → T1) never becomes startable, so the run would deadlock on
  // its first turn after the session already exists. Refuse it up front.
  if (hasDependencyCycle(tasks)) return { ok: false, reason: '任务依赖存在环路（cycle）' }
  return { ok: true, tasks, explicitDependsOn }
}

/**
 * Parse the task table; `null` means the table cannot be trusted.
 *
 * Columns: `ID | title | acceptance;acceptance | scope,scope | dependsOn,dependsOn`.
 * Dependencies must name tasks that exist in the same table.
 *
 * ── 为什么这张表本轮**不**扩一列 `kind`（有意为之） ────────────────────────
 * 表格是「运维格式」，每一列都有唯一语义；再加一列会让所有既有行、所有既有解析
 * 和所有既有卡片都处在「缺第 N 列」的状态里。`kind` 是**卡片内容**（作者对任务
 * 性质的一句声明），不是表格语法，所以它走 `PrepareRunInput.taskKinds` 这条与
 * `scopes` 对称的侧信道，缺列/缺键一律按 behavior —— 这是设计，不是遗漏。
 */
export function parseSupervisorTasks(
  input: string,
  scopes: Readonly<Record<string, readonly string[]>> = {},
): GuardTask[] | null {
  const parsed = parseSupervisorTable(input, scopes)
  return parsed.ok ? parsed.tasks : null
}

/** True when following `dependsOn` from any task returns to itself. */
function hasDependencyCycle(tasks: readonly GuardTask[]): boolean {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const state = new Map<string, 'visiting' | 'done'>()
  const walk = (id: string): boolean => {
    const mark = state.get(id)
    if (mark === 'done') return false
    if (mark === 'visiting') return true
    state.set(id, 'visiting')
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (walk(dep)) return true
    }
    state.set(id, 'done')
    return false
  }
  return tasks.some(task => walk(task.id))
}

/**
 * The free-form notes skeleton seeded for every task.
 *
 * There is no completion-declaration ritual any more: the plugin decides
 * acceptance deterministically from probes, scope and evidence files, so notes
 * are for the human and for the next session's context — not a machine trigger.
 */
function notesSkeleton(task: GuardTask): string {
  const lines = [
    `# ${task.id} · ${task.title}`,
    '',
    '- 状态：TODO',
    `- 允许改动：${task.scope.length === 0 ? '（未声明）' : task.scope.map(path => `\`${path}\``).join('、')}`,
    '- 验收：',
    ...task.acceptance.map(item => `  - ${item}`),
    '',
    '## 记录（自由格式）',
    '',
    '- 做了什么：',
    '- 证据路径：',
    '- 未解决的问题：',
    '',
  ]
  return lines.join('\n')
}

function clampParallel(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1
  return Math.min(10, Math.max(1, Math.trunc(value)))
}

async function existingRunIds(root: string): Promise<Set<string>> {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new Set()
    throw error
  }
}

/** 一个池子里最多看这么多条目：plugin data 是所有工作区共用的，可能积累几年。 */
const MAX_POOL_ENTRIES = 400

/**
 * 某个池子**两层**目录名（`docs/26` §十九 G9）。
 *
 * 为什么是两层：DSH 原生工作树池的目录名是 `<宿主的 namePrefix>` + 我们请求的名字，而我们
 * 请求的名字就是 `guard/<runId>`。于是同一轮运行可能出现在
 * `.agents/worktrees/guard/<runId>`（前缀为空），也可能在
 * `.agents/worktrees/dsh-guard/<runId>`（宿主默认前缀），取决于宿主的命名约定 ——
 * 这不是我们能假设的事实，所以两层都收。
 */
async function nestedRunIds(root: string): Promise<Set<string>> {
  const ids = new Set<string>()
  const first = await existingRunIds(root)
  for (const name of first) {
    ids.add(name)
    for (const nested of await existingRunIds(join(root, name))) ids.add(nested)
    if (ids.size >= MAX_POOL_ENTRIES) break
  }
  return ids
}

export interface TakenRunIdsInput {
  readonly cwd: string
  /** Harness home; `null` simply means "no plugin-data pool to read". */
  readonly home: string | null
  /** True only for a real repository: the branch probe spawns git. */
  readonly gitRepo: boolean
}

/**
 * 一个 run id 的六个占用来源，**全部小写归一**（`docs/26` §十九 G9–G10）。
 *
 * 为什么放在一个函数里：查重是一件事，六处来源各写一遍就是六个会漂移的副本 ——
 * 事实已经证明过一次（DSH 原生池曾经整个漏掉，于是同一天同主题的第二次运行会撞上
 * 第一次的工作树目录）。
 *
 * 归一在这里而不是在使用处：`docs/26` §十九 要求「查重前全部小写归一」，而这里正是
 * 「占用集合」的唯一产地，归一放在源头，下游（`buildRunId`）再做一次防御性归一。
 */
export async function collectTakenRunIds(input: TakenRunIdsInput): Promise<Set<string>> {
  const ids = new Set<string>()
  const add = (names: Iterable<string>): void => {
    for (const name of names) {
      const id = name.trim().toLowerCase()
      if (id !== '') ids.add(id)
    }
  }
  add(await existingRunIds(join(input.cwd, 'docs', 'guard')))          // 历史布局
  add(await existingRunIds(join(input.cwd, '.guard', 'runs')))         // workspace-ignored
  if (input.home !== null) add(await existingRunIds(pluginDataRunsRoot(input.home))) // 插件数据（跨工作区共用）
  add(await existingRunIds(join(input.cwd, '.guard', 'worktrees')))    // 插件自建工作树
  add(await existingRunIds(join(input.cwd, '.agents', 'worktrees', 'guard'))) // DSH 原生池（无前缀）
  add(await nestedRunIds(join(input.cwd, '.agents', 'worktrees')))     // DSH 原生池（宿主前缀变体）
  if (input.gitRepo) add(await existingGuardBranches(input.cwd))       // `guard/<runId>` 分支
  return ids
}

/**
 * One prepare at a time per workspace.
 *
 * Two dialog retries that resolve to the same run id (a double click, or the
 * second step racing its own retry) must not interleave their ledger writes and
 * leave half of one card on disk.
 */
const PREPARE_TAIL = new Map<string, Promise<void>>()

async function withPrepareLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = PREPARE_TAIL.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const chained = previous.then(() => gate)
  PREPARE_TAIL.set(key, chained)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (PREPARE_TAIL.get(key) === chained) PREPARE_TAIL.delete(key)
  }
}

function prepareLockKey(cwd: string): string {
  const normalized = resolve(cwd).replace(/\/+$/, '')
  try {
    const native = (realpathSync as unknown as { native?: (p: string) => string }).native
    const real = typeof native === 'function' ? native(normalized) : realpathSync(normalized)
    return real.replace(/\/+$/, '')
  } catch {
    return normalized
  }
}

/** One non-empty string, or `undefined` — the shape frozen ledger fields use. */
function frozenText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * The branch this checkout is STARTED from, frozen into the ledger.
 *
 * An explicit `worktreeFrom` wins; without one the answer is the SOURCE
 * checkout's HEAD branch, read through the module's only git-fact reader
 * (`repoFacts`), never a second parser. A detached HEAD, an unborn branch or a
 * non-repository answer no branch at all, and the key stays absent — `''` and
 * `'HEAD'` are not branch names and must never be frozen.
 *
 * A retry of the same run keeps what an earlier prepare already froze: this is a
 * fact about where the run came from, not about where the repository points now.
 */
async function originBranchOf(
  cwd: string,
  requestedFrom: string | undefined,
  prior: string | undefined,
  isGit: boolean,
): Promise<string | undefined> {
  if (prior !== undefined) return prior
  if (requestedFrom !== undefined) return requestedFrom
  if (!isGit) return undefined
  return frozenText((await repoFacts(cwd).catch(() => null))?.branch)
}

/** Prepare the run directory. Throws a plain Error with a user-readable message. */
/**
 * 预检指纹与此刻的来源字节是否仍然一致（F33）。
 *
 * 只在调用方**给了**指纹时才判：老载荷（没有这个字段）保持历史行为 —— 那时的
 * 「来源没被改过」由 `writeCarryInPlan` 在写计划那一刻锁定，保护的是准备发车到
 * 落地这一段，不会因为缺少预检指纹就拒绝发车。
 */
async function staleCarryInDigestProblemsOf(entries: readonly CarryInEntry[]): Promise<string[]> {
  const problems: string[] = []
  for (const entry of entries) {
    if (entry.sha256 === undefined) continue
    const bytes = await readFile(entry.from).catch(() => null)
    if (bytes === null) {
      problems.push(`引入来源「${entry.from}」读不出来，无法确认它还是预检时的那份内容`)
      continue
    }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual === entry.sha256) continue
    problems.push(
      `引入来源「${entry.from}」在预检之后被改动过（预检 ${entry.sha256.slice(0, 8)} / 现在 ${actual.slice(0, 8)}）：`
      + '发车只认人确认过的那份内容，请重新预检再发车',
    )
  }
  return problems
}

export async function prepareGuardRun(cwd: string, input: PrepareRunInput): Promise<PreparedRun> {
  return await withPrepareLock(prepareLockKey(cwd), async () => await prepareGuardRunLocked(cwd, input))
}

async function prepareGuardRunLocked(cwd: string, input: PrepareRunInput): Promise<PreparedRun> {
  const goal = input.goal.trim()
  const acceptance = input.acceptance.trim()
  const discipline = input.discipline.trim()
  if (goal === '') throw new Error('goal is empty')
  // A base ref is handed to git, so an unvalidated value would be argument
  // injection. Refuse it before ANY directory or ledger is written, and keep
  // the offending value in the message so the dialog can show what to fix.
  const requestedFrom: unknown = input.worktreeFrom
  if (requestedFrom !== undefined && !isSafeBaseBranchRef(requestedFrom)) {
    // A rejected value is `never` after the guard's type predicate, so the
    // offending text is re-derived from the un-narrowed value.
    const shown = typeof requestedFrom === 'string' ? requestedFrom : JSON.stringify(requestedFrom)
    throw new Error(`worktree base branch is invalid: ${shown}`)
  }
  const parsedTable = parseSupervisorTable(input.tasks, input.scopes)
  if (!parsedTable.ok) throw new Error(`task table is invalid: ${parsedTable.reason}`)
  // 引入声明在**第一次写盘之前**校验并并入写域：写域里没有它，文件落地后既不能
  // 进受控提交，也不受 scope 保护；形状不合法则整张卡根本不发车（docs/26 B3）。
  const carryInEntries = input.carryIn ?? []
  if (carryInEntries.length > 0) {
    const taskIds = new Set(parsedTable.tasks.map(task => task.id))
    const orphan = carryInEntries.find(entry => !taskIds.has(entry.taskId))
    if (orphan !== undefined) {
      throw new Error(`carryIn is invalid: 引入声明的任务「${orphan.taskId}」不在任务表中`)
    }
    // 形状校验只有**一份**（`shared/redline-card-plan`）：把每条声明挂回它自己的
    // 任务再把任务交给它，于是“落点重复”这类规则不必在这里再复制一遍（过去复制
    // 过，而且已经漂移：副本里没有重复落点判定）。
    // 大小写语义跟着唯一的事实来源走（与下面那次冲突判定、与落地入口同一个来源）：
    // 在忽略大小写的运行目录里，同一任务声明的 `scripts/A.mjs` 与 `scripts/a.mjs`
    // 是同一个文件。只在冲突判定那边传这个选项是不够的 —— 冲突判定跳过同一任务的
    // 配对，这一对只能由形状校验拦住（F25）。
    const views: CardPlanTaskView[] = parsedTable.tasks.map(task => ({
      id: task.id,
      scope: task.scope,
      carryIn: carryInEntries
        .filter(entry => entry.taskId === task.id)
        .map(entry => ({ from: entry.from, path: entry.path })),
    }))
    // 「运行目录的文件名比较是否忽略大小写」只取一次：形状校验与下面的冲突判定说的是
    // 同一件事，取两遍就会漂移成一个放行一个拒绝。
    //
    // 为什么探的是 `cwd` 而不是 `runCwd`：这两道门必须在**任何写盘之前**判完（F19），
    // 而运行目录（新建的工作树）要到后面才被创建 —— 那一刻它还不存在，探不到任何
    // 东西。`runCwd = worktreePath ?? cwd`，所以「工作树还没建」时它就是
    // `cwd`；两种工作树模式（plugin / dsh）都在**同一个卷**上建树（dsh 模式的宿主
    // 也一样，它把工作树放在运行目录的同一磁盘上），因此用发起检出 `cwd` 的大小写
    // 语义代理运行目录是成立的。已知边界：跨卷建树或运行目录下再挂一个语义不同的
    // 嵌套挂载点时，这个代理不成立（`docs/26` §十三 记录在案）。
    const caseInsensitive = (await caseInsensitiveFileSystemAt(cwd)).caseInsensitive
    const shapeProblems = views.flatMap(view => carryInShapeProblemsOf(view, { caseInsensitive }))
    if (shapeProblems.length > 0) {
      throw new Error(`carryIn is invalid: ${shapeProblems.map(problem => problem.message).join('; ')}`)
    }
    // 条目**之间**的冲突（同一个落点不同来源、`a` 与 `a/b` 互为祖先）必须在发车前
    // 判完：`worktreeMode:'dsh'` 这里只写 `carry-in.json`、不落地，冲突若留到
    // `finalizeDshWorktreeRun` 才由落地入口发现，宿主已经建好工作树与分支了 ——
    // 零写入但失败得太晚（F19）。判定只有一份纯函数，落地入口调的也是它。
    const conflictProblems = carryInEntryConflictProblemsOf(carryInEntries, { caseInsensitive })
    if (conflictProblems.length > 0) {
      throw new Error(`carryIn is invalid: ${conflictProblems.map(problem => problem.message).join('; ')}`)
    }
    // 来源可读性在**建工作树之前**证明：否则一次失败的落地会留下一个建了一半的
    // 运行目录和一条 `guard/<runId>` 分支（`carry-in` 只在复制前才失败）。
    // 判定只有一份实现（`host/card-lint`）：CLI、卡片预检、发车预检与这里的结论
    // 不可能再互相矛盾。
    const sourceProblems = await carryInSourceProblemsOf(views)
    if (sourceProblems.length > 0) {
      throw new Error(`carryIn is invalid: ${sourceProblems.map(problem => problem.message).join('; ')}`)
    }
    // 预检带回来的来源指纹（F33）：人看到的是那次预检时的字节，所以这一刻必须
    // 还是同一份。不一致就在**任何写盘之前**停下 —— 否则落地的是谁都没看过的那份
    // 内容，而且要到检出建好之后才会被发现。
    const stale = await staleCarryInDigestProblemsOf(carryInEntries)
    if (stale.length > 0) {
      throw new Error(`carryIn is invalid: ${stale.join('; ')}`)
    }
  }
  const carryInByTask = new Map<string, string[]>()
  for (const entry of carryInEntries) {
    const list = carryInByTask.get(entry.taskId) ?? []
    list.push(normalizeScopePath(entry.path))
    carryInByTask.set(entry.taskId, list)
  }
  // 卡片声明的任务类型（R1）：在**第一次写盘之前**校验，非法就不发车。
  // 侧信道里点名的任务必须在表里真实存在 —— 一条拼错任务的声明如果被静默丢掉，
  // 那条任务就会静默退回 behavior，等于作者以为自己声明过、系统当没看见。
  const kindEntries = Object.entries(input.taskKinds ?? {})
  if (kindEntries.length > 0) {
    const known = new Set(parsedTable.tasks.map(task => task.id))
    for (const [taskId, kind] of kindEntries) {
      if (!known.has(taskId)) {
        throw new Error(`task kind is invalid: 声明的任务「${taskId}」不在任务表中`)
      }
      if (!isTaskKindOf(kind)) {
        throw new Error(
          `task kind is invalid: 任务「${taskId}」的 kind「${String(kind)}」不是合法值（`
          + `${SUPERVISED_HANDOFF_TASK_KINDS.join(' / ')}）`,
        )
      }
    }
  }
  const tasksWithCarryIn: GuardTask[] = parsedTable.tasks.map((task) => {
    const extra = carryInByTask.get(task.id) ?? []
    const kind = input.taskKinds?.[task.id]
    const scoped = extra.length === 0 ? task : { ...task, scope: [...new Set([...task.scope, ...extra])] }
    return kind === undefined ? scoped : { ...scoped, kind }
  })
  const parallel = clampParallel(input.parallel)
  // In sequential mode (parallel=1), a four-column table with no explicit
  // dependency column describes an ordered milestone pipeline: chain each row
  // on the previous task so a blocked earlier milestone cannot be silently
  // bypassed. Explicit column 5 (including `-`) or parallel>1 stays verbatim.
  const tasks: GuardTask[] = parallel === 1 && !parsedTable.explicitDependsOn
    ? tasksWithCarryIn.map((task, index) => {
      const previous = index > 0 ? tasksWithCarryIn.at(index - 1) : undefined
      return previous === undefined ? task : { ...task, dependsOn: [previous.id] }
    })
    : tasksWithCarryIn
  const routeOf = (raw: ModelRoute | undefined): ModelRoute | undefined => {
    if (raw === undefined) return undefined
    const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
    const model = typeof raw.model === 'string' ? raw.model.trim() : ''
    const effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : ''
    if (provider === '' || model === '') throw new Error('model route is invalid')
    return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
  }

  // ── 落盘入口的最后一关（review-1 P2-2） ────────────────────────────────
  // `refactor / experiment 至少一条探针` 过去只在卡片 schema、自检 CLI 与发车预检
  // 三个门口判，而这里是**唯一写台账**的地方：一次手写的 prepare 就能冻结一份零探针
  // 的 refactor 台账，之后 `TASKS.md`、下发给执行会话的任务清单与导航还会照着「至少
  // 一条探针证明」印。判定只有一份（`cardPlanProblemsOf`），这里只把它的「必须探针
  // 却没探针」问题变成拒绝（问题码表也只有一份），文案原样透传 —— 与 CLI 逐字相同，
  // 不另写一句；新增一类 kind 时这里不需要再改。
  const probeRequirementProblems = cardPlanProblemsOf(
    tasks,
    (input.probes ?? []).map(probe => ({ taskId: probe.taskId, command: probe.id })),
  ).filter(isProbeRequirementProblem)
  if (probeRequirementProblems.length > 0) {
    throw new Error(probeRequirementProblems.map(problem => problem.message).join('；'))
  }
  const evaluatorFallback = routeOf(input.evaluatorFallback)
  const executor = routeOf(input.executor)
  const executorFallback = routeOf(input.executorFallback)
  const visualRoute = routeOf(input.visual?.route)
  const visualFallback = routeOf(input.visual?.fallback)
  const visual: VisualEvidenceConfig | undefined = input.visual?.enabled === true
    ? {
      enabled: true,
      ...(visualRoute === undefined ? {} : { route: visualRoute }),
      ...(visualFallback === undefined ? {} : { fallback: visualFallback }),
    }
    : undefined
  let evaluator: EvaluatorRoute | undefined
  if (input.evaluator !== undefined) {
    const provider = typeof input.evaluator.provider === 'string' ? input.evaluator.provider.trim() : ''
    const model = typeof input.evaluator.model === 'string' ? input.evaluator.model.trim() : ''
    const reasoningEffort = typeof input.evaluator.reasoningEffort === 'string'
      ? input.evaluator.reasoningEffort.trim()
      : ''
    if (provider === '' || model === '') throw new Error('evaluator model is invalid')
    evaluator = {
      provider,
      model,
      ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    }
  }

  // Where this ledger belongs. A caller that received a harness home gets the
  // plugin-owned layout by default; without one (a pure unit test, or a
  // composition that predates `dshHomePath`) the historical `docs/guard` layout
  // is kept, which is also the only place an existing old ledger can be.
  const requestedHome = input.dshHome === undefined || input.dshHome.trim() === ''
    ? null
    : input.dshHome.trim()
  // The harness home is the PARENT of our data directory. A caller that handed us
  // `…/dsh-context-redline` itself would silently create a nested copy, so the
  // only accepted spelling is asserted here, against the single name constant
  // (`docs/02` §6, namespace-contract face 7).
  if (requestedHome !== null && basename(requestedHome) === REDLINE_DATA_DIR_NAME) {
    throw new Error('dshHome must be the harness home, not the plugin data directory')
  }
  const requestedMode: StorageMode = input.storageMode ?? (requestedHome === null ? 'legacy-docs' : 'plugin-data')
  if (!isStorageMode(requestedMode)) throw new Error('storage mode is invalid')
  if (requestedMode === 'plugin-data' && requestedHome === null) {
    throw new Error('storing a run in plugin data needs the harness home')
  }
  const gitRepo = await hasGit(cwd)
  // 一个 run id 的六个占用来源只有一个产地（`collectTakenRunIds`）：新铸的 id 绝不
  // 与磁盘上的台账、工作树目录或 `guard/*` 分支撞名。查重前的归一也在那里做。
  const taken = await collectTakenRunIds({ cwd, home: requestedHome, gitRepo })
  let runId: string
  if (input.runId !== undefined && input.runId !== '') {
    const candidate = input.runId.trim()
    // 手工/外部传入的新 id 与铸造出来的 id 走同一套硬门槛：路径三段都能用它，
    // Windows 保留设备名（`CON`/`LPT9`…）绝不允许变成台账目录。
    if (!isAcceptableNewRunId(candidate)) throw new Error('run id is invalid')
    runId = candidate
  } else {
    runId = buildRunId(new Date(), goal.split(/\r?\n/).find(line => line.trim() !== '') ?? goal, taken)
  }

  const probeMap = new Map<string, ProbeDef[]>()
  for (const probe of input.probes ?? []) {
    // A probe for an unknown task would be dropped silently and the task would
    // then pass on the evaluator alone. Refuse the run instead of losing a gate.
    if (!tasks.some(task => task.id === probe.taskId)) {
      throw new Error(`probe ${probe.id} names unknown task ${probe.taskId}`)
    }
    if (probe.spec.kind === 'command') {
      // The dialog splits the line on whitespace, so a shell-shaped argument is
      // always a misunderstanding: it would be passed through literally and the
      // probe would fail forever with no explanation in the ledger.
      const shellish = shellishProbeArg(probe.spec.args)
      if (shellish !== null) {
        throw new Error(
          `probe ${probe.id} argument ${JSON.stringify(shellish)} needs a shell: `
          + 'arguments are split on whitespace and run without a shell, so quotes, pipes and '
          + 'redirection are passed through literally. Drop the quotes, or wrap the command in a script.',
        )
      }
    }
    const list = probeMap.get(probe.taskId) ?? []
    list.push(probe)
    probeMap.set(probe.taskId, list)
  }

  // The optional product-scenario matrix is validated and canonicalized here,
  // BEFORE the first directory or ledger write. A declaration that names an
  // unknown probe, repeats an id or matches two probes is refused outright:
  // a ledger whose gates can never be satisfied would look like a failing run
  // forever instead of a card that needs one fix.
  const gateDeclarations = resolveGateDeclarations(tasks, input.probes ?? [], {
    ...(input.gates === undefined ? {} : { gates: input.gates }),
    ...(input.taskGates === undefined ? {} : { taskGates: input.taskGates }),
  })

  const wantWorktree = input.worktree === true && gitRepo && (await headCommit(cwd)) !== null
  // Effective provider (`docs/23` §4.2 item 4). An explicit `'dsh'` is only
  // satisfiable with a plugin-data ledger: the checkout does not exist yet, so
  // there is no checkout-local place to park the run. An explicit `'plugin'`
  // stays the historical behaviour. Without a choice, the host service's
  // availability decides, and anything else falls back to `plugin`.
  let worktreeMode: WorktreeMode | undefined
  if (wantWorktree) {
    if (input.worktreeMode === 'plugin') worktreeMode = 'plugin'
    else if (input.worktreeMode === 'dsh') {
      if (requestedMode !== 'plugin-data') throw new Error('dsh worktree requires plugin-data storage')
      worktreeMode = 'dsh'
    } else {
      worktreeMode = input.dshWorktreeAvailable === true && requestedMode === 'plugin-data' ? 'dsh' : 'plugin'
    }
  }
  const dshWorktree = worktreeMode === 'dsh'
  const worktreeDir = join(cwd, '.guard', 'worktrees', runId)
  // Check both checkout roots BEFORE touching git or creating any directory:
  // one run id may live in at most one checkout mode, and a running/completed
  // run must never be overwritten or forked into a second ledger.
  //
  // A ledger that already exists keeps ITS OWN layout: re-preparing the same run
  // id must never leave an old `docs/guard` copy behind while starting a second
  // plugin-data one.
  const sourceLocation = await locateRunRoot({ cwd, runId, home: requestedHome, workspace: cwd })
  // Probed even when this call does NOT want a worktree: a ledger left in one is
  // what refuses the opposite mode, so dual ledgers can never form.
  const worktreeLocation = await locateRunRoot({ cwd: worktreeDir, runId, home: requestedHome, workspace: worktreeDir })
  const sourceExisting = sourceLocation === null ? null : await new GuardStore(sourceLocation.root).readMeta()
  const worktreeExisting = worktreeLocation === null ? null : await new GuardStore(worktreeLocation.root).readMeta()
  for (const meta of [sourceExisting, worktreeExisting]) {
    if (meta !== null && (meta.phase === 'running' || meta.phase === 'completed' || meta.sessionId !== undefined)) {
      throw new Error('run already exists')
    }
  }
  // A plugin-data ledger is deliberately outside both checkouts, so it is never
  // a "main workspace" or "worktree" conflict; only an in-workspace copy is.
  if (wantWorktree && sourceLocation !== null && sourceLocation.mode !== 'plugin-data') {
    throw new Error('run already exists in the main workspace')
  }
  if (!wantWorktree && worktreeLocation !== null && worktreeLocation.mode !== 'plugin-data') {
    throw new Error('run already exists in a worktree')
  }
  // `'dsh'` never looks at `.guard/worktrees`, so a ledger left there is exactly
  // the "opposite mode" this run id must not be forked from.
  if (dshWorktree && worktreeLocation !== null && worktreeLocation.mode !== 'plugin-data') {
    throw new Error('run already exists in a worktree')
  }

  let worktreePath: string | undefined
  // `'dsh'` mode touches NOTHING in the source checkout: no `.guard/worktrees`,
  // no `.git/info/exclude` line and no git worktree — the host owns all three,
  // and its result arrives through `finalizeDshWorktreeRun`. `runCwd` stays the
  // source project because the checkout does not exist yet.
  if (wantWorktree && !dshWorktree) {
    worktreePath = worktreeDir
    // Write local-only ignore BEFORE creating `.guard/worktrees` so the main
    // checkout never briefly reports `.guard/` as untracked and no tracked
    // `.gitignore` in the user's repository has to change.
    await excludeRunWorktreeRoot(cwd, '.guard')
    let mounted = true
    try { await access(join(worktreePath, '.git')) } catch { mounted = false }
    if (!mounted) {
      await mkdir(join(cwd, '.guard', 'worktrees'), { recursive: true })
      // The base branch the human picked in the dialog. `undefined` keeps the
      // historical `HEAD` exactly; the value was validated before any write.
      await createRunWorktree(cwd, worktreePath, `guard/${runId}`, input.worktreeFrom)
    }
  }
  // Runs work in the worktree when they have one. The ledger itself lives
  // wherever its storage mode says: plugin data, `.guard/runs` of the checkout
  // the run operates in, or the historical `docs/guard` layout there.
  const runCwd = worktreePath ?? cwd
  const mode: StorageMode = sourceLocation?.mode ?? worktreeLocation?.mode ?? requestedMode
  const { root } = runRootFor({ cwd: runCwd, runId, mode, home: requestedHome })
  // Plugin data is shared by every workspace, so the same id can already belong
  // to ANOTHER project. Refuse instead of overwriting its ledger.
  const rootTaken = await readRunMetaAt(root)
  if (rootTaken !== null && sourceLocation?.root !== root && worktreeLocation?.root !== root
    && typeof rootTaken.workspace === 'string' && rootTaken.workspace !== '' && rootTaken.workspace !== runCwd) {
    throw new Error('run already exists for another workspace')
  }
  if (mode === 'workspace-ignored' && await hasGit(runCwd)) {
    // Local-only ignore, never a tracked .gitignore: the workspace copy must be
    // invisible to `git status` from the first byte on disk.
    await excludeRunWorktreeRoot(runCwd, WORKSPACE_IGNORED_EXCLUDE)
  }
  await mkdir(root, { recursive: true })
  const store = new GuardStore(root)
  // A `'dsh'` run has no `.guard/worktrees` ledger to read: its only ledger is
  // the one `sourceExisting` found, so a retry must keep ITS `createdAt`.
  const existing = wantWorktree && !dshWorktree ? worktreeExisting : sourceExisting

  // The run's own ledger, when this call is a RETRY: a frozen origin branch must
  // survive it. `existing` is only the run record, so the ledger itself is read.
  const existingLedgerRoot = wantWorktree && !dshWorktree ? worktreeLocation?.root : sourceLocation?.root
  const priorOriginBranch = existingLedgerRoot === undefined
    ? undefined
    : frozenText((await new GuardStore(existingLedgerRoot).readState().catch(() => null))?.worktree.originBranch)
  const originBranch = wantWorktree
    ? await originBranchOf(cwd, frozenText(requestedFrom), priorOriginBranch, gitRepo)
    : undefined

  const now = Date.now()
  // One baseline for the whole run, taken before any task touches the tree: a
  // file that was already dirty when the run started must never be blamed on a
  // task, and the model's own first-turn writes must never enter the baseline.
  // The ledger's own churn never counts as the task's work; with a plugin-data
  // ledger there is nothing inside the checkout to exclude at all.
  // In `'dsh'` mode this is the SOURCE checkout's dirt (the host checkout does
  // not exist yet). That is only a placeholder: `finalizeDshWorktreeRun`
  // recomputes it inside the new checkout, so no source dirt is ever blamed on
  // a task working in a fresh tree.
  const baselineDirty = await dirtyHashes(runCwd, guardDirRelOf(mode, runId))
  // 引入的产物在**基线快照之后**落地：它因此算“本任务带来的改动”，完工时能按
  // 声明路径进受控提交（若在基线之前落地，它会被当成“发车前就脏的”文件而永远
  // 留在未跟踪状态）。`'dsh'` 模式的运行目录此刻还不存在——宿主稍后创建——所以
  // 只记下计划，由 `finalizeDshWorktreeRun` 在检出就绪后真正复制。
  if (carryInEntries.length > 0) {
    if (dshWorktree) await writeCarryInPlan(root, carryInEntries)
    else await landCarryIn({ runCwd, ledgerRoot: root, entries: carryInEntries })
  }
  const baselineEntries = Object.keys(baselineDirty).length
  // Keep small baselines mirrored onto each task for backwards compatibility
  // with legacy readers; store large baselines only once on `state.baselineDirty`
  // so multi-task ledgers do not duplicate thousands of entries per task.
  const perTaskBaseline = baselineEntries <= 50 ? baselineDirty : {}
  const skeletons = new Map<string, string>()
  const stateTasks: GuardTask[] = tasks.map((task) => {
    const probes = probeMap.get(task.id) ?? []
    const shaped: GuardTask = {
      ...task,
      probes: probes.map(probe => probe.id),
      requiredProbes: probes.map(probe => probe.id),
      ...(gateDeclarations.taskGates[task.id] === undefined ? {} : { gates: gateDeclarations.taskGates[task.id] }),
      baselineDirty: perTaskBaseline,
    }
    skeletons.set(task.id, notesSkeleton(shaped))
    return shaped
  })

  // 探针定义也属于卡片内容：发车时把这份定义折进冻结哈希，审计时再与磁盘上读到的
  // `probes/<任务>.json` 逐字对账。没有探针的卡种子是空串、整个不折进种子，哈希与
  // 改动前逐字相同（老台账也读不到这个字段）。
  const probeSeed = probeSeedOf(stateTasks.map(task => ({ taskId: task.id, probes: probeMap.get(task.id) ?? [] })))

  const state = {
    version: GUARD_SCHEMA_VERSION,
    runId,
    goal,
    acceptance,
    discipline,
    goalHash: guardHashOf({
      goal,
      acceptance,
      discipline,
      tasks: input.tasks,
      kinds: taskKindSeedOf(stateTasks),
      ...(probeSeed === '' ? {} : { probes: probeSeed }),
    }),
    // Check ④ re-folds the same seed, so the raw table it hashed is stored once.
    taskTable: input.tasks,
    ...(probeSeed === '' ? {} : { probeSeed }),
    tasks: stateTasks,
    ...(gateDeclarations.gates.length === 0 ? {} : { gates: gateDeclarations.gates }),
    activeTaskIds: [],
    parallel,
    enforcement: input.enforcement ?? 'warn-only',
    worktree: dshWorktree
      ? {
        enabled: true,
        mode: 'dsh' as const,
        pending: true,
        branch: `guard/${runId}`,
        ...(input.worktreeFrom === undefined ? {} : { from: input.worktreeFrom }),
        ...(originBranch === undefined ? {} : { originBranch }),
      }
      : worktreePath === undefined
        ? { enabled: false }
        : {
          enabled: true,
          path: worktreePath,
          branch: `guard/${runId}`,
          // Only present when the human actually picked a base branch, so the
          // legacy ledger shape stays byte-for-byte identical otherwise.
          ...(input.worktreeFrom === undefined ? {} : { from: input.worktreeFrom }),
          // Where this checkout really came from: explicit `from`, else the
          // source HEAD branch at this instant. Frozen, so a retry keeps it.
          ...(originBranch === undefined ? {} : { originBranch }),
        },
    ...(input.smokeCommand === undefined ? {} : { smokeCommand: input.smokeCommand }),
    ...(evaluator === undefined ? {} : { evaluator }),
    ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
    ...(executor === undefined ? {} : { executor }),
    ...(executorFallback === undefined ? {} : { executorFallback }),
    ...(visual === undefined ? {} : { visual }),
    milestoneEvery: Math.max(1, Math.trunc(input.milestoneEvery ?? 3)),
    ...(baselineEntries === 0 ? {} : { baselineDirty }),
    status: 'active' as const,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }

  const created: GuardEvent = { type: 'run.created', at: now, runId, goalHash: state.goalHash }
  await store.update(state, [created])

  // 重新证明一次，而不是信类型标注：RPC 的调用参数在运行期仍是 unknown，
  // 一个非法的档位必须让建台失败，不能悄悄落成 L0。
  const parsedTier = parseGuardTier(input.guardTier ?? 'supervised')
  if (!parsedTier.ok) throw new TypeError(parsedTier.message)
  const meta: RunMeta = {
    version: GUARD_SCHEMA_VERSION,
    runId,
    guardTier: parsedTier.tier,
    storageMode: mode,
    // Only the globally shared layout needs an owner: a docs/guard or
    // .guard/runs ledger already sits inside the one checkout that may read it,
    // and recording an owner there would break relocating it into a worktree.
    ...(mode === 'plugin-data' ? { workspace: runCwd } : {}),
    ...(dshWorktree
      ? { sourceWorkspace: cwd, worktreeMode: 'dsh' as const, worktreePending: true }
      : {}),
    epoch: (existing?.epoch ?? 0) + 1,
    bootId: HOST_BOOT_ID,
    goalHash: state.goalHash,
    phase: 'ready',
    setup: { goal: false, anchors: false, guard: false, firstMessage: false },
    mirror: { mode: 'auto' },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await store.writeMeta(meta)

  await pruneStaleTaskArtifacts(root, stateTasks.map(task => task.id))

  const files: string[] = ['tasks.json', 'state.jsonl', 'run.json', 'TASKS.md']
  for (const task of stateTasks) {
    const notes = store.notesPath(task.id)
    await mkdir(join(root, 'tasks', task.id, 'evidence'), { recursive: true })
    await writeFileSafe(notes, skeletons.get(task.id) ?? notesSkeleton(task))
    files.push(`tasks/${task.id}/notes.md`)

    const probes = probeMap.get(task.id) ?? []
    const probeFile: TaskProbeFile = {
      version: GUARD_SCHEMA_VERSION,
      taskId: task.id,
      confirmedAt: now,
      probes,
    }
    await store.writeProbeFile(task.id, probeFile)
    files.push(`probes/${task.id}.json`)
  }

  await mkdir(join(root, 'review'), { recursive: true })
  await mkdir(join(root, 'final-regression'), { recursive: true })
  await mkdir(join(root, 'logs'), { recursive: true })
  await writeFileSafe(join(root, 'logs', '.gitignore'), '*\n!.gitignore\n')
  files.push('logs/.gitignore')

  return {
    runId,
    root,
    storageMode: mode,
    label: runDirLabel(mode, root, runId),
    files,
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(dshWorktree
      ? {
        worktreeMode: 'dsh' as const,
        worktreePending: true,
        worktreeBranch: `guard/${runId}`,
        ...(input.worktreeFrom === undefined ? {} : { worktreeFrom: input.worktreeFrom }),
      }
      : {}),
  }
}

export interface FinalizeDshWorktreeInput {
  readonly home: string | null
  readonly runId: string
  readonly created: DshCreatedWorktree
  readonly now?: number
}

/**
 * The path a ledger records as its owner: the repository root once `finalize` has
 * run (`sourceWorkspace`), and the SOURCE directory before it (`workspace`).
 *
 * `''` means "this record claims no owner" — every ledger that is not
 * `plugin-data` is written that way (`prepareGuardRun` only records `workspace`
 * in the plugin-owned layout, because only that layout is shared by every
 * project), and a `run.json` from a build before that field existed looks the
 * same. Callers must not read `''` as "mine"; they must read it as "unproved",
 * and decide with the layout instead.
 */
function ledgerOwnerOf(meta: RunMeta): string {
  const source = meta.sourceWorkspace
  if (typeof source === 'string' && source !== '') return source
  const workspace = meta.workspace
  return typeof workspace === 'string' && workspace !== '' ? workspace : ''
}

/**
 * True only when `owner` and `checkout` are provably one git REPOSITORY.
 *
 * Plugin data is ONE directory shared by every project, so a same-named run of
 * another checkout is not this run, and the only honest question is "is this the
 * same repository" — never "the same directory" (`docs/23` §1.2 R4): a live
 * session may sit in a subdirectory of the project or in another linked
 * checkout, and `finalize` has already rewritten both path fields to the host's
 * spellings.
 *
 * `git rev-parse --git-common-dir` is the same positive proof `ownedByRepoOf`
 * and `checkoutUsability` use: the main checkout and every linked worktree of
 * one repository share ONE common directory, and two unrelated repositories
 * never do. Either side answering `null` (not a git checkout, git missing, a
 * directory that has since been deleted) is "not proved" — an ownership claim
 * needs proof, never a guess.
 */
async function sameRepositoryOf(owner: string, checkout: string): Promise<boolean> {
  if (owner === '' || checkout === '') return false
  const own = await gitCommonDir(owner)
  if (own === null) return false
  const other = await gitCommonDir(checkout)
  if (other === null) return false
  return own === other
}

/**
 * True when two spellings are the same directory.
 *
 * A ledger records what the caller's `cwd` was; macOS answers `/var/…` from
 * `mkdtemp` and `/private/var/…` from git, and either side may be reached through
 * a symlink, so a literal comparison would call one directory two. Anything that
 * cannot be resolved is "not the same", never a thrown error.
 */
async function sameDirectory(recorded: string, expected: string): Promise<boolean> {
  if (recorded === '' || expected === '') return false
  if (recorded === expected) return true
  try {
    return await realpath(recorded) === await realpath(expected)
  } catch {
    return false
  }
}

/**
 * True only when the plugin-data ledger's recorded owner is this workspace:
 * **the same repository, or the same NON-GIT directory**.
 *
 * Plugin data is one directory shared by every workspace, so the write gate has
 * to answer "does this record belong to the caller". {@link sameRepositoryOf} is
 * the positive proof for a git project — but it is not the only legal shape:
 * `prepareGuardRun` happily prepares a run for a PLAIN directory (`worktree:false`
 * needs no git, and `storageMode:'plugin-data'` needs only a `dshHome`), and that
 * layout is the historical `docs/guard`'s own wording: a run in a project that is
 * not a repository at all. There `meta.workspace` IS the directory, and it is the
 * only ownership proof the record can offer.
 *
 * `git rev-parse --git-common-dir` answers `null` for any non-git directory, so
 * asking {@link sameRepositoryOf} alone answered `false` for BOTH ends being
 * plain directories and made `markSetupFailed` refuse every non-git project: the
 * `setup-failed` diagnosis could never be written and `run.json.phase` stalled at
 * `ready` while the caller reported a lost error. So the fallback is exactly one
 * step wide, and it stays fail-closed:
 *
 *   · `owner === ''` or `cwd === ''`      → `false` (no proof at all)
 *   · both ends are NOT git checkouts     → the same directory
 *   · one end git, the other not          → `false` (a mixed pair proves nothing,
 *                                            and it is how a cross-layout write
 *                                            would slip through a looser rule)
 *   · otherwise                           → {@link sameRepositoryOf}
 */
async function sameWorkspaceOwnerOf(owner: string, cwd: string): Promise<boolean> {
  if (owner === '' || cwd === '') return false
  const own = await gitCommonDir(owner)
  const other = await gitCommonDir(cwd)
  if (own === null && other === null) return await sameDirectory(owner, cwd)
  return own !== null && other !== null && own === other
}

/**
 * Point a prepared `'dsh'` run at the checkout the host really created.
 *
 * This is the ONLY place the four host fields are trusted, and the only place a
 * DSH run's baseline is decided: the checkout is brand new, so whatever was
 * dirty in the source repository must not become "pre-existing work" here.
 * Recomputing it is what keeps the first task's scope audit honest.
 *
 * Idempotent on purpose: `control.start` retries, and a retry after the worktree
 * already exists must not fail. The event is appended again (the ledger is
 * append-only), and the baseline is recomputed from the same clean checkout.
 */
export async function finalizeDshWorktreeRun(input: FinalizeDshWorktreeInput): Promise<{ readonly root: string }> {
  if (!isDshCreatedWorktree(input.created)) throw new Error('created worktree is invalid')
  const located = await locateRunRoot({ cwd: input.created.repositoryRoot, runId: input.runId, home: input.home })
  if (located === null) throw new Error('supervisor run is missing for this workspace')
  const store = new GuardStore(located.root)
  const state = await store.readState()
  if (state === null || state.runId !== input.runId) throw new Error('supervisor run is missing for this workspace')
  const meta = await store.readMeta()
  if (meta === null || meta.runId !== input.runId) throw new Error('supervisor run is missing for this workspace')
  // Only a run that asked for a DSH checkout may be finalized by the host's
  // result; a plugin-mode ledger pointed at some other checkout would silently
  // move the run (and its scope audit) somewhere it never agreed to work.
  if (state.worktree.mode !== 'dsh') throw new Error('supervisor run was not prepared for a dsh worktree')

  // ── Ownership BEFORE any write ───────────────────────────────────────────
  // `locateRunRoot` is called above WITHOUT a `workspace`, and that is not an
  // oversight: this run's own `workspace` may still name the SOURCE directory
  // (the crash window between `worktrees.create` and this call), or the checkout
  // whose subtree the session sat in. Neither spelling equals
  // `created.repositoryRoot`, so a directory comparison would refuse the very
  // write-back this function exists for.
  //
  // The price of that freedom is that a same-named ledger of ANOTHER project in
  // the shared plugin-data directory is found too. Writing it here was a real
  // cross-repository corruption: the other run's `workspace`/`sourceWorkspace`
  // were moved onto THIS checkout and its append-only `state.jsonl` gained a
  // `worktree.created` it never created. So ownership is proved from the ledger
  // itself, before the first byte is written.
  //
  // A ledger that records no owner can only be trusted when it is NOT in plugin
  // data: the two in-workspace layouts are rooted at the repository the caller
  // named, so the file's own location is the proof (and historical ledgers there
  // never recorded one).
  const owner = ledgerOwnerOf(meta)
  const owned = owner === ''
    ? located.mode !== 'plugin-data'
    : await sameRepositoryOf(owner, input.created.repositoryRoot)
  if (!owned) {
    throw new Error(`the ledger ${input.runId} belongs to another repository; refusing to finalize it`)
  }

  const at = input.now ?? Date.now()
  const from = state.worktree.from
  // A MOVE, not a recomputation: the branch this run came from was frozen at
  // prepare, and finalize is only learning where the host put the checkout.
  const originBranch = frozenText(state.worktree.originBranch)
  // `'dsh'` 模式的运行目录到这里才真正存在（`docs/26` R2/B4）：把发车前记下的
  // 引入计划落到新检出里。基线已在上面算完，所以这些文件属于任务自己的改动。
  //
  // 幂等：`control.start` 会重试，重试时计划已经是 `landed:true`。再落地一次会覆盖
  // 任务在这之后对同一文件的修改（引入只做新增，绝不覆盖），也会让这些文件重新进入
  // 重算的基线。所以只有 `landed === false` 才落地。
  const carryInPlan = await readCarryInPlan(store.root)
  const carryInPaths = new Set(carryInPlan === null
    ? []
    : carryInPlan.entries.map(entry => normalizeScopePath(entry.path)))
  // The clean checkout is the truth: `''` excludes nothing, because there is no
  // ledger inside it.
  //
  // 这些落点是**本任务自己的改动**，不是“发车前就脏的文件”：重试时它们已经在检出
  // 里，`dirtyHashes` 会把它们算进基线，完工提交于是不再把引入算作本任务的产出。
  // 无论本次是否落地都要剔除（所以是**先**过滤、**后**落地）。
  const baselineDirty: Record<string, string> = Object.fromEntries(
    Object.entries(await dirtyHashes(input.created.path, '')).filter(([path]) => !carryInPaths.has(path)),
  )
  if (carryInPlan !== null && !carryInPlan.landed && carryInPlan.entries.length > 0) {
    await landCarryIn({ runCwd: input.created.path, ledgerRoot: store.root, entries: carryInPlan.entries })
  }
  const baselineEntries = Object.keys(baselineDirty).length
  const perTaskBaseline = baselineEntries <= 50 ? baselineDirty : {}
  const { baselineDirty: _previousBaseline, ...stateWithoutBaseline } = state
  const nextState: GuardState = {
    ...stateWithoutBaseline,
    tasks: state.tasks.map(task => ({ ...task, baselineDirty: perTaskBaseline })),
    ...(baselineEntries === 0 ? {} : { baselineDirty }),
    worktree: {
      enabled: true,
      mode: 'dsh',
      pending: false,
      path: input.created.path,
      branch: input.created.branch,
      baseCommit: input.created.baseCommit,
      repositoryRoot: input.created.repositoryRoot,
      ...(from === undefined ? {} : { from }),
      ...(originBranch === undefined ? {} : { originBranch }),
    },
    updatedAt: at,
  }
  const created: GuardEvent = {
    type: 'worktree.created',
    at,
    mode: 'dsh',
    path: input.created.path,
    branch: input.created.branch,
    baseCommit: input.created.baseCommit,
    repositoryRoot: input.created.repositoryRoot,
  }
  await store.update(nextState, [created])
  const nextMeta: RunMeta = {
    ...meta,
    workspace: input.created.path,
    sourceWorkspace: input.created.repositoryRoot,
    worktreeMode: 'dsh',
    worktreePending: false,
    setup: { ...meta.setup, worktree: true },
    updatedAt: at,
  }
  await store.writeMeta(nextMeta)
  return { root: located.root }
}

/**
 * Drop task/probe artifacts that the rewritten card no longer names.
 *
 * Preparing the same run id twice is a supported retry; without this, a task the
 * operator deleted would keep a stale `tasks/<ID>/` and `probes/<ID>.json`
 * behind, and the next mount would see probes for a task that no longer exists.
 */
async function pruneStaleTaskArtifacts(root: string, keep: readonly string[]): Promise<void> {
  const allowed = new Set(keep)
  for (const dir of ['tasks', 'probes']) {
    let entries: string[] = []
    try { entries = await readdir(join(root, dir)) } catch { continue }
    for (const entry of entries) {
      const id = dir === 'tasks' ? entry : entry.replace(/\.json$/, '')
      if (allowed.has(id)) continue
      await rm(join(root, dir, entry), { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function writeFileSafe(path: string, data: string): Promise<void> {
  await writeFile(path, data, 'utf8')
}

/** `guard/<run-id>/<task>` with both segments normalized for ref safety. */
export function checkpointRefOf(runId: string, taskId: string): string {
  return `guard/${sanitizeRefSegment(runId, 50)}/${sanitizeRefSegment(taskId)}`
}

/**
 * Record that the run's first message actually reached the session.
 *
 * `run.json.setup.firstMessage` stayed `false` forever, so the card could not
 * tell an armed run from one whose first task never arrived.
 */
/**
 * The store of an existing run, whichever layout holds it.
 *
 * Callers outside this module (the channel) write to a run they already mounted,
 * but they hold no root: resolving it here keeps a plugin-data run writable
 * after a restart. A missing ledger keeps the historical path, so the caller's
 * own read/write still answers "missing" exactly as before.
 *
 * The ownership gate is the same one {@link markSetupFailed} applies, and for
 * the same reason: plugin data is ONE directory shared by every project, while
 * `locateRunRoot({ workspace: cwd })` is a DIRECTORY comparison whose
 * {@link ownedBy} answers "yes" for a ledger that records no workspace at all
 * (a build before that field existed, or a hand edit). Without this gate those
 * two shapes made `recordActiveExecutor` and `markFirstMessageDelivered` write
 * into another repository's same-named run.
 *
 * Outside plugin data the ledger's own path is the ownership proof — the two
 * in-workspace layouts live under the directory this caller named and never
 * recorded a workspace — so only the shared layout is asked. A ledger that
 * cannot prove it belongs here falls back to the historical path, where every
 * subsequent read answers "missing" and the caller becomes a no-op: nothing is
 * written, and nothing is created.
 */
async function runStoreFor(cwd: string, runId: string, home?: string | null): Promise<GuardStore> {
  const located = await locateRunRoot({ cwd, runId, home, workspace: cwd })
  const historical = (): GuardStore => new GuardStore(join(cwd, 'docs', 'guard', runId))
  if (located === null) return historical()
  if (located.mode !== 'plugin-data') return new GuardStore(located.root)
  const store = new GuardStore(located.root)
  // A vanished or unreadable `run.json` (the TOCTOU window) proves nothing
  // either, so it lands on the same read-only answer.
  const meta = await store.readMeta()
  const owner = meta === null ? '' : ledgerOwnerOf(meta)
  if (owner === '' || !await sameWorkspaceOwnerOf(owner, cwd)) return historical()
  return store
}

/**
 * Record the route the anchored session actually runs on.
 *
 * The human's chosen execution model belongs to the session (DSH owns it); the
 * ledger keeps a copy so a later switch is visible and auditable. `executor` is
 * the frozen choice from the dialog, `activeExecutor` the route in force now.
 */
export async function recordActiveExecutor(cwd: string, runId: string, route: ModelRoute, home?: string | null): Promise<void> {
  const store = await runStoreFor(cwd, runId, home)
  // Under the store lock: a first turn racing the cold-start read must not erase
  // whatever the other writer just recorded.
  await store.mutate(current => (
    current.activeExecutor?.provider === route.provider
      && current.activeExecutor.model === route.model
      && current.activeExecutor.reasoningEffort === route.reasoningEffort
      ? current
      : { ...current, activeExecutor: route, updatedAt: Date.now() }
  ))
}

export async function markFirstMessageDelivered(cwd: string, runId: string, home?: string | null): Promise<void> {
  const store = await runStoreFor(cwd, runId, home)
  // Mutate the LATEST meta under the store lock: this call races the first turn's
  // `syncMirror`, and a blind write from a stale snapshot erased the mirror
  // identity (or this very marker) depending on who finished last.
  await store.updateMeta(meta => meta.setup.firstMessage
    ? null
    : { ...meta, setup: { ...meta.setup, firstMessage: true }, updatedAt: Date.now() })
}

/**
 * Mark a prepared-but-unmounted run as failed so the caller can report why.
 *
 * The answer is `true` only when the record was really rewritten. `false` means
 * the ledger was not there any more: the caller located it (to decide whether the
 * phase may be relabelled), and `run.json` vanished before this write — the
 * classic TOCTOU window. Returning nothing made that indistinguishable from a
 * completed write, and a caller that equated "did not throw" with "recorded"
 * reported a diagnosis that was never written. A caller that only needs the side
 * effect can ignore the value; a caller that REPORTS what happened cannot.
 *
 * `false` also answers the OTHER way this write must not land: the located
 * ledger belongs to another workspace (see {@link sameWorkspaceOwnerOf}). That is
 * the same defect class `finalizeDshWorktreeRun` refuses before writing — a
 * same-named run in the shared plugin-data directory — and closing only the
 * finalize path would leave this write as the way in: `locateRunRoot` with
 * `workspace: cwd` is a DIRECTORY comparison, and it answers "yes" for a ledger
 * that records no workspace at all (the two in-workspace layouts never do, and
 * neither does a `run.json` from a build before that field existed). Somebody
 * else's run would then be relabelled `setup-failed` with an appended
 * `setup.failed` event.
 *
 * "Another workspace" is one repository OR one non-git directory, never anything
 * looser: a run may legitimately be prepared for a plain directory (no git, no
 * worktree), and {@link sameRepositoryOf} alone made that shape unwritable.
 */
export async function markSetupFailed(
  cwd: string,
  runId: string,
  step: 'goal' | 'anchors' | 'guard' | 'firstMessage' | 'worktree',
  message: string,
  home?: string | null,
): Promise<boolean> {
  // The layout matters here, so this locates directly instead of `runStoreFor`:
  // an ownerless ledger is trustworthy only when it is NOT the shared layout.
  const located = await locateRunRoot({ cwd, runId, home, workspace: cwd })
  const store = new GuardStore(located?.root ?? join(cwd, 'docs', 'guard', runId))
  const meta = await store.readMeta()
  if (meta === null) return false
  const owner = ledgerOwnerOf(meta)
  if (located?.mode === 'plugin-data'
    && (owner === '' || !await sameWorkspaceOwnerOf(owner, cwd))) {
    return false
  }
  // Outside plugin data the ledger's own path is the ownership proof (it lives
  // under the directory this caller named), and a located plugin-data ledger that
  // records an owner proved it above. Everything else keeps the historical path
  // below, which cannot resurrect a missing record: `updateMeta` answers `null`
  // when `run.json` is gone.
  const updated = await store.updateMeta(meta => ({
    ...meta,
    phase: 'setup-failed',
    setup: { ...meta.setup, failedStep: step, errorMessage: message.slice(0, 500) },
    updatedAt: Date.now(),
  }))
  if (updated === null) return false
  await store.appendEvents([{ type: 'setup.failed', at: Date.now(), step, message: message.slice(0, 500) }])
  return true
}

/**
 * 建检出**之前**的引入落点预判（F3）。
 *
 * `finalizeDshWorktreeRun` 里的落地是最终判定，但它在检出建好之后才跑：一条注定
 * 被拒的引入会把一个 752 MB 的检出、一次依赖预热和一整轮预检一起浪费掉（2026-12-09
 * 实测）。这里用**同一份**判定（`card-lint` 的 `carryInLandingReportOf`，与自检 CLI、
 * 卡片预检共用）在建树前先问一次，红了就一个字节都不建。
 *
 * 返回 `null` 表示「可以继续」；字符串是给人看的拒绝原因。
 */
export async function carryInLandingRefusalOf(input: {
  readonly sourceCwd: string
  readonly runId: string
  readonly home?: string | null
  /**
   * 这次发车真正的基线引用（`worktreeFrom`）。缺省 `HEAD`。
   *
   * 不给它就会重演「预检看 HEAD、建树看分支」的错位（F32）：判的必须是同一棵树。
   */
  readonly baseRef?: string
}): Promise<string | null> {
  const located = await locateRunRoot({ cwd: input.sourceCwd, runId: input.runId, home: input.home })
  if (located === null) return null
  const plan = await readCarryInPlan(located.root)
  // 已经落地过（重试 / 恢复）就不再判：那时落点里的文件是本任务自己的产出，
  // 再问一次基线只会把「我们自己刚写的文件」说成冲突。
  if (plan === null || plan.landed || plan.entries.length === 0) return null
  // 大小写语义在这一步也要跟着运行目录走：落地那一刻 `destinationOf` 用的就是
  // 它，两处不一致会让「这里放行、那里拒绝」再次出现。
  const caseFacts = await caseInsensitiveFileSystemAt(input.sourceCwd)
  const report = await carryInLandingReportOf({
    baseCwd: input.sourceCwd,
    tasks: plan.entries.map(entry => ({
      id: entry.taskId,
      scope: [] as readonly string[],
      carryIn: [{ from: entry.from, path: entry.path }],
    })),
    ...(input.baseRef === undefined || input.baseRef.trim() === '' ? {} : { baseRef: input.baseRef.trim() }),
    caseInsensitive: caseFacts.caseInsensitive,
  })
  if (report.problems.length === 0) return null
  return report.problems.map(problem => problem.message).join('；')
}

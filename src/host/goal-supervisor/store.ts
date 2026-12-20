/**
 * Durable storage for one supervisor run.
 *
 * `tasks.json` is replaced atomically (same-directory temp file + rename) so a
 * crash never leaves a half-written ledger; `state.jsonl` is append-only; and
 * `TASKS.md` is regenerated from the ledger on every commit — never parsed.
 *
 * All writes for a run go through one in-process lock, so the sequence
 * "write tasks.json → append state.jsonl → render TASKS.md" cannot interleave
 * with another writer in the same process.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { judgeRecordLabel } from './schema'
import type { GuardEvent, GuardState, RunMeta, TaskProbeFile } from './schema'
import { taskKindNoteOf } from '../../shared/redline-card-plan'
import { gateMatrixLine, gateMatrixOf } from './gates'
import { ledgerKey, publishLedgerState } from './live-ledger'

const TASKS_FILE = 'tasks.json'
const EVENTS_FILE = 'state.jsonl'
const META_FILE = 'run.json'
const RENDERED_FILE = 'TASKS.md'

/** Serializes async operations; a rejected task does not poison the chain. */
export class SerialLock {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release: () => void = () => {}
    this.tail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }
}

/** Write `data` through a temp file in the SAME directory, then rename. */
async function writeFileAtomic(file: string, data: string): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `.${process.pid}.${randomUUID()}.tmp`)
  await writeFile(temp, data, 'utf8')
  try {
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Pure rendering of the ledger for humans. Never read back as state. */
/** True when both route records name the same provider, model and effort. */
function sameRoute(
  a: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined,
  b: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string },
): boolean {
  return a !== undefined && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

/** `provider/model（推理：effort）` for the human-readable page. */
function routeText(route: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): string {
  return `${route.provider}/${route.model}${route.reasoningEffort === undefined ? '' : `（推理：${route.reasoningEffort}）`}`
}

/** 单行渲染一段可能很长的文本：换行压成空格，超出就截断。 */
function boundedLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

export function renderTasksMarkdown(state: GuardState): string {
  const done = state.tasks.filter(task => task.status === 'DONE').length
  const gates = gateMatrixOf(state)
  const lines: string[] = [
    `# 任务表 · ${state.runId}`,
    '',
    `- 目标 hash：\`${state.goalHash}\``,
    `- 状态：${state.status}`,
    `- 并行：${state.parallel}`,
    `- 进度：${done}/${state.tasks.length} 已完成`,
    // Optional: a ledger without declared gates adds no line at all, so the
    // rendered page of an old run stays byte-for-byte identical.
    ...(gates === null ? [] : [`- ${gateMatrixLine(gates)}`]),
    ...(state.evaluator === undefined ? [] : [
      `- 评估模型：\`${state.evaluator.provider}/${state.evaluator.model}\`${state.evaluator.reasoningEffort === undefined ? '' : `（推理：\`${state.evaluator.reasoningEffort}\`）`}`,
    ]),
    ...(state.evaluatorFallback === undefined ? [] : [
      `- 评估回退：\`${state.evaluatorFallback.provider}/${state.evaluatorFallback.model}\`${state.evaluatorFallback.reasoningEffort === undefined ? '' : `（推理：\`${state.evaluatorFallback.reasoningEffort}\`）`}`,
    ]),
    ...(state.executor === undefined ? [] : [
      `- 执行模型：\`${state.executor.provider}/${state.executor.model}\`${state.executor.reasoningEffort === undefined ? '' : `（推理：\`${state.executor.reasoningEffort}\`）`}`,
    ]),
    ...(state.activeExecutor === undefined || sameRoute(state.executor, state.activeExecutor)
      ? []
      : [`- 当前执行模型：\`${routeText(state.activeExecutor)}\``]),
    ...(state.executorFallback === undefined ? [] : [
      `- 执行回退：\`${state.executorFallback.provider}/${state.executorFallback.model}\`${state.executorFallback.reasoningEffort === undefined ? '' : `（推理：\`${state.executorFallback.reasoningEffort}\`）`}`,
    ]),
    ...(state.visual?.enabled === true ? ['- 视觉取证：启用（观察型取证，不参与裁决）'] : []),
    // An isolated run commits to its own branch and NOTHING merges it back, so
    // the page a human reads on disk has to name it.
    ...(state.worktree.enabled && state.worktree.branch !== undefined
      ? [`- 隔离分支：\`${state.worktree.branch}\`（提交在这个分支上，**不会自动合入**，需要手动 merge）`]
      : []),
    '',
  ]
  // 子代理台账：人读的页面上必须看得见“派了谁、干什么、收口了没有”。
  // 旧台账没有这个字段，页面上不出现这一节，与改动前逐字相同。
  const subagents = state.subagents ?? []
  if (subagents.length > 0) {
    lines.push('## 子代理', '')
    for (const subagent of subagents) {
      const session = subagent.sessionId === undefined ? '' : `；会话：\`${subagent.sessionId}\``
      const conclusion = subagent.conclusion === undefined
        ? (subagent.status === 'running' ? '；结论：进行中' : '；结论：未回传')
        : `；结论：${boundedLine(subagent.conclusion, 200)}`
      const evidence = subagent.evidencePaths === undefined || subagent.evidencePaths.length === 0
        ? ''
        : `；证据：${subagent.evidencePaths.map(path => `\`${path}\``).join('、')}`
      lines.push(`- \`${subagent.name}\` · ${subagent.status} · ${subagent.purpose}${session}${conclusion}${evidence}`)
    }
    lines.push('')
  }
  for (const task of state.tasks) {
    lines.push(`## ${task.id} · ${task.title}`, '')
    lines.push(`- 状态：${task.status}`)
    const judgedBy = task.lastAcceptance?.judgedBy
    if (judgedBy !== undefined) lines.push(`- 判定者：${judgeRecordLabel(judgedBy)}`)
    lines.push(`- 允许改动：${task.scope.length === 0 ? '（未声明）' : task.scope.map(path => `\`${path}\``).join('、')}`)
    // 类型只在非 behavior 时出现：缺省 behavior 是读法（`taskKindOf`），旧台账根本
    // 没有这个字段；每条任务都多一行「类型：behavior」只会把真正的约束淹掉。
    const kindNote = taskKindNoteOf(task)
    if (kindNote !== '') lines.push(`- ${kindNote}`)
    if (task.dependsOn.length > 0) lines.push(`- 依赖：${task.dependsOn.join('、')}`)
    if (task.acceptance.length > 0) lines.push(`- 验收：${task.acceptance.join('；')}`)
    if (task.probes.length > 0) {
      const required = new Set(task.requiredProbes)
      const probes = task.probes.map(id => `${id}${required.has(id) ? '（必选）' : ''}`).join('、')
      lines.push(`- 探针：${probes}`)
    }
    if (task.evidence.length > 0) lines.push(`- 证据：${task.evidence.map(item => `\`${item.path}\``).join('、')}`)
    if (task.blocked !== undefined) {
      lines.push(`- 阻塞原因：${task.blocked.reason}`)
      lines.push(`- 下一步：${task.blocked.next}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * One lock per run directory, shared by every `GuardStore` instance.
 *
 * `attachSupervisor`, `rollbackRun`, `armSupervisorGoal` and `markSetupFailed`
 * each construct their own store; with an instance lock they would write the same
 * `tasks.json` / `state.jsonl` concurrently and interleave.
 */
const LOCKS = new Map<string, SerialLock>()

function lockFor(root: string): SerialLock {
  const key = ledgerKey(root)
  const existing = LOCKS.get(key)
  if (existing !== undefined) return existing
  const created = new SerialLock()
  LOCKS.set(key, created)
  return created
}

/** One atomic ledger commit: the new state plus the events it produced. */
export interface GuardMutation {
  readonly state: GuardState
  readonly events?: readonly GuardEvent[]
}

/**
 * 探针定义文件的一次读取结果（review-1 P3-7）。
 *
 * 「读不到」与「形状不对」必须分开：前者是缺失/解析不了，后者是 JSON 能解析但
 * `probes` 不是数组。两者都不能被当成「没有探针」，但说给执行者的修法不同。
 */
export type ProbeFileState =
  | { readonly kind: 'ok'; readonly file: TaskProbeFile }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'malformed' }

/**
 * 一份 `probes/<任务>.json` 能不能当探针定义用。
 *
 * 只 `JSON.parse` 后断言类型不够：手改出 `{"probes": {}}` 仍能解析，下游的
 * `probes.filter` / `probes.map` 会直接抛 `TypeError`，审计异常冒到 attach handler，
 * 会话连一条打回导航都拿不到。所以形状在**读取处**校验，判红的话由调用方说清。
 */
function isTaskProbeFile(value: unknown): value is TaskProbeFile {
  if (value === null || typeof value !== 'object') return false
  const probes = (value as { readonly probes?: unknown }).probes
  if (!Array.isArray(probes)) return false
  return probes.every(probe => probe !== null
    && typeof probe === 'object'
    && typeof (probe as { readonly id?: unknown }).id === 'string')
}

/** A `GuardState` has no `state` key, so the presence of one identifies a mutation. */
function isMutation(value: GuardState | GuardMutation): value is GuardMutation {
  return 'state' in value
}

function mutationStateOf(value: GuardState | GuardMutation): GuardState {
  return isMutation(value) ? value.state : value
}

function mutationEventsOf(value: GuardState | GuardMutation): readonly GuardEvent[] {
  return isMutation(value) ? (value.events ?? []) : []
}

/**
 * `state.jsonl` 文本里是否已有满足 `matches` 的已提交事件。
 *
 * 逐行 JSON.parse；无法解析的行（崩溃留下的半行/写入中间态）跳过而不是抛错：
 * 它不可能是已提交事件，不能让它阻断缺失事件的补写，也不能让它冒充「已记录」。
 */
function eventsTextHas(text: string, matches: (event: GuardEvent) => boolean): boolean {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if (matches(parsed as GuardEvent)) return true
  }
  return false
}

/** Storage rooted at one run directory (see `run-location.ts` for the layouts). */
export class GuardStore {
  private readonly lock: SerialLock

  constructor(readonly root: string) {
    this.lock = lockFor(root)
  }

  get tasksPath(): string { return join(this.root, TASKS_FILE) }
  get eventsPath(): string { return join(this.root, EVENTS_FILE) }
  get metaPath(): string { return join(this.root, META_FILE) }
  get renderedPath(): string { return join(this.root, RENDERED_FILE) }
  probePath(taskId: string): string { return join(this.root, 'probes', `${taskId}.json`) }
  notesPath(taskId: string): string { return join(this.root, 'tasks', taskId, 'notes.md') }
  evidencePath(taskId: string, name: string): string { return join(this.root, 'tasks', taskId, 'evidence', name) }

  async readState(): Promise<GuardState | null> {
    return this.readJson<GuardState>(this.tasksPath)
  }

  async readMeta(): Promise<RunMeta | null> {
    return this.readJson<RunMeta>(this.metaPath)
  }

  async readProbeFile(taskId: string): Promise<TaskProbeFile | null> {
    const state = await this.readProbeFileState(taskId)
    return state.kind === 'ok' ? state.file : null
  }

  /**
   * 探针文件的完整读取结果（形状校验在内）。
   *
   * 为什么不是「解析失败就 null」：`taskAcceptanceOf` 要说清是「缺失/解析不了」还是
   * 「形状不对」，而 `null` 把三种状态压成一个，文案只能含糊成「读不到」。
   */
  async readProbeFileState(taskId: string): Promise<ProbeFileState> {
    let text: string
    try {
      text = await readFile(this.probePath(taskId), 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'unreadable' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'unreadable' }
    }
    return isTaskProbeFile(parsed) ? { kind: 'ok', file: parsed } : { kind: 'malformed' }
  }

  /** Commit the ledger: state first, then events, then the rendered page. */
  async update(state: GuardState, events: readonly GuardEvent[] = []): Promise<void> {
    await this.lock.run(async () => {
      await writeFileAtomic(this.tasksPath, serialize(state))
      await this.appendEventsUnlocked(events)
      await writeFileAtomic(this.renderedPath, renderTasksMarkdown(state))
      // 同进程的读取方（子会话那个同步的工具护栏）下一个调用就拿到新的
      // scope，不必等一个刷新间隔。
      publishLedgerState(this.root, state)
    })
  }

  /**
   * Read-modify-write the ledger under the same lock as `update`.
   *
   * Two callers that both `readState()` before the lock and then `update()` a
   * stale snapshot would otherwise silently drop each other's change (a runtime
   * model switch racing the audit is exactly that case).
   *
   * The callback may also hand back the events that belong to this very commit
   * (`{ state, events }`), so the ledger write, `state.jsonl` and `TASKS.md`
   * land together instead of an append racing a reader between two locks.
   * Returning `null` means "nothing to change": nothing is written, and the
   * current ledger is answered. Returning the same state object is the same
   * short circuit.
   */
  async mutate(
    apply: (state: GuardState) => GuardState | GuardMutation | null,
    /**
     * State to apply when `tasks.json` is already gone.
     *
     * Only for a caller whose OWN side effects can remove the ledger: a rollback
     * reverts commits, and a commit that carried `tasks.json` (a subagent's
     * `git add -A`, or a checkpoint above the base) takes the file with it. That
     * caller must still write the reopened ledger; every other caller keeps
     * treating a missing ledger as a failure (`null`).
     */
    missing?: GuardState,
  ): Promise<GuardState | null> {
    return await this.lock.run(async () => {
      const state = await this.readJson<GuardState>(this.tasksPath) ?? missing ?? null
      if (state === null) return null
      const applied = apply(state)
      if (applied === null) return state
      const next = mutationStateOf(applied)
      const events = mutationEventsOf(applied)
      if (next === state && events.length === 0) return state
      await writeFileAtomic(this.tasksPath, serialize(next))
      await this.appendEventsUnlocked(events)
      await writeFileAtomic(this.renderedPath, renderTasksMarkdown(next))
      publishLedgerState(this.root, next)
      return next
    })
  }

  async appendEvents(events: readonly GuardEvent[]): Promise<void> {
    if (events.length === 0) return
    await this.lock.run(async () => {
      await this.appendEventsUnlocked(events)
    })
  }

  /**
   * 锁内幂等追加事件（review-cleanup-r3 P2；review-cleanup-r4 P2 复用唯一追加出口）。
   *
   * 在同一把 run 锁内读 `state.jsonl`、判断是否已有满足 `matches` 的事件，只有缺失才
   * 追加 `events`。旧的「锁外 readFile 检查 → 再调 `appendEvents`」会让并发入口都读到
   * 「缺失」而各追加一条重复事件，还可能读到对方写了一半的 JSON 行而误报解析失败。
   * 锁内检查与追加不可分割，锁内也不会有另一个本进程写入的半行中间态。
   *
   * 崩溃残留下的半行（末尾无换行或 JSON 不完整）不是已提交事件：解析失败的行跳过。
   * 真正的追加动作（包括末尾补换行边界）只在 `appendEventsUnlocked` 一处，保持
   * `state.jsonl` 只追加不改写。返回是否实际追加。
   */
  async appendEventsOnce(
    matches: (event: GuardEvent) => boolean,
    events: readonly GuardEvent[],
  ): Promise<{ readonly appended: boolean }> {
    return await this.lock.run(async () => {
      let text: string | null
      try {
        text = await readFile(this.eventsPath, 'utf8')
      } catch (error) {
        if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          text = null
        } else {
          throw error
        }
      }
      if (text !== null && eventsTextHas(text, matches)) return { appended: false }
      if (events.length === 0) return { appended: false }
      await this.appendEventsUnlocked(events)
      return { appended: true }
    })
  }

  async writeMeta(meta: RunMeta): Promise<void> {
    await this.lock.run(async () => {
      await writeFileAtomic(this.metaPath, serialize(meta))
    })
  }

  /**
   * Read-modify-write `run.json` under the run's lock.
   *
   * The caller does its slow work (a `gh` call, git) OUTSIDE the lock, then hands
   * in a pure mutation receiving the LATEST meta. A blind `writeMeta({ ...meta })`
   * based on a snapshot taken before that work erased whatever another writer
   * stored meanwhile — `syncMirror` dropped `mirror.provider`/`host` and the
   * concurrent `setup.firstMessage` marker this way. Returning `null` means
   * "nothing to change".
   */
  async updateMeta(mutate: (current: RunMeta) => RunMeta | null): Promise<RunMeta | null> {
    return this.lock.run(async () => {
      const current = await this.readMeta()
      if (current === null) return null
      const next = mutate(current)
      if (next === null) return current
      await writeFileAtomic(this.metaPath, serialize(next))
      return next
    })
  }

  async writeProbeFile(taskId: string, file: TaskProbeFile): Promise<void> {
    await this.lock.run(async () => {
      await writeFileAtomic(this.probePath(taskId), serialize(file))
    })
  }

  /** Cold start: regenerate the rendered page from the ledger unconditionally. */
  async refreshRendered(): Promise<GuardState | null> {
    return await this.lock.run(async () => {
      const state = await this.readState()
      if (state === null) return null
      await writeFileAtomic(this.renderedPath, renderTasksMarkdown(state))
      publishLedgerState(this.root, state)
      return state
    })
  }

  /**
   * 唯一的 state.jsonl 追加出口（review-cleanup-r4 P2），调用方必须已持有 run 锁。
   *
   * `update`/`mutate`/`appendEvents` 与 `appendEventsOnce` 都走这里：先看文件是否已存在
   * 且末尾不是换行（崩溃留下的半行），是则先补一个 `\n` 再追加事件，避免新事件粘在
   * 半行后面成为非法 JSON 行。仍只追加不改写：既有字节原样保留，只在其后追加。
   */
  private async appendEventsUnlocked(events: readonly GuardEvent[]): Promise<void> {
    if (events.length === 0) return
    await mkdir(dirname(this.eventsPath), { recursive: true })
    let boundary = ''
    try {
      const existing = await readFile(this.eventsPath, 'utf8')
      if (existing !== '' && !existing.endsWith('\n')) boundary = '\n'
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error
    }
    const payload = boundary + events.map(event => `${JSON.stringify(event)}\n`).join('')
    await appendFile(this.eventsPath, payload, 'utf8')
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      const text = await readFile(file, 'utf8')
      return JSON.parse(text) as T
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }
}

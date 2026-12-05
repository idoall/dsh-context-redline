/**
 * The short invariant block injected ONCE per step.
 *
 * The full goal card is reference material: it is read once, then compressed by
 * the context window and again by compaction. What survives is this block —
 * goal hash, the one task in front of the model, its write scope, the rules
 * that must not bend, and the only conditions that justify stopping. It is
 * rebuilt from the live ledger every turn and kept inside a small budget.
 *
 * It used to be rendered twice (a head and a tail copy of the same text), which
 * doubled the tokens and the truncation events without adding information. The
 * two sides are now one block, so the single-block budget is the sum of the old
 * per-side ones rather than a cut.
 */

import type { GuardTask, GuardState } from './schema'

/**
 * Hard budget for the ONE merged state block; it is re-read on every step, so
 * it stays short. Two 2048-byte sides were merged into this single block
 * (U10 §4.6): the same information in one injection, with room to keep the
 * running task's acceptance and the last judged gap instead of clipping them.
 */
export const ANCHOR_BUDGET_BYTES = 2400

/**
 * The frozen prefix is the part a prompt cache can reuse. Its budget is fixed
 * and independent of the dynamic tail: if the tail could shrink the prefix,
 * every task switch would rewrite bytes that never changed.
 */
export const ANCHOR_PREFIX_BUDGET_BYTES = 1700

/** The one boundary between the frozen prefix and the per-step tail. */
export const ANCHOR_DYNAMIC_MARKER = '── 动态状态（每步更新）──'

/** How much of the run directory the block may spend; a clipped tail still names the root. */
const RUN_DIR_MAX_BYTES = 120

/** What the renderer may know beyond the ledger. */
export interface AnchorRenderOptions {
  /** Directory the guarded session runs in: probes and task scopes resolve here. */
  readonly cwd?: string
  /**
   * Path label of the run directory the model may write its record files to:
   * `docs/guard/<id>` or `.guard/runs/<id>` for a workspace layout, or the
   * absolute plugin-data root. Omitted keeps the historical spelling.
   */
  readonly runDir?: string
  /**
   * Bytes already pinned for this run's frozen prefix.
   *
   * A live attachment captures the prefix once at mount and passes it back on
   * every step, so a hand-edited ledger can never rewrite the cached bytes
   * mid-run. Absent = compute the prefix from `state`.
   */
  readonly frozenPrefix?: string
}

function rulesFor(enforcement: GuardState['enforcement'], runDir: string): string {
  const role = enforcement === 'enforce'
    ? '主会话只规划/分派/审查，不直接写业务代码、不执行命令（工具守卫已硬拦）'
    : '主会话只规划/分派/审查，不直接写业务代码（提醒模式，建议交由子会话执行命令）'
  return `硬规则：${role}；只改本任务 scope 内的文件；不扩范围；所有写入与命令只限运行目录（勿跨工作区施工、勿自建外部 worktree，只读参考可以读）；`
    + `「## 完成声明」只能由主会话审查子会话产物后亲自写入 ${runDir}/tasks/<ID>/notes.md（该文件是督导要求主会话写入的例外，即使项目纪律写着不改运行目录/**）；不得让子会话代写；若启用了时间线，写完成声明前顺手用 timeline_tasks 把本任务标为 done；写入后立刻结束本回合（勿同回合派下个任务），等督导验收切锚点；`
    + '不要中途向用户提问、也不要逐任务等确认（若目标或纪律明确要求按里程碑确认，则按其执行）；遇阻塞把原因写入 notes.md 后停下。'
}
const STOP = '停止条件：目标或验收要改；实测前提被打破；不可逆或外部副作用；安全或合规冲突。'

/** Clip to a UTF-8 byte budget without splitting a code point. */
export function clipBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const ellipsis = '…'
  const room = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'))
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > room) break
    out += char
    used += size
  }
  return `${out}${ellipsis}`
}

/** One anchor side plus the byte accounting a truncation event needs. */
export interface RenderedAnchor {
  readonly text: string
  /** Size of the untruncated rendering. */
  readonly originalBytes: number
  readonly keptBytes: number
  readonly truncated: boolean
}

/** The anchor split at its one stable byte boundary. */
export interface RenderedAnchorParts {
  /** Frozen goal card + rules: byte-identical for as long as the run card is. */
  readonly prefix: string
  /** Current task, progress, blocks and judge gaps: rewritten every step. */
  readonly dynamic: string
}

/** Every task this turn may write, in ledger order (a parallel batch has several). */
function runningTasks(state: GuardState): GuardTask[] {
  if (state.status === 'blocked' || state.goalBlocked !== undefined) return []
  const live = state.activeTaskIds
    .map(id => state.tasks.find(task => task.id === id))
    .filter((task): task is GuardTask => task !== undefined)
  if (live.length > 0) return live
  const inFlight = state.tasks.filter(task => task.status === 'IN_PROGRESS')
  if (inFlight.length > 0) return inFlight
  const done = new Set(state.tasks.filter(task => task.status === 'DONE').map(task => task.id))
  const startable = state.tasks.find(task =>
    task.status === 'TODO' && task.dependsOn.every(dep => done.has(dep)))
  return startable === undefined ? [] : [startable]
}

interface BuiltBody {
  /** The rendering that fits the budget. */
  readonly body: string
  /** The same rendering with nothing dropped or shortened. */
  readonly full: string
  readonly clipped: boolean
}

/** One render, split at the one cache boundary. */
interface SplitBody {
  /** Prefix before any budget applies: what `renderAnchorUnclipped` reports. */
  readonly prefixFull: string
  /** Budgeted prefix: byte-identical for every step of one run. */
  readonly prefix: string
  /** Tail before any budget applies. */
  readonly dynamicFull: string
  /** Budgeted tail: the only part allowed to move between steps. */
  readonly dynamic: string
  readonly clipped: boolean
}

interface Segment {
  readonly key: string
  readonly text: string
}

/** The one header every anchor (active or finished) starts with. */
function headOf(state: GuardState, options?: AnchorRenderOptions): string {
  // The run directory is the only place the probes and the scopes resolve. A
  // session that has to reverse-engineer it burns the turn on read-only calls
  // and may try to "fix" the mismatch by creating a worktree in another repo.
  const runDir = options?.cwd === undefined ? '' : clipBytes(options.cwd.trim(), RUN_DIR_MAX_BYTES)
  return [
    '【目标守卫 · 锚点】',
    `目标 hash：${state.goalHash.slice(0, 16)}`,
    ...(runDir === '' ? [] : [`运行目录：${runDir}`]),
  ].join('\n')
}

/** Where the model is told to write its record files (never a hard-coded layout). */
function ledgerLabelOf(state: GuardState, options?: AnchorRenderOptions): string {
  return options?.runDir === undefined || options.runDir.trim() === ''
    ? `docs/guard/${state.runId}`
    : options.runDir.trim()
}

/** Clip one frozen-card value; a zero-sized quota renders the label alone. */
function clipField(text: string, maxBytes: number): string {
  return maxBytes <= 3 ? '' : clipBytes(text, maxBytes)
}

/**
 * The frozen prefix: header, the confirmed goal card, the run-scoped rules and
 * the stop conditions.
 *
 * `full` is unbudgeted (accounting). `bounded` spends a FIXED budget whose
 * allocation depends only on these immutable fields, so no per-step fact can
 * ever change these bytes.
 */
function frozenPrefixOf(state: GuardState, options?: AnchorRenderOptions): { full: string; bounded: string } {
  if (options?.frozenPrefix !== undefined) {
    // Keep reporting the TRUE unbudgeted prefix so `originalBytes` and
    // `truncated` stay honest after a mount pins the bytes: a pinned prefix is
    // the bounded rendering, not the untruncated one.
    const full = frozenPrefixOf(state, { ...options, frozenPrefix: undefined }).full
    return { full, bounded: options.frozenPrefix }
  }
  const head = headOf(state, options)
  const completed = state.status === 'completed'
  // A finished run stops being a supervisor (the tool guard stands down for the
  // same reason): its rules would otherwise forbid the human's next request.
  const rules = completed ? '' : rulesFor(state.enforcement, ledgerLabelOf(state, options))
  const goalLine = state.goal.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? state.goal
  const fields: readonly (readonly [string, string])[] = [
    ['目标：', goalLine],
    ['验收：', state.acceptance],
    ['纪律：', state.discipline],
  ]
  const full = [head, ...fields.map(([label, value]) => `${label}${value}`), rules, STOP]
    .filter(text => text !== '')
    .join('\n')
  const fixedBytes = Buffer.byteLength(head, 'utf8')
    + Buffer.byteLength(STOP, 'utf8')
    + (rules === '' ? 0 : Buffer.byteLength(rules, 'utf8') + 1)
    + 2
    + fields.reduce((sum, [label]) => sum + Buffer.byteLength(label, 'utf8') + 1, 0)
  const room = Math.max(0, ANCHOR_PREFIX_BUDGET_BYTES - fixedBytes)
  // Fixed shares, never redistributed: redistributing would make the bytes of
  // one field depend on the length of another and break the cache promise the
  // moment a field is edited.
  const quotas = [Math.floor(room * 0.4), Math.floor(room * 0.35), Math.floor(room * 0.25)]
  const boundedLines = fields.map(([label, value], index) => `${label}${clipField(value, quotas[index] ?? 0)}`)
  // Hard promise: the frozen prefix never exceeds its own budget, whatever the
  // run directory spelling did to the fixed part.
  const bounded = clipBytes(
    [head, ...boundedLines, rules, STOP].filter(text => text !== '').join('\n'),
    ANCHOR_PREFIX_BUDGET_BYTES,
  )
  return { full, bounded }
}

/** The dynamic tail: the live task, progress, blocks and judge gaps. */
function dynamicOf(state: GuardState, options?: AnchorRenderOptions): { display: Segment[]; priority: string[] } {
  const ledgerLabel = ledgerLabelOf(state, options)
  if (state.status === 'completed') {
    const done = state.tasks.filter(task => task.status === 'DONE').length
    const progress = state.tasks.length === 0 ? '（全部完成）' : `（全部完成 ${done}/${state.tasks.length}）`
    const lines = [
      `当前任务：${progress}`,
      '本次督导运行已收口：任务表、scope、探针与逐任务提交规则不再生效。',
      '用户的新需求按普通会话处理：可以直接改文件、执行命令，也可以新建 goal 或新的督导运行。',
      '台账只作历史记录；除非用户要求回退，不要再往 notes.md 写完成声明。',
    ]
    return {
      display: lines.map((text, index) => ({ key: `completed-${index}`, text })),
      priority: lines.map((_, index) => `completed-${index}`),
    }
  }
  const tasks = runningTasks(state)
  const passed = state.tasks.filter(item => item.status === 'DONE').length
  const taskLines: string[] = []
  if (tasks.length === 1) {
    for (const task of tasks) {
      taskLines.push(`当前任务：${task.id} | ${task.title}`)
      if (task.scope.length > 0) taskLines.push(`本任务 scope：${task.scope.join('、')}`)
      taskLines.push(`本任务验收：${task.acceptance.join('；')}`)
    }
  } else if (tasks.length > 1) {
    // A parallel batch: every running task and its scope must be visible, or the
    // model cannot know which of them it is allowed to write for.
    taskLines.push(`并行在途 ${tasks.length} 条：${tasks.map(task => task.id).join('、')}`)
    for (const task of tasks) {
      const scope = task.scope.length === 0 ? '（未声明）' : task.scope.join('、')
      taskLines.push(`- ${task.id} | ${task.title} | scope：${scope}`)
    }
  } else {
    // "Nothing running" is not "everything done": a blocked batch must say so,
    // or the model is told to stop on a run that is waiting for a human.
    const allDone = state.tasks.every(task => task.status === 'DONE')
    taskLines.push(allDone ? '当前任务：（全部完成）' : '当前任务：（已阻塞，等待人工介入）')
  }

  // A later task's declared scope is not free to write, and the running task
  // cannot know that unless it is shown. Finished scopes are omitted: they are
  // closed, not an invitation. Exclude `tasks` themselves: before turn 1 ends,
  // the starting task is still `TODO` in the ledger and must not be called
  // "another task".
  const runningIds = new Set(tasks.map(task => task.id))
  const upcoming = state.tasks.filter(item =>
    item.status === 'TODO'
    && !runningIds.has(item.id)
    && item.scope.length > 0)
  const otherScopes = upcoming.length === 0
    ? ''
    : `其他任务 scope（不是你的）：${upcoming.map(item => `${item.id} ${item.scope.join('、')}`).join('；')}`

  // A blocked task's correction is the most actionable line in the anchor, so it
  // is listed for every running task rather than only the first.
  // A blocked task is not "running", so it can never come from `runningTasks`;
  // read them straight off the ledger or this list is always empty.
  const corrections = state.tasks
    .filter(task => task.status === 'BLOCKED' && task.blocked !== undefined)
    .map(task => `纠正（${task.id}）：${task.blocked?.reason} → ${task.blocked?.next}`)
  // The task judge's last rejection is the only place the running session can
  // learn what the evidence was missing.
  const evalLines = tasks
    .filter(task => task.status === 'IN_PROGRESS' && task.lastEval !== undefined)
    .map((task) => {
      const last = task.lastEval
      if (last === undefined) return ''
      const reason = last.reason === undefined || last.reason === '' ? '' : `（${last.reason.slice(0, 160)}）`
      const missing = last.missing.length === 0 ? '' : `；缺：${last.missing.slice(0, 4).join('、')}`
      const correction = last.correction === '' ? '' : `；建议：${last.correction.slice(0, 120)}`
      return `上次评估（${task.id}）：${last.verdict}${reason}${missing}${correction}`
    })
    .filter(text => text !== '')
  // A task whose probes pass but which produced neither a scope change nor a new
  // completion declaration is idle. Say so in the highest-priority section.
  const idleLines = tasks
    .filter(task => (task.idleStreak ?? 0) > 0)
    .map(task => `待验收（${task.id}）：探针已通过，但已连续 ${task.idleStreak} 轮无代码改动且未新增「## 完成声明」。请审查产物后在 ${ledgerLabel}/tasks/${task.id}/notes.md 追加「## 完成声明」并立刻结束本回合。`)
  // A declaration the plugin refuses to judge must say WHY (docs/17 §23.1).
  const declarationLines = tasks
    .filter(task => task.declarationIssue !== undefined)
    .map((task) => {
      const why = task.declarationIssue === 'template'
        ? '仍是插件预生成的模板占位符'
        : '之后还有「## 阻塞」段，且没有更新的真实声明'
      return `声明未就绪（${task.id}）：notes.md 的最新「## 完成声明」${why}；请在 ${ledgerLabel}/tasks/${task.id}/notes.md 补写正式「## 完成声明」后立刻结束本回合。`
    })
  const goalBlockedLine = state.goalBlocked !== undefined && state.goalBlocked.trim() !== ''
    ? `阻塞原因：${state.goalBlocked.trim()}`
    : ''
  const progressLine = `进度：${passed}/${state.tasks.length}；状态：${state.status}`

  const display: Segment[] = [
    ...taskLines.map((text, index) => ({ key: `task-${index}`, text })),
    ...(goalBlockedLine === '' ? [] : [{ key: 'goal-blocked', text: goalBlockedLine }]),
    { key: 'progress', text: progressLine },
    ...evalLines.map((text, index) => ({ key: `eval-${index}`, text })),
    ...corrections.map((text, index) => ({ key: `correction-${index}`, text })),
    ...idleLines.map((text, index) => ({ key: `idle-${index}`, text })),
    ...declarationLines.map((text, index) => ({ key: `declaration-${index}`, text })),
    ...(otherScopes === '' ? [] : [{ key: 'other-scopes', text: otherScopes }]),
  ]
  const priority = [
    ...taskLines.map((_, index) => `task-${index}`),
    ...(goalBlockedLine === '' ? [] : ['goal-blocked']),
    ...evalLines.map((_, index) => `eval-${index}`),
    ...corrections.map((_, index) => `correction-${index}`),
    ...idleLines.map((_, index) => `idle-${index}`),
    ...declarationLines.map((_, index) => `declaration-${index}`),
    'progress',
    'other-scopes',
  ]
  return { display, priority }
}

/** Spend a byte budget in priority order; display order is unchanged. */
function clipDynamic(display: readonly Segment[], priority: readonly string[], budget: number): { text: string; clipped: boolean } {
  let room = budget
  const placed = new Map<string, string>()
  let clipped = false
  for (const key of priority) {
    const segment = display.find(item => item.key === key)
    if (segment === undefined) continue
    const cost = Buffer.byteLength(segment.text, 'utf8')
    if (room <= 8) {
      clipped = true
      continue
    }
    // `+1` is the newline that joins this segment to the block.
    if (cost + 1 <= room) {
      placed.set(key, segment.text)
      room -= cost + 1
      continue
    }
    const kept = clipBytes(segment.text, room - 1)
    if (kept !== segment.text) clipped = true
    placed.set(key, kept)
    room = 0
  }
  const text = display
    .map(segment => placed.get(segment.key))
    .filter((item): item is string => item !== undefined && item !== '')
    .join('\n')
  return { text, clipped }
}

/**
 * Render the block split at the cache boundary.
 *
 * The prefix is budgeted from invariant fields only; the dynamic budget is
 * whatever remains, so a long tail can never rewrite one prefix byte.
 */
function splitBody(state: GuardState, options?: AnchorRenderOptions): SplitBody {
  const frozen = frozenPrefixOf(state, options)
  const { display, priority } = dynamicOf(state, options)
  const dynamicFull = display.map(segment => segment.text).filter(text => text !== '').join('\n')
  const budget = Math.max(0, ANCHOR_BUDGET_BYTES - Buffer.byteLength(frozen.bounded, 'utf8')
    - Buffer.byteLength(ANCHOR_DYNAMIC_MARKER, 'utf8') - 2)
  const clippedDynamic = clipDynamic(display, priority, budget)
  return {
    prefixFull: frozen.full,
    prefix: frozen.bounded,
    dynamicFull,
    dynamic: clippedDynamic.text,
    clipped: frozen.full !== frozen.bounded || clippedDynamic.clipped,
  }
}

function buildBody(state: GuardState, options?: AnchorRenderOptions): BuiltBody {
  const split = splitBody(state, options)
  const body = `${split.prefix}\n${ANCHOR_DYNAMIC_MARKER}\n${split.dynamic}`
  const full = `${split.prefixFull}\n${ANCHOR_DYNAMIC_MARKER}\n${split.dynamicFull}`
  return { body, full, clipped: split.clipped || body !== full }
}

/** Render the merged state block; never throws and never exceeds the budget. */
export function renderAnchor(state: GuardState, options?: AnchorRenderOptions): string {
  return renderAnchorDetailed(state, options).text
}

/** The full rendering with nothing dropped or shortened: accounting and diagnostics. */
export function renderAnchorUnclipped(state: GuardState, options?: AnchorRenderOptions): string {
  return buildBody(state, options).full
}

/** Render the state block with the byte accounting used by `anchor.truncated`. */
export function renderAnchorDetailed(state: GuardState, options?: AnchorRenderOptions): RenderedAnchor {
  const { body, full, clipped } = buildBody(state, options)
  // Final guard: the allocation above already fits, but the budget is a hard
  // promise to every prompt, so it is enforced once more on the joined block.
  const text = clipBytes(body, ANCHOR_BUDGET_BYTES)
  return {
    text,
    originalBytes: Buffer.byteLength(full, 'utf8'),
    keptBytes: Buffer.byteLength(text, 'utf8'),
    truncated: clipped || text !== full,
  }
}

/**
 * Split the anchor at its cache boundary.
 *
 * The prefix is the frozen goal card (goal, acceptance, discipline) plus the
 * run-scoped rules and stop conditions; it must never contain data that moves
 * per step. The tail carries the live task, progress and judge gaps, and is the
 * only part that is allowed to change between two renders of one run.
 */
export function renderAnchorParts(state: GuardState, options?: AnchorRenderOptions): RenderedAnchorParts {
  const split = splitBody(state, options)
  return { prefix: split.prefix, dynamic: split.dynamic }
}

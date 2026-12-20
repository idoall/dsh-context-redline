/**
 * Product-scenario acceptance matrix ("teeth").
 *
 * The rule this module exists to enforce: a completion claim must account for
 * the declared product scenarios, not only the happy path. Every gate is bound
 * to a confirmed probe (the probe is the only thing a model cannot fake), and
 * the matrix reports a quantity — `passed/total`, the remaining gap, and the
 * IDs that are still missing — that both the status summary and `TASKS.md`
 * render.
 *
 * Two boundaries keep it honest:
 *   - `unknown` / `unresolved` are never `pass`; a gate nobody can judge is a
 *     gap, not a green row;
 *   - an absent `gates` field yields `null`, so a ledger written before this
 *     feature renders byte-for-byte as before.
 *
 * The module is pure and read-only: the status card polls it every few seconds,
 * so it must not stat, read probes/*.json, or call git.
 */
import type { GateSpec, GuardState, GuardTask, ProbeDef, ProbeResult } from './schema'

export type GateOutcome = 'pass' | 'fail' | 'unknown' | 'unresolved'

/** One gate's resolved verdict, kept for the card and for tests. */
export interface GateEntry {
  readonly id: string
  readonly scenario: string
  readonly required: boolean
  readonly probe?: string
  readonly taskId?: string
  readonly outcome: GateOutcome
}

export interface GateMatrix {
  /** Required gates only: the denominator of `passed/total`. */
  readonly total: number
  readonly passed: number
  /** `total - passed`: the distance to the declared acceptance set. */
  readonly gap: number
  /** Required gates that are not confirmed passing, in declaration order. */
  readonly failingIds: readonly string[]
  readonly optionalTotal: number
  readonly optionalPassed: number
  /** Optional failures are reported, never added to the gap. */
  readonly optionalFailingIds: readonly string[]
  readonly entries: readonly GateEntry[]
}

/** One declaration and the task that owns it (run-level gates own nothing). */
interface DeclaredGate {
  readonly gate: GateSpec
  readonly ownerTaskId?: string
}

export interface GateDeclarationInput {
  readonly gates?: readonly GateSpec[]
  readonly taskGates?: Readonly<Record<string, readonly GateSpec[]>>
}

const GATE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const MAX_SCENARIO = 300

/** A probe's confirmed command, or `null` for a non-command probe. */
function probeCommandOf(probe: ProbeDef): string | null {
  return probe.spec.kind === 'command' ? [probe.spec.cmd, ...probe.spec.args].join(' ') : null
}

function definedProbe(gate: GateSpec): string | undefined {
  return typeof gate.probe === 'string' && gate.probe.trim() !== '' ? gate.probe.trim() : undefined
}

/**
 * Normalize one declaration into its frozen ledger shape.
 *
 * `command` is resolved to the confirmed probe id HERE, before any write, so
 * the ledger never stores a second copy of a probe definition. Ambiguity (one
 * probe id in two tasks, or one command in two tasks) is refused instead of
 * guessed: a gate that can point at either of two probes proves neither.
 */
function normalizeOne(
  raw: unknown,
  ownerTaskId: string | undefined,
  tasks: readonly Pick<GuardTask, 'id'>[],
  probes: readonly ProbeDef[],
): GateSpec {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('gate declaration is not an object')
  const bag = raw as Record<string, unknown>
  const id = typeof bag.id === 'string' ? bag.id.trim() : ''
  const scenario = typeof bag.scenario === 'string' ? bag.scenario.trim() : ''
  if (!GATE_ID.test(id)) throw new Error(`gate id is invalid: ${id}`)
  if (scenario === '') throw new Error(`gate ${id} has no scenario`)
  if (scenario.length > MAX_SCENARIO) throw new Error(`gate ${id} scenario is longer than ${MAX_SCENARIO} characters`)
  if (typeof bag.required !== 'boolean') throw new Error(`gate ${id} must say required: true/false`)
  const taskIdText = typeof bag.taskId === 'string' ? bag.taskId.trim() : ''
  const declaredTask = taskIdText === '' ? ownerTaskId : taskIdText
  if (declaredTask !== undefined && !tasks.some(task => task.id === declaredTask)) {
    throw new Error(`gate ${id} names unknown task ${declaredTask}`)
  }
  const probeId = typeof bag.probe === 'string' ? bag.probe.trim() : ''
  const command = typeof bag.command === 'string' ? bag.command.trim() : ''
  if ((probeId === '') === (command === '')) {
    throw new Error(`gate ${id} must name exactly one of probe or command`)
  }
  const candidates = declaredTask === undefined ? probes : probes.filter(candidate => candidate.taskId === declaredTask)
  const matches = probeId === ''
    ? candidates.filter(candidate => probeCommandOf(candidate) === command)
    : candidates.filter(candidate => candidate.id === probeId)
  if (matches.length === 0) {
    throw new Error(`gate ${id} does not match a confirmed probe${declaredTask === undefined ? '' : ` on ${declaredTask}`}`)
  }
  if (matches.length > 1) {
    throw new Error(`gate ${id} is ambiguous: ${matches.length} probes match; name taskId`)
  }
  const matched = matches[0]
  return {
    id,
    scenario,
    probe: matched.id,
    taskId: matched.taskId,
    required: bag.required,
  }
}

/**
 * Validate and canonicalize a run's gate declarations; throws before any write.
 *
 * Gate ids are unique across the whole run (a duplicate would silently hide one
 * of the two claims), and every `taskGates` key must be a real task.
 */
export function resolveGateDeclarations(
  tasks: readonly Pick<GuardTask, 'id'>[],
  probes: readonly ProbeDef[],
  input: GateDeclarationInput,
): { readonly gates: readonly GateSpec[]; readonly taskGates: Readonly<Record<string, readonly GateSpec[] | undefined>> } {
  const seen = new Set<string>()
  const claim = (gate: unknown, owner: string | undefined): GateSpec => {
    const normalized = normalizeOne(gate, owner, tasks, probes)
    if (seen.has(normalized.id)) throw new Error(`gate id is duplicated: ${normalized.id}`)
    seen.add(normalized.id)
    return normalized
  }
  const gates = (input.gates ?? []).map(gate => claim(gate, undefined))
  const taskGates: Record<string, readonly GateSpec[] | undefined> = {}
  for (const [taskId, declarations] of Object.entries(input.taskGates ?? {})) {
    if (!tasks.some(task => task.id === taskId)) throw new Error(`taskGates names unknown task ${taskId}`)
    if (!Array.isArray(declarations)) throw new Error(`taskGates.${taskId} is not an array`)
    if (declarations.length === 0) continue
    taskGates[taskId] = declarations.map((gate: GateSpec) => claim(gate, taskId))
  }
  return { gates, taskGates }
}

function declaredGatesOf(state: Pick<GuardState, 'tasks' | 'gates'>): DeclaredGate[] {
  const declared: DeclaredGate[] = []
  const seen = new Set<string>()
  const push = (raw: unknown, ownerTaskId: string | undefined): void => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const id = (raw as { readonly id?: unknown }).id
    if (typeof id !== 'string' || id === '' || seen.has(id)) return
    seen.add(id)
    declared.push({ gate: raw as GateSpec, ownerTaskId })
  }
  for (const gate of state.gates ?? []) push(gate, undefined)
  for (const task of state.tasks) for (const gate of task.gates ?? []) push(gate, task.id)
  return declared
}

function outcomeOf(
  gate: GateSpec,
  ownerTaskId: string | undefined,
  tasks: readonly GuardTask[],
): { readonly outcome: GateOutcome; readonly taskId?: string } {
  const probe = definedProbe(gate)
  if (probe === undefined) return { outcome: 'unresolved', ...(ownerTaskId === undefined ? {} : { taskId: ownerTaskId }) }
  const declaredTask = typeof gate.taskId === 'string' && gate.taskId !== '' ? gate.taskId : ownerTaskId
  let target: GuardTask | undefined
  if (declaredTask !== undefined) {
    target = tasks.find(task => task.id === declaredTask)
    if (target === undefined) return { outcome: 'unresolved', taskId: declaredTask }
  } else {
    const candidates = tasks.filter(task => task.probes.includes(probe) || Object.hasOwn(task.probeResults, probe))
    // No candidate = the probe is not in this ledger. Two candidates = the id
    // alone does not identify a probe. Neither is a pass, and neither is a
    // failure: unresolved is the honest third answer.
    if (candidates.length !== 1) return { outcome: 'unresolved' }
    target = candidates[0]
  }
  const result: ProbeResult | undefined = target.probeResults[probe]?.result
  const declaredHere = target.probes.includes(probe)
  if (result === 'pass') return { outcome: 'pass', taskId: target.id }
  if (result === 'fail') return { outcome: 'fail', taskId: target.id }
  return { outcome: declaredHere ? 'unknown' : 'unresolved', taskId: target.id }
}

/** Quantified progress over the declared gates; `null` when none are declared. */
export function gateMatrixOf(state: Pick<GuardState, 'tasks' | 'gates'>): GateMatrix | null {
  const declared = declaredGatesOf(state)
  if (declared.length === 0) return null
  const entries: GateEntry[] = declared.map(({ gate, ownerTaskId }) => {
    const resolved = outcomeOf(gate, ownerTaskId, state.tasks)
    const probe = definedProbe(gate)
    return {
      id: gate.id,
      scenario: gate.scenario,
      required: gate.required,
      ...(probe === undefined ? {} : { probe }),
      ...(resolved.taskId === undefined ? {} : { taskId: resolved.taskId }),
      outcome: resolved.outcome,
    }
  })
  const required = entries.filter(entry => entry.required)
  const optional = entries.filter(entry => !entry.required)
  const failingIds = required.filter(entry => entry.outcome !== 'pass').map(entry => entry.id)
  const optionalFailingIds = optional.filter(entry => entry.outcome !== 'pass').map(entry => entry.id)
  return {
    total: required.length,
    passed: required.length - failingIds.length,
    gap: failingIds.length,
    failingIds,
    optionalTotal: optional.length,
    optionalPassed: optional.length - optionalFailingIds.length,
    optionalFailingIds,
    entries,
  }
}

/** The one-line quantified sentence both `TASKS.md` and the card use. */
export function gateMatrixLine(matrix: GateMatrix): string {
  const failing = matrix.failingIds.length === 0 ? '' : `（未通过：${matrix.failingIds.join('、')}）`
  const optional = matrix.optionalTotal === 0
    ? ''
    : `；可选 ${matrix.optionalPassed}/${matrix.optionalTotal}`
      + (matrix.optionalFailingIds.length === 0 ? '' : `（未过：${matrix.optionalFailingIds.join('、')}）`)
  return `门禁矩阵：${matrix.passed}/${matrix.total} 通过，距目标差距 ${matrix.gap}${failing}${optional}`
}

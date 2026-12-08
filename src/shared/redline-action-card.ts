/**
 * The supervised-handoff Action Card — ONE shared truth for the Host kind, the
 * client body and the tests (`docs/25` §SSOT).
 *
 * The card is DSH's native `action-card` block: the model writes
 * `{ action, title, brief, details }`, the Host admits it, and the client body
 * renders the controls. `details` is validated by {@link supervisedHandoffDetailsSchema}
 * on BOTH sides (the kind validates before every verb, the body before it
 * renders) and the user's click is validated by
 * {@link supervisedHandoffPayloadSchema}. Nothing in this file writes or reads a
 * session, a ledger or a file: it is pure validation and serialization.
 *
 * ── Why the task table is DERIVED here ───────────────────────────────────────
 * `guard.prepare` freezes a four-column table (`ID | title | acceptance | scope`
 * — `goal-supervisor/create.ts`), while a model writes structured JSON. The
 * single conversion lives in {@link handoffTaskTableOf} and its round trip is
 * asserted against the Host's own parser, so there is no second spelling of the
 * row grammar.
 *
 * ── Deliberately strict ──────────────────────────────────────────────────────
 * A card is a written-by-a-model proposal, so a field that cannot be serialized
 * back into the Host's formats is refused up front with a readable reason
 * instead of being silently rewritten: `|`, `;` and quotes in a cell, a `,` in a
 * scope, shell syntax in a probe. The Host re-validates every one of them in
 * `guard.prepare` / `guard.preflight`; this module only fails FAST.
 */

import { z } from 'zod'
import { isBroadScopePath, isSafeScopePath, normalizeScopePath } from './redline-scope'

/** The `action` value the model must write, and the kind the client registers. */
export const SUPERVISED_HANDOFF_ACTION = 'dsh-context-redline:supervised-handoff'

/**
 * The recorded phases of one card. `dismissed` is DSH's own phase and is
 * recorded by the Host service, never by this plugin.
 *
 * `preflight-ok` / `preflight-failed` describe the LAST read-only check,
 * `launching` is the in-flight window (no verb may start a second run there),
 * `launched` is terminal for creation, and `failed` keeps a readable reason for
 * a retry.
 */
export const SUPERVISED_HANDOFF_PHASES = [
  'preflight-ok',
  'preflight-failed',
  'launching',
  'launched',
  'failed',
] as const

export type SupervisedHandoffPhase = (typeof SUPERVISED_HANDOFF_PHASES)[number]

/**
 * Phases that still offer the verbs — the SAME list the Host kind hands to
 * `openPhases`. `launching` and `launched` are excluded on purpose: a second
 * click must never create a second conversation.
 */
export const OPEN_PHASES = ['preflight-ok', 'preflight-failed', 'failed'] as const

/**
 * DSH's own phase. The Host service records it when the human presses the
 * frame's "Not now"; this plugin never writes it and never offers the verbs for
 * it (it is not in {@link OPEN_PHASES}).
 */
export const DISMISSED_PHASE = 'dismissed'

/** Ids the ledger, the evidence file names and `guard.prepare` all accept. */
const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/** One card carries a reviewable plan, not a whole program. */
const MAX_TASKS = 64
const MAX_PROBES = 128

/** A cell that would break `ID | title | acceptance | scope` serialization. */
const CELL_UNSAFE = /[|\r\n"`]/
/** An acceptance item is one `;`-separated cell, so it may not carry the `;`. */
const ACCEPTANCE_UNSAFE = /[|;\r\n"`]/
/** A scope is one `,`-separated cell inside the row. */
const SCOPE_UNSAFE = /[|,\r\n]/
/**
 * Any shell syntax at all. The probe runner splits on whitespace and `execFile`s
 * the tokens, so a pipe, redirection, separator, substitution or a quote could
 * only ever mean "the author expected a shell".
 */
const SHELL_HINT = /[|&;<>$`"'\r\n]/

const textSchema = (max: number) => z.string().trim().min(1).max(max)

/** One row of the task table, as the model writes it. */
export const supervisedHandoffTaskSchema = z.object({
  id: z.string().trim().regex(TASK_ID, 'task id must look like T1'),
  title: z.string().trim().min(1).max(200).refine(value => !CELL_UNSAFE.test(value), {
    message: 'the title may not contain |, a quote or a line break',
  }),
  acceptance: z.array(z.string().trim().min(1).max(400).refine(value => !ACCEPTANCE_UNSAFE.test(value), {
    message: 'an acceptance item may not contain |, ;, a quote or a line break',
  })).min(1).max(20),
  scope: z.array(z.string().trim().min(1).max(300).refine(value => !SCOPE_UNSAFE.test(value), {
    message: 'a scope entry may not contain | or , (it is one cell of the row)',
  })).min(1).max(50),
  dependsOn: z.array(z.string().trim().regex(TASK_ID, 'a dependency must be a task id')).max(20).optional(),
}).strict()

/** One deterministic probe: `T1 | pnpm exec tsc --noEmit`. */
export const supervisedHandoffProbeSchema = z.object({
  taskId: z.string().trim().regex(TASK_ID, 'the probe must name a task id'),
  command: z.string().trim().min(1).max(400).refine(value => !SHELL_HINT.test(value), {
    message: 'a probe never runs through a shell: drop quotes, pipes and redirections',
  }),
}).strict()

/**
 * The seven run options, reduced to what a model can honestly recommend without
 * inventing a provider: the two reasoning levels, the three switches, and one
 * sentence for the two fallback models. A recommendation is a HINT for the UI
 * defaults — `strict` is NEVER auto-enabled from here (the Host reads it from
 * the user's payload only).
 */
export const supervisedHandoffRecommendationsSchema = z.object({
  executorEffort: z.string().trim().max(64).optional(),
  evaluatorEffort: z.string().trim().max(64).optional(),
  wantVisualWitness: z.boolean().optional(),
  wantStrict: z.boolean().optional(),
  wantWorktree: z.boolean().optional(),
  notes: z.string().trim().max(2000).optional(),
}).strict()

/** `details` — what the model writes into the `action-card` block. */
export const supervisedHandoffDetailsSchema = z.object({
  /** The first sentence the new supervised conversation starts with. */
  firstTask: textSchema(4000),
  goal: textSchema(8000),
  acceptance: textSchema(8000),
  discipline: textSchema(8000),
  tasks: z.array(supervisedHandoffTaskSchema).min(1).max(MAX_TASKS),
  probes: z.array(supervisedHandoffProbeSchema).max(MAX_PROBES),
  recommendations: supervisedHandoffRecommendationsSchema.optional(),
}).strict().superRefine((value, ctx) => {
  for (const problem of handoffPlanProblemsOf(value.tasks, value.probes)) {
    ctx.addIssue({ code: 'custom', message: problem })
  }
}).superRefine((value, ctx) => {
  for (const problem of handoffTableProblemsOf(value.tasks)) {
    ctx.addIssue({ code: 'custom', message: problem })
  }
})

/**
 * The WHOLE block the model writes, not just `details`.
 *
 * DSH admits a fenced block with its own `cardFieldsSchema`
 * (`@deepseek-ai/dsh-action-cards/lib/index.js`):
 *
 *     action: z.string().min(1)
 *     title:  z.string().trim().min(1)
 *     brief:  z.string().trim().min(1)
 *     details: z.record(z.string(), z.json())
 *
 * That file is a Host package this repository does not depend on, so the shape is
 * mirrored here ONCE — with this plugin's action id pinned — and the skill's
 * sample is asserted against it. A card whose `action` is not ours is refused
 * before the Host ever asks this kind.
 */
export const supervisedHandoffCardSchema = z.object({
  action: z.literal(SUPERVISED_HANDOFF_ACTION),
  title: z.string().trim().min(1),
  brief: z.string().trim().min(1),
  details: supervisedHandoffDetailsSchema,
}).strict()

/** One model route as the Host records it (`evaluatorOf` / `prepareInputOf`). */
export const supervisedHandoffRouteSchema = z.object({
  provider: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().max(64).optional(),
}).strict()

/**
 * `payload` — what the card's controls send on a click.
 *
 * `strict`、`useWorktree`、`visualEnabled` 与 `dangerFullAccess` 都是**必填**
 * 布尔量：「缺省」不等于「关」，漏掉一个就会带着人从没见过的模式静默启动。
 * `dangerFullAccess` 是决定宿主能否收到 `permissionPreset: 'danger-full-access'`
 * （与确认对话框发出的线上取值相同）的那个开关，字段一旦丢掉，一个长时间无人
 * 值守的运行就会在第一次审批处停住。`tasks` / `probes` 是可选的：未展开的卡片
 * 发卡片自己的计划，展开过的则可能带着人改过的内容。
 */
export const supervisedHandoffPayloadSchema = z.object({
  executor: supervisedHandoffRouteSchema.optional(),
  executorFallback: supervisedHandoffRouteSchema.optional(),
  evaluator: supervisedHandoffRouteSchema.optional(),
  evaluatorFallback: supervisedHandoffRouteSchema.optional(),
  visualEnabled: z.boolean(),
  visual: supervisedHandoffRouteSchema.optional(),
  strict: z.boolean(),
  dangerFullAccess: z.boolean(),
  useWorktree: z.boolean(),
  worktreeFrom: z.string().trim().max(200).optional(),
  tasks: z.array(supervisedHandoffTaskSchema).min(1).max(MAX_TASKS).optional(),
  probes: z.array(supervisedHandoffProbeSchema).max(MAX_PROBES).optional(),
}).strict()

export type SupervisedHandoffTask = z.infer<typeof supervisedHandoffTaskSchema>
export type SupervisedHandoffProbe = z.infer<typeof supervisedHandoffProbeSchema>
export type SupervisedHandoffRecommendations = z.infer<typeof supervisedHandoffRecommendationsSchema>
export type SupervisedHandoffRoute = z.infer<typeof supervisedHandoffRouteSchema>
export type SupervisedHandoffDetails = z.infer<typeof supervisedHandoffDetailsSchema>
export type SupervisedHandoffPayload = z.infer<typeof supervisedHandoffPayloadSchema>
export type SupervisedHandoffCard = z.infer<typeof supervisedHandoffCardSchema>

/** The plan one click acts on: the card's plan with the human's edit applied. */
export interface SupervisedHandoffPlan {
  readonly tasks: readonly SupervisedHandoffTask[]
  readonly probes: readonly SupervisedHandoffProbe[]
  readonly strict: boolean
  readonly useWorktree: boolean
  readonly visualEnabled: boolean
  /** 人做出的权限勾选；`permissionPresetOf` 把它转成线上取值。 */
  readonly dangerFullAccess: boolean
  readonly executor?: SupervisedHandoffRoute
  readonly executorFallback?: SupervisedHandoffRoute
  readonly evaluator?: SupervisedHandoffRoute
  readonly evaluatorFallback?: SupervisedHandoffRoute
  readonly visual?: SupervisedHandoffRoute
  readonly worktreeFrom?: string
}

/** Cross-field problems of a task/probe pair, as readable sentences. */
function handoffPlanProblemsOf(
  tasks: readonly SupervisedHandoffTask[],
  probes: readonly SupervisedHandoffProbe[],
): string[] {
  const problems: string[] = []
  const ids = new Set<string>()
  for (const task of tasks) {
    if (ids.has(task.id)) problems.push(`task id ${task.id} appears twice`)
    ids.add(task.id)
  }
  for (const probe of probes) {
    if (!ids.has(probe.taskId)) problems.push(`probe "${probe.command}" names task ${probe.taskId}, which is not in the task table`)
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!ids.has(dependency)) problems.push(`task ${task.id} depends on ${dependency}, which is not in the task table`)
    }
    for (const entry of task.scope) {
      const normalized = normalizeScopePath(entry)
      if (!isSafeScopePath(normalized)) problems.push(`task ${task.id} declares an unsafe scope: ${entry}`)
      else if (isBroadScopePath(normalized)) problems.push(`task ${task.id} declares a whole-workspace scope: ${entry}`)
    }
  }
  return problems
}

/** Row-level problems of the serialized table (the Host's row grammar). */
function handoffTableProblemsOf(tasks: readonly SupervisedHandoffTask[]): string[] {
  const problems: string[] = []
  for (const task of tasks) {
    for (const item of task.acceptance) {
      if (item.includes(';')) problems.push(`task ${task.id} has an acceptance item containing ;`)
    }
  }
  return problems
}

/**
 * The frozen four-column table `guard.prepare` expects: one line per task,
 * `ID | title | acceptance;acceptance | scope,scope`, with the optional fifth
 * column only when the task declares dependencies.
 */
export function handoffTaskTableOf(tasks: readonly SupervisedHandoffTask[]): string {
  return tasks.map((task) => {
    const cells = [
      task.id,
      task.title,
      task.acceptance.join(';'),
      task.scope.map(entry => normalizeScopePath(entry)).join(','),
    ]
    const dependsOn = (task.dependsOn ?? []).filter(dependency => dependency !== '')
    return (dependsOn.length === 0 ? cells : [...cells, dependsOn.join(',')]).join(' | ')
  }).join('\n')
}

/** One frozen probe definition, shaped like `goal-supervisor/schema.ts`'s `ProbeDef`. */
export interface SupervisedHandoffProbeDef {
  readonly id: string
  readonly taskId: string
  readonly weight: 'heavy'
  readonly spec: { readonly kind: 'command'; readonly cmd: string; readonly args: readonly string[] }
  readonly enabled: true
}

/**
 * The probe definitions `guard.prepare` freezes: whitespace tokens, no shell.
 *
 * The ids are positional (`C1`, `C2`, …) exactly like the confirmation dialog's,
 * and the weight is `heavy` because a command probe is a real build/test run.
 */
export function handoffProbeDefsOf(probes: readonly SupervisedHandoffProbe[]): SupervisedHandoffProbeDef[] {
  return probes.map((probe, index) => {
    const argv = probe.command.split(/\s+/).filter(token => token !== '')
    return {
      id: `C${index + 1}`,
      taskId: probe.taskId,
      weight: 'heavy',
      spec: { kind: 'command', cmd: argv[0] ?? '', args: argv.slice(1) },
      enabled: true,
    }
  })
}

/**
 * The pre-flight probe rows (`guard.preflight`'s `probes`), from the same tokens.
 *
 * `guard.preflight` matches `probe.id` against `tasks[].id` (and `dependsOn`) to
 * recognize scripts that a task will create inside its declared scope; passing
 * the positional `C1`/`C2` id here breaks that lookup and causes false reds.
 */
export function handoffPreflightProbesOf(
  probes: readonly SupervisedHandoffProbe[],
): { readonly id: string; readonly cmd: string; readonly args: readonly string[] }[] {
  return handoffProbeDefsOf(probes).map(def => ({ id: def.taskId, cmd: def.spec.cmd, args: def.spec.args }))
}

/** The pre-flight task rows: plan scope + dependencies, no titles needed. */
export function handoffPreflightTasksOf(
  tasks: readonly SupervisedHandoffTask[],
): { readonly id: string; readonly scope: readonly string[]; readonly dependsOn?: readonly string[] }[] {
  return tasks.map(task => ({
    id: task.id,
    scope: task.scope.map(entry => normalizeScopePath(entry)),
    ...(task.dependsOn === undefined || task.dependsOn.length === 0 ? {} : { dependsOn: [...task.dependsOn] }),
  }))
}

/**
 * Merge a validated card with a validated click.
 *
 * The human's edit wins (`payload.tasks` / `payload.probes`), then the merged
 * pair is re-checked as a pair — an edited probe that names a deleted task is a
 * refusal, never a run with a dead probe.
 */
export function supervisedHandoffPlanOf(
  details: SupervisedHandoffDetails,
  payload: SupervisedHandoffPayload,
): { readonly ok: true; readonly plan: SupervisedHandoffPlan } | { readonly ok: false; readonly reason: string } {
  const tasks = payload.tasks ?? details.tasks
  const probes = payload.probes ?? details.probes
  const problems = [...handoffPlanProblemsOf(tasks, probes), ...handoffTableProblemsOf(tasks)]
  if (problems.length > 0) return { ok: false, reason: problems.join('; ') }
  return {
    ok: true,
    plan: {
      tasks,
      probes,
      // The ONLY source of strict / worktree: the human's explicit booleans.
      // The payload schema already refuses anything that is not a real boolean,
      // so `payload.strict` is true only when the click said `true` — a card's
      // `recommendations.wantStrict` is never read here.
      strict: payload.strict,
      useWorktree: payload.useWorktree,
      visualEnabled: payload.visualEnabled,
      dangerFullAccess: payload.dangerFullAccess,
      ...(payload.executor === undefined ? {} : { executor: payload.executor }),
      ...(payload.executorFallback === undefined ? {} : { executorFallback: payload.executorFallback }),
      ...(payload.evaluator === undefined ? {} : { evaluator: payload.evaluator }),
      ...(payload.evaluatorFallback === undefined ? {} : { evaluatorFallback: payload.evaluatorFallback }),
      ...(payload.visual === undefined ? {} : { visual: payload.visual }),
      ...(payload.worktreeFrom === undefined || payload.worktreeFrom === ''
        ? {}
        : { worktreeFrom: payload.worktreeFrom }),
    },
  }
}

/** The compact summary a decision records (and a card shows), from a pre-flight report. */
export interface HandoffCheckSummary {
  readonly id: string
  readonly level: 'green' | 'yellow' | 'red' | 'gray'
  readonly title: string
  readonly detail: string
  readonly fix?: string
}

/** True when at least one check is a red light — the one thing that blocks a launch. */
export function handoffBlockedByOf(checks: readonly HandoffCheckSummary[]): boolean {
  return checks.some(check => check.level === 'red')
}

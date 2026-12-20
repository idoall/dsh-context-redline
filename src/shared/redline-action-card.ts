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
import {
  acceptanceScopeProblemsOf,
  cardPlanProblemsOf,
  SUPERVISED_HANDOFF_TASK_KINDS,
  writeScopeOf,
  type CardPlanProblem,
  type SupervisedHandoffTaskKind,
} from './redline-card-plan'
import { strictModeDecisionOf, type StrictModeDecision } from './redline-strict-mode'
import { permissionPresetOf, type DangerFullAccess } from './redline-permission'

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

/**
 * 一条「引入既有产物」声明（`docs/26` R1/B1）。
 *
 * 为什么必须结构化：真实事故里「把上一轮工作树里的两个脚本搬进来」只写在散文
 * 里，校验器看不见，只能看到「这个脚本不存在」并判红。`from` 是来源文件的绝对
 * 路径（跨工作树只有绝对路径不含歧义），`path` 是运行目录里的落点，会被自动计入
 * 该任务的写域。合法性（绝对来源、无 `..`、无 `.git/`、来源可读）在
 * `shared/redline-card-plan` 与 `host/card-lint` 里判，这里只描述形状。
 */
export const supervisedHandoffCarryInSchema = z.object({
  from: z.string().trim().min(1).max(1000),
  path: z.string().trim().min(1).max(300),
}).strict()

/**
 * 任务类型（kind）的词表与读法：唯一一份在 `shared/redline-card-plan`。
 *
 * 为什么不在这里定义：计划判定（`cardPlanProblemsOf`）要读同一个词表，而本文件是
 * 它的下游 —— 词表放在下游、判定放在上游，import 就会绕成环。所以词表跟着判定走，
 * 这里只原样再导出：卡片 schema、自检 CLI、台账与验收判定仍然从同一个名字读同一份值。
 */
export {
  DEFAULT_TASK_KIND,
  SUPERVISED_HANDOFF_TASK_KINDS,
  isTaskKindOf,
  taskKindOf,
} from './redline-card-plan'
export type { SupervisedHandoffTaskKind } from './redline-card-plan'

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
  /**
   * 这条任务该产出什么：`behavior` 改行为、`refactor` 只重构不改行为、
   * `docs` 只写文档与证据、`experiment` 实验/调优（多轮对比调参，每轮把假设与
   * 实测记入笔记与证据，至少一条探针验证）。
   *
   * **可选、且不设默认值**（不是 `.default('behavior')`）：缺省=behavior 是读台账时
   * 的判定（{@link taskKindOf}），不是写进 JSON 的一个键。这样一张没写 kind 的旧卡
   * 发出去的 `guard.prepare` 入参与改动前逐字相同，冻结哈希也不会因为多了个键而变。
   */
  kind: z.enum(SUPERVISED_HANDOFF_TASK_KINDS, {
    error: `kind 只能是 ${SUPERVISED_HANDOFF_TASK_KINDS.join('、')}：behavior 改行为，refactor 只重构不改行为，docs 只写文档与证据，experiment 实验/调优`,
  }).optional(),
  /** 引入既有产物：落点自动进入本任务写域，发车后真实复制到运行目录。 */
  carryIn: z.array(supervisedHandoffCarryInSchema).max(50).optional(),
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
 * defaults, and never a mode switch: strict mode is decided by the host from the
 * card's shape (`shared/redline-strict-mode`), so `wantStrict` below is
 * **deprecated** — kept only so cards already in a session's history still
 * render; nothing reads it.
 */
export const supervisedHandoffRecommendationsSchema = z.object({
  executorEffort: z.string().trim().max(64).optional(),
  evaluatorEffort: z.string().trim().max(64).optional(),
  wantVisualWitness: z.boolean().optional(),
  /** 已废弃、无人读取：只为历史卡片仍能通过 schema（`docs/26` §十七）。 */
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
  /**
   * 预估花费（体检第 7 项）：一句量级描述，例如「约 20 万 tokens / 半天」。
   *
   * 缺省不是 schema 错误（旧卡照常渲染），而是体检第 7 项红 —— **必须填**；它不设上限、
   * 不影响发车预算，但有红不发车（`docs/30` 第 7 项）。
   */
  costEstimate: z.string().trim().max(200).optional(),
  recommendations: supervisedHandoffRecommendationsSchema.optional(),
}).strict().superRefine((value, ctx) => {
  // 计划级问题只有一份判定（`shared/redline-card-plan`）：重复 ID、悬空探针/依赖、
  // 不安全或整仓 scope、引入形状、无依赖的写域重叠、验收点名越界路径，全在这里
  // 一次判完。卡片预检、发车预检与自检 CLI 调同一个函数，结论不可能再互相矛盾。
  for (const problem of handoffPlanProblemsOf(value.tasks, value.probes)) {
    ctx.addIssue({ code: 'custom', message: problem.message })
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
 * `useWorktree`、`visualEnabled` 与 `dangerFullAccess` 是**必填**布尔量：
 * 「缺省」不等于「关」，漏掉一个就会带着人从没见过的模式静默启动。
 * `strict` 自 `docs/26` §十七 起**不再由载荷决定**（严格模式由宿主按卡片形状
 * 判定，见 `shared/redline-strict-mode`）。它仍然可选地被接收，只为让重启前
 * 已经加载在浏览器里的旧卡片能点下去；值被**忽略**，`true` 也换不来 enforce。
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
  /** 已废弃、被忽略：保留形状只为旧客户端能点下去（见上面的说明）。 */
  strict: z.boolean().optional(),
  dangerFullAccess: z.boolean(),
  useWorktree: z.boolean(),
  worktreeFrom: z.string().trim().max(200).optional(),
  tasks: z.array(supervisedHandoffTaskSchema).min(1).max(MAX_TASKS).optional(),
  probes: z.array(supervisedHandoffProbeSchema).max(MAX_PROBES).optional(),
  /**
   * 人工在卡上补/改的成本量级（体检第 7 项）。
   *
   * 非空时**优先于** `details.costEstimate`；空串按缺省处理（载荷里干脆不出现这个
   * 键），否则老卡的冻结指纹会因为一个空键而改变。它不是必填：没填就回落到卡里的值。
   */
  costEstimate: z.string().trim().max(200).optional(),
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
  /** 实际生效的成本量级：人工值优先，否则卡里的值；两者都没有 = 缺省（不出这个键）。 */
  readonly costEstimate?: string
  /** 严格模式判定：宿主照此下发 `enforcement`，卡片照此只读显示结论。 */
  readonly strictMode: StrictModeDecision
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

/**
 * Cross-field problems of a task/probe pair, as readable sentences.
 *
 * 判定本身**不在**这里：它就是 `shared/redline-card-plan` 的
 * `cardPlanProblemsOf` + `acceptanceScopeProblemsOf`（三处入口共用的一份）。
 * 这个薄包装只负责把问题收成一个数组，绝不再写第二套规则。
 *
 * 为什么**不传** `caseInsensitive`：这个包装也跑在浏览器里（卡体挂在页面上），
 * 而浏览器侧读不到磁盘（探测的是运行目录）。所以这里只判与磁盘无关的那一半 ——
 * 落点字面相同的冲突（跨任务/跨条目），大小写只差一点的落点交给 host 侧（预检与
 * 自检 CLI 都取 `caseInsensitiveFileSystemAt()` 的结果）。宁可少拦一种在浏览器里
 * 判不了的写法，也不在这里复制一份探测：那份事实只有一个来源。
 */
function handoffPlanProblemsOf(
  tasks: readonly SupervisedHandoffTask[],
  probes: readonly SupervisedHandoffProbe[],
): CardPlanProblem[] {
  return [...cardPlanProblemsOf(tasks, probes), ...acceptanceScopeProblemsOf(tasks)]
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
      // 第四列是**写域**，不是“手写的 scope 清单”：引入的路径必须在这里，否则
      // 运行期它既不可提交、也不在写域里（`docs/26` R1/B1）。
      writeScopeOf(task).join(','),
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

/**
 * The pre-flight task rows: plan scope + dependencies + declared kind, no titles needed.
 *
 * `kind` 必须转发：发车预检要在 `tasks.plan` 判「声明 refactor 的任务有没有探针」，
 * 而它只看得到这份载荷。少传这一个字段，同一条规则在自检 CLI 会报、在预检却沉默
 * （R4 的「同一结论」就断了）。缺字段时**不出这个键**，历史载荷逐字不变。
 */
export function handoffPreflightTasksOf(
  tasks: readonly SupervisedHandoffTask[],
): {
  readonly id: string
  readonly acceptance: string
  readonly scope: readonly string[]
  readonly dependsOn?: readonly string[]
  readonly carryIn?: readonly { readonly from: string; readonly path: string }[]
  readonly kind?: SupervisedHandoffTaskKind
}[] {
  return tasks.map(task => ({
    id: task.id,
    // 每条验收都带上：验收写域一致性（R3）就在这份文本上判，少传一个字段就等于
    // 让那条规则在预检里永远沉默。
    acceptance: task.acceptance.join('；'),
    scope: writeScopeOf(task),
    ...(task.dependsOn === undefined || task.dependsOn.length === 0 ? {} : { dependsOn: [...task.dependsOn] }),
    ...(task.carryIn === undefined ? {} : { carryIn: task.carryIn.map(entry => ({ from: entry.from, path: entry.path })) }),
    ...(task.kind === undefined ? {} : { kind: task.kind }),
  }))
}

/**
 * Merge a validated card with a validated click.
 *
 * The human's edit wins (`payload.tasks` / `payload.probes`), then the merged
 * pair is re-checked as a pair — an edited probe that names a deleted task is a
 * refusal, never a run with a dead probe.
 *
 * 例外只有一条：`carryIn` 在载荷**省略**这个字段时从**卡片**回填（按任务 id）。
 * 卡片界面不编辑引入声明（回传的行只有 id/title/acceptance/scope），如果照搬
 * `payload.tasks`，一次普通的展开 + 点击就会把全部引入声明丢掉 —— 预检照样通过，
 * 发车后什么都不落地。反过来：载荷**显式**给了 `carryIn`（schema 允许，包括 `[]`
 * 表示「这条这轮不要引入」）时，人的意图优先，绝不能被卡片静默覆盖（`docs/26` F17）。
 */
export function supervisedHandoffPlanOf(
  details: SupervisedHandoffDetails,
  payload: SupervisedHandoffPayload,
): { readonly ok: true; readonly plan: SupervisedHandoffPlan } | { readonly ok: false; readonly reason: string } {
  const tasks = payload.tasks === undefined ? details.tasks : carryInRestoredOf(payload.tasks, details.tasks)
  const probes = payload.probes ?? details.probes
  // 人工值优先（空串 = 没填，不写空键）；否则卡里的值。后续预检与发车都读这一个。
  const humanCost = payload.costEstimate?.trim() ?? ''
  const cardCost = details.costEstimate?.trim() ?? ''
  const costEstimate = humanCost !== '' ? humanCost : cardCost
  const problems = [
    ...handoffPlanProblemsOf(tasks, probes).map(problem => problem.message),
    ...handoffTableProblemsOf(tasks),
  ]
  if (problems.length > 0) return { ok: false, reason: problems.join('; ') }
  return {
    ok: true,
    plan: {
      tasks,
      probes,
      ...(costEstimate === '' ? {} : { costEstimate }),
      // 严格模式**不再**读 `payload.strict`（旧客户端的勾选）也不读卡片的
      // `recommendations.wantStrict`：两者都是「人猜的风险」，而风险写在形状里。
      // 判定只有一份（`shared/redline-strict-mode`），卡片与宿主各自取一次。
      strictMode: strictModeDecisionOf({ tasks, useWorktree: payload.useWorktree }),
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

/**
 * `guard.preflight` 的公共字段集合（宿主与客户端共用的唯一一份派生）。
 *
 * `visualEnabled` 是客户端 `GuardPreflightInput` 的形状；宿主自己的线调用按
 * `guard.preflight` 的参数形状把它包成 `visual: { enabled }`（channel 的映射不变）。
 */
export interface HandoffGuardPreflightFields {
  readonly tasks: ReturnType<typeof handoffPreflightTasksOf>
  readonly probes: ReturnType<typeof handoffPreflightProbesOf>
  readonly evaluator?: SupervisedHandoffRoute
  readonly evaluatorFallback?: SupervisedHandoffRoute
  readonly visualEnabled: boolean
  readonly worktree: boolean
  readonly worktreeFrom?: string
  readonly acceptance: string
  readonly goal: string
  readonly costEstimate?: string
  readonly guardTier: 'supervised'
  readonly permissionPreset?: DangerFullAccess
}

/**
 * plan → `guard.preflight` 公共字段派生：宿主 `preflightOf` 与客户端
 * `autoPreflightInputOf` 都必须走这一份，绝不再各自手写一份字段清单（P3-2）。
 *
 * 只派生两个调用方共有的字段；`op` / `sessionId` / `cardId` 与宿主线形状的
 * `visual` 包装由调用方各自补上。
 */
export function handoffGuardPreflightFieldsOf(
  plan: SupervisedHandoffPlan,
  card: Pick<SupervisedHandoffDetails, 'goal' | 'acceptance'>,
): HandoffGuardPreflightFields {
  const permissionPreset = permissionPresetOf(plan.dangerFullAccess)
  return {
    tasks: handoffPreflightTasksOf(plan.tasks),
    probes: handoffPreflightProbesOf(plan.probes),
    ...(plan.evaluator === undefined ? {} : { evaluator: plan.evaluator }),
    ...(plan.evaluatorFallback === undefined ? {} : { evaluatorFallback: plan.evaluatorFallback }),
    visualEnabled: plan.visualEnabled,
    worktree: plan.useWorktree,
    ...(plan.worktreeFrom === undefined ? {} : { worktreeFrom: plan.worktreeFrom }),
    acceptance: card.acceptance,
    goal: card.goal,
    ...(plan.costEstimate === undefined ? {} : { costEstimate: plan.costEstimate }),
    guardTier: 'supervised',
    ...(permissionPreset === undefined ? {} : { permissionPreset }),
  }
}

/**
 * 把卡片里的 `carryIn` 按**任务 id** 回填到点击载荷的计划行上。
 *
 * 按 id 而不是按位置：载荷可能增删过任务，位置对不上就会把一条引入声明挂到别的
 * 任务上；id 不存在就**不带**，绝不为一个卡里没有的任务凭空发明声明。
 *
 * 只回填「载荷省略了 `carryIn`」的情况：载荷显式给了 `carryIn`（包括 `[]`）就是
 * 人明确表达过的意图，覆盖它等于把人说的话丢掉（`docs/26` F17）。
 */
function carryInRestoredOf(
  tasks: readonly SupervisedHandoffTask[],
  cardTasks: readonly SupervisedHandoffTask[],
): readonly SupervisedHandoffTask[] {
  const byId = new Map(cardTasks.map(task => [task.id, task]))
  return tasks.map((task) => {
    if (task.carryIn !== undefined) return task
    const declared = byId.get(task.id)?.carryIn
    if (declared === undefined || declared.length === 0) return task
    return { ...task, carryIn: declared }
  })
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

/* ------------------------------------------------------------------------- *
 * 「本会话上一张同类卡」的可比投影与三态比对（docs/26 §二十一）
 * ------------------------------------------------------------------------- */

/** 一张卡在比对里**唯一**被看得见的东西。 */
export interface HandoffComparableTask {
  readonly id: string
  readonly title: string
  /** 写域（含引入落点），顺序不重要 —— 比较前排序。 */
  readonly scope: readonly string[]
  readonly dependsOn: readonly string[]
  readonly carryIn: readonly { readonly from: string; readonly path: string }[]
}

export interface HandoffComparablePlan {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly tasks: readonly HandoffComparableTask[]
  /**
   * 探针按声明顺序比较：顺序本身是人的设计（先跑谁、后跑谁）。
   *
   * 任务与探针的**嵌套验收文本**不在比较域里（`docs/26` §二十一 K9）：验收是任务的细节，
   * 不是计划的形状，把它算进差异只会让"改了一条验收"被读成"换了一份计划"。
   */
  readonly probes: readonly { readonly taskId: string; readonly command: string }[]
}

/** 差异类别；顺序就是渲染顺序。 */
export const HANDOFF_DIFF_FIELDS = ['goal', 'acceptance', 'discipline', 'tasks', 'probes'] as const

export type HandoffDiffField = (typeof HANDOFF_DIFF_FIELDS)[number]

/**
 * 三态，没有第四种（`docs/26` §二十一）。
 *
 * `fresh` 不是错误也不是警告：全新会话（或人只是把上一张卡的文字粘进来）就该什么都不显示。
 */
export type HandoffPlanComparison =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'same' }
  | { readonly kind: 'diff'; readonly fields: readonly HandoffDiffField[] }

/** 把一张卡压成可比投影。**
 *
 * 为什么要有这一层：宿主只把**投影**发回客户端（不是整张卡的正文），于是"什么算同一份
 * 计划"这条规则只存在于这里一份；宿主不判等，客户端也不判等。
 */
export function comparablePlanOf(details: SupervisedHandoffDetails): HandoffComparablePlan {
  return {
    goal: details.goal.trim(),
    acceptance: details.acceptance.trim(),
    discipline: details.discipline.trim(),
    tasks: details.tasks.map(task => ({
      id: task.id,
      title: task.title,
      // 写域顺序不是设计意图：`a,b` 与 `b,a` 是同一个写域。
      scope: [...writeScopeOf(task)].sort(),
      dependsOn: [...(task.dependsOn ?? [])].sort(),
      carryIn: (task.carryIn ?? [])
        .map(entry => ({ from: entry.from.trim(), path: entry.path.trim() }))
        .sort((left, right) => left.path.localeCompare(right.path) || left.from.localeCompare(right.from)),
    })),
    probes: details.probes.map(probe => ({ taskId: probe.taskId, command: probe.command.trim() })),
  }
}

/**
 * 严格解析线上传来的「上一张卡的可比投影」（`docs/26` §二十一）。
 *
 * 宿主与客户端都调用这一份 `comparablePlanOfWire`：
 * 任何一项不成形就整块丢弃（返回 `undefined` = `fresh`）—— 宁可少显示一句对比，
 * 也不拿半块数据去算差异。未知键与嵌套验收文本不在比较域，直接忽略。
 */
export function comparablePlanOfWire(raw: unknown): HandoffComparablePlan | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  const goal = typeof bag.goal === 'string' ? bag.goal : null
  const acceptance = typeof bag.acceptance === 'string' ? bag.acceptance : null
  const discipline = typeof bag.discipline === 'string' ? bag.discipline : null
  if (goal === null || acceptance === null || discipline === null) return undefined
  if (!Array.isArray(bag.tasks) || !Array.isArray(bag.probes)) return undefined
  const tasks: HandoffComparableTask[] = []
  for (const item of bag.tasks) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
    const task = item as Record<string, unknown>
    if (typeof task.id !== 'string' || typeof task.title !== 'string') return undefined
    if (!Array.isArray(task.scope) || !task.scope.every(entry => typeof entry === 'string')) return undefined
    if (!Array.isArray(task.dependsOn) || !task.dependsOn.every(entry => typeof entry === 'string')) return undefined
    if (!Array.isArray(task.carryIn)) return undefined
    const carryIn: { from: string; path: string }[] = []
    for (const entry of task.carryIn) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
      const shaped = entry as Record<string, unknown>
      if (typeof shaped.from !== 'string' || typeof shaped.path !== 'string') return undefined
      carryIn.push({ from: shaped.from, path: shaped.path })
    }
    tasks.push({
      id: task.id,
      title: task.title,
      scope: task.scope,
      dependsOn: task.dependsOn,
      carryIn,
    })
  }
  const probes: { taskId: string; command: string }[] = []
  for (const item of bag.probes) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
    const probe = item as Record<string, unknown>
    if (typeof probe.taskId !== 'string' || typeof probe.command !== 'string') return undefined
    probes.push({ taskId: probe.taskId, command: probe.command })
  }
  return { goal, acceptance, discipline, tasks, probes }
}

function sameTask(left: HandoffComparableTask, right: HandoffComparableTask): boolean {
  return left.id === right.id
    && left.title.trim() === right.title.trim()
    && left.scope.length === right.scope.length && left.scope.every((path, at) => path === right.scope[at])
    && left.dependsOn.length === right.dependsOn.length && left.dependsOn.every((dep, at) => dep === right.dependsOn[at])
    && left.carryIn.length === right.carryIn.length
    && left.carryIn.every((entry, at) => entry.from === right.carryIn[at]?.from && entry.path === right.carryIn[at]?.path)
}

/** 两份投影的差异类别，按 {@link HANDOFF_DIFF_FIELDS} 的固定顺序。 */
export function handoffDiffFieldsOf(
  previous: HandoffComparablePlan,
  current: HandoffComparablePlan,
): HandoffDiffField[] {
  const fields: HandoffDiffField[] = []
  if (previous.goal !== current.goal) fields.push('goal')
  if (previous.acceptance !== current.acceptance) fields.push('acceptance')
  if (previous.discipline !== current.discipline) fields.push('discipline')
  const tasksSame = previous.tasks.length === current.tasks.length
    && previous.tasks.every((task, at) => {
      const other = current.tasks[at]
      return sameTask(task, other)
    })
  if (!tasksSame) fields.push('tasks')
  const probesSame = previous.probes.length === current.probes.length
    && previous.probes.every((probe, at) => probe.taskId === current.probes[at]?.taskId
      && probe.command === current.probes[at]?.command)
  if (!probesSame) fields.push('probes')
  return fields
}

/**
 * 上一张卡 vs 本卡：`same` / `diff`（`fresh` 由调用方在"找不到上一张"时给出）。
 *
 * 为什么 `fresh` 不在这里返回：只有调用方知道会话里有没有前一张有效卡；这个函数拿到的
 * 两份投影都已经存在。
 */
export function compareHandoffPlans(
  previous: HandoffComparablePlan,
  current: HandoffComparablePlan,
): HandoffPlanComparison {
  const fields = handoffDiffFieldsOf(previous, current)
  return fields.length === 0 ? { kind: 'same' } : { kind: 'diff', fields }
}

/**
 * 三态的**唯一**入口：上一张卡不存在就是 `fresh`（`docs/26` §二十一 K1/K10）。
 *
 * 为什么把"缺投影 = fresh"放在这里而不是组件里：这是本次比对里唯一一条会悄悄说错的
 * 判断 —— 把 `undefined` 当成 `same`（或当成任何默认值）会让人看到一句没有依据的结论。
 * 放在纯函数里，它才能被单测守住。
 */
export function handoffComparisonOf(
  previous: HandoffComparablePlan | undefined,
  current: HandoffComparablePlan,
): HandoffPlanComparison {
  return previous === undefined ? { kind: 'fresh' } : compareHandoffPlans(previous, current)
}

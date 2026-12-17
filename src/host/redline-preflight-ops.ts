/**
 * The pre-flight redline op: `guard.preflight`, the checks it composes and the
 * worktree/ownership probes those checks need.
 *
 * PURE MOVE out of `src/host/redline-channel.ts` (v4.4 split, T5): every
 * declaration below is byte-identical with the one it replaced, so behaviour is
 * unchanged. Dependencies run strictly one way — this module imports
 * `./redline-domain` and shared/external modules, NEVER `./redline-channel` and
 * never another op module. The channel imports `guardPreflight` back for its one
 * op table and re-exports the five pre-flight names verbatim.
 *
 * The op is a DIAGNOSTIC (`docs/21` §4.11): red lights are reported inside
 * `checks`, never as an RPC failure (`ok` stays true), and the whole list is
 * read-only by construction — which is what makes concurrent calls safe.
 */
import { access, realpath, stat } from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  dshHomeOf,
  fail,
  isDirectoryPath,
  metaAt,
  sessionIdOf,
  withinRepository,
  type RedlineOpHandler,
} from './redline-domain'
import { firstJsonObject } from '../shared/redline-json'
import { REDLINE_ERROR } from '../shared/redline-errors'
import { redlineOk, type RedlineCall, type RedlineEnvelope } from '../shared/redline-route'
import type { ExamReport } from '../shared/redline-exam'
import { effectiveCwdOf } from './effective-cwd'
import { dshWorktreeServiceOf, isSafeBaseBranchRef } from './dsh-worktree'
import { checkoutUsability, dirtyRefusalOf, hasGit, hasRef, repoFacts } from './goal-supervisor/git'
import {
  acceptanceNeedsVisualEvidence, locateRunRoot, pluginDataRunRoot, pluginDataRunsRoot, VISUAL_EVIDENCE_TERMS,
} from './goal-supervisor/run-location'
import { probeEnv, shellishProbeArg } from './goal-supervisor/probes'
import { parseGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import { GuardStore } from './goal-supervisor/store'
import { isBroadScopePath, isSafeScopePath, normalizeScopePath } from './goal-supervisor/scope'
import type { GuardState } from './goal-supervisor/schema'
import { DANGER_FULL_ACCESS, isDangerFullAccess } from '../shared/redline-permission'
import {
  acceptanceScopeProblemsOf,
  cardPlanProblemsOf,
  isTaskKindOf,
  SUPERVISED_HANDOFF_TASK_KINDS,
  type CardPlanProblem,
  type CardPlanTaskView,
  type SupervisedHandoffTaskKind,
} from '../shared/redline-card-plan'
import {
  SUPERVISED_HANDOFF_ACTION,
  comparablePlanOf,
  supervisedHandoffDetailsSchema,
  type HandoffComparablePlan,
} from '../shared/redline-action-card'
import {
  carryInDigestsOf,
  carryInLandingReportOf,
  carryInSourceProblemsOf,
  caseInsensitiveFileSystemAt,
  probeTargetLintOf,
  type CardLintProblem,
  type CaseInsensitiveAt,
  type CarryInLanding,
  type CarryInLandingReport,
} from './card-lint'

// ── M5 · guard.preflight ────────────────────────────────────────────────────
//
// 发车前 3 秒的只读体检（docs/21 §4.11）：判官路由最小 JSON 探活、探针命令可执行性、
// 任务 scope 顶层路径存在性、规则一致性。**零副作用**：不写文件、不建会话、不改台账，
// 也不真的起网络命令或探针 —— 命令只按 probeEnv() 的 PATH 解析。并发的多次调用因此
// 天然安全（只有读与幂等计算）。
//
// 红灯 ≠ RPC 失败：这是**诊断结果**，所以 ok 恒为 true，判据在 checks[].level。
// gray 表示“未配置、已跳过”，不是“通过”。

/** 判官路由慢于这个值时只是黄灯（docs/21 §4.11），不是失败。 */
export const PREFLIGHT_SLOW_ROUTE_MS = 25_000
/** 探活总上限：慢但活着的路由要被标黄，而不是被一刀切断。 */
export const PREFLIGHT_PING_TOTAL_MS = 45_000

export type PreflightLevel = 'green' | 'yellow' | 'red' | 'gray'

export interface PreflightCheck {
  readonly id: string
  readonly level: PreflightLevel
  readonly title: string
  readonly detail: string
  /** A one-click repair suggestion; present whenever the level is not green/gray. */
  readonly fix?: string
  /** Measured round trip for the two model checks. */
  readonly elapsedMs?: number
}

export interface PreflightReport {
  readonly ok: true
  readonly checks: readonly PreflightCheck[]
  readonly elapsedMs: number
  /**
   * 每条引入来源的只读指纹（F33）。
   *
   * 预检本身仍然零副作用：算哈希是读，指纹只进回答、不落盘。发车那一步把它带回来，
   * 用来证明「人确认之后来源没被改过」—— 否则落地的是谁都没看过的那份内容。
   */
  readonly carryInDigests?: readonly {
    readonly taskId: string
    readonly from: string
    readonly path: string
    readonly sha256: string
  }[]
  /**
   * 本会话里排在当前卡之前的最后一张同类卡的**可比投影**（`docs/26` §二十一）。
   *
   * 为什么发投影而不是结论：结论（same/diff）由 `shared/redline-action-card` 的纯函数算，
   * 而"当前这张卡"的正文只有客户端手里有（预检请求里没有 goal/discipline）。宿主只负责
   * **找到**上一张卡，判等仍然只有一份实现。
   *
   * 键整个缺失 = 没有可比对象（`fresh`）：全新会话、没有 `cardId`、没有
   * `actionCards` 服务、会话没有活跃 agent —— 都不是错误，也绝不阻塞预检。
   */
  readonly previousPlan?: HandoffComparablePlan
  /**
   * 体检 8 项（additive）：`checks` 是逐条现场检查，`exam` 是按用户口径归并后的 8 项。
   * 老调用方只读 `checks`，这个键的存在不会改变它们看到的任何一条。
   */
  readonly exam?: ExamReport
}

interface PreflightRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface PreflightProbe {
  /**
   * 探针归属的任务 id：调用方显式给了就用它，否则回退成 `cmd`（只为**文案**可读）。
   *
   * 回退值不是任务 id，所以必须能区分出来（{@link PreflightProbe.idGiven}）：
   * 拿 `node` 去任务表里找归属，会凭空多出一条「探针指向任务 node，但任务表里
   * 没有这个任务」的红灯（`docs/26` F16）。
   */
  readonly id: string
  /** 调用方是否**显式**提供了 `id`；回退出来的 `cmd` 不算。 */
  readonly idGiven: boolean
  readonly cmd: string
  readonly args: readonly string[]
}

export interface PreflightTask {
  readonly id?: string
  readonly scope: readonly string[]
  /** Optional predecessor task ids (5th column), used to tell planned probe scripts from typos. */
  readonly dependsOn?: readonly string[]
  /**
   * 显式「引入既有产物」（`docs/26` R1）。
   *
   * 预检必须看见它：探针指向一个只存在于别的工作树的脚本时，正确的结论是
   * 「发车后由该任务引入」，而不是「脚本不存在」。落点同时计入该任务写域。
   */
  readonly carryIn?: readonly { readonly from: string; readonly path: string }[]
  /**
   * Optional per-task criterion (additive, T5 B4).
   *
   * No current client sends it, and "absent" is NOT "empty": only an explicitly
   * empty string is reported, so an older caller keeps its historical answer.
   */
  readonly acceptance?: string
  /**
   * 这条任务声明的类型（`behavior` / `refactor` / `docs`）；缺省 = behavior。
   *
   * 预检要看得见它：声明 refactor 的任务必须在 `tasks.plan` 有一条能证明行为不变
   * 的探针，而这条判定与自检 CLI 共用同一份纯函数。缺字段时**不出这个键**，
   * 历史载荷与旧客户端的行为逐字不变。
   */
  readonly kind?: SupervisedHandoffTaskKind
}

export interface PreflightRequest {
  readonly cwd?: string
  readonly tasks: readonly PreflightTask[]
  readonly probes: readonly PreflightProbe[]
  readonly evaluator?: PreflightRoute
  readonly evaluatorFallback?: PreflightRoute
  readonly visualEnabled?: boolean
  readonly acceptance: string
  /** The dialog's「在独立工作树中运行」checkbox (`docs/23` §M3-2). */
  readonly worktree?: boolean
  /** Base branch/commit the checkout would be created from. */
  readonly worktreeFrom?: string
  /** The run id the dialog is about to use, so a taken `guard/<id>` branch is visible. */
  readonly runId?: string
  /**
   * The tier the dialog is about to start (`U18`).
   *
   * An L1 rule session owns no ledger, so the `.guard/worktrees/<runId>` fallback
   * has nothing to attach to and the host start is refused; for that tier a
   * missing worktree service is a RED light, not a yellow "will fall back".
   * Absent (an older caller) keeps the historical yellow answer unchanged.
   */
  readonly guardTier?: GuardTier
  /**
   * 调用方已经做过的权限勾选（`danger-full-access`，或没给）。
   *
   * 缺省不等于「关」：从没提供过这个开关的老调用方保持它历史上的答案，
   * 完全不出现权限行。
   */
  readonly permissionPreset?: 'danger-full-access'
  /**
   * 当前这张卡的 id（`docs/26` §二十一）。
   *
   * 只用来回答"往前找哪一张卡"，**绝不参与**任何判定：缺失时比对退化成 `fresh`，
   * 预检的其余结论逐字不变。
   */
  readonly cardId?: string
  /**
   * 卡片目标原文（体检第 1 项）。
   *
   * 缺省 = 旧调用方没给：第 1 项记灰（未提供），绝不把「没问」当成「目标为空」。
   */
  readonly goal?: string
  /** 卡片预估花费（体检第 7 项）：缺失即红；不设上限，也绝不参与预算。 */
  readonly costEstimate?: string
  /**
   * 显式「真跑探针」（体检第 6 项）。
   *
   * 缺省 / false = 保持预检的零副作用契约：第 6 项记灰并写明「未真跑」。
   */
  readonly dryRun?: boolean
  /** 卡上自带的判据指纹（体检第 8 项）；与当前常量不同即红。 */
  readonly expectedExamFingerprint?: string
}

const PREFLIGHT_PING_SYSTEM = '你是部署自检探针。只输出 JSON，不要解释。'
const PREFLIGHT_PING_PROMPT = '只输出 {"ok":true} 这一个 JSON 对象，不要任何其他文字。'

type PreflightParse<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

function preflightRouteOf(raw: unknown, label: string): PreflightParse<PreflightRoute | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: label + ' must be an object' }
  const bag = raw as Record<string, unknown>
  const provider = typeof bag.provider === 'string' ? bag.provider.trim() : ''
  const model = typeof bag.model === 'string' ? bag.model.trim() : ''
  if (provider === '' || model === '') return { ok: false, message: label + ' needs a non-empty provider and model' }
  const effort = bag.reasoningEffort
  if (effort !== undefined && typeof effort !== 'string') {
    return { ok: false, message: label + ' reasoningEffort must be a string' }
  }
  return {
    ok: true,
    value: {
      provider,
      model,
      ...(typeof effort === 'string' && effort.trim() !== '' ? { reasoningEffort: effort.trim() } : {}),
    },
  }
}

/** Validate every preflight parameter; one bad field is a structured refusal, never a guess. */
function preflightRequestOf(call: RedlineCall): PreflightParse<PreflightRequest> {
  const rawCwd = call.cwd
  if (rawCwd !== undefined && rawCwd !== null && (typeof rawCwd !== 'string' || rawCwd.trim() === '')) {
    return { ok: false, message: 'cwd must be a non-empty path' }
  }
  const cwd = typeof rawCwd === 'string' ? rawCwd.trim() : undefined
  if (cwd !== undefined && !isAbsolute(cwd)) return { ok: false, message: 'cwd must be an absolute path' }

  const rawTasks = call.tasks
  if (rawTasks !== undefined && rawTasks !== null && !Array.isArray(rawTasks)) {
    return { ok: false, message: 'tasks must be an array of task objects' }
  }
  const tasks: PreflightTask[] = []
  for (const entry of Array.isArray(rawTasks) ? rawTasks : []) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, message: 'each task must be an object' }
    }
    const bag = entry as Record<string, unknown>
    if (bag.id !== undefined && typeof bag.id !== 'string') return { ok: false, message: 'task id must be a string' }
    if (bag.title !== undefined && typeof bag.title !== 'string') return { ok: false, message: 'task title must be a string' }
    // 任务类型：给了就必须合法。拼错的 kind（`chore`）不能静默退回 behavior ——
    // 那会让一条声称「只重构」的任务逃过「必须有探针」的判定，而人以为自己声明过。
    if (bag.kind !== undefined && !isTaskKindOf(bag.kind)) {
      return {
        ok: false,
        message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' kind must be one of '
          + SUPERVISED_HANDOFF_TASK_KINDS.join('/') + ': ' + JSON.stringify(bag.kind),
      }
    }
    // The optional per-task criterion follows the same discipline as every other
    // field: explicitly given must be legal, never silently dropped.
    if (bag.acceptance !== undefined && typeof bag.acceptance !== 'string') {
      return {
        ok: false,
        message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' acceptance must be a string',
      }
    }
    const scope: string[] = []
    if (bag.scope !== undefined) {
      if (!Array.isArray(bag.scope)) {
        return { ok: false, message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' scope must be an array of paths' }
      }
      for (const raw of bag.scope) {
        if (!isSafeScopePath(raw)) {
          return {
            ok: false,
            message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' scope ' + JSON.stringify(raw)
              + ' must be a workspace-relative path without ..',
          }
        }
        const normalized = normalizeScopePath(raw)
        scope.push(/[\\/]$/.test(raw.trim()) ? `${normalized}/` : normalized)
      }
    }
    let dependsOn: string[] | undefined
    if (bag.dependsOn !== undefined) {
      if (!Array.isArray(bag.dependsOn) || !bag.dependsOn.every(dep => typeof dep === 'string')) {
        return {
          ok: false,
          message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' dependsOn must be an array of task ids',
        }
      }
      dependsOn = bag.dependsOn.map(dep => dep.trim()).filter(dep => dep !== '')
    }
    // 引入声明：形状错误是**调用方**的错（结构化 bad-request）；声明内容是否
    // 成立（来源可读、路径越界、.git/）是计划问题，留给下面的红灯判定。
    let carryIn: { from: string; path: string }[] | undefined
    if (bag.carryIn !== undefined && bag.carryIn !== null) {
      if (!Array.isArray(bag.carryIn)) {
        return { ok: false, message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' carryIn must be an array' }
      }
      const entries: { from: string; path: string }[] = []
      for (const entry of bag.carryIn) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          return { ok: false, message: 'each carryIn entry must be { from, path }' }
        }
        const shaped = entry as Record<string, unknown>
        if (typeof shaped.from !== 'string' || shaped.from.trim() === ''
          || typeof shaped.path !== 'string' || shaped.path.trim() === '') {
          return { ok: false, message: 'each carryIn entry needs a non-empty from and path' }
        }
        entries.push({ from: shaped.from.trim(), path: shaped.path.trim() })
      }
      if (entries.length > 0) carryIn = entries
    }
    tasks.push({
      ...(typeof bag.id === 'string' ? { id: bag.id } : {}),
      scope,
      ...(dependsOn !== undefined && dependsOn.length > 0 ? { dependsOn } : {}),
      ...(carryIn === undefined ? {} : { carryIn }),
      ...(typeof bag.acceptance === 'string' ? { acceptance: bag.acceptance } : {}),
      // 只在显式给出时出这个键：旧载荷的逐字形状不变。
      ...(bag.kind === undefined ? {} : { kind: bag.kind }),
    })
  }

  const rawProbes = call.probes
  if (rawProbes !== undefined && rawProbes !== null && !Array.isArray(rawProbes)) {
    return { ok: false, message: 'probes must be an array of probe objects' }
  }
  const probes: PreflightProbe[] = []
  for (const entry of Array.isArray(rawProbes) ? rawProbes : []) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, message: 'each probe must be an object' }
    }
    const bag = entry as Record<string, unknown>
    const cmd = typeof bag.cmd === 'string' ? bag.cmd.trim() : ''
    if (cmd === '') return { ok: false, message: 'each probe needs a non-empty cmd' }
    if (bag.args !== undefined
      && (!Array.isArray(bag.args) || !bag.args.every(arg => typeof arg === 'string'))) {
      return { ok: false, message: 'probe ' + cmd + ' args must be an array of strings' }
    }
    probes.push({
      id: typeof bag.id === 'string' && bag.id.trim() !== '' ? bag.id.trim() : cmd,
      idGiven: typeof bag.id === 'string' && bag.id.trim() !== '',
      cmd,
      args: Array.isArray(bag.args) ? bag.args : [],
    })
  }

  // 当前卡的 id（`docs/26` §二十一）。给了就必须合法：它是"往前找哪一张"的唯一依据，
  // 一个形状不对的值会让比对悄悄退化成 fresh，而人以为自己看到的是真实差异。
  let cardId: string | undefined
  const rawCardId = call.cardId
  if (rawCardId !== undefined && rawCardId !== null) {
    if (typeof rawCardId !== 'string') return { ok: false, message: 'cardId must be a string' }
    const trimmed = rawCardId.trim()
    if (trimmed.length > 200) return { ok: false, message: 'cardId is too long' }
    if (trimmed !== '') cardId = trimmed
  }

  const evaluator = preflightRouteOf(call.evaluator, 'evaluator')
  if (!evaluator.ok) return evaluator
  const evaluatorFallback = preflightRouteOf(call.evaluatorFallback, 'evaluatorFallback')
  if (!evaluatorFallback.ok) return evaluatorFallback

  let visualEnabled: boolean | undefined
  if (call.visual !== undefined && call.visual !== null) {
    if (typeof call.visual !== 'object' || Array.isArray(call.visual)) {
      return { ok: false, message: 'visual must be an object' }
    }
    const enabled = (call.visual as { enabled?: unknown }).enabled
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return { ok: false, message: 'visual.enabled must be a boolean' }
    }
    visualEnabled = enabled
  }

  if (call.acceptance !== undefined && call.acceptance !== null && typeof call.acceptance !== 'string') {
    return { ok: false, message: 'acceptance must be a string' }
  }

  // The worktree fields are tri-state on purpose: absent means "the dialog did
  // not offer it", and a wrong type is a refusal rather than a silent skip — a
  // preflight that quietly ignored `worktree` would report a green light for a
  // run the human asked to isolate.
  if (call.worktree !== undefined && typeof call.worktree !== 'boolean') {
    return { ok: false, message: 'worktree must be a boolean' }
  }
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') {
    return { ok: false, message: 'worktreeFrom must be a string' }
  }
  if (call.runId !== undefined && typeof call.runId !== 'string') {
    return { ok: false, message: 'runId must be a string' }
  }
  // 档位与其它参数同一条纪律：显式给了就必须合法，绝不当成"没给"。`null` 是
  // 调用方发出来的值，与 `guardTierArgOf` 一样按非法值拒绝，不静默忽略。
  let guardTier: GuardTier | undefined
  if (call.guardTier !== undefined) {
    const parsedTier = parseGuardTier(call.guardTier)
    if (!parsedTier.ok) return { ok: false, message: parsedTier.message }
    guardTier = parsedTier.tier
  }
  const worktreeFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom.trim() : ''
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  // 体检的新输入同样是三态：缺省 = 旧调用方没提供（对应项记灰），显式给了就按类型收，
  // 绝不把 `goal: 42` 静默读成空串 —— 那会把一项「没问」变成「目标为空」的红灯。
  const stringFieldOf = (raw: unknown, label: string): PreflightParse<string | undefined> => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined }
    if (typeof raw !== 'string') return { ok: false, message: label + ' must be a string' }
    return { ok: true, value: raw.trim() }
  }
  const goal = stringFieldOf(call.goal, 'goal')
  if (!goal.ok) return goal
  const costEstimate = stringFieldOf(call.costEstimate, 'costEstimate')
  if (!costEstimate.ok) return costEstimate
  const expectedExamFingerprint = stringFieldOf(call.expectedExamFingerprint, 'expectedExamFingerprint')
  if (!expectedExamFingerprint.ok) return expectedExamFingerprint
  if (call.dryRun !== undefined && typeof call.dryRun !== 'boolean') {
    return { ok: false, message: 'dryRun must be a boolean' }
  }
  // 权限勾选和其他输入一样守三态：缺省表示「调用方没有提供这一项」，任何不是
  // 那个唯一合法预设的取值都按拒绝处理，而不是静默地「假定已批准」。
  let permissionPreset: 'danger-full-access' | undefined
  if (call.permissionPreset !== undefined && call.permissionPreset !== null) {
    if (!isDangerFullAccess(call.permissionPreset)) {
      return { ok: false, message: 'permissionPreset must be "' + DANGER_FULL_ACCESS + '" when it is given' }
    }
    permissionPreset = DANGER_FULL_ACCESS
  }

  return {
    ok: true,
    value: {
      ...(cwd === undefined ? {} : { cwd }),
      tasks,
      probes,
      ...(evaluator.value === undefined ? {} : { evaluator: evaluator.value }),
      ...(evaluatorFallback.value === undefined ? {} : { evaluatorFallback: evaluatorFallback.value }),
      ...(visualEnabled === undefined ? {} : { visualEnabled }),
      acceptance: typeof call.acceptance === 'string' ? call.acceptance : '',
      ...(typeof call.worktree === 'boolean' ? { worktree: call.worktree } : {}),
      ...(worktreeFrom === '' ? {} : { worktreeFrom }),
      ...(runId === '' ? {} : { runId }),
      ...(guardTier === undefined ? {} : { guardTier }),
      ...(permissionPreset === undefined ? {} : { permissionPreset }),
      ...(cardId === undefined ? {} : { cardId }),
      ...(goal.value === undefined || goal.value === '' ? {} : { goal: goal.value }),
      ...(costEstimate.value === undefined ? {} : { costEstimate: costEstimate.value }),
      ...(call.dryRun === undefined ? {} : { dryRun: call.dryRun }),
      ...(expectedExamFingerprint.value === undefined || expectedExamFingerprint.value === ''
        ? {}
        : { expectedExamFingerprint: expectedExamFingerprint.value }),
    },
  }
}

/** The first JSON object in a reply, or null. Tolerant of a fenced or prefixed answer. */
interface PreflightPingResult {
  readonly ok: boolean
  readonly failure?: string
}

interface PreflightLlmFace {
  prepareCall?(
    config: Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{
    readonly config: Record<string, unknown>
    stream(options: Record<string, unknown>): AsyncIterable<unknown>
  }>
}

/** One minimal JSON round trip. Never spawns a process and never writes anything. */
async function pingJudgeRoute(ctx: Context, route: PreflightRoute): Promise<PreflightPingResult> {
  const llm = ctx.get('llm') as PreflightLlmFace | undefined
  if (typeof llm?.prepareCall !== 'function') return { ok: false, failure: 'this runtime exposes no model directory' }
  const prepareCall = llm.prepareCall.bind(llm)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('探活超过 ' + String(PREFLIGHT_PING_TOTAL_MS) + ' ms'))
    }, PREFLIGHT_PING_TOTAL_MS)
  })
  const attempt = async (): Promise<PreflightPingResult> => {
    const prepared = await prepareCall(
      {
        provider: route.provider,
        model: route.model,
        temperature: 0,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      },
      controller.signal,
    )
    const stream = prepared.stream({
      ...prepared.config,
      signal: controller.signal,
      system: PREFLIGHT_PING_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: PREFLIGHT_PING_PROMPT }] }],
      tools: [],
    })
    let text = ''
    const iterator = stream[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        const chunk = step.value as { text?: unknown; block?: { type?: unknown; text?: unknown } } | null
        if (chunk === null || typeof chunk !== 'object') continue
        // A text delta and a finished text block both count; a reasoning-only
        // answer carries no JSON and must be reported as such, not as success.
        if (typeof chunk.text === 'string') text += chunk.text
        else if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') text += chunk.block.text
      }
    } finally {
      try { void Promise.resolve(iterator.return?.()).catch(() => undefined) } catch { /* the classification below stands */ }
    }
    const trimmed = text.trim()
    if (trimmed === '') return { ok: false, failure: '模型返回空响应（EMPTY_RESPONSE）' }
    if (firstJsonObject(trimmed) === null) {
      return { ok: false, failure: '模型没有返回可解析的 JSON：' + trimmed.slice(0, 120) }
    }
    return { ok: true }
  }
  try {
    return await Promise.race([attempt(), deadline])
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    const message = error instanceof Error ? error.message.trim() : String(error)
    return {
      ok: false,
      failure: message !== ''
        ? message.slice(0, 200)
        : typeof code === 'string' && code !== '' ? code : '探活失败',
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function executableAt(path: string): Promise<{ readonly executable: boolean } | null> {
  try {
    await access(path, constants.X_OK)
    return { executable: true }
  } catch { /* fall through: it may exist without the execute bit */ }
  try {
    await access(path, constants.F_OK)
    return { executable: false }
  } catch {
    return null
  }
}

/** Resolve one probe command under probeEnv() PATH. Never executes it. */
async function resolveProbeCommand(
  cwd: string,
  cmd: string,
  dirs: readonly string[],
): Promise<{ readonly executable: boolean } | null> {
  // A command with a separator is a path; everything else is a PATH lookup.
  if (cmd.includes('/')) return await executableAt(isAbsolute(cmd) ? cmd : resolve(cwd, cmd))
  for (const dir of dirs) {
    const found = await executableAt(join(dir, cmd))
    if (found !== null) return found
  }
  return null
}

async function preflightModelCheck(
  ctx: Context,
  id: string,
  label: string,
  route: PreflightRoute | undefined,
): Promise<PreflightCheck> {
  const title = label + '探活'
  if (route === undefined) {
    return { id, level: 'gray', title, detail: label + '未配置，已跳过（沿用会话模型）' }
  }
  const startedAt = Date.now()
  const pinged = await pingJudgeRoute(ctx, route)
  const elapsedMs = Math.max(0, Math.round(Date.now() - startedAt))
  const label2 = route.reasoningEffort === undefined
    ? route.provider + '/' + route.model
    : route.provider + '/' + route.model + ' (' + route.reasoningEffort + ')'
  if (!pinged.ok) {
    return {
      id,
      level: 'red',
      title,
      detail: label2 + ' 最小 JSON 探活失败（' + String(elapsedMs) + ' ms）：' + (pinged.failure ?? '未知失败'),
      fix: '换一个可用的评估模型，或配置评估回退模型后再发车',
      elapsedMs,
    }
  }
  if (elapsedMs > PREFLIGHT_SLOW_ROUTE_MS) {
    return {
      id,
      level: 'yellow',
      title,
      detail: label2 + ' 最小 JSON 探活耗时 ' + String(elapsedMs) + ' ms（> '
        + String(PREFLIGHT_SLOW_ROUTE_MS) + ' ms），首轮判官很可能超时',
      fix: '换更快的模型，或下调评估 reasoning effort 以减少思考耗时',
      elapsedMs,
    }
  }
  return { id, level: 'green', title, detail: label2 + ' 最小 JSON 探活成功（' + String(elapsedMs) + ' ms）', elapsedMs }
}

/**
 * One probe argument that only a shell would understand.
 *
 * The DECISION is not made here: `shellishProbeArg` is the one rule the plugin
 * already applies when it freezes a probe into the ledger (`create.ts`), so the
 * pre-flight asks that function instead of keeping a second copy of the operator
 * list. What this file adds is the NAME of what was found — a row that says
 * "shell 语法" without saying `&&` sends the human hunting.
 */
interface ProbeShellIssue {
  readonly probeId: string
  readonly argument: string
  /** The operator inside `argument`, or `null` when the problem is quoting. */
  readonly operator: string | null
}

/** Name the operator inside an argument `shellishProbeArg` already rejected. */
function shellOperatorOf(argument: string): string | null {
  if (argument.includes('$(')) return '$(...)'
  if (argument.includes('`')) return '`'
  if (argument.includes('\n')) return '换行'
  if (argument.includes('&&')) return '&&'
  if (argument.includes('||')) return '||'
  if (argument.includes('>>')) return '>>'
  if (/^&>/.test(argument) || /^\d?>&\d$/.test(argument)) return argument
  if (argument === '>' || argument === '<' || argument === ';' || argument === '|') return argument
  return null
}

/**
 * 预检任务行 → 纯逻辑判定模块的任务视图。
 *
 * 为什么要有这层映射：预检的入参是**线上载荷**（id 可缺、acceptance 是单串），
 * 而判定规则只认一种形状。把“载荷怎么长”与“规则怎么判”分开，规则才能被三处
 * （自检 CLI、卡片预检、发车预检）共用而不各写一套适配。
 */
export function cardPlanTasksOf(tasks: readonly PreflightTask[]): CardPlanTaskView[] {
  return tasks.map((task, index) => ({
    id: typeof task.id === 'string' && task.id.trim() !== '' ? task.id.trim() : `#${String(index + 1)}`,
    acceptance: task.acceptance === undefined ? [] : [task.acceptance],
    scope: task.scope,
    ...(task.dependsOn === undefined ? {} : { dependsOn: task.dependsOn }),
    ...(task.carryIn === undefined ? {} : { carryIn: task.carryIn }),
    // 声明的类型要一进计划视图就带着：`cardPlanProblemsOf` 的 refactor 判定只看
    // 这个视图（与自检 CLI、卡片 schema 是同一份形状），这里丢掉就等于让那条规则
    // 在发车预检里永远沉默。
    ...(task.kind === undefined ? {} : { kind: task.kind }),
  }))
}

export async function preflightProbeCheck(
  cwd: string,
  probes: readonly PreflightProbe[],
  tasks: readonly PreflightTask[] = [],
): Promise<PreflightCheck> {
  const id = 'probes.commands'
  const title = '探针命令'
  if (probes.length === 0) return { id, level: 'gray', title, detail: '未配置探针命令，已跳过' }

  // ── shell shapes first (T5 A1/A2) ──────────────────────────────────────────
  // A probe is execFile-shaped: the arguments reach the binary verbatim, with no
  // quoting, no pipes and no redirection. An operator or an edge quote therefore
  // means the human wrote a SHELL line and the probe can never mean what it says.
  // An operator is a hard impossibility (red); a quote is a silent mismatch
  // (yellow). Neither ever runs anything here — this is a read-only diagnosis.
  const shellIssues: ProbeShellIssue[] = []
  for (const probe of probes) {
    const flagged = shellishProbeArg(probe.args)
    if (flagged === null) continue
    shellIssues.push({ probeId: probe.id, argument: flagged, operator: shellOperatorOf(flagged) })
  }
  if (shellIssues.length > 0) {
    const names = shellIssues.map(issue => '探针 ' + issue.probeId + ' 的参数「'
      + issue.argument.replace(/\n/g, '\\n') + '」'
      + (issue.operator === null ? '（引号）' : '（操作符 ' + issue.operator + '）'))
    const quoteOnly = shellIssues.every(issue => issue.operator === null)
    return {
      id,
      level: quoteOnly ? 'yellow' : 'red',
      title,
      detail: '探针里有只有 shell 才认识的内容（插件探针不经 shell，参数原样传给进程）：'
        + names.join('、') + '；该任务永远无法通过自己的探针',
      fix: '一个探针只写一条命令：去掉引号、管道与重定向，参数直接写裸值；确实需要 shell 语义时，把那一行写进脚本文件，再用 node 或脚本调用它',
    }
  }

  const env = probeEnv()
  const dirs = (env.PATH ?? '').split(':').filter(part => part !== '')
  const missing: string[] = []
  const notExecutable: string[] = []
  for (const probe of probes) {
    const found = await resolveProbeCommand(cwd, probe.cmd, dirs)
    if (found === null) missing.push(probe.cmd)
    else if (!found.executable) notExecutable.push(probe.cmd)
  }
  if (missing.length > 0) {
    return {
      id,
      level: 'red',
      title,
      detail: '在 probeEnv() 的 PATH 里找不到命令：' + missing.join('、') + '；该任务永远无法通过自己的探针',
      fix: '把命令改成 PATH 里真实存在的可执行文件，或删掉这个探针',
    }
  }

  // ── 脚本 / 脚本名 / 引入 / 计划新建（T5 A3/A4 + docs/26 R1/R2） ────────────
  // 「按发车后运行目录的基线判定」在这里落地：基线 = 目标基线（发起检出可读的
  // 事实）∪ 显式引入（carryIn）∪ 前置/本任务写域（发车后新建）。三者都不覆盖
  // 才是红。判定本身与自检 CLI 共用 `host/card-lint`，所以「同一条探针」在任何
  // 入口都不会得出两种结论。
  const views = cardPlanTasksOf(tasks)
  const broken: string[] = []
  const planned: string[] = []
  const unreadable: string[] = []
  for (const probe of probes) {
    const target = await probeTargetLintOf({
      root: cwd,
      tasks: views,
      probe: { taskId: probe.id, command: [probe.cmd, ...probe.args].join(' ') },
    })
    for (const problem of target.problems) {
      if (problem.level === 'red') broken.push(problem.message)
      else unreadable.push(problem.message)
    }
    if (target.note !== undefined) planned.push(target.note)
  }
  if (broken.length > 0) {
    return {
      id,
      level: 'red',
      title,
      detail: broken.join('；') + '；该任务永远无法通过自己的探针',
      fix: '把脚本路径/脚本名改成真实存在的那个（node 探针写相对运行目录的路径，pnpm 探针写 package.json 的 scripts 键名）；'
        + '要引入上一轮的产物，就在该任务上声明 carryIn: [{ from: <绝对源文件>, path: <运行目录落点> }]',
    }
  }
  if (unreadable.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: unreadable.join('；') + '；预检不执行任何命令，这一项无法确认',
      fix: '修好 package.json（必须是合法 JSON）后重新体检，或改用 node / 绝对路径调用脚本',
    }
  }

  if (notExecutable.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '命令存在但没有执行权限：' + notExecutable.join('、'),
      fix: '给文件加执行权限（chmod +x），或改用可执行的命令',
    }
  }
  if (planned.length > 0) {
    return {
      id,
      level: 'green',
      title,
      // 前缀是中性表述（`docs/26` F18）：`planned` 里三件事本来就说得很清楚 ——
      // 「发车后由 T1 引入」「由 T2 新建」「pnpx 目标在依赖装好后解析」。把它们
      // 一起套进「由对应任务引入或新建」一个前缀，会让 `pnpx` / `pnpm exec` 那一条
      // 读起来像「有个任务要新建它」，语义别扭且容易误导人改错卡。等级不变。
      detail: String(probes.length) + ' 个探针命令已通过解析；其中 ' + String(planned.length)
        + ' 项将在发车后解析（若是拼写错误，请先改探针或 scope）：' + planned.join('、'),
    }
  }
  return { id, level: 'green', title, detail: String(probes.length) + ' 个探针命令都能在 probeEnv() 下解析' }
}

/** Where one declared scope path stands against the workspace as it is today. */
type ScopePathState =
  | { readonly kind: 'present' }
  | { readonly kind: 'new' }
  | { readonly kind: 'blocked'; readonly at: string }

async function statsOrNull(path: string): Promise<Stats | null> {
  try { return await stat(path) } catch { return null }
}

/**
 * Classify one scope entry by the longest existing prefix of its path.
 *
 * A scope is a WRITE GRANT, not a claim that the path already exists. The handoff
 * card deliberately sends deliverables to `evidence/<topic>/<task>/`, which the
 * task itself creates, so "not there yet" is a legal new path — the run creates
 * it. Demanding the top-level path up front made every skill-generated card end
 * in a yellow light (2026-12-03), and the only shape that is provably unwritable
 * is an ancestor that is ALREADY a regular file.
 *
 * A wildcard segment ends the walk: nothing below a pattern can be probed, and
 * the existing prefix above it is enough to answer the question.
 */
export async function scopePathStateOf(cwd: string, entry: string): Promise<ScopePathState> {
  const wantsDir = /[\\/]$/.test(entry.trim())
  const segments = normalizeScopePath(entry)
    .split('/')
    .filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0) return { kind: 'present' }
  let current = cwd
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ''
    if (segment === '..' || /[*?]/.test(segment)) return { kind: 'present' }
    const found = await statsOrNull(join(current, segment))
    // A missing component is the boundary between "already there" and "the run
    // will create it": everything below it is created together with it.
    if (found === null) return { kind: 'new' }
    if (index === segments.length - 1) {
      if (wantsDir && !found.isDirectory()) return { kind: 'blocked', at: segments.join('/') }
      return { kind: 'present' }
    }
    // A regular file cannot have children; this path can never be written.
    if (!found.isDirectory()) return { kind: 'blocked', at: segments.slice(0, index + 1).join('/') }
    current = join(current, segment)
  }
  return { kind: 'present' }
}

/**
 * A scope that names git's own directory.
 *
 * Compared segment by segment on purpose: a string prefix test would also hit
 * `.github/workflows/ci.yml`, which is a perfectly ordinary deliverable.
 */
export function isGitInternalScope(entry: string): boolean {
  const segments = normalizeScopePath(entry).split('/').filter(segment => segment !== '' && segment !== '.')
  return segments[0] === '.git'
}

/**
 * 一条引入落点的状态词（F4）：每条单独标注，人才能看出是哪一条会出事。
 *
 * 过去只输出「N 条由 carryIn 在发车后引入」，把落点已在基线的那些并进「N 条
 * scope 已存在」里 —— 2026-12-09 那次发车失败，出事的那一条正是这样被看漏的。
 */
function carryInLandingLabelOf(verdict: CarryInLanding): string {
  switch (verdict.kind) {
    case 'absent': return '发车后引入'
    case 'same': return '与基线相同'
    case 'conflict': return '与基线冲突'
    default: return '无法核对基线'
  }
}

export async function preflightScopeCheck(
  cwd: string,
  tasks: readonly PreflightTask[],
  landing?: CarryInLandingReport,
): Promise<PreflightCheck> {
  const id = 'tasks.scope'
  const title = '任务 scope 路径'
  const entries = [...new Set(tasks.flatMap(task => task.scope))]
  if (entries.length === 0) return { id, level: 'gray', title, detail: '任务表没有声明 scope 路径，已跳过' }
  // ── grants that are not a grant (T5 B1) ────────────────────────────────────
  // `isBroadScopePath` is the same predicate `guard.prepare` refuses a card with
  // (`create.ts`), so the pre-flight names the same entries instead of inventing
  // a second definition of "whole workspace". `.git` is separate: it is not
  // broad, it is simply never a deliverable.
  const broad = entries.filter(entry => isBroadScopePath(entry))
  const gitInternal = entries.filter(entry => isGitInternalScope(entry))
  if (broad.length > 0 || gitInternal.length > 0) {
    const parts: string[] = []
    if (broad.length > 0) {
      parts.push('这些 scope 等于整仓写权限（发车时会被直接拒绝）：' + broad.join('、')
        + '；把每一条收到具体目录（例如 src/client/**），不要用 ** / * 这类整仓通配')
    }
    if (gitInternal.length > 0) {
      parts.push('这些 scope 指向 git 内部目录（不是交付物，永远不该授权写）：' + gitInternal.join('、'))
    }
    return {
      id,
      level: 'yellow',
      title,
      detail: parts.join('；'),
      fix: '把 scope 改成具体的工作区相对路径（例如 src/client/**、evidence/<主题>/<任务>/）',
    }
  }
  const present: string[] = []
  const fresh: string[] = []
  const blocked: string[] = []
  // 引入的落点不属于“还不存在”的猜测：它由 `carryIn` 在发车后**确定**落地
  // （`docs/26` R1/R2）。单独记一组，人看详情就知道这条路径为什么不必现在就有。
  const carried = new Set(tasks.flatMap(task => (task.carryIn ?? []).map(entry => normalizeScopePath(entry.path))))
  const introduced: string[] = []
  for (const entry of entries) {
    const state = await scopePathStateOf(cwd, entry)
    if (state.kind === 'blocked') blocked.push(entry + '（上级 ' + state.at + ' 是文件）')
    else if (state.kind === 'new' && carried.has(normalizeScopePath(entry))) introduced.push(entry)
    else if (state.kind === 'new') fresh.push(entry)
    else present.push(entry)
  }
  if (blocked.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '这些 scope 的上级已经是文件，永远写不进去：' + blocked.join('、'),
      fix: '把这些 scope 改到真实目录下（或删掉这条路径）；新目录本身不需要预先创建',
    }
  }
  const carriedLines = (landing?.entries ?? []).map(entry => entry.path + '（' + carryInLandingLabelOf(entry.verdict) + '）')
  const carriedConflict = (landing?.entries ?? []).some(entry => entry.verdict.kind === 'conflict')
  if (fresh.length > 0 || introduced.length > 0 || carriedLines.length > 0) {
    // 只拼**有内容**的子句：只有引入路径、没有新建 scope 时，旧写法会输出
    // 「0 条 scope 还不存在，将在发车后新建……：（无）」，一句话自相矛盾，人看不懂
    // 该改什么。等级与判定不变，只是把这句话说完整。
    const parts: string[] = []
    if (present.length > 0) parts.push(String(present.length) + ' 条 scope 已存在')
    if (fresh.length > 0) {
      parts.push(String(fresh.length) + ' 条将在发车后新建（若是拼写错误，请先改 scope）：' + fresh.join('、'))
    }
    if (carriedLines.length > 0) {
      parts.push(String(carriedLines.length) + ' 条引入：' + carriedLines.join('、'))
    } else if (introduced.length > 0) {
      parts.push(String(introduced.length) + ' 条由 carryIn 在发车后引入：' + introduced.join('、'))
    }
    if ((landing?.notes.length ?? 0) > 0) parts.push(...(landing?.notes ?? []))
    // 冲突本身由 `tasks.plan` 判红并给改法；这一行只负责把**每一条**列出来，
    // 所以它升到黄（有人看得到）而不抢那条红灯的判定权。
    return {
      id,
      level: carriedConflict ? 'yellow' : 'green',
      title,
      detail: parts.join('；'),
      ...(carriedConflict
        ? { fix: '把冲突的那条引入改成「写进该任务 scope 就地改」，或先把上一轮分支的改动合进基线再发车' }
        : {}),
    }
  }
  return { id, level: 'green', title, detail: String(entries.length) + ' 条 scope 路径都存在' }
}

/** 计划一致性判定的一次完整结论：逐条问题 + 落点报告。 */
export interface PreflightPlanAudit {
  readonly problems: readonly CardPlanProblem[]
  readonly landing: CarryInLandingReport
}

/**
 * 计划级问题列表（与磁盘无关的规则 + 引入来源可读性 + 传入的落点问题）。
 *
 * 唯一组装点：`preflightPlanAuditOf`（宿主 `guard.preflight` 与自检 CLI 的
 * `--json-card` 都走它），规则本身仍在 `shared/redline-card-plan` 与
 * `host/card-lint`，这里不写第二套。
 */
async function planProblemsOf(
  tasks: readonly PreflightTask[],
  probes: readonly PreflightProbe[],
  caseFacts: CaseInsensitiveAt,
  landingProblems: readonly CardLintProblem[],
): Promise<CardPlanProblem[]> {
  const views = cardPlanTasksOf(tasks)
  const planProblems = [
    // 归属判定的两条门槛，都是「不许制造新误报」（`docs/26` F16）：
    //   · 任务表为空时，探针归属无从判定 —— 任务表缺失本身是另一个问题，再叠一条
    //     「表里没有这个任务」只会把「没有表」说成「没这个任务」。自检 CLI 也是在
    //     `planTasks.length === 0` 时跳过归属判定，这里与它对齐；
    //   · 只有调用方**显式**给了 `probe.id` 的探针才参与归属判定。历史调用方只传
    //     cmd/args，`preflightRequestOf` 会把 id 回退成 `cmd`（例如 `node`），那
    //     不是任务 id，拿它判归属就会给一张本来没有问题的卡多出一条红灯。
    // 探针表必须是真的那一份：`cardPlanProblemsOf` 里「探针指向不存在的任务」
    // （`probe.task.unknown`）只有在看得到探针时才判得出来。预检的探针 id
    // 就是它归属的任务 id（`handoffPreflightProbesOf`）。
    ...cardPlanProblemsOf(
      views,
      tasks.length === 0
        ? []
        : probes
          .filter(probe => probe.idGiven)
          .map(probe => ({ taskId: probe.id, command: [probe.cmd, ...probe.args].join(' ') })),
      // 引入落点冲突（F22）跟着运行目录的大小写语义判：与 `landCarryIn` /
      // `prepareGuardRun` 用的是同一个辅助函数，三处不可能一个拒绝一个放行。
      { caseInsensitive: caseFacts.caseInsensitive },
    ),
    ...acceptanceScopeProblemsOf(views),
  ]
  const carryInProblems = await carryInSourceProblemsOf(views)
  return [
    ...planProblems,
    ...carryInProblems,
    ...landingProblems,
  ]
}

/**
 * 计划一致性的唯一入口：大小写事实只探一次，落点 vs 基线只算一次，再交给同一组规则。
 *
 * 自检 CLI 直接输出这里的逐条问题码；宿主 `guard.preflight` 把同一组问题压成
 * `tasks.plan` 一行，并用同一份 `landing` 渲染 scope 行。同一张卡在两处因此同红同绿。
 */
export async function preflightPlanAuditOf(input: {
  readonly cwd: string
  readonly tasks: readonly PreflightTask[]
  readonly probes: readonly PreflightProbe[]
  readonly baseRef?: string
}): Promise<PreflightPlanAudit> {
  const caseFacts = await caseInsensitiveFileSystemAt(input.cwd)
  const landing = await carryInLandingReportOf({
    baseCwd: input.cwd,
    tasks: cardPlanTasksOf(input.tasks),
    ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
    caseInsensitive: caseFacts.caseInsensitive,
  })
  const problems = await planProblemsOf(input.tasks, input.probes, caseFacts, landing.problems)
  return { problems, landing }
}

function planCheckOf(problems: readonly CardPlanProblem[]): PreflightCheck | null {
  if (problems.length === 0) return null
  return {
    id: 'tasks.plan',
    level: 'red',
    title: '计划一致性',
    detail: problems.map(problem => problem.message).join('；') + '；带病发车只会把计划问题推到任务执行时才炸，先改卡',
    // 修复建议必须**可执行**：每条红灯旁边都得有能点掉它的做法，否则这行红灯只是
    // 拦人。落点冲突（F22）单独说清楚：同一个落点只能被一条声明占用。
    fix: '改卡片计划：写域重叠的任务加 dependsOn（或拆开目录）、验收点名要写的路径放进该任务 scope、'
      + '引入声明写绝对来源路径且落点在写域内、同一个引入落点只留给一条声明（或换成不互相包含的目录）',
  }
}

function preflightVisualRule(request: PreflightRequest): PreflightCheck {
  const id = 'rules.visual'
  const title = '视觉验收一致性'
  if (!acceptanceNeedsVisualEvidence([request.acceptance])) {
    // The same SSOT the task audit uses decides this too: an explicit
    // "无需截图" is an exemption, not the contradiction this row looks for.
    return {
      id,
      level: 'green',
      title,
      detail: VISUAL_EVIDENCE_TERMS.test(request.acceptance)
        ? '验收已声明无需视觉证据，已豁免'
        : '验收没有点名截图/视觉证据，无需视觉见证',
    }
  }
  if (request.visualEnabled === true) {
    return { id, level: 'green', title, detail: '验收点名截图/UAT，且已开启视觉见证' }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '验收点名截图/有头 UAT，但 visual.enabled 未开启：判官会一直索要一份不存在的视觉证据',
    fix: '开启「视觉见证（visual.enabled）」并指定支持图片输入的见证模型，或从验收里删掉截图/UAT 要求',
  }
}

function preflightEvaluatorFallbackRule(request: PreflightRequest): PreflightCheck {
  const id = 'rules.evaluator-fallback'
  const title = '评估模型回退'
  const route = request.evaluator
  if (route === undefined) {
    return { id, level: 'gray', title, detail: '未单独配置评估模型（沿用会话模型），已跳过' }
  }
  if (request.evaluatorFallback !== undefined) {
    return { id, level: 'green', title, detail: '评估模型与回退模型都已配置' }
  }
  if ((route.reasoningEffort ?? '').toLowerCase() !== 'max') {
    return { id, level: 'green', title, detail: '评估模型未设 max effort，回退不是必需项' }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '评估模型 effort=max 但没有配置回退模型：主判官一旦 MAX_TOKENS 或超时就没有第二条路',
    fix: '给评估模型配一个回退模型（推荐另一个 provider 的推理模型）',
  }
}

/**
 * Whether the evaluator has anything to judge by (T5 B3/B4), or `null`.
 *
 * An empty acceptance is not "no opinion": the evaluator still has to answer
 * `pass`/`fail`, so an empty criterion leaves it inventing one — exactly the
 * drift this row exists to surface before the car leaves. The per-task field is
 * additive and absent by default: only an EXPLICITLY empty string is reported.
 *
 * The row is WARNING-ONLY: a well-formed card has nothing to say here, and a row
 * that says "yes, the acceptance is non-empty" would be noise in every launch.
 * Returning `null` also keeps the historical answer exactly as it was — seven
 * rows, byte for byte — which is what the pre-flight's own contract pins.
 */
export function preflightAcceptanceRule(request: PreflightRequest): PreflightCheck | null {
  const id = 'rules.acceptance'
  const title = '验收判据'
  const globalEmpty = request.acceptance.trim() === ''
  const emptyTasks = request.tasks
    .map((task, index) => ({
      label: task.id ?? '第 ' + String(index + 1) + ' 个任务',
      empty: task.acceptance !== undefined && task.acceptance.trim() === '',
    }))
    .filter(entry => entry.empty)
    .map(entry => entry.label)
  if (!globalEmpty && emptyTasks.length === 0) return null
  const parts: string[] = []
  if (globalEmpty) parts.push('全局验收为空：评估器没有判据（它只能自己编一条）')
  if (emptyTasks.length > 0) parts.push('这些任务的验收声明为空：' + emptyTasks.join('、'))
  return {
    id,
    level: 'yellow',
    title,
    detail: parts.join('；'),
    fix: '把验收写成可判定的判据（数字阈值、命令、文件路径）再发车；不需要单独验收的任务不填该字段即可',
  }
}

/**
 * `permission.ledger` 那一行：「这个会话真的写得动它自己的台账吗？」
 *
 * 新运行的台账放在插件数据里（`<home>/dsh-context-redline/runs/<id>`），也就是
 * 代码工作区**之外**。按默认策略的会话写不进去：第一次写 `tasks/<id>/notes.md`
 * 或 `requests/*.json` 就要向宿主申请审批，无人值守的运行会停在那个提示上。
 * 所以没勾 `danger-full-access` 时，绝不能读成预检通过。
 *
 * 问题不成立时返回 `null` —— 完全不出现这一行：
 *   · 调用方没要 L2 督导运行（`guardTier` 缺省），它历史上那七行逐字保持原样；
 *   · 权限已经批下来，或者服务说不清插件数据在哪（没有宿主 home 就按
 *     工作区内台账处理）。
 */
function preflightPermissionCheck(ctx: Context, request: PreflightRequest): PreflightCheck | null {
  if (request.guardTier !== 'supervised') return null
  if (request.permissionPreset === DANGER_FULL_ACCESS) return null
  const home = dshHomeOf(ctx)
  if (home === null) return null
  const runsRoot = pluginDataRunsRoot(home)
  return {
    id: 'permission.ledger',
    level: 'yellow',
    title: '会话权限',
    detail: '这次督导的台账放在工作区外（' + runsRoot + '/<runId>/）。没勾「开启 danger-full-access 权限」时，'
      + '主会话写第一条笔记或扩域申请就会被宿主的权限确认拦下，整场督导停在那里等审批。',
    fix: '勾选「开启 danger-full-access 权限」再创建（旧确认框的同一个开关）。',
  }
}

/**
 * Whether `ref` names a commit in `cwd`, as a local branch, a tag or a raw id.
 *
 * Read-only by construction (`rev-parse --verify --quiet`), and the caller has
 * already proved the value against {@link isSafeBaseBranchRef}, so nothing here
 * ever hands an unvalidated string to git.
 */
async function baseRefExists(cwd: string, ref: string): Promise<boolean> {
  if (!(await hasGit(cwd))) return false
  for (const candidate of [`refs/heads/${ref}`, `refs/tags/${ref}`, ref]) {
    if (await hasRef(cwd, candidate)) return true
  }
  return false
}

/**
 * What one ledger says about the pending run that would own `guard/<runId>`.
 *
 * `'gone'` is a separate answer from `'no'` on purpose: "the checkout this run
 * promised is no longer on disk" is a repair the human can perform (restore it,
 * or archive the run and mint a new id), while "this branch belongs to somebody
 * else" is not. Collapsing the two into one red light is what made the dialog
 * tell the human to "refresh the runId" for damage they could actually undo.
 *
 * `'damaged'` is a fourth answer for the same reason: a ledger whose `tasks.json`
 * is missing (or which never recorded a checkout path) cannot say WHERE the run
 * would work, so neither "reusable" nor "belongs to somebody else" is true. The
 * ledger file itself has to be restored (or the run archived) — no public entry
 * point can rewrite it under the same id, which is exactly what the red light now
 * names.
 *
 * `'foreign'` is the fifth: the recorded path is a real git checkout, but of a
 * DIFFERENT repository (a retargeted symlink). "There is a `.git` here" is not
 * proof — only the common git directory is — and collapsing this into `'own'`
 * (the old reading) promised a dispatch `anchor.start` then refused, while
 * collapsing it into `'gone'` would tell the human to "restore a missing
 * directory" that is in fact present and foreign.
 *
 * Priority when several ledgers answer at once:
 * `own` > `foreign` > `gone` > `damaged` > `no`. `foreign` outranks `gone`
 * because it is the more serious and more concrete finding: the path is occupied
 * by somebody else's repository, which no recreation may overwrite.
 */
type PendingBranchOwnership = 'own' | 'gone' | 'foreign' | 'damaged' | 'no'

/**
 * Every spelling that can name `<project>/.guard/worktrees/<runId>` for one run.
 *
 * One project has several legal names: the session header's (`ownerCwd`), the
 * `cwd` a caller spelled itself (a symlink is how a real host reaches one
 * repository twice), and each of those `realpath`ed — macOS answers `/var/…`
 * from `mkdtemp` and `/private/var/…` from git, and a ledger records whichever
 * spelling its own `cwd` had.
 *
 * Membership here is only ever a REPAIR diagnosis (`'gone'`: put the directory
 * back). It is never an identity proof: the candidate is deliberately NOT
 * resolved, because resolving it first is what lets a symlinked `.guard` make two
 * different repositories look like one.
 */
async function guardCheckoutSpellings(bases: readonly string[], runId: string): Promise<Set<string>> {
  const spellings = new Set<string>()
  for (const base of new Set(bases)) {
    spellings.add(join(base, '.guard', 'worktrees', runId))
    try {
      spellings.add(join(await realpath(base), '.guard', 'worktrees', runId))
    } catch {
      // An unresolvable base contributes only its recorded spelling.
    }
  }
  return spellings
}

/**
 * What ONE ledger says about `guard/<runId>`.
 *
 * Three facts must hold together, and each one alone was a real false reading:
 * the run must not be mounted/finished (its branch already belongs to a checkout
 * that `control.start` cannot create again), a pending DSH run must still have
 * no branch (otherwise `worktrees.create` answers `WORKTREE_ALREADY_EXISTS`), and
 * a run whose checkout already exists must still HAVE that checkout — otherwise
 * `anchor.start` refuses with "the run worktree directory is missing" right
 * after this check promised a green light.
 *
 * `ownerCwd` is the repository that OWNS the run (the session's source project),
 * which is NOT the same question as "where does the session work today": a live
 * worktree run has already been moved into its own checkout (`control.start` does
 * that through the host working-directory service), so passing `cwd` as the owner
 * made this check compare one directory with itself. See the DSH branch below.
 */
async function ledgerOwnsPendingBranch(
  ledgerRoot: string,
  cwd: string,
  runId: string,
  ownerCwd: string,
): Promise<PendingBranchOwnership> {
  const read = await metaAt(ledgerRoot)
  if (!read.ok || read.meta === null) return 'no'
  const meta = read.meta
  // Phase: only a run that has NOT been dispatched can be the run this dialog is
  // about to start. A mounted or completed one would be refused by
  // `control.start` anyway, so a green light would lie about the dispatch.
  if (meta.sessionId !== undefined) return 'no'
  if (meta.phase !== 'ready' && meta.phase !== 'setup-failed') return 'no'
  let state: GuardState | null = null
  try { state = await new GuardStore(ledgerRoot).readState() } catch { state = null }
  if (meta.worktreeMode === 'dsh') {
    // A pending DSH run has no branch in git at all: a same-named branch is
    // somebody else's, and `worktrees.create` would collide on it.
    if (meta.worktreePending === true) return 'no'
    // A finalized DSH run's branch belongs to the checkout the host created, and
    // that checkout is named by `state.worktree.path` and NOWHERE ELSE.
    //
    // The fallback to `run.json.workspace` that used to live here made this check
    // and `probeGuardRunRoot.materialize` (what `anchor.start` really reads) two
    // different truths: a damaged ledger (`state === null`) answered green from
    // the record while `anchor.start` refused with "the run worktree directory is
    // missing" / "supervisor run is missing". A missing/unreadable path here is
    // therefore `'damaged'`, never a reusable run.
    const checkout = state?.worktree.path
    if (typeof checkout !== 'string' || checkout === '') return 'damaged'
    // `stat` FOLLOWS symlinks, so "the directory exists" is not yet "this is still
    // the run's checkout": a link to an arbitrary directory (a scratch dir, a
    // foreign project) satisfied it, and so did a link to another repository's
    // checkout — `.git` exists there too. A DSH checkout lives in the pool
    // (`.agents/worktrees`), which is a different root than the source repository,
    // so the boundary is NOT equality with an anchor; what has to be proven is
    // that the resolved target is a git checkout of THIS run's repository.
    //
    // `checkoutUsability` is the one predicate three call sites share (here,
    // `anchor.start` and the session controller's Step 4 reuse test). Two
    // different verdicts for one damaged directory was the defect: the pre-flight
    // promised a dispatch the start then refused.
    //
    // The fallback owner is `ownerCwd`, never `cwd` (R7 P1, pre-flight side). A
    // ledger that lost `sourceWorkspace` used to fall back to the session's current
    // directory — and for a LIVE run that directory IS the checkout, so
    // `checkoutUsability(cwd, checkout)` compared one directory with itself and
    // answered `'ok'` for a checkout retargeted at ANY repository. `ownerCwd` is
    // the header: the one directory a run never moves away from.
    const usability = await checkoutUsability(meta.sourceWorkspace ?? ownerCwd, checkout)
    if (usability === 'foreign') return 'foreign'
    return usability === 'ok' ? 'own' : 'gone'
  }
  // A plugin run's branch belongs to its checkout, so that checkout has to still
  // exist AND be this repository's own `<cwd>/.guard/worktrees/<runId>`.
  if (state?.worktree.enabled !== true) return 'no'
  const checkout = state.worktree.path
  if (checkout === undefined) return 'no'
  // The SAME anchored boundary `anchorStart`, `carrier.plan` and
  // `probeGuardRunRoot` enforce, and for the same reason: when `.guard` itself is
  // a symlink into another repository, a `realpath`-aware comparison resolves
  // BOTH sides into that repository and proves only that the foreign checkout
  // equals itself. So the candidate is resolved and then compared as a STRING
  // against the anchored expectation, which keeps `.guard` an actual directory of
  // THIS checkout.
  //
  // That anchor is built from `ownerCwd`, NOT from `cwd`: the plugin layout puts
  // the checkout under the PROJECT, and a live worktree run has already moved the
  // session into the checkout itself, where `<cwd>/.guard/worktrees/<runId>` names
  // no project at all (it is `<checkout>/.guard/worktrees/<runId>`, ordinarily
  // nothing). The owner is the project root, so it is the only base the expectation
  // may be built from.
  let anchor: string
  try {
    anchor = join(await realpath(ownerCwd), '.guard', 'worktrees', runId)
  } catch {
    // This repository cannot even be resolved: nothing is provable.
    return 'no'
  }
  let resolved: string | null = null
  try { resolved = await realpath(checkout) } catch { resolved = null }
  if (resolved === null) {
    // The recorded path cannot be resolved: either it is another repository's
    // spelling (not this run), or this run's own checkout was removed. Only the
    // anchored spellings can tell those apart, and only the second one is repairable.
    //
    // EVERY spelling of "this run's checkout" counts. `anchor` is built from
    // `realpath(ownerCwd)` while a ledger records whichever spelling its own `cwd`
    // had (macOS: `/private/var/…` vs `/var/…`), and a caller may name the same
    // project through a symlink while the ledger recorded the alias. Comparing only
    // the anchored one made a REMOVED checkout answer "this branch belongs to
    // another run" — the one diagnosis that hides the repair (restore the directory)
    // behind a wrong one (refresh the runId).
    const spellings = await guardCheckoutSpellings([ownerCwd, cwd], runId)
    return spellings.has(checkout) ? 'gone' : 'no'
  }
  if (resolved !== anchor) return 'no'
  return await isDirectoryPath(checkout) ? 'own' : 'gone'
}

/**
 * Whether `guard/<runId>` is the branch of the PENDING run this dialog is about.
 *
 * The ledger must really belong to `cwd`: plugin data is one directory shared by
 * every project, so a run of another repository with the same id is not evidence
 * for this one (passing `workspace` is what makes that check exist at all).
 *
 * `'gone'` wins over `'no'` but never over `'own'`: one ledger proving the
 * checkout was removed is enough to explain the red light, and a green light is
 * only reported when some ledger really owns the branch. `'damaged'` sits below
 * `'gone'`: "the checkout is gone" is the more concrete diagnosis (it names a
 * directory to restore), while "the ledger cannot say where the checkout is"
 * still beats "somebody else owns this branch", which is provably false.
 *
 * `cwd` is the directory being EVALUATED (it may already be the run's own
 * checkout, because a live worktree run moves its session there); `ownerCwd` is
 * the session's source project. Every question of the form "is this run's?"
 * therefore asks `ownerCwd`, while every question of the form "can the ledger be
 * found from here?" keeps asking `cwd` — the ledger records the checkout it works
 * in, so it is only reachable from the directory the session is really in.
 */
async function ownPendingBranchOf(
  ctx: Context,
  cwd: string,
  runId: string,
  ownerCwd: string,
): Promise<PendingBranchOwnership> {
  const home = dshHomeOf(ctx)
  // A box, not a `let`: the probe helper below assigns it, and a captured
  // primitive would be narrowed to "never true" by the flow analysis.
  const seen = { foreign: false, gone: false, damaged: false }
  /**
   * The best answer below `'own'`, in the documented priority order: a checkout
   * replaced by another repository is the most serious finding, a removed
   * checkout is named concretely, and a damaged ledger is still better than
   * blaming another run for this branch.
   */
  const laterAnswerOf = (): PendingBranchOwnership =>
    seen.foreign ? 'foreign' : seen.gone ? 'gone' : seen.damaged ? 'damaged' : 'no'
  const handle = (ownership: PendingBranchOwnership): PendingBranchOwnership | null => {
    if (ownership === 'own') return 'own'
    if (ownership === 'foreign') seen.foreign = true
    if (ownership === 'gone') seen.gone = true
    if (ownership === 'damaged') seen.damaged = true
    return null
  }
  // ① The project-side layouts: plugin data, `.guard/runs` and `docs/guard` of
  // this repository. `workspace` is REQUIRED — without it `ownedBy` accepts any
  // run of the shared plugin-data directory.
  const projectSide = await locateRunRoot({ cwd, runId, home, workspace: cwd })
  if (projectSide !== null) {
    const own = handle(await ledgerOwnsPendingBranch(projectSide.root, cwd, runId, ownerCwd))
    if (own !== null) return own
  }
  // ①b A run whose ledger has ALREADY been finalized lives in shared plugin data
  // with `workspace = <the host's checkout>`, so the lookup above cannot own it
  // from the source project — only `sourceWorkspace` still names this repository
  // (the same field `probeGuardRunRoot` 1b reads). Without this, the crash window
  // 「Step 5 finalized, Step 6 wrote `setup-failed`」 makes the source project
  // answer "this branch belongs to another run" for its own run's branch.
  if (home !== null) {
    const pluginRoot = pluginDataRunRoot(home, runId)
    const read = await metaAt(pluginRoot)
    if (read.ok && read.meta !== null
      && read.meta.worktreeMode === 'dsh'
      && read.meta.worktreePending !== true
      // The "this repository" side is `ownerCwd`: `cwd` may already BE the
      // checkout, and a checkout is never inside the project it was created from
      // (the DSH pool lives outside the source repository). Asking `cwd` here
      // therefore answered `false` exactly for the live run this block exists for.
      && await withinRepository(ownerCwd, read.meta.sourceWorkspace ?? '')) {
      const own = handle(await ledgerOwnsPendingBranch(pluginRoot, cwd, runId, ownerCwd))
      if (own !== null) return own
    }
  }
  // ①c A plugin run's ledger lives OUTSIDE its checkout (plugin data), so it
  // outlives the checkout's removal — but the record then names a path that no
  // longer resolves, and `locateRunRoot` cannot own it any more (`ownedBy` needs a
  // resolvable record). Without this block the two-spelling rule above is
  // unreachable in the MOST COMMON shape and the red light keeps saying "another
  // run owns this branch" for damage the human can undo.
  //
  // Only a repair answer is taken from here, never `'own'`: a ledger whose recorded
  // checkout is one of the spellings of `<project>/.guard/worktrees/<runId>` proves
  // this run belongs to this repository, and `ledgerOwnsPendingBranch` still
  // enforces the anchored boundary. So this can only SHARPEN a red light — it can
  // never turn one green.
  if (home !== null) {
    const pluginRoot = pluginDataRunRoot(home, runId)
    const read = await metaAt(pluginRoot)
    const recorded = read.ok && read.meta !== null ? read.meta.workspace : undefined
    // Both names of this project, each in its recorded and resolved spelling: the
    // header (`ownerCwd`) and the directory being evaluated (`cwd`), which a caller
    // may have spelled through a symlink the ledger also used.
    const spellings = await guardCheckoutSpellings([ownerCwd, cwd], runId)
    if (read.ok && read.meta !== null && read.meta.worktreeMode !== 'dsh'
      && typeof recorded === 'string' && recorded !== ''
      && spellings.has(recorded)) {
      // Only `'gone'` can come back from here: this branch is the PLUGIN layout
      // (`state.worktree.enabled === true` with a recorded path), and that path
      // has exactly three possible answers — `own`, `gone` and `no`. `'foreign'`
      // and `'damaged'` are DSH-ledger answers (they need a `tasks.json`-backed
      // `state`), so handling them here would be dead code that reads like a live
      // repair.
      const repair = await ledgerOwnsPendingBranch(pluginRoot, cwd, runId, ownerCwd)
      if (repair === 'gone') handle(repair)
    }
  }
  // ② A ledger that lives INSIDE this repository's own checkout (a plugin run
  // works in `<project>/.guard/worktrees/<runId>`, so its ledger may sit there).
  // The boundary is the same one `anchorStart` enforces: the resolved candidate
  // must be exactly `<resolved worktrees root>/<runId>`, with a real `.git`.
  //
  // Both the expectation and the anchor are built from `ownerCwd`: the checkout is
  // `<project>/.guard/worktrees/<runId>`, and `cwd` may already BE that checkout.
  const worktreesRoot = join(ownerCwd, '.guard', 'worktrees')
  const checkout = join(worktreesRoot, runId)
  try {
    // Same anchor as `probeGuardRunRoot` / `anchorStart`: the SOURCE repository's
    // own realpath. Resolving the worktrees root first is the symlinked-parent
    // escape in its purest form — a foreign checkout that equals itself.
    const anchor = join(await realpath(ownerCwd), '.guard', 'worktrees', runId)
    const resolvedCheckout = await realpath(checkout)
    if (resolvedCheckout !== anchor) return laterAnswerOf()
    await access(join(resolvedCheckout, '.git'))
    for (const owner of new Set([resolvedCheckout, checkout])) {
      const located = await locateRunRoot({ cwd: owner, runId, home, workspace: owner })
      if (located === null) continue
      const own = handle(await ledgerOwnsPendingBranch(located.root, cwd, runId, ownerCwd))
      if (own !== null) return own
    }
  } catch {
    // No checkout of that id in this repository: nothing to prove.
  }
  return laterAnswerOf()
}

/**
 * The seventh preflight check: what the isolated-worktree option would do.
 *
 * The order is the contract (`docs/23` §M3-2) and is not negotiable: a red light
 * must win over the green one, because "the base branch is gone" is precisely the
 * failure the human must see before the dispatch, not after the worktree step.
 * Everything here is a read: no directory, no ref, no exclude line.
 *
 * `cwd` is the directory the session works in TODAY; `ownerCwd` is the project it
 * belongs to. They differ exactly for a live worktree run (`control.start` moved
 * the session into its own checkout), and the ownership question has to be asked
 * with `ownerCwd` — see `ledgerOwnsPendingBranch`.
 *
 * The BRANCH questions below are ownership questions too, and they are asked with
 * `ownerCwd` for the same reason (P1-2): `guard/<runId>` and the chosen base branch
 * are refs of the SOURCE repository. Probing them in `cwd` made a damaged checkout
 * answer for git: when the live session's directory had been replaced by an empty
 * directory (or by a checkout of another repository, which has no `dev`), the base
 * branch was reported missing BEFORE the run's own checkout was looked at, so the
 * diagnosis that matters — "this run's worktree directory is missing" / "replaced
 * by another repository" — was never shown; and with the checkout simply deleted,
 * `baseRefExists(cwd, runBranch)` failed and the detail claimed the branch was gone
 * as well, sending the human after a branch that is still there. Only the
 * ledger-LOCATION question keeps asking `cwd` (the record lives where the run
 * works), which is why `ownPendingBranchOf` still receives both.
 */
async function worktreeCheckOf(
  ctx: Context,
  cwd: string,
  request: PreflightRequest,
  ownerCwd: string,
): Promise<PreflightCheck> {
  const id = 'worktree.service'
  const title = '工作树'
  if (request.worktree !== true) {
    // Gray means "not configured, skipped" — not "passed", and it has no repair
    // to suggest because the human simply did not ask for a worktree.
    return { id, level: 'gray', title, detail: '未启用独立工作树，跳过' }
  }
  // ── A dirty SOURCE project is RED, before any other worktree question ──────
  // The new checkout copies the source's CURRENT state, so "is the tree clean"
  // is the first fact that decides whether this dispatch may happen at all: a
  // base branch that does not exist (or a branch collision) is moot while the
  // content to be checked out was never confirmed. Red also has to win over the
  // green/yellow "which pool will be used" answer below — a friendly pool hint
  // on top of a dirty tree would promise a start that `guard.prepare` and
  // `anchor.start` would refuse anyway.
  //
  // A failed `git status` is RED too (fail-CLOSED, DEV-34): "could not read"
  // must never be displayed as permission to start. Read-only either way — one
  // `git status`, no write, no `worktrees.create`.
  const dirty = await dirtyRefusalOf(ownerCwd)
  if (dirty !== null) {
    return { id, level: 'red', title, detail: dirty.detail, fix: dirty.fix }
  }
  if (request.worktreeFrom !== undefined) {
    const from = request.worktreeFrom
    // The base branch is a ref of the SOURCE repository (see the doc comment).
    const usable = isSafeBaseBranchRef(from) && await baseRefExists(ownerCwd, from)
    if (!usable) {
      const facts = await repoFacts(ownerCwd)
      const names = (facts.localBranches ?? []).slice(0, 5)
      return {
        id,
        level: 'red',
        title,
        detail: '基础分支 ' + from + ' 不存在或不合法',
        fix: '可选本地分支：' + (names.length === 0 ? '（无本地分支）' : names.join(', ')),
      }
    }
  }
  if (request.runId !== undefined) {
    const runBranch = 'guard/' + request.runId
    // An id with no legal branch shape cannot collide with one; probing it would
    // only feed git a ref nobody could have created.
    if (isSafeBaseBranchRef(runBranch)) {
      // Also a ref of the SOURCE repository, never of the (possibly damaged) cwd.
      const branchExists = await baseRefExists(ownerCwd, runBranch)
      // The ownership probe is NOT gated on the branch (R6 P2-A). "Somebody deleted
      // `guard/<runId>`" says nothing about the checkout this run promised: after
      // `git worktree remove <checkout> && git branch -D guard/<runId>` the branch
      // gate used to skip this whole block and answer the native-pool GREEN, which
      // `anchor.start` then refused with "the run worktree directory is missing" /
      // "belongs to another repository". The question "does a ledger of THIS
      // repository own this id" has to be asked either way; only the collision
      // wording depends on whether the branch is still there.
      //
      // Cost is unchanged for the common answer: `ownPendingBranchOf` returns `'no'`
      // for an unknown id or another repository's ledger by reading files only — it
      // reaches `checkoutUsability` (the one `rev-parse --git-common-dir` spawner
      // here) exclusively for a DSH ledger that really names this repository. `⑪c`
      // asserts that zero identity probes happen for a fresh runId.
      //
      // A branch that belongs to THIS run is not a collision: `guard.prepare`
      // already created `guard/<runId>` (a plugin-mode run ALWAYS has it), so
      // reporting "already exists" red would block the human for doing exactly
      // what the dialog asked. Ownership alone is NOT enough (P1-1): the ledger
      // must name THIS workspace, the run must still be pending, and its mode
      // must not promise a checkout `control.start` cannot create.
      const ownership = await ownPendingBranchOf(ctx, cwd, request.runId, ownerCwd)
      // The run IS this one, but the checkout it promised is gone: `anchor.start`
      // refuses that outright, so the pre-flight must not promise a dispatch the
      // human cannot perform. Naming the missing directory (and the repair) is the
      // difference between "refresh the runId" and something actionable.
      if (ownership === 'gone') {
        return {
          id,
          level: 'red',
          title,
          // Both losses are named. "The directory is missing" is still the repair,
          // but when the branch went with it the human must not go looking for a
          // branch that no longer exists — and `worktrees.create` is not blocked by
          // it either, so saying it "仍在" would be a second small lie.
          detail: branchExists
            ? '本 run 的工作树目录已缺失，但分支 ' + runBranch + ' 仍在'
            : '本 run 的工作树目录已缺失（分支 ' + runBranch + ' 也已不在本仓）',
          fix: '恢复该工作树目录后重试，或归档/删除这个运行后重新生成 runId',
        }
      }
      // The recorded path is a real git checkout, but of ANOTHER repository: the
      // link was retargeted. `anchor.start` refuses that outright, so a green light
      // here was a promise it could not keep, and "directory missing" would send
      // the human looking for a directory that is present. Say what really
      // happened, and name the repair that puts the ORIGINAL checkout back.
      if (ownership === 'foreign') {
        return {
          id,
          level: 'red',
          title,
          detail: '本 run 的工作树已被替换成另一个仓库的检出，请恢复原检出',
          fix: '把该路径恢复为本仓的工作树，或归档该运行后重新生成 runId',
        }
      }
      // The ledger itself is damaged: `tasks.json` is missing, or it never recorded
      // where the run works. `anchor.start` reads ONLY `state.worktree.path`, so
      // promising a dispatch here was a green light for a start that must fail.
      //
      // The repair has to be one a human can actually perform. Re-preparing the
      // same run id is NOT: from the source session `guard.prepare` answers "run
      // already exists for another workspace" (the ledger now names the checkout),
      // and from inside the checkout it writes `worktreePending: true` again with
      // no public RPC left to finalize it — after which this very check answers
      // `'no'` and `control.start` collides with WORKTREE_ALREADY_EXISTS. So the
      // advice names the two things that really work: restore the ledger file, or
      // archive the run and mint a new id.
      if (ownership === 'damaged') {
        return {
          id,
          level: 'red',
          title,
          detail: '该运行的台账已损坏（tasks.json 缺失或没有记录检出路径），本次不能复用它',
          fix: '恢复该运行的 tasks.json（从备份/state.jsonl 重建），或归档/删除这个运行后用新的 runId 重新准备',
        }
      }
      // Only a branch that is really there can be "occupied by another run". With
      // no branch at all the normal new-run path continues below (green with the
      // native service, yellow without it) — `'no'` means "no ledger here", not
      // "somebody else has it".
      if (ownership !== 'own' && branchExists) {
        return {
          id,
          level: 'red',
          title,
          detail: '分支 ' + runBranch + ' 已被别的运行占用，请刷新 runId',
          fix: '重新生成 runId',
        }
      }
      // The run IS this one and its checkout is still usable, but the branch the
      // run promised is gone: `guard.merge.preview`, the merge and every
      // checkpoint read `guard/<runId>`, so the "isolated branch" promise is
      // already broken. It is NOT red — the checkout is intact, so the run can
      // go on in it — but a green light would hide a run that can never be
      // merged as its own branch, which is exactly what the human must hear
      // before the dispatch, not after it. `'own'` proves the checkout, never
      // the branch, so the branch is the one thing this answer has to add.
      if (ownership === 'own' && !branchExists) {
        return {
          id,
          level: 'yellow',
          title,
          detail: '本 run 的工作树分支 ' + runBranch + ' 已不在本仓；该运行仍可在现有检出里继续，但无法作为隔离分支合并，请恢复该分支或归档后用新 runId 重新准备',
          fix: '恢复分支：git branch ' + runBranch + ' <该运行记录的 baseCommit 或最近提交>',
        }
      }
    }
  }
  if (dshWorktreeServiceOf(ctx) !== undefined && dshHomeOf(ctx) !== null) {
    return {
      id,
      level: 'green',
      title,
      detail: '将使用 DSH 原生工作树池（.agents/worktrees，归档自动回收）',
    }
  }
  // An L1 rule session cannot use the compatibility layout at all: it owns no run
  // ledger, so there is nothing to mount inside `.guard/worktrees/<runId>` and the
  // host refuses the start. Promising the fallback here would be the yellow light
  // of a dead option — this tier needs the service, so say so.
  //
  // 这是**只读复核**路径，不是创建路径：自 2026-12-11 起新建 L1 会在 carrier / anchor
  // 入口被 `redline/l1-retired` 拒绝（它的唯一能力已随旁路观察器删除）。这里仍然要给出
  // 准确的红灯，因为旧卡与旧调用方的请求真实存在，体检必须如实回答，而不是假装这一档
  // 不存在（假绿灯比红灯更糟）。
  if (request.guardTier === 'side-eval') {
    return {
      id,
      level: 'red',
      title,
      detail: 'L1 规则会话需要 DSH 原生工作树服务；当前宿主不可用',
      fix: '在 profile 中启用 @deepseek-ai/dsh-experimental-worktree，或取消工作树选项',
    }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '未发现 DSH 工作树服务：将回落到插件内置 .guard/worktrees（无归档自动回收）',
    fix: '在 profile 中启用 @deepseek-ai/dsh-experimental-worktree',
  }
}

/**
 * The lockfiles a fresh checkout can honour, with the command each implies.
 *
 * ONE table: the "which file → which command" fact is never written twice, and
 * the row appends exactly one line for exactly one lockfile.
 */
const WORKTREE_LOCKFILES: readonly { readonly locks: readonly string[]; readonly install: string }[] = [
  { locks: ['pnpm-lock.yaml'], install: 'pnpm install --frozen-lockfile' },
  { locks: ['package-lock.json'], install: 'npm ci' },
  { locks: ['yarn.lock'], install: 'yarn install --frozen-lockfile' },
  { locks: ['bun.lockb', 'bun.lock'], install: 'bun install --frozen-lockfile' },
]

/**
 * The dependency line a fresh worktree checkout needs, or `null`.
 *
 * A checkout copies the SOURCE project, so whatever makes `node_modules`
 * reproducible has to be installed inside it before the task's probes can pass;
 * saying it in the pre-flight is the difference between "the first probe dies
 * with command not found" and a human knowing the one command to run.
 *
 * Read-only: `stat`/`readFile` only, and a package manager is never executed.
 * `null` when the source has no `package.json` — a repository that is not a Node
 * project has no install step, and inventing one would be the false positive the
 * requirement forbids.
 */
async function worktreeDependencyHint(ownerCwd: string): Promise<string | null> {
  const manifest = await statsOrNull(join(ownerCwd, 'package.json'))
  if (manifest === null || !manifest.isFile()) return null
  for (const entry of WORKTREE_LOCKFILES) {
    for (const lock of entry.locks) {
      const found = await statsOrNull(join(ownerCwd, lock))
      if (found === null || !found.isFile()) continue
      return '新检出还没有 node_modules：先在建好的检出里跑 ' + entry.install
        + '（源仓的 ' + lock + ' 会随检出一起复制）'
    }
  }
  return '源仓有 package.json 但没有锁文件（pnpm-lock.yaml / package-lock.json / yarn.lock / bun.lockb）：'
    + '依赖版本没有冻结，新检出里需要一次联网安装（如 pnpm install），不能依赖冻结安装'
}

/**
 * The `worktree.service` row, with the dependency hint appended when a checkout
 * is really going to be created.
 *
 * The hint is a PROMPT, never a light of its own: it rides on whatever the row
 * already answers (green pool, yellow fallback, red dirty tree) and cannot turn
 * any of them red. An un-ticked worktree keeps its byte-identical gray answer,
 * which is also why the hint is only computed when the checkbox is on.
 */
async function preflightWorktreeCheck(
  ctx: Context,
  cwd: string,
  request: PreflightRequest,
  ownerCwd: string,
): Promise<PreflightCheck> {
  const check = await worktreeCheckOf(ctx, cwd, request, ownerCwd)
  if (request.worktree !== true) return check
  const hint = await worktreeDependencyHint(ownerCwd)
  if (hint === null) return check
  return { ...check, detail: check.detail + '\n' + hint }
}


/**
 * 本会话里排在 `cardId` 之前的最后一张**有效**同类卡的可比投影（`docs/26` §二十一）。
 *
 * 三个"不"决定了它的形状：
 *   1. **不读磁盘**：只问 `actionCards.view(session).proposals`（DSH 的投影按事件顺序插入，
 *      所以键序就是"谁在前"），绝不读 `runs/` 或 `tasks.json` —— 上一张卡和这一轮运行
 *      没有关系，混进来就会把"历史运行"当成"上一版计划"。
 *   2. **不猜文本**：会话里没有那张卡（人把卡的文字复制粘贴过来、或换了会话）就是没有，
 *      绝不从自由聊天里正则找"上一版"。
 *   3. **不信任形状**：一张 `details` 通不过 schema 的卡不是"上一版"，跳过它继续往前找。
 *
 * 任何读不到（没有服务、会话没有活跃 agent、`view()` 抛错）都返回 `undefined`：那表示
 * `fresh`，不是错误 —— 预检的其余结论一个字都不该因此改变。
 */
function previousComparablePlanOf(
  ctx: Context,
  sessionId: string | null,
  cardId: string | undefined,
): HandoffComparablePlan | undefined {
  if (sessionId === null || cardId === undefined || cardId === '') return undefined
  const cards = ctx.get('actionCards') as {
    view?(session: unknown): { readonly proposals?: unknown }
  } | undefined
  if (typeof cards?.view !== 'function') return undefined
  const agents = ctx.get('agents') as { get?(id: string): { readonly session?: unknown } | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  if (agent?.session === undefined || agent.session === null) return undefined
  let rawProposals: unknown
  try {
    rawProposals = cards.view(agent.session).proposals
  } catch {
    return undefined
  }
  if (rawProposals === null || typeof rawProposals !== 'object' || Array.isArray(rawProposals)) return undefined
  const proposals = rawProposals as Record<string, unknown>
  const order = Object.keys(proposals)
  const index = order.indexOf(cardId)
  // 当前卡不在这个视图里（还没被宿主接纳 / 是别的会话的粘贴）：不猜位置。
  if (index <= 0) return undefined
  for (let at = index - 1; at >= 0; at -= 1) {
    const entry = proposals[order[at] ?? '']
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const bag = entry as Record<string, unknown>
    if (bag.action !== SUPERVISED_HANDOFF_ACTION) continue
    const parsed = supervisedHandoffDetailsSchema.safeParse(bag.details)
    if (!parsed.success) continue
    return comparablePlanOf(parsed.data)
  }
  return undefined
}

/**
 * guard.preflight — the whole pre-flight list in ONE read-only call.
 *
 * The op is a DIAGNOSTIC: red lights are reported inside checks, never as an
 * RPC failure (ok stays true). Illegal parameters are different — those are a
 * structured redline/bad-request.
 */
/** 一次预检解析出来的现场事实：报告只是它的投影，体检 8 项读的是同一份。 */
export interface PreflightSession {
  readonly request: PreflightRequest
  readonly cwd: string
  readonly ownerCwd: string
  readonly sessionId: string | null
}

/**
 * 预检的完整结局：成功时**报告与现场一起返回**。
 *
 * 为什么不是只返回报告：体检 8 项要在同一份现场上判（cwd、任务、探针、调用方给的
 * 目标/成本/开关），而重新解析一次调用就会有两份「同一张卡」的解释。只解析一次，
 * 两个读者共用，才谈得上「判据同源」。
 */
export type PreflightOutcome =
  | { readonly ok: true; readonly report: PreflightReport; readonly session: PreflightSession }
  | { readonly ok: false; readonly envelope: RedlineEnvelope<never> }

/**
 * 跑完一次只读预检。`guard.preflight` 与体检 8 项都走这里，谁也不另起一份解析。
 */
export async function runPreflight(ctx: Context, call: RedlineCall): Promise<PreflightOutcome> {
  const startedAt = Date.now()
  const parsed = preflightRequestOf(call)
  if (!parsed.ok) return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, parsed.message) }
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
  } | undefined
  const sessionId = sessionIdOf(call)
  const agent = sessionId === null ? undefined : agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  let cwd = parsed.value.cwd
  if (cwd === undefined) {
    if (sessionId === null) {
      return {
        ok: false,
        envelope: fail(REDLINE_ERROR.badRequest, 'preflight needs a workspace: pass cwd or a live sessionId'),
      }
    }
    if (agent === undefined || headerCwd === undefined) {
      return {
        ok: false,
        envelope: fail(REDLINE_ERROR.notLive, 'the source session is not live; pass cwd explicitly'),
      }
    }
    cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  }
  /**
   * The repository that OWNS this run is the session's source project, and the
   * header is its one name that never moves: `cwd` above may already BE the run's
   * checkout, because `control.start` moves the session's working directory there
   * (`effectiveCwdOf` reports that movement). Handing `cwd` down as the owner was
   * the defect (R7 P1, pre-flight side): with `run.json.sourceWorkspace` missing
   * (an old ledger, a hand edit) `ledgerOwnsPendingBranch` falls back to the owner,
   * and `checkoutUsability(cwd, checkout)` then compares one directory with ITSELF
   * — answering `'ok'` for a checkout retargeted at ANY repository, so the
   * pre-flight promised a dispatch `anchor.start` refuses.
   *
   * The trade-off, deliberately: a caller that passes `cwd` and names no session
   * has already named the project it is asking about, and with no header there is
   * no better answer than that `cwd` — it becomes the owner. That keeps every
   * historical cwd-only call byte for byte; only the session shape gains the header.
   */
  const ownerCwd = headerCwd ?? cwd
  const request = parsed.value
  // 大小写语义与基线引用都只取一次，逐条引入判定与计划判定共用同一份事实：
  //   · `worktreeFrom` 选了别的分支时，检出的是**那个分支**，拿 HEAD 去问就是问错
  //     了对象（F32）；它已经由 `preflightWorktreeCheck` 判过存在性与形状，这里
  //     原样复用，不另造一份「哪个分支算基线」的定义。
  //   · 大小写语义来自仓库里唯一的那份只读探测。
  const baseRef = request.worktreeFrom === undefined || request.worktreeFrom.trim() === ''
    ? undefined
    : request.worktreeFrom.trim()
  // 计划一致性（大小写事实 + 引入落点 vs 基线 + 计划规则 + 来源可读性）只算一次：
  // scope 行（逐条展示）与 plan 行（判红）共用同一份 landing；自检 CLI 调的是同一个
  // `preflightPlanAuditOf`，两边因此不会一个说红一个说绿。
  // 每条两条 git 只读调用（`rev-parse --verify --quiet` + `hash-object`），不建任何东西。
  const planAudit = await preflightPlanAuditOf({
    cwd,
    tasks: request.tasks,
    probes: request.probes,
    ...(baseRef === undefined ? {} : { baseRef }),
  })
  const landing = planAudit.landing
  const checks = await Promise.all([
    preflightModelCheck(ctx, 'models.evaluator', '评估模型', request.evaluator),
    preflightModelCheck(ctx, 'models.evaluator-fallback', '评估回退模型', request.evaluatorFallback),
    preflightProbeCheck(cwd, request.probes, request.tasks),
    preflightScopeCheck(cwd, request.tasks, landing),
    // Read-only git probes only (`rev-parse --verify`, `for-each-ref`): the whole
    // list stays side-effect free, which is what makes concurrent calls safe.
    preflightWorktreeCheck(ctx, cwd, request, ownerCwd),
  ])
  checks.push(preflightVisualRule(request), preflightEvaluatorFallbackRule(request))
  // The acceptance row is warning-only: it is appended exactly when it has
  // something to report, so every historical card keeps the same seven rows.
  const acceptance = preflightAcceptanceRule(request)
  if (acceptance !== null) checks.push(acceptance)
  // 权限那一行回答的是「启动之后自己救不回来」的问题：台账在工作区之外、开关
  // 又没打开时，第一次写台账就要人批一次。只在问题成立时才追加这一行。
  const permission = preflightPermissionCheck(ctx, request)
  if (permission !== null) checks.push(permission)
  // 计划一致性是**最后**追加的一行，而且只在真的有问题时出现：它回答的是“这张卡
  // 本身能不能成立”，与前面的现场状态（模型、目录、权限）不是一类东西。
  const plan = planCheckOf(planAudit.problems)
  if (plan !== null) checks.push(plan)
  const carryInDigests = await carryInDigestsOf(cardPlanTasksOf(request.tasks))
  // 上一张同类卡只是**信息**（`docs/26` §二十一）：它不参与 checks、不改变任何等级，
  // 只在有可比对象时随回答一起发回去。
  const previousPlan = previousComparablePlanOf(ctx, sessionId, request.cardId)
  const report: PreflightReport = {
    ok: true,
    checks,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    ...(carryInDigests.length === 0 ? {} : { carryInDigests }),
    ...(previousPlan === undefined ? {} : { previousPlan }),
  }
  return { ok: true, report, session: { request, cwd, ownerCwd, sessionId } }
}

/**
 * guard.preflight — 同一份 {@link runPreflight}，只把报告放进回答。
 *
 * 体检 8 项由 `guardPreflightWithExam`（`./preflight-exam`）追加在同一份报告上；这个
 * 入口保持历史形状，供只读报告的内部调用方（与老测试）逐字使用。
 */
export const guardPreflight: RedlineOpHandler = async ({ ctx, call }) => {
  const outcome = await runPreflight(ctx, call)
  return outcome.ok ? redlineOk(outcome.report) : outcome.envelope
}

/**
 * The redline channel — OUR ONLY wiring file into the upstream host
 * (`docs/11` D3.1, `UPSTREAM.md` §3.3). Everything rides the single namespaced
 * route `REDLINE_CHANNEL_ROUTE`, discriminated by `op` (`docs/02` §5.1/§5.2):
 * adding an op never adds a route, so the "two plugins must not register the same
 * path" trap (`docs/01` F1) can only be sprung by editing the shared constant,
 * which the namespace contract watches.
 *
 * ── What lives here (M2) ────────────────────────────────────────────────────
 *   `node.read`    — one row's COMPLETE content (full text, never the 80-char
 *                    preview; `docs/01` F35). Reads go through `ctx.sessionQuery`
 *                    (`docs/01` F5: the sync event readers are banned for new code).
 *   `draft.list`   — the plugin's local edits for a session.
 *   `draft.update` — validate (empty-content / no-change) then write OUR file.
 *   `draft.drop`   — forget one row's local edit.
 *
 * ── The hard constraint ────────────────────────────────────────────────────
 * The three `draft.*` ops write ONE json file under our data directory and
 * NOTHING else: no `Session.append`, no `flush`, no projection write. The current
 * session's model keeps seeing exactly what it saw before (`docs/11` D15). The one
 * and only write point is opening a child session (M5). The `redline-ops` spec
 * proves the zero-write claim by spying on the session's write faces.
 *
 * ── Why the registration is defensive ──────────────────────────────────────
 * The route arms only while the `connection` service is composed (load order is
 * never assumed), the registration rides the injected fiber (an unloaded plugin
 * withdraws it), and a registry that rejects leaves the plugin otherwise intact.
 */

import { access, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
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
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE } from '../shared/redline-errors'
import {
  REDLINE_CHANNEL_ROUTE,
  asRedlineCall,
  redlineFailure,
  redlineOk,
  type RedlineCall,
  type RedlineEnvelope,
} from '../shared/redline-route'
import { effectiveCwdOf } from './effective-cwd'
import { dshWorktreeServiceOf, isSafeBaseBranchRef } from './dsh-worktree'
import { checkoutUsability, hasGit, hasRef, repoFacts } from './goal-supervisor/git'
import { locateRunRoot, pluginDataRunRoot } from './goal-supervisor/run-location'
import { probeEnv } from './goal-supervisor/probes'
import { parseGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import { GuardStore } from './goal-supervisor/store'
import { isSafeScopePath, normalizeScopePath } from './goal-supervisor/scope'
import type { GuardState } from './goal-supervisor/schema'
import { anchorPlan, anchorStart } from './redline-anchor-ops'
import {
  planCarrier,
  planChild,
  readCapacity,
  readCarrierModels,
  readCarriers,
  readOrigins,
  startCarrier,
  startChild,
} from './redline-carrier-ops'
import { DIAGNOSTIC_OPS } from './redline-diagnostic-ops'
import { dropDraft, excludeDraft, listDrafts, readRow, readTurnState, updateDraft } from './redline-draft-ops'
import {
  applyMergedRun,
  guardPrepare,
  guardRollback,
  previewMergedRun,
  readGuardRepo,
  readSupervisor,
  resumeSupervisor,
  switchSupervisorModel,
} from './redline-guard-ops'

export type { RedlineOpContext, RedlineOpHandler } from './redline-domain'

/** The host `connection` service, as far as this route consumes it. */
interface ConnectionHostFace {
  fetch?: {
    register?(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => void
  }
}

// ── the ops ─────────────────────────────────────────────────────────────────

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
}

interface PreflightRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface PreflightProbe { readonly id: string; readonly cmd: string; readonly args: readonly string[] }

interface PreflightTask { readonly id?: string; readonly scope: readonly string[] }

interface PreflightRequest {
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
        scope.push(normalizeScopePath(raw))
      }
    }
    tasks.push({ ...(typeof bag.id === 'string' ? { id: bag.id } : {}), scope })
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
      cmd,
      args: Array.isArray(bag.args) ? bag.args : [],
    })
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
      try { void iterator.return?.() } catch { /* the classification below stands */ }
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

async function preflightProbeCheck(cwd: string, probes: readonly PreflightProbe[]): Promise<PreflightCheck> {
  const id = 'probes.commands'
  const title = '探针命令'
  if (probes.length === 0) return { id, level: 'gray', title, detail: '未配置探针命令，已跳过' }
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
  if (notExecutable.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '命令存在但没有执行权限：' + notExecutable.join('、'),
      fix: '给文件加执行权限（chmod +x），或改用可执行的命令',
    }
  }
  return { id, level: 'green', title, detail: String(probes.length) + ' 个探针命令都能在 probeEnv() 下解析' }
}

/** The top-level anchor of a scope entry, or null when it is a wildcard. */
function scopeTopPath(entry: string): string | null {
  const head = normalizeScopePath(entry).split('/')[0] ?? ''
  if (head === '' || head === '.' || head === '..' || /[*?]/.test(head)) return null
  return head
}

async function preflightScopeCheck(cwd: string, tasks: readonly PreflightTask[]): Promise<PreflightCheck> {
  const id = 'tasks.scope'
  const title = '任务 scope 路径'
  const entries = tasks.flatMap(task => task.scope)
  if (entries.length === 0) return { id, level: 'gray', title, detail: '任务表没有声明 scope 路径，已跳过' }
  const missing: string[] = []
  for (const entry of entries) {
    const top = scopeTopPath(entry)
    if (top === null) continue
    try {
      await access(join(cwd, top))
    } catch {
      missing.push(entry + '（顶层 ' + top + '）')
    }
  }
  if (missing.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '这些 scope 的顶层路径在工作区里不存在：' + missing.join('、'),
      fix: '检查是否拼错：把 scope 改成工作区里真实存在的顶层目录或文件',
    }
  }
  return { id, level: 'green', title, detail: String(entries.length) + ' 条 scope 的顶层路径都存在' }
}

/** 验收点名截图/视觉证据的口径，中英文都认。 */
const VISUAL_ACCEPTANCE = /截图|截屏|screenshot|视觉|visual|UAT|浏览器验收/i

function preflightVisualRule(request: PreflightRequest): PreflightCheck {
  const id = 'rules.visual'
  const title = '视觉验收一致性'
  if (!VISUAL_ACCEPTANCE.test(request.acceptance)) {
    return { id, level: 'green', title, detail: '验收没有点名截图/视觉证据，无需视觉见证' }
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
async function preflightWorktreeCheck(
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
 * guard.preflight — the whole pre-flight list in ONE read-only call.
 *
 * The op is a DIAGNOSTIC: red lights are reported inside checks, never as an
 * RPC failure (ok stays true). Illegal parameters are different — those are a
 * structured redline/bad-request.
 */
const guardPreflight: RedlineOpHandler = async ({ ctx, call }) => {
  const startedAt = Date.now()
  const parsed = preflightRequestOf(call)
  if (!parsed.ok) return fail(REDLINE_ERROR.badRequest, parsed.message)
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
  } | undefined
  const sessionId = sessionIdOf(call)
  const agent = sessionId === null ? undefined : agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  let cwd = parsed.value.cwd
  if (cwd === undefined) {
    if (sessionId === null) {
      return fail(REDLINE_ERROR.badRequest, 'preflight needs a workspace: pass cwd or a live sessionId')
    }
    if (agent === undefined || headerCwd === undefined) {
      return fail(REDLINE_ERROR.notLive, 'the source session is not live; pass cwd explicitly')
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
  const checks = await Promise.all([
    preflightModelCheck(ctx, 'models.evaluator', '评估模型', request.evaluator),
    preflightModelCheck(ctx, 'models.evaluator-fallback', '评估回退模型', request.evaluatorFallback),
    preflightProbeCheck(cwd, request.probes),
    preflightScopeCheck(cwd, request.tasks),
    // Read-only git probes only (`rev-parse --verify`, `for-each-ref`): the whole
    // list stays side-effect free, which is what makes concurrent calls safe.
    preflightWorktreeCheck(ctx, cwd, request, ownerCwd),
  ])
  checks.push(preflightVisualRule(request), preflightEvaluatorFallbackRule(request))
  const report: PreflightReport = {
    ok: true,
    checks,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  }
  return redlineOk(report)
}

/**
 * The op table. M2's entries; M3/M5 add theirs here and nowhere else.
 */
const OPS = new Map<string, RedlineOpHandler>([
  ['node.read', readRow],
  ['turnState', readTurnState],
  ['draft.list', listDrafts],
  ['draft.update', updateDraft],
  ['draft.drop', dropDraft],
  ['draft.exclude', excludeDraft],
  ['child.capacity', readCapacity],
  ['child.origins', readOrigins],
  ['child.plan', planChild],
  ['child.start', startChild],
  ['carrier.plan', planCarrier],
  ['carrier.start', startCarrier],
  ['carrier.list', readCarriers],
  ['carrier.models', readCarrierModels],
  ['anchor.plan', anchorPlan],
  ['anchor.start', anchorStart],
  ['guard.repo', readGuardRepo],
  ['guard.prepare', guardPrepare],
  ['guard.preflight', guardPreflight],
  ['guard.merge.preview', previewMergedRun],
  ['guard.merge.apply', applyMergedRun],
  ['guard.supervisor', readSupervisor],
  ['guard.continue', resumeSupervisor],
  ['guard.switch', switchSupervisorModel],
  ['guard.rollback', guardRollback],
])

/**
 * 体检的三个 op（`docs/20` C07/C10）：只读 `diagnostic.read` + 本地写
 * `diagnostic.decide` / `diagnostic.clear`。表由 `redline-diagnostic-ops.ts` 拥有，
 * 这里只接线 —— **不新增 route、不新增模型工具**（`docs/19` §2）。
 */
for (const [op, handler] of DIAGNOSTIC_OPS) OPS.set(op, handler)

/** One JSON reply on the channel. `no-store` matches every other plugin route. */
function reply(envelope: RedlineEnvelope<unknown>): Response {
  return Response.json(envelope, { headers: { 'cache-control': 'no-store' } })
}

/** Route one already-parsed call through the op table. */
async function dispatch(ctx: Context, call: RedlineCall): Promise<RedlineEnvelope<unknown>> {
  const handler = OPS.get(call.op)
  if (handler === undefined) {
    return redlineFailure(REDLINE_ERROR.unknownOp, `${REDLINE_ERROR_MESSAGE[REDLINE_ERROR.unknownOp]}: ${call.op}`)
  }
  try {
    return await handler({ ctx, call })
  } catch (error) {
    return redlineFailure(
      REDLINE_ERROR.internal,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Arm the channel while the `connection` service is composed. The registration's
 * own disposer rides the injected fiber.
 *
 * @param ctx - the host context the plugin was applied to.
 */
export function watchRedlineChannel(ctx: Context): void {
  ctx.inject(['connection'], (c) => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    // Bind at extraction: an unbound hand-off loses `this` on the real face.
    const register = typeof connection?.fetch?.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (register === undefined) return

    const fetch = async (request: Request): Promise<Response> => {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, 'body is not JSON'))
      }
      const call = asRedlineCall(body)
      if (call === null) {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, REDLINE_ERROR_MESSAGE[REDLINE_ERROR.badRequest]))
      }
      return reply(await dispatch(c, call))
    }

    c.effect(() => register({
      path: REDLINE_CHANNEL_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch,
    }), 'dsh-context-redline: redline channel route')
  })
}

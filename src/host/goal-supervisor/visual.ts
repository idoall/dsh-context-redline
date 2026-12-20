import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveEvaluatorRoutes, routeLabel } from './evaluator'
import { failureAction, failureLabel } from './failure-policy'
import {
  committedPathsSince, hasGit, hasRef, ignoredScopeSnapshot, inGuardDir, normalizeScopePath,
  pathInScope, sortIgnoredScopeByRecency, staticPrefix, untrackedPaths,
} from './git'
import { callJudgeRoute } from './judge-runtime'
import { findJsonObject } from '../../shared/redline-json'
import type { GuardState, GuardTask, ModelRoute } from './schema'

/** One visual observation. It is evidence, never a verdict. */
export interface VisualFinding {
  readonly criterion: string
  readonly severity: 'info' | 'warn' | 'fail'
  readonly what: string
  readonly where?: string
}

/** Path + content hash of one screenshot the witness actually saw. */
export interface VisualImageRef {
  readonly path: string
  readonly sha256: string
}

/** What the witness produced for one audit; `unavailable` is a first-class result. */
export type VisualWitness =
  | {
    readonly result: 'ok'
    readonly model: string
    readonly findings: readonly VisualFinding[]
    readonly summary?: string
    readonly images: readonly VisualImageRef[]
    readonly artifact?: string
  }
  | {
    readonly result: 'unavailable'
    readonly model?: string
    readonly reason: string
    readonly images: readonly VisualImageRef[]
  }

/** The loop context pieces the witness needs (kept structural for tests). */
export interface VisualDeps {
  readonly ctx: {
    get(name: string): unknown
  }
  readonly cwd: string
  readonly store: { evidencePath(taskId: string, name: string): string }
  readonly state: GuardState
  readonly task: GuardTask
  /** Candidate paths (changed + ignored) the audit already computed. */
  readonly paths: readonly string[]
  readonly agent: {
    readonly model?: {
      current?(): {
        provider?: string
        model?: string
      } | undefined
    }
    readonly options?: {
      readonly provider?: string
      readonly model?: string
    }
  }
  /** Legacy single budget: arms BOTH timers when neither timer is given. */
  readonly timeoutMs?: number
  /** Abandon the witness call when the stream stops emitting chunks. */
  readonly idleTimeoutMs?: number
  /** Ceiling for one witness call, even while tokens keep flowing. */
  readonly totalTimeoutMs?: number
  /** Per-image read ceiling; the default is the adapter-safe 20 MiB. */
  readonly maxReadBytes?: number
}

interface SaveImageInput {
  readonly data: Uint8Array
  readonly mediaType: string
  readonly name?: string
}

interface SavedImage {
  readonly attachmentId: string
}

interface AttachmentFace {
  saveImages?(inputs: readonly SaveImageInput[]): Promise<readonly SavedImage[]>
}

interface PreparedStream {
  readonly config: Record<string, unknown>
  /**
   * Declared input modalities of the resolved model. Absent means "unknown", NOT
   * "text only"; an array without `image` is authoritative and the adapter would
   * quietly replace the screenshot with a text placeholder.
   */
  readonly inputModalities?: readonly string[]
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}

interface LlmFace {
  prepareCall?(
    config: Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<PreparedStream>
}

interface PickedImage extends VisualImageRef {
  readonly absolute: string
  readonly bytes: Uint8Array
  readonly mediaType: string
}

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/**
 * True for a path this witness can actually hand to a vision model.
 *
 * Exported because the CALLER must decide which paths are worth collecting with
 * exactly the same rule: a candidate list built from a different regex would
 * quietly starve the witness (`paths` filtered to `.png` here, `.jpg` there) and
 * the task would read as "no screenshot" while the screenshot sits on disk.
 */
export function isScreenshotPath(path: string): boolean {
  return IMAGE_EXT.test(path)
}

/**
 * The adapter normalizes to its own budget (2048²/1 MiB for this profile), so a
 * typical 1080p PNG above 1 MiB is still usable: reading it whole is fine, and
 * only an unreasonable file is skipped before decoding.
 */
const MAX_IMAGES = 5
const MAX_READ_BYTES = 20 * 1024 * 1024
/** The static prefix of every witness request: shared by every task in a run. */
const WITNESS_INSTRUCTION = '只列出你能在这几张截图里观察到的现象；每条挂到一条验收条目上；不要给通过/不通过结论。'
const WITNESS_SYSTEM = '你是视觉取证员。你只能观察截图并列出问题，**不得给出通过/不通过的结论**。'
  + '只报告你确实看到的内容；看不清就写“看不清”，不要猜测。'
  + '输出 JSON：{findings:[{criterion,severity:info|warn|fail,what,where}],summary}。'
  + 'criterion 必须是验收条目里出现过的原句；what 描述画面里的具体现象；'
  + 'where 写画面位置（如“左下角 HUD”“中央人物腰部”）。'

function witnessRoutes(deps: VisualDeps): readonly ModelRoute[] {
  const routes: ModelRoute[] = []
  const push = (route: ModelRoute | undefined): void => {
    if (route === undefined || route.provider === '' || route.model === '') return
    if (routes.some(item => item.provider === route.provider && item.model === route.model
      && item.reasoningEffort === route.reasoningEffort)) return
    routes.push(route)
  }
  push(deps.state.visual?.route)
  if (routes.length === 0) {
    // Default: whatever the judge runs on (explicit route or session model).
    const primary = resolveEvaluatorRoutes(deps.state, deps.agent).at(0)
    push(primary)
  }
  push(deps.state.visual?.fallback)
  return routes
}

/** Pick the task's changed images, hash them, and drop anything unreadable. */
async function pickImages(deps: VisualDeps): Promise<readonly PickedImage[]> {
  const limit = deps.maxReadBytes ?? MAX_READ_BYTES
  const picked: PickedImage[] = []
  for (const path of deps.paths) {
    if (picked.length >= MAX_IMAGES) break
    if (!isScreenshotPath(path)) continue
    const mediaType = (MEDIA_TYPES as Readonly<Record<string, string | undefined>>)[extname(path).toLowerCase()]
    if (mediaType === undefined) continue
    const absolute = join(deps.cwd, path)
    const bytes = await readFile(absolute).catch(() => null)
    if (bytes === null || bytes.byteLength === 0 || bytes.byteLength > limit) continue
    picked.push({
      path,
      absolute,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
      mediaType,
    })
  }
  return picked
}

/** One request message for one prompt segment (never a flattened string). */
function messageOf(text: string): never {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }) as never
}

interface ParsedFindings {
  readonly findings: readonly VisualFinding[]
  readonly summary?: string
}

function parseFindings(body: string): ParsedFindings | null {
  const bag = findJsonObject(body, obj => Array.isArray(obj.findings)) as {
    findings?: unknown
    summary?: unknown
  } | null
  if (bag === null || !Array.isArray(bag.findings)) return null
  const findings: VisualFinding[] = []
  for (const item of bag.findings) {
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const criterion = typeof row.criterion === 'string' ? row.criterion.trim() : ''
    const what = typeof row.what === 'string' ? row.what.trim() : ''
    if (criterion === '' || what === '') continue
    const severity = row.severity === 'fail' || row.severity === 'warn' || row.severity === 'info' ? row.severity : 'info'
    findings.push({
      criterion: criterion.slice(0, 200),
      severity,
      what: what.slice(0, 300),
      ...(typeof row.where === 'string' && row.where.trim() !== '' ? { where: row.where.trim().slice(0, 120) } : {}),
    })
  }
  return {
    findings,
    ...(typeof bag.summary === 'string' && bag.summary.trim() !== '' ? { summary: bag.summary.trim().slice(0, 300) } : {}),
  }
}

/** Write the raw findings next to the task's other evidence; best effort. */
async function writeArtifact(
  deps: VisualDeps,
  model: string | undefined,
  images: readonly VisualImageRef[],
  parsed: ParsedFindings,
): Promise<string | undefined> {
  try {
    // `evidencePath` returns the full file path; take its directory without
    // assuming a POSIX separator.
    const dir = dirname(deps.store.evidencePath(deps.task.id, 'visual.json'))
    await mkdir(dir, { recursive: true })
    const name = `visual-${Date.now()}.json`
    await writeFile(deps.store.evidencePath(deps.task.id, name), JSON.stringify({
      model,
      images,
      findings: parsed.findings,
      ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
    }, null, 2), 'utf8')
    return name
  } catch {
    return undefined
  }
}

/** One task's screenshot candidate list is built from these facts alone. */
export interface VisualCandidateInput {
  readonly cwd: string
  readonly task: GuardTask
  /** Workspace-relative ledger dir to exclude; `''` when the ledger is outside the checkout. */
  readonly guardDir: string
  readonly runId: string
}

/**
 * Path-like tokens the acceptance text names, e.g. `docs/uat/home.png 无错位`.
 *
 * A screenshot that was committed BEFORE the task's `baseCommit` is invisible to
 * `committedPathsSince`, so an acceptance line that points at it is the only way
 * the witness ever sees it. A token that does not exist on disk is harmless:
 * `pickImages` drops an unreadable path instead of failing the audit.
 */
const ACCEPTANCE_IMAGE_TOKEN = /[^\s，,。；;、：:（）()【】[\]<>"'`|]+\.(?:png|jpe?g|webp)/i

/**
 * Every file under the scope's static roots, workspace-relative and sorted.
 *
 * Deliberately unbounded: this is the non-git replacement for `git status`, and
 * an arbitrary file ceiling here would silently hide the screenshot a run is
 * being judged on. Symlinks are never followed, so the walk cannot leave the
 * checkout.
 */
async function walkScope(cwd: string, scope: readonly string[]): Promise<readonly string[]> {
  if (scope.length === 0) return []
  const visited = new Set<string>()
  const found = new Set<string>()
  const walk = async (rel: string): Promise<void> => {
    const absolute = rel === '' ? cwd : join(cwd, rel)
    if (visited.has(absolute)) return
    visited.add(absolute)
    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(absolute)
    } catch {
      return
    }
    if (info.isSymbolicLink()) return
    if (info.isFile()) {
      if (rel !== '') found.add(rel)
      return
    }
    if (!info.isDirectory()) return
    let names: string[]
    try {
      names = (await readdir(absolute)).sort()
    } catch {
      return
    }
    for (const name of names) await walk(rel === '' ? name : `${rel}/${name}`)
  }
  for (const glob of scope) {
    const prefix = staticPrefix(normalizeScopePath(glob))
    await walk(prefix === '.' ? '' : prefix)
  }
  return [...found].sort()
}

/**
 * Candidate screenshots for one task's witness audit.
 *
 * The witness can only judge what it is shown, so this is the ONE place that
 * decides which files count as a screenshot worth showing. Every source is
 * deduped and filtered to the task's own `scope` with `pathInScope`:
 *
 *   1. a git checkout with a `baseCommit`: the paths its commits/tags produced,
 *      plus untracked files while the task has no checkpoint tag yet;
 *   2. any checkout: gitignored in-scope artifacts, newest first — a screenshot
 *      directory is usually ignored, so `git status` alone would miss it;
 *   3. the acceptance text's own image paths, so an already-committed screenshot
 *      is never missed because it predates `baseCommit`.
 *
 * A task without a `baseCommit` (a non-git workspace) falls back to walking the
 * declared scope on disk: the run must not lose its visual gate just because the
 * checkout is not a repository.
 */
export async function visualImagePathsOf(input: VisualCandidateInput): Promise<readonly string[]> {
  const { task, cwd, guardDir } = input
  const found = new Set<string>()
  const add = (path: string): void => {
    if (typeof path !== 'string') return
    const normalized = normalizeScopePath(path)
    if (normalized === '' || normalized === '.' || normalized.startsWith('/')) return
    if (normalized.startsWith('..')) return
    // The ledger's own files are never the task's evidence, whatever layout it
    // lives in (`''` means it is outside the checkout and cannot collide).
    if (inGuardDir(normalized, guardDir)) return
    if (!isScreenshotPath(normalized)) return
    if (!pathInScope(normalized, task.scope)) return
    found.add(normalized)
  }
  const git = await hasGit(cwd)
  if (git && task.baseCommit !== undefined) {
    const headRef = task.checkpointRef !== undefined && await hasRef(cwd, task.checkpointRef)
      ? task.checkpointRef
      : undefined
    // Same authorship rule the deterministic audit uses: a sibling task's plugin
    // commit is not this task's work, so it cannot become this task's evidence.
    for (const path of await committedPathsSince(cwd, task.baseCommit, guardDir, {
      runId: input.runId, taskId: task.id,
    })) add(path)
    if (headRef === undefined) {
      for (const path of await untrackedPaths(cwd, task.scope)) add(path)
    }
  } else {
    for (const path of await walkScope(cwd, task.scope)) add(path)
  }
  if (git) {
    for (const file of sortIgnoredScopeByRecency(await ignoredScopeSnapshot(cwd, task.scope, guardDir))) {
      add(file.path)
    }
  }
  for (const line of task.acceptance) {
    // A fresh global regex per line: a shared `g` regex would carry `lastIndex`
    // from one acceptance line to the next and silently skip matches.
    for (const match of line.matchAll(new RegExp(ACCEPTANCE_IMAGE_TOKEN.source, 'gi'))) add(match[0])
  }
  // Sorted, so the witness request (and the hashes it reports) is byte-stable for
  // the same tree instead of following git's arbitrary enumeration order.
  return [...found].sort()
}

/**
 * Run the observation-only witness for one audit.
 *
 * Returns `undefined` when the run never enabled it. A run that enabled it but
 * has no usable screenshot, no vision route, or an empty reply reports
 * `unavailable` — the caller must not turn that into a pass.
 */
export async function runVisualWitness(deps: VisualDeps): Promise<VisualWitness | undefined> {
  if (deps.state.visual?.enabled !== true) return undefined
  const images = await pickImages(deps)
  const hashes = images.map(image => ({ path: image.path, sha256: image.sha256 }))
  if (images.length === 0) {
    return { result: 'unavailable', reason: '本任务没有新增或修改的截图（png/jpg/webp）', images: hashes }
  }
  const ctx = deps.ctx
  const attachments = ctx.get('attachments') as AttachmentFace | undefined
  const llm = ctx.get('llm') as LlmFace | undefined
  if (attachments?.saveImages === undefined || llm?.prepareCall === undefined) {
    return { result: 'unavailable', reason: '视觉取证服务不可用（attachments/llm 未挂载）', images: hashes }
  }
  const routes = witnessRoutes(deps)
  if (routes.length === 0) return { result: 'unavailable', reason: '未配置视觉取证模型', images: hashes }
  let refs: readonly SavedImage[]
  try {
    refs = await attachments.saveImages(images.map(image => ({
      data: image.bytes,
      mediaType: image.mediaType,
      name: basename(image.path),
    })))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { result: 'unavailable', reason: `截图入库失败：${reason}`, images: hashes }
  }
  // Three segments, never one flattened string: the instruction is the static
  // prefix (identical for every task in the run, so the provider can cache it),
  // the task definition is the semi-static middle, and the screenshots are the
  // dynamic tail.
  const instruction = messageOf(WITNESS_INSTRUCTION)
  const taskMessage = messageOf(JSON.stringify({
    task: { id: deps.task.id, title: deps.task.title, acceptance: deps.task.acceptance },
  }))
  const imageMessage = createUserMessage({
    content: [
      { type: 'text' as const, text: JSON.stringify({ images: hashes }) },
      ...refs.map(ref => ({ type: 'image' as const, attachment: ref as never })),
    ],
    source: { kind: 'user' },
  }) as never
  const messages = [instruction, taskMessage, imageMessage]
  const prepareCall = llm.prepareCall.bind(llm)
  let lastReason = '视觉取证模型不可用'
  let lastCode: string | undefined
  let lastModel: string | undefined
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index]
    lastModel = routeLabel(route)
    // A model whose adapter declared text-only input is unusable for the witness:
    // the runtime does not fail such a call, it swaps the images for a text
    // placeholder, so the reply would be a fabricated (imageless) observation.
    const outcome = await callJudgeRoute<ParsedFindings>({
      prepareCall,
      route,
      system: WITNESS_SYSTEM,
      messages,
      decode: parseFindings,
      unparseableMessage: '视觉取证返回了不可解析的结果',
      errorMessage: '视觉取证调用失败',
      hasAlternate: index + 1 < routes.length,
      // The veto runs before `stream()`, so a text-only route is never dispatched.
      inspect: prepared => (Array.isArray(prepared.inputModalities) && !prepared.inputModalities.includes('image')
        ? { failure: '模型未声明图片输入（UNSUPPORTED_CONTENT）', code: 'UNSUPPORTED_CONTENT' }
        : null),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      ...(deps.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: deps.idleTimeoutMs }),
      ...(deps.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: deps.totalTimeoutMs }),
    })
    if (outcome.ok && outcome.value !== undefined) {
      const artifact = await writeArtifact(deps, lastModel, hashes, outcome.value)
      return {
        result: 'ok',
        model: lastModel,
        findings: outcome.value.findings,
        ...(outcome.value.summary === undefined ? {} : { summary: outcome.value.summary }),
        images: hashes,
        ...(artifact === undefined ? {} : { artifact }),
      }
    }
    lastCode = outcome.ok ? 'UNPARSEABLE' : outcome.code
    const modalityBlocked = lastCode === 'UNSUPPORTED_CONTENT'
    // The kernel already named the budget that ran out and already classified a
    // terminal error; `failureLabel` supplies the operator-facing label the
    // reason renderer de-duplicates against.
    lastReason = lastCode === 'TIMEOUT' || lastCode === 'MAX_TOKENS'
      ? failureLabel(lastCode)
      : outcome.ok ? '视觉取证返回了不可解析的结果' : outcome.failure
    if (index + 1 < routes.length) {
      const next = routes[index + 1]
      // A declared text-only route is a route problem, not a deployment problem:
      // the configured visual fallback is exactly the right next attempt, whatever
      // `failureAction` would say about UNSUPPORTED_CONTENT.
      if (!modalityBlocked && failureAction(lastCode, route.provider, next.provider) !== 'switch') break
    }
  }
  return {
    result: 'unavailable',
    reason: failureReason(lastCode, lastReason),
    ...(lastModel === undefined ? {} : { model: lastModel }),
    images: hashes,
  }
}

/**
 * One operator-facing reason line.
 *
 * Some branches already stored the exact label (`EMPTY_RESPONSE`, `MAX_TOKENS`),
 * so prefixing it unconditionally rendered the same sentence twice.
 */
function failureReason(code: string | undefined, detail: string): string {
  const label = failureLabel(code)
  if (detail === label || detail.includes(label)) return detail
  if (code !== undefined && detail.includes(`（${code}）`)) return detail
  return `${label}：${detail}`
}

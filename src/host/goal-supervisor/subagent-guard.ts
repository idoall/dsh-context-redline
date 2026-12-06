/**
 * 子会话护栏继承（docs/21 §4.4 / docs/22 U14）。
 *
 * L2 督导主会话的护栏只挂在主会话自己的 `agentCtx` 上，而真正动手改文件的
 * 往往是它派出的子会话。没有这一层时，一个子会话可以：
 *
 *   - `write('docs/guard/<run>/tasks/T1/notes.md')` 代写「## 完成声明」；
 *   - `bash('git commit -m x')` 绕过每任务检查点自己提交；
 *   - 在 `enforce` 运行里写任意越界文件，直到整任务跑完才被事后 `BLOCKED`。
 *
 * 这里按谱系把边界护栏沿 `parentSession` 继承下去：
 *
 *   1. 只认 `header.origin === 'subagent'` 的子会话（普通 fork 也会保留
 *      `parentSession`，仅凭它存在就判定子会话会把 fork 错绑到别人的 run 上）；
 *   2. 最多向上 5 跳，`visited` 集合保证 A→B→A 的循环直接放弃；
 *   3. 命中一个仍然活跃（非 `completed`）的 L2 run 才安装，找不到就是零开销零注册；
 *   4. 所有模式都物理禁写台账、禁破坏性 git 写命令；`enforce` 额外把写路径
 *      限制在当前任务 scope 内，并当场给出允许的 scope 与「向主线汇报、由主线
 *      写 requests/」的扩范围指引：子会话对台账的任何路径都没有写权，
 *      让子会话自己去写申请只会让它撞墙（G1）。
 *
 * 边界声明走 `systemPrompt.context`（≤400 B），不灌主会话的编排规则；冻结目标卡
 * 仍然只属于主会话的 `systemPrompt.section`。
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { clipBytes } from './anchor'
import { pathInScope } from './git'
import { runningTasks } from './loop'
import { isExistingSpecPath } from './scope'
import { locateRunRoot, runDirLabel, scanRuns, type StorageMode } from './run-location'
import type { EnforcementMode, GuardState } from './schema'
import { GuardStore } from './store'
import { declaredWritePaths } from './write-paths'
import { REDLINE_DATA_DIR_NAME } from '../../shared/redline-paths'

/** `systemPrompt.context` 名称：子会话边界声明。 */
export const SUBAGENT_ANCHOR_STATE = 'redline:subagent-boundary'
/** 渲染在主会话状态块之后：子会话没有那个块，这个顺序只用于稳定排序。 */
export const SUBAGENT_ANCHOR_ORDER = 940
export const SUBAGENT_CONTEXT_OPEN = '<subagent_boundary>'
export const SUBAGENT_CONTEXT_CLOSE = '</subagent_boundary>'
/** 边界声明的硬字节预算（docs/21 §4.4：≤400 B）。 */
export const SUBAGENT_CONTEXT_BUDGET_BYTES = 400
/** 谱系追踪的最大跳数（含最远祖先）。 */
export const MAX_ANCESTOR_HOPS = 5

/** 台账物理禁写。子会话没有 notes.md 例外——完成声明只能由主会话写。 */
export const SUBAGENT_DENIAL_LEDGER
  = 'guard: 子会话禁止写督导台账（docs/guard/**、.guard/** 或插件运行目录）；笔记与「## 完成声明」只能由主会话写。'
/** 破坏性 git 写命令物理禁执行：检查点与标签由督导自己维护。 */
export const SUBAGENT_DENIAL_GIT
  = 'guard: 子会话禁止执行破坏性 git 写命令（commit/push/tag/reset --hard/checkout --/clean/rebase/merge）；提交与打标签由督导负责。'

/** 会话头里本模块读的字段（`SessionHeader` 的结构化子集，不引宿主类型）。 */
export interface SubagentHeader {
  readonly id?: string
  readonly cwd?: string
  readonly origin?: string
  readonly parentSession?: string
  readonly delegationDepth?: number
}

export interface SubagentAgentFace {
  readonly id?: string
  readonly session?: { readonly header?: SubagentHeader }
}

/** 宿主 ctx：服务查找与 `agent/disposed`。 */
export interface SubagentGuardContext {
  get?(name: string): unknown
  on?(name: string, handler: (payload: unknown) => unknown): unknown
}

export interface SubagentAgentCtx {
  get?(name: string): unknown
  on?(name: string, handler: (...args: unknown[]) => unknown): unknown
  readonly tools?: unknown
}

/** `resolveSupervisedAncestor` 的命中结果：所属活跃 L2 主会话 + 安装护栏所需的全部事实。 */
export interface SupervisedAncestor {
  readonly runId: string
  readonly root: string
  readonly taskId: string | null
  readonly scope: readonly string[]
  readonly mainSessionId: string
  /** 子会话的工作目录（运行台账按它定位）。 */
  readonly cwd: string
  /** 模型可见的运行目录标签（`docs/guard/<id>` / `.guard/runs/<id>` / 绝对路径）。 */
  readonly runLabel: string
  readonly enforcement: EnforcementMode
  readonly mode: StorageMode
}

/** 写入类工具：它们的参数里带目标路径。 */
const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'multi_edit',
  'create_file',
  'write_file',
  'patch',
])

/** 命令类工具：它们能直接执行 shell（`terminal_*` 也在此列）。 */
const SHELL_TOOLS = new Set(['bash', 'run_code', 'shell', 'exec', 'terminal'])

/** git 子命令里破坏检查点的写操作。 */
const DESTRUCTIVE_GIT_SUBCOMMANDS = new Set(['commit', 'push', 'tag', 'merge', 'rebase', 'clean'])

/** 带独立取值的 git 全局选项：跳过它们的值再找子命令。 */
const GIT_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
  '--shallow-file',
])

/** 台账目录名的两段工作区拼写。 */
const LEDGER_ROOTS = ['docs/guard', '.guard']

function isShellTool(name: string): boolean {
  return SHELL_TOOLS.has(name) || /^terminal(?:_|$)/.test(name)
}

/** Tool arguments are `unknown`; a JSON string is accepted defensively. */
function argsOf(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** The harness home (`dshHomePath(...)`), or `null` when the service is absent. */
function dshHomeOf(ctx: SubagentGuardContext | undefined): string | null {
  const home = ctx?.get?.('dshHomePath')
  if (typeof home !== 'function') return null
  try {
    const value = (home as () => unknown)()
    if (typeof value !== 'string' || value.trim() === '') return null
    const trimmed = value.trim()
    // The harness home is the PARENT of our data directory. A host that answered
    // with the data directory itself would make the run scan look for a nested
    // copy; only the shared constant names that directory (namespace face 7).
    return basename(trimmed) === REDLINE_DATA_DIR_NAME ? null : trimmed
  } catch {
    return null
  }
}

function nativeRealpath(path: string): string {
  const native = (realpathSync as unknown as { native?: (value: string) => string }).native
  return typeof native === 'function' ? native(path) : realpathSync(path)
}

/** True only when `probe` genuinely does not exist yet (a symlink or a denied read is not 'missing'). */
function missingEntry(probe: string): boolean {
  try {
    lstatSync(probe)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * `absolute` relative to `root` (posix separators), or `null` when it escapes it.
 *
 * The nearest existing ancestor is resolved first, so a path that does not exist
 * yet still cannot be written through a symlinked parent into the ledger.
 */
function realRelativeOf(root: string, absolute: string): string | null {
  let realRoot: string
  try {
    realRoot = nativeRealpath(root)
  } catch {
    realRoot = root
  }
  let probe = absolute
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = nativeRealpath(probe)
      const resolved = tail.length === 0 ? real : join(real, ...tail.reverse())
      const rel = relative(realRoot, resolved)
      if (rel === '') return '.'
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    } catch {
      if (!missingEntry(probe)) return null
      const parent = dirname(probe)
      if (parent === probe) return null
      tail.push(basename(probe))
      probe = parent
    }
  }
  return null
}

/** True when the workspace-relative posix path names a supervisor ledger. */
function isLedgerRelative(posix: string): boolean {
  const lower = posix.toLowerCase()
  return LEDGER_ROOTS.some(root => lower === root || lower.startsWith(`${root}/`))
}

interface GuardRoots {
  readonly cwd: string
  readonly root: string
}

function guardPathDenial(raw: string, roots: GuardRoots): string | undefined {
  const declared = raw.trim()
  if (declared === '') return undefined
  const absolute = isAbsolute(declared) ? declared : join(roots.cwd, declared)
  // The run's own ledger first, wherever it lives: a plugin-data ledger is
  // outside the checkout, so a workspace-relative rule can never see it.
  if (realRelativeOf(roots.root, absolute) !== null) return SUBAGENT_DENIAL_LEDGER
  const inside = realRelativeOf(roots.cwd, absolute)
  if (inside !== null) return isLedgerRelative(inside) ? SUBAGENT_DENIAL_LEDGER : undefined
  // Outside this checkout: an absolute spelling of another workspace's ledger is
  // still a ledger write, and a subagent has no business writing one.
  const posix = absolute.split(sep).join('/').toLowerCase()
  return LEDGER_ROOTS.some(root => posix.includes(`/${root}/`)) ? SUBAGENT_DENIAL_LEDGER : undefined
}

/** One command word without shell quoting noise. */
function unquote(word: string): string {
  return word.replace(/^['"]+/, '').replace(/['"]+$/, '')
}

/** `git` / `/usr/bin/git` / `'git'` all name the same binary. */
function commandName(word: string): string {
  const parts = unquote(word).split('/')
  return parts.at(-1) ?? ''
}

interface GitInvocation {
  readonly name: string
  readonly rest: readonly string[]
}

/** The first non-option word after `git`, skipping the global options that take a value. */
function gitInvocation(words: readonly string[]): GitInvocation | null {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]
    if (word === '') continue
    if (word.startsWith('-')) {
      const name = word.split('=')[0] ?? word
      if (GIT_OPTIONS_WITH_VALUE.has(name) && !word.includes('=')) index += 1
      continue
    }
    return { name: word, rest: words.slice(index + 1) }
  }
  return null
}

/**
 * Denial for a destructive git write command, or `undefined` when the text is safe.
 *
 * Deliberately conservative: a segment is split on every shell separator, so
 * `cd x && git commit` and `bash -lc 'git push'` are both read as a git command.
 * Read-only git (`status`, `diff`, `log --grep commit`) stays allowed.
 */
export function destructiveGitDenial(command: string): string | undefined {
  for (const segment of command.split(/[\n\r;&|`(){}<>]+/)) {
    const words = segment.split(/\s+/).filter(word => word !== '').map(unquote)
    for (let index = 0; index < words.length; index += 1) {
      if (commandName(words[index] ?? '') !== 'git') continue
      const invocation = gitInvocation(words.slice(index + 1))
      if (invocation === null) continue
      if (DESTRUCTIVE_GIT_SUBCOMMANDS.has(invocation.name)) return SUBAGENT_DENIAL_GIT
      if (invocation.name === 'reset' && invocation.rest.includes('--hard')) return SUBAGENT_DENIAL_GIT
      if (invocation.name === 'checkout' && invocation.rest.includes('--')) return SUBAGENT_DENIAL_GIT
    }
  }
  return undefined
}

/**
 * Program text that can actually start a process.
 *
 * A PTC program that only writes documentation may mention `git commit` in its
 * payload; that is not an execution and must not be refused. Every real git
 * invocation goes through one of these shapes (shell tool, child_process, or a
 * runtime-specific process API).
 */
const PROGRAM_EXECUTION_HINT = new RegExp(
  String.raw`\bchild_process\b`
  + String.raw`|\b(?:execSync|execFileSync|execFile|exec|spawnSync|spawn|fork)\s*\(`
  + String.raw`|\b(?:Deno\.Command|Bun\.spawn)\b`
  + String.raw`|\btools\s*\.\s*(?:bash|shell|terminal\w*)\s*\(`,
)

/**
 * The program's string literals in source order, joined into one command line.
 *
 * Node's process APIs take the binary and its arguments as separate literals
 * (`execFileSync('git', ['commit', '-m', 'wip'])`), so scanning the raw source
 * as whitespace-separated words misses them. Joining the literal VALUES makes
 * both shapes read as `git commit -m wip`.
 */
const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g

function programLiterals(code: string): string {
  const literals: string[] = []
  for (const token of code.match(STRING_LITERAL) ?? []) {
    literals.push(token.slice(1, -1).replace(/\\(['"`\\])/g, '$1'))
  }
  return literals.join(' ')
}

/**
 * Denial for a destructive git write command written inside a PTC program.
 *
 * Static, best-effort defense: only programs that can start a process are
 * scanned, and a text-level match refuses the whole program. It cannot see a
 * command assembled at runtime, which is why the turn-end git diff scope check
 * remains the final authority (docs/17 §26.3).
 */
export function destructiveGitProgramDenial(code: string): string | undefined {
  if (!PROGRAM_EXECUTION_HINT.test(code)) return undefined
  return destructiveGitDenial(programLiterals(code))
}

/** Every string a shell-shaped tool call carries (command / code / terminal text). */
function shellText(args: Record<string, unknown>): string {
  const parts: string[] = []
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (depth >= 3 || value === null || typeof value !== 'object') return
    for (const item of Object.values(value as Record<string, unknown>)) walk(item, depth + 1)
  }
  for (const value of Object.values(args)) walk(value, 0)
  return parts.join('\n')
}

/** The unresolved-path denial: an unscoped mutation is refused while enforcing. */
function unscopedDenial(tool: string): string {
  return `guard: ${tool} 没有声明可校验的文件路径；enforce 模式下请改用带 file_path 的 write/edit。`
}

/** The scope denial names the allowed list and hands the request back to the main session. */
function scopeDenial(path: string, taskId: string, scope: readonly string[], runLabel: string): string {
  return `guard: ${path} 不在当前任务（${taskId}）scope 内。允许：${scope.join('、')}。`
    + `需要扩大范围时，向主会话汇报，由主会话写入 ${runLabel}/requests/*.json，主线确认后再改。`
}

/**
 * The one narrow out-of-scope write a subagent may make in `enforce` mode.
 *
 * The main session is physically read-only there, so the worker is the only
 * one who can adapt an EXISTING unit test that a task's own probe depends on.
 * This layer only proves the cheap, local facts (shape, still a regular file,
 * not another task's scope); the authoritative grant — `baseCommit` existence,
 * all probes green, automatic-budget — is still `decideAutoTestScope` in the
 * audit, and a write outside that rule ends in the unchanged hard block.
 */
function isExistingSpecWrite(normalized: string, cwd: string, live: GuardState, runningIds: ReadonlySet<string>): boolean {
  if (!isExistingSpecPath(normalized)) return false
  // A path another task declared is never this task's adaptation.
  const owner = live.tasks.find(task =>
    !runningIds.has(task.id) && task.scope.length > 0 && pathInScope(normalized, task.scope))
  if (owner !== undefined) return false
  try {
    const info = lstatSync(join(cwd, normalized))
    // A new file (no entry yet) and a symlink swap both stay denied: neither is
    // "an existing unit test being adapted".
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

interface LocatedRun {
  readonly runId: string
  readonly root: string
  readonly mode: StorageMode
  readonly state: GuardState
}

/** The live L2 run mounted for one session id, or `null` when there is none. */
async function supervisedRunOf(
  ctx: SubagentGuardContext | undefined,
  sessionId: string,
  cwd: string,
): Promise<LocatedRun | null> {
  let runs: Awaited<ReturnType<typeof scanRuns>>
  try {
    runs = await scanRuns({ cwd, home: dshHomeOf(ctx), workspace: cwd })
  } catch {
    return null
  }
  let best: { readonly runId: string; readonly root: string; readonly mode: StorageMode; readonly updatedAt: number } | null = null
  for (const run of runs) {
    if (run.meta.sessionId !== sessionId) continue
    if (best === null || run.meta.updatedAt >= best.updatedAt) {
      best = { runId: run.runId, root: run.root, mode: run.mode, updatedAt: run.meta.updatedAt }
    }
  }
  if (best === null) return null
  const state = await new GuardStore(best.root).readState()
  // A completed run is an ordinary conversation again: the same stand-down rule
  // the main session's own `checkTool` applies.
  if (state === null || state.status === 'completed') return null
  return { runId: best.runId, root: best.root, mode: best.mode, state }
}

/** The live agent header for a session, else the durable one; `null` when neither answers. */
async function headerOf(ctx: SubagentGuardContext | undefined, sessionId: string): Promise<SubagentHeader | null> {
  const agents = ctx?.get?.('agents') as { get?(id: string): unknown } | undefined
  const live = agents?.get?.(sessionId) as { session?: { header?: SubagentHeader } } | undefined
  const liveHeader = live?.session?.header
  if (liveHeader !== undefined) return liveHeader
  const query = ctx?.get?.('sessionQuery') as {
    readSession?(id: string): Promise<{ readonly session?: SubagentHeader } | null>
  } | undefined
  if (typeof query?.readSession !== 'function') return null
  try {
    const snapshot = await query.readSession(sessionId)
    const header = snapshot?.session
    return header === undefined ? null : header
  } catch {
    return null
  }
}

/**
 * Find the active L2 supervisor run that owns this subagent's session.
 *
 * Walks at most {@link MAX_ANCESTOR_HOPS} `parentSession` links. The walk only
 * follows links between SUBAGENT sessions: an intermediate session that is not
 * itself `origin === 'subagent'` is a different lineage (a fork, or the human's
 * own root), and binding its children to another run's scope would be a lie.
 *
 * `cwdHint` is the host's EFFECTIVE directory for this session (a worktree run
 * enters its checkout through `workingDirectory`, and the child header keeps the
 * source project forever — `dsh-subagent/child-agent.ts` copies `header.cwd`).
 * Without it a worktree run's ledger would never be found from a subagent.
 */
export async function resolveSupervisedAncestor(
  ctx: SubagentGuardContext | undefined,
  agent: SubagentAgentFace | undefined,
  cwdHint?: string,
): Promise<SupervisedAncestor | null> {
  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  const header = agent?.session?.header
  if (sessionId === '' || header === undefined) return null
  // `parentSession` alone never means 'subagent': a fork keeps it too.
  if (header.origin !== 'subagent') return null
  let cursor = typeof header.parentSession === 'string' ? header.parentSession.trim() : ''
  const hint = typeof cwdHint === 'string' ? cwdHint.trim() : ''
  let cwd = hint !== '' ? hint : typeof header.cwd === 'string' ? header.cwd.trim() : ''
  if (cursor === '' || cwd === '') return null
  const visited = new Set<string>([sessionId])
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (visited.has(cursor)) return null
    visited.add(cursor)
    const found = await supervisedRunOf(ctx, cursor, cwd)
    if (found !== null) {
      const active = runningTasks(found.state)
      const task = active.at(0)
      const scope = [...new Set(active.flatMap(item => item.scope))]
      return {
        runId: found.runId,
        root: found.root,
        taskId: task?.id ?? null,
        scope,
        mainSessionId: cursor,
        cwd,
        runLabel: runDirLabel(found.mode, found.root, found.runId),
        enforcement: found.state.enforcement,
        mode: found.mode,
      }
    }
    const ancestor = await headerOf(ctx, cursor)
    if (ancestor === null || ancestor.origin !== 'subagent') return null
    const next = typeof ancestor.parentSession === 'string' ? ancestor.parentSession.trim() : ''
    if (next === '') return null
    // The host hint wins for the whole lineage: a child header only ever names
    // the source project, so following it would look for the ledger in the wrong
    // checkout on the very first worktree hop.
    if (hint === '' && typeof ancestor.cwd === 'string' && ancestor.cwd.trim() !== '') cwd = ancestor.cwd.trim()
    cursor = next
  }
  return null
}

/** Render the ≤400 B boundary declaration from the latest ledger snapshot. */
export function renderSubagentBoundary(state: GuardState, info: SupervisedAncestor): string {
  if (state.status === 'completed') {
    return SUBAGENT_CONTEXT_OPEN + '\n所属督导已收口（run ' + info.runId + '），本子会话只受通用规则约束。\n' + SUBAGENT_CONTEXT_CLOSE
  }
  const tasks = runningTasks(state)
  const taskId = tasks.length === 0 ? '（无在途任务）' : tasks.map(item => item.id).join('、')
  const scopes = [...new Set(tasks.flatMap(item => item.scope))]
  const scope = scopes.length === 0 ? '（当前任务未声明）' : scopes.join('、')
  const enforcement = state.enforcement === 'enforce' ? '；越界写当场拒绝' : ''
  const lines = [
    `子会话：${taskId} | run ${info.runId} | 主线 ${info.mainSessionId}`,
    `可改：${scope}${enforcement}`,
    `禁写台账：${info.runLabel}、docs/guard/**、.guard/**（含完成声明）`,
    '禁 git 写：commit/push/tag/reset --hard/checkout --/clean/rebase/merge；扩范围报主线写 requests/',
  ]
  return clipBytes(SUBAGENT_CONTEXT_OPEN + '\n' + lines.join('\n') + '\n' + SUBAGENT_CONTEXT_CLOSE, SUBAGENT_CONTEXT_BUDGET_BYTES)
}

export interface SubagentGuardHandle {
  /** The tool guard's decision; `undefined` means the call is allowed. Exported for tests. */
  readonly checkTool: (exec: Record<string, unknown>) => string | undefined
  /** The boundary text as the next step would receive it. */
  readonly contextText: () => string
  /** Re-read the ledger (a task switch or a completed run is visible to the next call). */
  readonly refresh: () => Promise<void>
  /** Release the context contribution and the tool guard. */
  readonly detach: () => void
  /** `false` when the host exposed neither `tools.guard` nor `systemPrompt.context`. */
  readonly installed: boolean
}

function noopHandle(): SubagentGuardHandle {
  return {
    checkTool: () => undefined,
    contextText: () => '',
    refresh: () => Promise.resolve(),
    detach: () => undefined,
    installed: false,
  }
}

/** A contribution/disposer returned by the host, when it returns one. */
function disposerOf(value: unknown): (() => void) | undefined {
  return typeof value === 'function' ? value as unknown as () => void : undefined
}

/**
 * Install the inherited boundary guard on one subagent session.
 *
 * Degrades to a no-op handle when the host exposes neither `tools.guard` nor
 * `systemPrompt.context` (a bare test composition, or an older host), and never
 * throws: a guard is not allowed to break session creation.
 */
export async function installSubagentGuard(
  ctx: SubagentGuardContext | undefined,
  agentCtx: SubagentAgentCtx | undefined,
  agent: SubagentAgentFace | undefined,
  info: SupervisedAncestor,
): Promise<SubagentGuardHandle> {
  const tools = agentCtx?.get?.('tools') ?? agentCtx?.tools
  const guardFace = (tools as { guard?: unknown } | undefined)?.guard
  const systemPrompt = agentCtx?.get?.('systemPrompt') as {
    context?(contribution: {
      readonly name: string
      readonly order: number
      readonly text: string | (() => string)
      readonly interpolate: boolean
      readonly required: boolean
    }): unknown
  } | undefined
  const contextFace = systemPrompt !== undefined && typeof systemPrompt.context === 'function'
    ? systemPrompt.context.bind(systemPrompt)
    : undefined
  if (typeof guardFace !== 'function' && typeof contextFace !== 'function') return noopHandle()

  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  const initial = await new GuardStore(info.root).readState()
  if (initial === null) return noopHandle()
  let live = initial
  let detached = false

  const readLive = async (): Promise<GuardState | null> => {
    try {
      // The ledger may have moved layouts since the run was created; ask the same
      // locator the attach path uses before falling back to the resolved root.
      const located = await locateRunRoot({
        cwd: info.cwd,
        runId: info.runId,
        home: dshHomeOf(ctx),
        workspace: info.cwd,
      })
      return await new GuardStore(located?.root ?? info.root).readState()
    } catch {
      return null
    }
  }
  const refresh = async (): Promise<void> => {
    const next = await readLive()
    if (next !== null) live = next
  }

  // A synchronous guard cannot await the ledger, so it refreshes in the background
  // at most once per second: a task switch shows up on the next call, and a
  // completed run stands the guard down shortly after the ledger says so.
  let refreshing = false
  let lastRefresh = 0
  const refreshSoon = (): void => {
    if (refreshing) return
    const now = Date.now()
    if (lastRefresh !== 0 && now - lastRefresh < 1_000) return
    lastRefresh = now
    refreshing = true
    void readLive().then(
      (next) => { if (next !== null) live = next },
      () => undefined,
    ).finally(() => { refreshing = false })
  }

  const contextText = (): string => (detached ? '' : renderSubagentBoundary(live, info))
  const roots: GuardRoots = { cwd: info.cwd, root: info.root }

  const checkTool = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== sessionId) return undefined
    refreshSoon()
    if (live.status === 'completed') return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    const args = argsOf(exec.arguments)
    if (isShellTool(name)) {
      // A PTC `run_code` is a program entry, not a shell command: use the same
      // program-level scan as the main-session guard so executable Node shapes
      // are caught and a documentation write that merely names git is not.
      const denial = name === 'run_code'
        ? destructiveGitProgramDenial(typeof args.code === 'string' ? args.code : '')
        : destructiveGitDenial(shellText(args))
      if (denial !== undefined) return denial
    }
    if (!WRITE_TOOLS.has(name)) return undefined
    const paths = declaredWritePaths(name, args)
    // The ledger ban holds in every mode: even the main session's `notes.md`
    // exception does not extend to a subagent.
    for (const path of paths) {
      const denial = guardPathDenial(path, roots)
      if (denial !== undefined) return denial
    }
    if (live.enforcement !== 'enforce') return undefined
    const tasks = runningTasks(live)
    if (tasks.length === 0) return undefined
    if (paths.length === 0) return unscopedDenial(name)
    const scopes = [...new Set(tasks.flatMap(item => item.scope))]
    const taskIds = tasks.map(item => item.id).join('、')
    const runningIds = new Set(tasks.map(item => item.id))
    for (const path of paths) {
      const absolute = isAbsolute(path) ? path : join(info.cwd, path)
      const normalized = realRelativeOf(info.cwd, absolute)
      if (normalized === null || normalized === '' || normalized === '..' || normalized.startsWith('../') || isAbsolute(normalized)) {
        return `guard: 只允许写工作区内、且在当前任务（${taskIds}）scope 内的文件；允许：${scopes.join('、') || '（未声明）'}。`
      }
      if (tasks.some(item => pathInScope(normalized, item.scope))) continue
      if (isExistingSpecWrite(normalized, info.cwd, live, runningIds)) continue
      return scopeDenial(normalized, taskIds, scopes, info.runLabel)
    }
    return undefined
  }

  const disposers: (() => void)[] = []
  if (typeof contextFace === 'function') {
    const registered = contextFace({
      name: SUBAGENT_ANCHOR_STATE,
      order: SUBAGENT_ANCHOR_ORDER,
      text: contextText,
      interpolate: false,
      required: false,
    })
    const dispose = disposerOf(registered)
    if (dispose !== undefined) disposers.push(dispose)
  }
  if (typeof guardFace === 'function') {
    const face = guardFace as (fn: SubagentGuardHandle['checkTool']) => unknown
    const dispose = disposerOf(face.call(tools, checkTool))
    if (dispose !== undefined) disposers.push(dispose)
  }

  const detach = (): void => {
    if (detached) return
    detached = true
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* a host disposer that throws must not break session disposal */
      }
    }
  }

  // Register on BOTH surfaces: the root ctx is where the harness dispatches
  // `agent/disposed` (the watcher proves it), while the agent's own ctx is the
  // one that is guaranteed to exist for a subagent created outside the watcher.
  if (typeof ctx?.on === 'function') {
    try {
      const dispose = disposerOf(ctx.on('agent/disposed', (payload: unknown) => {
        const disposed = (payload as { agent?: { readonly id?: unknown } } | undefined)?.agent
        // Only OUR disposal is a reason to tear the guard down: an unknown payload
        // must never remove protection that is still in force.
        if (disposed === undefined || typeof disposed.id !== 'string' || disposed.id !== sessionId) return
        detach()
      }))
      if (dispose !== undefined) disposers.push(dispose)
    } catch {
      /* an inert ctx is a degrade, not a failure */
    }
  }
  if (typeof agentCtx?.on === 'function') {
    try {
      const dispose = disposerOf(agentCtx.on('agent/disposed', () => { detach() }))
      if (dispose !== undefined) disposers.push(dispose)
    } catch {
      /* same: never break session creation */
    }
  }

  return { checkTool, contextText, refresh, detach, installed: true }
}

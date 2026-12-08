/**
 * 子会话护栏继承（docs/21 §4.4 / docs/22 U14）。
 *
 * L2 督导主会话的护栏只挂在主会话自己的 `agentCtx` 上，而真正动手改文件的
 * 往往是它派出的子会话。没有这一层时，一个子会话可以：
 *
 *   - `write('docs/guard/<run>/tasks/T1/notes.md')` 代写主会话的笔记；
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
import { pathInScope } from './git'
import { runningTasks } from './loop'
import { isExistingSpecPath } from './scope'
import { locateRunRoot, runDirLabel, scanRuns, type StorageMode } from './run-location'
import { liveLedgerEntryOf, liveLedgerSeqOf } from './live-ledger'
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
/** 谱系追踪的最大跳数（含最远祖先）。 */
export const MAX_ANCESTOR_HOPS = 5

/** 台账物理禁写。子会话没有 notes.md 例外——笔记只能由主会话写。 */
export const SUBAGENT_DENIAL_LEDGER
  = 'guard: 这里是督导的记录目录（台账），只有主会话能写，子会话写不了。下一步：把要记的内容交给主会话。'
/** 破坏性 git 写命令物理禁执行：检查点与标签由督导自己维护。 */
export const SUBAGENT_DENIAL_GIT
  = 'guard: 这条 git 命令会改写历史或覆盖还没提交的改动（commit/push/tag/reset --hard/checkout --/clean/rebase/merge），子会话不能跑。'
    + '下一步：把改动留在工作区，交给督导提交。'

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

/**
 * 《生成物》：`next dev` / `tsc` 自己就会重写的文件。
 *
 * 还原其中一个**不是**「把人做的工作丢掉」，而是撤掉工具自己产生的噪声。没有
 * 这一条时，跑过 `next dev` 的子会话会被卡死：文件变了、任务 scope 里又没有它、
 * `git checkout --` 被拒，任务再也回不到干净状态。这里刻意做成文件名**白名单**，
 * 而绝不是对源码的模式匹配。
 */
const GENERATED_ARTIFACT = /(?:^|\/)(?:next-env\.d\.ts|[^/]+\.tsbuildinfo)$|(?:^|\/)\.next\/|(?:^|\/)node_modules\/\.cache\//

/** `path` 是否属于构建工具自己的输出（而不是人写的文件）。 */
export function isGeneratedArtifactPath(path: string): boolean {
  return GENERATED_ARTIFACT.test(unquote(path).split(sep).join('/'))
}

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
 * 打开 heredoc 的那一行：分隔符、是否显式加引号、以及那一行原文。
 */
interface HeredocOpener {
  /** 分隔符（`<<EOF` 里的 `EOF`）。 */
  readonly name: string
  /** 分隔符是否显式加引号：`<<'EOF'` / `<<"EOF"` / `<<\EOF` 都是「加引号」。 */
  readonly quoted: boolean
  /** 打开 heredoc 的那一整行，用来判断它是不是 shell/解释器入口。 */
  readonly line: string
}

/** 前缀词：它们自己不执行正文，真正执行的是后面那个命令。 */
const EXECUTION_PREFIXES = new Set(['sudo', 'env', 'exec', 'command', 'nohup', 'time', 'nice', 'xargs'])

/**
 * 前缀后面**带独立取值**的选项：`sudo -u root bash` / `nice -n 5 sh` 里的
 * `root` / `5` 是选项的取值，不是命令名。跳过选项必须连取值一起跳过，否则取值会
 * 顶到命令位上，真正的解释器就被漏掉了（heredoc 正文于是被当成数据放行）。
 *
 * 刻意只收确定取独立值的短选项：`sudo -i`、`env -i`、`sudo -E` 是开关而不是取值，
 * 把它们也当作取值选项会反过来吞掉真正的命令（`env -i sh <<'EOF'` 就漏拦了）。
 */
const OPTIONS_WITH_VALUE = new Set([
  // sudo（`-u root` 这种连值）
  '-u', '-g', '-p', '-C', '-D', '-h', '-r', '-t', '-U', '-T',
  // env（`-u NAME` 这种连值）
  '-S',
  // nice / time（`-n 5` 这种连值）
  '-n', '-f', '-o',
  // xargs（`-n 1` 这种连值）
  '-I', '-L', '-P', '-s', '-a',
  // exec（`-a name` 这种连值）
  '-a',
  // 长选项
  '--user', '--group', '--prompt', '--close-from', '--chdir', '--role', '--type',
  '--other-user', '--host', '--unset', '--split-string', '--adjustment', '--format',
  '--output', '--delimiter', '--max-args', '--max-lines', '--max-procs', '--max-chars',
  '--arg-file',
])

/**
 * 会把 stdin 当成**程序**来执行的命令。
 *
 * `sh <<'EOF'` / `python - <<'EOF'` 里的正文就是它要跑的代码，即使分隔符加了引号
 * 也不是「文档数据」。名字里出现这些命令时，heredoc 正文必须继续参与扫描。
 */
const STDIN_CODE_COMMANDS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh',
  'eval', 'source', '.', 'su', 'runuser',
  'python', 'python2', 'python3', 'pypy', 'node', 'nodejs', 'deno', 'bun',
  'perl', 'ruby', 'php', 'pwsh', 'powershell', 'osascript', 'awk', 'sed',
])

/**
 * 带小版本号的解释器名：`python3.11` / `python2.7` / `pypy3`。
 *
 * 版本号是同一个解释器的另一种写法，只认 `python3` 这种裸名字会让
 * `python3.11 <<'EOF'` 里 `os.system('git push')` 整段隐形。
 */
const STDIN_CODE_VERSIONED = /^(?:python|pypy)\d*(?:\.\d+)*$/u

/** 这个命令名是否会把 stdin 当成程序来执行（含版本号写法）。 */
function isStdinCodeCommand(name: string): boolean {
  return STDIN_CODE_COMMANDS.has(name) || STDIN_CODE_VERSIONED.test(name)
}

/**
 * 去掉命令词前面的分组/否定记号：`(bash` / `{ bash` / `! bash`。
 *
 * 子壳 `(bash <<'EOF')` 里的 `(` 和命令名连在一起，不剥掉就认不出解释器。
 */
function stripLeadingGroup(word: string): string {
  return word.replace(/^[({!]+/u, '')
}

/**
 * 重定向与 heredoc 开符：`>` / `2>/dev/null` / `&>log` / `<<'EOF'` / `< input`。
 *
 * 它们不是命令名，跳过它们才能看到后面的真命令（`2>/dev/null bash <<'EOF'`）。
 */
function isRedirectWord(word: string): boolean {
  return /^(?:[0-9]+)?(?:[<>]|&>)/u.test(word)
}

/**
 * 一段命令里处于「命令位」的命令名，没有则返回空串。
 *
 * 走法与 shell 的取词顺序一致：先跳过前缀词（`sudo` / `env` / `xargs` …）与
 * 前缀赋值（`FOO=1`），再跳过选项（带独立取值的选项连取值一起跳，如 `-u root`）、
 * 重定向词与 heredoc 开符，第一个剩下的词才是真正被执行的命令。
 *
 * 只在命令位上判定，是因为 `echo node > x <<'EOF'` 里的 `node` 是数据：把整行所有
 * 词都当命令会把普通文档写入误判成「把正文交给解释器」。反过来，只要命令位被
 * 前缀或选项挡住就 `break`，`sudo -u root bash <<'EOF'` 这类形状就会漏拦。
 */
function commandWordOf(segment: string): string {
  const words = segment.split(/\s+/u)
  for (let index = 0; index < words.length; index += 1) {
    const word = unquote(stripLeadingGroup(words[index] ?? ''))
    if (word === '') continue
    // 前缀词不占命令位：真正的命令还在它们后面（可能还隔着若干选项）。
    if (EXECUTION_PREFIXES.has(commandName(word))) continue
    // 前缀赋值（`FOO=1 cmd`）同样不占命令位。
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) continue
    // 选项：跳过；带独立取值的选项把后面那个词一并跳过（`-u root`）。
    if (word.startsWith('-')) {
      if (!word.includes('=') && OPTIONS_WITH_VALUE.has(word)) index += 1
      continue
    }
    // 重定向与 heredoc 开符不是命令（`cat > x <<'EOF'` / `2>/dev/null bash`）。
    if (isRedirectWord(word)) continue
    return commandName(word)
  }
  return ''
}

/**
 * 一行里处于「命令位」的命令名（每个 `;` `&` `|` 段落的第一个真命令）。
 *
 * 只看命令位而不是整行的所有词：`echo node > x <<'EOF'` 里的 `node` 是数据，
 * 把整行所有词都当命令会让普通文档写入被误判成「把正文交给解释器」。
 * `sudo bash` / `env VAR=1 bash` 这种前缀既不是命令也不是执行者，跳过它们之后
 * 真正的命令仍在命令位上。
 */
function scriptCommandsOf(line: string): string[] {
  const names: string[] = []
  // 每个 `;` `&` `|` 段落各有一个命令位：`cat > a.md <<'EOF' && bash <<'EOF'`
  // 的第二段同样是执行入口，不能因为第一段已经取过命令就漏掉。
  for (const segment of line.split(/[;&|]+/u)) {
    const command = commandWordOf(segment)
    if (command !== '') names.push(command)
  }
  return names
}

/** heredoc 分隔符名：字母/下划线开头，后面是字母数字下划线。 */
const HEREDOC_WORD = String.raw`[A-Za-z_][A-Za-z0-9_]*`

/**
 * heredoc 开头：`<<EOF` / `<<-EOF` / `<<'EOF'` / `<<"EOF"` / `<<\EOF`。
 *
 * 三个引号分组（1–3）表示分隔符被显式加引号，第 4 组是裸分隔符。
 */
const HEREDOC_OPENER = new RegExp(
  String.raw`<<-?\s*(?:'(${HEREDOC_WORD})'|"(${HEREDOC_WORD})"|\\(${HEREDOC_WORD})|(${HEREDOC_WORD}))`,
  'u',
)

/** 读出这一行的 heredoc 分隔符，以及它是否被显式加引号。 */
function heredocOpenerOf(line: string): HeredocOpener | null {
  const match = HEREDOC_OPENER.exec(line)
  if (match === null) return null
  // 未参与匹配的捕获组在运行期是 `undefined`；显式标成可选类型，让判定如实反映它。
  const groups: readonly (string | undefined)[] = match.slice(1)
  const name = groups.find(group => group !== undefined && group !== '') ?? ''
  if (name === '') return null
  // 只有裸分隔符（第 4 组）不加引号：加上引号后 shell 不做参数展开，也不交给解释器。
  const bare = groups[3]
  return { name, quoted: !(bare !== undefined && bare !== ''), line }
}

/**
 * 一段 shell 文本里**真正会被执行**的部分：去掉纯数据行（heredoc 正文）。
 *
 * `cat > notes.md <<'EOF'` 后面跟一句「禁止 git commit」是写文档，不是执行 git：
 * 按原文扫描会误杀普通文档写入，所以 heredoc 正文要跳过。
 *
 * 只有「正文确实只是数据」时才跳过，两个条件必须同时成立：
 *   · 分隔符**显式加引号**（`<<'EOF'` / `<<"EOF"` / `<<\EOF`）——加引号后 shell 不做
 *     参数展开，正文里写什么都不会被执行；
 *   · 打开 heredoc 的那一行**不是** shell/解释器入口（`sh` / `bash` / `zsh` / `dash` /
 *     `ksh` / `fish` / `eval` / `python` / `python3.11` / `node` 等，前缀词、选项、
 *     子壳括号和重定向词都会先被跳过）——那种情况下正文本身就是程序：
 *     `sh <<'EOF'` + `git reset --hard HEAD` 是真的会跑 git 的。
 *
 * 旧实现无条件跳过所有 heredoc 正文，于是 `sh <<'EOF'`、`bash <<EOF`、
 * `cat > x <<EOF` + `$(git push)` 全都从 `destructiveGitDenial` 眼皮底下走过去。
 * heredoc 之外的命令仍然逐字参与扫描，包括 `bash -lc 'git push'`。
 */
export function executableTextOf(command: string): string {
  const kept: string[] = []
  let terminator: string | null = null
  for (const line of command.split(/\r?\n/)) {
    if (terminator !== null) {
      if (line.trim() === terminator) terminator = null
      continue
    }
    kept.push(line)
    const opener = heredocOpenerOf(line)
    if (opener === null) continue
    // 未加引号的正文会被展开（`$(git push)` 照跑）；面向 shell/解释器的正文本身就是
    // 脚本。两种都必须留在扫描文本里，否则这一层拦截被一行 heredoc 绕过。
    if (!opener.quoted) continue
    if (scriptCommandsOf(opener.line).some(name => isStdinCodeCommand(name))) continue
    terminator = opener.name
  }
  return kept.join('\n')
}

/**
 * Denial for a destructive git write command, or `undefined` when the text is safe.
 *
 * Deliberately conservative: a segment is split on every shell separator, so
 * `cd x && git commit` and `bash -lc 'git push'` are both read as a git command.
 * 只读 git（`status`、`diff`、`log --grep commit`）仍然放行；heredoc 的**正文**
 * 在真的只是数据时完全不按命令读。
 */
export function destructiveGitDenial(command: string): string | undefined {
  for (const segment of executableTextOf(command).split(/[\n\r;&|`(){}<>]+/)) {
    const words = segment.split(/\s+/).filter(word => word !== '').map(unquote)
    for (let index = 0; index < words.length; index += 1) {
      if (commandName(words[index] ?? '') !== 'git') continue
      const invocation = gitInvocation(words.slice(index + 1))
      if (invocation === null) continue
      if (DESTRUCTIVE_GIT_SUBCOMMANDS.has(invocation.name)) return SUBAGENT_DENIAL_GIT
      if (invocation.name === 'reset' && invocation.rest.includes('--hard')) return SUBAGENT_DENIAL_GIT
      if (invocation.name === 'checkout' && invocation.rest.includes('--')) {
        // `git checkout -- <这些文件>` is a RESTORE. It is only ever allowed for
        // 却只允许还原构建工具自己的输出，且每个路径都得是其中之一。
        const restored = invocation.rest.slice(invocation.rest.indexOf('--') + 1)
        if (restored.length > 0 && restored.every(isGeneratedArtifactPath)) continue
        return SUBAGENT_DENIAL_GIT
      }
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
  return `guard: 这次 ${tool} 没说要改哪个文件，我判断不了是否越界，所以没放行。`
    + '下一步：换成带 file_path 的 write / edit，把目标文件写清楚再调用一次。'
}

/**
 * 越界拒绝：先点名允许列表，再给出**唯一**的下一步动作。
 *
 * 它刻意**不**让子会话自己去写 `requests/*.json`：那个目录对子会话物理不可写，
 * 旧文案等于把它直接推到墙上。带着具体路径去问主会话，才是唯一走得通的动作。
 */
function scopeDenial(path: string, taskId: string, scope: readonly string[], runLabel: string): string {
  return `guard: ${path} 不在当前任务（${taskId}）的允许改动范围内，这次写入没放行。`
    + `当前允许改：${scope.join('、') || '（本任务没声明任何路径）'}。`
    + `下一步：把 ${path} 这个具体路径告诉主会话，让它写 ${runLabel}/requests/<名字>.json 申请扩大范围，批准后再改。`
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

/**
 * 用最新的台账快照渲染那份 ≤400 B 的边界声明。
 *
 * 只用平实句子、不用内部黑话：子会话在回合开头读一次，点到它真正会犯错的四件
 * 事 —— 能写哪里、不能写哪里、哪些 git 命令不能跑、要更大范围时唯一的走法。
 */
export function renderSubagentBoundary(state: GuardState, info: SupervisedAncestor): string {
  if (state.status === 'completed') {
    return SUBAGENT_CONTEXT_OPEN + '\n所属督导已收口（run ' + info.runId + '），本子会话只受通用规则约束。\n' + SUBAGENT_CONTEXT_CLOSE
  }
  const tasks = runningTasks(state)
  const taskId = tasks.length === 0 ? '（无在途任务）' : tasks.map(item => item.id).join('、')
  const scopes = [...new Set(tasks.flatMap(item => item.scope))]
  const scope = scopes.length === 0 ? '（当前任务没声明可改路径）' : scopes.join('、')
  const enforcement = state.enforcement === 'enforce' ? '（越界即拒）' : ''
  const lines = [
    `子会话 ${taskId} | run ${info.runId} | 主会话 ${info.mainSessionId}`,
    `只能改：${scope}${enforcement}`,
    `不写台账：${info.runLabel}（笔记归主会话）`,
    '禁 git 写：commit/push/tag/reset --hard/checkout --/clean/rebase/merge',
    '扩范围先报主会话具体路径，批准后再改',
    '本地服务共用一个端口，别重复起',
  ]
  // No byte budget: a briefing that loses a rule is a worse guard than a long one.
  return SUBAGENT_CONTEXT_OPEN + '\n' + lines.join('\n') + '\n' + SUBAGENT_CONTEXT_CLOSE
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

/** `installSubagentGuard` 的可选注入点（生产路径一律用默认实现）。 */
export interface SubagentGuardOptions {
  /**
   * 读盘实现，仅供测试注入。
   *
   * 生产里它就是「按运行目录定位再读 `tasks.json`」。竞态本身（旧盘读落回时把
   * 新发布的状态覆盖回去）只发生在**两次读之间**，只有能控制这次读的返回时机，
   * 才能把那条判定钉在测试里；其余行为与默认实现逐字一致。
   */
  readonly readLive?: () => Promise<GuardState | null>
  /**
   * 初始化读盘实现，仅供测试注入。
   *
   * 生产里它就是「按运行目录读一次 `tasks.json`」。初始化同样会和同进程发布竞态：
   * 读盘期间发布的新 scope 一旦被这次旧盘读盖住，子会话会一直停在旧 scope 上。
   * 只有能控制这次读的返回时机，才能把那条判定钉在测试里；其余行为与默认实现
   * 逐字一致。
   */
  readonly readInitial?: () => Promise<GuardState | null>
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
  options?: SubagentGuardOptions,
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
  // 发布序号必须在初始化读盘**之前**采样。读盘是 `await`，期间同进程完全可能再
  // 发布一次新台账：采样点若放在读盘之后，`live` 拿到的是旧盘、`adoptedSeq` 却记成
  // 了新序号，后续 `adoptPublished()` 因 `entry.seq <= adoptedSeq` 永远采纳不到，
  // 子会话就被旧 scope 永久卡住 —— 与 `refreshSoon` 里那条竞态是同一个形状。
  const publishBeforeInit = liveLedgerSeqOf(info.root)
  const initial = options?.readInitial !== undefined
    ? await options.readInitial()
    : await new GuardStore(info.root).readState()
  // 读盘期间同进程发布过新状态（序号前进了）：这次盘读可能已经落伍，直接采纳
  // 已发布态。台账若有发布却读不到盘（`initial === null`），也以发布态为准。
  const publishedDuringInit = liveLedgerEntryOf(info.root)
  const seeded = publishedDuringInit !== undefined && publishedDuringInit.seq > publishBeforeInit
    ? publishedDuringInit.state
    : initial
  if (seeded === null) return noopHandle()
  let live = seeded
  // 采纳点取「落定之后」的真实序号：没竞态时它就是读盘前的序号（盘已包含它），
  // 有竞态时它就是刚采纳的那一次发布。
  let adoptedSeq = liveLedgerSeqOf(info.root)
  let detached = false

  const readLive = options?.readLive ?? (async (): Promise<GuardState | null> => {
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
  })
  const refresh = async (): Promise<void> => {
    const next = await readLive()
    if (next !== null) live = next
  }

  /**
   * 同步地采纳本进程最后一次写出去的状态。
   *
   * 更新的状态（或同一条新发布）胜出，而 `updatedAt` 是台账自己的时钟，所以一
   * 毫秒前刚批下的 scope 在下一个工具调用就可见。正是这一点消掉了「批了却还被
   * 拒」的那一秒：旧实现只能靠后台快照作答（而且至多每秒刷新一次）。
   */
  const adoptPublished = (): void => {
    const entry = liveLedgerEntryOf(info.root)
    if (entry === undefined || entry.seq <= adoptedSeq) return
    adoptedSeq = entry.seq
    live = entry.state
  }

  // 同步护栏没法 `await` 台账，所以**别的进程**做的改动仍然要靠后台读盘。
  // 只做单飞（不设时限）：设了时限正是「新批下来的批准被忽略」的原因。
  let refreshing = false
  const refreshSoon = (): void => {
    if (refreshing) return
    refreshing = true
    // 在读盘**之前**记下发布序号：读盘在途时落地的写入比这次读能看到的新，
    // 读完之后它必须仍然可被采纳。
    const before = liveLedgerSeqOf(info.root)
    void readLive().then(
      (next) => {
        // 读盘期间同进程已经发布过新的状态，这次盘读就可能是**落伍的快照**
        // （`updatedAt` 只到毫秒，同毫秒的新发布与旧盘读分不出先后）。
        // 采信它会把 `live` 覆盖回旧 scope，而 `adoptedSeq` 已经是新序号，
        // 后续 `adoptPublished()` 全部跳过 —— 子会话就永远卡在旧 scope 上。
        if (liveLedgerSeqOf(info.root) !== before) return
        // 序号没变有两种情况，判定标准不同：
        //   · 本进程从未发布过（0）：盘就是唯一真相，同毫秒的 `updatedAt` 也不能
        //     当作「没变化」而丢掉一次真实的跨进程更新；
        //   · 本进程发布过：`live` 已经是本进程的最新结论，只有**严格更新**的盘才算
        //     跨进程新事实，相等值既不新也不可信。
        const crossProcessOnly = before === 0
        if (next !== null) {
          const newer = crossProcessOnly ? next.updatedAt >= live.updatedAt : next.updatedAt > live.updatedAt
          if (newer) live = next
        }
        if (before > adoptedSeq) adoptedSeq = before
      },
      () => undefined,
    ).finally(() => { refreshing = false })
  }

  const contextText = (): string => {
    if (detached) return ''
    adoptPublished()
    return renderSubagentBoundary(live, info)
  }
  const roots: GuardRoots = { cwd: info.cwd, root: info.root }

  const checkTool = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== sessionId) return undefined
    // 先看同进程的批准：这里必须是台账**此刻**的状态。
    adoptPublished()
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
        return `guard: 只能写工作区内、并且在当前任务的允许改动范围内（${taskIds}），这次没放行。`
          + `当前允许改：${scopes.join('、') || '（本任务没声明任何路径）'}。`
          + '下一步：把要写的路径交给主会话确认，或改到上面允许的路径里再来一次。'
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

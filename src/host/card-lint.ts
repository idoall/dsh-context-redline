/**
 * 交接卡计划判定的**环境事实**那一半（读盘，但不执行任何命令）。
 *
 * 与 `shared/redline-card-plan.ts` 的分工：
 *   · 纯模块回答「这条规则成不成立」；
 *   · 本模块回答「磁盘上到底有没有」，并把事实喂给纯模块。
 *
 * 为什么要独立成一层：判定需要三处复用 —— 出卡前自检 CLI、卡片预检、发车预检。
 * 过去 CLI 自己写了一份 `probeTargetProblem`，预检写了另一份 `pnpmScriptOf`，
 * 于是 `pnpm --filter <pkg> <script>` 在 CLI 里被当成「脚本名 pkg 不存在」，在
 * 预检里被当成「不认识 pnpm 子命令」直接跳过 —— 同一张卡两种结论。现在两条
 * 路径都只调这里。
 *
 * 全部只读：`stat` / `lstat` / `readFile`，不写、不跑探针。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, opendir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  carryInOwnerOf,
  nodeProbeScriptOf,
  plannedOwnerOf,
  pnpmProbeTargetOf,
  probeArgvOf,
  type CardPlanProbeView,
  type CardPlanTaskView,
} from '../shared/redline-card-plan'
import { normalizeScopePath } from '../shared/redline-scope'
import { isSafeBaseBranchRef } from './dsh-worktree'

/**
 * 探测不到任何证据时的**兜底**：按平台默认语义回答（F26）。
 *
 * 这是兜底，不是事实来源。真正的事实由 {@link caseInsensitiveFileSystemAt} 在
 * **运行目录**上只读探出来；只有当运行目录里连一个含 ASCII 字母的条目都找不到、
 * 它自己的名字里也没有字母时，才退回这里。平台与挂载语义并不等价：macOS 上可以挂
 * 大小写敏感的 APFS 卷，Linux 上可以挂大小写不敏感的 exFAT/NTFS/网络盘。按平台猜，
 * 前一种会多拦一张本来能跑的卡，后一种会漏判并**静默覆盖**一个文件。
 */
export function platformCaseInsensitiveDefault(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32'
}

/** 一次探测的可注入依赖（只用于测试注入，默认取 `node:fs/promises`）。 */
export interface CaseProbeDeps {
  /** 打开目录流：流式取条目，绝不把整个目录一次读进来（运行目录可能很大）。 */
  readonly opendir: (dir: string) => Promise<CaseProbeDir>
  /** 读 `dev` + `ino`：同一 inode 就是同一个文件，与名字怎么拼写无关。 */
  readonly lstat: (path: string) => Promise<CaseProbeStat>
  /**
   * 解析真实路径：只在最后做**正向加固**（两条逐字相同 → 同一个文件）。
   * 它不参与「解不解析得动 ⇒ 敏不敏感」的推断：`realpath` 跟随软链，断软链会让它
   * 报 `ENOENT`；而「两条不相等」也只是某个实现的回显差异，证明不了敏感。
   */
  readonly realpath: (path: string) => Promise<string>
}

/**
 * 目录流的形状（`node:fs` 的 `Dir` 满足它）。
 *
 * 为什么用 `read()` 而不是 `for await`：`for await` 提前 `return` 时 Node 会把
 * 还在排队的读请求 reject 成 `ERR_DIR_CLOSED`，而那个 rejection 没有人接手 ——
 * 一次本来正确的探测会因此冒一条 unhandled rejection。手动 `read()` 到 `null`
 * 再 `close()`，出口只有一个，也不吵。
 */
export interface CaseProbeDir {
  readonly read: () => Promise<{ readonly name: string } | null>
  /**
   * `node:fs/promises` 的 `Dir.close()` 是**异步**的（返回 `Promise`），所以这里必须
   * 允许返回 Promise：写成 `() => void` 会诱使调用方不 `await`，而二次关闭在 Node 里
   * 是**异步 reject** `ERR_DIR_CLOSED` —— 不 await 就逃出 `try/catch`，变成一条
   * unhandled rejection，还会在句柄真正释放前就返回。
   */
  readonly close: () => void | Promise<void>
}

/**
 * 判定同一个文件要三个字段：`dev` 区分卷，`ino` 区分卷内的文件，`isSymbolicLink`
 * 用来把**符号链接**排除在证据之外。
 *
 * 为什么必须能看出软链：`lstat` 不跟随链接，`realpath` 会跟随。断软链在大小写不敏感
 * 的卷上两种拼写都 `lstat` 得到同一条，但 `realpath` 会因为目标不存在而抛 `ENOENT`；
 * 反过来，大小写敏感卷上的 `aLPHA -> Alpha` 又会让两条 `realpath` 相等。两种情形都会
 * 伪造出「同一个文件」或「名字不存在」的假证据，所以只要任一侧是软链就跳过这个候选。
 */
export interface CaseProbeStat {
  readonly dev: number
  readonly ino: number
  /** `lstat` 不跟随链接：为真说明这一条**自身**是符号链接。 */
  readonly isSymbolicLink: () => boolean
}

/** 结论从哪来：真探出来了，还是只能退回平台默认。调用方与用例都要能看见它。 */
export type CaseInsensitiveSource = 'probed' | 'platform-default'

export interface CaseInsensitiveAt {
  readonly caseInsensitive: boolean
  readonly source: CaseInsensitiveSource
}

const REAL_CASE_PROBE_DEPS: CaseProbeDeps = { opendir, lstat, realpath }

/** 只认 ASCII 字母：别的一概跳过（见 {@link probeDirectoryEntries} 的注释）。 */
const ASCII_LETTER = /[A-Za-z]/

/**
 * 翻转一个名字的大小写（只翻 ASCII 字母，其余字符原样保留）。
 *
 * 为什么逐字符判 `charCode` 而不是 `toUpperCase`/`toLowerCase` 拼整串：`ß` 的
 * `toUpperCase()` 是 `SS` 两个字符，拼出来的名字不再是「只差大小写的那一个」，
 * 拿它去探测得到的是关于另一个名字的答案。这里的翻转必须保持长度与其余字符不变。
 */
function flipCase(name: string): string {
  let flipped = ''
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0
    if (code >= 97 && code <= 122) flipped += String.fromCharCode(code - 32)
    else if (code >= 65 && code <= 90) flipped += String.fromCharCode(code + 32)
    else flipped += character
  }
  return flipped
}

type ProbeCall<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly code: string }

/** 一次只读系统调用，失败不抛：调用方按 `code` 分诊（不存在 ≠ 读不了）。 */
async function probeCall<T>(call: () => Promise<T>): Promise<ProbeCall<T>> {
  try {
    return { kind: 'ok', value: await call() }
  } catch (error) {
    return { kind: 'failed', code: (error as NodeJS.ErrnoException).code ?? '' }
  }
}

/**
 * 在 `dir` 里拿 `name` 与它的翻转拼写比一次，判断是不是**同一个文件**。
 *
 * 证据按顺序取，第一条给出结论的说了算；`null` = 这个候选判不出来（换下一个候选，
 * 全部候选都不行才退回平台默认）。
 *
 * 为什么顺序是「先确认原条目在，再问翻转拼写」而不是先 `realpath` 翻转拼写：
 * `realpath` 会**跟随符号链接**。大小写不敏感卷上的一条断软链，两种拼写都
 * `lstat` 得到同一条，但 `realpath` 会因为目标不存在而抛 `ENOENT`；把它读成
 * 「这个名字只在一种拼写下存在」就等于宣布「卷是大小写敏感的」—— 一条伪造的探测
 * 结论，`scripts/A.mjs` / `scripts/a.mjs` 这类落点因此被放行并静默覆盖。运行目录
 * 不存在时也是同一种伪造（两条都读不到 ≠ 敏感）。
 *
 *   1. **原条目自己必须存在**（`lstat`，不跟随链接）。任何失败 → 这个候选不下结论。
 *   2. **翻转拼写 `lstat` 报 `ENOENT`** → 大小写敏感。这是唯一一条硬证据：原条目
 *      已确认在，翻转拼写确实不在，只有「卷区分大小写」能解释。
 *      其他错误（`EACCES` 之类）不是结论，跳过这个候选。
 *   3. **任一侧是符号链接** → 跳过这个候选。软链会让两种拼写都指向同一个目标
 *      （`aLPHA -> Alpha` 让两条 `realpath` 相等，其实是两条不同条目），也会让
 *      `realpath` 因为目标缺失而失败（断软链）。两种都会伪造证据。
 *   4. **`dev` 相同且 `ino` 非 0 且相等** → 同一个文件；`dev`/`ino` 不等 → 两条
 *      不同的条目 → 敏感。`ino === 0` 一律不当证据：有些网络/容器文件系统对每条
 *      路径都报 `ino: 0`，那个「相等」是假的，拿它判「不敏感」会在真正大小写敏感的
 *      卷上漏判。
 *   5. `ino` 不可用时退回**目录里的名字清单**：同一目录里按小写比对只匹配到一条
 *      条目 → 两种拼写指向同一条 → 不敏感；匹配到两条 → 真的两个文件 → 敏感。
 *      这一条只用本来就要打开的目录流，既不依赖 inode，也不写任何东西。
 *   6. 仍然判不出来时，`realpath` 只做**可选加固**：两条逐字相同 → 不敏感。
 *      「两条不相同」**永远不是**结论 —— 同一个 API 家族里 `realpathSync` 在本机
 *      实测会原样回显输入拼写（`alpha.txt` → `…/alpha.txt`，而文件叫 `Alpha.txt`），
 *      不同内核/版本的实现也各不相同。把「不相同」当敏感，会在某些实现上把每一张卡
 *      都放行（静默覆盖）；反过来说，它也无法证明两个名字是两个文件。
 */
async function sameFileVerdict(
  dir: string,
  name: string,
  flippedName: string,
  deps: CaseProbeDeps,
): Promise<boolean | null> {
  const originalPath = join(dir, name)
  const flippedPath = join(dir, flippedName)
  // 1) 先确认原条目自己存在：不存在就谈不上「大小写语义」，这个候选不下结论。
  const originalStat = await probeCall(async () => await deps.lstat(originalPath))
  if (originalStat.kind === 'failed') return null
  // 2) 原条目在，翻转拼写不在 → 敏感（硬证据）。
  const flippedStat = await probeCall(async () => await deps.lstat(flippedPath))
  if (flippedStat.kind === 'failed') return flippedStat.code === 'ENOENT' ? false : null
  // 3) 任一侧是软链 → 跳过：软链的「同一个文件」和「解析失败」都是假证据。
  if (originalStat.value.isSymbolicLink() || flippedStat.value.isSymbolicLink()) return null
  // 4) inode 可说人话的时候只信 inode。
  const left = originalStat.value
  const right = flippedStat.value
  if (left.ino !== 0 && right.ino !== 0) return left.dev === right.dev && left.ino === right.ino
  // 5) inode 不可用：数一数目录里跟它只差大小写的条目有几条。
  const listed = await listedTwinsVerdict(dir, name, deps)
  if (listed !== null) return listed
  // 6) 可选加固：只认「两条 realpath 相等」这一侧。
  const originalReal = await probeCall(async () => await deps.realpath(originalPath))
  const flippedReal = await probeCall(async () => await deps.realpath(flippedPath))
  if (
    originalReal.kind === 'ok'
    && flippedReal.kind === 'ok'
    && originalReal.value === flippedReal.value
  ) {
    return true
  }
  return null
}

/**
 * 关掉目录流；已经关过就当没事。
 *
 * 为什么必须 `await`（而不是同步 `try/catch` 调一下就走）：`node:fs/promises` 的
 * `Dir.close()` 返回 `Promise`，二次关闭是**异步** reject `ERR_DIR_CLOSED`。不 await
 * 时那个 rejection 不会进 `try/catch`，只会变成一条 unhandled rejection，函数还可能
 * 在句柄真正释放前就返回。
 *
 * 为什么要吞掉关闭错误：句柄必须关（找到结论就早退时尤其如此），但「关两次」不是
 * 问题 —— 某些实现读到末尾会自己关，`close()` 再关一次只会抛 `ERR_DIR_CLOSED`。
 * 泄漏句柄才是问题，所以出口只有这一个。
 */
async function closeQuietly(handle: CaseProbeDir): Promise<void> {
  try {
    await handle.close()
  } catch {
    // 已经关过：迭代到底时由 Node 关闭，不是错误。
  }
}

/**
 * 目录里与 `name` 只差大小写的条目有几条：一条 → 同一个文件，两条 → 真的两个文件。
 *
 * 为什么需要它：`ino` 为 0 的文件系统上没有任何 inode 证据可用，而「翻转拼写也
 * 解析得动」既可能是同一个文件，也可能是两条并存的条目（大小写敏感、两种拼写恰好
 * 都存在）。名字清单是这时唯一还能拿到的事实，而且它同样只读。
 */
async function listedTwinsVerdict(dir: string, name: string, deps: CaseProbeDeps): Promise<boolean | null> {
  const opened = await probeCall(async () => await deps.opendir(dir))
  if (opened.kind === 'failed') return null
  const handle = opened.value
  const key = name.toLowerCase()
  let twins = 0
  try {
    for (;;) {
      // 读目录是「读不动就降级」，不是「读不动就抛」：网络盘断连、并发删目录都会让
      // `read()` 在迭代**中途**抛 `EIO`/`ENOENT`。裸调会让整条探测 reject，把
      // `guard.preflight` / `landCarryIn` / `prepareGuardRun` 一起打断 —— 那是环境
      // 事故，不是「这张卡不能发车」。这里返回 `null`，交给上层换成下一个候选。
      const read = await probeCall(async () => await handle.read())
      if (read.kind === 'failed') return null
      if (read.value === null) break
      if (read.value.name.toLowerCase() !== key) continue
      twins += 1
      // 早退：两条就够了，不必把整个目录读完。
      if (twins > 1) return false
    }
  } finally {
    await closeQuietly(handle)
  }
  return twins === 1 ? true : null
}

/**
 * 在 `dir` 里用条目名 `name` 做一次探测；判不出来返回 `null`（交给下一个候选）。
 *
 * 为什么要跳过不含 ASCII 字母的名字（中文名、纯数字名、纯符号名）：翻转它得到的
 * 还是它自己 —— 拿它去问「磁盘上还有没有别的写法」等于问「这个文件是不是它自己」，
 * 答案永远是「是」，于是每一台机器都会被判成「忽略大小写」。这一条是**唯一**的
 * 入口过滤：调用方（目录条目 / 运行目录自己的名字）都不必再判一遍。
 */
async function probeNameAt(dir: string, name: string, deps: CaseProbeDeps): Promise<boolean | null> {
  if (!ASCII_LETTER.test(name)) return null
  return await sameFileVerdict(dir, name, flipCase(name), deps)
}

/** 在目录流里找第一个**含 ASCII 字母**的条目名来探测；判不出来就换下一个。 */
async function probeDirectoryEntries(dir: string, deps: CaseProbeDeps): Promise<boolean | null> {
  const opened = await probeCall(async () => await deps.opendir(dir))
  if (opened.kind === 'failed') return null
  const handle = opened.value
  try {
    for (;;) {
      // 同上：迭代中途的读失败只说明「这一趟问不出来」，返回 `null` 让上层退到
      // 下一个候选（或平台默认），绝不能把异常抛给调用方。
      const read = await probeCall(async () => await handle.read())
      if (read.kind === 'failed') return null
      if (read.value === null) break
      // 不含 ASCII 字母的名字由 `probeNameAt` 挡掉（那里是唯一的入口过滤）。
      const verdict = await probeNameAt(dir, read.value.name, deps)
      if (verdict !== null) return verdict
    }
    return null
  } finally {
    await closeQuietly(handle)
  }
}

/**
 * 运行目录 `root` 上的文件名比较是否忽略大小写 —— 引入落点冲突判定的**唯一**取值来源
 * （F20/F22/F25/F26）。
 *
 * 为什么必须只有一个辅助函数而不是在每个调用点各写一遍：`landCarryIn`、
 * `prepareGuardRun`、发车预检与自检 CLI 都调同一个纯函数判定落点冲突，四处对
 * 「`scripts/A.mjs` 与 `scripts/a.mjs` 是不是同一个文件」必须给出同一个答案。写四遍
 * 就是四份事实，迟早漂移成一个拒绝、一个放行。
 *
 * 为什么以**磁盘事实**为准而不是按平台猜：大小写语义属于卷，不属于操作系统。macOS
 * 上有人挂大小写敏感的 APFS 卷，Linux 上有人挂大小写不敏感的 exFAT/NTFS/网络盘。
 * 按平台猜，前者会多拦一张本来能跑的卡（假阳性），后者会漏判并在落地时静默覆盖一个
 * 文件。探测不到时才退回 {@link platformCaseInsensitiveDefault}，并把来源如实标成
 * `platform-default` —— 调用方与用例因此能看出「这是猜的」，不是悄悄编一个值。
 *
 * 为什么**只探运行目录**：同一个挂载点内的子目录共享大小写语义，探运行目录就够了。
 * 已知边界：运行目录之下再挂一个语义不同的**嵌套挂载点**时，这个结论对它不成立
 * （`docs/26` §十三 记录在案）。
 *
 * 全程只读：`opendir` / `lstat` / `realpath` 三个读操作，不建文件、不写、不删。
 */
export async function caseInsensitiveFileSystemAt(
  root: string,
  deps: Partial<CaseProbeDeps> = {},
): Promise<CaseInsensitiveAt> {
  const probe: CaseProbeDeps = { ...REAL_CASE_PROBE_DEPS, ...deps }
  const absolute = resolve(root)
  // 首选：运行目录自己的条目（名字取自磁盘，翻转后必然是另一个拼写）。
  const underRoot = await probeDirectoryEntries(absolute, probe)
  if (underRoot !== null) return { caseInsensitive: underRoot, source: 'probed' }
  // 运行目录是空的（或一个可用条目都没找到）时，退一步探它**自己的目录名**：
  // 父目录里必然有它这一条，翻转拼写照样能问出同一件事。
  const ownName = basename(absolute)
  if (ASCII_LETTER.test(ownName)) {
    const byOwnName = await probeNameAt(dirname(absolute), ownName, probe)
    if (byOwnName !== null) return { caseInsensitive: byOwnName, source: 'probed' }
  }
  return { caseInsensitive: platformCaseInsensitiveDefault(), source: 'platform-default' }
}

/** 一条判定结果：`red` 拦住发车，`yellow` 是“无法确认”。 */
export interface CardLintProblem {
  readonly code: string
  readonly level: 'red' | 'yellow'
  readonly message: string
}

/** 一个探针的目标判定：问题 + 「通过但要说明」的一句（发车后引入 / 新建）。 */
export interface ProbeTargetLint {
  readonly problems: readonly CardLintProblem[]
  readonly note?: string
}

/** 一个包清单里的脚本名，或读取失败的原因。 */
type PackageScripts =
  | { readonly kind: 'ok'; readonly names: readonly string[] }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }

async function packageScriptsAt(dir: string): Promise<PackageScripts> {
  let text: string
  try {
    text = await readFile(join(dir, 'package.json'), 'utf8')
  } catch {
    return { kind: 'missing' }
  }
  try {
    const bag = JSON.parse(text) as { scripts?: unknown }
    const scripts = bag.scripts
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) {
      return { kind: 'ok', names: [] }
    }
    return { kind: 'ok', names: Object.keys(scripts) }
  } catch {
    return { kind: 'invalid' }
  }
}

/**
 * `--filter` 指向的子包目录，或 `null`（认不出来）。
 *
 * 两种拼法都收：
 *   · 路径（`apps/web`、`./apps/web`）—— 直接拼到 root；
 *   · 包名（`@scope/pkg`、`web`）—— pnpm 会把工作区包软链到 `node_modules/<name>`，
 *     读那里就是读那个包自己的清单。
 * 都认不出时返回 `null`：**不猜**。猜错会把正确的卡判红，这正是本任务要修的病。
 *
 * `@scope/pkg` 必须**先**按包名判：它含 `/`，如果先走「含 `/` 就是路径」那条，
 * 就会去读 `<root>/@scope/pkg`（不存在），于是子包脚本校验被静默跳过 —— 正确的卡
 * 与错误的卡都拿不到结论。
 */
function filteredPackageDir(root: string, filter: string): string | null {
  const cleaned = filter.trim().replace(/^!/, '')
  if (cleaned === '') return null
  if (cleaned.startsWith('@')) return join(root, 'node_modules', cleaned)
  if (cleaned.includes('/') || cleaned.startsWith('.')) return resolve(root, cleaned)
  // 其余（`web`）先按工作区包名找 `node_modules/<name>`：那里没有清单时由调用方
  // 当成「认不出来」，**不**退回根清单 —— 退回根会把根目录的 scripts 当成子包的
  // 结论，一条正确的 `pnpm --filter web run verify:web` 会被判红。
  return join(root, 'node_modules', cleaned)
}

/** 一个工作区相对路径在 `root` 下的绝对位置；越界（`..`、绝对路径）返回 `null`。 */
function workspacePath(root: string, target: string): string | null {
  if (isAbsolute(target)) return null
  const absolute = resolve(root, target)
  const rel = relative(root, absolute).replace(/\\/g, '/')
  if (rel === '' || rel === '..' || rel.startsWith('../')) return null
  return absolute
}

/**
 * 一个探针要解析的脚本/工具**是否真的存在**（R1/B2 的核心）。
 *
 * 判定顺序就是「发车后运行目录基线」的顺序：
 *   1. 目标基线：文件此刻在发起目录里存在；
 *   2. 显式引入：`carryIn` 声明了这个路径 → 发车后由对应任务引入；
 *   3. 前置/本任务写域：写在写域里但此刻还没有 → 发车后由对应任务新建；
 *   4. 都不成立 → 红灯。
 */
export async function probeTargetLintOf(input: {
  readonly root: string
  readonly tasks: readonly CardPlanTaskView[]
  readonly probe: CardPlanProbeView
}): Promise<ProbeTargetLint> {
  const argv = probeArgvOf(input.probe.command)
  const head = argv[0] ?? ''
  if (head === 'node' || head === 'nodejs') {
    const script = nodeProbeScriptOf(argv.slice(1))
    if (script === null) return { problems: [] }
    // 绝对路径也要先折算成工作区相对路径再比对写域：探针写绝对路径是常见写法，
    // 一条写域本该覆盖它的计划不能因此被判红（T5 A3b/A3c 的 abs-in-cwd 用例）。
    const absolute = isAbsolute(script) ? script : workspacePath(input.root, script)
    if (absolute !== null) {
      const found = await stat(absolute).catch(() => null)
      if (found !== null && found.isFile()) return { problems: [] }
    }
    const relativePath = absolute === null ? null : relative(input.root, absolute).replace(/\\/g, '/')
    const insideRoot = relativePath !== null
      && relativePath !== '..' && !relativePath.startsWith('../') && !isAbsolute(relativePath)
    const lookup = insideRoot ? relativePath : script
    const carried = carryInOwnerOf(input.tasks, lookup)
    if (carried !== null) {
      return {
        problems: [],
        note: `探针 ${input.probe.taskId} → ${lookup}（发车后由 ${carried.taskId} 引入）`,
      }
    }
    const planned = plannedOwnerOf(input.tasks, lookup, input.probe.taskId)
    if (planned !== null) {
      return { problems: [], note: `探针 ${input.probe.taskId} → ${lookup}（由 ${planned} 新建）` }
    }
    return {
      problems: [{
        code: 'probe.script.missing',
        level: 'red',
        message: `探针 ${input.probe.taskId} 指向的脚本「${script}」不存在，也没有任何任务声明引入或新建它`,
      }],
    }
  }
  if (head !== 'pnpm' && head !== 'pnpx') return { problems: [] }
  // `pnpx <tool>` 只运行可执行文件：`pnpx tsc --noEmit` 里的 `tsc` 不是脚本名。
  const target = pnpmProbeTargetOf(argv.slice(1), { executableOnly: head === 'pnpx' })
  if (target === null) return { problems: [] }
  if (target.kind === 'tool') {
    // `pnpm exec <tool>` 解析的是依赖装好之后才会出现的 `node_modules/.bin/*`。
    // 插件自己会在工作树里装依赖（`worktree-warmup`），所以“此刻还没有”不是计划
    // 错误：把它判红会把每一张 `pnpm exec tsc --noEmit` 的正确卡都拦在门口——
    // 这正是本任务要消灭的误报类型。只记一句说明，绝不判红（发车预检的历史契约
    // 也一直是这样：`pnpm exec` 不核对工具是否存在）。
    return {
      problems: [],
      note: `探针 ${input.probe.taskId} 的 ${head === 'pnpx' ? 'pnpx' : 'pnpm exec'} 目标「${target.name}」在依赖装好后解析`,
    }
  }
  const filter = target.filter
  const dir = filter === undefined ? input.root : filteredPackageDir(input.root, filter)
  if (dir === null) return { problems: [] }
  const manifest = await packageScriptsAt(dir)
  if (manifest.kind === 'missing') {
    // 根目录没有清单时，无法核对脚本名：这是环境事实，不该判计划错。
    return filter === undefined && target.name !== ''
      ? {
        problems: [{
          code: 'probe.manifest.missing',
          level: 'yellow',
          message: `探针 ${input.probe.taskId} 要跑 pnpm 脚本「${target.name}」，但运行目录没有 package.json，无法核对脚本名`,
        }],
      }
      : { problems: [] }
  }
  if (manifest.kind === 'invalid') {
    return {
      problems: [{
        code: 'probe.manifest.invalid',
        level: 'yellow',
        message: `探针 ${input.probe.taskId} 要跑 pnpm 脚本「${target.name}」，但${filter === undefined ? '运行目录' : `子包 ${filter}`}的 package.json 不是合法 JSON`,
      }],
    }
  }
  if (manifest.names.includes(target.name)) return { problems: [] }
  return {
    problems: [{
      code: 'probe.script.missing',
      level: 'red',
      message: `探针 ${input.probe.taskId} 要跑的 pnpm 脚本「${target.name}」不在`
        + `${filter === undefined ? ' package.json ' : `子包 ${filter} 的 package.json `}的 scripts 里`
        + (manifest.names.length === 0 ? '' : `（现有：${manifest.names.slice(0, 8).join('、')}）`),
    }],
  }
}

/** 全部探针的脚本/工具存在性判定。 */
export async function probeLintOf(input: {
  readonly root: string
  readonly tasks: readonly CardPlanTaskView[]
  readonly probes: readonly CardPlanProbeView[]
}): Promise<{ readonly problems: CardLintProblem[]; readonly notes: readonly string[] }> {
  const problems: CardLintProblem[] = []
  const notes: string[] = []
  for (const probe of input.probes) {
    const result = await probeTargetLintOf({ root: input.root, tasks: input.tasks, probe })
    problems.push(...result.problems)
    if (result.note !== undefined) notes.push(result.note)
  }
  return { problems, notes }
}

/**
 * `carryIn` 的来源能不能真的读出来（B3）—— **唯一一份**实现。
 *
 * 为什么只能有一份：来源可读性同时被三处判定（自检 CLI、卡片预检、发车预检）和
 * 一处使用（落地 `carry-in.ts`）。过去有两份：CLI 侧只看 `lstat`，落地只看
 * `lstat` + `access(R_OK)`，于是 `chmod 000` 的来源在预检里绿灯、在真正复制时炸。
 * 现在四处都调这里。
 *
 * 三条硬规则，都是“宁可不出卡”的理由：
 *   · 来源必须是常规文件 —— 目录或设备文件复制过来只会是一个错误；
 *   · 来源不能是符号链接 —— 链接在发车后才解析，可能指到一个跟声明时完全不同的
 *     文件（符号链接逃逸）；复制链接的**内容**才是可复核的事实；
 *   · 来源必须真的可读（`access(R_OK)`）：`lstat` 成功只证明它存在，不证明读得出来。
 * 落点的路径形状由纯模块判（`carryInShapeProblemsOf`），这里不重复。
 */
export async function carryInSourceProblemOf(from: string): Promise<CardLintProblem | null> {
  if (!isAbsolute(from)) {
    return { code: 'carryIn.from.relative', level: 'red', message: `来源「${from}」不是绝对路径` }
  }
  const info = await lstat(from).catch(() => null)
  if (info === null) {
    return { code: 'carryIn.from.missing', level: 'red', message: `来源「${from}」不存在或不可读` }
  }
  if (info.isSymbolicLink()) {
    return {
      code: 'carryIn.from.symlink',
      level: 'red',
      message: `来源「${from}」是符号链接：链接可能在发车后指向别的文件，请写它真正指向的那个文件的绝对路径`,
    }
  }
  if (!info.isFile()) {
    return { code: 'carryIn.from.notFile', level: 'red', message: `来源「${from}」不是常规文件（目录不能作为引入来源）` }
  }
  try {
    await access(from, constants.R_OK)
  } catch {
    return { code: 'carryIn.from.unreadable', level: 'red', message: `来源「${from}」读不出来（权限不足）` }
  }
  return null
}

/**
 * 全部引入来源的可读性判定（每个任务点名自己的那条声明）。
 *
 * 空来源与非绝对来源由形状校验（`carryInShapeProblemsOf`）负责，这里跳过：同一个
 * 错误在一张卡上只报一次，才能让人知道该改哪一处。
 */
export async function carryInSourceProblemsOf(
  tasks: readonly CardPlanTaskView[],
): Promise<CardLintProblem[]> {
  const problems: CardLintProblem[] = []
  for (const task of tasks) {
    for (const entry of task.carryIn ?? []) {
      const from = entry.from.trim()
      if (from === '' || !isAbsolute(from)) continue
      const problem = await carryInSourceProblemOf(from)
      if (problem === null) continue
      problems.push({ ...problem, message: `任务 ${task.id} 的引入${problem.message}` })
    }
  }
  return problems
}

// ── 引入落点 vs 基线（F29 / F32） ──────────────────────────────────────────
//
// 运行目录是源仓基线的检出，所以「这条引入落地时会不会撞上一个已有文件」在
// 发车前就是一条**确定的 git 事实**：基线里该路径存在且 blob 与来源不同 ⟹
// 落地必然被拒（`carry-in.ts` 的「引入只做新增」）。
//
// 过去只判了来源可读与落点形状，这条事实要等检出建好、落地那一刻才炸：代价是
// 一个 run 目录、一个 752 MB 的检出和一次白跑的预检（2026-12-09 实际发生）。
//
// 为什么用基线引用（`<ref>:<路径>`）而不是读源仓的工作区：检出的是提交，源仓里
// 未提交的改动**不会**进去。读工作区会把「本地改了但没提交」当成基线内容，既可能
// 漏判也可能误拦。
//
// 为什么基线引用必须由调用方给（F32）：`worktreeFrom` 选的是别的分支时，检出的是
// **那个分支**，拿 `HEAD` 去问就是问错了对象 —— 预检看 HEAD、建树看分支，于是
// 「预检绿、发车红」的老毛病换个理由重演。
//
// 为什么还要按大小写再找一遍（F32）：`git rev-parse <ref>:<路径>` 严格区分大小写，
// 而运行目录所在的卷可能不区分。基线里是 `scripts/verify-web.mjs`、卡里写成
// `scripts/Verify-Web.mjs` 时，精确查找会静默落空（退出码 1、stderr 为空），
// 被读成「基线里没有」；真正落地时 `destinationOf` 按卷语义把它认成同一个文件并
// 拒绝。所以精确落空后要按卷语义再找一次，命中的真实拼写就是基线里的那一个。

const CARRY_IN_GIT_TIMEOUT_MS = 15_000

interface GitProbeResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * 一次只读 git 调用。`execFile` 按 argv 传参，不经过 shell。
 *
 * 环境变量是仓库里统一的那三个：不许交互、不许弹密码、输出按 C 语言环境。
 */
function gitProbeOf(cwd: string, args: readonly string[]): Promise<GitProbeResult> {
  return new Promise((resolvePromise) => {
    execFile('git', [...args], {
      cwd,
      timeout: CARRY_IN_GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', LC_ALL: 'C' },
    }, (error, stdout, stderr) => {
      const code = error === null
        ? 0
        : typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : 1
      resolvePromise({ code, stdout, stderr })
    })
  })
}

/** 一条引入落点在基线里的三种确定结论，外加一种「问不出来」。 */
export type CarryInLanding =
  | { readonly kind: 'absent' }
  /** 基线里有一模一样的字节；`baselinePath` 只在拼写与落点不同时出现。 */
  | { readonly kind: 'same'; readonly baselinePath?: string }
  | { readonly kind: 'conflict'; readonly base: string; readonly source: string; readonly baselinePath?: string }
  | { readonly kind: 'unknown'; readonly detail: string }

/**
 * 没有 git 可问时的兜底：磁盘就是基线。
 *
 * 目标目录不是 git 仓时不存在「检出变换」，运行目录就是原目录，所以「落点会不会
 * 撞上已有文件」仍然可判 —— 只是证据从 blob 换成了字节。
 */
async function carryInLandingOnDiskOf(baseCwd: string, normalized: string, from: string): Promise<CarryInLanding> {
  const absolute = join(baseCwd, normalized)
  const info = await lstat(absolute).catch(() => null)
  if (info === null) return { kind: 'absent' }
  if (!info.isFile()) {
    return { kind: 'unknown', detail: `落点在磁盘上已存在且不是常规文件（${info.isDirectory() ? '目录' : '符号链接或特殊文件'}）` }
  }
  const [existing, incoming] = await Promise.all([
    readFile(absolute).catch(() => null),
    readFile(from).catch(() => null),
  ])
  if (existing === null || incoming === null) {
    return { kind: 'unknown', detail: '落点或来源读不出来，无法比对内容' }
  }
  return existing.equals(incoming)
    ? { kind: 'same' }
    : { kind: 'conflict', base: createHash('sha256').update(existing).digest('hex'), source: createHash('sha256').update(incoming).digest('hex') }
}

/** 一次 `git ls-tree` 的三种结果：目录内容 / 这一级不是目录 / 问不出来。 */
type TreeListing =
  | { readonly kind: 'entries'; readonly entries: readonly { readonly name: string; readonly tree: boolean }[] }
  | { readonly kind: 'notTree' }
  | { readonly kind: 'unknown'; readonly detail: string }

/**
 * 列出基线里某个目录的直接子项（只读）。
 *
 * 用完整格式而不是 `--name-only`：只有带类型的输出才能区分「这是目录」和
 * 「这是个文件」—— 把文件当目录继续往下找，会把一条永远落不了地的声明判成绿。
 */
async function treeListingOf(baseCwd: string, ref: string, dir: string): Promise<TreeListing> {
  const target = dir === '' ? ref : `${ref}:${dir}`
  const result = await gitProbeOf(baseCwd, ['ls-tree', '-z', target])
  if (result.code !== 0) {
    const stderr = result.stderr.trim()
    if (/not a tree object/i.test(stderr)) return { kind: 'notTree' }
    return { kind: 'unknown', detail: `基线目录「${target}」列不出来（${stderr.split('\n')[0] ?? 'git ls-tree 失败'}）` }
  }
  const entries: { name: string; tree: boolean }[] = []
  for (const record of result.stdout.split('\u0000')) {
    if (record === '') continue
    // 记录形如 `<mode> <type> <object>\t<name>`。
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const meta = record.slice(0, tab).split(' ')
    entries.push({ name: record.slice(tab + 1), tree: meta[1] === 'tree' })
  }
  return { kind: 'entries', entries }
}

/**
 * 按**卷的大小写语义**在基线里找这条落点的真实拼写（F32）。
 *
 * 逐级下降而不是整棵树拉一遍：大仓里 `ls-tree -r` 的输出可能是几十兆，而这条
 * 检查每次发车只问一次；逐级只读的代价是路径深度那么多次小调用。
 */
async function resolveInRefIgnoringCase(
  baseCwd: string,
  ref: string,
  normalized: string,
): Promise<{ readonly kind: 'absent' } | { readonly kind: 'found'; readonly path: string } | { readonly kind: 'unknown'; readonly detail: string }> {
  const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
  const picked: string[] = []
  for (const segment of segments) {
    const dir = picked.join('/')
    const listing = await treeListingOf(baseCwd, ref, dir)
    if (listing.kind === 'unknown') return listing
    // 上级是文件：这条落点永远写不进去（`destinationOf` 也会拒绝），不冒充「没有」。
    if (listing.kind === 'notTree') {
      return { kind: 'unknown', detail: `基线里的「${dir}」不是目录，落点不可能是它下面的路径` }
    }
    if (listing.entries.some(entry => entry.name === segment)) {
      picked.push(segment)
      continue
    }
    const lower = segment.toLowerCase()
    const twins = listing.entries.filter(entry => entry.name.toLowerCase() === lower)
    if (twins.length === 0) return { kind: 'absent' }
    // 两条只差大小写的条目同时存在时，「按卷语义」本身就没有唯一答案。
    if (twins.length > 1) {
      return {
        kind: 'unknown',
        detail: `基线里「${dir === '' ? '' : dir + '/'}」下有多条只差大小写的条目`
          + `（${twins.slice(0, 4).map(entry => entry.name).join('、')}），无法确定这条引入落在哪一个`,
      }
    }
    picked.push(twins[0].name)
  }
  const resolved = picked.join('/')
  // 最后一级必须是文件：基线里是个同名**目录**时，落地同样会被拒。
  const parent = picked.slice(0, -1).join('/')
  const finalListing = await treeListingOf(baseCwd, ref, parent)
  if (finalListing.kind === 'entries') {
    const entry = finalListing.entries.find(item => item.name === picked[picked.length - 1])
    if (entry?.tree === true) {
      return { kind: 'unknown', detail: `基线里的「${resolved}」是目录，落点必须是文件` }
    }
  }
  return { kind: 'found', path: resolved }
}

/** 一条引入落点判定的全部输入。 */
export interface CarryInLandingInput {
  /** 源工作区（检出的仓库根）。 */
  readonly baseCwd: string
  /** 运行目录内的相对落点。 */
  readonly path: string
  /** 引入来源的绝对路径。 */
  readonly from: string
  /**
   * 发车后的基线引用（`worktreeFrom` 指定的分支/提交/标签），缺省 `HEAD`。
   *
   * 必须是**本地**引用：远端跟踪分支要先 fetch 才存在，而这条检查是只读的。
   */
  readonly baseRef?: string
  /**
   * 运行目录所在的卷是否忽略文件名大小写。
   *
   * 来自 `caseInsensitiveFileSystemAt`（仓库里唯一的那份探测），缺省按「敏感」
   * 处理：拿不到事实时宁可少拦一条，也不能凭平台猜（平台 ≠ 卷语义）。
   */
  readonly caseInsensitive?: boolean
}

/**
 * 这条引入的落点在**发车后的运行目录**里会怎样。
 */
export async function carryInLandingOf(input: CarryInLandingInput): Promise<CarryInLanding> {
  const normalized = normalizeScopePath(input.path)
  // `<ref>:<路径>` 是 git 的修订语法，路径里的 `:` 会被当成分隔符，问出来的
  // 就不是这个文件了。问不准就承认问不准，不拿猜测冒充结论。
  if (normalized === '' || normalized.includes(':')) {
    return { kind: 'unknown', detail: '落点含 git 修订语法里的分隔符，无法核对基线' }
  }
  const requested = input.baseRef === undefined ? '' : input.baseRef.trim()
  const ref = requested === '' ? 'HEAD' : requested
  // 这个值最终会进 `git rev-parse` 的参数位：形状不合法的引用一律不拿去问，
  // 也不用「退回 HEAD」来假装问过了（那正是这条检查要防的错位）。
  if (!isSafeBaseBranchRef(ref)) {
    // `isSafeBaseBranchRef` 是类型谓词，false 分支里 `ref` 已被收窄成 `never`；
    // 报错文案要的是**人写的那个值**，所以从入参重新取一次。
    return { kind: 'unknown', detail: `基线引用「${requested === '' ? 'HEAD' : requested}」不是安全的本地引用，无法核对基线` }
  }
  // 先确认这个引用本身存在：解析不出来时「落点不存在」只是没问成，不是事实。
  const resolvedRef = await gitProbeOf(input.baseCwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (resolvedRef.code !== 0) {
    const stderr = resolvedRef.stderr.trim()
    if (/not a git repository|not a git work tree/i.test(stderr)) {
      // 不是 git 仓时没有检出变换，磁盘就是基线（这类目标本来也走不了工作树模式）。
      return await carryInLandingOnDiskOf(input.baseCwd, normalized, input.from)
    }
    return { kind: 'unknown', detail: `基线引用「${ref}」解析不出来（${stderr.split('\n')[0] ?? '不是本仓的本地引用'}）` }
  }
  const exact = await gitProbeOf(input.baseCwd, ['rev-parse', '--verify', '--quiet', `${ref}:${normalized}`])
  let baselinePath = normalized
  let baseSha = ''
  if (exact.code === 0) {
    baseSha = exact.stdout.trim()
  } else {
    // `--verify --quiet` 对「基线里没有这个路径」是**静默**失败（退出码 1、
    // stderr 为空）；有 stderr 说明这一问根本没问成。
    const stderr = exact.stderr.trim()
    if (stderr !== '') {
      if (/not a git repository|not a git work tree/i.test(stderr)) {
        return await carryInLandingOnDiskOf(input.baseCwd, normalized, input.from)
      }
      return { kind: 'unknown', detail: `基线读不出来（${stderr.split('\n')[0] ?? stderr}）` }
    }
    if (input.caseInsensitive !== true) return { kind: 'absent' }
    const resolved = await resolveInRefIgnoringCase(input.baseCwd, ref, normalized)
    if (resolved.kind === 'unknown') return resolved
    if (resolved.kind === 'absent') return { kind: 'absent' }
    baselinePath = resolved.path
    const again = await gitProbeOf(input.baseCwd, ['rev-parse', '--verify', '--quiet', `${ref}:${baselinePath}`])
    if (again.code !== 0) {
      return { kind: 'unknown', detail: `基线里「${baselinePath}」读不出 blob（大小写探测命中的条目已变化）` }
    }
    baseSha = again.stdout.trim()
  }
  if (baseSha === '') return { kind: 'unknown', detail: 'git 没有回答出基线 blob' }
  const source = await gitProbeOf(input.baseCwd, ['hash-object', '--', input.from])
  if (source.code !== 0) {
    const stderr = source.stderr.trim()
    return { kind: 'unknown', detail: `来源哈希算不出来（${stderr.split('\n')[0] ?? 'git hash-object 失败'}）` }
  }
  const sourceSha = source.stdout.trim()
  if (sourceSha === '') return { kind: 'unknown', detail: 'git 没有回答出可比的 blob' }
  const spelling = baselinePath === normalized ? {} : { baselinePath }
  return baseSha === sourceSha
    ? { kind: 'same', ...spelling }
    : { kind: 'conflict', base: baseSha, source: sourceSha, ...spelling }
}

/** 一条引入的逐条结论：卡片预检用它把每条落点单独列出来（F4）。 */
export interface CarryInLandingEntry {
  readonly taskId: string
  readonly path: string
  readonly verdict: CarryInLanding
}

/** 一条引入来源的只读指纹（F33）：预检算出来，发车时用来证明来源没被改过。 */
export interface CarryInDigest {
  readonly taskId: string
  readonly from: string
  readonly path: string
  readonly sha256: string
}

/** 引入落点判定的一次汇总：逐条结论 + 红灯问题 + 「问不出来」的说明。 */
export interface CarryInLandingReport {
  readonly entries: readonly CarryInLandingEntry[]
  readonly problems: readonly CardLintProblem[]
  readonly notes: readonly string[]
}

/** 一条引入落点判定的全部环境事实（调用方只读算一次，逐条复用）。 */
export interface CarryInLandingContext {
  readonly baseCwd: string
  readonly baseRef?: string
  readonly caseInsensitive?: boolean
}

/**
 * 全部引入落点的基线判定 —— 自检 CLI、卡片预检、发车预检**共用这一份**。
 *
 * 冲突是红灯：落地时必然被拒，带病发车只会把计划问题推到检出建好之后才炸。
 * 「问不出来」只进 `notes`，不升级成红灯：一个没有 git 的目标仓不能因为这条检查
 * 而被判死（它本来也走不了工作树模式）。
 */
export async function carryInLandingReportOf(input: {
  readonly tasks: readonly CardPlanTaskView[]
} & CarryInLandingContext): Promise<CarryInLandingReport> {
  const problems: CardLintProblem[] = []
  const notes: string[] = []
  const entries: CarryInLandingEntry[] = []
  for (const task of input.tasks) {
    for (const entry of task.carryIn ?? []) {
      const from = entry.from.trim()
      const path = entry.path.trim()
      // 空值与非绝对来源由形状校验负责，这里不重复报同一个错。
      if (from === '' || path === '' || !isAbsolute(from)) continue
      const landing = await carryInLandingOf({
        baseCwd: input.baseCwd,
        path,
        from,
        ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
        ...(input.caseInsensitive === undefined ? {} : { caseInsensitive: input.caseInsensitive }),
      })
      entries.push({ taskId: task.id, path: normalizeScopePath(path), verdict: landing })
      // 基线里的拼写与落点不同时点名它：只说「已存在」会让人对着卡里那一行
      // 反复检查，却看不出是大小写的问题。
      const spelling = landing.kind === 'conflict' || landing.kind === 'same'
        ? (landing.baselinePath === undefined ? '' : `（基线里的拼写是「${landing.baselinePath}」）`)
        : ''
      if (landing.kind === 'conflict') {
        problems.push({
          code: 'carryIn.landing.conflict',
          level: 'red',
          message: `任务 ${task.id} 的引入落点「${path}」在基线里已存在且内容不同`
            + `（基线 ${landing.base.slice(0, 8)} / 来源 ${landing.source.slice(0, 8)}）${spelling}：`
            + '引入只做新增，落点必须是基线里还没有的文件；要改基线里已有的文件，'
            + '就把它写进该任务的 scope 就地改，或先把上一轮分支上的改动合进基线再发车',
        })
      } else if (landing.kind === 'unknown') {
        notes.push(`任务 ${task.id} 的引入落点「${path}」无法核对基线：${landing.detail}`)
      } else if (landing.kind === 'same' && landing.baselinePath !== undefined) {
        notes.push(`任务 ${task.id} 的引入落点「${path}」按卷语义等于基线里的「${landing.baselinePath}」且内容相同`)
      }
    }
  }
  return { entries, problems, notes }
}

/**
 * 全部引入来源的只读指纹（F33）—— 预检算一次，发车时用来证明「人确认之后来源没被改过」。
 *
 * 为什么在预检里算：预检是**只读**的，算哈希也是只读；把它放在发车那一步就晚了 ——
 * 那时来源可能已经变了，而人以为落地的是自己看过的那份。指纹只进回答、不落盘，
 * 所以预检仍然零副作用。
 *
 * 读不出来的来源在这里**静默跳过**：来源可读性由 `carryInSourceProblemsOf` 单独判，
 * 同一个错误不在两条规则里各报一次。
 */
export async function carryInDigestsOf(
  tasks: readonly CardPlanTaskView[],
): Promise<CarryInDigest[]> {
  const digests: CarryInDigest[] = []
  for (const task of tasks) {
    for (const entry of task.carryIn ?? []) {
      const from = entry.from.trim()
      const path = entry.path.trim()
      if (from === '' || path === '' || !isAbsolute(from)) continue
      const bytes = await readFile(from).catch(() => null)
      if (bytes === null) continue
      digests.push({
        taskId: task.id,
        from,
        path: normalizeScopePath(path),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
  return digests
}

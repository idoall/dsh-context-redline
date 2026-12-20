/**
 * 「引入既有产物」的落地（`docs/26` R1/B1/B4）。
 *
 * 为什么必须真的复制：只放行预检、发车后文件却不在，等于什么都没修 —— 任务启动
 * 后第一条探针就会失败，而人看到的是一张「预检绿灯」的卡。落地规则：
 *
 *   1. 来源**只读**：只读源文件的内容，绝不回写来源（它是另一个检出里的成果）；
 *   2. 落点必须是运行目录内的普通文件位置：`..`、绝对路径、`.git/`、以及父级已
 *      是符号链接的路径一律拒绝（符号链接逃逸会把文件写到运行目录之外）；
 *   3. 落地发生在基线快照**之后**：引入的文件因此算“本任务带来的改动”，完工时
 *      能按声明路径进受控提交（否则它会永远以未跟踪文件的形式留在树上）；
 *   4. 记录写进台账目录（`carry-in.json`），事后能回答“这个文件从哪来、多大、
 *      内容哈希是多少”。
 *
 * 形状校验（`carryInShapeProblemsOf`）与来源可读性（`carryInSourceProblemOf`）不在
 * 这个文件里：它们各有唯一一份实现，本文件只**使用**，绝不复制第二份（SSOT）。
 */

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { isSafeScopePath, normalizeScopePath } from '../../shared/redline-scope'
import { carryInConflictVerdictOf, carryInShapeProblemsOf } from '../../shared/redline-card-plan'
import { carryInSourceProblemOf, caseInsensitiveFileSystemAt } from '../card-lint'

/** 一条待落地的引入：来源绝对路径 + 运行目录内的相对落点。 */
export interface CarryInEntry {
  readonly taskId: string
  readonly from: string
  readonly path: string
  /**
   * 计划那一刻来源的 sha256（F2）。
   *
   * 只在**写计划**时算一次，落地时再算一次：两次不同就说明来源在「人确认了这张卡」
   * 之后被改过，落地必须拒绝 —— 否则工作树里出现的是谁都没看过的那份内容。
   * 旧计划（字段缺失）照旧按「没有锁」处理，历史 run 不受影响。
   */
  readonly sha256?: string
}

/** 落地记录（写进台账目录，不写进用户仓库）。 */
export interface CarryInRecord {
  readonly version: 1
  readonly at: number
  readonly entries: readonly {
    readonly taskId: string
    readonly from: string
    readonly path: string
    readonly bytes: number
    readonly sha256: string
  }[]
}

/**
 * 尚未落地的引入计划（`'dsh'` 运行在发车时还没有运行目录，只能先记账）。
 *
 * 为什么不塞进 `GuardState`：台账的 schema 版本一旦为“还没用上的计划”抬版本，
 * 所有历史读取点都要跟着解释一个新字段；而这份计划本来就是**运行目录之外的
 * 记录**，放在台账目录自己的文件里最合适，也最容易人工核对。
 */
export interface CarryInPlan {
  readonly version: 1
  readonly at: number
  readonly landed: boolean
  readonly entries: readonly {
    readonly taskId: string
    readonly from: string
    readonly path: string
    /** 计划那一刻的 sha256（F2）；旧计划没有这个字段。 */
    readonly sha256?: string
  }[]
}

/** 计划文件的唯一文件名（台账目录内，`docs/26` B4 的记录位）。 */
export const CARRY_IN_PLAN_FILE = 'carry-in.json'

/** 把引入计划写进台账目录（幂等覆盖，内容来自人确认过的卡）。 */
export async function writeCarryInPlan(ledgerRoot: string, entries: readonly CarryInEntry[]): Promise<void> {
  if (entries.length === 0) return
  // F2：计划落地之前先把来源的指纹记下来。这一步是**写**，所以只能发生在
  // 「准备发车」这个动作里（预检是只读的，不许写任何东西）。
  const entriesWithDigest = await Promise.all(entries.map(async (entry) => {
    // 调用方给过指纹（预检算的、`prepareGuardRun` 已经核对过）就用它：台账记下的
    // 必须是**人看到的那一份**，重算一次只会把「核对过的值」换成「此刻的值」，
    // 中间那几微秒的改动就被洗白了（F33）。
    if (entry.sha256 !== undefined) {
      return { taskId: entry.taskId, from: entry.from, path: normalizeScopePath(entry.path), sha256: entry.sha256 }
    }
    const bytes = await readFile(entry.from).catch(() => null)
    return {
      taskId: entry.taskId,
      from: entry.from,
      path: normalizeScopePath(entry.path),
      ...(bytes === null ? {} : { sha256: createHash('sha256').update(bytes).digest('hex') }),
    }
  }))
  const plan: CarryInPlan = {
    version: 1,
    at: Date.now(),
    landed: false,
    entries: entriesWithDigest,
  }
  await mkdir(ledgerRoot, { recursive: true })
  await writeFile(join(ledgerRoot, CARRY_IN_PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
}

/** 读回引入计划；文件不存在或不可读时返回 `null`（没有任何引入）。 */
export async function readCarryInPlan(ledgerRoot: string): Promise<CarryInPlan | null> {
  let raw: string
  try {
    raw = await readFile(join(ledgerRoot, CARRY_IN_PLAN_FILE), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as { entries?: unknown; landed?: unknown }
    if (!Array.isArray(parsed.entries)) return null
    const entries: CarryInEntry[] = []
    for (const item of parsed.entries) {
      if (item === null || typeof item !== 'object') continue
      const bag = item as Record<string, unknown>
      if (typeof bag.taskId !== 'string' || typeof bag.from !== 'string' || typeof bag.path !== 'string') continue
      // 手改的 `carry-in.json` 可能带排版空白。写入侧（`writeCarryInPlan`）写的一直
      // 是 `path` 规范化后的值，判定侧（冲突判定、来源可读性）也都 `.trim()` 过；
      // 只有这里按**原始串**读回来，于是真实存在的绝对来源会被报成「不是绝对路径」，
      // 而人看着那一行明明写的是对的（F25b）。统一按写入侧口径读入，不改变任何
      // 安全判定：去空白之后该越界的仍然越界，该拒绝的仍然拒绝。
      entries.push({
        taskId: bag.taskId.trim(),
        from: bag.from.trim(),
        path: normalizeScopePath(bag.path.trim()),
        ...(typeof bag.sha256 === 'string' && bag.sha256.trim() !== '' ? { sha256: bag.sha256.trim() } : {}),
      })
    }
    // `landed` 必须读回来：重试的 `finalize` 看到它就不会二次落地（幂等），否则已经
    // 落下的文件会被重新算进 `baselineDirty`，完工提交时不再算本任务的改动。
    return { version: 1, at: 0, landed: parsed.landed === true, entries }
  } catch {
    return null
  }
}

/** 落地结果：真的落下的条目（供调用方记账/报错用）。 */
export interface CarryInLanded {
  readonly record: CarryInRecord
  readonly landed: readonly string[]
}

/**
 * 一次 `lstat` 的三种结果：存在 / **确定**不存在 / 读不出来。
 *
 * 为什么必须分成三种：旧写法 `.catch(() => null)` 把 `EACCES`（父目录没有执行权限）
 * 也当成“不存在”，于是校验提前 `break`，错误被推到真正写盘的那一刻才炸 —— 那时
 * 前面的条目已经落了盘，留下的是一份半成品台账（`docs/26` F15 要点 2）。
 * 只有 `ENOENT` 是“这里什么都没有，落地阶段会创建它”。
 */
type LstatOutcome =
  | { readonly kind: 'present'; readonly info: Stats }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly code: string }

async function lstatOutcomeOf(path: string): Promise<LstatOutcome> {
  try {
    return { kind: 'present', info: await lstat(path) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unreadable', code: code === undefined || code === '' ? '未知错误' : code }
  }
}

/**
 * 一条落地是否成立 —— **纯校验，不建任何目录**。
 *
 * 为什么不能再顺手 `mkdir`：`mkdir(..., { recursive: true })` 会跟着已存在的符号
 * 链接走。运行目录里某个父级若是指向外部的软链，预校验阶段就会在运行目录**之外**
 * 建出真实目录（写副作用越界）；而且这一步在「全有或全无」的预校验循环里，前面条
 * 目已经建好目录、后面条目失败，就留下一个半成品。所以这里只回答“这个落点能不能
 * 写”，目录统一由 {@link landCarryIn} 在全部条目通过之后创建。
 *
 * 逐段 `lstat`（不跟随链接）的规则：
 *   · 从运行目录的 `realpath` 起步：运行目录自己就是软链时，“在不在运行目录里”
 *     必须按它真实的位置回答；
 *   · 已存在的祖先必须是**真目录**，是符号链接一律拒绝（链接会把写入带出运行目录）；
 *   · 缺失即止：剩下的层级由落地阶段创建（它们此刻还不存在，正因如此才安全）；
 *   · 落点本身已存在：符号链接或目录一律拒绝；常规文件只有在**内容与来源逐字节
 *     相同**时才允许（发车重试的幂等路径），否则拒绝并说明为什么不能覆盖。
 */
async function destinationOf(
  runCwd: string,
  path: string,
  bytes: Buffer,
): Promise<{ readonly dest: string } | { readonly reason: string }> {
  // 形状判定用**唯一真相源**（`shared/redline-scope`），一次拦住三种越界写法：
  // POSIX 绝对路径（`/tmp/x.mjs`）、Windows 盘符（`C:/x.mjs`）与 UNC
  // （`\\\\server\\share\\x.mjs`）。旧写法只拦 `''` 与 `..`，于是
  // `resolve(realRoot, '/tmp/x.mjs')` 直接返回 `/tmp/x.mjs` —— 「运行目录内的落点」
  // 在运行目录之外落盘（`docs/26` F13）。逐段 `lstat` 拦不住它：它查的是
  // `join(realRoot, 'tmp')`，那里不存在，循环一开始就 `break` 了。
  // 拓宽成本地变量：`isSafeScopePath` 是 type predicate，直接对 `string` 取反会把
  // 否定分支收窄成 `never`（文案里就用不了这个值），与 `scope.ts` 同一写法。
  const candidate: unknown = path
  if (!isSafeScopePath(candidate)) {
    return { reason: `落点「${path}」不是运行目录内的相对路径（不能是绝对路径、不能含 ..）` }
  }
  const normalized = normalizeScopePath(path)
  if (normalized.split('/').includes('.git')) {
    return { reason: `落点「${path}」在 .git/ 里，不是交付物` }
  }
  const realRoot = await realpath(runCwd).catch(() => null)
  if (realRoot === null) return { reason: `运行目录「${runCwd}」不存在或读不出来` }
  // `isSafeScopePath` 已经把绝对路径挡在门外，所以这里的段列表一定不含前导空段。
  const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
  let current = realRoot
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ''
    const next = join(current, segment)
    const outcome = await lstatOutcomeOf(next)
    if (outcome.kind === 'unreadable') {
      // 读不出来 ≠ 不存在：继续当“缺失”会让校验提前放行，真正写盘时才炸。
      // 文案指名是哪一级读不出来，并说清楚这是「无法确认」，不是「文件不对」。
      const shown = segments.slice(0, index + 1).join('/')
      const where = shown === normalized ? `落点「${path}」` : `落点「${path}」的上级「${shown}」`
      return { reason: `${where}读不出来（${outcome.code}），无法确认这条路径能不能写` }
    }
    if (outcome.kind === 'missing') {
      // 缺失即止：从这里往下的层级都会在落地阶段统一创建，此刻没有任何东西可校验。
      break
    }
    const info = outcome.info
    if (info.isSymbolicLink()) {
      return { reason: `落点「${path}」的「${segments.slice(0, index + 1).join('/')}」是符号链接，拒绝沿链接写入` }
    }
    const last = index === segments.length - 1
    if (!last) {
      if (!info.isDirectory()) {
        return { reason: `落点「${path}」的上级「${segments.slice(0, index + 1).join('/')}」不是目录` }
      }
      current = next
      continue
    }
    if (!info.isFile()) {
      return { reason: `落点「${path}」已经存在且不是常规文件，拒绝覆盖` }
    }
    const existing = await readFile(next).catch(() => null)
    if (existing === null) return { reason: `落点「${path}」已存在但读不出来，无法确认是否同一个文件` }
    if (!existing.equals(bytes)) {
      return { reason: `落点「${path}」已存在且内容与来源不同：引入只做新增，拒绝覆盖运行目录里的既有文件` }
    }
    return { dest: next }
  }
  // 用 `join` 逐段拼接，绝不用 `resolve(realRoot, normalized)`：`resolve` 把任何
  // 以分隔符开头的片段当成新的根目录，那正是绝对路径逃逸的入口（F13）。
  const dest = join(realRoot, ...segments)
  // 最后再做一次越界兜底：即使上面的形状判定有漏洞（例如将来放宽了规则），
  // `relative` 也会把“跑出运行目录”变成可判定的事实，而不是一个悄悄写出去的文件。
  const rel = relative(realRoot, dest).replace(/\\/g, '/')
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('/')) {
    return { reason: `落点「${path}」会写到运行目录之外，拒绝` }
  }
  return { dest }
}

/**
 * 把一条引入的来源读成字节，并复用那条唯一的“可读常规文件”判定。
 */
async function sourceBytesOf(from: string): Promise<{ readonly bytes: Buffer } | { readonly reason: string }> {
  const problem = await carryInSourceProblemOf(from)
  if (problem !== null) return { reason: problem.message }
  try {
    return { bytes: await readFile(from) }
  } catch {
    return { reason: `来源「${from}」读不出来` }
  }
}

/**
 * 同一个任务里同一个落点只能出现一次 —— 落地入口自己也要判（F23）。
 *
 * 为什么这条不能只留在发车引导：`carryInConflictVerdictOf` 从 F23 起**跳过**同一
 * 任务的配对（同任务内的落点重复归形状校验负责），而 `landCarryIn` 是导出 API，
 * `finalizeDshWorktreeRun` 还会直接读磁盘上可能被手改的 `carry-in.json` —— 只靠
 * 发车时那一遍，两条声明就会静默地后一条覆盖前一条，台账里还留下两条互相矛盾的
 * 来源。判定仍然只有一份（形状校验），这里只挑出它管的这一个码：其余形状问题由
 * `destinationOf` / `sourceBytesOf` 用落地口径报，重复报一遍会让一条错误看起来像两条。
 *
 * `caseInsensitive` 必须和冲突判定取同一个值（来自唯一辅助函数）：大小写不敏感的
 * 磁盘上 `scripts/A.mjs` 与 `scripts/a.mjs` 是同一个文件，按字面量判重会把这两行
 * 当成两个落点，写盘时后一条静默覆盖前一条（F25）。
 */
function duplicateDestinationMessagesOf(
  entries: readonly CarryInEntry[],
  caseInsensitive: boolean,
): string[] {
  const byTask = new Map<string, { from: string; path: string }[]>()
  for (const entry of entries) {
    const list = byTask.get(entry.taskId) ?? []
    list.push({ from: entry.from, path: entry.path })
    byTask.set(entry.taskId, list)
  }
  const messages: string[] = []
  for (const [taskId, carryIn] of byTask) {
    for (const problem of carryInShapeProblemsOf({ id: taskId, scope: [], carryIn }, { caseInsensitive })) {
      if (problem.code === 'carryIn.path.duplicate') messages.push(problem.message)
    }
  }
  return messages
}

/**
 * 落地全部引入条目，并把记录写进台账目录。
 *
 * 语义是“全有或全无”：先判**条目之间**的冲突（纯函数，连盘都不读），再把**全部**
 * 来源读成字节、把**全部**落点校验完（这两步都不写盘），全部通过之后才统一建目录、
 * 写文件。于是“第 3 条坏了”不会留下前两条已经落地、目录已经建好的半成品。
 *
 * 落盘用**已经校验并读入内存**的那份字节：`copyFile` 会再读一次来源，于是台账里的
 * `sha256`/`bytes` 与真正写进文件的字节可能来自两次不同的读取（TOCTOU）。现在记录
 * 与文件是同一份字节，逐字节对得上。
 */
export async function landCarryIn(input: {
  readonly runCwd: string
  readonly ledgerRoot: string
  readonly entries: readonly CarryInEntry[]
  /**
   * 覆盖「运行目录的文件名比较是否忽略大小写」的探测结果。
   *
   * 正式调用一律不传：默认值来自唯一辅助函数（`host/card-lint` 的
   * `caseInsensitiveFileSystemAt`，在 `runCwd` 上只读探测，探不到才退回平台默认）。
   * 留这个口子只为一件事——在大小写不敏感的机器上也能证明**大小写敏感**那一侧：
   * 那时 `scripts/A.mjs` 与 `scripts/a.mjs` 是两个文件，必须两条都能落地。没有这个
   * 显式入口，那条反例在任何 APFS 机器上都跑不起来，等于少了一半证据。
   */
  readonly caseInsensitive?: boolean
}): Promise<CarryInLanded> {
  // 「运行目录的文件名比较是否忽略大小写」在这次落地里只取一次：同一份事实取两遍，
  // 将来任一处取值变了就会变成两个答案（一个放行、一个拒绝）。
  // 默认值在 `runCwd`（文件真正要落地的那个目录）上只读探出来，不按平台猜：大小写
  // 语义属于卷而不是操作系统，猜错的一侧是静默覆盖。
  const caseInsensitive = input.caseInsensitive
    ?? (await caseInsensitiveFileSystemAt(input.runCwd)).caseInsensitive
  // 同一个任务里的落点重复在读任何字节之前判掉（F23）：跨条目判定不再覆盖这一种，
  // 落地入口必须自己成立，而且要在**零写入**时拒绝。判定跟着探测出来的运行目录语义
  // 走：否则在忽略大小写的卷上 `scripts/A.mjs` 与 `scripts/a.mjs` 会被当成两个落点，
  // 后一条静默覆盖前一条（F25）。
  const repeated = duplicateDestinationMessagesOf(input.entries, caseInsensitive)
  if (repeated.length > 0) {
    throw new Error(`引入声明重复：${repeated.join('；')}`)
  }
  // 条目**之间**的冲突在**读任何字节之前**判完（F19）：判定是一个纯函数
  // （`shared/redline-card-plan`），发车引导调的也是它，所以「发车前拒绝」与
  // 「落地时拒绝」不可能给出两个结论。
  const verdict = carryInConflictVerdictOf(input.entries, { caseInsensitive })
  if (verdict.problems.length > 0) {
    throw new Error(
      `引入落点互相冲突：${verdict.problems.map(problem => problem.message).join('；')}；`
        + '改卡：每个落点只能被一条声明占用，或换一个不互相包含的目录',
    )
  }
  const prepared: { entry: CarryInEntry; dest: string; bytes: Buffer; deduped: boolean }[] = []
  for (const [index, entry] of input.entries.entries()) {
    const source = await sourceBytesOf(entry.from)
    if ('reason' in source) throw new Error(source.reason)
    // F2：计划里锁过的来源指纹必须与此刻读到的字节一致。不同就说明来源在「人确认
    // 这张卡」之后被改过 —— 落下去的会是没人看过的那份内容，所以整批拒绝。
    if (entry.sha256 !== undefined) {
      const actual = createHash('sha256').update(source.bytes).digest('hex')
      if (actual !== entry.sha256) {
        throw new Error(
          `引入来源「${entry.from}」在计划之后被改动过`
            + `（计划 ${entry.sha256.slice(0, 8)} / 现在 ${actual.slice(0, 8)}）：`
            + '落地只认人确认过的那份内容，请重新预检并重新发车',
        )
      }
    }
    const destination = await destinationOf(input.runCwd, entry.path, source.bytes)
    if ('reason' in destination) throw new Error(destination.reason)
    prepared.push({
      entry,
      dest: destination.dest,
      // 落盘用**已经校验并读入内存**的那份字节：台账的 `bytes`/`sha256` 与真正
      // 写进文件的字节因此是同一份（TOCTOU）。
      bytes: source.bytes,
      deduped: verdict.duplicateIndexes.includes(index),
    })
  }
  const recordEntries: {
    taskId: string
    from: string
    path: string
    bytes: number
    sha256: string
  }[] = []
  const landed: string[] = []
  for (const item of prepared) {
    // 去重的那一条不再写第二遍、也不再记第二条台账：同一个文件只算落地一次。
    if (item.deduped) continue
    await mkdir(dirname(item.dest), { recursive: true })
    await writeFile(item.dest, item.bytes)
    const normalized = normalizeScopePath(item.entry.path)
    recordEntries.push({
      taskId: item.entry.taskId,
      from: item.entry.from,
      path: normalized,
      bytes: item.bytes.byteLength,
      sha256: createHash('sha256').update(item.bytes).digest('hex'),
    })
    landed.push(normalized)
  }
  const record: CarryInRecord = { version: 1, at: Date.now(), entries: recordEntries }
  if (recordEntries.length > 0) {
    await mkdir(input.ledgerRoot, { recursive: true })
    await writeFile(
      join(input.ledgerRoot, CARRY_IN_PLAN_FILE),
      `${JSON.stringify({ ...record, landed: true }, null, 2)}\n`,
      'utf8',
    )
  }
  return { record, landed }
}

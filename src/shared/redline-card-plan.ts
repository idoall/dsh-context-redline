/**
 * 交接卡计划的**唯一**纯逻辑判定（SSOT）。
 *
 * 为什么要有这个模块：同一个计划过去被三处各判一遍 —— 出卡前自检 CLI
 * （`scripts/guard-card-lint.mjs`）、卡片预检、发车预检 —— 三处对同一条探针
 * 给出过互相矛盾的结论（CLI 说「脚本不存在」，预检说「命令可解析」），人只能
 * 靠猜。结论冲突的根因不是哪一处写错，而是**规则有三分拷贝**。所以规则在这里
 * 只写一份，三个入口都调它。
 *
 * 这个文件是“纯逻辑”：不读磁盘、不碰 `node:*`、不执行命令。为什么坚持纯：
 *   · 浏览器那一半（Action Card 卡体）也要用它校验 `details`，`node:fs` 会让
 *     client bundle 直接炸；
 *   · 「文件到底在不在」是环境事实，不是规则，由 host 侧（`host/card-lint.ts`）
 *     去读盘后作为事实传进来，规则本身只回答「这个事实够不够判绿」。
 *
 * 判定表：`docs/26-action-card-first.md` §四（R1–R6 与 B1–B10）。
 */

import { ACCEPTANCE_READ_ONLY_MARKERS, ACCEPTANCE_WRITE_MARKERS, acceptanceEvidenceRefsOf } from './redline-acceptance-paths'
import {
  globsOverlap,
  isBroadScopePath,
  isSafeScopePath,
  matchesGlob,
  pathInScope,
  normalizeScopePath,
} from './redline-scope'

/* ------------------------------------------------------------------------- *
 * 任务类型（kind）—— 词表与读法的唯一一份
 * ------------------------------------------------------------------------- */

/**
 * 一条任务能声明的四种类型（R1）。
 *
 * 为什么必须是卡里的一等字段，而不是 scope 的写法约定：scope 只说「允许改哪里」，
 * 说不了「这条任务本来该产出什么」。两种假绿只有作者自己的声明才判得出来 ——
 * 只往 evidence/ 写一页结论、以及声明只写文档却动了产品代码。
 *
 * 词表只有这一份：卡片 schema、自检 CLI、台账与验收判定都读它。它放在**纯逻辑**
 * 模块里而不是卡片 schema 里，是因为计划判定（{@link cardPlanProblemsOf}）也要读它，
 * 而本模块是 schema 的下游 —— 反过来 import 会绕成环。
 */
export const SUPERVISED_HANDOFF_TASK_KINDS = ['behavior', 'refactor', 'docs', 'experiment'] as const
export type SupervisedHandoffTaskKind = (typeof SUPERVISED_HANDOFF_TASK_KINDS)[number]
/** 缺省值：旧卡、旧台账、五列文本表都不带这个字段，一律按它判。 */
export const DEFAULT_TASK_KIND: SupervisedHandoffTaskKind = 'behavior'

/**
 * 每种 kind 的一句话口径：给**执行者看的**文字读这一份（`TASKS.md` 的任务行与
 * 下发给执行会话的任务清单）。
 *
 * `behavior` 也有口径，但两个渲染入口都不显示它：缺省值就是读法
 * （{@link taskKindOf}），旧台账根本没有这个字段，每条任务都多一行「类型：
 * behavior」只会把真正的约束淹掉。显示规则放在两个入口，口径本身只有这一份。
 */
export const TASK_KIND_LABELS: Readonly<Record<SupervisedHandoffTaskKind, string>> = {
  behavior: '改行为',
  refactor: '只重构、不改行为，至少一条探针证明',
  docs: '只写文档与证据，改动只能是 .md 或落在 evidence/ 里',
  experiment: '实验/调优：允许多轮对比调参，每轮把假设与实测记入笔记与证据，至少一条探针验证',
}

/**
 * 必须至少声明一条探针的类型（判定与文案的唯一来源）。
 *
 * 这两类共同点：它们的结论都是「和上一版比，变好/没变」，而不是「实现了某个行为」。
 * 没有一条可复现的探针或指标命令，这句结论就只是一句话，验收侧没有任何东西能反驳
 * 它 —— refactor 的假绿是「我只重写了一遍」，experiment 的假绿是「这一轮调得更好」。
 */
export const PROBE_REQUIRED_TASK_KINDS = ['refactor', 'experiment'] as const
export type ProbeRequiredTaskKind = (typeof PROBE_REQUIRED_TASK_KINDS)[number]

/** 每类 kind 缺探针时的问题码：稳定、可被发车口按同一份判定过滤。 */
export const TASK_PROBE_REQUIRED_PROBLEM_CODES: Readonly<Record<ProbeRequiredTaskKind, string>> = {
  refactor: 'task.refactor.probe',
  experiment: 'task.experiment.probe',
}

/** 这个 kind 是不是「必须至少一条探针」的那一类。 */
export function isProbeRequiredKind(kind: SupervisedHandoffTaskKind): kind is ProbeRequiredTaskKind {
  return (PROBE_REQUIRED_TASK_KINDS as readonly string[]).includes(kind)
}

/**
 * 一条计划问题是不是「声明了必须探针的 kind 却一条探针都没有」。
 *
 * 发车 prepare 是唯一写台账的入口，它必须把每一类这样的问题都变成拒绝；按问题码
 * 过滤（而不是在发车口再写一遍 kind 判断）保证新增一类时只有一处需要改。
 */
export function isProbeRequirementProblem(problem: CardPlanProblem): boolean {
  return Object.values(TASK_PROBE_REQUIRED_PROBLEM_CODES).includes(problem.code)
}

/**
 * `kind:'docs'` 允许的每一条改动（review-1 P3-5）：一定是文档，或是证据。
 *
 * 为什么是白名单而不是目录黑名单：旧的判定只挡 `src/**` 与 `tests/**`，而
 * `scripts/**`、`package.json`、`demo/**` 同样是产品代码，全部会被放行 —— 执行者
 * 看到的标签却写着「只写文档与证据」。白名单把同一句话变成可观测的事实：每条改动
 * 要么是 `.md` 文档，要么落在 `evidence/` 里。标签文案（{@link TASK_KIND_LABELS}）
 * 与任务级闸机读的是这一份判定，不再各写一份目录清单。
 */
export function isDocsTaskChangeAllowed(path: string): boolean {
  const normalized = normalizeScopePath(path)
  return normalized === 'evidence'
    || normalized.startsWith('evidence/')
    || /\.md$/i.test(normalized)
}

/**
 * 一条任务在执行侧渲染出来的类型说明；`behavior` 返回空串。
 *
 * 三个渲染入口（`TASKS.md`、发给执行会话的任务清单、任务切换的导航消息）都调
 * 这一个函数，所以「哪天显示、显示成什么」只有一份口径。
 */
export function taskKindNoteOf(task: { readonly kind?: unknown }): string {
  const kind = taskKindOf(task)
  return kind === 'behavior' ? '' : `类型：${kind}（${TASK_KIND_LABELS[kind]}）`
}

/** 一个值是不是词表里的合法 kind 之一（传输入口的形状校验也读这一份）。 */
export function isTaskKindOf(value: unknown): value is SupervisedHandoffTaskKind {
  return typeof value === 'string' && (SUPERVISED_HANDOFF_TASK_KINDS as readonly string[]).includes(value)
}

/**
 * 读一条任务/台账里的 kind；缺字段或读不懂的值一律按 behavior。
 *
 * 缺字段 = behavior 是向后兼容的唯一约定（旧卡、旧 tasks.json 里根本没有这一列）。
 * 读不懂的值（被手改过的台账）也按 behavior：那是更严的那一侧，配合冻结哈希
 * 一定会被抓到，不需要在这里发明第四个状态。
 */
export function taskKindOf(task: { readonly kind?: unknown }): SupervisedHandoffTaskKind {
  return isTaskKindOf(task.kind) ? task.kind : DEFAULT_TASK_KIND
}

/** 一条「引入既有产物」声明：把 `from` 的内容只读复制到运行目录的 `path`。 */
export interface CardCarryInEntry {
  /** 来源文件：绝对路径（跨工作树时只有绝对路径才不含歧义）。 */
  readonly from: string
  /** 运行目录内的落点：工作区相对路径，会被计入该任务的写域。 */
  readonly path: string
}

/** 判定所需的最小任务形状：卡片 schema、预检、台账读取都能映射到它。 */
export interface CardPlanTaskView {
  readonly id: string
  readonly acceptance?: readonly string[]
  readonly scope: readonly string[]
  readonly dependsOn?: readonly string[]
  readonly carryIn?: readonly CardCarryInEntry[]
  /**
   * 这条任务声明的类型（见 {@link SUPERVISED_HANDOFF_TASK_KINDS}）；缺省 = behavior。
   *
   * 类型是**读法**而不是写进 JSON 的键：旧卡与旧台账没有这一列，缺字段一律按
   * behavior 判（{@link taskKindOf}）。
   */
  readonly kind?: SupervisedHandoffTaskKind
}

/**
 * 判定所需的最小探针形状。
 *
 * 计划里的每一条探针都是**要真的跑**的探针：`enabled` 只在发车后冻结的台账
 * （`ProbeDef`）里存在，出卡之前还没有「关掉的探针」这种东西。所以计划判定把
 * 「有一条探针」直接读成「有一条 enabled 探针」。
 */
export interface CardPlanProbeView {
  readonly taskId: string
  readonly command: string
}

/** 一条计划问题：`code` 稳定（测试与 `--json` 都靠它），`message` 给人看。 */
export interface CardPlanProblem {
  readonly code: string
  readonly message: string
}

/** 一条 `carryIn` 在该任务写域里的落点（规范化后）。 */
export function carryInPathsOf(task: CardPlanTaskView): string[] {
  return [...new Set((task.carryIn ?? []).map(entry => normalizeScopePath(entry.path)))]
}

/**
 * 任务**实际**可写的范围：声明 scope ∪ 引入路径。
 *
 * 引入的产物必须能进受控提交，否则「发车前落地」会变成一个既不可提交、也不在
 * 写域里的幽灵文件；所以引入路径是写域的一部分，而不是写域之外的例外。去重与
 * 规范化只做一次，避免 `./a` 与 `a` 被当成两条。
 */
export function writeScopeOf(task: CardPlanTaskView): string[] {
  return [...new Set([...task.scope, ...carryInPathsOf(task)].map(entry => normalizeScopePath(entry)))]
}

/** 任务 `id` 的全部前置（传递闭包，不含自身）。 */
export function dependencyClosureOf(tasks: readonly CardPlanTaskView[], id: string): Set<string> {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const seen = new Set<string>()
  const queue = [...(byId.get(id)?.dependsOn ?? [])]
  while (queue.length > 0) {
    const next = queue.shift()
    if (next === undefined || seen.has(next)) continue
    seen.add(next)
    for (const dep of byId.get(next)?.dependsOn ?? []) queue.push(dep)
  }
  return seen
}

/** 两个任务之间已经有明确的前后关系（任一方是另一方的前置）。 */
function orderedPair(tasks: readonly CardPlanTaskView[], left: string, right: string): boolean {
  return dependencyClosureOf(tasks, left).has(right) || dependencyClosureOf(tasks, right).has(left)
}

/** `from` 是不是一个绝对路径（POSIX 或 Windows 盘符/UNC）。 */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value)
}

/** 引入落点里出现的 git 内部目录：不是交付物，永远不该被引入到运行目录。 */
function isGitInternalPath(path: string): boolean {
  return normalizeScopePath(path).split('/').some(segment => segment === '.git')
}

/**
 * 结构性问题：`carryIn` 自己能不能成立（与磁盘无关的那一半）。
 *
 * 来源**是否可读**是环境事实（host 侧读盘判定）；这里只判路径形状，因为形状
 * 错了无论磁盘上有什么都不该放行：`..` 会写出工作区，绝对路径会写到别人的家
 * 目录，`.git/` 会直接改坏仓库。
 *
 * `options.caseInsensitive` 决定「两个落点是不是同一个文件」：`A.mjs` 与 `a.mjs`
 * 在 macOS/Windows 上是同一个文件，在 Linux 上是两个。这个键**必须**与冲突判定
 * （{@link carryInConflictVerdictOf}）用同一个 `conflictKeyOf`：冲突判定跳过
 * 同一任务的配对，把「同任务内的落点重复」整件事交给这里；这里若按区分大小写的
 * 字面量判重，同一任务里的 `A.mjs` / `a.mjs` 两道门一起放行，落地时后者静默覆盖
 * 前者、台账留下两条互相矛盾的来源（F25）。
 */
export function carryInShapeProblemsOf(
  task: CardPlanTaskView,
  options: CarryInConflictOptions = {},
): CardPlanProblem[] {
  const problems: CardPlanProblem[] = []
  const caseInsensitive = options.caseInsensitive === true
  // 「已见过的落点键 → 首次声明（来源 + 人真正写下的落点）」：不只记“见过”，还要
  // 记**是谁**，否则「同一条写了两遍」（删一行即可）和「两条声明写错了来源」（要改
  // 来源或改落点）会说成同一句话，人不知道该动哪一处。两种情形仍然只报**一条**
  // 问题、同一个码（F23）。
  //
  // 键是折叠大小写后的 `conflictKeyOf`（共用的那一份规则），值里另存规范化后的
  // 落点：折叠后的键不是人写下的那一行，直接拿它展示会让人对不上卡里的落点。
  const seen = new Map<string, { readonly from: string; readonly path: string }>()
  for (const entry of task.carryIn ?? []) {
    const from = entry.from.trim()
    const path = entry.path.trim()
    if (from === '') {
      problems.push({ code: 'carryIn.from.required', message: `任务 ${task.id} 有一条引入声明没写来源（from）` })
    } else if (!isAbsolutePath(from)) {
      problems.push({
        code: 'carryIn.from.relative',
        message: `任务 ${task.id} 的引入来源「${from}」不是绝对路径：跨工作树引入必须写绝对路径，`
          + '否则同一个相对路径在发起目录和运行目录里指向两个不同的文件',
      })
    }
    const rawPath: unknown = path
    if (!isSafeScopePath(rawPath)) {
      problems.push({
        code: 'carryIn.path.unsafe',
        message: `任务 ${task.id} 的引入落点「${String(rawPath)}」不是工作区内的安全相对路径（不能是绝对路径，不能含 ..）`,
      })
      continue
    }
    const normalized = normalizeScopePath(path)
    if (isGitInternalPath(normalized)) {
      problems.push({
        code: 'carryIn.path.git',
        message: `任务 ${task.id} 的引入落点「${path}」落在 .git/ 里：那是 git 自己的目录，不是交付物`,
      })
      continue
    }
    if (isBroadScopePath(normalized)) {
      problems.push({
        code: 'carryIn.path.broad',
        message: `任务 ${task.id} 的引入落点「${path}」是顶层通配，等于声明要引入整个工作区`,
      })
      continue
    }
    const key = conflictKeyOf(normalized, caseInsensitive)
    const first = seen.get(key)
    if (first !== undefined) {
      // 同一任务里同一个落点只报**一条**（同码 `carryIn.path.duplicate`），但文案要
      // 回答「删一行」还是「改来源」：两者修法不同，说成同一句等于没说。
      // 来源为空的那一种不必细说 —— 它已经各自报过 `carryIn.from.required`。
      let detail = ''
      if (first.from !== '' && from !== '') {
        detail = first.from === from
          ? `：同一条引入声明写了两遍（来源都是「${from}」），删掉一行即可`
          : `：同一任务里两条声明指向同一个落点，但来源不同：「${first.from}」与「${from}」，`
            + '留一条，或把其中一条改到别的落点'
      }
      // 两个落点只差一个字母的大小写时，只说「引入两次」会让人对着卡找不到该删哪
      // 一行：把两行都摆出来，并点明本机的文件名比较不区分大小写（F25）。
      const shown = first.path === normalized
        ? `「${normalized}」`
        : `「${first.path}」与「${normalized}」`
      const sameFileNote = first.path === normalized
        ? ''
        : '（本机文件名不区分大小写，这两行指向同一个文件）'
      problems.push({
        code: 'carryIn.path.duplicate',
        message: `任务 ${task.id} 把${shown}引入两次${sameFileNote}${detail}`,
      })
      continue
    }
    seen.set(key, { from, path: normalized })
  }
  return problems
}

/* ------------------------------------------------------------------------- *
 * 条目之间的落点冲突（同一落点、互为祖先）—— F19/F20
 * ------------------------------------------------------------------------- */

/** 一条参与冲突判定的引入声明：来源 + 落点 + 它的任务归属。 */
export interface CardCarryInConflictEntry {
  readonly taskId: string
  readonly from: string
  readonly path: string
}

/** 落点判定的选项：形状校验里的「落点重复」与条目之间的「落点冲突」共用这一份。 */
export interface CarryInConflictOptions {
  /**
   * 文件名比较是否忽略大小写（macOS 的 APFS 与 Windows 的 NTFS 默认如此）。
   *
   * 为什么这是一个**外界传进来的事实**而不是这里的规则：读盘探测属于环境事实，纯模块
   * 连 `node:*` 都不碰（client bundle 在同一份代码里）。取值来自 host 侧唯一辅助函数
   * （`host/card-lint` 的 `caseInsensitiveFileSystemAt`，在运行目录上只读探出来，
   * 探不到才退回平台默认），每个调用点各取一次，绝不各自写一遍表达式。
   */
  readonly caseInsensitive?: boolean
}

/** 冲突判定的完整结果：问题 + 可以安全去重的下标。 */
export interface CarryInConflictVerdict {
  readonly problems: readonly CardPlanProblem[]
  /**
   * 与**前面某条完全相同的声明**的下标（同一个落点、同一个来源）：落地时跳过它，
   * 不写第二遍、也不记第二条台账。
   *
   * 只覆盖**跨任务**的重复：同一个任务里的重复声明是形状校验的错误（要么写了两遍、
   * 要么写错了来源），落地入口会直接拒绝，不会走到去重这一步。
   */
  readonly duplicateIndexes: readonly number[]
}

/**
 * 比较键：规范化后（大小写不敏感时再折成小写）的落点。
 *
 * `A.mjs` 与 `a.mjs` 在大小写不敏感的磁盘上是**同一个文件**，逐字节比较的字符串
 * 相等会把跨条目的异源覆盖静默放过（F20）。
 */
function conflictKeyOf(path: string, caseInsensitive: boolean): string {
  const normalized = normalizeScopePath(path)
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

/**
 * 条目**之间**的落点冲突（F19/F20）—— 唯一一份判定。
 *
 * 为什么必须抽成纯函数：同一个计划过去只在落地入口（`landCarryIn`）里判冲突，
 * 而 `worktreeMode:'dsh'` 在发车时不落地、只写 `carry-in.json`，于是冲突要等
 * 宿主建完工作树与分支、进 `finalize` 才被拒 —— 结论对，但失败得太晚，人已经
 * 拿到一个「已发车」的运行。现在落地入口与发车引导调同一个函数，dsh 模式在
 * **发车前**就拒绝。
 *
 * 两条硬规则：
 *   · 同一个落点：只有**完全相同的声明**（`from` 与落点都相同）可以去重；两个
 *     不同来源一律拒绝。为什么不按「字节相同」放行：那会让一张写错来源的卡侥幸
 *     通过（两份内容此刻恰好一样，下一轮就未必），而台账里记下的来源是假的；
 *   · 互为祖先（`a` 与 `a/b`）：一条要写成文件、另一条还要写进它里面，落地时
 *     `mkdir` 会报 `ENOTDIR`，而那时前一条已经落盘。
 *
 * 不同任务的**不同**落点不算冲突：那是并行任务的正常形态。
 *
 * **同一任务**的同一个落点也不在这里报（F23）：同一任务内的落点重复由形状校验
 * （`carryInShapeProblemsOf`）负责，这里再报一次就是同一件事报两条。但同一任务里
 * 「`a` 与 `a/b` 互为祖先」仍在这里报 —— 那不是重复行，而是落地时会半途失败。
 */
export function carryInConflictVerdictOf(
  entries: readonly CardCarryInConflictEntry[],
  options: CarryInConflictOptions = {},
): CarryInConflictVerdict {
  const caseInsensitive = options.caseInsensitive === true
  const problems: CardPlanProblem[] = []
  const duplicateIndexes: number[] = []
  for (const [left, first] of entries.entries()) {
    const firstKey = conflictKeyOf(first.path, caseInsensitive)
    const firstShown = normalizeScopePath(first.path)
    // 来源比较前先 `.trim()`：schema、发车预检、发车引导都会去空白，这里若按原始串
    // 比，「 /abs/x 」与「/abs/x」就会被当成两条不同来源 —— 判等口径在入口之间
    // 不一致（F24）。文案里也输出去空白后的来源，不把人的排版空白当成事实。
    const firstFrom = first.from.trim()
    for (const [right, second] of entries.entries()) {
      if (right <= left) continue
      const secondKey = conflictKeyOf(second.path, caseInsensitive)
      if (firstKey === secondKey) {
        // 同一个任务里的同落点不在这里报：同一任务内的落点重复由**形状校验**
        // （`carryInShapeProblemsOf`）负责，两边都报就是同一件事报两条，而且文案
        // 只能写成「任务 T1 与 T1」，读起来像 bug（F23）。
        if (first.taskId === second.taskId) continue
        const secondFrom = second.from.trim()
        if (firstFrom !== secondFrom) {
          problems.push({
            code: 'carryIn.path.conflict',
            message: `落点「${firstShown}」被两条引入声明指向同一个位置（任务 ${first.taskId} 与 ${second.taskId}），`
              + `但来源不同：「${firstFrom}」与「${secondFrom}」`,
          })
          continue
        }
        // 完全相同的声明：同一个文件被两行引用，去重即可（幂等重复不是冲突）。
        if (!duplicateIndexes.includes(right)) duplicateIndexes.push(right)
        continue
      }
      if (firstKey.startsWith(`${secondKey}/`) || secondKey.startsWith(`${firstKey}/`)) {
        // 互为祖先**不**按「同任务」跳过：它不是重复行，一条要写成文件、另一条还要
        // 写进它里面，落地时 `mkdir` 会报 ENOTDIR，而那时前一条已经落盘（F15）。
        // 同一任务的这一对只是不再说「任务 T1 与 T1」，改说「T1 的两个落点」。
        const secondShown = normalizeScopePath(second.path)
        problems.push({
          code: 'carryIn.path.conflict',
          message: (first.taskId === second.taskId
            ? `任务 ${first.taskId} 的两个引入落点「${firstShown}」与「${secondShown}」互为祖先目录`
            : `落点「${firstShown}」与「${secondShown}」互为祖先目录（任务 ${first.taskId} 与 ${second.taskId}）`)
            + '：一条要写成文件，另一条还要写进它里面',
        })
      }
    }
  }
  return { problems, duplicateIndexes }
}

/**
 * 只要问题的那一半（发车引导只需要拒绝，不需要去重下标）。
 *
 * 薄壳，不重写规则：判定仍然只有 {@link carryInConflictVerdictOf} 一份。
 */
export function carryInEntryConflictProblemsOf(
  entries: readonly CardCarryInConflictEntry[],
  options: CarryInConflictOptions = {},
): CardPlanProblem[] {
  return [...carryInConflictVerdictOf(entries, options).problems]
}

/**
 * 一条任务「声明了必须探针的 kind，却没点名任何探针」的计划问题；不是这类问题返回 null。
 *
 * 文案按 kind 分支，但两支都说三件事：缺什么、为什么这不算一个事实、两条改法。
 * `probedTaskIds` 是探针表里被点名任务 id 的集合 —— 这是「声明了的 kind 有没有
 * 兑现」唯一的客观事实，不读磁盘、不看命令内容。
 */
function taskProbeRequirementProblemOf(
  task: CardPlanTaskView,
  probedTaskIds: ReadonlySet<string>,
): CardPlanProblem | null {
  const kind = taskKindOf(task)
  if (!isProbeRequiredKind(kind) || probedTaskIds.has(task.id)) return null
  const why = kind === 'refactor'
    ? '重构必须有一条能证明行为不变的探针，否则「行为没变」只是一句话'
    : '实验/调优必须有一条可复现的探针（或指标命令），否则「这一轮更好」只是一句话'
  return {
    code: TASK_PROBE_REQUIRED_PROBLEM_CODES[kind],
    message: `任务 ${task.id} 声明了 kind=${kind}（${TASK_KIND_LABELS[kind]}），但没有一条探针：`
      + `${why}。两条改法：`
      + `给它加一条探针（${task.id} 的命令写进探针表，${task.id} | <命令>），`
      + '或把 kind 改回 behavior（那这次改动就算改行为，要按改行为写验收）',
  }
}

/**
 * 计划级问题：任务/探针/写域/依赖/引入 —— 与磁盘无关的一切。
 *
 * 三处入口（CLI、卡片预检、发车预检）都只拿这一个函数的结果说话：同一条计划
 * 在三处的结论必须逐字相同（R4）。
 *
 * `options.caseInsensitive` 说明「两个落点在不在同一个文件上」（F20/F22/F25）：
 * `A.mjs` 与 `a.mjs` 在 macOS/Windows 上是同一个文件，在 Linux 上是两个。它同时
 * 影响**形状校验里的落点重复**与**条目之间的落点冲突** —— 两处用的是同一个键
 * （`conflictKeyOf`），不能只传给其中一处：同一任务里的 `A.mjs` / `a.mjs` 只归
 * 形状校验管，漏传就是两道门一起放行（F25）。取值必须由调用方从 host 侧那唯一
 * 一个辅助函数（`host/card-lint` 的 `caseInsensitiveFileSystemAt`）传进来 —— 本模块
 * 是纯逻辑，不读盘，浏览器那一半也在用同一份代码。不传时按大小写敏感（默认行为
 * 不变）。
 */
export function cardPlanProblemsOf(
  tasks: readonly CardPlanTaskView[],
  probes: readonly CardPlanProbeView[],
  options: CarryInConflictOptions = {},
): CardPlanProblem[] {
  const problems: CardPlanProblem[] = []
  const byId = new Map<string, CardPlanTaskView>()
  for (const task of tasks) {
    if (byId.has(task.id)) problems.push({ code: 'task.id.duplicate', message: `任务 ID ${task.id} 重复：两行会被折叠成一个任务` })
    byId.set(task.id, task)
  }
  for (const probe of probes) {
    if (!byId.has(probe.taskId)) {
      problems.push({
        code: 'probe.task.unknown',
        message: `探针「${probe.command}」指向任务 ${probe.taskId}，但任务表里没有这个任务`,
      })
    }
  }
  // 一条任务有没有探针，是「声明了的 kind 有没有兑现」里唯一的客观事实：
  // 判据只看探针表里有没有点名这个任务。
  const probedTaskIds = new Set(probes.map(probe => probe.taskId))
  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (dependency === task.id) {
        problems.push({ code: 'task.depends.self', message: `任务 ${task.id} 依赖自身` })
      } else if (!byId.has(dependency)) {
        problems.push({ code: 'task.depends.unknown', message: `任务 ${task.id} 依赖的「${dependency}」不在任务表中` })
      }
    }
    if (dependencyClosureOf(tasks, task.id).has(task.id)) {
      problems.push({ code: 'task.depends.cycle', message: `任务 ${task.id} 的依赖成环：这条链永远排不出可执行顺序` })
    }
    // ── 必须举证的 kind 至少有一条探针（F1） ──────────────────────────────────
    // 「我只重写了一遍、行为没变」与「这一轮调得更好」都是一句话，不是一个事实。
    // 声明 refactor / experiment 的任务如果没有探针，任务验收里就没有任何东西能反驳
    // 它 —— 这正是最省事的那种假绿。
    //
    // 为什么只要求「至少一条探针」，**不**做「重构前后探针输出逐字节相同」：真实
    // 探针的输出里带耗时、临时路径和颜色开关，逐字节比对要么恒红（正确的重构也
    // 过不了），要么逼人去挑一条不吐字儿的探针（把门禁换成摆设），两种结果都比
    // 不做更糟。所以这里只要求举证的存在，把「哪条能证明行为不变 / 哪条衡量调优」
    // 留给人挑。
    //
    // 为什么不对所有 kind 生效：behavior 任务没有探针是常态（改文档、改配置、
    // 一次性的探路），把这条判定放宽到所有 kind 会把普通任务一起判红。
    const requirement = taskProbeRequirementProblemOf(task, probedTaskIds)
    if (requirement !== null) problems.push(requirement)
    for (const entry of task.scope) {
      const normalized = normalizeScopePath(entry)
      if (!isSafeScopePath(normalized)) {
        problems.push({ code: 'task.scope.unsafe', message: `任务 ${task.id} 的 scope「${entry}」不是工作区内相对路径` })
      } else if (isBroadScopePath(normalized)) {
        problems.push({ code: 'task.scope.broad', message: `任务 ${task.id} 的 scope「${entry}」是顶层通配，等于不限制写域` })
      }
    }
    // 大小写语义**必须**透传：形状校验是「同一任务内落点重复」的唯一判定，而冲突
    // 判定跳过同一任务的配对。只透传给冲突那一边，同任务的 `A.mjs` / `a.mjs` 在
    // macOS 上就没有任何一道门会拦（F25）。
    problems.push(...carryInShapeProblemsOf(task, options))
  }

  // ── 引入落点冲突（F22）：必须在**卡内预检**就判，不能留到发车 ──────────────
  // 为什么这条不能只留在落地入口与发车引导：卡里显式写了 `dependsOn` 时，下面的
  // 写域重叠会被「有前后依赖的父子目录不算冲突」豁免，于是「两个任务把不同来源引
  // 到同一个落点」在自检 CLI 与卡片预检里是绿的，直到发车才被拒 —— 这正是 R4
  //（三处结论一致）与 R5（计划红灯不出卡）要挡的情况。
  //
  // 判定本身**不在这里**：仍然是 `carryInEntryConflictProblemsOf`（唯一实现），
  // 落地入口与发车引导调的是同一个函数，所以三处说的是同一件事、同一个问题码。
  problems.push(...carryInEntryConflictProblemsOf(
    tasks.flatMap(task => (task.carryIn ?? []).map(entry => ({
      taskId: task.id,
      from: entry.from,
      path: entry.path,
    }))),
    options,
  ))

  // ── 写域重叠：有前后依赖的父子目录不算冲突 ────────────────────────────────
  // 真实事故：T2 写 `evidence/T4/ux-behavior/`，T4 依赖 T2 且写 `evidence/T4/`。
  // 两者**永远不会同时跑**（T4 排在 T2 之后），旧规则只看目录前缀，把正确的卡
  // 判成冲突；而无依赖的并发任务写同一棵树，才是真的会互相覆盖。
  for (let left = 0; left < tasks.length; left += 1) {
    for (let right = left + 1; right < tasks.length; right += 1) {
      const a = tasks[left] as CardPlanTaskView | undefined
      const b = tasks[right] as CardPlanTaskView | undefined
      if (a === undefined || b === undefined || a.id === b.id) continue
      if (orderedPair(tasks, a.id, b.id)) continue
      for (const scopeA of writeScopeOf(a)) {
        for (const scopeB of writeScopeOf(b)) {
          if (!globsOverlap(scopeA, scopeB)) continue
          problems.push({
            code: 'task.scope.overlap',
            message: `${a.id} 与 ${b.id} 的写域重叠：「${scopeA}」与「${scopeB}」，`
              + '且两者之间没有前后依赖（并发执行会互相覆盖）',
          })
        }
      }
    }
  }
  return problems
}

/* ------------------------------------------------------------------------- *
 * R3 · 验收点名的路径必须在该任务写域内
 * ------------------------------------------------------------------------- */

// 写入 / 只读两张词表已搬进 `redline-acceptance-paths`：审计与导航也要问同一句话
// （“这句话是不是在要求产出文件”），一份表两个读者读，才不会各说一套。

/** 从句里像一个工作区相对路径的词（至少含一个 `/`，不含中文）。 */
const PATH_TOKEN = /[A-Za-z0-9_.@~\-]+(?:\/[A-Za-z0-9_.@~\-*]+)+/g

/** 一个从句里被点名的工作区相对路径。 */
function pathTokensOf(clause: string): string[] {
  const out: string[] = []
  for (const match of clause.matchAll(PATH_TOKEN)) {
    const token = match[0].replace(/[.,;:]+$/, '')
    // 协议、纯数字比（4/5）、以及 `//` 开头的注释都不是路径。
    if (token.includes('//') || /^https?:/i.test(token)) continue
    if (token.split('/').every(segment => /^\d+$/.test(segment))) continue
    out.push(token)
  }
  return out
}

/**
 * 验收要求写、但写域盖不住的路径（R3）。
 *
 * 反过来也必须成立：只读参考、以及“禁止修改 X”这类从句不但不报错，而且**不许**
 * 被算成要求进写域 —— 那会把一条约束读成一次授权（B9）。
 */
export function acceptanceScopeProblemsOf(tasks: readonly CardPlanTaskView[]): CardPlanProblem[] {
  const problems: CardPlanProblem[] = []
  for (const task of tasks) {
    const scope = writeScopeOf(task)
    for (const item of task.acceptance ?? []) {
      for (const clause of item.split(/[，,。；;、\n]/)) {
        if (ACCEPTANCE_READ_ONLY_MARKERS.test(clause)) continue
        if (!ACCEPTANCE_WRITE_MARKERS.test(clause)) continue
        // 候选来自两处，回答的是两个不同的问题，都得问：
        //   · `pathTokensOf`：这个落点（可以是目录、可以粘连在文字里）写域盖不盖得住；
        //   · `acceptanceEvidenceRefsOf`：这个 token 是不是**本任务欠下的证据**——判据只有
        //     一份，在 `shared/redline-acceptance-paths`（与审计、导航同一个读者）。它已经把
        //     “裸名指向写域内已有文件”解析掉了，所以这里只报真正落在写域外的那些：
        //     「验收点名 `report.md`、写域 `src/**`」出卡时是绿的，执行期写它越界、不写缺文件，
        //     两条都不可点掉（评审 P1-2 / P2-②）。
        const outOfScope = acceptanceEvidenceRefsOf(clause, scope)
          .filter(ref => ref.scopedPath === undefined)
          .map(ref => ref.token)
        const candidates = [...new Set([...pathTokensOf(clause), ...outOfScope])]
        for (const token of candidates) {
          if (!isSafeScopePath(token)) continue
          if (pathInScope(normalizeScopePath(token), scope)) continue
          problems.push({
            code: 'acceptance.outside-scope',
            message: `任务 ${task.id} 的验收要求写入「${token}」，但它不在该任务的写域内`
              + `（写域：${scope.length === 0 ? '未声明' : scope.join('、')}）`,
          })
        }
      }
    }
  }
  return problems
}

/* ------------------------------------------------------------------------- *
 * 探针命令 → 它真正要解析的东西（node 脚本名 / pnpm 目标）
 * ------------------------------------------------------------------------- */

/** `node` 里值不是脚本路径的那些 flag（`-e code`、`--loader tsx` …）。 */
const NODE_VALUE_FLAGS = new Set([
  '-e', '--eval', '-p', '--print', '-r', '--require', '--loader', '--experimental-loader', '--import',
])

/** 像脚本文件的参数。 */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/

/** pnpm 自己的子命令：它们不是脚本名，永远不去 `scripts` 里找。 */
const PNPM_SUBCOMMANDS = new Set([
  'add', 'audit', 'bin', 'config', 'create', 'dedupe', 'deploy', 'dlx', 'doctor', 'env', 'exec', 'fetch',
  'help', 'i', 'import', 'init', 'install', 'licenses', 'link', 'list', 'ls', 'outdated', 'pack', 'patch',
  'patch-commit', 'prune', 'publish', 'rb', 'rebuild', 'remove', 'rm', 'root', 'run', 'run-script',
  'server', 'setup', 'store', 't', 'test', 'un', 'uninstall', 'unlink', 'up', 'update', 'upgrade',
  'view', 'why',
])

/**
 * pnpm 里**值是一个独立 token** 的全局 flag。
 *
 * 必须逐个点名：`--filter web verify` 里 `web` 是过滤条件，不是脚本名；旧实现
 * 把 `web` 当脚本去 `package.json` 里找，于是正确的卡被判「没有脚本 web」。这份
 * 清单只收“值必须单独一个 token”的 flag —— 布尔 flag 不能进这里，否则会吞掉
 * 真正的子命令。
 */
const PNPM_VALUE_FLAGS = new Set([
  '--filter', '-F', '--dir', '-C', '--reporter', '--loglevel', '--config', '--store-dir',
  '--virtual-store-dir', '--registry', '--userconfig', '--globalconfig', '--network-concurrency',
])

/** 一条 pnpm 探针真正要解析的目标。 */
export type PnpmProbeTarget =
  /** 要跑 `scripts.<name>`；`filter` 是 `--filter` 的值（属于子包时非空）。 */
  | { readonly kind: 'script'; readonly name: string; readonly filter?: string }
  /** `pnpm exec <tool>` / `pnpx <tool>`：解析的是可执行文件，不是脚本名。 */
  | { readonly kind: 'tool'; readonly name: string; readonly filter?: string }

/** `node <script>` 里真正要解析的脚本参数，`null` 表示这条命令没有脚本参数。 */
export function nodeProbeScriptOf(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? ''
    if (argument.startsWith('-')) {
      if (NODE_VALUE_FLAGS.has(argument)) index += 1
      continue
    }
    return SCRIPT_FILE.test(argument) ? argument : null
  }
  return null
}

/**
 * 解析 pnpm 探针的目标：跳过全局 flag 与它们的值，再认子命令。
 *
 * `--filter` 的值**原样带走**：脚本名该去子包的 `package.json` 里找，而不是根
 * `package.json`（在 monorepo 里根目录通常没有这个脚本，这正是第二类误报）。
 */
export function pnpmProbeTargetOf(
  args: readonly string[],
  options: {
    /**
     * `pnpx <tool>`：只运行**可执行文件**（依赖装好后才出现在 `node_modules/.bin`），
     * 永远不会是 `scripts` 的键。
     *
     * 为什么必须和 `pnpm` 分开：`pnpx tsc --noEmit` 里的 `tsc` 过去被当成脚本名去
     * 根 `package.json` 里找，找不到就判红 `probe.script.missing` —— 一条完全正确
     * 的探针被自己的校验器判死。`pnpm exec` 早就走「工具」分支，`pnpx` 是同一件
     * 事，只是入口名字不同。
     */
    readonly executableOnly?: boolean
  } = {},
): PnpmProbeTarget | null {
  const executableOnly = options.executableOnly === true
  let filter: string | undefined
  let index = 0
  while (index < args.length) {
    const token = args[index] ?? ''
    if (token === '--') {
      index += 1
      continue
    }
    if (token.startsWith('-')) {
      const equals = token.indexOf('=')
      if (equals > 0) {
        if (token.slice(0, equals) === '--filter') filter = token.slice(equals + 1)
        index += 1
        continue
      }
      if (PNPM_VALUE_FLAGS.has(token)) {
        if (token === '--filter' || token === '-F') filter = args[index + 1]
        index += 2
        continue
      }
      index += 1
      continue
    }
    if (executableOnly) {
      return { kind: 'tool', name: token, ...(filter === undefined ? {} : { filter }) }
    }
    if (token === 'run' || token === 'run-script') {
      const name = args[index + 1] as string | undefined
      return name === undefined || name.startsWith('-') ? null : { kind: 'script', name, ...(filter === undefined ? {} : { filter }) }
    }
    if (token === 'exec') {
      const name = args[index + 1] as string | undefined
      return name === undefined || name.startsWith('-') ? null : { kind: 'tool', name, ...(filter === undefined ? {} : { filter }) }
    }
    if (PNPM_SUBCOMMANDS.has(token)) return null
    return { kind: 'script', name: token, ...(filter === undefined ? {} : { filter }) }
  }
  return null
}

/** 一条探针命令的 argv（空白切分，不经 shell —— 与探针执行器同一规则）。 */
export function probeArgvOf(command: string): string[] {
  return command.trim().split(/\s+/).filter(token => token !== '')
}

/**
 * 探针指向的路径是否被某个任务的引入声明覆盖，返回该任务 id。
 *
 * 用途：探针引用「上一轮成果里已有、这一轮靠 `carryIn` 搬进来」的文件时，
 * 结论必须是「发车后由对应任务引入」，而不是「脚本不存在」（R1/B2）。
 */
export function carryInOwnerOf(
  tasks: readonly CardPlanTaskView[],
  path: string,
): { readonly taskId: string; readonly from: string } | null {
  const normalized = normalizeScopePath(path)
  for (const task of tasks) {
    for (const entry of task.carryIn ?? []) {
      if (normalizeScopePath(entry.path) === normalized) return { taskId: task.id, from: entry.from }
    }
  }
  return null
}

/**
 * 探针指向的路径是否由某个任务（自身或传递前置）在发车后新建，返回该任务 id。
 *
 * 这是「发车后运行目录基线」里“前置/本任务写域”那一项的事实来源：写在写域里
 * 但此刻还不存在的脚本，是**将要生成**，不是拼写错误。
 */
export function plannedOwnerOf(
  tasks: readonly CardPlanTaskView[],
  path: string,
  probeTaskId: string,
): string | null {
  const normalized = normalizeScopePath(path)
  if (normalized === '' || normalized.split('/').includes('..')) return null
  const byId = new Map(tasks.map(task => [task.id, task]))
  const start = byId.get(probeTaskId)
  if (start === undefined) return null
  const queue: CardPlanTaskView[] = [start]
  const visited = new Set<string>([probeTaskId])
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    if (writeScopeOf(current).some(glob => !isBroadScopePath(glob) && matchesGlob(normalized, glob))) {
      return current.id
    }
    for (const dependency of current.dependsOn ?? []) {
      if (visited.has(dependency)) continue
      visited.add(dependency)
      const predecessor = byId.get(dependency)
      if (predecessor !== undefined) queue.push(predecessor)
    }
  }
  return null
}

/**
 * 「验收里点名了哪个文件」—— 唯一一份判据（SSOT）。
 *
 * 这个问题过去有三个读者，各自写一套规则，而且三套规则互相不是包含关系：
 *
 *   · 审计（`host/goal-supervisor/loop.ts` 的 `acceptancePathsOf`）：白名单扩展名，`.js` 不在表里；
 *   · 导航（`host/goal-supervisor/anchor.ts` 的 `evidenceRootFilesOf`）：另一条「扩展名以字母开头、
 *     2–8 位」的正则，`.js` 在表里 —— 于是「用 Node.js 实现导出」被渲染成「要产出的文件写到
 *     仓库根目录（Node.js）」，子会话照做就在仓库里造出一个不在写域里的 `Node.js`；
 *   · 卡片预检（`shared/redline-card-plan.ts` 的 `acceptanceScopeProblemsOf`）：只认带目录的路径
 *     —— 于是「验收点名 `report.md`、写域 `src/**`」出卡时是绿的，执行期写它越界、不写缺文件。
 *
 * 规则只写在这个文件里，三个读者都从它取答案：
 *
 *   · {@link acceptanceFilePathsOf}：全部「要产出的文件路径」（带目录的路径 + 白名单里的裸文件名）；
 *   · {@link acceptanceRootFileNamesOf}：其中只有裸文件名（仓库根目录）的那一部分；
 *   · {@link acceptanceTokensOf}：分词本身也只有这一份，两个导出都走它。
 *
 * 为什么裸文件名必须收窄成白名单、而不是「有点就算路径」：`v1.2.3`、`1.5x`、`e.g` 会立刻变成
 * 一条永远补不上的打回。`.js` 必须留在白名单外：`Node.js` / `Vue.js` / `Next.js` / `Three.js`
 * 是产品与运行时的**名字**，不是文件。带目录的 `src/a.js` 不受影响 —— 那条走带目录的正则，
 * 不过白名单。
 *
 * 纯逻辑：不读盘、不碰 `node:*`（卡片那一半也要用它）。
 */

import { normalizeScopePath, pathInScope } from './redline-scope'

/**
 * 验收里「点名了一个要产出的文件」的扩展名白名单。
 *
 * 加一种产出文件 = 加一行。`js` 故意不在表里：见文件头。
 */
export const ACCEPTANCE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'json', 'txt', 'ts', 'tsx', 'mjs', 'yaml', 'yml', 'csv', 'png',
])

/** 带目录的路径：口径与 R11 之前逐字相同（审计侧不许因此变宽或变窄）。 */
export const ACCEPTANCE_DIRECTORY_PATH = /^[\w.@%+-]+(?:\/[\w.@%+-]+)+\.[A-Za-z0-9]{1,8}$/u

/** 裸文件名（仓库根目录）：扩展名是唯一判据，且必须在白名单里。 */
const ACCEPTANCE_BARE_FILE = /^[\w.@%+-]+\.([A-Za-z0-9]+)$/u

/**
 * 一个「删除/移除」类从句：它点名的路径恰恰不该再存在。
 *
 * 「删除 src/old.ts」「remove tools/x.sh」如果也要求文件非空，就是把对的活判红。
 * 从句按中文与英文标点和「并且」切开，所以删除从句不会连坐旁边的证据从句。
 */
const ACCEPTANCE_REMOVAL = /(?<![不别勿未])(?:删除|移除|删掉|删去|清除)|不存在|\bremove(?:d|s|ing)?\b(?![-\w])|\bdelet(?:e|ed|es|ing)\b(?![-\w])/iu

/**
 * 一条验收里所有 token，去重后按出现顺序返回。
 *
 * 分词规则只在这里定义一次：审计（哪些文件要查）、导航（往哪写）、卡片预检（写域够不够）
 * 读的都是同一份切法。
 */
/** 一句话有没有“要求产出/写入一个文件”的动词（与卡片预检同一张表）。 */
export const ACCEPTANCE_WRITE_MARKERS = /产出|生成|写出|写入|写进|写到|新建|创建|修改|改动|更新|编辑|输出|落盘|保存|追加|添加|删除|提交|补齐/

/** 只看不改、或明确禁止修改的从句：里面的路径不是欠下的证据。 */
export const ACCEPTANCE_READ_ONLY_MARKERS = /只读|参考|阅读|不得修改|禁止修改|不要修改|不可修改|不应修改|不修改|不改动|不要动|保持不动|无需改动|无需修改|之外|以外/

/** 验收的一条从句（句号/分号/换行切一段）。从句是“这句话在要求什么”的最小单位。 */
export function acceptanceClausesOf(item: string): string[] {
  return item.split(/[，,；;。！!？?\n]|[并且]/u)
}

/** 一条从句里的 token，去重、按出现顺序。 */
function acceptanceClauseTokensOf(clause: string): string[] {
  const tokens: string[] = []
  for (const raw of clause.split(/[\s（()）、，,；;。:：「」"']+/u)) {
    const token = raw.trim().replace(/[)）,，.。;；:：]+$/u, '')
    if (token === '') continue
    if (!tokens.includes(token)) tokens.push(token)
  }
  return tokens
}

export function acceptanceTokensOf(item: string): string[] {
  const tokens: string[] = []
  for (const clause of acceptanceClausesOf(item)) {
    if (ACCEPTANCE_REMOVAL.test(clause)) continue
    for (const token of acceptanceClauseTokensOf(clause)) if (!tokens.includes(token)) tokens.push(token)
  }
  return tokens
}

/** 一个 token 是不是「验收点名的文件路径」：带目录的路径，或白名单里的裸文件名。 */
function isFilePathToken(token: string): boolean {
  if (token.includes('/')) return ACCEPTANCE_DIRECTORY_PATH.test(token)
  const match = ACCEPTANCE_BARE_FILE.exec(token)
  const extension = match?.[1]
  return extension !== undefined && ACCEPTANCE_FILE_EXTENSIONS.has(extension.toLowerCase())
}

/**
 * 一条验收里**所有**点名了要产出的文件路径（去重、按出现顺序）。
 *
 * 返回全部而不是第一个：旧的单 token 读法遇到「修改 src/a.ts，证据落盘到 evidence/t1/report.json」
 * 只查了 `src/a.ts`，于是承诺过的证据文件缺失也能过。
 *
 * 删除类从句不进来：见 {@link ACCEPTANCE_REMOVAL}。
 */
export function acceptanceFilePathsOf(item: string): string[] {
  return acceptanceTokensOf(item).filter(isFilePathToken)
}

/**
 * 一条验收里点名的「仓库根目录文件名」（没有 `/`，但确实是文件）。
 *
 * 与 {@link acceptanceFilePathsOf} 同一张白名单、同一份分词：这里只是把带目录的那一半
 * 滤掉。过去的导航另写一条正则，于是 `Node.js` 在审计侧不是文件、在导航侧却是「仓库根目录
 * 里要产出的文件」—— 两个读者说两种话，错的那一句只有子会话会照做。
 */
export function acceptanceRootFileNamesOf(item: string): string[] {
  return acceptanceFilePathsOf(item).filter(token => !token.includes('/'))
}
/**
 * 一条验收**真正欠下**的证据文件。
 *
 * 为什么需要这份（而不是继续用 {@link acceptanceFilePathsOf}）：那条规则回答的是「这句话里
 * 出现了哪个像文件的名字」，回答不了「这个文件是不是本任务该产出的东西」。于是
 * 「app-shell.tsx 侧栏第一项为…」这种**描述已有源文件**的验收被当成「必须在仓库根目录产出
 * app-shell.tsx」，而写域只给 `apps/web/app/app-shell.tsx`，去根目录造它又越界 —— 执行者
 * 做与不做都是红，三轮后被打成“原地打转”（2026-12-11 的真实事故）。
 *
 * 判据（审计 / 导航 / 卡片预检共用，不再各写一套）——**只看写域，不看动词**：
 *
 *   1. token 能解析到写域里的一个文件（同名唯一，或写域目录 + 相对路径）→ 查**那个文件**。
 *      于是「app-shell.tsx 侧栏第一项为…」查的是 `apps/web/app/app-shell.tsx`：它存在就过，
 *      不会去仓库根目录找一个永远不存在的同名文件；
 *   2. 解析不到 → 维持历史口径（运行目录 / 仓库根目录），它仍然是欠下的证据；
 *   3. 删除类从句不算证据（它点名的东西就不该存在）；只读类从句仍查存在性（历史契约）；
 *      命令参数（`find … -name page.tsx`）不算证据；
 *   4. 解析不到、写域也产不出它 → 审计判成“卡本身不可执行”，立刻停，不再让执行者重试。
 *
 * 为什么不按动词分流：中文里“承诺产出”的写法太多（落到 / 落在 / 写 / 放到 / 生成……），
 * 按动词判定会让一条真承诺悄悄失去约束力；而写域本身已经回答了“这个名字指的是哪个文件”。
 */
export interface AcceptanceEvidenceRef {
  /** token 原样，给人和导航读。 */
  readonly token: string
  /** 写域能解析到的那条路径（相对仓库根）；解析不到就是根目录口径。 */
  readonly scopedPath?: string
}

/**
 * 命令参数里的文件名（`find apps/web/app -name page.tsx`）：被查找的对象，不是欠下的证据。
 *
 * 只认紧跟在 `-name` / `-path` / `--include` 后面的那个 token：整条命令从句一刀切会把
 * 「跑完 pnpm check 再写 evidence/x/report.md」里的真承诺一起吞掉。
 */
function isCommandArgumentOf(clause: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:-name|-iname|-path|--include)\\s+${escaped}(?![\\w./@%+-])`, 'u').test(clause)
}

/** 一个 token 在写域里对应的文件：带目录的按 scope 匹配，裸名按同名唯一文件解析。 */
function resolveInScope(token: string, scope: readonly string[]): string | undefined {
  if (scope.length === 0) return undefined
  const entries = scope
    .map(entry => normalizeScopePath(entry))
    .filter(entry => entry !== '' && entry !== '.')
  if (token.includes('/')) {
    const normalized = normalizeScopePath(token)
    if (normalized === '') return undefined
    if (pathInScope(normalized, scope)) return normalized
    // 写域目录 + 相对路径：`final/routes.txt` 与写域 `evidence/x/final/` 指的是同一个文件。
    const head = normalized.split('/')[0] ?? ''
    const rest = normalized.slice(head.length + 1)
    const composed = entries
      .filter(entry => !/[*?]/.test(entry) && entry.split('/').at(-1) === head)
      .map(entry => `${entry}/${rest}`)
      .filter(candidate => pathInScope(candidate, scope))
    return composed.length === 1 ? composed[0] : undefined
  }
  const twins = entries
    .filter(entry => !/[*?]/.test(entry) && !entry.endsWith('/'))
    .filter(entry => entry.split('/').at(-1) === token)
  return twins.length === 1 ? twins[0] : undefined
}

export function acceptanceEvidenceRefsOf(item: string, scope: readonly string[]): AcceptanceEvidenceRef[] {
  const refs: AcceptanceEvidenceRef[] = []
  const add = (ref: AcceptanceEvidenceRef): void => {
    if (refs.some(existing => existing.token === ref.token && existing.scopedPath === ref.scopedPath)) return
    refs.push(ref)
  }
  for (const clause of acceptanceClausesOf(item)) {
    if (ACCEPTANCE_REMOVAL.test(clause)) continue
    for (const token of acceptanceClauseTokensOf(clause)) {
      if (!isFilePathToken(token)) continue
      if (isCommandArgumentOf(clause, token)) continue
      const scopedPath = resolveInScope(token, scope)
      add(scopedPath === undefined ? { token } : { token, scopedPath })
    }
  }
  return refs
}

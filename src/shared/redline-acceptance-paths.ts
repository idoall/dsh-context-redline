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
export function acceptanceTokensOf(item: string): string[] {
  const tokens: string[] = []
  for (const clause of item.split(/[，,；;。！!？?\n]|[并且]/u)) {
    if (ACCEPTANCE_REMOVAL.test(clause)) continue
    for (const raw of clause.split(/[\s（()）、，,；;。:：「」"']+/u)) {
      const token = raw.trim().replace(/[)）,，.。;；:：]+$/u, '')
      if (token === '') continue
      if (!tokens.includes(token)) tokens.push(token)
    }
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

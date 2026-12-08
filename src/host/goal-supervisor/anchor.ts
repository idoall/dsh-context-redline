/**
 * Two runtime surfaces, and the reason they are separate.
 *
 * 1. **The frozen goal card** (`frozenCardText`) is injected ONCE as a
 *    `systemPrompt.section`. It is the full goal / acceptance / discipline text,
 *    never clipped and never rewritten, so the provider's prefix cache can reuse
 *    it for the whole run.
 * 2. **A navigation message** (`renderNavigation`) is appended to the END of the
 *    conversation, and only twice per task: when the active task switches, and
 *    when a deterministic acceptance rejects the current one. It names the task,
 *    says what to do next, and points at file paths instead of copying content.
 *
 * What this module deliberately does NOT do any more: rebuild a state block on
 * every step and re-send it through `systemPrompt.context`. That byte stream
 * changed on every turn (probe counters, progress lines), so it invalidated the
 * cached prefix each step and burned the context window for no information.
 *
 * ── 证据路径来自任务本身，而不是某个约定 ─────────────────────────────────
 * 任务的证据目录过去一律拼成 `evidence/<id>/<id>/`，不管任务承诺了什么。验收
 * 检查读的是验收条目**点名**的路径（`loop.ts` → `acceptancePathsOf`），于是
 * 导航可能指向检查根本不看的目录。{@link evidenceDirsOf} 从同一个读取器派生
 * 指针，一个事实而不是两个。
 */

import type { GuardState, GuardTask } from './schema'
import { acceptancePathsOf, acceptanceTokensOf, runningTasks } from './loop'

/** Where the run's record files live; only the model-visible label is needed. */
export interface AnchorRenderOptions {
  /** Directory the guarded session runs in: probes and task scopes resolve here. */
  readonly cwd?: string
  /** Path label of the run directory (`docs/guard/<id>`, `.guard/runs/<id>` or an absolute root). */
  readonly runDir?: string
}

/** Why a navigation message was appended. */
export type NavigationReason = 'switch' | 'rejected'

/**
 * The frozen goal card, verbatim.
 *
 * One function so the mount, a restart and any test all produce byte-identical
 * text: a single changed byte costs the whole cached prefix.
 */
export function frozenCardText(state: Pick<GuardState, 'goal' | 'acceptance' | 'discipline'>): string {
  return `目标：${state.goal}\n\n验收：${state.acceptance}\n\n纪律：${state.discipline}`
}

/**
 * 这个任务**自己的验收**指向的目录。
 *
 * 与验收检查共用同一个读者（`acceptancePathsOf`），所以「告诉子会话往哪写」与
 * 「审计往哪看」是同一个目录，不会各说一套。空数组表示验收没有点名任何文件——
 * 这时不凭空造一个证据目录。
 *
 * 没有 `/` 的声明（`REPORT.md`）落在**仓库根目录**，它的目录就是空串：这一项要保留
 * （渲染成「仓库根目录」），因为把它丢掉正是「验收明明点了名，导航却说没点名任何文件」
 * 的成因。
 */
export function evidenceDirsOf(task: GuardTask): string[] {
  const dirs = new Set<string>()
  for (const item of task.acceptance) {
    for (const declared of acceptancePathsOf(item)) {
      const slash = declared.lastIndexOf('/')
      dirs.add(declared.slice(0, slash + 1))
    }
  }
  // 根目录文件（`REPORT.md`）没有任何 `/`：它的目录就是根目录，用 `''` 表示。
  if (evidenceRootFilesOf(task).length > 0) dirs.add('')
  return [...dirs].sort()
}

/** 任务验收里点名的第一个目录；一个都没点名就是 `undefined`。 */
export function evidenceDirOf(task: GuardTask): string | undefined {
  return evidenceDirsOf(task)[0]
}

/** 裸文件名（仓库根目录下的那种）：扩展名以字母开头、2–8 位。 */
const ROOT_FILE_TOKEN = /^[\w.@%+-]+\.[A-Za-z][A-Za-z0-9]{1,7}$/u

/**
 * 验收点名的「仓库根目录文件名」：没有 `/`，但确实是文件名（`REPORT.md`）。
 *
 * 为什么单独一个读者：`acceptancePathsOf` 只认带 `/` 的路径（审计口径，放宽会让
 * `e.g`、`v0.10.0` 这类文字被当成必须存在的文件，从而把正确的任务判红），而
 * 导航必须如实说「验收点名了 REPORT.md」，不能改口说「没点名任何文件」。
 *
 * 规则刻意收窄：扩展名必须以字母开头且至少两位（`md`/`json`/`ts`），所以
 * `e.g`、`v0.10.0`、`1.2.3` 都不会被误认成文件。分词仍走 `acceptanceTokensOf`，
 * 和审计那条读的是同一份文字切法。
 */
export function evidenceRootFilesOf(task: GuardTask): string[] {
  const files = new Set<string>()
  for (const item of task.acceptance) {
    for (const token of acceptanceTokensOf(item)) {
      // 带目录的路径由 `acceptancePathsOf` 负责，这里只看裸文件名。
      if (token.includes('/') || !ROOT_FILE_TOKEN.test(token)) continue
      files.add(token)
    }
  }
  return [...files].sort()
}

/** Where one task's free-form notes live inside the run directory. */
function notesPathOf(task: GuardTask, runDir: string): string {
  return `${runDir}/tasks/${task.id}/notes.md`
}

/**
 * 一个任务唯一那条证据指引：验收点名的目录（或如实的「没有」）。
 *
 * 根目录声明渲染成「仓库根目录（文件名）」，指引依然精确——「没点名任何文件」这句话
 * 只留给验收真的没有点名任何文件的任务。
 */
function evidenceLineOf(task: GuardTask, runDir: string): string {
  const dirs = evidenceDirsOf(task)
  const notes = notesPathOf(task, runDir)
  if (dirs.length === 0) {
    return `- ${task.id}：验收没有点名任何文件，不需要额外造证据；确实要落文件就放在允许改的路径里。笔记：${notes}`
  }
  const files = evidenceRootFilesOf(task)
  // `''` 是仓库根目录：写成路径会变成一句不像话的空串，所以换成中文说法，
  // 并把根目录下被点名的文件名一并列出（否则读者仍不知道要落哪个文件）。
  const targets = dirs.map(dir => (dir === ''
    ? `仓库根目录${files.length === 0 ? '' : `（${files.join('、')}）`}`
    : dir))
  return `- ${task.id}：把验收点名的文件写到 ${targets.join('、')}；笔记：${notes}`
}

/**
 * The navigation message: pointers, not content.
 *
 * It is short on purpose. Everything a model needs to re-read is already on
 * disk, and copying it here would both waste tokens and go stale — so the
 * message names the one task, the two or three paths that matter, and (on a
 * 或打回）具体哪几项检查没过。只用平实句子：读它的是主会话，每一行都得让它
 * 能直接照做。
 */
export function renderNavigation(
  state: GuardState,
  reason: NavigationReason,
  options?: AnchorRenderOptions,
): string {
  const runDir = options?.runDir === undefined || options.runDir.trim() === ''
    ? `docs/guard/${state.runId}`
    : options.runDir.trim()
  const tasks = runningTasks(state)
  const lines: string[] = [
    reason === 'switch'
      ? '【督导导航 · 任务切换】'
      : '【督导导航 · 验收打回】',
  ]
  if (tasks.length === 0) {
    lines.push('当前没有在途任务：等督导收尾，不要自己再派新任务。')
    return lines.join('\n')
  }
  const sole = tasks[0]
  if (tasks.length === 1) {
    lines.push(`当前任务：${sole.id} | ${sole.title}`)
    if (sole.acceptance.length > 0) lines.push(`本任务验收：${sole.acceptance.join('；')}`)
    if (sole.scope.length > 0) lines.push(`本任务允许改：${sole.scope.join('、')}`)
  } else {
    lines.push(`并行在途 ${tasks.length} 条：${tasks.map(task => task.id).join('、')}`)
    for (const task of tasks) {
      lines.push(`- ${task.id} | ${task.title} | 允许改：${task.scope.join('、') || '（未声明）'}`)
    }
  }
  const rejected = tasks
    .map(task => ({ task, last: task.lastAcceptance }))
    .filter(item => item.last !== undefined && !item.last.passed)
  if (reason === 'rejected') {
    for (const { task, last } of rejected) {
      if (last === undefined) continue
      lines.push(`没过（${task.id}）：${last.reason}`)
      if (last.missing.length > 0) lines.push(`差这一项：${last.missing.join('、')}`)
    }
    lines.push('下一步：让子会话只补上面「差这一项」，只改允许改的路径里的真实代码；不要为了变绿去删测试或改探针。改完等我再跑一遍。')
  } else {
    lines.push('下一步：把这一件交给子会话去做（只改上面列出的路径），回来我再看结果；你自己不要动业务代码，也不要同一回合派下一个任务。')
  }
  lines.push('记录和证据位置（要用时再打开文件看，别整段贴回来）：')
  const evidenceTasks = tasks.length === 1 ? tasks : tasks.slice(0, 4)
  for (const task of evidenceTasks) {
    lines.push(evidenceLineOf(task, runDir))
  }
  lines.push('有问题不要问人：按现有证据和合理假设继续；确实做不下去，就把原因写进上面的笔记文件，然后停下等督导。')
  return lines.join('\n')
}

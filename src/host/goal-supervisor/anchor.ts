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
 */

import type { GuardState, GuardTask } from './schema'
import { runningTasks } from './loop'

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

/** Where a task's evidence files belong, relative to the workspace. */
export function evidenceDirOf(task: GuardTask): string {
  return `evidence/${task.id.toLowerCase()}/${task.id}/`
}

/** Where one task's free-form notes live inside the run directory. */
function notesPathOf(task: GuardTask, runDir: string): string {
  return `${runDir}/tasks/${task.id}/notes.md`
}

/**
 * The navigation message: pointers, not content.
 *
 * It is short on purpose. Everything a model needs to re-read is already on
 * disk, and copying it here would both waste tokens and go stale — so the
 * message names the one task, the two or three paths that matter, and (on a
 * rejection) the exact checks that failed.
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
    lines.push('当前没有在途任务：等待督导收口，不要自行派发新任务。')
    return lines.join('\n')
  }
  const sole = tasks[0]
  if (tasks.length === 1) {
    lines.push(`当前任务：${sole.id} | ${sole.title}`)
    if (sole.acceptance.length > 0) lines.push(`本任务验收：${sole.acceptance.join('；')}`)
    if (sole.scope.length > 0) lines.push(`本任务 scope：${sole.scope.join('、')}`)
  } else {
    lines.push(`并行在途 ${tasks.length} 条：${tasks.map(task => task.id).join('、')}`)
    for (const task of tasks) {
      lines.push(`- ${task.id} | ${task.title} | scope：${task.scope.join('、') || '（未声明）'}`)
    }
  }
  const rejected = tasks
    .map(task => ({ task, last: task.lastAcceptance }))
    .filter(item => item.last !== undefined && !item.last.passed)
  if (reason === 'rejected') {
    for (const { task, last } of rejected) {
      if (last === undefined) continue
      lines.push(`未通过（${task.id}）：${last.reason}`)
      if (last.missing.length > 0) lines.push(`缺：${last.missing.join('、')}`)
    }
    lines.push('下一步：只改本任务 scope 内的真实代码或补齐上述证据，让插件自己跑的探针退出 0；不要为了让检查变绿去删断言或改探针。')
  } else {
    lines.push('下一步：只做当前这一件，改完等督导跑探针与验收，不要同回合派发下一个任务。')
  }
  lines.push('记录与证据路径（需要时再读，不要整段复制进上下文）：')
  const evidenceTasks = tasks.length === 1 ? tasks : tasks.slice(0, 4)
  for (const task of evidenceTasks) {
    lines.push(`- ${task.id} 证据：${evidenceDirOf(task)}；笔记：${notesPathOf(task, runDir)}`)
  }
  lines.push('阻塞或歧义不要提问：按现有证据和合理假设继续；确实阻塞就把原因写进上面的笔记文件后停下。')
  return lines.join('\n')
}

/** 台账状态 → `run.json.phase` 的唯一映射。 */

import type { GuardState, RunMeta } from './schema'

/**
 * 运行期 phase：任务级阻塞也表达成 `blocked`。
 *
 * `tasks.json.status` 仍是唯一真相源；这里只是把同一事实渲染到 `run.json.phase`。
 * `paused` / `completed` 是更强的状态，优先级高于任务级 blocked。
 */
export function phaseOfRunState(state: Pick<GuardState, 'status' | 'tasks'>): RunMeta['phase'] {
  if (state.status === 'completed') return 'completed'
  if (state.status === 'paused') return 'paused'
  if (state.status === 'blocked') return 'blocked'
  if (state.tasks.some(task => task.status === 'BLOCKED')) return 'blocked'
  return 'running'
}

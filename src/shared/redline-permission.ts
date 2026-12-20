/**
 * 本插件请求完全权限预设时**唯一**的写法。
 *
 * 两个交接入口（确认对话框与督导交接 Action Card）都会起一个长任务，而长任务若
 * 反复找人要审批，就会把自己卡停。预设名是宿主拥有的线上取值，所以只在这里写一次：
 * 出现第二个字面量就是「一个事实加一份拷贝」，两个入口漂移正是本模块要消除的缺陷。
 *
 * 纯模块：主/客户两半都会 import，所以不引 `node:*`，也不碰 DOM。
 */

/** 本插件唯一会发送、也唯一会识别的预设取值。 */
export const DANGER_FULL_ACCESS = 'danger-full-access' as const

export type DangerFullAccess = typeof DANGER_FULL_ACCESS

/**
 * 勾选/不勾选在线上分别意味着什么。
 *
 * 勾选 → 该预设；不勾选 → `undefined`（整个键都不发，宿主保留它自己的默认值，
 * 而不是收到一个没人选过的取值）。
 */
export function permissionPresetOf(enabled: boolean): DangerFullAccess | undefined {
  return enabled ? DANGER_FULL_ACCESS : undefined
}

/** 只有线上取值逐字相等才是这个预设，其余一律不算。 */
export function isDangerFullAccess(value: unknown): value is DangerFullAccess {
  return value === DANGER_FULL_ACCESS
}

/**
 * Action Card 的默认值。
 *
 * 这张卡是给无人值守长任务用的启动按钮：不勾就等于第一次写插件自己的台账就要
 * 申请审批，整个运行原地停住。默认打开是有意的产品决定（旧对话框保持它历史上
 * 的一次性迁移「默认关」）。
 */
export const HANDOFF_DANGER_FULL_ACCESS_DEFAULT = true

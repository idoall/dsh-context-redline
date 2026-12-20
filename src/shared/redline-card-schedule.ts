/**
 * 一张卡「什么时候开跑」的唯一契约（`docs/29`）。
 *
 * 三个 half 共用它：卡片 UI 组出 payload，Host 的 `launch` 动词验它，测试用它当 oracle。
 * 这里只做纯计算与校验，不读写会话、记录或文件。
 */

import { z } from 'zod'

/** 卡片的两种开跑方式。`immediate` 必须与今天的路径逐字节一致。 */
export const CARD_SCHEDULE_MODES = ['immediate', 'once'] as const
export type CardScheduleMode = (typeof CARD_SCHEDULE_MODES)[number]

/** 30 天是「一次性排期」的合理上限；更远的排期不是这个功能的场景。 */
export const CARD_SCHEDULE_MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000

/** 太近的时刻没有意义（可能在预检完成前就已过期），按非法处理。 */
export const CARD_SCHEDULE_MIN_LEAD_MS = 30 * 1000

/**
 * `launch` 动词的 payload。
 *
 * `scheduledAt` 是 UTC 瞬时（浏览器按系统时区算出），`label` 是同一时刻的人类可读写法
 * （`2026-12-12 00:30（UTC+08:00）`）——时区换算只发生一次，在浏览器里。
 */
export const cardSchedulePayloadSchema = z
  .object({
    mode: z.enum(CARD_SCHEDULE_MODES),
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
    label: z.string().trim().min(1).max(80).optional(),
  })
  .strict()
  // 「立即执行」必须与今天的请求逐字节同形：多带一个定时字段就是调用方搞错了，
  // 拒绝它，而不是悄悄忽略。
  .superRefine((value, ctx) => {
    if (value.mode === 'immediate' && (value.scheduledAt !== undefined || value.label !== undefined)) {
      ctx.addIssue({ code: 'custom', message: '立即执行不能携带定时字段' })
    }
  })

export type CardSchedulePayload = z.infer<typeof cardSchedulePayloadSchema>

/** 取消排期的动词名；卡片 UI 与 Host 的 verbs 表共用这一个拼写。 */
export const CARD_SCHEDULE_CANCEL_VERB = 'cancel-schedule'

/** 卡片侧的排期状态。它们与 `SUPERVISED_HANDOFF_PHASES` 并列，不替换它。 */
export const CARD_SCHEDULE_PHASES = ['scheduled', 'missed', 'launch-failed', 'cancelled'] as const
export type CardSchedulePhase = (typeof CARD_SCHEDULE_PHASES)[number]

/** 这些 phase 仍需要 DSH 交出控件（取消 / 立即执行）；`cancelled` 与 `launched` 不再交。 */
export const CARD_SCHEDULE_OPEN_PHASES = ['scheduled', 'missed', 'launch-failed'] as const

/** 一条待执行记录 / 一次排期决定的展示字段。 */
export interface CardScheduleDecisionData {
  /** 记录身份；取消与补做都靠它定位。 */
  readonly scheduleId: string
  /** UTC ISO 瞬时。 */
  readonly scheduledAt: string
  /** 已格式化的本地写法，直接上屏。 */
  readonly label: string
}

/**
 * 校验一次排期请求，返回人话原因或 null。
 *
 * @param payload - 已通过 {@link cardSchedulePayloadSchema} 的 payload。
 * @param now - 当前时刻（毫秒），测试可注入。
 */
export function cardScheduleProblemOf(payload: CardSchedulePayload, now: number = Date.now()): string | null {
  if (payload.mode === 'immediate') return null
  if (payload.scheduledAt === undefined || payload.label === undefined) return '定时执行缺少时间'
  const at = Date.parse(payload.scheduledAt)
  if (!Number.isFinite(at)) return '时间无法解析'
  if (at - now < CARD_SCHEDULE_MIN_LEAD_MS) return '该时间已过去，请改用「立即执行」'
  if (at - now > CARD_SCHEDULE_MAX_AHEAD_MS) return '最多只能排到 30 天以内'
  return null
}

/** 人类可读的剩余等待，用于卡片上的小字；不参与任何判定。 */
export function scheduleLeadTextOf(scheduledAt: string, now: number = Date.now()): string {
  const left = Date.parse(scheduledAt) - now
  if (!Number.isFinite(left) || left <= 0) return ''
  const minutes = Math.round(left / 60000)
  if (minutes < 60) return `${String(minutes)} 分钟后`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${String(hours)} 小时后`
  return `${String(Math.round(hours / 24))} 天后`
}

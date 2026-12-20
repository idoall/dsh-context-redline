/**
 * 卡片排期在浏览器这一侧的换算（`docs/29` R2 / R4）。
 *
 * 这个文件只负责一件事，也必须是**唯一**做这件事的地方：把人在日期 / 时间框里选的
 * **本地墙钟**换成两样东西 —— `launch` 需要的 UTC 瞬时，和上屏 / 入库的 label
 * （`2026-12-13 00:30（UTC+08:00）`）。时区换算只发生一次，就在这里。
 *
 * 判定（过去 / 超 30 天 / 已被占用）不在这里：那是共享函数 `cardScheduleProblemOf` 的
 * 唯一职责。这里只把输入变成「可被判定的 payload」，不重复任何阈值。
 */

import { CARD_SCHEDULE_MAX_AHEAD_MS } from '../shared/redline-card-schedule'

/** 两个输入框的原样取值：`YYYY-MM-DD` 与 `HH:mm`。 */
export interface CardScheduleDraft {
  readonly date: string
  readonly time: string
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** `YYYY-MM-DD`（本地时区）：`<input type="date">` 的取值与 min / max 格式。 */
export function localDateTextOf(at: Date): string {
  return `${String(at.getFullYear())}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`
}

/**
 * 本地墙钟 → 瞬时；任一字段缺失或越界一律 `null`（不猜一个替代时刻）。
 *
 * `Date` 会把越界日期**静默滚动**（2 月 31 日 → 3 月 3 日），所以构造完再回读一遍：
 * 滚动过就说明人给的不是一个真实时刻，宁可不排期，也不替他改日期。
 */
export function scheduleInstantOf(draft: CardScheduleDraft): Date | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.date)
  const time = /^(\d{2}):(\d{2})$/.exec(draft.time)
  if (date === null || time === null) return null
  const year = Number(date[1])
  const month = Number(date[2])
  const day = Number(date[3])
  const hour = Number(time[1])
  const minute = Number(time[2])
  // `new Date(50, ...)` 会把两位数年份映射到 1900 年代：明确拒绝，不悄悄改写。
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59) return null
  const at = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) return null
  if (at.getHours() !== hour || at.getMinutes() !== minute) return null
  return at
}

/** `UTC+08:00` / `UTC-05:00` / `UTC+00:00`：按**该时刻**的偏移，夏令时才算得对。 */
export function utcOffsetTextOf(at: Date): string {
  const minutes = -at.getTimezoneOffset()
  const abs = Math.abs(minutes)
  return `UTC${minutes < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/** `YYYY-MM-DD HH:mm`（本地墙钟），label 的前半段。 */
export function localStampTextOf(at: Date): string {
  return `${localDateTextOf(at)} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

/** `docs/29` R2 的 label：`2026-12-13 00:30（UTC+08:00）`。 */
export function scheduleLabelOfDate(at: Date): string {
  return `${localStampTextOf(at)}（${utcOffsetTextOf(at)}）`
}

/**
 * 系统时区名（`Asia/Shanghai` 这类）。`Intl` 读不到时给空串：
 * 那一行就只显示偏移 —— 宁可少一个名字，也不编一个。
 */
export function scheduleTimeZoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return ''
  }
}

/**
 * 日期输入的 min / max：今天与今天 + 30 天（**本地日期**）。
 *
 * 30 天这个数只从共享常量来；它的精确判定（含时刻）仍归 `cardScheduleProblemOf`，
 * 这里只是让浏览器先把明显越界的日期灰掉。
 */
export function scheduleBoundsOf(now: number = Date.now()): { min: string; max: string } {
  return {
    min: localDateTextOf(new Date(now)),
    max: localDateTextOf(new Date(now + CARD_SCHEDULE_MAX_AHEAD_MS)),
  }
}

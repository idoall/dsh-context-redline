import { describe, expect, it } from 'vitest'
import {
  CARD_SCHEDULE_MAX_AHEAD_MS,
  CARD_SCHEDULE_PHASES,
  cardSchedulePayloadSchema,
  cardScheduleProblemOf,
  scheduleLeadTextOf,
} from '../../src/shared/redline-card-schedule.ts'

const NOW = Date.parse('2026-12-11T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

describe('card schedule payload', () => {
  it('accepts an immediate launch with no time at all', () => {
    const parsed = cardSchedulePayloadSchema.parse({ mode: 'immediate' })
    expect(cardScheduleProblemOf(parsed, NOW)).toBeNull()
  })

  it('accepts a one-shot time inside the window', () => {
    const parsed = cardSchedulePayloadSchema.parse({
      mode: 'once',
      scheduledAt: iso(NOW + 60 * 60 * 1000),
      label: '2026-12-11 19:00（UTC+08:00）',
    })
    expect(cardScheduleProblemOf(parsed, NOW)).toBeNull()
  })

  it('refuses a time that is already past', () => {
    const parsed = cardSchedulePayloadSchema.parse({
      mode: 'once',
      scheduledAt: iso(NOW - 1000),
      label: '2026-12-11 17:59（UTC+08:00）',
    })
    expect(cardScheduleProblemOf(parsed, NOW)).toBe('该时间已过去，请改用「立即执行」')
  })

  it('refuses a time more than 30 days out', () => {
    const parsed = cardSchedulePayloadSchema.parse({
      mode: 'once',
      scheduledAt: iso(NOW + CARD_SCHEDULE_MAX_AHEAD_MS + 1000),
      label: '2027-01-11 00:00（UTC+08:00）',
    })
    expect(cardScheduleProblemOf(parsed, NOW)).toBe('最多只能排到 30 天以内')
  })

  it('refuses a one-shot request without a time or without a label', () => {
    const a = cardSchedulePayloadSchema.parse({ mode: 'once', scheduledAt: iso(NOW + 3600_000) })
    const b = cardSchedulePayloadSchema.parse({ mode: 'once', label: '2026-12-11 19:00（UTC+08:00）' })
    expect(cardScheduleProblemOf(a, NOW)).toBe('定时执行缺少时间')
    expect(cardScheduleProblemOf(b, NOW)).toBe('定时执行缺少时间')
  })

  it('rejects unknown keys rather than ignoring them', () => {
    expect(() => cardSchedulePayloadSchema.parse({ mode: 'immediate', scheduledAt: iso(NOW) })).toThrow()
    expect(() => cardSchedulePayloadSchema.parse({ mode: 'later' })).toThrow()
  })
})

describe('card schedule phases', () => {
  it('keeps the scheduled family separate from the launch family', () => {
    expect([...CARD_SCHEDULE_PHASES]).toEqual(['scheduled', 'missed', 'launch-failed', 'cancelled'])
  })
})

describe('lead text', () => {
  it('says minutes, hours or days and nothing when the time has passed', () => {
    expect(scheduleLeadTextOf(iso(NOW + 30 * 60_000), NOW)).toBe('30 分钟后')
    expect(scheduleLeadTextOf(iso(NOW + 5 * 3600_000), NOW)).toBe('5 小时后')
    expect(scheduleLeadTextOf(iso(NOW + 3 * 86_400_000), NOW)).toBe('3 天后')
    expect(scheduleLeadTextOf(iso(NOW - 1), NOW)).toBe('')
  })
})

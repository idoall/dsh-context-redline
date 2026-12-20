/**
 * 一次性排期的记录存储（`docs/29` §三）。
 *
 * 一条待执行记录 = 插件数据目录里的一个 JSON 文件：
 *
 *     <dshHome>/dsh-context-redline/card-schedules/<scheduleId>.json
 *
 * 三条不变量：
 *
 *   1. **记录只装卡片正文与点击选择，绝不装会话内容。** 会话日志是只追加的，
 *      这条记录是「人已经确认过的那张卡 + 那一刻的选择」，不是历史。
 *   2. **原子写。** 临时文件 + fsync + rename，读者永远看不到半个 JSON；同一目录
 *      的写入串行化，两个调度器不会互相覆盖。
 *   3. **坏文件不是空表。** 读不懂的记录抛结构化错误，绝不静默当成「没有排期」——
 *      那会让一张已经排期的卡在下一次启动后凭空消失。
 *
 * 记录的 id 同时是文件名，所以它必须是 `sched-<uuid>`：`../x`、`/abs`、`''`
 * 一律拒绝，任何写入都不可能跑出这个目录。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { REDLINE_DATA_DIR_NAME } from '../shared/redline-paths'
import {
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
} from '../shared/redline-action-card'

/** 记录形状的版本；只在字段变化时加一。 */
export const CARD_SCHEDULE_STORE_VERSION = 1

/** 插件数据目录下的子目录名。 */
export const CARD_SCHEDULE_DIR_NAME = 'card-schedules'

/**
 * 内部状态（不是卡片 phase）。
 *
 * `pending → firing → fired | failed`，`pending → missed | cancelled`；
 * 遗留的 `firing` 就是 R11 的补做对象。
 */
export const CARD_SCHEDULE_STATES = ['pending', 'firing', 'fired', 'failed', 'missed', 'cancelled'] as const
export type CardScheduleState = (typeof CARD_SCHEDULE_STATES)[number]

const ALLOWED_TRANSITIONS: Readonly<Record<CardScheduleState, readonly CardScheduleState[]>> = {
  // `pending → failed` 必须合法：源会话激活失败发生在 claim 之前，记录仍是 pending，
  // 落不到 failed 就会被每一次 arm/tick 重新当成「到点未执行」，变成 0ms 死循环。
  pending: ['firing', 'failed', 'missed', 'cancelled'],
  firing: ['firing', 'fired', 'failed', 'missed'],
  fired: [],
  failed: [],
  missed: [],
  cancelled: [],
}

/** 一次引入来源的指纹，与卡片预检同形（F33）。 */
export const carryInDigestSchema = z.object({
  taskId: z.string().trim().min(1),
  from: z.string().trim().min(1),
  path: z.string().trim().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()
export type CarryInDigestRecord = z.infer<typeof carryInDigestSchema>

const SCHEDULE_ID = /^sched-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** 排期时一次定死的东西：卡片正文、点击选择、两个指纹、引入证明。 */
export const frozenCardLaunchSchema = z.object({
  details: supervisedHandoffDetailsSchema,
  payload: supervisedHandoffPayloadSchema,
  snapshotFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  carryInDigests: z.array(carryInDigestSchema).max(200),
  /**
   * 体检报告原样冻结（docs/30）。
   *
   * 形状判定只有一份：shared/redline-exam 的 examReportOf。这里用 unknown 而不是
   * zod 再写一份 8 项结构——那就是第二份判据；读回时由 examReportOf 严格校验，
   * 读不懂 = 没带（宿主拒绝、文案说人话），绝不补齐、绝不猜等级。
   *
   * 缺省 = 这一版之前排的期：到点仍会发车请求，但因为没有报告而被宿主拒绝——
   * 这正是 fail-closed 的落点，用户重新点一次发车即可拿到新报告。
   */
  exam: z.unknown().optional(),
}).strict()
export type FrozenCardLaunch = z.infer<typeof frozenCardLaunchSchema>

/** 一整条记录（`docs/29` §三 冻结清单）。 */
export const cardScheduleRecordSchema = z.object({
  version: z.literal(CARD_SCHEDULE_STORE_VERSION),
  scheduleId: z.string().regex(SCHEDULE_ID),
  state: z.enum(CARD_SCHEDULE_STATES),
  /** UTC ISO 瞬时；到点判定的唯一依据。 */
  scheduledAt: z.iso.datetime({ offset: true }),
  /** 已格式化的本地写法（`2026-12-12 00:30（UTC+08:00）`），仅展示。 */
  label: z.string().trim().min(1).max(80),
  sourceSessionId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1),
  cwd: z.string().trim().min(1),
  cardId: z.string().trim().min(1),
  /** 第几次发车（`docs/26` §十九）：与卡片决策里的 attempt 同一个数字。 */
  attempt: z.number().int().min(1),
  frozen: frozenCardLaunchSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /**
   * The supervisor run this record already asked for.
   *
   * 一发车就冻结：崩溃之后的重试必须**同一个** run（R11），否则会多出一个台账目录，
   * worktree 模式还会多出一棵检出树。没有这个字段 = 这次还从没走到 `guard.prepare`。
   */
  runId: z.string().trim().min(1).max(50).optional(),
  firedAt: z.number().int().nonnegative().optional(),
  error: z.string().max(2000).optional(),
}).strict()
export type CardScheduleRecord = z.infer<typeof cardScheduleRecordSchema>

export type CardScheduleStoreErrorCode =
  | 'unsafe-schedule-id'
  | 'corrupt'
  | 'schema'
  | 'state'
  | 'conflict'
  | 'io'
  | 'unavailable'

export class CardScheduleStoreError extends Error {
  constructor(readonly code: CardScheduleStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CardScheduleStoreError'
  }
}

export interface CardScheduleStoreContext {
  get(name: string): unknown
}

export interface CardScheduleCreateInput {
  readonly scheduledAt: string
  readonly label: string
  readonly sourceSessionId: string
  readonly workspaceId: string
  readonly cwd: string
  readonly cardId: string
  readonly attempt: number
  readonly frozen: FrozenCardLaunch
  /** 只在测试里注入；默认 `Date.now()`。 */
  readonly now?: number
}

export interface CardSchedulePatch {
  readonly state?: CardScheduleState
  /** Freeze the run `guard.prepare` minted, so a retry reuses it (R11). */
  readonly runId?: string
  readonly firedAt?: number
  readonly error?: string
  readonly updatedAt?: number
}

export interface CardScheduleStore {
  readonly directory: string
  create(input: CardScheduleCreateInput): Promise<CardScheduleRecord>
  read(scheduleId: string): Promise<CardScheduleRecord | null>
  /** Every readable record, earliest `scheduledAt` first. */
  list(): Promise<readonly CardScheduleRecord[]>
  update(scheduleId: string, patch: CardSchedulePatch): Promise<CardScheduleRecord>
  remove(scheduleId: string): Promise<boolean>
  /**
   * Delete EVERY open record of one card and return their ids.
   *
   * 取消按「卡片」而不是按「记录」：同一张卡只要还有一条待执行记录，到点就会开，
   * 所以取消必须把这条卡的全部未决记录一起删掉（同一条锁里完成）。
   */
  removeOpen(filter: { readonly cardId: string; readonly sourceSessionId: string }): Promise<readonly string[]>
}

type HomePath = (...segments: string[]) => string

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT'
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Temp file in the SAME directory, then rename: a reader never sees a partial record. */
async function writeFileAtomic(target: string, data: string): Promise<void> {
  const dir = dirname(target)
  const temp = join(dir, '.' + String(process.pid) + '.' + randomUUID() + '.tmp')
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(temp, data, 'utf8')
    await syncPath(temp)
    await rename(temp, target)
    await syncPath(dir)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw new CardScheduleStoreError('io', 'failed to write the card schedule ' + basename(target), { cause: error })
  }
}

/** Serializes writes to ONE directory; a rejected task does not poison the chain. */
class SerialLock {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release: () => void = () => {}
    this.tail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }
}

const LOCKS = new Map<string, SerialLock>()

function lockFor(directory: string): SerialLock {
  const existing = LOCKS.get(directory)
  if (existing !== undefined) return existing
  const created = new SerialLock()
  LOCKS.set(directory, created)
  return created
}

function serialize(record: CardScheduleRecord): string {
  return JSON.stringify(record, null, 2) + '\n'
}

function parseRecord(raw: string, expectedId: string): CardScheduleRecord {
  if (raw.trim() === '') throw new CardScheduleStoreError('corrupt', 'card schedule file is empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new CardScheduleStoreError('corrupt', 'card schedule file is not valid JSON', { cause: error })
  }
  const validated = cardScheduleRecordSchema.safeParse(parsed)
  if (!validated.success) {
    throw new CardScheduleStoreError('schema', 'card schedule file does not match the frozen shape: '
      + validated.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '))
  }
  if (validated.data.scheduleId !== expectedId) {
    throw new CardScheduleStoreError('corrupt', 'card schedule file names another record')
  }
  return validated.data
}

/**
 * Open the record store for this host context.
 *
 * @param ctx - a context whose `dshHomePath` exposes the harness home.
 */
export function createCardScheduleStore(ctx: CardScheduleStoreContext): CardScheduleStore {
  const homePath: unknown = ctx.get('dshHomePath')
  if (typeof homePath !== 'function') throw new CardScheduleStoreError('unavailable', 'the harness home is not available')
  let directory: string
  try {
    directory = join((homePath as HomePath)(REDLINE_DATA_DIR_NAME), CARD_SCHEDULE_DIR_NAME)
  } catch (error) {
    throw new CardScheduleStoreError('unavailable', 'the harness home is not available', { cause: error })
  }

  const targetOf = (scheduleId: string): string => {
    if (!SCHEDULE_ID.test(scheduleId)) {
      throw new CardScheduleStoreError('unsafe-schedule-id', 'not a card schedule id: ' + scheduleId)
    }
    const name = scheduleId + '.json'
    const target = join(directory, name)
    if (dirname(target) !== directory || basename(target) !== name) {
      throw new CardScheduleStoreError('unsafe-schedule-id', 'schedule path escapes the record directory')
    }
    return target
  }

  const readRecord = async (scheduleId: string): Promise<CardScheduleRecord | null> => {
    const target = targetOf(scheduleId)
    let raw: string
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (isMissing(error)) return null
      throw new CardScheduleStoreError('io', 'failed to read the card schedule ' + scheduleId, { cause: error })
    }
    return parseRecord(raw, scheduleId)
  }

  const createRecord = async (input: CardScheduleCreateInput): Promise<CardScheduleRecord> => {
    const at = typeof input.now === 'number' ? input.now : Date.now()
    const record: CardScheduleRecord = {
      version: CARD_SCHEDULE_STORE_VERSION,
      scheduleId: 'sched-' + randomUUID(),
      state: 'pending',
      scheduledAt: input.scheduledAt,
      label: input.label,
      sourceSessionId: input.sourceSessionId,
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      cardId: input.cardId,
      attempt: input.attempt,
      frozen: {
        details: input.frozen.details,
        payload: input.frozen.payload,
        snapshotFingerprint: input.frozen.snapshotFingerprint,
        requestFingerprint: input.frozen.requestFingerprint,
        carryInDigests: [...input.frozen.carryInDigests],
        // 体检报告必须真的落进记录：只写进类型、不写进这个对象，到点就只剩
        // 「这张卡还没体检」。缺省 = 调用方没跑过体检（老调用），记录照写。
        ...(input.frozen.exam === undefined ? {} : { exam: input.frozen.exam }),
      },
      createdAt: at,
      updatedAt: at,
    }
    const validated = cardScheduleRecordSchema.safeParse(record)
    if (!validated.success) {
      throw new CardScheduleStoreError('schema', 'refusing to write an unfrozen card schedule: '
        + validated.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '))
    }
    const target = targetOf(record.scheduleId)
    await lockFor(directory).run(async () => {
      // The id is minted here and never reused; an existing file means a collision,
      // and overwriting it would silently replace someone else's schedule.
      const existing = await readRecord(record.scheduleId).catch(() => null)
      if (existing !== null) throw new CardScheduleStoreError('io', 'card schedule id collision: ' + record.scheduleId)
      const open = (await listRecordsLocked()).find(candidate => candidate.cardId === record.cardId
        && candidate.sourceSessionId === record.sourceSessionId
        && (candidate.state === 'pending' || candidate.state === 'firing'))
      if (open !== undefined) {
        throw new CardScheduleStoreError('conflict', '这张卡已经排期到 ' + open.label + '；请先取消排期，再重新设定时间')
      }
      // R5 inside the lock: one card owns at most ONE open record. The card's own
      // pre-check is a fast path only — two concurrent clicks both pass it, and
      // without this the loser would leave a second pending record that fires.
      await writeFileAtomic(target, serialize(validated.data))
    })
    return validated.data
  }

  const updateRecord = async (scheduleId: string, patch: CardSchedulePatch): Promise<CardScheduleRecord> => {
    const target = targetOf(scheduleId)
    return await lockFor(directory).run(async (): Promise<CardScheduleRecord> => {
      const current = await readRecord(scheduleId)
      if (current === null) throw new CardScheduleStoreError('io', 'no card schedule ' + scheduleId)
      if (patch.state !== undefined && patch.state !== current.state
        && !ALLOWED_TRANSITIONS[current.state].includes(patch.state)) {
        throw new CardScheduleStoreError('state', 'illegal card schedule transition ' + current.state + ' -> ' + patch.state)
      }
      const next = cardScheduleRecordSchema.parse({
        ...current,
        ...(patch.state === undefined ? {} : { state: patch.state }),
        ...(patch.runId === undefined ? {} : { runId: patch.runId }),
        ...(patch.firedAt === undefined ? {} : { firedAt: patch.firedAt }),
        ...(patch.error === undefined ? {} : { error: patch.error }),
        updatedAt: patch.updatedAt ?? Date.now(),
      })
      await writeFileAtomic(target, serialize(next))
      return next
    })
  }

  const removeRecord = async (scheduleId: string): Promise<boolean> => {
    const target = targetOf(scheduleId)
    return await lockFor(directory).run(async (): Promise<boolean> => {
      try {
        await rm(target)
        await syncPath(directory).catch(() => undefined)
        return true
      } catch (error) {
        if (isMissing(error)) return false
        throw new CardScheduleStoreError('io', 'failed to delete the card schedule ' + scheduleId, { cause: error })
      }
    })
  }

  const listRecordsLocked = async (): Promise<readonly CardScheduleRecord[]> => {
    let entries: string[]
    try {
      entries = await readdir(directory)
    } catch (error) {
      if (isMissing(error)) return []
      throw new CardScheduleStoreError('io', 'failed to list the card schedules', { cause: error })
    }
    const records: CardScheduleRecord[] = []
    for (const entry of entries.sort()) {
      // Our own temp files and foreign names are not records.
      if (!entry.endsWith('.json')) continue
      const scheduleId = entry.slice(0, -'.json'.length)
      if (!SCHEDULE_ID.test(scheduleId)) continue
      records.push(await readRecord(scheduleId) as CardScheduleRecord)
    }
    return records.sort((left, right) => Date.parse(left.scheduledAt) - Date.parse(right.scheduledAt))
  }

  /** Reads do not queue behind a writer, so a slow `create` never blocks a tick. */
  const listRecords = listRecordsLocked

  const removeOpenRecords = async (
    filter: { readonly cardId: string; readonly sourceSessionId: string },
  ): Promise<readonly string[]> => await lockFor(directory).run(async (): Promise<readonly string[]> => {
    const open = (await listRecordsLocked()).filter(record => record.cardId === filter.cardId
      && record.sourceSessionId === filter.sourceSessionId
      && (record.state === 'pending' || record.state === 'firing'))
    const removed: string[] = []
    for (const record of open) {
      try {
        await rm(targetOf(record.scheduleId))
        removed.push(record.scheduleId)
      } catch (error) {
        if (!isMissing(error)) {
          throw new CardScheduleStoreError('io', 'failed to delete the card schedule ' + record.scheduleId, { cause: error })
        }
      }
    }
    if (removed.length > 0) await syncPath(directory).catch(() => undefined)
    return removed
  })

  return {
    directory,
    create: createRecord,
    read: readRecord,
    list: listRecords,
    update: updateRecord,
    remove: removeRecord,
    removeOpen: removeOpenRecords,
  }
}

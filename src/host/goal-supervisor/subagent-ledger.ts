/**
 * 子代理台账（`tasks.json` 的 `subagents`）：谁被派出去、去干什么、结果是什么。
 *
 * 这个模块只做纯函数：输入是当前列表和一条事实，输出是新的列表（没有变化就返回
 * `null`，调用方据此跳过写盘）。落盘仍然只经 `GuardStore`，`state.jsonl` 只追加。
 *
 * 三条取舍：
 *   - 名字只认宿主报的（`subagent/catalog.name`，或派发结果里的 `started subagent <name>`）；
 *     宿主没说名字就不建条目，绝不按派发顺序猜一个。
 *   - 用途取宿主自己带的 `label`（就是派发时的 `description`）；没有就写「未回传」。
 *   - 结论只取子会话的收口正文（`subagent-settled` 通知里的 closing message）；没有就
 *     不写这个字段，渲染时说「未回传」，不编一句结论。
 */

import type { GuardState, SupervisorSubagent } from './schema'

/** 宿主没回传某个字段时，台账里的原话。 */
export const SUBAGENT_PURPOSE_UNREPORTED = '未回传'
/**
 * 台账里最多保留多少条子代理记录。
 *
 * 长跑会派出上百个子会话；`tasks.json` 是唯一真相源，不能被一份历史清单撑爆。超过上限
 * 时先丢最老的 settled/disposed 记录，全都是 running 时才丢最老的一条 —— 运行中的事实
 * 比历史更值钱，但也没有无限保留的道理。
 */
export const SUBAGENT_LEDGER_LIMIT = 64
/** 用途（派发时的 description）最多保留多少字符。 */
export const SUBAGENT_PURPOSE_MAX_CHARS = 200
const CONCLUSION_MAX_CHARS = 800
const EVIDENCE_MAX_PATHS = 10
const EVIDENCE_PATH_MAX_CHARS = 240
/** 会话 id 的合理上限（宿主 id 是短的；超长的一律截断，别让台账被一个坏字段撑大）。 */
const SESSION_ID_MAX_CHARS = 120

/** 截断一条要进台账的文本；空串归一成 undefined，让调用方不写空字段。 */
export function boundedText(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined
  const text = raw.trim()
  if (text === '') return undefined
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** 台账里的子代理列表；旧台账没有这个字段，读成空数组。 */
export function subagentsOf(state: Pick<GuardState, 'subagents'>): readonly SupervisorSubagent[] {
  return state.subagents ?? []
}

/** 摘要要的两个数：条数，以及有没有子代理是被销毁的（不是正常收口的）。 */
export function subagentStatsOf(state: Pick<GuardState, 'subagents'>): { readonly count: number; readonly disposed: boolean } {
  const list = subagentsOf(state)
  return { count: list.length, disposed: list.some(item => item.status === 'disposed') }
}

/** 一条“派发/仍在运行”的事实。 */
export interface SubagentRunningWrite {
  readonly name: string
  readonly purpose: string
  readonly at: number
  readonly sessionId?: string
}

function lastRunningIndexOf(list: readonly SupervisorSubagent[], name: string): number {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (item.name === name && item.status === 'running') return index
  }
  return -1
}

function lastIndexOf(list: readonly SupervisorSubagent[], predicate: (item: SupervisorSubagent) => boolean): number {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (predicate(item)) return index
  }
  return -1
}

/** 超出上限时丢最老的已收口记录；都能跑就丢最老的一条。 */
function capped(list: readonly SupervisorSubagent[]): readonly SupervisorSubagent[] {
  if (list.length <= SUBAGENT_LEDGER_LIMIT) return list
  const next = [...list]
  while (next.length > SUBAGENT_LEDGER_LIMIT) {
    const settled = next.findIndex(item => item.status !== 'running')
    next.splice(settled >= 0 ? settled : 0, 1)
  }
  return next
}

/**
 * 记一次派发（或同一名字的续派）。
 *
 * 同名且仍在运行 → 只补 `purpose` / `sessionId`，绝不重置 `startedAt`：
 * `subagent/catalog`、工具返回、续跑消息都会重复报到同一个子会话。
 * 同名但已经收口 → 追加一条新记录，历史是事实，不覆盖。
 */
export function recordSubagentRunning(
  list: readonly SupervisorSubagent[],
  write: SubagentRunningWrite,
): readonly SupervisorSubagent[] | null {
  const name = write.name.trim()
  if (name === '') return null
  const purpose = boundedText(write.purpose, SUBAGENT_PURPOSE_MAX_CHARS) ?? SUBAGENT_PURPOSE_UNREPORTED
  const sessionId = boundedText(write.sessionId, SESSION_ID_MAX_CHARS)
  const index = lastRunningIndexOf(list, name)
  if (index >= 0) {
    const current = list[index]
    const nextPurpose = current.purpose === SUBAGENT_PURPOSE_UNREPORTED && purpose !== SUBAGENT_PURPOSE_UNREPORTED
      ? purpose
      : current.purpose
    const nextSessionId = current.sessionId ?? sessionId
    if (nextPurpose === current.purpose && nextSessionId === current.sessionId) return null
    const next = [...list]
    next[index] = {
      ...current,
      purpose: nextPurpose,
      ...(nextSessionId === undefined ? {} : { sessionId: nextSessionId }),
    }
    return next
  }
  const entry: SupervisorSubagent = {
    name,
    purpose,
    status: 'running',
    startedAt: write.at,
    ...(sessionId === undefined ? {} : { sessionId }),
  }
  return capped([...list, entry])
}

/** 一条“收口”的事实。 */
export interface SubagentSettleWrite {
  readonly at: number
  readonly sessionId?: string
  readonly name?: string
  /** 子会话的收口正文；取不到就省略，绝不编。 */
  readonly conclusion?: string
  /** 宿主报告的结束原因（`source.stopReason`），只抄不解释。 */
  readonly stopReason?: string
}

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  if (left.length !== right.length) return false
  return left.every((item, index) => item === right[index])
}

/**
 * 收口：把一条 running 记录改成 settled，并保留子会话回传的结论与证据路径。
 *
 * 认领顺序是会话 id 优先、名字其次：一个 killer 重启后名字可能被重复使用，id 不会。
 * 找不到任何一条记录就返回 `null` —— 插件没见过的子代理不补造。
 */
export function recordSubagentSettled(
  list: readonly SupervisorSubagent[],
  write: SubagentSettleWrite,
): readonly SupervisorSubagent[] | null {
  const sessionId = boundedText(write.sessionId, SESSION_ID_MAX_CHARS)
  const name = boundedText(write.name, SUBAGENT_PURPOSE_MAX_CHARS)
  // 会话 id 优先；宿主的收口通知里也带着名字，id 还没被 catalog 记上时按名字兜底。
  // 两者都是宿主自己报的事实，不是插件猜的。
  let index = sessionId === undefined ? -1 : lastIndexOf(list, item => item.sessionId === sessionId)
  if (index < 0 && name !== undefined) index = lastIndexOf(list, item => item.name === name)
  if (index < 0) return null
  const current = list[index]
  const conclusion = boundedText(write.conclusion, CONCLUSION_MAX_CHARS) ?? current.conclusion
  const evidencePaths = current.evidencePaths !== undefined && current.evidencePaths.length > 0
    ? current.evidencePaths
    : (conclusion === undefined ? [] : evidencePathsOf(conclusion))
  const stopReason = boundedText(write.stopReason, SUBAGENT_PURPOSE_MAX_CHARS) ?? current.stopReason
  const endedAt = current.endedAt ?? write.at
  const unchanged = current.status === 'settled'
    && current.conclusion === conclusion
    && sameList(current.evidencePaths, evidencePaths.length === 0 ? undefined : evidencePaths)
    && current.stopReason === stopReason
  if (unchanged) return null
  const next = [...list]
  next[index] = {
    ...current,
    status: 'settled',
    endedAt,
    ...(conclusion === undefined ? {} : { conclusion }),
    ...(evidencePaths.length === 0 ? {} : { evidencePaths }),
    ...(stopReason === undefined ? {} : { stopReason }),
  }
  return next
}

/** 一条“被销毁”的事实：只认会话 id。 */
export interface SubagentDisposeWrite {
  readonly sessionId: string
  readonly at: number
}

/**
 * 进程内 disposed：仍在 running 的那条改成 disposed。
 *
 * 已经 settled 的不降级：子会话先正常收口、之后宿主再回收它的 agent，是第一件事实，
 * 不是“被杀掉”。找不到记录同样返回 `null`。
 */
export function recordSubagentDisposed(
  list: readonly SupervisorSubagent[],
  write: SubagentDisposeWrite,
): readonly SupervisorSubagent[] | null {
  const sessionId = write.sessionId.trim()
  if (sessionId === '') return null
  const index = lastIndexOf(list, item => item.sessionId === sessionId)
  if (index < 0) return null
  const current = list[index]
  if (current.status !== 'running') return null
  const next = [...list]
  next[index] = { ...current, status: 'disposed', endedAt: write.at }
  return next
}

/**
 * 从一段文本里抽证据路径：只认绝对路径和 `evidence/` 开头的相对路径。
 *
 * 这是**抽取**不是**生成**：路径必须真的出现在子会话回传的正文里，插件既不补全也不
 * 验证它是否存在（存在性属于验收，不属于台账）。
 */
const EVIDENCE_PATH_TOKEN = /(?:^|[\s（(【「"'`：:,，。；;])((?:\/|evidence\/)[^\s"'`（）()【】「」<>,，。；;：]+)/gu

export function evidencePathsOf(text: string): readonly string[] {
  const paths: string[] = []
  for (const match of text.matchAll(EVIDENCE_PATH_TOKEN)) {
    const raw = match[1]
    const candidate = raw.replace(/[.,;:、）)】」]+$/u, '')
    if (candidate === '' || candidate.length > EVIDENCE_PATH_MAX_CHARS) continue
    if (paths.includes(candidate)) continue
    paths.push(candidate)
    if (paths.length >= EVIDENCE_MAX_PATHS) break
  }
  return paths
}

/** 宿主收口通知里的固定句式；它们不是子会话的结论。 */
const CLOSING_MARKERS = new Set([
  'Its closing message:',
  'It left no closing message.',
  'It sent you a message just before finishing, so its closing message is omitted.',
])

/**
 * 从 `subagent-settled` 通知的内容块里取子会话的正文。
 *
 * 宿主把第一块留给自己的收口摘要（“Background subagent X finished…”），后面才是
 * closing message；没有正文时返回 undefined，台账据此说「未回传」。
 */
export function subagentClosingOf(content: readonly unknown[]): string | undefined {
  const texts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as { readonly text?: unknown }).text
    if (typeof text === 'string') texts.push(text)
  }
  const body = texts
    .slice(1)
    .filter(text => !CLOSING_MARKERS.has(text.trim()))
    .filter(text => !text.trim().startsWith('Structured result:'))
  return boundedText(body.join('\n'), CONCLUSION_MAX_CHARS)
}

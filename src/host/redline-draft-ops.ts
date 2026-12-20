/**
 * The draft-side redline ops: `turnState`, `node.read`, `draft.list`,
 * `draft.update`, `draft.drop`, `draft.exclude`.
 *
 * PURE MOVE out of `src/host/redline-channel.ts` (v4.4 split, T2): every
 * declaration below is byte-identical with the one it replaced, so behaviour is
 * unchanged. Dependencies run strictly one way — this module imports
 * `./redline-domain` and shared/external modules, NEVER `./redline-channel` and
 * never another op module.
 *
 * The hard constraint documented in the channel still holds here: the `draft.*`
 * ops write ONE json file under our data directory and NOTHING else (`docs/11`
 * D15), and `draft.exclude` is a local mark, not a platform delete (`docs/11`
 * D65).
 */
import {
  fail,
  gateClassOf,
  onCurrentSurface,
  readTable,
  resolveEvent,
  rowOf,
  seqArgOf,
  sessionIdOf,
  turnStateOfSession,
  withSessionLock,
  writeTable,
  type RedlineOpHandler,
} from './redline-domain'
import { ability } from '../shared/redline-ability'
import {
  checkChange,
  dropEdit,
  isDeleted,
  putDeleted,
  putEdit,
  unmarkDeleted,
  type LocalEdit,
  type SurfaceRowText,
} from '../shared/redline-drafts'
import { REDLINE_ERROR } from '../shared/redline-errors'
import { redlineOk } from '../shared/redline-route'
import { fullReasoningOf, fullTextOf, isErrorOf, typeOf } from '../redline/inspect'

/**
 * Whether the panel may edit this session at all, and if not, why in machine terms.
 * The client shows the demo's sentence and disables `保存` BEFORE any round trip.
 */
export const readTurnState: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  return redlineOk(await turnStateOfSession(ctx, sessionId))
}

/** One row's full content. The editor's only prefill source. */
export const readRow: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const event = await resolveEvent(ctx, sessionId, seq)
  if (!event.ok) return event
  return redlineOk(rowOf(seq, event.value))
}

/** The local edits of one session. */
export const listDrafts: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  return await readTable(ctx, sessionId)
}

/**
 * Save one row's local edit. Overwrites (one row, one edit), refuses an empty or
 * unchanged submission, and writes ONLY our own file.
 */
export const updateDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const edit = call.edit
  if (edit === null || typeof edit !== 'object' || Array.isArray(edit)) return fail(REDLINE_ERROR.badRequest)
  const bag = edit as { text?: unknown; reasoning?: unknown; isError?: unknown; cat?: unknown; name?: unknown }
  if (typeof bag.text !== 'string') return fail(REDLINE_ERROR.badRequest)
  if (bag.reasoning !== undefined && typeof bag.reasoning !== 'string') return fail(REDLINE_ERROR.badRequest)
  if (bag.isError !== undefined && typeof bag.isError !== 'boolean') return fail(REDLINE_ERROR.badRequest)
  const next = { text: bag.text, reasoning: bag.reasoning ?? '', isError: bag.isError ?? false }

  // The demo's own gate (`blocked = turnOpen || !live`), enforced on the host too:
  // the panel disables the button, and this is the safety net behind it.
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)

  // 读—改—写整段串行化（同一会话的并发保存不再互相覆盖）。
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const event = await resolveEvent(ctx, sessionId, seq)
    if (!event.ok) return event
    // ── 宿主侧的能力校验（Code Review P1-3）──────────────────────────────────────
    // 客户端的能力判定只有一道门：旧客户端 / 另一个标签页 / 直接 POST 都能绕过它，
    // 而 `child.start` 会把草稿当"你改好的上下文"逐字写进子会话第一句话。
    // 这里用**两半共用**的 `ability()` 再判一次，判据是底层事件类型（`AGENTS.md` §2.3.1）。
    const type = typeOf(event.value as never)
    const rowClass = gateClassOf(type)
    if (rowClass === null) return fail(REDLINE_ERROR.unsupportedType)
    const onSurface = await onCurrentSurface(ctx, sessionId, seq)
    const shadowed = onSurface === false
    const verdictAbility = ability({
      seq,
      type,
      cat: rowClass,
      shadowed,
      isReplacement: !shadowed,
      compacted: false,
    })
    if (!verdictAbility.canRewrite) {
      if (verdictAbility.blockReason === 'assistant-immutable') return fail(REDLINE_ERROR.assistantImmutable)
      if (verdictAbility.blockReason === 'shadowed') return fail(REDLINE_ERROR.shadowed)
      return fail(REDLINE_ERROR.unsupportedType)
    }
    const row: SurfaceRowText = {
      seq,
      text: fullTextOf(event.value as never),
      reasoning: fullReasoningOf(event.value as never),
      isError: isErrorOf(event.value as never),
    }
    const verdict = checkChange(row, current.value, next)
    if (!verdict.ok) return fail(verdict.code)

    const localEdit: LocalEdit = {
      seq,
      text: next.text,
      reasoning: next.reasoning,
      isError: next.isError,
      updatedAt: new Date().toISOString(),
      ...(typeof bag.cat === 'string' ? { cat: bag.cat } : {}),
      ...(typeof bag.name === 'string' ? { name: bag.name } : {}),
    }
    return await writeTable(ctx, sessionId, putEdit(current.value, localEdit))
  })
}

/** Forget one row's local edit (the row goes back to its original). */
export const dropDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  // 与 `draft.update` 同一道门（Code Review P2）：不 live / 轮次未闭合都不许写，
  // 否则任意 sessionId 都能在我们的数据目录里造出一个空草稿文件。
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const next = dropEdit(current.value, seq)
    // 没有任何改动可丢：什么都不做，也不创建文件（幂等且零副作用）。
    if (next === current.value) return redlineOk(current.value)
    return await writeTable(ctx, sessionId, next)
  })
}

/**
 * 把某一行标为「不要」或取消这个标记（`docs/11` D65）。**只写我们自己的草稿文件。**
 *
 * ⚠️ 这不是"删除"：平台只有 append/replace（`docs/01`），fork 的种子也排除不掉某一条（F38）。
 * 它只是把"这一条作废"记在本地，开启子会话时由首条任务**逐字声明**。
 */
export const excludeDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)
  const on = call.excluded !== false
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const alreadyMarked = isDeleted(current.value, seq)
    // 幂等：状态没变就**不落盘**（与 draft.drop 同一套口径：没有变化就不产生副作用）。
    if (on === alreadyMarked) return redlineOk(current.value)
    // ⚠️ 取消删除必须走 `unmarkDeleted`（`docs/03` R4.8）：它只去掉删除标记、**保留编辑正文**，
    // 所以"改了一条 → 删除 → 取消删除"能回到改后的正文。`dropEdit` 的新语义是
    // 「已删除编辑稿 → 已删除原文」（清正文、留删除态），用在这里会变成"取消删除没生效"。
    const next = on
      ? putDeleted(current.value, seq, new Date().toISOString())
      : unmarkDeleted(current.value, seq)
    return await writeTable(ctx, sessionId, next)
  })
}

/** Pure anchors for a plain root conversation: goal, acceptance and discipline. */

import { carrierContentFingerprint } from './redline-carrier'

/** Per-field bound; keeps one accidental paste from becoming the whole prompt. */
export const ANCHOR_FIELD_LIMIT = 4000

export type AnchorFieldName = 'task' | 'goal' | 'acceptance' | 'discipline'

/** Why one draft cannot become a runtime snapshot; the host turns it into a message. */
export type AnchorProblem =
  | { readonly kind: 'empty'; readonly field: AnchorFieldName; readonly length: 0; readonly limit: number }
  | { readonly kind: 'too-long'; readonly field: AnchorFieldName; readonly length: number; readonly limit: number }

/** Human-facing field labels; the user typed these four fields, so name them back. */
const ANCHOR_FIELD_LABELS: Record<AnchorFieldName, string> = {
  task: '首条任务',
  goal: '目标',
  acceptance: '验收标准',
  discipline: '执行纪律',
}

export interface AnchorDraft {
  /** First user message; becomes the conversation's opening task. */
  readonly task: string
  /** The goal kept in the runtime snapshot. */
  readonly goal: string
  /** What counts as done; completion gate. */
  readonly acceptance: string
  /** Operating discipline, including the "fix errors, do not change the goal" rule. */
  readonly discipline: string
}

export interface AnchorComposition {
  /** Exact runtime-context snapshot registered on the new carrier session. */
  readonly text: string
  /** Fingerprint of that exact snapshot. */
  readonly fingerprint: string
}

function fieldsOf(draft: AnchorDraft): readonly string[] {
  return [draft.task, draft.goal, draft.acceptance, draft.discipline].map(value => value.trim())
}

/**
 * The first field that cannot be used, or `null` when every field is valid.
 *
 * A shortened preview is never an option here (`docs/13`: silent truncation is
 * forbidden), so the caller must be able to say WHICH field failed and by how
 * much — "fields are incomplete" hid a too-long paste behind a wrong reason.
 */
export function anchorProblemOf(draft: AnchorDraft): AnchorProblem | null {
  const [task, goal, acceptance, discipline] = fieldsOf(draft)
  const entries: readonly (readonly [AnchorFieldName, string])[] = [
    ['task', task],
    ['goal', goal],
    ['acceptance', acceptance],
    ['discipline', discipline],
  ]
  for (const [field, value] of entries) {
    if (value === '') return { kind: 'empty', field, length: 0, limit: ANCHOR_FIELD_LIMIT }
    if (value.length > ANCHOR_FIELD_LIMIT) {
      return { kind: 'too-long', field, length: value.length, limit: ANCHOR_FIELD_LIMIT }
    }
  }
  return null
}

/** One sentence the dialog can show verbatim; never a generic "incomplete". */
export function anchorProblemMessage(problem: AnchorProblem): string {
  const label = ANCHOR_FIELD_LABELS[problem.field]
  if (problem.kind === 'empty') return `「${label}」不能为空`
  return `「${label}」有 ${String(problem.length)} 字符，超过 ${String(problem.limit)} 字符上限；请精简后再试`
}

/** The host's one-call shape: a usable composition, or the sentence to show. */
export type AnchorCompositionResult =
  | { readonly ok: true; readonly value: AnchorComposition }
  | { readonly ok: false; readonly message: string }

/**
 * Validate and compose in one place.
 *
 * Two handlers used to write the same `try { composeAnchor } catch { … }` after
 * already calling `anchorProblemOf`, so the catch was unreachable and the
 * refusal it produced ("fields are incomplete") could never be observed. The
 * helper keeps the defensive catch for genuinely unexpected throws, while the
 * expected empty/too-long cases carry their exact field, limit and length.
 */
export function composeAnchorOrProblem(draft: AnchorDraft): AnchorCompositionResult {
  const problem = anchorProblemOf(draft)
  if (problem !== null) return { ok: false, message: anchorProblemMessage(problem) }
  try {
    return { ok: true, value: composeAnchor(draft) }
  } catch {
    return { ok: false, message: '规则字段不完整，请检查后再试' }
  }
}

/**
 * Compose the exact runtime snapshot for one anchored conversation.
 *
 * The task stays out of the snapshot: it is the first user message. The three
 * remaining fields are the durable target the runtime context re-declares after
 * compaction.
 *
 * @param draft - human-written task, goal, acceptance and discipline.
 * @returns exact snapshot text and its content fingerprint.
 */
export function composeAnchor(draft: AnchorDraft): AnchorComposition {
  const [, goal, acceptance, discipline] = fieldsOf(draft)
  const problem = anchorProblemOf(draft)
  if (problem?.kind === 'empty') throw new Error(`anchor field ${problem.field} is empty`)
  if (problem?.kind === 'too-long') {
    throw new Error(`anchor field ${problem.field} is too long (max ${String(problem.limit)})`)
  }
  const text = `目标：${goal}\n\n验收：${acceptance}\n\n纪律：${discipline}`
  return { text, fingerprint: carrierContentFingerprint(text) }
}

/** Confirmation fingerprint over every field, including the first task. */
export function anchorRequestFingerprint(draft: AnchorDraft): string {
  const [task, goal, acceptance, discipline] = fieldsOf(draft)
  return carrierContentFingerprint(JSON.stringify({ task, goal, acceptance, discipline }))
}

/** Longest session title we keep; anything longer is cut at a natural boundary. */
const TITLE_MAX = 48
/** A boundary earlier than this would leave a title too short to identify anything. */
const TITLE_BOUNDARY_MIN = 8
/** A sentence end inside the window is a title by itself: keep it, no ellipsis. */
const SENTENCE_END = /[。！？!?]/
/** A clause break is a decent cut, but the title must say that it was cut. */
const CLAUSE_BREAK = /[，、；：,;:]/

function titleOf(raw: string): string {
  const flat = raw.trim().replace(/\s+/g, ' ')
  if (flat.length <= TITLE_MAX) return flat
  const head = flat.slice(0, TITLE_MAX)
  for (let index = head.length - 1; index >= TITLE_BOUNDARY_MIN; index -= 1) {
    if (SENTENCE_END.test(head[index] ?? '')) return head.slice(0, index + 1)
  }
  for (let index = head.length - 1; index >= TITLE_BOUNDARY_MIN; index -= 1) {
    if (CLAUSE_BREAK.test(head[index] ?? '')) return `${head.slice(0, index).trimEnd()}…`
  }
  // No punctuation at all: a hard cut, but leave room for the ellipsis so the
  // title never exceeds the cap.
  return `${flat.slice(0, TITLE_MAX - 1)}…`
}

/** One-line title for the new session, derived from the goal (no generic prefix). */
export function anchorTitle(draft: AnchorDraft): string {
  const goal = titleOf(draft.goal)
  const task = titleOf(draft.task)
  return goal || task || '未命名会话'
}

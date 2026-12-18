/**
 * 督导卡共享控件与纯判据（WP2 从旧状态卡迁出）。
 *
 * 这里只依赖共享/通道类型，不依赖旧面板、草稿表或宿主实现；
 * SupervisorDock 完整拥有阻塞原因行、换气按钮、旧动作提示过期判据与
 * hostGoal/写动作状态推导。
 */

import { createElement as h, type ReactElement } from 'react'
import type { ViewKit } from '../viewkit'
import type { SupervisorBlockCategory, SupervisorStatusSummary } from '../redlineChannel'
import type { SupervisorSummary } from '../../shared/redline-supervisor'
import { REDLINE_ERROR } from '../../shared/redline-errors'

export const SUPERVISOR_BLOCK_ACTIONS: readonly string[] = Object.freeze([
  'switch-evaluator',
  'switch-executor',
  'resume',
  'rollback',
  'review',
])

export const SUPERVISOR_BLOCK_CATEGORY_SET = new Set<string>([
  'infra-timeout',
  'infra-quota',
  'evidence-gap',
  'drift-detected',
  'scope-violation',
  'human-gate',
])

/**
 * 换气按钮：把一个正在长跑的 L2 指挥会话交接到干净的新会话。
 *
 * 两次点击确认（第一次只上膛），因为点下去会新建一个会话并停掉旧会话的宿主
 * goal；文案明确说“保留 runId / 工作树 / 台账”，避免被读成“重新开始”。
 */
export interface SupervisorBreatheButtonProps {
  readonly t: ViewKit['t']
  readonly armed: boolean
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly onClick?: () => void
}

export function SupervisorBreatheButton(props: SupervisorBreatheButtonProps): ReactElement {
  return h('button', {
    type: 'button',
    className: 'redline-confirm-btn redline-confirm-btn-ok',
    'data-redline-supervisor-breathe': '1',
    disabled: props.busy === true || props.disabled === true,
    onClick: props.onClick,
  }, props.armed ? props.t('supervisor.breatheArmed') : props.t('supervisor.breathe'))
}

/**
 * Whether the card may offer a handoff at all.
 *
 * Kept as a pure predicate so the negative states (L1 card, failed setup, a
 * run-level block, a vanished worktree) are testable without mounting the
 * whole panel. The host op repeats the decisive checks; this only avoids
 * offering a button the host is guaranteed to refuse.
 */
export function canBreatheSupervisor(
  summary: Pick<SupervisorSummary, 'status' | 'phase' | 'blockedReason' | 'worktreeMissing'>,
  l1Card: boolean,
): boolean {
  return summary.status === 'active'
    && summary.phase !== 'setup-failed'
    && summary.blockedReason === undefined
    && summary.worktreeMissing !== true
    && !l1Card
}

/** 上一动作提示所依赖的运行进度基线（status + 已完成数）。 */
export interface ActionNoticeBaseline {
  readonly status: SupervisorSummary['status']
  readonly done: number
}

/** 一次宿主摘要回答是否让上一动作的提示过期/解除阻塞。 */
export interface ActionNoticeExpiry {
  readonly stale: boolean
  readonly unblocked: boolean
}

/**
 * 旧动作提示是否过期：轮询与显式刷新共用同一份纯判据（review-execution-r6 P3-1）。
 *
 * stale：运行消失、已完成，或 done 前进（或阻塞被解除）都会让上一动作的提示过期；
 * unblocked：上一次基线是 blocked，而这次回答既非 blocked 又没有 blockedReason/
 * BLOCKED 任务，说明阻塞被别的标签页或在位动作解除，拒绝提示必须清掉。
 * stale 与 unblocked 是两个互相独立的判定维度（正交），可以同时为真；调用方
 * 分别决定清哪个提示，不互为前提，也不因一个为真而否决另一个。
 * 读取失败（answer 被丢弃）不会走到这里，因此不会误清提示。
 */
export function expireActionNoticesOf(
  previous: ActionNoticeBaseline | null,
  value: SupervisorStatusSummary | null,
): ActionNoticeExpiry {
  const stale = value === null || value.status === 'completed'
    || (previous !== null && value.done > previous.done)
  const unblocked = value !== null
    && value.status !== 'blocked'
    && value.blockedReason === undefined
    && !value.tasks.some(task => task.status === 'BLOCKED')
    && previous?.status === 'blocked'
  return { stale, unblocked }
}

export interface SupervisorBlockRowProps {
  readonly category?: SupervisorBlockCategory
  readonly suggestedAction?: string
  readonly suggestedActionId?: string
  readonly t: ViewKit['t']
  readonly disabled?: boolean
  readonly onAct?: (actionId: string) => void
}

export function SupervisorBlockRow(props: SupervisorBlockRowProps): ReactElement | null {
  const { t } = props
  const category = props.category
  const actionId = props.suggestedActionId
  const knownCategory = category !== undefined && SUPERVISOR_BLOCK_CATEGORY_SET.has(category)
  const knownAction = actionId !== undefined && SUPERVISOR_BLOCK_ACTIONS.includes(actionId)
  if (category === undefined && actionId === undefined) return null
  return h('div', {
    className: 'redline-guard-block',
    ...(knownCategory ? { 'data-redline-supervisor-block-category': category } : {}),
    ...(knownCategory ? {} : { 'data-redline-supervisor-block-unknown': '1' }),
  },
  knownCategory
    ? h('div', { className: 'redline-guard-block-copy' }, t('supervisor.block.' + category))
    : h('div', { className: 'redline-guard-block-copy' }, t('supervisor.block.unknown')),
  props.suggestedAction === undefined
    ? null
    : h('div', { className: 'redline-guard-block-suggestion' }, props.suggestedAction),
  knownAction && props.onAct !== undefined
    ? h('button', {
      type: 'button',
      className: 'redline-confirm-btn redline-confirm-btn-ok',
      'data-redline-supervisor-block-action': actionId,
      'aria-label': t('supervisor.block.action.' + actionId),
      disabled: props.disabled === true,
      onClick: () => { props.onAct?.(actionId) },
    }, t('supervisor.block.action.' + actionId))
    : h('span', { className: 'redline-guard-block-readonly', 'data-redline-supervisor-block-readonly': '1' },
      actionId === undefined ? t('supervisor.block.noAction') : t('supervisor.block.unknownAction')))
}

/** L1（旁路规则会话）没有可交接/可写的 run；两端口径一致，客户端再兜一层。 */
export function supervisorL1CardOf(summary: Pick<SupervisorStatusSummary, 'guardTier' | 'runId'>): boolean {
  return summary.guardTier === 'side-eval' || summary.runId.startsWith('l1:')
}

/** L1 摘要里的 hostGoal 是旧宿主的脏数据：不得据此渲染 L2 恢复动作或宿主目标行。 */
export function supervisorHostGoalOf(
  summary: Pick<SupervisorStatusSummary, 'runId' | 'guardTier' | 'hostGoal'>,
): SupervisorStatusSummary['hostGoal'] {
  return supervisorL1CardOf(summary) ? undefined : summary.hostGoal
}

/** 台账仍 active，但宿主目标停止（blocked/complete/paused/disarmed）：需要人类点继续。 */
export function supervisorHostStoppedOf(
  summary: Pick<SupervisorSummary, 'status'>,
  hostGoal: SupervisorSummary['hostGoal'],
): boolean {
  return summary.status === 'active'
    && hostGoal !== undefined
    && (hostGoal.phase !== 'active' || hostGoal.activation !== 'armed')
}

/** 卡片状态芯片的权威口径：宿主目标停摆时不允许继续显示“进行中”。 */
export function supervisorEffectiveStatusOf(
  summary: Pick<SupervisorSummary, 'status'>,
  hostGoal: SupervisorSummary['hostGoal'],
): SupervisorSummary['status'] {
  if (summary.status !== 'active' || hostGoal === undefined) return summary.status
  if (hostGoal.phase === 'blocked') return 'blocked'
  if (hostGoal.phase === 'complete') return 'completed'
  if (hostGoal.phase === 'paused' || hostGoal.activation === 'disarmed') return 'paused'
  return 'active'
}

/** 运行是否处于阻塞（运行级原因、状态或任一 BLOCKED 任务）。 */
export function supervisorBlockedRunOf(
  summary: Pick<SupervisorSummary, 'blockedReason' | 'status' | 'tasks'>,
): boolean {
  return summary.blockedReason !== undefined
    || summary.status === 'blocked'
    || summary.tasks.some(task => task.status === 'BLOCKED')
}

/** 审阅闸门的两种恢复语义：insufficient 可普通重试；fail/旧台账必须显式 override。 */
export function supervisorReviewGateStateOf(
  summary: Pick<SupervisorStatusSummary, 'reviewGate' | 'goalBlockKind' | 'blockedReason'>,
): { readonly reviewRetryable: boolean; readonly milestoneBlocked: boolean } {
  const reviewRetryable = summary.reviewGate?.outcome === 'insufficient'
  const milestoneBlocked = !reviewRetryable
    && (summary.goalBlockKind === 'milestone'
      || summary.blockedReason?.includes('里程碑审阅未通过') === true
      || summary.blockedReason?.includes('最终验收未通过') === true)
  return { reviewRetryable, milestoneBlocked }
}

export interface SupervisorActionError {
  readonly action: 'rollback' | 'resume' | 'switch' | 'breathe'
  readonly message: string
  /** The host's refusal code, so a known one can be shown in the UI language. */
  readonly code?: string
}

/** 所有督导写动作的失败文案：空原因只显示标题；已知 code 用本地化人话替换宿主英文。 */
export function supervisorActionErrorTextOf(t: ViewKit['t'], error: SupervisorActionError): string {
  const label = t(`supervisor.${error.action}Failed`)
  if (error.message.trim() === '') return label
  return t('supervisor.actionFailedDetail', {
    action: label,
    reason: error.code === REDLINE_ERROR.turnOpen ? t('redline.err.turn-open') : error.message,
  })
}

/**
 * The child-session card: the always-here 「开子会话」 entry, the read-only index of
 * children, and the small confirm box the entry opens.
 *
 * The contract (all of it from `docs/03` R5.1 / R5.1.1 / R5.1.3 and `docs/11` D15):
 *
 * · **Two blocks only** — 开子会话 + 子会话索引. No freeze record, no dispatch, no official
 *   task board, no compaction, no interrupt: those are later stages (`docs/11` D10).
 * · **The index never draws a conversation** and offers no jump; it states identity + state and
 *   says in words what the state means for editing. The official surface owns the tree and the
 *   full view.
 * · **The button is gated exactly like `保存`**: a parent whose turn has not closed, or that is
 *   not live in this process, would be refused by the host (`redline/turn-open` /
 *   `redline/not-live`) — so it is disabled here first and says why, rather than letting the
 *   click fail.
 * · **The confirm box is the host's own five items** (`child.plan`), and the first message is
 *   written by the human only: the plugin never invents a word (`docs/11` D15, hard constraint).
 *   An empty task makes the plan itself refuse; the confirm button is then disabled. The refusal stays
 *   observable (`data-redline-refusal` on the task block), but its sentence is NOT printed any more —
 *   the user asked to drop it (2026-10-08).
 */

import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { ViewKit } from '../viewkit'
import { randomUuid } from '../ids'
import type { ChildIndexRow, ChildRow } from '../childSessions'
import type { ChildCapacity } from '../../shared/redline-capacity'
import { splitTaskRow } from '../../shared/redline-supervisor'
import { planCountsOf, planDecisionSnapshotOf } from '../redlineChannel'
import type { AnchorInput, AnchorPlan, AnchorStarted, CarrierAnchorMode, CarrierModelOption, ChildPlan, ChildStarted, GuardPreflightInput, GuardPrepareInput, GuardPrepared, PreflightReport, RedlineResult, RepoFacts } from '../redlineChannel'
import type { ExamItem, ExamReport } from '../../shared/redline-exam'
import { GUARD_TIERS, type GuardTier } from '../../shared/redline-guard-tier'
import { DANGER_FULL_ACCESS } from '../../shared/redline-permission'

/**
 * 工作树意图（`docs/23` §4.6-1）：只带人真的选了的东西。
 *
 * `worktreeFrom` 缺省 = 宿主用自己的默认（当前分支）。宿主把 `worktreeFrom` 当作
 * 「必须真实存在的本地分支/提交」来校验，所以**只有显式选了别的分支才发送**，
 * 绝不把「当前分支」当成一个名字发过去。
 */
export interface ChildWorktreeIntent {
  readonly worktree?: boolean
  readonly worktreeFrom?: string
}

/**
 * L0/L2 迁移弹窗发车前预检的输入快照（P2-1）：
 * 与 `runChildPreflight` 实际发送的字段一一对应，并带上预览/台账/任务表等会影响发车的事实。
 * 点击确认/重试时拍一份；await 后若它与当前输入不再相等，旧报告必须作废，不能放行新输入。
 * 注意：最终发送全文（finalText）故意不在快照里 —— 手改全文就应带着最新文本发车（既有约定）。
 */
interface ChildPreflightSnapshot {
  readonly tier: GuardTier
  readonly task: string
  readonly anchor: string
  readonly anchorMode: CarrierAnchorMode
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly costEstimate: string
  readonly tasks: string
  readonly taskRows: readonly { readonly id: string; readonly scope: readonly string[] }[]
  readonly evaluator: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
  readonly worktreeIntent: ChildWorktreeIntent | null
  readonly worktreeChecked: boolean
  readonly worktreeBase: string
  readonly worktreeFrom: string | null
  readonly worktreeMode: 'dsh' | 'plugin'
  readonly runId: string
  readonly planRevision: string | null
}

/**
 * L2 台账冻结的输入事实（P2-5）：prepareGuard 实际发送的规则/任务表、工作树事实与执行模型/推理档。
 * 台账成功时记下这份 key；当前派生 facts 与它不等，就说明台账描述的不是本轮确认内容。
 * 不带 runId/planRevision（准备成功与重预览天然会换这两项，不能因此误清台账）。
 */
type ChildLedgerFacts = Pick<ChildPreflightSnapshot,
  'tier' | 'task' | 'goal' | 'acceptance' | 'discipline' | 'costEstimate' | 'tasks'
  | 'worktreeChecked' | 'worktreeMode' | 'worktreeFrom' | 'evaluator'>

/**
 * 台账真正冻结的输入事实（复审 r5 P2-1）：
 * 未勾选工作树时 prepareGuard 载荷里根本没有 worktreeMode/worktreeFrom，
 * 所以它们不能参与台账 key 的比较；否则 readRepo 迟到等只改变这两个派生值
 * 会让两次载荷逐字节相同的准备被误判为 stale。勾选时才按真实事实比较。
 */
function childLedgerFactsOf(facts: ChildLedgerFacts): ChildLedgerFacts {
  return facts.worktreeChecked
    ? facts
    : { ...facts, worktreeMode: 'plugin', worktreeFrom: null }
}

function childLedgerKeyOf(facts: ChildLedgerFacts): string {
  const normalized = childLedgerFactsOf(facts)
  return JSON.stringify({
    tier: normalized.tier,
    task: normalized.task,
    goal: normalized.goal,
    acceptance: normalized.acceptance,
    discipline: normalized.discipline,
    costEstimate: normalized.costEstimate,
    tasks: normalized.tasks,
    worktreeChecked: normalized.worktreeChecked,
    worktreeMode: normalized.worktreeMode,
    worktreeFrom: normalized.worktreeFrom,
    evaluator: normalized.evaluator,
  })
}

/**
 * 合成模型目录条目：宿主默认 config / 已冻结 evaluator 不在实时目录时，用它保留同一路由，
 * 避免 picker 与 evaluator 因目录缺项而变成 null。只填路由与展示名，不发明 efforts。
 */
function carrierModelEntryOf(config: { readonly provider: string; readonly model: string }): CarrierModelOption {
  return {
    provider: config.provider,
    providerName: config.provider,
    model: config.model,
    modelName: config.model,
    efforts: [],
  }
}

interface ChildLaunchGate {
  readonly open: boolean
  readonly plan: ChildPlan | null
  readonly refused: boolean
  readonly busy: boolean
  readonly error: { readonly code: string; readonly message: string } | null
  readonly guardReason: string | null
  readonly snapshot: ChildPreflightSnapshot
  readonly key: string
  /** 与 prepareGuard 载荷同源的规范化台账 key：未勾选工作树时忽略 worktreeMode/From。 */
  readonly ledgerKey: string
  readonly preflightFn: ChildCardProps['preflight']
}

export interface ChildCardProps {
  /** The parent session the panel is showing. */
  readonly sessionId?: string
  /** The index, already probed (`childSessions.ts`). */
  readonly rows: readonly ChildIndexRow[]
  /** 我们那本来源台账读得出来吗（缺省按"读得出来"处理，独立渲染时行为可预期）。 */
  readonly originsKnown?: boolean
  /** 读不出来时的**原因**（错误码）；界面要把它说成人话，不许只写"来源未知"。 */
  readonly originsError?: string | null
  /** 这台机器允许几个团队成员（M5-13 的分母）；缺省 = 不知道。 */
  readonly capacity?: ChildCapacity
  /** Live model catalog; choosing one only configures the new carrier. */
  readonly models?: readonly CarrierModelOption[]
  /** The parent is live in this process (`turnState.known`). */
  readonly live: boolean
  /** The parent's turn has not closed yet. */
  readonly turnOpen: boolean
  /** How many local edits the confirm box will carry (0 → the sentence says "no edits"). */
  readonly carriedCount: number
  /**
   * `child.plan` — read-only, builds the confirmation items for this task and optional anchor.
   *
   * The trailing `guardTier` (U18) is optional so an older caller keeps its exact
   * three-argument shape: absent means "legacy call", never an implicit L0.
   */
  readonly plan: (
    humanTask: string,
    anchor?: string,
    anchorMode?: CarrierAnchorMode,
    guardTier?: GuardTier,
    guardRunId?: string,
    worktree?: ChildWorktreeIntent,
  ) => Promise<RedlineResult<ChildPlan>>
  /** `child.start` — the ONLY session write the panel can perform. */
  readonly start: (
    humanTask: string,
    confirmationToken: string,
    finalText?: string,
    config?: { provider: string; model: string; reasoningEffort?: string },
    anchor?: string,
    anchorMode?: CarrierAnchorMode,
    guardTier?: GuardTier,
    guardRunId?: string,
    worktree?: ChildWorktreeIntent,
  ) => Promise<RedlineResult<ChildStarted>>
  /** Read-only preview of one anchored conversation. */
  readonly planAnchor: (input: AnchorInput) => Promise<RedlineResult<AnchorPlan>>
  /**
   * Read-only repository facts for the dialog's defaults (git? branch? forge?).
   * Absent in a standalone/demo render: the dialog then keeps its old defaults.
   */
  readonly readRepo?: () => Promise<RedlineResult<RepoFacts>>
  /** Create the supervisor run directory (the dialog's step two). */
  readonly prepareGuard: (input: GuardPrepareInput) => Promise<RedlineResult<GuardPrepared>>
  /**
   * `guard.preflight` — the read-only pre-flight list (U18).
   *
   * Optional so a standalone/demo render keeps the historical path; the panel
   * only runs when the host wired it, and a red light then never passes silently.
   */
  readonly preflight?: (input: GuardPreflightInput) => Promise<RedlineResult<PreflightReport>>
  /** The second (and only other) session write: one anchored root conversation. */
  readonly startAnchor: (
    operationId: string,
    input: AnchorInput,
    snapshotFingerprint: string,
    requestFingerprint: string,
    config?: { provider: string; model: string; reasoningEffort?: string },
  ) => Promise<RedlineResult<AnchorStarted>>
  /** Jump to the session the Host just created. */
  readonly openSession: (sessionId: string) => void
}

export interface CarrierSelectionBarProps {
  readonly models: readonly CarrierModelOption[]
  readonly selectedRoute: string
  readonly selectedEffort: string
  readonly onRoute: (route: string) => void
  readonly onEffort: (effort: string) => void
  readonly t: ViewKit['t']
  /** Optional "follow main session" top entry for the supervisor evaluator picker. */
  readonly followDefaultLabel?: string
  /** Efforts offered while no explicit route is selected (follow mode). */
  readonly followEfforts?: readonly { readonly id: string; readonly name: string }[]
  /** Remove top margin when embedded inside a structured setting row. */
  readonly compact?: boolean
  /** Override data attributes so multiple pickers in one dialog stay distinct. */
  readonly barDataAttr?: string
  readonly modelDataAttr?: string
  readonly effortDataAttr?: string
}

export function CarrierSelectionBar(props: CarrierSelectionBarProps): ReactElement {
  const [open, setOpen] = useState<'model' | 'effort' | null>(null)
  const modelRef = useRef<HTMLButtonElement | null>(null)
  const effortRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ visibility: 'hidden' })
  const selected = props.models.find(model => JSON.stringify([model.provider, model.model]) === props.selectedRoute)
  const efforts = selected !== undefined ? selected.efforts : (props.followEfforts ?? [])
  const effortLabel = props.selectedEffort === ''
    ? props.t('child.confirm.effortDefault')
    : efforts.find(level => level.id === props.selectedEffort)?.name ?? props.selectedEffort
  const hasEfforts = efforts.length > 0
  const barAttr = props.barDataAttr ?? 'data-redline-picker'
  const modelAttr = props.modelDataAttr ?? 'data-redline-model'
  const effortAttr = props.effortDataAttr ?? 'data-redline-effort'
  const modelLabel = selected?.modelName ?? props.followDefaultLabel ?? props.t('child.confirm.modelLabel')

  useLayoutEffect(() => {
    if (open === null) return
    const trigger = open === 'model' ? modelRef.current : effortRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    const width = Math.min(Math.max(open === 'model' ? 300 : 220, rect.width), window.innerWidth - 32)
    const left = Math.min(Math.max(16, rect.left), window.innerWidth - width - 16)
    setMenuStyle({ left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(120, rect.top - 22) })
  }, [open])

  useEffect(() => {
    if (open === null) return
    const dismiss = (event: MouseEvent): void => {
      const node = event.target
      if (!(node instanceof Node) || menuRef.current?.contains(node) === true
        || modelRef.current?.contains(node) === true || effortRef.current?.contains(node) === true) return
      setOpen(null)
    }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') setOpen(null) }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  const toggle = (pane: 'model' | 'effort'): void => { setOpen(current => current === pane ? null : pane) }
  const groups = new Map<string, { name: string; models: CarrierModelOption[] }>()
  for (const model of props.models) {
    const group = groups.get(model.provider) ?? { name: model.providerName, models: [] }
    group.models.push(model)
    groups.set(model.provider, group)
  }
  const menu = open === null ? null : createPortal(h('div', {
    ref: menuRef,
    className: 'redline-picker-menu scrollable',
    style: menuStyle,
    role: 'menu',
    'data-redline-picker-menu': open,
  }, open === 'model'
    ? [
      ...(props.followDefaultLabel === undefined ? [] : [
        h('section', { key: '__follow__', className: 'redline-picker-group' },
          h('button', {
            type: 'button', role: 'menuitemradio', 'aria-checked': props.selectedRoute === '',
            className: 'redline-picker-option' + (props.selectedRoute === '' ? ' is-selected' : ''),
            onClick: () => { props.onRoute(''); setOpen(null) },
          }, h('span', null, props.followDefaultLabel), h('span', { className: 'redline-picker-check' }, props.selectedRoute === '' ? '✓' : ''))),
      ]),
      ...[...groups.entries()].map(([provider, group]) => h('section', { key: provider, className: 'redline-picker-group' },
        h('div', { className: 'redline-picker-group-label' }, group.name),
        group.models.map((model) => {
          const route = JSON.stringify([model.provider, model.model])
          const active = route === props.selectedRoute
          return h('button', {
            type: 'button', role: 'menuitemradio', 'aria-checked': active,
            className: 'redline-picker-option' + (active ? ' is-selected' : ''),
            key: route,
            onClick: () => { props.onRoute(route); setOpen(null) },
          }, h('span', null, model.modelName), h('span', { className: 'redline-picker-check' }, active ? '✓' : ''))
        }))),
    ]
    : h('div', null,
      [{ id: '', name: props.t('child.confirm.effortDefault') }, ...efforts].map((level) => {
        const active = level.id === props.selectedEffort
        return h('button', {
          type: 'button', role: 'menuitemradio', 'aria-checked': active,
          className: 'redline-picker-option' + (active ? ' is-selected' : ''),
          key: level.id || 'default',
          onClick: () => { props.onEffort(level.id); setOpen(null) },
        }, h('span', null, level.name), h('span', { className: 'redline-picker-check' }, active ? '✓' : ''))
      }))), document.body)

  return h('div', {
    className: 'redline-picker-bar' + (props.compact === true ? ' redline-picker-bar-compact' : ''),
    [barAttr]: '1',
  },
  h('button', {
    ref: modelRef, type: 'button', className: 'redline-picker-trigger',
    [modelAttr]: '1', 'aria-haspopup': 'menu', 'aria-expanded': open === 'model',
    onClick: () => { toggle('model') },
  }, h('span', { className: 'redline-picker-value' }, modelLabel),
  h('span', { className: 'redline-picker-chevron' + (open === 'model' ? ' redline-picker-chevron-open' : '') }, '⌄')),
  h('span', { className: 'redline-picker-divider' }),
  h('button', {
    ref: effortRef, type: 'button', className: 'redline-picker-trigger',
    [effortAttr]: '1', 'aria-haspopup': 'menu', 'aria-expanded': open === 'effort',
    disabled: !hasEfforts,
    onClick: () => { toggle('effort') },
  }, h('span', { className: 'redline-picker-value redline-picker-effort-value' }, effortLabel),
  h('span', { className: 'redline-picker-chevron' + (open === 'effort' ? ' redline-picker-chevron-open' : '') }, '⌄')),
  menu)
}

/** The state dot + word a row shows, from the probed `turnState`. */
function stateOf(row: ChildRow): { tone: string; key: string; hint: string } {
  if (row.live === null) return { tone: 'unknown', key: 'child.state.unknown', hint: 'child.hint.unknown' }
  if (!row.live) return row.via === 'ordinary-session'
    ? { tone: 'gone', key: 'child.state.unloaded', hint: 'child.hint.unloaded' }
    : { tone: 'gone', key: 'child.state.gone', hint: 'child.hint.gone' }
  if (row.open === true) return { tone: 'run', key: 'child.state.running', hint: 'child.hint.running' }
  return row.via === 'ordinary-session'
    ? { tone: 'idle', key: 'child.state.idle', hint: 'child.hint.carrierIdle' }
    : { tone: 'idle', key: 'child.state.idle', hint: 'child.hint.idle' }
}

/** `HH:MM` for a `createdAt` timestamp; an unreadable stamp shows nothing. */
function clockOf(createdAt: number): string | null {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null
  const date = new Date(createdAt)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

interface AnchorDialogProps {
  readonly open: boolean
  readonly models: readonly CarrierModelOption[]
  readonly t: ViewKit['t']
  readonly planAnchor: ChildCardProps['planAnchor']
  readonly readRepo: ChildCardProps['readRepo']
  readonly prepareGuard: ChildCardProps['prepareGuard']
  readonly startAnchor: ChildCardProps['startAnchor']
  readonly preflight?: ChildCardProps['preflight']
  readonly openSession: (sessionId: string) => void
  readonly onClose: () => void
}

/** `"["provider","model"]"` (the picker's route key) → a request route. */
function routeRequest(route: string, effort: string): { provider: string; model: string; reasoningEffort?: string } | undefined {
  if (route === '') return undefined
  try {
    const parsed: unknown = JSON.parse(route)
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
    const [provider, model] = parsed as unknown[]
    if (typeof provider !== 'string' || typeof model !== 'string') return undefined
    return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
  } catch {
    return undefined
  }
}

/** Provider of a picker route key; `undefined` for "follow"/unset. */
function routeProvider(route: string): string | undefined {
  if (route === '') return undefined
  try {
    const parsed: unknown = JSON.parse(route)
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
    const provider = (parsed as unknown[])[0]
    return typeof provider === 'string' ? provider : undefined
  } catch {
    return undefined
  }
}

/**
 * True when any judge-side route is a CLI-bridge provider: the same shape that
 * returns empty text for a one-shot JSON request. The default judge follows the
 * executor, so an `antigravity` executor must warn even with no explicit
 * evaluator pick.
 */
function bridgeJudge(
  primary: { readonly provider?: string } | undefined,
  ...routes: readonly string[]
): boolean {
  return primary?.provider === 'antigravity' || routes.some(route => routeProvider(route) === 'antigravity')
}

const DEFAULT_DISCIPLINE = '先确认目标与验收标准，再开始执行。\n出现错误时，修正错误、重新验证，继续执行原目标；不得因为出错而修改目标。\n只有验收标准全部通过才算完成；完成前不提出新目标。\n修改必须有测试；有界面的改动必须有头 UAT，通过后再汇报。'

/**
 * 三档护栏选择器（U18）：迁移弹窗与带规则对话共用的唯一控件。
 *
 * 词表来自 `shared/redline-guard-tier`（唯一来源，磁盘与宿主同一套值），界面上的
 * L0/L1/L2 只存在于文案里。用真的 radio + radiogroup：键盘与读屏器都能选中，
 * 而不是三个长得像按钮的 div。
 */
export interface GuardTierPickerProps {
  readonly value: GuardTier
  readonly onChange: (tier: GuardTier) => void
  readonly t: ViewKit['t']
  /** Namespace for the radio `name` and the data attribute (two dialogs coexist). */
  readonly name: string
  /**
   * 这一处界面**允许选**的档位子集，默认就是冻结词表的三档。
   *
   * 收窄的是"可选集合"，不是词表：`'side-eval'` 仍然在 `shared/redline-guard-tier`
   * 里，磁盘上的旧 run/旧会话照常解析、照常显示 —— 只是某些对话框不再提供它。
   */
  readonly tiers?: readonly GuardTier[]
  readonly disabled?: boolean
}

export function GuardTierPicker(props: GuardTierPickerProps): ReactElement {
  const tiers = props.tiers ?? GUARD_TIERS
  return h('div', {
    className: 'redline-guard-tier-picker',
    role: 'radiogroup',
    'aria-label': props.t('guard.tier.label'),
    'data-redline-guard-tier-picker': props.name,
  }, tiers.map(tier => h('label', {
    key: tier,
    className: 'redline-guard-tier-option',
    'data-redline-guard-tier-option': tier,
  },
  h('input', {
    type: 'radio',
    name: 'redline-guard-tier-' + props.name,
    value: tier,
    checked: props.value === tier,
    'aria-label': props.t('guard.tier.' + tier + '.label'),
    'data-redline-guard-tier': tier,
    ...(props.disabled === true ? { disabled: true } : {}),
    onChange: () => { props.onChange(tier) },
  }),
  h('span', { className: 'redline-guard-tier-name' }, props.t('guard.tier.' + tier + '.label')),
  h('span', { className: 'redline-guard-tier-hint' }, props.t('guard.tier.' + tier + '.hint')))))
}

/**
 * 迁移弹窗允许选的档位：L0（老路径）+ L2（全托管督导运行）。
 *
 * L1 从界面移除（用户裁定：「L1 从界面移除，L2 成为唯一执行路径」），但**词表不动**：
 * `'side-eval'` 仍在 `shared/redline-guard-tier` 里，旧 run 与旧会话读到的 L1 照常
 * 展示。所以这里收窄的是"这张弹窗给不给选"，不是协议本身。
 */
export const MIGRATION_GUARD_TIERS: readonly GuardTier[] = Object.freeze(['none', 'supervised'])

/**
 * 快捷探针模板（docs/21 §4.11 ③）：四个确定性命令，一行填进去。
 *
 * 模板只填 `cmd + args`，任务 id 由当前任务表的第一行决定 —— 模板不能替人
 * 决定「这条验收该由哪个任务跑」。
 */
export interface ProbeTemplate {
  readonly id: string
  readonly cmd: string
  readonly args: readonly string[]
}

export const PROBE_TEMPLATES: readonly ProbeTemplate[] = Object.freeze([
  Object.freeze({ id: 'tsc', cmd: 'pnpm', args: Object.freeze(['exec', 'tsc', '--noEmit']) }),
  Object.freeze({ id: 'oxlint', cmd: 'pnpm', args: Object.freeze(['exec', 'oxlint']) }),
  Object.freeze({ id: 'vitest', cmd: 'pnpm', args: Object.freeze(['exec', 'vitest', 'run', 'tests/unit.spec.ts']) }),
  Object.freeze({ id: 'node', cmd: 'node', args: Object.freeze(['scripts/check-docs.mjs']) }),
])

/** 一行探针：`TASK | cmd arg arg`（宿主解析的同一形状）。 */
export function probeLineOf(template: ProbeTemplate, taskId: string): string {
  return taskId.trim() + ' | ' + [template.cmd, ...template.args].join(' ')
}

/**
 * 客户端能按 id 自动修补的四类；其余只给文案（不假装能一键改好）。
 *
 * `permission.ledger` 必须在列：`applyPreflightFix` 里那一支会把权限勾上再复检，
 * 漏登记时那一支永远不可达（死代码），界面上只剩一句「手动去勾」的文案 ——
 * 而这恰恰是「台账在工作区外」最容易把人卡住的一行。
 */
export const PREFLIGHT_FIXABLE: readonly string[] = Object.freeze([
  'rules.visual',
  'rules.evaluator-fallback',
  'tasks.scope',
  'permission.ledger',
])

/**
 * 体检挡板：报告缺失或 8 项里有红灯。
 *
 * 判据只有一处：`shared/redline-exam` 的 8 项词表与 `examGateOf`。客户端**不复制**
 * 词表、不重判等级，只读 `items[].level`——这是「出卡与运行期同一份判据」在界面上
 * 的表达。缺失也不是通过：拿不到 `exam` 就说明这份预检回答来自不懂体检的宿主。
 */
export type ExamBlock =
  | { readonly kind: 'missing' }
  | { readonly kind: 'red'; readonly items: readonly ExamItem[] }

/** 只按 level 判红；没有报告 = missing（fail-closed，绝不当绿）。 */
export function examBlockOf(report: PreflightReport | undefined): ExamBlock | null {
  if (report === undefined) return null
  if (report.exam === undefined) return { kind: 'missing' }
  const reds = report.exam.items.filter(item => item.level === 'red')
  return reds.length === 0 ? null : { kind: 'red', items: reds }
}

/** 红灯清单：标题 + 一句怎么改，逐条列在「发车」按钮上方。 */
export function ExamRedPanel(props: {
  readonly block: ExamBlock | null
  readonly t: ViewKit['t']
}): ReactElement | null {
  const { block, t } = props
  if (block === null) return null
  if (block.kind === 'missing') {
    return h('div', {
      className: 'redline-exam-block redline-exam-missing',
      role: 'alert',
      'data-redline-exam-missing': '1',
    }, t('guard.exam.missing'))
  }
  return h('section', {
    className: 'redline-exam-block',
    role: 'alert',
    'aria-label': t('guard.exam.title'),
    'data-redline-exam-reds': String(block.items.length),
  },
  h('div', { className: 'redline-exam-block-title' }, t('guard.exam.redsTitle', { count: block.items.length })),
  h('ul', { className: 'redline-exam-red-list' }, block.items.map(item => h('li', {
    key: item.id,
    className: 'redline-exam-red-item',
    'data-redline-exam-red': item.id,
  },
  h('strong', { className: 'redline-exam-red-title' }, item.title),
  item.fix === undefined || item.fix.trim() === ''
    ? null
    : h('span', { className: 'redline-exam-red-fix', 'data-redline-exam-fix': item.id }, item.fix)))))
}

export interface PreflightPanelProps {
  readonly status: 'idle' | 'running' | 'done' | 'failed'
  readonly report?: PreflightReport
  readonly error?: string
  readonly t: ViewKit['t']
  /**
   * 这一轮**真的**能自动修补的 check id。视觉见证只存在于督导运行里：L1 的
   * 锚点对话没有见证模型，把「开启视觉见证」做成可点按钮就是骗人，所以由调用方
   * 决定清单，面板只负责渲染。
   */
  readonly fixable?: readonly string[]
  readonly onFix?: (checkId: string) => void
  /** 红灯/黄灯下的人明确放行；`undefined` = 只读展示。 */
  readonly onProceed?: () => void
  readonly onRetry?: () => void
}

/**
 * 发车前体检面板（docs/21 §4.11 ②）。
 *
 * 四盏灯各自有自己的话：gray 是「未配置、已跳过」，**不是**通过；红/黄必须在
 * 这里被看见之后才可能发车（红要一次人工确认，黄默认先修）。实测耗时来自报告本身，
 * 不在客户端重算一个好看的数字。
 */
export function PreflightPanel(props: PreflightPanelProps): ReactElement | null {
  const { status, report, t } = props
  if (status === 'idle') return null
  const checks = report?.checks ?? []
  const hasRed = checks.some(check => check.level === 'red')
  const hasYellow = checks.some(check => check.level === 'yellow')
  const fixableIds = props.fixable ?? PREFLIGHT_FIXABLE
  return h('section', {
    className: 'redline-guard-preflight',
    role: 'status',
    'aria-live': 'polite',
    'aria-label': t('guard.preflight.title'),
    'data-redline-preflight': status,
  },
  h('div', { className: 'redline-guard-preflight-head' },
    h('span', { className: 'redline-guard-preflight-title' }, t('guard.preflight.title')),
    status === 'running'
      ? h('span', { className: 'redline-guard-preflight-elapsed' }, t('guard.preflight.running'))
      : report === undefined
        ? null
        : h('span', {
          className: 'redline-guard-preflight-elapsed',
          'data-redline-preflight-elapsed': String(report.elapsedMs),
        }, t('guard.preflight.elapsed', { ms: String(report.elapsedMs) }))),
  status === 'failed'
    ? h('div', { className: 'redline-guard-preflight-error', role: 'alert', 'data-redline-preflight-error': '1' },
      h('span', null, t('guard.preflight.error', { reason: props.error ?? '' })),
      props.onRetry === undefined
        ? null
        : h('button', {
          type: 'button',
          className: 'redline-confirm-btn redline-confirm-btn-cancel',
          'data-redline-preflight-retry': '1',
          'aria-label': t('guard.preflight.retry'),
          onClick: props.onRetry,
        }, t('guard.preflight.retry')))
    : null,
  checks.length === 0
    ? null
    : h('ul', { className: 'redline-guard-preflight-list' }, checks.map((check) => {
      const fix = check.fix
      const fixable = fix !== undefined && props.onFix !== undefined && fixableIds.includes(check.id)
      return h('li', {
        key: check.id,
        className: 'redline-guard-preflight-check redline-guard-preflight-' + check.level,
        // Stable hook for one named row (`worktree.service` is #7 in `docs/23` §4.6-1);
        // `.` is not valid in a test id, so the id becomes `preflight-worktree-service`.
        'data-testid': 'preflight-' + check.id.split('.').join('-'),
        'data-redline-preflight-check': check.id,
        'data-level': check.level,
      },
      h('span', { className: 'redline-guard-preflight-level' }, t('guard.preflight.level.' + check.level)),
      h('div', { className: 'redline-guard-preflight-body' },
        h('div', { className: 'redline-guard-preflight-check-title' }, check.title),
        h('div', { className: 'redline-guard-preflight-detail' }, check.detail)),
      fixable
        ? h('button', {
          type: 'button',
          className: 'redline-confirm-btn redline-confirm-btn-cancel redline-guard-preflight-fix',
          'data-redline-preflight-fix': check.id,
          'aria-label': t('guard.preflight.fixLabel', { title: check.title }),
          onClick: () => { props.onFix?.(check.id) },
        }, t('guard.preflight.fix'))
        : fix === undefined
          ? null
          : h('span', { className: 'redline-guard-preflight-fix-manual', 'data-redline-preflight-manual': check.id },
            t('guard.preflight.fixManual', { fix })))
    })),
  hasRed
    ? h('div', { className: 'redline-guard-preflight-actions' },
      h('div', { className: 'redline-guard-preflight-note', role: 'alert' }, t('guard.preflight.blocked.red')),
      h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-danger',
        'data-redline-preflight-override': '1',
        'aria-label': t('guard.preflight.overrideLabel'),
        onClick: props.onProceed,
      }, t('guard.preflight.override')))
    : hasYellow
      ? h('div', { className: 'redline-guard-preflight-actions' },
        h('div', { className: 'redline-guard-preflight-note' }, t('guard.preflight.blocked.yellow')),
        h('button', {
          type: 'button',
          className: 'redline-confirm-btn redline-confirm-btn-cancel',
          'data-redline-preflight-proceed': '1',
          'aria-label': t('guard.preflight.proceed'),
          onClick: props.onProceed,
        }, t('guard.preflight.proceed')))
      : null)
}

/**
 * 基础分支下拉的候选（`docs/23` §4.6-1）：**只**来自宿主的 `localBranches`。
 * 宿主没给清单时返回空数组 —— 界面绝不发明一个仓库里不存在的分支名。
 */
export function worktreeBaseOptionsOf(repo: RepoFacts | null): readonly string[] {
  return repo?.localBranches ?? []
}

/**
 * 默认基础分支：当前分支（当它确实在候选里），否则第一项，否则 `''`
 * （`''` = 唯一那个「当前分支」占位项）。
 */
export function defaultWorktreeBaseOf(repo: RepoFacts | null): string {
  const options = worktreeBaseOptionsOf(repo)
  if (options.length === 0) return ''
  const branch = repo?.branch
  if (branch !== undefined && options.includes(branch)) return branch
  return options[0] ?? ''
}

/**
 * 发给宿主的 `worktreeFrom`：**只有显式选了别的分支**才发送。
 *
 * 「当前分支」不是一个可以发送的 ref —— 宿主会把它当成必须存在的本地分支/提交
 * 去校验（`docs/23` §4.6-1）。默认（HEAD）交给宿主自己决定。
 */
export function worktreeFromOf(base: string, repo: RepoFacts | null): string | undefined {
  const value = base.trim()
  if (value === '') return undefined
  if (repo?.branch !== undefined && value === repo.branch) return undefined
  return value
}

/** 「在 DSH 工作树中运行」还是兼容模式：措辞与提交的模式唯一由服务探测决定。 */
export function worktreeModeOf(repo: RepoFacts | null): 'dsh' | 'plugin' {
  return repo?.worktreeServiceAvailable === true ? 'dsh' : 'plugin'
}

export interface WorktreeOptionsProps {
  readonly t: ViewKit['t']
  /** `guard.repo` 的回答；`null` = 还没读到（按兼容模式措辞，绝不假装有服务）。 */
  readonly repo: RepoFacts | null
  /**
   * Force the wording of one tier that has exactly ONE implementation.
   *
   * L0 (a clean migration with no ledger) can only use the DSH pool: the
   * `.guard/worktrees/<runId>` layout needs a guard run id to mount in, so
   * offering "compatibility mode" there would promise a checkout the host
   * refuses. L2 keeps deriving the wording from the service probe, because
   * both layouts are real for it.
   */
  readonly wording?: 'dsh' | 'plugin'
  readonly checked: boolean
  readonly onChecked: (next: boolean) => void
  /** The base branch the picker shows; `''` = the "current branch" placeholder. */
  readonly base: string
  readonly onBase: (next: string) => void
  /** Namespace for the data attributes: two dialogs coexist in one card. */
  readonly name: string
  /**
   * True when this tier cannot honour the checkbox on this host.
   *
   * L2 passes it only when it cannot promise isolation (it always can: the
   * `.guard/worktrees` fallback is real, so it never does). L0 DOES pass it:
   * a clean migration has no run ledger, so `carrier.plan/start` refuses a
   * worktree without the DSH service and there is no compatible fallback. The
   * reason string is then the only honest way to explain a box the host would
   * refuse.
   */
  readonly disabled?: boolean
  /** The sentence that says WHY the box is unusable (shown only when disabled). */
  readonly reason?: string
}

/**
 * 工作树开关 + 基础分支选择器（带规则对话恒为 L2；迁移弹窗只在该档渲染）。
 *
 * 两个对话框（带规则对话 / 迁移弹窗）用的是同一个控件，所以「勾了会不会真的隔离」
 * 只有一个答案；文案按宿主是否提供 `worktrees` 服务切换，而不是按档位猜。
 */
export function WorktreeOptions(props: WorktreeOptionsProps): ReactElement {
  const { t, repo } = props
  const dsh = (props.wording ?? worktreeModeOf(repo)) === 'dsh'
  const branches = worktreeBaseOptionsOf(repo)
  return h('div', {
    className: 'redline-worktree-options',
    'data-testid': 'anchor-worktree-row',
    'data-redline-worktree-row': props.name,
  },
  h('label', { className: 'redline-guard-check' },
    h('input', {
      type: 'checkbox',
      'data-redline-anchor-supervisor-worktree': '1',
      'data-redline-worktree-checkbox': props.name,
      checked: props.checked,
      disabled: props.disabled === true,
      onChange: (event: ChangeEvent<HTMLInputElement>) => { props.onChecked(event.target.checked) },
    }),
    h('div', { className: 'redline-guard-check-text' },
      h('div', { className: 'redline-guard-row-title' }, t(dsh ? 'worktree.dsh' : 'worktree.plugin')),
      h('div', { className: 'redline-guard-row-hint' }, t(dsh ? 'worktree.dshHint' : 'worktree.pluginHint')))),
  // The explanation is its own row, not a title attribute: a disabled control
  // with no visible reason is indistinguishable from a broken one.
  props.disabled === true && props.reason !== undefined
    ? h('div', {
      className: 'redline-guard-row-hint redline-worktree-disabled',
      role: 'status',
      'data-testid': 'anchor-worktree-disabled',
      'data-redline-worktree-disabled': props.name,
    }, props.reason)
    : null,
  props.checked
    ? h('div', {
      className: 'redline-guard-row redline-worktree-base',
      'data-testid': 'anchor-worktree-base',
      'data-redline-worktree-base': props.name,
    },
    h('div', { className: 'redline-guard-row-meta' },
      h('span', { className: 'redline-guard-row-title' }, t('worktree.baseLabel')),
      h('span', { className: 'redline-guard-row-hint' }, t('worktree.baseHint'))),
    h('select', {
      className: 'redline-guard-select',
      'data-testid': 'anchor-worktree-from',
      'data-redline-anchor-worktree-from': props.name,
      'aria-label': t('worktree.baseLabel'),
      value: props.base,
      onChange: (event: ChangeEvent<HTMLSelectElement>) => { props.onBase(event.target.value) },
    },
    branches.length === 0
      ? h('option', { value: '' }, repo?.branch === undefined
        ? t('worktree.currentBranch')
        : t('worktree.currentBranchNamed', { branch: repo.branch }))
      : branches.map(branch => h('option', { key: branch, value: branch }, branch))))
    : null)
}

/**
 * One anchored root conversation: goal + acceptance + discipline become a
 * runtime snapshot; the task is the first user message. Nothing is migrated
 * from the current session and no result is returned to it.
 */
function AnchorDialog(props: AnchorDialogProps): ReactElement | null {
  const { t } = props
  const [task, setTask] = useState('')
  const [goal, setGoal] = useState('')
  const [goalDirty, setGoalDirty] = useState(false)
  const [acceptance, setAcceptance] = useState('')
  const [discipline, setDiscipline] = useState(DEFAULT_DISCIPLINE)
  // 预估花费（体检第 7 项）：缺它 = 红灯，发车口不放行。字段只收一句量级。
  const [costEstimate, setCostEstimate] = useState('')
  const [supervisorTasks, setSupervisorTasks] = useState('')
  const [supervisorWorktree, setSupervisorWorktree] = useState(false)
  /** Repository facts read once per dialog open; `null` until they arrive. */
  const [repo, setRepo] = useState<RepoFacts | null>(null)
  /** True while a 「重新检查」 is in flight: one guard.repo per click, not per frame. */
  const [repoRechecking, setRepoRechecking] = useState(false)
  /** True once the human touched the worktree row: never override their choice. */
  const worktreeTouched = useRef(false)
  /** Base branch shown by the picker; `''` = "current branch" (the host's HEAD). */
  const [worktreeBase, setWorktreeBase] = useState('')
  /** True once the human picked a base: a late `guard.repo` answer must not reset it. */
  const worktreeBaseTouched = useRef(false)
  const readRepoRef = useRef(props.readRepo)
  readRepoRef.current = props.readRepo
  const [supervisorEnforce, setSupervisorEnforce] = useState(false)
  const [supervisorEvalRoute, setSupervisorEvalRoute] = useState('')
  const [executorFallbackRoute, setExecutorFallbackRoute] = useState('')
  const [executorFallbackEffort, setExecutorFallbackEffort] = useState('')
  const [evaluatorFallbackRoute, setEvaluatorFallbackRoute] = useState('')
  const [evaluatorFallbackEffort, setEvaluatorFallbackEffort] = useState('')
  const [visualEnabled, setVisualEnabled] = useState(false)
  const [visualRoute, setVisualRoute] = useState('')
  const [visualEffort, setVisualEffort] = useState('')
  const [visualFallbackRoute, setVisualFallbackRoute] = useState('')
  const [visualFallbackEffort, setVisualFallbackEffort] = useState('')
  const [supervisorEvalEffort, setSupervisorEvalEffort] = useState('')
  const [supervisorProbes, setSupervisorProbes] = useState('')
  const [dangerFullAccess, setDangerFullAccess] = useState(false)
  const [stage, setStage] = useState<'idle' | 'preparing' | 'starting'>('idle')
  const [prepared, setPrepared] = useState<{ runId: string; count: number; worktreePath?: string } | null>(null)
  const [plan, setPlan] = useState<AnchorPlan | null>(null)
  // ── U18 · 发车前体检 ──────────────────────────────────────────────────────
  // 体检放在确认**之前**：红灯在发车后才发现等于没发现。`ack` 只在人明确点过
  // 「仍要发车」后为 true，且任何字段变化/重开弹窗都会把它清掉。
  const [preflightState, setPreflightState] = useState<{
    status: 'idle' | 'running' | 'done' | 'failed'
    report?: PreflightReport
    error?: string
  }>({ status: 'idle' })
  const preflightAck = useRef(false)
  /** 任务表输入框：`tasks.scope` 的一键修补就是「把你送到要改的那一行」。 */
  const tasksRef = useRef<HTMLTextAreaElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ code: string; message: string } | null>(null)
  const [route, setRoute] = useState('')
  const [effort, setEffort] = useState('')
  const modelTouched = useRef(false)
  const operationId = useRef<string>(randomUuid())
  // The prepared run id survives field edits so a retry rewrites the same run
  // directory instead of leaving an orphan behind. It resets with the dialog.
  const preparedRunId = useRef<string | null>(null)
  const generation = useRef(0)
  // Invalidates any in-flight preflight/prepare/launch when the dialog closes or unmounts.
  const dialogGen = useRef(0)
  /** The one scrollable body: a blocked create must bring the preflight lights into view. */
  const confirmBodyRef = useRef<HTMLDivElement | null>(null)
  const supervisorRawLines = supervisorTasks.split(/\r?\n/)
  const supervisorLines = supervisorRawLines.map(line => line.trim()).filter(line => line !== '')
  // A task line must carry a non-empty id and title; an empty field is not a task.
  // The id rule and the duplicate check mirror the host parser, so a typo is
  // refused in the dialog with a clear line-numbered message instead of failing
  // silently or after the run directory exists.
  const supervisorTaskIds = new Set<string>()
  const supervisorScopeTasks: { id: string; scope: string[]; dependsOn?: string[] }[] = []
  const supervisorPendingDeps: { lineNo: number; id: string; dep: string }[] = []
  let supervisorTasksErr: string | null = null
  // L2 是带规则对话的唯一执行路径（勾选框已下线）：任务表校验从打开第一秒就生效，
  // 不是等人先点一个开关。
  if (supervisorLines.length === 0) {
    supervisorTasksErr = t('anchor.supervisorTasksEmpty')
  }
  const splitCellList = (raw: string): string[] => raw
    .split(/[,，、]\s*/)
    .map(item => item.trim().replace(/^`+|`+$/g, '').trim())
    .filter(item => item !== '')
  const isBadScope = (raw: string): boolean => {
    const normalized = raw.trim().replace(/\\/g, '/')
    if (normalized === '' || normalized.length > 300) return true
    if (normalized.startsWith('/') || /^[A-Za-z]:(?:\/|$)/.test(normalized)) return true
    const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
    if (segments.length === 0 || segments.includes('..')) return true
    const head = segments[0] ?? ''
    if (head === '**' || /[*?]/.test(head)) return true
    return false
  }
  const noDepSentinel = /^(?:-+|—|–|none|n\/a|null|无|无依赖|\(无\)|（无）)$/i
  for (let index = 0; index < supervisorRawLines.length; index += 1) {
    const line = (supervisorRawLines[index] ?? '').trim()
    if (line === '') continue
    const lineNo = index + 1
    // Same quote-aware split as the host parser: `-run "A|B"` inside an
    // acceptance cell must not shift the scope into the dependency column.
    const parts = splitTaskRow(line)
    const id = parts[0] ?? ''
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(id)) {
      if (supervisorTasksErr === null) {
        supervisorTasksErr = t('anchor.supervisorTaskBadId', { line: lineNo, sample: line.slice(0, 48) })
      }
      continue
    }
    if ((parts[1] ?? '') === '') {
      if (supervisorTasksErr === null) {
        supervisorTasksErr = t('anchor.supervisorTaskNoTitle', { line: lineNo })
      }
      continue
    }
    if (supervisorTaskIds.has(id)) {
      if (supervisorTasksErr === null) {
        supervisorTasksErr = t('anchor.supervisorTaskDupId', { line: lineNo, id })
      }
      continue
    }
    supervisorTaskIds.add(id)
    const rowDeps: string[] = []
    if (parts.length > 4) {
      const deps = splitCellList(parts[4] ?? '')
      if (!(deps.length === 1 && noDepSentinel.test(deps[0] ?? ''))) {
        for (const dep of deps) {
          if (dep === id && supervisorTasksErr === null) {
            supervisorTasksErr = t('anchor.supervisorTaskBadDep', { line: lineNo, id, dep })
          } else {
            rowDeps.push(dep)
            supervisorPendingDeps.push({ lineNo, id, dep })
          }
        }
      }
    }
    // 每个任务的写域与前置依赖，原样交给 preflight 检查（不替宿主归一化）。
    supervisorScopeTasks.push({
      id,
      scope: parts.length > 3 ? splitCellList(parts[3] ?? '') : [],
      ...(rowDeps.length > 0 ? { dependsOn: rowDeps } : {}),
    })
    if (parts.length > 3) {
      for (const entry of splitCellList(parts[3] ?? '')) {
        if (isBadScope(entry) && supervisorTasksErr === null) {
          supervisorTasksErr = t('anchor.supervisorTaskBadScope', { line: lineNo, id, path: entry.slice(0, 64) })
        }
      }
    }
  }
  for (const item of supervisorPendingDeps) {
    if (!supervisorTaskIds.has(item.dep) && supervisorTasksErr === null) {
      supervisorTasksErr = t('anchor.supervisorTaskBadDep', { line: item.lineNo, id: item.id, dep: item.dep })
    }
  }
  const supervisorTasksValid = supervisorLines.length > 0 && supervisorTasksErr === null
  // Probe lines: `TASK | command args`. A malformed line — or one that names a
  // task the table does not define — disables the button and reports the exact
  // offending line instead of being dropped silently.
  let supervisorProbesErr: string | null = null
  const supervisorProbeLines = supervisorProbes.split(/\r?\n/)
  const supervisorProbeParsed: { id: string; cmd: string; args: string[]; ok: boolean }[] = []
  for (let index = 0; index < supervisorProbeLines.length; index += 1) {
    const line = (supervisorProbeLines[index] ?? '').trim()
    if (line === '') continue
    const lineNo = index + 1
    const [taskId = '', ...command] = line.split('|')
    const argv = command.join('|').trim().split(/\s+/).filter(token => token !== '')
    const id = taskId.trim()
    if (id === '' || argv.length === 0) {
      if (supervisorProbesErr === null) {
        supervisorProbesErr = t('anchor.supervisorProbeBadFormat', { line: lineNo, sample: line.slice(0, 48) })
      }
      supervisorProbeParsed.push({ id, cmd: '', args: [], ok: false })
      continue
    }
    if (!supervisorTaskIds.has(id)) {
      if (supervisorProbesErr === null) {
        supervisorProbesErr = t('anchor.supervisorProbeUnknownTask', { line: lineNo, id })
      }
      supervisorProbeParsed.push({ id, cmd: argv[0] ?? '', args: argv.slice(1), ok: false })
      continue
    }
    supervisorProbeParsed.push({ id, cmd: argv[0] ?? '', args: argv.slice(1), ok: true })
  }
  const supervisorProbesValid = supervisorProbeParsed.every(probe => probe.ok)
  // 模板绑定第一个任务的 id：模板不该替人决定「这条验收该由哪个任务跑」。
  const firstTaskEntry: { readonly id: string } | undefined = supervisorScopeTasks.length === 0
    ? undefined
    : supervisorScopeTasks[0]
  const firstSupervisorTaskId: string | null = firstTaskEntry === undefined ? null : firstTaskEntry.id
  const supervisorValid = supervisorTasksValid && supervisorProbesValid
  const valid = [task, goal, acceptance, discipline].every(value => value.trim() !== '') && supervisorValid

  useEffect(() => {
    if (!props.open) return
    setTask('')
    setGoal('')
    setGoalDirty(false)
    setAcceptance('')
    setDiscipline(DEFAULT_DISCIPLINE)
    setCostEstimate('')
    setSupervisorTasks('')
    setSupervisorWorktree(false)
    setRepo(null)
    setRepoRechecking(false)
    worktreeTouched.current = false
    setWorktreeBase('')
    worktreeBaseTouched.current = false
    setSupervisorEnforce(false)
    setSupervisorEvalRoute('')
    setSupervisorEvalEffort('')
    setExecutorFallbackRoute('')
    setExecutorFallbackEffort('')
    setEvaluatorFallbackRoute('')
    setEvaluatorFallbackEffort('')
    setVisualEnabled(false)
    setVisualRoute('')
    setVisualEffort('')
    setVisualFallbackRoute('')
    setVisualFallbackEffort('')
    setSupervisorProbes('')
    setDangerFullAccess(false)
    setStage('idle')
    setPrepared(null)
    setPlan(null)
    setBusy(false)
    setError(null)
    // 每次重开都从"没体检过"开始：上一轮的绿灯不能替下一轮背书。
    setPreflightState({ status: 'idle' })
    preflightAck.current = false
    setRoute('')
    setEffort('')
    modelTouched.current = false
    preparedRunId.current = null
    operationId.current = randomUuid()
    dialogGen.current += 1
    return () => { dialogGen.current += 1 }
  }, [props.open])

  /**
   * 体检输入一变，上一轮的报告立刻作废。
   *
   * 为什么单独一个效应而不是在每个 onChange 里清：体检读的是整张卡，漏一处就会
   * 拿旧绿灯替新卡背书。这里只比输入，不比报告——报告自身的更新不会触发它。
   */
  // 只列**体检真的读**的输入（`examRequestOfSession` 的口径）：目标、验收、任务表、
  // 探针、成本，以及会并进第 4 项的模型路由。工作树/权限/runId 只进预检 checks，
  // 不改 8 项结论，所以不过期体检报告 —— 否则「仓库读数迟到」把安全默认掀开一次，
  // 刚跑完的报告会被无谓地清掉。
  const examInputsKey = JSON.stringify([
    goal, acceptance, supervisorTasks, supervisorProbes, costEstimate,
    route, effort, visualEnabled, evaluatorFallbackRoute, evaluatorFallbackEffort,
  ])
  useEffect(() => {
    preflightAck.current = false
    setPreflightState({ status: 'idle' })
  }, [examInputsKey])

  // Ask the host whether this workspace is a git repository. The answer decides
  // the safe default: a supervised run commits, and an in-place run commits on
  // the CURRENT branch — on `main` that is exactly what「独立 worktree」exists to
  // prevent. Detection is read-only and never creates a run.
  useEffect(() => {
    if (!props.open) return
    const probe = readRepoRef.current
    if (probe === undefined) return
    let alive = true
    void probe().then((answer) => {
      if (!alive || !answer.ok) return
      setRepo(answer.value)
      // The picker defaults to the branch this checkout is on; a late answer must
      // not overwrite a base the human already chose.
      if (!worktreeBaseTouched.current) setWorktreeBase(defaultWorktreeBaseOf(answer.value))
    }).catch(() => undefined)
    return () => { alive = false }
  }, [props.open])

  /**
   * 「重新检查」: ask `guard.repo` again after the human committed/stashed.
   *
   * One request per click (`repoRechecking` guards the double-click) and the SAME
   * reader the dialog opened with, so the second answer is the same fact, not a
   * second opinion. A failed read keeps the previous answer on screen and shows
   * the host's own sentence — clearing the block on an RPC error would be a lie.
   */
  const recheckRepo = useCallback((): void => {
    const probe = readRepoRef.current
    if (probe === undefined || repoRechecking) return
    setRepoRechecking(true)
    void probe().then((answer) => {
      setRepoRechecking(false)
      if (!answer.ok) {
        setError({ code: answer.code, message: answer.message })
        return
      }
      setError(null)
      setRepo(answer.value)
      if (!worktreeBaseTouched.current) setWorktreeBase(defaultWorktreeBaseOf(answer.value))
    }).catch(() => { setRepoRechecking(false) })
  }, [repoRechecking])

  // L2 defaults to an isolated checkout inside a git repository (an in-place run
  // commits on the CURRENT branch). There is no L1 branch left: this dialog is
  // always a supervised run, so the safe default always applies (`docs/23` §2.2).
  useEffect(() => {
    if (!props.open) return
    if (repo === null || !repo.isGit || worktreeTouched.current) return
    setSupervisorWorktree(true)
  }, [props.open, repo])

  // Any supervisor input change invalidates the prepared directory: the ledger
  // must be rewritten from the card the human is actually looking at.
  useEffect(() => {
    setPrepared(null)
  }, [
    task, goal, acceptance, discipline, supervisorTasks,
    supervisorWorktree, worktreeBase, supervisorEnforce, supervisorEvalRoute, supervisorEvalEffort, supervisorProbes,
    // Model/visual choices are part of the frozen run card too: changing them
    // after a failed start must not reuse the previously prepared directory.
    route, effort, executorFallbackRoute, executorFallbackEffort,
    evaluatorFallbackRoute, evaluatorFallbackEffort,
    visualEnabled, visualRoute, visualEffort, visualFallbackRoute, visualFallbackEffort,
  ])

  // Switching checkout mode (main workspace <-> isolated worktree) or its base
  // branch must mint a fresh run id and operation id instead of reusing the
  // previous mode's ledger: `worktreeFrom` is frozen inside the run card.
  useEffect(() => {
    if (preparedRunId.current !== null) {
      preparedRunId.current = null
      operationId.current = randomUuid()
    }
  }, [supervisorWorktree, worktreeBase])

  // The first token is the binary, the rest are argv — no shell, no quoting, one
  // exit code-0 expectation. Invalid lines are reported through `supervisorValid`.
  const supervisorProbeDefs = supervisorProbeParsed
    .filter(probe => probe.ok)
    .map((probe, index) => ({
      id: `C${index + 1}`,
      taskId: probe.id,
      // A command probe is a real build/test run: heavy, so it only executes
      // once the light probes pass or the model declares completion.
      weight: 'heavy' as const,
      spec: { kind: 'command' as const, cmd: probe.cmd, args: probe.args },
      enabled: true,
    }))

  useEffect(() => {
    if (!props.open || !valid) { setPlan(null); return }
    generation.current += 1
    const mine = generation.current
    const timer = setTimeout(() => {
      void (async () => {
        const answer = await props.planAnchor({ task, goal, acceptance, discipline })
        if (generation.current !== mine) return
        if (!answer.ok) { setError({ code: answer.code, message: answer.message }); setPlan(null); return }
        setError(null)
        setPlan(answer.value)
        // 换了确认内容 = 换了一次确认：上一轮的"仍要发车"不能继续替这一轮背书。
        preflightAck.current = false
        // Only seed route/effort before the human explicitly picks one:
        // re-planning after filling tasks or editing text must NEVER wipe a
        // chosen model or reasoning effort (e.g. Max) back to Default.
        if (!modelTouched.current) {
          const config = answer.value.config
          setRoute(config === undefined ? '' : JSON.stringify([config.provider, config.model]))
          setEffort(config?.reasoningEffort ?? '')
        }
      })()
    }, 220)
    return () => { clearTimeout(timer) }
  }, [
    props.open, valid, task, goal, acceptance, discipline, props.planAnchor,
  ])

  const currentConfig = plan?.config
  const catalog = props.models
  const hasCurrent = currentConfig !== undefined && catalog.some(model =>
    model.provider === currentConfig.provider && model.model === currentConfig.model)
  const models = currentConfig !== undefined && !hasCurrent
    ? [{
      provider: currentConfig.provider, providerName: currentConfig.provider,
      model: currentConfig.model, modelName: currentConfig.model, efforts: [],
    }, ...catalog]
    : catalog
  const selectedModel = models.find(model => JSON.stringify([model.provider, model.model]) === route)
  const selectedEvalModel = models.find(model => JSON.stringify([model.provider, model.model]) === supervisorEvalRoute)
  /**
   * 脏源拦截（T4-C1）：`repo.dirty === true` 是宿主读到的**事实**，不是一个建议。
   * 干净工作树不会带上这些文件，所以创建必须先停；缺字段（旧宿主）不是"脏"，
   * 保持今天的形状。
   */
  const dirtyReport: RepoFacts | null = repo !== null && repo.dirty === true ? repo : null
  const dirtyBlocked = dirtyReport !== null
  const dirtyFiles = dirtyReport?.dirtyFiles ?? []
  /** The list is display material: first N for the panel, the count for the rest. */
  const DIRTY_FILE_PREVIEW = 6
  const dirtyShown = dirtyFiles.slice(0, DIRTY_FILE_PREVIEW)
  const refused = !valid || plan === null || dirtyBlocked
  /**
   * 这一轮恒为 L2（带规则对话没有 L0，L1 已从界面移除，且勾选框下线后没有第二个
   * 取值）—— 界面上的档位行与发给宿主的档位仍然同源，只是不再有人能改它。
   */
  const guardTier: GuardTier = 'supervised'
  /**
   * 工作树意图的三份读数（同一个来源，界面与提交不会分叉）：
   * `worktreeMode` 由宿主的服务探测决定；`worktreeFrom` 只在人显式选了别的分支时存在。
   */
  const worktreeMode = worktreeModeOf(repo)
  const worktreeFrom = worktreeFromOf(worktreeBase, repo)
  /** 判官路由：显式评估模型优先，否则跟随执行模型（与真发车时的选择同一套）。 */
  const evaluatorForPreflight = selectedEvalModel !== undefined
    ? {
      provider: selectedEvalModel.provider,
      model: selectedEvalModel.model,
      ...(supervisorEvalEffort === '' ? {} : { reasoningEffort: supervisorEvalEffort }),
    }
    : selectedModel === undefined
      ? undefined
      : {
        provider: selectedModel.provider,
        model: selectedModel.model,
        ...(supervisorEvalEffort === '' ? {} : { reasoningEffort: supervisorEvalEffort }),
      }
  const preflightInput = (): GuardPreflightInput => {
    const fallback = routeRequest(evaluatorFallbackRoute, evaluatorFallbackEffort)
    return {
      // L2 恒开：任务表与探针永远是真的那两份，不会被静默换成空表（空表 = 跳过 ≠ 通过）。
      tasks: supervisorScopeTasks,
      probes: supervisorProbeParsed.filter(probe => probe.ok).map(probe => ({ id: probe.id, cmd: probe.cmd, args: probe.args })),
      ...(evaluatorForPreflight === undefined ? {} : { evaluator: evaluatorForPreflight }),
      ...(fallback === undefined ? {} : { evaluatorFallback: fallback }),
      visualEnabled,
      acceptance,
      // 体检第 1 项要判「目标外人能听懂、有完成的样子」：对话框里有原文，就传原文，
      // 不在这里替它概括。
      goal,
      // 第 7 项只认卡上的成本量级；空串不发送（宿主按「缺失」判红，绝不在这里补假值）。
      ...(costEstimate.trim() === '' ? {} : { costEstimate }),
      // 第 7 行 `worktree.service`（`docs/23` §4.6-1）：只读检查服务可用性与基础分支，
      // 已准备的 runId 也带上，让「`guard/<runId>` 已存在」能被指着说。
      ...(supervisorWorktree ? { worktree: true } : {}),
      ...(supervisorWorktree && worktreeFrom !== undefined ? { worktreeFrom } : {}),
      ...(preparedRunId.current === null ? {} : { runId: preparedRunId.current }),
      // 档位也是体检输入：这里恒为 L2（台账型），所以工作树服务不可用时走兼容布局。
      guardTier,
      // 权限勾选同样是体检输入（`permission.ledger`）：台账在工作区外，
      // 没开全权限时主会话写笔记会停在宿主的权限确认上。
      ...(dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
    }
  }
  const runPreflight = async (override?: Partial<GuardPreflightInput>): Promise<PreflightReport | null> => {
    const check = props.preflight
    if (check === undefined) return null
    const mine = dialogGen.current
    setPreflightState({ status: 'running' })
    const answer = await check({ ...preflightInput(), ...override })
    if (dialogGen.current !== mine) return null
    if (!answer.ok) {
      // RPC 失败不是绿灯：原句留给界面，重试由人决定。
      setPreflightState({ status: 'failed', error: answer.message.trim() === '' ? answer.code : answer.message })
      return null
    }
    setPreflightState({ status: 'done', report: answer.value })
    return answer.value
  }
  const blockedByPreflight = (report: PreflightReport): boolean =>
    report.checks.some(check => check.level === 'red' || check.level === 'yellow')
  /**
   * 体检挡板（`docs/30`）：缺失或红灯 = 不许发车。
   *
   * 只看报告里的 `items[].level`，不在客户端复制词表、不重新判红。预检本身失败
   * （RPC 错误/超时）同样算挡板——失败不等于通过，这是用户点过名的 fail-closed。
   */
  const examBlock = examBlockOf(preflightState.report)
  const examLocked = examBlock !== null
  const preflightFailed = props.preflight !== undefined && preflightState.status === 'failed'
  /** A create that is refused by the preflight must not look like a no-op. */
  const revealPreflightTop = (): void => {
    const body = confirmBodyRef.current
    if (body === null) return
    body.scrollTop = 0
    if (typeof body.scrollTo === 'function') body.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const rerunPreflight = (override: Partial<GuardPreflightInput>): void => {
    const mine = dialogGen.current
    void (async () => {
      const report = await runPreflight(override)
      if (dialogGen.current !== mine) return
      // 体检红灯是硬门：没有「一键修补后照发」的旁路，修完再复检。
      if (report === null || examBlockOf(report) !== null || blockedByPreflight(report)) { revealPreflightTop(); return }
      preflightAck.current = true
      launch(report.exam)
    })()
  }
  /**
   * 一键修补：只做客户端真能替人做的那一步，然后复检（复检干净才发车）。
   *
   * 未知 check id（例如宿主新增的 `worktree.service`）一律稳定返回 `null`：
   * 面板把「能不能修」交给调用方的 `fixable` 清单，修补器不替新行编一个假动作。
   */
  const applyPreflightFix = (checkId: string): null => {
    if (checkId === 'permission.ledger') {
      // 唯一能替人做的一步：把权限勾上，然后复检；勾选仍由人可见、可取消。
      setDangerFullAccess(true)
      rerunPreflight({ permissionPreset: DANGER_FULL_ACCESS })
      return null
    }
    if (checkId === 'rules.visual') {
      setVisualEnabled(true)
      rerunPreflight({ visualEnabled: true })
      return null
    }
    if (checkId === 'rules.evaluator-fallback') {
      const primary = evaluatorForPreflight
      const candidate = models.find(model => primary === undefined
        || model.provider !== primary.provider || model.model !== primary.model)
      if (candidate === undefined) return null
      setEvaluatorFallbackRoute(JSON.stringify([candidate.provider, candidate.model]))
      setEvaluatorFallbackEffort('')
      rerunPreflight({ evaluatorFallback: { provider: candidate.provider, model: candidate.model } })
      return null
    }
    if (checkId === 'tasks.scope') {
      // 「改 scope」不是替人改路径：把人送到任务表那一行，拼写由人来定。
      const area = tasksRef.current
      if (area !== null) {
        area.focus()
        area.scrollIntoView({ block: 'center' })
      }
    }
    return null
  }
  const proceedAfterPreflight = (): void => {
    // 「仍要发车」只对**预检 checks** 有效；体检红灯不在它的豁免范围里（面板也不显示它）。
    const report = preflightState.report
    if (report === undefined || examBlockOf(report) !== null) { revealPreflightTop(); return }
    preflightAck.current = true
    launch(report.exam)
  }
  const confirm = (): void => {
    if (busy || !valid || plan === null || dirtyBlocked || preflightState.status === 'running') return
    if (props.preflight === undefined) {
      launch(undefined)
      return
    }
    if (preflightAck.current) {
      // 上一次人工放行带着的那份报告必须仍然有效：拿不到就重新体检，绝不放行。
      const acked = preflightState.report
      if (acked === undefined || examBlockOf(acked) !== null) { revealPreflightTop(); return }
      launch(acked.exam)
      return
    }
    const mine = dialogGen.current
    void (async () => {
      const report = await runPreflight()
      if (dialogGen.current !== mine) return
      if (report === null || examBlockOf(report) !== null || blockedByPreflight(report)) { revealPreflightTop(); return }
      launch(report.exam)
    })()
  }
  const launch = (exam: ExamReport | undefined): void => {
    // `refused` includes the dirty source: the pre-flight panel's "仍要发车"
    // must not be a second door around a fact the human has not fixed yet.
    if (busy || !valid || plan === null || dirtyBlocked) return
    const mine = dialogGen.current
    void mine
    const frozen = plan
    setBusy(true)
    setError(null)
    setStage('idle')
    let activeRun: { runId: string; worktreePath?: string } | null = prepared
    setPrepared(null)
    const config = selectedModel === undefined ? undefined : {
      provider: selectedModel.provider,
      model: selectedModel.model,
      ...(effort === '' ? {} : { reasoningEffort: effort }),
    }
    void (async () => {
      // L2 是唯一执行路径：准备台账这一段**总是**跑，所以走完它一定有一个 runId。
      let guardRunId: string
      if (activeRun !== null) {
        guardRunId = activeRun.runId
      } else {
        setStage('preparing')
        const selectedEvalModel = models.find(model => JSON.stringify([model.provider, model.model]) === supervisorEvalRoute)
        const preparedAnswer = await props.prepareGuard({
          task, goal, acceptance, discipline, tasks: supervisorTasks, worktree: supervisorWorktree,
          // Which worktree implementation, and the base branch the human picked
          // (`docs/23` §4.6-1). Omitted when the option is off, so the legacy
          // in-place card keeps its exact shape.
          ...(supervisorWorktree
            ? {
              worktreeMode,
              ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
            }
            : {}),
          ...(supervisorEnforce ? { enforcement: 'enforce' as const } : {}),
          // "Follow the session model" plus an explicit level is still a
          // concrete judge route: sending nothing would silently drop the
          // level the human picked.
          ...(selectedEvalModel === undefined
            ? (selectedModel !== undefined && supervisorEvalEffort !== ''
              ? {
                evaluator: {
                  provider: selectedModel.provider,
                  model: selectedModel.model,
                  reasoningEffort: supervisorEvalEffort,
                },
              }
              : {})
            : {
              evaluator: {
                provider: selectedEvalModel.provider,
                model: selectedEvalModel.model,
                ...(supervisorEvalEffort === '' ? {} : { reasoningEffort: supervisorEvalEffort }),
              },
            }),
          ...(routeRequest(route, effort) === undefined ? {} : { executor: routeRequest(route, effort) }),
          ...(routeRequest(executorFallbackRoute, executorFallbackEffort) === undefined
            ? {}
            : { executorFallback: routeRequest(executorFallbackRoute, executorFallbackEffort) }),
          ...(routeRequest(evaluatorFallbackRoute, evaluatorFallbackEffort) === undefined
            ? {}
            : { evaluatorFallback: routeRequest(evaluatorFallbackRoute, evaluatorFallbackEffort) }),
          ...(visualEnabled
            ? {
              visual: {
                enabled: true as const,
                ...(routeRequest(visualRoute, visualEffort) === undefined ? {} : { route: routeRequest(visualRoute, visualEffort) }),
                ...(routeRequest(visualFallbackRoute, visualFallbackEffort) === undefined
                  ? {}
                  : { fallback: routeRequest(visualFallbackRoute, visualFallbackEffort) }),
              },
            }
            : {}),
          ...(supervisorProbeDefs.length === 0 ? {} : { probes: supervisorProbeDefs }),
          ...(preparedRunId.current === null ? {} : { runId: preparedRunId.current }),
          // 双绿门：把**本轮预检产出**的报告（含指纹）原样交给发车口。只有全绿才
          // 走得到这里；缺失/红灯在 confirm 之前就被挡下，不在这里补一份假报告。
          ...(exam === undefined ? {} : { exam }),
        })
        if (!preparedAnswer.ok) {
          setBusy(false)
          setStage('idle')
          // A remembered run id that can no longer be prepared (it already
          // owns a mounted session) must not trap every later retry. The
          // operation id is reset with it: a fresh run id needs a fresh
          // carrier id, or the retry resumes the half-created session and
          // skips the supervisor mount entirely.
          if (/already exists/i.test(preparedAnswer.message)) {
            preparedRunId.current = null
            operationId.current = randomUuid()
          }
          setError({ code: preparedAnswer.code, message: preparedAnswer.message })
          return
        }
        preparedRunId.current = preparedAnswer.value.runId
        guardRunId = preparedAnswer.value.runId
        activeRun = {
          runId: preparedAnswer.value.runId,
          ...(preparedAnswer.value.worktreePath === undefined ? {} : { worktreePath: preparedAnswer.value.worktreePath }),
        }
        setPrepared({ ...activeRun, count: preparedAnswer.value.files.length })
      }
      setStage('starting')
      const answer = await props.startAnchor(operationId.current, {
        task, goal, acceptance, discipline,
        guardRunId,
        ...(activeRun.worktreePath === undefined ? {} : { guardWorktreePath: activeRun.worktreePath }),
        // 工作树由台账决定；这里多带一份同值意图，保持与确认卡一致的形状
        // （宿主只认台账那一份，多发同值意图不会改变它）。
        ...(supervisorWorktree ? { worktree: true } : {}),
        ...(supervisorWorktree && worktreeFrom !== undefined ? { worktreeFrom } : {}),
        ...(dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
      }, frozen.snapshotFingerprint, frozen.requestFingerprint, config)
      setBusy(false)
      setStage('idle')
      if (!answer.ok) {
        const held = /already exists/i.test(answer.message) || /held: workspace/i.test(answer.message)
        if (held) {
          preparedRunId.current = null
          operationId.current = randomUuid()
        }
        setError({ code: answer.code, message: answer.message })
        return
      }
      props.onClose()
      props.openSession(answer.value.sessionId)
    })()
  }
  const errKey = error === null ? null : `redline.err.${error.code.replace('redline/', '')}`
  // Every code carries its host-side detail; collapsing it to a generic line
  // hides the one sentence that says what to fix.
  const errText = error === null ? null : error.message === ''
    ? t(errKey ?? 'redline.err.internal')
    : `${t(errKey ?? 'redline.err.internal')}：${error.message}`

  if (!props.open) return null
  // The executor row is one control with two homes: with a supervised run it
  // sits in the run-options panel right before its own fallback (the two read
  // as one pair), otherwise it stays in the runtime section. Exactly one is
  // rendered, so the state and the picker identity never fork.
  const execModelRow = h('div', null,
    h('div', {
      className: 'redline-guard-row', 'data-redline-anchor-exec-model-row': '1',
    },
    h('div', { className: 'redline-guard-row-meta' },
      h('div', { className: 'redline-guard-row-title' }, t('anchor.execModelLabel')),
      h('div', { className: 'redline-guard-row-hint' }, t('anchor.execModelHint'))),
    h(CarrierSelectionBar, {
      models,
      selectedRoute: route,
      selectedEffort: effort,
      t,
      compact: true,
      onRoute: (next: string) => {
        modelTouched.current = true
        setRoute(next)
        setEffort('')
        // Only FOLLOW mode inherits this model: its level was chosen for the OLD
        // model and the new one need not advertise it, so the server would
        // refuse the prepared run. An independent judge route keeps its own
        // level, which this model change cannot invalidate.
        if (supervisorEvalRoute === '') setSupervisorEvalEffort('')
      },
      onEffort: (next: string) => { modelTouched.current = true; setEffort(next) },
    })),
    selectedModel?.provider === 'antigravity'
      ? h('div', {
        className: 'redline-editor-err', role: 'alert', 'data-redline-anchor-exec-bridge-warning': '1',
      }, t('anchor.executorBridgeWarn'))
      : null)
  return h('div', {
    className: 'redline-modal-backdrop',
    onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
      if (event.target === event.currentTarget && !busy) props.onClose()
    },
  }, h('div', { className: 'redline-modal-card', role: 'dialog', 'aria-modal': 'true', 'data-redline-anchor-modal': '1' },
    h('div', { className: 'redline-modal-head' },
      h('h2', { className: 'redline-modal-title' }, t('anchor.title')),
      h('button', { type: 'button', className: 'redline-modal-close', disabled: busy, onClick: props.onClose }, '×'),
    ),
    h('div', { ref: confirmBodyRef, className: 'redline-confirm-body' },
      h('p', { className: 'redline-confirm-intro' }, t('anchor.intro')),
      // 发车前体检：红/黄灯留在这里等人处理，绿灯/灰灯不占版面。
      h(PreflightPanel, {
        status: preflightState.status,
        ...(preflightState.report === undefined ? {} : { report: preflightState.report }),
        ...(preflightState.error === undefined ? {} : { error: preflightState.error }),
        t,
        // 这一屏恒为 L2：视觉见证真的存在，所以这条红/黄灯可以一键修补而不是假装。
        fixable: PREFLIGHT_FIXABLE,
        onFix: applyPreflightFix,
        // 体检红灯/缺失时连「仍要发车」都不给：8 项硬判没有人工旁路。
        ...(examLocked ? {} : { onProceed: proceedAfterPreflight }),
        onRetry: () => { rerunPreflight({}) },
      }),
      h('div', { className: 'redline-confirm-task' },
        h('span', { className: 'redline-confirm-task-label' }, t('anchor.taskLabel')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.taskHint')),
        h('textarea', {
          rows: 3, 'data-redline-anchor-task': '1', placeholder: t('anchor.taskPlaceholder'), value: task,
          onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
            const value = event.target.value
            setTask(value)
            if (!goalDirty) setGoal(value)
          },
        })),
      h('div', { className: 'redline-confirm-task' },
        h('span', { className: 'redline-confirm-task-label' },
          t('anchor.goalLabel'), ' ',
          h('button', {
            type: 'button', className: 'redline-anchor-follow', 'data-redline-anchor-follow': '1',
            onClick: () => { setGoalDirty(false); setGoal(task) },
          }, goalDirty ? t('anchor.followReset') : t('anchor.following'))),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.goalHint')),
        h('textarea', {
          rows: 2, 'data-redline-anchor-goal': '1', value: goal,
          onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setGoalDirty(true); setGoal(event.target.value) },
        })),
      h('div', { className: 'redline-confirm-task' },
        h('span', { className: 'redline-confirm-task-label' }, t('anchor.acceptanceLabel')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.acceptanceHint')),
        h('textarea', {
          rows: 3, 'data-redline-anchor-acceptance': '1', placeholder: t('anchor.acceptancePlaceholder'),
          value: acceptance, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setAcceptance(event.target.value) },
        })),
      // 体检第 7 项（成本量级）：8 项是硬判，缺它就发不了车。这里只收一句量级，
      // 不设上限、不进预算——原文交给宿主，客户端不替它归纳。
      h('div', { className: 'redline-confirm-task', 'data-redline-anchor-cost-row': '1' },
        h('span', { className: 'redline-confirm-task-label' }, t('anchor.costLabel')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.costHint')),
        h('textarea', {
          rows: 2, 'data-redline-anchor-cost': '1', placeholder: t('anchor.costPlaceholder'),
          value: costEstimate, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setCostEstimate(event.target.value) },
        })),
      h('div', { className: 'redline-confirm-task' },
        h('span', { className: 'redline-confirm-task-label' }, t('anchor.disciplineLabel')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.disciplineHint')),
        h('textarea', {
          rows: 5, 'data-redline-anchor-discipline': '1', placeholder: t('anchor.disciplinePlaceholder'),
          value: discipline, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setDiscipline(event.target.value) },
        })),
      h('div', { className: 'redline-confirm-task' },
        // 档位行：带规则对话恒为 L2（勾选框已下线），界面上看到的 L2 与发给宿主的
        // 值同源，不是另写一个"看起来像"的标签。
        h('div', { className: 'redline-guard-tier-current', 'data-redline-anchor-guard-tier': guardTier },
          h('span', { className: 'redline-guard-row-title' }, t('guard.tier.currentLabel')),
          h('span', { className: 'redline-guard-tier-name' }, t('guard.tier.' + guardTier + '.label')),
          h('span', { className: 'redline-guard-row-hint' }, t('guard.tier.' + guardTier + '.hint'))),
        // 工作树选项与迁移弹窗的 L2 是**同一份控件**（`docs/23` §4.6-1）：锚点对话框
        // 没有 L0，所以这一行在这里始终存在；迁移弹窗按档位决定是否渲染。
        h(WorktreeOptions, {
          t,
          repo,
          checked: supervisorWorktree,
          onChecked: (next: boolean) => {
            worktreeTouched.current = true
            setSupervisorWorktree(next)
          },
          base: worktreeBase,
          onBase: (next: string) => {
            worktreeBaseTouched.current = true
            setWorktreeBase(next)
          },
          name: 'anchor',
        }),
        // 仓库读数与「在默认分支上原地跑」的告警跟着工作树行走，不再只藏在 L2 面板里。
        repo !== null && repo.isGit
          ? h('div', {
            className: 'redline-guard-row-hint',
            'data-redline-anchor-repo-hint': '1',
          }, t(repo.remoteKind === 'gitlab' ? 'anchor.supervisorRepoGitlab' : repo.remoteKind === 'github' ? 'anchor.supervisorRepoGithub' : 'anchor.supervisorRepoGit',
            repo.branch === undefined ? {} : { branch: repo.branch }))
          : null,
        repo !== null && repo.isGit && !supervisorWorktree
          && repo.branch !== undefined && repo.defaultBranch !== undefined && repo.branch === repo.defaultBranch
          ? h('div', {
            className: 'redline-editor-err',
            role: 'alert',
            'data-redline-anchor-worktree-warn': '1',
          }, t('anchor.supervisorWorktreeMainWarn', { branch: repo.branch }))
          : null,
        // 脏源拦截（T4-C1/C4）：先给事实（清单），再给唯一出路（重新检查）。
        // 路径一律作为**文本**子节点渲染（React 会转义），绝不拼成命令、也不用
        // innerHTML —— 文件名是外部输入，不是我们的文案。
        dirtyBlocked
          ? h('div', {
            className: 'redline-dirty-files',
            role: 'status',
            'data-testid': 'anchor-dirty-files',
            'data-redline-anchor-dirty': String(dirtyFiles.length),
          },
          h('div', { className: 'redline-dirty-files-head' },
            h('span', { className: 'redline-dirty-files-title' }, t('worktree.dirtyTitle')),
            h('span', { className: 'redline-guard-row-hint' },
              t('worktree.dirtyHint', { count: dirtyFiles.length }))),
          dirtyShown.length === 0
            ? h('div', { className: 'redline-guard-row-hint', 'data-redline-anchor-dirty-unread': '1' },
              t('worktree.dirtyNoList'))
            : h('ul', null, dirtyShown.map(file => h('li', {
              key: file,
              'data-redline-anchor-dirty-file': file,
            }, file))),
          dirtyFiles.length > dirtyShown.length
            ? h('div', {
              className: 'redline-cap',
              'data-redline-anchor-dirty-more': String(dirtyFiles.length - dirtyShown.length),
            }, t('worktree.dirtyMore', { count: dirtyFiles.length - dirtyShown.length }))
            : null,
          h('div', { className: 'redline-dirty-files-actions' },
            h('button', {
              type: 'button',
              className: 'redline-dirty-recheck',
              'data-redline-anchor-recheck': '1',
              disabled: repoRechecking,
              onClick: recheckRepo,
            }, t(repoRechecking ? 'worktree.rechecking' : 'worktree.recheck'))))
          : null,
      ),
      h('div', { className: 'redline-confirm-task', 'data-redline-anchor-tasks-section': '1' },
        h('span', { className: 'redline-confirm-task-label', 'data-redline-anchor-tasks-label': '1' }, t('anchor.supervisorTasksLabel')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.supervisorTasksHint')),
        h('textarea', {
          rows: 5, 'data-redline-anchor-supervisor-tasks': '1', placeholder: t('anchor.supervisorTasksPlaceholder'),
          // `tasks.scope` 的一键修补把人送到这里（拼写由人定）。
          ref: tasksRef,
          value: supervisorTasks, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setSupervisorTasks(event.target.value) },
        }),
        supervisorTasksErr !== null
          ? h('div', { className: 'redline-editor-err', role: 'alert', 'data-redline-supervisor-tasks-err': '1' }, supervisorTasksErr)
          : null,
      ),
      h('div', { className: 'redline-confirm-task', 'data-redline-anchor-probes-section': '1' },
        h('span', { className: 'redline-confirm-task-label', 'data-redline-anchor-probes-label': '1' }, t('anchor.supervisorProbes')),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.supervisorProbesShort')),
        h('textarea', {
          rows: 3, 'data-redline-anchor-supervisor-probes': '1',
          placeholder: t('anchor.supervisorProbesPlaceholder'),
          value: supervisorProbes, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setSupervisorProbes(event.target.value) },
        }),
        supervisorProbesErr !== null
          ? h('div', { className: 'redline-editor-err', role: 'alert', 'data-redline-supervisor-probes-err': '1' }, supervisorProbesErr)
          : null,
        h('div', { className: 'redline-guard-probe-templates' },
          h('span', { className: 'redline-guard-probe-hint' }, t('guard.probe.templates')),
          PROBE_TEMPLATES.map(template => h('button', {
            key: template.id,
            type: 'button',
            className: 'redline-guard-probe-template',
            'data-redline-probe-template': template.id,
            'aria-label': t('guard.probe.' + template.id),
            disabled: firstSupervisorTaskId === null,
            title: firstSupervisorTaskId === null
              ? t('guard.probe.needTask')
              : probeLineOf(template, firstSupervisorTaskId),
            onClick: () => {
              if (firstSupervisorTaskId === null) return
              const line = probeLineOf(template, firstSupervisorTaskId)
              // 追加而不是覆盖：人可能已经手写过别的探针行。
              setSupervisorProbes(current => current.trim() === ''
                ? line
                : current.replace(/\s+$/, '') + '\n' + line)
            },
          }, t('guard.probe.' + template.id)))),
        h('span', { className: 'redline-confirm-task-hint' }, t('anchor.supervisorProbesHint'))),
      h('div', { className: 'redline-guard-panel', 'data-redline-anchor-supervisor-options': '1' },
        h('div', { className: 'redline-guard-row' },
          h('div', { className: 'redline-guard-row-meta' },
            h('span', { className: 'redline-guard-row-title' }, t('anchor.supervisorEvaluatorLabel')),
            h('span', { className: 'redline-guard-row-hint' }, t('anchor.supervisorEvaluatorHint'))),
          h(CarrierSelectionBar, {
            models,
            selectedRoute: supervisorEvalRoute,
            selectedEffort: supervisorEvalEffort,
            t,
            compact: true,
            followDefaultLabel: t('anchor.supervisorEvaluatorSame'),
            barDataAttr: 'data-redline-anchor-supervisor-eval-picker',
            modelDataAttr: 'data-redline-anchor-supervisor-evaluator',
            effortDataAttr: 'data-redline-anchor-supervisor-evaluator-effort',
            // Follow mode still allows an explicit effort: same model, lower
            // reasoning for the judge is a legitimate configuration.
            followEfforts: selectedModel?.efforts ?? [],
            onRoute: (next: string) => { setSupervisorEvalRoute(next); setSupervisorEvalEffort('') },
            onEffort: (next: string) => { setSupervisorEvalEffort(next) },
          })),
        // The visual routes only join the judge when the witness is enabled:
        // unchecking the box leaves the stale picks in state, but they are
        // not part of the submitted run.
        bridgeJudge(
          selectedEvalModel ?? selectedModel,
          evaluatorFallbackRoute,
          ...(visualEnabled ? [visualRoute, visualFallbackRoute] : []),
        )
          ? h('div', { className: 'redline-editor-err', role: 'alert', 'data-redline-anchor-eval-bridge-warning': '1' },
            t('anchor.supervisorEvalBridgeWarn'))
          : null,
        h('div', { className: 'redline-guard-row' },
          h('div', { className: 'redline-guard-row-meta' },
            h('span', { className: 'redline-guard-row-title' }, t('anchor.supervisorEvaluatorFallbackLabel')),
            h('span', { className: 'redline-guard-row-hint' }, t('anchor.supervisorEvaluatorFallbackHint'))),
          h(CarrierSelectionBar, {
            models, t, compact: true,
            selectedRoute: evaluatorFallbackRoute, selectedEffort: evaluatorFallbackEffort,
            followDefaultLabel: t('anchor.supervisorNoFallback'),
            barDataAttr: 'data-redline-anchor-evaluator-fallback-picker',
            modelDataAttr: 'data-redline-anchor-evaluator-fallback',
            effortDataAttr: 'data-redline-anchor-evaluator-fallback-effort',
            onRoute: (next: string) => { setEvaluatorFallbackRoute(next); setEvaluatorFallbackEffort('') },
            onEffort: (next: string) => { setEvaluatorFallbackEffort(next) },
          })),
        execModelRow,
        h('div', { className: 'redline-guard-row' },
          h('div', { className: 'redline-guard-row-meta' },
            h('span', { className: 'redline-guard-row-title' }, t('anchor.supervisorExecutorFallbackLabel')),
            h('span', { className: 'redline-guard-row-hint' }, t('anchor.supervisorExecutorFallbackHint'))),
          h(CarrierSelectionBar, {
            models, t, compact: true,
            selectedRoute: executorFallbackRoute, selectedEffort: executorFallbackEffort,
            followDefaultLabel: t('anchor.supervisorNoFallback'),
            barDataAttr: 'data-redline-anchor-executor-fallback-picker',
            modelDataAttr: 'data-redline-anchor-executor-fallback',
            effortDataAttr: 'data-redline-anchor-executor-fallback-effort',
            onRoute: (next: string) => { setExecutorFallbackRoute(next); setExecutorFallbackEffort('') },
            onEffort: (next: string) => { setExecutorFallbackEffort(next) },
          })),
        h('label', { className: 'redline-guard-check' },
          h('input', {
            type: 'checkbox', 'data-redline-anchor-visual': '1', checked: visualEnabled,
            onChange: (event: ChangeEvent<HTMLInputElement>) => { setVisualEnabled(event.target.checked) },
          }),
          h('div', { className: 'redline-guard-check-text' },
            h('div', { className: 'redline-guard-row-title' }, t('anchor.supervisorVisual')),
            h('div', { className: 'redline-guard-row-hint' }, t('anchor.supervisorVisualHint')))),
        visualEnabled
          ? [
            h('div', { key: 'visual-primary', className: 'redline-guard-row' },
              h('div', { className: 'redline-guard-row-meta' },
                h('span', { className: 'redline-guard-row-title' }, t('anchor.supervisorVisualModelLabel')),
                h('span', { className: 'redline-guard-row-hint' }, t('anchor.supervisorVisualModelHint'))),
              h(CarrierSelectionBar, {
                models, t, compact: true,
                selectedRoute: visualRoute, selectedEffort: visualEffort,
                followDefaultLabel: t('anchor.supervisorVisualFollow'),
                barDataAttr: 'data-redline-anchor-visual-picker',
                modelDataAttr: 'data-redline-anchor-visual-model',
                effortDataAttr: 'data-redline-anchor-visual-effort',
                onRoute: (next: string) => { setVisualRoute(next); setVisualEffort('') },
                onEffort: (next: string) => { setVisualEffort(next) },
              })),
            // Its own titled row: a second picker squeezed next to the first
            // read as part of the primary choice.
            h('div', {
              key: 'visual-fallback', className: 'redline-guard-row',
              'data-redline-anchor-visual-fallback-row': '1',
            },
            h('div', { className: 'redline-guard-row-meta' },
              h('span', { className: 'redline-guard-row-title' }, t('anchor.supervisorVisualFallbackLabel')),
              h('span', { className: 'redline-guard-row-hint' }, t('anchor.supervisorVisualFallbackHint'))),
            h(CarrierSelectionBar, {
              models, t, compact: true,
              selectedRoute: visualFallbackRoute, selectedEffort: visualFallbackEffort,
              followDefaultLabel: t('anchor.supervisorNoFallback'),
              barDataAttr: 'data-redline-anchor-visual-fallback-picker',
              modelDataAttr: 'data-redline-anchor-visual-fallback',
              effortDataAttr: 'data-redline-anchor-visual-fallback-effort',
              onRoute: (next: string) => { setVisualFallbackRoute(next); setVisualFallbackEffort('') },
              onEffort: (next: string) => { setVisualFallbackEffort(next) },
            })),
          ]
          : null,
        h('div', { className: 'redline-guard-checks' },
          h('div', null,
            h('label', { className: 'redline-guard-check' },
              h('input', {
                type: 'checkbox', 'data-redline-anchor-supervisor-enforce': '1', checked: supervisorEnforce,
                onChange: (event: ChangeEvent<HTMLInputElement>) => { setSupervisorEnforce(event.target.checked) },
              }),
              h('div', { className: 'redline-guard-check-text' },
                h('div', { className: 'redline-guard-row-title' }, t('anchor.supervisorEnforce')),
                h('div', { className: 'redline-guard-row-hint' }, t('anchor.supervisorEnforceHint'))))))),
      h('div', { className: 'redline-confirm-task' },
        h('span', { className: 'redline-confirm-task-label' }, t('anchor.runtimeLabel')),
        h('div', { className: 'redline-guard-panel' },
          plan !== null && plan.cwd !== undefined
            ? h('div', { className: 'redline-guard-row' },
              h('div', { className: 'redline-guard-row-meta' },
                h('div', { className: 'redline-guard-row-title' }, t('anchor.runDirLabel')),
                h('div', { className: 'redline-guard-row-hint' }, t('anchor.runDirHint'))),
              h('div', { className: 'redline-guard-run-dir', 'data-redline-anchor-run-dir': '1' },
                // 唯一真相是宿主创建后落盘的 `created.path`（`docs/23` R4）：这里只画一个
                // 说明「会切到哪儿」的预览，绝不硬编码成真的创建目标。
                supervisorWorktree
                  ? `${plan.cwd.replace(/\/+$/, '')}/${worktreeMode === 'dsh'
                    ? '.agents/worktrees/guard/<runId>'
                    : '.guard/worktrees/<runId>'}`
                  : plan.cwd))
            : null,
          plan !== null && plan.config?.agentPreset !== undefined
            ? h('div', { className: 'redline-guard-row' },
              h('div', { className: 'redline-guard-row-meta' },
                h('div', { className: 'redline-guard-row-title' }, t('anchor.presetLabel')),
                h('div', { className: 'redline-guard-row-hint' },
                  t('anchor.presetKeptHint'))),
              h('div', {
                className: 'redline-guard-run-dir',
                'data-redline-anchor-preset': plan.config.agentPreset,
              }, plan.config.agentPreset))
            : null,
          h('div', { className: 'redline-guard-checks' },
            h('div', null,
              h('label', { className: 'redline-guard-check' },
                h('input', {
                  type: 'checkbox', 'data-redline-anchor-danger-full-access': '1', checked: dangerFullAccess,
                  onChange: (event: ChangeEvent<HTMLInputElement>) => { setDangerFullAccess(event.target.checked) },
                }),
                h('div', { className: 'redline-guard-check-text' },
                  h('div', { className: 'redline-guard-row-title' }, t('anchor.dangerFullAccess')),
                  h('div', { className: 'redline-guard-row-hint' }, t('anchor.dangerFullAccessHint')))))))),
      h('div', { className: 'redline-anchor-snapshot' },
        h('div', { className: 'redline-anchor-snapshot-head' }, t('anchor.snapshot')),
        h('pre', {
          'data-redline-anchor-snapshot': '1',
          'data-redline-anchor-snapshot-fingerprint': plan?.snapshotFingerprint ?? '',
        }, plan?.snapshot ?? t('anchor.preparing'))),
      errText !== null ? h('div', { className: 'redline-editor-err', role: 'alert' }, errText) : null,
      stage === 'idle' && prepared === null ? null : h('div', {
        className: 'redline-anchor-progress', 'data-redline-anchor-progress': '1',
      },
      h('div', null, `① ${t('anchor.stepCard')} ✓`),
      h('div', null,
        `② ${t('anchor.stepPrepare')} `,
        stage === 'preparing'
          ? `● ${t('anchor.preparing')}`
          : prepared === null
            ? '○'
            : `✓ ${prepared.runId} · ${t('anchor.stepFiles', { count: prepared.count })}`),
      stage === 'starting' ? h('div', null, t('anchor.stepEntering')) : null),
    ),
    // 红灯逐条列在「发车」按钮上方：标题 + 一句怎么改（docs/30）。
    h(ExamRedPanel, { block: examBlock, t }),
    h('div', { className: 'redline-modal-foot' },
      h('span', { className: 'redline-confirm-scope' }, t('anchor.scope')),
      h('button', { type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', disabled: busy, onClick: props.onClose }, t('anchor.cancel')),
      h('button', {
        type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok', 'data-redline-anchor-confirm': '1',
        disabled: busy || refused || examLocked || preflightFailed, onClick: confirm,
        // 禁用的原因必须能被读到（面板本身就是 role=status，这里再挂一条 title）。
        ...(dirtyBlocked ? { title: t('worktree.dirtyBlocked') } : {}),
        ...(examLocked ? { title: t('guard.exam.lockedTitle') } : {}),
      }, t('anchor.confirm')),
    ),
  ))
}

export function makeChildCard(kit: ViewKit): (props: ChildCardProps) => ReactElement {
  const { t } = kit

  return function ChildCard(props): ReactElement {
    const [open, setOpen] = useState(false)
    const [anchorOpen, setAnchorOpen] = useState(false)
    const [task, setTask] = useState('')
    const [anchor, setAnchor] = useState('')
    const [anchorMode, setAnchorMode] = useState<CarrierAnchorMode>('message')
    // ── U18 · 统一创建体验：迁移弹窗的两档 L0 / L2 ───────────────────────────
    // 默认 L0 = 老行为（不注册规则）；L2 需要督导运行参数：先建台账拿 runId，
    // 再把 (tier, runId) 一起交给 carrier.plan/start。L1 已从界面移除（词表不动，
    // 旧 run 照常读），所以这里的 `'side-eval'` 分支只剩兜底语义，界面不会再产生它。
    const [childTier, setChildTier] = useState<GuardTier>('none')
    const [childGoal, setChildGoal] = useState('')
    const [childAcceptance, setChildAcceptance] = useState('')
    const [childDiscipline, setChildDiscipline] = useState('')
    // 体检第 7 项（成本量级）：与目标/验收一样是卡的一部分，缺它就不建台账。
    const [childCostEstimate, setChildCostEstimate] = useState('')
    const [childTasks, setChildTasks] = useState('')
    // L2 迁移要一个已经建好的督导台账（U16 的 carrier.plan/start 已接受 guardRunId）。
    // runId 可以为空 = 还没准备；准备成功后它进确认指纹，换 runId 必须重新预览。
    const [childRunId, setChildRunId] = useState('')
    // 工作树选项（`docs/23` §4.6-1）：迁移 L2 在准备台账时就冻结模式与基础分支，
    // 所以这两项一变，已准备的台账必须作废。
    const [childRepo, setChildRepo] = useState<RepoFacts | null>(null)
    const [childWorktree, setChildWorktree] = useState(false)
    const [childWorktreeBase, setChildWorktreeBase] = useState('')
    const childWorktreeTouched = useRef(false)
    const childWorktreeBaseTouched = useRef(false)
    const [childPrepare, setChildPrepare] = useState<{
      status: 'idle' | 'preparing' | 'ready' | 'failed'
      error?: string
    }>({ status: 'idle' })
    const [childPreflight, setChildPreflight] = useState<{
      status: 'idle' | 'running' | 'done' | 'failed'
      report?: PreflightReport
      error?: string
    }>({ status: 'idle' })
    const childPreflightAck = useRef(false)
    /** 最近一次预检的可读失败原因：准备台账失败时原句带给界面，不折叠成泛泛一句。 */
    const childPreflightError = useRef<string | null>(null)
    const [plan, setPlan] = useState<ChildPlan | null>(null)
    const [finalText, setFinalText] = useState('')
    // ── 最终发送全文的权威（docs/19 §6.4）────────────────────────────────────
    // 用户一旦手改最终全文，它就是这个确认框唯一权威的发送正文：任何重预览
    // （改任务/规则/档位/工作树、准备台账、宿主重新给 plan）都不得静默覆盖它。
    // 只有用户显式「重置为默认」、关闭确认框或切会话才放弃手改。
    const finalEditedRef = useRef(false)
    // 同一份手改事实的渲染态：提示与重置入口不依赖 plan 非空（重预览/失败窗口也要在）。
    const [handEdited, setHandEdited] = useState(false)
    // 最近一次宿主给出的默认全文：用来判断重预览是否真的换了默认。
    const lastDefaultRef = useRef<string | null>(null)
    // 手改期间宿主默认全文变过：给出可观察提示（只有真变过才提示，不谎报）。
    const [finalDefaultChanged, setFinalDefaultChanged] = useState(false)
    const [selectedRoute, setSelectedRoute] = useState('')
    const [selectedEffort, setSelectedEffort] = useState('')
    /**
     * 宿主最近一次预览给出的默认模型 config（复审 r5 P1）：跨 plan 清空/换档保留，
     * 这样 prepare 成功后的重预览、plan=null 窗口都不会让默认选择与 evaluator 瞬态抖动。
     */
    const [childDefaultConfig, setChildDefaultConfig] = useState<{ provider: string; model: string } | undefined>(undefined)
    const childModelTouched = useRef(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<{ code: string; message: string } | null>(null)
    // Late plan/start answers for an older task or selected session must not overwrite the new view.
    const generation = useRef(0)
    const startGeneration = useRef(0)
    const preflightGen = useRef(0)
    /** 当前已显示预检报告对应的输入快照 key：旧输入的绿灯不能给新输入放行。 */
    const preflightReportKeyRef = useRef<string | null>(null)
    /** prepare 成功时冻结的台账事实 key（P2-5）：当前事实不等就视为未准备。 */
    const childPreparedLedgerKeyRef = useRef<string | null>(null)
    /** 与冻结 key 同源的台账事实（P1 自动默认重绑 / P2-2 手改 runId 重绑用）。 */
    const childPreparedFactsRef = useRef<ChildLedgerFacts | null>(null)
    /** 每次渲染更新：异步循环（确认/重试/等待预览）只从这里读最新的门禁事实与输入快照。 */
    const launchGateRef = useRef<ChildLaunchGate | null>(null)
    // ── 卸载/单飞/同步防重入（P2-4 / P2-5）─────────────────────────────────
    /** 组件是否仍挂载：所有 await 回来后的 setState / 发车都要先看它。 */
    const mountedRef = useRef(true)
    /** 读取当前挂载态：跨 await 的控制流不能沿用先前的窄化结论。 */
    const isMounted = (): boolean => mountedRef.current
    /** 发车同步单飞锁：同一 tick 的重复确认不能靠尚未重渲染的 React busy 挡住。 */
    const startingRef = useRef(false)
    /** 预检循环单飞：同一时刻只允许一个循环在跑；重复确认/重试复用已在跑的那个。 */
    const preflightLoopActiveRef = useRef(false)
    /** 循环/准备的单调 token：close/unmount 递增后，旧循环的迟到回包直接退出。 */
    const preflightLoopToken = useRef(0)
    const prepareActiveRef = useRef(false)
    const prepareToken = useRef(0)
    /** waitForChildPlan 的 20ms 轮询句柄：卸载时要清掉，不能留下永久轮询。 */
    const planPollRef = useRef<{ timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void } | null>(null)
    const cancelPlanPoll = useCallback((): void => {
      const pending = planPollRef.current
      if (pending === null) return
      planPollRef.current = null
      clearTimeout(pending.timer)
      pending.resolve(false)
    }, [])

    const blockedKey = !props.live
      ? 'redline.blocked.notLive'
      : props.turnOpen ? 'redline.blocked.turnOpen' : null

    const close = useCallback(() => {
      generation.current += 1
      preflightGen.current += 1
      startGeneration.current += 1
      // 关闭即取消在途预检循环/准备/等待预览；旧的迟到回包不得再碰新会话状态。
      preflightLoopToken.current += 1
      preflightLoopActiveRef.current = false
      prepareToken.current += 1
      prepareActiveRef.current = false
      startingRef.current = false
      cancelPlanPoll()
      setOpen(false)
      // 发车在途时 close() 的防御性复位：关闭即放弃本次迟到回包（startGeneration 已递增），
      // 不允许 busy 残留到下一次打开把确认按钮永久禁用（P2-2）。
      setBusy(false)
      preflightReportKeyRef.current = null
      childPreparedLedgerKeyRef.current = null
      childPreparedFactsRef.current = null
      setPlan(null)
      setFinalText('')
      finalEditedRef.current = false
      setHandEdited(false)
      lastDefaultRef.current = null
      setFinalDefaultChanged(false)
      setError(null)
      // 取消 = 什么都不发生：档位与规则字段也不留在界面上。
      setChildTier('none')
      setChildGoal('')
      setChildAcceptance('')
      setChildDiscipline('')
      setChildCostEstimate('')
      setChildTasks('')
      setChildRunId('')
      setChildWorktree(false)
      setChildWorktreeBase('')
      setChildRepo(null)
      childWorktreeTouched.current = false
      childWorktreeBaseTouched.current = false
      // P2（复审 r7）：关闭与切会话 effect 对齐清掉模型默认/选择/推理档/手选标记。
      // 否则关闭期间目录移除旧默认 A 后重开立刻切 L2（runId 为空无预览）会用陈旧
      // childDefaultConfig 合成目录里已不存在的 A，并作为 evaluator 冻结进台账。
      setSelectedRoute('')
      setSelectedEffort('')
      setChildDefaultConfig(undefined)
      childModelTouched.current = false
      setChildPrepare({ status: 'idle' })
      setChildPreflight({ status: 'idle' })
      childPreflightAck.current = false
    }, [cancelPlanPoll])

    useEffect(() => {
      generation.current += 1
      startGeneration.current += 1
      preflightGen.current += 1
      preflightLoopToken.current += 1
      preflightLoopActiveRef.current = false
      prepareToken.current += 1
      prepareActiveRef.current = false
      startingRef.current = false
      cancelPlanPoll()
      setOpen(false)
      setAnchorOpen(false)
      setTask('')
      setAnchor('')
      setAnchorMode('message')
      setChildTier('none')
      setChildGoal('')
      setChildAcceptance('')
      setChildDiscipline('')
      setChildCostEstimate('')
      setChildTasks('')
      setChildRunId('')
      setChildWorktree(false)
      setChildWorktreeBase('')
      setChildRepo(null)
      childWorktreeTouched.current = false
      childWorktreeBaseTouched.current = false
      setChildPrepare({ status: 'idle' })
      setChildPreflight({ status: 'idle' })
      childPreflightAck.current = false
      preflightReportKeyRef.current = null
      childPreparedLedgerKeyRef.current = null
      childPreparedFactsRef.current = null
      setPlan(null)
      setFinalText('')
      finalEditedRef.current = false
      setHandEdited(false)
      lastDefaultRef.current = null
      setFinalDefaultChanged(false)
      setSelectedRoute('')
      setSelectedEffort('')
      setChildDefaultConfig(undefined)
      childModelTouched.current = false
      setBusy(false)
      setError(null)
    }, [props.sessionId, cancelPlanPoll])

    // P2-4：卸载清理。递增各代号并关闭门禁/等待定时器，保证：
    //   ① waitForChildPlan 不会在卸载后继续 20ms 轮询；
    //   ② 在途预检的迟到绿灯回包不会调用 props.start 发车。
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        generation.current += 1
        startGeneration.current += 1
        preflightGen.current += 1
        preflightLoopToken.current += 1
        preflightLoopActiveRef.current = false
        prepareToken.current += 1
        prepareActiveRef.current = false
        startingRef.current = false
        cancelPlanPoll()
        launchGateRef.current = null
      }
    }, [cancelPlanPoll])

    // The migration dialog's worktree option is the SAME control as the creation
    // dialog's, so it needs the same read-only repository facts (service
    // availability + local branches). Nothing here writes or prepares a run.
    const childReadRepo = props.readRepo
    useEffect(() => {
      if (!open) return
      const probe = childReadRepo
      if (probe === undefined) return
      let alive = true
      void probe().then((answer) => {
        if (!alive || !answer.ok) return
        setChildRepo(answer.value)
        if (!childWorktreeBaseTouched.current) setChildWorktreeBase(defaultWorktreeBaseOf(answer.value))
      }).catch(() => undefined)
      return () => { alive = false }
    }, [open, childReadRepo])

    // ── U18 · 档位派生（迁移路径）──────────────────────────────────────────────
    // L1/L2 的规则就是目标/验收/纪律这三段：它们必须以**每轮运行时规则**注册，
    // 而不是只出现在第一句话里（否则压缩一轮就没了）。L0 完全走老路径。
    const childAnchored = childTier !== 'none'
    const childRuleText = childAnchored
      ? [
        t('guard.rule.goal') + childGoal.trim(),
        t('guard.rule.acceptance') + childAcceptance.trim(),
        t('guard.rule.discipline') + childDiscipline.trim(),
      ].join('\n\n')
      : anchor
    const childRuleMode: CarrierAnchorMode = childAnchored ? 'runtime' : anchorMode
    // 缺省即旧形状：L0 不往宿主多送 guardTier/guardRunId。
    const planTier = childTier === 'none' ? undefined : childTier
    /**
     * 迁移路径的工作树意图（T4）：
     *   · L2 从台账解析检出（`worktreePending`），这里的同值意图只为让确认指纹一致；
     *   · L0 没有台账，宿主只在**宿主提供 `worktrees` 服务**时接受可选工作树，
     *     所以这一档只有服务可用才发得出去（缺服务时开关本来就是禁用的）；
     *   · L1 没有台账也不渲染档位，永远不发。
     * `undefined` = 老形状：一个字节都不多发。
     */
    const childWorktreeFrom = worktreeFromOf(childWorktreeBase, childRepo)
    const childWorktreeMode = worktreeModeOf(childRepo)
    const childDshWorktree = childRepo?.worktreeServiceAvailable === true
    const childWorktreeSupported = childTier === 'supervised'
      || (childTier === 'none' && childDshWorktree)
    const childWorktreeIntent: ChildWorktreeIntent | undefined = childWorktreeSupported && childWorktree
      ? { worktree: true, ...(childWorktreeFrom === undefined ? {} : { worktreeFrom: childWorktreeFrom }) }
      : undefined
    // L2 的任务表是**督导参数**，不是装饰：它同时喂 preflight 的 scope 检查。
    const childTaskRows = childTasks.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '').map((line) => {
      const cells = splitTaskRow(line)
      const id = (cells[0] ?? '').trim()
      const scope = (cells[3] ?? '').split(/[,，、]\s*/).map(item => item.trim().replace(/^`+|`+$/g, '').trim()).filter(item => item !== '')
      return { id, scope }
    }).filter(row => row.id !== '')
    // 执行模型/推理档来自宿主模型目录或当前 plan.config；台账冻结的 evaluator 必须与这里同源。
    const catalog = props.models ?? []
    // P1（复审 r5）：L2 在拿到 runId 之前宿主不会给预览（也没有 config），若用户从空任务预览
    // 切到 L2 后直接填表准备，evaluator 会是 null，准备成功后重预览回填默认模型 A 就会让
    // 台账 key 从 null 变 A 而误清刚建好的 runId。这里从稳定的模型目录 seed 自动默认选择
    // （只在该档位还没有任何宿主默认 config、用户也未手选时触发，childModelTouched 保持
    // false，仍与用户手选区分）；宿主 config 一旦已知（childDefaultConfig 已种下）就不覆盖。
    useEffect(() => {
      if (!open || childTier !== 'supervised') return
      if (childModelTouched.current || selectedRoute !== '') return
      if (childDefaultConfig !== undefined || plan?.config !== undefined) return
      // P2-1（复审 r6）：已有冻结台账时 seed 不得自动改选模型——台账成功时冻结的 evaluator
      // 不会因模型目录迟到而变（evaluator:null 的基线由预览默认 config 到达时重绑）；
      // 否则 models 从 [] 变为 [A] 会让 evaluator null→A，触发 stale 误清 runId/prepare。
      if (childPreparedFactsRef.current !== null) return
      const first = catalog.at(0)
      if (first === undefined) return
      setSelectedRoute(JSON.stringify([first.provider, first.model]))
    }, [open, childTier, selectedRoute, childDefaultConfig, plan?.config, catalog])
    // 默认模型用「上一次预览给的 config」兜底：prepare 成功会清空 plan 并触发重预览，
    // 若只读 plan?.config，models 为空/缺少该模型时 evaluator 会在 null 与 A 之间来回跳。
    const currentConfig = plan?.config ?? childDefaultConfig
    const hasCurrent = currentConfig !== undefined && catalog.some(model =>
      model.provider === currentConfig.provider && model.model === currentConfig.model)
    const baseModels = currentConfig !== undefined && !hasCurrent
      ? [carrierModelEntryOf(currentConfig), ...catalog]
      : catalog
    // P2-2（复审 r6）：冻结了具体 evaluator 后，重预览改写的只是宿主默认 config B；
    // 新默认不得把已冻结的 A 从可用列表里挤掉（否则 selectedModel/evaluator 瞬态变 null，
    // 触发 stale 误清刚建好的 runId）。
    // 仅自动冻结（用户未手选模型）时合成保留；用户显式改选后目录移除该模型仍按 P2-6d 失效。
    const frozenEvaluator = childPreparedFactsRef.current?.evaluator ?? null
    const keepFrozenRoute = frozenEvaluator !== null
      && !childModelTouched.current
      && !baseModels.some(model => model.provider === frozenEvaluator.provider && model.model === frozenEvaluator.model)
    const availableModels = keepFrozenRoute
      ? [...baseModels, carrierModelEntryOf(frozenEvaluator)]
      : baseModels
    const selectedModel = availableModels.find(model => JSON.stringify([model.provider, model.model]) === selectedRoute)
    const childEvaluator = selectedModel === undefined
      ? null
      : {
        provider: selectedModel.provider,
        model: selectedModel.model,
        ...(selectedEffort === '' ? {} : { reasoningEffort: selectedEffort }),
      }
    // P2-5：当前台账事实 key。与 prepare 成功时冻结的 key 不等 → 旧台账描述的不是本轮确认内容。
    const childLedgerFacts = childLedgerFactsOf({
      tier: childTier,
      task,
      goal: childGoal,
      acceptance: childAcceptance,
      discipline: childDiscipline,
      costEstimate: childCostEstimate,
      tasks: childTasks,
      worktreeChecked: childWorktree,
      worktreeMode: childWorktreeMode,
      worktreeFrom: childWorktreeFrom ?? null,
      evaluator: childEvaluator,
    })
    const childLedgerKey = childLedgerKeyOf(childLedgerFacts)
    // P2-2：任何非空 supervised runId 都必须有匹配的冻结 key（包括手填/手改的 runId）；
    // 没有 key 视为未验证，按 stale 处理，绝不 fail-open 放行发车。
    const childLedgerStale = childTier === 'supervised'
      && childRunId.trim() !== ''
      && (childPreparedLedgerKeyRef.current === null
        || childPreparedLedgerKeyRef.current !== childLedgerKey)
    // 旧台账在同一轮渲染里就视为不存在：不再进入预览/确认/发车，等 effect 清掉状态后显示既有 runMissing。
    const effectiveChildRunId = childLedgerStale ? '' : childRunId.trim()
    const childRunReady = childTier !== 'supervised' || effectiveChildRunId !== ''
    const planRunId = childTier === 'supervised' && effectiveChildRunId !== '' ? effectiveChildRunId : undefined
    const childTierMissing: string[] = []
    if (childAnchored) {
      if (childGoal.trim() === '') childTierMissing.push(t('guard.field.goal'))
      if (childAcceptance.trim() === '') childTierMissing.push(t('guard.field.acceptance'))
      if (childDiscipline.trim() === '') childTierMissing.push(t('guard.field.discipline'))
    }
    if (childTier === 'supervised' && childTasks.trim() === '') childTierMissing.push(t('guard.child.tasksLabel'))
    const childGuardReason = childTierMissing.length > 0
      ? t('guard.tier.missing', { fields: childTierMissing.join(' / ') })
      : childTier === 'supervised' && !childRunReady
        // 没有台账就发不出 L2：说清要先准备，并留一条「改用带规则对话」的出路。
        ? t('guard.child.runMissing')
        : null
    const childGuardReady = childTierMissing.length === 0 && childRunReady
    /**
     * 台账是**冻结的卡片**：目标/验收/纪律/任务表一改，这份 run 就不再描述当前
     * 确认内容，必须重新准备（沿用 runId 重写同一个目录，不留在磁盘上堆孤儿）。
     */
    const invalidateChildRun = (): void => {
      if (childTier !== 'supervised') return
      childPreparedLedgerKeyRef.current = null
      childPreparedFactsRef.current = null
      if (childRunId === '' && childPrepare.status === 'idle') return
      setChildRunId('')
      setChildPrepare({ status: 'idle' })
    }

    /**
     * 任一会影响预检输入的变化都要走这里（P2-1）：
     * 递增 preflightGen 让在途旧报告直接作废，并清掉人工放行记录/当前报告。
     */
    const invalidateChildPreflight = (): void => {
      preflightGen.current += 1
      childPreflightAck.current = false
      childPreflightError.current = null
      preflightReportKeyRef.current = null
      setChildPreflight({ status: 'idle' })
    }

    // P2-5：覆盖所有派生变化（props.models 更新让 selectedModel 变化、readRepo 仓库事实迟到让
    // worktreeMode/worktreeFrom 变化等，它们不经过输入处理器）。一旦当前事实与旧台账冻结的
    // key 不等：清 runId/prepare/preflight/plan，回到既有 runMissing 提示，迫使重新准备。
    useEffect(() => {
      if (!childLedgerStale) return
      childPreparedLedgerKeyRef.current = null
      childPreparedFactsRef.current = null
      preflightGen.current += 1
      childPreflightAck.current = false
      childPreflightError.current = null
      preflightReportKeyRef.current = null
      setChildPreflight({ status: 'idle' })
      setChildRunId('')
      setChildPrepare({ status: 'idle' })
      generation.current += 1
      setPlan(null)
    }, [childLedgerStale])

    const changeChildTier = (next: GuardTier): void => {
      // 换档 = 换确认指纹：旧预览与旧体检结果都不能继续用。
      generation.current += 1
      invalidateChildPreflight()
      // 换档清掉勾选与基础分支，避免残留；L0 在服务可用时可重新勾选
      // （T4 之后 L0 也支持可选 DSH 工作树，所以"清掉"只是不替人做决定，
      // 不是"这一档没有这个能力"）。
      if (next !== 'supervised') {
        setChildWorktree(false)
        setChildWorktreeBase('')
        childWorktreeTouched.current = false
        childWorktreeBaseTouched.current = false
      }
      setChildTier(next)
      setPlan(null)
      // 手改全文跨档位保留：切档只作废旧预览，不是用户放弃手改的表示。
      setError(null)
    }

    // The confirm box's five items come from the host and depend on the task text
    // (item 3 IS that text, and the refusal fires on an empty one), so refetch on change —
    // debounced, because every keystroke would otherwise be a round trip.
    useEffect(() => {
      if (!open) return
      generation.current += 1
      const mine = generation.current
      // L2 还没有台账时宿主会拒这份预览（supervised 必须有 guardRunId）：那不是
      // 用户填错了什么，所以不去要一个注定失败的预览，等 runId 到手再请求。
      if (childTier === 'supervised' && planRunId === undefined) { setPlan(null); return }
      const timer = setTimeout(() => {
        void (async () => {
          // 老形状逐字保留：没有工作树意图时连一个 `undefined` 参数都不多发。
          const answer = childWorktreeIntent === undefined
            ? await props.plan(task, childRuleText, childRuleMode, planTier, planRunId)
            : await props.plan(task, childRuleText, childRuleMode, planTier, planRunId, childWorktreeIntent)
          if (generation.current !== mine) return
          if (!answer.ok) {
            // 预览失败同样让旧的预检报告/放行失效（界面已有可读错误）。
            invalidateChildPreflight()
            setError({ code: answer.code, message: answer.message })
            setPlan(null)
            return
          }
          setError(null)
          setPlan(answer.value)
          // P3-1：只有预览真的换了快照 key（含 planRevision）才作废旧预检/人工放行。
          // 同输入的预览回包（例如 props 刷新触发的重预览）不得递增 preflightGen，
          // 否则会中止正在等待的 L2 准备台账，丢掉本可成功的 prepareGuard 结果。
          const gateBefore = launchGateRef.current
          const previousKey = gateBefore?.key ?? null
          const nextKey = gateBefore === null
            ? null
            : JSON.stringify({
              ...gateBefore.snapshot,
              planRevision: (answer.value.draftRevision as string | undefined) ?? null,
            })
          if (nextKey !== previousKey) invalidateChildPreflight()
          // 只有字符串才是合法默认全文：缺字段（undefined）与被拒绝（null）都归一为 null，
          // 不能把 undefined 当默认文本或写进重置结果。
          const nextDefault = typeof answer.value.prompt === 'string' ? answer.value.prompt : null
          if (!finalEditedRef.current) {
            // 没手改：继续跟随宿主最新默认全文（原行为不变）。
            setFinalText(nextDefault ?? '')
            setFinalDefaultChanged(false)
            if (nextDefault !== null) lastDefaultRef.current = nextDefault
          } else if (nextDefault !== null) {
            // 手改过：保留用户文本，只记录「默认变了」供界面提示与重置。
            // 真实宿主空任务首包是 prompt:null；用户可能在首个非空默认到达前就手改了，
            // 所以无论此前 lastDefaultRef 是否为 null 都要播种/更新：首次非空默认只播种、不谎报。
            if (lastDefaultRef.current !== null && nextDefault !== lastDefaultRef.current) {
              setFinalDefaultChanged(true)
            }
            lastDefaultRef.current = nextDefault
          }
          const config = answer.value.config
          if (config !== undefined) {
            setChildDefaultConfig(current =>
              current !== undefined && current.provider === config.provider && current.model === config.model
                ? current
                : { provider: config.provider, model: config.model })
          }
          if (!childModelTouched.current) {
            // P1：config 缺失（空任务拒绝/瞬态 plan）不再清空已有默认选择，选择保持稳定。
            if (config !== undefined) {
              const frozen = childPreparedFactsRef.current
              // 已冻结具体 evaluator（例如 prepare 前从模型目录 seed 的自动默认）时，
              // 重预览不得再自动改写选择：台账已按该 evaluator 冻结，改了只会制造假 stale。
              if (frozen === null || frozen.evaluator === null) {
                setSelectedRoute(JSON.stringify([config.provider, config.model]))
                // Start from the selected model's own default; never carry an explicit source effort by accident.
                setSelectedEffort('')
                // 若准备台账时还没有宿主默认模型（prepareGuard 未带 evaluator，宿主按发起会话默认执行），
                // 现在第一次拿到宿主默认 config：把冻结基线重绑到这个同一生效值；
                // 这不改变其他事实，也不清 runId/plan/preparedKey。
                if (frozen !== null && frozen.evaluator === null) {
                  const rebased: ChildLedgerFacts = {
                    ...frozen,
                    evaluator: { provider: config.provider, model: config.model },
                  }
                  childPreparedFactsRef.current = rebased
                  childPreparedLedgerKeyRef.current = childLedgerKeyOf(rebased)
                }
              }
            }
          }
        })()
      }, 220)
      return () => { clearTimeout(timer) }
    }, [
      open, task, anchor, anchorMode, childRuleText, childRuleMode, planTier, planRunId, childTier, props.plan,
      // 工作树意图进入确认指纹：勾选/改基础分支都必须重新预览（对象每轮重建，所以按值比较）。
      // `childDshWorktree` 也要在：服务的读数决定 L0 到底能不能表达这个意图。
      childWorktree, childWorktreeFrom, childDshWorktree,
    ])

    const legacyPlan = plan !== null && plan.config === undefined
    const finalBytes = new TextEncoder().encode(finalText).byteLength
    // 默认方案的条目统计（`docs/19` §6.4）：**宿主**算的那一份（`buildManifest().counts`）。
    // `trimmed` 已经排除被人工编辑/明确保留/删除覆盖的裁剪 —— 客户端不重算，只显示。
    const counts = plan !== null && plan.counts !== undefined ? planCountsOf(plan.counts) : null
    // 条目级审计（`docs/16` §4.1/§6.4）：只列**没被带进去**的条目 —— 被删除的、被体检裁剪的。
    // 这是"某一条为什么不在新会话里"的直接答案；`null`（老宿主/形状不对）就整段不显示，绝不猜。
    const snapshot = plan !== null && plan.decisionSnapshot !== undefined
      ? planDecisionSnapshotOf(plan.decisionSnapshot)
      : null
    const excludedEntries = snapshot === null
      ? null
      : snapshot.filter(entry => entry.action === 'deleted' || entry.action === 'trimmed')
    // 当前宿主默认全文：只有字符串才是合法默认；缺字段（undefined）与 null 都不能当默认。
    const currentPrompt = typeof plan?.prompt === 'string' ? plan.prompt : null
    // 最终全文被人手改过之后：条目统计降级为"仅默认方案参考"（§4.1 第三层）。
    // 按真实分歧判定（且默认必须是合法字符串）：重预览保留手改文本后仍为 true；重置为默认后立即回到 false。
    const finalEdited = currentPrompt !== null && finalText !== currentPrompt
    /** 用户显式放弃手改：回到当前最新的宿主默认全文。 */
    const resetFinalToDefault = (): void => {
      if (currentPrompt === null) return
      finalEditedRef.current = false
      setHandEdited(false)
      setFinalDefaultChanged(false)
      lastDefaultRef.current = currentPrompt
      setFinalText(currentPrompt)
    }
    // 体检挡板（docs/30）：报告缺失/红灯/预检失败都不许发车；8 项硬判没有人工旁路。
    const childExamBlock = examBlockOf(childPreflight.report)
    const childExamLocked = childExamBlock !== null
    const childPreflightFailed = props.preflight !== undefined && childPreflight.status === 'failed'
    const refused = plan !== null && (plan.refusal !== null || finalText.trim() === ''
      || (!legacyPlan && selectedModel === undefined) || !childGuardReady
      || childExamLocked || childPreflightFailed)
    // P2-1：点击确认/重试/准备时拍下全部预检输入；与 runChildPreflight 实际发送的字段一一对应。
    // 模型/推理档来自 selectedModel + selectedEffort，与 runChildPreflight 保持一致。
    const childPreflightSnapshot: ChildPreflightSnapshot = {
      tier: childTier,
      task,
      anchor,
      anchorMode,
      goal: childGoal,
      acceptance: childAcceptance,
      discipline: childDiscipline,
      costEstimate: childCostEstimate,
      tasks: childTasks,
      taskRows: childTaskRows,
      evaluator: childEvaluator,
      worktreeIntent: childWorktreeIntent ?? null,
      worktreeChecked: childWorktree,
      worktreeBase: childWorktreeBase,
      worktreeFrom: childWorktreeFrom ?? null,
      worktreeMode: childWorktreeMode,
      runId: childRunId.trim(),
      planRevision: plan?.draftRevision ?? null,
    }
    const childPreflightKey = JSON.stringify(childPreflightSnapshot)
    // 同一份门禁事实的渲染态快照：异步循环 await 之后从这里读「当前」输入与方案，
    // 不依赖点击那一刻的闭包旧值。
    launchGateRef.current = {
      open,
      plan,
      refused,
      busy,
      error,
      guardReason: childGuardReason,
      snapshot: childPreflightSnapshot,
      key: childPreflightKey,
      ledgerKey: childLedgerKey,
      preflightFn: props.preflight,
    }
    /** 真正发车（体检通过、或人明确放行之后才走到这里）。返回是否真的启动了这次发车。 */
    const launchChild = useCallback((): boolean => {
      // P2-5：同步单飞锁。同一 tick 的重复确认/重试看到的是同一次渲染的旧 busy=false，
      // 必须用 ref 在调用 props.start 之前同步占位，否则 props.start 会被调用两次。
      if (startingRef.current || busy || plan === null || refused) return false
      // P2-5：发车前再校验一次台账 key；旧台账（或空 runId）绝不带进 props.start。
      if (childTier === 'supervised' && (childRunId.trim() === ''
        || childPreparedLedgerKeyRef.current === null
        || childPreparedLedgerKeyRef.current !== childLedgerKey)) return false
      startingRef.current = true
      setBusy(true)
      setError(null)
      startGeneration.current += 1
      const mine = startGeneration.current
      void (async () => {
        try {
          if (!legacyPlan && selectedModel === undefined) {
            if (startGeneration.current !== mine) return
            startingRef.current = false
            setBusy(false)
            return
          }
          const selectedConfig = selectedModel === undefined ? undefined : {
            provider: selectedModel.provider,
            model: selectedModel.model,
            ...(selectedEffort === '' ? {} : { reasoningEffort: selectedEffort }),
          }
          // The four leading positional arguments, named once: every branch below
          // appends only what its own tier/ladder needs, so the legacy call shapes
          // stay byte-identical (no stray `undefined` arguments).
          const head = [task, plan.draftRevision, finalText, selectedConfig] as const
          const answer = legacyPlan
            ? await props.start(task, plan.draftRevision)
            : childTier === 'supervised'
            // L2：台账 id 与档位一起交给宿主（确认令牌里已经冻结了同一对值）；
            // 工作树意图只在人真的勾了时追加，老形状的参数个数保持逐字不变。
              ? await (childWorktreeIntent === undefined
                ? props.start(...head, childRuleText, 'runtime', 'supervised', childRunId)
                : props.start(...head, childRuleText, 'runtime', 'supervised', childRunId, childWorktreeIntent))
            // L1 不在这条创建路径上：`childTier` 初值是 `none`，唯一写入口是上面那个
            // 两档选择器（`MIGRATION_GUARD_TIERS`），所以它永远到不了 `'side-eval'`。
            // 保留而不删是 **fail-closed**：万一将来有人把它重新接上，宿主会用
            // `redline/l1-retired` 明确拒绝（`redline-carrier-ops.ts`），比在这里静默
            // 回落成 L0 好。**恢复路径不经过这里** —— 老卡的档位由宿主 `l1SummaryOf`
            // 合成 summary（`runId: 'l1:…'`, `guardTier: 'side-eval'`），再由状态卡渲染
            // （`contextView` / `supervisorDock`）。所以这一档的标题必须留着。
              : childTier === 'side-eval'
                ? await (childWorktreeIntent === undefined
                  ? props.start(...head, childRuleText, 'runtime', 'side-eval')
                  : props.start(...head, childRuleText, 'runtime', 'side-eval', undefined, childWorktreeIntent))
                : anchor.trim() === ''
                // L0：纯净迁移也能可选工作树（T4-A1/A3）。没有意图时保持老形状
                // （4 个参数，一个 `undefined` 都不多发）；有意图时只把最后一个
                // 位置参数补上，中间的档位/runId 明确是 `undefined`。
                  ? await (childWorktreeIntent === undefined
                    ? props.start(...head)
                    : props.start(...head, undefined, undefined, undefined, undefined, childWorktreeIntent))
                  : await (childWorktreeIntent === undefined
                    ? props.start(...head, anchor, anchorMode)
                    : props.start(...head, anchor, anchorMode, undefined, undefined, childWorktreeIntent))
          if (startGeneration.current !== mine) return
          startingRef.current = false
          setBusy(false)
          if (!answer.ok) { setError({ code: answer.code, message: answer.message }); return }
          // The child is visible in the card's live index; do not replace the
          // confirmation with a second success screen that hides that outcome.
          close()
        } catch (cause) {
          // 宿主调用抛错也必须复位 busy，不能把确认按钮永久禁用（P2-2）。
          if (startGeneration.current !== mine) return
          startingRef.current = false
          setBusy(false)
          setError({ code: 'redline/internal', message: cause instanceof Error ? cause.message : String(cause) })
        }
      })()
      return true
    }, [
      anchor, anchorMode, busy, childAnchored, childRuleText, childTier, close, finalText,
      legacyPlan, plan, refused, selectedEffort, selectedModel, props.start, task, childRunId,
      childWorktreeIntent, childLedgerKey,
    ])
    // 异步分支（确认时先跑体检）在 await 之后才发车：用 ref 指向最新一次渲染的
    // launchChild，避免预检期间用户手改最终全文/首条任务后仍用点击时的旧值发车。
    const launchChildRef = useRef(launchChild)
    launchChildRef.current = launchChild

    /** 预检快照 → 宿主体检输入：只从快照取值，保证「拍下的就是发送的」（P2-1）。 */
    const preflightPayloadOf = (snapshot: ChildPreflightSnapshot): GuardPreflightInput => ({
      // L2 的任务表就是督导参数：scope 的顶层路径检查靠它（L1 没有任务表，如实传空）。
      tasks: snapshot.tier === 'supervised' ? snapshot.taskRows : [],
      probes: [],
      ...(snapshot.evaluator === null ? {} : { evaluator: snapshot.evaluator }),
      visualEnabled: false,
      acceptance: snapshot.acceptance,
      // 体检第 1 项要判「目标有完成的样子」：对话框里有原文就传原文。
      ...(snapshot.goal.trim() === '' ? {} : { goal: snapshot.goal }),
      // 第 7 项只认卡上的成本量级；空串不发送（宿主按缺失判红，不在这里补假值）。
      ...(snapshot.costEstimate.trim() === '' ? {} : { costEstimate: snapshot.costEstimate }),
      // 第 7 行 `worktree.service`（T4-C6）：只要这一轮确实带着工作树意图就体检它 —— 同一个
      // 事实喂给预览、体检与发车，三处不会分叉。
      ...(snapshot.worktreeIntent === null ? {} : { worktree: true }),
      ...(snapshot.worktreeIntent?.worktreeFrom === undefined ? {} : { worktreeFrom: snapshot.worktreeIntent.worktreeFrom }),
      ...(snapshot.runId === '' ? {} : { runId: snapshot.runId }),
    })

    /**
     * L1/L2 迁移的体检：显式接收点击时拍下的快照，只发这份输入。
     * await 之后若 preflightGen 已变（输入/档位/预览/台账/模型任一变化）返回 null，
     * 旧报告不写回界面、更不能给新输入放行。
     */
    const runChildPreflight = async (snapshot: ChildPreflightSnapshot): Promise<PreflightReport | null> => {
      const check = launchGateRef.current?.preflightFn ?? props.preflight
      if (check === undefined) return null
      const mine = preflightGen.current
      childPreflightError.current = null
      preflightReportKeyRef.current = null
      setChildPreflight({ status: 'running' })
      let answer: Awaited<ReturnType<NonNullable<ChildCardProps['preflight']>>>
      try {
        answer = await check(preflightPayloadOf(snapshot))
      } catch (cause) {
        if (preflightGen.current !== mine) return null
        const reason = cause instanceof Error ? cause.message : String(cause)
        childPreflightError.current = reason
        setChildPreflight({ status: 'failed', error: reason })
        return null
      }
      if (preflightGen.current !== mine) return null
      if (!answer.ok) {
        const reason = answer.message.trim() === '' ? answer.code : answer.message
        childPreflightError.current = reason
        setChildPreflight({ status: 'failed', error: reason })
        return null
      }
      preflightReportKeyRef.current = JSON.stringify(snapshot)
      setChildPreflight({ status: 'done', report: answer.value })
      return answer.value
    }

    /**
     * 等待当前预览就绪（plan=null 的重预览窗口，含 220ms 防抖）。
     * 对话框关闭、预览失败（已有错误提示）或档位/台账缺字段（已有可见原因）时返回 false，不空转。
     */
    const waitForChildPlan = async (token: number): Promise<boolean> => {
      for (;;) {
        if (!mountedRef.current || preflightLoopToken.current !== token) return false
        const gate = launchGateRef.current
        if (gate === null || !gate.open) return false
        if (gate.plan !== null) return true
        if (gate.error !== null || gate.guardReason !== null) return false
        // 定时器句柄可取消：卸载/关闭时要清掉并在清理里 resolve(false)，不留永久轮询。
        const ok = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            if (planPollRef.current?.timer === timer) planPollRef.current = null
            resolve(true)
          }, 20)
          planPollRef.current = { timer, resolve }
        })
        if (!ok) return false
      }
    }

    /**
     * 确认/重试的统一异步流程（P2-1）：
     *   拍快照 → 预检（只发快照）→ await 后核对 preflightGen 与当前快照 key；
     *   输入/预览变过就丢弃旧报告，等新预览就绪后用新输入重新预检；旧绿灯不得放行新输入。
     *   全绿才真正发车；红/黄灯交给界面等人决定；失败原因留在体检面板（不静默 return）。
     */
    const startChildPreflightThenLaunch = (ackOnGreen: boolean): void => {
      // P2-5：同步单飞。重复确认/重试（同一 tick 或旧循环仍在途）复用当前循环，
      // 不允许两个循环同时对同一/新旧快照预检并各自调用 launchChild。
      if (preflightLoopActiveRef.current) return
      preflightLoopActiveRef.current = true
      const token = ++preflightLoopToken.current
      void (async () => {
        try {
          for (;;) {
            if (!mountedRef.current || preflightLoopToken.current !== token) return
            const gate = launchGateRef.current
            if (gate === null || !gate.open) return
            if (gate.plan === null) {
              if (!await waitForChildPlan(token)) return
              continue
            }
            // P2-1：预检失败态（childPreflightFailed）本身不是拒绝重试的理由；
            // 这里只看真正不可继续的条件：发车在途 / 方案本身拒绝。
            if (gate.busy || gate.plan.refusal !== null) return
            const snapshot = gate.snapshot
            const key = gate.key
            const mine = preflightGen.current
            const report = await runChildPreflight(snapshot)
            if (!isMounted() || preflightLoopToken.current !== token) return
            const after = launchGateRef.current
            if (after === null || !after.open) return
            // 预检在途输入/预览/档位/台账/档位变了：旧报告作废，重新等预览并按新输入重新预检。
            if (preflightGen.current !== mine || after.key !== key) continue
            if (report === null) return
            if (after.plan === null) continue
            if (after.refused || after.busy) return
            // 体检红灯是硬门；checks 红/黄仍按旧规则等人看见。
            if (examBlockOf(report) !== null) return
            if (report.checks.some(check => check.level === 'red' || check.level === 'yellow')) return
            if (ackOnGreen) childPreflightAck.current = true
            if (!launchChildRef.current()) {
              if (launchGateRef.current?.plan === null) continue
              return
            }
            return
          }
        } finally {
          if (preflightLoopToken.current === token) preflightLoopActiveRef.current = false
        }
      })()
    }

    /**
     * L2 第一步：先建督导台账（`guard.prepare`），拿到 runId 之后预览/发车才能带它。
     *
     * 重试时把已有 runId 带回去（宿主的 `runId` 是"重写这个目录"），这样失败重来
     * 不会在磁盘上留下一串没人挂载的孤儿运行目录。
     */
    const prepareChildRun = useCallback(() => {
      if (childTier !== 'supervised' || childPrepare.status === 'preparing' || prepareActiveRef.current) return
      if (childGoal.trim() === '' || childAcceptance.trim() === '' || childDiscipline.trim() === ''
        || childTasks.trim() === '') return
      const gate = launchGateRef.current
      if (gate === null) return
      const snapshot = gate.snapshot
      // P2-3（复审 r6）：准备在途校验用与实际 prepareGuard 载荷同源的规范化 key。
      // 未勾选工作树时载荷根本没有 worktreeMode/From/Base，readRepo 迟到只改派生值，
      // 不能因此把已成功拿到的 runId 作废；勾选时 mode/from 变化才使 key 改变。
      const key = gate.ledgerKey
      const mine = preflightGen.current
      prepareActiveRef.current = true
      const token = ++prepareToken.current
      setChildPrepare({ status: 'preparing' })
      setError(null)
      /** 准备途中快照 key 真变了：作废本次准备，复位可操作状态并要求重新准备。 */
      const abandon = (): void => {
        if (!mountedRef.current || prepareToken.current !== token) return
        childPreparedLedgerKeyRef.current = null
        childPreparedFactsRef.current = null
        invalidateChildPreflight()
        // 清掉旧 runId 让「还没有督导台账……先点准备」的既有提示可见，迫使重新准备。
        setChildRunId('')
        setChildPrepare({ status: 'idle' })
      }
      void (async () => {
        try {
        // 顺序是「先体检、再建台账」（docs/30）：体检只读，红灯或体检失败都不留任何
        // 运行目录。没有 preflight 能力的组合（独立渲染/demo）才走历史路径。
          let exam: ExamReport | undefined
          if (props.preflight !== undefined) {
            const report = await runChildPreflight(snapshot)
            if (!mountedRef.current || prepareToken.current !== token) return
            // 输入在准备途中变了：本次准备作废，复位可操作状态（不把 preparing 留在界面上）。
            if (preflightGen.current !== mine || launchGateRef.current?.ledgerKey !== key) { abandon(); return }
            if (report === null) {
              setChildPrepare({
                status: 'failed',
                error: childPreflightError.current ?? t('guard.child.prepareExamFailed'),
              })
              return
            }
            const block = examBlockOf(report)
            if (block !== null) {
              setChildPrepare({
                status: 'failed',
                error: block.kind === 'missing' ? t('guard.exam.missing') : t('guard.exam.redsTitle', { count: block.items.length }),
              })
              return
            }
            exam = report.exam
          }
          // P2-3：台账载荷全部来自点击时拍下的快照，不用闭包里可能已过期的状态；
          // 模型/工作树模式/基础分支必须与界面快照冻结成同一份事实。
          const answer = await props.prepareGuard({
            task: snapshot.task, goal: snapshot.goal, acceptance: snapshot.acceptance, discipline: snapshot.discipline,
            tasks: snapshot.tasks,
            // 工作树开关与基础分支就是这份台账的一部分（`docs/23` §4.6-1）：人改了
            // 模式或基础分支，`invalidateChildRun` 会把 runId 清掉，这里重新冻结。
            ...(snapshot.worktreeChecked
              ? {
                worktree: true,
                worktreeMode: snapshot.worktreeMode,
                ...(snapshot.worktreeFrom === null ? {} : { worktreeFrom: snapshot.worktreeFrom }),
              }
              : {}),
            ...(snapshot.runId === '' ? {} : { runId: snapshot.runId }),
            ...(snapshot.evaluator === null ? {} : { evaluator: snapshot.evaluator }),
            // 双绿门：台账与体检报告一起冻结，宿主先核对指纹与 8 项无红再建目录。
            ...(exam === undefined ? {} : { exam }),
          })
          if (!mountedRef.current || prepareToken.current !== token) return
          // P2-3：await 途中事实变化会改变规范化台账 key（不经过 preflightGen）；
          // 未勾选工作树时 readRepo 迟到不改台账载荷，不得误废成功结果。
          if (preflightGen.current !== mine || launchGateRef.current?.ledgerKey !== key) { abandon(); return }
          if (!answer.ok) {
            setChildPrepare({ status: 'failed', error: answer.message.trim() === '' ? answer.code : answer.message })
            return
          }
          // P2-5：台账成功即记录它冻结的事实 key；此后当前事实与它不等（换模型/推理档、
          // 仓库事实迟到、models 更新改变 selectedModel）就视为未准备，必须重新 prepare。
          const frozenFacts = childLedgerFactsOf(snapshot)
          childPreparedFactsRef.current = frozenFacts
          childPreparedLedgerKeyRef.current = childLedgerKeyOf(frozenFacts)
          setChildRunId(answer.value.runId)
          setChildPrepare({ status: 'ready' })
          // runId 进确认指纹：旧的预览与旧体检结果都不能继续用。
          generation.current += 1
          invalidateChildPreflight()
          setPlan(null)
        // prepareGuard / 体检阶段 reject 也必须复位准备态：既不能把按钮永久卡在
        // preparing，也不能留下未处理的 Promise rejection，且保留具体报错文本。
        } catch (caught) {
          if (!mountedRef.current || prepareToken.current !== token) return
          if (preflightGen.current !== mine || launchGateRef.current?.ledgerKey !== key) { abandon(); return }
          const message = caught instanceof Error ? caught.message : String(caught)
          setChildPrepare({
            status: 'failed',
            error: message === '' ? t('guard.child.prepareExamFailed') : message,
          })
        // 台账就绪会触发重预览；手改全文同样不能被清掉。
        } finally {
          if (prepareToken.current === token) prepareActiveRef.current = false
        }
      })()
    }, [
      childAcceptance, childCostEstimate, childDiscipline, childGoal, childPrepare.status, childRunId,
      childTasks, childTier, props.prepareGuard, props.preflight, task, childWorktree, childWorktreeMode,
      childWorktreeFrom, t,
    ])

    /** 红灯/黄灯下人的明确放行（只对**预检 checks** 有效；体检红灯不在豁免范围）。 */
    const proceedAfterChildPreflight = (): void => {
      const report = childPreflight.report
      if (report === undefined || examBlockOf(report) !== null) return
      const gateKey = launchGateRef.current?.key ?? null
      if (preflightReportKeyRef.current !== gateKey) {
        // 报告不属于当前输入：绝不拿旧报告放行；清掉并让界面重新体检。
        invalidateChildPreflight()
        return
      }
      childPreflightAck.current = true
      launchChild()
    }
    const retryChildPreflight = (): void => {
      // P2-1：只被发车在途、不可重试的方案拒绝挡住；预检失败态（refused 里的
      // childPreflightFailed）不是拒绝理由，否则失败面板的「重新体检」恒为空操作。
      if (busy || (plan !== null && plan.refusal !== null)) return
      if (plan === null) {
        // L2 初始准备失败时还没有台账，preview 因缺 runId 为 null：重试整个准备流程
        //（它先体检再建台账），否则重试按钮在 plan===null 下永远发不出第二次体检。
        if (childTier === 'supervised' && childRunId.trim() === '' && childPrepare.status === 'failed') {
          prepareChildRun()
          return
        }
        startChildPreflightThenLaunch(true)
        return
      }
      startChildPreflightThenLaunch(true)
    }
    const confirm = useCallback(() => {
      if (busy || plan === null || refused || childPreflight.status === 'running') return
      // L0 勾了工作树也要体检（T4-C6）：`worktree.service` 是这次发车唯一会
      // 真的在磁盘上建东西的动作，跳过它等于把红/黄灯留给发车之后。
      const wantsPreflight = childAnchored || childWorktreeIntent !== undefined
      if (!wantsPreflight || props.preflight === undefined) {
        launchChild()
        return
      }
      if (childPreflightAck.current) {
        // 人工放行必须对应当前输入下的全绿报告；输入变了就不认这份 ack，重新体检。
        const report = childPreflight.report
        const gateKey = launchGateRef.current?.key ?? null
        if (report !== undefined && examBlockOf(report) === null && preflightReportKeyRef.current === gateKey) {
          launchChild()
          return
        }
        invalidateChildPreflight()
      }
      startChildPreflightThenLaunch(false)
    }, [busy, childAnchored, childPreflight.status, childWorktreeIntent, launchChild, plan, props.preflight, refused])

    // ⚠️ 口径跟 demo（`renderOrch()` 的 `state === 'running' || state === 'idle'`）：
    // 「活跃」= **在场的子会话**（运行中 + 空闲），**不是**"只有正在跑的" ——
    // 2026-10-07 真机读数时发现我们原先少算了一半（只在 `open` 为真时计数）。
    const active = props.rows.filter(row => row.live === true).length
    // Ordinary carrier sessions are root sessions and do not consume Agent Team member capacity.
    const scale = t('child.bmeta', { a: active, n: props.rows.length })
    const errKey = error === null ? null : `redline.err.${error.code.replace('redline/', '')}`
    const errText = error === null ? null : error.code === 'redline/internal' && error.message !== ''
      ? `${t(errKey ?? 'redline.err.internal')}：${error.message}`
      : t(errKey ?? 'redline.err.internal')

    return h('div', { className: 'redline-card', 'data-redline-card': 'child' },
      h('div', { className: 'redline-card-title' },
        h('div', { className: 'redline-orch-titles' },
          h('div', { className: 'redline-orch-title-row' },
            h('span', { className: 'redline-card-title-text' }, t('child.title')),
          ),
        ),
        h('div', { className: 'redline-orch-metrics' },
          h('span', { className: 'redline-card-scale redline-orch-metric' }, scale),
        ),
      ),

      h('section', { className: 'redline-orch-launch', 'data-redline-block': 'spawn' },
        h('div', { className: 'redline-orch-copy' },
          h('div', { className: 'redline-orch-launch-row' },
            h('h3', { className: 'redline-orch-launch-title' }, t('child.spawn.head')),
            h('span', { className: 'redline-orch-launch-hint' }, t('child.spawn.hint')),
          ),
          h('p', { className: 'redline-orch-launch-note' }, t('child.spawn.note')),
          blockedKey !== null ? h('p', { className: 'redline-orch-launch-note' }, t(blockedKey)) : null,
        ),
        h('div', { className: 'redline-orch-actions' },
          h('button', {
            type: 'button',
            className: 'redline-orch-open',
            'data-redline-spawn': '1',
            disabled: blockedKey !== null,
            onClick: () => { setTask(''); setOpen(true) },
          }, t('child.spawn.button')),
          h('button', {
            type: 'button',
            className: 'redline-orch-open redline-anchor-open',
            'data-redline-anchor-open': '1',
            disabled: blockedKey !== null,
            onClick: () => { setAnchorOpen(true) },
          }, t('anchor.entryButton'))),
      ),

      h('section', { 'data-redline-block': 'children' },
        h('div', { className: 'redline-orch-listhead' },
          h('span', null, t('child.list.head')),
          h('span', null, t('child.list.hint'))),
        props.originsError === undefined || props.originsError === null
          ? null
          : h('div', { className: 'redline-cap', 'data-redline-origins-error': props.originsError },
            t('redline.err.' + props.originsError.replace('redline/', ''))),
        props.rows.length === 0
          ? h('div', { className: 'redline-orch-empty' }, t('child.empty'))
          : h('div', { className: 'redline-orch-list' }, props.rows.map((row) => {
            const state = stateOf(row)
            const clock = clockOf(row.createdAt)
            return h('div', { className: 'redline-orch-row', key: row.id, 'data-redline-child': row.id },
              h('div', { className: 'redline-orch-main' },
                // 方形图标位（v0 的 `.sessionCardAvatar`）：纯装饰，不承载文案。
                h('span', { className: 'redline-orch-avatar', 'aria-hidden': 'true' }, '↗'),
                h('div', { className: 'redline-orch-content' },
                  h('div', { className: 'redline-orch-id' },
                    h('span', { className: 'redline-snapid' }, row.short),
                    h('span', { className: 'redline-chip-soft' }, t('child.mode.' + row.mode)),
                    // 来源（M5-12）：三态各自一句 —— 台账里有说是哪条路；没有说"不是在这儿开的"；
                    // 台账读不出来说"来源未知"。**不猜**（官方目录里没有来源字段，docs/01 F59）。
                    (() => {
                      const known = row.via === 'ordinary-session' || props.originsKnown !== false
                      const tone = !known ? 'unknown' : row.via == null ? 'other' : 'own'
                      const key = !known
                        ? 'child.src.unknown'
                        : row.via === 'ordinary-session' ? 'child.src.own.carrier'
                          : row.via === 'official-member' ? 'child.src.own.official'
                            : row.via === 'bare-child' ? 'child.src.own.bare' : 'child.src.other'
                      return h('span', { className: 'redline-src redline-src-' + tone, 'data-redline-src': tone, title: t('child.src.tip') }, t(key))
                    })(),
                    clock === null ? null : h('span', { className: 'redline-orch-clock' }, clock),
                  ),
                  row.label === '' ? null : h('p', { className: 'redline-orch-note' }, row.label),
                  h('span', { className: 'redline-orch-subnote' }, t(state.hint)),
                ),
              ),
              // 状态胶囊靠右（v0 的 `.sessionStatus`）。
              h('span', { className: 'redline-badge-state' + (state.tone === 'run' ? ' redline-badge-state-run' : '') },
                h('i', { className: 'redline-mstat redline-mstat-' + state.tone }),
                t(state.key)),
            )
          })),
      ),

      h(AnchorDialog, {
        open: anchorOpen,
        models: props.models ?? [],
        t,
        planAnchor: props.planAnchor,
        readRepo: props.readRepo,
        prepareGuard: props.prepareGuard,
        startAnchor: props.startAnchor,
        ...(props.preflight === undefined ? {} : { preflight: props.preflight }),
        openSession: props.openSession,
        onClose: () => { setAnchorOpen(false) },
      }),

      open
        ? h('div', {
          className: 'redline-modal-backdrop',
          onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
            // 发车在途（busy）禁止点遮罩关闭：迟到回包会被丢弃，提前关掉只会留下未确认的发车（P2-2）。
            if (event.target === event.currentTarget && !busy) close()
          },
        }, h('div', { className: 'redline-modal-card', role: 'dialog', 'aria-modal': 'true', 'data-redline-confirm': '1' },
          // 结构照抄 v0 定稿：固定标题栏 → 只有中间可滚 → 固定底栏。
          h('div', { className: 'redline-modal-head' },
            h('h2', { className: 'redline-modal-title' }, t('child.confirm.title')),
            h('button', { type: 'button', className: 'redline-modal-close', disabled: busy, onClick: close }, '×'),
          ),
          h('div', { className: 'redline-confirm-body' },
            h('p', { className: 'redline-confirm-intro' }, t('child.confirm.intro')),
            plan === null
              ? h('div', { className: 'redline-cap' }, t('child.confirm.preparing'))
              : h('div', { className: 'redline-confirm-summary' },
                plan.items.filter(item => item.label !== '新会话配置与回程').map(item => h('div', { key: item.label },
                  h('strong', null, item.label + '：'),
                  h('span', null, item.text))),
                plan.metrics === null || typeof plan.metrics.bytes !== 'number'
                  ? null
                  : h('div', { 'data-redline-first-task': String(finalBytes) },
                    t('child.confirm.metrics', { bytes: finalBytes, edits: plan.metrics.edits })),
                // 默认方案统计（C16）。缺 counts = 老宿主：只报草稿读数并**明说**这不是体检统计。
                counts === null
                  ? h('div', {
                    className: 'redline-plan-counts redline-plan-counts-legacy',
                    'data-redline-plan-counts-legacy': String(props.carriedCount),
                  }, h('span', { className: 'redline-cap' }, t('child.counts.legacy', { carried: props.carriedCount })))
                  : h('div', {
                    className: 'redline-plan-counts',
                    'data-redline-plan-counts': `${String(counts.carried)}/${String(counts.deleted)}/${String(counts.trimmed)}/${String(counts.kept)}`,
                  },
                  h('span', null, t('child.counts.line', {
                    carried: counts.carried, deleted: counts.deleted, trimmed: counts.trimmed, kept: counts.kept,
                  })),
                  h('span', { className: 'redline-cap' }, t('child.counts.noSavings')),
                  plan.diagnosticStale === true
                    ? h('span', { className: 'redline-cap', 'data-redline-plan-stale': '1' }, t('child.counts.stale'))
                    : null,
                  finalEdited
                    ? h('span', { className: 'redline-cap', 'data-redline-plan-counts-degraded': '1' }, t('child.counts.defaultOnly'))
                    : null),
                // 逐条去向：回答"这一条为什么没进新会话"。默认折叠，避免几百条把确认框撑爆。
                excludedEntries === null
                  ? null
                  : h('details', {
                    className: 'redline-plan-excluded',
                    'data-redline-plan-excluded': String(excludedEntries.length),
                  },
                  h('summary', null, excludedEntries.length === 0
                    ? t('child.excluded.none')
                    : t('child.excluded.title', { count: excludedEntries.length })),
                  excludedEntries.length === 0
                    ? null
                    : h('ul', null, excludedEntries.slice(0, 50).map(entry => h('li', {
                      key: entry.key,
                      'data-redline-plan-excluded-key': entry.key,
                      'data-redline-plan-excluded-action': entry.action,
                    },
                    h('code', null, entry.key),
                    h('span', null, entry.action === 'deleted'
                      ? ' · ' + t('child.excluded.deleted')
                      : ' · ' + t('child.excluded.trimmed', { reason: entry.reason ?? '' }))))),
                  excludedEntries.length > 50
                    ? h('div', { className: 'redline-cap', 'data-redline-plan-excluded-more': String(excludedEntries.length - 50) },
                      t('child.excluded.more', { count: excludedEntries.length - 50 }))
                    : null)),
            // 空任务时宿主会拒绝（`redline/empty-task`）：按钮禁用即可，**不再把那句拒绝话术打在弹窗里**
            // （用户 2026-10-08：「子会话的第一句话必须由你自己写……可以去掉」）。
            // 拒绝这件事仍然可观测（`data-redline-refusal` 挂在任务块上），只是不再占版面。
            h('label', {
              className: 'redline-confirm-task',
              ...(plan !== null && plan.refusal !== null ? { 'data-redline-refusal': plan.refusal.code } : {}),
            },
            h('span', { className: 'redline-confirm-task-label' }, t('child.confirm.taskLabel')),
            h('span', { className: 'redline-confirm-task-hint' }, t('child.confirm.taskHint')),
            h('textarea', {
              rows: 3,
              'data-redline-task': '1',
              placeholder: t('child.confirm.taskPlaceholder'),
              value: task,
              onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                generation.current += 1
                invalidateChildPreflight()
                setTask(event.target.value)
                setPlan(null)
                // 手改全文不在改字段时清空：重预览会按手改状态决定是否覆盖。
                // P1：不再在未手选模型时清空 selectedRoute/Effort（旧代码让 L2 准备前 evaluator 为 null，
                // 准备成功后预览回填默认模型又把 evaluator 变异，误清刚建好的 runId）。
                setError(null)
              },
            })),
            legacyPlan ? null : h('label', { className: 'redline-confirm-task redline-confirm-anchor' },
              h('span', { className: 'redline-confirm-task-label' }, t('child.confirm.anchorLabel')),
              h('span', { className: 'redline-confirm-task-hint' }, t('child.confirm.anchorHint')),
              h('span', { className: 'redline-confirm-anchor-modes', role: 'group' },
                h('button', {
                  type: 'button',
                  className: 'redline-confirm-mode-btn' + (anchorMode === 'message' ? ' redline-confirm-mode-on' : ''),
                  'data-redline-anchor-mode': 'message',
                  onClick: () => {
                    generation.current += 1
                    invalidateChildPreflight()
                    setAnchorMode('message')
                    setPlan(null)
                    setError(null)
                  },
                }, t('child.confirm.anchorModeMessage')),
                h('button', {
                  type: 'button',
                  className: 'redline-confirm-mode-btn' + (anchorMode === 'runtime' ? ' redline-confirm-mode-on' : ''),
                  'data-redline-anchor-mode': 'runtime',
                  disabled: anchor.trim() === '',
                  title: anchor.trim() === '' ? t('child.confirm.anchorModeRuntimeDisabled') : t('child.confirm.anchorModeRuntimeHint'),
                  onClick: () => {
                    if (anchor.trim() === '') return
                    generation.current += 1
                    invalidateChildPreflight()
                    setAnchorMode('runtime')
                    setPlan(null)
                    setError(null)
                  },
                }, t('child.confirm.anchorModeRuntime'))),
              anchorMode === 'runtime'
                ? h('span', { className: 'redline-confirm-task-hint', 'data-redline-anchor-runtime-note': '1' }, t('child.confirm.anchorModeRuntimeHint'))
                : null,
              h('textarea', {
                rows: 2,
                'data-redline-anchor': '1',
                placeholder: t('child.confirm.anchorPlaceholder'),
                value: anchor,
                onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                  generation.current += 1
                  invalidateChildPreflight()
                  setAnchor(event.target.value)
                  setPlan(null)
                  setError(null)
                },
              })),
            h('div', {
              className: 'redline-confirm-task redline-guard-tier-block',
              'data-redline-child-guard': childTier,
            },
            h('span', { className: 'redline-confirm-task-label' }, t('child.confirm.guardTierLabel')),
            h('span', { className: 'redline-confirm-task-hint' }, t('guard.child.tierHint')),
            // 迁移弹窗只给 L0/L2 两项：L1 已从界面移除（词表不动，旧 run 照常读）。
            h(GuardTierPicker, {
              value: childTier, onChange: changeChildTier, t, name: 'child', tiers: MIGRATION_GUARD_TIERS,
            }),
            childAnchored
              ? [
                h('label', { key: 'goal', className: 'redline-guard-field' },
                  h('span', { className: 'redline-confirm-task-label' }, t('guard.field.goal')),
                  h('textarea', {
                    rows: 2, 'data-redline-child-goal': '1', value: childGoal,
                    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                      generation.current += 1
                      invalidateChildPreflight()
                      setChildGoal(event.target.value)
                      invalidateChildRun()
                      setPlan(null)
                    },
                  })),
                h('label', { key: 'acceptance', className: 'redline-guard-field' },
                  h('span', { className: 'redline-confirm-task-label' }, t('guard.field.acceptance')),
                  h('textarea', {
                    rows: 3, 'data-redline-child-acceptance': '1', value: childAcceptance,
                    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                      generation.current += 1
                      invalidateChildPreflight()
                      setChildAcceptance(event.target.value)
                      invalidateChildRun()
                      setPlan(null)
                    },
                  })),
                // 体检第 7 项（成本量级）：缺它就不建台账；与目标/验收一起作废旧 run。
                h('label', { key: 'cost', className: 'redline-guard-field', 'data-redline-child-cost-row': '1' },
                  h('span', { className: 'redline-confirm-task-label' }, t('anchor.costLabel')),
                  h('span', { className: 'redline-confirm-task-hint' }, t('anchor.costHint')),
                  h('textarea', {
                    rows: 2, 'data-redline-child-cost': '1', value: childCostEstimate,
                    placeholder: t('anchor.costPlaceholder'),
                    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                      generation.current += 1
                      invalidateChildPreflight()
                      setChildCostEstimate(event.target.value)
                      invalidateChildRun()
                      setPlan(null)
                    },
                  })),
                h('label', { key: 'discipline', className: 'redline-guard-field' },
                  h('span', { className: 'redline-confirm-task-label' }, t('guard.field.discipline')),
                  h('textarea', {
                    rows: 4, 'data-redline-child-discipline': '1', value: childDiscipline,
                    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                      generation.current += 1
                      invalidateChildPreflight()
                      setChildDiscipline(event.target.value)
                      invalidateChildRun()
                      setPlan(null)
                    },
                  })),
              ]
              : null,
            // 工作树开关（T4-C6）：
            //   · L2 恒有（走台账，两种布局都真）；
            //   · L0 现在也开放**可选** DSH 工作树，但只在服务读数到手之后才渲染：
            //     读数未到时先不画，免得先按兼容模式措辞再换成 DSH；
            //   · L0 + 服务不可用 → 开关禁用并说明原因（没有 `.guard/worktrees` 可回落）；
            //   · L1 已不可选，不渲染。
            childTier === 'supervised'
              ? h(WorktreeOptions, {
                key: 'worktree',
                t,
                repo: childRepo,
                checked: childWorktree,
                onChecked: (next: boolean) => {
                  childWorktreeTouched.current = true
                  generation.current += 1
                  invalidateChildPreflight()
                  setChildWorktree(next)
                  // 换模式 = 换台账：旧 runId 不能继续描述这一轮。
                  invalidateChildRun()
                  setPlan(null)
                },
                base: childWorktreeBase,
                onBase: (next: string) => {
                  childWorktreeBaseTouched.current = true
                  generation.current += 1
                  invalidateChildPreflight()
                  setChildWorktreeBase(next)
                  invalidateChildRun()
                  setPlan(null)
                },
                name: 'child',
              })
              : childTier === 'none' && childRepo !== null
                ? h(WorktreeOptions, {
                  key: 'worktree',
                  t,
                  repo: childRepo,
                  // L0 只有一种实现：DSH 原生池。措辞不跟着服务读数走。
                  wording: 'dsh',
                  checked: childWorktree,
                  onChecked: (next: boolean) => {
                    childWorktreeTouched.current = true
                    generation.current += 1
                    invalidateChildPreflight()
                    setChildWorktree(next)
                    setPlan(null)
                  },
                  base: childWorktreeBase,
                  onBase: (next: string) => {
                    childWorktreeBaseTouched.current = true
                    generation.current += 1
                    invalidateChildPreflight()
                    setChildWorktreeBase(next)
                    setPlan(null)
                  },
                  disabled: !childDshWorktree,
                  ...(childDshWorktree ? {} : { reason: t('worktree.l0NeedsService') }),
                  name: 'child',
                })
                : null,
            childTier === 'supervised'
              ? [
                h('label', { key: 'tasks', className: 'redline-guard-field' },
                  h('span', { className: 'redline-confirm-task-label' }, t('guard.child.tasksLabel')),
                  h('span', { className: 'redline-confirm-task-hint' }, t('guard.child.tasksHint')),
                  h('textarea', {
                    rows: 5, 'data-redline-child-tasks': '1', value: childTasks,
                    placeholder: t('anchor.supervisorTasksPlaceholder'),
                    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                      generation.current += 1
                      invalidateChildPreflight()
                      setChildTasks(event.target.value)
                      invalidateChildRun()
                      setPlan(null)
                    },
                  })),
                // 第二步：先建台账拿到 runId，再预览/发车（U16 的 carrier 接受 guardRunId）。
                h('div', {
                  key: 'run', className: 'redline-guard-run-row', 'data-redline-child-run': childPrepare.status,
                },
                h('span', { className: 'redline-confirm-task-label' }, t('guard.child.runLabel')),
                h('span', { className: 'redline-confirm-task-hint' }, t('guard.child.runHint')),
                h('button', {
                  key: 'prepare', type: 'button',
                  className: 'redline-confirm-btn redline-confirm-btn-cancel',
                  'data-redline-child-prepare': '1',
                  disabled: childPrepare.status === 'preparing' || childTierMissing.length > 0,
                  ...(childTierMissing.length === 0
                    ? {}
                    : { title: t('guard.tier.missing', { fields: childTierMissing.join(' / ') }) }),
                  onClick: prepareChildRun,
                }, t(childPrepare.status === 'preparing' ? 'guard.child.preparing' : 'guard.child.prepare')),
                h('input', {
                  key: 'run-id', type: 'text',
                  className: 'redline-guard-run-input',
                  'data-redline-child-run-id': '1',
                  'aria-label': t('guard.child.runLabel'),
                  placeholder: t('guard.child.runPlaceholder'),
                  value: childRunId,
                  // P2-2：发车在途禁用 runId 输入；否则清空它会让切换出口出现并 close() 丢掉回包。
                  disabled: busy,
                  onChange: (event: ChangeEvent<HTMLInputElement>) => {
                    if (busy) return
                    generation.current += 1
                    invalidateChildPreflight()
                    // P2-2：手改 runId 仍保留，但必须重新绑定到当前台账事实（而不是把 key 清成 null
                    // 后失去 stale 保护）；清空成空串时则解除绑定。
                    if (event.target.value.trim() === '') {
                      childPreparedLedgerKeyRef.current = null
                      childPreparedFactsRef.current = null
                    } else {
                      childPreparedFactsRef.current = childLedgerFacts
                      childPreparedLedgerKeyRef.current = childLedgerKeyOf(childLedgerFacts)
                    }
                    setChildRunId(event.target.value)
                    setChildPrepare({ status: 'idle' })
                    setPlan(null)
                  },
                }),
                childPrepare.status === 'failed'
                  ? h('div', {
                    key: 'prepare-err', className: 'redline-editor-err', role: 'alert',
                    'data-redline-child-prepare-error': '1',
                  }, t('guard.child.prepareFailed', { reason: childPrepare.error ?? '' }))
                  : null,
                childPrepare.status === 'ready' && childRunId.trim() !== ''
                  ? h('div', {
                    key: 'run-ready', className: 'redline-guard-run-hint',
                    'data-redline-child-run-ready': childRunId,
                  }, t('guard.child.runReady', { runId: childRunId }))
                  : null),
                plan !== null && plan.config?.agentPreset !== undefined
                  ? h('div', {
                    key: 'preset-note', className: 'redline-guard-run-hint',
                    'data-redline-child-preset': plan.config.agentPreset,
                  }, `${t('anchor.presetLabel')}：${plan.config.agentPreset} · ${t('anchor.presetKeptHint')}`)
                  : null,
                // 拿不到 runId 时的唯一出路：改走「新建带规则的对话」，而不是假装能挂载。
                childRunId.trim() === ''
                  ? h('button', {
                    key: 'switch', type: 'button',
                    className: 'redline-confirm-btn redline-confirm-btn-ok',
                    'data-redline-guard-switch-anchor': '1',
                    // P2-2：发车在途禁止走这条会 close() 的出口；迟到回包必须留在本确认框处理。
                    disabled: busy,
                    onClick: () => {
                      if (busy) return
                      close()
                      setAnchorOpen(true)
                    },
                  }, t('guard.child.switchAnchor'))
                  : null,
              ]
              : null,
            childGuardReason === null
              ? null
              : h('div', { className: 'redline-editor-err', role: 'alert', 'data-redline-guard-missing': '1' }, childGuardReason)),
            h(PreflightPanel, {
              status: childPreflight.status,
              ...(childPreflight.report === undefined ? {} : { report: childPreflight.report }),
              ...(childPreflight.error === undefined ? {} : { error: childPreflight.error }),
              t,
              // 体检红灯/缺失/预检失败时不给「仍要发车」：8 项硬判没有人工旁路。
              ...(childExamLocked || childPreflightFailed ? {} : { onProceed: proceedAfterChildPreflight }),
              onRetry: retryChildPreflight,
            }),
            h(CarrierSelectionBar, {
              models: availableModels,
              selectedRoute,
              selectedEffort,
              t,
              onRoute: (route: string) => {
                childModelTouched.current = true
                // 换执行模型 = 换预检输入：旧模型/旧档位的绿灯与人工放行一律作废。
                invalidateChildPreflight()
                // P2-5：台账冻结了 evaluator，换执行模型同样作废旧台账（清 runId/prepare）。
                invalidateChildRun()
                setSelectedRoute(route)
                setSelectedEffort('')
              },
              onEffort: (effort: string) => {
                childModelTouched.current = true
                invalidateChildPreflight()
                // P2-5：推理档也是 evaluator 的一部分，换档同样作废旧台账。
                invalidateChildRun()
                setSelectedEffort(effort)
              },
            }),
            h('label', { className: 'redline-confirm-task redline-confirm-final' },
              h('span', { className: 'redline-confirm-task-label' }, t('child.confirm.finalLabel')),
              h('span', { className: 'redline-confirm-task-hint' }, t('child.confirm.finalHint')),
              h('textarea', {
                rows: 6,
                'data-redline-final': '1',
                value: finalText,
                onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                  // 用户输入即宣布权威：后续重预览保留这份文本，直到显式重置/关闭。
                  finalEditedRef.current = true
                  setHandEdited(true)
                  setFinalText(event.target.value)
                },
              })),
            // 手改后的可观察状态：由独立的手改状态驱动，重预览中/失败（plan=null）也仍在；
            // 重置按钮只在当前宿主默认是合法字符串时可用，没有默认可回退时禁用而不是消失或写 undefined。
            handEdited
              ? h('div', {
                className: 'redline-cap',
                'data-redline-final-edited': '1',
              },
              finalDefaultChanged
                ? h('span', {
                  'data-redline-final-default-changed': '1',
                  role: 'status',
                }, t('child.confirm.finalDefaultChanged'))
                : h('span', null, t('child.confirm.finalEdited')),
              ' ',
              h('button', {
                type: 'button',
                className: 'redline-confirm-btn',
                'data-redline-final-reset': '1',
                disabled: currentPrompt === null,
                onClick: resetFinalToDefault,
              }, t('child.confirm.finalReset')))
              : null,
            errText !== null ? h('div', { className: 'redline-editor-err', role: 'alert' }, errText) : null,
          ),
          // 红灯逐条列在「发车」按钮上方：标题 + 一句怎么改（docs/30）。
          h(ExamRedPanel, { block: childExamBlock, t }),
          h('div', { className: 'redline-modal-foot' },
            h('button', { type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', disabled: busy, onClick: close }, t('child.confirm.cancel')),
            h('button', {
              type: 'button',
              className: 'redline-confirm-btn redline-confirm-btn-ok',
              'data-redline-confirm-ok': '1',
              disabled: busy || plan === null || refused,
              onClick: confirm,
            }, t('child.confirm.ok')),
          ),
        ))
        : null,

    )
  }
}

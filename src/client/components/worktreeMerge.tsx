/**
 * 工作树合并区与「工作树已被移除」提示（`docs/23` §4.6-2、`docs/26` §二十二）。
 *
 * 从 `contextView.tsx` 拆出的独立模块（evidence/review-2026-12-17 §6.4）：
 * 督导 Dock 与状态卡共用同一份合并/清理 UI 入口，不再经由 `contextView` 导入。
 *
 * 当前契约（不再声称与拆分前逐字一致）：
 *   - 合并/清理是所有挂载面共享的宿主写动作：开始即通过 `mergeActionBus` 持有
 *     带 sessionId / runId / 代次的 token；在途期间两面禁用全部写动作，handler
 *     入口同步复查 `mergeActionBusyOf`，不只依赖 disabled（r8 P2-2）；
 *   - token 只由请求自身的 finally 按 owner token 结算；组件卸载或**会话切换**
 *     只推进本面 `requestGenRef` 丢弃迟到回包与 setState，不把卸载当作结算，
 *     也不清空旧会话的在途 token（条目按 sessionId 隔离，不锁新会话；旧会话
 *     按钮保持禁用直到请求自身 finally 结算，r8 P2-1 / r9 P2-2）；只有**同一
 *     会话内 runId 变化**才调用 `invalidateMergeActionScope` 作废旧 run token，
 *     旧代 finally 不会误解锁新代；
 *   - 合并/清理同步 throw 与 rejected Promise 走同一条 token 结算路径；成功后
 *     通过共享总线通知另一面刷新摘要；跨面二次确认态清零由总线同步 action-start
 *     通知驱动，不依赖渲染后观察布尔中间态（r8 P2-3）。
 */

import { createElement as h, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { ViewKit } from '../viewkit'
import {
  mergeAppliedFor, mergePreviewFor,
  type MergeAppliedSnapshot, type MergePreviewSnapshot, type MergeReasonCode,
  type RedlineResult, type SupervisorStatusSummary,
} from '../redlineChannel'
import { useEscapeClose } from './escapeClose'
import {
  endMergeAction,
  invalidateMergeActionScope,
  mergeActionBusyOf,
  notifyMergeActionRefresh,
  startMergeAction,
  useMergeActionBusy,
  type MergeActionToken,
} from './mergeActionBus'
/**
 * W11 · 完工合并确认（`docs/23` §4.6-2）。
 *
 * 只读预览 + 需显式二次确认的本地合并入口。卡片只把**摘要里真实存在**的字段
 * 交给它，组件自己不会按状态猜一个可合并的结论。
 */
const MERGE_SHORT_SHA = 7

/** 短 SHA：人眼核对的唯一长度（完整 SHA 留在宿主的审计里）。 */
function mergeShortShaOf(sha: string): string {
  return sha.length > MERGE_SHORT_SHA ? sha.slice(0, MERGE_SHORT_SHA) : sha
}

type MergeTone = 'ok' | 'warn' | 'bad' | 'muted'

interface MergeStatusView {
  readonly key: string
  readonly tone: MergeTone
}

/**
 * 每个 `reasonCode` 一句固定话 + 一个色标：绿 = 可以合并、红 = 冲突、
 * 黄 = 脏树、灰 = 已包含/不可合并（`docs/23` §4.6-2 第 2 条）。
 */
const MERGE_STATUS_OF: Record<MergeReasonCode, MergeStatusView> = {
  ready: { key: 'merge.status.ready', tone: 'ok' },
  conflict: { key: 'merge.status.conflict', tone: 'bad' },
  'source-dirty': { key: 'merge.status.sourceDirty', tone: 'warn' },
  'target-dirty': { key: 'merge.status.targetDirty', tone: 'warn' },
  'already-merged': { key: 'merge.status.alreadyMerged', tone: 'muted' },
  'invalid-target': { key: 'merge.status.invalidTarget', tone: 'muted' },
  'not-completed': { key: 'merge.status.notCompleted', tone: 'muted' },
  'no-worktree': { key: 'merge.status.noWorktree', tone: 'bad' },
  'token-mismatch': { key: 'merge.status.tokenMismatch', tone: 'warn' },
}

function mergeStatusOf(code: MergeReasonCode): MergeStatusView {
  return MERGE_STATUS_OF[code]
}

/**
 * 这张卡片此刻能不能给合并入口。
 *
 * L1（`side-eval`）只有规则状态与工作树分支徽标：合并是 L2 完工后的人工动作
 * （`docs/23` §4.6-2 第 7 条）。工作树目录被移除时一律不给入口 —— 合并/回滚
 * 会作用在一个已经不存在的目录上。
 *
 * 准入条件就是 `docs/23` §4.6-2 第 2 条列出的这四个，**没有第五个**：
 * `completed` + `worktreeBranch` + 非 L1 + 非 `worktreeMissing`。
 *
 * 这里曾额外要求 `worktreeMode === 'dsh' | 'plugin'`，于是「有 `worktreeBranch`、
 * 没有 `worktreeMode`」的老台账永远拿不到合并入口 —— 而没有这个字段并不说明
 * 这条 run 不能合并（§4.2：历史行为解释为 `plugin`）。用「少一个可选字段」
 * 悄悄藏掉入口，等于让一条真实可合并的检出无路可走。
 *
 * 「有 `worktreeBranch`」必须按**内容**判，不能按 `undefined` 判：宿主把这个字段
 * 原样透传（`redlineChannel` 的 `supervisorSummaryOf` 不对它做 `nonEmptyString`），
 * 所以 `''` 也能来到这里，而一个空分支名既不是分支也不是可合并的目标。
 *
 * L1 同理要两条判据：档位是权威（`side-eval` / `none`），但 `l1:` 前缀的伪 runId
 * 是宿主自己的标记（`l1SummaryOf`），一条漏掉档位的 L1 摘要也必须被挡住 —— 宿主
 * 与客户端各挡一次，谁也挡不住的时候才轮到这个字段。
 */
export function mergeSectionOf(summary: WorktreeMergeSummary): boolean {
  if (summary.status !== 'completed') return false
  if (summary.worktreeMissing === true) return false
  // Absent, empty AND whitespace-only are all "no branch to merge".
  if (typeof summary.worktreeBranch !== 'string' || summary.worktreeBranch.trim() === '') return false
  if (summary.guardTier === 'side-eval' || summary.guardTier === 'none') return false
  // The host marks an L1 rule-only sub-run with an `l1:` pseudo run id; a summary
  // that lost its `guardTier` on the way here still must not get a merge entry.
  if (typeof summary.runId === 'string' && summary.runId.startsWith('l1:')) return false
  return true
}

/**
 * 写剪贴板；平台没有剪贴板（或拒绝）时 `done(false)`，调用方降级成可选中的文本块。
 * 这里刻意不依赖 `navigator.clipboard` 一定存在：jsdom、无权限的页面都走降级。
 */
function writeClipboard(text: string, done: (ok: boolean) => void): void {
  const clip = typeof navigator === 'undefined'
    ? undefined
    : (navigator as { readonly clipboard?: { writeText?: (value: string) => Promise<void> } }).clipboard
  const write = clip?.writeText
  if (write === undefined) { done(false); return }
  try {
    void Promise.resolve(write.call(clip, text)).then(() => { done(true) }).catch(() => { done(false) })
  } catch {
    done(false)
  }
}

/**
 * The reason a rejected transport reports.
 *
 * The host's own `Error.message` is kept whenever it says anything: replacing it
 * with one fixed token threw away the only text that identifies WHICH transport
 * failure happened. Only an EMPTY (or whitespace-only) message falls back to a
 * localized sentence, so a Chinese card never shows an English token and an
 * English card never shows a Chinese one.
 */
function transportReasonOf(t: ViewKit['t'], error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message === '' ? t('merge.transportError') : message
}

export type WorktreeMergeSummary = Pick<
  SupervisorStatusSummary,
  'runId' | 'status' | 'guardTier' | 'worktreeBranch' | 'worktreeMode' | 'worktreeMissing' | 'merged' | 'mergeTargets'
  | 'originBranch' | 'cleaned'
>

export interface WorktreeMergeAreaProps {
  readonly sessionId: string
  readonly summary: WorktreeMergeSummary
  readonly t: ViewKit['t']
  readonly previewMerge: (
    sessionId: string,
    input: { readonly runId: string; readonly targetBranch: string },
  ) => Promise<RedlineResult<MergePreviewSnapshot>>
  readonly applyMerge: (
    sessionId: string,
    input: { readonly runId: string; readonly targetBranch: string; readonly mergeToken: string },
  ) => Promise<RedlineResult<MergeAppliedSnapshot>>
  /**
   * 合并之后的显式清理（`docs/26` §二十二）。
   *
   * 必填：这个区域在"已合并 + 未清理 + 有工作树"时**必须**能提供那个按钮 —— 一个
   * 悄悄消失的入口会让人以为工作树还在，从而永远不敢删。
   */
  readonly cleanup: (
    sessionId: string,
    input: { readonly runId: string; readonly force?: boolean },
  ) => Promise<RedlineResult<{ readonly alreadyClean: boolean }>>
  readonly onRefresh?: () => void
  /**
   * 合并/清理这类不可逆动作一开始就通知宿主：先清零此前武装的二次确认态，
   * 并在请求在途期间禁用并发的回退/放行等写动作（review-execution-r6 P2-1）。
   * 不依赖最终答案成功与否。
   */
  readonly onActionStart?: (token: MergeActionToken) => void
  /**
   * 动作请求结束（成功、失败或传输异常）时通知宿主；只在本次 token 仍是
   * 当前代且会话/run 匹配时回调，避免旧请求结算清掉新动作的禁用（r7 P2-3）。
   */
  readonly onActionEnd?: (token: MergeActionToken) => void
  /** Portal the fixed modal backdrop to `document.body` (required inside `conversation.input.dock`). */
  readonly portalDialog?: boolean
}

export function WorktreeMergeArea(props: WorktreeMergeAreaProps): ReactElement | null {
  const { t, sessionId, summary } = props
  const targets = summary.mergeTargets ?? []
  /**
   * 这次运行是从哪个分支开出来的（宿主在 prepare 时冻结）。缺席 = 旧台账 /
   * 没有工作树 / detached HEAD ⟹ 合并卡保持历史文案（T4-D2）。
   */
  const originBranch = typeof summary.originBranch === 'string' && summary.originBranch !== ''
    ? summary.originBranch
    : undefined
  const [openBranch, setOpenBranch] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<MergePreviewSnapshot | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sectionError, setSectionError] = useState<string | null>(null)
  /** 清理：进行中 / 上一次的拒绝文案 / 是否已经出现过"脏"（那时才多给一个强制按钮）。 */
  const [cleanupBusy, setCleanupBusy] = useState(false)
  const [cleanupError, setCleanupError] = useState<string | null>(null)
  const [cleanupDirty, setCleanupDirty] = useState(false)
  const [sectionNote, setSectionNote] = useState<string | null>(null)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [applied, setApplied] = useState<MergeAppliedSnapshot | null>(null)
  const [copied, setCopied] = useState<{ readonly command: string; readonly ok: boolean } | null>(null)
  /** 同一会话任何挂载面的任一宿主写动作在途：本挂载面的写按钮据此禁用（r8 P2-2）。 */
  const sharedBusy = useMergeActionBusy(sessionId)
  /** 上一次生效的会话/run 场景：变化即推进总代次，作废旧场景在途 token。 */
  const scopeRef = useRef<{ readonly sessionId: string; readonly runId: string } | null>(null)
  const beginAction = (): MergeActionToken => startMergeAction(sessionId, summary.runId)
  const settleAction = (token: MergeActionToken): void => {
    // 只有仍是当前代、会话/run 匹配且 token 仍在集合里时 endMergeAction 才返回 true；
    // 旧代/已结算 token 的迟到 finally 不回调 onActionEnd（r8 P2-4）。
    if (endMergeAction(token)) props.onActionEnd?.(token)
  }

  // 迟到的回答只有一个判据：`mergePreviewFor` / `mergeAppliedFor`。会话 id 变了就丢掉，
  // 绝不让上一个会话的预览长到新会话的卡片上（`docs/23` §4.6-2 第 6 条）。
  const preview = mergePreviewFor(sessionId, snapshot)
  const shownApplied = mergeAppliedFor(sessionId, applied)
  const dialogOpen = openBranch !== null && preview !== null

  // 换会话或换 run = 换一张卡，也是一代新的请求。
  //
  // 只把回调里的会话常量改个名（`const asked = sessionId`）挡不住任何东西：
  // `.then()` 里比较的仍是发起时的闭包常量，而它和它自己恒等。真正的判据是
  // **代次**：任何在途回答都要先问「现在还是我发船的那一代吗」，不是就整份丢弃
  // —— 报错、弹窗、预览、剪贴板、busy 和「已合并」一个都不许落到新会话的卡上。
  const requestGenRef = useRef(0)

  const closeDialog = useCallback((): void => {
    // `busy` is part of the close contract everywhere else (backdrop, ×, cancel):
    // Escape must not be the one way around it. The early return lives HERE, not
    // in `useEscapeClose(dialogOpen && !busy, …)`: deactivating the hook mid-merge
    // would run its cleanup and yank focus back to whatever was focused before the
    // dialog opened, while the dialog is still on screen.
    if (busy) return
    // Closing is ALSO a generation boundary: a clipboard write (or a preview) that
    // is still in flight belongs to the dialog the human just dismissed, so its
    // answer must not paint a "copied" receipt — or a fallback textarea — on the
    // card behind it. A new preview takes a fresh generation, so the next attempt
    // in this same session is unaffected.
    requestGenRef.current += 1
    setOpenBranch(null)
    setSnapshot(null)
    setApplyError(null)
    setBusy(false)
    // 取消 = 什么都不发生：连上一轮复制的临时文本也不留在界面上。
    setCopied(null)
    // 卡片级的诊断同样属于这一次弹窗：一条「无法写入剪贴板…」的降级提示（它是在
    // 对话框里那次复制失败时写下的）或一条 sectionError，都不该在被取消的卡片上
    // 变成永久留疤。**只在这里清**：`visible` 那个 effect 不能清，那是卡片自行隐藏
    // （run 完工、工作树消失）时的路径，`openTarget` 失败刚写下的错误必须留在上面。
    setSectionNote(null)
    setSectionError(null)
  }, [busy])

  /**
   * Whether this card actually owns a dialog right now.
   *
   * `mergeSectionOf` is not a render-time decoration: when it flips false the
   * whole area returns `null`, so a dialog that was open is gone from the screen
   * while `openBranch`/`preview` still say "open". Everything below keys on this
   * — the Escape subscription and the generation, not just the JSX.
   */
  const mergeable = mergeSectionOf(summary)
  const visible = mergeable && openBranch !== null
  useEscapeClose(dialogOpen && visible, closeDialog)

  useEffect(() => {
    // Nothing here is on screen: either the area hid itself (`mergeable` false —
    // the run finished, the worktree disappeared) or the dialog was dismissed
    // without going through `closeDialog`. Both are ways out of this card, so both
    // invalidate in-flight work, exactly like a cancel — a `copyOnly` preview that
    // answers after the card vanished must not write the clipboard — and reset the
    // dialog's own state, or the next summary to show this area would inherit a
    // stale snapshot. The card being GONE counts even with no dialog open, which
    // is why `mergeable` is a dependency of its own.
    if (visible) return
    requestGenRef.current += 1
    setOpenBranch(null)
    setSnapshot(null)
    setPreviewing(false)
    setBusy(false)
    setApplyError(null)
    setCopied(null)
  }, [mergeable, visible])

  useEffect(() => {
    const previous = scopeRef.current
    if (previous !== null
      && previous.sessionId === sessionId
      && previous.runId !== summary.runId) {
      // 只有同一会话内 run 变了才作废旧 run token；会话切换按卸载处理：只推进
      // 本面 requestGenRef（见下方），旧会话在途 token 保留到请求自身 finally 结算，
      // 避免切回旧会话时把仍在途的写动作提前解锁（r9 P2-2）。
      invalidateMergeActionScope(previous.sessionId, previous.runId)
    }
    scopeRef.current = { sessionId, runId: summary.runId }
    requestGenRef.current += 1
    setOpenBranch(null)
    setPreviewing(false)
    setSnapshot(null)
    // `busy` / `applied` 也必须跟着会话走：否则 A 的在途 apply 会把 B 的合并
    // 按钮锁死，而 A 的成功回包会把「已合并」挂到 B 上。
    setBusy(false)
    setApplied(null)
    setApplyError(null)
    setSectionError(null)
    setSectionNote(null)
    setCopied(null)
    // 清理态同样属于发起它的会话/run：换场景后旧的 cleanupBusy/Error/Dirty
    // 不得留到新卡片上（r7 P2-3）。
    setCleanupBusy(false)
    setCleanupError(null)
    setCleanupDirty(false)
    // Unmount (and every re-run of this effect) invalidates what is in flight:
    // without this bump, an answer that arrives after the card is gone still
    // writes the clipboard and calls `setState` on a dead tree.
    // 只推进本面的请求代次，绝不释放仍在途的共享 token：卸载不是结算，宿主请求
    // 未落定时另一挂载面必须保持禁用；token 由请求自身的 finally 按 owner token 结算（r8 P2-1）。
    return () => {
      requestGenRef.current += 1
    }
  }, [sessionId, summary.runId])

  if (!mergeable) return null

  const mergedBadge = summary.merged !== undefined
    ? { branch: summary.merged.to, sha: summary.merged.mergeSha }
    : shownApplied === null
      ? null
      : { branch: shownApplied.targetBranch, sha: shownApplied.mergeSha }
  // A successful merge only moves SOURCE. When the project ships a tsdown-built
  // `lib/`, the running production bundle is now stale; say so next to the
  // receipt (docs/17 §23.4). The card never runs the build or restarts the host.
  const libRebuildRequired = summary.merged?.libRebuildRequired === true
    || shownApplied?.libRebuildRequired === true

  /**
   * 多目标时的「仅复制」必须点名分支：这条路径只复制**第一个**目标的命令，
   * 不写明就等于让人对着两个按钮猜自己复制了哪一个。单项时保持原文案。
   */
  const copyOnlyTarget = targets.length > 1 ? targets[0] : undefined

  /**
   * 这次运行要不要显示"清理"入口（`docs/26` §二十二 Q12）。
   *
   * 三个条件同时成立：台账说它合并过、还没清理、并且真的用过隔离工作树。没有工作树的
   * 运行没有可清理的对象；已清理的运行只显示状态，不再给按钮。
   */
  const cleanupOffered = mergedBadge !== null
    && summary.cleaned === undefined
    && (summary.worktreeBranch !== undefined || summary.worktreeMode !== undefined)

  /**
   * 点一次清理。`force` 只由**第二个**按钮传 true（人看过脏路径清单之后的二次确认）；
   * 第一次点击永远是安全的那个版本。
   */
  const runCleanupClick = (force: boolean): void => {
    // sharedBusy 只是渲染快照；另一面可能在同一批次里刚拿到 token，入口必须同步复查。
    if (cleanupBusy || sharedBusy || mergeActionBusyOf(sessionId)) return
    // 清理一开始就回调宿主清确认态并禁用并发不可逆动作，不等成功刷新。
    const token = beginAction()
    props.onActionStart?.(token)
    const gen = requestGenRef.current
    setCleanupBusy(true)
    setCleanupError(null)
    let request: Promise<RedlineResult<{ readonly alreadyClean: boolean }>>
    try {
      request = props.cleanup(sessionId, { runId: summary.runId, ...(force ? { force: true } : {}) })
    } catch (error) {
      // 同步 throw 也要走与 rejected Promise 相同的释放路径（r7 Notes）。
      setCleanupBusy(false)
      setCleanupError(transportReasonOf(t, error))
      settleAction(token)
      return
    }
    void Promise.resolve(request).then((answer) => {
      // 跨会话/换 run 后的迟到回包整份丢弃：不关 busy、不写错误/成功。
      if (requestGenRef.current !== gen) return
      setCleanupBusy(false)
      if (!answer.ok) {
        setCleanupError(answer.message.trim() === '' ? answer.code : answer.message)
        // 脏是唯一一个"人多半愿意再确认一次"的拒绝：其它拒绝（未合并、目标被 reset、
        // 回合开着）都不该用一句"仍然清理"糊过去。
        setCleanupDirty(/（dirty）|\bdirty\b/.test(`${answer.code} ${answer.message}`))
        return
      }
      setCleanupDirty(false)
      props.onRefresh?.()
      notifyMergeActionRefresh(sessionId)
    }).catch((error: unknown) => {
      if (requestGenRef.current !== gen) return
      setCleanupBusy(false)
      setCleanupError(transportReasonOf(t, error))
    }).finally(() => {
      // endMergeAction 自带代次/会话/run 校验：A 的迟到 finally 不会清掉 B 的 busy。
      settleAction(token)
    })
  }

  /**
   * 写剪贴板。`gen` 是发起那一代的号：`writeText` 是异步的，回包时这张卡可能已经
   * 换到另一个会话（或已经卸载），此时 A 的命令、A 的降级提示、A 的「已复制」都必须
   * 原样丢弃 —— 否则 B 的卡上会出现一份不属于它的 `git merge` 文本。
   */
  const copyCommand = (command: string, gen: number): void => {
    const text = command.trim()
    if (text === '') return
    writeClipboard(text, (ok) => {
      if (requestGenRef.current !== gen) return
      setCopied({ command: text, ok })
      if (!ok) setSectionNote(t('merge.copyFallback'))
    })
  }

  /**
   * 「仅复制合并命令」：仍然先要一份只读预览（命令只对当前 SHA 有意义），
   * 然后只写剪贴板 —— 这条路径**永不**调用 apply，也不打开确认框。
   */
  const copyOnly = (): void => {
    const first = targets.length === 0 ? undefined : targets[0]
    if (first === undefined || previewing || busy) return
    const asked = sessionId
    const gen = requestGenRef.current
    setSectionError(null)
    setSectionNote(null)
    setPreviewing(true)
    void props.previewMerge(asked, { runId: summary.runId, targetBranch: first.branch }).then((answer) => {
      // Stale generation = another session/run owns the card now: the answer is
      // not ours to render, to report, or to copy to the clipboard.
      if (requestGenRef.current !== gen) return
      setPreviewing(false)
      if (!answer.ok) {
        setSectionError(t('merge.previewFailed', { reason: answer.message.trim() === '' ? answer.code : answer.message }))
        return
      }
      const value = mergePreviewFor(asked, answer.value)
      if (value === null) { setSectionError(t('merge.stale')); return }
      if (value.commandPreview.trim() === '') {
        // 没有命令 = 前置条件没满足：说明原因，绝不拿一份空命令冒充可合并。
        setSectionNote(t(mergeStatusOf(value.reasonCode).key))
        return
      }
      copyCommand(value.commandPreview, gen)
    }).catch((error: unknown) => {
      // A rejected transport is NOT `{ok:false}`: without this branch the card
      // stayed on "previewing" forever with no explanation.
      if (requestGenRef.current !== gen) return
      setPreviewing(false)
      setSectionError(t('merge.previewFailed', { reason: transportReasonOf(t, error) }))
    })
  }

  const openTarget = (branch: string): void => {
    if (previewing || busy) return
    setSectionError(null)
    setSectionNote(null)
    setApplyError(null)
    setSnapshot(null)
    setOpenBranch(branch)
    setPreviewing(true)
    const asked = sessionId
    const gen = requestGenRef.current
    void props.previewMerge(asked, { runId: summary.runId, targetBranch: branch }).then((answer) => {
      if (requestGenRef.current !== gen) return
      setPreviewing(false)
      if (!answer.ok) {
        setOpenBranch(null)
        setSectionError(t('merge.previewFailed', { reason: answer.message.trim() === '' ? answer.code : answer.message }))
        return
      }
      if (mergePreviewFor(asked, answer.value) === null) {
        // 回答属于另一个会话：丢弃，并让「丢弃」这件事可观测。
        setOpenBranch(null)
        setSectionError(t('merge.stale'))
        return
      }
      setSnapshot(answer.value)
    }).catch((error: unknown) => {
      if (requestGenRef.current !== gen) return
      setPreviewing(false)
      setOpenBranch(null)
      setSectionError(t('merge.previewFailed', { reason: transportReasonOf(t, error) }))
    })
  }

  /** 唯一的写入入口：只由「确认本地合并」按钮调用一次。 */
  const confirmMerge = (): void => {
    const value = preview
    // 同清理：只靠 disabled / 渲染快照挡不住同一批次的并发写，handler 入口同步复查共享锁。
    if (value === null || busy || sharedBusy || mergeActionBusyOf(sessionId) || !value.canMerge) return
    // 确认合并一开始就回调宿主清确认态并禁用并发不可逆动作，不等成功刷新。
    const token = beginAction()
    props.onActionStart?.(token)
    const asked = sessionId
    const gen = requestGenRef.current
    setBusy(true)
    setApplyError(null)
    let request: Promise<RedlineResult<MergeAppliedSnapshot>>
    try {
      request = props.applyMerge(asked, {
        runId: summary.runId,
        targetBranch: value.targetBranch,
        mergeToken: value.mergeToken,
      })
    } catch (error) {
      setBusy(false)
      setApplyError(transportReasonOf(t, error))
      settleAction(token)
      return
    }
    void Promise.resolve(request).then((answer) => {
      // The session/run changed while the merge was running: this card no longer
      // owns the answer, so it must not unlock, badge or close anything here.
      if (requestGenRef.current !== gen) return
      setBusy(false)
      if (!answer.ok) {
        // 宿主拼好的冲突/脏文件细节是唯一能修的东西：原样显示，弹窗保持打开。
        setApplyError(answer.message.trim() === '' ? answer.code : answer.message)
        return
      }
      if (mergeAppliedFor(asked, answer.value) === null) {
        setApplyError(t('merge.stale'))
        return
      }
      setApplied(answer.value)
      setOpenBranch(null)
      setSnapshot(null)
      setApplyError(null)
      // 状态只来自宿主的刷新，本地不伪造 `merged`（`docs/23` §4.6-2 第 3 条）。
      props.onRefresh?.()
      notifyMergeActionRefresh(sessionId)
    }).catch((error: unknown) => {
      if (requestGenRef.current !== gen) return
      setBusy(false)
      setApplyError(transportReasonOf(t, error))
    }).finally(() => {
      settleAction(token)
    })
  }

  const status = preview === null ? null : mergeStatusOf(preview.reasonCode)
  const section = h('div', {
    className: 'redline-merge-section',
    'data-testid': 'merge-section',
    'data-redline-merge-section': '1',
  },
  h('div', { className: 'redline-merge-head' },
    h('span', { className: 'redline-merge-title' }, t('merge.title'))),
  mergedBadge === null
    ? h('div', { className: 'redline-merge-actions' },
      targets.map((target, index) => {
        // 「合并回原分支」（T4-D1）：只有**首位**目标且真的等于台账里冻结的
        // `originBranch` 时才算"回原分支"。宿主已经把它排在首位（`docs/23`
        // §4.6-2），但客户端仍逐条再验一次 —— 一个空串、一个不同分支、或者
        // 被人重排过的列表都不许把普通目标美化成"回原处"。
        const isOrigin = index === 0 && originBranch !== undefined
          && originBranch !== '' && target.branch === originBranch
        return h('button', {
          key: target.branch,
          type: 'button',
          className: 'redline-confirm-btn redline-confirm-btn-ok redline-merge-target'
            + (isOrigin ? ' redline-merge-target-origin' : ''),
          'data-testid': 'merge-target-' + target.branch,
          'data-redline-merge-target': target.branch,
          ...(isOrigin ? { 'data-redline-merge-origin': '1' } : {}),
          disabled: previewing || busy || sharedBusy,
          onClick: () => { openTarget(target.branch) },
        }, t(isOrigin ? 'merge.targetOrigin' : 'merge.target', { branch: target.branch }))
      }),
      h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-cancel',
        'data-testid': 'merge-copy-command-only',
        'data-redline-merge-copy-only': '1',
        disabled: targets.length === 0 || previewing || busy || sharedBusy,
        onClick: copyOnly,
      }, t(copyOnlyTarget === undefined ? 'merge.copyOnly' : 'merge.copyOnlyNamed',
        copyOnlyTarget === undefined ? undefined : { branch: copyOnlyTarget.branch })))
    : h('div', {
      className: 'redline-merge-applied',
      'data-testid': 'merge-applied-badge',
      'data-redline-merge-applied': mergedBadge.sha,
    }, t('merge.applied', { branch: mergedBadge.branch, sha: mergeShortShaOf(mergedBadge.sha) })),
  // 清理：状态 / 按钮 / 拒绝文案。位置紧贴"已合并"徽标 —— 清理只在合并之后才有意义。
  summary.cleaned === undefined
    ? null
    : h('div', {
      className: 'redline-merge-note',
      role: 'status',
      'data-testid': 'cleanup-done',
      'data-redline-cleanup': 'done',
    }, t('merge.cleaned', {
      branch: summary.cleaned.branchDeleted ? t('merge.cleanedBranchGone') : t('merge.cleanedBranchKept'),
    })),
  cleanupOffered
    ? h('div', { className: 'redline-merge-actions', 'data-redline-cleanup': 'offered' },
      h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-cancel',
        'data-testid': 'cleanup-run',
        disabled: cleanupBusy || sharedBusy,
        onClick: () => { runCleanupClick(false) },
      }, cleanupBusy ? t('merge.cleaning') : t('merge.cleanup')),
      cleanupDirty
        ? h('button', {
          type: 'button',
          className: 'redline-confirm-btn redline-confirm-btn-cancel',
          'data-testid': 'cleanup-run-force',
          disabled: cleanupBusy || sharedBusy,
          onClick: () => { runCleanupClick(true) },
        }, t('merge.cleanupForce'))
        : null)
    : null,
  cleanupError === null
    ? null
    : h('div', { className: 'redline-merge-error', role: 'alert', 'data-testid': 'cleanup-error' }, cleanupError),
  libRebuildRequired
    ? h('div', {
      className: 'redline-merge-note redline-merge-lib',
      role: 'status',
      'data-testid': 'merge-lib-rebuild',
    }, t('merge.libRebuildHint'))
    : null,
  targets.length > 0 || mergedBadge !== null
    ? null
    : h('div', { className: 'redline-merge-note', 'data-testid': 'merge-no-targets' }, t('merge.noTargets')),
  previewing
    ? h('div', { className: 'redline-merge-note', 'data-testid': 'merge-previewing' }, t('merge.previewing'))
    : null,
  sectionError === null
    ? null
    : h('div', { className: 'redline-merge-error', role: 'alert', 'data-testid': 'merge-section-error' }, sectionError),
  sectionNote === null
    ? null
    : h('div', { className: 'redline-merge-note', 'data-testid': 'merge-section-note' }, sectionNote),
  copied !== null && copied.ok
    ? h('div', { className: 'redline-merge-note', 'data-testid': 'merge-copied' }, t('merge.copied'))
    : null,
  // 剪贴板不可用时的降级：命令本身仍然可选可复制（「仅复制命令」这条路径不开弹窗）。
  copied !== null && !copied.ok && copied.command !== '' && openBranch === null
    ? h('textarea', {
      className: 'redline-merge-copy-fallback-text',
      readOnly: true,
      rows: 3,
      'data-testid': 'merge-command-selectable',
      'aria-label': t('merge.command'),
      value: copied.command,
    })
    : null)

  // 对话框只从「有预览、且预览属于当前会话」派生：迟到回答连弹窗都开不出来。
  if (openBranch === null || preview === null) return section
  const tone = status === null ? 'muted' : status.tone
  // 不要复用 `.redline-merge-section`：那等于把同一块区域套两层，样式叠加、
  // 选择器也不再唯一。弹窗外壳有自己的标记类。
  const backdrop = h('div', {
    className: 'redline-modal-backdrop',
    onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
      if (event.target === event.currentTarget && !busy) closeDialog()
    },
  }, h('div', {
    className: 'redline-modal-card redline-merge-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': t('merge.dialogTitle'),
    'data-testid': 'merge-confirm-dialog',
  },
  h('div', { className: 'redline-modal-head' },
    h('h2', { className: 'redline-modal-title' }, t('merge.dialogTitle')),
    h('button', {
      type: 'button', className: 'redline-modal-close', 'data-testid': 'merge-close', disabled: busy,
      onClick: closeDialog,
    }, '×')),
  h('div', { className: 'redline-confirm-body' },
    h('div', { className: 'redline-merge-line', 'data-testid': 'merge-source' },
      t('merge.source', {
        branch: preview.sourceBranch,
        sha: mergeShortShaOf(preview.sourceHeadSha),
        ahead: preview.aheadCount,
      })),
    h('div', { className: 'redline-merge-line', 'data-testid': 'merge-target-line' },
      t('merge.targetLine', {
        branch: preview.targetBranch,
        sha: mergeShortShaOf(preview.targetHeadSha),
      })),
    h('div', { className: 'redline-merge-line', 'data-testid': 'merge-target-checkout' },
      preview.targetWorktreePath === undefined
        ? t('merge.targetNoCheckout')
        : t('merge.targetWorktree', { path: preview.targetWorktreePath })),
    h('div', {
      className: 'redline-merge-status redline-merge-status-' + tone,
      'data-testid': 'merge-status',
      'data-merge-reason': preview.reasonCode,
      'data-merge-tone': tone,
    },
    t(status === null ? 'merge.status.invalidTarget' : status.key),
    preview.reason === undefined
      ? null
      : h('span', { className: 'redline-merge-reason', 'data-testid': 'merge-reason' },
        ' · ' + t('merge.reasonDetail', { reason: preview.reason }))),
    // 空列表不渲染：一个"冲突文件"标题下面挂空 <ul>，读起来像是渲染坏了。
    preview.conflictFiles.length === 0
      ? null
      : h('div', { className: 'redline-merge-files', 'data-testid': 'merge-conflict-files' },
        h('div', { className: 'redline-merge-files-title' }, t('merge.conflictFiles')),
        h('ul', null, preview.conflictFiles.map(file => h('li', { key: file, 'data-redline-merge-conflict': file }, file)))),
    preview.dirtyFiles.length === 0
      ? null
      : h('div', { className: 'redline-merge-files', 'data-testid': 'merge-dirty-files' },
        h('div', { className: 'redline-merge-files-title' }, t('merge.dirtyFiles')),
        h('ul', null, preview.dirtyFiles.map(file => h('li', { key: file, 'data-redline-merge-dirty': file }, file)))),
    h('div', { className: 'redline-merge-command-row' },
      h('span', { className: 'redline-merge-command-label' }, t('merge.command')),
      h('code', { className: 'redline-merge-command', 'data-testid': 'merge-command' },
        preview.commandPreview.trim() === '' ? t('merge.commandEmpty') : preview.commandPreview),
      h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-cancel',
        'data-testid': 'merge-copy-command',
        disabled: preview.commandPreview.trim() === '',
        onClick: () => { copyCommand(preview.commandPreview, requestGenRef.current) },
      }, t(copied !== null && copied.ok ? 'merge.copied' : 'merge.copy'))),
    copied !== null && !copied.ok && copied.command !== ''
      ? h('textarea', {
        className: 'redline-merge-copy-fallback-text',
        readOnly: true,
        rows: 3,
        'data-testid': 'merge-dialog-command-selectable',
        'aria-label': t('merge.command'),
        value: copied.command,
      })
      : null,
    h('div', { className: 'redline-merge-declare', 'data-testid': 'merge-declaration' }, t('merge.declaration')),
    applyError === null
      ? null
      : h('div', { className: 'redline-merge-error', role: 'alert', 'data-testid': 'merge-apply-error' },
        t('merge.failed', { reason: applyError }))),
  h('div', { className: 'redline-modal-foot' },
    h('button', {
      type: 'button',
      className: 'redline-confirm-btn redline-confirm-btn-cancel',
      'data-testid': 'merge-cancel',
      disabled: busy,
      onClick: closeDialog,
    }, t('merge.cancel')),
    h('button', {
      type: 'button',
      className: 'redline-confirm-btn redline-confirm-btn-ok',
      'data-testid': 'merge-confirm',
      'data-redline-merge-confirm': '1',
      // 唯一判据是 `canMerge`：`mergeToken`/`commandPreview` 为空只是“拒绝时没东西可冻结”，
      // 反过来也绝不能因为字段非空就以为可以合并。
      disabled: busy || sharedBusy || !preview.canMerge,
      onClick: confirmMerge,
    }, t('merge.confirm')))))
  const mountedBackdrop = props.portalDialog === true && typeof document !== 'undefined'
    ? createPortal(backdrop, document.body)
    : backdrop
  return h('div', { className: 'redline-merge-section-dialog-shell' }, section, mountedBackdrop)
}

/**
 * 「工作树已被移除」的只读提示（`docs/23` §4.6-2）：卡片顶部一条醒目告警，
 * 不是脚注 —— 这块区域缺席正是合并/回滚按钮消失的原因。
 */
export function WorktreeMissingNotice(props: {
  readonly summary: Pick<WorktreeMergeSummary, 'worktreeMissing'>
  readonly t: ViewKit['t']
}): ReactElement | null {
  if (props.summary.worktreeMissing !== true) return null
  return h('div', {
    className: 'redline-guard-alert redline-guard-alert-warn redline-merge-missing',
    role: 'alert',
    'data-testid': 'worktree-missing',
    'data-redline-supervisor-worktree-missing': '1',
  }, props.t('merge.missing'))
}

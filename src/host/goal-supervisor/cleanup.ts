/**
 * 合并之后的**显式**工作树清理（`docs/26` §二十二）。
 *
 * 一次点击、四道闸门、一个固定顺序。这段话是它的全部契约：
 *
 *   · 闸门 1 · 已合并实证：`state.merged` 存在，且 `merge-base --is-ancestor` 证明目标
 *     分支**此刻**仍包含那次合并。只看台账里的 `merged` 记录是不够的 —— 目标分支可以被
 *     reset，那时"已合并"只是一个历史说法。
 *   · 闸门 2 · 无活跃占用：这个会话还有进行中的回合就不动（它可能正在写这棵树）。
 *   · 闸门 3 · 同仓证明：`checkoutUsability(owner, path) === 'ok'`。软链到别处、换成异仓、
 *     目录被删都不是 'ok'；`stat` 会跟随软链，所以它从来不是判据。
 *   · 闸门 4 · 工作树干净：`git status --porcelain=v1 -z --untracked-files=all` 为空，
 *     否则把人没提交的东西列回去，只有人二次确认 `force` 才加 `--force`。
 *
 * 四道闸门**全部**校验通过之后才开始删除；顺序是 `worktree remove` → `worktree prune`
 * → `branch -d` → 删本轮 tag。`-D` 不存在：分支上还有合并之外的提交时，如实回答
 * `branchDeleted: false`，把决定留给人。
 *
 * 删除之前先把清理意图写进台账（`cleanup` 字段，原子替换）。检出删掉之后若进程中断或
 * `cleaned` 写账失败，重试凭这份意图跳过已不存在的检出、继续补删分支/tag 并补写
 * `cleaned`；写账失败时如实回报部分完成状态，绝不报假成功/假干净。意图只认同一 run、
 * 同一 merged 记录、同一检出路径与分支，不能借它跳过闸门 1 或跨会话删除。
 *
 * 两类写账（意图与 cleaned）都走 `GuardStore.mutate`，在锁内基于当前台账重新校验并合并，
 * 绝不拿删除前的快照覆盖并发写入（扩域、新回合状态等）。
 *
 * 台账目录 `runs/<runId>` **永不删除**：它是这次运行的审计与历史。清理只写一条
 * `cleaned` 记录与一个 `run.cleaned` 事件。
 *
 * 唯一的入口是这个函数；没有后台定时器、没有"合并后自动清理"。
 */
import {
  checkoutUsability,
  deleteMergedBranch,
  deleteTagRef,
  dirtyPathsStrict,
  isAncestor,
  probeRef,
  pruneWorktrees,
  removeWorktree,
  tagsUnderPrefix,
  type GitRunner,
} from './git'
import { GuardStore } from './store'
import type { CleanupIntent, GuardEvent, GuardState } from './schema'
export type { CleanupIntent } from './schema'

/** 清理的每一种答案；拒绝时 `worktreeRemoved`/`branchDeleted` 一定保持缺席。 */
export type CleanupReasonCode =
  | 'run-missing'
  | 'no-worktree'
  | 'not-merged'
  | 'target-lost'
  | 'turn-open'
  | 'missing-checkout'
  | 'foreign-checkout'
  | 'dirty'
  | 'status-failed'
  | 'ref-query-failed'
  | 'tag-delete-failed'
  | 'ledger-write-failed'
  | 'worktree-remove-failed'

/** 落进台账的那一条记录（`docs/26` §二十二 Q8）。 */
export type CleanupRecord = NonNullable<GuardState['cleaned']>

/** 读出台账里的清理意图；形状不对、命名空间不对或缺失都读成 `undefined`（不猜）。 */
export function cleanupIntentOf(state: GuardState | null | undefined): CleanupIntent | undefined {
  const raw: unknown = state?.cleanup
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  if (bag.version !== 1) return undefined
  if (typeof bag.runId !== 'string' || bag.runId === ''
    || typeof bag.worktreePath !== 'string' || bag.worktreePath === ''
    || typeof bag.branch !== 'string' || bag.branch === ''
    || typeof bag.fromSha !== 'string' || bag.fromSha === ''
    || typeof bag.to !== 'string' || bag.to === ''
    || typeof bag.startedAt !== 'number' || !Number.isFinite(bag.startedAt)
    || !Array.isArray(bag.tags) || !bag.tags.every(tag => typeof tag === 'string')) return undefined
  // 意图里的 tag 只能属于本 run 的命名空间：篡改/损坏的意图不得让清理删除或谎报任意 ref。
  const tagPrefix = `guard/${bag.runId}/`
  if (!bag.tags.every(tag => tag.startsWith(tagPrefix))) return undefined
  return {
    version: 1,
    runId: bag.runId,
    worktreePath: bag.worktreePath,
    branch: bag.branch,
    fromSha: bag.fromSha,
    to: bag.to,
    startedAt: bag.startedAt,
    tags: [...(bag.tags as readonly string[])],
  }
}

/** 只承认与当前台账的 run / merged / 检出路径 / 分支完全一致的意图。 */
function matchingIntentOf(
  state: GuardState,
  path: string,
  branch: string,
  merged: NonNullable<GuardState['merged']>,
): CleanupIntent | undefined {
  const intent = cleanupIntentOf(state)
  if (intent === undefined) return undefined
  if (intent.runId !== state.runId || intent.worktreePath !== path || intent.branch !== branch
    || intent.fromSha !== merged.fromSha || intent.to !== merged.to) return undefined
  return intent
}

/** 写回台账时带上或清掉 `cleanup` 字段；`cleanup` 是 `GuardState` 的正式可选字段（SSOT）。 */
function withCleanupIntent(state: GuardState, intent: CleanupIntent | undefined): GuardState {
  const { cleanup: _previous, ...rest } = state
  if (intent === undefined) return rest
  return { ...rest, cleanup: intent }
}

function errorTextOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function cleanupEventOf(runId: string, cleaned: CleanupRecord): GuardEvent {
  return {
    type: 'run.cleaned',
    at: cleaned.at,
    runId,
    worktreeRemoved: cleaned.worktreeRemoved,
    branchDeleted: cleaned.branchDeleted,
    deletedTags: cleaned.deletedTags,
  }
}

/**
 * 幂等补齐已清理运行的审计记录（review-cleanup-r2 P2-3；review-cleanup-r3 P2 加锁收敛）。
 *
 * `GuardStore.update`/`mutate` 先原子写 `tasks.json`，再追加 `state.jsonl`；两步之间失败时
 * `tasks.json` 已有 `cleaned`、事件却缺失。已清理入口（包括通道的快速幂等分支）必须
 * 在这里检查并补写缺失的 `run.cleaned`：检查与追加统一走 `GuardStore.appendEventsOnce`，
 * 在同一把 run 锁内完成——并发入口不会都判缺失而重复追加，也不会读到对方写了一半的
 * 行而误报解析失败；已有对应 run/at 事件时绝不重复追加。`TASKS.md` 只是渲染，尽量补
 * 渲染，失败不推翻台账事实。
 */
export async function ensureCleanupRecorded(
  store: GuardStore,
  runId: string,
  cleaned: CleanupRecord,
): Promise<{ readonly ok: true; readonly appended: boolean } | { readonly ok: false; readonly message: string }> {
  try {
    const { appended } = await store.appendEventsOnce(
      (existing) => {
        const candidate = existing as unknown as { readonly type?: unknown; readonly runId?: unknown; readonly at?: unknown }
        return candidate.type === 'run.cleaned' && candidate.runId === runId && candidate.at === cleaned.at
      },
      [cleanupEventOf(runId, cleaned)],
    )
    await store.refreshRendered().catch(() => null)
    return { ok: true, appended }
  } catch (error) {
    return { ok: false, message: errorTextOf(error) }
  }
}

export interface CleanupInput {
  /** 这条运行的台账目录（`runs/<runId>`）。 */
  readonly runRoot: string
  /** 运行自己的**源项目** —— 同仓证明与所有 git 命令的 owner。 */
  readonly ownerCwd: string
  /** 该 run 对应的执行会话此刻是否有进行中的回合（闸门 2 的输入由调用方判定）。 */
  readonly turnOpen: boolean
  /** 人二次确认过"脏也要清"；缺省即拒绝。 */
  readonly force?: boolean
  /** Injected for tests, the same convention `merge.ts` uses. */
  readonly gitRun?: GitRunner
  readonly now?: number
}

export type CleanupResult =
  | { readonly ok: true; readonly alreadyClean: boolean; readonly cleaned: CleanupRecord }
  | {
    readonly ok: false
    readonly reasonCode: CleanupReasonCode
    readonly message: string
    /** 闸门 4 的拒绝会把脏路径原样交出，好让界面点名列出来。 */
    readonly dirtyFiles?: readonly string[]
  }

function refuse(
  reasonCode: CleanupReasonCode,
  message: string,
  dirtyFiles?: readonly string[],
): CleanupResult {
  return { ok: false, reasonCode, message, ...(dirtyFiles === undefined ? {} : { dirtyFiles }) }
}

/** 一次清理：四道闸门 → 顺序执行 → 只写记录。 */
export async function runCleanup(input: CleanupInput): Promise<CleanupResult> {
  const store = new GuardStore(input.runRoot)
  const state = await store.readState().catch(() => null)
  if (state === null) return refuse('run-missing', '这条运行的台账读不出来，无法确认它是否已合并')
  // 幂等：已经清过就是把那份记录原样答回去，绝不第二次删除（Q10）。
  // 但 tasks.json 写了 cleaned 而 state.jsonl 追加失败时，必须在这里幂等补写缺失事件。
  if (state.cleaned !== undefined) {
    const ensured = await ensureCleanupRecorded(store, state.runId, state.cleaned)
    if (!ensured.ok) {
      return refuse(
        'ledger-write-failed',
        `台账已记录清理完成，但补写 run.cleaned 事件失败：${ensured.message}（重试会再次幂等补写）`,
      )
    }
    return { ok: true, alreadyClean: true, cleaned: state.cleaned }
  }

  if (!state.worktree.enabled) {
    return refuse('no-worktree', '这条运行没有隔离检出，没有可清理的对象')
  }
  const path = typeof state.worktree.path === 'string' ? state.worktree.path.trim() : ''
  if (path === '') return refuse('no-worktree', '台账没有记下检出的路径，无法安全定位')
  const branch = typeof state.worktree.branch === 'string' && state.worktree.branch !== ''
    ? state.worktree.branch
    : `guard/${state.runId}`

  // ── 闸门 1 · 已合并实证 ────────────────────────────────────────────────
  const merged = state.merged
  if (merged === undefined) return refuse('not-merged', '这条运行还没有合并记录：先把它合并回目标分支，再清理')
  const contained = await isAncestor(input.ownerCwd, merged.fromSha, merged.to, input.gitRun)
  if (!contained) {
    return refuse(
      'target-lost',
      `目标分支「${merged.to}」已经不含这次合并（被 reset 或强推过？）：先确认代码还在，再清理`,
    )
  }

  // ── 闸门 2 · 无活跃占用 ────────────────────────────────────────────────
  if (input.turnOpen) return refuse('turn-open', '这个会话还有进行中的回合：等它结束再清理')

  // 台账里已有的清理意图：必须与本次台账的 run / merged / 检出路径 / 分支完全一致。
  const existingIntent = matchingIntentOf(state, path, branch, merged)

  // ── 闸门 3 · 同仓证明 ──────────────────────────────────────────────────
  const usability = await checkoutUsability(input.ownerCwd, path)
  if (usability === 'foreign') {
    return refuse('foreign-checkout', `检出「${path}」属于另一个仓库（软链被改指过？）：绝不越界删除`)
  }
  const checkoutMissing = usability === 'missing'
  if (checkoutMissing && existingIntent === undefined) {
    return refuse('missing-checkout', `检出「${path}」已不存在或不再是 git 检出，无法确认要删的是什么`)
  }

  const now = input.now ?? Date.now()
  const tagPrefix = `guard/${state.runId}/`
  let intent: CleanupIntent
  if (!checkoutMissing) {
    // ── 闸门 4 · 工作树干净 ──────────────────────────────────────────────
    // 与合并共用同一个严格扫描：git status 失败是拒绝，不是干净（fail-CLOSED）。
    // 把 git 自己的错误原文交回去，人才能修（例如 index.lock 或损坏的索引）。
    const scan = await dirtyPathsStrict(path, input.gitRun)
    if (!scan.ok) {
      const detail = scan.stderr === '' ? 'git 没有输出错误信息' : scan.stderr
      return refuse('status-failed', `无法确认检出是否干净：git status 失败（退出码 ${scan.code}）：${detail}`)
    }
    const dirtyFiles = scan.paths
    if (dirtyFiles.length > 0 && input.force !== true) {
      return refuse(
        'dirty',
        `检出里还有 ${dirtyFiles.length} 个未提交的改动：先提交或确认丢弃，再点一次`,
        dirtyFiles,
      )
    }

    // ── 四道闸门全过：先把清理意图原子写入台账，再开始删除 ────────────────
    // 列举失败是执行错误，不是「没有 tag」：拒绝写意图、零删除。
    const tagsBefore = await tagsUnderPrefix(input.ownerCwd, tagPrefix, input.gitRun)
    if (!tagsBefore.ok) {
      const detail = tagsBefore.stderr === '' ? 'git 没有输出错误信息' : tagsBefore.stderr
      return refuse(
        'ref-query-failed',
        `无法列出本轮 tag（git for-each-ref 退出码 ${tagsBefore.code}）：${detail}。尚未删除任何东西`,
      )
    }
    const nextIntent: CleanupIntent = {
      version: 1,
      runId: state.runId,
      worktreePath: path,
      branch,
      fromSha: merged.fromSha,
      to: merged.to,
      startedAt: now,
      tags: [...tagsBefore.tags],
    }
    const intentState: { refusal: string | null } = { refusal: null }
    let intentAlreadyClean: CleanupRecord | undefined
    let intentWritten: GuardState | null
    try {
      intentWritten = await store.mutate((current) => {
        // 锁内基于 current 重新校验：不拿删除前的快照覆盖并发写入。
        if (current.runId !== state.runId) {
          intentState.refusal = '台账的 runId 已变化'
          return null
        }
        if (current.cleaned !== undefined) {
          intentAlreadyClean = current.cleaned
          return null
        }
        const currentPath = typeof current.worktree.path === 'string' ? current.worktree.path.trim() : ''
        if (!current.worktree.enabled || currentPath !== path) {
          intentState.refusal = '台账记录的检出路径已变化'
          return null
        }
        const currentBranch = typeof current.worktree.branch === 'string' && current.worktree.branch !== ''
          ? current.worktree.branch
          : `guard/${current.runId}`
        if (currentBranch !== branch) {
          intentState.refusal = '台账记录的隔离分支已变化'
          return null
        }
        const currentMerged = current.merged
        if (currentMerged === undefined || currentMerged.fromSha !== merged.fromSha || currentMerged.to !== merged.to) {
          intentState.refusal = '台账记录的合并记录已变化'
          return null
        }
        if (cleanupIntentOf(current) !== undefined && matchingIntentOf(current, path, branch, currentMerged) === undefined) {
          intentState.refusal = '台账里已有一份与当前运行不匹配的清理意图'
          return null
        }
        return withCleanupIntent({ ...current, updatedAt: Math.max(current.updatedAt, now) }, nextIntent)
      })
    } catch (error) {
      return refuse('ledger-write-failed', `无法先把清理意图写入台账（尚未删除任何东西）：${errorTextOf(error)}`)
    }
    if (intentAlreadyClean !== undefined) {
      const ensured = await ensureCleanupRecorded(store, state.runId, intentAlreadyClean)
      if (!ensured.ok) {
        return refuse(
          'ledger-write-failed',
          `台账已记录清理完成，但补写 run.cleaned 事件失败：${ensured.message}（重试会再次幂等补写）`,
        )
      }
      return { ok: true, alreadyClean: true, cleaned: intentAlreadyClean }
    }
    if (intentState.refusal !== null) {
      return refuse('ledger-write-failed', `清理意图写入前台账已被改动（尚未删除任何东西）：${intentState.refusal}`)
    }
    if (intentWritten === null) {
      return refuse('ledger-write-failed', '清理意图写入失败：台账 tasks.json 已不存在（尚未删除任何东西）')
    }
    intent = nextIntent

    const removed = await removeWorktree(
      input.ownerCwd,
      path,
      // 只有人显式传 force=true 才加 --force。非 force 的脏树已在上面的闸门 4
      // 被拒绝，所以能走到这里的非 force 调用一定是干净树，不需要第二个分支。
      { force: input.force === true },
      input.gitRun,
    )
    if (removed.code !== 0) {
      return refuse(
        'worktree-remove-failed',
        `git worktree remove 失败：${removed.stderr.trim() || '未知原因'}（检出与分支都还在）`,
      )
    }
    // prune 不致命：登记残留只会让下一次 add 慢一点，不值得把已经成功的删除说成失败。
    await pruneWorktrees(input.ownerCwd, input.gitRun).catch(() => undefined)
  } else {
    // 检出已经缺失且有有效意图：上一次已经过了四道闸门并删掉了检出，继续补完剩余动作。
    // 先清掉可能残留的工作树登记（中断发生在 prune 之前时，登记会让 `branch -d` 拒绝）。
    if (existingIntent === undefined) {
      return refuse('missing-checkout', `检出「${path}」已不存在或不再是 git 检出，无法确认要删的是什么`)
    }
    intent = existingIntent
    await pruneWorktrees(input.ownerCwd, input.gitRun).catch(() => undefined)
  }

  // 分支只做安全删除：`-d` 拒绝就如实回答，绝不改成 `-D`（Q7）。
  // 先问清分支是否存在：rev-parse 执行错误（如退出码 128）不是「不存在」，拒绝写 cleaned。
  const branchProbe = await probeRef(input.ownerCwd, `refs/heads/${branch}`, input.gitRun)
  if (!branchProbe.ok) {
    const detail = branchProbe.stderr === '' ? 'git 没有输出错误信息' : branchProbe.stderr
    return refuse(
      'ref-query-failed',
      `无法确认分支「${branch}」是否存在（git rev-parse 退出码 ${branchProbe.code}）：${detail}。保留清理意图，重试会重新核对`,
    )
  }
  let branchDeleted: boolean
  if (!branchProbe.present) {
    // 上一次中断已经删掉分支（rev-parse 确认不存在）：按完成记账。
    branchDeleted = true
  } else {
    await deleteMergedBranch(input.ownerCwd, branch, input.gitRun)
    const branchAfter = await probeRef(input.ownerCwd, `refs/heads/${branch}`, input.gitRun)
    if (!branchAfter.ok) {
      const detail = branchAfter.stderr === '' ? 'git 没有输出错误信息' : branchAfter.stderr
      return refuse(
        'ref-query-failed',
        `无法确认分支「${branch}」删除后的状态（git rev-parse 退出码 ${branchAfter.code}）：${detail}。保留清理意图，重试会重新核对`,
      )
    }
    // `branch -d` 拒绝（分支还有合并之外的提交，Q7）或删后仍在：如实回答 false，绝不改用 -D。
    branchDeleted = !branchAfter.present
  }

  const remainingBeforeResult = await tagsUnderPrefix(input.ownerCwd, tagPrefix, input.gitRun)
  if (!remainingBeforeResult.ok) {
    const detail = remainingBeforeResult.stderr === '' ? 'git 没有输出错误信息' : remainingBeforeResult.stderr
    return refuse(
      'ref-query-failed',
      `无法列出本轮待删除的 tag（git for-each-ref 退出码 ${remainingBeforeResult.code}）：${detail}。未写入 cleaned，保留清理意图，重试会补删剩余项`,
    )
  }
  const remainingBefore = remainingBeforeResult.tags
  const failedDeletes: { readonly tag: string; readonly code: number; readonly stderr: string }[] = []
  for (const tag of remainingBefore) {
    const deleted = await deleteTagRef(input.ownerCwd, tag, input.gitRun)
    if (!deleted.ok) failedDeletes.push({ tag, code: deleted.code, stderr: deleted.stderr })
  }
  const remainingAfterResult = await tagsUnderPrefix(input.ownerCwd, tagPrefix, input.gitRun)
  if (!remainingAfterResult.ok) {
    const detail = remainingAfterResult.stderr === '' ? 'git 没有输出错误信息' : remainingAfterResult.stderr
    return refuse(
      'ref-query-failed',
      `无法确认本轮 tag 是否已删除（git for-each-ref 退出码 ${remainingAfterResult.code}）：${detail}。未写入 cleaned，保留清理意图，重试会补删剩余项`,
    )
  }
  const remainingAfter = new Set(remainingAfterResult.tags)
  if (remainingAfter.size > 0 || failedDeletes.length > 0) {
    const remaining = [...remainingAfter].sort()
    const failureText = failedDeletes.length > 0
      ? `git tag -d 失败：${failedDeletes.map(item => `${item.tag}（退出码 ${item.code}${item.stderr === '' ? '' : `：${item.stderr}`}）`).join('；')}`
      : ''
    const remainingText = remaining.length > 0 ? `仍残留 tag：${remaining.join('、')}` : ''
    const detail = [failureText, remainingText].filter(part => part !== '').join('；')
    return refuse(
      'tag-delete-failed',
      `本轮 tag 未全部删除（${detail}）。未写入 cleaned，保留清理意图，重试会补删剩余项`,
    )
  }
  const deletedTags = [...new Set([...intent.tags, ...remainingBefore])]
    .filter(tag => tag.startsWith(tagPrefix) && !remainingAfter.has(tag))
    .sort()

  const cleaned: CleanupRecord = {
    at: now,
    worktreeRemoved: true,
    branchDeleted,
    deletedTags,
  }
  const event: GuardEvent = cleanupEventOf(state.runId, cleaned)
  // 台账目录留下（审计与历史）：只写一条记录与一个事件；写完清掉清理意图。
  // 走 mutate 锁内基于 current 合并，保留删除期间并发的扩域/状态写入。
  const commitState: { conflict: string | null } = { conflict: null }
  let commitAlready: CleanupRecord | undefined
  let committed: GuardState | null
  try {
    committed = await store.mutate((current) => {
      if (current.runId !== state.runId) {
        commitState.conflict = '台账的 runId 已变化'
        return null
      }
      if (current.cleaned !== undefined) {
        commitAlready = current.cleaned
        return null
      }
      const currentMerged = current.merged
      if (currentMerged === undefined || currentMerged.fromSha !== merged.fromSha || currentMerged.to !== merged.to) {
        commitState.conflict = '台账记录的合并记录已变化'
        return null
      }
      return {
        state: withCleanupIntent({ ...current, cleaned, updatedAt: Math.max(current.updatedAt, cleaned.at) }, undefined),
        events: [event],
      }
    })
  } catch (error) {
    const tagsText = deletedTags.length > 0 ? `已删除 tag：${deletedTags.join('、')}` : '没有需要删除的 tag'
    return refuse(
      'ledger-write-failed',
      `清理动作已完成（检出已不存在，分支${branchDeleted ? '已删除' : '保留（仍有合并之外的提交）'}，${tagsText}），`
      + `但台账提交 cleaned/run.cleaned 事件失败：${errorTextOf(error)}。重试会幂等补写缺失事件并补删剩余项，不会重复删除已完成的项`,
    )
  }
  if (commitAlready !== undefined) {
    const ensured = await ensureCleanupRecorded(store, state.runId, commitAlready)
    if (!ensured.ok) {
      return refuse(
        'ledger-write-failed',
        `台账已记录清理完成，但补写 run.cleaned 事件失败：${ensured.message}（重试会再次幂等补写）`,
      )
    }
    return { ok: true, alreadyClean: true, cleaned: commitAlready }
  }
  if (commitState.conflict !== null) {
    return refuse(
      'ledger-write-failed',
      `清理动作已完成，但台账在清理期间被改动，未写入 cleaned（保留清理意图，重试会重新核对）：${commitState.conflict}`,
    )
  }
  if (committed === null) {
    return refuse('ledger-write-failed', '清理动作已完成，但台账 tasks.json 已不存在，未写入 cleaned')
  }
  return { ok: true, alreadyClean: false, cleaned }
}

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
 *   · 闸门 4 · 工作树干净：`git status --porcelain` 为空，否则把人没提交的东西列回去，
 *     只有人二次确认 `force` 才加 `--force`。
 *
 * 四道闸门**全部**校验通过之后才开始删除；顺序是 `worktree remove` → `worktree prune`
 * → `branch -d` → 删本轮 tag。`-D` 不存在：分支上还有合并之外的提交时，如实回答
 * `branchDeleted: false`，把决定留给人。
 *
 * 台账目录 `runs/<runId>` **永不删除**：它是这次运行的审计与历史。清理只写一条
 * `cleaned` 记录与一个 `run.cleaned` 事件。
 *
 * 唯一的入口是这个函数；没有后台定时器、没有"合并后自动清理"。
 */
import {
  checkoutUsability,
  deleteMergedBranch,
  deleteRef,
  isAncestor,
  porcelainPaths,
  pruneWorktrees,
  removeWorktree,
  tagsUnderPrefix,
  type GitRunner,
} from './git'
import { GuardStore } from './store'
import type { GuardEvent, GuardState } from './schema'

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
  | 'worktree-remove-failed'

/** 落进台账的那一条记录（`docs/26` §二十二 Q8）。 */
export type CleanupRecord = NonNullable<GuardState['cleaned']>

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
  if (state.cleaned !== undefined) return { ok: true, alreadyClean: true, cleaned: state.cleaned }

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

  // ── 闸门 3 · 同仓证明 ──────────────────────────────────────────────────
  const usability = await checkoutUsability(input.ownerCwd, path)
  if (usability === 'missing') {
    return refuse('missing-checkout', `检出「${path}」已不存在或不再是 git 检出，无法确认要删的是什么`)
  }
  if (usability === 'foreign') {
    return refuse('foreign-checkout', `检出「${path}」属于另一个仓库（软链被改指过？）：绝不越界删除`)
  }

  // ── 闸门 4 · 工作树干净 ────────────────────────────────────────────────
  const dirtyFiles = await porcelainPaths(path, input.gitRun)
  if (dirtyFiles.length > 0 && input.force !== true) {
    return refuse(
      'dirty',
      `检出里还有 ${dirtyFiles.length} 个未提交的改动：先提交或确认丢弃，再点一次`,
      dirtyFiles,
    )
  }

  // ── 四道闸门全过，开始删除（顺序固定） ─────────────────────────────────
  const removed = await removeWorktree(
    input.ownerCwd,
    path,
    // 脏而人已确认时才加 --force；干净的检出不需要它。
    { force: input.force === true || dirtyFiles.length > 0 },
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

  // 分支只做安全删除：`-d` 拒绝就如实回答，绝不改成 `-D`（Q7）。
  const deleted = await deleteMergedBranch(input.ownerCwd, branch, input.gitRun)
  const branchDeleted = deleted.code === 0

  const deletedTags: string[] = []
  for (const tag of await tagsUnderPrefix(input.ownerCwd, `guard/${state.runId}/`, input.gitRun)) {
    if (await deleteRef(input.ownerCwd, tag)) deletedTags.push(tag)
  }

  const cleaned: CleanupRecord = {
    at: input.now ?? Date.now(),
    worktreeRemoved: true,
    branchDeleted,
    deletedTags,
  }
  const event: GuardEvent = {
    type: 'run.cleaned',
    at: cleaned.at,
    runId: state.runId,
    worktreeRemoved: cleaned.worktreeRemoved,
    branchDeleted: cleaned.branchDeleted,
    deletedTags: cleaned.deletedTags,
  }
  // 台账目录留下（审计与历史）：只写一条记录与一个事件。
  await store.update({ ...state, cleaned, updatedAt: cleaned.at }, [event])
  return { ok: true, alreadyClean: false, cleaned }
}

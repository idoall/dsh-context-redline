/**
 * The anchor-side redline ops: `anchor.plan`, `anchor.start` and the three
 * helpers that own the L1 rule card and the live runtime mount.
 *
 * PURE MOVE out of `src/host/redline-channel.ts` (v4.4 split, T2): every
 * declaration below is byte-identical with the one it replaced, so behaviour is
 * unchanged. Dependencies run strictly one way — this module imports
 * `./redline-domain` and shared/external modules, NEVER `./redline-channel` and
 * never another op module. `anchorStart` reaches the shared run-id predicate
 * `isSafeRunId` through the domain layer, exactly like the channel does.
 */
import { access, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  anchorDraftOf,
  anchorGate,
  carrierControl,
  dshHomeOf,
  fail,
  guardStoreFor,
  guardTierArgOf,
  isSafeRunId,
  probeGuardRunRoot,
  resolveAnchorSource,
  resolveSupervisedConfig,
  sessionIdOf,
  type CarrierLlmDirectoryFace,
  type DshWorktreeIntent,
  type RedlineOpHandler,
} from './redline-domain'
import { dshWorktreeServiceOf, isSafeBaseBranchRef } from './dsh-worktree'
import { mountL1AnchorRuntime } from './goal-supervisor/attach'
import { markFirstMessageDelivered, recordActiveExecutor } from './goal-supervisor/create'
import { checkoutUsability, dirtyRefusalOf, type CheckoutUsability } from './goal-supervisor/git'
import { locateRunRoot } from './goal-supervisor/run-location'
import { GuardStore } from './goal-supervisor/store'
import { buildAnchorRecord, createRedlineAnchorStore, reportAnchorFailure } from './redline-anchor-store'
import {
  anchorRequestFingerprint,
  anchorTitle,
  composeAnchorOrProblem,
  type AnchorDraft,
} from '../shared/redline-anchor'
import { REDLINE_ERROR } from '../shared/redline-errors'
import type { GuardTier } from '../shared/redline-guard-tier'
import { redlineOk } from '../shared/redline-route'
import { stableFingerprint } from '../redline/manifest'

/**
 * True when this `anchor.start` owns an L1 rule card (docs/21 §4.2.1).
 *
 * A plain anchored conversation (no supervisor run) is L1 by default: that is the
 * anchored-conversation product path, so the legacy shape keeps its card. An
 * EXPLICIT tier decides too: `none` stays a clean L0 conversation, and
 * `supervised` gets a card only when no run was named (there is no L2 ledger to
 * own it then).
 *
 * `side-eval` never owns a new card: creating that tier is refused in
 * `anchorStart` (the bypass observer it was named after is gone), so a `true`
 * here would only be reachable if that refusal were removed — and then it would
 * silently resurrect a tier with no capability.
 */
function wantsL1Card(tier: GuardTier | undefined, hasRun: boolean, runtimeAnchor: string): boolean {
  if (runtimeAnchor.trim() === '') return false
  if (tier === undefined) return !hasRun
  if (tier === 'none') return false
  if (tier === 'side-eval') return false
  return !hasRun
}

/**
 * Persist one L1 rule card AFTER its session exists.
 *
 * The session creation has already succeeded by the time this runs, so NO failure
 * here may turn into a failed start: a rejected card is reported through
 * `reportAnchorFailure` (logger + durable JSONL under plugin data) and the start
 * still returns its session. The card is keyed by the exact session id, so the
 * cold-start watcher finds the same conversation and nobody else.
 */
async function persistL1AnchorCard(
  ctx: Context,
  input: {
    readonly sessionId: string
    readonly draft: AnchorDraft
    /**
     * Where the card says the conversation works. For a DSH worktree start this
     * is the checkout the host created (`created.path`), never the source
     * project: a cold start mounts the runtime by reading this field, so the
     * source spelling would silently move the session back out of its tree.
     */
    readonly cwd: string
    readonly worktreeBranch?: string
    readonly repositoryRoot?: string
  },
): Promise<boolean> {
  let record
  try {
    record = buildAnchorRecord({
      sessionId: input.sessionId,
      goal: input.draft.goal,
      acceptance: input.draft.acceptance,
      discipline: input.draft.discipline,
      cwd: input.cwd,
      ...(input.worktreeBranch === undefined ? {} : { worktreeBranch: input.worktreeBranch }),
      ...(input.repositoryRoot === undefined ? {} : { repositoryRoot: input.repositoryRoot }),
    })
  } catch (error) {
    // The human confirmed these bytes, so a rejection here is a plugin bug (not a
    // bad request): keep the session, make the missing card explainable.
    await reportAnchorFailure(ctx, input.sessionId, error)
    return false
  }
  try {
    await createRedlineAnchorStore(ctx).write(record)
    return true
  } catch (error) {
    await reportAnchorFailure(ctx, input.sessionId, error)
    return false
  }
}

/**
 * Mount the L1 live runtime right after the card exists (docs/21 §4.1).
 *
 * `anchor.start` waits for the session because the card must never strand a
 * creation, so `agent/created` has already fired by now. This is the only point
 * where a brand-new L1 conversation can get its Side-Eval, turn-stopping and
 * executor fallback without waiting for a restart.
 *
 * Every failure is reported, never thrown: the session exists and the human
 * asked for a conversation, not for a failure.
 */
async function mountL1RuntimeForFreshSession(ctx: Context, sessionId: string): Promise<void> {
  const registry = ctx.get('agents') as { get?(id: string): unknown } | undefined
  const live = registry?.get?.(sessionId)
  if (live === undefined || live === null) {
    await reportAnchorFailure(ctx, sessionId, new Error('L1 runtime mount skipped: the live agent is unavailable after anchor.start'))
    return
  }
  try {
    const mounted = await mountL1AnchorRuntime(ctx as never, live as never)
    if (mounted === null) {
      await reportAnchorFailure(ctx, sessionId, new Error('L1 runtime mount skipped: the live agent has no usable session context'))
    }
  } catch (error) {
    await reportAnchorFailure(ctx, sessionId, error)
  }
}

/** Deterministic identities for one anchored conversation request. */
function anchoredIds(operationId: string) {
  const suffix = stableFingerprint(operationId)
  return {
    sessionId: `session-anchor-${suffix.slice(0, 24)}`,
    promptRequestId: `anchor-prompt-${suffix.slice(24, 48)}`,
  }
}

/** Read-only anchored-conversation preview; no session or ledger write. */
export const anchorPlan: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const composed = composeAnchorOrProblem(draft)
  if (!composed.ok) return fail(REDLINE_ERROR.anchorInvalid, composed.message)
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  const { config, cwd, workspaceId } = resolved.source
  const effective = resolveSupervisedConfig(ctx, config)
  return redlineOk({
    snapshot: composed.value.text,
    snapshotFingerprint: composed.value.fingerprint,
    requestFingerprint: anchorRequestFingerprint(draft),
    title: anchorTitle(draft),
    workspaceId,
    // The dialog shows this read-only: the probes and every relative path of
    // the new run resolve against it, so a handoff written for another repo is
    // visible before the human confirms instead of after the first probe fails.
    cwd,
    config: {
      agentPreset: effective.config.agentPreset,
      provider: effective.config.provider,
      model: effective.config.model,
      ...(effective.config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: effective.config.reasoningEffort }),
    },
  })
}

/** Create one ordinary root conversation with the frozen runtime snapshot; no return path. */
export const anchorStart: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const operationId = typeof call.operationId === 'string' ? call.operationId.trim() : ''
  if (sessionId === null || operationId === '' || operationId.length > 200) return fail(REDLINE_ERROR.badRequest)
  // The tier is part of what the human confirmed: an explicit but illegal value
  // is a structured refusal, never a silent historical start with rules the
  // human did not choose. A missing value keeps the legacy shape.
  const tierArg = guardTierArgOf(call)
  if (!tierArg.ok) return fail(REDLINE_ERROR.badRequest, tierArg.message)
  // L1 is closed for CREATION (2026-12-11 product decision): its only
  // distinguishing feature, the bypass observer, was deleted and the label no
  // longer promises one, so a new `side-eval` session would be a tier with no
  // capability. Existing rule cards are untouched: they still load and cold-start
  // through `attachL1Anchor`, which never comes through this handler. Refused
  // here, before any session or ledger write, with a code the dialog can turn
  // into "use L0 or L2" instead of a generic bad-request.
  if (tierArg.tier === 'side-eval') return fail(REDLINE_ERROR.l1Retired)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const composed = composeAnchorOrProblem(draft)
  if (!composed.ok) return fail(REDLINE_ERROR.anchorInvalid, composed.message)
  if (call.snapshotFingerprint !== composed.value.fingerprint
    || call.requestFingerprint !== anchorRequestFingerprint(draft)) return fail(REDLINE_ERROR.draftsChanged)
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  const effective = resolveSupervisedConfig(ctx, resolved.source.config)
  const { cwd: sourceCwd, workspaceId: sourceWorkspaceId } = resolved.source
  const baseConfig = effective.config
  const guardRunId = typeof call.guardRunId === 'string' ? call.guardRunId.trim() : ''
  if (guardRunId !== '' && !isSafeRunId(guardRunId)) {
    return fail(REDLINE_ERROR.badRequest, 'run id is invalid')
  }
  // ── L1 独立工作树的开关（docs/23 §4.4.1）──────────────────────────────
  // 只接受布尔值：`worktree: 'yes'` 这种版本错位绝不能默默当成 false 开一个
  // 源仓库会话。有 `guardRunId` 时这份开关没有意义（L2 的检出由台账决定），
  // 直接忽略——对话框残留的值不该把一条合法 L2 启动变成错误。
  if (call.worktree !== undefined && typeof call.worktree !== 'boolean') {
    return fail(REDLINE_ERROR.badRequest)
  }
  const wantsL1Worktree = call.worktree === true && guardRunId === ''
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') {
    return fail(REDLINE_ERROR.badRequest)
  }
  const requestedFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom.trim() : ''
  // A base ref is handed to git; validate it BEFORE any session or ledger write
  // and keep the offending text so the dialog can show what to fix.
  if (requestedFrom !== '' && !isSafeBaseBranchRef(requestedFrom)) {
    // The predicate narrows `requestedFrom` to `never` in this branch; the
    // offending text comes from the un-narrowed value so the dialog can show it.
    const shown = typeof call.worktreeFrom === 'string' ? call.worktreeFrom : ''
    return fail(REDLINE_ERROR.badRequest, `worktree base branch is invalid: ${shown}`)
  }
  if (wantsL1Worktree) {
    // L0 是一条纯净会话，没有可以承载规则卡的工作树：拒绝而不是静默降级。
    if (tierArg.tier === 'none') {
      return fail(REDLINE_ERROR.badRequest, 'L0 does not support a worktree: turn the option off')
    }
    // 没装可选宿主插件时必须明说，而不是开一个源仓库会话假装成功。
    if (dshWorktreeServiceOf(ctx) === undefined) {
      return fail(REDLINE_ERROR.badRequest, 'the host worktree service is unavailable; turn the option off')
    }
  }
  // The harness home is needed BEFORE any run-existence check: a plugin-data run
  // is not under the checkout at all, so the old `docs/guard` access test would
  // answer "supervisor run is missing" for a ledger that exists.
  const home = dshHomeOf(ctx)
  const requestedWorktree = typeof call.guardWorktreePath === 'string' ? call.guardWorktreePath.trim() : ''
  let runCwd = ''
  if (requestedWorktree !== '') {
    if (guardRunId === '') return fail(REDLINE_ERROR.badRequest, 'worktree requires a supervisor run id')
    // Only this run's own worktree, so neither `..` nor a symlink can point the
    // new session at an unrelated checkout.
    //
    // The ANCHOR is the source repository's own `realpath`: resolving the
    // expected path first (as this code used to) lets a symlinked `.guard` or
    // `.guard/worktrees` move BOTH sides into another repository at once, and
    // the comparison then proves only that a foreign checkout equals itself.
    const expected = join(sourceCwd, '.guard', 'worktrees', guardRunId)
    try {
      const anchor = join(await realpath(sourceCwd), '.guard', 'worktrees', guardRunId)
      const resolvedWorktree = await realpath(requestedWorktree)
      if (resolvedWorktree !== anchor) {
        return fail(REDLINE_ERROR.badRequest, 'worktree does not belong to this run')
      }
      await access(join(resolvedWorktree, '.git'))
      // A plugin-data run records the checkout it works in, and macOS resolves
      // `/var` to `/private/var`: both spellings of the same directory are tried.
      let located = null as Awaited<ReturnType<typeof locateRunRoot>>
      for (const owner of [resolvedWorktree, expected]) {
        located = await locateRunRoot({ cwd: owner, runId: guardRunId, home, workspace: owner })
        if (located !== null) break
      }
      if (located === null) throw new Error('run is missing in that worktree')
    } catch {
      return fail(REDLINE_ERROR.badRequest, 'worktree is unavailable')
    }
    // Always store the canonical path under `sourceCwd` rather than raw client spelling.
    runCwd = expected
  }
  const rawPermission = call.permissionPreset
  if (rawPermission !== undefined && rawPermission !== 'danger-full-access') {
    return fail(REDLINE_ERROR.badRequest, 'permission preset is invalid')
  }
  const permissionPreset = rawPermission === 'danger-full-access' ? rawPermission : undefined
  // 这一次 `control.start` 要交给宿主的工作树意图（`docs/23` §4.4.1/§4.4.2）：
  //   · L1 独立会话：只带基础分支，名字由宿主自动生成；
  //   · L2 待创建 run：名字/基础分支来自台账（`guard/<runId>`），因为台账才是
  //     这次运行的唯一事实来源；
  //   · 历史 plugin 工作树 / 普通 run：`undefined`，请求形状一字节不变。
  let dshWorktree: DshWorktreeIntent | undefined
  /**
   * True when this start is the one that would ASK the host to create the run's
   * checkout (`worktreePending`). A run that already has one takes the identical
   * `dshWorktree` intent for the idempotent reuse path, so the two cannot be
   * told apart by `dshWorktree !== undefined`.
   */
  let pendingDshWorktree = false
  /**
   * The run's own ledger, when this start located it somewhere the legacy
   * `guardStoreFor(cwd, …)` cannot see (a DSH run that already moved into its
   * checkout keeps its ledger in plugin data with `workspace = created.path`).
   * Undefined keeps every historical read exactly where it was.
   */
  let probedStore: GuardStore | undefined
  /** The checkout the ledger names: the directory the run really works in. */
  let ledgerCwd: string | undefined
  if (wantsL1Worktree) {
    dshWorktree = { ...(requestedFrom === '' ? {} : { from: requestedFrom }) }
  }
  // `guardWorktreePath` is the historical plugin layout and owns its own
  // validation below; the DSH shapes are located by their ledger instead.
  if (guardRunId !== '' && requestedWorktree === '') {
    const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, guardRunId, home, { includeOwnedCheckout: true })
    if (!probed.ok) {
      // An unreadable record is not "missing": keep it observable instead of
      // mislabeling a corrupt ledger as a run that never existed.
      if (!probed.missing) return fail(REDLINE_ERROR.internal, probed.message)
    } else if (probed.meta.worktreeMode === 'dsh') {
      const pending = probed.meta.worktreePending === true
      // A created checkout must still be USABLE — not merely present.
      //
      // `stat` FOLLOWS symlinks, so a link to a scratch directory satisfied the
      // old "the directory is there" test and the start ran to completion: Step 4b
      // moved the session's `workingDirectory` into that directory, Step 5's
      // `changedPaths` silently answered `[]` for a non-git tree (no error at all),
      // Step 6 bound `run.json` to the session with `phase: 'running'`, and Step 7
      // sent the first message — a run with no git, no scope audit and no
      // checkpoint/rollback, whose ledger can never be opened again.
      //
      // `checkoutUsability` answers the whole question at once: a real directory,
      // a git checkout, and the SAME repository as the one this run belongs to
      // (`sourceWorkspace`, the field `finalizeDshWorktreeRun` froze; the source
      // project is the fallback for a ledger that never recorded one).
      const usability: CheckoutUsability | null = pending
        ? null
        : probed.path === undefined
          ? 'missing'
          : await checkoutUsability(probed.meta.sourceWorkspace ?? sourceCwd, probed.path)
      // The ledger names the checkout, so "the directory is gone" is a fact — not
      // the "run is missing" the historical plugin probe would answer a few lines
      // below. Saying it here keeps the diagnosis actionable (restore or archive)
      // and never falls through into a path that could start in the source repo.
      if (usability === 'missing') {
        return fail(
          REDLINE_ERROR.badRequest,
          'the run worktree directory is missing; restore or archive this run before starting it again',
        )
      }
      // A real checkout of ANOTHER repository is neither this run's checkout nor a
      // missing directory: a retargeted symlink has to be put back, so the repair
      // names restoring rather than recreating. Both refusals are decided BEFORE
      // any session, `worktrees.create` or ledger write.
      if (usability === 'foreign') {
        return fail(
          REDLINE_ERROR.badRequest,
          'the run worktree belongs to another repository; restore it before starting this run again',
        )
      }
      if (pending || usability === 'ok') {
        pendingDshWorktree = pending
        dshWorktree = probed.worktree ?? { name: `guard/${guardRunId}` }
        probedStore = new GuardStore(probed.root)
        ledgerCwd = probed.path
      }
    }
  }
  // A worktree run keeps its own checkout. It never gets a workspace of its own:
  // the header stays on the source project (which is what DSH groups the sidebar
  // by) and only the effective directory moves — see the `projectCwd` field.
  //
  // Both `'dsh'` shapes are located by their ledger and skipped here: a pending
  // run has no checkout on disk yet (the host creates it inside `control.start`),
  // and a created one keeps no ledger under the source project at all. The
  // probe below would refuse both for the wrong reason.
  if (dshWorktree === undefined && runCwd === '' && guardRunId !== '') {
    // Check both checkout roots when `guardWorktreePath` is omitted: a stale
    // worktree must never silently hijack a main-workspace run, and a fallback
    // candidate must pass the same `.git` + realpath boundary check.
    // A readable run in ANY layout counts, and a stale directory still counts:
    // two copies of one id must refuse instead of silently hijacking (the old
    // rule keyed on the path, and a hand-made empty directory is exactly the
    // stale copy that rule exists for).
    let hasSourceLedger = true
    try { await access(join(sourceCwd, 'docs', 'guard', guardRunId)) } catch { hasSourceLedger = false }
    if (!hasSourceLedger) {
      hasSourceLedger = await locateRunRoot({ cwd: sourceCwd, runId: guardRunId, home, workspace: sourceCwd }) !== null
    }
    const worktreesRoot = join(sourceCwd, '.guard', 'worktrees')
    const candidate = join(worktreesRoot, guardRunId)
    let hasWorktreeLedger = false
    try {
      // Anchored on the SOURCE repository, exactly like `anchorStart` and
      // `probeGuardRunRoot`: resolving `worktreesRoot` first would let a
      // symlinked parent directory answer for another repository's checkout.
      const resolvedRepo = await realpath(sourceCwd)
      const resolvedCandidate = await realpath(candidate)
      if (resolvedCandidate === join(resolvedRepo, '.guard', 'worktrees', guardRunId)) {
        await access(join(resolvedCandidate, '.git'))
        // The recorded owner of a plugin-data run is the checkout it works in;
        // macOS resolves `/var` to `/private/var`, so both spellings are tried.
        for (const owner of [resolvedCandidate, candidate]) {
          const located = await locateRunRoot({ cwd: owner, runId: guardRunId, home, workspace: owner })
          if (located !== null) {
            hasWorktreeLedger = true
            break
          }
        }
        if (!hasWorktreeLedger) {
          try {
            await access(join(resolvedCandidate, 'docs', 'guard', guardRunId))
            hasWorktreeLedger = true
          } catch { /* no legacy copy in this checkout either */ }
        }
      }
    } catch { /* not a valid worktree run */ }
    if (hasSourceLedger && hasWorktreeLedger) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run exists in both workspace and worktree; specify guardWorktreePath')
    }
    if (!hasSourceLedger && !hasWorktreeLedger) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run is missing')
    }
    if (hasWorktreeLedger) runCwd = candidate
  }
  // ── A new checkout copies the SOURCE project's CURRENT state ───────────────
  // Only the two shapes that really create one are gated: an L1 rule session
  // with the option on, and an L2 ledger still waiting for `worktrees.create`.
  // A historical plugin checkout and an already-finalized DSH one are NOT
  // re-checked — they check out what the ledger froze, and adding a refusal
  // there would change paths this requirement never mentions.
  //
  // The probe runs before `recordActiveExecutor` (the first ledger write below)
  // and before `control.start`: a refusal must leave zero sessions, zero
  // `worktrees.create` calls and an untouched ledger.
  if (wantsL1Worktree || pendingDshWorktree) {
    const refusal = await dirtyRefusalOf(sourceCwd)
    if (refusal !== null) return fail(REDLINE_ERROR.badRequest, `${refusal.detail}；${refusal.fix}`)
  }
  const cwd = runCwd === '' ? sourceCwd : runCwd
  // A worktree run keeps the SOURCE project as its header directory: DSH groups
  // the sidebar by `header.cwd === workspace.path`, and the plugin must never
  // register the run directory as a workspace of its own. The session is moved
  // into the checkout through the Host working-directory service instead, so it
  // stays grouped under the project the run belongs to.
  const workspaceId = sourceWorkspaceId
  let config = baseConfig
  const requested = call.config !== null && typeof call.config === 'object'
    ? call.config as Record<string, unknown>
    : null
  if (requested !== null) {
    const provider = typeof requested.provider === 'string' ? requested.provider.trim() : ''
    const model = typeof requested.model === 'string' ? requested.model.trim() : ''
    const reasoningEffort = typeof requested.reasoningEffort === 'string' ? requested.reasoningEffort.trim() : undefined
    if (provider === '' || model === '') return fail(REDLINE_ERROR.badRequest)
    const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
    if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
    let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
    try { info = await llm.resolveModelInfo(provider, model) } catch { return fail(REDLINE_ERROR.badRequest, 'selected model is unavailable') }
    if (reasoningEffort !== undefined && !info.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
      return fail(REDLINE_ERROR.badRequest, 'selected reasoning effort is unavailable')
    }
    config = {
      ...config,
      provider,
      model,
      reasoningEffort: reasoningEffort ?? info.reasoning?.defaultEffort ?? 'not-specified',
      inheritedFrom: 'confirmation-selection',
    }
  }
  const ids = anchoredIds(operationId)
  const title = anchorTitle(draft)
  const control = carrierControl(ctx)
  if (guardRunId !== '') {
    // Validate the run BEFORE touching its ledger: a missing record, a run
    // already mounted by another session, or a finished run must not have its
    // `activeExecutor` rewritten by a start that will then fail (or by a second
    // start reusing the id). A retry of THIS operation is allowed: its
    // deterministic carrier id is exactly what the run was bound to.
    const store = probedStore ?? (await guardStoreFor(ctx, cwd, guardRunId)).store
    let meta: Awaited<ReturnType<GuardStore['readMeta']>>
    try {
      meta = await store.readMeta()
    } catch (error) {
      return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : 'run meta is unreadable')
    }
    if (meta === null) return fail(REDLINE_ERROR.badRequest, 'supervisor run is missing')
    if (meta.sessionId !== undefined && meta.sessionId !== ids.sessionId) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run is already mounted by another session; refusing to reuse it')
    }
    if (meta.sessionId === undefined && meta.phase !== 'ready' && meta.phase !== 'setup-failed') {
      return fail(REDLINE_ERROR.badRequest, `supervisor run is not startable (phase: ${meta.phase})`)
    }
    // Freeze the route BEFORE the session exists. The first turn's audit reads
    // `run.json` and writes the ledger back; recording this after `start()`
    // raced that audit, which could erase `activeExecutor` with its own snapshot.
    await recordActiveExecutor(ledgerCwd ?? cwd, guardRunId, {
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    }, home).catch(() => undefined)
  }
  const result = await control.start({
    carrierId: ids.sessionId,
    cwd,
    agentPreset: config.agentPreset,
    agentOptions: {
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    },
    workspaceId,
    ...(runCwd === '' ? {} : { projectCwd: sourceCwd }),
    ...(dshWorktree === undefined ? {} : { dshWorktree }),
    title,
    promptRequestId: ids.promptRequestId,
    promptText: draft.task.trim(),
    runtimeAnchor: composed.value.text,
    ...(guardRunId === '' ? {} : { guardRunId }),
    ...(permissionPreset === undefined ? {} : { permissionPreset }),
  })
  if (!result.ok) return fail(REDLINE_ERROR.internal, `anchor start held: ${result.cause}`)
  // The host's own four fields are the truth when it created a checkout: the
  // card and the reply read them instead of guessing a path.
  const created = result.createdWorktree
  // The session exists NOW, which is the only point where both facts hold: a card
  // would be truthful, and a card write failure can no longer strand a start.
  // The watcher skips sessions whose id this plugin did not mint, so an ordinary
  // conversation never reads this file.
  if (wantsL1Card(tierArg.tier, guardRunId !== '', composed.value.text)) {
    // The card names where the conversation REALLY works: a host checkout that
    // already took the session over, never the source project it was created
    // from (a cold start mounts the runtime from this field).
    if (await persistL1AnchorCard(ctx, {
      sessionId: ids.sessionId,
      draft,
      cwd: created?.path ?? cwd,
      ...(created === undefined
        ? {}
        : { worktreeBranch: created.branch, repositoryRoot: created.repositoryRoot }),
    })) {
      // The card exists NOW, so the runtime can attach to the live session. A
      // failed write must not mount a runtime whose durable rules are missing.
      await mountL1RuntimeForFreshSession(ctx, ids.sessionId)
    }
  }
  if (guardRunId !== '') {
    // The supervisor ledger says whether the first task ever arrived; a fire-and-
    // forget write keeps the response fast while still recording it.
    //
    // The directory must be the one the ledger now claims: `control.start` runs
    // `finalizeDshWorktreeRun`, which moves `run.json.workspace` to `created.path`,
    // so writing through the SOURCE project afterwards would not locate the run
    // and the marker would be silently lost (a new DSH L2 run never set it).
    await markFirstMessageDelivered(created?.path ?? ledgerCwd ?? cwd, guardRunId, home).catch(() => undefined)
  }
  return redlineOk({
    sessionId: ids.sessionId,
    title,
    mode: result.mode,
    delivery: result.delivery,
    messageId: result.messageId,
    ...(created === undefined ? {} : { worktreeBranch: created.branch }),
  })
}

/**
 * dsh-context-redline — Host half (installed package entry).
 *
 * A plain Cordis plugin module (ESM) loaded by the harness as the
 * `dsh-context-redline` loader row. Since v0.9 the Host half is built on *projection
 * units* (`timeline.ts`): registered on `ctx.sessionProjections`, they fold a
 * session's durable event log into the per-request context-composition
 * timeline and let the harness stream the finished values to the browser
 * through its push pipeline. The one exception is the on-demand detail
 * channel (detail.ts): a single generic Connection RPC endpoint serving the
 * heavy collections per VIEWING client, so the wire value every channel
 * carries whole stays a slim head.
 *
 * Required service: the session-projection registry (the framework drives
 * the unit over `session/event` and persists its state via the projection
 * cache). The module-level `inject` is the one gate: Cordis keeps this
 * plugin PENDING until the registry exists, re-runs it when a provider is
 * replaced, and an absent registry leaves the plugin inert (safe). The
 * registration itself is an effect whose disposer rides the calling fiber —
 * an unloaded plugin's key disappears from drives and snapshots.
 */

import type { Context } from '@deepseek-ai/cordis'
import { createContextActivityDefinition } from './activity'
import { createToolAttribution } from './attribution'
import { watchBalanceChannel } from './balance'
import { watchActivityBackfill } from './backfill'
import { Config, resolveBounds } from './config'
import { watchDetailChannel, type DetailChannelGate } from './detail'
import type { TimelineState } from './fold'
import type { HeadersState } from './headers'
import type { ActivityState } from './activity'
import { createFallbackActivityDefinition, createFallbackHeadersDefinition, createFallbackTimelineDefinition } from './fallback'
import { createContextHeadersDefinition } from './headers'
import { watchRedlineChannel } from './redline-channel'
import { registerHandoffSkill } from './handoff-skill'
import { registerSupervisedHandoffActionCard } from './redline-action-card'
import { watchCardSchedules } from './redline-card-schedule'
import { registerExecutionSkill } from './execution-skill'
import { watchGoalSupervisors } from './goal-supervisor/attach'
import { watchCarrierRecovery } from './redline-carrier-recovery'
import { watchStepIdentity } from './stepIdentity'
import { createContextTimelineDefinition } from './timeline'
import { detectHarnessVersion } from './version'
import { versionNoticeOf } from './version-notice'
import { meetsBaseline } from '../shared/version'

export const name = 'dsh-context-redline'

export const inject = ['sessionProjections']

/**
 * Entry config: retention/slice bounds, validated by cordis (Standard Schema).
 * Re-exported as both value (the validator) and type (the interface).
 */
export { Config } from './config'

export async function apply(ctx: Context, config: Config): Promise<void> {
  // The copy-paste handoff skill is independent of the projection generation:
  // arm it before the baseline gate so even a below-baseline harness whose
  // skills registry exists still gets the guidance.
  registerHandoffSkill(ctx)
  registerExecutionSkill(ctx)
  // 方案 A 的极简主入口：宿主支持 Action Cards 时注册「一键预检并创建」卡片。
  // 走防御式可选注入（`ctx.inject(['actionCards'])`），**不**进模块级 inject，
  // 所以不支持卡片的宿主照旧启动、面板零影响。同样在 baseline gate 之前武装：
  // 它只依赖自己的 route 与可选卡片服务，与投影代际无关。
  registerSupervisedHandoffActionCard(ctx)
  // 一次性排期的时钟（`docs/29`）：等待期只有插件自己的 `setTimeout`（unref）+ 启动
  // 补扫，**零模型调用**；到点才走与点击同一条 `anchor.start`。没有插件数据目录的
  // 组合里它什么也不 arm，插件照常工作。
  watchCardSchedules(ctx)
  // OUR edit-surface channel (redline-channel.ts — the single file of ours that
  // upstream's host entry wires). Armed BEFORE the baseline gate and therefore
  // on BOTH sides of it: it owns its own namespaced route and depends on no
  // projection generation, so a below-baseline harness must not lose it.
  watchCarrierRecovery(ctx)
  // Cold start for supervised sessions: re-arm the anchors, the tool guard and
  // the turn-stopping audit when a run's session is reopened in a new process.
  watchGoalSupervisors(ctx as never)
  watchRedlineChannel(ctx)
  // The DeepSeek platform balance route (balance.ts): independent of the
  // projection generations, so it arms on either side of the baseline gate —
  // every face it reads is runtime-proved, and an unarmed route just means
  // the dashboard's capsule never appears.
  watchBalanceChannel(ctx)
  // The baseline gate: a harness BELOW the supported baseline (detected at
  // apply time — see version.ts) never gets the real folds, since its log
  // shapes and seam faces are outside the compat matrix. Fallback units
  // serve the client zeroed data plus the gate record instead. An
  // UNDETECTABLE version is not a gate: detection failure fails open into
  // the normal composition below.
  const harnessVersion = detectHarnessVersion(ctx)
  // 加载时的软提示（只有一条，且只在高于支持上限时）：DSH 已经允许本插件
  // 加载，所以这里**不**抛错、**不**改行为；说的是「版本越界、重启后可能整个
  // 插件被跳过、界面不会有提示」，以及去哪看解法。
  const versionNotice = versionNoticeOf(harnessVersion)
  if (versionNotice !== undefined) console.warn(versionNotice)
  if (harnessVersion !== undefined && !meetsBaseline(harnessVersion)) {
    // Even fallback projections must finish registering before activation.
    await ctx.sessionProjections.register(createFallbackTimelineDefinition(harnessVersion) as never)
    await ctx.sessionProjections.register(createFallbackHeadersDefinition() as never)
    await ctx.sessionProjections.register(createFallbackActivityDefinition() as never)
    return
  }
  // Tool-to-plugin attribution (see attribution.ts): the static chain from
  // toolSources.ts stays the backbone, the runtime register() hook adds
  // third-party / agent-scoped / dynamic tools on top. Strictly additive — an
  // unsupported cordis or a missed read degrades to the static chain.
  const attribution = createToolAttribution(ctx)
  // Step-boundary message identity guard (see stepIdentity.ts): mints an id
  // for any pre-step message that would persist unidentified — the harness's
  // load path refuses such events wholesale, permanently bricking the session.
  watchStepIdentity(ctx)
  // The split wire generation (detail.ts): the detail channel arms whenever
  // the connection/sessions/webServer services compose (load order never
  // assumed), and the unit's view reads the gate per serve — slim while the
  // channel is live, inline otherwise.
  let gate: DetailChannelGate = { live: false }
  const timeline = await ctx.sessionProjections.register<'redlineTimeline', TimelineState>(
    createContextTimelineDefinition(config, () => gate.live),
  )
  await ctx.sessionProjections.register<'redlineHeaders', HeadersState>(
    createContextHeadersDefinition(name => attribution.ownerOf(name)),
  )
  await ctx.sessionProjections.register<'redlineActivity', ActivityState>(createContextActivityDefinition())
  // Publish the reader only after all registrations are ready. The registry
  // owns disposal on this fiber; retained handles replace deprecated key reads.
  gate = watchDetailChannel(ctx, resolveBounds(config), timeline)
  // The overview's cold-history warm-up (backfill.ts): sessions folded before
  // a unit existed get their rows from one background cold read each, run on
  // demand — the dashboard (the rows' only reader) summons the pass through
  // the plugin's fetch route the first time it opens.
  watchActivityBackfill(ctx)
  // ⚠️ **这里原来还有 `installSettings(ctx)`（`src/host/settings.ts`），2026-10-06 按 `docs/10` M3-23 删除**：
  // 那条路要求 `ctx.settings.register(ns, schema)`，而本运行时（DSH 0.2.0-rc.2）**没有这个面**
  // （`docs/01` F39 实测：服务只有 `describe/update/replace/mutate`）⟹ 它一定在
  // `typeof service.register !== 'function'` 处返回，是个**永不生效的注册**。
  // 偏好面的**唯一活路**是本插件 loader Config 里的 `.volatile()` 字段（`src/host/config.ts`）：
  // 客户端的设置卡挂在 Plugins 页的 `plugins.bundle.config` 席位，数据直接来自那份 Config schema。
  // 若将来某个运行时的 `settings.register` 回来了，从 git 历史取回 `src/host/settings.ts` 与这一行即可。
}

// ---- public type surface (stable for downstream consumers) -------------------

export type { Category, ContextEventRecord, RequestRecord, Snapshot, ContextTimeline, SurfaceNode } from '../shared/types'
export type { ActivityDay, ContextActivity, ContextHeaders, HeaderRecord, HeaderTool, ContextTimelineDetail, TimelineCounts, TimelineLast } from '../shared/types'
export type { PlatformBalance, PlatformBalanceEntry } from '../shared/types'
export type { ActivityState } from './activity'
export type { TimelineState } from './fold'
export type { HeadersState } from './headers'

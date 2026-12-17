/**
 * dsh-context-redline — Client half (installed package bundle entry).
 *
 * Registers a "上下文/Context" tab in the conversation view ring
 * (`conversation.view` slot, beside Chat/Trajectory) and renders the
 * context-composition timeline: current makeup, per-request stacked-bar
 * history, context events, and the live message list.
 *
 * Since v0.9 the tab rides the harness's session-projection pipeline
 * (`redlineTimeline` projection key), read from the framework standard kit
 * (`useProjection('redlineTimeline')`, a standard prop on every session-scope
 * slot component). The wire value is the split generation's slim head; the
 * heavy collections arrive on demand from the host's detail endpoint, one
 * read per viewing client (timelineSource.ts). No polling, no stale-while-
 * revalidate cache.
 *
 * This module is the body of the package's `./client` bundle: tsdown
 * (tsdown.config.ts) bundles it (external `react` — the browser module table
 * supplies it via the injected `require`) into the web boot handoff
 * (`window.__ModuleLoader__.load({id, factory})`). All imports from other
 * client modules are inlined by the bundler; everything here is zero-runtime
 * beyond the bundled source.
 */

import { createElement as h } from 'react'
import { DICT_EN, DICT_ZH } from './i18n'
import { registerContextCommand } from './command'
import { makeContextModal } from './components/contextModal'
import { makeSupervisorDock } from './components/supervisorDock'
import { makeSettingsCard, makePluginConfigCard } from './components/settingsCard'
import { modalStoreOf } from './modalStore'
import { openFileVia, type ClientCtx } from './services'
import { createContextSettings, type ConfigFormsFace, type SettingsField, type SettingsScopeBinderFace } from './settings'
import { makeContextView } from './components/contextView'
import { makeContextJumpButton } from './components/contextJump'
import { makeHandoffActionCard } from './components/handoffActionCard'
import { SUPERVISED_HANDOFF_ACTION } from '../shared/redline-action-card'
import { watchHistoryFaces } from './historyPage'
import { watchPlacement } from './placement'
import { watchSidebarContextTab } from './sidebar'
import { makeViewKit } from './viewkit'

// Theme-native styles: the bundle's global-CSS channel injects each sheet as
// a plugin-owned <style data-plugin> tag at factory execution (the web boot
// loader and the HMR receiver claim tags carrying data-plugin). Import order
// IS cascade order across same-specificity rules: the Tailwind utilities
// first (the sibling sheets keep winning same-specificity ties), then base,
// then the per-component sheets in their original section order.
import './styles/tailwind.css'
import './styles/base.css'
import './styles/stats.css'
import './styles/jump.css'
import './styles/settings.css'
import './styles/stackedBar.css'
import './styles/trendChart.css'
import './styles/requestDetail.css'
import './styles/events.css'
// fileCard.css 已随孤岛 B（已删的上游五卡）删除（docs/10 M6-17）
import './styles/modal.css'
import './styles/browser.css'
// 共享确认按钮类：必须在 stats.css 之后导入以保持原有层叠覆盖关系。
import './styles/sharedButtons.css'
import './styles/childCard.css'
// 「上下文体检」卡（docs/19 §7）：自有 redline- 命名空间与自有 --redline-diag-* 令牌。
import './styles/diagnostics.css'
// 方案 A · 督导 Action Card 的独立样式表（自有 redline- 命名空间）。
import './styles/handoffActionCard.css'
import './styles/detailSections.css'
import './styles/attachments.css'
// agentGraph.css 已随孤岛 A（Agent 网络卡 + 费用/子 agent 模块）删除（docs/10 M6-17）
// overview.css 已随洞察面删除（用户 2026-10-05 选二）：96 个类全无引用

const NS = 'dsh-context-redline'

function apply(ctx: ClientCtx): void {
  // Bilingual dictionaries, registered via ctx.effect so a stop or HMR reload
  // disposes them; the tab label thunk and all UI text follow the active
  // locale through the bound translate — missing keys resolve through the
  // harness chain (en fallback, then the key).
  ctx.effect(() => {
    return ctx.locale.register(NS, { zh: DICT_ZH, en: DICT_EN })
  }, 'dsh-context-redline: dictionaries')
  const t = ctx.locale.bind(NS)

  const kit = makeViewKit(t)
  // History face of the harness gateway remotes, resolved through the
  // DECLARED inject — a non-declared read of the traced `remote.session`
  // proxy throws ("cannot get property … without inject") and would take
  // the browser down with the view. Injection waits for the service; a
  // harness that never composes the namespace never fires the callback and
  // the targeted fetches simply stay absent.
  watchHistoryFaces(ctx)
  const settings = createContextSettings()
  const ContextView = makeContextView(ctx, kit, settings)

  // Placement: the per-user `defaultPlacement` preference picks which
  // registration carries the view — the conversation tab, the right Sidebar
  // (dsh 0.1.5-rc.1+, optional by contract), or both (the default). Each
  // mount owns its disposer so the watcher takes down exactly what a
  // preference flip drops (see placement.ts).
  ctx.effect(() => watchPlacement(settings, {
    tab: () => ctx.slots.inject('conversation.view', () => {
      return ctx.slots.register(
        // order 20 renders right of Chat (0) and Trajectory (10); the locale
        // namespace put the framework `t` seat on the component's props too.
        { name: 'conversation.view', id: 'redline', order: 20, locale: NS, label: () => t('tab') },
        props => h(ContextView, props),
      )
    }),
    sidebar: () => watchSidebarContextTab(ctx, ContextView, t, NS),
  }), 'dsh-context-redline: placement')

  // Chat → Context jump: an icon in each finalized reply's action row that
  // opens the Context tab on the right Sidebar pinned to that reply's turn —
  // falling back to the conversation tab wherever the sidebar serves no tab
  // (see contextJump.tsx; the relay and view activation live in viewFocus.ts).
  const ContextJump = makeContextJumpButton(ctx, kit)
  ctx.slots.inject('conversation.chat.assistant-actions', () => {
    return ctx.slots.register(
      // After the shipped feedback entry (10), still inside the icon row.
      { name: 'conversation.chat.assistant-actions', id: 'redline-jump', order: 20, locale: NS },
      props => h(ContextJump, props),
    )
  })

  // `/redline` slash command: opens the context modal (see command.ts for
  // the trigger source). The modal itself renders from the input overlay
  // slot, opened per session through the hooks-compartment store.
  registerContextCommand(ctx, kit)
  const ContextModal = makeContextModal(ctx, kit, settings)
  ctx.slots.inject('conversation.input.overlay', () => {
    return ctx.slots.register(
      { name: 'conversation.input.overlay', id: 'redline-modal', order: 10, locale: NS,
        inject: (sessionId = '') => ({ hooks: { contextModal: modalStoreOf(sessionId) } }) },
      props => h(ContextModal, props),
    )
  })

  // Supervisor run dock: renders above the composer input box (`conversation.input.dock`)
  // for supervised sessions — collapsed bar while running, auto-expanded on completion
  // (merge confirmation) or block. Ordinary conversations render null.
  const openPath = openFileVia(ctx)
  const SupervisorDock = makeSupervisorDock(kit, {
    ...(openPath === undefined ? {} : { openPath }),
  })
  ctx.slots.inject('conversation.input.dock', () => {
    return ctx.slots.register(
      { name: 'conversation.input.dock', id: 'redline-supervisor', order: 20, locale: NS },
      props => h(SupervisorDock, props),
    )
  })

  // The Context Dashboard (see components/overviewPanel.tsx): the cross-session
  // insight surface. ⚠️ **The sidebar-foot ENTRY was removed on 2026-10-05** ——
  // the user said 「左侧抽屉的底部，我们不需要上下文批改的这个提示。可以去掉」
  // （the footer chip sat directly above Settings in the left drawer）。
  // The overlay below stays registered: it is the panel itself, and the open flag
  // still rides `overviewStore.ts`, so wiring a different opener later needs no
  // panel work. NOTE: with no opener registered today the overlay is unreachable
  // — flagged in `docs/10` M3-35 as a decision (keep for later wiring / remove).
  // ⚠️ **整块"洞察面"已按用户要求删除**（2026-10-05：「我推荐选二」—— 它是参考插件 dsh-context 的功能，
  // 我们的 demo 里没有；入口在更早一轮按同一要求拆掉）。删的是我们自己包里的那份复制品：
  // overviewPanel / overviewButton / overviewCard / overviewTokens / overviewUsage / heatmap / balanceCapsule
  // + overviewStore + 这处 `shell.overlay` 注册。**共用件一律保留**（`overview.ts` 是全仓核心装配、
  // `donut` / `pluginInfo` / `agentTree` / `statsTokens·Timing` / `sliceList` / `currentComposition` 我们的面板在用）。
  // 界线上不碰任何**别人的**插件与其样式。

  /** The injected face both preference cards ride: the settings store as the
   *  framework's hooks-compartment `useContextSettings` seat, plus the set verb. */
  const cardFace = (): {
    hooks: { contextSettings: typeof settings.store }
    set: (field: SettingsField, value: string) => void
  } => ({
    hooks: { contextSettings: settings.store },
    set: (field, value) => { settings.set(field, value) },
  })

  // Per-user display preferences. Two generations, two transports and seats,
  // switched by SERVICE PRESENCE (each deferred inject fires on exactly one
  // side; a host without its service never runs the callback):
  //   - the settingsScope generation registers the card on the keyed
  //     `settings.plugin.item` slot (Settings → Plugins → Plugin
  //     configuration), binding the Host-served `dsh-context-redline` namespace;
  //   - the Config-form generation (dsh 0.1.7+) retired that pair — there the
  //     card rides the configForms transport and the Plugins page's keyed
  //     `plugins.bundle.config` seat, alive only while the Host serves the
  //     namespace (the entry Config's volatile preference fields).
  // 方案 A · 督导 Action Card 的 Body。防御式可选注入：宿主没有卡片服务时
  // 这段回调永不触发，插件与面板照常工作（模块级 inject 里**没有** actionCards）。
  ctx.inject(['actionCards'], (raw) => {
    const c = raw as ClientCtx & {
      actionCards?: {
        register?(descriptor: {
          action: string
          locale: string
          Body: (props: never) => unknown
        }): () => void
      }
    }
    const cards = c.actionCards
    if (cards === undefined || typeof cards.register !== 'function') return
    const Body = makeHandoffActionCard(c)
    try {
      c.effect(() => (cards.register as NonNullable<typeof cards.register>)({
        action: SUPERVISED_HANDOFF_ACTION,
        // Our own locale namespace: the body's copy lives with every other string.
        locale: NS,
        Body: Body as unknown as (props: never) => unknown,
      }), 'dsh-context-redline: handoff action card body')
    } catch {
      // A duplicate action or a hostile registry must never take the panel down.
    }
  })

  ctx.inject(['settingsScope'], (raw) => {
    const c = raw as ClientCtx & { settingsScope?: SettingsScopeBinderFace }
    const binder = c.settingsScope
    if (binder === undefined) return
    c.effect(() => settings.attach(binder.bind({ namespace: NS })), 'dsh-context-redline: settings scope')
    const SettingsCard = makeSettingsCard(kit)
    c.slots.inject('settings.plugin.item', () => {
      return c.slots.register(
        { name: 'settings.plugin.item', key: NS, locale: NS, inject: cardFace },
        // Root-scope keyed slot: no sessionId on these props — the face
        // (hooks + set) arrives through the registration's inject.
        props => h(SettingsCard, props as unknown as Parameters<typeof SettingsCard>[0]),
      )
    })
  })
  ctx.inject(['configForms'], (raw) => {
    const c = raw as ClientCtx & { configForms?: ConfigFormsFace }
    const forms = c.configForms
    if (forms === undefined || typeof forms.get !== 'function' || typeof forms.whileServed !== 'function') return
    c.effect(() => settings.attach(forms.get(NS)), 'dsh-context-redline: config forms')
    const PluginConfigCard = makePluginConfigCard(kit)
    c.effect(() => forms.whileServed([NS], () => {
      // slots.inject's disposer is the registration's disposer (the typed
      // local face reads unknown; the harness contract returns a disposer).
      return c.slots.inject('plugins.bundle.config', () => {
        return c.slots.register(
          { name: 'plugins.bundle.config', key: NS, locale: NS, inject: cardFace },
          props => h(PluginConfigCard, props as unknown as Parameters<typeof PluginConfigCard>[0]),
        )
      }) as () => void
    }), 'dsh-context-redline: plugins-page card')
  })
}

module.exports = {
  name: 'dsh-context-redline',
  inject: ['slots', 'locale'],
  apply,
}

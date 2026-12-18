/**
 * dsh-context-redline — Client half (installed package bundle entry).
 *
 * Responsibilities (after the old Context panel retired):
 *   1. register the bilingual dictionaries (`dsh-context-redline` locale namespace);
 *   2. build the shared view kit (`makeViewKit`);
 *   3. mount `SupervisorDock` above the composer (`conversation.input.dock`, id `redline-supervisor`);
 *   4. register the supervised-handoff Action Card body through the optional `actionCards`
 *      service (defensive optional inject: a host without the card service keeps working);
 *   5. import the surviving stylesheets in cascade order.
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
import { makeSupervisorDock } from './components/supervisorDock'
import { openFileVia, openSessionVia, type ClientCtx } from './services'
import { makeHandoffActionCard } from './components/handoffActionCard'
import { SUPERVISED_HANDOFF_ACTION } from '../shared/redline-action-card'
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
// 弹窗壳样式：仅 worktreeMerge 的 portal 弹窗使用。
import './styles/sharedModal.css'
// 共享确认按钮类：必须在 stats.css 之后导入以保持原有层叠覆盖关系。
import './styles/sharedButtons.css'
// 工作树合并区样式：由 SupervisorDock 挂载的 WorktreeMergeArea 使用。
import './styles/worktreeMerge.css'
// 「上下文体检」卡（docs/19 §7）：自有 redline- 命名空间与自有 --redline-diag-* 令牌。
import './styles/diagnostics.css'
// 方案 A · 督导 Action Card 的独立样式表（自有 redline- 命名空间）。
import './styles/handoffActionCard.css'

const NS = 'dsh-context-redline'

function apply(ctx: ClientCtx): void {
  // Bilingual dictionaries, registered via ctx.effect so a stop or HMR reload
  // disposes them; all UI text follows the active locale through the bound
  // translate — missing keys resolve through the harness chain (en fallback,
  // then the key).
  ctx.effect(() => {
    return ctx.locale.register(NS, { zh: DICT_ZH, en: DICT_EN })
  }, 'dsh-context-redline: dictionaries')
  const t = ctx.locale.bind(NS)

  const kit = makeViewKit(t)

  // Supervisor run dock: renders above the composer input box (`conversation.input.dock`)
  // for supervised sessions — collapsed bar while running, auto-expanded on completion
  // (merge confirmation) or block. Ordinary conversations render null.
  const openPath = openFileVia(ctx)
  const SupervisorDock = makeSupervisorDock(kit, {
    ...(openPath === undefined ? {} : { openPath }),
    // WP2：换气成功后跳到新会话（旧状态卡独有能力的 Dock 承接）。
    openSession: (sessionId) => { openSessionVia(ctx, sessionId) },
  })
  ctx.slots.inject('conversation.input.dock', () => {
    return ctx.slots.register(
      { name: 'conversation.input.dock', id: 'redline-supervisor', order: 20, locale: NS },
      props => h(SupervisorDock, props),
    )
  })

  // 方案 A · 督导 Action Card 的 Body。防御式可选注入：宿主没有卡片服务时
  // 这段回调永不触发，插件照常工作（模块级 inject 里**没有** actionCards）。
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
      // A duplicate action or a hostile registry must never take the client entry down.
    }
  })
}

module.exports = {
  name: 'dsh-context-redline',
  inject: ['slots', 'locale'],
  apply,
}

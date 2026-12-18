// Client entry (src/client/index.ts): the surviving apply() wiring asserted
// through the faithful harness-context seams — dictionaries, the supervisor
// Dock slot, and the optional actionCards registration — plus negative guards
// that the retired panel slots / settings cards are no longer registered.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { DICT_EN, DICT_ZH } from '../../src/client/i18n'
import { SUPERVISED_HANDOFF_ACTION } from '../../src/shared/redline-action-card'
import { TestClientCtx, asClientCtx } from './helpers/harness'

// The entry ships via `module.exports` (bundle handoff shape); its runtime
// exports are the plugin triple, opaque to the static import type.
const { name, inject, apply } = (await import('../../src/client/index')) as unknown as {
  name: string
  inject: string[]
  apply: (ctx: unknown) => void
}

function applyTo(ctx: TestClientCtx): void {
  apply(asClientCtx(ctx))
}

describe('client entry: constants', () => {
  test('name and inject declare the plugin identity and hard dependencies', () => {
    assert.equal(name, 'dsh-context-redline')
    assert.deepEqual(inject, ['slots', 'locale'])
  })
})

describe('client entry: dictionaries', () => {
  test('apply registers the real zh/en dicts; dispose removes them', () => {
    const ctx = new TestClientCtx()
    applyTo(ctx)
    const dicts = ctx.locale.namespaces.get('dsh-context-redline')
    assert.ok(dicts)
    assert.equal(dicts.zh, DICT_ZH)
    assert.equal(dicts.en, DICT_EN)
    // The bound translate resolves through the active-locale → en chain.
    assert.equal(ctx.locale.bind('dsh-context-redline')('supervisor.title'), 'Supervisor run')
    ctx.dispose()
    assert.equal(ctx.locale.namespaces.has('dsh-context-redline'), false)
  })

  test('the zh active locale binds the zh dictionary arm', () => {
    const ctx = new TestClientCtx({ locale: 'zh' })
    applyTo(ctx)
    assert.equal(ctx.locale.bind('dsh-context-redline')('supervisor.title'), '督导运行')
    ctx.dispose()
  })
})

describe('client entry: conversation.input.dock slot', () => {
  test('registers the supervisor dock above the composer input (order 20)', () => {
    const ctx = new TestClientCtx()
    applyTo(ctx)
    const entries = ctx.slots.of('conversation.input.dock')
    assert.equal(entries.length, 1)
    const { registration, component } = entries[0]
    assert.equal(registration.name, 'conversation.input.dock')
    assert.equal(registration.id, 'redline-supervisor')
    assert.equal(registration.order, 20)
    assert.equal(registration.locale, 'dsh-context-redline')
    const el = component({ sessionId: 'sess-1' }) as { type?: unknown }
    assert.equal(typeof el.type, 'function')
    ctx.dispose()
  })

  test('the retired panel slots and settings cards are never registered', () => {
    const ctx = new TestClientCtx()
    applyTo(ctx)
    for (const slot of [
      'conversation.view',
      'sidebar.right.pane.tab',
      'sidebar.right.pane.tab.title',
      'conversation.chat.assistant-actions',
      'conversation.input.overlay',
      'settings.plugin.item',
      'plugins.bundle.config',
      'sidebar.footer.action',
      'shell.overlay',
    ]) {
      assert.equal(ctx.slots.of(slot).length, 0, slot + ' 不得再注册')
    }
    for (const entry of ctx.slots.entries) {
      assert.ok((entry.registration.id ?? '').startsWith('redline'), `只注册 redline* 身份：${entry.registration.id}`)
    }
    assert.equal(ctx.slots.entries.length, 1, '只注册 Dock 一个 slot')
    ctx.dispose()
  })

  test('the entry does not mount the diagnostics card (no temporary diagnostic UI entry)', () => {
    const source = readFileSync(join(process.cwd(), 'src/client/index.ts'), 'utf8')
    assert.equal(/makeDiagnosticsCard|components\/diagnostics|redlineDiagnostics/.test(source), false)
  })
})

describe('client entry: actionCards registration (optional service)', () => {
  test('absent actionCards service: nothing registered and nothing thrown', () => {
    const ctx = new TestClientCtx()
    applyTo(ctx)
    assert.equal(ctx.slots.entries.length, 1)
    ctx.dispose()
  })

  test('present actionCards service: the supervised handoff card body registers and disposes', () => {
    const registered: { action: string; locale: string; Body: unknown }[] = []
    let disposed = 0
    const ctx = new TestClientCtx({
      services: {
        actionCards: {
          register(descriptor: { action: string; locale: string; Body: unknown }): () => void {
            registered.push(descriptor)
            return () => { disposed += 1 }
          },
        },
      },
    })
    applyTo(ctx)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].action, SUPERVISED_HANDOFF_ACTION)
    assert.equal(registered[0].locale, 'dsh-context-redline')
    assert.equal(typeof registered[0].Body, 'function')
    ctx.dispose()
    assert.equal(disposed, 1)
  })
})

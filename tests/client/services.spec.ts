// Client harness boundary helpers (src/client/services.ts): the surviving
// openers over the harness service faces — openPathVia / openResourceVia /
// sessionFileAddressOf / openFileVia / openSessionVia. The old panel's
// projection sanitizers were removed together with that panel in WP3.

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  openFileVia,
  openPathVia,
  openResourceVia,
  openSessionVia,
  sessionFileAddressOf,
} from '../../src/client/services'
import type { ClientCtx } from '../../src/client/services'

describe('openPathVia', () => {
  const ctxWith = (services: Record<string, unknown>): ClientCtx => ({ get: (name: string) => services[name] }) as unknown as ClientCtx

  test('openPathVia returns a fire-and-forget caller that swallows failures', async () => {
    const open = openPathVia(ctxWith({ connection: { rpc: { call: () => Promise.reject(new Error('no desktop')) } } }))
    assert.ok(open !== undefined)
    open('/repo/a.ts') // must not throw
    // A synchronously throwing transport joins the same silence.
    const syncThrow = openPathVia(ctxWith({ connection: { rpc: { call: () => { throw new Error('sync') } } } }))
    syncThrow!('/repo/a.ts')
    assert.equal(openPathVia(ctxWith({})), undefined)
  })

  test('the opener forwards the requested path through the open remote', async () => {
    const calls: { channel: string; endpoint: string; payload: unknown }[] = []
    const open = openPathVia(ctxWith({
      connection: {
        rpc: {
          call: (channel: string, endpoint: string, payload: unknown) => {
            calls.push({ channel, endpoint, payload })
            return Promise.resolve({ ok: true, value: { opened: true } })
          },
        },
      },
    }))
    open!('/repo/a.ts')
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(calls, [{ channel: '/api', endpoint: 'desktopFiles/open', payload: { args: { request: { path: '/repo/a.ts' } } } }])
  })

  test('desktopFiles/open falls back to session/openWorkspacePath on non-ok or throw', async () => {
    for (const failure of ['non-ok', 'throw'] as const) {
      const calls: { endpoint: string; payload: unknown }[] = []
      const open = openPathVia(ctxWith({
        connection: {
          rpc: {
            call: (_channel: string, endpoint: string, payload: unknown) => {
              calls.push({ endpoint, payload })
              if (endpoint === 'desktopFiles/open') {
                return failure === 'throw' ? Promise.reject(new Error('missing')) : Promise.resolve({ ok: false })
              }
              return Promise.resolve({ ok: true, value: { opened: true } })
            },
          },
        },
      }))
      open!('/repo/a.ts')
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual(calls.map(call => call.endpoint), ['desktopFiles/open', 'session/openWorkspacePath'], failure)
      assert.deepEqual(calls[0]?.payload, { args: { request: { path: '/repo/a.ts' } } })
      assert.deepEqual(calls[1]?.payload, { args: { request: { path: '/repo/a.ts' } } })
    }
  })
})

describe('openResourceVia', () => {
  const ctxWith = (services: Record<string, unknown>): ClientCtx => ({ get: (name: string) => services[name] }) as unknown as ClientCtx

  test('forwards the address to the Sidebar face and reports the open', () => {
    const opened: string[] = []
    const open = openResourceVia(ctxWith({ sidebarRight: { openResource: (address: string) => { opened.push(address) } } }))
    assert.ok(open !== undefined)
    assert.equal(open('dsh-resource://file/session/s1/a.ts'), true)
    assert.deepEqual(opened, ['dsh-resource://file/session/s1/a.ts'])
  })

  test('an absent or hostile face yields no opener at all', () => {
    assert.equal(openResourceVia(ctxWith({})), undefined)
    assert.equal(openResourceVia(ctxWith({ sidebarRight: null })), undefined)
    assert.equal(openResourceVia(ctxWith({ sidebarRight: {} })), undefined)
    assert.equal(openResourceVia(ctxWith({ sidebarRight: { openResource: 7 } })), undefined)
    // A service lookup itself may throw.
    assert.equal(openResourceVia({ get: () => { throw new Error('boom') } } as unknown as ClientCtx), undefined)
  })

  test('a refusal reports false instead of throwing, so the caller can fall back', () => {
    const open = openResourceVia(ctxWith({ sidebarRight: { openResource: () => { throw new Error('no type claims it') } } }))
    assert.equal(open!('dsh-resource://file/session/s1/a.ts'), false)
  })

  test('the face is re-proved per call: a revoked service refuses after the opener was built', () => {
    const services: Record<string, unknown> = { sidebarRight: { openResource: () => {} } }
    const open = openResourceVia(ctxWith(services))
    assert.ok(open !== undefined)
    // The plugin unloaded (HMR): the written face is gone.
    services.sidebarRight = undefined
    assert.equal(open('dsh-resource://file/session/s1/a.ts'), false)
  })
})

describe('sessionFileAddressOf / openFileVia', () => {
  const ctxWith = (services: Record<string, unknown>): ClientCtx => ({ get: (name: string) => services[name] }) as unknown as ClientCtx
  const flush = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)) }

  test('sessionFileAddressOf encodes the session id and path segments like the workspace-path helper', () => {
    assert.equal(sessionFileAddressOf('s1', 'a.ts'), 'dsh-resource://file/session/s1/a.ts')
    assert.equal(sessionFileAddressOf('s:1', '/Users/me/My File.md'), 'dsh-resource://file/session/s:1//Users/me/My%20File.md')
    assert.equal(sessionFileAddressOf('s1', './src\\a b.ts'), 'dsh-resource://file/session/s1/src/a%20b.ts')
  })

  test('openFileVia prefers the right-sidebar preview when a session id is present', () => {
    const opened: string[] = []
    const rpcCalls: string[] = []
    const ctx = ctxWith({
      sidebarRight: { openResource: (address: string) => { opened.push(address) } },
      connection: { rpc: { call: (_channel: string, endpoint: string) => { rpcCalls.push(endpoint); return Promise.resolve({ ok: true }) } } },
    })
    const open = openFileVia(ctx)
    assert.ok(open !== undefined)
    open('/repo/review/round-1.md', 'sess-1')
    assert.deepEqual(opened, [sessionFileAddressOf('sess-1', '/repo/review/round-1.md')])
    assert.deepEqual(opened, ['dsh-resource://file/session/sess-1//repo/review/round-1.md'])
    assert.deepEqual(rpcCalls, [], 'successful preview never touches the desktop opener')
  })

  test('openFileVia falls back to desktopFiles/open when the sidebar refuses or returns false', async () => {
    for (const sidebar of [
      { openResource: () => { throw new Error('no type claims it') } },
      { openResource: () => false },
    ]) {
      const calls: string[] = []
      const ctx = ctxWith({
        sidebarRight: sidebar,
        connection: { rpc: { call: (_channel: string, endpoint: string) => { calls.push(endpoint); return Promise.resolve({ ok: true, value: { opened: true } }) } } },
      })
      const open = openFileVia(ctx)
      assert.ok(open !== undefined)
      open('/repo/review/round-1.md', 'sess-1')
      await flush()
      assert.deepEqual(calls, ['desktopFiles/open'])
    }
  })

  test('openFileVia says nothing when neither a sidebar nor a desktop opener is available', () => {
    assert.equal(openFileVia(ctxWith({})), undefined)
  })
})

describe('openSessionVia', () => {
  const ctxWith = (services: Record<string, unknown>): ClientCtx => ({ get: (name: string) => services[name] }) as unknown as ClientCtx

  test('jumps through the view owner — every supported line\'s own verb (issue #90)', () => {
    // Exactly the rc.2 composition: uiWorkspace serves the navigation verb,
    // the sessions service carries no selection at all.
    const opened: string[] = []
    openSessionVia(ctxWith({
      uiWorkspace: { openSession(id: string) { opened.push(id) } },
      sessions: { list: { getSnapshot: () => ({}) } },
    }), 's2')
    assert.deepEqual(opened, ['s2'])
  })

  test('the retired sessions-service verb still serves as the degradation path', () => {
    const opened: string[] = []
    openSessionVia(ctxWith({ sessions: { open: (id: string) => { opened.push(id) } } }), 's1')
    assert.deepEqual(opened, ['s1'])
  })

  test('when both faces serve a verb, the view owner wins', () => {
    const via: string[] = []
    openSessionVia(ctxWith({
      uiWorkspace: { openSession: (id: string) => { via.push(`workspace:${id}`) } },
      sessions: { open: (id: string) => { via.push(`sessions:${id}`) } },
    }), 's3')
    assert.deepEqual(via, ['workspace:s3'])
  })

  test('the verb is invoked bound to its service instance', () => {
    let seen: unknown
    const face = {
      target: 's4',
      openSession(this: { target: string }, id: string) { seen = `${this.target}:${id}` },
    }
    openSessionVia(ctxWith({ uiWorkspace: face }), 's4')
    assert.equal(seen, 's4:s4')
  })

  test('a generation serving neither verb, or a verb-less face, swallows silently', () => {
    openSessionVia(ctxWith({}), 's5')
    openSessionVia(ctxWith({ uiWorkspace: {}, sessions: null }), 's5')
    openSessionVia(ctxWith({ uiWorkspace: { openSession: 7 } }), 's5')
    openSessionVia(ctxWith({ sessions: {} }), 's5')
    openSessionVia(ctxWith({ sessions: { open: 7 } }), 's5')
  })

  test('a hostile face never throws into the click handler', () => {
    openSessionVia(ctxWith({ uiWorkspace: { openSession: () => { throw new Error('boom') } } }), 's6')
    openSessionVia(ctxWith({ sessions: { open: () => { throw new Error('boom') } } }), 's6')
    // A traced proxy can throw on the property READ itself (issue #42).
    openSessionVia(ctxWith({ uiWorkspace: { get openSession() { throw new Error('boom') } } }), 's6')
    openSessionVia({ get: () => { throw new Error('boom') } } as unknown as ClientCtx, 's6')
  })
})

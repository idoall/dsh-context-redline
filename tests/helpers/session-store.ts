/**
 * Test-only SessionStore adapter for the dsh 0.2.3-alpha.4 Session data split.
 *
 * alpha.4 removed `SessionStore.create` and the default plugin export from
 * `@deepseek-ai/dsh-session`; a test that needs one live, announced Session
 * must now build writable data and hand it to `prepare` + `enter` + `announce`
 * (upstream upgrade guide `session-construction-data`). `createSession(ctx, …)`
 * keeps the specs' synchronous setup shape while exercising the real store,
 * real announcements, and the real event feed.
 *
 * It is deliberately array-backed and synchronous: tests create sessions in
 * synchronous setup code, and no persistence is part of the plugin contract.
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'

/** Options accepted by the legacy-shaped `create` call sites. */
export interface TestCreateSessionOptions {
  readonly meta?: SessionHeaderMeta
}

let nextTestSession = 0

/**
 * `SessionStore` with the removed `create(id?, { meta })` convenience restored
 * on top of the public alpha.4 construction path.
 */
export class TestSessionStore extends SessionStore {
  /**
   * Create, enter, and announce one empty Session.
   * @param id - explicit identity; a deterministic test id when omitted.
   * @param options - header metadata exactly as the old `create` accepted.
   * @returns the live Session.
   */
  create(id?: SessionId, options?: TestCreateSessionOptions): Session {
    const sessionId = id ?? SessionId(`test-session-${++nextTestSession}`)
    const header = buildSessionHeader(sessionId, options?.meta)
    const log = checkSessionLog(sessionId, header, undefined, undefined, 'detached')
    const data = new ArraySessionData(log)
    const session = this.prepare(data, { mode: 'create' })
    this.enter(session)
    this.announce(session)
    return session
  }
}

/**
 * Create, enter, and announce one empty Session through the mounted test store.
 * The explicit cast is the test-only widening: production code never sees the
 * removed `create` on the `SessionStore` interface.
 * @param ctx - context whose `sessions` service is a {@link TestSessionStore}.
 * @param id - explicit identity; a deterministic test id when omitted.
 * @param options - header metadata exactly as the old `create` accepted.
 * @returns the live Session.
 */
export function createSession(ctx: Context, id?: SessionId, options?: TestCreateSessionOptions): Session {
  return (ctx.sessions as unknown as TestSessionStore).create(id, options)
}

export default TestSessionStore

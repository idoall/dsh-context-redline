// W10 · 共享协议与客户端通道扩展（DSH 工作树 + 完工人工合并确认）
//
// 这张卡只有客户端半边（`src/shared/redline-supervisor.ts` 的类型 +
// `src/client/redlineChannel.ts` 的解析/通道），所以整份 spec 走 `client-logic`
// lane：node 环境、stubbed `fetch`，**绝不 import `src/host/**`**（宿主那一半由
// W06/W09 的 `channel` lane 断言）。
//
// 这一层存在的理由（`docs/23` §4.5/§4.6、`docs/24` §4 矩阵第 8/9/10/11/12 行）：
// 完工合并是唯一一个"回答了就被当成许可"的地方。预览里的 `canMerge`/`reasonCode`/
// `mergeToken` 一旦被读错一个字符，界面就会在冲突或脏树上给出一个可点的确认按钮；
// 迟到的回答一旦跨会话写进 store，用户看到的会是上一个会话的合并令牌。所以这里
// 的每一条断言都是"宁可整份丢掉，也不猜"：
//
// 1. `guard.supervisor` 的新键（`worktreeMode`/`worktreePath`/`worktreeMissing`/
//    `merged`/`mergeTargets`）逐字段重新证明，老宿主缺键时**一个都不出现**；
// 2. `guard.merge.preview` / `guard.merge.apply` 的回答严格解析（9 个
//    `reasonCode` 字面量、布尔、有限非负整数、非空字符串），读不懂就回
//    `redline/internal` 并**带上坏掉的字段名**；
// 3. 迟到响应防线：快照的 `sessionId` 不等于当前会话 ⟹ `null`。

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_CHANNEL_ROUTE } from '../../src/shared/redline-route'
import {
  applyMerge,
  appliedMergeOf,
  mergeAppliedFor,
  mergePreviewFor,
  mergePreviewOf,
  previewMerge,
  supervisorSummaryOf,
  type MergeApplyValue,
  type MergePreviewValue,
} from '../../src/client/redlineChannel'

interface Call { url: string, init: RequestInit | undefined }

const calls: Call[] = []

/** Install a fetch stub answering `responder`, and record every call. */
function stubFetch(responder: (call: Call) => Response | Promise<Response> | never): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init }
    calls.push(call)
    return await responder(call)
  }) as typeof fetch
}

const envelope = (value: unknown): Response => Response.json({ ok: true, value })

const failure = (code: string, message: string): Response =>
  Response.json({ ok: false, error: { code, message } })

/** The JSON body a stubbed call carried. */
function bodyOf(call: Call): Record<string, unknown> {
  assert.equal(typeof call.init?.body, 'string')
  return JSON.parse(call.init!.body as string) as Record<string, unknown>
}

afterEach(() => {
  calls.length = 0
  Reflect.deleteProperty(globalThis, 'fetch')
})

// ── 手写 wire 字面量（照 `docs/23` §4.5 的宿主回答，一个字段都不猜）────────────

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)

/** A fully legal `guard.merge.preview` answer; `over` replaces single fields. */
function previewWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    canMerge: true,
    reasonCode: 'ready',
    runId: 'guard-run-1',
    sourceBranch: 'guard/guard-run-1',
    sourceHeadSha: SHA_A,
    targetBranch: 'dev',
    targetHeadSha: SHA_B,
    aheadCount: 3,
    conflictFiles: [],
    dirtyFiles: [],
    mergeToken: 'token-1',
    commandPreview: 'git merge --no-ff guard/guard-run-1',
    ...over,
  }
}

/** A fully legal `guard.merge.apply` answer. */
function appliedWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mergeSha: SHA_C,
    sourceBranch: 'guard/guard-run-1',
    targetBranch: 'dev',
    preview: previewWire(),
    ...over,
  }
}

/** The four fields every `guard.supervisor` answer needs to render a card at all. */
function summaryWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'guard-run-1',
    phase: 'completed',
    status: 'completed',
    goal: '目标',
    parallel: 1,
    enforcement: 'warn-only',
    done: 2,
    total: 2,
    tasks: [],
    pendingRequests: 0,
    updatedAt: 1_700_000_000_000,
    ...over,
  }
}

// ── 1 · 红灯 A：新键逐字段白名单 ────────────────────────────────────────────

describe('W10 · guard.supervisor 新键严格解析', () => {
  test('RED A · 非法 worktreeMode 与空 branch 的 mergeTarget 都被剔除', () => {
    const summary = supervisorSummaryOf(summaryWire({
      worktreeBranch: 'guard/guard-run-1',
      // 宿主的词表只有两个字面量；`nonsense` 不是"另一个模式"，是读不懂。
      worktreeMode: 'nonsense',
      // 空 branch 是一个**非法项**（丢弃该项），`dev` 必须照旧保留。
      mergeTargets: [{ branch: '', checkedOutAt: '/repo/wt-guard' }, { branch: 'dev' }],
    }))
    assert.notEqual(summary, null)
    // 天真 passthrough 会把 `'nonsense'` 与空 branch 原样带进来，界面就会画出一个
    // 不存在的模式与一个点了必然失败的合并按钮。
    assert.equal('worktreeMode' in (summary as object), false, 'illegal worktreeMode must be absent, not coerced')
    assert.deepEqual((summary as { mergeTargets?: unknown }).mergeTargets, [{ branch: 'dev' }])
    // 既有字段逐字节不变（老键不进白名单，仍然原样透传）。
    assert.equal((summary as { worktreeBranch?: string }).worktreeBranch, 'guard/guard-run-1')
  })

  test('合法新键逐字段保留（dsh 模式 / 路径 / 缺失标记 / 已合并记录 / 检出目标）', () => {
    const summary = supervisorSummaryOf(summaryWire({
      worktreeMode: 'dsh',
      worktreePath: '/repo/.agents/worktrees/guard-run-1',
      worktreeMissing: false,
      merged: {
        from: 'guard/guard-run-1',
        fromSha: SHA_A,
        to: 'dev',
        toSha: SHA_B,
        mergeSha: SHA_C,
        at: 1_700_000_000_001,
        targetWorktreePath: '/repo',
      },
      mergeTargets: [{ branch: 'dev', checkedOutAt: '/repo' }, { branch: 'main' }],
    }))
    assert.notEqual(summary, null)
    const value = summary as {
      worktreeMode?: string
      worktreePath?: string
      worktreeMissing?: boolean
      merged?: Record<string, unknown>
      mergeTargets?: unknown
    }
    assert.equal(value.worktreeMode, 'dsh')
    assert.equal(value.worktreePath, '/repo/.agents/worktrees/guard-run-1')
    assert.equal(value.worktreeMissing, false)
    assert.deepEqual(value.merged, {
      from: 'guard/guard-run-1',
      fromSha: SHA_A,
      to: 'dev',
      toSha: SHA_B,
      mergeSha: SHA_C,
      at: 1_700_000_000_001,
      targetWorktreePath: '/repo',
    })
    assert.deepEqual(value.mergeTargets, [{ branch: 'dev', checkedOutAt: '/repo' }, { branch: 'main' }])
  })

  test('坏 merged 整键缺省（六个字符串 + at 有限数，缺一不可）', () => {
    const missingMergeSha = supervisorSummaryOf(summaryWire({
      merged: { from: 'guard/x', fromSha: SHA_A, to: 'dev', toSha: SHA_B, at: 1 },
    }))
    assert.equal('merged' in (missingMergeSha as object), false)
    const badAt = supervisorSummaryOf(summaryWire({
      merged: { from: 'guard/x', fromSha: SHA_A, to: 'dev', toSha: SHA_B, mergeSha: SHA_C, at: Number.NaN },
    }))
    assert.equal('merged' in (badAt as object), false)
  })

  test('老宿主回答（一个新键都没有）不会凭空长出任何一个', () => {
    const summary = supervisorSummaryOf(summaryWire())
    assert.notEqual(summary, null)
    for (const key of ['worktreeMode', 'worktreePath', 'worktreeMissing', 'merged', 'mergeTargets']) {
      assert.equal(key in (summary as object), false, `${key} must stay absent on an old host answer`)
    }
    // 老实现的键集逐字节相同：白名单只负责"排除再重新证明"，不新增键。
    assert.deepEqual(Object.keys(summary as object).sort(), [
      'done', 'enforcement', 'goal', 'parallel', 'pendingRequests', 'phase', 'runId', 'status', 'tasks', 'total', 'updatedAt',
    ])
  })

  // ── B2 · `originBranch`（完工合并卡"合并回原分支"的唯一来源）─────────────────
  test('B2 originBranch 只接受非空字符串；缺失/非法都不让状态卡消失', () => {
    const accepted = supervisorSummaryOf(summaryWire({ originBranch: 'release/1.x' }))
    assert.equal((accepted as { originBranch?: unknown }).originBranch, 'release/1.x')

    // 非法形状：卡本身仍然可读（老宿主/坏字段不许把整张卡变没），只是这个键缺省。
    for (const raw of ['', 42, null, {}, [], true]) {
      const parsed = supervisorSummaryOf(summaryWire({ originBranch: raw }))
      assert.notEqual(parsed, null, 'a bad originBranch never makes the card unreadable')
      assert.equal(
        'originBranch' in (parsed as object),
        false,
        `only a non-empty string is a fact; ${JSON.stringify(raw)} must be dropped`,
      )
    }
    // 老宿主：键不存在 ⟹ 也不存在（合并卡保持旧文案，见 D2）。
    assert.equal('originBranch' in (supervisorSummaryOf(summaryWire()) as object), false)
  })
})

// ── 2 · 红灯 B / C：preview 严格解析 ────────────────────────────────────────

describe('W10 · guard.merge.preview 严格解析', () => {
  test('RED B · 未知 reasonCode 让整份回答不可读', () => {
    assert.equal(mergePreviewOf(previewWire({ reasonCode: 'whatever' })), null)
    // 九个合法字面量都必须能读（白名单不能写成"只认 ready"）。
    for (const reasonCode of [
      'ready', 'already-merged', 'conflict', 'source-dirty',
      'target-dirty', 'invalid-target', 'not-completed', 'no-worktree', 'token-mismatch',
    ]) {
      assert.notEqual(mergePreviewOf(previewWire({ reasonCode, canMerge: reasonCode === 'ready' })), null, reasonCode)
    }
  })

  test('RED C · 负数 aheadCount 不可读，0 可读；坏条目逐项丢弃', () => {
    // `canMerge:false` 仍然是 `ok:true` 的诊断回答 —— 不可读的是 `aheadCount`。
    assert.equal(mergePreviewOf(previewWire({
      canMerge: false, reasonCode: 'conflict', conflictFiles: ['f.txt', ''], aheadCount: -1,
    })), null)
    const zero = mergePreviewOf(previewWire({
      canMerge: false, reasonCode: 'conflict', conflictFiles: ['f.txt', '', 'g.txt'], aheadCount: 0,
    }))
    assert.notEqual(zero, null)
    assert.equal((zero as MergePreviewValue).aheadCount, 0)
    // 坏文件条目被丢弃，其余原样保留（不是整键丢）。
    assert.deepEqual((zero as MergePreviewValue).conflictFiles, ['f.txt', 'g.txt'])
  })

  test('必填字符串与选项字段：非空才保留，缺一个必填就 null', () => {
    for (const field of ['runId', 'sourceBranch', 'sourceHeadSha', 'targetBranch', 'targetHeadSha', 'mergeToken', 'commandPreview']) {
      assert.equal(mergePreviewOf(previewWire({ [field]: '' })), null, `${field} must be a non-empty string`)
      assert.equal(mergePreviewOf(previewWire({ [field]: 42 })), null, `${field} must not accept a number`)
    }
    assert.equal(mergePreviewOf(previewWire({ canMerge: 'yes' })), null)
    assert.equal(mergePreviewOf(previewWire({ conflictFiles: 'f.txt' })), null)
    assert.equal(mergePreviewOf(null), null)
    const withOptional = mergePreviewOf(previewWire({
      reason: 'target branch is dirty', targetWorktreePath: '/repo', mergeToken: 'token-2',
    }))
    assert.deepEqual(withOptional, {
      ...previewWire({ reason: 'target branch is dirty', targetWorktreePath: '/repo', mergeToken: 'token-2' }),
    })
    // 空的 optional 是"宿主没给"，不是"给了空串"：键根本不出现。
    const emptyOptional = mergePreviewOf(previewWire({ reason: '', targetWorktreePath: '' })) as MergePreviewValue
    assert.equal('reason' in emptyOptional, false)
    assert.equal('targetWorktreePath' in emptyOptional, false)
  })

  test('宿主的"拒绝诊断"形状可读：未完成时派生字段为空，绿灯时一个都不许空', () => {
    // `previewRunMerge` 在 `not-completed` / `no-worktree` / `invalid-target` /
    // `source-dirty` 这些早停门就返回：源分支还没读到、两个 SHA 与令牌都还不存在、
    // `commandPreview` 只为 ready 生成。这类回答是**诊断**（`canMerge:false`），
    // 必须能画出"任务还没全部完成 / 这个 run 没有工作树"，而不是一句"读不懂"。
    const refused = mergePreviewOf({
      canMerge: false,
      reasonCode: 'not-completed',
      reason: 'the run is active, not completed',
      runId: 'guard-run-1',
      sourceBranch: '',
      sourceHeadSha: '',
      targetBranch: 'dev',
      targetHeadSha: '',
      aheadCount: 0,
      conflictFiles: [],
      dirtyFiles: [],
      mergeToken: '',
      commandPreview: '',
    }) as MergePreviewValue | null
    assert.notEqual(refused, null)
    assert.equal(refused?.reasonCode, 'not-completed')
    assert.equal(refused?.reason, 'the run is active, not completed')
    // 反过来：绿灯必须完整。缺令牌的"可以合并"就是把一个点了必然失败（或更糟：
    // 空令牌被当成合法令牌）的按钮递给用户。
    assert.equal(mergePreviewOf(previewWire({ mergeToken: '' })), null)
    assert.equal(mergePreviewOf(previewWire({ commandPreview: '' })), null)
    assert.equal(mergePreviewOf(previewWire({ sourceHeadSha: '' })), null)
    assert.equal(mergePreviewOf(previewWire({ targetHeadSha: '' })), null)
    assert.equal(mergePreviewOf(previewWire({ sourceBranch: '' })), null)
    // 身份字段任何情况下都必须非空：空 runId/目标分支连"问的是哪一次合并"都不是。
    assert.equal(mergePreviewOf({
      canMerge: false, reasonCode: 'not-completed', runId: '', sourceBranch: '', sourceHeadSha: '',
      targetBranch: 'dev', targetHeadSha: '', aheadCount: 0, conflictFiles: [], dirtyFiles: [],
      mergeToken: '', commandPreview: '',
    }), null)
    assert.equal(mergePreviewOf({
      canMerge: false, reasonCode: 'not-completed', runId: 'guard-run-1', sourceBranch: '', sourceHeadSha: '',
      targetBranch: '', targetHeadSha: '', aheadCount: 0, conflictFiles: [], dirtyFiles: [],
      mergeToken: '', commandPreview: '',
    }), null)
    // 派生字段的类型仍不许错：空串是"还没算出来"，42 是"宿主给错了东西"。
    assert.equal(mergePreviewOf(previewWire({ canMerge: false, reasonCode: 'conflict', mergeToken: 42 })), null)
  })

  test('通道读不懂时回 redline/internal，并把坏掉的字段名说出来', async () => {
    stubFetch(() => envelope(previewWire({ reasonCode: 'whatever' })))
    const answer = await previewMerge('session-a', { runId: 'guard-run-1', targetBranch: 'dev' })
    assert.equal(answer.ok, false)
    if (answer.ok) return
    assert.equal(answer.code, REDLINE_ERROR.internal)
    // 折叠成"合并预览失败"就等于让用户无从下手：字段名必须留在 message 里。
    assert.match(answer.message, /reasonCode/)
    assert.match(answer.message, /guard\.merge\.preview/)
  })
})

describe('W10 · 切会话迟到响应防线', () => {
  test('别的会话的快照永远读不出预览/已合并值', () => {
    const preview = mergePreviewOf(previewWire()) as MergePreviewValue
    assert.notEqual(preview, null)
    const previewSnapshot = { sessionId: 'session-b', preview }
    assert.equal(mergePreviewFor('session-a', previewSnapshot), null, 'a late answer must not land in another session')
    assert.equal(mergePreviewFor(null, previewSnapshot), null)
    assert.equal(mergePreviewFor('', previewSnapshot), null)
    assert.equal(mergePreviewFor('session-a', null), null)
    assert.deepEqual(mergePreviewFor('session-b', previewSnapshot), preview)

    const applied = appliedMergeOf(appliedWire()) as MergeApplyValue
    assert.notEqual(applied, null)
    const appliedSnapshot = { sessionId: 'session-b', applied }
    assert.equal(mergeAppliedFor('session-a', appliedSnapshot), null)
    assert.equal(mergeAppliedFor(undefined, appliedSnapshot), null)
    assert.deepEqual(mergeAppliedFor('session-b', appliedSnapshot), applied)
  })

  test('applied 的 preview 坏掉 ⟹ 整份不可读（不能只信外层 mergeSha）', () => {
    assert.equal(appliedMergeOf(appliedWire({ preview: previewWire({ reasonCode: 'bogus' }) })), null)
    assert.equal(appliedMergeOf(appliedWire({ preview: undefined })), null)
    assert.equal(appliedMergeOf(appliedWire({ mergeSha: '' })), null)
    assert.equal(appliedMergeOf(appliedWire({ targetBranch: 7 })), null)
    const good = appliedMergeOf(appliedWire({ targetWorktreePath: '/repo' }))
    assert.deepEqual(good, {
      mergeSha: SHA_C,
      sourceBranch: 'guard/guard-run-1',
      targetBranch: 'dev',
      targetWorktreePath: '/repo',
      preview: previewWire(),
    })
  })
})

// ── 5 · 负例：请求体与错误透传 ─────────────────────────────────────────────

describe('W10 · 两个合并 op 的请求体与错误透传', () => {
  test('op 名正确、preview 不带 confirm、apply 必带 confirm:\'merge\'', async () => {
    stubFetch((call) => {
      const body = bodyOf(call)
      return body.op === 'guard.merge.preview' ? envelope(previewWire()) : envelope(appliedWire())
    })

    const previewAnswer = await previewMerge('session-a', { runId: 'guard-run-1', targetBranch: 'dev' })
    assert.equal(previewAnswer.ok, true)
    if (!previewAnswer.ok) return
    assert.deepEqual(previewAnswer.value, { sessionId: 'session-a', preview: previewWire() })

    const applyAnswer = await applyMerge('session-a', {
      runId: 'guard-run-1', targetBranch: 'dev', mergeToken: 'token-1',
    })
    assert.equal(applyAnswer.ok, true)
    if (!applyAnswer.ok) return
    assert.deepEqual(applyAnswer.value, { sessionId: 'session-a', applied: appliedWire() })

    assert.equal(calls.length, 2)
    for (const call of calls) assert.equal(call.url, REDLINE_CHANNEL_ROUTE)

    const previewBody = bodyOf(calls[0]!)
    assert.deepEqual(previewBody, {
      op: 'guard.merge.preview', sessionId: 'session-a', runId: 'guard-run-1', targetBranch: 'dev',
    })
    // 预览是只读的：请求体里出现 `confirm` 就等于把确认权提前交出去了。
    assert.equal('confirm' in previewBody, false)

    const applyBody = bodyOf(calls[1]!)
    assert.deepEqual(applyBody, {
      op: 'guard.merge.apply',
      sessionId: 'session-a',
      runId: 'guard-run-1',
      targetBranch: 'dev',
      mergeToken: 'token-1',
      // 宿主只认这个字面量；它由通道自己写死，绝不由界面误传。
      confirm: 'merge',
    })
  })

  test('宿主的 redline/conflict 原文到达调用方，不被折叠成通用文案', async () => {
    const hostMessage = 'target refs/heads/dev moved 1111111 -> 2222222; re-run the preview'
    stubFetch(() => failure('redline/conflict', hostMessage))
    const answer = await applyMerge('session-a', {
      runId: 'guard-run-1', targetBranch: 'dev', mergeToken: 'token-1',
    })
    assert.equal(answer.ok, false)
    if (answer.ok) return
    assert.equal(answer.code, 'redline/conflict')
    // 冲突/令牌失配的具体细节是**用户唯一的行动依据**：原样保留。
    assert.equal(answer.message, hostMessage)

    // 预览的 RPC 失败同样透传（它也是诊断回答，不是"没有预览"）。
    calls.length = 0
    stubFetch(() => failure('redline/invalid-target', 'target branch is not a local merge target'))
    const previewAnswer = await previewMerge('session-a', { runId: 'guard-run-1', targetBranch: 'nope' })
    assert.equal(previewAnswer.ok, false)
    if (previewAnswer.ok) return
    assert.equal(previewAnswer.message, 'target branch is not a local merge target')
  })
})

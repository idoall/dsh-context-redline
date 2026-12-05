// U17 · M5 状态摘要与通道协议（guardTier / blockCategory / Side-Eval 旁路轨迹）
//
// 这张卡的断言跨两半：
//  1. 宿主 `status.ts` 的 summary：新字段、阻塞分类映射、最近 5 条旁路轨迹；
//  2. 客户端 `redlineChannel.ts` 的解析与「迟到回答不污染当前会话」防线。
//
// 宿主那一半直接在真实台账目录上跑（和 tests/channel/goal-supervisor-status.spec.ts
// 同一套写法：写 docs/guard/<id>/{tasks.json,run.json,state.jsonl}，再读回 summary），
// 只接触 `node:fs` 与台账文件，不启动任何宿主运行时；客户端那一半用 stubbed `fetch`
// 走真实的传输代码。两条都必须在 node 里跑，所以这份 spec 放在 client-logic lane。
//
// 红灯（写这份文件的当天实跑）：status summary 里没有 guardTier/blockCategory/
// trajectory；调用超时/额度/漂移/scope/缺证据五类文案拿不到分类；客户端把非法
// guardTier 与未知分类原样透传（等于替宿主编造档位与分类）。

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { breatheSupervisor, readSupervisor, readSupervisorSnapshot, supervisorOf } from '../../src/client/redlineChannel'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import {
  BLOCK_CATEGORIES,
  classifyBlockText,
  findSupervisorRun,
  sideEvalTrajectoryOf,
  suggestedActionOf,
} from '../../src/host/goal-supervisor/status'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'

// ── 台账 fixture ────────────────────────────────────────────────────────────

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  // The stub belongs to one test; a leaked fetch would make the next one lie.
  Reflect.deleteProperty(globalThis, 'fetch')
})

async function freshRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'u17-status-'))
  roots.push(dir)
  return dir
}

function task(id: string, status: GuardTask['status'], reason?: string): GuardTask {
  return {
    id, title: id, status, scope: [], dependsOn: [], acceptance: [], probes: [], requiredProbes: [],
    probeResults: {}, evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {},
    ...(reason === undefined
      ? {}
      : { blocked: { reason, next: '按提示处理', remainingCandidates: [], at: 1 } }),
  }
}

function state(runId: string, tasks: readonly GuardTask[], extra: Partial<GuardState> = {}): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION, runId, goal: '目标', acceptance: '验收', discipline: '纪律', goalHash: 'h',
    tasks, activeTaskIds: [], parallel: 1, enforcement: 'warn-only',
    worktree: { enabled: false }, milestoneEvery: 3, status: 'active', createdAt: 1, updatedAt: 1,
    ...extra,
  }
}

interface RunOptions {
  readonly guardTier?: string
  readonly events?: readonly unknown[]
  readonly rawEventLines?: readonly string[]
}

/** One run in the historical `docs/guard` layout the scan still reads. */
async function writeRun(
  cwd: string,
  runId: string,
  sessionId: string,
  ledger: GuardState,
  options: RunOptions = {},
): Promise<void> {
  const dir = join(cwd, 'docs', 'guard', runId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'tasks.json'), JSON.stringify(ledger), 'utf8')
  await writeFile(join(dir, 'run.json'), JSON.stringify({
    version: GUARD_SCHEMA_VERSION, runId, sessionId, epoch: 1, goalHash: 'h', phase: 'running',
    setup: { goal: true, anchors: true, guard: true, firstMessage: true },
    mirror: { mode: 'auto' }, createdAt: 1, updatedAt: 1,
    ...(options.guardTier === undefined ? {} : { guardTier: options.guardTier }),
  }), 'utf8')
  const lines = options.rawEventLines
    ?? (options.events ?? []).map(event => JSON.stringify(event))
  await writeFile(join(dir, 'state.jsonl'), lines.length === 0 ? '' : lines.join('\n') + '\n', 'utf8')
}

/** The summary as a plain bag: the fields this card adds do not exist on the
 * old type yet, and a test must be able to read them before the implementation. */
interface StatusView {
  readonly guardTier?: unknown
  readonly blockCategory?: unknown
  readonly suggestedAction?: unknown
  readonly suggestedActionId?: unknown
  readonly trajectory?: unknown
  readonly turnOpen?: unknown
}

function viewOf(value: unknown): StatusView {
  return (value === null || typeof value !== 'object' ? {} : value) as StatusView
}

async function summaryFor(options: {
  readonly guardTier?: string
  readonly tasks?: readonly GuardTask[]
  readonly events?: readonly unknown[]
  readonly rawEventLines?: readonly string[]
  readonly extra?: Partial<GuardState>
} = {}): Promise<StatusView> {
  const cwd = await freshRoot()
  const runId = 'run-u17'
  await writeRun(cwd, runId, 'session-u17', state(runId, options.tasks ?? [task('T1', 'DONE')], options.extra), {
    ...(options.guardTier === undefined ? {} : { guardTier: options.guardTier }),
    ...(options.events === undefined ? {} : { events: options.events }),
    ...(options.rawEventLines === undefined ? {} : { rawEventLines: options.rawEventLines }),
  })
  const summary = await findSupervisorRun(cwd, 'session-u17', join(cwd, 'home'))
  assert.ok(summary !== null, 'the run must be found')
  return viewOf(summary)
}

// ── 客户端 fixture ─────────────────────────────────────────────────────────

function stubFetch(responder: (body: Record<string, unknown>) => Response | Promise<Response>): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
    return await responder(body)
  }) as typeof fetch
}

const envelope = (value: unknown): Response => Response.json({ ok: true, value })

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'r1', phase: 'running', status: 'blocked', goal: '目标', parallel: 1, enforcement: 'enforce',
    done: 1, total: 2, tasks: [], pendingRequests: 0, updatedAt: 5,
    ...overrides,
  }
}

async function readViaChannel(value: unknown): Promise<StatusView | null> {
  stubFetch(() => envelope(value))
  const answer = await readSupervisor('session-u17')
  assert.equal(answer.ok, true, 'the transport must not turn a shape problem into a throw')
  if (!answer.ok) return null
  return answer.value === null ? null : viewOf(answer.value)
}

// ── 宿主：护栏档位 ─────────────────────────────────────────────────────────

describe('U17 · guardTier 落库并透出（旧台账不猜档位）', () => {
  test('run.json 记的 guardTier 原样出现在 summary 里', async () => {
    for (const tier of ['none', 'side-eval', 'supervised']) {
      const summary = await summaryFor({ guardTier: tier })
      assert.equal(summary.guardTier, tier, tier)
    }
  })

  test('旧台账没有 guardTier：不猜 L0/L2，字段保持缺省', async () => {
    const summary = await summaryFor()
    assert.equal(summary.guardTier, undefined, '未分级就是未分级，不能默认成 L2')
  })

  test('换气通道：发 guard.breathe、回执绑定新会话、缺 sessionId 不假装成功', async () => {
    const calls: Record<string, unknown>[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      calls.push(body)
      if (body.runId === 'run-empty') return envelope({ runId: 'run-empty' })
      return envelope({ sessionId: 'session-new', runId: body.runId, reused: true })
    }) as typeof fetch

    const answer = await breatheSupervisor('session-old', 'run-1')
    assert.equal(answer.ok, true)
    assert.deepEqual(calls[0], { op: 'guard.breathe', sessionId: 'session-old', runId: 'run-1' })
    if (answer.ok) {
      assert.equal(answer.value.sessionId, 'session-new')
      assert.equal(answer.value.runId, 'run-1')
      assert.equal(answer.value.reused, true)
    }
    // A reply without a session id is a failed handoff, never a silent no-op.
    const empty = await breatheSupervisor('session-old', 'run-empty')
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.match(empty.message, /no session id/)
  })
})

// ── 宿主：阻塞分类 ─────────────────────────────────────────────────────────

describe('U17 · blockCategory 由阻塞原因稳定映射（六类 + 建议动作）', () => {
  test('调用超时（60s×2）→ infra-timeout，且带一个可执行的建议动作', async () => {
    const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', '调用超时（60s×2）')] })
    assert.equal(summary.blockCategory, 'infra-timeout')
    assert.equal(typeof summary.suggestedAction, 'string')
    assert.ok((summary.suggestedAction as string).length > 0, '分类必须给出下一步，而不是只贴标签')
    assert.equal(typeof summary.suggestedActionId, 'string')
  })

  test('额度/QUOTA → infra-quota', async () => {
    for (const reason of ['额度/余额不足（QUOTA）', '被限流（RATE_LIMIT）']) {
      const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', reason)] })
      assert.equal(summary.blockCategory, 'infra-quota', reason)
    }
  })

  test('证据不足 / insufficient → evidence-gap', async () => {
    for (const reason of ['证据不足：缺少探针输出', '评估结论 insufficient']) {
      const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', reason)] })
      assert.equal(summary.blockCategory, 'evidence-gap', reason)
    }
  })

  test('目标漂移 drifted / goal_alignment → drift-detected', async () => {
    for (const reason of ['目标漂移（drifted）', 'goal_alignment 缺失']) {
      const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', reason)] })
      assert.equal(summary.blockCategory, 'drift-detected', reason)
    }
  })

  test('scope 外改动 → scope-violation', async () => {
    for (const reason of ['scope 外改动', '改动超出任务写域']) {
      const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', reason)] })
      assert.equal(summary.blockCategory, 'scope-violation', reason)
    }
  })

  test('未知阻塞文案 → human-gate（兜底，不崩）', async () => {
    const summary = await summaryFor({ tasks: [task('T1', 'BLOCKED', '卡住了，等你决定')] })
    assert.equal(summary.blockCategory, 'human-gate')
    assert.equal(typeof summary.suggestedAction, 'string')
  })

  test('没有阻塞：不输出分类，也不编造建议动作', async () => {
    const summary = await summaryFor({ tasks: [task('T1', 'DONE'), task('T2', 'TODO')] })
    assert.equal(summary.blockCategory, undefined)
    assert.equal(summary.suggestedAction, undefined)
  })
})

// ── 宿主：旁路轨迹 ─────────────────────────────────────────────────────────

describe('U17 · 最近 5 条 Side-Eval 护航轨迹', () => {
  test('只取最近 5 条，按时间倒序，字段带 kind/status/finding/nudge', async () => {
    const events: unknown[] = []
    for (let index = 0; index < 7; index += 1) {
      events.push({
        type: 'side_eval.done', at: 100 + index, trigger: 'steps', step: index, turn: 1,
        status: index === 6 ? 'drifting' : 'on_track', confidence: 'high',
        alignment: index === 6 ? 'drifted' : 'aligned', finding: 'finding-' + index,
        model: 'judge', latencyMs: 12, delivered: false,
      })
      if (index === 6) {
        events.push({
          type: 'side_eval.nudge', at: 200, trigger: 'drift', step: 7, turn: 2,
          status: 'drifting', confidence: 'high', finding: '偏离目标', nudge: '回到冻结卡' + '\n'.repeat(200),
        })
        events.push({
          type: 'side_eval.skipped', at: 201, trigger: 'steps', step: 8, turn: 2,
          reason: 'timeout', latencyMs: 20000, model: 'judge',
        })
      }
    }
    const summary = await summaryFor({ events })
    assert.ok(Array.isArray(summary.trajectory), '轨迹必须是数组')
    const rows = summary.trajectory as readonly Record<string, unknown>[]
    assert.equal(rows.length, 5, '最多 5 条')
    assert.deepEqual(rows.map(row => row.at), [201, 200, 106, 105, 104], '时间倒序')
    assert.equal(rows[0]?.kind, 'skipped')
    assert.equal(rows[0]?.status, 'timeout', '跳过原因必须看得见，否则轨迹只报喜')
    assert.equal(rows[1]?.kind, 'nudge')
    assert.equal(rows[1]?.nudge, '回到冻结卡', 'nudge 有界：换行被折叠、长度受限')
    assert.equal(rows[2]?.kind, 'done')
    assert.equal(rows[2]?.status, 'drifting')
    assert.equal(rows[2]?.finding, 'finding-6')
  })

  test('老台账没有任何 side_eval 事件：空数组优雅降级', async () => {
    const summary = await summaryFor()
    assert.deepEqual(summary.trajectory, [])
  })

  test('坏行/未知事件/非 JSON 字段不抛也不冒充轨迹', async () => {
    const summary = await summaryFor({
      rawEventLines: [
        '{"type":"side_eval.done","at":9,"status":"on_track","finding":"ok"}',
        'not json at all',
        '{"type":"task.started","at":10}',
        '{"type":"side_eval.done","at":"not-a-number","status":"on_track"}',
        '{"type":"side_eval.done","at":11,"status":"on_track","finding":{"nested":true}}',
      ],
    })
    const rows = summary.trajectory as readonly Record<string, unknown>[]
    assert.equal(rows.length, 1, '只有第一条是能安全展示的轨迹')
    assert.equal(rows[0]?.at, 9)
  })
})

// ── 客户端：透传与不伪造 ───────────────────────────────────────────────────

describe('U17 · client 通道透传新字段（解析后可用）', () => {
  test('guardTier / blockCategory / suggestedAction / trajectory 解析后字段可用', async () => {
    const view = await readViaChannel(payload({
      guardTier: 'supervised',
      blockCategory: 'infra-timeout',
      suggestedAction: '切换评估模型后继续',
      suggestedActionId: 'switch-evaluator',
      trajectory: [{ at: 9, kind: 'done', status: 'drifting', finding: '偏离目标' }],
    }))
    assert.equal(view?.guardTier, 'supervised')
    assert.equal(view?.blockCategory, 'infra-timeout')
    assert.equal(view?.suggestedAction, '切换评估模型后继续')
    assert.equal(view?.suggestedActionId, 'switch-evaluator')
    const rows = view?.trajectory as readonly Record<string, unknown>[]
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.kind, 'done')
  })

  test('非法 guardTier（L1）不被伪造成任何档位', async () => {
    for (const bogus of ['L1', 'L2', 'SUPERVISED', 2, null]) {
      const view = await readViaChannel(payload({ guardTier: bogus }))
      assert.equal(view?.guardTier, undefined, String(bogus))
    }
  })

  test('未知 blockCategory 不被透传（客户端不替宿主造分类）', async () => {
    const view = await readViaChannel(payload({ blockCategory: 'mystery', suggestedAction: 42 }))
    assert.equal(view?.blockCategory, undefined)
    assert.equal(view?.suggestedAction, undefined, '非字符串建议动作必须剔除')
  })

  test('轨迹不是数组 / 条目损坏 → 逐条剔除，不崩溃', async () => {
    const view = await readViaChannel(payload({ trajectory: 'nope' }))
    assert.equal(view?.trajectory, undefined)

    const mixed = await readViaChannel(payload({
      trajectory: [
        { at: 5, kind: 'done', status: 'on_track' },
        { at: 'x', kind: 'done' },
        { at: 6, kind: 'unknown-kind' },
        null,
      ],
    }))
    const rows = mixed?.trajectory as readonly Record<string, unknown>[]
    assert.equal(rows.length, 1, '只有形状完整的条目能进渲染')
    assert.equal(rows[0]?.at, 5)
  })

  test('老 payload 没有新字段：其余字段照旧，新字段缺省', async () => {
    const view = await readViaChannel(payload({ done: 2 }))
    assert.equal(view?.guardTier, undefined)
    assert.equal(view?.blockCategory, undefined)
    assert.equal(view?.trajectory, undefined)
    assert.equal((view as Record<string, unknown>).done, 2)
  })

  test('非摘要 payload 仍然降级为 value=null（既有机制不变）', async () => {
    assert.equal(await readViaChannel({ runId: 42 }), null)
  })
})

// ── 建台：guardTier 真的落进 run.json ──────────────────────────────────────

describe('U17 · guard.prepare 建的是 L2，档位写进 run.json', () => {
  async function tierOf(input: Parameters<typeof prepareGuardRun>[1]): Promise<unknown> {
    const cwd = await freshRoot()
    const prepared = await prepareGuardRun(cwd, input)
    const meta = JSON.parse(await readFile(join(prepared.root, 'run.json'), 'utf8')) as { guardTier?: unknown }
    return meta.guardTier
  }

  const card = { goal: '目标', acceptance: '验收', discipline: '纪律', tasks: 'T1 | 任务 | 验收点 | src/a.ts' }

  test('缺省就是 supervised（这个入口只建全托管运行）', async () => {
    assert.equal(await tierOf(card), 'supervised')
  })

  test('显式档位原样写入（L1 的 side-eval / L0 的 none）', async () => {
    assert.equal(await tierOf({ ...card, guardTier: 'side-eval' }), 'side-eval')
    assert.equal(await tierOf({ ...card, guardTier: 'none' }), 'none')
  })

  test('非法档位建台失败，不静默降级成 L0', async () => {
    const cwd = await freshRoot()
    await assert.rejects(
      () => prepareGuardRun(cwd, { ...card, guardTier: 'L1' as never }),
      /unknown guard tier/,
    )
  })
})

// ── 分类词表与纯投影 ───────────────────────────────────────────────────────

describe('U17 · 六类词表与建议动作是封闭集合', () => {
  test('六个分类都存在，且每个都有非空建议动作与稳定 id', () => {
    assert.deepEqual([...BLOCK_CATEGORIES], [
      'infra-timeout', 'infra-quota', 'evidence-gap', 'drift-detected', 'scope-violation', 'human-gate',
    ])
    for (const category of BLOCK_CATEGORIES) {
      const action = suggestedActionOf(category)
      assert.ok(action.label.trim().length > 0, category)
      assert.ok(['switch-evaluator', 'switch-executor', 'resume', 'rollback', 'review'].includes(action.id), category)
    }
    // 超时要能一键换评估模型；人工红线不能假装自动可修。
    assert.equal(suggestedActionOf('infra-timeout').id, 'switch-evaluator')
    assert.equal(suggestedActionOf('human-gate').id, 'review')
  })

  test('映射的先后顺序是合同：insufficient_quota 是额度，范围变更等人工批准不是越界', () => {
    assert.equal(classifyBlockText('insufficient_quota'), 'infra-quota')
    assert.equal(classifyBlockText('insufficient evidence'), 'evidence-gap')
    assert.equal(classifyBlockText('范围变更等待人工批准'), 'human-gate')
    assert.equal(classifyBlockText(''), 'human-gate', '空文案也只能兜底，不能抛')
  })

  test('sideEvalTrajectoryOf：循环引用/函数字段的事件整条跳过，超长文本有界', () => {
    const circular: Record<string, unknown> = { type: 'side_eval.done', at: 3, status: 'on_track' }
    circular.self = circular
    assert.deepEqual(sideEvalTrajectoryOf([circular]), [])
    assert.deepEqual(sideEvalTrajectoryOf([{ type: 'side_eval.done', at: 4, finding: () => 'x' }]), [])
    const rows = sideEvalTrajectoryOf([
      { type: 'side_eval.nudge', at: 5, status: 'drifting', nudge: 'x'.repeat(500) },
    ])
    assert.equal(rows.length, 1)
    assert.ok((rows[0]?.nudge ?? '').length <= 201)
    assert.equal((rows[0]?.nudge ?? '').includes('\n'), false)
  })
})

// ── 运行级阻塞与非摘要台账 ────────────────────────────────────────────────

describe('U17 · 运行级阻塞与残缺台账', () => {
  test('goalBlocked 的运行级阻塞同样分类', async () => {
    const summary = await summaryFor({
      tasks: [task('T1', 'TODO')],
      extra: { status: 'blocked', goalBlocked: '评估调用超时：降低评估等级后继续' },
    })
    assert.equal(summary.blockCategory, 'infra-timeout')
  })

  test('台账只剩事件解释阻塞时用最后一条：events 兜底', async () => {
    const summary = await summaryFor({
      tasks: [task('T1', 'BLOCKED')],
      events: [{ type: 'eval.unavailable', at: 1, reason: 'QUOTA', model: 'judge', latencyMs: 1, streak: 3 }],
    })
    assert.equal(summary.blockCategory, 'infra-quota')
  })

  test('旧台账带非法 guardTier：summary 不猜档位，阻塞分类照常', async () => {
    const summary = await summaryFor({
      guardTier: 'L2',
      tasks: [task('T1', 'BLOCKED', 'scope 外改动')],
    })
    assert.equal(summary.guardTier, undefined, 'L2 不是合法 wire 值，不许照收')
    assert.equal(summary.blockCategory, 'scope-violation')
  })
})

// ── 迟到响应：归属标签而不是猜测 ──────────────────────────────────────────

describe('U17 · 迟到的回答不许污染当前会话', () => {
  test('旧会话的回答晚到：它只属于旧会话，当前会话的值不变', async () => {
    const pending = new Map<string, (response: Response) => void>()
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      const sessionId = String(body.sessionId)
      return await new Promise<Response>((resolve) => { pending.set(sessionId, resolve) })
    }) as typeof fetch

    // 两次轮询同时在途：旧会话先发起，新会话后发起。
    const oldRead = readSupervisorSnapshot('session-old')
    const currentRead = readSupervisorSnapshot('session-current')
    assert.equal(pending.size, 2, '两次读都要在途，才谈得上“迟到”')

    // 当前会话先回；旧会话的回答随后才到（这就是切换会话后的迟到响应）。
    pending.get('session-current')?.(envelope(payload({ runId: 'run-current', updatedAt: 2 })))
    const current = await currentRead
    pending.get('session-old')?.(envelope(payload({ runId: 'run-old', guardTier: 'side-eval', updatedAt: 1 })))
    const late = await oldRead

    assert.equal(current.ok, true)
    assert.equal(late.ok, true)
    const currentSnapshot = current.ok ? current.value : null
    const lateSnapshot = late.ok ? late.value : null
    // 旧回答带着自己的归属：拿它当当前会话的值必须落空（store 不会被写脏）。
    assert.equal(supervisorOf('session-current', lateSnapshot), null)
    assert.equal(supervisorOf('session-current', currentSnapshot)?.runId, 'run-current')
    assert.equal(supervisorOf('session-old', lateSnapshot)?.runId, 'run-old')
    // 没有会话 id（卡片还没挂上）时也不许显示任何一张卡。
    assert.equal(supervisorOf(undefined, currentSnapshot), null)
    assert.equal(supervisorOf('', currentSnapshot), null)
    assert.equal(supervisorOf('session-current', null), null)
  })
})

// ── U35 · 回合边界：卡片必须知道「这一轮还没结束」─────────────────────────
//
// 宿主把 turnOpen 放进摘要后，客户端只认一个 boolean：字符串 "true"、数字 1、
// null 都不是回合状态，猜一个就会让本该禁用的回退按钮重新可点；老宿主没有这个
// 键时保持缺省，不倒退成"永远禁用"。
describe('U35 · turnOpen 只认 boolean 事实', () => {
  test('true / false 原样到达卡片', async () => {
    assert.equal((await readViaChannel(payload({ turnOpen: true })))?.turnOpen, true)
    assert.equal((await readViaChannel(payload({ turnOpen: false })))?.turnOpen, false)
  })

  test('非 boolean 一律丢弃（"true" / 1 / null 都不猜）', async () => {
    for (const raw of ['true', 1, null] as const) {
      assert.equal((await readViaChannel(payload({ turnOpen: raw })))?.turnOpen, undefined, String(raw))
    }
  })

  test('老宿主没有这个键：缺省而不是 false，卡片不因此禁用任何按钮', async () => {
    assert.equal((await readViaChannel(payload()))?.turnOpen, undefined)
  })
})

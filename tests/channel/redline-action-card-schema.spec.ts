/**
 * The supervised-handoff Action Card schema is the ONE truth the Host kind, the
 * client body and the pre-flight adapter share. These assertions come from the
 * requirement table (`evidence/action-card-launch/requirement-table.md`,
 * cells S1–S9), never from the implementation they catch.
 */
import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { describe, test } from 'vitest'
import {
  OPEN_PHASES,
  SUPERVISED_HANDOFF_ACTION,
  SUPERVISED_HANDOFF_PHASES,
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  handoffProbeDefsOf,
  handoffTaskTableOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
} from '../../src/shared/redline-action-card'
import { isSafeScopePath, normalizeScopePath } from '../../src/shared/redline-scope'
import { parseSupervisorTasks } from '../../src/host/goal-supervisor/create'

const validDetails = {
  firstTask: '先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码',
  goal: '把导出功能做成可验证的一条端到端切片，并保留全部既有门禁。',
  acceptance: '每条验收都能用命令 / 文件 / 输出判：pnpm exec vitest run 退出码 0。',
  discipline: '每里程碑至少一个子会话；证据真实；不扩范围；状态以磁盘为准。',
  tasks: [
    { id: 'T1', title: '基线实测', acceptance: ['evidence/baseline/ 有文件'], scope: ['evidence/baseline/', 'docs/baseline.md'] },
    { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['src/'], dependsOn: ['T1'] },
  ],
  probes: [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }],
}

/** A valid card with one field replaced — the shape every negative case starts from. */
function withDetails(patch: Record<string, unknown>): unknown {
  return { ...validDetails, ...patch }
}

describe('supervised handoff details schema', () => {
  test('S1 a complete card parses and keeps its plan', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(validDetails)
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
    assert.equal(parsed.success && parsed.data.tasks.length, 2)
    assert.equal(parsed.success && parsed.data.probes.length, 1)
    assert.equal(parsed.success && parsed.data.tasks[1]?.dependsOn?.[0], 'T1')
    // The action string is the wire contract the client registers and the model writes.
    assert.equal(SUPERVISED_HANDOFF_ACTION, 'dsh-context-redline:supervised-handoff')
  })

  test('S1 每个必填字段缺失都被拒绝', () => {
    for (const key of ['firstTask', 'goal', 'acceptance', 'discipline', 'tasks', 'probes']) {
      const copy: Record<string, unknown> = { ...validDetails }
      delete copy[key]
      assert.equal(supervisedHandoffDetailsSchema.safeParse(copy).success, false, `missing ${key} must fail`)
    }
  })

  test('S2 the task table refuses duplicates, empty tables and row-breaking cells', () => {
    const cases: { why: string; value: unknown }[] = [
      { why: 'empty table', value: withDetails({ tasks: [] }) },
      { why: 'duplicate id', value: withDetails({ tasks: [validDetails.tasks[0], validDetails.tasks[0]] }) },
      { why: 'illegal id', value: withDetails({ tasks: [{ ...validDetails.tasks[0], id: '1-bad' }] }) },
      { why: 'title with a pipe', value: withDetails({ tasks: [{ ...validDetails.tasks[0], title: 'T1 | 额外一列' }] }) },
      { why: 'title with a newline', value: withDetails({ tasks: [{ ...validDetails.tasks[0], title: 'T1\nT2' }] }) },
      { why: 'empty acceptance', value: withDetails({ tasks: [{ ...validDetails.tasks[0], acceptance: [] }] }) },
      { why: 'unknown dependency', value: withDetails({ tasks: [{ ...validDetails.tasks[0], dependsOn: ['T9'] }] }) },
      { why: 'unknown task field', value: withDetails({ tasks: [{ ...validDetails.tasks[0], owner: 'me' }] }) },
    ]
    for (const { why, value } of cases) {
      assert.equal(supervisedHandoffDetailsSchema.safeParse(value).success, false, why)
    }
  })

  test('S3 a scope must be a safe working-directory-relative path', () => {
    for (const scope of [
      [],
      ['/etc/passwd'],
      ['../outside'],
      ['src/../outside'],
      ['**'],
      ['*'],
      ['src/a.ts,'],
      ['C:/Windows'],
    ]) {
      const case_ = withDetails({ tasks: [{ ...validDetails.tasks[0], scope }] })
      assert.equal(supervisedHandoffDetailsSchema.safeParse(case_).success, false, JSON.stringify(scope))
    }
    // A directory grant inside the workspace stays legal.
    const legal = withDetails({ tasks: [{ ...validDetails.tasks[0], scope: ['src/**'] }] })
    assert.equal(supervisedHandoffDetailsSchema.safeParse(legal).success, true)
  })

  test('S3 the inlined absolute test never lets an absolute path through', () => {
    // The shared module may not import `node:path` (the browser bundle loads it),
    // so its inline test is checked against the real one on a corpus: whatever
    // node calls absolute must be refused by the shared predicate.
    const corpus = ['/etc/passwd', '/', '//server/share/x', 'C:/x', 'C:x', 'src/a.ts', './src/a.ts', 'a/b', '']
    for (const value of corpus) {
      if (value === '') continue
      if (!isAbsolute(normalizeScopePath(value)) && !/^[A-Za-z]:(?:\/|$)/.test(normalizeScopePath(value))) continue
      assert.equal(isSafeScopePath(value), false, `absolute path slipped through: ${value}`)
    }
    assert.equal(isSafeScopePath('src/a.ts'), true)
    assert.equal(isSafeScopePath('./src/a.ts'), true)
    assert.equal(isSafeScopePath('evidence/baseline/'), true)
  })

  test('S4 a probe never needs a shell and must name a real task', () => {
    const cases: { why: string; probes: unknown[] }[] = [
      { why: 'pipe', probes: [{ taskId: 'T1', command: 'pnpm test | tee log' }] },
      { why: 'redirect', probes: [{ taskId: 'T1', command: 'pnpm test > out.txt' }] },
      { why: 'separator', probes: [{ taskId: 'T1', command: 'pnpm test; rm -rf x' }] },
      { why: 'substitution', probes: [{ taskId: 'T1', command: 'node $(which x)' }] },
      { why: 'quoted argument', probes: [{ taskId: 'T1', command: 'node -e "console.log(1)"' }] },
      { why: 'backtick', probes: [{ taskId: 'T1', command: 'node `pwd`' }] },
      { why: 'newline', probes: [{ taskId: 'T1', command: 'pnpm test\nrm -rf x' }] },
      { why: 'unknown task', probes: [{ taskId: 'T9', command: 'pnpm exec tsc --noEmit' }] },
      { why: 'empty command', probes: [{ taskId: 'T1', command: '   ' }] },
    ]
    for (const { why, probes } of cases) {
      assert.equal(supervisedHandoffDetailsSchema.safeParse(withDetails({ probes })).success, false, why)
    }
    const valid = withDetails({
      probes: [
        { taskId: 'T1', command: 'pnpm exec tsc --noEmit' },
        { taskId: 'T2', command: 'node scripts/check-docs.mjs' },
      ],
    })
    assert.equal(supervisedHandoffDetailsSchema.safeParse(valid).success, true)
  })

  test('S5 malformed JSON shapes are refused, never thrown', () => {
    for (const value of [null, undefined, [], 'x', 42, {}, { ...validDetails, extra: true }]) {
      assert.equal(supervisedHandoffDetailsSchema.safeParse(value).success, false, JSON.stringify(value))
    }
  })
})

describe('supervised handoff payload schema', () => {
  const validPayload = { strict: false, useWorktree: true, visualEnabled: false, dangerFullAccess: true }

  test('S6 the explicit switches are required and must be booleans', () => {
    assert.equal(supervisedHandoffPayloadSchema.safeParse(validPayload).success, true)
    // `dangerFullAccess` belongs in this list: "absent" must never read as "off",
    // or a card click silently launches a run that cannot write its own ledger.
    for (const key of ['strict', 'useWorktree', 'visualEnabled', 'dangerFullAccess']) {
      const copy: Record<string, unknown> = { ...validPayload }
      delete copy[key]
      assert.equal(supervisedHandoffPayloadSchema.safeParse(copy).success, false, `missing ${key}`)
      assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, [key]: 'yes' }).success, false, `${key} as a string`)
      assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, [key]: 1 }).success, false, `${key} as a number`)
    }
  })

  test('S7 routes are validated field by field', () => {
    const bad = [
      { executor: { provider: '', model: 'm' } },
      { executor: { provider: 'p', model: '' } },
      { executor: { provider: 'p', model: 'm', reasoningEffort: 5 } },
      { evaluator: { provider: 'p', model: 'm' }, evaluatorFallback: { provider: 'p' } },
      { visual: { provider: 'p', model: 'm', temperature: 1 } },
      { strictMode: true },
    ]
    for (const patch of bad) {
      assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, ...patch }).success, false, JSON.stringify(patch))
    }
    const good = {
      ...validPayload,
      executor: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      evaluatorFallback: { provider: 'q', model: 'n' },
      visual: { provider: 'p', model: 'v' },
    }
    assert.equal(supervisedHandoffPayloadSchema.safeParse(good).success, true)
  })
})

describe('state machine and plan merge', () => {
  test('S8 only the retry phases stay open; a launched card is terminal', () => {
    assert.deepEqual([...SUPERVISED_HANDOFF_PHASES], [
      'preflight-ok', 'preflight-failed', 'launching', 'launched', 'failed',
    ])
    assert.deepEqual([...OPEN_PHASES], ['preflight-ok', 'preflight-failed', 'failed'])
    assert.equal((OPEN_PHASES as readonly string[]).includes('launched'), false)
    assert.equal((OPEN_PHASES as readonly string[]).includes('launching'), false)
    for (const phase of SUPERVISED_HANDOFF_PHASES) {
      assert.ok(SUPERVISED_HANDOFF_PHASES.includes(phase))
    }
  })

  test('S9 the derived table round-trips through the Host parser', () => {
    const parsed = supervisedHandoffDetailsSchema.parse(validDetails)
    const table = handoffTaskTableOf(parsed.tasks)
    assert.equal(table.split('\n').length, 2)
    const hostTasks = parseSupervisorTasks(table)
    assert.notEqual(hostTasks, null)
    assert.deepEqual(hostTasks?.map(task => task.id), ['T1', 'T2'])
    assert.deepEqual(hostTasks?.map(task => task.title), ['基线实测', '门禁全绿'])
    assert.deepEqual(hostTasks?.map(task => task.acceptance), [['evidence/baseline/ 有文件'], ['命令退出码为 0']])
    // The Host normalizes every scope (trailing slashes folded), so the derived
    // table is compared on that same canonical form.
    assert.deepEqual(hostTasks?.map(task => task.scope), [
      ['evidence/baseline', 'docs/baseline.md'],
      ['src'],
    ])
    assert.deepEqual(hostTasks?.map(task => task.dependsOn), [[], ['T1']])
    // A row without dependencies keeps the historical four columns.
    const four = handoffTaskTableOf(parsed.tasks.slice(0, 1))
    assert.equal(four.split(' | ').length, 4)
  })

  test('the probe adapters keep one tokenization for both Host calls', () => {
    const parsed = supervisedHandoffDetailsSchema.parse(validDetails)
    const defs = handoffProbeDefsOf(parsed.probes)
    assert.deepEqual(defs, [{
      id: 'C1',
      taskId: 'T1',
      weight: 'heavy',
      spec: { kind: 'command', cmd: 'pnpm', args: ['exec', 'tsc', '--noEmit'] },
      enabled: true,
    }])
    assert.deepEqual(handoffPreflightProbesOf(parsed.probes), [
      { id: 'T1', cmd: 'pnpm', args: ['exec', 'tsc', '--noEmit'] },
    ])
    assert.deepEqual(handoffPreflightTasksOf(parsed.tasks), [
      { id: 'T1', scope: ['evidence/baseline', 'docs/baseline.md'] },
      { id: 'T2', scope: ['src'], dependsOn: ['T1'] },
    ])
  })

  test('the plan takes strict and worktree from the click, never from the card', () => {
    const details = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      recommendations: { wantStrict: true, wantWorktree: true, wantVisualWitness: true },
    })
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true,
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, true)
    assert.equal(merged.ok && merged.plan.strict, false, 'a recommendation must never switch strict on')
    assert.equal(merged.ok && merged.plan.useWorktree, false)
    assert.equal(merged.ok && merged.plan.visualEnabled, false)

    const on = supervisedHandoffPayloadSchema.parse({
      strict: true, useWorktree: true, visualEnabled: true, dangerFullAccess: false,
    })
    const strictPlan = supervisedHandoffPlanOf(details, on)
    assert.equal(strictPlan.ok && strictPlan.plan.strict, true)
    assert.equal(strictPlan.ok && strictPlan.plan.useWorktree, true)
  })

  test('an edited plan is re-checked as a pair', () => {
    const details = supervisedHandoffDetailsSchema.parse(validDetails)
    // Dropping T1 leaves the card's probe naming a task that no longer exists.
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false,
      useWorktree: false,
      visualEnabled: false,
      dangerFullAccess: true,
      tasks: [validDetails.tasks[1]],
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, false)
    assert.match(merged.ok ? '' : merged.reason, /T1/)
  })
})

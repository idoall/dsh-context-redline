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
  taskKindOf,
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
    for (const key of ['useWorktree', 'visualEnabled', 'dangerFullAccess']) {
      const copy: Record<string, unknown> = { ...validPayload }
      delete copy[key]
      assert.equal(supervisedHandoffPayloadSchema.safeParse(copy).success, false, `missing ${key}`)
      assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, [key]: 'yes' }).success, false, `${key} as a string`)
      assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, [key]: 1 }).success, false, `${key} as a number`)
    }
  })

  test('S6b 严格模式不再由载荷决定：`strict` 可缺席，也可到场，但值没有决定权', () => {
    // 旧客户端（重启前已经加载在浏览器里的那张卡）还会带上它，所以形状必须收；
    // 收下之后不看它 —— 否则「人从没见过的模式」又会从这条旧字段漏回来。
    const withoutStrict: Record<string, unknown> = { ...validPayload }
    delete withoutStrict.strict
    assert.equal(supervisedHandoffPayloadSchema.safeParse(withoutStrict).success, true, 'strict may be absent')
    assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...withoutStrict, strict: true }).success, true)
    // 类型仍然要真：字符串/数字不是布尔，宁可拒收，别让 `'yes'` 被当成真。
    assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, strict: 'yes' }).success, false)
    assert.equal(supervisedHandoffPayloadSchema.safeParse({ ...validPayload, strict: 1 }).success, false)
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
    // 每条验收都随任务行一起送去预检：验收写域一致性（docs/26 R3）只在这份文本上判，
    // 少传一个字段就等于让那条规则在预检里永远沉默。
    assert.deepEqual(handoffPreflightTasksOf(parsed.tasks), [
      { id: 'T1', acceptance: 'evidence/baseline/ 有文件', scope: ['evidence/baseline', 'docs/baseline.md'] },
      { id: 'T2', acceptance: '命令退出码为 0', scope: ['src'], dependsOn: ['T1'] },
    ])
  })

  test('the plan decides strict from the card shape, never from the click', () => {
    // 单任务、无引入、不用工作树：载荷写 `strict: true`、卡片推荐 `wantStrict: true`，
    // 两者都换不来 enforce —— 旧开关的残留值不许从这条缝里漏回来。
    const single = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      tasks: [validDetails.tasks[0]],
      probes: [],
      recommendations: { wantStrict: true, wantWorktree: true, wantVisualWitness: true },
    })
    const singlePlan = supervisedHandoffPlanOf(single, supervisedHandoffPayloadSchema.parse({
      strict: true, useWorktree: false, visualEnabled: false, dangerFullAccess: true,
    }))
    assert.equal(singlePlan.ok, true)
    assert.equal(singlePlan.ok && singlePlan.plan.strictMode.enforce, false)
    assert.equal(singlePlan.ok && singlePlan.plan.strictMode.reason, 'single-task')
    assert.equal(singlePlan.ok && singlePlan.plan.useWorktree, false)

    // 同一份详情加第二个任务：形状说严格就是严格，载荷写 `strict: false` 也放松不了。
    const multiPlan = supervisedHandoffPlanOf(
      supervisedHandoffDetailsSchema.parse({ ...validDetails, recommendations: undefined }),
      supervisedHandoffPayloadSchema.parse({ strict: false, useWorktree: false, visualEnabled: false, dangerFullAccess: true }),
    )
    assert.equal(multiPlan.ok && multiPlan.plan.strictMode.enforce, true)
    assert.equal(multiPlan.ok && multiPlan.plan.strictMode.reason, 'multi-task')
  })

  /**
   * 点击载荷里的 tasks 会静默丢掉 `carryIn`（`docs/26` B1/B10）。
   *
   * 卡片界面**不编辑**引入声明：它回传的 `tasks` 只有 id/title/acceptance/scope。
   * 如果「人改过的计划」就是 `payload.tasks` 本身，那么一次普通的展开+点击就会把
   * 全部 `carryIn` 丢掉 —— 预检照样通过（探针只在「引入」这一支才被放行），发车后
   * 却什么都不落地。所以按任务 id 从卡片自己的计划里把 `carryIn` 回填。
   */
  test('a click that carries its own tasks keeps the card carryIn, by task id', () => {
    const carryIn = [{ from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/verify.mjs' }]
    const details = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      tasks: [{ ...validDetails.tasks[0], carryIn }, validDetails.tasks[1]],
    })
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false,
      useWorktree: true,
      visualEnabled: false,
      dangerFullAccess: false,
      // 界面回传的形状：没有 carryIn（它是一个只读声明，不是可编辑字段）。
      tasks: details.tasks.map(task => ({
        id: task.id,
        title: task.title,
        acceptance: task.acceptance,
        scope: task.scope,
        ...(task.dependsOn === undefined ? {} : { dependsOn: task.dependsOn }),
      })),
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, true, merged.ok ? '' : merged.reason)
    const planTasks = merged.ok ? merged.plan.tasks : []
    assert.deepEqual(planTasks.find(task => task.id === 'T1')?.carryIn, carryIn)
    // 第四列是写域：引入路径必须在里面（B1）。
    const table = handoffTaskTableOf(planTasks)
    assert.ok(table.includes('scripts/verify.mjs'), table)
  })

  test('a payload task the card never declared carries no carryIn', () => {
    // 反例：按 id 回填不能变成「按位置猜」—— 卡里没有的 id 就是没有引入声明。
    const details = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      tasks: [{
        ...validDetails.tasks[0],
        carryIn: [{ from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/verify.mjs' }],
      }, validDetails.tasks[1]],
    })
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false,
      useWorktree: true,
      visualEnabled: false,
      dangerFullAccess: false,
      tasks: [
        { id: 'T1', title: '基线实测', acceptance: ['evidence/baseline/ 有文件'], scope: ['evidence/baseline/'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['src/'] },
        { id: 'T3', title: '新增一列', acceptance: ['evidence/t3.md 存在'], scope: ['evidence/t3/'] },
      ],
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, true, merged.ok ? '' : merged.reason)
    const planTasks = merged.ok ? merged.plan.tasks : []
    assert.deepEqual(planTasks.find(task => task.id === 'T1')?.carryIn, [
      { from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/verify.mjs' },
    ], '卡里声明过的 id 仍然带进入声明')
    assert.equal(planTasks.find(task => task.id === 'T3')?.carryIn, undefined, '卡里没有的 id 不带任何声明')
  })

  /**
   * F17（第三轮复审）：载荷**显式**给了 `carryIn` 时，人的意图优先。
   *
   * 当前界面不编辑引入声明，但 schema 允许这份载荷带 `carryIn`（包括 `[]` ——
   * 「这一轮不要引入它」）。旧实现无条件用卡片的值覆盖载荷里的值，于是人明确
   * 表达的「不要引入」被静默丢掉，卡片又把它带回来。回填只该发生在**载荷省略**
   * 这个字段的时候。
   */
  test('a payload that explicitly says `carryIn: []` is respected, not overwritten by the card', () => {
    const carryIn = [{ from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/verify.mjs' }]
    const details = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      tasks: [{ ...validDetails.tasks[0], carryIn }, validDetails.tasks[1]],
    })
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false,
      useWorktree: true,
      visualEnabled: false,
      dangerFullAccess: false,
      tasks: [
        // 显式的空数组 = 这条任务这轮不引入任何东西。
        { id: 'T1', title: '基线实测', acceptance: ['evidence/baseline/ 有文件'], scope: ['evidence/baseline/'], carryIn: [] },
        { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['src/'], dependsOn: ['T1'] },
      ],
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, true, merged.ok ? '' : merged.reason)
    const planTasks = merged.ok ? merged.plan.tasks : []
    // 断言的是**可观察的后果**（这一轮没有要引入的东西），不是某个键在不在：
    // `carryIn: []` 与「没有 carryIn」在运行期是同一件事，也同样是人的意图。
    assert.deepEqual(planTasks.find(task => task.id === 'T1')?.carryIn ?? [], [], '人显式说不要引入，就不能被卡片覆盖回来')
    // 写域（第四列）同样不得再出现那条引入路径。
    const table = handoffTaskTableOf(planTasks)
    assert.equal(table.includes('scripts/verify.mjs'), false, table)
  })

  test('an omitted carryIn is still restored from the card（反例：别把回填整个关掉）', () => {
    const carryIn = [{ from: '/tmp/previous-checkout/verify.mjs', path: 'scripts/verify.mjs' }]
    const details = supervisedHandoffDetailsSchema.parse({
      ...validDetails,
      tasks: [{ ...validDetails.tasks[0], carryIn }, validDetails.tasks[1]],
    })
    const payload = supervisedHandoffPayloadSchema.parse({
      strict: false,
      useWorktree: true,
      visualEnabled: false,
      dangerFullAccess: false,
      tasks: [
        { id: 'T1', title: '基线实测', acceptance: ['evidence/baseline/ 有文件'], scope: ['evidence/baseline/'] },
        { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码为 0'], scope: ['src/'], dependsOn: ['T1'] },
      ],
    })
    const merged = supervisedHandoffPlanOf(details, payload)
    assert.equal(merged.ok, true, merged.ok ? '' : merged.reason)
    const planTasks = merged.ok ? merged.plan.tasks : []
    assert.deepEqual(planTasks.find(task => task.id === 'T1')?.carryIn, carryIn)
    assert.ok(handoffTaskTableOf(planTasks).includes('scripts/verify.mjs'))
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

/**
 * F22（第四轮复审）：落点冲突必须在卡片 schema 上就失败。
 *
 * 卡片呈现给用户那一刻（R5）计划性的红灯根本不该存在。同一条判定（纯函数只有
 * 一份）也接进了 schema 的 `superRefine`：一张「两个任务把不同来源引到同一个落点」
 * 的卡在展示前就被拒，不会等到人点「创建」才被发车预检拦下。
 *
 * 浏览器侧不读 `process.platform`，所以这里**不传** `caseInsensitive`，按大小写
 * 敏感比较 —— 只判两边路径字面相同的落点（平台无关的那一半）。
 */
describe('F22 · 落点冲突在卡片 schema 上就失败', () => {
  /** 两个任务把不同来源引到同一个 / 不同的落点；T2 依赖 T1，豁免写域重叠。 */
  const conflictTasks = (sameDestination: boolean) => [
    {
      ...validDetails.tasks[0],
      scope: ['evidence/T1/'],
      carryIn: [{ from: '/tmp/previous-checkout/a.mjs', path: 'scripts/shared.mjs' }],
    },
    {
      ...validDetails.tasks[1],
      scope: ['evidence/T2/'],
      dependsOn: ['T1'],
      carryIn: [{
        from: '/tmp/previous-checkout/b.mjs',
        path: sameDestination ? 'scripts/shared.mjs' : 'scripts/other.mjs',
      }],
    },
  ]

  test('同落点异源 → safeParse 失败，issue 文案含冲突并点名两个任务', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({ tasks: conflictTasks(true) }))
    assert.equal(parsed.success, false, '出卡前就该拒绝，不能等到发车')
    const messages = parsed.success ? [] : parsed.error.issues.map(issue => issue.message)
    const found = messages.filter(message => message.includes('被两条引入声明指向同一个位置'))
    assert.equal(found.length, 1, messages.join(' | '))
    assert.ok(found[0]?.includes('T1') && found[0]?.includes('T2'), found[0])
  })

  test('反例：不同落点 → 通过', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({ tasks: conflictTasks(false) }))
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })
})

/**
 * R1 —— 任务类型（`kind`）。
 *
 * 期望值来自判定表：
 *
 *   E1 旧卡没有 kind 字段 → 解析成功，判定时按 behavior；卡片的线上形状不许多出一个键。
 *   E4 非法值 → 出卡前就失败，文案点名 behavior / refactor / docs / experiment 四个允许值。
 *   文本任务表本轮不扩列：声明了 kind 不改四列表的任何一个字节。
 */
describe('R1 · 任务类型 kind', () => {
  test('E1 旧卡没有 kind：解析成功，schema 不凭空补这个键，判定读成 behavior', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(validDetails)
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
    const tasks = parsed.success ? parsed.data.tasks : []
    assert.deepEqual(tasks.map(task => Object.hasOwn(task, 'kind')), [false, false], '线上形状逐字不变')
    assert.deepEqual(tasks.map(task => taskKindOf(task)), ['behavior', 'behavior'])
  })

  test('E4 非法值被拒绝，错误文案点名四个允许值', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({
      tasks: [{ ...validDetails.tasks[0], kind: 'chore' }, validDetails.tasks[1]],
    }))
    assert.equal(parsed.success, false, '非法 kind 绝不能静默忽略')
    const messages: string = parsed.success ? '' : parsed.error.issues.map(issue => issue.message).join(' | ')
    for (const kind of ['behavior', 'refactor', 'docs', 'experiment']) {
      assert.ok(messages.includes(kind), `错误文案必须点名 ${kind}：${messages}`)
    }
  })

  test('E4 四个合法值都能出卡，且原样保留', () => {
    for (const kind of ['behavior', 'refactor', 'docs', 'experiment'] as const) {
      const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({
        tasks: [{ ...validDetails.tasks[0], kind }, validDetails.tasks[1]],
      }))
      assert.equal(parsed.success, true, `${kind}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`)
      assert.equal(parsed.success && parsed.data.tasks[0]?.kind, kind)
    }
  })

  test('文本任务表本轮不扩列：写了 kind，四列表仍然逐字相同', () => {
    const plain = [{ ...validDetails.tasks[0] }, { ...validDetails.tasks[1] }]
    const declared = [{ ...validDetails.tasks[0], kind: 'docs' as const }, { ...validDetails.tasks[1] }]
    assert.equal(handoffTaskTableOf(declared), handoffTaskTableOf(plain))
  })
})

/**
 * F1（R2）—— 重构必须有一条能证明行为不变的探针。
 *
 * 期望值来自交接卡已经写下的承诺（`handoff-skill` 的 kind 那一行）：`refactor`
 * 只重构、不改行为，**且至少一条探针**。一条探针都没有时，「我只重写了一遍、行为
 * 没变」就只是一句话，没有任何东西能证明它 —— 这正是这条规则要挡的假绿。
 *
 * 为什么只要求「至少一条探针」，不实现「重构前后探针输出逐字节相同」：真实探针
 * 输出里带耗时、临时路径与颜色开关，逐字节比对要么恒红，要么逼人去挑一条不吐字
 * 儿的探针（把门禁换成摆设），两种结果都比不做更糟。
 */
/**
 * R4 · 实验/调优必须有可复现的探针（与 refactor 同一条判定，不是第二套规则）。
 *
 * 判定表：
 *   X1 `kind:'experiment'` 一条探针都没有 → 出卡前拒绝，文案说清缺什么、两条改法；
 *   X2 有一条探针 → 通过；
 *   X3 对照：behavior 零探针仍通过（不许把普通任务一并判红）。
 */
describe('R4 · 实验/调优必须有可复现的探针', () => {
  const experimentCard = (probes: unknown[]) => withDetails({
    tasks: [{ ...validDetails.tasks[0], kind: 'experiment' }, validDetails.tasks[1]],
    probes,
  })

  test('X1 experiment 一条探针都没有 → 出卡前就拒绝，并说清要什么、怎么改', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(experimentCard([]))
    assert.equal(parsed.success, false, '出卡前就该拒绝')
    const messages = parsed.success ? '' : parsed.error.issues.map(issue => issue.message).join(' | ')
    assert.ok(messages.includes('实验/调优必须有一条可复现的探针'), messages)
    assert.ok(messages.includes('kind=experiment'), messages)
    assert.ok(messages.includes('T1'), `文案要点名是哪条任务：${messages}`)
    assert.ok(messages.includes('加一条探针'), messages)
    assert.ok(messages.includes('behavior'), messages)
  })

  test('X2 experiment 有一条探针 → 通过', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(experimentCard([
      { taskId: 'T1', command: 'node scripts/bench.mjs' },
    ]))
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
    assert.equal(parsed.success && parsed.data.tasks[0]?.kind, 'experiment')
  })

  test('X3 对照：behavior 零探针仍通过（不许把普通任务一并判红）', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({ probes: [] }))
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })
})

describe('F1 · 重构必须有能证明行为不变的探针', () => {
  /** 一张把 T1 声明成 refactor 的卡；T2 仍是普通任务，探针表由本用例给。 */
  const refactorCard = (probes: unknown[]) => withDetails({
    tasks: [{ ...validDetails.tasks[0], kind: 'refactor' }, validDetails.tasks[1]],
    probes,
  })

  test('refactor 一条探针都没有 → 出卡前就拒绝，并说清要什么、怎么改', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(refactorCard([]))
    assert.equal(parsed.success, false, '出卡前就该拒绝：红灯不该出现在人眼前')
    const messages = parsed.success ? '' : parsed.error.issues.map(issue => issue.message).join(' | ')
    assert.ok(messages.includes('重构必须有一条能证明行为不变的探针'), messages)
    assert.ok(messages.includes('T1'), `文案要点名是哪条任务：${messages}`)
    // 两条改法都要给：加一条探针 / 把 kind 改回 behavior。
    assert.ok(messages.includes('加一条探针'), messages)
    assert.ok(messages.includes('behavior'), messages)
  })

  test('反例：refactor 有一条探针 → 通过', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(refactorCard([
      { taskId: 'T1', command: 'pnpm exec tsc --noEmit' },
    ]))
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })

  test('对照：behavior（缺省）没有探针 → 通过（不许把普通任务一并判红）', () => {
    const parsed = supervisedHandoffDetailsSchema.safeParse(withDetails({ probes: [] }))
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })
})

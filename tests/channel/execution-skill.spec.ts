/**
 * The execution skill is the runtime rule a long-running session and its
 * children load. This gate is written from the requirement — a short list of
 * hard disciplines that keeps the goal and the disk evidence intact across
 * turns — never from the prose it measures:
 *
 * - the main session plans and reviews, the children return conclusions with
 *   evidence paths, and nothing is claimed as done before it is verified;
 * - every retired self-imposed cap and bit of jargon is negative-asserted with
 *   a matcher that first proves it recognizes the copy it forbids, so a
 *   matcher cannot silently decay;
 * - the registration shape and the injected-fiber robustness stay pinned.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  EXECUTION_SKILL_CONTENT,
  EXECUTION_SKILL_DESCRIPTION,
  EXECUTION_SKILL_NAME,
  EXECUTION_SKILL_WHEN_TO_USE,
  executionSkillRegistration,
  registerExecutionSkill,
} from '../../src/host/execution-skill'

const content = EXECUTION_SKILL_CONTENT

/**
 * A negative assertion is only a guard when its matcher catches the copy it
 * forbids. Each call proves that first, then requires the body to be clean.
 */
function forbidden(rule: RegExp, sample: string, why: string): void {
  assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize the retired copy: ${sample}`)
  assert.ok(!rule.test(content), `${why}: ${String(rule)}`)
}

/** The seven hard rules the body must carry, in this order. */
const HARD_RULES: { id: string; label: string; markers: string[] }[] = [
  {
    id: '主会话只规划',
    label: '**主会话只规划',
    markers: ['派发子会话', '证据路径', '审查收口', '不把大段代码'],
  },
  {
    id: '子会话只回结论',
    label: '**子会话只回结论',
    markers: ['磁盘证据路径', '行号', '退出码', '不贴大段日志'],
  },
  {
    id: '严禁凑绿',
    label: '**严禁凑绿',
    markers: ['删有意义的断言', '|| true', '没验证的', '完成'],
  },
  {
    id: '如实列缺口',
    label: '**如实列',
    markers: ['未解决问题', '未覆盖'],
  },
  {
    id: '状态以磁盘为准',
    label: '**状态以磁盘为准',
    markers: ['tasks.json', '证据文件', '不信记忆'],
  },
  {
    id: '用户视角验收',
    label: '**验收从用户视角',
    markers: ['用户视角', '产品经理', '不过就返工'],
  },
  {
    id: '写域互斥',
    label: '**写域互斥',
    markers: ['不扩范围', '子会话不写台账'],
  },
]

describe('context redline execution skill (slim hard rules)', () => {
  test('the registration is a runtime skill named for execution-stage discipline', () => {
    const skill = executionSkillRegistration()
    assert.equal(skill.name, EXECUTION_SKILL_NAME)
    assert.equal(skill.name, 'context-redline-execution')
    assert.equal(skill.source, 'runtime')
    assert.match(skill.name, /^[a-z][a-z0-9-]*$/)
    assert.equal(skill.description, EXECUTION_SKILL_DESCRIPTION)
    assert.equal(skill.whenToUse, EXECUTION_SKILL_WHEN_TO_USE)
    assert.equal(skill.content, EXECUTION_SKILL_CONTENT)
    assert.deepEqual(Object.keys(skill), ['name', 'description', 'whenToUse', 'source', 'content'])
    assert.ok(skill.description.length > 20, 'the description must say when the skill applies')
    assert.ok(!/[\u4e00-\u9fff]/.test(skill.description), 'the description stays English')
    assert.ok(!/[\u4e00-\u9fff]/.test(skill.whenToUse), 'the whenToUse stays English')
    assert.match(skill.description, /execution/i)
    // The metadata is part of the contract: it must describe what the body now
    // carries (hard rules), never the retired ten-clause grid.
    assert.match(skill.description, /hard rules/i, 'the description must name the slim hard rules')
    assert.ok(
      !/M1\s*[–-]\s*M10/.test(skill.description),
      'the description must not advertise the retired M1–M10 grid',
    )
    assert.match(skill.whenToUse, /long|milestone|drift/i)
  })

  test('the body carries the seven hard rules in order', () => {
    assert.ok(content.includes('## 七条硬纪律'), 'the rules are one named, closed list')
    let previous = -1
    for (const rule of HARD_RULES) {
      assert.ok(content.includes(rule.label), `missing hard rule ${rule.id}`)
      for (const marker of rule.markers) {
        assert.ok(content.includes(marker), `rule ${rule.id} lost its marker: ${marker}`)
      }
      const at = content.indexOf(rule.label)
      assert.ok(at > previous, `hard rule ${rule.id} must keep its place in the list`)
      previous = at
    }
  })

  test('the main session plans and reviews while children return conclusions plus evidence', () => {
    // Rule 1: the main session does not do the dirty work in its own context.
    assert.match(content, /主会话[^。\n]{0,20}(?:只做)?规划/, 'the main session plans')
    assert.match(content, /派发子会话/, 'the main session dispatches sub-sessions')
    assert.match(content, /不把大段代码和试错日志留在主会话/, 'big code blocks and trial logs stay out of the main session')
    // Rule 2: a child answers with a conclusion and a path, not a log dump.
    assert.match(content, /子会话只回结论/, 'the child returns a conclusion')
    assert.match(content, /文件 \/ 行号 \/ 退出码|文件\/行号\/退出码/, 'the evidence path names file / line / exit code')
    // Rule 3: green is verified, never manufactured.
    assert.match(content, /不许删有意义的断言/, 'a meaningful assertion is never deleted to get green')
    assert.match(content, /不许用 `?\|\| true`? 掩盖失败/, 'a failure is never masked with `|| true`')
    assert.match(content, /不许把没验证的说成完成/, 'an unverified claim is never reported as done')
  })

  test('the disk stays the source of truth and the user-perspective review gates a milestone', () => {
    assert.match(content, /以 \`tasks\.json\` 与证据文件为准/, 'the ledger and evidence files are the truth')
    assert.match(content, /不信记忆/, 'a compacted memory is never the acceptance authority')
    assert.match(content, /里程碑与最终收口/, 'milestones and the final closure are the review points')
    assert.match(content, /用户视角/, 'the review is user-perspective')
    assert.match(content, /产品经理/, 'the review takes the product-manager view')
    assert.match(content, /不过就返工/, 'a rejected milestone is reworked, not waived')
    assert.match(content, /未解决/, 'open problems are listed honestly')
    assert.match(content, /未覆盖/, 'uncovered points are listed honestly')
  })

  test('the body splits delivery into the three domains and keeps the ledger off-limits', () => {
    assert.ok(content.includes('域 A'), 'domain A must be named')
    assert.ok(content.includes('域 B'), 'domain B must be named')
    assert.ok(content.includes('域 C'), 'domain C must be named')
    for (const marker of ['src/', 'tests/', 'docs/<topic>/', 'evidence/<主题>/<任务ID>/', 'scope']) {
      assert.ok(content.includes(marker), `domain A must name ${marker}`)
    }
    for (const marker of ['${runDir}', '子会话不写台账']) {
      assert.ok(content.includes(marker), `the ledger rule must name ${marker}`)
    }
    assert.match(content, /域 B[^\n]{0,40}\$\{runDir\}/, 'domain B is the ledger at the dynamic anchor')
    assert.match(content, /域 C[^\n]{0,40}只读/, 'domain C is read-only')
    assert.match(content, /写域互斥/, 'the write scopes are mutually exclusive')
    assert.match(content, /不扩范围/, 'a task never widens its own scope')
  })

  test('the runtime-rule boundary is stated and never claimed as a platform edit', () => {
    assert.ok(content.includes('运行时规则'), 'the skill names its own layer')
    assert.ok(content.includes('不修改宿主系统提示词'), 'the host-prompt boundary stays')
    assert.ok(content.includes('也不修改工具定义'), 'the tool-definition boundary stays')
    assert.ok(content.includes('systemPrompt.context'), 'the runtime layer is named precisely')
    assert.ok(content.includes('按需加载'), 'execution and child sessions load it on demand')
    assert.ok(content.includes('执行会话'), 'the execution session is named')

    const promises = [
      { rule: /(会|可以|将|能)(修改|改写)(?:宿主的?)?(系统提示词|工具定义)/, sample: '会修改宿主系统提示词' },
      { rule: /(会|可以|将|能)(修改|改写)(?:宿主的?)?(系统提示词|工具定义)/, sample: '可以改写工具定义' },
    ]
    for (const { rule, sample } of promises) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `no platform-layer promise: ${String(rule)}`)
    }
  })

  test('the retired declaration ritual, caps and jargon stay deleted', () => {
    const retired: { rule: RegExp; sample: string; why: string }[] = [
      { rule: /完成声明/, sample: '## 完成声明', why: 'the hand-written declaration is retired product behaviour' },
      {
        rule: /guard-claim-check\.mjs/,
        sample: 'node scripts/guard-claim-check.mjs --run-dir x --task T1',
        why: 'the claim checker is no longer part of the rule set',
      },
      { rule: /≤\s*\d*\s*KB/, sample: 'summary.md（≤ 4 KB 索引/摘要）', why: 'a byte cap on a note is retired' },
      { rule: /\b\d+(?:\.\d+)?\s*MB\b/, sample: '证据单文件硬上限 1.5 MB（判官 2 MB 上限）', why: 'an evidence byte ceiling is retired' },
      { rule: /固定\s*4\s*问/, sample: '每格固定 4 问反查', why: 'the fixed questionnaire is retired' },
      {
        rule: /(?:每轮)?固定输出\s*4\s*行|4\s*行仪表盘/,
        sample: '主会话每轮固定输出 4 行，4 行仪表盘',
        why: 'the fixed dashboard line count is retired',
      },
      { rule: /6000/, sample: '本规程 6000 字符预算', why: 'the character budget is retired' },
      {
        rule: /不超过[^。\n]{0,10}字|字数上限/,
        sample: '正文不超过 3200 字 / 字数上限 3200',
        why: 'an artificial character cap is retired',
      },
      { rule: /档位/, sample: '默认实用档（warn-only）档位分层', why: 'the tier jargon is retired' },
      { rule: /换气|呼吸/, sample: '每完成一个里程碑就换气、呼吸', why: 'the breathing metaphor is retired' },
      { rule: /\d+\s*行/, sample: '超过 800 行先跑 symbol-index、1500 行拆分', why: 'line-count caps belong to no rule of this skill' },
      { rule: /变异证据/, sample: '每个行为格都要给变异证据', why: 'the mutation-evidence demand is retired' },
      { rule: /需求判定表/, sample: '先写需求判定表当 oracle', why: 'the oracle-table demand is retired' },
      {
        rule: /六项|6 项不可变 Brief/,
        sample: '派发必须用 6 项不可变 Brief',
        why: 'the six-item brief template is retired',
      },
    ]
    for (const { rule, sample, why } of retired) {
      forbidden(rule, sample, why)
    }
  })

  test('a weakened discipline cannot come back', () => {
    // Same discipline as the retired-copy guard above: each matcher first proves
    // it recognizes the escape hatch, then the real body is asserted clean.
    const weakened: { rule: RegExp; sample: string }[] = [
      { rule: /可以(?:省略|跳过)审查/, sample: '里程碑可以省略审查' },
      { rule: /只跑一个例子测试即可/, sample: '只跑一个例子测试即可' },
      { rule: /(?:允许|可以|直接)把没验证的[^。\n]{0,8}说成完成/, sample: '允许把没验证的说成完成' },
      { rule: /(可以|可以不用)(?:列出)?未解决/, sample: '可以不用列出未解决点' },
      { rule: /凭记忆(?:判断|验收)/, sample: '凭记忆判断完成' },
      { rule: /子会话(?:自己)?写台账/, sample: '让子会话自己写台账' },
    ]
    for (const { rule, sample } of weakened) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a weakened discipline is back: ${String(rule)}`)
    }
  })

  test('the body names no concrete provider and sets no cap on read-only search', () => {
    const namedProviders = [
      { rule: /antigravity/i, sample: 'antigravity CLI 桥接型 provider' },
      { rule: /\bagy\b/i, sample: '派给 agy 子代理' },
    ]
    namedProviders.forEach(({ rule, sample }) => {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `named provider must stay out: ${String(rule)}`)
    })
    assert.ok(
      content.includes('对无工具 JSON 请求易返回空文本的 CLI 桥接型 provider'),
      'the provider criterion must be stated as a trait, not a name',
    )

    const searchCaps = [
      { rule: /(?:≤|<=|最多|至多|不超过|仅限)\s*\d+\s*次/, sample: '最多 3 次只读搜索' },
      { rule: /只读[^。；\n]{0,8}(?:最多|至多|不超过|仅限)\s*\d+\s*次/, sample: '只读搜索最多 3 次' },
    ]
    searchCaps.forEach(({ rule, sample }) => {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `read-only search stays uncapped: ${String(rule)}`)
    })
    assert.ok(content.includes('不限制次数'), 'read-only search is explicitly uncapped')
  })

  test('prefers Serena semantic navigation when available and falls back cleanly when absent', () => {
    assert.match(content, /Serena/, 'the optional Serena semantic path is named')
    assert.match(content, /若当前会话存在\s*Serena|存在\s*Serena[^。\n]{0,20}优先/, 'Serena is conditional on session availability')
    assert.match(content, /worktree/, 'isolated worktree activation is called out')
    assert.match(content, /引用扇出|扇出/, 'shared-symbol fan-out is part of the rule')
    assert.match(content, /不存在|未安装/, 'missing Serena is handled explicitly')
    assert.match(content, /回退|原有/, 'absent Serena falls back to the original path')
    forbidden(
      /必须安装\s*Serena|未安装\s*Serena[^。\n]{0,12}(?:阻断|报错|失败)/,
      '必须安装 Serena，未安装 Serena 直接报错',
      'Serena stays optional for third-party users and never blocks execution when absent',
    )
  })

  test('registers through an injected skills fiber and degrades silently', () => {
    const registered: { name: string; content: string }[] = []
    let dispose: (() => void) | undefined
    let disposed = false
    const ctx = {
      inject(deps: string[], callback: (c: unknown) => void) {
        assert.deepEqual(deps, ['skills'])
        callback({
          get(name: string) {
            if (name !== 'skills') return undefined
            return {
              register(skill: { name: string; content: string }) {
                registered.push(skill)
                return () => {
                  disposed = true
                }
              },
            }
          },
          effect(fn: () => () => void) {
            dispose = fn()
            return () => {}
          },
        })
      },
    }

    registerExecutionSkill(ctx as never)
    assert.equal(registered.length, 1)
    assert.equal(registered[0]?.name, EXECUTION_SKILL_NAME)
    assert.equal(typeof dispose, 'function')
    dispose?.()
    assert.equal(disposed, true)

    // Unloading and remounting the registry must re-register the same skill.
    disposed = false
    registerExecutionSkill(ctx as never)
    assert.equal(registered.length, 2)
    assert.equal(registered[1]?.name, EXECUTION_SKILL_NAME)

    // Missing service, a service without register, a hostile get, a duplicate
    // registration and a missing fiber all degrade silently.
    const degrade = (inject: (deps: string[], callback: (c: unknown) => void) => void) => {
      assert.doesNotThrow(() => registerExecutionSkill({ inject } as never))
    }
    degrade((_deps, callback) => {
      callback({ get() { return undefined }, effect() {} })
    })
    degrade((_deps, callback) => {
      callback({ get() { return {} }, effect() {} })
    })
    degrade((_deps, callback) => {
      callback({ get() { throw new Error('hostile registry') }, effect() {} })
    })
    degrade(() => {
      throw new Error('no fiber')
    })

    const seen = new Set<string>()
    const duplicateCtx = {
      inject(_deps: string[], callback: (c: unknown) => void) {
        callback({
          get() {
            return {
              register(skill: { name: string }) {
                if (seen.has(skill.name)) throw new Error('duplicate skill')
                seen.add(skill.name)
                return () => {
                  seen.delete(skill.name)
                }
              },
            }
          },
          effect(fn: () => () => void) {
            return fn()
          },
        })
      },
    }
    assert.doesNotThrow(() => registerExecutionSkill(duplicateCtx as never))
    assert.doesNotThrow(() => registerExecutionSkill(duplicateCtx as never))
  })
})

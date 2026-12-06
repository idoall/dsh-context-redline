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

describe('context redline execution skill (anti-drift)', () => {
  // One authoritative budget literal: every guard below reads this constant, so
  // a budget change is a single edit instead of a hunt for stray copies.
  const EXECUTION_SKILL_BUDGET = 6000

  /** Slice the body between two anchors; a missing anchor yields an empty slice. */
  const between = (from: string, to: string): string => {
    const start = EXECUTION_SKILL_CONTENT.indexOf(from)
    if (start < 0) return ''
    const end = EXECUTION_SKILL_CONTENT.indexOf(to, start + from.length)
    return end < 0 ? EXECUTION_SKILL_CONTENT.slice(start) : EXECUTION_SKILL_CONTENT.slice(start, end)
  }

  test('the registration is a runtime skill named for execution-stage anti-drift', () => {
    const skill = executionSkillRegistration()
    assert.equal(skill.name, EXECUTION_SKILL_NAME)
    assert.equal(skill.name, 'context-redline-execution')
    assert.equal(skill.source, 'runtime')
    assert.match(skill.name, /^[a-z][a-z0-9-]*$/)
    assert.equal(skill.description, EXECUTION_SKILL_DESCRIPTION)
    assert.equal(skill.whenToUse, EXECUTION_SKILL_WHEN_TO_USE)
    assert.equal(skill.content, EXECUTION_SKILL_CONTENT)
    assert.ok(skill.description.length > 20, 'the description must say when the skill applies')
    assert.ok(!/[\u4e00-\u9fff]/.test(skill.description), 'the description stays English')
    assert.ok(!/[\u4e00-\u9fff]/.test(skill.whenToUse), 'the whenToUse stays English')
    assert.match(skill.description, /execution/i)
    // The metadata is part of the contract: the body now carries M1–M10, so a
    // description that still advertises M1–M9 has drifted from what it mounts.
    assert.match(skill.description, /M1–M10/, 'the description must name the ten-clause grid')
    assert.match(skill.whenToUse, /long|multi-step|drift/i)
  })

  test('the body carries all ten M-grid clauses in order', () => {
    const headings = [
      'M1 大文件索引与闭合切片',
      'M2 有界写域',
      'M3 固定 4 问未覆盖反查',
      'M4 证据审查',
      'M5 多级派发防失真',
      'M6 磁盘真相',
      'M7 大文件治理',
      'M8 双视角审查',
      'M9 矩阵验收',
      'M10 机器快检与轮次仪表盘',
    ]
    headings.forEach((heading) => {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(heading), `missing ${heading}`)
    })
    for (let index = 1; index <= 10; index += 1) {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(`M${index}`), `missing M${index}`)
    }
    const positions = headings.map((heading) => EXECUTION_SKILL_CONTENT.indexOf(heading))
    assert.deepEqual(
      positions,
      [...positions].sort((left, right) => left - right),
      'M1–M10 must keep their grid order',
    )
  })

  test('the body carries every frozen anti-drift marker verbatim', () => {
    const markers = [
      'scripts/symbol-index.mjs',
      '800 行',
      '1500 行',
      '1–3 个文件',
      '400 行',
      '不限制只读',
      '4 问',
      '第二处实现',
      '幂等',
      '兼容路径',
      '6 项不可变 Brief',
      '嵌套深度',
      '上限 2',
      '审查永不转包',
      '磁盘',
      '60%',
      '新会话',
      '先抽 SSOT',
      '再拆薄路由',
      '拆分',
      '合同盲审',
      '实现视角',
      'systemPrompt.context',
      '需求判定表',
      '至少一正一反',
      '变异证据',
      '装饰',
      '无需矩阵',
      '纯文档',
      'truncated',
      '补读完',
      '未补读',
    ]
    markers.forEach((marker) => {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(marker), `missing ${marker}`)
    })

    const briefItems = [
      '禁止二次改写',
      '输入 / 输出 / 正反例',
      '真子集',
      '兄弟互斥',
      '禁止触碰清单',
      '关联 SSOT',
      '必跑机械探针',
      '固定 4 问反查回报',
    ]
    briefItems.forEach((item) => {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(item), `missing ${item}`)
    })
  })

  test('M9 makes the matrix an evidence contract, not an example-test slogan', () => {
    const m9 = EXECUTION_SKILL_CONTENT.split('## M9 矩阵验收')[1]?.split('## ')[0] ?? ''
    assert.ok(m9.length > 0, 'M9 must exist as its own clause')
    for (const clause of [
      '期望值不得从实现反推',
      '至少一正一反',
      '错误实现会变红',
      '只写单条',
      '例子测试不算验收',
      '故意改坏实现',
      '不变红的断言是装饰',
      '门控',
      '缺陷修复',
    ]) {
      assert.ok(m9.includes(clause), `M9 must carry ${clause}`)
    }
    // Mutation evidence is the negative half of the contract: the gate must let
    // a pure-docs task opt out with a reason, and never for a behaviour change.
    assert.match(m9, /变异证据/, 'mutation evidence is mandatory')
    assert.match(m9, /无需矩阵/, 'the gate must allow a reasoned opt-out')
    assert.match(m9, /行为变更[^。\n]{0,40}必须/, 'a behaviour change can never opt out')
  })

  test('M10 runs the machine checks before a claim and fixes the four-line dashboard', () => {
    const m10 = EXECUTION_SKILL_CONTENT.split('## M10 机器快检与轮次仪表盘')[1]?.split('\n## ')[0] ?? ''
    assert.ok(m10.length > 0, 'M10 must exist as its own clause')
    for (const marker of ['guard-claim-check.mjs', 'doc-drift-scan.mjs', '--run-dir', '--task', '退出码 0', '--json', '零写入', '必选门禁']) {
      assert.ok(m10.includes(marker), `M10 must carry ${marker}`)
    }
    // The dashboard is exactly four named lines, in this order; a prose summary
    // is not a dashboard.
    const lines = ['本轮完成', '距目标差距', '当前卡点', '关键证据路径']
    const positions = lines.map((label) => {
      assert.ok(m10.includes(label), `the dashboard must carry ${label}`)
      return m10.indexOf(label)
    })
    assert.deepEqual(positions, [...positions].sort((left, right) => left - right), 'the four lines keep their order')
    assert.match(m10, /门禁矩阵/, 'the gap line is quantified by the gate matrix')
    assert.match(m10, /无矩阵/, 'a run without gates says so instead of inventing a number')
    assert.match(m10, /4 行/, 'the output is fixed at four lines')
    // Negative: the old "prose summary" shortcut cannot come back.
    const retired = /(?:四行|4 行)[^。\n]{0,20}(?:可省|可以省略|可选)/
    assert.ok(retired.test('4 行可以省略'), 'the matcher must recognize the retired shortcut')
    assert.ok(!retired.test(m10), 'the dashboard is mandatory, not optional')
  })

  test('a weakened matrix contract cannot come back', () => {
    // Each matcher first proves it recognizes the copy it forbids, then the body
    // is asserted clean. Without this, a future edit could keep every positive
    // marker while adding an escape hatch ("behaviour changes may skip it") and
    // stay green.
    const retired: { rule: RegExp; sample: string }[] = [
      { rule: /只跑一个例子测试即可/, sample: '只跑一个例子测试即可' },
      { rule: /矩阵(?:验收)?(?:可以|可)?(?:省略|跳过|不做)/, sample: '矩阵验收可以省略' },
      { rule: /行为变更[^。\n]{0,20}(?:可|可以|允许)[^。\n]{0,4}(?:不|免|跳过|省略)/, sample: '行为变更可以豁免矩阵' },
      { rule: /不需要变异证据/, sample: '不需要变异证据' },
      { rule: /期望值(?:可以|可)从实现反推/, sample: '期望值可以从实现反推' },
      {
        rule: /(?:读到|遇到)[^。\n]{0,20}(?:截断|truncated)[^。\n]{0,12}直接(?:修改|编辑|下结论)/,
        sample: '读到 truncated 标记直接修改',
      },
    ]
    for (const { rule, sample } of retired) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(EXECUTION_SKILL_CONTENT), `a weakened matrix contract is back: ${String(rule)}`)
    }
  })

  test('the runtime-rule boundary is stated and never claimed as a platform edit', () => {
    assert.ok(EXECUTION_SKILL_CONTENT.includes('运行时规则'), 'the skill names its own layer')
    assert.ok(EXECUTION_SKILL_CONTENT.includes('不修改宿主系统提示词'), 'the host-prompt boundary stays')
    assert.ok(EXECUTION_SKILL_CONTENT.includes('也不修改工具定义'), 'the tool-definition boundary stays')
    assert.ok(EXECUTION_SKILL_CONTENT.includes('按需加载'), 'execution and child sessions load it on demand')
    assert.ok(EXECUTION_SKILL_CONTENT.includes('执行会话'), 'the execution session is named')

    const promises = [
      { rule: /(会|可以|将|能)(修改|改写)(?:宿主的?)?(系统提示词|工具定义)/, sample: '会修改宿主系统提示词' },
      { rule: /(会|可以|将|能)(修改|改写)(?:宿主的?)?(系统提示词|工具定义)/, sample: '可以改写工具定义' },
    ]
    promises.forEach(({ rule, sample }) => {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(EXECUTION_SKILL_CONTENT), `no platform-layer promise: ${String(rule)}`)
    })
  })

  test('the body names no concrete provider and sets no cap on read-only search', () => {
    const namedProviders = [
      { rule: /antigravity/i, sample: 'antigravity CLI 桥接型 provider' },
      { rule: /\bagy\b/i, sample: '派给 agy 子代理' },
    ]
    namedProviders.forEach(({ rule, sample }) => {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(EXECUTION_SKILL_CONTENT), `named provider must stay out: ${String(rule)}`)
    })
    assert.ok(
      EXECUTION_SKILL_CONTENT.includes('对无工具 JSON 请求易返回空文本的 CLI 桥接型 provider'),
      'the provider criterion must be stated as a trait, not a name',
    )

    const searchCaps = [
      { rule: /(?:≤|<=|最多|至多|不超过|仅限)\s*\d+\s*次/, sample: '最多 3 次只读搜索' },
      { rule: /只读[^。；\n]{0,8}(?:最多|至多|不超过|仅限)\s*\d+\s*次/, sample: '只读搜索最多 3 次' },
    ]
    searchCaps.forEach(({ rule, sample }) => {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(EXECUTION_SKILL_CONTENT), `read-only search stays uncapped: ${String(rule)}`)
    })
    assert.ok(EXECUTION_SKILL_CONTENT.includes('不限制次数'), 'read-only search is explicitly uncapped')
  })

  test('the body stays inside the 6000-character budget', () => {
    const length = EXECUTION_SKILL_CONTENT.length
    assert.ok(
      length <= EXECUTION_SKILL_BUDGET,
      `EXECUTION_SKILL_CONTENT is ${length} chars, over the ${EXECUTION_SKILL_BUDGET} budget by ${length - EXECUTION_SKILL_BUDGET}`,
    )
    assert.ok(length > 1200, `EXECUTION_SKILL_CONTENT is only ${length} chars; the nine clauses cannot be that thin`)
  })

  test('the body splits delivery into the three domains and names each write owner', () => {
    const domainA = between('域 A', '域 B')
    const domainB = between('域 B', '域 C')
    const domainC = between('域 C', '子会话不写任何台账')
    assert.ok(domainA.length > 0, 'domain A must be its own clause')
    assert.ok(domainB.length > 0, 'domain B must be its own clause')
    assert.ok(domainC.length > 0, 'domain C must be its own clause')

    // 域 A: in-repo business and persistent evidence, inside scope, never
    // ignored, kept by the merge.
    for (const marker of ['src/', 'tests/', 'docs/<topic>/', 'evidence/<topic>/<taskId>/']) {
      assert.ok(domainA.includes(marker), `domain A must name ${marker}`)
    }
    for (const marker of ['scope', '.gitignore', '合并']) {
      assert.ok(domainA.includes(marker), `domain A must bind ${marker}`)
    }

    // 域 B: the supervision ledger — plugin and main session only, reached
    // through the dynamic anchor, never merged with git.
    for (const marker of ['${runDir}', '不随 git 合并', '动态锚点', 'plugin-data', 'legacy-docs', '主会话']) {
      assert.ok(domainB.includes(marker), `domain B must state ${marker}`)
    }

    // 域 C: a cross-repo reference is absolute, read-only and outside this repo.
    for (const marker of ['绝对路径', '只读', '不进本仓', 'scope']) {
      assert.ok(domainC.includes(marker), `domain C must state ${marker}`)
    }

    // The ledger stays off-limits for a sub-session, whichever field it is.
    const ledgerRule = EXECUTION_SKILL_CONTENT.slice(EXECUTION_SKILL_CONTENT.indexOf('子会话不写任何台账'))
    for (const marker of ['tasks.json', 'state.jsonl', 'TASKS.md', 'run.json', 'notes.md', 'review/', 'requests/']) {
      assert.ok(ledgerRule.includes(marker), `the ledger ban must name ${marker}`)
    }
    assert.ok(ledgerRule.includes('由主会话'), 'the ledger ban must hand the write back to the main session')
  })

  test('the body caps one evidence file at 1.5 MB and forbids raw over-limit handover', () => {
    const body = EXECUTION_SKILL_CONTENT
    assert.ok(body.includes('1.5 MB'), 'the single evidence file cap is 1.5 MB')
    assert.ok(body.includes('2 MB'), 'the cap is justified by the judge 2 MB file limit')
    assert.ok(body.includes('summary.md'), 'an over-limit file keeps a summary.md index')
    assert.match(body, /≤\s*4\s*KB/, 'the summary stays at or below 4 KB')
    assert.ok(body.includes('*.part1.txt'), 'the split names part1')
    assert.ok(body.includes('*.part2.txt'), 'the split names part2')
    assert.ok(body.includes('按模块拆分'), 'module-wise splitting is the alternative')
    assert.ok(body.includes('判官'), 'the judge is the reason for the cap')
  })

  test('the body fixes the cold-start three-step recovery order', () => {
    const recovery = EXECUTION_SKILL_CONTENT.slice(EXECUTION_SKILL_CONTENT.indexOf('固定三步'))
    assert.ok(recovery.length > 0, 'the recovery clause must exist')
    const steps = [
      '${runDir}/tasks.json',
      'docs/<topic>/index.md',
      '${runDir}/tasks/<taskId>/notes.md',
      'evidence/<topic>/<taskId>/summary.md',
    ]
    const positions = steps.map((step) => {
      assert.ok(recovery.includes(step), `recovery step missing ${step}`)
      return recovery.indexOf(step)
    })
    assert.deepEqual(
      positions,
      [...positions].sort((left, right) => left - right),
      'recovery reads the ledger, then the topic index, then the task notes and evidence',
    )
    assert.ok(recovery.includes('按不存在继续'), 'an absent index is a recorded absence, not a stop')
    assert.ok(recovery.includes('禁止凭记忆猜路径'), 'recovery forbids guessing paths from memory')
  })

  test('the body separates per-round review files from the plugin milestone files', () => {
    const body = EXECUTION_SKILL_CONTENT
    assert.ok(body.includes('review/<taskId>-review-r<n>.md'), 'the main session writes one review per round')
    assert.ok(body.includes('round-<n>.md'), 'the plugin milestone files are named')
    assert.ok(body.includes('requests/scope-<taskId>-<n>.json'), 'a scope change is requested by the main session')
    assert.ok(body.includes('evidence/<topic>/final-regression/'), 'the closing scan lives in domain A')
    assert.match(body, /不覆盖/, 'a later round never overwrites an earlier review')
    assert.match(body, /单层/, 'review files stay flat, with no subdirectory')
  })

  test('retired layout shortcuts cannot come back (self-check then body clean)', () => {
    // Same discipline as the matrix guard above: each matcher first proves it
    // recognizes the copy it forbids, then the real body is asserted clean.
    const retired: { rule: RegExp; sample: string }[] = [
      {
        rule: /(?:所有轮次|各轮|每轮)[^。\n]{0,8}(?:评审|审查)[^。\n]{0,10}(?:拼(?:成|进)?|合并(?:成|进)?|写(?:进|成|入)?)[^。\n]{0,8}同一(?:个)?文件/,
        sample: '把所有轮次评审拼成同一文件',
      },
      {
        rule: /子会话[^。\n]{0,10}(?:直接|自行|自己)[^。\n]{0,8}(?:写|创建|新增|落盘)[^。\n]{0,12}requests\//,
        sample: '子会话直接写 requests/scope-T1-1.json',
      },
      {
        rule: /(?:超过?|>|超)\s*2\s*MB[^。\n]{0,12}(?:直接|原样)[^。\n]{0,6}(?:交给|递给|给)[^。\n]{0,4}判官/,
        sample: '超 2 MB 单个日志直接给判官',
      },
      {
        rule: /(?:硬编码|写死)[^。\n]{0,10}docs\/guard/,
        sample: '硬编码 docs/guard/<runId> 作为台账路径',
      },
      {
        rule: /docs\/guard\/<runId>[^。\n]{0,10}(?:作为|当作|为准|即可|就行)/,
        sample: 'docs/guard/<runId> 作为台账目录',
      },
    ]
    for (const { rule, sample } of retired) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(EXECUTION_SKILL_CONTENT), `a retired layout shortcut is back: ${String(rule)}`)
    }

    // ⑤ The budget itself is a guard: the new clauses may not buy green by
    // blowing the character budget.
    assert.ok(
      EXECUTION_SKILL_CONTENT.length <= EXECUTION_SKILL_BUDGET,
      `EXECUTION_SKILL_CONTENT is ${EXECUTION_SKILL_CONTENT.length} chars, over the ${EXECUTION_SKILL_BUDGET} budget`,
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

  test('M8/M9 anchor execution on user end-to-end needs and full state/cross-layer matrices', () => {
    for (const marker of [
      '用户端到端需求',
      '严禁为了过测试而测试',
      '全状态 × UI/行为矩阵',
      '跨层参数端到端追踪',
      '契约字面一致',
      '同屏多实例隔离',
      '写入 → 修改 → 清空',
    ]) {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(marker), `missing anti-drift matrix marker: ${marker}`)
    }
  })
})

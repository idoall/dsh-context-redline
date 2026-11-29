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
    assert.match(skill.whenToUse, /long|multi-step|drift/i)
  })

  test('the body carries all eight M-grid clauses in order', () => {
    const headings = [
      'M1 大文件索引与闭合切片',
      'M2 有界写域',
      'M3 固定 4 问未覆盖反查',
      'M4 证据审查',
      'M5 多级派发防失真',
      'M6 磁盘真相',
      'M7 大文件治理',
      'M8 双视角审查',
    ]
    headings.forEach((heading) => {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(heading), `missing ${heading}`)
    })
    for (let index = 1; index <= 8; index += 1) {
      assert.ok(EXECUTION_SKILL_CONTENT.includes(`M${index}`), `missing M${index}`)
    }
    const positions = headings.map((heading) => EXECUTION_SKILL_CONTENT.indexOf(heading))
    assert.deepEqual(
      positions,
      [...positions].sort((left, right) => left - right),
      'M1–M8 must keep their grid order',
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
    assert.ok(length <= 6000, `EXECUTION_SKILL_CONTENT is ${length} chars, over the 6000 budget by ${length - 6000}`)
    assert.ok(length > 1200, `EXECUTION_SKILL_CONTENT is only ${length} chars; the eight clauses cannot be that thin`)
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

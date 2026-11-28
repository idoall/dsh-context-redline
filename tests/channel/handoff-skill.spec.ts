import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  HANDOFF_SKILL_CONTENT,
  HANDOFF_SKILL_NAME,
  handoffSkillRegistration,
  registerHandoffSkill,
} from '../../src/host/handoff-skill'

describe('context handoff skill (0.9.4)', () => {
  test('the registration is kebab-case and pins the four copy-paste blocks', () => {
    const skill = handoffSkillRegistration()
    assert.equal(skill.name, HANDOFF_SKILL_NAME)
    assert.equal(skill.source, 'runtime')
    assert.match(skill.name, /^[a-z][a-z0-9-]*$/)
    assert.ok(skill.description.length > 20)
    for (const label of ['首条任务', '目标', '验收标准', '执行纪律']) {
      assert.ok(skill.content.includes(label), `missing ${label}`)
    }
    for (const marker of ['情况 A', '情况 B', '每轮运行时规则', '最终发送全文', '有头 UAT', '主会话不直接开发', '子会话或团队成员', '先拆任务', '不得把所有工作合成一个连续任务', '不得自己连续做多个任务', '即使我说“过程中不用确认”', '任务清单', 'T1 |', '离开这段对话也能判', '不要编造 provider/model 名称', '直接继续下一个', '不逐任务等用户批准', '用户逐任务批准', '这四种情况', '### 督导运行（可选 · 要勾选就先贴这一段）', '任务ID | 标题 | 验收（分号分隔）| scope', 'scope 必填', '不会自动合回', '不经过 shell', '没有「只看不改」的档位', '选项建议', '对话执行模型：保持默认', '独立评估模型：跟随主会话', '执行回退模型：不设置回退', '评估回退模型：不设置回退', '启用视觉取证：不勾选', '严格模式：建议勾选 / 建议不勾选', '独立 worktree：建议勾选 / 建议不勾选', '推理等级', '把子代理留在自己的 CLI', '派给 agy 子代理', '跨 provider', '确定性否决', '不设置回退」「不勾选」也是结论', '独立 worktree：建议勾选 / 建议不勾选', '必须明确给出七项选项建议与理由', '直接输出在当前聊天回复', '禁止把完整版写入外部文件', '不要为了交接卡调用', '工作区一致', '先切到', '编号不冲突', '运行目录', '探针会在这个目录里执行', '另一个仓库']) {
      assert.ok(skill.content.includes(marker), `missing ${marker}`)
    }
    assert.ok(HANDOFF_SKILL_CONTENT.includes('主会话对照验收审查通过一个任务后**直接继续下一个**'))
    assert.ok(!skill.content.includes('### 目标守卫'), 'legacy Goal Guard section is retired')
    assert.ok(!/Goal Guard/.test(skill.description), 'legacy Goal Guard removed from description')
    assert.ok(!/Goal Guard/.test(skill.whenToUse), 'legacy Goal Guard removed from whenToUse')
    assert.match(skill.description, /supervised-run/)
    assert.match(skill.whenToUse, /supervised run/)
    assert.ok(!skill.content.includes('只在用户要启用'), 'the supervisor block is always offered, the user decides')
    assert.ok(skill.content.includes('让用户自己决定要不要勾选'))
    assert.ok(!skill.content.includes('用户明确“通过”后才进入下一个'), 'no per-task user approval gate')
    assert.ok(skill.content.includes('判不了就改成命令 / 文件 / 可观察结果'))
    assert.ok(!skill.content.includes('```text\n任务表'), 'task table header must stay outside the copyable code block')
    assert.ok(!skill.content.includes('```text\n探针'), 'probe header must stay outside the copyable code block')
    assert.ok(skill.content.includes('代码块内不要放标题行'))
    assert.ok(skill.content.includes('第 5 列') || skill.content.includes('依赖'))
    assert.ok(skill.content.includes('立刻结束本回合'))
    assert.ok(skill.content.includes('只能由主会话审查'))
    assert.ok(skill.content.includes('禁止让子会话代写'))
    assert.ok(skill.content.length < 7600)
  })

  test('v4 documents the L0/L1/L2 guard tiers and where each one is written', () => {
    const content = HANDOFF_SKILL_CONTENT
    for (const label of ['L0 纯净新会话', 'L1 规则 + Side-Eval 护航', 'L2 全托管督导运行']) {
      assert.ok(content.includes(label), `missing tier label ${label}`)
    }
    for (const wire of ["'none'", "'side-eval'", "'supervised'"]) {
      assert.ok(content.includes(wire), `missing wire tier ${wire}`)
    }
    assert.match(content, /L1 是带规则长任务的默认推荐/)
    assert.ok(content.includes('新建带规则的对话'), 'L1 must name where the rule fields are written')
    assert.ok(content.includes('开启普通新会话'), 'the migration entry point must be named')
    assert.match(content, /L2[\s\S]{0,240}运行参数/, 'L2 must demand run parameters')
    assert.match(content, /\*\*必须给运行参数\*\*/)
    assert.ok(content.includes('正交'), 'the tier choice is orthogonal to whether context is migrated')
    assert.ok(content.includes('默认按 L1 写'), 'the card body defaults to L1')
  })

  test('v4 documents bounded structured claims, deterministic probe templates and guard.preflight', () => {
    const content = HANDOFF_SKILL_CONTENT
    assert.ok(content.includes('4 KB'), 'the declaration carries a 4 KB ceiling')
    assert.ok(content.includes('claim.json'), 'the plugin derives claim.json from the declaration')
    assert.ok(content.includes('attempts'), 'retired attempts live in the ledger, not notes.md')
    assert.ok(content.includes('禁止把万字日志'), 'megabyte logs must not be pasted into notes.md')
    assert.ok(content.includes('证据指针'), 'a claim points at evidence instead of quoting it')
    for (const template of ['pnpm exec tsc --noEmit', 'pnpm exec oxlint', 'pnpm exec vitest run', 'node scripts/']) {
      assert.ok(content.includes(template), `missing deterministic probe template ${template}`)
    }
    assert.ok(content.includes('逐 token'), 'probe arguments are passed token by token')
    assert.ok(content.includes('guard.preflight'), 'guard.preflight must be named')
    for (const check of ['探活', 'scope', '视觉']) {
      assert.ok(content.includes(check), `preflight must cover ${check}`)
    }
    assert.ok(content.includes('红灯默认不发出'), 'a red light must not launch by default')
  })

  test('retired v3 failure-mode copy cannot come back and the runtime-rule boundary holds', () => {
    const content = HANDOFF_SKILL_CONTENT
    // The matchers must catch the exact legacy copy before their absence is claimed.
    const retired: { rule: RegExp; sample: string }[] = [
      { rule: /阻塞补丁/, sample: '阻塞补丁' },
      { rule: /blocked\s*patch/i, sample: 'Blocked Patch' },
      { rule: /blocked-[\w.-]*\.patch/i, sample: 'blocked-u07.patch' },
      { rule: /前\s*800/, sample: '把证据搬到文件前 800 字节' },
      { rule: /move\s+evidence/i, sample: 'move evidence into the repo' },
      { rule: /复制小文档/, sample: '复制小文档让判官看见' },
    ]
    for (const { rule, sample } of retired) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `retired v3 copy is back: ${String(rule)}`)
    }

    // The skill is a runtime rule only; it never claims to edit platform layers.
    assert.ok(content.includes('不修改宿主系统提示词'), 'the host-prompt boundary sentence must stay')
    assert.ok(content.includes('也不修改工具定义'), 'the tool-definition boundary sentence must stay')
    assert.ok(content.includes('systemPrompt.context'), 'the runtime-rule layer is named')
    assert.ok(!/(会|可以|将)(修改|改写)(宿主的)?(系统提示词|工具定义)/.test(content), 'no promise to edit host prompt or tool definitions')

    // The card still carries every mandatory section.
    for (const section of ['首条任务', '目标', '验收标准', '执行纪律', '任务表', '探针', '选项建议', '独立评估模型', '评估回退模型', '对话执行模型', '执行回退模型', '启用视觉取证', '严格模式', '独立 worktree']) {
      assert.ok(content.includes(section), `missing mandatory section ${section}`)
    }
    assert.ok(content.length < 7600, 'the skill stays bounded')
  })

  test('registers on the skills service through an injected fiber and never throws when absent', () => {
    const registered: unknown[] = []
    let disposed = false
    let dispose: (() => void) | undefined
    const fake = {
      inject(_deps: string[], callback: (c: unknown) => void) {
        callback({
          get(name: string) { return name === 'skills' ? { register(skill: unknown) { registered.push(skill); return () => { disposed = true } } } : undefined },
          effect(fn: () => () => void) { dispose = fn() },
        })
      },
    }
    registerHandoffSkill(fake as never)
    assert.equal(registered.length, 1)
    assert.equal((registered[0] as { name: string }).name, HANDOFF_SKILL_NAME)
    assert.equal(typeof dispose, 'function')
    dispose?.()
    assert.equal(disposed, true)

    assert.doesNotThrow(() => registerHandoffSkill({ inject(_deps: string[], callback: (c: unknown) => void) {
      callback({ get() { return undefined }, effect() {} })
    } } as never))
  })
})

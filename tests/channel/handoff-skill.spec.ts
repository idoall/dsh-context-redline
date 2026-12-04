/**
 * `docs/23` §1.3 / §2.2 / §4.6: the handoff card is a runtime skill whose body
 * lives in `systemPrompt.context`. It must describe the single DSH worktree
 * pool, the base-branch choice and the human-confirmed merge, and it must never
 * name a concrete provider or present `.guard/worktrees` as the default
 * location. Every assertion below is written against that requirement, not
 * against the current prose: each one goes red when the corresponding promise
 * disappears or is weakened.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'vitest'
import {
  HANDOFF_SKILL_CONTENT,
  HANDOFF_SKILL_NAME,
  handoffSkillRegistration,
  registerHandoffSkill,
} from '../../src/host/handoff-skill'

const content = HANDOFF_SKILL_CONTENT

/** Slice one fenced `text` block out of the card body by its parent section. */
function templateOf(body: string, heading: string): string {
  const section = body.split(heading)[1]?.split('```text')[1]?.split('```')[0]
  assert.ok(section !== undefined && section.length > 0, `missing ${heading} template`)
  return section
}

describe('context handoff skill (v4.1)', () => {
  test('the registration is kebab-case and pins the four copy-paste fields', () => {
    const skill = handoffSkillRegistration()
    assert.equal(skill.name, HANDOFF_SKILL_NAME)
    assert.equal(skill.name, 'context-redline-handoff', 'the public skill name is a contract, not a renameable constant')
    assert.equal(skill.source, 'runtime')
    assert.match(skill.name, /^[a-z][a-z0-9-]*$/)
    assert.ok(skill.description.length > 20)
    for (const label of ['首条任务', '目标', '验收标准', '执行纪律']) {
      assert.ok(skill.content.includes(label), `missing ${label}`)
    }
    for (const marker of [
      '情况 A',
      '情况 B',
      '每轮运行时规则',
      '最终发送全文',
      '直接输出在当前聊天回复',
      '禁止把完整版写入外部文件',
      '不要为了交接卡调用',
      '工作区一致',
      '先切到',
      '编号不冲突',
      '任务清单',
      '主会话不直接开发',
      '子会话或团队成员',
      '先拆任务',
      '不得把所有工作合成一个连续任务',
      '不得自己连续做多个任务',
      '即使我说“过程中不用确认”',
      '有头 UAT',
      '离开这段对话也能判',
      '判不了就改成命令 / 文件 / 可观察结果',
      '用户逐任务批准',
      '不逐任务等用户批准',
      '这四种情况',
    ]) {
      assert.ok(skill.content.includes(marker), `missing ${marker}`)
    }
    // Review, not per-task user approval: passing one task continues immediately.
    assert.ok(
      skill.content.includes('主会话对照验收审查通过一个任务后**直接继续下一个**'),
      'a passed task continues without asking the user again',
    )
    assert.ok(!skill.content.includes('### 目标守卫'), 'legacy Goal Guard section is retired')
    assert.ok(!/Goal Guard/.test(skill.description), 'legacy Goal Guard removed from description')
    assert.ok(!/Goal Guard/.test(skill.whenToUse), 'legacy Goal Guard removed from whenToUse')
    assert.match(skill.description, /supervised-run/)
    assert.match(skill.whenToUse, /supervised run/)
    assert.ok(skill.content.length <= 8400, 'the governance budget is 8400 characters')
  })

  test('v4 documents the tiers and keeps L2 as the only product path', () => {
    for (const label of ['L0 纯净新会话', 'L1 规则 + Side-Eval 护航', 'L2 全托管督导运行']) {
      assert.ok(content.includes(label), `missing tier label ${label}`)
    }
    for (const wire of ["'none'", "'side-eval'", "'supervised'"]) {
      assert.ok(content.includes(wire), `missing wire tier ${wire}`)
    }
    // One product path: the human states a goal, the card is L2-shaped, the run
    // launches, and the merge is confirmed by a human.
    assert.match(content, /\*\*唯一产品路径\*\*/, 'L2 is the single product path')
    assert.ok(content.includes('人给目标 → 出卡 → 发车 → 合并确认'), 'the single path is stated end to end')
    assert.match(content, /\*\*必须给运行参数\*\*/, 'L2 must demand run parameters')
    assert.match(content, /L2[\s\S]{0,240}运行参数/, 'the run parameters belong to L2')
    // L0 survives, but only for one-off work, short tasks and pure migration.
    assert.match(content, /L0[\s\S]{0,200}一次性/, 'L0 is scoped to one-off work')
    assert.match(content, /L0[\s\S]{0,200}短任务/, 'L0 keeps short tasks')
    assert.ok(content.includes('纯迁移'), 'L0 keeps the pure-migration role')
    assert.ok(content.includes('开启普通新会话'), 'the migration entry point must be named')
    // L1 is compatibility only: old cards stay readable, but it is never the
    // recommendation again.
    assert.ok(content.includes('L1 仅为历史兼容保留，不再推荐'), 'L1 is compatibility-only, never the default')
    assert.ok(content.includes('新建带规则的对话'), 'the rule-field dialog is still named')
    assert.ok(content.includes('正交'), 'the tier choice is orthogonal to whether context is migrated')
    assert.ok(content.includes('正文默认按 L2 写'), 'the card body defaults to L2')
    // The retired recommendation must never come back in any paraphrase. Each
    // matcher first proves it recognizes the copy it forbids.
    const retiredDefaults: { rule: RegExp; sample: string }[] = [
      { rule: /L1 是带规则长任务的默认推荐/, sample: 'L1 是带规则长任务的默认推荐' },
      { rule: /正文默认按 L1 写/, sample: '正文默认按 L1 写' },
      { rule: /默认[^。\n]{0,12}L1/, sample: '迁移流程默认按 L1 写' },
      { rule: /L1（规则护航的长任务）/, sample: '推荐：情况 A + L1（规则护航的长任务）' },
    ]
    for (const { rule, sample } of retiredDefaults) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a retired L1 default is back: ${String(rule)}`)
    }
    // Character budgets (docs/23 §2.2-4): 8400 governance, 7600 target. Both
    // read the live constant above, so neither can rot into decoration.
    assert.ok(content.length <= 8400, 'the governance budget is 8400 characters')
    assert.ok(content.length <= 7600, 'the review target is 7600 characters')
  })

  test('v4.1 documents the single DSH worktree pool and the base branch', () => {
    // Single pool: the host service creates the tree inside the shared pool and
    // no `.guard/worktrees` directory is created for it.
    for (const marker of ['worktrees.create', '.agents/worktrees', '共享', '池', 'dshHome', '零新建']) {
      assert.ok(content.includes(marker), `missing worktree-pool marker ${marker}`)
    }
    assert.match(
      content,
      /`worktrees` 服务[\s\S]{0,80}`worktrees\.create`/,
      'the host worktrees service is the documented creation path',
    )
    // Base branch: the choice comes from guard.repo.localBranches and defaults
    // to the current branch / HEAD, so a tree cannot open from the wrong base.
    for (const marker of ['worktreeFrom', 'guard.repo.localBranches', '基础分支', 'HEAD']) {
      assert.ok(content.includes(marker), `missing base-branch marker ${marker}`)
    }
    assert.match(content, /默认当前分支/, 'the base branch defaults to the current branch')
  })

  test('v4.1 documents the human-confirmed merge and never an automatic one', () => {
    for (const marker of [
      '任务已完成 · 合并确认',
      'guard.merge.preview',
      '二次确认',
      '仅复制合并命令',
      'canMerge === true',
      '取消零写入',
      'worktreeMissing',
      '必须人工确认',
      '不会自动合回',
    ]) {
      assert.ok(content.includes(marker), `missing merge-confirmation marker ${marker}`)
    }
    assert.match(content, /L2 全部任务 `DONE` 且 `completed` 后/, 'the merge area is offered only after a completed run')
    assert.ok(content.includes('L1 卡**绝不**渲染合并区'), 'L1 never renders the merge area')
    // The declaration the confirmation dialog carries: local only, no push/tag.
    assert.match(content, /不会 `git push`/, 'the card promises no push')
    assert.match(content, /不会打 `tag`/, 'the card promises no tag')
    assert.match(content, /仅本地 `--no-ff` 合并/, 'the merge is local --no-ff only')
  })

  test('the 执行纪律 template carries disk truth, the requirement-table matrix, L0 drift self-check and index-first reading', () => {
    const template = templateOf(content, '### 执行纪律')
    for (const clause of ['以磁盘为准', '需求判定表', '行为格', '矩阵', '每格正反例', '变异证据', '对照 L0', '漂移自检', '先索引', '再切片']) {
      assert.ok(template.includes(clause), `the 执行纪律 template must carry ${clause}`)
    }
    // Both card shapes must agree: the migration anchor carries the same bars.
    const anchor = templateOf(content, '### 锚点（可选）')
    for (const clause of ['以磁盘为准', '需求判定表', '行为格', '每格正反例', '变异证据', '对照 L0', '漂移自检', '先索引']) {
      assert.ok(anchor.includes(clause), `the 情况 A anchor must carry ${clause}`)
    }
    // A noun alone is decoration: the matrix must ship its evidence contract
    // (per-cell positive/negative cases + mutation evidence) in BOTH shapes.
    // Regressing to the old bare `按行为格矩阵验收；` phrase must go red here.
    const contract = /按需求判定表的行为格矩阵验收（每格正反例\+变异证据）/
    for (const [shape, body] of [['执行纪律', template], ['情况 A 锚点', anchor]] as const) {
      assert.match(body, contract, `${shape} must state what makes the matrix more than an example test`)
      // The prose outside the fenced block is never copied: the load
      // instruction must travel WITH the field, or the execution session never
      // learns that M1–M9 exists at all.
      assert.ok(
        body.includes('按需加载 context-redline-execution'),
        `${shape} must carry the on-demand load instruction for the execution skill`,
      )
    }
  })

  test('the card points execution sessions at the full M1–M9 protocol instead of restating it', () => {
    for (const marker of ['context-redline-execution', '按需加载', '执行会话', '子会话', 'M1–M9', '矩阵验收']) {
      assert.ok(content.includes(marker), `missing execution-skill pointer ${marker}`)
    }
    assert.match(
      content,
      /按需加载 `context-redline-execution` 技能/,
      'the pointer names the execution skill exactly and says when to load it',
    )
    // The old pointer listed the matrix before the double review (M9 before
    // M8). The list is gone, but the misordered spelling must not come back.
    assert.ok(
      !/大文件治理、矩阵验收、双视角审查/.test(content),
      'the pointer must not list M9 before M8 again',
    )
  })

  test('the card has an output-overflow fallback that never drops content', () => {
    assert.ok(content.includes('一次输出放不下时'), 'the fallback is named')
    assert.match(content, /先完整输出四字段代码块[\s\S]{0,20}待续/)
    assert.match(content, /等用户回复继续后再补/)
    assert.match(content, /禁止省略或只给链接/)
  })

  test('the supervised-run package keeps its table, probes, bounded claims and preflight', () => {
    for (const marker of [
      '### 督导运行（本卡默认档位 · 每次都贴这一段）',
      '每次都给这一段：新建带规则的对话恒为 L2，迁移弹窗选 L2 时同样适用',
      '没有「只看不改」的档位',
      '选项建议',
      '任务ID | 标题 | 验收（分号分隔）| scope',
      'scope 必填',
      '第 5 列',
      '立刻结束本回合',
      '只能由主会话审查',
      '禁止让子会话代写',
      '4 KB',
      'claim.json',
      'attempts',
      '禁止把万字日志',
      '证据指针',
      '不经过 shell',
      '逐 token',
      'guard.preflight',
      '红灯默认不发出',
      '对话执行模型：保持默认',
      '独立评估模型：跟随主会话',
      '执行回退模型：不设置回退',
      '评估回退模型：不设置回退',
      '启用视觉取证：不勾选',
      '严格模式：建议勾选 / 建议不勾选',
      '独立 worktree：建议勾选 / 建议不勾选',
      '推理等级',
      '跨 provider',
      '确定性否决',
      '不设置回退」「不勾选」也是结论',
      '必须明确给出七项选项建议与理由',
      '探针会在这个目录里执行',
      '运行目录',
      '另一个仓库',
    ]) {
      assert.ok(content.includes(marker), `missing ${marker}`)
    }
    // The dialog is always L2 now, so the retired checkbox copy must be gone.
    // Each matcher first proves it recognizes the copy it forbids.
    const retiredCheckboxCopy: { rule: RegExp; sample: string }[] = [
      { rule: /要勾选就先贴/, sample: '### 督导运行（可选 · 要勾选就先贴这一段）' },
      { rule: /决定要不要勾选/, sample: '让用户自己决定要不要勾选；不勾选就直接忽略' },
    ]
    for (const { rule, sample } of retiredCheckboxCopy) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `retired checkbox copy is back: ${String(rule)}`)
    }
    assert.ok(!content.includes('只在用户要启用'), 'the supervisor block is always offered, the user decides')
    assert.ok(!content.includes('用户明确“通过”后才进入下一个'), 'no per-task user approval gate')
    assert.ok(!content.includes('```text\n任务表'), 'task table header must stay outside the copyable code block')
    assert.ok(!content.includes('```text\n探针'), 'probe header must stay outside the copyable code block')
    assert.ok(content.includes('代码块内不要放标题行'))
    for (const template of ['pnpm exec tsc --noEmit', 'pnpm exec oxlint', 'pnpm exec vitest run', 'node scripts/']) {
      assert.ok(content.includes(template), `missing deterministic probe template ${template}`)
    }
    for (const check of ['探活', 'scope 可写性', '视觉']) {
      assert.ok(content.includes(check), `preflight must cover ${check}`)
    }
    assert.ok(content.includes('写域互斥，禁顶层通配'), 'scope guidance must forbid overlapping and top-level wildcards')
  })

  test('retired v3 failure-mode copy cannot come back and the runtime-rule boundary holds', () => {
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
    assert.ok(
      !/(会|可以|将)(修改|改写)(宿主的)?(系统提示词|工具定义)/.test(content),
      'no promise to edit host prompt or tool definitions',
    )

    // The card still carries every mandatory section.
    for (const section of [
      '首条任务',
      '目标',
      '验收标准',
      '执行纪律',
      '任务表',
      '探针',
      '选项建议',
      '独立评估模型',
      '评估回退模型',
      '对话执行模型',
      '执行回退模型',
      '启用视觉取证',
      '严格模式',
      '独立 worktree',
    ]) {
      assert.ok(content.includes(section), `missing mandatory section ${section}`)
    }
    assert.ok(content.length <= 8400, 'the governance budget is 8400 characters')
  })

  test('no provider is named and .guard/worktrees is never presented as the default', () => {
    // The negative matchers must first catch the copy they forbid.
    const providerNames: { rule: RegExp; sample: string }[] = [
      { rule: /antigravity/i, sample: 'the Antigravity CLI bridge provider' },
      { rule: /\bagy\b/, sample: 'dispatch the shot to agy' },
    ]
    for (const { rule, sample } of providerNames) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a concrete provider name is back: ${String(rule)}`)
    }
    // The judgement survives as a feature test, not as a vendor name.
    assert.ok(content.includes('CLI 桥接型 provider'), 'the CLI-bridge judgement must stay, in feature form')
    assert.ok(content.includes('多模态子代理'), 'the visual hand-off stays provider-agnostic')

    // `.guard/worktrees` may only appear inside a compatibility sentence.
    const defaultBefore = /默认[^。\n]{0,24}\.guard\/worktrees/
    const defaultAfter = /\.guard\/worktrees[^。\n]{0,24}默认/
    assert.ok(defaultBefore.test('默认落在 .guard/worktrees/<runId>'), 'the matcher must catch the default claim')
    assert.ok(defaultAfter.test('.guard/worktrees 是默认目录'), 'the reverse matcher must catch it too')
    assert.ok(!defaultBefore.test(content), 'the compatibility path is never the default')
    assert.ok(!defaultAfter.test(content), 'the compatibility path is never the default (reverse)')
    // …while the compatibility path itself stays documented for old hosts/runs.
    for (const marker of ['旧宿主', '回落兼容模式', '.guard/worktrees/<runId>', '历史 run 100% 兼容']) {
      assert.ok(content.includes(marker), `the compatibility path must stay documented: ${marker}`)
    }

    // No path may merge without the explicit human confirmation.
    const autoMerge: { rule: RegExp; sample: string }[] = [
      { rule: /自动合并/, sample: '通过后自动合并到 dev' },
      { rule: /(自动|auto)\s*merge/i, sample: 'auto merge into main' },
      { rule: /未(经)?确认(就)?合并/, sample: '未确认就合并回主干' },
    ]
    for (const { rule, sample } of autoMerge) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `an auto-merge promise is back: ${String(rule)}`)
    }
    assert.ok(content.includes('必须人工确认'), 'the merge is gated on the human')
  })

  test('the host entry arms both runtime skills before the baseline gate', async () => {
    const source = await readFile(fileURLToPath(new URL('../../src/host/index.ts', import.meta.url)), 'utf8')
    for (const wire of [
      "import { registerHandoffSkill } from './handoff-skill'",
      "import { registerExecutionSkill } from './execution-skill'",
    ]) {
      assert.ok(source.includes(wire), `missing import: ${wire}`)
    }
    const gate = source.indexOf('detectHarnessVersion(ctx)')
    assert.ok(gate > 0, 'the baseline gate must exist')
    for (const call of ['registerHandoffSkill(ctx)', 'registerExecutionSkill(ctx)']) {
      const at = source.indexOf(call)
      assert.ok(at > 0, `missing registration call: ${call}`)
      assert.ok(at < gate, `${call} must arm before the baseline gate`)
    }
  })

  test('registers on the skills service through an injected fiber and never throws when absent', () => {
    const registered: unknown[] = []
    let disposed = false
    let dispose: (() => void) | undefined
    const fake = {
      inject(_deps: string[], callback: (c: unknown) => void) {
        callback({
          get(name: string) {
            return name === 'skills'
              ? {
                  register(skill: unknown) {
                    registered.push(skill)
                    return () => {
                      disposed = true
                    }
                  },
                }
              : undefined
          },
          effect(fn: () => () => void) {
            dispose = fn()
          },
        })
      },
    }
    registerHandoffSkill(fake as never)
    assert.equal(registered.length, 1)
    assert.equal((registered[0] as { name: string }).name, HANDOFF_SKILL_NAME)
    assert.equal(typeof dispose, 'function')
    dispose?.()
    assert.equal(disposed, true)

    assert.doesNotThrow(() =>
      registerHandoffSkill({
        inject(_deps: string[], callback: (c: unknown) => void) {
          callback({ get() { return undefined }, effect() {} })
        },
      } as never),
    )

    // A registry that throws on register must not take the panel down.
    assert.doesNotThrow(() =>
      registerHandoffSkill({
        inject(_deps: string[], callback: (c: unknown) => void) {
          callback({
            get() {
              return {
                register() {
                  throw new Error('duplicate skill name')
                },
              }
            },
            effect(fn: () => unknown) {
              fn()
            },
          })
        },
      } as never),
    )

    // Registering twice stays harmless: each call owns its own disposer.
    const second: unknown[] = []
    let secondDisposed = false
    const twice = {
      inject(_deps: string[], callback: (c: unknown) => void) {
        callback({
          get() {
            return {
              register(skill: unknown) {
                second.push(skill)
                return () => {
                  secondDisposed = true
                }
              },
            }
          },
          effect(fn: () => () => void) {
            fn()
          },
        })
      },
    }
    assert.doesNotThrow(() => registerHandoffSkill(twice as never))
    assert.doesNotThrow(() => registerHandoffSkill(twice as never))
    assert.equal(second.length, 2, 'a re-registration is attempted, never silently skipped or thrown')
    assert.equal(secondDisposed, false, 'each registration keeps its own disposer')
  })

  test('the card is a directory page: repo evidence paths, runDir review files, never a sub-session ledger', () => {
    // ① Big documents, scans and regression reports belong to the repository's
    // current task scope. The card is a directory page: it gives path pointers
    // and never stuffs a ten-thousand-word body into itself.
    for (const marker of ['目录页', '大文档', 'evidence/<主题>/<任务ID>/', 'docs/<topic>/', '路径指针', '万字']) {
      assert.ok(content.includes(marker), `missing directory-page marker ${marker}`)
    }
    assert.match(
      content,
      /大文档[\s\S]{0,120}evidence\/<主题>\/<任务ID>\//,
      'the destination paths are stated in the same clause as the large documents',
    )

    // ② Review records are one file per round inside the run directory; the
    // run's final-regression directory stays plugin-owned (plan A); a
    // sub-session writes no ledger at all.
    for (const marker of [
      '${runDir}/review/<任务ID>-review-r<n>.md',
      '不覆盖',
      'round-<n>.md',
      '子会话不写台账',
      'evidence/<topic>/final-regression/',
      '${runDir}/final-regression/',
      '插件保留',
      '方案 A',
    ]) {
      assert.ok(content.includes(marker), `missing three-domain marker ${marker}`)
    }
    assert.match(
      content,
      /review\/<任务ID>-review-r<n>\.md`[^。\n]{0,24}不覆盖/,
      'r1 and r2 are separate files, never one overwritten file',
    )
    assert.match(
      content,
      /\$\{runDir\}\/final-regression\/`[^。\n]{0,24}插件保留/,
      'the run final-regression directory is reserved for the plugin',
    )
    assert.match(content, /模型与子会话都不写入/, 'neither the model nor a sub-session writes the plugin directory')

    // Negative self-checks: every matcher first proves it recognizes the copy it
    // forbids, then the real body must contain none of it. Deleting the 不 in the
    // directory-page sentence, renaming the review file to one overwritten file,
    // or moving a ledger into the plugin directory turns these red.
    const forbidden: { rule: RegExp; sample: string }[] = [
      {
        rule: /子会话[^。\n]{0,14}(写|产出)[^。\n]{0,8}review\//,
        sample: '让子会话写 review/<任务ID>-review-r1.md',
      },
      {
        rule: /[^不]把[^。\n]{0,10}万字[^。\n]{0,8}(塞|粘|贴)[^。\n]{0,6}卡/,
        sample: '再把万字文档粘贴进交接卡',
      },
      {
        rule: /(模型|子会话)[^。\n]{0,6}(写|落)[^。\n]{0,24}(final-regression|round-)/,
        sample: '模型把报告落在 ${runDir}/final-regression/',
      },
      {
        rule: /子会话[^。\n]{0,10}[^不](写|代写)[^。\n]{0,8}(notes\.md|claim\.json)/,
        sample: '让子会话代写 notes.md',
      },
      {
        rule: /[^不]覆盖[^。\n]{0,14}round-<n>\.md/,
        sample: '主会话评审记录覆盖 round-<n>.md',
      },
    ]
    for (const { rule, sample } of forbidden) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a forbidden landing rule is back: ${String(rule)}`)
    }

    // ③ The compression is paid for, not waived: the review target still holds.
    assert.ok(content.length <= 7600, 'the review target is 7600 characters, unchanged')
  })

  test('a host without an injectable fiber never throws out of registration', () => {
    // 与执行期技能（`registerExecutionSkill`）对称：`inject` 自身抛错（宿主没有可注入
    // 的 fiber）时，注册必须被吞掉——技能是可选增强，不能让红线面板加载失败。
    assert.doesNotThrow(() =>
      registerHandoffSkill({
        inject() {
          throw new Error('no fiber')
        },
      } as never),
    )
  })
})

/**
 * T6 (docs/23 §2.2-4, docs/24 T6): the card must make an autonomous sub-session
 * safe to launch. Five promises are asserted below, each written from the
 * requirement rather than from the prose: read-only evidence BEFORE any task is
 * cut, ambiguity asked BEFORE the card is written, one observable vertical
 * slice per task with a bad-vs-good contrast, and a checklist run BEFORE the
 * card ships. Every positive clause is paired with the lazy wording it must
 * keep out, and the two budget numbers stay in the assertions (SSOT), never in
 * the body.
 */
describe('T6 handoff-card quality gates', () => {
  test('Step 1 forces read-only evidence before any task is cut', () => {
    const marker = '## Step 1 只读实证（强制）'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'Step 1 must exist as a named, mandatory step')
    const section = content.slice(start + marker.length).split('\n## ')[0]
    for (const clause of ['只读', '路径', '行号', '退出码', '禁止凭经验']) {
      assert.ok(section.includes(clause), `Step 1 must carry ${clause}`)
    }
    assert.match(section, /读仓库真实文件[\s\S]{0,40}再拆卡/, 'the step says read the real files, then cut the card')
    assert.ok(start < content.indexOf('## 情况 A'), 'Step 1 is a precondition of the card fields, not a footnote')
  })

  test('Step 2 asks the user before an ambiguous card is written', () => {
    const marker = '## Step 2 歧义先问（强制）'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'Step 2 must exist as a named, mandatory gate')
    const section = content.slice(start + marker.length).split('\n## ')[0]
    for (const clause of ['目标', '验收', 'scope', '先向用户提问', '不得自行编造']) {
      assert.ok(section.includes(clause), `Step 2 must carry ${clause}`)
    }
    assert.ok(start < content.indexOf('## 情况 A'), 'the question comes before the card is filled in')
  })

  test('each task is one observable vertical slice, with a bad-vs-good contrast', () => {
    assert.ok(content.includes('## 垂直切片铁律'), 'the slicing rule must be a named section')
    for (const clause of ['端到端', '可观察', '坏拆法', '好拆法', '按层横切']) {
      assert.ok(content.includes(clause), `missing vertical-slice clause ${clause}`)
    }
    const bad = content.split('坏拆法')[1]?.split('\n')[0] ?? ''
    const good = content.split('好拆法')[1]?.split('\n')[0] ?? ''
    // A layer slice names the layers and cannot be observed on its own; a good
    // slice runs entry -> behaviour -> visible result inside one task.
    assert.match(bad, /数据层[\s\S]{0,30}服务层[\s\S]{0,30}界面/, 'the bad example must be a layer slice')
    assert.ok(!bad.includes('可见结果'), 'the bad example must not describe an observable end')
    assert.match(good, /(→[\s\S]{0,30}){2,}/, 'the good example must be an end-to-end chain')
    assert.notEqual(bad, good, 'the contrast must actually contrast')
  })

  test('the pre-card self-check runs before the card is emitted', () => {
    const marker = '## 出卡前自检'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'the self-check must be a named section')
    assert.ok(start < content.indexOf('## 最后一行'), 'the self-check runs before the final paste instruction')
    const section = content.slice(start + marker.length).split('\n## ')[0]
    for (const clause of ['实证', '歧义', '可单独观察', 'scope', '探针', '预算']) {
      assert.ok(section.includes(clause), `the self-check must check ${clause}`)
    }
    assert.ok(
      section.includes('判不了就改成命令 / 文件 / 可观察结果'),
      'an acceptance line nobody can judge is rewritten, not shipped',
    )
  })

  test('the new gates keep the lazy wordings out', () => {
    for (const allowed of ['禁止凭经验', '不得自行编造', '按层横切']) {
      assert.ok(content.includes(allowed), `missing gate wording ${allowed}`)
    }
    const retired: { rule: RegExp; sample: string }[] = [
      { rule: /不看(代码|仓库)[^。\n]{0,12}直接拆/, sample: '不看代码直接拆任务' },
      { rule: /先写代码[^。\n]{0,10}后补证据/, sample: '先写代码后补证据' },
      { rule: /歧义[^。\n]{0,10}按最可能/, sample: '歧义就按最可能理解开写' },
      { rule: /凭经验[^。\n]{0,8}(直接)?(判断|拆)/, sample: '凭经验直接拆出任务表' },
      { rule: /可自行发挥/, sample: '细节可自行发挥' },
    ]
    for (const { rule, sample } of retired) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a lazy wording is back: ${String(rule)}`)
    }
  })

  test('the body never repeats the budget numbers and the registration shape holds', () => {
    // SSOT (AGENTS.md rule 3): the numbers live in the assertions below and in
    // docs/23 §2.2-4 / docs/24, never in the card body.
    assert.ok(!content.includes('7600'), 'the body must not carry the review-target number')
    assert.ok(!content.includes('8400'), 'the body must not carry the governance number')
    const skill = handoffSkillRegistration()
    assert.deepEqual(Object.keys(skill), ['name', 'description', 'whenToUse', 'source', 'content'])
    assert.equal(skill.content, HANDOFF_SKILL_CONTENT, 'the registered body is the live constant')
    assert.equal(skill.source, 'runtime')
    assert.ok(content.length <= 8400, 'the governance budget is 8400 characters')
    assert.ok(content.length <= 7600, 'the review target is 7600 characters')
  })
})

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
 * - the registration shape, the model-only invocation policy (the user's "/"
 *   list shows the handoff skill alone) and the injected-fiber robustness stay
 *   pinned;
 * - the Action Card review-and-fix loop is one named section: who is dispatched
 *   (fresh subagents, the Card's execution model), what the reviewer receives,
 *   where the fan-out splits, and the fuse that stops an endless loop, together
 *   with the escape hatches it must never allow.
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
import { ITERATION_LEDGER_FIELDS } from '../../src/shared/redline-iteration-ledger'

const content = EXECUTION_SKILL_CONTENT

/**
 * A negative assertion is only a guard when its matcher catches the copy it
 * forbids. Each call proves that first, then requires the body to be clean.
 */
function forbidden(rule: RegExp, sample: string, why: string): void {
  assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize the retired copy: ${sample}`)
  assert.ok(!rule.test(content), `${why}: ${String(rule)}`)
}

/** Slice one "## " section out of the skill body. */
function sectionOf(body: string, heading: string): string {
  const start = body.indexOf(heading)
  assert.ok(start >= 0, 'missing section ' + heading)
  return body.slice(start + heading.length).split('\n## ')[0]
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
    // 用户侧只看到一个插件 skill：执行期纪律进模型目录，但不进 "/" 列表。
    // 键的顺序也是契约（新增键必须同时改这里，否则注册形状会悄悄漂移）。
    assert.deepEqual(Object.keys(skill), [
      'name',
      'description',
      'whenToUse',
      'source',
      'content',
      'invocation',
    ])
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: false })
    assert.equal(skill.invocation.modelInvocable, true, 'the model still loads it')
    assert.equal(skill.invocation.userInvocable, false, 'the skill never shows up under /')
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

  test('the Action Card review-and-fix loop is one named section after the domains', () => {
    const heading = '## 评审与修复闭环（Action Card 必走）'
    const start = content.indexOf(heading)
    assert.ok(start > 0, 'the loop must be its own named section')
    assert.ok(start > content.indexOf('## 三域落盘'), 'the loop follows the write domains')
    assert.ok(start < content.indexOf('## 边界'), 'the loop precedes the boundary')
    const section = sectionOf(content, heading)
    assert.match(section, /写功能|改功能/, 'the loop applies to writing or changing a feature')
    assert.match(section, /一次性问答/, 'the loop says what it does not apply to')
  })

  test('development, review and repair are fresh subagents and the fork is banned', () => {
    const section = sectionOf(content, '## 评审与修复闭环（Action Card 必走）')
    assert.match(section, /fresh .subagent./, 'every stage is a fresh subagent')
    assert.match(section, /严禁 .subagent_fork./, 'the fork is explicitly banned')
    assert.ok(
      section.includes('Action Card 里的执行模型'),
      'the Card execution model is the default reviewer and fixer model',
    )
    // R3：执行模型与它的推理强度是一对，委派说明不能只写模型、把等级留给默认。
    assert.match(section, /卡上推荐的推理强度/, 'the recommended reasoning effort travels with the model')
    assert.match(section, /不许静默降级/, 'a lower reasoning level is never a silent downgrade')
    // 开发也在闭环里：只写「审查与修复」会让开发者按默认模型跑，卡上的
    // 执行模型就只约束了半个循环。整句钉死，删掉「开发、」就变红。
    assert.ok(
      section.includes('开发、审查与修复子代理默认用 **Action Card 里的执行模型**'),
      'development, review and repair all default to the Card execution model',
    )
    // 负例：审查者不能是继承开发上下文的 fork，也不能让审查模型随便换。
    forbidden(
      /可以(?:改用|用)?\s*.?subagent_fork.?/,
      '可以改用 subagent_fork 派发审查',
      'a fork review is banned',
    )
    forbidden(/fork[^。\n]{0,6}(?:即可|也行|更快)/, '用 fork 也行走得更快', 'a fork review is never the easier route')
    forbidden(
      /审查[^。\n]{0,8}(?:随便|任意)(?:挑|选)一?个?模型/,
      '审查随便挑一个模型',
      'the reviewer model follows the card, never free choice',
    )
  })

  test('the reviewer loads dsh-code-review and gets the minimum input set only', () => {
    const section = sectionOf(content, '## 评审与修复闭环（Action Card 必走）')
    for (const marker of [
      'dsh-code-review',
      '基线 diff 命令',
      '需求原文与判定表',
      '仓库规范文件路径',
      '已驳回清单',
    ]) {
      assert.ok(section.includes(marker), 'the reviewer input set must name ' + marker)
    }
    assert.match(
      section,
      /严禁把开发过程的推理日志或自辩塞给审查者/,
      'the reasoning log never reaches the reviewer',
    )
    forbidden(
      /把(?:开发)?(?:过程|推理)?日志[^。\n]{0,10}(?:直接)?(?:贴给|发给)/,
      '把开发过程日志贴给审查者',
      'the development log is never handed to the reviewer',
    )
  })

  // 纯新增文件任务（整批都是 untracked）时，`git diff` 与 `git diff <base>...HEAD`
  // 都是空的：门禁若只认基线 diff，就会把「整批新文件」判成「没改动」而静默跳过
  // 评审（fail-open），也与 dsh-code-review 要求用 `git status --porcelain` 覆盖
  // 未跟踪文件的规则自相矛盾。两处都必须把未跟踪文件算进「非空」。
  test('the pre-review gate and the reviewer input set both cover untracked files', () => {
    const lines = content.split('\n')
    const oneLine = (marker: string): string => {
      const hits = lines.filter((line) => line.includes(marker))
      assert.equal(hits.length, 1, 'the body must carry exactly one line naming ' + marker)
      return hits[0] as string
    }

    // 「diff 或未跟踪清单非空」按语义匹配，不按整句钉死：正文可以换措辞，
    // 但必须同时点名两个来源。匹配器先证明它认得出要的写法、也认得出旧写法。
    const eitherSource = /基线 diff[^。\n]{0,16}(?:或|以及)[^。\n]{0,40}未跟踪文件/
    const oldGate = '- **派审前门禁**：基线 ref 必须可解析（`git rev-parse` 退出码 0）、基线 diff 非空，且开发已跑完最小/全量验证。'
    assert.ok(
      eitherSource.test('- **派审前门禁**：基线 diff 或未跟踪文件清单（`git status --porcelain`）非空'),
      'the matcher must recognize the fix it demands',
    )
    assert.ok(!eitherSource.test(oldGate), 'the matcher must reject the diff-only gate')

    const gate = oneLine('**派审前门禁**')
    assert.match(gate, eitherSource, 'the gate accepts untracked files as a non-empty change set')
    assert.ok(gate.includes('未跟踪'), 'the gate names untracked files')
    assert.ok(gate.includes('`git status --porcelain`'), 'the gate names the command that lists them')

    // 输入最小集的第一样同理：只给 diff 命令，审查者拿不到新增文件全文，
    // 这与 dsh-code-review「新增文件读全文」的要求冲突。
    const inputCoversUntracked = /基线 diff 命令[^。\n]{0,12}(?:与|和|以及)[^。\n]{0,24}未跟踪文件/
    const oldInput = '- **审查输入最小集**：审查子代理先加载全局通用 skill `dsh-code-review`；主会话只给四样——基线 diff 命令、需求原文与判定表、仓库规范文件路径、（复审时）上轮已修与已驳回清单。'
    assert.ok(
      inputCoversUntracked.test('——基线 diff 命令与未跟踪文件清单（`git status --porcelain`）、需求原文与判定表'),
      'the matcher must recognize the fix it demands',
    )
    assert.ok(!inputCoversUntracked.test(oldInput), 'the matcher must reject the diff-only input set')

    const inputSet = oneLine('**审查输入最小集**')
    assert.match(inputSet, inputCoversUntracked, 'the input set hands the reviewer the untracked list too')
    assert.ok(inputSet.includes('未跟踪'), 'the input set names untracked files')
    assert.ok(inputSet.includes('`git status --porcelain`'), 'the input set names the command that lists them')
    // 输入集仍是「四样」，不许因为加了未跟踪清单变成第五样。
    assert.ok(inputSet.includes('四样'), 'the input set stays closed at four items')
  })

  test('the fan-out splits at 500 lines / 8 files and at 800 lines or several ends', () => {
    const section = sectionOf(content, '## 评审与修复闭环（Action Card 必走）')
    assert.match(section, /≤\s*500\s*行/, 'the small-change floor is 500 lines')
    assert.match(section, /≤\s*8\s*文件/, 'the small-change floor is 8 files')
    assert.match(section, />\s*800\s*行/, 'the large change starts above 800 lines')
    // 跨多端优先于行数门槛：两个分支同时命中时（跨多端的小改动），必须先按
    // 「跨多端」派 2 个，不再回落到 500 行的一人通审。
    assert.match(section, /跨多端[^；。\n]{0,80}优先于行数门槛/, 'several ends outrank the line threshold')
    assert.match(section, /跨多端[^；。\n]{0,80}一律并行派 2 个/, 'several ends always dispatch two reviewers')
    const severalEnds = section.indexOf('跨多端')
    assert.ok(
      severalEnds >= 0 && severalEnds < section.indexOf('≤ 500 行'),
      'the several-ends rule is stated before the line thresholds it overrides',
    )
    // 测试目录不单算一端：只改 tests/ 不算跨多端，否则几乎每轮改动都会被判成
    // 跨多端而强制并行派 2 个。匹配器先证明它认得出要的边界，再证明它认不出旧文案。
    const testDirAlone = /跨多端（[^）\n]{0,80}测试目录不单算一端）/
    assert.ok(
      testDirAlone.test('跨多端（如同时改 host / client / shared，测试目录不单算一端）'),
      'the matcher must recognize the boundary it demands',
    )
    assert.ok(
      !testDirAlone.test('跨多端（如同时改 host / client / shared）'),
      'the matcher must reject the copy without the boundary',
    )
    assert.match(section, testDirAlone, 'the test directory alone does not count as another end')
    // 500–800 行之间没有硬门槛：按改动面判断，判不准取并行（宁多不少）。
    assert.match(section, /介于两者之间[^。\n]{0,24}按改动面判断/, 'the middle band is judged by its surface')
    assert.match(section, /判不准就取并行/, 'an uncertain middle band takes the parallel branch')
    assert.match(section, /派 1 个审查子代理/, 'one reviewer covers the three axes on a small change')
    assert.match(section, /派 2 个/, 'two reviewers run in parallel on a large change')
    assert.match(section, /Spec \+ Standards/, 'reviewer A owns spec and standards')
    assert.match(section, /Contract-Composition/, 'reviewer B owns contract and composition')
    assert.match(section, /不跨轴混排/, 'the main session merges by axis, never across axes')
    // dsh-code-index 优先，三级降级，缺任何一级都只降级、不阻断评审。
    assert.match(section, /dsh-code-index/, 'code-index is the first choice')
    assert.match(section, /三级降级/, 'the three-level fallback is named')
    assert.match(section, /索引为空|先建/, 'an empty index is built, not skipped')
    // 本节有两处「不阻断」（导航的降级不阻断评审、Notes 的不阻断收敛），松散匹配会被兜底：
    // 收窄到导航那一句，删掉那句才真的变红。
    const navFallback = /三级降级[^。\n]{0,30}不阻断评审/
    assert.match(section, navFallback, 'a missing code index never blocks the review')
    assert.ok(
      !navFallback.test('三级降级缺失，不阻断收敛'),
      'the tightened matcher must not be satisfied by the Notes copy',
    )
    forbidden(
      /没有\s*dsh-code-index[^。\n]{0,10}(?:就)?(?:跳过|终止|不审)/,
      '没有 dsh-code-index 就跳过评审',
      'a missing code index is not a reason to skip the review',
    )
  })

  test('the loop converges at zero findings and fuses after five rounds', () => {
    const section = sectionOf(content, '## 评审与修复闭环（Action Card 必走）')
    assert.ok(section.includes('P0=0 P1=0 P2=0 P3=0'), 'convergence is stated as four zeros')
    assert.match(section, /纯主观品味归 .Notes./, 'taste goes to Notes')
    assert.match(section, /不计入 P3/, 'taste is not counted as P3')
    assert.match(section, /不阻断收敛/, 'taste never blocks convergence')
    assert.match(section, /最大自动循环 5 轮/, 'the fuse is five rounds')
    assert.match(section, /超过 5 轮/, 'past five rounds the loop stops')
    assert.match(section, /交用户裁决/, 'the leftovers go to the human')
    assert.match(section, /驳回/, 'a hallucinated finding is rejected')
    assert.match(section, /不派修/, 'a rejected finding is never dispatched as a fix')
    assert.match(section, /会红的测试/, 'a P0-P2 fix starts from a test that would go red')

    // 负例：每条守卫先证明自己认得出被禁的写法，再断言正文里没有。
    const weakened: { rule: RegExp; sample: string }[] = [
      { rule: /(?:可以|允许)(?:省略|跳过)(?:复审|审查闭环)/, sample: '可以跳过复审直接收口' },
      { rule: /(?:不设上限|无限)[^。\n]{0,8}(?:循环|复审)/, sample: '不设上限循环复审' },
      {
        rule: /味[^。\n]{0,10}必须归零[^。\n]{0,8}才(?:能)?(?:收敛|结束)/,
        sample: '品味也必须归零才能收敛',
      },
      {
        rule: /(?:审查者?|复审)[^。\n]{0,6}(?:自己|自行)(?:直接)?(?:改|修)/,
        sample: '审查者自己直接改',
      },
    ]
    for (const entry of weakened) {
      assert.ok(entry.rule.test(entry.sample), 'matcher must recognize ' + entry.sample)
      assert.ok(!entry.rule.test(content), 'a weakened loop rule is back: ' + String(entry.rule))
    }
  })

  test('the only line threshold in the body is the review fan-out', () => {
    const section = sectionOf(content, '## 评审与修复闭环（Action Card 必走）')
    const hits = [...content.matchAll(/\d+\s*行/g)].map((hit) => hit[0])
    assert.ok(hits.length >= 2, 'the fan-out thresholds are stated as line counts')
    for (const hit of hits) {
      assert.ok(
        section.includes(hit),
        'line threshold "' + hit + '" must live in the review loop, never in a filing cap',
      )
    }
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
      // 行数只允许作为「派几个审查子代理」的分片规则出现（见上方 500 / 800 的正例）；
      // 「多少行就该拆分文件」仍是退役的自律上限，匹配器按那条旧文案锁定，不误伤分片阈值。
      {
        rule: /(?:超过|超出|大于)\s*\d+\s*行[^。\n]{0,16}(?:先跑|symbol-index|拆分|切分)/,
        sample: '超过 800 行先跑 symbol-index、1500 行拆分',
        why: 'a file-splitting line cap is retired; the only line threshold left is the review fan-out',
      },
      {
        rule: /\d+\s*行[^。\n]{0,16}(?:拆分|切分)/,
        sample: '1500 行拆分',
        why: 'splitting a file by its line count is retired',
      },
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

  // ── R1 · 派发即交底 + 当前回合内自验闭环 + 四行迭代账本 ────────────────────
  // 判定表（需求 R1）：
  //   R1a 派发开发子会话时把本任务验收与冻结探针命令原话一并交给它；
  //   R1b 子会话必须在当前回合内跑完探针与关键自测，没全绿不许提前交差，
  //       同一轮里读报错、定位根因、改完重跑，直到自验全过；
  //   R1c 只有人类决策 / 权限 / 探针本身坏了才算真阻塞；
  //   R1d 笔记按四个字段滚动记录，续跑或换新子会话前先读账本；
  //   R1e 只改笔记不算进展，账本不是免熔断通道。
  test('R1 派发即交底：验收 + 冻结探针原话，当前回合内自验闭环', () => {
    const section = sectionOf(content, '## 单轮自验微循环与迭代账本')
    assert.match(section, /验收条目/)
    assert.match(section, /冻结探针命令原话/)
    assert.match(section, /当前回合内/)
    assert.match(section, /没全绿、没达标就不许提前交差/)
    assert.match(section, /读报错、定位根因、改完重跑/)
    assert.match(section, /直到自验全过/)
    assert.match(section, /缺人类决策/)
    assert.match(section, /没试完不许当阻塞回传/)
    // 反例：不许用「跑一下测试」这种含糊转述代替具体探针。
    assert.match(section, /不许用「跑一下测试」代替具体的探针/)
    forbidden(
      /(?:可以|允许)(?:先)?交差[^。\n]{0,8}(?:再|之后)?(?:补跑|补验证)/,
      '可以先交差之后再补跑探针',
      'a child never reports before its own verification passes',
    )
    forbidden(
      /把没试完的[^。\n]{0,8}(?:当|算)(?:成|作)?阻塞/,
      '把没试完的当成阻塞回传',
      'an unfinished attempt is not a real blocker',
    )
  })

  test('R1 四行迭代账本：唯一词表、续跑先读、只改笔记不算进展', () => {
    const section = sectionOf(content, '## 单轮自验微循环与迭代账本')
    for (const field of ITERATION_LEDGER_FIELDS) {
      assert.ok(section.includes(field), 'the ledger must name ' + field)
    }
    assert.match(section, /四行滚动记录/)
    assert.ok(
      section.includes('${runDir}/tasks/<任务ID>/notes.md'),
      'the ledger lives in the task notes file inside the run directory',
    )
    assert.match(section, /每次续跑或换新子会话前先读这份账本/)
    assert.match(section, /只改笔记不算进展/)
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

  test('prefers dsh-code-index and degrades through rg to grep without blocking', () => {
    assert.match(content, /dsh-code-index/, 'code-index is the preferred navigation tool')
    assert.match(content, /索引为空|先建索引/, 'an empty index is built before querying')
    assert.match(content, /\brg\b/, 'rg is the second level')
    assert.match(content, /grep/, 'grep is the last level')
    assert.match(content, /worktree/, 'isolated worktree scope is called out')
    assert.match(content, /扇出/, 'shared-symbol fan-out is part of the rule')
    assert.match(content, /不阻断/, 'a missing level degrades instead of blocking')
    forbidden(
      /必须安装\s*dsh-code-index|未安装\s*dsh-code-index[^。\n]{0,12}(?:阻断|报错|失败)/,
      '必须安装 dsh-code-index，未安装直接报错',
      'code-index stays optional for third-party users and never blocks execution when absent',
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

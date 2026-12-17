/**
 * The handoff card is the runtime rule pasted into `systemPrompt.context`
 * (docs/25). This gate is written from the requirement — a card that freezes a
 * user-perspective acceptance checklist into the goal card, keeps the work in
 * three named domains, and stays free of the retired artificial caps — never
 * from the prose it measures:
 *
 * - the checklist is the product decision of this refactor: four categories,
 *   each with an observable result, frozen into the goal card before any work
 *   starts and never edited afterwards;
 * - every retired section is negative-asserted with a matcher that first proves
 *   it recognizes the copy it forbids, so a matcher cannot silently decay;
 * - the registration shape, the injected-fiber robustness and the
 *   `recommendations{}` / zod key equality stay pinned: they are contracts, not
 *   copy.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'vitest'
import {
  HANDOFF_SKILL_CONTENT,
  HANDOFF_SKILL_DESCRIPTION,
  HANDOFF_SKILL_NAME,
  guardCardLintPath,
  handoffSkillContentOf,
  handoffSkillRegistration,
  registerHandoffSkill,
} from '../../src/host/handoff-skill'
import {
  SUPERVISED_HANDOFF_ACTION,
  supervisedHandoffCardSchema,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffRecommendationsSchema,
  supervisedHandoffTaskSchema,
  handoffTaskTableOf,
} from '../../src/shared/redline-action-card'
import { parseSupervisorTasks } from '../../src/host/goal-supervisor/create'
import { runExam } from '../../src/host/preflight-exam'
import { acceptanceProblemsOf, humanActionHitsOf } from '../../src/shared/redline-exam'

const content = HANDOFF_SKILL_CONTENT

/** Slice one `## ` section out of the card body. */
function sectionOf(body: string, heading: string): string {
  const start = body.indexOf(heading)
  assert.ok(start >= 0, `missing section ${heading}`)
  return body.slice(start + heading.length).split('\n## ')[0]
}

/** Slice the first fenced `text` block that follows a marker. */
function fencedAfter(body: string, marker: string): string {
  const block = body.split(marker)[1]?.split('```text')[1]?.split('```')[0]
  assert.ok(block !== undefined && block.trim().length > 0, `missing fenced template after ${marker}`)
  return block
}

/**
 * A negative assertion is only a guard when its matcher catches the copy it
 * forbids. Each call proves that first, then requires the body to be clean.
 */
function forbidden(body: string, rule: RegExp, sample: string, why: string): void {
  assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize the retired copy: ${sample}`)
  assert.ok(!rule.test(body), `${why}: ${String(rule)}`)
}

/** The four categories the frozen checklist must cover, in this order. */
const ACCEPTANCE_CATEGORIES = ['正常路径', '异常输入', '兼容性', '关键交互']

describe('context handoff skill (slim card)', () => {
  test('the user-perspective acceptance checklist is filled in before any work and frozen into the goal card', () => {
    const heading = '## 用户/产品视角验收清单'
    const start = content.indexOf(heading)
    assert.ok(start > 0, 'the checklist must be its own named section')
    assert.ok(content.includes('开工前'), 'the checklist is a precondition of the run, not a footnote')
    assert.ok(
      content.includes('冻结进目标卡'),
      'the checklist is frozen into the goal card together with goal / acceptance / discipline',
    )
    assert.match(
      content,
      /冻结[^。\n]{0,16}不(?:再)?(?:改|增|减)/,
      'a frozen card is not edited afterwards, so drift cannot be renamed as scope',
    )
    // "before any work" is positional: the checklist precedes the clipboard
    // fields and the supervisor parameters, so the model meets it first.
    assert.ok(
      start < content.indexOf('## 四个字段'),
      'the checklist comes before the four copy-paste fields are filled in',
    )
    assert.ok(
      start < content.indexOf('## 督导运行参数'),
      'the checklist comes before the task table and probes',
    )
  })

  test('the checklist covers the four required categories, each with an observable result', () => {
    const section = sectionOf(content, '## 用户/产品视角验收清单')
    const positions = ACCEPTANCE_CATEGORIES.map((category) => {
      const at = section.indexOf(category)
      assert.ok(at >= 0, `the checklist must cover 类别 ${category}`)
      return at
    })
    assert.deepEqual(
      positions,
      [...positions].sort((left, right) => left - right),
      'the four categories keep their stated order',
    )
    for (const marker of ['可观察', '命令退出码', '文件', '用户看得到']) {
      assert.ok(section.includes(marker), `the checklist must demand an observable result: ${marker}`)
    }
    // Un-observable acceptance is refused, not softened into a sentence.
    assert.match(section, /「?体验良好」?[^。\n]{0,10}不算/, 'un-observable acceptance is refused')
    assert.match(section, /判不了就改成能判的/, 'an un-judgeable line is rewritten, not shipped')
    assert.match(section, /缺类不算验收/, 'a missing category is not an acceptance')
    forbidden(
      content,
      /验收[^。\n]{0,8}(?:看着|感觉|体验)正常即可/,
      '验收标准：看着正常即可',
      'an eyeball-only acceptance line cannot come back',
    )
  })

  test('the landing split names domain A, domain B and domain C with ledger ownership', () => {
    const section = sectionOf(content, '## 落点分工')
    for (const marker of [
      '域 A',
      '域 B',
      '域 C',
      '路径指针',
      'evidence/<主题>/<任务ID>/',
      'docs/<topic>/',
      '${runDir}',
      '子会话不写台账',
      'tasks.json',
      '只读参考',
    ]) {
      assert.ok(section.includes(marker), `missing landing marker ${marker}`)
    }
    assert.match(
      section,
      /域 A[\s\S]{0,80}evidence\/<主题>\/<任务ID>\//,
      'domain A is the repository task scope, stated in one clause',
    )
    assert.match(
      section,
      /域 B[\s\S]{0,40}\$\{runDir\}/,
      'domain B is the supervisor ledger reached through the dynamic anchor',
    )
    assert.match(
      section,
      /review\/<任务ID>-review-r<n>\.md`[^。\n]{0,24}不覆盖/,
      'r1 and r2 are separate files, never one overwritten file',
    )
    forbidden(
      content,
      /(模型|子会话)[^。\n]{0,6}(写|落)[^。\n]{0,24}(final-regression|round-)/,
      '模型把报告落在 ${runDir}/final-regression/',
      'the plugin-owned run directory is never written by a model',
    )
  })

  test('Step 1 forces read-only evidence before any task is cut', () => {
    const marker = '## Step 1 只读实证（强制）'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'Step 1 must exist as a named, mandatory step')
    const section = sectionOf(content, marker)
    for (const clause of ['只读', '路径', '行号', '退出码', '禁止凭经验']) {
      assert.ok(section.includes(clause), `Step 1 must carry ${clause}`)
    }
    assert.match(
      section,
      /读仓库真实文件[\s\S]{0,40}再拆卡/,
      'the step says read the real files, then cut the card',
    )
    assert.ok(start < content.indexOf('## 垂直切片铁律'), 'Step 1 is a precondition, not a footnote')
    forbidden(content, /不看(代码|仓库)[^。\n]{0,12}直接拆/, '不看代码直接拆任务', 'Step 1 forbids guessing')
    forbidden(content, /先写代码[^。\n]{0,10}后补证据/, '先写代码后补证据', 'evidence precedes prose')
  })

  test('Step 0 decides whether a card is needed at all, before any evidence is gathered', () => {
    const marker = '## Step 0 要不要出卡（强制）'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'Step 0 must exist as a named, mandatory gate')
    const section = sectionOf(content, marker)
    const lines = section.split('\n')
    // 数目本身就是规则：四问就是四问，三条就是三条。
    const asks = lines.find((line) => line.startsWith('四问：')) ?? ''
    const asked = asks.split('？').length - 1
    assert.equal(asked, 4, `Step 0 must ask exactly four questions, found ${asked}`)
    const rules = lines.filter((line) => /^\d\.\s/.test(line) && !line.includes('？'))
    assert.equal(rules.length, 3, `Step 0 must state exactly three hard rules, found ${rules.length}`)
    for (const ask of ['会话能否继续', '上下文', '跨目录', '跨 harness', '换人', '子代理']) {
      assert.ok(asks.includes(ask), `Step 0 must ask ${ask}`)
    }
    // 规则一：不确定就问人，默认值不是答案。
    assert.match(section, /任何一问不是「确定」[^。\n]{0,6}必须停下来问人/, 'an uncertain answer stops the card')
    assert.match(section, /不许用默认值继续/, 'a default is never the answer')
    // 规则二：机器嫌贵也要问，把成本摆出来；机器不许替用户否掉请求。
    assert.match(section, /「其实不用出卡」时必须停下来问/, 'the cheaper-session suggestion is a question, not a decision')
    for (const cost of ['一次会话', '一次检出', '一轮评审', '对比清一下上下文']) {
      assert.ok(section.includes(cost), `the price of not cutting a card must name ${cost}`)
    }
    assert.match(section, /用户说了算/, 'the user owns the decision')
    assert.match(section, /机器不许擅自否掉用户的请求/, 'the machine may not cancel the user request by itself')
    // 规则三：答案要露在卡外面，人才能否掉。
    assert.match(section, /四问的答案写在卡外面/, 'the four answers stay outside the card')
    assert.match(section, /能否掉/, 'the answers exist so the human can overrule them')
    // 两道闸不是一道：要不要跑这一趟 vs 这一趟干什么。
    assert.match(
      section,
      /Step 0 不能替代 Step 2[：:][^。\n]{0,30}要不要跑这一趟[^。\n]{0,20}这一趟具体干什么/,
      'Step 0 and Step 2 answer different questions',
    )
    assert.ok(start < content.indexOf('## Step 1 只读实证（强制）'), 'Step 0 runs before the read-only evidence pass')
    forbidden(content, /Step 0[^。\n]{0,8}(?:可选|可跳过)/, 'Step 0 可选', 'Step 0 is a gate, never an option')
  })

  test('Step 2 asks the frontier one round at a time before an ambiguous card is written', () => {
    const marker = '## Step 2 歧义先问（强制）'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'Step 2 must exist as a named, mandatory gate')
    const section = sectionOf(content, marker)
    for (const clause of [
      '一棵树',
      '目标',
      '验收',
      '前沿',
      '一轮只问',
      '下一轮',
      '每题给一个推荐答案',
      '由你自己查',
      '只有决定才问人',
      '全新上下文的子代理',
      '术语对质',
      '锐化词义',
      '编场景逼边界',
      '拿代码对质',
      '问不清就不出卡',
      '点头',
      '没点头不出卡',
      '不许编造答案',
      '先写一版再问',
      '`scope`）不单开一轮',
      '冻结后不再改',
      '待确认',
    ]) {
      assert.ok(section.includes(clause), `Step 2 must carry ${clause}`)
    }
    // 事实归机器、决定归人：这条界线是这一节唯一的目的。
    assert.match(section, /事实[^。\n]{0,24}由你自己查[^。\n]{0,12}不许拿去问人/, 'facts are self-served')
    assert.match(section, /只有决定才问人/, 'only decisions go to the human')
    // 「是」就等于采纳建议：问法本身要可判。
    assert.match(section, /措辞让「是」就等于采纳建议/, 'a question is phrased so yes means accept')
    assert.match(section, /依赖未定答案的[^。\n]{0,8}留到下一轮/, 'a dependent question waits for the next round')
    // 冻结与出卡仍然是硬门。
    assert.match(section, /卡冻结后不再改/, 'the frozen card is not edited afterwards')
    assert.match(section, /未确认项标「待确认」[^。\n]{0,8}不冒充已确认/, 'an unconfirmed item is labelled, not assumed')
    assert.ok(start < content.indexOf('## 垂直切片铁律'), 'the question comes before the card is filled in')
    forbidden(content, /歧义[^。\n]{0,10}按最可能/, '歧义就按最可能理解开写', 'an ambiguity is asked, never guessed')
    forbidden(content, /可自行发挥/, '细节可自行发挥', 'nothing is left to the model to invent')
  })

  test('the wide-refactor exception replaces slicing only for mechanical fan-out, in three fixed steps', () => {
    const marker = '## 宽重构例外'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'the exception must be its own named section')
    const section = sectionOf(content, marker)
    for (const clause of [
      '机械扩散',
      '改名',
      '换类型',
      '换接口形状',
      '写域互不重叠',
      '闸机拦不住',
      '「旧形态使用者为 0」',
      '探针全绿',
      '非用户可见任务',
    ]) {
      assert.ok(section.includes(clause), `the wide-refactor exception must carry ${clause}`)
    }
    // 判据是「一次编辑会打断很多调用点」，不是「改得多」。
    assert.match(
      section,
      /一次编辑会打断很多调用点[^。\n]{0,12}机械扩散/,
      'the criterion is mechanical fan-out, not size',
    )
    // 三步固定：expand → 批次 → contract，顺序不能倒。
    const order = ['expand', '迁一批任务', 'contract'].map((step) => {
      const at = section.indexOf(step)
      assert.ok(at >= 0, `the exception must name step ${step}`)
      return at
    })
    assert.deepEqual(order, [...order].sort((left, right) => left - right), 'expand comes first, contract last')
    assert.match(section, /expand：新旧并存，一次加好/, 'expand adds both shapes at once')
    assert.match(section, /每批写域互不重叠[^。\n]{0,16}dependsOn/, 'each batch depends on the expand task')
    assert.match(section, /contract：删旧形态[^。\n]{0,16}dependsOn[^。\n]{0,8}所有批次/, 'contract depends on every batch')
    // 闸机拦不住 contract 抢跑这件事必须写出来，否则读卡的人以为机器挡住了。
    assert.match(
      section,
      /contract 早于批次跑[^。\n]{0,16}闸机拦不住/,
      'the machine cannot catch a contract that runs before its batches',
    )
    assert.match(section, /写域不重叠就不强制依赖/, 'the reason is stated: no overlap, no forced dependency')
    assert.match(section, /只能靠[^。\n]{0,24}探针[^。\n]{0,16}变红发现/, 'only a probe catches it, at run time')
    // 非用户可见任务的验收形态：不写判不了的话。
    assert.match(section, /不许写「体验良好」这类判不了的话/, 'un-judgeable acceptance is refused here too')
    // 位置：它是切片铁律的例外，不是替代；也不许跑进四字段模板。
    assert.ok(start > content.indexOf('## 垂直切片铁律'), 'the exception comes after the rule it excepts')
    assert.ok(start < content.indexOf('## 四个字段'), 'the exception stays out of the copy-paste fields')
    forbidden(
      content,
      /(?:所有|任何|一律)重构[^。\n]{0,10}走例外/,
      '所有重构一律走例外',
      'the exception never becomes the default path',
    )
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
    assert.ok(!content.includes('按层推进'), 'the layer-per-task shape is never recommended')
    assert.notEqual(bad, good, 'the contrast must actually contrast')
  })

  test('the four copy-paste fields exist exactly once, with no second template', () => {
    for (const label of ['首条任务', '目标', '验收标准', '执行纪律']) {
      assert.ok(content.includes(label), `missing ${label}`)
    }
    // One template, not two: 情况 A / 情况 B carried the same fields twice.
    for (const field of ['首条任务：', '执行纪律：']) {
      const occurrences = content.split(field).length - 1
      assert.equal(occurrences, 1, `${field} must appear exactly once, found ${occurrences}`)
    }
    const block = fencedAfter(content, '## 四个字段')
    for (const label of ['首条任务：', '目标：', '验收标准：', '执行纪律：']) {
      assert.ok(block.includes(label), `the single template must carry ${label}`)
    }
    // The frozen checklist is part of the acceptance line, not a separate sheet.
    assert.match(block, /验收标准[：:][\s\S]{0,120}验收清单/, 'the acceptance line points at the frozen checklist')
    forbidden(content, /情况 A/, '情况 A：开启普通新会话', 'the duplicate 情况 A template is retired')
    forbidden(content, /情况 B/, '情况 B：新建带规则的对话', 'the duplicate 情况 B template is retired')
    forbidden(
      content,
      /### 锚点（可选）/,
      '### 锚点（可选）· 选择「每轮运行时规则」',
      'the second copy of the four fields is retired',
    )
  })

  test('the discipline line sends an Action Card session through the review loop', () => {
    // 执行期技能里那节「评审与修复闭环」不能只写在技能正文里：用户复制四段字段时
    // 带走的是这张卡，纪律行里不提，锚定会话就可能跳过评审。
    const line = fencedAfter(content, '## 四个字段')
      .split('\n')
      .find((row) => row.startsWith('执行纪律：'))
    assert.ok(line !== undefined, 'the discipline line must exist in the single template')
    for (const clause of ['Action Card 开发或改功能时', 'fresh 子代理', '禁用 fork', 'P0–P3 全归零', '最多 5 轮']) {
      assert.ok(line.includes(clause), 'the discipline line must name ' + clause)
    }
    // 正文的收敛句是 P0=P1=P2=P3=0：纪律行只写 P3=0 会与正文字面漂移，
    // 读卡的人以为前三档不用归零。钉住「全归零」，并禁回退到只写 P3=0。
    assert.ok(!line.includes('P3=0'), 'the discipline line never narrows convergence to P3 alone')
    // 负例：纪律行里不许把审查写成可选项，也不许把 fork 留成捷径。
    forbidden(line, /审查(?:可以)?(?:省略|跳过)/, '审查可以省略', 'the review loop is never optional')
    forbidden(line, /fork[^。\n]{0,4}(?:即可|也行)/, '用 fork 即可', 'the fork stays banned in the card too')
  })

  test('the task table keeps four columns and the probes never touch a shell', () => {
    // 锚点必须带上那个左括号：Step 2 里也出现「任务表」三个字，只按词找会拿到
    // 前面「四个字段」那个代码块，报出一个「4 !== 1」的假失败。
    const table = fencedAfter(content, '任务表（')
    const rows = table.trim().split('\n')
    assert.equal(rows.length, 1, 'one example row; a header row inside the block breaks copy-paste')
    const cells = rows[0].split('|').map((cell) => cell.trim())
    assert.equal(cells.length, 4, 'four columns: 任务ID | 标题 | 验收 | scope')
    assert.ok(cells[3].length > 0, 'scope is mandatory, never empty')
    for (const marker of ['任务ID | 标题 | 验收 | scope', 'scope 必填', '写域互斥', '禁顶层通配', '第 5 列']) {
      assert.ok(content.includes(marker), `missing table contract ${marker}`)
    }
    // The probe contract line, not the word 探针 alone: the vertical-slice
    // section also says "能用探针判", and slicing there would read the wrong block.
    const probes = fencedAfter(content, '任务ID | 命令')
    const probeRows = probes.trim().split('\n')
    assert.ok(probeRows.length >= 4, 'the four probe templates are named')
    for (const row of probeRows) {
      const [id, command] = row.split('|').map((part) => part.trim())
      assert.match(id ?? '', /^T\d+$/, 'each probe row starts with its task id')
      assert.ok((command ?? '').length > 0, 'each probe row carries a command')
      // The runner splits on whitespace and execs the tokens: quoting, pipes and
      // redirections are what a shell would need, so a probe may not need them.
      assert.ok(
        !/[`"$<>|&;]/.test(command ?? ''),
        `a probe must not need a shell to run: ${command}`,
      )
    }
    for (const template of [
      'pnpm exec tsc --noEmit',
      'pnpm exec oxlint',
      'pnpm exec vitest run',
      'node scripts/',
    ]) {
      assert.ok(content.includes(template), `missing deterministic probe template ${template}`)
    }
    for (const marker of ['任务ID | 命令', '按空白切分', '不经过 shell', '逐 token']) {
      assert.ok(content.includes(marker), `missing probe contract ${marker}`)
    }
    forbidden(content, /(经过|走|用)\s*shell\s*(执行|运行)/, '命令经过 shell 执行', 'probes never run through a shell')
    // The probes are announced before launch: a red preflight blocks the run,
    // so the user learns why nothing started instead of waiting on a dead card.
    assert.ok(content.includes('只读预检'), 'the preflight is named next to the probes')
    // 体检前移（R1）：预检的口径是 8 项体检，不是一句「红灯默认不发出」。
    assert.ok(content.includes('体检 8 项'), 'the preflight is the 8-item exam, named as such')
    assert.ok(content.includes('有红不发车'), 'a red exam item never launches')
    // The card carries pointers, never a pasted log: the raw output stays on
    // disk under `evidence/` so the next session can re-read it unchanged.
    assert.ok(content.includes('不粘贴原始日志'), 'the card never pastes a raw log')
    forbidden(
      content,
      /(?:直接|原样)[^。\n]{0,6}(?:粘贴|贴回)[^。\n]{0,10}(?:日志|原始输出|evidence)|日志[^。\n]{0,6}(?:直接|原样)[^。\n]{0,4}(?:粘贴|贴回)/,
      '做完后把原始日志直接粘贴进卡',
      'a raw log is never pasted into the card',
    )
    // Task acceptance is deterministic only; milestone and final acceptance are
    // the strong model's user-perspective review. This is the copy the model
    // actually reads, so pin all six items in order AND the empty-diff boundary:
    // a skill stricter than the gate makes a session edit files to satisfy a red
    // light that does not exist.
    assert.match(
      content,
      /确定性核对[\s\S]{0,40}scope[\s\S]{0,60}证据文件存在且非空[\s\S]{0,90}探针由插件自己跑[\s\S]{0,90}冒烟命令[^。\n]{0,12}通过[\s\S]{0,40}冻结卡哈希未变[\s\S]{0,90}diff 为空时[^。\n]{0,20}不在这里判红/,
      'a task is accepted by the six deterministic checks, in order, with the empty-diff exception',
    )
    assert.match(
      content,
      /判定权归探针与验收文件/,
      'the empty-diff exception names who decides that case',
    )
  })

  test('the six run options are one-line decisions with a reason each', () => {
    const block = content.split('| 选项 | 结论 | 理由 |')[1]?.split('\n\n')[0] ?? ''
    assert.ok(block.length > 0, 'the decision table must exist')
    const rows = block
      .split('\n')
      .filter((line) => line.trim().startsWith('|') && !/^\|\s*-{3}/.test(line.trim()))
    assert.equal(rows.length, 6, `the table must hold exactly six option rows, found ${rows.length}`)
    for (const label of [
      '独立评估模型',
      '评估回退模型',
      '对话执行模型',
      '执行回退模型',
      '视觉取证',
      '独立 worktree',
    ]) {
      const row = rows.find((line) => line.includes(label))
      assert.ok(row !== undefined, `missing decision row ${label}`)
      const cells = row.split('|').map((cell) => cell.trim()).filter((cell) => cell.length > 0)
      assert.equal(cells.length, 3, `${label} is 选项 | 结论 | 一句理由`)
      assert.ok(cells[1].length > 0, `${label} needs a conclusion, "not set" included`)
      assert.ok(cells[2].length > 4, `${label} needs a reason`)
      assert.ok(!cells[2].includes('。'), `${label}'s reason is one sentence, not a paragraph`)
    }
    // 严格模式不是可选项（`docs/26` §十七）：判定由宿主按卡片形状做，所以既不能有
    // 决策行，也不能留下「建议勾选」这类让人自己判断的写法。
    assert.ok(!rows.some((line) => line.includes('严格模式')), '严格模式不是可选项，不该有决策行')
    assert.ok(content.includes('严格模式由系统按卡片形状判定'), '技能必须写明严格模式由系统判定')
    for (const coverage of ['含推理等级', '复杂或实验型任务 high 或 max', '不设置回退 / 不勾选也是结论，同样要写理由', '跨 provider']) {
      assert.ok(content.includes(coverage), `missing decision coverage ${coverage}`)
    }
    // The retired shape: seven multi-line bullet explanations.
    forbidden(
      content,
      /^- (独立评估模型|对话执行模型|视觉取证|启用视觉取证)/,
      '- 独立评估模型：跟随主会话 / 另选跨 provider 文本模型（理由：……）',
      'the options are a table, not a bullet essay',
    )
  })

  test('the pre-card self-check runs the machine lint and checks the frozen checklist', () => {
    const marker = '## 出卡前自检'
    const start = content.indexOf(marker)
    assert.ok(start > 0, 'the self-check must be a named section')
    const section = sectionOf(content, marker)
    for (const clause of ['实证', '歧义', '可单独观察', 'scope', '探针', '验收', '四类']) {
      assert.ok(section.includes(clause), `the self-check must check ${clause}`)
    }
    // The self-check is machine-run before the eye pass: the lint is the
    // contract, and a red report is fixed one finding at a time.
    // 自检 CLI 随插件构建，技能里必须是**运行时解析出的真实绝对路径**，不是仓库里
    // 那个只存在于插件自己身上的 `scripts/guard-card-lint.mjs`（docs/26 第 2 条）。
    // 模板里是占位符；注册正文里是替换后的绝对路径。两者都要钉住。
    assert.match(section, /\{\{CARD_LINT\}\}/, 'the template keeps the path as one placeholder')
    assert.match(section, /--root/, 'the lint is told which repository the card targets')
    assert.ok(!section.includes('scripts/guard-card-lint.mjs'), 'the target-repo script path is retired')
    assert.match(
      handoffSkillRegistration().content,
      /node \/[^\s`]+lib\/cli\/guard-card-lint\.js/,
      'the registered skill body carries the built CLI absolute path',
    )
    assert.match(section, /退出码必须为 0/, 'a non-zero lint blocks the card')
    assert.match(section, /--json/, 'the red path is fixed from the JSON report')
    assert.ok(!section.includes('逐项打勾，缺一项不出卡'), 'the prose-only self-check is retired')
    assert.ok(
      section.includes('判不了就改成命令 / 文件 / 可观察结果'),
      'an acceptance line nobody can judge is rewritten, not shipped',
    )
    assert.ok(start > content.indexOf('## 督导运行参数'), 'the check runs after the card is assembled')
    assert.ok(
      content.trimEnd().split('\n## ').pop()?.startsWith('出卡前自检') === true,
      'the self-check is the last thing before the card is pasted',
    )
  })


  test('R1 体检前移：验收必须机器可判、卡必须写 costEstimate、贴卡前跑 8 项自检', () => {
    // ① 验收的硬规则：每个从句至少有可复核锚点，并给出正反例。
    const anchorSection = sectionOf(content, '## 用户/产品视角验收清单')
    assert.match(anchorSection, /机器可判/, 'the acceptance section must name the machine-judgeable rule')
    for (const clause of [
      '每个从句至少一个可复核锚点',
      '反引号',
      '仓库路径',
      '已知命令',
      '退出码',
      '带单位的数字',
    ]) {
      assert.ok(anchorSection.includes(clause), `the anchor rule must name ${clause}`)
    }
    // 正反例：一个判不了，一个判得了。
    assert.ok(anchorSection.includes('✗ ' + String.fromCharCode(96) + '服务端有且仅有一行档案'), 'a bad acceptance example is given')
    assert.ok(anchorSection.includes('✓ ' + String.fromCharCode(96) + 'psql -c "select count(*) from birth_profiles"'), 'the fixed acceptance example names a real command')
    assert.ok(anchorSection.includes('✗ ' + String.fromCharCode(96) + '要有重试'), 'the second bad example is given')
    assert.ok(anchorSection.includes('birth-profile-client.ts'), 'the second fixed example names a real file')
    // ② 成本量级是必须写的，并且说清「不设上限、不影响发车预算」。
    assert.ok(content.includes('**必须写 ' + String.fromCharCode(96) + 'costEstimate' + String.fromCharCode(96) + '**'), 'costEstimate is a hard rule')
    assert.ok(content.includes('最长 200 字'), 'the field cap is stated')
    assert.ok(content.includes('体检第 7 项'), 'the rule names the exam item it feeds')
    assert.ok(content.includes('不设上限、不影响发车预算'), 'the rule is not a budget cap')
    // ③ 8 项体检口径 + 贴卡前自检 CLI。
    assert.match(content, /体检 8 项/, 'the exam is named with its size')
    assert.match(content, /有红不发车/, 'a red item blocks the launch')
    assert.match(content, /贴卡前必须跑自检 CLI/, 'the model runs the lint before pasting')
    assert.ok(content.includes('退出码 0'), 'a non-zero lint result blocks the card')
    // 反向：不许回到「只提醒补一个数」，也不许把 costEstimate 写成可选。
    assert.ok(!content.includes('只提醒补一个数'), 'the cost item is no longer a reminder')
    assert.ok(!/costEstimate[^。\n]{0,24}(?:可选|可以(?:不)?写)/.test(content), 'costEstimate is not optional')
  })

  test('the retired artificial caps and the hand-written declaration stay deleted', () => {
    // Every matcher first proves it recognizes the retired copy, then the body
    // must be clean: a future edit cannot bring a cap back and stay green.
    const retired: { rule: RegExp; sample: string; why: string }[] = [
      { rule: /##\s*完成声明/, sample: '## 完成声明', why: 'the hand-written declaration section is retired' },
      {
        rule: /完成声明/,
        sample: '写完完成声明后立刻结束本回合',
        why: 'the supervisor no longer asks the model for a declaration at all',
      },
      { rule: /立刻结束本回合/, sample: '写完立刻结束本回合', why: 'the turn-boundary ritual is retired' },
      { rule: /字数上限/, sample: '正文有 3200 字字数上限', why: 'an artificial character budget is banned' },
      {
        rule: /不超过[^。\n]{0,8}字/,
        sample: '正文不超过 3200 字',
        why: 'a paraphrased character cap is the same rule in new clothes',
      },
      { rule: /≤\s*\d*\s*KB/, sample: 'summary.md（≤ 4 KB 索引/摘要）', why: 'a byte cap on prose is retired' },
      { rule: /1\.5\s*MB/, sample: '证据单文件硬上限 1.5 MB', why: 'the evidence byte ceiling is retired' },
      { rule: /固定\s*4\s*问/, sample: '固定 4 问未覆盖反查', why: 'the fixed questionnaire is retired' },
      {
        rule: /每轮(?:固定)?输出\s*4\s*行/,
        sample: '主会话每轮固定输出 4 行',
        why: 'the fixed dashboard line count is retired',
      },
      {
        rule: /(?:4200|3200|8400|7600)/,
        sample: '4200 字治理预算 / 3200 字交付目标',
        why: 'the old budget numbers may not live in the prose',
      },
      { rule: /九条/, sample: '九条必带子句缺一不可', why: 'the nine-clause checklist is retired' },
      { rule: /字数|字符数/, sample: '本卡字符数不超过三千', why: 'no self-imposed length talk in the card' },
    ]
    for (const { rule, sample, why } of retired) {
      forbidden(content, rule, sample, why)
    }
  })

  test('Step 1 prefers dsh-code-index and degrades through rg to grep without blocking', () => {
    assert.match(content, /dsh-code-index/, 'code-index is the preferred navigation tool in the handoff skill')
    assert.match(content, /索引为空|先建一次索引/, 'an empty index is built before querying')
    assert.match(content, /\brg\b/, 'rg is the second level')
    assert.match(content, /grep/, 'grep is the last level')
    assert.match(content, /worktree/, 'worktree scope is noted')
    assert.match(content, /扇出/, 'shared-symbol fan-out acceptance is noted')
    assert.match(content, /不阻断/, 'a missing level degrades instead of blocking')
    forbidden(
      content,
      /必须安装\s*dsh-code-index|未安装\s*dsh-code-index[^。\n]{0,12}(?:阻断|报错|失败)/,
      '必须安装 dsh-code-index，未安装则阻断',
      'code-index must stay optional for third-party users',
    )
  })

  test('the retired heavyweight sections stay deleted', () => {
    // ① The L0/L1/L2 tier essay: one sentence replaces it, nothing more.
    for (const retired of [
      '三档护栏',
      'L0 纯净新会话',
      'L1 规则 + Side-Eval 护航',
      "'side-eval'",
      "'supervised'",
      '唯一产品路径',
      '历史兼容保留',
    ]) {
      assert.ok(!content.includes(retired), `the tier essay is retired: ${retired}`)
    }
    assert.ok(
      content.includes('新建带规则的对话即督导运行'),
      'one sentence still tells the user which dialog runs the supervisor',
    )
    // ② The merge-dialog walkthrough: only the human gate survives.
    for (const retired of [
      'guard.merge.preview',
      'canMerge',
      'worktreeMissing',
      '二次确认',
      '仅复制合并命令',
      '任务已完成 · 合并确认',
      '--no-ff',
    ]) {
      assert.ok(!content.includes(retired), `the merge-dialog walkthrough is retired: ${retired}`)
    }
  })

  test('no provider is named and no path merges itself', () => {
    const providers: { rule: RegExp; sample: string }[] = [
      { rule: /antigravity/i, sample: 'the Antigravity CLI bridge provider' },
      { rule: /\bagy\b/, sample: 'dispatch the shot to agy' },
      { rule: /\bglm\b/, sample: 'run it on glm' },
      { rule: /\bgpt\b/i, sample: 'run it on GPT' },
      { rule: /deepseek/i, sample: 'use deepseek as the evaluator' },
      { rule: /claude/i, sample: 'the claude provider' },
      { rule: /gemini/i, sample: 'gemini mult imodal' },
    ]
    for (const { rule, sample } of providers) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `a concrete provider name is back: ${String(rule)}`)
    }
    // The judgement survives as a feature test, not as a vendor name.
    assert.ok(content.includes('CLI 桥接型 provider'), 'the CLI-bridge judgement stays, in feature form')
    assert.ok(content.includes('多模态视觉模型'), 'the visual witness stays provider-agnostic')

    // `.guard/worktrees` is never presented as the default landing spot.
    const defaultBefore = /默认[^。\n]{0,24}\.guard\/worktrees/
    const defaultAfter = /\.guard\/worktrees[^。\n]{0,24}默认/
    assert.ok(defaultBefore.test('默认落在 .guard/worktrees/<runId>'), 'the matcher must catch the default claim')
    assert.ok(defaultAfter.test('.guard/worktrees 是默认目录'), 'the reverse matcher must catch it too')
    assert.ok(!defaultBefore.test(content), 'the compatibility path is never the default')
    assert.ok(!defaultAfter.test(content), 'the compatibility path is never the default (reverse)')

    // No path merges without the explicit human confirmation.
    const autoMerge: { rule: RegExp; sample: string }[] = [
      { rule: /自动合并/, sample: '通过后自动合并到 dev' },
      { rule: /(自动|auto)\s*merge/i, sample: 'auto merge into main' },
      { rule: /未(经)?确认(就)?合并/, sample: '未确认就合并回主干' },
    ]
    for (const { rule, sample } of autoMerge) {
      assert.ok(rule.test(sample), `matcher ${String(rule)} must recognize ${sample}`)
      assert.ok(!rule.test(content), `an auto-merge promise is back: ${String(rule)}`)
    }
    assert.ok(content.includes('不会自动合回，须人工确认'), 'the human gate is stated in one line')
  })

  test('the runtime-rule boundary holds and the registration shape is pinned', () => {
    assert.ok(content.includes('不修改宿主系统提示词'), 'the host-prompt boundary sentence must stay')
    assert.ok(content.includes('也不修改工具定义'), 'the tool-definition boundary sentence must stay')
    assert.ok(content.includes('systemPrompt.context'), 'the runtime-rule layer is named')
    assert.ok(
      !/(会|可以|将)(修改|改写)(宿主的)?(系统提示词|工具定义)/.test(content),
      'no promise to edit host prompt or tool definitions',
    )

    const skill = handoffSkillRegistration()
    assert.equal(skill.name, HANDOFF_SKILL_NAME)
    assert.equal(
      skill.name,
      'context-redline-handoff',
      'the public skill name is a contract, not a renameable constant',
    )
    assert.equal(skill.source, 'runtime')
    assert.match(skill.name, /^[a-z][a-z0-9-]*$/)
    assert.ok(skill.description.length > 20)
    assert.ok(!/Goal Guard/.test(skill.description + skill.whenToUse), 'legacy Goal Guard is gone')
    assert.deepEqual(Object.keys(skill), ['name', 'description', 'whenToUse', 'source', 'content', 'invocation'])
    // 交接技能是用户 "/" 列表里唯一的插件 skill：两个入口都开。这一条必须是
    // 显式声明，不能靠注册表的默认值——默认值一变，用户就看不见交接卡了。
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(skill.invocation.modelInvocable, true, 'the model still loads the handoff skill')
    assert.equal(skill.invocation.userInvocable, true, 'the user still sees it under /')
    // 注册正文 = 模板 + 运行时解析出的 CLI 绝对路径；两者必须是同一次替换的结果，
    // 模板里残留的 `{{CARD_LINT}}` 绝不能被模型看到。
    const lintPath = guardCardLintPath()
    assert.equal(skill.content, handoffSkillContentOf(lintPath), 'the registered body is the live template with the resolved path')
    assert.ok(skill.content.includes(lintPath), 'the registered body carries the real absolute lint path')
    assert.ok(!skill.content.includes('{{CARD_LINT}}'), 'no placeholder may reach the model')
    assert.equal(handoffSkillContentOf('/abs/gone.js'), HANDOFF_SKILL_CONTENT.split('{{CARD_LINT}}').join('/abs/gone.js'))
  })


  test('the Action Card the skill asks for passes the DSH shape and our details schema', () => {
    // K2: the body must tell the model WHAT to write, not just "emit a card".
    for (const marker of [
      '```action-card',
      SUPERVISED_HANDOFF_ACTION,
      'title/brief',
      'firstTask',
      'goal',
      'acceptance',
      'discipline',
      'tasks',
      'probes',
      'recommendations',
    ]) {
      assert.ok(content.includes(marker), `the action-card instruction is missing ${marker}`)
    }
    // The fallback sentence is required: a host without cards shows the block as
    // text, and the model must not think the card silently disappeared.
    assert.match(content, /无卡片宿主按文本/, 'the no-card fallback is stated')

    // K3: a sample built from the SKILL's own field list — not from the schema —
    // must satisfy both the DSH top-level shape and this plugin's details schema.
    const sampleText = JSON.stringify({
      action: SUPERVISED_HANDOFF_ACTION,
      title: '一键创建督导会话',
      brief: '目标、任务表与探针都已就绪，等你点预检并创建',
      details: {
        firstTask: '先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码',
        goal: '把导出功能做成可验证的一条端到端切片',
        acceptance: 'pnpm exec tsc --noEmit 退出码 0；evidence/ 有报告',
        discipline: '证据真实；不扩范围；状态以磁盘为准',
        tasks: [
          { id: 'T1', title: '导出切片', acceptance: ['CSV 文件存在'], scope: ['src'] },
          { id: 'T2', title: '门禁全绿', acceptance: ['命令退出码 0'], scope: ['src'], dependsOn: ['T1'] },
        ],
        probes: [{ taskId: 'T1', command: 'pnpm exec tsc --noEmit' }],
        recommendations: { evaluatorEffort: 'high', wantWorktree: true, wantStrict: false, notes: '首跑先不勾严格模式' },
      },
    })

    /**
     * DSH's own `cardFieldsSchema` (dsh-action-cards/lib/index.js), re-stated as a
     * predicate: `action` non-empty, `title`/`brief` non-blank after trimming,
     * `details` a plain JSON object. A card failing this never reaches a kind.
     */
    const dshAdmits = (value: unknown): boolean => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      const bag = value as Record<string, unknown>
      if (typeof bag.action !== 'string' || bag.action === '') return false
      if (typeof bag.title !== 'string' || bag.title.trim() === '') return false
      if (typeof bag.brief !== 'string' || bag.brief.trim() === '') return false
      return bag.details !== null && typeof bag.details === 'object' && !Array.isArray(bag.details)
    }

    const sample: unknown = JSON.parse(sampleText)
    assert.equal(dshAdmits(sample), true, 'the sample must be admitted by the DSH card shape')
    const details = supervisedHandoffDetailsSchema.safeParse((sample as { details: unknown }).details)
    assert.equal(details.success, true, details.success ? '' : JSON.stringify(details.error.issues))
    const card = supervisedHandoffCardSchema.safeParse(sample)
    assert.equal(card.success, true, card.success ? '' : JSON.stringify(card.error.issues))

    // A negative proves the two checks are not decoration: a blank brief, a
    // missing action and a detail field the schema requires all stay refused.
    const broken = (patch: Record<string, unknown>): unknown => ({ ...(sample as Record<string, unknown>), ...patch })
    assert.equal(dshAdmits(broken({ brief: '   ' })), false, 'a blank brief is not a card')
    assert.equal(supervisedHandoffCardSchema.safeParse(broken({ action: 'someone-else:action' })).success, false)
    assert.equal(supervisedHandoffCardSchema.safeParse(broken({ details: { goal: 'only' } })).success, false)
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
          callback({
            get() {
              return undefined
            },
            effect() {},
          })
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

  test('every recommendations field named in the Action Card instruction matches the strict schema keys verbatim', () => {
    const match = /recommendations\{([^}]+)\}/.exec(HANDOFF_SKILL_CONTENT)
    assert.ok(match !== null, 'the skill must list recommendations fields explicitly')
    const listed = match[1].split(',').map(name => name.trim()).filter(Boolean)
    // `wantStrict` 已废弃（`docs/26` §十七）：它留在 schema 里只为让历史卡片仍能渲染，
    // 技能**不得**再指示模型写它 —— 所以这里比的是「schema 减去废弃键」。
    const deprecated = new Set(['wantStrict'])
    const schemaKeys = Object.keys(supervisedHandoffRecommendationsSchema.shape).filter(key => !deprecated.has(key))
    assert.deepEqual([...listed].sort(), [...schemaKeys].sort(), 'every listed key must match the strict Zod schema verbatim')
    assert.ok(!listed.includes('wantStrict'), 'wantStrict is deprecated: the skill must not instruct it')
    assert.ok(!HANDOFF_SKILL_CONTENT.includes('exec/evalEffort'), 'abbreviated key names break strict parsing')
  })

  test('P3-1 技能目录描述与真实 recommendations schema 对齐：只承诺真实字段，严格模式由宿主按卡片形状判定', () => {
    const description = HANDOFF_SKILL_DESCRIPTION
    // 公开描述列出的推荐字段必须与真实 schema（减去已废弃的 wantStrict）逐字一致。
    const match = /recommendation fields are exactly ([^;.]+)/.exec(description)
    assert.ok(match !== null, 'the catalog description must list the real recommendation fields explicitly')
    const listed = match[1].split(',').map(name => name.trim().replace(/^and\s+/, '')).filter(Boolean)
    const deprecated = new Set(['wantStrict'])
    const schemaKeys = Object.keys(supervisedHandoffRecommendationsSchema.shape).filter(key => !deprecated.has(key))
    assert.deepEqual([...listed].sort(), [...schemaKeys].sort(), 'the description must name exactly the real recommendation fields')
    assert.ok(!description.includes('wantStrict'), 'the retired wantStrict hint must not be promised in the catalog')
    // 旧描述把不存在的字段承诺写进对外文案：模型/回退/多模态视觉模型/严格模式开关都不是 recommendations 字段。
    for (const retired of [
      'executor and evaluator fallback models',
      'the visual-evidence toggle and its multimodal witness model',
      'strict enforce mode',
      'evaluator model and reasoning effort,',
    ]) {
      assert.ok(!description.includes(retired), `retired description promise must stay gone: ${retired}`)
    }
    assert.ok(!/multimodal/i.test(description), 'no multimodal witness model field is promised')
    assert.ok(!/fallback models?/i.test(description), 'no fallback model field is promised')
    // 正文与描述都说清：严格模式由宿主按卡片形状判定；没有专有字段的模型/回退/视觉模型选择只写 notes 或决策表正文。
    assert.match(description, /strict mode is decided by the host from the card's shape/i)
    assert.match(description, /notes or the decision-table body/i)
    assert.ok(content.includes('严格模式由系统按卡片形状判定'), 'the skill body keeps the same host-decided strict-mode rule')
  })

  test('the card names the optional task kind and its two hard limits', () => {
    // 需求：任务类型 `kind` 可选（behavior | refactor | docs，缺省 behavior）。
    // docs 只出文档 / 证据；refactor 必须有探针，且默认不动 tests/**——要改测试就只有一条路：
    // 把人写的 scope 扩到那些测试文件，并在卡里说明原因（没有 allowsTestChange 这种额外开关）。
    assert.match(
      content,
      /tasks\[\{[^}]*\bkind\?[^}]*\}\]/,
      'the card field list must carry the optional tasks[].kind',
    )
    const sentence = content.split('\n').find((line) => line.startsWith('`kind`')) ?? ''
    assert.ok(sentence.length > 0, 'the kind semantics get one sentence of their own')
    for (const clause of [
      '可选',
      '缺省',
      'behavior',
      'docs',
      'refactor',
      'experiment',
      '只出文档',
      '只能是 `.md`',
      '不改 `tests/**`',
      '至少一条探针',
      '每轮把假设与实测记入笔记与证据',
      '写进该任务 `scope`',
    ]) {
      assert.ok(sentence.includes(clause), `the kind sentence must state ${clause}`)
    }
    // 内部传输字段不得写进卡片说明：用户照着填会填成宿主不认的键。
    assert.ok(!content.includes('taskKinds'), 'taskKinds is a host-internal channel, never card copy')
    // 任何任务都要有 evidence/ 之外的真实改动：只落证据等于没干活。
    assert.match(
      sectionOf(content, '## 出卡前自检'),
      /任何任务都要有 `evidence\/` 之外的真实改动/,
      'the self-check refuses an evidence-only task',
    )
    // 空 diff 不是违规：闸机只在「改了东西、却全在 evidence/ 里」时判红，一处也没改时
    // 判定权归探针与验收文件（loop.ts 的 taskAcceptanceOf 第六条）。技能正文若比闸机严，
    // 执行者会为一条根本不存在的红灯白改代码。
    assert.ok(
      sectionOf(content, '## 出卡前自检').includes('（diff 为空不算违规：这条挡的是只拿证据冒充产出）'),
      'the self-check names the empty-diff exception instead of being stricter than the gate',
    )
  })
  test('Action Card 的 JSON 必须先自检再贴（宿主对非法 JSON 静默丢弃）', () => {
    // 2026-12-09：一张少一个 `}` 的卡被同一个会话连写两次，宿主静默降级成文本。
    // 技能必须给出可执行的命令，而不是一句「请检查 JSON」。
    // 断言命令的完整形态而不是子串：`--json-cardX` 也能通过 `includes('--json-card')`，
    // 那样的断言是装饰（M65 第一次就没变红）。
    assert.ok(HANDOFF_SKILL_CONTENT.includes('--json-card <json文件>'), '技能必须给出 --json-card <json文件> 自检命令')
    assert.ok(HANDOFF_SKILL_CONTENT.includes('静默丢弃'), '技能必须写明宿主对非法 JSON 静默丢弃')
    assert.ok(HANDOFF_SKILL_CONTENT.includes('退出码必须为 0'), '自检必须是硬要求，不是建议')
  })
})

// 真实事故：发车卡把「点『仅预检』按钮」写成了锚定会话的首条任务，那个会话没有界面，
// 只能去源码里翻文案，白烧 60+ 次工具调用。技能文本必须把这条禁令写死，并给出可校验的问句。
test('首条任务禁止写只有人能做的界面动作（锚定会话没有按钮可点）', () => {
  assert.match(HANDOFF_SKILL_CONTENT, /首条任务只能写「锚定会话自己干得了的事」/)
  assert.match(HANDOFF_SKILL_CONTENT, /点不了任何按钮/)
  assert.match(HANDOFF_SKILL_CONTENT, /坏例子（本仓库真实事故）/)
  assert.match(HANDOFF_SKILL_CONTENT, /好例子/)
  assert.match(HANDOFF_SKILL_CONTENT, /一个只能读文件、写文件、跑探针的会话，能独立完成它吗/)
  // 反例守卫：技能里不能再出现「让人点按钮」式的首条任务示范。
  assert.doesNotMatch(HANDOFF_SKILL_CONTENT, /首条任务：.*点[『「]/)
})

describe('技能口径与体检判据自洽（出卡链路 P1/P2）', () => {
  test('技能里的验收示例送进体检全绿；旧的无锚点 UI 示例会被判红（反例）', async () => {
    const anchorSection = sectionOf(content, '## 用户/产品视角验收清单')
    const goodExamples: string[] = []
    for (const line of anchorSection.split('\n')) {
      const marker = line.indexOf('→ ✓ ')
      if (marker >= 0) goodExamples.push(line.slice(marker + '→ ✓ '.length).trim())
    }
    assert.ok(goodExamples.length >= 2, `expected at least two ✓ examples: ${JSON.stringify(goodExamples)}`)
    const uiLine = content.split('\n').find(line => line.includes('UI 验收归人')) ?? ''
    const uiMatch = /「([^」]+)」/.exec(uiLine)
    assert.ok(uiMatch !== null, `UI acceptance example must be quoted: ${uiLine}`)
    const uiAcceptance = uiMatch[1]
    assert.ok(!/[|;`"\r\n]/.test(uiAcceptance), 'UI acceptance example must be legal as one tasks[].acceptance JSON item')
    const taskExample = fencedAfter(content, '任务表（').trim().split('\n')[0] ?? ''
    const taskAcceptance = taskExample.split('|')[2]?.trim() ?? ''
    assert.ok(taskAcceptance.length > 0, 'the task table example must carry an acceptance cell')
    const examples = [...goodExamples, uiAcceptance, taskAcceptance]
    for (const example of examples) {
      assert.deepEqual(acceptanceProblemsOf([example]), [], `example must pass acceptance.machine: ${example}`)
    }
    assert.deepEqual(humanActionHitsOf(examples.join('\n')), [], 'examples must not contain human-only actions')
    // UI 验收示例也要能原样作为 JSON 数组的一项通过 schema。
    assert.equal(
      supervisedHandoffTaskSchema.safeParse({
        id: 'T1',
        title: 'UI 验收',
        acceptance: [uiAcceptance],
        scope: ['evidence/'],
      }).success,
      true,
      'UI acceptance example must satisfy the strict tasks[].acceptance schema',
    )
    // 送进真正的 runExam（与宿主 guard.preflight 同一份执行层），不只判第 2 项函数。
    const examOf = (acceptance: string) => runExam({
      cwd: process.cwd(),
      goal: '把交接卡示例送进体检：`node --version` 退出码 0',
      acceptance,
      tasks: [{ id: 'T1', scope: ['evidence/'], acceptance: 'evidence/preflight.md 存在' }],
      probes: [],
      costEstimate: '约 1 万 tokens / 半天',
    })
    const exam = await examOf(examples.join('；'))
    assert.equal(exam.items.find(item => item.id === 'acceptance.machine')?.level, 'green', JSON.stringify(exam.items))
    assert.equal(exam.items.some(item => item.level === 'red'), false, JSON.stringify(exam.items))
    // 反例：旧的无锚点 UI 示例必须被判红（证明上面的绿不是恒绿）。
    const oldUi = '用户勾选后预检出现黄色『会话权限』行'
    assert.notDeepEqual(acceptanceProblemsOf([oldUi]), [], 'the retired UI example must be red')
    const oldExam = await examOf(oldUi)
    assert.equal(oldExam.items.find(item => item.id === 'acceptance.machine')?.level, 'red')
  })

  test('Action Card 只以 --json-card 为唯一必跑门；--card 明确为旧 Markdown 兼容可选路径', () => {
    const section = sectionOf(content, '## 出卡前自检')
    const lines = section.split('\n')
    const actionLine = lines.find(line => line.includes('--json-card <json文件>')) ?? ''
    assert.ok(actionLine.includes('退出码必须为 0'), actionLine)
    assert.ok(actionLine.includes('唯一必跑门'), actionLine)
    const legacyLine = lines.find(line => line.includes('--card <卡文件>')) ?? ''
    assert.ok(legacyLine.length > 0, 'legacy markdown path must be named explicitly')
    assert.ok(legacyLine.includes('旧 Markdown 卡'), legacyLine)
    assert.ok(legacyLine.includes('可选'), legacyLine)
    assert.ok(!legacyLine.includes('退出码必须为 0'), 'legacy --card must not be a mandatory gate')
    assert.ok(!legacyLine.startsWith('- 机器自检：'), 'the old mandatory wording is retired')
    assert.match(section, /零模型调用/, 'the skill states --json-card makes zero model calls')
    assert.match(section, /--base/, '--base guidance stays attached to --json-card')
    assert.ok(!section.includes('退出码必须为 0；\n  红灯按'), 'the old --card mandatory bullet is gone')
  })

  test('P3-2 零探针边界文案与宿主真实行为一致：模型探活在发车预检，第 6 项真跑需显式 dryRun:true 默认灰不执行', () => {
    const boundary = '模型探活发生在发车预检；第 6 项真跑需调用方显式传 dryRun:true（默认灰、不执行）'
    assert.ok(content.includes(boundary), 'the skill must state the accurate zero-probe boundary')
    for (const retired of [
      '模型探活与真实探针结果以发车预检为准',
      '第 6 项真跑与模型探活以发车预检为准',
    ]) {
      assert.ok(!content.includes(retired), `misleading zero-probe promise must stay gone: ${retired}`)
    }
  })

  test('Action Card 字段清单含 carryIn，验收规则说明 JSON 数组每项一条并禁止字符', () => {
    const cardSection = sectionOf(content, '## 附 Action Card')
    assert.match(cardSection, /carryIn\?/, 'the field list names tasks[].carryIn')
    assert.match(cardSection, /carryIn\?\[\{from,path\}\]/, 'the field list names the carryIn shape')
    const anchorSection = sectionOf(content, '## 用户/产品视角验收清单')
    for (const clause of ['字符串数组', '数组元素', '禁止', '；', '|', '引号', '反引号', '换行']) {
      assert.ok(anchorSection.includes(clause), `JSON acceptance rule must state ${clause}`)
    }
    assert.match(anchorSection, /多个数组元素/, 'split with array elements, not ； inside one item')
    assert.ok(!/每条验收按 `；` 分条/.test(anchorSection), 'the old unconditional ； split wording is retired')
  })

  test('P3-1 验收措辞与真实 schema / 发车切分一致：全角 ； 与单引号能过 schema，但全角 ； 发车时被切分', () => {
    const anchorSection = sectionOf(content, '## 用户/产品视角验收清单')
    // 技能必须点名真实被 schema 拒绝的 ASCII 字符，并单独交代全角 ； 与单引号。
    for (const clause of ['全角', '单引号', 'schema', '发车', '切分']) {
      assert.ok(anchorSection.includes(clause), `acceptance wording must mention ${clause}`)
    }
    assert.ok(
      !/每个元素\*\*禁止\*\*含[^。\n]*；[^。\n]*schema 会直接拒绝/.test(anchorSection),
      'the old wording that claims schema rejects the full-width ； is retired',
    )
    assert.ok(
      /全角[^。\n]{0,24}；[^。\n]{0,40}(?:切分|分隔|变两条|分成两条)/.test(anchorSection),
      'the skill explains that full-width ； is split at launch',
    )
    // 真实结论：schema 只拒 ASCII ; | " 反引号 与换行；全角 ； 与单引号能过。
    const task = (acceptance: string[]) => supervisedHandoffTaskSchema.safeParse({
      id: 'T1', title: '验收口径', acceptance, scope: ['evidence/'],
    })
    assert.equal(task(['证据 A 存在；证据 B 存在']).success, true, '全角 ； 能过 schema')
    assert.equal(task(["检查 'x' 存在"]).success, true, '单引号能过 acceptance schema')
    for (const bad of ['a;b', 'a|b', 'a"b', 'a`b', 'a\nb']) {
      assert.equal(task([bad]).success, false, `schema 必须拒绝 ${JSON.stringify(bad)}`)
    }
    // 真实发车切分：handoffTaskTableOf 用 ';' 连接，parseSupervisorTasks 按 [;；] 切回。
    const fullWidth = task(['证据 A 存在；证据 B 存在'])
    assert.equal(fullWidth.success, true)
    if (fullWidth.success) {
      const table = handoffTaskTableOf([fullWidth.data])
      const parsed = parseSupervisorTasks(table)
      assert.equal(parsed?.[0]?.acceptance.length, 2, '一个含全角 ； 的元素在发车时变成两条验收')
    }
    const singleQuote = task(["检查 'x' 存在"])
    assert.equal(singleQuote.success, true)
    if (singleQuote.success) {
      const parsed = parseSupervisorTasks(handoffTaskTableOf([singleQuote.data]))
      assert.equal(parsed?.[0]?.acceptance.length, 1, '单引号不会把一条验收切成两条')
    }
  })

  test('P3-2 worktreeFrom 不是卡片字段：skills 不再声称卡里指定，--base 由发车时选定的基础分支决定', () => {
    const section = sectionOf(content, '## 出卡前自检')
    assert.ok(!content.includes('卡里指定了基础分支（`worktreeFrom`）'), 'old false card-field claim is retired')
    assert.match(section, /不是卡片字段|不是卡字段/, 'skill states worktreeFrom is not a card field')
    assert.match(section, /发车时[^。\n]{0,24}(?:选定|选择)[^。\n]{0,24}基础分支/, 'base branch is chosen at launch')
    assert.match(section, /--base <[^>]+>/, '--base takes the chosen branch')
    assert.match(section, /worktreeFrom/, 'worktreeFrom is named as the launch payload value')
    const cardSection = sectionOf(content, '## 附 Action Card')
    const detailsList = /details\{([^}]+(?:\{[^}]*\}[^}]*)*)\}/.exec(cardSection)?.[0] ?? ''
    assert.ok(!detailsList.includes('worktreeFrom'), 'details field list must not offer worktreeFrom as a card field')
    // 真实 schema 结论：details strict 拒绝 worktreeFrom；点击载荷 schema 接受它。
    const details = supervisedHandoffDetailsSchema.safeParse({
      firstTask: '先读计划；把第一个任务派给子会话',
      goal: '把导出功能做成可验证的一条切片：`node --version` 退出码 0',
      acceptance: '`node --version` 退出码 0',
      discipline: '证据真实；不扩范围',
      tasks: [{ id: 'T1', title: '导出切片', acceptance: ['evidence/export.csv 存在'], scope: ['evidence/'] }],
      probes: [{ taskId: 'T1', command: 'node --version' }],
      worktreeFrom: 'main',
    })
    assert.equal(details.success, false, 'details strict schema must reject worktreeFrom')
    const payload = supervisedHandoffPayloadSchema.safeParse({
      visualEnabled: false, dangerFullAccess: false, useWorktree: true, worktreeFrom: 'main',
    })
    assert.equal(payload.success, true, 'launch payload schema accepts worktreeFrom')
  })
})

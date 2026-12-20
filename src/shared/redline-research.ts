/**
 * 独立调研协议：给**全新上下文的只读子代理**的五问提示词，以及把它回传的报告
 * 严格解析成六段结构的那一半。
 *
 * 为什么必须换新上下文：发车前体检最怕的是惯性思维——同一个上下文里已经把方案
 * 想当然地认成「能做」，再让它自己调研，只会给出一份自证清白的材料。新子代理没有
 * 这场对话的历史，只认仓库里现在真实存在的东西。
 *
 * 为什么解析必须严格：报告是**发车闸机**的输入。缺段、结论不在三选一，都返回
 * `null`（调用方据此判「调研没通过」），不猜、不补默认值——补一个默认的「能做」
 * 比没有报告更危险。
 *
 * 协议文本与解析器共用同一组常量：问题、规矩、段名、三种结论各只有一份，
 * 提示词里写什么，解析器就只认什么。
 */

/** 五个问题：顺序固定，逐字进入提示词（测试逐条断言）。 */
export const RESEARCH_QUESTIONS = Object.freeze([
  '① 每个「做到的样子」在仓库哪里、现状是什么？',
  '② 每条验收用什么判定、现在真跑一次的结果是什么？',
  '③ 依赖的命令、接口、凭据在不在？',
  '④ 有没有只能由人或 CI 来做的步骤？',
  '⑤ 最可能卡在哪（前 3 个风险，各自怎么规避）？',
] as const)

/** 调研纪律：同一条规矩既写给子代理看，也是解析器拒绝不合格报告的立场。 */
export const RESEARCH_RULES = Object.freeze([
  '只引事实：每条都要能指到文件:行、命令的退出码、或接口返回的原文；不许写「我觉得可以」「应该没问题」「大概能行」。',
  '可以再调研，最多 3 轮；第 4 轮起必须直接给结论，不许无限追问。',
  'demo 只许写在隔离位置（临时目录或独立的 demo/ 路径），不许改现有代码、不许碰主程序逻辑。',
  '只读：不提交、不推送、不发布、不重启 dsh web、不改 profile 配置。',
  '结论只有三种：能做 / 不能做 / 能做但有风险；证据不足时写「不能做」或「能做但有风险」，不许猜。',
] as const)

/** 报告的六个段：结论、前因、后果、证据、卡点、建议，缺一段就算没通过。 */
export const RESEARCH_SECTIONS = Object.freeze(['结论', '前因', '后果', '证据', '卡点', '建议'] as const)

/** 结论三选一。顺序即打印顺序；解析只接受这三个整词。 */
export const RESEARCH_CONCLUSIONS = Object.freeze(['能做', '不能做', '能做但有风险'] as const)

export type ResearchSection = (typeof RESEARCH_SECTIONS)[number]
export type ResearchConclusion = (typeof RESEARCH_CONCLUSIONS)[number]

/** 提示词要用的卡片视图：`SupervisedHandoffCard` 结构上可直接传入，不反向依赖它的模块。 */
export interface ResearchTaskView {
  id: string
  title: string
  acceptance: readonly string[]
  scope?: readonly string[]
}

export interface ResearchCardView {
  title: string
  brief?: string
  details: {
    firstTask: string
    goal: string
    acceptance: string
    discipline: string
    tasks: readonly ResearchTaskView[]
  }
}

const TASK_LINE = (task: ResearchTaskView): string[] => {
  const scope = task.scope === undefined || task.scope.length === 0 ? [] : [`    写域：${task.scope.join('、')}`]
  return [`- ${task.id} ${task.title}`, `    验收：${task.acceptance.join('；')}`, ...scope]
}

/**
 * 生成给全新上下文只读子代理的提示词：这次要做的事 + 五个必答问题 + 规矩 +
 * 六段回传格式。提示词自带「你已经没有上下文」的说明，防止子代理猜历史。
 */
export function researchPromptOf(card: ResearchCardView): string {
  const taskLines = card.details.tasks.flatMap(TASK_LINE)
  return [
    '你是一次「发车前体检」的独立调研员。你没有这场对话的历史，这是故意的：不要复用任何人的惯性判断，只认仓库里现在真实存在的东西。',
    '',
    '## 这次要做的事',
    `标题：${card.title}`,
    ...(card.brief === undefined || card.brief === '' ? [] : [`简述：${card.brief}`]),
    `首条任务：${card.details.firstTask}`,
    `目标：${card.details.goal}`,
    `验收标准：${card.details.acceptance}`,
    `执行纪律：${card.details.discipline}`,
    '任务表：',
    ...(taskLines.length === 0 ? ['（卡片没有任务表）'] : taskLines),
    '',
    '## 必须逐条回答的五个问题（按顺序，一条都不能省）',
    ...RESEARCH_QUESTIONS,
    '',
    '## 规矩',
    ...RESEARCH_RULES.map(rule => `- ${rule}`),
    '',
    '## 回传格式（六段；缺一段、或结论不在三选一，调用方会直接判「调研没通过」）',
    '',
    '## 结论',
    `（只能写 ${RESEARCH_CONCLUSIONS.join(' / ')} 三选一，后面不许再补别的话）`,
    '',
    '## 前因',
    '（为什么会得到这个结论：现状是什么、缺什么、和目标的差距在哪）',
    '',
    '## 后果',
    '（照现在这样发车会发生什么；不修会怎样）',
    '',
    '## 证据',
    '（每条一行：`path:line` / `命令 → 退出码 N` / 接口返回原文；没有证据的结论不要写）',
    '',
    '## 卡点',
    '（最多 3 条，一行一条；没有就写「无」）',
    '',
    '## 建议',
    '（一条可执行的下一步；不能做就说清卡在哪个前置条件）',
  ].join('\n')
}

/** 解析出来的一份合格报告。 */
export interface ResearchReport {
  conclusion: ResearchConclusion
  /** 前因：为什么会得到这个结论。 */
  cause: string
  /** 后果：照现在发车会发生什么。 */
  consequence: string
  /** 证据原文（多行保留）。 */
  evidence: string
  /** 卡点：0~3 条；「无」解析为空数组。 */
  blockers: string[]
  /** 建议：一条可执行的下一步。 */
  recommendation: string
}

/**
 * 段标记的三种常见写法，各用一条整行锚定的正则：
 * `## 结论`（可带 `**`）、`结论：...`、`**结论**：...`。
 * 正文里提到「结论」两个字不会被当成段——匹配要求整行只有标记。
 */
const HEADING_MARKER = /^#{1,6}\s*(?:\*\*)?(结论|前因|后果|证据|卡点|建议)(?:\*\*)?\s*$/
const INLINE_MARKER = /^(?:\*\*)?(结论|前因|后果|证据|卡点|建议)(?:\*\*)?\s*[：:]\s*(.*)$/

/** 去掉包裹的粗体/代码/引号标记与句末标点，只留「结论」这个词本身。 */
function plainConclusion(text: string): string {
  return text
    .trim()
    .replace(/^[*_`\s]+|[*_`\s]+$/g, '')
    .replace(/^[「『"']+|[」』"']+$/g, '')
    .replace(/[。.]$/, '')
    .trim()
}

/**
 * 卡点解析：`无` → 空数组；其余按行/项目符号成条。超过 3 条返回 null（协议写死 ≤3）。
 */
function blockersOf(content: string): string[] | null {
  const items: string[] = []
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const bullet = /^[-*•]\s+(.*)$/.exec(line) ?? /^\d+[.)、]\s*(.*)$/.exec(line)
    const item = bullet === null ? line : bullet[1].trim()
    if (item === '') return null
    items.push(item)
  }
  if (items.length === 0) return null
  if (items.length === 1 && /^(无|没有|无卡点|暂无)[。.]?$/.test(items[0])) return []
  if (items.length > 3) return null
  return items
}

/** 一段里除标记外必须有内容；返回原文（多行保留、去掉首尾空行）。 */
function sectionText(lines: readonly string[]): string {
  const trimmed = [...lines]
  while (trimmed.length > 0 && trimmed[0].trim() === '') trimmed.shift()
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') trimmed.pop()
  return trimmed.join('\n').trim()
}

/**
 * 严格解析子代理回传的报告。
 *
 * 必须同时满足：六段各出现一次、每段有内容、结论恰好是三选一之一、卡点 ≤3 条。
 * 任何一条不满足都返回 `null` —— 调用方据此判「调研没通过」，绝不猜、绝不补默认值。
 */
export function researchReportOf(raw: string): ResearchReport | null {
  const sections = new Map<ResearchSection, string[]>()
  let current: string[] | undefined
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    const heading = HEADING_MARKER.exec(line)
    const inline = INLINE_MARKER.exec(line)
    const nameText = heading?.[1] ?? inline?.[1]
    if (nameText !== undefined) {
      const name = nameText as ResearchSection
      // 同一段出现两次：哪一段为准都有歧义，直接判没通过。
      if (sections.has(name)) return null
      current = []
      sections.set(name, current)
      const rest = inline === null ? '' : inline[2].trim()
      if (rest !== '') current.push(rest)
      continue
    }
    if (current !== undefined) current.push(line)
  }
  if (sections.size !== RESEARCH_SECTIONS.length) return null

  const conclusionText = sectionText(sections.get('结论') ?? [])
  const cause = sectionText(sections.get('前因') ?? [])
  const consequence = sectionText(sections.get('后果') ?? [])
  const evidence = sectionText(sections.get('证据') ?? [])
  const blockerText = sectionText(sections.get('卡点') ?? [])
  const recommendation = sectionText(sections.get('建议') ?? [])
  if (conclusionText === '' || cause === '' || consequence === '' || evidence === '' || blockerText === '' || recommendation === '') {
    return null
  }

  const conclusion = plainConclusion(conclusionText)
  if (!RESEARCH_CONCLUSIONS.includes(conclusion as ResearchConclusion)) return null
  const blockers = blockersOf(blockerText)
  if (blockers === null) return null

  return {
    conclusion: conclusion as ResearchConclusion,
    cause,
    consequence,
    evidence,
    blockers,
    recommendation,
  }
}

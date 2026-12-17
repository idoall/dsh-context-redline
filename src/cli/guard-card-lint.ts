#!/usr/bin/env node
/**
 * `guard-card-lint` —— 交接卡的自检 CLI，**随插件一起构建**（`lib/cli/guard-card-lint.js`）。
 *
 * 为什么不再是仓库里的一个 `.mjs` 脚本：那个脚本只能检查「本仓库里写的卡」，
 * 而插件被装到别人家之后，那张卡属于**目标仓库**，脚本不在那儿。交接技能现在
 * 注入运行时解析出的真实绝对路径（`handoff-skill.ts`），所以这张卡无论写在哪
 * 都能被同一套规则检查。
 *
 * 为什么它是 CLI 而不是又一个库：判定规则全部来自
 *   · `shared/redline-card-plan`（纯逻辑：写域、依赖、引入形状、验收写域、pnpm/node 目标）
 *   · `host/card-lint`（环境事实：文件在不在、来源可不可读、脚本名在不在）
 * 这三处（自检 CLI、卡片预检、发车预检）用的是同一份实现，结论不可能再互相矛盾。
 *
 * 退出码是契约：0 = 通过，1 = 有问题（每条带稳定 `code`），2 = 调用本身不对。
 * 零写入、零命令执行（探针只做名字/路径解析，不跑）。
 *
 * `--json-card` 在语法与 schema 之后还会跑两件与 `guard.preflight` **同源**的判定：
 *   · **发车前体检 8 项**（`host/preflight-exam` 的 `runExam` + `shared/redline-exam`）；
 *   · **计划一致性**（`host/redline-preflight-ops` 的 `preflightPlanAuditOf`：引入来源
 *     可读性、落点在基线是否已存在且内容不同、本机大小写语义、写域/依赖/验收越界）。
 * 缺成本量级、验收没有可复核锚点、carryIn 来源不存在或落点冲突这类红灯，因此在
 * **贴卡之前**就会被点名并退出 1，而不是等到发车口（`guard.prepare`）才拒绝。黄灯
 * 逐条打印为 `⚠` 提醒但退出 0：与发车门（`examGateOf` 只拦红）对齐 —— 黄 = 无法确认，
 * 只提醒、不阻断。这一步**零模型调用**（不探活模型、不执行探针）。
 *
 * `--card` / `--tasks` / `--probes` 是**旧 Markdown 卡**的兼容路径：只验正文/预算/
 * 探针/产品场景矩阵，不跑体检 8 项；Action Card 一律走 `--json-card`。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  acceptanceScopeProblemsOf,
  cardPlanProblemsOf,
  isTaskKindOf,
  SUPERVISED_HANDOFF_TASK_KINDS,
  type CardPlanProbeView,
  type CardPlanTaskView,
} from '../shared/redline-card-plan'
import { normalizeScopePath } from '../shared/redline-scope'
import { CARD_FIELD_BUDGET } from '../shared/redline-card-budget'
import {
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  supervisedHandoffCardSchema,
} from '../shared/redline-action-card'
import { EXAM_LEVEL_LABEL, type ExamItem, type ExamReport } from '../shared/redline-exam'
import { runExam } from '../host/preflight-exam'
import { ZERO_PROBE_BOUNDARY_NOTE } from '../host/handoff-skill'
import { preflightPlanAuditOf } from '../host/redline-preflight-ops'
import { carryInLandingReportOf, carryInSourceProblemsOf, caseInsensitiveFileSystemAt, probeLintOf } from '../host/card-lint'
import { isSafeBaseBranchRef } from '../host/dsh-worktree'
import { shellishProbeArg } from '../host/goal-supervisor/probes'
import {
  actionCardFenceBlocksOf,
  plainTextBlockOf,
  type ActionCardFenceBlock,
} from '../shared/redline-action-card-fence'

/** 一条卡就成了一句没人能兑现的承诺。清单短而字面：长到有歧义的禁用词清单，人人都会绕。 */
export const FORBIDDEN_PHRASES = Object.freeze([
  '自动合并',
  '无需验收',
  '不用测试',
  '跳过验收',
  '只测正常路径',
  '大概可以',
  '应该没问题',
])

/** 空白切分、不经 shell 的探针永远用不到的语法。 */
const SHELL_SYNTAX = /["'`$|&;<>(){}\\]|~/
const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
/** 只覆盖正常路径的验收不是矩阵。 */
const SCENARIO_CLASSES = ['正常', '异常', '兼容', '交互']
/** 矩阵目标至少要点名一个运行器能 exec 的命令。 */
const KNOWN_COMMANDS = new Set([
  'node', 'pnpm', 'pnpx', 'npm', 'npx', 'bun', 'deno',
  'vitest', 'tsc', 'oxlint', 'tsdown', 'python', 'python3', 'cargo', 'go', 'make', 'bash', 'sh',
])
const PATH_LIKE = /\/|\.(?:mjs|cjs|js|ts|tsx|mts|cts)$/
const FIELD_LABELS = ['首条任务', '目标', '验收标准', '执行纪律']

class UsageError extends Error {}

function usage(message: string): never {
  throw new UsageError(message)
}

interface Options {
  card: string | null
  tasks: string | null
  probes: string | null
  /**
   * 只验一张**已经写好的** `action-card` JSON（语法 + 完整 schema）。
   *
   * 为什么需要：宿主对解析失败的块是**静默丢弃**的（`dsh-action-cards` 的
   * `parsedJson` catch 后返回 undefined，`cardFieldsOf` 跳过非法块，不报错也不回灌
   * 给模型）。2026-12-09 有一张卡少一个 `}`，被同一个会话连着写错两次，谁都没被告知。
   * 这条模式让「先验再贴」成为一条可执行的命令，而不是一句劝告。
   */
  jsonCard: string | null
  json: boolean
  root: string
  budget: number | null
  /**
   * 发车后的基线引用（`worktreeFrom`），缺省 `HEAD`（F32）。
   *
   * 卡里写了 `worktreeFrom` 时，检出的是**那个分支**；拿 HEAD 去核对引入落点会
   * 得出与落地不同的结论，所以这张卡的调用方必须能把同一个值传进来。
   */
  base: string | null
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    card: null, tasks: null, probes: null, jsonCard: null,
    json: false, root: process.cwd(), budget: null, base: null,
  }
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--card' || arg === '--tasks' || arg === '--probes' || arg === '--json-card' || arg === '--root' || arg === '--budget' || arg === '--base') {
      const value = argv[index + 1] as string | undefined
      if (value === undefined || value.startsWith('--')) usage(`missing value for ${arg}`)
      index += 1
      if (arg === '--budget') {
        if (!/^\d+$/.test(value) || Number(value) <= 0) usage('--budget must be a positive integer')
        options.budget = Number(value)
      } else if (arg === '--root') {
        options.root = resolve(value)
      } else if (arg === '--base') {
        // 这个值会进 `git rev-parse` 的参数位：形状不合法就当用法错误，
        // 绝不「退回 HEAD」假装问过了。
        if (!isSafeBaseBranchRef(value)) usage('--base must be a local branch, tag or commit')
        options.base = value
      } else if (arg === '--json-card') {
        options.jsonCard = resolve(value)
      } else {
        options[arg.slice(2) as 'card' | 'tasks' | 'probes'] = resolve(value)
      }
      continue
    }
    if (arg === '-') {
      positional.push('-')
      continue
    }
    if (arg.startsWith('--')) usage(`unknown option ${arg}`)
    positional.push(arg)
  }
  if (positional.length > 1) usage('at most one positional card path')
  if (positional.length === 1 && positional[0] !== '-') {
    if (options.card !== null || options.tasks !== null || options.probes !== null || options.jsonCard !== null) {
      usage('a positional card cannot be combined with --card/--tasks/--probes/--json-card')
    }
    options.card = resolve(positional[0] ?? '')
  }
  if (options.card !== null && (options.tasks !== null || options.probes !== null)) {
    usage('--card cannot be combined with --tasks/--probes')
  }
  if (options.jsonCard !== null && (options.card !== null || options.tasks !== null || options.probes !== null)) {
    usage('--json-card cannot be combined with --card/--tasks/--probes')
  }
  return options
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    usage(`cannot read ${path}`)
  }
}

/** `marker` 之后的第一个围栏块，去掉首尾空行；任一缺失返回 `null`。 */
function fencedAfter(text: string, marker: string): string | null {
  const at = text.indexOf(marker)
  if (at < 0) return null
  const open = text.indexOf('```', at)
  if (open < 0) return null
  const bodyStart = text.indexOf('\n', open)
  if (bodyStart < 0) return null
  const close = text.indexOf('```', bodyStart)
  if (close < 0) return null
  return text.slice(bodyStart + 1, close).trim()
}

/**
 * 宿主 `cardFieldsSchema`（`@deepseek-ai/dsh-action-cards@0.3.0-rc.3` 的
 * `src/projection.ts`）的镜像：action 非空字符串、title/brief trim 后非空、
 * details 是纯 JSON 对象。宿主 `cardFieldsOf` 按围栏顺序逐块尝试，第一块通过
 * 这一层的块被采用，后面的块不再看。
 *
 * 为什么不能 `indexOf('action-card')`：卡正文里会出现这个字样（模型会照抄技能里
 * 「在末尾附 `action-card` JSON 块」那句），从正文那一处开始截取就会把后面的真围栏
 * 当成开围栏，`JSON.parse` 失败 → CLI 退回 Markdown 表（丢掉全部 `carryIn`）或把
 * `--json-card` 截成空串。围栏识别统一走 `shared/redline-action-card-fence`，
 * 与宿主 `actionCardFences` 同一套规则（列表项、波浪线、未闭合、缩进、引用块、
 * 嵌套代码块），CLI 不再维护第二份正则。
 */
function hostCardFieldsOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const bag = value as Record<string, unknown>
  if (typeof bag.action !== 'string' || bag.action.length === 0) return null
  if (typeof bag.title !== 'string' || bag.title.trim().length === 0) return null
  if (typeof bag.brief !== 'string' || bag.brief.trim().length === 0) return null
  const details = bag.details
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null
  return bag
}

/** 一段候选文本块里解析出来的结果（供 `--json-card` 报语法/schema 问题）。 */
type ActionCardCandidate =
  | { readonly kind: 'admitted'; readonly block: ActionCardFenceBlock; readonly value: Record<string, unknown> }
  | { readonly kind: 'schema'; readonly block: ActionCardFenceBlock; readonly value: unknown }
  | { readonly kind: 'syntax'; readonly block: ActionCardFenceBlock; readonly error: unknown }

/**
 * 宿主同款选取：扫描全部 `action-card` 围栏，按顺序取第一块「`JSON.parse` 成功且
 * 过宿主 `cardFieldsSchema`」的块。没有围栏时把整段文本当作一块 JSON（兼容直接写
 * JSON 的文件）。没有任何块被宿主接纳时，保留首个语法错误或首个已解析块，供 CLI
 * 报出可操作的诊断；两者都没有返回 `null`。
 */
function actionCardCandidateOf(text: string, options: { readonly allowPlainText?: boolean } = {}): ActionCardCandidate | null {
  const blocks = actionCardFenceBlocksOf(text)
  // 旧 Markdown 卡路径（`--card`）只认真正的围栏，与宿主 `actionCardFences` 一致；
  // `--json-card` 允许直接传一份纯 JSON 文件（没有围栏时整段就是 JSON）。
  if (blocks.length === 0 && options.allowPlainText !== true) return null
  const candidates = blocks.length === 0 ? [plainTextBlockOf(text)] : blocks
  let firstSyntax: { readonly block: ActionCardFenceBlock; readonly error: unknown } | null = null
  let firstParsed: { readonly block: ActionCardFenceBlock; readonly value: unknown } | null = null
  for (const block of candidates) {
    let value: unknown
    try {
      value = JSON.parse(block.text)
    } catch (error) {
      if (firstSyntax === null) firstSyntax = { block, error }
      continue
    }
    const admitted = hostCardFieldsOf(value)
    if (admitted !== null) return { kind: 'admitted', block, value: admitted }
    if (firstParsed === null) firstParsed = { block, value }
  }
  if (firstSyntax !== null) return { kind: 'syntax', block: firstSyntax.block, error: firstSyntax.error }
  if (firstParsed !== null) return { kind: 'schema', block: firstParsed.block, value: firstParsed.value }
  return null
}

/**
 * `action-card` 围栏里的 JSON（模型写卡时附的那一段），没有就是 `null`。
 * 与 `--json-card` 共用 `actionCardCandidateOf`，不再各写一套扫描规则。
 */
function actionCardJsonOf(text: string): Record<string, unknown> | null {
  const candidate = actionCardCandidateOf(text)
  return candidate?.kind === 'admitted' ? candidate.value : null
}

interface Row {
  readonly text: string
  readonly line: number
}

function rowsOf(text: string | null): Row[] {
  if (text === null) return []
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ text: line.trim(), line: index + 1 }))
    .filter(row => row.text !== '' && !row.text.startsWith('#'))
}

/** Markdown 行去掉首尾竖线；普通行的末尾竖线仍是分隔符。 */
function splitCells(line: string): string[] {
  const body = line.startsWith('|') ? line.replace(/^\|/, '').replace(/\|$/, '') : line
  return body.split('|').map(cell => cell.trim())
}

/**
 * JSON 语法错误要报出**行列与附近内容**：模型改错需要知道差在哪一个字符。
 * `JSON.parse` 的报错里带 `position N`，换算成行列后再截一段上下文。
 * 位置是相对围栏内容（已去缩进）的；这里按共享扫描器给出的原文行号/缩进量
 * 映射回原文件，列表项或缩进围栏里的报错不会指错行。
 */
function jsonSyntaxProblem(block: ActionCardFenceBlock, error: unknown): CliProblem {
  const text = block.text
  const message = error instanceof Error ? error.message : String(error)
  const match = /position (\d+)/.exec(message)
  if (match === null) return { code: 'card.json.syntax', message: `不是合法 JSON：${message}` }
  const position = Math.min(Number(match[1]), text.length)
  const before = text.slice(0, position)
  const lines = before.split('\n')
  const lineIndex = lines.length - 1
  const columnInBlock = position - before.lastIndexOf('\n')
  const mappedIndex = Math.min(lineIndex, Math.max(block.lineNumbers.length - 1, 0))
  const line = block.lineNumbers[mappedIndex] ?? 1
  const column = columnInBlock + (block.outdents[mappedIndex] ?? 0)
  const lineText = text.split('\n')[lineIndex] ?? ''
  const from = Math.max(0, columnInBlock - 60)
  const excerpt = lineText.slice(from, from + 160)
  return {
    code: 'card.json.syntax',
    line,
    message: `不是合法 JSON（第 ${line} 行第 ${column} 列）：${message}；附近内容：${excerpt}`,
  }
}

interface JsonCardOutcome {
  readonly problems: readonly CliProblem[]
  /** 黄灯逐条提醒（退出码仍是 0：与发车门只拦红一致）。 */
  readonly warnings: readonly string[]
  readonly notes: readonly string[]
  readonly tasks: number
  readonly probes: number
  /** 本次体检的完整报告（additive：机器读者从它取 8 项各自的 level）。 */
  readonly exam?: ExamReport
}

/** 体检的一条结论 → CLI 的一行问题：`[id] 红 · 标题 · 说明 · 怎么改`。 */
function examProblemOf(item: ExamItem): CliProblem {
  const fix = item.fix === undefined || item.fix.trim() === '' ? '' : ` · 怎么改：${item.fix.trim()}`
  return { code: item.id, message: `${EXAM_LEVEL_LABEL[item.level]} · ${item.title} · ${item.detail}${fix}` }
}

/** 一条黄灯 → 一行 `⚠` 提醒：说清「无法确认」与「不阻断贴卡/发车」。 */
function examWarningOf(item: ExamItem): string {
  const fix = item.fix === undefined || item.fix.trim() === '' ? '' : ` · 怎么改：${item.fix.trim()}`
  return `${EXAM_LEVEL_LABEL[item.level]} · ${item.title} · ${item.detail}${fix}（黄 = 无法确认；只提醒，不阻断贴卡与发车）`
}

/**
 * 出卡自检 → 发车前体检 8 项（判据与 `guard.preflight` 同源）。
 *
 * 为什么必须在这里跑：体检的红灯过去只在 `guard.prepare` 才出现，而那一刻运行目录
 * 还没建、卡已经贴出去了 —— 2026-12-16 的定时卡就是这样到点才发现「什么都没发生」。
 * 这里不复制任何判定：输入按 `guard.preflight` 的同一份载荷行（`handoffPreflightTasksOf` /
 * `handoffPreflightProbesOf`），判定由 `runExam` 做。
 *
 * 只有红算「不通过」并退出 1；黄逐条打成 `⚠` 提醒、退出码仍是 0 —— 与发车门
 * （`examGateOf` 只拦红）同一口径，否则一张「依赖存在但此刻无法确认」的卡会被 CLI
 * 永久挡在门外，而宿主其实允许发车。灰是「未启用/未配置」（第 6 项默认不真跑），
 * 照既有约定既不打印也不阻塞。
 */
async function examOfJsonCard(details: {
  readonly goal: string
  readonly acceptance: string
  readonly tasks: Parameters<typeof handoffPreflightTasksOf>[0]
  readonly probes: Parameters<typeof handoffPreflightProbesOf>[0]
  readonly costEstimate?: string
}, root: string): Promise<{
  readonly exam?: ExamReport
  readonly problems: readonly CliProblem[]
  readonly warnings: readonly string[]
}> {
  let exam: ExamReport
  try {
    exam = await runExam({
      cwd: root,
      goal: details.goal,
      acceptance: details.acceptance,
      tasks: handoffPreflightTasksOf(details.tasks),
      probes: handoffPreflightProbesOf(details.probes),
      ...(details.costEstimate === undefined ? {} : { costEstimate: details.costEstimate }),
    })
  } catch (error) {
    // 体检没跑完 ≠ 没有红灯：环境原因（读不到工作区、解析不了探针）必须显式报出来。
    return {
      problems: [{
        code: 'exam.unknown',
        message: `体检没能完成（${error instanceof Error ? error.message : String(error)}）：未知不等于通过，修好环境后重新自检`,
      }],
      // 体检根本没跑完 = 没有结论，不是「只有黄灯」：这里必须 fail-closed。
      warnings: [],
    }
  }
  return {
    exam,
    problems: exam.items.filter(item => item.level === 'red').map(examProblemOf),
    warnings: exam.items.filter(item => item.level === 'yellow').map(examWarningOf),
  }
}

/**
 * `--json-card`：语法 + `supervisedHandoffCardSchema` + 体检 8 项 + 计划一致性
 * （carryIn 来源 / 落点 vs 基线 / 大小写语义 / --base）一次验完。
 *
 * 为什么是完整 schema 而不是 `JSON.parse` 就够了：宿主那边有两道门 —— `cardFieldsSchema`
 * （块形状）与插件 kind 的 `details` schema（计划本身）。任何一道不过，卡片都会被
 * 静默降级成文本，所以这里两道一起验，验过就等于「贴出去会渲染」。
 *
 * 第三道就是发车口的双绿门：schema 过了不等于这张卡能发车（缺成本量级、验收判不了、
 * 写域不可写、carryIn 来源不可读、落点在基线已存在且内容不同、大小写冲突都只在
 * 这里才看得见）。计划一致性复用宿主的 `preflightPlanAuditOf`，与 `guard.preflight`
 * 同一份判定，CLI 不再只跑 `runExam`。
 */
async function validateJsonCard(path: string, root: string, base: string | null): Promise<JsonCardOutcome> {
  const source = readText(path)
  if (source.trim() === '') {
    return { problems: [{ code: 'card.json.empty', message: `${path} 里没有可解析的 JSON` }], warnings: [], notes: [], tasks: 0, probes: 0 }
  }
  const candidate = actionCardCandidateOf(source, { allowPlainText: true })
  if (candidate === null) {
    return { problems: [{ code: 'card.json.empty', message: `${path} 里没有可解析的 JSON` }], warnings: [], notes: [], tasks: 0, probes: 0 }
  }
  if (candidate.kind === 'syntax') {
    return { problems: [jsonSyntaxProblem(candidate.block, candidate.error)], warnings: [], notes: [], tasks: 0, probes: 0 }
  }
  const result = supervisedHandoffCardSchema.safeParse(candidate.value)
  if (!result.success) {
    // 最多报 12 条：一张卡错到第 13 条时，人需要的是先改前面的，不是一份更长的清单。
    const problems = result.error.issues.slice(0, 12).map(issue => ({
      code: 'card.json.schema',
      message: `${issue.path.length === 0 ? '（根）' : issue.path.join('.')}：${issue.message}`,
    }))
    return { problems, warnings: [], notes: [], tasks: 0, probes: 0 }
  }
  const details = result.data.details
  const [exam, planAudit] = await Promise.all([
    examOfJsonCard(details, root),
    planAuditOfJsonCard(details, root, base),
  ])
  const problems = [...planAudit.problems, ...exam.problems]
  if (problems.length > 0) {
    return {
      problems,
      warnings: exam.warnings,
      notes: planAudit.notes,
      tasks: details.tasks.length,
      probes: details.probes.length,
      ...(exam.exam === undefined ? {} : { exam: exam.exam }),
    }
  }
  const gray = exam.exam === undefined ? 0 : exam.exam.items.filter(item => item.level === 'gray').length
  return {
    problems: [],
    warnings: exam.warnings,
    notes: [
      ...planAudit.notes,
      '语法与 schema 都通过：宿主会把它渲染成 Action Card。',
      (exam.warnings.length === 0 ? '体检 8 项通过' : '体检 8 项没有红灯')
        + (exam.warnings.length === 0
          ? ''
          : `（${String(exam.warnings.length)} 项黄灯只提醒，不阻断贴卡与发车）`)
        + (gray === 0 ? '' : `（${String(gray)} 项灰灯=未启用/未配置，不是通过，也不阻塞）`),
      '本次自检零模型调用、不执行探针：' + ZERO_PROBE_BOUNDARY_NOTE + '。',
    ],
    tasks: details.tasks.length,
    probes: details.probes.length,
    ...(exam.exam === undefined ? {} : { exam: exam.exam }),
  }
}

/**
 * `--json-card` 的计划一致性判定：直接调宿主的 `preflightPlanAuditOf`。
 *
 * 这里只做形状适配（`handoffPreflightTasksOf` / `handoffPreflightProbesOf`，与 Action
 * Card 的 `guard.preflight` 调用同一份）与错误收口，不复制任何 carryIn / landing /
 * case 规则。`--base` 对应宿主的 `worktreeFrom`；不给按 HEAD。
 */
async function planAuditOfJsonCard(details: {
  readonly tasks: Parameters<typeof handoffPreflightTasksOf>[0]
  readonly probes: Parameters<typeof handoffPreflightProbesOf>[0]
}, root: string, base: string | null): Promise<{
  readonly problems: readonly CliProblem[]
  readonly notes: readonly string[]
}> {
  try {
    const audit = await preflightPlanAuditOf({
      cwd: root,
      tasks: handoffPreflightTasksOf(details.tasks),
      // handoffPreflightProbesOf 每条都显式带任务 id（taskId）：与宿主卡片预检
      // `preflightRequestOf` 把 idGiven 记为 true 是同一事实。
      probes: handoffPreflightProbesOf(details.probes).map(probe => ({ ...probe, idGiven: true as const })),
      ...(base === null ? {} : { baseRef: base }),
    })
    return {
      problems: audit.problems.map(problem => ({ code: problem.code, message: problem.message })),
      notes: [...audit.landing.notes],
    }
  } catch (error) {
    // 计划检查没跑完 ≠ 没有问题：环境原因（读不到工作区、git 失败）必须显式报出来。
    return {
      problems: [{
        code: 'plan.unknown',
        message: `计划一致性检查没能完成（${error instanceof Error ? error.message : String(error)}）：未知不等于通过，修好环境后重新自检`,
      }],
      notes: [],
    }
  }
}

interface CliProblem {

  readonly code: string
  readonly line?: number
  readonly message: string
}

interface ParsedTasks {
  readonly problems: CliProblem[]
  readonly tasks: CardPlanTaskView[]
  readonly ids: Set<string>
}

function parseTasks(text: string | null): ParsedTasks {
  const problems: CliProblem[] = []
  const tasks: CardPlanTaskView[] = []
  const ids = new Set<string>()
  for (const row of rowsOf(text)) {
    if (/^任务ID\b/.test(row.text)) continue
    const cells = splitCells(row.text)
    if (cells.length < 4 || cells.length > 5) {
      problems.push({
        code: 'task.columns',
        line: row.line,
        message: `第 ${row.line} 行需要 4 列（任务ID | 标题 | 验收 | scope），可带第 5 列依赖；实际 ${cells.length} 列：${row.text.slice(0, 60)}`,
      })
      continue
    }
    const id = cells[0] ?? ''
    if (!TASK_ID.test(id)) {
      problems.push({ code: 'task.id', line: row.line, message: `第 ${row.line} 行的任务 ID「${id}」不合法` })
      continue
    }
    if (ids.has(id)) {
      problems.push({ code: 'task.id.duplicate', line: row.line, message: `第 ${row.line} 行的任务 ID「${id}」重复：两行会被折叠成一个任务` })
      continue
    }
    ids.add(id)
    const scopeCell = cells[3] ?? ''
    const scope = scopeCell.split(/[,，]/).map(entry => entry.trim()).filter(entry => entry !== '').map(normalizeScopePath)
    if (scope.length === 0) {
      problems.push({ code: 'task.scope.required', line: row.line, message: `第 ${row.line} 行（${id}）的 scope 为空：写域必须显式声明` })
    }
    const depends = cells.length > 4
      ? (cells[4] ?? '').split(/[,，]/).map(entry => entry.trim()).filter(entry => entry !== '')
      : []
    tasks.push({
      id,
      acceptance: (cells[2] ?? '').split(/[;；]\s*/).map(item => item.trim()).filter(item => item !== ''),
      scope,
      ...(depends.length === 0 ? {} : { dependsOn: depends }),
    })
  }
  return { problems, tasks, ids }
}

interface ParsedProbes {
  readonly problems: CliProblem[]
  readonly probes: CardPlanProbeView[]
  readonly commands: string[]
}

function parseProbes(text: string | null, taskIds: Set<string> | null): ParsedProbes {
  const problems: CliProblem[] = []
  const probes: CardPlanProbeView[] = []
  const commands: string[] = []
  for (const row of rowsOf(text)) {
    if (/^任务ID\b/.test(row.text)) continue
    const separator = row.text.indexOf('|')
    if (separator < 0) {
      problems.push({ code: 'probe.columns', line: row.line, message: `第 ${row.line} 行需要「任务ID | 命令」：${row.text.slice(0, 60)}` })
      continue
    }
    const id = row.text.slice(0, separator).trim()
    const command = row.text.slice(separator + 1).trim()
    if (!TASK_ID.test(id)) {
      problems.push({ code: 'probe.id', line: row.line, message: `第 ${row.line} 行的任务 ID「${id}」不合法` })
      continue
    }
    if (taskIds !== null && !taskIds.has(id)) {
      problems.push({ code: 'probe.task.unknown', line: row.line, message: `第 ${row.line} 行（${id}）的探针指向不在任务表中的任务` })
      continue
    }
    if (command === '') {
      problems.push({ code: 'probe.empty', line: row.line, message: `第 ${row.line} 行（${id}）的探针命令为空` })
      continue
    }
    // shell 形状与执行器同一条规则（`shellishProbeArg`），不在这里再写一份。
    const argv = command.trim().split(/\s+/)
    const flagged = shellishProbeArg(argv.slice(1))
    if (SHELL_SYNTAX.test(command) || flagged !== null) {
      problems.push({ code: 'probe.shell', line: row.line, message: `第 ${row.line} 行（${id}）的探针需要 shell 语法（引号/管道/重定向/变量）：${command}` })
      continue
    }
    probes.push({ taskId: id, command })
    commands.push(command)
  }
  return { problems, probes, commands }
}

/** 四个字段的卡块，按字面标签切分。 */
function parseFields(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  let current: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const label = FIELD_LABELS.find(candidate => line.startsWith(`${candidate}：`) || line.startsWith(`${candidate}:`))
    if (label !== undefined) {
      current = label
      values[label] = line.slice(label.length + 1).trim()
      continue
    }
    if (current !== null) values[current] = `${values[current] ?? ''} ${line}`.trim()
  }
  return values
}

/** 矩阵目标必须点到一个运行器能 exec 的命令。 */
function matrixTargetProblem(target: string): CliProblem | null {
  if (SHELL_SYNTAX.test(target)) {
    return { code: 'card.matrix.shell', message: `的探针/命令需要 shell 语法：${target}` }
  }
  const head = target.trim().split(/\s+/)[0] ?? ''
  if (!KNOWN_COMMANDS.has(head) && !head.includes('/') && !PATH_LIKE.test(head)) {
    return { code: 'card.matrix.target', message: `的对应探针/命令不是可执行命令：${target}` }
  }
  return null
}

function parseScenarios(text: string): { problems: CliProblem[]; rows: number } {
  const problems: CliProblem[] = []
  const seen = new Set<string>()
  let rows = 0
  for (const row of rowsOf(text)) {
    if (row.text.startsWith('类别')) continue
    const cells = splitCells(row.text)
    if (cells.length < 3) {
      problems.push({ code: 'card.matrix.columns', line: row.line, message: `第 ${row.line} 行需要「类别 | 场景 | 探针或命令」：${row.text.slice(0, 60)}` })
      continue
    }
    const category = cells[0] ?? ''
    const matched = SCENARIO_CLASSES.find(candidate => category.includes(candidate))
    if (matched === undefined) {
      problems.push({ code: 'card.matrix.category', line: row.line, message: `第 ${row.line} 行的类别「${category}」不是正常/异常/兼容/交互组合之一` })
      continue
    }
    if ((cells[1] ?? '') === '') {
      problems.push({ code: 'card.matrix.scenario', line: row.line, message: `第 ${row.line} 行（${category}）没有场景描述` })
      continue
    }
    // 命令里的 `|` 会把行切成多格：把中间拼回去，shell 检查才看得到真命令。
    const target = (cells.length >= 4 ? cells.slice(2, -1) : cells.slice(2)).join('|').trim()
    if (target === '') {
      problems.push({ code: 'card.matrix.target', line: row.line, message: `第 ${row.line} 行（${category}）没有对应探针或测试命令` })
      continue
    }
    const targetProblem = matrixTargetProblem(target)
    if (targetProblem !== null) {
      problems.push({ ...targetProblem, line: row.line, message: `第 ${row.line} 行（${category}）${targetProblem.message}` })
      continue
    }
    seen.add(matched)
    rows += 1
  }
  const missing = SCENARIO_CLASSES.filter(category => !seen.has(category))
  if (missing.length > 0) {
    problems.push({
      code: 'card.scenarios',
      message: `产品场景矩阵缺少类别：${missing.join('、')}（正常 / 异常 / 兼容 / 交互组合至少各一条）`,
    })
  }
  return { problems, rows }
}

/** `action-card` JSON 计划的解析结果：能用的任务 + 解析中发现的问题。 */
interface ParsedPlan {
  readonly tasks: CardPlanTaskView[]
  readonly problems: CliProblem[]
}

/** 一个字段是不是「全是字符串的数组」；不是就返回 `null`（`undefined` 也算不是）。 */
function stringArrayOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return null
    out.push(entry)
  }
  return out
}

/**
 * 一个字段是不是形状正确的 `carryIn` 数组；不是就返回 `null`。
 *
 * `from` / `path` 一律取 `.trim()` 之后的值（F24）：schema
 * （`supervisedHandoffCarryInSchema`）、发车预检（`preflightRequestOf`）与发车引导
 * （`carryInOf`）都这么做，这里若把原始串放进结果，手写 `" /abs/x "` 这种 JSON 时
 * 同一条声明就会被当成两条不同来源 —— 自检 CLI 与其余入口对同一张卡给出不同结论。
 * 这里的任务 id 不来自本字段（`carryIn` 条目只有 `from`/`path`），任务 id 在上层
 * 已经 trim 过。
 */
function carryInArrayOf(value: unknown): { from: string; path: string }[] | null {
  if (!Array.isArray(value)) return null
  const out: { from: string; path: string }[] = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
    const shaped = entry as Record<string, unknown>
    if (typeof shaped.from !== 'string' || shaped.from.trim() === '') return null
    if (typeof shaped.path !== 'string' || shaped.path.trim() === '') return null
    out.push({ from: shaped.from.trim(), path: shaped.path.trim() })
  }
  return out
}

/**
 * `action-card` JSON 里的计划（携带 carryIn 的那一份）。
 *
 * 为什么畸形任务行必须报出来而不是 `continue` 丢掉（F21）：这份 JSON 是发车时要
 * **冻结**的计划，也是 `carryIn` 唯一的结构化位置。旧实现把解析不了的行静默跳过，
 * 于是「Markdown 表两个任务、JSON 计划只剩一个」的卡会被当成一份完整的计划去判，
 * 后续结论可能把真问题判绿。现在每一行都必须是完整的（`id` 与非空字符串数组
 * `scope` 是必需的，其余字段出现时形状也必须对），否则产出 `card.plan.invalid`
 * 并点名是第几个任务 —— 宁可不发车，也不许用一份比卡更少的计划做判定。
 *
 * 返回 `null` 只表示「这段 JSON 里根本没有任务计划」（例如迁移卡那种 `action-card`
 * 块）：那时退回 Markdown 表，历史卡的行为逐字不变。
 */
function planFromActionCard(json: Record<string, unknown> | null): ParsedPlan | null {
  if (json === null) return null
  const details = json.details
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null
  const tasks = (details as { tasks?: unknown }).tasks
  if (!Array.isArray(tasks)) return null
  const problems: CliProblem[] = []
  const out: CardPlanTaskView[] = []
  for (const [index, item] of tasks.entries()) {
    const position = index + 1
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务不是对象：${JSON.stringify(item).slice(0, 80)}`,
      })
      continue
    }
    const bag = item as Record<string, unknown>
    const rawId = bag.id
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务没有 id（或 id 不是非空字符串），这一行无法参与判定`,
      })
      continue
    }
    const id = rawId.trim()
    const scope = stringArrayOf(bag.scope)
    if (scope === null) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务（${id}）的 scope 不是字符串数组：写域判不出来，这一行无法参与判定`,
      })
      continue
    }
    // 以下字段出现时才校验：缺省是「没写」，不是「写错」。写成错的类型会被静默
    // 丢成空数组，正是这条缺陷要堵的漏报。
    const acceptance = bag.acceptance === undefined ? [] : stringArrayOf(bag.acceptance)
    if (acceptance === null) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务（${id}）的 acceptance 不是字符串数组`,
      })
      continue
    }
    const dependsOn = bag.dependsOn === undefined ? [] : stringArrayOf(bag.dependsOn)
    if (dependsOn === null) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务（${id}）的 dependsOn 不是字符串数组`,
      })
      continue
    }
    const carryIn = bag.carryIn === undefined ? [] : carryInArrayOf(bag.carryIn)
    if (carryIn === null) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务（${id}）的 carryIn 条目形状不对（每条都要有字符串 from 与 path）`,
      })
      continue
    }
    // 任务类型：写了就必须是词表里的合法值之一。拼错的 kind 不能静默丢成 behavior ——
    // 那会让一条声称「只重构」的任务逃过「必须有探针」的判定（同一份规则，
    // 六、（R2）F1），而写卡的人以为自己声明过。
    const kind = bag.kind === undefined ? undefined : isTaskKindOf(bag.kind) ? bag.kind : null
    if (kind === null) {
      problems.push({
        code: 'card.plan.invalid',
        message: `action-card 计划里第 ${position} 个任务（${id}）的 kind 只能是 `
          + `${SUPERVISED_HANDOFF_TASK_KINDS.join('、')}：${JSON.stringify(bag.kind).slice(0, 80)}`,
      })
      continue
    }
    out.push({
      id,
      acceptance,
      scope: scope.map(normalizeScopePath),
      ...(dependsOn.length === 0 ? {} : { dependsOn }),
      ...(carryIn.length === 0 ? {} : { carryIn }),
      ...(kind === undefined ? {} : { kind }),
    })
  }
  return { tasks: out, problems }
}

interface Collected {
  readonly problems: CliProblem[]
  readonly notes: string[]
  readonly checks: { readonly tasks: number; readonly probes: number; readonly fields: number; readonly scenarios: number }
  readonly budget: number
}

async function collect(options: Options): Promise<Collected> {
  const problems: CliProblem[] = []
  const notes: string[] = []
  let tasksText: string | null = null
  let probesText: string | null = null
  let fieldsText: string | null = null
  let matrixText: string | null = null
  let cardMode = false
  let whole = ''

  if (options.card !== null) {
    cardMode = true
    whole = readText(options.card)
    tasksText = fencedAfter(whole, '任务表') ?? fencedAfter(whole, '任务ID | 标题')
    probesText = fencedAfter(whole, '任务ID | 命令') ?? fencedAfter(whole, '探针（')
    fieldsText = fencedAfter(whole, '## 四个字段')
    matrixText = fencedAfter(whole, '## 产品场景矩阵')
  } else if (options.tasks !== null || options.probes !== null) {
    tasksText = options.tasks === null ? null : readText(options.tasks)
    probesText = options.probes === null ? null : readText(options.probes)
    whole = [tasksText ?? '', probesText ?? ''].join('\n')
  } else {
    cardMode = true
    if (process.stdin.isTTY) usage('no card on stdin; pass a file path, --tasks/--probes, or pipe the card')
    whole = readFileSync(0, 'utf8')
    tasksText = fencedAfter(whole, '任务表') ?? fencedAfter(whole, '任务ID | 标题')
    probesText = fencedAfter(whole, '任务ID | 命令') ?? fencedAfter(whole, '探针（')
    fieldsText = fencedAfter(whole, '## 四个字段')
    matrixText = fencedAfter(whole, '## 产品场景矩阵')
  }

  const parsedTasks = parseTasks(tasksText)
  problems.push(...parsedTasks.problems)
  const taskIds = tasksText === null ? null : parsedTasks.ids
  const parsedProbes = parseProbes(probesText, taskIds)
  problems.push(...parsedProbes.problems)

  // 计划级判定：有 `action-card` JSON 时以它为准（那是要冻结的计划，也是 carryIn
  // 唯一的结构化位置）；没有 JSON 时退回任务表，历史卡的行为逐字不变。JSON 里
  // 解析不了的任务行先报 `card.plan.invalid`：残缺的计划不许拿去判绿（F21）。
  const parsedPlan = planFromActionCard(actionCardJsonOf(whole))
  if (parsedPlan !== null) problems.push(...parsedPlan.problems)
  const planTasks = parsedPlan?.tasks ?? parsedTasks.tasks
  // 没有任何任务时，「探针指向不存在的任务」无从判定：任务表缺失本身已经是一条
  // 独立问题（`card.tasks.missing` / `task.table.empty`），再叠一条只会把「没有表」
  // 说成「表里没有这个任务」。探针的存在性解析照旧进行（见下面的 `probeLintOf`）。
  const planProbes = planTasks.length === 0 ? [] : parsedProbes.probes
  // 引入落点冲突（F22）必须在这里就报：同一张卡在自检 CLI、卡片预检、发车预检
  // 三处必须给出同一个结论（R4），而落点冲突过去只在落地入口与发车引导上判，
  // 于是卡里写了 `dependsOn` 时 CLI 会把「两个任务引到同一个落点」判绿。
  // 大小写语义来自全仓唯一的那个辅助函数：在 `--root`（模型实际要跑的目录）上只读
  // 探出来，探不到才退回平台默认。不在这里写第二份平台表达式 —— 平台不等于卷语义，
  // 按平台猜会把「macOS 上大小写敏感的卷」多拦一张卡，也会在「Linux 上大小写不敏感的
  // 挂载」漏判并静默覆盖。
  const caseFacts = await caseInsensitiveFileSystemAt(options.root)
  for (const problem of cardPlanProblemsOf(planTasks, planProbes, {
    caseInsensitive: caseFacts.caseInsensitive,
  })) {
    problems.push({ code: problem.code, message: problem.message })
  }
  for (const problem of acceptanceScopeProblemsOf(planTasks)) {
    problems.push({ code: problem.code, message: problem.message })
  }
  for (const problem of await carryInSourceProblemsOf(planTasks)) {
    problems.push({ code: problem.code, message: problem.message })
  }
  // 引入落点 vs 基线（F29）：落地只做新增，所以「落点在基线里已存在且内容不同」
  // 在发车前就是一条确定的事实。三处共用 `card-lint` 里那一份判定（R4）。
  const landing = await carryInLandingReportOf({
    baseCwd: options.root,
    tasks: planTasks,
    ...(options.base === null ? {} : { baseRef: options.base }),
    caseInsensitive: caseFacts.caseInsensitive,
  })
  for (const problem of landing.problems) problems.push({ code: problem.code, message: problem.message })
  notes.push(...landing.notes)
  // 按**探针数量**判断，而不是按任务数量：只传 `--probes` 时任务表为空，但探针
  // 指向的脚本/工具照样必须解析 —— 过去这里被 `planTasks.length > 0` 挡住，一条
  // 指向不存在脚本的探针被静默放行，发车后才在任务执行时炸。
  if (parsedProbes.probes.length > 0) {
    const linted = await probeLintOf({ root: options.root, tasks: planTasks, probes: parsedProbes.probes })
    for (const problem of linted.problems) problems.push({ code: problem.code, message: problem.message })
    notes.push(...linted.notes)
  }

  if (cardMode) {
    if (tasksText === null || parsedTasks.tasks.length === 0) {
      problems.push({ code: 'card.tasks.missing', message: '交接卡缺少任务表（或表里没有任何有效任务）' })
    }
    if (probesText === null || parsedProbes.probes.length === 0) {
      problems.push({ code: 'card.probes.missing', message: '交接卡缺少探针（或没有任何有效探针）' })
    }
    if (fieldsText === null) {
      problems.push({ code: 'card.fields.missing', message: '交接卡缺少「四个字段」块' })
    }
  } else {
    if (tasksText !== null && parsedTasks.tasks.length === 0) {
      problems.push({ code: 'task.table.empty', message: '任务表文件里没有任何有效任务' })
    }
    if (probesText !== null && parsedProbes.probes.length === 0) {
      problems.push({ code: 'probe.list.empty', message: '探针文件里没有任何有效探针' })
    }
  }

  const fields = fieldsText === null ? {} : parseFields(fieldsText)
  const fieldCount = Object.keys(fields).length
  if (fieldsText !== null && fieldCount === 0) {
    problems.push({ code: 'card.fields', message: '「四个字段」块存在，但没有可识别的 首条任务/目标/验收标准/执行纪律' })
  }
  if (fieldsText !== null) {
    const missingFields = FIELD_LABELS.filter(label => (fields[label] ?? '').trim() === '')
    if (missingFields.length > 0) {
      problems.push({ code: 'card.fields.missing', message: `四个字段缺少：${missingFields.join('、')}` })
    }
  }

  let budget = options.budget
  // 预算来自**编译期常量**，不读目标仓库的文档：`docs/` 不随 npm 包发布，别人的
  // 仓库里也没有这份文档，而交接技能注入的命令只给 `--card` 与 `--root`。旧实现
  // 读不到文档就报 `budget.unknown` 退出 1，等于插件装到别家仓库后自检永远过不去。
  if (budget === null) budget = CARD_FIELD_BUDGET
  for (const [label, value] of Object.entries(fields)) {
    if (value.length > budget) {
      problems.push({ code: 'card.field-budget', message: `「${label}」有 ${value.length} 字符，超过 ${budget} 字符上限` })
    }
  }

  let scenarios = 0
  if (cardMode) {
    if (matrixText === null) {
      problems.push({ code: 'card.scenarios', message: '交接卡缺少「产品场景矩阵」：至少声明正常 / 异常 / 兼容 / 交互组合四类' })
    } else {
      const parsed = parseScenarios(matrixText)
      problems.push(...parsed.problems)
      scenarios = parsed.rows
    }
  }

  for (const phrase of FORBIDDEN_PHRASES) {
    if (whole.includes(phrase)) problems.push({ code: 'card.forbidden', message: `交接卡含禁用词「${phrase}」` })
  }

  return {
    problems,
    notes,
    checks: { tasks: parsedTasks.tasks.length, probes: parsedProbes.probes.length, fields: fieldCount, scenarios },
    budget,
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  // `--json-card` 是一条独立的路径：只验一张已经写好的卡，不做正文/预算/探针那一套。
  if (options.jsonCard !== null) {
    const outcome = await validateJsonCard(options.jsonCard, options.root, options.base)
    const ok = outcome.problems.length === 0
    if (options.json) {
      process.stdout.write(`${JSON.stringify({
        ok,
        checks: { tasks: outcome.tasks, probes: outcome.probes, fields: 0, scenarios: 0 },
        problems: outcome.problems,
        ...(outcome.warnings.length === 0 ? {} : { warnings: outcome.warnings }),
        notes: outcome.notes,
        ...(outcome.exam === undefined ? {} : { exam: outcome.exam }),
      })}\n`)
    } else if (ok) {
      console.log(`✅ Action Card JSON 通过（${outcome.tasks} 个任务、${outcome.probes} 条探针）`)
      for (const note of outcome.notes) console.log(`  · ${note}`)
      for (const warning of outcome.warnings) console.log(`  ⚠ ${warning}`)
    } else {
      console.log(`❌ Action Card JSON 有 ${outcome.problems.length} 个问题：`)
      for (const problem of outcome.problems) {
        const where = problem.line === undefined ? '' : `（第 ${problem.line} 行）`
        console.log(`  · [${problem.code}]${where} ${problem.message}`)
      }
      for (const warning of outcome.warnings) console.log(`  ⚠ ${warning}`)
    }
    process.exit(ok ? 0 : 1)
  }
  const result = await collect(options)
  const ok = result.problems.length === 0
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      ok,
      budget: result.budget,
      checks: result.checks,
      problems: result.problems,
      notes: result.notes,
    })}\n`)
  } else if (ok) {
    console.log(`✅ 交接卡检查通过（${result.checks.tasks} 个任务、${result.checks.probes} 条探针、${result.checks.fields} 个字段）`)
    for (const note of result.notes) console.log(`  · ${note}`)
  } else {
    console.log(`❌ 交接卡检查发现 ${result.problems.length} 个问题：`)
    for (const problem of result.problems) {
      const where = problem.line === undefined ? '' : `（第 ${problem.line} 行）`
      console.log(`  · [${problem.code}]${where} ${problem.message}`)
    }
  }
  process.exit(ok ? 0 : 1)
}

try {
  await main()
} catch (error) {
  if (error instanceof UsageError) {
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ ok: false, problems: [{ code: 'usage', message: error.message }] })}\n`)
    }
    console.error('usage: guard-card-lint [--card <path>] [--tasks <path>] [--probes <path>] [--json-card <path>] [--root <dir>] [--base <ref>] [--budget <n>] [--json]')
    console.error(`  ${error.message}`)
    process.exit(2)
  }
  throw error
}

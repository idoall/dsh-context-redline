/**
 * 体检 8 项的执行层：把用户口径的 8 条判据落成一份 ExamReport。
 *
 * 判据本身（词表、阈值、指纹、双绿门）全部在 shared/redline-exam，本文件**只做 IO 与
 * 归并**：写域可不可写要读盘、依赖在不在要解析 PATH、自动检查要真跑一次。三处 IO 之外
 * 的每一个结论都来自别的模块已经存在的那一份判定 —— 探针命令复用 preflightProbeCheck，
 * 写域复用 scopePathStateOf / acceptanceScopeProblemsOf / cardPlanProblemsOf，
 * 绝不在这里写第二套规则（docs/26 R4：CLI、卡片预检、发车预检、体检四处同一结论）。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { redlineOk } from '../shared/redline-route'
import type { RedlineOpHandler } from './redline-domain'
import { runCommand } from './goal-supervisor/probes'
import { acceptanceScopeProblemsOf, cardPlanProblemsOf, type CardPlanTaskView } from '../shared/redline-card-plan'
import {
  EXAM_PROBE_TIMEOUT_MS,
  EXAM_PROBE_TOTAL_MS,
  EXAM_REPORT_FILES,
  EXAM_REPORT_JSON,
  EXAM_REPORT_MD,
  REDLINE_EXAM_ITEMS,
  REDLINE_EXAM_VERSION,
  acceptanceProblemsOf,
  costEstimateProblemsOf,
  examFingerprint,
  examReportOfItems,
  goalProblemsOf,
  humanActionHitsOf,
  type ExamEvidence,
  type ExamItem,
  type ExamItemId,
  type ExamLevel,
  type ExamReport,
} from '../shared/redline-exam'
import {
  cardPlanTasksOf,
  isGitInternalScope,
  preflightProbeCheck,
  runPreflight,
  scopePathStateOf,
  type PreflightCheck,
  type PreflightProbe,
  type PreflightSession,
  type PreflightTask,
} from './redline-preflight-ops'

/** 一条要体检的自动检查（探针）。id 缺省时与预检一样回退成命令本身。 */
export interface ExamProbe {
  readonly id?: string
  readonly cmd: string
  readonly args?: readonly string[]
}

/** 一次体检的输入。形状与发车预检同源，只是按 8 项归并。 */
export interface ExamRequest {
  readonly cwd: string
  /** 卡的目标原文；缺省 = 旧调用方没提供，第 1 项记灰（没问 ≠ 目标为空）。 */
  readonly goal?: string
  readonly acceptance: string
  readonly tasks?: readonly PreflightTask[]
  readonly probes?: readonly ExamProbe[]
  readonly costEstimate?: string
  /** 缺省 = 不真跑（零副作用）；true 才逐条执行探针。 */
  readonly dryRun?: boolean
  /** 卡上自带的判据指纹；给了就必须与当前常量一致。 */
  readonly expectedFingerprint?: string
  /** 已经算过的依赖类检查（模型探活等）：只归并，不重算。 */
  readonly dependencyChecks?: readonly PreflightCheck[]
}

function titleOf(id: ExamItemId): string {
  const entry = REDLINE_EXAM_ITEMS.find(item => item.id === id)
  if (entry === undefined) throw new Error('unknown exam item ' + id)
  return entry.title
}

function acceptanceTextsOf(request: ExamRequest): string[] {
  const texts = [request.acceptance]
  for (const task of request.tasks ?? []) {
    if (task.acceptance !== undefined) texts.push(task.acceptance)
  }
  return texts.filter(text => text.trim() !== '')
}

function probesOf(probes: readonly ExamProbe[] | undefined): PreflightProbe[] {
  return (probes ?? []).map((probe) => {
    const id = probe.id?.trim() ?? ''
    return {
      id: id === '' ? probe.cmd : id,
      idGiven: id !== '',
      cmd: probe.cmd,
      args: probe.args ?? [],
    }
  })
}

/* ------------------------------------------------------------------------- *
 * 第 1 项 · 目标外人能听懂，且有「完成的样子」
 * ------------------------------------------------------------------------- */

function goalItemOf(request: ExamRequest): ExamItem {
  const title = titleOf('goal.readable')
  if (request.goal === undefined) {
    return {
      id: 'goal.readable',
      level: 'gray',
      title,
      detail: '调用方没有提供目标原文（旧客户端）：这一项无法判定，按未提供记灰',
      evidence: { skipped: 'goal absent' },
    }
  }
  const acceptance = acceptanceTextsOf(request).join('；')
  const problems = goalProblemsOf(request.goal, acceptance)
  if (problems.length > 0) {
    return {
      id: 'goal.readable',
      level: 'red',
      title,
      detail: problems.join('；'),
      fix: '把目标写成一句外人能听懂的话，并写清做完后的可指认结果（文件/命令/数字）；目标不清就不发车，回去改目标',
      evidence: { match: request.goal },
    }
  }
  return {
    id: 'goal.readable',
    level: 'green',
    title,
    detail: '目标 ' + String(request.goal.trim().length) + ' 字，验收 '
      + String(acceptanceTextsOf(request).length) + ' 条：外人能看出做到什么算完成',
  }
}

/* ------------------------------------------------------------------------- *
 * 第 2 项 · 每条验收都能被机器判定
 * ------------------------------------------------------------------------- */

function acceptanceItemOf(request: ExamRequest): ExamItem {
  const title = titleOf('acceptance.machine')
  const texts = acceptanceTextsOf(request)
  if (texts.length === 0) {
    return {
      id: 'acceptance.machine',
      level: 'gray',
      title,
      detail: '没有验收文本可判：验收缺失本身由第 1 项报红，这里记灰',
      evidence: { skipped: 'acceptance absent' },
    }
  }
  const problems = acceptanceProblemsOf(texts)
  if (problems.length > 0) {
    const lines = problems.map((problem) => {
      const clause = '「' + problem.clause + '」'
      return problem.kind === 'vague'
        ? '验收 ' + clause + ' 只有主观描述「' + String(problem.match) + '」，机器判不了'
        : '验收 ' + clause + ' 没有任何可复核的锚点（命令、路径、数字或退出码）'
    })
    return {
      id: 'acceptance.machine',
      level: 'red',
      title,
      detail: lines.join('；'),
      fix: '把这条验收改成可判定的：点名命令与退出码、文件路径、或带单位的数字阈值（例如 pnpm test 退出码 0）',
      evidence: { match: problems.map(problem => problem.clause).join('；') },
    }
  }
  return {
    id: 'acceptance.machine',
    level: 'green',
    title,
    detail: String(texts.length) + ' 条验收都带机器可复核的锚点（命令/路径/数字/退出码）',
  }
}

/* ------------------------------------------------------------------------- *
 * 第 3 项 · 产出物在允许改且可写的路径
 * ------------------------------------------------------------------------- */

async function scopeItemOf(request: ExamRequest, tasks: readonly PreflightTask[]): Promise<ExamItem> {
  const title = titleOf('scope.writable')
  const views: CardPlanTaskView[] = cardPlanTasksOf(tasks)
  const entries = [...new Set(tasks.flatMap(task => task.scope))]
  if (entries.length === 0) {
    return {
      id: 'scope.writable',
      level: 'gray',
      title,
      detail: '没有任务写域，无法判定产出物落在哪',
      evidence: { skipped: 'no scope' },
    }
  }
  const outside = acceptanceScopeProblemsOf(views).map(problem => problem.message)
  // 危险/过宽/不可写的写域：cardPlanProblemsOf 里与 scope 有关的那几条是唯一判定，
  // 这里只筛出来，不另写「什么样的 scope 才算安全」。
  const planScope = cardPlanProblemsOf(views, [])
    .filter(problem => problem.code === 'task.scope.unsafe' || problem.code === 'task.scope.broad')
    .map(problem => problem.message)
  const gitInternal = entries.filter(entry => isGitInternalScope(entry))
    .map(entry => 'scope「' + entry + '」指向 git 内部目录，不能当交付物')
  const blocked: string[] = []
  for (const entry of entries) {
    const state = await scopePathStateOf(request.cwd, entry)
    if (state.kind === 'blocked') blocked.push('scope「' + entry + '」的上级 ' + state.at + ' 已经是文件，永远写不进去')
  }
  const problems = [...new Set([...outside, ...planScope, ...gitInternal, ...blocked])]
  if (problems.length > 0) {
    return {
      id: 'scope.writable',
      level: 'red',
      title,
      detail: problems.join('；'),
      fix: '把这些路径改到允许写、且上级是目录的位置，并确保验收点名的每个产出物都在该任务写域内',
      evidence: { paths: entries },
    }
  }
  return {
    id: 'scope.writable',
    level: 'green',
    title,
    detail: String(entries.length) + ' 条写域都可写；验收点名的产出物全部落在写域内',
  }
}

/* ------------------------------------------------------------------------- *
 * 第 4 项 · 依赖现在就有
 * ------------------------------------------------------------------------- */

async function dependencyItemOf(
  request: ExamRequest,
  tasks: readonly PreflightTask[],
  probes: readonly PreflightProbe[],
): Promise<ExamItem> {
  const title = titleOf('deps.available')
  const rows: { readonly id: string; readonly level: ExamLevel; readonly detail: string }[] = []
  if (probes.length > 0) {
    const check = await preflightProbeCheck(request.cwd, probes, tasks)
    rows.push({ id: check.id, level: check.level, detail: check.detail })
  }
  for (const check of request.dependencyChecks ?? []) {
    if (check.level === 'gray') continue
    rows.push({ id: check.id, level: check.level, detail: check.detail })
  }
  const reds = rows.filter(row => row.level === 'red')
  if (reds.length > 0) {
    return {
      id: 'deps.available',
      level: 'red',
      title,
      detail: '依赖现在拿不到：' + reds.map(row => row.detail).join('；'),
      fix: '把缺失的命令/脚本/接口/凭据补到现在就能用（或改用本机已有的东西）；补不齐就标「这张卡做不了」，不要发车',
      evidence: { command: probes.map(probe => [probe.cmd, ...probe.args].join(' ')).join('; ') },
    }
  }
  const yellows = rows.filter(row => row.level === 'yellow')
  if (yellows.length > 0) {
    return {
      id: 'deps.available',
      level: 'yellow',
      title,
      detail: '依赖存在但无法现在确认：' + yellows.map(row => row.detail).join('；'),
      fix: '按上面每一条把命令改成可执行的，或让接口/凭据在发车前就能验证',
    }
  }
  if (rows.length === 0) {
    return {
      id: 'deps.available',
      level: 'gray',
      title,
      detail: '没有配置探针或模型接口，没有可确认的依赖',
      evidence: { skipped: 'no dependency check' },
    }
  }
  return {
    id: 'deps.available',
    level: 'green',
    title,
    detail: String(probes.length) + ' 个探针命令与 ' + String(rows.length) + ' 项依赖检查现在都能解析',
  }
}

/* ------------------------------------------------------------------------- *
 * 第 5 项 · 只能人或 CI 做的事
 * ------------------------------------------------------------------------- */

function humanStepItemOf(request: ExamRequest, tasks: readonly PreflightTask[]): ExamItem {
  const title = titleOf('human.steps')
  const texts = [request.goal ?? '', request.acceptance]
  for (const task of tasks) {
    texts.push(task.acceptance ?? '', ...task.scope)
  }
  const hits = humanActionHitsOf(texts.join('\n'))
  if (hits.length > 0) {
    const lines = hits.map(hit => '「' + hit.clause + '」里有「' + hit.term + '」')
    return {
      id: 'human.steps',
      level: 'red',
      title,
      detail: '这些事只能由人或 CI 做，自动化永远做不完：' + lines.join('；'),
      fix: '把这一段拆出卡外，写成交接说明（谁在什么时机做），卡内只保留自动能完成的验收',
      evidence: { match: hits[0]?.clause ?? '' },
    }
  }
  return {
    id: 'human.steps',
    level: 'green',
    title,
    detail: '目标、验收与任务文本里没有发现只能人或 CI 做的动作',
  }
}

/* ------------------------------------------------------------------------- *
 * 第 6 项 · 自动检查出卡时真跑一次
 * ------------------------------------------------------------------------- */

function clipOutput(outcome: { readonly stdout: string; readonly stderr: string }): string {
  return (outcome.stdout + outcome.stderr).trim().slice(0, 200)
}

async function probeRunItemOf(
  request: ExamRequest,
  probes: readonly PreflightProbe[],
): Promise<ExamItem> {
  const title = titleOf('probes.ran')
  if (request.dryRun !== true) {
    return {
      id: 'probes.ran',
      level: 'gray',
      title,
      detail: '未真跑（预检默认零副作用）；需要确认探针真的能过时，显式传 dryRun:true',
      evidence: { skipped: 'dryRun off' },
    }
  }
  if (probes.length === 0) {
    return {
      id: 'probes.ran',
      level: 'gray',
      title,
      detail: '没有配置探针：没有可真跑的自动检查',
      evidence: { skipped: 'no probe' },
    }
  }
  const deadline = Date.now() + EXAM_PROBE_TOTAL_MS
  const failures: string[] = []
  let passed = 0
  let last: ExamEvidence | undefined
  for (const probe of probes) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      failures.push('探针 ' + probe.id + '：整轮真跑超过 ' + String(EXAM_PROBE_TOTAL_MS) + ' ms，未执行')
      continue
    }
    const timeout = Math.min(EXAM_PROBE_TIMEOUT_MS, remaining)
    const outcome = await runCommand(probe.cmd, probe.args, request.cwd, timeout)
    const command = [probe.cmd, ...probe.args].join(' ')
    if (outcome.kind === 'ok') {
      const output = clipOutput(outcome)
      last = { command, exitCode: outcome.code, ...(output === '' ? {} : { output }) }
      if (outcome.code === 0) passed += 1
      else failures.push('探针 ' + probe.id + '（' + command + '）退出码 ' + String(outcome.code)
        + (output === '' ? '' : '：' + output))
      continue
    }
    last = { command, exitCode: null }
    failures.push('探针 ' + probe.id + '（' + command + '）' + (outcome.kind === 'missing'
      ? '命令不存在'
      : outcome.kind === 'timeout'
        ? '超时（' + String(timeout) + ' ms）'
        : outcome.kind === 'overflow' ? '输出超过上限' : '无法执行：' + outcome.detail))
  }
  if (failures.length > 0) {
    return {
      id: 'probes.ran',
      level: 'red',
      title,
      detail: '自动检查跑不过：' + failures.join('；'),
      fix: '把跑不过的探针修到退出码 0（或删掉这条检查）；跑不过就不发车',
      ...(last === undefined ? {} : { evidence: last }),
    }
  }
  return {
    id: 'probes.ran',
    level: 'green',
    title,
    detail: String(passed) + ' 条自动检查真跑过，退出码都是 0',
    ...(last === undefined ? {} : { evidence: last }),
  }
}

/* ------------------------------------------------------------------------- *
 * 第 7 项 · 成本量级
 * ------------------------------------------------------------------------- */

function costItemOf(request: ExamRequest): ExamItem {
  const title = titleOf('cost.estimate')
  const problems = costEstimateProblemsOf(request.costEstimate)
  if (problems.length > 0) {
    return {
      id: 'cost.estimate',
      level: 'red',
      title,
      detail: problems.join('；'),
      fix: '在卡里补一个预估花费（例如「约 20 万 tokens / 半天」）；这只是提醒，不设上限、不影响发车预算',
    }
  }
  return {
    id: 'cost.estimate',
    level: 'green',
    title,
    detail: '预估花费：' + String(request.costEstimate).trim(),
    evidence: { match: String(request.costEstimate).trim() },
  }
}

/* ------------------------------------------------------------------------- *
 * 第 8 项 · 运行期判据与出卡预检同一套
 * ------------------------------------------------------------------------- */

function sameSourceItemOf(request: ExamRequest): ExamItem {
  const title = titleOf('criteria.same-source')
  const current = examFingerprint()
  const expected = request.expectedFingerprint?.trim() ?? ''
  if (expected !== '' && expected !== current) {
    return {
      id: 'criteria.same-source',
      level: 'red',
      title,
      detail: '卡上的判据指纹 ' + expected.slice(0, 8) + ' 与运行期 ' + current.slice(0, 8)
        + ' 不一致：这张卡是按另一套判据出的，运行期结论不能拿来背书',
      fix: '用当前版本重新体检这张卡，再把新的体检报告带进发车',
      evidence: { match: expected },
    }
  }
  return {
    id: 'criteria.same-source',
    level: 'green',
    title,
    detail: '判据版本 ' + REDLINE_EXAM_VERSION + '，指纹 ' + current.slice(0, 16)
      + '：出卡预检与运行期读的是同一个常量',
  }
}

/**
 * 跑完 8 项体检。
 *
 * 第 1/2/5/7/8 项是纯判定，第 3/4/6 项才做 IO；顺序固定为常量里的顺序，报告因此可
 * 逐项比对。任何单项都不抛错：IO 异常落成该单项的红，而不是让整份体检失败 ——
 * 一份体检失败不等于「没有红灯」。
 */
export async function runExam(request: ExamRequest): Promise<ExamReport> {
  const tasks = request.tasks ?? []
  const probes = probesOf(request.probes)
  const byId = new Map<ExamItemId, ExamItem>()
  byId.set('goal.readable', goalItemOf(request))
  byId.set('acceptance.machine', acceptanceItemOf(request))
  byId.set('human.steps', humanStepItemOf(request, tasks))
  byId.set('cost.estimate', costItemOf(request))
  byId.set('criteria.same-source', sameSourceItemOf(request))
  const [scope, deps, ran] = await Promise.all([
    scopeItemOf(request, tasks).catch((error: unknown): ExamItem => ({
      id: 'scope.writable',
      level: 'red',
      title: titleOf('scope.writable'),
      detail: '写域检查没跑成：' + (error instanceof Error ? error.message : String(error)),
      fix: '确认工作区可读后重新体检',
    })),
    dependencyItemOf(request, tasks, probes).catch((error: unknown): ExamItem => ({
      id: 'deps.available',
      level: 'red',
      title: titleOf('deps.available'),
      detail: '依赖检查没跑成：' + (error instanceof Error ? error.message : String(error)),
      fix: '确认工作区与 PATH 可读后重新体检',
    })),
    probeRunItemOf(request, probes),
  ])
  byId.set('scope.writable', scope)
  byId.set('deps.available', deps)
  byId.set('probes.ran', ran)
  const items = REDLINE_EXAM_ITEMS.map(item => byId.get(item.id) as ExamItem)
  return examReportOfItems(items)
}

/** 预检现场 → 体检输入。两个入口读的是同一份解析结果。 */
export function examRequestOfSession(session: PreflightSession): ExamRequest {
  const request = session.request
  return {
    cwd: session.cwd,
    ...(request.goal === undefined ? {} : { goal: request.goal }),
    acceptance: request.acceptance,
    tasks: request.tasks,
    probes: request.probes.map(probe => ({
      ...(probe.idGiven ? { id: probe.id } : {}),
      cmd: probe.cmd,
      args: probe.args,
    })),
    ...(request.costEstimate === undefined ? {} : { costEstimate: request.costEstimate }),
    ...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
    ...(request.expectedExamFingerprint === undefined
      ? {}
      : { expectedFingerprint: request.expectedExamFingerprint }),
  }
}

/* ------------------------------------------------------------------------- *
 * 报告落盘
 * ------------------------------------------------------------------------- */

const LEVEL_LABEL: Readonly<Record<ExamLevel, string>> = {
  green: '绿',
  yellow: '黄',
  red: '红',
  gray: '灰',
}

function evidenceTextOf(evidence: ExamEvidence | undefined): string {
  if (evidence === undefined) return ''
  const parts: string[] = []
  if (evidence.path !== undefined) parts.push('路径 ' + evidence.path)
  if (evidence.paths !== undefined && evidence.paths.length > 0) parts.push('路径 ' + evidence.paths.join('、'))
  if (evidence.command !== undefined) parts.push('命令 ' + evidence.command)
  if (evidence.exitCode !== undefined) parts.push('退出码 ' + String(evidence.exitCode))
  if (evidence.match !== undefined) parts.push('命中 ' + evidence.match)
  if (evidence.output !== undefined) parts.push('输出 ' + evidence.output)
  if (evidence.skipped !== undefined) parts.push('跳过原因 ' + evidence.skipped)
  return parts.join('；')
}

/** 人读版：每条一行 —— 结论 + 证据 + 怎么改（docs/30 的落盘契约）。 */
export function renderExamMarkdown(report: ExamReport): string {
  const red = report.items.filter(item => item.level === 'red').length
  const lines = [
    '# 发车前体检',
    '',
    '- 判据版本：' + report.version,
    '- 判据指纹：' + report.fingerprint,
    '- 结论：' + (red === 0 ? '通过（无红灯）' : '不通过：' + String(red) + ' 项红灯'),
    '',
    '| # | 结论 | 项目 | 说明 | 证据 | 怎么改 |',
    '| - | - | - | - | - | - |',
  ]
  report.items.forEach((item, index) => {
    const cells = [
      String(index + 1),
      LEVEL_LABEL[item.level],
      item.title,
      item.detail,
      evidenceTextOf(item.evidence),
      item.fix ?? '',
    ].map(cell => cell.replace(/\|/g, '\\|'))
    lines.push('| ' + cells.join(' | ') + ' |')
  })
  lines.push('')
  return lines.join('\n')
}

/** 把报告写进运行目录（preflight.json 机器读、preflight.md 人读）。 */
export async function writeExamReport(root: string, report: ExamReport): Promise<string[]> {
  await mkdir(root, { recursive: true })
  await writeFile(join(root, EXAM_REPORT_JSON), JSON.stringify(report, null, 2) + '\n', 'utf8')
  await writeFile(join(root, EXAM_REPORT_MD), renderExamMarkdown(report), 'utf8')
  return [...EXAM_REPORT_FILES]
}

/* ------------------------------------------------------------------------- *
 * RPC · guard.preflight（报告 + 体检 8 项）
 * ------------------------------------------------------------------------- */

/**
 * guard.preflight 的新入口：历史 checks 一个字不改，回答里多一个 exam。
 *
 * 为什么体检不在 redline-preflight-ops 里算：那份文件被体检模块反过来 import（复用
 * 探针/写域/计划判定），两个模块互相 import 会成环。这里做一层薄组合，解析只发生一次。
 */
export const guardPreflightWithExam: RedlineOpHandler = async ({ ctx, call }) => {
  const outcome = await runPreflight(ctx, call)
  if (!outcome.ok) return outcome.envelope
  const exam = await runExam({
    ...examRequestOfSession(outcome.session),
    dependencyChecks: outcome.report.checks.filter(check => check.id.startsWith('models.')),
  })
  return redlineOk({ ...outcome.report, exam })
}

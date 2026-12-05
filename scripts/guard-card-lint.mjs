#!/usr/bin/env node
/**
 * `guard-card-lint` — mechanical teeth for the handoff card's self-check.
 *
 * A model that "eye-balls" a card ships an empty scope, two tasks writing the
 * same file, or a probe that needs a shell, and the failure only shows up after
 * a supervised run has already started. This script reads the card (or a bare
 * task table / probe list) and returns a deterministic verdict:
 *
 *   0 = the card is lintable and passes
 *   1 = the card has problems (each with a stable `code`)
 *   2 = the invocation itself is wrong (bad flag, missing value, unreadable input)
 *
 * It never writes, never runs a probe, and never resolves a command through a
 * shell. The per-field character budget is read from its single source
 * (docs/13's "每段最长 N 字符"), not restated here; `--budget` exists only so a
 * fixture root can be linted without that document.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/**
 * A phrase that turns a card into a promise nobody can keep. Kept short and
 * literal: a lint whose banned list is long enough to be ambiguous is a lint
 * everybody learns to bypass.
 */
export const FORBIDDEN_PHRASES = Object.freeze([
  '自动合并',
  '无需验收',
  '不用测试',
  '跳过验收',
  '只测正常路径',
  '大概可以',
  '应该没问题',
])

/** Shell syntax a whitespace-split, shell-free probe can never need. */
const SHELL_SYNTAX = /["'`$|&;<>(){}\\]|~/
const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
/** A product acceptance set that only covers the happy path is not a matrix. */
const SCENARIO_CLASSES = ['正常', '异常', '兼容', '交互']
/** A matrix target must at least name a tool a runner can exec. */
const KNOWN_COMMANDS = new Set([
  'node', 'pnpm', 'pnpx', 'npm', 'npx', 'bun', 'deno',
  'vitest', 'tsc', 'oxlint', 'tsdown', 'python', 'python3', 'cargo', 'go', 'make', 'bash', 'sh',
])
const SCRIPT_EXT = /\.(?:mjs|cjs|js|ts|tsx|mts|cts)$/
const PATH_LIKE = /\/|\.(?:mjs|cjs|js|ts|tsx|mts|cts)$/
const FIELD_LABELS = ['首条任务', '目标', '验收标准', '执行纪律']

class UsageError extends Error {}

function usage(message) {
  throw new UsageError(message)
}

function parseArgs(argv) {
  const options = { card: null, tasks: null, probes: null, json: false, root: process.cwd(), budget: null }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--card' || arg === '--tasks' || arg === '--probes' || arg === '--root' || arg === '--budget') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) usage(`missing value for ${arg}`)
      index += 1
      if (arg === '--budget') {
        if (!/^\d+$/.test(value) || Number(value) <= 0) usage('--budget must be a positive integer')
        options.budget = Number(value)
      } else if (arg === '--root') {
        options.root = resolve(value)
      } else {
        options[arg.slice(2)] = resolve(value)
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
  if (positional.length === 1) {
    if (positional[0] !== '-') {
      if (options.card !== null || options.tasks !== null || options.probes !== null) {
        usage('a positional card cannot be combined with --card/--tasks/--probes')
      }
      options.card = resolve(positional[0])
    }
  }
  if (options.card !== null && (options.tasks !== null || options.probes !== null)) {
    usage('--card cannot be combined with --tasks/--probes')
  }
  return options
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    usage(`cannot read ${path}`)
  }
}

/** The first fenced block after `marker`, trimmed; `null` when either is absent. */
function fencedAfter(text, marker) {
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

function rowsOf(text) {
  if (text === null) return []
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ text: line.trim(), line: index + 1 }))
    .filter(row => row.text !== '' && !row.text.startsWith('#'))
}

/** Markdown rows lose their wrapping pipes; a plain row's trailing `|` is a delimiter. */
function splitCells(line) {
  const body = line.startsWith('|')
    ? line.replace(/^\|/, '').replace(/\|$/, '')
    : line
  return body.split('|').map(cell => cell.trim())
}

/** Same normalization as `git.ts:normalizeScopePath` (dot/empty segments drop). */
function normalizeScope(path) {
  const trimmed = path.trim().replace(/\\/g, '/')
  const absolute = trimmed.startsWith('/')
  const joined = trimmed.split('/').filter(segment => segment !== '' && segment !== '.').join('/')
  return absolute ? `/${joined}` : joined
}

/** Same predicate as `scope.ts:isSafeScopePath`; a divergence is a bug. */
function safeScope(path) {
  if (path === '' || path.length > 300) return false
  if (isAbsolute(path) || /^[A-Za-z]:(?:\/|$)/.test(path)) return false
  return !path.split('/').includes('..')
}

/** Same predicate as `scope.ts:isBroadScopePath`; a divergence is a bug. */
function broadScope(path) {
  if (path === '' || path === '.') return true
  if (path.startsWith('**')) return true
  const head = path.split('/')[0] ?? ''
  if (head === '' || head === '.' || head === '..' || /[*?]/.test(head)) return true
  return !path.includes('/') && /[*?]/.test(path)
}

function literalPrefix(path) {
  const segments = path.split('/')
  const out = []
  for (const segment of segments) {
    if (/[*?[\]]/.test(segment)) break
    out.push(segment)
  }
  return out.join('/')
}

function contains(parent, child) {
  return parent !== '' && (child === parent || child.startsWith(parent + '/'))
}

/** Two declared write domains overlap when one can reach the other's path. */
function scopesOverlap(left, right) {
  const a = normalizeScope(left)
  const b = normalizeScope(right)
  if (a === b) return true
  const prefixA = literalPrefix(a)
  const prefixB = literalPrefix(b)
  return contains(prefixA, b) || contains(prefixB, a) || contains(prefixA, prefixB) || contains(prefixB, prefixA)
}

function parseTasks(text) {
  const problems = []
  const tasks = []
  const ids = new Set()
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
    const scope = scopeCell.split(/[,，]/).map(entry => entry.trim()).filter(entry => entry !== '').map(normalizeScope)
    if (scope.length === 0) {
      problems.push({ code: 'task.scope.required', line: row.line, message: `第 ${row.line} 行（${id}）的 scope 为空：写域必须显式声明` })
    }
    for (const entry of scope) {
      if (!safeScope(entry)) {
        problems.push({ code: 'task.scope.unsafe', line: row.line, message: `第 ${row.line} 行（${id}）的 scope「${entry}」不是工作区内相对路径` })
      } else if (broadScope(entry)) {
        problems.push({ code: 'task.scope.broad', line: row.line, message: `第 ${row.line} 行（${id}）的 scope「${entry}」是顶层通配，等于不限制写域` })
      }
    }
    tasks.push({ id, scope, line: row.line, depends: cells.length > 4 ? cells[4] ?? '' : '' })
  }
  for (let left = 0; left < tasks.length; left += 1) {
    for (let right = left + 1; right < tasks.length; right += 1) {
      const a = tasks[left]
      const b = tasks[right]
      for (const scopeA of a.scope) {
        for (const scopeB of b.scope) {
          if (!scopesOverlap(scopeA, scopeB)) continue
          problems.push({
            code: 'task.scope.overlap',
            line: b.line,
            message: `${a.id} 与 ${b.id} 的写域重叠：「${scopeA}」与「${scopeB}」`,
          })
        }
      }
    }
  }
  for (const task of tasks) {
    for (const dependency of task.depends.split(/[,，]/).map(entry => entry.trim()).filter(Boolean)) {
      if (!ids.has(dependency)) {
        problems.push({ code: 'task.depends.unknown', line: task.line, message: `${task.id} 依赖的「${dependency}」不在任务表中` })
      }
    }
  }
  return { problems, tasks: tasks.length, ids, list: tasks }
}

/** Same glob matching rule as `git.ts:matchesGlob` for planned-script scope checks. */
function matchesScopeGlob(path, glob) {
  const normalized = normalizeScope(glob)
  if (normalized === '' || normalized === '.') return false
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0000/g, '.*')
  const last = normalized.split('/').at(-1) ?? ''
  const suffix = /^[^./][^/]*\.[A-Za-z0-9]+$/.test(last)
  const branches = /[^/]$/.test(escaped) && suffix ? '' : '(?:/.*)?'
  return new RegExp(`^${escaped}${branches}$`).test(path)
}

function plannedScriptCovered(target, taskId, taskList) {
  if (taskId === null || taskList === null) return false
  if (isAbsolute(target)) return false
  const normalized = normalizeScope(target)
  if (normalized === '' || normalized.split('/').includes('..')) return false
  const byId = new Map(taskList.map(task => [task.id, task]))
  const start = byId.get(taskId)
  if (start === undefined) return false
  const queue = [start]
  const visited = new Set([taskId])
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    if (current.scope.some(glob => !broadScope(glob) && matchesScopeGlob(normalized, glob))) {
      return true
    }
    for (const dep of current.depends.split(/[,，]/).map(entry => entry.trim()).filter(Boolean)) {
      if (visited.has(dep)) continue
      visited.add(dep)
      const pred = byId.get(dep)
      if (pred !== undefined) queue.push(pred)
    }
  }
  return false
}

function packageScripts(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    return parsed?.scripts !== null && typeof parsed?.scripts === 'object' ? parsed.scripts : {}
  } catch {
    return null
  }
}

function scriptExists(root, target) {
  if (isAbsolute(target)) return false
  return existsSync(resolve(root, target))
}

function firstOperand(tokens, from) {
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--') continue
    if (token.startsWith('-')) continue
    return token
  }
  return null
}

/** `node <script>` / `pnpm exec <tool>` / `pnpm [run] <script>` must resolve. */
function probeTargetProblem(command, root, taskId = null, taskList = null) {
  const tokens = command.trim().split(/\s+/)
  const head = tokens[0]
  if (head === 'node') {
    const target = firstOperand(tokens, 1)
    if (target === null || !PATH_LIKE.test(target)) return null
    if (scriptExists(root, target) || plannedScriptCovered(target, taskId, taskList)) return null
    return { code: 'probe.script.missing', message: `探针的 node 脚本不存在：${target}` }
  }
  if (head === 'pnpm' || head === 'pnpx') {
    // `pnpm --dir sub exec <tool>` must not hide the tool behind an option:
    // scan for the subcommand instead of assuming it is tokens[1].
    const subIndex = tokens.findIndex((token, index) => index > 0 && (token === 'exec' || token === 'run'))
    if (subIndex > 0) {
      const target = firstOperand(tokens, subIndex + 1)
      if (target === null) return null
      if (tokens[subIndex] === 'exec') {
        if (PATH_LIKE.test(target)) {
          if (scriptExists(root, target) || plannedScriptCovered(target, taskId, taskList)) return null
          return { code: 'probe.script.missing', message: `探针的 pnpm exec 脚本不存在：${target}` }
        }
        return existsSync(join(root, 'node_modules', '.bin', target))
          ? null
          : { code: 'probe.tool.missing', message: `探针的 pnpm exec 目标未安装：${target}` }
      }
      const scripts = packageScripts(root)
      return scripts !== null && typeof scripts[target] === 'string'
        ? null
        : { code: 'probe.script.missing', message: `package.json 没有脚本：${target}` }
    }
    const bare = firstOperand(tokens, 1)
    if (bare === null) return null
    const scripts = packageScripts(root)
    if (scripts !== null && typeof scripts[bare] === 'string') return null
    return existsSync(join(root, 'node_modules', '.bin', bare))
      ? null
      : { code: 'probe.tool.missing', message: `探针的 pnpm 目标未安装：${bare}` }
  }
  return null
}

function parseProbes(text, root, taskIds, taskList = null) {
  const problems = []
  let count = 0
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
    count += 1
    if (SHELL_SYNTAX.test(command)) {
      problems.push({ code: 'probe.shell', line: row.line, message: `第 ${row.line} 行（${id}）的探针需要 shell 语法（引号/管道/重定向/变量）：${command}` })
      continue
    }
    const target = probeTargetProblem(command, root, id, taskList)
    if (target !== null) problems.push({ code: target.code, line: row.line, message: `第 ${row.line} 行（${id}）${target.message}` })
  }
  return { problems, count }
}

/** The four-field card block, split by its literal labels. */
function parseFields(text) {
  const values = {}
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const label = FIELD_LABELS.find(candidate => line.startsWith(`${candidate}：`) || line.startsWith(`${candidate}:`))
    if (label !== undefined) {
      current = label
      values[label] = line.slice(label.length + 1).trim()
      continue
    }
    if (current !== null) values[current] = `${values[current]} ${line}`.trim()
  }
  return values
}

/**
 * The product-scenario matrix: four classes, each bound to a probe or test
 * command. A row whose category is outside the four (and `交互组合`, which
 * contains `交互`) is not a fifth class; it is a row nobody can count.
 */
function matrixTargetProblem(target, root) {
  if (SHELL_SYNTAX.test(target)) {
    return { code: 'card.matrix.shell', message: `的探针/命令需要 shell 语法：${target}` }
  }
  const head = target.trim().split(/\s+/)[0] ?? ''
  if (!KNOWN_COMMANDS.has(head) && !head.includes('/') && !PATH_LIKE.test(head)) {
    return { code: 'card.matrix.target', message: `的对应探针/命令不是可执行命令：${target}` }
  }
  return probeTargetProblem(target, root)
}

function parseScenarios(text, root) {
  const problems = []
  const seen = new Set()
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
    // A `|` inside the command splits the row into extra cells; rejoin the
    // middle so the shell check sees the real command instead of its prefix.
    const target = (cells.length >= 4 ? cells.slice(2, -1) : cells.slice(2)).join('|').trim()
    if (target === '') {
      problems.push({ code: 'card.matrix.target', line: row.line, message: `第 ${row.line} 行（${category}）没有对应探针或测试命令` })
      continue
    }
    const targetProblem = matrixTargetProblem(target, root)
    if (targetProblem !== null) {
      problems.push({ code: targetProblem.code, line: row.line, message: `第 ${row.line} 行（${category}）${targetProblem.message}` })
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

function budgetOf(root) {
  try {
    const text = readFileSync(join(root, 'docs', '13-context-migration.md'), 'utf8')
    const match = /每段最长\s*(\d+)\s*字符/.exec(text)
    return match === null ? null : Number(match[1])
  } catch {
    return null
  }
}

function collect(options) {
  const problems = []
  let tasksText = null
  let probesText = null
  let fieldsText = null
  let matrixText = null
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

  const taskResult = parseTasks(tasksText)
  problems.push(...taskResult.problems)
  const taskIds = tasksText === null ? null : taskResult.ids
  const taskList = tasksText === null ? null : taskResult.list
  const probeResult = parseProbes(probesText, options.root, taskIds, taskList)
  problems.push(...probeResult.problems)

  if (cardMode) {
    if (tasksText === null || taskResult.tasks === 0) {
      problems.push({ code: 'card.tasks.missing', message: '交接卡缺少任务表（或表里没有任何有效任务）' })
    }
    if (probesText === null || probeResult.count === 0) {
      problems.push({ code: 'card.probes.missing', message: '交接卡缺少探针（或没有任何有效探针）' })
    }
    if (fieldsText === null) {
      problems.push({ code: 'card.fields.missing', message: '交接卡缺少「四个字段」块' })
    }
  } else {
    if (tasksText !== null && taskResult.tasks === 0) {
      problems.push({ code: 'task.table.empty', message: '任务表文件里没有任何有效任务' })
    }
    if (probesText !== null && probeResult.count === 0) {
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
  if (budget === null) {
    budget = budgetOf(options.root)
    if (budget === null && fieldCount > 0) {
      problems.push({ code: 'budget.unknown', message: '无法从 docs/13-context-migration.md 读到「每段最长 N 字符」预算，拒绝凭默认值放行' })
    }
  }
  if (budget !== null) {
    for (const [label, value] of Object.entries(fields)) {
      if (value.length > budget) {
        problems.push({ code: 'card.field-budget', message: `「${label}」有 ${value.length} 字符，超过 ${budget} 字符上限` })
      }
    }
  }

  let scenarios = 0
  if (cardMode) {
    if (matrixText === null) {
      problems.push({ code: 'card.scenarios', message: '交接卡缺少「产品场景矩阵」：至少声明正常 / 异常 / 兼容 / 交互组合四类' })
    } else {
      const parsed = parseScenarios(matrixText, options.root)
      problems.push(...parsed.problems)
      scenarios = parsed.rows
    }
  }

  for (const phrase of FORBIDDEN_PHRASES) {
    if (whole.includes(phrase)) problems.push({ code: 'card.forbidden', message: `交接卡含禁用词「${phrase}」` })
  }

  return { problems, checks: { tasks: taskResult.tasks, probes: probeResult.count, fields: fieldCount, scenarios }, budget: budget ?? 0 }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const result = collect(options)
  const ok = result.problems.length === 0
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok, budget: result.budget, checks: result.checks, problems: result.problems })}\n`)
  } else if (ok) {
    console.log(`✅ 交接卡检查通过（${result.checks.tasks} 个任务、${result.checks.probes} 条探针、${result.checks.fields} 个字段）`)
  } else {
    console.log(`❌ 交接卡检查发现 ${result.problems.length} 个问题：`)
    for (const problem of result.problems) console.log(`  · [${problem.code}] ${problem.message}`)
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
    console.error(`usage: guard-card-lint [--card <path>] [--tasks <path>] [--probes <path>] [--root <dir>] [--budget <n>] [--json]`)
    console.error(`  ${error.message}`)
    process.exit(2)
  }
  throw error
}

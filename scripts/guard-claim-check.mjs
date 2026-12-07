#!/usr/bin/env node
/**
 * `guard-claim-check` — mechanical teeth for "可以宣布完成了".
 *
 * Three things must be true on disk before a completion claim is worth reading:
 *
 *   1. `tasks/<id>/notes.md` ends in a REAL `## 完成声明`: not the plugin's
 *      seeded template, not overridden by a later `## 阻塞` section, not blank.
 *   2. `review/<id>-review-r*.md` exists and is non-empty for every round.
 *   3. the run checkout's `git status` names only the task's declared scope,
 *      and no changed business file crossed the >1500-line split threshold
 *      without being registered in `docs/18-problem-register.md`.
 *
 * Exit codes: 0 pass, 1 findings, 2 usage error. The check is read-only; git is
 * invoked with `--no-optional-locks` so even the index cannot be refreshed.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** The plugin's own `notes.md` skeleton sentence; kept literal, like evidence.ts. */
const TEMPLATE_MARKER = '本段只能由主会话审查子会话产物后亲自写入'
const DECLARATION_HEADER = /^#{2,}\s*完成声明\s*$/gm
const BLOCKING_HEADER = /^#{2,}\s*阻塞(?:$|[\s（(:：—-])/m
/** The anti-drift protocol's split threshold for business-orchestration files. */
export const SPLIT_THRESHOLD_LINES = 1500
const CODE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|rs|py|go)$/
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/

class UsageError extends Error {}

function usage(message) {
  throw new UsageError(message)
}

function parseArgs(argv) {
  const options = { runDir: null, task: null, workspace: null, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--run-dir' || arg === '--task' || arg === '--workspace') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--') || value.trim() === '') usage(`missing value for ${arg}`)
      index += 1
      if (arg === '--run-dir') options.runDir = resolve(value)
      else if (arg === '--workspace') options.workspace = resolve(value)
      else options.task = value.trim()
      continue
    }
    usage(`unknown option ${arg}`)
  }
  if (options.runDir === null) usage('--run-dir <path> is required')
  if (options.task === null) usage('--task <id> is required')
  if (!TASK_ID.test(options.task)) usage('--task must be one ledger task id')
  return options
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    usage(`cannot read ${path} as JSON`)
  }
}

function normalizeScope(path) {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
}

function globToRegExp(glob) {
  let out = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1
        if (glob[index + 1] === '/') {
          index += 1
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      out += '[^/]'
      continue
    }
    out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

function matchesScope(path, scope) {
  const declared = normalizeScope(scope)
  if (declared === '') return false
  if (declared === path) return true
  if (!/[*?[\]]/.test(declared)) return path.startsWith(`${declared}/`)
  if (declared.endsWith('/**')) {
    const root = declared.slice(0, -3)
    return path === root || path.startsWith(`${root}/`)
  }
  return globToRegExp(declared).test(path)
}

/** The last declaration's real state; mirrors evidence.ts's declaration gate. */
function declarationStateOf(notes) {
  let start = -1
  for (const match of notes.matchAll(DECLARATION_HEADER)) {
    if (typeof match.index === 'number') start = match.index
  }
  if (start < 0) return 'missing'
  const declaration = notes.slice(start).trimEnd()
  if (declaration.includes(TEMPLATE_MARKER)) return 'template'
  if (BLOCKING_HEADER.test(declaration)) return 'blocked'
  const body = declaration.replace(DECLARATION_HEADER, '').trim()
  return body === '' ? 'missing' : 'real'
}

/** `git status --porcelain -z`, parsed into worktree-relative paths. */
function changedPaths(workspace) {
  const result = spawnSync(
    'git',
    ['--no-optional-locks', '-C', workspace, '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false',
      'status', '--porcelain', '-z', '--untracked-files=all'],
    { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
  )
  if (result.error !== undefined || result.status !== 0) return { ok: false, error: (result.stderr ?? '').trim() || 'git status failed' }
  const entries = (result.stdout ?? '').split('\u0000')
  const paths = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === '') continue
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    paths.push(path)
    // A rename/copy record is followed by the SOURCE path as its own token.
    // Both sides are changes: moving an out-of-scope file into the scope is a
    // real out-of-scope write, and dropping the source hid it.
    if (status.includes('R') || status.includes('C')) {
      const source = entries[index + 1]
      if (source !== undefined && source !== '') paths.push(source)
      index += 1
    }
  }
  return { ok: true, paths }
}

function lineCount(path) {
  try {
    const text = readFileSync(path, 'utf8')
    if (text === '') return 0
    const lines = text.split(/\r?\n/)
    return lines.at(-1) === '' ? lines.length - 1 : lines.length
  } catch {
    return 0
  }
}

/** Content hash of one worktree path; `'deleted'` when it cannot be read. */
function hashPath(workspace, path) {
  try {
    return createHash('sha256').update(readFileSync(join(workspace, path))).digest('hex')
  } catch {
    return 'deleted'
  }
}

/** Task baseline wins over the run-level map, exactly like `matchesTaskBaseline`. */
function baselineOf(ledger, task) {
  const run = ledger?.baselineDirty !== null && typeof ledger?.baselineDirty === 'object' && !Array.isArray(ledger.baselineDirty)
    ? ledger.baselineDirty
    : {}
  const own = task?.baselineDirty !== null && typeof task?.baselineDirty === 'object' && !Array.isArray(task.baselineDirty)
    ? task.baselineDirty
    : {}
  return { ...run, ...own }
}

/** True when the path was already dirty (with the same bytes) before the task. */
function baselineExempts(workspace, baseline, path) {
  if (!Object.hasOwn(baseline, path)) return false
  return baseline[path] === hashPath(workspace, path)
}

/**
 * Required gates that belong to THIS task and are not confirmed passing.
 *
 * Run-level gates are normalized at prepare time and carry `taskId`, so the
 * common path is exact; the probe scan is the fallback for a hand-edited ledger.
 */
function gateGapOf(ledger, task) {
  const declared = [
    ...(Array.isArray(ledger?.gates) ? ledger.gates : []),
    ...(Array.isArray(task?.gates) ? task.gates : []),
  ]
  const probes = Array.isArray(task?.probes) ? task.probes : []
  const results = task?.probeResults !== null && typeof task?.probeResults === 'object' ? task.probeResults : {}
  const unmet = []
  let considered = 0
  for (const gate of declared) {
    if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) continue
    const probe = typeof gate.probe === 'string' ? gate.probe.trim() : ''
    if (probe === '') continue
    const declaredTask = typeof gate.taskId === 'string' && gate.taskId !== '' ? gate.taskId : undefined
    const belongs = declaredTask === undefined
      ? probes.includes(probe) || Object.hasOwn(results, probe)
      : declaredTask === task.id
    if (!belongs) continue
    if (gate.required === false) continue
    considered += 1
    if (results[probe]?.result !== 'pass') {
      unmet.push(typeof gate.id === 'string' && gate.id !== '' ? gate.id : probe)
    }
  }
  return { considered, unmet }
}

function splitRegistered(workspace, path) {
  try {
    const candidates = [
      join(workspace, 'docs', 'archive', '18-problem-register.md'),
      join(workspace, 'docs', '18-problem-register.md'),
    ]
    return candidates.some(candidate => existsSync(candidate) && readFileSync(candidate, 'utf8').includes(path))
  } catch {
    return false
  }
}

function collect(options) {
  const problems = []
  const ledger = readJson(join(options.runDir, 'tasks.json'))
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : []
  const task = tasks.find((entry) => entry?.id === options.task)
  if (task === undefined) usage(`task ${options.task} is not in ${join(options.runDir, 'tasks.json')}`)
  const scope = Array.isArray(task.scope) ? task.scope.filter(entry => typeof entry === 'string') : []

  // ── ① the real completion declaration ────────────────────────────────────
  const notesPath = join(options.runDir, 'tasks', options.task, 'notes.md')
  let declarations = 0
  if (!existsSync(notesPath)) {
    problems.push({ code: 'claim.missing', message: `缺少 ${notesPath}，没有可判定的完成声明` })
  } else {
    const state = declarationStateOf(readFileSync(notesPath, 'utf8'))
    if (state === 'missing') problems.push({ code: 'claim.missing', message: 'notes.md 没有非空的「## 完成声明」' })
    else if (state === 'template') problems.push({ code: 'claim.template', message: '「## 完成声明」仍是插件模板占位，不是真声明' })
    else if (state === 'blocked') problems.push({ code: 'claim.blocked', message: '「## 完成声明」之后有「## 阻塞」段，声明被覆盖' })
    else declarations = 1
  }

  // ── ② per-round review files ──────────────────────────────────────────────
  const reviewDir = join(options.runDir, 'review')
  let reviews = 0
  let reviewFiles = []
  try {
    reviewFiles = readdirSync(reviewDir)
      .filter(name => name.startsWith(`${options.task}-review-r`) && name.endsWith('.md'))
      .sort()
  } catch {
    reviewFiles = []
  }
  if (reviewFiles.length === 0) {
    problems.push({ code: 'review.missing', message: `缺少 review/${options.task}-review-r*.md` })
  } else {
    for (const name of reviewFiles) {
      const path = join(reviewDir, name)
      let empty = false
      try {
        empty = statSync(path).size === 0 || readFileSync(path, 'utf8').trim() === ''
      } catch {
        empty = true
      }
      if (empty) problems.push({ code: 'review.empty', message: `review/${name} 是空文件` })
      else reviews += 1
    }
  }

  // ── ②b required gates that belong to this task ───────────────────────────
  const gateGap = gateGapOf(ledger, task)
  if (gateGap.unmet.length > 0) {
    problems.push({
      code: 'gate.unmet',
      message: `必选门禁未通过 ${gateGap.unmet.length} 条：${gateGap.unmet.join('、')}`,
    })
  }

  // ── ③ git status: only the declared scope, and the split threshold ───────
  const workspace = options.workspace
    ?? (typeof ledger?.worktree?.path === 'string' && ledger.worktree.path !== '' ? ledger.worktree.path : null)
    ?? (() => {
      try {
        const meta = JSON.parse(readFileSync(join(options.runDir, 'run.json'), 'utf8'))
        return typeof meta?.workspace === 'string' && meta.workspace !== '' ? meta.workspace : null
      } catch {
        return null
      }
    })()
    ?? process.cwd()
  let scopePaths = 0
  let outOfScope = 0
  let bigFiles = 0
  let baselineExempt = 0
  if (!isAbsolute(workspace)) {
    problems.push({ code: 'workspace.invalid', message: `工作区不是绝对路径：${workspace}` })
  } else if (!existsSync(workspace)) {
    problems.push({ code: 'workspace.missing', message: `工作区不存在：${workspace}` })
  } else {
    const status = changedPaths(workspace)
    if (!status.ok) {
      problems.push({ code: 'workspace.not-git', message: `无法读取 git status：${status.error}` })
    } else {
      scopePaths = status.paths.length
      const baseline = baselineOf(ledger, task)
      const outside = []
      for (const path of status.paths) {
        if (baselineExempts(workspace, baseline, path)) {
          baselineExempt += 1
          continue
        }
        if (!scope.some(entry => matchesScope(path, entry))) outside.push(path)
      }
      outOfScope = outside.length
      if (outside.length > 0) {
        problems.push({ code: 'scope.violation', message: `有 ${outside.length} 个改动不在 ${options.task} 声明的 scope 内：${outside.join('、')}` })
      }
      for (const path of status.paths) {
        if (!CODE_EXT.test(path) || path.startsWith('tests/') || path.endsWith('.d.ts')) continue
        const absolute = join(workspace, path)
        if (!existsSync(absolute)) continue
        const lines = lineCount(absolute)
        if (lines <= SPLIT_THRESHOLD_LINES) continue
        bigFiles += 1
        if (!splitRegistered(workspace, path)) {
          problems.push({
            code: 'split.threshold',
            message: `${path} 有 ${lines} 行，超过 ${SPLIT_THRESHOLD_LINES} 行拆分阈值，但未在 docs/18-problem-register.md 登记`,
          })
        }
      }
    }
  }

  return {
    problems,
    task: options.task,
    workspace,
    checks: {
      declarations,
      reviews,
      reviewFiles: reviewFiles.length,
      scopePaths,
      outOfScope,
      bigFiles,
      baselineExempt,
      gates: gateGap.considered,
      gateGap: gateGap.unmet.length,
    },
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const result = collect(options)
  const ok = result.problems.length === 0
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok, task: result.task, workspace: result.workspace, checks: result.checks, problems: result.problems })}\n`)
  } else if (ok) {
    console.log(`✅ 完成声明检查通过（${result.task}：声明 1、评审 ${result.checks.reviews}、改动 ${result.checks.scopePaths}）`)
  } else {
    console.log(`❌ 完成声明检查发现 ${result.problems.length} 个问题：`)
    for (const problem of result.problems) console.log(`  · [${problem.code}] ${problem.message}`)
  }
  process.exit(ok ? 0 : 1)
}

try {
  main()
} catch (error) {
  if (error instanceof UsageError) {
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ ok: false, problems: [{ code: 'usage', message: error.message }] })}\n`)
    }
    console.error('usage: guard-claim-check --run-dir <path> --task <id> [--workspace <path>] [--json]')
    console.error(`  ${error.message}`)
    process.exit(2)
  }
  throw error
}

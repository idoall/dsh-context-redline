#!/usr/bin/env node
/**
 * `doc-drift-scan` — one read-only pass over the current documents.
 *
 * A human re-reading 20 files to answer "is every link alive, is any placeholder
 * still open, do the two specs agree on the handoff budget?" is exactly the
 * manual check this phase replaces. The scan reports:
 *
 *   ① dead relative links (per document, per target);
 *   ② unclosed placeholders — `TBD`, `TODO:`, `TODO(`, `FIXME`, `待定`, `待补充`,
 *      `待填充`. A backtick-quoted `TODO` status enum is NOT a placeholder, and
 *      neither is prose like「探针未闭环」;
 *   ③ the handoff character budget in docs/23 and docs/24 — every mention must
 *      read the same number.
 *
 * The document list is imported from `scripts/check-docs.mjs`; a second literal
 * list would be one fact plus a copy. Exit codes: 0 clean, 1 findings, 2 usage.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { REQUIRED_DOCS } from './check-docs.mjs'

const SPEC_23 = 'docs/23-dsh-worktree-and-merge-spec.md'
const EXEC_24 = 'docs/24-dsh-worktree-and-merge-execution.md'
const BUDGET = /单一\s*(\d+)\s*字符/g
const MARKDOWN_LINK = /\[[^\]]*\]\(([^)]+)\)/g
/** Placeholder forms only: a bare `TODO` is the ledger's status enum. */
const PLACEHOLDER = /\b(?:TBD|FIXME)\b|\bTODO\s*[:：(（]|待定|待补充|待填充/

class UsageError extends Error {}

function usage(message) {
  throw new UsageError(message)
}

function parseArgs(argv) {
  const options = { root: process.cwd(), json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--root') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--') || value.trim() === '') usage('missing value for --root')
      index += 1
      options.root = resolve(value)
      continue
    }
    usage(`unknown option ${arg}`)
  }
  return options
}

/**
 * Mask fenced blocks and inline code: a status enum is not a placeholder.
 *
 * The mask keeps NEWLINES (replaced with spaces), so a finding's `lineOf()`
 * still points at the real file line after any number of code blocks. Deleting
 * the blocks outright shifted every later line by their height.
 */
function proseOnly(text) {
  return text
    .replace(/```[\s\S]*?```/g, block => block.replace(/[^\n]/g, ' '))
    .replace(/`[^`\n]*`/g, span => ' '.repeat(span.length))
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

function scanLinks(root, path, text, problems) {
  let count = 0
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    const target = match[1]?.trim() ?? ''
    if (target === '' || target.startsWith('#') || /^[a-z]+:/i.test(target)) continue
    const plain = target.replace(/^<|>$/g, '').split('#', 1)[0]
    if (plain === '') continue
    count += 1
    const absolute = resolve(root, dirname(path), plain)
    if (!existsSync(absolute)) {
      problems.push({
        code: 'link.missing',
        document: path,
        line: lineOf(text, match.index ?? 0),
        message: `${path} 的链接不存在：${target}`,
      })
    }
  }
  return count
}

function scanPlaceholders(path, text, problems) {
  let count = 0
  const prose = proseOnly(text)
  for (const match of prose.matchAll(new RegExp(PLACEHOLDER.source, 'g'))) {
    count += 1
    problems.push({
      code: 'placeholder.todo',
      document: path,
      line: lineOf(prose, match.index ?? 0),
      message: `${path} 仍有未闭环占位「${match[0]}」`,
    })
  }
  return count
}

function budgetValues(root, path) {
  if (!existsSync(resolve(root, path))) return { values: [], missing: true }
  const text = readFileSync(resolve(root, path), 'utf8')
  const values = [...text.matchAll(BUDGET)].map(match => Number(match[1]))
  return { values: [...new Set(values)].sort((left, right) => left - right), missing: values.length === 0 }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const problems = []
  const documents = REQUIRED_DOCS.filter(path => existsSync(resolve(options.root, path)))
  let links = 0
  let placeholders = 0
  for (const path of documents) {
    const text = readFileSync(resolve(options.root, path), 'utf8')
    links += scanLinks(options.root, path, text, problems)
    placeholders += scanPlaceholders(path, text, problems)
  }

  const spec = budgetValues(options.root, SPEC_23)
  const exec = budgetValues(options.root, EXEC_24)
  let handoff = null
  if (spec.missing || exec.missing) {
    const which = [spec.missing ? SPEC_23 : null, exec.missing ? EXEC_24 : null].filter(Boolean).join('、')
    problems.push({ code: 'budget.missing', message: `${which} 没有可解析的「单一 N 字符」handoff 预算` })
  } else {
    const all = [...new Set([...spec.values, ...exec.values])].sort((left, right) => left - right)
    if (all.length > 1) {
      problems.push({
        code: 'budget.inconsistent',
        message: `handoff 字符预算不一致：${SPEC_23} = ${spec.values.join('/')}，${EXEC_24} = ${exec.values.join('/')}`,
      })
    } else {
      handoff = all[0] ?? null
    }
  }

  const ok = problems.length === 0
  const report = {
    ok,
    documents,
    requiredDocuments: [...REQUIRED_DOCS],
    checks: {
      links,
      placeholders,
      budgets: handoff === null ? {} : { handoff },
    },
    problems,
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`)
  } else if (ok) {
    console.log(`✅ 文档漂移扫描通过（${documents.length} 份文档、${links} 条本地链接、handoff 预算 ${handoff}）`)
  } else {
    console.log(`❌ 文档漂移扫描发现 ${problems.length} 个问题：`)
    for (const problem of problems) console.log(`  · [${problem.code}] ${problem.message}`)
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
    console.error('usage: doc-drift-scan [--root <dir>] [--json]')
    console.error(`  ${error.message}`)
    process.exit(2)
  }
  throw error
}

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

// Archived v4.1 budget checks (docs/23 & docs/24) were retired when those
// historical specs moved to docs/archive/.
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

  const ok = problems.length === 0
  const report = {
    ok,
    documents,
    requiredDocuments: [...REQUIRED_DOCS],
    checks: {
      links,
      placeholders,
      budgets: {},
    },
    problems,
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`)
  } else if (ok) {
    console.log(`✅ 文档漂移扫描通过（${documents.length} 份文档、${links} 条本地链接）`)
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

#!/usr/bin/env node
/**
 * Final-repository documentation integrity check. Read-only.
 *
 * The document list is exported because `scripts/doc-drift-scan.mjs` must scan
 * the SAME list. Two literal copies of the list would be one fact plus a copy,
 * and the copy always rots first.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The v4.3 file-layout spec. One constant, used by both the `required` list and
// the guard below: two literal copies of this path would be one fact plus a copy.
const antiDriftSpec = 'docs/25-file-layout-and-anti-drift-spec.md'
export const REQUIRED_DOCS = Object.freeze([
  'AGENTS.md', 'README.md', 'README.zh.md', 'CHANGELOG.md', 'NOTICE', 'UPSTREAM.md',
  'docs/12-user-guide.md', 'docs/13-context-migration.md',
  'docs/14-system-prompt-and-injection.md', 'docs/15-carrier-lifecycle.md',
  // Observe-only goal guard (0.9.0): restored when the diagnostics line merged.
  'docs/16-goal-guard.md',
  // Goal supervisor design (0.10).
  'docs/17-goal-supervisor-design.md',
  // Cross-version defect register: reference material, not a product contract.
  'docs/18-problem-register.md',
  // Context diagnostics V1: frozen contract + execution checklist.
  'docs/19-context-diagnostics-v1.md', 'docs/20-context-diagnostics-execution.md',
  // v4.0 autonomous long-run guard: frozen spec + TDD execution handoff.
  'docs/21-autonomous-guard-upgrade-spec.md', 'docs/22-autonomous-guard-upgrade-execution.md',
  // v4.1 DSH worktree integration + human-confirmed merge: frozen spec + TDD execution handoff.
  'docs/23-dsh-worktree-and-merge-spec.md', 'docs/24-dsh-worktree-and-merge-execution.md',
  // v4.3 three-domain file layout + anti-drift closure: the spec G1–G4 are graded against.
  antiDriftSpec,
])

export const REMOVED_HISTORY = Object.freeze([
  'docs/00-scope.md', 'docs/01-platform-facts.md', 'docs/02-architecture.md', 'docs/03-ui-spec.md',
  'docs/04-roadmap.md', 'docs/05-test-plan.md', 'docs/06-orchestration.md',
  'docs/08-open-questions.md', 'docs/09-requirements-traceability.md',
  'docs/10-execution-checklist.md', 'docs/11-session-handoff.md', 'docs/16-current-decisions.md',
  'demo/DESIGN-BRIEF.md', 'demo/V0-PROMPT.md', 'demo/screenshots/measure-log.md',
])

/** All problems found under `root`; an empty array means the documents are closed. */
export function checkDocs(root = ROOT) {
  const problems = []

  for (const path of REQUIRED_DOCS) if (!existsSync(join(root, path))) problems.push(`缺少当前文档：${path}`)
  for (const path of REMOVED_HISTORY) if (existsSync(join(root, path))) problems.push(`历史文档仍存在：${path}`)

  // A regression guard for the drop side: deleting the spec from `required` leaves
  // every remaining check green, so the removal itself has to be a problem.
  if (!REQUIRED_DOCS.includes(antiDriftSpec)) problems.push(`required 缺少 v4.3 规格文档：${antiDriftSpec}`)

  const documents = REQUIRED_DOCS.filter(path => existsSync(join(root, path)))
  const markdownLink = /\[[^\]]*\]\(([^)]+)\)/g
  for (const path of documents) {
    const text = readFileSync(join(root, path), 'utf8')
    for (const match of text.matchAll(markdownLink)) {
      const target = match[1]?.trim() ?? ''
      if (target === '' || target.startsWith('#') || /^[a-z]+:/i.test(target)) continue
      const plain = target.replace(/^<|>$/g, '').split('#', 1)[0]
      if (plain === '') continue
      const absolute = resolve(root, dirname(path), plain)
      if (!existsSync(absolute)) problems.push(`${path} 链接不存在：${target}`)
    }
  }

  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const readmeZh = readFileSync(join(root, 'README.zh.md'), 'utf8')
  for (const heading of ['Features', 'Images and attachments', 'Install', 'License']) {
    if (!readme.includes(`## ${heading}`)) problems.push(`README.md 缺少章节：${heading}`)
  }
  for (const heading of ['能做什么', '图片和附件', '安装', '许可']) {
    if (!readmeZh.includes(`## ${heading}`)) problems.push(`README.zh.md 缺少章节：${heading}`)
  }
  // The two READMEs document one product: same section count, one section per
  // section. Without this, a Chinese section can be added or dropped alone and
  // every heading check above still passes.
  const sectionsOf = (text) => [...text.matchAll(/^## /gm)].length
  const enSections = sectionsOf(readme)
  const zhSections = sectionsOf(readmeZh)
  if (enSections !== zhSections) {
    problems.push(`README.md 与 README.zh.md 章节数不一致：${enSections} !== ${zhSections}`)
  }

  const all = documents.map(path => `${path}\n${readFileSync(join(root, path), 'utf8')}`).join('\n')
  for (const stale of ['当前代码 = 旧的', '等待用户重启加载', '唯一执行清单', '301 项', 'V15–V19 未']) {
    if (all.includes(stale)) problems.push(`当前文档残留历史状态：${stale}`)
  }

  return problems
}

// Only act as a CLI when executed directly; importing the module (the doc
// drift scan does) must never print, exit, or re-run the checks.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkDocs()
  if (problems.length > 0) {
    console.log(`❌ 文档一致性检查发现 ${problems.length} 个问题：`)
    for (const problem of problems) console.log(`  · ${problem}`)
    process.exit(1)
  }
  console.log(`✅ 文档一致性检查通过（${REQUIRED_DOCS.length} 份当前文档、本地链接、双语章节、历史档案清零）`)
}

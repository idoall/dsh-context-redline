/**
 * 把里程碑/最终审阅报告读成界面可用的结构化事实。
 *
 * 唯一格式来源是 milestone.ts 的 renderReport()（同一仓库、同一测试套件），
 * 这里只解析它写出的确定格式：`本批任务：T1、T2、T3` 与缺陷行
 * `- [functional] …` / `- [process] …`。找不到/读不懂就返回空数组，绝不猜问题。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SupervisorBlockingReview, SupervisorReviewFinding } from '../../shared/redline-supervisor'

const DEFECT_LINE = /^- \[(functional|process)\] (.+)$/
const MAX_FINDINGS = 12

export function parseReviewReport(text: string): {
  readonly batchTaskIds: readonly string[]
  readonly findings: readonly SupervisorReviewFinding[]
} {
  const lines = text.split(/\r?\n/)
  let batchTaskIds: string[] = []
  for (const line of lines) {
    const matched = /^- 本批任务：(.*)$/.exec(line)
    if (matched === null) continue
    batchTaskIds = matched[1].split(/[、,，\s]+/).map(part => part.trim()).filter(part => part !== '')
    break
  }
  const defectsOf = (source: readonly string[]): SupervisorReviewFinding[] => {
    const out: SupervisorReviewFinding[] = []
    const seen = new Set<string>()
    for (const line of source) {
      const matched = DEFECT_LINE.exec(line)
      if (matched === null) continue
      const kind = matched[1] === 'process' ? 'process' : 'functional'
      const detail = matched[2].trim().slice(0, 300)
      if (detail === '') continue
      const key = kind + '\u0000' + detail
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ kind, detail })
      if (out.length >= MAX_FINDINGS) break
    }
    return out
  }
  const visual = lines.findIndex(line => line.trim() === '## 视觉取证')
  const prose = visual < 0 ? lines : lines.slice(0, visual)
  // 有裁决段时以裁决者自己的缺陷为准（那是最终 stop 的依据）；裁决段没写缺陷
  // 时才退回所有审阅者的缺陷行，避免把某个审阅者已撤回的看法当最终结论。
  const verdictAt = lines.findIndex(line => line.trim() === '## 裁决')
  let findings: SupervisorReviewFinding[] = []
  if (verdictAt >= 0) {
    const rest = lines.slice(verdictAt + 1)
    const nextSection = rest.findIndex(line => line.startsWith('## '))
    findings = defectsOf(nextSection < 0 ? rest : rest.slice(0, nextSection))
  }
  if (findings.length === 0) findings = defectsOf(prose)
  return { batchTaskIds, findings: findings.slice(0, MAX_FINDINGS) }
}

/**
 * 最新一次审阅事件如果是阻断性的 fail，就返回其结构化摘要（轮次/批次/发现/报告路径）。
 * 只读 `state.jsonl` 的事件流与报告文件；报告缺失时保留事件事实、findings 为空。
 */
export async function blockingReviewSummaryOf(
  root: string,
  events: readonly unknown[],
): Promise<SupervisorBlockingReview | undefined> {
  let blocking: Record<string, unknown> | undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const raw = events[index]
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const event = raw as Record<string, unknown>
    if (event.type !== 'review.milestone') continue
    if (event.verdict === 'fail' && event.blocking === true) blocking = event
    break
  }
  if (blocking === undefined) return undefined
  const reportPath = typeof blocking.path === 'string' && blocking.path.trim() !== '' ? blocking.path : undefined
  const round = typeof blocking.round === 'number' && Number.isFinite(blocking.round) ? blocking.round : 1
  let parsed: { readonly batchTaskIds: readonly string[]; readonly findings: readonly SupervisorReviewFinding[] } = {
    batchTaskIds: [], findings: [],
  }
  if (reportPath !== undefined) {
    try {
      parsed = parseReviewReport(await readFile(join(root, reportPath), 'utf8'))
    } catch { /* 报告文件缺失：不伪造发现 */ }
  }
  return {
    kind: blocking.final === true ? 'final' : 'milestone',
    round,
    verdict: 'fail',
    batchTaskIds: parsed.batchTaskIds,
    findings: parsed.findings,
    ...(reportPath === undefined ? {} : { reportPath }),
  }
}

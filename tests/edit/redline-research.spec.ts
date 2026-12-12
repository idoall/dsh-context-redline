// 独立调研协议（src/shared/redline-research.ts）：五问提示词，以及六段报告的严格
// 解析。解析器的立场是闸机：缺段、结论不在三选一、卡点超过 3 条 —— 一律 null，
// 调用方据此判「调研没通过」，绝不补默认值。

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  RESEARCH_CONCLUSIONS,
  RESEARCH_QUESTIONS,
  RESEARCH_RULES,
  RESEARCH_SECTIONS,
  researchPromptOf,
  researchReportOf,
  type ResearchCardView,
} from '../../src/shared/redline-research'

const CARD: ResearchCardView = {
  title: '给 doctor 加一条自检命令',
  brief: '重启前一条命令说清支不支持',
  details: {
    firstTask: '先看清版本真相源与 dsh --version 的真实输出',
    goal: '一条命令给出支持/不支持/未知与修法',
    acceptance: '三种结论各跑一次；退出码 0/1/2 与契约一致',
    discipline: '只改本工作树；不重启 dsh web',
    tasks: [
      { id: 'T1', title: 'doctor 的版本判定', acceptance: ['三态各一条', '未知不得判成支持'], scope: ['src/shared/doctor.ts'] },
      { id: 'T2', title: '提示词与解析器', acceptance: ['五问逐字入提示词', '缺段返回 null'] },
    ],
  },
}

/** 一份合格的报告：六段齐全，结论三选一，卡点 1 条。 */
const COMPLETE = [
  '## 结论',
  '能做',
  '',
  '## 前因',
  '两条验收依赖的命令都在仓库里，但还没有任何测试覆盖三态。',
  '',
  '## 后果',
  '照现在发车，未知版本会被当成支持，重启后插件被跳过也没人知道。',
  '',
  '## 证据',
  '- package.json:63 定义了 verify',
  '- pnpm run lint → 退出码 0',
  '',
  '## 卡点',
  '- 无网络环境装不上依赖',
  '',
  '## 建议',
  '先补三态测试，再跑一次 pnpm run typecheck。',
].join('\n')

describe('researchPromptOf', () => {
  test('carries all five questions verbatim, in order', () => {
    const prompt = researchPromptOf(CARD)
    const positions = RESEARCH_QUESTIONS.map((question) => {
      const at = prompt.indexOf(question)
      assert.ok(at >= 0, `missing question: ${question}`)
      return at
    })
    assert.deepEqual(positions, [...positions].sort((left, right) => left - right), 'questions must keep their order')
    assert.equal(RESEARCH_QUESTIONS.length, 5)
  })

  test('carries every discipline rule, including the 3-round cap and the isolated demo rule', () => {
    const prompt = researchPromptOf(CARD)
    for (const rule of RESEARCH_RULES) assert.ok(prompt.includes(rule), `missing rule: ${rule}`)
    assert.match(prompt, /最多 3 轮/)
    assert.match(prompt, /隔离位置/)
    assert.match(prompt, /文件:行|path:line/)
  })

  test('carries the card facts and the six-section contract', () => {
    const prompt = researchPromptOf(CARD)
    for (const fact of [CARD.details.firstTask, CARD.details.goal, CARD.details.acceptance, CARD.details.discipline]) {
      assert.ok(prompt.includes(fact), `missing card fact: ${fact}`)
    }
    assert.match(prompt, /T1 doctor 的版本判定/)
    assert.match(prompt, /三态各一条/)
    for (const section of RESEARCH_SECTIONS) assert.ok(prompt.includes('## ' + section), `missing section: ${section}`)
    for (const conclusion of RESEARCH_CONCLUSIONS) assert.ok(prompt.includes(conclusion), `missing conclusion: ${conclusion}`)
  })

  test('says the subagent has no history and is read-only', () => {
    const prompt = researchPromptOf(CARD)
    assert.match(prompt, /没有这场对话的历史/)
    assert.match(prompt, /只读/)
  })
})

describe('researchReportOf', () => {
  test('parses a complete six-section report', () => {
    const report = researchReportOf(COMPLETE)
    assert.notEqual(report, null)
    assert.equal(report?.conclusion, '能做')
    assert.match(report?.cause ?? '', /两条验收依赖的命令/)
    assert.match(report?.consequence ?? '', /未知版本会被当成支持/)
    assert.match(report?.evidence ?? '', /package\.json:63/)
    assert.deepEqual(report?.blockers, ['无网络环境装不上依赖'])
    assert.match(report?.recommendation ?? '', /先补三态测试/)
  })

  test('parses the inline heading form and the 能做但有风险 conclusion', () => {
    const inline = [
      '结论：能做但有风险',
      '前因：上限附近的行为没人验证过。',
      '后果：越界时会被跳过。',
      '证据：`dsh --version` → 退出码 0。',
      '卡点：无',
      '建议：先跑 doctor。',
    ].join('\n')
    const report = researchReportOf(inline)
    assert.equal(report?.conclusion, '能做但有风险')
    assert.deepEqual(report?.blockers, [])
  })

  test('rejects a report whose conclusion is not one of the three', () => {
    const illegal = COMPLETE.replace('\n能做\n', '\n我觉得可以\n')
    assert.equal(researchReportOf(illegal), null)
    const padded = COMPLETE.replace('\n能做\n', '\n能做，因为命令都在\n')
    assert.equal(researchReportOf(padded), null, 'extra prose after the conclusion is not a legal verdict')
  })

  test('rejects a missing section', () => {
    const withoutAdvice = COMPLETE.slice(0, COMPLETE.indexOf('## 建议'))
    assert.equal(researchReportOf(withoutAdvice), null)
    const withoutEvidence = COMPLETE.replace(/## 证据\n[\s\S]*?\n\n## 卡点/, '## 卡点')
    assert.equal(researchReportOf(withoutEvidence), null)
  })

  test('rejects an empty section (a header alone is not content)', () => {
    const emptyCause = COMPLETE.replace('## 前因\n两条验收依赖的命令都在仓库里，但还没有任何测试覆盖三态。\n', '## 前因\n')
    assert.equal(researchReportOf(emptyCause), null)
  })

  test('rejects a duplicated section', () => {
    const duplicated = COMPLETE + '\n## 结论\n不能做\n'
    assert.equal(researchReportOf(duplicated), null)
  })

  test('rejects more than three blockers', () => {
    const tooMany = COMPLETE.replace(
      '## 卡点\n- 无网络环境装不上依赖\n',
      '## 卡点\n- 一\n- 二\n- 三\n- 四\n',
    )
    assert.equal(researchReportOf(tooMany), null)
  })

  test('rejects prose that never structured the report', () => {
    assert.equal(researchReportOf('调研完了，我觉得可以做。'), null)
    assert.equal(researchReportOf(''), null)
  })
})

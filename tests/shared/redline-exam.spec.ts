/**
 * 体检 8 项的**纯判据**：词表、否定句豁免、指纹与双绿门。
 *
 * 这些用例覆盖 E2（验收不可判）、E5/E6（人工动作与否定句）、E10 的判据来源
 * （两条版本号）以及报告形状的严格性。判定本身没有 IO，所以这里跑得比 channel 快。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  REDLINE_EXAM_ITEMS,
  REDLINE_EXAM_VERSION,
  acceptanceProblemsOf,
  costEstimateProblemsOf,
  examFingerprint,
  examGateOf,
  examReportOf,
  examReportOfItems,
  goalProblemsOf,
  humanActionHitsOf,
  type ExamItem,
} from '../../src/shared/redline-exam'

function greenItems(): ExamItem[] {
  return REDLINE_EXAM_ITEMS.map(item => ({ id: item.id, level: 'green', title: item.title, detail: 'ok' }))
}

describe('E2 · 验收必须能被机器判定', () => {
  test('主观描述「体验流畅」被点名，并给出命中的词', () => {
    const problems = acceptanceProblemsOf(['页面体验流畅'])
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.kind, 'vague')
    assert.equal(problems[0]?.clause, '页面体验流畅')
    assert.equal(problems[0]?.match, '体验流畅')
  })

  test('带命令/退出码/路径的验收保持可判（反例保护，别把正常卡判红）', () => {
    assert.deepEqual(acceptanceProblemsOf(['pnpm test 退出码 0；src/shared/redline-exam.ts 存在']), [])
  })

  test('没有任何可复核锚点的从句也会被判红（不只是形容词）', () => {
    const problems = acceptanceProblemsOf(['把界面改好'])
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.kind, 'unanchored')
  })

  /**
   * 锚点表：需求判定表的第 2 项原话是「带单位的数字」，例子是 `375px` / `5 秒` /
   * `2 条` / `1%`。中文单位与 `%` 不是 ASCII 词字符，旧正则末尾的 `\\b` 让这几支
   * 永远不成立（2026-12-16 用构建后的 CLI 实测：`5 秒` / `2 条` / `1%` 判红）。
   * 这里一条用例锁住「写成数字 + 单位就算锚点」，另一条锁住它没有被放宽成摆设。
   */
  test('数字 + 单位都算锚点：秒 / 条 / % / 个 / 分钟（含中文数字）', () => {
    const anchored = [
      '5 秒内出现弹窗',
      '2 条结论',
      '1% 失败率',
      '3 个问题',
      '5 分钟',
      '十分钟',
      '375px 宽',
      '退出码 0',
      'docs/a.md',
    ]
    assert.deepEqual(acceptanceProblemsOf(anchored), [])
  })

  test('反例：版本号、纯数字、ASCII 句点缩写、主观词、量词「一个」仍然判红', () => {
    const problems = acceptanceProblemsOf(['v1.2.3 版本发布', 'e.g. 示例', '12345', '体验流畅', '做一个好看的页面'])
    assert.deepEqual(
      problems.map(problem => [problem.kind, problem.clause]),
      [
        ['unanchored', 'v1.2.3 版本发布'],
        ['unanchored', 'e.g. 示例'],
        ['unanchored', '12345'],
        ['vague', '体验流畅'],
        ['unanchored', '做一个好看的页面'],
      ],
    )
  })
})

describe('E5/E6 · 只能人或 CI 做的事 + 否定句豁免', () => {
  test('E5：部署到生产并点确认 → 命中人工动作', () => {
    const hits = humanActionHitsOf('部署到生产并点确认')
    const terms = hits.map(hit => hit.term)
    assert.ok(terms.includes('部署'), JSON.stringify(hits))
    assert.ok(terms.includes('点按钮/点确认'), JSON.stringify(hits))
    assert.equal(hits[0]?.clause, '部署到生产并点确认')
  })

  test('E6：不发布，仅本地验证 → 否定句不误判', () => {
    assert.deepEqual(humanActionHitsOf('不发布，仅本地验证'), [])
    assert.deepEqual(humanActionHitsOf('禁止部署到生产'), [])
    assert.deepEqual(humanActionHitsOf('无需审批'), [])
  })

  test('否定只豁免它自己那一句：发布但不部署 → 剩下一半仍然红', () => {
    const hits = humanActionHitsOf('不发布，但部署到测试环境')
    assert.deepEqual(hits.map(hit => hit.term), ['部署'])
  })

  test('文档名词不是动作：发布说明 / 发布记录 不误判', () => {
    assert.deepEqual(humanActionHitsOf('更新发布说明'), [])
    assert.deepEqual(humanActionHitsOf('补发布记录'), [])
  })

  test('其余人工动作都在词表里：审批、提 PR、合并到 main、打 tag', () => {
    const terms = humanActionHitsOf('等审批；提 PR；合并到 main；打 tag').map(hit => hit.term)
    assert.deepEqual(terms, ['审批', '提 PR/MR', '合并到 main', '打 tag'])
  })
})

describe('E10 · 判据指纹与双绿门文案', () => {
  test('版本与指纹各只有一份来源', () => {
    assert.equal(REDLINE_EXAM_VERSION, '1')
    assert.match(examFingerprint(), /^[0-9a-f]{64}$/)
    assert.equal(examReportOfItems(greenItems()).fingerprint, examFingerprint())
    assert.equal(examReportOfItems(greenItems()).items.length, 8)
  })

  test('指纹一致 + 无红 → 放行', () => {
    assert.equal(examGateOf(examReportOfItems(greenItems())), null)
  })

  test('8 项里有一项红 → 拒绝，并点名那一项', () => {
    const items = greenItems().map(item => item.id === 'scope.writable' ? { ...item, level: 'red' as const } : item)
    const gate = examGateOf(examReportOfItems(items))
    assert.equal(gate?.code, 'red')
    assert.match(String(gate?.message), /产出物在允许改且可写的路径/)
  })

  test('指纹不同 → 拒绝，文案同时给出两个版本号', () => {
    const base = examReportOfItems(greenItems())
    const gate = examGateOf({ ...base, version: '0', fingerprint: 'deadbeefcafe' })
    assert.equal(gate?.code, 'fingerprint')
    assert.match(String(gate?.message), /体检 0:deadbeef/)
    assert.match(String(gate?.message), /运行 1:/)
  })

  test('报告必须完整 8 项且 id 唯一，缺一项就不可信', () => {
    const base = examReportOfItems(greenItems())
    assert.ok(examReportOf(base) !== null)
    assert.equal(examReportOf({ ...base, items: base.items.slice(0, 7) }), null)
    assert.equal(examReportOf({ ...base, items: [...base.items.slice(0, 7), base.items[0]] }), null)
    assert.equal(examReportOf({ ...base, items: base.items.map(item => ({ ...item, level: 'blue' })) }), null)
  })
})

describe('第 1/7 项的纯判据', () => {
  test('目标为空 / 太短 / 没有验收都是红', () => {
    assert.equal(goalProblemsOf('', '验收').length, 1)
    assert.match(goalProblemsOf('做一下', '验收')[0] ?? '', /3 个字/)
    assert.match(goalProblemsOf('把设置页改成深色模式', '')[0] ?? '', /没有任何验收/)
  })

  test('成本缺失只说一次，有值就不报（只提醒，不设上限）', () => {
    assert.equal(costEstimateProblemsOf(undefined).length, 1)
    assert.equal(costEstimateProblemsOf('   ').length, 1)
    assert.deepEqual(costEstimateProblemsOf('约 20 万 tokens'), [])
  })
})

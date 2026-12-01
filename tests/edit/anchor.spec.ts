import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  ANCHOR_FIELD_LIMIT,
  anchorProblemMessage,
  anchorProblemOf,
  anchorRequestFingerprint,
  anchorTitle,
  composeAnchor,
  composeAnchorOrProblem,
  type AnchorDraft,
} from '../../src/shared/redline-anchor'

const draft: AnchorDraft = {
  task: '把设置页改成深色模式，并补齐移动端断点。',
  goal: '把设置页改成深色模式',
  acceptance: '375/430 无横向溢出；深色对比度达标；有头 UAT 通过。',
  discipline: '出错时修正并复验，继续原目标；完成前不换目标。',
}

describe('锚定会话的三段式快照（0.4.0）', () => {
  test('快照只含目标/验收/纪律，格式固定且逐字保留', () => {
    const composed = composeAnchor(draft)
    assert.equal(composed.text, [
      '目标：把设置页改成深色模式',
      '验收：375/430 无横向溢出；深色对比度达标；有头 UAT 通过。',
      '纪律：出错时修正并复验，继续原目标；完成前不换目标。',
    ].join('\n\n'))
    assert.equal(composed.text.includes(draft.task), false, '首条任务不进运行时快照')
    assert.match(composed.fingerprint, /^[0-9a-f]{64}$/)
  })

  test('四段输入都去首尾空白', () => {
    const composed = composeAnchor({
      task: `  ${draft.task}  `,
      goal: `  ${draft.goal}  `,
      acceptance: `  ${draft.acceptance}  `,
      discipline: `  ${draft.discipline}  `,
    })
    assert.equal(composed.text, composeAnchor(draft).text)
    assert.equal(anchorRequestFingerprint({ ...draft, task: `  ${draft.task}  ` }), anchorRequestFingerprint(draft))
  })

  test('任一字段为空或超长都拒绝，不生成半截快照', () => {
    for (const key of ['task', 'goal', 'acceptance', 'discipline'] as const) {
      assert.throws(() => composeAnchor({ ...draft, [key]: '   ' }), new RegExp(`anchor field ${key} is empty`))
      assert.throws(
        () => composeAnchor({ ...draft, [key]: 'x'.repeat(ANCHOR_FIELD_LIMIT + 1) }),
        new RegExp(`anchor field ${key} is too long \\(max ${ANCHOR_FIELD_LIMIT}\\)`),
      )
    }
  })

  test('错误点名是哪一段、上限与当前长度，不再只报 incomplete', () => {
    assert.equal(anchorProblemOf(draft), null)

    const tooLong = { ...draft, discipline: 'x'.repeat(ANCHOR_FIELD_LIMIT + 7) }
    const problem = anchorProblemOf(tooLong)
    assert.deepEqual(problem, { kind: 'too-long', field: 'discipline', length: 4007, limit: ANCHOR_FIELD_LIMIT })
    assert.match(anchorProblemMessage(problem!), /执行纪律/)
    assert.match(anchorProblemMessage(problem!), /4007/)
    assert.match(anchorProblemMessage(problem!), /4000/)

    const empty = anchorProblemOf({ ...draft, goal: '  ' })
    assert.deepEqual(empty, { kind: 'empty', field: 'goal', length: 0, limit: ANCHOR_FIELD_LIMIT })
    assert.match(anchorProblemMessage(empty!), /目标/)
  })

  test('composeAnchorOrProblem 把合法与非法输入收敛成同一个结果形状', () => {
    const ok = composeAnchorOrProblem(draft)
    assert.equal(ok.ok, true)
    assert.equal(ok.ok ? ok.value.text : '', composeAnchor(draft).text)

    const tooLong = composeAnchorOrProblem({ ...draft, acceptance: 'x'.repeat(ANCHOR_FIELD_LIMIT + 3) })
    assert.equal(tooLong.ok, false)
    assert.match(tooLong.ok ? '' : tooLong.message, /验收标准/)
    assert.match(tooLong.ok ? '' : tooLong.message, /4003/)

    const empty = composeAnchorOrProblem({ ...draft, task: '   ' })
    assert.equal(empty.ok, false)
    assert.match(empty.ok ? '' : empty.message, /首条任务/)
  })

  test('任务也进入请求指纹：只改任务也会让旧确认失效', () => {
    assert.notEqual(anchorRequestFingerprint(draft), anchorRequestFingerprint({ ...draft, task: '另一个任务' }))
    assert.equal(composeAnchor(draft).fingerprint, composeAnchor({ ...draft, task: '另一个任务' }).fingerprint)
  })

  test('标题在标点处截断，不把半句话甩进会话列表', () => {
    const head = '一二三四五六七八九十一二三四五六七八九十'
    const title = anchorTitle({ ...draft, goal: `${head}，${'后面这半句不该出现在标题里的内容'.repeat(2)}` })
    assert.equal(title, `${head}…`)
    assert.ok(title.length <= 48)
  })

  test('句子边界优先：能整句收尾就不补省略号', () => {
    const title = anchorTitle({ ...draft, goal: `把设置页改成深色模式。${'第二句很长'.repeat(20)}` })
    assert.equal(title, '把设置页改成深色模式。')
    assert.ok(title.length <= 48)
  })

  test('没有标点时按上限截断并补省略号，短标题原样返回', () => {
    const long = anchorTitle({ ...draft, goal: '很'.repeat(120) })
    assert.equal(long.length, 48)
    assert.ok(long.endsWith('…'))
    assert.equal(anchorTitle(draft), '把设置页改成深色模式')
  })
})

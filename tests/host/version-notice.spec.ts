// 加载时的软提示（src/host/version-notice.ts）：只有「高于支持上限」才说一句，
// 不抛错、不改行为。低于下界由 baseline gate 负责，探测失灵则保持安静（fail open）。

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { versionNoticeOf } from '../../src/host/version-notice'
import { SUPPORTED_DSH_RANGE, SUPPORTED_DSH_UPPER_BOUND } from '../../src/shared/version'

describe('versionNoticeOf', () => {
  test('warns once, naming the version, the upper bound and the next step', () => {
    const notice = versionNoticeOf('0.4.0-alpha.1')
    assert.equal(typeof notice, 'string')
    const text = notice ?? ''
    assert.equal(text.includes('\n'), false, 'a load-time warning is ONE line')
    assert.ok(text.includes('0.4.0-alpha.1'), 'who: the detected version')
    assert.ok(text.includes(SUPPORTED_DSH_UPPER_BOUND), 'why: the upper bound')
    assert.ok(text.includes(SUPPORTED_DSH_RANGE), 'why: the supported range')
    assert.match(text, /跳过/, 'consequence: DSH may skip the plugin')
    assert.match(text, /dsh-context-redline doctor/, 'next step')
  })

  test('warns at the exclusive upper bound itself', () => {
    assert.notEqual(versionNoticeOf(SUPPORTED_DSH_UPPER_BOUND), undefined)
  })

  test('stays silent inside the range, below the baseline, or when detection failed', () => {
    for (const version of [undefined, '', '   ', '0.3.0-alpha.1', '0.2.3-alpha.4', '0.2.3-alpha.3', 'dev-build']) {
      assert.equal(versionNoticeOf(version), undefined, `must stay silent for ${String(version)}`)
    }
  })
})

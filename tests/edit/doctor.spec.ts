// 发车前体检的判定逻辑（src/shared/doctor.ts）：版本三态、组合配置解析、退出码。
//
// 这里全部用**注入的字符串**：不 spawn dsh、不读 profile、不联网。期望值来自需求
// 契约（支持 / 不支持 / 不知道三态，0/1/2 退出码），不是从实现里反推出来的。

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  doctorReportOf,
  pluginEntriesOf,
  pluginEntryOf,
  versionVerdictOf,
  type DoctorFacts,
} from '../../src/shared/doctor'

const PLUGIN = 'dsh-context-redline'

/** 一份贴近真实 dump-config 的片段：本插件条目前后都有别的插件。 */
const DUMP_WITH_PLUGIN = [
  '# == @deepseek-ai/dsh-base',
  '- id: tool-plugin-manager',
  "  name: '@deepseek-ai/dsh-plugin-manager/tools'",
  '  disabled: true',
  '# == dsh-context',
  '- id: dsh-context',
  '  name: dsh-context',
  '# == dsh-context-redline',
  '- id: dsh-context-redline',
  '  name: dsh-context-redline',
  '- id: auto-review',
  "  name: '@deepseek-ai/dsh-experimental-auto-review'",
].join('\n')

const DUMP_WITHOUT_PLUGIN = ['# == dsh-context', '- id: dsh-context', '  name: dsh-context'].join('\n')

const facts = (over: Partial<DoctorFacts> = {}): DoctorFacts => ({
  pluginName: PLUGIN,
  pluginVersion: '9.9.9',
  cliVersion: '0.3.0-alpha.1',
  profile: 'web',
  dumpConfig: { output: DUMP_WITH_PLUGIN },
  ...over,
})

describe('versionVerdictOf', () => {
  test('inside the range is supported', () => {
    for (const version of ['0.2.3-alpha.4', '0.2.3', '0.3.0-alpha.1', '0.3.9']) {
      const verdict = versionVerdictOf(version)
      assert.equal(verdict.support, 'supported', version)
      assert.match(verdict.summary, /^支持：/, version)
      assert.equal(verdict.remedy, undefined, 'supported needs no remedy')
    }
  })

  test('above the upper bound is unsupported (the bundle-skip state)', () => {
    for (const version of ['0.4.0-0', '0.4.0-alpha.1', '0.4.0', '0.5.0']) {
      const verdict = versionVerdictOf(version)
      assert.equal(verdict.support, 'unsupported', version)
      assert.match(verdict.summary, /高于支持上限/, version)
      assert.match(verdict.remedy ?? '', /add dsh-context-redline@latest/, version)
    }
  })

  test('below the baseline is unsupported', () => {
    for (const version of ['0.2.3-alpha.3', '0.2.2', '0.1.9']) {
      const verdict = versionVerdictOf(version)
      assert.equal(verdict.support, 'unsupported', version)
      assert.match(verdict.summary, /低于支持下限/, version)
      assert.match(verdict.remedy ?? '', /升|旧版插件/, version)
    }
  })

  test('an absent or unparseable version is UNKNOWN, never supported', () => {
    for (const version of [undefined, '', '   ', 'dev-build', '0.0.0-dev', 'not-a-version']) {
      const verdict = versionVerdictOf(version)
      assert.equal(verdict.support, 'unknown', String(version))
      assert.notEqual(verdict.summary.startsWith('支持：'), true, 'must not read as support')
      assert.equal(verdict.remedy, undefined)
    }
  })
})

describe('pluginEntriesOf / pluginEntryOf', () => {
  test('matches by exact name or id, never by prefix', () => {
    const entries = pluginEntriesOf(DUMP_WITH_PLUGIN, PLUGIN)
    assert.equal(entries.length, 1)
    assert.deepEqual(entries[0], { id: 'dsh-context-redline', name: 'dsh-context-redline', disabled: false })
    assert.equal(pluginEntriesOf(DUMP_WITH_PLUGIN, 'dsh-context').length, 1, 'the sibling plugin must not be ours')
  })

  test('reads disabled: true and !!js conditional rows', () => {
    const disabled = ['- id: dsh-context-redline', '  name: dsh-context-redline', '  disabled: true'].join('\n')
    assert.equal(pluginEntryOf(disabled, PLUGIN)?.disabled, true)

    const conditional = [
      '- id: dsh-context-redline',
      '  name: dsh-context-redline',
      '  disabled: !!js "!ctx.get(\'profileContext\')"',
    ].join('\n')
    assert.equal(pluginEntryOf(conditional, PLUGIN)?.disabled, 'conditional')
  })

  test('unquotes scoped names and accepts a scoped install of this plugin', () => {
    const output = ['- id: redline', "  name: '@idoall/dsh-context-redline'"].join('\n')
    assert.deepEqual(pluginEntryOf(output, PLUGIN), {
      id: 'redline',
      name: '@idoall/dsh-context-redline',
      disabled: false,
    })
  })

  test('a nested config list never starts a new row', () => {
    const output = [
      '- id: outer',
      '  name: dsh-context-redline',
      '  config:',
      '    - id: nested',
      '      name: dsh-context-redline',
    ].join('\n')
    const entries = pluginEntriesOf(output, PLUGIN)
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.id, 'outer')
  })

  test('an enabled duplicate wins over a disabled one', () => {
    const both = [
      '- id: dsh-context-redline',
      '  name: dsh-context-redline',
      '  disabled: true',
      '- id: dsh-context-redline-user',
      '  name: dsh-context-redline',
    ].join('\n')
    assert.equal(pluginEntryOf(both, PLUGIN)?.disabled, false)
  })
})

describe('doctorReportOf', () => {
  test('supported + composed row => exit 0, clears the gate', () => {
    const report = doctorReportOf(facts())
    assert.equal(report.exitCode, 0)
    assert.equal(report.support, 'supported')
    assert.equal(report.load, 'present')
    assert.match(report.conclusion, /^能发车/)
    assert.deepEqual(report.remedy, [])
    assert.ok(report.facts.some(line => line.includes('0.3.0-alpha.1')))
    assert.ok(report.facts.some(line => line.includes('9.9.9')))
  })

  test('above the upper bound => exit 1 with an executable remedy naming the profile', () => {
    const report = doctorReportOf(facts({ cliVersion: '0.4.0-alpha.1' }))
    assert.equal(report.exitCode, 1)
    assert.equal(report.support, 'unsupported')
    assert.match(report.remedy.join('\n'), /dsh plugin --profile web add dsh-context-redline@latest/)
    assert.doesNotMatch(report.remedy.join('\n'), /\{profile\}/, 'the placeholder must be substituted')
  })

  test('plugin absent from the composed config => exit 1, "restart will not help"', () => {
    const report = doctorReportOf(facts({ dumpConfig: { output: DUMP_WITHOUT_PLUGIN } }))
    assert.equal(report.exitCode, 1)
    assert.equal(report.load, 'absent')
    assert.match(report.conclusion, /重启也起不来/)
    assert.ok(report.remedy.some(line => line.includes('skipping profile bundle')), 'the troubleshooting order belongs to the remedy')
    assert.ok(report.remedy.some(line => line.includes('add dsh-context-redline')))
  })

  test('a disabled row => exit 1', () => {
    const output = ['- id: dsh-context-redline', '  name: dsh-context-redline', '  disabled: true'].join('\n')
    const report = doctorReportOf(facts({ dumpConfig: { output } }))
    assert.equal(report.exitCode, 1)
    assert.equal(report.load, 'disabled')
    assert.match(report.remedy.join('\n'), /disabled: true/)
  })

  test('unknown version => exit 2, never reported as support', () => {
    const report = doctorReportOf(facts({ cliVersion: undefined }))
    assert.equal(report.exitCode, 2)
    assert.equal(report.support, 'unknown')
    assert.match(report.conclusion, /不知道不等于支持/)
  })

  test('dump-config failed to run => exit 2 (unavailable is not absent)', () => {
    const report = doctorReportOf(facts({ dumpConfig: { error: 'spawn dsh ENOENT' } }))
    assert.equal(report.exitCode, 2)
    assert.equal(report.load, 'unavailable')
    assert.ok(report.remedy.some(line => line.includes('ENOENT')))
  })

  test('unknown wins over absent: 2 is never downgraded to 1 or 0', () => {
    const report = doctorReportOf(facts({ cliVersion: undefined, dumpConfig: { output: DUMP_WITHOUT_PLUGIN } }))
    assert.equal(report.exitCode, 2)
  })

  test('falls back to the running probe when the CLI answer is missing', () => {
    const report = doctorReportOf(facts({ cliVersion: undefined, runningVersion: '0.3.0-alpha.1' }))
    assert.equal(report.support, 'supported')
    assert.equal(report.exitCode, 0)
  })

  test('disagreeing probes keep the PATH dsh as the judgement basis', () => {
    const report = doctorReportOf(facts({ cliVersion: '0.4.0-alpha.1', runningVersion: '0.2.3-alpha.4' }))
    assert.equal(report.support, 'unsupported')
    assert.ok(report.facts.some(line => line.includes('两处版本不一致')))
  })
})

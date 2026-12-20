// The version gate's arithmetic (src/shared/version.ts): parsing, the total
// order (release > rc > beta > alpha at equal X.Y.Z), and the fail-open
// baseline check.

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  BASELINE_DSH_VERSION,
  compareVersions,
  exceedsSupportedUpperBound,
  meetsBaseline,
  parseVersion,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_UPPER_BOUND,
} from '../../src/shared/version'

describe('parseVersion', () => {
  test('parses plain releases, channels, serials, v-prefixes and build metadata', () => {
    assert.deepEqual(parseVersion('0.1.2-rc.1'), { major: 0, minor: 1, patch: 2, rank: 3, serial: 1 })
    assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, rank: 4, serial: 0 })
    assert.deepEqual(parseVersion('v2.0.0-alpha'), { major: 2, minor: 0, patch: 0, rank: 1, serial: 0 })
    assert.deepEqual(parseVersion('0.1.2-beta.3'), { major: 0, minor: 1, patch: 2, rank: 2, serial: 3 })
    assert.deepEqual(parseVersion(' 0.1.2-RC.2 '), { major: 0, minor: 1, patch: 2, rank: 3, serial: 2 })
    assert.deepEqual(parseVersion('1.0.0+build.5'), { major: 1, minor: 0, patch: 0, rank: 4, serial: 0 })
  })

  test('rejects non-semver strings', () => {
    for (const bad of ['', 'abc', '1.2', '1.2.3.4', '1.2.3-nightly', '1.2.3-rc.x', '0.0.0-dev', 'v1.2.3.4-something']) {
      assert.equal(parseVersion(bad), null, bad)
    }
  })
})

describe('compareVersions', () => {
  test('orders numerically, then channel (release > rc > beta > alpha), then serial', () => {
    assert.ok(compareVersions('1.0.0', '0.9.9') > 0)
    assert.ok(compareVersions('0.2.0', '0.1.9') > 0)
    assert.ok(compareVersions('0.1.3', '0.1.2') > 0)
    assert.ok(compareVersions('0.1.2', '0.1.2-rc.9') > 0, 'final outranks rc')
    assert.ok(compareVersions('0.1.2-rc.1', '0.1.2-beta.9') > 0, 'rc outranks beta')
    assert.ok(compareVersions('0.1.2-beta.1', '0.1.2-alpha.9') > 0, 'beta outranks alpha')
    assert.ok(compareVersions('0.1.2-rc.2', '0.1.2-rc.1') > 0, 'higher serial wins')
    assert.equal(compareVersions('0.1.2-rc.1', '0.1.2-rc.1'), 0)
    assert.ok(compareVersions('0.1.3-alpha.1', '0.1.2') > 0, 'a newer X.Y.Z beats any older channel')
  })

  test('an unparseable side compares equal', () => {
    assert.equal(compareVersions('dev-build', '0.1.2'), 0)
    assert.equal(compareVersions('0.1.2', 'dev-build'), 0)
  })
})

describe('meetsBaseline', () => {
  test(`the supported baseline is ${BASELINE_DSH_VERSION}`, () => {
    assert.equal(BASELINE_DSH_VERSION, '0.2.3-alpha.4')
  })

  test('baseline and above pass; anything below fails', () => {
    assert.equal(meetsBaseline('0.2.3-alpha.4'), true, 'the baseline itself')
    assert.equal(meetsBaseline('0.2.3-alpha.5'), true)
    assert.equal(meetsBaseline('0.2.3-alpha.3'), false, 'the alpha split that removed SessionStore.create is below the baseline')
    assert.equal(meetsBaseline('0.2.3-beta.1'), true, 'beta outranks alpha at equal X.Y.Z')
    assert.equal(meetsBaseline('0.2.3'), true, 'the final release of the baseline line')
    assert.equal(meetsBaseline('0.2.2-rc.5'), false, 'the previous baseline is now below it')
    assert.equal(meetsBaseline('0.2.2'), false)
    assert.equal(meetsBaseline('0.2.3-alpha.2'), false, 'the previous supported baseline is now below it')
    assert.equal(meetsBaseline('0.2.3-alpha.1'), false, 'one alpha below the baseline')
    assert.equal(meetsBaseline('0.2.2-rc.4'), false)
    assert.equal(meetsBaseline('0.2.2-rc.1'), false)
    assert.equal(meetsBaseline('0.2.2-alpha.3'), false)
    assert.equal(meetsBaseline('0.2.1-rc.5'), false)
    assert.equal(meetsBaseline('0.2.1-alpha.1'), false, 'one alpha below the baseline')
    assert.equal(meetsBaseline('0.2.0'), false, 'the older patch line is unsupported')
    assert.equal(meetsBaseline('0.2.0-beta.9'), false, 'beta is below rc at equal X.Y.Z')
    assert.equal(meetsBaseline('0.1.7-rc.2'), false, 'the 0.1.x line is no longer supported')
    assert.equal(meetsBaseline('0.1.9'), false)
    assert.equal(meetsBaseline('0.0.9'), false)
  })

  test('fails open: an unparseable version (or baseline) never gates', () => {
    assert.equal(meetsBaseline('0.0.0-dev'), true)
    assert.equal(meetsBaseline('not-a-version'), true)
    assert.equal(meetsBaseline('0.1.0', 'also-junk'), true)
  })

  test('accepts an explicit baseline', () => {
    assert.equal(meetsBaseline('0.1.5-rc.1', '0.2.0'), false)
    assert.equal(meetsBaseline('0.2.0', '0.2.0-alpha.1'), true)
  })
})

describe('exceedsSupportedUpperBound', () => {
  test('the supported line stays inside', () => {
    for (const version of ['0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.9', '0.3.9+build.1']) {
      assert.equal(exceedsSupportedUpperBound(version), false, version)
    }
  })

  test('the exclusive upper bound and anything above it is outside', () => {
    // 上界从区间派生（不在这里写第二份区间）：这些是**被观测到的版本**，
    // 它们的期望值来自「区间右开」这条契约。
    assert.equal(SUPPORTED_DSH_UPPER_BOUND, /^>=\S+\s+<(\S+)$/.exec(SUPPORTED_DSH_RANGE)?.[1])
    for (const version of ['0.4.0-0', '0.4.0-alpha.1', '0.4.0', '0.4.1', '0.5.0', 'v0.4.0-0']) {
      assert.equal(exceedsSupportedUpperBound(version), true, version)
    }
  })

  test('an unparseable version fails open (never invented as out of range)', () => {
    for (const version of ['', 'dev-build', '0.0.0-dev', 'not-a-version']) {
      assert.equal(exceedsSupportedUpperBound(version), false, version)
    }
  })
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'vitest'
import { BASELINE_DSH_VERSION, DSH_PEER_PACKAGES, SUPPORTED_DSH_RANGE, meetsBaseline } from '../../src/shared/version'

const read = (path: string) => readFileSync(path, 'utf8')
const pkg = JSON.parse(read('package.json')) as {
  version: string
  engines: { node: string; dsh: string }
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

describe('release metadata stays synchronized', () => {
  test('publishes a fresh patch with the current DSH and Node baseline', () => {
    assert.equal(pkg.version, '0.10.1')
    // The range is owned by src/shared/version.ts; this test asserts the
    // RELEASE METADATA mirrors it, never a second literal.
    assert.ok(SUPPORTED_DSH_RANGE.startsWith(`>=${BASELINE_DSH_VERSION} `), 'baseline is the range lower bound')
    assert.equal(pkg.engines.dsh, SUPPORTED_DSH_RANGE)
    assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
    assert.equal(meetsBaseline(BASELINE_DSH_VERSION), true)
    assert.equal(meetsBaseline('0.2.3-alpha.3'), false)
    assert.equal(meetsBaseline('0.2.3-alpha.2'), false)
    assert.equal(meetsBaseline('0.2.2-rc.5'), false)
    assert.equal(meetsBaseline('0.2.3-alpha.1'), false)
    assert.equal(meetsBaseline('0.2.2-alpha.3'), false)
    for (const [name, version] of Object.entries(pkg.devDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, BASELINE_DSH_VERSION, name)
    }
    for (const name of DSH_PEER_PACKAGES) assert.equal(pkg.peerDependencies[name], SUPPORTED_DSH_RANGE, name)
  })

  test('both READMEs and release notes name the same package, runtime and version', () => {
    for (const file of ['README.md', 'README.zh.md', `docs/releases/v${pkg.version}.md`]) {
      const text = read(file)
      for (const expected of [pkg.version, pkg.engines.dsh, '24.22.3', `dsh-context-redline@${pkg.version}`]) {
        assert.ok(text.includes(expected), `${file} is missing ${expected}`)
      }
    }
    const notes = read(`docs/releases/v${pkg.version}.md`)
    for (const locale of ['cn', 'en']) assert.ok(notes.includes(`<h3 id="${locale}-v${pkg.version}">`))
    assert.ok(read('CHANGELOG.md').includes(`## [${pkg.version}] — 2026-12-12`))
    // A pending release may be recorded, but only as an EXPLICIT unreleased
    // section with one frozen heading shape, and that section may never claim
    // anything was published, pushed or tagged.
    const changelog = read('CHANGELOG.md')
    const unreleasedHeadings = [...changelog.matchAll(/^##[^\n]*Unreleased[^\n]*$/gm)].map(match => match[0])
    for (const heading of unreleasedHeadings) {
      assert.match(heading, /^## \[未发布 \/ Unreleased\](?: — [^\n]+)?$/)
      const section = changelog.slice(changelog.indexOf(heading)).split(/\n(?=## )/, 1)[0] ?? ''
      // Drop the heading line: the shape is asserted above, and its own
      // "Unreleased" token must not satisfy the status check by itself.
      const body = section.slice(heading.length)
      assert.match(body, /未发布|未推送|未\s*push|not published|not pushed|not released/i)
      assert.doesNotMatch(body, /已发布|已推送|已发版|已上架|已\s*push|已打\s*tag|has been published|has been pushed|has been tagged/i)
    }
    // The word may not leak outside the frozen heading: a prose line saying
    // "unreleased" is exactly the shape this assertion replaces with a heading.
    assert.equal(changelog.split('Unreleased').length - 1, unreleasedHeadings.length)
  })

  test('GitHub Release waits for successful npm publication', () => {
    assert.match(read('.github/workflows/release.yml'), /github-release:\n\s+name: GitHub release\n\s+needs: \[package, publish\]/)
  })
})

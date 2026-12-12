// The version single-source-of-truth gate (`scripts/check-version-ssot.mjs`).
//
// V1–V6 are the behavior table: V1 green on the real tree; V2–V4 mutate a
// TEMP COPY of the derived places (never the repository) and require the gate
// to name the file:line; V5 proves sync is idempotent; V6 proves the baseline
// fixture tracks package.json devDependencies.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { SUPPORTED_DSH_RANGE } from '../../src/shared/version'
import {
  BASELINE_FIXTURE,
  MARKED_DOCS,
  SSOT_MODULE,
  checkFixtureAlignment,
  checkVersionSsot,
  syncVersionSsot,
} from '../../scripts/version-ssot.mjs'

const ROOT = process.cwd()
const OLD_RANGE = '>=0.2.3-alpha.4 <0.3.0-0'
const temps: string[] = []

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')
const write = (root: string, path: string, text: string): void => writeFileSync(join(root, path), text)

function tempCopy(mutate?: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), 'version-ssot-'))
  temps.push(root)
  for (const file of ['package.json', ...MARKED_DOCS, SSOT_MODULE, BASELINE_FIXTURE]) {
    const destination = join(root, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(ROOT, file), destination)
  }
  mutate?.(root)
  return root
}

function dirtyPackage(root: string): void {
  const text = read(root, 'package.json')
  const next = text.replace(/("dsh":\s*")[^"]+(")/, `$1${OLD_RANGE}$2`)
  assert.notEqual(next, text, 'the engine range must have been replaced')
  write(root, 'package.json', next)
}

function dirtyReadme(root: string): void {
  const text = read(root, 'README.md')
  const marked = `<!-- dsh-range:start -->\`${SUPPORTED_DSH_RANGE}\`<!-- dsh-range:end -->`
  const next = text.replace(marked, `<!-- dsh-range:start -->\`${OLD_RANGE}\`<!-- dsh-range:end -->`)
  assert.notEqual(next, text, 'the README marker must have been replaced')
  write(root, 'README.md', next)
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('version single source of truth', () => {
  test('V1: the real tree is green', async () => {
    assert.deepEqual(await checkVersionSsot(ROOT), [])
  })

  test('V2: a hand-edited engines.dsh names package.json:line', async () => {
    const root = tempCopy(dirtyPackage)
    const problems = await checkVersionSsot(root)
    const hit = problems.find(problem => problem.file === 'package.json' && problem.message.includes('engines.dsh'))
    assert.ok(hit, `expected an engines.dsh problem, got ${JSON.stringify(problems)}`)
    assert.ok(hit.line > 0, 'the problem must name a line')
  })

  test('V3: a hand-edited DSH peer names that peer', async () => {
    const name = '@deepseek-ai/dsh-llm'
    const root = tempCopy((copy) => {
      const text = read(copy, 'package.json')
      const pattern = new RegExp(`("${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}":\\s*")[^"]+(")`)
      const next = text.replace(pattern, `$1${OLD_RANGE}$2`)
      assert.notEqual(next, text, 'the peer range must have been replaced')
      write(copy, 'package.json', next)
    })
    const problems = await checkVersionSsot(root)
    assert.ok(problems.some(problem => problem.file === 'package.json' && problem.message.includes(name)), JSON.stringify(problems))
  })

  test('V4: a hand-edited README marker names README.md:line', async () => {
    const root = tempCopy(dirtyReadme)
    const problems = await checkVersionSsot(root)
    const hit = problems.find(problem => problem.file === 'README.md')
    assert.ok(hit, `expected a README problem, got ${JSON.stringify(problems)}`)
    assert.ok(hit.line > 0, 'the problem must name a line')
  })

  test('V4b: a second range literal in code is named too', async () => {
    const root = tempCopy((copy) => {
      mkdirSync(join(copy, 'scripts'), { recursive: true })
      writeFileSync(join(copy, 'scripts', 'extra.mjs'), `export const COPY = '${SUPPORTED_DSH_RANGE}'\n`)
    })
    const problems = await checkVersionSsot(root)
    assert.ok(problems.some(problem => problem.file === 'scripts/extra.mjs'), JSON.stringify(problems))
  })

  test('V5: sync repairs the derived copies, then is idempotent', async () => {
    const root = tempCopy((copy) => {
      dirtyPackage(copy)
      dirtyReadme(copy)
    })
    assert.deepEqual((await syncVersionSsot(root)).sort(), ['README.md', 'package.json'])
    assert.deepEqual(await checkVersionSsot(root), [])
    const files = ['package.json', ...MARKED_DOCS, SSOT_MODULE, BASELINE_FIXTURE]
    const snapshot = new Map(files.map(file => [file, read(root, file)]))
    assert.deepEqual(await syncVersionSsot(root), [], 'the second sync must change nothing')
    for (const [file, text] of snapshot) assert.equal(read(root, file), text, file)
  })

  test('V6: the baseline fixture tracks package.json devDependencies', async () => {
    assert.deepEqual(await checkFixtureAlignment(ROOT), [])
    const root = tempCopy((copy) => {
      write(copy, BASELINE_FIXTURE, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
    })
    const problems = await checkFixtureAlignment(root)
    assert.equal(problems.length, 1)
    assert.equal(problems[0]!.file, BASELINE_FIXTURE)
    assert.match(problems[0]!.message, /0\.2\.2-rc\.5/)
    assert.match(problems[0]!.message, /package\.json devDependencies/)
  })
})

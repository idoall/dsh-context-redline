#!/usr/bin/env node
/**
 * M5 replay gate: replay the shipped evidence/candidate/probe/milestone
 * pipeline against a real-scale de-identified fixture and lock six
 * content-loss invariants (contract docs/21 §4.12.1, execution card U09).
 *
 * Exits 0 only when all six invariants hold. A broken invariant, a missing
 * fixture file or a bundling failure prints a locatable line and exits 1 — the
 * gate never crashes with an unhandled stack.
 *
 * The verification itself lives in tests/fixtures/guard-replay/replay.ts and
 * calls the shipped modules; this script only loads it (via the repository's
 * own bundler) and renders the verdict.
 *
 * Environment:
 *   REPLAY_GUARD_FIXTURE_OMIT  comma-separated fixture parts to leave out
 *                              (tracked|ignored|png|notes|declarations|
 *                              probe-log|milestone-notes). Used by the
 *                              missing-fixture negative case.
 */

import { mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(SCRIPT_DIR)
const ENTRY = join(ROOT, 'tests', 'fixtures', 'guard-replay', 'gate-entry.ts')
const OUT_DIR = join(ROOT, 'node_modules', '.cache', 'dsh-context-redline', 'replay-guard')
const BUNDLE = join(OUT_DIR, 'gate-entry.mjs')
const TAG = '[replay-guard]'

function complain(message) {
  console.error(`${TAG} ${message}`)
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Bundle and import the replay module.
 *
 * `tsdown` is the repository's own build tool (declared in devDependencies);
 * it is what makes the shipped TypeScript modules loadable from a plain Node script.
 */
async function loadGate() {
  if (!(await exists(ENTRY))) throw new Error(`缺失夹具入口：${ENTRY}`)
  let tsdown
  try {
    tsdown = await import('tsdown')
  } catch (error) {
    throw new Error(`无法加载 tsdown，回放需要它把 src/*.ts 打成 ESM：${describe(error)}`)
  }
  await mkdir(OUT_DIR, { recursive: true })
  await tsdown.build({
    config: false,
    cwd: ROOT,
    entry: [ENTRY],
    outDir: OUT_DIR,
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    dts: false,
    clean: true,
    minify: false,
    sourcemap: false,
    logLevel: 'silent',
  })
  if (!(await exists(BUNDLE))) throw new Error(`回放 bundle 未生成：${BUNDLE}`)
  return await import(`${pathToFileURL(BUNDLE).href}?t=${String(Date.now())}`)
}

function omittedParts() {
  return (process.env.REPLAY_GUARD_FIXTURE_OMIT ?? '')
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
}

async function main() {
  let gate
  try {
    gate = await loadGate()
  } catch (error) {
    complain(describe(error))
    return 1
  }
  const omit = omittedParts()
  let verdict
  try {
    verdict = await gate.verifyReplay(omit.length === 0 ? {} : { omit })
  } catch (error) {
    complain(`回放异常：${describe(error)}`)
    return 1
  }
  for (const check of verdict.checks) {
    const head = `${check.ok ? 'PASS' : 'FAIL'} ${check.id} · ${check.title}`
    // A green line carries its measured fact (I6 prints the real payload bytes),
    // so a passing gate states WHAT it measured instead of only that it passed.
    console.log(check.ok && check.note !== '' ? `${head} — ${check.note}` : head)
    for (const detail of check.details) console.log(`     - ${detail}`)
  }
  if (!verdict.ok) {
    for (const failure of verdict.failures) complain(`${failure.invariant}: ${failure.detail}`)
    return 1
  }
  console.log(`${TAG} PASS · 6/6 invariants on the real-scale fixture`)
  return 0
}

process.exitCode = await main()

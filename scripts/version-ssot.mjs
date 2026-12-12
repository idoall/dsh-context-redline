#!/usr/bin/env node
/**
 * Version single-source-of-truth core, shared by `check-version-ssot.mjs` and
 * `sync-version-ssot.mjs` (and imported by the release gates).
 *
 * The truth is `src/shared/version.ts`: SUPPORTED_DSH_RANGE, the DSH peer
 * package list and the baseline derived from the range's lower bound. This
 * module never repeats those values: it imports the module (Node strips the
 * TypeScript types) and derives every expected copy from it.
 *
 * Read-only except for `syncVersionSsot`, which rewrites only the declared
 * derived places: package.json engines/peers and the marked blocks in
 * README.md / README.zh.md / PRODUCT.md.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SSOT_MODULE = 'src/shared/version.ts'
export const BASELINE_FIXTURE = 'tests/host/fixtures/version/homes/baseline/profiles/node_modules/@deepseek-ai/dsh/package.json'
export const MARKED_DOCS = ['README.md', 'README.zh.md', 'PRODUCT.md']
export const RANGE_START = '<!-- dsh-range:start -->'
export const RANGE_END = '<!-- dsh-range:end -->'
export const BASELINE_START = '<!-- dsh-baseline:start -->'
export const BASELINE_END = '<!-- dsh-baseline:end -->'

const DSH_PACKAGE_PREFIX = '@deepseek-ai/dsh-'
/** Matches a lower/upper-bound range (never a bare version). */
const RANGE_SHAPE = />=[0-9][0-9A-Za-z.+-]*\s+<[0-9][0-9A-Za-z.+-]*/g
const JSON_RANGE = /^>=(\S+) <(\S+)$/

const lineAt = (text, index) => text.slice(0, index).split('\n').length
const lineOf = (text, needle) => { const at = text.indexOf(needle); return at < 0 ? 1 : lineAt(text, at) }

/** Load the one authoritative support matrix. Throws when it cannot be read. */
export async function loadSupport(root = ROOT) {
  const file = join(root, SSOT_MODULE)
  if (!existsSync(file)) throw new Error(`${SSOT_MODULE} 不存在，无法读取版本真相源`)
  const module = await import(pathToFileURL(file).href)
  const range = module.SUPPORTED_DSH_RANGE
  const baseline = module.BASELINE_DSH_VERSION
  const peerPackages = module.DSH_PEER_PACKAGES
  if (typeof range !== 'string' || JSON_RANGE.exec(range) === null) {
    throw new Error(`SUPPORTED_DSH_RANGE 不是 ">=lower <upper" 区间：${String(range)}`)
  }
  if (typeof baseline !== 'string' || !range.startsWith(`>=${baseline} `)) {
    throw new Error(`BASELINE_DSH_VERSION 不是区间下界：${String(baseline)}`)
  }
  if (!Array.isArray(peerPackages) || peerPackages.length === 0
    || peerPackages.some(name => typeof name !== 'string' || !name.startsWith(DSH_PACKAGE_PREFIX))) {
    throw new Error('DSH_PEER_PACKAGES 必须是非空的 @deepseek-ai/dsh-* 包名数组')
  }
  return { range, baseline, peerPackages: [...peerPackages], source: readFileSync(file, 'utf8') }
}

/** All start/end marker pairs, plus an unclosed-marker flag. */
function markerPairs(text, start, end) {
  const pairs = []
  let index = 0
  let unclosed = false
  while (true) {
    const begin = text.indexOf(start, index)
    if (begin < 0) break
    const close = text.indexOf(end, begin + start.length)
    if (close < 0) { unclosed = true; break }
    pairs.push({ start: begin, end: close + end.length, contentStart: begin + start.length, contentEnd: close })
    index = close + end.length
  }
  return { pairs, unclosed }
}

/** Replace non-newline characters inside spans with spaces, keeping line numbers. */
function blankSpans(text, spans) {
  let out = ''
  let cursor = 0
  for (const span of [...spans].sort((left, right) => left.start - right.start)) {
    if (span.start < cursor) continue
    out += text.slice(cursor, span.start)
    out += text.slice(span.start, span.end).replace(/[^\n]/g, ' ')
    cursor = span.end
  }
  return out + text.slice(cursor)
}

function replaceMarked(text, start, end, value) {
  let out = ''
  let index = 0
  while (true) {
    const begin = text.indexOf(start, index)
    if (begin < 0) { out += text.slice(index); break }
    const close = text.indexOf(end, begin + start.length)
    if (close < 0) { out += text.slice(index); break }
    out += text.slice(index, begin + start.length) + value
    // Resume at the END marker: the next pass appends it and everything after,
    // so the tail is never copied twice.
    index = close
  }
  return out
}

function sourceProblems(support) {
  const problems = []
  const lower = JSON_RANGE.exec(support.range)?.[1]
  if (support.baseline !== lower) {
    problems.push({ file: SSOT_MODULE, line: 1, message: `BASELINE_DSH_VERSION = ${support.baseline}，不是区间下界 ${String(lower)}` })
  }
  const shapes = [...support.source.matchAll(RANGE_SHAPE)]
  if (shapes.length !== 1) {
    problems.push({
      file: SSOT_MODULE,
      line: shapes[1] === undefined ? 1 : lineAt(support.source, shapes[1].index),
      message: `源码里有 ${shapes.length} 处区间字面量（只允许 SUPPORTED_DSH_RANGE 这一处）`,
    })
  }
  if (/BASELINE_DSH_VERSION\s*=\s*['"]/.test(support.source)) {
    const match = /BASELINE_DSH_VERSION\s*=\s*['"]/.exec(support.source)
    problems.push({
      file: SSOT_MODULE,
      line: match === null ? 1 : lineAt(support.source, match.index),
      message: 'BASELINE_DSH_VERSION 又写成了字面量，必须从 SUPPORTED_DSH_RANGE 派生',
    })
  }
  return problems
}

function readPackage(root) {
  const raw = readFileSync(join(root, 'package.json'), 'utf8')
  try {
    return { raw, pkg: JSON.parse(raw) }
  } catch (error) {
    return { raw, pkg: null, error: error instanceof Error ? error.message : String(error) }
  }
}

function packageProblems(root, support) {
  const { raw, pkg, error } = readPackage(root)
  if (pkg === null) return [{ file: 'package.json', line: 1, message: `不是合法 JSON：${String(error)}` }]
  const problems = []
  // Point at the `"dsh"` key inside engines, not just the engines block.
  const enginesLine = lineOf(raw, '"dsh":')
  if (pkg.engines?.dsh !== support.range) {
    problems.push({
      file: 'package.json',
      line: enginesLine,
      message: `engines.dsh = ${JSON.stringify(pkg.engines?.dsh)}，真相源是 ${JSON.stringify(support.range)}`,
    })
  }
  const peers = pkg.peerDependencies ?? {}
  const declared = Object.keys(peers).filter(name => name.startsWith(DSH_PACKAGE_PREFIX))
  const expected = new Set(support.peerPackages)
  for (const name of declared) {
    if (!expected.has(name)) {
      problems.push({ file: 'package.json', line: 1, message: `peerDependencies 里多了 ${name}，它不在 DSH_PEER_PACKAGES` })
    }
  }
  for (const name of support.peerPackages) {
    const value = peers[name]
    const line = lineOf(raw, `"${name}"`)
    if (value === undefined) {
      problems.push({ file: 'package.json', line, message: `peerDependencies 缺 ${name}` })
    } else if (value !== support.range) {
      problems.push({
        file: 'package.json',
        line,
        message: `${name} 的 peer 区间 = ${JSON.stringify(value)}，真相源是 ${JSON.stringify(support.range)}`,
      })
    }
  }
  return problems
}

function docProblems(root, support) {
  const problems = []
  const rangePayload = `\`${support.range}\``
  const baselinePayload = `\`${support.baseline}\``
  for (const doc of MARKED_DOCS) {
    const file = join(root, doc)
    if (!existsSync(file)) {
      problems.push({ file: doc, line: 1, message: '缺少这个派生文档' })
      continue
    }
    const text = readFileSync(file, 'utf8')
    const ranges = markerPairs(text, RANGE_START, RANGE_END)
    const baselines = markerPairs(text, BASELINE_START, BASELINE_END)
    if (ranges.unclosed) problems.push({ file: doc, line: lineAt(text, text.indexOf(RANGE_START)), message: 'dsh-range 标记没有闭合' })
    if (ranges.pairs.length === 0) problems.push({ file: doc, line: 1, message: '缺少 dsh-range 标记区块（支持区间必须由脚本重写）' })
    for (const pair of ranges.pairs) {
      const actual = text.slice(pair.contentStart, pair.contentEnd)
      if (actual !== rangePayload) {
        problems.push({
          file: doc,
          line: lineAt(text, pair.contentStart),
          message: `标记区块写的是 ${JSON.stringify(actual)}，真相源是 ${JSON.stringify(rangePayload)}`,
        })
      }
    }
    if (baselines.unclosed) problems.push({ file: doc, line: 1, message: 'dsh-baseline 标记没有闭合' })
    for (const pair of baselines.pairs) {
      const actual = text.slice(pair.contentStart, pair.contentEnd)
      if (actual !== baselinePayload) {
        problems.push({
          file: doc,
          line: lineAt(text, pair.contentStart),
          message: `基线标记写的是 ${JSON.stringify(actual)}，真相源是 ${JSON.stringify(baselinePayload)}`,
        })
      }
    }
    const blanked = blankSpans(text, [...ranges.pairs, ...baselines.pairs])
    for (const match of blanked.matchAll(RANGE_SHAPE)) {
      problems.push({ file: doc, line: lineAt(blanked, match.index), message: `标记区块外还有手写区间 ${JSON.stringify(match[0])}` })
    }
    let from = 0
    while (true) {
      const at = blanked.indexOf(support.baseline, from)
      if (at < 0) break
      problems.push({ file: doc, line: lineAt(blanked, at), message: `标记区块外还有手写基线 ${support.baseline}` })
      from = at + support.baseline.length
    }
  }
  return problems
}

/** The baseline version fixture must track package.json devDependencies. */
export async function checkFixtureAlignment(root = ROOT, support) {
  const matrix = support ?? await loadSupport(root)
  const { pkg, error } = readPackage(root)
  if (pkg === null) return [{ file: 'package.json', line: 1, message: `不是合法 JSON：${String(error)}` }]
  const dshDev = Object.entries(pkg.devDependencies ?? {}).filter(([name]) => name.startsWith(DSH_PACKAGE_PREFIX))
  if (dshDev.length === 0) {
    return [{ file: 'package.json', line: 1, message: 'devDependencies 里没有 @deepseek-ai/dsh-*，无法给版本夹具定锚' }]
  }
  const versions = [...new Set(dshDev.map(([, version]) => version))]
  if (versions.length !== 1) {
    return [{
      file: 'package.json',
      line: 1,
      message: `devDependencies 里的 DSH 包版本不统一：${dshDev.map(([name, version]) => `${name}@${version}`).join(', ')}`,
    }]
  }
  const expected = versions[0]
  const fixture = join(root, BASELINE_FIXTURE)
  if (!existsSync(fixture)) return [{ file: BASELINE_FIXTURE, line: 1, message: '基线版本夹具不存在' }]
  let actual
  try {
    actual = JSON.parse(readFileSync(fixture, 'utf8')).version
  } catch (error) {
    return [{ file: BASELINE_FIXTURE, line: 1, message: `夹具不是合法 JSON：${String(error)}` }]
  }
  if (actual !== expected) {
    return [{
      file: BASELINE_FIXTURE,
      line: 1,
      message: `夹具声明 ${String(actual)}，与 package.json devDependencies 的 ${expected} 不一致（夹具必须跟运行时依赖对齐）`,
    }]
  }
  if (expected !== matrix.baseline) {
    return [{
      file: 'package.json',
      line: 1,
      message: `devDependencies 的 DSH 版本 ${expected} 与基线 ${matrix.baseline} 不一致`,
    }]
  }
  return []
}

const CODE_ROOTS = ['scripts', 'src', 'tests']
const CODE_EXTENSIONS = /\.(?:mjs|mts|ts|tsx)$/

function walkCode(root, directory, files = []) {
  const absolute = join(root, directory)
  if (!existsSync(absolute)) return files
  for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = join(directory, entry.name)
    if (entry.isDirectory()) walkCode(root, relative, files)
    else if (entry.isFile() && CODE_EXTENSIONS.test(entry.name)) files.push(relative)
  }
  return files
}

/** A second copy of the range in code is the drift this gate exists to stop. */
function codeCopyProblems(root, support) {
  const problems = []
  for (const directory of CODE_ROOTS) {
    for (const file of walkCode(root, directory)) {
      if (file === SSOT_MODULE) continue
      const text = readFileSync(join(root, file), 'utf8')
      let from = 0
      while (true) {
        const at = text.indexOf(support.range, from)
        if (at < 0) break
        problems.push({ file, line: lineAt(text, at), message: `代码里又抄了一份支持区间 ${JSON.stringify(support.range)}；区间只能定义在 ${SSOT_MODULE}` })
        from = at + support.range.length
      }
    }
  }
  return problems
}

/** Every derived place checked against the one truth. Empty means green. */
export async function checkVersionSsot(root = ROOT) {
  let support
  try {
    support = await loadSupport(root)
  } catch (error) {
    return [{ file: SSOT_MODULE, line: 1, message: error instanceof Error ? error.message : String(error) }]
  }
  return [
    ...sourceProblems(support),
    ...packageProblems(root, support),
    ...docProblems(root, support),
    ...codeCopyProblems(root, support),
    ...await checkFixtureAlignment(root, support),
  ]
}

/** Rewrite only the derived places; returns the changed repo-relative paths. */
export async function syncVersionSsot(root = ROOT) {
  const support = await loadSupport(root)
  const rangePayload = `\`${support.range}\``
  const baselinePayload = `\`${support.baseline}\``
  const changed = []
  const pkgPath = join(root, 'package.json')
  const { pkg } = readPackage(root)
  if (pkg === null) throw new Error('package.json 不是合法 JSON，无法同步版本真相源')
  const next = structuredClone(pkg)
  next.engines = { ...(next.engines ?? {}), dsh: support.range }
  next.peerDependencies = { ...(next.peerDependencies ?? {}) }
  for (const name of support.peerPackages) next.peerDependencies[name] = support.range
  if (JSON.stringify(next) !== JSON.stringify(pkg)) {
    writeFileSync(pkgPath, JSON.stringify(next, null, 2) + '\n')
    changed.push('package.json')
  }
  for (const doc of MARKED_DOCS) {
    const file = join(root, doc)
    if (!existsSync(file)) continue
    const text = readFileSync(file, 'utf8')
    let next = replaceMarked(text, RANGE_START, RANGE_END, rangePayload)
    next = replaceMarked(next, BASELINE_START, BASELINE_END, baselinePayload)
    if (next !== text) {
      writeFileSync(file, next)
      changed.push(doc)
    }
  }
  return changed
}

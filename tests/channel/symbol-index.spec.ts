import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'

/**
 * Behavioural contract for `scripts/symbol-index.mjs`.
 *
 * The CLI is `node scripts/symbol-index.mjs <file> [--json]`. Line numbers are
 * 1-based and the interval is closed. The seven anchors below were read from the
 * sources independently of the script; each `endLine` is additionally checked
 * against the source text (a block terminator), so a script that guesses ends
 * cannot pass by coincidence.
 */

interface SymbolRow {
  kind: string
  name: string
  startLine: number
  endLine: number
  depth: number
  exported: boolean
  nested: boolean
  container: string | null
  sharedState: boolean
  declarationKind: string | null
  initializerKind: string | null
}

interface IndexReport {
  file: string
  absolutePath: string
  lineCount: number
  symbols: SymbolRow[]
}

interface CliResult {
  status: number
  stdout: string
  stderr: string
}

const SPEC_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SPEC_DIR, '..', '..')
const CLI = join(REPO_ROOT, 'scripts', 'symbol-index.mjs')

const REDLINE_CHANNEL = 'src/host/redline-channel.ts'
const SUPERVISOR_DOCK = 'src/client/components/supervisorDock.tsx'
const SUPERVISOR_CONTROLS = 'src/client/components/supervisorControls.tsx'
const MERGE_ACTION_BUS = 'src/client/components/mergeActionBus.ts'
const WORKTREE_MERGE = 'src/client/components/worktreeMerge.tsx'

const TMP_DIRS: string[] = []

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'symbol-index-'))
  TMP_DIRS.push(dir)
  return dir
}

function writeFixture(fileName: string, content: string): string {
  const file = join(makeTmpDir(), fileName)
  writeFileSync(file, content, 'utf8')
  return file
}

function runNode(cliPath: string, args: readonly string[]): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8' as BufferEncoding,
  })
  return {
    status: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

function runCli(args: readonly string[]): CliResult {
  return runNode(CLI, args)
}

function parseJson(stdout: string): IndexReport {
  const trimmed = stdout.trim()
  assert.ok(trimmed.startsWith('{'), `--json stdout must start with "{", got: ${stdout.slice(0, 200)}`)
  assert.ok(trimmed.endsWith('}'), `--json stdout must end with "}", got tail: ${stdout.slice(-200)}`)
  const parsed: unknown = JSON.parse(trimmed)
  assert.ok(typeof parsed === 'object' && parsed !== null, '--json payload must be an object')
  const report = parsed as IndexReport
  assert.ok(Array.isArray(report.symbols), '--json payload must carry a symbols array')
  return report
}

function reportOf(args: readonly string[]): IndexReport {
  const result = runCli([...args, '--json'])
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}; stderr: ${result.stderr}`)
  return parseJson(result.stdout)
}

function symbolNamed(report: IndexReport, name: string): SymbolRow {
  const matches = report.symbols.filter(row => row.name === name)
  assert.equal(matches.length, 1, `expected exactly one symbol named ${name}, got ${matches.length}`)
  return matches[0]
}

function hasSymbol(report: IndexReport, name: string): boolean {
  return report.symbols.some(row => row.name === name)
}

function sourceLine(relativePath: string, line: number): string {
  const text = readFileSync(join(REPO_ROOT, relativePath), 'utf8')
  return text.split('\n')[line - 1] ?? ''
}

interface TableRow {
  cells: string[]
}

function parseTable(stdout: string): TableRow[] {
  return stdout
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => ({ cells: line.split('|').map(cell => cell.trim()) }))
}

function tableRowFor(rows: TableRow[], name: string): TableRow {
  const matches = rows.filter(row => row.cells[1] === name || row.cells[1] === `*${name}`)
  assert.equal(matches.length, 1, `expected exactly one table row for ${name}, got ${matches.length}`)
  return matches[0]
}

afterEach(() => {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const CHANNEL_SHAPE_FIXTURE = [
  '// Deterministic fixture mirroring the channel export shapes without pinning',
  '// volatile line numbers inside src/host/redline-channel.ts.',
  'export interface SampleOpContext {',
  '  readonly ctx: unknown',
  '  readonly op: string',
  '}',
  '',
  'export const SAMPLE_SLOW_ROUTE_MS = 25_000',
  '',
  'export function watchSampleChannel(ctx: SampleOpContext): void {',
  '  if (ctx.op.length === 0) {',
  '    return',
  '  }',
  '}',
  '',
].join('\n')

function lineCountOf(relativePath: string): number {
  const text = readFileSync(join(REPO_ROOT, relativePath), 'utf8')
  const lines = text.split('\n')
  return text.endsWith('\n') ? lines.length - 1 : lines.length
}

describe('symbol-index: anchored line evidence (1-based, closed interval)', () => {
  test('deterministic channel fixture reports exported interface, shared const and function with exact 1-based spans', () => {
    const fixture = writeFixture('channel-shape.ts', CHANNEL_SHAPE_FIXTURE)
    const report = reportOf([fixture])
    assert.equal(report.file, fixture)
    assert.equal(report.absolutePath, fixture)
    assert.equal(report.lineCount, 14)

    const iface = symbolNamed(report, 'SampleOpContext')
    assert.equal(iface.kind, 'export-interface')
    assert.equal(iface.startLine, 3)
    assert.equal(iface.endLine, 6)
    assert.equal(iface.depth, 0)
    assert.equal(iface.exported, true)
    assert.equal(iface.nested, false)
    assert.equal(iface.container, null)
    assert.equal(iface.sharedState, false)

    const constant = symbolNamed(report, 'SAMPLE_SLOW_ROUTE_MS')
    assert.equal(constant.kind, 'export-const')
    assert.equal(constant.startLine, 8)
    assert.equal(constant.endLine, 8)
    assert.equal(constant.depth, 0)
    assert.equal(constant.exported, true)
    assert.equal(constant.sharedState, true)
    assert.equal(constant.declarationKind, 'const')
    assert.equal(constant.initializerKind, 'primitive')

    const fn = symbolNamed(report, 'watchSampleChannel')
    assert.equal(fn.kind, 'export-function')
    assert.equal(fn.startLine, 10)
    assert.equal(fn.endLine, 14)
    assert.equal(fn.depth, 0)
    assert.equal(fn.exported, true)
    assert.equal(fn.nested, false)
    assert.equal(fn.container, null)
    assert.equal(fn.sharedState, false)
  })

  test('src/host/redline-channel.ts indexes watchRedlineChannel accurately without pinning volatile line numbers', () => {
    const report = reportOf([REDLINE_CHANNEL])
    assert.equal(report.file, REDLINE_CHANNEL)
    assert.equal(report.absolutePath, join(REPO_ROOT, REDLINE_CHANNEL))
    assert.equal(report.lineCount, lineCountOf(REDLINE_CHANNEL))

    const row = symbolNamed(report, 'watchRedlineChannel')
    assert.equal(row.kind, 'export-function')
    assert.equal(row.depth, 0)
    assert.equal(row.exported, true)
    assert.equal(row.nested, false)
    assert.equal(row.container, null)
    assert.equal(row.sharedState, false)
    assert.match(sourceLine(REDLINE_CHANNEL, row.startLine), /^export function watchRedlineChannel\b/)
    assert.ok(row.endLine > row.startLine, 'watchRedlineChannel must span multiple lines')
    assert.match(sourceLine(REDLINE_CHANNEL, row.endLine), /^[\s)\]};,]*$/)
  })

  test('src/client/components/mergeActionBus.ts reports entries at 62 as Map-backed shared state', () => {
    const report = reportOf([MERGE_ACTION_BUS])
    assert.equal(report.lineCount, lineCountOf(MERGE_ACTION_BUS))

    const row = symbolNamed(report, 'entries')
    assert.equal(row.kind, 'const')
    assert.equal(row.startLine, 62)
    assert.equal(row.endLine, 62)
    assert.equal(row.depth, 0)
    assert.equal(row.exported, false)
    assert.equal(row.sharedState, true)
    assert.equal(row.declarationKind, 'const')
    assert.equal(row.initializerKind, 'map')
  })

  test('src/client/components/supervisorControls.tsx reports SUPERVISOR_BLOCK_CATEGORY_SET at 23-30 as Set-backed', () => {
    const report = reportOf([SUPERVISOR_CONTROLS])
    assert.equal(report.lineCount, lineCountOf(SUPERVISOR_CONTROLS))

    const row = symbolNamed(report, 'SUPERVISOR_BLOCK_CATEGORY_SET')
    assert.equal(row.kind, 'export-const')
    assert.equal(row.startLine, 23)
    assert.equal(row.endLine, 30)
    assert.equal(row.depth, 0)
    assert.equal(row.exported, true)
    assert.equal(row.sharedState, true)
    assert.equal(row.declarationKind, 'const')
    assert.equal(row.initializerKind, 'set')
  })

  test('src/client/components/worktreeMerge.tsx reports WorktreeMergeArea at 190-770', () => {
    const report = reportOf([WORKTREE_MERGE])
    const row = symbolNamed(report, 'WorktreeMergeArea')
    assert.equal(row.kind, 'export-function')
    assert.equal(row.startLine, 190)
    assert.equal(row.endLine, 770)
    assert.equal(row.depth, 0)
    assert.equal(row.exported, true)
    assert.equal(row.nested, false)
  })

  test('src/client/components/worktreeMerge.tsx reports confirmMerge nested in WorktreeMergeArea at 497-549', () => {
    const report = reportOf([WORKTREE_MERGE])
    const row = symbolNamed(report, 'confirmMerge')
    assert.equal(row.kind, 'nested-const')
    assert.equal(row.startLine, 497)
    assert.equal(row.endLine, 549)
    assert.equal(row.depth, 1)
    assert.equal(row.nested, true)
    assert.equal(row.container, 'WorktreeMergeArea')
    assert.equal(row.exported, false)
    assert.equal(row.sharedState, false)
  })

  test('reports depth-2 handlers inside makeSupervisorDock with the direct container', () => {
    const report = reportOf([SUPERVISOR_DOCK])

    const top = symbolNamed(report, 'makeSupervisorDock')
    assert.equal(top.kind, 'export-function')
    assert.equal(top.depth, 0)
    assert.equal(top.exported, true)
    assert.equal(top.container, null)
    assert.equal(top.startLine, 149)
    assert.equal(top.endLine, 996)

    const handler = symbolNamed(report, 'runDockWrite')
    assert.equal(handler.kind, 'nested-const')
    assert.equal(handler.depth, 1)
    assert.equal(handler.nested, true)
    assert.equal(handler.container, 'makeSupervisorDock')
    assert.equal(handler.startLine, 310)
    assert.equal(handler.endLine, 371)

    const depthTwoAnchors: Array<[string, number, number]> = [
      ['stillOwns', 329, 332],
      ['fail', 333, 335],
    ]
    for (const [name, startLine, endLine] of depthTwoAnchors) {
      const row = symbolNamed(report, name)
      assert.equal(row.kind, 'nested-const', `${name} kind`)
      assert.equal(row.depth, 2, `${name} depth`)
      assert.equal(row.nested, true, `${name} nested`)
      assert.equal(row.container, 'runDockWrite', `${name} container`)
      assert.equal(row.startLine, startLine, `${name} startLine`)
      assert.equal(row.endLine, endLine, `${name} endLine`)
    }
  })

  test('every anchored endLine lands on a closing token in the source (independent evidence)', () => {
    const channelFixture = writeFixture('channel-shape-anchors.ts', CHANNEL_SHAPE_FIXTURE)
    const anchors: Array<{ file: string; name: string; startLine: number; endLine: number; isAbsolute?: boolean }> = [
      { file: channelFixture, name: 'SampleOpContext', startLine: 3, endLine: 6, isAbsolute: true },
      { file: channelFixture, name: 'SAMPLE_SLOW_ROUTE_MS', startLine: 8, endLine: 8, isAbsolute: true },
      { file: channelFixture, name: 'watchSampleChannel', startLine: 10, endLine: 14, isAbsolute: true },
      { file: MERGE_ACTION_BUS, name: 'entries', startLine: 62, endLine: 62 },
      { file: SUPERVISOR_CONTROLS, name: 'SUPERVISOR_BLOCK_CATEGORY_SET', startLine: 23, endLine: 30 },
      { file: WORKTREE_MERGE, name: 'WorktreeMergeArea', startLine: 190, endLine: 770 },
      { file: WORKTREE_MERGE, name: 'confirmMerge', startLine: 497, endLine: 549 },
    ]

    for (const anchor of anchors) {
      const report = reportOf([anchor.file])
      const row = symbolNamed(report, anchor.name)
      assert.equal(row.startLine, anchor.startLine, `${anchor.name} startLine`)
      assert.equal(row.endLine, anchor.endLine, `${anchor.name} endLine`)

      const text = readFileSync(anchor.isAbsolute ? anchor.file : join(REPO_ROOT, anchor.file), 'utf8')
      const endText = row.endLine === row.startLine ? '' : (text.split('\n')[row.endLine - 1] ?? '')
      const closesBlock = row.endLine === row.startLine || /^[\s)\]};,]*$/.test(endText)
      assert.ok(
        closesBlock,
        `${anchor.name} endLine ${row.endLine} must be a block terminator, got: ${JSON.stringify(endText)}`,
      )
    }
  })
})

describe('symbol-index: --json and table output', () => {
  test('--json writes parseable JSON to stdout and nothing else', () => {
    const result = runCli([SUPERVISOR_DOCK, '--json'])
    assert.equal(result.status, 0)
    assert.ok(!result.stdout.includes('symbol-index:'), `stdout must not carry logs, got: ${result.stdout.slice(0, 200)}`)
    assert.ok(!result.stdout.includes('\u001b'), 'stdout must not carry ANSI escapes')
    const report = parseJson(result.stdout)
    assert.ok(report.symbols.length > 10, `expected a populated index, got ${report.symbols.length}`)
  })

  test('table output starts with the six required columns', () => {
    const result = runCli([REDLINE_CHANNEL])
    assert.equal(result.status, 0)
    const rows = parseTable(result.stdout)
    assert.deepEqual(rows[0]?.cells, ['KIND', 'NAME', 'START', 'END', 'LINES', 'CONTAINER'])
    assert.ok(!result.stdout.includes('\u001b'), 'table must not carry ANSI escapes')
  })

  test('table shows exported and nested rows distinguishably', () => {
    const result = runCli([WORKTREE_MERGE])
    assert.equal(result.status, 0)
    const rows = parseTable(result.stdout)

    const exported = tableRowFor(rows, 'WorktreeMergeArea')
    assert.equal(exported.cells[0], 'export-function')
    assert.equal(exported.cells[1], '*WorktreeMergeArea')
    assert.equal(exported.cells[2], '190')
    assert.equal(exported.cells[3], '770')
    assert.equal(exported.cells[4], '581')

    const nested = tableRowFor(rows, 'confirmMerge')
    assert.equal(nested.cells[0], 'nested-const')
    assert.equal(nested.cells[2], '497')
    assert.equal(nested.cells[3], '549')
    assert.equal(nested.cells[4], '53')
    assert.equal(nested.cells[5], 'WorktreeMergeArea')
  })

  test('table indents nested names by two spaces per depth level', () => {
    const linesOf = (file: string): string[] => {
      const result = runCli([file])
      assert.equal(result.status, 0)
      return result.stdout.split('\n').filter(line => line.trim().length > 0 && !line.startsWith('KIND'))
    }

    const leading = (lines: string[], nameCell: string): number => {
      const line = lines.find(candidate => candidate.split('|')[1]?.trim() === nameCell)
      assert.ok(line !== undefined, `table must contain a NAME cell "${nameCell}"`)
      const cell = line.split('|')[1]
      assert.ok(cell !== undefined)
      return cell.length - cell.trimStart().length
    }

    const mergeLines = linesOf(WORKTREE_MERGE)
    const mergeTopLevel = leading(mergeLines, '*WorktreeMergeArea')
    assert.equal(leading(mergeLines, 'confirmMerge') - mergeTopLevel, 2, 'depth 1 indents two spaces')

    const dockLines = linesOf(SUPERVISOR_DOCK)
    const dockTopLevel = leading(dockLines, '*makeSupervisorDock')
    assert.equal(leading(dockLines, 'runDockWrite') - dockTopLevel, 2, 'depth 1 indents two spaces')
    assert.equal(leading(dockLines, 'stillOwns') - dockTopLevel, 4, 'depth 2 indents four spaces')

    const depthTwo = tableRowFor(parseTable(runCli([SUPERVISOR_DOCK]).stdout), 'stillOwns')
    assert.equal(depthTwo.cells[0], 'nested-const')
    assert.equal(depthTwo.cells[5], 'runDockWrite')
  })

  test('repeated runs on the same file are byte-identical (idempotent, cold-start safe)', () => {
    const first = runCli([REDLINE_CHANNEL, '--json'])
    const second = runCli([REDLINE_CHANNEL, '--json'])
    assert.equal(first.status, 0)
    assert.equal(second.status, 0)
    assert.equal(first.stdout, second.stdout)
    assert.equal(first.stderr, '')
  })
})

describe('symbol-index: non-zero exit paths', () => {
  test('a missing path exits 1 and names the path on stderr', () => {
    const missing = join(makeTmpDir(), 'no-such-file.ts')
    const result = runCli([missing])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.includes(missing), `stderr must name the path, got: ${result.stderr}`)
    assert.match(result.stderr, /not found|不存在/i)
  })

  test('a directory exits 1 instead of reading it as a file', () => {
    const dir = makeTmpDir()
    const result = runCli([dir])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.includes(dir), `stderr must name the path, got: ${result.stderr}`)
  })

  test('an unknown flag exits 2 with usage', () => {
    const result = runCli([REDLINE_CHANNEL, '--nope'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /usage/i)
    assert.ok(result.stderr.includes('--json'), 'usage must document the --json flag')
  })

  test('a missing file argument exits 2 with usage', () => {
    const result = runCli([])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /usage/i)
  })

  test('two file arguments exit 2 with usage', () => {
    const result = runCli([REDLINE_CHANNEL, SUPERVISOR_DOCK])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /usage/i)
  })

  test('an unsupported extension exits 2 and lists the supported ones', () => {
    const file = writeFixture('notes.txt', 'export const ignored = 1\n')
    const result = runCli([file])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.includes('.tsx'), `stderr must list supported extensions, got: ${result.stderr}`)
    assert.ok(result.stderr.includes('.mjs'), `stderr must list supported extensions, got: ${result.stderr}`)
  })

  test('a syntactically broken fixture exits 1 with a located diagnostic', () => {
    const file = writeFixture('broken.ts', 'const broken = {\n')
    const result = runCli([file])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.includes(file), `stderr must name the file, got: ${result.stderr}`)
    assert.match(result.stderr, /:\d+:\d+/, `stderr must carry line:column, got: ${result.stderr}`)
    assert.match(result.stderr, /expected|syntax/i)
  })
})

describe('symbol-index: AST only, never regex or string splitting', () => {
  test('string, comment and template-literal decoys are never indexed as symbols', () => {
    const lines = [
      'const s = "function fake() {"',
      '// function ghost() {}',
      'const t = `export const phantom = 1`',
      '/* export interface AlsoFake { x: string } */',
      'export const realSymbol = 1',
      'export function realFunction(): void {}',
    ]
    const file = writeFixture('decoys.ts', `${lines.join('\n')}\n`)

    const report = reportOf([file])
    assert.equal(report.lineCount, lines.length)

    for (const decoy of ['fake', 'ghost', 'phantom', 'AlsoFake']) {
      assert.ok(!hasSymbol(report, decoy), `decoy ${decoy} must not be reported as a symbol`)
    }
    assert.equal(symbolNamed(report, 'realSymbol').kind, 'export-const')
    assert.equal(symbolNamed(report, 'realFunction').kind, 'export-function')
    assert.equal(symbolNamed(report, 's').initializerKind, 'primitive')
  })
})

describe('symbol-index: top-level shared state classification', () => {
  test('Map, Set, array, object, function, class, primitive and other initializers are classified', () => {
    const file = writeFixture(
      'state.ts',
      [
        'export const plainMap = new Map()',
        'export const plainSet = new Set()',
        'export const typedMap = new Map<string, number>()',
        "export const typedSet = new Set<string>(['a'])",
        'export const frozenList = Object.freeze([1, 2])',
        'export const arrayValue = [1, 2]',
        'export const objectValue = { a: 1 }',
        'export const functionValue = (): void => {}',
        'export const classValue = class {}',
        'export const primitiveValue = 42',
        'export const otherValue = makeThing()',
        'export let mutableCounter = 0',
        'export var legacyCounter = 0',
        '',
      ].join('\n'),
    )

    const report = reportOf([file])
    const expected: Record<string, string> = {
      plainMap: 'map',
      plainSet: 'set',
      typedMap: 'map',
      typedSet: 'set',
      frozenList: 'array',
      arrayValue: 'array',
      objectValue: 'object',
      functionValue: 'function',
      classValue: 'class',
      primitiveValue: 'primitive',
      otherValue: 'other',
    }

    for (const [name, initializerKind] of Object.entries(expected)) {
      const row = symbolNamed(report, name)
      assert.equal(row.initializerKind, initializerKind, `${name} initializerKind`)
      assert.equal(row.sharedState, true, `${name} must be marked shared state`)
      assert.equal(row.declarationKind, 'const', `${name} declarationKind`)
    }

    const mutable = symbolNamed(report, 'mutableCounter')
    assert.equal(mutable.declarationKind, 'let')
    assert.equal(mutable.sharedState, true)
    assert.equal(mutable.exported, true)

    const legacy = symbolNamed(report, 'legacyCounter')
    assert.equal(legacy.declarationKind, 'var')
    assert.equal(legacy.sharedState, true)
    assert.equal(legacy.exported, true)
  })
})

describe('symbol-index: kind coverage', () => {
  test('interfaces, types, classes, methods, functions, re-exports and local declarations are all indexed', () => {
    const file = writeFixture(
      'kinds.ts',
      [
        'export interface ExportedShape { readonly id: string }',
        'interface LocalShape { id: string }',
        'export type ExportedAlias = string',
        'type LocalAlias = number',
        'export class ExportedBox {',
        '  run(): void {}',
        '}',
        'class LocalBox {',
        '  stop(): void {}',
        '}',
        'export function exportedFn(): void {}',
        'function localFn(): void {}',
        'export const exportedConst = 1',
        'const localConst = 1',
        'export let exportedLet = 1',
        'let localLet = 1',
        "export { thing } from './other'",
        '',
      ].join('\n'),
    )

    const report = reportOf([file])
    const expected: Array<[string, string]> = [
      ['ExportedShape', 'export-interface'],
      ['LocalShape', 'interface'],
      ['ExportedAlias', 'export-type'],
      ['LocalAlias', 'type'],
      ['ExportedBox', 'export-class'],
      ['LocalBox', 'class'],
      ['exportedFn', 'export-function'],
      ['localFn', 'function'],
      ['exportedConst', 'export-const'],
      ['localConst', 'const'],
      ['exportedLet', 'let'],
      ['localLet', 'let'],
    ]

    for (const [name, kind] of expected) {
      assert.equal(symbolNamed(report, name).kind, kind, `${name} kind`)
    }

    const method = symbolNamed(report, 'run')
    assert.equal(method.kind, 'method')
    assert.equal(method.container, 'ExportedBox')

    const reExport = report.symbols.filter(row => row.kind === 're-export')
    assert.equal(reExport.length, 1, 'the re-export statement must be indexed exactly once')
    assert.equal(reExport[0].name, './other')
  })
})

describe('symbol-index: nested handler threshold (span >= 200 lines)', () => {
  test('an outer function spanning 199 lines hides its named handler', () => {
    const padding = Array.from({ length: 196 }, (_, index) => `  const padUnder${index} = ${index}`)
    const content = [
      'export function boundaryUnder(): void {',
      '  const underHandler = (): void => {}',
      ...padding,
      '}',
    ].join('\n')

    assert.equal(content.split('\n').length, 199, 'fixture must span exactly 199 lines')

    const report = reportOf([writeFixture('under.ts', content)])
    assert.equal(symbolNamed(report, 'boundaryUnder').endLine, 199)
    assert.ok(!hasSymbol(report, 'underHandler'), 'a 199-line container must not emit nested handlers')
  })

  test('an outer function spanning 200 lines emits all five handler shapes with the container name', () => {
    const padding = Array.from({ length: 193 }, (_, index) => `  const padAt${index} = ${index}`)
    const content = [
      'export function boundaryAt(): void {',
      '  function namedHandler(): void {}',
      '  const arrowHandler = (): void => {}',
      '  const exprHandler = function (): void {}',
      '  const cbHandler = useCallback(() => {}, [])',
      '  const memoHandler = useMemo(() => 1, [])',
      ...padding,
      '}',
    ].join('\n')

    assert.equal(content.split('\n').length, 200, 'fixture must span exactly 200 lines')

    const report = reportOf([writeFixture('at.ts', content)])
    assert.equal(symbolNamed(report, 'boundaryAt').endLine, 200)

    const shapes: Array<[string, string]> = [
      ['namedHandler', 'nested-function'],
      ['arrowHandler', 'nested-const'],
      ['exprHandler', 'nested-const'],
      ['cbHandler', 'nested-const'],
      ['memoHandler', 'nested-const'],
    ]
    for (const [name, kind] of shapes) {
      const row = symbolNamed(report, name)
      assert.equal(row.kind, kind, `${name} kind`)
      assert.equal(row.depth, 1, `${name} depth`)
      assert.equal(row.nested, true, `${name} nested flag`)
      assert.equal(row.container, 'boundaryAt', `${name} container`)
    }

    assert.equal(symbolNamed(report, 'namedHandler').startLine, 2)
    assert.equal(symbolNamed(report, 'memoHandler').startLine, 6)
  })

  test('depth 3 handlers are never reported (hard nested depth cap)', () => {
    const padding = Array.from({ length: 191 }, (_, index) => `  const padDeep${index} = ${index}`)
    const content = [
      'export function depthBoundary(): void {',
      '  const first = useCallback((): void => {',
      '    const second = (): void => {',
      '      const third = (): void => {}',
      '      void third',
      '    }',
      '    void second',
      '  }, [])',
      ...padding,
      '}',
    ].join('\n')

    assert.equal(content.split('\n').length, 200, 'fixture must span exactly 200 lines')

    const report = reportOf([writeFixture('depth3.ts', content)])
    assert.equal(symbolNamed(report, 'depthBoundary').endLine, 200)

    const first = symbolNamed(report, 'first')
    assert.equal(first.depth, 1, 'depth-1 handler')
    assert.equal(first.container, 'depthBoundary')
    assert.equal(first.startLine, 2)
    assert.equal(first.endLine, 8)

    // Depth 2 is reported even though its depth-1 parent is only seven lines
    // long: the 200-line gate is measured on the outermost function only.
    const second = symbolNamed(report, 'second')
    assert.equal(second.depth, 2, 'depth-2 handler')
    assert.equal(second.container, 'first')
    assert.equal(second.startLine, 3)
    assert.equal(second.endLine, 6)

    assert.ok(!hasSymbol(report, 'third'), 'depth 3 must not be reported')
  })
})

describe('symbol-index: extension coverage', () => {
  test('.tsx fixtures are parsed with the TSX script kind (JSX is legal)', () => {
    const file = writeFixture(
      'view.tsx',
      [
        'export const viewRows = new Map<string, number>()',
        'export function TmpView(): JSX.Element {',
        '  const label = <span>ok</span>',
        '  return <div>{label}</div>',
        '}',
        '',
      ].join('\n'),
    )

    const report = reportOf([file])
    assert.equal(symbolNamed(report, 'viewRows').initializerKind, 'map')
    const view = symbolNamed(report, 'TmpView')
    assert.equal(view.kind, 'export-function')
    assert.equal(view.startLine, 2)
    assert.equal(view.endLine, 5)
  })

  test('.mjs and .js fixtures are parsed (including top-level await in ESM)', () => {
    const mjs = writeFixture(
      'mod.mjs',
      ['export const mjsMap = new Map()', 'export async function mjsFn() { await Promise.resolve() }', ''].join('\n'),
    )
    const mjsReport = reportOf([mjs])
    assert.equal(symbolNamed(mjsReport, 'mjsMap').kind, 'export-const')
    assert.equal(symbolNamed(mjsReport, 'mjsMap').initializerKind, 'map')
    assert.equal(symbolNamed(mjsReport, 'mjsFn').kind, 'export-function')

    const js = writeFixture(
      'mod.js',
      ['export const jsSet = new Set([1])', 'export function jsFn() {}', ''].join('\n'),
    )
    const jsReport = reportOf([js])
    assert.equal(symbolNamed(jsReport, 'jsSet').initializerKind, 'set')
    assert.equal(symbolNamed(jsReport, 'jsFn').kind, 'export-function')
  })
})

/**
 * 一个只有 TS7 原生壳的桩检出：`node_modules/typescript` 只导出 version（和
 * 原生版一样没有 `createSourceFile`），没有 `node_modules/.pnpm` 的 classic 编译器。
 *
 * 用桩而不是「拷到 os.tmpdir() 就完事」，是因为后者把结论押在本机的 node_modules
 * 状态上：本仓库这个 worktree 实测出现过「没装依赖 → 失败、装上依赖 → 成功」两种
 * 形态。桩让「拿不到 classic API」这一天确定性复现，跑在谁的机器上都一样。
 */
function stubCheckoutWithoutClassicParser(): { script: string; fixture: string } {
  const dir = makeTmpDir()
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'typescript'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules', 'typescript', 'package.json'),
    JSON.stringify({ name: 'typescript', version: '7.0.2', main: 'index.js' }),
    'utf8',
  )
  writeFileSync(
    join(dir, 'node_modules', 'typescript', 'index.js'),
    "module.exports = { version: '7.0.2', versionMajorMinor: '7.0' }\n",
    'utf8',
  )
  const script = join(dir, 'scripts', 'symbol-index.mjs')
  copyFileSync(CLI, script)
  const fixture = join(dir, 'sample.ts')
  writeFileSync(fixture, 'export const sample = 1\n', 'utf8')
  return { script, fixture }
}

describe('symbol-index: parser availability failure path', () => {
  test('no classic TypeScript: exits non-zero with one actionable line, no internal dump', () => {
    const { script, fixture } = stubCheckoutWithoutClassicParser()

    const result = runNode(script, [fixture])
    // 非 0：失败必须能被调用方看见，不能伪装成「没有符号」的空结果。
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')

    // 一行结论：诊断细节换不来动作，读者要的是「那我现在用什么」。
    const lines = result.stderr.split('\n').filter(line => line.trim() !== '')
    assert.equal(lines.length, 1, `stderr must be exactly one actionable line, got ${lines.length}: ${result.stderr}`)

    assert.match(result.stderr, /无法加载 TypeScript/)
    assert.match(result.stderr, /typescript<7/)
    assert.match(result.stderr, /createSourceFile/)
    assert.match(result.stderr, /grep \+ read/, 'the line must name the fallback that replaces the tool')
    assert.match(result.stderr, /pnpm install/, 'the line must name the fix for a bare checkout')

    // 旧文案的内部记账（版本号、扫过的目录、候选拒绝原因）不许回来。
    for (const internal of ['尝试记录', 'ENOENT', 'node_modules/.pnpm']) {
      assert.ok(!result.stderr.includes(internal), `stderr must not dump loader internals (${internal}): ${result.stderr}`)
    }
  })
})

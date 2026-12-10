#!/usr/bin/env node
/**
 * Read-only symbol index for TypeScript / JavaScript sources.
 *
 *   node scripts/symbol-index.mjs <file> [--json]
 *
 * ===================================================================
 * 1. Why the loader falls back to a "classic" TypeScript
 * ===================================================================
 * The repository root devDependency is `typescript@7.0.2` — the native
 * (Go) rewrite. `import('typescript')` from that package exposes only
 * `{ version, versionMajorMinor }`: there is *no* `createSourceFile`, no
 * `forEachChild`, and `typescript/unstable/*` does not offer single-file
 * AST parsing either. The same repository still installs the classic JS
 * API as `typescript@6.0.3` under `node_modules/.pnpm/`, which does expose
 * `createSourceFile`.
 *
 * Loading order (fixed, and the only accepted order):
 *   1. `import('typescript')` → use it when `createSourceFile` is a
 *      function (keeps working if the root dependency ever goes back to
 *      a classic release);
 *   2. otherwise scan
 *      `<repoRoot>/node_modules/.pnpm/typescript@<semver>/node_modules/typescript/lib/typescript.js`,
 *      sort the candidates by semver and dynamically import the highest
 *      version that really provides `createSourceFile`;
 *   3. otherwise print ONE actionable line in Chinese — "该脚本不可用，改用
 *      grep + read"(plus "装依赖") — and exit 1. A bare checkout (no
 *      `node_modules`) is the ordinary case: the root dependency is TS7,
 *      which has no AST API, and the pnpm store the classic compiler comes
 *      from is not installed yet. The reader needs the conclusion, not the
 *      loader's diary, so no multi-line internal dump is printed — and the
 *      loader keeps no per-candidate rejection reason either: a field whose
 *      only reader would be that diary is dead weight, not diagnostics.
 *
 * There is deliberately **no** regex or string-splitting fallback: parsing
 * always goes through the TypeScript compiler (`ts.createSourceFile` with
 * `ScriptTarget.Latest`, `setParentNodes: true`, and a `ScriptKind` chosen
 * from the file extension — `.tsx` gets `ScriptKind.TSX`, `.js`/`.mjs`
 * get `ScriptKind.JS`).
 *
 * ===================================================================
 * 2. Line-number convention (asserted by tests/channel/symbol-index.spec.ts)
 * ===================================================================
 * Line numbers are **1-based** and intervals are **closed**:
 *   startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
 *   endLine   = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1
 * So a single-line declaration has startLine === endLine, and a block's
 * `endLine` is the line of its last token (the closing `}`, `])`, …).
 *
 * ===================================================================
 * 3. What is indexed
 * ===================================================================
 * Top-level: exported and local functions, consts, lets, classes, interfaces,
 * type aliases, plus re-export statements (`export … from`) and
 * `export default` expressions.
 *
 *   kinds: export-function | export-const | export-interface | export-type |
 *          export-class | export-default | re-export | function | const | let |
 *          class | interface | type | method | nested-function | nested-const
 *
 * Top-level shared state: every top-level `const` / `let` / `var` binding is
 * reported with `sharedState: true`, `declarationKind` (const|let|var) and
 * `initializerKind` (map|set|array|object|class|function|primitive|other,
 * or null when the binding has no initializer). `new Map()` / `new Set()`,
 * including generic forms such as `new Map<string, number>()` and
 * `new Set<string>([...])`, are recognised as `map` / `set`.
 * `Object.freeze([...])` over an array literal is classified as `array`
 * (pinned by the test suite).
 *
 * Class members: methods, constructors and function-valued fields are
 * reported as kind `method` with `container` set to the class name. Getters,
 * setters and non-function fields are not indexed.
 *
 * Nested named handlers/hooks (NESTED_MAX_DEPTH = 2, hard-coded below):
 * scanning only starts when the *outermost* function/method spans
 * NESTED_SPAN_THRESHOLD (= 200) lines or more; depth-2 entries always appear
 * together with their depth-1 parent, even when that parent is short.
 *
 *   depth 1 — named handlers declared in the outer body: named function
 *             declarations, `const x = () => {}`, `const x = function () {}`,
 *             `const x = useCallback(...)`, `const x = useMemo(...)`.
 *             Plain blocks (`if`/`try`/…) are descended into, and anonymous
 *             callbacks (e.g. a `useEffect(() => { … })` arrow) are
 *             transparent because they are not named symbols themselves.
 *   depth 2 — named handlers declared in a depth-1 handler's own function
 *             body: the arrow / function expression it is bound to, the body
 *             of a named function declaration, or the function passed to
 *             `useCallback` / `useMemo`.
 *   depth 3+ — never scanned, so a very large file cannot explode.
 *
 * Every nested entry carries `depth` (1 or 2; top-level symbols are 0),
 * `nested: true` whenever depth >= 1, and `container` = the *direct* enclosing
 * symbol name. The table indents a name by two spaces per depth level.
 *
 * Destructuring bindings (`const { a } = …`) and non-identifier declarations
 * are skipped rather than given a fabricated name.
 *
 * ===================================================================
 * 4. Output and exit codes
 * ===================================================================
 * `--json` prints exactly one JSON document on stdout (no logs mixed in):
 *   { file, absolutePath, lineCount, symbols: [{ kind, name, startLine,
 *     endLine, depth, exported, nested, container, sharedState,
 *     declarationKind, initializerKind }] }
 * Without `--json` a human table is printed with the columns
 *   KIND | NAME | START | END | LINES | CONTAINER
 * where exported names are prefixed with `*`, nested names are indented by
 * two spaces per depth level, and `CONTAINER` is `-` for top-level symbols.
 * No ANSI escapes are emitted.
 *
 * Exit codes: 0 success · 2 argument/usage error · 1 missing/unreadable file,
 * parse diagnostics, or no classic TypeScript AST API. Every non-zero path
 * explains itself on stderr.
 *
 * The tool is strictly read-only: it never writes any file, cache or ledger.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Outer functions/methods narrower than this many lines expose no nested handlers. */
const NESTED_SPAN_THRESHOLD = 200

/** Nested scanning stops here: depth 1 and depth 2 are reported, depth 3+ never is. */
const NESTED_MAX_DEPTH = 2

const SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs']
const USAGE = 'Usage: node scripts/symbol-index.mjs <file> [--json]'
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const SCRIPT_KIND_BY_EXTENSION = {
  '.ts': 'TS',
  '.tsx': 'TSX',
  '.js': 'JS',
  '.mjs': 'JS',
}

const EXIT_OK = 0
const EXIT_FAILURE = 1
const EXIT_USAGE = 2

class CliError extends Error {
  constructor(message, exitCode) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function usageError(reason) {
  return new CliError(
    [
      `symbol-index: ${reason}`,
      '',
      USAGE,
      '',
      `Supported extensions: ${SUPPORTED_EXTENSIONS.join(', ')}`,
    ].join('\n'),
    EXIT_USAGE,
  )
}

/* ------------------------------------------------------------------ *
 * TypeScript loader (see header §1)
 * ------------------------------------------------------------------ */

async function importRootTypeScript() {
  let module
  try {
    module = await import('typescript')
  } catch (error) {
    return { ts: null, version: null }
  }

  const direct = module && typeof module.createSourceFile === 'function' ? module : null
  if (direct !== null) return { ts: direct, version: null }

  const viaDefault = module && module.default && typeof module.default.createSourceFile === 'function'
    ? module.default
    : null
  if (viaDefault !== null) return { ts: viaDefault, version: null }

  const version = module && typeof module.version === 'string' ? module.version : null
  return { ts: null, version }
}

function compareVersionCandidates(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a.version[key] !== b.version[key]) return b.version[key] - a.version[key]
  }
  // A release outranks any pre-release; two pre-releases compare lexically.
  if (a.version.prerelease === b.version.prerelease) return 0
  if (a.version.prerelease === '') return -1
  if (b.version.prerelease === '') return 1
  return a.version.prerelease < b.version.prerelease ? 1 : -1
}

async function importClassicTypeScript() {
  const pnpmDir = join(REPO_ROOT, 'node_modules', '.pnpm')
  let entries
  try {
    entries = await readdir(pnpmDir)
  } catch (error) {
    return null
  }

  const candidates = []
  for (const entry of entries) {
    const match = /^typescript@(\d+)\.(\d+)\.(\d+)(?:[-_]([0-9A-Za-z.-]+))?$/.exec(entry)
    if (match === null) continue
    candidates.push({
      entry,
      path: join(pnpmDir, entry, 'node_modules', 'typescript', 'lib', 'typescript.js'),
      version: {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ?? '',
      },
    })
  }
  candidates.sort(compareVersionCandidates)
  if (candidates.length === 0) {
    return null
  }

  for (const candidate of candidates) {
    try {
      const module = await import(pathToFileURL(candidate.path).href)
      const ts = module && typeof module.createSourceFile === 'function' ? module : module && module.default
      if (ts && typeof ts.createSourceFile === 'function') return ts
    } catch {
      // 这个候选不可用（文件缺失、导入失败、不是 classic 构建）：换下一个。
      // 不再为每个候选记一条拒绝理由——那条理由没有任何读者。
    }
  }
  return null
}

/**
 * 检测不到 classic AST API 时的**唯一一行**结论。
 *
 * 旧文案吐 10 行内部细节（根依赖版本、扫过哪个目录、每个候选为什么被拒），读者
 * 得自己从里面捞出「那我现在用什么」；诊断不是动作。现在只留结论：先装依赖
 * （classic 编译器在 pnpm store 里），还不行就改用 grep + read。
 *
 * 版本号是运行时读到的，不是写死的仓库配置——本轮实测过：同一个 worktree，
 * 没装依赖时失败、装上依赖就成功，所以「永不可用」这句不写进结论。
 */
function classicApiUnavailableLine(version) {
  const known = typeof version === 'string' && version !== ''
  const state = known
    ? (version.startsWith('7.')
        ? `此处解析到的 typescript@${version} 是原生版，没有 createSourceFile`
        : `此处解析到的 typescript@${version} 没有 createSourceFile`)
    : '此处解析不到可用 typescript'
  return `symbol-index: 无法加载 TypeScript 经典 JS 编译器 API（ts.createSourceFile；${state}；需要 classic typescript<7）——先装依赖（pnpm install）再试，仍不可用就改用 grep + read。`
}

async function loadTypeScript() {
  const root = await importRootTypeScript()
  if (root.ts !== null) return root.ts

  const classic = await importClassicTypeScript()
  if (classic !== null) return classic

  // 非 0 退出：调用方（模型、脚本）必须能看见失败，不能把它当成功空结果。
  throw new CliError(classicApiUnavailableLine(root.version), EXIT_FAILURE)
}

/* ------------------------------------------------------------------ *
 * AST helpers
 * ------------------------------------------------------------------ */

function lineOfPosition(sourceFile, position) {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1
}

function lineSpan(sourceFile, node) {
  return {
    startLine: lineOfPosition(sourceFile, node.getStart(sourceFile)),
    endLine: lineOfPosition(sourceFile, node.getEnd()),
  }
}

function countLines(text) {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

function hasModifier(ts, node, modifierName) {
  const modifiers = typeof ts.canHaveModifiers === 'function' && ts.canHaveModifiers(node)
    ? ts.getModifiers(node)
    : node.modifiers
  if (!Array.isArray(modifiers)) return false
  const kind = ts.SyntaxKind[modifierName]
  return modifiers.some(modifier => modifier.kind === kind)
}

function isExported(node, ts) {
  return hasModifier(ts, node, 'ExportKeyword') || hasModifier(ts, node, 'DefaultKeyword')
}

function unwrapExpression(ts, node) {
  let current = node
  while (current !== undefined && current !== null) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression
      continue
    }
    if (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current)) {
      current = current.expression
      continue
    }
    return current
  }
  return null
}

function calleeBaseName(text) {
  const segments = text.split('.')
  return segments[segments.length - 1]
}

function declarationKindOf(ts, declarationList) {
  if ((declarationList.flags & ts.NodeFlags.Const) !== 0) return 'const'
  if ((declarationList.flags & ts.NodeFlags.Let) !== 0) return 'let'
  return 'var'
}

function classifyInitializer(ts, sourceFile, initializer) {
  const node = unwrapExpression(ts, initializer)
  if (node === null) return 'other'

  if (ts.isNewExpression(node)) {
    const callee = node.expression.getText(sourceFile)
    const base = calleeBaseName(callee)
    if (base === 'Map') return 'map'
    if (base === 'Set') return 'set'
    return 'class'
  }
  if (ts.isArrayLiteralExpression(node)) return 'array'
  if (ts.isObjectLiteralExpression(node)) return 'object'
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return 'function'
  if (ts.isClassExpression(node)) return 'class'
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(sourceFile)
    const isFreeze = callee === 'Object.freeze' || callee === 'freeze'
    const argument = node.arguments[0]
    if (isFreeze && argument !== undefined && ts.isArrayLiteralExpression(unwrapExpression(ts, argument))) {
      return 'array'
    }
    return 'other'
  }
  if (
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return 'primitive'
  }
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    const operator = node.operator
    if (operator === ts.SyntaxKind.MinusToken || operator === ts.SyntaxKind.PlusToken) return 'primitive'
  }
  if (ts.isIdentifier(node) && node.text === 'undefined') return 'primitive'
  return 'other'
}

function isHandlerInitializer(ts, sourceFile, initializer) {
  const node = unwrapExpression(ts, initializer)
  if (node === null) return false
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true
  if (ts.isCallExpression(node)) {
    const base = calleeBaseName(node.expression.getText(sourceFile))
    return base === 'useCallback' || base === 'useMemo'
  }
  return false
}

/**
 * The function body a nested handler owns, or null when it has none.
 * Anonymous callbacks are *not* handlers (see header §3): they are transparent
 * during the depth-1 walk, so a named handler declared inside
 * `useEffect(() => { … })` still belongs to the enclosing named scope.
 */
function handlerBodyOf(ts, sourceFile, initializer) {
  const node = unwrapExpression(ts, initializer)
  if (node === null) return null
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node.body ?? null
  if (ts.isCallExpression(node)) {
    const base = calleeBaseName(node.expression.getText(sourceFile))
    if (base !== 'useCallback' && base !== 'useMemo') return null
    for (const argument of node.arguments) {
      const candidate = unwrapExpression(ts, argument)
      if (candidate && (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate))) {
        return candidate.body ?? null
      }
    }
  }
  return null
}

function memberName(ts, node) {
  if (!node.name) return null
  if (
    ts.isIdentifier(node.name) ||
    ts.isPrivateIdentifier(node.name) ||
    ts.isStringLiteral(node.name) ||
    ts.isNumericLiteral(node.name)
  ) {
    return node.name.text
  }
  return null
}

/* ------------------------------------------------------------------ *
 * Extraction
 * ------------------------------------------------------------------ */

/**
 * Named handlers declared directly in `body` (one depth level).
 *
 * The walk descends into plain blocks and into *anonymous* callbacks because
 * neither is a named symbol of its own; it never descends into a named
 * handler's function body — that body belongs to the next depth level and is
 * handled by `scanNamedHandlers` recursion.
 */
function collectDirectNamedHandlers(ts, sourceFile, body) {
  const found = []
  const consumed = new Set()

  const walk = node => {
    if (consumed.has(node)) return

    if (ts.isFunctionDeclaration(node)) {
      if (node.name) {
        found.push({ kind: 'nested-function', name: node.name.text, node, body: node.body ?? null })
        return
      }
      return
    }

    if (ts.isVariableStatement(node)) {
      if (declarationKindOf(ts, node.declarationList) === 'const') {
        for (const declaration of node.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue
          if (!declaration.initializer) continue
          if (!isHandlerInitializer(ts, sourceFile, declaration.initializer)) continue
          found.push({
            kind: 'nested-const',
            name: declaration.name.text,
            node: declaration,
            body: handlerBodyOf(ts, sourceFile, declaration.initializer),
          })
          consumed.add(declaration.initializer)
        }
      }
    }

    // A class body is not a plain block: its methods are not handlers of the
    // enclosing function, so the walk stops at the class boundary.
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return

    for (const child of node.getChildren(sourceFile)) walk(child)
  }

  walk(body)
  return found
}

function scanNamedHandlers(ts, sourceFile, body, containerName, depth, add) {
  for (const handler of collectDirectNamedHandlers(ts, sourceFile, body)) {
    add({
      kind: handler.kind,
      name: handler.name,
      node: handler.node,
      container: containerName,
      depth,
    })
    if (depth >= NESTED_MAX_DEPTH) continue
    if (!handler.body) continue
    scanNamedHandlers(ts, sourceFile, handler.body, handler.name, depth + 1, add)
  }
}

function collectNestedHandlers(ts, sourceFile, outerNode, body, containerName, add) {
  if (!body) return
  const outerSpan = lineSpan(sourceFile, outerNode)
  if (outerSpan.endLine - outerSpan.startLine + 1 < NESTED_SPAN_THRESHOLD) return
  scanNamedHandlers(ts, sourceFile, body, containerName, 1, add)
}

function indexClassMembers(ts, sourceFile, classNode, className, add) {
  for (const member of classNode.members) {
    let name = null
    let body = null
    let isMethod = false

    if (ts.isMethodDeclaration(member)) {
      isMethod = true
      name = memberName(ts, member)
      body = member.body ?? null
    } else if (ts.isConstructorDeclaration(member)) {
      isMethod = true
      name = 'constructor'
      body = member.body ?? null
    } else if (
      ts.isPropertyDeclaration(member) &&
      member.initializer &&
      isHandlerInitializer(ts, sourceFile, member.initializer)
    ) {
      isMethod = true
      name = memberName(ts, member)
      const initializer = unwrapExpression(ts, member.initializer)
      if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
        body = initializer.body ?? null
      }
    }

    if (!isMethod || name === null) continue

    add({ kind: 'method', name, node: member, exported: false, container: className })
    collectNestedHandlers(ts, sourceFile, member, body, name, add)
  }
}

function indexVariableStatement(ts, sourceFile, statement, exported, add) {
  const declarationKind = declarationKindOf(ts, statement.declarationList)

  for (const declaration of statement.declarationList.declarations) {
    // Destructuring binds several names at once; indexing them would need a
    // fabricated name per pattern, so they are skipped (see header §3).
    if (!ts.isIdentifier(declaration.name)) continue

    const initializer = declaration.initializer ?? null
    const initializerKind = initializer === null ? null : classifyInitializer(ts, sourceFile, initializer)
    const kind = declarationKind === 'const'
      ? (exported ? 'export-const' : 'const')
      : 'let'

    add({
      kind,
      name: declaration.name.text,
      node: declaration,
      exported,
      sharedState: true,
      declarationKind,
      initializerKind,
    })

    if (initializer === null) continue
    const unwrapped = unwrapExpression(ts, initializer)
    if (unwrapped === null) continue
    if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) continue
    collectNestedHandlers(ts, sourceFile, declaration, unwrapped.body ?? null, declaration.name.text, add)
  }
}

function indexTopLevelStatement(ts, sourceFile, statement, add) {
  const exported = isExported(statement, ts)

  if (ts.isFunctionDeclaration(statement)) {
    const name = statement.name ? statement.name.text : (exported ? 'default' : null)
    if (name === null) return
    add({ kind: exported ? 'export-function' : 'function', name, node: statement, exported })
    collectNestedHandlers(ts, sourceFile, statement, statement.body ?? null, name, add)
    return
  }

  if (ts.isInterfaceDeclaration(statement)) {
    add({ kind: exported ? 'export-interface' : 'interface', name: statement.name.text, node: statement, exported })
    return
  }

  if (ts.isTypeAliasDeclaration(statement)) {
    add({ kind: exported ? 'export-type' : 'type', name: statement.name.text, node: statement, exported })
    return
  }

  if (ts.isClassDeclaration(statement)) {
    const name = statement.name ? statement.name.text : 'default'
    add({ kind: exported ? 'export-class' : 'class', name, node: statement, exported })
    indexClassMembers(ts, sourceFile, statement, name, add)
    return
  }

  if (ts.isVariableStatement(statement)) {
    indexVariableStatement(ts, sourceFile, statement, exported, add)
    return
  }

  if (ts.isExportDeclaration(statement)) {
    const specifier = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : 'local'
    add({ kind: 're-export', name: specifier, node: statement, exported: true })
    return
  }

  if (ts.isExportAssignment(statement)) {
    add({ kind: 'export-default', name: 'default', node: statement, exported: true })
  }
}

function indexSourceFile(ts, sourceFile) {
  const symbols = []

  const add = entry => {
    const span = lineSpan(sourceFile, entry.node)
    const depth = entry.depth ?? 0
    symbols.push({
      kind: entry.kind,
      name: entry.name,
      startLine: span.startLine,
      endLine: span.endLine,
      depth,
      exported: entry.exported === true,
      nested: depth > 0,
      container: entry.container ?? null,
      sharedState: entry.sharedState === true,
      declarationKind: entry.declarationKind ?? null,
      initializerKind: entry.initializerKind ?? null,
    })
  }

  for (const statement of sourceFile.statements) {
    indexTopLevelStatement(ts, sourceFile, statement, add)
  }

  symbols.sort((a, b) => (
    a.startLine - b.startLine ||
    a.endLine - b.endLine ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
    (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
  ))
  return symbols
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function renderTable(symbols) {
  const header = ['KIND', 'NAME', 'START', 'END', 'LINES', 'CONTAINER']
  const rows = symbols.map(symbol => [
    symbol.kind,
    `${symbol.exported ? '*' : ''}${'  '.repeat(symbol.depth)}${symbol.name}`,
    String(symbol.startLine),
    String(symbol.endLine),
    String(symbol.endLine - symbol.startLine + 1),
    symbol.container ?? '-',
  ])

  const widths = header.map((cell, index) => (
    Math.max(cell.length, ...rows.map(row => row[index].length))
  ))

  const format = cells => cells
    .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index])))
    .join(' | ')
    .trimEnd()

  return [format(header), ...rows.map(format)].join('\n')
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function parseArguments(argv) {
  const positional = []
  let json = false

  for (const argument of argv) {
    if (argument === '--json') {
      if (json) throw usageError('duplicate --json flag')
      json = true
      continue
    }
    if (argument.startsWith('--') || (argument.startsWith('-') && argument !== '-')) {
      throw usageError(`unknown argument "${argument}"`)
    }
    positional.push(argument)
  }

  if (positional.length === 0) throw usageError('missing <file> argument')
  if (positional.length > 1) {
    throw usageError(`expected exactly one <file> argument, got ${positional.length}`)
  }

  return { file: positional[0], json }
}

function parseDiagnosticsOf(sourceFile) {
  const diagnostics = sourceFile.parseDiagnostics
  return Array.isArray(diagnostics) ? diagnostics : []
}

function formatDiagnostic(ts, sourceFile, diagnostic) {
  const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
  const line = position.line + 1
  const column = position.character + 1
  const text = typeof ts.flattenDiagnosticMessageText === 'function'
    ? ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
    : String(diagnostic.messageText)
  return `${sourceFile.fileName}:${line}:${column} ${text}`
}

async function main(argv) {
  const { file, json } = parseArguments(argv)
  const absolutePath = resolve(process.cwd(), file)

  let fileStat
  try {
    fileStat = await stat(absolutePath)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new CliError(`symbol-index: file not found: ${absolutePath}`, EXIT_FAILURE)
    }
    throw new CliError(`symbol-index: cannot stat file: ${absolutePath}: ${messageOf(error)}`, EXIT_FAILURE)
  }
  if (!fileStat.isFile()) {
    throw new CliError(`symbol-index: not a regular file: ${absolutePath}`, EXIT_FAILURE)
  }

  const extension = extname(absolutePath).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.includes(extension)) {
    throw usageError(`unsupported file extension "${extension}"`)
  }

  let text
  try {
    text = await readFile(absolutePath, 'utf8')
  } catch (error) {
    throw new CliError(`symbol-index: cannot read file: ${absolutePath}: ${messageOf(error)}`, EXIT_FAILURE)
  }

  const ts = await loadTypeScript()
  const scriptKindName = SCRIPT_KIND_BY_EXTENSION[extension]
  const scriptKind = ts.ScriptKind[scriptKindName]
  const sourceFile = ts.createSourceFile(absolutePath, text, ts.ScriptTarget.Latest, true, scriptKind)

  const diagnostics = parseDiagnosticsOf(sourceFile)
  if (diagnostics.length > 0) {
    const details = diagnostics
      .slice(0, 10)
      .map(diagnostic => `  ${formatDiagnostic(ts, sourceFile, diagnostic)}`)
    throw new CliError(
      [
        `symbol-index: syntax error in ${absolutePath} (${diagnostics.length} parse diagnostic(s))`,
        ...details,
      ].join('\n'),
      EXIT_FAILURE,
    )
  }

  const symbols = indexSourceFile(ts, sourceFile)
  const report = {
    file,
    absolutePath,
    lineCount: countLines(text),
    symbols,
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`)
  } else {
    process.stdout.write(`${renderTable(symbols)}\n`)
  }
  return EXIT_OK
}

let exitCode = EXIT_OK
try {
  exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (error instanceof CliError) {
    process.stderr.write(`${error.message}\n`)
    exitCode = error.exitCode
  } else {
    process.stderr.write(`symbol-index: unexpected internal error: ${messageOf(error)}\n`)
    exitCode = EXIT_FAILURE
  }
}
process.exitCode = exitCode

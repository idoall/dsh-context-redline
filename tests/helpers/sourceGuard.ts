/**
 * 测试用源码守卫（SSOT）：三个解耦 spec 共用这一份实现。
 *
 * 为什么不自己写 stripSourceComments + 正则：正则字面量里的 //、/*、引号，
 * 模板字符串文本，以及 JSX 文本（URL、撇号、代码字样）都会骗过手写状态机。
 * 这里统一走经典 TypeScript 编译器（`createSourceFile`，含 TSX）的完整
 * 词法/语法树；仓库根依赖 typescript@7 是原生重写，没有 AST API，所以像
 * scripts/symbol-index.mjs 一样按固定顺序回退到 pnpm store 里的 classic
 * typescript<7。找不到解析器时直接抛错（fail-closed），绝不退回正则扫描。
 */
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface AstNode {
  readonly kind: number
  readonly text?: string
  readonly name?: AstNode
  readonly expression?: AstNode
  readonly left?: AstNode
  readonly right?: AstNode
  readonly operatorToken?: AstNode
  readonly moduleSpecifier?: AstNode
  readonly moduleReference?: AstNode
  readonly importClause?: AstNode
  readonly namedBindings?: AstNode
  readonly elements?: readonly AstNode[]
  readonly properties?: readonly AstNode[]
  readonly arguments?: readonly AstNode[]
  readonly initializer?: AstNode
  readonly propertyName?: AstNode
  readonly isTypeOnly?: boolean
  readonly head?: AstNode
  readonly templateSpans?: readonly AstNode[]
  readonly literal?: AstNode
  readonly argumentExpression?: AstNode
}

interface ClassicTypeScript {
  readonly createSourceFile: (
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ) => AstNode
  readonly forEachChild: (node: AstNode, visit: (child: AstNode) => void) => void
  readonly ScriptTarget: Readonly<Record<string, number>>
  readonly ScriptKind: Readonly<Record<string, number>>
  readonly SyntaxKind: Readonly<Record<string, number>>
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isClassicTypeScript(value: unknown): value is ClassicTypeScript {
  if (!isRecord(value)) return false
  return typeof value.createSourceFile === 'function'
    && typeof value.forEachChild === 'function'
    && isRecord(value.ScriptTarget)
    && isRecord(value.ScriptKind)
    && isRecord(value.SyntaxKind)
}

function tryLoad(id: string): unknown {
  const requireFromHere = createRequire(import.meta.url)
  try {
    return requireFromHere(id) as unknown
  } catch {
    return undefined
  }
}

function parseVersion(entry: string): readonly [number, number, number] {
  const match = /^typescript@(\d+)\.(\d+)\.(\d+)/.exec(entry)
  if (!match) return [0, 0, 0]
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const diff = a[i] - b[i]
    if (diff !== 0) return diff
  }
  return 0
}

function classicTypeScriptCandidates(): string[] {
  const store = join(REPO_ROOT, 'node_modules/.pnpm')
  let entries: string[] = []
  try {
    entries = readdirSync(store)
  } catch {
    return []
  }
  return entries
    .filter((entry) => /^typescript@\d+\.\d+\.\d+/.test(entry))
    .map((entry) => ({ entry, version: parseVersion(entry) }))
    .sort((a, b) => compareVersions(b.version, a.version))
    .map(({ entry }) => join(store, entry, 'node_modules/typescript/lib/typescript.js'))
}

function loadClassicTypeScript(): ClassicTypeScript {
  const direct = tryLoad('typescript')
  if (isClassicTypeScript(direct)) return direct
  for (const candidate of classicTypeScriptCandidates()) {
    const loaded = tryLoad(candidate)
    if (isClassicTypeScript(loaded)) return loaded
  }
  throw new Error('sourceGuard: 没有可用的 classic TypeScript AST 解析器（typescript<7 的 createSourceFile 不可用）；请确认依赖已安装，不要退回正则扫描')
}

const TS = loadClassicTypeScript()
const SK = TS.SyntaxKind
const K = {
  Identifier: SK.Identifier,
  StringLiteral: SK.StringLiteral,
  NoSubstitutionTemplateLiteral: SK.NoSubstitutionTemplateLiteral,
  TemplateExpression: SK.TemplateExpression,
  ParenthesizedExpression: SK.ParenthesizedExpression,
  ImportDeclaration: SK.ImportDeclaration,
  ExportDeclaration: SK.ExportDeclaration,
  ImportEqualsDeclaration: SK.ImportEqualsDeclaration,
  ExternalModuleReference: SK.ExternalModuleReference,
  CallExpression: SK.CallExpression,
  ImportKeyword: SK.ImportKeyword,
  VariableDeclaration: SK.VariableDeclaration,
  FunctionDeclaration: SK.FunctionDeclaration,
  ClassDeclaration: SK.ClassDeclaration,
  EnumDeclaration: SK.EnumDeclaration,
  ModuleDeclaration: SK.ModuleDeclaration,
  BinaryExpression: SK.BinaryExpression,
  EqualsToken: SK.EqualsToken,
  ObjectBindingPattern: SK.ObjectBindingPattern,
  ArrayBindingPattern: SK.ArrayBindingPattern,
  BindingElement: SK.BindingElement,
  ObjectLiteralExpression: SK.ObjectLiteralExpression,
  ArrayLiteralExpression: SK.ArrayLiteralExpression,
  ShorthandPropertyAssignment: SK.ShorthandPropertyAssignment,
  PropertyAssignment: SK.PropertyAssignment,
  SpreadAssignment: SK.SpreadAssignment,
  SpreadElement: SK.SpreadElement,
  OmittedExpression: SK.OmittedExpression,
  MethodDeclaration: SK.MethodDeclaration,
  PropertyAccessExpression: SK.PropertyAccessExpression,
  ElementAccessExpression: SK.ElementAccessExpression,
  NamedImports: SK.NamedImports,
  NamespaceImport: SK.NamespaceImport,
  ImportSpecifier: SK.ImportSpecifier,
} as const

function scriptKindOf(fileName: string, kinds: Readonly<Record<string, number>>): number {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.tsx')) return kinds.TSX ?? 4
  if (lower.endsWith('.jsx')) return kinds.JSX ?? 2
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return kinds.JS ?? 1
  if (lower.endsWith('.json')) return kinds.JSON ?? 6
  return kinds.TS ?? 3
}

function parse(source: string, fileName = 'snippet.ts'): AstNode {
  const scriptKind = scriptKindOf(fileName, TS.ScriptKind)
  return TS.createSourceFile(fileName, source, TS.ScriptTarget.Latest, false, scriptKind)
}

function walk(root: AstNode, visit: (node: AstNode) => void): void {
  const stack: AstNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node) continue
    visit(node)
    const children: AstNode[] = []
    TS.forEachChild(node, (child) => { children.push(child) })
    stack.push(...children.reverse())
  }
}

/** 字符串字面量、无插值模板、以及缺口全为字符串字面量的模板表达式。 */
function staticStringOf(node: AstNode | undefined): string | undefined {
  if (!node) return undefined
  if (node.kind === K.StringLiteral || node.kind === K.NoSubstitutionTemplateLiteral) return node.text
  if (node.kind === K.ParenthesizedExpression) return staticStringOf(node.expression)
  if (node.kind === K.TemplateExpression) {
    let out = node.head?.text ?? ''
    for (const span of node.templateSpans ?? []) {
      const value = staticStringOf(span.expression)
      if (value === undefined) return undefined
      out += value + (span.literal?.text ?? '')
    }
    return out
  }
  return undefined
}

/**
 * 静态提取模块说明符：import/export ... from、import = require、动态
 * import()（含第二参数/尾逗号/字符串字面量模板与可静态折叠的模板表达式）、
 * require()。注释、字符串/模板文本、JSX 文本、成员方法调用一律不算。
 */
export function moduleSpecifiers(source: string, fileName = 'snippet.ts'): string[] {
  const specs: string[] = []
  walk(parse(source, fileName), (node) => {
    if (node.kind === K.ImportDeclaration || node.kind === K.ExportDeclaration) {
      const spec = staticStringOf(node.moduleSpecifier)
      if (spec !== undefined) specs.push(spec)
      return
    }
    if (node.kind === K.ImportEqualsDeclaration) {
      const ref = node.moduleReference
      if (ref?.kind === K.ExternalModuleReference) {
        const spec = staticStringOf(ref.expression)
        if (spec !== undefined) specs.push(spec)
      }
      return
    }
    if (node.kind !== K.CallExpression) return
    const callee = node.expression
    if (!callee) return
    const isDynamicImport = callee.kind === K.ImportKeyword
    const isRequire = callee.kind === K.Identifier && callee.text === 'require'
    if (!isDynamicImport && !isRequire) return
    const spec = staticStringOf(node.arguments?.[0])
    if (spec !== undefined) specs.push(spec)
  })
  return specs
}

function normalizeModulePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\.(?:[cm]?[jt]sx?|json)$/i, '').replace(/\/index$/i, '')
}

function specifierMatches(specifier: string, fromFile: string, targetFile: string): boolean {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return false
  const target = normalizeModulePath(resolve(targetFile))
  return normalizeModulePath(resolve(dirname(fromFile), specifier)) === target
}

export function importsModule(source: string, fromFile: string, targetFile: string): boolean {
  return moduleSpecifiers(source, fromFile).some((specifier) => specifierMatches(specifier, fromFile, targetFile))
}

export interface ImportBinding {
  readonly importedName: string
  readonly localName: string
  readonly typeOnly: boolean
}

/** 从目标模块（解析后路径）静态导入的绑定列表；用于断言符号来自共享模块而非本地同名副本。 */
export function importBindingsFrom(source: string, fromFile: string, targetFile: string): ImportBinding[] {
  const bindings: ImportBinding[] = []
  walk(parse(source, fromFile), (node) => {
    if (node.kind !== K.ImportDeclaration) return
    const spec = staticStringOf(node.moduleSpecifier)
    if (spec === undefined || !specifierMatches(spec, fromFile, targetFile)) return
    const clause = node.importClause
    if (!clause) return
    const clauseTypeOnly = clause.isTypeOnly === true
    if (clause.name) {
      const localName = clause.name.text ?? ''
      if (localName) bindings.push({ importedName: 'default', localName, typeOnly: clauseTypeOnly })
    }
    const named = clause.namedBindings
    if (!named) return
    if (named.kind === K.NamespaceImport) {
      const localName = named.name?.text ?? ''
      if (localName) bindings.push({ importedName: '*', localName, typeOnly: clauseTypeOnly })
      return
    }
    if (named.kind !== K.NamedImports) return
    for (const element of named.elements ?? []) {
      if (element.kind !== K.ImportSpecifier) continue
      const importedName = (element.propertyName ?? element.name)?.text ?? ''
      const localName = element.name?.text ?? ''
      if (!importedName || !localName) continue
      bindings.push({ importedName, localName, typeOnly: clauseTypeOnly || element.isTypeOnly === true })
    }
  })
  return bindings
}

function collectBindingNames(name: AstNode | undefined, out: Set<string>): void {
  if (!name) return
  if (name.kind === K.Identifier) {
    if (name.text !== undefined) out.add(name.text)
    return
  }
  if (name.kind === K.ObjectBindingPattern || name.kind === K.ArrayBindingPattern) {
    for (const element of name.elements ?? []) {
      if (element.kind === K.BindingElement) collectBindingNames(element.name, out)
    }
  }
}

function isExportsRoot(node: AstNode): boolean {
  if (node.kind === K.Identifier) return node.text === 'exports'
  if (node.kind === K.PropertyAccessExpression) {
    return node.expression?.kind === K.Identifier
      && node.expression.text === 'module'
      && node.name?.kind === K.Identifier
      && node.name.text === 'exports'
  }
  return false
}

function isModuleExportsAccess(node: AstNode): boolean {
  return node.kind === K.PropertyAccessExpression
    && isExportsRoot(node)
    && node.name?.kind === K.Identifier
    && node.name.text === 'exports'
}

function exportsPropertyNameOf(target: AstNode): string | undefined {
  if (target.kind === K.PropertyAccessExpression) {
    const object = target.expression
    if (!object || !isExportsRoot(object)) return undefined
    const name = target.name
    return name?.kind === K.Identifier ? name.text : undefined
  }
  if (target.kind === K.ElementAccessExpression) {
    const object = target.expression
    if (!object || !isExportsRoot(object)) return undefined
    return staticStringOf(target.argumentExpression)
  }
  return undefined
}

function collectObjectLiteralExportNames(literal: AstNode, out: Set<string>): void {
  for (const prop of literal.properties ?? []) {
    if (prop.kind !== K.ShorthandPropertyAssignment && prop.kind !== K.PropertyAssignment && prop.kind !== K.MethodDeclaration) continue
    const name = prop.name
    if (name?.kind === K.Identifier || name?.kind === K.StringLiteral) {
      if (name.text !== undefined) out.add(name.text)
    }
  }
}

function collectAssignmentTargetNames(target: AstNode | undefined, out: Set<string>): void {
  if (!target) return
  if (target.kind === K.ParenthesizedExpression) {
    collectAssignmentTargetNames(target.expression, out)
    return
  }
  if (target.kind === K.Identifier) {
    if (target.text !== undefined) out.add(target.text)
    return
  }
  const exportedName = exportsPropertyNameOf(target)
  if (exportedName !== undefined) {
    out.add(exportedName)
    return
  }
  if (target.kind === K.ObjectLiteralExpression) {
    for (const prop of target.properties ?? []) {
      if (prop.kind === K.ShorthandPropertyAssignment) {
        if (prop.name?.kind === K.Identifier && prop.name.text !== undefined) out.add(prop.name.text)
      } else if (prop.kind === K.PropertyAssignment) {
        collectAssignmentTargetNames(prop.initializer, out)
      } else if (prop.kind === K.SpreadAssignment) {
        collectAssignmentTargetNames(prop.expression, out)
      }
    }
    return
  }
  if (target.kind === K.ArrayLiteralExpression) {
    for (const element of target.elements ?? []) {
      if (!element || element.kind === K.OmittedExpression) continue
      if (element.kind === K.SpreadElement) collectAssignmentTargetNames(element.expression, out)
      else collectAssignmentTargetNames(element, out)
    }
  }
}

/**
 * 判断源码是否在本地定义/赋值了给定名字：function/class（含 abstract）/
 * enum/namespace、const/let/var（含对象/数组解构）、裸赋值、exports.X /
 * module.exports.X / module.exports = { X }。纯 import、re-export、注释、
 * 字符串/模板文本、JSX 文本、对象属性键都不算。
 */
export function definesLocal(source: string, names: readonly string[], fileName = 'snippet.ts'): boolean {
  const wanted = new Set(names)
  if (wanted.size === 0) return false
  const found = new Set<string>()
  walk(parse(source, fileName), (node) => {
    if (node.kind === K.VariableDeclaration) {
      collectBindingNames(node.name, found)
      return
    }
    if (node.kind === K.FunctionDeclaration || node.kind === K.ClassDeclaration || node.kind === K.EnumDeclaration || node.kind === K.ModuleDeclaration) {
      if (node.name?.kind === K.Identifier && node.name.text !== undefined) found.add(node.name.text)
      return
    }
    if (node.kind === K.BinaryExpression) {
      if (node.operatorToken?.kind !== K.EqualsToken || !node.left || !node.right) return
      if (isModuleExportsAccess(node.left) && node.right.kind === K.ObjectLiteralExpression) {
        collectObjectLiteralExportNames(node.right, found)
      } else {
        collectAssignmentTargetNames(node.left, found)
      }
    }
  })
  for (const name of wanted) {
    if (found.has(name)) return true
  }
  return false
}

/** 统计对给定标识符的直接调用次数（忽略注释、字符串/模板文本、JSX 文本、属性方法调用）。 */
export function countCalls(source: string, calleeName: string, fileName = 'snippet.ts'): number {
  let count = 0
  walk(parse(source, fileName), (node) => {
    if (node.kind !== K.CallExpression) return
    let callee = node.expression
    while (callee?.kind === K.ParenthesizedExpression) callee = callee.expression
    if (callee?.kind === K.Identifier && callee.text === calleeName) count++
  })
  return count
}

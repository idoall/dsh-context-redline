#!/usr/bin/env node
/**
 * CSS「闭包」门禁（用户 2026-10-05 的要求）：
 *
 *   「所有我们自己的 CSS 和样式可以做成闭包 …… 就是我们自己的样式自己用，
 *     改了不会影响别人；别人的删了，也不会影响到我们。」
 *
 * 这三句话落成三条**可机械检验**的性质：
 *
 *   ① **出不去**：`src/client/styles/*.css` 里每条规则的选择器都只命中我们自己的类
 *      （`redline-` 前缀）。不许裸元素选择器（`button{}`）、不许 `.dsh-*`、不许上游的 `.lc-*`、
 *      不许通用类名 —— 否则我们的样式会漏到别人的 DOM 上。
 *   ② **进不来**：`redline-` 前缀只在我们自己的样式文件里**定义**（规则体里出现 `{`）。
 *      别处（TSX 的内联 `<style>`、别的目录）不许定义 —— 样式只有一个来源，别人删自己的不会牵连我们。
 *   ③ **自足**：组件里用到的 `redline-` 类**必须**在某份样式里有定义（否则那一块是裸样式）。
 *      （反向的"定义了没人用"只报告、不判失败：允许动态拼类名。）
 *
 * 只读、退出码 0/1。用法：node scripts/css-closure.mjs [--verbose]
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const STYLES = join(ROOT, 'src/client/styles')
const VERBOSE = process.argv.includes('--verbose')

const problems = []
const notes = []

/**
 * **标记类**（有意不写样式）白名单 —— 只有写明理由才准进这里。
 * 布局/外观由 Tailwind 工具类或宿主令牌承担，类名本身只作语义标记（测试/调试也会选它）。
 */
const MARKER_CLASSES = new Map([
  // 旧面板已下线：原白名单 redline-col-stats / redline-cols-main / redline-down 已无使用方，
  // 不再为它们保留豁免。新增标记类必须写明理由。
])

/** 去掉注释与字符串，避免把注释里的选择器当规则。 */
function stripCss(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * 收集一份 CSS 里的**规则选择器**。要处理三件事（第一版没做，结果全是假报）：
 *   · `@media` / `@container` / `@supports` 里的**嵌套**规则要照收；
 *   · `@keyframes` 里的 `0%` / `from` **不是**选择器，跳过；
 *   · `:is(a, b)` / `:where(a, b)` 里的逗号**不能**当选择器分隔符（只按括号深度 0 的逗号拆）。
 */
function selectorsOf(css) {
  const body = stripCss(css)
  const out = []
  let i = 0
  let depth = 0
  const atStack = []
  let prelude = ''
  while (i < body.length) {
    const ch = body[i]
    if (ch === '{') {
      const head = prelude.trim()
      const inKeyframes = atStack[atStack.length - 1] === '@keyframes'
      if (head.startsWith('@')) {
        const name = head.split(/[\s(]/, 1)[0]
        atStack.push(name === '@keyframes' ? '@keyframes' : name)
      } else if (!inKeyframes && !head.startsWith('@')) {
        for (const sel of splitTopLevel(head)) out.push(sel.trim())
      }
      depth += 1
      prelude = ''
    } else if (ch === '}') {
      depth -= 1
      if (atStack.length > depth) atStack.length = depth
      prelude = ''
    } else if (ch === ';') {
      prelude = ''                       // 声明（含 `@theme` 里的令牌与 `@import`）不是选择器
    } else {
      prelude += ch
    }
    i += 1
  }
  return out
}

/** 按**括号深度 0** 的逗号拆（`:is(a, b)` 保持完整）。 */
function splitTopLevel(text) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur.trim() !== '') out.push(cur)
  return out
}

/** 选择器里出现的类名。 */
const classesIn = (sel) => [...sel.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1])

const cssFiles = readdirSync(STYLES).filter((f) => f.endsWith('.css')).sort()
const definedClasses = new Map() // class -> file
// ── ① 出不去 + 收集我们定义的类 ────────────────────────────────────────────────
for (const file of cssFiles) {
  const path = join(STYLES, file)
  const css = readFileSync(path, 'utf8')
  for (const sel of selectorsOf(css)) {
    const classes = classesIn(sel)
    if (classes.length === 0) {
      // 没有类名的选择器：只允许 `:root`（宿主令牌）与纯伪类/属性选择器？
      if (sel === ':root' || sel.startsWith(':root ') || sel.startsWith('@')) continue
      problems.push(`[①出不去] ${file}: 选择器没有我们自己的类名 → \`${sel}\``)
      continue
    }
    for (const c of classes) {
      if (!c.startsWith('redline-')) {
        problems.push(`[①出不去] ${file}: 命中别人的类/通用类 \`.${c}\` → \`${sel}\``)
      } else if (!definedClasses.has(c)) {
        definedClasses.set(c, file)
      }
    }
  }
}
notes.push(`我们定义的样式类：${definedClasses.size} 个（分布在 ${cssFiles.length} 份样式里）`)

// ── ② 进不来：别处不许定义 redline- 规则 ──────────────────────────────────────
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'lib' || name === 'demo') continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(tsx?|jsx?|css)$/.test(name)) out.push(p)
  }
  return out
}
for (const path of walk(join(ROOT, 'src'))) {
  if (path.startsWith(STYLES)) continue
  const text = stripCss(readFileSync(path, 'utf8'))
  const hit = /\.redline-[a-z0-9-]+\s*(?:,|\{)/i.exec(text)
  if (hit !== null) problems.push(`[②进不来] ${relative(ROOT, path)}: 在样式目录之外定义了规则 \`${hit[0].slice(0, 40)}\``)
}

// ── ②′ 与参考插件的**共享可变状态**必须清零（Code Review P1-1）────────────────────
// 背景：两个插件把样式注入**同一个 document**。历史上双方都声明 `--spacing` 与一组
// `--color-*`（逐字同值），还有几十个同名通用工具类（也逐字同款）。同值所以看不出问题，
// 但任一侧改值/改声明，**后注入的那份会改掉对方**，而且没有任何报错。
//
// 我们的闭包（只动我们自己的包）：
//   · 色板：普通 CSS 变量 `--redline-color-*`（`base.css` 的 `:root`），不再声明 `--color-*`；
//   · 间距：`@theme inline` ⟹ 工具类直接写出 px，**我们不再发射 `--spacing`**；
//   · 通用工具类：编译后用 `:where(.redline-handoff, .redline-supervisor-dock, .redline-merge-section, .redline-modal-backdrop, .redline-diag)`
//     （**零特异性**，与 `tsdown.config.ts` 的 `REDLINE_UTILITY_ROOTS` 五个根一致）收缩进我们自己的根，
//     规则再也匹配不到别人的 DOM。
// 下面把它变成可机械检验的性质 —— 其中 (a2)/(a3) 正是"自己把色板改坏"能立刻发现的那条。
const OUR_BUNDLE = join(ROOT, 'lib/client.js')
const UPSTREAM_BUNDLE = join(process.env.HOME ?? '', '.dsh/profiles/web/node_modules/dsh-context/lib/client.js')

// (a) 源码级：不许再读别人的色板 / 共享间距变量。
for (const path of walk(join(ROOT, 'src'))) {
  const text = stripCss(readFileSync(path, 'utf8'))
  const rel = relative(ROOT, path)
  for (const m of text.matchAll(/var\(--color-[a-z0-9-]+\)/g)) {
    problems.push(`[②′闭包] ${rel}: 仍在读别人的色板变量 \`${m[0]}\` —— 必须用我们的 \`--redline-color-*\``)
  }
  for (const m of text.matchAll(/var\(--spacing\)/g)) {
    problems.push(`[②′闭包] ${rel}: 仍在读 \`var(--spacing)\` —— 工具类已内联成 px，我们的样式不该再依赖它`)
  }
}

if (!existsSync(OUR_BUNDLE)) {
  notes.push('跨插件/自足检查：还没有 `lib/client.js`（先 `pnpm run build`）⟹ 本轮跳过产物级检查')
} else {
  const ours = readFileSync(OUR_BUNDLE, 'utf8')
  // (a2) **我们自己的变量必须自足**：每个 `var(--redline-color-*)` 读取点都要有同名声明。
  const declared = new Set([...ours.matchAll(/--redline-color-[a-z0-9-]+(?=:)/g)].map((m) => m[0]))
  const readVars = new Set([...ours.matchAll(/var\((--redline-color-[a-z0-9-]+)\)/g)].map((m) => m[1]))
  const undeclared = [...readVars].filter((v) => !declared.has(v))
  if (undeclared.length > 0) {
    problems.push(`[②′自足] 我们读了但没有声明的色板变量：${undeclared.join(', ')} —— `
      + '色板必须写在我们自己的样式里（曾经把 `@theme` 的键改名导致整块不发射 ⟹ 颜色全失效）')
  }
  notes.push(`色板自足：声明 ${declared.size} 个 / 读取 ${readVars.size} 个${undeclared.length === 0 ? '，全部有声明' : ''}`)
  // (a3) 我们**不许**声明与别人同名的变量（`--color-*` / `--spacing`）。
  const sharedDecls = [...new Set([...ours.matchAll(/--color-[a-z0-9-]+(?=:)/g)].map((m) => m[0]))]
  if (sharedDecls.length > 0) {
    problems.push(`[②′跨插件] 我们仍在声明与别人同名的变量：${sharedDecls.join(', ')} —— 后注入者会覆盖对方（也可能被对方覆盖）`)
  }
  if (/--spacing\s*:/.test(ours)) {
    problems.push('[②′跨插件] 我们仍在发射 `--spacing` —— `@theme inline` 后它不该出现（对方正在用 calc(var(--spacing)*N) 算间距，我们不该参与）')
  }

  // (b) 工具类必须收缩进我们自己的根：只对**抽出来的 CSS 文本**逐条规则扫（不能扫 JS，对象字面量会被误判）。
  const sheets = []
  for (const hit of ours.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    try {
      const parsed = JSON.parse(`"${hit[1]}"`)
      if (typeof parsed === 'string' && parsed.includes('{') && parsed.length > 200) sheets.push(parsed)
    } catch { /* 非字符串字面量 */ }
  }
  let checked = 0
  let unscoped = 0
  for (const sheet of sheets) {
    let depth = 0
    let prelude = ''
    for (const ch of sheet) {
      if (ch === '{') {
        const head = prelude.trim()
        if (depth === 0 && !head.startsWith('@')) {
          for (const one of splitTopLevel(head)) {
            const classes = [...one.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1])
            const foreign = classes.filter((c) => !c.startsWith('redline-') && !c.startsWith('lc-'))
            if (foreign.length === 0) continue
            checked += 1
            if (!/:where\(\.redline-/.test(one)) {
              unscoped += 1
              if (unscoped <= 3) problems.push(`[②′闭包] 通用工具类规则没有收缩进我们的根：\`${one.trim().slice(0, 80)}\``)
            }
          }
        }
        depth += 1
        prelude = ''
      } else if (ch === '}') {
        depth -= 1
        prelude = ''
      } else if (ch === ';' && depth === 0) {
        prelude = ''
      } else prelude += ch
    }
  }
  notes.push(`工具类作用域化：${sheets.length} 张样式表里检查了 ${checked} 条含"别人的类名"的规则，未收缩 ${unscoped} 条`)

  // (c) 拿得到对方包时：只核对"我们是否还共享变量名"，工具类声明差异只作提示（有意解耦）。
  if (existsSync(UPSTREAM_BUNDLE)) {
    const theirs = readFileSync(UPSTREAM_BUNDLE, 'utf8')
    const rootVars = (text) => new Set([...text.matchAll(/:root[^{]*\{([^}]*)\}/g)].flatMap((m) => [...m[1].matchAll(/(--[a-z0-9-]+)\s*:/g)].map((x) => x[1])))
    const shared = [...rootVars(ours)].filter((v) => rootVars(theirs).has(v))
    if (shared.length > 0) problems.push(`[②′跨插件] 我们与对方仍共享变量名：${shared.join(', ')}`)
    notes.push(`跨插件：与对方共享的变量名 ${shared.length} 个（应为 0）`)
  } else {
    notes.push('跨插件对照：拿不到对方的包 ⟹ 跳过（源码 + 产物级的自足检查仍已执行）')
  }
}

// ── ②″ 改宿主的规则必须挂"我们的面板可见"标记（Code Review P1-2）──────────────────
// 我们有两条规则会去改宿主元素（输入区 / 宽度拖柄）。它们必须同时具备：
//   ① 我们自己的类（`.redline-*`）；② `data-redline-active`（真的可见）。
// 只有类而没有标记时，宿主一旦"常驻只隐藏"，就会在别的 tab 上藏掉宿主输入框。
const HOST_ATTRS = ['data-composer-seat', 'data-width-handle', 'data-conversation-scroll']
for (const file of cssFiles) {
  const css = stripCss(readFileSync(join(STYLES, file), 'utf8'))
  for (const sel of selectorsOf(css)) {
    if (!HOST_ATTRS.some((a) => sel.includes(a))) continue
    if (!/\.redline-/.test(sel)) {
      problems.push(`[②″宿主] ${file}: 改宿主元素的规则没有我们的类限定 → \`${sel.slice(0, 70)}\``)
    }
    if (!/data-redline-active/.test(sel)) {
      problems.push(`[②″宿主] ${file}: 改宿主元素的规则没有 \`data-redline-active\` 标记（宿主"常驻只隐藏"时会误伤别的 tab）→ \`${sel.slice(0, 70)}\``)
    }
  }
}

// ── ②‴ 「?」光标（`cursor: help`）一律不许用（用户 2026-10-06）────────────────────
// 用户原话：「**高级编辑处也有问号，鼠标移上去有问号，但点不了**，在工具结果那里。」
// 他说的「问号」不是某个字符，而是 `cursor: help` 画出来的**问号箭头光标** ——
// 那个光标读起来像"这里能点/有说明"，可我们所有挂它的元素**都不可点**（只有 `title`）。
// 准绳在 demo 与上游：demo 只在**可点**的 `.qfloat` / `.exnum` 上用 help，
// 上游参考插件的样式里**一处都没有**。⟹ 口径：**我们客户端样式里 0 个 `cursor: help`**。
// 真做了"可点的帮助角标"就往白名单里加一个，别默默放开。
const HELP_CURSOR_ALLOW = new Set()   // 空 = 一处都不许
let helpCursorSeen = 0
for (const file of cssFiles) {
  const css = stripCss(readFileSync(join(STYLES, file), 'utf8'))
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const head = m[1].trim()
    if (head.startsWith('@') || !/cursor:\s*help/.test(m[2])) continue
    for (const sel of splitTopLevel(head)) {
      const s = sel.trim()
      if (s === '') continue
      helpCursorSeen += 1
      const allowed = classesIn(s).some((c) => HELP_CURSOR_ALLOW.has(c))
      if (allowed) continue
      problems.push(`[②‴问号光标] ${file}: \`${s.slice(0, 60)}\` 用了 \`cursor: help\` —— 问号光标会被读成"这里能点"，而这个元素点不了`)
    }
  }
}
notes.push(`「?」光标（cursor: help）：${helpCursorSeen} 处（应为 0）`)

// ── ③ 自足：组件 `className` 里用到的 redline- 类必须在样式里有定义 ─────────────
// ⚠️ 第一版直接 grep 整个 TSX，把**模块路径**（`redline-channel`）、**动画名**
// （`animate-redline-bar-in`）都当成了类名 → 34 条误报。所以这里只从 className 上下文取：
// 字符串里按空白拆 token，接受 `redline-*` 与 `animate-redline-*`（后者是 Tailwind 由
// `--animate-redline-*` 令牌生成的工具类，改为核对令牌是否存在）。
const animateTokens = new Set()
for (const file of cssFiles) {
  for (const m of readFileSync(join(STYLES, file), 'utf8').matchAll(/--animate-(redline-[\w-]+)\s*:/g)) animateTokens.add(m[1])
}
const usedClasses = new Set()
const dynamicOk = new Set()
for (const path of walk(join(ROOT, 'src'))) {
  if (path.startsWith(STYLES) || !/\.tsx$/.test(path)) continue
  const text = readFileSync(path, 'utf8')
  // 两种写法都要抓：JSX 的 `className="..."` 与 `h()` 的 `{ className: '...' }`。
  // 只抓 JSX 会漏掉全部 createElement 组件（0.9.0 的督导卡就是这么漏出裸样式的）。
  const rawClasses = []
  for (const m of text.matchAll(/className=(?:"([^"]*)"|\{([^}]*)\})/g)) rawClasses.push(m[1] ?? m[2] ?? '')
  for (const m of text.matchAll(/className:\s*(?:'([^']*)'|"([^"]*)"|\{([^}]*)\}|`([^`]*)`)/g)) {
    rawClasses.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '')
  }
  for (const raw of rawClasses) {
    for (const tok of raw.split(/[\s'"`+]+/)) {
      if (!/^[a-z]/.test(tok)) continue
      if (tok.startsWith('animate-redline-')) {
        const name = tok.slice('animate-'.length)
        if (!animateTokens.has(name)) problems.push(`[③自足] 组件用了 Tailwind 动画工具类 \`.${tok}\`，但样式里没有 \`--animate-${name}\` 令牌`)
        continue
      }
      if (!tok.startsWith('redline-')) continue
      if (tok.includes('${')) { dynamicOk.add(tok.slice(0, tok.indexOf('${'))); continue }   // 动态拼：`redline-guard-${status}`
      if (tok.endsWith('-')) { dynamicOk.add(tok); continue }   // 动态拼：`redline-br-delta-${...}`
      usedClasses.add(tok)
    }
  }
}
for (const c of [...usedClasses].sort()) {
  if (definedClasses.has(c)) continue
  if (MARKER_CLASSES.has(c)) continue
  // 模板字符串会拼类名（`` `redline-agents-link-${live}` ``），拆出来是一段**定义过的类的前缀**：
  // 认成"动态构造"而不是"裸样式"（否则全是误报）；只有前缀也对不上才是真裸样式。
  const dynamic = [...definedClasses.keys()].some((d) => d.startsWith(c + '-') || d.startsWith(c))
  if (dynamic) { dynamicOk.add(c); continue }
  problems.push(`[③自足] 组件 className 用了 \`.${c}\`，但没有任何样式定义它（裸样式）`)
}
if (VERBOSE) {
  const unused = [...definedClasses.keys()].filter((c) => !usedClasses.has(c)).sort()
  notes.push(`动态拼出来的前缀（只报告）：${[...dynamicOk].join(', ') || '无'}`)
  notes.push(`定义了但组件里没直接出现的类（动态拼类名常见，仅报告）：${unused.length} 个${unused.length > 0 ? ' → ' + unused.slice(0, 8).join(', ') : ''}`)
}

console.log('CSS 闭包检查（出不去 / 进不来 / 自足）')
for (const n of notes) console.log('  · ' + n)
console.log(`  · 标记类白名单（有意不写样式）：${MARKER_CLASSES.size} 个 —— ${[...MARKER_CLASSES.keys()].join(', ')}`)
if (problems.length === 0) {
  console.log(`✅ 通过：${cssFiles.length} 份样式、${definedClasses.size} 个类、组件用到 ${usedClasses.size} 个 redline- 类，全部自足且不外泄`)
  process.exit(0)
}
for (const p of problems.slice(0, 40)) console.log('  ❌ ' + p)
if (problems.length > 40) console.log(`  … 还有 ${problems.length - 40} 条`)
console.log(`❌ 失败：${problems.length} 条`)
process.exit(1)

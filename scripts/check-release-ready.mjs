#!/usr/bin/env node
/**
 * 发布就绪检查（**临时探针必须先删掉**）—— `docs/10` M6 的门禁半边。
 *
 * 存在理由（Code Review P1-5）：M4.5 期间加过两个**临时只读探针**，两条独立审阅线都
 * 指出"发布前必须删"却**没有任何机械门禁**：
 *   ① 宿主侧只读 op `probe.services`（`src/host/redline-channel.ts` 的 op 表）；
 *   ② 客户端 `?redline-probe=1`（旧面板里写 DOM 的那段；旧面板已下线，探针仍按
 *      `src/client` 目录下全部 .ts/.tsx 递归扫描，改名/搬家也漏不掉）。
 * 它们不是未授权面（在认证边界之后），但它们是**临时诊断能力**：带进发布包就等于把
 * "内部服务面 + 诊断输出"当成产品能力长期保留。
 *
 * 语义很重要：**本脚本在探针还在时就是红的 —— 这是对的**，它在说"现在还不能发布"。
 * 删掉两个探针后它自动转绿，不需要改这个文件。
 *
 * 只读；退出码 0/1。用法：node scripts/check-release-ready.mjs
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkVersionSsot } from './version-ssot.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => (existsSync(join(ROOT, p)) ? readFileSync(join(ROOT, p), 'utf8') : '')
const problems = []

/** ① 宿主侧临时 op */
const channel = read('src/host/redline-channel.ts')
const opDef = /\[\s*'probe\.services'\s*,/.test(channel)
const opImpl = /const probeServices\b/.test(channel)
if (opDef || opImpl) {
  problems.push('src/host/redline-channel.ts 仍注册着临时只读探针 op `probe.services`'
    + `（op 表命中=${String(opDef)} · 实现命中=${String(opImpl)}）—— 发布前必须整段删除`)
}

/** ② 客户端一次性探针：递归遍历 src/client 全部 .ts/.tsx，不写死旧文件名 */
function walkClientTs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) walkClientTs(abs, out)
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(abs)
  }
  return out
}
const clientRoot = join(ROOT, 'src/client')
const clientSources = existsSync(clientRoot) ? walkClientTs(clientRoot).sort() : []
if (clientSources.length === 0) {
  problems.push('src/client 下没有找到任何 .ts/.tsx 源码：客户端探针扫描没有覆盖面（遍历逻辑可能失效）')
} else {
  const probeFiles = []
  for (const file of clientSources) {
    const text = readFileSync(file, 'utf8')
    if (/redline-probe=1/.test(text) || /redline-probe-out/.test(text)) probeFiles.push(relative(ROOT, file))
  }
  if (probeFiles.length > 0) {
    problems.push(`src/client 仍有临时探针（?redline-probe=1 / redline-probe-out），命中文件：${probeFiles.join(', ')} —— 发布前必须删除`)
  }
}

/** ③ 发布包的最小前提（顺手把 Code Review P2 的几条一起机械检查） */
const pkgText = read('package.json')
let pkg = null
try { pkg = JSON.parse(pkgText) } catch { problems.push('package.json 不是合法 JSON') }
if (pkg !== null) {
  if (typeof pkg.repository !== 'object' || pkg.repository === null || typeof pkg.repository.url !== 'string' || pkg.repository.url === '') {
    problems.push('package.json 缺 `repository.url`：客户端 meta 会编出空仓库链接，插件信息卡显示空白')
  }
  if (pkg.scripts?.prepack === undefined && pkg.scripts?.prepare === undefined && pkg.scripts?.prepublishOnly === undefined) {
    problems.push('package.json 没有 prepack/prepare/prepublishOnly：lib/ 被 gitignore，干净 clone 直接发布＝空壳')
  }
  for (const f of ['README.zh.md', 'CHANGELOG.md', 'NOTICE', 'UPSTREAM.md']) {
    if (!Array.isArray(pkg.files) || !pkg.files.includes(f)) problems.push(`npm 包缺 ${f}（README 里有指向它的链接/说明）`)
  }
}

/** ④ README 链接：`files` 不发 docs/demo ⟹ 相对链接在 npm 页面上会死（Code Review P2 / M6-14）。 */
for (const doc of ['README.md', 'README.zh.md']) {
  const text = read(doc)
  const relative = []
  for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const url = m[1].trim()
    if (url.startsWith('http') || url.startsWith('#') || url.startsWith('mailto:')) continue
    relative.push(url)
  }
  if (relative.length > 0) {
    problems.push(`${doc} 里有 ${relative.length} 个相对链接（npm 页面上会 404/裂图）：`
      + `${[...new Set(relative)].slice(0, 3).join(', ')} … —— 改成绝对仓库 URL`
      + `（图片用 raw.githubusercontent.com，其余用 github.com/.../blob/main/...）`)
  }
}

/** ⑤ 支持区间只有一个真相源；package.json / README / PRODUCT 的派生副本必须一致。 */
for (const problem of await checkVersionSsot(ROOT)) {
  problems.push(`${problem.file}:${problem.line} — ${problem.message}`)
}

if (problems.length === 0) {
  console.log('✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）')
  process.exit(0)
}
console.log(`❌ 发布就绪检查发现 ${problems.length} 个问题（**现在还不能发布**）：\n`)
for (const p of problems) console.log('  · ' + p)
console.log('\n（本脚本只读；删掉探针/补齐前提后自动转绿）')
process.exit(1)

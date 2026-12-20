#!/usr/bin/env node
/**
 * 构建新鲜度：`lib/` 是否落后于**构建输入**，以及构建产物是否完整。
 *
 * 存在理由：「改完代码重启没生效」最常见的原因不是代码错了，而是**没重建就重启** ——
 * 插件加载的是 `lib/` 里的产物（`lib/` 被 gitignore，`prepare`/`prepack` 才生成）。所以重启前
 * 先看这一行：落后或半包就 `pnpm run build`，不要把「构建没跑」当成产品 bug 去排查。
 *
 * 比对集合是**构建输入**：源码、内联资源，外加 tsdown.config.ts 自身（改构建配置同样要求重建）。
 * package.json 不计入：版本号等字段不进入产物字节，计入只会制造常态误报。
 *
 *
 *   1. `src/**` 下编译期读入的文件（.ts / .tsx / .css）。CSS 必须在内：16 张样式表由
 *      src/client/index.ts:49-67 逐个 import，经 tsdown.config.ts:212-235 的 CSS 通道
 *      （:226 的 Tailwind 分支）编译进 lib/client.js —— 只改一张主题表也必须重建。
 *      `src/**` 是 tsdown 三条 entry（tsdown.config.ts:241 host、:258 client、:328 cli）的
 *      超集，以后新增 entry 不必回改本脚本。
 *   2. `src/**` 之外、被 `?raw` / `?url` 在构建期内联进 bundle 的资源。根 icon.svg 是
 *      src/client/icon.tsx:13 的 `import sheetMarkup from '../../icon.svg?raw'`，由
 *      tsdown.config.ts:287-299 的 `dsh-svg-raw` 插件读成字符串。资源名不写死：从 import
 *      说明符推导，新增 `?raw` / `?url` 资源自动纳入。
 *
 * 产物完整性：host 与 client 是先后两次独立构建，host 配置 `clean: true`（:250）会先清空
 * `lib/`；client 构建（:257-266，`clean: false`）中途失败就只剩 lib/index.js。缺任一条入口即
 * 「构建不完整」，不是「可以重启」—— 缺 client.js 时 package.json 的 ./client 解析不到，
 * 客户端半边直接消失。
 *
 * 只比 mtime，不写任何文件、不启动任何进程（唯一读取的内容是 .ts/.tsx 里的 import 说明符）。
 * 默认只提示（exit 0）；`--strict` 时落后、未构建或构建不完整 exit 1（预发流水线可用）。
 *
 * 用法：
 *   node scripts/check-lib-stale.mjs
 *   node scripts/check-lib-stale.mjs --strict
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STRICT = process.argv.includes('--strict')

/**
 * 产物入口，逐条对应 tsdown 的构建配置（host: tsdown.config.ts:241 -> lib/index.js，
 * client: :258 -> lib/client.js，两条 cli: :328 -> lib/cli/guard-card-lint.js、
 * 其后 -> lib/cli/doctor.js；cli 同样随包发布，见 package.json 的 bin/files）。
 * 缺任一条 = 构建没跑完，见文件头「产物完整性」。
 */
const BUILT_ENTRIES = ['lib/index.js', 'lib/client.js', 'lib/cli/guard-card-lint.js', 'lib/cli/doctor.js']
const SOURCE_DIR = 'src'
/** 编译期读入的文件类型。CSS 与 TS 一样是构建输入，见文件头第 1 条。 */
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.css'])
/** 构建期被内联的资源说明符：从 import 里推导，避免把 icon.svg 这类文件名抄成第二份真相。 */
const INLINED_ASSET_IMPORT = /['"]((?:\.{1,2}\/)[^'"\n]+\?(?:raw|url))['"]/g
const INLINED_ASSET_QUERY = /\?(?:raw|url)$/

/** 本地时间戳：同一台机器上读得懂，不依赖 locale/ICU。 */
function stamp(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 递归访问 `dir` 下的普通文件（不跟随符号链接）。 */
function walkFiles(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(path, visit)
    else if (entry.isFile()) visit(path, entry.name)
  }
}

const sourceDir = join(ROOT, SOURCE_DIR)
if (!existsSync(sourceDir)) {
  console.log(`❌ 找不到 ${SOURCE_DIR}/，无法判断构建新鲜度`)
  process.exit(1)
}

/** 构建输入的全集：`src/**` 里编译期读入的文件，加 `?raw` / `?url` 内联的外部资源。 */
const inputs = new Set()
const typeScripts = []
walkFiles(sourceDir, (path, name) => {
  const ext = extname(name)
  if (!SOURCE_EXTENSIONS.has(ext)) return
  inputs.add(path)
  if (ext === '.ts' || ext === '.tsx') typeScripts.push(path)
})

// 构建配置本身也是输入：改了 entries / 插件 / clean 行为，产物就该重建。
for (const configName of ['tsdown.config.ts']) {
  const configPath = join(ROOT, configName)
  if (existsSync(configPath)) inputs.add(configPath)
}

for (const file of typeScripts) {
  for (const match of readFileSync(file, 'utf8').matchAll(INLINED_ASSET_IMPORT)) {
    const asset = resolve(dirname(file), match[1].replace(INLINED_ASSET_QUERY, ''))
    const rel = relative(ROOT, asset)
    // 只认本仓库内的资源（仓库外的相对路径是说明符写错了，不是构建输入），
    // 且只认真实存在的文件（注释里的 import 方向保守：不会假绿，最多多报一次落后）。
    if (rel.startsWith('..') || rel === '' || !existsSync(asset)) continue
    inputs.add(asset)
  }
}

let newestInput = null
let newestInputPath = null
for (const path of inputs) {
  const mtime = statSync(path).mtimeMs
  if (newestInput === null || mtime > newestInput) {
    newestInput = mtime
    newestInputPath = path
  }
}
if (newestInput === null) {
  console.log(`❌ ${SOURCE_DIR}/ 下没有 .ts/.tsx/.css 源码，无法判断构建新鲜度`)
  process.exit(1)
}

const libDirExists = existsSync(join(ROOT, 'lib'))
const missing = BUILT_ENTRIES.filter((rel) => !existsSync(join(ROOT, rel)))
const missingText = missing.join('、')
// 「未构建」看的是 lib/ 这个目录在不在；目录在、入口缺才是「构建不完整」。
// 用 missing.length 判两者会把「只剩一个 index.d.ts 的 lib/」说成未构建。
if (!libDirExists) {
  console.log(`lib/ 未构建（缺 ${missingText}）→ 先跑 pnpm run build`)
  process.exit(STRICT ? 1 : 0)
}
if (missing.length > 0) {
  console.log(`❌ 构建不完整（缺 ${missingText}）→ 先跑 pnpm run build 再重启（host/client 是两次独立构建，中途失败会留下半包）`)
  process.exit(STRICT ? 1 : 0)
}

// 整包构建时刻 = 最旧的那个入口：任何一个入口落后于任一输入都算落后。
const builtAt = Math.min(...BUILT_ENTRIES.map((rel) => statSync(join(ROOT, rel)).mtimeMs))
if (builtAt < newestInput) {
  console.log(`lib/ 已落后（lib: ${stamp(builtAt)}，最新输入: ${relative(ROOT, newestInputPath)} ${stamp(newestInput)}）→ 先跑 pnpm run build 再重启`)
  process.exit(STRICT ? 1 : 0)
}
console.log(`lib/ 比所有构建输入新（lib: ${stamp(builtAt)}）→ 可以重启`)
process.exit(0)

#!/usr/bin/env node
/**
 * 仓库内的 doctor 薄封装：`pnpm run doctor` / `node scripts/doctor.mjs`。
 *
 * **为什么跑 lib 产物而不是直接跑源码**：doctor 的结论必须和「用户重启时插件
 * 实际加载的那份代码」同源。`lib/cli/doctor.js` 是 tsdown 打出来的单文件，
 * 相对导入已经在打包时解析掉，只依赖 Node 本身；而 `src/cli/doctor.ts` 的相对
 * 导入没有扩展名，直接交给 node 会按 ESM 规则失败（要靠 Node 的类型剥离 +
 * 扩展名解析这两项实验特性），跑出来的东西也就不是产物本身。所以：
 *   · lib 在 → 跑 lib（默认、最稳）；
 *   · lib 不在 → 明确说「先 pnpm run build」，不偷偷跑源码。
 *
 * 安装到别人家之后没有这个脚本：那时用 `dsh-context-redline doctor`（bin 指向
 * 同一份 lib 产物）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUILT = join(ROOT, 'lib', 'cli', 'doctor.js')

if (!existsSync(BUILT)) {
  console.error('❌ 找不到 lib/cli/doctor.js —— doctor 以构建产物为准，先跑 pnpm run build')
  console.error('   （构建新鲜度可用 pnpm run check:lib-stale 检查）')
  process.exit(2)
}

const result = spawnSync(process.execPath, [BUILT, ...process.argv.slice(2)], { stdio: 'inherit' })
if (result.error !== undefined) {
  console.error(`❌ 启动 ${BUILT} 失败：${result.error.message}`)
  process.exit(2)
}
process.exit(result.status ?? 2)

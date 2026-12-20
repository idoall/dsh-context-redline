#!/usr/bin/env node
/**
 * Version single-source-of-truth gate. Read-only; exits 0 when every derived
 * place matches `src/shared/version.ts`, 1 (naming file:line) when one was
 * hand-edited or a bare range/ baseline was copied into a marked document.
 *
 * Fast (<2s), deterministic, no network. Wired into `pnpm verify`,
 * `scripts/release-check.mjs` and `scripts/check-release-ready.mjs`.
 */
import { checkVersionSsot } from './version-ssot.mjs'

const problems = await checkVersionSsot()
if (problems.length === 0) {
  console.log('✅ 版本单一真相源检查通过（支持区间只定义在 src/shared/version.ts，派生处全部一致）')
  process.exit(0)
}

console.log(`❌ 版本单一真相源检查发现 ${problems.length} 处漂移：`)
for (const problem of [...problems].sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line)) {
  console.log(`  · ${problem.file}:${problem.line} — ${problem.message}`)
}
console.log('\n修法：只改 src/shared/version.ts 的 SUPPORTED_DSH_RANGE，再跑 node scripts/sync-version-ssot.mjs')
process.exit(1)
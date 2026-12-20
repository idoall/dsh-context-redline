#!/usr/bin/env node
/**
 * Regenerate every derived support-version copy from `src/shared/version.ts`:
 * package.json (`engines.dsh` + the DSH peer ranges) and the marked blocks in
 * README.md / README.zh.md / PRODUCT.md. Idempotent: a second run changes nothing.
 */
import { syncVersionSsot } from './version-ssot.mjs'

const changed = await syncVersionSsot()
if (changed.length === 0) {
  console.log('✅ 版本单一真相源已同步：派生处没有改动')
} else {
  console.log(`✅ 版本单一真相源已同步：${changed.join(', ')}`)
}
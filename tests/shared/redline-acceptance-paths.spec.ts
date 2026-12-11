/** 验收里“哪些文件是欠下的证据”：一份判据，三个读者（审计 / 导航 / 卡片预检）。
 *
 * 事故原型（2026-12-11）：验收写「app-shell.tsx 侧栏第一项为…」，那是**引用写域里已有的源文件**，
 * 但旧判据把它当成「必须在仓库根目录产出的文件」；而写域只给 `apps/web/app/app-shell.tsx`，
 * 去根目录造它又越界 —— 做也红、不做也红，三轮后被判“原地打转”。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { acceptanceEvidenceRefsOf } from '../../src/shared/redline-acceptance-paths'

const APP_SHELL_SCOPE = ['apps/web/app/app-shell.tsx', 'apps/web/app/styles.css', 'apps/web/scripts/verify-responsive.mjs']

describe('acceptance evidence refs', () => {
  test('a bare name that is a scoped file resolves to it instead of becoming a root deliverable', () => {
    const refs = acceptanceEvidenceRefsOf('app-shell.tsx 侧栏第一项为「首页 → /」，pathname 等于 / 时带 aria-current', APP_SHELL_SCOPE)
    assert.deepEqual(refs, [{ token: 'app-shell.tsx', scopedPath: 'apps/web/app/app-shell.tsx' }])
  })

  test('a path inside the scope is evidence even without a write verb', () => {
    const refs = acceptanceEvidenceRefsOf('evidence/nine-palace-ia/report.md 逐张记录 URL 与滚动宽度', ['evidence/nine-palace-ia/report.md'])
    assert.deepEqual(refs, [{ token: 'evidence/nine-palace-ia/report.md', scopedPath: 'evidence/nine-palace-ia/report.md' }])
  })

  test('a path the scope cannot resolve stays a historical root-relative promise', () => {
    // 反例控制：这条**不是**被解析掉的引用，审计仍要求它存在（真承诺不许悄悄失去约束力）。
    const refs = acceptanceEvidenceRefsOf('报告落在 evidence/t1/report.json', ['src/**'])
    assert.deepEqual(refs, [{ token: 'evidence/t1/report.json' }])
  })

  test('a command argument is what the command looks for, not evidence owed', () => {
    // `find` 的 `-name page.tsx` 曾被当成“要产出 page.tsx”，在仓库根目录永远补不上。
    assert.deepEqual(acceptanceEvidenceRefsOf('条数与 find apps/web/app -name page.tsx 的计数一致', ['evidence/nine-palace-ia/final/']), [])
  })

  test('a scope directory plus a relative path resolves to the composed file', () => {
    const refs = acceptanceEvidenceRefsOf('23 条 page 路由清单落在 final/routes.txt', ['evidence/nine-palace-ia/final/'])
    assert.deepEqual(refs, [{ token: 'final/routes.txt', scopedPath: 'evidence/nine-palace-ia/final/routes.txt' }])
  })

  test('a removal clause names a file that must NOT exist', () => {
    assert.deepEqual(acceptanceEvidenceRefsOf('删除 src/old.ts 并保持导出不变', ['src/**']), [])
  })
})

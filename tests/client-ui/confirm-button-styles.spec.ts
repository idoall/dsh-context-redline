// 共享解耦（evidence/review-2026-12-17 §6.4）：确认/主操作按钮类从 childCard.css
// 迁到共享样式；规则正文逐字保留，加载顺序仍在 stats.css 之后（同优先级覆盖关系不变）。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

const STYLES = join(process.cwd(), 'src/client/styles')
const read = (name: string): string => readFileSync(join(STYLES, name), 'utf8')
const cssFiles = readdirSync(STYLES).filter(name => name.endsWith('.css'))

// 判定表：迁移前的原始规则正文（oracle 抄自迁移前的 childCard.css，不从新实现推导）。
const EXPECTED: Record<string, string> = {
  '.redline-confirm-btn': 'min-height: var(--redline-dlg-btn-h); padding: 0 13px; font: inherit; font-size: var(--redline-dlg-btn-font); border: 1px solid var(--redline-dlg-edge); border-radius: 7px; cursor: pointer;',
  '.redline-confirm-btn-cancel': 'color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1);',
  '.redline-confirm-btn-cancel:hover': 'background: var(--dsw-alias-interactive-bg-hover);',
  '.redline-confirm-btn-ok': 'color: var(--redline-dlg-accent-ink); background: var(--redline-dlg-accent); border-color: transparent; font-weight: 600; box-shadow: 0 1px 2px color-mix(in srgb, var(--redline-dlg-accent) 40%, transparent);',
  '.redline-confirm-btn-ok:hover:not(:disabled)': 'background: var(--redline-dlg-accent-hover); filter: none;',
  '.redline-confirm-btn-ok:disabled': 'cursor: not-allowed; opacity: 0.56;',
  '.redline-confirm-btn:focus-visible': 'outline: 3px solid var(--dsw-alias-interactive-bg-hover-accent); outline-offset: 2px;',
}

function bodyOf(css: string, selector: string): string | undefined {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...stripped.matchAll(new RegExp('(?:^|\\n)\\s*' + escaped + '\\s*\\{([^}]*)\\}', 'g'))]
  return matches.length === 1 ? matches[0][1].trim() : undefined
}

describe('shared confirm button styles', () => {
  test('every shared button rule is defined once outside childCard.css with identical declarations', () => {
    for (const [selector, expected] of Object.entries(EXPECTED)) {
      const owners = cssFiles.filter(file => bodyOf(read(file), selector) !== undefined)
      assert.deepEqual(owners.length, 1, `${selector} 必须只有一份定义，实际: ${owners.join(', ')}`)
      assert.notEqual(owners[0], 'childCard.css', `${selector} 不能再留在 childCard.css`)
      assert.equal(bodyOf(read(owners[0]), selector), expected, `${selector} 的声明要逐字保留`)
    }
  })

  test('childCard.css keeps only contextual overrides, not the migrated base rules', () => {
    const child = read('childCard.css')
    for (const selector of Object.keys(EXPECTED)) {
      assert.equal(bodyOf(child, selector), undefined, `childCard.css 仍残留 ${selector}`)
    }
    assert.ok(child.includes('.redline-modal-card[data-redline-anchor-modal] .redline-confirm-btn { flex: 0 0 auto; }'), '上下文覆盖规则保留')
  })

  test('the shared sheet is imported after stats.css so equal-specificity overrides keep their winner', () => {
    const index = readFileSync(join(process.cwd(), 'src/client/index.ts'), 'utf8')
    const owner = cssFiles.find(file => bodyOf(read(file), '.redline-confirm-btn') !== undefined) ?? ''
    assert.notEqual(owner, '')
    const statsAt = index.indexOf("import './styles/stats.css'")
    const sharedAt = index.indexOf(`import './styles/${owner}'`)
    assert.ok(statsAt >= 0 && sharedAt >= 0, '两份样式都要在 index.ts 中导入')
    assert.ok(sharedAt > statsAt, '共享按钮样式必须在 stats.css 之后导入')
  })

  test('retained supervisorStop classes are still defined', () => {
    const all = cssFiles.map(read).join('\n')
    for (const cls of ['redline-confirm-btn', 'redline-confirm-btn-ok', 'redline-confirm-btn-danger', 'redline-guard-actions']) {
      assert.match(all, new RegExp('\\.' + cls + '\\b'), `${cls} 仍要有样式定义`)
    }
  })
})

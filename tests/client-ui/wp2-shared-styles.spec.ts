import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

const STYLES = join(process.cwd(), 'src/client/styles')
const read = (name: string): string => readFileSync(join(STYLES, name), 'utf8')
const oldSheetOf = (name: string): string | null => existsSync(join(STYLES, name)) ? read(name) : null
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const normalize = (body: string): string => body.replace(/\s+/g, ' ').trim()

interface ParsedRule { readonly media: string; readonly selector: string; readonly body: string }

function splitTopLevel(text: string): string[] {
  const out: string[] = []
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

/** 解析规则（含 @media 嵌套）；选择器列表拆成单条，保留所属媒体条件。 */
function parseRules(css: string): ParsedRule[] {
  const out: ParsedRule[] = []
  const walk = (text: string, media: string): void => {
    let i = 0
    let prelude = ''
    while (i < text.length) {
      const ch = text[i]
      if (ch === '{') {
        const head = prelude.trim()
        prelude = ''
        let depth = 1
        let j = i + 1
        while (j < text.length && depth > 0) {
          if (text[j] === '{') depth += 1
          else if (text[j] === '}') depth -= 1
          j += 1
        }
        const inner = text.slice(i + 1, j - 1)
        if (head.startsWith('@')) {
          if (head.startsWith('@media') || head.startsWith('@supports') || head.startsWith('@container')) {
            walk(inner, media === '' ? head : media + ' && ' + head)
          }
        } else {
          for (const sel of splitTopLevel(head)) {
            out.push({ media, selector: sel.trim().replace(/\s+/g, ' '), body: normalize(inner) })
          }
        }
        i = j
        continue
      }
      if (ch === '}') { i += 1; continue }
      prelude += ch
      i += 1
    }
  }
  walk(stripComments(css), '')
  return out
}

function declarationsOf(body: string): Map<string, string> {
  const out = new Map<string, string>()
  let depth = 0
  let start = 0
  const parts: string[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ';' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1 }
  }
  parts.push(body.slice(start))
  for (const part of parts) {
    const at = part.indexOf(':')
    if (at < 0) continue
    const name = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (name !== '' && value !== '') out.set(name, value)
  }
  return out
}

function bodyOf(css: string, selector: string): string | undefined {
  const matches = parseRules(css).filter(rule => rule.media === '' && rule.selector === selector)
  return matches.length === 1 ? matches[0].body : undefined
}

function consumedTokens(css: string): string[] {
  return [...new Set([...stripComments(css).matchAll(/var\(\s*(--redline-[a-z0-9-]+)/g)].map(match => match[1]))].sort()
}

// 判定表：迁出前基线（git HEAD ad663298 childCard.css:339-377 / :103 / :175，modal.css:4-8）。
const MERGE_RULES: Record<string, string> = {
  '.redline-merge-section': 'display: flex; flex-direction: column; gap: 9px; margin-top: 10px; padding: var(--redline-dlg-pad-panel); border: 0; border-radius: var(--redline-dlg-radius); background: var(--redline-dlg-card);',
  '.redline-merge-section-dialog-shell': 'display: block;',
  '.redline-merge-head': 'display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px;',
  '.redline-merge-title': 'font-size: 12px; font-weight: 650; line-height: 1.4; color: var(--dsw-alias-label-primary);',
  '.redline-merge-actions': 'display: flex; flex-wrap: wrap; gap: 7px;',
  '.redline-merge-target': 'flex: 0 0 auto;',
  '.redline-merge-target-origin': 'border-color: var(--dsw-alias-state-success-primary, var(--dsw-alias-border-l4)); box-shadow: inset 0 0 0 1px var(--dsw-alias-state-success-primary, var(--dsw-alias-border-l4)); font-weight: 650;',
  '.redline-merge-note': 'font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere;',
  '.redline-merge-lib': 'margin-top: 2px; padding: 5px 8px; border-left: 3px solid var(--dsw-alias-state-warn-primary); border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent); color: var(--dsw-alias-label-primary);',
  '.redline-merge-applied': 'display: inline-flex; align-self: flex-start; padding: 4px 9px; font-size: 11px; font-weight: 650; line-height: 1.4; color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover-solid);',
  '.redline-merge-error': 'font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover-solid); border: 1px solid var(--dsw-alias-border-l2); border-left-width: 3px; border-radius: 6px; padding: 6px 8px; overflow-wrap: anywhere;',
  '.redline-merge-missing': 'margin-top: 4px;',
  '.redline-merge-dialog': 'width: min(620px, calc(100vw - 48px));',
  '.redline-merge-line': 'font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere;',
  '.redline-merge-status': 'display: inline-flex; flex-wrap: wrap; align-items: center; align-self: flex-start; gap: 4px; padding: 3px 9px; font-size: 11px; font-weight: 650; line-height: 1.45; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover-solid);',
  '.redline-merge-status-ok': 'border-color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary));',
  '.redline-merge-status-warn': 'border-color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-border-l4));',
  '.redline-merge-status-bad': 'border-color: var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l4));',
  '.redline-merge-status-muted': 'opacity: 0.78; font-weight: 600;',
  '.redline-merge-reason': 'font-weight: 500; color: var(--dsw-alias-label-tertiary);',
  '.redline-merge-files': 'display: flex; flex-direction: column; gap: 3px; font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-secondary);',
  '.redline-merge-files-title': 'font-weight: 650; color: var(--dsw-alias-label-primary);',
  '.redline-merge-files ul': 'margin: 0; padding-left: 18px;',
  '.redline-merge-files li': 'overflow-wrap: anywhere;',
  '.redline-merge-command-row': 'display: flex; flex-wrap: wrap; align-items: center; gap: 7px;',
  '.redline-merge-command-label': 'font-size: 11px; color: var(--dsw-alias-label-tertiary);',
  '.redline-merge-command': 'flex: 1 1 220px; min-width: 0; padding: 4px 8px; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; overflow-wrap: anywhere;',
  '.redline-merge-copy-fallback-text': 'width: 100%; box-sizing: border-box; min-height: 54px; padding: 6px 8px; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;',
  '.redline-merge-declare': 'font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-secondary); padding: 6px 8px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 6px;',
}

const MERGE_CLASSES = [
  'redline-merge-actions', 'redline-merge-applied', 'redline-merge-command', 'redline-merge-command-label',
  'redline-merge-command-row', 'redline-merge-copy-fallback-text', 'redline-merge-declare', 'redline-merge-dialog',
  'redline-merge-error', 'redline-merge-files', 'redline-merge-files-title', 'redline-merge-head',
  'redline-merge-lib', 'redline-merge-line', 'redline-merge-missing', 'redline-merge-note',
  'redline-merge-reason', 'redline-merge-section', 'redline-merge-section-dialog-shell', 'redline-merge-status',
  'redline-merge-status-bad', 'redline-merge-status-muted', 'redline-merge-status-ok', 'redline-merge-status-warn',
  'redline-merge-target', 'redline-merge-target-origin', 'redline-merge-title',
] as const

const MODAL_RULES: Record<string, string> = {
  '.redline-modal-backdrop': "position: fixed; inset: 0; z-index: 200; background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.45)); display: flex; align-items: center; justify-content: center;",
  '.redline-modal-card': 'width: min(720px, calc(100vw - 48px)); max-height: min(82vh, 760px); overflow-y: auto; box-sizing: border-box; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; box-shadow: var(--dsw-shadow-lv3, 0 12px 32px rgba(0, 0, 0, 0.4)); padding: 16px 18px 18px; color: var(--dsw-alias-label-primary); font-size: 13px;',
  '.redline-modal-head': 'display: flex; align-items: baseline; gap: 8px; margin-bottom: 12px;',
  '.redline-modal-title': 'font-weight: 600; font-size: 14px;',
  '.redline-modal-close': 'margin-left: auto; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 18px; line-height: 1; padding: 2px 6px; border-radius: 6px; cursor: pointer; font-family: inherit; transition: color var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease-in-out), background-color var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease-in-out);',
}

const CONFIRM_BODY = 'flex: 1 1 auto; min-height: 0; padding: var(--redline-dlg-pad-body); overflow: auto; overscroll-behavior: contain;'
const MODAL_FOOT = 'display: flex; flex: 0 0 auto; justify-content: flex-end; align-items: center; gap: 10px; margin: 0; padding: var(--redline-dlg-foot-top) var(--redline-dlg-pad-x) calc(var(--redline-dlg-foot-bottom) + env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--redline-dlg-line); background: var(--redline-dlg-face);'

describe('WP2 · 共享样式迁出（worktreeMerge.css / sharedModal.css）', () => {
  test('全部 29 条 .redline-merge-* 规则（27 个类）迁到 worktreeMerge.css，声明等义且旧表不再定义', () => {
    const next = read('worktreeMerge.css')
    assert.equal(oldSheetOf('childCard.css'), null, '旧 childCard.css 必须已删除')
    const declaredClasses = new Set([...stripComments(next).matchAll(/\.(redline-merge-[a-z0-9-]+)/g)].map(match => match[1]))
    assert.equal(declaredClasses.size, 27, '工作树合并样式必须声明全部 27 个不同类')
    assert.deepEqual([...declaredClasses].sort(), [...MERGE_CLASSES].sort(), '27 个类必须与完整清点清单一致，不抽样')
    for (const [selector, expected] of Object.entries(MERGE_RULES)) {
      assert.equal(bodyOf(next, selector), normalize(expected), `${selector} 的声明必须与基线等义`)
    }
    assert.equal(Object.keys(MERGE_RULES).length, 29, '27 个类 + 2 条后代规则全部清点')
  })

  test('worktreeMerge.tsx 使用的每个 .redline-merge-* 类都在新表有声明，窄屏规则一并迁出', () => {
    const source = readFileSync(join(process.cwd(), 'src/client/components/worktreeMerge.tsx'), 'utf8')
    const used = new Set([...source.matchAll(/(?<!data-)redline-merge-[a-z0-9-]+/g)].map(match => match[0]).filter(cls => !cls.endsWith('-')))
    const css = stripComments(read('worktreeMerge.css'))
    for (const cls of used) {
      assert.ok(new RegExp('\\.' + cls + '(?![a-z0-9-])').test(css), `worktreeMerge.tsx 使用的 .${cls} 必须有声明`)
    }
    const mobile = parseRules(read('worktreeMerge.css')).filter(rule => rule.media.includes('@media (max-width: 420px)'))
    const mobileRule = (selector: string): string | undefined => mobile.find(rule => rule.selector === selector)?.body
    assert.equal(mobileRule('.redline-merge-actions'), 'flex-direction: column; align-items: stretch;', '窄屏合并按钮纵向排布')
    assert.equal(mobileRule('.redline-merge-command'), 'flex: 1 1 100%;', '窄屏命令区占满宽度')
    assert.equal(oldSheetOf('childCard.css'), null, '旧 childCard.css 必须已删除')
  })

  test('确认体与弹窗脚规则迁到 worktreeMerge.css，声明与选择器作用域均等价', () => {
    const next = read('worktreeMerge.css')
    const mergeSource = readFileSync(join(process.cwd(), 'src/client/components/worktreeMerge.tsx'), 'utf8')
    // 真实 DOM：合并弹窗根是 .redline-modal-card.redline-merge-dialog（没有 data-redline-confirm），
    // 底栏是它里面的 .redline-modal-foot；所以基线上下文规则必须按这个真实作用域迁移。
    assert.ok(/redline-modal-card redline-merge-dialog/.test(mergeSource), '合并弹窗根节点类名必须仍是 .redline-modal-card.redline-merge-dialog')
    assert.equal(bodyOf(next, '.redline-confirm-body'), normalize(CONFIRM_BODY), '确认体声明等义（基线即无条件选择器）')
    assert.equal(bodyOf(next, '.redline-modal-card.redline-merge-dialog .redline-modal-foot'), normalize(MODAL_FOOT), '合并弹窗底栏声明等义，且作用域落在真实合并弹窗卡内')
    assert.equal(bodyOf(next, '.redline-modal-foot'), undefined, 'worktreeMerge.css 不得再写无条件 .redline-modal-foot（会顶替旧面板上下文）')
    assert.equal(bodyOf(next, '.redline-modal-card[data-redline-confirm] .redline-modal-foot'), undefined, '已退役的旧确认框上下文底栏不得在新表复活')
    assert.equal(bodyOf(next, '.redline-modal-card[data-redline-anchor-modal] .redline-modal-foot'), undefined, '已退役的旧锚定弹窗上下文底栏不得在新表复活')
    assert.equal(oldSheetOf('childCard.css'), null, '旧 childCard.css 必须已删除，旧面板上下文规则不再存在')
  })

  test('五个弹窗壳类完整迁到 sharedModal.css，声明等义且 modal.css 不再定义', () => {
    const next = read('sharedModal.css')
    assert.equal(oldSheetOf('modal.css'), null, '旧 modal.css 必须已删除')
    for (const [selector, expected] of Object.entries(MODAL_RULES)) {
      assert.equal(bodyOf(next, selector), normalize(expected), `${selector} 的壳规则声明等义`)
    }
    assert.equal(Object.keys(MODAL_RULES).length, 5)
  })

  test('worktreeMerge.tsx 弹窗依赖的壳类与确认体/脚都有声明', () => {
    const merge = read('worktreeMerge.css')
    const modal = read('sharedModal.css')
    for (const cls of ['redline-modal-backdrop', 'redline-modal-card', 'redline-modal-head', 'redline-modal-title', 'redline-modal-close']) {
      assert.ok(new RegExp('\\.' + cls + '\\s*\\{').test(stripComments(modal)), `.${cls} 必须在 sharedModal.css 声明`)
    }
    assert.ok(bodyOf(merge, '.redline-confirm-body') !== undefined, '.redline-confirm-body 必须在 worktreeMerge.css 声明')
    assert.ok(bodyOf(merge, '.redline-modal-card.redline-merge-dialog .redline-modal-foot') !== undefined, '合并弹窗底栏必须在 worktreeMerge.css 按合并弹窗作用域声明')
  })

  test('index.ts 导入两张新表并保留 sharedButtons 在 stats 之后的层叠顺序', () => {
    const index = readFileSync(join(process.cwd(), 'src/client/index.ts'), 'utf8')
    const statsAt = index.indexOf("import './styles/stats.css'")
    const sharedButtonsAt = index.indexOf("import './styles/sharedButtons.css'")
    const sharedModalAt = index.indexOf("import './styles/sharedModal.css'")
    const worktreeMergeAt = index.indexOf("import './styles/worktreeMerge.css'")
    assert.ok(statsAt >= 0 && sharedButtonsAt > statsAt, 'sharedButtons.css 必须在 stats.css 之后导入')
    assert.ok(sharedModalAt >= 0, 'sharedModal.css 必须被 index.ts 导入')
    assert.ok(worktreeMergeAt >= 0, 'worktreeMerge.css 必须被 index.ts 导入')
    assert.ok(sharedModalAt < worktreeMergeAt, 'sharedModal 必须在 worktreeMerge 之前，.redline-merge-dialog 才能覆盖 .redline-modal-card 同权重宽度')
    assert.equal(index.indexOf("import './styles/modal.css'"), -1, '旧 modal.css 导入必须已删除')
  })

  test('幸存样式依赖的具体 --redline-* 令牌集合在幸存作用域有定义（含深色/主题覆盖）', () => {
    const base = read('base.css')
    const diag = read('diagnostics.css')
    const merge = read('worktreeMerge.css')
    const sharedButtons = read('sharedButtons.css')
    const actionCard = read('handoffActionCard.css')
    // 枚举需求：诊断/合并弹窗/共享按钮/动作卡各表实际消费的具体令牌集合（不是“至少一个”抽样）。
    assert.deepEqual(consumedTokens(diag), [
      '--redline-diag-bg-soft', '--redline-diag-body-bg', '--redline-diag-danger', '--redline-diag-fg',
      '--redline-diag-fg-soft', '--redline-diag-high', '--redline-diag-info', '--redline-diag-line', '--redline-diag-notice',
    ].sort(), '诊断卡依赖的 --redline-diag-* 集合必须完整枚举')
    assert.deepEqual(consumedTokens(merge), [
      '--redline-dlg-card', '--redline-dlg-foot-bottom', '--redline-dlg-foot-top', '--redline-dlg-line',
      '--redline-dlg-pad-body', '--redline-dlg-pad-panel', '--redline-dlg-pad-x', '--redline-dlg-radius', '--redline-dlg-face',
    ].sort(), '合并区/合并弹窗依赖的 --redline-dlg-* 集合必须完整枚举')
    assert.deepEqual(consumedTokens(sharedButtons), [
      '--redline-dlg-accent', '--redline-dlg-accent-hover', '--redline-dlg-accent-ink',
      '--redline-dlg-btn-font', '--redline-dlg-btn-h', '--redline-dlg-edge',
    ].sort(), '共享按钮依赖的令牌集合必须完整枚举')
    assert.deepEqual(consumedTokens(actionCard), [
      '--redline-color-amber-500', '--redline-color-green-500', '--redline-color-red-500',
      '--redline-dlg-accent', '--redline-dlg-accent-hover', '--redline-dlg-accent-ink',
    ].sort(), '动作卡依赖的令牌集合必须完整枚举')
    // WP3 之后仍幸存的样式表；所有消费点必须在这里有声明。
    const survivingSheets = ['base.css', 'diagnostics.css', 'stats.css', 'sharedModal.css', 'sharedButtons.css', 'worktreeMerge.css', 'handoffActionCard.css']
    const defined = new Map<string, string[]>()
    for (const sheet of survivingSheets) {
      for (const rule of parseRules(read(sheet))) {
        for (const name of declarationsOf(rule.body).keys()) {
          if (name.startsWith('--redline-')) defined.set(name, [...(defined.get(name) ?? []), sheet])
        }
      }
    }
    const required = new Set([
      ...consumedTokens(diag), ...consumedTokens(merge), ...consumedTokens(sharedButtons), ...consumedTokens(actionCard),
    ])
    for (const token of required) {
      assert.ok((defined.get(token) ?? []).length > 0, `${token} 必须在幸存样式表有定义（不能只靠待删旧表）`)
    }
    // 基础色板具体清点：12 个色阶全部在 :root。
    const baseRules = parseRules(base)
    const rootRules = baseRules.filter(rule => rule.media === '' && rule.selector === ':root')
    const rootTokens = new Set(rootRules.flatMap(rule => [...declarationsOf(rule.body).keys()]))
    const COLOR_TOKENS = [
      'red-500', 'orange-500', 'amber-500', 'green-500', 'teal-500', 'blue-500',
      'indigo-500', 'violet-500', 'purple-500', 'pink-500', 'slate-400', 'neutral-500',
    ].map(name => '--redline-color-' + name)
    for (const token of COLOR_TOKENS) assert.ok(rootTokens.has(token), `${token} 必须在 base.css :root 定义`)
    // 共享按钮/动作卡/提示字依赖的 :root 令牌（含尺寸与强调色）。
    for (const token of [
      '--redline-dlg-accent', '--redline-dlg-accent-ink', '--redline-dlg-accent-hover', '--redline-dlg-ink-3',
      '--redline-dlg-btn-h', '--redline-dlg-btn-font', '--redline-dlg-pad-body', '--redline-dlg-pad-panel',
      '--redline-dlg-pad-x', '--redline-dlg-foot-top', '--redline-dlg-foot-bottom', '--redline-dlg-radius',
    ]) {
      assert.ok(rootTokens.has(token), `${token} 必须在 base.css :root 定义`)
    }
    // 主题随变量走的强调色/提示字必须在深色媒体里覆盖。
    const darkRules = baseRules.filter(rule => rule.media.includes('@media (prefers-color-scheme: dark)'))
    const darkRoot = new Set(darkRules.filter(rule => rule.selector === ':root').flatMap(rule => [...declarationsOf(rule.body).keys()]))
    for (const token of ['--redline-dlg-ink-3', '--redline-dlg-accent', '--redline-dlg-accent-ink', '--redline-dlg-accent-hover']) {
      assert.ok(darkRoot.has(token), `${token} 必须有深色主题覆盖`)
    }
    // 弹窗面/卡/线/边四个令牌按真实作用域：只保留幸存的合并弹窗与 Dock 根。
    const face = '--redline-dlg-face'
    const scopeHosts = [
      '.redline-modal-card.redline-merge-dialog',
      '.redline-supervisor-dock',
    ]
    const retiredScopes = [
      '.redline-modal-card[data-redline-confirm]',
      '.redline-modal-card[data-redline-anchor-modal]',
      '.redline-modal-card.redline-gate-card',
      '.redline-modal-card.redline-density-compact',
    ]
    const baseCode = stripComments(base)
    for (const token of ['data-redline-confirm', 'data-redline-anchor-modal', 'redline-gate-card', 'redline-density-compact']) {
      assert.equal(baseCode.includes(token), false, `base.css 不得残留已退役作用域/紧凑档 ${token}`)
      assert.equal(base.includes(token), false, `base.css（含注释）不得再提及已退役作用域/紧凑档 ${token}`)
    }
    const lightRules = baseRules.filter(rule => rule.media === '' && declarationsOf(rule.body).has('--redline-dlg-card'))
    assert.deepEqual(lightRules.map(rule => rule.selector).sort(), [...scopeHosts].sort(), '弹窗令牌浅色规则只能落在幸存的合并弹窗与 Dock 两个作用域')
    for (const selector of scopeHosts) {
      const rule = lightRules.find(item => item.selector === selector)
      assert.ok(rule !== undefined, `${selector} 必须声明弹窗面/卡/线/边令牌（合并弹窗与 Dock 的 .redline-merge-section 才能解析）`)
      const decl = declarationsOf(rule.body)
      assert.deepEqual(Object.fromEntries([face, '--redline-dlg-card', '--redline-dlg-line', '--redline-dlg-edge'].map(token => [token, decl.get(token)])), {
        [face]: '#f4f4f5',
        '--redline-dlg-card': '#ffffff',
        '--redline-dlg-line': 'var(--dsw-alias-border-l1)',
        '--redline-dlg-edge': 'var(--dsw-alias-border-l2)',
      }, `${selector} 的浅色弹窗令牌值保持基线`)
    }
    const darkScopes = new Map(darkRules.map(rule => [rule.selector, declarationsOf(rule.body)]))
    for (const selector of scopeHosts) {
      assert.equal(darkScopes.get(selector)?.get(face), '#1b1b1c', `${selector} 必须有深色弹窗面覆盖`)
      assert.equal(darkScopes.get(selector)?.get('--redline-dlg-card'), '#232324', `${selector} 必须有深色弹窗卡覆盖`)
    }
    const darkDialogSelectors = [...darkScopes].filter(([, decl]) => decl.has('--redline-dlg-card')).map(([selector]) => selector).sort()
    assert.deepEqual(darkDialogSelectors, [...scopeHosts].sort(), '弹窗令牌深色规则只能落在幸存的合并弹窗与 Dock 两个作用域')
    for (const selector of retiredScopes) {
      assert.equal(lightRules.some(rule => rule.selector === selector), false, `已退役作用域 ${selector} 不得再定义弹窗令牌`)
      assert.equal(darkScopes.has(selector), false, `已退役作用域 ${selector} 不得再有深色弹窗令牌`)
    }
    // 诊断卡令牌：九项全挂在 .redline-diag 根上，五个颜色令牌有基线深色覆盖。
    const diagRules = parseRules(diag)
    const diagLight = new Map<string, string>()
    for (const rule of diagRules.filter(item => item.media === '' && item.selector === '.redline-diag')) {
      for (const [token, value] of declarationsOf(rule.body)) diagLight.set(token, value)
    }
    for (const token of consumedTokens(diag)) {
      assert.ok(diagLight.has(token), `.redline-diag 根必须定义 ${token}`)
    }
    const diagDark = new Map<string, string>()
    for (const rule of diagRules.filter(item => item.media.includes('@media (prefers-color-scheme: dark)') && item.selector === '.redline-diag')) {
      for (const [token, value] of declarationsOf(rule.body)) diagDark.set(token, value)
    }
    for (const [token, value] of Object.entries({
      '--redline-diag-high': '#f97066',
      '--redline-diag-notice': '#fdb022',
      '--redline-diag-info': '#84caff',
      '--redline-diag-danger': '#f97066',
      '--redline-diag-body-bg': '#1b1d21',
    })) {
      assert.equal(diagDark.get(token), value, `${token} 的深色覆盖保持基线`)
    }
    // 诊断/督导共享卡片基础类。
    for (const selector of ['.redline-card', '.redline-card-title', '.redline-card-title-text']) {
      assert.ok(bodyOf(base, selector) !== undefined, `${selector} 声明必须保留`)
    }
  })
})

// 共享解耦（evidence/review-2026-12-17 §6.4）：事件文案纯函数拆到 eventText.ts，
// viewkit 只依赖新模块；旧面板 events.tsx 已在 WP3 下线删除。
// 本文件位于 client-ui 门禁车道（jsdom + React），避免落在非门禁的 tests/client 车道。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { makeEventText } from '../../src/client/components/eventText'
import { makeViewKit } from '../../src/client/viewkit'
import { makeTranslate } from '../client/helpers/kit'
import { definesLocal, importsModule, moduleSpecifiers } from '../helpers/sourceGuard'
import type { ContextEventRecord } from '../../src/shared/types'

const EVENTS_PATH = join(process.cwd(), 'src/client/components/events.tsx')
const EVENT_TEXT_PATH = join(process.cwd(), 'src/client/components/eventText.ts')
const VIEWKIT_PATH = join(process.cwd(), 'src/client/viewkit.ts')
const VIEWKIT_SOURCE = readFileSync(VIEWKIT_PATH, 'utf8')

describe('eventText module decoupling', () => {
  test('viewkit imports makeEventText from eventText, not from events', () => {
    assert.ok(importsModule(VIEWKIT_SOURCE, VIEWKIT_PATH, EVENT_TEXT_PATH), 'viewkit 要从 eventText 导入')
    assert.ok(!importsModule(VIEWKIT_SOURCE, VIEWKIT_PATH, EVENTS_PATH), 'viewkit 不许再依赖 events')
  })

  test('source guard covers double quotes / relative path variants / compact / options / template specifiers, regex/JSX text, and ignores comments', () => {
    const fromViewkit = [
      "import { makeEventText } from './components/events'",
      'export { makeEventText } from "./components/events"',
      "import{makeEventText}from'./components/events'",
      "export*from'./components/events'",
      "export * from './components/events.tsx'",
      "import('./components/events')",
      "import('./components/events', { with: { type: 'json' } })",
      "import('./components/events', {})",
      "import('./components/events',)",
      "import(`./${'components/events'}`)",
      "import(`./components/events`, { with: { type: 'json' } })",
      "import(`./components/events`)",
      "require('./components/events')",
      "require('./components/events',)",
      "import x = require('./components/events')",
      "import './components/events'",
    ]
    for (const variant of fromViewkit) {
      assert.ok(importsModule(variant, VIEWKIT_PATH, EVENTS_PATH), `变体必须被拦截: ${variant}`)
    }
    // 相对路径的 ../components/ 归一化后同样指向同一文件。
    const callerInComponents = join(process.cwd(), 'src/client/components/caller.tsx')
    for (const variant of [
      "import { makeEventText } from '../components/events'",
      'export { makeEventText } from "../components/events.tsx"',
      "import('../components/events')",
      "import{makeEventText}from'../components/events'",
      "import('../components/events', {})",
      "import('../components/events',)",
      "import(`../components/events`)",
      "require('./events')",
    ]) {
      assert.ok(importsModule(variant, callerInComponents, EVENTS_PATH), `路径变体必须被拦截: ${variant}`)
    }
    // 字符串内的 // 不是注释，真正的 import 仍要被看见。
    assert.ok(importsModule("const url = 'http://example.com'\nimport { makeEventText } from './components/events'", VIEWKIT_PATH, EVENTS_PATH))
    assert.ok(importsModule(String.raw`const u = /https?:\/\//; import { X } from './components/events'`, VIEWKIT_PATH, EVENTS_PATH), '正则里的 // 不得吞掉真实 import')
    assert.ok(importsModule("const r = /[/*]/; import { X } from './components/events'", VIEWKIT_PATH, EVENTS_PATH), '正则里的 /* 不得开启块注释')
    assert.ok(importsModule("const q = /'/; import { X } from './components/events'", VIEWKIT_PATH, EVENTS_PATH), '正则里的引号不得吞掉真实 import')
    const jsxWithImport = [
      "const view = <p>it's https://example.com // not a comment /* still text */</p>",
      "import { makeEventText } from './events'",
    ].join('\n')
    assert.ok(importsModule(jsxWithImport, callerInComponents, EVENTS_PATH), 'JSX 文本里的撇号/URL 不得破坏后续 import 解析')
    assert.ok(importsModule("const view = <p>https://example.com</p>; import { makeEventText } from './events'", callerInComponents, EVENTS_PATH), 'JSX 文本里的 URL 不得吞掉同一行的真实 import')
    assert.ok(importsModule("const view = <p>it's</p>; import { makeEventText } from './events'", callerInComponents, EVENTS_PATH), 'JSX 文本里的撇号不得破坏同一行的真实 import')
    const commented = [
      "// import { makeEventText } from './components/events'",
      "/* export * from '../components/events' */",
      "const url = 'http://example.com'",
      "const q = /'/; // import { X } from './components/events'",
      "const note = `// import { X } from './components/events' /*`",
      String.raw`const re = /import\(.*components\/events.*\)/`,
      "import { makeEventText } from './components/eventText'",
    ].join('\n')
    assert.ok(!importsModule(commented, VIEWKIT_PATH, EVENTS_PATH), '注释里的路径不算依赖')
    assert.ok(!importsModule("const q = /'/; // import { X } from './components/events'", VIEWKIT_PATH, EVENTS_PATH), '正则里的引号加注释不得造成假依赖')
    assert.ok(importsModule(commented, VIEWKIT_PATH, EVENT_TEXT_PATH), '剥注释后仍要识别真实依赖')
    assert.equal(moduleSpecifiers(commented, VIEWKIT_PATH).length, 1)
    const jsxOnly = "const view = <p>import { X } from './events'</p>"
    assert.ok(!importsModule(jsxOnly, callerInComponents, EVENTS_PATH), 'JSX 文本里的 import 字样不算依赖')
    assert.equal(moduleSpecifiers(jsxOnly, callerInComponents).length, 0)
  })

  test('definition guard covers declarations, assignments, destructuring, CommonJS and abstract class but ignores comments/strings/JSX text', () => {
    for (const variant of [
      'function makeEventText(t) { return {} }',
      'export function makeEventText(t) { return {} }',
      'export async function makeEventText(t) { return {} }',
      'const makeEventText = (t) => ({})',
      'export const makeEventText = (t) => ({})',
      'let makeEventText = (t) => ({})',
      'var makeEventText = function (t) { return {} }',
      'class makeEventText {}',
      'export abstract class makeEventText {}',
      'makeEventText = (t) => ({})',
      'exports.makeEventText = (t) => ({})',
      'module.exports.makeEventText = (t) => ({})',
      'module.exports = { makeEventText: (t) => ({}) }',
      'const { makeEventText } = makeMerge()',
      'let [makeEventText] = makeMerge()',
      'var { labelOf: makeEventText } = makeMerge()',
      '({ makeEventText } = makeMerge())',
    ]) {
      assert.ok(definesLocal(variant, ['makeEventText']), `定义形式必须被拦截: ${variant}`)
    }
    const commented = "// function makeEventText moved\n/* const makeEventText = (t) => ({}) */\nexport { makeEventText } from './eventText'"
    assert.ok(!definesLocal(commented, ['makeEventText']), '注释里的定义文字不得误杀')
    const inert = [
      "import { makeEventText } from './eventText'",
      "export { makeEventText } from './eventText'",
      "const text = 'function makeEventText(t) { return {} }'",
      "const tpl = `const makeEventText = (t) => ({})`",
      "const obj = { makeEventText: (t) => ({}) }",
    ].join('\n')
    assert.ok(!definesLocal(inert, ['makeEventText']), '字符串/模板/属性键/import 不得误判为本地定义')
    assert.ok(!definesLocal("const view = <p>function makeEventText() {}</p>", ['makeEventText'], EVENTS_PATH), 'JSX 文本里的代码字样不得误判')
  })

  test('eventLabel and eventAt keep their observable behavior', () => {
    const t = makeTranslate('en')
    const { eventLabel, eventAt } = makeEventText(t)
    const compact = { kind: 'compaction', count: 3, turn: 2, step: 4, fromTurn: 2, fromStep: 1 } as unknown as ContextEventRecord
    assert.equal(eventLabel(compact), 'Context compacted (summary replaced 3 messages)')
    assert.equal(eventAt(compact), 'Turn 2 · Step 1→4')
    const crossTurn = { kind: 'compaction', count: 1, turn: 51, step: 1, fromTurn: 50, fromStep: 8 } as unknown as ContextEventRecord
    assert.equal(eventAt(crossTurn), 'Turn 50 · Step 8 → Turn 51 · Step 1')
    const inFlight = { kind: 'compaction', count: 1 } as unknown as ContextEventRecord
    assert.equal(eventAt(inFlight), null)
    const inject = { kind: 'inject', form: 'context', name: 'notes', detail: 'v2', turn: 5, step: 2 } as unknown as ContextEventRecord
    assert.equal(eventLabel(inject), 'Context Injection · notes · v2')
    assert.equal(eventAt(inject), 'Turn 5 · Step 2')
    const skill = { kind: 'inject', form: 'context', sub: 'skill', name: 'review' } as unknown as ContextEventRecord
    assert.equal(eventLabel(skill), 'Skill injected (review)')
    const kit = makeViewKit(t)
    assert.equal(kit.eventLabel(inject), eventLabel(inject))
    assert.equal(kit.eventAt(compact), eventAt(compact))
  })
})

// 迁移自基线 tests/client/components/events.spec.ts:22-72（WP3 删除旧组件时丢失的 8 条
// 行为守卫）：只依赖幸存的 eventText 纯函数与真实词典，不依赖已删面板组件/样式。
function ev(over: Partial<ContextEventRecord> & { kind: ContextEventRecord['kind'] }): ContextEventRecord {
  return { seq: 1, time: 0, ...over }
}

describe('makeEventText.eventLabel', () => {
  const { eventLabel } = makeEventText(makeTranslate('en'))

  test('compaction counts the replaced messages (absent count folds to 0)', () => {
    assert.equal(eventLabel(ev({ kind: 'compaction', count: 3 })), 'Context compacted (summary replaced 3 messages)')
    assert.equal(eventLabel(ev({ kind: 'compaction' })), 'Context compacted (summary replaced 0 messages)')
  })

  test('prune has a fixed label', () => {
    assert.equal(eventLabel(ev({ kind: 'prune' })), 'Tool output pruned')
  })

  test('model switch interpolates from/to, ? for a missing side', () => {
    assert.equal(eventLabel(ev({ kind: 'model', from: 'a', to: 'b' })), 'Model switched: a → b')
    assert.equal(eventLabel(ev({ kind: 'model', from: 'a' })), 'Model switched: a → ?')
    assert.equal(eventLabel(ev({ kind: 'model', to: 'b' })), 'Model switched: ? → b')
  })

  test('mode labels resolve per name; a missing name resolves to the raw key', () => {
    assert.equal(eventLabel(ev({ kind: 'mode', name: 'plan.on' })), 'Plan mode on')
    assert.equal(eventLabel(ev({ kind: 'mode', name: 'plan.off' })), 'Plan mode off')
    assert.equal(eventLabel(ev({ kind: 'mode' })), 'ev.mode.?')
  })

  test('skill injects name the skill, ? when missing', () => {
    assert.equal(eventLabel(ev({ kind: 'inject', sub: 'skill', name: 'code-review' })), 'Skill injected (code-review)')
    assert.equal(eventLabel(ev({ kind: 'inject', sub: 'skill' })), 'Skill injected (?)')
  })

  test('plain injects label their form, then append name and detail', () => {
    assert.equal(eventLabel(ev({ kind: 'inject' })), 'Context Injection')
    assert.equal(eventLabel(ev({ kind: 'inject', form: 'notice' })), 'Notice')
    assert.equal(eventLabel(ev({ kind: 'inject', form: 'notice', name: 'hook' })), 'Notice · hook')
    assert.equal(eventLabel(ev({ kind: 'inject', detail: 'from the producer' })), 'Context Injection · from the producer')
    assert.equal(eventLabel(ev({ kind: 'inject', form: 'notice', name: 'hook', detail: 'd' })), 'Notice · hook · d')
  })
})

describe('makeEventText.eventAt', () => {
  const { eventAt } = makeEventText(makeTranslate('en'))

  test('boundary events label the gap: same-turn range, cross-turn range, single point', () => {
    assert.equal(eventAt(ev({ kind: 'compaction', turn: 2, step: 4, fromTurn: 2, fromStep: 3 })), 'Turn 2 · Step 3→4')
    assert.equal(eventAt(ev({ kind: 'prune', turn: 51, step: 1, fromTurn: 50, fromStep: 8 })), 'Turn 50 · Step 8 → Turn 51 · Step 1')
    assert.equal(eventAt(ev({ kind: 'compaction', turn: 2, step: 3 })), 'Turn 2 · Step 3')
    // A partial from-side falls back to the single point.
    assert.equal(eventAt(ev({ kind: 'compaction', turn: 2, step: 3, fromTurn: 2 })), 'Turn 2 · Step 3')
  })

  test('missing turn/step yields null; non-boundary kinds keep their single point', () => {
    assert.equal(eventAt(ev({ kind: 'compaction' })), null)
    assert.equal(eventAt(ev({ kind: 'prune', turn: 1 })), null)
    assert.equal(eventAt(ev({ kind: 'inject', turn: 1, step: 2 })), 'Turn 1 · Step 2')
    assert.equal(eventAt(ev({ kind: 'model' })), null)
  })
})

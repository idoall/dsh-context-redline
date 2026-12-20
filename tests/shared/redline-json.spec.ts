import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { findJsonObject, firstJsonObject } from '../../src/shared/redline-json'

describe('firstJsonObject: the tolerant answer reader for bridged models', () => {
  test('a plain object still parses', () => {
    assert.deepEqual(firstJsonObject('{"ok":true}'), { ok: true })
  })

  test('prose before and after, and a repeated object, still yields the first object', () => {
    const text = 'The user asks to output only {"ok":true}. Straightforward.{"ok":true}{"ok":true}'
    assert.deepEqual(firstJsonObject(text), { ok: true })
  })

  test('a markdown fence does not break it', () => {
    assert.deepEqual(firstJsonObject('```json\n{"verdict":"pass"}\n```'), { verdict: 'pass' })
  })

  test('braces and escaped quotes inside strings do not move the depth', () => {
    assert.deepEqual(
      firstJsonObject('note: {"why":"a } b { c \\"quoted\\"","n":1} tail'),
      { why: 'a } b { c "quoted"', n: 1 },
    )
  })

  test('a nested object is returned whole', () => {
    assert.deepEqual(firstJsonObject('x {"a":{"b":1}} y'), { a: { b: 1 } })
  })

  test('a stray invalid brace before the real object is skipped', () => {
    assert.deepEqual(firstJsonObject('{not json} then {"ok":true}'), { ok: true })
  })

  test('no object at all is null, never a fabricated value', () => {
    assert.equal(firstJsonObject('no json here'), null)
    assert.equal(firstJsonObject('[1,2,3]'), null)
    assert.equal(firstJsonObject('{"unterminated":'), null)
  })

  test('findJsonObject skips leading non-matching JSON snippets and picks the last matching verdict', () => {
    const reply = 'Read {"path":"src/a.ts","startLine":1} first. Example {"verdict":"fail","goal_hash":"old"}. Final: {"verdict":"pass","goal_hash":"hash-1"}'
    const picked = findJsonObject(
      reply,
      obj => typeof obj.verdict === 'string' && typeof obj.goal_hash === 'string',
    )
    assert.deepEqual(picked, { verdict: 'pass', goal_hash: 'hash-1' })
    // Negative: valid JSON objects that fail the predicate still return null.
    assert.equal(
      findJsonObject('{"path":"src/a.ts"} {"ok":true}', obj => typeof obj.verdict === 'string'),
      null,
    )
  })
})

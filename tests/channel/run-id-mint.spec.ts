/**
 * 运行身份的铸造规则（`docs/26` §十九，格子 G1–G10）。
 *
 * 这些用例只认**可观察的字符串**：形态、长度、是否等于某个已被占用的 id。
 * 期望值一律从需求表抄来，不从实现里推导 —— 一个能通过变异的断言才算守卫。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import {
  ASCII_RUN_ID,
  MAX_RUN_ID,
  SAFE_RUN_ID,
  buildRunId,
  defaultRunSuffix,
  isAcceptableNewRunId,
} from '../../src/host/goal-supervisor/run-id'
import { collectTakenRunIds } from '../../src/host/goal-supervisor/create'

/** 铸造出来的 id 的完整形态：日期 + ASCII 主题 + 4 位小写 base36。 */
const MINTED = /^[0-9]{8}-[a-z0-9-]+-[a-z0-9]{4}$/

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'redline-run-id-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一个可控的随机源：按顺序吐出给定的尾部，用完后重复最后一个。 */
function scriptedSuffix(tails: readonly string[]): () => string {
  let index = 0
  return () => {
    const tail = tails[Math.min(index, tails.length - 1)] ?? 'xxxx'
    index += 1
    return tail
  }
}

describe('run id minting (docs/26 G1–G5)', () => {
  test('G1 mints <date>-<topic>-<4 lowercase base36> and nothing else', () => {
    const id = buildRunId(new Date(2026, 11, 10), '目标:漂移/修复?', new Set(), scriptedSuffix(['a1b2']))
    assert.equal(id, '20261210-goal-drift-fix-a1b2')
    assert.match(id, MINTED)
    assert.ok(id.length <= MAX_RUN_ID, id)
    // 字母表严格：没有大写、没有下划线、没有非 ASCII。
    assert.match(id, /^[a-z0-9-]+$/)
  })

  test('G2 a long topic is cut to 36 so the whole id still fits in 50', () => {
    // ASCII 长主题：slug 会被截到 36，于是 8 + 1 + 36 + 1 + 4 = 50 恰好用满。
    const long = buildRunId(new Date(2026, 11, 10), 'complete 9gong ai brand logo site integration', new Set(), scriptedSuffix(['zz9z']))
    assert.equal(long.length, 50, long)
    assert.match(long, MINTED)
    assert.ok(long.endsWith('-zz9z'), long)

    const id = buildRunId(new Date(2026, 11, 10), '主题'.repeat(100), new Set(), scriptedSuffix(['zz9z']))
    assert.ok(id.length <= MAX_RUN_ID, `${id.length} / ${id}`)
    assert.ok(id.endsWith('-zz9z'), id)
    const slug = id.slice('20261210-'.length, id.length - '-zz9z'.length)
    assert.ok(slug.length <= 36, `slug=${slug} (${slug.length})`)
    assert.match(id, MINTED)
  })

  test('G3 a taken candidate is redrawn instead of returned', () => {
    const taken = new Set(['20261210-demo-aaaa'])
    const id = buildRunId(new Date(2026, 11, 10), 'demo', taken, scriptedSuffix(['aaaa', 'bbbb']))
    assert.equal(id, '20261210-demo-bbbb')
    assert.equal(taken.has(id), false)
  })

  test('G4 the taken set is compared case-insensitively', () => {
    // 磁盘上的老目录可能是大写；同一个卷上它就是同一个目录。
    const taken = new Set(['20261210-DEMO-AAAA'])
    const id = buildRunId(new Date(2026, 11, 10), 'demo', taken, scriptedSuffix(['aaaa', 'bbbb']))
    assert.equal(id, '20261210-demo-bbbb', '大写拼写必须也算被占用')
  })

  test('G5 an exhausted random source degrades to a timestamp tail, never to a taken id', () => {
    const taken = new Set(['20261210-demo-aaaa'])
    const id = buildRunId(new Date(2026, 11, 10), 'demo', taken, scriptedSuffix(['aaaa']))
    assert.notEqual(id, '20261210-demo-aaaa')
    assert.equal(taken.has(id), false)
    assert.match(id, MINTED)
    assert.ok(id.length <= MAX_RUN_ID, id)
  })

  test('G5b an unusable random source is not trusted as a tail', () => {
    const id = buildRunId(new Date(2026, 11, 10), 'demo', new Set(), scriptedSuffix(['A/B?']))
    assert.match(id, MINTED, id)
  })

  test('the production suffix is 4 lowercase base36 characters and really varies', () => {
    const seen = new Set<string>()
    for (let index = 0; index < 8; index += 1) {
      const tail = defaultRunSuffix()
      assert.match(tail, /^[a-z0-9]{4}$/, tail)
      seen.add(tail)
    }
    assert.ok(seen.size >= 2, 'a constant suffix would collide on every second run of the same topic')
  })
})

describe('manual run id validation (docs/26 G6–G8)', () => {
  test('G6 Windows reserved device names and trailing dot/space are refused', () => {
    for (const id of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9', '20261210-x.', '20261210-x ', ' 20261210-x']) {
      assert.equal(isAcceptableNewRunId(id), false, `${JSON.stringify(id)} must be refused`)
    }
    assert.equal(isAcceptableNewRunId('x'.repeat(MAX_RUN_ID + 1)), false)
    assert.equal(isAcceptableNewRunId(''), false)
  })

  test('G7 a reserved name only refuses the whole name, not a substring', () => {
    assert.equal(isAcceptableNewRunId('20261210-con-fix'), true)
    assert.equal(isAcceptableNewRunId('20261210-demo-a1b2'), true)
  })

  test('G8 the historical read gate is not tightened by the new minting rules', () => {
    // 重启前的老台账：中文、大写、结尾数字都真实存在过。
    const legacy = '20261201-按-docs-25-在本工作树内完成-T1-T5'
    assert.equal(SAFE_RUN_ID.test(legacy), true)
    assert.equal(ASCII_RUN_ID.test(legacy), false)
    // 新铸造的 id 永远同时满足两条门槛。
    const minted = buildRunId(new Date(2026, 11, 10), '修复登录', new Set(), scriptedSuffix(['a1b2']))
    assert.equal(SAFE_RUN_ID.test(minted), true)
    assert.equal(ASCII_RUN_ID.test(minted), true)
  })
})

describe('the taken set has six sources (docs/26 G9–G10)', () => {
  test('G9/G10 every layout contributes, and every entry is lowercased', async () => {
    const cwd = tempDir()
    const home = tempDir()
    const mk = (path: string): void => { mkdirSync(path, { recursive: true }) }
    mk(join(cwd, 'docs', 'guard', 'Legacy-One'))
    mk(join(cwd, '.guard', 'runs', 'Workspace-Two'))
    mk(join(cwd, '.guard', 'worktrees', 'Plugin-Three'))
    // DSH 原生池：工作树名就是 guard/<runId>。
    mk(join(cwd, '.agents', 'worktrees', 'guard', 'Native-Four'))
    // 宿主会再拼自己的前缀，所以同一轮运行也可能落在 dsh-guard/<runId>。
    mk(join(cwd, '.agents', 'worktrees', 'dsh-guard', 'Prefixed-Five'))
    mk(join(home, 'dsh-context-redline', 'runs', 'Plugin-Data-Six'))

    const taken = await collectTakenRunIds({ cwd, home, gitRepo: false })
    for (const id of ['legacy-one', 'workspace-two', 'plugin-three', 'native-four', 'prefixed-five', 'plugin-data-six']) {
      assert.equal(taken.has(id), true, `${id} must be taken; got ${[...taken].join(',')}`)
    }
    for (const id of taken) {
      assert.equal(id, id.toLowerCase(), `${id} must be stored lowercase`)
    }
  })

  test('G9b a missing pool is an empty set, never an error', async () => {
    const cwd = tempDir()
    const taken = await collectTakenRunIds({ cwd, home: null, gitRepo: false })
    assert.deepEqual([...taken], [])
  })
})

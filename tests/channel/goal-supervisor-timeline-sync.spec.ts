import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  SUPERVISOR_ROUND_OVERRIDE_CLOSE,
  SUPERVISOR_ROUND_OVERRIDE_OPEN,
  supervisorRoundOverrideText,
} from '../../src/host/goal-supervisor/attach'

/**
 * The round override became STATIC in v2.
 *
 * The old R1–R4 cases asserted a per-round text that rebuilt a `timeline_tasks`
 * sync hint from the live ledger (completed ids, open count, `done`/`active`
 * statuses). That behaviour was deleted together with the per-step state block:
 * a text that changes between rounds costs the whole prompt cache prefix, and the
 * navigation message already names the one task when the active task switches.
 *
 * What replaces it is the property that actually matters for a long run: the
 * same bytes on every call, and no copy of the task table inside them.
 */
describe('goal-supervisor round override is static (prefix cache)', () => {
  test('two calls return byte-identical text', () => {
    const first = supervisorRoundOverrideText()
    const second = supervisorRoundOverrideText()
    assert.equal(first, second)
    assert.equal(Buffer.byteLength(first, 'utf8'), Buffer.byteLength(second, 'utf8'))
  })

  test('carries the four rules a driven host round must not break', () => {
    const text = supervisorRoundOverrideText()
    // 1. the host's generic "call update_goal(complete)" does not apply here
    assert.match(text, /update_goal\(complete\)/)
    // 2. one task at a time: real code inside scope, evidence on disk, probes green
    assert.match(text, /只做当前任务/)
    assert.match(text, /探针退出 0/)
    // 3. acceptance is deterministic: the card hash and the probe exit codes are
    // what decide, and no completion-declaration section is asked for.
    assert.match(text, /插件自己判定/)
    assert.match(text, /冻结卡哈希/)
    assert.doesNotMatch(text, /## 完成声明/)
    // 4. no mid-run questions; write the blocker into the task record instead
    assert.match(text, /不要中途提问/)
    assert.match(text, /notes\.md/)
  })

  test('is wrapped in the override markers so the host round can be told apart', () => {
    const text = supervisorRoundOverrideText()
    assert.ok(text.startsWith(`${SUPERVISOR_ROUND_OVERRIDE_OPEN}\n`), text)
    assert.ok(text.endsWith(`\n${SUPERVISOR_ROUND_OVERRIDE_CLOSE}`), text)
  })

  test('does not copy the task table or the timeline hint into the prompt', () => {
    const text = supervisorRoundOverrideText()
    // No task id, no scope list, no completion state: those live on disk and in
    // the one navigation message, never in a per-round override.
    assert.doesNotMatch(text, /\bT\d+\b/, text)
    assert.doesNotMatch(text, /timeline_tasks/)
    assert.doesNotMatch(text, /已完成项/)
    assert.doesNotMatch(text, /全部已完成项/)
    // It says "only do the current task"; it never says WHICH task that is.
    assert.doesNotMatch(text, /当前任务：T\d/)
  })
})

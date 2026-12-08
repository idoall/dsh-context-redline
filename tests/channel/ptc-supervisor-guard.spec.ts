/**
 * DSH 0.2.3-alpha.4 PTC (Code Mode) and the L2 supervisor's tool guard.
 *
 * PTC registers exactly one directly callable entry, `run_code`; every
 * `tools.*` call inside the program goes back through the SAME
 * `ctx.tools.guard()` pipeline, this time with `parent: { token, environment }`.
 * The guard therefore has to tell the two shapes apart:
 *
 *   - R4: a PTC session's OUTER `run_code` (no `parent`) is admitted in
 *         `enforce` mode — the program is the only way it can work at all.
 *   - R5: nested `tools.bash` / `tools.terminal_open` / `tools.apply_patch` /
 *         out-of-scope `tools.write` / `tools.update_goal(complete)` stay
 *         denied with the same copy the native mode uses.
 *   - R6: a destructive git command written in the OUTER program text is denied
 *         in BOTH `observe` and `enforce`; commits and tags belong to the run.
 *   - R7: a non-PTC session's `run_code` keeps the pre-change denial.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { attachSupervisor } from '../../src/host/goal-supervisor/attach'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

type Check = (exec: Record<string, unknown>) => string | undefined

interface Guarded {
  readonly cwd: string
  readonly check: Check
}

/**
 * One enforced run attached to a session whose header carries `agentPreset`.
 *
 * `agentPreset` is read from `agent.session.header`, exactly what the host
 * publishes for a live session (no test-only flag decides PTC mode).
 */
async function guarded(options: {
  readonly preset: string
  readonly enforcement: 'enforce' | 'warn-only'
}): Promise<Guarded> {
  const cwd = await mkdtemp(join(tmpdir(), 'ptc-supervisor-guard-'))
  roots.push(cwd)
  await mkdir(join(cwd, 'src'), { recursive: true })
  const prepared = await prepareGuardRun(cwd, {
    goal: 'PTC 督导守卫',
    acceptance: '嵌套调用与 native 一致',
    discipline: '主会话只规划分派审查',
    tasks: 'T1 | 落盘 | 文件存在 | src/**',
    scopes: { T1: ['src/**'] },
    probes: [{ id: 'P1', taskId: 'T1', weight: 'light', spec: { kind: 'file_exists', path: 'src/a.ts' }, enabled: true }],
    enforcement: options.enforcement,
  })
  const agentCtx = {
    get(name: string) {
      if (name === 'tools') return { guard: () => () => {} }
      return undefined
    },
    on() {},
  }
  const agent = {
    id: `ptc-${options.enforcement}-${cwd.slice(-6)}`,
    session: { header: { cwd, agentPreset: options.preset } },
  }
  const attached = await attachSupervisor({
    ctx: { get: () => undefined } as never,
    agentCtx: agentCtx as never,
    agent: agent as never,
    runId: prepared.runId,
    cwd,
  })
  return { cwd, check: exec => attached.checkTool(exec) }
}

/** The inner-call shape DSH passes for a `tools.*` dispatch. */
const nested = (name: string, args: Record<string, unknown>): Record<string, unknown> => ({
  name,
  arguments: args,
  parent: { token: 'parent-token', environment: undefined },
})

describe('PTC supervisor guard: outer run_code (R4)', () => {
  test('R4: a non-git outer run_code is admitted in enforce mode', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.equal(check({
      name: 'run_code',
      arguments: { code: 'const text = await tools.read({ file_path: "src/a.ts" })\nreturn text' },
    }), undefined, 'the PTC program entry must be callable in enforce mode')

    assert.equal(check({
      name: 'run_code',
      arguments: { code: 'const st = await tools.bash({ command: "git status --short" })' },
    }), undefined, 'read-only git text is not destructive')
  })

  test('R4-negative: a non-PTC session keeps the shell denial for run_code', async () => {
    const { check } = await guarded({ preset: 'standard', enforcement: 'enforce' })
    assert.match(check({
      name: 'run_code',
      arguments: { code: 'return 1' },
    }) ?? '', /主会话不直接执行命令/)
  })
})

describe('PTC supervisor guard: nested tools.* (R5)', () => {
  test('R5: nested shell-shaped calls are still refused', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.match(check(nested('bash', { command: 'npm test' })) ?? '', /主会话不直接执行命令/)
    assert.match(check(nested('terminal_open', { cwd: '/tmp' })) ?? '', /主会话不直接执行命令/)
    assert.match(check(nested('terminal_send', { sessionId: 's', text: 'ls' })) ?? '', /主会话不直接执行命令/)
  })

  test('R5: nested apply_patch is still refused', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.match(check(nested('apply_patch', {
      input: '*** Begin Patch\n*** Add File: src/b.ts\n+export {}\n*** End Patch',
    })) ?? '', /apply_patch/)
  })

  test('R5: nested writes stay scope-checked', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.match(check(nested('write', { file_path: 'docs/outside.md' })) ?? '', /允许改动范围/)
    assert.equal(check(nested('write', { file_path: 'src/a.ts' })), undefined, 'an in-scope nested write must pass')
  })

  test('R5: nested update_goal(complete) is still refused', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.match(check(nested('update_goal', { action: 'complete' })) ?? '', /不能标记目标完成/)
  })

  test('R5: a nested subagent call keeps the dispatch rules', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    assert.equal(check(nested('subagent', { name: 'worker' })), undefined)
  })
})

describe('PTC supervisor guard: destructive git in program text (R6)', () => {
  const DESTRUCTIVE = [
    'await tools.bash({ command: "git commit -m wip" })',
    'await tools.bash({ command: "git push origin HEAD" })',
    'await tools.bash({ command: "git tag guard/x" })',
    'await tools.bash({ command: "git reset --hard HEAD~1" })',
  ]

  test('R6: warn-only (observe) mode refuses a program that carries a destructive git command', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'warn-only' })
    for (const code of DESTRUCTIVE) {
      const denial = check({ name: 'run_code', arguments: { code } })
      assert.ok(denial !== undefined, `warn-only must refuse: ${code}`)
      assert.match(denial, /提交与打标签由督导负责/)
    }
    assert.equal(check({ name: 'run_code', arguments: { code: 'await tools.bash({ command: "git diff" })' } }), undefined)
  })

  test('R6: enforce mode refuses the same program before admitting the entry', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    for (const code of DESTRUCTIVE) {
      const denial = check({ name: 'run_code', arguments: { code } })
      assert.ok(denial !== undefined, `enforce must refuse: ${code}`)
      assert.match(denial, /提交与打标签由督导负责/)
    }
  })

  test('R6: Node child_process array invocations are refused too', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    const programs = [
      "execFileSync('git', ['commit', '-m', 'wip'])",
      "spawnSync('git', ['push', 'origin', 'HEAD'])",
      "await (await import('node:child_process')).execFile('git', ['tag', 'guard/x'])",
      "const { execSync } = require('node:child_process'); execSync('git reset --hard HEAD~1')",
    ]
    for (const code of programs) {
      const denial = check({ name: 'run_code', arguments: { code } })
      assert.ok(denial !== undefined, `a Node-array git write must be refused: ${code}`)
      assert.match(denial, /提交与打标签由督导负责/)
    }
  })

  test('R6: a program that only writes documentation is not a git execution', async () => {
    const { check } = await guarded({ preset: 'ptc', enforcement: 'enforce' })
    const code = "await tools.write({ file_path: 'docs/notes.md', content: 'use exec to run git commit manually before merging' })"
    assert.equal(check({ name: 'run_code', arguments: { code } }), undefined,
      'documentation text must not trip the program-text git scan')
  })
})

describe('PTC supervisor guard: non-PTC regression (R7)', () => {
  test('R7: a standard session still cannot call run_code directly', async () => {
    const { check } = await guarded({ preset: 'standard', enforcement: 'enforce' })
    assert.match(check({ name: 'run_code', arguments: { code: 'return 42' } }) ?? '', /主会话不直接执行命令/)
  })

  test('R7: a non-PTC custom preset behaves like native enforcement', async () => {
    const { check } = await guarded({ preset: 'redline-custom', enforcement: 'enforce' })
    assert.match(check(nested('bash', { command: 'npm test' })) ?? '', /主会话不直接执行命令/)
    assert.match(check({ name: 'apply_patch', arguments: {} }) ?? '', /apply_patch/)
  })
})

/** 验收证据路径的回归：裸文件名 → 写域内那个文件，而不是仓库根目录的幻影。
 *
 * 真实事故（2026-12-11，run 20261211-9gong-ai-complete-refactor-module-5-fbr9 的 T1）：
 * 验收里 `app-shell.tsx 侧栏第一项为…` 指的是写域里的 `apps/web/app/app-shell.tsx`，
 * 旧判据却要求在仓库根目录产出 `app-shell.tsx`；根目录写它越界、不写又缺证据，
 * 三轮同样打回后被停顿熔断判成“原地打转”，T1 直接 BLOCKED。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { evidenceDirsOf, renderNavigation } from '../../src/host/goal-supervisor/anchor'
import { taskAcceptanceOf } from '../../src/host/goal-supervisor/loop'
import { GUARD_SCHEMA_VERSION, type GuardState, type GuardTask } from '../../src/host/goal-supervisor/schema'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const SCOPE = ['apps/web/app/app-shell.tsx', 'apps/web/app/styles.css']
const ACCEPTANCE = ['app-shell.tsx 侧栏第一项为「首页 → /」，pathname 等于 / 时该项带 aria-current=page']

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'accept-scope-'))
  roots.push(root)
  return root
}

function taskOf(overrides: Partial<GuardTask> = {}): GuardTask {
  return {
    id: 'T1', title: '左侧导航定稿', status: 'IN_PROGRESS', scope: SCOPE, dependsOn: [],
    acceptance: ACCEPTANCE, probes: [], requiredProbes: [], probeResults: {},
    evidence: [], attempts: [], scopeApprovedCount: 0, baselineDirty: {},
    ...overrides,
  }
}

function stateOf(task: GuardTask): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261211-t1',
    goal: 'g',
    acceptance: 'a',
    discipline: 'd',
    goalHash: 'hash',
    tasks: [task],
    activeTaskIds: [task.id],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  }
}

async function audit(cwd: string, task: GuardTask) {
  return await taskAcceptanceOf({
    cwd,
    runRoot: join(cwd, '.guard', 'runs', 'r1'),
    state: stateOf(task),
    task,
    probes: [],
    results: {},
    outsideScope: [],
    changed: ['apps/web/app/app-shell.tsx'],
  })
}

describe('acceptance evidence paths follow the task scope', () => {
  test('a bare name that IS the scoped file passes once that file exists', async () => {
    const cwd = await workspace()
    await mkdir(dirname(join(cwd, 'apps/web/app/app-shell.tsx')), { recursive: true })
    await writeFile(join(cwd, 'apps/web/app/app-shell.tsx'), 'export const shell = 1\n')
    const result = await audit(cwd, taskOf())
    assert.equal(result.passed, true, `real work must not be rejected as a missing root file: ${result.reason}`)
  })

  test('the same requirement still fails when the scoped file is empty or absent', async () => {
    const cwd = await workspace()
    const missing = await audit(cwd, taskOf())
    assert.equal(missing.passed, false, 'an empty scope still owes the named file')
    assert.deepEqual(missing.missing, ['app-shell.tsx'], 'the human-facing token is unchanged')

    await mkdir(dirname(join(cwd, 'apps/web/app/app-shell.tsx')), { recursive: true })
    await writeFile(join(cwd, 'apps/web/app/app-shell.tsx'), '   \n')
    const blank = await audit(cwd, taskOf())
    assert.equal(blank.passed, false, 'whitespace is not evidence')
  })

  test('navigation no longer sends the child to the repository root for a scoped reference', () => {
    const task = taskOf()
    assert.deepEqual(evidenceDirsOf(task), [], 'a scoped reference owns no evidence directory')
    const text = renderNavigation(stateOf(task), 'switch')
    assert.doesNotMatch(text, /仓库根目录/, text)
    assert.match(text, /验收没有点名任何文件/)
  })
})

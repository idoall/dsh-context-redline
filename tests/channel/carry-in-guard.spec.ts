// F2 + F3 · 引入的「发车前就确定」那一半
//
// 为什么这些断言值得写（2026-12-09 的真实发车失败）：
//   · F2 —— 来源在「人确认这张卡」之后被改过时，落地必须整批拒绝：否则工作树里
//     出现的是谁都没看过的那份内容；
//   · F3a —— 一条注定被拒的引入不该先花掉一个检出（实测 752 MB）和一次依赖预热，
//     所以判定要在建树之前做，且用的是与自检 CLI / 卡片预检同一份结论；
//   · F3b —— 本次刚建、零改动的检出在失败时要回收；资格由宿主复核，拿不到「删错」
//     的机会，回收不了就写明位置让人自己处理。

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, test } from 'vitest'
import { carryInDigestsOf } from '../../src/host/card-lint'
import { carryInLandingOf } from '../../src/host/card-lint'
import { landCarryIn, readCarryInPlan, writeCarryInPlan } from '../../src/host/goal-supervisor/carry-in'
import { carryInLandingRefusalOf, prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { recycleCreatedWorktreeOf } from '../../src/host/redline-session-control'
import type { DshWorktreeServiceFace } from '../../src/host/dsh-worktree'

const run = promisify(execFile) as unknown as (file: string, args: readonly string[], options: { cwd: string }) => Promise<{ stdout: string }>
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function gitRepo(): Promise<string> {
  const root = await tempRoot('carry-guard-repo-')
  await run('git', ['init', '--quiet'], { cwd: root })
  await run('git', ['config', 'user.email', 'spec@example.com'], { cwd: root })
  await run('git', ['config', 'user.name', 'spec'], { cwd: root })
  await writeFile(join(root, 'README.md'), 'base\n', 'utf8')
  await run('git', ['add', '--', 'README.md'], { cwd: root })
  await run('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base'], { cwd: root })
  return root
}

describe('F2 · 计划里锁住的来源指纹，落地时必须仍然成立', () => {
  test('来源在计划之后被改动 → 整批拒绝，一个字节都不落地', async () => {
    const repo = await gitRepo()
    const source = await tempRoot('carry-guard-src-')
    const from = join(source, 'carried.mjs')
    await writeFile(from, 'v1\n', 'utf8')
    const ledger = await tempRoot('carry-guard-ledger-')
    await writeCarryInPlan(ledger, [{ taskId: 'T1', from, path: 'scripts/carried.mjs' }])

    const plan = await readCarryInPlan(ledger)
    assert.ok(plan !== null)
    assert.match(String(plan.entries[0]?.sha256), /^[0-9a-f]{64}$/, '计划必须记下来源的指纹')

    // 人在确认之后又改了来源：落地只认计划里的那份。
    await writeFile(from, 'v2\n', 'utf8')
    const runCwd = await tempRoot('carry-guard-run-')
    await assert.rejects(
      () => landCarryIn({ runCwd, ledgerRoot: ledger, entries: plan.entries }),
      /在计划之后被改动过/,
    )
    // 零写入：落点根本不存在。
    await assert.rejects(() => readFile(join(runCwd, 'scripts/carried.mjs')), /ENOENT/)
    void repo
  })

  test('来源没变 → 照常落地，台账记的指纹与写进去的字节一致', async () => {
    const source = await tempRoot('carry-guard-src2-')
    const from = join(source, 'carried.mjs')
    await writeFile(from, 'stable\n', 'utf8')
    const ledger = await tempRoot('carry-guard-ledger2-')
    await writeCarryInPlan(ledger, [{ taskId: 'T1', from, path: 'scripts/carried.mjs' }])
    const plan = await readCarryInPlan(ledger)
    assert.ok(plan !== null)
    const runCwd = await tempRoot('carry-guard-run2-')
    await mkdir(join(runCwd, 'scripts'), { recursive: true })
    const landed = await landCarryIn({ runCwd, ledgerRoot: ledger, entries: plan.entries })
    assert.deepEqual(landed.landed, ['scripts/carried.mjs'])
    assert.equal(await readFile(join(runCwd, 'scripts/carried.mjs'), 'utf8'), 'stable\n')
  })
})

describe('F3a · 引入落点在建树之前就判（不花一个检出）', () => {
  test('落点已在基线且内容不同 → 发车前拒绝并点名落点', async () => {
    const repo = await gitRepo()
    await mkdir(join(repo, 'apps/web/scripts'), { recursive: true })
    await writeFile(join(repo, 'apps/web/scripts/verify-web.mjs'), 'baseline\n', 'utf8')
    await run('git', ['add', '--', 'apps/web/scripts/verify-web.mjs'], { cwd: repo })
    await run('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'tracked'], { cwd: repo })

    const source = await tempRoot('carry-guard-src3-')
    const from = join(source, 'verify-web.mjs')
    await writeFile(from, 'carried\n', 'utf8')
    const home = await tempRoot('carry-guard-home-')

    const prepared = await prepareGuardRun(repo, {
      goal: '把引入接通',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      carryIn: [{ taskId: 'T1', from, path: 'apps/web/scripts/verify-web.mjs' }],
    })
    const refusal = await carryInLandingRefusalOf({ sourceCwd: repo, runId: prepared.runId, home })
    assert.ok(refusal !== null, '冲突必须在建树之前被拒绝')
    assert.ok(refusal.includes('apps/web/scripts/verify-web.mjs'), refusal)
    assert.ok(refusal.includes('已存在且内容不同'), refusal)
  })

  test('落点不在基线 → 放行（反例：不能靠恒拒来「通过」）', async () => {
    const repo = await gitRepo()
    const source = await tempRoot('carry-guard-src4-')
    const from = join(source, 'fresh.mjs')
    await writeFile(from, 'brand new\n', 'utf8')
    const home = await tempRoot('carry-guard-home2-')
    const prepared = await prepareGuardRun(repo, {
      goal: '把引入接通',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      carryIn: [{ taskId: 'T1', from, path: 'apps/web/scripts/fresh.mjs' }],
    })
    assert.equal(await carryInLandingRefusalOf({ sourceCwd: repo, runId: prepared.runId, home }), null)
  })
})

describe('F3b · 失败时只回收「本次新建、零改动」的检出', () => {
  const created = {
    path: '/tmp/pool/guard-run-1',
    branch: 'guard/run-1',
    baseCommit: 'a'.repeat(40),
    repositoryRoot: '/tmp/repo',
  }

  test('宿主没有回收能力 → 不删，回答 false', async () => {
    const face = {} as DshWorktreeServiceFace
    assert.equal(await recycleCreatedWorktreeOf(face, created), false)
  })

  test('宿主有回收能力 → 原样传回检出身份，由宿主自己复核资格', async () => {
    const seen: unknown[] = []
    const face = {
      async create() { throw new Error('unused') },
      async removeCheckout(request: unknown, _signal: unknown, admit: () => boolean) {
        seen.push({ request, admitted: admit() })
        return true
      },
    } as unknown as DshWorktreeServiceFace
    assert.equal(await recycleCreatedWorktreeOf(face, created), true)
    assert.deepEqual(seen, [{
      request: { path: created.path, branch: created.branch, baseCommit: created.baseCommit, repositoryRoot: created.repositoryRoot },
      admitted: true,
    }])
  })
})

// ── F32 · 基线引用与卷的大小写语义 ─────────────────────────────────────────
//
// 这两条都是「预检看的那棵树」与「发车检出的那棵树」对不对得上的问题：
//   · `worktreeFrom` 选了别的分支时，检出的是**那个分支**，拿 HEAD 去问就是问错对象；
//   · `git rev-parse <ref>:<路径>` 严格区分大小写，而运行目录所在的卷可能不区分 ——
//     精确查找会静默落空（退出码 1、stderr 为空），被读成「基线里没有」。

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'spec',
  GIT_AUTHOR_EMAIL: 'spec@example.com',
  GIT_COMMITTER_NAME: 'spec',
  GIT_COMMITTER_EMAIL: 'spec@example.com',
}

/** 同步跑一条 git：需要 `input`（造树对象）时只能走同步版本。 */
function gitSync(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
    env: { ...process.env, ...GIT_IDENTITY },
  })
}

/** 当前分支名（`git init` 的默认分支随配置而变，不写死 main/master）。 */
function currentBranchOf(repo: string): string {
  return gitSync(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
}

/** 在 `branch` 上写一个文件并提交（分支不存在时从当前 HEAD 建）。 */
async function commitOn(repo: string, branch: string, path: string, content: string): Promise<void> {
  const exists = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
    .then(() => true, () => false)
  gitSync(repo, exists ? ['checkout', '-q', branch] : ['checkout', '-q', '-B', branch])
  await mkdir(join(repo, path, '..'), { recursive: true })
  await writeFile(join(repo, path), content, 'utf8')
  gitSync(repo, ['add', '--', path])
  gitSync(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `${branch}:${path}`])
}

describe('F32 · 基线引用：判的必须是真正要检出的那棵树', () => {
  test('baseRef 指向别的分支时按那个分支判（HEAD 里没有该文件 → 分支里有且冲突）', async () => {
    const repo = await gitRepo()
    const base = currentBranchOf(repo)
    // 基线分支 `release` 里已有这个文件，内容与来源不同。
    await commitOn(repo, 'release', 'apps/web/scripts/verify-web.mjs', 'release-version\n')
    gitSync(repo, ['checkout', '-q', base])
    const source = await tempRoot('carry-f32-src-')
    const from = join(source, 'verify-web.mjs')
    await writeFile(from, 'carried\n', 'utf8')

    // HEAD 里没有这个路径：不看 baseRef 的实现会判成「发车后引入」。
    const onHead = await carryInLandingOf({ baseCwd: repo, path: 'apps/web/scripts/verify-web.mjs', from })
    assert.equal(onHead.kind, 'absent', JSON.stringify(onHead))

    const onRelease = await carryInLandingOf({
      baseCwd: repo,
      path: 'apps/web/scripts/verify-web.mjs',
      from,
      baseRef: 'release',
    })
    assert.equal(onRelease.kind, 'conflict', JSON.stringify(onRelease))
  })

  test('大小写不同：卷不敏感 → 冲突并点名基线真实拼写；卷敏感 → 当作不存在', async () => {
    const repo = await gitRepo()
    const base = currentBranchOf(repo)
    await commitOn(repo, base, 'scripts/Verify-Web.mjs', 'baseline\n')
    const source = await tempRoot('carry-f32-case-')
    const from = join(source, 'verify-web.mjs')
    await writeFile(from, 'carried\n', 'utf8')

    const insensitive = await carryInLandingOf({
      baseCwd: repo,
      path: 'scripts/verify-web.mjs',
      from,
      caseInsensitive: true,
    })
    assert.equal(insensitive.kind, 'conflict', JSON.stringify(insensitive))
    assert.equal(insensitive.kind === 'conflict' ? insensitive.baselinePath : undefined, 'scripts/Verify-Web.mjs')

    // 反例：大小写敏感的卷上这是两个不同的文件，落点确实还不存在。
    const sensitive = await carryInLandingOf({
      baseCwd: repo,
      path: 'scripts/verify-web.mjs',
      from,
      caseInsensitive: false,
    })
    assert.equal(sensitive.kind, 'absent', JSON.stringify(sensitive))
  })

  test('基线里两条只差大小写的条目 → 无法确定，不冒充任何结论', async () => {
    const repo = await gitRepo()
    // 大小写不敏感的卷上没法把两条同时检出，所以直接造一个树对象：
    // git 允许树里同时存在 `A.mjs` 与 `a.mjs`（只有工作区检出会撞车）。
    const blobA = gitSync(repo, ['hash-object', '-w', '--stdin'], 'a\n').trim()
    const blobB = gitSync(repo, ['hash-object', '-w', '--stdin'], 'b\n').trim()
    const tree = gitSync(repo, ['mktree', '-z'], `100644 blob ${blobA}\tA.mjs\u0000100644 blob ${blobB}\ta.mjs\u0000`).trim()
    const commit = gitSync(repo, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'twins']).trim()
    gitSync(repo, ['update-ref', 'refs/heads/twins', commit])

    const source = await tempRoot('carry-f32-twins-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'a\n', 'utf8')
    // 落点必须是**精确拼写不存在**的那一个：`a.mjs` 能精确命中，就轮不到按卷语义找，
    // 而「有两条只差大小写的候选」正是精确落空之后的困境。
    const landing = await carryInLandingOf({ baseCwd: repo, path: 'A.MJS', from, baseRef: 'twins', caseInsensitive: true })
    assert.equal(landing.kind, 'unknown', JSON.stringify(landing))
    assert.ok(landing.kind === 'unknown' && landing.detail.includes('多条只差大小写'), JSON.stringify(landing))
    // 反例：卷区分大小写时 `A.MJS` 只是又一个还不存在的路径。
    const sensitive = await carryInLandingOf({ baseCwd: repo, path: 'A.MJS', from, baseRef: 'twins', caseInsensitive: false })
    assert.equal(sensitive.kind, 'absent', JSON.stringify(sensitive))
  })

  test('基线里的上级是文件 → 无法确定，不冒充「不存在」', async () => {
    const repo = await gitRepo()
    const base = currentBranchOf(repo)
    await commitOn(repo, base, 'scripts/blocker.mjs', 'x\n')
    const source = await tempRoot('carry-f32-parent-')
    const from = join(source, 'deep.mjs')
    await writeFile(from, 'y\n', 'utf8')
    const landing = await carryInLandingOf({
      baseCwd: repo,
      path: 'scripts/blocker.mjs/deep.mjs',
      from,
      caseInsensitive: true,
    })
    assert.equal(landing.kind, 'unknown', JSON.stringify(landing))
  })

  test('不安全的基线引用 → 无法确定，且绝不退回 HEAD 假装问过了', async () => {
    const repo = await gitRepo()
    const base = currentBranchOf(repo)
    // HEAD 里确实有这个文件且内容不同：退回 HEAD 会得到一个「冲突」，
    // 而正确的回答是「这个引用不能拿去问」。
    await commitOn(repo, base, 'scripts/x.mjs', 'baseline\n')
    const source = await tempRoot('carry-f32-unsafe-')
    const from = join(source, 'x.mjs')
    await writeFile(from, 'carried\n', 'utf8')
    for (const baseRef of ['a..b', '--upload-pack=touch /tmp/x', 'x.lock/y']) {
      const landing = await carryInLandingOf({ baseCwd: repo, path: 'scripts/x.mjs', from, baseRef })
      assert.equal(landing.kind, 'unknown', `${baseRef}: ${JSON.stringify(landing)}`)
    }
    // 空串是「没给」：等价于缺省 HEAD，照常判冲突。
    const empty = await carryInLandingOf({ baseCwd: repo, path: 'scripts/x.mjs', from, baseRef: '' })
    assert.equal(empty.kind, 'conflict', JSON.stringify(empty))
  })
})

// ── F33 · 预检指纹：人确认之后来源不能再变 ────────────────────────────────
//
// 预检算哈希是**读**，所以指纹只进回答、不落盘，预检仍然零副作用。发车那一步把它
// 带回来，用它在**任何写盘之前**证明「来源还是人看过的那份」。

describe('F33 · 预检指纹交给发车，在建树之前校验', () => {
  test('carryInDigestsOf 给出 64 位指纹；读不出来的来源被跳过（不重复报同一个错）', async () => {
    const source = await tempRoot('carry-f33-digest-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'payload\n', 'utf8')
    const digests = await carryInDigestsOf([
      { id: 'T1', scope: ['scripts/'], carryIn: [{ from, path: 'scripts/a.mjs' }] },
      { id: 'T2', scope: ['scripts/'], carryIn: [{ from: join(source, 'missing.mjs'), path: 'scripts/b.mjs' }] },
    ])
    assert.equal(digests.length, 1, JSON.stringify(digests))
    assert.equal(digests[0]?.taskId, 'T1')
    assert.equal(digests[0]?.path, 'scripts/a.mjs')
    assert.match(String(digests[0]?.sha256), /^[0-9a-f]{64}$/)
  })

  test('来源在预检之后被改动 → prepareGuardRun 在写台账之前就拒绝', async () => {
    const repo = await gitRepo()
    const source = await tempRoot('carry-f33-stale-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'preflighted\n', 'utf8')
    const [digest] = await carryInDigestsOf([{ id: 'T1', scope: ['scripts/'], carryIn: [{ from, path: 'scripts/a.mjs' }] }])
    assert.ok(digest !== undefined)
    // 人在预检之后又改了来源。
    await writeFile(from, 'edited-after-preflight\n', 'utf8')
    const home = await tempRoot('carry-f33-stale-home-')
    await assert.rejects(
      () => prepareGuardRun(repo, {
        goal: '把引入接通',
        acceptance: '所有任务 DONE',
        discipline: '主会话只规划/分派/审查',
        tasks: 'T1 | 落盘 | 文件存在',
        worktree: true,
        worktreeMode: 'dsh',
        dshHome: home,
        carryIn: [{ taskId: 'T1', from, path: 'scripts/a.mjs', sha256: digest.sha256 }],
      }),
      /在预检之后被改动过/,
    )
    // 零写入：运行目录根本没建出来。
    assert.equal(existsSync(join(home, 'dsh-context-redline', 'runs')), false, '被拒的发车不得留下运行目录')
  })

  test('指纹一致 → 台账记下了这份指纹（发车能带着它进落地）', async () => {
    const repo = await gitRepo()
    const source = await tempRoot('carry-f33-ok-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'payload\n', 'utf8')
    const [digest] = await carryInDigestsOf([{ id: 'T1', scope: ['scripts/'], carryIn: [{ from, path: 'scripts/a.mjs' }] }])
    assert.ok(digest !== undefined)
    const home = await tempRoot('carry-f33-ok-home-')
    const prepared = await prepareGuardRun(repo, {
      goal: '把引入接通',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      carryIn: [{ taskId: 'T1', from, path: 'scripts/a.mjs', sha256: digest.sha256 }],
    })
    const plan = await readCarryInPlan(prepared.root)
    assert.ok(plan !== null)
    assert.equal(plan.entries[0]?.sha256, digest.sha256)
  })

test('写计划时优先记录调用方给的指纹，而不是重算的此刻值', async () => {
    const source = await tempRoot('carry-f33-prefer-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'current-bytes\n', 'utf8')
    const ledger = await tempRoot('carry-f33-prefer-ledger-')
    // 一个人为的指纹：只有「优先用传入值」的实现才会把它写进台账。
    const given = 'a'.repeat(64)
    await writeCarryInPlan(ledger, [{ taskId: 'T1', from, path: 'scripts/a.mjs', sha256: given }])
    const plan = await readCarryInPlan(ledger)
    assert.ok(plan !== null)
    assert.equal(plan.entries[0]?.sha256, given)
  })

  test('没有指纹的老载荷 → 照旧发车，由写计划那一刻锁定（历史行为逐字不变）', async () => {
    const repo = await gitRepo()
    const source = await tempRoot('carry-f33-legacy-')
    const from = join(source, 'a.mjs')
    await writeFile(from, 'payload\n', 'utf8')
    const home = await tempRoot('carry-f33-legacy-home-')
    const prepared = await prepareGuardRun(repo, {
      goal: '把引入接通',
      acceptance: '所有任务 DONE',
      discipline: '主会话只规划/分派/审查',
      tasks: 'T1 | 落盘 | 文件存在',
      worktree: true,
      worktreeMode: 'dsh',
      dshHome: home,
      carryIn: [{ taskId: 'T1', from, path: 'scripts/a.mjs' }],
    })
    const plan = await readCarryInPlan(prepared.root)
    assert.ok(plan !== null)
    assert.match(String(plan.entries[0]?.sha256), /^[0-9a-f]{64}$/)
  })
})

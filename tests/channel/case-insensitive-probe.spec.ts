/**
 * F26（第七轮）/ F27（第八轮）：大小写语义必须**在运行目录上只读探出来**，而不是按平台猜。
 *
 * 为什么要这一批用例：`process.platform === 'darwin'` 并不等于「这个卷忽略大小写」。
 * macOS 上可以挂大小写敏感的 APFS 卷，Linux 上可以挂大小写不敏感的 exFAT/NTFS/
 * 网络盘。按平台猜，前者会多拦一张本来能跑的卡，后者会漏判并静默覆盖一个文件。
 *
 * 期望值从**需求判定表**来，不从实现来：
 *   · 可移植正确性：把 `Alpha.txt` 写进临时目录，然后独立地问一句「`alpha.txt`
 *     解析到的是不是同一个 `dev + ino`」。这个问题的答案在 APFS 与 Linux 上都成立，
 *     和探测算法无关。探测结论必须与它一致。
 *   · 注入桩覆盖每一条证据分支：同一个 inode → 不敏感；翻转拼写 `ENOENT` → 敏感；
 *     `ino` 为 0 时数名字清单；没有任何可探测条目 → 明确标成 `platform-default`。
 *   · F27：**原条目不存在**、**符号链接**（含断软链）都不是证据，跳过该候选；全部候选
 *     都判不出来才是 `platform-default`，绝不伪造 `{ caseInsensitive: false, source: 'probed' }`。
 *   · 只读：探测前后目录内容逐项相同（一个文件都不许落地）。
 *   · F28（第九轮）：判据一个字没改，补的是**守卫** —— 第 6 步 `realpath` 以前从没被
 *     执行到（两条用例把它走到）、`ino === 0` 那条以前只断言值（现在断言第 5 步真的
 *     跑过）、目录流迭代中途读失败以前会向外 reject（现在必须降级）。
 */
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, test } from 'vitest'
import {
  caseInsensitiveFileSystemAt,
  platformCaseInsensitiveDefault,
  type CaseProbeDeps,
} from '../../src/host/card-lint'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** 只翻 ASCII 字母（与探测算法无关：这是用例自己的最小工具）。 */
function flip(name: string): string {
  return name.replace(/[A-Za-z]/g, letter =>
    (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()))
}

/**
 * 独立事实：`dir` 里的 `name` 与它的翻转拼写是不是同一个文件。
 *
 * 判据是需求里写的那个：翻转拼写 `lstat` 得到同一个 `dev + ino`。它只问「磁盘怎么
 * 答」，完全绕开探测算法（不碰 list/flip/realpath 那套流程）。
 */
async function sameFileFact(dir: string, name: string): Promise<boolean> {
  const original = await lstat(join(dir, name))
  const flipped = await lstat(join(dir, flip(name))).catch(() => null)
  if (flipped === null) return false
  return flipped.dev === original.dev && flipped.ino === original.ino
}

describe('F26 · 探测结论必须与磁盘事实一致（可移植）', () => {
  test('目录里有一个含字母的文件：结论 === 翻转拼写是否解析到同一个 dev+ino', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'case-probe-'))
    roots.push(dir)
    await writeFile(join(dir, 'Alpha.txt'), 'x\n', 'utf8')

    const expected = await sameFileFact(dir, 'Alpha.txt')
    const answer = await caseInsensitiveFileSystemAt(dir)
    assert.equal(answer.caseInsensitive, expected)
    // 探出来了就必须标明来源是探测，不能与兜底混为一谈。
    assert.equal(answer.source, 'probed')
  })

  test('空目录：退一步用运行目录自己的名字探测，结论同样等于磁盘事实', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'case-empty-'))
    roots.push(dir)
    // 空目录：没有任何条目可探，只能问「父目录里它自己的名字」。
    assert.deepEqual(await readdir(dir), [])

    const name = dir.slice(dir.lastIndexOf('/') + 1)
    const expected = await sameFileFact(dirname(dir), name)
    const answer = await caseInsensitiveFileSystemAt(dir)
    assert.equal(answer.caseInsensitive, expected)
    assert.equal(answer.source, 'probed')
  })

  test('探测是只读的：判完目录里一个文件都没多、也没少', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'case-ro-'))
    roots.push(dir)
    await writeFile(join(dir, 'Alpha.txt'), 'x\n', 'utf8')
    await mkdir(join(dir, 'sub'), { recursive: true })
    const before = (await readdir(dir)).sort()
    await caseInsensitiveFileSystemAt(dir)
    assert.deepEqual((await readdir(dir)).sort(), before)
  })
})

// ── 注入桩：每一条证据分支各自的结论 ────────────────────────────────────────
//
// 桩只替换 `opendir` / `lstat` / `realpath` 三个调用，算法本身照跑。这样在 APFS 与
// Linux 上都能证明「某一条证据被判成什么」，而不必依赖本机是哪一种卷。

/** 桩给出的 `lstat` 答案：`dev`/`ino`（`symlink: true` 表示这一条自身是软链），或一个 `code`。 */
type StubStat =
  | { readonly dev: number; readonly ino: number; readonly symlink?: boolean }
  | { readonly code: string }

interface StubOptions {
  /** 目录里有哪些条目（`opendir` 的答案）。 */
  readonly entries: readonly string[]
  /** `realpath` 的答案：路径 → 真实路径，或一个 `code` 表示报错。 */
  readonly realpath: (path: string) => string | { readonly code: string }
  /** `lstat` 的答案：路径 → dev/ino（可标软链），或一个 `code` 表示报错。 */
  readonly lstat: (path: string) => StubStat
  /** 目录里的条目清单被读过几次（用来证明某些分支根本不碰它）。 */
  readonly opened?: { count: number }
  /** 让 `opendir` 整体报错：模拟「运行目录不存在 / 读不动」。 */
  readonly opendirCode?: string
  /**
   * 第 N 次 `opendir`（从 0 起）的失败码。
   *
   * 为什么需要「按次数」而不是整体开关：要走到第 6 步，**第 1 次** `opendir`（喂条目）
   * 必须成功，而**第 2 次**（第 5 步数名字清单）必须失败 —— 否则第 5 步总会先给出
   * 结论，第 6 步永远执行不到，针对它的用例就成了装饰。
   */
  readonly opendirCodeAt?: readonly (string | undefined)[]
  /**
   * 第 N 次 `handle.read()`（从 0 起、跨目录流累计）的失败码。
   *
   * 用来模拟网络盘断连 / 并发删目录：目录打开成功不等于读得动，迭代中途也可能报
   * `EIO`/`ENOENT`，那时探测必须降级成 `platform-default` 而不是往外抛。
   */
  readonly readCodeAt?: readonly (string | undefined)[]
  /** 每次 `close()` 做什么（用来证明关闭真的被 `await` 了）。 */
  readonly close?: () => void | Promise<void>
  /** 记录被问过的路径：证明某个候选**真的**被探测过（而不是被跳过）。 */
  readonly seen?: string[]
}

function stubDeps(options: StubOptions): CaseProbeDeps {
  let opendirCalls = 0
  let readCalls = 0
  return {
    opendir: async () => {
      const code = options.opendirCodeAt?.[opendirCalls] ?? options.opendirCode
      opendirCalls += 1
      if (code !== undefined) {
        throw Object.assign(new Error(code), { code })
      }
      if (options.opened !== undefined) options.opened.count += 1
      const names = [...options.entries]
      let cursor = 0
      return {
        read: async () => {
          const readCode = options.readCodeAt?.[readCalls]
          readCalls += 1
          if (readCode !== undefined) {
            throw Object.assign(new Error(readCode), { code: readCode })
          }
          return cursor < names.length ? { name: names[cursor++] ?? '' } : null
        },
        close: async () => await options.close?.(),
      }
    },
    lstat: async (path) => {
      options.seen?.push(path)
      const answer = options.lstat(path)
      if ('code' in answer) throw Object.assign(new Error(answer.code), { code: answer.code })
      return {
        dev: answer.dev,
        ino: answer.ino,
        isSymbolicLink: () => answer.symlink === true,
      }
    },
    realpath: async (path) => {
      options.seen?.push(`realpath:${path}`)
      const answer = options.realpath(path)
      if (typeof answer === 'string') return answer
      throw Object.assign(new Error(answer.code), { code: answer.code })
    },
  }
}

const STUB_ROOT = '/probe/root'
const FLIPPED = join(STUB_ROOT, 'aLPHA.TXT')

describe('F26 · 注入桩覆盖每一条证据分支', () => {
  test('realpath 各自回显（不规范化拼写的实现）→ 靠 inode 判成不敏感', async () => {
    // 有些实现（本机实测 `realpathSync` 就是这样）把「你给的拼写」原样回显：
    // 同一个 inode 的两个写法返回两个不同的串。此时唯一可靠的证据是 inode。
    // 若把「两条串不等」当敏感，这一条就会在本机判成「敏感」—— 静默覆盖的开端。
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 42 }),
    }))
    assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
  })

  test('翻转拼写 ENOENT → 敏感', async () => {
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      realpath: path => (path === FLIPPED ? { code: 'ENOENT' } : path),
      lstat: path => (path === FLIPPED ? { code: 'ENOENT' } : { dev: 7, ino: 42 }),
    }))
    assert.deepEqual(answer, { caseInsensitive: false, source: 'probed' })
  })

  test('ino 为 0 时绝不退回 inode 比较：`0 === 0` 不是「同一个文件」', async () => {
    // 这条是第八轮的关键：网络/容器文件系统会把每条路径的 ino 都报成 0，
    // `0 === 0` 会被 naive 实现读成「同一个文件」，从而在大小写敏感的卷上漏判。
    // 这里让两种拼写都存在、`ino` 全是 0、`realpath` 也还报 ENOENT（有些实现就是
    // 不一致），唯一的真事实是目录里只有**一条**名字 —— 结论只能来自那份清单。
    //
    // 期望值本身**抓不住**这条守卫：`0 === 0` 给出的也是 `true`，只看值的话删掉
    // `ino !== 0` 这条照样绿（F28b：那正是它上一版沦为装饰的原因）。真正的守卫是
    // 「第 5 步真的跑了」这个副作用 —— 目录流必须被打开**两次**：第 1 次喂条目，
    // 第 2 次数名字清单。删掉守卫后第 4 步就带着 `0 === 0` 提前返回，只剩 1 次。
    const opened = { count: 0 }
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      opened,
      realpath: path => (path === FLIPPED ? { code: 'ENOENT' } : path),
      lstat: () => ({ dev: 7, ino: 0 }),
    }))
    assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
    assert.ok(
      opened.count >= 2,
      `第 5 步的目录清单必须真的被打开过（现存 ${opened.count} 次）：`
        + '只打开过 1 次说明 inode 比较接了活，`0 === 0` 被当成了证据',
    )
  })

  test('ino 为 0 且两种拼写都解析得动：用目录里的名字清单裁决', async () => {
    const oneTwin = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 0 }),
    }))
    assert.deepEqual(oneTwin, { caseInsensitive: true, source: 'probed' })

    const twoTwins = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt', 'aLPHA.TXT'],
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 0 }),
    }))
    assert.deepEqual(twoTwins, { caseInsensitive: false, source: 'probed' })
  })

  test('没有任何可探测条目 → 明确标成 platform-default，等于平台兜底值', async () => {
    const opened = { count: 0 }
    // 桩对**任何**名字都会给出「同一个文件」的结论（realpath 回显、按名字清单也能
    // 匹配到自己）。真正的实现必须一个都不问：中文名、纯数字名不能当证据。
    // 这条因此同时守住「跳过不含 ASCII 字母的名字」—— 少了这个过滤，「交接卡」的
    // 翻转拼写就是它自己，桩会回答「同一个文件」，结论变成 `probed: true` 而不是兜底。
    const answer = await caseInsensitiveFileSystemAt('/probe/文件夹/1234', stubDeps({
      entries: ['交接卡', '2026'],
      opened,
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 0 }),
    }))
    assert.deepEqual(answer, {
      caseInsensitive: platformCaseInsensitiveDefault(),
      source: 'platform-default',
    })
    // 来源标成兜底才是这条用例的重点：不许把「猜的」伪装成「探出来的」。
    assert.equal(answer.source, 'platform-default')
    assert.ok(opened.count >= 1, '目录至少要真的被看过一次')
  })

  test('读不动就换下一个候选：首条目全部 EACCES，结论必须来自 Beta', async () => {
    // F27c：桩以前用 `path.includes('Locked')`（区分大小写）匹配，而首条目
    // `'Locked.txt'` 翻转后是 `'lOCKED.TXT'`，**从不命中 EACCES** —— 于是它掉进
    // 「目录双条目清单」直接返回 true，`Beta.txt` 一次都没被探测，用例成了假绿。
    // 现在：匹配大小写不敏感（首条目的任何一种拼写都读不动），并让 Beta 给出
    // **可区分**的结论（翻转拼写 ENOENT → 敏感），再用 `seen` 断言两个候选都真的被问过。
    const seen: string[] = []
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Locked.txt', 'Beta.txt'],
      realpath: path => (/locked/i.test(path) ? { code: 'EACCES' } : path),
      lstat: (path) => {
        if (/locked/i.test(path)) return { code: 'EACCES' }
        // Beta 的翻转拼写不存在：这是「敏感」的硬证据，与 true 完全不同。
        if (path === join(STUB_ROOT, 'bETA.TXT')) return { code: 'ENOENT' }
        return { dev: 7, ino: 9 }
      },
      seen,
    }))
    assert.deepEqual(answer, { caseInsensitive: false, source: 'probed' })
    // 先证明 EACCES 那一条真的被读过（否则「换候选」这件事根本没发生）……
    assert.ok(seen.some(path => /locked/i.test(path)), '首条目必须真的被读过一次')
    // ……再证明结论来自 Beta，而不是「压根没走」。
    assert.ok(seen.includes(join(STUB_ROOT, 'bETA.TXT')), '第二个候选的翻转拼写必须被真的问过')
  })

  test('EACCES 不是「敏感」：读不动的候选被跳过，结论取 Beta 自己的答案', async () => {
    // 与上一条互补：这里 Beta 的答案是**不敏感**。若某个实现把「读不动」当成敏感，
    // 它会返回 false —— 与这里的期望值相反，所以这条能抓住那种误判（上一条抓不到：
    // 它期望的 false 和「EACCES 当敏感」给出的 false 长得一样）。
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Locked.txt', 'Beta.txt'],
      realpath: path => (/locked/i.test(path) ? { code: 'EACCES' } : path),
      lstat: path => (/locked/i.test(path) ? { code: 'EACCES' } : { dev: 7, ino: 9 }),
    }))
    assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
  })
})

// ── F28a（第九轮）：第 6 步（`realpath` 正向加固）必须真的被执行到 ────────────
//
// 为什么单独成组：在**全部**桩用例里第 6 步都执行不到 —— 前 5 步总有一句先给出结论。
// 于是「把第 6 步改坏」（例如改成「两条 `realpath` 不相等 ⇒ 敏感」）全套仍然全绿，
// M39 失去守卫。能走到第 6 步的前置是：`ino === 0`（第 4 步不接手）且第 5 步拿不到
// 目录清单（第二次 `opendir` 读不动）。

describe('F28a · 第 6 步 realpath 正向加固（必须真的走到它）', () => {
  test('两条 realpath 逐字相同 → 不敏感，且结论确实来自第 6 步', async () => {
    const seen: string[] = []
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      // 第 1 次 opendir 喂条目（走到候选），第 2 次（第 5 步的清单）读不动 → 第 5 步无结论。
      opendirCodeAt: [undefined, 'EIO'],
      // `realpath` 规范化成磁盘上的拼写：两种拼写解到同一条，是「同一个文件」的正向证据。
      realpath: () => join(STUB_ROOT, 'Alpha.txt'),
      lstat: () => ({ dev: 7, ino: 0 }),
      seen,
    }))
    assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
    // 值相同也可能来自第 4 步或第 5 步，所以必须证明两条 `realpath` 真的被问过：
    // 把第 6 步删掉时两条 `realpath` 一次都不会被问，这两条断言先红。
    assert.ok(seen.includes(`realpath:${join(STUB_ROOT, 'Alpha.txt')}`), '原拼写的 realpath 必须被问过')
    assert.ok(seen.includes(`realpath:${FLIPPED}`), '翻转拼写的 realpath 必须被问过')
  })

  test('两条 realpath 原样回显（不相等）→ 绝不是「敏感」，只能 platform-default', async () => {
    // 本机实测：`fs.realpathSync('aLPHA.TXT')` 原样回显输入拼写，而文件叫 `Alpha.txt`。
    // 也就是说「两条不相等」只是实现细节，证明不了大小写敏感。把它当敏感，会在某些
    // 实现上把**每一张卡**都放行（`scripts/A.mjs` 与 `scripts/a.mjs` 静默互相覆盖）。
    // 允许的结果只有两个：「跳过该候选」（`null`）或最终 `platform-default`。
    const seen: string[] = []
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      // 第 2、3 次 opendir 都读不动：第一个候选与「运行目录自己的名字」都拿不到清单。
      opendirCodeAt: [undefined, 'EIO', 'EIO'],
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 0 }),
      seen,
    }))
    assert.deepEqual(answer, {
      caseInsensitive: platformCaseInsensitiveDefault(),
      source: 'platform-default',
    })
    // 这一句才区分「误判敏感」与「探不到」：大小写敏感的平台兜底值**也是** false，
    // 只有 `source` 能把「猜的」和「探出来的假结论」分开。
    assert.notEqual(answer.source, 'probed', '两条 realpath 不相等不是证据，不许冒充探测结果')
    // 第 6 步真的跑过：两条 `realpath` 都被问过，且它们确实不相等。
    assert.ok(seen.includes(`realpath:${join(STUB_ROOT, 'Alpha.txt')}`))
    assert.ok(seen.includes(`realpath:${FLIPPED}`))
    assert.notEqual(join(STUB_ROOT, 'Alpha.txt'), FLIPPED)
  })
})

// ── F27（第八轮）：原条目不存在 / 符号链接都不是证据 ────────────────────────

describe('F27 · 原条目、断软链、软链别名都不许伪造证据', () => {
  test('断软链候选：`realpath` 的 ENOENT 不等于「这个卷敏感」，跳到下一个候选', async () => {
    // 大小写不敏感卷上，一条断软链的两种拼写都 `lstat` 得到同一条；但 `realpath`
    // 会**跟随**链接，于是对两种拼写都报 ENOENT —— 那是「链接断了」，不是「名字不存在」。
    // 旧实现把它读成「敏感」（source 还是 `probed`，伪造的探测结论），于是
    // `scripts/A.mjs` / `scripts/a.mjs` 被放行并静默覆盖。
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Broken.txt', 'Alpha.txt'],
      realpath: path => (/broken/i.test(path) ? { code: 'ENOENT' } : path),
      lstat: path => (/broken/i.test(path)
        ? { dev: 7, ino: 5, symlink: true }
        : { dev: 7, ino: 6 }),
    }))
    assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
  })

  test('唯一候选是断软链：退回 platform-default，绝不伪造 probed:false', async () => {
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Broken.txt'],
      realpath: () => ({ code: 'ENOENT' }),
      lstat: () => ({ dev: 7, ino: 5, symlink: true }),
    }))
    // 值取平台兜底（macOS 上是 true），但**来源必须是兜底**：这是「探不到」，
    // 不是「探到了、而且敏感」。
    assert.deepEqual(answer, {
      caseInsensitive: platformCaseInsensitiveDefault(),
      source: 'platform-default',
    })
  })

  test('运行目录不存在：platform-default，不把「两条都读不到」读成敏感', async () => {
    // 旧实现：`opendir` 失败后退一步探 `basename(root)`，`realpath(翻转拼写)` 报
    // ENOENT → 返回 `{ caseInsensitive: false, source: 'probed' }`。正确结果是「探不到」。
    const answer = await caseInsensitiveFileSystemAt('/probe/ghost', stubDeps({
      entries: [],
      opendirCode: 'ENOENT',
      realpath: () => ({ code: 'ENOENT' }),
      lstat: () => ({ code: 'ENOENT' }),
    }))
    assert.deepEqual(answer, {
      caseInsensitive: platformCaseInsensitiveDefault(),
      source: 'platform-default',
    })
  })

  test('大小写敏感卷上的软链别名（`aLPHA -> Alpha`）：两条 realpath 相等也不许判成同一个文件', async () => {
    // `realpath` 跟着链接走，两种拼写都解到 `Alpha`，于是「两条相等」—— 旧实现据此
    // 判「不敏感」，把一张合法的卡错拦（APFS 大小写敏感卷上 `Alpha` 与 `aLPHA` 是
    // 两条不同的条目）。正确做法是跳过软链候选，让真能判的 `Gamma.txt` 说话。
    const seen: string[] = []
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha', 'aLPHA', 'Gamma.txt'],
      realpath: path => (/alpha/i.test(path) ? join(STUB_ROOT, 'Alpha') : path),
      lstat: (path) => {
        if (path === join(STUB_ROOT, 'Alpha')) return { dev: 7, ino: 11 }
        if (path === join(STUB_ROOT, 'aLPHA')) return { dev: 7, ino: 12, symlink: true }
        if (path === join(STUB_ROOT, 'gAMMA.TXT')) return { code: 'ENOENT' }
        return { dev: 7, ino: 13 }
      },
      seen,
    }))
    assert.deepEqual(answer, { caseInsensitive: false, source: 'probed' })
    // 与「跳过软链 + 兜底」区分开：结论必须来自**第三个**候选被真的探测过。
    assert.ok(seen.includes(join(STUB_ROOT, 'gAMMA.TXT')), '必须走到 Gamma 这个候选')
    assert.ok(!seen.includes(`realpath:${join(STUB_ROOT, 'aLPHA')}`), '软链候选连 realpath 都不该问')
  })

  test('唯一候选是软链别名对：跳过该候选，来源如实退回 platform-default', async () => {
    const answer = await caseInsensitiveFileSystemAt('/probe/别名', stubDeps({
      entries: ['Alpha', 'aLPHA'],
      realpath: () => join('/probe/别名', 'Alpha'),
      lstat: path => (path.endsWith('aLPHA')
        ? { dev: 7, ino: 12, symlink: true }
        : { dev: 7, ino: 11 }),
    }))
    // 值可能是平台兜底里的任意一个，所以这里断言**来源**：不许冒充探测结果。
    assert.equal(answer.source, 'platform-default')
  })
})

// ── F27b：目录流的 close 是异步的 ───────────────────────────────────────────

describe('F27b · 目录流的关闭必须被 await', () => {
  test('close() reject（Node 的 ERR_DIR_CLOSED）不漏成 unhandled rejection', async () => {
    // `node:fs/promises` 的 `Dir.close()` 返回 Promise：二次关闭会**异步** reject。
    // 旧实现用同步 `try/catch` 调它，rejection 逃出捕获、变成 unhandled rejection，
    // 而且可能在句柄释放前就返回。这里注入一个「close 必 reject」的桩，断言探测
    // 结论不受影响，且整个过程一条 unhandled rejection 都没有。
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
        entries: ['Alpha.txt'],
        realpath: path => path,
        lstat: () => ({ dev: 7, ino: 0 }),
        close: async () => {
          throw Object.assign(new Error('directory closed'), { code: 'ERR_DIR_CLOSED' })
        },
      }))
      // 让事件循环至少空转一轮：unhandledRejection 在微任务清空后才派发。
      await new Promise<void>(resolve => setTimeout(resolve, 20))
      assert.deepEqual(answer, { caseInsensitive: true, source: 'probed' })
      assert.deepEqual(rejections, [])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})

// ── F28c：目录流迭代中途出错也必须降级，不许往外抛 ─────────────────────────

describe('F28c · 目录流读不动时降级 platform-default，不打断上层', () => {
  test('第一次 read() 抛 EIO → 不抛异常、结论 platform-default、句柄仍被关闭', async () => {
    // 为什么必须有这条：探测的三个调用共享同一个契约 —— 读不动就降级，绝不 reject。
    // `opendir` 成功只说明目录被打开了，真正的读发生在 `handle.read()`：网络盘断连、
    // 并发删目录都会让它在迭代**中途**抛 `EIO`/`ENOENT`。裸调会让
    // `caseInsensitiveFileSystemAt` reject，把 `guard.preflight`、`landCarryIn`、
    // `prepareGuardRun` 整个打断 —— 那是「探测失败」，不是「这张卡不能发车」。
    let closed = 0
    const answer = await caseInsensitiveFileSystemAt(STUB_ROOT, stubDeps({
      entries: ['Alpha.txt'],
      // 第 1 次 read（喂条目那趟）与第 2 次 read（第 5 步的清单）都读不动。
      readCodeAt: ['EIO', 'EIO'],
      realpath: path => path,
      lstat: () => ({ dev: 7, ino: 0 }),
      close: async () => { closed += 1 },
    }))
    // 修之前这里是 `await` 直接 reject：用例在抛异常处就红，拿不到下面这些断言。
    assert.deepEqual(answer, {
      caseInsensitive: platformCaseInsensitiveDefault(),
      source: 'platform-default',
    })
    assert.ok(closed >= 1, '打开过的目录句柄必须被关闭：降级不是泄漏句柄的理由')
  })
})

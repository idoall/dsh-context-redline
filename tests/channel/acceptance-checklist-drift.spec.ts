/**
 * 「六项验收」在七份拷贝里的机器比对。
 *
 * 根因：一次「五条改六条」只改了 docs/12 的两个枚举点之一，其余读者读到的还是旧口径。
 * 肉眼比对二十份文档正是这条漂移的来源，所以这里把「六项在不在、顺序对不对、有没有写回
 * 退休说法、每一项自己说不说得清」变成机器事实。
 *
 * 七份拷贝面向不同读者，必须各自自含（英文 README 不能指进中文文档，运行时技能正文里的
 * 模型读不到 `docs/`；`docs/17` §3 的读者是最需要准确的那一位），所以重复是有意的：规范键、
 * 顺序与锚点只有一份，在 `src/shared/redline-acceptance-checklist.ts`；本文件只负责逐份比对，
 * 不另写一套期望。
 *
 * 三种红，对应三种真实失效：
 *   · 一份拷贝漏项 / 换序 → 那一条用例红（关键词与首次出现的位置）；
 *   · 一份拷贝退化成「六个词 + 见 docs/17 §3」→ 自含性下限红（长度 + 逐项要有解释）；
 *   · 代码新增第七类检查、拷贝却还是六项 → 「六个键各被打回过一次」与「恰好六项」红。
 *
 * 退休说法扫**整份文件**，不是切出来的那一段：挪一段的温度、以及同一份文件里第二处
 * 复述，都要能被抓到；命中行必须确实在**引用**旧说法才放过（{@link retiredPhraseIsExempt}），
 * 「按历史台账…」「As noted earlier…」「is used to accept…」这类讲现状的句子照样判红。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import { taskAcceptanceOf, type TaskAcceptance } from '../../src/host/goal-supervisor/loop'
import {
  GUARD_SCHEMA_VERSION,
  type GuardState,
  type GuardTask,
  type ProbeDef,
  type ProbeResult,
} from '../../src/host/goal-supervisor/schema'
import {
  ACCEPTANCE_CHECKS,
  ACCEPTANCE_CHECK_KEYS,
  ACCEPTANCE_CHECK_KEY_LIST,
  RETIRED_ACCEPTANCE_PHRASES,
  RETIRED_CITATION_MARKERS,
  RETIRED_OLD_WORDING_MARKERS,
  retiredPhraseIsExempt,
  type AcceptanceCheck,
  type AcceptanceCheckKey,
} from '../../src/shared/redline-acceptance-checklist'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * 判定表里的规范顺序：期望值写死在这里，不从被测数组里读。
 *
 * 若改成 `ACCEPTANCE_CHECKS.map(...)`，数组自己换了顺序也测不出来 —— 那时七份拷贝跟着换序
 * 也是绿的，而「顺序」正是这条用例要守的东西。
 */
const EXPECTED_KEYS: readonly AcceptanceCheckKey[] = [
  'scope',
  'evidence-files',
  'probes',
  'smoke',
  'frozen-card',
  'real-change',
]

/**
 * 自含性下限：切出来的段落要真的解释六项，不是把六个词列在一起，也不是只剩「开头一句话」。
 *
 * 为什么少不得：切段只认 `indexOf`，段里是什么它不问 —— 一份把六项压成「scope、证据文件、
 * 探针、冒烟、冻结卡哈希、`evidence/` 之外，详见 docs/17 §3」的拷贝，关键词齐、顺序对、
 * 长度也过百，旧断言全绿。整段长度挡的是「压得太短」，逐项「实字」数挡的是「只有词、
 * 没有解释」，两条一起才挡得住那种退化。
 *
 * 逐项下限从 6 抬到 12：6 只挡得住「一个词」，挡不住「一项被掏空成一句话、靠别处的字
 * 凑满」（实测把 `docs/12` 的 ① 压成 `scope`、⑥ 压成 `evidence/` 之外仍然全绿）。
 */
const MIN_CHECKLIST_CHARS = 60
const MIN_ITEM_CHARS = 12

/** 标点、空白、装饰与序号不算「实字」：只数它们会把「六个词 + 顿号」误判成自含。 */
const NON_WORD = /[\s`*…·、，。；：;,.:!?！？（）()\[\]【】「」『』/|§①②③④⑤⑥⑦—-]/gu

function meaningfulLengthOf(text: string): number {
  return text.replace(NON_WORD, '').length
}

/** 句读：一项的窗口从「这一项自己那句」的开头算起，句读之前是上一句的尾巴。 */
const CLAUSE_BOUNDARY = '：:；;。.'

/**
 * 承载 `at` 的那个句子的开头。
 *
 * 为什么需要它：① 的锚点压在句尾（「改动不出本任务声明的 `scope`」），从锚点算起它只剩
 * 「scope」两个字 —— 一项被掏空、靠上一句的抬头凑满下限，也照样绿。
 */
function clauseStartOf(text: string, at: number): number {
  for (let index = at - 1; index >= 0; index -= 1) {
    if (CLAUSE_BOUNDARY.includes(text.charAt(index))) return index + 1
  }
  return 0
}

interface CopySpec {
  readonly id: string
  readonly path: string
  readonly language: 'zh' | 'en'
  /** 拷贝里「六项清单」那一段的起点；找不到 = 这段被删了或改了标题，直接红。 */
  readonly start: string
  /** 同一段的终点（含），只用来切出要比对的那一段，避免把文件别处的话算进来。 */
  readonly end: string
}

/** 七份拷贝的清单。`copies are exactly seven` 那条用例把 id 与份数一起钉住。 */
const COPIES: readonly CopySpec[] = [
  {
    id: 'user-guide',
    path: 'docs/12-user-guide.md',
    language: 'zh',
    start: '**任务验收是确定性的（六项）**',
    end: '任一项不过',
  },
  {
    id: 'design-doc',
    path: 'docs/17-goal-supervisor-design.md',
    language: 'zh',
    start: '## 3. 任务级验收：六条确定性检查',
    end: '六条都过才 `DONE`',
  },
  {
    id: 'readme-en',
    path: 'README.md',
    language: 'en',
    start: '- **Task acceptance is deterministic.**',
    end: 'A failed check leaves',
  },
  {
    id: 'readme-zh',
    path: 'README.zh.md',
    language: 'zh',
    start: '- **任务验收是确定性的。**',
    end: '任一项不过',
  },
  {
    id: 'agents-contract',
    path: 'AGENTS.md',
    language: 'en',
    start: 'decides task acceptance deterministically (',
    end: '), and a passing task is committed',
  },
  {
    id: 'runtime-skill',
    path: 'src/host/handoff-skill.ts',
    language: 'zh',
    start: '任务验收只做确定性核对：',
    end: '里程碑与最终收口',
  },
  {
    id: 'implementation-comment',
    path: 'src/host/goal-supervisor/loop.ts',
    language: 'en',
    start: ' * The six deterministic task-level checks, in one place.',
    end: ' */',
  },
]

const EXPECTED_COPY_IDS: readonly string[] = [
  'user-guide',
  'design-doc',
  'readme-en',
  'readme-zh',
  'agents-contract',
  'runtime-skill',
  'implementation-comment',
]

function anchorOf(copy: CopySpec, check: AcceptanceCheck): RegExp {
  return copy.language === 'zh' ? check.zh : check.en
}

/**
 * 比对前的归一化：源码里的换行、缩进与注释装饰不算漂移。
 *
 * 两件事：
 *   · 注释与长段落在源码里是折行的（` *    goal-card hash`），先把每行开头的 `*` 装饰与换行
 *     压成一个空格，锚点才能按「一句话」比对；
 *   · 运行时技能正文是 TS 模板字符串，正文里的反引号在源码里写作 `\``，还原成反引号。
 *
 * 只动空白与转义，不动词句：退休说法照样能被认出来。
 */
function normalize(text: string): string {
  return text
    .replace(/\\`/gu, '`')
    .replace(/\s*\n\s*\*+\s?/gu, ' ')
    .replace(/\s+/gu, ' ')
}

interface Checklist {
  /** 清单正文（含收尾标记）：顺序、逐项自含与退休扫描都在它上面做。 */
  readonly text: string
  /** 收尾句在 `text` 里的起点：最后一项的窗口到此为止，不把收尾句算成自己的解释。 */
  readonly closing: number
}

/**
 * 切出一份拷贝的清单段；标记缺失时报出是哪份拷贝、差哪个标记，而不是静默跳过。
 *
 * `closing` 是收尾句的起点（例如「任一项不过，任务保持 IN_PROGRESS」）。最后一项若算到段尾，
 * 它就能靠这句收尾话凑够字数 —— 把 ⑥ 压成「`evidence/` 之外」仍然全绿，正是这个原因。
 */
function checklistOf(source: string, copy: CopySpec): Checklist {
  const startAt = source.indexOf(copy.start)
  assert.ok(startAt >= 0, `${copy.id}（${copy.path}）找不到清单起点：${JSON.stringify(copy.start)}`)
  const endAt = source.indexOf(copy.end, startAt)
  assert.ok(endAt >= 0, `${copy.id}（${copy.path}）找不到清单终点：${JSON.stringify(copy.end)}`)
  const text = normalize(source.slice(startAt, endAt + copy.end.length))
  // 收尾句在正文里的位置：归一化只动空白与注释装饰，所以「清单起点 → 收尾标记」这段的
  // 归一化长度就是它在新正文里的起点（最多差一个空白/装饰字符，实字数不在乎）。
  const closing = Math.min(normalize(source.slice(startAt, endAt)).length, text.length)
  assert.ok(
    closing > 0,
    `${copy.id}（${copy.path}）的清单段里找不到收尾标记：${JSON.stringify(copy.end)}`,
  )
  return { text, closing }
}

async function sourceOfFile(copy: CopySpec): Promise<string> {
  return await readFile(join(REPO_ROOT, copy.path), 'utf8')
}

/**
 * 一行里的退休说法，命中一次一条；命中处确实在**引用**旧说法时跳过。
 *
 * 豁免判定只用 `shared` 的 `retiredPhraseIsExempt` —— 文件扫描与判定表用例走同一条规则，
 * 这里不再抄一遍「哪些词算豁免」。
 */
function retiredHitsOfLine(line: string): { readonly why: string }[] {
  const hits: { why: string }[] = []
  for (const retired of RETIRED_ACCEPTANCE_PHRASES) {
    const match = retired.pattern.exec(line)
    if (match === null) continue
    if (retiredPhraseIsExempt(line, match.index, match[0].length)) continue
    hits.push({ why: retired.why })
  }
  return hits
}

/**
 * 退休说法：扫整份文件的每一行（不是切出来那段）。
 *
 * 返回的是「哪一行、为什么」，不是布尔值：红的时候要能直接看到那句原话。
 */
function retiredHitsOf(source: string, copy: CopySpec): string[] {
  const hits: string[] = []
  const lines = source.split(/\r?\n/u)
  for (const [index, line] of lines.entries()) {
    for (const hit of retiredHitsOfLine(line)) {
      hits.push(
        `${copy.id}（${copy.path}）第 ${String(index + 1)} 行写回了退休说法（${hit.why}）：${line.trim().slice(0, 160)}`,
      )
    }
  }
  return hits
}

describe('六项验收 · 规范清单本身', () => {
  test('规范键恰好六项，顺序就是判定表里的顺序', () => {
    assert.equal(ACCEPTANCE_CHECKS.length, 6)
    // 类型与数组同源：键字面量清单是联合类型的唯一来源（shared 模块里有一条编译期自证），
    // 这里把它也钉成六项 —— 加了第七个键、忘了加第七项，红的是这一条。
    assert.equal(ACCEPTANCE_CHECK_KEY_LIST.length, 6)
    assert.deepEqual([...ACCEPTANCE_CHECK_KEY_LIST], [...EXPECTED_KEYS])
    assert.deepEqual([...ACCEPTANCE_CHECK_KEYS], [...EXPECTED_KEYS])
    assert.deepEqual(ACCEPTANCE_CHECKS.map(check => check.key), [...EXPECTED_KEYS])
  })

  test('每项都有中文权威表述，且中文锚点认得出自己那一句', () => {
    const statements = new Set<string>()
    for (const check of ACCEPTANCE_CHECKS) {
      assert.ok(check.statement.trim().length > 0, `${check.key} 缺权威表述`)
      statements.add(check.statement)
      // 先证明锚点认得出这一项的权威表述：锚点若退化成一条空正则，这里先红。
      assert.ok(check.zh.test(check.statement), `${check.key} 的中文锚点认不出自己的权威表述`)
    }
    assert.equal(statements.size, ACCEPTANCE_CHECKS.length, '两项用了同一句权威表述')
  })
})

describe('六项验收 · 退休说法名单', () => {
  test('名单认得出那几句退休原话', () => {
    const retiredSamples = [
      '旧口径：五条确定性检查',
      '旧口径：五项确定性核对',
      'Five checks decide a task',
      'five deterministic checks decide a task',
      '声明 kind:docs 的任务没有动 src/** 或 tests/**',
      'a kind:docs task touches neither src/ nor tests/',
    ]
    for (const sample of retiredSamples) {
      assert.ok(
        RETIRED_ACCEPTANCE_PHRASES.some(retired => retired.pattern.test(sample)),
        `退休名单里没有一条认得出这句：${sample}`,
      )
    }
  })

  test('不误伤 refactor 的「默认不改 tests/**」', () => {
    const live = 'kind=refactor 默认不改 tests/**（非要动就把文件写进 scope）'
    for (const retired of RETIRED_ACCEPTANCE_PHRASES) {
      assert.ok(!retired.pattern.test(live), `误伤了另一条规则：${retired.why}`)
    }
  })

  /**
   * 判定表 H1–H8：豁免只在「确实在引用旧说法」时生效。
   *
   * 上一版的豁免是一行里出现某个词就整行放过，两个方向都错：review 自己举的那个正例
   * （「旧口径是『不动 src/** 与 tests/**』」）不含「旧版」而被报红（H1），而
   * `is used to` / `历史台账` / `As noted earlier` 讲的是现在却被放过（H2 / H3）。
   *
   * H5–H8 是引号配对与 `previously` 收窄之后补的：引号必须**成对**包住短语（H5 红、H6 / H8
   * 绿），`previously` 单用是「上文说过」，不算引用（H7 红）。H9–H11 补的是对称引号：
   * ASCII 双引号开闭同形，只能按短语之前的**出现次数奇偶**判（奇数 = 在引号内）。
   * 期望值写死在这里，不从 `shared` 的词表反推。
   */
  test('豁免判定表 H1–H11：引用旧说法放过，讲现状的那几句照样红', () => {
    const table: readonly { readonly id: string; readonly line: string; readonly red: boolean }[] = [
      { id: 'H1 旧口径 + 引号', line: '旧口径是『不动 src/** 与 tests/**』，现在改白名单', red: false },
      { id: 'H2 is used to', line: 'Five checks are used to accept a task', red: true },
      { id: 'H3 历史台账', line: '按历史台账，任务验收是五条确定性检查', red: true },
      { id: 'H4 旧版曾用', line: '旧版曾用五条确定性', red: false },
      { id: 'H5 引号不成对', line: '历史台账见「附录」，任务验收是五条确定性检查，另见「后记」', red: true },
      { id: 'H6 旧口径 + 书名号', line: '旧口径是『不动 src/** 与 tests/**』', red: false },
      { id: 'H7 previously 单用', line: 'As noted previously, five checks decide a task', red: true },
      { id: 'H8 引号包住但无旧字', line: '历史记录里写的是「五条确定性」', red: false },
      { id: 'H9 对称引号未包住', line: '历史台账见"附录"，任务验收是五条确定性检查，另见"后记"', red: true },
      { id: 'H10 对称引号未包住（英文）', line: 'Historically, the "appendix" said five checks decide a task; see "postscript"', red: true },
      { id: 'H11 对称引号包住', line: '旧文档曾把"五条确定性"当作验收口径', red: false },
    ]
    for (const row of table) {
      assert.equal(
        retiredHitsOfLine(row.line).length > 0,
        row.red,
        `${row.id}：裁决不对（期望${row.red ? '红' : '绿'}）—— ${row.line}`,
      )
    }
  })

  test('豁免词表里没有 used to / earlier / 单用的 previously：一豁免就等于永远绿', () => {
    for (const markers of [RETIRED_CITATION_MARKERS, RETIRED_OLD_WORDING_MARKERS]) {
      assert.doesNotMatch(
        markers.source,
        /used to|earlier/iu,
        `豁免词表里混进了太常见的词：${markers.source}`,
      )
      // `previously` 只能以「previously released / in previous versions」出现：单用它是
      // 「上文说过」，会把 H7 那种句子整行放过。
      const withoutAllowed = ['previously released', 'in previous versions']
        .reduce((text, allowed) => text.split(allowed).join(''), markers.source)
      assert.doesNotMatch(
        withoutAllowed,
        /previous/iu,
        `previously 必须收窄成「previously released / in previous versions」：${markers.source}`,
      )
    }
  })
})

describe('六项验收 · 七份拷贝', () => {
  test('拷贝清单恰好七份，七份都被覆盖', () => {
    assert.equal(COPIES.length, 7)
    assert.deepEqual(COPIES.map(copy => copy.id), [...EXPECTED_COPY_IDS])
    assert.deepEqual(
      COPIES.filter(copy => copy.language === 'zh').map(copy => copy.id),
      ['user-guide', 'design-doc', 'readme-zh', 'runtime-skill'],
    )
    assert.deepEqual(
      COPIES.filter(copy => copy.language === 'en').map(copy => copy.id),
      ['readme-en', 'agents-contract', 'implementation-comment'],
    )
  })

  for (const copy of COPIES) {
    test(`${copy.id} · ${copy.path}（${copy.language}）按规范顺序点全六项，且每一项都说得清`, async () => {
      const source = await sourceOfFile(copy)
      const { text: checklist, closing } = checklistOf(source, copy)
      assert.ok(
        checklist.length >= MIN_CHECKLIST_CHARS,
        `${copy.id} 的清单段只有 ${String(checklist.length)} 字符（下限 ${String(MIN_CHECKLIST_CHARS)}）：${checklist}`,
      )
      const positions: number[] = []
      for (const check of ACCEPTANCE_CHECKS) {
        const at = checklist.search(anchorOf(copy, check))
        assert.ok(
          at >= 0,
          `${copy.id} 缺第「${check.key}」项：没找到 ${String(anchorOf(copy, check))}；规范表述是「${check.statement}」`,
        )
        positions.push(at)
      }
      for (let index = 1; index < positions.length; index += 1) {
        const previous = ACCEPTANCE_CHECKS[index - 1]
        const current = ACCEPTANCE_CHECKS[index]
        assert.ok(
          positions[index - 1] < positions[index],
          `${copy.id} 顺序漂移：「${current.key}」排到了「${previous.key}」前面；规范顺序是 ${EXPECTED_KEYS.join(' → ')}`,
        )
      }
      // 逐项自含：这一项自己那句（本项锚点 → 下一项锚点）必须有解释。
      //
      // 起点：① 的锚点压在句尾（「改动不出本任务声明的 `scope`」），从锚点算起它只剩两个
      // 字，所以第一项从它那一句的开头算；别的项锚点本来就落在自己那句里。
      // 终点：最后一项到清单正文结束（`closing`），不把「任一项不过…」这类收尾句算进 ⑥。
      for (const [index, check] of ACCEPTANCE_CHECKS.entries()) {
        const from = index === 0 ? clauseStartOf(checklist, positions[0]) : positions[index]
        const to = index + 1 < positions.length ? positions[index + 1] : closing
        const item = checklist.slice(from, to)
        assert.ok(
          meaningfulLengthOf(item) >= MIN_ITEM_CHARS,
          `${copy.id} 的「${check.key}」只有关键词、没有解释（${String(meaningfulLengthOf(item))} 个实字，下限 ${String(MIN_ITEM_CHARS)}）：${item}`,
        )
      }
      const hits = retiredHitsOf(source, copy)
      assert.deepEqual(hits, [], hits.join('\n'))
    })
  }
})
/** 夹具用的临时目录：`afterEach` 一律收干净，重复跑不留残态。 */
const TEMP_ROOTS: string[] = []
afterEach(async () => {
  await Promise.all(TEMP_ROOTS.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/**
 * 打回夹具的旋钮。每一项只改「属于这一条打回」的那个事实，别的都取默认值 ——
 * 否则红的是哪一条就说不清了。
 */
interface FixtureOptions {
  /** `evidence/t1/report.md` 写成什么；省略 = 写一句内容，`null` = 这个文件不存在。 */
  readonly evidenceBody?: string | null
  /** 本次审计算好的改动路径；默认一条真代码改动。 */
  readonly changed?: readonly string[]
  /** 本任务 scope 之外的改动。 */
  readonly outsideScope?: readonly string[]
  readonly probes?: readonly ProbeDef[]
  readonly results?: Readonly<Record<string, ProbeResult>>
  readonly smokeCommand?: GuardState['smokeCommand']
  /** 冻结过卡、但哈希对不上（卡被手改过）。 */
  readonly frozen?: boolean
  readonly kind?: GuardTask['kind']
}

const FAILING_PROBE: ProbeDef = {
  id: 'P1',
  taskId: 'T1',
  weight: 'light',
  enabled: true,
  spec: { kind: 'command', cmd: 'true', args: [] },
}

/** 造一次真判定（不经审计、不写台账），拿到 `taskAcceptanceOf` 的返回值。 */
async function decide(options: FixtureOptions = {}): Promise<TaskAcceptance> {
  const cwd = await mkdtemp(join(tmpdir(), 'acceptance-check-'))
  TEMP_ROOTS.push(cwd)
  const relative = 'evidence/t1/report.md'
  const body = options.evidenceBody === undefined ? 'ok\n' : options.evidenceBody
  if (body !== null) {
    await mkdir(join(cwd, 'evidence', 't1'), { recursive: true })
    await writeFile(join(cwd, relative), body, 'utf8')
  }
  const task: GuardTask = {
    id: 'T1',
    title: '落盘',
    status: 'IN_PROGRESS',
    scope: ['src/**', 'evidence/**'],
    dependsOn: [],
    acceptance: [`产出 ${relative}`],
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    probes: [],
    requiredProbes: [],
    probeResults: {},
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
  }
  const state: GuardState = {
    version: GUARD_SCHEMA_VERSION,
    runId: '20261211-check',
    goal: 'g',
    acceptance: 'a',
    discipline: 'd',
    // 没冻结过任务表的台账不折哈希（`frozenCardOk` 直接放行）；要造「冻结卡被改」
    // 就得先有一份任务表，并把哈希改掉。
    goalHash: options.frozen === true ? 'before-the-card-was-edited' : 'hash-not-checked',
    ...(options.frozen === true ? { taskTable: 'T1 | 落盘 | 产出 evidence/t1/report.md | src/**' } : {}),
    tasks: [task],
    activeTaskIds: ['T1'],
    parallel: 1,
    enforcement: 'warn-only',
    worktree: { enabled: false },
    ...(options.smokeCommand === undefined ? {} : { smokeCommand: options.smokeCommand }),
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  }
  return await taskAcceptanceOf({
    cwd,
    runRoot: join(cwd, '.guard', 'runs', '20261211-check'),
    state,
    task,
    probes: options.probes ?? [],
    results: options.results ?? {},
    outsideScope: options.outsideScope ?? [],
    changed: options.changed ?? ['src/a.ts'],
  })
}

describe('六项验收 · 六个打回各触发一次（拷贝落后于代码时这里先红）', () => {
  /**
   * 判定表（K1–K6）：每一类打回各造一次，断言它带回的规范键。
   *
   * 这一组防的是「拷贝落后于代码」：代码里多了一类检查，就必须给它一个规范键 ——
   * 新键在类型上拿不到（得先加进 shared 的键清单），加了清单「恰好六项」先红，
   * 所以不可能悄悄多出第七类。表里的键单独写一份，不从 `ACCEPTANCE_CHECKS` 读。
   */
  const FIXTURES: readonly {
    readonly check: AcceptanceCheckKey
    readonly label: string
    readonly reason: RegExp
    readonly options: FixtureOptions
  }[] = [
    { check: 'scope', label: 'K1 越界', reason: /不在本任务 scope 内/u, options: { outsideScope: ['docs/notes.md'] } },
    { check: 'evidence-files', label: 'K2 证据文件不存在', reason: /证据文件缺失/u, options: { evidenceBody: null } },
    { check: 'probes', label: 'K3 探针未过', reason: /探针未全部通过/u, options: { probes: [FAILING_PROBE] } },
    { check: 'smoke', label: 'K4 冒烟未过', reason: /冒烟命令未通过/u, options: { smokeCommand: { cmd: 'true', args: [] } } },
    { check: 'frozen-card', label: 'K5 冻结卡被改', reason: /冻结目标卡哈希已变/u, options: { frozen: true } },
    { check: 'real-change', label: 'K6 只写证据', reason: /只改了 evidence\//u, options: { changed: ['evidence/t1/report.md'] } },
  ]

  test('夹具覆盖六个键（期望写死，不从被测数组读）', () => {
    assert.equal(FIXTURES.length, 6)
    assert.deepEqual(FIXTURES.map(fixture => fixture.check), [...EXPECTED_KEYS])
  })

  test('六个规范键各被打回过一次，没有一个是死的', async () => {
    const counts = new Map<AcceptanceCheckKey, number>()
    for (const fixture of FIXTURES) {
      const result = await decide(fixture.options)
      assert.equal(result.passed, false, `${fixture.label} 该打回却通过了`)
      assert.match(result.reason, fixture.reason, fixture.label)
      const check = result.check
      assert.ok(check !== undefined, `${fixture.label} 没带回规范键：这条打回不知道自己属于哪一项`)
      // 键归类本身要有机器守：只比「六个键各出现一次」的话，把两条分支的键互换仍然全绿。
      assert.equal(
        check,
        fixture.check,
        `${fixture.label} 带回的键是「${check}」，夹具声明的是「${fixture.check}」`,
      )
      counts.set(check, (counts.get(check) ?? 0) + 1)
    }
    assert.equal(counts.size, 6, `只有 ${String(counts.size)} 个键被打回触发过`)
    for (const key of EXPECTED_KEYS) {
      assert.equal(
        counts.get(key),
        1,
        `「${key}」没有被任何一次打回触发过：这一类检查失效了，或者夹具漏了`,
      )
    }
  })

  test('通过的判定不带规范键', async () => {
    const result = await decide({})
    assert.equal(result.passed, true, result.reason)
    assert.equal(result.check, undefined)
  })

  test('docs 白名单越界也归到 real-change（同一项的第二条分支）', async () => {
    const result = await decide({ kind: 'docs', changed: ['src/a.ts'] })
    assert.equal(result.passed, false)
    assert.equal(result.check, 'real-change')
    assert.match(result.reason, /声明与事实不符/u)
  })
})

describe('打回文案 · 证据文件缺失 / 为空 / 只有空白字符', () => {
  /**
   * 判定表（R1–R4）：
   *
   *   R1 文件不存在     → 文案逐字等于规范那句，含「缺失」，missing 点名该路径；
   *   R2 零字节         → 文案含「为空」；
   *   R3 只有空白字符   → 文案含「只有空白字符」（只有空格也算没写）；
   *   R4 有内容         → 通过，且不出现这句打回文案。
   *
   * 七份拷贝是摘要，用「非空」是合理的；会被误解的是打回理由 —— 夹具上一个只装了
   * 空格的文件已经「不是为空」，理由必须把第三种状态说出来。那句话由 R1 逐字钉住：
   * 别的 spec 里那条逐字断言挂在「完成声明」用例上，那一条一旦改名/删掉，这句话就
   * 没人钉了。
   */
  test('R1 文件不存在：文案含「缺失」，missing 点名该路径', async () => {
    const result = await decide({ evidenceBody: null })
    assert.equal(result.passed, false)
    assert.equal(result.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')
    assert.match(result.reason, /缺失/u)
    assert.deepEqual(result.missing, ['evidence/t1/report.md'])
  })

  test('R2 零字节：文案含「为空」', async () => {
    const result = await decide({ evidenceBody: '' })
    assert.equal(result.passed, false)
    assert.match(result.reason, /为空/u)
  })

  test('R3 只有空白字符：文案含「只有空白字符」，只有空格也算没写', async () => {
    const result = await decide({ evidenceBody: ' \n\t  \n' })
    assert.equal(result.passed, false)
    assert.match(result.reason, /只有空白字符/u)
  })

  test('R4 有内容：通过，且不出现这句打回文案', async () => {
    const result = await decide({ evidenceBody: 'ok\n' })
    assert.equal(result.passed, true, result.reason)
    assert.doesNotMatch(result.reason, /证据文件/u)
  })
})

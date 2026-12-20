/**
 * 「六项验收」的规范键、顺序与每项的权威表述 —— 唯一权威（SSOT）。
 *
 * 七份拷贝面向不同读者，谁也不能只写成指针：
 *
 *   · 用户指南 `docs/12-user-guide.md`（中文）；
 *   · 督导运行设计 `docs/17-goal-supervisor-design.md` §3（中文，读者正是最需要准确的人）；
 *   · 英文 `README.md`、中文 `README.zh.md`；
 *   · 维护契约 `AGENTS.md`（英文）；
 *   · 运行时技能正文 `src/host/handoff-skill.ts`（中文，模型真的读到的是这一段）；
 *   · 实现注释 `src/host/goal-supervisor/loop.ts` 里 `taskAcceptanceOf` 的头注释（英文）。
 *
 * 为什么保留重复而不是收敛成指针：英文 README 不能指进中文文档，运行时提示词里的模型也
 * 读不到 `docs/`，用户指南又必须能独立读懂。所以七份各自自含 —— 但顺序与含义只在这里定义
 * 一次，`tests/channel/acceptance-checklist-drift.spec.ts` 按本文件的键、顺序与锚点逐份比对；
 * 任何一份漏项、换序、写回已退休的说法，或把六项压成「六个词 + 见 docs/17 §3」，那一条
 * 用例就红。
 *
 * 「拷贝落后于代码」也有一条链（不是只有拷贝之间互相打架）：
 *
 *   1. `taskAcceptanceOf` 每条打回都带回命中的规范键（{@link AcceptanceCheckKey}）；
 *   2. 编译器不许它编一个新键 —— 键只在这里，`ACCEPTANCE_CHECKS` 的每一项都必须用它；
 *   3. 漂移 spec 用六个夹具断言「六个键各被打回过一次」，并钉住数组恰好六项。
 *
 * 纯常量：不读盘、不碰 `node:*`，两半都能用。
 */

/**
 * 规范键的字面量清单：{@link AcceptanceCheckKey} 从它派生，`ACCEPTANCE_CHECKS` 的每一项
 * 都必须用它。
 *
 * 加第七项只能从这里加：类型立刻跟着变，而漂移 spec 的「恰好六项」与六个夹具会接着说
 * 「数组还是六项」「这个新键没有任何一条打回触发」—— 于是「代码 / 常量 / 七份拷贝」三处
 * 不可能只动一处。
 */
export const ACCEPTANCE_CHECK_KEY_LIST = [
  'scope',
  'evidence-files',
  'probes',
  'smoke',
  'frozen-card',
  'real-change',
] as const

/** 六个规范键。数组顺序就是机器比对的顺序，也是每份拷贝必须遵守的顺序。 */
export type AcceptanceCheckKey = (typeof ACCEPTANCE_CHECK_KEY_LIST)[number]

export interface AcceptanceCheck {
  readonly key: AcceptanceCheckKey
  /** 权威表述（中文）：每项一句。别的拷贝只许换语言，不许改含义或顺序。 */
  readonly statement: string
  /** 中文拷贝里必须出现的锚点：机器比对「这一项在不在、排第几」。 */
  readonly zh: RegExp
  /** 英文拷贝里必须出现的锚点。 */
  readonly en: RegExp
}

export const ACCEPTANCE_CHECKS = [
  {
    key: 'scope',
    statement: '① 改动不出本任务声明的 scope（同批兄弟任务、未开始的后续任务、回滚残留按各自规则豁免）。',
    zh: /scope/u,
    en: /scope/u,
  },
  {
    key: 'evidence-files',
    statement: '② 验收项点名的证据文件存在且真的非空（至少一个非空白字符；删除类条目不做存在性要求）。',
    zh: /证据文件/u,
    en: /acceptance item|evidence file/iu,
  },
  {
    key: 'probes',
    // 措辞跟着代码走：重探针在工作区没变时沿用上一轮结论、不重跑（`runHeavy`），
    // 所以「本轮实际执行」会比闸机严 —— 读者会以为插件这一轮偷懒了。
    statement: '③ 配置的探针全部由插件判定为通过：本轮执行或沿用的最近一次结果退出码全为 0（工作区没变的重复审计沿用上一轮结论，不重跑）；声明过探针却读不到定义判红（未知不等于通过）。',
    zh: /探针/u,
    en: /probe/iu,
  },
  {
    key: 'smoke',
    statement: '④ 卡上声明的项目冒烟命令（如有）在本次审计里通过，退出码 0。',
    zh: /冒烟/u,
    en: /smoke/iu,
  },
  {
    key: 'frozen-card',
    statement: '⑤ 冻结卡哈希未变（冻结的探针定义一并核对）。',
    zh: /冻结卡哈希/u,
    en: /frozen[- ](?:card|goal-card) hash/iu,
  },
  {
    key: 'real-change',
    // 空 diff 是放行的那一侧：判定是 `changed.length > 0 && 全在 evidence/ 里`。
    statement: '⑥ evidence/ 之外至少一条真实改动；声明 kind:docs 的任务每一处改动只能是 .md 或落在 evidence/ 里；一处也没改（diff 为空）时这一项不判红，判定权归探针与验收文件。',
    zh: /evidence\/`?\s?之外/u,
    en: /outside\s+`?evidence\//iu,
  },
] as const satisfies readonly AcceptanceCheck[]

/** 规范键数组：`ACCEPTANCE_CHECKS` 的派生，读者不必再抄一遍顺序。 */
export const ACCEPTANCE_CHECK_KEYS: readonly AcceptanceCheckKey[] = ACCEPTANCE_CHECKS.map(check => check.key)

/** 只接受 `never`：数组漏了一项时，下一行的实例化编译不过。 */
type MustBeNever<T extends never> = T

/**
 * 编译期自证：类型上的每个键，数组里都必须有对应的一项。
 *
 * 只加键、不加项 → `MissingKey` 不是 `never` → 这一行编译不过；只加项、用了没声明的键 →
 * 上面的数组自己编译不过。运行时的「恰好六项」再补上「两侧都加了」的那种漂移。
 */
export type AcceptanceChecklistCoversEveryKey = MustBeNever<
  Exclude<AcceptanceCheckKey, (typeof ACCEPTANCE_CHECKS)[number]['key']>
>

/**
 * 已退休的说法：任何一份拷贝写回它们就是漂移，命中即红。
 *
 * 两族：
 *   · 旧计数「五条 / 五项」—— 现在是六项；
 *   · 把 docs 任务说成「没有动 src/** 或 tests/**」—— 白名单语义（每一处改动只能是 `.md` 或
 *     落在 `evidence/` 里）已经取代它；那两个目录既不是全部也不是边界。
 *
 * 注意：`kind=refactor` 的「默认不改 tests/**」是**另一条规则**，不在这张表里 —— 它讲的不是
 * docs 任务能改什么，而是重构任务默认不碰测试。
 */
export const RETIRED_ACCEPTANCE_PHRASES: readonly { readonly pattern: RegExp; readonly why: string }[] = [
  { pattern: /五条确定性|五项确定性/u, why: '旧计数：任务级确定性验收现在是六项' },
  { pattern: /five deterministic|five checks/iu, why: '旧计数：现在是 six checks' },
  { pattern: /(?:没有动|没动|不动)\s*`?src\/(?:\*\*)?`?\s*[、，和或与]\s*`?tests\//u, why: 'docs 白名单是「.md 或 evidence/」，不是「只挡 src/ 与 tests/」' },
  { pattern: /touches neither\s+`?src\//iu, why: 'docs 白名单是「.md 或 evidence/」，不是「只挡 src/ 与 tests/」' },
]

/**
 * 退休扫描的豁免：一行「在讲过去」不等于「在写回旧口径」。
 *
 * 只有确实在**引用**那句旧说法才放过，两个条件必须同时成立：
 *
 *   1. 行里有「这是过去的话」的标记（{@link RETIRED_CITATION_MARKERS}）；
 *   2. 被命中的退休短语本身被引号 / 书名号包住，或者标记直接点明这是旧口径
 *      （{@link RETIRED_OLD_WORDING_MARKERS}）。
 *
 * 为什么不再用「一行里出现某个词就整行放过」：`used to` 在英文里是「被用来」
 * （`Five checks are used to accept a task` 讲的是现在），`earlier` 与 `历史台账`
 * 指的是「上文」「过往记录」—— 这三句都该判红，一豁免就等于让它们永远绿。
 * 所以 `used to` / `earlier` 不在任何一张词表里（spec 有一条结构断言钉住）。
 *
 * `previously` 同理收窄：单用它是「上文说过」，只有 `previously released` /
 * `in previous versions` 才是在讲旧版本（`As noted previously, five checks…` 判红）。
 *
 * `旧文档` 同属「明说旧」（判定表 H11），但它只进这张词表、不进
 * {@link RETIRED_OLD_WORDING_MARKERS}：H11 的绿仍要依赖「双引号确实包住短语」这一条，
 * 而不是被「明说旧」兜底成永远绿。
 */
export const RETIRED_CITATION_MARKERS =
  /历史|曾经|旧版|旧文档|旧口径|旧说法|旧表述|旧计数|旧标准|旧写法|曾用|previously released|in previous versions|formerly|historically/iu

/**
 * 明说「旧」的词：有它，即使没有引号，这句也是在引用旧口径。
 *
 * 例：「旧版曾用五条确定性」——旧版 + 曾用，说的是过去，放过；
 * 「按历史台账，任务验收是五条确定性」——只有「历史」，没有引号也没有「旧…」，
 * 讲的是现在，判红。
 */
export const RETIRED_OLD_WORDING_MARKERS =
  /旧口径|旧说法|旧表述|旧版|旧计数|旧标准|旧写法|曾用|曾经|previously released|in previous versions|formerly/iu

/** 引号与书名号：被它们包住的退休短语是在「引用」，不是在断言。 */
export const RETIRED_QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['《', '》'],
  ['"', '"'],
]

/**
 * 这次命中的退休短语被**同一对**引号包住了吗。`index` / `length` 是它在整行里的位置。
 *
 * 非对称引号（「」『』“”《》）：配对，不是「前后各出现过一次」—— 取短语前最后一个开引号，
 * 它对应的第一个闭引号必须落在短语之后。否则「历史台账见「附录」，任务验收是五条确定性检查，
 * 另见「后记」」这种句子会因为「前面有个「、后面有个」」被当成引用 —— 它其实是在断言。
 *
 * 对称引号（ASCII 双引号）：开与闭是同一个字符，`lastIndexOf` 会取到上一段的**闭引号**，
 * 于是「见"附录"，……五条确定性检查，另见"后记"」也被洗白成引用。改用**奇偶计数**：短语
 * 之前该字符出现奇数次 = 处在引号内（成立），偶数次 = 在引号外（不成立）。不能把 `"`
 * 从配对表里删掉 —— 删了它，真正被双引号包住的句子也会判红。
 */
export function retiredPhraseIsQuoted(line: string, index: number, length: number): boolean {
  return RETIRED_QUOTE_PAIRS.some(([open, close]) => {
    if (open === close) {
      let seen = 0
      for (let at = line.indexOf(open); at >= 0 && at < index; at = line.indexOf(open, at + open.length)) {
        seen += 1
      }
      return seen % 2 === 1
    }
    const opened = line.lastIndexOf(open, index - 1)
    if (opened < 0) return false
    const closed = line.indexOf(close, opened + open.length)
    return closed >= index + length
  })
}

/** 这一行的这次命中该不该放过：引用旧说法 → 放过；写回旧口径 → 红。 */
export function retiredPhraseIsExempt(line: string, index: number, length: number): boolean {
  if (!RETIRED_CITATION_MARKERS.test(line)) return false
  if (retiredPhraseIsQuoted(line, index, length)) return true
  return RETIRED_OLD_WORDING_MARKERS.test(line)
}

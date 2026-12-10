# review-5：收口确认（只读）

范围：只核 review-4 余下的 5 条（1 × P2、4 × P3）是否真关，以及这 5 处修复有没有引入新的 P0–P3。不做全量重评；没有重跑 R1–R10。
方法：改动的判定/文案逐行回代码核；注释、报告、文档一律当「主张」。未改任何文件（本报告除外），没跑 build/测试/pack——gate 采信父会话。

## 一、五条的结论

| 原条目 | 结论 | 关键证据 |
| --- | --- | --- |
| **P2** 探针文件读不到/形状不对的打回没挂「人修」标记，导航叫子会话去补运行目录里的文件 | **关上** | `loop.ts:1697`（形状不对）、`:1704-1714`（读不到）两处 now `missing: []` + `humanOnly: true`，与冻结卡那条（`:1720-1731`）同一处置；导航 `anchor.ts:219-222` 读 `last.humanOnly === true` 后印通用句并 `continue`，不再印「差这一项」；用例 `goal-supervisor-loop.spec.ts:2494-2506`（W1a/W1b）走「真删/真写坏文件 → 真审计 → 真导航」，`assertHumanOnly`（`:2485-2492`）同时断言 `passed=false`、`humanOnly=true`、`missing=[]`、导航无「差这一项/只补」、有「等发车人处理」 |
| **P3-1** `docs/27` 行 7 的「见洞 7」指错 | **关上** | `docs/27:23` 现写「见洞 8」；洞 8（`:47`）确实讲「冻结卡被改动时运行不会真停」，洞 7（`:46`）仍是 docs 白名单按扩展名 |
| **P3-2** 行 8 漏 G2 自动并入 tests 的例外；洞 4 措辞与「读不到就判红不看台账年龄」矛盾 | **关上** | 行 8（`docs/27:24`）补上例外，四条限定与代码逐条对得上：全是基线既有 `tests/**/*.spec.ts(x)` + 探针全过（含冒烟）+ 不撞他人写域 + 未满 3 次（`scope.ts:566-610`、`AUTO_TEST_SCOPE_LIMIT = 3` 在 `:542`；调用与审计落盘 `loop.ts:2085-2116`）；洞 4（`docs/27:43`）现在分开讲「这条只讲哈希」与「读不到不看台账年龄」，与 `frozenCardOk` 的 `probeSeed === undefined` 分支（`loop.ts:1448-1461`）和 `:1704` 的顺序一致 |
| **P3-3** `noRealChangeReason` 非 docs 分支没写「改 kind 要重新发车」；docs 分支落点没限 scope；注释讲改前的卡 | **关上** | `loop.ts:1584`「——卡跑起来就冻结，改 kind 要发车人改卡并重新发车——」；`:1569`「把文档写成 .md，且落在本任务 scope 里的路径上」；`:1571-1574` 注释改成「（交接技能那张基线任务的验收本轮已补上 docs/baseline.md，不再是它。）」。钉句同步：S1a 整句（`goal-supervisor-loop.spec.ts:2152-2166`）与 `TASK_KIND_LABELS.docs`（`shared/redline-card-plan.ts:59`）逐字一致；S1b 新增「落在本任务 scope 里的路径上」（`:2205`） |
| **P3-4** S1d 是装饰用例 | **部分** | S1d 真的能在「过滤条件只认 `evidence/**`」这一手下变红（下面问题 3 的逐条推导与 fix 自己的 M-W3 一致）；反例也独立。但 `filter` 里 `entry !== 'evidence'` 这一支（`loop.ts:1577`）仍然没有任何用例能打红它——见下面「三、剩下的那 1 条」 |

## 二、三个必答问题

### 1) `humanOnly`：三类都带、其它路径不误带、老台账读成否且字节不变

- **三类都带**：形状不对 `loop.ts:1697`；读不到 `:1708-1714`；冻结卡不一致 `:1720-1731`。三处都 `missing: []`（探针 id 与 64 位哈希都不进 missing）。
- **不误带**：`taskAcceptanceOf` 其余六条 return 全都没有这一位——越界 `:1733-1740`、探针未过 `:1741-1750`、冒烟未过 `:1754-1761`、**真缺证据文件 `:1762-1779`**、只写证据 `:1789-1798`、docs 越界 `:1803-1813`、通过 `:1815`。全仓 grep `humanOnly` 只有 `loop.ts:1538/1697/1712/1729/2230`、`schema.ts:215`、`anchor.ts:219` 与用例；没有任何第二个装配点。真缺证据那条的反例由 `anchor.spec.ts:347-356`（S2c）钉住：它仍印「差这一项：evidence/t1/report.json」与「只补上面」——若这条路径误带该位，导航会换成通用句，S2c 必红。
- **改名后老台账读成否、字节不变**：落盘只在为真时写（`loop.ts:2230` 用 `...(acceptance.humanOnly === true ? { humanOnly: true } : {})`），通过记录（`:2169`）与被拒记录的老形态都不多一个键；事件 `acceptance.rejected`（`:2214-2217`）只有 reason/missing，字节不变。读侧 `store.ts:366-373` 是裸 `JSON.parse(text) as T`，没有 schema 校验或字段清洗，所以老台账（无论缺这一位还是带过上一轮的临时名）都读成 `undefined` → `anchor.ts:219` 的 `=== true` 为假 → 走旧文案（`RETRY_STEP`/`REASON_STEP` 与改动前逐字相同，`anchor.ts:131-132`）。仓里已无 `cardTampered` 残留（只有历史报告里出现）。

### 2) anchor 通用下一步句对三类都成立，且不再只对一类成立

- 现句（`anchor.ts:144`）：「下一步：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），处理完重新发车。」三类事实（改卡 / 补回探针文件 / 改回探针文件形状）都归到「发车人处理」，句子里没有「冻结卡被改动」这类只对一类成立的措辞；用例反向盯住这一点：`anchor.spec.ts:292-293` 断言整句，并 `assert.doesNotMatch(/下一步：冻结卡被改动/)`；同处还有 `doesNotMatch(/已停/)`，没有兜底的停机承诺。
- 一处措辞偏紧（nit，不计 P）：对「探针文件读不到/形状不对」这两类，把文件补回来就够，运行不必重新发车——reason 自己写的是「把 probes/<任务>.json 补回来…，**或**重建运行重新发车」（`loop.ts:1604-1608`、`:1616-1620`），而通用句收尾说「处理完重新发车」。它不造成错误通过，也不会把人指错方向（重建运行始终可行），只是比必要动作多一步；要一律成立可改成「处理完再跑一遍（补文件的补文件，卡被改动的重新发车）」。

### 3) S1d 能否被「只认 `evidence/**`」打红；反例是否独立

- **能打红**。把 `loop.ts:1577` 改成只挡 `evidence/**`（等价于 `entry !== 'evidence/**'`），三张卡的效果：`scope: ['evidence/t1/','src/**']` → hint 变成「evidence/t1/、src/**」，`endsWith('…：src/** …')` 失败；`['./evidence/t1/','src/**']` 同上（`normalizeScopePath('./evidence/t1/')` = `evidence/t1`）；`['evidence/**','src/**']` 仍绿。即 `goal-supervisor-loop.spec.ts:2172-2185` 前两条变红——与 fix 报告 11.4 的 M-W3 一致。S1a（`:2152-2166`）在这手下仍绿，说明这红确实来自新增的那两条，不是 S1a 的余荫。
- **反例独立成立**：`:2187-2194` 用 `scope: ['evidence/t1/','docs/t1.md']` 断言 hint 里必须出现 `docs/t1.md`。它挡的是「过度过滤」这一手：若过滤条件改成只点名 `*/**` 形式的目录（或把单文件条目一律丢掉），三条正面用例全绿（它们的非证据条目恰好都是 `src/**`），只有这条反例会红。反过来，「只认 `evidence/**`」这一手打不红反例（那时 `docs/t1.md` 照样被点名），两条缺口正好互补。

## 三、剩下的那 1 条（P3）

### [P3] `src/host/goal-supervisor/loop.ts:1577` —— `entry !== 'evidence'` 这一支没有测试能打红它，而它正是 review-4 点名的两种写法唯一的守卫

- 事实：过滤是 `entry !== 'evidence' && !entry.startsWith('evidence/')`。`normalizeScopePath` 会把 `./evidence/` 折成 `evidence`（`shared/redline-scope.ts:32-42`：空段与 `.` 段都被丢掉），所以 `evidence` 与 `./evidence/` 两种写法只靠前半个条件挡；`startsWith('evidence/')` 对它们都是假。
- 用例现状：S1d 的三张卡是 `evidence/t1/`、`./evidence/t1/`、`evidence/**`（`goal-supervisor-loop.spec.ts:2172`），三者折完都带 `evidence/` 前缀，只测到后半个条件。全仓没有任何用例用 `scope: ['evidence']` 或 `['./evidence/']`（grep `非证据的路径` 只有 S1a、S1d 四处；grep `scope: ['evidence'` 无命中）。fix 报告 11.4 的 M-W1a/M-W3/M-W2a/M-W2b 四条变异也都没碰这个分支。
- 后果：删掉 `entry !== 'evidence' &&` 后两个 spec 仍全绿（S1a 默认卡里是 `evidence/**`，由后半条件挡；S1d 三张卡同理；反例里证据条目是 `evidence/t1/`）。这是一张卡真的写 `scope: ['evidence']` 或 `['./evidence/']` 时（`isSafeScopePath` 允许，`isBroadScopePath` 也不拦）唯一会提醒它的分支，破了没人知道。
- 最小修法（一行级）：在 S1d 的循环里再加两项 `'evidence'` 与 `'./evidence/'`（期望 hint 只剩 `src/**`），或单独加一条用 `scope: ['./evidence/','docs/t1.md']` 断言 hint 里既无 `evidence` 也无 `docs/` 之外的误报。
- 不升级的理由：不会造成错误通过、不会丢数据，最坏是把证据目录当成可落产出的路径点名一句（提示多一行噪音，且只在这两种少见写法下出现）；与 review-4 给 S1d 定级同一把尺子（断言扛过变异 = 装饰），所以仍是 P3。

## 四、本轮修复没有引入的新缺陷（逐项核过，记 3 条 nit）

1. **`docs/27:23` 的引号略宽（nit）**：行 7 写「…一律「按卡无法通过验收、不交子会话去补」」。后四个字三类都成立；但「按卡无法通过验收」这句原文只出现在冻结卡两条 reason 里（`loop.ts:1724`、`:1637`），探针文件那两条印的是「未知不等于通过…」（`:1604-1608`、`:1616-1620`）。判定与导航处置三类一致，只是引文对两类不是逐字——建议把引号收成「一律按卡过不了验收（humanOnly）」或去掉引号。不造成错误通过，不单列 P。
2. **`docs/27:24` 的指针差一跳（nit）**：`decideAutoTestScope` 定义在 `scope.ts:566`，`loop.ts` 只是 import（`:41`）并调用（`:2094`）；表里写「`loop.ts` 的 `decideAutoTestScope`」，grep 一跳就能落到定义，不算死指针。
3. **多条 humanOnly 打回时通用句重复（nit）**：`anchor.ts:216-222` 对每条打回各印一次通用句，句中不带任务 id；两条都为 humanOnly 时会出现两行完全相同的「下一步」，只能靠上面「没过（T1）」「没过（T2）」定界。`reasonStepOf`/`retryStepOf` 已经带前缀（`anchor.ts:147-157`），这一句没带只是不整齐。

另核过、**未**计入的三处（都是真规则，与文档一致）：`docs/27:51` 的「169 行 / 6,471 字」——我按 `HANDOFF_SKILL_CONTENT` 实测正文 169 个换行、6,357 字符，加上 `{{CARD_LINT}}` 被真实绝对路径替换的增量正好落到 6,471，是加完示例卡验收之后的数，不是旧值；行 7 的「哈希覆盖 goal/验收/纪律/任务表/kind/探针定义」与 `guardHashOf` 入参（`create.ts:988-995`）一致；行 1 的「读不到/形状不对判红」与 `loop.ts:1695-1714` 一致。

## 五、收敛判断

5 条里 4 条关上（P2、P3-1、P3-2、P3-3），1 条部分（P3-4：主体已修好，`entry !== 'evidence'` 那一支仍是装饰）。没有发现这 5 处修复引入新的 P0–P3；三条 nit 都不改变任何闸机结论。docs/27「还开着的洞」8 条按约定未重复计入，逐条抽查仍与代码一致。

**还剩 1 条 P0–P3（0 条 P0、0 条 P1、0 条 P2、1 条 P3）。**

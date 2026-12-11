# R13b · 定向确认（review-r13 五条 + 「谁在判」清扫）

只读评审：没有改被测文件，也没有跑任何 spec（gate 由父会话跑）。固定点：本 worktree HEAD=`2964b7a`，工作区带着未提交改动（14 改 + 5 新增）。文中「实测」的段长/实字数，是用一个只读 node 片段复刻 `acceptance-checklist-drift.spec.ts` 的 `normalize` 与切段逻辑算出来的，不写盘、不跑 vitest。

一句话结论：**五条里四条完全关上；P2-2 的主缺口（只扫切段窗口）关上，但留了两个窄口；「谁在判」12 处改得对，可清扫漏了两处当前文档，清扫本身没关上。**

---

## 一、P2-1 · 规范键 + 六个夹具

### 1. 九条打回分支的键归类：逐条核过，没有语义错误

| 分支（`loop.ts`） | 返回的键 | 判定 |
| --- | --- | --- |
| 探针文件形状不对 `:1680` | `probes` | 对：③ 是「探针」这一项 |
| 声明过探针却读不到定义 `:1690` | `probes` | 对：③ 原文就写了「读不到定义判红」 |
| 冻结卡不一致（含探针定义被改）`:1700` | `frozen-card` | 对：⑤ 原文就写了「冻结的探针定义一并核对」 |
| 改动越出 scope `:1781` | `scope` | 对：① |
| 探针未全过 `:1792` | `probes` | 对：③ |
| 冒烟未过 `:1804` | `smoke` | 对：④ |
| 证据文件缺失/为空/只有空白 `:1831` | `evidence-files` | 对：② |
| 只改了 `evidence/` `:1849` | `real-change` | 对：⑥ 第一句 |
| docs 白名单越界 `:1865` | `real-change` | 对：⑥ 第二句 |

docs 白名单与「只写证据」同归 `real-change` 是合理的，不是凑数：权威表述 ⑥ 本身就是一句两义（`src/shared/redline-acceptance-checklist.ts:94`）——「evidence/ 之外至少一条真实改动」＋「声明 `kind:docs` 的任务每一处改动只能是 `.md` 或落在 `evidence/` 里」。两条分支各自命中这半句，键归同一项与规范表述一致。九条 `return` 全部带键（通过那条不带，`spec:454-458` 钉着）。

### 2. 「新增第七类必须同时改键清单+数组才会绿」：成立，但「才绿」比这句话长

- **只加数组项、不加键清单**（m10）：`tsc` 直接红 `error TS2322: Type '「seventh」' is not assignable to …`，证据在 `evidence/retro/r13/mutations.json` 的 m10。
- **只加键清单、不加数组项**：shared 的编译期自证（`:103-114`）会让 `AcceptanceChecklistCoversEveryKey` 实例化报 `TS2344`；即使不跑类型检查，漂移 spec `:210-211` 的两条长度/顺序断言也会红（`ACCEPTANCE_CHECK_KEY_LIST.length` 变 7）。这一半没有变异记录，是静态推的（见「不是 P 的观察」）。
- **两处都加**（m9）：`8 failed`——红的是「规范键恰好六项」＋七份拷贝各一条（每份缺第七个锚点）。之后还要改 `EXPECTED_KEYS`、`FIXTURES`、七份拷贝、`docs/27` 的计数，才会全绿。

所以「必须同时改两处才会**编译**通过」成立；「两处一改就绿」不成立，后面还有四道。反过来，「同一项里再拆一个分支、复用已有键」抓不到——这正是 `docs/27` 第 10 条已知边界，按收敛规则不计。

### 3. 一个 P3（新）：夹具没有把「实际返回的键」与「这一条该返回的键」绑在一起

`tests/channel/acceptance-checklist-drift.spec.ts:434-451` 只做三件事：每条夹具确实打回、理由匹配、把所有 `result.check` 收进集合后断言六个键各出现一次。`fixture.check` 只在前一条用例（`:429-432`）里用来核对「夹具声明顺序」，**从来没有和 `result.check` 比过**。

于是把 `scope` 与 `smoke` 两条分支返回的键互换，这组用例仍然全绿：六个键依旧各一次、理由也没变。今天九条映射我逐条读过代码，没有语义错误；但「键归类」这件事本身没有机器守，只有人读。补一行 `assert.equal(result.check, fixture.check)` 即可。

---

## 二、P2-2 · 整份文件扫描 + 历史豁免 + 自含性下限

### 1. 整份文件扫描：确实改了

`retiredHitsOf`（`spec:192-203`）逐行扫 `source`，而 `source` 是 `sourceOfFile(copy)` 读出的整个文件（`:277`），不再是切出来的窗口。我按四条模式扫了七份全文：**零命中**，与报告一致。

### 2. 豁免词：两个方向都有问题（按当前影响记 P3）

豁免是行级的：`RETIRED_PHRASE_EXEMPTION = /历史|曾经|旧版|earlier|previously|formerly|used to/iu`（`shared:140`），一行里出现任一 token，整行的退休检查就跳过。

- **review 自己举的那个「正确历史叙述」仍然被报红**：「旧口径是『不动 `src/**` 与 `tests/**`』，现在改白名单」不含任何豁免词（`旧口径` 不等于 `旧版`），实测仍 `REPORT`。`spec:253-258` 的正例写的是「旧版口径…」，所以这条缺口不会被自己的用例发现。
- **真该红的可以被免掉**：`Five checks are used to accept a task` 命中 `used to`（英文里 `is used to` 是「被用来」，不是「曾经」）；`按历史台账，任务验收是五条确定性检查` 命中 `历史`；`As noted earlier, five checks decide a task` 命中 `earlier`（英文 `earlier` 常指「上文」）。这三句都会跳过检查。

为什么不是 P2：P2-2 的主缺口是「只扫切段窗口」（常量承诺的是任何一份拷贝），这一条已经关上；上面两个窄口今天在七份文件里零命中，属于下一次写文档时的坑，所以按 P3 记。

### 3. 自含性下限：能挡住 m7，但挡不住「单项被掏空」（P3）

实测七份（复刻 spec 同一套 `normalize` / `meaningfulLengthOf`）：

| 拷贝 | 段长 | 六项实字数 |
| --- | --- | --- |
| user-guide | 344 | 11 / 24 / 58 / 8 / 11 / 130 |
| design-doc | 469 | 38 / 39 / 61 / 12 / 31 / 132 |
| readme-en | 564 | 10 / 81 / 42 / 43 / 58 / 96 |
| readme-zh | 203 | 11 / 12 / 18 / 12 / 11 / 60 |
| agents-contract | 313 | 20 / 13 / 14 / 21 / 37 / 99 |
| runtime-skill | 251 | 11 / 19 / 50 / 11 / **7** / 81 |
| implementation-comment | 1422 | 71 / 104 / 266 / 54 / 87 / 232 |

下限 `MIN_ITEM_CHARS = 6`（`spec:70-71`）确实能挡住 m7 那种「六项全压成词 + 指路」。但逐项窗口是「本项锚点 → 下一项锚点」，有两个盲点：

- **① 的解释在锚点之前**（「改动不出本任务声明的 `scope`」的 `scope` 在句尾），窗口只从 `scope` 开始，所以 ① 可以只剩 `scope` 两个字，靠下一项开头补足 6 个实字；
- **⑥ 是最后一项**，窗口一直到段尾，把「任一项不过，任务保持 IN_PROGRESS…」这句收尾话也算进 ⑥ 的实字数，所以 ⑥ 可以只剩 `evidence/ 之外`。

实测：把 `docs/12` 的 ① 压成 `` `scope` ``、⑥ 压成 `` `evidence/` 之外 `` 后，逐项仍是 `[11,24,58,8,7,121]`、段长 319，**仍然全绿**。整段 ≥60 这条单独也挡不住——m7 的压缩稿有 80 字，过 60，只被逐项那条拦住。用例标题写「每一项都说得清」，实际验的是「每两个锚点之间还有字」。

---

## 三、P3-1 / P3-2 / P3-3

### P3-1 · ⑥ 的空 diff 放行：三处补了，三份摘要没补——取舍我认

- 已补：`shared:94`（权威）、`src/host/handoff-skill.ts:215`（模型真正读的）、`loop.ts:1726-1728`（实现者读的）；`docs/12:151`、`docs/17:49-50` 本来就有。
- 没补：`README.md:124`、`README.zh.md:124`、`AGENTS.md:12`。
- 认的理由：三份是摘要（一整段 / 一句括号），把边界抄进去只会变第二份手册；review-r13 原文也写的「README / AGENTS 是摘要，可留」。行为侧真正会被读到的两处（技能正文、实现注释）都补了，用户指南与设计稿本来就有。
- 附带一句（不算 P）：同一个「摘要不动」的理由套到 ③ 上就不太成立——`README.zh.md:124` 还写着「配置的探针全部由插件实际执行」，`README.md:124` 还写着「every configured probe was run by the plugin」，这正是 P3-2 点名要改的那半句（重复审计会沿用 heavy 的上一次结论）。要补，加「或沿用上一轮」四个字即可。

### P3-2 · ③ 的措辞：与代码一致

`shared:75` 现在是「本轮执行或沿用的最近一次结果退出码全为 0（工作区没变的重复审计沿用上一轮结论，不重跑）」。代码是 `runHeavy = !priorRequiredPass || scopeMoved`（`loop.ts:2025,2031`）＋ `results[probe.id] = outcomes ?? prior ?? 'unknown'`（`:2053-2056`），语义对得上。`docs/12:151`、`docs/17:46` 同步了。

小偏差：review 建议写「heavy 探针沿用」，实现里只写「重复审计沿用」，而轻探针其实每轮都跑。读者不会因此得到反向结论（前一句已经写了「本轮执行或沿用」），不另计 P。

### P3-3 · R1 的逐字守卫：补了

`spec:485` `assert.equal(result.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')`；同一句话在 `tests/channel/goal-supervisor-v2-determinism.spec.ts:397` 也是新句。7 条前缀匹配没有按「顺手」收成整句，但现在 R1 已逐字钉住，那 7 条只是冗余，不另计。

---

## 四、「谁在判」清扫

### 1. 12 处改后的句子：抽查了 8 处，全部与代码一致

| 位置 | 改后的话 | 对代码 |
| --- | --- | --- |
| `docs/12:15` | 插件自己判六项（不调用模型）；模型只在里程碑与最终收口验收 | 对 |
| `docs/12:149` | 同上，加「判据只有一套」 | 对 |
| `docs/12:197` | L2 行：自己判六项（不调用模型） | 对 |
| `README.md:75` | judges each task itself with the six checks (no model in the loop) | 对 |
| `README.zh.md:75` | 自己按冻结卡做六项确定性判定（全程不调用模型） | 对 |
| `i18n:357/359` | 不填也照样按六项确定性核对收尾（插件自己判） | 对 |
| `i18n:701` | 验收仍按六项核对，由插件判定，不靠模型 | 对 |
| `i18n:1072/1074/1404`、`demo:629` | 英文/演示同一句改法 | 对 |

判据核对：全仓 `prepareCall` 的调用点只有三处——发车体检连通性 ping（`src/host/redline-preflight-ops.ts:480`）、视觉见证（`src/host/goal-supervisor/visual.ts:431,442`）、里程碑/最终收口（`src/host/goal-supervisor/milestone.ts:474-478`，内核在 `evaluator.ts:1117`）；`taskAcceptanceOf` 所在的 `loop.ts` 里没有任何 `prepareCall`，任务级验收不调模型。

### 2. P2：清扫漏了两处当前文档——英文 README 的同一个功能条目，与 PRODUCT.md

- **`README.md:41`（在清扫声明的扫描范围内，两份 README 之一）**：仍然写着「has an independent evaluator (following the main session by default, or an explicitly selected model for a second opinion) judge the task against the frozen card」。同一条目还说「neither a code change nor a new completion declaration」（完成声明已删除，`docs/25:7` 与 v2 determinism 用例都把它当退休机制）。中文同一条 `README.zh.md:41` 已经改成「并做六项确定性核对」，英文没跟上。
- **`PRODUCT.md:34`（扫描范围外，但是当前定位文档）**：同一句「an independent evaluator judges the task against a frozen goal card」。
- 这正好印证了报告 §12.5 的自评：这类事实陈述没有机器门禁，只能靠人扫；而人扫只扫到了表格行（`README.md:75`），漏了同一个文件更靠前的功能段。因为 `README.md:41` 在声明的扫描范围里，我按 P2 记；`PRODUCT.md:34` 是同一缺陷的第二处。

---

## 五、不是 P 的观察（不计数）

- 报告 §9.2 写「实测七份当前的最小值是 7（runtime-skill 的 ④）」：7 个实字的是 ⑤（冻结卡哈希），④（冒烟）是 11。段长与数值本身对，编号错了一位。
- 「只加键清单、不加数组项」这一半没有变异记录（`mutations.json` 只有 m10 的另一种半改法）；结论是我按类型别名与运行时断言静态推的，不是实测。
- K1–K6 只直接覆盖了六条打回；`probeFileMalformed` 与 `unreadableProbes` 两条 `:1680/:1690` 的键映射没有夹具直接断言（理由与 `check` 都在代码里读过，没有语义错误）。

---

## 六、计数

P0=0 P1=0 P2=1 P3=3

还剩 P0–P3 共 4 条：P0 0 / P1 0 / P2 1 / P3 3。
---

## 七、第二轮确认（H4 偏差 / 逐项窗口 / m14）

固定点：工作区已含本轮 W1–W4 改动（`PRODUCT.md`、`README.md`、`README.zh.md` 也在其中）。只读复核，未跑 spec；H 判定表与窗口数字用只读 node 片段调真实模块 / 复刻 spec 逻辑得到。

### 1. H4 偏差：意图接受，实现有两处比说明宽

- **接受「明说旧就不强求引号」这一档。** H4 自己写着「旧版曾用」，引号是排版不是语义；要求引号会把一句正确的历史句判红。
- 行级余量与「同行只看第一处」已在 docs/27 第 11 条（`:53`），按收敛规则不计。
- **P3**：`retiredPhraseIsQuoted`（`src/shared/redline-acceptance-checklist.ts:176-180`）只查「短语前出现过开引号、短语后出现过闭引号」，不查这对引号是否包住短语，与它自己的注释（`:173-174`「别处的引号不会把一句裸漂移洗白」）相反。实测「历史台账见「附录」，任务验收是五条确定性检查，另见「后记」」= 绿。修法：取短语前最后一个开引号，它对应的第一个闭引号必须落在短语之后。
- 附带（不另计）：`previously` 保留在两张词表里（`:149`、`:159`），与删掉 `earlier` 的理由同型；`As noted previously, five checks decide a task` 实测绿。建议收成 `previously released|in previous versions`。
- 若要收窄 H4：把 old-wording 标记限制在命中短语的同一句 / 前 20 字；H4 仍绿，代价是跨句历史句要写成同一句或加引号。

### 2. P2：关上了

- `README.md:41` 已改：`decides the task itself with the six deterministic checks … (no model in the loop)` ＋ `a model judges only at milestone and final acceptance`；`new completion declaration` 换成「3 轮 diff/probe 哈希都没变 → 暂停」（代码 `STALL_LIMIT=3`、`loop.ts:2298` 的 `streak` 与 `:2332-2344` 的 `stall.paused`，任何一处改动或探针翻转归零）。
- `PRODUCT.md:34` 同句同改，`:55` 的能力清单也不再自相矛盾。
- 与 `README.zh.md:41` 语义一致：两边都是「插件自己判六项、模型只在里程碑 / 最终收口」；中文把「模型只在里程碑 / 最终收口」写在 L2 行（`:75`），feature 段没重复，是详略不是矛盾。
- m15 证明它仍只有人读（spec + `check-docs` 全绿），与 §12.5 记的边界一致，不算回归。

### 3. 逐项窗口：能被绕过（P3）

`positions` 对整段做 `search`（`spec:369-377`），取每项锚点的第一次出现；某项窗口的终点是下一项锚点的第一次出现。所以前一项只要在解释里写了下一项的锚点、中间隔 ≥12 个实字，下一项就可以被掏空而全绿。

实测（复刻 spec 逻辑，`docs/12`）：把 ② 压成「② 证据文件」、在 ① 末尾加「，证据文件也要按 scope 查」后，逐项 `[15,20,58,18,22,125]`，全 ≥12。反向也会假红：② 若写成「证据文件由探针核对」，窗口只剩「证据文件由」=4，会红，虽然句子完整。

现实中的删 / 压缩（m7 / m12 / m13）仍红；这是关键词 tripwire 的边界，不是回归。修法二选一：按 ①–⑥ 枚举 / 英文分号切项（项号就是边界），或把这条写进 docs/27 第 12 条。按现在状态记 P3。

### 4. K 夹具键相等：m14 成立

`spec:533-537` 的 `assert.equal(check, fixture.check)` 会在互换时红：m14 把 scope 与 smoke 两条 return 的键互换，K1 返回 `smoke` ≠ `scope`，消息「带回的键是」。`mutations.json` 的 m14 = 1 failed / 21 passed，messageMatched。若连 `FIXTURES` 的声明也一起换，`spec:519-522` 的 deepEqual 会红；只有连 `EXPECTED_KEYS` 一起改才逃得掉，那是要人读的 oracle，不再属于闸机。

P0=0 P1=0 P2=0 P3=2

还剩 P0–P3 共 2 条：P0 0 / P1 0 / P2 0 / P3 2。
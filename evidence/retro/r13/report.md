# R13 · 「六项验收」拷贝的机器比对 + 打回文案

结论：七份拷贝各自自含（保留重复），六项的键与顺序收进 `src/shared/redline-acceptance-checklist.ts` 一处权威；
`tests/channel/acceptance-checklist-drift.spec.ts` 逐份比对（16 条用例）。首跑抓出一处真实漂移（实现注释把 ④ 冒烟与 ⑤ 冻结卡哈希写反）
与一处过时指针，均已按规范顺序改正。按 lead 决定补了两项：`docs/17` §3 纳入为第七份；打回文案改成点名三种状态
（缺失 / 为空 / 只有空白字符）。六条变异各自只红该红的那一条。

## 1. 规范键与顺序（唯一权威）

`src/shared/redline-acceptance-checklist.ts` 的 `ACCEPTANCE_CHECKS`，顺序即机器比对顺序：

| # | key | 权威表述（中文，每项一句） |
| --- | --- | --- |
| ① | `scope` | 改动不出本任务声明的 scope（同批兄弟任务、未开始的后续任务、回滚残留按各自规则豁免）。 |
| ② | `evidence-files` | 验收项点名的证据文件存在且真的非空（至少一个非空白字符；删除类条目不做存在性要求）。 |
| ③ | `probes` | 配置的探针全部由插件判定为通过：本轮执行或沿用的最近一次结果退出码全为 0（工作区没变的重复审计沿用上一轮结论，不重跑）；声明过探针却读不到定义判红（未知不等于通过）。 |
| ④ | `smoke` | 卡上声明的项目冒烟命令（如有）在本次审计里通过，退出码 0。 |
| ⑤ | `frozen-card` | 冻结卡哈希未变（冻结的探针定义一并核对）。 |
| ⑥ | `real-change` | evidence/ 之外至少一条真实改动；声明 kind:docs 的任务每一处改动只能是 .md 或落在 evidence/ 里；一处也没改（diff 为空）时这一项不判红，判定权归探针与验收文件。 |

同一模块给两套机器锚点（`zh` / `en`）与 `RETIRED_ACCEPTANCE_PHRASES`（退休说法）。测试只引用这个模块；
规范顺序在测试里另写一份 `EXPECTED_KEYS` 常量，避免「数组自己换了顺序也测不出来」。

## 2. 七份拷贝的清单与语言标记

| id | 文件 | 读者 | 语言标记 | 测试切出的段落 |
| --- | --- | --- | --- | --- |
| `user-guide` | `docs/12-user-guide.md` | 用户指南 | 中文 | 「任务验收是确定性的（六项）」→「任一项不过」 |
| `design-doc` | `docs/17-goal-supervisor-design.md` §3 | 督导运行设计 | 中文 | 「## 3. 任务级验收：六条确定性检查」→「六条都过才 DONE」 |
| `readme-en` | `README.md` | 英文 README | 英文 | 「Task acceptance is deterministic.」→「A failed check leaves」 |
| `readme-zh` | `README.zh.md` | 中文 README | 中文 | 「任务验收是确定性的。」→「任一项不过」 |
| `agents-contract` | `AGENTS.md` | 维护契约 | 英文 | `decides task acceptance deterministically (` → `), and a passing task is committed` |
| `runtime-skill` | `src/host/handoff-skill.ts` | 运行时技能正文（模型真的读到） | 中文 | 「任务验收只做确定性核对：」→「里程碑与最终收口」 |
| `implementation-comment` | `src/host/goal-supervisor/loop.ts` | 实现注释（`taskAcceptanceOf` 头注释） | 英文 | `The six deterministic task-level checks, in one place.` → `*/` |

4 中文 + 3 英文；测试里语言分组、份数（7）、id 顺序都写死，少一份即红。

## 3. 首跑暴露的真实漂移与逐处修正

### 3.1 实现注释把 ④ 与 ⑤ 写反了（`loop.ts`）

改前：`④ the frozen goal-card hash … ⑤ the project-level smoke command …`。规范顺序是 ④ 冒烟、⑤ 冻结卡哈希
（其余六份都是这个顺序）。首跑红：`implementation-comment 顺序漂移：「frozen-card」排到了「smoke」前面`。
改后：④ 冒烟、⑤ 冻结卡哈希并重新编号；同时补一句「编号与含义来自共享清单，不是分支执行顺序」
（冻结哈希其实在跑探针之前就判了，注释若自称执行顺序会误导人）。

### 3.2 模块头注释的指针过时（同一文件）

改前：「the authoritative list (and its numbering) lives on `taskAcceptanceOf`, never in a second copy here」。
现在权威是共享模块，而 `taskAcceptanceOf` 的头注释正是七份拷贝之一 —— 自相矛盾。
改后：指向 `shared/redline-acceptance-checklist.ts`，并说明下面是自含的那一份。

### 3.3 其余五份：实测无漂移

`docs/17`、`README.md`、`README.zh.md`、`AGENTS.md`、`handoff-skill.ts` 首跑即通过：六项齐全、顺序一致、无退休说法。
任务预判的「README 英文表述 / AGENTS 括号句」漂移在此前轮次已修掉，本轮实测为零。

## 4. 测试自身的两处读法（不是放宽断言）

- 退休名单中文条原写成「没有 + 不动」，与「没有动」不合 → 改成「没有动 / 没动 / 不动」。
- 拷贝是折行源码（注释每行带 ` * `，技能正文里的反引号在源码里写作「反斜杠 + 反引号」）→ 切段后统一归一化：
  还原反引号转义、把行首 `*` 装饰与换行压成空格。只动空白与转义，不动词句，退休说法照样认得出。

## 5. 判定表 D1–D4（oracle）

| 编号 | 要求 | 结果 | 证据 |
| --- | --- | --- | --- |
| D1 | 任一拷贝删掉第六项 → 该拷贝用例红，其余绿 | 符合 | m1（docs/12）/ m5（docs/17）各自 `1 failed / 15 passed`，只红那一份 |
| D2 | 任一拷贝调换 ③ 与 ④ → 该拷贝用例红 | 符合 | m2：`1 failed / 15 passed`，红的是 `readme-en` |
| D3 | 任一拷贝写回「五条确定性」 → 红 | 符合 | m3（`five checks`）：`1 failed / 15 passed`，红的是 `agents-contract` |
| D4 | 全部修正后全绿，七份都被覆盖（缺一份要红） | 符合 | 新 spec `16 passed`；份数 + id + 语言分组断言；m4 少一份 → 覆盖用例红 |

## 6. 变异实测（6 条，每次都只红该红的一条）

`node evidence/retro/r13/mutate.mjs` 每次只改一处、跑 spec、无论结果都还原并逐字节核对；原始输出在 `evidence/retro/r13/mutations.json`。

评审修复后又加了 m7–m10 四条（其中一条跑 `tsc --noEmit`），表见 §9.6。

| 变异 | 改动 | 实测 |
| --- | --- | --- |
| m1 | `docs/12` 删掉 ⑥ 整句 | `1 failed / 15 passed`，红的是 `user-guide` |
| m2 | `README.md` 调换 ③ 探针 / ④ 冒烟 | `1 failed / 15 passed`，红的是 `readme-en` |
| m3 | `AGENTS.md` 插入 `five checks` | `1 failed / 15 passed`，红的是 `agents-contract` |
| m4 | 测试清单删掉 `readme-zh` 一项 | `1 failed / 14 passed`，红的是「拷贝清单恰好七份，七份都被覆盖」 |
| m5 | `docs/17` §3 删掉第 6 条 | `1 failed / 15 passed`，红的是 `design-doc` |
| m6 | 打回文案退回旧句 | `1 failed / 15 passed`，红的是 R3「只有空白字符」 |

m6 只红 R3 是符合判定的：旧句「缺失或为空」本来就含「缺失」「为空」，缺的正是第三种状态。

## 7. 打回文案：三种状态都说出来

六份（现七份）拷贝是摘要，「非空」是合理的简写；会被误解的是被打回时看到的那句话 —— 一个只装了空格的文件夹具上
已经「不是为空」。所以只改一处（`taskAcceptanceOf` 的 reason）：

改前：`验收项对应的证据文件缺失或为空`
改后：`验收项对应的证据文件缺失、为空、或只有空白字符`

判定表：

| 编号 | 夹具状态 | 期望 | 实测 |
| --- | --- | --- | --- |
| R1 | 文件不存在 | 文案含「缺失」，`missing` 点名该路径 | 符合 |
| R2 | 零字节 | 文案含「为空」 | 符合 |
| R3 | 只有空白字符（空格 / 制表 / 换行） | 文案含「只有空白字符」 | 符合 |
| R4 | 有内容 | 通过，不出现这句打回文案 | 符合 |

为跟这句话对齐，两处既有断言做了同步（都是同一件事的另一种写法，不是放宽）：
`goal-supervisor-v2-determinism.spec.ts`（3 条正则改成 `/证据文件缺失/`，1 条逐字相等改成新句）、
`goal-supervisor-r11-r14.spec.ts`（4 条同样改法）。

## 8. 跑过的检查

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新 spec | `vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` | 16 passed |
| 相关 spec | 新 spec + `handoff-skill` + `goal-supervisor-loop` + `goal-supervisor-anchor` + `goal-supervisor-r11-r14` + `goal-supervisor-v2-determinism` + `doc-drift-scan` | 7 files / 258 tests 全绿 |
| 类型 | `pnpm run typecheck` | 通过 |
| lint | `pnpm run lint` | 0 warnings / 0 errors（371 文件） |

未跑：`build`、全量 `verify`、四项目全量 `pnpm test`（按分工禁则）。

评审修复后（§9）复跑的数字变成：新 spec 21 条、相关 7 个 spec 263 条，见 §9.7。

## 9. 评审修复（review-r13：P2×2 / P3×3，五条全修）

五条都改完了，另加四条变异实测（m7–m10）。结论先给：拷贝漏项 / 换序会红，拷贝退化成「六个词 + 指路」会红，
代码新增一类检查也会红 —— 最后这条原来完全没有人守。

### 9.1 W1（P2）— 让「拷贝落后于代码」也能变红

**改法（评审方案①）。**

1. `TaskAcceptance` 加 `check?: AcceptanceCheckKey`：`taskAcceptanceOf` 的每条打回各填一个规范键，多对一没关系。
2. 规范键的联合类型改为从 `ACCEPTANCE_CHECK_KEY_LIST`（`as const`）派生，`ACCEPTANCE_CHECKS` 用
   `as const satisfies readonly AcceptanceCheck[]` 绑到同一个类型，另加一条编译期自证：数组漏了一项时，
   那个类型别名实例化直接报 `TS2344`（实测红，不是装饰）。
3. 新 spec 加六类打回夹具 K1–K6，断言「六个键各被打回过一次、没有一个是死的」，并把「恰好六项」与键清单长度 6
   一起钉住；另有一条「通过的判定不带键」，以及一条 docs 白名单分支（同一项的第二条分支也带 `real-change`）。

| 规范键 | 打回分支（`taskAcceptanceOf`） |
| --- | --- |
| `scope` | 改动越出本任务 scope |
| `evidence-files` | 证据文件缺失 / 为空 / 只有空白字符 |
| `probes` | 探针文件形状不对、探针定义读不到、探针未全过（三条同一项的两个入口 + 一个出口） |
| `smoke` | 冒烟命令未通过 |
| `frozen-card` | 冻结卡哈希变了（探针定义被改也算） |
| `real-change` | 只改了 `evidence/`、docs 白名单越界 |

**「代码多一项」时谁先红**（这就是本条要的）：新分支想填一个新键 → 类型上没有，编译红；把键加进清单 →
「恰好六项」与「六个键各一次」红；七份拷贝没跟上 → 每份拷贝各红一条（m9 实测 8 条）。

边界（评审原文也点过）：同一类检查里再加一个分支、复用一个已有的键，这一组抓不到 —— 它守的是「项数」。

### 9.2 W2（P2）— 切段脆弱 / 自含性没验 / 退休扫描窗口太窄

- **退休扫描改成整份文件**（逐行），不再只看切出来的那 92–1048 字窗口；命中行含
  「历史 / 曾经 / 旧版 / earlier / previously / formerly / used to」时豁免。豁免词收成共享常量
  `RETIRED_PHRASE_EXEMPTION`，spec 有一条正反例钉它（讲历史的那句放过、裸漂移那句不放过）。
- **自含性下限两条**：整段 ≥ 60 字符；**逐项**（这一项的锚点 → 下一项的锚点）至少 6 个「实字」
  （去掉标点、空白、序号后计数）。实测七份当前的最小值是 7（runtime-skill 的 ④），红线只在「只剩关键词」时踩到。
  变异 m7 的压缩版每项只有 4–5 个实字，正好被这条挡住。
- 顺带把运行时技能那一行（模型真正读到的）从 92 字裸枚举改成六项各自带解释：自含性下限第一次有真实对象。
  代价是这一行从 272 字符涨到 667 字符（技能正文约 6.5 千字符，涨约 6%），属于「读者是模型，必须说清」的必要成本。

### 9.3 W3（P3-1）— 常量 ⑥ 补「diff 为空放行」

七份里谁补、谁没补：

| 文件 | 补了吗 | 理由 |
| --- | --- | --- |
| 共享常量 ⑥ | 补 | 唯一权威；代码就是 `changed.length > 0 && 全在 evidence/ 里`，空 diff 不在这一条判红 |
| `src/host/handoff-skill.ts` | 补 | 模型真正读到的那份：不补它会为一个不存在的红灯继续改文件，正是本轮要消的白干 |
| `loop.ts` 的 `taskAcceptanceOf` 头注释 | 补 | 实现者的那份，紧挨着那段判定 |
| `docs/12`、`docs/17` | 本来就有 | 不动 |
| `README.md`、`README.zh.md`、`AGENTS.md` | 不补 | 三份都是摘要（一整段 / 一句括号），读者是安装者与维护者；把边界细节抄进摘要只会把摘要写成第二份手册。评审写的也是「README / AGENTS 是摘要，可留」 |

顺带：`tests/channel/handoff-skill.spec.ts` 里那条把旧枚举写死的断言（要求出现「探针退出码」）改成新句，并
**加一条空 diff 例外的断言** —— 否则它会把本轮的正确改动当成漂移，而恰好漏掉最该被钉住的那句。

### 9.4 W4（P3-2）— 常量 ③ 与代码对齐

③ 改成「配置的探针全部由插件判定为通过：本轮执行或沿用的最近一次结果退出码全为 0（工作区没变的重复审计沿用
上一轮结论，不重跑）；声明过探针却读不到定义判红（未知不等于通过）」—— 与 `runHeavy = !priorRequiredPass || scopeMoved`
和 `?? prior` 一致。`docs/12` 与 `docs/17` 的第 3 条同步；README×2 / AGENTS 是摘要不动的理由同 9.3，
也避免动到 m2 变异的锚点。

### 9.5 W5（P3-3）— R1 补逐字守卫

R1 里补 `assert.equal(result.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')`。原来那句唯一的逐字断言
挂在另一条不相干的用例（「完成声明」）上，那条一旦改名或删掉，这句话就彻底没人钉了 —— 现在它挂在自己该在的地方。

### 9.6 变异实测（本轮新增四条）

| 变异 | 改了什么 | 跑什么 | 结果 |
| --- | --- | --- | --- |
| m7 | 把 `docs/12` 的六项压成「六个词 + 见 docs/17 §3」（段长 80 字符、六词齐、顺序对） | spec | `1 failed / 20 passed`：红的是 `user-guide`（自含性） |
| m8 | 打回文案改成语义相同、三个关键词都在的「…有问题（缺失、为空，或只有空白字符）」 | spec | `2 failed / 19 passed`：R1（逐字相等）+「六个键各一次」（K2 的理由里不再有「证据文件缺失」） |
| m9 | 键清单 + `ACCEPTANCE_CHECKS` 一起加第七项 | spec | `8 failed / 13 passed`：第一条红就是「规范键恰好六项」，七份拷贝各红一条 |
| m10 | 只往 `ACCEPTANCE_CHECKS` 加第七项、不动键清单 | `tsc --noEmit` | 退出 1：`error TS2322: Type '"seventh"' is not assignable to type …` |

m1–m6 六条仍旧只红该红的那一条（m6 现在红 R1 + R3：逐字守卫让它在「只差第三种状态」之外又多一条证据）。
十条变异跑完都逐字节还原，仓库里没留下改动。

### 9.7 跑过的检查

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新 spec | `vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` | 21 passed |
| 相关 spec（7 个） | 新 spec + `handoff-skill` + `goal-supervisor-loop` + `goal-supervisor-anchor` + `goal-supervisor-r11-r14` + `goal-supervisor-v2-determinism` + `doc-drift-scan` | 7 files / 263 tests 全绿 |
| 类型 | `tsc --noEmit` | 退出 0 |
| lint | `oxlint` | 0 warnings / 0 errors（371 文件） |
| 变异 | `node evidence/retro/r13/mutate.mjs` | 10 条全部按预期变红，还原后逐字节相同 |

未跑：`build`、全量 `verify`、全量 `vitest`、`pnpm test` 四项目（按分工禁则）。

### 9.8 本轮改动清单

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-acceptance-checklist.ts` | 键清单（`as const`，类型从它派生）+ 编译期自证 + ③⑥ 措辞补正 + `RETIRED_PHRASE_EXEMPTION` |
| `src/host/goal-supervisor/loop.ts` | `TaskAcceptance.check`、`PreProbeRejection.check`、九条打回各填键、头注释 ③⑥ 补正 |
| `src/host/handoff-skill.ts` | 运行时技能那一行改成六项各自带解释（含空 diff 例外与「沿用上一轮结论」） |
| `tests/channel/acceptance-checklist-drift.spec.ts` | 六类打回夹具 + 六个键各一次 + 自含性下限 + 整份文件退休扫描 + R1 逐字守卫 |
| `tests/channel/handoff-skill.spec.ts` | 技能正文断言跟随新句，并钉住空 diff 例外 |
| `docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md` | 第 3 条与代码对齐 |
| `evidence/retro/r13/mutate.mjs`、`mutations.json` | 10 条变异（新增 m7–m10，含一条 `tsc` 变异） |

### 9.9 未覆盖 / 已知边界

- W1 只守「项数」：同一项里再加一个分支、复用已有的键，抓不到（评审原文同样这么写）。要守分支数得给每条 return 一个
  独立编号，那是另一套设计（编号会变成第二份顺序真相源）。
- `README.md` / `README.zh.md` / `AGENTS.md` 只保证「六项齐全 + 顺序对」，不保证边界细节（空 diff、heavy 探针沿用）；
  摘要该多详细没有定论，本轮按评审「摘要可留」处理。
- `docs/27` 那行技能正文体积数字（169 行 / 6,471 字）没动：它按「渲染后字符数」计，而本轮只改其中一行（渲染后 +约 395 字符）；
  未渲染的常量现在实测是 171 行、约 6,483 字符，行数差在本轮之前就存在 —— 要改这行得连「按哪份计」一起定，不在五条之内。

## 10. 首轮改动清单（对照）

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-acceptance-checklist.ts` | 新增：六个规范键 + 顺序 + 每项一句中文权威表述 + 中英锚点 + 退休说法名单（文件头列了七份拷贝） |
| `tests/channel/acceptance-checklist-drift.spec.ts` | 新增：16 条用例（自检 2、退休名单 2、七份覆盖 1、逐份 7、打回文案 R1–R4） |
| `src/host/goal-supervisor/loop.ts` | `taskAcceptanceOf` 头注释按规范顺序重排；模块头注释指针改指共享清单；证据文件打回文案改成点名三种状态 |
| `tests/channel/goal-supervisor-v2-determinism.spec.ts` | 4 处断言跟随新文案 |
| `tests/channel/goal-supervisor-r11-r14.spec.ts` | 4 处断言跟随新文案 |
| `evidence/retro/r13/mutate.mjs`、`mutations.json` | 6 条变异的脚本与原始输出 |

## 11. 首轮未覆盖

- 七份拷贝都用「非空 / non-empty」简写，机器规则是「至少一个非空白字符」；按 lead 决定不改文案，改由打回理由说清。
- `docs/17` 只有 §3 进比对；文档其它小节若再抄清单，不在本轮范围。

## 12. 评审修复续：「谁在判」旧口径清扫

结论：`docs/12` 那句是事实错误，已按 `docs/17` §5 的现行设计改写；同一类「每轮 / 每任务由模型判定」的旧说法一共 12 处，
全部改掉（含对话框里给用户看的三条文案与演示稿里同一句）；另有 6 处是历史档案与一套已删机制的说明，按规矩不动，列在 §12.4。

### 12.1 改了哪一句（lead 点名的那条）

`docs/12-user-guide.md` 落点段落（「从 v4.0 起…」那一整段里的判定句）：

- 改前：每轮结束插件先跑探针、**再由独立评估器结合探针结果、scope 内 diff 与 `notes.md` 判定**，通过后自动只提交…
- 改后：每轮结束**插件自己跑探针、自己按冻结卡做六项确定性判定（判据只有一套，不调用模型）**，通过后自动只提交…；**模型只在里程碑与最终收口两处，从用户视角读材料验收**。

### 12.2 同类一共扫到多少、改在哪

扫法：`grep` 词取「独立评估器 / 评估器 / judge / judged by / 每轮」，范围是 `docs/`（排除 `docs/archive/` 与 `docs/releases/`）、
两份 README、`AGENTS.md`、`locale/` 与 `src/**`（含客户端文案）。命中后逐条只问一句：**它说的是不是「谁判任务验收」**。

| # | 位置 | 改前说的是什么 | 改后 |
| --- | --- | --- | --- |
| 1 | `docs/12` 步骤 5「执行」 | 请独立评估器判定 | 插件自己按冻结卡做六项确定性判定（不调用模型）；模型只在里程碑 / 最终收口验收 |
| 2 | `docs/12` 台账段落 | 由独立评估器结合探针、diff、`notes.md` 判定 | 同上（点名「判据只有一套」） |
| 3 | `docs/12` 档位表 L2 行 | 请独立评估器判定 | 插件自己判六项；模型只在里程碑 / 最终收口 |
| 4 | `README.md` L2 行 | has an independent evaluator judge each task | judges each task itself with the six deterministic checks (no model in the loop); a model judges only at milestone and final acceptance |
| 5 | `README.zh.md` L2 行 | 由独立评估器按冻结卡判定 | 自己按冻结卡做六项确定性判定（全程不调用模型）；模型只在里程碑 / 最终收口 |
| 6–8 | `src/client/i18n.ts` 中文三条（探针一行提示 ×2、无探针卡提示） | 不填就只靠评估器判定 | 不填也照样按六项确定性核对收尾（插件自己判） |
| 9–11 | 同文件英文三条 | rely on the evaluator / judged by the evaluator alone | the six deterministic checks still decide — the plugin, not a model |
| 12 | `demo/dialog-demo.html` 探针提示 | 不填就只靠评估器判定 | 与 `i18n` 同一句改法（演示稿里也照抄了这句） |

第 6–11 条是对话框里用户填卡时直接读到的那几句：只改文档、不改这里，用户仍然会以为「没探针就得等模型判」。

### 12.3 判据（为什么改后这句是对的）

代码里模型只在三处被调用：里程碑 / 最终收口审阅（`milestone.ts` 的 `reviewMilestone`）、视觉见证（`visual.ts`）、
发车体检的连通性 ping（`preflight`）。任务级验收在 `loop.ts` 的 `taskAcceptanceOf`，全程不调模型 —— 这正是 `docs/17` §3
（「插件自己跑、自己判，**不调用任何模型**」）与 §5（「里程碑与最终收口：强模型验收」）写的两件事。

### 12.4 没动的 6 处（按规矩 + 待定）

| 位置 | 为什么不动 |
| --- | --- |
| `docs/archive/17-goal-supervisor-design-history.md` 2 处（「不填则该任务只靠评估器判定」「任务退化为只靠评估器」） | 历史档案，按规矩不改；它们描述的正是被取代的那一版 |
| `docs/12` §「旁路观察器」整节（含 L1 档位行的「旁路提醒与收尾拉回纠偏」、`side_eval.skipped` 降级说明）、`README.md` 的 Side-Eval 一条、`README.zh.md` 的「每轮都跑评估器…判定通过就推进任务台账」 | **这是另一套机制，不是「谁判验收」**：代码里已经没有任何一处发 `side_eval.*` 事件，L1 attach 只装执行回退与工具护栏，`redline-anchor-store.ts` 直接把 `sideEvalConfig` 叫「the deleted bypass evaluator's settings」。也就是说这一整节在讲一套已删掉的旁路观察器。改动面是整节 + 两条 release-note + 一处 L1 表格单元格，**建议单开一条任务**；本轮不动、在此记账 |

### 12.5 变异：这条有没有闸机守

m11 把 `docs/12` 那句改回旧口径，然后跑三道文档门禁：

| 门禁 | 结果 |
| --- | --- |
| `node scripts/check-docs.mjs` | 退出 0（「16 份当前文档、本地链接、双语章节、历史档案清零」） |
| `node scripts/doc-drift-scan.mjs` | 退出 0（「16 份文档、36 条本地链接」） |
| `vitest … doc-drift-scan.spec.ts` | 全绿 |

**结论：「谁在判」这类事实陈述只有人读。** 现有文档门禁只看链接、占位符与文档存在性，不看内容对不对；改回旧口径三关全绿，
跑完逐字节还原。要机器守这一类，得有一条「反向清单」（把「独立评估器判定每个任务」这类句子当退休说法扫），那是新机制，不在本轮。

### 12.6 W1 的边界记进 `docs/27`

「还开着的洞」新增第 10 条：六项验收的漂移用例只守「项数」，同一项里再拆分支、复用已有的键看不见（要守分支数得给每条 return
独立编号，那会变成第二份顺序真相源）。

### 12.7 本轮复跑的门禁

| 检查 | 结果 |
| --- | --- |
| `node scripts/check-docs.mjs` | 退出 0 |
| 相关 7 个 spec（同 §9.7） | 263 passed |
| `tsc --noEmit` | 退出 0 |
| `oxlint` | 0 warnings / 0 errors（371 文件） |
| `node demo/check-static.mjs`（改了演示稿同一句） | 退出 0（44 个 id · 146 个 class · 27 个讲解键，静态契约通过） |

## 13. 评审修复续（review-r13b：P2×1 / P3×3，四条全修）

结论：四条都改完了，两条原来「只有人读」的事实陈述（英文 README 的功能条目、`PRODUCT.md` 的定位句）已按中文与
`docs/17` §3 的现行口径重写；退休扫描的两个方向、逐项窗口的两个盲点、两处小账都补上了机器守，
每条都有变异实测。门禁全绿，**没有** commit / push / tag、没装依赖、没跑 build、没跑全量 verify。

### 13.1 判定表（期望写死，来自 lead 的原话与本轮代码事实）

| 行 | 状态 / 输入 | 期望 | 实测 |
| --- | --- | --- | --- |
| W1-a | `README.md` 功能条目（旧句：has an independent evaluator … judge the task） | 改成「插件自己按六项确定性判（不调模型）」；模型只在里程碑 / 最终收口 | 符合 |
| W1-b | 同一条目里的「neither a code change nor a new completion declaration」 | 删掉；改为「`git diff` 哈希与探针结果连续 3 轮都没变 → 判原地打转并暂停」 | 符合（`grep -rn 完成声明 src/` 为空，v2 determinism 用例把这条机制当退休） |
| W1-c | 把 `README.md` 那句改回旧句 | 没有任何闸机变红 → 明说「只有人读」 | 变异 m15：spec 与 `check-docs` 都绿，实测确认 |
| W2-H1 | 「旧口径是『不动 src/** 与 tests/**』，现在改白名单」 | 绿（确实在引用旧说法） | 绿 |
| W2-H2 | 「Five checks are used to accept a task」 | 红（`is used to` = 被用来，讲现在） | 红 |
| W2-H3 | 「按历史台账，任务验收是五条确定性检查」 | 红（`历史` 指台账，不是引用） | 红 |
| W2-H4 | 「旧版曾用五条确定性」 | 绿（明说过去） | 绿 |
| W2-M | 把 `used to` 加回豁免规则 | H2 必须变红 | 变异 m11：H1–H4 那条用例红 |
| W3-① | 把 `docs/12` 的 ① 掏空成 `scope` | ① 必须红 | 变异 m12：红，消息「「scope」只有关键词」 |
| W3-⑥ | 把 `docs/12` 的 ⑥ 掏空成 `evidence/` 之外 | ⑥ 必须红（旧窗口靠收尾句凑字） | 变异 m13：红，消息「「real-change」只有关键词」 |
| W4-K | 把 scope 与 smoke 两条分支带回的键互换 | 六个键各一次仍然成立，但「这一条该返回哪个键」必须红 | 变异 m14：红，消息「带回的键是」。 |
| W4-③ | 两份 README 的 ③ 只写「全部由插件实际执行」 | 补上「或沿用上一轮（工作区没变的重复审计不重跑）」 | 符合 |

### 13.2 逐条改法

**W1（P2）· 两处漏掉的当前文档。**
`README.md:41` 的判定句改成「decides the task itself with the six deterministic checks against the frozen card
(no model in the loop)…；a model judges only at milestone and final acceptance」；同一条目里的「new completion
declaration」整句删除，换成与 `docs/12` §长跑与空转、`docs/17` §4 一致的「3 轮哈希与探针都没变 → 暂停，任何一处改动或
一条探针翻转即归零」。`PRODUCT.md:34` 同一句同改；`PRODUCT.md:55` 的能力清单里「independent evaluator (primary + fallback)」
改成「六项确定性任务闸 + 里程碑 / 最终收口由强模型判（主模型 + 回退）」，否则同一份文档里两句自相矛盾。
中文那份（`README.zh.md:41`）本来就是对的，没有动。

没动：`UPSTREAM.md` 的两条是带版本号的修改记录（0.9 / 0.10 当时确实那样），按出处保留；`docs/archive/` 与
`docs/releases/` 是历史档案。

**W2（P3）· 退休扫描的两个方向。**
旧的 `RETIRED_PHRASE_EXEMPTION`（一行里出现 `历史|曾经|旧版|earlier|previously|formerly|used to` 任一就整行放过）
整块换掉，改成两段式：行里要有「这是过去的话」的标记（`RETIRED_CITATION_MARKERS`：历史 / 曾经 / 旧版 / 旧口径 /
旧说法 / 旧表述 / 旧计数 / 旧标准 / 旧写法 / 曾用 / previous(ly) / formerly / historically），**并且**要么被命中的
退休短语被引号或书名号包住（`retiredPhraseIsQuoted`），要么标记直接点明这是旧口径（`RETIRED_OLD_WORDING_MARKERS`）。
`used to` 与 `earlier` 从所有词表里删掉，spec 加了一条结构断言：两张词表的 `source` 里出现 `used to` / `earlier` 就红。

与 lead 原话的偏差（这里说清）：原话是「豁免只在同一行同时出现历史词与引号 / 书名号包裹的退休短语时生效」。
判定表 H4「旧版曾用五条确定性」没有引号却要求绿，所以「旧口径 / 旧版 / 曾用」这一档额外允许「明说旧」的标记直接成立
（不要求引号）。代价写进 `docs/27` 还开着的洞第 11 条：行级豁免仍有余量，同一行既说旧又写现状时按引用放过；
同一行同一说法出现两次时只看第一处。

**W3（P3）· 逐项窗口。**
每项窗口改成「本项自己那句 → 下一项锚点」，两处收口：
① 的锚点压在句尾（「改动不出本任务声明的 `scope`」），所以第一项从承载锚点的那一句开头算起（向前找到最近的句读，
不越过引入语）；⑥ 是最后一项，窗口终点改成清单正文结束（`closing`，也就是「任一项不过…」这句收尾话的起点），
不再把收尾句算成 ⑥ 的解释。逐项下限从 6 抬到 **12**。

改后七份的逐项实字数（同一套 `normalize` / `meaningfulLengthOf` 实测）：

| 拷贝 | 段长 | 六项实字数 |
| --- | --- | --- |
| user-guide | 370 | 21 / 24 / 58 / 18 / 22 / 125 |
| design-doc | 469 | 49 / 39 / 61 / 12 / 31 / 123 |
| readme-en | 649 | 51 / 81 / 111 / 43 / 58 / 78 |
| readme-zh | 245 | 21 / 12 / 42 / 12 / 22 / 55 |
| agents-contract | 313 | 60 / 13 / 14 / 21 / 37 / 73 |
| runtime-skill | 272 | 21 / 19 / 52 / 17 / 18 / 73 |
| implementation-comment | 1422 | 106 / 104 / 266 / 54 / 87 / 232 |

为了过 12 这条线，三份拷贝的 ④⑤ 补到与 `shared` 权威表述一致（不是灌水）：
`docs/12` ④补「（如有）在本次审计里通过」、⑤补「（冻结的探针定义一并核对）」；`README.zh.md` ⑤补同一括号；
`src/host/handoff-skill.ts` ④补「项目…在本次审计里通过」、⑤补同一括号。`docs/17` §3 本来就有 12 个字，没动。

**W4（P3）· 两处小账。**
K1–K6 用例补 `assert.equal(result.check, fixture.check)`（原来只比「六个键各出现一次」，互换两条分支的键仍绿）；
两份 README 的 ③ 都补上「或沿用上一轮（工作区没变的重复审计不重跑）」，与 `shared` ③ 的现行措辞对齐。
`handoff-skill.spec` 里那条六项顺序正则原先把「冒烟命令通过」写死，④ 措辞跟上之后放宽成
`冒烟命令[^。\n]{0,12}通过`（顺序与项数照旧钉住）。

### 13.3 变异实测（`evidence/retro/r13/mutate.mjs`，原始输出在 `mutations.json`）

| 变异 | 改了什么 | 期望 | 实测 |
| --- | --- | --- | --- |
| m11 | 把旧的一行式豁免（含 `used to`）放回去 | H1–H4 用例红 | 1 failed（H1–H4） |
| m12 | `docs/12` 的 ① 掏空成 `scope` | user-guide 红，点名「scope」 | 1 failed，「「scope」只有关键词」 |
| m13 | `docs/12` 的 ⑥ 掏空成 `evidence/` 之外 | user-guide 红，点名「real-change」 | 1 failed，「「real-change」只有关键词」 |
| m14 | scope 与 smoke 两条分支的键互换 | 「六个键各一次」那条红 | 1 failed，「带回的键是…」 |
| m15 | `README.md` 那句改回旧句（独立评估器 + 完成声明） | 没有任何闸机变红（只有人读） | spec 与 `check-docs` 都退出 0 |

全部 15 条变异（m1–m15）跑完自动还原，脚本逐字节核对过。`mutations.json` 已按本轮重跑结果整体更新
（m2 / m7 的替换串跟着 ③④ 的新措辞更新，否则它们会因为「目标串出现 0 次」而失效）。

### 13.4 本轮复跑的门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新 spec | `vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` | 22 passed（原 21，新增 H1–H4 与词表结构断言） |
| 相关 spec（7 份） | 新 spec + `handoff-skill` + `goal-supervisor-loop` + `goal-supervisor-anchor` + `goal-supervisor-r11-r14` + `goal-supervisor-v2-determinism` + `doc-drift-scan` | 7 files / 264 passed |
| 类型 | `tsc --noEmit` | 退出 0 |
| lint | `oxlint` | 0 warnings / 0 errors（371 文件） |
| 文档 | `node scripts/check-docs.mjs` | 退出 0（16 份当前文档、双语章节、历史档案清零） |
| 文档漂移 | `node scripts/doc-drift-scan.mjs` | 退出 0（16 份文档、36 条本地链接） |

未跑（按禁则）：`pnpm run build`、全量 `pnpm verify`、四项目全量 `pnpm test`。没有 commit / push / tag，没有安装依赖。

### 13.5 本轮文件清单

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-acceptance-checklist.ts` | 删除一行式 `RETIRED_PHRASE_EXEMPTION`，换成两张词表 + 引号判定 + `retiredPhraseIsExempt` |
| `tests/channel/acceptance-checklist-drift.spec.ts` | 逐项窗口（① 从句首、⑥ 到收尾句之前）+ 下限 12 + H1–H4 判定表 + 词表结构断言 + K 夹具键相等 + `retiredHitsOfLine` |
| `README.md` | 功能条目去「独立评估器 / 完成声明」；③ 补「或沿用上一轮」 |
| `README.zh.md` | ③ 补「或沿用上一轮」；⑤ 补「冻结的探针定义一并核对」 |
| `PRODUCT.md` | :34 同一句同改；:55 能力清单改成「六项闸 + 里程碑 / 最终收口由强模型判」 |
| `docs/12-user-guide.md` | ④⑤ 补到与权威表述一致（逐项 ≥12 实字） |
| `src/host/handoff-skill.ts` | ④⑤ 同上 |
| `tests/channel/handoff-skill.spec.ts` | ④ 措辞跟上，顺序正则放宽一个窗口 |
| `docs/27-rule-enforcement-table.md` | 还开着的洞新增第 11 条（行级豁免的余量） |
| `evidence/retro/r13/mutate.mjs`、`mutations.json` | 新增 m11–m15 并整体重跑 |

### 13.6 已知边界（不算 P，留给下一轮）

- 逐项下限 12 是「实字数」，它挡的是「一项被掏空成一句」，挡不住「一项写得又长又空」——那是语义，只能靠人读。
- `docs/27` 那行技能正文体积数字（169 行 / 6,471 字）仍未改：本轮不动这一行，交接卡常量现在实测 171 行 / 6,504 字符
  （与 §9.9 记的同一处偏差，口径未定）。
- 退休扫描仍是关键词黑名单，同义改写（「曾经是五条」「was five」）绕得过；行级豁免的余量见 `docs/27` 第 11 条。


## 14. 评审修复续二（review-r13c：引号配对 + `previously` 收窄；逐项窗口记账）

结论：两条现在修的（引号必须成对、`previously` 收窄）改完并带变异；逐项窗口那条按决定**不改**，
绕过与假红两种姿势写进下面 14.5，`docs/27` 已知边界的第 12 条由 lead 落笔（本轮没有动 `docs/27`）。
没有 commit / push / tag，没装依赖，没跑 build 与全量 verify。

### 14.1 判定表（H5–H8 是本轮新增，期望写死）

| 行 | 行文 | 期望 | 实测 |
| --- | --- | --- | --- |
| H5 | 历史台账见「附录」，任务验收是五条确定性检查，另见「后记」 | 红（引号不成对：最后一个开引号的闭引号在短语**之前**） | 红 |
| H6 | 旧口径是『不动 src/** 与 tests/**』 | 绿（书名号成对包住短语） | 绿 |
| H7 | As noted previously, five checks decide a task | 红（`previously` 单用不是「旧版本」） | 红 |
| H8 | 历史记录里写的是「五条确定性」 | 绿（补的正例：成对引号 + 历史词，且行里没有任何「旧…」字样） | 绿 |
| H5-M | 把配对判断改回「短语前后各出现过一次」 | H5 由红转绿，用例必须红 | 变异 m16：H1–H8 那条红，消息点名「H5 引号不成对」 |

H8 是补的正例：H6 靠「旧口径」这个明说旧的词就绿，测不出引号逻辑；没有 H8，「配对判断永远返回
false」也照样全绿。

### 14.2 改法

- `retiredPhraseIsQuoted`（`src/shared/redline-acceptance-checklist.ts`）改成配对判断：取短语前**最后一个**
  开引号，再从它之后找**第一个**闭引号，只有那个闭引号落在短语**之后**才算被包住。
  旧写法只查「短语前出现过开引号、短语后出现过闭引号」，于是「……见「附录」，……五条确定性检查，……「后记」」
  被当成引用。
- `previously` 从两张词表里收窄成 `previously released` / `in previous versions`（与删掉 `earlier` 同型）。
  spec 的结构断言同步加一条：把这两个允许短语抠掉之后，词表 `source` 里不许再出现 `previous`。

### 14.3 变异实测（`mutate.mjs` m16，原始输出已重写进 `mutations.json`）

| 变异 | 改了什么 | 期望 | 实测 |
| --- | --- | --- | --- |
| m16 | 把 `retiredPhraseIsQuoted` 改回「前后各出现过一次」 | H5 那句红转绿 → 判定表用例红，消息点名 H5 | 1 failed，`messageMatched` 命中「H5 引号不成对」 |

m1–m16 共 16 条全部符合预期，跑完自动还原并逐字节核对。m11 的 `expectRed` 跟着判定表改名
（H1–H4 → H1–H8）。

### 14.4 本轮复跑的门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新 spec | `vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` | 22 passed |
| 类型 | `tsc --noEmit` | 退出 0 |
| lint | `oxlint` | 0 warnings / 0 errors（371 文件） |

没跑（按本轮分配）：`check-docs`、相关 spec、build、全量 verify —— 本轮只动了 shared 的两个正则/一个函数与
一条 spec，`shared` 这个模块只被漂移 spec 引用，文档一个没改。

### 14.5 记账：逐项窗口「本项锚点 → 下一项锚点」的两个姿势（不修，留在 `docs/27` 第 12 条）

实测口径：在 `docs/12` 的六项清单上原地改一句，用 spec 同一套 `normalize` / `meaningfulLengthOf` / 句读切分复算。

- **假红（一项合法地提到后一项的锚点词，自己反而被判「没有解释」）**：把 ② 写成「② 验收项点名的证据文件
  存在且非空（探针输出写在文件里时同判）」——② 的解释一个字没少，但「探针」是 ③ 的锚点，③ 的位置被提前到
  ② 句子里，② 的窗口在「探针」处被截断，实字数从 24 掉到 9，低于下限 12 → ② 判红。
- **假绿（后一项被掏空，窗口里还装着前一项的尾巴，照样过线）**：让 ② 以「……（细则见探针那一条的统一规范与
  执行顺序）」结尾（也就是把 ③ 的锚点提前埋进 ②），再把 ③ 整项压成「③ 同上；」——③ 的窗口从 ② 里那个
  「探针」开始，于是 ② 的尾巴被算成 ③ 的解释，③ 实字数仍有 24，过 12 这条线 → ③ 判绿。
  同一句话**不动** ②、只把 ③ 压成「③ 同上；」时，③ 只剩 3 个字，判红 —— 也就是说缺口只在「前一项替后一项
  埋锚点」时打开。

不升级的理由（与 lead 一致）：改成「按 ①–⑥ 枚举或按英文分号切项」等于给七份排版各不相同的拷贝再写一套
切分器，切错就是一大片假红；而现实里真正发生的删项 / 压成词（m7 / m12 / m13 那三种）现有窗口都抓得住。

### 14.6 本轮文件清单

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-acceptance-checklist.ts` | `retiredPhraseIsQuoted` 改成配对判断；两张词表的 `previously` 收窄成 `previously released` / `in previous versions`；头注释同步 |
| `tests/channel/acceptance-checklist-drift.spec.ts` | 判定表 H1–H8（新增 H5–H8）；词表结构断言增加「抠掉允许短语后不许再有 previous」 |
| `evidence/retro/r13/mutate.mjs`、`mutations.json` | 新增 m16、m11 期望值改名，整体重跑 16 条 |

## 15. 评审修复续三（review-r13c：ASCII 双引号的奇偶判定）

结论：ASCII 双引号开闭同形，旧判断用 `lastIndexOf` 会取到上一段的闭引号，把引号外的裸漂移洗白；
改成「短语之前该字符出现奇数次才算法在引号内」。H9 / H10 转红、H11 保持绿，H5–H8 原判不变。
没有 commit / push / tag，没装依赖，没跑 build 与全量 verify。

### 15.1 判定表（H9–H11 是本轮新增，期望写死）

| 行 | 行文 | 期望 | 实测 |
| --- | --- | --- | --- |
| H5 | 历史台账见「附录」，任务验收是五条确定性检查，另见「后记」 | 红（回归：非对称引号仍按配对判） | 红 |
| H6 | 旧口径是『不动 src/** 与 tests/**』 | 绿（回归） | 绿 |
| H7 | As noted previously, five checks decide a task | 红（回归） | 红 |
| H8 | 历史记录里写的是「五条确定性」 | 绿（回归） | 绿 |
| H9 | 历史台账见"附录"，任务验收是五条确定性检查，另见"后记" | 红（短语前 2 个 `"`，偶数 = 在引号外） | 红 |
| H10 | Historically, the "appendix" said five checks decide a task; see "postscript" | 红（同理） | 红 |
| H11 | 旧文档曾把"五条确定性"当作验收口径 | 绿（短语前 1 个 `"`，奇数 = 在引号内） | 绿 |

### 15.2 改法

- `retiredPhraseIsQuoted` 对 `open === close` 的对称引号走奇偶计数：短语之前该字符出现奇数次 =
  在引号内；偶数次 = 在引号外。非对称引号（「」『』“”《》）保持「最后一个开引号 → 它的第一个
  闭引号必须落在短语之后」。`"` 仍留在 `RETIRED_QUOTE_PAIRS` 里 —— 删掉它，H11 那种真被包住的
  句子也会判红。
- H11 的原文是「旧文档曾把…」：`旧文档` 原先不在「明说旧」词表里，只改奇偶它仍会红。把它加进
  `RETIRED_CITATION_MARKERS`，但**不加**进 `RETIRED_OLD_WORDING_MARKERS` —— 否则 H11 会被
  「明说旧」直接兜底，测不出引号奇偶这一条。

### 15.3 变异实测（`mutate.mjs` m17，原始输出已重写进 `mutations.json`）

| 变异 | 改了什么 | 期望 | 实测 |
| --- | --- | --- | --- |
| m17 | 对称引号分支改回 `lastIndexOf` | H9 / H10 由红转绿 → 判定表用例红，消息点名 H9 | 1 failed / 21 passed，`H9 对称引号未包住：裁决不对（期望红）` |

m1–m17 共 17 条全部符合预期，跑完自动还原并逐字节核对。m16 的替换目标也跟着收窄成「非对称引号那一支」，
m11 / m16 的期望用例名从 H1–H8 改为 H1–H11。

### 15.4 本轮复跑的门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新 spec | `vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` | 22 passed |
| 类型 | `tsc --noEmit` | 退出 0 |
| lint | `oxlint` | 0 warnings / 0 errors（371 文件） |

没跑（按本轮分配）：`check-docs`、build、全量 verify —— 只动 shared 的一个函数、一张词表与一条 spec。

### 15.5 本轮文件清单

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-acceptance-checklist.ts` | 对称引号走奇偶计数；`旧文档` 只进引用词表；注释同步 |
| `tests/channel/acceptance-checklist-drift.spec.ts` | 判定表新增 H9–H11，用例名改 H1–H11 |
| `evidence/retro/r13/mutate.mjs`、`mutations.json` | 新增 m17；m16 目标收窄；m11 / m16 期望名改 H1–H11；重跑 17 条 |


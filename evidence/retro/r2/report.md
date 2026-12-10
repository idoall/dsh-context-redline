# R2 · 重构必须有能证明行为不变的探针 —— 实现报告

任务（F1）：`kind=refactor` 的任务如果没有任何探针，**出卡前**就判红；自检 CLI 与 `guard.preflight` 的 `tasks.plan` 行必须给出同一句话。
结论：改完。生产实现只有一处（`shared/redline-card-plan` 的 `cardPlanProblemsOf`），三个入口（卡片 schema、自检 CLI、发车预检）都调它。
`pnpm typecheck` 绿；新增 13 条用例中 7 条（schema 3 + 预检 4）已在本会话跑绿；自检 CLI 的 6 条按分工没跑（它跑 `lib/` 产物，需要父会话串行 build）。

## 一、判定表（唯一 oracle，测试期望值只来自这张表）

| 行 | 输入 / 状态 | 期望 | 观测点 |
| --- | --- | --- | --- |
| F1-A | `kind=refactor` 的任务在探针表里一条都没有 | 出卡前失败；文案含「重构必须有一条能证明行为不变的探针」，点名任务 id，并给**两条**改法（加一条探针 / 把 `kind` 改回 `behavior`） | 卡片 schema + `guard-card-lint --json-card` + `--card` |
| F1-A | 同上，在发车预检 | `tasks.plan` 一行红灯，`detail` 与上面**同一句话**（同一份纯函数的同一句文案） | `guard.preflight` |
| F1-B（反例） | `kind=refactor` 且有至少一条探针 | 绿（CLI 退出 0；预检不出现 `tasks.plan` 行） | 三处 |
| F1-C（对照） | `behavior`（含缺省不写 kind）且没有探针 | 绿 —— 普通任务没有探针是常态，不许被连带判红 | 三处 |
| F1-D | 预检载荷 `tasks[].kind` 写了三个允许值以外的值 | 调用本身被拒（`badRequest`），文案点名 behavior/refactor/docs；**不**静默按 behavior 判 | `guard.preflight` |
| F1-D | 自检 CLI `--card` 的 action-card JSON 里 kind 写了非法值 | `card.plan.invalid`，文案点名三个允许值；那一行不参与判定（与既有「残缺计划不许判绿」同口径） | `guard-card-lint --card` |
| F1-E（向后兼容） | 旧卡 / 旧载荷没有 `kind` | 卡片线上形状、预检载荷形状都**不多出**这个键，行为逐字不变 | schema + 预检 + `handoffPreflightTasksOf` |

### 为什么是「至少一条探针」，不是「重构前后输出逐字节相同」

真实探针的输出里带耗时、临时路径和颜色开关：逐字节比对要么恒红（正确的重构也过不了），要么逼人去挑一条不吐字儿的探针 —— 那等于把门禁换成摆设。所以这条规则只要求**举证存在**，把「哪条能证明行为不变」留给人挑。这段理由写在判定函数的注释里（`src/shared/redline-card-plan.ts` 的 F1 段），不是只写在这份报告里。

### 没做的事（按 lead 的批复）

1. **没有**新增 `allowsTestChange`：`refactor` 禁改 tests 由「写域闸机」管，测试必须跟着改时把那些文件写进该任务的 `scope`。所以本轮没有新增字段，冻结哈希**不需要**改。
2. **没有**实现重构前后探针输出比对（理由见上）。
3. `handoff-skill.ts` 没碰（归父会话 / impl-copy）。

## 二、改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| `src/shared/redline-card-plan.ts` | ① `kind` 词表与读法从卡片 schema 模块搬到这里（`SUPERVISED_HANDOFF_TASK_KINDS` / `SupervisedHandoffTaskKind` / `DEFAULT_TASK_KIND` / `taskKindOf` / 新增 `isTaskKindOf`）——判定要用它，而本模块是 schema 的**下游**，放在 schema 里会绕成环；② `CardPlanTaskView.kind?`；③ `cardPlanProblemsOf` 新增 F1 判定（`task.refactor.probe`）；④ `CardPlanProbeView` 注释写明「计划里的探针都是要真跑的探针」 |
| `src/shared/redline-action-card.ts` | ① 上面四个名字改为**再导出**（不是第二份定义），现有 import 路径一字不变；② `handoffPreflightTasksOf` 转发 `kind`（仅在有值时出键）——预检看不到这个字段，规则就会在预检里永远沉默 |
| `src/host/redline-preflight-ops.ts` | `PreflightTask.kind?`；`preflightRequestOf` 解析并**拒绝**非法 kind（fail-closed）；`cardPlanTasksOf` 把 kind 带进计划视图 |
| `src/cli/guard-card-lint.ts` | `planFromActionCard` 解析 `kind`，非法值报 `card.plan.invalid` 并点名三个允许值（不静默丢成 behavior） |
| `tests/channel/redline-action-card-schema.spec.ts` | 3 条（schema 出口） |
| `tests/channel/guard-preflight.spec.ts` | 4 条（`tasks.plan` 出口 + 载荷校验） |
| `tests/channel/guard-card-lint.spec.ts` | 6 条（`--json-card` 与 `--card` 两个 CLI 入口；需 build 后绿） |

## 三、新增用例（13 条，期望值逐条来自上表）

**redline-action-card-schema.spec.ts（3 条，describe「F1 · 重构必须有能证明行为不变的探针」）**
1. F1-A refactor 一条探针都没有 → 出卡前拒绝，文案含同一句话、点名 T1、给两条改法
2. F1-B refactor 有一条探针 → 通过
3. F1-C 对照：behavior 没有探针 → 通过

**guard-preflight.spec.ts（4 条，describe「F1 · refactor 任务没有探针就在 tasks.plan 判红」）**
4. F1-A refactor 无探针 → `tasks.plan` 红灯，`detail` 含同一句话 + 点名 T1 + 两条改法，`fix` 非空
5. F1-B refactor 有探针 → 不出现 `tasks.plan` 行
6. F1-C 对照：behavior 无探针 → 不出现 `tasks.plan` 行
7. F1-D 载荷 kind 写错（`chore`）→ `badRequest`，文案点名三个允许值

**guard-card-lint.spec.ts（6 条，describe「F1 · 自检 CLI：refactor 必须有探针（--json-card 与 --card 同一结论）」）**
8. `--json-card` refactor 无探针 → 退出 1，文案含同一句话与两条改法
9. `--json-card` refactor 有探针 → 退出 0
10. `--json-card` behavior 无探针 → 退出 0（对照）
11. `--card` action-card 计划里的 refactor 同样判红（探针表只留 T2 的）
12. `--card` 探针表里有 T1 → 退出 0（反例：不能靠恒红「通过」）
13. `--card` 计划里 kind 写错 → `card.plan.invalid` 并点名三个允许值

## 四、变异证据（改坏实现 → 对应用例变红 → 还原变绿，全部实测）

| # | 改坏哪一处 | 哪条变红 | 还原后 |
| --- | --- | --- | --- |
| TDD 起点 | 未实现时 | schema「F1-A」红（`success` 应为 false）；预检「F1-A」红（没有 `tasks.plan` 行）、「F1-D」红（非法 kind 没被拒） | — |
| M1 | `cardPlanProblemsOf`：`if (taskKindOf(task) === 'refactor' && …)` → `if (false && …)`（拿掉判定） | schema 1 条红 + 预检 1 条红（两条「refactor 无探针」） | 2 绿 |
| M2 | 判定放宽到所有 kind：`if (taskKindOf(task) === 'refactor' && …)` → `if (!probedTaskIds.has(task.id))` | schema 2 条红（behavior 对照 + refactor 有探针的卡里 T2 无探针）、预检 1 条红（behavior 对照） | 全绿（schema 28/28、预检 77/77） |

M2 是必须留的那一侧：把规则放宽，普通任务会被一起判红 —— 那正是「修 A 带出 B」。

## 五、一致性检查（lead 点名的那一条）

交接卡正文已经承诺「`refactor` 只重构不改行为**且至少一条探针**」（`src/host/handoff-skill.ts` 的 kind 那一行）。代码现在真的兑现了，而且四个时刻口径一致：

| 时刻 | 入口 | 结论 |
| --- | --- | --- |
| 模型写卡 | 卡片 schema（`supervisedHandoffDetailsSchema` 的 `superRefine` → `cardPlanProblemsOf`） | 拒绝，**卡片根本渲染不出来** |
| 模型自检 | `guard-card-lint --json-card` / `--card` | 退出 1（`--card` 走 `planFromActionCard` + 同一个函数） |
| 人点开卡片（车载预检） | `guard.preflight` → `tasks.plan` | 红灯（`handoffPreflightTasksOf` 已转发 kind） |
| 人点创建 | 宿主 `actionCards` kind 的 `details` schema | 同一份 schema，同一句话 |

四处共用一句文案、一个判定函数、一个词表 —— 没有第二份实现。

## 六、未解决 / 还开着的洞

1. **自检 CLI 的 5 条新用例需要 build 后才绿**：`guard-card-lint.spec.ts` 跑的是 `lib/cli/guard-card-lint.js`（构建产物）。本会话按分工没跑 `pnpm run build`，所以没有执行这 5 条。替代证据（不是等价物）：用 `jiti` 直接跑**源码版** CLI，实测 `--json-card` 退出码 1/0/0（refactor 无探针 / refactor 有探针 / behavior 无探针），`--card` 退出码 1（`task.refactor.probe`）/ 0（探针表带 T1）/ 1（`card.plan.invalid`，非法 kind）。父会话 build 后请重跑该 spec。
2. **`--card` 模式下「探针表」与「action-card JSON 里的 probes」是两份**：计划判定用的是 Markdown 探针表（`parsedProbes`），JSON 里的 `probes` 不参与 `tasks.plan`。这是既有行为，不是本轮引入；但它意味着「CLI 的 `--card`」与「预检（用 JSON probes）」在同一张**自相矛盾**的卡上会得出不同结论。本轮的 F1 用例都写了自洽的卡（两处一致）。要不要让 `--card` 以 JSON probes 为准，是另一条判定表行，我没自己加。
3. **`--tasks` / `--probes` 入口表达不了 refactor**：Markdown 四列表本轮有意不扩列（R1），`kind` 只能写在 action-card JSON 里。所以这条规则在那两个入口是「无从触发」，不是「触发不了却判绿」。
4. **`create.ts` 里还有一份 `(SUPERVISED_HANDOFF_TASK_KINDS as readonly string[]).includes(...)`**：与新加的 `isTaskKindOf` 同形不同处。行为一致、类型都从 SSOT 读，我没有动 R1 的文件；要收敛的话把它换成 `isTaskKindOf` 即可。
5. **判定表的落点文档**：本轮没有改 `docs/26`（它按「轮次」分节记录缺陷修复，加节会和父会话的文档改动撞车）。建议插到 `docs/26` 第八节之后的一句见下（供父会话取用）。

```
### F-row（R2 轮）：kind=refactor 的任务必须有探针
| 编号 | 场景 / 状态 | 期望（可观察） |
| F1 | 任务声明 refactor，但探针表里没有它的探针 | 卡片 schema 拒绝、自检 CLI 退出 1、发车预检 `tasks.plan` 红灯，三处文案相同：重构必须有一条能证明行为不变的探针；改法两条（加探针 / 改回 behavior） |
| F1 | 同一张卡把 kind 改回 behavior | 绿（规则只对 refactor 生效） |
```

## 七、双视角审查

**视角一（对着需求）**：F1 的每一行都落成了用例；「两个入口给同一结论」是**结构上**成立的（同一个函数、同一句文案），不是靠两条用例各写一遍文案对齐出来的。反例（有探针 → 绿）与对照（behavior → 绿）都在，M2 证明对照真的会拦。

**视角二（对着实现：需求没要求、但代码做了的）**

- **词表搬家**：`kind` 词表从 `shared/redline-action-card.ts` 搬到 `shared/redline-card-plan.ts`，原处保留同名再导出。需求没要求搬家，但不搬就只有两种选择：纯模块反向 import 卡片 schema（成环），或在纯模块里写一份 `'refactor'` 字面量比较（第二份词表）。选了成本最低的搬家，所有现有 import 路径与线上形状不变（`pnpm typecheck` 与 221 条相关用例都绿）。
- **两处 fail-closed 输入校验**：`preflightRequestOf` 与 `planFromActionCard` 都会**拒绝**非法的 `kind`，而不是静默按 behavior 判。理由：静默退回会让一条声称「只重构」的任务逃过 F1，而写卡的人以为自己声明过 —— 与 R1 在 `create.ts` 的同一个取舍。
- **`--card` 模式新增一条 `card.plan.invalid`**：同上，非法 kind 的行不参与判定（与既有「残缺计划不许判绿」同口径）。
- 除以上，没有改任务清单之外的文件；没有碰 `handoff-skill.ts`、profile 配置、git 历史、`lib/`。

## 八、验证记录

```
pnpm typecheck                                                    → exit 0
./node_modules/.bin/vitest run tests/channel/redline-action-card-schema.spec.ts
                                                                  → 28 passed（含 F1 三条）
./node_modules/.bin/vitest run tests/channel/guard-preflight.spec.ts
                                                                  → 77 passed（含 F1 四条）
./node_modules/.bin/vitest run tests/channel/action-card-carry-in.spec.ts
  tests/channel/case-insensitive-wiring.spec.ts                   → 128 passed
./node_modules/.bin/vitest run tests/channel/goal-supervisor-loop.spec.ts
  tests/channel/goal-supervisor-create.spec.ts
  tests/channel/redline-action-card-host.spec.ts
  tests/channel/handoff-skill.spec.ts tests/channel/strict-mode-decision.spec.ts
  tests/channel/redline-ops.spec.ts tests/client-logic/redline-channel.spec.ts
                                                                  → 221 passed
jiti 直跑源码版 CLI（不 build）：refactor 无探针 → 退出 1；有探针 → 0；behavior 无探针 → 0；
  --card 计划里的 refactor → 退出 1 且问题码 task.refactor.probe；kind 写错 → card.plan.invalid
guard-card-lint.spec.ts 的 6 条新用例                            → 未跑（需要 build，按分工留给父会话）
```

## 九、给父会话的一句话

F1 落地在 `cardPlanProblemsOf` 一处，卡片 schema / 自检 CLI / 发车预检三处同口径；没有新增字段，冻结哈希不用动。build 后请重跑 `tests/channel/guard-card-lint.spec.ts`（6 条新用例在那里）。
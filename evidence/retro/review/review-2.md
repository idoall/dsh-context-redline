# review-2：复评 review-1 的 10 条（只读）

范围：HEAD `88442b6` 起的全部已改文件（34 个）+ 未跟踪 `docs/27-rule-enforcement-table.md`；`evidence/` 不计。
方法：review-1 的 10 条逐条回代码核验；四个额外问题各写一条结论；注释与修复报告一律当「主张」，只看代码与测试。未改任何文件、没跑 build、没跑测试（父会话已跑）。

## 结论先行

- 10 条：**9 条关上、1 条部分**（P3-5 的标签侧关上了，但同一条语义在 5 处文档位置、4 个文件里还是旧口径）。
- 新引入的问题：**1 条 P2**（就是上面那条残留，且是本轮新语义直接造成的），**3 条 P3**。
- 没有 P0 / P1。代码侧（闸机、判定、渲染、哈希）本轮是干净的：新语义只有一个白名单函数，`missing` 与「多改的路径」已经分开，探针种子能点名兄弟任务。

## 逐条验收

| # | 原条目 | 结论 | 证据 |
| --- | --- | --- | --- |
| P2-1 | docs/12:363 旧五条 | **关上** | `docs/12-user-guide.md:363` 已改成指向「任务验收是确定性的（六项）」的指针，并补了空 diff 放行；同文件 `:151` 的枚举已补第 ⑥ 条 |
| P2-2 | guard.prepare 不复核 refactor 探针 | **关上** | `src/host/goal-supervisor/create.ts:726-738`：写盘前调同一份 `cardPlanProblemsOf`，只把 `task.refactor.probe` 变成拒绝、文案原样透传；用例 `tests/channel/goal-supervisor-create.spec.ts:533-560` 断言抛错文案与 CLI 逐字相同、且拒绝发生在零写盘之前 |
| P3-1 | AGENTS.md 五项 | **关上** | `AGENTS.md:12` 已是六项，第 ⑥ 条用的是新语义（`.md` 或 `evidence/` 下），不是 src/tests 黑名单 |
| P3-2 | docs/27 漏三条文案规则 | **关上** | `docs/27:34-36` 新增「文案规则」小节，Step 0 四问 / Step 2 前沿提问 / 宽重构例外各一行，并各自写了「为什么没有门」；`docs/27:53` 的准入规则与它自洽 |
| P3-3 | docs/27 把「理由」记在闸机名下 | **关上** | 拆成 `docs/27:24`（写域 → 闸机）与 `:25`（理由 → 未强制）两行，理由那半如实写成没人核对 |
| P3-4 | 技能正文没写空 diff 例外 | **关上** | `src/host/handoff-skill.ts:244` 自检句补「（diff 为空不算违规：这条挡的是只拿证据冒充产出）」；用例 `tests/channel/handoff-skill.spec.ts:865-905` 把例外钉成必须保留 |
| P3-5 | docs 语义与闸机不一致 | **部分** | 标签侧已改对：`src/shared/redline-card-plan.ts:59` 写成「改动只能是 .md 或落在 evidence/ 里」，闸机读同一个白名单 `isDocsTaskChangeAllowed`（`:71`，唯一一处实现）。但**旧的 src/tests 口径**还留在 4 处文档里 → 见下面 P2 |
| P3-6 | 打回导航叫模型补它多改的路径 | **关上** | `loop.ts:1742-1752`、`:1756-1766` 两类打回改为 `missing: []`，改法写进 reason；`anchor.ts:178-193` 用 `hasMissing` 区分，`missing` 为空时换成「按原因改」的下一步；用例 `tests/channel/goal-supervisor-anchor.spec.ts:170-214` 从真实判定造打回，断言导航里不出现「差这一项 / 只补」 |
| P3-7 | 探针文件形状不对会抛 | **关上** | `store.ts:179-188` 形状校验 + `:236-254` 的 `readProbeFileState` 四态（ok/missing/unreadable/malformed）；`loop.ts:1659-1661` 先判红再走别的分支，理由点名任务与文件；另外 `probes.ts:483-490` 的 `runProbe` 本来就 never throws（spec 缺失只会变成 `unknown`），所以深一层漂移也不会打崩审计 |
| P3-8 | 种子不一致不点名任务 | **关上** | `loop.ts:1496-1515` 逐行比对算出被改的任务 id，`:1593-1603` 与 `:1679-1684` 用它生成「任务 T2 的探针文件被改过」；用例 `tests/channel/goal-supervisor-loop.spec.ts:2519-2560` 覆盖「改 T2、审计 T1 点名 T2」「改 T1 点名 T1」「>3 条列前三条」 |

## 四个额外问题的答复

### 1. 新语义「kind=docs 的每一处改动只能是 .md 或 evidence/ 下」是否有唯一白名单、标签与 reason 同源？有没有旧口径留在别处？

**代码侧：是，且只有一处。**

- 唯一白名单 `src/shared/redline-card-plan.ts:71-76` 的 `isDocsTaskChangeAllowed`，全仓只有一个调用点：`loop.ts:1757`。
- 标签 `TASK_KIND_LABELS.docs`（`redline-card-plan.ts:59`）同时被 `taskKindNoteOf`（`:84-87`，渲染 TASKS.md / 任务清单 / 导航三处读到）和两条 reason（`loop.ts:1550` 与 `:1557`）插值引用 —— 标签与 reason 读的是同一个常量，不是两份文案。
- 旧的 `CODE_SCOPE = ['src/**','tests/**']` 已从 `src/` 里彻底消失（全仓只剩 evidence/ 里的历史报告还写着它）。

**文档侧：不是。还有 4 处旧口径，而且两处互相矛盾。** 见下面 P2。

### 2. `missing` 为空、只给 reason，会不会让「证据文件没写」也丢了「只补这一项」？

**不会，两类失败仍然可分。**

- 真正的缺失照旧给清单：证据文件缺失/为空 → `loop.ts:1726-1732`，`missing: missingFiles`；探针未过 → `:1696-1703`，`missing: failedProbes`；scope 越界 → `:1686-1693`；冻结卡 → `:1679-1684`。导航照旧印「差这一项：…」+「只补上面差这一项」（`anchor.ts:182-193`）。
- 只有本轮新增的两类**不**进 `missing`：`:1742-1752`（只改 evidence/）与 `:1756-1766`（docs 越界），理由是它们要补的是「改回来」，路径本身不是待办项。
- 所以「证据没写」和「只写了证据」在导航上是两句话，不会混。

### 3. 探针种子点名在兄弟任务场景下准不准？

**准。** `probeSeedGroupsOfStore`（`loop.ts:1476-1491`）读的是**全部**任务的文件；`probeChangedTaskIdsOf`（`:1496-1515`）按种子每行 `${taskId}:…` 逐行对账，所以审计 T1 时改的是 T2，报的就是 T2。零探针的任务在种子里没有行，比对结果为空，不会被误点名。用例 `goal-supervisor-loop.spec.ts:2536-2544` 甚至反向断言了「不能把无辜的 T1 也算进去」。

> 唯一没覆盖到的边：审计的是 T1，但 T1 自己的探针文件**读不到**（`loop.ts:1659-1674` 先判红）时，理由只讲 T1 自己，不会顺带提 T2 也坏了 —— 这是有意的顺序（先说自己的问题），不是漏。

### 4. 有没有新的第二真相源？

**有，就是 P2 那一组；另有一条引用错误（P3-1）。** 除此之外我没找到新造的重复事实：

- 探针种子只有一个产地 `probeSeedOf`（`create.ts:186-199`），发车与审计都调它；`guardHashOf` 只在非空时折叠，老卡哈希逐字不变。
- 六项检查的「权威清单」只有 `taskAcceptanceOf` 一处，`loop.ts:1-9` 的头注释已改成指针而不是再抄一份。
- 六个 kind 相关判定（词表、读法、标签、渲染、卡片 schema、预检）都从 `redline-card-plan` 一处取，`redline-action-card.ts:118-124` 只是 re-export。

## 新发现

### 1. [P2] `docs/12-user-guide.md:151`、`README.md:124`、`README.zh.md:41`、`README.zh.md:124` — 第 ⑥ 条在这些地方还是旧的 src/tests 黑名单，与闸机和 `docs/17` §3 相反

- 闸机现在是白名单（`loop.ts:1756-1766` → `isDocsTaskChangeAllowed`）：一条 docs 任务改 `scripts/x.mjs` 或 `package.json` 判红。
- `docs/17-goal-supervisor-design.md:49` 已如实写成新语义，并特意注明「不是只挡 `src/**`、`tests/**` 两层目录」。
- 但同一条事实在这五处还是旧口径（四个文件）：
  - `docs/12-user-guide.md:151`：「声明为 `kind:'docs'` 的任务没有动 `src/**` 或 `tests/**`」
  - `docs/12-user-guide.md:132`（探针留空那一句）：把判定列成 5 项，第 ⑥ 条的 docs 那一半整条不在里面
  - `README.md:124`：「a task declared `kind:'docs'` touches neither `src/` nor `tests/`」
  - `README.zh.md:41`、`README.zh.md:124`：同义中文版
- 后果：用户按 README / 用户指南读到的是一条**比闸机松**的规则；一条 docs 任务改了 `scripts/` 被打回，用户看到文档说没事。而 `docs/12:363` 刚被改成「判定口径只有一处，即上文那六项」——指针指到的那一处本身就是旧的，等于把读者送进错的清单。
- 根因：本轮把闸机从黑名单换成白名单时，`fix-code` 只同步了 `AGENTS.md`、技能正文、`docs/27`（它自己的报告 `evidence/retro/fix-code/report.md:296-297` 也这么写），`docs/12` 与两个 README 的六项正文没进清单。
- 一句话修法：这五处把「没有动 `src/**` 或 `tests/**`」换成「每一处改动都是 `.md` 或落在 `evidence/` 里」，`docs/12:132` 的枚举补上同一句；然后按「指针优先」只留 `docs/17` §3 一份全文。

### 2. [P3] `docs/27-rule-enforcement-table.md:23` — 第 7 行把 `frozenCardOk` 与 `probeChangedTaskIdsOf` 记在 `create.ts` 名下

- 实际位置：`frozenCardOk` 在 `src/host/goal-supervisor/loop.ts:1445`，`probeChangedTaskIdsOf` 在 `loop.ts:1496`；`create.ts` 只有 `guardHashOf`（`:210-224`）。
- 后果：这张表的卖点是「每条都能指到真实代码行」，读者按 `create.ts` 找 `frozenCardOk` 会扑空，下一次改动就会以这张表为准去改错文件。
- 修法：把那一格拆成 `create.ts` 的 `guardHashOf` + `loop.ts` 的 `frozenCardOk`/`probeChangedTaskIdsOf`。

### 3. [P3] `src/host/goal-supervisor/loop.ts:1546-1551` — 「只写了证据」的 reason 对已经声明 docs 的任务仍叫它「去声明成 docs」

- 这句是给 behavior 卡写的：「要么去改代码…；要么在卡里把这条任务声明成 kind:'docs'」。但这条判定**不按 kind 分叉**（`:1734-1742` 的注释与用例 `E2b docs 卡只写证据同样判红`都这么设计），所以一条 docs 任务只往 `evidence/` 写了报告时，收到的第一条改法是「声明成 docs」——它已经是 docs 了，照着做等于去改一张跑起来就冻结的卡。
- 修法：按 `taskKindOf(task)` 分两句，docs 那一句只说「把文档写成 `.md` 放在 `evidence/` 之外」（这一句 reason 里已经有了，只是排在错的建议后面）。

### 4. [P3] `src/host/goal-supervisor/loop.ts:1679-1684` + `anchor.ts:182-193` — 冻结卡打回仍把**哈希**塞进 `missing`，导航照旧印「差这一项：<64 位哈希>」并叫它「只补上面差这一项」

- 这是 review-1 第 8 条同一类的残留：`missing: [state.goalHash]` 里的东西不是「还没做的项」，是证据。导航于是出现「差这一项：073c61e9…」+「只补上面差这一项，只改允许改的路径里的真实代码」。
- 同样的边界还在**混合批次**上：`hasMissing` 是整批聚合的（`anchor.ts:178-183`），一批里只要有一条是「证据没写」，同批里 docs 越界那条也会收到「只补上面差这一项」——它自己那条 reason 写了「怎么改」，但紧接着的下一步是相反的指令。
- 修法：冻结卡分支改成 `missing: []`（reason 已经说清是哪个文件/哪条任务被改了）；`hasMissing` 改成按任务算，别按批算。两条都是几行。

## 已核对无问题的关键不变量（本轮新增的部分）

1. **老卡冻结哈希逐字不变**：`guardHashOf` 只在 `kinds`/`probes` 非空时折叠（`create.ts:210-224`），两个字面值 `073c61e9…` 与 `67178cf3…` 仍被用例钉着（`goal-supervisor-loop.spec.ts:2208-2219`、`:2420-2437`），且 `probes: ''` 与省略该字段等价。
2. **探针种子是「发车算一次、审计算一次」的同一函数**：`probeSeedOf` 只拼 `id/weight/enabled/spec/timeoutMs`，`confirmedAt` 明确不进；用例 `goal-supervisor-loop.spec.ts:2439-2474` 直接断言读回来的文件与台账种子一致，说明序列化往返不会漂。
3. **`frozenCardOk` 的签名变化没有扩散风险**：全仓只有一个生产调用点（`loop.ts:1675`），其余都在用例里；「省略 seed = 判不一致」只影响冻结过探针的台账。
4. **`kind` 侧信道四段全通**：卡片 → `prepareCallOf`（`redline-action-card.ts:377-383`）→ `taskKindsOf`（`redline-guard-ops.ts:123-136`）→ `prepareGuardRun`（`create.ts:685-705`）；一个都没写时四段都不出这个键，历史载荷与哈希逐字不变（用例 `redline-action-card-host.spec.ts:526-560` 断言了「旧卡台账里不许多出字段」）。
5. **预检与自检 CLI 结论一致**：`kind` 一路进到 `cardPlanTasksOf`（`redline-preflight-ops.ts:643-652`），非法值在 `:264-272` 就被拒而不是静默按 behavior；四个用例 `guard-preflight.spec.ts:2119-2199` 覆盖红/不出现/反例/非法值。
6. **`docs/27` 的体积数字是对的**：我按当前源码实测 `HANDOFF_SKILL_CONTENT` = 169 行 / 6,446 字，与 `docs/27:49` 逐字一致（review-1 那条 Notes 可以撤掉；只剩「按 HEAD 源码实测」这个说法该写成「按当前源码实测」——数字本身没错）。同一处引用的 `handoff-skill.ts:123 / :153 / :150` 三行也逐个对得上。
7. **`runProbe` never throws**（`probes.ts:483-490`）：探针文件即使过了形状校验、`spec` 却缺字段，最坏也只是 `unknown` → 探针未过 → 判红，不会再出现「审计异常冒到 handler、会话拿不到导航」。

## Notes

- **没跑全量**：按只读规则没有跑 `pnpm verify` / `vitest run` / `pnpm build`。本轮新增用例我只做了静态审读；`guard-card-lint` 那一组仍需 `pnpm build` 之后才绿，最终合并前请以父会话那一次全量记录为准。
- **`version.ts` / `symbol-index.mjs` / `.gitignore`**（R12 与软链那组）不在 review-1 的 10 条里，我只做了静态抽读：`closureRootsOf`/`isOwnClosureWitness`（`version.ts:158-206`）是「字面判定先答、realpath 只往更严方向加」，与 review-1 记录的不变量一致，没有发现新的放宽点。
- **`docs/27:45` 的洞 6**（判官材料不渲染 kind）仍然开着，且 `kind` 也不进 L1 冻结卡正文 —— 两处都是「执行侧能看到、判官看不到」。这不是本轮 10 条里的任何一条，但如果目标是把 kind 送达它的读者，这是下一个洞。

## 还能不能收

**能收：还剩 4 条（1 条 P2 + 3 条 P3），全部是一两行的文案/分支修正，没有一条需要动判定逻辑；改完这 4 条，这一轮可以合。**

# review-1：本轮全部改动的只读三轴评审

范围：HEAD `88442b6`；`git status --porcelain -uall` 里 33 个已改文件 + 未跟踪 `docs/27-rule-enforcement-table.md`（`evidence/` 是报告，不计入产品改动）。CI 已管的格式/lint 不进本报告。
方法：注释与实现报告一律当「主张」逐条回代码核验；两处冻结哈希与探针种子用仓库自己的 `stableHash` 独立复算；未改任何文件、未跑 build/测试。
独立复算结论：无 kind/无探针的卡 `073c61e9d4a1be098609890483a577b8ac7e959939f001615815bf36e31cd1b2` 逐字不变；带一条探针种子的卡 `67178cf3be6af0de76c70a73c09343b1a4ab32728a375ef948e0b21c8b049f20` 与用例字面值一致 —— 两个字面值都不是「从新实现反推」出来的。

## Spec

### 1. [P2] docs/12-user-guide.md:363 — 同一份用户指南里两处对「任务怎么算通过」给出相反清单，本轮只同步了其中一处；还漏了「空 diff 放行」这个例外

- 证据（同一文件两处，逐字）：
  - `docs/12-user-guide.md:151`：`**任务验收是确定性的（六项）**：① 改动不出本任务声明的 scope；② …；⑥ 本任务在 evidence/ 之外至少有一条真实改动，且声明为 kind:'docs' 的任务没有动 src/** 或 tests/**（一处也没改的任务不在这里判红…）`
  - `docs/12-user-guide.md:363`：`任务是否通过完全由插件确定：改动不出本任务 scope、验收项点名的证据文件存在且非空、探针退出码为 0、项目冒烟命令（如有）通过、冻结卡哈希未变。`
- 触发与后果：需求是「任务级确定性验收由五条改为六条，并同步 docs/17、docs/12、README 中英四份拷贝」。docs/12 有两个枚举点，只改了 151。用户或维护者按 363 那一节读，得到的是改动前的五条 —— 第 6 条（`evidence/` 之外的真实改动 + docs 不动 src/tests）等于不存在，而它正是本轮唯一改了「DONE 的含义」的那一条。修 docs 的人此前用 `grep 五项检查|五条确定性` 自查，363 这一句不含那两个词，所以漏了。
- 建议：把 363 的枚举改成指向第 151 行的六项（或逐条补齐，并写清「一处也没改的任务不在这里判红」）。

## Standards

### 2. [P3] AGENTS.md:12 — 仓库给每个 agent 的产品契约仍把确定性验收写成五条，缺第 6 条

- 证据（逐字）：`decides task acceptance deterministically (in-scope changes, non-empty evidence files, probe exit codes, smoke command, unchanged frozen-card hash)` —— 五个分句，没有 `evidence/` 之外的真实改动，也没有 docs kind。本轮改过 AGENTS.md（新增两条纪律），但没有动这一句。
- 触发与后果：AGENTS.md 是本仓库所有 agent 的规则文件。下一个人（或下一个模型）按它审「DONE 凭什么成立」，会得到一份少了第 6 条的清单，于是 `loop.ts` 里真实执行的判定在规范里找不到出处 —— 这正是「老规则与新规则矛盾」的那一类。
- 建议：这一句补成六项（括号里加 `a real change outside evidence/` 与 docs 的 `src/`、`tests/` 限制），或直接指向 `docs/17` §3（唯一权威清单）。

### 3. [P3] docs/27-rule-enforcement-table.md:15-27 — 「规则执行清单」漏了本轮刚写进技能正文的三条规则，并因此违反它自己第 45 行的准入规则

- 证据：表只有 11 行（1 探针全绿、2 证据文件、3 evidence 之外一条改动、4 docs 不动 src/tests、5 refactor 至少一条探针、6 写域重叠、7 冻结卡、8 refactor 默认不改 tests、9 垂直切片、10 首条任务、11 大文件先索引）。技能正文里这一轮新增的三节 —— `## Step 0 要不要出卡（强制）`、`## Step 2 歧义先问（强制）` 的「树 + 只问前沿」重写、`## 宽重构例外` —— 在表里一行都没有（`grep -n 'Step 0|前沿|宽重构' docs/27-rule-enforcement-table.md` 零命中）。而同一文件第 45 行写：`新规则没有「谁执行」这一栏，不许进技能正文。`
- 触发与后果：这张表的唯一用途是回答「哪条规则真的有人拦、哪条只是靠人记得」。三个新规则已经进了每个出卡模型的提示词，却不在「谁执行」的账上：读者会把「表里没有」读成「这条不存在」，而它其实每天都在要求模型做事（只是没人核对）。上一轮同类问题（表漏本轮已落地闸机 + 四条新文案规则）被记为 P2，这一轮的补丁把闸机三行补齐了，三条纯文案规则仍然缺席。
- 建议：补三行，谁执行一律写「一行纪律」或「未强制」，出处指到技能正文的节号；或按第 45 行把三节从技能正文撤出。

### 4. [P3] docs/27-rule-enforcement-table.md:24（第 8 行）— 把「在验收里写清为什么」放在「谁执行：闸机」这一列，理由其实没有任何执行者

- 证据：表行 `kind=refactor 默认不改 tests/**，非要动就写进该任务 scope 并说明理由 | **闸机**（写域）：测试不在 scope 里就改不了；理由写在验收文本里`。写域闸机只判「路径在不在 scope 里」（`loop.ts` 的 `outsideScope`），`loop.ts`、`shared/redline-card-plan.ts` 里没有任何一处读 acceptance 里的「理由」。技能正文 `src/host/handoff-skill.ts:228` 同样写了 `并在验收里写清为什么`。
- 触发与后果：这一行的「谁执行」读起来是「闸机管两半」，实际只管网域那一半；理由那一半是纯文案。上一轮的 P2（refactor 不改 tests 只有文案）修到了「默认不改 + 写进 scope」，剩这一句仍然把未强制写成已强制，读者会低估洞的数量。
- 建议：谁执行改成「闸机（写域）+ 一行纪律（理由）」，或把「理由」那半句移到技能正文的说明段而不进这张表。

### 5. [P3] src/host/handoff-skill.ts:244 — 自检句「任何任务都要有 `evidence/` 之外的真实改动」比闸机严，且它的例外只写在别处；新用例又把这句钉死

- 证据：技能正文 `- 实证：…；任何任务都要有 evidence/ 之外的真实改动。`；闸机是 `if (changed.length > 0 && changedOutsideEvidence.length === 0)`（`loop.ts:1660`）—— `changed.length === 0`（一处也没改）**放行**，`docs/12:151` 与 `docs/17` §3 也把这个例外写成了规则的一部分。新用例 `tests/channel/handoff-skill.spec.ts`（describe「the card names the optional task kind and its two hard limits」）用 `assert.match(sectionOf(content, '## 出卡前自检'), /任何任务都要有…/)` 把它锁成必须保留。
- 触发与后果：写卡的模型读到「任何任务都要有」，会以为「diff 为空」会被打回，于是给本来无事可做的收尾/重试任务硬凑一处改动（甚至是伪改动）；而闸机恰恰是故意放行的。上一轮把这条记为三处口径不一（技能/闸机/报错），本轮把闸机那侧写进了 docs，技能这侧没改，现在是「技能 vs docs」两处对同一状态给了相反答案。
- 建议：技能这一句补上闸机真实的边界（例如「`evidence/` 之外至少一条改动；确实只是把文件恢复成基线、diff 为空时，判定权归探针与验收文件」），用例跟着改。

### 6. [P3] src/shared/redline-card-plan.ts:56-58（`TASK_KIND_LABELS.docs`）— 执行侧渲染说「只写文档与证据」，闸机只挡 `src/**` 与 `tests/**`，中间的 `scripts/**`、`package.json`、`demo/**` 全放行

- 证据：`docs: '只写文档与证据，不改 src/ 与 tests/'`（`TASK_KIND_LABELS`，经 `taskKindNoteOf` 渲染进 `TASKS.md`、任务清单、导航）；闸机 `CODE_SCOPE = ['src/**', 'tests/**']`（`loop.ts:1500`），判定是 `changedOutsideEvidence.filter(path => pathInScope(path, CODE_SCOPE))`（`loop.ts:1670`）。
- 触发与后果：一条声明 `kind:'docs'` 的任务改了 `scripts/release-check.mjs` 或 `package.json`（都是可执行/行为性改动），审计全绿，而执行者看到的标签、`docs/27` 的第 4 行（「闸机：任务级审计，声明与事实不符判红」）都说它只该写文档。`docs/27` 的「还开着的洞」7 条里也没有这一条。
- 建议：要么把 `CODE_SCOPE` 扩到仓库里所有可执行代码目录（`src/**`、`tests/**`、`scripts/**`、`demo/**`、`bin/**` + 根 `package.json`），要么把标签与 docs/27 第 4 行如实收窄成「不改 `src/**`、`tests/**`」，并在洞里补一行。

## Contract-Composition

### 7. [P2] src/host/goal-supervisor/create.ts（`prepareGuardRun`，唯一的台账写入点）— `refactor 至少一条探针` 只在前三个入口执行，写到盘上的那一个不复核；冻结进台账的违规卡片此后没有任何运行期判定会再抓

- 证据：规则只有一处实现 `if (taskKindOf(task) === 'refactor' && !probedTaskIds.has(task.id))`（`shared/redline-card-plan.ts:465-474`），三个调用点分别是卡片 schema（`redline-action-card.ts:306`）、自检 CLI（`guard-card-lint.ts:664`）、发车预检（`redline-preflight-ops.ts:969`）。`prepareGuardRun` 只在第一次写盘前校验 kind 的**取值**和「任务是否在表里」（`create.ts:686-701`），没有调用 `cardPlanProblemsOf`；`guard.prepare`（`redline-guard-ops.ts:461`）是唯一调用方，也不跑计划判定。
- 触发与后果：一次手写的 `guard.prepare` 调用（或一个跳过预检的旧客户端）带 `taskKinds: { T1: 'refactor' }` 且 `probes: []`，会冻结出一份台账：`TASKS.md`、任务清单、导航三条渲染都写「类型：refactor（只重构、不改行为，至少一条探针证明）」，而 `task.probes` 是空的；`taskAcceptanceOf` 里没有 refactor 分支，这条任务可以靠零探针 DONE。规则在三个门口都拦，唯独在真正落盘的那道门缺席 —— 台账是唯一真相源，它一旦写错就没有下游能纠正。
- 建议：在 `create.ts` 构造完 `stateTasks` 之后、`store.update` 之前，用同一份 `cardPlanProblemsOf` 复核一次（任务 + 探针），有 `task.refactor.probe` 就抛错拒绝发车；消息原样复用，不新写一句。

### 8. [P3] src/host/goal-supervisor/loop.ts:1659-1679 + src/host/goal-supervisor/anchor.ts:180-182 — 打回时把「你多改的路径」塞进 `missing`，导航又把 `missing` 渲染成「差这一项」，文案自相矛盾

- 证据：新判定的返回值是 `missing: changed.slice(0, 8)`（只写了证据那一条）与 `missing: code.slice(0, 8)`（docs 动了代码那一条）；导航渲染为 `lines.push(`差这一项：${last.missing.join('、')}`)`，下一步是 `让子会话只补上面「差这一项」，只改允许改的路径里的真实代码`（`anchor.ts:180,182`）；`TaskAcceptance.missing` 自己的注释还写着 `Concrete items still open (probe ids, acceptance files, changed paths, or the card hash)`。
- 触发与后果：一条只写了 `evidence/t1/report.md` 的任务被打回，执行会话收到的导航是「没过（T1）：只改了 evidence/…／差这一项：evidence/t1/report.md／下一步：只补上面差这一项」。它被要求去补一个自己刚写完的文件，而真正要做的是「去改代码或把任务改成 docs」。docs 那条更糟：`missing` 列的是它**多改**的 `src/` 文件，「只补这些」等于让它继续扩大改动。
- 建议：`missing` 只放「还没有的东西」（探针 id、缺的文件）；「改动清单」另开一个字段（或用 `reason` 说清），导航按字段分别渲染。

### 9. [P3] src/host/goal-supervisor/loop.ts:1731-1732 — 探针文件「能解析但类型漂移」（`probes` 不是数组）不走新增的「判红」，而是把审计打崩；与刚写下的「未知不等于通过」不一致

- 证据：`const probeFile = await deps.store.readProbeFile(task.id).catch(() => null)` / `const probes = probeFile?.probes ?? []`（只兜住 promise 拒绝）；`readProbeFile` 是 `readJson<TaskProbeFile>`，只 `JSON.parse` 后直接断言类型（`store.ts:197-199, 314-320`），没有形状校验。手改 `{"probes": {}}` 或 `{"probes": "x"}` 时 `probes` 不是数组，下一行 `probes.filter(...)`（:1736）与 `for (const probe of probes)`（:1828）直接抛 `TypeError`。
- 触发与后果：审计异常从 `auditTask` 冒到 `attach.ts:1378-1404` 的 `handler`（外层没有 catch），宿主只会在日志里留下一条错误；会话侧拿不到任何打回导航（`next` 永远不返回），任务停在 `IN_PROGRESS` 且没有 `lastAcceptance`。新规则要挡的正是「读不到定义」这一类未知，但只有 JSON 语法错与 ENOENT 被覆盖，类型漂移变成崩溃。
- 建议：解析后补 `Array.isArray(file?.probes)`（以及 `probes.every(p => typeof p?.id === 'string')`）的检查，不成立就与「读不到」同一条判红路径；理由文案可复用 `unreadableProbeDefsReason`。

### 10. [P3] src/host/goal-supervisor/loop.ts:1536-1539（`probeDefsChangedReason`）— 探针种子是运行级（全部任务），但打回文案不点名是哪条任务的探针文件，执行者无法定位

- 证据：`probeSeedOfStore` 读的是 `state.tasks` 全部任务的 `probes/<任务>.json`（`loop.ts:1470-1476`），`frozenCardOk` 对整个种子比一次；判不一致时的文案是 `'探针定义与冻结卡不一致：probes/<任务>.json 被改过（…）'` —— 占位符 `<任务>` 是字面文本，没有任何 taskId。
- 触发与后果：人手改了 `probes/T2.json`，正在跑的 T1 被打回，理由是「probes/<任务>.json 被改过」。T1 的执行者去查自己的 `probes/T1.json` 完好无损，于是要么忽略打回、要么开始乱试 —— 而 `docs/17` §3 明确承诺打回时把「哪一条、缺什么」写进 `lastAcceptance`。
- 建议：在 `probeSeedOfStore` 里同时算出第一处不同（任务 id + 探针 id），把 taskId 带进 reason；`frozenCardOk` 保持布尔，定位信息由调用方算。

## Notes

- **存疑（缺全量证据）**：本轮改动没有任何一次全量套件记录 —— 报告里是 `pnpm typecheck` + 10 个 spec / 341 条 + host 34 条，`pnpm verify` 与 `vitest run`（还会跑 host/spike/client）都没跑，`guard-card-lint` 那一组还要 `pnpm build` 之后才绿。新增的第 6 条判定是全局的（任何任务），我按只读规则没有跑 vitest，只静态抽查了 17 份会断言 `DONE` 的 spec：其中出现 `evidence/` 字样的只有 `goal-supervisor-v2-determinism`、`goal-supervisor-anchor`、`goal-supervisor-loop`，前两者同时写 `src/`，所以**没有发现**会因此转红的既有断言 —— 但这不是全量证明，合并前必须真跑一次。
- **探针种子不含 `probe.taskId`（不算缺陷）**：`probeSeedOf` 只拼 `id/weight/enabled/spec/timeoutMs`，组名已经带任务 id；`ProbeDef.taskId` 在冻结后没有任何读者（gates 存的是 probe id），所以改它不影响行为，不单列。
- **docs/27:41 的体积数字归因错了**：文档写「169 行 / 6,417 字，按 HEAD 源码实测」；HEAD 实测是 135 行 / 5,346 字（r-env 报告自己也这么记），工作树现在是 170 行 / 6,301 字。数字随版本浮动那句救回一半，但「按 HEAD 源码实测」是假的。
- **docs/12:132 同族漏改**：`留空时该任务没有机械探针门禁，只按 scope、证据文件与冻结卡哈希判定` —— 也不含第 6 条（探针留空≠判定只剩三条）。影响比 363 小，一并改更省事。
- **docs/12 与 README 的决策表行数不一致**（`6 行决策表` vs `7 行决策表`）：改动前就有，本轮改过 README 那一句但没动数字，不新报为缺陷。
- **`kind` 到不了 L1 冻结卡正文**：`frozenCardText` 只有 goal/acceptance/discipline（`anchor.ts:46-48`），任务表不在其中，所以「kind 属于卡片内容、进冻结哈希」在注入给会话的那一段永远看不见；执行侧三处已经能看到，暂列 Notes。
- **宿主 goal 镜像不渲染 kind**：`mirror.ts:113` 的任务清单是 `- [ ] ${task.id} ${task.title}（${status}）`。docs/27 洞 6 只写了里程碑材料，镜像算第四面，价值低。

## 两个必答问题

**(a) 新规则是真被闸机执行，还是只写在文案里？** 逐条（都回代码核过）：

| 规则 | 今天谁执行 | 结论 |
| --- | --- | --- |
| 探针必须全绿 | 插件自己跑 + `taskAcceptanceOf` | **真闸机** |
| 声明过探针但 `probes/<任务>.json` 读不到 → 红 | `taskAcceptanceOf:1581-1591`（排在冻结哈希与零探针判定之前） | **真闸机**（只覆盖 ENOENT 与 JSON 语法错，类型漂移见第 9 条） |
| 任何任务都要在 `evidence/` 之外至少一条真实改动 | `taskAcceptanceOf:1659-1667` | **真闸机**，但空 diff 有意放行，技能正文（第 5 条）没写这个例外 |
| `kind=docs` 不动 `src/**`、`tests/**` | `taskAcceptanceOf:1669-1679` | **真闸机**，只覆盖两层目录（第 6 条） |
| `kind=refactor` 至少一条探针 | `cardPlanProblemsOf` → 卡片 schema / 自检 CLI / 发车预检 | **真闸机（三个门口）**；唯一写台账的 `guard.prepare` 不查（第 7 条） |
| `kind=refactor` 默认不改 `tests/**` + 说明理由 | 写域闸机（不写进 scope 就改不了） | 写域那半是真的；「说明理由」那半**只有文案**（第 4 条） |
| `kind` 进冻结哈希 | `taskKindSeedOf` + `guardHashOf` + `frozenCardOk` | **真闸机**；无 kind 的旧卡字面哈希逐个复算不变 |
| 探针定义进冻结哈希 | `probeSeedOf` + `frozenCardOk(state, probeSeed)` | **真闸机**；无 `probeSeed` 的旧台账不追溯（已在 docs/27 洞里写明） |
| `TASKS.md` / 任务清单 / 导航显示非 behavior 的 kind | 三处共用 `taskKindNoteOf` | **真渲染**（behavior 与旧台账逐字不变，用例是渲染级断言） |
| R12 软链闭包 | `closureRootsOf` + `isOwnClosureWitness` | **真闸机**（版本探针）：字面判定先答、realpath 只加丢弃、拿不到只降级 |
| Step 0 要不要出卡 / Step 2 前沿提问 / 宽重构例外 | 无机制 | **只有文案**，且这三条不在 docs/27 的账上（第 3 条） |

**(b) 有没有制造第二真相源，或留下与新规则矛盾的老规则？** 有四组，全部是本轮的残留而非新造：

1. **验收条数**：`docs/12:363` 仍列旧五条（与同文件 151 行的六项相反）；`AGENTS.md:12` 仍列五条。两处都早于本轮、都该被「同步」覆盖到（第 1、2 条）。
2. **evidence 规则**：技能正文「任何任务都要有」vs 闸机「空 diff 放行」vs docs/12、docs/17 已写明的例外 —— 三份成文，两种答案（第 5 条）。
3. **docs 的语义**：`TASK_KIND_LABELS.docs` 说「只写文档与证据」，闸机只挡 `src/**`、`tests/**`（第 6 条）。
4. **规则执行清单本身**：docs/27 声称「每条规则今天由谁执行」，但技能正文这一轮新增的三条规则一行都没有，且违反它自己第 45 行的准入规则；第 8 行还把「理由」记在闸机名下（第 3、4 条）。

**已核对无问题的关键不变量**：

1. **老卡冻结哈希逐字不变**：`kinds`/`probes` 为空时不写进 seed 对象（`create.ts:209-230`），我用仓库自己的 `stableHash` 从改动前的 seed 形状独立复算，得到 `073c61e9…cd1b2`，与用例字面值一致；创建期与审计期折叠的是同一个种子（`taskTable` + `stateTasks` 的 kinds），所以老台账不会被这一轮误判成「改过冻结卡」。
2. **探针种子只由卡片内容决定**：`probeSeedOf` 只拼 `id/weight/enabled/spec/timeoutMs`，`confirmedAt` 明确不进；`prepareInputOf` 的 `probesOf` 原样透传 `spec` 对象、`serialize` 用 `JSON.stringify(..., null, 2)`，所以「发车时算的种子」与「审计时从文件读回来的种子」在同一份定义上是同一个字符串（这也是删除/改写 `probes/<任务>.json` 必被抓到的原因，端到端用例已覆盖）。
3. **`changed` 入参真的来自 audit 的改动集**：两个调用点都传 `changedInScope`（`changedAll ∩ 本任务 scope`，`loop.ts:1927-1942`），自动并入测试文件后重判时传的是 `changed`（原集合 + `auto.paths`，`loop.ts:1974-1987`），且同一份 `changed` 就是 `finishTask` 提交时用的集合 —— 判定、提交、证据三条读的是同一个 diff。
4. **非法 kind 全链 fail-closed**：卡片 schema `z.enum` 拒绝、自检 CLI 报 `card.plan.invalid` 且不静默丢成 behavior、发车预检 `badRequest`、`taskKindsOf` 任何形状非法一律 `return null` → `fail(badRequest)`、`prepareGuardRun` 再校验一遍「值合法 + 任务在表里」。没有任何一条路径会静默退回 behavior。
5. **R12 只往「更严」的方向走**：`closureRootsOf` 只增根（字面根 + 根的真路径 + 依赖目录的真路径），`isOwnClosureWitness` 先答字面判定，realpath 失败时返回 false（= 与改动前的字面结论相同，不新造拒绝、也不新增信任）；`probeRunningTree` 的探针包顺序、manifest 读取、home 锚点与 fail-open 终点一字未动。

P0=0 P1=0 P2=2 P3=8

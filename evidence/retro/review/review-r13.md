# R13 评审 · 「六份 → 七份验收清单漂移比对」

评审对象：`src/shared/redline-acceptance-checklist.ts`（新）、`tests/channel/acceptance-checklist-drift.spec.ts`（新）、`loop.ts` 打回文案与头注释、被同步的 9 处断言。
只读评审，未改任何被测文件。固定点核对：本 worktree HEAD=`2964b7a`，`17f0606` 是它并入 dev 的 merge，两棵树的 `git diff --stat` 为空，结论等价。
新 spec 实跑：`vitest run --project channel tests/channel/acceptance-checklist-drift.spec.ts` → 16 passed（我这一侧复跑，非转述）。

## 五问直答（细节与证据在下面三轴里）

| 问 | 答 | 一句话 |
| --- | --- | --- |
| A 权威常量与代码一致吗 | **不完全一致**，两处 | ③「全部由插件实际执行」与 heavy 探针沿用上一轮 pass 不符；⑥ 缺「diff 为空放行」这条边界，而两份拷贝写了它 —— 权威反而不如拷贝准 |
| B 代码新增第七项会红吗 | **不会** | 这条 spec 从不读代码里的分支，它防的是「拷贝之间打架」，不是「拷贝落后于代码」—— 是洞，修法见 Contract 第一条 P2 |
| C 切段有多脆 | 漏项会**响**，但「只剩六个词」会**静默绿** | 三个具体失效姿势都写在 Contract 的两条 P2 里 |
| D 9 处断言被放宽了吗 | **没有 `assert.equal` 降级成 `match`** | 3 条 v2 断言从整句收成前缀，因此分不出新旧文案；但那句话在别处仍被一条 `assert.equal` 逐字钉死（只是挂错了用例，见 Contract 第二条 P3） |
| E 退休名单会误伤吗 | **会** | `earlier releases listed five checks` 直接命中；「旧口径是『不动 src/** 与 tests/**』」这种正确历史叙述也命中 |

## Spec

[P3] src/shared/redline-acceptance-checklist.ts:73 — ⑥ 的权威表述少了「diff 为空放行」这条边界，导致「唯一权威」比两份拷贝更不准
- 证据（常量原文）：`statement: '⑥ evidence/ 之外至少一条真实改动；声明 kind:docs 的任务每一处改动只能是 .md 或落在 evidence/ 里。'`
- 证据（代码实际判定）：`loop.ts:1821-1822` `const changedOutsideEvidence = changed.filter(path => !pathInScope(path, EVIDENCE_SCOPE))` / `if (changed.length > 0 && changedOutsideEvidence.length === 0)` —— 一处也没改（`changed.length === 0`）**能过**，`loop.ts:1817-1820` 的注释把这条写成了有意的边界。
- 证据（拷贝写法不一致）：`docs/12-user-guide.md:151` 与 `docs/17-goal-supervisor-design.md:49-50` 都带了「一处也没改的任务不在这里判红」，而 `README.md:124`、`README.zh.md:124`、`AGENTS.md:12`、`src/host/handoff-skill.ts:215`、`loop.ts:1708` 都没有。七份里 2 份有 5 份没有，常量也没有，16 条用例全绿。
- 触发：一条「把文件恢复成 HEAD」的收尾 / 重试任务，diff 为空时插件判过；而模型真的读到的那一段（`handoff-skill.ts:215`）写着必须先有「`evidence/` 之外至少一条真实改动」。子会话于是继续改文件去凑一条改动 —— 这正是本轮想消掉的那类白干。
- 建议方向：常量 ⑥ 补一句「一处也没改（diff 为空）不在这里判红，判定权归探针与验收文件」；同步改 `src/host/handoff-skill.ts:215` 与 `loop.ts:1708`（模型与实现者读的两处）。README / AGENTS 是摘要，可留。

[P3] src/shared/redline-acceptance-checklist.ts:55 — ③ 的时序口径与 ④ 不一致：读者以为「本轮全跑过」，实际 heavy 探针在未变的工作区上直接沿用上一轮的 pass
- 证据（常量原文）：③ `配置的探针全部由插件实际执行且退出码 0`；④ `卡上声明的项目冒烟命令（如有）在本次审计里通过，退出码 0`。同一张表里一项说「本次」，另一项不说。
- 证据（代码实际判定）：`loop.ts:2006` `const runHeavy = !priorRequiredPass || scopeMoved`、`loop.ts:2007` `if (preProbeRejection === undefined && runHeavy)`、`loop.ts:2031` `results[probe.id] = outcomes[probe.id]?.result ?? prior ?? 'unknown'`，然后 `loop.ts:1767` 只看 `results[probe.id] !== 'pass'`。工作区没变、上一轮已绿的第二次审计，heavy 探针一条都不启动，任务照样通过。
- 触发：任何一次「上一轮已全绿、这一轮没碰写域」的重复审计 —— 用户在用户指南里读到的是「探针全部由插件实际执行」，而这一轮插件没执行那条 heavy。
- 附带（同一句话更窄的一处，只有手改台账才可见）：代码是 `probes.filter(probe => probe.enabled)`（`loop.ts:1766`），常量说的是「配置的全部」。卡片类型把 `enabled` 钉成 `true`（`src/shared/redline-action-card.ts:346`），所以正常路径观测不到，不足以单独计一条，写在这里免得下次又当成新发现。
- 建议方向：③ 改成「配置的探针全部由插件判定为通过（未变的工作区上 heavy 探针沿用上一轮结论，不重跑）；声明过探针却读不到定义判红」。

## Standards

已核对：无 P0–P3。

- 判定表先于实现这一点是做到的，而且没有从实现反推期望：`tests/channel/acceptance-checklist-drift.spec.ts:39-46` 把 `EXPECTED_KEYS` 另写一份，并在注释里写明「若改成 `ACCEPTANCE_CHECKS.map(...)`，数组自己换序也测不出来」。这是本轮最该保留的一处写法。
- 重复不是坏味道，但「重复 + 只比关键词」是：见 Contract 的 P2-1。两处纯风格选择不计 P（`normalize` 吃掉行首 `*` 装饰、`checklistOf` 用 `indexOf` 切段），理由与边界写进了 Notes。
- `src/shared/redline-acceptance-checklist.ts` 不读盘、不碰 `node:*`，两半都能用；漂移 spec 只读文件、只写 `tmpdir()`，`afterEach` 收干净（`:253-256`）。仓规要求的两半边界没被破坏。

## Contract-Composition

[P2] tests/channel/acceptance-checklist-drift.spec.ts:215-239 — 断言只覆盖「关键词在不在、第一次出现的位置递增」，不覆盖「这一项是什么意思」和「一共几项」，所以代码新增第七项检查时这条用例全绿
- 证据（断言全部内容）：`const at = checklist.search(anchorOf(copy, check))` → `assert.ok(at >= 0, ...)` → `positions[index - 1] < positions[index]`。三个动作都只用到 `check.zh` / `check.en` 两个关键词正则（`redline-acceptance-checklist.ts:44-76`），锚点本身是 `scope` / `证据文件` / `探针` / `冒烟` / `冻结卡哈希` / `evidence/` 之外` 这种单词。
- 证据（它确实不看代码）：spec 对 `taskAcceptanceOf` 的唯一引用在 `:21`，只用于 `:298` 的 R1–R4 夹具；全文件没有一处断言循环数字 ①…⑥、也没有一处断言「这份拷贝恰好六项」。
- 触发（B 的答案）：在 `taskAcceptanceOf` 里加第七个 `return { passed: false ... }`，只要不往 `ACCEPTANCE_CHECKS` 里加键，这条 spec 不会红。它防的是「七份之间互相打架」，不防「七份一起落后于代码」。这也解释了为什么 ⑥ 的空 diff 边界能在 5 份拷贝里缺失而 16 条全绿（见 Spec 第 1 条）：关键词在、顺序对，就算过。
- 触发（C 的第一个失效姿势：一份拷贝被改写成「只剩六个词」仍绿）：把 `docs/12:151` 改成「**任务验收是确定性的（六项）**：scope、证据文件、探针、冒烟、冻结卡哈希、`evidence/` 之外，详见 docs/17 §3。任一项不过，任务保持 `IN_PROGRESS`」，六个锚点齐全且递增 → 绿，但这一份已经不解释任何一项。今天 `src/host/handoff-skill.ts:215` 就是这种 92 字的裸枚举（实测切出的段长 92 字），它绿着 —— 也就是说「各自自含」这条设计前提，测试从来没有验过，只验了「关键词齐」。
- 触发（C 的第二个失效姿势：切段把标题当协议，改标题会红、但红的理由答非所问）：`docs/17` §3 标题从「## 3. 任务级验收：六条确定性检查」改成「## 3. 任务级验收：确定性六条」，报的是 `design-doc（docs/17-…）找不到清单起点`（`:145`），不是「少了一项」；反向的失效更值得记 —— 把条目写成表格（`| ① | 改动不出 scope |` 一行一项）仍然绿，但把同一张表写成「表头六个键、正文空」也绿。切段只认 `indexOf`（`:144-148`），段内是什么它不问。
- 建议方向（最小可选修法，二选一）：
  1. **真补（推荐，≈20 行）**：让 `TaskAcceptance` 带回命中的规范键（`readonly check?: AcceptanceCheckKey`，`taskAcceptanceOf` 的每个打回分支各填一个），在 drift spec 里用 6 个夹具断言「六个键各被触发过一次，且没有键从未被触发」。新增一类检查时类型上拿不到合法键 → 必须先加键 → `:158` 的「长度=6」立刻红 → 逼着七份同步。注意它的边界：同一类检查里再多一个分支（复用已有键）仍然抓不到。
  2. **廉价 tripwire（不改运行时）**：断言 `loop.ts` 那段头注释里 ①…⑥ 的编号个数 `=== ACCEPTANCE_CHECKS.length`。只抓「照惯例编号的人」，抓不到绕过去的人 —— 所以这条洞只有方案 1 能真补上。

[P2] tests/channel/acceptance-checklist-drift.spec.ts:235-237 + src/shared/redline-acceptance-checklist.ts:16 — 退休说法只在一份拷贝被切出的 92–1048 字窗口内扫，而常量承诺的是「任何一份…就红」；名单本身是关键词黑名单，同义改写绕得过、历史引用会误伤
- 证据（承诺）：`redline-acceptance-checklist.ts:16` `任何一份漏项、换序或写回已退休的说法，那一条用例就红。`
- 证据（实际范围）：`const checklist = await checklistOfFile(copy)`（`:217`）之后 `assert.doesNotMatch(checklist, retired.pattern, ...)`（`:236`）—— 扫的只是 `source.slice(startAt, endAt + end.length)`（`:148`）。实测窗口长度：runtime-skill 92 字 / readme-zh 203 / user-guide 305 / agents-contract 313 / design-doc 424 / readme-en 564 / implementation-comment 1048 字，而 `src/host/handoff-skill.ts` 有 309 行、`docs/12-user-guide.md` 有 481 行。
- 触发：`docs/12-user-guide.md:363` 与 `:149` 都在讲同一份验收，都在窗口外；在那里写回「五项确定性」不会红。这就是「漂移只要挪一段就重新长出来」的那条缝。
- 触发（E 的答案：误伤合法文案）：名单里 `/five deterministic|five checks/iu` 是裸关键词，英文 README 或 CHANGELOG 里写一句 `earlier releases listed five checks`（在记录历史）会命中并报「写回了退休说法」；中文那条第三式 `(?:没有动|没动|不动)s*`?src/…[、，和或与]…tests/` 会命中「旧口径是『不动 `src/**` 与 `tests/**`』，现在改白名单」这种**正确**的历史叙述。今天七份文件全文实测零命中（我按四条模式扫过 7 份全文），所以现在不改也没事 —— 但下一次「顺手记一句历史」就会撞上。
- 触发（C 的第三个失效姿势：同义改写绕过）：第三 / 第四式守的是 docs 任务的黑名单口径，英文只认 `touches neither …`。把旧语义换个说法写回「a `kind:docs` task may not touch `src/` or `tests/`」，一条都不命中，语义已经退回旧口径了。
- 建议方向：退休扫描从「窗口」改成「整份拷贝全文」，并对命中行加一条豁免：同一行含 `历史|曾经|旧版|earlier|previously|formerly|used to` 时不报（≈6 行，同时解决 C 的缝与 E 的误伤）。若希望文档侧也覆盖，`scripts/doc-drift-scan.mjs` 已经在按 `REQUIRED_DOCS` 逐份全文扫、并且已在 `tests/channel/doc-drift-scan.spec.ts` 里跑 —— 把名单挪过去是一处更自然的新家，但那管不到 `.ts` 的两份（`handoff-skill.ts` / `loop.ts`），所以两处都要留。

[P3] tests/channel/acceptance-checklist-drift.spec.ts:241-333 — 这条 spec 自己把「证据文件打回文案」当成 R1–R4 的判定表，却一次也没逐字钉住那句话；唯一的逐字断言挂在另一个用例上
- 证据（本 spec 只做包含判断）：`:313` `assert.match(result.reason, /缺失/u)`、`:320` `/为空/u`、`:326` `/只有空白字符/u`、`:331` `assert.equal(result.passed, true, result.reason)`。
- 证据（唯一的逐字断言在别处）：`tests/channel/goal-supervisor-v2-determinism.spec.ts:397` `assert.equal(plainTask?.lastAcceptance?.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')`，所属用例是 `:375` `writing `## 完成声明` changes nothing` —— 讲的是「完成声明」这条被拔掉的旧机制。
- 触发：有人把这句话改成「验收项对应的证据文件有问题」时，R1/R2/R3 三条全绿（`缺失` 还在最前面），只有那条不相干的用例红；而那条用例一旦被拆分 / 改名 / 删掉，这句话就彻底没人钉了。（D 的问题在此收口：`assert.equal` 没有被降级成 `match`，被放宽的只是 v2 那 3 条前缀匹配：`tests/channel/goal-supervisor-v2-determinism.spec.ts:160,175,210` 与 `tests/channel/goal-supervisor-r11-r14.spec.ts:156,172,305,603` 现在用的是 `/证据文件缺失/`，旧句「验收项对应的证据文件缺失或为空」也满足它 —— 报告中 m6 只红 R3 正是这件事的实测。）
- 建议方向：在 `:310` 的 R1 里补一条 `assert.equal(result.reason, '验收项对应的证据文件缺失、为空、或只有空白字符')`；顺手把 7 条前缀匹配收成 `/证据文件缺失、为空、或只有空白字符/`，别再让它们拿旧句也过。

已核对无问题的几类（逐条说明查了什么）：
- **复用前置条件**：`taskAcceptanceOf` 的夹具（`:258-308`）真的造了 `evidence/t1/report.md` 与 `changed: ['src/a.ts']`，`scope` 含 `evidence/**`，所以 R1–R4 打的是证据那一条，不是被 scope 抢先挡住 —— 我按 `loop.ts:1758`（outsideScope 先判）核过顺序。
- **失败语义**：切段失败是 fail-closed（`:145`、`:147` 都 `assert.ok`），不是「找不到就跳过」；这条是本轮最该保住的性质。
- **幂等与残态**：spec 只读被测文件、只写 `mkdtemp()` 出来的临时目录，`afterEach` 里 `rm(..., { recursive: true, force: true })`（`:253-256`），重复跑不留残态。
- **冷启动与跨会话**：`REPO_ROOT` 由 `import.meta.url` 推出（`:31`），我在 `.agents/worktrees/dsh-f0b486b0-dd91` 这个隔离检出里跑通 16 条，说明没有假定「在主仓才成立」。
- **协议与解析边界**：`normalize`（`:135-140`）只动空白与反引号转义，不动词句 —— 我核对过它不会把「五条确定性」洗成别的字；但它也把行首 `*` 装饰吃掉，所以中文锚点不能跨硬折行（`证据文件` / `冻结卡哈希` 被折成两行就永远匹配不上，红得让人迷惑）。这属于下一次改文档时的摩擦，不是缺陷，写进 Notes。

## Notes

- `checklistOf` 用自然语言标题当机器协议（`:52-56` 的注释已承认「改了标题直接红」）。这是有意的 fail-closed，不计 P；但下次改 `docs/17` §3 标题时，报错信息只说「找不到清单起点」，改的人未必立刻明白「是标题变了不是内容丢了」。措辞里加一句「若是改了标题，请同步改本用例的 start」成本极低。
- `README.md:122` / `README.zh.md:122` 把行为格验收表指去 `docs/archive/17-goal-supervisor-design-history.md`，而 `docs/17` 是当前设计；这是既有写法，不在本轮范围，只记一句。
- 用户偏好是「同一条事实出现第三份拷贝时改成指针」。实测这条 spec **不拦指针**：一份拷贝改写成「见 docs/17 §3」并把六个关键词留在句子里，仍然全绿（这也是 P2-1 的另一面 —— 它既拦不住「只剩关键词」，也拦不住「退化成指针」）。所以本轮没有把重复锁死，是指针还是自含仍然由人决定；但如果哪天真的收成指针，别指望这条 spec 替你记住「指针要指向哪一段」。
- 「证据文件」这个词在常量 ②、打回文案、`docs/27` 里都用来指「验收里点名的文件」，而代码实际查的是任何被点名的路径（`src/report.md` 也算）。这是既有的叫法，不是本轮引入；若哪天要改，三处一起改。

P0=0 P1=0 P2=2 P3=3

还剩 P0–P3 共 5 条：P0 0 / P1 0 / P2 2 / P3 3。

已核对无问题的关键不变量：
1. 七份真的逐份比对了，少一份会红：`COPIES` 7 条 + `assert.equal(COPIES.length, 7)`（`:203`）+ id 顺序与中英分组写死（`:204-212`）；`evidence/retro/r13/mutate.mjs` 的 m4 实测删一份只红那一条。
2. 顺序不是自证的：`EXPECTED_KEYS`（`:39-46`）另写一份，常量数组自己换序也会红 —— 这条挡的是「实现改了自己跟着改」。
3. 锚点不会退化成空正则：`:169` 先要求每条中文锚点认得出自己的权威表述，`:171` 再要求六句互不相同。
4. 打回文案的三种状态真的被区分：R1 不存在 / R2 零字节 / R3 只有空白，各断言一个词，R4 反例断言「不出现」，且 `:331` 要求 `passed === true`（不是只断言文案）。
5. 本轮没有把运行时判宽：`preProbeRejectionOf` 是同一判定搬家（`loop.ts:1753-1757` 与 `:1911-1918` 共用一处），R14 的 F1/F2/F3 正反例都在 `goal-supervisor-r11-r14.spec.ts:331-438`。

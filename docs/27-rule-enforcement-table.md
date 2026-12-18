# 规则执行清单：谁在拦，谁只是靠人记得

> 用途：让你看见洞，不补洞。这张表只回答一件事——每条规则今天由谁执行。规则原文按行给出处，这里不复制实现细节。
> 2026-12-10 第二轮更新：R1/R2 落地 + 两轮评审修复后重写；每条都能指到真实代码行或技能正文小节。
> 2026-12-18 收口补充：旧面板正式下线后的门禁负向守卫、诊断解耦接缝与文档规则见下表 #13–#17。

## 四种执行者

- **闸机**：机器判定（任务级确定性验收、自检 CLI / 卡片预检 / 发车预检、发车前 prepare、冻结卡哈希），绕过的唯一方式是改卡重来。
- **一行纪律**：写在技能正文或本文件里的一句话，没人核对。
- **fresh 评审**：派只读评审子会话，从需求与实现两面看，结论靠人判。
- **未强制**：今天没有任何机制。

## 真规则与它的执行者

| # | 规则 | 谁执行 | 原文出处 |
| --- | --- | --- | --- |
| 1 | 探针必须全绿；定义读不到 / 形状不对 → 判红（未知不等于通过）；**卡被改的那一轮一条探针都不跑** | **闸机** | `loop.ts` 的 `taskAcceptanceOf`、`preProbeRejectionOf`，`store.ts` 的 `readProbeFileState` |
| 2 | 验收点名的文件必须存在，且**真的有内容**（至少一个非空白字符）；裸文件名（`report.md`）也查，白名单扩展名不含 `.js` | **闸机**：判据只有一处（`src/shared/redline-acceptance-paths.ts`），审计 / 导航 / 卡片预检三个读者共用；`nonEmptyFile` 在 `loop.ts` | `src/shared/redline-acceptance-paths.ts`、`loop.ts` 的 `nonEmptyFile` |
| 3 | 任何任务都要在 `evidence/` 之外至少一条真实改动；空 diff 放行 | **闸机** | 同上 |
| 4 | `kind=docs` 的每一处改动只能是 `.md` 或落在 `evidence/` 里 | **闸机**：白名单只有一处（`isDocsTaskChangeAllowed`），标签与 reason 引用同一常量 | `src/shared/redline-card-plan.ts`、`loop.ts` |
| 5 | `kind=refactor / experiment` 至少一条探针 | **闸机**：卡片 schema / 自检 CLI / 发车预检**以及发车 prepare** 同一条纯函数、同一句文案；问题码表只有一份（`task.refactor.probe` / `task.experiment.probe`），发车口按码过滤，新增一类不用改第二处 | `src/shared/redline-card-plan.ts` 的 `cardPlanProblemsOf`、`isProbeRequirementProblem` |
| 6 | 写域重叠又没有依赖，必须拦 | **闸机**：四个入口同结论 | `docs/26` §四 B7、§十 F22 |
| 6b | 发车前体检 8 项：目标可读 / 验收可机器判 / 写域可写 / 依赖现在就有 / 无人工或 CI 动作 / 自动检查真跑过一次 / 有成本量级 / 判据同源；**有红不发车** | **闸机**：`guard.preflight` 恒算一份 8 项报告（`exam`，additive）；`guard.prepare` 对带卡片身份（`cardId`）的发车**强制要求** `exam`，缺失直接拒绝且不落运行目录，再校验指纹 + 8 项无红；报告落运行目录 `preflight.json` / `preflight.md`；贴卡前的自检 CLI `--json-card` 跑同一份 8 项 + 计划一致性（`preflightPlanAuditOf`：`carryIn` 来源可读性 / 落点 vs 基线 `--base` / 本机大小写语义；红退出 1；黄逐条 `⚠` 提醒并退出 0，与发车门只拦红一致；零模型调用、不执行探针；工作树权限等环境事实仍宿主判），`--card` 旧 Markdown 可选兼容路径不跑 8 项；定时创建前 `scheduleExamRefusalOf` 对红灯卡直接拒绝且不写记录。客户端（Action Card 点击/定时路径）把本轮报告带进发车口，并按 `items[].level` 在红灯时禁用「发车」并列红灯（旧面板对话框已随 2026-12-18 下线删除）。不带卡片身份、也不带 `exam` 的老调用方保持历史行为（兼容，见已闭合的洞 13） | [docs/30](30-preflight-exam.md)、`src/shared/redline-exam.ts`、`src/host/preflight-exam.ts`、`src/host/redline-guard-ops.ts`、`src/host/redline-preflight-ops.ts`、`src/cli/guard-card-lint.ts` |
| 6c | 卡上必须有成本量级（`details.costEstimate` 一句量级，最长 200 字）；**必须填，不设上限、不影响发车预算**，缺它 = 红灯 | **闸机**：① 体检第 7 项（`costEstimateProblemsOf`，等级红）与发车口 `examGateOf` 的双绿门；② 卡片预检把 8 项红/黄并进同一份清单并禁用「发车」与「定时」；③ 定时创建前 `scheduleExamRefusalOf` 直接拒绝且不落盘；④ 贴卡前自检 CLI `--json-card` 点名 `cost.estimate` 退出 1。卡片上有成本输入框：模型写的值作默认，人工值（非空）优先；改完立即重算体检，发车与定时载荷带同一个值（没人填时绝不替人编一个） | `docs/30`、`src/shared/redline-exam.ts`、`src/host/redline-card-schedule.ts`、`src/cli/guard-card-lint.ts` |
| 7 | 不许改冻结卡 | **闸机**：哈希覆盖 goal / 验收 / 纪律 / 任务表 / `kind` / 探针定义；探针被改会点名是哪条任务；卡被改动、探针文件读不到、探针文件形状不对 → 一律走 `humanOnly`（导航只说「等发车人处理」，**不交子会话去补**；原因逐字写在那条「没过」里，探针两类说的是「未知不等于通过」）。**运行不会真停**，见洞 8；老台账没有 `probeSeed` 时不追溯 | `src/host/goal-supervisor/create.ts` 的 `guardHashOf`；`loop.ts` 的 `frozenCardOk` 与 `probeChangedTaskIdsOf` |
| 8 | `kind=refactor` 默认不改 `tests/**`；非要动就把文件写进该任务 `scope` | **闸机（写域）**：测试不在 scope 里就改不了——**例外**：`enforce` 模式下「越界集合全是基线里已存在的 `tests/**/*.spec.ts(x)`、探针全过、不撞他人写域、未满 3 次」时插件会自动并入写域再重判（G2 适配，`scope.ts` 的 `decideAutoTestScope`，`loop.ts` 调用）；**但本轮是 humanOnly 打回时不得自动扩域** | 技能正文「督导运行参数」 |
| 8b | 改测试要「在验收里写清为什么」 | **未强制**：没有字段也没有判定，靠评审读那行字 | 同上 |
| 9 | 每片必须是垂直切片，不许按层横切 | **未强制**：没有门；里程碑评审会读卡，但它的验收项里没有「这一片是不是横切」 | 技能正文 §垂直切片铁律（`src/host/handoff-skill.ts:123`） |
| 10 | 首条任务只能写会话自己干得了的事 | **未强制**：靠人发车前读一遍 | 技能正文 §首条任务（同文件 :153） |
| 11 | 大文件先索引再切片 | **一行纪律**：写在执行纪律那一行里，没人核对 | 同文件 :150 |
| 12 | 支持哪些 DSH 版本只写一处；`package.json`（`engines.dsh` + DSH peers）与 README / PRODUCT 的区间全部由它派生 | **闸机**：真相源只有 `src/shared/version.ts` 的 `SUPPORTED_DSH_RANGE` / `DSH_PEER_PACKAGES` / 派生基线；`scripts/check-version-ssot.mjs` 在 `pnpm verify`、`scripts/release-check.mjs` 与 `scripts/check-release-ready.mjs` 都会跑到，任一派生处手写或与真相源不一致 → 退出 1 并点名文件:行 | `src/shared/version.ts`、`scripts/sync-version-ssot.mjs`、`scripts/check-version-ssot.mjs` |
| 13 | 临时客户端探针 `?redline-probe=1` / `redline-probe-out` 与宿主 `probe.services` 发布前必须清零 | **闸机**：`scripts/check-release-ready.mjs` 递归遍历 `src/client` 全部 `.ts/.tsx`（不写死旧文件名）与宿主 channel；发现即列命中文件并退出 1，`src/client` 无可扫描源码也判失败（fail-closed）；进程内 `probe.services` 同样拦截 | `scripts/check-release-ready.mjs` |
| 14 | 客户端入口只注册 `redline*` 身份；已下线的旧面板入口与设置卡不得回流 | **闸机**：`scripts/namespace-contract.mjs` 解析 `src/client/index.ts` 的 slot 注册块，断言全部 id 以 `redline` 开头、4 个退役 slot（`conversation.view` / `sidebar.right.pane.tab` / `conversation.chat.assistant-actions` / `conversation.input.overlay`）在注册与 `inject` 中零出现；locale 命名空间 `const NS`、`locale.register(NS...)`、`locale.bind(NS)` 与 `locale/*.json` 仍受检；测试 `tests/client/index.spec.ts` 另断言 4 个 slot 与 `settings.plugin.item` / `plugins.bundle.config` 均无注册、仅一个 Dock slot 且 id 为 `redline*`、本轮无临时诊断 UI 入口 | `scripts/namespace-contract.mjs`、`tests/client/index.spec.ts` |
| 15 | 样式闭包（出不去 / 进不来 / 自足）与 i18n 零孤儿键、文档完整性 | **闸机**：`scripts/css-closure.mjs` 核心闭包与产物级作用域检查不弱化；旧面板标记类白名单（`redline-col-stats` / `redline-cols-main` / `redline-down`）已随面板下线清零（`MARKER_CLASSES` 为空 Map）；`scripts/i18n-orphans.mjs` 对词典与 `src/tests/demo/scripts` 语料判定零孤儿（动态前缀族保留）；`scripts/check-docs.mjs` 检查 17 份当前文档、本地链接、双语 README 必需章节与 `##` 章节数一致 | `scripts/css-closure.mjs`、`scripts/i18n-orphans.mjs`、`scripts/check-docs.mjs` |
| 16 | 诊断解耦后的宿主/客户端接缝：`diagnostic.read` 只新增可选字段、确认框按 finding+key 归属、诊断模块零旧面板 import、本轮无新诊断 UI 入口 | **闸机/测试**：宿主 `runDiagnosticWithOverrides` 以同一次捕获产出 `report` / `overriddenKeys` / `turnOpen`（`turnOpen` 与 `report.turnOpen` 同源；轮次不可读时省略；`overriddenKeys` 按 `hasEditBody` 且排除删除/撞 key，只读无副作用）；共享 `parseDiagnosticReadValue` 严格校验并兼容老宿主缺省字段（`read-overridden-keys` / `read-turn-open`）；`diagnostics.tsx` 确认框只在 `confirm.findingId === finding.id && confirm.key === key` 时显示；`redlineDiagnostics.ts` / `diagnostics.tsx` 不依赖 `DraftTable` / `useRedlineDrafts` / `readTurnState` / 旧面板，客户端测试含零 import 守卫、独立卡片与同 sourceKey 双 finding 隔离用例；`src/client/index.ts` 不 import/注册诊断卡 | `src/host/redline-diagnostics.ts`、`src/shared/redline-diagnostics.ts`、`src/client/redlineDiagnostics.ts`、`src/client/components/diagnostics.tsx`、`tests/client-logic/diagnostics.spec.ts`、`tests/client-ui/diagnostics.spec.tsx`、`tests/channel/diagnostics.spec.ts` |
| 17 | 文档与双语 README 不能继续指引用已下线的旧面板入口；英文/中文 README 是同一产品的两份说明，发布包内链接不得是相对路径 | **闸机**：`scripts/check-docs.mjs` 校验当前文档本地链接与中英文 README `##` 章节数一致；`scripts/check-release-ready.mjs` 校验 README/README.zh 零相对链接（只允许 http(s)、`#` 锚点或 mailto）；当前文档（用户指南、督导设计、诊断合同、规则执行表、docs/26 与双语 README）同步退役旧面板说明，保留下来的 `SupervisorDock`、Action Card 与诊断模块状态（无临时诊断入口）如实记载 | `scripts/check-docs.mjs`、`scripts/check-release-ready.mjs`、`README.md`、`README.zh.md`、`docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md`、`docs/19-context-diagnostics-v1.md`、`docs/26-action-card-first.md` |

## 文案规则（没有闸机，但按准入规则必须记账）

| 规则 | 为什么没有门 |
| --- | --- |
| Step 0 四问（要不要出卡；不确定必须问人） | 这是「该不该做」的判断，机器判不了；判错一次的代价是可逆的 |
| Step 2 前沿式提问（一轮只问前提已定的、每题带推荐） | 问法是过程质量，只有人看得出好坏 |
| 宽重构例外（expand → 分批 → contract） | 写域闸机只能强制依赖与互斥；「你是不是真在做机械扩散」要靠探针与评审 |
| 单轮自验微循环（派发交底验收 + 冻结探针；子会话当前回合内自验闭环后才交差） | 过程质量，判不了：探针是否真跑、跑完是否真读报错，只有回传的证据与退出码能反映；闸机侧以探针结果与验收文件兜底 |
| 四行迭代实验账本（本轮假设 / 实测证据 / 差距分析 / 下轮调整） | 笔记是给人读的上下文，不是机器触发器；它**不**参与进展判定（只改笔记不重置效率熔断） |

## 还开着的洞

1. **非 UTF-8 证据按字节判**：`nonEmptyFile` 读的是字节，UTF-16（全空白）与二进制都会落到「非空」一侧；证据请用 UTF-8 文本或真二进制（`.png` 等）。
2. **裸文件名 `.js` 不查**：为避开 `Node.js` / `Vue.js` 这类专名，白名单里没有 `js`；点名 `.js` 产出就写带目录的路径（`src/report.js`）。
3. **空 diff 放行（有意）**：这条挡的是「声称做完了」，不是「没做事」。代价是「只改 `docs/` 的 behavior 任务」也能过（`evidence/` 之外确实动了文件），要收紧得先加一行判定表。
4. **老台账的探针定义不受哈希保护**：`probeSeed` 只在新运行上写，旧运行按改动前语义继续（与 `kinds` 同口径的向后兼容）。注意这条只讲**哈希**：新的「声明过探针却读不到 → 判红」不看台账年龄，旧运行删掉 `probes/<任务>.json` 同样判红。
5. **自检 CLI 的 `--card` 模式用 Markdown 探针表**，action-card JSON 里的 `probes` 不参与 `tasks.plan`；一张自相矛盾的卡会让 CLI 与发车预检得出不同结论。
6. **里程碑材料不渲染 `kind`**：执行侧三处（`TASKS.md`、任务清单、任务切换导航）已带，判官材料没有。
7. **`kind=docs` 的白名单按扩展名，不按目录**：任何 `.md` 都算文档，`src/x.md` 也算合规。这是有意的（写 `.md` 就是文档），但别把它读成「只许写 docs/ 目录」。
8. **冻结卡被改动时运行不会真停（R14-B 未做）**：本轮已止血——不再跑探针、不再自动扩域、只交发车人处理；但没有任何一处改 `state.status`，子会话继续改文件时审计仍会一轮轮跑下去。真停机要改 supervisor 的 status 语义。

9. **预检只覆盖「带写动词」的验收条目**：验收写成「新增 `report.md`」会被出卡期拦下（路径不在写域），但写成「`report.md` 里有三条结论」这类没有写动词的句子会被跳过；再加上已冻结的老卡根本不会被重判，执行期仍会落到「写也红、不写也红」。唯一出路是发车人扩域或改卡重发——审计侧不会替它把写域悄悄变宽。

10. **六项验收的漂移测试只守「项数」，不守「分支数」**：`taskAcceptanceOf` 每类打回都带回一个规范键，新增一类检查时编译器与漂移用例会拦住；但同一项里再拆一个分支、复用已有的键，那组用例看不见（要守分支数得给每条 return 独立编号，那会变成第二份顺序真相源）。

11. **退休说法的豁免是行级的，且只看第一处命中**：一行里只要出现引号包住的退休短语（或「旧口径 / 旧版 / 曾用」这类明说过去的词），整行就按「在引用」放过——同一行再混进一句裸漂移扫不到；同一行里同一说法出现两次时，也只判第一次。判定表 H4（「旧版曾用五条确定性」必须绿）要求「旧…」这一档不能强求引号，这是那条约定的代价。

12. **验收证据的内容指纹读整文件**：效率熔断对每个验收点名的证据文件算 SHA-256（`readFile` 整个文件）。超大二进制证据会占一次读的内存/时间；证据请保持文本或小文件，超大二进制放 `evidence/` 但不要同时作为某个任务的验收证据。

13. **逐项自含性按「本项锚点 → 下一项锚点」切窗口，可被绕过**：前一项只要在自己的解释里写出下一项的锚点词、中间隔够 12 个实字，后一项就能被掏空仍判绿；反向也会假红（某项解释只有四五个字时窗口过窄）。现实里的删除与压缩仍能抓住；要根治得按 `①`–`⑥` 枚举切项，代价是七份排版各异的拷贝会产出一片假红。

## 已闭合的洞（保留历史）

- **洞 13 · 体检报告要由调用方带进发车口（已闭合）**：`guard.prepare` 现在对带 `cardId`
  的发车强制要求 `exam`；缺失 → `这张卡还没体检：先跑一次发车体检，8 项没有红灯才能发车`，
  且拒绝发生在任何写盘之前。当前幸存的生产发车路径是 Action Card 的点击「发车 / 预检并创建」
  与定时调度：点击路径由宿主 `act` 把同一轮 `guard.preflight` 的 `exam` 交给 `guard.prepare`；
  排期路径在写记录前过 `scheduleExamRefusalOf`（红灯或缺报告直接拒绝且不落盘），`exam` 冻进
  `frozen.exam` 到点原样读出。客户端在体检红灯时禁用「发车」与「定时」并逐条列出红灯。
  旧面板的迁移 L2 /「新建带规则对话」两个对话框及其红灯禁用逻辑已随 2026-12-18 旧面板下线删除。
  契约测试：`tests/channel/guard-preflight.spec.ts` 的 L1–L4（含 L4b–L4d）、
  `tests/channel/redline-action-card-host.spec.ts` 的 P1-1 / P2-1、
  `tests/channel/card-schedule-host.spec.ts` 的 R4，以及
  `tests/client-ui/handoff-action-card.spec.tsx` 的「体检 8 项上卡」用例。判据与顺序见
  [docs/30](30-preflight-exam.md)「生产发车路径怎么带报告」。

## 技能正文体积（加规则前先掂量这个预算）

交接卡技能正文 186 行 / 8,381 字（粗略 4.5 千 token）；执行纪律正文 53 行 / 2,698 字（约 1.7 千 token）。数字按当前源码里两个正文常量实测（渲染后字符数），随版本浮动，改完以实测为准——它们才是唯一真相源，本行只是提醒。加一条规则要按这个预算掂量，不要把全文塞进每个任务提示词。

## 准入规则

新规则没有「谁执行」这一栏，不许进技能正文；没有闸机的规则，必须在上面的「文案规则」小节里留一行。

# Action Card 优先，旧面板已下线（决策与落地记录）

> 本文件是**决策与落地记录**，不是运行时约束。产品行为以代码和冻结卡为准。
> 记录日期：2026-12-08。**落地状态：旧面板已于 2026-12-18 正式下线（WP1–WP4 收口完成，最终架构见 §二十四）；下方 §一–§二十三 保留当时决策与修复历史，涉及「面板待清理」的表述均已落地，不再是待办。**

## 一、决策

1. **面板下线，能力保留（已于 2026-12-18 落地，见 §二十四）。** 面板页面、顶部「上下文批改」按钮不再需要；被它承载的能力按 §二十四 落点保留：建会话与预检/发车由 Action Card 承载，督导能力由 SupervisorDock 承载；旧弹窗确认框与旧面板专用设置卡已删除，L0 迁移/锚定只保留宿主兼容壳（当前没有界面入口）；诊断模块解耦保留、本轮不新建临时 UI 入口。
2. **后端只能有一套。** 面板与 Action Card 重叠的部分，删面板 UI，保留一套后端逻辑。不允许两套判定、两套校验、两套发车。
3. **顺序：先把 Action Card 做稳，再清面板（已落地）。** 原「面板清理只是记录，不在本阶段动手」的阶段口径已随 2026-12-18 下线收口结束：旧面板入口、旧组件、旧样式与旧确认框已删除；宿主兼容壳按 §二十四 保留。
4. **外部镜像保留。** 等 Action Card 建会话、运行稳定之后再结合使用。
5. **代码注释用中文。** 所有新增和改动的代码写中文注释；逻辑复杂处必须写清楚「为什么这样做」。

## 二、面板清理清单（历史记录；已于 2026-12-18 全部落地）

下表保留 2026-12-08 的清理清单；「最终落点」是收口时的实际状态，详见 §二十四。

| 项 | 当时现状 | 最终落点（2026-12-18） |
|---|---|---|
| 面板页面与顶部按钮 | 与 Action Card 重复的入口 | 已删除：`conversation.view`、`sidebar.right.pane.tab`、`conversation.chat.assistant-actions`、`conversation.input.overlay`、`/redline` 命令、旧确认框与旧面板专用设置卡全部下线；旧面板组件/控制器/样式已删除 |
| 弹窗式确认框（六个字段 + 任务表 + 探针 + 模型 + 预检 + 发车，单文件 2676 行） | 一个文件装六件事 | 已随旧面板删除；建会话与发车由对话内 Action Card 承载（含只读预检与同一套 `guard.prepare` / `anchor.start` 管线） |
| 目标守卫勾选开关 | 挂在面板流程上 | 已随旧面板删除；严格模式由宿主按卡片形状判定（见 §十七），卡片只读显示结论 |
| 两套字段校验 / 两套预检 / 两套发车 | 结论已出现互相矛盾 | 已收口为一套共享判定/预检/发车实现，Action Card 与宿主兼容壳共用 |
| 外部镜像 | 挂在督导运行上 | 保留，延后接入（现状不变） |
| 里程碑三评审 + 裁决 | 超出「一个强模型评审」的约定 | 历史项，保留当时决定；本轮下线不涉及 |
| 产品场景矩阵 | 约定里找不到对应能力 | 历史项，保留当时决定；本轮下线不涉及 |

## 三、Action Card 不能运行的根因（2026-12-08 实测）

一张「接管上一轮成果」的卡，发车前被判红，用户什么都创建不了。根因三条：

1. **卡里没有「引入既有产物」这个概念。** 「把两个文件从上一轮工作树搬进来」只写在散文里，校验器看不见，只能看到「这个脚本不存在」。
2. **判定用的目录不是运行的目录。** 预检在发起会话的当前目录里找文件，而运行发生在发车后新建的工作树里；那个目录在判定的那一刻还不存在。
3. **验收要求做的事，不检查是否在任务允许改的范围内。** 这条连红灯都没有，要跑到任务执行时才炸。

## 四、需求判定表（本阶段的行为口径）

| # | 场景 | 期望 |
|---|---|---|
| R1 | 卡声明「任务 T 从某检出引入路径 P」 | P 视为 T 的写域；探针指向 P 时判为「发车后由 T 引入」，不是红 |
| R2 | 判定任何路径是否存在 | 按**发车后的运行根**判定，不按发起会话的当前目录 |
| R3 | 任务验收点名路径 P，但 P 不在该任务允许改的范围内 | 出卡时报错，必须改卡后才允许创建；不得留到任务执行时暴露 |
| R4 | 同一条探针在任何入口被判定 | 结论必须一致（自检工具、卡片预检、发车预检共用一套实现） |
| R5 | 出卡给用户时 | 计划性问题一律不出现；只出现现场状态（模型、目录、权限） |
| R6 | 面板相关代码 | （2026-12-08 阶段口径）本阶段不改动、不删除；**2026-12-18 已落地**：旧面板入口/旧组件/旧样式已删除，宿主兼容壳保留（见 §二十四） |

### 4.1 本阶段的行为格（每格一行，都是可观察结果）

| 格 | 输入 / 状态 | 期望结果 | 观察方式 |
|---|---|---|---|
| B1 | 卡里 `carryIn: [{from: <绝对源文件>, path: <相对路径>}]` | `path` 自动进入该任务写域；冻结进 `tasks.json` 的 scope 含它 | 读 `tasks.json` 的 `scope`；CLI `--json` 通过 |
| B2 | 探针 `node <path>` 且 `path` 只存在于 `carryIn` | 黄/绿行的说明是「发车后由对应任务引入」，不是红 | 预检 `checks[].level` 与 `detail` |
| B3 | `from` 不可读 / 是符号链接 / `path` 含 `..`、绝对路径或 `.git/` | 自检 CLI 退出 1；预检红灯；`guard.prepare` 拒绝 | 三处各自的返回值 |
| B4 | 走 worktree 的计划发车后 | 文件真实出现在新运行目录的 `path`，内容与来源逐字节相同，且属于该任务可提交范围 | 发车后读运行目录文件 + `git status` |
| B5 | 探针 `pnpm --filter <pkg> <script>` | `<pkg>` 绝不被当成脚本名；脚本归属该子包的 `package.json` 时按子包判定 | 预检绿行；CLI `--json` 无 `probe.script.missing` |
| B6 | T2 依赖 T1，T2 写 `evidence/T4/ux-behavior/`，T1 写 `evidence/T4/` | 父子目录不判写域冲突（有明确前置依赖） | CLI 与预检都无 overlap 问题 |
| B7 | T1、T2 无依赖关系且写域重叠 | 三处一致判红/拦截 | CLI 退出 1；预检红灯 |
| B8 | 验收写「产出 `evidence/x/r.md`」但该路径不在写域 | 判红并点名该路径 | CLI `acceptance.outside-scope`；预检红灯 |
| B9 | 验收写「只读参考 `docs/y.md`」「禁止修改 `src/z.ts`」 | 不报错（只读豁免），且不得要求进写域 | CLI 退出 0；预检绿 |
| B10 | 同一张卡删掉 `carryIn` 声明 | 自检 CLI、卡片预检、发车预检三处一致判红 | 三处退出码/等级 |

**R2 的落地口径**：判定路径与脚本存在性时，基线 = 目标基线（发起检出可读的事实）∪ 显式引入（`carryIn`）∪ 前置/本任务写域（发车后新建）。三者都不覆盖才是红；缺任何一项都会被误报。

## 五、验收用例（先写，后改）

**接管型计划必须一次通过**：构造一张「T1 从别的检出引入两个脚本并运行其中一条」的卡，断言
出卡前自检通过、发车预检通过、T1 的写域包含这两个脚本路径；反向用例：把引入声明删掉后，
同一张卡必须被判红。两个方向都要有，否则改完不知道有没有改对。

## 六、变异证据（2026-12-08，逐条改坏实现 → 测试变红 → 还原变绿）

每条都是**故意改坏实现**，跑 `tests/channel/action-card-carry-in.spec.ts`，确认对应用例变红后还原。

| 变异 | 改坏什么 | 结果 |
|---|---|---|
| M1 | `writeScopeOf` 不再并入 `carryIn` 落点 | B1 红（冻结写域里没有引入路径） |
| M2 | `guard.prepare` 跳过引入落地 | B4 红（运行目录里没有文件）、B3 红 |
| M3 | pnpm 全局 flag 的取值不再跳过（`--filter web` 把 `web` 当脚本名） | B1/B2 红、B9 红 |
| M4 | 写域重叠忽略前置依赖（父子目录一律判冲突） | B6 红（有依赖的父子目录被误判） |
| M5 | 去掉「只读参考 / 禁止修改」豁免 | B9 红（约束被读成授权） |
| M6 | 探针不再识别 `carryIn`（落进“由任务新建”分支） | B1/B2 红（不再说“发车后由引入”） |

注意：CLI 是**构建产物**，改 `src` 后必须 `pnpm run build` 再跑，否则测的是旧产物。M6 第一次没变红正是踩了这个坑，改完流程后变红。

## 七、复审缺陷修复（R1 轮，2026-12-09）

一轮独立只读复审在第四节的判定表上又发现若干「规则成立、实现不成立」的缺口。它们不新增行为格，只是让 R1–R6 / B1–B10 在真实调用路径上真的成立。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F1 | 运行目录里某个父级是指向外部目录的符号链接 | 落点校验拒绝，且运行目录**外**一个目录都不建；任一条目失败时前面条目的目录也不留 |
| F1 | 发车前重试，落点已经是同一份内容 | 允许（幂等）；内容不同则拒绝覆盖 |
| F2 | 目标仓库没有 `docs/13-context-migration.md` | 自检 CLI 用编译期常量做字段预算，退出 0，不再出现 `budget.unknown` |
| F3 | 探针 `pnpm --filter @scope/pkg run <script>` | 包名按工作区包解析（读 `node_modules/@scope/pkg/package.json`），不当路径 |
| F3 | 探针 `pnpx <tool>` | 只解析可执行文件，记一条「依赖装好后解析」的说明，不判红 |
| F4 | 来源 `chmod 000` | 自检 CLI、发车预检、发车引导三处一致拒绝（`lstat` 之外还要 `access(R_OK)`） |
| F4 | 同一任务两个相同落点 | 三处一致拒（形状校验只有 `shared/redline-card-plan` 那一份） |
| F5 | 落地写盘 | 台账 `bytes`/`sha256` 与真正写进文件的字节是**同一份**内存字节 |
| F6 | 卡正文先出现 `action-card` 字样，真正的 JSON 块在末尾 | 仍读出 `carryIn`（按行首围栏定位），CLI 绿且有「引入」说明 |
| F7 | `worktreeMode:'dsh'` + `carryIn`，`finalize` 重试 | 第一次落地且 `carry-in.json` 为 `landed:true`；第二次不覆盖文件、不抛错，落点不在 `baselineDirty` |
| F8 | 只传 `--probes`（无 `--tasks`） | 探针照样解析：缺失的 `node` 脚本判红 |
| F9 | `carryInPathCoveredOf` | 死代码，已删 |
| F10 | 点击载荷自带 `tasks`（界面不编辑 `carryIn`） | 按任务 id 从卡片回填 `carryIn`，第四列写域仍含引入路径 |
| F11 | 探针点名不存在的任务 | 发车预检也在 `tasks.plan` 判红（与 CLI 同一结论） |
| F12 | 只有引入路径、没有新建 scope | `tasks.scope` 不出现「0 条……（无）」的半句，等级不变 |

### 7.1 变异证据（本轮）

每条都是**故意改坏实现** → 对应用例变红 → 还原变绿。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M7 | `destinationOf` 恢复「先 `mkdir(dirname)` 再校验」 | 落点父级是外部符号链接：运行目录外出现了 `evil/` |
| M8 | 去掉预校验、边校验边落地 | 第 2 条不成立时第 1 条的 `fresh/` 已存在 |
| M9 | `finalize` 忽略 `landed` 且不剔除落点 | 第二次 `finalize` 把任务自己的修改覆盖回来源内容；落点出现在 `baselineDirty` |
| M10 | CLI 恢复 `indexOf('action-card')` | 正文先提一次 `action-card` 的卡丢掉 `carryIn`，判红 |
| M11 | `filteredPackageDir` 恢复「含 `/` 即路径」 | `--filter @fx/web run nonexistent-script` 被判绿 |
| M12 | 探针存在性判定恢复 `planTasks.length > 0` | 只传 `--probes` 时缺失脚本被判绿 |

## 八、复审缺陷修复（R2 轮，2026-12-09）

第二轮独立只读复审在第七轮修复之上又发现六个「规则成立、实现不成立」的缺口。它们同样
不新增行为格：F13/F15 让 B3/B4 在**落地入口自己**成立，F14 让 R4/R5 在**卡片首次展示**
时就成立，F16 守住「不得制造新误报」，F17 守住「人的显式意图不被静默覆盖」，F18 只改
一句文案（等级不变）。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F13 | `landCarryIn` 的落点写成 `/tmp/x.mjs`、`C:/x.mjs`、`\\\\server\\share\\x.mjs` | 一律拒绝（形状判定用 `shared/redline-scope` 的 `isSafeScopePath`）；运行目录外一个文件/目录都不建；落点用 `join(realRoot, …segments)` 拼，再用 `relative(realRoot, dest)` 兜底 |
| F13 | 被手改过的 `carry-in.json`（绝对落点） | `finalizeDshWorktreeRun` 拒绝，越界文件不出现（落地入口不能只信任发车时的入参） |
| F14 | 卡片挂载时自动预检（`handoffPreflightTasksOf` 含 `carryIn`/`acceptance`） | 通道原样转发这两个字段（仅在**有值时**出现该键）；缺 `carryIn` 会让「发车后由 T1 引入」变成红灯，缺 `acceptance` 会让 R3 在卡片预检里沉默 |
| F15 | 两条声明落点相同但来源不同 | 预校验拒绝，零写入（不许静默覆写、不许写出与事实矛盾的台账） |
| F15 | 落点相同且来源**逐字节相同** | 去重后只写一次，台账只留一条（幂等重复不是冲突） |
| F15 | 落点 `a` 与 `a/b` 互为祖先（两个方向） | 预校验拒绝，零写入（不许 `mkdir` 报 `ENOTDIR` 时留下前一条的半成品） |
| F15 | 父目录 `chmod 000`（`lstat` 返回 `EACCES`） | 只有 `ENOENT` 才算「不存在」；`EACCES` 一律拒绝并指名路径、说明「无法确认能不能写」，不许拖到写盘中途才炸 |
| F16 | 只传 `probes` 不传 `tasks`（历史载荷） | 不出现 `tasks.plan` 行（与自检 CLI 的 `planTasks.length === 0` 同一口径） |
| F16 | 探针省略 `id`（只有 cmd/args）+ 任务表存在 | 不因归属判红（回退成 `cmd` 的值不是任务 id）；显式 `id: 'T9'` 仍红且点名 T9 |
| F17 | 点击载荷**显式**给 `carryIn`（包括 `[]`） | 人的意图优先，不再被卡片按 id 覆盖；载荷省略该字段时才回填 |
| F18 | 探针绿行同时含「引入」「新建」「依赖装好后解析」 | 前缀改成中性表述「其中 N 项将在发车后解析：」，每条说明仍分别说清是引入还是新建，等级不变 |

### 8.1 变异证据（本轮）

每条都是**故意改坏实现** → 对应用例变红 → 还原变绿。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M13 | `destinationOf` 恢复「只拦 `''`/`..`」且用 `resolve(realRoot, …)` 拼落点 | F13 绝对落点（三种形状）红；「篡改的 `carry-in.json` 在 finalize 被拒」红（外部落点真的出现了） |
| M14 | `landCarryIn` 跳过条目之间的冲突判定 | F15 同落点不同来源 / 去重 / `a` 与 `a/b` / 发车引导 四条红 |
| M15 | `lstat` 把一切错误当「不存在」 | F15 `chmod 000` 红（错误变成写盘中途的 `EACCES: permission denied, open …`） |
| M16 | `preflightPlanCheck` 恢复「无条件用 `probe.id` 判归属」 | F16-1、F16-3 红（多出一条「任务表里没有 node」）；F16-2 仍绿（反例控制，不是变异目标） |
| M17 | `carryInRestoredOf` 去掉「载荷显式给了就返回」 | F17 红（`carryIn: []` 被卡片覆盖回来） |
| M18 | 绿行前缀恢复「由对应任务引入或新建」 | F18 红 |
| M14b | 通道恢复「只保留 id/scope/dependsOn」 | F14 红（发出去的请求体里没有 `carryIn`/`acceptance`） |

> 上一节 F15 里「落点相同且来源**逐字节相同** → 去重」这一行已被 F19 收紧：
> 去重只认**完全相同的声明**（`from` 与落点都相同）。详见第九节。

## 九、复审缺陷修复（R3 轮，2026-12-09）

第三轮复审只剩 F19/F20 两条，外加一条本轮新增的潜在漏报 F21。三条都不新增行为格：
F19 让「跨条目冲突」在**发车前**成立，F20 让同一条判定在大小写不敏感的磁盘上成立，
F21 让「JSON 计划比卡少一行」不再被判绿。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F19 | `worktreeMode:'dsh'` + 两条声明落点相同、来源不同 | `guard.prepare` 在写任何文件之前拒绝（`carryIn is invalid: …被两条引入声明指向同一个位置…`）；不写 `carry-in.json`、不建 `.guard/worktrees`、不建 `guard/*` 分支 |
| F19 | 两条声明的 `from` 与落点都相同 | 视为同一条声明：去重，只落地一次、台账只留一条（幂等重复不是冲突） |
| F19 | 落点相同但来源不同（哪怕两份内容此刻逐字节相同） | 一律拒绝；不再按「字节相同」放行 |
| F20 | macOS / Windows（大小写不敏感）上 `scripts/A.mjs` 与 `scripts/a.mjs` 来自两条不同来源 | 判为同一个落点 → 拒绝 |
| F20 | 大小写敏感的平台（Linux） | `A.mjs` 与 `a.mjs` 是两个文件：不判冲突，两条都能落地 |
| F21 | `action-card` JSON 里某任务缺 `id`、`scope` 不是字符串数组、`carryIn` 条目形状不对 | CLI 退出 1，问题码 `card.plan.invalid`，并点名是第几个任务；正常卡行为不变 |

摆放（SSOT）：冲突判定只有一个纯函数（`shared/redline-card-plan` 的
`carryInConflictVerdictOf`；`carryInEntryConflictProblemsOf` 是它的薄壳），落地入口
与发车引导各调一次；「运行目录是否忽略大小写」只有一个辅助函数（`host/card-lint`；
第七轮起改为在运行目录上只读探测，见 §十三），各调用点各取一次，不各写一遍表达式。

### 9.1 变异证据（本轮）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M19 | `prepareGuardRun` 不再调冲突判定 | F19「dsh 模式在发车前拒绝」红（`Missing expected rejection`） |
| M20 | 同落点一律当重复（不看来源） | F19 纯函数「同落点异源」、F15 两条落地用例、F20 两条红（5 条） |
| M21 | 忽略 `caseInsensitive`（恒按大小写敏感比较） | F20 纯函数用例与 F20 落地用例红 |
| M22 | CLI 把 `card.plan.invalid` 静默吞掉 | F21 三条（缺 `id` / `scope` 类型 / `carryIn` 形状）红 |

## 十、复审缺陷修复（R4 轮，2026-12-09）

第四轮复审只剩一条：上一轮把「落点冲突」（同落点不同来源 / `a` 与 `a/b` 互为祖先）
抽成了纯函数，但只接在**落地入口**（`landCarryIn`）与**发车引导**（`prepareGuardRun`）
上。于是卡里显式写了 `dependsOn` 时，写域重叠被「有前后依赖的父子目录不算冲突」
（B6）豁免，「两个任务把不同来源引到同一个落点」在自检 CLI 与卡片预检里是绿的，
要到发车才被拒 —— 违反 R4（三处结论一致）与 R5（计划红灯不出卡）。本条不新增行为格。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F22 | 卡里 T2 依赖 T1（写域重叠被豁免），两个任务把**不同来源**引到**同一个落点** | 自检 CLI 退出 1、问题码 `carryIn.path.conflict`；`guard.preflight` 出 `tasks.plan` 红灯；卡片 schema `safeParse` 失败；`guard.prepare` 抛同一句错。四处点名两个任务与那一条落点 |
| F22 | 反例：两个任务引到**不同**落点 | 三处都绿（不许靠恒红「通过」） |
| F22 | 仅大小写不同的两个落点（`scripts/A.mjs` / `scripts/a.mjs`） | CLI 与预检跟随**运行目录**的大小写语义（`host/card-lint` 的 `caseInsensitiveFileSystemAt` 只读探测，探不到才退回平台默认；§十三 取代了本行最初「按平台保守判断」的说法，全仓唯一）；卡片 schema 不传该选项（浏览器侧读不到磁盘），按大小写敏感判 |

摆放（SSOT）：冲突判定仍然只有一个纯函数 `carryInConflictVerdictOf`
（`carryInEntryConflictProblemsOf` 是它的薄壳）。`cardPlanProblemsOf` 现在多一个可选
`options`，把它的结果并进计划级问题；CLI 与发车预检各传一次本机大小写事实，卡片
schema 不传。落地入口与发车引导原有那两处调用不动 —— 三处说的是同一件事、同一个码。

### 10.1 变异证据（本轮）

每个变异都是**故意改坏实现** → 对应用例变红 → 还原变绿。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M23 | `cardPlanProblemsOf` 不再合并落点冲突 | F22 纯函数 2 条、schema 1 条、CLI 1 条、预检 1 条（5 条） |
| M24a | 自检 CLI 不传 `caseInsensitive` | CLI「仅大小写不同…跟随本机语义」红 |
| M24b | 发车预检不传 `caseInsensitive` | 预检「跟随本机大小写语义」红 |
| M25 | 纯函数把 `options` 丢掉（恒按大小写敏感） | 纯函数大小写用例 + CLI + 预检三条红 |

## 十一、复审残留修复（R5 轮，2026-12-09）

第四轮复审（第十节）的结论是 P0=0/P1=0/P2=0/P3=0，另记了两条不构成缺陷级别的
residual。用户要求这两条也清掉。两条都不新增行为格：F23 让「同一任务」这个维度上的
结论也满足 R4/R5（同一件事只报一条、文案说清怎么改），F24 让自检 CLI 的判等口径与
其余入口一致。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F23 | 同一任务、同落点、**同来源** | 恰好一条 `carryIn.path.duplicate`，文案说「写了两遍……删掉一行即可」；没有 `carryIn.path.conflict` |
| F23 | 同一任务、同落点、**异来源** | 恰好一条 `carryIn.path.duplicate`，点名两个来源，说「留一条，或改落点」；没有 `carryIn.path.conflict`，也没有「任务 T1 与 T1」这种自指 |
| F23 | 跨任务、同落点、异来源 | 仍只报一条 `carryIn.path.conflict`，点名两个任务（原语义逐字不变） |
| F23 | 反例：两个任务各自不同落点 | 一条问题都没有 |
| F23 | **同一任务**里 `a` 与 `a/b` 互为祖先 | 仍报一条 `carryIn.path.conflict`（祖先是落地会半途失败，不是重复行），文案不再自指 |
| F24 | 两条声明的 `from` 仅首尾空白不同、落点相同 | 视为同一条声明：去重，不报冲突；落地只写一次 |
| F24 | 自检 CLI 的 `from`/`path` 带首尾空白 | 与 schema / 发车预检 / 发车引导同口径（`.trim()`）：真实存在的绝对来源不被判「不存在」，同一份来源不因排版空白变成两条不同来源 |
| F24 | `from` 全是空白 | `card.plan.invalid`，不静默通过 |

摆放（SSOT）：同一任务的落点重复只有一个判定（`carryInShapeProblemsOf`，同码
`carryIn.path.duplicate`）；冲突判定（`carryInConflictVerdictOf`）跳过同一任务的
**同落点**配对，但保留同一任务的**祖先**配对与跨任务的全部配对。落地入口
（`landCarryIn`）不信任入参：它复用形状校验里那一个码，在零写入之前拒绝同任务重复
（`carry-in.json` 可以被手改，且 `landCarryIn` 是导出 API）。

### 11.1 变异证据（本轮）

每个变异都是**故意改坏实现** → 对应用例变红 → 还原变绿。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M26 | 冲突判定不再跳过同任务配对 | F23 纯函数「异来源」、F23 三处入口端到端（2 条） |
| M27 | 重复文案退回一句通用的「声明引入两次」 | F23 纯函数两条、F23 落地入口、F23 端到端，以及 §七 B3「同一任务里两个相同落点」（5 条） |
| M28 | 落地入口不再判同任务重复 | F23「落地入口……拒绝且零写入」（后一条真的覆盖了前一条） |
| M29 | 冲突判定按原始串比较/输出 `from` | F24 的两条纯函数用例 |
| M30 | 只让自检 CLI 不 `.trim()`（纯函数仍去空白） | 不变红：F24.2 已在纯函数里规范化，CLI 那处是边界规范化 |
| M30b | CLI 与纯函数**都**不 `.trim()` | F24「同一份来源只差首尾空白……无 `carryIn.path.conflict`」红 |

## 十二、回归修复（R6 轮，2026-12-09）

第十一节（R5 轮）为了让「同一任务」也只报一条，让冲突判定跳过同一任务的配对，
但漏掉了另一半：形状校验不接收大小写事实，它的 `seen` 用的是**区分大小写**的
规范化落点。于是 macOS / Windows 上同一任务里的 `scripts/A.mjs` 与 `scripts/a.mjs`
两道门同时放行：自检 CLI 退出 0、`guard.preflight` 绿、`prepareGuardRun` 放行，
落地时后一条在同一个文件上静默覆盖前一条，台账留下两条互相矛盾的来源/哈希。
本条不新增行为格，只是让 F20 在**同一任务**这个维度上也成立；F25b 是第五轮留下的
一条 residual（只影响文案准不准，不改变任何安全判定）。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F25 | 同一任务、两个落点仅大小写不同、本机大小写不敏感 | 恰好一条 `carryIn.path.duplicate`，文案同时点出两个实际落点并说明本机视为同一个文件；没有 `carryIn.path.conflict`，也没有「任务 T1 与 T1」这种自指 |
| F25 | 自检 CLI / `guard.preflight`（本机 macOS） | 同一张卡：CLI 退出 1 且只有一条 `carryIn.path.duplicate`；`tasks.plan` 红灯且含同一句文案 |
| F25 | `guard.prepare` | 建运行目录之前拒绝（`carryIn is invalid: …引入两次…`），零写入 |
| F25 | `landCarryIn` | 读任何来源字节之前拒绝（`引入声明重复：…引入两次…`），两个落点都不存在、台账不写 |
| F25 | 反例：两个落点不同（不只差大小写） | CLI 退出 0、预检无红灯 |
| F25 | 大小写敏感的平台（Linux） | `A.mjs` 与 `a.mjs` 是两个文件：零问题，两条都能落地 |
| F25b | 手改的 `carry-in.json` 里 `from` / `path` / `taskId` 带首尾空白 | 读入即按写入侧口径（`.trim()`，`path` 再规范化）：真实存在的绝对来源照常落地，不再被报成「不是绝对路径」 |
| F25b | `from` 全是空白 | 明确拒绝（`来源「」不是绝对路径`），不静默通过 |

摆放（SSOT）：落点比较仍然只有 `conflictKeyOf` 一份规则，形状校验
（`carryInShapeProblemsOf`）与冲突判定（`carryInConflictVerdictOf`）共用；「运行目录
是否忽略大小写」仍然只有 `host/card-lint` 的 `caseInsensitiveFileSystemAt` 一份 ——
第七轮起它在运行目录上只读探测，探不到才退回平台默认（`platformCaseInsensitiveDefault`，
§十三），不再是「按平台保守判断」。`prepareGuardRun`、`guard.preflight` / 自检 CLI、
`landCarryIn`（含它自己的同任务重复检查）各取一次。卡片 schema 仍不传这个选项
（浏览器侧读不到磁盘）。

### 12.1 变异证据（本轮）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M31 | 形状校验的落点键不再折叠大小写（`key = normalized`） | F25 纯函数、F25 预检+CLI、F25 落地入口、F25 发车引导（4 条） |
| M32 | `cardPlanProblemsOf` 不再把 `options` 透传给形状校验 | F25 纯函数、F25 预检+CLI（2 条） |
| M33 | `prepareGuardRun` 的形状校验不传 `caseInsensitive` | F25 发车引导（1 条；落地入口那道门仍会拒绝，但报的不是发车前那道门的文案） |
| M34 | 落地入口的重复检查恒按大小写敏感 | F25 落地入口（1 条） |
| M35 | `readCarryInPlan` 不去空白 | F25b 两条 |

## 十三、按磁盘事实判定大小写语义（R7 轮，2026-12-09）

第九到十二轮一直用 `process.platform` 猜「本机是否忽略大小写」。那个假设对**默认
配置**成立，对**卷**不成立：macOS 上可以挂大小写敏感的 APFS 卷（猜「不敏感」→ 多拦
一张本来能跑的卡），Linux 上可以挂大小写不敏感的 exFAT/NTFS/网络盘（猜「敏感」→
漏判，落地时后一条在同一个文件上静默覆盖前一条）。本轮把事实来源换成**运行目录上的
只读探测**，探不到才退回平台默认，并把来源明确标出来。F26 不新增判定规则，只换
「事实从哪来」。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F26 | 大小写**敏感**的卷（APFS case-sensitive / ext4）上 `scripts/A.mjs` 与 `scripts/a.mjs` | 探测出 `caseInsensitive: false`：两条都是合法声明，CLI 退出 0、预检无红灯、落地两条都写 |
| F26 | 大小写**不敏感**的卷（APFS 默认 / exFAT / NTFS / 网络盘） | 探测出 `true`：判同一个落点 —— CLI 退出 1、预检 `tasks.plan` 红、发车前拒绝、落地零写入 |
| F26 | 运行目录里一个含 ASCII 字母的条目都没有 | 退一步探运行目录**自己的目录名**（父目录里必然有它这一条） |
| F26 | 两种探测都判不出来 | `{ caseInsensitive: platformCaseInsensitiveDefault(), source: 'platform-default' }`：明确标成「猜的」，不静默编一个值 |
| F26 | 探测过程 | 只 `opendir` / `lstat` / `realpath`：不建文件、不写、不删；探测前后目录内容逐项相同 |
| F26 | `ino` 一律为 0 的文件系统（部分网络/容器盘） | `ino` 相等**不算证据**；退回目录名字清单（同目录里只差大小写的条目是一条还是两条） |
| F26 | 四个入口（`guard.preflight`、自检 CLI、`prepareGuardRun`、`landCarryIn`） | 读同一份探测结果；把探测换成桩，入口跟着变（不是写死 `true`/`false`） |
| F26 | 自检 CLI 的 `--root` 是真实子进程 | 进程内替换探测不可行（契约如此）：它的接线由「结论必须等于磁盘事实」的端到端用例守，桩证据覆盖其余三个入口（已知边界） |

摆放（SSOT）：唯一实现是 `host/card-lint` 的 `caseInsensitiveFileSystemAt(root, deps?)`，
`deps` 只用于测试注入；`platformCaseInsensitiveDefault()` 只做探测不到时的兜底 ——
全仓「平台判断」只剩这一处。四个入口各取一次：预检用 `cwd`（发起检出）、自检 CLI 用
`--root`、`landCarryIn` 用 `runCwd`；`prepareGuardRun` 在**工作树建好之前**就要判完
（F19 要求零写入），那时 `runCwd = worktreePath ?? cwd` 还是 `cwd`，两种工作树模式都在
同一卷上建树，所以用发起检出代理运行目录 —— 这层代理关系写进了代码注释。

**与 §十 / §十二 的取代关系**：§十 的 F22 行与 §十二 的摆放段里「按平台保守判断 /
按 `process.platform`」的说法自本轮起作废，以本节为准；其余结论（报哪个码、文案、
零写入、同任务重复只报一条）逐字不变。

**已知边界**（代码注释里同样写明）：
- 只探运行目录：同一挂载点内的子目录共享语义；运行目录**之下**再挂一个语义不同的
  嵌套挂载点时，本结论对它不成立。
- 运行目录既没有含字母的条目、自己的目录名也没有字母时，只能退回平台默认（`source`
  字段会如实标出 `platform-default`，不冒充探测结果）。

### 13.1 变异证据（本轮）

每个变异都是**故意改坏实现** → 对应用例变红 → 还原变绿（`case-insensitive-probe.spec.ts`
9 条 + `case-insensitive-wiring.spec.ts` 3 条，实测记录见下）。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M36 | 探测恒返回平台默认（`platformCaseInsensitiveDefault()`） | 探测 4 条：`ENOENT` 判敏感、`ino` 为 0 的两条、无条目兜底 |
| M37 | 兜底时静默返回 `false` 并把来源标成 `probed` | 「没有任何可探测条目 → platform-default」 |
| M38 | inode 比较去掉 `ino !== 0`（`0 === 0` 也当同一个文件） | 「`ino` 为 0 且两种拼写都解析得动：用目录里的名字清单裁决」 |
| M39 | 两条 `realpath` 不相等就判「敏感」（把 macOS 的回显当成证据） | R7 顺序（`realpath` 在前）下：「同 inode（realpath 回显各自拼写，就像 macOS）」「`ino` 为 0 且两种拼写……」；R9 起第 6 步真的被执行到，守卫改为 §14.2 的两条第 6 步用例 |
| M40 | 不跳过不含 ASCII 字母的条目名 | 「没有任何可探测条目 → platform-default」 |
| M41 | 跳过「退回运行目录自己的目录名」那一步 | 「空目录：退一步用运行目录自己的名字探测」（`source` 不再是 `probed`） |
| M42 | `guard.preflight` 改回平台判断 | 接线用例「桩说不敏感 → `tasks.plan` 判红；桩说敏感 → 同一张卡放行」 |

**`realpath` 在这套判定里是「正向证据」，不是唯一判据**（与最初方案不同，原因如下，
实测同一台机器、同一个文件）：

```
fs/promises.realpath('aLPHA.TXT') -> …/Alpha.txt    ← 异步 API 规范化成磁盘上的拼写
fs.realpathSync('aLPHA.TXT')      -> …/aLPHA.TXT    ← 同步 API 原样回显输入拼写
ino 相同，dev 相同：同一个文件
```

也就是说「两条 `realpath` 相等」可以**证明**同一个文件，但「不相等」**证明不了**大小写
敏感 —— 那只是某个 API/内核版本的实现细节。把「不相等」当敏感，会在某种实现上把每一
张卡都放行（静默覆盖）。R7 的判定顺序是：

1. 翻转拼写 `realpath` 报 `ENOENT` → 敏感（硬证据，不依赖 inode 语义，也不依赖
   `realpath` 会不会改写拼写）；
2. 两条 `realpath` 逐字相同 → 不敏感（正向证据，APFS 上通常到此为止）；
3. `dev` 相同且 `ino` **非 0** 且相等 → 不敏感（`ino === 0` 一律不当证据）；
4. `ino` 不可用 → 数目录里只差大小写的条目：一条 → 不敏感，两条 → 敏感；
5. 以上都判不出来 → 换下一个候选条目，全都不行才退回平台默认并标出来源。

M39 就是把「两条 `realpath` 不相等」当敏感的变异：桩用例变红，而真实磁盘用例在本机
仍绿（因为本机异步 `realpath` 确实会规范化）—— 这正是「只有真实磁盘用例不够、
必须有桩用例」的原因。

**这套顺序在 R8 被 F27 推翻**（第 1 步先用 `realpath` 正是漏洞的来源：它跟随软链），
以 §十四 为准；本节其余结论（只探运行目录、来源字段、只读、`ino` 不可信）逐字不变。

## 十四、原条目与软链都不是证据（R8 轮，2026-12-09）

R7 的判定把 `realpath(翻转拼写)` 放在最前面，于是三类可观察的误判：

1. **断软链**（`Broken.txt -> 不存在`）在大小写不敏感的卷上，两种拼写 `lstat` 得到同一
   条，但 `realpath` 会跟随链接、报 `ENOENT` → 返回 `{ caseInsensitive: false,
   source: 'probed' }` 这个**伪造的探测结论**，`scripts/A.mjs` / `scripts/a.mjs` 被放行
   并静默覆盖；
2. **运行目录不存在**时 `opendir` 失败，退回探 `basename(root)`，同样 `realpath` 报
   `ENOENT` → 伪造 `probed:false`，正确结果是 `platform-default`（探不到）；
3. 大小写**敏感**的卷上 `Alpha` 与软链 `aLPHA -> Alpha`：两条 `realpath` 相等 → 误判
   同一个文件，把合法卡错拦。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F27 | 原条目 `lstat` 失败（任何原因，含运行目录不存在） | 这个候选**不下结论**，换下一个；全部候选都不行才 `platform-default` |
| F27 | 原条目在、翻转拼写 `lstat` 报 `ENOENT` | 敏感（硬证据）；其他错误（`EACCES`…）换下一个候选 |
| F27 | 任一侧是符号链接（含断软链） | 跳过该候选：软链既会伪造「同一个文件」，也会伪造「解析失败」 |
| F27 | 都不是软链、`dev` 相同且 `ino` 非 0 且相等 / 不等 | 不敏感 / 敏感 |
| F27 | `ino` 为 0 | 数目录里只差大小写的条目：1 条 → 不敏感，2 条 → 敏感 |
| F27 | 第 5 步之后 | `realpath` 只做正向加固（两条逐字相同 → 不敏感）；**不得**再用「不相等 ⇒ 敏感」 |
| F27b | `Dir.close()` 返回 Promise | `closeQuietly` 是 async 并 `await`；二次关闭的 `ERR_DIR_CLOSED` 被捕获，不漏成 unhandled rejection |
| F27c | 桩用 `path.includes('Locked')`（区分大小写）区分 EACCES | 改为大小写不敏感匹配，并让第二个候选给出可区分结论 + 断言它真的被探测过 |

### 14.1 变异证据（本轮）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M43 | `closeQuietly` 里 `await handle.close()` 改回 `void handle.close()` | 「close() reject（Node 的 `ERR_DIR_CLOSED`）不漏成 unhandled rejection」 |
| M44 | 删掉「任一侧是软链就跳过」 | 三条软链用例（断软链兜底、`aLPHA -> Alpha` 别名、唯一候选是别名对） |
| M45 | 原条目 `lstat` 失败就判敏感 | 「运行目录不存在 → platform-default」「EACCES 换候选」 |
| M46 | `EACCES` 当成敏感（`originalStat.code === 'EACCES' ? false : null`） | 两条 EACCES 用例：一条栽在「Beta 必须被真的问过」，一条栽在期望值 |
| —（基线） | R7 的实现整体（`realpath` 在前、无软链隔离） | 7 条：断软链 ×2、运行目录不存在、软链别名 ×2、`ino` 为 0 的旧断言、F27b 关闭 |

`case-insensitive-probe.spec.ts` 本轮 16 条（R7 的 9 条 + 新增 7 条；R9 补到 19 条，见
§14.2），`case-insensitive-wiring.spec.ts` 3 条不变。探测仍然只用 `opendir` / `lstat` /
`realpath`：不建文件、不写、不删。

**已知边界（F27 的代价，如实记录）**：运行目录**自身**是软链、且目录里一个含字母的条目
都没有时，退一步的「探它自己的目录名」按同一条软链规则被跳过 → 退回平台默认
（`source: 'platform-default'`，不冒充探测结果）。运行目录里有正常条目时不受影响。

### 14.2 第九轮补的守卫（F28，2026-12-09）

第九轮复审只修三处**守卫**，判定规则一个字没改：

1. **第 6 步 `realpath` 零覆盖**。全部桩用例都在第 1–5 步就拿到结论，于是「把第 6 步
   改成『两条不相等 ⇒ 敏感』」这套变异在旧用例下**全绿** —— M39 实际上没有守卫。
   本轮补两条真的走到第 6 步的用例（前置：`ino === 0` 且第 5 步的第二次 `opendir`
   读不动），一条守正向（两条逐字相同 → 不敏感），一条守反面（两条不相等**不是**
   证据，只能 `platform-default`）。
2. **旧的 `ino === 0` 用例是空壳**。它的期望值 `probed: true` 在 `0 === 0` 下**也**
   成立，所以删掉 `ino !== 0` 守卫它照样绿。本轮把它改成用**副作用**断言：结论只能
   来自第 5 步的目录清单，因此目录流必须被打开**两次**（第 1 次喂条目，第 2 次数
   名字）；守卫一删，第 4 步带着 `0 === 0` 提前返回，只剩 1 次。
3. **目录流迭代未降级**。`handle.read()` 是裸调：网络盘断连 / 并发删目录让它中途抛
   `EIO`/`ENOENT` 时，`caseInsensitiveFileSystemAt` 会 reject 并打断
   `guard.preflight` / `landCarryIn` / `prepareGuardRun`。现在两处 `read()` 都包进
   `probeCall`：读不动只说明「这一趟问不出来」，返回 `null` 交给上层降级；
   `finally` 里的 `await closeQuietly` 不变（降级不是泄漏句柄的理由）。

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F28a | `ino === 0`、第 5 步的 `opendir` 读不动、两条 `realpath` 逐字相同 | `{ caseInsensitive: true, source: 'probed' }`，且两条 `realpath` 都真的被问过 |
| F28a | 同上，但两条 `realpath` 原样回显（不相等） | **不做**敏感结论：跳过该候选（`null`）或最终 `{ platformCaseInsensitiveDefault(), source: 'platform-default' }`；`source` 不许是 `probed` |
| F28b | `ino` 全为 0、目录里只有 1 条只差大小写的名字、`realpath(翻转拼写)` 报 `ENOENT` | 真事实只能来自第 5 步的清单：目录流被打开 **≥ 2** 次（`0 === 0` 也给出 `true`，值抓不住这条守卫） |
| F28c | 目录流的第一次 `read()` 抛 `EIO` | 不抛异常；结论 `platform-default`；打开过的句柄仍被 `closeQuietly` 关闭 |

#### 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M38（重验） | 删掉 `if (left.ino !== 0 && right.ino !== 0)` 这条守卫（`0 === 0` 也算同一个文件） | 「`ino` 为 0 时绝不退回 inode 比较」：栽在 `opened.count` 只有 1 次；「`ino` 为 0 且两种拼写都解析得动」：栽在 `twoTwins` 的期望值 |
| M39（现行顺序） | 第 6 步改成「两条 `realpath` 不相等 ⇒ 返回敏感」 | 「两条 realpath 原样回显（不相等）→ 绝不是「敏感」，只能 platform-default」 |
| M47 | 把 `probeDirectoryEntries` 里的 `await probeCall(handle.read())` 改回裸调 `await handle.read()` | 「第一次 read() 抛 EIO → 不抛异常、结论 platform-default、句柄仍被关闭」（`Error: EIO` 逃出探测） |

`case-insensitive-probe.spec.ts` 由此 19 条（R8 的 16 条 + F28a 两条 + F28c 一条；
F28b 是改写，不增条数）。

## 十五、引入落点 vs 基线：建树之前就该判（F29–F31，2026-12-09）

2026-12-09 的一次真实发车失败暴露了三处「预检说绿、发车才炸」的地方。卡上两条
`carryIn`（`verify-web.mjs` 与 `verify-home-redesign.mjs`），预检七行全绿，只在
`tasks.scope` 里写了「1 条由 carryIn 在发车后引入」——出事的那条被「10 条 scope
已存在」那句吞掉了。发车在 worktree finalize 阶段被拒：

```
落点「apps/web/scripts/verify-web.mjs」已存在且内容与来源不同：引入只做新增，拒绝覆盖运行目录里的既有文件
```

代价是一个 `setup-failed` 的 run、一个已建好并留在盘上的检出（752 MB，含自动预热
的 `node_modules`）和一次白跑的预检。

### 15.1 判定表

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F29a | 落点在基线（`HEAD:<落点>`）存在，内容与来源不同 | 预检 `tasks.plan` **红**，点名落点；`tasks.scope` 黄并标「与基线冲突」 |
| F29b | 落点在基线存在，内容逐字相同 | 绿（落地本来就允许，不误报） |
| F29c | 落点不在基线 | 绿，标「发车后引入」 |
| F29d | 目标不是 git 仓 | 退回磁盘比对（没有检出变换，磁盘就是基线） |
| F29e | git 问不出来（不是仓、HEAD 缺失、路径含 `:`） | 只进 `notes`，**不**冒充红，也不冒充绿 |
| F30 | 来源在写计划之后被改动 | 落地整批拒绝：`引入来源「…」在计划之后被改动过`，零写入 |
| F31a | 落点冲突 | **建检出之前**返回 `carry-in-landing-conflict`，零 create、零检出 |
| F31b | 本次新建的检出在 finalize 阶段失败 | 交给宿主 `removeCheckout` 复核回收（注册/分支/`git status` 干净/无子模块）；资格不符则保留并写明路径 |
| F31c | 复用的检出（不是本次新建） | **绝不回收** |

### 15.2 为什么用 `HEAD:` 而不是读工作区

运行目录是源仓 `HEAD` 的检出，源仓里未提交的改动不会进去。读工作区会把「本地改了
但没提交」当成基线内容，既可能漏判也可能误拦 —— 这正是 F29 存在的理由。

### 15.3 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M48 | `carryInLandingReportOf` 不再产出冲突红灯 | `F29 · 落点在基线存在且内容不同 → tasks.plan 红` |
| M49 | `carryInLandingLabelOf` 把冲突标成「发车后引入」 | 同上（`（与基线冲突）` 断言） |
| M50 | 落地时跳过 `entry.sha256` 比对 | `F2 · 来源在计划之后被改动` |
| M51 | `carryInLandingRefusalOf` 恒返回 `null` | `F3a · 落点已在基线且内容不同` |
| M52 | 没有 `removeCheckout` 也回答 `true` | `F3b · 宿主没有回收能力 → 不删` |

### 15.4 边界

- 预检仍然**只读**：F29 的两条 git 调用是 `rev-parse --verify --quiet` 与
  `hash-object`，不写索引、不建对象。
- 来源指纹只在**写计划**时记（准备发车那一刻），预检不落盘。
- 回收不删分支：`guard/<run-id>` 会留下，失败原因里写明可手动删除。

## 十六、基线引用、卷的大小写语义与预检指纹（F32–F33，2026-12-09）

§十五 把「引入落点在基线里已存在」变成了一条发车前的红灯。这一节补的是同一条判定
**问错了对象**、以及**问过了之后东西又变了**的两种情形。

### 16.1 判定表

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F32a | 卡里指定了 `worktreeFrom`，落点只在该分支里存在 | 预检 `tasks.plan` **红**（按那个分支判） |
| F32b | 同一个落点、不给 `worktreeFrom` | 绿（按 `HEAD` 判，那里确实没有） |
| F32c | 基线里的拼写与落点只差大小写，卷**不敏感** | 红，并点名基线里的真实拼写 |
| F32d | 同上，卷**敏感** | 绿（两个不同的文件，落点确实还不存在） |
| F32e | 基线里存在两条只差大小写的候选 | 不下结论（`unknown`），不冒充冲突也不冒充不存在 |
| F32f | 落点的上级在基线里是文件 | 不下结论（`unknown`） |
| F32g | `baseRef` 形状不安全（`a..b`、前导 `-`、`.lock` 段…） | 不下结论，**绝不退回 `HEAD`** 假装问过了 |
| F32h | 目标不是 git 仓 | 退回磁盘比对（没有检出变换，磁盘就是基线） |
| F33a | 预检算出每条来源的 `sha256` | 只进回答、不落盘：预检仍然零副作用 |
| F33b | 来源在预检之后被改动 | `guard.prepare` 在**任何写盘之前**拒绝，运行目录都不建 |
| F33c | 指纹一致 | 台账记下的就是那份指纹（不是重算的此刻值） |
| F33d | 老载荷没有指纹 | 照旧发车，由写计划那一刻锁定（历史行为逐字不变） |

### 16.2 为什么基线引用必须由调用方给

`worktreeFrom` 选的是别的分支时，检出的是**那个分支**。拿 `HEAD` 去问，问的就是另一
棵树 —— 预检看 HEAD、建树看分支，「预检绿、发车红」只是换个理由重演。所以：

- 预检把 `request.worktreeFrom` 作为 `baseRef` 传进落点判定；
- 建树前的 `carryInLandingRefusalOf` 把 `dshWorktree.from` 传进去；
- 自检 CLI 用 `--base <ref>`；
- 空串等价于「没给」，缺省 `HEAD`；**形状不合法时不下结论，绝不退回 `HEAD`**。

### 16.3 为什么大小写要单独再找一遍

`git rev-parse <ref>:<路径>` 严格区分大小写，而运行目录所在的卷可能不区分。基线里是
`scripts/Verify-Web.mjs`、卡里写 `scripts/verify-web.mjs` 时，精确查找静默落空
（退出码 1、stderr 为空），被读成「基线里没有」；真正落地时 `destinationOf` 按卷语义
把它认成同一个文件并拒绝。

处置：精确落空且卷不敏感时，用 `git ls-tree -z` **逐级下降**找真实拼写（大仓里
`ls-tree -r` 的输出可能几十兆，而这条检查每次发车只问一次），命中后仍要比 blob；
两条只差大小写的候选同时存在时「按卷语义」没有唯一答案，如实报 `unknown`。

### 16.4 预检指纹：为什么算在预检里

预检是**只读**的，算哈希也是读。把它放到发车那一步就晚了 —— 那时来源可能已经变了，
而人以为落地的是自己看过的那份。指纹只进回答、不落盘，所以预检仍然零副作用；
`guard.prepare` 用它证明「来源还是人确认过的那份」，不一致就在建树之前拒绝。

窗口边界如实记录：指纹锁住的是「预检 → 发车」这一段；「准备发车 → 落地」那一段由
§十五 的 `writeCarryInPlan` 锁定。两段合起来才是完整的「人看过什么，就落地什么」。

### 16.5 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M53 | `carryInLandingOf` 忽略 `baseRef`（永远查 HEAD） | F32a/F32e/F32g + 预检 `worktreeFrom` 接线用例 |
| M54 | 精确落空就判 `absent`（不按卷语义再找） | F32c/F32e/F32f + 预检大小写接线用例 |
| M55 | 预检不把 `worktreeFrom` 传进落点判定 | 预检 `worktreeFrom` 接线用例 |
| M56 | 预检不把大小写事实传进落点判定 | 预检大小写接线用例 |
| M57 | `prepareGuardRun` 不校验预检指纹 | F33b |
| M58 | 写计划时重算指纹（丢掉传入值） | F33c（`writeCarryInPlan` 单元用例） |

### 16.6 已知边界

- 跨卷建树（运行目录与发起检出不在同一个卷）时，大小写事实仍按发起检出代理 ——
  与 §十三 记录的是同一条已知边界。
- 远端跟踪分支（`refs/remotes/...`）要先 fetch 才存在，而这条检查是只读的，所以
  `--base` / `worktreeFrom` 只接受本地引用。

复跑：`bash scripts/verify-carryin.sh`（八个方向、真实 git 仓、跑 `lib/` 产物；任何一条
不符即退出 1）。脚本里的「基线同内容」与「基线异内容」用两份来源文件区分，夹具自身
写错就会让两条同时变绿 —— 这条脚本第一次跑就抓到过这种夹具错误。

## 十七、严格模式改系统判定（2026-12-09）

原来的勾选框让人自己判断「什么时候该开严格模式」——这件事人判断不了：同一个框在两
张卡上意义完全不同，勾重了主会话连 `pwd` 都跑不了，勾轻了越界写入要到任务执行时才炸。
本节把开关撤掉：判定放宿主，卡片只读显示结论。模式仍然不静默启动——人看得见
「本次运行：严格模式（系统判定：多任务）」。

### 17.1 判定表

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F34 | 单任务、无引入声明、不用隔离工作树 | `warn-only`：`tasks.json` 的 `enforcement` 为 `warn-only` |
| F34 | 任务数 ≥ 2 | `enforce`，理由「多任务」 |
| F34 | 任一任务带 `carryIn`（非空） | `enforce`，理由「引入」（优先级最高） |
| F34 | 用隔离工作树 | `enforce`，理由「工作树」 |
| F35 | 载荷带旧字段 `strict: true`，而形状判定为 `warn-only` | 仍 `warn-only`（人不能从已撤掉的控件加严） |
| F35 | 载荷带 `strict: false`，而形状判定为 `enforce` | 仍 `enforce`（人不能放松） |
| F35 | 载荷完全不带 `strict`（新客户端） | 正常发车，判定只由形状决定 |
| F36 | 卡片渲染 | 没有 `*-switch-strict` 开关；有一行只读结论（`data-redline-strict-mode`），文案随工作树勾选实时变化 |
| F37 | 点击载荷 | 不再包含 `strict` 键 |

### 17.2 摆放（SSOT）

判定只有一个纯函数：`shared/redline-strict-mode` 的 `strictModeDecisionOf`（输入只有
「任务数组（含每条 `carryIn` 的条数）」与「是否用隔离工作树」）。宿主发车
（`host/redline-action-card` → `guard.prepare` 的 `enforcement`）与卡片只读文案
（`client/components/handoffActionCard`）各调一次。`payload.strict` 与
`recommendations.wantStrict` 都**不再被读取**：前者留在 schema 里只为让重启前已加载
在浏览器里的旧卡片能点下去，后者留在 schema 里只为让历史卡片仍能渲染。

**过渡边界（已落地，2026-12-18）**：旧面板及其确认框/严格模式勾选已随下线删除；`guard.prepare` 是唯一判定点，客户端不再发送 `strict`，旧载荷字段只留在 schema 里兼容历史卡片（见本节上方与 §二十四）。

### 17.3 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M59 | 判定恒返回 `enforce: false` | `strict-mode-decision` S2 / S3 / S4（3 条） |
| M60 | 宿主不再读 `plan.strictMode.enforce` | host H6（2 条） |
| M61 | 卡片把结论写死成「仅警告」 | client C2（1 条） |
| M62 | 载荷 schema 重新要求 `strict` 必填 | schema S6b（1 条） |



## 十八、卡片 JSON 必须先验再贴（2026-12-09）

宿主对 `action-card` 块的解析是**静默**的：`dsh-action-cards` 的 `parsedJson` 解析失败返回
`undefined`，`cardFieldsOf` 跳过非法块 —— 不报错，也不回灌给模型。2026-12-09 有一个会话把
同一张卡连着写了两次，两次都少一个 `}`（`{` 16 个、`}` 15 个），谁都没被告知，卡片就这样
消失成了普通文本。

本节把「先验再贴」做成一条可执行的命令，而不是一句劝告。

### 18.1 判定表

| 编号 | 场景 / 状态 | 期望（可观察） |
|---|---|---|
| F38 | `node <cli> --json-card <file>`，合法 JSON 且通过 `supervisedHandoffCardSchema` | 退出 0，报任务数与探针数 |
| F38 | 同上，但文件里是整块 fenced `action-card` | 同样退出 0（两种写法都能验） |
| F38 | 少一个 `}` / 多余的 `,` | 退出 1，`card.json.syntax`，文案给出行号、列号与附近内容 |
| F38 | 语法对、schema 不对（如 `scope: []`） | 退出 1，`card.json.schema`，点名 `details.tasks.0.scope` |
| F38 | `--json-card` 与 `--card` / `--tasks` / `--probes` 同时给 | 退出 2（调用本身不对） |
| F39 | 交接技能的「出卡前自检」 | 必须给出 `--json-card <json文件>` 且写明「退出码必须为 0」 |
| F39 | 技能正文 | 必须写明宿主对非法 JSON「静默丢弃」 |

### 18.2 摆放（SSOT）

- 校验实现只有一处：`src/cli/guard-card-lint.ts` 的 `validateJsonCard`；把 JSON 报错换算成
  行列的只有 `jsonSyntaxProblem`。
- schema 用的是宿主与客户端共用的那一份：`shared/redline-action-card` 的
  `supervisedHandoffCardSchema`（含 `details` 的 `superRefine`：计划级冲突、写域、引入形状）。
  「验过能贴」= 宿主那两道门（`cardFieldsSchema` + kind 的 `details`）都过得去。

### 18.3 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| M63 | 只 `JSON.parse`、跳过 schema | `--json-card` 的 schema 用例 |
| M64 | 语法错误只回原始 message，不算行列 | 语法用例（`第 1 行第 N 列` / `附近内容`） |
| M65 | 技能里的 `--json-card` 改名 | 技能要求用例 |

**M65 第一次没有变红**：断言写的是 `includes('--json-card')`，而变异成 `--json-cardX` 之后
仍然包含这个子串。改成断言完整命令形态（`--json-card <json文件>`）才变红。这条记在这里，
是因为「能通过变异的断言是装饰」。

## 十九、运行身份与会话解耦（M1，2026-12-10）

本轮把「一次运行的身份」和「它此刻挂载在哪个会话」彻底分开：运行的身份只由
`<runs>/<runId>/run.json` 一份台账决定，会话只是它的一个可移动属性。三件事一起做——
失败重试必须铸全新身份、`runId` 必须在任何平台都能当路径/分支名、`supervisor/<sessionId>.json`
这个第二真相源拆掉。

### 19.1 判定表

| 编号 | 输入 / 状态 | 期望（可观察） |
|---|---|---|
| G1 | `buildRunId(2026-12-10, '目标:漂移/修复?')` | `20261210-goal-drift-fix-<4位>`：整体只含 `[a-z0-9-]`，尾部恰好 4 位 `[a-z0-9]`，总长 ≤ 50 |
| G2 | 主题 ≥ 100 字 | slug 截到 36 位，随机尾部与前缀都保留，总长仍 ≤ 50 |
| G3 | `taken` 含同名（小写） | 重抽一次，返回另一个 id；仍然合法 |
| G4 | `taken` 含**大写**拼写（`20261210-DEMO-AAAA`） | 视为同一个 id：绝不返回 `…-aaaa`（查重前归一为小写） |
| G5 | 注入的随机源连续碰撞（候选全被占） | 降级成时间戳尾部，仍为 4 位 `[a-z0-9]`、总长 ≤ 50、且不在 `taken` 里 |
| G6 | 手工 runId `CON` / `con` / `LPT9` / 结尾带点或空格 / 51 字符 | 一律拒绝（`isAcceptableNewRunId` 为 false；`guard.prepare` 抛 `run id is invalid`） |
| G7 | 手工 runId `20261210-con-fix`（保留名只作子串） | 接受（保留名只在**整名**匹配时拒绝） |
| G8 | 历史台账 runId（含中文或大写） | 仍可读取、查状态、合并、清理：`SAFE_RUN_ID` / `isSafeRunId` 为 true，不被新规则收紧 |
| G9 | `<cwd>/.agents/worktrees/guard/<id>` 已存在 | `<id>` 进入 `taken` 集合（此前遗漏的来源） |
| G10 | 同一目录名带大写（`<ID>`） | `taken` 里是小写 `<id>`；`docs/guard` / `.guard/runs` / 插件数据 `runs` / `.guard/worktrees` 同样归一 |
| G11 | 卡片 `phase=failed` 后再次点 launch | 全新 `runId` + 全新 `operationId` + 全新 `carrierId`：`guard.prepare` 不再收到上次的 `runId`，`attempt` 加一 |
| G12 | 同一次 `launching` 内的幂等重试 | `operationId` 不变（`attempt` 不变），不重复创建会话 |
| G13 | `phase=launched` 后再次点击 | 直接 `settled`，绝不第二次创建 |
| G14 | 进程重启、会话没有活跃 agent，但 `run.json.sessionId` 指向它 | 状态卡仍读到这一条运行（`scanRuns` 按 `meta.sessionId` 匹配） |
| G15 | 同一会话有两条运行 | 取 `tasks.json.updatedAt` 最新的一条 |
| G16 | 任意 `guard.*` 写操作（resume/rollback/merge/pause） | 一律显式以 `runId` 定位目标运行，不按 `sessionId` 猜 |
| G17 | `supervisor/<sessionId>.json` | 不再写入；已存在的旧文件也不再被读取（第二真相源退役） |
| G18 | `run.json.sessionId` | **保留**：它表示这条运行此刻挂载在哪个执行会话，是真源之一 |

### 19.2 摆放（SSOT）

- `runId` 的铸造与校验只有 `host/goal-supervisor/run-id` 一份：`buildRunId`（含随机尾部与
  大小写归一查重）、`isAcceptableNewRunId`（新 id 的硬门槛）、`SAFE_RUN_ID`（历史 id 的读取门槛）。
  历史 id 的读取门槛**不**跟着新规则收紧，否则重启前的老台账会全部变成「不存在」。
- `taken` 集合只有一个构建函数（`collectTakenRunIds`），六个来源与「全部小写归一」都写在
  那里；`prepareGuardRun` 只调用它，不自己拼一遍。
- 「失败之后重试一次」的计数只有一处：卡片 decided `data.attempt`。`operationId` 由
  `cardId + attempt` 派生，所以「同一次点击的幂等重试」与「失败之后的重试」是两个
  可区分的身份。
- 运行与会话的绑定只有 `run.json.sessionId` 一份；`supervisor/<sessionId>.json`
  单槽索引删除，无 agent 的读取路径改走 `scanRuns`。


### 19.3 变异证据（本轮实测）

每个变异都是**故意改坏实现** → 跑对应用例 → 确认变红 → 还原 → 确认变绿。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| N1 | \`buildRunId\` 的候选形态退回 \`<日期>-<主题>\`（丢掉随机尾部） | G1/G2/G3/G4/G5/G5b（6 条） |
| N2 | 查重前的归一不再小写（\`folded.add(id)\` 而不是 \`folded.add(key)\`） | G4（大写拼写没被算作占用） |
| N3 | \`free()\` 恒为真（不查占用集合） | G3/G4/G5（3 条） |
| N4 | \`collectTakenRunIds\` 删掉 \`.agents/worktrees/guard\` 与两层扫描 | G9/G10（DSH 原生池里的 id 没被算作占用） |
| N5 | \`attemptOfDecision\` 恒返回 1 | G11（失败后重试仍是 attempt 1）+ G12（不推进 attempt） |
| N6 | \`isAcceptableNewRunId\` 不再判 Windows 保留设备名 | G6（\`CON\`/\`LPT9\` 被接受） |
| N7 | \`findSupervisorRunWithoutAgent\` 恒返回空扫描结果 | G14/G15 + 通道用例「没有活跃 agent 时仍渲染只读卡」 |

**两条自我纠正记在这里**（同 §18.3 的理由：能通过变异的断言是装饰）：

1. 第一次跑 N1/N3 用的是 \`perl\` 文本替换，两次都「全绿」—— 一次是表达式根本没被替换（候选形态
   仍是 \`-<尾部>\`），一次是降级分支被改在循环之后、永远执行不到。改用精确编辑后才变红。
   **变异必须验证它真的改到了实现**：改完先 \`grep\` 一眼，再跑用例。
2. G2 最初的夹具是 \`'主题'.repeat(100)\`，它落到 \`run-<hash>\` 这条短 slug 分支上，**根本没有
   触及 36 位截断**。是 \`goal-supervisor-store\` 里那条中文混合主题用例先炸出了「主题宽度被算成
   37」的真实缺陷（\`50 - 9 - 4\` 而不是 \`50 - 9 - 5\`）。G2 之后补了一条 ASCII 长主题，
   断言 \`length === 50\`，让这条守卫真的会咬人。

## 二十、执行模型默认跟随发起会话（M2，2026-12-10）

一张卡上的「执行模型」以前是空的：人得自己去目录里找一遍，而**最合理的默认答案就在旁边**——
发起这张卡的会话此刻用的那个模型。本节让它默认跟随，同时保住两条边界：跟随不等于钉死
（不写偏好），人可以显式改成别的（写了就记住）。

### 20.1 判定表

| 编号 | 输入 / 状态 | 期望（可观察） |
|---|---|---|
| E1 | 偏好里有 \`executor\` 且目录仍列出它 | 执行模型选中它；effort 取 \`prefs.executorEffort\`（不在该模型的等级里则回退 \`recommendations.executorEffort\`） |
| E2 | 没有 \`executor\` 偏好，发起会话的模型在目录里 | 选中发起会话的模型；effort 优先 \`sessionModel.reasoningEffort\`，其次 \`recommendations.executorEffort\`，都不合法则为空 |
| E3 | 没有偏好，发起会话的模型**不在**目录里 | 保持未选（\`-1\`），并在执行模型控件旁明示「当前会话模型不可作为执行模型，请手动选择」；绝不静默留空，也绝不乱选第一个 |
| E4 | 没有偏好，也读不到发起会话的模型 | 保持未选（\`-1\`），不显示 E3 那条提示（没有可解释的对象） |
| E5 | \`carrier.models\` 带 \`sessionId\` 且该会话可读 | 返回值多一个 \`sessionModel: {provider, model, reasoningEffort?}\`；读不到就**省略这个键**，模型目录照常返回，绝不因为读不到会话模型而失败 |
| E6 | \`carrier.models\` 不带 \`sessionId\`（旧客户端） | 不含 \`sessionModel\`：线上形状与历史逐字相同 |
| E7 | 人显式改执行模型 | 立刻把 \`executor\` / \`executorEffort\` 写进 \`actionCardPrefs\`（命名空间不变） |
| E8 | 人在执行模型菜单里选「跟随当前会话」 | 清除 \`prefs.executor\` / \`prefs.executorEffort\`，并**立即**回到 \`sessionModel\` |
| E9 | 只是自动跟随，没有任何显式修改 | **不写** \`actionCardPrefs\`：下一次打开仍然"跟着会话走"，而不是把当时那个模型钉死 |
| E10 | 执行模型怎么送到宿主 | 仍然只走点击载荷 \`payload.executor\`；\`details.recommendations\` **不新增** \`executor\`，卡片 schema 不变 |
| E11 | 会话模型的 effort 是哨兵 \`not-specified\` | \`sessionModel\` 省略 \`reasoningEffort\`；哨兵绝不被当成一个等级发给宿主 |

### 20.2 摆放（SSOT）

- 「发起会话此刻用什么模型」只有一处读取：\`redline-domain\` 的 \`confirmedConfigOf\`（
  \`anchor.start\` 继承的也是它）。\`carrier.models\` 只是把它读出来——不另写一套读法，
  否则"卡片预选的是 A、发车继承的是 B"又会变成一个只有运行起来才发现的缺陷。
- 「四档优先级」只有一个纯函数：\`client/actionCardPrefs\` 的 \`preselectExecutorOf\`。
  卡片只负责把它的结果放进 \`useState\` 并渲染提示，不自己再写一遍 if/else。
- 「effort 是否属于这个模型」只有一个辅助函数：\`resolveEffortForModel\` 从组件移进
  \`actionCardPrefs.ts\`，纯函数与控件共用。
- 写入时机只有一处：\`onIndex\` / \`onEffort\` 里**显式**的改动。\`remember()\`（发车时
  统一记住那些"人点过的"模型）不写 \`executor\` —— 它分不清"人选的"和"自动跟随的"。

### 20.3 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| O1 | \`preselectExecutorOf\` 不读 \`prefs.executor\`（永远跟随会话） | E1 两条（显式偏好不再优先） |
| O2 | 会话模型不在目录里时退回 \`index: 0\`（乱选第一个） | E3（`sessionModelUnavailable` 消失） |
| O3 | 卡片调 \`readCarrierModels()\` 不带 \`sessionId\` | E2/E5（请求里没有会话 id，宿主无从回答） |
| O4 | 「跟随当前会话」不清除偏好 | E7/E8（点了跟随，存储里仍钉着上一个模型） |
| O5 | 自动跟随也写偏好 | E9（什么都没点，\`localStorage\` 里已经多了一条） |
| O6 | 宿主把 \`not-specified\` 当等级发出去 | E11（哨兵被当成一个 effort） |

顺带记一条本轮自查：\`remember()\`（发车时统一记住模型）原本会整体重写偏好，于是
**发一次车就把执行模型的显式选择擦掉**。E9 的"跟随不写偏好"与它合起来才有正确语义 ——
执行模型那一对键由控件独占，发车路径只负责原样带过。这条没有单独的变异（它由 E7
在发车后的复读覆盖），但改错时 E7/E9 会同时变红。

## 二十一、只观察会话上下文里的前一张卡（M3，2026-12-10）

「这版和上一版差在哪」是人的问题，不是判据。本节只做**只读比对**：从当前会话的
\`actionCards.view(session).proposals\` 里取排在当前卡之前的最后一张同类卡，比一份
**可比投影**，把结论写在卡面上。三条硬边界：不读 \`runs/\`、不读 \`tasks.json\`、
不从自由文本里猜"上一版"；差异**绝不拦截**创建；每次预检按当前卡实时算，不跨卡缓存。

### 21.1 判定表

| 编号 | 输入 / 状态 | 期望（可观察） |
|---|---|---|
| K1 | 本会话没有前一张同类卡（全新会话、复制粘贴的纯文本历史） | \`fresh\`：不显示任何对比信息、不产生红/黄灯、不预填任何控件 |
| K2 | 前一张卡与本卡在 \`goal / acceptance / discipline / tasks(id,title,scope,dependsOn,carryIn) / probes\` 上完全一致 | \`same\`：卡面一行只读「与本会话上一张卡计划一致」 |
| K3 | 上述任一项不同 | \`diff\`：逐项列出差异**类别**（目标/验收/纪律/任务/探针），纯信息展示 |
| K4 | 前一张同类卡的 \`details\` 通不过 \`supervisedHandoffDetailsSchema\` | 跳过它，继续往前找：一张非法卡不是"上一版" |
| K5 | 当前卡之前还有别的 \`action\` 的卡 | 忽略：只认 \`SUPERVISED_HANDOFF_ACTION\` |
| K6 | 存在差异 | 「创建并进入」照常可点；发车结果与 \`fresh\` 完全一致（新 \`runId\`、新工作树、新会话） |
| K7 | 会话里没有那张卡，只有它的文本 | \`fresh\`：绝不从自由聊天文本里正则猜 |
| K8 | 每次预检 | 按当前卡片重算；两张卡之间不共享结论 |
| K9 | 任务 \`acceptance\` 不同，但 \`id/title/scope/dependsOn/carryIn\` 相同 | 不算差异：比较域就是这五项（验收是任务的细节，不是计划的形状） |
| K10 | 宿主回答里没有 \`previousPlan\`（旧客户端、无 \`actionCards\` 服务、会话不活跃） | 按 \`fresh\` 处理，绝不报错、绝不阻塞预检 |

### 21.2 摆放（SSOT）

- 「什么算同一份计划」只有一处：\`shared/redline-action-card\` 的 \`comparablePlanOf\`
  （把一张卡压成可比投影）与 \`compareHandoffPlans\`（三态与差异类别）。宿主的只读查询
  只负责**找到**上一张卡并把它的投影发回来，客户端只负责**渲染**——两边都不各写一遍判等。
- 「排在当前卡之前」只有一个依据：\`proposals\` 的键序（DSH 的投影按事件顺序插入）。
  当前 \`cardId\` 不在键里时按 \`fresh\` 处理，不猜位置。
- 红线：本节的查询**只读**（\`view()\` 不写任何东西），并且**绝不**参与 \`guard.prepare\`
  的任何判定。

### 21.3 变异证据（本轮实测）

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| P1 | 宿主从**第一张**同类卡往前找（而不是当前卡之前的最后一张） | K2 |
| P2 | 宿主不跳过 schema 不通过的卡 | K4 |
| P3 | 宿主不再比对 `action`（别的卡也当成同类） | K5 |
| P4 | 纯函数把"任务验收不同"也算成计划差异 | K2/K3/K9（3 条） |
| P5 | `handoffComparisonOf` 把"没有上一张卡"答成 `same` | K1/K10（纯函数） |

**一条如实记录**：`fresh` 这条判断最初写在组件里（`previousPlan === undefined ? fresh : …`），
对它做变异时 client-ui 的 worker 直接崩溃（`Worker exited unexpectedly`），拿不到干净的
红灯 —— 也就是那条守卫**当时并没有被证明**。处置是把这条判断移进纯函数
`handoffComparisonOf`，"缺投影 = fresh"因此变成一条可被单测守住的事实（P5 就是它的红灯）。

## 二十二、合并之后的显式工作树清理（M4，2026-12-10）

一个运行跑完、合并回目标分支之后，它的隔离检出与 `guard/<runId>` 分支就没有用了，
但**没人有权限替人删**：检出里可能还有没提交的东西，目标分支也可能已经被 reset 掉。
本节把清理做成一次**显式点击**，四道闸门全过才动手，先全部校验再执行任何删除。

### 22.1 判定表

| 编号 | 输入 / 状态 | 期望（可观察） |
|---|---|---|
| Q1 | 运行没有 `merged` 记录 | 拒绝：`not-merged`；工作树、分支、tag 一个都不动 |
| Q2 | `git merge-base --is-ancestor <merged.fromSha> <merged.to>` 为假（目标分支被 reset 过） | 拒绝：`target-lost`，文案点明目标分支；零删除 |
| Q3 | 该 run 的执行会话此刻有进行中的 turn | 拒绝：`turn-open`；零删除 |
| Q4 | 检出目录已不存在 / 不是本仓的检出（软链、异仓） | 拒绝：`missing-checkout` / `foreign-checkout`；零删除 |
| Q5 | `git status --porcelain=v1 -z --untracked-files=all` 非空且 `force !== true` | 拒绝：`dirty`，并把脏路径清单原样返回；零删除 |
| Q5b | `git status --porcelain=v1 -z --untracked-files=all` 失败（退出码非 0） | 拒绝：`status-failed`，返回退出码与 git stderr；即使 `force=true` 也零删除、不写 `cleanup`/`cleaned` |
| Q6 | 四道闸门全过 | 依次：`git worktree remove`（`force` 时加 `--force`）→ `git worktree prune` → `git branch -d guard/<runId>` → 删除 `guard/<runId>/*` 本地 tag |
| Q7 | 分支上还有合并之外的提交（`branch -d` 会拒绝） | 分支**保留**，如实回答 `branchDeleted: false`；**绝不**改用 `-D` |
| Q8 | 清理成功 | `tasks.json` 写入 `cleaned: {at, worktreeRemoved, branchDeleted, deletedTags}`，`state.jsonl` 追加 `run.cleaned`；**台账目录 `runs/<runId>` 保留** |
| Q9 | 清理之后读状态卡 | `worktreeMissing` 不再为真（不再报"工作树缺失"）；摘要带 `cleaned` |
| Q10 | 对已清理的运行再点一次 | 幂等：不删任何东西，如实回答"已清理" |
| Q11 | 运行没有工作树 | 拒绝：`no-worktree`（没有可清理的对象） |
| Q12 | 后台自动清理 | 永不存在：只有显式 `guard.cleanup` 调用，且 UI 只在「已合并 + 未清理 + 用了工作树」时显示按钮 |
| Q13 | `git rev-parse --verify --quiet <ref>^{commit}` 退出码 128，或 `for-each-ref` 失败 | 拒绝：`ref-query-failed` + 可读 stderr；不写 `cleaned`、保留 `cleanup` 意图，重试补删剩余项；只有退出码 1 且无 stdout、无 stderr，或退出码 0 且 stdout 与 stderr 都为空，才算确认不存在（退出码 0 且 stdout 非空优先视为存在，即使 stderr 也非空；只有 stdout 为空且 stderr 非空，或其它非零退出码，才算查询失败） |
| Q14 | `git tag -d` 失败，或删后 `for-each-ref` 仍有本轮残留 tag | 拒绝：`tag-delete-failed` + 可读详情；不写 `cleaned`、保留 `cleanup` 意图，重试补删剩余项；绝不把没删掉的 ref 报成已删 |
| Q15 | 清理意图或 `cleaned` 写账期间有并发台账写入（扩域、新回合状态等） | 两处写账都走 `GuardStore.mutate`：锁内基于 `current` 重新校验并合并，并发写入不丢失；写 `cleaned` 同时清掉 `cleanup` |
| Q16 | `tasks.json` 已写 `cleaned`，但 `state.jsonl` 追加 `run.cleaned` 失败 | 首调返回 `ledger-write-failed`（可观察失败）；重试或 `alreadyClean` 入口在 `GuardStore` 同一把 run 锁内检查对应 `runId + at` 的 `run.cleaned`，缺失才幂等补写并尽量重渲染 `TASKS.md`；已有对应事件绝不重复追加，并发入口最终恰好一条事件，崩溃留下的半行不会误报解析失败 |
| Q17 | 篡改/损坏的 `cleanup` 意图（tag 不在 `guard/<runId>/` 命名空间、`startedAt` 非有限数等） | `cleanupIntentOf` 读作 `undefined`；拒绝（例如 `missing-checkout`），绝不删除或谎报任意 ref |
| Q18 | 重启后冷启动（`ctx.sessions.get(sessionId) === undefined`） | 回合状态未知：仅「已有合法 `cleanup` 意图 + 检出缺失」允许继续补删分支/tag 并写 `cleaned`；有意图但检出仍在→拒绝且零删除；live 但无意图且检出缺失→返回清理语言的 `missing-checkout`，不泄露合并措辞 |

### 22.2 摆放（SSOT）

- 四道闸门与执行顺序只在 `host/goal-supervisor/cleanup` 里（`runCleanup`）；`guard.cleanup`
  只是把它接到通道上、UI 只是把它的回答画出来。清理**不是** `merge` 的一部分：合并与删除
  是两件独立的事，谁的失败都不该拖累对方。
- 「工作树是否还属于本仓」仍然只有 `git.checkoutUsability` 一份判定（与状态卡的
  `worktreeMissing` 同一个函数），不按目录形状猜。
- 「已清理」只有一份记录：`tasks.json` 的 `cleaned`；`worktreeMissingOf` 读它、UI 读它、
  幂等判定也读它 —— 绝不再另存一个标记文件。

### 22.3 变异证据（本轮实测）

补充（2026-12-17 `review-cleanup-r2`）：删除前落盘的 `cleanup` 意图是 `GuardState` 的正式
可选字段（`schema.ts` 的 `CleanupIntent`，与 `cleaned` 同一类型真相源）；旧台账没有该字段，
读取时由 `cleanupIntentOf` 校验形状、`tags` 前缀（每项必须以 `guard/<runId>/` 开头）与
`startedAt` 为有限数，非法即读作 `undefined`。意图与 `cleaned` 的写入都走 `GuardStore.mutate`
（锁内基于最新台账重新校验合并），不得用删除前的 `state` 快照 `update` 覆盖并发写入；
`tasks.json` 的 `cleaned` 由 `GuardStore.mutate` 提交；`run.cleaned` 事件由
`ensureCleanupRecorded` 在已清理入口幂等补齐（review-cleanup-r3 P2：检查与追加统一走
`GuardStore.appendEventsOnce`，在同一把 run 锁内完成，只补事件、不写 `tasks.json`），
`TASKS.md` 只是渲染、可重渲染。

补充（2026-12-17 `review-cleanup-r4`）：`state.jsonl` 的唯一追加出口 `GuardStore.appendEventsUnlocked`
（`update`/`mutate`/`appendEvents` 与 `appendEventsOnce` 共用，均在 run 锁内）在追加前检查既有文件：
存在且末尾非换行（崩溃半行）时先补一个 `\n` 再追加事件，仍只追加不改写既有字节；因此
`runCleanup` 的 `mutate → appendEventsUnlocked` 主提交路径不会把 `run.cleaned` 粘在残片后成为非法行，
重试也只会幂等补齐缺失事件。Q13 的条目同时与 `probeRef` 实现对齐：退出码 0 且 stdout 非空时
优先 `present: true`（stderr 非空也不改判），只有 stdout 为空且 stderr 非空才是查询失败。

每个变异都是**故意改坏实现** → 跑 `tests/channel/goal-supervisor-cleanup.spec.ts` → 确认变红 → 还原。

| 变异 | 改坏什么 | 变红的用例 |
|---|---|---|
| R1 | 不检查 `merged` 是否存在 | Q1 |
| R2 | 闸门 1 只信台账里的 `merged` 记录（不做 `merge-base --is-ancestor` 实证） | Q2（目标分支 reset 之后照样清理） |
| R3 | 不检查"会话回合开着" | Q3 |
| R4 | 闸门 3 恒判 `'ok'`（不过 `checkoutUsability`） | Q4 |
| R5 | 闸门 4 恒放行（`git status` 不检查） | Q5 |
| R6 | `git branch -d` 改成 `-D` | Q7（合并之外的提交被一起删掉） |
| R7 | 清理之后把台账目录一起删掉 | Q6/Q8、Q10 |
| R8 | 不写 `cleaned` 记录 | Q6/Q8、Q10（第二次点击会再删一次） |

**设计上的一条硬边界**：四道闸门全部校验通过之后才开始任何删除。R1–R5 之所以都只在
"一个用例"上变红，是因为每个拒绝都单独有一条断言"什么都没被删"——闸门少了哪一道，
对应用例立刻指出是哪一道。

## 二十三、R8 独立复审：未修复清单（2026-12-10）

（后续 `review-cleanup-r2` 修复轮已落地：`cleanup` 意图成为 `GuardState` 正式字段并校验
命名空间与有限 `startedAt`；`status-failed` / `ref-query-failed` / `tag-delete-failed` /
`ledger-write-failed` / `missing-checkout` 的判定与恢复语义见 §二十二 Q5b、Q13–Q18。）

一轮**独立只读复审**（只给 diff、不给实现过程）在 §十九–§二十二 的成品上发现问题。下面的
条目是**待办**，不是已修：本轮交付时它们全部仍然存在，按严重度排序，修复时每条都要先补
一条会红的用例（正例 + 反例），再改实现。

### 23.1 P0 · 阻断级（合并前必须修）

| 编号 | 场景 / 状态 | 现状（可观察的错） | 期望 |
|---|---|---|---|
| R8-P0-1 | 对同一条运行**第二次**调用 `guard.cleanup`（重试、连点、刷新后重点） | 走不到 `cleanup.ts` 的 `state.cleaned !== undefined` 幂等分支：`mergeRunTargetOf` 先跑 `checkoutUsability(owner, runCwd)`，检出已被第一次清掉 → 直接 `badRequest('the run worktree is missing; nothing can be merged')`。幂等只在单测（直接调 `runCleanup`）里成立，**通道调用不成立**，而且把合并的文案泄露给了清理接口 | 第二次调用回答 `alreadyClean: true` + 原记录；不报错、不引用合并文案 |
| R8-P0-1b | 重启后（无 live agent）对已合并运行点「清理工作树与已合并分支」 | `mergeRunTargetOf` 要求 `agents.get(sessionId)` 存在，直接 `notLive`。而 §十九 G14 已经让这种会话能看见状态卡 —— 看得见却点不动 | 已合并、无回合可言的运行允许经台账定位后清理；或明确禁用并把按钮藏掉（二者取一，不能"看得见点不动"） |
| R8-P0-2a | `git status --porcelain` **失败**（`.git/index.lock`、权限、环境异常） | `porcelainPaths` 在 `code !== 0` 时返回 `[]`，`cleanup.ts` 把空数组读成"工作树干净"，闸门 4 **fail-open**，直接 `worktree remove` | 错误 ≠ 干净：拒绝清理并说明"问不出状态" |
| R8-P0-2b | 检出里有**工作区改动**（` M foo.txt`，即状态行首字符是空格） | 解析先 `.map(l => l.trim())` 把前导空格吃掉，再 `slice(3)` → 得到 `oo.txt`（**第一个字符被吃掉**）。脏路径清单点名错误；配合 P0-2a 时更危险 | 路径与 `git status` 的 `PATH` 逐字一致（`?? a.txt` 与 ` M a.txt` 都要对） |

### 23.2 P1 · 重要（影响正确性与交互安全）

| 编号 | 场景 / 状态 | 现状 | 期望 |
|---|---|---|---|
| R8-P1-1 | 会话 A 的清理被 `dirty` 拒绝后，切到会话 B | `WorktreeMergeArea` 的会话切换 effect 重置了合并相关全部状态，**唯独漏了 `cleanupBusy` / `cleanupError` / `cleanupDirty`**：B 的卡片直接继承 A 的错误文案与「仍然清理（丢弃未提交改动）」按钮 | 换会话/换 run 时这三个状态一并重置 |
| R8-P1-1b | 清理回包晚到（已切会话），或 transport reject | `runCleanupClick` 不校验 `requestGenRef`、也没有 `.catch`：在途回包会画到新会话的卡上；reject 时 `cleanupBusy` 永久停在 `true` | 与同组件 `copyCommand` / `openTarget` 同一条代次规则；失败也要落下 `busy` |
| R8-P1-1c | 拒绝文案里恰好含 `dirty`（例如 `worktree-remove-failed` 的 stderr 带路径名） | 用 `/（dirty）|\bdirty\b/` 正则匹配自然语言来决定是否显示"强制删除"按钮 → 误弹二次确认入口 | 由宿主返回**结构化**原因（错误码或字段）驱动 UI |
| R8-P1-2 | 人把执行模型改成一个**没有推理档**的模型（`effort === ''`） | `rememberExecutor` 展开 `...previous` 且空 effort 不写键 → 上一个模型的 `executorEffort` **残留在 localStorage**，下次被当成这一个模型的等级送上去 | 写新执行模型时清掉旧 `executorEffort`（复用 `withoutExecutor`） |

### 23.3 P2 · 改进与代码卫生

| 编号 | 现状 | 期望 |
|---|---|---|
| R8-P2-1 | `cleanup.ts` 删 tag 时调 `deleteRef(owner, tag)`，该函数不接受 `runner`，绕开了注入的 `gitRun` | 与其他 git 调用一致，可注入 |
| R8-P2-2 | `previousPlan` 的 wire 解析有两份实现（`host/redline-action-card` 的 `previousPlanOf` 与 `client/redlineChannel` 的 `comparablePlanOfWire`），且宿主那侧把解析函数**调了两次** | 收口到 `shared/redline-action-card` 一份；只调一次 |
| R8-P2-3 | 手工 runId 复用 `ASCII_RUN_ID`（允许大写与 `_`），且 `create.ts` 未在手工路径上比对 `taken`（大小写归一后） | 明文写清"手工 id 与自动铸造的字母表不同"，或在手工路径补一次归一查重 |
| R8-P2-4 | `cleanup.ts` 的 `{ force: input.force === true || dirtyFiles.length > 0 }` 里第二个分支恒为假（脏且非 `force` 已在前面拦掉） | 简化为 `{ force: input.force === true }`（或写明为什么保留） |

### 23.4 复审口径（为什么这些问题在"全绿"之后仍然存在）

本轮 `pnpm verify` + 全量 `vitest run` 全绿（2483 / 3815 用例），而上面 P0-2b 这类缺陷
在测试里**根本不存在对应的场景**：用例只覆盖了我**想到的**失败模式。三条自我结论记在这里，
供下一轮引用：

1. **测试的判据是我自己写的判定表**。实现与 oracle 同源时，"绿"只证明实现与我的理解一致。
2. **复用函数时没有重新推导它的前置条件**。R8-P0-1 就是 `mergeRunTargetOf` 里那句
   `usability === 'missing' → fail` 造成的：我在"合并"语境下读过它，在"清理"语境下没有重读。
3. **错误路径被我统一成了"不抛、给空值"**。`porcelainPaths` 的 `return []` 在别处是善意，
   在"空 = 干净 = 可以删"这条链上就是 fail-open。

## 二十四、旧面板正式下线与最终架构（2026-12-18）

> 本节是 2026-12-18 的落地事实；旧面板已**正式下线**，不再是待办。诊断模块保留但本轮没有临时入口，宿主兼容壳保留。

- **客户端入口只剩四件事**（`src/client/index.ts`）：
  1. 双语词典注册（locale 命名空间 `dsh-context-redline`，`DICT_ZH` / `DICT_EN`）；
  2. `makeViewKit` 共享视图工具；
  3. `SupervisorDock` 挂载在 `conversation.input.dock`（id `redline-supervisor`）——承接原状态卡的督导能力：阻塞原因行、执行/评估模型切换、长跑换气、通用继续与回退、`hostGoal` / 暂停与恢复提示、动作失败错误提示、任务完成汇总与完工合并确认；
  4. 可选的 `actionCards` 注入：`makeHandoffActionCard` 注册督导交接卡片（`SUPERVISED_HANDOFF_ACTION`），对话内可直接预检并创建 L2 会话。
- **已删除的入口与实现**：顶部 `conversation.view` tab、右侧栏 `sidebar.right.pane.tab`、回复跳转 `conversation.chat.assistant-actions`、`/redline` 斜杠命令与 `conversation.input.overlay` 浮层、旧弹窗确认框、5 项面板偏好设置卡（`settingsCard` / `settings` / `settingsJump`）、旧面板组件/控制器/样式表。入口不再含任何旧 slot 或设置卡注册；`tests/client/index.spec.ts` 与 `scripts/namespace-contract.mjs` 都有负向防回流守卫。
- **诊断模块解耦保留**：`src/client/redlineDiagnostics.ts`、`src/client/components/diagnostics.tsx`、`src/client/styles/diagnostics.css` 与宿主诊断模块保留；诊断卡/Hook 不再依赖 `DraftTable` / `useRedlineDrafts` / `readTurnState` 或旧面板，`diagnostic.read` 可选返回 `overriddenKeys` / `turnOpen`。**本轮不新建临时诊断 UI 入口**，诊断卡等待后续独立入口挂载；详见 [docs/19](<19-context-diagnostics-v1.md>)。
- **宿主兼容壳保留**：`src/host/**` 的诊断/督导/Action Card/排期/投影/草稿/载体 RPC 与 `node.read` 均保留（旧浏览器 bundle 仍可调用；`host/config.ts` 的 5 个偏好字段保留兼容定义）；`diagnostic` 契约只做 additive 增强，客户端解析器兼容缺省字段的老宿主。
- **门禁与文档同步**：`scripts/namespace-contract.mjs` 断言客户端注册 id 仍为 `redline*` 且 4 个旧面板 slot 不再注册；`scripts/css-closure.mjs` 的旧面板标记类白名单清零但核心闭包不弱化；`scripts/check-release-ready.mjs` 递归扫描 `src/client` 全部 `.ts/.tsx` 的临时探针；`scripts/i18n-orphans.mjs` 零孤儿；README 与用户指南删除旧入口指引并改述 SupervisorDock / Action Card / 诊断模块现状。
- **自动化与人工验收口径不变**：本仓库的自动化门禁与测试已覆盖上述契约；生产 `dsh web` 没有在此轮重启，人工视觉/真机验收仍未发生，不声称已通过。

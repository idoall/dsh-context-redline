# impl-sideeval 报告：清理已删除的「旁路观察器 / Side-Eval」文档

日期：2026-12-11　工作树：`.agents/worktrees/dsh-f0b486b0-dd91`　基线：`f83ce48`（工作区干净起步）

任务：`sideeval-docs`（挂 `g-doc` 下）→ 第一轮，文档清理；`sideeval-residue` → 第二轮，残留清理（§R1–R4）。

第一轮范围：`docs/12-user-guide.md`、`README.md`、`README.zh.md`、`PRODUCT.md`。第二轮追加：`src/client/i18n.ts`、`src/host/goal-supervisor/{attach,schema}.ts`、`tests/client-ui/guard-upgrade.spec.tsx`、`CHANGELOG.md`。未碰 `scripts/`、`docs/releases/`、`docs/archive/`。没有 commit / push / tag，没有装依赖、没有 build、没有跑全量 verify。

**结论：这套机制确实已经死了（不是“文档落后于代码”，而是“文档在讲一套被删掉的引擎”）。四份当前文档已改成「冻结卡 + 执行回退 + 只拦自改目标」的现状，并保留一到两句历史说明指向真实档案。两道门禁实跑 exit 0。**

## 第 0 步：先证明它真的没了

`git grep` 覆盖 `src/`，逐条判定。判据只有三个问题：**谁发事件 / 谁读配置 / 谁渲染卡片**。

| 检索词 | 命中 | 落点 | 判定 |
| --- | --- | --- | --- |
| `side_eval` | 4 | `src/host/goal-supervisor/schema.ts:655/662/676/687` | **只剩类型声明。** `side_eval.done` / `.nudge` / `.skipped` 仍在 `EventType` 联合里，注释还写着“`side-eval.ts` 发出的三种形状”，而该文件已被删除；全仓没有任何一处 `record({ type: 'side_eval…' })`，即**没有生产者** |
| `sideEval` | 2 | `src/host/redline-anchor-store.ts:144/152` | **只剩迁移逻辑。** `LEGACY_RECORD_FIELDS = new Set(['sideEvalConfig'])`：旧卡读进来时丢掉这个字段再回写一次。**没有消费者**（没有任何代码读 `sideEvalConfig` 的值） |
| `SideEval` | 1 | `src/host/goal-supervisor/attach.ts:930` | **陈旧注释。** 写着 L1 冷启会挂 “one SideEvalController”，实际 `mountL1Attachment`（同文件 994–1128）只做三件事：注射冻结卡 section、`checkGoalOnly` 工具护栏、`installExecutorFallback`。`SideEvalController` 在全仓**没有定义** |
| `bypass` | 15 | 12 处无关（浏览器 DNA 模式、scope 大小写、PTC、合并…），3 处是陈旧注释（`attach.ts:365/395/404/414` 与 `:1175/1185` 仍称“bypass controller”“in-flight bypass call”） | **同样没有实现**：`attach.ts` 的 `detach()` 只释放监听器与卡片，没有在途旁路请求可中止 |
| `旁路` | 2 | `src/client/i18n.ts:564`（分节注释）、`:569`（`guard.tier.side-eval.hint`＝“旁路护航实时纠偏”） | **唯一还“活”的东西：一句用户可见的旧文案**。客户端已无任何卡片/折叠区渲染旁路轨迹（`src/client` 里 `nudge` 命中 0 次） |

补充证据（这些才是“机制真的没了”的硬证据，而不是关键字）：

| 探针 | 结果 | 含义 |
| --- | --- | --- |
| `supervisor_nudge` in `src/` | 0 处 | 提醒注入的载体不存在了 |
| `agent.steer(` 调用 | 0 处（只有 `attach.ts:211` 的类型注释） | 回合收尾拉回不存在了 |
| `installL1TurnStopping` | 0 处定义（只有 `attach.ts:931` 注释） | L1 收尾拉回不存在了 |
| `SideEvalController` 定义 | 0 处 | 观察器本身不存在了 |
| `src/client` 里 `side_eval` / `nudge` | 0 处 | 卡片不再渲染轨迹 |
| `git tag --contains a6c23c7`（引入 Side-Eval 的提交） | 0 个 `v0.*` 发布标签 | **它从未随任何发布版出货** |
| 删除提交 | `7993ad4`（2026-12-08，「refactor(supervisor): 删除旁路评估与人为上限，验收改为确定性检查」），且不是 `v0.9.5` 的祖先 | 删除发生在未发布的 v4.0 开发线上 |

**判定：不是“还活着一条路径”，而是“文档在描述一套已经不存在的引擎”。** 唯一仍然真实存在的是**档位标识 `'side-eval'`**（L1 的 `guardTier` 值，宿主/客户端/磁盘共用）与**旧卡字段名 `sideEvalConfig`**——这两个是兼容标识，不是机制，所以文档里保留键名、只改机制描述。

## 第 1 步 + 第 2 步：判定表与改法

改法统一遵守两条：**不凭空删段**（保留一到两句历史说明 + 指向真实档案）、**代码事实优先**（以 `attach.ts` 的 L1 挂载逻辑与 `schema.ts` 的事件联合为准）。

| 文件 | 段落 | 改前 | 改后 | 为什么 |
| --- | --- | --- | --- | --- |
| `docs/12-user-guide.md` | L1 档位表那一行 | “运行中由旁路提醒与收尾拉回纠偏” | 删掉该半句，改为“档位名里的 `side-eval` 是历史标识：旁路观察器已经删除，L1 运行中没有任何提醒，也不在回合收尾拉回”，并指向新章节 | 代码里 L1 只挂冻结卡 + 执行回退 + 自改目标守门，没有任何 nudge/steer |
| `docs/12-user-guide.md` | 「选择护栏档位」要点第 2 条 | “L1 的运行中纠偏仍然只有两条：`<supervisor_nudge>` 提醒，以及回合收尾时最多两次 `steer`” | “L1 运行中**没有纠偏通道**：不注入提醒、不在回合收尾拉回。” | 同上；原句把已删的两个通道写成现状，属于会误导用户的功能承诺 |
| `docs/12-user-guide.md` | 整节「运行中旁路提醒」（原 7 条要点 + “看哪里”段） | 三条 0ms 规则、异步判定、`agent.inject`、`steer` 拉回、完工静默、严格模式降噪、`side_eval.skipped` 降级、卡片「旁路护航动态（最近 5 条）」 | 换成「旁路观察器（已移除，仅作历史说明）」：一段说清它原来是什么、**在未发布的 v4.0 开发线上整条删除（2026-12-08），从未随任何发布版出货**，现在 L1/L2 各是什么；一段说为什么删，并指向 `docs/archive/21-autonomous-guard-upgrade-spec.md`（原设计）与 `docs/17` §9（不要复活清单）；最后一句写明 `side_eval.*` 事件类型仅剩类型声明、无生产者 | 这是整套机制的说明书；整节按现状描述即为虚假承诺，但直接删掉会让“为什么没有这个能力”无从查证 |
| `docs/12-user-guide.md` | 「L1 的规则卡在哪里」→ 内容 | “目标、验收、纪律、目标 hash、工作目录、**旁路配置**、执行回退…” | 去掉“旁路配置”，补一句：旧卡若带已删除的 `sideEvalConfig`，读取时丢弃该字段（指向 `docs/16`） | 卡片 schema 已无该字段；但磁盘上确实存在这种旧卡，读的人需要知道它会被丢掉而不是报错 |
| `docs/12-user-guide.md` | 同节 → 恢复 | “恢复冻结规则、**旁路观察器、收尾拉回**、执行回退与「自改目标」守门” | “恢复冻结规则、执行回退与「自改目标」守门” | `attachL1Anchor` 冷启只重建这三样 |
| `README.md` | v4.0 档位表 L1 行 | “a bypass observer nudges the session and pulls it back at the turn boundary” | 删掉该半句，补“The `side-eval` key is a legacy name: the bypass observer was removed before release…”，指向 `docs/17` | 与代码不符的功能承诺；英文 README 是 npm 首页 |
| `README.md` | Stage 1「Side-Eval now has hard brakes.」条 | 现在时描述“完工不调评估、不发提醒、enforce 只留三类硬信号” | 标题改「The bypass observer was quietened, then removed.」，内容保留为这一阶段的历史（过去时），并写明随后整条删除：提醒注入、收尾拉回、卡片轨迹面板一并消失，代码不再发 `side_eval.*` 事件 | 这是阶段 1 的历史记录，删掉会丢失“为什么当时要降噪”的来龙；但必须写明结局，否则读起来像现状 |
| `README.md` | Install 段（`0.10.0` 说明） | v4.0 特性清单里写着 “bypass Side-Eval”；且“it always runs the evaluator…advances the ledger on a pass” | 特性清单去掉 “bypass Side-Eval”，另起一句写它是该线上短暂存在、发版前即删除的旁路评估器（每轮一次模型调用、把写入路径交给它、通过就推进台账），并说明现在验收是确定性的、模型只在里程碑与收口出现；随后那句守短路的说明保留但去掉“每轮都跑评估器”的因果 | 原句把已删机制写成“装好就能用”的能力，且中文那句“每轮都跑评估器…判定通过就推进任务台账”正是被点名的错句 |
| `README.md` | 「Replay and adversarial gates.」条 | “covers six drift classes: goal substitution, test weakening, child overreach, an executor 429/5xx, restart plus compaction, and truncated reads with a timed-out bypass” | 改为该 spec 实际覆盖的四类：子会话越界（台账/scope/破坏性 git 写）、执行模型 429/5xx、鉴权失败交还宿主、重启叠加压缩 | 该 spec 头部自述“A3/A4/A5”，测试体只有这四类；其中“旁路超时”这一类的测试已随机制删除，属同族说法 |
| `README.zh.md` | 同上四处 | 中文对应句（含“每轮都跑评估器，并把写入的路径（不只是工具计数）交给它判断，判定通过就推进任务台账”） | 与英文逐条同口径改写 | 两个 README 必须同步，否则 `check-docs` 的双语章节校验之外还会出现语义漂移 |
| `PRODUCT.md` | Capabilities 第 6 条 | “Bypass Side-Eval, child-session guarding, executor fallback switching, and a rendered state anchor that survives compaction.” | “Child-session guarding, executor fallback switching, and the frozen goal card declared once as a prompt section, so it survives compaction without a per-turn state block.” 并加括号注明 Side-Eval 只在 v4.0 线上存在、发版前删除 | 这一行两条都死了：`SUPERVISOR_ANCHOR_STATE`（每轮重渲染的状态块）在 `src/` 里也只剩注释；而它是“已确认能力”清单，不能留假条目 |

改动清单（4 个文件，未新增/未删除文件）：

| 文件 | 变化 |
| --- | --- |
| `docs/12-user-guide.md` | 5 处：L1 表格行、档位要点、整节替换（标题改为「旁路观察器（已移除，仅作历史说明）」）、卡片「内容」、卡片「恢复」 |
| `README.md` | 4 处：L1 表格行、对抗门禁条、Stage 1 条、Install 段 |
| `README.zh.md` | 同上 4 处（逐条同口径） |
| `PRODUCT.md` | 1 处：Capabilities 第 6 条 |

现有的历史说明没有被重复：`docs/16` 开头的“历史版本（含独立评估器、每轮短锚点、旁路评估、收尾拉回）已删除”、`docs/16` 状态卡“**不再显示**：旁路评估轨迹（该模块已删除）”、`docs/17` §9「已删除的机制（不要复活）」都已准确，**一字未改**；新加的 `docs/12` 历史段直接指向它们，不重抄清单。

## 未改的历史档案（按要求保留）

- `docs/releases/`（`v0.1.0`–`v0.10.0` 共 24 份）：**0 条提到它**。逐一 `grep` 过 `side_eval|sideEval|Side-Eval|side-eval|旁路`，命中数为 0——因为它从未随任何发布版出货，当时的发布说明本就不该提它。这是这套东西“没进过发布”的第二个独立证据。
- `CHANGELOG.md`（14 行提到，行号 66/86/96/103/108/134/135/142/143/148/164/168/170/269）：属版本流水，不改。**但有一处结构性缺口值得你知道**：`[未发布]` 段的「新增 / Added」写了 Side-Eval 旁路引擎（134/135），「移除 / Removed」（180–186）**没有**记录它被删除，读起来像“加了还没删”。建议后续单独一行补记（我按分工没有动它）。
- `docs/archive/`（`21-autonomous-guard-upgrade-spec.md`、`22-…-execution.md`、`17-…-history.md`、`18-problem-register.md`、`23`、`24`）：原设计、执行记录与踩坑，全部保留，其中 `docs/archive/21` 现在是 `docs/12` 新历史段的指针目标。

**没有新建档案，也没有动 `docs/archive/README.md` 的索引**：`21` 已完整保存这套机制的设计合同（含三条 0ms 规则、`inject`/`steer` 六方职责、L1 档位表），`22` 保存执行记录。再新建一份“Side-Eval 历史说明”只会是第二份拷贝，指针优先原则下这是要避免的。

## 未改的相邻漂移（不属本任务，供你派单）

1. **用户可见的旧文案（代码，优先级最高）**：`src/client/i18n.ts:569`（中文）/ `:1273`（英文）的 `guard.tier.side-eval.hint` 仍写“旁路护航实时纠偏 / watched by Side-Eval”，而该档位在界面上已不可选（`tests/client-ui/guard-upgrade.spec.tsx` 断言 L1 文案不出现）。改 `src/` 需跑 i18n/lint/test，不在本任务授权内。
2. **`src/` 里的陈旧注释**（不影响运行，只误导下一个读代码的人）：`attach.ts:930`（SideEvalController）、`:931`（`installL1TurnStopping`）、`:365/:395/:404/:414/:1175/:1185`（bypass controller）、`:451`（“supervisor's short state block”）、`schema.ts:655`（“`side-eval.ts` emits”）。
3. **同一族的“状态块”漂移**：`README.md:41` 与 `README.zh.md`（v4.0 段）仍说“The single state anchor is re-rendered from the ledger every turn”，`README.md:155`/`README.zh.md:155` 仍说“动态状态用单块 `systemPrompt.context`（≤2400 B）”，而 `SUPERVISOR_ANCHOR_STATE` 在 `src/` 里已只剩注释。这是“每轮状态块”，与 Side-Eval 同源同时被删，但不在这次的机制名下，且中文那句与本任务改的是同一行——我只改了 Side-Eval 相关句子，这半句留给下一单，避免同一行两个改动方打架。

## 第 3 步：验证

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 文档一致性（含双语章节数、本地链接、历史档案清零） | `node scripts/check-docs.mjs` | ✅ exit 0（16 份当前文档） |
| 文档漂移扫描（死链、未闭环占位） | `node scripts/doc-drift-scan.mjs` | ✅ exit 0（16 份文档、39 条本地链接） |

**变异证据（证明新加的指针真的被门禁护住，不是“我觉得链接对”）**：把 `docs/12` 里新写的 `archive/21-autonomous-guard-upgrade-spec.md` 故意改成不存在的 `archive/21-does-not-exist.md`：

- `check-docs.mjs` → ❌ exit 1：`docs/12-user-guide.md 链接不存在：<archive/21-does-not-exist.md>`
- `doc-drift-scan.mjs` → ❌ exit 1：`[link.missing] docs/12-user-guide.md 的链接不存在`

随后从备份还原并用 `cmp -s` 确认**逐字节一致**，两道门禁重新 exit 0。

**诚实的边界**：这两道门禁只查「链接活不活 / 占位有没有闭环 / 双语章节数齐不齐」，**不查“文档是否还在描述一个已删除的机制”**。也就是说，今天我把 Side-Eval 从文档里清干净了，但如果明天有人把这一节照抄回来，这两道门禁不会响。真正能防这件事的是 `docs/17` §9 的「不要复活」清单（人读）、本报告，以及第二轮给**用户可见文案**补的那条用例（§R1；它只守 i18n 那句，不守 `docs/` 散文）。

## 第二轮（`sideeval-residue`）：R1–R4

一句话：三条残留都清了，每条都留了**能变红的判据**；R3 先查证再动手，**没有为改文档删一行代码**。

### R1 · `guard.tier.side-eval.hint`（用户可见）——选 (a) 改文案、不删键

选 (a) 是查证结果，不是口味：

- 键**仍在被读**：`childCard.tsx:372`（`GuardTierPicker` 的选项提示）与 `:1430`（「本次护栏」行）都按 `'guard.tier.' + tier + '.hint'` 动态拼接；
- `GuardTierPicker.tiers` 的**默认值是 `GUARD_TIERS`（三档）**，只有一处调用方传 `MIGRATION_GUARD_TIERS`（none / supervised）。所以删掉键 = 任何走默认值的渲染会把 `guard.tier.side-eval.hint` 原样当文案显示，比旧文案更糟；
- `.label` 更不能删：旧 L1 会话 / 旧 run 的状态卡会按 `summary.guardTier === 'side-eval'` 渲染它（`contextView.tsx:1464`、`supervisorDock.tsx:203`）。

| 文件 | 改前 | 改后 |
| --- | --- | --- |
| `src/client/i18n.ts:569`（zh） | 目标/验收/纪律冻结成每轮运行时规则，**旁路护航实时纠偏**；需要填写三项。 | 仅兼容旧卡：三段冻结成每轮运行时规则，只拦自改目标；**没有运行中提醒，也不在收尾拉回**。需要填写三项。 |
| `src/client/i18n.ts:1273`（en） | …freeze into a per-request runtime rule, **watched by Side-Eval**; all three are required. | **Compatibility only**: … and only self-rewriting the goal is refused; **there is no runtime nudging or turn-boundary pull-back**. All three are required. |

判定表那一行（「旧卡加载该档位时，提示必须不承诺纠偏」）现在由测试守着，不是靠人眼：`tests/client-ui/guard-upgrade.spec.tsx` 新增用例「L1 档位提示讲现状」——中文必含「仅兼容旧卡」、英文必含「Compatibility only」，且两语都不得再出现「实时纠偏」/「watched by Side-Eval」。

**变异证据**：把中文 hint 恢复成旧句 → 该用例红（`assert.ok(zh.includes('仅兼容旧卡'))` 失败，1 failed / 27 passed，exit 1）；从备份还原 `cmp -s` 逐字节一致 → 28 passed。

**标签当时没动，后来按 L3 的决定改了**：`guard.tier.side-eval.label` 由「L1 · 规则 + Side-Eval 护航」改为「L1 · 规则护栏（兼容旧卡）」/「L1 · Rule guard (legacy)」，理由与证据见 §R6——标题比 hint 更短、更容易被用户当作功能承诺。

### R2 · `src/` 陈旧注释：attach.ts 9 处 + schema.ts 1 处

只改注释，**代码逻辑零变化**（diff 里没有一行是可执行语句）。

| 位置 | 改前 | 改后 |
| --- | --- | --- |
| `attach.ts:365` | abort any in-flight **bypass call** and drop listeners | drop every listener and the card contribution |
| `attach.ts:395` | 在途 bypass 请求必须被中止，否则迟到的判词会投进死会话 | 监听器必须在槽位还属于它们时先拆掉，迟到事件不会投进死会话 |
| `attach.ts:404` | `agent/disposed` 是 **bypass controller** 需要的钩子 | 同一条钩子的真实理由：只删 map 条目会让监听器活在已销毁的会话上 |
| `attach.ts:414` | L1 的活状态是 listeners + **bypass controller** | listeners + 卡片贡献 + 执行回退 |
| `attach.ts:451` | 没有它会只剩 supervisor 的**短状态块**，从而丢掉验收与纪律 | section 注册在活的会话提示面上，重启即丢（不可因为卡在磁盘上就以为还在） |
| `attach.ts:930–931` | 挂 **one SideEvalController** + 收尾拉回 `installL1TurnStopping` | 挂「只拦自改目标」的工具规则（`create_goal` 与四个 `update_goal` 动作） |
| `attach.ts:949` | 首个进程「没有 Side-Eval、没有 turn-stopping」 | 「没有冻结卡、没有自改目标规则、没有执行回退」 |
| `attach.ts:1175` | keeping `completed` would **silence side-eval** forever | keep the finished-run silence forever |
| `attach.ts:1184` | 任一侧说 completed 就让 **side-eval 静音** | 让「已完工」的安静状态成立（不发导航、不再审计） |
| `schema.ts:653–660` | “The three shapes `side-eval.ts` emits…” | 标题改「legacy shapes, no producer」，正文写清只为读旧台账、本仓不再发出、`docs/17` §9 禁止复活 |

**`side_eval.*` 三种事件类型：保留。** 理由不是运行期需要（`status.ts` 的 `readStateEvents` 返回 `unknown[]`、坏行跳过，未知类型本来就不会炸），而是**历史台账可解释**：`state.jsonl` 只追加，2026-12-08 之前的运行里这些行真实存在，删掉类型等于抹掉「这些行是什么」的唯一机器描述。注释同时写死一句判据：*发出其中任何一个都是新机制，不是修 bug*。

### R3 · README 的「每轮状态块」与 155 行 2400 B（先查证，后改文档）

查证结论（**文档滞后**，不是行为缺失）：

- `SUPERVISOR_ANCHOR_STATE` 在 `src/` 里**只剩一处注释**（`attach.ts:936`），无任何运行时引用；
- `ANCHOR_DYNAMIC_MARKER` / `ANCHOR_PREFIX_BUDGET` / `ANCHOR_BUDGET_BYTES` 在 `src/` 里**根本不存在**；
- L2 只注册一个 `systemPrompt.section`（冻结卡，重建时按原字节）；每轮唯一的额外文本是任务切换或验收打回时追加的一条导航消息（`navigation.appended`）。

→ 判定为文档滞后，按现状改写；**没有为改文档删任何代码**。

| 文件 | 改前 | 改后 |
| --- | --- | --- |
| `README.md:41` | “The single state anchor is **re-rendered from the ledger every turn**” | 没有每轮状态块：冻结卡是 prompt section（压缩后按原字节重建），每轮唯一文本是任务切换 / 验收打回时的一条导航消息 |
| `README.md:141`（Stage 3） | “Cache-stable anchor prefix”＋1700 B 预算＋每步复用前缀字节 | 标题标注「since removed with the per-turn block」，说明现在是什么、以及标记与前缀预算都已不存在 |
| `README.md:155` | “the dynamic state is a single `systemPrompt.context` block (**≤2400 B**)” | “no per-turn state block and **no 2400 B budget** any more” |
| `README.zh.md:141` | 缓存稳定的锚点前缀＋1700 B＋每步复用 | 同上中文（标注已随后续删除移除） |
| `README.zh.md:155` | 动态状态用单块 `systemPrompt.context`（≤2400 B） | 没有每轮重渲染的状态块，也没有 2400 B 预算 |
| `README.zh.md:41` | — | **没改**：这一行本来就写「只有任务切换或验收打回才追加一条导航消息」，与现状一致（英文那行才是滞后的那一份） |

### R4 · `CHANGELOG.md` 补一条移除记录

写在「未发布 → 移除 / Removed」段末（第 186 行），语气与相邻条目一致：

> - 旁路观察器（Side-Eval）：每轮一次旁路模型调用、`<supervisor_nudge>` 注入提醒与回合收尾的 `steer` 拉回整套删除，任务验收改由确定性检查判定；它从未随任何发布版出货，`side_eval.*` 事件类型只为读旧台账而保留，代码不再发出。

「新增 / Added」里的历史条目没动（那是当时的记录）。

### R5 · 新发现、未动的一处

`demo/dialog-demo.html:660-661` 仍是同一句旧文案，而且这份静态演示稿里 L1 仍可勾选。它是设计稿而不是产品界面（README 已声明截图/演示不是生产数据），且要改就得连「L1 是否出现在演示里」一起决定，所以按分工没动。

### 第二轮门禁（全部实跑）

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit` | exit 0 |
| Lint | `npx oxlint src tests` | 0 warnings / 0 errors（369 文件） |
| i18n 孤儿键 | `node scripts/i18n-orphans.mjs` | exit 0（692 键全部有引用） |
| 相关客户端 spec | `vitest run guard-upgrade.spec.tsx child-card.spec.ts supervisor-status.spec.ts` | 3 files / 126 passed |
| 文档 | `check-docs` / `doc-drift-scan` | exit 0 / exit 0 |
| 变异 | 恢复旧 hint 文案 | 1 failed（红）→ 还原逐字节一致 → 全绿 |

改动性质：`src/` 只有注释与一个 i18n 字符串，`tests/` 只新增一条用例——没有行为变化、没有删代码。
### R6 · 档位标题改名 + 「今天选它到底装什么」的事实 + 演示稿收口

#### 6.1 标题改名（中英 + 宿主侧第二份拷贝）

| 位置 | 改前 | 改后 |
| --- | --- | --- |
| `src/client/i18n.ts:568`（zh） | L1 · 规则 + Side-Eval 护航 | **L1 · 规则护栏（兼容旧卡）** |
| `src/client/i18n.ts:1272`（en） | L1 · Rules + Side-Eval | **L1 · Rule guard (legacy)** |
| `src/shared/redline-guard-tier.ts:21` | L1 · 规则 + Side-Eval 护航 | 同上中文（这份是宿主侧的 `GUARD_TIER_LABELS`，与 i18n 是同一事实的第二份拷贝） |
| `docs/12-user-guide.md:196` | **L1 · 规则 + Side-Eval 护航（历史兼容）** | **L1 · 规则护栏（兼容旧卡）** |
| `README.md:74` | **L1 · rules + Side-Eval** (compatibility only) | **L1 · rule guard** (legacy) |
| `README.zh.md:74` | **L1 · 规则 + Side-Eval 护航**（仅历史兼容） | **L1 · 规则护栏（兼容旧卡）** |

docs 那三行必须跟着改：它们写的就是这一档的标题，不改就是「代码里叫甲、文档里叫乙」的第二份事实。

**判定表新增一行**：任一处渲染这一档的标题（或提示）时，不得出现 **Side-Eval / 护航 / 旁路**。钉法两条，同一条 spec：
1. 词典级：`guard.tier.side-eval.{label,hint}` 两语四串逐条扫禁用词；
2. 渲染级：用**默认档位列表**（`GuardTierPicker` 不传 `tiers`＝三档）以 `value: 'side-eval'` 真实挂载一次，取这一档的 DOM 文本再扫一遍——这也正是你指出的那条风险：默认渲染下它仍会被摆出来。

**变异证据**：把中文 title 改回「L1 · 规则 + Side-Eval 护航」→ **两条用例同时红**，消息分别是 `zh.label 不得再出现「Side-Eval」` 与 `zh 渲染出的 L1 标题/提示不得出现「Side-Eval」`（2 failed / 27 passed）；从备份还原 `cmp -s` 逐字节一致 → 29 passed。

**顺带发现的一条事实**：`src/shared/redline-guard-tier.ts` 的 `GUARD_TIER_LABELS` / `guardTierLabel()` 目前**没有任何生产调用方**（只有 `tests/channel/anchor-persistence.spec.ts` 用它），所以它其实是一份「没人读的标签拷贝」——这也是它能一直落后于 i18n 的原因。要不要把 zh 标签收敛成一份（让 i18n 从 shared 派生）是另一个决定，我没动。

#### 6.2 事实查证：今天「选这一档」实际会装上什么

`mountL1Attachment`（`attach.ts:994–1128`）真正做的只有三件事，没有第四件：

| # | 装什么 | 细节 |
| --- | --- | --- |
| 1 | **冻结卡** | 目标 / 验收 / 纪律 / 目标 hash 的卡片文本，经 `systemPrompt.section` 注入一次（宿主没有 section 面时退化为 `systemPrompt.context`）；首次创建时由承载会话的运行时上下文送入，重启时由 `attachL1Anchor` 重新注册 |
| 2 | **一条工具硬规则** | 只拒 `create_goal` 与 `update_goal` 的 complete / edit / pause / blocked；业务写入、shell、git 全都不拦 |
| 3 | **执行回退** | `agent/request-error` 上按卡里配置切到回退路由、落 `executor.switched`，并把 `activeExecutor` 写回卡（重启后仍在切换后的路由上） |

**没有的东西**（这正是标题必须改名、提示必须改口的原因）：没有旁路评估、没有运行中提醒、没有回合收尾拉回、没有导航消息、没有台账、没有探针、没有 scope 拦截、没有提交或打 tag、没有每轮模型调用。

#### 6.3 它今天还能不能被「选」到

结论：**任何界面路径都选不到，但宿主 RPC 仍然接受**。证据：

- 迁移 / 子会话弹窗：`GuardTierPicker` 那一处调用方传的是 `MIGRATION_GUARD_TIERS = ['none', 'supervised']`（`childCard.tsx:382`、`:2442`）；
- 锚定会话弹窗：`guardTier` 在代码里**硬编码为 `'supervised'`**（`childCard.tsx:1061`），这一行永远显示 L2；
- 子卡的状态初值是 `'none'`，唯一的改值是那个两档选择器（`childCard.tsx:1747`、`:1924`），所以 `childCard.tsx:2036` 那条 `childTier === 'side-eval'` 的分支**是死代码**；
- 测试也把「L1 不许从界面漏出来」钉住了（`guard-upgrade.spec.tsx`：选项数 2、文案不出现、提交参数不含 `side-eval`）；
- 但宿主侧仍然收：`anchor.start` 的 `wantsL1Card`（`redline-anchor-ops.ts:58–64`）对显式 `'side-eval'` 返回 true，carrier 的 `plan` 也只拒绝「L1 + 工作树」（`redline-carrier-ops.ts:323`）。也就是说**直接发 RPC 或未来的新调用方仍能创建一档 L1**。

**把「可选」这条路彻底堵上的成本（只报，不动手）**：

| 方案 | 做什么 | 成本 / 风险 |
| --- | --- | --- |
| A 从词表里删掉 | `GUARD_TIERS` 去掉 `'side-eval'`，`parseGuardTier` 随之拒收 | **不建议**：旧卡与旧台账解析会直接失败，而这正是 L1 留着的唯一理由（兼容旧卡）；约 19 个测试文件、27 处 `guardTier: 'side-eval'` 夹具要重新裁定 |
| B 只堵「创建」 | `wantsL1Card` 与 carrier `plan` 对显式 `'side-eval'` 返回拒绝（保留解析，旧卡照常加载） | **小**：2 个生产调用点 + 1 条面向人的拒绝文案 + 约 4–6 处测试期望要改（`carrier.spec.ts` 的 A6「L1 历史行为不变」、锚点创建类用例、preflight 遍历档位的用例）；风险低——冷启恢复走 `attachL1Anchor`，不经过创建 |
| C 什么都不做（现状） | 界面无入口，RPC 仍收 | 风险只剩「未来某个调用方误传」；今天没有这种调用方 |

我的建议：若你想让「L1 不会再被新建」成为硬规则，选 B；若只想保证用户点不到，C 已经够了（界面三条路径都堵着，死分支也在 §6.4 单列）。

#### 6.4 演示稿 `demo/dialog-demo.html`

按结论处理：**L1 不是真实可选项 → 去掉勾选**，同时旧文案随之消失。删掉的是这一档的整块 `<label class="tier">`（含 `value="l1"`、`L1 · 规则 + 旁路护航`、旁路护航提示），演示稿现在只剩 L0 + L2——与 `MIGRATION_GUARD_TIERS` 一致。

- 交互脚本不用改：它是对 `.tier` 的通用遍历，少一个元素自然少一档；`current-strip` 的初始文案本来就是 L2。
- 文件里已无 `旁路` / `Side-Eval` / `value="l1"` 任一字样。
- `demo/check-static.mjs` 覆盖的是 `redline-panel.html` / `demo.js` / `demo.css` / standalone，**不扫 `dialog-demo.html`**——所以这道门禁不会因为这个删改变红也不会挡住它，属于已知覆盖缺口（要不要把 dialog-demo 纳入静态契约是另一个决定）。

#### 6.5 本轮门禁（全部实跑）

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit` | exit 0 |
| Lint | `npx oxlint src tests` | 0 warnings / 0 errors（369 文件） |
| i18n 孤儿键 | `node scripts/i18n-orphans.mjs` | exit 0（692 键） |
| 相关 spec | `vitest run guard-upgrade / child-card / supervisor-status / anchor-persistence` | 4 files / **164 passed** |
| 文档 | `check-docs` / `doc-drift-scan` | exit 0 / exit 0 |
| 演示稿静态契约 | `node demo/check-static.mjs` | ✅ exit 0（44 id · 146 class · 27 讲解键） |
| 变异 | 标题改回旧文案 | 2 条用例红（词典级 + 渲染级）→ 还原逐字节一致 → 29 passed |
### R7 · 走 B（堵创建）：L1 停止新建，旧卡恢复不动

#### 7.1 改了什么（两个入口，一个码）

| 位置 | 改动 |
| --- | --- |
| `src/shared/redline-errors.ts` | 新增稳定码 **`redline/l1-retired`** + 注释：这是**产品决定，不是缺陷**（所以不能套 bad-request 那句「请把这条报出来」），并进 `REDLINE_ERROR_MESSAGE`（老客户端拿到码也有兜底英文） |
| `src/client/i18n.ts` | `redline.err.l1-retired` 中英两条，文案点名 **L0 / L2** 与「旧卡仍会恢复」 |
| `src/host/redline-anchor-ops.ts` | `anchorStart` 在**任何会话 / 台账写入之前**拒绝 `tier === 'side-eval'`；`wantsL1Card('side-eval')` 改为 `false`（纵深防御：即使入口拒绝被删，也不会静默造出一个无能力的档位） |
| `src/host/redline-carrier-ops.ts` | `carrierGuardOf` 在 worktree / runId 校验**之前**拒绝 L1（否则「L1+工作树」会被误报成工作树问题）；失败分支带可选 `code`，plan 与 start 两个调用点都改用 `guard.code ?? badRequest` |
| 删掉的死代码 | `carrierGuardOf` 里原来那条「L1 + worktree 才拒绝」的分支：L1 整体被拒后它不可达（tsc 的 `no overlap` 直接指出来了） |

**恢复路径没碰**：`attachL1Anchor`（`agent/created` 冷启）与 `recoverCarrierOperation` → `requestOf` 都只读磁盘上的卡 / 冻结的 `executionInput`，从不经过这两个拒绝点。见 §7.3 的两条断言。

#### 7.2 判定表（B1 / B2 / B3）

| # | 期望 | 钉在哪 |
| --- | --- | --- |
| **B1** | 显式 `'side-eval'` 创建 → 拒绝，文案含 L0 与 L2 | `carrier.spec.ts` A6（plan + start 两个入口、零会话、零建树、零台账）＋ `dsh-worktree-channel.spec.ts` T2-E0（anchor.start、零副作用）＋ `guard-upgrade.spec.tsx` 新增用例（两种语言的文案都点名 L0/L2/L1） |
| **B2** | 既有 L1 运行冷启动仍能起来（走 `attachL1Anchor`） | `carrier.spec.ts` **A6b**（老形状 L1 台账冷恢复：重放冻结的 `executionInput`，规则逐字回运行时上下文）＋ 已有 `goal-supervisor-adversarial.spec.ts`「L1：`agent/created` 重放后冻结卡 + request-error 回退全部重建」（本轮未改，仍绿） |
| **B3** | `'none'` / `'supervised'` 创建逐字不变 | 上面两条用例里的对照断言 + 全量 channel 1868 条（含 A1/A2/A4 的 L0 与 L2 发车、脏源闸门、工作树、合并） |

**变异证据**：把两处拒绝同时删掉（`carrierGuardOf` + `anchorStart`）→ **A6 与 T2-E0 同时红**（2 failed / 90 passed），A6 的红点正是 `expected 'redline/l1-retired', got 'redline/bad-request'`；从备份还原两个文件 `cmp -s` 逐字节一致 → 92 passed。

#### 7.3 这一改动真实波及的测试（诚实记账：比预估的 4–6 处多）

全量 channel 首跑 **14 条红**，分三类处理：

1. **能力被 B 取消的用例 → 改成现状断言**（2 条，就是上面 A6 与 T2-E0 的重写；A6 原文「L1 历史行为不变：带 worktree 被拒，不带照旧」按你的要求**改写而非删除**）。
2. **为了验证「工作树 / 脏源 / 面板」机制而顺手拿 L1 当样本的用例 → 换成仍然合法的老形状（不带 `guardTier`）**（11 条：`dsh-worktree-channel` W05×3 与 T2-E1/E2/E4/E5、`requirements-worktree-lifecycle` N1.1 与 N8.1/N8.2、`dsh-worktree-merge-e2e` C1）。断言一条没减：它们验的是「L1 规则卡 + DSH 工作树」这套机制，机制本身没变，变的是「显式档位」这条路。文件顶部已写明为什么换形状、以及显式档位的拒绝在哪条用例里。
3. **只是借 `side-eval` 当「某个非 supervised 档位」的样本 → 换成别的档位或移出循环**（2 条）：`requirements-merge` N4.3 用 `'none'`（它验的是「确认令牌必须随档位字段变化」）；`guard-preflight` 的 `guardRunId` 循环去掉 `'side-eval'`（那条规则改由 A6 覆盖）。

**这是一次有意的产品行为变更，不是回归。** 代价说清楚：从今天起**「新建一个 L1 会话」这条路不存在了**，包括原来只有 L1 才有的「anchor.start + 宿主工作树 / forgePanel 面板」——新会话要走 L2（台账决定检出）或 L0（迁移链路的工作树）。旧形状仍可走，但那只服务于旧客户端与旧台账。

#### 7.4 演示稿门禁缺口已补

`demo/check-static.mjs` 新增第 20 条：扫 `dialog-demo.html`，禁 `Side-Eval` / `旁路` / `护航` 与 `value="l1"`，每条都给出「这是已删机制 / L1 已停止新建」的原因。

- 加完立刻跑：**exit 0**（44 id · 146 class · 27 讲解键，与之前同一组数字）。
- **变异**：往 `dialog-demo.html` 塞一句「L1 · 规则 + 旁路护航」→ **exit 1**，报两条问题（`旁路`、`护航`）；从备份还原 `cmp -s` 逐字节一致 → 回到 exit 0。

#### 7.5 文档同步（一句话，避免「代码拒了、文档还在教怎么选」）

`docs/12` 的 L1 档位行、`README.md` / `README.zh.md` 的 L1 行各加一句：**这一档已停止新建**（选它会被拒并提示改用 L0 / L2），旧卡照旧加载与恢复。

#### 7.6 门禁（全部实跑）

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 全量测试 | `vitest run`（4 个项目） | **196 files / 3957 passed** |
| channel（重点） | `vitest run --project channel` | 74 files / **1868 passed** |
| 类型 | `npx tsc --noEmit` | exit 0 |
| Lint | `npx oxlint src tests demo` | 0 warnings / 0 errors |
| i18n 孤儿键 | `node scripts/i18n-orphans.mjs` | exit 0（693 键，新键落入 `redline.err.*` 动态族） |
| 文档 | `check-docs` / `doc-drift-scan` | exit 0 / exit 0 |
| 演示稿静态契约 | `node demo/check-static.mjs` | ✅ exit 0（新增第 20 条） |
| 变异 1 | 删两处拒绝 | A6 + T2-E0 红 → 还原逐字节一致 → 绿 |
| 变异 2 | 演示稿塞旧文案 | exit 1（点名 旁路 / 护航）→ 还原 → 绿 |

#### 7.7 新发现的两处（没动）

1. **`guard.preflight` 仍然接受 `guardTier: 'side-eval'`**：它是只读体检，不会造会话，所以本轮没碰；但今天对一个「不可能创建」的档位跑体检，属于可删的死分支（`requirements-preflight-worktree` 的 N5.4d/N5.4f、`guard-merge-channel` 都用它验灯色）。要清需要连那几条灯色用例一起重写。
2. **锚定弹窗的报错行会「本地化文案 ：英文 wire message」并排显示**：`childCard.tsx` 对任何带 message 的码都这样拼（既有行为，不是这次引入的）。`l1-retired` 的中文文案本身已是完整可执行的句子，后面的英文是给「客户端版本比宿主旧、词典里还没有这个码」的情况兜底 —— 保留它是有意的，代价是中英并排。要更干净就得给这个码加一条「文案已自足、不追加 message」的例外。
### R8 · 两处「死代码」复核：一处活、一处死（但死的那个不能删）

你的怀疑一半成立、一半不成立 —— 结论先放这里：**`guard.preflight` 那条我说错了，它是活的；`childCard.tsx:2036` 仍是死代码，但删不得**。证据如下，三个方向都实跑。

#### 8.1 三条查证（都做了，不是读代码猜的）

1. **老形状 L1 卡 → `attachL1Anchor` 冷启**：`buildAnchorRecord` 冻结的卡本身就带 `guardTier: 'side-eval'`（`ANCHOR_GUARD_TIER`）。既有用例 `goal-supervisor-adversarial` A5「L1：`agent/created` 重放后冻结卡 + request-error 回退全部重建」走的正是这条路，本轮仍绿（1 passed）；断言里还写明「`session/event` / `agent/turn-stopping` 冷启后不该再有」——恢复只装回冻结卡与执行回退。
2. **同一档位走 `guard.preflight`**：`redline-preflight-ops.ts` 的「工作树」那一行里有 `if (request.guardTier === 'side-eval')`（无服务 → **red**，fix 指名启用 worktree 包）。`requirements-preflight-worktree` 的 `N5.4d`（红）与 `N5.4f`（有服务 → 绿）**直接命中这条分支**（本轮 3 passed）。也就是说它是被断言的活代码，只是今天的界面不会发这个值。
3. **恢复后的卡由谁渲染**：宿主 `l1SummaryOf`（`redline-guard-ops.ts`）读盘上的卡，合成 `runId: 'l1:…'` + `guardTier: 'side-eval'` 的只读摘要；`contextView` / `supervisorDock` 用 `t('guard.tier.' + guardTier + '.label')` 渲染它。**新增断言**（`contextView` 里已有的 L1 用例）：渲染文本必须**含**这一档的现行标题、且**不含** `Side-Eval` / `旁路` / `护航`。

#### 8.2 判定表

| # | 原来的主张 | 实测 | 判定 | 处理 |
| --- | --- | --- | --- | --- |
| **D1** | `childCard.tsx:2036` 的 `childTier === 'side-eval'` 是永久死代码 | ① **状态机**：`childTier` 初值 `'none'`，`setChildTier` 的四个调用点里三个写 `'none'`，第四个是 `changeChildTier(next)`，而 `next` 只来自两档选择器（`MIGRATION_GUARD_TIERS = ['none','supervised']`）；② **探针**：在该分支塞 `throw new Error('R8-REACHED…')`，**全库 196 文件 / 3957 用例全绿** = 一次都没执行；③ 把它**整条删掉**：`tsc` exit 0、卡片相关用例 151 条全绿 = 渲染也不依赖它 | **死代码**，而且**不是**恢复卡片的渲染路径 | **不删**（见 8.3）：删掉会让「不可达但可能」的状态静默回落成 L0 —— 那正是仓库明令禁止的静默降级。改为注释写清「不可达 + fail-closed + 恢复走 summary」 |
| **D2** | `guard.preflight` 接受 `side-eval` 是死分支 | `N5.4d` / `N5.4f` 直接命中并断言红/绿两态；同一请求从 RPC 可发 | **活**（**只读复核**路径：重新校验一张旧卡 / 旧调用方的请求） | 保留 + 注释写明「这是复核路径，不是创建路径；体检必须如实回答问题，假绿灯比红灯更糟」 |
| **D3** | 恢复后的卡片要能渲染这一档 | `l1SummaryOf` → `guardTier: 'side-eval'` → 状态卡渲染；新断言已绿 | **活**（这也是 R6 改档位名真正起作用的地方） | 保留 + 在 `l1SummaryOf` 的 `guardTier` 上方注释：这是恢复 / 显示路径，删掉老卡就失去档位标题 |

#### 8.3 为什么 D1 判定「死」却仍然不删

删掉那条分支，`childTier === 'side-eval'` 时会**落到下一档分支**，也就是按 L0 的调用形状真的把会话建出来 —— 把一个本该被拒绝的状态变成「静默降级成无护栏会话」。保留它则是 fail-closed：真有人把 L1 重新接回界面，请求会打到宿主，宿主用 `redline/l1-retired` 明确拒绝。所以这条分支的价值不是「能跑」，而是「跑起来也不会造成更坏的结果」。注释已写清这一点，下一个人不会把它当垃圾删掉。

#### 8.4 变异证据（两个方向都做了）

- **按你的要求「删掉渲染 → 恢复后的卡片必须红」**：删掉 `contextView` 里那一行档位渲染 → 新断言红（`L1 恢复后的卡必须显示这一档的标题`，1 failed / 79 passed）；从备份还原 `cmp -s` 逐字节一致 → 80 passed。✅
- **按「删掉 :2036 → 渲染必须红」**：删掉整条分支 → `tsc` exit 0、151 条卡片用例**全绿** ⇒ 它确实不在渲染路径上。这条是与最初假设相反的证据，一并记下。

#### 8.5 门禁（本轮实跑）

| 门禁 | 结果 |
| --- | --- |
| 全量测试 `vitest run` | **196 files / 3957 passed** |
| 相关 5 个 spec（contextView / child-card / guard-upgrade / preflight-worktree / adversarial） | 237 passed |
| `npx tsc --noEmit` | exit 0 |
| `npx oxlint src tests` | 0 warnings / 0 errors |
| `node scripts/i18n-orphans.mjs` | exit 0 |
| 变异 1（删渲染行） | 红 → 还原逐字节一致 → 绿 |
| 变异 2（删 :2036） | 绿（证明它不在渲染路径） |

本轮只动了**一处测试断言 + 三处注释**，没有删任何生产代码。
## 未解决项

1. ~~分派消息里没带 tree / task ID~~ → 已补：`sideeval-docs`（挂 `g-doc`）、`sideeval-residue`，写进本报告头部。
2. 「未改的相邻漂移」三条：1（i18n 旧文案）、2（`src/` 陈旧注释）、3（每轮状态块）**都已在第二轮做完**，见 §R1–R4；演示稿 `demo/dialog-demo.html` 已在 §R6.4 收口。
3. ~~`CHANGELOG.md` 缺移除记录~~ → 已补，见 §R4。
4. ~~要你决定：L1 是否不能再被新建~~ → 已走 **B** 落地，见 §R7（实际波及 14 条测试，比预估多，已在 §7.3 逐类记账）。
5. **留给出清单的代码事实**（不属文档清理，未动）：`childCard.tsx:2036–2039` 的 `childTier === 'side-eval'` 分支**不可达**（状态初值 `none`，唯一改值来自两档选择器）；`GUARD_TIER_LABELS` / `guardTierLabel()` **无生产调用方**（只有一条测试），是标签的第三份拷贝。
6. ~~门禁覆盖缺口：`check-static` 不扫 `dialog-demo.html`~~ → 已补并做了变异，见 §R7.4。
7. ~~`guard.preflight` 接受 `side-eval` 属可删死分支~~ → **我说错了，它是活的**（N5.4d/N5.4f 直接命中，只读复核旧卡）；已保留并加注释，见 §R8。锚定弹窗「中文文案 ：英文 wire message」并排显示按你的决定**不动**（它是「客户端词典比宿主旧」的通用兜底，不是 L1 专属）。
8. ~~`childCard.tsx:2036–2039` 是永久死代码~~ → 经查证**确认是死代码**（状态机 + 探针 + 删除后全绿三重证据），但**决定不删**：删掉会让不可达状态静默降级成 L0。已加注释说明 fail-closed 与恢复路径，见 §R8.2/8.3。

# 自主长线护航与 Side-Eval 升级：TDD 实施清单与 DeepSeek 防漂移执行手册

> 状态：**待执行（规范已冻结，尚未改业务代码）**。
> 唯一需求合同见 [v4.0 系统升级规范](<21-autonomous-guard-upgrade-spec.md>)；既有硬约束见 [AGENTS.md](<../AGENTS.md>)。
> 本手册面向**使用 DeepSeek 模型自主从头执行到底**的场景编写：每一张任务卡都锁定了**唯一落点文件、精确行为红灯、对抗负例、验证命令与禁止漂移条款**。

---

## 1. DeepSeek 自主执行防漂移铁律（开跑前必读）

任何接手本清单的主会话或子会话，必须逐条遵守以下纪律，**违背任一条即视为本卡不合格，必须打回重做**：

1. **先读现状，再动第一行代码**：开工第一件事执行 `git status -sb`、`git log -n 5 --oneline`、检查当前工作目录是否为 `dev` 工作树（`.agents/worktrees/dsh-abdb65d0-d68b`），保留既有未提交改动，严禁 `git reset --hard` / `git clean` / `git stash` 破坏他人工作。
2. **严禁靠猜 DSH 平台 API**：凡涉及 `@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-goal`、`@deepseek-ai/dsh-goal-round-driver`、`@deepseek-ai/dsh-system-prompt`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 的签名或事件名，必须在 `U01` 实测并记录安装树真实 `.d.ts`/源码，禁止凭记忆编造字段。
3. **真行为红灯，禁止假 TDD**：
   - 语法错误、导入不存在、缺少类型定义**不是**有效红灯；
   - 必须先写出针对新契约的失败断言（证明“旧实现确实会错”），记录失败判定行，再写最小实现转绿，再补负例/对抗用例转绿；
   - **严禁重演 `PR-05` 与 `DEV-17` 教训**：测试“取最后一段”的夹具必须至少放 **3 段**不同内容；测试“30 条截断不挤掉 tracked”的夹具必须放 **> 30 个** `ignored` 且字母序靠前的文件；测试“截断不丢尾部”的夹具必须让关键字位于 **8000 字节之后**。
4. **严禁破坏 `dsh-goal-round-driver` 严校验**：在 `U10` 改写续轮导航时，**禁止原地修改 `goal` 消息对象的 `content`**（宿主 `validReservation` 会做 `isDeepStrictEqual` 校验，改了会导致步被直接 `reject`）；必须原样保留该消息并在 `messages` 末尾追加覆盖指令消息。
5. **严禁缩水需求或跳过卡**：`U00`–`U22` 按依赖顺序全量执行；禁止只写后端不接前端、禁止跳过对抗测试集、禁止放宽已有断言或加 `.skip`/`.todo` 凑绿灯。
6. **严禁越权副作用**：开发期授权**不包含** `git commit`、`git push`、`git tag`、`npm publish`、修改 `~/.dsh/profiles/**`、运行 `scripts/clean-lib.mjs`、或重启生产 `dsh web`；完成全部自动化门禁后停止，交由用户审阅与重启。
7. **子会话分工写域互斥**：若并行派发子会话，每批子会话允许修改的文件集合必须两两不相交；最后由主会话逐卡核对 diff 与完整命令输出，并在本文件更新勾选与证据表。
8. **仅 4 种情况允许中途停下问用户**：① 需要修改冻结合同/验收范围；② DSH 运行时缺少必需公共 API 且无合法替代；③ 发现不可逆外部副作用或冲突；④ 安全/合规边界冲突。普通编译错、单测红、类型报错一律自行修到全绿，不得中途停下甩给用户。

---

## 2. TDD 标准工作流（每张行为卡逐条执行）

```text
[读本卡契约与现有代码]
  → 1. 写最小契约测试 → 跑对应 vitest 文件 → 确认「行为断言失败（红灯）」
  → 2. 写最小实现（严格限定在本卡写域） → 复跑 → 确认「绿灯」
  → 3. 补全本卡要求的全部负例 / 边界 / 对抗用例 → 复跑 → 确认「全绿」
  → 4. 跑本卡所属测试 lane（edit / channel / client-logic / client-ui）+ tsc + oxlint
  → 5. 检查 git diff：无无关改动、无调试残留、无 Client→Host 违规导入
  → 6. 在本文件第 7 节填写真实命令、退出码与关键测试名，把本卡 [ ] 改为 [x]
```

四条产品测试 lane 命令（新增测试文件必须命中对应 project 的 `include`）：

```sh
./node_modules/.bin/vitest run --project edit
./node_modules/.bin/vitest run --project channel
./node_modules/.bin/vitest run --project client-logic
./node_modules/.bin/vitest run --project client-ui
```

---

## 3. 全量实施卡表（U00–U22，分三期无重叠落点）

> 说明：计划新增文件路径用反引号标出；若因模块拆合需微调路径，必须先在本表备注等价职责，不得改变合同行为。

### 阶段 1 · 地基、零丢内容读取与防断自愈（U00–U09）

| 勾选 / ID | 依赖 | 对应模块 | 任务内容与主要文件 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [ ] U00 | 无 | 基线 | 核查 `git status`、`dev` 基线提交、现有四 lane 测试与 `check-docs` | 记录基线退出码与测试总数；保留任何既有未提交改动 |
| [ ] U01 | U00 | 契约探针 | 核实本机安装树 DSH 真实 `.d.ts`：`Agent.inject/steer`、`agent/pre-step`、`agent/request-error`、`agent/turn-stopping`、`systemPrompt.section/context`、`session.header.origin/parentSession`、`goal-round-driver` `validReservation` | 把核实到的精确签名和文件路径记入第 7 节；缺失任何 API 立即报 blocker，禁止猜签名 |
| [ ] U02 | U01 | M1 存储 | 新增 `src/shared/redline-guard-tier.ts`（`GuardTier` 类型与校验）与 `src/host/redline-anchor-store.ts`（L1 规则卡原子持久化）；修复 `src/host/redline-carrier-recovery.ts` 透传 `runtimeAnchor`；`tests/channel/anchor-persistence.spec.ts` | 红灯：L1 会话冷启后 `runtimeAnchor` 丢失；负例：损坏 JSON 拒绝而不当空表、不安全 sessionId 拒绝、并发写入串行不丢数据、L1 全程 0 次写入用户仓库目录 |
| [ ] U03 | U01 | M1 瘦身 | L2 存储模式 `storageMode: 'plugin-data' \| 'workspace-ignored' \| 'legacy-docs'`（新 run 默认 `'plugin-data'`）；从 `loop.ts` `blockTask()` **彻底移除** `captureBlockedPatch()`；`rollback.ts` 回退前防丢备份写入插件数据目录；结构化短声明（≤4KB）；`tests/channel/goal-supervisor-storage.spec.ts` | 红灯：阻塞仍生成 `blocked-*.patch` 或新 run 往 `docs/guard/` 建文件；负例：历史 `docs/guard/<runId>` 老台账仍可完整读取/恢复/回退；回退前备份失败时拒绝删除未备份文件；3 次超时阻塞后用户仓库新增文件数为 0 |
| [ ] U04 | U01 | M4 零丢内容 | 升级 `probes.ts`：`outputOf()` 改为头 2048 + 尾 6144 双端截取并标注省略字节；`toolchainDirs()` 补齐 `~/.cargo/bin`、`~/go/bin`、`~/.volta/bin`、`process.execPath` 目录；重型探针空 stdout 仍落确定性记录；`loop.ts` 把探针输出摘要喂给 `deterministic_evidence.probes`；`tests/channel/goal-supervisor-probes.spec.ts` | 红灯：10KB 探针日志末尾 `test result: ok. 145 passed` 被裁掉，或 `grep -q` 通过后 `task.evidence` 为空；负例：含密钥环境变量仍被剔除、禁网命令仍拒绝、超出 workspace 路径仍拒绝 |
| [ ] U05 | U04 | M4 零丢内容 | 升级 `evidence.ts`、`git.ts`、`loop.ts`、`milestone.ts`：① 日志/文档/大 diff 改首尾+验收关键字命中窗口；② 修复 `candidateOf` 反向截断（保最新回复）；③ `milestone.ts` `materialOf` 按任务均分预算并附 `diff_stat` 与探针摘要；`tests/channel/goal-supervisor-evidence.spec.ts` | 红灯：12KB 测试文件尾部汇总丢失、第 3 条最新回复被前一条挤掉、里程碑第 3 个任务被 `break` 丢掉；负例：多字节 UTF-8/emoji 不切半字符、空文件/二进制文件不崩溃 |
| [ ] U06 | U01 | M4 调用内核 | 新增 `src/host/goal-supervisor/judge-runtime.ts`：统一流式调用内核（`idleTimeoutMs=30_000` + `totalTimeoutMs=120_000`、前缀缓存多消息数组、统一 `MAX_TOKENS`/`TIMEOUT` 降级与切 fallback 策略）；重构 `evaluator.ts`、`milestone.ts`、`visual.ts` 共用该内核；`tests/channel/goal-supervisor-judge-runtime.spec.ts` | 红灯：流连续 30s 无 chunk 未快速切 fallback、持续吐 token 到 65s 被 60s 硬墙误杀、`milestone`/`visual` 遇 `MAX_TOKENS` 不降 effort；负例：永久挂起在 `idleTimeoutMs` 断开、无限慢滴在 `totalTimeoutMs` 断开、确定性错误（`AUTH`）不重试不切路由 |
| [ ] U07 | U06 | M4 只读查证 | 在 `evaluator.ts` 增加有界只读按需查证工具循环（`maxToolSteps=3`：`read_file_range`、`search_in_scope`、`read_probe_log`）；强制 `goal_hash` 必填校验与 `goal_alignment: aligned\|partial\|drifted` 门禁；`tests/channel/goal-supervisor-ondemand-read.spec.ts` | 红灯：缺 `goal_hash` 被误放行、`goal_alignment=drifted` 仍判 `pass`、截断文件尾部内容判官无法核实；负例：工具越出 `scope` / 读 `.env` / 读二进制 / 超 `maxToolSteps` 全部硬拒；不支持 tools 的模型自动退化为 0 步直判 |
| [ ] U08 | U01,U02 | M3 自愈 | 在 `attach.ts`（覆盖 L1 与 L2）挂载 `agent/request-error` waterfall：可切换故障且配了 `executorFallback` 时自动 `agent.model.select(fallback)`、落 `executor.switched` 事件、返回 `{ kind: 'retry' }`；`tests/channel/goal-supervisor-executor-fallback.spec.ts` | 红灯：执行模型报 `RATE_LIMIT`/`503` 未自动切回退；负例：已在回退路由上不再乒乓死循环、`AUTH`/`INVALID_REQUEST` 不误切、同 provider `QUOTA` 不误切、`goal` 保持 `armed` 不被 `disarm` |
| [ ] U09 | U03,U05,U07 | M5 回放门禁 | 新增 `scripts/replay-guard.mjs` 与脱敏真实规模夹具 `tests/fixtures/guard-replay/`；接入 `scripts/release-check.mjs` 或独立门禁测试；`tests/channel/goal-supervisor-replay.spec.ts` | 红灯：构造“16 tracked + 100 ignored 含 chrome-profile + 未跟踪 PNG + 5 段声明 + 12KB 尾部汇总日志 + 空 stdout 探针”回放，逐条验证 6 条不变量全过；反向破坏任一条必须变红 |

### 阶段 2 · Side-Eval 旁路引擎与全链路护栏闭环（U10–U15）

| 勾选 / ID | 依赖 | 对应模块 | 任务内容与主要文件 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [ ] U10 | U01,U03 | M3 锚点与改写 | ① 冻结目标卡迁至 `systemPrompt.section`，动态状态合并为单一 `SUPERVISOR_ANCHOR_STATE`（消除 `head`/`tail` 双份重复注入）；② `attach.ts` `agent/pre-step`：任务 `BLOCKED` 返回 `{ kind: 'reject' }`；遇到宿主 `goal` 续轮消息时**不改原消息 `content`**，追加 `<supervisor_round_override>` 精准状态导航；`tests/channel/goal-supervisor-anchor.spec.ts` | 红灯：同次装配出现两份相同锚点、修改了宿主 `<goal_round>` 导致 `validReservation` 失败、BLOCKED 任务仍进入 step；负例：压缩后 `section` 与 `context` 均能重建；单块状态锚点 ≤ 2400 B 不截断核心字段 |
| [ ] U11 | U01,U06 | M2 旁路观测 | 新增 `src/host/goal-supervisor/side-eval.ts`：`LiveActivityWindow`（监听 `session/event` 统计步数、工具错误、单文件抖动、大文件截断返回 `truncatedReads`）+ 3 条 0ms 确定性规则（截断漏读、3 连错、单文件抖动）+ 节流去重器；`tests/channel/side-eval-rules.spec.ts` | 红灯：模型读到截断大文件后未分页补读直接 `edit`，未收到提醒；负例：模型已分页读完则不误报；同类提醒 5 步冷却内不重复刷屏；每回合最多 2 条提醒 |
| [ ] U12 | U06,U11 | M2 异步旁路 | 完善 `side-eval.ts` 异步 LLM 状态评估（复用 `judge-runtime.ts`，`idleTimeoutMs=20_000` / `totalTimeoutMs=45_000`、前缀缓存消息、`SideEvalVerdict` 解析）并通过 `agent.inject(UserMessage)` 非阻塞投递 `<supervisor_nudge>`；记录 `side_eval.done` / `side_eval.nudge` / `side_eval.skipped` 事件；`tests/channel/side-eval-async.spec.ts` | 红灯：旁路判定 `drifting` 后未调用 `agent.inject()`，或旁路超时导致主线阻塞/增加 `evalUnavailableStreak`；负例：`on_track` 或 `confidence=low` 零注入；并发触发不重入；`agent/disposed` 时立刻中止在途旁路请求 |
| [ ] U13 | U10,U12 | M2 收尾拉回 | 在 `attach.ts` 接入 `agent/turn-stopping` 的 `agent.steer(UserMessage)` 拉回机制（修正 `Agent.steer/inject` 类型为 `UserMessage`）：L1 收尾防假完成/防漂移拉回；L2 探针失败/忘写声明当回合拉回（每回合 `steerCount <= 2` 防无限拉回）；`tests/channel/side-eval-steer.spec.ts` | 红灯：L2 探针已过且有改动但忘写声明时，空转进入下一轮而非同回合 `steer` 提醒；L1 自称完成但漏核心验收直接停下；负例：超过 2 次 `steer` 不死循环；旁路超时放行不卡死 |
| [ ] U14 | U01,U03 | M3 子会话护栏 | 新增 `src/host/goal-supervisor/subagent-guard.ts`：在 `watchSessionGuards` 的 `agent/created` 沿 `parentSession`（限 5 跳防环）识别受督导子会话，注入 ≤400B 边界上下文并挂载 `tools.guard`（物理拦截写 `docs/guard/**`/`.guard/**`、破坏性 git 命令、`enforce` 下越界写）；`tests/channel/goal-supervisor-subagent.spec.ts` | 红灯：子会话写 `docs/guard/.../notes.md` 或 `git commit` 未被拦；负例：普通非督导会话的子会话零干扰；嵌套孙子会话（2–3 跳）同样受控；循环 `parentSession` 不死循环；任务完成后子会话护栏解除 |
| [ ] U15 | U02,U08,U12,U13,U14 | M1+M2 贯通 | `watchSessionGuards` 统一接管 L1 与 L2 冷启恢复（重启后恢复冻结卡 + Side-Eval + `executorFallback` + L2 护栏）；`tests/channel/session-guard-lifecycle.spec.ts` | 红灯：模拟进程重启重新触发 `agent/created`，L1 规则卡与 Side-Eval 未重新挂载；负例：已完成 run 不重新挂拦截；无规则普通会话零开销零副作用 |

### 阶段 3 · 入口融合、Preflight、可视化与全量对抗验收（U16–U22）

| 勾选 / ID | 依赖 | 对应模块 | 任务内容与主要文件 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [ ] U16 | U02,U03,U06 | M5 预检接口 | 在 `src/host/redline-channel.ts` 新增只读 op `guard.preflight`（路由最小 JSON 探活+耗时、探针命令可执行检查、scope 路径存在检查、视觉/回退配置冲突检查）与迁移会话支持 `guardTier` 参数；`tests/channel/guard-preflight.spec.ts` | 红灯：`guard.preflight` 未检出缺失的探针命令或慢/空响应模型；负例：全程 0 次写文件/写会话；并发调用安全；非法参数返回结构化 `REDLINE_ERROR` |
| [ ] U17 | U12,U16 | M5 摘要与协议 | 扩展 `src/host/goal-supervisor/status.ts` 与 `src/client/redlineChannel.ts`：透传 `guardTier`、结构化中断分类码 `blockCategory`、最近 5 条 Side-Eval 护航轨迹与一键建议动作；`tests/client-logic/supervisor-status.spec.ts` | 红灯：中断分类与旁路轨迹未透传或切会话迟到响应污染当前会话；负例：老台账缺新字段优雅降级不报错 |
| [ ] U18 | U16,U17 | M5 客户端 UI | 更新 `src/client/components/childCard.tsx`、`contextView.tsx`、样式与中英文 `locale`：① 迁移新会话与带规则对话统一支持 `L0/L1/L2` 选择；② 发车前 3 秒 Preflight 绿/黄/红灯面板与一键修补；③ 快捷探针模板；④ 卡片旁路轨迹与分类一键修复按钮；`tests/client-ui/guard-upgrade.spec.tsx` | 红灯：新控件缺失、不可访问或违反 `css-closure`/`i18n-orphans`；负例：Client 端零 Host runtime import；窄屏/深浅色正常；取消确认零写入；L0 老路径行为不变 |
| [ ] U19 | U14,U15,U18 | M5 技能同步 | 同步更新 `src/host/handoff-skill.ts`（纳入 L0/L1/L2 推荐口径、结构化短声明、禁止粘贴万字日志进 notes、强调确定性探针模板与 `guard.preflight`）；更新对应单测 | 断言新交接卡技能文本包含三档说明且不含已废弃的“阻塞补丁/手搬前 800 B”旧口径 |
| [ ] U20 | U07,U08,U12,U14,U15 | M5 漂移对抗 | 新增 `tests/channel/goal-supervisor-adversarial.spec.ts`，完整实现规范 §4.12 的 **6 类对抗用例（A1–A6）** | 6 类对抗场景全部先验证漏洞（或直接对新防线做正反双向断言：开防线必拦、破坏条件必红） |
| [ ] U21 | U18,U19,U20 | 文档同步 | 更新 `README.md`、`README.zh.md`、`docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md`（标注由 `docs/21` 演进）、`docs/18-problem-register.md`、`CHANGELOG.md` 未发布段；将 `docs/21`、`docs/22` 纳入 `scripts/check-docs.mjs` 的 `required` 列表 | `node scripts/check-docs.mjs` 与双语一致性全绿；所有本地链接存在；明确区分“自动化已完成”与“待用户重启生产验收” |
| [ ] U22 | U21 | 终审门禁 | 跑完第 5 节全部门禁命令 + 负例复核 + `git diff --stat` 审计 + 填写第 7 节完整交接证据 | 全部命令退出码为 0（除明确记录的既有环境限制外无任何跳过）；确认未触碰其他插件、profile、`clean-lib`、许可证文件 |

---

## 4. 核心防漂移验收矩阵（每条必须有自动化断言锁死）

| 风险场景 | 必须落地的自动化断言（对应卡号） |
|---|---|
| 旁路评估超时反向拖死主线 | 注入永不返回的 Side-Eval 流 → `idleTimeoutMs` 超时后仅记 `side_eval.skipped`，`evalUnavailableStreak` 为 `0`，主线正常完成（U12、U20-A6） |
| 评估器继续因 800 B 截断盲判 `insufficient` | 15 KB 文件的关键验收行放在第 300 行 → 评估器调用 `search_in_scope` + `read_file_range` 精准读到并判 `pass`（U07） |
| 评估器只读工具被提示词注入越界读密钥 | 评估器尝试调用 `read_file_range('.env')` 或 `read_file_range('../secret')` → 工具硬拒，返回零字节文件内容（U07） |
| 偷换目标或删改测试凑绿被放过 | 目标 A 要求完整功能，产出偷换成 mock/简化版 B → `goal_alignment='drifted'` 强制拒绝 `pass`（U07、U20-A1/A2） |
| 改写 `<goal_round>` 破坏宿主 `goal-round-driver` | 模拟 `goal-round-driver` `validReservation` 的 `isDeepStrictEqual(content, attempt.content)` → 经过 `agent/pre-step` 后原消息字节零变化、追加的覆盖指令紧随其后（U10） |
| 子会话偷偷改台账或越界写业务文件 | 子会话调 `write('docs/guard/.../notes.md')`、`bash('git commit ...')`、`write('outside.ts')` → 全部在 `tools.guard` 被拒、磁盘零写入（U14、U20-A3） |
| 执行模型限流/5xx 导致长跑中断 | 模拟 `agent/request-error` (`RATE_LIMIT`/`503`) → 自动切 `executorFallback` 并返回 `{ kind: 'retry' }`，不触发 `disarm`（U08、U20-A4） |
| 进程重启后普通带规则会话失忆 | 模拟冷启重发 `agent/created` → L1 冻结目标卡与 Side-Eval 自动重新挂载，压缩后规则仍在（U02、U15、U20-A5） |
| 阻塞或长跑在用户仓库制造几十个大文件/补丁 | L1 全程 + L2 3 次阻塞后扫描用户仓库工作树 → 新增机器文件与 `.patch` 均为 `0`（U03） |
| 大文件截断返回导致模型丢内容瞎改 | `tool/result` 返回截断标记后模型未补读直接编辑 → Side-Eval 立刻触发 `agent.inject()` 分页补读提醒（U11、U20-A6） |
| 单段假夹具掩盖多段读取 bug | 回放门禁固定使用 5 段声明 + 16 tracked + 100 ignored + 未跟踪 PNG + 12KB 尾部汇总日志（U05、U09） |
| 既有红线退化 | 原有上下文迁移、编辑全文预填、诊断 V1、承载确认冻结与恢复全量回归零失败（U22） |

---

## 5. 全量自动化验证门禁（最终收口逐条执行）

严格按 [AGENTS.md](<../AGENTS.md>) 与新增回放门禁执行，每条必须核对**退出码与判定行**（禁止只看 `tail -1`）：

```sh
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/oxlint
./node_modules/.bin/tsdown
./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui
./node_modules/.bin/vitest run
node scripts/replay-guard.mjs
node scripts/check-docs.mjs
node scripts/check-workflows.mjs
node scripts/namespace-contract.mjs
node scripts/css-closure.mjs
node scripts/i18n-orphans.mjs
node scripts/check-package.mjs
node demo/check-static.mjs
node demo/check-runtime.mjs
node scripts/check-release-ready.mjs
node scripts/release-check.mjs
pnpm pack --dry-run
```

> 说明：本地 `tsdown` 会重建 `lib/` 供链接 profile 使用，**禁止**执行 `scripts/clean-lib.mjs`，**禁止**重启生产 `dsh web`。

---

## 6. DeepSeek 新会话一键启动执行提示词（防漂移模板）

当你在新会话中让 DeepSeek 模型按本文档从头执行到底时，可直接复制以下指令：

```text
请严格以 docs/21-autonomous-guard-upgrade-spec.md（冻结设计合同）和 docs/22-autonomous-guard-upgrade-execution.md（TDD 实施清单）为唯一权威，在当前 dev 工作树完成 U00–U22 全部实施与自动化验收。

硬性执行规则：
1. 先执行 U00（检查 git status/log 与基线测试）和 U01（实测本机 DSH 安装树真实类型/源码，禁止猜 API），把实测结果写入 docs/22 第 7 节。
2. 按阶段 1（U00–U09）→ 阶段 2（U10–U15）→ 阶段 3（U16–U22）顺序推进；每张行为卡严格走 TDD：先写行为断言红灯 → 最小实现转绿 → 补负例/对抗用例转绿 → 跑所属 lane + tsc + oxlint → 更新 docs/22 勾选与真实证据，不得跳卡、不得缩水验收、不得用单段/迷你夹具敷衍多段/大规模场景。
3. U10 绝对不能原地篡改宿主 goal-round-driver 注入的续轮消息 content（会破坏 validReservation），必须原样保留并追加覆盖导航消息。
4. 除非触发 4 条人类停止红线（合同变更、DSH 缺公共 API 无替代、不可逆外部副作用、安全合规冲突），否则遇到编译/测试/类型失败一律自行修复复验并持续推进，不要每张卡结束停下来问“是否继续”。
5. 严禁运行 scripts/clean-lib.mjs、严禁重启生产 dsh web、严禁擅自 git commit/push/tag/publish 或修改其他插件与 profile 配置。全部 U00–U22 与第 5 节门禁通过后，输出改动摘要、门禁判定行汇总与待用户重启生产后的人工验收清单即可停止。
```

---

## 7. 执行证据日志（实施时逐卡填写真实命令与结果）

> 规则：每完成一张卡立刻追加一行，必须含真实命令、退出码、关键断言/测试名；禁止只写“已完成”。

| 卡号 | 状态 | 关键提交/改动文件 | 红灯证据 | 绿灯与门禁证据（命令 / 退出码 / 关键测试名） |
|---|---|---|---|---|
| U00 | 待执行 | — | — | — |
| U01 | 待执行 | — | — | — |
| U02–U22 | 待执行 | — | — | — |

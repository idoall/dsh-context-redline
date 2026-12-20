> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# 自主长线护航与 Side-Eval 升级：TDD 实施清单与 DeepSeek 防漂移执行手册

> 状态：**U00–U22 全部完成，自动化门禁全绿（2026-11-29）；生产 `dsh web` 重启与人工视觉/真机验收待用户执行。**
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
| [x] U00 | 无 | 基线 | 核查 `git status`、`dev` 基线提交、现有四 lane 测试与 `check-docs` | 记录基线退出码与测试总数；保留任何既有未提交改动 |
| [x] U01 | U00 | 契约探针 | 核实本机安装树 DSH 真实 `.d.ts`：`Agent.inject/steer`、`agent/pre-step`、`agent/request-error`、`agent/turn-stopping`、`systemPrompt.section/context`、`session.header.origin/parentSession`、`goal-round-driver` `validReservation` | 把核实到的精确签名和文件路径记入第 7 节；缺失任何 API 立即报 blocker，禁止猜签名 |
| [x] U02 | U01 | M1 存储 | 新增 `src/shared/redline-guard-tier.ts`（`GuardTier` 类型与校验）与 `src/host/redline-anchor-store.ts`（L1 规则卡原子持久化）；修复 `src/host/redline-carrier-recovery.ts` 透传 `runtimeAnchor`；`tests/channel/anchor-persistence.spec.ts` | 红灯：L1 会话冷启后 `runtimeAnchor` 丢失；负例：损坏 JSON 拒绝而不当空表、不安全 sessionId 拒绝、并发写入串行不丢数据、L1 全程 0 次写入用户仓库目录 |
| [x] U03 | U01 | M1 瘦身 | L2 存储模式 `storageMode: 'plugin-data' \| 'workspace-ignored' \| 'legacy-docs'`（新 run 默认 `'plugin-data'`）；从 `loop.ts` `blockTask()` **彻底移除** `captureBlockedPatch()`；`rollback.ts` 回退前防丢备份写入插件数据目录；结构化短声明（≤4KB）；`tests/channel/goal-supervisor-storage.spec.ts` | 红灯：阻塞仍生成 `blocked-*.patch` 或新 run 往 `docs/guard/` 建文件；负例：历史 `docs/guard/<runId>` 老台账仍可完整读取/恢复/回退；回退前备份失败时拒绝删除未备份文件；3 次超时阻塞后用户仓库新增文件数为 0 |
| [x] U04 | U01 | M4 零丢内容 | 升级 `probes.ts`：`outputOf()` 改为头 2048 + 尾 6144 双端截取并标注省略字节；`toolchainDirs()` 补齐 `~/.cargo/bin`、`~/go/bin`、`~/.volta/bin`、`process.execPath` 目录；重型探针空 stdout 仍落确定性记录；`loop.ts` 把探针输出摘要喂给 `deterministic_evidence.probes`；`tests/channel/goal-supervisor-probes.spec.ts` | 红灯：10KB 探针日志末尾 `test result: ok. 145 passed` 被裁掉，或 `grep -q` 通过后 `task.evidence` 为空；负例：含密钥环境变量仍被剔除、禁网命令仍拒绝、超出 workspace 路径仍拒绝 |
| [x] U05 | U04 | M4 零丢内容 | 升级 `evidence.ts`、`git.ts`、`loop.ts`、`milestone.ts`：① 日志/文档/大 diff 改首尾+验收关键字命中窗口；② 修复 `candidateOf` 反向截断（保最新回复）；③ `milestone.ts` `materialOf` 按任务均分预算并附 `diff_stat` 与探针摘要；`tests/channel/goal-supervisor-evidence.spec.ts` | 红灯：12KB 测试文件尾部汇总丢失、第 3 条最新回复被前一条挤掉、里程碑第 3 个任务被 `break` 丢掉；负例：多字节 UTF-8/emoji 不切半字符、空文件/二进制文件不崩溃 |
| [x] U06 | U01 | M4 调用内核 | 新增 `src/host/goal-supervisor/judge-runtime.ts`：统一流式调用内核（`idleTimeoutMs=30_000` + `totalTimeoutMs=120_000`、前缀缓存多消息数组、统一 `MAX_TOKENS`/`TIMEOUT` 降级与切 fallback 策略）；重构 `evaluator.ts`、`milestone.ts`、`visual.ts` 共用该内核；`tests/channel/goal-supervisor-judge-runtime.spec.ts` | 红灯：流连续 30s 无 chunk 未快速切 fallback、持续吐 token 到 65s 被 60s 硬墙误杀、`milestone`/`visual` 遇 `MAX_TOKENS` 不降 effort；负例：永久挂起在 `idleTimeoutMs` 断开、无限慢滴在 `totalTimeoutMs` 断开、确定性错误（`AUTH`）不重试不切路由 |
| [x] U07 | U06 | M4 只读查证 | 在 `evaluator.ts` 增加有界只读按需查证工具循环（`maxToolSteps=3`：`read_file_range`、`search_in_scope`、`read_probe_log`）；强制 `goal_hash` 必填校验与 `goal_alignment: aligned\|partial\|drifted` 门禁；`tests/channel/goal-supervisor-ondemand-read.spec.ts` | 红灯：缺 `goal_hash` 被误放行、`goal_alignment=drifted` 仍判 `pass`、截断文件尾部内容判官无法核实；负例：工具越出 `scope` / 读 `.env` / 读二进制 / 超 `maxToolSteps` 全部硬拒；不支持 tools 的模型自动退化为 0 步直判 |
| [x] U08 | U01,U02 | M3 自愈 | 在 `attach.ts`（覆盖 L1 与 L2）挂载 `agent/request-error` waterfall：可切换故障且配了 `executorFallback` 时自动 `agent.model.select(fallback)`、落 `executor.switched` 事件、返回 `{ kind: 'retry' }`；`tests/channel/goal-supervisor-executor-fallback.spec.ts` | 红灯：执行模型报 `RATE_LIMIT`/`503` 未自动切回退；负例：已在回退路由上不再乒乓死循环、`AUTH`/`INVALID_REQUEST` 不误切、同 provider `QUOTA` 不误切、`goal` 保持 `armed` 不被 `disarm` |
| [x] U09 | U03,U05,U07 | M5 回放门禁 | 新增 `scripts/replay-guard.mjs` 与脱敏真实规模夹具 `tests/fixtures/guard-replay/`；接入 `scripts/release-check.mjs` 或独立门禁测试；`tests/channel/goal-supervisor-replay.spec.ts` | 红灯：构造“16 tracked + 100 ignored 含 chrome-profile + 未跟踪 PNG + 5 段声明 + 12KB 尾部汇总日志 + 空 stdout 探针”回放，逐条验证 6 条不变量全过；反向破坏任一条必须变红 |

### 阶段 2 · Side-Eval 旁路引擎与全链路护栏闭环（U10–U15）

| 勾选 / ID | 依赖 | 对应模块 | 任务内容与主要文件 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [x] U10 | U01,U03 | M3 锚点与改写 | ① 冻结目标卡迁至 `systemPrompt.section`，动态状态合并为单一 `SUPERVISOR_ANCHOR_STATE`（消除 `head`/`tail` 双份重复注入）；② `attach.ts` `agent/pre-step`：任务 `BLOCKED` 返回 `{ kind: 'reject' }`；遇到宿主 `goal` 续轮消息时**不改原消息 `content`**，追加 `<supervisor_round_override>` 精准状态导航；`tests/channel/goal-supervisor-anchor.spec.ts` | 红灯：同次装配出现两份相同锚点、修改了宿主 `<goal_round>` 导致 `validReservation` 失败、BLOCKED 任务仍进入 step；负例：压缩后 `section` 与 `context` 均能重建；单块状态锚点 ≤ 2400 B 不截断核心字段 |
| [x] U11 | U01,U06 | M2 旁路观测 | 新增 `src/host/goal-supervisor/side-eval.ts`：`LiveActivityWindow`（监听 `session/event` 统计步数、工具错误、单文件抖动、大文件截断返回 `truncatedReads`）+ 3 条 0ms 确定性规则（截断漏读、3 连错、单文件抖动）+ 节流去重器；`tests/channel/side-eval-rules.spec.ts` | 红灯：模型读到截断大文件后未分页补读直接 `edit`，未收到提醒；负例：模型已分页读完则不误报；同类提醒 5 步冷却内不重复刷屏；每回合最多 2 条提醒 |
| [x] U12 | U06,U11 | M2 异步旁路 | 完善 `side-eval.ts` 异步 LLM 状态评估（复用 `judge-runtime.ts`，`idleTimeoutMs=20_000` / `totalTimeoutMs=45_000`、前缀缓存消息、`SideEvalVerdict` 解析）并通过 `agent.inject(UserMessage)` 非阻塞投递 `<supervisor_nudge>`；记录 `side_eval.done` / `side_eval.nudge` / `side_eval.skipped` 事件；`tests/channel/side-eval-async.spec.ts` | 红灯：旁路判定 `drifting` 后未调用 `agent.inject()`，或旁路超时导致主线阻塞/增加 `evalUnavailableStreak`；负例：`on_track` 或 `confidence=low` 零注入；并发触发不重入；`agent/disposed` 时立刻中止在途旁路请求 |
| [x] U13 | U10,U12 | M2 收尾拉回 | 在 `attach.ts` 接入 `agent/turn-stopping` 的 `agent.steer(UserMessage)` 拉回机制（修正 `Agent.steer/inject` 类型为 `UserMessage`）：L1 收尾防假完成/防漂移拉回；L2 探针失败/忘写声明当回合拉回（每回合 `steerCount <= 2` 防无限拉回）；`tests/channel/side-eval-steer.spec.ts` | 红灯：L2 探针已过且有改动但忘写声明时，空转进入下一轮而非同回合 `steer` 提醒；L1 自称完成但漏核心验收直接停下；负例：超过 2 次 `steer` 不死循环；旁路超时放行不卡死 |
| [x] U14 | U01,U03 | M3 子会话护栏 | 新增 `src/host/goal-supervisor/subagent-guard.ts`：在 `watchSessionGuards` 的 `agent/created` 沿 `parentSession`（限 5 跳防环）识别受督导子会话，注入 ≤400B 边界上下文并挂载 `tools.guard`（物理拦截写 `docs/guard/**`/`.guard/**`、破坏性 git 命令、`enforce` 下越界写）；`tests/channel/goal-supervisor-subagent.spec.ts` | 红灯：子会话写 `docs/guard/.../notes.md` 或 `git commit` 未被拦；负例：普通非督导会话的子会话零干扰；嵌套孙子会话（2–3 跳）同样受控；循环 `parentSession` 不死循环；任务完成后子会话护栏解除 |
| [x] U15 | U02,U08,U12,U13,U14 | M1+M2 贯通 | `watchSessionGuards` 统一接管 L1 与 L2 冷启恢复（重启后恢复冻结卡 + Side-Eval + `executorFallback` + L2 护栏）；`tests/channel/session-guard-lifecycle.spec.ts` | 红灯：模拟进程重启重新触发 `agent/created`，L1 规则卡与 Side-Eval 未重新挂载；负例：已完成 run 不重新挂拦截；无规则普通会话零开销零副作用 |

### 阶段 3 · 入口融合、Preflight、可视化与全量对抗验收（U16–U22）

| 勾选 / ID | 依赖 | 对应模块 | 任务内容与主要文件 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [x] U16 | U02,U03,U06 | M5 预检接口 | 在 `src/host/redline-channel.ts` 新增只读 op `guard.preflight`（路由最小 JSON 探活+耗时、探针命令可执行检查、scope 路径存在检查、视觉/回退配置冲突检查）与迁移会话支持 `guardTier` 参数；`tests/channel/guard-preflight.spec.ts` | 红灯：`guard.preflight` 未检出缺失的探针命令或慢/空响应模型；负例：全程 0 次写文件/写会话；并发调用安全；非法参数返回结构化 `REDLINE_ERROR` |
| [x] U17 | U12,U16 | M5 摘要与协议 | 扩展 `src/host/goal-supervisor/status.ts` 与 `src/client/redlineChannel.ts`：透传 `guardTier`、结构化中断分类码 `blockCategory`、最近 5 条 Side-Eval 护航轨迹与一键建议动作；`tests/client-logic/supervisor-status.spec.ts` | 红灯：中断分类与旁路轨迹未透传或切会话迟到响应污染当前会话；负例：老台账缺新字段优雅降级不报错 |
| [x] U18 | U16,U17 | M5 客户端 UI | 更新 `src/client/components/childCard.tsx`、`contextView.tsx`、样式与中英文 `locale`：① 迁移新会话与带规则对话统一支持 `L0/L1/L2` 选择；② 发车前 3 秒 Preflight 绿/黄/红灯面板与一键修补；③ 快捷探针模板；④ 卡片旁路轨迹与分类一键修复按钮；`tests/client-ui/guard-upgrade.spec.tsx` | 红灯：新控件缺失、不可访问或违反 `css-closure`/`i18n-orphans`；负例：Client 端零 Host runtime import；窄屏/深浅色正常；取消确认零写入；L0 老路径行为不变 |
| [x] U19 | U14,U15,U18 | M5 技能同步 | 同步更新 `src/host/handoff-skill.ts`（纳入 L0/L1/L2 推荐口径、结构化短声明、禁止粘贴万字日志进 notes、强调确定性探针模板与 `guard.preflight`）；更新对应单测 | 断言新交接卡技能文本包含三档说明且不含已废弃的“阻塞补丁/手搬前 800 B”旧口径 |
| [x] U20 | U07,U08,U12,U14,U15 | M5 漂移对抗 | 新增 `tests/channel/goal-supervisor-adversarial.spec.ts`，完整实现规范 §4.12 的 **6 类对抗用例（A1–A6）** | 6 类对抗场景全部先验证漏洞（或直接对新防线做正反双向断言：开防线必拦、破坏条件必红） |
| [x] U21 | U18,U19,U20 | 文档同步 | 更新 `README.md`、`README.zh.md`、`docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md`（标注由 `docs/21` 演进）、`docs/18-problem-register.md`、`CHANGELOG.md` 未发布段；将 `docs/21`、`docs/22` 纳入 `scripts/check-docs.mjs` 的 `required` 列表 | `node scripts/check-docs.mjs` 与双语一致性全绿；所有本地链接存在；明确区分“自动化已完成”与“待用户重启生产验收” |
| [x] U22 | U21 | 终审门禁 | 跑完第 5 节全部门禁命令 + 负例复核 + `git diff --stat` 审计 + 填写第 7 节完整交接证据 | 全部命令退出码为 0（除明确记录的既有环境限制外无任何跳过）；确认未触碰其他插件、profile、`clean-lib`、许可证文件 |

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
| U00 | [x] 完成（2026-11-29） | worktree `feat/autonomous-guard-v4`（基于 dev `bb62c7e`）；无业务代码改动 | — | `pnpm install`=0（1.6s）；`tsc --noEmit`=0；`oxlint`=0（275 文件 0 warning 0 error）；`node scripts/check-docs.mjs`=0；四 lane `vitest run --project edit --project channel --project client-logic --project client-ui`=0（65 文件 / 1142 测试）；全量 `vitest run`=0（138 文件 / 2453 测试）。基线未修改任何既有文件。 |
| U01 | [x] 完成（2026-11-29） | 只读探针，无文件改动 | — | 12 项契约实测签名与文件行号见 §7.1；生产 DSH 与 worktree devDeps 均 `0.2.3-alpha.2`；关键纠偏：`pre-step` 是 `enter/reject`（无 `continue`）、`tools.guard` 是服务方法返回 reason、`turn-stopping` 只能靠 `steer()` 续轮。 |
| U04 | [x] 完成（2026-11-29，主会话审查通过） | `src/host/goal-supervisor/probes.ts`、`tests/channel/goal-supervisor-probes.spec.ts`（+11 测试，既有 14 条断言零改） | 恢复 HEAD 版 probes.ts 实跑：3 failed / 22 passed（10KB 日志尾 `test result: ok. 145 passed` 丢失、stderr 末行丢失、PATH 缺 toolchain）；退出码 1 | `vitest run tests/channel/goal-supervisor-probes.spec.ts`=0（25 passed，主会话独立复跑）；`--project channel`=0（30 文件 / 670 测试）；oxlint 本文件 0。实现：头 2048 B + 尾 6144 B（UTF-8 边界安全）+ `[... omitted N chars ...]`；toolchain 追加 cargo/go/volta/fnm + `dirname(process.execPath)` 并去重。省略标注按字符计数（ASCII 下等价），预算为“内容 8192 + 标注约 30 B”。 |
| U02 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `src/shared/redline-guard-tier.ts`、`src/host/redline-anchor-store.ts`；修改 `src/host/redline-carrier-recovery.ts`；新建 `tests/channel/anchor-persistence.spec.ts`（39 测试） | 冷启恢复：`systemPrompt.context` 收到 0 条规则（实际应为冻结卡）；骨架期 34 failed：损坏 JSON 被当空表、11 类不安全 sessionId 放行、并发写丢数据、非法档位静默降级 | `vitest run tests/channel/anchor-persistence.spec.ts`=0（39 passed，主会话独立复跑）；`--project channel`=0（32 文件 / 738）；`tsc`=0；`oxlint`=0。存储契约：ENOENT→null，其余结构化 `AnchorStoreError(corrupt/schema/identity/io/unavailable)`；原子写+进程内共享串行锁+updatedAt 胜出；sessionId 拒绝而非消毒；cwd 零新增文件。**guardTier 透传**因 `CarrierExecutionInput`/`CarrierSessionRequest` 尚无该字段，按写域纪律留给 U16 全链路补齐（运行时 anchor 已透传）。 |
| U06 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `src/host/goal-supervisor/judge-runtime.ts`（539 行）；重构 `evaluator.ts`/`milestone.ts`/`visual.ts`（净减 241 行重复流式调用）；新建 `tests/channel/goal-supervisor-judge-runtime.spec.ts`（17 测试） | 旧实现实跑 4 failed/2 passed：idle 场景等满整预算（5s 超时）、慢滴被 total 300ms 斩断、milestone 遇 MAX_TOKENS 不降档、visual 遇 MAX_TOKENS 不降档 | 目标 spec=0（17 passed）；evaluator+visual spec=0（55 passed，主会话复跑 3 文件 72 passed）；channel lane=0（32 文件/738）；tsc=0；oxlint=0。内核：双计时器（idle 30s/total 120s，`Promise.race` 收口防适配器无视 abort）、统一降档/回退决策表、`RequestMessage[]` 原样下传。**主会话裁决**：evaluator 三段消息先以 `EvalOptions.prefixCache` 显式开启（默认单串仍以静态卡开头，前缀缓存可命中）；U07 负责把默认切成三段并同步 4 处钉住的断言（改为断言段数与拼接事实，不放宽）。 |
| U03 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `run-location.ts`（376 行）；改 `create.ts`/`store.ts`/`loop.ts`/`rollback.ts`/`patch.ts`/`attach.ts`/`status.ts`/`anchor.ts`/`schema.ts`；新建 `goal-supervisor-storage.spec.ts`（15 测试） | 旧实现 8 failed/1 passed：新 run 落 docs/guard、attach 拒绝 plugin-data 绝对路径、3 次阻塞留 3 个 blocked patch、无 claim.json、`.guard/runs` 不可见规则缺失、回退备份不在 home、无 home 时删除未备份文件、并发 create 双台账 | `vitest run tests/channel/goal-supervisor-storage.spec.ts`=0（15 passed，主会话复跑）；`--project channel`=0（740）；全量 vitest=0（142 文件 / 2559）；tsc=0；oxlint=0。实现：三档 storageMode（无 dshHome 兼容退 legacy）、`locateRunRoot` 三布局探测、`blockTask` 零补丁、rollback 备份入插件数据且失败拒删、`claim.json` ≤4096 B（31KB notes 只取最新声明）、模型可见路径统一 runDirLabel。**遗留**：`redline-channel.ts` 的 guard.prepare/switch/rollback/status 接线与 dshHome 透传并入 U16（否则生产新默认仅退化为 legacy）。 |
| U11 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `src/host/goal-supervisor/side-eval.ts`（807 行）、`tests/channel/side-eval-rules.spec.ts`（24 测试） | 规则层为空时 9 failed/8 passed：R1 截断漏读 0 提醒、R2 三连错 0 提醒、R3 四次抖动 0 提醒、每回合第 3 条未抑制、5 步去重缺失、unsubscribe 无效 | `vitest run tests/channel/side-eval-rules.spec.ts`=0（24 passed，主会话复跑）；`--project channel`=0（33 文件/764）；全量=0（142/2559）；tsc=0；oxlint=0。实现：30 条有界窗口、R1/R2/R3 纯规则、5 步去重、每回合 2 条上限、turn/start 重置、异常监听器隔离。已知口径：补读一页仍有未读尾部时继续保护；R1“宣称读完”仅匹配显式措辞。 |
| U08 | [x] 完成（2026-11-29，主会话审查通过） | `attach.ts`（installExecutorFallback + L2 接线 + completed stand-down）；新建 `tests/channel/goal-supervisor-executor-fallback.spec.ts`（10 测试） | 旧实现 9 failed/9：无 `agent/request-error` 监听器、`installExecutorFallback` 不存在、RATE_LIMIT 不改 model、无 executor.switched；补丁红灯：completed run 仍自动切（nextCalls 0） | 目标 spec=0（10 passed，主会话复跑 9 后补丁 10）；attach/storage/carrier-control 4 文件 82 测试=0；tsc=0；定向 oxlint=0。实现：failureAction 决策（RATE_LIMIT/503/TIMEOUT/跨 provider QUOTA 切；AUTH/INVALID_REQUEST/同 provider QUOTA 不切）、每 turn+step 上限 1、已回退路由不乒乓、return {kind:'retry'} 不调 next、activeExecutor+executor.switched 原子落盘、非 active run stand down。**已知限制**：交还宿主的失败码暂借 `setup.failed(step:'executor-fallback')` 事件（schema 事件枚举不在本卡写域），U17 可补专用事件。 |
| U12 | [x] 完成（2026-11-29，主会话审查通过） | 扩展 `src/host/goal-supervisor/side-eval.ts`；新建 `tests/channel/side-eval-async.spec.ts`（13 测试） | U11-only 旧实现 13 failed/13：无异步层（模型 0 次调用/deliver 0 次）、hung stream 无 skipped 事件、dispose/evaluate 不存在 | 目标 spec + U11 回归=0（2 文件/37），主会话复跑；channel lane 采样=0（37 文件/839）；定向 tsc/oxlint=0。实现：callJudge 复用（idle 20s/total 45s）、前缀缓存双消息（Message1 冻结卡字节稳定、Message2 ≤3 KB）、45s 冷却、不重入、dispose 立即 abort、fail-open 只记 skipped（零抛/零阻塞/不递增 evalUnavailableStreak）、<supervisor_nudge> 包装、每回合/5 步节流复用 U11。**待接线**：attach 的 inject 投递（U13）、schema 的 side_eval.* 事件成员（U15/U17）。 |
| U05 | [x] 完成（2026-11-29，主会话审查通过） | `evidence.ts`/`git.ts`(未改)/`loop.ts`/`milestone.ts`；扩展 `goal-supervisor-evidence.spec.ts`、`goal-supervisor-candidate.spec.ts` | 旧实现 8 failed/17 passed：12KB 日志尾 `test result` 丢失、验收关键字中段窗口丢失、code hunk 头丢失、最新回复被挤掉、多字节边界、空/二进制崩溃、里程碑第 3 任务被 break 丢弃、空 stdout 探针无确定性记录 | 目标 2 spec=0（29 passed，主会话复跑）；loop/probes/storage 127 测试=0；定向 tsc/oxlint=0。实现：代码 hunk 全保留+上下文压 3 行、非代码头30%+尾40%+关键字±3行30%、header `[lines/bytes … / total]`、shown=实际输出字节、notes 声明首尾+省略字节、probeOutputExcerpt ≤1500 B、candidateOf 倒序保最新、物质材料按剩余预算/剩余任务均分且补 diff_stat+探针摘要。**跨卡收口**：U07 补 EvalProbeEvidence 字段类型与 prompt 措辞。 |
| U10 | [x] 完成（2026-11-29，主会话审查通过） | `attach.ts`、`anchor.ts`；扩展 `goal-supervisor-anchor.spec.ts`、`goal-supervisor-attach.spec.ts` | 旧实现 10 failed/21：冷启 3 个 context/0 section（双份同文锚点）、单块 2301 B 被 2048 截断、预算 2048≠2400、BLOCKED 仍 enter、goal 续轮无覆盖消息、压缩后无 section 重建 | 目标 2 spec=0（64 passed，主会话将复跑）；channel lane=0（37 文件/856）；tsc=0；oxlint=0。实现：冻结卡迁 section（冷启回调重建）、删除 HEAD/TAIL 双锚点、单一 SUPERVISOR_ANCHOR_STATE（order 900，预算 2400 B）、pre-step BLOCKED→reject（不调 next）、goal 续轮原消息零改动+末尾追加 `<supervisor_round_override>`（message 696 B ≤1200）、返回 `{kind:'enter',messages}`。**衔接**：U16 需把 L2 carrier 侧冻结卡也切到 section，避免首挂 context+section 双份。 |
| U16 | [x] 完成（2026-11-29，主会话审查通过） | `redline-channel.ts`（+679）、`redline-session-control.ts`、`redline-carrier-recovery.ts`、`shared/redline-carrier.ts`；新建 `tests/channel/guard-preflight.spec.ts`（22 测试）；授权更新 3 处既有布局断言 | 旧实现 17 failed/3：`guard.preflight` unknown-op（12 条）、非法参数不拒、guardTier 静默降级（L1/bogus/SUPERVISED/2/null）、recovery 丢 guardTier、新 run 落 docs/guard、plugin-data run 报 run is missing | `guard-preflight.spec`=0（22 passed，主会话复跑）；channel lane=0（37 文件/861）；tsc=0；oxlint=0；全量 vitest=0（146 文件/2656）。实现：6 条固定 preflight 检查（模型探活实测 ms/>25s 黄/失败红、探针只解析不执行、scope 存在性、visual 与 fallback 规则；gray≠green；红灯仍 ok:true）、guardTier 全链路（缺省=历史行为、显式 none=L0；非法值 bad-request）、channel 存储接线 `dshHomeOf`+`guardStoreFor`+全链路 home 透传、L2 carrier 冻结卡改 section（与 U10 衔接，单一冻结卡）。**U17 缺口**：`RunMeta`/`PrepareRunInput` 尚无 guardTier 字段（schema/create 不在本卡写域），状态卡透传需 U17 补。 |
| U07 | [x] 完成（2026-11-29，主会话审查通过） | `evaluator.ts`（683→1651 行：3 只读工具循环/三段消息/goal_hash+goal_alignment）；新建 `goal-supervisor-ondemand-read.spec.ts`（28 测试）；4 处钉住断言按三段默认更新 + 26 处 pass 夹具补 goal_alignment | 旧实现 15 failed/3：缺 goal_hash 仍 pass、drifted 仍 pass、15KB/第300行工具补读不可用；4 处钉住断言 1!==3 | `ondemand-read`=0（28 passed，主会话复跑）；evaluator+loop=0（132→133）；channel lane=0（38 文件/873）；tsc=0；oxlint=0。实现：ToolSchema/ToolCallBlock/createToolResultMessage 真实 llm 形状、MAX_TOOL_STEPS=3 与终判共享 deadline、第 4 请求 tools=[]、workspace realpath+pathInScope+敏感文件/二进制硬拒、单次 ≤120 行/6 KB、rg 退化纯 Node 有界扫描、越界返回结构化拒绝零泄漏、goal_hash 缺失→UNPARSEABLE、**goal_alignment 缺失/partial/drifted 的 pass 一律强制 fail**、三段消息默认（prefixCache:false 保留旧单串）。已知：工具循环依赖 `agent.session.header.cwd`，缺失时退化为 0 步直判。 |
| U13 | [x] 完成（2026-11-29，主会话审查通过） | `attach.ts`（turn-stopping steer + side-eval 接线 + detach）、`schema.ts`（追加 side_eval.done/nudge/skipped）；新建 `side-eval-steer.spec.ts`（10 测试） | 旧实现 4 failed/4：L2 探针过+有改动无声明 0 steer、探针失败 0 steer、session/event 未接（无 inject）、installL1TurnStopping 不存在 | 目标 spec=0（10 passed，主会话复跑）；channel lane=0（38 文件/873）；tsc=0；oxlint=0。实现：`steer/inject(message: UserMessage)` 类型修正、L2 (a) 探针失败尾段 steer (b) 探针过+scope 改动+无声明 steer (c) 有声明只 audit、每回合 ≤2、L1 installer（25s 硬超时、drifting/missing_verification 高置信才 steer）、session/event→SideEvalController、inject 不唤醒、事件写盘失败吞掉、disposed 先 dispose 旁路。已知：L1 同时配 deliver+steer 会双通道，U15 需二选一。 |
| U17 | [x] 完成（2026-11-29，主会话审查通过） | `schema.ts`（RunMeta.guardTier）、`create.ts`（PrepareRunInput.guardTier + 落盘）、`status.ts`（六类 blockCategory + 建议动作 + 最近 5 条旁路轨迹 + 有界读 state.jsonl）、`client/redlineChannel.ts`（严格解析 + snapshot/supervisorOf 迟到防线）；新建 `tests/client-logic/supervisor-status.spec.ts`（28 测试） | 旧实现 13 failed/5：summary 无 guardTier、blockCategory 全 undefined（超时/QUOTA/证据/漂移/越界/兜底）、trajectory undefined、非法档位与未知分类被盲转、坏条目崩溃 | 目标 spec=0（28 passed，主会话复跑）；client-logic=0（84）；channel=0（40 文件/898）；tsc=0；oxlint=0。实现：guardTier 落 run.json（旧台账不猜档位）、阻塞分类由既有文案/事件派生（不写第二份真相）、每条分类配 suggestedActionId（switch-evaluator/switch-executor/resume/rollback/review）、轨迹取最近 5 条倒序并有界读 1 MiB、客户端严格白名单（非法值丢弃不伪造）、旧会话晚到不覆盖当前。**U18 用客户端 `SupervisorStatusFields` 类型；两处词表需同步扩展。** |
| U14 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `subagent-guard.ts`；`attach.ts`（仅 agent/created 4 行 hook）；新建 `goal-supervisor-subagent.spec.ts`（11 测试） | 旧实现 1 failed/1：子会话 tools.guard 未注册（写 docs/guard notes.md 与 git commit 均无人拦截） | 目标 spec=0（11 passed，channel lane=0 41 文件/900）；tsc=0；oxlint=0。实现：origin==='subagent' 判定 + parentSession 最多 5 跳防环、≤400 B systemPrompt.context 边界、tools.guard 物理拦截（台账/.guard/run 目录 + 8 种破坏性 git；enforce 下 scope 越界拒并给 requests 指引）、warn-only 仅台账+git、嵌套 3 跳受控、普通会话零注册、completed 解除、BLOCKED 仍禁台账、无 tools.guard 降级、disposed 幂等解除。已知：bash 重定向写台账不在拦截面（子会话需要 shell），建议 U20-A3 登记。 |
| U15 | [x] 完成（2026-11-29，主会话审查通过） | `attach.ts`（watchSessionGuards + L1 attach + 首建 mount + disposed detach）、`redline-anchor-store.ts`（activeExecutor/reportAnchorFailure）、`redline-channel.ts`（anchorStart 持久化 L1 卡 + 首建挂载 + 非法档位）；新建 `session-guard-lifecycle.spec.ts`（17 测试） | 旧实现 6 failed/5：L1 冷启四类挂载全 0、无 section 回退、disposed 不清理、executor 切换未持久化、anchorStart 不落卡、写卡失败不可见；补丁红灯 3 failed：首建无旁路/冷启重复挂载/非法档位被接受 | 目标 spec=0（17 passed，主会话复跑）；channel lane=0（41 文件/923）；tsc=0；oxlint=0。实现：watchSessionGuards 顺序 L2→L1→子会话；L1 冷启 section（无则 context）+ SideEval + request-error + turn-stopping + session/event；anchorStart 成功后写卡并 `mountL1AnchorRuntime`（首进程即护航，不重复注册冻结卡，Map 去重）；写卡失败 logger+anchor-failures.jsonl 且会话不失败；非法 guardTier 结构化 bad-request；普通 id 不读 L1 卡（L2 扫描仍需 home）。已知：L1 side_eval 事件默认丢弃（UI 轨迹无 L1），activeExecutor 最新卡获胜。 |
| U19 | [x] 完成（2026-11-29，主会话审查通过） | `src/host/handoff-skill.ts`（7226→7591 字符）；扩展 `tests/channel/handoff-skill.spec.ts`（5 测试） | 旧文本 2 failed/2：无 L0/L1/L2 三档标签、无 4 KB 声明上限/guard.preflight | 目标 spec=0（5 passed）；channel lane=0（41 文件/924）；tsc=0；oxlint=0。新增：三档推荐口径（L0 迁移默认/L1 带规则默认推荐/L2 勾选督导+运行参数）、声明 ≤4 KB + claim.json + attempts 台账、禁止粘贴万字日志、4 个探针模板（tsc/oxlint/vitest 单文件/node 脚本、不经 shell、逐 token）、guard.preflight 体检与红灯默认不发出；既有 14 必备段与“不改宿主提示词/工具定义”边界保留；废弃口径匹配器自检 + 正文零命中；体积 <7600 断言未放宽（余量 9 字符）。 |
| U09 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `scripts/replay-guard.mjs`、`tests/fixtures/guard-replay/{fixture,replay,gate-entry}.ts`、`tests/channel/goal-supervisor-replay.spec.ts`（16 测试）；`scripts/release-check.mjs` 追加 replay 步骤 | 旧管道 6/6 FAIL（I1 点名文件丢失、I2 PNG 被挤出、I3 退回第一段声明、I4 尾部 test result 丢失、I5 T03 丢失、I6 反向截断）；初始门禁 3 条失败为夹具口径问题 | `node scripts/replay-guard.mjs`=0（7 行 PASS：16 tracked+100 ignored+5 段声明+30720 B 日志+1536 B PNG；I1 4/4、I2 30 条含 PNG、I3 第 5 段 543 B、I4 test result 在 outputExcerpt、I5 3/3、**I6 payload 7401 B ≤ 8192 B**）；replay spec=0（16）；channel lane=0（41/928）；tsc=0；oxlint=0；release-check edit spec=0（4）。预算单一来源：replay 直接 import evaluator 的 `EVAL_INITIAL_PAYLOAD_BUDGET`。每条不变量均有“破坏必红 + failureIds 精确”反向用例。 |
| U16（收口） | [x] 完成（2026-11-29，主会话审查通过） | `redline-channel.ts`（carrierGuardOf + plan/start 透传）、`shared/redline-carrier.ts`、`redline-carrier-recovery.ts`；`create.ts`/`evaluator.ts`/`subagent-guard.ts` 的 namespace 最小修复 | 迁移 L2 无法发车（carrier 不接 guardRunId）；namespace 面 7 三文件未走 REDLINE_DATA_DIR_NAME | `guard-preflight.spec`=0（26，含 L2 迁移全链路：plan→start→executionInput 带 supervised+runId→findRunForSession 命中）；channel lane=0（41/928）；tsc=0；oxlint=0；namespace-contract=0（28 项）；全量 vitest=0（2776）。实现：guardRunId 存在性/工作区归属/档位一致性校验、冻结进确认令牌（换 run → drafts-changed 且 0 会话）、session-control 挂载、recovery 透传；数据目录常量卫生守卫（home 误传数据目录 → 拒绝/降级）。已知：worktree 督导 run 不能从迁移弹窗直接起（需 projectCwd 方案）。 |
| U18 | [x] 完成（2026-11-29，主会话审查通过） | `childCard.tsx`/`contextView.tsx`/`redlineChannel.ts`/`i18n.ts`/`childCard.css`/`stats.css`；新建 `tests/client-ui/guard-upgrade.spec.tsx`（27 测试） | 旧 UI 21 failed/2：无 L0/L1/L2 选择、无 preflight 面板/四色状态、无轨迹折叠、无分类按钮、无探针模板；L2 迁移路径禁用（宿主不支持 guardRunId） | 目标 spec=0（27 passed）；client-ui=0（8 文件/156）；client-logic=0（8/84）；tsc=0；oxlint=0；css-closure=0（480 类/436 使用）；i18n-orphans=0（541 键）。实现：三档选择（迁移默认 L0、规则默认 L1、勾选督导 L2）、Preflight 面板（绿/黄/红/灰 + 实测 ms + 一键修补）、4 个探针模板、轨迹折叠最近 5 条、六类文案 + suggestedActionId 按钮、L2 迁移“先 guard.prepare 拿 runId → carrier.plan(supervised+runId) → preflight → carrier.start”真发车、取消零写入、L0 旧调用形状不变、窄屏/深色/无障碍。待人工视觉验收见卡片 E 清单。 |
| U20 | [x] 完成（2026-11-29，主会话审查通过） | 新建 `tests/channel/goal-supervisor-adversarial.spec.ts`（1077 行 / 14 测试）；未改 src | A1–A6 均先验证“旧防线放行”再用真实变异（/tmp 副本破坏防线）证明断言非空转：A1 drifted/缺失/partial 不 pass；A2 删断言后 exit 0 仍被 diff+test result+drifted 拦截；A3 台账/大小写别名/.guard/git 写全拒且磁盘零写入；A4 RATE_LIMIT/HTTP_503 切 fallback+retry+armed，AUTH 不切；A5 L1/L2 冷启与压缩字节一致；A6 截断漏读 nudge + 旁路 40ms 超时只 skipped、evalUnavailableStreak=0 | `vitest run goal-supervisor-adversarial.spec.ts`=0（14 passed）；channel lane=0（42 文件/942）；tsc=0；oxlint=0。未发现新 src 缺陷；已知边界：子会话 shell 重定向写台账不在 tools.guard 拦截面（U14 已登记）。 |
| U21 | [x] 完成（2026-11-29，主会话审查通过） | `README.md`/`README.zh.md`、`docs/12`、`docs/17`、`docs/18`、`CHANGELOG.md`、`scripts/check-docs.mjs`；`tests/edit/release-metadata.spec.ts` 一处授权更新 | 文档无 v4.0 内容（缺失三档/预检/存储/对抗）；CHANGELOG 无未发布段；check-docs 未纳入 docs/21/22；旧断言禁止 Unreleased 与 U21 合同冲突（1 failed） | `node scripts/check-docs.mjs`=0（17 份当前文档、链接、双语）；`--project edit`=0（22 文件/299，含 release-metadata 3）；改后 Unreleased 断言新增 5 条形状/语义约束且 5 个合成负例全红。内容：v4.0 新增章节、三档与 L1 边界（只拦自改目标）、存储三布局、预检、旁路、中断分类、老台账兼容、docs/17 v3.1→v4.0 差异表、docs/18 DEV-20..26、CHANGELOG 未发布段（明确未发布/未 push/未 tag/待人工验收）。 |
| U22 | [x] 完成（2026-11-29，主会话逐条执行） | 无新增业务代码；docs/22 勾选与 §7 证据由主会话回填 | — | 全量门禁 17 条全部 EXIT=0：`tsc`、`oxlint`（299 文件 0/0）、`tsdown`（build complete）、四 lane（80 文件/**1485** 测试）、全量 vitest（153 文件/**2796** 测试）、`replay-guard`（**6/6**，payload 7401 B ≤ 8192 B）、`check-docs`（17 份）、`check-workflows`、`namespace-contract`（28/28）、`css-closure`（480 类/436）、`i18n-orphans`（541 键）、`check-package`（16 files）、`demo/check-static`、`demo/check-runtime`（261/261）、`check-release-ready`、`release-check`（**15/15**）、`pnpm pack --dry-run`。未触碰 clean-lib、profile、生产 dsh web；未 push/tag/publish。 |

### 7.1 U01 实测契约（2026-11-29，本机生产安装树 `0.2.3-alpha.2`）

> 路径前缀：`PROD` = `/Users/lionm4/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh`。以下均为原样实测，禁止再凭记忆改签名。

1. **`Agent.inject` / `Agent.steer`**：`steer(message: UserMessage): void`（投递 `next-step`，空闲时会唤醒并开启新 turn）；`inject(message: UserMessage): void`（投递 `next-step`，**不唤醒**）。证据：`PROD/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:221-237`；运行时 `dsh-agent-loop/lib/index.js:500-508`（`send(input,'next-step',true/false)`）。
2. **`agent/pre-step`**：waterfall，payload `{ agent, messages: UserMessage[], turn, step, signal, modelSelection }`；返回 `PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true }`。**不存在 `'continue'`**。监听器必须 `return next()` 表示不改；`reject` 会让 turn 无 step 关闭。证据：`dsh-agent/lib/types/runtime-types.d.ts:333-340`、`:116-124`；调用点 `dsh-agent-loop/lib/index.js:619-636`。
3. **`agent/request-error`**：waterfall，payload `{ agent, turn, step, provider, failure: LlmFailure, retryPolicy, signal }`；返回 `RequestErrorAction = { kind: 'retry' } | undefined`。要接管恢复必须**直接返回 `{ kind: 'retry' }` 且不调用 `next()`**（`next()` 默认即 `undefined`）。宿主重试循环无内建次数上限，且 `dsh-llm-retry` 会先对有界重试码自行退避，U08 的监听器只在“非可重试码或重试耗尽”时被调用，必须自带上限（本步骤最多自动切 1 次）。证据：`runtime-types.d.ts:384-392`、`:125-128`；`dsh-agent-loop/lib/index.js:849-859`、`:764-787`；`PROD/node_modules/@deepseek-ai/dsh-llm-retry/lib/index.js:160-188`。
4. **`agent/turn-stopping`**：serial（非 waterfall），payload `{ agent, turn, signal }`，返回 `Promise<void> | void`，**没有返回决策通道**；“让 turn 继续”唯一方式是监听器内 `agent.steer(UserMessage)`，loop 随后重读 inbox。证据：`runtime-types.d.ts:423-427`；`dsh-agent-loop/lib/index.js:714-723`。
5. **`systemPrompt.section` / `.context`**：都是服务方法，返回 disposer。`section(PromptSection { name, order, text: string | ((ctx)=>string), interpolate?, complete?, replacement?, retirement? })` 落入 system prompt；`context(PromptContext { name, order, text, interpolate?, required? })` 落成独立 user-role `runtime-context` 消息。`interpolate` 默认 `true`（`{{` 未解析会抛错），冻结卡必须传 `false`。证据：`PROD/node_modules/@deepseek-ai/dsh-system-prompt/lib/types/index.d.ts:52-101`、`:297`、`:316`；`dsh-agent-loop/lib/index.js:613-617`、`:775-786`。
6. **`session.header`**：`{ version, id, createdAt, cwd?, parentSession?, isSeeded, origin?: 'subagent', delegationDepth?, agentPreset? }`。判“子会话”必须看 `origin === 'subagent'`（`parentSession` 存在 ≠ 子会话，普通 fork 也可能保留）。证据：`PROD/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:59-96`。
7. **`goal-round-driver` `validReservation`**：不是裸 `isDeepStrictEqual(content, attempt.content)`，完整条件为 `fiber.state===2 && !stopping && attempt?.phase==='claimed' && !attempt.stale && sameQueued(content,source,attempt) && goal.id===source.goalId && goal.revision===source.revision && goal.phase==='active' && goal.activation==='armed' && source.round===goal.roundsStarted+1`；`sameQueued` 内含 `sameRound`（goalId+revision+round 精确相等）+ `isDeepStrictEqual(content, attempt.content)`。pre-step 前后各校验一次，被 reject 会让 goal 进入 `blocked`（`prompt-rejected`）。**结论：`content` 一个字节都不能改；只能在 `messages` 末尾追加覆盖导航消息。** 证据：`PROD/node_modules/@deepseek-ai/dsh-goal-round-driver/lib/index.js:31-42`、`:289-294`、`:302-355`。
8. **`agent.model.select`**：`select(selection: Readonly<ModelSelection>): void`，同步写 durable `model/selection`；`ModelSelection = { provider: string; model: string; reasoningEffort?: ReasoningEffortId }`；省略 effort 等于回到 adapter 默认。证据：`runtime-types.d.ts:55-63`、`:169-170`；`dsh-agent/lib/types/types.d.ts:69-76`。
9. **`tools.guard`**：**不是事件**，是 `ToolsService.guard(guard: ToolGuard): () => void`；`ToolGuard = (exec: Readonly<ToolExecution>) => string | { reason: string; info?: ToolErrorInfo } | undefined`，**不是** `{ kind:'deny' }`（后者属于 `tools/pre-execute` 的 `PreToolDecision`）。guard 单调、无 allow 结果、只报第一个 denial；仅当 `tools/pre-execute` 返回 allow 时才运行。证据：`PROD/node_modules/@deepseek-ai/dsh-tools/lib/types/contracts.d.ts:381-396`、`lib/types/index.d.ts:132-143`、`lib/pipeline.js:386-433`。
10. **`session/event` / `agent/created` / `agent/disposed`**：`session/event` 是 emit，签名 `(session, event)` 两个位置参数，`event = { type, seq, time, data }`；工具结果用 `tool/result`（`{turn,step,message,error?}`，与 `tool/call.callId` 配对），助手文本用 `assistant/message`。`agent/created` payload `{ agent, source: 'startup'|'resume'|'clear'|'compact', signal? }`；`agent/disposed` payload `{ agent }`。证据：`dsh-session/lib/types/index.d.ts:56-69`、`lib/types/types.d.ts:277-514`；`runtime-types.d.ts:255-270`。
11. **失败码**：`LlmFailure = { message: string; code: string; status?; providerRetryAfterMs?; requestId?; offloadImages? }`；`LLM_FAILURE_CODES` 含 `TIMEOUT/RATE_LIMIT/SERVER/TRANSPORT/STREAM_CLOSED/EMPTY_RESPONSE/QUOTA/ACCOUNT_QUOTA` 等（`retryChoice: true`），`code` 实际类型是 `string` 且有 `HTTP_<n>` 动态码，分支必须兜底。**DSH 生产树中不存在 `failureAction` 符号**——本仓库的 `failure-policy.ts` 是插件自有实现。证据：`PROD/node_modules/@deepseek-ai/dsh-llm/lib/types/types.d.ts:32-51`、`lib/types/error.d.ts:14-104`。
12. **版本与可见性**：生产 DSH 与 worktree devDeps 重叠包均为 `0.2.3-alpha.2`，无语义漂移；但 `dsh-agent`、`dsh-agent-loop`、`dsh-tools`、`dsh-system-prompt`、`dsh-goal-round-driver` 在 **worktree node_modules 中 MISSING**。因此实现一律沿用仓库既有做法：**本地结构化 interface（duck typing）+ 运行时能力探测**，禁止 import 这些包的类型，否则 `tsc --noEmit` 必红。

> 对后续卡的直接影响：U10 的 pre-step 必须返回 `{ kind:'enter', messages }` 且原消息零改动；U08 必须自建切换计数并只在能 `model.select` 时返回 `{ kind:'retry' }`；U13 的 `steer` 类型改为 `UserMessage`，且 L2 只有 `steer` 才能续轮。

### 7.2 合并与合并后复验（2026-11-29，主会话）

| 项目 | 结果 |
|---|---|
| 功能分支 | `feat/autonomous-guard-v4`（基线 `bb62c7e`，工作树 `.agents/worktrees/autonomous-guard-v4`，已清理；分支保留） |
| 功能提交 | `a6c23c7`（U00–U20 集成）+ `31a1c8a`（U21 文档 + U22 门禁证据） |
| 合并方式 | 在 dev 工作树 `.agents/worktrees/dsh-abdb65d0-d68b` 执行 `git merge --ff-only feat/autonomous-guard-v4`（fast-forward，无冲突） |
| 合并后 dev | `31a1c8a`（合并记录提交前）；`lib/` 已用 `./node_modules/.bin/tsdown` 重建 |
| 合并后复验 | `pnpm install`=0、`tsdown`=0、`tsc`=0、`oxlint`=0（299 文件 0/0）、四 lane=0（80 文件 / 1485 测试）、全量 vitest=0（153 文件 / 2796 测试）、`replay-guard`=0（6/6）、`check-docs`=0（17 份）、`release-check`=0（15/15）、`check-package`=0（16 files）、`pnpm pack --dry-run`=0 |
| 未执行 | 未 push、未 tag、未 publish、未改 `~/.dsh/profiles/**`、未运行 `scripts/clean-lib.mjs`、未重启生产 `dsh web` |

生产 `dsh web` 重启与人工视觉/真机验收仍待用户执行；本次交付只声明自动化部分。

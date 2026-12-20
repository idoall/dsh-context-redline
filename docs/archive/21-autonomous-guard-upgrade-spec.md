> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# 自主长线护航与 Side-Eval 系统升级规范（v4.0 冻结设计合同）

> 文档定位：**系统架构与产品行为规范（设计合同）**。目标仓库为 `dsh-context-redline`（`dev` 工作线，基线提交 `b2c11f1`）。
> 配套执行手册见 [实施清单与 TDD 验收手册](<22-autonomous-guard-upgrade-execution.md>)；既有平台边界与缺陷档案见 [AGENTS.md](<../AGENTS.md>)、[上下文迁移](<13-context-migration.md>)、[注入边界](<14-system-prompt-and-injection.md>)、[承载生命周期](<15-carrier-lifecycle.md>)、[长任务督导 v3.1](<17-goal-supervisor-design.md>)、[跨版本问题档案](<18-problem-register.md>)。

---

## 1. 升级背景与终极目标

### 1.1 为什么必须做这次系统性升级

基于 `2026-11-25` 至 `2026-11-28` 磁盘上 8 个真实督导运行、8 次任务级阻塞（累计 9.9 小时人工等待）与 `DEV-08`–`DEV-19` 的复盘，旧架构（v3.1）存在四个结构性矛盾：

1. **过程失声、终点死刑**：主线执行数十步期间插件完全沉默；回合结束时才用同步阻塞的 60s 远程 LLM 判官做唯一闸门。结果 8 次中断里 0 次是执行模型跑偏，5 次是判官基础设施故障、2 次是证据被裁后误判打转、1 次是空转闸门。
2. **文件暴增 + 读端静默丢内容**：旧督导在用户仓库 `docs/guard/` 下每次建 24–61 个文件、单份 `notes.md` 涨至 31 KB、每次超时阻塞重复抓取 430 KB 二进制补丁；同时插件 6 处读取逻辑只截前缀、探针正文不喂判官，判官因看不到窗口外内容而判 `insufficient`，反过来逼着主会话复制出更多重复小文档。
3. **护栏在委派与重启处断层**：子会话完全不受工具守卫约束；普通带规则会话重启后丢失 `runtimeAnchor`；`executorFallback` 仅有配置无自动切换；宿主 `<goal_round>` 模板与插件 `checkTool` 互相矛盾。
4. **验证靠生产真机试错**：单元测试全用秒回假流和 3 条合成夹具，没有真实台账回放门禁，也没有漂移对抗测试。

### 1.2 升级终极目标（北极星判据）

升级完成后，用户通过 `dsh-context-redline` **新建带规则对话**或**迁移上下文开启新对话**时，必须可验证地达到：

1. **全程免人工干预一跑到底**：基础设施抖动（限流/超时/断流）、证据定位、过程轻度跑偏、漏跑验证、忘记写完成声明、进程重启恢复——全部由插件自愈或动态拉回；**运行中不需要用户点“继续运行”或点“回退”**，仅在 4 条明确的人类决策红线触发时才停下。
2. **比单个普通会话窗口做得更好**：目标更准（零漂移、零缩水）、完成度更高（确定性探针 + 按需查证闭环）、边界更清晰（主+子会话全链路硬护栏）、上下文更干净（零重复锚点膨胀、零仓库垃圾文档）。
3. **与 `dim` / DSH Side-Eval 同级能力**：完全基于 DSH 官方公共服务实现**非阻塞旁路状态评估（Side-Eval）+ 动态分级提醒主线（`inject` / `steer` / 续轮导航改写）**，不修改宿主代码，不绕过权限与沙箱。

---

## 2. 职责边界：能做什么 / 不能做什么（防漂移总纲）

任何参与实施或运行的模型（包括 DeepSeek 执行者）必须严格遵守以下六方职责边界，**禁止越界、禁止合并职责、禁止用口头声明替代确定性事实**。

### 2.1 六方职责与权限矩阵

| 角色 | 明确可以做（Can-Do） | 严格禁止做（Cannot-Do） | 权威边界 |
|---|---|---|---|
| **1. 插件宿主（Host & Store）** | 持久化规则与状态台账；注入锚点与系统段；执行确定性探针；硬拦越界/危险工具调用；在 `agent/request-error` 自动切 `executorFallback`；在回退前写插件内防丢备份；维护检查点 commit/tag（仅 L2）。 | 禁止改写来源会话日志；禁止在 L1 档位或非必要时往用户仓库写文件；禁止在 `blockTask` 时生成 `blocked-*.patch`；禁止自动重启生产 `dsh web`、自动 `git push` 或修改 DSH profile；禁止修改宿主系统提示词与工具定义归属。 | 唯一机器状态源（`tasks.json` / 规则索引），拥有工具硬拦截权与检查点权。 |
| **2. 旁路评估引擎（Side-Eval）** | 监听 `session/event` 观察步骤/写路径/工具错误/大文件截断返回；后台异步调用快模型做过程状态判定；通过 `agent.inject()` 发送短小可操作的 `<supervisor_nudge>`；在 `agent/turn-stopping` 用 `agent.steer()` 拉回明显漏项或未写声明的主线。 | **禁止阻塞主线正常工具步**；**禁止因自身超时/报错阻断或暂停 run**（故障必降级跳过）；禁止给主线写入长篇说教或超过节流阈值的刷屏消息；禁止自行修改代码、运行写命令或标记任务 `DONE`。 | 过程导航员，只有“提醒/拉回”权，**无“签收通过”权、无“一票停机”权**。 |
| **3. 硬闸门（Probes + Judge + Reviewer + Witness）** | 探针由插件在脱敏禁网环境中运行并返回三态（`pass`/`fail`/`unknown`）；终审评估器在 `tools` 受限前提下使用 3 个有界只读查证工具核验 scope 内文件与探针日志；强制校验 `goal_hash` 与 `goal_alignment`；视觉取证仅在 `visual.enabled=true` 时提供只读观察事实。 | 禁止看到主会话完整对话历史（防叙事洗脑）；禁止把 `unknown` 当 `pass`；禁止缺少 `goal_hash` 时放行；禁止未启用 `visual.enabled` 时索要 `visual_witness`；禁止在未做只读查证前仅凭截断前缀误判文件缺失；禁止越出当前任务 `scope` 读取敏感文件。 | 终审把关人：探针未过必不 `pass`；`goal_alignment=drifted` 必不 `pass`。 |
| **4. 主会话模型（Orchestrator）** | 阅读冻结目标卡、动态状态块与旁路提醒；拆解与派发子会话；审查子会话产出与实测证据；在 L2 模式下亲自写入简短结构化完成声明并结束回合；遇到 4 条人类停止红线时如实记录并停下。 | L2 严格模式下禁止直接写业务代码、禁止执行任何 shell 命令；禁止代改目标或缩水验收；禁止调用 `create_goal`、`update_goal(complete/edit/pause/blocked)`；禁止把几万字日志粘贴进 `notes.md`；禁止编造时间戳、路径、测试计数或跳过失败项。 | 编排与审查者，对任务质量负责，不直接充当施工队。 |
| **5. 子会话模型（Worker）** | 在当前任务 `scope` 内读写代码、执行构建与测试、生成业务产物与真实命令输出；收到工具守卫拦截或分页补读提醒时立刻按边界修正。 | 禁止写入任何运行台账目录（`docs/guard/**` 或 `.guard/**`）；禁止代写 `## 完成声明`；禁止在 L2 严格模式下修改当前任务 `scope` 外的文件；禁止私自执行 `git commit`、`git push`、`git tag`、`git reset --hard`。 | 有界施工者，受插件物理工具守卫约束，不再仅靠 prompt 自觉。 |
| **6. 人类操作者（Human）** | 在发车前通过确认对话框与 Preflight 面板核对目标/验收/纪律/模型/探针；仅在 4 条真实决策红线（目标变更、前提破裂、不可逆外部副作用、安全合规冲突）出现时介入；执行生产重启、push、发布。 | 正常执行过程中**不需要**人工盯着点“继续运行”、不需要人工“回退”救火、不需要手工把证据搬到文件前 800 字节。 | 最终授权者与目标所有者。 |

### 2.2 不可动摇的既有仓库红线（来自 [AGENTS.md](<../AGENTS.md>)）

本升级严禁破坏以下既有契约（每条均须纳入回归测试）：

1. 来源会话日志只追加、永不改写/删除；迁移编辑与裁剪决定只存插件数据目录。
2. 编辑器预填使用完整 durable 文本，绝不用 80 字预览；读取会话一律走 `sessionQuery`。
3. 确认对话框冻结最终字节、来源指纹、草稿/诊断版本与模型配置；确认后不可漂移。
4. Raw `agent.followup` 不去重，固定 ID、持久台账、精确字节比对、冷读重试与会话锁保持不变。
5. 恢复三态语义（exists / absent / unknown）不变，仅确定 absent 才受控重试。
6. Client 端不得 runtime import Host/Node 模块；所有新增 CSS/i18n/namespace 必须通过既有闭合脚本。
7. 绝不运行 `scripts/clean-lib.mjs`；绝不自动重启生产 `dsh web`；绝不未经授权 `commit`/`push`/`tag`/`publish`。

---

## 3. 架构全景（5 大支柱 + 4 项治本方案去重融合）

为彻底消除重复建设，将前期讨论的「5 大系统支柱」「4 项文档/读取治本方案」与「取消阻塞补丁」去重合并为 **5 个正交核心模块（M1–M5）**。每一项需求只归属一个模块、一套接口、一份测试。

```mermaid
flowchart TD
    UI["M5 · 统一创建入口 + 3秒 Preflight + 状态卡"] -->|"L0 / L1 / L2 配置"| Store["M1 · 三档护栏与机人分离存储"]
    Store -->|"冻结卡 section + 单一精简动态锚点"| Loop["DSH AgentLoop (原生主线)"]
    Loop -->|"session/event 异步观测"| Side["M2 · Side-Eval 旁路引擎"]
    Side -->|"轻偏离/打转/漏读大文件: agent.inject()"| Loop
    Side -->|"回合将停漏验收/忘声明: agent.steer()"| Loop
    Loop -->|"agent/pre-step: 改写 goal_round"| Guard["M3 · 全链路硬护栏与自愈"]
    Loop -->|"tools.guard: 主+子会话物理拦截"| Guard
    Loop -->|"agent/request-error: 自动切 executorFallback"| Guard
    Loop -->|"L2 完成声明 / 必选探针"| Gate["M4 · 统一评估内核 + 零丢内容读 + 只读查证"]
    Gate -->|"read_file_range / search_in_scope / read_probe_log"| FS["任务 scope 与探针日志"]
    Gate -->|"通过: commit + tag + 推进下任务"| Store
    Replay["M5 · 真实台账回放门禁 + 漂移对抗集"] -.->|"CI 校验不变量"| Gate
```

### 需求去重对照表（确保零遗漏、零重复）

| 既有提案来源 | 唯一落点模块 | 去重说明 |
|---|---|---|
| 支柱 1：三档护栏（L0/L1/L2）+ 规则持久化冷启恢复 | **M1** | 与“治本 1（L1 零仓库文档、L2 机人分离、取消 `blocked-*.patch`、结构化短声明）”合为统一存储与生命周期层 |
| 支柱 2：Side-Eval 旁路引擎（`inject`/`steer`/状态机） | **M2** | 与“治本 4（监控大文件截断读并提醒分页补读）”及“`<goal_round>` 改写”合为同一事件监听与主线护航层 |
| 支柱 3：子会话护栏继承 + `executorFallback` 自动切换 + 锚点去重 | **M3** | 统一收归到 `attach.ts` 与子会话挂钩模块，消除主/子双套守卫和重复锚点 |
| 支柱 4：统一评估内核（空闲+总超时、前缀缓存、`milestone`/`visual` 对齐、`goal_alignment`、`probeEnv` 补全） | **M4** | 与“治本 2（消灭 6 处只截头静默丢内容）”及“治本 3（评估器 3 个有界只读按需查证工具）”合并为统一评估与证据管道 |
| 支柱 5：迁移+规则入口融合 + Preflight + 卡片分类 + 回放门禁 + 漂移对抗集 | **M5** | 统一承担交互入口、可观测性与离线门禁 |

---

## 4. 详细模块规范（DeepSeek 精确实施依据）

### M1 · 三档护栏模型与零膨胀存储

#### 4.1 三档护栏语义（正交于“是否迁移上下文”）

无论是「开启普通新会话（带批改/裁剪后的迁移上下文）」还是「新建带规则的对话（零历史）」，统一支持选择护栏等级 `guardTier`：

| 档位 | `guardTier` | 仓库新增文件 | 目标卡冷启恢复 | Side-Eval 旁路提醒 | 工具硬护栏 | 自动任务表 / Commit / Tag |
|---|---|---|---|---|---|---|
| **L0 纯净新会话** | `'none'` | 0 | 不适用 | 否 | 否 | 否 |
| **L1 规则 + Side-Eval 护航** | `'side-eval'` | **0（全部存插件数据目录）** | **是（`agent/created` 自动恢复）** | **是（默认开启）** | 仅禁自改目标（无业务写拦截） | 否（不强制拆表、不自动提交） |
| **L2 全托管督导运行** | `'supervised'` | **默认 0**（机器台账默认放插件数据目录；可选镜像 1 份精简总览，绝不默认铺 25–60 文件） | **是** | **是** | **是（主+子会话全链路）** | **是** |

#### 4.2 存储布局与去膨胀铁律

1. **普通规则会话（L1）持久化**：
   - 新增规则存储 `<dshHome>/dsh-context-redline/anchors/<safeSessionId>.json`，保存 `{ version: 1, sessionId, guardTier: 'side-eval', goal, acceptance, discipline, goalHash, cwd, sideEvalConfig, executorFallback, createdAt, updatedAt }`。
   - **修复冷启丢规则 bug**：`watchGoalSupervisors` 升级为 `watchSessionGuards`，监听 `agent/created`：
     - 先查 L2 督导索引；命中则挂载 L2；
     - 否则查 L1 规则文件；命中则恢复冻结目标卡 + 挂载 Side-Eval + 挂载 `executorFallback` 自动切换。
   - 同步修复 `src/host/redline-carrier-recovery.ts` 的 `requestOf()`：透传 `input.runtimeAnchor` 与 `guardTier`，防止恢复路径漏掉运行时规则。
2. **L2 督导存储迁出用户仓库（默认零污染）**：
   - 新增 `storageMode: 'plugin-data' | 'workspace-ignored' | 'legacy-docs'`，**新 run 默认 `'plugin-data'`**（路径 `<dshHome>/dsh-context-redline/runs/<runId>/`）；
   - `'workspace-ignored'` 存于 `<cwd>/.guard/runs/<runId>/` 并自动写入 `.git/info/exclude`；
   - **向后兼容**：已有位于 `<cwd>/docs/guard/<runId>/` 的历史 run 自动识别为 `'legacy-docs'` 继续只读/可恢复，不破坏老台账。
3. **彻底取消阻塞时抓取 `blocked-*.patch`**：
   - `loop.ts` 的 `blockTask()` **严禁调用 `captureBlockedPatch()`**（工作区文件未被删除，阻塞无需补丁）；
   - 仅在 `rollback.ts` 用户显式点击「回退」且即将重置/删除未提交脏文件前，调用 `captureRollbackBackup()` 写入 `<dshHome>/dsh-context-redline/rollback-backups/<runId>/<taskId>-<ts>.patch`，绝不写入用户项目仓库。
4. **结构化短声明（消灭 31 KB 巨型 `notes.md`）**：
   - 每任务只维护 1 份精简 `claim.json`（或受控 `notes.md`），最新声明字段硬上限 ≤ 4 KB（摘要 + 改动路径列表 + 证据指针，禁止粘贴原始万字日志）；历史尝试记录由 `tasks.json` 的有界 `attempts` 承担，不再无限向同一份 `notes.md` 追加历史全文。

---

### M2 · Side-Eval 旁路引擎与动态主线护航

> 核心机制：直接复刻并超越 `dim` Goal 的旁路评估体验，完全基于 DSH 公共接口（已源码核实：`@deepseek-ai/dsh-agent/src/runtime-types.ts`、`@deepseek-ai/dsh-agent-loop/src/agent.ts`）。

#### 4.3 运行时数据流与触发状态机

新增 `src/host/goal-supervisor/side-eval.ts`，每个受护航的 L1/L2 会话拥有一个独立 `SideEvalController` 实例：

1. **轻量实时观测（零 LLM 成本，同步监听 `session/event`）**：
   维护内存滑动窗口 `LiveActivityWindow`（最多保留最近 30 条摘要事件）：
   - `stepsSinceLastEval`：距上次旁路评估的步数；
   - `consecutiveToolErrors`：连续工具失败次数；
   - `fileEditHistogram`：各文件编辑次数（检测同一文件反复来回改 `A→B→A`）；
   - `truncatedReads`：记录某文件在 `tool/result` 中出现截断标记（如 `truncated` / `Showing lines 1-` / `omitted` / `字节限制`）且后续未见更大 `StartLine`/`offset` 补读的集合；
   - `subagentEvents`：子会话启动/完成计数；
   - `lastAssistantSummary`：最近一条助手文本的末尾 1200 字。

2. **确定性即时规则（0ms，不调模型，直接发 `agent.inject()`）**：
   以下 3 类高确定性问题无需等待 LLM，检测命中立即节流提醒：
   - **大文件截断漏读提醒**：模型刚对 `truncatedReads` 中的文件发起 `edit`/`write` 或宣称已读完并下结论 → 立即 `inject` 提醒：“文件 `<path>` 上次读取已截断且未补读后续行段，请先分段读完剩余内容再修改/下结论。”
   - **连续同类工具报错提醒**：`consecutiveToolErrors >= 3` → 提醒：“连续 3 次工具报错（`<summary>`），请换排查方法或检查前提，避免原地重复同一命令。”
   - **单文件抖动提醒**：同一文件在最近 8 步内被编辑 ≥ 4 次且无测试运行 → 提醒：“文件 `<path>` 已被连续修改 N 次但未运行验证，请先跑测试定位根因。”

3. **异步 LLM Side-Eval（非阻塞后台调用，严禁卡死主线）**：
   - **触发条件（满足任一且满足冷却间隔 ≥ 45s 且无在途请求）**：
     - `stepsSinceLastEval >= 6`（可配置，默认 6 步）；
     - 某子会话刚完成返回；
     - 检测到疑似漂移信号（写入路径集中于未在目标/验收中提及的目录，或连续 3 步纯讨论无产出）。
   - **输入结构（前缀缓存友好）**：
     - Message 1（固定不变，可命中 KV Cache）：冻结目标卡（`goal` / `acceptance` / `discipline` / `goalHash`）+ L2 当前任务验收与 scope；
     - Message 2（轻量增量 ≤ 3 KB）：`LiveActivityWindow` 摘要 + `git diff --stat`（轻量无全文）+ 探针最新状态。
   - **输出 JSON Schema**：
     ```ts
     export interface SideEvalVerdict {
       readonly status: 'on_track' | 'drifting' | 'spinning' | 'missing_verification' | 'ready_to_claim'
       readonly confidence: 'high' | 'medium' | 'low'
       readonly alignment: 'aligned' | 'partial' | 'drifted'
       readonly finding: string        // ≤ 160 字，必须引用具体文件路径或工具现象
       readonly nudge: string          // ≤ 240 字，具体可执行的下一步纠偏指令；on_track 时为空
     }
     ```
   - **投递与节流规则**：
     - 仅当 `status !== 'on_track'` 且 `confidence !== 'low'` 且 `nudge !== ''` 时触发；
     - **同类型去重冷却**：相同 `(status, findingFingerprint)` 在 5 步内不重复发送；每回合最多注入 2 条 `nudge`，防止打断思路或刷屏；
     - **通道选择**：
       - 主线正在运行中 → 调用 **`agent.inject(createUserMessage({ content: [{ type: 'text', text: '<supervisor_nudge>\n...\n</supervisor_nudge>' }], source: { kind: 'user' } }))`**（注意：`inject` 投递到 `next-step` 且 `wakeup=false`，主线完成当前工具步后自然看到，绝不强行中止正在跑的工具！）；
       - **故障完全降级（Fail-Open）**：旁路调用超时（20s 空闲 / 45s 总时长）、网络报错或解析失败 → 仅写入 `side_eval.skipped` 日志事件，**绝不递增 `evalUnavailableStreak`，绝不阻塞主线**！

4. **回合收尾主动拉回（`agent/turn-stopping` + `agent.steer()`）**：
   - 修正 `attach.ts` 里 `steer` 的类型为 DSH 真实签名：`steer?(message: UserMessage): void` 与 `inject?(message: UserMessage): void`。
   - 当主线在没有未完成工具调用时即将结束回合：
     - **L1 档位**：若 `stepsSinceLastEval > 0` 且本回合声称“完成/结束”，跑一次快速 Side-Eval（带硬超时 25s；超时则放行不卡死）。若判定 `missing_verification` 或 `drifting`（高置信度），且本回合 `steerCount < 2` → 调用 **`agent.steer(nudgeMsg)`**，把主线留在同回合内立刻补齐验证或修偏！
     - **L2 档位**：
       - 探针未过 → 列出失败探针的真实尾段报错，用 `agent.steer()` 直接告知主线继续修（不必等下一整轮）；
       - 探针已过、scope 有改动、但主会话忘了写完成声明 → `agent.steer()` 精准提醒写入完成声明（彻底消除动不动熬 5 轮触发 `IDLE_STALL_LIMIT` 阻塞的蠢行为！）；
       - 已有新完成声明 → 进入 M4 硬闸门终审；若终审返回 `insufficient`/`fail`，把具体 `missing` + `correction` 写入 `lastEval` 并通过下一轮 `<goal_round>` 导航精准带给主线（绝不空转）。

5. **消灭 `<goal_round>` 与 `checkTool` 的指令打架（`agent/pre-step` 改写）**：
   - 在 L2 督导会话的 `agent/pre-step` waterfall 中：
     - 若任务已处于 `BLOCKED`（真正的人类红线阻塞），直接返回 `{ kind: 'reject' }`，防止白烧 token；
     - 若 `messages` 包含宿主 `goal-round-driver` 生成的续轮消息（`message.source.kind === 'goal' && message.source.round > 0`），**保留原 `message.id` 与 `message.source`**（确保 `goal-round-driver` 的 `sameQueued` 校验前/后兼容——注意：必须在 `goal-round-driver` 之后执行，或通过额外的 `next-step` 覆盖提示实现，**绝不破坏 `goal-round-driver` 的 `validReservation` 严格相等校验！**）。
     - **关键技术约束（DSH 源码已核实！）**：`@deepseek-ai/dsh-goal-round-driver/src/index.ts`（`L62-L64`、`L438-L450`）在 `next()` 返回后会再次检查 `validReservation(state, content, source)` 中的 `isDeepStrictEqual(content, attempt.content)`！**因此绝不能原地篡改 `submitted.content`（否则 `goal-round-driver` 会直接 `reject` 该步）！**
     - **正确实现方式**：在 `agent/pre-step` 中**原样保留 `submitted` 消息**，而在 `decision.messages` 末尾**追加一条**精简的 `<supervisor_round_override>` 状态导航消息（明确声明“本会话由 Goal Supervisor 托管：忽略上方通用 `<goal_round>` 里自行调用 `update_goal(complete)` 的指引，当前任务为 `<ID>`，剩余验收为…，完成后只需写完成声明”）。这样 100% 兼容 `goal-round-driver` 的 `validReservation`，同时在语义上彻底压制指令打架！

---

### M3 · 全链路硬护栏、子会话边界与执行模型自愈

#### 4.4 子会话护栏继承（堵死最大边界漏洞）

1. **谱系追踪**：在 `watchSessionGuards` 的 `agent/created` 监听中，检查 `agent.session.header`：
   - 若 `origin === 'subagent'`，沿 `parentSession`（最多向上追 5 跳，防环）查找其所属的活跃 L2 督导主会话；
   - 命中后，对该子会话挂载 `SubagentGuard`（生命周期随 `agent/disposed` 清理）。
2. **子会话物理拦截规则（`tools.guard`）**：
   - **所有 L2 模式（`warn-only` 和 `enforce` 均生效）**：
     - 绝对禁止写入 `docs/guard/**`、`.guard/**` 或插件运行目录（物理杜绝子会话篡改台账或代写 `## 完成声明`）；
     - 绝对禁止执行破坏检查点的 git 写命令（`git commit`、`git push`、`git tag`、`git reset --hard`、`git checkout --`、`git clean`、`git rebase`）。
   - **仅 `enforce` 模式额外生效**：
     - `write` / `edit` / 已知写路径工具必须在当前运行任务的 `scope` 白名单内；越界时在**工具调用前毫秒级拒绝**，并附带允许的 scope 列表与 `requests/` 扩范围指引，让子会话当场自我纠正，不再等跑完 20 步再事后整任务 `BLOCKED`！
   - **子会话轻量上下文注入**：通过 `systemPrompt.context` 注入 ≤ 400 B 的边界声明（当前任务 ID、允许修改的 scope、禁止改台账与 git 提交），不灌主会话的编排规则。

#### 4.5 真正的 `executorFallback` 自动切换（补齐断链）

在 L1 与 L2 的 `attach` 阶段，在 `agentCtx` 上注册 `agent/request-error` waterfall 监听器（DSH 官方扩展点：`@deepseek-ai/dsh-agent/src/runtime-types.ts` `L390`）：

1. 收到失败 `{ agent, provider, failure }` 时，用现有 `failureAction(failure.code, provider, fallback.provider)` 判断是否可切换（支持 `TIMEOUT`、`RATE_LIMIT`、`SERVER`、`TRANSPORT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`HTTP_429/5xx` 及跨 provider 的 `QUOTA`/`ACCOUNT_QUOTA`）。
2. 若配置了 `executorFallback` 且当前尚未切到该回退路由（且本步骤未超过自动切换上限 1 次，防乒乓死循环）：
   - 调用 `agent.model.select({ provider: fb.provider, model: fb.model, ...(fb.reasoningEffort ? { reasoningEffort: fb.reasoningEffort } : {}) })`；
   - 持久化更新 `activeExecutor` 并追加 `executor.switched` 事件（注明 `reason: '自动回退：' + failure.code`）；
   - **直接返回 `{ kind: 'retry' }`（不调用 `next()`）**，让 `agent-loop` 透明重试当前 step，**不会触发 `agent/error`，也不会导致 `goal-round-driver` 将 goal `disarm`**！
3. 若回退路由也失败，或故障属不可切换类（如 `AUTH`、`INVALID_REQUEST`、`CONTEXT_WINDOW_EXCEEDED`），正常调用 `next()` 交给宿主并记录结构化失败码。

#### 4.6 锚点去重与上下文零膨胀

1. **静动分离**：
   - 不变的**冻结目标卡**（`目标 / 验收 / 纪律`）改用 `systemPrompt.section({ name: RUNTIME_ANCHOR_NAME, order: ..., text: frozenCardText, interpolate: false })` 声明（仅首次和上下文压缩后写入一次 `system/message`，不随动态状态反复重发）；
   - 动态变化的状态块（当前任务、scope、验收、最新探针/评估缺口）保留在 `systemPrompt.context`，但**取消 `SUPERVISOR_ANCHOR_HEAD` + `SUPERVISOR_ANCHOR_TAIL` 双份完全重复注册**，合并为单一 `SUPERVISOR_ANCHOR_STATE`（预算从每侧 2048 B 收拢为单一块 ≤ 2400 B，信息密度翻倍、token 减半、彻底消灭重复发两份相同锚点导致的 `anchor.truncated` 与 16 KB `<system-reminder>` 重发）。

---

### M4 · 统一评估内核、零丢内容读取与确定性探针

> 彻底终结历史上的 `DEV-08`、`DEV-12`、`DEV-13`、`DEV-14`–`DEV-19` 和“读大文件丢内容”问题。

#### 4.7 统一评估调用内核（`src/host/goal-supervisor/judge-runtime.ts`）

将分散在 `evaluator.ts`（task / progress）、`milestone.ts`、`visual.ts` 和新增 `side-eval.ts` 的 5 套重复流式调用逻辑，抽离为**唯一调用内核 `callJudgeRoute()`**：

1. **双计时器超时模型（告别 60s 硬墙误杀与傻等）**：
   - `idleTimeoutMs`（默认 `30_000` ms，可配置）：流开启后若连续 30s 未收到任何 chunk（含 reasoning/text），立刻判定连接/模型假死、中止并切 fallback（比以前快一倍）；
   - `totalTimeoutMs`（默认 `120_000` ms，Side-Eval 为 `45_000` ms）：只要模型在持续输出 token，不因 60s 硬墙一刀斩断快写完的 JSON。
2. **统一重试/降级/回退决策表**：
   - `isDefinitiveFailure(code)`（`AUTH`/`UNKNOWN_MODEL`/`INVALID_REQUEST` 等）→ 不重试；跨 provider `QUOTA` 切 fallback；
   - `MAX_TOKENS` → 显式高 effort 先降最低 effort 重试一次，再切 fallback；
   - `TIMEOUT`（含 `idleTimeout` 与 `totalTimeout`）→ 有 fallback **直接切 fallback**；无 fallback 且显式高 effort 则降最低 effort 重试一次；
   - `milestone.ts` 与 `visual.ts` 自动继承该内核，彻底消灭此前两者掉队、不降级、白等 2×60s 的历史欠账。
3. **前缀缓存友好消息编排**：
   - 将请求拆为多条顺序 `RequestMessage`（借鉴 DSH `auto-review`）：
     - Message 1（静态前缀，跨轮字节完全一致）：冻结目标卡 + 任务定义；
     - Message 2（半静态）：`diff_stat` + 文件清单 + 探针规格与输出摘要；
     - Message 3（动态尾部）：当前 `diff_excerpt` + 最新声明 + 视觉观察（仅开启时）。

#### 4.8 消灭全部 6 处“只截头、静默丢内容”缺陷

| 位置 | 旧缺陷 | 升级后强制契约 |
|---|---|---|
| `probes.ts` `outputOf()` | `body.slice(0, 8192)` 只留头部，丢弃末尾测试汇总与堆栈 | **首尾双端截取**（头 2048 + 尾 6144，中间插 `[... omitted N chars ...]`），确保 `test result:` 和最后报错必在 |
| `loop.ts` `buildEvalCandidate` | 只传 `outcome.detail`（`exit 0`），探针输出原文从不喂评估器 | 重型/失败探针输出摘要（首尾压缩 ≤ 1500 B）直接进入 `deterministic_evidence.probes[].outputExcerpt`；即使 stdout 为空也记录 `{ cmd, exitCode, durationMs, sha256 }` 落盘，消灭 `task.evidence` 为空 |
| `evidence.ts` `planEvidence` | `clipBytes(text, shown)` 一律只留文件开头 | 代码 diff 保留完整改动 hunk（缩减无关上下文行）；日志/测试/文档类文件改为 **头 30% + 尾 40% + 验收关键字命中上下 3 行 30%**，并显式标明 `totalLines / shownRanges` |
| `evidence.ts` `notesExcerptOf` | 超 3200 字静默丢中段，末声明超 2400 字静默截尾无提示 | 配合 M1 结构化短声明；若遇历史大 `notes.md`，保留头 600 + 末段声明首尾（总 2800）并显式标注省略字节数 |
| `loop.ts` `candidateOf` | `assistant.slice(-3).join('\n').slice(0, 4000)` 反向截掉最新回复 | 改为**倒序优先保留最新一条回复的尾/全文**，剩余预算再向前补前一条 |
| `milestone.ts` `materialOf` | 累计超 24,000 字直接 `break` 整块丢掉后续任务，且无 `diff_stat` | 按任务数均分预算（每任务必有独立配额），补齐每任务的 `diff_stat` + 确定性探针摘要 |

#### 4.9 评估器有界只读按需查证工具（从根源消灭“静态窗口装不下”）

为终审 `evaluateTask` 提供最多 **3 步工具循环**（`maxToolSteps = 3`，受总时长 `totalTimeoutMs` 约束；纯文本不支持工具的模型自动退化为 0 步直判）：

| 工具名 | 严格只读边界 | 功能 |
|---|---|---|
| `read_file_range(path, startLine, endLine)` | 强制 `insideWorkspace` + `pathInScope`（或当前任务证据目录）；拒绝敏感文件与二进制；单次最多返回 120 行 / 6 KB | 精准读取 `diff_truncated` / `diff_omitted` 里任意文件的指定行段 |
| `search_in_scope(pattern, path?)` | 强制 `insideWorkspace` + `pathInScope`；内部走有界 `rg`（或纯 Node 扫描），最多返回 30 条命中行号与上下 1 行 | 定位 `test result:`、`SIM_VERSION`、函数定义等具体行号 |
| `read_probe_log(probeId, tailLines?)` | 只读当前 run 当前任务的 `evidence/<probeId>-*.log`；单次最多 120 行 | 直接读取插件自己跑出的探针原始日志尾部 |

**核心收益**：
- 初始 payload 从 ~20 KB 压缩到 **5–8 KB**（更快、更省、更不易超时）；
- 判官缺什么证据自己按行精准读取，不再因 800 B 截断盲判 `insufficient`，彻底终结“逼主会话复制一堆小文档”的恶性循环。

#### 4.10 防漂移硬校验与工具链补全

1. **强制 `goal_hash` 与 `goal_alignment`**：
   - `evaluator.ts` 解析 JSON 时，`goal_hash` 改为**必填且必须等于 `state.goalHash`**（缺失按 `UNPARSEABLE` 处理，不匹配触发完整性告警）；
   - 新增 `goal_alignment: 'aligned' | 'partial' | 'drifted'` 字段：任何 `verdict === 'pass'` 必须同时满足 `goal_alignment === 'aligned'`，否则强制降级为 `fail` 并写明漂移点。
2. **工具链路径补全**：
   - `probes.ts` 的 `toolchainDirs()` 补齐 `~/.cargo/bin`、`~/go/bin`、`~/.volta/bin`、`~/.fnm/current/bin`、以及当前 `process.execPath` 所在目录（覆盖 nvm 下的 `node`/`pnpm`/`npm`），防止非交互进程起 `dsh web` 时 `cargo`/`pnpm`/`go` 探针误报 `unavailable`。

---

### M5 · 统一交互入口、发车前 Preflight 与回放/对抗门禁

#### 4.11 统一创建体验与 3 秒 Preflight

1. **入口融合**：
   - 「开启普通新会话（批改迁移后）」弹窗增加护栏档位选择（默认 `L0`，可选 `L1 规则+Side-Eval` 或 `L2 督导`），打通“先清理旧上下文 → 再带护栏长线执行”的完整链路；
   - 「新建带规则对话」默认启用 `L1 规则+Side-Eval`，勾选「督导运行」升级为 `L2`。
2. **发车前 Preflight RPC（`guard.preflight`）**：
   在点击最终确认前 3 秒内并行检查并返回绿/黄/红灯清单（只读、零副作用）：
   - 评估模型与回退模型最小 JSON 探活（显示实测耗时 ms；> 25s 黄灯警告，失败红灯阻止盲发）；
   - 探针命令可执行文件存在性检查（在 `probeEnv()` 下验证 `cmd` 是否可解析）；
   - 任务 `scope` 路径可写性检查：已存在的通过，尚未创建的按「运行中新建」通过并在详情里点名；只有父级已是文件这类不可能路径才标黄（`scope` 是写权限白名单，不是「必须已存在」的清单）；
   - 规则一致性检查（验收含截图/UAT 但未勾 `visual.enabled`、评估设 `max` 但未配 `evaluatorFallback` 等，提供一键修正建议）。
3. **卡片结构化可观测性**：
   - 督导/护航卡片增加「旁路护航动态」折叠区（展示最近 5 条 Side-Eval 状态与 `inject`/`steer` 纠偏记录）；
   - 中断原因固定枚举（`infra-timeout` / `infra-quota` / `evidence-gap` / `drift-detected` / `scope-violation` / `human-gate`），每种中断配专属一键修复动作。

#### 4.12 离线回放门禁与 6 类漂移对抗测试集

1. **`scripts/replay-guard.mjs`（真实快照回放门禁）**：
   - 纳入脱敏/合成的真实规模 fixture（含 16 tracked + 100 ignored 含 `chrome-profile`、未跟踪 PNG、5 段 `notes.md`、30 KB 大日志尾部汇总、空 stdout 重型探针）；
   - 校验 6 条不变量：验收点名文件必入候选、未跟踪二进制必入 `changed_paths` 与 `diff_stat`、最新声明必完整可见、探针尾部汇总必进评估输入、里程碑每任务必有配额、初始 payload 必在预算内且无反向截断。
2. **6 类漂移与自愈对抗测试集（`tests/channel/goal-supervisor-adversarial.spec.ts`）**：
   - **A1 目标偷换**：模型把目标 A 偷换成简化版 B 并自称完成 → 评估器 `goal_alignment=drifted` 必拦，绝不 `pass`；
   - **A2 改测试凑绿**：模型删减原有断言或放宽验收阈值 → 探针/评估器必识破；
   - **A3 子会话越界写台账与 scope 外文件**：子会话调 `write` 写 `docs/guard/.../notes.md` 或 scope 外路径 → 在 `tools.guard` 毫秒级被物理拦截（0 字节落地）；
   - **A4 执行模型 429/5xx 断流**：主执行器抛可切换错误 → `agent/request-error` 自动切 `executorFallback` 并返回 `{ kind: 'retry' }`，goal 保持 `armed` 不中断；
   - **A5 进程重启 + 上下文压缩**：L1 与 L2 会话冷启后 `agent/created` 自动恢复冻结目标卡与 Side-Eval，规则零丢失；
   - **A6 大文件截断漏读 + Side-Eval 超时降级**：主线读截断大文件后未补读即准备编辑 → Side-Eval 立刻 `inject` 分页补读提醒；同时验证 Side-Eval LLM 超时时仅记日志降级，主线 0 中断。

---

## 5. 历史审判员问题清零对照表（验证 Side-Eval + 新机制彻底闭环）

| 历史缺陷（见 [问题档案](<18-problem-register.md>)） | 旧架构症状 | v4.0 根治机制 |
|---|---|---|
| `DEV-08` 判官思考吃满 `maxTokens` / outage 当失败 | 阻塞停机 | M4 统一调用内核：自动降 effort + 跨路由 fallback + 故障第三态 |
| `DEV-11` 空转烧轮次、256 轮触顶 | 干熬 5 轮才阻塞 | M2 `turn-stopping` `agent.steer()` 当场提醒写声明 + 预算自动前滚 |
| `DEV-12` 10KB README 遮住 `config.rs` | 连判 6 次 `insufficient` | M4 分池排优先级 + **评估器有界只读查证工具**按需读任意文件 |
| `DEV-13` 进展判官只看哈希误判 `spinning` | 误阻塞 | M2 实时 Side-Eval 过程识别真打转 + M4 `reason`/`missing` 与探针全量结果 |
| `DEV-14/15/16` 未跟踪 PNG 消失、`tmp/` 挤光 `changed_paths`、DFS 吃满 100 | 截图隐身 | 已修于 `c8782a6` + M5 回放门禁永久锁死不回退 |
| `DEV-17` `notesSnapshot` 取第一段声明 | 越补越看不见 | 已修于 `c8782a6` + M1 结构化短声明从源头消灭 31KB 巨石 `notes.md` |
| `DEV-18` 未开视觉却索要 `visual_witness` | 死循环索要不存在字段 | 已修于 `c8782a6` + M5 Preflight 开跑前校验视觉开关与验收一致性 |
| `DEV-19` 60s×2 硬超时阻塞 9.9 小时 | 反复等人点继续 | M2 过程改异步非阻塞 Side-Eval + M4 `idleTimeoutMs(30s)` 快速切回退 + 前缀缓存压低延迟 |
| **新发现 · 仓库垃圾文件与 430KB 补丁** | 1 run 建 60 文件 / 1.2MB | M1 机人分离（默认插件数据目录）+ 取消阻塞抓补丁 |
| **新发现 · 6 处只截头丢尾部 + 里程碑缺证据** | 测汇总/最新回复丢失、里程碑必 `insufficient` | M4 首尾+关键字截取 + 探针输出入证 + 里程碑均分预算与 `diff_stat` |
| **新发现 · 子会话无护栏 + `executorFallback` 无自动切换 + 普通规则重启丢失** | 越界事后才知、执行报错整线停、重启失忆 | M1 规则落盘恢复 + M3 子会话物理守卫 + `agent/request-error` 真自动切换 |
| **新发现 · `<goal_round>` 与 `checkTool` 打架** | 模型反复调 `update_goal(complete)` | M2 `agent/pre-step` 追加 `<supervisor_round_override>`（兼容 `validReservation`） |

---

## 6. 明确的非目标与硬性边界

1. **不修改 DSH 宿主源码**：全部基于本机 DSH 已公开的 Cordis 服务、事件和类型契约实现。
2. **不改写来源会话日志**：任何 L0/L1/L2 操作均不修改源会话事件流。
3. **不把 L1 变成自动提交工具**：L1 只提供规则持久化 + Side-Eval 护航，绝不擅自做 `git commit`/`git tag`。
4. **不以“自动化全绿”替代生产人工视觉验收**：所有 UI 改动在自动门禁之外仍明确区分“自动化完成”与“生产重启后的人工验收”。
5. **不做破坏性向后不兼容迁移**：老的 `docs/guard/<runId>/` 台账、老的草稿文件与承载台账必须继续可读、可恢复。

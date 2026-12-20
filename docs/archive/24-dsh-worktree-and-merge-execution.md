> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# DSH 原生工作树集成与完工人工合并确认：TDD 实施清单与 DeepSeek 防漂移执行手册（v4.1）

> 状态：**待执行（规范已冻结，尚未改业务代码）**。
> 唯一需求合同见 [v4.1 冻结设计合同](<23-dsh-worktree-and-merge-spec.md>)；既有硬约束见 [AGENTS.md](<../AGENTS.md>) 与 [v4.0 实施交接](<22-autonomous-guard-upgrade-execution.md>)。
> 本手册面向**“主控会话持续统筹审查 + 派发写域互斥子任务 + 使用 DeepSeek 模型从头自主执行到底”**的场景编写。每张任务卡锁定唯一写域、真实行为红灯、对抗负例与门禁命令，杜绝 AI 漂移与假绿灯。

---

## 1. 主控与子任务的严格职责边界（违背即打回）

### 1.1 主会话（Coordinator / Reviewer）唯一职责

1. **启动准备**：核查主仓与 `dev` 工作树状态 → 仅把 `docs/23` 与 `docs/24` 提交到 `dev`（保留任何其他未提交改动，严禁 reset/clean/stash）→ 从最新 `dev` 创建独立开发 worktree（分支 `feat/dsh-worktree-merge`）→ `pnpm install` + 完成 `W00` 基线核查。
2. **定向派发子任务**：按第 3 节的写域互斥批次派发子任务，每次派发必须明确写入：
   - 本卡允许修改/新建的**唯一写域文件清单**与**严禁触碰文件清单**；
   - 对应的合同条款（`docs/23` 精确小节号）；
   - 本卡必须先出现的**真实行为红灯**与必须覆盖的**负例/对抗用例**。
3. **零信任持续审查（严禁直接采信“已完成”）**：
   - 每张卡回收时，主会话必须亲自检查 `git status`、`git diff`、核心实现行，并**独立复跑该卡测试命令与所属 lane**；
   - 核验 6 条硬红线（见 §2），任一条不符立即**打回原写域重做**；**主会话不亲自替子任务写业务代码**。
4. **唯一收口权**：只有主会话可以更新本文件 `W00`–`W14` 勾选与第 7 节证据表、执行阶段本地 `git commit`、运行第 5 节 17 项全量门禁、合并回本地 `dev` 并在 `dev` 重建 `lib/`。

### 1.2 子任务（Worker）唯一职责

1. 严格在分配的 worktree 和写域内执行 TDD：先写行为红灯断言 → 跑对应测试确认预期失败 → 最小实现转绿 → 补全负例与对抗用例转绿 → 跑所属 vitest lane + `tsc --noEmit` + `oxlint`。
2. 返回结构化交付证据：① 改动文件清单；② 红灯命令、退出码与失败断言原文；③ 绿灯命令、退出码与通过数；④ 负例测试名清单。
3. **严禁子任务执行以下动作**：禁止 `git commit` / `git checkout` / `git merge` / 切分支；禁止修改 `docs/24`；禁止触碰写域外文件；禁止跳卡、合卡或擅自修改冻结合同。

---

## 2. DeepSeek 自主执行防漂移 8 条铁律

任何主会话或子任务触发以下任一条即判不合格，必须立刻返工：

1. **禁止硬依赖实验包**：严禁在 `src/**` 中 `import ... from '@deepseek-ai/dsh-experimental-worktree'` 或在 `src/host/index.ts` 的 `export const inject` 中加入 `'worktrees'`；必须走 `ctx.get('worktrees')` 运行期结构化探测与优雅降级。
2. **禁止靠猜 DSH 签名**：`W01` 必须只读核实本机已安装 DSH（`0.2.3-alpha.3`）的 `WorktreeService`、`worktreeProjection`、`CREATED_RECORD`、`WorktreeError` 真实签名与文件路径并记入第 7 节。
3. **真行为红灯，禁止假 TDD / 迷你假夹具**：
   - 语法错、缺少导出、类型报错**不是**有效红灯；
   - 合并冲突测试必须构造**真实双分支同文件同行冲突的临时 git 仓库**，并在合并失败后用 `git status --porcelain` + 关键文件 SHA-256 证明目标工作树**逐字节未变**；
   - 禁止 `.skip` / `.todo` 或放宽任何既有断言。
4. **严守 `control.start` 创建顺序（R1/R2）**：`dsh` 模式下 `permissionPresets.set` 必须在 `worktrees.create` 之前；`worktrees.create` 与 `finalizeDshWorktreeRun`（含在 `created.path` 重算 `baselineDirty`）必须在 `attachSupervisor` 与 `followup` 之前；`worktrees.create` 失败绝不可发首条消息或激活 goal。
5. **严禁硬编码 `.agents/worktrees` 路径（R4）**：全链路必须以 `worktrees.create` 返回并落盘的 `path` 与 `repositoryRoot` 为唯一真相。
6. **合并引擎零越权（R7/R8）**：
   - 严禁注册为模型工具；严禁未传 `confirm: 'merge'` 或 `mergeToken` 过期时执行合并；
   - 测试必须对 git 命令调用记录做**白名单断言**：`push` / `tag` / `reset` / `clean` / `checkout` / `branch -D` / `worktree remove` 全部 0 次；
   - 未检出目标分支必须用 `git merge-tree --write-tree` + `commit-tree` + CAS `update-ref`，绝不在用户主工作树执行 `git checkout`。
7. **保护 `AGENTS.md` 与 v4.0 全部既有红线**：来源日志只追加、迁移全文预填、L1 规则卡不污染用户仓库、历史 `.guard/worktrees` 与 `docs/guard` 100% 兼容、Client 端零 Host runtime import、`handoff-skill.ts` 正文字符预算为单一 4200 字符（上调走三问准入并记录 CHANGELOG + 作者批准）、不跑 `scripts/clean-lib.mjs`、不重启生产 `dsh web`、不 `push`/打 `tag`/`publish`/改 `~/.dsh/profiles/**`。
8. **全程免打扰**：普通编译/类型/测试失败由主会话分析后打回子任务修复，**不要每卡或每阶段停下来问用户“是否继续”**。仅触发 4 条人类停止红线（需改冻结合同、DSH 缺必需公共 API 且无替代、不可逆外部副作用、安全合规冲突）才停下汇报。

---

## 3. 全量实施卡表与写域互斥批次（W00–W14，分三期）

### 阶段 1 · DSH 工作树地基、生命周期与迁移打通（W00–W06）

| 勾选 / ID | 依赖 | 写域文件（唯一允许修改） | 合同条款与核心任务 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [x] W00 | 无 | 无（只读基线） | 在新建 `feat/dsh-worktree-merge` worktree 执行 `pnpm install`、核查 `git status`、跑 `tsc`、`oxlint`、四 lane 与 `check-docs` | 记录精确退出码、测试文件数与测试总数到 §7 |
| [x] W01 | W00 | 无（只读探针） | 实测本机 DSH `0.2.3-alpha.3` 安装树中 `@deepseek-ai/dsh-experimental-worktree` 的 `create` / `enter` / `WorktreeError` / `CREATED_RECORD` / `worktreeProjection` 真实 `.d.ts` 与实现行为，同时确认本机 `git --version` 支持 `merge-tree --write-tree` | 把真实路径、签名与版本号写入 §7.1；缺失必需 API 立即报 blocker |
| [x] W02 | W01 | `src/host/dsh-worktree.ts`（新增）、`src/host/goal-supervisor/schema.ts`、`src/host/redline-anchor-store.ts`、`tests/channel/dsh-worktree-adapter.spec.ts`（新增） | 实现无硬依赖的结构化 `dshWorktreeServiceOf`、`isSafeBaseBranchRef`、`readSessionCreatedWorktrees`（确保 observation dispose）；扩展 `GuardState.worktree`、`GuardState.merged`、`RunMeta`、`GuardEvent`（`worktree.created` / `run.merged`）与 `L1AnchorCard`（`worktreeBranch` / `repositoryRoot`） | 红灯：非法分支名（`-evil` / `a..b` / `a b` / `foo.lock`）未被拒、缺失 `worktrees` 服务抛错而非返回 `undefined`；负例：老台账与老 L1 卡缺新字段完全可读、observation 抛错仍 `dispose`、静态扫描 `src/` 零 import `dsh-experimental-worktree` |
| [x] W03 | W02 | `src/host/goal-supervisor/create.ts`、`src/host/goal-supervisor/run-location.ts`、`tests/channel/goal-supervisor-dsh-prepare.spec.ts`（新增） | `prepareGuardRun` 支持 `worktreeMode: 'dsh' \| 'plugin'` 与 `worktreeFrom`：`'dsh'` 模式不建 `.guard/worktrees`、要求 `storageMode='plugin-data'`、写 `worktreePending: true`；实现 `finalizeDshWorktreeRun()`（原子更新 `workspace`/`worktree` 并在 `created.path` 重算干净 `baselineDirty` + 追加 `worktree.created`） | 红灯：`dsh` 模式仍创建 `.guard/worktrees/<id>` 或源仓库脏文件污染新工作树 `baselineDirty`；负例：缺 `dshHome` 显式要求 `dsh` 模式必拒、未显式指定时优雅回落 `plugin`、重复 prepare 同 `runId` 幂等、老 `.guard/worktrees` 回归全绿 |
| [x] W04 | W03 | `src/host/redline-session-control.ts`、`src/shared/redline-carrier.ts`、`src/host/redline-carrier-recovery.ts`、`tests/channel/dsh-worktree-lifecycle.spec.ts`（新增） | 实现 `control.start` 7 步原子编排（`agents.create` → `permissionPresets.set` → 幂等 `worktrees.create` → `finalizeDshWorktreeRun` → `attachSupervisor(capturedAgentCtx, created.path)` → `followup` → `armSupervisorGoal`）；扩展 `CarrierExecutionInput`（`projectCwd`、`dshWorktree`）与恢复透传 | 红灯：`attachSupervisor` 绑在源仓库而非 `created.path`、`permissionPresets.set` 晚于 `worktrees.create`、`worktrees.create` 失败后仍发首条消息或激活 goal；负例：重试不重复调用 `worktrees.create`（不撞 `WORKTREE_ALREADY_EXISTS`）、`worktrees` 服务缺失零建会话、失败落 `setup-failed(step:'worktree')`、老 carrier 台账恢复零退化 |
| [x] W05 | W04 | `src/host/redline-channel.ts`（仅 `anchor.start`、`guard.prepare`、`carrierGuardOf`、`carrier.plan`/`carrier.start`）、`tests/channel/dsh-worktree-channel.spec.ts`（新增） | ① `guard.prepare` 透传 `worktreeMode`/`worktreeFrom`（自动探测 `worktrees` 服务）；② `anchor.start` 支持 L1 DSH 工作树（落 L1 规则卡 `cwd`/`worktreeBranch`/`repositoryRoot`）与 L2 `worktreePending`；③ `carrierGuardOf` 打通工作树归属校验（当前 `effectiveCwd` / `plugin:worktree/created` / 待创建 `sourceWorkspace`）并冻结进确认 token | 红灯：L1 开启工作树不落卡或仍用源仓库、迁移 L2 带工作树 run 报 `missing for this workspace`、L0 传 `worktree:true` 未拒；负例：跨仓他人的 worktree run 仍硬拒、已挂载他会话的 run 仍硬拒、确认前改 `worktreeFrom` 触发 `draftsChanged`、历史 `plugin` worktree 路径全绿 |
| [x] W06 | W05 | `src/host/goal-supervisor/attach.ts`、`src/host/goal-supervisor/status.ts`、`tests/channel/dsh-worktree-recovery.spec.ts`（新增） | 冷启恢复覆盖 L1/L2 DSH 工作树（重启后按 `effectiveCwd` 找回 run 与 L1 卡、子会话继承工作树边界）；工作树目录被删除/回收时状态卡标 `worktreeMissing: true` 且不静默回落源仓库执行；`status.ts` 透传 `worktreeMode`、`worktreeMissing`、`merged` | 红灯：重启后 L1 DSH 工作树卡丢失、工作树目录被删后静默在源仓库继续挂载；负例：正常重启 L1/L2 规则+Side-Eval+守卫全部恢复、旧无 `worktreeMode` 台账不报错 |

### 阶段 2 · `guard.repo`/Preflight 增强与零污染合并引擎（W07–W10）

| 勾选 / ID | 依赖 | 写域文件（唯一允许修改） | 合同条款与核心任务 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [x] W07 | W02 | `src/host/goal-supervisor/git.ts`、`tests/channel/goal-supervisor-repo-facts.spec.ts`（新增） | 扩展 `repoFacts`：返回 `localBranches`（≤50，置顶 `current`/`dev`/`main`/`master`）与 `mergeTargets`（结合 `git worktree list --porcelain -z` 解析各目标分支是否已检出及检出路径）；新增纯只读 git 辅助函数（`worktreeList`、`targetBranchCheckout`、`mergeTreeCheck`） | 红灯：无法识别 `dev` 检出在另一 worktree 而 `main` 在主仓的场景、无法列出未检出本地分支；负例：非 git 仓库/无提交空仓/detached HEAD 均优雅降级不抛错 |
| [x] W08 | W02,W07 | `src/host/goal-supervisor/merge.ts`（新增）、`tests/channel/goal-supervisor-merge.spec.ts`（新增） | 实现 M4 零污染合并引擎：`previewRunMerge`（全量前置准入 + 源/目标脏树检测 + `git merge-tree --write-tree` 冲突预检 + `mergeToken` + `commandPreview`）与 `applyRunMerge`（`withRepoMergeLock` + 锁内 CAS 重验 + 已检出目标 `merge --no-ff` 异常 `merge --abort` / 未检出目标 `commit-tree` + CAS `update-ref` + 写 `run.merged`） | 红灯：非 `completed` 允许合并、未确认执行写、冲突弄脏目标 worktree、未检出目标切换了主仓分支、SHA 变动未拒；负例：**真实冲突仓**验证冲突前后目标工作树字节 SHA-256 100% 一致；**git 命令白名单断言** `push`/`tag`/`reset`/`clean`/`checkout`/`branch -D`/`worktree remove` 全部 0 次；重复合并已合并分支返回 `already-merged`；并发双合并串行一个成功一个 CAS 冲突 |
| [x] W09 | W05,W07,W08 | `src/host/redline-channel.ts`（仅 `readGuardRepo`、`guardPreflight`、`guard.merge.preview`、`guard.merge.apply` 注册）、`tests/channel/guard-merge-channel.spec.ts`（新增） | ① `guard.repo` 返回 `worktreeServiceAvailable`、`localBranches`、`mergeTargets`；② `guard.preflight` 新增第 7 项 `worktree.service` 只读检查；③ 注册 `guard.merge.preview` 与 `guard.merge.apply`（串行 `withSessionLock` + 鉴权 `ownershipGate`/`anchorGate` + 必填 `confirm:'merge'`） | 红灯：`guard.preflight` 未报不存在的 `worktreeFrom` 或已存在的 `guard/<runId>`、`guard.merge.apply` 缺 `confirm:'merge'` 未拒；负例：`guard.merge.preview` 与 `guard.preflight` 全程 0 次磁盘/git 写入；跨会话 `runId` 拒绝；非法目标分支（`--force`、`guard/foo`、不存在分支）全部返回 `badRequest` |
| [x] W10 | W06,W08,W09 | `src/shared/redline-supervisor.ts`、`src/client/redlineChannel.ts`、`tests/client-logic/worktree-merge.spec.ts`（新增） | 扩展共享协议与客户端通道方法：`readGuardRepo` 新字段解析、`guard.merge.preview` / `guard.merge.apply` 客户端封装与严格解析、`SupervisorSummary` 新增 `worktreeMode`/`worktreeMissing`/`merged`/`mergeTargets` 白名单解析与切会话迟到响应防线 | 红灯：非法 `mergeTargets` 或切会话迟到 `merge.preview` 响应污染新会话；负例：旧服务端缺新字段优雅降级、网络/RPC 错误保留完整可操作详情 |

### 阶段 3 · 客户端 UI、对抗集成验证、双语文档与全量门禁（W11–W14）

| 勾选 / ID | 依赖 | 写域文件（唯一允许修改） | 合同条款与核心任务 | 必须具备的红灯、负例与验收标准 |
|---|---|---|---|---|
| [x] W11 | W10 | `src/client/components/childCard.tsx`、`src/client/components/contextView.tsx`、`src/client/i18n.ts`、`src/client/styles/*.css`、`tests/client-ui/worktree-merge-ui.spec.tsx`（新增） | ① L1/L2 创建与迁移 L2 弹窗统一支持 DSH 工作树开关 + 基础分支下拉 + Preflight 工作树行；② L2 完工状态卡增加「合并到 dev / main / 仅复制命令」区与显式二次确认弹窗（含冲突/脏树/已合并/不 push 不 tag 声明/合并后 SHA 徽标）；③ `worktreeMissing` 提示 | 红灯：L1 无工作树选项、完工卡无合并入口、未点二次确认就调 `merge.apply`、冲突时确认按钮未禁用；负例：取消确认 0 写调用、L1 卡片绝不渲染合并按钮、Client 零 Host import、`css-closure` 与 `i18n-orphans` 全绿、深浅色与窄屏可用 |
| [x] W12 | W06,W08,W09,W11 | `tests/channel/dsh-worktree-merge-e2e.spec.ts`（新增） | 端到端集成与对抗验收测试（真实临时 git 仓 + 模拟 `WorktreeService`）：覆盖完整闭环「`guard.prepare(dsh)` → `anchor.start` / `carrier.start` → `worktrees.create` → L2 任务完成 → `guard.merge.preview` → 确认 `guard.merge.apply` 合并到 `dev` 与 `main`」及 6 条对抗用例（A1 失败不半挂、A2 源仓脏文件不污染新工作树基线、A3 冲突零改动、A4 目标脏树零改动、A5 未检出目标不切主仓分支、A6 零 push/tag/删分支） | 6 类对抗场景先验证边界保护，正反双向断言全绿；`--project channel` 零退化 |
| [x] W13 | W11,W12 | `README.md`、`README.zh.md`、`docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md`、`docs/18-problem-register.md`、`CHANGELOG.md`（未发布段）、`scripts/check-docs.mjs`、`src/host/handoff-skill.ts`（若更新须保持在正文字符预算内：单一 4200 字符） | 双语同步 v4.1 DSH 工作树与完工人工合并确认能力与边界；把 `docs/23`、`docs/24` 纳入 `scripts/check-docs.mjs` 的 `required` 列表；在 `CHANGELOG.md` 未发布段如实记录且声明未发布/未推送/待生产人工验收 | `node scripts/check-docs.mjs` 通过（19 份当前文档）；`tests/edit/release-metadata.spec.ts` 与 `tests/channel/handoff-skill.spec.ts` 全绿；中英文一致 |
| [x] W14 | W13 | 仅 `docs/24` 勾选/§7 证据（主会话亲自执行） | 运行第 5 节全量 17 项门禁 + `git diff --stat` 审计 + 核查无越权改动 + 最终提交 `feat/dsh-worktree-merge` → 合并回本地 `dev` → 在 `dev` 重建 `lib/` 并复跑核心门禁 | 17 项门禁全部 EXIT=0；合并后 `dev` 干净且全绿；明确列出待用户重启生产后的视觉/真机验收清单 |

### 写域互斥并行调度表（主会话严格按批派发）

- **批 0（只读基线）**：`W00`（主会话） → 派只读子任务 `W01`（主会话核验并回填 §7.1）。
- **批 1.1（单卡地基）**：`W02`（完成后主会话审查）。
- **批 1.2（并行，写域完全互斥）**：`W03`（`create.ts` / `run-location.ts`） ‖ `W07`（`git.ts`）。
- **批 1.3（并行，写域完全互斥）**：`W04`（`redline-session-control.ts` / `redline-carrier*`） ‖ `W08`（`merge.ts`）。
- **批 1.4（串行集成）**：`W05`（`redline-channel.ts` 上半：start/prepare/carrier） → `W06`（`attach.ts` / `status.ts`） → 主会话跑阶段 1 整合测试并做阶段 1 本地提交。
- **批 2.1（串行协议）**：`W09`（`redline-channel.ts` 下半：repo/preflight/merge） → `W10`（`shared/redline-supervisor.ts` / `client/redlineChannel.ts`） → 主会话跑阶段 2 整合测试并做阶段 2 本地提交。
- **批 3.1（串行 UI 与集成）**：`W11`（客户端 UI / CSS / i18n） → `W12`（端到端与 6 类对抗集） → `W13`（双语文档与 `check-docs.mjs`） → `W14`（主会话 17 项全量门禁 + 提交 + 合并回本地 `dev` + 重建 `lib/`）。

---

## 4. 核心防漂移验收矩阵（必须由自动化断言锁死）

| # | 风险场景 | 强制自动化断言（对应卡号） |
|---|---|---|
| 1 | 硬依赖可选包导致老宿主无法加载 | 静态扫描 `src/**` 零 import `@deepseek-ai/dsh-experimental-worktree`，`index.ts` `inject` 不含 `worktrees`；缺 `worktrees` 时自动回落 `plugin` 模式（W02/W03） |
| 2 | `attachSupervisor` 抢跑绑错源仓库 | 模拟 `worktrees.create` 返回独立目录 → 断言调用顺序为 `permissionPresets.set` → `worktrees.create` → `finalizeDshWorktreeRun` → `attachSupervisor(created.path)` → `followup`（W04） |
| 3 | 源仓库脏文件污染全新工作树基线 | 源仓库存在未提交脏文件 → `worktrees.create` 后 `tasks.json.baselineDirty` 为 `{}`（W03/W12-A2） |
| 4 | `worktrees.create` 失败留半挂僵尸会话 | 模拟抛出 `WORKTREE_ALREADY_EXISTS`/`WORKTREE_TIMEOUT` → `run.json` 落 `setup-failed(step:'worktree')`，`followup` 0 次、`goals.create` 0 次（W04/W12-A1） |
| 5 | 重试触发二次 `worktrees.create` 冲突 | 模拟首次 `worktrees.create` 成功但 `followup` 失败 → 重试复用已有工作树，`worktrees.create` 总调用次数仍为 1（W04） |
| 6 | L1 规则会话工作树冷启丢失 | 模拟重启重发 `agent/created` → L1 规则卡与 Side-Eval 自动挂载到 `created.path`，分支信息保留（W05/W06） |
| 7 | 迁移 L2 仍拒绝合法工作树 run 或放行跨仓 run | 同仓待创建 DSH run / 源会话工作树 run 通过 `carrierGuardOf`；异仓 run 仍被硬拒（W05） |
| 8 | 未完成或未确认误触发合并 | `status='active'`/`blocked`、缺 `confirm:'merge'`、或 `mergeToken` 过期 → `guard.merge.apply` 硬拒，0 次 git 写操作（W08/W09） |
| 9 | 合并冲突弄脏目标工作树 | 真实同文件同行冲突仓库执行预览与尝试应用 → 冲突文件清单准确，目标 worktree `git status` 为空且文件 SHA-256 前后 100% 相同（W08/W12-A3） |
| 10 | 目标工作树脏文件被覆盖 | 目标检出存在未提交文件 → 拒绝合并，脏文件列表准确，磁盘字节零变化（W08/W12-A4） |
| 11 | 目标分支未检出时误切用户主目录分支 | `dev` 未在任何 worktree 检出、`main` 检出在主仓 → 合并到 `dev` 后 `refs/heads/dev` 指向新双亲 merge commit，主仓仍停留在 `main` 且工作区零变化（W08/W12-A5） |
| 12 | 合并越权执行 `push`/`tag`/删分支 | 拦截并记录全部 git argv → 白名单外命令（`push`/`tag`/`reset`/`clean`/`checkout`/`branch`/`worktree remove`）全部 0 次（W08/W12-A6） |

---

## 5. 全量自动化验证门禁（最终收口逐条执行）

每条命令必须核对**退出码与判定行**（禁止只看 `tail -1`）：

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

> 严禁运行 `scripts/clean-lib.mjs`；严禁重启生产 `dsh web`；严禁 `git push` / 打 `tag` / `npm publish` / 改 `~/.dsh/profiles/**`。

---

## 6. 新开窗口一键复制启动提示词（在 `dev` 开 worktree 执行并最终合并回本地 `dev`）

在全新会话窗口中直接复制下方整段提示词发送即可从头自主执行到底：

```text
你现在作为本次 `dsh-context-redline` v4.1（DSH 原生工作树集成与完工人工合并确认）的【主控架构师 / 审查总管】，采用「主会话持续统筹审查 + 派发写域互斥子任务落地实现」的模式，在 `dev` 分支开独立 worktree，严格按文档完成 `W00`–`W14` 全部开发与 TDD 验收，并最终合并回本地 `dev`。

## 一、主会话与子任务的严格职责边界（绝不越界）

- **主会话（你）只负责**：
  1. 启动环境准备（检查主仓与 `dev` worktree、仅提交两份新规范文档到 `dev`、从最新 `dev` 创建独立开发 worktree、`pnpm install` + `W00` 基线核验）；
  2. 按 `docs/24` 第 3 节的写域互斥批次拆解并派发子任务，每次派发必须写清该卡的**唯一写域文件清单、禁止触碰文件、合同条款（`docs/23`）与必须具备的行为红灯/负例（`docs/24`）**；
  3. **零信任持续审查**：子任务汇报“完成”绝不直接采信——你必须亲自检查 `git status`/`git diff`、逐行核对关键实现、亲自复跑测试命令并核实退出码与断言（确认真行为红灯、真实双分支冲突仓夹具、git 白名单断言、无放宽既有断言、无越界改动）；任一项不达标立刻**打回重派**，**主会话自己不直接写业务代码**；
  4. 唯一有权更新 `docs/24` 勾选与第 7 节证据表、唯一有权执行阶段本地 `git commit`、跑 17 项全量门禁、以及最终合并回本地 `dev` 并重建 `lib/`。
- **子任务（Worker）只负责**：
  1. 严格在分配的开发 worktree 和唯一写域文件内做 TDD（先写行为红灯 → 最小实现转绿 → 补负例/对抗用例转绿 → 跑所属 vitest lane + `tsc --noEmit` + `oxlint`）；
  2. 返回完整证据：改动文件清单、红灯失败断言原文、绿灯命令与判定行、负例测试名清单；
  3. **严禁子任务做以下动作**：禁止 `git commit` / `git checkout` / `git merge` / 切分支；禁止修改 `docs/24`；禁止触碰写域外文件；禁止跳卡、合卡或擅自改合同。

## 二、仓库与 Worktree 启动流程（主会话先执行这 4 步）

1. 检查主仓 `/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline` 与现有 `dev` worktree `/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-abdb65d0-d68b` 的 `git status -sb` 与 `git log -n 5 --oneline`，保留任何既有未提交改动（严禁 reset/clean/stash）。
2. 若 `docs/23-dsh-worktree-and-merge-spec.md` 与 `docs/24-dsh-worktree-and-merge-execution.md` 在 `dev` worktree 中为 untracked，先在 `dev` worktree 中**仅 `git add` 并提交这两份文档**到 `dev`（commit message: `docs(guard): add v4.1 DSH worktree and merge confirmation spec and TDD plan`），确保 `dev` 干净且后续合并不产生 untracked 冲突。
3. 基于最新 `dev` 创建独立开发 worktree 与分支：
   - 分支：`feat/dsh-worktree-merge`
   - 路径：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-worktree-merge`
   - 命令：`git worktree add -b feat/dsh-worktree-merge /Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-worktree-merge dev`
4. 在新 worktree 执行 `pnpm install` 并完成 `W00` 基线验证（记录退出码与测试总数）；后续全部开发、子任务、门禁都在该新 worktree 内执行。

## 三、唯一权威文档（主会话先通读，派子任务时定向引用章节）

- 冻结设计合同：`docs/23-dsh-worktree-and-merge-spec.md`
- TDD 实施清单与防漂移手册：`docs/24-dsh-worktree-and-merge-execution.md`
- 既有仓库红线：`AGENTS.md`

## 四、写域互斥的批次调度计划（严禁同批并行触碰同一文件）

- **批 0**：`W00` 基线（主会话）→ 派只读子任务执行 `W01`（实测本机 DSH `0.2.3-alpha.3` `@deepseek-ai/dsh-experimental-worktree` 真实签名与本机 `git merge-tree --write-tree` 支持），核验后写入 `docs/24` §7.1。
- **阶段 1 · DSH 工作树地基、生命周期与迁移打通（`W02`–`W06`）**：
  - 批 1.1：`W02`（`dsh-worktree.ts`、`schema.ts`、`redline-anchor-store.ts`）
  - 批 1.2（并行，写域互斥）：`W03`（`create.ts`、`run-location.ts`）‖ `W07`（`git.ts`）
  - 批 1.3（并行，写域互斥）：`W04`（`redline-session-control.ts`、`shared/redline-carrier.ts`、`redline-carrier-recovery.ts`）‖ `W08`（新建 `merge.ts`）
  - 批 1.4（串行）：`W05`（`redline-channel.ts` 的 `guard.prepare`/`anchor.start`/`carrierGuardOf`/`carrier.plan`/`carrier.start`）→ `W06`（`attach.ts`/`status.ts` 冷启恢复与缺失检测）→ 主会话跑阶段 1 整合验证（`tsc` + `oxlint` + 四 lane）→ 全绿后在 `feat/dsh-worktree-merge` 做阶段 1 提交。
- **阶段 2 · Repo/Preflight 与合并协议（`W09`–`W10`）**：
  - 批 2.1（串行）：`W09`（`redline-channel.ts` 的 `guard.repo`/`guard.preflight` 第 7 项/`guard.merge.preview`/`guard.merge.apply`）→ `W10`（`shared/redline-supervisor.ts` + `client/redlineChannel.ts`）→ 主会话跑阶段 2 整合验证 → 全绿后做阶段 2 提交。
- **阶段 3 · 客户端 UI、端到端对抗验收与双语文档（`W11`–`W14`）**：
  - 批 3.1（串行）：`W11`（`childCard.tsx` / `contextView.tsx` / `i18n.ts` / CSS）→ `W12`（真实 git 仓端到端与 6 类对抗集）→ `W13`（双语文档 + `check-docs.mjs` 纳入 `docs/23`/`docs/24` + `CHANGELOG.md` 未发布段）→ `W14`（主会话 17 项全量门禁 + 最终提交）。

## 五、主会话每卡必查的 7 条硬红线（查到任一条不符立刻打回）

1. **零硬依赖实验包**：`src/**` 不得出现任何 `import ... from '@deepseek-ai/dsh-experimental-worktree'`，`src/host/index.ts` `inject` 不含 `'worktrees'`；缺服务优雅降级 `'plugin'` 模式。
2. **严格遵守 7 步创建顺序**：`permissionPresets.set` 必须在 `worktrees.create` 之前；`worktrees.create` 与 `finalizeDshWorktreeRun`（含在 `created.path` 重算干净 `baselineDirty`）必须在 `attachSupervisor` 与 `followup` 之前；`worktrees.create` 失败后 `followup` 和 `goals.create` 必须为 0 次且落 `setup-failed(step:'worktree')`。
3. **禁止硬编码 `.agents/worktrees` 路径**：全部以 `worktrees.create` 返回并落盘的 `path`/`repositoryRoot` 为唯一真相；`dsh` 模式延迟创建仅允许配合 `storageMode='plugin-data'`。
4. **L1 与 L2 与迁移 L2 均打通**：L1 规则会话支持 DSH 工作树并落 L1 规则卡支持冷启恢复（但 L1 状态卡绝不渲染合并按钮）；迁移 L2 支持待创建/已有工作树 run 同时继续硬拒异仓 run。
5. **合并引擎零污染与白名单**：未完成/未确认/过期 `mergeToken`/脏树/冲突一律零写入；冲突测试必须用真实 git 冲突仓验证目标 worktree 字节前后 100% 一致；未检出目标分支走 `merge-tree` + `commit-tree` + CAS `update-ref`（零切主仓分支）；断言 `push`/`tag`/`reset`/`clean`/`checkout`/`branch -D`/`worktree remove` 全部 0 次。
6. **真 TDD + 既有红线零退化**：真行为红灯、无 `.skip`/`.todo`、不放宽既有断言、`handoff-skill.ts` 保持在正文字符预算内（单一 4200 字符）、Client 零 Host import、`css-closure`/`i18n-orphans`/`namespace-contract` 全闭合。
7. **全程免打扰**：普通编译/类型/测试失败由主会话分析后打回子任务修复复验，**不要每张卡或每阶段停下来问我“是否继续”**。仅触发 4 条人类停止红线（改冻结合同、DSH 缺必需公共 API 且无替代、不可逆外部副作用、安全合规冲突）才停下汇报。

## 六、终审全量门禁、合并回 `dev` 与权限边界

1. `W00`–`W14` 全部审查通过并在 `docs/24` 登记真实证据后，主会话在开发 worktree 亲自逐条运行 `docs/24` 第 5 节全部 17 项门禁（`tsc`、`oxlint`、`tsdown`、四 lane、全量 `vitest`、`replay-guard`、`check-docs`、`check-workflows`、`namespace-contract`、`css-closure`、`i18n-orphans`、`check-package`、`demo/check-static`、`demo/check-runtime`、`check-release-ready`、`release-check`、`pnpm pack --dry-run`），逐条核对退出码与判定行，全绿后完成 `feat/dsh-worktree-merge` 最终提交。
2. **本次已授权的本地 git 操作**：
   - 在 `dev` worktree（`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-abdb65d0-d68b`）将 `feat/dsh-worktree-merge` 合并回本地 `dev`；
   - 在 `dev` worktree 执行 `./node_modules/.bin/tsdown` 重建 `lib/`，并复跑核心门禁确认合并后的 `dev` 干净且全绿；
   - 清理临时开发 worktree（保留本地分支或在报告中说明）。
3. **严格禁止（未授权）**：
   - 禁止 `git push`、禁止打 `tag`、禁止 `npm publish`；
   - 禁止修改 `~/.dsh/profiles/**` 或任何其他插件/仓库；
   - 禁止运行 `scripts/clean-lib.mjs`；
   - 禁止重启生产 `dsh web`（由我本人验收后重启）。

全部完成后输出：合并后的 `dev` commit SHA、每阶段子任务审查与打回摘要、17 项门禁逐条判定行汇总、已知限制，以及待我重启生产 `dsh web` 后的人工视觉/真机验收步骤。
```

---

## 7. 执行证据日志（实施时由主会话逐卡填写真实命令与结果）

### 7.1 W01 本机 DSH 与 Git 契约探针实测记录

> 状态：**已实测**（2026-11-29，主会话只读探针，全部为真实执行输出）。

**A. DSH 安装与工作树包定位**

| 项 | 实测值 |
|---|---|
| DSH 版本 | `0.2.3-alpha.3`（`/Users/lionm4/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh/package.json`） |
| 包路径 | `<DSH>/node_modules/@deepseek-ai/dsh-experimental-worktree` |
| 包版本 | `0.2.3-alpha.3`（`package.json`），`type: module`，入口 `lib/index.js`，类型 `lib/types/index.d.ts` |
| 服务名 | `Context.worktrees`（`declare module '@deepseek-ai/cordis' { interface Context { worktrees: WorktreeService } }`） |
| 服务依赖 | `static inject = ['workingDirectory','fs','subprocess','sandbox','sandboxPolicy','sessionProjections']` |
| 默认配置 | `directory='.agents/worktrees'`、`namePrefix='dsh-'`、`timeoutMs=300000`、`maxOutputBytes=65536`、`retainOnArchive=false` |

**B. 真实签名（`lib/types/types.d.ts` / `lib/types/index.d.ts`）**

- `create(agent: Agent, request?: CreateWorktreeRequest, signal?: AbortSignal, onPhase?: (phase: CreateWorktreePhase) => void): Promise<CreatedWorktree>`
  —— 比合同 §4.1 声明的结构化 face 多一个可选第 4 参 `onPhase`；只传前 2 参的结构化调用完全兼容，**合同 face 不需要改**。
- `CreateWorktreeRequest { name?: string; from?: string; fetch?: boolean }` —— 与合同 §4.1 逐字段一致。
- `CreatedWorktree { path; branch; baseCommit; repositoryRoot }` —— 四字段，`createdWorktreeSchema` 为 `z.object({...}).strict()` 且每字段 `.min(1)`，即四者均为非空字符串 ✅。
- `enter(agent, request: EnterWorktreeRequest { name: string }, signal?): Promise<EnteredWorktree { path; branch?; repositoryRoot }>`。
- 包内另有 `restore` / `exit` / `cleanupOf` / `generatedWorktreeName`；**本插件一律不调用**（合同 §4.1 只使用 `create` 与可选 `enter`）。

**C. 会话记录与投影（`lib/types/projection.d.ts` + `lib/types/projection.js`）**

- `CREATED_RECORD = 'plugin:worktree/created'`，载荷即 `CreatedWorktree`；`ENTERED_RECORD = 'plugin:worktree/entered'`。
- `createdWorktreeSchema` = `z.object({ path, branch, baseCommit, repositoryRoot }).strict()`，四字段 `.min(1)`。
- `worktreeProjection = { key: 'worktree', stateVersion: 2, stateSchema, wire: { view: state => state.created } }`。
- ⚠️ **投影视图是 `readonly WorktreeCreation[]`，每项形如 `{ worktree: CreatedWorktree, owned: boolean }`，不是裸 `CreatedWorktree`**；`readSessionCreatedWorktrees` 必须解包 `.worktree` 并重校验四字段，否则会把 `{worktree, owned}` 当成四条字段读而静默丢弃。

**D. 错误码（`lib/types/error.d.ts`）**

`WorktreeError extends HarnessError`，`code` 取值集合（9 个）：
`WORKTREE_INVALID_ARGUMENT` / `WORKTREE_ALREADY_EXISTS` / `WORKTREE_LOCKED` / `WORKTREE_NOT_FOUND` / `WORKTREE_NOT_ENTERED` / `WORKTREE_COMMAND_FAILED` / `WORKTREE_OUTPUT_TOO_LARGE` / `WORKTREE_TIMEOUT` / `WORKTREE_UNAVAILABLE`。
→ `control.start` 的失败隔离文案必须按这 9 个码（或原样透传 `message`）记录，不得只写「创建失败」。

**E. 分支名与 `from` 校验（`lib/index.js` 实测行）**

- `if (!relativePath(branch) || branch.startsWith("-")) throw new WorktreeError("worktree name must be a relative Git branch name", "WORKTREE_INVALID_ARGUMENT")`（行 1041/1162）
- 另以 `git check-ref-format refs/heads/<branch>` 二次校验（行 1288），因此 `guard/<runId>` 合法、`-evil` 立即被拒。
- `from` 为空则 `WORKTREE_INVALID_ARGUMENT`；`fetch=true` 时 `from` 必须是 `refs/remotes/<remote>/<branch>`（本插件永不传 `fetch`）。

**F. Git 能力实测（`git version 2.50.1 (Apple Git-155)`，≥ 2.38 满足 `merge-tree --write-tree`）**

| 场景 | 命令 | 实测结果 |
|---|---|---|
| 冲突预检 | `git merge-tree --write-tree --name-only <target> <source>`（两分支同文件同行冲突） | **exit 1**；stdout 第 1 行为 toplevel tree OID，随后为冲突文件清单（`f.txt`），空行后为 informational messages；**磁盘工作区零改动**（只写对象库） |
| 干净预检 | 同上，两分支改不同文件 | **exit 0**；stdout 仅 1 行 toplevel tree OID |
| CAS 失败 | `git update-ref refs/heads/<b> <new> <wrong-old>` | **exit 128**，`fatal: cannot lock ref ... is at <sha> but expected <wrong-old>`，ref 保持原值（零破坏） |
| worktree 枚举 | `git worktree list --porcelain -z` | NUL 分隔记录：`worktree <path>` / `HEAD <sha>` / `branch refs/heads/<name>` |

→ 结论：`merge-tree --write-tree` 的输出解析必须**只取 stdout 第 1 行**为 tree OID，其余行一律视为冲突清单/提示，不得把 informational messages 当文件名。

### 7.2 逐卡执行与审查证据表

> 规则：每完成一张卡立刻追加真实命令、退出码、红灯断言原文与关键测试名；禁止只写“已完成”。

| 卡号 | 状态 | 关键提交/改动文件 | 红灯证据 | 绿灯与门禁证据（命令 / 退出码 / 关键测试名） |
|---|---|---|---|---|
| W00 | ✅ 通过 | 无（只读基线）；worktree `feat/dsh-worktree-merge` @ `72c4457` | 不适用（基线卡无行为红灯） | `pnpm install` EXIT=0（1.8s，pnpm 10.33.1）；`git status -sb` 干净（仅分支行）；`./node_modules/.bin/tsc --noEmit` EXIT=0；`./node_modules/.bin/oxlint` EXIT=0（`Found 0 warnings and 0 errors`，299 files / 88 rules）；`vitest run --project edit --project channel --project client-logic --project client-ui` EXIT=0（**80 test files / 1485 tests passed**，41.26s）；`node scripts/check-docs.mjs` EXIT=0（`✅ 文档一致性检查通过（17 份当前文档…）`） |
| W01 | ✅ 通过 | 无（只读探针）；证据见 §7.1 | 不适用（探针卡）；必需 API 全部存在，无 blocker | 见 §7.1 A–F：`WorktreeService.create/enter` 真实签名、`CREATED_RECORD`/`worktreeProjection`/`createdWorktreeSchema`/9 个 `WorktreeError` 码、默认 `.agents/worktrees` 池、`git version 2.50.1` 与 `merge-tree --write-tree` 冲突 exit 1 / 干净 exit 0 / CAS 失败 exit 128 全部实测记录 |
| W02 | ✅ 通过（主会话复核） | 新增 `src/host/dsh-worktree.ts`（189 行）、`tests/channel/dsh-worktree-adapter.spec.ts`（574 行）；改 `src/host/goal-supervisor/schema.ts`（+75/−1）、`src/host/redline-anchor-store.ts`（+39/−1）。`git status --porcelain` 仅这 4 个文件；`src/host/index.ts` 的 `inject` 仍为 `['sessionProjections']` | 真行为红灯（EXIT=1，17 failed / 13 passed，失败栈落在已执行行而非 import/类型错误）：① `expected "-evil" to be rejected`（天真 `typeof ref === 'string' && ref !== ''` 返回 true）；② `TypeError: Cannot read properties of undefined (reading 'create')`（缺 `worktrees` 时直接访问）；③ 投影形状 `{worktree,owned}` 被丢弃 `0 !== 2`；④ 租约未释放 `counter.disposed 0 !== 1`、`events` getter 抛错直接 reject；⑤ `AnchorStoreError: unknown field "worktreeBranch"`；⑥ 相对 `repositoryRoot` 未被拒 `Missing expected exception` | 主会话亲自复跑：`vitest run --project channel tests/channel/dsh-worktree-adapter.spec.ts` **EXIT=0 / 30 tests**；`tsc --noEmit` **EXIT=0**；`oxlint` **EXIT=0**（301 files / 0 warnings 0 errors）；`vitest run --project channel` **EXIT=0 / 43 files / 976 tests**；`grep -rn dsh-experimental-worktree src/` 零命中；测试内静态扫描 `no file under src/ imports the experimental worktree package`（用 `join('-')` 拼字面量避免自误报，并断言 `files.length > 0` 防空扫） |
| W07 | ✅ 通过（主会话复核） | 改 `src/host/goal-supervisor/git.ts`（+281/−9）；新增 `tests/channel/goal-supervisor-repo-facts.spec.ts`（482 行 / 23 测试）。私有 `WorktreeEntry`→`WorktreePathEntry` 纯改名（与合同 §4.2 导出接口重名，已批准）；`createRunWorktree` 追加可选 `from?: string` + `runner?: GitRunner` 第 4/5 参（省略=HEAD，零行为变化） | 真行为红灯（EXIT=1，9 failed / 9 passed）：① `dev must report the worktree that has it checked out`（`split('\n')` 漏解析 `-z` 双 NUL → `checkedOutAt` 全缺）；② `conflictFiles must hold real paths only… got ["Auto-merging f.txt","CONFLICT (content): …","f.txt"]`；③ 含空格路径只解析出 1 个 worktree `1 !== 2`；④ `mergeTargets` 不校验 ref 存在 → 凭空多出 `master`。追加项红灯（3 failed）：`from='dev'` 却拿到 main 的 SHA `eb1d8a1… !== d1215aa…`、非法 `from` 未在 spawn 前拒绝 | 主会话亲自复跑：`repo-facts.spec.ts` **23 passed**、`goal-supervisor-git.spec.ts` **50 passed**（合计 73，EXIT=0）。关键断言：`merge-tree` 冲突时 `conflictFiles` 恰为 `['f.txt']`（informational 行被空行边界丢弃）、`-z` 记录间双 NUL 解析、非法分支/非法 sha **零 git 调用**、W07 区间 mutating-command 白名单自查（仅 `worktree list`/`rev-parse`/`merge-tree`/`for-each-ref`）。已实测记录：`merge-tree` 对不可读 commit 也返回 exit 1 且 stdout 空（W08 必须额外要求 treeSha/conflictFiles） |
| W03 | ✅ 通过（主会话复核，含 1 次小追加） | 改 `src/host/goal-supervisor/create.ts`（+181/−7）；新增 `tests/channel/goal-supervisor-dsh-prepare.spec.ts`（609 行 / 16 测试）。`run-location.ts` 经核对无需改动、未触碰。追加项：plugin 模式把已校验的 `worktreeFrom` 传给 `createRunWorktree` 并落 `state.worktree.from`（省略时键集合与旧版逐字一致） | 真行为红灯（EXIT=1）：① `dsh mode writes only the plugin-data ledger…` → `AssertionError: true !== false`（`.guard/worktrees/<id>` 被创建）；② `a source-dirty baseline is recorded at prepare and replaced…` → `deepEqual: {'dirty-in-source.txt': 'c23a3a…'} !== undefined`（源仓脏文件污染新树基线）；③ 默认模式仍建 `.guard/worktrees`（`true !== false`）；④ `Missing expected rejection`（一 runId 双台账未拒）；追加项 ⑤ `96d061c… !== d5d0e3e…`（用户选 `dev` 却从 `HEAD` 建树） | 主会话亲自复跑：`goal-supervisor-dsh-prepare.spec.ts` **16 passed** + `goal-supervisor-create.spec.ts` **23 passed** = 39（EXIT=0）；`tsc`/`oxlint` EXIT=0。关键断言：dsh 模式三重零写入（`.guard/worktrees/<id>` 不存在、连 `.guard` 目录都不存在、`.git/info/exclude` 前后逐字节相同 + `git status --porcelain` 前后相同）；`finalize` 后 run 级 `baselineDirty` 键被删除、每 task `{}`；`meta.workspace=created.path`、`sourceWorkspace=created.repositoryRoot`、`setup.worktree=true`、`worktreePending=false`、`state.jsonl` 末行 `worktree.created`；重复 finalize 幂等 |
| W08 | ✅ 通过（主会话复核；9 条歧义全部裁决为批准） | 新增 `src/host/goal-supervisor/merge.ts`（604 行）、`tests/channel/goal-supervisor-merge.spec.ts`（781 行 / 18 测试）。零改动既有文件；`withRepoMergeLock` 已导出供 W09 复用 | 真行为红灯（EXIT=1）：① `preview.canMerge true !== false`（`status='active'` 被允许合并）；② `unconfirmed.ok true !== false`（缺 `confirm` 直接合并）；③ `'UU f.txt' !== ''` + `f.txt sha256 before=7d34c2e… after=1b5b59a…`（冲突把标记与字节留在用户检出）；④ `+ [ 'checkout dev' ] - []`（未检出目标被 checkout）；⑤ `+ 'conflict' - 'token-mismatch'`（无串行锁时并发双合并） | 主会话亲自复跑：`goal-supervisor-merge.spec.ts` **18 passed, EXIT=0**。关键证据：真实冲突仓下 `preview.reasonCode==='conflict'` 且 `conflictFiles===['f.txt']`，合并前后 `W` 的 `git status` 均为 `""`、`f.txt` SHA-256 前后完全一致（`7d34c2e9…` 双向相同）、recording 中零 `merge` 写调用；分支 B 下 `dev` 前进为双亲合并提交、主仓仍 `main`、零 `checkout`；白名单全量 **168 条 argv**（`commit-tree×2, merge×3, merge-tree×15, rev-list×18, rev-parse×102, status×11, update-ref×2, worktree×15`）无 `push/tag/reset/clean/checkout/branch`、`worktree remove` 恒 0；`pre-merge-commit` hook 失败用例证明 `merge --abort` 后逐字节还原且不写 `run.merged`；`git diff --cached` 空、`git stash list` 空（施工中一次 `git add -N` 已完全回滚） |
| W04 | ✅ 通过（主会话复核） | 改 `src/host/redline-session-control.ts`（+307/−28）、`src/shared/redline-carrier.ts`（+10）、`src/host/redline-carrier-recovery.ts`（+5）；新增 `tests/channel/dsh-worktree-lifecycle.spec.ts`（707 行 / 14 测试）。新增 3 个测试接缝 `attachSupervisor?/finalizeWorktree?/markSetupFailed?`（默认=真实 import） | 真行为红灯（EXIT=1，12 failed / 2 passed）：① 顺序断言 `['followup'] !== ['preset','create','finalize','attach','followup']`（setup 内提前 attach、preset 留在末尾）；② `never sends the first message: true !== false`（create 失败后仍 followup）；③ `agents.create must never run: 1 !== 0`（服务缺失仍建会话） | 主会话亲自复跑：`dsh-worktree-lifecycle.spec.ts` **14 passed, EXIT=0**。最关键证据（实测捕获）：`CAPTURED_CALLS=["preset","create","finalize","attach:/var/…/w04-pool-…/guard-20261129-…","followup","goal"]`，且 `attach.cwd === created.path ≠ sourceCwd`、`attach.agentCtx === setupCtx`；`workingDirectory.set` 全程 0 次；`worktrees.create` 失败时 `calls` 无 `attach`/`followup` 且 fake `goals.create` 0 次、`run.json` 落 `phase=setup-failed`+`failedStep=worktree`；重试场景 `create` 总数仍为 1；非 dsh 请求零行为变化（`create` 0 次、`set` 1 次、setup 内 attach、preset 在末尾）；`requestOf` 对旧台账不含两新键（`Object.hasOwn === false`） |
| W05 | ✅ 通过（主会话复核，含 1 次追加修复） | 改 `src/host/redline-channel.ts`（+411/−28）；新增 `tests/channel/dsh-worktree-channel.spec.ts`（834 行 / 19 测试）。`readGuardRepo`/`guardPreflight`/`preflight*`/`dispatch` op 表 **零改动**（`git diff -U0 \| grep` 退出码 1）。抽出 `probeGuardRunRoot` 供 `carrierGuardOf` 与 `anchor.start` 共用。追加项：已建树（`pending:false`）的 DSH run 在 `anchor.start` 可复用台账检出（此前误报 `supervisor run is missing`） | 真行为红灯（EXIT=1，12 failed / 5 passed）：① L1 卡 `cwd` 写成 `'/var/…/w05-repo-…'` 而非 `'/var/…/w05-pool-…/l1'`；② 待创建 DSH run 返回 `{"code":"redline/bad-request","message":"supervisor run run-w05-l2 is missing for this workspace"}`；③ L0+`worktree:true` 竟返回 `ok:true`（真的建了会话）。追加项红灯：`{"message":"supervisor run is missing"} false !== true`（已建树 run 无法重开） | 主会话亲自复跑：`dsh-worktree-channel.spec.ts` **19 passed, EXIT=0**。关键断言：L1 卡 `cwd === created.path` + `worktreeBranch`/`repositoryRoot` 落盘；L0 / 缺服务 / 非法 `worktreeFrom` / 非法 `worktreeMode` 全 `badRequest` 且 `creates` 0；待创建 run 不再要求 `guardWorktreePath` 且 `dshWorktree` 冻结进确认 token；改 `worktreeFrom` → `draftsChanged` 且零建会话；异仓 `created` 记录与他会话已挂载仍硬拒；旧 carrier 台账两新键缺席且指纹逐字节不变；`guard.prepare` 自动探测 dsh/pending 且 `.guard/worktrees` 不存在 |
| W06 | ✅ 通过（主会话复核，含 1 次小追加） | 改 `src/host/goal-supervisor/attach.ts`（+48/−5）、`status.ts`（+133/−8）；新增 `tests/channel/dsh-worktree-recovery.spec.ts`（866 行 / 12 测试）。追加项：完工 DSH run 的 `mergeTargets`（仅在 `status==='completed'` 且 worktree enabled 时探测，`summaryOf` 仍纯同步零 IO） | 真行为红灯（EXIT=1，4 failed / 4 passed）：① `no supervisor mount` —— 天真版把**已删除**检出里的 run 挂到源仓库会话上（并打印出整个 `AttachedSupervisor`）；② `Expected values to be strictly equal: undefined !== 'dsh'`（状态卡缺 `worktreeMode`）；③ `+ undefined / - 'plugin'`（旧台账 mode 缺省判定缺失）；④ warn 不抛那条。**A/B 是既有行为，未伪造红灯**：用两次定向变异证明有牙齿 —— `effectiveCwdOf→headerCwd` 令 `the L2 dynamic state block must be re-registered` 等 3 条变红；关掉 L1 冷启分支令 `the L1 card must come back` 变红。追加项红灯：`undefined !== ['dev','main']`（`mergeTargets` 未填，天真版连探测都没发生） | 主会话亲自复跑：`dsh-worktree-recovery.spec.ts` **12 passed, EXIT=0**。关键证据：目录被删后 L2/L1/子会话三类会话的 `sections/contexts/guards/hooks` 全为 0、`goals.creates === 0`；三条真实 warn 原文 `… guard restore skipped for <id>: worktree <path> is missing`（L1 文案带 `L1 card`）；状态卡 `worktreeMode/worktreeBranch/worktreePath/merged` 逐字段拷贝、`worktreeMissing` 只由有 IO 的 `findSupervisorRun` 判定；老台账 key 集合逐字节不变；active run 的 `repoFacts` 调用 **0 次**、completed run **恰 1 次**（计数器先证真再断零） |
| W09 | ✅ 通过（主会话复核；含 1 次写域扩展） | 改 `src/host/redline-channel.ts`（+284/−2，仅 `readGuardRepo`/`PreflightRequest`/`preflightRequestOf`/新增 `preflightWorktreeCheck`/`guardPreflight`/两个合并 op/`OPS` 两行/紧邻 import）、`src/shared/redline-errors.ts`（+3，新增 `conflict`）；追加授权改 `tests/channel/guard-preflight.spec.ts`（+17 纯新增、零删除、既有判据一字未改）；新增 `tests/channel/guard-merge-channel.spec.ts`（772 行 / 10 测试）。`anchorStart`/`guardPrepare`/`carrierGuard*`/`probeGuardRunRoot`/`ownershipGate` 零改动 | 真行为红灯（EXIT=1，6 failed / 3 passed）：① `6 !== 7`（preflight 缺第 7 项）；② `missing preflight check worktree.service`；③ 缺 `confirm:'merge'` 竟返回真实 `mergeSha:d0a0a04…`（最强证据）；④ 过期 token 返回 `redline/bad-request` 而非 `redline/conflict`；⑤ `guard.repo` 的 `worktreeServiceAvailable` 为 `undefined` | 主会话亲自复跑：`guard-merge-channel.spec.ts` + `guard-preflight.spec.ts` **36 passed, EXIT=0**。零写入实测：预览+preflight 前后 7 个台账文件逐个 SHA-256 完全相同（`TASKS.md 2d825a14…`/`run.json 99145d4c…`/`tasks.json 75b3ba5c…` 等）、工作区 `git status` 为空、`refs/heads/dev 4202153361… → 4202153361…` 未移动、`run.merged` 事件 0 条；四级灯 gray/red/green/yellow 全覆盖；跨会话 runId 拒绝且台账字节不变；10 条测试全用真实 `mkdtemp` git 仓 + 真实 `git worktree add` + 真实 plugin-data 台账 |
| W10 | ✅ 通过（主会话复核；含 1 次 i18n 收口） | 改 `src/shared/redline-supervisor.ts`（+37）、`src/client/redlineChannel.ts`（+513/−4）；追加授权改 `src/client/i18n.ts`（+4，仅 `redline.err.conflict` 中英各一句）；新增 `tests/client-logic/worktree-merge.spec.ts`（486 行 / 16 测试）。导出 `MERGE_REASON_CODES`、`repoFactsOf`、`mergePreviewOf`、`appliedMergeOf`、`mergePreviewFor`、`mergeAppliedFor` | 真行为红灯（EXIT=1，11 failed / 4 passed）：① `illegal worktreeMode must be absent, not coerced: true !== false`；② `- null / + { reasonCode:'whatever' }`（未知 reasonCode 被接受）；③ `aheadCount:-1` 与空 `conflictFiles` 项被接受；④ `applyMerge` 请求体缺 `confirm:'merge'`；⑤ `error-copy.spec.ts` 报 `zh 缺句子：redline.err.conflict`（跨卡红，已由本次 i18n 收口修掉） | 主会话亲自复跑：`worktree-merge.spec.ts` **16 passed, EXIT=0**；`client-logic` lane **100 passed**；`i18n-orphans` **542 键全有引用（EXIT=0）**。关键断言：`applyMerge` 请求体 `deepEqual` 恰好 6 键且 `confirm:'merge'` 由通道写死（界面不可传）；`previewMerge` 请求体 4 键且无 `confirm`；9 个 `reasonCode` 字面量白名单；迟到快照按 `sessionId` 拦（跨会话 → `null`）；老宿主回答不复现任何新键（`Object.keys().sort()` 逐键对比）；宿主 `redline/conflict` 原文不折叠 |
| W11 | ✅ 通过（主会话复核；含 1 次行为收敛） | 改 `src/client/components/childCard.tsx`（+329/−47）、`contextView.tsx`（+426/−6）、`i18n.ts`（+88/−4）、`styles/childCard.css`（+45）；追加授权改 `docs/12` 第 181 行一句；新增 `tests/client-ui/worktree-merge-ui.spec.tsx`（16 测试）。收敛项：迁移弹窗的工作树行只给 L2（L0/L1 不渲染），L1 迁移不再发送 `worktree` 形参（老形状逐字节不变） | 真行为红灯（EXIT=1）：① `L1（side-eval）也必须显示工作树勾选行: true !== false`（天真版只给 L2）；② `点目标分支只调只读预览一次: 0 !== 1`；③ `冲突文件必须逐条列出: true !== false`；④ `{mergeToken:''} !== {mergeToken:'tok-dev'}`（确认时丢令牌）；⑤ 收敛后新增红灯 `L1 不渲染: 1 !== 0`、`L1 的预览不带第 6 个参数: 6 !== 5` | 主会话亲自复跑：`worktree-merge-ui.spec.tsx` **16 passed, EXIT=0**；`client-ui` lane **172 passed**；`css-closure` 15 份样式 / 506 类 / 458 个 `redline-` 类全部自足；`i18n-orphans` 583 键全引用；`namespace-contract` 28 项 0 失败。关键断言：未点二次确认 `applies.length === 0`；`applyMerge` 实参**不含** `confirm`；取消后 `previews` 仍为 1、`applies` 为 0；`worktreeMissing` 时合并区不存在；L1 卡零合并按钮；迟到快照被 `mergePreviewFor` 丢弃；失败时弹窗保持打开且宿主原文可见 |
| W12 | ✅ 通过（主会话复核；0 产品缺陷） | 仅新增 `tests/channel/dsh-worktree-merge-e2e.spec.ts`（1405 行 / 10 测试），`src/**` 零改动（10 次变异全部逐字节还原，`git diff --stat -- src/host src/shared src/redline` 为空） | 真实产品缺口 **0 个**；红灯用**10 次定向变异**证明断言有牙齿（每次 `EXIT=1` + 失败原文 + sha256 `RESTORED IDENTICAL`）：M1 `setup-failed→ready` 打红 A1；M2 `finalize` 用源仓目录算基线打红 A2（`the source repository's dirt must be gone`）；M3 `merge-tree` 恒 `code:0` 打红 A3（`canMerge:true… - false + true`）；M4 目标脏树列表置空打红 A4；M5a/b 插入 `checkout` 打红 A5（`zero checkout/branch in 41 recorded invocations`、`the main repository must still be on main`）；M6 插入 `tag` 打红 A6（`no tag is ever created + w12-mutation`）；M7 `directoryMissing` 恒 false 打红 C1；M8/M9 去掉 `confirm`/`completed` 闸打红 C2（真的合并成功）；M10 `workspace=repositoryRoot` 打红 C0-a | 主会话亲自复跑：`dsh-worktree-merge-e2e.spec.ts` **10 passed, EXIT=0**；`channel` lane **51 files / 1100 tests**。A6 实测 argv 汇总 **412 条**：`{rev-parse:198, for-each-ref:41, status:48, remote:8, symbolic-ref:16, config:16, worktree:32, rev-list:16, merge-base:16, merge-tree:15, merge:4, commit-tree:1, update-ref:1}`，`forbidden calls: []`、`worktree remove: []`，且先证真（`all.length>=50`、关键子命令 >0）再断零；合并后 `refs/heads/guard/<runId>` 仍存在且等于双亲提交第二父（合并不删源分支） |
| W13 | ✅ 通过（主会话复核；含 1 次小幅同步） | 改 `README.md`（+29）、`README.zh.md`（+29）、`docs/12-user-guide.md`（+38）、`docs/17-goal-supervisor-design.md`（+45）、`docs/18-problem-register.md`（+12）、`CHANGELOG.md`（+32）、`scripts/check-docs.mjs`（+11）。`src/host/handoff-skill.ts` **未改**（改前/后均 **7591** 字符，当时在预算内）。同步项：迁移弹窗 worktree 收敛为 L2-only 的 5 处文档措辞 | 不适用（文档卡）；关键是**不许声明已发布**：CHANGELOG 仅 `Unreleased` 段且含「未 push / 未打 tag / 未 publish / 未装 profile / 未重启生产 `dsh web`」声明，README 双语章节各自 15 行、结构一一对应 | 主会话亲自复跑：`check-docs.mjs` **EXIT=0**（`19 份当前文档`，17→19 已把 `docs/23`/`docs/24` 纳入 `required`）；`i18n-orphans` 583 键全引用；`release-metadata.spec.ts` 3 passed；`handoff-skill.spec.ts` 5 passed；`tsc`/`oxlint` EXIT=0。docs/18 新增 `DEV-27(R2)`/`DEV-28(R1)`/`DEV-29(R6)`/`DEV-30(R7)` 四条真实缺陷；额外加固：`check-docs` 断言 README 双语 `##` 章节数相等（11 = 11） |
| W14 | ✅ 通过（主会话亲自执行） | 最终提交 = 本轮 `feat/dsh-worktree-merge` 末提交（含 README 绝对链接收口 + 本证据表）；合并记录见 §7.3 | 不适用（收口卡）；审查中发现并打回 2 条门禁红：① `namespace-contract` 面 7 命中 `redline-session-control.ts`（W04 把 `dshHomePath` 搬到该文件）→ 打回收敛到 `run-location.harnessHomeOf`；② `check-release-ready` 因 README 新增 5 个 `docs/…` 相对链接而 `GATE15_EXIT=1`（npm `files` 不发 docs）→ 打回改绝对仓库 URL | **17 项门禁逐条实测（真实退出码，非 `tail` 的退出码）**：`01 tsc` **0**；`02 oxlint` **0**（312 files / 0 warnings 0 errors）；`03 tsdown` **0**（`lib/index.js 1.02 MB`、`lib/client.js 734.34 kB`，两个 Build complete）；`04 四 lane` **0**（91 files / **1671 tests**）；`05 全量 vitest` **0**（164 files / **2982 tests**）；`06 replay-guard` **0**（`PASS · 6/6 invariants`）；`07 check-docs` **0**（`19 份当前文档`）；`08 check-workflows` **0**；`09 namespace-contract` **0**（`共 28 项，失败 0 项`）；`10 css-closure` **0**（15 份样式 / 506 类 / 458 个 `redline-` 类）；`11 i18n-orphans` **0**（583 键全引用）；`12 check-package` **0**（`@0.10.0, 16 files`）；`13 demo/check-static` **0**（44 id / 146 class / 27 键）；`14 demo/check-runtime` **0**（261 项 0 失败）；`15 check-release-ready` **0**（`✅ 发布就绪检查通过`）；`16 release-check` **0**（`全部通过（共 15 步）`）；`17 pnpm pack --dry-run` **0**（`dsh-context-redline-0.10.0.tgz`，16 文件）。`git diff --stat` 审计：本轮相对 `72c4457` 共 34 个文件、无越过写域的改动（每卡写域已逐卡复核并记录在上表） |


### 7.3 合并回本地 `dev` 与 `lib/` 重建记录（主会话亲自执行）

| 项 | 实测值 |
|---|---|
| 开发分支 | `feat/dsh-worktree-merge`（自 `dev` @ `72c4457` 拉出） |
| 合并方式 | 在 `dev` worktree（`.agents/worktrees/dsh-abdb65d0-d68b`）执行 `git merge --ff-only feat/dsh-worktree-merge`；`merge-base --is-ancestor` 预检通过，无冲突、无额外合并提交 |
| 合并后 `dev` SHA | **`b429993`**（`docs(guard): finalize v4.1 evidence, README absolute links and W14 gates`） |
| `dev` 相对 `origin/dev` | ahead **23**，behind 0；工作区 `git status -sb` 仅分支行（干净） |
| 本版提交序列（8 个） | `a1486e4` → `9e77704` → `1aa042d` → `6324d29` → `73f5767` → `9bb02da` → `6907bfe` → `55a3806` → `2df1c9b` → `b429993`（共 10 个提交：基线文档 1 + 卡提交 8 + 收口 1） |
| `lib/` 重建 | 在合并后的 `dev` worktree 执行 `./node_modules/.bin/tsdown` → **EXIT=0**：`lib/index.js 1.02 MB`、`lib/index.d.ts 40.26 kB`、`lib/client.js 734.32 kB`（`lib/` 被 `.gitignore` 忽略，未产生提交） |
| 合并后核心门禁复验 | `tsc --noEmit` **0**；`oxlint` **0**（312 files / 0 warnings 0 errors）；四 lane **0**（**91 files / 1671 tests**）；`check-docs` **0**（19 份）；`namespace-contract` **0**（28 项 0 失败）；`css-closure` **0**；`i18n-orphans` **0**（583 键）；`check-package` **0**（`@0.10.0, 16 files`）；`pnpm pack --dry-run` **0** |
| 临时 worktree | `.agents/worktrees/dsh-worktree-merge` 已清理（`git worktree remove`），本地分支 `feat/dsh-worktree-merge` **保留**在 `b429993` 以便追溯 |
| 未执行（未授权） | **未** `git push`、**未**打 `tag`、**未** `npm publish`、**未**改 `~/.dsh/profiles/**`、**未**跑 `scripts/clean-lib.mjs`、**未**重启生产 `dsh web` |
| 生产验收状态 | 自动化全绿 **≠** 生产人工视觉/真机验收；后者仍待用户重启 `dsh web` 后执行（清单见交付报告） |

---

## 8. 需求判定表（oracle，2026-11-29 补记）

> **本表即验收口径：新需求先加行、再加测试；实现与表冲突时先判断是表错还是实现对，不许为了让测试变绿而改表。**

> 这一节存在的理由：v4.1 交付后做过 7 轮审查，累计 30 多条缺陷，其中约 40% 是「同一个事实在两处各算一遍」。根因不是实现写错，而是**测试从实现出发**：先读代码分支、再给每个分支补一条断言，于是实现漏掉的那一格永远没有测试。本节把 `docs/23` 的需求逐条翻成**可观测期望**，形成「需求 → 状态空间 → 期望结论」的判定表；测试必须逐格覆盖，且预期值只能来自本表、跨入口一致性、以及不变量三类 oracle，**不得由被测实现反推**。
>
> 用法：每一格是一个测试用例 id（`N1.3` 这种），测试名必须带 id。新增需求先加行、再加测试；实现与表冲突时，先判断是表错还是实现对，不许为了让测试变绿而改表。

### 8.1 N1 · 单一工作树池（`docs/23` §1.3-1、M1）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N1.1 | 有 `worktrees` 服务且存在 `dshHome` 时，L1 新建走 DSH `worktrees.create` | `anchor.start` L1 + `worktree:true` | `worktrees.create` 恰 1 次；`.guard/worktrees` 目录不存在；L1 卡 `cwd === created.path` |
| N1.2 | 同上，L2 新建 | `guard.prepare(dsh)` → `anchor.start` | `.guard` 目录都不存在；`.git/info/exclude` 与 `git status` 前后逐字节相同 |
| N1.3 | 同上，迁移 L2 | `carrier.plan/start` + 已准备 run | `worktrees.create` 恰 1 次、无 `.guard/worktrees` |
| N1.4 | 可在发车前选基础分支，默认 HEAD | `worktreeFrom='dev'` vs 省略 | 前者 `baseCommit === refs/heads/dev`；后者 `=== HEAD` |
| N1.5 | 无 `worktrees` 服务时回落 `.guard/worktrees`，旧行为不变 | 宿主无服务 | 建 `.guard/worktrees/<runId>`；`git status` 前后不变（已本地忽略） |

### 8.2 N2 · 零半挂 / 幂等 / 冷启（`docs/23` §1.3-2、§4.3、§4.4-4）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N2.1 | 7 步原子顺序 | 正常 L2 + dsh | 调用序 `preset → create → finalize → attach → followup → goal`；`attach.cwd === created.path` |
| N2.2 | `worktrees.create` 失败 → `setup-failed(step:'worktree')`，绝不发首条消息/激活 goal/挂督导 | create 抛任意 `WORKTREE_*` | `run.json.phase=setup-failed` + `failedStep=worktree`；`followup`=0、`goals.create`=0、`attach`=0 |
| N2.3 | 重试不重复创建，且**复用不得重跑第 5 步**（`§4.3` 第 4 步「直接复用」） | create 成功后再调一次 | `worktrees.create` 总数恒 1 |
| N2.3+ | 复用已 finalize 的台账时，`state.jsonl` **不追写**第二条 `worktree.created` | 台账 `pending:false` + 检出在 | `worktree.created` 事件数恒 1 |
| N2.3# | 复用检出时**不得重算** `baselineDirty`（否则 run 自己的改动被洗成「基线脏」，弱化 scope 审计） | 同上，且检出里有该 run 自己的未提交改动 | `tasks.json` 的 `baselineDirty` 与复用前逐字节相同 |
| N2.3* | 会话日志复用（`worktrees.create` 成功但 finalize 没跑完）**必须补跑**第 5 步 | 日志有 `plugin:worktree/created`、台账仍 `worktreePending:true` | 补跑 1 次 finalize；`worktreePending:false`；事件恰 1 条 |
| N2.4 | 复用已存在检出时必须把会话搬进去 | 台账 `pending:false` + 检出在、活会话在源仓 | `workingDirectory.set` 恰 1 次且参数=检出；`followup` 1 次 |
| N2.5 | 复用判定必须是「仍在 + 仍是 git 检出 + 仍是本仓」 | 检出：①被删 ②指向空目录的软链 ③指向异仓的软链 | 三种都不复用（建新树），且绝不把会话搬进坏目录。**分层前提**：本格针对 `control.start` 的**恢复/重试层**（还能建新树兜底）；`N2.7/N2.8` 针对 `anchor.start` 的**通道入口层**（无兜底，只能硬拒）——两个入口对同一磁盘状态的动作不同是设计，不是矛盾 |
| N2.6 | 冷启按 `effectiveCwd` 恢复；目录缺失绝不回落源仓执行 | L2/L1/子会话 + 检出被删 | 挂载 0 次、`goals.create` 0 次；状态卡 `worktreeMissing:true` |
| N2.7 | 已 finalize 但检出被删 → 硬拒且零副作用 | `anchor.start` + 该 runId | `badRequest`「directory is missing」；会话 0、建树 0、台账字节不变 |
| N2.8 | 已 finalize 但检出被换成异仓 → 硬拒 | 同上 + 软链指向异仓 | `badRequest`「another repository」；同上零副作用 |
| N2.9 | 台账损坏不得被当成「可复用」 | `tasks.json` 缺失 | preflight 红「台账已损坏」；`anchor.start` 拒 |
| N2.10 | 检出被换成异仓/空目录时，合并入口也必须拒 | 完工 run + 坏软链 | `guard.merge.preview/apply` 均 `badRequest`、零 git 写 |

### 8.3 N3 · 完工人工确认合并（`docs/23` §1.3-3、§4.5）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N3.1 | 缺 `confirm:'merge'` 或缺 `mergeToken` → 立即 `badRequest`，零 git 写 | 两种残缺请求 | `badRequest`；git 写调用 0 |
| N3.2 | 准入：未 completed / 有任务非 DONE / 无 worktree / 无 branch | 四种状态 | `not-completed` / `no-worktree` 等；零写 |
| N3.3 | `targetBranch` 校验：非法名、=source、`guard/` 前缀、非本地存在分支 | 四种输入 | `invalid-target`；零写 |
| N3.4 | 源树脏（排除台账）→ `source-dirty` + 列文件 | 源检出放脏文件 | `canMerge:false`、`dirtyFiles` 含该文件；零写 |
| N3.5 | 目标树脏/中间态（MERGE_HEAD 等）→ `target-dirty` | 目标检出脏 | 同上；目标字节不变 |
| N3.6 | 冲突 → `conflict` + 逐条冲突文件，且**目标检出字节零变化** | 真冲突仓 | `conflictFiles===['f.txt']`；`f.txt` SHA-256 前后相同；`git status` 前后相同 |
| N3.7 | `aheadCount===0` 或源是目标祖先 → `already-merged` | 已合并 | `canMerge:false`、`reasonCode:'already-merged'` |
| N3.8 | 令牌 CAS：预览后源或目标 HEAD 变动 → `conflict`，零写 | 预览后推进源分支 | `guard.merge.apply` 返回 `redline/conflict`；目标 ref 不动；未审提交未并入 |
| N3.9 | 分支 A 用锁定提交合并，失败必 `merge --abort` 且恢复可验证 | hook 拒绝 | 无 `MERGE_HEAD`、`git status` 干净、不写 `run.merged`；恢复不可验证时**不得**声称已恢复 |
| N3.10 | 分支 B（目标未检出）不得 `checkout` | 目标分支未检出 | `commit-tree` + CAS `update-ref`；`checkout` 0 次；主仓仍在原分支 |
| N3.11 | 白名单：`push`/`tag`/`reset`/`clean`/`checkout`/`branch`/`worktree remove` 恒 0 | 全部合并路径 | 记录器断言为 0（先证真有调用再断零） |
| N3.12 | 审计：`state.merged` + `run.merged` 事件；并发写不丢 | 合并成功；合并期间另一写者改台账 | 字段齐全；并发写保留 |
| N3.13 | 合并不删源分支、不删工作树 | 成功合并 | `refs/heads/guard/<runId>` 仍存在；`worktree remove` 0 次 |

### 8.4 N4 · 全量向后兼容（`docs/23` §1.3-4、§2.2）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N4.1 | 老台账（无 `worktreeMode`/`worktreePending`/`sourceWorkspace`）可读、行为不变 | 手写老 `run.json` | 摘要 key 集合与旧版一致；启动走旧链路 |
| N4.2 | 无 `worktrees` 服务 → plugin 链路逐字不变 | 宿主无服务 | `workingDirectory.set` 1 次、`projectCwd` 传源仓、setup 内 attach |
| N4.3 | 老 carrier 台账无新字段时确认令牌逐字节不变 | 旧 `CarrierOperation` | 指纹与旧算法一致 |
| N4.4 | 历史 `plugin` 检出（`.guard/worktrees/<runId>`）仍可迁移与发车 | plugin 模式 run | `carrier.plan` 命中、`cwd`=检出、`projectCwd`=源仓 |

### 8.5 N5 · 客户端交互（`docs/23` §4.6）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N5.1 | 工作树选项为 L1/L2 共用控件，L0 不显示；**迁移弹窗只对 L2 渲染**（`§4.6-1` 标题即「迁移弹窗 L2」） | 创建弹窗 L1/L2 + 迁移弹窗 L0/L1/L2 | 创建弹窗 L1、L2 有；迁移弹窗仅 L2 有；L0 两处都无 |
| N5.2 | 文案按 `worktreeServiceAvailable` 切换 | 有/无服务 | 有 → DSH 文案；无 → 兼容模式文案 |
| N5.3 | 基础分支下拉来自 `localBranches`，默认当前分支 | `repo` 有分支列表 | 选项集合相等；默认值=当前分支；当前分支不回传为 `worktreeFrom` |
| N5.4 | 无服务时 L1 不得承诺工作树 | L1 + 无服务 | 复选框禁用并说明；preflight 红 |
| N5.5 | 合并区准入：`completed` + `worktreeBranch` + 非 L1 + 非 `worktreeMissing` → **渲染**（`§4.6-2` 第 2 条原文没有 `worktreeMode` 条件；`worktreeMode` 缺失按 `§4.2`「历史行为解释为 plugin」，**不得**因缺它而不渲染） | 4 种摘要 + 老台账形状（有 `worktreeBranch`、无 `worktreeMode`） | 第 1 种与老台账形状都渲染；未完成 / L1 / `worktreeMissing` 不渲染 |
| N5.6 | 未点确认绝不 apply；取消零写 | 点目标→预览→取消 | `apply` 0 次、`preview` 1 次 |
| N5.7 | 迟到回答不得跨会话落地 | 预览/复制/合并在途时切会话或卸载 | 新会话零错误、零剪贴板写入、busy 复位 |
| N5.8 | `worktreeMissing` → 只读提示 + 无合并/回滚 | 摘要置真 | 提示存在；合并区与回滚按钮均不存在 |
| N5.9 | L1 卡片只显示分支徽标，绝不渲染合并区 | L1 摘要（`runId:'l1:…'`） | 徽标存在；合并区/合并按钮 0 |

### 8.5b N7 · 「项目的事实」与「运行时目录」必须分开（2026-11-29 补记）

> 这一组不是新功能需求，而是同一类缺陷在四个入口上的四次复发：**拿运行时检出当项目问事实**。检出被删除或被换成另一个仓库时，`stat`、`repoFacts`、`baseRefExists` 都会给出「看起来正常」的答案。判定原则只有一句：**项目的事实问源项目（header / `sourceWorkspace`），运行目录的状态问 `checkoutUsability`**。

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N7.1 | `guard.repo` 报的是**源项目**的分支事实 | 活会话已搬进检出 | `branch`/`localBranches`/`mergeTargets` 来自源项目；异仓分支不得出现 |
| N7.2 | 运行目录不可用时，`guard.repo` 如实标记 | 检出被删/换成异仓 | `runCheckoutMissing === true`；健康时不出现该键 |
| N7.3 | 完工卡的 `worktreeMissing` 不能只看目录在不在 | 检出被换成异仓（有 `.git`、有同名分支） | `worktreeMissing === true` |
| N7.4 | 完工卡的 `mergeTargets` 来自源项目，且 `worktreeMissing` 时为零探测 | 检出被换成异仓 / 被删 | 前者不报异仓分支；后者 `repoFacts` 调用 0 次 |
| N7.5 | 合并预览的 `defaultBranch` 与目标合法性问源项目 | 异仓默认分支 `release`、源仓 `main` | `invalid-target`（不得因异仓默认分支放行）；`refs/heads/<target>` 的存在性仍问检出（合并物理上发生在那里） |
| N7.6 | `guard.preflight` 的基础分支与此前分支状态问源项目 | 活会话 + 坏检出 + 合法 `worktreeFrom` | 报「目录已缺失 / 另一个仓库」，不得抢先报「基础分支不存在」 |

### 8.8 第二轮按判定表复审的收口记录（2026-11-30）

第一轮按 `N1–N6` 穷举后修掉 3 处实现偏差，随后由独立审查逐条核对「这些测试能不能被错误实现骗过」，又发现 9 项，全部修复：

| 编号 | 现象 | 根因 | 处理 |
|---|---|---|---|
| S1 | 需求测试全表 44 格里「`guard.merge.apply` 通道成功」一次都没测；`N3.9①` 直接 mock `merge` 不落 `MERGE_HEAD`，「abort 后干净」的断言全部空转 | 测试只覆盖失败路径（例子测试的典型形状） | 加 `N3.12+` 通道合并成功全链；`N3.9①` 改真实 `pre-merge-commit` hook，先证 abort 前确有残留，并断言 `abort` 的 `cwd === 目标检出` |
| S2 | 5 格可被错误实现骗过（N3 全表 / N2.6 / N5.1 / N5.4 / N5.5 / N6.3–N6.4） | 只测放行或只测拒绝 | 逐格补反例/正例，需求测试 89 → 109 格 |
| S3 | `reusableDshWorktree` 用「同一个目录」判台账归属，源目录是子目录或另一棵 worktree 时判不出 → 退回会话日志分支 → 重复 finalize（R1/R2 复发） | 归属判据用目录相等而非同仓 | 升级为 `gitCommonDir` 同仓比较；新增 `W04-R3/R4/R5` |
| S4 | `finalizeDshWorktreeRun` 按 `runId` 在共享 `plugin-data` 里找到**另一个仓库**的同名台账并改写它 | `locateRunRoot` 未传 `workspace`，无 owner 字段时 `ownedBy` 恒真 | finalize 与 `markSetupFailed` 都加归属门；新增 `W04-R6/R6b/R6c` |
| S5 | 归属门把**非 git 项目**的 `setup-failed` 永久挡掉（非 git 目录 `gitCommonDir` 恒 null） | 用「同一个仓库」表达「同一个目录」 | 新增 `sameWorkspaceOwnerOf`：两端都非 git 时退回目录相等 |
| S6 | `preflight` 用坏检出查 `worktreeFrom` 与 `guard/<runId>`，在「检出坏 + 基础分支正常」时抢答「基础分支不存在」，掩盖真正的诊断 | 分支是源仓的事实，却被问到运行时目录 | 三处改用 `ownerCwd`；新增 `N6.5h/i/j` |
| S7 | 完工卡的 `worktreeMissing` 只看目录在不在（`stat` 跟随软链），`mergeTargets` 从运行时检出读 → 异仓替换时把异仓分支当合并目标 | 同 S6 的镜像 | `checkoutUsability !== 'ok'` 才算缺失；`mergeTargets` 问源项目；新增 `N6.9a/b/c`、`N7.1–N7.6` |
| S8 | `plugin` 模式的 owner 取到检出本身 → `checkoutUsability(检出, 检出)` 自比恒等，异仓替换漏报 | `create.ts` 给 plugin run 写的 `workspace` 就是检出 | `findSupervisorRun` 增可选 `ownerCwd`，四个活会话入口传 `headerCwd`；新增 `N7.7` |
| S9 | `guard.repo` 的 `runCheckoutMissing` 把「会话在本仓子目录」「非 git 项目两种拼写」误报为缺失 | 字面比较 + 用 `checkoutUsability`（要求 `.git`） | 改 `runCheckoutMissingOf`：先 realpath 相等判健康，非 git 项目不报，再比 `gitCommonDir`；新增 `N6.8d/e/f/g` |

> 方法学结论（三条，下次直接照做）：① **预期值只能来自需求**——本轮每一格都写了「需求原文 → 可观测期望」，参考实现时只用来判断「这条会不会红」，不用来定答案；② **每格必须同时有正例与反例**——只测拒绝会被「一律拒绝」骗过，`N3.12+` 与 `N5.5f/g/h` 就是为此补的；③ **修完必须回头问「这个事实在别处还有没有第二份算法」**——S4/S7/S8/S9 全是同一个根因（拿运行时目录冒充项目目录）在不同入口的第五次复发。

> 已知口径扩宽（必须记录）：`docs/23` §4.4-4 原文只说「工作树目录在磁盘已不存在 → `worktreeMissing`」。实现把**指向另一个仓库**也判为缺失（`checkoutUsability !== 'ok'`）——因为那种状态下卡片陈述的每一条事实（分支、合并目标、SHA）都来自异仓，等价于「这个 run 的检出已经没有了」。该扩宽由 N7.3 与 N6.5（preflight 红灯）双向约束，不会把正常重挂误判（同仓 `git worktree add` 的 `--git-common-dir` 相等）。

### 8.6 N6 · `guard.preflight` 第 7 项（`docs/23` §4.6-1、M3-2）

| 格 | 需求原文（可观测期望） | 输入/状态 | 期望 |
|---|---|---|---|
| N6.1 | 未勾选 → 灰 | `worktree` 缺省 | `level:'gray'` |
| N6.2 | `worktreeFrom` 不存在或非法 → 红 + 给出可选本地分支 | 非法 ref | `level:'red'`；`fix` 含本地分支清单 |
| N6.3 | `guard/<runId>` 已存在且属于**别的**运行 → 红 | 孤儿同名分支 | `level:'red'`「已被别的运行占用」 |
| N6.3a | dsh 模式仍 `worktreePending:true`（尚未建树）时同名分支存在 → 红（`worktrees.create` 必撞 `WORKTREE_ALREADY_EXISTS`） | pending run + 同名分支 | `level:'red'` |
| N6.3b | 已绑定 `sessionId`（已挂载或已完工）的 run 撞同名分支 → 红 | 已挂载/完工 run + 同名分支 | `level:'red'` |
| N6.4 | `guard/<runId>` 属于**本次待发车**的 run（plugin 已建分支 / 已 finalize 且检出在）→ 不因「已存在」报红 | 本 run 自己的分支 | 绿/黄（按服务） |
| N6.5 | 已 finalize 但检出被删/异仓 → 红 | 两种破坏 | `red`，文案分别含「目录已缺失」「另一个仓库」（分支在不在都要报） |
| N6.6 | 服务可用 → 绿；不可用 → 黄 | 两种宿主 | 绿/黄对应 |
| N6.7 | 整项 100% 只读 | 任意输入 | 零写入；`worktrees.create` 0 次；台账字节不变 |

### 8.7 按判定表穷举后的结果与裁决（2026-11-29）

用 `N1–N6` 共 44 格写成的三个测试文件：`requirements-worktree-lifecycle.spec.ts`（N1/N2）、`requirements-merge.spec.ts`（N3/N4）、`requirements-preflight-worktree.spec.ts`（N6）、`requirements-client-contract.spec.tsx`（N5）。首轮结果：**42 格通过，2 格实现不符需求**，另有 2 条判定表未覆盖的真缺陷被补充用例抓出。

| 编号 | 现象 | 判定 | 处理 |
|---|---|---|---|
| R1 | 复用已存在的 DSH 检出时，Step 5 仍无条件调 `finalizeDshWorktreeRun`，导致 `state.jsonl` 追加**第二条相同的 `worktree.created`** | 实现不符需求（`§4.3` 第 4 步要求「直接复用」；`§4.3` 第 5 步的重算基线只为**全新**检出洗掉源仓污染） | 复用来源为**台账**时跳过 finalize；来源为**会话日志**（曾崩溃在 create 与 finalize 之间）时仍 finalize |
| R2 | 同一处 finalize 在复用检出里重算 `baselineDirty`，把 run **自己**刚改的文件吸收成「基线脏」，后续 scope 审计会误豁免它 | 实现不符需求（同 R1；这条比 R1 严重，会弱化越界审计） | 同 R1 一处修复 |
| R3 | `mergeSectionOf` 额外要求 `worktreeMode === 'dsh' \| 'plugin'`，`§4.6-2` 没有这个条件；于是「有 `worktreeBranch`、无 `worktreeMode`」的老台账永远拿不到合并入口 | 实现不符需求 | 去掉硬闸门，`worktreeMode` 缺失按 `§4.2` 解释为 `plugin` |
| R4 | 需求表述歧义：N5.1「L1/L2 共用」与 `§4.6-1` 标题「迁移弹窗 L2」冲突 | 判定表不够精确 | 已把 N5.1 改写为「共用控件 + 迁移弹窗仅 L2」（见上文） |
| R5 | 需求表述歧义：N5.5 是否隐含 `worktreeMode` | 判定表不够精确 | 已把 N5.5 改写为显式禁止该隐含条件（见上文） |

| R6 | `finalizeDshWorktreeRun` 按 `runId` 在共享 `plugin-data` 里定位台账时未传 `workspace`（`ownedBy` 恒真），会找到**另一个仓库**的同名台账并改写它的 `workspace`/`sourceWorkspace`、给它追写 `worktree.created` | 实现不符需求（`docs/23` §2.2-3「跨仓 run 一律硬拒」；写坏别人的台账不可逆） | finalize 与 `markSetupFailed` 都加 `gitCommonDir` 归属门：不归属即不写 |
| R7 | `reusableDshWorktree` 用「同一个目录」判定台账归属；源会话目录是仓库子目录或另一棵 worktree 时判不出，退回会话日志分支 → 重复 finalize，R1/R2 复发 | 实现不符需求（`§1.2 R4` 明确要支持子目录/多 worktree） | 归属升级为 `gitCommonDir` 同仓比较；新增 R3/R4/R5/R6 四条回归 |
| R8 | `docs/23` §4.5-3 写 `guard.merge.apply` 返回「更新后的 `SupervisorStatusSummary` + 四个字段」；实现返回 `{ mergeSha, sourceBranch, targetBranch, targetWorktreePath?, preview }`，摘要靠客户端 `onRefresh()` 重读 | 实现与合同文本有偏差，但语义等价（客户端确实刷新了） | 记录为已知偏差，不改合同文本 |
| R9 | `docs/23` M3-2 字面规定「`worktrees` 服务不可用 → `yellow`」；实现对「L1 + 无服务」给红并禁用复选框（L1 无台账、不能回落 `.guard/worktrees`，黄灯会承诺做不到的事） | 已裁决：偏差成立 | 记录为已知偏差，由 N6.6（L2 仍黄）与 N5.4 双向约束 |

> 方法学结论（写进本节是为了下次照做）：这三份测试的价值不只在「抓到 4 个缺陷」，更在于**证明 42 格确实成立**——此前那 42 格只能靠人反复读代码来相信。按实现写测试做不到这一点：实现漏掉的格子，测试也会一起漏掉。

> 已知合同偏差（必须在实现里注明理由，不得静默）：`docs/23` M3-2 原文把「`guard/<runId>` 分支已存在」一律判红；实现把「属于本次待发车 run 自己的分支」排除（`N6.4`），否则 plugin 模式下 `guard.prepare` 建好的分支会自我阻塞。该偏差已由 `N6.3`（别人的分支仍红）与 `N6.5`（本 run 但检出坏了仍红）双向约束。

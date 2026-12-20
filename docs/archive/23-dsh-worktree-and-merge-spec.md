> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# DSH 原生工作树集成与完工人工合并确认规范（v4.1 冻结设计合同）

> 文档定位：**系统架构与产品行为规范（设计合同）**。目标仓库为 `dsh-context-redline`（`dev` 工作线，基线提交 `7f0b048`）。
> 配套执行手册见 [实施清单与 DeepSeek 防漂移执行手册](<24-dsh-worktree-and-merge-execution.md>)；前序基线与既有边界见 [AGENTS.md](<../AGENTS.md>)、[上下文迁移](<13-context-migration.md>)、[承载生命周期](<15-carrier-lifecycle.md>)、[v4.0 自主护航规范](<21-autonomous-guard-upgrade-spec.md>)、[v4.0 实施交接](<22-autonomous-guard-upgrade-execution.md>)。

---

## 1. 升级背景、终极目标与前版方案 Review 修正

### 1.1 为什么做 v4.1

v4.0 完成了三档护栏（L0/L1/L2）、Side-Eval 旁路引擎与机人分离存储，但在“工作树管理”与“完工交付收口”两处仍存在割裂：

1. **两套工作树池并存、目录杂乱**：DSH（`0.2.3-alpha.3`）已原生提供 `@deepseek-ai/dsh-experimental-worktree`（服务名 `worktrees`，面板文案「新建工作树」），统一把工作树放在 `<repo>/.agents/worktrees/` 池中、写 `plugin:worktree/created` 会话记录并在会话归档时自动回收干净检出；而插件仍自建 `<cwd>/.guard/worktrees/<runId>`，既不进 DSH 池、也无法被 DSH 归档回收。
2. **L1 规则会话与迁移 L2 无法顺畅使用工作树**：L1「新建带规则对话」无法一键在 DSH 工作树中运行；迁移弹窗里的 L2 也因 `carrierGuardOf` 仅认 `header.cwd` 名下的 run 而无法直接接续或启动 worktree 督导运行。
3. **完工后缺少受控合并确认闭环**：L2 全部任务完成且通过探针 + 独立评估器验收后，状态卡只显示分支名，用户需自行切回终端判断目标检出在哪里、是否脏树、是否冲突，容易误合并到错误分支或弄脏工作区。

### 1.2 对初版提案（U23/U24 草案）的架构 Review 与关键修正

经逐行核对本机 DSH `0.2.3-alpha.3`（`@deepseek-ai/dsh-experimental-worktree/lib/index.js`）与 `dev`（`7f0b048`）源码，初版草案存在 **9 处高危隐患**，已全部在本冻结规范中修正：

| # | 初版草案隐患 | 源码级根因 | v4.1 强制修正方案 |
|---|---|---|---|
| **R1** | 在 `agent/created` 或 `anchor.start` 返回后才调 `worktrees.create` | `control.start` 在 `agents.create({ setup })` 内立即调用 `attachSupervisor` 并在返回前已发出首条 `followup`，事后切工作树会导致 Turn 1 跑在源仓库且守卫绑定错目录 | 在 `control.start` 内严格按序执行：`agents.create(仅挂 preset+section)` → `permissionPresets.set` → 幂等 `worktrees.create` → 刷新台账 `workspace` 与 `baselineDirty` → `attachSupervisor(capturedAgentCtx, created.path)` → `followup` → `armSupervisorGoal` |
| **R2** | `guard.prepare` 在源仓库算完 `baselineDirty` 后未在新建工作树刷新 | 源仓库的未提交脏文件会污染全新干净工作树的 `state.baselineDirty`，导致后续 scope 审计误豁免 | `worktrees.create` 完成后，在 `created.path` 内重新计算 `baselineDirty`（干净工作树为 `{}`）并原子写回 `tasks.json` 与 `run.json` |
| **R3** | 未约束 `worktreeMode='dsh'` 与 `storageMode` 的耦合关系 | 若台账写在源仓库 `docs/guard/` 或 `.guard/runs/`，会话切入 `.agents/worktrees/...` 后 `effectiveCwdOf` 会找不到台账 | 延迟 DSH 工作树（`worktreeMode='dsh'`）**强制要求 `storageMode='plugin-data'`**；缺少 `dshHome` 或显式要求仓库内存储时明确拒绝或回落 `'plugin'` 模式，绝不搁浅台账 |
| **R4** | 假设工作树路径可由 `join(sourceCwd, '.agents/worktrees', ...)` 推算 | 当 `sourceCwd` 本身就是工作树时，DSH `WorktreeService` 使用 `git rev-parse --show-toplevel` 作为 `repositoryRoot`；硬拼路径会失配 | **严禁硬编码 `.agents/worktrees` 路径**；全链路唯一真相为 `worktrees.create` 返回并落盘的 `created.path` 与 `created.repositoryRoot`（及会话日志 `plugin:worktree/created`） |
| **R5** | 只给 L2 接 DSH 工作树，遗漏了 L1「新建带规则对话」 | 用户默认入口为 L1 规则会话，若 L1 不支持 DSH 工作树，仍需手动切目录 | **L1 与 L2 均支持** DSH 工作树：L1 不传 `name` 由 DSH 自动生成分支名，落盘到 L1 规则卡（`cwd` / `worktreeBranch` / `repositoryRoot`）支持冷启恢复；L2 传 `name: 'guard/' + runId` 与检查点 tag 同名可追溯 |
| **R6** | 迁移弹窗放宽校验只考虑“已存在 worktree run”，漏掉“迁移新建 L2 + 工作树” | `carrier.plan`/`carrier.start` 与 `CarrierExecutionInput` 未承载 `worktreePending`/`projectCwd` | `carrierGuardOf` 同时支持①源会话当前工作树名下已就绪 run、② `sourceWorkspace === sourceCwd` 的待创建 DSH worktree run；`CarrierExecutionInput` 冻结 `worktree` 配置并走同一 `control.start` 链路 |
| **R7** | 直接在目标检出执行 `git merge --no-ff` 无法保证“冲突零改动”且未处理“目标分支未检出” | ① `git merge` 撞冲突会留下冲突标记与 `MERGE_HEAD`；② 本地 `dev` 或 `main` 可能在另一 worktree，也可能**未在任何 worktree 检出**（绝不能私自 `git checkout` 切换用户主目录分支） | 引入两阶段**零污染合并引擎**：`guard.merge.preview`（只读）+ `guard.merge.apply`（确认 token CAS）；先用 `git merge-tree --write-tree` 零落盘预检冲突；已检出目标走 `W` 干净检查 + `merge --no-ff`（异常即 `merge --abort` 还原字节）；未检出目标走 `commit-tree` + CAS `update-ref`，**零切分支、零临时目录** |
| **R8** | 写死“合并到 `dev` / `main`”，未考虑目标分支不存在或合并期间 HEAD 移动 | 有些仓库无 `dev` 或主干叫 `master`；用户打开确认框到点确认之间分支 HEAD 可能已变化 | `guard.repo` / `guard.merge.preview` 探测真实本地目标分支（白名单限定 `dev` / `main` / `master` / `defaultBranch`）；`mergeToken` 冻结 `(runId, sourceBranch, sourceHeadSha, targetBranch, targetHeadSha)`，任一 SHA 变动即返回 `conflict` 拒绝 |
| **R9** | 隐式把 `@deepseek-ai/dsh-experimental-worktree` 当必选依赖 | 该包为实验可选插件，未列入本插件 `peerDependencies`，硬 import 或进 `export const inject` 会导致未启用它的宿主加载失败 | **严禁静态 import 或 Cordis 硬 `inject`**；仅通过结构化宿主接口 `ctx.get('worktrees')` 做运行期能力探测，缺省时无缝回落 `'plugin'` 兼容模式 |

### 1.3 北极星判据

完成后必须可验证地满足：

1. **单一工作树池**：当宿主提供 `worktrees` 服务且存在 `dshHome` 时，新建 L1 规则会话、新建 L2 督导会话、迁移 L2 督导会话开启工作树均走 DSH 官方 `worktrees.create`，**零新建 `.guard/worktrees/` 目录**，且可在发车前选择基于哪个本地分支（`from`，默认当前分支/`HEAD`）创建。
2. **零半挂、可幂等重试、冷启不丢**：`worktrees.create` 失败必落 `setup-failed(step:'worktree')`，绝不发首条消息或激活 goal；重试不重复创建；DSH 重启后 L1/L2 自动按 `effectiveCwd` 与规则/台账恢复。
3. **完工后显式人工确认合并**：L2 全部任务 `DONE` 且 `status==='completed'` 后，状态卡提示用户确认是否合并到开发分支（`dev`）或主干（`main`/`master`）或仅复制命令；**未确认零写入、冲突/脏树零改动、绝不自动 `push`/`tag`/`publish`/删分支**。
4. **全量向后兼容**：历史 `.guard/worktrees/<runId>`、老 `docs/guard/<runId>` 与无 `worktrees` 服务的宿主 100% 保持原行为。

---

## 2. 职责边界：可以做 / 不可以做（防漂移总纲）

### 2.1 六方职责与权限矩阵

| 角色 | 明确可以做（Can-Do） | 严格禁止做（Cannot-Do） | 权威边界 |
|---|---|---|---|
| **1. 主控架构师（新窗口主会话）** | 检查基线、提交文档基线、创建 `dev` 派生的开发 worktree；按互斥写域拆解并派发子任务；**逐卡审查 diff、红灯真实性与测试退出码**；不达标即打回重派；唯一有权更新 `docs/24` 勾选/证据表、执行阶段提交、跑 17 项全量门禁与最终合并回本地 `dev` 并重建 `lib/`。 | **禁止自己直接写业务代码**（除文档证据回填与合并收口）；禁止采信子任务口头“已完成”而不复跑验证；禁止 `git push`/打 `tag`/`publish`/改 `~/.dsh/profiles/**`/运行 `clean-lib.mjs`/重启生产 `dsh web`。 | 唯一质量闸门与集成合并者。 |
| **2. 执行子任务（Worker Subagent）** | 严格在分配的 worktree 与唯一写域文件内做 TDD：行为红灯 → 最小实现转绿 → 负例/对抗转绿 → 跑所属 vitest lane + `tsc --noEmit` + `oxlint`；返回改动清单、红灯断言原文、绿灯命令与判定行。 | **严禁** `git commit`/`checkout`/`merge`/切分支；严禁修改 `docs/24` 勾选状态；严禁触碰写域外文件；严禁加 `.skip`/`.todo` 或放宽既有断言；严禁硬 import `@deepseek-ai/dsh-experimental-worktree`。 | 有界 TDD 施工者。 |
| **3. 插件宿主与存储（Host & Store）** | 通过 `ctx.get('worktrees')` 结构化接口创建/识别 DSH 工作树；在 `plugin-data` 维护 `run.json`/`tasks.json` 与 L1 规则卡；通过 `guard.repo`/`guard.preflight` 提供只读探测；在 `control.start` 内编排创建→落盘→挂载→首消息原子顺序。 | 禁止在 `guard.prepare` 或 `guard.preflight` 期间执行 `git worktree add`（`dsh` 模式下）；禁止硬编码 `.agents/worktrees`；禁止修改源会话日志；禁止在 `worktrees.create` 失败后继续发送首条消息或激活 goal。 | 运行时生命周期与台账真相源。 |
| **4. 合并引擎（`merge.ts`）** | 提供只读 `guard.merge.preview` 与需确认令牌的 `guard.merge.apply`；用 `git merge-tree --write-tree` 零写入预检冲突；按 `git worktree list` 区分已检出/未检出目标执行本地 `--no-ff` 合并或 CAS `update-ref`；写 `run.merged` 审计事件。 | **绝对禁止**注册为模型工具；绝对禁止在未经人工确认时自动合并；绝对禁止调用 `git push`/`git tag`/`git reset --hard`/`git clean`/`git branch -D`/`git worktree remove`/`git checkout`；目标脏树或冲突时必须保证工作树字节零变化。 | 本地有界合并执行器，只响应显式人工确认。 |
| **5. 客户端 UI（Client）** | 展示「在 DSH 工作树中运行」选项与基础分支选择器；展示 Preflight 工作树检查行；在 L2 完工卡片提供「合并到 dev / main / 仅复制命令」入口与显式二次确认弹窗；展示冲突/脏树详情与合并后 SHA。 | 禁止 runtime-import `src/host/**` 或 `src/redline/**`；禁止在未点确认时触发 `guard.merge.apply`；禁止在 L1 卡片提供自动合并按钮；禁止放宽 `css-closure`/`i18n-orphans`/`namespace-contract`。 | 纯展示与显式人类交互层。 |
| **6. 人类操作者（Human）** | 决定工作树开关与基础分支；审阅合并确认弹窗并明确点击确认（或复制命令手动合并）；负责后续重启生产 `dsh web`、人工视觉验收、`git push` 与发布。 | 无需在 `.guard/worktrees` 和 `.agents/worktrees` 两处手工清目录；无需在合并前手动 `cd` 排查冲突。 | 最终授权者。 |

### 2.2 既有不可动摇红线（继承自 [AGENTS.md](<../AGENTS.md>) 与 [docs/21](<21-autonomous-guard-upgrade-spec.md>)）

1. 来源会话日志只追加，永不改写/删除；迁移全文预填与确认 token 冻结语义不变。
2. L1 仍为 0 仓库业务文件写入（仅在用户主动勾选「在 DSH 工作树中运行」时由 DSH `worktrees.create` 在 `.agents/worktrees/` 池内创建工作树，台账/规则卡仍在插件数据目录）。
3. 历史 `.guard/worktrees/<runId>`、`docs/guard/<runId>`、无 `worktrees` 服务的旧宿主与老 `CarrierOperation` 台账必须 100% 向后兼容。
4. `handoff-skill.ts` 正文字符预算为**单一 4200 字符**（测点：`skill.content` 的字符数），不得放宽：日常改动须在预算内等量精简；上调预算须通过**三问准入**（① 新内容是否只能由交接卡承载；② 能否从其它段等量删减；③ 是否有正反例断言 + 变异证据锁住新口径），通过后仍须在 `CHANGELOG.md` 记录理由并经**作者批准**。
5. 自动化全绿不等于生产人工视觉/真机验收通过，交付报告必须显式分开。

---

## 3. 架构全景（M1–M5 五模块正交设计）

```mermaid
flowchart TD
    UI["M5 · 对话框(DSH工作树+基础分支) & 完工合并确认卡"] -->|"只读探测"| Repo["M3 · guard.repo / guard.preflight"]
    UI -->|"L2 准备(不建.guard/worktrees)"| Prep["M1 · create.ts / schema.ts (worktreePending=true)"]
    UI -->|"anchor.start / carrier.start"| Ctrl["M2 · redline-session-control.ts"]
    Ctrl -->|"1. agents.create(preset+section)"| Agent["DSH Agent + Session"]
    Ctrl -->|"2. permissionPresets.set"| Agent
    Ctrl -->|"3. 幂等 ctx.get('worktrees').create"| DSHWT["DSH WorktreeService (.agents/worktrees/)"]
    DSHWT -->|"返回 path/branch/baseCommit/repositoryRoot"| Final["M2 · 回写 run.json & tasks.json + 重算 baselineDirty"]
    Final -->|"4. attachSupervisor(created.path) / 落 L1 卡"| Sup["Goal Supervisor / L1 Side-Eval"]
    Sup -->|"5. followup + armSupervisorGoal"| Agent
    Sup -->|"全部任务 DONE -> status=completed"| UI
    UI -->|"6. guard.merge.preview(只读 merge-tree)"| Merge["M4 · merge.ts 零污染合并引擎"]
    UI -->|"7. 人类点确认 -> guard.merge.apply(CAS token)"| Merge
    Merge -->|"已检出: merge --no-ff (异常 abort) / 未检出: commit-tree + CAS update-ref"| Git["本地目标分支 dev / main (0 push, 0 tag)"]
```

---

## 4. 详细模块规范（DeepSeek 精确实施依据）

### M1 · DSH 工作树适配层、Schema 扩展与向后兼容

#### 4.1 结构化宿主适配（`src/host/dsh-worktree.ts`，新增）

- **严禁 import `@deepseek-ai/dsh-experimental-worktree`**。定义极简结构化接口（对照本机 `0.2.3-alpha.3` 实测签名）：
  ```ts
  export interface DshCreatedWorktree {
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly repositoryRoot: string
  }
  export interface DshCreateWorktreeRequest {
    readonly name?: string
    readonly from?: string
    readonly fetch?: boolean
  }
  export interface DshWorktreeServiceFace {
    create(agent: unknown, request?: DshCreateWorktreeRequest, signal?: AbortSignal): Promise<DshCreatedWorktree>
    enter?(agent: unknown, request: { readonly name: string }, signal?: AbortSignal): Promise<unknown>
  }
  ```
- 提供纯工具函数：
  - `dshWorktreeServiceOf(ctx)`: 通过 `ctx.get?.('worktrees')` 提取并核验 `typeof face?.create === 'function'`，否则返回 `undefined`。
  - `isSafeBaseBranchRef(ref: string)`: 校验 `from` 分支名（非空、≤ 120 字符、禁止前导 `-`、禁止空白/控制字符/`..`/`~`/`^`/`:`/`\`/`@{`/连续 `//`/尾部 `.lock` 或 `/`）。
  - `readSessionCreatedWorktrees(ctx, sessionId)`: 优先读活会话 `worktree` 投影或 `sessionQuery.observeSession`（务必 `dispose`）中 `plugin:worktree/created` 记录，校验四字段均为非空字符串，返回 `readonly DshCreatedWorktree[]`；任何异常降级返回 `[]`，永不抛死。
- **可选 `forgePanel` 面（T1，仅点亮 UI，不创建检出）**：同样禁止 import；只做运行期结构化探测：
  ```ts
  export interface DshForgePanelFace {
    requestWorktree(session: unknown, from: string | null, name: string | null, signal: AbortSignal): Promise<void>
    cancelWorktree?(session: unknown, signal: AbortSignal): Promise<void>
  }
  export function dshForgePanelOf(ctx: unknown): DshForgePanelFace | undefined
  ```
  - `dshForgePanelOf` 只在 `ctx.get('forgePanel')` 是对象且 `requestWorktree` 可调用时返回 face；缺服务、缺方法、服务注册抛错一律 `undefined`，宿主行为与引入前逐字相同。
  - `control.start` 只在**真的会创建**检出时调用 `requestWorktree`，位置在 `permissionPresets.set` 之后、`worktrees.create` **之前**：`from` 为空/缺省传 `null`，否则传**完整 ref** `refs/heads/<from>`；`name` 为空/缺省传 `null`（由宿主生成），否则传分支名。复用已有检出既不点亮也不取消。
  - 创建失败或返回非法检出时 best-effort `cancelWorktree(session, signal)`；cancel 缺失或自身抛错被吞掉，用户看到的仍是原 `worktree-create-failed:<cause>`。
  - 该面只影响侧栏分支图标、悬浮卡、Diff 基准与恢复；检出仍由 `worktrees.create` 创建。**零静态 import，也不进 `inject`。**

#### 4.2 Schema 与存储扩展（`schema.ts`、`create.ts`、`run-location.ts`、`redline-anchor-store.ts`）

1. **`GuardState.worktree`（向后兼容扩展）**：
   ```ts
   export type WorktreeMode = 'dsh' | 'plugin'

   readonly worktree: {
     readonly enabled: boolean
     /** 缺失时按历史行为解释为 'plugin'（老台账兼容）。 */
     readonly mode?: WorktreeMode
     /** true 表示 guard.prepare 已登记待创建，等待 control.start 调 worktrees.create。 */
     readonly pending?: boolean
     readonly path?: string
     readonly branch?: string
     /** 用户选择的基线分支/提交（如 dev / main），省略则 HEAD。 */
     readonly from?: string
     /**
      * 这一轮启动时所在的分支（T3，`docs/23` §4.2）。
      * 显式 `from` 优先；否则是 prepare 那一刻源仓 HEAD 的分支名。
      * detached HEAD / 未出生分支 / 非 git 仓库 → 键缺席；老台账同样缺席。
      */
     readonly originBranch?: string
     readonly baseCommit?: string
     readonly repositoryRoot?: string
   }
   /** 最近一次经人工确认成功的本地合并记录（可选）。 */
   readonly merged?: {
     readonly from: string
     readonly fromSha: string
     readonly to: string
     readonly toSha: string
     readonly mergeSha: string
     readonly at: number
     readonly targetWorktreePath?: string
   }
   ```
2. **`RunMeta`（向后兼容扩展）**：
   - `readonly worktreeMode?: WorktreeMode`
   - `readonly worktreePending?: boolean`
   - `readonly sourceWorkspace?: string`（记录源项目根目录，用于延迟创建与迁移归属校验）
   - `setup` 扩展可选：`readonly worktree?: boolean`；`failedStep` 增加 `'worktree'`。
3. **`GuardEvent` 追加 2 个事件成员**：
   - `{ readonly type: 'worktree.created'; readonly at: number; readonly mode: WorktreeMode; readonly path: string; readonly branch: string; readonly baseCommit: string; readonly repositoryRoot: string }`
   - `{ readonly type: 'run.merged'; readonly at: number; readonly from: string; readonly fromSha: string; readonly to: string; readonly toSha: string; readonly mergeSha: string; readonly targetWorktreePath?: string }`
4. **`PrepareRunInput` & `prepareGuardRun` 行为**：
   - 新增可选字段：`readonly worktreeMode?: WorktreeMode`、`readonly worktreeFrom?: string`。
   - 若 `worktreeFrom` 提供但未通过 `isSafeBaseBranchRef` → 抛出明确错误。
   - 当 `wantWorktree` 为真：
     - 解析有效模式：显式 `'plugin'` → `'plugin'`；显式 `'dsh'` → 强制要求 `mode === 'plugin-data'`（否则抛出明确错误：`dsh worktree requires plugin-data storage`）；未显式指定时，若调用方标明 DSH 服务可用且 `mode === 'plugin-data'` → `'dsh'`，否则 `'plugin'`。
     - **`'dsh'` 模式**：**绝对不创建 `.guard/worktrees/<runId>`、绝对不改 `.git/info/exclude`、绝对不调 `createRunWorktree`**！在 `plugin-data` 写入台账：`state.worktree = { enabled: true, mode: 'dsh', pending: true, branch: 'guard/' + runId, ...(from ? { from } : {}) }`，`meta.workspace = cwd`，`meta.sourceWorkspace = cwd`，`meta.worktreeMode = 'dsh'`，`meta.worktreePending = true`。`PreparedRun` 返回 `{ runId, root, storageMode, label, files, worktreeMode: 'dsh', worktreePending: true, worktreeBranch: 'guard/' + runId, ...(from ? { worktreeFrom: from } : {}) }`（不返回虚假 `worktreePath`）。
     - **`'plugin'` 模式**：100% 保持既有行为。
   - **新增 `finalizeDshWorktreeRun(input)`（`create.ts` 导出）**：
      - 在 store 锁内原子完成：① 校验 `runId` 匹配；② 用 `dirtyHashes(created.path, '')` 重新计算新工作树的 `baselineDirty`（彻底清除源仓库脏文件污染）；③ 更新 `tasks.json` 的 `worktree`（`pending: false`、写入 `path`/`branch`/`baseCommit`/`repositoryRoot`）与 `baselineDirty`（及每任务 `perTaskBaseline`）；④ 更新 `run.json`（`workspace: created.path`、`sourceWorkspace: created.repositoryRoot`、`worktreePending: false`、`setup.worktree: true`）；⑤ 追加 `worktree.created` 事件。
      - **`originBranch` 是"移动"而不是"重算"**：prepare 时由 `originBranchOf` 冻结（显式 `worktreeFrom` 优先，否则用 `repoFacts().branch` 读源仓 HEAD 分支；detached/unborn/非 git 返回 `undefined`），prepare 重试读取既有台账并保留旧值；finalize 只把它原样写入新检出台账，不按 `created.path` 的当前分支重算。
5. **L1 规则卡扩展（`src/host/redline-anchor-store.ts`）**：
   - `L1AnchorCard` 新增可选字段：`readonly worktreeBranch?: string`、`readonly repositoryRoot?: string`（老卡片缺省仍合法可读）。

---

### M2 · 会话创建、延迟工作树编排、迁移打通与冷启恢复

#### 4.3 `redline-session-control.ts` 精确编排时序（解决 R1/R2/R5/R6）

`CarrierSessionRequest` 新增可选字段：
```ts
readonly dshWorktree?: {
  /** L2 固定为 `guard/<runId>`；L1 省略由 DSH 自动生成。 */
  readonly name?: string
  /** 可选基础分支（如 `dev` / `main`），省略即当前 HEAD。 */
  readonly from?: string
}
```
`CarrierStartResult` 新增可选回传字段（便于 `anchor.start` 持久化 L1 规则卡）：
```ts
readonly createdWorktree?: DshCreatedWorktree
```

**前置脏源闸门（T2）**：`anchor.start`（`wantsL1Worktree` 或 L2 `pendingDshWorktree`）与 `guard.prepare`（`input.worktree === true`）必须在下面 7 步与任何台账/分支写入**之前**调用 `dirtyRefusalOf(sourceCwd)`。`git status` 无法完成，或存在 staged / unstaged / untracked 的**人的**内容 → 直接 `badRequest`（文案含最多 10 个路径 + 一条修复建议），零会话、零 `worktrees.create`、零 `guard/<runId>` 分支、零台账写入，**绝不回落到源项目**。仓库根的 `.guard/` 与 `docs/guard/` 是插件自己的记录，不计入脏内容；`guard.preflight` 用同一个 probe 先亮红灯。

当 `request.dshWorktree !== undefined` 时，`control.start` 严格按以下 **7 步原子顺序**执行（`anchor.start` 与 `carrier.start` 共用同一链路）：

1. **前置能力校验（零副作用）**：校验 `dshWorktreeServiceOf(ctx)` 存在，缺失立即返回 `{ ok: false, state: 'unknown', cause: 'worktree-service-unavailable' }`，**不创建会话**。
2. **创建/恢复会话（仅挂 preset 与冻结卡 section）**：
   - `meta: { cwd: sourceCwd, agentPreset }`（header 永留源项目，保持侧边栏分组）。
   - `setup(agentCtx, agent)` 中记录 `capturedAgentCtx = agentCtx`，挂载 preset 与冻结卡；**此时不调用 `attachSupervisor`**（等待工作树路径确定！）。
3. **先设权限预设（解决沙箱策略顺序问题）**：若 `request.permissionPreset` 存在，在 `worktrees.create` **之前**调用 `permissionPresets.set(agent.session, request.permissionPreset)`。
4. **幂等创建 DSH 工作树**：
   - 先查幂等条件：① 若 `guardRunId` 对应 `tasks.json` 已有 `worktree.pending === false && worktree.path`，或 ② `readSessionCreatedWorktrees(ctx, carrierId)` 已存在匹配本会话的记录且目录存在 → 直接复用，确保 `workingDirectory` 已指向该 `path`，**绝不二次调用 `worktrees.create`**；
   - 否则调用 `created = await worktrees.create(agent, { ...(name ? { name } : {}), ...(from ? { from } : {}) })`；
   - **失败隔离**：任何异常（含 `WORKTREE_ALREADY_EXISTS`/`WORKTREE_INVALID_ARGUMENT`/`WORKTREE_TIMEOUT`/`WORKTREE_COMMAND_FAILED`）→ 若有 `guardRunId` 则调 `markSetupFailed(sourceCwd, guardRunId, 'worktree', msg, home)`；立即返回 `{ ok: false, state: 'unknown', cause: 'worktree-create-failed:' + msg }`，**绝不挂载督导、绝不发送首条消息、绝不激活 goal**！
5. **回写 L2 台账与刷新基线**：若有 `guardRunId`，调 `finalizeDshWorktreeRun({ home, runId: guardRunId, created })` 并把有效目录切换为 `effectiveCwd = created.path`。
6. **挂载 L2 督导（此时目录已 100% 确定）**：调用 `attachSupervisor({ ctx, agentCtx: capturedAgentCtx ?? agent.ctx, agent, runId: guardRunId, cwd: effectiveCwd })`；若挂载失败则 `markSetupFailed(effectiveCwd, guardRunId, 'anchors', msg, home)` 并返回失败，**不发首消息**。
7. **校验模型/预设 → `workspace.attachSession`（按 `sourceCwd`）→ 重命名标题 → 发送 `followup` → `armSupervisorGoal({ cwd: effectiveCwd, runId })`**。

#### 4.4 `anchor.start` 与 `carrier.plan` / `carrier.start` 全链路接线

1. **L1 带规则会话开启 DSH 工作树**：
   - `anchor.start` 接受可选 `worktree?: boolean` 与 `worktreeFrom?: string`（仅当 `guardRunId === ''` 且 `guardTier !== 'none'` 时允许；L0 传 `worktree: true` 返回 `badRequest`）。
   - `control.start` 成功后，若 `result.createdWorktree` 存在，持久化 L1 规则卡时将 `cwd` 记为 `result.createdWorktree.path`，并记录 `worktreeBranch` 与 `repositoryRoot`；随后 `mountL1RuntimeForFreshSession` 立即挂载 Side-Eval。
2. **L2 督导会话（`anchor.start`）**：
   - 读取 `run.json`：若 `meta.worktreeMode === 'dsh' && meta.worktreePending === true`，不再要求 `guardWorktreePath` 已存在于磁盘；向 `control.start` 传递 `dshWorktree: { name: state.worktree.branch ?? 'guard/' + guardRunId, ...(state.worktree.from ? { from: state.worktree.from } : {}) }`。
   - 若为历史 `'plugin'` 模式 worktree run，完全沿用既有 `guardWorktreePath` 校验与 `projectCwd` + `workingDirectory.set` 路径。
3. **迁移弹窗打通工作树（`carrierGuardOf` + `CarrierExecutionInput` + `redline-carrier-recovery.ts`）**：
   - **L0 可选 DSH 工作树（T4）**：`carrierGuardOf` 在 `guardRunId` 缺省（L0 / none）且 `worktree === true` 时接受工作树意图，但只在 `dshWorktreeServiceOf(ctx) !== undefined` 时成立；缺服务返回明确 `badRequest`，**没有** `.guard/worktrees` 回落。`worktreeFrom` 在写任何台账/会话之前用 `isSafeBaseBranchRef` 校验。`anchor.start` 的 L0 路径仍拒绝 `worktree:true`（L0 迁移走 `carrier.plan/start`，不走锚定会话）。
   - `carrierGuardOf` 查找 `guardRunId` 时允许 3 种合法归属（其余跨仓/他会话 run 一律硬拒）：
     1. 常规 run 或待创建 DSH worktree run：`locateRunRoot({ cwd: sourceCwd, runId, home, workspace: sourceCwd })` 命中（且若为待创建 DSH run，`meta.sourceWorkspace === sourceCwd`）；
     2. 源会话当前工作目录本身在工作树内：`effectiveCwd = effectiveCwdOf(ctx, sourceAgent.session, sourceCwd)` 且 `locateRunRoot({ cwd: effectiveCwd, runId, home, workspace: effectiveCwd })` 命中；
     3. 源会话日志 `plugin:worktree/created` 记录的某 `created.path` 下命中 `locateRunRoot`（且 `created.repositoryRoot` 与源会话同仓）。
   - `CarrierExecutionInput` 新增可选字段（旧台账无此字段原样可读）：
     - `readonly projectCwd?: string`
     - `readonly dshWorktree?: { readonly name?: string; readonly from?: string }`
   - 确认 token（`carrierTaskFingerprint`）纳入 `dshWorktree` 序列化摘要；恢复路径 `redline-carrier-recovery.ts` 完整透传 `projectCwd` 与 `dshWorktree`（且因步骤 4 幂等，冷恢复绝不重复建工作树）。
4. **冷启恢复与目录被归档清理的防崩溃处理**：
   - `watchSessionGuards` 在 `agent/created` 仍经 `effectiveCwdOf` 找到 `created.path` 对应的 L2 run 或 L1 规则卡自动挂载；
   - 若工作树目录在磁盘已不存在（如被外部删除或归档回收），`findSupervisorRun` / `watchSessionGuards` 绝不静默回落到 `sourceCwd` 执行，而是在状态卡标记 `worktreeMissing: true` 并保持只读提示。

---

### M3 · `guard.repo` 扩展与 `guard.preflight` 工作树预检

1. **`guard.repo`（`git.ts` `repoFacts` + `redline-channel.ts` `readGuardRepo`）**：
   - 新增只读字段（全部可选向后兼容）：
     - `worktreeServiceAvailable: boolean`（`dshWorktreeServiceOf(ctx) !== undefined`）
     - `localBranches: readonly string[]`（最多 50 个本地分支，`current`、`dev`、`main`/`master` 置顶排序）
     - `mergeTargets: readonly { readonly branch: string; readonly checkedOutAt?: string }[]`（仅包含当前仓库实际存在的受支持合并目标：`dev`、`main`、`master`、`defaultBranch`）
     - `mergeTargets` 的顺序（T3）：合法的 `originBranch` 置顶（本地存在、形状安全、不是运行分支、不是 `guard/*`），其余目标去重后保留。
     - `dirty?: boolean` / `dirtyFiles?: readonly string[]`（T2）：`git status --porcelain=v1 -z --untracked-files=all` 的只读结果；staged / unstaged / untracked 全算，rename 同时列目标与源文件，去重排序。**仓库根 `.guard/` 与 `docs/guard/` 不计入**（插件自己的台账/兼容检出）；非 git 仓库两个键都缺席（不伪造 `false`/`[]`）；`git status` 失败 → `dirty: true` 且 `dirtyFiles: []`（fail-closed「无法确认」）。
2. **`guard.preflight` 新增第 7 项只读检查 `worktree.service`**：
   - 当请求未勾选 `worktree` → `level: 'gray'`（未启用独立工作树，跳过）；
   - 当勾选 `worktree`：
     - **先判脏源（T2）**：`dirtyRefusalOf(ownerCwd)` 非空（有人的未提交内容，或 `git status` 失败）→ **`level: 'red'`**，详情列出文件与修复；这一步优先于下面的基础分支/分支占用/池提示，红灯不得被绿灯或黄灯覆盖。
     - 若指定了 `worktreeFrom` 且该本地分支/提交不存在（或格式非法）→ **`level: 'red'`**（阻止发车，给出可选本地分支列表）；
     - 若 `guard/<runId>` 本地分支已存在 → **`level: 'red'`**（提示刷新 runId 避免冲突）；
     - 若 `dshWorktreeServiceOf(ctx)` 可用且存在 `dshHome` → **`level: 'green'`**（将使用 DSH 原生工作树池，支持归档回收）；
     - 若 `worktrees` 服务不可用 → **`level: 'yellow'`**（将回落插件内置 `.guard/worktrees` 目录，无归档自动回收）。
   - 仍然保持 100% 只读、0 磁盘写入、0 进程副作用。
   - **依赖安装提示（T5）**：勾选工作树时，在该行 `detail` 末尾追加一条提示，但**不改变灯色**：源仓有 `package.json` 且命中锁文件 → 给出对应命令（`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`；`package-lock.json` → `npm ci`；`yarn.lock` → `yarn install --frozen-lockfile`；`bun.lockb`/`bun.lock` → `bun install --frozen-lockfile`）；有 manifest 无锁文件 → 说明依赖未冻结、需要一次联网安装；无 `package.json` → 不提示。未勾选工作树时该行与历史逐字相同（gray，无安装提示）。
3. **`guard.preflight` 只读静态体检（T5）**：
   - `probes.commands`：先过 `shellishProbeArg`（与 `create.ts` 冻结探针时同一个判据）。参数含 shell 操作符（`$(...)`、反引号、换行、`&&`、`||`、`>>`、`&>`、`>`、`<`、`;`、`|` 等）→ **red**；仅边缘引号问题 → **yellow**；再静态解析 `node <script>`（脚本文件必须存在）与 `pnpm <script>` / `pnpm run <name>`（必须出现在运行目录 `package.json` 的 `scripts` 中）→ 缺失为 **red**；`package.json` 缺失/非法 JSON 无法核对时 **yellow**；`pnpm exec` / `pnpm test` / `pnpm install` 等子命令不当成脚本名。
   - `tasks.scope`：`isBroadScopePath` 判定为整仓（`**`、`*` 等）→ **yellow**；scope 首段为 `.git` → **yellow**（`.github/**` 不受影响）；合法但尚未创建的新目录仍 **green**（详情点名将新建）。
   - 新增 `rules.acceptance`：全局验收为空，或某个任务**显式**传了空 `acceptance` → **yellow**；不传该字段的任务不告警。该行只在有话可说时追加，旧调用方仍是历史七行。
   - 以上全部只读：不执行探针、不跑包管理器、不写文件、不建会话；红灯仍是 `ok: true` 下的诊断结果，不是 RPC 失败。

---

### M4 · 完工人工确认合并引擎（`src/host/goal-supervisor/merge.ts`，新增）

#### 4.5 严格准入与零污染协议

**触发与授权原则**：仅由人类在 UI 明确点击并确认，经插件私有 channel（`guard.merge.preview` / `guard.merge.apply`）执行。**严禁注册模型工具、严禁在任务完成时自动合并、严禁执行 `push`/`tag`/`publish`/`branch -D`/`worktree remove`/`checkout`。**

1. **硬前置准入条件（缺一不可）**：
   - 运行属于该 `sessionId`（`ownershipGate` 通过）且当前无开启轮次（`anchorGate` 通过）；
   - `state.status === 'completed'` 且 `meta.phase === 'completed'` 且 `state.tasks.length > 0` 且所有任务 `status === 'DONE'`；
   - `state.worktree.enabled === true` 且 `typeof state.worktree.branch === 'string'` 且 `state.worktree.branch !== ''`；
   - `targetBranch` 必须满足：① 通过 `isSafeBaseBranchRef`；② 不等于 `sourceBranch`；③ 不以 `guard/` 开头；④ 属于仓库合法本地合并目标集合（`['dev', 'main', 'master']`、`repoFacts.defaultBranch`，以及台账里冻结的 `originBranch`，且本地 `refs/heads/<targetBranch>` 确实存在）；
   - **`originBranch` 不得成为旁路（T3）**：合并引擎对 `originBranch` 重新应用同样的三条硬拒绝（安全 ref、非运行分支、非 `guard/*`）后，才把它加入允许集合；手改台账不能凭这个字段扩大目标。`originBranch` 缺席（老台账 / detached HEAD）时集合与历史逐字相同，只认 `dev` / `main` / `master` / `defaultBranch`。
   - 源工作树（`runCwd`）排除台账目录后**无未提交改动**（否则 `reasonCode: 'source-dirty'`，防止漏合并未提交文件）。
2. **只读预览（`guard.merge.preview`）**：
   - 确定仓库根（`git rev-parse --git-common-dir` / `repositoryRoot`）；
   - 读取 `sourceHeadSha = rev-parse refs/heads/<sourceBranch>` 与 `targetHeadSha = rev-parse refs/heads/<targetBranch>`；
   - 计算 `aheadCount = rev-list --count <targetSha>..<sourceSha>`；若 `aheadCount === 0`（或 `merge-base --is-ancestor <sourceSha> <targetSha>`）→ `canMerge: false, reasonCode: 'already-merged'`；
   - 用 `git worktree list --porcelain -z` 查找 `refs/heads/<targetBranch>` 是否已检出到某个 worktree `W`：
     - **若已检出到 `W`**：检查 `W` 的 `git status --porcelain=v1 -z --untracked-files=all` 是否为空，且检查 `git -C W rev-parse --git-path MERGE_HEAD` / `REBASE_HEAD` / `CHERRY_PICK_HEAD` 均不存在；若脏或处于中间态 → `canMerge: false, reasonCode: 'target-dirty', dirtyFiles`；
     - **若未在任何 worktree 检出**：标记 `targetWorktreePath: undefined`（采用无工作树 CAS 合并路径，**绝不切换用户其他检出的分支**）。
   - **零写入冲突预检**：执行 `git merge-tree --write-tree --name-only <targetSha> <sourceSha>`（Git ≥ 2.38 原生支持，本机实测 2.50.1，纯对象库计算，磁盘工作区零修改）：
     - 退出码 `1` → 解析冲突文件列表，返回 `canMerge: false, reasonCode: 'conflict', conflictFiles`；
     - 退出码 `0` → 预检通过，`canMerge: true, reasonCode: 'ready'`！
   - 生成确定性防篡改令牌 `mergeToken = stableFingerprint(JSON.stringify({ runId, sourceBranch, sourceHeadSha, targetBranch, targetHeadSha }))`；
   - 生成可直接复制到终端的精确手动命令预览 `commandPreview`（如已检出则为 `git -C "<W>" merge --no-ff <sourceBranch>`；未检出则为 `git checkout <targetBranch> && git merge --no-ff <sourceBranch>`）。
3. **人工确认执行（`guard.merge.apply`）**：
   - 必填参数：`{ sessionId, runId, targetBranch, mergeToken, confirm: 'merge' }`；缺 `confirm: 'merge'` 或 `mergeToken` 立即返回 `badRequest`（零 git 写调用）。
   - 串行双锁：`withSessionLock(sessionId)` + `withRepoMergeLock(commonGitDir)`，杜绝双标签页或并发合并抢占 `.git/index.lock`。
   - **锁内全量重验（防 TOCTOU）**：重跑一次完整预览，核对新算出的 `mergeToken === call.mergeToken`；若源或目标 HEAD 已变动 → 返回 `REDLINE_ERROR.conflict`（提示重新预览，零写入）；若不再满足 `canMerge` → 返回对应结构化错误与冲突/脏文件清单（零写入）。
   - **执行本地合并（严格白名单命令）**：
     - 合并提交信息：`merge(guard): ${sourceBranch} into ${targetBranch} (run ${runId})`
     - **分支 A（目标已检出在干净 worktree `W`）**：
       - 执行 `git -C W merge --no-ff --no-edit -m <msg> <sourceBranch>`；
       - 若非 0 退出（极端并发冲突/hook 拒绝）：立即执行 `git -C W merge --abort`，验证 `W` 恢复干净，返回结构化失败与冲突清单（**保证 `W` 字节零残留**）；
       - 成功则读取 `mergeSha = git -C W rev-parse HEAD`。
     - **分支 B（目标未检出在任何 worktree）**：
       - `treeSha` 来自锁内刚通过的 `git merge-tree --write-tree <targetSha> <sourceSha>`；
       - 执行 `git commit-tree <treeSha> -p <targetSha> -p <sourceSha> -m <msg>` 拿到 `mergeSha`；
       - 执行原子 CAS `git update-ref refs/heads/<targetBranch> <mergeSha> <targetSha>`（若期间 ref 被外部改写，CAS 自动失败且零破坏）。
   - **落盘审计**：在 `store` 锁内写入 `state.merged` 与 `state.jsonl` 的 `run.merged` 事件；返回更新后的 `SupervisorStatusSummary` 与 `{ mergeSha, sourceBranch, targetBranch, targetWorktreePath }`。
   - **强制白名单审计（单测必须拦截并断言）**：合并模块全生命周期只允许调用只读探查命令与上述受控本地合并命令（`merge --no-ff` / `merge --abort` / `merge-tree` / `commit-tree` / `update-ref`），**`push` / `tag` / `reset` / `clean` / `checkout` / `branch` / `worktree remove` 调用次数恒为 0**。

**合并后的主仓重建（必须人工执行）**：合并只更新目标分支里被 git 跟踪的文件；`lib/` 被 `.gitignore` 忽略，guard 只在自身 worktree 里构建。合回 `dev` / `main` 后，必须在**主仓**执行 `pnpm exec tsdown` 重建 `lib/`，再重启生产 `dsh web`——合并本身不会重建主仓的构建产物。

---

### M5 · 客户端 UI、状态卡、技能与双语文档

#### 4.6 客户端交互契约

1. **创建弹窗（`childCard.tsx`：新建带规则对话 L2 & 迁移弹窗 L0/L2）**：
    - **工作树选项：L2 共用两布局，L0 迁移仅 DSH 原生池（T4）**：
      - L2（新建带规则对话恒为 L2；迁移到 L2）按 `guard.repo.worktreeServiceAvailable` 动态区分文案：可用时「在 DSH 工作树中运行（共享池，归档自动回收）」；不可用时「在独立 worktree 中运行（兼容模式 `.guard/worktrees`）」。
      - L0 迁移在宿主提供 `worktrees` 服务时也显示同一个开关（措辞固定为 DSH 原生池，不按服务读数切换）；服务不可用时开关**禁用**并说明「不能回落 `.guard/worktrees`」，绝不发出工作树意图。历史 L1 迁移不提供该开关。
      - 勾选后展示**基础分支选择器（`worktreeFrom`）**：下拉项来自 `guard.repo.localBranches`（默认当前分支，例如 `dev` 或 `main`），避免误从错分支开工作树。
      - **脏源拦截（T4）**：新建规则弹窗读到 `repo.dirty === true` 时，列出前 6 个 `dirtyFiles` 与总数，给「重新检查」按钮（每次点击只发一次 `guard.repo`，失败保留旧清单并显示宿主原文），并**禁用创建**；体检面板的「仍要发车」也不能绕过这条事实。`dirty` 缺省（旧宿主）时不显示、不改变历史行为。
      - **工作树文案精简（T4）**：标题只保留「是什么 + 回收方式」，hint 只留共享池 / 归档回收 / 不会自动合入；zh/en 同步。
    - **迁移弹窗 L2**：支持勾选工作树并选择基础分支，走 `guard.prepare(worktree:true, worktreeFrom)` → `carrier.plan(guardTier:'supervised', guardRunId)` → `guard.preflight` → `carrier.start`。
    - **迁移弹窗 L0（T4）**：宿主有 `worktrees` 服务时可勾选工作树并选基础分支，`carrier.plan/start` 直接带 `worktree:true` / `worktreeFrom`（没有台账可准备，也**没有** `.guard/worktrees` 回落）；无服务时开关禁用并说明原因。该路径的 `guard.preflight` 仍会把脏源判红，但硬拒绝只发生在带台账的 `guard.prepare` / `anchor.start`。
    - **Preflight 面板**：新增 `worktree.service` 绿/黄/红/灰展示行。
2. **督导状态卡（`contextView.tsx`）**：
    - `SupervisorSummary` 新增可选字段：`worktreeMode?: 'dsh' | 'plugin'`、`worktreeMissing?: boolean`、`merged?: { from, to, mergeSha, at }`、`mergeTargets?: readonly { branch: string; checkedOutAt?: string }[]`、`originBranch?: string`（T3）。客户端只接受非空字符串；缺省 / 非法值不进入标签，卡片保持历史目标列表。
    - 当 `status === 'completed' && worktreeBranch !== undefined` 时，渲染**「任务已完成 · 合并确认」区**：
      - 若尚未合并：展示仓库实际存在的目标分支按钮；若目标列表首位等于 `originBranch`，按钮文案为**「合并回原分支 `<branch>`」**并加一条强调样式/数据属性，其余目标仍是「合并到 `<branch>`」。另提供「仅复制合并命令」；
     - 点击任一目标分支 → 调只读 `guard.merge.preview` → 弹出**显式合并确认对话框**，展示：
       - 源分支名 + 短 SHA + 领先提交数；
       - 目标分支名 + 目标工作树路径（或“本地未检出分支”）+ 短 SHA；
       - 实时预检状态：绿色就绪 / 红色冲突（逐条列出冲突文件）/ 黄色脏树（逐条列出脏文件）/ 灰色已合并；
       - 精确命令行预览 + 一键复制；
       - 醒目声明：**「仅执行本地 `--no-ff` 合并；不会 `git push`、不会打 `tag`、不会发布、不会删除源分支或工作树」**；
       - 仅当 `canMerge === true` 时启用「确认本地合并」按钮；点击「取消」零写入；
     - 合并成功后：展示「已合并到 `<target>`（`<shortSha>`）」徽标；若后续工作树又无新提交，不再重复合并同一 `(target, sourceHeadSha)`。
   - 若 `worktreeMissing === true`：显示醒目只读提示（工作树目录已被外部移除或归档清理，不可继续合并/回滚）。
   - L1 卡片只展示规则状态与工作树分支徽标，**绝不渲染 L2 合并确认区**。
3. **样式、i18n 与隔离约束**：
   - 所有新样式使用 `redline-` 前缀与既有主题 token，通过 `css-closure.mjs` 与深/浅色 + 360px 窄屏检查；
   - 中英文 `locale` 同步完整，通过 `i18n-orphans.mjs`；
   - Client 端零 Host/Node runtime import，通过 `namespace-contract.mjs`。

---

## 5. 明确的非目标（Out of Scope，严禁顺手扩散）

1. **不做受控台账 CLI 脚本（`dsh-context-redline guard claim/notes`）**：属后续独立迭代，严禁顺手混入本次 PR。
2. **不暴露 `workspace-ignored` 存储模式 UI 开关**：继续保持内部支持与默认 `plugin-data`。
3. **不做自动 `git push` / 自动创建 PR / 自动删除源分支或 worktree**：删除/回收工作树由 DSH 归档回收或用户自行操作，本插件永不代删分支。
4. **不做跨仓库或任意自定义分支名合并**：合并目标严格限定本仓本地 `dev` / `main` / `master` / `defaultBranch`。
5. **不修改 DSH 宿主或 `@deepseek-ai/dsh-experimental-worktree` 源码**，不改 `~/.dsh/profiles/**`，不重启生产 `dsh web`。

# v4.3 规格：三域文件拆分、权限闭环与防丢防漂移执行规范

> [!NOTE]
> **目录布局参考（非运行期约束，2026-12-08）**：本文保留作为「域 A（仓库内业务与持久化证据）/ 域 B（`${runDir}` 运行台账）/ 域 C（临时目录）」的文件目录划分参考。文中早期的 4 KB / 7600 字符 / 400 B 等人为小上限已作废，不再作为后续开发的约束。历史关联参考：[AGENTS.md](<../AGENTS.md>)、[docs/12-user-guide.md](<12-user-guide.md>)、[docs/13-context-migration.md](<13-context-migration.md>)、[docs/archive/18-problem-register.md](<archive/18-problem-register.md>)、[docs/archive/23-dsh-worktree-and-merge-spec.md](<archive/23-dsh-worktree-and-merge-spec.md>)。
>
> **人类已冻结裁决（2026-12-01）**：
> 1. **基线**：`3d8911c`（14 文件：M9 矩阵验收、`redline/anchor-invalid` 与四条截断补强）已单独提交至本地 `dev`，本规格在其之上作为独立新批实施。
> 2. **`runDir/final-regression/` 裁决 = 方案 A**：`create.ts` 预建的 `${runDir}/final-regression/` 保持插件保留目录，**不**放宽 `GUARD_WRITABLE` 也不允许模型写入；所有需要留存、供判官查证并随完工合并进入主干的回归与扫描报告，统一落仓库内业务证据域 `evidence/<topic>/final-regression/`。
> 3. **主控与子模型分工**：执行本规格时，**主模型只负责规划、拆格、派发子模型（按写域互斥自主判断并行或串行）与双视角审查收口，不直接写业务代码**；子模型在分配的互斥写域内做 TDD 施工并回传磁盘证据。

---

## 1. 背景与必须消除的 6 个运行期盲区

将大文档/大上下文拆成「交接卡当目录页 + 分目录小文件按需读」方向正确，但仓库现行运行时存在 6 处硬约束；不先对齐就直接改文案，会导致模型撞守卫、判官判 `insufficient` 或合并后丢文件：

1. **`${runDir}/final-regression/` 无人可写**：`src/host/goal-supervisor/create.ts` 预建了空目录 `final-regression/`，但主会话严格模式白名单 `GUARD_WRITABLE`（`src/host/goal-supervisor/attach.ts`）只放行 `tasks/<ID>/notes.md`、`review/<单层>.md`、`requests/<单层>.json`；子会话护栏（`src/host/goal-supervisor/subagent-guard.ts`）在所有模式下物理禁写整个运行目录。
2. **子会话拒词与实际拦截自相矛盾**：`subagent-guard.ts` 的 `guardPathDenial` 在所有模式下物理禁写 `roots.root` / `docs/guard/**` / `.guard/**`（包含 `requests/*.json`），但 `scopeDenial` 与 `renderSubagentBoundary` 的提示语却让子会话去「写 `${runLabel}/requests/*.json`」，直接误导子会话反复撞墙。
3. **独立任务判官只读白名单有限**：`src/host/goal-supervisor/evaluator.ts` 的 `resolveToolTarget` 只允许读 ① `${evidenceRoot}/tasks/<当前taskId>/**`（绝对路径）与 ② 工作区内属于**当前任务 `scope`** 的文本文件（单文件上限 `TOOL_FILE_MAX_BYTES = 2 MB`，单次 120 行 / 6 KB）。放在 `${runDir}/review/`、`${runDir}/final-regression/` 或 `scope` 外的文件，判官一律拒读。
4. **默认 `plugin-data` 布局 + 独立 worktree 可能导致合并后丢文件**：新 L2 运行默认台账在 `<dshHome>/dsh-context-redline/runs/<runId>/`（仓库外）。督导每任务提交只 commit **当前任务 `scope` 内且未被 `.gitignore` 忽略**的文件；放在 `${runDir}`、`.guard/runs`、`logs/` 或被忽略目录的文件不会随完工合并回到 `dev`/`main`。
5. **命名踩踏与单层限制**：`src/host/goal-supervisor/milestone.ts` 固定写 `review/round-<n>.md`；`GUARD_WRITABLE` 的 `/^review\/[^/]+\.md$/` 不支持子目录也不支持 `.json`/`.txt`。
6. **预算硬红线**：`handoff-skill.ts` 正文目前 7591 字符，CI 硬断言 `<= 7600`（`tests/channel/handoff-skill.spec.ts`）；`execution-skill.ts` 预算 `<= 6000`；`renderSubagentBoundary` 硬预算 `400 B`。任何文案新增都必须等量精简，严禁放宽预算。

---

## 2. 边界与角色职责（能做什么 / 不能做什么）

### 2.1 本批白名单（允许做）

- 修正 `src/host/goal-supervisor/subagent-guard.ts` 的越界提示与边界声明（保留 `requests/` 路径信息以兼容既有测试，同时明确「由子会话回报主会话代写」），并补正反例与变异测试。
- 升级 `src/host/execution-skill.ts`（M1/M6 等条款）补齐三域落盘、1.5 MB 拆片、冷启三步恢复顺序与评审命名防踩踏，并补负例守卫。
- 升级 `src/host/handoff-skill.ts` 为「交接卡当目录页 + 域 A/域 B 路径分工」，等量精简确保 `HANDOFF_SKILL_CONTENT.length <= 7600`，并补正反例与变异测试。
- 在 `docs/12-user-guide.md` 增补「文件放哪里才不会丢 / 找不到」对照表；在 `CHANGELOG.md` 独立记本批本地增量；将本规格登记进 `scripts/check-docs.mjs` 的 `required` 列表（仅在 T4 完成且全部链接有效时加入，或确认 `check-docs` 通过）。
- 重建 `lib/`（`./node_modules/.bin/tsdown`）并跑齐全部机械门禁。

### 2.2 本批红线禁令（绝对不能做）

- **严禁**放开子会话写任何台账路径（`tasks.json`、`state.jsonl`、`TASKS.md`、`run.json`、`tasks/*/notes.md`、`review/*`、`requests/*`、`docs/guard/**`、`.guard/**`、插件运行目录）。
- **严禁**修改 `attach.ts` 放宽 `GUARD_WRITABLE` 去写 `final-regression/`（已冻结方案 A）。
- **严禁**把 L2 默认存储布局退回 `docs/guard/<runId>`。
- **严禁**触碰 `src/host/redline-channel.ts`（该文件 4680 行，拆分已排入独立零行为变化批次）。
- **严禁**修改冻结历史规范 `docs/21-*`、`docs/23-*` 与历史合同 `docs/19-*`。
- **严禁**放宽 `HANDOFF_SKILL_CONTENT <= 7600`、`EXECUTION_SKILL_CONTENT <= 6000`、`SUBAGENT_CONTEXT_BUDGET_BYTES = 400`、`TOOL_FILE_MAX_BYTES = 2 MB` 或削弱既有测试断言。
- **严禁**未经人类单独授权执行 `git commit`、`git push`、`git tag`、`pnpm publish`、改 `~/.dsh/profiles/**`、运行 `scripts/clean-lib.mjs`、重启生产 `dsh web`、删除 `.pnpm-store/`。
- **严禁**在未经过磁盘实测与真实退出码核对的情况下宣布通过；禁止将自动化通过报告为「生产视觉/真机验收通过」。

### 2.3 主控模型 vs 子模型分工纪律（必须执行）

| 角色 | 职责 | 禁止行为 |
|---|---|---|
| **主控模型（协调者 / 审查者）** | ① 先读本规格与当前 git 基线；② 判断任务依赖与写域互斥关系（T1 与 T2 写域互斥，可**并行派发两个子模型**；T3 依赖 T1/T2；T4 依赖 T3）；③ 每次派发必带 **6 项不可变 Brief**；④ 逐格做**双视角审查**（实现视角看 diff 与退出码 + 合同盲审对照 §5 判定表），任一缺口打回重派；⑤ 全部子格验收后由主控亲跑最终全量门禁并汇总磁盘证据。 | **禁止直接动手修改 `src/`、`tests/`、`docs/` 业务代码**（除必要收口外，所有 T1–T4 施工一律派子模型）；禁止采信子模型口头「已完成」；禁止把审查转包给子模型；禁止嵌套超过 2 层（主→子即可，不套孙）。 |
| **执行子模型（Worker Subagent）** | 严格在分配的**唯一写域**内按 TDD 执行：先写行为红灯 → 最小实现转绿 → 正反例 + 变异证据（改坏实现确认变红再恢复）→ 跑本格探针 + `tsc --noEmit` + `oxlint` → 回传「格 ID + 红灯原文 + 绿灯命令与真实退出码 + 变异证据 + diff 摘要 + 固定 4 问反查」。 | **严禁**触碰写域外文件；**严禁**执行 `git commit` / `checkout` / `merge` / `push` / `tag`；**严禁**用 `\|` 或 `tee` 掩盖退出码；**严禁**为凑绿而删减或弱化既有断言；发现需要改写域外文件时**立即停下回报主控**，不擅自越界。 |

---

## 3. 三大文件域与目录拆分规范（SSOT）

**判断一条文件放哪里的唯一问题**：*完工合并进 `dev`/`main` 之后，人或后续任务还要不要它？*

### 3.1 域 A：仓库内业务与持久化证据域（进 git、进 `scope`、随合并保留）

所有源码、测试、设计文档、任务交付报告、收尾回归与扫描结果，**必须**放在当前运行目录（工作区或独立 worktree）内，**必须**列入该任务的 `scope`，且**不得被 `.gitignore` 忽略**：

```text
<workspace-or-worktree>/
├── src/...                              # 源码（按任务互斥写域）
├── tests/...                            # 矩阵测试（按任务互斥写域）
├── docs/<topic>/
│   ├── index.md                         # 主题目录页（只放任务清单 + 子文件指针，≤ 4 KB）
│   └── <taskId>-<slug>.md               # 按任务拆分的设计/差异文档（单文件 ≤ 800 行）
└── evidence/<topic>/
    ├── <taskId>/                        # 每任务独占子目录（杜绝并发冲突与覆盖）
    │   ├── summary.md                   # 本任务结论 + 命令退出码 + 证据索引（≤ 4 KB）
    │   ├── probe-<name>.txt             # 原始文本输出（单文件 ≤ 1.5 MB；超限拆 .part1/.part2）
    │   └── shots/                       # 可选截图（视觉取证）
    └── final-regression/                # 独立收尾任务的专属 scope（不放在 runDir）
        ├── summary.md                   # 汇总结论与各报告指针（≤ 4 KB）
        ├── matrix.json                  # 结构化结果（≤ 1.5 MB）
        └── <check>-r<n>.txt             # 单项扫描日志（每项/每轮独立文件）
```

**单文件硬上限**：
- 索引 / 摘要（`index.md`、`summary.md`）：**≤ 4 KB**；
- 文本 / JSON 证据单文件：**≤ 1.5 MB**（为判官 2 MB `TOOL_FILE_MAX_BYTES` 留 0.5 MB 安全余量）；超限必须拆为 `summary.md` + `*.part1.txt` / `*.part2.txt` 或按模块拆分；
- 代码文件 > 800 行先用 `node scripts/symbol-index.mjs <file>` 定位再闭合切片读取。

### 3.2 域 B：督导运行台账域 `${runDir}`（插件所有、过程审计、**不随 git 合并**）

`${runDir}` 永远以动态锚点注入的路径为准（`plugin-data` 为绝对路径 `<dshHome>/dsh-context-redline/runs/<runId>`；`workspace-ignored` 为 `.guard/runs/<runId>`；`legacy-docs` 为 `docs/guard/<runId>`）。**严禁硬编码 `docs/guard/<runId>`。**

```text
${runDir}/
├── tasks.json                           # [仅插件写] 任务状态唯一真相源
├── state.jsonl                          # [仅插件追加] 事件日志
├── run.json                             # [仅插件写] 挂载与存储元数据
├── TASKS.md                             # [仅插件渲染] 视图（非权威）
├── probes/<taskId>.json                 # [仅插件写] 冻结探针
├── tasks/<taskId>/
│   ├── notes.md                         # [仅主会话追加] 结构化「## 完成声明」（≤ 4 KB）+ 域 A 证据指针
│   ├── claim.json                       # [仅插件派生] 4 KB 截断/哈希声明
│   └── evidence/<probe>-<ts>.log        # [仅插件写] 探针日志（判官可读）
├── review/
│   ├── round-<n>.md                     # [仅插件里程碑审计独占] 主会话禁覆盖
│   └── <taskId>-review-r<n>.md          # [仅主会话写] 主会话每轮审查（单层 .md，无子目录）
├── requests/
│   └── scope-<taskId>-<n>.json          # [仅主会话写] 扩范围申请（子会话上报、主会话代写）
├── final-regression/                    # [插件保留空目录 · 方案 A] 模型不写入
└── logs/                                # [仅插件写，.gitignore 忽略]
```

### 3.3 域 C：跨仓 / 外部只读参考域

- 允许只读任意本仓或跨仓参考文档（只读检索不设次数上限）。
- **严禁**把跨仓路径写入任务表 `scope` 或探针命令；跨仓参考需写明绝对路径并标注「只读参考，不进本仓交付」。

### 3.4 四方角色读写权限矩阵（对齐现行源码）

| 路径 | 插件督导 | 主会话（严格模式） | 主会话（提醒模式） | 子会话（所有模式） | 独立任务判官 | 随合并进主干 |
|---|---|---|---|---|---|---|
| 任务 `scope` 内源码 / `docs/` / `evidence/<topic>/<taskId>/**` | 读 + 通过时 commit | 禁写业务代码 | 纪律禁写（派子会话） | **读 + 写**（严格模式限本任务 scope） | **只读**（≤2 MB，120 行/6 KB 窗口） | **是**（非 ignored） |
| 仓库内非 `scope` 文件 | 读（检越界） | 只读 | 只读（改了判越界） | 只读（严格模式物理禁写） | **禁读** | 否 |
| `${runDir}/tasks/<ID>/notes.md` | 读 + 派生 `claim.json` | **仅追加**完成声明（≤4 KB） | **仅追加**完成声明 | **物理禁写** | 自动注入头 800 + 末声明 2400 | 否 |
| `${runDir}/review/<taskId>-review-r<n>.md` | 读 | **允许写**（单层 `.md`） | **允许写** | **物理禁写** | **不可读**（给判官看的进 `notes.md`/域 A） | 否 |
| `${runDir}/review/round-<n>.md` | **里程碑审计写** | **禁覆盖** | **禁覆盖** | **物理禁写** | 里程碑审计用 | 否 |
| `${runDir}/requests/scope-<ID>-<n>.json` | 读 + 审批 | **允许写**（单层 `.json`） | **允许写** | **物理禁写**（回报主会话代写） | 不读 | 否 |
| `${runDir}/final-regression/**` | 预建保留（方案 A） | **禁止写** | **禁止写** | **物理禁写** | **不可读** | 否 |
| `${runDir}/tasks/<ID>/evidence/*` | **仅插件写探针日志** | 只读 | 只读 | **物理禁写** | **只读**（绝对路径） | 否 |
| `${runDir}/{tasks.json,state.jsonl,run.json,TASKS.md}` | **仅插件写** | 只读 | 只读 | **物理禁写** | 冻结片段注入 | 否 |

---

## 4. 全场景防丢文件 / 防找不到文件保障矩阵（S1–S10）

| 场景 | 风险 | 强制规程 |
|---|---|---|
| **S1 · 三种存储布局**（`plugin-data` / `workspace-ignored` / `legacy-docs`） | 猜 `docs/guard/<runId>` 报 `ENOENT` | 永远只认动态锚点给的 `${runDir}`；交接卡绝不硬编码 `docs/guard/`。 |
| **S2 · 独立 Worktree + 完工合并** | 证据放 `${runDir}` 或未声明 `scope`，合并后主干丢失 | 需长期留存或验收必查的文档/证据一律放域 A + 进任务 `scope` + 不被 `.gitignore` 忽略。 |
| **S3 · 严格模式 vs 提醒模式** | 子会话写 `notes.md`/`review/`/`requests/` 或主会话写 `final-regression/` 撞守卫死循环 | 子会话只改本任务 `scope`，扩范围时在回复里回报主会话，由主会话写 `${runDir}/requests/scope-<ID>-<n>.json`；收尾回归放域 A `evidence/<topic>/final-regression/`。 |
| **S4 · 多任务并发批次** | 多任务共写同一报告文件引发 `scopesOverlap` 或覆盖 | 每任务独占 `evidence/<topic>/<taskId>/`；汇总单独设后置收尾任务（依赖前置全部任务）。 |
| **S5 · 单任务多轮打回/重试** | 覆盖上轮评审，或把万字日志贴进 `notes.md` 超 4 KB 截断 | 主会话按轮写 `${runDir}/review/<taskId>-review-r1.md`、`-r2.md`（不碰 `round-<n>.md`）；`notes.md` 只追加 ≤4 KB 声明 + 域 A 指针。 |
| **S6 · 压缩 / >60% 换气 / 宿主重启** | 凭记忆猜路径导致找不到文件或重做 | 固定三步恢复：① 读 `${runDir}/tasks.json`；② 读域 A `docs/<topic>/index.md`（若有）；③ 读当前 `${runDir}/tasks/<taskId>/notes.md` 与 `evidence/<topic>/<taskId>/summary.md`。 |
| **S7 · 任务回退（`rollback`）** | 误把旧轮审查/旧声明当新证据 | 回退前脏改动自动备份在 `rollback-backups/<runId>/*.patch`；重做时审查编号顺延（`-r<n+1>.md`），新声明写清最新证据路径与退出码。 |
| **S8 · 大文件（>800 行 / >4000 字 / >1.5 MB）** | 单次 `read` 截断漏读；判官报超 2 MB；卡片超 7600 字 | 代码先 `symbol-index.mjs` + 闭合切片；读到 `truncated` 必须补读完；证据单文件 ≤1.5 MB（超限分片）；大需求落 `docs/<topic>/`，交接卡与四字段只写路径指针。 |
| **S9 · `.gitignore` 与截图** | 证据落进忽略目录，合并后丢失 | 持久证据禁入忽略目录；若截图临时落在 `scope` 内忽略路径，须在 `summary.md` 注明「临时截图不入库，结论已落盘」。 |
| **S10 · 跨仓 / 换目录** | A 仓交接卡写 B 仓相对路径导致首条探针失败 | `scope`、探针与域 A 全部以运行目录为根；跨仓参考写绝对路径并注明只读。 |

---

## 5. 需求判定表（Oracle：验收唯一依据）

> **铁律**：本表是验收 oracle。每格必须有正例、反例与变异证据；实现与表冲突时先判断谁错，严禁为凑绿改表。

| 格 ID | 行为描述 | 输入 / 状态 | 期望结果 | 必须具备的负例与变异证据 |
|---|---|---|---|---|
| **G1** | 子会话越界拒词与边界声明消除自相矛盾 | 严格模式下受督导子会话写 `scope` 外文件；调用 `renderSubagentBoundary`；子会话尝试写 `${runLabel}/requests/scope-T1-1.json` | ① `scopeDenial` 仍包含 `${runLabel}/requests/` 与允许 `scope`（兼容既有测试），但明确写「向主会话汇报，由主会话写入 `${runLabel}/requests/*.json`」，不再说「请把申请写到」；② `renderSubagentBoundary` 仍 ≤ 400 B，改为「扩范围报主线写 requests/」；③ 子会话直接写 `${runLabel}/requests/scope-T1-1.json`、`review/T1-review-r1.md`、`final-regression/a.json` 仍全部返回 `SUBAGENT_DENIAL_LEDGER`。 | 负例：正则先自检能命中「请把申请写到」「扩范围写 requests/」，再断言实际输出零命中；变异：把 `guardPathDenial` 放开 `requests/` 或改回旧拒词 → 断言必须变红。 |
| **G2** | 交接卡升级为「目录页 + 三域小文件」且严守 7600 预算 | 读取 `HANDOFF_SKILL_CONTENT` | ① 明确大文档/扫描/回归报告落仓库内任务 `scope`（如 `evidence/<主题>/<任务ID>/` 或 `docs/`），交接卡只作目录页给路径指针；② 明确主会话评审记录落 `${runDir}/review/<任务ID>-review-r<n>.md`（不覆盖 `round-<n>.md`）、子会话不写台账、不写 `${runDir}/final-regression/`；③ `HANDOFF_SKILL_CONTENT.length <= 7600`（等量精简，不放宽预算），且所有既有断言保持全绿。 | 负例：自检正则能命中「让子会话写 review/」「写进 runDir/final-regression」「把万字文档粘贴进交接卡」，断言正文零命中；变异：删目录分工句或超 7600 → 变红。 |
| **G3** | 执行期技能补齐三域落盘、1.5 MB 拆片与冷启恢复顺序 | 读取 `EXECUTION_SKILL_CONTENT` | ① 写明持久化交付与证据落本任务 `scope` 且非 `.gitignore`，单文件 ≤ 1.5 MB（超限拆 `summary.md` + 分片）；② 写明换气/重启先读 `${runDir}/tasks.json` → 索引/当前 `notes.md` 与 `summary.md`；③ 写明主会话按轮写 `review/<taskId>-review-r<n>.md`（不覆盖 `round-<n>.md`），子会话不写台账（扩范围回报主会话代写）；④ `EXECUTION_SKILL_CONTENT.length <= 6000`。 | 负例：自检正则能命中「把所有轮次评审拼成同一文件」「子会话直接写 requests/」「超 2 MB 单个日志直接给判官」，断言正文零命中；变异：改弱任一条 → 变红。 |
| **G4** | 用户指南、变更日志与文档门禁收口 | `docs/12-user-guide.md`、`CHANGELOG.md`、`scripts/check-docs.mjs` | ① `docs/12-user-guide.md` 增补简明「文件放哪里才不会丢 / 找不到」三域对照表（含方案 A 说明）；② `CHANGELOG.md` 新增本批本地记录（不改写已提交的 v4.2 与 `3d8911c` 段落）；③ `scripts/check-docs.mjs` 将 `docs/25-file-layout-and-anti-drift-spec.md` 纳入 `required` 并全绿（20 份当前文档）；④ `src/host/redline-channel.ts` 零改动。 | 负例：`git diff -- src/host/redline-channel.ts docs/21-* docs/23-*` 必须为空；`node scripts/check-docs.mjs` exit 0；15 步 `release-check.mjs` 全绿。 |

---

## 6. 任务切分、精确代码落点与并行/串行编排

> **编排建议**：**T1 与 T2 写域完全互斥，主控可同时派发 2 个子模型并行施工**；T1/T2 双审通过后再派 T3；T3 通过后再派 T4；T4 通过后再派 T5（只跑门禁、只写结论文件）。

| 任务 | 依赖 | 唯一写域（白名单） | 禁止触碰 | 精确参考落点（先读再改） | 机械探针 |
|---|---|---|---|---|---|
| **T1**（G1） | `-` | `src/host/goal-supervisor/subagent-guard.ts`, `tests/channel/goal-supervisor-subagent.spec.ts` | `attach.ts`, `redline-channel.ts`, `handoff-skill.ts`, `execution-skill.ts`, `goal-supervisor-adversarial.spec.ts` | `subagent-guard.ts`：`scopeDenial`（约 L331–334）、`renderSubagentBoundary`（约 L449–464）、`guardPathDenial`（约 L222–235）；兼容 `goal-supervisor-adversarial.spec.ts:570` 对 `requests/` 的断言 | `pnpm exec vitest run tests/channel/goal-supervisor-subagent.spec.ts tests/channel/goal-supervisor-adversarial.spec.ts` |
| **T2**（G3） | `-` | `src/host/execution-skill.ts`, `tests/channel/execution-skill.spec.ts` | `redline-channel.ts`, `subagent-guard.ts`, `handoff-skill.ts` | `execution-skill.ts`：M1（大文件与截断补读）、M6（磁盘真相与换气）；预算 2097 → ≤6000 空间充裕 | `pnpm exec vitest run tests/channel/execution-skill.spec.ts` |
| **T3**（G2） | `T1,T2` | `src/host/handoff-skill.ts`, `tests/channel/handoff-skill.spec.ts` | `redline-channel.ts`, `subagent-guard.ts`, `execution-skill.ts` | `handoff-skill.ts`：当前 7591/7600（仅剩 9 字），必须做等量精简保留全部既有断言标记；严禁破坏已有 `handoff-skill.spec.ts` 任何断言 | `pnpm exec vitest run tests/channel/handoff-skill.spec.ts` |
| **T4**（G4） | `T3` | `docs/12-user-guide.md`, `CHANGELOG.md`, `scripts/check-docs.mjs` | `docs/21-*`, `docs/23-*`, `src/host/redline-channel.ts`, `src/**` | `docs/12-user-guide.md`「在 DSH 工作树中运行，完工后如何合并」之后增补一节；`scripts/check-docs.mjs` `required` 加 `docs/25-file-layout-and-anti-drift-spec.md` | `node scripts/check-docs.mjs` |
| **T5**（G4 收口） | `T1,T2,T3,T4` | `docs/anti-drift-gates.md`（只写门禁结论；`docs/` 顶层已存在，避免不存在的 `evidence/` 目录被 preflight 判黄） | `src/**`, `docs/21-*`, `docs/23-*`, `src/host/redline-channel.ts` | 汇总 T1–T4 的真实退出码与边界核查；不修代码 | `pnpm exec tsc --noEmit`、`pnpm exec oxlint`、`pnpm exec tsdown`、`pnpm exec vitest run`、`node scripts/check-docs.mjs` |

---

## 7. 最终验收硬门禁（主控收口必跑，逐项核对真实退出码）

完成 T1–T5 审查后，主控模型亲自按序执行并记录每条命令的**真实退出码**（禁止用管道/`tee` 掩盖 `$?`）：

1. `./node_modules/.bin/tsc --noEmit`（exit 0）
2. `./node_modules/.bin/oxlint`（exit 0）
3. `./node_modules/.bin/tsdown`（exit 0，确保 `lib/index.js` 与 `lib/client.js` 含最新产物）
4. `node scripts/release-check.mjs`（若沙箱拦截 `~/.npm/_logs`，加 `npm_config_cache=/tmp/npm-cache-dsh`；必须 **15/15 步全部通过**，含 `check-docs`、4 个门禁 lane、全量 vitest、demo 静态+真渲染、M5 回放 6/6）
5. `pnpm pack --dry-run`（exit 0）
6. **边界零越界核查**：
   - `git diff --name-only` 只包含 T1–T4 写域文件（`src/host/redline-channel.ts`、`docs/21-*`、`docs/23-*` 零改动）；
   - `git status --short` 确认未删除 `.pnpm-store/`、未 commit、未 push、未打 tag。

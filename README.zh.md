<h1 align="center">上下文批改 · Context Redline</h1>

<p align="center">用确认过的交接 Action Card 发起 L2 督导运行，在输入框上方的 SupervisorDock 里监控与干预，并保留已解耦的上下文体检模块等待后续独立入口。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-context-redline"><img src="https://img.shields.io/npm/v/dsh-context-redline?label=npm&color=CB3837" alt="npm 版本"></a>
  <a href="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml"><img src="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT%20AND%20Apache--2.0-0F172A" alt="许可证"></a>
</p>

<p align="center"><a href="https://github.com/idoall/dsh-context-redline/blob/main/README.md">English</a> | 中文</p>

<p align="center">
  <a href="#维护状态">维护状态</a> ·
  <a href="#能做什么">能做什么</a> ·
  <a href="#当前状态2026-12-18">当前状态</a> ·
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#边界">边界</a> ·
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/CHANGELOG.md">更新记录</a>
</p>

> **⏸ 本插件已暂停更新（2026-12-20）。** `dsh-context-redline` 不再接收功能更新或修复。后续开发已转向 **[Oath · 守约（`dsh-oath`）](https://github.com/idoall/dsh-oath)**；原因、两个插件的对比与迁移方法见[维护状态](#维护状态)。

> DeepSeek Harness 社区插件。它不修改 DSH 源码，也不改写来源会话日志。
>
> **版本 `0.10.1` — 支持 DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->。** 使用 <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end --> 完成构建与回归测试；自 `0.10.1` 起支持 DSH `0.3.0` 的预发布版本；要求 Node.js `^24.22.3 || >=26.13.1`。

## 维护状态

**暂停更新，已迁往 [Oath · 守约](https://github.com/idoall/dsh-oath)。** 从 2026-12-20 起，本仓库不再更新，包括功能、修复和兼容性维护。这个插件以新的名称 **Oath · 守约** 继续开发：新仓库是 [idoall/dsh-oath](https://github.com/idoall/dsh-oath)，npm 上是 [`dsh-oath`](https://www.npmjs.com/package/dsh-oath)。

### 为什么搬家

这个插件最初是「上下文批改」：查看、编辑、删除和迁移会话上下文。后来产品主线变成了 L2 长跑督导：交接 Action Card 冻结目标、验收标准和写域（允许改动的文件范围），插件自己跑探针和六项确定性验收，SupervisorDock 让你在输入框上方暂停、继续或切换模型。旧 Context 面板已于 2026-12-18 下线。「上下文批改」这个名字已经不能概括它今天在做的事，所以同一个插件改名为 **Oath · 守约**，换了新仓库和新 npm 包；后续只在那边更新。

### 两个插件对比

`dsh-oath` 是同一个插件的新名字和新仓库，不是另一个 fork，也不是要二选一的竞品。它保留了本仓库最终发布版本（`0.10.1`）的全部能力，并在此基础上继续维护；当前 npm 版本是 `0.10.2`。

| | 上下文批改（`dsh-context-redline`） | Oath · 守约（`dsh-oath`） |
| --- | --- | --- |
| 状态 | 暂停更新，最终版本 `0.10.1` | 当前维护版本，npm 为 `0.10.2` |
| 关系 | 旧名称、旧仓库 | 同一插件的新名称、新仓库 |
| 能力 | 交接 Action Card、SupervisorDock、确定性 L2 验收、本地工作树合并、已解耦的上下文体检模块 | 保留以上全部能力，并继续更新 |
| 运行时技能 | `context-redline-handoff`、`context-redline-execution` | `oath-handoff`、`oath-execution` |
| Action Card 动作 | `dsh-context-redline:supervised-handoff` | `dsh-oath:supervised-handoff` |
| 数据目录 | `$DSH_HOME/dsh-context-redline/` | `$DSH_HOME/dsh-oath/`（旧数据可用符号链接继续访问） |
| 长跑中的「换个新会话」 | 旧称「换气」 | 「会话接力」 |
| 安装包 | `dsh-context-redline`（最终版本 `0.10.1`，不再更新） | [`dsh-oath`](https://www.npmjs.com/package/dsh-oath)（当前版本 `0.10.2`） |

`0.10.1` 是 `dsh-context-redline` 的最后一个版本，已包含本停更说明。

### 换到 Oath

```sh
dsh plugin --profile web remove dsh-context-redline
dsh plugin --profile web add dsh-oath@0.10.2
```

安装或升级后，由你本人重启 `dsh web`。出卡时改用 `oath-handoff` 技能；Action Card 动作 ID 和运行时技能名都换成上表里的 `dsh-oath` 名称。Oath 的数据目录是 `$DSH_HOME/dsh-oath/`；要用回旧数据，可按 [Oath 0.10.1 更新记录](https://github.com/idoall/dsh-oath/blob/main/CHANGELOG.md) 用符号链接把旧目录接过去（本仓库不会自动迁移）。

[Oath 的 README](https://github.com/idoall/dsh-oath/blob/main/README.zh.md) 有完整的功能、截图与使用说明。

## 能做什么

- **交接技能与 Action Card。** 运行时技能 `context-redline-handoff` 把目标变成一份冻结的 L2 督导运行包：首条任务、目标、验收标准、执行纪律、四列任务表（任务 ID、标题、验收、必填写域 scope）、不经 shell 的逐 token 探针，以及每项一句理由的决策表。宿主支持 Action Cards 时，同一条回答末尾附原生 `action-card` 块（`action: dsh-context-redline:supervised-handoff`），在对话内渲染为可点卡片：目标、任务数与探针数，监督/评估模型、执行模型与视觉取证的模型行及推理等级，可展开的高级评估/执行回退模型，以及开关。点「预检并创建」走只读的 `guard.preflight` → `guard.prepare` → `anchor.start`，创建唯一一个零历史 L2 会话；全程不需要复制文本，预检红灯挡住发车，已记录 `launched` 后不会重复创建。一次定时排期（立即执行或仅一次定时）复用同一条管线。宿主不支持 Action Cards 时 JSON 只作为纯文本展示；旧确认框已下线，不再有替代弹窗。
- **SupervisorDock。** 唯一督导操作面位于输入框上方（`conversation.input.dock`，id `redline-supervisor`）：显示运行状态、阻塞原因行、停机文案、`hostGoal` / 暂停提示、模型与推理等级切换、动作错误提示、任务完成汇总，以及工作树合并与清理区。支持二次确认的继续/人工放行与回退、长跑**换气**（同一个 `runId`、工作树与 `tasks.json` 的干净新指挥会话），以及执行/评估模型切换。写动作受 `mergeActionBus` 并发互斥保护，回合进行中（`turnOpen`）禁用并说明原因。
- **任务验收是确定性的。** 六项检查决定一个任务，全程没有模型参与：改动不出本任务声明的 scope；验收项点名的证据文件存在且非空；配置的探针全部由插件判定通过：本轮执行，或沿用上一轮结论（工作区没变的重复审计不重跑），退出码 0；项目冒烟命令（卡上有声明时）通过；冻结卡哈希未变（冻结的探针定义一并核对）；本任务在 `evidence/` 之外至少有一条真实改动，且 `kind:'docs'` 的任务，每一处改动只能是 `.md` 或落在 `evidence/` 里。任一项不过，任务保持 `IN_PROGRESS`，缺什么写进台账并追加一条导航消息——`notes.md` 只是自由记录，不再是机器判定依据。L2 运行目录与台账的其余规则见下文「边界」。
- **上下文体检模块（已解耦、保留）。** 体检卡、Hook 与样式表保留在仓库中，已与旧面板和草稿表彻底解耦。`diagnostic.read` 可额外返回 `overriddenKeys` 与 `turnOpen`（严格校验；省略这些字段的老宿主仍兼容）。模块与完整测试保留，但**本轮不注册临时诊断 UI 入口**，等待后续独立入口挂载。
- **宿主兼容壳。** 宿主保留旧草稿 / 载体 / 督导 / Action Card / 排期 / 投影 / 诊断 RPC 与 `node.read`，旧浏览器 bundle 仍能调用；`host/config.ts` 的 5 个面板偏好字段保留兼容定义。不再注册任何旧面板 UI。

## 当前状态（2026-12-18）

旧 Context 面板已**正式下线**：顶部 `conversation.view` tab、右侧栏 `sidebar.right.pane.tab`、回复跳转 `conversation.chat.assistant-actions`、`/redline` 斜杠命令与 `conversation.input.overlay` 浮层弹窗、旧弹窗确认框以及 5 项面板专用设置卡全部删除。客户端入口现在只注册双语词典、`makeViewKit`、`SupervisorDock` 与可选的 `actionCards` 交接卡片；原状态卡的督导能力已迁入 `SupervisorDock`。诊断模块已解耦保留，**没有临时诊断入口**；宿主兼容壳保留。门禁提供防回流守卫：`scripts/namespace-contract.mjs` 要求客户端所有 slot id 均为 `redline*` 且不注册 4 个退役 slot；`scripts/css-closure.mjs` 核心闭包检查不弱化、旧标记类白名单清零；`scripts/check-release-ready.mjs` 递归扫描 `src/client` 下全部 `.ts/.tsx` 的临时探针；`scripts/i18n-orphans.mjs` 要求零孤儿键；`scripts/check-docs.mjs` 校验当前文档与双语 README。详见 [docs/26](https://github.com/idoall/dsh-context-redline/blob/main/docs/26-action-card-first.md)。

## 安装

需要 DeepSeek Harness <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->（最低 <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->）以及 Node.js `24.22.3+`（26.x 系列为 `26.13.1+`）。安装或升级到本次确切版本：

```sh
dsh plugin --profile web add dsh-context-redline@0.10.1
```

本地开发：

```sh
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

`pnpm install` 会通过 `prepare` 钩子构建，所以被 gitignore 的 `lib/` 在克隆后不会缺。以 `link:` 安装时 pnpm 不会运行被链接包的脚本，改动源码后需手动 `pnpm run build`。安装或宿主代码更新后，由用户本人重启 `dsh web`。卸载：

```sh
dsh plugin --profile web remove dsh-context-redline
```

卸载插件不会自动删除 `$DSH_HOME/dsh-context-redline/` 中的本地草稿和操作台账。

## 使用

1. **给目标。** 说清要达成的结果、硬约束与完成标志。
2. **出卡。** 说“用 context-redline-handoff 技能”。技能先做只读实证，没定的事先问人（每题给推荐答案），输出四字段模板与任务表、探针和决策表；宿主支持 Action Cards 时回答末尾带对话内交接卡。
3. **核对卡片。** 选择执行/评估模型、推理等级与回退模型，需要时启用视觉取证并选多模态 witness。`danger-full-access` 默认勾选；检测到 git 仓库时独立 worktree 默认勾选、可取消。严格模式只读显示且由宿主按卡片形状判定（含引入声明、两个及以上任务、或使用隔离工作树即开启）。
4. **预检并创建。** 卡片自动预检，并提供「仅预检」与「预检并创建」；红灯禁用发车，黄灯提示；预检失败或不可读按 fail-closed 处理。也可选择一次未来定时排期。
5. **执行与监控。** 插件跑探针与六项确定性验收，模型只在里程碑与最终收口出现；在输入框上方的 **SupervisorDock** 查看状态并干预。
6. **完工。** 全部任务 `DONE` 且运行 `completed` 后，SupervisorDock 显示完成汇总与合并确认：选目标分支、预览、确认本地 `--no-ff` 合并（绝不 `push` / 打 tag）；按提示在主仓重建 `lib/`，并由用户重启 `dsh web`。已合并运行可用 SupervisorDock 的显式清理动作（前置闸门通过才可点）。
7. L2 是唯一产品路径。L0 / L1 宿主能力仅作兼容与历史台账保留；旧面板下线后，**本轮没有新建 L0 迁移或旧规则卡的界面入口**。

SupervisorDock 操作、发车预检、工作树与合并、体检规则的完整说明见[用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)。

## SupervisorDock 督导卡

SupervisorDock 是唯一督导界面，位于输入框上方；运行中收起为一行，完成、阻塞或异常时自动展开一次。它只读宿主摘要字段，不复制判据：

- **阻塞原因：** `supervisorControls.tsx` 渲染六类分类（`infra-timeout`、`infra-quota`、`evidence-gap`、`drift-detected`、`scope-violation`、`human-gate`）、建议动作与绑定按钮；未知分类只显示通用文案，不猜按钮。
- **停机与恢复：** 停机文案逐字来自宿主；继续/人工放行与回退需两次点击确认；审阅阻塞提供「回退并重开任务」与「人工放行本轮」。回合进行中（`redline/turn-open`）禁用动作并写明原因；失败时在错误区保留宿主原因。
- **模型与换气：** 按建议行切换执行/评估模型；换气用同一个运行开一个干净、零历史的新指挥会话（两次点击确认、重试幂等、失败回滚）。
- **hostGoal、完成汇总与合并：** 宿主 goal 暂停/停止时显示「继续运行」；完成后汇总主会话与递归子会话的墙钟耗时和 Token（不可读标出且绝不算 0）。内嵌的 `WorktreeMergeArea` 处理预览、本地合并、冲突/脏树/令牌过期提示、清理闸门与合并后的 `lib/` 重建提醒。
- **并发：** 所有写动作先查 `mergeActionBus` 并取得 owner token；迟到回包按代次丢弃；展开、折叠、轮询与会话切换会清零所有二次确认态。

## 上下文体检

只读的**上下文体检 V1**模块保留并与旧面板、草稿表、`readTurnState` 解耦。卡片与 Hook 消费 `diagnostic.read`（`report` + `decisions`，可选 `overriddenKeys` / `turnOpen`）；未接受的建议不改变投递，只有明确的 trim / keep / dismiss 才写插件本地决定，最终确认的全文仍是唯一投递权威。`onLocate` 纯可选——缺失时定位直接按身份读取全文，不伪造定位成功；「本次不迁移」确认框按 `findingId` + `key` 双匹配，同一来源的多个 finding 不串框。**本轮不注册临时诊断入口**，模块与测试保留，等待后续独立宿主入口挂载。合同见[上下文体检 V1 合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md)。

## 边界

- 不改写或删除来源会话历史。
- 系统提示词和工具定义由目标预设拥有；迁移文字不冒充系统层。
- 督导 L2 会话保留源预设；DSH <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end --> 起可直接督导 `ptc` 会话（嵌套 `tools.*` 调用逐个受守卫拦截，可执行的破坏性 git 命令被拒，回合末 git diff scope 强检查拒绝越界写入）。
- 严格模式由宿主按卡片形状判定，不由人设开关决定；卡片只读显示结论。
- L1 仅为历史兼容：旧规则卡可加载、恢复，只硬拦自改目标，不是新建路径。
- 体检读取零副作用；不调用模型或 embedding、不自动裁剪、没有健康分或账单节省承诺；未知不是 0。
- 合并只在本地（`--no-ff`，绝不 `push`/`tag`/`checkout`/`reset`/`clean`/`branch -D`/`worktree remove`）；显式清理由人触发并受闸门保护；插件绝不删除 profile 或已构建的 `lib/`。
- 子会话护栏禁写台账与破坏性 git 命令；shell 重定向写台账仍靠纪律与主会话审查，不是 shell 级沙箱。

## 图片和附件

- 混合文字 / 图片消息迁移全部文字并报告遗漏图片数；纯图片消息不生成空白迁移段。
- 图片身份仍参与来源指纹，变化会使旧确认失效。
- 图片二进制、文件、file-ref 与通用附件目前不迁移；未知媒体明确拒绝，不静默消失。

## 开发

```sh
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run test
./node_modules/.bin/vitest run
pnpm run verify
node scripts/release-check.mjs
pnpm pack --dry-run
```

`lib/` 是 tsdown 构建产物，插件必须保留；任何脚本都不许删除已存在的产物。维护规则与强制验证见 [AGENTS.md](https://github.com/idoall/dsh-context-redline/blob/main/AGENTS.md)。

## 文档

**本分支已实现：** Action Card 交接、SupervisorDock 督导、确定性 L2 运行、本地工作树合并/清理，以及已解耦的体检模块（保留但**无临时诊断入口**）。v4.x 护栏/工作树升级有自动化测试覆盖但尚未发布；生产 `dsh web` 未重启，人工视觉验收尚未发生。

**未实现**（范围外）：AI 重建、语义去重、历史检索、自动裁剪，以及任何面向模型的体检工具。

- [用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)
- [上下文迁移合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/13-context-migration.md)
- [系统提示词与注入边界](https://github.com/idoall/dsh-context-redline/blob/main/docs/14-system-prompt-and-injection.md)
- [承载会话生命周期](https://github.com/idoall/dsh-context-redline/blob/main/docs/15-carrier-lifecycle.md)
- [规则护栏 L1](https://github.com/idoall/dsh-context-redline/blob/main/docs/16-goal-guard.md)
- [督导运行设计](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md)
- [上下文体检 V1 合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md)
- [Action Card 优先与旧面板下线记录](https://github.com/idoall/dsh-context-redline/blob/main/docs/26-action-card-first.md)
- [规则执行清单](https://github.com/idoall/dsh-context-redline/blob/main/docs/27-rule-enforcement-table.md)
- [发车前体检](https://github.com/idoall/dsh-context-redline/blob/main/docs/30-preflight-exam.md)
- [上游来源与修改记录](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)

## 许可

原创部分采用 MIT；复制自 `dsh-context` 的部分保留 Apache-2.0。详见 [LICENSE](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE)、[LICENSE-Apache-2.0](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE-Apache-2.0)、[NOTICE](https://github.com/idoall/dsh-context-redline/blob/main/NOTICE) 和 [UPSTREAM.md](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)。本插件是独立 fork，不代表上游作者背书。

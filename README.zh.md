<h1 align="center">上下文批改 · Context Redline</h1>

<p align="center">查看、批改并迁移 DeepSeek Harness 会话上下文，再把任务结果原样送回来源会话。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-context-redline"><img src="https://img.shields.io/npm/v/dsh-context-redline?label=npm&color=CB3837" alt="npm 版本"></a>
  <a href="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml"><img src="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT%20AND%20Apache--2.0-0F172A" alt="许可证"></a>
</p>

<p align="center"><a href="https://github.com/idoall/dsh-context-redline/blob/main/README.md">English</a> | 中文</p>

<p align="center">
  <a href="#维护状态">维护状态</a> ·
  <a href="#能做什么">能做什么</a> ·
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#边界">边界</a> ·
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/CHANGELOG.md">更新记录</a>
</p>

> **⏸ 本插件已暂停更新（2026-12-20）。** `dsh-context-redline` 不再接收功能更新或修复。后续开发已转向 **[Oath · 守约（`dsh-oath`）](https://github.com/idoall/dsh-oath)**；原因、两个插件的对比与迁移方法见[维护状态](#维护状态)。

> DeepSeek Harness 社区插件。它不修改 DSH 源码，也不改写来源会话日志。
>
> **版本 `0.9.5` — 支持 DSH `>=0.2.3-alpha.2 <0.3.0-0`。** 使用 `0.2.3-alpha.2` 完成构建与回归测试；要求 Node.js `^24.22.3 || >=26.13.1`。不支持 DSH `0.3.0` 的预发布版本。

本地编辑只写插件目录；确认后，插件在当前工作区创建一个零历史普通会话，逐字发送你确认的最终全文。任务完成后，绑定结果自动回到来源会话。

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/overview.png" width="100%" alt="上下文批改桌面总览：统计、趋势、事件、七类上下文浏览器与承载会话">
</p>

<p align="center"><sub>当前交互 demo 的桌面总览：左侧看规模与事件，右侧查看、编辑或删除迁移材料。</sub></p>

## 维护状态

**暂停更新，已迁往 [Oath · 守约](https://github.com/idoall/dsh-oath)。** 从 2026-12-20 起，本仓库不再更新，包括功能、修复和兼容性维护。这个插件以新的名称 **Oath · 守约** 继续开发：新仓库是 [idoall/dsh-oath](https://github.com/idoall/dsh-oath)，npm 上是 [`dsh-oath`](https://www.npmjs.com/package/dsh-oath)。

### 为什么搬家

这个插件最初是「上下文批改」：查看、编辑、删除和迁移会话上下文。后来产品主线变成了 L2 长跑督导：交接 Action Card 冻结目标、验收标准和写域（允许改动的文件范围），插件自己跑探针和六项确定性验收，SupervisorDock 让你在输入框上方暂停、继续或切换模型。旧 Context 面板已于 2026-12-18 下线。「上下文批改」这个名字已经不能概括它今天在做的事，所以同一个插件改名为 **Oath · 守约**，换了新仓库和新 npm 包；后续只在那边更新。

### 两个插件对比

`dsh-oath` 是同一个插件的新名字和新仓库，不是另一个 fork，也不是要二选一的竞品。它保留了本仓库最后源码版本（`0.10.1`，在 `dev` 分支）的全部能力，并在此基础上继续维护；当前 npm 版本是 `0.10.2`。

| | 上下文批改（`dsh-context-redline`） | Oath · 守约（`dsh-oath`） |
| --- | --- | --- |
| 状态 | 暂停更新，源码停在 `0.10.1` | 当前维护版本，npm 为 `0.10.2` |
| 关系 | 旧名称、旧仓库 | 同一插件的新名称、新仓库 |
| 能力 | 交接 Action Card、SupervisorDock、确定性 L2 验收、本地工作树合并、已解耦的上下文体检模块 | 保留以上全部能力，并继续更新 |
| 运行时技能 | `context-redline-handoff`、`context-redline-execution` | `oath-handoff`、`oath-execution` |
| Action Card 动作 | `dsh-context-redline:supervised-handoff` | `dsh-oath:supervised-handoff` |
| 数据目录 | `$DSH_HOME/dsh-context-redline/` | `$DSH_HOME/dsh-oath/`（旧数据可用符号链接继续访问） |
| 长跑中的「换个新会话」 | 旧称「换气」 | 「会话接力」 |
| 安装包 | `dsh-context-redline`（npm 最后发布 `0.9.4`，不再更新） | [`dsh-oath`](https://www.npmjs.com/package/dsh-oath)（当前版本 `0.10.2`） |

本仓库的 `0.10.1` 源码版本从未发布到 npm。

### 换到 Oath

```sh
dsh plugin --profile web remove dsh-context-redline
dsh plugin --profile web add dsh-oath@0.10.2
```

安装或升级后，由你本人重启 `dsh web`。出卡时改用 `oath-handoff` 技能；Action Card 动作 ID 和运行时技能名都换成上表里的 `dsh-oath` 名称。Oath 的数据目录是 `$DSH_HOME/dsh-oath/`；要用回旧数据，可按 [Oath 0.10.1 更新记录](https://github.com/idoall/dsh-oath/blob/main/CHANGELOG.md) 用符号链接把旧目录接过去（本仓库不会自动迁移）。

[Oath 的 README](https://github.com/idoall/dsh-oath/blob/main/README.zh.md) 有完整的功能、截图与使用说明。

## 能做什么

- **全文查看。** 编辑器读取 durable 全文，不使用列表里的短预览。
- **本地批改。** 编辑用户消息、注入 / 技能材料、助手迁移副本和已配对工具结果。
- **可逆删除。** 删除表示“不迁移这条”，来源日志保持 append-only。
- **最终全文。** 确认框中的文本就是新会话收到的完整第一条用户消息，可直接删段、改字、重排。
- **交接技能。** 插件自带运行时技能 `context-redline-handoff`：读取当前对话，按需要给出两种交接内容——迁移方式（首条任务 + 每轮运行时规则锚点）或新建带规则对话的四段（首条任务、目标、验收标准、执行纪律），并强制拆任务（每个里程碑一个任务/子会话）、主会话/子会话分工与按需的有头 UAT。它还会每次都给出可选的「目标守卫」整段内容，由用户决定要不要勾选：评估器不看历史也能判定的任务清单、计划文件路径（没有就明确写“不填”），以及评估模型怎么选——不会编造 provider/model 名称。
- **不迁移上下文的锚定会话。** 用一条首条任务加一套冻结的目标 / 验收标准 / 执行纪律，直接开一个独立的新对话；不搬当前上下文，也不把结果回传。
- **目标守卫（0.9 Beta，只观察）。** 锚定会话可以选择开启按会话生效的目标守卫：目标、验收、纪律和任务清单冻结成一个 hash；每轮结束后由一个独立评估器（单独一次模型调用，可指定其它模型）按冻结目标卡审计当前任务，在守卫卡上记录判定和纠正建议。0.9.0 不拦截任何工具、也不 steer 会话；拦截版留待下一版。评估器只看冻结目标卡、当前任务和该任务开始后的有界产出片段，看不到完整会话历史。
- **DNA 指纹模式。** 趋势柱可切换为按模型读取顺序的逐条色带；浏览器的 DNA 开关与趋势开关联动。DNA 模式当前固定为总计语义。
- **趋势耗时曲线。** 每根趋势柱叠加该步的活跃耗时曲线，读右侧刻度；按轮次时把该轮各步相加。自适应与耗时合并为一组紧凑开关，聚焦分类的旧副标题已移除。
- **锚点两种生效方式。** 可选的一小段锚点（你自己写的关键词或硬约束）可以放在首条消息首尾，也可以作为每轮运行时规则。运行时规则使用 DSH 的运行时上下文快照：文本不变时不重复写入，压缩后会带“取代旧版本”声明重新声明。两种方式都不改预设拥有的系统提示词，也不改来源会话。
- **会话级模型。** 一行浮动选择器配置新会话模型和推理等级，不修改来源会话或全局默认。
- **普通新会话。** 在当前工作区创建零历史 root session，不继承 fork 历史。
- **自动回程。** 只取与固定 prompt request ID 绑定的结果，原样送回来源会话。
- **可恢复。** 固定 ID、持久台账、精确正文匹配、flush、冷读和三态恢复共同防止重复或猜测。

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/carrier-confirm.png" width="100%" alt="开启普通新会话确认框：任务、模型和推理等级、最终发送全文">
</p>

<p align="center"><sub>桌面确认框：任务、模型 / 推理等级和最终发送全文在一次明确授权中冻结。</sub></p>

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/mobile-confirm.png" width="430" alt="移动端普通新会话确认框">
</p>

<p align="center"><sub>移动端确认框：选择器保持一行，长内容只在最终全文框内滚动。</sub></p>

> 截图来自仓库当前版本的交互 demo，用于说明布局与关键流程，不冒充生产会话数据。

## 安装

需要 DeepSeek Harness `0.2.3-alpha.2` 或更新且受支持的 `0.2.x`，以及 Node.js `24.22.3+`（26.x 系列为 `26.13.1+`）。旧版 DSH 请先使用插件 `0.8.4`，升级 DSH 后再更新插件。

安装或升级到本次确切版本：

```sh
dsh plugin --profile web add dsh-context-redline@0.9.5
```

本次让「只观察」的守卫真正能当进度信号，并加入第一层「短锚点」。守卫不再因为主会话写自己的计划 / 审查记录就短路：每轮都跑评估器，并把写入的路径（不只是工具计数）交给它判断，判定通过就推进任务台账；卡片在「这次没评估」时写明原因，而不是一直挂着旧的失败。同时在完整目标卡之外，把一小段**必须不走样的不变量**重新注入到每轮提示的开头和结尾——目标 hash、当前任务与验收、硬规则、停止条件，状态来自实时台账——让关键约束躲过上下文窗口与压缩。守卫仍然只观察。

本地开发：

```sh
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

安装或宿主代码更新后，由用户本人重启 `dsh web`。仅客户端改动构建后通常只需硬刷新。

卸载：

```sh
dsh plugin --profile web remove dsh-context-redline
```

卸载插件不会自动删除 `$DSH_HOME/dsh-context-redline/` 中的本地草稿和操作台账。

## 使用

1. 打开已有消息的会话，进入「上下文批改」。
2. 可选：逐条编辑或删除；保存只写本地。
3. 点击「开启普通新会话」。
4. 不确定填什么时，先执行 `context-redline-handoff` 技能；它会推荐迁移还是新建带规则对话，强制拆出任务清单并为每个任务派子会话，判断是否需要做有头 UAT，并给出对应字段。锚定会话的标题直接用目标，不再加“新对话”前缀。
5. 迁移流程里填写任务；可选填写一小段锚点（关键词或硬约束）并选择「放在首条消息」或「每轮运行时规则」，再在「最终发送全文」中完成最后修改。
6. 选择模型；推理等级可保持「使用模型默认值」。可选开启 **目标守卫（Beta，只观察）**：粘贴任务清单；想要第二意见就选一个评估模型；目标需要计划文件时填上路径。
7. 确认创建；在左侧打开新会话。
8. 迁移流程里，新会话结束后结果会自动回到来源会话。

详见[用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)。

## 图片和附件

- 混合文字 / 图片消息迁移全部文字，并显示「图片 N 个未迁移」。
- 纯图片消息不生成空白段，但计入遗漏数。
- 图片引用仍参与来源指纹，图片变化会使旧确认失效。
- 图片二进制、文件、file-ref 和通用附件当前不迁移；未知媒体明确拒绝，不会静默消失。

## 边界

- 不改写或删除来源会话历史。
- 系统提示词和工具定义由目标预设生成；迁移文字不冒充系统层。
- 工具结果必须匹配原工具调用。
- 不提供历史版本、回滚、压缩、团队任务板或会话删除 UI。
- 目标守卫 0.9.0 只观察：只记录判定和纠正建议，不拦截、不 steer；拦截版留待下一版。
- 插件保证自身锁内幂等与可恢复，不宣称平台天然 exactly-once。

## 开发

```sh
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run test
./node_modules/.bin/vitest run
node scripts/release-check.mjs
pnpm pack --dry-run
```

推送 `v*` tag 后，GitHub Actions 会校验版本和双语发布说明、测试、打包，并通过 npm Trusted Publishing（OIDC，无 `NPM_TOKEN`）发布，再创建 GitHub Release。

## 文档

- [用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)
- [上下文迁移合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/13-context-migration.md)
- [系统提示词与注入边界](https://github.com/idoall/dsh-context-redline/blob/main/docs/14-system-prompt-and-injection.md)
- [承载会话生命周期](https://github.com/idoall/dsh-context-redline/blob/main/docs/15-carrier-lifecycle.md)
- [上游来源与修改记录](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)

## 许可

原创部分采用 MIT；复制自 `dsh-context` 的部分保留 Apache-2.0。详见 [LICENSE](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE)、[LICENSE-Apache-2.0](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE-Apache-2.0)、[NOTICE](https://github.com/idoall/dsh-context-redline/blob/main/NOTICE) 和 [UPSTREAM.md](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)。本插件是独立 fork，不代表上游作者背书。

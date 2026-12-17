<h1 align="center">上下文批改 · Context Redline</h1>

<p align="center">查看、批改并迁移 DeepSeek Harness 会话上下文，再把任务结果原样送回来源会话。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-context-redline"><img src="https://img.shields.io/npm/v/dsh-context-redline?label=npm&color=CB3837" alt="npm 版本"></a>
  <a href="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml"><img src="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT%20AND%20Apache--2.0-0F172A" alt="许可证"></a>
</p>

<p align="center"><a href="https://github.com/idoall/dsh-context-redline/blob/main/README.md">English</a> | 中文</p>

<p align="center">
  <a href="#能做什么">能做什么</a> ·
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#边界">边界</a> ·
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/CHANGELOG.md">更新记录</a>
</p>

> DeepSeek Harness 社区插件。它不修改 DSH 源码，也不改写来源会话日志。
>
> **版本 `0.10.1` — 支持 DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->。** 使用 <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end --> 完成构建与回归测试；自 `0.10.1` 起支持 DSH `0.3.0` 的预发布版本；要求 Node.js `^24.22.3 || >=26.13.1`。

本地编辑只写插件目录；确认后，插件在当前工作区创建一个零历史普通会话，逐字发送你确认的最终全文。任务完成后，绑定结果自动回到来源会话。

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/overview.png" width="100%" alt="上下文批改桌面总览：统计、趋势、事件、七类上下文浏览器与承载会话">
</p>

<p align="center"><sub>当前交互 demo 的桌面总览：左侧看规模与事件，右侧查看、编辑或删除迁移材料。</sub></p>

## 能做什么

- **全文查看。** 编辑器读取 durable 全文，不使用列表里的短预览。
- **本地批改。** 编辑用户消息、注入 / 技能材料、助手迁移副本和已配对工具结果。
- **可逆删除。** 删除表示“不迁移这条”，来源日志保持 append-only。
- **最终全文。** 确认框中的文本就是新会话收到的完整第一条用户消息，可直接删段、改字、重排。
- **交接技能。** 插件自带运行时技能 `context-redline-handoff`：读取当前对话，输出**一份可直接粘贴的交接卡**——单份四字段模板（首条任务、目标、验收标准、执行纪律），并总是附上督导运行整套内容：4 列任务表（任务 ID、标题、验收、必填的允许改动 scope）、不经 shell 的探针命令（按空白切分、逐 token）、7 行每项一句理由的决策表（独立评估模型与推理等级、评估回退、对话执行模型与推理等级、执行回退、视觉取证与多模态 witness、严格模式、独立 worktree）。写卡前必须先做只读实证（路径 + 行号 + 退出码）；没定的事先问人——把目标 → 验收 → 每条验收怎么观察画成一棵树，一轮只问前提已定的问题、每题带一个推荐答案，事实自己查、只问决定，前沿空了且你点头才出卡（scope 写域在拼任务表时随该任务的验收一起定，不单开一轮）；再按垂直切片拆——每个任务是一条可单独观察的端到端行为；同时要求开工前就把「用户 / 产品视角验收清单」（正常路径、异常输入、兼容性、关键交互，每类都要有可观察结果）冻结进目标卡，并附出卡前自检；不会编造 provider/model 名称。 宿主支持 Action Cards 时，同一条回答末尾还会附一个原生 ` ```action-card ` 块（`action: dsh-context-redline:supervised-handoff`），插件把它渲染成对话内的可点卡片：显示目标、任务数与探针数，三行模型按主线优先级排列（**监督/评估模型** → **执行模型** → **视觉取证模型**，都带推理等级、按浏览器记住上次选择；视觉取证开关没勾时，视觉模型与它的等级置灰不可选），以及三个开关——`danger-full-access` 权限**默认勾选**（督导台账在工作区外，没有这个权限的主会话写第一条笔记就会被宿主的权限确认卡住），取消勾选时和确认框一样不向 `anchor.start` 传这个预设，并提供**预检并创建**；展开「高级模型」还能再配**评估回退模型**与**执行回退模型**（两者同样带推理等级）。模型与等级的下拉挂在页面顶层定位，不会被卡片外框裁切。这一次点击复用确认框自己那条管线——只读 `guard.preflight` → `guard.prepare` → `anchor.start`，因此冻结的是同一份台账、创建的是同一种零历史 L2 会话，全程不需要复制任何文本；预检红灯会拦住发车并把原因留在卡片上，记录为 `launched` 之后再点也不会创建第二个会话（只给一个跳转入口）。独立 worktree 与权限只认你在卡片上的勾选，卡片里的建议不会被自动采用；严格模式没有开关——由宿主按卡片形状判定（含引入声明、两个及以上任务、或使用隔离工作树即严格模式），卡片只读显示这个结论，所以模式不会在你没看见的情况下启动；取消权限勾选时，只读预检会给出黄色 `permission.ledger` 提醒（台账在工作区外、主会话写不进去），不会用一份全绿报告掩盖过去。本会话已有「已完成并合并」的督导运行时，这张发车卡会自动收成一行（只留标题、`runId → 分支` 与「展开」按钮），不再和下方的督导运行状态卡抢同一屏。宿主不支持 Action Cards 时，同一段 JSON 自然作为文本块展示，技能照旧可用。
- **不迁移上下文的锚定会话。** 用一条首条任务加一套冻结的目标 / 验收标准 / 执行纪律，直接开一个独立的新对话；不搬当前上下文，也不把结果回传。
- **督导运行（0.9 Beta）。** 锚定会话恒为 L2 督导运行：确认过的目标、验收标准、执行纪律和任务表冻结进运行目录（默认在插件数据目录；历史 `docs/guard/<run-id>/` 台账仍可打开），其中 `tasks.json` 是唯一事实源、`state.jsonl` 只追加、`TASKS.md` 是给人看的那一页。每轮结束插件自己审计：跑该任务的确定性探针（**永远不由模型执行**），并做六项确定性核对——改动不出 scope、点名的证据文件存在且非空、探针退出码 0、项目冒烟命令通过、冻结卡哈希未变、`evidence/` 之外至少一条真实改动（`kind:'docs'` 的任务，每一处改动只能是 `.md` 或落在 `evidence/` 里）；通过后只提交该任务声明的路径加台账，并打 tag `guard/<run-id>/<task>`。冻结卡以 prompt section 注入一次、全程字节不变，模型正常干活时不重复推送状态；只有任务切换或验收打回才在会话末尾追加一条导航消息。长跑不会撞上宿主的 256 轮默认上限：插件建 goal 时自带大轮次预算，并在仍有进展、余量见底时自动续期；反过来，连续 2 轮既没有新改动（工作区/提交 diff）、也没有新证据文件、也没有新命令执行记录，运行会被效率熔断自动暂停；任意一类出现新东西就归零。花费默认只提醒不停：实际花费超过卡里预估的 2 倍时写一条提醒；只有冻结卡里显式写了「最多花 N」才会因花费停机。卡片同时读取台账与宿主 goal 的实时状态：宿主目标因轮次上限或未激活而停下时，卡片如实显示「已阻塞/已暂停」并给出「继续运行」，不再把死掉的运行显示成「进行中」。严格模式会额外拒绝 scope 外写入和一切 shell 工具。**模型角色拆分为执行与评估两条链，各自可设主模型与回退模型（都带推理等级）**：评估器遇到空回复、超时、限流等可按失败码切到回退模型并写 `eval.fallback` 留痕；额度/鉴权类错误只报清楚，跨 provider 的额度不足才允许切换。运行阻塞时卡片提供「继续运行」「换执行回退模型并继续」「换评估回退模型并继续」。审阅闸门未通过时，会话页的停机卡片会直接列出审阅人给出的必须修好的问题，并提供两次点击确认的「回退并重开任务」与「人工放行并继续」。可选的**视觉取证**只做观察：把本任务新增/修改的截图交给视觉模型列出问题，由文本评估器裁决；witness 不可用时视觉类验收最多 `insufficient`，绝不据此通过。任务阻塞时整轮停下并写清原因，不再抓补丁作证据；回退会重开该任务，且需要点两次确认。已知边界是写明的而非暗示的：并行任务共享同一个运行 worktree、隔离 worktree 不会自动合回，而且这套机制的可信度取决于你给它的探针有多硬。
- **DNA 指纹模式。** 趋势柱可切换为按模型读取顺序的逐条色带；浏览器的 DNA 开关与趋势开关联动。DNA 模式当前固定为总计语义。
- **趋势耗时曲线。** 每根趋势柱叠加该步的活跃耗时曲线，读右侧刻度；按轮次时把该轮各步相加。自适应与耗时合并为一组紧凑开关，聚焦分类的旧副标题已移除。
- **锚点两种生效方式。** 可选的一小段锚点（你自己写的关键词或硬约束）可以放在首条消息首尾，也可以作为每轮运行时规则。运行时规则使用 DSH 的运行时上下文快照：文本不变时不重复写入，压缩后会带“取代旧版本”声明重新声明。两种方式都不改预设拥有的系统提示词，也不改来源会话。
- **会话级模型。** 一行浮动选择器配置新会话模型和推理等级，不修改来源会话或全局默认。
- **普通新会话。** 在当前工作区创建零历史 root session，不继承 fork 历史。
- **自动回程。** 只取与固定 prompt request ID 绑定的结果，原样送回来源会话。
- **可恢复。** 固定 ID、持久台账、精确正文匹配、flush、冷读和三态恢复共同防止重复或猜测。
- **只读上下文体检。** 一张确定性体检卡标出容量压力、大块纯文本、完全重复的注入材料、当前工具结果占比、遗漏的图片块和迁移阻断 —— 每条都给证据与完整来源身份，自己绝不裁剪任何内容。

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/carrier-confirm.png" width="100%" alt="开启普通新会话确认框：任务、模型和推理等级、最终发送全文">
</p>

<p align="center"><sub>桌面确认框：任务、模型 / 推理等级和最终发送全文在一次明确授权中冻结。</sub></p>

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/mobile-confirm.png" width="430" alt="移动端普通新会话确认框">
</p>

<p align="center"><sub>移动端确认框：选择器保持一行，长内容只在最终全文框内滚动。</sub></p>

> 截图来自仓库当前版本的交互 demo，用于说明布局与关键流程，不冒充生产会话数据。

## v4.0 有什么新东西（未发布）

这个分支上是 v4.0「自主长线护航」升级。它**没有发布、没有 push、也没有装到任何环境**；上方的版本行描述的是本分支准备好的 `0.10.1`（尚未发布，最新的已发布版本是 `0.10.0`）。这里唯一能作为证据的是仓库里的自动化回归、构建与打包门禁。生产 `dsh web` 没有重启，人工视觉/真机验收也**没有发生**，本文不声称它通过了。

**L2 是唯一产品路径。** 人给目标 → 出卡 → 发车 → 合并确认。**L0** 只保留给一次性问答、短任务与纯迁移（批改后的新会话）；**L1** 仅为兼容层——旧规则卡照旧可加载、可恢复，但不再推荐。表格保留三行，只推荐 L2：

| 档位 | `guardTier` | 实际会发生什么 | 在你的仓库里新增的文件 |
|---|---|---|---|
| **L0 · 纯净新会话** | `none` | 与今天完全一致：只带你确认的全文、模型与推理等级，别的都不动。 | 0 |
| **L1 · 规则护栏（兼容旧卡）** | `side-eval` | 目标 / 验收 / 纪律冻结成每轮运行时规则（不进预设系统提示词）；确认时配置了执行回退的，执行请求失败会自动切过去。唯一的工具硬规则是拒绝自改目标（`create_goal`，以及 `update_goal` 的 complete / edit / pause / blocked）；业务写入与 shell 不拦，也不自动提交或打 tag。档位名里的 `side-eval` 是历史标识：旁路观察器在发版前就已删除，L1 不再在运行中提醒，也不在收尾时把会话拉回（见 [docs/17 的「不要复活」清单](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md)）。这一档**已停止新建**（选它会被拒绝并提示改用 L0 或 L2），旧卡照旧加载与恢复。 | 0 —— 规则卡在 `<dshHome>/dsh-context-redline/anchors/` |
| **L2 · 全托管督导运行**（唯一产品路径） | `supervised` | 插件自己跑任务表的确定性探针，再自己按冻结卡做六项确定性判定（全程不调用模型），通过后只提交该任务声明的路径并打 tag `guard/<runId>/<task>`；模型只在里程碑与最终收口时从用户视角验收。主会话与子会话都有物理护栏。新建带规则对话恒为 L2。 | 默认 0 —— 台账在 `<dshHome>/dsh-context-redline/runs/`；历史 `docs/guard/<run-id>/` 台账仍可读取 |

各档位具体多出什么：

- **冻结卡进提示词，导航只在需要时出现。** 确认过的目标 / 验收 / 纪律卡以 prompt section 注入一次，逐字、全程字节不变，provider 的前缀缓存可以整段复用。模型正常干活时不重复推送任何东西：只有「当前任务切换」或「确定性验收打回」时，才在会话末尾追加一条简短导航消息，只给任务 ID、下一步与文件路径，不复述卡片内容。
- **仓库零膨胀。** 新 run 默认存插件数据目录；`workspace-ignored`（由调用方指定，确认框不提供开关）用 `<cwd>/.guard/runs/<runId>/` 并写进 `.git/info/exclude`；`legacy-docs` 仍能读已有的 `docs/guard/<runId>/`。阻塞不再抓 `blocked-*.patch`；只有显式回退在丢弃未提交改动前写一份防丢备份，备份也只进插件数据目录。任务验收是确定性的——六项检查见下文「阶段 1 控制面止血降噪」——`notes.md` 只是自由记录，不再是机器判定依据。
- **发车前只读体检。** 点确认时调一次 `guard.preflight`：对评估模型和它的回退做最小 JSON 探活并给出实测毫秒（慢于 25 秒黄灯、失败红灯）、在 `probeEnv()` 下解析每条探针命令、检查每个任务 scope 的路径是否可写（发车后新建的目录照常通过并在详情里点名，只有上级已是文件才黄）、检查「验收点名截图但没开视觉见证」与「评估 effort=max 却没配回退」。没配置的项是灰灯（跳过），不是绿灯。黄/红默认挡住发车，人可以明确放行。它不写文件、不建会话、不执行任何命令。
- **验收模型的只读查证。** 里程碑与最终收口由强模型验收，它可以自己打开真材料：`read_file_range`、`search_in_scope`、`read_probe_log`、`read_git_diff(taskId)`。没有步数、行数、字节或命中数上限，唯一的界是进程超时；提示词要求它站在用户 / 产品经理视角挑刺——哪里只是测试凑绿、哪里用户实际用不了、漏了哪些异常输入 / 兼容性 / 关键交互。审阅模型不可用或无法解析一律 `insufficient`，绝不降级成 `pass`。
- **真的会切的执行回退。** `agent/request-error` 上，路由表认为可修的失败（限流、超时、5xx、传输、空回复）会切到配置的执行回退、记 `executor.switched` 并返回 `{ kind: 'retry' }`，每个回合/步骤最多一次。鉴权、非法请求、同 provider 的额度不足仍交还宿主。
- **子会话继承边界。** 督导运行的子会话沿 `parentSession`（最多五跳）被找到，并挂上同一套物理守卫：禁写台账（`docs/guard/**`、`.guard/**`、插件运行目录）、禁破坏性 git 写命令，`enforce` 下禁写当前任务 scope 之外的文件，拒绝文案直接给出允许列表与下一步（把具体路径告诉主会话，由主会话写 `requests/` 申请扩范围）。扩域申请落盘后立即审批并把结果写回 `tasks.json`，即使子会话还在运行也不用等它退出；批准后子会话下一次工具调用就按新范围放行。注入的是一份简短的边界说明，不是主会话的编排规则。
- **回放与对抗门禁。** 脱敏真实规模夹具（`scripts/replay-guard.mjs`）钉住六条证据不变量；`tests/channel/goal-supervisor-adversarial.spec.ts` 覆盖子会话越界（台账、scope 与破坏性 git 写命令）、执行模型 429/5xx、鉴权失败交还宿主，以及重启叠加压缩。

**哪些是自动化、哪些还没做。** 上面这些都由「开发」一节列出的仓库测试与脚本覆盖。它们没有在生产 `dsh web` 里重启加载过，也没有人在屏幕上验收新的档位选择器、发车体检面板与「为什么停了」卡片。请按这个口径理解：**本地自动化已完成，生产人工验收仍未完成**。

## 运行身份、执行模型跟随、上一张卡比对与合并后清理（v4.2，未发布）

四项改动围绕同一件事：**运行是一个持久身份，其余都是它的视图**。

- **运行身份与会话解耦。** `run.json.sessionId` 是运行与它挂载会话之间**唯一**的绑定，`supervisor/<sessionId>.json` 单槽索引已删除。重启、标签关闭、换气之后，运行靠扫台账找到，不再靠第二个可能与之打架的文件。
- **新铸的 runId 带 4 位小写 base36 随机尾部**（`YYYYMMDD-<ascii 主题>-<4>`，≤50 字符，只含 `[a-z0-9-]`）。查重来源补上了 DSH 原生工作树池，并且大小写归一。**失败之后的重试是一个全新身份**（新 runId、新 operationId、新 carrierId）——失败现场绝不交给下一次尝试。历史 runId（中文、大写）仍可读。
- **执行模型默认跟随发起会话。** 卡片预选发起这张卡的会话此刻用的模型；只有人显式改选才记入本地偏好，选「跟随当前会话」会清除这条记忆。其余不变：选择仍然只走 `payload.executor`。
- **已合并的运行可以显式清理。** 一次点击依次删除检出、已合并的 `guard/<runId>` 分支（只用安全的 `branch -d`）与本轮 checkpoint tag，前置四道闸门：目标分支仍包含这次合并、没有进行中的回合、检出确实属于本仓、工作树干净（脏则列出路径并要求二次确认）。台账目录永久保留并记下 `cleaned`；清理过的运行不再报"工作树缺失"。**绝不后台自动删除。**

每次发车前，卡片还会与本会话**上一张同类交接卡**比对（目标 / 验收 / 纪律 / 任务 / 探针），显示"计划一致"或不同的类别。它是只读信息：绝不拦截创建，也绝不读 `runs/` 或聊天文本。

## DSH 工作树与完工人工确认合并（v4.1，未发布）

这个分支上，督导运行的「独立 worktree」选项长大成 DSH 原生工作树，完工之后还可以由人在本地合并一次。这些能力**没有发布、没有 push、没有打 tag、没有装到任何环境，也没有重启生产 `dsh web`**；冻结合同见 [docs/23](https://github.com/idoall/dsh-context-redline/blob/main/docs/23-dsh-worktree-and-merge-spec.md)，逐卡执行记录见 [docs/24](https://github.com/idoall/dsh-context-redline/blob/main/docs/24-dsh-worktree-and-merge-execution.md)。

- **原生检出。** 当宿主提供 `worktrees` 服务且存在 harness home 时，带规则会话（L1）、督导运行（L2）、迁移到 L2 的会话与可选的 L0 迁移都通过宿主 `worktrees.create` 在本仓的宿主工作树池（默认 `<repo>/.agents/worktrees/`）里创建检出；发车前可以选择基础分支（`worktreeFrom`，默认当前 `HEAD`）。插件**零新建 `.guard/worktrees`**、**零修改 `.git/info/exclude`**。新建带规则对话在 L1 或 L2 都能开这个选项；迁移弹窗给 **L2（督导）**，宿主有服务时也给 **L0**——迁移到 L1 没有台账可检，所以不提供。
- **可选面板点亮。** 宿主同时提供 `forgePanel` 服务时，插件在 `worktrees.create` **之前**用 `requestWorktree(session, refs/heads/<from> 或 null, name 或 null)` 把计划中的检出告知面板，侧栏分支图标、悬浮卡、Diff 基准与恢复因此提前指向它。这个告知是 best-effort：宿主没有该服务、或拒绝这次请求，都不改变任何行为；创建工作树失败或返回非法结果时会尽力 `cancelWorktree`，不留下悬空请求。它只做运行期探测——零静态 import，也不进 `inject`。
- **优雅降级。** 宿主没有这个服务时（或台账不是 plugin-data 布局），仍然回落到插件内建的 `.guard/worktrees/<runId>`（兼容模式，没有归档自动回收）。插件对实验包**零硬依赖**：不 import、也不进 `inject`。
- **脏源闸门。** 新检出会带上源检出当前的内容，所以插件先读 `git status --porcelain=v1 -z --untracked-files=all`：`guard.repo` 暴露 `dirty` / `dirtyFiles`；新建规则弹窗列出文件并在「重新检查」证明干净前禁用创建；`guard.preflight` 亮红灯；`guard.prepare` / `anchor.start` 在写台账、建分支、开会话之前就硬拒。staged / unstaged / untracked 全算，`git status` 失败按脏处理（绝不当作干净）。只排除仓库根的 `.guard/` 与 `docs/guard/` 台账，那是插件自己的记录。
- **创建顺序。** 先建会话（只挂 preset）→ `permissionPresets.set` → 一次幂等 `worktrees.create` → 台账切到 `created.path` 并**在这个干净检出内重算 `baselineDirty`** → `attachSupervisor(created.path)` → 发首条消息 → 激活 goal。创建失败落 `setup-failed(step:'worktree')`，**不发首条消息、不激活 goal**；重试复用已有检出，绝不二次创建。
- **合不合并由人定。** 只有 L2 全部任务 `DONE` 且运行 `completed` 时，状态卡才出现「任务已完成 · 合并确认」区，且目标只列本仓真实存在的本地 `dev` / `main` / `master` / 默认分支。点目标分支先跑一次只读预览：`git merge-tree --write-tree` 零落盘冲突预检、源/目标脏树检查、冻结 `mergeToken`；你在弹窗里点「确认本地合并」之前，什么都还没动。
- **合回启动原分支。** 运行启动时所在分支在准备阶段冻结为 `originBranch`——显式选择的基础分支优先，否则取那一刻源仓 HEAD 的分支名（detached HEAD 没有名字）。完工后它排在合并目标首位，按钮文案是「合并回原分支」；`dev` / `main` / `master` / 默认分支仍然保留。`release/x` 这类自定义基础分支同样是合法本地目标；三条拒绝照旧（不能是运行分支本身、不能是 `guard/*`、必须本地存在）。合并引擎的零写入规则不变，全程不执行 `push` / `tag` / `checkout` / `reset` / `clean` / `branch -D` / `worktree remove`。
- **合并零污染。** 未完成 / 未确认 / 令牌过期 / 脏树 / 冲突，全部**零写入**。目标已检出 → `merge --no-ff`，出现异常立即 `merge --abort` 并逐字节还原；目标未检出 → `merge-tree` + `commit-tree` + CAS `update-ref`，所以插件**绝不 `git checkout` 切换你的分支**。
- **绝不。** `push`、打 `tag`、`publish`、`reset`、`clean`、`branch -D`、`worktree remove`、删除源分支：合并模块在整个生命周期内断言这些子命令的调用次数恒为 0。
- **已合并过。** 目标分支已包含源分支头提交时，预览显示「已包含该分支的全部提交」（`already-merged`，灰），没有可点的按钮；成功合并过一次之后，同一 `(target, sourceHeadSha)` 组合不再出现，弹窗也支持「仅复制合并命令」，你要手工跑同样的合并也可以。
- **L0 也能用宿主工作树池。** 宿主提供工作树服务时，L0 迁移路径同样可以可选地跑在 DSH 工作树里。服务不可用时开关直接禁用，且没有 `.guard/worktrees` 可回落，插件宁可拒绝也不静默跑回源项目。工作树文案已精简；新建规则弹窗遇到脏源会列清单并给「重新检查」；完工合并卡把原分支目标标成「合并回原分支」。
- **任务完成汇总。** L2 运行到达 `completed` 后，状态卡和展开的输入框上方督导卡会显示「任务完成汇总」：总耗时按运行创建到全部任务完成计算（墙钟，并行子任务不累加），总 Token 为主任务与全部子任务（含递归子会话）的输入 / 输出 / 缓存读取 / 缓存写入合计（不计算价格），并逐行列出每个会话的耗时与用量。读不到的用量会标记为不完整，绝不静默按 0 少算；旧宿主、旧摘要和未完成状态不显示这张卡。
- **预检静态体检。** `guard.preflight` 现在还会在不执行任何命令的前提下判定：只有 shell 才认识的探针参数（`&&`、`|`、`>`、`$(...)`、引号）分别红/黄；`node <脚本>` 或 `pnpm <脚本>` 指向不存在的文件或 `package.json` 条目是红；整仓通配（`**`、`*`）或 `.git` scope 是黄，而发车后才新建的输出目录仍是绿；全局验收为空会多一条告警；工作树那一行会按锁文件追加精确安装命令（`pnpm install --frozen-lockfile`、`npm ci`、`yarn install --frozen-lockfile`、`bun install --frozen-lockfile`）。所有新检查保持只读。
- **冷启与缺失。** DSH 重启后 L1/L2 会按有效工作目录自动恢复；如果检出被外部删除或归档回收，状态卡会显示「工作树目录已被外部移除或归档清理，不可继续合并/回滚。」并保持只读，**绝不静默回落到源仓库执行**。

逐次点击怎么办、发车体检「工作树」那一行的四色含义、合并失败怎么处理，见[用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)。

## 阶段 1 控制面止血降噪（未发布）

这个分支同时落地四条高杠杆护栏。仍然只是本地自动化：没有发布、push、打 tag、安装，也**没有**重启生产 `dsh web`。行为格验收表（D1–D6 / S1–S4 / M1–M5 / L1–L5）见 [docs/17 §23](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md)。

- **任务验收是确定性的。** 六项检查决定一个任务，全程没有模型参与：改动不出本任务声明的 scope；验收项点名的证据文件存在且非空；配置的探针全部由插件判定通过：本轮执行，或沿用上一轮结论（工作区没变的重复审计不重跑），退出码 0；项目冒烟命令（卡上有声明时）通过；冻结卡哈希未变（冻结的探针定义一并核对）；本任务在 `evidence/` 之外至少有一条真实改动，且 `kind:'docs'` 的任务，每一处改动只能是 `.md` 或落在 `evidence/` 里。任一项不过，任务保持 `IN_PROGRESS`，缺什么写进台账并追加一条导航消息——`notes.md` 只是自由记录，不再是机器判定依据。
- **旁路观察器先被降噪，随后整条删除。** 这一阶段先给 Side-Eval 装上硬刹车：运行已完工（`tasks.json.status === 'completed'` 或 `run.json.phase === 'completed'`）时不调评估、不发提醒；用户刚发出新的显式消息、尚未出现异常时不反向干涉；`enforce` 模式下只保留连续 3 次工具报错、明确打转、卡片外写入这三类硬信号。此后整套每轮旁路评估器在发版前被删除——提醒注入、回合收尾拉回、状态卡上的轨迹面板一并消失，代码里不再有任何一处发 `side_eval.*` 事件；[docs/17](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md) §9 把它列进「不要复活」清单。
- **里程碑默认软审阅，功能缺陷自动返工。** 本批所有必选探针都通过时，审阅者判 `fail` 但缺陷全部是 `kind: process`（声明格式、附带文档旧口径等），只落 `review/round-<n>.md` 与事件里的非阻断告警，不写 `run.blocked`、不锁后续任务和完工合并。真实功能缺陷、探针未闭环或安全红线不再立刻停给人工，而是进入**有界自动返工**：运行保持进行中，已完成批次的任务写域临时开放修复，把报告路径和点名缺陷注入会话，下一回合结束时重审同一轮；连续 5 次自动返工仍未通过才落为里程碑阻塞。周期里程碑只验收本批已完成任务（后续任务列在 `pending_tasks` 里，不算本批缺陷）；收口验收才按整张目标卡终验。里程碑停机卡在宿主给出报告绝对路径时显示可点击的「查看审阅报告」链接。
- **合并卡会提醒 `lib/` 滞后。** 本地 `--no-ff` 合并成功后，若目标仓库 `package.json` 的 build 脚本含 `tsdown` 且存在 `lib/`，结果携带 `libRebuildRequired`，成功提示明确要求先在主仓执行 `pnpm exec tsdown` 重建 `lib/`，再重启生产 `dsh web`。检测是只读的：合并引擎绝不自动构建或重启宿主。

## 阶段 2 机器牙齿与脚本化 Skill（未发布）

阶段 2 把防漂移规则从「靠肉眼」变成「可执行命令」。仍然只是本地自动化：没有发布、push、打 tag、安装，也**没有**重启生产 `dsh web`。行为格验收表见 [docs/17 §24](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md)。

- **两个只读快检脚本。** `node <插件>/lib/cli/guard-card-lint.js`（随插件构建，路径由交接技能注入）按**目标仓库**检查交接卡：任务表 4 列、scope 必填且无依赖的写域不得重叠、无顶层通配、探针不含 shell 语法且 `node`/`pnpm` 目标可解析、跨检出产物写进 `carryIn`、验收要求写入的路径必须在该任务写域内、禁用词；`node scripts/doc-drift-scan.mjs` 报告失效相对链接与未闭环 `TODO` / `TBD` 占位。两者都支持 `--json`、零写入，退出码 `0` 通过 / `1` 发现问题 / `2` 用法错误。
- **可选产品场景验收矩阵。** 任务或 run 可声明 `gates`：每条绑定一个产品场景与一条已确认探针，并标明是否必选。`TASKS.md` 与状态摘要会输出「门禁矩阵：18/20 通过，距目标差距 2（未通过：G7、G12）」；已声明但没跑出结果的探针是 `unknown`，绝不算通过。没声明该字段的老台账逐字节保持原样。
- **脚本化 Skill 与固定四行仪表盘。** 交接技能在出卡前先跑 `guard-card-lint`，并携带正常 / 异常 / 兼容 / 交互组合四类矩阵；执行期技能新增 M10（宣布完成前先跑两条快检）与固定四行轮次汇报：本轮完成、距目标差距、当前卡点、关键证据路径。

## 阶段 3 长跑架构升级（未发布）

阶段 3 让长跑督导更省上下文、也更省人工。仍然只是本地自动化：没有发布、push、打 tag、安装，也**没有**重启生产 `dsh web`。行为格验收表见 [docs/17 §25](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md)。

- **缓存稳定的锚点前缀（已随后续删除一并移除）。** 这一阶段把单块状态锚点在 `ANCHOR_DYNAMIC_MARKER` 处切成两段：前缀是冻结目标卡（目标、验收、纪律、硬规则、停止条件），有独立的 1700 B 预算与固定字段配额；尾部是动态状态（当前任务、scope、进度、阻塞原因、上次评估缺口、空转与声明提示），于是 `attachSupervisor` 每一步都能复用同一份前缀字节。整套每轮状态块已随旁路观察器一并删除：现在这个分支用 `systemPrompt.section` 只声明一次冻结卡（压缩后按原字节重建），任务切换或验收打回时追加一条导航消息，代码里已经没有这个标记，也没有前缀预算了（见 [docs/17](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md) §9）。
- **`enforce` 下 tests/ 既有单测的窄口径自动放行。** 越界集合全部是本任务 `baseCommit` 中已存在且当前仍在磁盘上的单测文件、所有启用探针通过、不与任何其他任务 scope 相交、且本任务自动放行未满 3 次时，不再阻塞：插件写 `requests/scope-auto-<taskId>-<n>.json`（`status: approved`、`decidedBy: auto`）、追加 `scope.auto_approved` 事件，并把这份测试文件随任务一起提交。任何 `src/`、配置、文档、删除既有测试或新建测试文件仍然触发原样的 `scope 外改动` 硬阻断。
- **无痛换气（`guard.breathe`）。** 状态卡上两次点击即可为同一个 run 开一个干净、零历史的新指挥会话：同一个 `runId`、同一个工作树、同一份 `tasks.json`。首条消息是冷启三步指针，`run.json.sessionId` 切到新会话，旧会话的 Attachment 被释放、宿主 goal 被 pause。不调用 `prepareGuardRun`、不建第二个 worktree、不重置 DONE 任务与检查点；目标会话 id 由 `runId + 旧 sessionId` 确定性派生，双击幂等。

## 安装

需要 DeepSeek Harness 处于 <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->（最低支持 <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->），以及 Node.js `24.22.3+`（26.x 系列为 `26.13.1+`）。旧版 DSH 请先使用插件 `0.8.4`，升级 DSH 后再更新插件。

安装或升级到本次确切版本：

```sh
dsh plugin --profile web add dsh-context-redline@0.10.1
```

已发布的 `0.10.0` 让「只观察」的守卫真正能当进度信号，并加入第一层「短锚点」。这个分支上的 v4.0（三档护栏、插件自有运行存储、发车体检、判官只读查证工具）尚未发布；在正式发版前，安装命令不会带来这些能力。这条线上还短暂存在过每轮都跑的旁路评估器（Side-Eval）：它每轮调一次模型、把写入的路径（不只是工具计数）交给它判断、判定通过就推进任务台账。它在发版前已删除，任何发布版都不含它；现在这个分支的任务验收是确定性的，模型只在里程碑与最终收口出现。守卫不再因为主会话写自己的计划 / 审查记录就短路；卡片在「这次没评估」时写明原因，而不是一直挂着旧的失败。已发布的 `0.10.0` 确实把一小段**必须不走样的不变量**分别注入每轮提示的开头和结尾——目标 hash、当前任务与验收、硬规则、停止条件。v4.0 把这两份合成一份：冻结目标卡用 `systemPrompt.section` 只声明一次、压缩后按原字节重建；每轮唯一的额外文本是任务切换或验收打回时追加的一条简短导航消息（任务 ID、下一步、路径）——没有每轮重渲染的状态块，也没有 2400 B 预算了，关键约束照样躲过上下文窗口，但不再重复发两份。`0.10.0` 的守卫仍然只观察。

本地开发：

```sh
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

`pnpm install` 会通过 `prepare` 钩子自己构建，所以被 gitignore 的 `lib/` 在克隆后不会缺（上面那行显式 `pnpm run build` 保留，因为改完 `src/` 还要再跑一次）。以 `link:` 装进 profile 时，pnpm 不会运行被链接包的任何脚本，所以源码改动仍然是「手动 `pnpm run build` + 重启」。

安装或宿主代码更新后，由用户本人重启 `dsh web`。仅客户端改动构建后通常只需硬刷新。

卸载：

```sh
dsh plugin --profile web remove dsh-context-redline
```

卸载插件不会自动删除 `$DSH_HOME/dsh-context-redline/` 中的本地草稿和操作台账。

## 使用

1. 打开已有消息的会话，进入「上下文批改」。
2. 可选：逐条编辑或删除；保存只写本地。
3. 可选：点「运行体检」。只读卡片列出当前上下文里值得注意的结构性事实；你逐条决定：**本次不迁移**、**保留，不采纳建议**、**忽略这条发现**，或之后撤销。
4. 点击「开启普通新会话」并确认档位。**L2** 是产品路径（任务表 + 七项运行选项）；**L0** 是一次性 / 短任务 / 纯迁移路径，不注册任何规则；L1 档位仅为历史兼容保留。
5. 不确定填什么时，先执行 `context-redline-handoff` 技能；它输出四字段模板，并附上督导运行整套内容（任务表、不经 shell 的探针与 7 行决策表），同时强制拆出任务清单并为每个任务派子会话、判断是否需要做有头 UAT。锚定会话的标题直接用目标，不再加“新对话”前缀。 宿主支持 Action Cards 时，回答末尾还会带那张一键卡片：点「预检并创建」即可跳过复制粘贴（背后是同一套预检、同一份台账、同一种 L2 会话）。
6. 迁移流程里填写任务；可选填写一小段锚点（关键词或硬约束）并选择「放在首条消息」或「每轮运行时规则」，再在「最终发送全文」中完成最后修改。
7. 选择模型；推理等级可保持「使用模型默认值」。新建的锚定会话就是 **L2**：粘贴四列任务表（必填）与探针命令；「对话执行模型」就在选项区、排在「执行回退模型」之前，再按需另选独立评估模型、执行/评估回退模型，决定是否启用视觉取证（勾了要选多模态 witness）、严格模式或独立 worktree（在当前工作区的 `.guard/worktrees/<runId>` 建隔离检出、分支 `guard/<runId>`，该目录本地忽略不入提交，且**不注册新的 DSH 工作区**——新会话仍归当前工作区，只有运行目录切到隔离检出）。**检测到 git 仓库时会默认勾选独立 worktree**（可取消）；在默认分支上取消会给出「提交会落在 `main`」的警告。迁移流程保留档位选择器：在这里选 L2 同样要填目标、验收标准与执行纪律，并且它们会注册成每轮运行时规则，而不是塞进第一句话里。宿主提供工作树服务时，L0 迁移路径同样可以勾选 DSH 工作树；服务不可用时开关禁用，不会回落 `.guard/worktrees`。
8. 确认创建。L2（以及历史兼容的 L1）会先跑一次只读发车体检；黄灯或红灯默认挡住发车，直到你按建议修好或明确选择放行。预检还会做只读静态体检：探针 shell 语法、`node`/`pnpm` 指向不存在的脚本、整仓 / `.git` scope、空验收，以及新检出需要的安装命令。v4.1 起，独立 worktree 选项优先用宿主原生工作树池，`.guard/worktrees/<runId>` 只作为兼容回落——见 [DSH 工作树与完工人工确认合并](#dsh-工作树与完工人工确认合并v41未发布)。
9. 在左侧打开新会话。
10. 迁移流程里，新会话结束后结果会自动回到来源会话。

体检的规则、状态与逐条决定详见[用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)。

## 图片和附件

- 混合文字 / 图片消息迁移全部文字，并显示「图片 N 个未迁移」。
- 纯图片消息不生成空白段，但计入遗漏数。
- 图片引用仍参与来源指纹，图片变化会使旧确认失效。
- 图片二进制、文件、file-ref 和通用附件当前不迁移；未知媒体明确拒绝，不会静默消失。

## 边界

- 不改写或删除来源会话历史。
- 系统提示词和工具定义由目标预设生成；迁移文字不冒充系统层。
- L2 督导会话保留源会话的预设。DSH <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end --> 起可直接督导 `ptc`（Code Mode）会话：严格模式下放行外层 `run_code` 程序，程序内的每次 `tools.*` 嵌套调用仍逐个受守卫拦截；程序实际可执行的破坏性 git 命令被拒绝（文本扫描只覆盖具备执行入口的程序，纯文档写入不误拦），回合末的 git diff scope 强检查仍会拒绝越界写入。普通 L0 迁移与非 PTC 预设行为不变。
- 工具结果必须匹配原工具调用。
- 不提供历史版本、回滚、压缩、团队任务板或会话删除 UI。
- 督导运行的「严格模式」**由宿主按卡片形状判定**，不再由开关决定：含引入声明、两个及以上任务、或使用隔离工作树时开启；单任务且无引入、不用工作树时关闭，只记录不拦截。卡片只读显示判定结论，模式不会静默启动。
- L1 档位仅为历史兼容保留（旧卡照旧可加载、可恢复）：它只硬拦一类工具调用——自改目标（`create_goal`，以及 `update_goal` 的 complete / edit / pause / blocked）。它不拦 scope 外写入、不拦业务写入、不封 shell；全链路 scope 拦截属于 L2，且其中「禁写台账 / 禁破坏性 git」在所有模式都生效，scope 拦截才需要严格模式。
- 护栏规则卡是每会话的运行时上下文，不是预设段落或工具定义；L0 就是完全不变的老路径。
- 子会话护栏有明确边界：`write` / `edit` / `apply_patch` 与破坏性 git 命令会被物理拒绝，但子会话仍要跑构建与测试，所以用 shell 重定向写台账不在 `tools.guard` 拦截面。「子会话不写台账」仍靠纪律与主会话审查，不是 shell 级沙箱。
- 插件保证自身锁内幂等与可恢复，不宣称平台天然 exactly-once。

上下文体检的边界：

- 体检读取零副作用：不写会话日志、不改普通草稿、不创建会话、不调用模型或外部判官，也不注册任何模型工具；没有自动裁剪。
- 只有人明确的 trim / keep / dismiss 选择才会落成插件本地决定；未接受的建议不改变投递，**忽略**只隐藏一条发现。
- 最终确认的全文仍是唯一投递权威。
- 8192 是纯文本码点提示（不是 token，也不是"没用"的判决）；D01 的 80% / 95% 只是容量提醒；未知不是 0。
- 没有健康评分，也不对账单节省作任何承诺；条目按事实报告，不作品质判决。

### v4.1 工作树与合并的限制

1. **不做受控台账 CLI 脚本（`dsh-context-redline guard claim/notes`）**：属后续独立迭代，严禁顺手混入本次 PR。
2. **不暴露 `workspace-ignored` 存储模式 UI 开关**：继续保持内部支持与默认 `plugin-data`。
3. **不做自动 `git push` / 自动创建 PR / 自动删除源分支或 worktree**：删除/回收工作树由 DSH 归档回收或用户自行操作，本插件永不代删分支。
4. **不做跨仓库或任意自定义分支名合并**：合并目标严格限定本仓本地 `dev` / `main` / `master` / `defaultBranch`。
5. **不修改 DSH 宿主或 `@deepseek-ai/dsh-experimental-worktree` 源码**，不改 `~/.dsh/profiles/**`，不重启生产 `dsh web`。
6. **L0 工作树需要宿主 `worktrees` 服务**：服务不可用时开关禁用，没有 `.guard/worktrees` 回落。
7. **新建规则发车与所有带台账的工作树**（`guard.prepare` / `anchor.start`）**拒绝从脏源检出建树**；插件自己的 `.guard/` 与 `docs/guard/` 台账不算人的脏内容。

## 在编排体系里的位置

本插件**不是**编排引擎。它是 agent 流程里某一步的确定性控制面：哪些上下文被带进一个零历史承载会话，以及结果怎么回来。

企业级 agent 编排的主张是"可控性必须长在模型之外"。用它的五条判据量，本插件是：

| 判据 | 本插件实际做的事 |
|---|---|
| **可拦截** | 未接受的建议不改变投递；最终确认的全文是唯一权威；来源、草稿或决定任何一处变化都会让旧确认失效 |
| **可复现** | 诊断是纯函数：规则里没有时钟、没有随机 ID，规则带版本，指纹确定 |
| **可审计** | 决定文件记下"谁 / 何时 / 为什么"；承载台账冻结精确字节、配置，以及**逐条去向清单**，所以事后能回答"这一条为什么没带进去" |
| **可续跑** | 台账三态恢复，只重放冻结输入，绝不重跑诊断、绝不重发消息 |
| **可复用** | 规则与格式都带版本；旧决定会**整体失效**，而不是被悄悄迁移到新的上下文上 |

以下事情是**有意不做**的（它们属于另一个产品）：注册模型工具、调用模型或 embedding、自动裁剪、改写来源会话、历史检索、任何 continuity 引擎。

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

## 故障排查

DSH 变过版本、准备重启之前，先跑这一条：`dsh-context-redline doctor`（在本仓库里是 `pnpm run doctor`）。它会打印本机 DSH 版本、支持区间、插件有没有进 profile 的组合配置，以及一条可执行的修法——退出码 `0` 能发车，`1` 不能发车但给了解法，`2` 体检查不完（**不要**把 `2` 当成支持）。插件被 DSH 整包跳过时，插件自己的界面根本不会加载：问题只会在这条命令里露头，不在界面上。

## 文档

**已实现**：只读的「上下文体检 V1」卡，位于上下文浏览器与承载会话卡之间。逐条决定只保存在插件本地，未接受的建议不改变投递。

这个分支上的 v4.0 护栏升级已实现并有自动化测试覆盖，但尚未发布；见 [v4.0 有什么新东西](#v40-有什么新东西未发布)。v4.1 的 DSH 工作树与完工人工确认合并同样是「已实现、未发布」；见 [DSH 工作树与完工人工确认合并](#dsh-工作树与完工人工确认合并v41未发布)。

**尚未实现**（范围外）：AI 重建、语义去重、历史检索、自动裁剪，以及任何面向模型的体检工具。

- [用户指南](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)
- [上下文迁移合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/13-context-migration.md)
- [系统提示词与注入边界](https://github.com/idoall/dsh-context-redline/blob/main/docs/14-system-prompt-and-injection.md)
- [承载会话生命周期](https://github.com/idoall/dsh-context-redline/blob/main/docs/15-carrier-lifecycle.md)
- [督导运行设计（v3.1 历史稿）](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md)
- [自主长线护航升级规范（v4.0）](https://github.com/idoall/dsh-context-redline/blob/main/docs/21-autonomous-guard-upgrade-spec.md)
- [v4.0 实施清单与交接](https://github.com/idoall/dsh-context-redline/blob/main/docs/22-autonomous-guard-upgrade-execution.md)
- [DSH 工作树与合并规范（v4.1）](https://github.com/idoall/dsh-context-redline/blob/main/docs/23-dsh-worktree-and-merge-spec.md)
- [v4.1 实施清单与交接](https://github.com/idoall/dsh-context-redline/blob/main/docs/24-dsh-worktree-and-merge-execution.md)
- [问题档案：跨版本缺陷与防回归](https://github.com/idoall/dsh-context-redline/blob/main/docs/18-problem-register.md)
- [上下文体检 V1 合同](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md)
- [上下文体检 V1 执行清单与交接](https://github.com/idoall/dsh-context-redline/blob/main/docs/20-context-diagnostics-execution.md)
- [发车前调研协议（五问、六段、三种结论）](https://github.com/idoall/dsh-context-redline/blob/main/docs/31-preflight-research-protocol.md)
- [上游来源与修改记录](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)

## 许可

原创部分采用 MIT；复制自 `dsh-context` 的部分保留 Apache-2.0。详见 [LICENSE](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE)、[LICENSE-Apache-2.0](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE-Apache-2.0)、[NOTICE](https://github.com/idoall/dsh-context-redline/blob/main/NOTICE) 和 [UPSTREAM.md](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)。本插件是独立 fork，不代表上游作者背书。

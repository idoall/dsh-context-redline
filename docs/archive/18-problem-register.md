> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# 问题档案：跨版本缺陷、根因与防回归

状态：**历史档案（非产品合同）**。整理日期：2026-11-28；合并到 `dev` 时按 0.10.0 的树做了适配。最初覆盖 0.1.0 诊断线（`a4b4442`）与 `release/*` 的 0.1.1–0.3.0；本次新增 dev 0.2–0.10 的补记，并把 0.1.0 诊断线的条目明确标成历史。当前行为以 dev 的代码与 `docs/12`–`docs/15` 为准；v4.0 起运行时行为以 [docs/21](<21-autonomous-guard-upgrade-spec.md>) 为唯一合同（`docs/17` 转为历史设计），实施证据见 [docs/22](<22-autonomous-guard-upgrade-execution.md>)。

> 本文回答三个问题：**出过什么问题、为什么会出、现在靠什么防止再出**。它不是产品合同，也不能扩大权限或作为验收通过的依据。

## 0. 阅读说明

### 0.1 什么算“问题”

- 真实出现过的症状：用户可见、真机可复现、门禁可复现，或确实产生过错误结论的工程判断。
- 能追到根因，并且有修复、绕开方式或明确的硬约束。
- 不含纯设计变更、审美调整和“可能会发生”的假设。

### 0.2 状态口径

| 状态 | 含义 |
|---|---|
| 已修复·现行（自动门禁） | 当前代码包含修复，且有测试/脚本会在回归时变红。 |
| 已修复·现行（人工验证） | 当前代码包含修复，但只有真机测量或人工核对，没有自动门禁。 |
| 已修复·现行（范围受限） | 当前代码有修复和门禁，但门禁只证明限定范围，限制写在 §5。 |
| 已修复·已移除 | 问题所在模块已随重写或减法删除；代码不再存在，但教训适用于后续实现。 |
| 已修复·发布分支 | 修复先在 `release/*` 分支发布；dev 0.10 已包含，0.1.0 worktree HEAD 不含。 |
| 已修复·dev 历史 | 修复在 dev 的 0.1.1–0.10 版本线内；当前 dev 已包含。 |
| 已修复·诊断线 | 修复属于 0.1.0 体检 V1 线；该功能未进入 dev 0.10，仅作历史证据。 |
| 已缓解·待生效 | 代码已改，但需要重启或真实环境验证才能确认生效。 |
| 约束 | 平台或流程的硬约束，不是可以“修掉”的 bug。 |
| 未决 | 已知限制、文档矛盾或验收口径问题，尚未处理。 |

### 0.3 严重度

| 级别 | 判据 |
|---|---|
| P0 | 会丢数据、破坏许可/隐私边界，或让用户未审阅的内容被投递。 |
| P1 | 功能整体失效、静默给出错误结论，或需要回滚大量代码。 |
| P2 | 局部功能/交互/文档/发布卫生问题，有明确绕开方式。 |

### 0.4 证据与复现

- 现行提交：`git log --oneline`；本档案中的短哈希都可以用 `git show <hash>` 复核。
- 归档文档：`docs/00`–`docs/11` 已在 `445f2f1` 删除，**不要恢复**；需要历史证据时用
  `git show bc9f918:docs/01-platform-facts.md`、`git show bc9f918:docs/10-execution-checklist.md`、
  `git show bc9f918:docs/11-session-handoff.md`。
- 现行文档：dev 的 `docs/12`–`docs/15`、`docs/17-goal-supervisor-design.md` 与 `docs/18`；0.1.0 诊断线在 2026-11-28 以 cherry-pick（`a4b4442`）进入 dev，合同与执行清单随之重编号为 `docs/19-context-diagnostics-v1.md`、`docs/20-context-diagnostics-execution.md`。v4.0 的运行时合同是 `docs/21-autonomous-guard-upgrade-spec.md`，实施与门禁证据在 `docs/22-autonomous-guard-upgrade-execution.md`；`docs/17` 自此只作历史设计。
- 发布分支：`release/0.1.1`–`release/0.3.0` 上有 0.1.1–0.3.0 的提交；**dev 0.10 已包含它们，0.1.0 worktree HEAD 不含**。用
  `git show release/0.1.1:docs/releases/v0.1.1.md` 等方式复核，本文把它们单列为“发布分支补记”，避免和 0.1.0 诊断线混在一起。
- 链接范围：本文的本地链接已按 dev 树校验；0.1.0 诊断线的历史条目保留当时的路径口径，其合同与测试现已随合并进入 dev（`docs/19`、`docs/20`）。
- 门禁：`node scripts/check-docs.mjs`、`node scripts/release-check.mjs` 以及 `AGENTS.md` 的完整命令表。

### 0.5 规模

本档案收录 **77** 条产品/工程问题（47 条 0.1.0/发布线可复核问题 + 17 条 dev 0.2–0.10 补记 + 7 条 v4.0 补记 + 1 条 v4.6 预检补记 + 3 条 v4.6 里程碑阻塞补记 + 1 条 v4.8 主仓 `lib` 补记 + 1 条 v4.9 回合边界补记）和 **6** 条过程性教训；产品问题中 **6 条 P0**，过程教训按实际影响另标。这不是“所有提交的清单”，而是按根因归并后的可复用档案。

### 0.6 在 dev 上的读法

本档案是跨版本历史，不是“dev 当前代码体检报告”。状态列描述的是**条目所属版本线**上的最后状态；合并到 dev 后，请按下面的适用范围阅读：

| 范围 | 在 dev 0.10 上的读法 |
|---|---|
| §2.1 命名空间、§2.3 本地数据、§2.4 CAR-01/CAR-02 | 多数仍是 dev 的现行约束；具体文件/测试以 dev 树为准。 |
| §2.2.1 PLT-09–PLT-14 | dev 已包含 0.1.1–0.3.0；它们是 dev 的早期历史，不是“待修”。 |
| §2.5 DIA、CAR-03/CAR-04 | 属于 0.1.0 体检 V1 线，**没有进入 dev 0.10**；保留为历史证据，相关链接已改成代码路径。 |
| §2.6 界面、§2.7 发布门禁、§3 过程教训 | 多数是通用教训；dev 的界面/发布流程已演进，不能逐条当作现状。 |
| §2.8 dev 工作线补记 | 本次为 dev 0.2–0.10 新增，直接对应 dev 的提交与测试。 |
| §2.9 v4.0 补记（DEV-20–DEV-26） | 直接对应本次 v4.0 的修复与回归测试；运行时合同是 `docs/21`，不是本文。 |
| §2.10 v4.1 补记（DEV-27–DEV-30） | 直接对应本次 v4.1 工作树与合并的修复与回归测试；运行时合同是 `docs/23`，不是本文。 |

## 1. 总览

### 1.1 产品问题中的六个 P0

| ID | 一句话 | 真实后果 |
|---|---|---|
| PLT-01 | 系统/开发者消息的正文取错字段 | 系统提示词全文恒为空串；错误夹具还把 bug 锁成绿色。 |
| PLT-02 | 把 80 字列表预览当正文 | 早期尝试点一次“编辑+应用”就把整条消息截成 80 字。 |
| DAT-01 | 草稿并发保存没有串行化 | 两个标签页同时保存，静默丢一条本地改动，或 `ENOENT` 保存失败。 |
| DAT-02 | 草稿文件名大小写折叠/超长/无归属校验 | 不同会话串档、超长 id 无法保存、可能读到别的会话草稿。 |
| DAT-03 | 宿主不做二次能力校验 | 旧页面可把 `assistant/message` 存成本地改动，后续当“用户改好的上下文”投递。 |
| CAR-01 | 确认框审阅的字节与实际投递的草稿脱钩 | 用户确认的是 A，实际创建会话写入的是 B。 |

### 1.2 七个反复出现的根因

1. **字符串身份没有分家。**（NS-01–NS-06）路由、投影 key、slot id、设置命名空间、CSS 类名、`data-*`、工具归因标记——平台大多按字符串相等分派；同名往往静默顶掉或共用，只有少数会抛错。
2. **“声明”与“真实形状”不一致。**（PLT-01、PLT-03）事件正文是一层还是两层、投影 schema 是否 `.strict()`、state 与 wire 是否都声明了新字段、安装树 `.d.ts` 的真实签名——任何一处靠猜，都会得到空串、丢字段或运行时 `unrecognized_keys`。
3. **本地唯一副本缺少并发与归属保护。**（DAT-01–DAT-03）草稿、体检决定、承载台账都不在会话日志里；它们一旦被覆盖，没有第二份可恢复。
4. **预览、摘要、缓存被当成权威全文。**（PLT-02、CAR-03）80 字预览、列表摘要、旧确认 token、不同捕获的指纹，都不能替代“用户审阅时的那份字节”。
5. **门禁的“绿”被错误读取。**（REL-07、PR-03、PR-05）只看 `tail -1`、只看退出码、只看自己跑过的 lane、把 fixture 当生产——都会让真正的红被读成绿。
6. **文档覆盖用户的删除决定。**（PR-01）旧计划行没有在用户裁定后同一轮标作废，下一个会话就会把已删功能“做回来”。
7. **改动宿主半边却只刷新客户端。**（PLT-05）客户端 bundle 按请求下发，宿主插件在进程启动时加载；两者不是同一次更新。

## 2. 分类台账

### 2.1 共存与命名空间（NS）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| NS-01 · P1 | 复制上游后，同路径 HTTP 路由注册直接抛错；同投影 key 同 `stateVersion` 静默共用先注册者的定义，不同 `stateVersion` 直接抛错。 | 路由 path 与投影 key 原样继承；平台按字符串相等分派。 | `7226301` 完成命名空间分家；现行路由见 [redline-route.ts](<../src/shared/redline-route.ts>)，投影 key 为 `redlineTimeline` / `redlineHeaders` / `redlineActivity`。 | `scripts/namespace-contract.mjs` 面 1–3；[namespace.spec.ts](<../tests/edit/namespace.spec.ts>)。 | 已修复·现行（自动门禁） |
| NS-02 · P1 | 设置命名空间、`conversation.view` 等 slot id、localStorage key、locale 命名空间与上游同名；改一边另一边跟着变，或后注册者顶掉先注册者，控制台无报错。 | 身份字符串原样复制；这些面多数是静默失败。 | `7226301` 全部分家；宿主设置注册后来在 `a2ce25b` 整段删除（目标运行时没有 `settings.register`），偏好改走 loader Config。 | namespace 面 4–7；[settings.spec.ts](<../tests/client/settings.spec.ts>)、[index.spec.ts](<../tests/client/index.spec.ts>)。 | 已修复·现行（自动门禁） |
| NS-03 · P1 | 与上游共用 13 个 CSS 变量、36 个通用工具类、`.lc-*` 类名；两边样式都注入同一 document，同特异性下后注入者覆盖先注入者，无报错。 | 复制上游 chrome 时没有做 CSS 闭包；Tailwind 工具类与变量同名。 | `7226301` 改 `redline-*` 前缀；`fa175e2` 用 `:where(.redline-root, …)` 零特异性收缩、独立色板、`@theme inline` 间距。 | [css-closure.mjs](<../scripts/css-closure.mjs>) ②′；namespace 面 8。 | 已修复·现行（自动门禁） |
| NS-04 · P1 | 修共享色板时把 `@theme static` 的键改成 `--redline-color-*`，Tailwind 整块不再发射，所有 `var(--redline-color-*)` 失效；产物里声明 0 次。 | Tailwind theme 命名空间是固定的；改键名等于删声明。 | `fa175e2` 改用普通 `:root` CSS 变量，不再依赖 theme 命名空间。 | css-closure ②′ 自足检查：每个读取点必须有同名声明；反向验证删掉色板块会红。 | 已修复·现行（自动门禁） |
| NS-05 · P1 | 与上游共用字符串属性 `attributedOriginal` 做工具归因剥壳标记；上游把我们的 wrapper 当成它自己的旧 wrapper 剥掉，归因静默失效。另：hook 持有整个 `Context`，把 agent/会话日志钉在内存。 | 字符串键跨插件可见；长生命周期 hook 不应持有 request-scoped context。 | `39ebe86` 改用 `Symbol.for('dsh-context-redline/tools.register.original')`；只存 `reader.fiber.name`；用 `rawInstanceOf` 取稳定实例。 | [attribution.spec.ts](<../tests/host/attribution.spec.ts>) 22 条。 | 已修复·现行（自动门禁） |
| NS-06 · P1 | 五个 `data-*`（`data-agent` / `data-cat` / `data-catdim` / `data-seq` / `data-kind`）与上游同名，QA 选择器同时命中两边；`placement:'all'` 时面板同时挂 tab 与侧栏，三个写死的 DOM id 在同一 document 里重复。 | 诊断属性与 DOM id 没有命名空间/实例隔离。 | `6bb6479` 全部改 `data-redline-*`；`a978613` 用 `useId()` 生成每实例唯一 id，并加数据属性锚给测试/QA。 | namespace 面 5/5′。 | 已修复·现行（自动门禁） |

> **深读 A：为什么同名冲突多半是静默的。**
> 路由和投影 key 走的是“先查表、再决定抛错还是复用”的路径；slot、设置命名空间、localStorage、CSS 则连表都不查。两个插件同时挂载时，后加载的一方只是覆盖前者的字符串键，界面看起来“有点不对”，控制台却是干净的。`namespace-contract.mjs` 的价值不是“检查命名风格”，而是把每个已知静默面变成一条会红的断言；新增任何全局字符串键，都必须同时加面。

### 2.2 平台契约与版本（PLT）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| PLT-01 · P0 | 系统提示词/开发者消息的全文恒为空串；`node.read` 对 `system/message` 永远返回 `''`。 | 只有 `user/message` 把消息直接挂 `data.content`，其余是 `data.message.content`；实现把 system 与 user 归成一支，`developer/message` 完全未处理；测试夹具是手搓错形状，反而把 bug 锁绿。 | `9ed47a5` 分两支读取并补 developer；夹具换成真实 durable 形状。 | [fulltext.spec.ts](<../tests/edit/fulltext.spec.ts>) 的“one extraction per underlying event type (REAL durable shapes)”与表驱动“every durable surface type…”。 | 已修复·现行（自动门禁） |
| PLT-02 · P0 | 更早的 v2 尝试把上游投影的 `text`（80 字、空白折叠预览）当编辑器正文；点一次“编辑+应用”把整条消息截成 80 字。 | 列表预览与 durable 全文是两个东西；当时没有全文读取路径。 | 走 Session Query / `node.read` 全文；[docs/13](<13-context-migration.md>) 明确禁止用预览代替全文。 | `fulltext.spec.ts` 的“the prefill is the FULL text, never the 80-character preview”；[redline-edit.spec.ts](<../tests/client-ui/redline-edit.spec.ts>) 的全文本预填断言。 | 已修复·现行（自动门禁） |
| PLT-03 · P1 | 运行时升级到 `0.2.1-alpha.1` 后，投影 wire 校验报 `unrecognized_keys: notices, lastRequestSeq`；旧版本上 state schema 静默丢弃这两个字段，所以一直没暴露。 | wire schema `.strict()` 未声明新字段；state schema 非严格 `z.object` 静默丢弃；两份 schema 都用 `as unknown as` 转型，TypeScript 查不到接口与 schema 的差异。 | `a4df1ed` 在 state 与 wire 两份 schema 都声明字段，并加“state schema 必须声明这两个键”的守卫。 | 当时的 `tests/host/index.spec.ts`；规则保留：新增投影字段必须同时改两份 schema。字段后来随团队功能回退删除（`ffd63e9`）。 | 已修复·已移除 |
| PLT-04 · P1 | `installSettings()` 调 `ctx.settings.register(ns, schema)`，目标运行时没有这个方法；整段注册永不生效，但也不报错。 | 照上游/旧注释假设 API 存在，未在安装树 `.d.ts` 核实。 | `a2ce25b` 删除 `src/host/settings.ts` 与调用；偏好改用 loader Config 的 `.volatile()` 字段和 `plugins.bundle.config` 卡片。 | 当前实现只保留一条偏好活路；[settingsCard.tsx](<../src/client/components/settingsCard.tsx>)。 | 已修复·现行 |
| PLT-05 · P1 | 新增宿主 op / 改投影 schema / 改 `child.start` 后，运行中的 `dsh web` 仍答 `unknown-op` 或旧行为；客户端硬刷新只更新 bundle，不会重载宿主插件。 | 宿主插件在进程启动时加载；客户端 bundle 按请求下发。 | 流程约束：宿主半边改动必须等用户重启；验收记录必须区分“客户端刷新可见”与“宿主重启后可见”。参见 `f1bfc73`、`a4df1ed`、`546452f`、`dba9a97`、`4cc6222`。 | 文档门禁与 `AGENTS.md` 的“不重启生产”硬约束；无自动测试。 | 约束（流程） |
| PLT-06 · P1 | 直接读 `session.v4.jsonl.zstd` 只能解出第一帧（session 头一行），拿不到事件；Node 的 zstd 只解第一帧，本机也没有 zstd CLI。 | 会话日志是多帧 zstd 追加文件，不是普通单帧压缩。 | `068665f` 放弃直读文件，改走平台读路径（`sessionQuery.observeSession` / detail route）。 | 归档 `docs/01` F60；当前代码只走 Session Query。 | 已绕开（约束） |
| PLT-07 · P1 | `child.start` 报 `Cannot read properties of undefined (reading 'header')`；官方团队答 `agent "undefined" is not a member`；`spawnTeammate` 拒绝中文显示名。 | `request.parent` 要活 Agent 对象不是 id；`prompt` 要 `ContentBlock[]`；`signal` 在最外层；Agent 身份在 `id` 而 `sessionId` 为 null；成员名必须 lower-kebab、≤64、≠`lead`。 | `f1bfc73`、`546452f`、`dba9a97`。 | 当时 [child.spec.ts](<../tests/channel/child.spec.ts>) 的形状/身份/名字断言。 | 已修复·已移除 |
| PLT-08 · P1 | 设计前提写“fork 种子为空，子会话不带历史”；真机 V11 发现子会话日志 5699 条（父 5686 + 13），完整继承父历史；但本地草稿仍不在日志里。 | 从静态类型/不完整探针推断平台行为，未做端到端验证。 | `588a789` 记录 F50 并改正文档；把“为什么逐字写首条任务”的理由从“没有历史”改成“有历史但没有本地改动”。 | 真机探针记录；当前 carrier 不再使用 fork。 | 已修复·已移除 |

> **深读 B：错误形状会被“绿测试”保护。**
> PLT-01 最危险的地方不是读错字段，而是测试夹具也按错误形状手搓。实现和测试共享同一个错误假设，门禁越绿，越说明这条错误被固定住了。修法不是“改一个字段”，而是把夹具换成真实 durable 形状，再加一条表驱动守卫：以后新增一种 durable 事件，必须先补一行真实形状夹具，否则红。PLT-03 是同一根因的另一种表现：state 与 wire 两份 schema 一份宽、一份严，窄的那份在旧版本上把问题藏住，严的那份在升级后才爆。

### 2.2.1 发布分支补记（0.1.1–0.3.0，dev 已包含）

以下 6 条先在 `release/*` 分支发布；**dev 0.10 已包含，0.1.0 worktree HEAD 不含**。单独列出是为了保留版本线出处，避免把 0.1.1–0.3.0 的修复和 0.1.0 诊断线混在一起。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| PLT-09 · P1 | 用户在会话里切换模型/推理档后，承载预览仍显示启动时的旧模型；省略推理档会继承旧值；恢复承载会话时也没有按当前实际模型核对。 | 读 `agent.options`（启动配置）而不是 Session 当前的 `agent.model.current()`；没有“当前选择”这一面。 | `7919ace`（0.1.1）：新增 `currentModelSelection()`；预览与恢复都读当前选择；未知/不一致停止，不自动改模型。 | `release/0.1.1` 的 `tests/channel/carrier.spec.ts`（“preview reads the current model selection…”）；当前 worktree 的同名测试文件没有这些用例。 | 已修复·dev 历史 |
| PLT-10 · P1 | 用户切换预设后，承载预览仍用创建时的固定头 `session.header.agentPreset`；预设读不出来时可能退回旧创建预设。 | 把不可变的创建头当成当前选择；没有走 `agentPresets.presetForSession`。 | `7919ace`：读当前记录预设；未知预设保持未知，绝不复活创建预设。 | 同分支测试“preview uses the selected preset…”“unresolved authoritative preset never revives…”。 | 已修复·dev 历史 |
| PLT-11 · P1 | DSH 0.2.2 把会话投影注册改成异步；`apply()` 没有 await，插件可能在投影就绪前激活；详情读取用已弃用的 `stateOf(key)`；注册失败可能被当成成功。 | 平台契约从同步改为异步，代码仍按同步假设；没有保留 registration handle。 | `7919ace`：`apply` 改 async，await 三个注册，保留 `timeline` handle 传给详情通道；注册失败 reject 激活。 | 同分支 `tests/host/projection-activation.spec.ts`。 | 已修复·dev 历史 |
| PLT-12 · P1 | 新版工具结果历史把输出直接放在 `message` 上（`role: 'tool'`），旧代码只读 `tool-result` 包装块，导致历史详情的正文、`toolCallId` 配对、错误状态丢失。 | 只兼容旧日志形状，没兼容新形状。 | `7919ace`：`historyPage.ts` 先读 message 上的 `toolCallId`/内容，再回退旧 block；两种形状都保留。 | 同分支 `tests/client/historyPage.spec.ts`。 | 已修复·dev 历史 |
| PLT-13 · P2 | 发布工作流里 GitHub Release 只 `needs: package`，npm 发布失败也可能创建 Release，造成同一版本 npm 与 GitHub 发布状态不一致。 | 发布步骤之间没有“npm 成功”依赖。 | `7919ace`：GitHub Release 改为 `needs: [package, publish]`。 | 同分支 `.github/workflows/release.yml`；当前 worktree 无此改动。 | 已修复·dev 历史 |
| PLT-14 · P2 | 支持基线/依赖契约随 DSH 0.2.2-rc.1→rc.5 漂移：`engines.dsh`、Node 下限、Zod 4.6.6、`dsh-error` peer、投影异步注册、工具结果形状；不更新会让用户在新 DSH 上装到不兼容版本。 | 支持范围写死在旧基线；没有把 DSH rc 变更逐项复核。 | `7919ace`（rc.1）、`a0ae601`（rc.4）、`187412e`（rc.5）：更新 `engines`/peers、测试 fixture、README/CHANGELOG；0.1.2/0.1.3 复核未移除所用接口。 | 各分支 `docs/releases/v0.1.1.md`–`v0.1.3.md`；`tests/edit/release-metadata.spec.ts`、`tests/host/version.spec.ts`。 | 已修复·dev 历史 |

> `0.2.0` / `0.3.0` 是功能新增（首尾锚点、每轮运行时规则），不是缺陷修复；它们保留上述 0.1.x 修复，故不单列为问题条目。发布说明见各分支的 `docs/releases/v0.2.0.md`、`docs/releases/v0.3.0.md`。

### 2.3 本地数据与并发（DAT）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DAT-01 · P0 | 两个标签页同时保存：后写覆盖先写（静默丢一条本地改动）；或两者用同一个 `.tmp-` 名，一个 rename 后另一个 `ENOENT`。 | `draft.update` 是“读整表→改一条→整文件覆写”，没有按会话串行；临时文件名同 pid 同毫秒会撞。 | `63f6cc6` 加 `withSessionLock`：同一会话串行、不同会话并行；临时名加 ticket。 | [redline-ops.spec.ts](<../tests/channel/redline-ops.spec.ts>) 的“two saves started together both survive”与“a save racing a discard keeps the final file coherent”。 | 已修复·现行（自动门禁） |
| DAT-02 · P0 | macOS 大小写不敏感，`Session-A` 与 `session-a` 落到同一草稿文件；超长 session id 撞 255 字节上限 `ENAMETOOLONG`；读回时不核对文件里的 `sessionId`，可能把别人的草稿当自己的。 | 文件名只用百分号编码；无归属校验。 | `b737d13` 改成“可读前缀 40 字 + FNV-1a 哈希”，`readTable` 校验期望的 `sessionId`。 | [draft-files.spec.ts](<../tests/edit/draft-files.spec.ts>) 7 条。 | 已修复·现行（自动门禁） |
| DAT-03 · P0 | 宿主 `draft.update` 只校验 `sessionId`/`seq`/字段类型/live/轮次，不校验底层事件类型；旧页面、另一标签页或直接 POST 可把 `assistant/message` 存成本地改动，后续当“用户改好的上下文”写进首条消息。另有 `shadowed` 被当成“没有这一条”，错误码是手写字符串、客户端没有句子。 | 客户端能力判断被当成宿主校验；错误码未收进单一码表。 | `b2a9256` 宿主侧二次 `ability()` 校验；拆分 `not-found` / `shadowed`；错误码收进 `REDLINE_ERROR` 并补齐中英文；`draft.drop` 同一道门，无可丢时不建空文件。 | `redline-ops.spec.ts` 的类型拒绝/not-live/turn-open/no-op 用例；[error-copy.spec.ts](<../tests/client-logic/error-copy.spec.ts>)。 | 已修复·现行（自动门禁） |

> **深读 C：本地唯一副本的三条底线。**
> 草稿、体检决定、承载台账都不在会话日志里；它们是唯一副本。因此：(1) 同一会话的“读—改—写”必须串行，临时文件名必须唯一；(2) 文件身份必须能区分大小写、长度安全，读回时必须核对归属；(3) 客户端说“这个类型能改”不算数，宿主必须按真实 durable 类型再判一次。三条缺任何一条，症状都不是“报错”，而是“看起来保存成功，实际上少了/串了/投递了别的东西”。

### 2.4 迁移与承载（CAR）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| CAR-01 · P0 | 确认框里审阅的是草稿 A；点确认前另一个标签页把草稿改成 B，`child.start` 仍按最新草稿创建，实际投递的不是审阅过的字节。 | `child.plan` 与 `child.start` 之间没有版本绑定/临界区。 | `e353877` 在 plan 返回 `draftRevision`，start 在 per-session lock 内重验，不一致返回 `redline/drafts-changed`。当前 carrier 用不透明确认 token 绑定来源/草稿/最终全文，见 [docs/13](<13-context-migration.md>) 与 [docs/15](<15-carrier-lifecycle.md>)。 | [carrier.spec.ts](<../tests/channel/carrier.spec.ts>) 的“changing either the draft or source surface after preview rejects the old token before creation”。 | 已修复·现行（自动门禁） |
| CAR-02 · P1 | 生产 `0.2.1-rc.2` 上 `agent.followup` 后 `sessions.flush()` 返回 `true`，但紧接的 `readSession()` 有时看不到刚写入的事件；创建侧报 `prompt-not-persisted`，回程侧落 `uncertain`。 | flush 不保证读可见；代码只读一次就判定 `absent`。 | `0a6065f` 加 `coldMatchWithRetry`：只在 `absent` 时按 200/500/1000ms 重读，最多 3 次；`exact`/`conflict` 立即返回；用尽仍 `absent` 照旧失败，不重发。 | [carrier-control.spec.ts](<../tests/channel/carrier-control.spec.ts>) 的“a cold read that becomes visible a moment after flush…”“the return delivery retries a lagging cold read…”“a request-id conflict is definite and is never retried”。 | 已缓解·待生效 |
| CAR-03 · P1 | 每条已接受的体检裁剪在 `carrier.plan` 里都被判 stale，裁剪永远不生效。 | 写决定时用体检捕获的 `surfaceFingerprint`/`draftRevision`，plan 却用严格捕获的指纹去比；两份算法不同。 | plan 在有决定时用 `runDiagnostic` 重算 scope，与写决定时同一份观察；无决定时保持旧行为；算不出报告则拒绝。 | `tests/channel/diagnostic-carrier.spec.ts`（0.1.0 诊断线）的“closed loop: read → decide → plan → confirm → recovery”。 | 已修复·诊断线（0.1.0） |
| CAR-04 · P1 | 宿主读不出轮次边界（`turnKnown=false`）时被当成“已闭合”，`diagnostic.decide` 在连普通草稿都不许写的会话上接受裁剪。 | 把 `live`（进程是否托管）与 `turnKnown`（边界是否读得出）混成一个状态。 | 拆分两态；`readOnly` 包含 `turnKnown === false`；三个 op 按 `notLive` 拒绝。 | `diagnostic-carrier.spec.ts` 的“D1: an unreadable turn boundary is read-only and refuses every local write”。 | 已修复·诊断线（0.1.0） |

> CAR-03/CAR-04 属于 0.1.0 体检 V1 线；该功能已随 2026-11-28 的合并进入 dev（合同 `docs/19`、执行清单 `docs/20`），以下保留为历史证据。

> **深读 D：确认绑定的是一个“时点”，不是一段文本。**
> CAR-01 和 CAR-03 是同一个错误的两个方向：一个把“最新草稿”当成“审阅时的草稿”，一个把“另一份捕获的指纹”当成“写决定时的指纹”。只比较文本还不够——文本可能相同而来源版本、草稿版本、规则版本已经变了。正确的对象是“审阅那一刻的完整 scope”：来源指纹、草稿 revision、最终全文、体检决定 revision、模型配置，全部冻结进确认 token；确认后只重放这份冻结输入，不再读当前草稿。

### 2.5 上下文体检（DIA，0.1.0 诊断线）

> 本节属于 0.1.0 体检 V1；该线现已随合并进入 dev（合同 `docs/19`、执行清单 `docs/20`，实现见 `src/host/redline-diagnostic-*.ts`）。以下条目保留为历史证据。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DIA-01 · P1 | `rulesVersion` 变化被 store 当 corrupt 拒绝，导致 `docs/19-context-diagnostics-v1.md`（0.1.0 诊断线） §6.2 的“规则变化 = 整体 stale，可查看/清除”永不可达。 | store 把“格式版本”与“规则版本”混成一个 expected 校验。 | store 不再传 `expectedRulesVersion`；staleness 交给 `isDiagnosticDecisionStale`；缺/非法 `rulesVersion` 仍拒绝。 | `tests/channel/diagnostic-store.spec.ts`（0.1.0 诊断线）的“a changed rulesVersion is readable and stale”与“a MISSING rulesVersion is still refused”；carrier 的 D2。 | 已修复·诊断线（0.1.0） |
| DIA-02 · P1 | D01 用 A 来源的占用除以 B 来源的窗口；一边有快照、另一边没有，也被当成同一切面。 | 只比较单位/数值，没有 `sameBasis`（同单位 + 同 source + 快照一致）。 | D01 改用与 D04 同一条 `sameBasis` 判据；一边缺快照也算不一致。 | `tests/edit/diagnose.spec.ts`（0.1.0 诊断线）的“不同来源的占用与窗口不相除”“一边有快照、另一边没有也不相除”。 | 已修复·诊断线（0.1.0） |
| DIA-03 · P1 | `dismiss` 决定落在 `finding:<id>` 级 key，但撤销时客户端仍带 `sourceKey`，点“撤销”像坏掉。 | finding 级与 sourceKey 级决定的 key 形状不同；UI 没有按决定层级发请求。 | 撤销 finding 级决定时不带 `sourceKey`；`diagnostic.decide` 对 `dismiss`/`clear` 走 finding 分支。 | `tests/client-ui/diagnostics.spec.tsx`（0.1.0 诊断线）的“dismiss 是 finding 级决定：撤销时不带 sourceKey”。 | 已修复·诊断线（0.1.0） |
| DIA-04 · P2 | 同一附件同时产生 `unsupported-media`（宿主）与 `rejected-media`（诊断器）两个同义阻断码。 | 两半各写一套码，没有共享词表/去重。 | 统一为 `unsupported-media`，按身份去重；测试与 demo fixture 同步。 | `tests/edit/diagnose.spec.ts`（0.1.0 诊断线）的 D06 用例；`tests/channel/diagnostic-capture.spec.ts`（0.1.0 诊断线）。 | 已修复·诊断线（0.1.0） |

### 2.6 界面与可访问性（UI）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| UI-01 · P2 | 点“丢弃这条改动”后编辑器仍显示被丢弃的正文，像没生效；保存后再点编辑，编辑器预填原文而非已保存版本，像改动丢了/不能再改。 | 丢弃只删草稿表，没清 `editor` 状态；编辑预填用原文而不是“当前生效版本”。 | `c0359f0` 丢弃时收起编辑器并清错误/成功态；`ea1d494` 预填上次保存的正文，行上显示当前生效版本。 | `redline-edit.spec.ts` 的“discarding… COLLAPSES the editor”；[drafts.spec.ts](<../tests/edit/drafts.spec.ts>) 的“with a local edit the row shows YOUR saved version”。 | 已修复·现行（自动门禁） |
| UI-02 · P2 | 编辑器“保存”左上角有飘的 `?` 角标压住按钮；高级编辑处有 `cursor: help` 问号光标但点不了；未配对工具名渲染成 `?`。 | 批注时代留下的角标/光标样式未随功能删除；工具名兜底成 `?`。 | `4d490ca` 删角标、说明改挂 `title`；`cc957bb` 删 3 处 `cursor: help` 与 1 条死规则；`e2af0a6` 工具名认不出时不渲染标签。 | `redline-edit.spec.ts` 的 qfloat=0；`css-closure.mjs` ②‴ 0 个 `cursor: help`；真机复核 0 个 `?`。 | 已修复·现行（自动门禁） |
| UI-03 · P2 | 粗指针下“比前步/比前轮”仅 17px 高、下拉 25px，低于 44px 触控目标。 | coarse 规则只放大 `.redline-btn`，没有覆盖 demo 的宽集合。 | `9e34944` 把 `.btn` / `.btn.sm` / `.seg` / `.chipstep` / `.sw` / `.catrow` / `.row-main` / `.tcell` 纳入 `min-height:44px`。 | [browser.css](<../src/client/styles/browser.css>) 的 coarse 规则 + 真机测量；无自动测试。 | 已修复·现行（人工验证） |
| UI-04 · P2 | 确认框里的 `**最后聊完的那一轮**` 原样显示成光秃秃星号，因为纯文本渲染不解析 markdown。 | 文案把文档强调语法带进 UI；渲染层坚持纯文本。 | `bc9f918` 把 `**` 改成中文引号或去掉；不改渲染层。 | [copy.spec.ts](<../tests/client-logic/copy.spec.ts>) 词典任何值不许含 `**`/反引号；[orchestrate.spec.ts](<../tests/edit/orchestrate.spec.ts>) 规定项。 | 已修复·现行（自动门禁） |
| UI-05 · P2 | 重写底栏时删掉提供 `display:flex` 的通用规则，两个按钮左对齐贴在一起；浅色主题下任务块/输入框与背景同为 `#fff`，placeholder 用 `label-dimmed` 几乎不可见。 | 只留 `justify-content`/`gap` 没有 `display`；误把 `label-dimmed` 当文字色；浅色主题 `bg-base`/`bg-layer-1..3` 都是 `#fff`。 | `5cb4c8b` 底栏自带 `display:flex`；任务块用 `interactive-bg-hover-solid`，输入框 `bg-layer-1` + `border-l4`，placeholder 用 `label-caption`。 | [child-card.spec.ts](<../tests/client-ui/child-card.spec.ts>) 的两条 CSS 原文断言。 | 已修复·现行（自动门禁） |
| UI-06 · P1 | 统计卡仍在顶部整宽横幅；三格网格退化成单列（`grid-template-columns: 451.5px`），因为 Tailwind 任意值类 `grid-cols-[repeat(auto-fit,minmax(108px,1fr))]` 没有被生成。 | 误判“用户没刷新”，没先 fetch 组合 bundle 验证；Tailwind 任意值候选不在生成结果里。 | `0a0b9ee` 统计卡移入左列第一位、删 `.redline-head` 拉伸规则；网格写进 [stats.css](<../src/client/styles/stats.css>)。 | [panel-cards.spec.ts](<../tests/client-ui/panel-cards.spec.ts>) 断言统计卡在 masonry 左列、TSX 不许再用 `grid-cols-[`。 | 已修复·现行（自动门禁） |
| UI-07 · P1 | 宿主级 CSS 用 `:has(.redline-root)` 间接限定；若宿主改成“常驻只隐藏”，面板在别的 tab（包括上游插件）仍存在，规则会藏掉宿主输入框/宽度拖柄。 | 把“挂载”当成“可见”，没有真实可见性标记。 | `88a735a` 加 `useSurfaceVisibility`（IntersectionObserver）维护 `data-redline-active`；宿主级规则要求该标记；无 API 时退回挂载即活跃。 | [surface-visibility.spec.ts](<../tests/client-ui/surface-visibility.spec.ts>) + css-closure ②″。 | 已修复·现行（自动门禁） |
| UI-08 · P2 | 按文件名整份删除 `fileCard.css` 时，把两张卡共用选择器列表里仍活着的 `.redline-br-toolctl` / `.redline-br-tool-search` 一起删掉，浏览器卡出现裸样式（无定义）。 | 以文件名/注释判断样式归属，没有按选择器核对。 | `c8bac94` 把两条规则迁进 `browser.css`。 | `css-closure.mjs` ③ 自足（组件用的类必须有定义）——这次在删除方向也救了场。 | 已修复·现行（自动门禁） |

### 2.7 发布、打包与门禁（REL）

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| REL-01 · P1 | `repository.url` 缺失导致插件信息卡 GitHub 行空白；`prepack` 缺失导致干净 clone 发布空 `lib/`；`files` 缺 `CHANGELOG.md`；两份 README 的 40 个仓库相对链接在 npm 页面 404。 | 只按本地工作区验证，没按 npm 包内容验证。 | `632ec54` 补 `repository`/`prepack`/`files`；`9b8aee3` README 链接改绝对 URL，新增 `pack:check`。 | [check-release-ready.mjs](<../scripts/check-release-ready.mjs>)（README 不许相对链接、npm 前提）、[check-package.mjs](<../scripts/check-package.mjs>)、`pnpm pack --dry-run`。 | 已修复·现行（自动门禁） |
| REL-02 · P1 | 两个临时探针（宿主 `probe.services`、客户端 `?redline-probe=1`）可能随发布；其中 `probe.services` 会回传被遮蔽原文的前 40 字。 | 调试面没有发布门禁；探针口径超出“只回答在不在”。 | `632ec54` 删掉正文片段，只留三态 readback；新增 `check-release-ready`，探针还在时它红，删掉后自动绿；探针最终移除。 | `check-release-ready.mjs` + [release-check.mjs](<../scripts/release-check.mjs>)。 | 已修复·现行（自动门禁） |
| REL-03 · P2 | `package.json` 的 SPDX 许可写成 `MIT`，但复制自 `dsh-context` 的部分是 Apache-2.0。 | 只看了原创代码许可，漏了上游部分。 | `a664af6` 改为 `MIT AND Apache-2.0`；`NOTICE` / `LICENSE-Apache-2.0` / `UPSTREAM.md` 保留。 | `check-package.mjs` 校验 license 表达式。 | 已修复·现行（自动门禁） |
| REL-04 · P1 | `publishConfig.provenance = true` 让本地 `npm publish` 在不支持的 provider 上失败。 | 把 CI 的 provenance 需求写进通用 `publishConfig`。 | `cccf150` 从 `publishConfig` 移除，CI 命令显式 `--provenance`。 | `check-package.mjs` 禁止 `publishConfig` 强制 provenance；[check-workflows.mjs](<../scripts/check-workflows.mjs>) 校验 CI 命令。 | 已修复·现行（自动门禁） |
| REL-05 · P2 | 版本探针的 fixture 目录含 `node_modules`，被 `node_modules/` 忽略规则吞掉；干净 clone 没有 fixture manifest，测试靠仓库真实依赖“碰巧”通过。 | 忽略规则与 fixture 需求冲突；本地有文件所以没暴露。 | `143857d` 加 `!tests/host/fixtures/**/node_modules/` 例外并提交 fixture。 | `.gitignore` 例外 + [version.spec.ts](<../tests/host/version.spec.ts>)。 | 已修复·现行（自动门禁） |
| REL-06 · P2 | GitHub Actions 用浮动 tag、无 concurrency，发布产物的不可变、SBOM 与字节校验都不足；同一版本可能先 npm 后 GitHub Release 附不同字节。 | 发布链路只验证“能发”，没验证“发的是同一份字节”。 | `27864bc` 固定 Action SHA、加 concurrency、校验 16 文件 tarball、已有版本复用 registry tarball、SHA-256 校验、CycloneDX SBOM、workflow/package 契约进 CI。 | `check-workflows.mjs`、`check-package.mjs`、`release-check.mjs`。 | 已修复·现行（自动门禁） |
| REL-07 · P2 | M2 提交声称 `oxlint 0 error`，实际 23 个 error；原因是用 `tail -1` 取到“Finished in…”，不是判定行 `Found N warnings and M errors`；lint 当时不在 CI/门禁里。 | 读数只看最后一行；检查没进门禁。 | `b246335` 修 23 处，lint 进 CI 与 `verify`；[release-check.spec.ts](<../tests/edit/release-check.spec.ts>) 钉住“每步必须命名判定行，退出码与判定都要查”。 | `release-check.mjs` + `release-check.spec.ts`。 | 已修复·现行（自动门禁） |
| REL-08 · P2 | 文档计数/表格反复漂移：表格行被裸竖线冲歪、`AGENTS.md` 进度停在 184/269、§11 计数写错、改状态漏更新总数，`check-docs` 多次因此红；另有 0.1.0 诊断线的 `docs/19` 链接指向未跟踪的 `tests/spike/carrier-seed.spec.ts`，干净检出必红。 | 文档状态靠手写；链接目标未纳入版本库。 | 多次修正（`ad9ae4d`、`2e07548`、`f720f4a`、`92ee935`、`24b65da` 等）；`check-docs` 纳入全部当前文档并检查本地链接；0.1.0 诊断线已把该链接改为代码路径（见 §5）；dev 没有这个文件。 | [check-docs.mjs](<../scripts/check-docs.mjs>) + `release-check.mjs`。 | 已修复·现行（自动门禁） |

### 2.8 dev 工作线补记（0.2–0.10）

以下 17 条直接来自 dev 的提交，对应 dev 的代码与测试；它们补齐了 0.1.0 诊断线没有覆盖的锚定会话、督导运行和客户端兼容问题。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-01 · P1 | DSH web 用 `http://<lan-ip>:<port>` 打开（非安全上下文）时，锚定会话卡一渲染就抛 `crypto.randomUUID is not a function`，操作 id 铸不出来。 | `crypto.randomUUID` 只在安全上下文可用；卡片在 render 期间铸 operation id。 | `84dd3db`（0.8.4）新增 `src/client/ids.ts`：native randomUUID → `crypto.getRandomValues` → `Math.random`，都产出 RFC 4122 v4；锚定对话框两处使用。 | `tests/client-logic/ids.spec.ts` 钉三条路径；`tests/client-ui/child-card.spec.ts` 删除 randomUUID 后仍能渲染/打开/确认。 | 已修复·dev 历史 |
| DEV-02 · P1 | DSH 0.2.3-alpha.2 上系统提示词读数偏小/错；section updates 被当整段 prompt；被压缩遮蔽的 `system/message` 节点未剔除；缓存 projection 不重折叠。 | `inspectSession` 在该版本移除；`system/message` 是 section update 不是整段；没有汇总所有存活 `system/message` 并剔除 compaction shadow；`stateVersion` 未升。 | `6073e74`（0.8.3）汇总存活 `system/message`、剔除 shadow、head + section updates 展示、DNA strip 同口径、`stateVersion` 25、基线/依赖/Node 同步。 | dev 的 `tests/host/fold-*` 与 `tests/edit/release-metadata.spec.ts`；本档案不把旧读数当现状。 | 已修复·dev 历史 |
| DEV-03 · P2 | 锚定对话框内容超过视口后整张卡滚动；`.redline-confirm-body` 的 `overscroll-behavior: contain` 吞掉 textarea 上的滚轮/拖拽，指针要移出并失焦后才能滚。 | 用了通用 modal 卡（整卡滚动），没有 confirm dialog 的固定头/单一滚动体/固定底栏骨架；嵌套滚动容器互相吃事件。 | `5db7ce9`（0.9.3）给 `[data-redline-anchor-modal]` 固定头、一个滚动 body、固定底栏、`max-height`、`overflow:hidden`。 | CSS 回归测试钉住骨架。 | 已修复·dev 历史 |
| DEV-04 · P1 | 六任务 handoff 卡产生六次中断；真实会话在 T1 后就停下来问 T1 是否通过。 | 纪律模板要求每个任务后停下等用户明确通过；模板自身还矛盾（“即使不确认也只取消里程碑确认” vs 每任务门）。 | `6097f8a`（0.9.4）主会话按验收标准 review 后继续；每个里程碑一次报告；只在目标/验收变化、前提破裂、不可逆/外部副作用、安全合规冲突时停。 | spec 钉住新节奏与“没有每任务门”。 | 已修复·dev 历史 |
| DEV-05 · P1 | 真实会话 `session-anchor-c3075660…` 的 guard 卡在 `current=0/fail`，完全不评估；主会话写自己的 plan/review 记录被当成违规，审计在 evaluator 前短路。 | observe 模式把所有写都当违规；但主会话必须写自己的记录；`lastAudit` 没记录 evaluator 是否运行。 | `a0cdf68`（0.9.5）observe 模式始终评估；candidate 带 `main_write_paths`，evaluator 判“自己的记录可以，业务代码/shell 不行”；`lastAudit` 记录未运行原因；高服从切片在 prompt order 90/900 注入不变式块。 | 真实会话 + 后续 guard 测试；release notes 记录 0.9.5。 | 已修复·dev 历史 |
| DEV-06 · P1 | 对话框承诺“隔离分支，完成后合入”，但插件只 `git worktree add -b guard/<runId>`，提交和 tag 后不合并；用户的工作停在一个没人告诉他的分支。 | 表面承诺超过行为；没有 merge-back 实现。 | `5a9b23c` 在对话框、`TASKS.md`、督导卡三处改成“分支不会自动合回，需要手动合并”；不改行为，只让承诺与行为一致。 | 2003/2003 + 三个 mutation checks（`TASKS.md` 行、summary 字段、卡片行）。 | 已修复·dev 历史 |
| DEV-07 · P1 | 会话未加载（关标签/重启未重挂）时督导卡消失；台账还在磁盘，但没卡、没回退按钮、没解释。 | `guard.supervisor` 需要活 agent 才能知道 workspace，未加载就回 `notLive`；面板把拒绝当“没有 run”。 | `7404c2d` mount 把 run 位置记到 `<data>/supervisor/<sessionId>.json`；op 回退读取；记住的 run 以 `agentLive:false` 渲染为只读；从未有 run 的会话仍 `notLive`；回退按钮可见但禁用。 | 2000/2000 + 三个 mutation checks。 | 已修复·dev 历史 |
| DEV-08 · P1 | 真实两任务 run 在 30 秒任务上花了 25 分钟；台账只有 `eval.done verdict=insufficient model="" latencyMs=0`，四种故障共享同一形状，无法诊断；两轮空评估被算两次失败。 | evaluator 对 reasoning 模型传 `maxTokens: 2500`，思考 token 吃掉上限，没有 text block；evidence 只有 `{C1:pass}` + 最近三条 assistant 回复；outage 与 verdict 混在一起。 | `d3dfb27`（0.10.0）通过 `llm.prepareCall` 传 `configureLowestReasoning`，主评估 4000 tokens；terminal finish error 报告 adapter 原文；evaluator 获得 probe 定义/结果、scope 变更路径、diff/file 摘录、notes 尾部；`evaluated.unavailable` 第三态，不消耗 attempt、不推进 hash/offset。 | 0.10.0 的 evaluator/guard specs；本档案只记根因，不把 25 分钟当性能基准。 | 已修复·dev 历史 |
| DEV-09 · P1 | 真实两任务 run 因 T1 写 `src/math.test.ts` 被阻断，而那是 T2 已声明的文件；evaluator 同一毫秒判 T1 pass，整轮因假阳性停住。 | sibling exemption 只覆盖当前并行批次；`parallel:1` 时批次只有 T1，T2 的声明文件看起来越界；anchor 也没告诉模型“这是别人的 scope”。 | `d127f78`（0.10.0）未开始任务仍拥有其声明文件；DONE 任务 scope 不豁免；rollback 重开任务重新拥有；anchor 列出其他任务 scope。 | rollback-residue 回归 + 同分支 guard 测试。 | 已修复·dev 历史 |
| DEV-10 · P1 | 真实 run 的 probe 使用 shell 管道和带引号的参数；对话框按空白拆分、runner 用 `execFile` 不带 shell，grep 收到碎片后退出 2，永远不过；台账只说任务失败，不说是 probe 写法问题。 | probe 输入不支持 shell 语法但没有拒绝；对话框也没有说明“按空白拆分、无 shell”。 | `52b7283`（0.10.0）在写 run 目录前拒绝边缘引号、奇数引号、独立 `>`、`<`、`;`、`&&`、`$(`；报错点名参数和修法；hint 双语说明；参数内部的引号与正则交替仍合法。 | 同分支 create/probe 测试 + 真实 run 案例。 | 已修复·dev 历史 |
| DEV-11 · P1 | 督导 run 被宿主 256 轮默认上限截断；没有 supervisor 块的 run 可能永远显示 “running”；没有轻量 probe 的任务每轮重跑重型 probe；空转轮次烧预算。 | goal 没有按任务数 arm 轮次预算；空 probe 列表 `.every()` 恒真；`idleStreak` 不收敛；`hostGoal` 没传给卡片。 | `a4d6676`（0.10.0）arm `max(2000, tasks*200)` 轮并随进度前滚；空轻量 probe 不再重跑重型；idle 达 `IDLE_STALL_LIMIT` 用 `notes.md` 路径收敛；`SupervisorSummary.hostGoal` 透传；`update_goal` 拒绝时点名任务/计数/notes。 | 同分支 guard specs（含 14 条 supervisor specs）。 | 已修复·dev 历史 |
| DEV-12 · P1 | 真实 run `session-anchor-2fee21b49211e6893fa373c7`（x9Copy 1.6.90 线）：R5 的产物与 144 个测试已完成、探针全过，判官却连续 6 次判 `insufficient`，最后一次点名要 `config.rs` 的 diff，而它从未收到过该文件；三次停机共 4 小时 21 分钟在等人点「继续运行」。 | `scopeDiffExcerpt` 把全部在 scope 内改动拼成一份、从开头截 4000 B：R5 的 `README.md` 一个文件 diff 就有 10,488 B，`config.rs` 的 diff 从第 13,171 B 才开始，六次评估都只看得到 README；`notes.md` 只取尾部 1500 字符，主会话把逐字证据写在顶部；评估器的 `missing`/`correction` 只落 `state.jsonl`，下一轮锚点从不显示；评估器与执行器同模型同 Max，reasoning 与 JSON 共享 `maxTokens`，三次 `MAX_TOKENS` 直接停掉整轮。 | 本轮（0.10.0 dev 工作线，worktree `guard-evidence-pipeline`）新增 `evidence.ts`：diff 按文件切分、分池（tracked 70%／untracked 30%，空池回收）、验收点名的文件优先、每文件 floor 800 B／cap 6000 B、总预算 12,000 B；候选新增 `diff_stat`（完整改动形状）与 `diff_omitted`／`diff_truncated`；notes 改为头部 800 + 最新 `## 完成声明` 2400，`completionOffset` 改用 `notesHash`／`declarationHash`（旧台账仍走 offset）；`GuardTask.lastEval` 记判定与缺口并进下一轮锚点；`MAX_TOKENS` 在显式 effort 下自动降最低 effort 重试一次并记 `eval.fallback`。 | `tests/channel/goal-supervisor-evidence.spec.ts`（9 条纯函数用例）、loop 的「10 KB README 不能藏住验收点名的文件」、evaluator 的 MAX_TOKENS 降级用例、锚点「上次评估」用例。 | 已修复·现行（自动门禁） |
| DEV-13 · P1 | 真实 run `session-anchor-2fee21b4…`（x9Copy 1.6.90）：R5 第三次停机时进展判官判 `spinning`，理由写的是「3 次尝试的签名完全相同，说明实现思路一直没变」；实际判官只收到哈希，探针全过时 `failed_probes` 为空，被读成「没有进展」。 | `evaluateProgress` 只传 `signature`/`failure_fingerprint`/`eval_verdict` 与失败探针；`signature` 由 `digest(scopeHash, probeVector)` 派生，只表状态，却被当作「做法没变」的唯一证据，形成循环。 | 本轮：尝试记录增加有界 `reason`/`missing`；payload 改为 `probe_results`（通过与失败都给）；提示词写明签名只表状态、`spinning` 必须点名重复的要求；新增 `unverifiable`——第一次不阻塞并给一个额外周期，再出现才 BLOCKED，理由写「无法判断」。`advancing`/`spinning`/`scope_blocked` 语义不变。 | `goal-supervisor-evaluator.spec.ts`（payload 与解析）、`goal-supervisor-loop.spec.ts`（第一次不阻塞、第二次以无法判断阻塞、真实 spinning 仍阻塞）。 | 已修复·现行（自动门禁） |

| DEV-14 · P1 | 真实 run `session-anchor-2fee21b4…`（x9Copy 1.6.90）：判官连续要求 `x9-sim/docs/uat-v90.png` 的「本体」，并正确指出它不在 `changed_paths` / `diff_stat` / untracked 清单中；插件在三条路径上同时把这张验收截图抹掉了。 | 未跟踪二进制含 NUL，`scopeDiffPieces` 只能跳过，`diff_stat` 的未跟踪清单却从 pieces 反推，`git diff --stat` 又只覆盖 tracked；一张截图同时失去正文、行数统计与清单身份。 | `c8782a6`：新增 `untrackedPaths()`（`git ls-files --others --exclude-standard`）给出真实未跟踪集合（含二进制与尺寸），`buildEvalCandidate` 直接用它喂 `scopeDiffStat`。 | `goal-supervisor-git.spec.ts`「an untracked binary is listed as untracked even though it has no text excerpt」：pieces 不含 png、untracked 清单含 png、`diff_stat` 有尺寸行。 | 已修复·现行（自动门禁） |
| DEV-15 · P1 | 同一 run：`changed_paths` 里没有任何 `x9-sim/**`，全部是 `tmp/x9-re-190/**`，判官据此认为验收文件「不在 scope 内」。 | 在 scope 内的 git 改动与 gitignored 产物合并后按字典序排序再截 30 项；`tmp/` 排在 `x9-sim/` 前，16 个 tracked 改动被 100 个 ignored 条目整体挤出。 | `c8782a6`：`mergeCandidatePaths()` 让 git 可见改动在前、ignored 产物（按新旧）在后，去重后再截。 | `goal-supervisor-evidence.spec.ts`「git-visible changes come first…」「dedupes a path that is both…」。 | 已修复·现行（自动门禁） |
| DEV-16 · P1 | 同一 run：`ignoredScopeSnapshot` 采集不到 `tmp/x9-re-190/evidence/realdata/uat-v90.png`，`ignored_scope_files` 里全是 `chrome-profile/Default/**` 的浏览器缓存。 | 遍历按路径深度优先且上限 100 个文件；`chrome-profile` 字典序在 `uat-v90.png` 之前，深目录先吃满名额，同层交付物永远轮不到。 | `c8782a6`：改为广度优先 + 有界扫描（`maxFiles × 20` 次 lstat），浅层产物先入快照。 | `goal-supervisor-git.spec.ts`「a deep cache tree cannot push shallow artifacts out of the ignored snapshot」。 | 已修复·现行（自动门禁） |
| DEV-17 · P1 | 同一 run：`notes.md` 已有 5 段「## 完成声明」，判官却始终只看到第 1 段的 2400 字符；主会话每轮追加的新声明与证据从未被读到。 | `DECLARATION_HEADER.exec()` 没有 `g`，永远命中第一处；`declarationHash` 覆盖「第一段到 EOF」，于是每追加一段哈希就变、送出去的内容却不变——重新评估成了空转。 | `c8782a6`：取**最后一处**「## 完成声明」（`matchAll` 取末次）。 | `goal-supervisor-evidence.spec.ts`「the snapshot takes the LAST declaration, not the first」「the excerpt carries the latest claim…」。 | 已修复·现行（自动门禁） |
| DEV-18 · P1 | 同一 run：判官三次索要 `visual_witness`（截图本体 + DOM 读数），而该 run 未启用视觉取证，payload 里没有这个字段。 | `SYSTEM` 无条件写入「`CANDIDATE.visual_witness` 是另一个模型对截图的观察记录…」，与 `visual.enabled` 开关脱节；判官只能反复要一个插件不会产出的字段。 | `c8782a6`：`systemPromptOf()` 按 `state.visual.enabled` 注入视觉规则；未启用时写明「payload 不含截图观察记录，不要索要缺失字段，视觉类验收只能按 deterministic 证据与文字判断」。 | `goal-supervisor-evaluator.spec.ts`「a run without visual evidence is told not to demand a visual witness」「an enabled visual run keeps the witness rule」。 | 已修复·现行（自动门禁） |
| DEV-19 · P2 | 同一 run：三次连续超时阻塞时，实际每次评估都跑了两遍 60s（`latencyMs≈120s`），卡片却只写「调用超时（60s）」；配了评估回退也会先在同路由上白等第二遍；显式 Max 等级不会像 `MAX_TOKENS` 那样降档。 | `TIMEOUT` 走同一套「重试一次」循环，没有区分有无回退路由、也没有复用 `MAX_TOKENS` 的降档路径；失败文案不记尝试次数，阻塞文案对所有不可用原因给同一句「检查模型配置」。 | `c8782a6`：`timeoutNextStep()`（有回退→切；显式等级→降档；否则重试）、`timeoutFailure()`（「60s×2」）、`evaluatorBlockHint()`（超时点名降等级/配置回退/换更快模型）。 | `goal-supervisor-evaluator.spec.ts` 三条（切回退不重试、超时降档、计数文案）与 `goal-supervisor-loop.spec.ts` 三条阻塞文案用例。 | 已修复·现行（自动门禁） |

### 2.9 v4.0 自主长线护航升级补记（DEV-20–DEV-26）

以下 7 条是 v4.0 升级要根治的结构性缺陷，逐条对应 `docs/21` 的模块与 `docs/22` 的实施卡号。它们不是“旧版本残留”，而是这次升级的立项理由；每条都先有一个会变红的负例，再由修复卡转绿。

| ID | 症状（真实现场） | 根因 | 修复与证据（卡号） | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-20 · P1 | 判官看到的是被裁掉尾部的证据：12 KB 测试日志结尾的 `test result: … 145 passed` 不在候选里；10 KB README diff 把验收点名的 `config.rs` 挤出预算（真实 run 连续 6 次判 `insufficient`）；空 stdout 的重型探针让 `task.evidence` 为空。 | 多处读取只截前缀：`probes.outputOf()` 留前 8192 B、`evidence.planEvidence` 一律留文件头、`loop.candidateOf` 反向截掉最新回复、`milestone.materialOf` 超预算直接 `break`；探针原文从不进候选。 | U04 + U05（M4）：探针输出改「头 2048 B + 尾 6144 B」并标注省略字节、补齐工具链 PATH；日志/文档类证据改首 30% + 尾 40% + 验收关键字命中 ±3 行；最新回复优先；里程碑按任务均分预算并附 `diff_stat`；探针摘要进 `deterministic_evidence.probes`。 | `goal-supervisor-probes.spec.ts`「a 10 KB probe log keeps its 2048-byte head and the trailing test summary」「a probe whose stdout is empty still records exit code and digest」；`goal-supervisor-evidence.spec.ts`「a 12 KB test log keeps the trailing test-result summary」。 | 已修复·现行（自动门禁） |
| DEV-21 · P1 | 里程碑三审只看到前两个任务，第 3 个任务整个消失；每个任务也没有 `diff_stat`，审阅者无法判断改动形状。 | `milestone.ts` 的 `materialOf` 用单块 24,000 字预算，累计超限就 `break`，后面的任务连标题都不进材料。 | U05：预算按任务数均分，每个任务都有独立配额；每任务补 `diff_stat` 与确定性探针摘要。 | `goal-supervisor-evidence.spec.ts`「three completed tasks all keep an independent, non-empty notes quota」「each task carries the shape of its change, untracked sizes included」。 | 已修复·现行（自动门禁） |
| DEV-22 · P1 | 子会话直接 `write` 台账代写「## 完成声明」、自行 `git commit` 绕过检查点、`enforce` 下越界写业务文件，全都要等整任务跑完才被事后判 `BLOCKED`。 | 工具守卫只挂在主督导会话的 `agent` 上，`agent/created` 不沿 `parentSession` 追溯，子会话天然不受约束。 | U14：`subagent-guard.ts` 在 `agent/created` 沿 `parentSession` 最多 5 跳识别受督导子会话，挂 `tools.guard`（所有模式禁写 `docs/guard/**`、`.guard/**`、插件运行目录与破坏性 git 写命令；`enforce` 额外禁 scope 外写并给出允许列表与 `requests/` 指引），注入 ≤400 B 边界说明，`agent/disposed` 解除。 | `goal-supervisor-subagent.spec.ts`「a subagent of a supervised main session inherits the boundary guard」；`goal-supervisor-adversarial.spec.ts` A3「台账写入、.guard、插件运行目录、scope 外写入与 git commit/push 全部拒绝」。 | 已修复·现行（自动门禁） |
| DEV-23 · P1 | 对话框里配了「执行回退模型」，但执行模型 429/503/断流时整条运行直接停下；台账只有配置，没有一次真实切换。 | 只有配置字段与人工「换执行回退模型并继续」按钮，没有任何 `agent/request-error` 监听；所谓自动回退只是一句承诺。 | U08：`attach.ts` 注册 `agent/request-error` waterfall，可切换失败时 `agent.model.select(fallback)`、写 `executor.switched`、直接返回 `{ kind: 'retry' }`；每 (turn, step) 最多切一次防乒乓；已在回退路由、`AUTH`/`INVALID_REQUEST`、同 provider `QUOTA` 交还宿主并留审计行。 | `goal-supervisor-executor-fallback.spec.ts`；`goal-supervisor-adversarial.spec.ts` A4「RATE_LIMIT：installExecutorFallback 切到 fallback、返回 retry、不调用 next」「反向：AUTH 不可切换，必须交还宿主并留审计行」。 | 已修复·现行（自动门禁） |
| DEV-24 · P1 | 普通带规则会话所在进程重启后，冻结目标/验收/纪律与旁路护航全部消失，会话退化成普通对话，模型继续按旧上下文乱跑。 | 规则只存在于创建时的一次性运行时上下文与内存控制器；`watchGoalSupervisors` 只认 L2 的 `run.json`，没有 L1 持久卡，也没有冷启恢复路径。 | U02 + U15：`redline-anchor-store.ts` 把规则卡原子写到 `<dshHome>/dsh-context-redline/anchors/<safeSessionId>.json`；`watchSessionGuards` 在 `agent/created` 先查 L2 再查 L1，恢复冻结卡 + Side-Eval + 收尾拉回 + 执行回退 + 自改目标守门；`redline-carrier-recovery.ts` 透传 `runtimeAnchor` 与 `guardTier`。 | `anchor-persistence.spec.ts`；`session-guard-lifecycle.spec.ts`「re-mounts the frozen card, Side-Eval, request-error and turn-stopping from the anchor card」；`goal-supervisor-adversarial.spec.ts` A5「L1：agent/created 重放后冻结卡 + Side-Eval/request-error/turn-stopping 全部重建」。 | 已修复·现行（自动门禁） |
| DEV-25 · P1 | 一次督导运行在用户仓库里建 24–61 个文件、`notes.md` 涨到 31 KB；每次超时阻塞再抓一份约 430 KB 的二进制补丁，单 run 记录体积到 1.2 MB。 | 台账固定写 `docs/guard/<runId>/`；`loop.blockTask()` 无条件调用 `captureBlockedPatch()`；完成声明无限追加，候选只能整份读取。 | U03：新增 `storageMode` 三布局，新 run 默认 `plugin-data`；`blockTask()` 彻底移除补丁抓取；回退前防丢备份写插件数据目录；每任务生成 ≤4 KB 的 `claim.json`（最新声明 + 路径 + 证据指针，hash 覆盖完整声明）。 | `goal-supervisor-storage.spec.ts`「three blocked audits leave no blocked patch in the workspace」「the latest declaration is stored as a short, hashed claim under 4KB」「an old ledger whose run.json has no storageMode is still found and readable」。 | 已修复·现行（自动门禁） |
| DEV-26 · P1 | 模型在督导会话里反复调 `update_goal(complete)`（真实 run 里烧过 200+ 轮）；宿主续轮提示说「完成后自行 complete 即可结束」，插件 `checkTool` 又拒绝，模型在两条指令之间死循环。 | 宿主 `goal-round-driver` 的模板与插件守卫是两套互相矛盾的指令；而 `goal-round-driver` 在 `next()` 后用 `isDeepStrictEqual` 逐字节校验续轮消息，任何原地改写 `content` 都会被 `reject`，不能靠改消息压制。 | U10：`agent/pre-step` 对 `BLOCKED` 任务直接 `{ kind: 'reject' }`；对宿主续轮消息**原样保留**，只在 `decision.messages` 末尾追加一条 `<supervisor_round_override>`，写明「不要调 `update_goal(complete)`，写完成声明后结束回合」。 | `goal-supervisor-anchor.spec.ts`「the host goal round is preserved byte-for-byte and ONE override is appended」「several goal rounds all survive and only one override is appended」「a BLOCKED run rejects the step instead of burning a model round」。 | 已修复·现行（自动门禁） |

### 2.10 v4.1 DSH 工作树与合并确认补记（DEV-27–DEV-30）

以下 4 条是 v4.1「DSH 原生工作树 + 完工人工确认合并」要根治的缺陷，对应 `docs/23` 的模块 M1–M4 与 `docs/24` 的 W01–W10。命名沿用主会话 review 的 R 编号：`DEV-27 = R2`、`DEV-28 = R1`、`DEV-29 = R6`、`DEV-30 = R7`。每条都有先变红的负例；负例失败必须落在断言上，而不是 import/类型错误（否则不算真红灯）。

| ID | 症状（真实现场） | 根因 | 修复与证据（卡号） | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-27 · P1（R2） | 源仓库带着未提交脏文件时新建的工作树，`baselineDirty` 里也带着源仓库的脏文件；于是任务一开始就显示「基线不干净」，或反过来源仓库的脏改动被当成新树里的既有改动而被提交、被算成越界。 | `guard.prepare` 在**源仓库**里算 `baselineDirty` 并写进台账；那个值对新建的干净检出没有意义，检出的工作区内容与源仓库并不相同。 | M1 + W03：`prepare` 在 dsh 模式下只登记 `pending`，不预写脏树；新增 `finalizeDshWorktreeRun` 在 store 锁内用 `dirtyHashes(created.path, '')` **在新树内重算**，覆盖 run 级 `baselineDirty` 与每任务 `perTaskBaseline`，随后才追加 `worktree.created`。 | `tests/channel/goal-supervisor-dsh-prepare.spec.ts`「a source-dirty baseline is recorded at prepare and replaced inside the created checkout」：源仓库放脏文件，`finalize` 后 run 级 `baselineDirty` 键被删除、每任务为 `{}`；同文件另断言 dsh 模式三重零写入（`.guard/worktrees/<id>` 不存在、`.guard` 目录都不存在、`.git/info/exclude` 与 `git status --porcelain` 前后逐字节相同）。 | 已修复·现行（自动门禁） |
| DEV-28 · P1（R1） | 督导在 `worktrees.create` 之前就挂上了：`attachSupervisor` 拿到的是源仓库目录，于是 Turn 1 的锚点、探针与 scope 校验都跑在源仓库上，第一条任务可能改到错误的树。 | `control.start` 的 setup 阶段提前调用 `attachSupervisor`，而那时目录尚未确定；权限预设也没有排在建树之前。 | M2 + W04：`control.start` 改为 7 步严格时序——建会话（只挂 preset）→ `permissionPresets.set` → 幂等 `worktrees.create` → 台账切到 `created.path` 并重算基线 → `attachSupervisor(created.path)` → `followup` → `armSupervisorGoal`。建树失败即 `setup-failed(step:'worktree')`，不发首条消息、不激活 goal；重试复用已有检出（`create` 总数恒为 1）。 | `tests/channel/dsh-worktree-lifecycle.spec.ts` 断言调用序为 `["preset","create","finalize","attach:<created.path>","followup","goal"]`、`attach.cwd === created.path !== sourceCwd`、`workingDirectory.set` 0 次；失败分支 `calls` 无 `attach`/`followup`、`goals.create` 为 0、`run.json` 落 `phase=setup-failed` + `failedStep=worktree`。 | 已修复·现行（自动门禁） |
| DEV-29 · P1（R6） | 迁移弹窗把**合法**的工作树 run 判成 `supervisor run is missing for this workspace`：用户在检出里跑完一个 L2，回迁移弹窗选它却被 `bad-request` 硬拒；同样地，已建树但 `pending:false` 的 DSH run 在 `anchor.start` 也被判 missing。 | `carrierGuardOf` / `anchor.start` 只有「源仓库目录 + `docs/guard` 可访问」这一种归属判断；plugin-data 台账不在检出下、检出又不在源仓库下，两边都不命中就误报缺失。 | M2 + W05：合法归属扩为三种——① 源仓库目录命中（待创建 DSH run 额外要求 `meta.sourceWorkspace === sourceCwd`）；② 源会话有效工作目录（`effectiveCwdOf`）自成一体命中；③ 源会话 `plugin:worktree/created` 记录的 `created.path` 命中且 `repositoryRoot` 同仓。跨仓与「别处会话已挂载」仍硬拒。 | `tests/channel/dsh-worktree-channel.spec.ts`「a prepared-but-not-yet-created DSH run is a legal carrier guard」与「a finished run inside its created checkout still resolves」：L1 卡 `cwd === created.path`、`worktreeBranch`/`repositoryRoot` 落盘；待创建 run 不再要求 `guardWorktreePath` 且 `dshWorktree` 冻结进确认 token；异仓记录与他会话已挂载仍返回 `bad-request` 且零建会话。 | 已修复·现行（自动门禁） |
| DEV-30 · P0（R7） | 在用户的目标检出里合并失败时，冲突标记（`<<<<<<<` / `>>>>>>>`）与 `.git/MERGE_HEAD` 都留在那个检出上；用户下次打开自己的工作区就看到半截合并，`git status` 变脏、一次 `git commit` 就造出错误提交。 | 合并直接在目标检出里跑 `git merge --no-ff`，异常路径没有 `merge --abort`，也没有为「目标分支未被任何 worktree 检出」设计无工作树方案（天真实现只能 `checkout` 切用户分支，或直接放弃）。 | M4 + W08：两条路径。**A** 目标已检出 → `merge --no-ff`，非 0 退出立即 `merge --abort` 并校验恢复干净（字节零残留）；**B** 目标未检出 → `merge-tree` + `commit-tree` + CAS `update-ref`，**绝不 `checkout`**。全生命周期白名单断言 `push`/`tag`/`reset`/`clean`/`checkout`/`branch`/`worktree remove` 调用次数恒为 0。 | `tests/channel/goal-supervisor-merge.spec.ts`：冲突仓下 `preview.reasonCode === 'conflict'` 且 `conflictFiles === ['f.txt']`，合并前后 `W` 的 `git status` 均为 `""`、`f.txt` SHA-256 双向相同、recording 中零 `merge` 写调用；`pre-merge-commit` hook 失败用例证明 `merge --abort` 后逐字节还原且不写 `run.merged`；分支 B 下 `dev` 前进为双亲合并提交、主仓仍 `main`、`checkout` 0 次；全量 168 条 argv 白名单审计。 | 已修复·现行（自动门禁） |

### 2.11 v4.1 交付后 Code Review 补记（DEV-31–DEV-38）

v4.1 合回 `dev` 之后，独立审查（Gemini 4 Neon，只读）对同一份实现连做 6 轮复查，报出 8 类真实缺陷。它们不是新功能，而是 v4.1 自身实现的漏洞：既有「只在读代码时看得出、跑了才发现」的真相分裂，也有安全边界。全部按 TDD 修复并留自动门禁。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-31 · P1 | 全新 DSH L2 运行启动成功，但 `run.json.setup.firstMessage` 永远是 `false`：督导以为首条任务没送到，卡片一直显示「首次消息未确认」。 | `anchor.start` 用 `ledgerCwd ?? cwd` 回写标记，而首次启动时 run 还是 `worktreePending`、`ledgerCwd` 为 `undefined`，于是拿的是**源仓库**；`control.start` 内部已把 `run.json.workspace` 改成 `created.path`，归属比对必然失败且被 `.catch` 吞掉。 | 改为 `created?.path ?? ledgerCwd ?? cwd`（`4cf6d42`）。 | `tests/channel/dsh-worktree-channel.spec.ts`「the first-message marker lands in the finalized checkout ledger, not the source project」。 | 已修复·现行（自动门禁） |
| DEV-32 · P1 | 重试/冷恢复复用一个已存在的检出时，会话目录仍停在源仓库：督导绑在检出、模型工具却在源仓库执行，两边看到的文件不是同一棵。 | 命中 `reusableDshWorktree` 后既跳过 `worktrees.create`（宿主不再搬会话），又因 `dshWorktree` 存在而跳过 `workingDirectory.set`，两头都不搬。 | 复用分支补 `workingDirectory.get` 比对 + `set`；服务缺失或失败即 `working-directory-failed`，零 `followup`（`4cf6d42`）。 | `tests/channel/dsh-worktree-lifecycle.spec.ts` `W04-4b/4c/4d`：`set` 恰好 1 次且路径是检出；已在目录时零写盘；失败零发车。 | 已修复·现行（自动门禁） |
| DEV-33 · P0 | 预览之后源分支被外部推进，确认合并会把**没看过的提交**一起并进目标分支，而审计记录仍写预览时的旧 SHA。 | 分支 A 复核了目标 `HEAD`，却把 `merge` 的最后一个参数写成**分支名**（可变引用）而不是锁定的 `sourceHeadSha`。 | 合并前复核 `refs/heads/<source>` 仍等于锁定的 SHA（不等即 `token-mismatch`、零写），并用 SHA 作为合并对象；分支 B 同样在任何写之前复核（`4cf6d42`）。 | `tests/channel/goal-supervisor-merge.spec.ts`「a source branch advanced between the re-preview and the merge is refused…」+ argv 断言「merge 的末参是 40 位 SHA」。 | 已修复·现行（自动门禁） |
| DEV-34 · P0 | `index.lock` 被占用或索引损坏时，`git status` 失败被读成「工作树干净」，于是在脏树上执行合并。 | `dirtyPaths` / `changedPaths` 在退出码非 0 时返回 `[]`（fail-open），把「无法确认」当成「确认干净」。 | 合并引擎自带 `dirtyPathsStrict`（保留 exit code 与 stderr），源/目标两侧 fail-closed 成 `source-dirty` / `target-dirty`；`merge --abort` 后的恢复校验也一并看退出码（`4cf6d42`、`c0b95b8`）。 | 「a failing git status on the run checkout is refused as source-dirty…」及其 target 版；「…never reported as a clean restore」。 | 已修复·现行（自动门禁） |
| DEV-35 · P1 | 没有 `worktrees` 服务的宿主上，迁移弹窗选 L2 + 勾工作树必定失败（`supervisor run is missing for this workspace`）；而 preflight 又会把这个 run **自己刚建的分支**报成「已被别的运行占用」，自己挡自己。 | 归属探测只有「源仓 / 会话当前目录 / 会话日志」三种形状，漏了历史 `.guard/worktrees/<runId>`；preflight 判断分支归属时不带 `workspace`、不看 `phase`，也不排除「本 run 自己」。 | 新增历史 plugin 检出探测并冻结 `cwd`/`projectCwd`；preflight 改用 `ownPendingBranchOf`（带 `workspace` 归属 + 阶段 + 模式判定）；随后又补齐「检出已删 / 异仓 / 台账损坏 / 分支已删」四类真相（`4cf6d42`→`b11eb94`）。 | `guard-merge-channel.spec.ts` ①–⑫（含「异仓同 runId 不能背书」「pending + 孤儿分支仍红」「损坏台账报『台账已损坏』」）。 | 已修复·现行（自动门禁） |
| DEV-36 · P1 | L1 规则会话的工作树分支徽标永远不显示；补上之后又反过来把进行中的会话显示成「已完成 0/0」，并在用过 `/goal` 的会话里冒出 L2 的「继续运行」按钮（点了必被拒）。 | `guard.supervisor` 只查 L2 台账，对 L1 恒返回 `null`；随后 `status` 写死 `'completed'`，再后来又把宿主 `hostGoal` 透传给 L1 摘要。 | `readSupervisor` 对插件 mint 的 L1 会话回落读规则卡（`runId: 'l1:<末8位>'`、`guardTier: 'side-eval'`、带 `worktreeBranch`/`worktreeMissing`、不带 `hostGoal`）；`status` 为 `'active'`；客户端 `l1Card` 双保险屏蔽宿主目标（`4cf6d42`→`b51ff6e`）。 | `goal-supervisor-channel.spec.ts` 两条 + `tests/client/components/contextView.spec.ts`「an L1 card ignores a hostGoal…」（零继续/零回滚/零合并）。 | 已修复·现行（自动门禁） |
| DEV-37 · P0 | `<repoA>/.guard/worktrees/<runId>` 是指向 `<repoB>` 的软链（叶子软链，甚至把 `.guard` 或 `.guard/worktrees` 整个做成软链）时，`carrier.plan/start`、`anchor.start`、`guard.merge.*` 都会把会话切进**另一个仓库**执行督导与合并。另一面：检出被换成指向异仓或普通目录的软链、或台账被删时，preflight 仍报绿，而 `anchor.start` 硬拒。 | 归属判据用 `realpath(worktreesRoot)` 拼出期望路径后与候选比较——两边界都被软链解析到目标仓库，比较恒等；存活判据用 `stat`，跟随软链；preflight 与 `anchor.start` 各自维护一套「检出在哪」的真相。 | 四处判据统一锚定 `join(await realpath(sourceCwd), '.guard', 'worktrees', runId)`，`withinRepository` 不可解析即拒绝；新增共享 `checkoutUsability`（存在 → 是 git 检出 → `git rev-parse --git-common-dir` 同仓）供 `anchor.start`、`reusableDshWorktree`、preflight、`mergeRunTargetOf` 共用；preflight 不再用「分支是否存在」门控归属探测（`b1512cf`→`4a970fb`）。 | `dsh-worktree-channel.spec.ts` 叶子/父目录/`.guard` 三种软链对抗 + `anchor.start` 零副作用；`guard-merge-channel.spec.ts` ⑩/⑩b/⑩c/⑪/⑪b/⑪c/⑫；`W04-11b` 软链检出绝不复用。 | 已修复·现行（自动门禁） |
| DEV-38 · P1 | 合并弹窗里点「仅复制命令」或「确认合并」后，在回答回来之前切到另一个会话：旧会话的预览会覆盖新会话的弹窗、旧会话的报错会挂到新卡片上、旧会话的合并命令会被写进剪贴板。 | 异步回调只比较发起时的闭包常量（`asked === asked` 恒真），没有代次概念；切会话时也不复位 `busy`/`applied`。 | `WorktreeMergeArea` 引入 `requestGenRef` 代次：切会话/切运行/关弹窗/卡片不可见/卸载全部作废在途请求；三处 `.then()` 补 `.catch()` 并把宿主原文透传（`b1512cf`→`c0b95b8`）。 | `tests/client-ui/worktree-merge-ui.spec.tsx` ⑰–㉗（含「卸载后到达的预览不许写剪贴板」「取消是清场」）。 | 已修复·现行（自动门禁） |

### 2.12 v4.2 防偏移双 Skill、AST 索引与 L2 收敛补记（DEV-39–DEV-45）

v4.2 做三件事：把「交接卡生成」与「执行期防偏移规程」拆成两个运行时技能、加一个只读 AST 符号索引、把产品面收敛到 L2。下面 7 条是过程中真实出现的问题——不是新功能，而是文案与事实分裂、工具在真实文件上漏抽、以及产品口径与界面不一致。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-39 · P1 | 在 `typescript@7.0.2` 的仓库里按 `ts.createSourceFile` 写符号索引，运行期直接拿不到 API：根依赖的主入口只导出 `{ version, versionMajorMinor }`，工具在任何 TS7 仓库都启动不了。 | TS7 是原生（Go）重写，classic JS API 不再由主入口提供；仓库里的 `typescript@6.0.3` 只是 `ts-api-utils` 的 peer 解析，位于 `.pnpm` 虚拟 store。 | 三级 loader：根依赖可用就用 → 否则取 `.pnpm/typescript@*` 里最高且真带 `createSourceFile` 的版本 → 都没有就以 exit 1 报明确中文错误；**绝不退化成正则**（`723b7d4`）。 | `tests/channel/symbol-index.spec.ts`「a bare copy without classic TypeScript exits 1 with the Chinese AST-API error」；伪符号夹具（字符串/注释/模板串里的 `function fake()`）零命中。 | 已修复·现行（自动门禁） |
| DEV-40 · P1 | 交接卡正文仍把 `.guard/worktrees/<runId>` 当默认工作树、缺基础分支与完工合并确认，并硬编码点名 `antigravity`/`agy`；新会话按卡执行就会落错池、也不会走人工合并。 | 卡片正文写于 v4.0；v4.1 把运行时默认迁到 DSH 原生池并加了完工确认，但只改了代码与规范，没改这张卡。 | 改 DSH 单池（`.agents/worktrees` + `worktrees.create`）、`worktreeFrom` 默认 HEAD、完工二次确认（仅本地 `--no-ff`、不 push、不打 tag、`canMerge === true` 才可点）、`.guard/worktrees` 只作无服务时的兼容回落；provider 改特征判据；补执行纪律四句与 `context-redline-execution` 指引，去重后 7555 字符（`d26a50c`）。 | `tests/channel/handoff-skill.spec.ts` 正例锁池/基础分支/合并边界，负例（先自检匹配器再断言零命中）锁 provider 点名与「默认 `.guard/worktrees`」邻近句式。 | 已修复·现行（自动门禁） |
| DEV-41 · P1 | 符号索引在旗舰文件 `contextView.tsx` 上只报 `ContextViewBody`，其体内 `setDnaMode`/`toggleKind`/`load` 等 5 个具名 handler 全部漏掉：`makeContextView` 返回的是具名箭头函数，第二层才是真正干活的 handler。 | `collectNestedHandlers` 只在最外层函数体内扫，遇到任意 function-like 节点就返回，没有 depth 概念。 | 引入 `NESTED_MAX_DEPTH = 2`、JSON 增 `depth`、匿名回调透明、depth 3 硬性不扫（`723b7d4`）。 | 真实文件断言 `820-823` / `833-839` / `967-999` 为 depth 2 且 `container === 'ContextViewBody'`；depth-3 夹具负例；`confirmMerge` 仍为 depth 1（防回归）。 | 已修复·上线前（自动门禁） |
| DEV-42 · P2 | 公共技能名可以被静默改名：测试只做 `assert.equal(skill.name, HANDOFF_SKILL_NAME)`，常量与断言一起改就全绿，而技能名是用户与文档都依赖的契约。 | 断言与被测常量同源，等于自己证明自己。 | 补字面量断言 `assert.equal(skill.name, 'context-redline-handoff', …)`（`d26a50c`）。 | 变异验证：把 `HANDOFF_SKILL_NAME` 改成 `'…-x'`，该断言立即变红。 | 已修复·现行（自动门禁） |
| DEV-43 · P2 | 主机侧交接卡已改成特征判据，客户端两条 CLI 桥接警告仍写「派给 `agy` 子代理」（zh/en × 2 个 key，共 4 处），同一事实两套口径。 | 文案与判据分两处维护，改主机漏了客户端。 | 改为「多模态子代理 / a multimodal subagent」，保留「CLI 桥接型」原因（`71af198`）。 | `tests/client-logic/i18n-provider-copy.spec.ts`：先证明匹配器能命中旧文案，再断言双字典零命中，并断言判据句仍在。 | 已修复·现行（自动门禁） |
| DEV-44 · P1 | 三档护栏与产品目的相反：新建带规则对话默认 L1（逐步人工验收）、迁移弹窗并列 L0/L1/L2；而产品要的是「人给目标 → 插件自己跑完 → 人只点一次合并」。用户明确：A（小任务直接做）与 B（L1 逐步验收）都不需要，只留 C。 | v4.0 引入三档时把 L1 定为默认推荐并写进交接卡；产品定位后来变了，界面与文案没跟着收敛。 | 带规则对话删掉督导勾选框、恒为 L2（任务表必填、七项默认展开）；迁移弹窗只留 L0/L2；交接卡只出 L2 全套；`GuardTier` 词表、旧 run 读取与合并人工确认全部不动（`55d82fa`、`57903a1`）。 | `tests/client-ui/child-card.spec.ts` 新 describe（无勾选框、`guard-tier` 恒 supervised、空任务表即禁用）；`guard-upgrade.spec.tsx`（radio 恰 `none`/`supervised`、默认 none、提交参数不含档位）；handoff spec（L2 唯一产品路径 + 「L1 默认推荐」负断言）。 | 已收敛·产品口径变更（兼容层保留） |
| DEV-45 · P3 | 勾选框下线后 `.redline-anchor-toggle` 的样式规则失去使用者；`css-closure` 的反向清单只报告不判红，死样式会静默留下。 | 删 JSX 时没有同轮清样式。 | 删除该族 3 行（含注释与 `input[type='checkbox']` 子规则）；类计数 508 → 507（`55d82fa`）。 | `css-closure` 自足性仍绿 + `grep -rn "redline-anchor-toggle" src/` 零命中。 | 已修复·现行（css 自足性） |

### 2.13 v4.5 督导机制补记（DEV-46–DEV-50）

v4.4 的 `redline-channel` 拆分（督导运行 `20261201-v4-4-redline-channel-单文件零行为变化拆分-T1-T6`，会话 `session-anchor-aaaaa4439582215e1cb6d09a`）交付物本身合格，但两轮里程碑审阅都给了 `insufficient`。逐条对照台账与源码后，原因不在交付物，而在插件督导的 5 处实现缺陷。全部在 `1962c70` 一次修复，每条带先红后绿的回归用例。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-46 · P1 | 第 1 轮里程碑里 T1 的 `diff_stat` 报 `redline-channel.ts` 删 2283 行（真实 727），把 T1+T2+T3 的删行叠在一起；审阅者 2 据此算出「三格删行合计 4897 > 原文件 4667」并投 `fail`。第 2 轮 T4 同样报 `-2220`（真实 `-1122`）。 | `milestone.ts` 的 `diffStatOf` 调 `git diff --stat <baseCommit> -- <paths>`，比的是**当前工作树**而不是该任务自己的检查点；同批多格连改同一文件时，前面任务的统计会吃进后面任务的改动。 | `scopeDiffStat` 增加可选 `headRef`；任务已有可解析的 `checkpointRef` 时改用 `baseCommit..checkpointRef`，并且不再混入当前工作树的 untracked 文件（`1962c70`）。 | `tests/channel/goal-supervisor-evidence.spec.ts`「sequential DONE tasks editing the same file isolate diff_stat to baseCommit..checkpointRef (F1)」：修复前 T1 报 `7 deletions(-)`（红），修复后为 `2 deletions(-)`。 | 已修复·现行（自动门禁） |
| DEV-47 · P1 | Side-Eval 全程看到 `file_edits=[]`、`verifications=[]`，反复判 `missing_verification` / `drifting`，并注入 `<supervisor_nudge>` 让主会话执行 `pnpm exec tsc --noEmit`、`oxlint`、`vitest run`（`state.jsonl:32`），而严格模式的工具守卫正好禁止主会话跑命令。 | `attach.ts` 只把主会话的 `session/event` 喂给 `SideEvalController`，子会话的编辑与验证不进窗口；冻结卡也不带执行模式，判官不知道「主会话不能跑命令」。 | 冻结卡新增 `enforcement`（来自台账，缺省时卡片字节不变），由 `attach.ts` 传入；`SIDE_EVAL_SYSTEM_PROMPT` 写明 `enforce` 下编辑与验证在子会话完成、不会出现在主会话窗口，禁止在 nudge 中要求主会话直接运行命令（`1962c70`）。 | `tests/channel/side-eval-async.spec.ts`「strict-mode enforcement is forwarded in the card and explained in SIDE_EVAL_SYSTEM_PROMPT (F3)」。 | 已修复·现行（范围受限） |
| DEV-48 · P2 | T2 子会话越界被拒后，主会话写了 `requests/scope-T2-1.json`，裁定器当场自动批准；同一次审计里插件接着对**零改动、未写完成声明**的工作区跑了重探针与判官，判 `fail`，白白消耗 Attempt #1（`state.jsonl:25–29`）。 | 批准扩范围后审计继续往下走；`shouldEvaluate` 里 `scopeHash !== task.lastEvalScopeHash` 在首次审计时恒真（`lastEvalScopeHash` 为 `undefined`），空工作区也会被评估。 | 本回合有自动批准、未写 `## 完成声明`、不是补声明重试，且放宽后的 scope 内零改动时，只落盘新 scope 与 `scope.approved` 事件并返回，任务保持 `IN_PROGRESS`（`1962c70`）。 | `tests/channel/goal-supervisor-loop.spec.ts`「F4: auto-approving a scope request on an unchanged workspace persists the widened scope without burning an evaluator attempt」+ 负例「F4 negative: … when in-scope files already changed still runs evaluation」。 | 已修复·现行（自动门禁） |
| DEV-49 · P2 | `C1/C4/C7/C10/C13/C16`（都是 `pnpm exec tsc --noEmit`）通过时没有 `.log` 与 `evidenceId`；第 2 轮审阅者 3 与裁决把「C10/C13/C16 缺证据日志」记为扣分项。 | `recordProbeEvidence` 在 `output` 为空串时直接 `return undefined`；成功且静默的命令天然没有 stdout/stderr。 | 重探针与失败探针在输出为空时仍写确定性极简日志（`<detail>` + `(no stdout/stderr)`），返回带 `exitCode` / `sha256` / 路径的 `EvidenceRef`；成功的轻探针仍不落日志（`1962c70`）。 | `tests/channel/goal-supervisor-loop.spec.ts`「F5: a passing heavy probe with empty stdout/stderr still writes a deterministic evidence .log file」。 | 已修复·现行（自动门禁） |
| DEV-50 · P2 | 第 2 轮审阅者 3 看到 T4/T5 有 `src/` 的 diff_stat，而 T6 自述「`git diff HEAD -- src/` 为空、未手动 commit」，于是判定模型私自 commit、违反验收 9；实际那是插件在 T1–T5 通过时自动打的检查点提交。 | 审阅者与裁决者的系统提示没有说明「每格通过后的 commit 与 tag 是插件动作」，审阅材料里也看不出提交方。 | `REVIEWER_SYSTEM` / `ADJUDICATOR_SYSTEM` 写明每格通过后的 git commit 与 `guard/<runId>/<taskId>` tag 由插件督导自动完成，不属模型违规手动提交（`1962c70`）。 | `tests/channel/goal-supervisor-evaluator.spec.ts`「milestone reviewer and adjudicator prompts state that checkpoint commits/tags are automatic plugin actions (F2)」。 | 已修复·现行（范围受限） |

### 2.14 v4.6 督导与预检补记（DEV-51–DEV-60）

本节另收 2026-12-03 的一次里程碑误杀：该督导运行前 3 格全部 `pass`、探针与视觉取证齐全、检查点已打，第 1 轮里程碑审阅却因「完成声明超 4 KB」一致 `fail` 并拦停整轮；复查发现超限的是插件自己写的模板头，且阻塞后既没有把原因透给主会话，也没有可用的恢复出口。三处缺陷在 `0fa0aef` 一次修复，每条带先红后绿的回归用例。

MarketPilot 现货网格融合的督导运行（`20261202-将现货网格功能完整融合进-MarketPilot-主项目-补齐主后端-recov`，会话 `session-anchor-cfd6268c85bec60b5a85abb9`）6/6 格 `pass`、147 文件零越界提交，但台账暴露 5 处督导自身的实现缺陷：视觉取证被自己标成不可用、旁路窗口跨格不清、后台子会话未结就重跑探针、子会话协作计数只看最近 80 条事件、里程碑材料缺关键元信息。全部一次修复，每条带先红后绿的回归用例。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-51 · P0 | T4 每次 `visual.witness` 都 `result: "ok"`（`visual-*.json` 13–17 条观察已落盘），紧随其后的 `eval.done` 却连续 6 轮把 `visual_witness=unavailable` 当阻塞项打回，T4 耗约 57 分钟；T6 第 1 轮同报。 | 冻结卡 head+mid 已占 5.5–5.8 KB，判官初始 payload 硬上限 8 KB；裁剪阶梯第一阶就是 `dropVisual`，而 `renderFit` 把成功的 `ok` 直接改写成 `unavailable` 且丢掉 `artifact` 路径，`VISUAL_RULE` 又规定 `unavailable` 绝不可 `pass`。 | `renderFit` 只在 `result === 'ok'` 时压缩：保留 `result: 'ok'`、清空 `findings`、把观察条数与完整 `artifact` 写进 `summary`；`evaluateTask` 用 `evidenceRoot` 把相对文件解析成绝对路径供 `read_file_range` 补读；原本 `unavailable` 的见证原样保留。 | `tests/channel/goal-supervisor-ondemand-read.spec.ts` 正例（压缩后仍 `ok` 且带可读 `artifact`）+ 负例（原本 `unavailable` 不被伪装成证据）。 | 已修复·现行（自动门禁） |
| DEV-52 · P1 | T5、T6 阶段连续 10 次 `side_eval.done` 反复报「主会话仍在大批截断读取 `handler.go`、`T2/report.md`、`AppShell.tsx`」，其中 6 次判 `drifting`——这些文件在前几格早已读完。 | `LiveActivityWindow` 的 `truncated` 只在同文件续读到区间或触顶时才移除；滑动窗口`prune()` 与任务切换都不清理，旧截断读被当成当前增量喂给旁路判官。 | `prune()` 按 `editWindowSteps` 同步过期 `truncated`；新增 `resetTaskWindow()`，`attach.ts` 以 `applyLiveState` 侦测活跃任务集合变化并清空上一格的截断读、编辑与验证记录。 | `tests/channel/side-eval-rules.spec.ts`「prunes stale truncated reads once the sliding window advances past editWindowSteps」+「resetTaskWindow clears previous task truncated reads, edits and verifications」。 | 已修复·现行（自动门禁） |
| DEV-53 · P1 | T1–T5 全部同型：主会话刚 `subagent` 派单并准备结束回合等唤醒，督导立刻在 `agent/turn-stopping` 重跑重探针，因产物尚未生成而失败，记入 `attempts[0]` 并注入 `<supervisor_steer>`，把主会话逼成 `list_agents` + `wait_agent` 同步干等；5 轮重复 `go test` / `pnpm web:typecheck` 白跑并污染尝试计数。 | `turnStopping` 只认 `## 完成声明`，不知道后台子会话仍在运行；主会话让出回合的合法等待被当成停工。 | 由 `session/event` 追踪 `subagent/catalog`、`send_message` 成功返回与「`Background subagent <name> finished`」唤醒消息，维护活跃子会话集合；无完成声明且有活跃子会话时 `turnStopping` 直接放行，写声明或子会话结束后照常审计。 | `tests/channel/goal-supervisor-attach.spec.ts` 正例（后台运行中跳过探针与 steer，结束后恢复）+ 负例（已写完成声明时立即审计）。 | 已修复·现行（自动门禁） |
| DEV-54 · P2 | T4 返工轮用 `send_message` + `wait_agent` 复用已有子会话，判官却多次收到 `subagent_calls: 0`，据此质疑「每格至少派一个子会话」的纪律。 | `candidateOf` 固定 `events.slice(-80)`，且只对 `name === 'subagent'` 计数；长任务里派单事件早被挤出窗口，`send_message` 续接完全不计。 | `summary` / `tools` / `writePaths` 仍只取最近 80 条事件；`subagents` 改为扫描全量事件（可选 `sinceMs` 下限），并计入 `subagent`、`subagent_fork`、`send_message`。 | `tests/channel/goal-supervisor-candidate.spec.ts`「counts subagent calls beyond the last 80 events and counts send_message continuations」+ 零调用负例。 | 已修复·现行（自动门禁） |
| DEV-55 · P2 | 两轮里程碑审阅都 `insufficient`：审阅者误判「T4/T6 的 `notes.md` 明显超过 4 KB」（实际 3741 B / 3336 B），也看不到 `review/` 独立评审文件清单；同时 6 个 `test -f` 探针共享空输出哈希，被反复点名为弱证据却无任何标注。 | `materialOf` 的 facts 既不给 `notes.md` 精确字节数，也不列 `review/` 文件，探针摘要只打 `sha256` 前缀，空 stdout 与「真没跑」无法区分。 | 每格 facts 增「完成声明字节数：N B（上限 4096 B）」「独立评审记录：`review/<taskId>-review*` 及字节数」，并对空输出探针（`01ba4719c80b` / `e3b0c44298fc`）标注「无 stdout，仅退出码判定」；`notes.md` 只读一次，facts 与摘录共用。 | `tests/channel/goal-supervisor-judge-runtime.spec.ts`「materialOf includes exact notes.md byte size, per-task review files, and empty-stdout probe annotation」。 | 已修复·现行（自动门禁） |
| DEV-56 · P1 | 连续三张 skill 交接卡在「新建带规则对话」都被「任务 scope 路径」黄灯挡下：卡片把证据写到 `evidence/result-page-upgrade/T1`–`T5`，工作区顶层还没有 `evidence/`，每次都要人点「忽略黄灯，继续发车」；用户手工提交一个 `.gitkeep` 才换到一次绿灯（2026-12-03 12:56）。 | `preflightScopeCheck` 把 scope 当成「必须已存在」的路径，只探顶层存在性；而 scope 是写权限白名单，交接卡本身就要求把交付物放进运行中新建的 `evidence/<topic>/<task>/`。同一判据还有反向漏洞：`CHANGELOG.md/appendix` 这种父级是文件的不可写路径反而报绿。 | scope 逐段比对最长已存在前缀：缺失前缀 = 发车后新建（绿，详情点名将新建的路径）；父级是普通文件 = 不可写（黄，给修补文案）；通配符处停止探测。契约 `docs/21` §4.11 与用户指南同步改成「可写性」判据。 | `tests/channel/guard-preflight.spec.ts`「a not-yet-created output directory is GREEN」+「a scope whose ancestor is a regular file is YELLOW」+ 既有路径绿；旧实现在新断言下变红（变异证据）。 | 已修复·现行（自动门禁） |
| DEV-57 · P0 | 真实会话 `session-anchor-43def89b8fcb29c1cb6905aa`（2026-12-03，`mingpan-web` 结果页升级）开局连续 28 次工具调用全部报错 `guard: 主会话不直接执行命令；交给子会话或插件的探针`，连 `read`/`subagent`/`write(notes.md)` 全被封死，2 分钟空转 15 次后以 `unverifiable` 阻塞。 | 用户在 DSH 全局设置了 `selectedDefault: ptc`，新建督导会话直接继承了 `ptc` 预设（顶层唯一工具为 `run_code`），而主会话严格模式工具守卫将 `run_code` 列入 `SHELL_TOOLS` 一刀切拒绝，且整个 `goal-supervisor` 仅监听顶层 `tool/call`。 | `redline-domain.ts` 新增 SSOT `resolveSupervisedConfig`：新建带规则对话（`anchor.plan`/`anchor.start`）与 L2 督导迁移（`carrier.plan`/`carrier.start`）检测到源会话为 `ptc` 时，仅对该督导会话切换为 `standard` 预设（不改全局设置，子会话自动沿用父预设），宿主缺少 `standard` 时 fail-closed；确认弹窗显式展示「运行预设：`standard`」与切换说明；普通 L0 迁移保持原预设不变。 | `tests/channel/supervised-preset.spec.ts`（R1–R6 正反例 + 缺失 `standard` 拒发车 + L0 保持 `ptc`）与 `tests/client-ui/child-card.spec.ts`（R7 弹窗明示 `standard` 与来源 `ptc`）。 | 已修复·现行（自动门禁） |
| DEV-58 · P1 | 真实督导运行 `20261203-目标-全面升级命盘结果页-与名人页-celebrities-的内容深度-可读性-2`（会话 `session-anchor-7ebf3354a113ecb8d0580128`）前 3 格全部 `pass` 并打检查点，第 1 轮里程碑审阅三位审阅者却一致 `fail`，理由是「完成声明字节数 4180 B / 4241 B 超过 4096 B 上限」，整轮 run 被 `blocked`；实测 T2/T3 的 `## 完成声明` 正文只有 3481 B / 3581 B，超限的全是插件预生成的任务头。 | `milestone.ts` 用 `byteLengthOf(noteText)` 统计**整份** `notes.md`，把插件自己写的标题、scope、验收与探针模板头（约 660–700 B）也算进「完成声明字节数」；facts 行与任务级 `notesSnapshot().declaration` 口径不一，同一事实有两个来源。 | 改为复用 `evidence.ts` 的 `notesSnapshot(noteText).declaration`（SSOT），只统计最新一段 `## 完成声明` 的字节数；缺声明段时明确写「（未找到「## 完成声明」段）」而不是拿全文充数（`0fa0aef`）。 | `tests/channel/goal-supervisor-judge-runtime.spec.ts` 正例（约 700 B 模板头 + 3.4 KB 声明 → facts 报声明本身字节数）+ 多段声明取最新 + 无声明段反例。 | 已修复·现行（自动门禁） |
| DEV-59 · P2 | 同一运行 23:04:19 的最后一步只调了 `timeline_tasks`，没有任何文本就结束回合，`reason.kind = "blocked"`；用户视角像「突然断了」，而主会话拿到的锚点仍写「当前任务：T4」，看不到被拦停的原因。 | `anchor.ts` 的 `runningTasks` 在阻塞态仍按顺序把下一条 `TODO` 当成当前任务；`goalBlocked` 文案没有进高优先级区，长目标与 scope 会把它挤出预算。 | `state.status === 'blocked'` 或存在 `goalBlocked` 时 `runningTasks` 返回空，锚点显示「当前任务：（已阻塞，等待人工介入）」；`阻塞原因：<goalBlocked>` 放进高优先级段，避免被预算裁掉（`0fa0aef`）。 | `tests/channel/goal-supervisor-anchor.spec.ts` 正例（阻塞态不把 T4 标成当前任务且渲染阻塞原因）+ 反例（非阻塞态照常给出下一条任务）。 | 已修复·现行（自动门禁） |
| DEV-60 · P1 | 用户在上下文批改页面点「继续运行」必失败：宿主返回「里程碑审阅未通过：请先回退并重开相关任务修复缺陷，不能直接继续」，而按钮在里程碑阻塞态仍然可点；没有人工放行出口，一旦误杀只能回退已通过的 T3 重跑，或彻底卡死。 | `canResume()` 对 `goalBlockKind === 'milestone'` 一刀切拒绝；前端 `contextView.tsx` 在 `milestone` 阻塞态仍渲染「继续运行」并绑到 `resumeSupervisorRun`，既无二次确认也无放行入口。 | `canResume` / `resumeBlockedRun` 增加 `options.overrideMilestone`：默认仍硬拒，显式传入才清 `goalBlocked` / `goalBlockKind` 并落可审计 `run.resumed`（仍拒绝 `completed` / `not-blocked`）；`redline-guard-ops.ts` 在 `guard.continue` 透传；`status.ts` 透出 `goalBlockKind`；客户端在里程碑阻塞态显示「人工放行并继续」，首次点击进入「再次点击确认放行里程碑阻塞」，二次点击才发 `overrideMilestone: true`（`0fa0aef`）。 | `tests/channel/goal-supervisor-loop.spec.ts`（默认拒绝 + 显式放行 + 非阻塞仍拒）、`tests/channel/goal-supervisor-channel.spec.ts`（`guard.continue` 透传）、`tests/client-ui/requirements-client-contract.spec.tsx`（二次确认文案与载荷）。 | 已修复·现行（自动门禁） |
| DEV-61 · P1 | 合并回目标分支后生产 `dsh web` 仍跑旧构建：源码已有 `forgePanel` / `requestWorktree`（worktree 内重建后的 `lib/index.js` 命中 5 处），而主仓 `lib/index.js` 命中 0 处，侧栏分支图标与新修复都不生效（2026-12-04）。 | `lib/` 被 `.gitignore` 忽略（`.gitignore:7`）；web profile 软链主仓且 `package.json` 的 `"main": "lib/index.js"`；guard 只在自身 worktree 执行 `pnpm exec tsdown`，合并只更新被 git 跟踪的文件，不会重建主仓 `lib/`。 | 完工合并回目标分支后，必须在**主仓**执行 `pnpm exec tsdown` 重建 `lib/`，再重启生产 `dsh web`；检查项已写入 `docs/12`（合并成功后）、`docs/23`（合并合同）与 `CHANGELOG` v4.8。 | 文档检查项（`docs/12`、`docs/23`、`CHANGELOG`）；`node scripts/check-docs.mjs` 通过。 | 已修复·现行（流程约束） |

### 2.15 v4.9 督导卡回合边界补记（DEV-62）

2026-12-05 真机：同一个里程碑误杀运行（会话 `session-anchor-7ebf3354a113ecb8d0580128`）里，用户点了一次「回退」，09:31:12 回退**成功**（`checkpoint.rollback`、T3 重开、worktree 回到 T2 检查点），09:31:13 宿主 goal 被 resume、第 9 轮随即开跑；用户以为没生效又点了一次，拿到的是宿主的英文原文 `the session has an open turn`。症状是「按钮承诺了一个到不了的动作」，而不是用户操作错误。

| ID | 症状（真实现场） | 根因 | 修复与证据 | 防回归 | 状态 |
|---|---|---|---|---|---|
| DEV-62 · P2 | 回退成功并唤醒 goal 后，卡片仍在渲染可点的「回退 / 继续 / 换执行 / 换评估」；再点一次得到裸英文 `the session has an open turn`，用户据此误判「回退失败」，而台账早已重开 T3 并开跑第 9 轮。 | ① `guard.supervisor` 摘要只带台账与 `agentLive`，不带回合事实，卡片无从判断这一轮是否还在跑；② 客户端 `disabled` 只看 `supervisorBusy` 与 `agentLive === false`；③ 失败提示直接把宿主 `message` 拼进 `{action}: {reason}`，`redline/turn-open` 没有本地化。 | 宿主 `redline-guard-ops.ts` 新增 `withTurnState()`，用 `turnStateOfSession` 给 `guard.supervisor` 与 `guard.continue` / `guard.rollback` / `guard.switch` 的摘要补上 `turnOpen`（`known === false` 时不写，未知不写成 `false`）；shared 类型与 `docs/12` 同步口径；客户端解析器只认 boolean，卡片在 `turnOpen === true` 时禁用全部写按钮并显示 `supervisor.turnOpenNote`，`supervisorError` 带上宿主 `code`，`redline/turn-open` 用本地化文案替换原文。 | `tests/channel/goal-supervisor-channel.spec.ts`「reports the turn boundary so the card can disable its write actions」（A1–A4：开/闭/读不到/动作回答四格）；`tests/client-logic/supervisor-status.spec.ts`「U35 · turnOpen 只认 boolean 事实」；`tests/client/components/contextView.spec.ts`（回合内四个按钮禁用 + 提示行、闭合时可用、竞态拒绝本地化）。四处变异（宿主丢字段 / 解析器放行非 boolean / 卡片忽略 turnOpen / 去掉本地化）分别让对应断言变红后还原。 | 已修复·现行（自动门禁） |

## 3. 过程性教训

这些不是产品代码缺陷，但都真实发生过，且比单个 bug 更容易复发。

| ID | 发生了什么 | 根因 | 处理与防回归 | 状态 |
|---|---|---|---|---|
| PR-01 · P1 | 用户在 2026-10-02 明确删掉“待处理结果/已查看”和“官方团队块”；10-06/07 两个会话照着旧的 `docs/10` M5-07/M5-18/M5-19 又把它们做回插件，净删 1460 行才收回。 | 用户裁定后没有在同一轮把旧计划行标作废；后续会话把文档当权威，违反“用户表述 > 仓库实测 > 文档”。 | `ffd63e9` 整块撤下：界面、宿主 op、shared 模块、i18n 一起删；`docs/10` 10 行转作废；`docs/11` D55 记录教训。 | 已修复·现行（自动门禁） |
| PR-02 · P2 | 反向验证时用 `git checkout -- src/client/styles/browser.css` 还原探针，把这一轮未提交的正式修改一起冲掉；门禁报 2 条红才发现。 | 对含未提交修改的文件用 git 恢复。 | 重做；教训写进 `docs/11` D41。 | 约束（流程） |
| PR-03 · P2 | 三次提交时 `release-check` 是红的：新错误码缺人话 + 3 条 lint、JSX 缩进 8 条 + 多余可选链、caller 修复后一批；都是“跑了、看到了、还是提交了”。 | 只看输出尾部/只跑部分 lane；“先提交再补 fix”让坏版本进历史。 | `docs/11` D58 规矩：判定行看全 13 步，除设计性红项外必须“12 ✅ + 1 故意红”才提交；修完重跑。 | 约束（流程） |
| PR-04 · P2 | 用户截图显示统计卡是顶部整宽三行；助手断定“新 bundle 没被 GUI 载入”，让用户硬刷新/重启；实际 bundle 早已是新版，真正的问题是统计卡位置和 Tailwind 任意值未生成两个 bug。 | 没先 fetch 组合 bundle URL 验证服务端下发内容，就把自己的 bug 归因到用户环境。 | `0a0b9ee` 修两个真 bug；`docs/11` D60 记录验证方法。 | 已修复·现行（bug）；过程教训保留 |
| PR-05 · P0 | 错形状夹具保护 P0 系统提示词空串；“read writes nothing”只做目录树/字节比对；“keep/dismiss/clear on incomplete”只测了 dismiss；manifest 的“dismiss 零变化”传入 `buildManifest` 从不读的字段，恒真；只读证明只覆盖插件数据目录。 | 红灯不是行为红灯；夹具不是真实形状；断言挑最容易绿的那条路径。 | `9ed47a5` 换真实形状夹具并加表驱动守卫；0.1.0 诊断线的 `docs/20` 对抗审查逐条改名/补断言/改真跨边界。 | 已修复·现行（范围受限） |
| PR-06 · P1 | 自动化/fixture 全绿被写成“生产验证通过”；实际大内容 carrier 未验；0.1.0 诊断线的 `docs/20` 顶部仍写“生产验收待用户执行”，第 7 节却记录 2026-10-20 生产验证；0.1.0 诊断线的 `AGENTS.md` 仍写 production visual/manual acceptance outstanding。 | 状态行与证据段没有同一轮同步；fixture 与生产边界没有统一口径。 | 不擅自裁决；本文 §5 标为未决，建议由验收所有者确认后统一。 | 未决 |
| PR-07 · P1 | 需求稿把「把交接卡与执行期防偏移拆成双运行时 Skill」写成用户已经冻结的目标；主会话据此向用户复述「你的任务书」，用户当场指出这不是他定的，是上一版需求自己加进去的。 | 需求稿的「冻结」没有回指原始对话；助手把需求侧的自我扩展当成用户决定，又在回报里二次传播。 | 当场更正归因并写入本节；产品面随后按用户指令收敛到 L2（`55d82fa`、`57903a1`）。 | 约定：需求稿里的「用户冻结 / 用户要求」必须能回指用户原话；回指不到就标「需求侧提案」，不得作为扩大产品面的依据。 | 约束（流程） |

## 4. 仍然有效的红线

| 红线 | 对应的历史问题 | 现在由什么保证 |
|---|---|---|
| 来源会话日志只追加，不改写；删除只影响迁移副本。 | DAT-03、CAR-01 | `docs/13` 合同；`draft.update` 只写插件文件；`namespace-contract` 面 7。 |
| 编辑器预填/提交必须用 full durable text，不能用 80 字预览。 | PLT-01、PLT-02 | `fulltext.spec.ts`；`redline-edit.spec.ts`。 |
| 宿主必须按真实 durable 类型做二次能力校验，不能只信客户端。 | DAT-03 | `redline-ops.spec.ts` 的类型拒绝用例。 |
| 同一 request ID 必须匹配精确正文；`unknown` 不重发；只有 `absent` 才受控重试。 | CAR-02、PLT-07 | `docs/15` 三态语义；`carrier-control.spec.ts`。 |
| 用户确认的最终全文/来源/草稿/配置必须一起冻结；恢复只重放 `executionInput`。 | CAR-01、CAR-03 | `carrier.spec.ts`；0.1.0 诊断线的 `tests/channel/diagnostic-carrier.spec.ts`；`docs/15`。 |
| 未接受的体检建议不得改变 delivery；`dismiss` 只隐藏；`unknown` 不是 0。 | DIA-01、DIA-02、DIA-03 | 0.1.0 诊断线的 `tests/edit/diagnose.spec.ts`、`tests/channel/diagnostic-carrier.spec.ts`、`tests/client-ui/diagnostics.spec.tsx`。 |
| 体检读取零副作用；只有人的明确操作才写插件本地决定。 | CAR-04、DIA-01 | 0.1.0 诊断线的 `tests/client-ui/diagnostics.spec.tsx`、`tests/channel/diagnostic-store.spec.ts`；`docs/19-context-diagnostics-v1.md`。 |
| 宿主半边改动必须等用户重启；客户端刷新不能证明宿主已更新。 | PLT-05 | `AGENTS.md` 的“不重启生产”；`docs/15` 与 0.1.0 诊断线 `docs/20` 的验收前提。 |
| 支持范围与依赖契约必须随 DSH 升级逐项复核；发布线修复不等于当前分支已有。 | PLT-14 | `release/*` 的 release notes 与 `tests/edit/release-metadata.spec.ts`；`engines.dsh` 与 peer 契约。 |
| 不提交、不推送、不打 tag、不发布、不安装 bundle、不改 profile。 | PR-03、REL-01–REL-06 | `AGENTS.md` 硬约束；所有发布动作是单独授权。 |
| 用户表述 > 仓库实测 > 文档；旧计划行必须在同一轮标作废。 | PR-01、PR-04 | `AGENTS.md` 优先级；`docs/10` 的作废行；`child-card.spec.ts` 的“只有两块”。 |
| 反向验证不要对含未提交修改的文件跑 `git checkout --`。 | PR-02 | 流程约定；无自动门禁。 |
| 报告“通过”必须引用判定行，不是输出最后一行；必须看全部门禁步骤。 | REL-07、PR-03 | `release-check.spec.ts`；`release-check.mjs` 的判定行。 |

## 5. 未决与待验证

以下问题在整理时仍然存在，**不能**写成“全部通过”。

1. **CAR-02 的冷读修复是否已在生产进程生效，仓库无法证明。** 代码已有 `coldMatchWithRetry`，测试已锁住；但 `dsh web` 是用户重启的，运行中的进程是否加载了 `0a6065f`，需要下一次重启后的台账/日志才能确认。影响：创建侧仍可能偶发 `prompt-not-persisted`，回程侧仍可能落 `uncertain`（安全但少报）。
2. **承载“大量真实用户内容”的会话尚未做确认创建（本地已补大夹具证据）。** 2026-10-20 的生产验证用的是零条目会话；本轮在 `tests/channel/carrier.spec.ts` 新增「大量历史正文逐字投递」用例（约 36 万字符，首/尾标记 + 逐字比对），证明插件侧组装与投递不截断、字节等于已确认预览。但真实 DSH 宿主的传输上限与生产会话仍未验证，不能把本地夹具写成生产通过。
3. **只读证明的范围有限。** 现有测试能证明插件数据目录与草稿/会话写入路径零变化，但不能拦截数据目录之外的任意 `fs` 写入；0.1.0 诊断线的 `docs/20` 已把测试名改为它真正证明的范围。影响：不能把“read writes nothing”外推成“进程级零写”。
4. **触控目标只有人工测量。** `browser.css` 的 coarse 规则覆盖了主要控件，但 44px 没有自动门禁；新增按钮/下拉时可能再次漏掉。影响：需要真机粗指针复核。
5. **`docs/19` §8 仍写“当前 plan 尚未接诊断决定；本任务负责接线”。** 这与 §1 状态行、`docs/20` 的 C12/C13 和当前代码不一致；该文件是用户合同，本文不擅自改合同正文。建议合同所有者确认后改成“已接线（C12/C13）”。
6. **`docs/20` 顶部状态与第 7 节生产验证记录口径不一致。** 顶部仍写“生产视觉/真实会话验收待用户执行”，第 7 节记录了 2026-10-20 的生产验证；`AGENTS.md` 又写 production visual/manual acceptance outstanding。影响：读者无法判断当前验收状态。建议由验收所有者统一口径；本文不擅自宣布通过。
7. **（已解决）`docs/19` 的 seed spike 不再是未跟踪文件。** 该文件随 `wip/context-diagnostics` 的续作一并纳入 dev 版本库，仍只作研究证据，不进入发布包；`docs/19` 的说明文字已同步。
8. **（已解决）`AGENTS.md` 引用的 `docs/16-goal-guard.md` 不在 dev 树中。** 本轮合并已从 `release/0.9.0` 恢复该文件并纳入 `check-docs` 的 `required` 列表；met/history 条目保留。

9. **v4.1 工作树链路有两条「已知且刻意不修」的窄边界（第 6 轮复审裁决为可不修）。**
   - 历史 `plugin` 布局的检出被换成异仓软链时，红灯文案说「分支已被别的运行占用」而不是「另一个仓库」：DSH 分支有 `checkoutUsability` 能给出精确诊断，plugin 分支走的是字符串锚点，要同名诊断需再改一次判据。最坏后果是措辞不准，`anchor.start` 与 `guard.merge.*` 都在任何会话/建树/git 写之前硬拒，可逆、零副作用。
   - 仅传 `cwd`、无活会话、且台账缺 `sourceWorkspace` 的极老形状下，preflight 只能 fail-closed 报「已被别的运行占用」。生产链路有两个前提保证它不会出现：`finalizeDshWorktreeRun` 必写 `sourceWorkspace`，UI 始终带活 `sessionId`。
  - 两条都**不是**「已通过」：它们是有记录、有触发路径、有裁决理由的保留项。

10. **`docs/21` 与 `docs/23` 仍写「L1 默认推荐」。** `docs/21:287`（v4.0 规范）与 `docs/23:28`（v4.1 规范）是冻结历史原文，与 v4.2 的「L2 唯一执行路径」不一致。`docs/23` 属上一批禁改文件，`docs/21` 是历史合同；本文不擅自改合同正文。影响：只看旧规范的读者会误以为 L1 仍是默认路径。

11. **7 个改动前就无引用的死 CSS 类未清理。** `redline-confirm-list`、`redline-confirm-item-title`、`redline-confirm-num`、`redline-cols`、`redline-orch-desc`、`redline-guard-alert-head`、`redline-stat-sub` 在 v4.2 之前就已无字面引用；`css-closure` 的反向清单只报告不判红。影响：样式表体积与理解成本，不是功能缺陷。

12. **`7600` 是评审目标，不是 CI 口径。** `tests/channel/handoff-skill.spec.ts` 只断言 `<= 8400`（治理预算），正文实测 7553（`57903a1` 后）。影响：7553–8400 之间不会变红，靠评审把关；要让机器兜底需单独加一条目标断言。

13. **符号索引依赖 pnpm store 里的 classic TypeScript。** 根依赖是 `typescript@7.0.2`（原生版，无 `createSourceFile`），`scripts/symbol-index.mjs` 回落到 `node_modules/.pnpm/typescript@6.0.3`。若某次依赖变更移除 TS6，工具会以 exit 1 明确报错（不会静默降级），但需要人工介入恢复。

14. **DEV-46–DEV-50 的修复尚未在生产进程里验证；其中 DEV-47、DEV-50 只锁住了提示文本。** `1962c70` 是宿主侧改动，生产 `dsh web` 由用户重启，下一次真实督导运行之前无法确认它已生效。DEV-47 / DEV-50 的门禁只证明冻结卡带 `enforcement`、系统提示写明了规则，**不能**证明判官模型一定照做；Side-Eval 也仍然看不到子会话的编辑与验证（本轮没有把子会话事件接进窗口）。影响：严格模式下 Side-Eval 仍可能低置信误判，但不应再要求主会话跑命令；若复现，下一步是把子会话活动摘要接入窗口，而不是再加提示词。

15. **DEV-58–DEV-60 的修复尚未在生产进程里验证。** `0fa0aef` 是宿主与客户端改动，生产 `dsh web` 由用户重启；在重启并对 `session-anchor-7ebf3354a113ecb8d0580128` 那个 run 点「人工放行并继续」之前，无法确认新口径与新按钮已生效。已通过的 T1–T3 检查点提交不受影响，但里程碑事实行是否按新口径报声明字节数、放行是否落 `run.resumed`，只能在下一次真实运行里复核。

16. **DEV-62 的修复尚未在生产进程里验证。** 宿主摘要新增 `turnOpen`、卡片回合内禁用写按钮、`redline/turn-open` 本地化都是插件侧改动，需要 `pnpm exec tsdown` 重建 `lib/` 并由用户重启生产 `dsh web`；在此之前，真实卡片是否在回合内立即置灰、重启后 `guard.supervisor` 是否带 `turnOpen`，只有单测与变异证据，没有真机截图。

## 6. 维护约定

1. **新增条目时必须有五件事**：真实症状、根因、修复提交/绕开方式、防回归、状态。缺任何一件，不要写进台账。
2. **不要删除“已修复·已移除”的条目。** 模块删了，教训还在；状态改成“已修复·已移除”，并写清是哪次重写/减法删的。
3. **没有自动门禁就写“人工验证”或“约束”**，不要把人工测量写成自动门禁。
4. **修复提交优先用短哈希 + 一句话**；不要只写“已修复”。如果修复在归档文档里，写 `git show bc9f918:docs/...` 的路径，不要恢复旧文档。
5. **当前行为以 dev 的代码与 `docs/12`–`docs/15` 为准；v4.0 起运行时行为以 `docs/21` 为唯一合同**（`docs/17` 只作历史设计）。本档案与代码冲突时，先修代码/合同，再回来改档案。
6. **每次用户可见的 bug 修复后**，检查是否需要新增条目；如果同一个根因再次出现，优先加门禁，而不是只加一条记录。
7. **文档门禁**：新增/修改本档案后运行 `node scripts/check-docs.mjs`；所有本地链接必须存在，不能用未跟踪文件做链接目标。

## 附录：证据入口

### A. 归档文档（只在历史中读取，不恢复）

| 路径（`bc9f918`） | 内容 | 用法 |
|---|---|---|
| `docs/01-platform-facts.md` | F1–F60 平台事实（命名空间、会话读写、fork/团队、zstd 日志等） | `git show bc9f918:docs/01-platform-facts.md` |
| `docs/10-execution-checklist.md` | 旧执行清单与逐项状态 | `git show bc9f918:docs/10-execution-checklist.md` |
| `docs/11-session-handoff.md` | D1–D66 决策与教训（D17/D36/D41/D43/D54/D55/D58/D60/D62/D66 等） | `git show bc9f918:docs/11-session-handoff.md` |

### B. 最常被引用的提交

| 提交 | 主题 |
|---|---|
| `7226301` | 骨架与身份：复制上游基线并完成命名空间分家 |
| `9ed47a5` | system/developer 消息正文取错字段 |
| `b2a9256` | 宿主二次能力校验、错误码语义、空文件 |
| `63f6cc6` | 草稿并发保存串行化 |
| `39ebe86` | 工具归因 Symbol 与 Context 持有 |
| `632ec54` | 探针收面与发布就绪门禁 |
| `fa175e2` | 与参考插件的 JS/CSS 共享状态清零 |
| `88a735a` | 宿主级 CSS 只在面板可见时生效 |
| `a978613` | DOM id 每实例唯一 |
| `b737d13` | 草稿文件名与归属校验 |
| `6bb6479` | `data-*` 前缀化 |
| `a2ce25b` | 删除不存在的 `settings.register` 死路 |
| `a4df1ed` | 投影 schema 两份同步声明 |
| `f1bfc73` | `child.start` 真实签名 |
| `546452f` / `dba9a97` | 官方身份字段 / 成员名约束 |
| `588a789` | 推翻“fork 种子为空” |
| `ffd63e9` | 撤下用户已删除的团队/已查看块 |
| `068665f` | 多帧 zstd 日志改走平台读路径 |
| `e353877` | 确认绑定已审阅草稿版本 |
| `0a0b9ee` | 统计卡位置与 Tailwind 任意值 |
| `5cb4c8b` | 底栏 flex 与浅色对比度 |
| `445f2f1` | 重写为普通零历史承载会话 |
| `27864bc` | CI/发布产物硬化 |
| `0a6065f` | 冷读有界重试 |
| `a4b4442` | 上下文体检 V1 |

### C. 发布分支提交（dev 已包含；0.1.0 worktree 的 HEAD 不含）

| 提交 | 版本线 | 主题 |
|---|---|---|
| `7919ace` | `release/0.1.1` | DSH 0.2.2-rc.1 兼容、当前模型/预设、异步投影、工具结果历史、发布顺序 |
| `a0ae601` | `release/0.1.2` | DSH 0.2.2-rc.4 验证基线 |
| `187412e` | `release/0.1.3` | DSH 0.2.2-rc.5 验证基线 |
| `261eb33` | `release/0.2.0` | 首尾锚点（功能新增） |
| `8713730` | `release/0.3.0` | 每轮运行时规则锚点（功能新增） |

### D. dev 工作线提交（0.2–0.10）

| 提交 | 主题 |
|---|---|
| `6073e74` | 0.8.3：DSH 0.2.3-alpha.2 的 system message 计价与 stateVersion |
| `84dd3db` | 0.8.4：非安全上下文不依赖 crypto.randomUUID |
| `5db7ce9` | 0.9.3：锚定对话框只保留一个滚动体 |
| `6097f8a` | 0.9.4：review 与用户批准分离 |
| `a0cdf68` | 0.9.5：observe 模式评估与 head/tail 锚点 |
| `5a9b23c` | 0.10.0：隔离 worktree 不自动合回，如实说明 |
| `7404c2d` | 0.10.0：会话未加载时督导卡不消失 |
| `d3dfb27` | 0.10.0：评估器 outage 是第三态，不是失败 |
| `d127f78` | 0.10.0：后续任务的声明文件不算越界 |
| `52b7283` | 0.10.0：拒绝只有 shell 才懂的 probe 参数 |
| `a4d6676` | 0.10.0：长跑轮次预算、空转收敛与 host goal 对齐 |

## 大文件拆分候选登记（本批只登记，不拆业务代码）

> 与 §2 的缺陷台账分开：这里记的是**已知会失控、但本批明确不处理**的结构性候选。登记即承诺后续独立批处理，不等于已经拆完，也不等于当前可读性合格。

| 候选 | 当前规模 | 拆分顺序 | 排期 | 判据 |
|---|---|---|---|---|
| `src/host/redline-channel.ts` | ~~4667 行~~ → **178 行**（见下「v4.4 完成登记」） | 先抽 SSOT 领域真相层 → 再按入口拆薄路由 → 拆分批零行为变化 | **已按 v4.4 拆分完成**（T1–T6） | 拆分前先补行为格/矩阵断言；拆分批内零行为变化（本批按此执行：`tests/` 零改动） |
| `src/host/goal-supervisor/attach.ts` | ~2366 行 | 先抽 L1/L2 公共路径与钩子注册 → 再按 L1 / L2 / 冷启动拆子模块 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/goal-supervisor/loop.ts` | ~2320 行 | 先抽探针/指纹/候选证据与镜像辅助层 → 再保留薄主循环 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/goal-supervisor/evaluator.ts` | ~2015 行 | 先抽只读工具集（`rg`/Node 扫描）与 payload 裁剪阶梯 → 复用 `judge-runtime.ts` 单一流式内核 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/goal-supervisor/git.ts` | ~1899 行 | 先统一单一 git runner → 按只读探测 / diff-scope / 临时索引提交 / 回退与 worktree 拆分 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/fold.ts` | ~1647 行 | 先抽 per-event reducer 辅助与视图组装器 → 保留薄状态机 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/goal-supervisor/side-eval.ts` | ~1578 行 | 先拆 `LiveActivityWindow` 与规则层 → 再拆异步 `SideEvalController` 与提示词解析 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/client/components/contextView.tsx` | ~1915 行 | 先抽完成合并区与工作树选项为独立组件 → 再拆上下文视图主体 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |
| `src/host/redline-preflight-ops.ts` | **1522 行**（T5 后；v4.4 拆分时为 1118，见下「v4.4 完成登记」） | 先抽探针/scope/验收静态体检的纯函数层 → 再按 `guard.preflight` 路由拆薄 | 待单独排期（零行为变化批） | 拆分批内 `tests/` 零改动且全量门禁绿 |

> 2026-12-04 复核：`redline-preflight-ops.ts` 在 T5（preflight 静态防呆）后为 1522 行，重新超过 1500 行阈值，故重新登记为拆分候选。本批只登记、不拆分、不改行为；v4.4 的 1118 行是拆分当时的历史规模，不代表当前状态。

> 2026-12-08 复核（`wc -l` 实测 `src/` 全量）：本表已与事实不符，以本条为准。
>
> - **重新超阈值**：`src/host/redline-channel.ts` 在 v4.4 拆分完成时为 178 行，现为 **1552 行**，重新成为拆分候选；表里「已按 v4.4 拆分完成」只说明那次拆分曾完成，不说明当前规模。
> - **规模变化**：`goal-supervisor/evaluator.ts` ~2015 → **1329**（已低于阈值）；`goal-supervisor/attach.ts` ~2366 → **2263**；`goal-supervisor/loop.ts` ~2320 → **1954**；`goal-supervisor/git.ts` ~1899 → **2082**；`redline-preflight-ops.ts` 1522 → **1654**；`client/components/contextView.tsx` ~1915 → **2004**；`host/fold.ts` 1647 未变。
> - **已不存在**：`goal-supervisor/side-eval.ts` 在当前树中没有这个文件，该行随文件一并失效。
> - **漏登记**：`src/client/components/childCard.tsx` 现为 **2676 行**，是当前最大文件，却从未登记；现补登记为拆分候选。
>
> 本条只登记、不拆分、不改行为；按 `AGENTS.md` 防偏移规程第 6 条，判定用 `wc -l`，不看文件角色。

- **目标**：`src/host/redline-channel.ts`（拆分前 4667 行；v4.4 拆分后 178 行，见下「v4.4 完成登记」）。它已经超过 `AGENTS.md` 开发者防偏移规程里的「业务编排文件 >1500 行登记拆分阈值」，且是当前最大的单文件编排面。
- **顺序不可交换**：① 先抽 SSOT 领域真相层——把领域事实与真相源收进独立一层，编排文件只依赖它；② 再按入口拆薄路由——`redline-channel.ts` 收缩为注册与转发；③ 拆分批零行为变化——不接受顺手行为修正、顺手重命名、顺手补功能。
- **排期**：~~排入下一独立批~~ → **已按 v4.4 拆分完成**（见下「v4.4 完成登记」）。登记当时本批（`feat/anti-drift-skills`：防偏移双 Skill、AST 符号索引、治理条款）**只登记，禁止动该文件**。2026-12-01 的矩阵验收与超限诊断补丁改动了该文件的 import 与两处校验路径（4660 → 4667 行），拆分排期不变。
- **判据**：进入拆分批前，先为该文件的行为补行为格与矩阵断言（口径同 `docs/24` §8「本表即验收口径」）；若拆分批内需要改测试期望值才能变绿，说明已经引入行为变化，必须停下重拆。 —— v4.4 按此判据执行：`tests/` 零改动、全量门禁 exit 0，未改任何测试期望值。
- **为什么不与本批合并做**：拆分是高风险结构改动，必须独占一批、单独复核 diff 与门禁；与 Skill 文案、治理条款混在同一批会让「零行为变化」无法用单一基线证明。

### v4.4 完成登记（2026-12-01，`redline-channel` 拆分 T1–T6）

登记即销号。本轮把 4667 行拆成 **1 个共享领域层 + 5 个 op 子模块**（严格单向 DAG：op 模块只依赖 `redline-domain.ts` 与外部/shared 模块，零互相 import、零回指主文件），主文件只剩对外 re-export、`OPS` 组装、`reply` / `dispatch` 与 `watchRedlineChannel`。

| 文件 | 行数 | 职责 |
|---|---|---|
| `src/host/redline-channel.ts` | 178 | re-export + `OPS` 组装 + `reply` / `dispatch` / `watchRedlineChannel` |
| `src/host/redline-domain.ts` | 766 | 共享领域与公共基础设施（T1） |
| `src/host/redline-draft-ops.ts` | 192 | 草稿族 op（T2） |
| `src/host/redline-anchor-ops.ts` | 538 | 锚定族 op（T2） |
| `src/host/redline-carrier-ops.ts` | 982 | 子会话 / 载体族 op（T3） |
| `src/host/redline-guard-ops.ts` | 1149 | 督导生命周期与合并族 op（T4） |
| `src/host/redline-preflight-ops.ts` | 1118 | 预检族 op（T5） |

- **零行为变化的三项证据口径**：① 对外导出仍是拆分前的 8 个名字（`RedlineOpContext`、`RedlineOpHandler`、`PREFLIGHT_SLOW_ROUTE_MS`、`PREFLIGHT_PING_TOTAL_MS`、`PreflightLevel`、`PreflightCheck`、`PreflightReport`、`watchRedlineChannel`），原名原签名，由原定义或显式 re-export 保留；② `OPS` 25 个字面键 + `DIAGNOSTIC_OPS` 3 键 = 28 个有效键，键→处理函数绑定逐条与拆分前相同；③ `tests/` 零改动即全绿（`AGENTS.md` Required verification 全表 exit 0）。
- **本批未手动 commit / push / tag**：改动只落在本 run 的 guard worktree 分支，未发布、未重启生产 `dsh web`、未改 profile。
- **合并补记（2026-12-02）**：该分支（`80d81d7`）已由用户以 `1c234d8` 本地合入 `dev`，未推送。运行中暴露的 5 处督导缺陷见 §2.13（DEV-46–DEV-50）。

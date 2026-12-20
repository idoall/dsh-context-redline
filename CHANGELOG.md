# 更新日志 / Changelog

## [未发布 / Unreleased] — v4.0 自主长线护航升级 + v4.1 DSH 工作树与合并确认

> 状态（2026-12-08 复核）：**已提交在本地 `dev`，未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**；本节下方各批注里写的「本轮未提交」是那批当时的记录。`package.json` 版本仍是 `0.10.0`。v4.0 的本地自动化门禁与逐卡证据以 [docs/22 第 7 节](<docs/archive/22-autonomous-guard-upgrade-execution.md>) 为准，v4.1 的证据以 [docs/24 第 7 节](<docs/archive/24-dsh-worktree-and-merge-execution.md>) 为准；生产 `dsh web` 重启与人工视觉/真机验收**尚未执行**，不得写成已通过。

### 严格模式改系统判定（本批）

> 判定表、行为格与变异证据见 [docs/26 第十七节](<docs/26-action-card-first.md>)。本批**未提交、未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**。

- **卡片撤掉「严格模式」勾选框**：人判断不了「什么时候该开严格模式」，同一个框在两种卡上意义相反——勾重了主会话连 `pwd` 都跑不了，勾轻了越界写入要到任务执行时才炸。现在判定交给宿主：含 `carryIn` 引入声明、任务数 ≥ 2、或用隔离工作树 → `enforce`；单任务且无引入、不用工作树 → `warn-only`。
- **一处规则、两个消费者**：判定只有 `shared/redline-strict-mode` 的 `strictModeDecisionOf` 一份；宿主据此下发 `guard.prepare` 的 `enforcement`，卡片据同一函数只读显示「本次运行：严格模式（系统判定：多任务）」。模式仍然不静默启动，人看得见将要发生什么。
- **旧输入不再有决定权**：`payload.strict` 与 `recommendations.wantStrict` 都不再被读取。前者留在 schema 里只为让重启前已加载在浏览器里的旧卡片能点下去（`true` 也换不来 enforce），后者留在 schema 里只为让历史卡片仍能渲染；新客户端点击不再发送 `strict`。
- **技能不再建议严格模式**：交接技能的决策表由 7 行减到 6 行（严格模式不是可选项，没有「建议勾选」这回事），Action Card 的 `recommendations` 示例去掉 `wantStrict`。
- **同步改写硬约束与文档**：`AGENTS.md` 的产品契约、`README.md` / `README.zh.md` 的卡片与「已知限制」、`docs/12-user-guide.md` 的决策表行数一并改成「由系统按卡片形状判定」。
- **证据**：新增 `tests/channel/strict-mode-decision.spec.ts`（S1–S6）；`redline-action-card-schema.spec.ts` 增 S6b 并把计划用例改成「形状决定」；`redline-action-card-host.spec.ts` H5/H6 改成「载荷既不能加严也不能放松」；`handoff-action-card.spec.tsx` C2 改为断言无勾选框、只读结论随工作树勾选实时变化、点击载荷不含 `strict`。四个变异（判定恒假 / 宿主不读 / 卡片写死 / 载荷重新必填）各自让对应用例变红。
- **已知边界**：确认框（旧面板）自己那个严格模式勾选仍然有效，本阶段不动面板 UI；面板退役时 `guard.prepare` 成为唯一判定点。
### 卡片 JSON 先验再贴（本批）

> 判定表、SSOT 与变异证据见 [docs/26 第十八节](<docs/26-action-card-first.md>)。本批**未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**。

- **`guard-card-lint --json-card <file>`**：只验一张已经写好的 `action-card` JSON —— 语法（行列 + 附近内容）与完整 `supervisedHandoffCardSchema`（含计划级冲突、写域、引入形状）一次过。退出码仍是契约：0 通过 / 1 有问题 / 2 调用不对；与 `--card`、`--tasks`、`--probes` 互斥。
- **为什么需要**：宿主 `dsh-action-cards` 的 `parsedJson` 解析失败返回 `undefined`、`cardFieldsOf` 直接跳过非法块，**不报错、不回灌模型**。2026-12-09 有一个会话把同一张卡连写两次，两次都少一个 `}`，卡片就这样静默消失。这条模式让「先验再贴」成为命令而不是劝告。
- **技能同步收紧**：交接技能在「附 Action Card」与「出卡前自检」两处都写明——先把 JSON 落盘、跑 `--json-card`、退出码 0 才贴，并写明宿主对非法 JSON 静默丢弃。
- **证据**：`guard-card-lint.spec.ts` 新增 5 例（合法 / 围栏 / 少括号 / schema 不符 / 与 `--card` 互斥），`handoff-skill.spec.ts` 新增 1 例断言技能必须给出完整命令与「静默丢弃」。三个变异各自变红：M63 跳过 schema、M64 不报行列、M65 技能去掉命令。
- **一处诚实记录**：M65 第一次没变红——断言写成了 `includes('--json-card')`，变异成 `--json-cardX` 仍然包含该子串；改成断言完整命令形态后才变红。能通过变异的断言是装饰。
### carryIn 预检八方向复跑脚本（本批）

> 本批**未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**。

- **新增 `scripts/verify-carryin.sh`**：在临时 git 仓（`main` + `release` 两个分支）里复跑八个方向 —— 新增落点绿并标「发车后由 T1 引入」、落点在基线且内容不同红、基线同内容绿、同落点异源红、`--base release` 才红而不带时绿、基线拼写不同时红并点名真实拼写、非 git 目录退回磁盘比对判红、来源不存在红。断言退出码与关键文案，任何一条不符即退出 1；`lib/cli/guard-card-lint.js` 缺失时直接提示先 `pnpm run build`。
- **为什么需要它**：carryIn 的判定分散在四个入口，单测守得住函数，守不住「真实仓库 + 真实 git 基线」上的结论；2026-12-09 那次 752 MB 白建检出就是「预检全绿、发车才炸」。脚本第一次运行就抓出夹具把「异内容」写成了「同内容」的错（b、g 两条假绿）。

### 督导全流程交接 7 项缺陷修复（本批）

> 需求判定表与逐格正反例见 [evidence/handoff-handover/requirement-table.md](<evidence/handoff-handover/requirement-table.md>)。本批**已提交在本地 `dev`，未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**。

- **发车卡补齐权限开关**：Action Card 增加「开启 danger-full-access 权限」复选框（**默认勾选**，整行文字可点），payload 新增必填布尔 `dangerFullAccess`，勾选时与旧确认框同一个常量（`shared/redline-permission.ts`）透传 `anchor.start` 的 `permissionPreset`，取消勾选时不传；只读预检在「台账在工作区外 + 未勾选」时给出黄色 `permission.ledger` 行，不再用全绿报告掩盖主会话写不进台账这件事。中英文文案同步，无孤儿键。
- **主会话写台账与沙盒权限对齐**：`checkTool` 在常开路径（不再只在 enforce 内）判断：`plugin-data` 台账 + 会话没有 `danger-full-access` 时直接拒绝并说明原因，不再放行后让 DSH 权限确认把回合卡死；权限服务缺失（纯测试组合）仍然放行，`unknown` 不当成 `restricted`。
- **扩域死锁**：主会话写完 `requests/*.json`（`tool/call` + `tool/result` 确定性钩子，含 PTC `subCallId`）立即跑 `processScopeRequests` 并把批准结果写回 `tasks.json`、记 `scope.approved`、注入一条人话通知——**不再等子会话退出**（`auditTurn` 在子会话存活时本来就会被跳过）。
- **子会话护栏不再被 1 秒旧快照误拦**：新增 `goal-supervisor/live-ledger.ts`，台账写入（`GuardStore.update/mutate/refreshRendered`）带发布序号；子会话护栏同步采纳新状态，批准后下一次工具调用即放行，异步刷新只用于跨进程。
- **`activeSubagents` 不再泄漏**：改为 `name → childId`，正常完成/失败/取消/异常文案都清；`subagent-settled` 的 `senderSessionId`、`agent/disposed`（父会话匹配）与宿主注册表交叉核对三重兜底，死掉的子会话不能永久跳过 `auditTurn`。
- **扩域协议可读**：`parseScopeRequest` 返回明确原因（缺字段/非法 JSON/路径越界/任务不匹配），最小合法样例与校验共用同一份常量；读不懂的申请文件记进 `state.jsonl` 并注入给主会话，不再静默丢弃。子会话护栏的破坏性 git 拦截不再误杀 heredoc 正文里的文档文字，`next-env.d.ts` / `*.tsbuildinfo` / `.next/` 这类生成物的 `git checkout --` 还原放行。
- **证据路径单一真相源 + 说人话**：导航消息的证据目录改为从任务自己的验收声明派生（与验收器共用 `acceptancePathsOf`），没有点名文件时明说「不需要额外造证据」；主会话 / 子会话的提示与所有拒绝文案改成直白人话（主会话只规划、分派、审查、写笔记、提扩域；子会话只在允许路径内改代码、跑验证、复用同一个本地服务端口；扩域先报具体路径），每条拦截都回答「过没过 / 差哪一项 / 下一步唯一动作」。
- **发车卡预检反馈不再被展开内容顶出屏幕**：错误 / 过期提示 / 通过提示 / 逐条检查 / 红线说明整块从卡片顶部移到「预检并创建」按钮正上方（展开态尤其明显），新结果到达时对清单 `scrollIntoView({ block: 'nearest' })`；只有人为点击「仅预检 / 预检并创建」才滚，挂载时的静默预检不抢滚动条。用例：DOM 顺序（展开内容之后、操作行之前）+ 滚动只发生在人为点击。
- **交接技能新增「首条任务只能写锚定会话自己干得了的事」**：明写锚定会话没有界面、点不了按钮，把「点『仅预检』按钮」这类写法列为坏例子（本仓库真实事故），要求 UI 行为只进验收标准；并给出校验问句。用例断言该章节与坏/好例子必须在技能文本里。
- **证据**：新增 `tests/channel/handoff-handover.spec.ts`（R2–R6 共 20 例，跨 `attachSupervisor` / `GuardStore` / `processScopeRequests` / `installSubagentGuard` 真实联动）；`redline-action-card-host.spec.ts` 增加 R1 权限透传与预检行；`guard-preflight.spec.ts` 增加 `permission.ledger`；`handoff-action-card.spec.tsx` / `child-card.spec.ts` 断言两侧共用同一常量。四门禁 lane 2253 例、全量 3578 例全绿。

### 复审 R1 修复（本批 · 4 P1 + 4 P2，`visual.ts` 未改）

> 需求判定表、逐格正反例与变异证据见 [evidence/handoff-handover/requirement-table.md](<evidence/handoff-handover/requirement-table.md>) 的「R1 复审修复」一节。本批同样**已提交在本地 `dev`，未 push、未打 tag、未发布、未安装，也未重启生产 `dsh web`**。

- **P1-1 申请文件三态（`scope.ts` / `attach.ts`）**：扫描 `requests/*.json` 改为「待审批 / 跳过 / 非法」三态。已有结论的（`approved` / `rejected`，包括自动适配审计写的 `approved`）与属于本次 run 其他合法任务的申请静默跳过，不再把刚批准的申请立刻报成「没读懂」并注入主会话；只有坏 JSON、缺字段、未知 `status`、未知 `taskId`、非法路径才上报。
- **P1-2 子会话护栏盘读竞态（`subagent-guard.ts`）**：`refreshSoon` 在盘读落地时先校验发布序号——读盘期间同进程已有新发布就直接放弃这次可能陈旧的读；只有序号未变且跨进程确实更新时才覆盖，同毫秒的相等 `updatedAt` 不再把新 scope 覆盖回旧快照（那会让 `adoptedSeq` 领先而永久拒绝新路径）。
- **P1-3 `send_message` 续跑丢 `childId`（`attach.ts`）**：新增 `knownChildIds`（`subagent/catalog` 记录 `name → childId`，有界），续跑时用 `activeSubagents.get(name) ?? knownChildIds.get(name)` 恢复，`subagent-settled.senderSessionId`、`agent/disposed`、注册表交叉核对三条兜底清理对续跑子会话重新生效。
- **P1-4 heredoc 正文不再无条件跳过（`subagent-guard.ts`）**：只有「分隔符显式加引号（`<<'EOF'` / `<<"EOF"` / `<<\EOF`）」且「打开它的命令不是 shell/解释器入口（`sh`/`bash`/`zsh`/`dash`/`ksh`/`fish`/`eval`/`python`/`node` 等）」时才当数据跳过；`sh <<'EOF'`、`bash <<EOF`、`cat > x <<EOF` + `$(git push)` 里的 git 写命令重新被 `SUBAGENT_DENIAL_GIT` 拦下。
- **P2-1 转人工审批要告知主会话（`attach.ts`）**：`outcome.pending` 收集后注入一条「已转人工审批」通知（任务、路径、原因、等待人工确认），同一条申请只提醒一次（`takeUnreportedPending` 去重，理由变化才算新消息）。
- **P2-2 `permission.ledger` 纳入可修清单（`childCard.tsx`）**：`PREFLIGHT_FIXABLE` 加入 `permission.ledger`，`applyPreflightFix` 那一支从死代码变成可点按钮；三处权限字面量统一改用 `DANGER_FULL_ACCESS` 常量。
- **P2-3 根目录证据不再误报（`anchor.ts` / `loop.ts`）**：验收点名仓库根目录文件（`REPORT.md`，无 `/`）时，导航写「仓库根目录（REPORT.md）」而不是「验收没有点名任何文件」；分词规则收敛成 `acceptanceTokensOf` 一份（审计口径 `acceptancePathsOf` 行为不变），根目录文件名规则收窄到「扩展名以字母开头且至少两位」，`e.g`、`v0.10.0` 不会被误认成文件。
- **P2-4 边界防御（`attach.ts`）**：`sessionPermissionOf(ctx, session)` 在 `session` 缺失时返回 `'unknown'`（不再折成 `'restricted'`）；`isScopeRequestWrite` 与 `checkTool` 的工作区外台账权限检查改用 `declaredWritePaths`，`apply_patch` 既不能再绕过台账权限，也能被识别成扩域申请；`detach()` 调 `forgetLedgerState(root)` 清掉本进程的台账快照。
- **证据**：新增正反例 24 例（`goal-supervisor-scope.spec.ts` 3 例、`handoff-handover.spec.ts` R7/R8/R9/R10/R11 共 13 例、`goal-supervisor-subagent.spec.ts` 竞态 3 例、`goal-supervisor-anchor.spec.ts` 4 例、`child-card.spec.ts` 1 例），逐条做过「改坏实现就变红」的变异实测；四门禁 lane 2277 例全绿。

### 门禁收口：退役 M5 回放死门禁（本批）

- **`scripts/replay-guard.mjs` 与 `release-check` 的 `replay-guard` 步骤一并删除**：它回放的是
  旁路评估的证据/候选/判官管道（`docs/21` U09），而该管道已在 `7993ad4` 的 v2 减法重构中删除，
  夹具 `tests/fixtures/guard-replay/`、对应 spec 与 `EVAL_INITIAL_PAYLOAD_BUDGET` 同时消失，
  门禁此后只会报「缺失夹具入口」。守护「证据不被静默丢弃」的不变量现由确定性验收承担
  （验收点名文件必须存在且非空 + `git status` 全量对账），`docs/17 §9「已删除的机制」` 已登记。
  删除后 `node scripts/release-check.mjs` 由 14/15 变为 **14/14 全绿**。

### 兼容性 · DSH 0.2.3-alpha.4（本批）

- **验证基线提升到 DSH `0.2.3-alpha.4`**：`engines.dsh`、直接 `@deepseek-ai/dsh-*` 对等依赖下限、`BASELINE_DSH_VERSION` 与开发依赖同步到该版本；README、PRODUCT 与 0.10.0 发布说明的兼容性声明同步更新。alpha.2/alpha.3 视为低于基线，运行时走既有 fallback 单元而不是加载不兼容契约。
- **alpha.4 Session 数据层拆分没有改生产路径**：插件仍通过 `ctx.agents.create/resume`、`ctx.sessions.flush` 与 `sessionQuery` 工作；`SessionStore.create`、默认导出与 `foldSurface` 的移除只影响测试夹具。新增 `tests/helpers/session-store.ts`，用官方 `checkSessionLog → ArraySessionData → prepare/enter/announce` 路径恢复测试所需的 `ctx.sessions.create()` 形状；`tests/spike/carrier-seed.spec.ts` 同步迁到 `Session.fromData`。
- **客户端 primitives 改走 `./client` 子路径**：alpha.4 的包根在 Node 中是空 Host 入口，`ui-primitives` 的 `./client` 才是浏览器模块；源码与 tsdown 平台外置表同步改为 `@deepseek-ai/dsh-client-ui-primitives/client`。Vitest 把两种拼写都别名到该包的 `src/client/index.ts`（浏览器 dist 依赖 `window.__ModuleLoader__`，Node 测试环境没有），避免测试把 Host 空入口当成组件表。
- **React 19 客户端运行时对齐**：开发依赖与类型升到 React `19.3.1` / `@types/react` `19.3.3`，对等依赖接受 `^18.3.1 || ^19.0.0`；类型检查、构建与全部 jsdom 用例在 React 19 下通过。

### PTC（Code Mode）督导支持（本批）

> 需求判定表与三重防线说明见 [docs/17 §26](<docs/archive/17-goal-supervisor-design-history.md>)。本批仍**未提交推送、未打 tag、未发布**，也**没有**重启生产 `dsh web`。

- **不再把 PTC 会话降级成 `standard`**：`anchor.plan` / `anchor.start` 与 L2 `carrier.plan` / `carrier.start` 保留源会话预设，`presetFrom` 不再出现；宿主没有 `standard` 预设也照常发车。预设不可读仍在解析阶段 fail-closed。
- **外层 `run_code` 放行、嵌套 `tools.*` 逐个守卫**：`checkTool` 依据 `agent.session.header.agentPreset` 与 `exec.parent` 区分外层程序与嵌套子调用；严格模式下只放行入口，程序内的 `bash` / `terminal_*` / `apply_patch` / 越界 `write` / `update_goal(complete)` 仍按原规则拒绝。非 PTC 会话直接调用 `run_code` 保持原拦截。
- **程序正文的破坏性 git 拦截**：只有具备执行入口的程序才扫描，字符串字面量按源码顺序拼成命令行后判定 `commit` / `push` / `tag` / `reset --hard` 等写历史命令（`warn-only` 与 `enforce` 都拦）；`enforce` 的最终裁决仍是回合末 git diff scope 强检查，文档如实标注 `node:fs` 直写这一已知边界。
- **PTC 遥测接入**：`tool/ptc-dispatch-start` / `tool/ptc-dispatch` 按 `subCallId` 折叠进 Side-Eval（编辑、验证、截断读、子会话、连续报错），成功/失败 `send_message` 也走同一关联；嵌套调用不重复增加步数。`tool/call` 的 JSON 文本参数统一解析，`apply_patch` 计入写入并按补丁正文的每个文件记账。
- **证据**：`tests/channel/supervised-preset.spec.ts`、`tests/channel/ptc-supervisor-guard.spec.ts`、`tests/channel/ptc-telemetry.spec.ts`；三处变异（关闭 PTC 守卫分支、移除事件折叠、移除 `apply_patch`）均实测变红后恢复全绿。

#### 复审修复（Gemini 4 Neon / high，第 1 轮）

> 全部按 TDD 修复并复跑门禁；需求判定表 R1–R11 口径未变，明细见 [docs/17 §26.5](<docs/archive/17-goal-supervisor-design-history.md>)。

- **P1 验证双计**：`run_code` 移出 `VERIFICATION_TOOLS`——外层程序正文不是命令，验证只由真正执行的 `bash` / `shell`（含嵌套 dispatch）记录；只读 `tests/*.spec.ts` 或描述里出现 `test` 不再误记。
- **P1 破坏性 git 漏拦/误拦**：新增 `destructiveGitProgramDenial()`，先判断程序是否具备执行入口（模块名或调用形态），再把字符串字面量拼成命令行判定；`execFileSync('git', ['commit', …])` 等 Node 数组写法被覆盖，纯 `tools.write` 写文档不再误拦。
- **P2 连续报错被吞**：程序内嵌套失败不再被 `run_code` 的成功结果清零，直到出现干净的运行结果。
- **P2 类型与 SSOT**：`SupervisorAgentFace` 正式声明 `session`（`id` / `header.cwd` / `header.agentPreset`）；`apply_patch` 路径解析抽到 `write-paths.ts`，守卫与 Side-Eval 共用。
- **P2 截断流兜底**：缺失 `ptc-dispatch-start` 的 `send_message` settled 事件仍能恢复后台子会话。
- **P2 子会话一致性（第二轮复审）**：子会话护栏的 `run_code` 也改走 `destructiveGitProgramDenial()`，与主会话同一套执行入口判定；Node 数组写法不再漏拦，纯文档写入不再误拦。
- **P2/P3 客户端与测试**：删除 `presetFrom` 死分支与「固定标准模式」文案（改为「沿用当前会话预设」），单测不再用 `\n` 字面量代替换行。

### 阶段 1 · 督导控制面止血降噪（本批）

> 复审修复（Gemini 4 Neon / high 对第 1 轮的 P1/P2/P3）：完成声明门禁补齐“模板原样未改”路径（D2b），`declarationWritten` 收敛到 `declarationState === 'real'`；side-eval 增加在途完工竞态检查、回滚后 `runPhase` 复位与非 `user` source 过滤；里程碑 `insufficient` 独立 severity，英文红线词不被 process 标签洗白；lib 提醒落台账/事件并在刷新后保留，目标检出自身命中同样提醒。对应测试：D2b、S5/S6/S7、M6/M7、L1b/④c。

> 需求判定表与逐格正反例见 [docs/17 §23](<docs/archive/17-goal-supervisor-design-history.md>)。本轮只做行为收口，不重启生产 `dsh web`。

- **完成声明有效性 0ms 前置门禁**：`notesSnapshot()` 返回 `declarationState`（`none` / `template` / `blocked` / `real`），模板标记只在 `evidence.ts` 定义一次，`create.ts` 与 `attach.ts` 共用。`auditTask` 在跑任何探针/评估前读取它：最新声明仍是模板占位、或被其后的 `## 阻塞` 压住且没有更新的真实声明时，任务保持 `IN_PROGRESS`，不提交、不打 tag，落 `declaration.invalid` 事件，锚点显示「声明未就绪」并要求补写正式声明；更晚的真实声明以最后一段为准。这也避免「半残 notes.md 进 DONE 后被里程碑炸车」。
- **Side-Eval 硬刹车与 Watchdog 降级**：`completed` 谓词同时看 `tasks.json.status` 与 `run.json.phase`，完工后不调模型、不注入、不写 nudge；新的显式用户消息（排除督导自己的 `<supervisor_nudge>` / `<supervisor_round_override>` 注入）在出现异常前不被反向提醒；`enforce` 模式下只有连续错误达到阈值、`spinning` 或卡片外写入才允许异步判词提醒，不再因主会话 `file_edits` / `verifications` 为空或正常规划步数而打扰。
- **里程碑默认软审阅**：审阅者/裁决者输出新增 `defects: [{kind: 'functional' | 'process', detail}]`。`blockingOf()` 只在「判 fail + 必选探针未全部通过 + 缺陷为空或含 functional/红线」时阻断；探针全绿且缺陷全为 process 时落 `review/round-<n>.md`、事件记 `severity: 'advisory'`，不写 `run.blocked`、不锁后续任务与完工合并。旧的字符串缺陷按 functional 保守处理。
- **完工合并后 `lib/` 防滞后提醒**：`applyRunMerge` 成功返回时只读检查目标仓库 `package.json` 的 build 脚本是否含 `tsdown` 且存在 `lib/`，命中则结果带 `libRebuildRequired: true`；RPC 与客户端透传，合并成功徽标下方中英文提示「合并仅更新源码，请先在主仓执行 `pnpm exec tsdown` 重建 `lib/`，再重启生产 `dsh web`」。合并模块仍然只做本地 `--no-ff` / `merge-tree` / `commit-tree` / `update-ref`，绝不自动构建或重启。

### 阶段 2 · 机器牙齿化与脚本化 Skill（本批）

> 需求判定表、正反例与变异证据见 [docs/17 §24](<docs/archive/17-goal-supervisor-design-history.md>)。本批仍**未提交、未 push、未打 tag、未发布**，也**没有**重启生产 `dsh web`；生产人工视觉/真机验收尚未执行，不得写成已通过。

- **新增三个只读快检脚本（`--json`，退出码 0 通过 / 1 发现问题 / 2 用法错误，零写入）**：`scripts/guard-card-lint.mjs` 机械校验任务表 4 列、scope 必填/互斥/无顶层通配、探针无 shell 且 `node`/`pnpm` 目标存在、字段字符预算与禁用词、产品场景矩阵四类齐全；`scripts/guard-claim-check.mjs --run-dir <dir> --task <ID>` 校验真实「## 完成声明」、按轮评审非空、`git status` 只改 scope、>1500 行文件已在 `docs/18` 登记拆分；`scripts/doc-drift-scan.mjs` 扫描失效相对链接、未闭环 `TODO` / `TBD` 占位与 `docs/23` 对 `docs/24` 的 handoff 预算漂移。三者各有独立 vitest 单测，含正例、反例、非法入参与零写入验证。
- **新增可选「产品场景验收矩阵」（gates）**：`GuardTask.gates?` / `GuardState.gates?` 每条含 `id / scenario / probe（或声明用 command） / required`，写台账前统一归一化为已确认探针 id 并拒绝重复 id、未知探针、歧义绑定与空场景。`TASKS.md` 与督导状态摘要输出「门禁矩阵：x/y 通过，距目标差距 n」并点名未通过 ID；`unknown` / `unresolved` 绝不算通过，可选门禁失败不增加差距；未声明该字段的老台账不新增行、不新增摘要键，100% 向后兼容。
- **交接技能脚本化瘦身**：`context-redline-handoff` 正文重排为 3035 字符（本阶段目标 ≤3200；治理预算仍是单一 4200 字符，未放宽）。「出卡前自检」改为先跑 `guard-card-lint`（退出码非 0 不出卡、按 `--json` 逐条修），并新增正常 / 异常 / 兼容 / 交互组合四类产品场景矩阵模板。
- **执行期技能升级到 M1–M10**：新增 M10，要求每轮结束、宣布完成前先跑 `guard-claim-check` 与 `doc-drift-scan`（退出码 0 才谈完成），主会话每轮固定输出 4 行仪表盘：本轮完成 / 距目标差距（用门禁矩阵量化，未声明写「无矩阵」）/ 当前卡点 / 关键证据路径。
- **文档 SSOT 收敛**：`scripts/check-docs.mjs` 导出 `REQUIRED_DOCS` 并只在直接执行时跑 CLI，`doc-drift-scan.mjs` 直接复用该清单；卡片字段预算从 `docs/13`、handoff 预算从 `docs/23` 读取，不新增数字副本。
- **复审修复（P1–P3，2026-12-04）**：`guard-card-lint` 对缺任务表/探针/四字段、重复任务 ID、悬空探针、场景矩阵中不可执行或含 shell 的命令一律红灯，并识别 `pnpm --dir … exec`；`guard-claim-check` 按 `baselineDirty` 豁免任务启动前已脏的文件、把重命名的新旧两端都计入 scope、并对该任务未通过的必选 `gates` 报 `gate.unmet`；`doc-drift-scan` 用保留换行的遮罩修正占位行号；`redline-guard-ops` 删除第二套 gates 形状校验，把带门禁名的具体错误原样返回；`execution-skill` 元数据同步为 M1–M10。

### 阶段 3 · 长跑架构升级：高缓存命中、低摩擦微调、无痛换气（本批）

> 需求判定表、正反例与变异证据见 [docs/17 §25](<docs/archive/17-goal-supervisor-design-history.md>)。本批仍**未提交、未 push、未打 tag、未发布**，也**没有**重启生产 `dsh web`；生产人工视觉/真机验收尚未执行，不得写成已通过。

- **锚点前缀与动态尾部分离（保 Prompt Cache）**：`renderAnchorParts()` 把状态块切成冻结前缀（目标 / 验收 / 纪律 / 硬规则 / 停止条件）与动态尾部（当前任务 / scope / 进度 / 阻塞 / 上次评估 / 空转与声明提示）。前缀使用独立的 1700 B 预算，字段配额固定且不随尾部长度重分配；任务 T1 → T2 切换时前缀逐字节不变，只有尾部变化。`attachSupervisor` 在挂载时钉住前缀字节，只有运行收口或回退重开才重算，因此台账被外部手改也不会悄悄破坏缓存前缀。
- **`enforce` 下 tests/ 既有单测的窄口径自动放行**：越界集合**全部**是 `baseCommit` 中已存在的 `tests/**/*.spec.ts(x)`、探针全过、不落在其他任务 scope、且本任务自动放行未满 3 次时，插件写 `requests/scope-auto-<taskId>-<n>.json`（`status: approved`、`decidedBy: auto`）并追加 `scope.auto_approved` 事件，不再把任务置为 BLOCKED；检查点提交同时包含业务文件与测试文件；子会话工具层对同一窄口径（仍存在、非软链、非他人 scope）同步放行，真实运行里 worker 才改得到该文件。任何 `src/`、配置、文档、软链、`tests/../…` 或新建/删除测试文件越界仍 100% 硬阻断，原因保持 `scope 外改动`。
- **主会话无痛换气（`guard.breathe`）**：从督导卡两次点击发起，用同一个 `runId`、同一工作树、同一份台账开一个零历史新指挥会话；新会话首条消息是冷启三步指针，`run.json.sessionId` 切到新会话，旧会话的 Attachment 被释放、宿主 goal 被 pause。不调用 `prepareGuardRun`、不请求新 worktree，已 DONE 任务与检查点原样保留；目标会话 id 由 `runId + 旧 sessionId` 确定性派生，双击 / 重试幂等。换气继承旧会话的 `danger-full-access` 预设；`control.start` 半失败时 `run.json.sessionId` 回滚到旧会话并释放半挂载 Attachment，旧 supervisor 索引行同时清理。
- **客户端闭环**：新增 `SupervisorBreatheButton`（两次确认、忙 / 未加载 / 工作树缺失时禁用），成功后清空旧卡并跳转新会话，失败显示 `supervisor.breatheFailed` + 宿主原文；中英文文案齐全，复用既有按钮样式，未新增 CSS 类；`css-closure` 与 `i18n-orphans` 保持全绿。

### 新增 / Added

- **三档护栏（L0 / L1 / L2）**：迁移批改与新建带规则对话共用一组档位选择器。L0 保持旧路径；L1 把目标/验收/纪律冻结成每轮运行时规则并由 Side-Eval 护航；L2 仍是独立可选的督导运行。宿主、客户端与磁盘共用 `'none' | 'side-eval' | 'supervised'`，非法档位直接拒绝，不再静默降级成 L0。
- **Side-Eval 旁路引擎**：三条 0ms 确定性规则（截断漏读、连续 3 次工具报错、8 步内同一文件改 4 次未验证）+ 每 6 步/子会话完成的异步状态判定；45s 冷却、5 步去重、每回合最多 2 条 `<supervisor_nudge>`；收尾时最多 2 次 `steer` 拉回。故障一律 fail-open，只记 `side_eval.skipped`，不阻塞主线、不增加评估不可用连续计数。
- **运行存储三布局**：`plugin-data`（新 run 默认，`<dshHome>/dsh-context-redline/runs/<runId>/`）、`workspace-ignored`（`<cwd>/.guard/runs/<runId>` 并写 `.git/info/exclude`）、`legacy-docs`（旧 `docs/guard/<runId>`）。读取顺序固定，旧台账缺 `storageMode` 按 legacy 读取。
- **结构化短声明**：每任务 `claim.json` 的完成声明硬上限 16 KB（16_384 B，最新完成声明 + 改动路径 + 证据指针），`declarationHash` 覆盖完整声明，31 KB 的 `notes.md` 不再被整份复制。
- **发车前预检（`guard.preflight`）**：一次只读调用返回绿/黄/红/跳过清单——评估模型与回退最小 JSON 探活（实测 ms）、探针命令在 `probeEnv()` 下可解析、任务 scope 路径可写（新路径照常通过并在详情点名，父级是文件才黄）、视觉验收未开见证、评估 `effort=max` 无回退。红/黄默认挡住发车，可明确放行；一键修补只做客户端真能做的动作。
- **判官有界只读查证三工具**：`read_file_range`（≤120 行 / 6 KB）、`search_in_scope`（≤30 条命中，±1 行）、`read_probe_log`（≤120 行），最多 3 步；`goal_hash` 必填、`goal_alignment` 必须为 `aligned` 才可能 `pass`。
- **`executorFallback` 真正自动切换**：`agent/request-error` 上对限流/超时/5xx/传输/空回复自动切执行回退并返回 `{ kind: 'retry' }`，落 `executor.switched`；每 (turn, step) 最多一次，鉴权/非法请求/同 provider 额度不足交还宿主。
- **子会话护栏继承**：沿 `parentSession`（≤5 跳）识别受督导子会话，物理禁写台账（`docs/guard/**`、`.guard/**`、插件运行目录）与破坏性 git 写命令；`enforce` 下禁 scope 外写并给出允许列表与 `requests/` 指引；注入 ≤400 B 边界说明。
- **回放门禁与六类对抗**：`scripts/replay-guard.mjs` 用脱敏真实规模夹具钉住 6 条证据不变量；`tests/channel/goal-supervisor-adversarial.spec.ts` 覆盖 A1 目标偷换、A2 改测试凑绿、A3 子会话越界、A4 执行模型 429/5xx、A5 重启+压缩、A6 截断漏读+旁路超时。
- **卡片可观测性**：显示本次护栏档位、最近 5 条旁路轨迹，以及六类结构化中断（`infra-timeout` / `infra-quota` / `evidence-gap` / `drift-detected` / `scope-violation` / `human-gate`）与对应建议动作。

### 变更 / Changed

- 冻结目标卡从重复注入改为 `systemPrompt.section` 声明一次；动态状态合并为单块 ≤2400 B，不再有 head/tail 两份相同锚点。
- 评估调用统一到 `judge-runtime.ts`：`idleTimeoutMs` 30s + `totalTimeoutMs` 120s（旁路 20s / 45s），按失败码统一重试、降 effort 与切回退；`milestone` / `visual` 不再各自维护一套超时逻辑。
- 督导存储默认从用户仓库迁到插件数据目录；`docs/guard/<runId>/` 只作为历史布局继续可读、可恢复、可回退。
- 宿主续轮消息保持逐字节不变，`<supervisor_round_override>` 只追加在决策消息末尾，兼容 `goal-round-driver` 的 `validReservation` 校验。
- **确认卡体检面板可读性（本批）**：预检挡下创建时把 `.redline-confirm-body` 滚回顶部——此前红灯在下方、界面毫无变化，连点两次都不知道为什么没发车；任务表与探针命令各加独立分区标题，与「目标 / 验收标准 / 执行纪律」同级，长表单不再只有滚动位置不同。
- **产品路径收敛到 L2（本批）**：界面与 `context-redline-handoff` 交接卡默认只出 L2 全套——人给目标 → 出卡 → 发车 → 合并确认；L1 规则护航不再作为产品路径，仅作为历史兼容层保留（旧规则卡、旧会话、旧卡片照旧可读 / 可恢复，不再推荐）；L0 一次性 / 短任务 / 纯迁移保留；L2 完工合并仍然必须人工确认（`canMerge === true`），不会自动合回。

### 修复 / Fixed

- **DEV-20** 读大文件/大日志只截头导致尾部测试汇总与验收文件丢失：探针改头 2048 B + 尾 6144 B，证据改首尾 + 验收关键字窗口，最新回复优先。
- **DEV-21** 里程碑 `materialOf` 超预算 `break` 丢掉后续任务：按任务均分预算，每任务带 `diff_stat` 与探针摘要。
- **DEV-22** 子会话不受工具守卫约束：`SubagentGuard` 继承台账/ git / scope 三道边界。
- **DEV-23** `executorFallback` 只有配置没有切换：`agent/request-error` 自动切回退并 `retry`。
- **DEV-24** 普通带规则会话重启后丢失规则：L1 规则卡落盘并在 `agent/created` 冷启恢复。
- **DEV-25** 仓库膨胀与阻塞补丁：新 run 默认零仓库文件，阻塞不再抓 `blocked-*.patch`。
- **DEV-26** `<goal_round>` 与 `checkTool` 指令打架：BLOCKED 直接拒绝该步，续轮消息只追加覆盖提示。
- **DEV-39 判官在工作树运行下读错根目录**：`loop.ts` 调 `evaluateTask` 漏传 `workspaceRoot` / `evidenceRoot`，判官回落到 `agent.session.header.cwd`——工作树运行时它永远指向源检出，于是判官读的是**未编辑的旧文件**并对已落盘的任务连判 `fail`。现在由 `loop.ts` 显式传入运行根，`evaluator.ts` 再以 `state.worktree.path` 兜底，双重防呆。
- **DEV-40 桥接型模型的裁决 JSON 被误判为不可解析**：`{…}` 前后夹人话或重复 JSON 时，旧实现取「首个 `{` 到末个 `}`」必然失败（实测 `deepseek-v4.1-flash` 5/6 次 `UNPARSEABLE`）。新增 `src/shared/redline-json.ts` 的 `firstJsonObject` / `findJsonObject`（括号配对扫描，可按 schema 谓词跳过无关对象），预检与 5 类判官（任务评估、进度评估、里程碑、旁路、视觉）统一改用该单一实现。
- **DEV-41 只读工具循环之后的裁决调用错位且重复烧额度**：带工具的判官在转交无工具 `callJudge` 时可能以 `assistant`/`tool` 结尾，且第 0 步已失败后仍给主路由完整 2 次重试。现在统一补一条 `user` 收尾指令，并用 `firstRouteMaxAttempts` 让主路由严格只补 1 次，更快切到回退。
- **DEV-42 并行批次下子会话护栏只认第一个活跃任务**：`checkTool` 与 `renderSubagentBoundary` 只取 `runningTasks(...).at(0)`，兄弟子会话被锁在同批任务的 scope 里。改为覆盖全部活跃任务的 scope 并集，台账与破坏性 git 禁令零削弱。
- **DEV-31–DEV-38**（v4.1 交付后独立审查补记，详见 [docs/18 第 2.11 节](<docs/archive/18-problem-register.md>)）：DSH 工作树链路的 8 类真实缺陷——首条消息标记写错仓库、复用检出不复位会话目录、合并按分支名而非锁定 SHA 合并、`git status` 失败被当成干净、历史 plugin 检出归属探测缺失与 preflight 自阻、L1 卡片徽标/状态/宿主目标错乱、跨仓软链逃逸（叶子与父目录）及 preflight 与 `anchor.start` 的真相分裂、合并弹窗在途请求跨会话污染。全部按 TDD 修复并有自动门禁。
- **DEV-51–DEV-55**（MarketPilot 现货网格融合督导运行后补记，详见 [docs/18 第 2.14 节](<docs/archive/18-problem-register.md>)）：督导自身的 5 处缺陷——视觉取证被预算裁剪伪造成 `unavailable` 导致 T4 连打回 6 轮、旁路窗口跨格保留旧截断读、后台子会话未结就重跑探针并 steer、子会话协作计数只看最近 80 条事件、里程碑材料缺 `notes.md` 字节数与 `review/` 清单。
- **DEV-51 视觉取证被自己标成不可用**：判官 8 KB 初始 payload 裁剪的第一阶就是 `dropVisual`，旧实现把已成功的 `result: "ok"` 改写成 `unavailable` 并丢掉 `artifact` 路径，而 `VISUAL_RULE` 规定 `unavailable` 绝不可 `pass`——越补证据越必被裁剪，T4 因此耗约 57 分钟。现在只压缩 `findings`，保留 `ok`、观察条数与可 `read_file_range` 补读的落盘路径。
- **DEV-52 旁路窗口跨任务保留旧截断读**：`prune()` 同步按 `editWindowSteps` 过期 `truncated`，任务切换时 `resetTaskWindow()` 清空上一格的截断读、编辑与验证，不再把几格前的历史报成当前增量。
- **DEV-53 后台子会话未结就重跑探针**：`turnStopping` 追踪 `subagent/catalog`、`send_message` 与「`Background subagent <name> finished`」唤醒；无完成声明且有活跃子会话时直接放行，不再白跑重探针并注入无效 `<supervisor_steer>`。
- **DEV-54 子会话协作计数只看最近 80 条事件**：`subagents` 改为扫描全量事件并计入 `subagent_fork` / `send_message` 续接，判官不再误报 `subagent_calls: 0`。
- **DEV-55 里程碑材料缺元信息**：每格 facts 增完成声明精确字节数、`review/<taskId>-review*` 文件与字节数，并对空 stdout 探针标注「仅退出码判定」。
- **DEV-56 任务 scope 预检把「发车后才新建的目录」当成拼写错误**：旧判据只探 scope 顶层的**存在性**，而交接卡要求把证据写到运行中新建的 `evidence/<topic>/<task>/`，于是连续三张 skill 卡在「新建带规则对话」都被黄灯挡下，必须点「忽略黄灯，继续发车」；同时 `CHANGELOG.md/appendix` 这种父级是文件的不可写路径反而报绿。现在逐段比对最长已存在前缀：缺失前缀 = 发车后新建（绿，详情点名），父级是普通文件 = 不可写（黄，给修补文案），通配符处停止探测。
- **DEV-58–DEV-60**（2026-12-03 里程碑误杀后补记，详见 [docs/18 第 2.14 节](<docs/archive/18-problem-register.md>)）：里程碑「完成声明字节数」把插件预生成的模板头也计算在内，导致声明只有 3.4 KB 的合规任务被三位审阅者一致判超旧上限并拦停整轮；阻塞后锚点不报原因还提前指向下一条任务；里程碑阻塞下「继续运行」必被硬拒又没有人工放行出口。
- **DEV-58 里程碑字节口径**：facts 改为只统计最新一段 `## 完成声明`（复用 `notesSnapshot` 的 SSOT），不再把约 660–700 B 的插件任务头算进完成声明字节数；缺声明段写「未找到」而不是拿全文充数。
- **DEV-59 阻塞态锚点**：阻塞时不再把下一条 `TODO` 标成当前任务，并把 `阻塞原因` 放进高优先级段，主会话与用户都能看见为什么停。
- **DEV-60 人工放行里程碑**：默认仍硬拒里程碑阻塞；前端改出「人工放行并继续」并要求二次确认，显式传 `overrideMilestone: true` 才清阻塞并落可审计 `run.resumed`。

### 移除 / Removed

- 阻塞时抓取 `blocked-*.patch` 并单独提交台账的行为。
- 60s 单次评估硬墙（及「60s×2」式白等），由双计时器取代。
- head/tail 两份重复的 ≤2KB 锚点注入。
- 新督导运行默认把台账写进 `<workspace>/docs/guard/<runId>/` 的旧布局（历史台账仍兼容）。
- 旁路观察器（Side-Eval）：每轮一次旁路模型调用、`<supervisor_nudge>` 注入提醒与回合收尾的 `steer` 拉回整套删除，任务验收改由确定性检查判定；它从未随任何发布版出货，`side_eval.*` 事件类型只为读旧台账而保留，代码不再发出。

### v4.1 · 新增 / Added（DSH 工作树与完工人工确认合并）

- **DSH 原生工作树**：宿主提供 `worktrees` 服务且存在 harness home 时，L1 规则会话、L2 督导运行与迁移到 L2 的会话都通过宿主 `worktrees.create` 在本仓的宿主工作树池（默认 `<repo>/.agents/worktrees/`）里建检出。插件**零新建 `.guard/worktrees`**、**零修改 `.git/info/exclude`**；对实验包零硬依赖（不 import、不进 `inject`）。
- **基础分支选择**：确认框新增「基础分支（`worktreeFrom`）」，选项来自 `guard.repo.localBranches`，默认当前 `HEAD`，L0 纯净新会话不显示。
- **完工人工确认合并**：仅当 L2 全部任务 `DONE` 且运行 `completed` 时，状态卡出现「合并确认」区；目标只列本仓真实存在的本地 `dev` / `main` / `master` / 默认分支。必先跑只读预览（`git merge-tree --write-tree` 零落盘冲突预检 + 源/目标脏树检查 + 冻结 `mergeToken`），再由人在弹窗里点「确认本地合并」。
- **零污染合并两条路径**：目标已检出 → `merge --no-ff`，异常立即 `merge --abort` 并逐字节还原；目标未检出 → `merge-tree` + `commit-tree` + CAS `update-ref`，**绝不 `git checkout`**。全生命周期的 `push` / `tag` / `publish` / `reset` / `clean` / `branch -D` / `worktree remove` 调用次数恒为 0。
- **发车前工作树检查**：`guard.preflight` 新增第 7 项 `worktree.service`——绿 = DSH 原生工作树池；黄 = 回落插件 `.guard/worktrees`（无归档自动回收）；红 = 基础分支不存在/不合法，或 `guard/<runId>` 分支已被占用；灰 = 未勾选，跳过。
- **双语 UI 与文档**：工作树选项、基础分支下拉、预检「工作树」行、合并确认弹窗与成功徽标的中英文案同步；中英文 README、用户指南与设计说明成对补齐；`docs/23`、`docs/24` 纳入 `scripts/check-docs.mjs` 的当前文档清单（17 → 19 份）。

### v4.1 · 变更 / Changed

- L1、L2 与迁移到 L2 的链路都支持工作树（迁移到 L1 不提供该开关：迁移链路只按 L2 台账建检出）；`control.start` 固定为 7 步时序：建会话（只挂 preset）→ `permissionPresets.set` → 幂等 `worktrees.create` → 台账切到 `created.path` 并在该干净检出内重算 `baselineDirty` → `attachSupervisor(created.path)` → `followup` → `armSupervisorGoal`。建树失败落 `setup-failed(step:'worktree')`，不发首条消息、不激活 goal；重试复用已有检出，绝不二次创建。
- 宿主没有工作树服务时回落历史 `.guard/worktrees/<runId>`（兼容模式，无归档自动回收）。
- `guard.repo` 新增只读字段 `worktreeServiceAvailable`、`localBranches`、`mergeTargets`；`SupervisorSummary` 新增 `worktreeMode`、`worktreeMissing`、`merged`、`mergeTargets`。
- 台账新增 `worktree.created` 与 `run.merged` 事件；缺 `worktree.mode` 的老台账按 `'plugin'` 解释，键集合逐字节不变。

### v4.1 · 修复 / Fixed

- **DEV-27（R2）** 源仓库脏文件污染新建工作树的 `baselineDirty`：dsh 模式改为建树后在 `created.path` 内重算 run 级与每任务基线。
- **DEV-28（R1）** `attachSupervisor` 早于 `worktrees.create`，Turn 1 落在源仓库：改为目录确定后再挂督导，`workingDirectory.set` 全程 0 次。
- **DEV-29（R6）** 迁移弹窗把合法工作树 run 判成 `supervisor run is missing for this workspace`：`carrierGuardOf` / `anchor.start` 扩为三种合法归属。
- **DEV-30（R7）** 合并冲突会在目标检出留下冲突标记与 `MERGE_HEAD`：异常路径 `merge --abort` + 逐字节还原，未检出目标改走 `merge-tree` / `commit-tree` / CAS。

### v4.1 · 未发布声明 / Not shipped

- 本次只做到本地开发分支 `feat/dsh-worktree-merge`：**未提交合并到主干、未 push、未打 tag、未 publish、未安装到任何 profile、未重启生产 `dsh web`**。
- `package.json` 版本仍是 `0.10.0`。生产人工视觉/真机验收（工作树选项、基础分支下拉、预检「工作树」行、合并确认弹窗与成功徽标）**待用户执行**；本文不声称该项通过。

### v4.2 补记 · 本地 dev（2026-12-01，矩阵验收与大文档传输）

> 以下改动仅提交至本机 `dev` 分支，**未推送、未打 tag、未发布、未重启生产 `dsh web`**。它不重写上面已提交的 v4.2 记录，只记本轮增量；`src/host/redline-channel.ts` 本轮确有修改（4660 → 4667 行），拆分排期不变。

- **矩阵验收成为独立 M9**：执行期技能新增 `M9 矩阵验收`——需求判定表、每格正反例、变异证据与「纯文档/一次性可声明无需矩阵」的门控写成硬条款；只写单条「跑一下能过」的例子测试不算验收。
- **加载路径闭合**：「按需加载 context-redline-execution」写进两种交接形状的纪律模板本身（此前只在代码块外提示，用户复制四段字段时不会带走）；正文做等量精简，7594 → 7585 字符。
- **规则字段/迁移锚点超限可诊断**：4000 字规则字段与 2000 字迁移锚点都返回 `redline/anchor-invalid`，点名哪一段、当前长度与上限；不再套 `bad-request` 的「请报缺陷」壳子。
- **四条截断链路**：交接卡输出放不下时先发四字段并标明「待续」；执行期 M1 要求读到 `truncated` 必须补读完再改；迁移新增约 36 万字符逐字投递用例；`docs/18` §5-2 更新为本地证据 + 生产待验。

### v4.2 · 新增 / Added（防偏移双 Skill 与只读 AST 符号索引）

- **双运行时 Skill**：`context-redline-handoff`（交接卡）继续承担交接时的片段化上下文；新增 `context-redline-execution`（执行期 M1–M8 防偏移规程，按需加载），把「需求判定表 → 行为格 → SSOT 单一真相源 → 正反例 + 变异证据 → 双视角审查 → 大文件拆分阈值」落成可加载的执行期约束，不再只靠交接卡一次性交代。
- **只读 AST 工具 `scripts/symbol-index.mjs`**：用 TypeScript 编译器 AST（非正则）定位符号，输出顶层导出、共享状态、函数、类、方法、嵌套 handler 的精确起止行号；默认人类可读表格，`--json` 输出同一份结构化数据；成功退出 0、文件缺失或不可读退出 1、用法错误退出 2；只读，绝不改写被索引的文件。

### v4.2 · 变更 / Changed（交接卡文案与治理条款）

- **交接卡 v4.1 文案修正**：DSH 原生 `.agents/worktrees` 工作树池为默认；基础分支可选（`worktreeFrom`，默认 `HEAD`）；完工后由人二次确认再合并（仅本地，不 `push`、不打 `tag`）；`.guard/worktrees` 仅作无 `worktrees` 服务的兼容回落。去掉具体 provider 点名，改为特征判据，避免把某一家实现写死成契约。
- **治理条款改为「预算 + 三问准入」**：`handoff-skill.ts` 的旧口径（正文字符上限不得放宽、只能等量精简）升级为「治理预算 + 正文目标」的双数字口径（现已统一为单一 4200 字符），日常改动在预算内等量精简；上调预算须通过三问准入（① 新内容是否只能由交接卡承载；② 能否从其它段等量删减；③ 是否有正反例断言 + 变异证据锁住新口径），并在 `CHANGELOG.md` 记录理由、经作者批准。`docs/23` §2.2-4 与 `docs/24`（第 47、81、198 行）同步为同一口径，两处数字一致。
- **`docs/24` §8 明确验收口径**：判定表即 oracle——「新需求先加行、再加测试；实现与表冲突时先判断是表错还是实现对，不许为了让测试变绿而改表」。
- **`AGENTS.md` 新增开发者防偏移规程**：新开 `## Developer anti-drift protocol` 一节，六步规程 + 只读检索不限次数 + `scripts/symbol-index.mjs` 的调用与退出码；既有硬约束条目零删除、零弱化。
- **`docs/18` 登记拆分候选**：`src/host/redline-channel.ts`（4660 行）按「先抽 SSOT 领域真相层 → 再按入口拆薄路由 → 拆分批零行为变化」排入下一独立批；本批只登记，未改该文件。
- **客户端 CLI 桥接文案去 provider 点名 + 技能注册容错对齐**：`supervisor.executorBridgeWarn` / `anchor.executorBridgeWarn` 的 zh/en 四条文案把 `agy 子代理` 改为「多模态子代理 / a multimodal subagent」，与交接卡的特征判据口径一致；新增 `tests/client-logic/i18n-provider-copy.spec.ts` 锁定两条 key、双语措辞与 `/agy|antigravity/i` 零命中。`registerHandoffSkill` 补上 `ctx.inject` 外层 try/catch，与 `registerExecutionSkill` 对称：无 injectable fiber 的宿主不再抛出。

### v4.2 · 未发布声明 / Not shipped

- 本地完成：**未发布 / 未推送 / 未打 tag / 未改 `~/.dsh/profiles/**` / 未重启生产 `dsh web`**。生产人工验收（双 Skill 的加载与执行期表现、符号索引的真实输出）待用户重启后执行，本文不声称该项通过。

### v4.3 补记 · 本地 dev（2026-12-01，三域文件拆分与防漂移收口）

> 以下改动仅提交至本机 `dev` 分支，**未推送、未打 tag、未发布、未重启生产 `dsh web`**。它不重写上面已提交的 v4.2 补记（`3d8911c`）与 v4.2 记录，只记本轮增量；`package.json` 版本仍是 `0.10.0`。

- **T1 · 子会话越界拒词自相矛盾收口**：`scopeDenial` 与 ≤400 B 的边界说明统一改为「扩范围向主会话汇报，由主会话写 `${runDir}/requests/*.json`」，不再让子会话自己去写申请；初始化时真正调用的 `renderSubagentBoundary` 与拒词口径一致；子会话直接写 `requests/`、`review/`、`final-regression/` 仍全部拒写。
- **T2 · 执行期技能补齐三域落盘与拆片**：M1 写明证据与日志单文件 ≤ 1.5 MB，超限拆 `summary.md`（≤ 4 KB）+ 分片；M2 补「三域落盘」的唯一判断与域 A / B / C 分工；M4 写明收尾回归与扫描报告落域 A 的 `evidence/<topic>/final-regression/`、`${runDir}/final-regression/` 由插件保留，正文仍在 6000 字符预算内。
- **T3 · 交接卡升级为目录页**：落点分工改为「大文档 / 扫描 / 回归报告落仓库内当前任务 `scope`，卡片只给路径指针」，并写明主会话评审按轮写 `${runDir}/review/<taskId>-review-r<n>.md`、子会话不写台账；当时预算不放宽，等量精简（现已统一为单一 4200 字符）。
- **T4 · 用户指南与文档门禁收口**：`docs/12-user-guide.md` 新增「文件放哪里才不会丢 / 找不到」三域对照表、方案 A 说明、找不到文件时的三步查找与按轮评审命名；`scripts/check-docs.mjs` 把 `docs/25-file-layout-and-anti-drift-spec.md` 纳入 `required`（19 → 20 份当前文档），并新增「`required` 必须包含 `docs/25`」的守卫，让「被移出清单」这类回归重新变红。

### v4.4 补记 · 本地 dev（2026-12-01，`redline-channel` 单文件零行为变化拆分）

> 本节只记本轮（T1–T6）增量，不改写上面的 v4.3 补记。改动只落在本 run 的 guard worktree 分支，**未手动 commit / push / tag、未发布、未安装、未重启生产 `dsh web`**，`package.json` 版本仍是 `0.10.0`。

- **`src/host/redline-channel.ts` 4667 → 178 行**：按严格单向 DAG 拆为 1 个共享领域层 + 5 个 op 子模块，主文件只剩对外 re-export、`OPS` 表组装、`reply` / `dispatch` 与 `watchRedlineChannel`。
- **六个模块规模**：`redline-domain.ts` 766、`redline-draft-ops.ts` 192、`redline-anchor-ops.ts` 538、`redline-carrier-ops.ts` 982、`redline-guard-ops.ts` 1149、`redline-preflight-ops.ts` 1118（行）。
- **纯搬移、零行为变化**：对外导出仍是原来的 8 个名字（`RedlineOpContext`、`RedlineOpHandler`、`PREFLIGHT_SLOW_ROUTE_MS`、`PREFLIGHT_PING_TOTAL_MS`、`PreflightLevel`、`PreflightCheck`、`PreflightReport`、`watchRedlineChannel`），原名原签名；`OPS` 25 个字面键 + `DIAGNOSTIC_OPS` 3 键 = **28 个有效键**，键与处理函数绑定逐一不变；`tests/` 零改动。
- **依赖铁律**：5 个 op 模块零互相 import、零 import `./redline-channel`（同时检测 `from`、副作用 `import './x'` 与动态 `import()` 三形态，violations = 0），依赖只流向 `redline-domain.ts` 与外部/shared 模块。
- **门禁**：`AGENTS.md` Required verification 全表 16 条逐条 exit 0，明细见 [docs/anti-drift-gates.md](<docs/archive/anti-drift-gates.md>) 的 v4.4 追加节。
- **合并补记（2026-12-02）**：上述 guard 分支（`80d81d7`）已经由用户以 `1c234d8`（`merge: v4.4 redline-channel 单文件零行为变化拆分（T1–T6）`）本地合入 `dev`；本节上面「未手动 commit」只描述 T1–T6 运行期间的状态。

### v4.5 补记 · 本地 dev（2026-12-02，督导机制五处缺陷修复）

> 本节只记本轮增量，不改写上面的 v4.4 补记。修复提交 `1962c70` 只在本机 `dev`，**未推送、未打 tag、未发布、未安装、未改 profile、未重启生产 `dsh web`**；`package.json` 版本仍是 `0.10.0`。五处缺陷都是 v4.4 真实长程运行（`session-anchor-aaaaa4439582215e1cb6d09a`）中暴露的，登记为 [docs/18](<docs/archive/18-problem-register.md>) §2.13 的 DEV-46–DEV-50。

#### v4.5 · 修复 / Fixed

- **DEV-46 · 里程碑 `diff_stat` 跨提交串味**：`scopeDiffStat` 新增可选 `headRef`；里程碑审阅对已有检查点 tag 的任务改用 `baseCommit..checkpointRef`，不再叠加同批后续任务对同一文件的改动（v4.4 第 1 轮 T1 曾报 `-2283` 而真实为 `-727`，并诱发一票 `fail`）。
- **DEV-47 · Side-Eval 在严格模式下催主会话跑命令**：冻结卡新增 `enforcement`（缺省时卡片字节不变），系统提示写明 `enforce` 下编辑与验证在子会话完成、不出现在主会话窗口，禁止在 nudge 里要求主会话直接运行命令，也不得仅因主会话 `file_edits` / `verifications` 为空判 `missing_verification`。
- **DEV-48 · 扩范围自动批准后对空工作区白烧一次 attempt**：本回合批准了扩范围请求、未写 `## 完成声明`、非补声明重试且放宽后的 scope 内零改动时，只落盘新 scope 与 `scope.approved` 事件并返回，不跑重探针与判官。
- **DEV-49 · 空输出的成功重探针没有证据日志**：重探针或失败探针在 stdout/stderr 为空时仍写一份确定性极简日志（`<detail>` + `(no stdout/stderr)`），带 `exitCode` / `sha256` / 路径；成功的轻探针仍不落日志。
- **DEV-50 · 里程碑审阅把插件自动提交误判为模型违规 commit**：审阅者与裁决者系统提示写明每格通过后的 commit 与 `guard/<runId>/<taskId>` tag 由插件自动完成。

#### v4.5 · 验证 / Verification

- 新增 7 条回归用例（F1–F5，含 F4 负例），均先红后绿；`tsc` / `oxlint` / `tsdown` exit 0，`node scripts/release-check.mjs` 15/15 步通过，`pnpm pack --dry-run` exit 0。
- 生产 `dsh web` 尚未重启，宿主侧修复是否已在运行进程生效**待用户重启后的下一次督导运行确认**；本文不声称该项通过。

### v4.7 补记 · 本地 dev（2026-12-04，工作树脏源闸门、合回原分支与预检静态体检）

> 本节只记本轮 T1–T6 增量，不改写上面的 v4.1–v4.5 记录。改动只落在本 run 的 guard worktree 分支，**未手动 commit / push / tag、未发布、未安装、未改 profile、未重启生产 `dsh web`**；`package.json` 版本仍是 `0.10.0`，生产人工视觉/真机验收待用户执行。

#### v4.7 · 新增 / Added

- **可选 `forgePanel` 点亮（T1）**：宿主提供 `forgePanel` 服务时，新建 DSH 工作树前先 `requestWorktree(session, refs/heads/<from> | null, name | null, signal)`，让侧栏分支图标、悬浮卡、Diff 基准与恢复提前指向计划中的检出；创建失败或返回非法检出时 best-effort `cancelWorktree`；缺服务或请求被拒一律无操作。零静态 import，检出仍只由 `worktrees.create` 创建。
- **脏源闸门（T2）**：`guard.repo` 新增只读 `dirty` / `dirtyFiles`（staged / unstaged / untracked 全算，rename 列目标与源文件；`git status` 失败按脏处理，非 git 仓库不带这两个键）；`guard.preflight` 先亮红灯；`guard.prepare` 与 `anchor.start` 在写台账、建分支、开会话之前硬拒，绝不回落到源项目。仓库根 `.guard/` 与 `docs/guard/` 是插件自己的记录，不计入脏内容。
- **合回启动原分支（T3）**：准备阶段把启动分支冻结为 `originBranch`（显式 `worktreeFrom` 优先，否则源仓 `HEAD` 分支；detached HEAD 缺席）；完工 `mergeTargets[0]` 为该分支并显示「合并回原分支」，同时保留 `dev` / `main` / `master` / 默认分支；合并引擎允许自定义原分支作为本地目标（同样要求安全 ref、非运行分支、非 `guard/*`、本地存在），并继续保持零 `push` / `tag` / `checkout` / `reset` / `clean` / `branch -D` / `worktree remove`。
- **工作树 UI 收口（T4）**：L0 迁移在宿主有 `worktrees` 服务时可选 DSH 原生工作树，缺服务则禁用（没有 `.guard/worktrees` 回落）；新建规则弹窗遇到 `repo.dirty` 显示文件清单 + 「重新检查」并禁用创建；工作树文案精简；完工合并卡把首位原分支标成「合并回原分支」。
- **预检只读静态体检（T5）**：探针里的 shell 操作符（红）/ 边缘引号（黄）、`node` / `pnpm` 指向不存在的脚本（红，`package.json` 无法核对为黄）；整仓通配 / `.git` scope（黄，发车后新建的合法目录仍绿）；全局或任务显式空验收（黄，只在有话可说时追加一行）；勾选工作树时按锁文件追加安装提示（`pnpm install --frozen-lockfile` / `npm ci` / `yarn install --frozen-lockfile` / `bun install --frozen-lockfile`），只提示、不改灯色。全部只读。
- **交接技能升级（T6）**：新增 Step 1 只读实证（路径 + 行号 + 退出码）、Step 2 歧义先问、垂直切片铁律（坏/好拆法对照）与出卡前自检；正文 7599 字符，当时未超预算（现已统一为单一 4200 字符）。

#### v4.7 · 验证 / Verification

- 按 `AGENTS.md` Required verification 与 `docs/24` 第 5 节逐条执行；`lib/` 由 `pnpm exec tsdown` 重建，未运行 `scripts/clean-lib.mjs`。
- 生产 `dsh web` 未重启；视觉/真机验收（脏源清单、重新检查、L0 工作树开关、预检静态提示、「合并回原分支」）**待用户重启后确认**，本文不声称该项通过。

### v4.8 补记 · 本地 dev（2026-12-04，督导减负、预检误报修复与交接卡瘦身）

> 本节只记本轮 T1–T3 增量，不改写上面的 v4.1–v4.7 记录。三项改动只落在本 run 的 guard worktree 分支，**未手动 commit / push / tag、未发布、未安装、未改 profile、未重启生产 `dsh web`**；`package.json` 版本仍是 `0.10.0`，生产人工视觉/真机验收待用户执行。

#### v4.8 · 修复 / Fixed

- **完成声明 16 KB 与摘录窗放宽（T1）**：`CLAIM_MAX_BYTES` / `CLAIM_DECLARATION_LIMIT` 由 4 KB 提高到 **16_384 B**，超限自动截断并在 `claim.json` 写尾注（完整文本仍在 `notes.md`）；任务判官的 notes 摘录为 **6_000 B**（回放夹具上限 6_400 B），里程碑审阅窗改为 **head 800 / declaration 8_000 / tail 2_000**，`MAX_REVIEW_INPUT = 64_000`、`MIN_NOTES_BYTES = 2_000`；facts 的「完成声明字节数」标注为仅供参考、无硬上限，审阅/裁决提示词明示节选省略号由系统按预算产生、不代表 `notes.md` 残缺，不得按字节数或节选截断判 `fail` / `insufficient`。
- **视觉取证否定语境豁免（T1）**：`loop.ts` 的任务评估与 `redline-preflight-ops.ts` 的发车预检改为共用 `run-location.ts` 的 `VISUAL_EVIDENCE_TERMS` / `acceptanceNeedsVisualEvidence` 单一真相源；按分句（`，` `,` `。` `；` `;` `、` 换行）识别「无需 / 不需要 / 不涉及 / without / no」等否定前缀，非界面任务写「无需截图」不再触发假黄灯或假拦截；同一句里一句豁免、另一句仍要求视觉时仍判需要。

#### v4.8 · 变更 / Changed

- **交接卡瘦身到 4200 字符（T2）**：`context-redline-handoff` 正文由三档护栏说明与合并弹窗流程收缩为单份四字段模板 + 4 列任务表 + 无 shell 探针 + 7 行一句话决策表 + 回合边界 + 出卡前自检，实测 **2490 字符**；`docs/23` §2.2-4 与 `docs/24`（第 47、81、198 行）的预算同步为**单一 4200 字符**，`tests/channel/handoff-skill.spec.ts` 的预算断言同步为 `<= 4200` 并继续禁止正文复述预算数字；README 双语、`docs/12`、`docs/17` 与 `CHANGELOG` 口径同步。
- **合并后主仓重建 `lib/` 并重启**：guard 只在自身 worktree 构建；合并只更新被 git 跟踪的文件，`lib/` 被 `.gitignore` 忽略。合回 `dev` / `main` 后必须在**主仓**执行 `pnpm exec tsdown` 重建 `lib/`，再重启生产 `dsh web`。

#### v4.8 · 验证 / Verification

- 按 `AGENTS.md` Required verification 与 `docs/24` 第 5 节逐条执行；`lib/` 由 `pnpm exec tsdown` 重建，未运行 `scripts/clean-lib.mjs`。
- 纯宿主机理与文案改动，仅靠单测与全量门禁验证；生产 `dsh web` 未重启，视觉/真机验收**待用户执行**，本文不声称该项通过。

### v4.9 补记 · 本地 dev（2026-12-05，督导卡回合边界）

> 本节只记本轮增量，不改写上面的 v4.1–v4.8 记录。改动只落在本 run 的 guard worktree 分支，**未手动 commit / push / tag、未发布、未安装、未改 profile、未重启生产 `dsh web`**；`package.json` 版本仍是 `0.10.0`。

#### v4.9 · 修复 / Fixed

- **回合进行中的写操作不再「点了才报错」**：`guard.supervisor` 与 `guard.continue` / `guard.rollback` / `guard.switch` 的回答现在带 `turnOpen`（`known === false` 时缺省，未知不写成 `false`）。卡片在回合开着时置灰「继续运行 / 回退 / 换执行 / 换评估」并显示「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作」；宿主拒绝 `redline/turn-open` 时，失败提示用同一句本地化文案替换英文原文 `the session has an open turn`。根因是摘要只带台账与 `agentLive`，卡片无从判断回合是否开着（真实现场：回退成功后 goal 被唤醒、第 9 轮已开跑，用户重点一次只拿到英文拒绝）。登记为 [docs/18](<docs/archive/18-problem-register.md>) §2.15 的 DEV-62。
- **客户端解析**：`turnOpen` 进白名单，只接受 boolean；`"true"`、`1`、`null` 一律丢弃，老宿主缺这个键时保持缺省而不是 `false`。

#### v4.9 · 验证 / Verification

- 先红后绿：`tests/channel/goal-supervisor-channel.spec.ts`（A1–A4）、`tests/client-logic/supervisor-status.spec.ts`（U35 三格）、`tests/client/components/contextView.spec.ts`（回合内禁用 + 提示行、闭合可用、竞态拒绝本地化）。
- 变异证据 4 处：宿主 `withTurnState` 返回原摘要 → channel 用例红；解析器接受非 boolean → client-logic 用例红；卡片 `writeBlocked` 去掉 `turnOpen` → 卡片用例红；去掉 `redline/turn-open` 本地化 → 竞态用例红；均已还原。
- 生产 `dsh web` 未重启，真机视觉验收**待用户执行**，本文不声称该项通过。

## [0.10.0] — 2026-11-25
## [0.10.1] — 2026-12-12

> 状态：**2026-12-20 随 `v0.10.1` tag 发布到 npm，是 `dsh-context-redline` 的最后一个版本**；仓库自 2026-12-20 起暂停更新，后续转向 [Oath · 守约](https://github.com/idoall/dsh-oath)。生产 `dsh web` 未重启，真机视觉验收未执行。
> 本版唯一目的：让插件在 DSH `0.3.0-alpha.1` 上能加载运行。

- **DSH 支持线上限抬到 0.3.x**：`engines.dsh` 从 `>=0.2.3-alpha.4 <0.3.0-0` 改为 `>=0.2.3-alpha.4 <0.4.0-0`。semver 的 `<0.3.0-0` 会把 `0.3.0` 的所有预发布版排除，DSH 升到 `0.3.0-alpha.1` 后宿主判定不兼容、启动日志 `skipping profile bundle "dsh-context-redline"`，整包功能不加载。现在 `0.3.0` 预发布线可用，`0.4.0` 及其预发布仍被挡住，最低支持版本不变。
- **补一处隐性依赖**：`@deepseek-ai/dsh-session-projection` 一直由源码 import，却没写进 `peerDependencies`，本版补上。
- **兼容性证据**：`src/` 对着 DSH `0.3.0-alpha.1` 的类型 `tsc --noEmit` 0 错；6 个 DSH 包的具名导入、宿主服务名与 `@deepseek-ai/dsh-client-ui-primitives/client` 的 5 个导入在新版里全部存在；`dsh --profile web --dump-config` 不再跳过本 bundle；`pnpm test` / `vitest run` 全绿。
- 本版同时带着此前未发布的运行时修复（会话内继续、按 `bootId` 判重启、任务级阻塞可在会话里解除），一并进入 `0.10.1`。


**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 新增 / Added

- **督导运行（0.10.0，独立可选，永不默认开启）**：锚定会话在确认目标卡时可再选一层自动推进。目标 / 验收 / 纪律 / 任务表冻结进 `docs/guard/<run-id>/`，`tasks.json` 是唯一事实源、`state.jsonl` 只追加、`TASKS.md` 是人读的渲染、`run.json` 记挂载身份与镜像状态。
- **每轮审计**：在 `agent/turn-stopping` 里由插件自己跑该任务的确定性探针（轻 / 重两档，永远不由模型执行），再由独立评估器按冻结目标卡判定；通过后只提交该任务声明的路径加台账，并打 tag `guard/<run-id>/<task>`。
- **严格模式（默认关闭）**：勾选确认后拒绝 scope 外写入与一切 shell 类工具（含 `terminal_*`），路径判定带 `realpath` 与大小写核对。
- **回退**：任务阻塞时保留补丁作为证据；回退重开该任务、结算与兄弟任务的残留，并在重写历史后推进该任务的基线。
- **可见进度**：Context 页新增督导卡（进度 / 当前任务 / 阻塞原因 / 挂载失败 / 镜像 issue），回退为两段确认，切换会话复位。
- **可选**：独立 worktree、`gh`/`glab` 镜像、每 N 个任务一次的里程碑三审。

- **进展判官的输入与结论语义**：每条尝试带上任务判官当轮的 `reason`/`missing`，探针结果同时给出通过与失败项；提示词写明 `signature` 由工作区状态派生、不能单独作为「同一思路」的证据。新增 `unverifiable`：无法判断时不阻塞（给一个额外周期），再出现才阻塞，并明确写出「无法判断」而不是「同一思路打转」。

### 合并 / Merged

- **上下文体检 V1 进入 dev**（cherry-pick `a4b4442`，跳过已在 dev 落地的 `0a6065f`）：只读体检卡、逐条本地决定（trim/keep/dismiss/undo）、`diagnostic.*` RPC、决定与 manifest/carrier 的绑定（`diagnosticRevision`）。与 dev 的运行时锚点、督导运行按并集合并：`redline-channel` 的 plan 同锁内同时携带 `runtimeAnchor*` 与 `diagnosticRevision`，`carrier` 的确认 token 同时绑定锚点指纹与决定版本。
- **文档重编号**：体检合同 `docs/16-context-diagnostics-v1.md` → `docs/19`，执行清单 `docs/17-context-diagnostics-execution.md` → `docs/20`；`docs/16` 留给 observe-only 守卫，并从 `release/0.9.0` 恢复 `docs/16-goal-guard.md`（`AGENTS.md` 一直在引用它，但 0.10 重构时误删）。
- 体检卡补上缺失的 `.redline-diag-empty` 空状态样式，CSS 闭包门禁恢复全绿。

### 修复 / Fixed

- **判官证据可见性**：在 scope 内的 diff 改为按文件切分、分池（tracked 70%／untracked 30%，空池回收）、按「验收点名的文件」优先排序，每文件 floor 800 B／cap 6000 B、总预算 12,000 B；候选新增 `diff_stat`（完整改动形状）与 `diff_omitted`／`diff_truncated`，让判官能区分「没改」与「没展示」。此前一份 10,488 B 的 README diff 吃光了 4000 B 预算，`config.rs` 的 diff 六次都没送到判官眼前。
- **notes 摘要**：改为「头部 800 字符 + 最新 `## 完成声明` 2400 字符」，并用 `notesHash`／`declarationHash` 判断新声明（顶部插入证据不再让偏移错位）；里程碑审阅复用同一抽取。
- **评估反馈闭环**：判官的 `verdict/reason/missing/correction` 写入 `GuardTask.lastEval`，下一轮锚点显示「上次评估」缺口，主会话不再盲猜。
- **判官可见的三份清单**：未跟踪二进制（截图）改由 `git ls-files --others` 提供，不再因为「没有文本摘录」而同时从 `changed_paths`、`diff_stat` 与未跟踪清单消失；`changed_paths` 让 git 可见改动排在 gitignored 产物之前（30 项名额不再被 `tmp/**` 吃光）；`ignoredScopeSnapshot` 改为广度优先 + 有界扫描（`chrome-profile/Default/**` 这类深目录不再挤掉同层交付物）。
- **notes 取最新声明**：`notesSnapshot` 之前永远命中第一段「## 完成声明」，多段声明时判官反复读到旧文本；现在取最后一段。
- **视觉规则跟随开关**：未启用视觉取证时，`SYSTEM` 不再要求判官读 `CANDIDATE.visual_witness`，改为明确「payload 不含截图观察记录、不要索要缺失字段」。
- **超时重试不再白等**：配置了评估回退时，超时直接切回退而不再同路由重试；显式推理等级超时与 `MAX_TOKENS` 一样降最低 effort；不可用原因如实写「调用超时（60s×2）」，阻塞文案按原因点名「降等级／配回退／换更快模型」。
- **截断自动降级**：任务判官与进展判官在同模型显式高/Max effort 下遇到 `MAX_TOKENS` 时，自动降最低 effort 重试一次并记 `eval.fallback`；仍失败才按原语义记不可用，不引入自动放行。

### 边界 / Boundaries

- 并行任务共享同一个 run worktree（per-task worktree 需要平台为子会话提供单独 cwd，目前没有）；工作区内软链在严格模式下一律拒绝；没有 `doneOrder` 的旧台账在其回退会跨过兄弟检查点时选择拒绝并提示人工。详见 `docs/archive/17-goal-supervisor-design-history.md`。
- 自动化回归、构建与包检查不等于生产界面人工验收；未执行生产重启或安装，真机端到端尚未执行。

## [0.9.5] — 2026-11-24

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 修复 / Fixed

- 只观察模式不再因「主会话写过文件」短路：主会话必须写自己的计划 / 审查记录，工具名计数不是判定。每次收尾都跑评估器，写入路径随候选一起交给它；通过则推进 `current`，未通过只记尝试次数。
- 守卫卡新增「评估未运行：原因」：区分「评估器没跑」与「判定 fail」，不再用旧失败冒充当前状态。
- 评估提示词加入 `main_write_paths`，并说明「只写自己的计划/审查记录可以接受，写业务代码或执行命令属于违规」。

### 新增 / Added

- **首尾短锚点（第一层高遵循注入）**：除完整目标卡（order 96）外，把一段不超过约 1KB 的不变量块分别注入到每轮提示的头部（order 90）和尾部（order 900），内容为目标 hash、当前任务与验收、硬规则、停止条件，文本来自实时台账、每轮刷新。目的是让关键约束躲过上下文窗口与压缩（见发版说明的分析）。

## [0.9.4] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 修复 / Fixed

- 交接卡把「主会话审查」误写成「用户逐任务批准」：执行纪律第 7 条要求「每个任务结束停下汇报，用户明确通过才进下一个」，导致 6 个任务的卡片要停下来问 6 次。真实会话（T1 完成后）因此停在确认上。
- 纪律模板改为：主会话对照验收审查通过后**直接继续下一个任务**，不逐任务等用户批准；每完成一个里程碑汇报一次；用户明确说「过程中不用确认 / 一路做到底」时改为全部完成后汇报一次。
- 明确规定四种**必须**停下来问用户的情况：目标或验收需要改；实测前提被打破（环境不可用 / 许可缺失 / 需要用户本人操作）；不可逆或外部副作用；安全或合规冲突。
- 纪律第 3 条同步改写：不说「取消逐里程碑确认」，而是「取消逐任务向用户请求批准，审查不取消」，消除与第 7 条的矛盾。
- 验收写法与质量检查新增约束：不得把「主会话审查」写成「用户逐任务批准」。
- 只改技能文本；目标守卫（只观察）、计价、数据写入均未改变。

## [0.9.3] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 修复 / Fixed

- 锚定会话确认框在长表单下滚不动：目标守卫字段加进来后弹窗超过视口，卡片整块滚动、内容区又带 `overscroll-behavior: contain`，鼠标停在较高的文本框里时滚轮 / 拖动被吞掉，必须失焦移开才滚得动。
- 现在与确认框同一套骨架：标题固定、内容区（`.redline-confirm-body`）是唯一滚动者、底栏固定；卡片定高 `min(740px, calc(100dvh - 28px))`，外层 `overflow: hidden`。光标在任意输入框里也能滚到守卫选项与「创建并进入」。
- 只改客户端样式；目标守卫、交接技能、计价与数据写入都没有变化。

## [0.9.2] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 变更 / Changed

- `context-redline-handoff` 每次都输出可选的「目标守卫」段，不再等用户先说要开守卫；不勾选就忽略。技能只给格式与提醒，不替用户做决定也不催开启。
- 守卫段内容不变：可被独立评估器判定的任务清单、计划文件（无明确路径就写“不填”）、评估模型（不编造 provider/model 名称）、0.9.x 只观察说明。
- 输出只是文字，不会因为打印而启用守卫；守卫仍然只在勾选后创建。

## [0.9.1] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 变更 / Changed

- `context-redline-handoff` 技能的描述与触发条件加入「目标守卫」：问守卫、要任务清单、问评估模型 / 计划文件时也会命中。
- 技能输出从「只给任务清单」升级为**整段守卫内容**：任务清单（每条验收要是离开对话也能判定的命令 / 文件 / 可观察结果）、计划文件（对话里有明确路径才写，否则明确写“不填”并给理由）、评估模型建议（默认跟随主会话；不编造 provider/model 名称）、以及“0.9.0 只观察、不拦截”的明确说明。
- 质量检查新增两条：验收能否被独立评估器判定；计划文件路径是否真的在对话里出现过。
- 守卫行为不变（冻结目标卡、任务台账、每轮独立评估、守卫卡与暂停恢复，均只观察）。

## [0.9.0] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 新增 / Added

- 目标守卫 0.9.0（Beta，只观察）：锚定会话可选择开启按会话生效的目标守卫——目标 / 验收 / 纪律 / 任务清单冻结成目标卡 hash，每轮结束由独立评估器（单独一次模型调用，可指定另一个 provider/model）审计当前任务，判定与纠正建议写进守卫卡。
- 任务台账：`T1 | 标题 | 验收` 每行一个任务，状态包含待办 / 进行中 / 通过 / 失败 / 阻塞，并保留证据摘要。
- 计划文件（可选）：创建前读取并预览章节标题，hash 与目标卡一起冻结；文件被改或读不到会被识别为不一致。
- 守卫状态卡：进度、当前任务、最近判定、纠正建议、评估模型 / 耗时 / token，以及暂停 / 恢复。
- 独立评估器只接收冻结目标卡、当前任务和该任务开始后的有界产出片段（最近 4 条助手正文、最近 20 个工具名、主会话写/执行计数、子会话调用数），不接收完整会话历史；评估失败或返回不可解析结果是 `insufficient`，绝不当作通过。

### 安全与边界 / Safety and boundaries

- 0.9.0 严格只观察：不拦截工具、不 steer 会话、不结束轮次；拦截路径（工具守卫、回合收尾拦截、尝试/steer 上限、最终总审计）保留在代码中，留给下一版显式开启。
- 守卫状态只写插件数据目录 `$DSH_HOME/dsh-context-redline/guard/`；不写来源会话日志、不改预设系统提示词或工具定义、不注册模型工具。
- 守卫只对开启它的那个会话生效；没有守卫状态的会话完全不挂运行时上下文、工具守卫或回合监听。
- 暂停 / 恢复只改守卫自己的状态文件，不碰会话日志。

### 依赖 / Dependencies

- 验证基线保持 DSH `0.2.3-alpha.2`（与 0.8.3 / 0.8.4 相同）；Node.js `^24.22.3 || >=26.13.1` 不变。

## [0.8.4] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 修复 / Fixed

- 普通 HTTP 部署（`http://<局域网IP>:<端口>`，非安全上下文）下点开「上下文批改」页签会抛 `crypto.randomUUID is not a function`：`crypto.randomUUID` 只在安全上下文（HTTPS 或 localhost）存在，而锚定会话卡片每次渲染都会生成 operationId。
- 客户端 id 生成改为 `src/client/ids.ts`：优先 `crypto.randomUUID`，非安全上下文回退 `crypto.getRandomValues`，都没有时再回退 `Math.random`；三种路径都产出 RFC 4122 v4 形状，operationId 仍是稳定 UUID。
- 回归覆盖：`tests/client-logic/ids.spec.ts` 钉住三条路径与 v4 形状；`tests/client-ui/child-card.spec.ts` 在缺少 `randomUUID` 的环境里渲染卡片、打开并确认锚定会话（旧实现会以用户看到的同一条错误失败）。

## [0.8.3] — 2026-11-23

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.3-alpha.2 <0.3.0-0`; verified with `0.2.3-alpha.2`. Node.js `^24.22.3 || >=26.13.1`.

### 兼容 / Compatibility

- 验证基线从 DSH `0.2.2-rc.5` 提升到 `0.2.3-alpha.2`（本次实际升级的版本）；开发依赖、对等依赖下限与 Node.js 要求同步到该版本（`^24.22.3 || >=26.13.1`）。
- 核对官方 upgrade guide（`0.2.2-rc.5` → `0.2.3-alpha.2`）：移除的 `ctx.sessionQuery.inspectSession` 本插件未使用（只用 `readSession` 与可选的 `observeSession`），类型检查、构建与全部测试在该版本上通过。
- 系统提示词改为章节更新后，DSH 会把**所有幸存系统消息**拼进请求并按“求和”计价；本插件的系统提示词卡片同步改为同一条规则（与宿主的上下文分解一致）。

### 修复 / Fixed

- 系统提示词不再按“最后一条非空系统消息”计价：发生章节更新时，旧规则会把整份提示词显示成一段增量的 token 数，现在显示所有幸存系统消息之和。
- 系统提示词文本按顺序拼接头部提示词与每条章节更新（每条一次按需读取，失败可重试），不再把一段章节更新当成整份提示词展示。
- DNA 条的系统带取同样的总和；压缩（compaction）遮蔽掉的系统消息同步移出，不再重复计价。
- 持久化状态版本 24 → 25（旧规则算出的数值是错的，缓存行重新 fold）。

## [0.8.2] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 变更 / Changed

- `context-redline-handoff` 强制拆任务：每个里程碑 / 交付物一个独立任务，每个任务至少一个子会话；首条任务从建任务清单开始。
- `context-redline-handoff` mandates task decomposition: one independent task per milestone/deliverable, at least one subagent per task, and the first task starts with building the task list.
- 主会话只规划/分派/审查，不得直接开发、修改或测试，也不得自己连续做多个任务或多个里程碑。
- The main session only plans, dispatches and reviews; it never develops, modifies or tests directly, and never runs several tasks or milestones itself.
- 即使说“过程中不用确认”，拆分与审查也不取消，只取消逐里程碑确认；验收必须包含任务清单、子会话产物与审查记录。
- “No confirmation during the process” waives only the per-milestone confirmation, not decomposition or review; acceptance requires the task list, subagent output and review record.

## [0.8.1] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 修复 / Fixed

- 锚定会话标题不再加 `新对话 ·` 前缀，直接用目标；目标为空时退回首条任务。
- Anchored session titles no longer carry a `新对话 ·` prefix; they use the goal, falling back to the first task.

### 变更 / Changed

- `context-redline-handoff` 内置主会话/子会话分工：主会话只规划、分派、审查，开发与测试修改交子会话；收到的成果必须审查，问题打回或重新分派。
- The `context-redline-handoff` skill embeds role separation: the main session plans, dispatches and reviews only; development and test changes go to subagents; results are reviewed and problems bounced or reassigned.
- UAT 按需判断：UI / 交互 / 视觉改动必须有头 UAT 并复测到无问题；纯后端 / 文档改动写“无需 UAT”及理由。
- UAT is conditional: UI / interaction / visual changes require headed UAT with retests until clean; backend/documentation changes state why no UAT is needed.
- 验收标准保留可检查门：有头 UAT 证据与主会话审查记录；执行纪律写行为约束。
- Acceptance keeps checkable gates (headed-UAT evidence and review record); discipline carries the behavioral constraints.

## [0.8.0] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- `context-redline-handoff` 技能升级为双场景：先推荐迁移或锚定，再输出对应字段。
- The `context-redline-handoff` skill now outputs both handoff shapes, after recommending one.
- 情况 A（迁移）：首条任务 + 每轮运行时规则锚点，最终发送全文由插件拼接；情况 B（不迁移）：首条任务 / 目标 / 验收标准 / 执行纪律。
- Case A (migration): first task + per-request runtime-rule anchor, with the final message composed by the plugin; Case B (fresh): first task / goal / acceptance criteria / discipline.
- 两种场景共用目标、验收、纪律检查；未知信息标“未验证”，不编造。
- Both scenarios share the goal/acceptance/discipline checks; unknown facts stay unverified.

### 边界 / Boundaries

- 技能只输出文本，不建会话、不写文件；不改变趋势、锚定会话或既有数据。
- The skill only outputs text; it creates no session and writes no file, and changes no trend, anchored-conversation or existing data.

## [0.7.0] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 注册运行时技能 `context-redline-handoff`：读取当前对话，输出首条任务 / 目标 / 验收标准 / 执行纪律四段，直接粘贴到「新建带规则的对话」。
- Register a runtime skill, `context-redline-handoff`: read the current conversation and output first task / goal / acceptance criteria / discipline, ready to paste into **New conversation with rules**.
- 技能区分当前里程碑与整个目标，要求验收可执行/可观察，未知信息标“未验证”，不编造。
- The skill separates the current milestone from the whole goal, requires executable/observable acceptance, and marks unknown facts unverified instead of inventing them.
- 通过 `ctx.inject(['skills'])` 可选注册；没有 skills 服务或注册失败都不影响插件其他功能。
- Registered optionally through `ctx.inject(['skills'])`; a missing skills service or a failed registration leaves the rest of the plugin unaffected.

### 边界 / Boundaries

- 技能只输出文本，不建会话、不写文件；不改变趋势、锚定会话或既有数据。
- The skill only outputs text; it creates no session and writes no file, and changes no trend, anchored-conversation or existing data.

## [0.6.1] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 修复 / Fixed

- 从上下文浏览器打开 DNA 时，趋势的「增量」模式没有复位：图上已按 DNA 的总计语义绘制，但「增量」按钮仍然显示选中（仅被禁用）。现在两个 DNA 开关共用一个处理函数，开启 DNA 时同时把趋势复位到「总计」。
- Opening DNA from the Context browser left the trend's Delta mode selected: the chart plotted DNA total semantics while the Delta segment still looked active (only disabled). Both DNA switches now use one handler that parks the trend at Total when DNA turns on.
- 关闭 DNA 时保留当前模式，不额外改写用户选择。
- Turning DNA off preserves the current mode instead of rewriting the user's choice.

### 边界 / Boundaries

- 只改客户端状态同步；DNA 仍是总计语义，DNA + 增量与色带点击跳转仍不在范围内。
- Client-side state sync only; DNA remains total-only, and DNA + Delta plus band click-through remain out of scope.

## [0.6.0] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 趋势 DNA 指纹模式：每根柱子按模型读取顺序拆成逐条色带；系统提示词、工具定义在前，随后是消息。
- Trend DNA fingerprint mode: each bar decomposes into per-item bands in the model's read order — system prompt and tool schemas first, then messages.
- 浏览器的 DNA 开关与趋势开关联动；DNA 开启时增量模式禁用（色带即组成，固定总计语义）。
- The browser DNA switch and the trend switch move together; Delta is disabled while DNA is on (the bands are the composition, so total semantics are fixed).
- 趋势标题移除轮次/刻度读数，与参考插件标题结构同步。
- The trend title drops the turn/scale readout, matching the reference title structure.

### 边界 / Boundaries

- DNA + 增量组合、色带点击跳转到浏览器条目不包含在本版；持久化状态版本保持 24。
- DNA + Delta and band click-through to a browser row are not in this release; the persisted state stays at version 24.
- README 总览截图随标题与开关更新；中英文 README、发布说明与 npm 包内容同步。
- The README overview screenshot follows the title and switch changes; both READMEs, release notes and npm package contents stay synchronized.

## [0.5.0] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 趋势耗时曲线：每步活跃耗时（step 窗口减审批/提问等待）叠加在柱子上，右轴读取；按轮次求和；缺失值断开曲线。
- Trend duration overlay: each step's active time (step window minus approval / Q&A waits) as a curve over the bars, read off the right-hand axis; turn mode sums the steps; a missing figure breaks the line.
- 自适应与耗时合并为一组标题开关；移除聚焦分类副标题；移植 hover 性能修复。
- Adaptive and Duration share one compact title group; the focused-category subtitle is removed; the hover-path performance fix is ported.

### 内部 / Internal

- 请求记录新增 `activeMs`，宿主在 `step/end` 写入；状态版本 23 → 24，旧缓存行从日志重折叠。
- Request records gain `activeMs`, stamped by the Host at `step/end`; the state version moves 23 → 24 so cached rows refold from the log.
- README 总览截图随趋势 UI 更新；中英文 README、发布说明与 npm 包内容同步。
- The README overview screenshot follows the trend UI change; both READMEs, release notes and npm package contents stay synchronized.

### 边界 / Boundaries

- 不包含 DNA 趋势指纹模式、未验收的体检功能或 carrier-seed 实验。
- Excludes the DNA trend fingerprint mode, unaccepted diagnostics and carrier-seed experiments.

## [0.4.1] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 修复 / Fixed

- 修复锚定会话首次创建时报 `anchor start held: prompt-not-persisted` 的假阴性：flush 已确认写入，但查询投影可能短暂滞后；宿主改为有界重读（3 次、200/500/1000ms 退避，最多约 1.7 秒），遇到真实冲突仍立即停止。
- Fix the anchored-conversation false negative `anchor start held: prompt-not-persisted`: flush confirms the append, but the query projection can lag; the Host now re-reads a bounded number of times (3 retries, 200/500/1000 ms backoff, ~1.7 s worst case) and still stops immediately on a real conflict.
- 补齐锚定会话弹窗底栏间距：底栏改为 flex、按钮间 10px，说明文字与按钮之间留出空隙。
- Restore the anchored-conversation dialog footer spacing: flex layout, 10 px between actions, and a gap between the scope copy and the buttons.

### 边界 / Boundaries

- 不改变首次消息字节、运行时快照、台账或回程语义；不新增模型调用。
- First-message bytes, runtime snapshot, ledger and return semantics are unchanged; no model call is added.

## [0.4.0] — 2026-11-22

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 「新建带规则的对话」：不迁移上下文，直接创建独立普通 root 会话；首条任务 + 目标/验收/纪律快照，无回程。
- "New conversation with rules": creates an independent ordinary root session without migration; first task plus a goal/acceptance/discipline snapshot, with no return path.
- 目标默认跟随首条任务；快照在确认前逐字预览、创建后冻结。文本不变不重复写入，压缩后自动重新声明。
- The goal follows the first task; the snapshot is shown verbatim before creation and frozen afterwards. Unchanged text is not rewritten and is re-declared after compaction.
- 同一 `operationId` 重试只创建/投递一次；不读也不写来源会话日志。
- Retrying the same `operationId` creates and delivers only once; the source session log is neither read nor written.

### 边界 / Boundaries

- 只影响这一个新对话，不改 DSH 原生新建对话、其他会话或其他工作区；不调用模型生成内容。
- Affects only that new conversation; leaves DSH's native new-conversation flow, other sessions and other workspaces untouched; no model-generated content.
- 自动化回归不代表生产人工验收；不包含未验收的体检功能和 carrier-seed 实验。
- Automated regression does not constitute production manual acceptance; excludes unaccepted diagnostics and carrier-seed experiments.

## [0.3.0] — 2026-11-21

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 锚点新增「每轮运行时规则」方式：不写进首条消息，而是通过 `systemPrompt.context` 注册为承载会话的运行时上下文。文本不变不重复写入，压缩折叠后自动重新声明并声明取代旧版本。
- New "per-request runtime rule" anchor mode: kept out of the first message and registered through `systemPrompt.context` for the carrier. Unchanged text is not rewritten; after compaction it is re-declared with a supersession notice.
- 该方式默认关闭、必须显式选择；锚点原文与指纹写入台账，恢复时按同一文本重新注册。空锚点不能选择；改锚点或改方式会使旧确认失效。
- Off by default and explicitly selected; the anchor text and fingerprint are frozen in the ledger and re-registered on recovery. Empty anchors cannot select it; changing the anchor or mode invalidates an old confirmation.

### 边界 / Boundaries

- 运行时规则只作用于本插件创建的承载会话，不是预设系统提示词或工具定义；不调用模型、不摘要、不改写，来源会话保持 append-only。
- The runtime rule applies only to the carrier this plugin creates; it is not a preset system prompt or tool definition, involves no model call, summary or rewrite, and leaves the source session append-only.
- 保留 0.1.x / 0.2.0 的模型 / 预设读取、异步投影句柄与工具结果历史修复；不包含未验收的体检功能和 carrier-seed 实验。自动化回归不代表生产人工验收。
- Retains the 0.1.x / 0.2.0 model/preset reads, asynchronous projection handle and tool-result history fixes; excludes unaccepted diagnostics and carrier-seed experiments. Automated regression checks do not constitute production manual acceptance.

## [0.2.0] — 2026-11-21

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 新增 / Added

- 确认框新增可选的「锚点」：人写的关键词或硬约束，原样放在首条消息的开头和结尾各一次，用来抵抗长会话里的注意力稀释。
- Optional "anchor" in the confirmation box: human-written keywords or hard constraints, placed verbatim at the start and end of the first message to resist long-context attention dilution.
- 锚点进入确认项、最终发送全文和确认指纹；改动锚点会要求重新确认。空锚点与 0.1.3 的首条消息逐字节相同。
- The anchor is part of the confirmation items, the final message and the confirmation fingerprint; changing it requires re-confirmation. An empty anchor keeps the 0.1.3 first message byte-identical.

### 边界 / Boundaries

- 锚点不调用模型、不做摘要或改写，也不进入系统提示词或工具定义；来源会话仍保持 append-only。
- The anchor involves no model call, summarization or rewrite, and never enters the system prompt or tool definitions; the source session stays append-only.
- 保留此前的模型 / 预设读取、异步投影句柄与工具结果历史修复；不包含未验收的体检功能和 carrier-seed 实验。自动化回归不代表生产人工验收。
- Retains the model/preset reads, asynchronous projection handle and tool-result history fixes; excludes unaccepted diagnostics and carrier-seed experiments. Automated regression checks do not constitute production manual acceptance.

## [0.1.3] — 2026-11-21

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0`; verified with `0.2.2-rc.5`. Node.js `>=24.9.0`.

### 变更 / Changed

- 验证基线提升到 DSH `0.2.2-rc.5`（现为 npm `latest`）；开发依赖与对等依赖下限同步，Zod 4.6.6 与 `dsh-error` 对等依赖保持不变。
- Move the verified baseline to DSH `0.2.2-rc.5` (now npm `latest`); synchronize development/peer dependency floors while keeping Zod 4.6.6 and the `dsh-error` peer.
- rc.5 仅调整 DeepSeek 模型的服务端搜索策略，未修改本插件使用的 Session Query、Agent、预设、工作区、会话投影与 Client 插槽接口。
- rc.5 only adjusts DeepSeek models' server-side search strategy; the Session Query, Agent, preset, workspace, projection and Client slot interfaces used here are unchanged.
- 保留此前的模型 / 预设读取、异步投影句柄和工具结果历史修复；支持下限随验证基线上移，旧 DSH 用户可继续使用 0.1.2。
- Retain the model/preset reads, asynchronous projection handle and tool-result history fixes. The supported floor moves with the verified baseline; older DSH users can stay on 0.1.2.

本次仍为兼容性补丁，不包含未验收的上下文体检、carrier-seed 实验或其他未发布功能。自动化回归不代表生产人工验收。
This remains a compatibility patch and excludes unaccepted context diagnostics, carrier-seed experiments and other unpublished features. Automated regression checks do not constitute production manual acceptance.

## [0.1.2] — 2026-11-18

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.4 <0.3.0-0`; verified with `0.2.2-rc.4`. Node.js `>=24.9.0`.

### 变更 / Changed

- 验证基线提升到 DSH `0.2.2-rc.4`，包含其 Zod 4.6.6 与新增的 `dsh-error` 对等依赖；类型检查、全量测试与构建均以该版本依赖完成。
- Move the verified baseline to DSH `0.2.2-rc.4`, including its Zod 4.6.6 and the new `dsh-error` peer; typecheck, the full test suite and the build run against that dependency set.
- 0.2.2-rc.2 至 rc.4 未移除本插件使用的公开接口；会话批量追加与更明确的工具错误类型不影响现有只读、台账和回程路径。
- DSH 0.2.2-rc.2 through rc.4 removed no public interface this plugin uses; batched event append and clearer tool error types do not affect the read-only capture, ledger or return paths.
- 保留 0.1.1 的模型 / 预设读取、异步投影句柄与工具结果历史修复；支持范围下限随验证基线上移，旧 DSH 用户可继续使用 0.1.1。
- Retain the 0.1.1 model/preset reads, asynchronous projection handle and tool-result history fixes. The supported floor moves with the verified baseline; older DSH users can stay on 0.1.1.

本次仍为兼容性补丁，不包含未验收的上下文体检、carrier-seed 实验或其他未发布功能。自动化回归不代表生产人工验收。
This remains a compatibility patch and excludes unaccepted context diagnostics, carrier-seed experiments and other unpublished features. Automated regression checks do not constitute production manual acceptance.

## [0.1.1] — 2026-11-04

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.2-rc.1 <0.3.0-0`; verified with `0.2.2-rc.1`. Node.js `>=24.9.0`.

### 修复 / Fixed

- 读取会话当前的模型选择，不再把启动配置误当成用户切换后的模型；未指定推理等级不继承旧值。承载会话恢复时按实际当前模型验证，配置不一致或未知则停止投递。
- Read the Session's current model selection instead of stale startup options. Omitted reasoning effort stays at the model default. Carrier recovery validates the effective route and refuses mismatched or unknown selections.
- 读取会话当前已记录的预设，不再优先使用创建时固定头信息；未知预设不猜测。
- Read the recorded preset selection instead of the immutable creation header; never guess an unknown preset.
- 等待异步会话投影注册完成后再启用详情读取，使用保留的投影句柄而非弃用的按 key 读取。
- Await asynchronous projection registration before exposing detail reads, and retain the projection handle instead of using deprecated registry key reads.
- 修复新版工具结果历史详情丢失正文与错误状态的问题，同时保留旧日志格式读取。
- Preserve current tool-result history content, call identity and failure status while continuing to read legacy log shapes.
- 开发依赖、Node.js 要求、中英文文档和 npm 包支持范围同步；GitHub Release 必须等待 npm 发布成功。
- Synchronize development dependencies, Node.js requirements, bilingual documentation and npm support metadata; create the GitHub Release only after successful npm publication.

本次仅发布兼容性补丁，不包含尚未验收的上下文体检、carrier-seed 实验或其他未发布功能。自动化回归不代表生产人工验收。
This compatibility-only patch excludes unaccepted context diagnostics, carrier-seed experiments and other unpublished features. Automated regression checks do not constitute production manual acceptance.

## [0.1.0] — 2026-10-15

**兼容性 / Compatibility:** DeepSeek Harness `>=0.2.1-alpha.2 <0.3.0`.

### 新增 / Added

- 可编辑、可删除的上下文迁移副本；本地保存不改来源会话。
- 在当前工作区创建零历史普通根会话，不继承 fork 历史。
- 可直接编辑最终发送全文，并选择新会话模型与推理等级。
- 固定 ID 持久台账、精确字节校验、崩溃恢复和自动原样回程。
- 混合文字 / 图片消息迁移文字并明确报告遗漏图片。
- **上下文体检 V1（本次已实现，随本版本发布）**：在上下文浏览器与承载会话卡之间新增一张「上下文体检」卡，按固定规则 D01–D07 做确定性只读检查（容量提醒、大块纯文本、完全重复的注入材料、当前工具结果占比、图片遗漏、迁移阻断、未知 / 未覆盖），每条发现给出证据、完整来源身份与定位 / 按身份读全文入口。
- 体检决定是**用户逐条明确操作**的插件本地决定：`本次不迁移`（trim，先二次确认精确 sourceKey 与完整正文）、`保留，不采纳建议`（keep）、`忽略这条发现`（dismiss）、撤销单条、清除该会话全部体检决定。

### 安全与恢复 / Safety and recovery

- 删除项不进入新会话，来源日志保持 append-only。
- 工具结果必须匹配原调用；未知媒体和文件附件不会静默丢失。
- 同一 request ID 必须匹配精确正文，并在 flush 后由冷日志证明持久化。
- unknown 状态不重发；损坏台账、配置或回程指纹会停止执行。
- 新会话配置与来源会话回程恢复配置分开冻结。
- 体检读取**零副作用**：不写会话日志、不改普通草稿、不创建会话、不调用模型 / embedding / 外部判官，也不注册任何模型工具；只有人明确的 trim / keep / dismiss 才落成插件本地决定。
- 未接受的建议**不改变投递**；`忽略` 只隐藏发现，既不是保留也不进 delivery；最终确认的全文仍是唯一投递权威。
- 覆盖不完整或决定过期时报告只读：不能接受新的「本次不迁移」，界面写明理由，且没有「沿用旧报告」按钮。
- 体检报告不含健康评分，也不对账单 / token 节省作任何承诺；8192 是纯文本码点提示（不是 token，也不是"无用"判决），D01 的 80% / 95% 只是容量提醒，读不到的测量显示"未知"而不是 0。
- 确认前体检决定变化会使旧确认失效；已授权恢复只重放冻结输入，绝不重跑体检。

### 界面 / UI

- 上下文统计、趋势、事件、七类浏览器与普通承载会话索引。
- 行下全文编辑、可逆删除、最终全文编辑器。
- 与 DSH 输入框一致的一行模型 / 推理等级浮动选择器。
- 体检卡：运行 / 重新体检、覆盖与未知说明、high→notice→info 稳定排序、首屏最多 20 组 + 显示更多、定位失败解释与按身份读全文、裁剪被人工编辑覆盖的提示。
- 深浅主题、窄屏布局和 CSS 命名空间隔离。

### 许可 / License

- 原创代码采用 MIT。
- 复制自 `dsh-context` 的部分保留 Apache-2.0。
- 详见 `NOTICE`、`LICENSE-Apache-2.0` 和 `UPSTREAM.md`。

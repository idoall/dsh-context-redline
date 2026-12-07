> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# 上下文体检 V1：执行清单、TDD 与新窗口交接

状态：**C00–C20 全部实施完成，自动化交付已完成**；生产视觉/真实会话验收仍待用户执行。本地 `lib/` 已重建，但**没有**重启生产、没有提交、没有发布。

需求以 [V1 合同](<19-context-diagnostics-v1.md>) 为准；现有基础以 [AGENTS.md](<../AGENTS.md>) 和 [迁移](<13-context-migration.md>) / [注入边界](<14-system-prompt-and-injection.md>) / [生命周期](<15-carrier-lifecycle.md>) 为准。本文只约束上下文体检 V1，不复活已删除的旧 docs/00–11 或历史记忆里的任务。

## 1. 一次确认的执行协议

用户复制第 8 节提示词即授权本仓库 V1 开发、测试、构建与文档同步。开始后不在每张卡结束时重复问“是否继续”。实现细节可在合同范围内自行决定，但不得改规则阈值、授权边界、写入对象、scope 或验收标准。

- 第一件事读 git status/diff，保留现有未提交内容。文档制定时基线为 `M vitest.config.ts`、`?? tests/spike/`，只作参考，新窗口以实际为准；不 reset/clean/stash/删除用户改动。
- 每张卡开始先读相关代码/测试，再建立 todo；有依赖不能抢跑。多 agent 只分配不重叠写域，最后由 Lead 集成审查。
- 在本文件维护勾选、结果与证据；todo 是运行进度镜像，不替代持久记录。
- 已授权任务应持续到代码和自动化验收完成；恢复窗口先读证据，接着未完成卡，不重复设计或重新问授权。
- 不得利用“一次确认”执行 commit/push/tag/publish/install_bundle/profile 修改/生产重启；生产真实会话只能经现有用户确认框。
- 外部权限拒绝、缺依赖无法安装、平台契约缺失、用户改动冲突，或必须改变产品范围：停止受影响分支，报告具体 blocker；能独立继续的卡继续。不得绕过 sandbox 或静默改另一插件。
- 完成自动化后停止。生产视觉/真实操作仍未验收就记“待用户验收”，不创建轮询目标、不代用户点击真实投递确认，不写成全部通过。

## 2. TDD 流程（每张行为卡必须遵守）

1. 写一个针对该卡合同的测试，运行对应命令，记录**预期断言失败**（导入/语法/环境失败不是有效红灯）。
2. 最小实现，绿灯。
3. 增加表中负例/对抗用例，再绿灯。
4. 运行该层全部测试，检查 diff；不放宽断言、不加 skip/todo 掩盖失败。
5. 记录具体命令、退出码、测试数、关键断言/测试名称和日志路径；不得只写“已测”。
6. 完成依赖后再进入下一卡。文档/静态配置卡可做一致性检查，标明“不适用行为红灯”，不得假造。

测试路径使用当前四条产品 lane，不修改现有 spike 配置。新增文件必须真的被 include 匹配。优先以下命令：

```sh
./node_modules/.bin/vitest run --project edit
./node_modules/.bin/vitest run --project channel
./node_modules/.bin/vitest run --project client-logic
./node_modules/.bin/vitest run --project client-ui
```

## 3. 全量实施工作项

新增文件是预期落点，不是现有文件断言。若仅为模块提取而调整落点，先在本表记录等价职责和原因，不可改变需求。

| 勾选 / ID | 依赖 | 工作与主要文件 | 红灯/负例及完成验收 |
|---|---|---|---|
| [x] C00 | 无 | 读合同、当前 status/diff、现有四 lane；建立 todo、基线记录 | 保存初始改动清单、基线命令退出码；用户 spike 不动 |
| [x] C01 | C00 | 加载 cordis-plugin-development / agent-experience；Inspect list + 精确查询 Session Query、projection、现有 channel/Client props；记录实际 DSH 版本 | 证明确切 capture/lease API 与 dispose；不存在则明确 blocker，禁止猜 API；不查询业务 session 正文作测试 |
| [x] C02 | C01 | `src/shared/redline-diagnostics.ts` 类型/规则版本/验证器；`tests/edit/diagnostic-contract.spec.ts` | 非有限值、负数、非法 identity、unknown≠0、全局与条目证据差异；strict parse |
| [x] C03 | C02 | `src/host/redline-diagnostics.ts` 稳定观察，复用/提取 capture；`tests/channel/diagnostic-capture.spec.ts` | surface 与 log 换代、lease dispose（成功/失败/取消）、缺服务、冷/运行状态、body 非 preview、非单调 seq；一次报告不混切 |
| [x] C04 | C03 | capture coverage 与 blocker 扫描；同上测试 | 2000/2001、4 MiB边界、大单条不截半条；unsupported媒体/孤立tool仍可给诊断但 carrier严格拒绝；incomplete禁止裁剪 |
| [x] C05 | C02 | `src/redline/diagnose.ts` D01/D02/D04/D07；`tests/edit/diagnose.spec.ts` | 80/95%、0窗口/unknown、8192/8193 Unicode码点、emoji、同口径50%、不修改输入、确定排序 |
| [x] C06 | C03,C05 | D03完全重复与D05/D06；扩展 diagnose 测试 | 相同producer全文才组；不同角色/producer/空白/reasoning/媒体/未知producer均不误合并；hash碰撞仍做全文相等；已deleted不参与 |
| [x] C07 | C06 | 读API与错误码：`redline-channel.ts`、共享errors；`tests/channel/diagnostics.spec.ts` | `diagnostic.read` 无写文件、无agents/llm/compaction调用；并发合并、失效、未知状态可见；返回不泄露无关会话 |
| [x] C08 | C02 | 决定纯状态机与parse；`tests/edit/diagnostic-decisions.spec.ts` | trim/keep/dismiss/clear、重复幂等、版本stale、损坏/错session/未知schema拒绝；dismiss不影响迁移 |
| [x] C09 | C08 | `redline-diagnostic-store.ts` 原子存储；`tests/channel/diagnostic-store.spec.ts` | 临时测试目录；CAS双客户端、并发、不安全ID、写失败原值仍存、损坏不空表；无普通draft写入 |
| [x] C10 | C07,C09 | `diagnostic.decide/clear` Host handlers | forged finding/sourceKey/revision、foreign session、incomplete、turnOpen/notLive、stale source/draft；服务端重验；实际只写plugin数据 |
| [x] C11 | C06,C08 | manifest 合并与人工优先级；`tests/edit/manifest.spec.ts` | 全优先级矩阵；edited+trim保留编辑，deleted+keep仍删除；deleted-only墓碑不能用空正文覆盖原文；未处理/dismiss零变化 |
| [x] C12 | C10,C11 | carrier plan接线/计数/确认token；`tests/channel/diagnostic-carrier.spec.ts` | 决定改动使旧确认失效，missing/stale不误裁剪；source/draft/decision一致；统一临界区防TOCTOU |
| [x] C13 | C12 | carrier冻结兼容/恢复；现有carrier tests及shared类型 | confirm后再改决定不改变executionInput；旧ledger可读；恢复不诊断；固定ID、零seed、模型隔离、结果归属和自动回程回归全绿 |
| [x] C14 | C07,C10 | `src/client/redlineDiagnostics.ts`、wire shape与状态；`tests/client-logic/diagnostics.spec.ts` | HTTP/RPC失败细节、切会话迟到结果、重复点击、stale disable、revision冲突、无轮询 |
| [x] C15 | C14 | `components/diagnostics.tsx`只读卡与定位；`tests/client-ui/diagnostics.spec.tsx` | 所有7状态、证据与覆盖、20组显示更多、定位失败可解释、原文展开、无健康分/无虚假省钱 |
| [x] C16 | C15,C12 | 用户本地决定交互；同UI测试、`childCard.tsx`确认统计 | 逐条接受二次局部确认、keep/dismiss/撤销区别；取消零写；edited覆盖trim提示；最终文本手改后统计降级 |
| [x] C17 | C16 | 集成 `contextView.tsx`、styles、i18n；已有contextView/browser测试 | 浏览器→体检→carrier顺序；其他卡不消失；键盘/焦点/aria、深浅色、窄屏；无 Client→Host/redline runtime import |
| [x] C18 | C17 | 同步现有demo fixture与检查，隔离UI自动验证 | 用合成会话fixture覆盖empty/error/stale/incomplete/重复/裁剪；不得为此启动替代生产服务器；不写真实Session |
| [x] C19 | C13,C18 | README中英文、用户指南、迁移/生命周期、CHANGELOG未发布段；脚本docs检查纳入本文档 | 已实现/未实现区分；新增local决定边界明确；不改发布版本/兼容范围；本地链接与双语一致 |
| [x] C20 | C19 | 全量门禁、负例审查、最终diff与交接记录 | 第5节全跑；失败不跳过；确认未改其他插件、profile、spike、许可证；剩余人工验收单独列 |

**C00–C20 全部是范围内工作，不得只完成诊断函数就收工；也不得把后续 AI 重建/历史搜索/continuity算进来。**

## 4. 核心防漂移验收矩阵

| 风险 | 必须有的断言 |
|---|---|
| “只读”偷偷写 | read调用期间拦截fs写、agents.create/followup、Session.append、llm和compaction，全部0次 |
| 一开页面就裁剪 | 未处理报告对默认 manifest delivery 和最终字节零影响 |
| 重复判断误伤 | 相同正文不同session/role/producer不合并；有图/未知块不按纯文本重复 |
| 将大块当无用 | 大块只给事实信号，无自动trim，无一键批量保留最新 |
| 旧建议跨版本生效 | 修改来源/草稿/规则即stale；写与confirm重新核验；缺版本拒绝 |
| 并发丢决定 | 两客户端同revision一成功一conflict；重复提交同状态幂等 |
| 身份串会话 | sourceKey含sessionId/type/seq；foreign目标拒绝；切会话迟到响应无影响 |
| 不完整数据假装健康 | 超限/身份不可核验显式incomplete并禁止接受裁剪；仅缺测量标unknown，不阻断完整核验的条目决定；仍可现有人工编辑 |
| 工具配对/媒体绕过 | 体检报告错误不放宽现有carrier严格捕获；纯图片不生成空段 |
| 人工编辑被建议覆盖 | deleted > keep > edited > accepted trim；删除墓碑非编辑正文 |
| 最终文本与统计矛盾 | 手改后仍逐字投递；条目统计注明仅默认方案参考；不承诺实际token节省 |
| 恢复重新计算 | 已授权ledger固定正文；后续草稿/诊断变化与恢复投递无关 |
| 老版本损坏 | 无诊断功能的旧草稿/ledger与既有carrier流程回归；不强行迁移draft schema |
| 权限漂移 | 无新模型工具、无全局启用、无session rewrite/seed/rollover/LLM网络调用 |

## 5. 自动化完整门禁

先基线，后每卡TDD，最后按 [AGENTS.md](<../AGENTS.md#L42-L62>) 完整执行。已有依赖可先跑基线；需要 `pnpm install` 时限制在本仓库，不升级版本或悄悄修改锁文件，遇权限/网络拒绝如实报告。

```sh
pnpm install
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/oxlint
./node_modules/.bin/tsdown
./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui
./node_modules/.bin/vitest run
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

构建会更新本地 lib（允许），可能影响链接profile后续加载；不得声称构建自动更新生产。禁止 clean-lib。每个命令看退出码，失败记录原因/修复/复跑；基线已有失败可标原有但不能宣称全绿。不得跳过失败项、降低覆盖要求或放宽原有 namespace/CSS/文档断言以凑绿灯。新增文件/路由语义需要同步现有门禁白名单时，保留原约束并加正反测试。

## 6. 完成定义与停止条件

### 自动化交付完成

- C00–C20 全部有证据（不是只把 `[ ]` 改 `[x]`）。
- 范围内功能在fixture中形成“读→发现→人工决定→plan→confirm→恢复”的闭环。
- 全门禁通过；或明确存在环境阻断，此时状态为 blocked/未完成，不冒充完成。
- 中英文文档同步，既有产品边界未改变，无未经授权副作用。
- 最终答复包含改动摘要、测试汇总、已知限制、用户验收步骤；不发布、不提交。

### 用户生产验收（不属于一次开发授权的自动执行）

用户自行在需要时重启生产，刷新已有GUI。人工检查：体检卡布局、真实条目定位、接受/拒绝/撤销、来源变化失效；最后由用户本人在原有确认框决定是否创建真实carrier。用户未验收只能写“自动化交付完成，生产验收待进行”。

未来路线不自动启动。没有必要为不相关旧注释或其他插件启动修复；记录发现即可。涉及本次读写语义的误导注释应随对应代码局部更新。

## 7. 执行证据日志（实施者填写）

**开工基线**：工作区 `/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline`；HEAD `27864bc`；DSH 运行时 `0.2.1-alpha.5`（profile `web`）；插件 `dsh-context-redline@0.1.0`。
初始 dirty（**全部保留**）：`M AGENTS.md`、`M README.md`、`M README.zh.md`、`M vitest.config.ts`、`?? docs/16-*`、`?? docs/17-*`、`?? tests/spike/`。
保护校验（开工前 → 交付时逐个比对）：`tests/spike/carrier-seed.spec.ts` md5 `628e591a63c6fc7240600ae4cd7cb86a`；`vitest.config.ts` md5 `972ccba8dbc80b9165d930b0b0273ea8`。两者在 C20 复核时仍逐字节相同。
基线门禁：`./node_modules/.bin/vitest run` → **exit 0**，`Test Files 107 passed`、`Tests 1626 passed`（日志 `/tmp/redline-baseline/vitest-full.log`）。

每完成一张卡追加：

```text
C00 | 2026-10-17 | 完成
修改文件：无（只做基线记录）
红灯：N/A（基线卡）
绿灯：./node_modules/.bin/vitest run → exit 0；Test Files 107 passed；Tests 1626 passed
负例：N/A
回归：git status --porcelain=v1 记录初始 dirty 清单；md5 记录 vitest.config.ts 与 tests/spike/carrier-seed.spec.ts
审查：未运行 reset/clean/stash；未触碰用户 spike

C01 | 2026-10-17 | 完成
修改文件：无
红灯：N/A（核验卡）
绿灯：cordis_inspect_list + cordis_inspect_query(host/Service, service=sessionQuery) 取证；DSH 0.2.1-alpha.5
  证实的捕获契约：observeSession(sessionId, {signal?, projectionMode:'all'|'none'}) → SessionObservation（Disposable：
  source/header/inheritedEventCount/events/cursor/revision/projections?/retain()）；必须 dispose。
  同口径计量：ctx.get('tokenMeter').measure(session) → {totalTokens, surfaceTokens, nodes[{seq,tokens,heuristicTokens}]}；
  窗口来自 token-meter 的 contextPressure 投影（{contextWindow?, pressureTokens?, surfaceTokens}）。
  活会话：ctx.get('sessions').get(id)（SessionStore）；有活 Agent：ctx.get('agents').get(id)。
负例：未查询任何业务 session 正文；未猜 API（不存在的服务不写）
审查：只读核验，无副作用

C02 | 2026-10-17 | 完成
修改文件：src/shared/redline-diagnostics.ts（新增）、src/shared/redline-errors.ts（新增 6 个稳定码）、tests/edit/diagnostic-contract.spec.ts（新增）
红灯：变异 A —— 把 `value === null` 折叠成 0（错误地把"未知"当 0）：`vitest run --project edit tests/edit/diagnostic-contract.spec.ts` → exit 1，
  失败断言 `expected +0 to be null`（测试名：keeps unknown measurements as null and never folds them to zero）
绿灯：同命令 → exit 0；Test Files 1 passed；Tests 17 passed
负例：非有限/负数/小数测量值拒绝；悬空 identity 拒绝；全局发现无证据拒绝、有证据接受；跨 session 拒绝；未知 schema 拒绝；
  覆盖不完整却自称完整拒绝；决定文件坏 JSON/未知 schema/串会话/重复身份/未知 rules 拒绝
回归：./node_modules/.bin/tsc --noEmit → exit 0；./node_modules/.bin/oxlint → 0 warnings 0 errors
审查：src/shared/redline-diagnostics.ts 无 node:/DOM/React；指纹与 manifestKeyOf 由测试交叉断言（客户端 bundle 不能 import src/redline）

C08 | 2026-10-17 | 完成
修改文件：同上（决定状态机与线形状在同一共享文件内）
红灯：变异 —— stale 决定仍返回 trimmed：同命令 → exit 1，失败断言
  `expected { stale: true, …(3) } to deeply equal { stale: true, trimmed: [], …(2) }`（测试名：invalidates the whole decision set when rules, source, draft or report move）
绿灯：explicit+限 verify → 17 passed
负例：重复同状态幂等（不 +1 revision、不改时间）；trim→keep→clear 单调递增；clear 不存在的 key 零副作用；dismiss 只进 dismissed、不进 kept/trimmed；纯函数不改输入
回归：同 C02
审查：`dismiss` 不能改变 delivery 有专门断言；reportRevision 改为可选（carrier.plan 只证明 source/draft/rules 三个版本）

C12 | 2026-10-17 | 完成
修改文件：src/host/redline-channel.ts、src/shared/redline-carrier.ts、tests/channel/diagnostic-carrier.spec.ts（新增）
红灯：变异 A —— 把"没有决定文件"当成"决定过期"：`vitest run --project channel tests/channel/diagnostic-carrier.spec.ts` → exit 1，
  失败断言 `- false + true`（测试名：with no decision file the preview is byte-identical to the pre-diagnostics behaviour）；
  变异 B —— `kept` 取自 manifest 默认保留而不是明确决定：→ exit 1，3 条失败（同上 + an accepted trim… + an explicit keep still loses to a delete…）。日志 /tmp/redline-baseline/c12-red.log
绿灯：同命令 → exit 0；Test Files 1 passed；Tests 10 passed
负例：stale 决定不裁剪且报 stale；坏决定文件拒绝 plan（diagnosticCorrupt）而不是静默忽略；删除仍大于明确保留；
  人工编辑覆盖已接受裁剪后该裁剪不计入有效裁剪；只加 dismiss（manifest 指纹逐字不变）也让旧确认被拒
回归：./node_modules/.bin/vitest run --project channel → 既有 7 文件 80 测试全绿（我的新文件另计）；tsc/oxlint 对我改动的文件干净
审查：plan/start 都在同一把 withSessionLock 内重验；确认 token 增加可选 diagnosticRevision；未接受的建议零 delivery 影响

C13 | 2026-10-17 | 完成
修改文件：src/shared/redline-carrier.ts（executionInput.diagnosticRevision 可选 + 校验）、tests/channel/diagnostic-carrier.spec.ts
红灯：同上（冻结/恢复两条断言在 C12 的红灯运行中一起变红过）
绿灯：carrier-freeze 两条断言绿：确认后把决定文件写坏、再删掉，重放同一 token 仍复用冻结 operation（creates 仍为 1、followups 仍为 1、正文逐字相同）
负例：旧 ledger（没有 diagnosticRevision 字段）仍能 parseCarrierOperation 通过并可读；空串是合法值（"本次没有有效决定"）
回归：./node_modules/.bin/vitest run --project channel → 既有 carrier.* 全绿
审查：恢复只重放 executionInput，不重跑诊断；固定 ID/零 seed/结果归属/自动回程路径未改

C03 | 2026-10-17 | 完成（host-capture）
修改文件：src/host/redline-diagnostics.ts、tests/channel/diagnostic-capture.spec.ts
红灯：./node_modules/.bin/vitest run --project channel tests/channel/diagnostic-capture.spec.ts → exit 1，28 failed | 3 passed (31)（真实断言失败，不是导入错误）
绿灯：同命令 → exit 0，31 passed
负例：lease 在成功/header 不符/events getter 抛错/取消前/取消中都被 dispose；无 sessionQuery → diagnostic-unavailable；冷会话 → live:false + not-live；轮次未闭合 → turnOpen:true；非单调 seq、cursor≠末条 seq、非法 seq/type → coverage.complete:false + identity-unverified；header id 不符 → diagnostic-changed；>80 字全文与段落分隔逐字保留（绝不是 80 字预览）
回归：./node_modules/.bin/vitest run --project channel → exit 0
审查：一次捕获一个 lease；非抛错扫描只影响体检，carrier 严格捕获不变

C04 | 2026-10-17 | 完成（host-capture）
修改文件：同上
红灯：同 C03（边界与阻断断言在其中一起变红）
绿灯：同 C03（31 passed）
负例：2000 完整 vs 2001（checked 2000 / unchecked 1 / event-limit-exceeded）；恰好 4 MiB 完整 vs 4 MiB+1（checked 0、不留半条、text-limit-exceeded）；超大条目出现后保留已完好的行并干净停止；`file` 块 → 条目 hasRejectedMedia + unsupported-media 阻断，而同一输入下 captureEventSourceSnapshot 仍抛错；孤立 tool result → 标记 + unpaired-tool-result + 严格捕获仍抛错；图片计数不拒绝；测量缺失一律 null（no-token-meter / no-context-window）；计量服务的 node 切面与观察不一致 → null，绝不猜
回归：同上
审查：incomplete 只读；未静默截断；未把"缺测量"说成"全文检查不完整"

C07 | 2026-10-17 | 完成（host-capture 实现，Lead 补并发合并）
修改文件：src/host/redline-diagnostic-ops.ts、tests/channel/diagnostics.spec.ts、src/host/redline-diagnostics.ts（Lead：in-flight 读写合并）、tests/channel/diagnostic-capture.spec.ts（Lead：4 条合并断言）
红灯：./node_modules/.bin/vitest run --project channel tests/channel/diagnostics.spec.ts → exit 1，27 failed | 1 passed (28)；
      并发合并（Lead 补卡）红灯：关掉合并后同命令（capture 文件）→ exit 1，2 failed（"the overlapping reads shared one capture"、"the failure was shared, not retried twice"）
绿灯：diagnostics.spec.ts → exit 0，28 passed；capture 文件 → exit 0，35 passed（31+4 条合并断言）
负例：冷读后 home 目录仍为空且审计为 {sessionWrites:0, agentCalls:0, llmCalls:0, compactionCalls:0}；已有草稿+决定文件时读后两者逐字节不变；report.draftRevision === draftRevisionOf(sessionId, table)；stale 条目仍可见且 stale:true、revision 保留；别的会话的文件不泄漏；坏文件 → diagnostic-corrupt；无 sessionId → bad-request；无观察服务 → diagnostic-unavailable。合并语义：并发无 signal 的两读只观察一次、只 dispose 一次；**settle 后再读必须重新捕获（不是缓存）**；带 signal 的调用不参与合并、各持一个 lease；合并出的失败槽位会释放，不会永久毒住该 session
回归：./node_modules/.bin/vitest run --project channel → exit 0
审查：`docs/19` §4.3 的"并发读取合并；失效后重新捕获"由 Lead 补实现（in-flight 合并、非缓存；带 signal 显式退出合并）；读取仍然零写

C09 | 2026-10-17 | 完成（host-capture）
修改文件：src/host/redline-diagnostic-store.ts、tests/channel/diagnostic-store.spec.ts
红灯：stub store → exit 1，14 failed | 1 passed (15)
绿灯：同命令 → exit 0，15 passed
负例：缺失=空集且不创建任何东西；坏 JSON/未知 schema/串会话一律拒绝；**rulesVersion 变化 = 可读且 stale**（原先被当 corrupt 拒掉，见下"对抗式审查修复 D2"）；缺 rulesVersion 仍拒绝；写失败保留上一版字节；两个 store **实例**也串行（revision 1→2，两个 key 都在）；重复同状态=不写、不 +1 revision；updater 不恰好 +1 → 'updater'；改 sessionId → 'identity'；mutate 拒绝坏文件；不安全 session id 无法逃出数据目录；普通草稿 v1 从不被创建/读取/写入（字节相同 + fs 间谍对草稿路径零调用）
回归：同上
审查：临时文件 + fsync + rename + 目录 fsync；CAS 在每会话队列内；与草稿文件不同名，互不覆盖

C10 | 2026-10-17 | 完成（host-capture）
修改文件：src/host/redline-diagnostic-ops.ts、tests/channel/diagnostics.spec.ts
红灯：stub handlers → exit 1，27 failed | 1 passed (28)
绿灯：同命令 → exit 0，28 passed
负例：合法 trim 只写决定文件（会话日志与草稿不动）；重复提交 → changed:false 且 revision 不变；expectedDecisionRevision 过期 → diagnostic-conflict 且被拒的写不落地；reportRevision 不符 → diagnostic-changed 且零写；伪造 findingId → invalid-target；伪造/外部/畸形 sourceKey → invalid-target；**incomplete 上 trim → diagnostic-incomplete 且不建文件，而 keep 仍允许**；伪造 action / 缺 CAS → bad-request；对"报告级"发现做 keep → invalid-target；notLive 与 turnOpen 拒绝；stale 作用域刷新 revision 单调且旧 trim 不复活；逐 key clear；坏文件不被清掉
回归：同上
审查：所有目标都在服务端用同一份新报告重验（finding id + sourceKey + revision），不信任客户端；六种稳定码都可达

C05 | 2026-10-17 | 完成（diagnose-core）
修改文件：src/redline/diagnose.ts、tests/edit/diagnose.spec.ts
红灯：./node_modules/.bin/vitest run --project edit tests/edit/diagnose.spec.ts → exit 1，20 failed | 6 passed (26)（骨架返回零发现，是行为红灯而非导入失败）
绿灯：同命令 → exit 0，26 passed
负例：80%/79.9% 与 95%/94.9% 边界；window=0 → D07 windowNotPositive 且不给比例；null 占用/窗口保持 null（根本不出现比例证据）；单位/快照不一致不做除法；emoji 8192 vs 8193 码点（16384 UTF-16 单元）；正文+reasoning 相加；已删除/不可迁移条目不参与 D02/D03/D05；D04 50%/49.9%、来源/单位/seq 不一致、total=0、estimated、覆盖不完整
回归：./node_modules/.bin/vitest run --project edit → exit 0
审查：纯函数、不改输入（深冻结输入 + JSON 相等）、同输入同输出；input 顺序无关

C06 | 2026-10-17 | 完成（diagnose-core）
修改文件：src/redline/diagnose.ts、tests/edit/diagnose.spec.ts
红灯：同命令 → exit 1，11 failed | 35 passed (46)（D03 分组/全身份、D03 producer 未知、D03 哈希碰撞、D05 ×2、D06 ×5、只读不得 trim）
绿灯：同命令 → exit 0，46 passed
负例：D03 对角色/producer/尾随空白/reasoning/来源形态/媒体/未知 producer/空文本都不合并；测试里钉了一对**真实的 FNV-1a-32 碰撞**（'ex8j25c' vs 'etg3atcziho'），证明哈希只做加速、相等仍按全文比较；全局发现都带证据；整份报告能通过冻结的 parseDiagnosticReport（含跨会话拒绝）；只读/不完整会从每个 finding 去掉 `trim`
回归：同上
审查：D02 允许 trim，D01/D04/D05/D06/D07 不允许；`diag.kind.*` 词表与客户端一致

C11 | 2026-10-17 | 完成（diagnose-core）
修改文件：src/redline/manifest.ts、tests/edit/manifest.spec.ts
红灯：./node_modules/.bin/vitest run --project edit tests/edit/manifest.spec.ts → exit 1，4 failed | 23 passed (27)（四条墓碑断言）
绿灯：同命令 → exit 0，27 passed（既有 12 条断言逐字保留，未放宽/删除）
负例：删除+保留仍删除；编辑+裁剪保留编辑且 counts.trimmed 不计它；**只有删除墓碑 + 明确保留：墓碑空正文不得覆盖原文**；墓碑+裁剪仍裁剪；墓碑本身不算编辑（是默认保留而非 edited）；dismiss 结构上无法到达 buildManifest（指纹零变化）
回归：./node_modules/.bin/vitest run --project edit → exit 0，20 文件 / 283 测试
审查：优先级未变：用户删除 > 明确保留 > 人工编辑 > 已接受裁剪 > 默认保留

C14 | 2026-10-17 | 完成（client-ui）
修改文件：src/client/redlineDiagnostics.ts、src/client/redlineChannel.ts、tests/client-logic/diagnostics.spec.ts
红灯：./node_modules/.bin/vitest run --project client-logic → exit 1，18 failed（如 "'idle' !== 'ready'"）
绿灯：同命令 → exit 0，6 文件 / 47 测试
负例：外部会话的报告、坏 schema、重复决定 key、HTTP 500、fetch reject、stale/incomplete/turn-open 闸门、25→20 分页、冲突后重读、重复点击、切会话后迟到回包、定位失败 + not-found 全文
回归：./node_modules/.bin/vitest run --project client-logic --project client-ui → exit 0，12 文件 / 136 测试
审查：零定时器（无轮询）；每个回答都用冻结解析器重证（expectedSessionId 强制）；没自算第二份结论

C15 | 2026-10-17 | 完成（client-ui）
修改文件：src/client/components/diagnostics.tsx、src/client/styles/diagnostics.css、src/client/i18n.ts、tests/client-ui/diagnostics.spec.tsx
红灯：./node_modules/.bin/vitest run --project client-ui → exit 1（卡片缺失/断言不过）
绿灯：同命令 → exit 0，6 文件 / 89 测试（本卡 29 条）
负例：所有状态（idle/loading/ready/incomplete/error/stale/empty）都有断言；覆盖与未知原因始终可见；>20 组显示更多且不丢 finding；定位失败必须解释并给"按身份读全文"，不得写"已定位"；无健康分、无未选择就报的省 token 说法
回归：同 C14
审查：`redline-` 命名空间 + 自有 --redline-diag-* token、深浅色、窄屏、键盘可达、aria

C16 | 2026-10-17 | 完成（client-ui）
修改文件：src/client/components/diagnostics.tsx、src/client/components/childCard.tsx、tests/client-ui/diagnostics.spec.tsx、tests/client-logic/diagnostics.spec.ts
红灯：同上
绿灯：同上
负例：确认框写明精确 sourceKey 与"仅影响迁移副本"；确认才写且只写一条 trim；取消零写入；重复点击只写一次；CAS 冲突重读当前状态（不盲目重发）；手改最终全文后条目统计降级为"仅默认方案参考"；"裁剪决定被人工编辑覆盖"；集成时发现并修掉一个真 bug：dismiss 决定落在 finding 级 key（`finding:<id>`），所以撤销必须不带 sourceKey，否则点上去像坏掉
回归：同 C14
审查：统计数字来自宿主 carrier.plan 的 counts（客户端不合并）；token 缩减不写成账单节省

C17 | 2026-10-17 | 完成（client-ui）
修改文件：src/client/components/contextView.tsx、src/client/index.ts、src/client/styles/diagnostics.css、tests/client-ui/*（既有 contextView/child-card/panel-cards 断言保留）
红灯：插入卡片后既有 contextView 断言集需要真实渲染顺序（先红后绿）
绿灯：./node_modules/.bin/vitest run --project client-ui → exit 0，89 passed；./node_modules/.bin/vitest run --project client --project client-logic → exit 0
负例：浏览器→体检→承载会话卡的顺序；其他卡不消失（既有 card 断言全绿）；定位只有在 assemble 证明该节点在当前 surface 时才返回成功
回归：node scripts/namespace-contract.mjs → exit 0（面 9：client 不 import src/host、src/redline）；node scripts/css-closure.mjs → exit 0（386 类自足）
审查：未改其他卡顺序；未新增 route；未新增模型工具

C18 | 2026-10-17 | 完成（docs-demo）
修改文件：demo/demo.js、demo/demo.css、demo/redline-panel.html、demo/redline-panel.standalone.html、demo/check-static.mjs、demo/check-runtime.mjs
红灯：N/A（fixture/静态契约卡；先加检查后补实现，check-runtime 由 201 涨到 261 项）
绿灯：node demo/check-static.mjs → exit 0（45 id · 143 class · 25 讲解键）；node demo/check-runtime.mjs → exit 0（261 项，失败 0）
负例：合成会话 fixture 覆盖 ready/empty/error/stale/incomplete/duplicate/trim/many；重复点击不重复保存决定（writes 不变）；error 态重试回到就绪；全文就地展开（不是 80 字预览）
回归：node scripts/release-check.mjs → exit 0（14/14 步）
审查：未启动替代生产服务器；未写真实 Session；未碰 tests/spike

C19 | 2026-10-17 | 完成（docs-demo + Lead）
修改文件：README.md、README.zh.md、CHANGELOG.md、docs/12–15、docs/19（状态行）、docs/20（状态行 + 勾选 + 本日志）、AGENTS.md（交接段）、scripts/check-docs.mjs（纳入 docs/19+17）
红灯：node scripts/check-release-ready.mjs → exit 1（README/README.zh.md 里 docs/19、docs/20 是相对链接，npm 页面会 404）；node demo/check-static.mjs → exit 1（单文件独立版指纹过期）
绿灯：两处修复后 node scripts/check-release-ready.mjs → exit 0；node demo/check-static.mjs → exit 0（指纹 a25ac36 与源码一致）
负例：未改发布版本/兼容范围/package.json；`git diff --quiet package.json` 通过
回归：node scripts/check-docs.mjs → exit 0（12 份当前文档，含新增的 docs/19+17）；node scripts/i18n-orphans.mjs → exit 0（344 键）；git diff --check → exit 0
审查：**docs/19 §4.3「并发读取合并」原先未实现** —— 已由 Lead 在 C07 补实现（而非删掉文档要求）；docs/19/17/AGENTS.md 的"待实施"状态行与 C00–C20 勾选已同步为已实施；README 截图早于本卡，其 alt 文案仍成立、未声称卡片外观

C20 | 2026-10-17 | 完成（Lead）
修改文件：docs/20（本日志 + 勾选）
红灯：N/A（门禁卡）
绿灯：见下"全门禁记录"，全部 exit 0
负例：见"最终 diff 审查"与 docs/20 §4 反漂移矩阵逐条复核
回归：完整门禁 18 条命令全跑，无跳过、无删除测试、无放宽断言
审查：未提交/推送/tag/发布/安装/改 profile/重启生产
```

## 对抗式审查与修复（C20 前置）

一次独立对抗式审查（锚定 16:46 状态）另加 Lead 自查，发现并修复了 3 个真缺陷 + 3 个弱测试。全部按
"先加会失败的断言 → 修复 → 复跑"处理；没有任何测试被删除或放宽。

```text
缺陷 1 | 宿主把"轮次边界读不出来"当成"轮次已闭合" ⟹ diagnostic.decide 会在一个连普通草稿都不许写的会话上接受裁剪
  契约：docs/19 §6.3「本地写沿用现有 live + turn closed 门禁」；现有门禁 = redline-channel.ts 的 `if (!state.known) return fail(notLive)`
  修复：拆分 live（进程是否托管 ⟹ 决定能否测量）与 turnKnown（边界是否读得出 ⟹ 决定能否写）；
        readOnly 现在包含 `turnKnown === false`；三个 op 在 `turnKnown === false` 时按 notLive 拒绝
  断言：tests/channel/diagnostic-carrier.spec.ts「D1: an unreadable turn boundary is read-only and refuses every local write」
        （报告 turnKnown=false + readOnly=true + D02 的 actions 不含 trim + decide 返回 notLive + 零文件）
        tests/channel/diagnostics.spec.ts「an unreadable turn boundary marks the report read-only…」

缺陷 2 | rulesVersion 变化被当 corrupt 拒掉 ⟹ docs/19 §6.2「规则变化 = 整体 stale（可查看/清除、不影响投递）」永不可达
  契约：docs/19 §6.2（rulesVersion 属 stale 触发项）+ docs/20 §4「缺版本拒绝」（"未知版本拒绝"指的是格式 schemaVersion）
  修复：store 不再传 expectedRulesVersion（缺/非法仍拒绝）；staleness 交给 isDiagnosticDecisionStale
  断言：tests/channel/diagnostic-store.spec.ts 由「refused (rules)」改为「readable and stale, not refused」+ 新增「MISSING rulesVersion is still refused」；
        tests/channel/diagnostic-carrier.spec.ts「D2: a decision file written under older rules is stale, not a corrupt preview」

缺陷 3 | D01 用不同 source 的占用除以窗口，并把"一边没有快照"当成同一切面 ⟹ 违反 docs/19 §4.2「不将不同切面的分子分母相除」
  修复：D01 改用与 D04 同一条同口径判据 sameBasis（同单位 + 同 source + 快照一致）；一边有快照另一边没有也算不一致
  断言：tests/edit/diagnose.spec.ts「不同来源的占用与窗口不相除」「一边有快照、另一边没有也不相除」
  说明：宿主两个测量都来自 contextPressure 且 asOfSeq 相同，所以收紧不削弱真实信号

Lead 自查缺陷 4 | carrier.plan 用**严格捕获**的指纹去判**体检决定**是否 stale ⟹ 写决定与用决定的两份指纹算法不同 ⟹ 每条已接受的决定永远被判 stale、裁剪永远不生效（功能整体失效）
  修复：plan 在有决定时用 runDiagnostic（体检捕获）重算 scope（rulesVersion/reportRevision/surfaceFingerprint/draftRevision），
        与写决定时同一份观察；无决定时绝不多跑一次体检（旧行为逐字保持）；有决定却算不出报告则拒绝而不是猜
  断言：tests/channel/diagnostic-carrier.spec.ts 的闭环「closed loop: read → decide → plan → confirm → recovery」
        （真走 diagnostic.read → diagnostic.decide → carrier.plan → carrier.start → 恢复）

弱测试 1 | diagnostics.spec.ts 的"read writes nothing"其实是目录树/字节比对，不是 fs 拦截
  处理：把测试名改成它真正证明的范围，并在断言处写明残留缺口（数据目录之外的越界写不会被抓到）
弱测试 2 | 「keep / dismiss / clear stay allowed on an incomplete report」只测了 dismiss
  处理：补上 clear（撤销）在不完整报告上仍允许的断言，并把测试名改成实际断言的范围
弱测试 3 | manifest.spec.ts 的「dismiss 零变化」是恒真（传了一个 buildManifest 从不读的字段）
  处理：改写成真跨边界断言 —— 走 diagnosticDecisionEffect（dismiss 实际所在处）再把 trimmed/kept 传进 buildManifest，
        断言指纹与决策清单逐字不变
余项 | 同一附件曾产生两个同义阻断码（宿主 unsupported-media + 诊断器 rejected-media）⟹ 统一为 unsupported-media 并按身份去重
  断言：tests/edit/diagnose.spec.ts 的 D06 期望码更新；demo fixture 同步；`node demo/build-standalone.mjs` 重生（指纹 a25ac36）

修复后复跑：./node_modules/.bin/vitest run --project edit --project channel → exit 0；tsc --noEmit → exit 0；oxlint → 0 errors
```

## 追加：条目级审计与门禁语义（2026-10-20，用户授权）

起因：一份企业级编排的分享（QCon）用"可拦截 / 可复现 / 可审计 / 可续跑 / 可复用"五条判据衡量 agent 系统。
用它量本插件，四条满足，**可审计差一层**：台账只冻结了"最终正文 + 指纹"，回答不了"某一条为什么没进新会话"。
同时发现一个**真 bug**（见下），两件事一起做。

### 1) 条目级审计：逐条去向冻结进台账
- 冻结内容：每一条来源的 `key + action + reason(裁剪理由)`，**不含正文**（正文已在 deliveryContent），外加确定性指纹。
- 落点：`CarrierExecutionInput.decisionSnapshot` / `decisionSnapshotFingerprint`（**可选**，旧台账原样可读、原样恢复）；
  宿主在 `carrier.plan` 里从**唯一那套** `buildManifest().decision` 投影出来，并在 `carrier.plan` 的回答里一并给出。
- 界面：确认框里一段折叠的「本次没有带进去的条目（N 条）」，逐条显示精确身份与去向（删除 / 体检裁剪 + 理由）；
  超过 50 条折叠提示"完整清单已冻结在台账里"。老宿主没有这个字段 ⟹ 整段不显示，绝不猜。
- 断言：`tests/channel/diagnostic-carrier.spec.ts`「the plan lists every item and its destination; the ledger freezes that list」
  「a tampered or half-frozen snapshot is refused; a ledger without one still reads」（改过 / 只冻结一半 → 拒绝；老台账 → 可读）；
  `tests/client-logic/diagnostics.spec.ts`「plan 的逐条去向必须先验形状」。
- 红灯证据（变异）：把快照从 executionInput 里去掉 → channel lane 4 条失败（含指纹校验与台账冻结断言），还原后复绿。

### 2) 真 bug：`incomplete` 报告被当成了"只读"
- 症状：宿主的 `readOnly` 是"轮次 / 存活 / 覆盖"三件事的**并集**，所以一份**覆盖不完整**的报告 `readOnly` 也是 true。
  客户端的门禁按 `readOnly → stale → incomplete` 的顺序判，于是**先命中"只读"**：
  ① 文案说错原因（"会话运行中或未加载"，实际是覆盖不完整）；② 把宿主明明允许的"保留 / 忽略"一起禁掉。
- 为什么测试没抓到：客户端两份夹具都把"覆盖不完整"的报告写成 `readOnly: false`，与生产不符（fixture 绿、生产错）。
- 修复：按**成因**逐个判（不在本进程 / 轮次未闭合 / 边界读不出 / stale / 覆盖不完整 / 只读兜底），
  并给门禁加 `kind: 'hard' | 'soft'`：`hard` = 现在什么都不许写（与这一条无关，等状态变）；`soft` = 这次不能这么做（别的动作还在）。
  界面上用 `data-redline-gate-kind` 标出来，文案也改写成"与这一条无关 / 重新体检后就可以裁剪"。
- 断言：`tests/client-logic/diagnostics.spec.ts` 的 incomplete 夹具改为**生产口径**（`readOnly: true`）并断言 `blockedReason='incomplete'`、`kind='soft'`；
  新增「硬门禁与软分流必须分得开」；`tests/client-ui/diagnostics.spec.tsx` 断言 incomplete → `soft`、轮次未闭合 → `hard` 且裁剪按钮不可点。
- 红灯证据（变异）：把顺序改回 `readOnly` 先判 → client-logic 2 条失败，还原后复绿。

### 3) 文档
README 中英文各加一节「在编排体系里的位置」：五条判据逐条对应本插件做了什么，以及**有意不做**的清单
（模型工具 / LLM 调用 / 自动裁剪 / 改写来源会话 / 历史检索 / continuity）。用户指南加「某一条为什么没进新会话」。
生命周期与合同各记一条实施补充（可选字段、旧台账兼容、不改变投递权威与恢复语义）。

## 全门禁记录（C20，全部实跑）

命令与退出码（在最终工作区上按 AGENTS.md 顺序执行）：

```text
1  pnpm install                                              exit 0（依赖已就绪，未升级版本、未改锁文件）
2  ./node_modules/.bin/tsc --noEmit                          exit 0
3  ./node_modules/.bin/oxlint                                exit 0（Found 0 warnings and 0 errors）
4  ./node_modules/.bin/tsdown                                exit 0（client + host ESM/dts，lib/ 重建）
5  vitest run --project edit --project channel --project client-logic --project client-ui   exit 0（43 文件 / 594 测试）
6  ./node_modules/.bin/vitest run                            exit 0（115 文件 / 1851 测试）
7  node scripts/check-docs.mjs                               exit 0（12 份当前文档）
8  node scripts/check-workflows.mjs                          exit 0
9  node scripts/namespace-contract.mjs                       exit 0（28 项，失败 0；面 9 纯度 17 个纯文件 / client 52 文件）
10 node scripts/css-closure.mjs                              exit 0（15 份样式、386 个类自足）
11 node scripts/i18n-orphans.mjs                             exit 0（344 键全部有引用）
12 node scripts/check-package.mjs                            exit 0（dsh-context-redline@0.1.0, 16 files, dry-run）
13 node demo/check-static.mjs                                exit 0
14 node demo/check-runtime.mjs                               exit 0（共 261 项，失败 0）
15 node scripts/check-release-ready.mjs                      exit 0
16 node scripts/release-check.mjs                            exit 0（14/14 步全过）
17 pnpm pack --dry-run                                       exit 0
```

测试计数（修复后最终一次全量）：`vitest run` → 115 文件 / **1851 测试**全绿；四 lane 门禁子集（edit+channel+client-logic+client-ui）→ 43 文件 / **594 测试**全绿；`host`/`client`/`spike` 三条非门禁 lane 未作为门禁结果（`tests/spike/` 为用户原有研究证据，保持原样不改）。

**fixture 与生产的区分**：以上全部是仓库内 fixture/静态/渲染检查，**不等于**生产验证。生产 `dsh web` 未重启，真实会话的体检卡布局、真实条目定位、接受/拒绝/撤销、来源变化失效与真实承载会话创建**均未验证**。

## 最终 diff 审查（C20）

- 只改本仓库；**未**触碰其他插件、DSH 源码、`$DSH_HOME` profile、bundle 安装或生产进程。
- 保护用户原有未提交改动：`vitest.config.ts` md5 `972ccba8dbc80b9165d930b0b0273ea8` 与 `tests/spike/carrier-seed.spec.ts` md5 `628e591a63c6fc7240600ae4cd7cb86a` 与开工基线**逐字节相同**；`docs/19`、`docs/20` 是用户新增文件，本次按 C19/C20 要求补齐其状态与证据（未删改其合同内容）。
- 新增/修改仅限：`src/shared/redline-diagnostics.ts`、`src/shared/redline-errors.ts`、`src/shared/redline-carrier.ts`、`src/redline/diagnose.ts`、`src/redline/manifest.ts`、`src/host/redline-diagnostics.ts`、`src/host/redline-diagnostic-store.ts`、`src/host/redline-diagnostic-ops.ts`、`src/host/redline-channel.ts`、`src/client/redlineDiagnostics.ts`、`src/client/redlineChannel.ts`、`src/client/components/diagnostics.tsx`、`src/client/components/childCard.tsx`、`src/client/components/contextView.tsx`、`src/client/styles/diagnostics.css`、`src/client/i18n.ts`、`src/client/index.ts`、对应测试、demo、文档与 `scripts/check-docs.mjs`。
- 无新增模型工具、无 LLM/embedding/外部判官调用、无自动裁剪、无 Session append/replacement、无 compact/prune、无 seed/fork/rollover/checkpoint、无 memory/team、无历史搜索。
- `LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`LICENSE` 未改动。

## 生产验证记录（2026-10-20，真实运行中的 `dsh web`，无头 Chromium + 同源 API）

用户授权由实施者自行验证整条流程，因此这一节记录**真实进程**上的实测结果，不再留"待用户执行"的空头。

**运行态前提**：`dsh web` PID 37587 启动于 2026-10-17 18:47:05，晚于 `lib/` 的 16:56 构建 ⟹ 跑的是新代码；
浏览器实际取到的 client bundle（511,657 字节）包含 `上下文体检`、`运行体检`、`本次不迁移`、`redline-diag`、`diagnostic.read`、`diag.kind.`。
（日志里那条 `/api/changes.summary` 404 属别的插件的 workspace-changes 读，不是本次改动。）

### 只读体检（真实活跃会话 `session-097f…`，轮次未闭合）
- `diagnostic.read`：HTTP 200，`schemaVersion=1`、`rulesVersion=d1`、session 一致。
- `incomplete=false`、`readOnly=true`、`live=true`、`turnKnown=true`、`turnOpen=true`。
- 覆盖：`checkedEvents=1567` / `uncheckedEvents=0` / `complete=true`，已检查文本 1,064,801 字节（上限 4,194,304）。
- 计数：446 条目 / 24 发现（high 0、notice 24、info 0）/ 迁移阻断 0。
- 测量：`context-occupancy=400,593` 与 `context-window=1,000,000` 同源（`contextPressure`）⟹ 40% < 80%，**不出 D01**；
  `tool-result-tokens=144,526` / `surface-total-tokens=337,818 = 42.8% < 50%` ⟹ **不出 D04**。两条都符合 docs/19 §5。
- 发现规则：`D02`（大块文本，真实码点 34021/17660/…）与 `D05`（图片遗漏）；**没有任何 `trim` 动作**（readOnly 已撤掉）。
- **并发合并**：两个并发 `diagnostic.read` 都成功且 `reportRevision` 相同（一次捕获，不混切）。
- **写门禁**：`diagnostic.decide` / `carrier.plan` / `diagnostic.clear` 全部返回 `redline/turn-open`；未知会话返回 `redline/diagnostic-unavailable`。
- **零副作用**：读取前后插件数据目录（5 个文件）**逐字节相同**，没有新建目录/文件。

### UI（真实浏览器，1500px / 420px / 深色）
- 卡片顺序 `diagnostics > child`（体检在承载会话卡**之前**）；「上下文批改」标签内可见；默认 **idle**，不自动跑。
- 运行后显示：覆盖行、上限行、"没有未说明的未知项"、high/notice/info/迁移阻断/条目 计数、"重新体检"。
- 轮次未闭合时：`本次不迁移` **不渲染**；`保留/忽略` 渲染为 **disabled**，`title="当前轮次还没结束 —— 决定只能在轮次边界提交。"`（不提供必然失败的按钮）。
- 98％ 之后无健康分、无"节省"字样；`role=list` 1 + `role=listitem` 20；`显示更多` 把 20 组展开到 24 条。
- 键盘：聚焦「运行体检」按 Enter 即运行（可键盘操作）。深色：卡片 `bg rgb(35,35,36)` / `fg rgb(249,250,251)`。420px 视口：`scrollWidth == innerWidth`，无横向溢出。

### 决定 → plan 的正向通路（真实活跃且**空闲**会话 `session-5a81…`）
- `diagnostic.read`：`live=true turnOpen=false readOnly=false incomplete=false`，306 条目 / 33 发现 / 0 阻断。
- 基线 `carrier.plan`：`carried=306 trimmed=0 diagnosticRevision=''`。
- `diagnostic.decide`（对一条 D02 接受 "本次不迁移"）→ ok，`{"trim":1,...}`，`changed=true`。
- 之后的 `carrier.plan`：**`carried=305`、`trimmed=1`、`diagnosticRevision='1:dr1-25a4…'`**，正文 880,266 → 871,440 字节。
  ⟹ 已接受的建议确实进入了**唯一**那套 manifest 合并算法（C11/C12 在真实数据上成立）。
- 用**决定之前**的确认 token 调 `carrier.start` → `redline/drafts-changed`；`carrier.list` 仍为 0 行 ⟹ **没有创建任何真实会话**。
- `diagnostic.clear` → 决定归零；再 `carrier.plan`：`trimmed=0` 且正文与基线**逐字相同**。
- 收尾：删掉验证期间产生的（空）决定文件后，插件数据目录再次与验证前**逐字节相同**。

### 确认创建 / 任务执行 / 自动回程（真实完整走通，2026-10-20）
选了一条**零条目**的活跃空闲会话（`session-b7b53d66…`，`dsh-lan-guard` 工作区）以免搬运任何用户内容：
- `carrier.plan`：`counts.total=0`，正文就是任务文本本身。
- 第一次 `carrier.start`：**保守地挂起** —— `carrier start held: prompt-not-persisted`。台账停在 `creating`，没有被伪造成成功。
- 但事实上首条消息**已经落盘**（载体会话 `session-redline-606cf970…` 有 6 条事件）。按 docs/15 的三态语义这属于 "absent → 可用同一固定 ID 受控重试"，
  于是用台账里已授权的冻结输入重试同一次操作：`mode=live`、`delivery=already-present`、**没有重发**。
- 之后：`taskState=completed`、`titleStatus=succeeded`、`resultKind=success`、回程正文 `OK`、frozen 指纹齐全；
  `carrier.list` 只出现**一条**载体行（没有重复会话）。
- 回程：`returnState=uncertain`，但源会话的最新输入**确实是**逐字回程：
  `【承载会话结果 · ↳ 736f1f39 · 请只回复这三个字母：OK。不要调用任何工具。 · session-redline-606cf9700eba11b1e601927f】\nOK`。
  且 `uncertain` 没有触发任何重发（只有一条回程）。

**由此发现的平台契约问题（不在 V1 范围，如实记录、未擅自修改）**：在 **DSH 0.2.1-rc.2** 上，`agent.followup` 之后
`sessions.flush()` 返回 `true` 并不保证紧随其后的 `sessionQuery.readSession()` 一定能读到那条事件 —— 存在可见性滞后。
现有 carrier 的"逐字冷读"因此会出现**假阴性**：创建侧表现为 `prompt-not-persisted`（可重试恢复），回程侧表现为 `returnState=uncertain`（安全但少报）。
同一段代码在 2026-10-10 的两份台账（`session-redline-9ae5…`、`session-redline-8c4f…`）都是 `completed + accepted`，当时是 0.2.1-alpha.5，
所以这是**版本升级带来的平台行为变化，不是本次 V1 改动引入的回归**（`redline-session-control.ts` 与 `redline-carrier-*.ts` 本次未改动）。
**已按用户明确指示修复（2026-10-20，超出 C00–C20 的一次单独授权）**：
`src/host/redline-session-control.ts` 新增 `coldMatchWithRetry`——先读一次，只有 `absent` 才在
200/500/1000ms 后重读（最多 3 次、最多多等 1.7 秒），`exact` / `conflict` 仍是确定结论立刻返回；
用尽仍 absent 就**照旧失败**。判据一点没放宽：仍然要求 request ID + 正文逐字一致，也绝不因此重发。
发送侧（建成载荷）与回程侧（自动回程）四处冷读全部改走它；节奏可注入，单元测试不真睡。
红灯→绿灯：`tests/channel/carrier-control.spec.ts` 先红 2 条（"a cold read that becomes visible a moment after flush
succeeds without resending" + 旧断言"只读一次"），实现后 15 条全绿；另加回程侧
"the return delivery retries a lagging cold read and still sends exactly once" 与
"a request-id conflict is definite and is never retried"。全 channel lane：11 文件 / 175 测试绿。
⚠️ 运行中的进程仍是旧代码，这条修复要在**下一次你重启 `dsh web` 之后**才在生产生效。

### 仍然没有做的一件事
本轮**已经**在真实进程上点完了"确认创建"（见上一节），用的是零条目会话，因此没有搬运任何用户内容，成本也只有一次极小的模型调用。
唯一**仍然没有做**的是在**承载含真实用户内容的大量上下文**的会话上做确认 —— 那会消耗大量 token，且要把结果追加进一个真实的业务会话日志；
它的接线与本轮验证过的完全同一条代码路径。

## 8. 新窗口启动提示词

```text
请在当前工作区 dsh-context-redline 实施“上下文体检 V1”。这是一次性开发授权，请按以下合同持续执行到自动化交付完成，不要每完成一张卡就问是否继续。

先用 pwd 确认工作区，读取 AGENTS.md、docs/19-context-diagnostics-v1.md、docs/20-context-diagnostics-execution.md，再读取 docs/12-user-guide.md、docs/13-context-migration.md、docs/14-system-prompt-and-injection.md、docs/15-carrier-lifecycle.md 和实际相关代码。当前文档/代码高于旧聊天或记忆中的 docs/00–11。检查 git status/diff，保护所有原有未提交改动，尤其 vitest.config.ts 与 tests/spike/，不 reset/clean/stash。

只实施 C00–C20：确定性只读诊断、证据定位、用户逐项本地 trim/keep/dismiss/撤销、现有 manifest/carrier 接线、UI及双语文档、完整测试。D01–D07、阈值、覆盖限制、过期策略和职责边界以 docs/19 为准。未接受建议不改变 delivery；重复不等于可以删；unknown 不等于0；最后确认的全文仍是唯一投递权威。

加载适用 skills，用 cordis_inspect_list/query 核验所需真实服务；不猜接口。建立 todo，并按依赖执行 C00–C20。每张行为卡严格 TDD：预期断言红灯→最小实现→绿灯→负例→层回归，持续在 docs/20 的清单与证据日志写明命令、退出码和测试结果。已完成卡不要重复设计；需要跨窗口恢复就按记录继续。

禁止：新增模型工具、LLM/embedding/外部判官、自动裁剪、source Session replacement/append、compact/prune调用、seed/fork/rollover/checkpoint、memory/team功能、历史搜索、改其他插件/DSH/profile、安装bundle、重启生产、提交/推送/tag/发布。不得绕过用户确认框写真实Session，不改用户原有spike。

最后运行 AGENTS.md/docs/20 全部门禁并审查diff，不能删测试、放宽断言、跳过失败或把fixture测试称为生产验证。范围内问题自行修复；仅在权限拒绝、平台契约缺失、原有改动冲突或必须改变范围时报告具体阻断。生产重启和真实会话确认由我操作；等待人工验收时停止，不轮询、不继续下一阶段。最终报告自动化完成情况、全部门禁结果、遗留问题和人工验收步骤。
```

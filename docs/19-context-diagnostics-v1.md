# 上下文体检 V1：需求审计与实施合同

状态：**已按本合同实施（V1，自动化交付完成）**。日期：2026-10-17（实施日同日）。本合同仍是 V1 的**冻结范围**：实施只落在本文限定的范围内，文档与代码不一致时以代码与用户最新指示为准，并同步更新本文。

实施边界不变：本文不能扩大生产、文件或平台权限。诊断读取无副作用；只有用户明确的本地选择才会持久化插件本地决定。生产重启、真实会话确认、安装与发布仍由用户另行掌握。

## 1. 审计裁决与范围冻结

现产品是“读取来源 → 本地编辑/删除 → 人审最终全文 → 零历史普通 root → 绑定结果回程”，不是 continuity 引擎。权威基础见 [维护指南](<../AGENTS.md>)、[迁移合同](<13-context-migration.md>)、[注入边界](<14-system-prompt-and-injection.md>)、[承载生命周期](<15-carrier-lifecycle.md>)。

| 上轮建议 | 审计后的 V1 决定 |
|---|---|
| 体检只读，同时保存裁剪决定 | 分为只读报告与用户明确操作后的插件本地决定；二者不可混为自动写入 |
| 相同正文可以保留最新一条 | 不成立。重复可能具有不同角色、来源、时间意义；只能显示证据，用户逐条选择，不提供一键保留最新/全部接受 |
| 超过 8192 字符应裁剪 | 8192 仅作为大块文本提示阈值，按 Unicode 码点；不是 token、错误或无用判定，更不是调用官方 pruner 的授权 |
| 压缩后残留工具结果是问题 | 只展示“当前工具结果占用”和已观察到的压缩事件，不推断历史残留应删除或压缩失败 |
| 预计能节省多少 token | 未决定去留不能算节省。只展示已接受方案的文本字符/UTF-8 字节变化；token 仅有可靠同口径估算时标 ≈，不承诺账单节省 |
| 最近增长速度 | 旧面板（含趋势/洞察入口）已于 2026-12-18 正式下线；诊断不依赖该入口，也不增加新增长预测算法，不用累积计费量冒充当前占用 |
| 无发现等于健康 | 必须写“在已检查范围内未发现这些结构性信号”，显示覆盖与未知；不提供健康评分 |
| 自动裁剪优先级 | 只有人明确接受才进入 trimmed；未处理建议不能改变 delivery |
| 一次确认跑到完成 | 授权本地实现、TDD、构建及隔离 fixture 验证；生产重启/人工视觉验收若缺失必须如实待验，不能伪造完成或轮询用户 |

**唯一交付范围**：确定性体检、证据定位、逐项本地接受/拒绝/撤销、接入现有 manifest 与确认链、双语文案/文档、完整回归。不包含下一阶段 AI 重建或历史搜索。

## 2. 可以做 / 不可以做

### 可以做

- 通过公开 Session Query 读取当前选中会话的稳定 surface；全文不能来自 80 字列表预览。
- 显示现有占用/组成数据及其估算、来源、时间/游标和覆盖限制；缺失用 unknown，不用 0。
- 检查当前 surface 的大块文本、保守的完全重复材料、工具占比、媒体遗漏、迁移阻断、测量缺口。
- 用户主动运行/刷新体检；定位并展开证据（没有定位桥时直接按身份读取全文）；在体检卡内逐项选择保留 / 忽略 / 撤销。
- 用户逐项选择“本次不迁移”“保留，不采纳建议”“撤销决定”；只保存插件本地 JSON。
- 将有效且已接受的裁剪传入 manifest；投递前的最终正文仍可经 `carrier.start` 的可选 `finalText` 覆盖，最终精确正文才是投递权威（旧面板的最终全文编辑入口已于 2026-12-18 下线，当前没有 L0 迁移界面入口）。

### 不可以做

- 不注册任何新模型工具；不接管 prompt、agent/pre-step、自动压力策略或全局配置。
- 不调用模型、embedding、外部判官；不把会话正文发到外部诊断服务。
- 不调用 Session.append、surface replacement、compactNow/Region、pruneSession；不新增真实会话写入口。
- 不加入 seed、fork、parent、rollover、checkpoint、持续身份、memory/notes/skills 或团队任务板。
- 不启用/安装官方 Session Search，不增加跨会话检索或导入。
- 不自动删除、语义去重、判断真假/过期/相关性，不将“tool 占比高”说成质量低。
- 不改变来源会话，不改变现行媒体拒绝策略，不迁移图片二进制/文件附件。
- 不重做现有趋势、洞察面、成本仪表盘；不顺手清理无关代码或旧 spike。
- 不提交、推送、打 tag、发布、安装 bundle、改 profile、重启生产。

## 3. 职责划分与建议代码落点

以下新文件名为实施目标，创建前先检查实际状态；不得建立平行的第二套迁移算法。

| 层 | 职责 | 落点 |
|---|---|---|
| 共享纯层 | wire 类型、规则版本、决定解析/校验、未知值词表；无 Node/DOM/React | `src/shared/redline-diagnostics.ts`（新增） |
| 纯诊断器 | 相同输入产出相同有序 findings，不 I/O、不修改传入对象 | `src/redline/diagnose.ts`（新增） |
| Host capture | 取得同一次观察的事件、版本、来源/工具配对；区分体检与迁移严格拒绝 | `src/host/redline-diagnostics.ts`（新增），复用/提取 `redline-channel.ts` 捕获逻辑 |
| Host 本地存储 | 决定文件、串行 mutation、CAS revision、原子写、损坏拒绝 | `src/host/redline-diagnostic-store.ts`（新增） |
| manifest | 删除/保留/编辑/裁剪的唯一合并算法 | [manifest.ts](<../src/redline/manifest.ts>) |
| carrier | 冻结决定版本、重验来源、保证最终文本与恢复字节一致 | [redline-channel.ts](<../src/host/redline-channel.ts>)（op 表与路由，182 行）+ [redline-carrier-ops.ts](<../src/host/redline-carrier-ops.ts>)（`planCarrier` / `startCarrier` / 诊断决定读取与折算）及现有 carrier 类型 |
| Client | 只显示 Host 证据、调 API、定位；不读日志计算另一份结论；不依赖旧面板/草稿表/轮次读取 | `src/client/redlineDiagnostics.ts`、`src/client/components/diagnostics.tsx`（独立模块；[diagnostics.tsx](<../src/client/components/diagnostics.tsx>)） |
| 集成 | 旧面板与旧确认框已于 2026-12-18 下线，旧入口全部移除；本轮**不注册新的诊断 UI 入口**（无临时入口），诊断卡等待后续独立入口挂载；诊断样式表保留并随客户端入口引入 | [diagnostics.css](<../src/client/styles/diagnostics.css>)、现有 styles/i18n（`src/client/index.ts` 不 import/注册诊断卡） |

Client 不得 runtime-import `src/redline/**` 或 Host。不修改第三方插件和 DSH 源码。Host API 与 Session 格式以当前 Inspect 和实际包为准；已知 API 是起点，不是跨版本保证。

### 3.1 旧面板下线后的诊断解耦契约（2026-12-18 落地）

- **宿主 `diagnostic.read` 契约（additive，老宿主兼容）**：回答 `value` 为 `{ report, decisions, overriddenKeys?, turnOpen? }`。
  - `overriddenKeys` 可选：被本地编辑覆盖（编辑正文胜过裁剪建议）的完整 `sourceKey` 列表，由宿主在同一次捕获中用与 carrier manifest 同一份判据计算（`hasEditBody`：正文或思考文本非空；删除墓碑/已删除编辑不算覆盖）；身份与结构核验（key 一致性、事件 type 一致、合法 sourceRole、有限 order、非负整数 imageBlocks，及撞 key 拒绝）与 D06 共用 `diagnose.ts` 导出的 `verifyDiagnosticEntries`，非法/撞 key 的条目既不进入列表，也如实进入 D06/incomplete，只读无副作用。
  - `turnOpen` 可选布尔：本次读取时的轮次开启状态，必须与 `report.turnOpen` 一致（同一次捕获的单一真相源）；宿主在轮次不可读时省略，不伪造「已闭合」。
  - 共享严格解析器 `parseDiagnosticReadValue`：省略字段合法且不猜测（不把缺失 `overriddenKeys` 猜成空列表、不伪造 `turnOpen`）；`overriddenKeys` 必须是去重的非空字符串数组，`turnOpen` 必须是布尔且与 `report.turnOpen` 一致，畸形回答返回明确解析码（`read-overridden-keys` / `read-turn-open`）并保留字段级原因。客户端把这两个附加字段的形状失败映射为共享码表 `src/shared/redline-errors.ts` 的 `diagnostic-read-invalid`（专用双语文案：不是本地决定文件损坏，不要删除决定文件）；报告/决定文件本身解析失败仍走 `diagnostic-corrupt` 既有文案。
- **客户端 Hook / 卡片独立**：`redlineDiagnostics.ts` 的 `useDiagnostics` 不再 import `DraftTable` / `LocalEdit` / `useRedlineDrafts` / `readTurnState`；覆盖标记读 `read.overriddenKeys`（缺省为 `null` = 老宿主未提供），门禁用 `read.turnOpen ?? read.report.turnOpen`。`diagnostics.tsx` 不再声明或消费 `drafts` prop，诊断模块/Hook 对 `contextView` / `browser` / `redlineDrafts` / `childCard` 零 import（含 type import，测试源码守卫固化）。
- **定位与全文**：`onLocate` 保持纯可选。未传 `onLocate` 时点击定位不再停在失败态，而是直接按身份读取全文（默认走 `readRow` / `node.read`）并展示完整正文；传了 `onLocate` 时保留原定位语义，定位失败才显示原因与按身份读全文入口。
- **确认框隔离（P2 修复）**：诊断卡使用行内确认框（嵌在该条 finding 下方、`role="dialog"` 且 `aria-modal="false"`，见 [diagnostics.tsx](<../src/client/components/diagnostics.tsx>) 的 `trimConfirm`），不是旧面板的弹窗确认框；每条 finding 的「本次不迁移」行内确认框只在 `confirm.findingId === finding.id && confirm.key === key` 时显示；多个 finding 共享同一 `sourceKey` 时互不串框，确认提交仍携带 `{ findingId, key }`。
- **入口边界**：本轮不新建临时诊断 UI 入口；`src/client/index.ts` 只保留词典 / viewKit / `SupervisorDock` / Action Card 四件事，不注册诊断卡或任何旧面板 slot；宿主诊断/督导/载体兼容 RPC 全部保留。

## 4. 事实模型与一致性

### 4.1 三个不同视图

1. **来源当前上下文**：真实 current surface，尚未应用本地草稿；容量/工具占比描述这一层。
2. **拟迁移副本**：应用本地编辑/删除后的候选；大块和重复检测针对此层，不能建议删除已经不迁移的条目。
3. **最终全文**：最终确认的精确正文是唯一投递权威（`carrier.start` 仍接受可选 `finalText`，未传时沿用默认 manifest 正文；见 [redline-carrier-ops.ts](<../src/host/redline-carrier-ops.ts#L877-L909>)）。旧面板里的最终全文确认框已于 2026-12-18 下线，当前没有 L0 迁移界面入口可编辑最终全文。与默认 manifest 不同后，不能继续声称条目计数/token 节省准确描述最终正文；显示“已手工调整，条目统计仅针对默认方案”。

### 4.2 报告最小结构

- `schemaVersion`、`rulesVersion`、`sessionId`。
- `capturedThroughSeq`、`surfaceFingerprint`、`draftRevision`；这些必须来自同一份稳定捕获和草稿读取。
- `reportRevision`：由上述版本、参与诊断的证据（含 producer、媒体身份）、测量来源和规则参数确定；无随机 ID、无当前时钟参与纯规则 ID。
- `coverage`：检查条目数、未检查条目数、unknown 原因；报告完整性与迁移可行性分开。
- `measurements`：值/单位/来源/估算标志/asOfSeq（如可取得）；不将不同切面的分子分母相除。
- `findings[]`：稳定 ID、kind、级别、完整 sourceKeys、证据码和值、允许的动作；文案走双语 i18n。
- `migrationBlockers[]`：完整阻断原因；体检可报告阻断，但不得把严格捕获失败当成空清单或继续执行迁移。
- 全局发现允许 `sourceKeys=[]`，必须有全局证据；条目级发现不允许悬空 identity。

报告不得把缺少 token 估算等同于全文检查 incomplete：测量 unknown 仍可允许已完整核验的 D02/D03 决定；只有捕获/全文覆盖不完整或身份不可核验才禁用裁剪。`migrationBlockers` 必须列出已发现阻断，未扫描部分标记未知，不声称全部阻断已枚举。

原始 seq 只是一个会话内的身份，不代表 current surface 位置先后。重复组排序用 surface 顺序；sourceKey 必须含完整 session ID、seq、type。摘要或 hash 只能加速分组，最终相等必须检查完整内容，不能按 hash 删除。

### 4.3 捕获路径

优先用已核验的 `sessionQuery.observeSession(..., {projectionMode:'all'})` 在一个 lease 内获取原始日志、cursor、projections 并正确 dispose。`observation.events` 是完整原始日志（含被替换/压缩/影子化的旧事件），**不是**当前模型 surface：当前 surface 优先取 `sessionQuery.readSurface`，并证明它与租约同一 cut（session header id 相同、`capturedThroughSeq` 等于租约 cursor；不一致返回 `diagnostic-changed`）。只有真实空日志（`observation.events` 为空）租约的 `cursor=-1` 与 `readSurface` 的 `capturedThroughSeq=null` 归一化为同一个空切面；`cursor=-1` 但原始日志非空是自相矛盾租约，两条路径都返回 `diagnostic-changed`（非空日志的 `capturedThroughSeq` 必须等于租约 cursor 的非负值，否则 `diagnostic-changed`）。`observation.cursor` 缺失、`null`、负数（非 `-1`）或非整数都不等价于空日志：`readSurface` 路径返回 `diagnostic-changed`，回退路径同样返回 `diagnostic-changed`（不降级成 `incomplete/readOnly`）；`readSurface` 返回非 `null` 但非非负整数的 `capturedThroughSeq` 则返回 `diagnostic-unavailable`。第三重证明仅在 `fromReadSurface && rawIdentityOk && surfaceIdentityOk` 时执行：`readSurface` 返回的快照必须与同一租约原始日志按 DSH `foldSurface` 语义折叠出的当前 surface **一致**——事件数量、每个位置的 seq/type 以及整事件结构深相等（真实 DSH `readSurface` 返回 `snapshotSessionEvent` 克隆，结构相同而引用不同）；影子化的旧事件、漏项、错序、同 seq/type 但内容不同的快照即使 header id 与 `capturedThroughSeq` 自洽也返回 `diagnostic-changed`；原始日志不连续、surface 身份不唯一等前置身份条件不成立时走 `incomplete/readOnly`，不返回 `diagnostic-changed`。运行时没有 `readSurface` 时，按 DSH 的 `surfaceOp` 语义从同一租约的原始日志折叠当前 surface（`append` 追加、`replace` 原位替换 `[startSeq, endSeq]`）：原始日志 seq 必须从 0 连续；surface-eligible 事件必须带合法 `surfaceOp`，非 surface-eligible 事件不得携带 `surfaceOp`（未知 ignorable 记录按 DSH 规则原样忽略）；`replace` 只接受恰好三键（`op`、`startSeq`、`endSeq`）且端点为非负安全整数、指向更早事件并在当前 surface 内顺序合法。回退折叠对齐 DSH `foldSurface` 的 surfaceOp、替换与 message projection 校验规则（按安装树 DSH 0.3.0-rc.3 的 `dsh-session-store/src/surface.ts`、`dsh-session/src/surface.ts`、`dsh-compaction-image-offload/src/projection.ts` 与 `project-message.ts`；仓库 devDependency 0.2.3-alpha.4 的 surface/known-event-types 源文件与安装树逐字核对一致，缺少的 message projection 定义按安装树源码语义本地实现），除 `validateSurfaceMetadata` 外还校验：developer/message 的 `headerSeq` 必须指向更早的 request/header，tool-addition 必须在该 header 的工具表中恰好命中一个完整定义（含 role/toolName/`validateSessionEventData` 约束；畸形 data/message/content 与 DSH 一样因属性访问/迭代抛错而被拒绝，不额外更严或更松）；`image/offload` 等 `MESSAGE_PROJECTION_EVENT_TYPES` 事件必须由投影解释器校验（`image/offload` 的 `targets` 形状、目标是当前 surface 的 `user/message` 或 `tool/result`、`imageIndexes` 非空且严格递增、目标图片存在且未 `offloaded`、同一事件不可重复目标 seq，并累积已投影消息状态；合法投影不新增 surface 节点；未实现的投影类型同样 fail-closed）；replace 的 `sourceEventSeqs` 必须覆盖全部被替换的当前 surface 节点；tool/result 替换只能改写一个当前 tool/result 的 `message.content`，校验逐字采用 DSH `assertToolResultRewrite` 的对象展开语义：比较 `{...original.data}` 与 `{...event.data}` 并把两边 `message` 归一为 `{...data.message, content:null}` 后深相等（`data` 或 `message` 为原始值、或 `message` 为 `null` 时按 JS 对象展开规则得到 `{}` / `{content:null}`，与 DSH 同接受同拒绝；`data` 本身为 `null`/`undefined` 时读取 `.message` 抛错同样 fail-closed；不额外要求 `data` 或 `message` 必须是对象）；覆盖节点 0 且该节点为 system/message 时，只有 system/message 能且只能单节点替换头部系统消息。`readSurface` 路径在成功返回后也会对原始日志运行同一份折叠校验（`rawIdentityOk` 已 false 时身份本就不可核验，无需再折叠）并保留折叠结果做第三重比较，作为防御性复核，但两条路径对**同一个非法日志**的可观察结果并不相同：真实 DSH 的 `readSurface` 内部先对完整日志执行 `foldSurface(events, currentSessionMessageProjections)`，这一步抛出的错误（如 `surfaceOp`/替换非法、seq 不连续）才会被 `analyzeEventLog` 包装成 `SESSION_QUERY_INVALID_SURFACE`；随后 `currentSurfaceEvents` 对每个当前 surface 事件调用 `snapshotSessionEvent(event)`（`adoptSessionEvent` 执行 `validateSessionEventData`、`validateSurfaceMetadata` 与 `assertMessageEventShape`，要求消息带非空 `id`、正确 `role`、合法 `source` 与数组 `content` 等），这些快照校验错误从 `currentSurfaceEvents` **直接抛出，不会被包装成 `SESSION_QUERY_INVALID_SURFACE`**。插件 `resolveCurrentSurface` 对 `readSurface` 调用处的 catch-all（捕获 `await read(sessionId)` 的整个拒绝）把两种错误都映射为 `diagnostic-unavailable`，用户层 fail-closed 不变（不产生报告、不写本地决定、不创建数据目录/决定文件、`diagnostic.read`/`decide`/`clear` 同样失败且不落盘、不接受新裁剪，租约仍释放）；没有 `readSurface` 的回退路径在本地折叠并短路，把 foldSurface/message projection 层非法的日志判为 `identityOk=false` → `incomplete/readOnly`（`identityUnverified` + `invalid-identity`，不接受新裁剪）；回退折叠只复现 DSH `foldSurface` + message projection 层语义，不复现 `snapshotSessionEvent` 的消息形状校验：仅在快照形状层非法的日志（如缺非空 `id`、`role`/`source` 形状非法或 `content` 不是数组，但 `foldSurface`/message projection 通过）回退折叠不复现该层、会按完整报告处理（`complete`），有 `readSurface` 时 `diagnostic-unavailable`。只有同一份合法日志，两条路径才都返回 complete，并给出相同条目、coverage 与 `surfaceFingerprint`。若宿主 `readSurface` 异常地未抛错而返回快照，插件仍用同一份原始日志折叠复核：与折叠出的当前 surface 不一致返回 `diagnostic-changed`；即使恰好一致，foldSurface/message projection 层非法的日志仍标 `identityUnverified` → `incomplete/readOnly`（fail-closed），绝不把 foldSurface/message projection 层非法的日志当完整报告。任何违反都使身份不可核验（`identityUnverified` → incomplete/readOnly）；折叠遇到首个非法事件即短路：保留已折叠前缀，把该 surface-eligible 非法事件追加到展示结果（不应用非法替换）后停止折叠剩余事件，不静默丢弃 surface-eligible 事件（非 surface-eligible 的非法投影事件不加入 surface，与 DSH 节点规则一致）。只有当前 surface 事件计入条目、coverage、findings 与 `surfaceFingerprint`；被替换/影子化的旧事件不参与诊断（旧压缩附件不得产生假 `unsupported-media`），`tool/call` 只作为原始日志里的配对元数据。不得使用 deprecated synchronous Session reader，也不能将 UI retention-capped nodes 当完整数据。

按需体检，不新增轮询或每步全日志重扫。同一 host context 内相同 session 的并发无 `signal` 读取，仅在首个捕获尚未提交草稿快照（`readDrafts` 未返回）时合并；首个捕获已读到草稿并进入 `observe`/`readSurface` 后到达的迟到调用不继承较早快照，而是开始自己的新捕获；不同 host context 即使 sessionId 相同也不合并；带 `signal` 的调用始终各自捕获。失效后重新捕获。生产上限固定为最多检查 2000 个**当前 surface** 事件、4 MiB 待检查文本 UTF-8 总量；历史原始日志再长也不得撑爆上限。超过上限返回显式 incomplete 与计数，不静默截断。先完成身份/完整性检查，再按 surface 顺序检查完整条目（surface 顺序是模型可见顺序，允许中间替换造成 seq 非递增），绝不截半条后声称全文相等。**incomplete 报告只读，不可接受新的裁剪决定。**

成本边界（如实记录，不夸大）：插件自身会遍历一次租约的原始日志做连续 seq 身份校验（O(原始日志事件数)），并做一次廉价的 `tool/call` 配对查找（只读取 type/callId/name，O(原始日志事件数)）；它只对**当前 surface 前缀（≤2000 条）里的 `tool/result` 所引用的 callId** 构建调用记录与参数 canonical 序列化，历史无关的大参数 `tool/call` 不会被序列化。`readSurface` 的第三重证明把 `readSurface` 快照与折叠出的当前 surface 按位置做 seq/type 与整事件结构深比较，成本与**当前 surface 事件负载大小之和**成正比（不是只按事件数 O(1) 计）；`readSurface` 成功返回时与回退路径都会用同一份 DSH 等价折叠校验核验原始日志（合法日志用 `Map<seq,node>` + 双向链表，每个事件至多入表/出表一次），合法日志的折叠遍历是 O(原始日志事件数 + 被替换节点总数)，不因 `replace` 区间反复全表扫描。整体成本不能虚报为 O(原始日志长度)：`sourceEventSeqs` 的格式与覆盖校验与其列出的元素数成正比；developer/message 的每个 tool-addition 都要扫描一次所引用 header 的工具表；tool/result 替换要对除 `message.content` 外的元数据做深比较（与元数据大小成正比）；`image/offload` 投影校验遍历每个 target 的目标消息 content 块，成本与其块数成正比，并维护已投影消息状态。遇到首个非法事件（seq 不连续、surface 元数据或上述 DSH 等价校验失败、替换端点缺失或 start 在 end 之后）时折叠立即短路：保留已折叠前缀并把该 surface-eligible 非法事件追加到展示结果（不应用非法替换），随后停止折叠剩余原始事件；因此反向替换长序列不会反复走到链尾或让链表增长，不会退化成 O(n²)，其后事件不再进入 surface/条目且身份不可核验（`identityUnverified` → incomplete/readOnly）。底层 `observeSession`/`readSurface`/`readSession` 自身可能读完整日志，应如实记录性能限制，不声称硬性限制了底层 I/O 内存。

## 5. V1 规则（固定，不自行新增）

| ID | 规则与条件 | 输出 / 可操作性 |
|---|---|---|
| D01 | 当前占用与窗口都已知、同口径且窗口 >0 | 比例；≥80% notice、≥95% high。只是容量提醒；不可裁剪全局上下文 |
| D02 | 支持迁移、尚未 deleted 的单条有效正文+reasoning Unicode 码点数 >8192 | notice，定位、展开；符合能力门禁可逐条接受不迁移；8192 不触发，8193 触发 |
| D03 | ≥2 个 inject/skill 的纯文本 user-message，producer 已可靠识别且相同，完整有效正文、reasoning、角色和来源形态完全相同 | notice；列全部身份，不预选保留项，不批量删除。普通 user/assistant、tool-result 技能、图片/附件条目、producer 未知均不参加自动重复分组 |
| D04 | current tool-result tokens 与 current total 同一口径、完整且 total>0，比例≥50% | info，只读定位筛选；无可靠口径则 unknown，不自行估值补齐 |
| D05 | 检测到图片块 | notice，注明当前文字迁移会遗漏 N 个图片块；纯图片不伪造文本候选，不提供裁剪图片动作 |
| D06 | 文件/未知媒体、工具配对缺失、非法身份/结构等既有迁移拒绝条件 | high + migration blocker；禁止绕过、静默丢弃或由建议自动修复 |
| D07 | 数据缺失、测量不同切、producer 未知影响检查、覆盖超限、不能判断迁移可行性 | info，明确未知/未覆盖；缺数据不是零，也不是健康 |

D02/D03 只是候选整理理由，不是“错误”。同一条命中多规则只能有一个生效去留决定，证据可多条。D03 不忽略空白、不 Unicode 归一化、不忽略标点；空文本不构成重复信号。单条命中大小与重复时合并展示或共享同一 sourceKey 决定，计数去重。

范围外：语义重复、事实冲突、陈旧判断、预测增长、cache 命中降低=退化、272k 硬阈值、6800 轮效果保证、自动批量保留最新。

## 6. 本地决定与 manifest 合同

### 6.1 状态

未处理 → `trim`（人明确接受，本次不迁移） / `keep`（人拒绝建议） / `dismiss`（仅隐藏该发现）；任何状态可撤销回未处理。

- `dismiss` 只影响报告展示，不能传到 `kept`、不能改变 delivery。
- `keep` 是对体检裁剪的拒绝，不覆盖用户主动删除；不会取消本地编辑。
- `trim` 不清空编辑、原文或删除墓碑；有人工编辑时人工编辑优先，所以可能显示“裁剪决定被人工编辑覆盖”。
- 没有接受的建议不得传给 manifest。保持 `用户删除 > 明确保留 > 人工编辑 > 已接受裁剪 > 默认保留`。
- 当前 `buildManifest` 将任何草稿（包括 deleted-only 墓碑）当编辑的路径需要负例审计：明确保留不能使墓碑空正文覆盖原文；仅真正存在编辑正文时覆盖 candidate text。

### 6.2 存储与过期

独立诊断决定 JSON，不修改现有 draft v1 文件格式。位于现有插件数据目录；文件名对 session ID 安全编码/hash，不拼任意路径。

保存 schema/rulesVersion、sessionId、reportRevision、source/draft 版本、decision revision、逐 sourceKey 决定、证据理由、确认时间。服务端计算目标与理由；客户端不能提交任意正文、foreign sourceKey 或伪造省略范围。

并发 mutation 要 CAS：先校验期望 revision，不匹配即明确 conflict（包括旧 revision 的重试）；通过 CAS 后重复同状态不产生额外 revision。客户端遇重试冲突需重读确认已落地，不盲目重发。临时文件+原子 rename，失败保留上版；沿用现有持久写可靠模式。坏 JSON/未知版本/身份错位拒绝，不当空表处理。

source/draft/rulesVersion 任一变化后旧决定整体 stale，不自动迁移到新报告；提示重新检查，旧条目可查看/清除但不继续影响 delivery。即使只是新增来源消息也按此保守规则失效。来源无法核验则不应用。未使用过该功能的旧 carrier/草稿保持原行为。

### 6.3 API（插件现有 channel 内，非模型工具）

- `diagnostic.read`：sessionId；只读报告与决定状态，不能自动保存报告、创建目录或启动会话。
- `diagnostic.decide`：sessionId、reportRevision、expectedDecisionRevision、目标 finding/sourceKey、action=`trim|keep|dismiss|clear`；这是用户操作的本地写，严格白名单/重验/同会话锁。
- `diagnostic.clear`：sessionId、expectedDecisionRevision；用户明确清除该会话所有体检决定，不改普通草稿。

本地写沿用现有 live + turn closed 门禁；读取空闲/运行/冷会话的能力如实显示，运行中报告只读且不能用于随后无重验写入。使用现有认证 connection channel，不新开端口、不新增全局 route。稳定错误码至少区分 unavailable/changed/conflict/incomplete/corrupt/invalid-target；`diagnostic.read` 的附加字段 `overriddenKeys`/`turnOpen` 形状非法走共享码表 `src/shared/redline-errors.ts` 的 `diagnostic-read-invalid`（保留字段级解析码与原因，不误导为决定文件损坏），报告/决定文件损坏仍走 `diagnostic-corrupt`；保留可操作错误细节。

### 6.4 carrier 接线

`carrier.plan` 读取有效决定，只有有效 trim/keep 进入 buildManifest。确认 token 增加可选 diagnostic revision；旧 token 在未存在决定时保留兼容，有决定则要求重新预览。确认前诊断决定变化、来源/草稿变化均拒绝旧确认。

source 观察与决定 mutation/plan/start 使用统一的 session 级序列化或等价 CAS 临界区，不可仅靠各自互不相干的锁；保证重验到冻结之间没有 await 窗口允许本地决定偷换。

确认后冻结最终正文、配置和所审诊断版本。恢复只使用 executionInput，绝不重跑诊断。新字段 optional，旧 ledger 原样可读；不改变 fixed ID/result attribution/return 路径。

默认方案显示 carried/deleted/effective trimmed/explicit kept 数量；counts 不包括被人工编辑覆盖的 trim。

**实施补充（2026-10-20，条目级审计）**：确认时额外把**逐条去向清单**（每条来源身份 + 动作 + 裁剪理由，**不含正文**）连同指纹一起冻结进台账，
并由 `carrier.plan` 以 `decisionSnapshot` 随预览返回（见 [redline-carrier-ops.ts](<../src/host/redline-carrier-ops.ts#L593-L629>)）。理由：`counts` 只能回答"少了几条"，回答不了"少的是哪条、为什么"；
而这正是 §4.1 第三层与 §4.2 证据定位要的可复原性。它是可选字段，旧台账原样可读、原样恢复；不改变投递权威与恢复语义。旧面板确认框（曾在其中以折叠清单呈现"本次没有带进去的条目"）已于 2026-12-18 下线，当前没有 L0 迁移界面入口呈现该清单，宿主返回与冻结字段保留。token 缩减不是账单节省。最终文本被改动后以实际文本字节/字符数展示，条目统计明确降级为默认方案参考。

## 7. UI 合同

“上下文体检”卡作为独立模块保留（`src/client/components/diagnostics.tsx` + `src/client/redlineDiagnostics.ts` + `src/client/styles/diagnostics.css`）；旧面板与旧确认框已于 2026-12-18 正式下线，本轮不注册临时 UI 入口，等待后续独立入口挂载。以下为卡片自身行为契约：

- 初始为“运行体检”，用户主动触发；显示 loading/ready/incomplete/error/stale/empty，不自动后台循环。
- 顶部显示检查范围、版本提示与发现数，不显示神秘分数/未经选择的预计节省。
- 按 high→notice→info、规则 ID、surface 顺序稳定排序；列表首屏最多 20 组，“显示更多”展开已有结果，不丢 finding。
- 每项显示证据与定位/全文入口；没有 `onLocate` 时按身份直接读取全文展示；定位不成功（retention/被移除）明确提示并提供按身份读取全文，不伪造定位成功。
- “本次不迁移”在该条 finding 下方展开行内确认框（非模态，不是旧面板弹窗），展示具体 sourceKey、可展开的完整正文及其仅影响迁移副本的说明，由用户确认后经 `diagnostic.decide` 保存；不是确认创建会话；行内确认框按 `findingId + key` 双匹配隔离。
- “保留”“忽略”“撤销”含义明确；只通过 `diagnostic.decide` / `diagnostic.clear` 写插件本地决定，不复制迁移写逻辑，不依赖旧面板编辑/删除入口。
- 显示 stale 决定不生效；禁止沿用旧报告按钮。切会话后旧异步结果不得污染新会话。
- 独立主题 token、`redline-` 命名空间、双语、键盘可达、焦点/aria、窄屏可用。
- 取消体检动作不创建会话、不写会话日志、不改变普通草稿；重复点击不重复保存。

## 8. 证据与不可误读的现状

- [正式 carrier 创建](<../src/host/redline-session-control.ts#L828-L836>) 不传 seed；不得借此任务改造。
- [manifest](<../src/redline/manifest.ts>) 的 trimmed/kept 是纯函数能力，已由 `carrier.plan` / `carrier.start` 接线有效诊断决定（见 §6.4）；当前没有诊断 UI 入口可供操作，不能从界面读写决定。
- 当前 plan **已接线**诊断决定（见 §6.4）：[readDiagnosticDecisions](<../src/host/redline-carrier-ops.ts#L150-L166>) 读取决定文件、[appliedDecisionsOf](<../src/host/redline-carrier-ops.ts#L179-L206>) 用同一次体检捕获重验并折算有效 trim/keep，`prepareCarrierPlan`（L548–564）把有效决定传入 `buildManifest`，[planCarrier](<../src/host/redline-carrier-ops.ts#L750-L791>)（L750–791）在同一把会话锁内生成带 `diagnosticRevision` 的确认 token，`startCarrier`（L859–869）拒绝与当前决定版本不符的旧确认；`src/host/redline-channel.ts` 现 182 行，只保留 op 表与路由（诊断 op 注册在 L118–123）。
- [现有能力表](<../src/shared/redline-ability.ts#L93-L115>) 是迁移副本能力，不是 live replacement 权限表。旧注释不能覆盖实际行为。
- 研究阶段的 seed spike（`tests/spike/carrier-seed.spec.ts`）已随本线纳入版本库，仅作研究证据，不是范围内实现；保护用户原有未提交内容。

未来 AI 重建、历史材料选择、持续 Agent 都是后续独立需求；完成 V1 后停止，不自动继续路线图。

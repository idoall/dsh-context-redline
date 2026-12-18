# 诊断模块跨端契约与引用扇出（只读调查）

- Worktree：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`
- 基线：`HEAD ad6632982c162bfcaab31dbb4b58a02f9a48a458`（`git status --porcelain` 调查开始时为空；本文件是唯一新增文件，源码零修改）。
- 时间线引用：`tree=tree-1cdd3c73e1a5bee5`；任务 `baseline`。
- 调查方法：`code_index(status)` → `code_search` / `code_refs` → 全仓 `rg` + `read` 逐行核对；未用抽样截断。

## 0. 一句话结论

诊断模块目前在**源码 import 层**已经不 import 旧面板（`contextView.tsx` / `browser.tsx` / `redlineDrafts.ts` / `childCard.tsx`），真正的耦合是**数据/回调耦合**：`DiagnosticsCard` 仍要外部传入 `drafts`（旧面板 `useRedlineDrafts` 的 `redline.table`）和 `onLocate`（旧 `contextView` 的 `locateDiagnosticSource`），客户端还单独调用旧面板的 `turnState` op，而 `DiagnosticReadValue` 只有 `{ report, decisions }`，没有 `overriddenKeys` 或顶层 `turnOpen`。另外，`diagnostics.tsx:399` 的确认框渲染条件确实漏判 `findingId`；`tests/client-ui/diagnostics.spec.tsx:650-665` 硬编码了旧面板三卡顺序（还额外 import 了 `makeChildCard` 并测试承载会话卡，删 `childCard.tsx` 时这份 spec 也会断）。

## 1. 检索命令与完整结果统计

### 1.1 code_index / code_search / code_refs

`code_index({action:'status', repoRoot:<worktree>})`：
- `files indexed: 452`，`symbols: 6971`，`index up to date`。
- `index incomplete: 8 partial, 0 failed`；可见告警包括 `src/client/components/browser.tsx:1411`、`src/client/components/stackedBar.tsx:158`、`tests/channel/case-insensitive-wiring.spec.ts:1`。索引仍是可用基线，但下面凡涉及字符串/字段/类型别名/局部状态的地方都用 `rg` 全量补齐。

| `code_search` 查询（limit 50） | 返回数 | 关键命中（文件:行） |
|---|---:|---|
| `DiagnosticReadValue` | 2 | `src/shared/redline-diagnostics.ts:1016`（interface）、`:1082`（`parseDiagnosticReadValue`） |
| `DiagnosticReadResult` | 0 | 仓库不存在该符号 |
| `readDiagnostics` | 3 | `src/client/redlineChannel.ts:1899`；另 2 条是无关命名（`redline-diagnostic-store.ts:131`、`redline-carrier-ops.ts:150`） |
| `DiagnosticsCardProps` | 1 | `src/client/components/diagnostics.tsx:34` |
| `useRedlineDrafts` | 1 | `src/client/redlineDrafts.ts:65` |
| `DraftTable` | 1 | `src/shared/redline-drafts.ts:73`（type alias） |
| `onLocate` | 0 | 索引中无该符号 → 必须 `rg` |
| `confirm` | 22（模糊） | 全是 `confirmedConfigOf` / `ConfirmInput` / `confirmButton` / `confirmModal` 等无关命中；无名为 `confirm` 的符号，无 `diagnostics.tsx` 命中 → 必须 `rg` |

`code_refs({direction:'both', limit:100, repoRoot:<worktree>})`：
- `DiagnosticReadValue`：callers 0 / callees 0（接口类型不产生调用边，不能当作无引用）。
- `readDiagnostics`：callers 10 → `src/client/redlineDiagnostics.ts:270,315,349`；`tests/client-logic/diagnostics.spec.ts:113,155,166,175,180,220,229`。callees 1 → `parseDiagnosticReadValue`（`:1903`）。
- `DiagnosticsCardProps`：callers 0 / callees 0。
- `useRedlineDrafts`：callers 2 → `src/client/components/contextModal.tsx:47`、`src/client/components/contextView.tsx:1341`。
- `DraftTable`：callers 0 / callees 0（类型别名无解析结果）。
- `parseDiagnosticReadValue`：callers 1 → `src/client/redlineChannel.ts:1903`；callees → `isRecord:1083`、`parseDiagnosticReport:1084`、`parseDiagnosticDecisionState:1086`。
- `parseDiagnosticReport`：callers 17（1 个源码调用 `parseDiagnosticReadValue:1084` + 16 个测试调用，见 `tests/edit/diagnostic-contract.spec.ts` 与 `tests/edit/diagnose.spec.ts`）。
- `readTurnState`：callers 3 → `src/client/childSessions.ts:149`、`src/client/redlineDiagnostics.ts:270`、`src/client/redlineDrafts.ts:83`。
- `diagnosticTrimOverriddenByEdit`：callers 1 → `src/client/components/diagnostics.tsx:313`；callees 索引把 `Object.prototype.hasOwnProperty.call` 误解析成 `redlineChannel.ts:89`（索引解析误差，已用源码核对）。
- `diagnosticsStatusOf` callers 8；`diagnosticGateOf` callers 16（1 源码 + 15 测试）。

### 1.2 补齐用的全仓 rg 命令与完整统计

均排除 `evidence/**` 与 `lib/**`（这两处不是源码；初次统计含 `lib`/`evidence` 外全仓，`evidence` 当时只有一个空目录结构且未新增本文件）。执行过的命令形态：
```bash
rg -n --no-heading -g '!evidence/**' -g '!lib/**' -e '<TERM>' . | wc -l
rg -l -g '!evidence/**' -g '!lib/**' -e '<TERM>' . | wc -l
rg -c --no-heading -g '!evidence/**' -g '!lib/**' -e '<TERM>' . | sort
```

| 检索项 | 行数 | 文件数 | 分文件行数（完整） |
|---|---:|---:|---|
| `DiagnosticReadValue` | 16 | 5 | `src/client/redlineChannel.ts` 5、`src/client/redlineDiagnostics.ts` 5、`src/host/redline-diagnostic-ops.ts` 2、`src/shared/redline-diagnostics.ts` 2、`tests/channel/diagnostics.spec.ts` 2 |
| `DiagnosticReadResult` | 0 | 0 | 不存在 |
| `readDiagnostics` | 13 | 3 | `src/client/redlineChannel.ts` 1、`src/client/redlineDiagnostics.ts` 4、`tests/client-logic/diagnostics.spec.ts` 8 |
| `DiagnosticsCardProps` | 4 | 2 | `src/client/components/diagnostics.tsx` 2、`tests/client-ui/diagnostics.spec.tsx` 2 |
| `useRedlineDrafts` | 5 | 3 | `src/client/components/contextModal.tsx` 2、`src/client/components/contextView.tsx` 2、`src/client/redlineDrafts.ts` 1 |
| `DraftTable` | 60 | 12 | `src/shared/redline-drafts.ts` 20、`src/client/redlineChannel.ts` 9、`tests/edit/manifest.spec.ts` 8、`src/client/redlineDrafts.ts` 4、`tests/channel/diagnostic-capture.spec.ts` 4、`src/host/redline-diagnostics.ts` 3、`src/host/redline-domain.ts` 3、`src/client/components/diagnostics.tsx` 2、`src/client/redlineDiagnostics.ts` 2、`src/redline/manifest.ts` 2、`tests/edit/drafts.spec.ts` 2、`src/host/redline-carrier-ops.ts` 1 |
| `onLocate` | 29 | 5 | `src/client/components/requestDetail.tsx` 14、`tests/client-ui/diagnostics.spec.tsx` 5、`tests/client/components/requestDetail.spec.ts` 5、`src/client/components/diagnostics.tsx` 3、`src/client/components/contextView.tsx` 2 |
| `turnOpen` | 193 | 48 | 见下（诊断核心文件：`src/shared/redline-diagnostics.ts` 4、`src/client/redlineDiagnostics.ts` 0 命中 `turnOpen` 仅 1 命中 `turnKnown`、`src/host/redline-diagnostics.ts` 3、`src/host/redline-diagnostic-ops.ts` 2） |
| `sourceKey` | 266 | 27 | 诊断核心：`src/shared/redline-diagnostics.ts` 24、`src/redline/diagnose.ts` 19、`src/redline/manifest.ts` 15、`src/host/redline-diagnostics.ts` 9、`src/host/redline-diagnostic-ops.ts` 7、`src/client/components/diagnostics.tsx` 8、`src/client/components/contextView.tsx` 7、`src/client/redlineDiagnostics.ts` 3、`src/client/redlineChannel.ts` 2、`tests/channel/diagnostics.spec.ts` 38 |
| `diagnostic\.read` | 43 | 12 | `src/client/components/diagnostics.tsx` 1、`src/client/redlineChannel.ts` 2、`src/host/redline-channel.ts` 1、`src/host/redline-diagnostic-ops.ts` 3、`src/host/redline-diagnostics.ts` 1、`src/shared/redline-diagnostics.ts` 5、`tests/channel/diagnostic-carrier.spec.ts` 8、`tests/channel/diagnostics.spec.ts` 5、`tests/client-logic/diagnostics.spec.ts` 1、`tests/client-ui/diagnostics.spec.tsx` 8、`docs/19-context-diagnostics-v1.md` 2、`docs/archive/20-context-diagnostics-execution.md` 6 |
| `parseDiagnosticReadValue` | 4 | 3 | `src/client/redlineChannel.ts` 2、`src/client/redlineDiagnostics.ts` 1、`src/shared/redline-diagnostics.ts` 1 |
| `diagnosticTrimOverriddenByEdit` | 3 | 2 | `src/client/components/diagnostics.tsx` 2、`src/client/redlineDiagnostics.ts` 1 |
| `readTurnState` | 10 | 6 | `src/client/childSessions.ts` 2、`src/client/redlineChannel.ts` 1、`src/client/redlineDiagnostics.ts` 2、`src/client/redlineDrafts.ts` 2、`src/host/redline-channel.ts` 2、`src/host/redline-draft-ops.ts` 1 |
| `redline-diag` | 315 | 26 | 主要是 `tests/client-ui/diagnostics.spec.tsx` 76、`src/client/styles/diagnostics.css` 86、`src/client/components/diagnostics.tsx` 98 |

因索引不可靠而用 `rg`/`read` 逐条补证的点：
1. `DiagnosticReadResult` 索引 0、`rg` 0 → 确实不存在，不能写成已有类型。
2. `onLocate` 索引 0、`rg` 29 行/5 文件 → 诊断相关 3 行（`diagnostics.tsx:43,150,153`）+ `contextView.tsx:1527,1607` 传入；其余 24 行是旧 `requestDetail.tsx` 自己的同名回调及测试，与诊断无关。
3. `confirm` 索引模糊 22 条均无关；`diagnostics.tsx` 的确认框是局部 state（`diagnostics.tsx:86,107,108,399`，另 2 行是 class/data 属性名含 `confirm`）与 `tests/client-ui/diagnostics.spec.tsx:384,386,387,390,411`，只能 `rg` + `read`。
4. `DiagnosticReadValue` 接口本身没有调用边（code_refs 0），但 `rg` 证明它被 5 个文件 16 行引用（含客户端传输/状态、宿主构造、共享定义/解析器、channel 测试）；`DiagnosticsCardProps`、`DraftTable` 同理（0 调用边，实有 4/60 行引用）。
5. `turnOpen`（193 行/48 文件）、`sourceKey`（266 行/27 文件）、`diagnostic.read`（43 行/12 文件）是字段/字符串而非符号，索引不建立字段引用边，全部用 `rg` 统计 + `read` 核对诊断相关行。
6. 索引把 `diagnosticTrimOverriddenByEdit:194` 的 `.call` 解析指向 `redlineChannel.ts:89`，与源码不符；源码实为 `Object.prototype.hasOwnProperty.call(drafts, slot)`（`src/client/redlineDiagnostics.ts:194`）。

## 2. 共享契约现状（`src/shared/redline-diagnostics.ts`）

- **`DiagnosticReadValue` 定义**：`src/shared/redline-diagnostics.ts:1015-1019`，只有 `readonly report: DiagnosticReport` 与 `readonly decisions: DiagnosticDecisionState`；**当前没有 `overriddenKeys`，也没有顶层 `turnOpen`**。
- **读取回答解析器**：`parseDiagnosticReadValue(raw, expectedSessionId?)` 在 `src/shared/redline-diagnostics.ts:1082-1089`。逐行行为：`:1083` 非对象 → `read-not-object`；`:1084-1085` `parseDiagnosticReport(raw.report, expectedSessionId)`；`:1086-1087` `parseDiagnosticDecisionState(raw.decisions)`；`:1088` 返回 `{ report, decisions }`。解析器**不拒绝未知额外字段**（只取 `raw.report`/`raw.decisions`）→ 新宿主多返回字段时，旧客户端可继续解析（向后兼容）；反过来老宿主缺 `overriddenKeys`/顶层 `turnOpen` 需要新解析器显式兼容。
- **报告契约与老宿主缺省值**：`DiagnosticReport` 接口 `src/shared/redline-diagnostics.ts:257-285`；`DiagnosticInput` `:220-239`。
  - `parseDiagnosticReport` 在 `:585-681`。`:632-635` 强制 `incomplete/readOnly/live/turnOpen` 都是 boolean，缺任一或类型不对 → `report-flags`；**`raw.turnOpen` 缺失会被拒绝**。
  - `turnKnown` 是后加可选防线：`:636-640` 若存在必须 boolean；`:669` `turnKnown: raw.turnKnown ?? true`（缺省按已知处理，注释明确为兼容老客户端/老夹具）。接口 `:274-276` 同为可选。
  - 决定状态 `DiagnosticDecisionState` `:1002-1013`（`revision/stale/entries/counts`）；单条决定 `DiagnosticDecisionEntry` `:686-698` 只有 `key/action/findingId/ruleId/reason/decidedAt`，没有覆盖标记。
- **来源身份**：`DiagnosticSourceKey` 为 event（`:134-139`）或 request-material（`:141-148`）联合；`diagnosticSourceKeyOf` `:156-168`，event 串为 `event:<sourceSessionId>:<seq>:<type>`，request-material 用 6 段冒号拼接。`DiagnosticEntry` `:174-207` 同时给出 `sourceKey`（`:176`）、`sourceText`（`:182`）、有效 `text`（`:184`）、`deleted`（`:193`）、`edited`（`:195`，注释「是否存在人工编辑正文」）。
- **报告生成**：`src/redline/diagnose.ts:545-580` 的 `diagnose()` 输出 `report` 不含 `entries`（只有 `counts.entries` 等），所以 `diagnostic.read` 的 `report` 里看不到逐条 `edited`/`deleted`。`diagnoseRules` 在 `:242-244` 定义 `readOnly = !input.live || input.turnKnown === false || input.turnOpen || incomplete`；`:535` 在 `readOnly` 时从 finding actions 撤掉 `trim`。

## 3. 宿主 `diagnostic.read` 当前如何取草稿 / 编辑 / turnOpen

### 3.1 接线
- `src/host/redline-channel.ts:52-53` 引入 `DIAGNOSTIC_OPS` 与 draft ops；`:88-94` 注册 `node.read`、`turnState`、`draft.*`；`:118-123` 把 `DIAGNOSTIC_OPS` 合并进同一 `OPS` 表（`diagnostic.read`/`decide`/`clear` 在 `src/host/redline-diagnostic-ops.ts:362-367`）。

### 3.2 `diagnosticRead` 处理链
- `src/host/redline-diagnostic-ops.ts:242-260`：`diagnosticRead` 校验 `sessionId`（`:243-244`）→ `runDiagnostic(ctx, sessionId)`（`:245-246`）→ `openStore(ctx)` + `store.value.read(sessionId)`（`:247-254`，只读决定文件）→ 构造 `DiagnosticReadValue`（`:255-258`）只有 `{ report: report.value, decisions: decisionStateOf(file, scopeOf(report.value)) }` → `redlineOk(value)`（`:259`）。**handler 本身不读草稿文件，也不直接计算编辑覆盖集合**。
- `runDiagnostic`：`src/host/redline-diagnostics.ts:1005-1018`，先 `captureDiagnosticInput(ctx, sessionId, options)`（`:1010`），再 `redlineOk(diagnose(captured.value))`（`:1013`）。
- `captureOnce`：`src/host/redline-diagnostics.ts:1086-1127`。`:1101` 先 `const drafts = await readDrafts(ctx, sessionId)`，失败直接返回（`:1102`）；`:1103-1104` 草稿快照提交后 `onSnapshot?.()` 关闭并发合并；`:1106-1114` 调 `sessionQuery.observeSession`；`:1123` `assemble(ctx, sessionId, face, drafts.value, surface.value)`。
- **草稿读取**：`readDrafts` `src/host/redline-diagnostics.ts:771-790`。`:772-773` 无 `dshHomePath` 时返回空表 `{}`；`:776` 目标为 `join(home(REDLINE_DATA_DIR_NAME), draftFileName(sessionId))`；`:780-785` `readFile` 只有 `ENOENT` 当空，其余 io 错误 `diagnostic-unavailable`；`:787-788` `parseDrafts(raw, sessionId)` 损坏 → 返回 `draft-corrupt` 等错误；`:789` 返回 `DraftTable`。全程只读，无 mkdir/write。
- **编辑如何进入报告/捕获**：`assemble` `src/host/redline-diagnostics.ts:1329-1358`。`:1332` `const edit = editOf(draftsTable, scanned.seq)`；`:1333-1338` 构造原始 row；`:1339-1358` 生成 entry：`sourceKey: scanned.sourceKey`（`:1341`）、`sourceText: scanned.sourceText`（`:1345`）、`text: effectiveText(row, draftsTable)`（`:1346`）、`reasoning: effectiveReasoning(...)`（`:1348`）、`isError`（`:1349`）、`deleted: isDeleted(draftsTable, scanned.seq)`（`:1352`）、`edited: edit !== undefined && hasEditBody(edit)`（`:1353`）。注意 `edited` 仅看 `editOf`（`editOf` 用 `hasEditBody` 且只接受有正文/思考文本的条目，见 `src/shared/redline-drafts.ts:209-215`），**不排除删除墓碑上残留的编辑稿**（`deleted` 是另一个字段）。
- **覆盖/草稿修订**：`:1452-1464` 返回 `DiagnosticInput`，含 `draftRevision: draftRevisionOf(sessionId, draftsTable)`（`:1456`）、`entries`（`:1459`）、`turnKnown`（`:1462`）、`turnOpen`（`:1463`）。`diagnose()` 再把 `draftRevision` 写进 `report`（`src/redline/diagnose.ts:555`），并在 `reportRevision` 里参与计算（`:556-564`）。

### 3.3 turnOpen / turnKnown 来源
- `src/host/redline-diagnostics.ts:1368-1398`（注释说明是从 `redline-channel.ts` 复制的小段，不能 import 该文件）：`:1370` `ctx.get('sessions')`，`:1372-1376` `sessions.get(sessionId)`，`:1377` `live = session !== undefined && session !== null`。
- `turnKnown`/`turnOpen` 初值均 `false`（`:1384-1385`）；只有 `live` 为真且 `sessionQuery.listEvents` 可用时：`:1387-1393` 取 boundary 事件 → `turnStateOf(true, boundary)` → 写入 `state.known/state.open`；读取异常 → `turnKnown = false`（`:1394-1396`）。无 `listEvents` 时维持 `known:false, open:false`。`listEventsFace` 在 `:1468-1473` 从 `ctx.get('sessionQuery').listEvents` 绑定。
- 返回：`live, turnKnown, turnOpen` 在 `src/host/redline-diagnostics.ts:1461-1463`；`diagnose()` 把 `live/turnKnown/turnOpen` 放进 report（`src/redline/diagnose.ts:571-573`）。
- 独立 `turnState` op（客户端当前诊断也在用）在 `src/host/redline-channel.ts:90` 注册，handler `src/host/redline-draft-ops.ts:49-53` 调 `turnStateOfSession`（`src/host/redline-domain.ts`），语义同 `turnStateOf`（`src/shared/redline-turn.ts:37-56`：最后一个 turn/start vs turn/end；`!live || events===null` 返回 `known:false`）。
- 服务端写门禁：`diagnosticDecide` `src/host/redline-diagnostic-ops.ts:274-286` 每次重新 `runDiagnostic` 并检查 `!current.live`（`:277`）、`turnKnown === false`（`:279`）、`turnOpen`（`:280`）、`reportRevision`（`:281-283`）、trim 时 `incomplete || !coverage.complete`（`:284-286`）；`diagnosticClear` `:333-339` 同样检查 `live/turnKnown/turnOpen`。

## 4. 客户端对旧面板/草稿的依赖

### 4.1 `src/client/redlineDiagnostics.ts`
- import 列表 `:18-36`：`react`、共享诊断/错误、`import type { DraftTable, LocalEdit } from '../shared/redline-drafts'`（`:28`）、`import type { TurnState } from '../shared/redline-turn'`（`:29`）、`clearDiagnostics/decideDiagnostic/readDiagnostics/readTurnState`（`:30-36`）。**当前没有 import `contextView`/`browser`/`redlineDrafts`/`childCard`**；耦合来自 `DraftTable` 数据类型与独立 `readTurnState` 请求。
- `useDiagnostics(sessionId)` `:227-383`：状态含 `read`（`DiagnosticReadValue | null`，`:229`）与独立 `turn`（`TurnState`，`:232` 初值 `{known:true,open:false}`，`:244` 切会话重置）。`run()` `:261-275` 在 `:270` `Promise.all([readDiagnostics(sessionId), readTurnState(sessionId)])`，`:272` `turnState.ok ? turnState.value : TURN_UNKNOWN`（`TURN_UNKNOWN = {known:false,open:false}`，`:219`）。即**一次体检发两个 op**：`diagnostic.read` 与旧面 `turnState`。`decide` `:277-327` / `clear` `:329-361` 的冲突重读只重读 `readDiagnostics`（`:315`、`:349`），不重读 `turnState`。
- `diagnosticGateOf(report, decisions, turn)` `:115-133`：`:121` `if (!turn.known)` → `not-live` hard；`:122` `if (turn.open)` → `turn-open` hard；`:127` `!report.live` → `not-live`；`:128` `report.turnKnown === false` → `not-live`；`:129` stale → 只允许 clear soft；`:130` incomplete → keep/dismiss/clear soft；`:131` report.readOnly → clear hard；`:132` 全部动作。**函数完全不读 `report.turnOpen`**（rg 在 `src/client/redlineDiagnostics.ts` 中 `turnOpen` 0 命中，只有 `:128` 的 `turnKnown`）。门禁还有两件事：(a) 若 UI 用 `report.turnOpen:true` 但独立 `turnState` 显示 closed，客户端不会显示 turn-open（服务端仍会在 `diagnostic-ops.ts:280` 拒绝）；(b) hard turn 判定在 stale/incomplete 之前（现有测试依赖该优先级）。
- `diagnosticTrimOverriddenByEdit(key, drafts)` `:190-197`（注释 `:184-189`）：`:191` `diagnosticEventSeqOf(key)` 解析 `event:<session>:<seq>:<type>`（`:136-147` 只取 `seq/type`，**不校验 `sourceSessionId`，也不校验 type 是否属于该事件**）；request-material/垃圾串返回 null → `:192` false；`:193-194` 用 `String(event.seq)` 查 `drafts` 自有键；`:195-196` 判定为 `edit.text.trim() !== '' && edit.deleted !== true && edit.excluded !== true`。它**没有用 `hasEditBody`**：只改 `reasoning` 的编辑为 false；仅空白的 `text` 也为 false；而宿主 manifest 用 `hasEditBody = text !== '' || reasoning !== ''`（`src/shared/redline-drafts.ts:95-97`）。
- 客户端传输：`src/client/redlineChannel.ts:1899-1906` `readDiagnostics` POST `{op:'diagnostic.read', sessionId}`，`:1903` `parseDiagnosticReadValue(answer.value, sessionId)`，解析失败映射 `diagnosticCorrupt` 并保留 `code: message`（`:1904`）；`readTurnState` `:139-140` 独立发 `{op:'turnState'}`；`decideDiagnostic` `:1909-1927`、`clearDiagnostics` `:1930-1939`。

### 4.2 `src/client/components/diagnostics.tsx`
- import `:19-32`：只有 `react`、`ViewKit`、共享诊断/错误、`import type { DraftTable } from '../../shared/redline-drafts'`（`:22`）、`diagnosticTrimOverriddenByEdit`（`:28`）、`useDiagnostics`（`:30`）、`readRow`/`RedlineResult`/`RedlineRow`（`:32`）。同样**无旧面板 import**。
- `DiagnosticsCardProps` `:34-46`：`sessionId?`（`:36`）、`drafts?: DraftTable`（`:37-38`，注释说明只看插件本地状态）、`onLocate?: (sourceKey) => boolean`（`:39-43`）、`readFullText?`（`:44-45`）。
- 组件内部：`useDiagnostics(props.sessionId)` `:84`；`confirm` 状态 `:86` 为 `{findingId, key} | null`；`confirmBody` `:87`；`locateFailed` `:89`；`texts` `:90`；`openConfirm(findingId,key)` `:143-146`；`runCheckup` `:141`。
- **覆盖标记**：`:310-314` 每个 sourceKey 求 `decision = decisionOf(...)`（`:55-69`）与 `overridden = key !== null && decision?.action === 'trim' && diagnosticTrimOverriddenByEdit(key, props.drafts ?? {})`（`:313`）；`:382-384` 渲染 `data-redline-diag-trim-overridden` 提示 `diag.trim.overridden`。即旧面板 `drafts` 仅用于这一个标记。
- **onLocate 降级现状**：`:148-153` `locate(key)`：`sourceKey = diagnosticSourceKeyFromString(key)`，`found = sourceKey !== null && props.onLocate !== undefined ? props.onLocate(sourceKey) : false`；`:151` 写入 `locateFailed[key] = !found`；`:152` 未找到会清 `texts[key]`。定位按钮在 `:322-329` 对任何非 null event key 都渲染（不管是否传 `onLocate`）。失败块 `:385-398` 显示「定位失败」+ 按身份读全文按钮（`:390-395` 调 `loadInto(key, event.seq, setTexts, null)`）；`loadInto` `:118-139` 调 `readFullText(seq)`；默认 `readFullText` `:110-116` 走 `readRow(props.sessionId, seq)`（即 `node.read`）。**当前未传 `onLocate` 时并不会自动读全文**：只显示失败提示与按钮，必须再点一次；这需要在 WP1 按「直接走按身份读全文降级路径」明确并补测试。
- **确认框**：`trimConfirm` `:234-288`：`:239` `data-redline-diag-trim-confirm: key`，`:245` 精确 sourceKey，`:246-257` 可展开全文（`loadInto` 到 `confirmBody`），`:268` 说明只影响迁移副本，`:270-276` 取消，`:277-288` 确认按钮点击 `diagnostics.decide('trim', {findingId: finding.id, key})`（`:284`）。
- **P2 缺陷（约 399 行）**：渲染条件在 `:399`：`confirm !== null && key !== null && confirm.key === key ? trimConfirm(finding, key) : null`，**没有比较 `confirm.findingId === finding.id`**。而 `confirm` 在 `:86`/`:143-146` 已保存 `findingId`；`:284` 与 `trimConfirm(finding,key)` 使用当前行的 `finding.id`。若两个 finding 共用同一个 sourceKey（例如 D02 大文本与另一规则同时指向同一 `event:...`），点击一行「本次不迁移」后两行都会匹配 `confirm.key === key` 并渲染确认框；点击另一行的确认按钮会把那一行的 `finding.id` 与同一个 key 配对提交（宿主 `resolveTarget` 虽会按 `findingId` 校验 finding 是否存在/动作/sourceKeys，但可能形成用户未预期的 finding 归因；同时 UI 出现两个重复 dialog）。修复应在 `:399` 同时加 `confirm.findingId === finding.id`。
- 源码级 guard 测试当前 `tests/client-ui/diagnostics.spec.tsx:667-685` 还检查词表与 `diagnostics.css` 选择器闭包（`:664` 检查 `src/client/index.ts` import `diagnostics.css`；实际 import 在 `src/client/index.ts:65`）。

### 4.3 旧面板如何把 `drafts` / `onLocate` 灌给诊断卡（`contextView.tsx`）
- `src/client/components/contextView.tsx:21` `import { makeDiagnosticsCard } from './diagnostics'`；`:22` `import { useRedlineDrafts } from '../redlineDrafts'`；`:10` `DiagnosticSourceKey`；`:227` `const DiagnosticsCard = makeDiagnosticsCard(kit)`。
- `:1341` `const redline = useRedlineDrafts(sessionId)`；`:1323-1338` `locateDiagnosticSource`：要求 `data !== null && sourceKey.kind === 'event'`，用 `briefList.find(seq===sourceKey.seq)` 找到节点，再遍历 `displayRequests`/live 的 `assemble(...).nodes`，命中才 `setNodeFocus` 并返回 true，否则 false。
- 集成顺序与传参 `:1568-1630`：`:1568` `redline-masonry` → 左列 `:1569-1598`；右列 `:1600-1630` 顺序为 `:1601 {browserCard}` → `:1602-1608 <DiagnosticsCard sessionId={sessionId} drafts={redline.table} onLocate={locateDiagnosticSource} />` → `:1611-1629 <ChildCard ... />`。注释 `:1602` 明确写着体检卡在浏览器下、承载卡上。
- 另一处 `useRedlineDrafts` 消费者：`src/client/components/contextModal.tsx:22,47`（旧面板弹窗，与诊断无关）。

### 4.4 本地编辑的权威判定（宿主侧对照）
- `src/shared/redline-drafts.ts:40-70` `LocalEdit` 字段，`:51-63` `deleted` 独立存储且 `excluded` 为兼容镜像；`:95-97` `hasEditBody(edit) = edit.text !== '' || edit.reasoning !== ''`；`:149-155` `isDeleted(table, seq)` 认 `deleted === true || excluded === true`；`:209-215` `editOf(table, seq)` 仅在 `hasEditBody` 为真时返回该 edit（注释：已删除编辑稿也是编辑，取消删除后恢复）。
- 宿主 manifest 合并：`src/redline/manifest.ts:234-298`。`:255-256` `draft = input.edits[String(seq)]`（仅 event 型），`edit = draft !== undefined && hasEditBody(draft) ? draft : undefined`；`:261-267` 决策优先级 `deleted > keep(明确保留) > edit > trim > keep(默认)`；`:269-284` 输出 `action/text/sourceText/reason`；`:291-298` counts 仅统计 action 为 trimmed 的条目。所以 `tests/channel/diagnostic-carrier.spec.ts:351-370` 断言编辑胜过 trim 时 `counts.trimmed === 0`、`counts.edited === 1`、提示词用 `EDITED_USER`。
- 宿主 carrier 有效决定读取：`src/host/redline-carrier-ops.ts:179-206` `appliedDecisionsOf`：无决定直接返回空 effect（不重跑体检）；有决定重新 `runDiagnostic` 构造 `DiagnosticDecisionScope{rulesVersion,reportRevision,surfaceFingerprint,draftRevision}`（`:187-195`），`diagnosticDecisionEffect(file, scope)`（`:196`），`effect.stale || current.incomplete` → 全部失效（`:198-204`）。共享 `diagnosticDecisionEffect` `src/shared/redline-diagnostics.ts:831-850`：stale 返回空；trim/keep/dismiss 分别分类，dismiss 不影响 delivery。

## 5. 现有诊断测试覆盖与旧面板顺序断言

统计口径：`rg -c '^\s*describe\('`、`rg -c '^\s*(test|it)\('`、`wc -l`（文件总行数）。

| 文件 | 行数 | describe / test | 覆盖要点与行号 |
|---|---:|---|---|
| `tests/channel/diagnostic-capture.spec.ts` | 2169 | 19 / 76 | C03/C04 捕获：lease/取消 `:373-461`；服务/live/turn `:463-485`（`:478-484` 用 `boundary:[{type:'turn/start'}]` 断言 `input.turnOpen === true`，只测输入捕获未直接测 `diagnostic.read` 返回）；身份/coverage 限制 `:487-639`；当前 surface/折叠 `:640-799`；measurements `:800-884`；**本地草稿** `:886-913`（本地编辑给 `text`、保留 `sourceText`、`edited:true`、`draftRevision`；删除墓碑列出且不参与 D02/D03；损坏草稿 `draft-corrupt`）；producer `:915-952`；并发合并 `:953-1008`；严格 surface/fallback `:1009-2168`（含 `:1993-2053` 迟到调用/不同 host context 不共享捕获）。不包含 `overriddenKeys`（字段尚不存在），也不直接跑 `diagnostic.read`。 |
| `tests/channel/diagnostic-carrier.spec.ts` | 778 | 6 / 16 | carrier plan 接入决定 `:321-405`：无决定旧行为 `:322-332`；有效 trim `:334-349`；**人工编辑胜 trim** `:351-370`；keep 输给 delete `:372-382`；stale `:384-395`；损坏决定 `:397-404`。确认绑定 revision `:407-441`；逐条审计 `:442-518`；冻结/恢复不重跑诊断 `:519-584`；闭环 read→decide→plan→confirm→recovery `:585-716`；D1 轮次不可读只读并拒写 `:718-758`；D2 旧 rulesVersion stale `:760-777`。 |
| `tests/channel/diagnostic-store.spec.ts` | 306 | 3 / 16 | 决定文件 store `:1-306`：read 缺失=空/损坏/未知 schema/foreign session/rulesVersion `:103-174`；写原子/失败保留旧版/不碰 draft v1 `:176-246`（draft 未创建/读/改 `:209-231`）；mutate CAS/串行/幂等/拒绝损坏 `:248-305`。不覆盖 wire `diagnostic.read` 形状。 |
| `tests/channel/diagnostics.spec.ts`（**不在 `diagnostic-*.spec.ts` glob**） | 716 | 3 / 32 | `diagnostic.read` 严格无副作用 `:194-328`：冷读不建目录/不写 `:199-208`；带已有草稿读不改 draft/decision 字节并断言 `report.draftRevision` `:217-236`；stale 仍可见 `:238-258`；串会话/损坏决定 `:260-279`；readSurface 失败 `:293-328`。`diagnostic.decide` 服务端重验 `:329-672`：伪造 finding/sourceKey、incomplete 拒 trim、**轮次不可读使报告只读** `:546-559`、not-live 拒写 `:594-601`、**open turn 拒绝所有 mutation** `:603-610`、stale scope 刷新 `:612-...`、clear 等 `:673-716`。 |
| `tests/client-logic/diagnostics.spec.ts` | 386 | 8 / 22 | 传输/解析/纯函数：同路由 + body 字段 `:110-148`；严格解析/串会话/坏 schema/坏决定 `:152-200`；失败细节 `:204-233`；排序分页 `:237-265`；**门禁** `:267-338`（`diagnosticGateOf(report, decisions, turn)` 仍接收独立 `turn` 参数，fixture `report()` 在 `:95-97` 固定 `turnOpen:false` 且缺 `turnKnown`；硬/软分流 `:292-306`、open turn/not-live/no-report `:330-337`）；来源身份解析 `:340-351`；状态判定 `:353-374`；源码无 `setInterval/setTimeout` `:378-385`。没有覆盖 `overriddenKeys`、`DiagnosticReadValue.turnOpen` 或老宿主缺字段（`turnKnown` 的缺省解析由夹具间接经过）。 |
| `tests/client-ui/diagnostics.spec.tsx` | 686 | 8 / 31 | 真 React + jsdom，stub fetch 同时提供 `diagnostic.read` 与 `turnState`（`stubHappy` `:115-133`，`openCard` 默认 `onLocate:()=>true` `:135-138`）。七态/idle/loading/ready/empty/incomplete/error/stale `:149-296`（**open turn 测试 `:246-263` 只把 `turnState` stub 成 `{known:true,open:true}`，`diagnostic.read` 仍返回 `report()` 的 `turnOpen:false`**）；分页/无健康分 `:300-325`；**定位** `:329-375`（成功 `:330-339`、`onLocate:()=>false` 失败提示+手动点按身份读全文 `:341-355`、`node.read` 失败 `:357-374`；**没有不传 `onLocate` 的用例**）；**确认框** `:379-448`（精确 key/范围/零写/展开全文/重复点击只写一次，无同 sourceKey 双 finding 隔离用例）；**已被编辑覆盖** `:450-462` 通过 `openCard({drafts:{'7':{...}}})`（`:451-453`）传入旧 `DraftTable`；keep/dismiss/撤销/清除 `:464-522`；CAS 冲突重读 `:524-541`；切会话迟到回答 `:546-565`；**承载会话卡统计** `:567-645` 依赖 `import { makeChildCard, type ChildCardProps } from '../../src/client/components/childCard'`（`:22`）与 `const ChildCard = makeChildCard(kit)`（`:29`），WP3 删除 `childCard.tsx` 会连带打断此段；源码级文案/样式守卫 `:649-685`。**旧面板顺序断言 `:650-665`**：读取 `src/client/components/contextView.tsx` 源码，`masonry = indexOf('className="redline-masonry"')`（`:652`）、`browser = indexOf('{browserCard}', masonry)`（`:653`）、`diagnostics = indexOf('<DiagnosticsCard', masonry)`（`:654`）、`child = indexOf('<ChildCard', masonry)`（`:655`），断言 `diagnostics > browser`（「体检卡在上下文浏览器下」`:657`）与 `child > diagnostics`（「体检卡在承载会话卡上」`:658`），并检查 `StatsContext/TrendChart/EventList/ContextBrowser/ChildCard` 都存在（`:659-661`）、不得恢复 `PluginInfo`（`:662`）；`:663-664` 还读取 `src/client/index.ts` 断言包含 `import './styles/diagnostics.css'`。 |
| `tests/edit/diagnostic-contract.spec.ts`（补充参照） | 346 | 2 / 17 | 共享合同：指纹/身份与 manifest 一致 `:69-87`；unknown≠0 `:89-116`；伪造/悬空身份 `:118-157`；会话/schema `:159-163`；coverage 矛盾 `:165-178`；report revision `:180-196`；决定状态机/stale/clear/roundtrip `:214-345`。夹具 `:46-66` 包含 `turnOpen:false`（`:62`）但不含 `turnKnown`。 |

**额外发现（WP1 探针范围风险）**：执行 `printf '%s\n' tests/channel/diagnostic-*.spec.ts` 实际只展开 3 个文件：`diagnostic-capture.spec.ts`、`diagnostic-carrier.spec.ts`、`diagnostic-store.spec.ts`；`tests/channel/diagnostics.spec.ts`（32 tests，正覆盖 `diagnostic.read`/`decide`/turnOpen 门禁）名字是 `diagnostics.spec.ts`，**不会被该 glob 匹配**。WP1 验证命令必须显式加上 `tests/channel/diagnostics.spec.ts`（或后续全量门禁），否则新增 host `diagnostic.read` 契约的测试若放错文件会漏跑。

## 6. WP1 最小且完整的改法建议（不改源码，仅方案）

### 6.1 共享类型与解析器（`src/shared/redline-diagnostics.ts`）
1. 在 `DiagnosticReadValue`（`:1016-1019`）增加可选只读字段：`readonly overriddenKeys?: readonly string[]`、`readonly turnOpen?: boolean`（与用户冻结口径一致；命名可沿用 `overriddenKeys`）。
2. `parseDiagnosticReadValue`（`:1082-1089`）严格校验新字段：`overriddenKeys` 仅在出现时校验为数组，每项为非空 string（可校验去重/只接受完整 sourceKey 形状；不合法返回带明确 code/message 的失败结果）；**缺席时保留 `undefined`，不要默认成 `[]`**（`[]` 是在断言「没有任何编辑覆盖」，对老宿主属于猜；`undefined` 表示未知，UI 不显示覆盖徽标即可）。`turnOpen` 仅在出现时要求 boolean；缺席时保留 `undefined`；不要用 `raw.turnOpen ?? false` 伪造关闭状态（若缺省且无可靠来源，宁可让客户端回退到已严格要求的 `report.turnOpen`；`report.turnOpen` 本身仍由 `parseDiagnosticReport:632-635` 强制校验，老得没有该字段的宿主继续按原 fail-closed 拒绝，不能为了兼容老宿主把缺字段默认成 false）。
3. 若同时保留 `report.turnOpen` 与顶层 `DiagnosticReadValue.turnOpen`：在解析器里可加一致性守卫（两者都存在且布尔不等 → 报错），或在共享层只留一条派生规则，避免两个真相源漂移（`AGENTS.md` SSOT 约束）。
4. 把「本地编辑覆盖」判据收口到共享纯函数（建议放 `src/shared/redline-drafts.ts` 或诊断共享层），统一宿主 `overriddenKeys`、carrier `buildManifest` 与 UI 使用的语义：至少覆盖 `hasEditBody`（`text !== '' || reasoning !== ''`，`:95-97`）与 `isDeleted`（`deleted || excluded`，`:149-155`）。是否需要 `!edit.text.trim().isWhitespace` 需先决定并写测试；关键是**不再保留客户端 `diagnosticTrimOverriddenByEdit` 那一套独立谓词**。

### 6.2 宿主 `diagnostic.read`（`src/host/redline-diagnostic-ops.ts` / `src/host/redline-diagnostics.ts`）
1. 用**同一份捕获快照**计算覆盖集合，避免二次读草稿造成 `overriddenKeys` 与 `report.draftRevision` 错位：当前 `runDiagnostic`（`:1005-1018`）内部已经调 `captureDiagnosticInput` 且 `captureOnce` 在 `:1101` 读了草稿并生成 `DiagnosticInput.entries`（`sourceKey`/`edited`/`deleted` 在 `:1341,1352,1353`）。建议在 `redline-diagnostics.ts` 增加一个最小内部/导出 helper（例如返回 `{ report, overriddenKeys }` 的 `runDiagnosticWithOverrides`，或在不破坏既有 `captureDiagnosticInput` 冻结返回形状的前提下由 `diagnosticRead` 调一个同源 helper）；`diagnosticRead` 在 `:245-258` 用其结果构造 `{ report, decisions, overriddenKeys, turnOpen: report.value.turnOpen }`。**不要**在 `diagnosticRead` 里重新 `readDrafts` 一遍（那与捕获中的 `draftRevision` 可能跨版本，且增加一次 IO/竞态）。
2. `overriddenKeys` 的取值：由 `DiagnosticInput.entries` 中带本地编辑覆盖的 event `sourceKey` 经 `diagnosticSourceKeyOf` 生成完整 key 字符串（`:1341` + 共享 `:156-168`），与 finding 的 `sourceKeys`/decision `key` 逐字一致；request-material 无草稿不产生。至少排除 `deleted` 的行（含旧 `excluded` 镜像）；编辑判据按 6.1 的共享函数。注意不要直接把 `entry.edited`（`:1353`）原样过滤：它对「已删除但保留编辑稿」仍为 true，而 carrier manifest 对删除优先于编辑。建议增加正反例：纯正文编辑、纯 reasoning 编辑、空白正文、删除墓碑、已删除编辑稿、损坏草稿仍拒绝、无草稿空表，并与 carrier plan 的 `counts.edited/trimmed` 交叉断言一致。
3. `turnOpen`：直接返回本次捕获的 `report.value.turnOpen`（`:1463` 已生成，来源 `:1384-1398`）；`turnKnown/live/readOnly` 继续由 `report` 携带。保持 `diagnostic.read` 严格只读、无副作用（`redline-diagnostic-ops.ts:24-25` 的承诺与 `tests/channel/diagnostics.spec.ts:194-328` 的断言）。
4. 兼容：新宿主对旧客户端多返回两个字段，旧 `parseDiagnosticReadValue` 不拒绝未知字段（`:1082-1089`），不会破旧 bundle；旧宿主对新客户端缺 `overriddenKeys`/顶层 `turnOpen` 时，新解析器保留 undefined，客户端回退路径见 6.3。

### 6.3 客户端解耦（`src/client/redlineDiagnostics.ts` / `src/client/components/diagnostics.tsx`）
1. `redlineDiagnostics.ts`：删除 `DraftTable`/`LocalEdit` import（`:28`）、`TurnState` import（`:29`）与 `readTurnState` import/调用（`:34,270,272`）、`TURN_UNKNOWN`（`:219`）与 `turn` state（`:232,244`）以及 `diagnosticTrimOverriddenByEdit`（`:184-197`，全仓仅 `diagnostics.tsx:313` 使用）。`useDiagnostics` 从 `answer.value` 取 `overriddenKeys` 与有效 `turnOpen`：`const turnOpen = answer.value.turnOpen ?? answer.value.report.turnOpen`（老宿主无顶层字段时回退；若两者都无则报告解析已在 `report-flags` 失败，保持 fail-closed），存进 controller（或读取 `read.report` + `read.overriddenKeys`）。`run()` 变成只发一次 `readDiagnostics(sessionId)`，不再调用 `turnState`。
2. `diagnosticGateOf` 改为消费 `report` 自身/read 的 `turnOpen`（去掉第三个独立 `TurnState` 参数或改为可选派生参数），同时保持现有优先级与原因：`report === null` → `no-report`；`!report.live` → `not-live` hard；`report.turnKnown === false` → `not-live` hard；`turnOpen === true` → `turn-open` hard（需放在 stale/incomplete 之前，维持 `tests/client-ui/diagnostics.spec.tsx:246-263` 的 turn-open 原因与 hard 语义）；stale → clear soft；incomplete → keep/dismiss/clear soft；`report.readOnly` → clear hard；否则全部允许。注意新旧字段优先级不要同时读两个来源（否则又以独立 `turnState` 为准）。服务端 `diagnosticDecide` 已每次重验（`redline-diagnostic-ops.ts:274-280`），客户端只负责不提供必被拒的动作与正确文案。
3. `diagnostics.tsx`：删除 `DraftTable` import（`:22`）与 `drafts` prop（`:37-38`）；覆盖徽标改读 controller/`read.overriddenKeys`（`Set` 查 `key`，并保留 `decision?.action === 'trim'` 的展示条件）；删除 `diagnosticTrimOverriddenByEdit` import（`:28`）。`onLocate` 保持可选；当未传 `onLocate` 时按冻结口径直接走「定位不可用 → 按身份读全文」：在 `locate()` 分支明确区分 `props.onLocate === undefined`，触发 `readFullText`/`readRow`（若自动展开则直接 `loadInto(key, event.seq, setTexts, null)`；若仍保留按钮则不应谎称「定位失败」为唯一状态，应显示不可用原因与全文入口），并加不传 `onLocate` 的 UI 用例断言发 `node.read`、正文出现、不出现「已定位」。**当前实现 `:150-152`/`:385-398` 只是标记 `locateFailed` 并在用户第二次点击后才读全文，与「直接走按身份读全文」有差距，WP1 必须明确并实现。**
4. `:399` 修复：改为 `confirm !== null && key !== null && confirm.findingId === finding.id && confirm.key === key ? trimConfirm(finding, key) : null`。同时可考虑在 `openConfirm`/effect 重置时清理另一 finding 的确认状态；补「同 sourceKey 双 finding」UI 测试。
5. 保留 `readRow`/`RedlineRow` 与 `readFullText` 默认路径（`diagnostics.tsx:110-116`）：宿主 `node.read` 本轮保留，诊断按身份读全文不依赖旧面板。

### 6.4 测试与源码守卫（WP1 最小完整清单）
- 共享/宿主：补 `parseDiagnosticReadValue` 对 `overriddenKeys`/`turnOpen` 的正反例与老宿主缺省（`overriddenKeys` 缺席 → `undefined`、`turnOpen` 缺席回退 `report.turnOpen`；坏类型/坏数组拒绝；若做了双字段一致性守卫补不一致拒绝）；补 `diagnostic.read` 返回 `overriddenKeys` 与 `turnOpen` 的 channel 测试（放 `tests/channel/diagnostics.spec.ts`，因 `diagnostic-*.spec.ts` glob 不匹配它，或显式加入命令）；保留 `diagnostic.read` 无副作用断言。
- 客户端逻辑（`tests/client-logic/diagnostics.spec.ts`）：更新 gate 夹具/调用：目前 `:267-338` 把 `turn` 独立传入且 fixture `:95-97` 固定 `turnOpen:false`；改成由 `report.turnOpen`/`read.turnOpen` 驱动，补 `turnOpen:true` 硬门禁与「不再调用 `turnState`」/仅一次 `diagnostic.read` 断言；补老宿主缺 `overriddenKeys`/顶层 `turnOpen` 的客户端回退测试。
- 客户端 UI（`tests/client-ui/diagnostics.spec.tsx`）：(a) 移除 `:650-665` 旧顺序/旧组件存在性断言，改为独立组件契约 + 源码守卫（诊断模块 `redlineDiagnostics.ts`/`diagnostics.tsx` 零 import `contextView`/`browser`/`redlineDrafts`/`childCard`，保留 `diagnostics.css` 词表/样式闭包守卫）；(b) `:450-462` 不再传 `drafts` prop，改为 `diagnostic.read` stub 返回 `overriddenKeys:[KEY]` 断言徽标；(c) `:246-263` open-turn 用例把 `turnState` stub 改为 `diagnostic.read` 的 `report.turnOpen:true`（以及顶层 `turnOpen:true`）并断言不再发 `turnState`；(d) 新增不传 `onLocate` 的降级用例与 `node.read` 正文断言；(e) 新增同 `sourceKey` 双 finding 确认框互不串扰用例（点一个 trim 只出现 1 个 dialog，确认提交对应 `findingId`，修复前会红）；(f) 处理 `:22,29,567-645` 对 `childCard.tsx` 的依赖（WP3 删除 `childCard.tsx` 前必须迁移/移除这些测试块，否则整份 spec 无法 import）。
- 参考现有探针：`tests/channel/diagnostic-*.spec.ts` + `tests/client-logic/diagnostics.spec.ts` + `tests/client-ui/diagnostics.spec.tsx` 全绿之外，**追加 `tests/channel/diagnostics.spec.ts`** 与 `tests/edit/diagnostic-contract.spec.ts`（如动共享解析器）。

## 7. 潜在兼容风险与判定依据（重点）

1. **老宿主缺省字段**：
   - `report.turnKnown` 已可选且缺省 `true`（`src/shared/redline-diagnostics.ts:636-640,669`）；新客户端继续保留 `report.turnKnown === false` 的 hard `not-live` 判定（`redlineDiagnostics.ts:128`）才不会让老/坏宿主绕过轮次门禁。
   - `report.turnOpen` 当前是严格必填（`:632-635`），老到没有该字段的宿主会被解析为 `report-flags` → `diagnostic.read` 失败（`redlineChannel.ts:1903-1904` 映成 `diagnosticCorrupt`）。WP1 若把顶层 `turnOpen` 设为可选，**不可把缺失静默当作 false**；应回退 `report.turnOpen`；若连 `report.turnOpen` 都缺，保留 fail-closed 拒绝比放开写门禁安全。
   - `overriddenKeys` 缺席：语义上代表未知，不应伪造 `[]`（伪造会让 UI 明确断言「未被编辑覆盖」）；UI 不显示徽标即可，动作仍可提交但最终由宿主 `resolveTarget`/`runDiagnostic` 重验（`redline-diagnostic-ops.ts:274-303`）。若产品接受「老宿主无徽标」，解析器返回 `undefined` 最诚实。
   - 旧客户端读新宿主：`parseDiagnosticReadValue` 不拒绝额外字段（`:1082-1089`），多返回 `overriddenKeys/turnOpen` 不破旧 bundle。
2. **`turnOpen` 来源与双真相风险**：
   - 宿主的权威来源是 `assemble` 的 `listEvents` + `turnStateOf`（`redline-diagnostics.ts:1370-1398`），返回 `report.turnOpen`（`:1463` -> `diagnose.ts:573`）；旧 `turnState` op 是另一条读取路径（`redline-draft-ops.ts:49-53` + 共享 `turn-state.ts`）。客户端现状 `redlineDiagnostics.ts:270` 并行读两条并只信独立 `turn`（gate `:121-122`），完全不看 `report.turnOpen`（gate `:115-133`）。这带来竞态与双真相；WP1 应只信 `diagnostic.read` 同一次捕获的 `turnOpen`（report 与顶层可选字段一致）；若有顶层与 report 不一致，最安全是共享解析器拒绝或明确以顶层为准，不可在两处各自判断。
   - 注意现有 gate 的顺序约定：turn-open 是 hard 且优先于 stale/incomplete（`diagnostics.tsx` 测试 `:246-263` 期望 `diag.gate.turn-open` 与 hard；`client-logic` 测试 `:292-306` 区分 hard/soft）。改用 report 字段时保持相同顺序，否则 incomplete 会话的 turn-open 文案会被说成 `incomplete` soft，或按钮可用性改变。
   - `report.readOnly` 是并集（`diagnose.ts:244`），只读时 trim 从 actions 撤掉（`:535`）；`diagnosticGateOf` 必须先判成因（not-live/turn-open/stale/incomplete）再以 `readOnly` 兜底，否则文案会把覆盖问题说成会话运行中/未加载（现有注释 `redlineDiagnostics.ts:123-126`）。
3. **本地被编辑覆盖 sourceKey 的判定依据**：
   - 现在客户端判定（`redlineDiagnostics.ts:190-197`）：只对 `event:` key（`diagnosticEventSeqOf` 只解出 seq/type，`:136-147`，不检查 `sourceSessionId` 与 type 是否属于当前会话）、用 seq 查 `DraftTable`（键为 `String(seq)`），要求 `text.trim() !== '' && deleted !== true && excluded !== true`；request-material 永远 false。
   - 宿主捕获标记（`redline-diagnostics.ts:1353`）：`edited = editOf(drafts, seq) !== undefined && hasEditBody(edit)`；`editOf`/`hasEditBody` 定义见 `src/shared/redline-drafts.ts:95-97,209-215`：`text !== '' || reasoning !== ''`，不 trim、不因删除而丢弃；`deleted` 单独由 `isDeleted`（`:149-155`，认 `deleted` 或旧 `excluded`）标记。
   - carrier 的实际效果（`src/redline/manifest.ts:255-267`）：删除 > 明确保留 > 编辑 > trim；只要 `hasEditBody` 为真就视为 edited 并覆盖 trim（纯 reasoning 也盖过 trim；纯空白 text 也因 `text !== ''` 而算 edited）；删除墓碑虽保留编辑稿但 action 为 deleted。
   - 差异清单：① 纯 reasoning 编辑：carrier 说 edited/无有效 trim，客户端旧徽标判定为 false（不标覆盖）；② 只含空白的 text：manifest `hasEditBody` 为 true（视为 edited），客户端 `.trim() !== ''` 为 false（不标覆盖）；③ 已删除编辑稿：manifest 归 deleted（优先），客户端旧判定为 false（符合「不算人工编辑覆盖」的展示，但宿主 `entry.edited` 会为 true，不能直接拿 `entry.edited` 不过滤 `deleted`）；④ 请求材料 key 无草稿；⑤ 客户端仅按 seq 认领、未验 sourceSessionId/type，理论上跨会话字符串/伪造 key 也可能命中本会话同 seq 草稿（尽管 finding key 由宿主生成，但判定依据不完整）。因此宿主计算 `overriddenKeys` 应以**本次捕获的 entry.sourceKey（完整身份）** 为准，并复用 carrier 同一套 `hasEditBody`/`isDeleted` 语义（或先明确产品语义并补正反例测试），不要复制客户端旧谓词。
4. **确认框 P2**：`diagnostics.tsx:399` 只比 `confirm.key === key`，漏 `confirm.findingId === finding.id`；状态结构（`:86`）与打开函数（`:143-146`）已有 findingId，确认回调（`:282-287`）用当前 `finding.id`。同 sourceKey 双 finding 时会渲染多个 dialog 并以错误行 findingId 提交；修复需两侧同时匹配并补「同 sourceKey 双 finding」用例。
5. **旧面板删除引发的测试/入口连带**：`tests/client-ui/diagnostics.spec.tsx:22,29,567-645` 仍 import/测试 `childCard.tsx`，`:650-665` 仍读 `contextView.tsx`/旧顺序与 `PluginInfo` 负向断言；`src/client/components/contextView.tsx:1341,1604-1608` 当前是 `DiagnosticsCard` 唯一挂载点，WP1 只解耦不新建入口，WP3 删除 `contextView.tsx` 后诊断卡不会被挂载（用户已明确本轮不新建临时入口，留待后续独立挂载），因此不能把 `diagnostics.spec.tsx` 仍依赖 `contextView.tsx` 源码当作存活依据；`diagnostics.css` 在 `src/client/index.ts:65` 的 import 应保留。
6. **`onLocate` 可选化行为风险**：当前不传 `onLocate` 时 `diagnostics.tsx:150` 得 `found=false`，`:151` 记 `locateFailed`，`:385-398` 显示 `diag.locate.failed` 且要用户再点按钮才 `node.read`；既有 UI 测试没有覆盖 `onLocate === undefined`（`openCard` 默认总是传 `onLocate:()=>true`，`:135-138`；失败用例传 `()=>false`，`:342,366`）。WP1 若改成无 `onLocate` 直接自动展开全文，要保留 `loadInto` 的会话/载入代次防串（`:93-94,118-139`）并明确 `locate` 按钮是否保留；如保留按钮，文案应区分「定位不可用」与「已定位失败」（现有 i18n 仅有 `diag.locate.failed` 等键，改动涉及词表需同步 zh/en）。
7. **无副作用与旧宿主写门禁**：即使客户端因老宿主缺 `overriddenKeys/turnOpen` 而显示/禁用得不完美，服务端 `diagnostic.decide` 仍每次重新捕获并拒绝 not-live/turnOpen/changed/incomplete（`redline-diagnostic-ops.ts:274-286`），所以 UI 兼容降级不会放开真实写门禁；但反过来不能因为服务端拒绝就在客户端伪造可写状态（保留 `readOnly` 兜底与 `turnOpen` 硬门禁）。

## 8. 证据路径清单（均在 worktree 根下）

- `src/shared/redline-diagnostics.ts`：`:585-681`（report 解析/缺省 turnKnown/必填 turnOpen）、`:1003-1026`（决定状态）、`:1082-1089`（`parseDiagnosticReadValue`）、`:156-168`（sourceKey 串）、`:174-207`（DiagnosticEntry）。
- `src/host/redline-diagnostic-ops.ts`：`:242-260`（read）、`:274-286` 与 `:333-339`（decide/clear 门禁）、`:362-367`（OPS 表）。
- `src/host/redline-diagnostics.ts`：`:771-790`（readDrafts）、`:1005-1018`（runDiagnostic）、`:1086-1127`（captureOnce）、`:1329-1358`（entry 草稿覆盖）、`:1368-1398`（turnKnown/turnOpen）、`:1452-1464`（DiagnosticInput 返回）。
- `src/redline/diagnose.ts`：`:242-244`、`:535`、`:545-580`。
- `src/redline/manifest.ts`：`:255-298`；`src/shared/redline-drafts.ts`：`:51-69`、`:95-97`、`:149-155`、`:209-215`；`src/host/redline-carrier-ops.ts`：`:179-206`。
- `src/client/redlineDiagnostics.ts`：`:18-36`、`:115-133`、`:184-197`、`:219-275`、`:315,349`。
- `src/client/components/diagnostics.tsx`：`:19-46`、`:84-108`、`:110-153`、`:234-288`、`:310-314`、`:382-398`、`:399`。
- `src/client/redlineChannel.ts`：`:139-140`、`:1885-1906`、`:1909-1939`。
- `src/client/components/contextView.tsx`：`:21-22,227,1323-1341,1600-1630`；`src/client/components/contextModal.tsx`：`:22,47`；`src/client/index.ts`：`:65`。
- `tests/channel/diagnostic-capture.spec.ts`：`:463-485,886-913`；`tests/channel/diagnostic-carrier.spec.ts`：`:334-370,718-758`；`tests/channel/diagnostic-store.spec.ts`：`:103-231`；`tests/channel/diagnostics.spec.ts`：`:194-328,546-610`。
- `tests/client-logic/diagnostics.spec.ts`：`:69-101,152-200,267-338,378-385`；`tests/client-ui/diagnostics.spec.tsx`：`:115-138,246-263,329-375,379-462,567-665,667-685`；`tests/edit/diagnostic-contract.spec.ts`：`:46-66,89-345`。

# WP1 证据：诊断解耦 + 确认框 P2 修复

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`baseline,wp1`。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`（HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动）。
- 未执行：`git commit/push/tag`、`npm publish`、`pnpm install`、profile 修改、`dsh web` 重启、`pnpm run build`、`demo/` 或根保留文件改动；未新建任何诊断 UI 入口。

## 1. 需求判定表（现状 → 交付）

| 编号 | 需求 | 输入/状态 | 期望结果 | 现状（实现前位置） | 交付位置与测试 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| WP1-01 | 共享类型扩展 | read 回答带/不带新字段 | `DiagnosticReadValue` 有可选只读 `overriddenKeys?: readonly string[]` 与 `turnOpen?: boolean`；跨端扇出 `rg DiagnosticReadValue` 已核对（5 处消费/定义） | `src/shared/redline-diagnostics.ts:1016-1019` 无字段 | `src/shared/redline-diagnostics.ts:1023-1031`；`tests/client-logic/diagnostics.spec.ts` 新宿主字段用例 | 通过 |
| WP1-02 | 共享解析器严格校验新字段 | 合法 / 老宿主省略 / 畸形 / 与 report 矛盾 | 省略保持缺失（不猜 `[]`、不伪造 `false`）；存在时严格校验：`overriddenKeys` 必须为去重非空字符串数组，`turnOpen` 必须 boolean 且等于 `report.turnOpen`；错误返回明确 code/message | `parseDiagnosticReadValue` 原样只返回 report/decisions（`:1082-1089`） | `src/shared/redline-diagnostics.ts:1098-1135`（code `read-overridden-keys` / `read-turn-open`）；`tests/client-logic/diagnostics.spec.ts` 正例、老宿主省略、9 组畸形值反例 | 通过 |
| WP1-03 | 宿主 read 计算 `overriddenKeys` | 本地草稿编辑 / 推理编辑 / 空白正文 / 删除墓碑 / 已删除编辑稿 / 旧 `excluded` 镜像 / 无草稿 | 从本次捕获同一快照计算完整 `sourceKey` 列表；删除/排除/空正文不算覆盖；不新增写盘副作用 | `redline-diagnostic-ops.ts:242-260` 仅返回 report/decisions；判据只在客户端 `redlineDiagnostics.ts:190-197` | `runDiagnosticWithOverrides` `src/host/redline-diagnostics.ts:1032-1051`（`entry.edited && !entry.deleted` → `diagnosticSourceKeyOf(entry.sourceKey)`）；`src/host/redline-diagnostic-ops.ts:245-261`；`tests/channel/diagnostics.spec.ts` WP1 用例 + 既有只读字节断言 | 通过（口径见 §5） |
| WP1-04 | 宿主 read 附带 `turnOpen` | 轮次开启 / 闭合 / 边界不可读 | 开启 true、闭合 false；不可读时不伪造关闭（省略顶层字段，`report.turnKnown=false` 继续 fail-closed） | 报告内有 `turnOpen`，顶层缺失 | `src/host/redline-diagnostics.ts:1047`；`tests/channel/diagnostics.spec.ts` 三态用例；客户端 gate 用 `read.turnOpen ?? report.turnOpen` 后仍先判 `live`/`turnKnown===false` | 通过 |
| WP1-05 | 客户端诊断解耦 | 只传 sessionId 挂载，无外部草稿表 | `DiagnosticsCardProps` 无 `drafts`/`DraftTable`；Hook/组件不 import/使用 `DraftTable`、`LocalEdit`、`useRedlineDrafts`、`diagnosticTrimOverriddenByEdit`、`readTurnState`、`TurnState`；覆盖标记读 `read.overriddenKeys`，门禁读 `read.turnOpen`（老宿主回退 report）；`diagnosticGateOf` 第三参改为可选 boolean | `diagnostics.tsx:22,38,313` 依赖 `drafts`；`redlineDiagnostics.ts:28,29,34,184-197,227-275` 依赖草稿表/turnState | `src/client/redlineDiagnostics.ts:112-126,192-194,251,347-367`；`src/client/components/diagnostics.tsx:40,330-331`；`contextView.tsx:1604-1606` 仅移除 `drafts={redline.table}`；`tests/client-logic/diagnostics.spec.ts` 源码守卫 + 门禁用例；`tests/client-ui/diagnostics.spec.tsx` 新字段/老宿主/仅 sessionId 用例 | 通过 |
| WP1-06 | `onLocate` 纯可选 + 自动读全文 | 组件未传 `onLocate`，点击定位 | 不发定位、不显示「定位失败」、不要求第二次点击：直接 `readRow`/`node.read` 展示完整正文；传了 `onLocate` 保持原语义（成功/失败提示+手动读全文） | `diagnostics.tsx:148-153` 无 onLocate 只标 failed，`:385-397` 等用户再点全文 | `src/client/components/diagnostics.tsx:151-170,417`（`fullTextBlock` 提到失败分支外）；`tests/client-ui/diagnostics.spec.tsx`「未传 onLocate…」与独立组件契约用例 | 通过 |
| WP1-07 | 确认框 P2 双匹配 | 同 `sourceKey` 两个 finding，点其中一个 trim | 只被点 finding 显示一个确认框；提交 `{findingId, key}` 归属正确 | `diagnostics.tsx:399` 仅比 `confirm.key === key` | `src/client/components/diagnostics.tsx:418`（`confirm.findingId === finding.id && confirm.key === key`）；`tests/client-ui/diagnostics.spec.tsx` 双 finding 两条隔离用例（点 A / 先点 B） | 通过 |
| WP1-08 | 诊断源码零旧面板 import 守卫 | 静态检查两个诊断源文件与诊断样式 | 零 import `contextView`/`browser`/`redlineDrafts`/`childCard`（含 type import）；守卫遇到回流变红 | 仅 timers 守卫，无面板 import 守卫 | `tests/client-logic/diagnostics.spec.ts`「WP1 · 诊断模块与旧面板/草稿表零依赖」两条守卫（含 CSS `@import` 检查） | 通过 |
| WP1-09 | 更新诊断测试 | client-logic / client-ui / channel | 移除旧面板顺序测试；按独立审查要求恢复基线的 4 个 `childCard` 承载卡统计测试（WP3 删除 `childCard.tsx` 时再统一退役）；UI spec 不再出现/读取 `contextView.tsx`、`redlineDrafts`；新增独立组件契约、双 finding 隔离、onLocate 缺省降级/失败转成功清理、双路并发各自完成、新字段/旧宿主兼容；channel 覆盖新字段、解析/旧宿主与撞 key 退化捕获 | `tests/client-ui/diagnostics.spec.tsx` 基线 `ad663298:598-649` 的 4 个统计测试被误删；`childCard.tsx` 仍在 WP1 范围外 | `tests/client-ui/diagnostics.spec.tsx`（`grep contextView\|redlineDrafts` 为空，`childCard` 仅剩恢复的 4 个统计测试）；`tests/channel/diagnostics.spec.ts` WP1 describe；`tests/client-logic/diagnostics.spec.ts` | 通过（见 §6 修复轮） |
| WP1-10 | 局部探针全绿 | 探针 A/B | A exit 0、B exit 0，无跳过/弱化断言 | worktree 基线 5 文件 161 passed + diagnostics 32 passed（environment.md） | 见 §2 | 通过 |

## 2. 探针命令与真实结果

命令 A（探针原文，含 `tests/channel/diagnostics.spec.ts`）：
```bash
./node_modules/.bin/vitest run tests/channel/diagnostic-capture.spec.ts tests/channel/diagnostic-carrier.spec.ts tests/channel/diagnostic-store.spec.ts tests/channel/diagnostics.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx
```
- 实现前（红）：`PROBE_EXIT:1`；`Test Files 3 failed | 3 passed (6)`；`Tests 31 failed | 172 passed (203)`；失败覆盖 channel 新字段 3 条、client-logic 解析/门禁/守卫 12 条、client-ui 独立契约/onLocate/双 finding/旧 stub 16 条。
- 实现后（绿）：`PROBE_A_EXIT:0`；`Test Files 6 passed (6)`；`Tests 202 passed (202)`；Duration 1.23s。
- 计数说明：实现中段曾为 203 项（守卫同时放在 client-ui）；为满足 WP1-09「`tests/client-ui/diagnostics.spec.tsx` 不出现 `contextView`」的验收口径，把 import 守卫唯一保留在 `tests/client-logic/diagnostics.spec.ts`（并对 CSS 补 `@import` 检查），故最终为 202 项（减少的是重复守卫项，不是行为断言）。

命令 B：
```bash
pnpm run typecheck
```
- 首次 `TYPECHECK_EXIT:1`：`src/client/components/diagnostics.tsx(417,25): error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.`（把 `fullTextBlock` 移出 failed 分支后未收窄 `key`）；改为 `key === null ? null : fullTextBlock(key)` 后重跑 `TYPECHECK_EXIT:0`（`tsc --noEmit` 无输出）。

补充探针 C（共享解析器消费方回归）：
```bash
./node_modules/.bin/vitest run tests/edit/diagnostic-contract.spec.ts
```
- `EDIT_CONTRACT_EXIT:0`；`Test Files 1 passed (1)`；`Tests 17 passed (17)`。
- 未运行 `pnpm run build`（按任务留给主流程/WP5）；typecheck 已证明类型。

## 3. 改动文件（全部在 WP1 写域）

| 文件 | 改动 |
| --- | --- |
| `src/shared/redline-diagnostics.ts` | `DiagnosticReadValue` 增可选只读字段；`parseDiagnosticReadValue` 严格校验/一致性守卫/保留缺省 |
| `src/host/redline-diagnostics.ts` | 新增 `DiagnosticCaptureResult` 与 `runDiagnosticWithOverrides`（单次捕获同时产出 report/overriddenKeys/turnOpen）；`runDiagnostic` 委托它并保持原返回形状 |
| `src/host/redline-diagnostic-ops.ts` | `diagnosticRead` 改用同源捕获并返回 `overriddenKeys` 与可选 `turnOpen` |
| `src/client/redlineDiagnostics.ts` | 删除 DraftTable/LocalEdit/TurnState/readTurnState/diagnosticTrimOverriddenByEdit；gate 改消费 `turnOpen`；controller 暴露 `overriddenKeys`/`turnOpen`；`run` 只发一次 `diagnostic.read`；写回保留附加字段 |
| `src/client/components/diagnostics.tsx` | 删除 drafts prop/草稿表依赖；覆盖徽标消费 `overriddenKeys`；无 onLocate 自动按身份读全文并渲染全文块；确认框双匹配 |
| `src/client/components/contextView.tsx` | 仅删除 `<DiagnosticsCard drafts={redline.table}>` 的 `drafts` 传参（1 行），未迁移督导/未删旧面板 |
| `tests/channel/diagnostics.spec.ts` | 新增 WP1 同源捕获用例：无草稿显式 `[]` + 旧宿主解析往返；编辑/推理/空白/墓碑/已删编辑稿/旧 excluded；turnOpen 开/闭/未知不伪造；既有只读断言保留 |
| `tests/client-logic/diagnostics.spec.ts` | 新字段正例/老宿主缺省/9 组畸形反例；gate 改 boolean/`report.turnOpen` 驱动并删旧 TurnState 夹具；新增零面板 import + 零草稿表/turnState 源码守卫（含 CSS） |
| `tests/client-ui/diagnostics.spec.tsx` | 删除旧面板顺序测试；按修复轮恢复基线 4 个 `childCard` 承载卡统计测试（含 `act`/`makeChildCard`/`ChildCardProps`/`ChildCard`/`PLAN_BASE`/`openChild`）；stub 移除 turnState；open-turn 用 read 字段且断言 turnState 调用 0；新增无 onLocate 自动读全文、onLocate 失败转成功清理全文/错误、双路并发各自完成、双 finding 确认框隔离 ×2、overriddenKeys 徽标、老宿主缺省、仅 sessionId 独立契约 |

`git status --porcelain`：上述 9 个已跟踪文件 `M`，仅 `?? evidence/redline-panel-retirement/`；`git diff --stat`：9 files changed, 428 insertions(+), 191 deletions(-)（写证据文件前）。

## 4. 变异证据（故意破坏 → 变红 → 还原）

| 变异 | 命令 | 结果 | 还原 |
| --- | --- | --- | --- |
| 确认框双匹配：临时去掉 `confirm.findingId === finding.id &&`，只比 `confirm.key === key` | `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "同 sourceKey 的两个 finding"` | `MUTATION_CONFIRM_EXIT:1`；`Test Files 1 failed (1)`；`Tests 2 failed | 29 skipped (31)`；失败断言「只能出现一个确认框」/「Expected values to be strictly equal」 | 已按原文恢复 `confirm.findingId === finding.id && confirm.key === key` |
| 零旧面板 import 守卫：临时在 `src/client/redlineDiagnostics.ts` 插入 `import type { ViewKit as __GuardMutation } from './contextView'` | `./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts -t "诊断模块与旧面板"` | `MUTATION_GUARD_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 1 passed | 26 skipped (28)`；断言「redlineDiagnostics.ts 不得依赖旧面板模块 contextView（发现 ./contextView）」 | 已删除该 import 行并复原 |

变异后已重跑最终探针 A（6 files / 202 passed / exit 0）与 B（typecheck exit 0）。

## 5. 口径决定、风险与缺口

- **覆盖判定口径（已按修复轮更新 requirements WP1-03）**：实现采用捕获条目 `edited && !deleted`，即 `hasEditBody`（`src/shared/redline-drafts.ts:95-97`：`text !== '' || reasoning !== ''`）且 `!isDeleted`（`deleted || excluded`）。因此纯 reasoning 编辑算覆盖、只含空白的非空 text 也算编辑正文（与 `src/redline/manifest.ts:253-266` 的「删除 > 保留 > 编辑 > 裁剪」一致，carrier 不会对其实施 trim）；删除墓碑、已删除编辑稿、旧 `excluded` 镜像不算覆盖，空正文不算编辑。这是既有代码事实与设计依据；`requirements.md` WP1-03 已删除旧的「空白编辑不算覆盖」括注，不改实现迎合旧文字。
- **`turnOpen` 缺省双真相**：顶层 `turnOpen` 存在时必须与 `report.turnOpen` 一致，否则解析失败；老宿主省略顶层时客户端回退 `report.turnOpen`；轮次边界不可读时宿主省略顶层字段（不伪造 `false`），客户端先判 `report.turnKnown === false` → `not-live` hard，保持 fail-closed。
- **无副作用**：`diagnostic.read` 仍在同一次 `captureDiagnosticInput` 内读草稿并计算覆盖列表，未二次读草稿、未写决定/草稿文件；既有字节断言与 `ops.audit()` 全 0 断言保持通过。
- **测试清理**：`tests/client-ui/diagnostics.spec.tsx` 中依赖 `childCard.tsx` 的 4 个承载卡统计测试已在修复轮从基线 `ad663298` 完整恢复（line/noSavings/stale/legacy 回归守卫保留），`childCard.tsx` 本身未动；WP3 删除 `childCard.tsx` 时再统一退役。
- **未做/留给后续**：未改 i18n 词表（「无 onLocate 自动读全文」复用现有 `diag.fulltext` / `diag.fulltext.hint` / `diag.fulltext.loading` 等 key，无需新句子）；未新建诊断 UI 入口；未运行 build（WP5）；未执行任何 git 写操作。
- **双视角自审**：从需求看 WP1-01~10 均有行为/守卫测试且探针全绿；从实现看未引入新入口、未改宿主旧 RPC/投影/兼容壳、唯一 contextView 改动是删除 `drafts` 传参；客户端写门禁仍由服务端 `diagnostic.decide` 重验兜底。

## 6. 修复轮（独立审查 P2/P2/P2/P3/P3 全修）

### 6.1 修复内容与行为承诺

| 审查项 | 修复实现 | 新增/恢复守卫 |
| --- | --- | --- |
| 1) 恢复 4 个 C16 承载会话卡统计测试 | 从基线 `ad663298:tests/client-ui/diagnostics.spec.tsx` 原样恢复 `PLAN_BASE`/`openChild` 与 `describe('C16 · 承载会话卡的确认统计…')` 4 条（line/noSavings、手改降级、stale、legacy），及 `act`、`makeChildCard`、`ChildCardProps`、`ChildCard` 必要 import；保留新删的旧面板顺序测试与独立契约测试，`childCard.tsx` 未动 | 4 条基线断言全部保留，无删断言 |
| 2) 宿主 identity 退化撞 key + 编辑导致 `overriddenKeys` 重复被解析器拒绝 | `src/host/redline-diagnostics.ts` `runDiagnosticWithOverrides` 按 `parseDiagnosticSourceKey`/`diagnosticSourceKeyOf` 核验身份，统计 key 出现次数，只输出 `edited && !deleted` 且核验一致、出现次数唯一、经 `Set` 去重的 key；撞 key 两条都不可作为目标（与 `src/redline/diagnose.ts` `verifyEntries` duplicate-identity 同源），保留 incomplete/readOnly/D06/D07 | `tests/channel/diagnostics.spec.ts` 新增「degraded identity with duplicate sourceKey + edit: read stays parseable, never diagnostic-corrupt, incomplete/D06/D07 stay」：断言 `parseDiagnosticReadValue` ok、`overriddenKeys=[]`、incomplete/readOnly、identity-unverified、D06/D07 存在、无副作用 |
| 3) `loadGenRef` 共享 slot 导致自动读全文与确认框展开并发互相取消、texts 永久 loading | `src/client/components/diagnostics.tsx` `loadInto` 拆为 `genSlot` 与 `storeKey`：自动/行下读全文用 `locate:${key}`，确认框展开用 `confirm:${key}`；`texts` 仍按 `key` 存取 | `tests/client-ui/diagnostics.spec.tsx` 新增「无 onLocate 自动读全文与确认框展开并发：两路各自完成，互不取消」（两个 deferred `node.read`，先 resolve 确认框再 resolve 行下，断言两路正文都完成且无 loading） |
| 4) `onLocate` false→true 后旧 texts 正文/错误残留 | 定位走 `onLocate` 分支时递增 `locate:${key}` 代次（使在飞旧读取失效），并从 `texts` 删除该 key（成功/失败都清理，成功时不再显示旧全文）；无 `onLocate` 自动读全文仍显示 | 新增 2 条 UI 用例：「定位成功后清掉旧的按身份全文」「定位成功后清掉旧的全文错误」 |
| 5) requirements WP1-03「空白编辑不算覆盖」与实现/carrier 矛盾 | 更新 `evidence/redline-panel-retirement/requirements.md` WP1-03 期望结果：按 `hasEditBody`（`text !== '' || reasoning !== ''`，仅空白非空 text 也算编辑正文）与 carrier manifest 删除优先（删除墓碑/deleted/excluded 不算覆盖）；写明这是代码事实与设计依据，不改实现迎合旧文字；撞 key/非法身份不进入列表 | 文档修正；不改变实现 |

### 6.2 红 → 绿 → 变异证据

- **修复前红（新用例直接失败）**：
  - `./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts -t "degraded identity with duplicate sourceKey"` → `CHANNEL_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 35 skipped (36)`；失败断言：`{"ok":false,"code":"read-overridden-keys","message":"duplicate overridden key: event:session-under-test:0:user/message"}`（解析器拒绝宿主重复 key）。
  - `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "onLocate 由失败转成功|无 onLocate 自动读全文与确认框展开并发|承载会话卡的确认统计"` → `UI_EXIT:1`；`Test Files 1 failed (1)`；`Tests 3 failed | 4 passed | 31 skipped (38)`：两条 onLocate 转成功用例分别失败「定位成功后旧正文必须清掉 1 !== 0」「定位成功后旧错误必须清掉 1 !== 0」；并发用例失败 `Error: 行下全文没完成`；4 条恢复的承载卡统计用例先绿。
- **修复后定向绿**：
  - `./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts -t "degraded identity with duplicate sourceKey"` → `CHANNEL_EXIT:0`；`Tests 1 passed | 35 skipped (36)`。
  - `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "onLocate 由失败转成功|无 onLocate 自动读全文与确认框展开并发|承载会话卡的确认统计"` → `UI_EXIT:0`；`Tests 7 passed | 31 skipped (38)`。
- **变异证据（故意破坏 → 变红 → 已按原文还原）**：
  - 重复 key 去重：临时把 `runDiagnosticWithOverrides` 恢复为原始 `.filter(edited && !deleted).map(diagnosticSourceKeyOf)`（去掉唯一性统计与 Set 去重）；`./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts -t "degraded identity with duplicate sourceKey"` → `MUTATION_DUPKEY_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 35 skipped (36)`；`read-overridden-keys` duplicate overridden key。还原后定向 `RESTORE_DUPKEY_EXIT:0`（1 passed）。
  - 并发代次槽位：临时把确认框展开的 `loadInto(`confirm:${key}`, …)` 改回共享 `loadInto(`locate:${key}`, …)`；`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "无 onLocate 自动读全文与确认框展开并发"` → `MUTATION_GEN_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 37 skipped (38)`；`Error: 行下全文没完成`。还原后定向 `RESTORE_UI_EXIT:0`（7 passed）。
- **最终探针命令 A（修复轮完成后，原样命令）**：
```bash
./node_modules/.bin/vitest run tests/channel/diagnostic-capture.spec.ts tests/channel/diagnostic-carrier.spec.ts tests/channel/diagnostic-store.spec.ts tests/channel/diagnostics.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx
```
  - `PROBE_A_EXIT:0`；`Test Files 6 passed (6)`；`Tests 210 passed (210)`；Duration 2.44s。较修复前 202 增加 8 = 新增 channel 1 + 新增 UI 3 + 恢复 childCard 4。
- **最终探针命令 B**：`pnpm run typecheck` → `TYPECHECK_EXIT:0`（`tsc --noEmit` 无输出）。

### 6.3 修复轮改动文件与边界

`src/host/redline-diagnostics.ts`、`src/client/components/diagnostics.tsx`、`tests/channel/diagnostics.spec.ts`、`tests/client-ui/diagnostics.spec.tsx`、`evidence/redline-panel-retirement/requirements.md`、`evidence/redline-panel-retirement/wp1.md`。未进入 WP2、未删除旧面板、未改 gate/README/其它文档、未 commit/push/tag/install/profile/build/重启。

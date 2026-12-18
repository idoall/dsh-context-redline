# WP5-P3 收尾第二轮：动态前缀可达性审计与死键清除（wp5-p3-cleanup2）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（最终审查 P3 收尾清理，子代理 `wp5-p3-cleanup2`）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未变。
- 边界：未 commit/push/tag/publish/install/profile 修改/重启 `dsh web`；未改 `demo/`、根保留文件、`scripts/i18n-orphans.mjs` 或任何门禁；未手删 `lib/`（仅 `pnpm run build` 覆盖重建）；未改运行时行为（仅同步删除中英词典死文案，并新增本证据与末尾更正指针）。
- 本轮落盘：修改 `src/client/i18n.ts`（zh 9 条 + en 9 条 = 18 条，删 9 个键）；新增 `evidence/redline-panel-retirement/wp5-p3-cleanup2.md`；`evidence/redline-panel-retirement/wp5-p3-cleanup.md` 末尾追加更正指针。无测试/源码/脚本改动（无测试唯独断言被删死文案，未弱化任何存活断言）。
- 原始审计脚本与日志目录：`/tmp/wp5-p3-cleanup2/`（`audit.mjs`、`audit2.mjs`、`static-refs.json`、`coverage.cjs`、`final-audit.cjs`、`final-audit.log`、`proof.tsv`、`appendix-proof.md`、`gate-*.log` / `gate-*.exit`）。

## 1. 删除键完整清单（9 键；zh/en 各 9、共 18 条）

核实口径：」真实消费者」= 幸存 `src/` 运行时源码里被 `t(...)` / `tRef.current(...)` / 被 `t(变量)` 消费的静态字面量映射，或落在实际动态表达式按真实输入域可达的键集合；排除注释与偶然同名的普通字符串/状态字面量。对 412 个删除前实际键逐键核对后，唯一没有被任何真实消费者或动态可达集合覆盖的 9 个键全部删除。

| 删除键 | 删除前 ZH/EN 行 | 类别 | 无真实消费者 / 无动态可达性的证据 |
| --- | --- | --- | --- |
| `guard.tier.label` | 280 / 694 | 旧面板档位标题 | `src` 唯一动态表达式 `src/client/components/supervisorDock.tsx:771` 只生成 `guard.tier.<summary.guardTier>.label`；`GuardTier` 仅 `'none' \| 'side-eval' \| 'supervised'`（`src/shared/redline-guard-tier.ts:13,16`），可达集只有 3 个 `.label` 键；本键不匹配 `.label` 模式，全语料除词典外零引用 |
| `guard.tier.missing` | 287 / 701 | 旧面板发车校验 | 不在 `guard.tier.<tier>.label` 可达集；`src/` 动态表达式与静态 `t(...)`/`t(key)` 均不可生成；全语料除词典外零引用 |
| `guard.tier.currentLabel` | 288 / 702 | 旧面板当前档位标签 | 同上；全语料除词典外零引用 |
| `guard.tier.none.hint` | 282 / 696 | 旧面板档位说明 | 同上；全语料除词典外零引用 |
| `guard.tier.side-eval.hint` | 284 / 698 | 旧面板档位说明 | 同上；全语料除词典外零引用 |
| `guard.tier.supervised.hint` | 286 / 700 | 旧面板档位说明 | 同上；全语料除词典外零引用 |
| `supervisor.block.title` | 292 / 706 | 旧面板「为什么停了」标题 | `src` 唯一 category 动态表达式 `src/client/components/supervisorControls.tsx:133` 的输入只可能是 `SUPERVISOR_BLOCK_CATEGORY_SET` 6 个分类；action 动态表达式（:143,:146）只可能是 `SUPERVISOR_BLOCK_ACTIONS` 5 个动作 id；静态消费者只有 `unknown`/`noAction`/`unknownAction`（:134,:148）；`title` 全语料除词典外零引用 |
| `error` | 15 / 442 | 旧面板读失败标题（语义假阳性新发现） | `src` 中所有 `'error'` 命中均为状态字段/事件字面量或 `handoffActionCard.tsx:193,233` 的 `text('error')`（读 Action Card 字段，不是 `t`）；全仓 `t('error')`/`t(\"error\")` 0 处；`DICT_EN['error']` 等测试断言 0 处。`i18n-orphans` 删除前放过它只是因库中任意 `'error'` 字面量满足 `corpus.includes("'error'")` |
| `loading` | 14 / 441 | 旧面板读取中提示（语义假阳性新发现） | `src` 中 `'loading'` 命中均为 `diagnostics.tsx:47,133,248,283` 等状态值或注释；`t('loading')` 0 处；测试对词典 `loading` 键 0 引用。删除前同为 `corpus.includes` 的假阳性 |

### 1.1 保留的活键（未误删）

- `guard.tier.none.label`、`guard.tier.side-eval.label`、`guard.tier.supervised.label` 保留（动态可达，且 `tests/client-ui/guard-upgrade.spec.tsx:133` 断言 `guard.tier.supervised.label` 档位标题；`src/host/redline-guard-ops.ts:1581-1585` 旧 L1 卡恢复路径仍产出 `guardTier: 'side-eval'`，注释所指 `guard.tier.side-eval.label` 仍存在）。
- `supervisor.block.infra-timeout`、`infra-quota`、`evidence-gap`、`drift-detected`、`scope-violation`、`human-gate` 保留（6 类动态可达）；`supervisor.block.action.*` 5 个动作保留（白名单动态可达）；`supervisor.block.unknown`、`noAction`、`unknownAction` 保留（`supervisorControls.tsx:134,148` 静态 `t(...)`）。
- 其余 394 个键的逐键证明见 §6 附录；其中 `error.retry` 仍被 `handoffActionCard.tsx:1277,1580` 的 `t('error.retry')` 真实消费，未受影响。

### 1.2 测试与断言核对

- 对 `tests/` 全量检索：删除的 9 个键无任何 `t(...)`、`DICT_ZH[...]`/`DICT_EN[...]`、`makeTranslate('en')('...')` 或 `KEYS` 清单断言；无测试唯独断言这些死文案，因此本轮**未改任何测试**。
- 命中 `'error'`/`'loading'` 的测试命中均为状态/路径/事件 fixture（如 `tests/client/helpers/kit.ts:101-102` 的 `addEventListener('error')`、`tests/edit/carrier-result.spec.ts` 的 `'error'` 结束原因、`tests/host/...` 的 form 值），不是词典键消费。
- 保留的 `tests/client/viewkit.spec.ts:22-26`（`catLabel('system')`/`catLabel('tool')` 映射断言）与 `tests/client-ui/event-text-module.spec.ts` 的原断言均未改动且全绿。

## 2. 系统性动态前缀可达性审计

### 2.1 门禁规则读取（`scripts/i18n-orphans.mjs`）

- 语料（:35-38）：`src/`、`tests/`、`demo/`、`scripts/` 的全部 `.ts/.tsx/.mjs/.js`（排除词典自身）；删除前 360 个文件。
- 键提取（:37）：`/^ {2}'([^']+)':/gm` —— **只识别行首两个空格开头的键**；同一行逗号后的多键条目不进入门禁键集，但仍存在于 `DICT_ZH`/`DICT_EN` 运行时对象中。
- 动态前缀放行（:40-48）：三种写法 `'prefix.'`（任意引号单引号字面量以点结尾）、`` `prefix.${` ``、`('prefix.' +`，前缀只需在语料任何位置出现，**整族放过**（`k.startsWith(p)`），不校验后缀是否真实可达。
- 孤儿判据（:46-48）：`corpus.includes("'key'") || corpus.includes('\"key\"') || 动态前缀 startsWith` —— 任意同名字符串/注释/无关状态值即可让键通过，且动态前缀整族免检。
- 删除前后门禁报告：删除前 `401` 行首键 / `360` 语料文件 / `22` 动态前缀，`✅` exit 0；删除后 `392` 行首键 / `360` 文件 / `22` 动态前缀，`✅` exit 0，孤儿 0。

### 2.2 词典实际键与门禁键数差异（非行首多键）

- 独立解析脚本（`final-audit.cjs`）对 `DICT_ZH`/`DICT_EN` 两个对象块按 `/'([^']+)'\s*:/g` 完整解析（含同一行多键）：**删除前 ZH 412 / EN 412；删除后 ZH 403 / EN 403**，两边集合完全一致、无重复、仅 zh/仅 en 均为空。
- `i18n-orphans` 报告的是**行首键**：删除前 401（比实际 412 少 11），删除后 392（比实际 403 少 11）。差值恰好是 11 个非行首多键：`cat.assistant`、`cat.skill`、`cat.tool`、`cat.tools`、`cat.user`、`ev.mode.plan.off`、`form.catalog`、`form.context`、`form.recall`、`form.relay`、`form.snapshot`（均在 `DICT_ZH`/`DICT_EN` 同一行第二键及以后；`ev.mode.plan.on` 为行首键）。
- 这 11 个键未被门禁计数/校验，本轮全部纳入实际键 412 → 403 的逐键审计；结论是 11 个全部有真实动态可达依据（其中 `cat.*` 7 个由幸存 `ViewKit.catLabel` 消费、`ev.mode.*` 2 个由 `eventText.ts:17` 消费且 `fold.ts:1453` 产出 `plan.on/off`、`form.*` 7 个由 `eventText.ts:21` 消费且 DSH 上游 `KnownContextForm` 包含 `relay/recall`），**保留**，无一个新死键。

### 2.3 22 个门禁动态前缀的分类与完整清单

门禁在语料中找到 22 个前缀；其中只有 16 个是真实 i18n 动态表达式（分布于 9 个源码文件），4 个是零键前缀/杂项，2 个是测试里的 `startsWith` 过滤器（非调用表达式，不构成可达消费者）：

| 前缀 | 来源/位置 | 分类 | 实际动态表达式可达集推导 | 字典前缀键数 → 差集结论 |
| --- | --- | --- | --- | --- |
| `cat.` | `src/client/viewkit.ts:27` `t('cat.' + key)` | 真实动态 | 幸存 ViewKit API `catLabel(key: string)`；无当前生产组件调用点，测试传入 `system`/`tool`；参数为开放 string，API 契约覆盖 7 个 `cat.*`（保留，见 §2.5 边界） | 7 → 0（全部按 ViewKit API 动态消费保留） |
| `diag.count.` | `diagnostics.tsx:216` `` `diag.count.${severity}` `` | 真实动态 | `:212` 数组 `['high','notice','info']` → 3 键 | 3 → 0 |
| `diag.decided.` | `diagnostics.tsx:391` `` `diag.decided.${decision.action}` `` | 真实动态 | `DiagnosticDecisionAction = 'trim' \| 'keep' \| 'dismiss'`（`src/shared/redline-diagnostics.ts:62-63`）+ `decisionOf` 仅返回这三值 → 3 键 | 3 → 0 |
| `diag.gate.` | `diagnostics.tsx:184` `` `diag.gate.${gate.blockedReason}` `` | 真实动态 | `src/client/redlineDiagnostics.ts:117-127` 赋值为 `no-report`、`not-live`、`turn-open`、`stale`、`incomplete`、`read-only`（另 `null` 走不调用）→ 6 键 | 6 → 0 |
| `diag.kind.` | `diagnostics.tsx:326` / `diagnose.ts:536` `` `diag.kind.${finding.kind}` `` | 真实动态 | `src/redline/diagnose.ts:216,276,304,324,372,421,471,536` 全部 `kind` 赋值：`unknown`、`capacity`、`large-text`、`images`、`duplicate`、`tool-share`、`migration-blocker` → 7 键 | 7 → 0 |
| `diag.unknown.` | `diagnostics.tsx:208` `` `diag.unknown.${reason}` `` | 真实动态 | `src/shared/redline-diagnostics.ts:87-104` `DIAGNOSTIC_UNKNOWN` 8 个常量值（not-live、no-token-meter、no-context-window、event-limit-exceeded、text-limit-exceeded、identity-unverified、producer-unknown、migration-feasibility-unknown）→ 8 键 | 8 → 0 |
| `ev.mode.` | `src/client/components/eventText.ts:17` `t('ev.mode.' + (ev.name \|\| '?'))` | 真实动态 | `src/host/fold.ts:1453` 唯一 mode 事件产出 `data.active ? 'plan.on' : 'plan.off'` → 2 键；未知名字 `'?'` 只得到原始键（无词典条目，不产生死键） | 2 → 0 |
| `form.` | `eventText.ts:21` `t('form.' + (ev.form \|\| 'context'))` | 真实动态，保留上游运行时键 | `src/host/fold.ts:1188` 透传 `source.form` 否则 `'context'`；仓内测试/源码见 `context`、`catalog`、`instructions`、`notice`、`snapshot`；DSH 上游 `KnownContextForm` 为 `instructions \| catalog \| snapshot \| notice \| relay \| recall`（`.../dsh-client-ui-conversation/lib/types/client/contract/context-producer.d.ts:28`），`dsh-subagent/src/continuation-messages.ts:52` 产出 `form: 'relay'`，`dsh-file-reference/lib/typert.host.js:493,621` 声明 `form: 'recall'` 来源 → 7 键全部保留（证据见 §2.6） | 7 → 0（其中 `form.relay`/`form.recall` 由外部 DSH 运行时产生、本插件 `fold.ts:1188` 直接消费） |
| `guard.tier.` | `src/client/components/supervisorDock.tsx:771` `t('guard.tier.' + summary.guardTier + '.label')` | 真实动态 | `GuardTier = 'none' \| 'side-eval' \| 'supervised'`（`redline-guard-tier.ts:13,16`；客户端摘要 `redlineChannel.ts:141,1074` 同域）→ 仅 `guard.tier.none.label`、`guard.tier.side-eval.label`、`guard.tier.supervised.label` 3 键 | 删除前 9 → **差集 6**（`currentLabel`、`label`、`missing`、`none.hint`、`side-eval.hint`、`supervised.hint`）→ 全部无消费者，已双语删除；删除后 3 → 0 |
| `handoff.diffField.` | `handoffActionCard.tsx:1800` `` `handoff.diffField.${field}` `` | 真实动态 | `src/shared/redline-action-card.ts:696-708` `handoffDiffFieldsOf` 只 push `goal`、`acceptance`、`discipline`、`tasks`、`probes`（`HandoffDiffField` 同域）→ 5 键 | 5 → 0 |
| `handoff.strictModeWhy.` | `handoffActionCard.tsx:1603` `` `handoff.strictModeWhy.${strictMode.reason}` `` | 真实动态 | `src/shared/redline-strict-mode.ts:20` `StrictModeReason = 'carry-in' \| 'multi-task' \| 'worktree' \| 'single-task'`，`:37-40` 四个分支各产出对应 reason → 4 键 | 4 → 0 |
| `redline.err.` | `diagnostics.tsx:71-72` `` `redline.err.${code.slice('redline/'.length)}` ``（`errorSentence` 的 `t(key)`；测试 `tests/client-logic/error-copy.spec.ts` 同一拼法） | 真实动态 | `src/shared/redline-errors.ts:15-95` `REDLINE_ERROR` 共 33 个 code，去 `redline/` 后集合与词典 33 个 `redline.err.*` 键**完全一一对应**；错误消息本身不经 i18n | 33 → 0 |
| `supervisor.` | `supervisorControls.tsx:215` `` t(`supervisor.${error.action}Failed`) `` | 真实动态（宽前缀） | `SupervisorActionError.action: 'rollback' \| 'resume' \| 'switch' \| 'breathe'`（:206-207）→ 仅 `supervisor.rollbackFailed`、`supervisor.resumeFailed`、`supervisor.switchFailed`、`supervisor.breatheFailed` 4 键；其余 `supervisor.*` 键不是本表达式可达，但大多有静态真实消费者 | 删除前 114 → 差集 110：其中 94 个有 `src` 静态真实消费者，16 个无静态者里 15 个由嵌套动态消费（block 6 分类 + block.action 5 动作 + status 4 状态），1 个 `supervisor.block.title` 无消费者已删；删除后 113 → 差集 109（94 静态 + 15 嵌套动态）无死键 |
| `supervisor.block.` | `supervisorControls.tsx:133` `t('supervisor.block.' + category)` | 真实动态 | `SUPERVISOR_BLOCK_CATEGORY_SET`（:23-30）6 值：`infra-timeout`、`infra-quota`、`evidence-gap`、`drift-detected`、`scope-violation`、`human-gate` → 6 键；静态另有 `unknown`/`noAction`/`unknownAction` | 删除前 15 → 差集 9（action 5 由下一条表达式消费、`unknown`/`noAction`/`unknownAction` 3 个静态消费、`title` 1 个无消费者已删）；删除后 14 → 差集 8（5 action + 3 静态）全有证明 |
| `supervisor.block.action.` | `supervisorControls.tsx:143,146` `t('supervisor.block.action.' + actionId)` | 真实动态 | 仅在 `knownAction` 分支调用；`SUPERVISOR_BLOCK_ACTIONS`（:15-21）5 值：`switch-evaluator`、`switch-executor`、`resume`、`rollback`、`review` → 5 键 | 5 → 0 |
| `supervisor.status.` | `supervisorDock.tsx:640` `` t(`supervisor.status.${effectiveStatus}`) `` | 真实动态 | `SupervisorSummary.status: 'active' \| 'paused' \| 'completed' \| 'blocked'`（`src/shared/redline-supervisor.ts:43`），`supervisorEffectiveStatusOf`（`supervisorControls.tsx:174-183`）只返回这四值 → 4 键 | 4 → 0 |
| `a.` | `tests/channel/dsh-worktree-adapter.spec.ts:108` 非法路径 `'a.'` | 非 i18n（测试字符串） | 不是 `t(...)`/键拼接；字典 0 键 | 0 |
| `models.` | `src/host/preflight-exam.ts:572` `check.id.startsWith('models.')` | 非 i18n（host 检查 id 前缀） | 不是词典消费；字典 0 键 | 0 |
| `prefix.` | `scripts/i18n-orphans.mjs:13` 注释示例 | 非 i18n（注释） | 字典 0 键 | 0 |
| `taskGates.` | `src/host/goal-supervisor/gates.ts:146` 错误消息模板 `` `taskGates.${taskId} is not an array` `` | 非 i18n（错误消息） | 字典 0 键 | 0 |
| `diag.` | `tests/client-ui/diagnostics.spec.tsx:726` `Object.keys(DICT_ZH).filter(k => k.startsWith('diag.'))` | 测试过滤前缀，非调用表达式 | 不构成键可达消费者；但全部 69 个 `diag.*` 键已由 5 个具体 `diag.*.` 动态族（27 键）+ `src` 静态真实消费者覆盖，无漏网 | 69 → 0 未覆盖 |
| `handoff.schedule.` | `tests/client-ui/card-schedule-ui.spec.tsx:408` `Object.keys(DICT_ZH).filter(key => key.startsWith('handoff.schedule.'))` | 测试过滤前缀，非调用表达式 | 22 个 `handoff.schedule.*` 键全部有 `src` 静态真实消费者（`handoffActionCard.tsx` 多处 `t(...)` / 三元内多键） | 22 → 0 未覆盖 |

### 2.4 非字面量 `t(...)` 与动态拼接全扫描（防漏检）

- 独立脚本扫描 `src/` 所有形如 `t(...)`/`x.t(...)`/`tRef.current(...)` 的非字面量第一参数：共 15 处命中（`src/client/components/diagnostics.tsx:72,326`；`handoffActionCard.tsx:1113,1309,1360,1446,1449,1602`；`supervisorDock.tsx:750,784`；`worktreeMerge.tsx:450,578,587,706,732`；另逐文件扫描把 `supervisorControls.tsx:133,143,146,215`、`eventText.ts:17,21`、`viewkit.ts:27` 的模板/拼接纳入）。
- 归并后运行时动态键构造点即 §2.3 的 16 个前缀表达式；其余非字面量调用全部是字面量三元（`t(cond ? 'key1' : 'key2')`）或字面量映射函数：`phaseKeyOf` 返回 10 个 `handoff.phase.*` 键再经 `t(key)`（`handoffActionCard.tsx:245-255,1112-1113`）、`mergeStatusOf(...).key` / `status.key` 返回 9 个 `merge.status.*` 键（`worktreeMerge.tsx:64-78,450,706`）、`tRef.current('handoff.stalePref')`（:683）。这些字面量已计入静态消费者，未发现第三种未捕获的动态构造。
- 全仓 `t('error')`/`t('loading')` 与 `t(<变量>)` 可能映射到裸 `error`/`loading` 的路径均不存在；`diagnostics.status` 的 `error/loading` 只参与条件渲染，不传给 `t`。

### 2.5 静态无误判与全键覆盖证明

- 对删除前 412 个键逐键扫描 `src/` 代码引用（去除注释；排除词典自身）：删除前 300 个键在 `src/` 有代码字面量命中，其中 `error`/`loading` 是仅有的两个「只因普通状态/字段/事件字面量同名」而被误计为消费者的键（已删除）；其余 298 个键均有真实 i18n 消费：`t('key')` / `t(\"key\")` / `tRef.current('key')`、三元表达式内的 `t(... ? 'a' : 'b')`、或上述两个 `t(变量)` 映射的键值。逐键检查「无直接 `t(...key...)` 行」的 29 个键：`error`、`loading`（假阳性，删除）+ 其余 27 个为 `handoff.autoPreflight*`/`phase.*`/`launch*`/`schedule.launch*` 三元与 `merge.status.*` 映射，均为真实消费者。
- 删除后剩余 **403 键**：`src` 静态真实消费者 **298** 个（其中 296 个仅静态、2 个同时动态：`diag.gate.no-report`、`redline.err.turn-open`）；动态可达集合 **107** 个（来自 §2.3 全部前缀可达集合并）；并集覆盖 **403/403**，未覆盖 **0**；证明类型分布：`src` 静态 296、`src+dynamic` 2、`dynamic` 105。
- `tests` 仅引用但不落入动态可达集合的 tests-only 键：**0**（tests-only 21 个删除前全部在动态集合内，已逐项列入附录）。`demo`/`scripts` 孤键 0；`i18n-orphans` 的 22 前缀中零键前缀 4 个不涉及词典。

### 2.6 `form.recall`/`form.relay` 外部运行时使用证据（保留不删）

- DSH 上游类型 `KnownContextForm = 'instructions' \| 'catalog' \| 'snapshot' \| 'notice' \| 'relay' \| 'recall'`：`/Users/lionm4/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/types/client/contract/context-producer.d.ts:28`（同一声明也在 `dsh-file-reference/lib/typert.host.js:233` 等多包 `ContextFormed` 中）。
- `form: 'relay'` 实际产出：`.../@deepseek-ai/dsh-subagent/src/continuation-messages.ts:17,52`（以及 `AgentMessageSource.form: 'relay'`，`dsh-file-reference/lib/typert.host.js:141`）。
- `form: 'recall'` 实际产出声明：`.../dsh-file-reference/lib/typert.host.js:493`（`PluginReferenceSource.form: 'recall'`）与 `:621`（`SessionReferenceSource.form: 'recall'`）。
- 本插件消费链：`src/host/fold.ts:1173-1208` 把 `user/message` 注入事件的 `source.form` 原样写入 `ContextEventRecord.form`（空则 `'context'`，:1188）；`src/client/components/eventText.ts:21` 用 `t('form.' + (ev.form \|\| 'context'))` 展示。删除 `form.relay/recall` 会使这两类真实会话事件显示原始键名，因此保留并在动态可达集合中计入。

### 2.7 幸存模块 API 的边界说明（`cat.*`/`ev.*`/`events.*`/`form.*`）

- `src/client/viewkit.ts:27` 的 `catLabel` 与 `:20,28-29` 的 `eventLabel`/`eventAt` 仍被 `makeViewKit` 装配并由 `index.ts:60,66` 传入幸存 Dock；`eventText.ts` 的 `ev.*`/`form.*`/`events.*` 与 `cat.*` 经由这些 ViewKit 方法动态消费，`tests/client/viewkit.spec.ts` 与 `tests/client-ui/event-text-module.spec.tsx` 断言契约保留。
- 如实记录：当前 `src/` 生产组件只解构 `kit.t`（`supervisorDock.tsx:142`、`diagnostics.tsx:78`），没有直接调用 `catLabel`/`eventLabel`/`eventAt` 的组件；按「不得删仍被幸存运行时使用的键/断言」及 WP4-08 保留 `viewkit/eventText` 共享源与测试守卫的口径，上述键**保留**，不视为死键。若未来要求按挂载入口严格裁剪，这 23 个键（cat 7 + ev 4 + ev.mode 2 + events 3 + form 7）属于独立议题，不在本轮 P3 删除范围内。
- `diagnostics.tsx` 卡片按 F1 决策源码保留未挂载（`lib/client.js` 不含 `diagnostic.read`），其 `diag.*` 键属于 WP4-08 要求保留的「诊断」文案，69 个键均按实际源码静态/动态消费者证明保留。

## 3. 最终探针（真实 exit 与计数；日志均在 `/tmp/wp5-p3-cleanup2/`）

| 探针 | 命令 | exit | 实测输出/计数 | 日志 |
| --- | --- | ---: | --- | --- |
| i18n 孤儿（verbose） | `node scripts/i18n-orphans.mjs --verbose` | 0 | `词典里 392 个键 · 语料 360 个文件 · 动态前缀 22 个（整族放过）`；`✅ 通过：392 个键全部有引用（或落在动态前缀族里）`；孤儿 0；删除前为 401 键 / 通过 | `gate-i18n-orphans.log` / `.exit` |
| 词典 zh/en 键集合 | 独立 Node 解析 `DICT_ZH`/`DICT_EN` | 0 | ZH keys 403 / unique 403；EN keys 403 / unique 403；`sets equal: true`；only zh `[]`；only en `[]`；行首 392 / 非行首多键 11 | `gate-dict-parity.log` / `.exit` |
| typecheck | `pnpm run typecheck` | 0 | `tsc --noEmit` 无错误 | `gate-typecheck.log` / `.exit` |
| lint | `pnpm run lint` | 0 | `Found 0 warnings and 0 errors.`；`342 files with 88 rules` | `gate-lint.log` / `.exit` |
| build | `pnpm run build` | 0 | 4 target Build complete：doctor 34.55 kB、guard-card-lint 176.46 kB、client `lib/client.js` 621.11 kB（621109 字节）+ map 1.25 MB、host `lib/index.js` 1.56 MB + `lib/index.d.ts` 41.55 kB；未手删 `lib/` | `gate-build.log` / `.exit` |
| 四项目测试（任务指定） | `./node_modules/.bin/vitest run --project client --project client-logic --project client-ui --project edit` | 0 | `Test Files 60 passed (60)`；`Tests 926 passed (926)`；Duration 6.01s；stderr 仅既有 React `act(...)` 警告 | `gate-vitest.log` / `.exit` |
| 门禁四轨测试（补充） | `pnpm test` | 0 | `Test Files 137 passed (137)`；`Tests 3103 passed (3103)`；Duration 93.19s；含 `channel` 轨道，无失败 | `gate-pnpm-test.log` / `.exit` |
| CSS 闭包 | `node scripts/css-closure.mjs` | 0 | `8 份样式`、`257 个类`、`223 个 redline- 类`全部自足且不外泄；色板声明 12 / 读取 3；工具类作用域 8 表 24 条未收缩 0；跨插件共享变量 0；`cursor: help` 0；标记类白名单 0；产物级检查已执行 | `gate-css-closure.log` / `.exit` |
| 空白检查 | `git diff --check` | 0 | 无输出 | `gate-diff-check.log` / `.exit` |

## 4. 产物级实证（`lib/client.js`，build 覆盖重建后）

- `lib/client.js`：**621109 字节**，mtime `2026-12-18 02:37:38`，SHA-256 **`4ff50a3bc33c04a5eb356c29307f522dd6166e2522d691c8b72c9ef7250af9e5`**（`pnpm run build` 重建；之后仅运行测试未再构建，哈希保持）。
- `lib/client.js.map` 1249842 字节；`lib/index.js` 1561272 字节（SHA-256 `4b000fe776b49cfe34b2a3c1b597c810993be0e9d7393664334998b0d69eab3b`，未受词典改动影响）；`lib/index.d.ts` 41550 字节。
- 死键/死文案完整字符串计数（Node `split(...).length-1`，非抽样，全文件扫描 `lib/client.js`）：

| 探针字符串（已删键或中英死文案） | 命中数 | 说明 |
| --- | ---: | --- |
| `guard.tier.label` | 0 | 已删键 |
| `guard.tier.missing` | 0 | 已删键 |
| `guard.tier.currentLabel` | 0 | 已删键 |
| `guard.tier.none.hint` | 0 | 已删键 |
| `guard.tier.side-eval.hint` | 0 | 已删键 |
| `guard.tier.supervised.hint` | 0 | 已删键 |
| `supervisor.block.title` | 0 | 已删键 |
| `还不能发车，先补` / `Cannot launch yet` | 0 / 0 | `guard.tier.missing` 中英文案 |
| `本次护栏` / `This launch` | 0 / 0 | `guard.tier.currentLabel` 中英文案 |
| `不注册任何护栏规则` / `No guard rule is registered` | 0 / 0 | `guard.tier.none.hint` 文案 |
| `仅兼容旧卡：三段冻结` / `Compatibility only: the three fields freeze` | 0 / 0 | `guard.tier.side-eval.hint` 文案 |
| `插件自己跑任务表、探针与验收` / `The plugin runs the task table, probes and acceptance itself` | 0 / 0 | `guard.tier.supervised.hint` 文案 |
| `为什么停了` / `Why it stopped` | 0 / 0 | `supervisor.block.title` 文案 |
| `正在读取会话日志` / `Reading the session log` | 0 / 0 | 已删 `loading` 文案 |
| `上下文数据读取失败` / `Failed to read context data` | 0 / 0 | 已删 `error` 文案 |
| `护栏档位` | 3 | **不是**死键残留：来自仍存活的 `supervisor.tier`（`护栏档位：{tier}`）、`supervisor.tier.unknown`（`护栏档位：未分级…`）等活文案；死键 `guard.tier.label` 本身 0 命中 |

- 保留活键完整字符串计数（`lib/client.js`）：`guard.tier.none.label`=2、`guard.tier.side-eval.label`=2、`guard.tier.supervised.label`=2（各含 zh/en 词典 + 动态模板/引用）；`supervisor.block.infra-timeout`=2、`infra-quota`=2、`evidence-gap`=2、`drift-detected`=2、`scope-violation`=2、`human-gate`=2；`supervisor.block.unknown`=6、`noAction`=3、`unknownAction`=3；`supervisor.block.action.resume`=2、`review`=2、`rollback`=2、`switch-evaluator`=2、`switch-executor`=2；`error.retry`=4、`supervisor.tier`=6、`supervisor.tier.unknown`=3、`supervisor.blocked`=3。全部 >0，保留活键仍编译进产物。

## 5. 剩余问题与口径

- 无未修清的 P3 死键：删除前实际 412 键中无消费者/动态不可达的 9 键已全部双语删除；删除后 403 键逐键证明见附录（静态 296 + 动态 105 + 兼有 2 = 403，未覆盖 0）。
- 门禁脚本 `scripts/i18n-orphans.mjs` 未修改（R10 禁止削弱/改动核心守卫；本轮仅审计并记录其两个口径盲区：行首键正则漏计 11 个多键、动态整族放行不验证后缀可达）；后续若要把动态可达性变成自动门禁，应另立任务，不在本轮篡改既有门禁。
- 边界提示：`cat.*`（7 键）目前仅由幸存 `ViewKit.catLabel` API + `viewkit.spec` 契约动态覆盖，无当前生产组件调用点；`ev.*`/`events.*`/`form.*` 中 `eventLabel/eventAt` 同样只经 ViewKit API 与 `event-text-module.spec` 覆盖（`form.relay/recall` 另有 DSH 上游真实事件生产者）。按「不得删仍被幸存运行时使用的键/断言」及 WP4-08 保留这些共享源与测试；如审查要求按挂载入口严格裁剪，需另行决策（见 §2.7）。
- 未重启生产 `dsh web`；未做人工视觉/真机验收（不在权限内）。`demo/` 与根保留文件未动；HEAD 未变。

## 6. 附录：剩余 403 个实际键逐键证明（全量，不抽样）

证明类型说明：`src` = 有 `src/` 存活源码的真实 i18n 静态消费者（含三元字面量、两处 `t(变量)` 映射）；`dynamic` = 落入 §2.3 动态可达集合；`src+dynamic` = 两者兼有。每一行的文件:行号均为该键在 `src/` 的真实消费者位置或动态表达式位置。

| 键 | 证明类型 | 真实消费者/动态可达依据 |
| --- | --- | --- |
| `cat.assistant` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.inject` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.skill` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.system` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.tool` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.tools` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `cat.user` | dynamic | dynamic src/client/viewkit.ts:27 (ViewKit.catLabel(key:string) -> t("cat."+key) API; surviving ViewKit/test contract; no current production component caller; tests pass system/tool) |
| `diag.blocker.detail` | src | src src/client/components/diagnostics.tsx:235 |
| `diag.blockers` | src | src src/client/components/diagnostics.tsx:220 |
| `diag.blockers.unknown` | src | src src/client/components/diagnostics.tsx:237 |
| `diag.clear` | src | src src/client/components/diagnostics.tsx:524 |
| `diag.clear.tip` | src | src src/client/components/diagnostics.tsx:516 |
| `diag.count.high` | dynamic | dynamic src/client/components/diagnostics.tsx:212-216 severity array high/notice/info |
| `diag.count.info` | dynamic | dynamic src/client/components/diagnostics.tsx:212-216 severity array high/notice/info |
| `diag.count.notice` | dynamic | dynamic src/client/components/diagnostics.tsx:212-216 severity array high/notice/info |
| `diag.coverage` | src | src src/client/components/diagnostics.tsx:193 |
| `diag.coverage.bytes` | src | src src/client/components/diagnostics.tsx:198 |
| `diag.coverage.unknownNone` | src | src src/client/components/diagnostics.tsx:203 |
| `diag.decided.dismiss` | dynamic | dynamic src/client/components/diagnostics.tsx:391 decision.action + shared/redline-diagnostics.ts:62-63 DiagnosticDecisionAction |
| `diag.decided.keep` | dynamic | dynamic src/client/components/diagnostics.tsx:391 decision.action + shared/redline-diagnostics.ts:62-63 DiagnosticDecisionAction |
| `diag.decided.trim` | dynamic | dynamic src/client/components/diagnostics.tsx:391 decision.action + shared/redline-diagnostics.ts:62-63 DiagnosticDecisionAction |
| `diag.dismiss` | src | src src/client/components/diagnostics.tsx:387 |
| `diag.dismiss.tip` | src | src src/client/components/diagnostics.tsx:385 |
| `diag.empty` | src | src src/client/components/diagnostics.tsx:497 |
| `diag.entries` | src | src src/client/components/diagnostics.tsx:224 |
| `diag.evidence` | src | src src/client/components/diagnostics.tsx:328 |
| `diag.fulltext` | src | src src/client/components/diagnostics.tsx:421 |
| `diag.fulltext.hint` | src | src src/client/components/diagnostics.tsx:422 |
| `diag.fulltext.loading` | src | src src/client/components/diagnostics.tsx:248 |
| `diag.fulltext.unavailable` | src | src src/client/components/diagnostics.tsx:415 |
| `diag.gate.incomplete` | dynamic | dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.gate.no-report` | src+dynamic | src src/client/components/diagnostics.tsx:362; dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.gate.not-live` | dynamic | dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.gate.read-only` | dynamic | dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.gate.stale` | dynamic | dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.gate.turn-open` | dynamic | dynamic src/client/components/diagnostics.tsx:184 gate.blockedReason + src/client/redlineDiagnostics.ts:117-127 (6 values) |
| `diag.global` | src | src src/client/components/diagnostics.tsx:343 |
| `diag.idle.hint` | src | src src/client/components/diagnostics.tsx:457 |
| `diag.incomplete` | src | src src/client/components/diagnostics.tsx:480 |
| `diag.keep` | src | src src/client/components/diagnostics.tsx:377 |
| `diag.keep.tip` | src | src src/client/components/diagnostics.tsx:372 |
| `diag.kind.capacity` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.duplicate` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.images` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.large-text` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.migration-blocker` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.tool-share` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.kind.unknown` | dynamic | dynamic src/client/components/diagnostics.tsx:326 / src/redline/diagnose.ts:216,276,304,324,372,421,471,536 (7 kinds) |
| `diag.loading` | src | src src/client/components/diagnostics.tsx:467 |
| `diag.locate` | src | src src/client/components/diagnostics.tsx:354 |
| `diag.locate.failed` | src | src src/client/components/diagnostics.tsx:413 |
| `diag.more` | src | src src/client/components/diagnostics.tsx:511 |
| `diag.rerun` | src | src src/client/components/diagnostics.tsx:453 |
| `diag.run` | src | src src/client/components/diagnostics.tsx:453 |
| `diag.sources` | src | src src/client/components/diagnostics.tsx:345 |
| `diag.stale` | src | src src/client/components/diagnostics.tsx:476 |
| `diag.summary` | src | src src/client/components/diagnostics.tsx:436 |
| `diag.title` | src | src src/client/components/diagnostics.tsx:432 |
| `diag.trim` | src | src src/client/components/diagnostics.tsx:364 |
| `diag.trim.body` | src | src src/client/components/diagnostics.tsx:282 |
| `diag.trim.cancel` | src | src src/client/components/diagnostics.tsx:301 |
| `diag.trim.confirmTitle` | src | src src/client/components/diagnostics.tsx:263 |
| `diag.trim.key` | src | src src/client/components/diagnostics.tsx:269 |
| `diag.trim.ok` | src | src src/client/components/diagnostics.tsx:313 |
| `diag.trim.overridden` | src | src src/client/components/diagnostics.tsx:409 |
| `diag.trim.scope` | src | src src/client/components/diagnostics.tsx:293 |
| `diag.undo` | src | src src/client/components/diagnostics.tsx:406 |
| `diag.unknown.event-limit-exceeded` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.identity-unverified` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.migration-feasibility-unknown` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.no-context-window` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.no-token-meter` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.not-live` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.producer-unknown` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.unknown.text-limit-exceeded` | dynamic | dynamic src/client/components/diagnostics.tsx:208 + src/shared/redline-diagnostics.ts:87-104 DIAGNOSTIC_UNKNOWN (8 values) |
| `diag.version` | src | src src/client/components/diagnostics.tsx:443 |
| `error.retry` | src | src src/client/components/handoffActionCard.tsx:1277 |
| `ev.compaction` | src | src src/client/components/eventText.ts:14 |
| `ev.mode.plan.off` | dynamic | dynamic src/client/components/eventText.ts:17 + src/host/fold.ts:1453 (plan.on/plan.off) |
| `ev.mode.plan.on` | dynamic | dynamic src/client/components/eventText.ts:17 + src/host/fold.ts:1453 (plan.on/plan.off) |
| `ev.model` | src | src src/client/components/eventText.ts:16 |
| `ev.prune` | src | src src/client/components/eventText.ts:15 |
| `ev.skill` | src | src src/client/components/eventText.ts:20 |
| `events.at` | src | src src/client/components/eventText.ts:38 |
| `events.range` | src | src src/client/components/eventText.ts:35 |
| `events.rangeTo` | src | src src/client/components/eventText.ts:36 |
| `form.catalog` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.context` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.instructions` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.notice` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.recall` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.relay` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `form.snapshot` | dynamic | dynamic src/client/components/eventText.ts:21 + src/host/fold.ts:1188 default context; DSH KnownContextForm includes instructions/catalog/snapshot/notice/relay/recall (upstream relaying/recall producers) |
| `guard.preflight.error` | src | src src/client/components/handoffActionCard.tsx:1265 |
| `guard.tier.none.label` | dynamic | dynamic src/client/components/supervisorDock.tsx:771 guard.tier.<none\|side-eval\|supervised>.label + src/shared/redline-guard-tier.ts:13 |
| `guard.tier.side-eval.label` | dynamic | dynamic src/client/components/supervisorDock.tsx:771 guard.tier.<none\|side-eval\|supervised>.label + src/shared/redline-guard-tier.ts:13 |
| `guard.tier.supervised.label` | dynamic | dynamic src/client/components/supervisorDock.tsx:771 guard.tier.<none\|side-eval\|supervised>.label + src/shared/redline-guard-tier.ts:13 |
| `handoff.acceptance` | src | src src/client/components/handoffActionCard.tsx:1651 |
| `handoff.advanced` | src | src src/client/components/handoffActionCard.tsx:1698 |
| `handoff.autoPreflightBlocked` | src | src src/client/components/handoffActionCard.tsx:1311 |
| `handoff.autoPreflightOk` | src | src src/client/components/handoffActionCard.tsx:1285 |
| `handoff.autoPreflightWarn` | src | src src/client/components/handoffActionCard.tsx:1311 |
| `handoff.blockedHint` | src | src src/client/components/handoffActionCard.tsx:1305 |
| `handoff.branch` | src | src src/client/components/handoffActionCard.tsx:1760 |
| `handoff.cardNotes` | src | src src/client/components/handoffActionCard.tsx:1737 |
| `handoff.catalogFailed` | src | src src/client/components/handoffActionCard.tsx:1572 |
| `handoff.checking` | src | src src/client/components/handoffActionCard.tsx:1472 |
| `handoff.checksStale` | src | src src/client/components/handoffActionCard.tsx:1281 |
| `handoff.colId` | src | src src/client/components/handoffActionCard.tsx:1660 |
| `handoff.colScope` | src | src src/client/components/handoffActionCard.tsx:1662 |
| `handoff.colTitle` | src | src src/client/components/handoffActionCard.tsx:1661 |
| `handoff.collapse` | src | src src/client/components/handoffActionCard.tsx:1457 |
| `handoff.collapseText` | src | src src/client/components/handoffActionCard.tsx:1653 |
| `handoff.collapsedMerged` | src | src src/client/components/handoffActionCard.tsx:1237 |
| `handoff.costEstimate` | src | src src/client/components/handoffActionCard.tsx:1633 |
| `handoff.costEstimatePlaceholder` | src | src src/client/components/handoffActionCard.tsx:1641 |
| `handoff.created` | src | src src/client/components/handoffActionCard.tsx:1758 |
| `handoff.dangerFullAccess` | src | src src/client/components/handoffActionCard.tsx:1588 |
| `handoff.dangerFullAccessHint` | src | src src/client/components/handoffActionCard.tsx:1589 |
| `handoff.diffField.acceptance` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1800 + src/shared/redline-action-card.ts:696-708 (5 fields) |
| `handoff.diffField.discipline` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1800 + src/shared/redline-action-card.ts:696-708 (5 fields) |
| `handoff.diffField.goal` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1800 + src/shared/redline-action-card.ts:696-708 (5 fields) |
| `handoff.diffField.probes` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1800 + src/shared/redline-action-card.ts:696-708 (5 fields) |
| `handoff.diffField.tasks` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1800 + src/shared/redline-action-card.ts:696-708 (5 fields) |
| `handoff.diffFromPrevious` | src | src src/client/components/handoffActionCard.tsx:1796 |
| `handoff.discipline` | src | src src/client/components/handoffActionCard.tsx:1654 |
| `handoff.dismiss` | src | src src/client/components/handoffActionCard.tsx:1465 |
| `handoff.effort` | src | src src/client/components/handoffActionCard.tsx:2012 |
| `handoff.effortDefault` | src | src src/client/components/handoffActionCard.tsx:1940 |
| `handoff.effortSuggested` | src | src src/client/components/handoffActionCard.tsx:1179 |
| `handoff.evalFallback` | src | src src/client/components/handoffActionCard.tsx:1703 |
| `handoff.evalModel` | src | src src/client/components/handoffActionCard.tsx:1500 |
| `handoff.evalModelHint` | src | src src/client/components/handoffActionCard.tsx:1182 |
| `handoff.examRedBlocked` | src | src src/client/components/handoffActionCard.tsx:1310 |
| `handoff.examUnreadable` | src | src src/client/components/handoffActionCard.tsx:1255 |
| `handoff.execFallback` | src | src src/client/components/handoffActionCard.tsx:1721 |
| `handoff.execFollowSession` | src | src src/client/components/handoffActionCard.tsx:1552 |
| `handoff.execModel` | src | src src/client/components/handoffActionCard.tsx:1518 |
| `handoff.execModelHint` | src | src src/client/components/handoffActionCard.tsx:1179 |
| `handoff.execSessionModelUnavailable` | src | src src/client/components/handoffActionCard.tsx:1546 |
| `handoff.expand` | src | src src/client/components/handoffActionCard.tsx:1457 |
| `handoff.expandCard` | src | src src/client/components/handoffActionCard.tsx:1233 |
| `handoff.expandText` | src | src src/client/components/handoffActionCard.tsx:1653 |
| `handoff.fallbackHint` | src | src src/client/components/handoffActionCard.tsx:1704 |
| `handoff.followCurrentSession` | src | src src/client/components/handoffActionCard.tsx:1525 |
| `handoff.followSession` | src | src src/client/components/handoffActionCard.tsx:1937 |
| `handoff.footnote` | src | src src/client/components/handoffActionCard.tsx:1774 |
| `handoff.goal` | src | src src/client/components/handoffActionCard.tsx:1486 |
| `handoff.launch` | src | src src/client/components/handoffActionCard.tsx:1451 |
| `handoff.launching` | src | src src/client/components/handoffActionCard.tsx:1448 |
| `handoff.listSep` | src | src src/client/components/handoffActionCard.tsx:1667 |
| `handoff.noModelsMatch` | src | src src/client/components/handoffActionCard.tsx:1987 |
| `handoff.noProbes` | src | src src/client/components/handoffActionCard.tsx:1680 |
| `handoff.openSession` | src | src src/client/components/handoffActionCard.tsx:1767 |
| `handoff.phase.cancelled` | src | src src/client/components/handoffActionCard.tsx:255 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.dismissed` | src | src src/client/components/handoffActionCard.tsx:250 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.failed` | src | src src/client/components/handoffActionCard.tsx:249 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.launchFailed` | src | src src/client/components/handoffActionCard.tsx:254 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.launched` | src | src src/client/components/handoffActionCard.tsx:248 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.launching` | src | src src/client/components/handoffActionCard.tsx:247 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.missed` | src | src src/client/components/handoffActionCard.tsx:253 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.preflightFailed` | src | src src/client/components/handoffActionCard.tsx:246 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.preflightOk` | src | src src/client/components/handoffActionCard.tsx:245 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.phase.scheduled` | src | src src/client/components/handoffActionCard.tsx:252 (phaseKeyOf->t(key) at src/client/components/handoffActionCard.tsx:1112-1113) |
| `handoff.preflightOnly` | src | src src/client/components/handoffActionCard.tsx:1472 |
| `handoff.probeCommandAria` | src | src src/client/components/handoffActionCard.tsx:1689 |
| `handoff.probeReset` | src | src src/client/components/handoffActionCard.tsx:1677 |
| `handoff.probeTable` | src | src src/client/components/handoffActionCard.tsx:1670 |
| `handoff.probes` | src | src src/client/components/handoffActionCard.tsx:1492 |
| `handoff.runId` | src | src src/client/components/handoffActionCard.tsx:1759 |
| `handoff.sameAsPrevious` | src | src src/client/components/handoffActionCard.tsx:1793 |
| `handoff.schedule.cancel` | src | src src/client/components/handoffActionCard.tsx:1348 |
| `handoff.schedule.cancelledNote` | src | src src/client/components/handoffActionCard.tsx:1354 |
| `handoff.schedule.cancelling` | src | src src/client/components/handoffActionCard.tsx:1348 |
| `handoff.schedule.date` | src | src src/client/components/handoffActionCard.tsx:1372 |
| `handoff.schedule.failedReason` | src | src src/client/components/handoffActionCard.tsx:1360 |
| `handoff.schedule.launch` | src | src src/client/components/handoffActionCard.tsx:1451 |
| `handoff.schedule.launchNow` | src | src src/client/components/handoffActionCard.tsx:1450 |
| `handoff.schedule.launchedLine` | src | src src/client/components/handoffActionCard.tsx:1756 |
| `handoff.schedule.launching` | src | src src/client/components/handoffActionCard.tsx:1448 |
| `handoff.schedule.launchingNow` | src | src src/client/components/handoffActionCard.tsx:1447 |
| `handoff.schedule.missedReason` | src | src src/client/components/handoffActionCard.tsx:1360 |
| `handoff.schedule.modeAria` | src | src src/client/components/handoffActionCard.tsx:1411 |
| `handoff.schedule.modeImmediate` | src | src src/client/components/handoffActionCard.tsx:1419 |
| `handoff.schedule.modeImmediateHint` | src | src src/client/components/handoffActionCard.tsx:1420 |
| `handoff.schedule.modeOnce` | src | src src/client/components/handoffActionCard.tsx:1428 |
| `handoff.schedule.modeOnceHint` | src | src src/client/components/handoffActionCard.tsx:1429 |
| `handoff.schedule.needTime` | src | src src/client/components/handoffActionCard.tsx:1006 |
| `handoff.schedule.scheduledHint` | src | src src/client/components/handoffActionCard.tsx:1341 |
| `handoff.schedule.scheduledLine` | src | src src/client/components/handoffActionCard.tsx:1340 |
| `handoff.schedule.time` | src | src src/client/components/handoffActionCard.tsx:1386 |
| `handoff.schedule.timeZone` | src | src src/client/components/handoffActionCard.tsx:1397 |
| `handoff.schedule.zoneUnknown` | src | src src/client/components/handoffActionCard.tsx:1398 |
| `handoff.scopeSep` | src | src src/client/components/handoffActionCard.tsx:1668 |
| `handoff.searchModels` | src | src src/client/components/handoffActionCard.tsx:1962 |
| `handoff.stalePref` | src | src src/client/components/handoffActionCard.tsx:683 |
| `handoff.strictModeOff` | src | src src/client/components/handoffActionCard.tsx:1602 |
| `handoff.strictModeOn` | src | src src/client/components/handoffActionCard.tsx:1602 |
| `handoff.strictModeWhy.carry-in` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1603 + src/shared/redline-strict-mode.ts:20,37-40 (4 reasons) |
| `handoff.strictModeWhy.multi-task` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1603 + src/shared/redline-strict-mode.ts:20,37-40 (4 reasons) |
| `handoff.strictModeWhy.single-task` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1603 + src/shared/redline-strict-mode.ts:20,37-40 (4 reasons) |
| `handoff.strictModeWhy.worktree` | dynamic | dynamic src/client/components/handoffActionCard.tsx:1603 + src/shared/redline-strict-mode.ts:20,37-40 (4 reasons) |
| `handoff.taskTable` | src | src src/client/components/handoffActionCard.tsx:1657 |
| `handoff.tasks` | src | src src/client/components/handoffActionCard.tsx:1489 |
| `handoff.transport` | src | src src/client/components/handoffActionCard.tsx:1026 |
| `handoff.unavailable` | src | src src/client/components/handoffActionCard.tsx:1048 |
| `handoff.visual` | src | src src/client/components/handoffActionCard.tsx:1617 |
| `handoff.visualHint` | src | src src/client/components/handoffActionCard.tsx:1618 |
| `handoff.visualModel` | src | src src/client/components/handoffActionCard.tsx:1558 |
| `handoff.visualModelHint` | src | src src/client/components/handoffActionCard.tsx:1559 |
| `handoff.worktree` | src | src src/client/components/handoffActionCard.tsx:1608 |
| `handoff.worktreeHint` | src | src src/client/components/handoffActionCard.tsx:1609 |
| `merge.applied` | src | src src/client/components/worktreeMerge.tsx:593 |
| `merge.cancel` | src | src src/client/components/worktreeMerge.tsx:755 |
| `merge.cleaned` | src | src src/client/components/worktreeMerge.tsx:602 |
| `merge.cleanedBranchGone` | src | src src/client/components/worktreeMerge.tsx:603 |
| `merge.cleanedBranchKept` | src | src src/client/components/worktreeMerge.tsx:603 |
| `merge.cleaning` | src | src src/client/components/worktreeMerge.tsx:613 |
| `merge.cleanup` | src | src src/client/components/worktreeMerge.tsx:613 |
| `merge.cleanupForce` | src | src src/client/components/worktreeMerge.tsx:621 |
| `merge.command` | src | src src/client/components/worktreeMerge.tsx:656 |
| `merge.commandEmpty` | src | src src/client/components/worktreeMerge.tsx:725 |
| `merge.confirm` | src | src src/client/components/worktreeMerge.tsx:765 |
| `merge.conflictFiles` | src | src src/client/components/worktreeMerge.tsx:715 |
| `merge.copied` | src | src src/client/components/worktreeMerge.tsx:647 |
| `merge.copy` | src | src src/client/components/worktreeMerge.tsx:732 |
| `merge.copyFallback` | src | src src/client/components/worktreeMerge.tsx:421 |
| `merge.copyOnly` | src | src src/client/components/worktreeMerge.tsx:587 |
| `merge.copyOnlyNamed` | src | src src/client/components/worktreeMerge.tsx:587 |
| `merge.declaration` | src | src src/client/components/worktreeMerge.tsx:743 |
| `merge.dialogTitle` | src | src src/client/components/worktreeMerge.tsx:675 |
| `merge.dirtyFiles` | src | src src/client/components/worktreeMerge.tsx:720 |
| `merge.failed` | src | src src/client/components/worktreeMerge.tsx:747 |
| `merge.libRebuildHint` | src | src src/client/components/worktreeMerge.tsx:632 |
| `merge.missing` | src | src src/client/components/worktreeMerge.tsx:786 |
| `merge.noTargets` | src | src src/client/components/worktreeMerge.tsx:636 |
| `merge.previewFailed` | src | src src/client/components/worktreeMerge.tsx:443 |
| `merge.previewing` | src | src src/client/components/worktreeMerge.tsx:638 |
| `merge.reasonDetail` | src | src src/client/components/worktreeMerge.tsx:710 |
| `merge.source` | src | src src/client/components/worktreeMerge.tsx:686 |
| `merge.stale` | src | src src/client/components/worktreeMerge.tsx:447 |
| `merge.status.alreadyMerged` | src | src src/client/components/worktreeMerge.tsx:69 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.conflict` | src | src src/client/components/worktreeMerge.tsx:66 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.invalidTarget` | src | src src/client/components/worktreeMerge.tsx:70 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.noWorktree` | src | src src/client/components/worktreeMerge.tsx:72 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.notCompleted` | src | src src/client/components/worktreeMerge.tsx:71 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.ready` | src | src src/client/components/worktreeMerge.tsx:65 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.sourceDirty` | src | src src/client/components/worktreeMerge.tsx:67 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.targetDirty` | src | src src/client/components/worktreeMerge.tsx:68 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.status.tokenMismatch` | src | src src/client/components/worktreeMerge.tsx:73 (MERGE_STATUS_OF->t(status.key) at src/client/components/worktreeMerge.tsx:450,706) |
| `merge.target` | src | src src/client/components/worktreeMerge.tsx:578 |
| `merge.targetLine` | src | src src/client/components/worktreeMerge.tsx:692 |
| `merge.targetNoCheckout` | src | src src/client/components/worktreeMerge.tsx:698 |
| `merge.targetOrigin` | src | src src/client/components/worktreeMerge.tsx:578 |
| `merge.targetWorktree` | src | src src/client/components/worktreeMerge.tsx:699 |
| `merge.title` | src | src src/client/components/worktreeMerge.tsx:558 |
| `merge.transportError` | src | src src/client/components/worktreeMerge.tsx:143 |
| `redline.err.anchor-invalid` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.assistant-immutable` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.bad-range` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.bad-request` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.child-start-failed` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.child-start-unconfirmed` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.conflict` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.diagnostic-changed` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.diagnostic-conflict` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.diagnostic-corrupt` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.diagnostic-incomplete` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.diagnostic-unavailable` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.draft-corrupt` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.draft-schema` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.drafts-changed` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.empty-content` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.empty-task` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.history-unavailable` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.internal` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.invalid-target` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.l1-retired` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.no-change` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.no-draft` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.no-subagents` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.not-found` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.not-live` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.origin-corrupt` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.origin-schema` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.shadowed` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.transport` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.turn-open` | src+dynamic | src src/client/components/supervisorControls.tsx:219; dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.unknown-op` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `redline.err.unsupported-type` | dynamic | dynamic src/client/components/diagnostics.tsx:71-72 + src/shared/redline-errors.ts:15-95 REDLINE_ERROR (33 codes) |
| `supervisor.actionFailedDetail` | src | src src/client/components/supervisorControls.tsx:217 |
| `supervisor.activeExecutor` | src | src src/client/components/supervisorDock.tsx:853 |
| `supervisor.agentDown` | src | src src/client/components/supervisorDock.tsx:630 |
| `supervisor.block.action.resume` | dynamic | dynamic src/client/components/supervisorControls.tsx:15-21,143,146 SUPERVISOR_BLOCK_ACTIONS (5 ids) |
| `supervisor.block.action.review` | dynamic | dynamic src/client/components/supervisorControls.tsx:15-21,143,146 SUPERVISOR_BLOCK_ACTIONS (5 ids) |
| `supervisor.block.action.rollback` | dynamic | dynamic src/client/components/supervisorControls.tsx:15-21,143,146 SUPERVISOR_BLOCK_ACTIONS (5 ids) |
| `supervisor.block.action.switch-evaluator` | dynamic | dynamic src/client/components/supervisorControls.tsx:15-21,143,146 SUPERVISOR_BLOCK_ACTIONS (5 ids) |
| `supervisor.block.action.switch-executor` | dynamic | dynamic src/client/components/supervisorControls.tsx:15-21,143,146 SUPERVISOR_BLOCK_ACTIONS (5 ids) |
| `supervisor.block.drift-detected` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.evidence-gap` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.human-gate` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.infra-quota` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.infra-timeout` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.noAction` | src | src src/client/components/supervisorControls.tsx:148 |
| `supervisor.block.scope-violation` | dynamic | dynamic src/client/components/supervisorControls.tsx:23-30,133 SUPERVISOR_BLOCK_CATEGORY_SET (6 categories) |
| `supervisor.block.unknown` | src | src src/client/components/supervisorControls.tsx:134 |
| `supervisor.block.unknownAction` | src | src src/client/components/supervisorControls.tsx:148 |
| `supervisor.blocked` | src | src src/client/components/supervisorDock.tsx:790 |
| `supervisor.breathe` | src | src src/client/components/supervisorControls.tsx:53 |
| `supervisor.breatheArmed` | src | src src/client/components/supervisorControls.tsx:53 |
| `supervisor.breatheFailed` | dynamic | dynamic src/client/components/supervisorControls.tsx:207,215 error.action rollback/resume/switch/breathe -> *Failed |
| `supervisor.completion.cacheRead` | src | src src/client/components/supervisorCompletion.tsx:127 |
| `supervisor.completion.cacheWrite` | src | src src/client/components/supervisorCompletion.tsx:128 |
| `supervisor.completion.col.cacheRead` | src | src src/client/components/supervisorCompletion.tsx:136 |
| `supervisor.completion.col.cacheWrite` | src | src src/client/components/supervisorCompletion.tsx:137 |
| `supervisor.completion.col.elapsed` | src | src src/client/components/supervisorCompletion.tsx:133 |
| `supervisor.completion.col.input` | src | src src/client/components/supervisorCompletion.tsx:134 |
| `supervisor.completion.col.model` | src | src src/client/components/supervisorCompletion.tsx:132 |
| `supervisor.completion.col.output` | src | src src/client/components/supervisorCompletion.tsx:135 |
| `supervisor.completion.col.source` | src | src src/client/components/supervisorCompletion.tsx:131 |
| `supervisor.completion.col.total` | src | src src/client/components/supervisorCompletion.tsx:138 |
| `supervisor.completion.composition` | src | src src/client/components/supervisorCompletion.tsx:161 |
| `supervisor.completion.details` | src | src src/client/components/supervisorCompletion.tsx:171 |
| `supervisor.completion.elapsed` | src | src src/client/components/supervisorCompletion.tsx:183 |
| `supervisor.completion.elapsedHint` | src | src src/client/components/supervisorCompletion.tsx:184 |
| `supervisor.completion.incomplete` | src | src src/client/components/supervisorCompletion.tsx:194 |
| `supervisor.completion.input` | src | src src/client/components/supervisorCompletion.tsx:125 |
| `supervisor.completion.mainName` | src | src src/client/components/supervisorCompletion.tsx:57 |
| `supervisor.completion.noPrice` | src | src src/client/components/supervisorCompletion.tsx:181 |
| `supervisor.completion.output` | src | src src/client/components/supervisorCompletion.tsx:126 |
| `supervisor.completion.role.main` | src | src src/client/components/supervisorCompletion.tsx:67 |
| `supervisor.completion.role.subagent` | src | src src/client/components/supervisorCompletion.tsx:67 |
| `supervisor.completion.title` | src | src src/client/components/supervisorCompletion.tsx:180 |
| `supervisor.completion.totalRow` | src | src src/client/components/supervisorCompletion.tsx:150 |
| `supervisor.completion.totalTokens` | src | src src/client/components/supervisorCompletion.tsx:185 |
| `supervisor.completion.totalTokensHint` | src | src src/client/components/supervisorCompletion.tsx:186 |
| `supervisor.completion.unavailable` | src | src src/client/components/supervisorCompletion.tsx:88 |
| `supervisor.completion.unnamed` | src | src src/client/components/supervisorCompletion.tsx:59 |
| `supervisor.dock.collapse` | src | src src/client/components/supervisorDock.tsx:750 |
| `supervisor.dock.expand` | src | src src/client/components/supervisorDock.tsx:750 |
| `supervisor.evaluator` | src | src src/client/components/supervisorDock.tsx:840 |
| `supervisor.evaluatorFallback` | src | src src/client/components/supervisorDock.tsx:844 |
| `supervisor.executor` | src | src src/client/components/supervisorDock.tsx:847 |
| `supervisor.executorBridgeWarn` | src | src src/client/components/supervisorDock.tsx:857 |
| `supervisor.goalNotResumed` | src | src src/client/components/supervisorDock.tsx:811 |
| `supervisor.hostGoalBlocked` | src | src src/client/components/supervisorDock.tsx:652 |
| `supervisor.hostGoalStopped` | src | src src/client/components/supervisorDock.tsx:656 |
| `supervisor.mirror` | src | src src/client/components/supervisorDock.tsx:821 |
| `supervisor.nextTask` | src | src src/client/components/supervisorDock.tsx:784 |
| `supervisor.pausedNote` | src | src src/client/components/supervisorDock.tsx:805 |
| `supervisor.resume` | src | src src/client/components/supervisorDock.tsx:684 |
| `supervisor.resumeFailed` | dynamic | dynamic src/client/components/supervisorControls.tsx:207,215 error.action rollback/resume/switch/breathe -> *Failed |
| `supervisor.resumeRefused` | src | src src/client/components/supervisorDock.tsx:817 |
| `supervisor.rollback` | src | src src/client/components/supervisorDock.tsx:723 |
| `supervisor.rollbackArmed` | src | src src/client/components/supervisorDock.tsx:723 |
| `supervisor.rollbackFailed` | dynamic | dynamic src/client/components/supervisorControls.tsx:207,215 error.action rollback/resume/switch/breathe -> *Failed |
| `supervisor.run` | src | src src/client/components/supervisorDock.tsx:754 |
| `supervisor.runBlocked` | src | src src/client/components/supervisorDock.tsx:796 |
| `supervisor.setupError` | src | src src/client/components/supervisorDock.tsx:800 |
| `supervisor.status.active` | dynamic | dynamic src/client/components/supervisorDock.tsx:640 + src/client/components/supervisorControls.tsx:174-183 + src/shared/redline-supervisor.ts:43 (4 statuses) |
| `supervisor.status.blocked` | dynamic | dynamic src/client/components/supervisorDock.tsx:640 + src/client/components/supervisorControls.tsx:174-183 + src/shared/redline-supervisor.ts:43 (4 statuses) |
| `supervisor.status.completed` | dynamic | dynamic src/client/components/supervisorDock.tsx:640 + src/client/components/supervisorControls.tsx:174-183 + src/shared/redline-supervisor.ts:43 (4 statuses) |
| `supervisor.status.paused` | dynamic | dynamic src/client/components/supervisorDock.tsx:640 + src/client/components/supervisorControls.tsx:174-183 + src/shared/redline-supervisor.ts:43 (4 statuses) |
| `supervisor.stopped` | src | src src/client/components/supervisorDock.tsx:640 |
| `supervisor.stopped.next` | src | src src/client/components/supervisorStop.tsx:324 |
| `supervisor.stopped.noReason` | src | src src/client/components/supervisorStop.tsx:308 |
| `supervisor.stopped.openReviewReport` | src | src src/client/components/supervisorStop.tsx:233 |
| `supervisor.stopped.review.functional` | src | src src/client/components/supervisorStop.tsx:273 |
| `supervisor.stopped.review.next` | src | src src/client/components/supervisorStop.tsx:285 |
| `supervisor.stopped.review.noFindings` | src | src src/client/components/supervisorStop.tsx:270 |
| `supervisor.stopped.review.override` | src | src src/client/components/supervisorDock.tsx:683 |
| `supervisor.stopped.review.overrideArmed` | src | src src/client/components/supervisorDock.tsx:683 |
| `supervisor.stopped.review.process` | src | src src/client/components/supervisorStop.tsx:275 |
| `supervisor.stopped.review.report` | src | src src/client/components/supervisorStop.tsx:281 |
| `supervisor.stopped.review.retry` | src | src src/client/components/supervisorDock.tsx:684 |
| `supervisor.stopped.review.retryHint` | src | src src/client/components/supervisorStop.tsx:162 |
| `supervisor.stopped.review.rollback` | src | src src/client/components/supervisorStop.tsx:205 |
| `supervisor.stopped.review.rollbackArmed` | src | src src/client/components/supervisorStop.tsx:204 |
| `supervisor.stopped.review.where` | src | src src/client/components/supervisorStop.tsx:254 |
| `supervisor.stopped.review.whereFinal` | src | src src/client/components/supervisorStop.tsx:251 |
| `supervisor.stopped.review.whereGeneric` | src | src src/client/components/supervisorStop.tsx:253 |
| `supervisor.stopped.review.why` | src | src src/client/components/supervisorStop.tsx:267 |
| `supervisor.stopped.task` | src | src src/client/components/supervisorStop.tsx:317 |
| `supervisor.stopped.task.unknown` | src | src src/client/components/supervisorStop.tsx:307 |
| `supervisor.stopped.why` | src | src src/client/components/supervisorStop.tsx:319 |
| `supervisor.subagentDisposed` | src | src src/client/components/supervisorStop.tsx:356 |
| `supervisor.subagentDisposed.count` | src | src src/client/components/supervisorStop.tsx:357 |
| `supervisor.switchApply` | src | src src/client/components/supervisorDock.tsx:920 |
| `supervisor.switchEffortDefault` | src | src src/client/components/supervisorDock.tsx:914 |
| `supervisor.switchEffortPick` | src | src src/client/components/supervisorDock.tsx:910 |
| `supervisor.switchEvaluator` | src | src src/client/components/supervisorDock.tsx:714 |
| `supervisor.switchEvaluatorPick` | src | src src/client/components/supervisorDock.tsx:895 |
| `supervisor.switchExecutor` | src | src src/client/components/supervisorDock.tsx:707 |
| `supervisor.switchFailed` | dynamic | dynamic src/client/components/supervisorControls.tsx:207,215 error.action rollback/resume/switch/breathe -> *Failed |
| `supervisor.task` | src | src src/client/components/supervisorDock.tsx:784 |
| `supervisor.tier` | src | src src/client/components/supervisorDock.tsx:771 |
| `supervisor.tier.unknown` | src | src src/client/components/supervisorDock.tsx:770 |
| `supervisor.title` | src | src src/client/components/supervisorDock.tsx:732 |
| `supervisor.turnOpenNote` | src | src src/client/components/supervisorDock.tsx:631 |
| `supervisor.visual` | src | src src/client/components/supervisorDock.tsx:862 |
| `supervisor.visual.count` | src | src src/client/components/supervisorDock.tsx:865 |
| `supervisor.visual.none` | src | src src/client/components/supervisorDock.tsx:864 |
| `supervisor.worktreeBranch` | src | src src/client/components/supervisorDock.tsx:825 |

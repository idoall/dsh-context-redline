# 需求判定表 → 测试可追溯矩阵

分支：`feat/action-card-launch`。每条行为格都要有**一条**能定位到文件的通过测试（正例），
反例/变异证据见 `mutation-evidence.md`。本文件是双视角复审的「需求视角」清单。

## M1 共享 Schema

| 格 | 测试 | 文件 |
| --- | --- | --- |
| S1 合法 details 通过 / 必填字段拒绝 | `S1 a complete card parses and keeps its plan` · `S1 每个必填字段缺失都被拒绝` | `tests/channel/redline-action-card-schema.spec.ts` |
| S2 任务行安全（空表 / 重复 id / 非法 id / 含 `\|` / 换行 / 空验收 / 未知依赖 / 未知字段） | `S2 the task table refuses duplicates, empty tables and row-breaking cells` | 同上 |
| S3 scope 合法（绝对 / `..` / 顶层通配 / 逗号） | `S3 a scope must be a safe working-directory-relative path` · `S3 the inlined absolute test never lets an absolute path through` | 同上 |
| S4 探针无 shell 语法 + taskId 必须存在 | `S4 a probe never needs a shell and must name a real task` | 同上 |
| S5 畸形 JSON 拒绝 | `S5 malformed JSON shapes are refused, never thrown` | 同上 |
| S6 payload 显式开关 | `S6 the explicit switches are required and must be booleans` | 同上 |
| S7 payload 路由校验 | `S7 routes are validated field by field` | 同上 |
| S8 状态机 | `S8 only the retry phases stay open; a launched card is terminal` | 同上 |
| S9 任务表序列化可被宿主还原 | `S9 the derived table round-trips through the Host parser` · `the probe adapters keep one tokenization for both Host calls` | 同上 |

## M2 Host Kind

| 格 | 测试 | 文件 |
| --- | --- | --- |
| H1 无服务降级 | `H1 a host without actionCards never throws and never registers` | `tests/channel/redline-action-card-host.spec.ts` |
| H2 预检绿灯 | `H2 a green pre-flight is recorded as preflight-ok and creates nothing` | 同上 |
| H3 预检红灯 | `H3 a red pre-flight is recorded as preflight-failed with the reason` | 同上 |
| H4 launch 红灯拦截 | `H4 a red pre-flight blocks the launch before any ledger or session exists` | 同上 |
| H5 launch 绿灯创建 | `H5 a green pre-flight launches one L2 session and records launched` | 同上 |
| H6 strict 只认 payload | `H6 strict comes from the click only — a card recommendation never enables it` | 同上 |
| H7 幂等防重发 | `H7 a launched card is idempotent: a second click creates no second session` | 同上 |
| H8 失败可读 | `H8 a failed start is recorded as failed with the readable reason` | 同上 |
| 非法点击拒绝 / 编辑后成对复检 / kind 契约面 | `an invalid click is refused, never guessed` · `an edited task table is re-checked as a pair before launch` · `the kind publishes exactly the two verbs, the open phases and no dismiss` | 同上 |

## M3 Client 卡片

| 格 | 测试 | 文件 |
| --- | --- | --- |
| C1 默认折叠态 | `C1 the default card shows the goal, the two counts, the two models and the three switches` | `tests/client-ui/handoff-action-card.spec.tsx` |
| C2 严格模式默认关 | `C2 strict starts OFF even when the card recommends it; the worktree hint still applies` | 同上 |
| C3 展开态 | `C3 expanding reveals the task table, the probes, the frozen fields and the advanced models` | 同上 |
| C4 模型目录与偏好记忆 | `C4 the live catalogue fills the dropdowns and a remembered pick is restored` · `C4 a remembered model that vanished falls back to "follow" and says so` · `C4 an unreadable catalogue degrades to "follow" with a readable note` | 同上 + `tests/client-logic/handoff-prefs.spec.ts` |
| C5 红灯逐条展示 | `C5 a red pre-flight is shown check by check with its reason` | 同上 |
| C6 已创建态与跳转 | `C6 a launched card disables creating and opens the created session` | 同上 |
| C7 畸形 details 兜底 | `C7 malformed details render the frame fallback instead of a blank or a crash` | 同上 |
| 提交载荷 / 拒绝原因 / 回执丢失 / dismiss | `C8 「预检并创建」 sends one explicit payload and remembers the pick` · `a refused verb keeps the host reason visible` · `a lost reply says the result is unconfirmed` · `「暂不创建」 dismisses through the frame verb` | 同上 |
| 样式表自足与加载 | `the body stylesheet is a real stylesheet with our namespace only` | 同上 |

## M4 Skill 契约

| 格 | 测试 | 文件 |
| --- | --- | --- |
| K1 篇幅与 9 条必选条款 | `the body fits the 3200-character target inside the 4200 governance budget` · `the nine mandatory clauses survive the cut`（既有断言，未改） | `tests/channel/handoff-skill.spec.ts` |
| K2 action-card 指令 | `the Action Card the skill asks for passes the DSH shape and our details schema` 的前半 | 同上 |
| K3 样本双通过 | 同一测试的后半（DSH 顶层形状 + `supervisedHandoffDetailsSchema` + 整块 `supervisedHandoffCardSchema`，含 3 条反例） | 同上 |

## 边界与职责（红线自查）

- 未修改 `src/host/fold.ts` / `timeline.ts` / `headers.ts` / `activity.ts` / `redline-diagnostics.ts` /
  `src/client/components/redlineEdit.tsx` / `supervisorDock.tsx`：`git status` 的改动集里没有它们。
- 未把 `actionCards` 写进 `src/host/index.ts` 的 `inject` 或 `package.json` 的 `dsh.client.inject`。
- 未改 `dev`、未 push、未打 tag、未安装、未改 profile、未重启 `dsh web`、未跑 `scripts/clean-lib.mjs`。
- `tests/channel/handoff-skill.spec.ts` 的改动是 **+75 行、-0 行**（只加测试与 import）。
- `scripts/css-closure.mjs` / `namespace-contract.mjs` / `i18n-orphans.mjs` 未改（无白名单）。

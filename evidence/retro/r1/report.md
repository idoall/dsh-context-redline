# R1 · 任务类型 kind 与「只碰证据」判红 —— 实现报告

任务：修 `taskAcceptanceOf` 的「一字节证据即可判绿」缺陷（只碰 evidence/ 也能通过）。
结论：改完，typecheck 绿、oxlint 0 error、loop/卡片 schema/卡片 host 三个 spec 共 148 条全绿（含 19 条新用例）。
guard-card-lint 的两条新用例需要 `pnpm run build` 之后才绿（它跑的是 `lib/` 产物，按分工没跑 build）。

## 一、最终判定表（唯一 oracle，测试期望值只来自这张表）

| 行 | 输入 / 状态 | 期望 | 观测点 |
| --- | --- | --- | --- |
| E1 | 旧卡没有 `kind` 字段；旧 `tasks.json` 没有该字段 | 解析不报错，判定按 `behavior`；卡片线上形状不凭空多出一个键 | `taskKindOf` + 卡片 schema 用例 + 台账用例 |
| E2b（全局） | 有改动，且改动**全部**落在 `evidence/` 之内（任何 kind，含 docs / refactor） | 判红：理由点名「只改了 evidence/，没有产品改动（只有证据、没有代码改动）」，并给两条修法：去改代码 / 在卡里声明 `kind:'docs'` | `taskAcceptanceOf` + 端到端审计 |
| E2b（正向控制） | 有改动，`evidence/` 之外至少一条 | 这条规则放行，继续看 E3 | 同上 |
| E2b（边界，有意） | **一处也没改**（diff 为空） | **不由这条判红**；判定权归探针与验收文件 | 显式用例 + 代码注释 |
| E3 | `kind:'docs'` 且 diff 不含 `src/**`、`tests/**` | 绿 | `taskAcceptanceOf` |
| E3 | `kind:'docs'` 且 diff 含 `src/**` 或 `tests/**` | 红：声明与事实不符；给两条改法（撤掉/挪给 behavior 任务，或把 kind 改成 behavior） | 同上 + 端到端 |
| E3（对照） | 同一份 diff，`kind:'behavior'` | 绿（红必须由声明引起，不是由 diff 引起） | 同上 |
| E4 | 卡片写了三个合法值以外的 kind | 出卡前就失败（卡片 schema + `guard-card-lint --json-card`），文案点名 behavior / refactor / docs | schema 用例 + CLI 用例 + `create.ts` 发车前拒绝 |
| E4 | 三个合法值之一 | 通过并原样保留 | schema 用例 |
| E5 | `kind` 属于卡片内容 | 进冻结哈希：改了台账里的 kind → 哈希不一致，按既有篡改规则处理 | `frozenCardOk` + 端到端 |
| E5（向后兼容） | 没有 kind 的卡 | 冻结哈希与改动前**逐字相同**（字面值硬编码在用例里） | `guardHashOf` 用例 |

### 关于「空 diff 放行」这一行（lead 已批复）

为什么空 diff 放行：这条规则挡的是「自称完成」，不是「无事发生」。空 diff 没有证据可伪造，
而既有回滚/复核语义里它还有正当用法 —— 把文件恢复成 HEAD 内容的收尾/重试任务 diff 为空，
`a DONE retry that restores the same blob` 那条既有用例把回滚残留的清账挂在它通过上。
为了字面版去改这条既有产品行为属于「修 A 带出 B」，不值。

## 二、改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| `src/shared/redline-action-card.ts` | 词表与读法唯一一份：`SUPERVISED_HANDOFF_TASK_KINDS` / `SupervisedHandoffTaskKind` / `DEFAULT_TASK_KIND` / `taskKindOf`；任务 schema 加可选 `kind`（**不设 zod default**，缺省=behavior 是读法不是写进 JSON 的键） |
| `src/host/goal-supervisor/schema.ts` | `GuardTask.kind?`（缺字段即 behavior） |
| `src/host/goal-supervisor/create.ts` | `PrepareRunInput.taskKinds`（与 `scopes` 对称的侧信道）+ 写盘前校验（任务必须存在、值必须合法）+ `taskKindSeedOf` + `guardHashOf` 只在有显式 kind 时折 `kinds`；解析器注释写明「四列表本轮不扩列，有意为之」 |
| `src/host/goal-supervisor/loop.ts` | `taskAcceptanceOf` 新增 `changed` 入参（复用 audit 已算好的改动集，SSOT）与两条判定（只碰证据 / docs 动代码）；`frozenCardOk` 把 kind 折进冻结哈希；两个 reason 文案（讲人话、给两条修法） |
| `src/host/redline-action-card.ts` | `prepareCallOf`：**只有卡里至少一条任务显式写了 kind** 才带 `taskKinds`，旧卡入参逐字不变 |
| `src/host/redline-guard-ops.ts` | `prepareInputOf` 解析 `taskKinds`（形状校验 `taskKindsOf`，与 `scopes` 同口径；非法值直接拒）；顺手把 `scopes` 的任务键正则提成一份 `TASK_KEY`（行为不变，避免第二份复制） |
| `tests/channel/goal-supervisor-loop.spec.ts` | 12 条新用例（见下） |
| `tests/channel/redline-action-card-schema.spec.ts` | 4 条新用例 |
| `tests/channel/redline-action-card-host.spec.ts` | 1 条新用例（端到端侧信道 + 旧卡逐字不变） |
| `tests/channel/guard-card-lint.spec.ts` | 2 条新用例（E4 的 CLI 出口） |

`handoff-skill.ts` 没碰（归 impl-copy），建议文案见第五节。

## 三、新增用例（19 条，全部来自判定表）

**goal-supervisor-loop.spec.ts（12 条，describe「任务类型与「证据之外的真改动」（R1）」）**

1. E2b 只写了证据的行为任务判红：理由点名「只有证据、没有代码改动」并给出怎么改
2. E2b 正向控制：证据之外改了一处代码 → 通过（规则只拦「全是证据」）
3. E2b 这条规则不按 kind 分叉：docs 卡只写证据同样判红
4. 边界（有意）：一处也没改的任务不由这条规则判红，判定权仍在探针与验收文件
5. E1 台账里没有 kind 字段 → 按 behavior 判：动了 src/ 不会被当成 docs 卡
6. E3 docs 卡只写文档与证据 → 通过
7. E3 docs 卡动了 src/ → 判红：声明与事实不符，并说清两条改法
8. E3 对照：同一份 diff 声明成 behavior → 通过（红由声明引起，不是 diff 引起）
9. E5 没有 kind 的卡：冻结哈希与这次改动前的字面值逐字相同（硬编码 073c61e9…cd1b2）
10. E5 手改台账里的 kind → 冻结哈希不一致（按既有篡改规则处理）
11. 端到端：审计一个只写了证据的任务不通过（改动集来自 audit，不另算一套 diff）
12. 端到端：声明的 kind=docs 从卡一路进台账，并由它判红（动 src/ 与声明不符）

**redline-action-card-schema.spec.ts（4 条）**：E1 旧卡不凭空补键且读成 behavior；E4 非法值被拒且点名三个值；E4 三个合法值原样保留；文本任务表不扩列（写了 kind 四列表逐字相同）。

**redline-action-card-host.spec.ts（1 条）**：没写 kind 的卡在台账里不凭空多出字段、写了 docs 的卡进台账且改变冻结哈希（走真实 `guard.prepare` → `tasks.json`）。

**guard-card-lint.spec.ts（2 条）**：kind 非法 → 出卡前拦下并点名三个值；合法 → 通过。（需 build 后绿）

## 四、变异证据（改坏实现 → 对应用例变红 → 还原变绿，全部实测）

| # | 改坏哪一处 | 哪条变红 | 还原后 |
| --- | --- | --- | --- |
| TDD 起点 | 未实现时 | 5 条红：`taskKindOf is not a function`、`Unrecognized key: "kind"` | — |
| M1 | `loop.ts`：`if (changed.length > 0 && changedOutsideEvidence.length === 0)` → `if (false && …)` | 2 红：「E2b 只写了证据的行为任务判红」「端到端：审计一个只写了证据的任务不通过」 | 2 绿 |
| M2 | `loop.ts`：`if (taskKindOf(task) === 'docs')` → `if (false && …)` | 1 红：「E3 docs 卡动了 src/ → 判红」 | 1 绿 |
| M3 | `loop.ts`：`frozenCardOk` 去掉 `kinds: taskKindSeedOf(state.tasks)` | 1 红：「E5 手改台账里的 kind → 冻结哈希不一致」 | 1 绿 |
| M4 | `shared`：`taskKindOf` 缺字段默认成 `docs` | 1 红：「E1 台账里没有 kind 字段 → 按 behavior 判」 | 1 绿 |
| M5 | `create.ts`：`guardHashOf` 不再折 `kinds` | 1 红：「E5 没有 kind 的卡：冻结哈希与改动前逐字相同」 | 1 绿 |
| M6 | `loop.ts`：audit 把 `changed: changedInScope` 传成 `changed: []`（SSOT 断线） | 2 红：两条端到端用例 | 2 绿 |
| M7 | `redline-action-card.ts`：旧卡也硬发 `kind:'behavior'` | 1 红：host spec「没写 kind 的卡在台账里不凭空多出字段」 | 1 绿 |
| M8 | `shared`：E4 错误文案改成一句「kind 写错了」 | 1 红：「E4 非法值被拒绝，错误文案点名三个允许值」 | 1 绿 |

顺带发现一条**假变异**：把 `...(some(...))` 改成 `...(true || some(...))` 时用例不会变红，因为空 map 等于不出键、行为真没变；
所以 M7 用的是「硬塞缺省值」的变异，才是能观测到的错。

## 五、接力给父会话的文案

### 5.1 `docs/27`「还开着的洞」一行（原文）

> 空 diff 不判红（R1，有意）：这条规则挡的是「声称做完了」而不是「没做事」——空 diff 没有证据可伪造，而且把文件恢复成 HEAD 内容的收尾/重试任务 diff 必然为空，回滚残留的清账要靠它通过。

### 5.2 交接技能字段说明（建议插到任务表四列说明之后，`carryIn` 说明之前；`handoff-skill.ts` 归 impl-copy，我没碰）

```
- `kind`（可选，三选一）：`behavior` 改行为、`refactor` 只重构不改行为、`docs` 只写文档与证据；不写按 `behavior` 判。
- 声明 `docs` / `refactor` 不是放行条：任何任务都要在 `evidence/` 之外至少落一处真改动；`docs` 卡动了 `src/`、`tests/` 会被判红（声明与事实不符）。
```

### 5.3 与 R2 的衔接

R1 已把「refactor 也要有非证据改动」做进全局 E2b，R2 那条可以删；R2 只剩「必须有探针 + 禁改 tests」。

## 六、未解决 / 还开着的洞

1. **行为任务只改 `docs/` 仍能通过**：E2b 只认「`evidence/` 之外」，`docs/x.md` 落在外面，而 behavior 卡不看 `src/`。要收紧需要判定表新增一行（例如 behavior/refactor 也要求至少一条 `src/` 或 `tests/` 之外的正式产物），我没有自己加。
2. **`refactor` 没有独立行**：目前它等同于 behavior（只受全局 E2b 约束，不受「禁改 src」约束 —— 那条只对 `docs`）。表里没有行，我没有发明。
3. **`guard-card-lint` 两条新用例需 build**：按分工没跑 `pnpm run build`；父会话串行 gate 里 build 在测试之前，会把它跑绿。
4. `taskKinds` 侧信道是传输通道，**不进**给用户看的卡字段说明（按 lead 要求）。

## 七、双视角审查

**视角一（对着需求）**：E1–E5 逐行落成用例，E2b 已按 lead 的批复从 behavior 专用升为全局，E3 保留，E4 两个出口（schema + CLI）都在，E5 有「字面值不变」与「手改即红」两侧。空 diff 的行按 lead 的批复实现为放行，并写了显式用例。

**视角二（对着实现：哪些是需求没要求、但代码做了的）**

- `create.ts` 在写盘前拒绝「`taskKinds` 点名了任务表里没有的任务」与「非法枚举值」。需求只要求 E4 在卡片 schema / CLI 拦，但侧信道是新的入参面，静默丢掉一条拼错的声明会让那条任务静默退回 behavior —— 所以按 fail-closed 处理。
- `taskKindOf` 对读不懂的台账值（手改过的 `chore`）按 `behavior` 处理：那是更严的一侧，且冻结哈希一定会先抓到它，不在读法里发明第四个状态。
- `redline-guard-ops.ts` 把 `scopesOf` 里的任务键正则提成 `TASK_KEY` 给两个侧信道共用（行为不变，避免第二份复制）。
- 除以上，没有改任务清单之外的文件；没有碰 `handoff-skill.ts`、profile 配置、git 历史。

## 八、验证记录

```
pnpm typecheck                                              → exit 0
oxlint <我改的 5 个源文件>                                   → 0 warnings / 0 errors
./node_modules/.bin/vitest run tests/channel/goal-supervisor-loop.spec.ts \
  tests/channel/redline-action-card-schema.spec.ts \
  tests/channel/redline-action-card-host.spec.ts            → 3 files, 148 tests passed
./node_modules/.bin/vitest run tests/channel/guard-card-lint.spec.ts  → 需 build 后才绿（2 条新用例）
```
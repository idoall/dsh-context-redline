# review-3：fix-code3 两条的定向复评（只读）

范围：只核 `S1`（noRealChangeReason 按 kind 分叉）与 `S2`（冻结卡不一致改成运行级失败 + 导航按条给下一步）。不看其他改动，不重跑全量。
方法：判定路径逐行读，用例逐条读；未改文件、没跑测试。交叉核对了一点：`lib/index.js` 已经是修后产物（里面有 `runStopped` 与 docs 分支），说明 build 在修之后跑过，产物与源码一致。

## 一、S1：分叉只改文案，判定没动；非 docs 文案逐字不变

**结论：是。判定一行未动，非 docs 那句话有字节级用例钉着。**

- 判定没动：调用点还是 `loop.ts:1765-1773`，触发条件一字未改（`changed.length > 0 && changedOutsideEvidence.length === 0`），返回值仍是 `missing: []`、不带 `runStopped`。
- 唯一变化是 `noRealChangeReason` 多了第二个入参并按 `taskKindOf(task)` 分支（`loop.ts:1555-1566`）；非 docs 分支（`:1563-1565`）的字面量与拼接顺序和改前完全一致，只是把前两段抽成了 `head`。
- **不是靠肉眼**：用例 `tests/channel/goal-supervisor-loop.spec.ts:2148-2156` 用 `assert.equal` 钉住非 docs 的**整句**逐字值（连 `TASK_KIND_LABELS.docs` 展开后的括号文案都在里面）。这是字节级锚，下一次改动想悄悄改字会直接红。
- 缺 kind 的老台账走同一条非 docs 分支：`:2167-2172` 断言「缺 kind == 显式 behavior」逐字同句，`:2171` 另外钉住通过句 `确定性检查全部通过` 不变。
- docs 分支只换了话：`:2158-2165` 断言不再出现「声明成」（`doesNotMatch`）、`missing` 仍是 `[]`；`:2137-2141` 保留「判定不按 kind 分叉」的反向证明（docs 卡只写证据照样判红）。

## 二、S2：runStopped 是新增的一位可选台账字段；旧台账读成否；其余落盘字节不变

**结论：是。只在为真时写、只在为真时读，旧台账与所有非运行级打回的字节都没变。**

| 事实 | 位置 | 核对结果 |
| --- | --- | --- |
| 判定结果上的类型 | `loop.ts:1530` `readonly runStopped?: true` | 可选，不参与 `passed` |
| 落盘 | `loop.ts:2200-2207` | 只有 `acceptance.runStopped === true` 才 `...(spread)` 出这一位，否则对象还是原来那 4 个键、同样顺序 |
| 通过路径 | `loop.ts:2144` | `{passed:true, reason, missing:[], at}`，没加东西 |
| 台账字段 | `schema.ts:200-212`，`:210 readonly runStopped?: true` | 挂在 `lastAcceptance` 里，老台账没有这一位；没有动 `GUARD_SCHEMA_VERSION` |
| 读法 | `anchor.ts:214 if (last.runStopped === true)` | 缺字段是 `undefined`，不等于 `true` → 走原分支（否） |
| 事件流 | `loop.ts:2189-2192` | `acceptance.rejected` 仍只写 reason/missing，没加字段，旧读者不受影响 |
| 写入点数量 | `grep 'lastAcceptance:'` = 2 处（`:2144` 与 `:2200`） | 没有第三个写者会漏掉这一位 |

- **旧台账逐字不变**：单条打回且没有这一位时，导航仍用 `retryStepOf(undefined)` / `reasonStepOf(undefined)`，返回的就是 `RETRY_STEP` / `REASON_STEP`（`anchor.ts:131-132` 对比 `:142-152`），两串与改前逐字相同。
- **一个需要知道的历史边界**：本次修复之前记下的那一次冻结卡打回，台账里的 `missing` 还是 `[hash]`（历史记录不追溯）。下一次审计会把它重写成新形态，所以最多在修复后的第一轮导航里还看得到一次旧句子。这符合「旧台账字节不变」，不是漏。
- 落盘用例：`goal-supervisor-loop.spec.ts:1908-1921` 断言 `missing` 为 `[]`、理由里不含那串哈希、含「冻结卡被改动，本次运行已停」，并 `assert.equal(last?.runStopped, true)`；`:1921` 同时确认只记 1 次 attempt（不发明失败计数）。

## 三、混合批次：两条各拿自己那句（上一轮被打偏的那条）

**结论：是，改成按每一条自己的 `lastAcceptance` 决定。**

- 代码：`anchor.ts:210-221` 的循环里，每一条 `last` 独立判断 —— `runStopped` → 运行级那句（`:214-218`，`continue`，不印缺失行）；`missing.length > 0` → 「差这一项」+ `retryStepOf(id)`（`:219-220`）；否则 → `reasonStepOf(id)`。`scoped = rejected.length > 1`（`:210`）现在只决定「要不要在句子里点名任务」，不再决定「用哪句」——上一轮的错误正是「整批一个 hasMissing」。
- 用例：`S2b2`（`tests/channel/goal-supervisor-anchor.spec.ts:327-338`）用真判定造「T1 真缺证据 + T2 docs 越界」，断言 T1 是「只补上面 T1 那条『差这一项』」、T2 那句 `doesNotMatch(/只补/)`；`S2b`（`:313-326`）覆盖两条都没有 missing 的情形，并断言「下一步」在整段里恰好出现 **2 次**（不是整批一句）。
- 两块小瑕疵（不影响判定，未升级）：
  1. `差这一项：…` 这一行本身不带任务 id，靠紧邻的「没过（Tx）」与「下一步（Tx）」定界；一条批里有两条 missing 时读者要回头看上一行。
  2. 运行级那句 `RUN_STOPPED_STEP`（`anchor.ts:139`）不带 id —— 它说的是发车人不是子会话，不带 id 反而合理。

## 四、反例保住：真缺证据仍旧「差这一项 / 只补」

**结论：保住了，而且是逐字那种保住。**

- 代码：`anchor.ts:219` 仍先印 `差这一项：${missing.join('、')}`，`:220` 才选 `retryStepOf`；运行级分支在 `:214-218` 就 `continue` 了，所以**只有**运行级失败才跳过缺失行，真缺失一行不少。
- 单条打回时 `retryStepOf(undefined)` 返回 `RETRY_STEP`（`anchor.ts:131`），与改前那句逐字相同。
- 用例：`S2c`（`anchor.spec.ts:339-347`）断言「差这一项：evidence/t1/report.json」+「下一步：让子会话只补上面『差这一项』」，并反向断言 `doesNotMatch(/冻结卡|本次运行已停/)`——真缺失不许被说成运行级失败。
- 同一份保护还挂在 `W3a/W3b`（`anchor.spec.ts:210/220`）：只写证据与 docs 越界那两条仍不许出现「差这一项 / 只补」。

## 残留：1 条 P3 + 2 条 nit

### [P3] `loop.ts:1699` + `anchor.ts:139` —「本次运行已停」是话，不是事实

- 文案两处：「冻结卡被改动，本次运行已停」（`loop.ts:1699`）、「本次运行已停，这条不交给子会话去补」（`anchor.ts:139`）。
- 代码：全仓 `runStopped` 只有 4 处（定义 `loop.ts:1530`、返回 `:1704`、落盘 `:2205`、导航 `anchor.ts:214`），没有任何一处把它变成 `state.status` 或 `task.status` 的变化。打回仍走 `:2193-2211` 的普通落盘（任务保持 `IN_PROGRESS`），只有连续 3 次 diff/探针哈希都不变才由 stall fuse（`:2212`）真的把运行 block。
- 后果：子会话若继续改文件，streak 每轮归零，运行会「已停」地一直审计下去；读这条导航的人或模型会以为事情已经停住，不再处理。字段名 `runStopped` 也在暗示一个没人执行的状态。
- 一句话修法（二选一，都很小）：① 让代码成真 —— 这一位出现时直接 `blockTask`/置 paused，导航再写「已停」；② 让话成真 —— 改成「这条任务靠改代码过不去，等发车人把卡改回去后重新发车」，只断言这条任务，不断言整个运行的状态。

### [nit] `loop.ts:1561` — docs 分支的第二条改法不可执行

「或者把这条改动移出本任务（别拿证据冒充产出）」：改动属于工作区，不归属任务，子会话没有「把改动移出任务」这个动作。建议改成可执行的一句：「或删掉这份只当证据的改动，把产出写成 `docs/` 下的 `.md`」。

### [nit] `anchor.ts:219` —「差这一项」行不带任务 id

多任务批次里靠上下文定界。可选，不算缺陷。

## 还能不能合

**能合：S1、S2 都真的关上了（判定未动、旧台账字节不变、混合批次各说各的、真缺失的反例逐字保住）；唯一的 P3 是「本次运行已停」这句话没有代码兜底，建议合前顺手改一句，不改也不影响这两条本身的正确性。**

# review-6：最后一轮确认（只读）

范围：只核 review-5 遗留的那 1 条 P3，以及为修 review-5 两条 nit 带来的两处改动（S1d 参数化、`humanOnlyStepOf`）和它们的副作用。不做全量重评；没跑 build / 测试 / pack，gate 采信父会话（build、verify、全量 vitest、pack 全 0：2569 + 3903 条）。未改任何文件（本报告除外）。

## 一、三问结论

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| 1. S1d 新增的两条写法是否只由 `entry !== 'evidence'` 那一支挡住 | **是** | `normalizeScopePath` 把 `./evidence/` 折成 `evidence`（`shared/redline-scope.ts:32-42`），`evidence` 不以 `evidence/` 开头，只有 `loop.ts:1577` 前半个条件能挡；生产可达（`isSafeScopePath('evidence')` 通过、`matchesGlob('evidence/t1/report.md','evidence')` 覆盖、`guard-card-lint.spec.ts:603/701/1153` 真有 `scope:['evidence/']` 的卡）；全仓没有第二条用例的 scope 折完是裸 `evidence` |
| 2. 单条文案与改前逐字一致？多条各自点名？ | **多条：是。单条：不是逐字一致** | 多条靠 `scoped = rejected.length > 1` → `下一步（T1）：…`，各自点名、不再重复（`anchor.ts:215-227`）；但单条收尾变了：`处理完重新发车。` → `处理完再继续。`（`anchor.ts:144`），`anchor.spec.ts:292` 已同步钉新句 |
| 3. 有没有新的 P0–P3 | **1 条新 P3** | 多条的 `下一步（T1）` 前缀没有任何断言守：把 `scoped ? task.id : undefined` 改回 `undefined`，两个 spec 仍全绿（单条 S2a 只管单条）；空 `taskId` 分支本身无误用 |

## 二、逐条核对

### 1) S1d 的两条新写法确实只由 `entry !== 'evidence'` 挡住

代码路径（`tests/channel/goal-supervisor-loop.spec.ts:2174-2187` → `loop.ts:1575-1581`）：

- `'evidence'`：`normalizeScopePath('evidence')` = `'evidence'`；`!== 'evidence'` 为假 → 被过滤；`'evidence'.startsWith('evidence/')` 也为假，所以**只有前半个条件挡得住**。
- `'./evidence/'`：按 `split('/')` 丢空段与 `.` 段（`redline-scope.ts:35`）= `['evidence']` → `'evidence'`，同上。
- 对照的三种写法折完都带 `evidence/` 前缀（`evidence/t1/`、`./evidence/t1/` → `evidence/t1`；`evidence/**` 原样），只由后半个条件挡。三种与两种对得上，没有一条落空。

**这两条不是人造输入**：`'evidence'` 是卡片 schema 允许的写域（`isSafeScopePath` 通过、`isBroadScopePath` 不拦），`matchesGlob('evidence/t1/report.md', 'evidence')` 为真（`redline-scope.ts:126-130` 的目录分支），所以真卡写 `scope:['evidence']` 时改动在 scope 内、会走到 `noRealChangeReason`。`guard-card-lint.spec.ts` 里已经有 `scope:['evidence/']` 的卡，说明这种写法在仓库里确实会出现。

**「恰好这两条变红」复核**：测试里 `taskAcceptanceOf` 的调用点只有 `goal-supervisor-loop.spec.ts`（`:2113`、`:2407`）与 `goal-supervisor-anchor.spec.ts`（`:189`、`:270`、`:304`）；只有 S1d 这两条的新 scope 折完是裸 `evidence`，S1a 默认卡是 `evidence/**`、反例是 `evidence/t1/`，anchor 的默认 scope 是 `src/host/goal-supervisor`。所以改成只认 `evidence/**` 时不会牵连别处，与父会话实测的 125 绿 / 2 红一致。

**独立性没有被参数化削掉**：每条 `test` 各调一次 `decide()`，每次新 `mkdtemp` + 新 `task`/`state`（`:2078-2112`），测试名带写法，五条之间没有共享可变状态，失败也点名是哪一种写法。五种写法各自还能被不同的变异打红，矩阵如下：

| 写法 | 折完 | 删掉 `entry !== 'evidence' &&` | 删掉 `startsWith('evidence/')` | 去掉 `normalizeScopePath` |
| --- | --- | --- | --- | --- |
| `evidence/t1/` | `evidence/t1` | 仍绿 | **红** | 仍绿 |
| `./evidence/t1/` | `evidence/t1` | 仍绿 | **红** | **红** |
| `evidence/**` | `evidence/**` | 仍绿 | **红** | 仍绿 |
| `evidence` | `evidence` | **红** | 仍绿 | 仍绿 |
| `./evidence/` | `evidence` | **红** | 仍绿 | **红** |

表里只有「删掉前半个条件」这一手能打红 `evidence` 与 `./evidence/` 两行（另三行仍绿）——正是父会话实测的那两条。`./` 两个写法还额外守住「normalize 被拿掉」这一手。

### 2) 单条文案：结构没变，但收尾四个字换成了三个字；多条已各自点名

- 现文（`anchor.ts:144`）：「下一步：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），**处理完再继续。**」
- 改前（review-5 第 26 行引用、`fix-code/report.md:550` 留档）：「…，**处理完重新发车。**」
- 所以「单条文案与改前逐字一致」这句话**不成立**：收尾四个字「重新发车」换成了三个字「再继续」。这不是回归——review-5 §二.2 的 nit 就说「探针文件补回来就够、不必重新发车」，改成「再继续」正好对三类都成立（卡被改动那类，紧邻的「没过」行自己写着「改回冻结时的内容后重新发车」）。只是父会话的措辞把这次有意的改动说成了零改动。
- 钉句已同步：`anchor.spec.ts:292` 断言的就是「…处理完再继续。」，全仓再无「处理完重新发车」的代码或文档引用（grep 只命中 review/fix 的历史报告）。
- 多条：`scoped = rejected.length > 1`，两条都为 `humanOnly` 时输出「下一步（T1）：…」「下一步（T2）：…」，不再出现两行完全相同的句子；`continue` 仍跳过「差这一项」，与改前一致。

## 三、本轮引入的新缺陷：1 条 P3

### [P3] 多条 `humanOnly` 打回的「下一步（T1）」前缀没有任何断言守

- 事实：本轮新增的行为是「多条打回时这句也带任务前缀」（`anchor.ts:215`、`:221`），但两个 spec 里没有任何用例让一批出现两条 `humanOnly`。`grep humanOnly tests` 只有四处：`anchor.spec.ts:249` 的装配辅助、loop spec 的 `:1920`/`:2429`/`:2489`，全是单条。
- 后果：把 `humanOnlyStepOf(scoped ? task.id : undefined)` 改回 `humanOnlyStepOf()`，S2a（单条）照样绿，S2b/S2b2 用的是非 humanOnly 的 `retryStepOf`/`reasonStepOf`，也照样绿 —— 这个前缀是纯粹的装饰守卫，正是 review-5 给 S1d 定级时用的那把尺子。
- 真实可达：并行两条在途，卡被手改（两条都 `frozenCardOk` 为假）或两个 `probes/<任务>.json` 被删，一批就是两条 `humanOnly`；review-5 记的那条 nit 说的就是这个场景。
- 最小修法：在 `anchor.spec.ts` 加一条用例，用两条都带 `humanOnly: true` 的 `lastAcceptance` 渲染，断言 `^下一步（T1）：` 与 `^下一步（T2）：` 各一行、且 `text.match(/下一步/g).length === 2`（两句不全等）。不要只断言 `下一步（T1）`，那样「只给第一条加前缀」的半吊子实现也能过。
- 定级理由：它不产生错误输出、不丢数据，所以不是 P0–P2；但按仓库「断言必须能被变异打红」这条，它是本轮新增行为里唯一没有守卫的一处，与 S1d 的定级同一把尺子 → P3。

**空 `taskId` 分支没有被误用**：`humanOnlyStepOf` 是模块私有，唯一调用点就是 `anchor.ts:221`；`scoped` 只在 `rejected.length > 1` 时为真，`task.id` 恒为字符串。`scoped` 为真而 `task.id` 为空串只可能来自手改台账，而那种台账在紧邻的「没过（）」行就先坏了，不是这条新引入的面。

## 四、其它核过、未计入的副作用（结论：无）

1. `humanOnly` 的装配点仍只有 `loop.ts:1538/1697/1712/1729/2230`、`schema.ts:205`、`anchor.ts:219/221`，本轮没有新增写入点；老台账读成 `undefined`、落盘字节不变的结论不受影响（本轮没动 store 与落盘）。
2. 导航输出顺序、`continue` 语义、三段文案的相对位置都没变；单条路径的「下一步」仍以「下一步：」开头，S2a 的 `^…$` 仍能钉住。
3. 文档里没有引用这句通用文案（`docs/27:23` 只引「等发车人处理」），所以尾巴改动不需要再改文档。
4. S1d 新增两条没有让别的用例变脆：断言用 `endsWith` 只钉 hint 尾巴，`evidence` 两个新写法过滤后都只剩 `src/**`，与既有三条互不覆盖。

## 五、收敛判断

review-5 遗留的 1 条 P3（`entry !== 'evidence'` 无守卫）**已关上**：两条新写法只由那一支挡住，变异会把它们打红，独立性也保住了。改写单条文案带来的尾巴变化是有意的（review-5 §二.2 的 nit），测试已同步，不算新缺陷；但父会话「逐字一致」的表述与事实不符（只差收尾那一处，记 nit，不计 P）。本轮唯一新开的口子是「多条 `humanOnly` 的任务前缀没有断言」，P3。

**还剩 1 条 P0–P3（0 条 P0、0 条 P1、0 条 P2、1 条 P3：多条 humanOnly 打回的「下一步（T1）」前缀没有断言守）。**

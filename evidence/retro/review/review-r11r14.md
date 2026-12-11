# R11 / R14-A 只读评审（review-r11r14）

范围：`git status` 里的 3 处改动（`src/host/goal-supervisor/loop.ts`、`tests/channel/goal-supervisor-loop.spec.ts` 的 F5 夹具、新增 `tests/channel/goal-supervisor-r11-r14.spec.ts`）＋ 作者报告 `evidence/retro/r11-r14/report.md`。
固定点：`17f0606`（= 工作区基线 `2964b7a` 的合并提交）。方法：读完整 diff 与新增文件全文，再跳出 diff 读 `auditTask` 全控制流，并把 diff 里调用的既有实现（`create.ts` 的 `guardHashOf/probeSeedOf/taskKindSeedOf`、`scope.ts` 的 `decideAutoTestScope/applyAutoTestScope`、`anchor.ts` 的证据指针读取器）挖出来逐行核对；对正则与「非空」判定用等价的 node 脚本跑了字节级夹具（只读，未写仓库、未跑测试）。

## Spec

### [P1] src/host/goal-supervisor/anchor.ts:80 — `.js` 只从「审计」里拿掉，**导航仍在教子会话写一个叫 `Node.js` 的文件**

- 证据（三处原文）：
  - `loop.ts:1423` 白名单确实没有 `js`：`const ACCEPTANCE_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['md','json','txt','ts','tsx','mjs','yaml','yml','csv','png',])`
  - `anchor.ts:80` 另有一套裸文件名判据，**接受 `.js`**：`const ROOT_FILE_TOKEN = /^[\w.@%+-]+\.[A-Za-z][A-Za-z0-9]{1,7}$/u`（`Node.js` → `Node` + `.` + `j` + `s`，整串命中）
  - `anchor.ts:116-128` 用它渲染证据指引：`const files = evidenceRootFilesOf(task)` → `仓库根目录${files.length === 0 ? '' : `（${files.join('、')}）`}`
- 触发状态与后果：卡的验收里写「用 Node.js 实现导出」（就是 B4 自己举的例子）→ 每次导航都印出「把验收点名的文件写到 **仓库根目录（Node.js）**」。子会话照做就在仓库根造出一个 `Node.js`，它通常不在任务 scope 里 → 打回「有 1 个改动不在本任务 scope 内」；不照做又与这句指引矛盾。作者报告 §八 的结论「`Node.js` / `Vue.js` / `Next.js` / `Three.js` 不会再被当成要产出的文件」在当前代码上不成立：它只对审计半边成立，导航半边照旧。新增 spec 的 B4（`goal-supervisor-r11-r14.spec.ts:267-280`）只断言了 `acceptancePathsOf` 与 `auditTask`，从没渲染过导航，所以这条永远绿。
- 建议方向：`evidenceRootFilesOf` 与审计共用同一张白名单（最省事的写法是让它直接调 `acceptancePathsOf` 的裸文件名分支，`ROOT_FILE_TOKEN` 整个删掉；`anchor.ts:85-87` 那段「为什么单独一个读者：`acceptancePathsOf` 只认带 `/` 的路径」的注释也随之一并作废）。若 R13 已按 lead 的决定排期，本轮至少要改掉报告 §八 那句结论，并给 B4 补一条 `renderNavigation` 断言。

（R14-A 的闸门对「本轮无法判定」这一条是成立的；它越权改掉的另一个结论——判红的一轮仍能拿到 `scope.auto_approved`——属失败语义/残态，条目挂在 Contract-Composition，见 `loop.ts:2187-2230`，此处不重复计数。）

Spec 轴已核对无问题的部分：R11-a 的带目录正则与改前逐字相同（`ACCEPTANCE_DIRECTORY_PATH` 与 `git show HEAD` 里那条逐字一致）；R11-b 的「至少一个非空白字符」对空白、CRLF、BOM、0 字节、全角空格、NBSP 都按预期判红（见问题直答 B）；R14-A 的 `FROZEN_CARD_CHANGED_REASON`（`loop.ts:1698`）与被删掉的原字面值（`git show HEAD:...loop.ts` 第 1724 行）逐字相同，`missing: []`、`humanOnly: true` 也一致；F3 的老台账分支沿用 `frozenCardOk` 的 `state.taskTable === undefined → true`（`loop.ts:1498`）。

## Standards

### [P3] docs/27-rule-enforcement-table.md:40 — 规则表仍把 R11 已经关掉的两条洞写成「仍开着」

- 证据：`docs/27-rule-enforcement-table.md:40` 原文 —— 「1. **验收只认「带目录 + 带扩展名」的路径 token**：一句话里写成 report.md 就不查。仍开着。」；`:41` 原文 —— 「2. **size > 0 就算非空**：一行空格或一句占位话都能过关。仍开着。」
- 触发状态与后果：`docs/27` 是「哪条规则由哪道门守住」的活表，不是历史文档；下一个读它的人会以为 `report.md` 仍不被查、`size > 0` 仍是现行口径，正好把这次收紧改回去。作者报告 §五.7 已记账「需要跟着改」（不在其清单内），所以这是**已知未做**，不是新发现。
- 建议方向：两条一起改口径（第 1 条改成「裸文件名按白名单扩展名查」并指向 `loop.ts:1423`；第 2 条整条删掉），一句话即可。

### 双份真相源（已在 Spec 的 P1 里报，不重复计数）

`ACCEPTANCE_FILE_EXTENSIONS`（`loop.ts:1423`）与 `ROOT_FILE_TOKEN`（`anchor.ts:80`）回答的是同一个问题「哪个裸 token 算文件」，两处各写一套、且**不是包含关系**（`.js/.py/.html/.vue` 只有后者认）。这正是仓库反漂移协议第 3 条（SSOT）要禁的形状。

Standards 轴其余：长函数（`auditTask` 已 400+ 行）与中文注释密度属既有风格，不计级，见 Notes。

## Contract-Composition

### [P1] src/host/goal-supervisor/loop.ts:2187 — 「卡被改时不再走 `scope.auto_approved`」是**假的**：判红那一轮仍会改 scope、写审批文件、记事件

- 证据（三段原文，缺一段都不成立）：
  - `loop.ts:2067` 本轮没跑的探针会**回退到台账上一次的结论**：`results[probe.id] = outcomes[probe.id]?.result ?? prior ?? 'unknown'`
  - `loop.ts:2123-2128` 冒烟同理保留上一次结论：`} else if (Object.hasOwn(task.probeResults, 'smoke')) { probeResults.smoke = task.probeResults.smoke }`
  - `loop.ts:2187-2189` 自动扩写域的入口只问 `acceptance.passed`、`outsideScope`、`enforcement`，**不问 `humanOnly`、也不问 `preProbeRejection`**：`if (!acceptance.passed && acceptance.outsideScope.length > 0 && state.enforcement === 'enforce') {` … `const probesAllPass = probes.every(probe => !probe.enabled || results[probe.id] === 'pass')`
  - 而闸门返回的打回把**真实的越界集合**原样带了出来：`loop.ts:1808` `return { passed: false, reason: preProbe.reason, missing: [], humanOnly: true, outsideScope }`
- 触发状态与后果：同一任务上一轮探针已全绿、但被别的理由打回（`probeResults` 里已是 `pass`）→ 发车人改了卡（或 `probes/<任务>.json`、或文件形状坏）→ 子会话这一轮又碰了 `tests/` 下的既有单测 → 闸门判「冻结卡被改动、只能由发车人处理」，但 `probesAllPass` 由**台账里的旧结论**凑成 `true`，`decideAutoTestScope`（`scope.ts:566-609`，第一道判据就是 `if (!input.probesAllPass) return { ok: false }`）于是放行：`writeAutoTestScopeAudit` 写出 `requests/scope-auto-*.json`、`applyAutoTestScope` 把路径并进 `task.scope`、`autoScopeApprovedCount` 加一、事件流多一条 `scope.auto_approved`（`loop.ts:2201-2210`）。也就是说：**一条被判定为「本轮无法判定、只能由发车人处理」的轮次，仍然单方面改了运行台账里唯一的真相源（写域）**。作者报告 §五.5 的解释「它的前置条件 `probesAllPass` 读的是本轮跑出来的结论，而本轮没跑」正好被 `loop.ts:2067` 的 `?? prior` 否掉。
- 建议方向：把闸门当成前置条件写在 G2 入口上——`if (preProbeRejection === undefined && !acceptance.passed && …)`（或加 `acceptance.humanOnly !== true`）。两处任一即可，别改 `decideAutoTestScope` 自己的判据。补一条用例：先让探针绿一轮（被别的理由打回），再改卡 + 越界碰一个既有单测，断言 `events` 里没有 `scope.auto_approved`、`task.scope` 未变。

### [P2] src/host/goal-supervisor/loop.ts:1460 — 「至少一个非空白字符」对**非 UTF-8 字节**恒为真：UTF-16LE 只装空格的证据文件判绿

- 证据：`loop.ts:1473` `if (/\S/u.test(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }))) return true`；`TextDecoder` 默认不 fatal，非法字节解成 `U+FFFD`，而 `U+FFFD` 命中 `\S`（`/\S/u.test('\ufffd') === true`）。
- 触发状态与后果：证据文件存成 UTF-16LE（`FF FE` + 全空格）或任意二进制 → 第一个块就命中 `\S` → 判「非空」→ 一张只装了空格的证据照样让任务过。实测：`utf16le spaces` → true、`utf16le bom + spaces` → true、`all zeros 1KiB` → true；而同一条规则对 `U+3000`、`NBSP`、CRLF、BOM 的处理都是正确的（实测 false）。注意作者注释（`loop.ts:1456-1458`）只解释了「块边界上的半个字符」，没覆盖「整份文件不是 UTF-8」这一类，所以注释读起来像已经处理完了。
- 建议方向：或（a）承认边界并在注释与 `docs/17` 里写明「证据必须 UTF-8」，或（b）先看 BOM：`EF BB BF`/`FF FE`/`FE FF` 分别按 utf-8/utf-16le/utf-16be 解码再判 `\S`。一行 BOM 判断即可覆盖真实出现过的场景，不要为此引入依赖。

### [P2] src/host/goal-supervisor/loop.ts:1842 — 裸文件名判红**没有可以点掉的操作**：文件不在任务写域里时，写它越界、不写缺文件

- 证据：`loop.ts:1811` 越界判定排在证据判定之前（`if (outsideScope.length > 0) { … return … }`），`loop.ts:1842-1857` 才查文件（`for (const declared of acceptancePathsOf(item))` … `missingFiles.push(declared)`）。
- 触发状态与后果：卡里写「T1 落盘 产出 report.md | 允许改 src/**」——这是完全正常的卡片形状。不写 → 打回「验收项对应的证据文件缺失或为空」；写了 → 先被 `outsideScope` 抓成越界（`report.md` 不在 `src/**`）→ 打回「有 1 个改动不在本任务 scope 内」。两条都不可点掉，只会烧到 `ATTEMPT_LIMIT`。**作者自己的夹具已经踩到了这件事**：`goal-supervisor-r11-r14.spec.ts:175-177` 为了让 T2 的绿路径成立，不得不把 `report.md` 手工加进 scope，注释原文是「仓库根目录里的 `report.md` 也是这次任务的写域：不然它会先按「越界改动」判红，测不到「裸文件名被认作产出」这一条」。夹具绕过去了，产品没有。另外 `anchor.ts:116-128` 指的还是「仓库根目录」，与运行目录（`runRoot`，`loop.ts:1845` 的第一候选）不是同一个地方，而写进运行目录反而不算 git 改动、不会越界——两条候选的后果不同，导航只说了会越界的那条。
- 建议方向：发车预检（`prepareGuardRun`）阶段就把「验收点名的文件路径」并进该任务 scope（与 `evidence/`、docs 豁免同源），或者在越界判定里把「验收点名的证据路径」当作已授权写域。前者的好处是卡在创建时就自洽，符合「红灯必须可点掉」。

### [P3] src/host/goal-supervisor/loop.ts:1845 — 绝对路径分支是死分支

- 证据：`const candidates = declared.startsWith('/') ? [declared] : [join(runRoot, declared), join(cwd, declared)]`；而 `acceptancePathsOf` 两条正则都以 `[\w.@%+-]` 开头（`loop.ts:1428`、`:1431`），**永远不可能**返回以 `/` 开头的串。
- 触发状态与后果：不会触发，只是让下一个读代码的人以为「验收可以声明绝对路径」——它不能。
- 建议方向：删掉三元里的绝对路径分支（顺带让 `startsWith('/')` 不再进代码搜索）。

### [P3] tests/channel/goal-supervisor-r11-r14.spec.ts:101 — 「没留下探针证据」的两条断言可以空转

- 证据：`eventsOf`（`:101-108`）在 `readFile` 失败时 `catch { return [] }`，所以 `:353` `assert.equal((await eventsOf(store)).some(event => event.type === 'probe.run'), false)` 在事件文件路径错、写失败、读不动时**恒为真**；`:354-356` 的证据目录断言同样被 `existsSync` 短路。
- 触发状态与后果：一旦 `store.eventsPath` 或证据目录的落点改了名，F1 这两条会安静地继续绿，只剩哨兵在兜底；「不许写 probe.run 事件」这一条名义上守着、实际守不住。
- 建议方向：先断言事件文件存在且至少有一条 `acceptance.rejected`（用 F2 的 `some(...) === true` 反过来证伪 `[]` 不是默认值），再断言没有 `probe.run`。

### 其余 6 类逐条结论

1. **复用前置条件**：已核对无问题。`preProbeRejectionOf` 在 `auditTask`（`loop.ts:1959-1966`）与 `taskAcceptanceOf`（`loop.ts:1806`）拿到的五样输入同源：`state` 同为这一轮的快照、`task` 同为 `task.probes/requiredProbes` 未被 `updateTask` 改动的那份、`probes/probeSeed/probeChangedTaskIds/probeFileMalformed` 都是同一份 `probeRead` 派生。两次调用之间唯一会变的 `state` 字段是 `processScopeRequests` 改的 `scope`（`scope.ts` 只动写域）与 `updateTask({status})`，而 `guardHashOf` 的种子只折 `goal/acceptance/discipline/taskTable/kinds(仅 id=kind)/probes`（`create.ts:166,186,210`），写域与状态都不进哈希——所以「提前判红、后面又判绿」不可能发生。
2. **失败语义**：方向正确（闸门 → 判红，不跑进程），唯一漏网是上面 P1 的 `scope.auto_approved`。另核对了「不写 probeResults / 不写 evidence / 不记 `probe.run`」三条：闸门下 `light=[]`（`loop.ts:1967-1969`）、`heavy` 被 `preProbeRejection === undefined &&`（`:2043`）、`smoke` 同（`:2091`）、`evidenceRefs` 天然为空、`:2132-2141` 只写 `{ status: 'IN_PROGRESS' }` 且 `updateTask` 是 `{...task, ...patch}` 合并（`:411-413`），旧结果不会被抹掉也不会被伪造。
3. **幂等与残态**：见 P1（这是本轴唯一的残态问题）。重复的闸门轮次只会多一条 `acceptance.rejected` 事件与一条 attempt（与改前同一写路径），不会二次落证据。
4. **冷启动与跨会话**：已核对无问题。老台账 `taskTable === undefined` 直接 `return true`（`:1498`），F3 覆盖；`probeSeed` 只在新运行上写（`create.ts:998` 用 `probeSeed === '' ? {} : …` 省略空串），所以「有 `probeSeed` 却没 `taskTable`」这种能绕过探针比对的组合在创建侧构造不出来。
5. **状态生命周期与并发代次**：已核对无问题。闸门用的是读时的快照，若发车人在这轮中间把卡改回去，本轮仍按旧快照判红——下一轮重读会自愈，且 `persist` 带 `mergeOptions` 与台下账本对账（`:2132-2141` 之后走 `persist(rejected, …, mergeOptions)`），不会把并发到达的人工回滚覆盖掉。
6. **协议与解析边界**：见 P2（非 UTF-8 判绿）与 P3（死分支）。另核对了分词：`acceptanceTokensOf` 先按标点/`并且` 切从句，`ACCEPTANCE_REMOVAL`（`:1390`）豁免删除类从句，再按空白与括号切 token、裁掉尾部标点（`:1402-1403`）——`Node.js`、`v1.2.3`、`e.g`、`2.0`、`*.md`、`<file>.md`、`http://x.com/a.md` 的实测结果见问题直答 C/D。
7. **验证真实性**：见问题直答 E；本轴只留 P3 一条（`eventsOf` 空转）。

## Notes

- 「运行目录优先」在语义上是**不可观测**的：`loop.ts:1842-1851` 是「任一候选非空即通过」，两候选顺序不同、结论逐字相同（作者报告 §五.2 已承认，测试也刻意没编这条断言）。既然如此，`loop.ts:1843-1844` 那条注释里「而仓库根目录里的同名文件是另一个事实」的暗示容易被误读成「运行目录赢」，建议把这句改成「两个候选任一非空即可，顺序只影响读盘次数」。
- `acceptancePathOf`（`loop.ts:1446-1448`）在 `src/` 与 `tests/` 都没有调用方（只有定义自己），是死导出；不在本次 diff 里，故不计级。
- 卡里写 `../../x.ts` 能被 `ACCEPTANCE_DIRECTORY_PATH` 接受，于是 `join(runRoot, …)`/`join(cwd, …)` 会跑到工作区外去看一个文件存不存在（只读，实测 `../../etc/passwd` 因无扩展名被拒，`../../etc/x.ts` 会命中）。改前就有，不是本次引入。
- 100MB 全空白、第一个非空白在第 100MB 处的文件：`nonEmptyFile` 会老老实实读满 100MB 再返回 true（实测正确，无上限）。正确但有代价，若关心耗时可在注释里写明「不设上限，按内容读到第一个非空白为止」。
- 建议给 B4 补一条导航断言（现在是「审计半边绿，导航半边错」，测试看不见）。

## 问题直答（A–F）

### A. 提前闸门改了哪些路径的行为

「以前会跑到探针、现在停住」的分支只有五处，判定输入两侧完全同源：

| # | 分支 | file:line | 改前 | 改后 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 1 | 形状坏（`probeFileMalformed`） | `loop.ts:1717-1720`、`:1964` | 先跑完 light（+可能 heavy/冒烟）再打回 `probeFileShapeReason` | 一条不跑，打回同一条 reason | 本轮无法判定（文件形状坏/读不出），✅ |
| 2 | 台账声明过探针、定义读不到 | `loop.ts:1722-1725` | 同上，最后打回 `unreadableProbeDefsReason` | 一条不跑，同一条 reason | 本轮无法判定（定义缺失=未知），✅ |
| 3 | 冻结哈希不一致 | `loop.ts:1726-1741` | 同上，最后打回 `probeDefsChangedReason`/`FROZEN_CARD_CHANGED_REASON` | 一条不跑，同一条 reason | 本轮无法判定（卡被改），✅ |
| 4 | 重探针（heavy） | `loop.ts:2043` | 条件 `runHeavy` | 再加 `preProbeRejection === undefined` | 前三类的子集，不新增判红面，✅ |
| 5 | 冒烟命令 | `loop.ts:2091` | 条件 `probesPassGreen` | 再加 `preProbeRejection === undefined` | 同上；本轮没跑探针，冒烟也只会重复同一条打回，✅ |

**没有一条是「本来能判却提前放弃」**：这三条原本就是 `taskAcceptanceOf` 里**最前面**的三个无条件 early-return（见 `git show HEAD` 的同函数），任何一个成立，改前的结论也已经是它，探针结果从来不参与这个结论。两侧唯一的输入差异是 `state`（闸门在 `processScopeRequests` 之前、`taskAcceptanceOf` 在之后），而 `create.ts:166/186/210` 的种子只折卡片内容，写域与 `status` 都不进哈希，所以两次判定不可能给出两种理由。

**例外只有一个（就是 P1）**：闸门自己不写 `probeResults`，但 `results` 会回退到台账旧结论（`loop.ts:2067`），于是 G2 的 `probesAllPass` 仍可能为真，`scope.auto_approved` 这条路没有被闸门守住——它不是「多跑了探针」，而是「该判红的一轮改了写域」。

另有一个**行为差异而非缺陷**：闸门轮次的 `probeVector` 用旧结论，哈希在轮次之间稳定，若探针结果本来会抖动（pass↔fail），改前 streak 可能被重置、改后三轮必判「原地打转」。改前改后都会在 `ATTEMPT_LIMIT` 前停，属于同一类收口，方向上更 fail-closed。

### B. 非空判定逐项

实现：`stat().isFile()` → 64 KiB 块读 → `TextDecoder({stream:true})` 解码 → `/[\S]/u` 命中即真（`loop.ts:1460-1481`）。实测（同一份逻辑的等价脚本，字节级夹具）：

| 输入 | 结果 | 说明 |
| --- | --- | --- |
| ` \n\t\n  \n` | 红 ✅ | |
| `\r\n\r\n`（CRLF） | 红 ✅ | `\r` 属 `\s` |
| 0 字节空文件 | 红 ✅ | 首块 `bytesRead===0` 直接 false |
| 只有 UTF-8 BOM（`EF BB BF`） | 红 ✅ | 默认 `ignoreBOM=false`，BOM 被解成空串 |
| BOM + 空格 | 红 ✅ | |
| 全角空格 `U+3000`、`NBSP` | 红 ✅ | 这两个是真实风险点，实测没误判 |
| 4 字节 emoji 跨 64 KiB 边界 | 正确解出，不产生 U+FFFD ✅ | `stream:true` 生效；不生效时块尾的半个字符会解成 U+FFFD → 假绿。**注释说的正是这件事，是真的。** |
| 超大文件（前 100 MB 全空白、之后一个 `x`） | 绿 ✅ | 读到第 100 MB 才停，正确但无上限 |
| **UTF-16LE 全空格（带/不带 BOM）** | **绿 ❌** | 非法 UTF-8 字节解成 U+FFFD，而 `U+FFFD` 命中 `\S` —— 见 P2 |
| **全 0 字节文件（1 KiB）** | **绿 ❌** | `\u0000` 不属 `\s`，同样见 P2（是否算「有内容」见仁见智，但与「文字非空」的意图不一致） |
| 文件结尾是半个多字节字符 | 红 | `stream:true` 的最后一笔永远不会 flush，残缺尾巴被丢掉；对合法 UTF-8 无影响 |

### C. 白名单还剩哪些假阳性 / 会不会「永远补不上」

- **产品名/专名类**：`.js` 那一类在**审计**域已经消失（`Node.js`/`Vue.js`/`Next.js` 实测 `[]`）。白名单里剩下的 `md/json/txt/ts/tsx/mjs/yaml/yml/csv/png` 没有现成的产品名或专名反例；构造得出的是 `Deno.ts`、`Next.ts`、`e.g.md`、`p.0.md` 这类，都要靠读者硬凑（作者报告 §五.8 也承认「目前没有真实例子」）。所以这一侧我不报假阳性。
- **真正的假阳性在另一半**：导航用 `ROOT_FILE_TOKEN`（`anchor.ts:80`）判裸文件名，`Node.js`、`x.py`、`x.html`、`x.vue` 全被认成「要产出的文件」并印进导航（`anchor.ts:116-128`）。这是 P1。
- **「永远补不上」的真实机制不是白名单，是写域**：裸文件名一旦不在任务 scope 里，写它越界、不写缺文件（P2，`loop.ts:1811` vs `:1842`）。夹具已绕过（`spec.ts:175-177`），产品未修。
- 另有一类**半不可判**：验收用裸名字指一个实际住在子目录里的文件（例：「更新 17-goal-supervisor-design.md」，真身在 `docs/`）。白名单会判红，而 `missing` 只写裸名字，子会话不知道去哪找；它可以在根目录新建一个同名文件蒙过去，但那是错产物。建议（不进 P 级）：`missing` 里保留裸名字的同时附一句「仓库根目录或这次运行目录」，别让读者以为要找的是别处那份。

### D. 两条正则并存

- **不可能同时命中**：分流条件是 `token.includes('/')`（`loop.ts:1436`），带 `/` 的一律走 `ACCEPTANCE_DIRECTORY_PATH`，另一条的两侧字符类都不含 `/`（`loop.ts:1431`）。所以不存在「两条都认、各解析一次」的顺序问题。
- **候选顺序对结论不可观测**：`declared.startsWith('/')` 之外永远是 `[runRoot, cwd]` 两个候选、任一非空即通过（`loop.ts:1842-1851`），把两者对调结论不变（作者已承认、测试也刻意没钉）。所以「解析到错的候选」这件事在**结果**上不存在，只影响读盘次数。
- 实测能进/不能进（关键几条）：`report.md` ✅、`package.json` ✅、`README.MD` ✅（大小写不敏感）、`docs/guard/TASKS.md` ✅、`Node.js` ❌、`v1.2.3`/`1.5x`/`2.0`/`e.g`/`*.md`/`<file>.md`/`~/notes.md`/`http://x.com/a.md` ❌。
- 两个无害但不干净的口子（都不计级）：`..md`、`....md` 会被当成裸文件名（前导点是合法字符），`src/../x.ts`、`../../etc/x.ts` 会被当成带目录路径（只影响读盘去看工作区外的存在性）。
- 死分支：`declared.startsWith('/')` 永远为假（P3，`loop.ts:1845`）。

### E. 16 条用例里最弱的三条

先说结论：**没有一条「删掉被测实现也不会红」**——16 条都 import 被测函数或走 `auditTask`，删实现是编译/导入错，全红。但有三条明显偏弱：

1. **B5（`spec.ts:282-287`）**：第一条断言 `acceptancePathsOf('产出 report.md')` 与 T2 的 `:160` **逐字重复**，永远不会独立变红；另外两条只是把 `.mjs`/`.yaml` 两个字符串钉在白名单上，属于数据钉，没有端到端行为。作者自己在标题里写了「回归：别把 T2 改没」，等于承认它是 T2 的副本。
2. **F1 的「没留证据」两条（`spec.ts:353`、`:354-356`）**：`eventsOf` 读不到文件就 `return []`（`:101-108`），证据目录被 `existsSync` 短路——也就是说「没有 `probe.run` 事件」「证据目录为空」在**事件文件路径错、写失败、目录改名**时都恒绿。真正扛事的是哨兵文件与 `probeResults` 断言，这两条是随行。
3. **T5 的第二条（`spec.ts:252`）**：`acceptancePathsOf('对照 v0.10.0 与 2.0 的差异')`。能把它变红的变异只有「把白名单换成『有点就算路径』」或「把 `0` 加进白名单」——前者 `:251` 已经先红，后者荒谬。`2.0` 不是真实假阳性源，这一行的独立判别力接近零（`v0.10.0` 那一句是有效的，别一起删）。

补充（不算最弱，但值得知道）：S3 的「目录判红」（`:318-325`）在**改前实现**下也是红的（`stat().isFile()` 本来就挡住目录），它证明的是「没改坏」，不是「改了」；T3/T4 同样如此，作者已在标题里标注「仅作回归守卫」，属诚实标注、不算装饰。

### F. F5 夹具把 C1 冻进台账，有没有削弱它原本要测的东西

**没有削弱它要测的东西**。F5 的三条硬断言仍全部指向「沉默的重探针有没有留下可核查的证据」：`probeResults.C1.result === 'pass'`、`evidenceId !== undefined`、`EvidenceRef.exitCode === 0` 且日志里有 `exit 0` / `no stdout\/stderr`（`goal-supervisor-loop.spec.ts:3557-3564`）。夹具改的只是**前置条件**（把 `probes/T1.json` 的 C1 与 `probeSeed`/`goalHash` 一起冻进台账，`:3508-3531`），让它在 R14-A 之后仍然合法地进入「重探针要跑」的那条路；探针本身还是那个 `node -e process.exit(0)`，可观察面没变。

两处代价值得记账（都不计级）：

- **夹具自己抄了一遍 `guardHashOf` 的组合式**（`:3522-3529`：`goal/acceptance/discipline/tasks/kinds/probes` 六项）。这是 `create.ts:988-998` 的第二个真相源：将来 `create.ts` 往种子里加一项，这条工序会在 F5 上以「冻结卡哈希已变」的形式红——红得对，但报错会误导人去查卡，而不是查夹具。稳妥写法是复用 `create.ts` 里那个发车时算哈希的函数（若有导出），或至少加一行注释指明「本行必须与 `create.ts:988` 同步」。
- 它依赖一个隐性前提：夹具写的 `probeSeedOf([{taskId:'T1',…}])` 必须与 `probeSeedGroupsOfStore` 从盘上读回来的分组**逐字相等**（含任务顺序、`weight/enabled/spec/timeoutMs`）。F5 只有一条任务所以成立；若将来这个 describe 复用到多任务夹具上，会以「改卡」的形式静默掉探针——失败信息同样会指错方向。

P0=0 P1=2 P2=2 P3=3

## 已核对无问题的关键不变量

1. **提前闸门与后置判定是同一个函数、同一份输入**：`preProbeRejectionOf` 只此一处（`loop.ts:1715`），`auditTask`（`:1959`）与 `taskAcceptanceOf`（`:1806`）传的五样输入同源；`guardHashOf` 的种子只折卡片内容（`create.ts:166/186/210`），写域与 `status` 都不进哈希，所以不会「提前判红、后面判绿」。
2. **改前那条 64 位冻结理由逐字未变**：`FROZEN_CARD_CHANGED_REASON`（`loop.ts:1698`）与 `git show HEAD:src/host/goal-supervisor/loop.ts` 第 1724 行逐字相同；三条打回的 `missing: []`、`humanOnly: true` 与顺序（形状坏 → 读不到 → 冻结）都保持原样。
3. **闸门轮次确实没跑进程、没写结论**：`light=[]`（`:1967-1969`）、heavy 与 smoke 都被 `preProbeRejection === undefined` 挡住（`:2043`、`:2091`）、`evidenceRefs` 为空、`:2132-2141` 只写 `{status:'IN_PROGRESS'}`，而 `updateTask` 是合并（`:411-413`）所以旧 `probeResults` 不会被抹掉也不会被伪造。
4. **老台账向后兼容**：`frozenCardOk` 在 `state.taskTable === undefined` 时直接 `true`（`:1498`），F3 覆盖；`create.ts:980-998` 只在种子非空时写 `probeSeed`，构造不出「有种子、无任务表」的绕过组合。
5. **带目录的验收路径口径逐字未变**：`ACCEPTANCE_DIRECTORY_PATH`（`loop.ts:1428`）与 `git show HEAD` 版同一条正则完全相同，`evidence/t1/report.json`、`logs/run/t1.log` 这类照查；变红的只有裸文件名这一类，且 `删除/移除/remove/delete` 的豁免（`:1390`）仍在。
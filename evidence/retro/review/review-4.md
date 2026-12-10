# review-4：收敛轮（只读）

范围：HEAD `88442b6` 起的全部已改文件 + 未跟踪 `docs/27-rule-enforcement-table.md`（`evidence/` 是报告，不计）。重点：本轮三处改动 —— 技能示例卡验收补 `docs/baseline.md`、`noRealChangeReason` 点名 scope 里的非证据路径（新增 S1d 用例）、docs/27 新增洞 7/8。
方法：改动的判定路径逐行回代码核；注释、报告、文档一律当「主张」，只看代码与用例。未改任何文件、没跑 build/测试（gate 采信父会话：verify 2562、全量 3896、pack/carryin 全 0）。

## 一、三处改动的定点核验

### 1. 照示例卡写，模型的产出能不能过 `taskAcceptanceOf` 的每一条 —— 能过

卡：`T1 | 基线实测 | evidence/baseline/ 有文件且含版本原文；docs/baseline.md 写清基线与命令 | evidence/baseline/,docs/baseline.md`（`src/host/handoff-skill.ts:177`）。产出：`evidence/baseline/<文件>` + `docs/baseline.md`。逐条对：

| 检查 | 这一卡的实际判定 | 过否 |
| --- | --- | --- |
| ① scope | `changedInScope` 只留写域内路径；`docs/baseline.md` 是精确条目、`evidence/baseline/*` 命中 `evidence/baseline`，两条都在写域（`loop.ts:1782` 用的 `pathInScope` 同一条匹配） | 过 |
| ② 验收点名的文件非空 | `acceptancePathsOf` 只认「带目录 + 带扩展名」：`docs/baseline.md` 被查（`loop.ts:1756-1765`），`evidence/baseline/` 没有扩展名，**根本不查** | 过（靠的是那一份 .md） |
| ③ 探针 | 示例卡 T1 没有探针；台账 `probes` 为空 → `enabled` 集合为空 → 不判 | 过（`declaredProbeIds` 也为空，新加的口径读不到检查不触发） |
| ④ 冒烟 | 卡上没有 `smokeCommand` 时整条跳过 | 过 |
| ⑤ 冻结卡 | 只要没人动卡/探针文件就一致 | 过 |
| ⑥ evidence/ 之外一条真实改动 + docs 白名单 | `docs/baseline.md` 不在 `evidence/**` 内（`pathInScope('docs/baseline.md', EVIDENCE_SCOPE)` 为假）→ 足够；`kind` 未声明 → 白名单不参与 | 过 |

卡片侧也不挡：`acceptanceScopeProblemsOf` 把两个验收写入路径都对一遍写域，两条都在 `scope` 里，不报 `acceptance.outside-scope`；任务表仍是 4 列一行（`handoff-skill.spec.ts` 那条 `rows.length === 1` 不受影响）。

**没有别的线条把它挡住。** 反方向还漏一条（属已知洞 1，未计入）：同一张卡只写 `docs/baseline.md`、不落任何 `evidence/baseline/` 文件，也能全绿 —— 验收里那句「有文件」没有闸机。

### 2. `noRealChangeReason` 的点名逻辑

- **判定没动**：触发条件仍是「有改动，且全部落在 `evidence/**`」（`loop.ts:1782-1792`）；本次只给非 docs 分支加了一段 hint（`:1573-1579`）。
- **三个分支各自与判定对得上**：非 docs 分支只在 `taskKindOf !== 'docs'` 时走，给「改代码」与「声明成 docs」两条路并点名 scope 里非证据的路径；docs 分支只在已是 docs 时走，只说「把文档写成 .md / 删掉只当证据的那份」。两边的前提都成立。
- **三种写法都判成证据路径**：`normalizeScopePath` 先把 `./evidence/` 折成 `evidence`（`src/shared/redline-scope.ts:32-42`，去空段与 `.` 段），随后 `entry !== 'evidence' && !entry.startsWith('evidence/')` 同时挡掉裸 `evidence`、`./evidence/`（折后等于 `evidence`）与 `evidence/**`（以 `evidence/` 开头）。代码是对的。
- **会不会点出「根本不是可落产出路径」的条目**：正常卡不会。scope 入口在建台/发卡前都过 `isSafeScopePath`（相对、非空、无 `..`、无绝对路径），所以能进 scope 的都是可写的仓库相对路径；唯一能点出怪条目的是手改过的台账（例如 `scope: ['.']`，折成空串后仍会被点名，印出「本任务 scope 里非证据的路径： —— …」），卡片 schema 拦在建台前，不在本轮口径内。`slice(0, 3)` 对超过 3 条的非证据路径静默截断，只是少点名几条，不影响可执行性（nit）。
- 但文案与用例各有残留 → 见 P3-3、P3-4。

### 3. docs/27 的编号与事实

- **行 7 的引用编号错了**（P3-1）：:23 写「运行不会真停，见洞 7」，而「运行不会真停」是洞 **8**（:47）。洞 7 讲的是 docs 白名单按扩展名（:46）。
- **行 8 与代码事实相反**（P3-2）；**洞 4 的「旧运行按改动前语义继续」已被新规则部分推翻**（P3-2 同一条）。
- 核对为真的三处：行 7 的哈希覆盖面（goal/验收/纪律/任务表/`kind`/探针定义 = `create.ts:988-995` 的 `guardHashOf` 入参，复算在 `loop.ts:1450-1461`）；行 1 的「读不到/形状不对判红」（`loop.ts:1693-1708`）；行 5 的「四入口同一份函数、同一句文案」（`create.ts:732-738` 只筛 `task.refactor.probe` 并把 `problem.message` 原样抛出，与 CLI `guard-card-lint.ts:664`、预检 `redline-preflight-ops.ts:969` 同源）。

## 二、三轴

**Spec**：三处改动都落在授权的写域与判定口径内 —— 示例卡只改验收句子（不改列数、不改自检句），`noRealChangeReason` 只加 hint（不碰判定、`missing` 仍为 `[]`），docs/27 只加两条洞。R1–R10 的其余部分没有在本轮重写，按 review-2 的收口表 + 父会话全量 gate 采信。三处里唯一没对齐的是 docs/27 的编号与行 8 的事实（P3-1/P3-2）。

**Standards**：新增注释整体质量高（说明了「为什么单独一句」「为什么只挡到这一层」），但 `loop.ts:1571-1572` 的注释在描述一张已经不存在的卡（示例卡本轮已把 `docs/baseline.md` 写进验收），属于「注释讲的是改前的动机」，见 P3-3。仓库要求「文档与代码同步改」，docs/27 的错编号/错事实与这一条直接相关。

**Contract-Composition**：

- **老台账**：`guardHashOf` 只在 `kinds`/`probes` 非空时折叠（`create.ts:223-224`），无 kind、无探针的老卡哈希逐字不变；`frozenCardOk` 对 `probeSeed === undefined` 的台账完全不比探针种子。**但**新加的「声明过探针却读不到」不看台账年龄（`loop.ts:1696-1708`），老运行删掉探针文件会从「零探针放行」变成永久打回 —— 这是洞 4 措辞过宽的原因（P3-2）。
- **并批**：探针种子按全部任务读取，打回时逐行点名不一致的任务（`loop.ts:1497-1510`）；导航按每条自己的 `lastAcceptance` 决定下一步（`anchor.ts:213-225`）。批内一条卡被改、另一条真缺证据时，两句互不串味。
- **兄弟任务**：审计 T1、被改的是 T2 时，`probeChangedTaskIdsOf` 报 T2（零探针任务没有种子行，不会被误点名）。
- **手改台账**：`kind` 与探针定义都进了冻结哈希，手改会被抓；`tasks[].probes` / `requiredProbes` 仍不进哈希（与本轮无关的老边界，改了它只影响里程碑的 required 判定，判定不止这一处，不单列）。

## 三、P0–P3

### [P2] `loop.ts:1693-1695`、`:1701-1708` + `anchor.ts:217-224` —— 探针文件读不到/形状不对这两类打回没有 `cardTampered`，导航把「发车人的活」原样交给了子会话

- 事实：这两条分支 `return` 时只给 `reason` 与 `missing`（`missing` 是探针 id），**不带** `cardTampered`；导航因此走到 `missing.length > 0` 那一支，印「差这一项：<探针 id>」+「下一步：让子会话只补上面「差这一项」，**只改允许改的路径里的真实代码**」（`anchor.ts:223-224` 用 `RETRY_STEP`，`:131`）。
- 而 reason 自己写的是「把 `probes/<任务>.json` 补回来（内容与发车时确认的探针定义一致），或重建运行重新发车」——运行目录里的文件不在「允许改的路径」内，重建运行是发车人的动作。两条指令互相矛盾，子会话照着做只能反复改代码，永远补不上这一项；它每轮仍会改动文件，stall fuse 的 streak 每轮归零（与洞 8 同一机制），最多烧到 `ATTEMPT_LIMIT = 50` 次才被 `blockTask` 停住。
- 同一件事的另一半证据是本轮自己的文档：`docs/27:23` 行 7 写「卡被改动 → …**不交子会话去补**」；这两条分支恰恰交了。探针定义按行 7 的口径就是冻结卡内容（「探针被改会点名是哪条任务」），所以它们与「哈希变了」那一支应当同一处置。触发场景不是恶意：创建流程先写台账（`create.ts:1040`）后写 `probes/*.json`（`:1072-1085`），中间断掉或被手动删一个文件就到这个状态。
- 最小修法（一行级别）：在这两处 `return` 里加 `cardTampered: true`（与 `:1722` 同一处置），导航就会换成「冻结卡被改动，这条任务按卡无法通过验收，别再叫子会话去补。把卡改回冻结时的内容后重新发车」；另加一条用例：删掉 `probes/T1.json` 后审计，断言导航里不出现「差这一项 / 只补」。
- 不升级的理由：不会造成错误通过（宁可红），也不会丢数据；只是把一条永远不可能被执行的指令发给错的人。

### [P3] `docs/27-rule-enforcement-table.md:23` —— 行 7 的「见洞 7」指错，运行不会真停是洞 8

- 事实：洞 7（:46）是「docs 白名单按扩展名」；洞 8（:47）才是「冻结卡被改动时运行不会真停」。行 7 末尾的括注把读者送到一个讲扩展名的洞上。
- 后果：这张表唯一的卖点是「每条都能指到真实代码行/真实洞」；指错一次，下一个人按洞 7 读会得到与「停机」无关的结论。
- 最小修法：`:23` 的「见洞 7」改成「见洞 8」。

### [P3] `docs/27-rule-enforcement-table.md:24` 行 8 与 `:43` 洞 4 —— 两句与代码事实相反

- 行 8 写「闸机（写域）：测试不在 scope 里就改不了」。代码里有一条明确的例外：`enforce` 模式下，越界集合**全部是基线里已存在的 `tests/**/*.spec.ts(x)`**、全部探针已过、不撞别的任务写域、该任务自动放行未满 3 次时，插件会把它们自动并入写域再重判一次（`loop.ts:2082-2109`；判定在 `scope.ts:566-610`，`AUTO_TEST_SCOPE_LIMIT = 3`），并留下 `requests/scope-auto-<任务>-<n>.json` 与 `scope.auto_approved` 事件（这是产品契约，README.md:142 写着）。所以「测试不在 scope 里就改不了」对既有单测不成立，只有新建测试、其它目录与超限的才有硬挡。
- 洞 4（:43）写「`probeSeed` 只在新运行上写，旧运行按改动前语义继续」。哈希那半是对的；但本轮新加的「台账声明过探针、`probes/<任务>.json` 读不到/形状不对 → 判红」**不看台账年龄**（`loop.ts:1696-1708`），旧运行删掉探针文件后不再按改动前语义（零探针放行）继续。
- 后果：读者按这张表估「还有哪些洞」会估错两处 —— 一处以为测试写域是硬门，一处以为老台账在缺探针时仍按旧语义走。都不造成错误通过，所以是文档事实错误而不是闸机洞。
- 最小修法：行 8 的「谁执行」改成「闸机（写域），但 `enforce` 下既有单测会被自动并入写域（每任务上限 3 次）；新建测试与其它路径照旧改不了」，理由那半句仍留在 :25；洞 4 末尾补一句「探针文件读不到时不再按旧语义放行（见真规则第 1 行）」。

### [P3] `src/host/goal-supervisor/loop.ts:1581-1583`、`:1567`、`:1571-1572` —— 「只写了证据」这一族的文案与注释还差两处自洽

- 非 docs 分支的第二条路仍是「要么在卡里把这条任务声明成 `kind:'docs'`」。卡一旦跑起来就冻结（kind 已进哈希，`create.ts:988-995`），改它只能由发车人重建运行；这句话没写这一层，子会话读到的是一个做不到的动作。同一函数里 docs 分支的注释（`:1556-1559`）恰恰把这个理由写成了「再叫它『去声明成 docs』等于叫它去改一张跑起来就冻结的卡」—— 同一份判断，一个分支照做了、另一个分支没照做。
- docs 分支第二句「把文档写成 `docs/` 下的 `.md` 文件」没有把落点限定在本任务 scope 内；对一张 scope 里没有 `.md` 路径的 docs 卡，这句同样不可执行（这类卡多半已被 `acceptance.outside-scope` 拦在建台前，属边角）。
- 注释（`:1571-1572`）说「交接技能里那条基线任务（acceptance 只要求 `evidence/`、scope 却带着 `docs/baseline.md`）正是这种卡」—— 本轮已把 `docs/baseline.md` 写进那张卡的验收，注释描述的是改前的卡。
- 最小修法：`kind:'docs'` 那句补「（改卡要重新发车，这一步归发车人）」；docs 分支补「写进本任务 scope 里的 `.md` 路径」；注释改成「scope 只有 `evidence/` 加一份 `.md`、验收又只有 `evidence/` 才算的卡正是这种」之类，与实际示例对齐。S1a 的整句断言要同步改一处字面值。

### [P3] `tests/channel/goal-supervisor-loop.spec.ts:2164-2168`（S1d）—— 与 S1a 同一输入、更弱的断言；三种 evidence 写法一个都没单独钉住

- S1d 的输入与 S1a 完全相同（`decide` 的 scope 是固定值 `['src/**','tests/**','docs/**','evidence/**']`、changed 都是 `['evidence/t1/report.md']`），断言只是 `assert.match(reason, /本任务 scope 里非证据的路径/)` —— S1a 已经用 `assert.equal` 钉了整句（`:2150-2162`）。把它删掉，S1a 照样红；把过滤条件改成只认 `evidence/**`（漏掉裸 `evidence` 与 `./evidence/`），S1d 和 S1a **都不会红**。按仓库的「断言要能被变异打红」这条，S1d 现在是装饰。
- 被点名要验的三种写法里，只有 `evidence/**` 被 S1a 的整句间接覆盖；`evidence`（无斜杠）与 `./evidence/` 没有用例。代码是对的（`normalizeScopePath` 折叠），但没有东西挡住它下次漂。
- 最小修法：让 S1d 真正测它名字说的事 —— 用能自定义 scope 的输入把三张卡各判一次（裸 `evidence`、`./evidence/`、`evidence/**`），断言 hint 里一个都不出现；或直接删掉 S1d，在 S1a 旁边补这三条断言。

## 已知清单，未重复计入

`docs/27`「还开着的洞」的 8 条按约定不重复计入。逐条确认仍然成立、且我这一轮没有把它们当缺陷：

1. 验收只认「目录 + 扩展名」的 token（`evidence/baseline/` 这种不查）—— 与代码一致（`loop.ts:1411-1415`）。
2. `size > 0` 就算非空（`loop.ts:1423-1430`）。
3. 空 diff 放行（`loop.ts:1778-1792` 的 `changed.length > 0` 条件）。
4. 老台账探针定义不进哈希（`frozenCardOk` 的 `probeSeed === undefined` 分支）—— 只剩措辞过宽那一点，已列 P3-2。
5. `--card` 模式用 Markdown 探针表，JSON `probes` 不进 `tasks.plan`（`guard-card-lint.ts:649` 的 plan 与探针表分开解析）。
6. 里程碑材料不渲染 `kind`（`milestone.ts` 里没有 `taskKindNoteOf`；执行侧三处有）。
7. docs 白名单按扩展名不按目录（`isDocsTaskChangeAllowed` 的 `/.md$/i`）。
8. 冻结卡被改动时运行不会真停（没有任何一处改 `state.status`；本轮的 `cardTampered` 只改导航，不改状态）。

另记两条不算 P 的观察：`docs/27:51` 的「6,446 字」是加上示例卡验收那 25 个字之前的实测值（现在约 6,471，行数 169 未变）；`noRealChangeReason` 的 hint 对超过 3 条非证据路径静默截断（`:1576` 的 `slice(0, 3)`）。

**还剩 5 条 P0–P3（0 条 P0、0 条 P1、1 条 P2、4 条 P3）。**
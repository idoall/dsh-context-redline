# R11 / R14-A 交付报告（impl-r11r14）

一句话：R11（验收里写成裸文件名也要查、「非空」要真的非空）与 R14-A（冻结卡被改动时不再白跑探针）都已落地；三条变异各自把对应用例变红、还原后全绿；`pnpm typecheck`、`pnpm lint` 与本目录 5 个 spec 全绿。

## 一、判定表最终口径（oracle，测试期望只来自这张表）

### R11-a 验收里点名了哪些文件（`acceptancePathsOf`）

| 编号 | 输入 | 期望 | 备注 |
| --- | --- | --- | --- |
| T1 | 「报告落在 evidence/t1/report.json」 | 查存在性 | 口径逐字未变：带目录的路径仍走改前那条正则（扩展名宽度 1–8 位），所以 `logs/run/t1.log` 这类照查 |
| T2 | 「产出 report.md」 | 查；扩展名白名单 | 裸文件名也算；候选顺序 = 运行目录 → 工作区根目录（该顺序对结论不可观测，见未解决项 2） |
| T3 | 「只读参考 docs/y.md」 | 仍然查存在性 | lead 改判：只读豁免讲的是**写域**，不是「不要求存在」。与改前逐字一致，仅作回归守卫 |
| T4 | 「禁止修改 src/z.ts」 | 仍然查存在性 | 同上；真实运行里 X 通常本来在仓库里，所以这是绿路径 |
| T5 | 「发布 v1.2.3，性能提升 1.5x」「对照 v0.10.0 与 2.0」 | 不是路径 | 白名单扩展名是唯一判据：`3`/`5x`/`0` 都不在表里 |
| T6 | 「删除 docs/x.md」「remove tools/x.sh」 | 不查 | 现有 `ACCEPTANCE_REMOVAL` 豁免保留 |
| 附 | 「产出 report.log」「产出 notes.bin」 | 不查 | 白名单外扩展名不查：裸文件名放宽只认白名单，不做「有点就算路径」 |
| B4 | 「用 Node.js 实现导出」 | 不是路径（`[]`），也不许判红 | `.js` 故意不在白名单：Node.js / Vue.js / Next.js / Three.js 是名字，不是文件。带目录的 `src/a.js` 不受影响 |
| B5 | 「产出 report.md」 | 仍是路径 | 回归：收窄 `.js` 不许把 T2 的裸文件名支持改没 |

白名单：`.md .json .txt .ts .tsx .mjs .yaml .yml .csv .png`（`src/host/goal-supervisor/loop.ts` 里只定义一次）。**`.js` 不在表里**，原因见 B4 与第八节。

### R11-b 证据文件「非空」（`nonEmptyFile`）

| 编号 | 输入 | 期望 |
| --- | --- | --- |
| S1 | 文件只有 ` \n\t` 等空白字符 | 红（`证据文件缺失或为空`，`missing` 点名该路径） |
| S2 | 有一个非空白字符 | 绿 |
| S3 | 不存在 / 是目录 / 读不动 | 红（沿用现有） |

实现：按 64KB 块读到第一个非空白字符就停；`TextDecoder({stream:true})` 保证块边界上的多字节字符不被解成 U+FFFD（否则只装全角空格的证据会被误判成绿）。不引入新依赖。

### R14-A 卡被改动时不再白跑探针（只止血）

| 编号 | 状态 | 期望 |
| --- | --- | --- |
| F1 | 冻结卡不一致（含探针种子不一致） | 本轮**不启动任何探针进程、也不跑冒烟命令**；打回与改前逐字相同（同一条 reason、`missing=[]`、`humanOnly=true`）；台账除这条打回外不写 `probeResults`、不写 evidence、不写 `probe.run` 事件 |
| F2 | 卡没被改 | 行为逐字不变：探针照跑、结果照写 |
| F3 | 老台账没有 `taskTable` / `probeSeed` | 视为一致（沿用 `frozenCardOk` 现有语义），探针照跑，不误判 |

F1/F2 的可观察方式：探针命令自己去写哨兵文件（`node -e "require(\"fs\").writeFileSync(process.argv[1], \"ran\")"`），断言哨兵在不在 —— 判的是进程有没有真的启动，不是函数返回了什么。

## 二、改了哪里

`src/host/goal-supervisor/loop.ts`

| 位置 | 行（当前文件） | 改了什么 |
| --- | --- | --- |
| import | 26 | 加 `open`（分块读文件用） |
| 新增常量 | 1411–1426 | `ACCEPTANCE_FILE_EXTENSIONS`（白名单）、`ACCEPTANCE_DIRECTORY_PATH`（带目录路径，正则与改前逐字相同）、`ACCEPTANCE_BARE_FILE` |
| `acceptancePathsOf` | 1428–1438 | 按「带 `/`」与「裸文件名」分流；裸文件名只收白名单扩展名 |
| `nonEmptyFile` | 1444–1474 | 从 `size > 0` 改成「至少一个非空白字符」，按块读 |
| 新增 | 1687–1741 | `FROZEN_CARD_CHANGED_REASON`（原字面值提成常量，逐字未改）+ `preProbeRejectionOf`：形状坏 → 声明过却读不到 → 冻结卡不一致，三条判定只此一份 |
| `taskAcceptanceOf` | 1796–1806 | 开头三条判定改为委托 `preProbeRejectionOf`，返回值、顺序、`missing=[]`、`humanOnly` 全部不变 |
| `taskAcceptanceOf` 证据解析 | 1840 | 候选顺序改成「运行目录 → 工作区根目录」 |
| `auditTask` | 1950–1963 | 跑探针**之前**先调 `preProbeRejectionOf`（light 探针列表在打回时为空） |
| `auditTask` | 2038 | 重探针在同一闸门下不跑 |
| `auditTask` | 2085–2086 | 冒烟命令在同一闸门下不跑 |
| `auditTask` | 2124–2136 | 打回时台账只写 `status`，不写 `probeResults`、不追加 evidence |

测试：

- 新增 `tests/channel/goal-supervisor-r11-r14.spec.ts`（16 条，文件头就是上面这张判定表）。
- 改了一条既有夹具 `tests/channel/goal-supervisor-loop.spec.ts` 的 F5（沉默重探针留证据）：旧夹具是「发车后再把 `probes/T1.json` 换成 C1」，按 F1 这已经是改卡，一条探针都不会跑，用例必红。改成把 C1 在台账里一起冻结（`probeSeed` 与 `goalHash` 同步），用例意图不变。产品代码没有为这个夹具让步。

## 三、用例名

R11-a：

- `T1 带目录的证据路径仍然查，缺文件判红（对照）`
- `T2 裸文件名也查：缺文件判红，存在则绿（cwd 与运行目录都认）`
- `T3 只读参考仍然查存在性（与改前逐字一致；仅作回归守卫）`
- `T4 禁止修改仍然查存在性（与改前逐字一致；仅作回归守卫）`
- `T5 散文里的版本号与比例不是路径`
- `T6 删除类条目不查（现有豁免保留）`
- `反例：白名单外的扩展名不当产出（不做「有点就算路径」）`
- `B4 「用 Node.js 实现导出」不是路径，也不许判红`
- `B5 「产出 report.md」仍是路径（回归：别把 T2 改没）`

R11-b：

- `S1 只装了空白字符的文件判红`
- `S2 有一个非空白字符就判绿（反例：不许误伤真证据）`
- `S3 目录 / 不存在判红（沿用现有）`

R14-A：

- `F1 卡被手改：不启动任何探针进程，打回与原来逐字相同`
- `F1 探针文件被手改：同样不启动探针进程`
- `F2 卡没被改：探针照跑、结果照写（对照）`
- `F3 老台账没有 taskTable / probeSeed：视为一致，不误判`

## 四、三条变异证据

| 变异 | 做法 | 结果 |
| --- | --- | --- |
| ① T2 退回「必须含 `/`」 | `acceptancePathsOf` 改回只认带目录路径 | **红**：`T2` 断言 `acceptancePathsOf('产出 report.md')` 期望 `['report.md']`、实得 `[]`（1 failed / 13 skipped） |
| ② S1 退回只看 size | `nonEmptyFile` 改回 `info.isFile() && info.size > 0` | **红**：`S1` 断言 `lastAcceptance.passed` 期望 `false`、实得 `true`（1 failed / 13 skipped） |
| ③ 冻结判定放回探针之后 | 把 `auditTask` 里提前算的闸门置为 `undefined`，只留 `taskAcceptanceOf` 那次判定 | **红（两条）**：`F1 卡被手改` 断言哨兵不存在、实得存在；`F1 探针文件被手改` 断言 `probeResults` 无 `P1`、实得存在（2 failed / 12 skipped） |
| ④ 把 `js` 加回裸文件名白名单 | `ACCEPTANCE_FILE_EXTENSIONS` 加回 `'js'` | **红**：`B4` 断言 `acceptancePathsOf('用 Node.js 实现导出')` 期望 `[]`、实得 `['Node.js']`（1 failed / 15 skipped） |

还原：每次变异前把 `loop.ts` 备份到 `/tmp` 并核对 sha256；①–③ 还原后哈希 `a30c8151…a689a663`，④（`.js` 移出白名单之后）还原后哈希 `cc324ca0…b4882`；每次还原后 5 个 spec 全绿（当前 231 条）。

## 五、未解决项 / 需要你知道的

1. **T3/T4 是回归守卫，不是新增豁免**（按你的改判）。两侧都钉住了：缺文件红、文件在则绿。
2. **「运行目录优先」无法被观测**：这一项判定是「任一候选非空即通过」，两种顺序结论逐字相同；所以代码按你的话排了序，但我没编一条「改回去不会红」的断言（那是装饰）。如果将来要让它可观测，得先改判定语义（比如只认第一个候选）。
3. **我动了清单外一个测试文件**（`goal-supervisor-loop.spec.ts` 的 F5 夹具，见上）。原因同上：它的旧夹具在新规则下等于改卡。
4. **超出 F1 字面、但同源的副作用**：形状坏、探针定义读不到这两种情况也被提前判，那一轮同样不跑探针、不写 probeResults。理由：它们是同一闸门里的前两条，返回的 reason 与改前逐字相同，只是不再白跑进程。若要求「只有冻结哈希不一致才提前」，需要把闸门拆成两条，代价是「形状坏 + 卡也被改」这种组合会多一个先后差异。
5. **冻结卡打回时不再自动并入测试写域**（原来 possible 的 `scope.auto_approved` 路径）：它的前置条件 `probesAllPass` 读的是本轮跑出来的结论，而本轮没跑；而按冻结卡本来就不可能通过验收，扩写域没有意义。`status` 语义、`STALL_LIMIT`/`ATTEMPT_LIMIT`、stall 判定条件都没动（探针向量改读台账里上一次的结论，因为本轮确实没跑）。
6. **anchor.ts 注释过期**：`ROOT_FILE_TOKEN` 的注释写着「acceptancePathsOf 只认带 `/` 的路径」，R11-a 之后不成立。按你的意思我没动 `anchor.ts`，已记账 R13。
7. **docs/27 需要跟着改**（不在我的清单里，我没改）：「还开着的洞」第 1 条（只认带目录路径）与第 2 条（size>0 就算非空）现在可以关；第 8 条只做了 A 方案止血，`state.status` 语义未动，洞仍开着。
8. **`.js` 已按你的指示移出裸文件名白名单**（见第八节）：`Node.js` / `Vue.js` / `Next.js` / `Three.js` 不会再被当成要产出的文件。带目录的 `src/a.js` 不受影响。剩下的理论边界是「某个产品名恰好带白名单里的扩展名」（例如有人把 `report.md` 当产品名），目前没有真实例子，不再靠猜意图去收窄。

## 六、跑过的门

- `pnpm typecheck` ✅
- `pnpm lint` ✅（368 files / 88 rules，0 warnings 0 errors）
- `vitest run --project channel`：新增 spec + `goal-supervisor-v2-determinism` + `goal-supervisor-loop` + `goal-supervisor-anchor` + `goal-supervisor-acceptance` = 5 files / 231 tests ✅
- 未跑：`build`、全量 `pnpm verify`、全量 `vitest`（按禁则）。

## 七、双视角自查

- **需求视角**（做的是不是用户说的）：T1 口径未变、T2 已查、T3/T4 未变、T5/T6 未变；S1–S3 与 F1–F3 逐条对上判定表。
- **实现视角**（代码有没有做需求没要求的事）：多做的只有两件 —— 同闸门的前两条也提前、冻结时不再自动扩写域，都写在上面第 4、5 条。除此之外没有新增状态字段、没有改 `state.status` 的写法、没有动 stall fuse 的阈值。

## 八、B4/B5 与 `.js` 反例（补充轮）

**问题**：`Node.js` 会命中裸文件名规则，`.js` 又在白名单里，于是「用 Node.js 实现导出」变成「必须存在一个叫 `Node.js` 的文件」——一张会立刻误伤真实卡片的假阳性。`Vue.js` / `Next.js` / `Three.js` 同理。

**改法**：只从 `ACCEPTANCE_FILE_EXTENSIONS` 里删掉 `'js'`。带目录的路径走另一条正则（`ACCEPTANCE_DIRECTORY_PATH`），所以 `src/a.js` 照旧要查；其余扩展名一个没动。

| 编号 | 输入 | 期望 | 用例 |
| --- | --- | --- | --- |
| B4 | 「用 Node.js 实现导出」「用 Vue.js 与 Next.js 重写页面」 | `acceptancePathsOf` 返回 `[]`；端到端这张卡**不许判红** | `B4 「用 Node.js 实现导出」不是路径，也不许判红` |
| B5 | 「产出 report.md」 | 仍是 `['report.md']`（`.mjs` / `.yaml` 等表内扩展名也仍旧要查） | `B5 「产出 report.md」仍是路径（回归：别把 T2 改没）` |

**变异**：把 `'js'` 加回白名单 → `B4` 变红（`acceptancePathsOf('用 Node.js 实现导出')` 期望 `[]`、实得 `['Node.js']`，1 failed / 15 skipped）→ 去掉后还原为绿。

**为什么写进注释**：白名单上方那段注释现在点名了 `Node.js` / `Vue.js` / `Next.js` / `Three.js` 与「永远补不上的打回」，目的就是让下一个人在想把 `.js` 加回来时先看到这个反例。

**代价（明说）**：裸文件名 `report.js` 从此不会被验收查存在性。这类产出请写成带目录的路径（`src/report.js`），那条不受影响。

## 九、评审修复（review-r11r14：W1 / W2 / W3）

一句话：评审的 4 条代码侧问题都关掉了 —— 提前闸门那一轮不再自动扩域；「什么算验收点名的文件」三个读者收敛成一个模块；死分支删掉并写明原因；F1 的弱断言改成能真失败。四条规格与三条变异各自红过、还原后全绿。

### 9.1 判定表（oracle）

| 编号 | 输入 / 状态 | 期望 | 用例 |
| --- | --- | --- | --- |
| W1a | 上一轮探针已全绿（台账留 `pass`）→ 发车人改了卡 → 子会话越界碰 `tests/` 里的既有单测 | 不得出现 `scope.auto_approved`；`task.scope` 不变；不写 `requests/scope-auto-*`；不记 `autoScopeApprovedCount`；打回仍是 `humanOnly` | `W1a 上一轮探针已全绿 → 改卡 → 越界碰既有单测：不许 scope.auto_approved、scope 不变、无审批文件` |
| W1b | 同样条件，但卡**没**被改 | 仍自动扩域：`scope` 并进那支既有单测、`autoScopeApprovedCount` = 1、审批文件照写、事件照记（现有行为不变） | `W1b 同样条件但卡没被改：仍然自动扩域（反例：现有行为不许被一起改掉）` |
| W2a | 验收写「用 Node.js 实现导出」 | 审计不当路径；导航也不得渲染「仓库根目录（Node.js）」，要说「验收没有点名任何文件」 | `W2a 「用 Node.js 实现导出」：审计不当路径，导航也不许印出「仓库根目录（Node.js）」` |
| W2b | 验收写「产出 report.md」 | 审计与导航都认（导航印「仓库根目录（report.md）」） | `W2b 「产出 report.md」：审计与导航都认` |
| W2c | 卡里验收点名 `report.md`，而写域是 `src/**` | 出卡前（卡片预检）就判红 `acceptance.outside-scope` 并点名 `report.md`；写域含 `report.md` 时不判红 | `W2c 验收点名 report.md 而写域是 src/**：出卡前就判红（不留执行期死锁）` |
| W3-1 | 验收里的绝对路径 | 永远不会被当成路径（这就是执行期那条绝对路径分支被删的依据） | `W3-1 验收永远声明不了绝对路径（绝对路径分支因此被删）` |
| W3-2 | 冻结卡打回的一轮 | 先证明这一轮真的记了一条 `acceptance.rejected`，再证明里面没有 `probe.run`（事件文件读不到时必须红） | `W3-2 F1 的「没有 probe.run」不再空转：先证这一轮确实记了一条打回` |

### 9.2 改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| 新增 `src/shared/redline-acceptance-paths.ts` | 唯一一份判据：白名单常量（仍不含 `.js`）、带目录正则、裸文件名正则、删除类从句豁免、分词 `acceptanceTokensOf`，以及两个导出 —— `acceptanceFilePathsOf`（全部文件路径）与 `acceptanceRootFileNamesOf`（只有仓库根目录文件名）。纯逻辑，不读盘、不碰 `node:*`。 |
| `src/host/goal-supervisor/loop.ts`（审计） | 删掉本地的白名单、两条正则、分词与删除豁免，改为直接导出共享模块的 `acceptanceFilePathsOf` 为 `acceptancePathsOf`（审计口径逐字不变）；证据文件解析改调共享读者；删掉永不成立的绝对路径候选分支并写明原因。 |
| `src/host/goal-supervisor/anchor.ts`（导航） | 删掉只属于导航的 `ROOT_FILE_TOKEN`（它含 `.js`，正是「仓库根目录（Node.js）」的来源）与那段过期注释；`evidenceRootFilesOf` 改为调 `acceptanceRootFileNamesOf`，`evidenceDirsOf` 改调 `acceptanceFilePathsOf`。 |
| `src/shared/redline-card-plan.ts`（卡片预检） | `acceptanceScopeProblemsOf` 的候选由「带目录/粘连路径」与「共享读者认出的文件」两路合并去重：原有判据一个没放宽，新增的是裸文件名这一类（这正是执行期死锁的入口）。 |
| `tests/channel/goal-supervisor-r11-r14.spec.ts` | 新增 W1/W2/W3 两组用例（7 条）；F1 的两条「没有 `probe.run`」改成「先证有打回、再证没探针」。 |

为什么卡片预检保留了自己那一路「带目录/粘连」的候选：那一路回答的是另一个问题 ——「这个落点写域盖不盖得住」，它可以是目录（`src/a`）、也可以粘连在中文里（`修改src/a.ts`）；共享读者回答的是「这个 token 是不是一个必须存在的文件」。把前者也换成共享读者会把 `src/a` 这类既有能拦的写法漏掉（放宽既有行为），所以两路都问、去重。文件判定本身只有共享模块那一份。

### 9.3 用例名（7 条新增 + 2 处强化）

- `W1a 上一轮探针已全绿 → 改卡 → 越界碰既有单测：不许 scope.auto_approved、scope 不变、无审批文件`
- `W1b 同样条件但卡没被改：仍然自动扩域（反例：现有行为不许被一起改掉）`
- `W2a 「用 Node.js 实现导出」：审计不当路径，导航也不许印出「仓库根目录（Node.js）」`
- `W2b 「产出 report.md」：审计与导航都认`
- `W2c 验收点名 report.md 而写域是 src/**：出卡前就判红（不留执行期死锁）`
- `W3-1 验收永远声明不了绝对路径（绝对路径分支因此被删）`
- `W3-2 F1 的「没有 probe.run」不再空转：先证这一轮确实记了一条打回`
- 强化：`F1 卡被手改：不启动任何探针进程，打回与原来逐字相同`、`F1 探针文件被手改：同样不启动探针进程` 的事件断言

### 9.4 变异证据（先备份 + sha256 核对，跑完还原再核对）

| 变异 | 做法 | 结果 |
| --- | --- | --- |
| **W1** | 去掉 G2 入口新加的 `acceptance.humanOnly !== true` | **红**：`W1a` 在「本轮无法判定，不许改运行台账里的写域」失败（`scope` 被自动并入 `tests/existing.spec.ts`）；`W1b` 仍绿 —— 反例没被一起改掉。还原后 `loop.ts` 哈希回到 `a406e776…ff8934`。 |
| **W2** | 把 `.js` 加回共享白名单（唯一一份，加回即三个读者一起变） | **红（两条）**：`B4` 与 `W2a` 都在 `acceptancePathsOf('用 Node.js 实现导出')` 期望 `[]`、实得 `['Node.js']`。还原后共享模块哈希回到 `dd35f467…954bb2`。 |
| **W2 附** | 卡片预检的候选只留 `pathTokensOf`（即退回「只认带目录」） | **红**：`W2c` 期望判红、实得 `[]`。还原后 `redline-card-plan.ts` 哈希回到 `579579c5…9dd52f`。 |
| **W3** | 把 `auditTask` 的 light 探针列表改回不看闸门 | **红（三条）**：`F1 卡被手改`（哨兵文件出现了）、`F1 探针文件被手改`（`probeResults` 有 `P1`）、`W3-2`（事件里出现 `probe.run`）。 |
| **W3 附（证明旧断言是空转）** | 把 `eventsOf` 改成读一个永不存在的路径（返回 `[]`），保留新断言 | **红（三条）**：两条 F1 与 `W3-2` 都停在「这一轮必须留下一条打回事件」。再在同一份坏读者上把三处断言换回评审看到的旧写法 | **绿（3 passed）** —— 旧写法在事件文件读不到时恒真，正是评审 P3 说的空转。还原后 spec 哈希回到 `ca374281…67af99`。 |

### 9.5 W3-1 二选一：选了「删掉并说明」

理由：`acceptanceFilePathsOf` 的两条正则都以 `[\w.@%+-]` 开头，返回的 token 不可能以 `/` 开头，所以那条绝对路径分支**没有任何输入能让它命中**。补一条「真能命中」的用例只能靠伪造一个读者根本不会返回的字符串（例如直接调内部函数），那是把测试钉在一个产品行为不存在的形状上；删掉分支、在注释里写明「验收声明不了绝对路径」、并用 `W3-1` 把这个前提钉住（绝对路径 token 一律不是路径），比留一条永不执行的代码更诚实。

### 9.6 跑过的门

- `vitest run --project channel`：73 个文件 / **1841 条**全绿（含本次新增 23 条的那个 spec）
- `vitest run --project client-logic`：12 个文件 / **127 条**全绿（卡片那一半也读共享判据）
- `tsc --noEmit` ✅
- `oxlint` ✅（369 files / 88 rules，0 warnings 0 errors）
- 未跑：`build`、全量 `pnpm verify`、全量 `vitest`（按禁则）

### 9.7 留给父会话 / 未收口的

1. **`docs/27` 第 2 行（规则表）现在说的是「`acceptancePathsOf` 一个裁决，审计与导航共用」**：这句话仍然成立（审计侧的名字不变），但判据本体已经搬到 `src/shared/redline-acceptance-paths.ts`，导航与卡片预检也读它。要不要改成指向新模块，归父会话（docs/27 在本轮归父会话）。
2. **`docs/17` 的同一句**（「证据指针从任务自己的验收声明派生，与验收器共用 `acceptancePathsOf`」）：语义没变，只是名字多了共享模块那一层。
3. **已经发出去的老卡不会被卡片预检重判**：W2c 只在出卡前拦。一条已经冻结、验收点名 `report.md` 而写域是 `src/**` 的老卡，执行期仍是「写也红、不写也红」；唯一的操作还是发车人扩域（`requests/`）或改卡重新发车。要不要在审计侧把「验收点名的文件」并进写域（评审建议的那一半），本轮没做 —— 它会把写域悄悄变宽，需要单独决定。
4. **评审 P2 ①（非 UTF-8 证据判绿）** 按分配归父会话，本轮未动。
## 十、processScopeRequests 与闸门的先后（复评那条 P3）

一句话：修好了，但落点和评审建议的「两个出口各加一行」不同 —— 我把 `processScopeRequests` 的**调用**本身挂在同一个闸门上。理由有实测：只加那两个前置条件时，判定表 S1 的「scope 不变 / 无 `scope.approved`」**不成立**，因为批准动作发生在两个出口之前（`processScopeRequests` 自己就会改写域、写 `scope.approved`、把申请文件改写成 approved）。

### 10.1 判定表（oracle，期望值来自你的原话）

| 编号 | 状态 | 期望（你的原话） | 实测 |
| --- | --- | --- | --- |
| S1 | 卡被改 + 一份可自动批准的申请 | 本轮记 humanOnly 打回；scope 不变；无 `scope.approved`；不因「等待人工批准」被挡 | ✅ 全中 |
| S2 | 卡被改 + 一份待人工批准的申请 | 同上（不被 `blockTask` 抢先） | ✅ 全中 |
| S3 | 卡没被改 + 同样申请 | 现有两条行为逐字不变（反例必须保住） | ✅ 两条都绿 |

用例（`tests/channel/goal-supervisor-r11-r14.spec.ts`）：

- `S1 卡被改 + 一份可自动批准的申请：记 humanOnly 打回、scope 不变、无 scope.approved`（工作区故意留空，这样旧实现走「申请刚批完 → 静默 resume」那条路，`humanOnly` 一条都不会被记）
- `S2 卡被改 + 一份待人工批准的申请：不许被「范围变更等待人工批准」抢先`（`.env` 属敏感路径，旧实现会直接 blockTask）
- `S3 卡没被改：两条既有行为逐字不变（反例）`（① 可自动批准 + 空工作区 → 并进写域、不烧 attempt；② 敏感申请 → 仍然 blockTask）

### 10.2 为什么不是「两个出口各加一行」

我按你的写法实现了 M2（调用不变、两个出口各加 `preProbeRejection === undefined`）并跑了一遍：

- S1 **红在「本轮无法判定，不许改写域」**：批准照样发生，`scope` 变成 `['src/**','src/b.ts']`，`scope.approved` 也记了。也就是说 S1 里的两条期望（scope 不变 / 无 `scope.approved`）在 M2 下不成立。
- S2 **红在「申请文件这一轮根本没被处理」**：申请被改写成 `requiresHuman: true` 并记了 `scope.request`。

所以实现的落点是：闸门命中时**根本不调用** `processScopeRequests`，给它的替代值是「什么都没发生」（同一份 state、空事件、空 pending/approved）。两个出口因此自然走不到，不需要再加重复条件（加了也永远为假，是装饰）。申请文件原样留在盘上 —— 卡改回去之后下一轮照常处理，不丢申请。

只改 `loop.ts` 一处判定，`scope.ts` 一个字没动。

### 10.3 一个必须报告的发现：既有夹具 F4 依赖了这个 bug

改完之后 `F4: auto-approving a scope request on an unchanged workspace…` 变红。原因不是产品回归：它的夹具在发车**之后**才把 `probes/T1.json` 换成 C1，按 R14-A 这本身就是「改卡」，而它过去能过，正是靠「静默 resume 抢在打回之前返回」这条 bug。

改法沿用 F5 那条既有先例：把换过的探针定义**一起冻进台账**（`probeSeed` 与 `goalHash` 同时更新，等于模拟「发车时就确认了 C1」）。用例要测的意图（申请刚批完、空工作区 → 静默 resume、不烧 attempt、不叫评估器）逐字未变；产品代码没有为夹具让步。

### 10.4 变异

| 变异 | 做法 | 结果 |
| --- | --- | --- |
| **M1** | 把调用改回无条件 `processScopeRequests(...)` | **红（两条）**：S1 停在「这一轮该记的是那条『只能由发车人处理』的打回」（空工作区被静默 resume，`humanOnly` 没记）；S2 停在「本轮该记的是冻结卡那条打回，不是『等待人工批准』」（被 blockTask 抢先）。S3 仍绿 —— 反例没被一起改掉。还原后 `loop.ts` 哈希回到 `88831581…26bf0`。 |
| **M2** | 按评审建议只给两个出口加前置条件、调用不动 | **红（两条）**：S1 停在「不许改写域」（scope 已变、`scope.approved` 已记）；S2 停在「申请文件这一轮根本没被处理」。**这就是落点改变的实测依据。** |

### 10.5 跑过的门

- `vitest run --project channel`：73 个文件 / **1844 条**全绿（本 spec 26 条，含 S1–S3）
- `tsc --noEmit` ✅；`oxlint` ✅（369 files / 88 rules，0 warnings 0 errors）
- 未跑：`build`、全量 `pnpm verify`、全量 `vitest`（按禁则）；未 commit/push/tag。

### 10.6 未收口（都归父会话）

1. 你的两条 Notes 我都记账、没动：docs/27 洞 9 的措辞你改；`package.json` 被算成验收点名文件是既有口径的延伸。
2. 一条行为边界，明说：闸门命中时申请文件保持 `pending`，所以下一次闸门仍然命中的轮次也不会处理它 —— 这与「这一轮无法判定就什么都别决定」一致；等卡改回去的那一轮会照常批准/转人工。

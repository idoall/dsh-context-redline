# fix-code · 三处代码真洞 + 两处 SSOT/注释 —— 实现报告

任务：修 review-2 的 H1（探针定义读不到被当「没有探针」）、H2（探针定义不进冻结哈希）、
H3（kind 不给执行者看）、H4（create.ts 第二份 kind 判定）、H5（验收条数注释写五实六）。

结论：五条全部改完。`pnpm typecheck` 绿；本轮相关 10 个 spec 文件 **341 条全绿**（含新增 10 条）。
H1/H2 有正例、反例与变异证据；H3 有正例 + 紧挨着的反例（behavior 与旧台账逐字不变）；H4 是纯清理，**变异不红**（如实记录）。
未跑 build、全量 verify、guard-card-lint（按分工）。

## 一、判定表（唯一 oracle，期望值逐条来自分配说明的原句）

| 行 | 输入 / 状态 | 期望（分配说明原句） | 观测点 | 结果 |
| --- | --- | --- | --- | --- |
| H1-a | 台账显示该任务声明过探针（`probes` 或 `requiredProbes` 非空），`probes/<任务>.json` 缺失 | 「验收红，理由说清『探针定义读不到，未知不等于通过』，并给修法（重建运行或补回该文件）」 | `taskAcceptanceOf` + 端到端审计 | 红；理由原文见本节末尾；`missing` 是缺的探针 id |
| H1-b | 同上，但探针文件存在、解析不了 | 同上（「缺失或不可解析」） | 端到端审计 | 红；不再是一个把审计打崩的 `SyntaxError` |
| H1-c | 该任务本来就没有任何探针声明（两个字段都为空），文件也不存在 | 「行为不变」 | `taskAcceptanceOf` | 绿，与改动前同判 |
| H2-a | 卡片没有任何探针 | 「没有探针的老台账哈希逐字不变」 | `guardHashOf` 字面值用例 | `073c61e9…cd1b2` 不变（原有用例继续绿） |
| H2-b | 卡片有探针定义（id+命令/判据+开关+权重） | 「按 kinds 的同一手法加一个可选 probes seed 段」+「加一条硬编码字面值的用例钉住」 | `guardHashOf` 字面值用例 | 新字面值 `67178cf3…9f20`；去掉折入即红（变异 M2） |
| H2-c | 手改（或删除）`probes/<任务>.json` | 「手改探针定义会被『不许改冻结卡』抓到」 | `frozenCardOk` + 端到端 | 判不一致；理由是「探针定义与冻结卡不一致」，并给两条修法 |
| H2-d | 这次改动之前写下的老台账（`tasks.json` 没有 `probeSeed`） | 「哈希仍然只由卡片内容决定」+ 向后兼容 | `frozenCardOk` | 不折探针种子，哈希逐字不变、不追溯 |
| H3-a | 任务 `kind` 是 `docs` / `refactor` | 「TASKS.md 每个任务行渲染 kind」 | `renderTasksMarkdown` | 每行多一条 `- 类型：…（口径）` |
| H3-b | 任务 `kind` 缺省或显式 `behavior` | 「缺省 behavior 用统一口径……推荐只在非 behavior 时显示，减少噪音」 | `renderTasksMarkdown` / 导航 / 任务清单 | 不显示，旧渲染逐字不变 |
| H3-c | 下发给执行会话的任务说明 | 「把 kind 带进去」 | `objectiveOf` + `renderNavigation` | 两处都带上同一句口径 |
| H4 | 卡片声明的 kind 校验 | 「换成既有的 `isTaskKindOf`，别再留两份」 | `create.ts` | 只剩 `isTaskKindOf` 一份读法 |
| H5 | 任务级验收注释 | 「改成六并写清第六条」 | `taskAcceptanceOf` 头注释 | 六条，③④⑥ 写清了新边界；同文件另两处旧计数一并收敛 |

判红时执行者看到的原文（两条，可直接抄进文档）：

```
探针定义读不到：台账记着这条任务声明过 P1，但 probes/T1.json 缺失或解析不了。未知不等于通过。
怎么改：把 probes/T1.json 补回来（内容与发车时确认的探针定义一致），或重建运行重新发车。

探针定义与冻结卡不一致：probes/<任务>.json 被改过（探针的 id、命令或开关都属于冻结卡内容）。
怎么改：把探针文件改回发车时确认的那份，或重建运行重新发车。
```

## 二、台账怎么记「这个任务声明过探针」（先查后改，没有新造字段）

- 发车时 `create.ts` 在同一处、从同一个 `probeMap` 列表写两个字段：
  `probes: probes.map(probe => probe.id)` 与 `requiredProbes: probes.map(probe => probe.id)`。
  之后没有任何路径改写它们（只有读：`loop.ts` 的重跑判定、`milestone.ts` 的必选探针关闭判定、`store.ts` 的渲染）。
- 所以「声明过探针」= 这两个字段的**并集非空**，H1 读的就是它，没有新增字段。
- 既有台账能否区分「没声明」与「丢了」：**能区分到本任务这一侧** —— 声明过的任务两个字段非空，文件丢了就是「声明过但读不到」；
  本来就没探针的任务两个字段是空数组，缺文件不是问题（反例用例钉住）。
- 仍无法区分的一种：**老台账**（本次之前写入、没有 `probeSeed`）里 `probes` / `requiredProbes` 被人手改成空数组。
  这时它与「本来没声明」同形，且没有冻结的探针种子可比对 —— 如实记为保留窗口（见 §六 第 1 条）。

## 三、改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| `src/shared/redline-card-plan.ts` | 新增 `TASK_KIND_LABELS`（三种 kind 的一句话口径）与 `taskKindNoteOf`（执行侧渲染规则：behavior 返回空串）。三个渲染入口读同一份 |
| `src/host/goal-supervisor/schema.ts` | `GuardState.probeSeed?`（发车时冻结的探针定义文本，仅在有探针时写入）；顺手把 `lastAcceptance` 注释里「四条确定性检查」的过期计数改成指向唯一清单 |
| `src/host/goal-supervisor/create.ts` | 新增 `probeSeedOf`（卡片内容 → 规范文本，不含 `confirmedAt` 时钟）；`guardHashOf` 增加可选 `probes` 段（空则不折）；发车时折进 `goalHash` 并写入 `probeSeed`；kind 校验改用 `isTaskKindOf`（H4） |
| `src/host/goal-supervisor/loop.ts` | `taskAcceptanceOf` 新增「声明过探针但定义读不到」判红（排在冻结哈希/零探针之前）+ 两条可执行理由；`frozenCardOk(state, probeSeed?)` 对账冻结定义与磁盘定义；审计按磁盘重算种子；探针文件解析失败不再抛异常；六条注释、模块头与「same four checks」注释收敛 |
| `src/host/goal-supervisor/store.ts` | `TASKS.md` 对非 behavior 的任务多渲染一行类型 |
| `src/host/goal-supervisor/attach.ts` | `objectiveOf` 的任务清单给非 behavior 任务带上类型（这是发给执行会话的那份清单） |
| `src/host/goal-supervisor/anchor.ts` | `renderNavigation` 的任务切换消息（单任务与并行两种形态）带上类型 |
| `tests/channel/goal-supervisor-loop.spec.ts` | 7 条新用例（H1 四条、H2 三条） |
| `tests/channel/goal-supervisor-store.spec.ts` | 1 条（TASKS.md 渲染 kind） |
| `tests/channel/goal-supervisor-attach.spec.ts` | 1 条（发给执行会话的任务清单） |
| `tests/channel/goal-supervisor-anchor.spec.ts` | 1 条（导航消息，单任务 + 并行） |

没碰：`docs/`、`src/host/handoff-skill.ts`、profile、git 历史、任何依赖。

## 四、新增用例（10 条，期望值逐条来自上表）

**loop.spec · describe「探针定义：读不到不许当没有（review P2-4）」**
1. `H1 台账声明过探针、probes/<任务>.json 读不到 → 验收红，说清「未知不等于通过」并给修法`
2. `H1 反例：本来就没声明探针的任务照旧通过（缺文件不是问题）`
3. `H1 端到端：探针文件被删掉的任务不会因为「零探针」被放行`
4. `H1 端到端：探针文件解析不了也是红，而不是一个把审计打崩的异常`

**loop.spec · describe「探针定义进冻结哈希（review P3-5）」**
5. `H2 没有探针的老台账哈希逐字不变；探针定义进种子后哈希改变并被字面值钉住`
6. `H2 手改 probes/<任务>.json → 冻结卡判定不一致；没有 probeSeed 的老台账不追溯`
7. `H2 端到端：改掉探针命令的任务被打回，理由是探针定义与冻结卡不一致`

**store.spec** 8. `H3 TASKS.md 渲染 kind：docs/refactor 多一行，behavior 与旧台账逐字不变`
**anchor.spec** 9. `H3 导航消息带上非 behavior 的类型；behavior 与旧台账逐字不变`
**attach.spec** 10. `H3 发给执行会话的任务清单带上 kind：只有非 behavior 的任务多一段`

（第 9、10 两条是把 H3 的另外两个渲染入口各钉一条。）

## 五、变异证据（改坏实现 → 对应用例红 → 还原变绿，全部实测）

| # | 改坏哪一处 | 哪条变红 | 还原后 |
| --- | --- | --- | --- |
| TDD 起点 | 未实现时 | H1 单元 + H1「删文件」端到端；store 的 H3、attach 的 H3（共 4 条红） | — |
| M1 | `taskAcceptanceOf`：`if (unreadableProbes.length > 0)` → `if (false && …)` | 2 红：`H1 台账声明过探针…读不到 → 验收红`、`H1 端到端：探针文件被删掉…` | 2 绿 |
| M1b | `auditTask`：`readProbeFile(...).catch(() => null)` → 不 catch | 1 红：`H1 端到端：探针文件解析不了…`（`SyntaxError` 从审计里冒出来，正是修复前的行为） | 1 绿 |
| M2 | `guardHashOf` 去掉 `...(seed.probes …)` 折入 | 1 红：`H2 没有探针的老台账哈希逐字不变；探针定义进种子后…字面值钉住` | 1 绿 |
| M3 | `create.ts` 改回 `(SUPERVISED_HANDOFF_TASK_KINDS as readonly string[]).includes(kind)` | **0 红**（create + loop + card-host 三个 spec 152 条全绿） | — |

说明：H3 的三个渲染入口里，`TASKS.md` 与任务清单两条是**先红后绿**；`renderNavigation` 那条是在 grep 导航文案之后补的（实现已就位），它没有独立的「实现前红」记录。

M3 的解释：两个读法行为完全一致（同一个词表、同一个字符串比较），所以**这条只是清理、没有守卫**——不是「有守卫但没触发」，是这两份写法在运行期不可区分。要让它变红需要引入「词表被改成非字符串数组」这类没人会做的改动，不值。

## 六、未解决 / 有意保留的边界

1. **老台账的探针定义仍不受哈希保护**：本次之前写入的 `tasks.json` 没有 `probeSeed`，不折种子（与 `taskTable` 的向后兼容同口径）。老运行里手改探针文件不会被抓。新运行（有探针）全部受保护。
2. **老台账 + 探针文件丢了的运行现在会停在 IN_PROGRESS**：这是要的（红），但插件不会自动修——探针定义只能来自人确认过的卡，插件编一份就是伪造。理由文案给了两条人工修法。
3. **`probeSeed` 是新增的可选字段**（只在卡片有探针时写入）。仓库内对 `tasks.json` 的键断言/整对象比较全部跑绿；外部消费者若做严格键集合断言会看到它。
4. **里程碑材料仍不渲染 kind**：本条的 oracle 是「执行会话看得到的地方」，我落在 `TASKS.md`、发给执行会话的任务清单、任务切换导航三处。判官材料（`milestone.ts` 的 facts）没加——那是评审者视角，加不加是另一条需求。
5. **`docs/` 未改**（不在我的范围）：`docs/17` §3 的「五条」、`docs/27` 第 16 行的探针文件边界仍需父会话同步；代码侧注释已不再复制计数，只指向唯一清单。
6. **没跑 build / 全量 verify / guard-card-lint**（按分工）；`guard-card-lint` 跑 `lib/` 产物，与本次源码改动无关，父会话串行 gate 会覆盖。

## 七、双视角审查

**视角一（对着需求）**：H1–H5 逐行落成上表与用例；H1 的「缺失」「不可解析」「没声明」三种状态各有钉子；H2 的「老字面值不变」「新字面值被钉」「手改即红」「老台账不追溯」四侧都在；H3 三个渲染入口都带上 kind 且 behavior 逐字不变；H4 只剩一份读法；H5 的注释不再复制计数。

**视角二（对着实现：需求没要求、但代码做了的）**

- `frozenCardOk` 多了第二个参数 `probeSeed`；对**冻结过探针**的台账省略它会返回 false（fail-closed）。仓库里唯一的调用方 `taskAcceptanceOf` 一定会传，所以这是有意的「未知不等于通过」，不是遗留的坑。
- 审计现在每次读**全部任务**的 `probes/<任务>.json` 来重算运行级种子（N 个小文件）。理由：冻结卡是运行级事实，只读当前任务那份复现不出同一个哈希。
- 探针文件解析失败从「抛异常」改成「判红并说清怎么修」：这是 H1 原句「缺失或不可解析」要求的，但确实改变了失败形态（以前那一刻审计没有台账判定）。
- `taskKindNoteOf` 是需求没点名的第三份收敛：三个渲染入口如果各自拼文案，「显示哪些 kind、用哪句话」很快会分成三份。
- schema 的 `lastAcceptance` 注释与 loop 模块头是 H5 的顺带（同一事实的第三、第四份计数），只是注释。

## 八、验证记录

```
pnpm typecheck
  → exit 0
./node_modules/.bin/vitest run \
    tests/channel/goal-supervisor-loop.spec.ts tests/channel/goal-supervisor-store.spec.ts \
    tests/channel/goal-supervisor-attach.spec.ts tests/channel/goal-supervisor-anchor.spec.ts \
    tests/channel/goal-supervisor-create.spec.ts tests/channel/goal-supervisor-gates.spec.ts \
    tests/channel/goal-supervisor-v2-determinism.spec.ts tests/channel/goal-supervisor-status.spec.ts \
    tests/client-logic/supervisor-status.spec.ts tests/channel/goal-supervisor-channel.spec.ts
  → 10 files, 341 tests passed
```

（`goal-supervisor-gates.spec.ts` 的「TASKS.md adds exactly one line, leaving every legacy byte untouched」继续绿：kind 只对非 behavior 多一行，旧台账逐字不变。）

---

# R12（第二轮）· 预热工作树的软链让「插件自己的依赖闭包」判不进

结论：改完。本 worktree 里 `tests/host/version.spec.ts` + `tests/host/index.spec.ts` **34 条全绿**
（原 32 条 + 2 条新用例）；`pnpm typecheck` 绿、`pnpm lint` 0 warning / 0 error。

## R12-1 复现与实测路径（不是推断）

改之前在本 worktree 跑这两份 spec：**3 条红**，与 lead 的取证一致：

- `version.spec`「discards a witness inside this package own closure…」：期望 home 的 `0.1.1-rc.2`，得到 `0.1.5-rc.1`；
- `version.spec`「the default running anchor discards this package own devDependencies」：期望 `undefined`，得到 `0.2.3-alpha.4`；
- `index.spec`「a below-baseline harness gets the fallback units…」：期望 `unsupported = { current: '0.1.1-rc.2', … }`，实际 `undefined`（闸门没被触发）。

实测到的三个路径（`node --input-type=module` 直接打印）：

```
cwd (pluginRoot)      = <worktree>
realpath(pluginRoot)  = <worktree>            # 根本身不是软链
realpath(pluginRoot/node_modules) = <source>/node_modules   # 预热建的软链指向源检出
witness (dsh-session) = <source>/node_modules/.pnpm/@deepseek-ai+dsh-session@0.2.3-alpha.4…/lib/index.js
```

所以：**只把 `realpath(pluginRoot)` 加进判定修不掉这里** —— 根的真实路径还是 worktree。
真正同一个树的是「这个包自己的依赖目录」的真实位置（`<source>/node_modules`）。
因此 `closureRootsOf` 收了三个根：字面根、`realpath(pluginRoot)`、`realpath(pluginRoot/node_modules)`。
第三条不是新语义：依赖闭包本来就是「从 pluginRoot 的 node_modules 解析到的东西」，只是它这次落在软链另一头。

## R12-2 判定表（期望值逐条来自 lead 的 V1–V4 原句）

| 行 | 输入 / 状态 | 期望（lead 原句） | 观测点 | 结果 |
| --- | --- | --- | --- | --- |
| V1-a | pluginRoot 是软链（`link → real`），证人由真实目录解析出来 | 「仍然判为『插件自己的闭包』并丢弃」 | `detectHarnessVersion` + 临时目录 | 丢弃，回落到 home 的 `0.1.1-rc.2` |
| V1-b | 反向拼写：根是真实目录，加载器交回软链路径 | 同一棵树仍算闭包 | 同上 | 丢弃（`realpath(证人)` 那一半） |
| V1-c | 本 worktree 的真实形态：根不是软链、`node_modules` 是软链 | 32 条 host 用例真的转绿 | 两份 spec | 34/34 绿 |
| V2 | 正常目录（无软链） | 「行为逐字不变」 | 原 32 条 + V1 的无软链对照断言 | 全绿，判定与改动前同 |
| V3 | `realpath(pluginRoot)` 拿不到（不存在/无权限） | 「退回现有判定，不抛异常、不把任何证人当可信（不新增信任）」 | 不存在的根 + 真实证人 | 不抛；根外的证人按字面判定照旧被信任（`0.9.9-closure`），写在根字符串下面的证人照旧丢弃 |
| V4 | 证人路径本身不可解析 | 「与现有行为一致（该丢的丢，不该丢的不丢，别新造拒绝）」 | `realpath(证人)` 抛错 → 保留字面判定 | 原「classifies the plugin root and its parent」等用例逐字全绿 |

## R12-3 改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| `src/host/version.ts` | 新增 `closureRootsOf`（字面根 + 根的真实位置 + 依赖目录的真实位置；不可解析的根直接跳过 = V3）与 `isOwnClosureWitness`（先字面判、再把证人 realpath 后对各真实根判；证人不可解析时保留字面判定 = V4）；`probeRunningTree` 只把调用点换成它；模块头补一句「按真实位置也比较」。这是本次唯一的产品代码改动 |
| `tests/host/version.spec.ts` | 2 条新用例（V1 / V3），全部 hermetic：临时目录里造真实包树 + `symlinkSync`，不读本机 `node_modules` 布局；同目录的兄弟包写成无版本的影子，避免 NODE_PATH 环境把答案换掉 |

## R12-4 新增用例

1. `V1 a symlinked plugin root still discards the witness it really contains`（三条断言：无软链对照、根是软链、证人经软链拼回；全部期望 home 的 `0.1.1-rc.2`）
2. `V3 an unresolvable plugin root degrades to the raw judgment (no throw, no new verdict)`（不存在的根不抛、证人的 `0.9.9-closure` 照旧被信任；根字符串底下的证人照旧丢弃）

## R12-5 变异证据（实测）

| # | 改坏哪一处 | 哪条变红 | 还原后 |
| --- | --- | --- | --- |
| R12 起点 | 未改实现（本 worktree 原状） | 3 红：`index.spec` 基线闸门 1 条 + `version.spec` 2 条 | — |
| M4a | `closureRootsOf` 不加入任何真实根（只留字面根）＝「把 realpath 那一半去掉」 | 4 红：V1 + 原来那 3 条 | 4 绿 |
| M4b | 只留字面判定、去掉「证人 realpath」那一半 | 1 红：V1（反向拼写那条断言） | 1 绿 |
| M5 | 降级分支从「跳过」改成「直接抛」`realpathSync` 的错 | 7 红：V3 + 6 条把不存在的根当 pluginRoot 的既有用例（它们原来靠「拿不到真实路径就退回字面判定」保持绿） | 全绿 |

## R12-6 说明 / 边界

1. **比 lead 示例多了「依赖目录的真实位置」这一根**：`realpath(pluginRoot)` 单独修不掉本 worktree 的 3 条红（实测根的真实路径还是 worktree）。这不是放宽——它让更多证人被丢弃（更严的一侧），并且依赖目录的字面位置本来就在字面根之下，正常安装里是同一个根。
2. **降级方向沿用现有判定**：根的真实位置拿不到时只做字面比较（不抛、不新造拒绝、也不因 realpath 失败而新增信任）。所以 V3 用例断言的是「不存在的根 → 根外证人按既有规则照旧被信任」，不是「吞掉证人」——这与 V2「正常目录行为逐字不变」是同一句话。若 lead 的原意是「拿不到真实路径就一律不认（返回 undefined）」，那是另一行判定、会改变 V2 的「逐字不变」，我没有自己加。
3. **没有改「谁算 harness 证人」**：只改「哪些根属于插件自己的闭包」；探针包顺序、manifest 读取、home 锚点、fail-open 终点都没动。
4. 源检出那份 32 条的等价性没有被单独重跑（我的改动只在 worktree 里）：但真实路径对真实路径时 `realpath` 是恒等、依赖目录真实位置就在根之下，判定与改动前相同；worktree 里的 34 条与无软链对照断言覆盖了这一侧。

## R12-7 验证记录

```
./node_modules/.bin/vitest run tests/host/version.spec.ts tests/host/index.spec.ts
  → 2 files, 34 tests passed   （改之前：2 files, 3 failed | 29 passed）
pnpm typecheck                → exit 0
pnpm lint                     → 0 warnings / 0 errors（367 files）
```

---

# review-1 修复 · 代码侧五条（W1–W5）

结论：五条全部改完。`pnpm typecheck` EXIT=0；`pnpm lint` 0 warning / 0 error（367 files）；
五个相关 spec（loop / anchor / create / store / attach）**232 条全绿**，另跑三个相邻 spec
（gates / v2-determinism / dsh-prepare）**62 条全绿**。未跑 build、全量 verify 与 `guard-card-lint`
（按分工：后者跑 `lib/` 产物，等父会话 build）。

## 一、判定表（期望值逐条来自 lead 分配说明的原句）

| 行 | 输入 / 状态 | 期望（lead 原句） | 观测点 | 结果 |
| --- | --- | --- | --- | --- |
| W1a | 零探针 refactor 走 `prepare` | 「抛错、零写盘、错误文案与 CLI 逐字相同」 | `prepareGuardRun` + 目录快照 | 抛错；`error.message === cardPlanProblemsOf(...)` 的那条 message；目录逐项未变 |
| W1b | refactor 带一条探针 | 「正常建台账」 | `prepareGuardRun` | 台账 `kind=refactor`、`probes=['P1']` |
| W1c | behavior 零探针 | 「不受影响」 | `prepareGuardRun` | 正常建台账 |
| W2a | docs 卡只改 `docs/**.md` 与 `evidence/` | 「绿」 | `taskAcceptanceOf` | 绿（含非 .md 的 `evidence/*.json`） |
| W2b | docs 卡改 `scripts/x.mjs` | 「红并点名」 | `taskAcceptanceOf` | 红；reason 点名 `scripts/x.mjs`，`missing=[]` |
| W2c | docs 卡改 `package.json` | 「红」 | `taskAcceptanceOf` | 红；reason 点名 `package.json` |
| W2d | behavior 任务改同样路径 | 「绿（对照）」 | `taskAcceptanceOf` | 绿 |
| W3a | 只写证据被打回 | 「导航只显示『只改了 evidence/…』这类原因，不出现『只补这一项』」 | 真判定 + `renderNavigation` | 无 `差这一项` / `只补`；不列 `evidence/t1/report.md`；`missing=[]` |
| W3b | docs 越界被打回 | 「同上并点名路径」 | 真判定 + `renderNavigation` | 无 `差这一项` / `只补`；点名 `scripts/x.mjs`；`missing=[]` |
| W4a | `probes` 是对象 / 字符串 / 数字 | 「红且不抛」 | 端到端 `attachSupervisor` handler | 3 种都红、都不抛；reason 含『探针文件形状不对』与 `probes/T1.json` |
| W4b | 探针文件缺失 | 「仍走既有判红」 | 既有 H1 两条 | 仍红（`探针定义读不到`） |
| W4c | 合法数组 | 「正常」 | 端到端审计 | 任务 DONE |
| W5a | 改 T2 的探针文件、审计 T1 | 「文案点名 T2」 | 端到端审计 | reason 含 `任务 T2 的探针文件被改过`，不含 T1 |
| W5b | 改 T1 | 「点名 T1」 | 端到端审计 | reason 含 `任务 T1` |
| W5c | 4 条任务都改 | 「最多列 3 条再『等 N 条』」 | 端到端审计 | `任务 T1、T2、T3 等 4 条的探针文件被改过` |

## 二、最终文案（执行者会看到的那几句）

- 标签（`TASK_KIND_LABELS.docs`，SSOT，只有这一份）：`docs：只写文档与证据，改动只能是 .md 或落在 evidence/ 里`。
- docs 越界：`声明与事实不符：这条任务写着 kind:'docs'（只写文档与证据，改动只能是 .md 或落在 evidence/ 里），但有 N 条改动不是文档：<路径>。怎么改：要么把卡里这条任务的 kind 改回 'behavior'（它动了非文档文件，要按改行为写验收）；要么把这些改动挪进 .md 文档，或把证据放进 evidence/（非文档的产物不属于只写文档的任务）。`
- 只写证据（尾部随 W2 更新）：`…要么在卡里把这条任务声明成 kind:'docs'（只写文档与证据，改动只能是 .md 或落在 evidence/ 里），把文档写成 .md（例如 docs/…）`。
- 探针形状：`探针文件形状不对（任务 T1）：probes/T1.json 能解析，但里面的 probes 不是数组，没法当成探针定义来读。未知不等于通过。怎么改：把 probes/T1.json 改回发车时确认的那份（probes 是数组），或重建运行重新发车。`
- 探针种子：`探针定义与冻结卡不一致：任务 T2 的探针文件被改过（探针的 id、命令或开关都属于冻结卡内容）。怎么改：把探针文件改回发车时确认的那份，或重建运行重新发车。`（多条时为 `任务 T1、T2、T3 等 4 条的探针文件被改过`）
- 导航（`missing: []` 且至少一条打回）：`下一步：让子会话按上面「没过」那条的原因改（原因里已经写了怎么改）；不要为了变绿去删测试或改探针。改完等我再跑一遍。`

## 三、改了哪些文件（只列本轮我加的）

| 文件 | 改了什么 |
| --- | --- |
| `src/shared/redline-card-plan.ts` | `TASK_KIND_LABELS.docs` 与新语义一致；新增唯一白名单 `isDocsTaskChangeAllowed`（`.md` 或 `evidence/` 下）。 |
| `src/host/goal-supervisor/create.ts` | `prepareGuardRun` 在第一次写盘前调用同一个 `cardPlanProblemsOf`，只把 `task.refactor.probe` 变成拒绝；message 原样透传。 |
| `src/host/goal-supervisor/loop.ts` | docs 闸机改用白名单（删掉 `CODE_SCOPE` 黑名单）；两类失败 `missing: []`；`probeFileShapeReason`；`probeSeedGroupsOfStore` 形状感知读取；`probeChangedTaskIdsOf` 逐行定位；reason 引用 `TASK_KIND_LABELS.docs`；只写证据的修法改为『把文档写成 .md』。 |
| `src/host/goal-supervisor/store.ts` | 新增 `ProbeFileState` / `readProbeFileState`（missing / unreadable / malformed / ok），形状校验只在读取处一份；`readProbeFile` 改为委托它。 |
| `src/host/goal-supervisor/anchor.ts` | 打回导航：有 reason、无 missing 时显示 reasonStep，不再叫模型补多改的路径。 |
| `tests/channel/goal-supervisor-create.spec.ts` | W1a–W1c。 |
| `tests/channel/goal-supervisor-loop.spec.ts` | W2a–d、W4a（3 种形状）+ W4c、W5a–c；E2b/E3 的 `missing` 断言改为空。 |
| `tests/channel/goal-supervisor-anchor.spec.ts` | W3a/W3b（先跑真判定 `taskAcceptanceOf`，再渲染导航）；docs 标签断言更新。 |
| `tests/channel/goal-supervisor-store.spec.ts` / `goal-supervisor-attach.spec.ts` | docs 标签文案断言随 SSOT 更新。 |

没碰：`docs/**`、`AGENTS.md`、`src/host/handoff-skill.ts`、`docs/27`、git 历史、依赖。

## 四、用例名

- create：`W1a 零探针 refactor 走 prepare → 抛错、零写盘、文案与 CLI 逐字相同`、`W1b 有探针的 refactor → 正常建台账`、`W1c behavior 零探针 → 不受影响`
- loop：`W2a docs 卡只改 .md 与 evidence/（含非 .md 证据）→ 通过`、`W2b docs 卡改 scripts/x.mjs → 判红并点名违规路径`、`W2c docs 卡改 package.json → 判红`、`W2d 对照：behavior 任务改同样的路径 → 通过`
- loop：`W4a probes 是对象/字符串/数字 → 判红且不抛，理由说清形状不对`（3 条）、`W4c 合法数组 → 正常（对照）`
- loop：`W5a 改 T2 的探针文件、审计 T1 → 文案点名 T2`、`W5b 改 T1 → 点名 T1`、`W5c 超过 3 条 → 列前 3 条再「等 N 条」`
- anchor：`W3a 只写证据被打回：导航只显示原因，不叫模型去补它刚写完的文件`、`W3b docs 越界被打回：…`

## 五、变异证据（全部实测，改坏 → 跑 → 还原变绿）

| # | 改坏哪一处 | 哪条变红 | 还原后 |
| --- | --- | --- | --- |
| TDD 起点 W1 | 未加 prepare 复核 | W1a（『零探针的 refactor 不许落盘』失败） | 3/3 绿 |
| TDD 起点 W2 | 未改 docs 闸机 | W2b、W2c | 4/4 绿 |
| TDD 起点 W3 | 未改导航 | W3a、W3b（出现『差这一项』） | 2/2 绿 |
| TDD 起点 W4 | 未做形状校验 | 3 条 W4a（`TypeError: probes.filter is not a function` / `group.probes.map is not a function`） | 4/4 绿 |
| TDD 起点 W5 | 未点名 | W5a、W5b、W5c（只有 `probes/<任务>.json`） | 3/3 绿 |
| M1 | 删掉 prepare 里的 `cardPlanProblemsOf` 调用 | W1a（1 failed） | 3 绿 |
| M2 | docs 判定退回『只挡 `src/**`、`tests/**`』 | W2b、W2c（2 failed；W2a/W2d 仍绿） | 4 绿 |
| M3 | 把违规路径塞回 `missing` | W3a、W3b（2 failed；另 loop 的 E2b/W2b `missing=[]` 断言也会红） | 2 绿 |
| M4 | `readProbeFileState` 跳过形状校验 | 3 条 W4a（3 failed，异常重新冒到 handler） | 4 绿 |
| M5 | `probeChangedTaskIds` 恒为 `[]` | W5a、W5b、W5c（3 failed） | 3 绿 |

如实记一处返工：W3 的两条用例最初是手写一份 `lastAcceptance` 再渲染导航，M3 跑出来**不红**——
渲染层看不出 `missing` 是怎么来的，等于在测装饰。改成先调 `taskAcceptanceOf` 拿真实判定、
再渲染导航后，M3 才红。修复前的那次『变异不红』保留在这里，不当作已通过。

## 六、边界 / 未解决

1. **文档侧还有三处旧口径，不在我的清单内**：`AGENTS.md:12`（`a kind:docs task touching no src/** or tests/**`）、
   `src/host/handoff-skill.ts:228`（`docs 不改 src/**、tests/**`）、`docs/27` 第 4 行。新语义是
   「每条改动只能是 `.md` 或落在 `evidence/` 里」。父会话/文档侧需按新标签同步；我没有越界改。
2. **W1 只把 `task.refactor.probe` 变成拒绝**：`cardPlanProblemsOf` 同时会算写域重叠、carryIn 冲突等，
   那些已有各自的门，若一并在 prepare 抛错就是扩大需求范围。这里用同一个纯函数、只取这一条码。
3. **W4 只校验到「`probes` 是数组且每条有 string id」**：评审建议的就是这个粒度；spec 内部形状
   （weight/spec/enabled 缺失）仍会在运行探针时暴露，没有顺手加严。
4. **`missing` 语义变化**：`TaskAcceptance.missing` 现在只放「还没做的项」；两类失败返回 `[]`。
   仓库内所有读它的地方（导航、`lastAcceptance`、stall 签名）都按通用数组处理，无类型变化。
5. **`guard-card-lint` 未跑**：它跑 `lib/` 产物，本轮只改源码；等父会话 build 后串行 gate 覆盖。
6. **未跑全量**：按禁则没跑 `pnpm verify` / 全量 `vitest run`，留给合并前的父会话。

## 七、双视角审查

**视角一（对着需求）**：W1–W5 逐行落成上表；每条都有正例与反例；W2 的标签只改 `shared` 一处、
reason 直接引用它；W3 的两类失败 `missing=[]` 且改法在 reason；W4 三种形状都不抛；W5 点名最多 3 条。

**视角二（对着实现，需求没要求但代码做了的）**：

- `probeSeedGroupsOfStore` 现在一次读全部任务的探针文件并回传形状集合，审计那一处不再单独读当前任务；
  这是 W4+W5 共用的同一份磁盘事实，避免两次读盘给出两个答案。
- `probeChangedTaskIdsOf` 解析冻结种子文本的 `${taskId}:` 行前缀，不新增台账字段、不改冻结哈希；
  旧台账没有 `probeSeed` 时整条不触发（与既有向后兼容同口径）。
- `readProbeFile` 保留原签名（返回 `TaskProbeFile | null`），只是内部改走 `readProbeFileState`；
  外部消费者行为不变。
- 导航对「完全没有 recorded failure」的旧路径仍用旧文案（`rejected.length === 0`），历史消息逐字不变。

## 八、验证记录

```
pnpm typecheck → EXIT=0
pnpm lint      → 0 warnings / 0 errors（367 files）
./node_modules/.bin/vitest run \
  tests/channel/goal-supervisor-loop.spec.ts tests/channel/goal-supervisor-anchor.spec.ts \
  tests/channel/goal-supervisor-create.spec.ts tests/channel/goal-supervisor-store.spec.ts \
  tests/channel/goal-supervisor-attach.spec.ts
  → 5 files, 232 tests passed
./node_modules/.bin/vitest run tests/channel/goal-supervisor-gates.spec.ts \
  tests/channel/goal-supervisor-v2-determinism.spec.ts tests/channel/goal-supervisor-dsh-prepare.spec.ts
  → 3 files, 62 tests passed
```

## 九、review-2 收口（fix-code3 · S1 + S2）

范围：review-2 新发现第 3、4 条（代码侧那两条）。文档侧两条父会话已改完，本轮没动文档。
写域：`src/host/goal-supervisor/loop.ts`、`src/host/goal-supervisor/anchor.ts`、
`src/host/goal-supervisor/schema.ts`（只加一个可选字段的类型）、两个 spec、本报告。
没 commit、没跑 build、没跑全量 verify。

### 9.1 判定表（期望值逐条来自分配说明原文）

| 行 | 输入 / 状态 | 期望（分配说明原句） | 观测点 | 结果 |
| --- | --- | --- | --- | --- |
| S1a | 非 docs 任务，改动全在 `evidence/` 里 | 「非 docs 任务：保持现有文案（改代码，或声明 docs）」 | `taskAcceptanceOf().reason` 逐字比对 | 绿：逐字等于改动前那句 |
| S1b | `kind:'docs'` 任务，改动全在 `evidence/` 里 | 「改法只有一个：把文档写成 `.md` 文件（或把这条改动移出本任务）」+「文案**不含**「声明成 docs」，且含「.md」」 | 同上，外加 `doesNotMatch(/声明成/)` | 绿：只说越过 docs 白名单、要写成 `.md` |
| S1c | 正常任务（缺 kind 的老台账 / 显式 behavior / 通过） | 「正常任务文案逐字不变」 | 同上 | 绿：老台账与 behavior 同句；通过句仍是「确定性检查全部通过」 |
| S2a | 冻结卡被手改（目标被换掉，哈希对不上） | 「missing 置空、原因写清『冻结卡被改动，本次运行已停』，导航的下一步是『把卡改回冻结时的内容后重新发车』」+「导航不出现哈希串、不出现『只补这一项』」 | `taskAcceptanceOf` + `renderNavigation` | 绿：`missing=[]`、`runStopped=true`；导航里没有哈希、没有「差这一项 / 只补」 |
| S2b | 混合批次：一条 docs 越界 + 一条只写证据 | 「两条各拿自己原因的下一步」 | `renderNavigation` | 绿：两条各一行「下一步（T1）/（T2）」 |
| S2b2 | 混合批次：一条真缺证据文件 + 一条 docs 越界 | 「同一批里两类失败并存时，每条打回各拿自己那句」 | 同上 | 绿：只有真缺的那条说「只补这一项」 |
| S2c | 单一任务，验收点名的证据文件缺失 | 「仍显示『差这一项』与『只补这一项』（反例，别把真缺失的提示也改掉）」 | 同上 | 绿：两句都在，且不出现运行级文案 |

### 9.2 改了什么

**S1（`loop.ts` 的 `noRealChangeReason`）**：判定本身不变（只写证据照旧判红），只把「怎么改」按
`taskKindOf` 分叉。非 docs 那句逐字保留；docs 那句改成「这条任务的 kind 就是 'docs'……它越过的是
docs 的白名单：只落了证据、没有 `.md` 文档。怎么改：把文档写成 `.md` 文件……或者把这条改动移出本任务」。
没有第二份判定：白名单仍是 `isDocsTaskChangeAllowed`，标签仍是 `TASK_KIND_LABELS.docs`。

**S2（`loop.ts` 冻结卡分支 + `anchor.ts`）**：

- 冻结卡不一致按**运行级**失败收：`missing: []`（不再塞 64 位哈希）、新增 `runStopped: true`、原因写
  「冻结目标卡哈希已变：冻结卡被改动，本次运行已停。怎么改：把卡改回冻结时的内容后重新发车……」；
  探针文件被改那条同样补一句「冻结卡被改动，本次运行已停」。
- 导航不再按批聚合：每条打回自己决定「下一步」—— 有 `missing` → 「只补上面……差这一项」；没有
  `missing` → 「按上面『没过』的原因改」；`runStopped` → 「冻结卡被改动，本次运行已停，这条不交给
  子会话去补。把卡改回冻结时的内容后重新发车」。
- 单条打回时这句话与旧文案逐字相同（历史导航不变）；多条打回时每句点名任务，否则两句「下一步」
  指着不同的「上面」。
- `schema.ts` 只给 `lastAcceptance` 加一个可选字段 `runStopped?: true`：导航要能分辨「这条是运行级失败」，
  否则只能去猜原因字符串。旧台账没有这一位，读成「否」，字节与判读都不变。

### 9.3 用例

新增（loop）：`S1a 非 docs 任务只写证据：仍旧给「改代码」或「声明成 docs」两条路，文案逐字不变`、
`S1b docs 任务只写证据：不再叫它去声明 docs，只叫它把文档写成 .md`、
`S1c 正常任务文案逐字不变：缺 kind 的老台账与显式 behavior 同句，通过句不变`；
改名一条：`E2b 判定不按 kind 分叉：docs 卡只写证据同样判红（改法另按 kind 分叉，见 S1b）`；
收紧一条：`a hand-edited goal card is rejected before any probe is trusted`（`missing` 由 `[goalHash]` 改成 `[]`，
并断言理由里不许出现那串哈希、`runStopped === true`）。

新增（anchor）：`S2a 手改冻结卡：导航不出现哈希串，也不叫它「只补这一项」`、
`S2b 混合批次（docs 越界 + 只写证据）：两条各拿自己那句下一步`、
`S2b2 混合批次（真缺证据 + docs 越界）：只有真缺的那条说「只补这一项」`、
`S2c 真的缺证据文件：仍旧「差这一项」+「只补上面差这一项」`。
S2 这组打回全部由 `taskAcceptanceOf` 的真判定造出来，不是手写 `lastAcceptance`（否则渲染层看不出
`missing` 是怎么来的）。

### 9.4 变异（跑过，还原后复跑）

| 变异 | 哪条变红 | 还原后 |
| --- | --- | --- |
| M-S1 去掉 kind 分叉（docs 也走「声明成 docs」那句） | S1b（1 failed；`/越过的是 docs 的白名单/` 不匹配）；S1a/S1c 按设计仍绿（它们钉的是「不变」那一半） | 4 / 4 绿 |
| M-S2a 把 `state.goalHash` 塞回 `missing` | S2a（`deepEqual([], [哈希])` 失败）；loop 那条端到端冻结卡用例同样红 | 33 / 33 绿 |
| M-S2b 导航退回「按批聚合」（整批只看有没有任意一条 `missing`） | S2b、S2b2（2 failed：整批只出一句，且 docs 越界那条拿到「只补」）；S2a、S2c 绿 | 4 / 4 绿 |

如实记一处：S2b 的组成（docs 越界 + 只写证据）本身两条 `missing` 都是空，旧代码在这句话上给的是
「按原因改」，并不算说错 —— 它变红靠的是另一处差异：旧实现整批只出一句、且不点名任务。
真正被「按批聚合」打偏方向的是 S2b2 里那条 docs 越界（它收到「只补上面差这一项」）。
两条用例都留着：S2b 钉「每条各拿一句」，S2b2 钉「方向不许反」。

### 9.5 实际看到的导航（S2a / S2b2，逐字）

S2a（手改冻结卡）：

```
【督导导航 · 验收打回】
当前任务：T1 | 状态落盘
本任务验收：文件存在；测试通过
本任务允许改：src/host/goal-supervisor
没过（T1）：冻结目标卡哈希已变：冻结卡被改动，本次运行已停。怎么改：把卡改回冻结时的内容后重新发车（删掉这次运行、重新发车），不要按被改过的卡继续改代码。
下一步：冻结卡被改动，本次运行已停，这条不交给子会话去补。把卡改回冻结时的内容后重新发车。
记录和证据位置（要用时再打开文件看，别整段贴回来）：
- T1：验收没有点名任何文件，不需要额外造证据；确实要落文件就放在允许改的路径里。笔记：docs/guard/20261124-demo/tasks/T1/notes.md
有问题不要问人：按现有证据和合理假设继续；确实做不下去，就把原因写进上面的笔记文件，然后停下等督导。
```

S2b2（真缺证据 T1 + docs 越界 T2）：

```
【督导导航 · 验收打回】
并行在途 2 条：T1、T2
- T1 | 状态落盘 | 允许改：src/host/goal-supervisor
- T2 | 写文档 | 类型：docs（只写文档与证据，改动只能是 .md 或落在 evidence/ 里） | 允许改：src/host/goal-supervisor
没过（T1）：验收项对应的证据文件缺失或为空
差这一项：evidence/t1/report.json
下一步（T1）：让子会话只补上面 T1 那条「差这一项」，只改允许改的路径里的真实代码；不要为了变绿去删测试或改探针。改完等我再跑一遍。
没过（T2）：声明与事实不符：这条任务写着 kind:'docs'（只写文档与证据，改动只能是 .md 或落在 evidence/ 里），但有 1 条改动不是文档：scripts/x.mjs。怎么改：要么把卡里这条任务的 kind 改回 'behavior'（它动了非文档文件，要按改行为写验收）；要么把这些改动挪进 .md 文档，或把证据放进 evidence/（非文档的产物不属于只写文档的任务）。
下一步（T2）：让子会话按上面 T2 那条「没过」的原因改（原因里已经写了怎么改）；不要为了变绿去删测试或改探针。改完等我再跑一遍。
记录和证据位置（要用时再打开文件看，别整段贴回来）：
- T1：把验收点名的文件写到 evidence/t1/；笔记：docs/guard/20261124-demo/tasks/T1/notes.md
- T2：验收没有点名任何文件，不需要额外造证据；确实要落文件就放在允许改的路径里。笔记：docs/guard/20261124-demo/tasks/T2/notes.md
有问题不要问人：按现有证据和合理假设继续；确实做不下去，就把原因写进上面的笔记文件，然后停下等督导。
```

### 9.6 验证

```
pnpm typecheck → EXIT=0
pnpm lint      → 0 warnings / 0 errors（367 files）
./node_modules/.bin/vitest run --project channel \
  tests/channel/goal-supervisor-anchor.spec.ts tests/channel/goal-supervisor-loop.spec.ts
  → 2 files, 152 tests passed
./node_modules/.bin/vitest run --project channel
  → 72 files, 1809 tests passed   （顺带确认没有别的 spec 依赖旧文案）
```

没跑：`pnpm verify`、`pnpm test`、`pnpm build`、`guard-card-lint`（按禁则留给父会话）。
文档侧没动：`docs/12`、`docs/17`、`docs/27` 里没有与这两处直接相关的旧口径（`docs/12` 里「缺什么写进台账」是通用描述，冻结卡这一类没有「缺」，按原因写）。若评审认为「运行级失败」
该在 `docs/17` §3 补一句，那属于文档侧清单。

## 十、review-3 残留（T1 + T2 + T3）

范围：review-3 定向复评采纳的 1 条 P3 + 2 条 nit。判定、`missing: []`、导航结构都没动，只改文案与
「差这一项」那一行的前缀。写域不变：`loop.ts`、`anchor.ts`、`schema.ts`、两个 spec、本报告。

> 注意：第九节 9.5 里那段导航是 review-3 之前的原文（含「本次运行已停」），本次已改口令，**以本节为准**。

### 10.1 判定表（期望值来自 lead 原句）

| 行 | 输入 / 状态 | 期望（lead 原句） | 结果 |
| --- | --- | --- | --- |
| T1 | 冻结卡被手改（跑起来以后会一轮轮审计下去） | 「把运行级那句改成不承诺停机的事实陈述，例如『冻结卡被改动，这条任务按卡无法通过验收；把卡改回冻结时的内容后重新发车』」+「绝不允许再出现『本次运行已停』」 | 绿：理由与导航都只说「按卡无法通过验收」，两处都 `doesNotMatch(/已停/)` |
| T2 | docs 任务只写证据 | 「改成『删掉这份只当证据的改动，把产出写成 docs/ 下的 .md』」 | 绿：第二条改法可执行，且断言不再出现「移出本任务」 |
| T3 | 多条打回并存 | 「scoped（>1 条）时在那一行前面带上 `（T1）` 这类前缀，单条时保持原样逐字不变」 | 绿：多条 `（T1）差这一项：…`，单条仍是 `差这一项：…` |

### 10.2 改了哪几行

- `loop.ts` 冻结卡分支的理由：`冻结目标卡哈希已变：冻结卡被改动，这条任务按卡无法通过验收。怎么改：
  把卡改回冻结时的内容后重新发车（删掉这次运行、重新发车），不要按被改过的卡继续改代码。`
- `loop.ts` 探针文件被改那条补的句：`冻结卡被改动，这条任务按卡无法通过验收。`（原为「本次运行已停」）
- `loop.ts` docs 那条的第二个改法：`怎么改：把文档写成 docs/ 下的 .md 文件；只当证据的那份改动删掉，
  别拿它冒充产出。`（原来写「或者把这条改动移出本任务」——改动不归属任务，做不到）
- `anchor.ts`：`RUN_STOPPED_STEP` 改名 `CARD_TAMPERED_STEP`，文案 `下一步：冻结卡被改动，这条任务按卡
  无法通过验收，别再叫子会话去补。把卡改回冻结时的内容后重新发车。`
- `anchor.ts`：多条打回时 `差这一项` 那行加任务前缀（`（T1）差这一项：…`）；单条路径逐字不变。
- 字段名 `runStopped` → `cardTampered`（`loop.ts` 定义/返回/落盘、`schema.ts` 类型、`anchor.ts` 读取、
  spec 的 helper）：一个叫「已停」的字段本身就是同一句没有兜底的承诺。三处注释写明「打回仍走普通
  落盘、任务仍是 IN_PROGRESS，审计会一轮轮跑（子会话一改文件 streak 还会归零）；要让运行真停得改
  supervisor 的 status 语义，那是另一条任务」。这是 review-3 之外的一步，理由是名字与文案必须一致，
  否则下一个人会照着字段名以为真停了；不想动名字可以回退，功能不受影响。

### 10.3 钉句用例怎么改

- loop 冻结卡端到端（`a hand-edited goal card is rejected before any probe is trusted`）：期望句换成
  「这条任务按卡无法通过验收」；新增 `doesNotMatch(/已停/)`（文案不许承诺停机）；`runStopped === true`
  改成 `cardTampered === true`。
- anchor `S2a`：新增 `doesNotMatch(/已停/)`，并把整句下一步断言换成新文案。
- loop `S1b`：新增两条 —— 必须含「只当证据的那份改动删掉」，必须不含「移出本任务」（T2 的可执行性）。
- anchor `S2b2`：断言 `^（T1）差这一项：evidence/t1/report.json$`（T3 的前缀）。
- anchor `S2c`：断言单条仍是 `^差这一项：…$` 且不出现 `（T1）` 前缀（T3 的反例：单条逐字不变）。

### 10.4 变异（跑过，还原后两个 spec 152 绿）

| 变异 | 哪条变红 |
| --- | --- |
| M-T1a 理由写回「本次运行已停」 | `S2a`（导航不许承诺停机）＋ loop 冻结卡端到端（各 1 failed） |
| M-T1b 只把导航那句写回「已停」（理由保持事实陈述） | `S2a`（1 failed） |
| M-T2 把「移出本任务」写回 | `S1b`（1 failed，`/只当证据的那份改动删掉/` 不匹配） |
| M-T3 多条打回时「差这一项」不加任务前缀 | `S2b2`（1 failed，`^（T1）…$` 不匹配） |

### 10.5 验证

```
pnpm typecheck → EXIT=0
pnpm lint      → 0 warnings / 0 errors（367 files）
./node_modules/.bin/vitest run --project channel \
  tests/channel/goal-supervisor-anchor.spec.ts tests/channel/goal-supervisor-loop.spec.ts
  → 2 files, 152 tests passed
./node_modules/.bin/vitest run --project channel
  → 72 files, 1809 tests passed
```

未跑：`pnpm verify` / `pnpm build` / `guard-card-lint`（按禁则留给父会话）。
没 commit。

## 十一、review-4 收敛（代码与测试侧 4 条）

范围：review-4 收敛轮留下的 5 条里，代码与测试侧的 4 条（W1 = P2，W2/W3 = P3；另 1 条 P3
`docs/27` 归父会话）。改的文件只有 `src/host/goal-supervisor/{loop,anchor,schema}.ts`、
`tests/channel/goal-supervisor-{loop,anchor}.spec.ts` 与本报告；没动 docs、没 commit。

### 11.1 判定表（期望值来自 lead 原句）

| 行 | 输入 / 状态 | 期望（lead 原句） | 结果 |
| --- | --- | --- | --- |
| W1a | 删掉 `probes/T1.json` 后真审计一次 | 「导航不出现『差这一项』『只补』，出现『等发车人处理』」 | 绿：`humanOnly: true`、`missing: []`；导航两句都不出现，出现通用句 |
| W1b | `probes/T1.json` 形状不对（`probes` 是对象） | 同上 | 绿：同一句通用下一步 |
| W1c | 手改冻结卡（S2a 改期望） | 「手改冻结卡 → 同上」 | 绿：S2a 断言换成通用句，并反向断言「下一步：冻结卡被改动」不再出现 |
| W1d | 真缺证据文件（S2c，反例） | 「仍『差这一项』+『只补上面差这一项』」 | 绿：S2c 原样通过，没有被通用句吞掉 |
| W2a | 非 docs 任务只写证据 | 「『在卡里声明成 kind:docs』缺一句：卡跑起来就冻结，改 kind 要发车人改卡并重新发车」 | 绿：该句补齐，S1a 整句同步 |
| W2b | docs 任务只写证据、scope 里没有 .md | 「『把文档写成 docs/ 下的 .md』限定到本任务 scope」 | 绿：改成「把文档写成 .md，且落在本任务 scope 里的路径上」，S1b 新增一条钉句 |
| W2c | 注释描述改前的示例卡 | 「更新注释，别让下一个人以为示例还是那个样子」 | 绿：注释写明「验收本轮已补上 docs/baseline.md，不再是它」 |
| W3 | scope 用三种写法写证据目录，另加一条 .md 反例 | 「三种写法都必须不出现在提示里；scope 里有 docs/t1.md 时提示必须点名它」 | 绿：4 条用例（3 + 1 反例），可被变异打红 |

### 11.2 改了哪几行（当前文件行号）

- `loop.ts:1538` `TaskAcceptance.humanOnly?: true` —— 由上一轮的 `cardTampered` 改名，注释写明「只能由
  发车人处理（改卡重新发车 / 补回探针文件），不交给子会话去补」，并列出走这一位的三类事实。
- `loop.ts:1697` 形状不对：`missing: []` + `humanOnly: true`（原来只给 reason，导航因此走「差这一项」）。
- `loop.ts:1704-1715` 探针文件读不到：`missing` 从探针 id 改成 `[]`，加 `humanOnly: true`；缺的是哪几条
  仍逐字写在 reason 里。
- `loop.ts:1729` 冻结卡不一致：`cardTampered: true` 改成 `humanOnly: true`（`missing` 早已是 `[]`）。
- `loop.ts:2230` 落盘：只有 `acceptance.humanOnly === true` 才写这一位；老台账读成否，字节不变。
- `anchor.ts:144` 常量改名 `CARD_TAMPERED_STEP` → `HUMAN_ONLY_STEP`，文案换成不点具体原因的通用句：
  「下一步：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），处理完重新发车。」
- `anchor.ts:219-221` 读 `last.humanOnly === true`，印通用句后 `continue`（不印「差这一项」）。
- `schema.ts:215` 落盘字段同样改名 `humanOnly?: true`，注释写明三类事实与「旧台账读成否」。
- `loop.ts:1569` docs 分支：「把文档写成 .md，且落在本任务 scope 里的路径上」。
- `loop.ts:1584` 非 docs 分支的 kind 那条路补：「——卡跑起来就冻结，改 kind 要发车人改卡并重新发车——」。
- `loop.ts:1571-1574` 注释改成与示例卡现状一致：它现在把 `docs/baseline.md` 写进验收，「不再是它」。

### 11.3 用例名

- 新增（loop spec）：`W1a 探针文件被删掉后打回：导航改说「等发车人处理」`、
  `W1b 探针文件形状不对：导航同样改说「等发车人处理」`。都是真文件 + 真审计 + 真导航；
  共用谓词 `assertHumanOnly` 一并断言 `passed=false`、`humanOnly=true`、`missing=[]`、导航无「差这一项 / 只补」、有「等发车人处理」。
- 新增（loop spec，S1d 从 1 条装饰改成 4 条）：`S1d scope 里的证据路径写成「evidence/t1/」也不许被点名`、
  `S1d scope 里的证据路径写成「./evidence/t1/」也不许被点名`、`S1d scope 里的证据路径写成「evidence/**」也不许被点名`、
  `S1d 反例：scope 里的 .md 必须被点名（过滤的是证据路径，不是所有路径）`。
  helper `decide` 新增可选 `scope`，默认值仍是原来那张宽卡，其余用例逐字不变。
- 改期望：loop `H1`（`missing` 从 `['P1']` 改为 `[]`，并断言 `humanOnly === true`）、`S1a`（整句同步）、
  `S1b`（新增「把文档写成 .md，且落在本任务 scope 里的路径上」）、冻结卡端到端（字段名换 `humanOnly`）、
  anchor `S2a`（整句换成通用句，并反向断言「下一步：冻结卡被改动」不再出现）、`rejectedOf` helper（字段名）。
- 反例保住：anchor `S2c`（真缺证据）与 `S2b2`（真缺那一条仍「只补」）未改动，仍绿。

### 11.4 变异（跑过；每次还原，还原后两个 spec 158 绿）

| 变异 | 哪条变红 |
| --- | --- |
| M-W1a 去掉「读不到」分支的 `humanOnly: true` | `W1a`（1 failed，`humanOnly === true` 拿到 `undefined`）；`W1b` 仍绿（它自带标记，说明两条各自独立） |
| M-W3 过滤条件改成只认 `evidence/**` | `S1d …「evidence/t1/」` 与 `S1d …「./evidence/t1/」` 两条红（hint 里印出 `evidence/t1`）；`evidence/**` 与反例仍绿 —— 正是要求的那两个用例 |
| M-W2a 把 kind 那句的「卡跑起来就冻结…」删掉 | `S1a`（整句 `assert.equal` 不匹配） |
| M-W2b docs 那句改回「把文档写成 docs/ 下的 .md 文件」 | `S1b`（新增的钉句不匹配；没有这条时它不会红） |

### 11.5 验证

```
./node_modules/.bin/vitest run tests/channel/goal-supervisor-loop.spec.ts \
  tests/channel/goal-supervisor-anchor.spec.ts   → 2 files, 158 tests passed
./node_modules/.bin/vitest run --project channel → 72 files, 1815 tests passed
pnpm typecheck                                   → EXIT=0
pnpm lint                                        → 0 warnings / 0 errors（367 files）
```

未跑：`pnpm verify`、`pnpm build`、`guard-card-lint`、`pnpm pack`（按禁则留给父会话）。
没动 `docs/27`（那一条归父会话）。没 commit / push / tag。

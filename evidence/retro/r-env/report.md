# impl-env 报告：R3 / R4 / R8 / R9 / R10

工作目录：`.agents/worktrees/dsh-f0b486b0-dd91`（HEAD `88442b6`）
日期：2026-12-10　范围：五项环境改动（工具诚实失败 + 文档说实话），只碰下面列出的文件。

## 一、改了哪些文件

| 文件 | 改动 |
| --- | --- |
| `scripts/symbol-index.mjs` | 拿不到 classic TypeScript AST API 时，从「10 行内部细节」改成**一行可操作结论**，仍以 `1` 退出；文件头 §1 加载顺序第 3 条、§4 退出码同步改写；`importRootTypeScript` 额外回传运行时读到的 `version` |
| `tests/channel/symbol-index.spec.ts` | 失败路径那条测试重写：改用**桩检出**（自带只有 `version` 的 `node_modules/typescript`，没有 `.pnpm` 里的 classic 编译器），钉住「非 0 退出 + 只输出一行 + 点名 `grep + read` 与 `pnpm install` + 不许回吐内部记账」 |
| `AGENTS.md` | ①「Read-only inspection has no call budget」改成条件句（只有存在 classic TS API 时可用；裸检出不可用并退出 1）；② Serena 段三处 + 代码块回退值同步，不再无条件推荐该脚本；③ 新增两条纪律（R8 引用事故前先核对、R9 面向用户的回答风格） |
| `docs/27-rule-enforcement-table.md` | 新文件：规则执行清单（七条真规则 + 谁执行 + 那口还开着的洞 + 技能正文体积预算 + 准入规则） |
| `evidence/retro/r-env/report.md` | 本报告 |

没有碰：`src/`、`tests/` 里除 symbol-index 之外的任何文件、`scripts/check-docs.mjs`、任何 profile 配置、任何已有文件都没删。
并发提醒：同一个 worktree 里 `src/host/handoff-skill.ts`、`tests/channel/*` 另有代理（impl-copy / R1/R2）在改，那些改动不是我的，我没动。

## 二、R3：改前 / 改后

命令：`node scripts/symbol-index.mjs <某个 .ts>`，桩检出（只有 TS7 原生壳、没有 classic 编译器）。

- **改前**（退出码 1，stderr 9 行）：`无法加载 TypeScript 经典 JS 编译器 API（ts.createSourceFile）。` / `仓库根依赖的 typescript 若是 7.x 原生（Go）版本…` / `同时未能从 node_modules/.pnpm/…` / `本工具必须经由 TypeScript 编译器解析…` / `尝试记录：` + 两条扫描日记。读者要自己从里面捞出「那我现在用什么」。
- **改后**（退出码 1，stderr 1 行，stdout 空）：

```text
symbol-index: 无法加载 TypeScript 经典 JS 编译器 API（ts.createSourceFile；此处解析不到可用 typescript；需要 classic typescript<7）——先装依赖（pnpm install）再试，仍不可用就改用 grep + read。
```

  读到版本时，中间那半句会变成「此处解析到的 typescript@7.0.2 是原生版，没有 createSourceFile」——版本是运行期读的，不是把 package.json 的数字抄进代码。

实测（同一台机器、同一个 worktree）：

| 时刻 | 环境 | 命令 | 结果 |
| --- | --- | --- | --- |
| 19:32 | 裸检出（无 node_modules） | `node scripts/symbol-index.mjs src/shared/version.ts` | 退出 1，旧文案 9 行 |
| 19:36 | 出现 node_modules（指向源检出的软链，不是我建的） | 同一条命令 | **退出 0**，正常表格 |
| 之后 | 桩检出（本报告与测试用的形态） | 同上 | 退出 1，**一行**结论 |

所以真正的缺陷是「失败时给的是内部细节、文档承诺无条件可用」，不是「永远跑不起来」。AGENTS.md 按条件句写，并写明「裸检出（无 node_modules）不可用」这条边界。

## 三、新增 / 改了的测试

- 文件：`tests/channel/symbol-index.spec.ts`，`describe('symbol-index: parser availability failure path')` 那条测试整体重写。
- 桩检出 `stubCheckoutWithoutClassicParser()`：临时目录里造 `node_modules/typescript/{package.json,index.js}`（`module.exports = { version: '7.0.2', versionMajorMinor: '7.0' }`，和原生版一样没有 `createSourceFile`），不造 `.pnpm`，再把 `scripts/symbol-index.mjs` 拷进去跑。结论不再押在本机 node_modules 的状态上。
- 断言（7 条）：`status === 1`；`stdout === ''`；stderr 非空行数 **恰为 1**；含 `无法加载 TypeScript` / `typescript<7` / `createSourceFile`（原有三条全部保留，未放宽）；含 `grep + read`；含 `pnpm install`；不含 `尝试记录` / `ENOENT` / `node_modules/.pnpm`（内部记账不许回来）。
- 结果：`./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts` → `Test Files 1 passed (1)`, `Tests 29 passed (29)`。

### 变异证据（改坏实现 → 断言变红 → 还原变绿）

| # | 变异 | 结果 |
| --- | --- | --- |
| A | 把一行结论改回「结论 + 尝试记录 + 两条日记」 | **1 failed / 28 passed**：`AssertionError: stderr must be exactly one actionable line, got 4` |
| B | 失败路径的退出码从 `EXIT_FAILURE` 改成 `EXIT_OK` | **1 failed / 28 passed**：`Expected values to be strictly equal`（`status` 断言抓到） |
| — | `cp /tmp/si-backup.mjs scripts/symbol-index.mjs` 还原（sha256 `aad28ee9…2959` 前后一致） | 29 passed 全绿 |

## 四、R4：`docs/27-rule-enforcement-table.md`

- 开头一句用途：**让你看见洞，不补洞**；只写规则与执行者，规则原文指向 `docs/26`，不复制实现细节。
- 四种执行者（闸机 / 一行纪律 / fresh 评审 / 未强制）+ 一张七行表：探针全绿（闸机）、验收点名文件存在且非空（闸机）、写域重叠无依赖必须拦（闸机 B7/F22）、不许改冻结卡（闸机：哈希）、每片必须垂直切片（fresh 评审）、首条任务只能写会话自己干得了的事（未强制，靠人看）、大文件先索引再切片（一行纪律）。
- 「那口还开着的洞」按代码实测写：只认「带目录 + 扩展名」的路径 token（`report.md` 这种不查）、`size > 0` 就算非空、只往 `evidence/` 写也算完工；并注明**本轮 R1/R2 正在收紧**（新增「`evidence/` 之外至少一条真实改动」与任务类型声明），落地前按「有洞的闸机」读。
- 末尾准入规则：**新规则没有「谁执行」这一栏，不许进技能正文**。
- 没有把 `docs/27` 注册进 `scripts/check-docs.mjs` 的 `REQUIRED_DOCS`：那不在本次允许改的代码文件里；等父会话决定要不要注册。

## 五、R8 / R9（AGENTS.md，各一条）

- R8 落在 `## Development discipline`：引用本仓库历史事故当论据前，先读 `docs/26` 对应节号（如 §十五）与根因，只引用它真实的失败模式——2026-12-10 的讨论里同一个根因被凭印象归错两次。
- R9 同处：面向用户的回复先给人话结论、再讲机制；术语第一次出现补一句解释；长回答末尾给一张「只看这一列」的表。
- 两条都写成英文（该节原有语言），未改任何既有条目、未重写章节。

## 六、R10：技能正文体积（量级 + 基准，不写死点值）

写进 `docs/27` 的一行：交接卡正文约 5.3 千字 / 135 行（粗略 3–4 千 token），执行纪律约 2.2 千字 / 41 行（约 1.4 千 token）；按 HEAD 源码两个正文常量实测（渲染后字符数），随版本浮动、改完以实测为准；加规则要按这个预算掂量，不要把全文塞进每个任务提示词。

测量口径（供复核）：

| 对象 | 行 | 源字符 | 渲染后字符 |
| --- | --- | --- | --- |
| HEAD `HANDOFF_SKILL_CONTENT` | 135 | 5,346 | 5,252 |
| HEAD `EXECUTION_SKILL_CONTENT` | 41 | 2,198 | 2,161 |
| 运行时 `skill` 工具返回的交接卡 | 136 | — | 5,385 |

计划里写的「134 行 / 5,336 字」≈ HEAD 源码（行数口径差 1，字数差 10），不是运行时那份；「执行纪律 40 行 / 2,161 字」的 2,161 与渲染后字符一字不差。当前 worktree 的交接卡正文已被 impl-copy 改动中（172 行），那是预期，不作为基准。

## 七、门禁实测（只跑自己范围内的）

| 命令 | 退出码 | 说明 |
| --- | --- | --- |
| `node scripts/check-docs.mjs` | **0** | `✅ 文档一致性检查通过（15 份当前文档…）` |
| `./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts` | **0** | 29 passed |
| `./node_modules/.bin/oxlint tests/channel/symbol-index.spec.ts` | **0** | 0 warnings / 0 errors（`.mjs` 被 `.oxlintrc.json` 的 `ignorePatterns` 排除，故 `scripts/symbol-index.mjs` 不在 lint 范围） |
| `./node_modules/.bin/tsc --noEmit` | **1** | 红在 `tests/channel/goal-supervisor-loop.spec.ts`、`tests/channel/redline-action-card-schema.spec.ts`（`taskKind` / `taskKinds` / `changed` 等 R1/R2 在改的接口），**我的三个文件 0 错**。按分配没跑 build、没跑全量 `pnpm verify`。 |

## 八、未解决项 / 请父会话定

1. **`tsc --noEmit` 现在是红的**，原因在 R1/R2 的 in-flight 接口改动，不在本报告范围；合并前需要那两项落地后复跑。
2. **`docs/27` 没进 `check-docs` 的 `REQUIRED_DOCS`**（不在允许改的代码文件里）。要纳入的话，是一次独立的小改动（`scripts/check-docs.mjs` 加一行）。
3. **「洞」的口径**：R1/R2 收紧的是「`evidence/` 之外至少一条真实改动 + 任务类型声明」，按父会话给的范围写成第三条；另外两条是我读代码实测到的既有边界（只认带目录+扩展名的 token、`size > 0` 就算非空），写在同一段并明确标注「本轮没人动、仍开着」。若你希望这三条拆开列成三行，我改。
4. **`node_modules` 是这个 worktree 里出现的软链**（指向源检出的 `node_modules`，未跟踪），不是我建的，我没删。它决定了 symbol-index 与 vitest 能不能跑，后续 `git status` 会一直显示 `?? node_modules`。
5. 未做、按分配也不该我做：`git commit/push/tag`、profile 配置、重启 `dsh web`、`pnpm install`、build。

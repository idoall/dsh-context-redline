> [!WARNING]
> **历史归档文档（已过期，不作为约束）**：本文件仅保留用于问题回溯与历史参考，**绝不作为**当前或未来任务的执行规范。其中的旧版字节上限、配额、步数限制与压缩阶梯均已作废；任何与当前代码不一致处一律以代码与本次任务的冻结目标卡为准。

# 防漂移门禁执行记录（G4 · T5）

> 格：**T5 / G4**（文档门禁收口 + 全量门禁与边界零越界核查）｜run `20261201-v4-3-三域文件拆分与防漂移收口-T1-T5-r2`
> 本文件是 T5 的唯一产物。只记录门禁结论与证据指针，不复制全量日志。

## 1. 基线

| 项 | 值 |
|---|---|
| 基线提交 | `254e10f`（`254e10f44a240ef86935d8f991c6000bda9b53d3`）`docs(spec): add the T5 gate task with an existing scope` |
| 实测 HEAD | `0ed5d63`（`0ed5d63dbba5116ce092288b3b303682f404bc41`）`guard(...): T4 DONE` |
| 分支 | `guard/20261201-v4-3-三域文件拆分与防漂移收口-T1-T5-r2` |
| 与 dev 的关系 | `git rev-list --left-right --count dev...HEAD` → `0	4`（领先 4，落后 0） |
| 任务提交 | 4 个（见 §1.1） |
| checkpoint tag | **0 个**（`refs/tags/guard/*` 无匹配；全仓共 27 个 tag，无一属于本 run） |
| 门禁时工作区 | 干净（`git status --short` 空） |

### 1.1 与卡片预期的偏差（如实记录）

T5 卡片的前提是「T1–T4 已完成、**均未提交**、HEAD 仍为 `254e10f`」。实测不符：T1–T4 已由**督导插件按任务自动提交**，HEAD 前移 4 个提交到 `0ed5d63`，工作区无未提交修改。

- 这**不是**主会话手动 commit：主会话全程未手动 commit / push / tag，未 reset、未 amend、未改写历史。
- 四个提交**均未打 tag**——督导标准的「per-task commit + `guard/<run-id>/<task>` tag」只做了一半。此情如实记录，不补打。
- 因此本记录的门禁与边界核查以 **`254e10f..HEAD` 提交范围**为准，而不是「工作树 diff」；否则「已提交 ⇒ `git diff` 空 ⇒ 假绿」会掩盖真实改动。

| 任务 | 短 SHA | 完整 SHA | 文件数 |
|---|---|---|---|
| T1 | `0d338a4` | `0d338a43c4f7662e5bbf605664c83551100f8ad4` | 2 |
| T2 | `aa1094a` | `aa1094acdb7c418577676bad08177734dd5ee4d4` | 2 |
| T3 | `dd943c3` | `dd943c34f3a669b9cc3f329a6025ff5cde758759` | 2 |
| T4 | `0ed5d63` | `0ed5d63dbba5116ce092288b3b303682f404bc41` | 3 |

## 2. 门禁结果（逐条真实退出码）

**无管道、无 `tee`**，每条命令单独执行并立即取 `$?`，避免中间退出码被吞。
（过程坦白：首次启动 vitest 时误用了 `| tail`，发现违反「禁用管道掩盖退出码」后立即 kill，改用重定向重跑；下表数值全部来自重跑。）

| # | 命令 | 真实退出码 | 摘要 |
|---|---|---|---|
| 1 | `./node_modules/.bin/tsc --noEmit` | **0** | 无输出，无类型错误 |
| 2 | `./node_modules/.bin/oxlint` | **0** | `Found 0 warnings and 0 errors.`；320 files / 88 rules / 1.2 s |
| 3 | `./node_modules/.bin/tsdown` | **0** | 两个 target 均 `Build complete`：`lib/index.js` 1.08 MB + `lib/index.d.ts` 40.26 kB；`lib/client.js` 739.95 kB + map。仅 2 条无关 WARN（推荐 ESM、TS7 API experimental） |
| 4 | `./node_modules/.bin/vitest run` | **0** | `Test Files 171 passed (171)`；`Tests 3291 passed (3291)`；Duration 56.75 s |
| 5 | `node scripts/check-docs.mjs` | **0** | `✅ 文档一致性检查通过（20 份当前文档、本地链接、双语章节、历史档案清零）` |

**五条全部 exit 0。**

## 3. 边界零越界核查

| 核查项 | 命令 | 输出 | 退出码 |
|---|---|---|---|
| 累计改动文件集 | `git diff --name-only 254e10f..HEAD` | 恰好 9 个文件（§3.1），**无域外文件** | 0 |
| 三类受保护路径（提交范围） | `git diff --name-only 254e10f..HEAD -- src/host/redline-channel.ts docs/21-* docs/23-*` | **空** | 0 |
| 三类受保护路径（工作树） | `git diff --name-only -- src/host/redline-channel.ts docs/21-* docs/23-*` | **空** | 0 |
| 更宽受保护集合 | `git diff --name-only 254e10f..HEAD -- 'docs/25-*' 'lib/**' 'package.json' 'pnpm-lock.yaml' 'README.md' 'README.zh.md' 'docs/guard/**' '.guard/**'` | **空** | 0 |
| 工作区状态 | `git status --short` | 空（写盘前） | 0 |
| `lib/` 是否污染 | `git check-ignore -v lib/index.js` | `.gitignore:7:lib/` → tsdown 重建不入版本控制 | 0 |

### 3.1 九个改动文件（按任务分组）

- **T1**：`src/host/goal-supervisor/subagent-guard.ts`、`tests/channel/goal-supervisor-subagent.spec.ts`
- **T2**：`src/host/execution-skill.ts`、`tests/channel/execution-skill.spec.ts`
- **T3**：`src/host/handoff-skill.ts`、`tests/channel/handoff-skill.spec.ts`
- **T4**：`CHANGELOG.md`、`docs/12-user-guide.md`、`scripts/check-docs.mjs`

与 T1–T4 声明的写域**逐文件一一对应**，`src/host/redline-channel.ts`、`docs/21-*`、`docs/23-*`、`docs/25-*` 零改动。

## 4. 行为格 G1–G4 证据指针

| 格 | 行为 | 证据指针 |
|---|---|---|
| **G1** | 子会话越界拒词不再让子会话写 `requests/`；`requests/`、`review/`、`final-regression/` 仍物理禁写 | `tests/channel/goal-supervisor-subagent.spec.ts` **L324**（拒词改走主会话）、**L364**（三目录仍不可写） |
| **G2** | 交接卡升级为目录页：证据落仓库 `scope`，评审按轮写 `${runDir}/review/`，子会话不写台账，7600 字符预算不放宽 | `tests/channel/handoff-skill.spec.ts` **L466**；正文 `docs/12-user-guide.md` **L229–L251**「文件放哪里才不会丢 / 找不到」；`CHANGELOG.md` **L101**「v4.3 补记」 |
| **G3** | 执行期技能写入三域落盘与拆片、1.5 MB 单文件上限、6000 字符预算 | `tests/channel/execution-skill.spec.ts` **L217**（三域与写者）、**L253**（1.5 MB 上限）、**L208**（6000 字符预算） |
| **G4** | 文档门禁收口（`docs/25` 纳入 `required`，20 份）+ 全量门禁与边界零越界 | `scripts/check-docs.mjs` **L11**（`antiDriftSpec` 单一常量）、**L29**（纳入 `required`，19 → 20 份）、**L44**（「`required` 必须包含 `docs/25`」守卫）；本文件 §2、§3 |

> 格 ID 以 `docs/25` §5 判定表为 oracle：G1 子会话拒词、G2 交接卡、G3 执行期技能、G4 文档与门禁收口。任务↔格：T2 → G3、T3 → G2（序号不按任务序）。

## 5. 遗留观察（原样记录，本格不修）

1. **`unscopedDenial` 全仓无测试**：write 不带 `file_path` 时的拒词定义在 `src/host/goal-supervisor/subagent-guard.ts:328`，调用点 `:594`；`grep -rn "没有声明可校验\|unscoped" tests/` 零命中。
2. **check-docs 的 `docs/25` 守卫与被守卫清单同文件**：`const antiDriftSpec`（L11）同时喂 `required`（L29）与 `if (!required.includes(antiDriftSpec))`（L44）。**同时删掉条目和守卫仍然静默绿**——该守卫只防「单删条目」，防不住「两处一起删」。
3. **`renderSubagentBoundary` 末行扩范围提示会被截断**：`src/host/goal-supervisor/subagent-guard.ts:451` 以 `clipBytes(..., SUBAGENT_CONTEXT_BUDGET_BYTES=400)`（L465）收口；末行 L462「禁 git 写…扩范围报主线写 requests/」排在第 1 行 `run ${runId}` 与第 3 行 `${runLabel}` 之后，**超长 runId 下会先被裁掉**，即扩范围提示丢失。属修复前既有行为，非本轮引入。
4. **`loop.ts` 仍保留 `docs/guard/<runId>` legacy 回退**：`guardDirOf` → `deps.guardDir ?? \`docs/guard/${deps.runId}\``（`src/host/goal-supervisor/loop.ts:147`），`runLabelOf` 同（L152）。兼容路径未清理。

## 6. 声明

- **四个任务提交由督导插件按任务自动产生**；主会话未手动 commit / push / tag，未 reset / amend / 改写历史，未重启生产 `dsh web`，未 publish，未改 profile。
- 本文件是 **T5 的唯一未提交产物**：写盘后 `git status --short` 只应出现 `?? docs/anti-drift-gates.md`。
- 本格未改动任何域外文件（`src/**`、`tests/**`、`docs/12`、`docs/21-*`、`docs/23-*`、`docs/25-*`、`CHANGELOG.md`、`scripts/**`、`package.json`、`pnpm-lock.yaml`）；未写 runDir 台账。
- `release-check` / `pnpm pack` 不属本格，留给人工作收口。
- 本文件**不加入** `scripts/check-docs.mjs` 的 `required`：改该脚本已超出本格写域，如需另开格。

## 7. v4.4 追加 · run `20261201-v4-4-redline-channel-单文件零行为变化拆分-T1-T6`（T1–T6）

> 第 1–6 节是 v4.3 run 的 T5 产物，原样保留。本节只追加 v4.4 收口证据，不改写上文。分支 `guard/…-T1-T6`，HEAD `814f5c1`（T5 DONE）。

| # | `AGENTS.md` Required verification 命令（逐条亲跑真实 `$?`） | exit |
|---|---|---|
| 1 | `./node_modules/.bin/tsc --noEmit` | 0 |
| 2 | `./node_modules/.bin/oxlint` | 0（0 warning / 0 error） |
| 3 | `./node_modules/.bin/tsdown` | 0 |
| 4 | `./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui` | 0（1992 用例） |
| 5 | `./node_modules/.bin/vitest run` | 0（3313 用例） |
| 6 | `node scripts/check-docs.mjs` | 0 |
| 7 | `node scripts/check-workflows.mjs` | 0 |
| 8 | `node scripts/namespace-contract.mjs` | 0（28 项） |
| 9 | `node scripts/css-closure.mjs` | 0 |
| 10 | `node scripts/i18n-orphans.mjs` | 0 |
| 11 | `node scripts/check-package.mjs` | 0 |
| 12 | `node demo/check-static.mjs` | 0 |
| 13 | `node demo/check-runtime.mjs` | 0（261 项，失败 0） |
| 14 | `node scripts/check-release-ready.mjs` | 0 |
| 15 | `node scripts/release-check.mjs` | 0（15 步） |
| 16 | `pnpm pack --dry-run` | 0 |

**结构证据**：`redline-channel.ts` 178 行（≤200；`symbol-index.mjs` 8 条目 = 3 re-export + `ConnectionHostFace` + `OPS` + `reply` + `dispatch` + `watchRedlineChannel`，无任何 `redline-*-ops` 业务定义）；六个模块 766 / 192 / 538 / 982 / 1149 / 1118 行（各自 ≤1300）；5 个 op 模块 × 三形态（`from`、副作用 `import './x'`、动态 `import()`）AST 检测 **violations = 0**（102 个模块说明符）；检测器自检：临时加副作用 `import './redline-channel'` → 探针红（1 处）而 `tsc` 仍 exit 0，撤回后 `sha256` 逐字节还原；契约不变：导出 8 名（类型检查器实测 `EXPORT_COUNT=8`）、`OPS` 25 字面键 + `DIAGNOSTIC_OPS` 3 键 = **28 有效键**且绑定逐条相同。

**声明**：本格只做收口验证与文档记账，未改任何 TypeScript 源码（`git diff HEAD -- src/` 空）；`git status --short tests/` 为空；**未手动 commit / push / tag**，未 reset / amend，未发布 / 未重启生产 `dsh web` / 未改 profile。

### 7.1 原始探针输出（逐字）

$ wc -l src/host/redline-{channel,domain,draft-ops,anchor-ops,carrier-ops,guard-ops,preflight-ops}.ts
     178 src/host/redline-channel.ts
     766 src/host/redline-domain.ts
     192 src/host/redline-draft-ops.ts
     538 src/host/redline-anchor-ops.ts
     982 src/host/redline-carrier-ops.ts
    1149 src/host/redline-guard-ops.ts
    1118 src/host/redline-preflight-ops.ts
    4923 total
$ shasum -a 256 <同上 7 文件>        # 前 12 位
95558fed64e4 channel / 97ccd8c40422 domain / b1afe19feea3 draft-ops
1ed3248b0550 anchor-ops / 7c5f033e1e27 carrier-ops / d0d12a93e1cf guard-ops / f6bd1379dd95 preflight-ops
$ node -e '<AST: from / export..from / side-effect / dynamic import()>'
violations=0  specifiers=102  side-effect=0  dynamic=0
IMPORT_PROBE_exit=0
$ node -e '<OPS map vs pre-split 61eb68c>' ; $ node -e '<checker.getExportsOfModule>'
literal=25 diagnostic=3 effective=28 binding_diffs=0
EXPORT_COUNT=8
唯一说明符（并集 47；模块内 20/6/16/23/20/17=102，序 domain/draft/anchor/carrier/guard/preflight）：
N=node:, C=@deepseek-ai/cordis, R=./redline-, S=../shared/redline-, G=./goal-supervisor/
S{errors,route,drafts,ability,turn,anchor,carrier,guard-tier,capacity,origins,source,diagnostics,supervisor,json}, G{store,run-location,run-id,schema,attach,create,git,merge,evaluator,status,rollback,loop,scope,probes}, R{model-selection,session-control,anchor-store,carrier-store,diagnostics,diagnostic-store,carrier-runner}, ../redline/{inspect,manifest,orchestrate,metrics}, N{fs/promises,path,crypto,fs}, C, ./dsh-worktree, ./effective-cwd, ./redline-domain
FORBIDDEN EDGES -> ./redline-channel: 0 ; redline-*-ops cross: 0

# WP5 最终全量门禁实证（i18n 最后一轮清理之后重跑；wp5-final-gates2）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（WP5 最终全量门禁执行子代理 `wp5-final-gates2`）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；环境 Node v26.13.1 / pnpm 10.33.1；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未变。
- 本轮边界：未 commit/push/tag/publish、未 install、未改 profile 配置、未重启 `dsh web`；未改/删 `demo/` 与根保留文件；未手删 `lib/`（只由门禁 1/8/9 的构建覆盖重建）；未改任何源码/测试/测试断言/文档/脚本；唯一新增写入为本证据文件 `evidence/redline-panel-retirement/wp5-final-gates2.md`。
- 本轮全部 11 项门禁严格按用户指定顺序 1→11 逐个串行执行（未并行、未复用旧结果、未跳项），原始日志目录 `/tmp/wp5-final-gates2/`；每项完整 stdout+stderr 保存为 `NN-name.log`，退出码单独保存为 `NN-name.exit`（内容均为 `EXIT_CODE=0`）。
- 开始前保存 `git status --porcelain` 于 `/tmp/wp5-final-gates2/pre-status.txt`（157 行：99 D + 51 M + 7 ??）；全部门禁完成后、写本证据前再次保存 `post-status.txt`（157 行），`diff` exit 0（完全一致）。

## 1. 11 项门禁：命令、退出码与关键计数（最终文件状态）

| # | 命令（在 worktree 根执行） | exit | 日志 | 关键计数/摘要 |
| --- | --- | ---: | --- | --- |
| 1 | `pnpm verify` | 0 | `/tmp/wp5-final-gates2/01-verify.log` | 9 个子阶段依次全部执行并通过：`typecheck`（`tsc --noEmit` 无输出）；`lint`（`Found 0 warnings and 0 errors.`；`1.6s on 342 files with 88 rules`）；`check-docs`（`17 份当前文档、本地链接、双语章节、历史档案清零`）；`check-version-ssot`（通过）；`namespace-contract`（`共 25 项，失败 0 项`；旧面板退役槽位负向守卫 0 命中）；`css-closure`（`8 份样式`、`257 个类`、`223 个 redline- 类`全部自足且不外泄；色板声明 12 / 读取 3；工具类作用域 8 表 24 条未收缩 0；跨插件共享变量 0；`cursor: help` 0；标记类白名单 0；产物级检查执行）；`i18n-orphans`（`词典里 392 个键 · 语料 360 个文件 · 动态前缀 22 个（整族放过）`，`✅ 通过`；实际 zh/en 各 403 键见 §2.3/§2.4）；`build`（4 target Build complete：doctor 34.55 kB、guard-card-lint 176.46 kB、`lib/client.js` 621.11 kB + map 1.25 MB、`lib/index.js` 1.56 MB + `lib/index.d.ts` 41.55 kB）；最终子阶段 `pnpm test`（`Test Files 137 passed (137)`；`Tests 3103 passed (3103)`；Duration 94.71s；stderr 仅既有 React `act(...)` 警告，无失败） |
| 2 | `./node_modules/.bin/vitest run` | 0 | `/tmp/wp5-final-gates2/02-vitest-run.log` | 7 个 project 全部运行；`vitest list --filesOnly --project <name>` 实测文件数：`edit=27`、`channel=83`、`client-ui=16`、`client-logic=11`、`host=36`（`tests/host` 25 + `tests/shared` 11）、`spike=1`、`client=6`，合计 **180**。`Test Files 180 passed (180)`；`Tests 3912 passed (3912)`；Duration 103.42s；无失败；stderr 仅既有 React 警告 |
| 3 | `node scripts/check-workflows.mjs` | 0 | `/tmp/wp5-final-gates2/03-workflows.log` | `✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)` |
| 4 | `node scripts/check-package.mjs` | 0 | `/tmp/wp5-final-gates2/04-package.log` | `✅ npm package contract passed (dsh-context-redline@0.10.1, 18 files, dry-run)` |
| 5 | `node demo/check-static.mjs` | 0 | `/tmp/wp5-final-gates2/05-demo-static.log` | `检查：44 个 id · 146 个 class · 27 个讲解键`；`✅ 静态契约检查通过` |
| 6 | `node demo/check-runtime.mjs` | 0 | `/tmp/wp5-final-gates2/06-demo-runtime.log` | 日志 268 行；末行 `共 261 项，失败 0 项` |
| 7 | `node scripts/check-release-ready.mjs` | 0 | `/tmp/wp5-final-gates2/07-release-ready.log` | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` |
| 8 | `node scripts/release-check.mjs` | 0 | `/tmp/wp5-final-gates2/08-release-check.log` | `发布前自检（只读）—— 15 步`，`全部通过（共 15 步）`；逐项：文档 17 份、版本 SSOT、工作流、命名空间、typecheck、lint（0 warnings/0 errors）、build、package 18 files、门禁 lane `137 passed (137)`、非门禁 lane `43 passed (43)`、CSS 闭包 `8 份样式、257 个类、223 个 redline- 类`、i18n `392 个键`、demo static、demo runtime `261 项，失败 0 项`、发布就绪 |
| 9 | `pnpm pack --dry-run` | 0 | `/tmp/wp5-final-gates2/09-pack-dry-run.log` | prepack/prepare build 通过；`dsh-context-redline@0.10.1`；`Tarball Contents` 实测 **18 个文件**：CHANGELOG.md、cordis.patch.yml、icon.svg、lib/cli/doctor.js、lib/cli/guard-card-lint.js、lib/client.js、lib/client.js.map、lib/index.d.ts、lib/index.js、LICENSE、LICENSE-Apache-2.0、locale/en.json、locale/zh.json、NOTICE、package.json、README.md、README.zh.md、UPSTREAM.md |
| 10 | `bash scripts/verify-carryin.sh` | 0 | `/tmp/wp5-final-gates2/10-verify-carryin.log` | 真实 git 临时仓跑 `lib/` 产物；9 个方向逐个判定：a exit=0 ok、b exit=1 ok、c exit=0 ok、d exit=1 ok、e exit=1 ok、e0 exit=0 ok、f exit=1 ok、g exit=1 ok、h exit=1 ok；末行 `✓ 9/9 全部符合判定表` |
| 11 | `pnpm run check:lib-stale` | 0 | `/tmp/wp5-final-gates2/11-check-lib-stale.log` | `lib/ 比所有构建输入新（lib: 2026-12-18 02:47:47）→ 可以重启`；`lib/client.js` 等入口完整且新鲜 |
| 补充 | `git diff --check` | 0 | `/tmp/wp5-final-gates2/diff-check.log` | 无输出（0 行 / 0 字节；exit 0） |

### 1.1 日志完整性与退出码文件（全部存在且非空）

| 门禁 | exit 文件内容 | 完整日志行数/字节 | 日志 SHA-256 |
| --- | --- | --- | --- |
| 01 verify | `EXIT_CODE=0` | 885 行 / 49298 字节 | `0369525e2145a8e86d80c95f90d6843ea68ce0802072eeb0387156f0d095c01b` |
| 02 vitest run | `EXIT_CODE=0` | 745 行 / 42129 字节 | `27ccf6ab5e55867465e6dd929bec1dbf476a2d98ed3118f7f706f5843bbf4cc5` |
| 03 workflows | `EXIT_CODE=0` | 1 行 / 93 字节 | `8acf8f333b24730c9e138cf7084d90fc508cd704e7057312e49c80ec71413eb1` |
| 04 package | `EXIT_CODE=0` | 1 行 / 80 字节 | `24187e5b220aeacf6fd169bd86658655f78421fb5a958763294176c047bfd92a` |
| 05 demo static | `EXIT_CODE=0` | 2 行 / 84 字节 | `1c59f5b04c246e683c63c0462f3f53bf3d7cfd0136c835257d472f135be3c387` |
| 06 demo runtime | `EXIT_CODE=0` | 268 行 / 23442 字节 | `a50b7a61ea9e1a7134014fbcb3e04ddf3d993e0fcbda75cc66fa77dea83b6a1d` |
| 07 release-ready | `EXIT_CODE=0` | 1 行 / 77 字节 | `dd2cba2f48993c44adcc123845373460e493ba2f2ac02daa06c840820798793e` |
| 08 release-check | `EXIT_CODE=0` | 34 行 / 1492 字节 | `2153705e0deae11abae0834472c9bf8d0717e6151f1561b2481c6c4a41775142` |
| 09 pack dry-run | `EXIT_CODE=0` | 128 行 / 6513 字节 | `058d8339e1f4308e84d4d25fda1580c16169d920d3f9f0a6034938c7e82e9fda` |
| 10 verify-carryin | `EXIT_CODE=0` | 12 行 / 521 字节 | `98f2394ca507b9181a411dde376024161cee547bccdb69d28821571e478e20d9` |
| 11 check-lib-stale | `EXIT_CODE=0` | 5 行 / 262 字节 | `2597d1315260a1703019880b2eaa183a7ab5eefc6fde0311bdf381942e7950c0` |
| 补充 diff-check | `EXIT_CODE=0` | 0 行 / 0 字节 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

- 记录说明：门禁 9 的外层包装尾部有一条用 `grep -c` 统计 tarball 条目的辅助命令，它自身因无匹配输出而返回 1；门禁命令 `pnpm pack --dry-run` 的真实退出码以 `.exit` 文件与日志为准为 0，条目数由 `awk` 按 `Tarball Contents` 段实测为 18。

## 2. 产物级实证（最终构建后的 `lib/`）

- 最终产物由门禁 9 `pnpm pack --dry-run` 的 prepack/prepare build 于 `2026-12-18 02:47:47` 覆盖重建（门禁 8 也执行了 build）；此后门禁 10/11 不再写源码或构建，`check:lib-stale` 报告 lib 比所有构建输入新。
- `lib/client.js`：**621109 字节**、12904 行，mtime `2026-12-18 02:47:47`，SHA-256 `4ff50a3bc33c04a5eb356c29307f522dd6166e2522d691c8b72c9ef7250af9e5`（与 cleanup2 报的 `4ff50a3b…` / 621109 字节一致）。
- `lib/client.js.map`：1249842 字节；`lib/index.js`：1561272 字节、38154 行、SHA-256 `4b000fe776b49cfe34b2a3c1b597c810993be0e9d7393664334998b0d69eab3b`；`lib/index.d.ts`：41550 字节、SHA-256 `fd5095ca75e84b4f2baf8d92286ad3fbd8d38d626ed86244f6ece441c9a5b012`；`lib/cli/guard-card-lint.js`：176456 字节；`lib/cli/doctor.js`：34553 字节。
- 计数方法：Node 完整读取 `lib/client.js` / `lib/index.js` 全文，对固定字面量用 `split(t).length - 1` 精确计数（非抽样、无 `head`），词边界/引号形式用全局正则；脚本与完整输出见 `/tmp/wp5-final-gates2/probe.cjs`、`artifacts-probe.log`。

### 2.1 `lib/client.js` 旧面板入口标识（逐项完整计数）

| 旧入口标识 | 命中数 | 结论 |
| --- | ---: | --- |
| `conversation.view` | **0** | 清零 |
| `sidebar.right.pane.tab` | **0** | 清零 |
| `conversation.chat.assistant-actions` | **0** | 清零 |
| `conversation.input.overlay` | **0** | 清零 |
| `redline-jump` | **0** | 清零 |
| `redline-root` | **0** | 清零 |

### 2.2 `lib/client.js` 旧弹窗作用域（逐项完整计数）

| 旧作用域标识 | 命中数 | 结论 |
| --- | ---: | --- |
| `data-redline-confirm` | **0** | 清零 |
| `data-redline-anchor-modal` | **0** | 清零 |
| `redline-gate-card` | **0** | 清零 |
| `redline-density-compact` | **0** | 清零 |

### 2.3 旧 i18n 死键/死文案（逐项完整计数，全部 0）

| 已删键 / 死文案 | 命中数 |
| --- | ---: |
| `guard.tier.label`（键名/字典条目） | **0** |
| `guard.tier.missing` | **0** |
| `guard.tier.currentLabel` | **0** |
| `guard.tier.none.hint` | **0** |
| `guard.tier.side-eval.hint` | **0** |
| `guard.tier.supervised.hint` | **0** |
| `supervisor.block.title` | **0** |
| `上下文数据读取失败`（已删 `error` 中文文案） | **0** |
| `正在读取会话日志`（已删 `loading` 中文文案） | **0** |
| `Failed to read context data`（已删 `error` 英文文案） | **0** |
| `Reading the session log`（已删 `loading` 英文文案） | **0** |
| `还不能发车，先补` / `Cannot launch yet`（`guard.tier.missing` 中/英文案） | **0 / 0** |
| `本次护栏` / `This launch`（`guard.tier.currentLabel`） | **0 / 0** |
| `不注册任何护栏规则` / `No guard rule is registered`（`guard.tier.none.hint`） | **0 / 0** |
| `仅兼容旧卡：三段冻结` / `Compatibility only: the three fields freeze`（`guard.tier.side-eval.hint`） | **0 / 0** |
| `插件自己跑任务表、探针与验收` / `The plugin runs the task table, probes and acceptance itself`（`guard.tier.supervised.hint`） | **0 / 0** |
| `为什么停了` / `Why it stopped`（`supervisor.block.title`） | **0 / 0** |

- `error` / `loading` 键条目专项核对：产物中字典键形态 `"error":`=0、`"loading":`=0、`error:"`=0、`loading:"`=0；源码词典 `DICT_ZH`/`DICT_EN` 解析实测各 **403** 唯一键（行首键 392 + 同一行多键 11），zh/en 键集合完全一致（`sets equal=true`），且 `error`、`loading` 与上述 7 个死键在 zh/en 两侧均不存在；活键 `guard.tier.none.label` / `guard.tier.side-eval.label` / `guard.tier.supervised.label` / `error.retry` 在 zh/en 两侧均存在。源词典解析证据见 `/tmp/wp5-final-gates2/artifacts-dict.log`。

### 2.4 保留活键（`lib/client.js`，逐项完整计数，均 >0）

| 活键 | 命中数 |
| --- | ---: |
| `guard.tier.none.label` | **2** |
| `guard.tier.side-eval.label` | **2** |
| `guard.tier.supervised.label` | **2** |
| `supervisor.block.infra-timeout` | **2** |
| `supervisor.block.infra-quota` | **2** |
| `supervisor.block.evidence-gap` | **2** |
| `supervisor.block.drift-detected` | **2** |
| `supervisor.block.scope-violation` | **2** |
| `supervisor.block.human-gate` | **2** |
| `supervisor.block.action.switch-evaluator` | **2** |
| `supervisor.block.action.switch-executor` | **2** |
| `supervisor.block.action.resume` | **2** |
| `supervisor.block.action.rollback` | **2** |
| `supervisor.block.action.review` | **2** |
| `supervisor.block.unknown` | **6** |
| `supervisor.block.noAction` | **3** |
| `supervisor.block.unknownAction` | **3** |
| `supervisor.block.`（前缀合计） | **34** |
| `error.retry` | **4** |

### 2.5 `redline-modal` 前缀计数与分布（仅 WP2 共享壳类）

- `redline-modal` 全前缀 token 总数 = **39**；完整分布（`match(/redline-modal[a-zA-Z0-9_-]*/g)` 全文件统计，求和 39）：

| 幸存共享类 | 命中数 |
| --- | ---: |
| `redline-modal-backdrop` | **26** |
| `redline-modal-card` | **5** |
| `redline-modal-close` | **2** |
| `redline-modal-foot` | **2** |
| `redline-modal-head` | **2** |
| `redline-modal-title` | **2** |
| **合计** | **39** |

- 旧 slot id `redline-modal` 的裸 id 残留：单引号包裹 `'redline-modal'`=**0**；双引号包裹 `"redline-modal"`=**0**；反引号包裹 `` `redline-modal` ``=**0**；任意引号包裹（正则 `['"`]redline-modal['"`]`）=**0**；裸词边界 `redline-modal(?![a-zA-Z0-9_-])`=**0**。宿主产物 `lib/index.js` 中 `redline-modal` token=**0**。

### 2.6 保留能力与运行时字符串（`lib/client.js`，完整计数）

| 字符串 | 命中数 | 结论 |
| --- | ---: | --- |
| `redline-supervisor` | **108** | 存在 |
| `conversation.input.dock` | **4** | 存在 |
| `SUPERVISED_HANDOFF_ACTION` | **3** | 存在 |
| `dsh-context-redline:supervised-handoff` | **1** | 存在 |
| `Action Card` | **11** | 存在 |
| `redline-handoff` | **360** | 存在 |
| `redline-merge-section` | **29** | 存在 |
| `redline-diag` | **162** | 存在 |
| `redline-diag-trim-confirm` | **1** | 存在 |
| `turnOpen` | **19** | 存在 |

### 2.7 宿主产物 `lib/index.js`（完整计数）

| 字符串 | 命中数 |
| --- | ---: |
| `diagnostic.read` | **4** |
| `diagnostic.decide` | **2** |
| `diagnostic.clear` | **3** |
| `overriddenKeys` | **7** |
| `turnOpen` | **27** |
| `redline-diag` | **10** |
| `redline-supervisor` | **1** |

## 3. 最终 diff 精确统计（不含 `lib/`，仅 tracked）

- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未变）。原始输出保存于 `/tmp/wp5-final-gates2/artifacts-shortstat.log`、`artifacts-numstat.log`、`artifacts-name-status.log`、`artifacts-status.log`、`artifacts-untracked.log`。
- `git diff --shortstat -- . ':(exclude)lib'` → `150 files changed, 2181 insertions(+), 38415 deletions(-)`（`lib/` 被 `.gitignore:10` 忽略，不在 diff 中）。
- `git diff --numstat -- . ':(exclude)lib'` 完整 150 行求和：insertions **2181**、deletions **38415**、**净删行数 = 38415 - 2181 = 36234 行**；与 shortstat 一致。
- `git diff --name-status -- . ':(exclude)lib'`：**99 个 `D`（删除）+ 51 个 `M`（修改）**，无新增 tracked。
- `git status --porcelain=v1` 分类：` D`=**99**、` M`=**51**、`??`=**7**（1 个 evidence 目录 + 6 个非 evidence 新文件）；**tracked 净删文件数 = 99**。
- 与上一轮 `wp5-final-gates.md`（cleanup2 之前，`+2181/-38397`）相比：插入行不变，删除行 **+18**（正好是 cleanup2 双语删除的 9 键 × zh/en 18 条词典条目：`src/client/i18n.ts`），文件数 150 与 99 D / 51 M 不变。
- **按域统计（`git diff --numstat` 与 `git diff --name-status`，均不含 `lib/`）**：

| 域 | 变更文件数 | 删除文件数 | 修改文件数 | 插入行 | 删除行 | 净变化（插入-删除） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/client` | 67 | 54 | 13 | +612 | -16016 | -15404（净删 15404 行） |
| `src/host` | 2 | 0 | 2 | +64 | -6 | +58（净增 58 行） |
| `src/shared` | 1 | 0 | 1 | +49 | -2 | +47（净增 47 行） |
| `tests` | 67 | 45 | 22 | +1084 | -21437 | -20353（净删 20353 行） |
| `docs` + 双语 README | 8 | 0 | 8 | +318 | -892 | -574（净删 574 行） |
| `scripts` | 3 | 0 | 3 | +52 | -58 | -6（净删 6 行） |
| 根配置（`package.json`、`tsdown.config.ts`） | 2 | 0 | 2 | +2 | -4 | -2（净删 2 行） |
| **合计** | **150** | **99** | **51** | **+2181** | **-38415** | **-36234（净删 36234 行）** |

- 分域口径：`src/client` 含 i18n 词典（`src/client/i18n.ts`，本轮未再改源码，只继承上轮 tracked 修改）修改；`docs`+双语 README 为 `README.md`、`README.zh.md`、`docs/12,17,19,26,27,30` 共 8 个修改；`src/host` 仅 2 个诊断文件（`src/host/redline-diagnostic-ops.ts` +8/-5、`src/host/redline-diagnostics.ts` +56/-1）；`scripts` 为 3 个修改（`scripts/check-release-ready.mjs` +27/-6、`scripts/css-closure.mjs` +2/-3、`scripts/namespace-contract.mjs` +23/-49）；根配置为 `package.json`（+1/-3）与 `tsdown.config.ts`（+1/-1）。
- **未跟踪 6 个非 evidence 新文件清单与行数（不计入 `git diff stat`）**：

| 新文件 | 行数 |
| --- | ---: |
| `src/client/components/supervisorControls.tsx` | 221 |
| `src/client/styles/sharedModal.css` | 6 |
| `src/client/styles/worktreeMerge.css` | 48 |
| `tests/client-ui/wp2-shared-styles.spec.ts` | 356 |
| `tests/client-ui/wp2-supervisor-controls.spec.tsx` | 77 |
| `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` | 601 |
| **6 个合计** | **1309** |

- **evidence 目录**：写入本文件前 `evidence/redline-panel-retirement/` 有 **16** 个文件（baseline.md、diagnostic-surface.md、environment.md、requirements.md、wp1.md、wp2.md、wp2-fix.md、wp3.md、wp3-fix.md、wp4.md、wp4-fix.md、wp5-gates.md、wp5-final-gates.md、wp5-mutations.md、wp5-p3-cleanup.md、wp5-p3-cleanup2.md）；写入本文件后共 **17** 个 evidence 文件。`git ls-files --others --exclude-standard` 写本文件前 22 行（6 非 evidence 新文件 + 16 evidence 文件；注意 `git ls-files` 展开目录列出逐文件，而 `git status --porcelain` 仅显示 1 个 `?? evidence/redline-panel-retirement/` 目录条目）；写本文件后 23 行。
- 口径不混淆：`git diff` 的 150 files / 99 D / 51 M / +2181 / -38415 / 净删 36234 行只统计 tracked 修改与删除，不含 6 个未跟踪新文件（+1309 行）与 evidence；若计入 6 个新文件的产品口径为 99 个 tracked 删除 + 6 个新文件、+3490 / -38415（净删 34925 行），但 `git diff` 原样口径仍是 **150 个 tracked 文件、净删 99 个 tracked 文件、净删 36234 行**。

## 4. 红线核查

原始输出保存于 `/tmp/wp5-final-gates2/artifacts-redline.log`；脚本 diff 全文已读取核对并保存于 `/tmp/wp5-final-gates2/artifacts-extra.log`。

| 核查项 | 最终实测结果 |
| --- | --- |
| `demo/` 无改动 | `git status --porcelain -- demo/` 0 行；`git diff -- demo/` 0 行；tracked `git ls-files demo` 12 个文件、磁盘 `find demo -type f` 12 个文件；demo 两条门禁 exit 0（44 id / 146 class / 27 讲解键；261 项 / 失败 0） |
| 根保留文件存在未改 | `icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 全部 EXISTS，`git status --porcelain -- <file>` 各 0 行、`git diff -- <file>` 各 0 行；`package.json` 仅移除 `dsh.client.inject` 中不再使用的 `@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-ui-sidebar-right`（+1/-3），`files`/`icon` 未改 |
| `lib` 入口非空且未手删 | 6 个入口全部非空：`lib/index.js` 1561272、`lib/index.d.ts` 41550、`lib/client.js` 621109、`lib/client.js.map` 1249842、`lib/cli/guard-card-lint.js` 176456、`lib/cli/doctor.js` 34553 字节（mtime 均 `2026-12-18 02:47:47`）；`git check-ignore -v lib lib/client.js` 命中 `.gitignore:10:lib/`；`git status --porcelain -- lib` 0 行；本子代理未执行任何 `rm`/clean 命令，仅门禁 1/8/9 的构建覆盖；`check:lib-stale` exit 0：`lib/ 比所有构建输入新（lib: 2026-12-18 02:47:47）→ 可以重启` |
| `tests/client` 非空 | `find tests/client -type f` 共 **9** 个文件：6 个 spec（`format.spec.ts`、`i18n.spec.ts`、`index.spec.ts`、`primitives.spec.ts`、`services.spec.ts`、`viewkit.spec.ts`）+ `setup.ts` + `helpers/harness.ts` + `helpers/kit.ts`；全量 vitest 与 verify 均通过（client 项目 6 文件通过） |
| `src/host` 仅 2 个诊断文件修改 | `git diff --name-status -- src/host` 仅 2 个 `M`：`src/host/redline-diagnostic-ops.ts`、`src/host/redline-diagnostics.ts`；`src/host` 删除数 0；`git ls-files src/host` 82 个文件；宿主测试在全量 vitest/verify 中全绿 |
| `scripts` 核心未弱化 | 仅 3 个脚本修改：`scripts/check-release-ready.mjs`（+27/-6：把旧单文件探针检查升级为递归扫描 `src/client/**/*.ts,tsx` 且空扫描 fail-closed，核心探针检测保留）、`scripts/css-closure.mjs`（+2/-3：仅移除旧面板已无使用方的 3 个 `MARKER_CLASSES` 白名单项，闭包/自足/产物级/作用域逻辑未改）、`scripts/namespace-contract.mjs`（+23/-49：旧 slot 检查升级为 `redline*` + 4 个退役 slot 负向防回流，核心命名空间检查保留）；`scripts/i18n-orphans.mjs`、`scripts/check-docs.mjs`、`scripts/check-workflows.mjs`、`scripts/check-package.mjs`、`scripts/release-check.mjs`、`scripts/verify-carryin.sh`、`scripts/check-lib-stale.mjs` 与 HEAD 零 diff；门禁实测 namespace 25 项失败 0、css 8 表 257 类 223 used 自足、i18n 392 行首键通过、check-docs 17 份通过 |
| 三变异文件哈希与 `wp5-mutations.md` 原哈希一致 | 门禁前与全部门禁后两次核对一致：`src/client/redlineDiagnostics.ts` = `aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06`（原哈希一致）；`src/client/components/diagnostics.tsx` = `2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc`（一致）；`src/client/index.ts` = `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`（一致）；均为既有 WP1/WP3 修改，无变异残留 |

### 4.1 其他红线与一致性

- HEAD 未变：`git rev-parse HEAD` = `ad6632982c162bfcaab31dbb4b58a02f9a48a458`；本子代理未执行 commit/push/tag、publish、install、profile 修改或 `dsh web` 重启。
- 全部门禁前后 `git status --porcelain` 完全一致（`diff pre-status.txt post-status.txt` exit 0，157 行：99 D + 51 M + 7 ??）；本子代理唯一新增磁盘文件为本证据文件（位于已未跟踪的 `evidence/redline-panel-retirement/` 目录内，porcelain 的 7 个 `??` 条目不变；untracked 逐文件数 22→23）。
- 未修改 `demo/`、根保留文件、任何源码/测试/测试断言/文档/脚本；未弱化任何门禁或删除断言。
- 未进行人工视觉/真机验收（不在本任务权限内）；未重启 `dsh web`。

## 5. 失败项与说明

- **失败项：无**。11 项门禁全部 exit 0，补充 `git diff --check` exit 0。
- 与上一轮 `wp5-final-gates.md`（cleanup2 之前）的预期差异：i18n 门禁行首键 401→**392**（实际 zh/en 词典键 412→**403**，删 9 键×2 语 18 条）；CSS 仍 8 份样式 / 257 类 / 223 used；四项目测试仍 `137 files / 3103 tests`；全量 vitest 仍 `180 files / 3912 tests`；`lib/client.js` 621109 字节 / SHA-256 `4ff50a3bc33c04a5eb356c29307f522dd6166e2522d691c8b72c9ef7250af9e5`；tracked diff 删除行 38397→**38415**（+18，正好为 18 条已删词典条目），其余文件数/插入行/域统计不变。
- 全部 11 项门禁与补充检查的完整日志、退出码、探针输出与原始 diff 统计保存在 `/tmp/wp5-final-gates2/`，可复核。

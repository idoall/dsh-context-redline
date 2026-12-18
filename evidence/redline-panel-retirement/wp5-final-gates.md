# WP5 最终全量门禁证据（P3 清理后重跑）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（WP5 最终全量门禁执行子代理 wp5-final-gates）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；执行环境 Node v26.13.1 / pnpm 10.33.1；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458`（`git log -1`：`merge(guard): 合并 dev 的督导闭环、回填、诊断与出卡修复`）未变。
- 边界遵守：未执行 commit/push/tag/publish、pnpm install、profile 修改、重启 `dsh web`；未改/删 `demo/` 与根保留文件；未手删 `lib/`（只由 `pnpm verify` / `release-check` / `pack --dry-run` 的 build 覆盖重建）；除本证据文件 `evidence/redline-panel-retirement/wp5-final-gates.md` 外未改任何源码/测试/脚本/文档。P3 清理后的最终文件状态全部重新实测，未复用旧结果：P3 清理前的旧 `wp5-gates.md` 在本文件中仅作对比引用（其 147 files / 3104 tests / 46 次 redline-modal 等已被本次实测数字取代）。
- 原始日志目录：`/tmp/wp5-final-gates/`。每项门禁的完整 stdout+stderr 保存为 `NN-name.log`，退出码单独保存为 `NN-name.exit`（内容 `EXIT_CODE=0`）。严格按用户 1→11 顺序串行执行，未并行、未跳项。
- 开始时基线核对：`git status --porcelain` 157 行（99 D + 51 M + 7 ??），写入本文件前/后 `diff pre-status.txt post-status.txt` exit 0（evidence 目录原本即一个未跟踪条目，新增本文件不改变 porcelain 集合）。

## 1. 11 项门禁：命令、退出码与关键计数（最终文件状态）

| # | 命令（在 worktree 根执行） | exit | 日志 | 关键计数/摘要 |
| --- | --- | ---: | --- | --- |
| 1 | `pnpm verify` | 0 | `/tmp/wp5-final-gates/01-verify.log` | 9 个子阶段全部执行并通过：`typecheck`（`tsc --noEmit` 无输出）；`lint`（`Found 0 warnings and 0 errors.` / 342 files / 88 rules）；`check-docs`（17 份当前文档）；`check-version-ssot`（通过）；`namespace-contract`（共 25 项，失败 0 项）；`css-closure`（8 份样式 / 257 个类 / 223 个 redline 类 used 全部自足且不外泄；色板声明 12 / 读取 3；工具类作用域 24 条未收缩 0；标记类白名单 0 个）；`i18n-orphans`（401 个键 / 360 个语料文件 / 22 个动态前缀，通过）；`build`（4 个 target Build complete：doctor 34.55 kB、guard-card-lint 176.46 kB、`lib/client.js` 622.64 kB + map 1.25 MB、`lib/index.js` 1.56 MB + `lib/index.d.ts` 41.55 kB）；最终子阶段 `pnpm test`（Test Files **137 passed (137)**；Tests **3103 passed (3103)**；Duration 98.03s；stderr 仅既有 React act() 警告，无失败） |
| 2 | `./node_modules/.bin/vitest run` | 0 | `/tmp/wp5-final-gates/02-vitest-run.log` | 7 个 project 全部运行；用 `vitest list --filesOnly --project <name>` 实测文件数：edit 27、channel 83、client-ui 16、client-logic 11、host 36（`tests/host` 25 + `tests/shared` 11）、spike 1、client 6，合计 **180**。Test Files **180 passed (180)**；Tests **3912 passed (3912)**；Duration 103.76s；无失败；stderr 仅既有 React 警告 |
| 3 | `node scripts/check-workflows.mjs` | 0 | `/tmp/wp5-final-gates/03-workflows.log` | `✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)` |
| 4 | `node scripts/check-package.mjs` | 0 | `/tmp/wp5-final-gates/04-package.log` | `✅ npm package contract passed (dsh-context-redline@0.10.1, 18 files, dry-run)` |
| 5 | `node demo/check-static.mjs` | 0 | `/tmp/wp5-final-gates/05-demo-static.log` | `检查：44 个 id · 146 个 class · 27 个讲解键`；`✅ 静态契约检查通过` |
| 6 | `node demo/check-runtime.mjs` | 0 | `/tmp/wp5-final-gates/06-demo-runtime.log` | 日志 268 行，末行 `共 261 项，失败 0 项` |
| 7 | `node scripts/check-release-ready.mjs` | 0 | `/tmp/wp5-final-gates/07-release-ready.log` | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` |
| 8 | `node scripts/release-check.mjs` | 0 | `/tmp/wp5-final-gates/08-release-check.log` | `发布前自检（只读）—— 15 步`，`全部通过（共 15 步）`；含文档/版本 SSOT/工作流/命名空间/typecheck/lint/build/package 18 files/门禁 lane 137 files/非门禁 lane 43 files/css 闭包 8 份样式 257 类/i18n 401 键/demo static/demo runtime 261 项 0 失败/发布就绪 |
| 9 | `pnpm pack --dry-run` | 0 | `/tmp/wp5-final-gates/09-pack-dry-run.log` | prepack build（+ prepare build）通过；`dsh-context-redline@0.10.1` Tarball Contents **18 个文件**：CHANGELOG.md、cordis.patch.yml、icon.svg、lib/cli/doctor.js、lib/cli/guard-card-lint.js、lib/client.js、lib/client.js.map、lib/index.d.ts、lib/index.js、LICENSE、LICENSE-Apache-2.0、locale/en.json、locale/zh.json、NOTICE、package.json、README.md、README.zh.md、UPSTREAM.md |
| 10 | `bash scripts/verify-carryin.sh` | 0 | `/tmp/wp5-final-gates/10-verify-carryin.log` | 真实 git 临时仓跑 `lib/` 产物；9 个方向逐个判定：a exit=0、b exit=1、c exit=0、d exit=1、e exit=1、e0 exit=0、f exit=1、g exit=1、h exit=1（a/c/e0 为 ok exit 0，b/d/e/f/g/h 为 ok exit 1）；末行 `✓ 9/9 全部符合判定表` |
| 11 | `pnpm run check:lib-stale` | 0 | `/tmp/wp5-final-gates/11-check-lib-stale.log` | `lib/ 比所有构建输入新（lib: 2026-12-18 02:23:18）→ 可以重启`；产物完整且新鲜 |
| 补充 | `git diff --check` | 0 | `/tmp/wp5-final-gates/diff-check.log` | 无输出（exit 0） |

### 1.1 日志完整性与退出码文件（全部存在且非空）

| 门禁 | exit 文件内容 | 完整日志行数/字节 | 日志 SHA-256 |
| --- | --- | --- | --- |
| 01 verify | `01-verify.exit` = `EXIT_CODE=0` | 885 行 / 49298 字节 | `839ccb8704fa0308009f39ed210410abfbe78e246f10e44a365735dd366e3be0` |
| 02 vitest run | `02-vitest-run.exit` = `EXIT_CODE=0` | 745 行 / 42129 字节 | `12274f065fe9f4190d35db3061c78f75560df65bd70f97658463ebe45792e4c7` |
| 03 workflows | `03-workflows.exit` = `EXIT_CODE=0` | 1 行 / 93 字节 | `8acf8f333b24730c9e138cf7084d90fc508cd704e7057312e49c80ec71413eb1` |
| 04 package | `04-package.exit` = `EXIT_CODE=0` | 1 行 / 80 字节 | `24187e5b220aeacf6fd169bd86658655f78421fb5a958763294176c047bfd92a` |
| 05 demo static | `05-demo-static.exit` = `EXIT_CODE=0` | 2 行 / 84 字节 | `1c59f5b04c246e683c63c0462f3f53bf3d7cfd0136c835257d472f135be3c387` |
| 06 demo runtime | `06-demo-runtime.exit` = `EXIT_CODE=0` | 268 行 / 23442 字节 | `a50b7a61ea9e1a7134014fbcb3e04ddf3d993e0fcbda75cc66fa77dea83b6a1d` |
| 07 release-ready | `07-release-ready.exit` = `EXIT_CODE=0` | 1 行 / 77 字节 | `dd2cba2f48993c44adcc123845373460e493ba2f2ac02daa06c840820798793e` |
| 08 release-check | `08-release-check.exit` = `EXIT_CODE=0` | 34 行 / 1492 字节 | `f6688a679b7d371aecd02f6015bb0d63d6e8a73898509d56a38ded7f2c9c5b74` |
| 09 pack dry-run | `09-pack-dry-run.exit` = `EXIT_CODE=0` | 128 行 / 6513 字节 | `67f49d6893fb760314e769c1862b4430a0bdd0f6857da490e4c458a7dafc55be` |
| 10 verify-carryin | `10-verify-carryin.exit` = `EXIT_CODE=0` | 12 行 / 521 字节 | `98f2394ca507b9181a411dde376024161cee547bccdb69d28821571e478e20d9` |
| 11 check-lib-stale | `11-check-lib-stale.exit` = `EXIT_CODE=0` | 5 行 / 262 字节 | `4af392f7b9d84d27f027ea13e3a5e7d19fac12afcf07cfe48d8b9ff2d97442da` |

### 1.2 verify 子阶段顺序说明

`verify` 链为：`pnpm run typecheck && pnpm run lint && node scripts/check-docs.mjs && node scripts/check-version-ssot.mjs && pnpm run namespace-contract && node scripts/css-closure.mjs && node scripts/i18n-orphans.mjs && pnpm run build && pnpm run test`。日志中 9 个子阶段依次有输出并执行到最终子阶段 `pnpm test`（`vitest run --project edit --project channel --project client-logic --project client-ui`），最终计数 `Test Files 137 passed (137)`、`Tests 3103 passed (3103)`；整条 `&&` 链总退出码 0 且后续子阶段均实际运行，说明任一前置子阶段未失败。

## 2. 产物级实证（A：最终构建后的 `lib/`）

- 最终产物由门禁 9 `pnpm pack --dry-run` 的 prepack/prepare build 于 2026-12-18 02:23:18 覆盖重建（此后未再改动源码或执行构建）。
- `lib/client.js`：**622640 字节**、12922 行，mtime `2026-12-18 02:23:18`，SHA-256 `5262e0935dde1f6d479f1c43dac2b70685979fcfaf3e8a427f984b73a91b55e2`（与 wp5-p3-cleanup.md 记录的清理后哈希一致）。
- `lib/index.js`：1561272 字节，38154 行，SHA-256 `4b000fe776b49cfe34b2a3c1b597c810993be0e9d7393664334998b0d69eab3b`。
- 计数方法：对每个固定字符串执行 `rg -F --count-matches --no-filename -- '<pattern>' <file>`（`rg_rc=1` 且无输出规范化为 0 命中）；完整结果保存在 `/tmp/wp5-final-gates/artifacts-rg.log`。另用 Node 脚本（`/tmp/wp5-final-gates/probe.cjs`）对 `redline-modal` 的引号包裹/裸词边界形式做全文件扫描。

### 2.1 `lib/client.js` 旧面板入口标识（逐项完整计数）

| 旧标识 | 命中数 | rg 退出码 | 结论 |
| --- | ---: | ---: | --- |
| `conversation.view` | **0** | 1 | 清零 |
| `sidebar.right.pane.tab` | **0** | 1 | 清零 |
| `conversation.chat.assistant-actions` | **0** | 1 | 清零 |
| `conversation.input.overlay` | **0** | 1 | 清零 |
| `redline-jump` | **0** | 1 | 清零 |
| `redline-root` | **0** | 1 | 清零 |

### 2.2 `lib/client.js` 旧弹窗作用域（逐项完整计数）

| 旧弹窗作用域标识 | 命中数 | rg 退出码 | 结论 |
| --- | ---: | ---: | --- |
| `data-redline-confirm` | **0** | 1 | 清零 |
| `data-redline-anchor-modal` | **0** | 1 | 清零 |
| `redline-gate-card` | **0** | 1 | 清零 |
| `redline-density-compact` | **0** | 1 | 清零 |

### 2.3 `redline-modal` 前缀细分：共享样式类保留 vs 旧 slot id 清零

- `rg -F --count-matches 'redline-modal' lib/client.js` = **39**（rc=0）。`rg -o 'redline-modal[a-zA-Z0-9_-]*' lib/client.js | sort | uniq -c` 完整分布（与 39 求和一致）：

| 幸存共享类 | `lib/client.js` 命中 |
| --- | ---: |
| `redline-modal-backdrop` | 26 |
| `redline-modal-card` | 5 |
| `redline-modal-close` | 2 |
| `redline-modal-foot` | 2 |
| `redline-modal-head` | 2 |
| `redline-modal-title` | 2 |
| **合计** | **39** |

- 旧 slot id `redline-modal` 字面量（裸词或带引号）计数：
  - `rg -F --count-matches -- "'redline-modal'" lib/client.js` = **0**（rc=1）；
  - `rg -F --count-matches -- '"redline-modal"' lib/client.js` = **0**（rc=1）；
  - Node 脚本全文件匹配 `['"\`]redline-modal['"\`]`（单/双/反引号包裹）= **0**；
  - 裸词边界 `/redline-modal(?![a-zA-Z0-9_-])/` = **0**；`rg -P -o --count-matches 'redline-modal(?![a-zA-Z0-9_-])' lib/client.js` = 0（rc=1）。
  - `lib/index.js` 中 `redline-modal` 亦为 0。
- 为何类前缀保留是 WP2 共享样式需要（不是旧面板入口残留）：
  - 旧 `src/client/styles/modal.css` 已删除；WP2-03 将 `.redline-modal-backdrop` / `.redline-modal-card` / `.redline-modal-head` / `.redline-modal-title` / `.redline-modal-close` 5 个弹窗壳类迁入 `src/client/styles/sharedModal.css:2-6`，供幸存的 `src/client/components/worktreeMerge.tsx:667-748` 合并/结果弹窗（WorktreeMergeArea，由 SupervisorDock 挂载）使用；
  - `src/client/styles/worktreeMerge.css:48` 将 `.redline-modal-foot` 绑定在真实作用域 ``.redline-modal-card.redline-merge-dialog .redline-modal-foot`` 下（共同构成合并弹窗底栏）。
  - 旧入口 id `redline-modal` 来自基线 HEAD 的 `src/client/index.ts:131-133`（`ctx.slots.inject('conversation.input.overlay', ... id: 'redline-modal')`），该 slot 注入与 id 已删除；当前 `src/client/index.ts` 仅注册 `conversation.input.dock` 的 `redline-supervisor`（:73）与 Action Card 的 `dsh-context-redline`（:107），**旧入口 id 已清零**（产物 0 命中、源码 `'redline-modal'`/`"redline-modal"` 0 命中）。
- 口径变化说明：P3 清理前旧 `wp5-gates.md` 记 46（其中 card 12），P3-5 删除 `base.css` 中退役的旧弹窗作用域选择器（`data-redline-confirm`/`data-redline-anchor-modal`/`redline-gate-card`/`redline-density-compact`）后现为 39（card 5）；39 全部落在上述 6 个幸存共享类内，无裸旧 id。

### 2.4 保留能力与运行时字符串（完整计数）

`lib/client.js`：

| 字符串 | 命中数 | rg 退出码 | 说明 |
| --- | ---: | ---: | --- |
| `redline-supervisor` | **108** | 0 | SupervisorDock/督导能力字符串存在 |
| `redline-supervisor-dock` | **53** | 0 | Dock DOM/样式根存在 |
| `conversation.input.dock` | **4** | 0 | Dock slot 注册名存在 |
| `SUPERVISED_HANDOFF_ACTION` | **3** | 0 | Action Card 运行时 action 常量存在 |
| `dsh-context-redline:supervised-handoff` | **1** | 0 | Action Card action id 存在 |
| `Action Card` | **11** | 0 | Action Card 运行时文案存在 |
| `action-card` | **8** | 0 | Action Card 相关字符串存在 |
| `redline-handoff` | **360** | 0 | Handoff Action Card 样式/类名存在 |
| `redline-merge-section` | **29** | 0 | WorktreeMerge 样式/类名存在 |
| `redline-diag` | **162** | 0 | 诊断样式类名保留在客户端包（`diagnostics.css` 被入口导入） |
| `redline-diag-trim-confirm` | **1** | 0 | 诊断行内确认框样式类存在 |
| `turnOpen` | **19** | 0 | 诊断/宿主相关运行时字段名存在于客户端包 |
| `diagnostic.read` / `diagnostic.decide` / `diagnostic.clear` / `overriddenKeys` | **0** / **0** / **0** / **0** | 1 | 客户端未注册诊断 UI 入口（F1 决策），诊断卡源码保留未挂载，客户端 bundle 不含这些 RPC 调用 |

宿主产物 `lib/index.js`（同一 `rg -F` 方法）：

| 字符串 | `lib/index.js` 命中数 | rg 退出码 |
| --- | ---: | ---: |
| `diagnostic.read` | **4** | 0 |
| `diagnostic.decide` | **2** | 0 |
| `diagnostic.clear` | **3** | 0 |
| `overriddenKeys` | **7** | 0 |
| `turnOpen` | **27** | 0 |
| `redline-diag` | **10** | 0 |
| `redline-supervisor` | **1** | 0 |

## 3. 最终 diff 精确统计（B：不含 `lib/`，仅 tracked）

- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未变）。
- 命令与原始输出（保存于 `/tmp/wp5-final-gates/artifacts-numstat.log`、`artifacts-name-status.log`、`artifacts-status.log`、`artifacts-untracked.log`）：
  - `git diff --shortstat -- . ':(exclude)lib'` → ` 150 files changed, 2181 insertions(+), 38397 deletions(-)`（与不带 exclude 的 `git diff --shortstat` 相同；`lib/` 被 `.gitignore:10` 忽略，不在 diff 中）。
  - `git diff --numstat -- . ':(exclude)lib'` 完整 150 行求和：insertions **2181**、deletions **38397**、**净删行数 = 38397 - 2181 = 36216 行**；与 shortstat 一致。
  - `git diff --name-status -- . ':(exclude)lib'`：99 个 `D`（删除）+ 51 个 `M`（修改），无新增 tracked。
  - `git status --porcelain=v1` 分类：` D`=**99**、` M`=**51**、`??`=**7**（1 个 evidence 目录 + 6 个新文件）；**tracked 净删文件数 = 99**。
- **按域统计（`git diff --numstat` 与 `git diff --name-status`，均不含 `lib/`）**：

| 域 | 变更文件数 | 删除文件数 | 修改文件数 | 插入行 | 删除行 | 净变化（插入-删除） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/client` | 67 | 54 | 13 | +612 | -15998 | -15386（净删 15386 行） |
| `src/host` | 2 | 0 | 2 | +64 | -6 | +58（净增 58 行） |
| `src/shared` | 1 | 0 | 1 | +49 | -2 | +47（净增 47 行） |
| `tests` | 67 | 45 | 22 | +1084 | -21437 | -20353（净删 20353 行） |
| `docs` + 双语 README | 8 | 0 | 8 | +318 | -892 | -574（净删 574 行） |
| `scripts` | 3 | 0 | 3 | +52 | -58 | -6（净删 6 行） |
| 根配置（`package.json`、`tsdown.config.ts`） | 2 | 0 | 2 | +2 | -4 | -2（净删 2 行） |
| **合计** | **150** | **99** | **51** | **+2181** | **-38397** | **-36216（净删 36216 行）** |

- 分域口径：`src/client` 含 i18n 词典（`src/client/i18n.ts`）修改；`docs`+双语 README 为 `README.md`、`README.zh.md`、`docs/12,17,19,26,27,30` 8 个修改；`src/host` 仅 2 个诊断文件；`scripts` 为 3 个修改；根配置为 `package.json`（+1/-3）与 `tsdown.config.ts`（+1/-1）。
- 与 P3 清理前旧 `wp5-gates.md` 的 147 files / 2163 ins / 38252 del 相比，本次最终为 150 files / 2181 ins / 38397 del（P3 清理新增的 tracked 修改：`mergeActionBus.ts`、`worktreeMerge.tsx`、`base.css`、`stats.css` 以及 i18n/测试等，合计多 3 个修改文件、+18 插入、+145 删除）；旧数字作废，以本表为准。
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

- **evidence 目录**：写入本文件前未跟踪的 evidence 文件 **14 个**（`baseline.md` 157、`diagnostic-surface.md` 214、`environment.md` 115、`requirements.md` 126、`wp1.md` 111、`wp2.md` 103、`wp2-fix.md` 104、`wp3.md` 163、`wp3-fix.md` 62、`wp4.md` 121、`wp4-fix.md` 49、`wp5-gates.md` 182、`wp5-mutations.md` 108、`wp5-p3-cleanup.md` 99，合计 1714 行）；写入本文件后共 **15 个** evidence 文件。`git ls-files --others --exclude-standard` 共 20 行（6 非 evidence + 14 旧 evidence；本文件写入后 21 行）。
- 口径不混淆：`git diff` 的 150/99/51/+2181/-38397/-36216 只统计 tracked 修改/删除，不含 6 个未跟踪新文件（+1309 行）与 evidence；若计入 6 个新文件的产品口径为 99 个 tracked 删除 + 6 个新文件、+3490 / -38397（净删 34907 行），但 `git diff --stat` 原样口径仍是 **净删 99 个 tracked 文件、净删 36216 行**。

## 4. 红线核查（C）

原始输出保存于 `/tmp/wp5-final-gates/artifacts-redline.log`；脚本 diff 全文已逐行读取核对（`git diff -- scripts/`）。

| 核查项 | 实测结果 | 证据 |
| --- | --- | --- |
| `demo/` 无改动 | `git status --porcelain -- demo/` 0 行；`git diff -- demo/` 0 行；`git ls-files demo` 12 个文件（build-standalone.mjs、check-runtime.mjs、check-static.mjs、demo.css、demo.js、dialog-demo.html、redline-panel.html、redline-panel.standalone.html、run-summary-demo.html、serve.py、serve.sh、simple.html）；demo 两条门禁 exit 0（44 id/146 class/27 键；261 项 0 失败） | artifacts-redline.log；05/06 日志 |
| 根保留文件存在未改 | `icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 均 EXISTS，`git status --porcelain -- <file>` 0 行，`git diff -- <file>` 0 行；`package.json` 仅移除 `dsh.client.inject` 中已不用的 `@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-ui-sidebar-right`（+1/-3），`files`/`icon` 字段未改 | artifacts-redline.log；package.json diff |
| `lib` 未手删 | 6 个入口全部非空：`lib/index.js` 1561272、`lib/index.d.ts` 41550、`lib/client.js` 622640、`lib/client.js.map` 1251595、`lib/cli/guard-card-lint.js` 176456、`lib/cli/doctor.js` 34553 字节（mtime 均为 2026-12-18 02:23:18）；`git check-ignore -v lib lib/client.js` 命中 `.gitignore:10:lib/`；`git status --porcelain` 中 `lib/` 项 0（仅 `--ignored` 显示 `!! lib/`）；本子代理未执行任何 `rm`/clean 命令；仅由门禁 1/8/9 的 build 覆盖（tsdown 日志 `Cleaning 7 files` 后重新生成全部 4 个 target）；`check:lib-stale` exit 0：`lib/ 比所有构建输入新（lib: 2026-12-18 02:23:18）→ 可以重启` | artifacts-redline.log；01/08/09/11 日志 |
| `tests/client` 非空 | `find tests/client -type f` 共 **9** 个文件：6 个 spec（`format.spec.ts`、`i18n.spec.ts`、`index.spec.ts`、`primitives.spec.ts`、`services.spec.ts`、`viewkit.spec.ts`）+ `setup.ts` + `helpers/harness.ts` + `helpers/kit.ts`；全量 vitest 与 verify 均通过 | artifacts-redline.log；01/02 日志 |
| `src/host` 只允许 2 个诊断文件 | `git diff --name-status -- src/host` 仅 2 个 `M`：`src/host/redline-diagnostic-ops.ts`（+8/-5）、`src/host/redline-diagnostics.ts`（+56/-1）；`src/host` 无删除（`git status --porcelain -- src/host` 的 ` D` 计数 0）；`git ls-files src/host` 82 个文件；与 requirements F4/R6 一致（仅诊断契约增强） | artifacts-redline.log |
| `scripts` 门禁未弱化 | 仅 3 个脚本修改：`scripts/check-release-ready.mjs`（+27/-6）：把硬编码 `contextView.tsx` 改为递归遍历 `src/client/**/*.ts,tsx` 的 `walkClientTs`，并列 `src/client` 无可扫描源码时 fail-closed 报 problem，核心探针检测保留；`scripts/css-closure.mjs`（+2/-3）：只删除旧面板已无使用方的 3 个 `MARKER_CLASSES` 白名单项（redline-col-stats / redline-cols-main / redline-down），核心闭包/自足/产物级/工具类作用域逻辑未改；`scripts/namespace-contract.mjs`（+23/-49）：旧 slot 检查升级为 `redline*` + 4 个退役 slot（conversation.view、sidebar.right.pane.tab、conversation.chat.assistant-actions、conversation.input.overlay）负向防回流（`RETIRED_PANEL_SLOTS` + 注册/inject 解析），删除旧 sidebar.ts/command.ts/入口标签死断言，核心命名空间检查保留；`scripts/i18n-orphans.mjs`、`scripts/check-docs.mjs`、`scripts/check-workflows.mjs`、`scripts/check-package.mjs`、`scripts/release-check.mjs`、`scripts/verify-carryin.sh`、`scripts/check-lib-stale.mjs` 与 HEAD 零 diff（`git diff --quiet HEAD -- scripts/i18n-orphans.mjs scripts/check-docs.mjs` rc=0）；namespace 实测共 25 项失败 0 项 | git diff -- scripts/；artifacts-redline.log；01/07/08 日志 |
| 三变异文件 sha256 与 `wp5-mutations.md` 原哈希一致 | `src/client/redlineDiagnostics.ts` = `aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06`（原哈希一致；mtime 2026-12-17 23:29:19；16147 字节）；`src/client/components/diagnostics.tsx` = `2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc`（一致；mtime 2026-12-18 01:18:44；25543 字节）；`src/client/index.ts` = `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`（一致；mtime 2026-12-18 01:30:55；5090 字节）；均在开始时（门禁前）与全部门禁后两次核对一致，P3 清理未改它们，无变异残留 | artifacts-redline.log；本文件写入前 shasum 实测 |

### 4.1 其他红线与一致性

- HEAD 未变：`git rev-parse HEAD` = `ad6632982c162bfcaab31dbb4b58a02f9a48a458`；本子代理未执行 commit/push/tag、publish、install、profile 修改或 `dsh web` 重启。
- 开始与结束时 `git status --porcelain` 完全一致（`diff` exit 0，157 行）；唯一新增文件为本证据文件（位于已未跟踪的 `evidence/redline-panel-retirement/` 目录内，不改变 porcelain 条目集合）。
- 未修改 `demo/`、根保留文件、任何源码/测试/文档；未弱化任何门禁或删除断言。
- 未进行人工视觉/真机验收（不在本任务权限内）；未重启 `dsh web`。

## 5. 失败项与说明

- **失败项：无**。11 项门禁全部 exit 0，补充的 `git diff --check` exit 0。
- 与 P3 清理前旧 `wp5-gates.md` 的差异（均为 P3 清理的预期结果，非失败）：verify 内 `pnpm test` 3104→**3103** tests、全量 vitest 3913→**3912** tests（P3 清理按 wp5-p3-cleanup.md §1.2 删除了只守护已删 `worktree.*` 文案的旧 T4-C5 测试；Test Files 137/180 均不变；P3-4 另删了一个恒假死条件块，不涉及测试计数）；i18n 键 419→**401**；CSS 类 259→**257**（退役 redline-gate-card / redline-density-compact 两个类）；`lib/client.js` 中 `redline-modal` 46→**39**（旧弹窗作用域选择器从 base.css 清理后 card 12→5）；diff files 147→**150**、+2163/-38252→**+2181/-38397**。旧 `wp5-gates.md` 与 `wp5-p3-cleanup.md` 已在各自正文说明其历史口径；最终状态以本文件实测为准。
- 全部 11 项门禁的完整日志与退出码保存在 `/tmp/wp5-final-gates/`，可复核。

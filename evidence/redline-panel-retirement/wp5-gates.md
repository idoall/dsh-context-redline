# WP5 全量验收门禁、产物实证与红线核查证据

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（全量验收门禁执行子代理 wp5-gates）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；执行环境 Node v26.13.1 / pnpm 10.33.1；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未变（未 commit/push/tag）。
- 约束遵守：未执行 commit/push/tag、npm publish、pnpm install、profile 修改、重启 dsh web；未改/删 `demo/` 与根保留文件；未手动删除任何 `lib/` 产物（`lib/` 仅由 `pnpm verify` 内 build、`release-check` 内 build 与 `pnpm pack --dry-run` 的 prepack build 覆盖重建）；除本证据文件 `evidence/redline-panel-retirement/wp5-gates.md` 外未改源码/测试/脚本/文档。
- 原始日志目录：`/tmp/wp5-gates/`。每个门禁的命令标准输出与标准错误完整重定向保存为 `NN-name.log`，退出码另行保存为 `NN-name.exit`；以下计数均来自完整日志解析，未用 `head` 抽样断言。
- 执行顺序：严格按用户列出的 1→11 顺序逐个串行执行，未并行、未跳项。

## 1. 11 项门禁命令、退出码与关键计数

| # | 命令（在 worktree 根执行） | exit | 日志 | 关键计数/摘要 |
| --- | --- | ---: | --- | --- |
| 1 | `pnpm verify` | 0 | `/tmp/wp5-gates/01-verify.log` | 9 个子阶段全部执行并通过：`typecheck`（`tsc --noEmit` 无输出）；`lint`（`Found 0 warnings and 0 errors.` / 342 files / 88 rules）；`check-docs`（17 份当前文档）；`check-version-ssot`（通过）；`namespace-contract`（共 25 项，失败 0 项）；`css-closure`（8 份样式 / 259 个类 / 223 个 used 全部自足；标记类白名单 0；24 条工具类作用域规则未收缩 0）；`i18n-orphans`（419 个键 / 360 个语料文件 / 22 个动态前缀，通过）；`build`（4 个 target 均 Build complete：doctor 34.55 kB、guard-card-lint 176.46 kB、`lib/client.js` 626.66 kB + map 1.26 MB、`lib/index.js` 1.56 MB + `lib/index.d.ts` 41.55 kB）；最终子阶段 `pnpm test`（Test Files **137 passed (137)**；Tests **3104 passed (3104)**；Duration 94.70s；stderr 仅有既有 React act()/key 警告，无失败） |
| 2 | `./node_modules/.bin/vitest run` | 0 | `/tmp/wp5-gates/02-vitest-run.log` | 7 个 project 全部运行（文件数按 vitest.config.ts include 统计：edit 27、channel 83、client-ui 16、client-logic 11、host 36 [host 25 + shared 11]、spike 1、client 6，合计 180）；Test Files **180 passed (180)**；Tests **3913 passed (3913)**；Duration 102.62s；dot reporter 汇总所有 project，无失败；stderr 仅有既有 React 警告 |
| 3 | `node scripts/check-workflows.mjs` | 0 | `/tmp/wp5-gates/03-workflows.log` | `✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)` |
| 4 | `node scripts/check-package.mjs` | 0 | `/tmp/wp5-gates/04-package.log` | `✅ npm package contract passed (dsh-context-redline@0.10.1, 18 files, dry-run)` |
| 5 | `node demo/check-static.mjs` | 0 | `/tmp/wp5-gates/05-demo-static.log` | `检查：44 个 id · 146 个 class · 27 个讲解键`；`✅ 静态契约检查通过` |
| 6 | `node demo/check-runtime.mjs` | 0 | `/tmp/wp5-gates/06-demo-runtime.log` | 日志 268 行，逐项输出，末行 `共 261 项，失败 0 项` |
| 7 | `node scripts/check-release-ready.mjs` | 0 | `/tmp/wp5-gates/07-release-ready.log` | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` |
| 8 | `node scripts/release-check.mjs` | 0 | `/tmp/wp5-gates/08-release-check.log` | `发布前自检（只读）—— 15 步`，`全部通过（共 15 步）`；含文档/版本 SSOT/工作流/命名空间/typecheck/lint/build/package 18 files/门禁 lane 137 files/非门禁 lane 43 files/css 闭包/i18n 419 键/demo static/demo runtime 261 项 0 失败/发布就绪 |
| 9 | `pnpm pack --dry-run` | 0 | `/tmp/wp5-gates/09-pack-dry-run.log` | prepack build 通过；`dsh-context-redline@0.10.1` Tarball Contents **18 个文件**；包含 `lib/client.js`、`lib/client.js.map`、`lib/index.js`、`lib/index.d.ts`、`lib/cli/guard-card-lint.js`、`lib/cli/doctor.js`、`locale/en.json`、`locale/zh.json`、`icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml`、`README.md`、`README.zh.md`、`CHANGELOG.md`、`LICENSE`、`package.json`；完整 18 项清单见 `/tmp/wp5-gates/artifacts-pack-entries.txt` |
| 10 | `bash scripts/verify-carryin.sh` | 0 | `/tmp/wp5-gates/10-verify-carryin.log` | 真实 git 临时仓跑 `lib/` 产物；9 个方向（a / b / c / d / e / e0 / f / g / h）逐个判定：a exit=0、b exit=1、c exit=0、d exit=1、e exit=1、e0 exit=0、f exit=1、g exit=1、h exit=1，均符合判定表；末行 `✓ 9/9 全部符合判定表` |
| 11 | `pnpm run check:lib-stale` | 0 | `/tmp/wp5-gates/11-check-lib-stale.log` | `lib/ 比所有构建输入新（lib: 2026-12-18 01:54:01）→ 可以重启`；产物完整且新鲜 |

### 1.1 日志完整性与退出码文件（均存在且非空）

| 门禁 | exit 文件内容 | 完整日志行数/字节 | 日志 SHA-256 |
| --- | --- | --- | --- |
| 01 verify | `01-verify.exit` = `EXIT_CODE=0` | 885 行 / 49300 字节 | `c0f17afec62c59816a7ff02cc2a4f8405d74df92801b3a515706edc329b7ebb8` |
| 02 vitest run | `02-vitest-run.exit` = `EXIT_CODE=0` | 745 行 / 42131 字节 | `8f90c412aa04d11436a226b4a558366408746a21e70e4b2b4b6efd8f2c0055f2` |
| 03 workflows | `03-workflows.exit` = `EXIT_CODE=0` | 1 行 / 93 字节 | `8acf8f333b24730c9e138cf7084d90fc508cd704e7057312e49c80ec71413eb1` |
| 04 package | `04-package.exit` = `EXIT_CODE=0` | 1 行 / 80 字节 | `24187e5b220aeacf6fd169bd86658655f78421fb5a958763294176c047bfd92a` |
| 05 demo static | `05-demo-static.exit` = `EXIT_CODE=0` | 2 行 / 84 字节 | `1c59f5b04c246e683c63c0462f3f53bf3d7cfd0136c835257d472f135be3c387` |
| 06 demo runtime | `06-demo-runtime.exit` = `EXIT_CODE=0` | 268 行 / 23442 字节 | `a50b7a61ea9e1a7134014fbcb3e04ddf3d993e0fcbda75cc66fa77dea83b6a1d` |
| 07 release-ready | `07-release-ready.exit` = `EXIT_CODE=0` | 1 行 / 77 字节 | `dd2cba2f48993c44adcc123845373460e493ba2f2ac02daa06c840820798793e` |
| 08 release-check | `08-release-check.exit` = `EXIT_CODE=0` | 34 行 / 1492 字节 | `c3e134974a484db5d85ae1b9d6f5eecd68563390481b1e1038f43698f69c36ef` |
| 09 pack dry-run | `09-pack-dry-run.exit` = `EXIT_CODE=0` | 128 行 / 6513 字节 | `97233d0fdf4dcb2161de6744d2e1f764f12888c379407d66c848183d8d740d83` |
| 10 verify-carryin | `10-verify-carryin.exit` = `EXIT_CODE=0` | 12 行 / 521 字节 | `98f2394ca507b9181a411dde376024161cee547bccdb69d28821571e478e20d9` |
| 11 check-lib-stale | `11-check-lib-stale.exit` = `EXIT_CODE=0` | 5 行 / 262 字节 | `d63c7175433f114dda130ed4cc35b06ef005a827d001257a79eef0167be77bfa` |

### 1.2 verify 子阶段顺序与最终子阶段

`package.json` 的 verify 链为：`pnpm run typecheck && pnpm run lint && node scripts/check-docs.mjs && node scripts/check-version-ssot.mjs && pnpm run namespace-contract && node scripts/css-closure.mjs && node scripts/i18n-orphans.mjs && pnpm run build && pnpm run test`。日志显示 9 个子阶段依次有输出并执行到最终子阶段 `pnpm test`（`vitest run --project edit --project channel --project client-logic --project client-ui`），最终计数 `Test Files 137 passed (137)`、`Tests 3104 passed (3104)`；因为整条 `&&` 链总退出码为 0 且后续子阶段全部实际运行，任一前置子阶段均未失败。

## 2. 产物级实证（A：`lib/client.js` 全量字符串检查）

- 产物：`lib/client.js` 626658 字节、12958 行（压缩/打包后，但非抽样）；SHA-256 `c75e358b8fbceae5c713480e136a7e55e022c299e22c3316d21eed0e441d6af7`；mtime `Dec 18 01:54`。
- 实际命令：对每个字符串执行 `rg -F --count-matches --no-filename -- '<pattern>' lib/client.js`（全文件计数；`rg_rc=1` 且无输出规范化为 0 命中），完整结果保存在 `/tmp/wp5-gates/artifacts-A.log`；补充 token 细分与源码级对照保存在 `/tmp/wp5-gates/artifacts-A-detail.log`。

### 2.1 旧面板入口标识（逐项完整计数）

| 旧标识 | `lib/client.js` 命中数 | rg 退出码 | 说明 |
| --- | ---: | ---: | --- |
| `conversation.view` | **0** | 1（无匹配） | 清零 |
| `sidebar.right.pane.tab` | **0** | 1（无匹配） | 清零 |
| `conversation.chat.assistant-actions` | **0** | 1（无匹配） | 清零 |
| `conversation.input.overlay` | **0** | 1（无匹配） | 清零 |
| `redline-jump` | **0** | 1（无匹配） | 清零 |
| `redline-modal` | **46** | 0 | 非旧面板入口残留：完整子串分布仅 6 个幸存的共享弹窗壳/底栏类名——`redline-modal-backdrop` 26、`redline-modal-card` 12、`redline-modal-close` 2、`redline-modal-foot` 2、`redline-modal-head` 2、`redline-modal-title` 2（合计 46）。裸 `redline-modal`（后不接 `[a-z-]`，PCRE `redline-modal(?![a-z-])`）为 **0**。这些类是 WP2-03 明确迁入 `src/client/styles/sharedModal.css` 供幸存的 `worktreeMerge.tsx` 合并弹窗使用，另有 `worktreeMerge.css` 的 `.redline-modal-card.redline-merge-dialog .redline-modal-foot` 作用域底栏；旧 `src/client/styles/modal.css` 已删除。`src/client/styles/base.css` 还按注释说明保留旧弹窗选择器（`data-redline-confirm`、`data-redline-anchor-modal`、`redline-gate-card` 各 2 处在共享令牌规则中）以维持 WP2 令牌契约与既有值，不含旧面板组件或入口注册。 |
| `redline-root` | **0** | 1（无匹配） | 清零 |

- 检查了字符串没有被压缩分片掩盖：上述 6 个零命中项为全文件 `rg -F --count-matches` 结果（不是行抽样；`rg -c` 会因压缩文件仅 1 行而看不出次数，因此用 `--count-matches` 统计实际出现次数）。源码级完整对照（`rg -F -o --no-filename -- '<s>' src/client | wc -l`）：`conversation.view` 0、`sidebar.right.pane.tab` 0、`conversation.chat.assistant-actions` 0、`conversation.input.overlay` 0、`redline-jump` 0、`redline-root` 0、`redline-modal` 26（全部为前述共享弹窗壳与令牌选择器）。旧统计/趋势/浏览器白名单类 `redline-col-stats`、`redline-cols-main`、`redline-down` 在产物中也均为 0。

### 2.2 保留能力与运行时字符串（完整计数）

| 字符串 | `lib/client.js` 命中数 | rg 退出码 | 说明 |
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
| `redline-diag` | **162** | 0 | 诊断样式类名保留在客户端包（`diagnostics.css` 被入口导入）；完整 token 细分见 `artifacts-A-detail.log` |
| `redline-diag-trim-confirm` | **1** | 0 | 诊断行内确认框样式类存在 |
| `turnOpen` | **19** | 0 | 诊断/宿主相关运行时字段名存在于客户端包（如 `turnOpen` 使用路径） |
| `diagnostic.read` | **0** | 1 | 客户端未注册诊断 UI 入口（WP3-11/F1 决策），诊断卡源码保留但未挂载，因此客户端 bundle 不含该 RPC 调用；宿主 `lib/index.js` 中为 4 次（见下） |
| `diagnostic.decide` | **0** | 1 | 同上；宿主 `lib/index.js` 中为 2 次 |
| `diagnostic.clear` | **0** | 1 | 同上；宿主 `lib/index.js` 中为 3 次 |
| `overriddenKeys` | **0** | 1 | 同上；宿主 `lib/index.js` 中为 7 次 |

补充宿主产物 `lib/index.js`（完整计数）：`diagnostic.read` 4、`diagnostic.decide` 2、`diagnostic.clear` 3、`overriddenKeys` 7、`turnOpen` 27、`redline-diag` 10、`redline-supervisor` 1。保留诊断源码文件存在且行数：`src/client/redlineDiagnostics.ts` 369 行、`src/client/components/diagnostics.tsx` 527 行、`src/client/styles/diagnostics.css` 124 行、`src/shared/redline-diagnostics.ts` 1147 行、`src/host/redline-diagnostics.ts` 1528 行、`src/host/redline-diagnostic-ops.ts` 370 行、`src/host/redline-diagnostic-store.ts` 238 行。

## 3. Diff 精确统计（B：不含 `lib/`）

- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（`git rev-parse HEAD`，未变）。
- 原始输出文件：`/tmp/wp5-gates/artifacts-B-shortstat.log`、`/tmp/wp5-gates/artifacts-B-shortstat-all.log`、`/tmp/wp5-gates/artifacts-B-stat.log`（148 行）、`/tmp/wp5-gates/artifacts-B-numstat.log`（147 行，全部 tracked 变更）、`/tmp/wp5-gates/artifacts-B-name-status.log`、`/tmp/wp5-gates/artifacts-B-status.log`（154 行完整 porcelain）、`/tmp/wp5-gates/artifacts-B-summary.log`。

### 3.1 精确命令与总数

```text
$ git diff --shortstat
 147 files changed, 2163 insertions(+), 38252 deletions(-)
$ git diff --shortstat -- . ':(exclude)lib'
 147 files changed, 2163 insertions(+), 38252 deletions(-)
$ git diff --stat -- . ':(exclude)lib' | tail -n 1
 147 files changed, 2163 insertions(+), 38252 deletions(-)
$ git diff --numstat -- . ':(exclude)lib'   # 完整 147 行保存于 artifacts-B-numstat.log
```

- tracked 变更：**147 files changed** = 99 个删除（` D`）+ 48 个修改（` M`）+ 0 个新增 tracked；`lib/` 被 `.gitignore:10:lib/` 忽略，`git diff` 前后均无 `lib/` 项。
- 行数：insertions **2163**；deletions **38252**；**净删行数 = 38252 - 2163 = 36089 行**。
- **git diff --stat 净删文件数 = 99**（纯 tracked 口径；无 tracked 新增文件；147 个文件变更中 99 个删除、48 个保留修改）。
- 未跟踪文件不在 `git diff --stat` 内：`git status --porcelain=v1` 的 `??` 为 7 个条目（1 个证据目录 + 6 个新源码/样式/测试文件）；写入本文件前展开 `git ls-files --others --exclude-standard` 为 17 个文件（6 个非 evidence 新文件 + 11 个已有 evidence 文件，evidence 共 1325 行）。本文件 `wp5-gates.md` 是第 12 份新增未跟踪 evidence（182 行 / 22886 字节）；写入后未跟踪展开共 18 个文件（6 非 evidence + 12 evidence），不改变 `git diff --stat` 的 147/2163/38252 统计。

### 3.2 按状态分类（`git status --porcelain=v1`）

```text
XY=" D" count=99   # tracked 删除
XY=" M" count=48   # tracked 修改
XY="??" count=7    # 未跟踪条目（含 evidence 目录）
被删除 tracked 文件数 = 99
修改 tracked 文件数 = 48
未跟踪非 evidence 新文件 = 6（展开后）
```

### 3.3 分域统计（`git diff --numstat` / `git diff --name-status`，均不含 `lib/`）

| 域 | 变更文件数 | 删除文件数 | 修改文件数 | 插入行 | 删除行 | 净变化（插入-删除） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/client` | 66 | 54 | 12 | +605 | -15909 | -15304（净删 15304 行） |
| `src/host` | 2 | 0 | 2 | +64 | -6 | +58（净增 58 行） |
| `src/shared` | 1 | 0 | 1 | +49 | -2 | +47（净增 47 行） |
| `tests` | 65 | 45 | 20 | +1073 | -21381 | -20308（净删 20308 行） |
| `docs` + 双语 README | 8 | 0 | 8 | +318 | -892 | -574（净删 574 行） |
| `scripts` | 3 | 0 | 3 | +52 | -58 | -6（净删 6 行） |
| 根配置（`package.json`、`tsdown.config.ts`） | 2 | 0 | 2 | +2 | -4 | -2（净删 2 行） |
| **合计** | **147** | **99** | **48** | **+2163** | **-38252** | **-36089（净删 36089 行）** |

分域口径说明：`docs` + 双语 README 包含 `docs/12,17,19,26,27,30` 与 `README.md`、`README.zh.md`（8 个修改文件）；`tests` 含 45 个删除与 20 个修改；`src/client` 含 i18n 词典（`src/client/i18n.ts`）的修改（完整路径保存在 `artifacts-B-numstat.log`）。

### 3.4 未跟踪新文件清单与行数（不计入 git diff stat）

| 新文件（非 evidence 产品代码/样式/测试） | 行数 |
| --- | ---: |
| `src/client/components/supervisorControls.tsx` | 221 |
| `src/client/styles/sharedModal.css` | 6 |
| `src/client/styles/worktreeMerge.css` | 48 |
| `tests/client-ui/wp2-shared-styles.spec.ts` | 351 |
| `tests/client-ui/wp2-supervisor-controls.spec.tsx` | 77 |
| `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` | 601 |
| **6 个新非 evidence 文件合计** | **1304** |

| 未跟踪 evidence 文件（统计时已存在，不含本文件） | 行数 |
| --- | ---: |
| `evidence/redline-panel-retirement/baseline.md` | 158 |
| `evidence/redline-panel-retirement/diagnostic-surface.md` | 214 |
| `evidence/redline-panel-retirement/environment.md` | 115 |
| `evidence/redline-panel-retirement/requirements.md` | 126 |
| `evidence/redline-panel-retirement/wp1.md` | 111 |
| `evidence/redline-panel-retirement/wp2.md` | 103 |
| `evidence/redline-panel-retirement/wp2-fix.md` | 104 |
| `evidence/redline-panel-retirement/wp3.md` | 163 |
| `evidence/redline-panel-retirement/wp3-fix.md` | 61 |
| `evidence/redline-panel-retirement/wp4.md` | 121 |
| `evidence/redline-panel-retirement/wp4-fix.md` | 49 |
| **11 个已有未跟踪 evidence 文件合计** | **1325** |

口径不混淆说明：`git diff` 的 147/99/48/+2163/-38252/-36089 只统计已被 Git 跟踪的修改/删除，不包含上表 6 个未跟踪新文件（+1304 行）也不包含 evidence；若把 6 个新产品文件计入产品口径，则产品域是 99 个 tracked 删除 + 6 个新文件（净文件数少 93 个），行数变化为 +3467 / -38252（净删 34785 行），但 `git diff --stat` 原样口径仍是 **净删 99 个 tracked 文件、净删 36089 行**。

## 4. 红线核查（C）

原始完整日志：`/tmp/wp5-gates/artifacts-C-redline.log`；host diff 全文：`/tmp/wp5-gates/artifacts-C-host-diff.log`；脚本核心 diff 全文：`artifacts-C-redline.log` 内节 `=== core scripts changed lines ===`；package.json diff 已核对。

| 核查项 | 实测结果 | 证据 |
| --- | --- | --- |
| `demo/` 未改未删 | `git status --porcelain -- demo/` 输出为空（exit 0）；`git diff -- demo/` 输出为空（exit 0）；`git ls-files demo` 12 个文件（`build-standalone.mjs`、`check-runtime.mjs`、`check-static.mjs`、`demo.css`、`demo.js`、`dialog-demo.html`、`redline-panel.html`、`redline-panel.standalone.html`、`run-summary-demo.html`、`serve.py`、`serve.sh`、`simple.html`）；两条 demo 门禁 exit 0（44 id/146 class/27 键；261 项 0 失败） | `artifacts-C-redline.log` §demo；01/05/06 日志 |
| 根保留文件保留且未改 | `icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 均 EXISTS，`git status --porcelain -- <file>` 均为空，`git diff -- <file>` 行数均为 0；`package.json` 仅修改了 `dsh.client.inject`（移除已不用的 settings 与 sidebar-right 注入），`files` 与 `icon` 字段未改 | `artifacts-C-redline.log` §root；package.json diff |
| `lib` 入口未手动删除 | `lib/index.js`（1561272 字节）、`lib/index.d.ts`（41550 字节）、`lib/client.js`（626658 字节）、`lib/client.js.map`（1256339 字节）、`lib/cli/guard-card-lint.js`（176456 字节）、`lib/cli/doctor.js`（34553 字节）均存在；`git check-ignore -v lib lib/client.js` 命中 `.gitignore:10:lib/`；`lib/` 不在 git status；只有 `pnpm verify`/`release-check`/`pack --dry-run` 的 build 过程覆盖写入（日志中 tsdown 自身清理并生成全部 4 个 target），本 WP5 未执行任何手删 `rm`/clean 指令；`check:lib-stale` exit 0：`lib/ 比所有构建输入新（lib: 2026-12-18 01:54:01）→ 可以重启` | `artifacts-C-redline.log` §lib；11 日志；01/08/09 build 段 |
| `src/host` 兼容壳仍在且仅允许修改 | `git diff --name-status -- src/host` 只有 2 个 `M`：`src/host/redline-diagnostic-ops.ts`（+8/-?，合并统计 13 行变更）与 `src/host/redline-diagnostics.ts`（57 行变更）；`src/host` 删除文件数 0；16 个关键兼容/督导/诊断/调度/投影模块均 EXISTS（`redline-channel.ts` 182、`redline-draft-ops.ts` 192、`redline-carrier-ops.ts` 1346、`redline-carrier-recovery.ts` 94、`redline-diagnostics.ts` 1528、`redline-diagnostic-ops.ts` 370、`redline-diagnostic-store.ts` 238、`redline-action-card.ts` 704、`redline-card-schedule.ts` 992、`redline-card-schedule-store.ts` 437、`redline-anchor-ops.ts` 578、`redline-guard-ops.ts` 1590、`redline-preflight-ops.ts` 1986、`redline-session-control.ts` 1308、`goal-supervisor/loop.ts` 3466、`goal-supervisor/gates.ts` 235）；diff 全文仅新增 `runDiagnosticWithOverrides`（同源单次捕获返回 `overriddenKeys` 与可选 `turnOpen`）并让 `diagnostic.read` 返回这两个字段，未删旧 RPC/投影/兼容壳 | `artifacts-C-redline.log` §host；`artifacts-C-host-diff.log` |
| `tests/client` 非空 | `find tests/client -type f` 共 9 个文件：6 个 spec（`format.spec.ts`、`i18n.spec.ts`、`index.spec.ts`、`primitives.spec.ts`、`services.spec.ts`、`viewkit.spec.ts`）+ `setup.ts` + `helpers/harness.ts` + `helpers/kit.ts`；全量 vitest 与 verify 均通过 | `artifacts-C-redline.log` §tests/client；01/02 日志 |
| 核心守卫未弱化 | 仅 3 个脚本被修改：`scripts/check-release-ready.mjs`（硬编码 contextView 改为递归遍历 `src/client/**/*.ts,tsx` 并新增 0 文件覆盖面报错，核心探针检测保留）、`scripts/css-closure.mjs`（只删除旧面板已无用的 3 个 `MARKER_CLASSES` 白名单项，核心闭包/自足逻辑未改）、`scripts/namespace-contract.mjs`（旧 slot 检查升级为 redline* + 4 个退役 slot 负向防回流，删除旧 sidebar/command/入口标签死断言，核心命名空间检查保留）；`scripts/i18n-orphans.mjs` 与 `scripts/check-docs.mjs` 零 diff；门禁运行 exit 0，namespace 共 25 项失败 0 项 | `artifacts-C-redline.log` §scripts；01/07/08 日志 |

### 4.1 说明与未覆盖点

- 本 WP5 只做验证、产物核查和证据落盘；没有源码/测试/脚本/文档改动（唯一写入为本文件），未执行 commit/push/tag，未重启 `dsh web`，未做人工视觉/真机验收（不在本任务权限内）。
- `pnpm verify`、`release-check` 与 `pack --dry-run` 的 build 会在 `lib/` 内覆盖重建（tsdown 日志显示 `Cleaning 7 files` 后重新生成）；这是允许的构建覆盖，不是手动删除产物。
- `/tmp/wp5-gates/` 为本次临时完整日志目录；证据文件记录其绝对路径、行数/字节与 SHA-256 以便复核。
- 全部 11 项门禁均 exit 0；未发现失败项、未发现需要凑绿或跳过的断言。

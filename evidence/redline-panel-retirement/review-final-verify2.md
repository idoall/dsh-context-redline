# Review Final Verify 2 — 旧面板下线最终只读验收复跑（tree-15af4f4ba1029ca3 / task final-verify）

- 日期：2026-12-18（Asia/Shanghai）
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`
- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未变；未 commit/push/tag/install/改 profile/重启 dsh web）。
- 只读声明：本轮未改任何源码、测试、文档、门禁、demo/、根保留文件；仅写入本证据文件与 `/tmp/wp-review-final2/` 日志/探针。`lib/` 的更新来自被验命令自身的 build（`pnpm verify`、`release-check.mjs` 的 build、`pnpm pack --dry-run` 的 prepack 构建）。
- 总体结论：**通过**。11 项命令按序逐个执行全部 exit 0；上一轮唯一阻断项（`tests/channel/symbol-index.spec.ts` 行号锚点漂移）已由 8 个行号数值更新闭环，无其它失败。`git diff --check` exit 0；最终状态、产物红线与保留能力全部符合。

## 1. 11 项命令结果（按序逐个执行，真实 exit code）

| # | 命令 | exit | 关键计数 / 摘要 | 日志路径 |
| --- | --- | ---: | --- | --- |
| 1 | `pnpm verify` | 0 | typecheck 通过（无输出）；lint `Found 0 warnings and 0 errors.`（342 files，88 rules）；check-docs 通过（17 份当前文档）；check-version-ssot 通过；namespace-contract 共 25 项失败 0 项；css-closure 通过（8 份样式、257 个类、组件用到 223 个 redline- 类）；i18n-orphans 通过（393 键全部有引用）；build 4 target Build complete；`pnpm test`：`Test Files 137 passed (137)`，`Tests 3122 passed (3122)`，Duration 113.34s。 | `/tmp/wp-review-final2/01-pnpm-verify.log` |
| 2 | `./node_modules/.bin/vitest run` | 0 | 全部 7 项目：`Test Files 180 passed (180)`；`Tests 3931 passed (3931)`；Duration 123.54s。stderr 仅既有 React `act(...)`/key 警告，无失败。 | `/tmp/wp-review-final2/02-vitest-all.log` |
| 3 | `node scripts/check-workflows.mjs` | 0 | `✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)` | `/tmp/wp-review-final2/03-check-workflows.log` |
| 4 | `node scripts/check-package.mjs` | 0 | `✅ npm package contract passed (dsh-context-redline@0.10.1, 18 files, dry-run)` | `/tmp/wp-review-final2/04-check-package.log` |
| 5 | `node demo/check-static.mjs` | 0 | `检查：44 个 id · 146 个 class · 27 个讲解键`；`✅ 静态契约检查通过` | `/tmp/wp-review-final2/05-demo-static.log` |
| 6 | `node demo/check-runtime.mjs` | 0 | `共 261 项，失败 0 项` | `/tmp/wp-review-final2/06-demo-runtime.log` |
| 7 | `node scripts/check-release-ready.mjs` | 0 | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` | `/tmp/wp-review-final2/07-release-ready.log` |
| 8 | `node scripts/release-check.mjs` | 0 | 发布前自检 15 步：`全部通过（共 15 步）`。含文档 17 份、版本 SSOT、workflow、namespace、typecheck、lint 0/0、build、package 18 files、门禁 lane ×4 `Test Files 137 passed (137)`、非门禁 lane（host/client/spike）`Test Files 43 passed (43)`、CSS 闭包、i18n 393 键、demo static、demo runtime 261/0、发布就绪。 | `/tmp/wp-review-final2/08-release-check.log` |
| 9 | `pnpm pack --dry-run` | 0 | 触发 prepack build 成功；`📦 dsh-context-redline@0.10.1`；Tarball Contents 实测 18 条：CHANGELOG.md、cordis.patch.yml、icon.svg、lib/cli/doctor.js、lib/cli/guard-card-lint.js、lib/client.js、lib/client.js.map、lib/index.d.ts、lib/index.js、LICENSE、LICENSE-Apache-2.0、locale/en.json、locale/zh.json、NOTICE、package.json、README.md、README.zh.md、UPSTREAM.md。 | `/tmp/wp-review-final2/09-pack-dry-run.log` |
| 10 | `bash scripts/verify-carryin.sh` | 0 | 八方向（9 个判定点）`✓ 9/9 全部符合判定表`（a/b/c/d/e/e0/f/g/h 均 ok）。 | `/tmp/wp-review-final2/10-verify-carryin.log` |
| 11 | `pnpm run check:lib-stale` | 0 | `lib/ 比所有构建输入新（lib: 2026-12-18 12:36:33）→ 可以重启` | `/tmp/wp-review-final2/11-check-lib-stale.log` |
| 补充 | `git diff --check` | 0 | 无输出（0 行 / 0 字节）。 | `/tmp/wp-review-final2/12-git-diff-check.log` |

## 2. 上轮失败闭环与 spec diff 核查

- `tests/channel/symbol-index.spec.ts` 单独复跑：`./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts` → exit 0，`Test Files 1 passed (1)`，`Tests 29 passed (29)`，Duration 5.00s（日志 `/tmp/wp-review-final2/13-symbol-index-spec.log`）。全量 vitest 中该文件随 180 文件 / 3931 测试全绿。
- 当前 spec 的 8 个行号数值与 `node scripts/symbol-index.mjs src/client/components/supervisorDock.tsx --json`（exit 0，`lineCount=996`）实测一致（日志 `/tmp/wp-review-final2/symbol-index-dock.json`）：

| 符号 | 测试锚点 | 实测 kind / depth / container / startLine-endLine |
| --- | --- | --- |
| `makeSupervisorDock` | `:285` 149、`:286` 996 | export-function / depth 0 / container null / **149-996** |
| `runDockWrite` | `:293` 310、`:294` 371 | nested-const / depth 1 / container `makeSupervisorDock` / **310-371** |
| `stillOwns` | `:297` `['stillOwns', 329, 332]` | nested-const / depth 2 / container `runDockWrite` / **329-332** |
| `fail` | `:298` `['fail', 333, 335]` | nested-const / depth 2 / container `runDockWrite` / **333-335** |

- spec diff 核查：`git diff -- tests/channel/symbol-index.spec.ts`（`/tmp/wp-review-final2/symbol-index.diff`，159 行）相对基线 HEAD 包含两类改动——(a) 更早任务随 `contextView.tsx` 下线把原 contextView 测试迁移到 `mergeActionBus.ts` / `supervisorControls.tsx` / `supervisorDock.tsx`（HEAD 版 205 条 `assert.` / 30 个 `test(` → 当前 215 条 `assert.` / 30 个 `test(`，断言数增加、测试数不变）；(b) 本轮修复仅更新 6 行里的 8 个行号数值（149、996、310、371、329、332、333、335），未删断言、未改弱、未改为永真动态计算，`kind/depth/nested/exported/container/startLine/endLine` 断言全部保留。
- 当前 spec 无 `.skip(` / `.only(` / `.todo(`；SHA-256 `e7e02f2a9927e81b62c609a5ef7febf5166d0e86ba68f0634e07e75a5a289deb`，与 `review-final-fix-symbol-index.md` 记录一致；`src/client/components/supervisorDock.tsx` SHA-256 `a114b45a16b012431920bef23c833f3db44991b3646037ce8c4be4a5aa359746` 未变。

## 3. 最终状态核查

### 3.1 git status / diff 统计

- `git status --porcelain=v1` 分类：` M`=**55**，` D`=**99**，`??`=**7**（1 个 `evidence/redline-panel-retirement/` 目录 + 6 个新文件：`src/client/components/supervisorControls.tsx`、`src/client/styles/sharedModal.css`、`src/client/styles/worktreeMerge.css`、`tests/client-ui/wp2-shared-styles.spec.ts`、`tests/client-ui/wp2-supervisor-controls.spec.tsx`、`tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`）。
- `--untracked-files=all`：写本证据前共 **34** 个未跟踪文件（28 个 evidence 文件 + 6 个新源码/测试）；写入本证据后为 **35** 个（29 个 evidence 文件 + 6 个新文件）。
- `git diff --shortstat -- . ':(exclude)lib'` → `154 files changed, 2743 insertions(+), 38515 deletions(-)`；`git diff --shortstat` 全量同值；`git diff --name-status` 仅 55 M + 99 D = 154 文件。
- 验证前后 `git status --porcelain=v1` 逐行 diff 为空（验证命令未产生除 `lib/` 外的任何状态变化）；HEAD 仍为 `ad6632982c162bfcaab31dbb4b58a02f9a48a458`。
- `demo/`：`git status --short -- demo/` 与 `git diff --stat -- demo/` 均为空；`demo/` 12 个文件存在；两项 demo 检查通过。
- 5 个根保留文件 `icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 均存在，status 与 diff 均为空（未改未删）。
- `src/host/`：仅 `src/host/redline-diagnostic-ops.ts`、`src/host/redline-diagnostics.ts` 两个诊断文件为 ` M`，无删除、无新增。
- `tests/client/` 非空：共 **9** 个条目，其中 **6** 个 spec（`format`、`i18n`、`index`、`primitives`、`services`、`viewkit`），另有 `components/`、`helpers/`、`setup.ts`。
- 临时/备份文件：`find`（排除 `node_modules`/`.git`）未发现 `.bak/.orig/.tmp/.swp/.rej/*~`；未发现其他越界文件。

### 3.2 构建产物与红线字符串（完整计数，非抽样）

- 最终 `lib/` 由 `pnpm pack --dry-run` 的 prepack 构建于 2026-12-18 12:36 覆盖重建，共 6 个文件：`lib/client.js`、`lib/client.js.map`、`lib/index.d.ts`、`lib/index.js`、`lib/cli/doctor.js`、`lib/cli/guard-card-lint.js`。
- `lib/client.js`：**624235 字节**，SHA-256 `69ab8458384db59f5f0a1c0545c44be53b5de0bf41be50fc2f5e35b42bb84c72`；`lib/client.js.map` `20d685f36a034884ee104ecbe597aa99110266a8eca84ac0752c4d4a5c8866ea`；`lib/index.js` `a55dd7e3c17195c1cbf6153bdedcc7836b45cd72c97d2f6792232419aee4ab69`；`lib/index.d.ts` `fd5095ca75e84b4f2baf8d92286ad3fbd8d38d626ed86244f6ece441c9a5b012`；`lib/cli/doctor.js` `7dcc053a1cf68dadf8f76acb5bc24c247fccdc649960c3857b39ee410ed1100f`；`lib/cli/guard-card-lint.js` `8f20504b3fcc2ab8b981f2a93379618fedee3437d085af211cdc4cd699b821d0`。均与首轮最终验证记录一致。
- 计数脚本 `/tmp/wp-review-final2/probe.cjs`，完整输出 `/tmp/wp-review-final2/artifacts-probe.log`（Node 读取全文 `split(t).length - 1`，无截断）。
- 旧入口串（`lib/client.js`，全部 **0**）：`conversation.view`、`sidebar.right.pane.tab`、`conversation.chat.assistant-actions`、`conversation.input.overlay`、`redline-jump`、`redline-root`；合计 0。
- 旧弹窗作用域（`lib/client.js`，全部 **0**）：`data-redline-confirm`、`data-redline-anchor-modal`、`redline-gate-card`、`redline-density-compact`；合计 0。
- 旧死键（`lib/client.js`，全部 **0**）：`guard.tier.label`、`guard.tier.missing`、`guard.tier.currentLabel`、`guard.tier.none.hint`、`guard.tier.side-eval.hint`、`guard.tier.supervised.hint`、`supervisor.block.title`；合计 0。
- 旧死文案（`lib/client.js`，全部 **0**）：中文 `上下文数据读取失败`、`正在读取会话日志`、`还不能发车，先补`、`本次护栏`、`不注册任何护栏规则`、`仅兼容旧卡：三段冻结`、`插件自己跑任务表、探针与验收`、`为什么停了`；英文 `Failed to read context data`、`Reading the session log`、`Cannot launch yet`、`This launch`、`No guard rule is registered`、`Compatibility only: the three fields freeze`、`The plugin runs the task table, probes and acceptance itself`、`Why it stopped`；字典键形态 `"error":`、`"loading":`、`error:"`、`loading:"`；合计均 0。
- 新诊断错误码 / i18n 键（实际打包存在）：`lib/client.js` 中 `redline/diagnostic-read-invalid` **1**、`redline.err.diagnostic-read-invalid` **2**（zh/en 各 1）、`diagnostic-read-invalid` 合计 **3**；`lib/index.js` 中 `redline/diagnostic-read-invalid` **1**、`diagnostic.read` **6**、`overriddenKeys` **7**、`turnOpen` **27**。
- 保留能力串（`lib/client.js`，全部存在）：`redline-supervisor` **108**、`conversation.input.dock` **4**、`redline-handoff` **360**、`redline-diag` **162**、`redline-merge-section` **29**、`turnOpen` **19**、`SUPERVISED_HANDOFF_ACTION` **3**、`redline-diag-trim-confirm` **1**。
- 活键仍在（`lib/client.js`）：`guard.tier.none.label` **2**、`guard.tier.side-eval.label` **2**、`guard.tier.supervised.label` **2**、`error.retry` **4**、`supervisor.block.unknown` **6**。

## 4. 未做 / 缺口

- 本轮为只读验收，未修改任何源码/测试/文档/门禁/demo/根保留文件；未进行真实浏览器视觉验收或人工 UAT；未重启 `dsh web`（留给用户）。

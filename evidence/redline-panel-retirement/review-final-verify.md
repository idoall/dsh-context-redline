# Review Final Verify — 旧面板下线最终只读验收（tree-15af4f4ba1029ca3 / task final-verify）

- 日期：2026-12-18（Asia/Shanghai）
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`
- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未变；未 commit/push/tag/install/profile 修改/重启 dsh web）。
- 只读声明：本轮未改任何源码、测试、文档、门禁、demo/、根保留文件或 lib/；仅写入本证据文件与 `/tmp/wp-review-final/` 日志。`lib/` 的更新来自被验命令自身的 build（`pnpm verify` 与 `pnpm pack --dry-run` 的 prepack 构建）。
- 总体结论：**不通过（存在 1 个真实门禁失败）**。11 项命令中 8 项 exit 0；第 1、2、8 项 exit 1，且三项失败同源于 `tests/channel/symbol-index.spec.ts:285` 的硬编码行号锚点过期（前序 supervisorDock.tsx 修复使 `makeSupervisorDock` 从 138 行移到 149 行）。其余门禁、demo、打包、carryIn、lib 新鲜度与产物红线均通过。

## 1. 11 项命令结果（按序逐个执行，真实 exit code）

| # | 命令 | exit | 关键计数 / 摘要 | 日志路径 |
| --- | --- | ---: | --- | --- |
| 1 | `pnpm verify` | **1** | 前置子阶段全部通过：typecheck（无输出）、lint（`Found 0 warnings and 0 errors.`，342 files）、check-docs（17 份当前文档）、check-version-ssot（通过）、namespace-contract（共 25 项，失败 0 项）、css-closure（8 份样式、257 个类、223 个 redline- 类，自足不外泄）、i18n-orphans（393 键全部有引用）、build（4 target Build complete）。最后 `pnpm test` 失败：`Test Files 1 failed \| 136 passed (137)`；`Tests 1 failed \| 3121 passed (3122)`；Duration 112.54s。唯一失败：`tests/channel/symbol-index.spec.ts:285` 期望 `makeSupervisorDock.startLine=138`，实际 149。 | `/tmp/wp-review-final/01-pnpm-verify.log` |
| 2 | `./node_modules/.bin/vitest run` | **1** | 全部 7 项目：`Test Files 1 failed \| 179 passed (180)`；`Tests 1 failed \| 3930 passed (3931)`；Duration 114.32s。唯一失败同上（channel 轨 `tests/channel/symbol-index.spec.ts`）。 | `/tmp/wp-review-final/02-vitest-all.log` |
| 3 | `node scripts/check-workflows.mjs` | 0 | `workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)` | `/tmp/wp-review-final/03-check-workflows.log` |
| 4 | `node scripts/check-package.mjs` | 0 | `npm package contract passed (dsh-context-redline@0.10.1, 18 files, dry-run)` | `/tmp/wp-review-final/04-check-package.log` |
| 5 | `node demo/check-static.mjs` | 0 | 44 个 id · 146 个 class · 27 个讲解键；静态契约检查通过 | `/tmp/wp-review-final/05-demo-static.log` |
| 6 | `node demo/check-runtime.mjs` | 0 | 共 261 项，失败 0 项 | `/tmp/wp-review-final/06-demo-runtime.log` |
| 7 | `node scripts/check-release-ready.mjs` | 0 | 发布就绪检查通过（临时探针已清零、发布前提齐备） | `/tmp/wp-review-final/07-release-ready.log` |
| 8 | `node scripts/release-check.mjs` | **1** | 发布前自检 15 步：14 步通过，1 步未通过 —— 「门禁 lane ×4」`Test Files 1 failed \| 136 passed (137)`（同源 symbol-index 失败）。其余：文档 17 份、版本 SSOT、workflow、namespace、typecheck、lint 0/0、build、package 18 files、非门禁 lane（host/client/spike）`Test Files 43 passed (43)`、CSS 闭包、i18n 393 键、demo static、demo runtime 261/0、发布就绪均通过。 | `/tmp/wp-review-final/08-release-check.log` |
| 9 | `pnpm pack --dry-run` | 0 | 触发 prepack build 并成功；`dsh-context-redline@0.10.1`，Tarball Contents 实测 18 条（含 `lib/client.js`、`lib/client.js.map`、`lib/index.js`、`lib/index.d.ts`、`lib/cli/doctor.js`、`lib/cli/guard-card-lint.js`、locale、README、LICENSE/NOTICE/UPSTREAM、cordis.patch.yml、icon.svg）。 | `/tmp/wp-review-final/09-pack-dry-run.log` |
| 10 | `bash scripts/verify-carryin.sh` | 0 | 八方向（9 个判定点）`9/9 全部符合判定表`（a/b/c/d/e/e0/f/g/h 均 ok）。 | `/tmp/wp-review-final/10-verify-carryin.log` |
| 11 | `pnpm run check:lib-stale` | 0 | `lib/ 比所有构建输入新（lib: 2026-12-18 12:24:34）→ 可以重启` | `/tmp/wp-review-final/11-check-lib-stale.log` |
| 补充 | `git diff --check` | 0 | 无输出（0 行 / 0 字节）。 | `/tmp/wp-review-final/12-git-diff-check.log` |

### 失败详情（未隐藏、未代为修复）

- 失败断言（`tests/channel/symbol-index.spec.ts:285`）：
  `AssertionError: Expected values to be strictly equal: 149 !== 138`，测试名 `symbol-index: anchored line evidence (1-based, closed interval) > reports depth-2 handlers inside makeSupervisorDock with the direct container`。
- 根因：`src/client/components/supervisorDock.tsx` 经 review-fix2/3/4 修复后在 `makeSupervisorDock` 前新增了 helper/逻辑，行号整体下移/后移；该测试把旧行号写死。
- 同一测试后续锚点也已漂移（`node scripts/symbol-index.mjs src/client/components/supervisorDock.tsx --json` 实测，日志 `/tmp/wp-review-final/symbol-index-dock.json`）：

| 符号 | 测试期望 startLine-endLine | 实际 startLine-endLine |
| --- | --- | --- |
| `makeSupervisorDock` | 138-923 | **149-996** |
| `runDockWrite` | 283-336 | **310-371** |
| `stillOwns` | 302-305 | **329-332** |
| `fail` | 306-308 | **333-335** |

- 影响：仅此 1 个测试失败；导致第 1（`pnpm verify` 的 `pnpm test` 子阶段）、第 2（全量 vitest）、第 8（release-check 门禁 lane）三项 exit 1。其余 136 个门禁测试文件 / 3121 个测试、179 个全量测试文件 / 3930 个测试均通过。
- 建议（由主会话派发，不在本只读任务写域）：更新 `tests/channel/symbol-index.spec.ts` 中 `makeSupervisorDock` 相关行号锚点（至少 285/286、`runDockWrite`、`stillOwns`、`fail` 四处），随后重跑 `pnpm verify`、全量 vitest、`node scripts/release-check.mjs`。

## 2. 最终状态核查

### 2.1 git status / diff 统计

- `git status --porcelain=v1` 分类：` M`=**55**，` D`=**99**，`??`=**7**（1 个 `evidence/redline-panel-retirement/` 目录 + 6 个新文件：`src/client/components/supervisorControls.tsx`、`src/client/styles/sharedModal.css`、`src/client/styles/worktreeMerge.css`、`tests/client-ui/wp2-shared-styles.spec.ts`、`tests/client-ui/wp2-supervisor-controls.spec.tsx`、`tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`）；`--untracked-files=all` 共 32 个未跟踪文件（evidence 26 个 + 6 个新源码/测试）。
- `git diff --shortstat -- . ':(exclude)lib'` → `154 files changed, 2743 insertions(+), 38515 deletions(-)`；`git diff --shortstat` 全量同值（`lib/` 被忽略，不在 diff 中）。tracked 变更 55 M + 99 D = 154 文件。
- 越界/临时文件核查：未发现 `.bak/.orig/.tmp/.swp/.rej/~` 等备份或临时文件；改动均在任务写域（README/docs/package.json/tsdown.config.ts/scripts 3 个门禁、src/client、src/host 仅 2 个诊断文件、src/redline/diagnose.ts、src/shared/redline-diagnostics.ts、src/shared/redline-errors.ts、tests、evidence）。
- `demo/`：`git status --short -- demo/` 与 `git diff --stat -- demo/` 均为空；`demo/` 12 个文件存在；两条 demo 检查通过。
- 5 个根保留文件：`icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 均存在，status/diff 为空（未改未删）。`package.json` 仅移除 `dsh.client.inject` 中 settings 与 sidebar-right 两项；`files`/`icon` 未改。`tsdown.config.ts` 仅将 `REDLINE_UTILITY_ROOTS` 改为 5 个幸存根。
- `src/host/`：仅 `src/host/redline-diagnostic-ops.ts`、`src/host/redline-diagnostics.ts` 两个诊断文件修改，无删除；兼容壳全部仍在（`redline-channel.ts`、`redline-draft-ops.ts`、`redline-carrier-ops.ts`、`redline-carrier-recovery.ts`、`redline-diagnostics.ts`、`redline-action-card.ts`、`redline-card-schedule.ts`、`redline-anchor-ops.ts`、`redline-guard-ops.ts`、`redline-preflight-ops.ts`、`redline-session-control.ts`、`goal-supervisor/loop.ts`、`goal-supervisor/gates.ts` 逐一 test -e 通过）。
- `tests/client/` 非空：共 **9** 个文件，其中 **6** 个 spec（`format`、`i18n`、`index`、`primitives`、`services`、`viewkit`）。

### 2.2 构建产物与红线字符串（完整计数，非抽样）

- 最终 `lib/client.js` 由 `pnpm pack --dry-run` 的 prepack 构建于 2026-12-18 12:24 覆盖重建：**624235 字节**，SHA-256 `69ab8458384db59f5f0a1c0545c44be53b5de0bf41be50fc2f5e35b42bb84c72`；`lib/index.js` SHA-256 `a55dd7e3c17195c1cbf6153bdedcc7836b45cd72c97d2f6792232419aee4ab69`；`lib/index.d.ts` SHA-256 `fd5095ca75e84b4f2baf8d92286ad3fbd8d38d626ed86244f6ece441c9a5b012`；`lib/client.js.map` SHA-256 `20d685f36a034884ee104ecbe597aa99110266a8eca84ac0752c4d4a5c8866ea`。
- 计数脚本 `/tmp/wp-review-final/probe.cjs`，完整输出 `/tmp/wp-review-final/artifacts-probe.log`（Node 读取全文 `split(t).length - 1`，无 `head` 截断）。
- 旧入口串（`lib/client.js`）：`conversation.view` **0**、`sidebar.right.pane.tab` **0**、`conversation.chat.assistant-actions` **0**、`conversation.input.overlay` **0**、`redline-jump` **0**、`redline-root` **0**。
- 旧弹窗作用域（`lib/client.js`）：`data-redline-confirm` **0**、`data-redline-anchor-modal` **0**、`redline-gate-card` **0**、`redline-density-compact` **0**。
- 新诊断错误码 / i18n 键（实际打包存在）：`redline/diagnostic-read-invalid` **1**（`lib/client.js`）；`redline.err.diagnostic-read-invalid` **2**（zh/en 各 1）；`diagnostic-read-invalid` 合计 **3**；`lib/index.js` 中 `redline/diagnostic-read-invalid` **1**、`diagnostic.read` **6**、`overriddenKeys` **7**、`turnOpen` **27**。
- 保留能力串（`lib/client.js`）：`redline-supervisor` **108**、`conversation.input.dock` **4**、`redline-handoff` **360**、`redline-diag` **162**、`redline-merge-section` **29**、`turnOpen` **19**、`SUPERVISED_HANDOFF_ACTION` **3**、`redline-diag-trim-confirm` **1**。
- 旧死键 / 死文案（`lib/client.js`，全部 **0**）：`guard.tier.label`、`guard.tier.missing`、`guard.tier.currentLabel`、`guard.tier.none.hint`、`guard.tier.side-eval.hint`、`guard.tier.supervised.hint`、`supervisor.block.title`；中文死文案 `上下文数据读取失败`、`正在读取会话日志`、`还不能发车，先补`、`本次护栏`、`不注册任何护栏规则`、`仅兼容旧卡：三段冻结`、`插件自己跑任务表、探针与验收`、`为什么停了`；英文死文案 `Failed to read context data`、`Reading the session log`、`Cannot launch yet`、`This launch`、`No guard rule is registered`、`Compatibility only: the three fields freeze`、`The plugin runs the task table, probes and acceptance itself`、`Why it stopped`；字典键形态 `"error":`、`"loading":`、`error:"`、`loading:"` 均 **0**。
- 活键仍在（`lib/client.js`）：`guard.tier.none.label` **2**、`guard.tier.side-eval.label` **2**、`guard.tier.supervised.label` **2**、`error.retry` **4**、`supervisor.block.unknown` **6**。

### 2.3 关键修复 measure 核对

- 诊断确认框使用固定 `'confirm'` 代次槽（`src/client/components/diagnostics.tsx`）：`:79` `const CONFIRM_GEN_SLOT = 'confirm'`；`:148` 在 `invalidateConfirm` 中递增该槽代次；`:300` `void loadInto(CONFIRM_GEN_SLOT, key, event.seq, () => {}, setConfirmBody)`；失效调用点 `:152, :278, :294, :321, :335`。
- supervisorDock 空目录清零（`src/client/components/supervisorDock.tsx:646-653`）：`if (switchModels.length === 0) { if (switchTarget !== '' || switchEffort !== '') { setSwitchTarget(''); setSwitchEffort('') } return }`（位于失效目标校正 effect 内）。
- 核心文件 SHA-256：
  - `src/client/components/diagnostics.tsx` `429e0a78466835c6e18ed39e3de6d0135c7337791e3c9505a18705d133f5221a`
  - `src/client/components/supervisorDock.tsx` `a114b45a16b012431920bef23c833f3db44991b3646037ce8c4be4a5aa359746`
  - `src/client/components/supervisorControls.tsx` `9e123954f71be5a2baf946989ab66a367b12657b13e7c90e638d826d498a2df9`
  - `src/client/index.ts` `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`
  - `src/client/redlineChannel.ts` `30015a9f46c141f3b2f9888ada9e86e4cb37ec80b2663809d73fc2de44d5c383`
  - `src/host/redline-diagnostics.ts` `e8b3bb79676319085b93c1007ad4c3dc32cd632607c63ca25d371c58b9aea3c0`
  - `src/redline/diagnose.ts` `7b0357828238b75f976016329583920219ecbe0b53e85eb8d6e4024a61ac1924`
  - `src/shared/redline-errors.ts` `00ddbf3a84252f77d4d4cc443424d9b64533958ea62f0a048507427fadf22f3f`
  - `tests/channel/symbol-index.spec.ts` `80ed8c7f93785489a5b9322d0eee879d764168cc82502cdac14ceb920c22bd9a`

## 3. 未通过项与缺口汇总

1. **阻断项（唯一）**：`tests/channel/symbol-index.spec.ts:285` 行号锚点过期（`makeSupervisorDock` 138→149，后续 `runDockWrite` 283→310、`stillOwns` 302→329、`fail` 306→333，endLine 923→996），导致第 1、2、8 项 exit 1。
2. 其余 8 项命令与 `git diff --check` 全部 exit 0；产物红线、保留能力、旧死键清零、demo/根文件/宿主兼容壳/测试目录非空核查全部通过。
3. 本轮为只读验收，未修改测试锚点；未进行真实浏览器视觉/人工 UAT，也未重启 `dsh web`。

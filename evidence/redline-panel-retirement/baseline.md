# 基线证据：诊断解耦与旧 Context 面板下线（baseline）

- 树：`tree-1cdd3c73e1a5bee5`；任务：`baseline`；写域：`evidence/redline-panel-retirement/`。
- 采集时间：2026-12-17（Asia/Shanghai），本文件落盘前工作区只有本目录新建的两个证据文件之外无改动。
- 说明：本任务只做只读核实；除本目录两个证据文件外未修改/删除任何文件，未运行会写文件的 build/install/commit/push/tag。

## 1. Git 状态与 HEAD

| 项 | 实测值 | 证据 |
| --- | --- | --- |
| 当前分支 | `dsh-5ddb699a-172f` | `git rev-parse --abbrev-ref HEAD` |
| HEAD | `ad6632982c162bfcaab31dbb4b58a02f9a48a458` | `git rev-parse HEAD` |
| `git status --porcelain`（调查开始时/只读检查后） | 空（无已修改/未跟踪文件） | 同一命令在检查前后各跑一次，输出均为空 |
| 最近提交 | `ad66329 merge(guard): 合并 dev 的督导闭环、回填、诊断与出卡修复` | `git log -5 --oneline` |
| 其它 | `evidence/redline-panel-retirement/` 为本次新建；写入本文件与 requirements.md 后，`git status --porcelain` 预期只多出这两个未跟踪证据文件 | 任务写域约束 |

## 2. 工具链、依赖与产物可用性

| 项 | 实测 | 说明 |
| --- | --- | --- |
| node | `v26.13.1` | `node --version` |
| pnpm | `10.33.1` | `pnpm --version`；package.json:177 `packageManager: pnpm@10.33.1` |
| worktree `node_modules/` | 不存在 | `test -d node_modules` 为假 |
| worktree `lib/` | 不存在 | `ls -d lib` 显示 absent |
| 本地 vitest/tsc/oxlint/tsdown | 均不存在（`node_modules/.bin/*` 无） | `pnpm exec vitest --version` 输出 `Command "vitest" not found` |
| path 上的 `vitest` | 无（`command -v vitest` 空） | 因此测试基线本轮无法执行，需等依赖就绪（本任务禁止 pnpm install） |
| 主检出只读参考 | `/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/node_modules/` 与 `lib/client.js` 存在，根 `vitest` 可执行 | 只读参考；未借用、未写入主检出 |
| 根受保护文件 | `icon.svg`、`LICENSE-Apache-2.0`、`NOTICE`、`UPSTREAM.md`、`cordis.patch.yml` 均存在 | `test -e` 逐项核实；`demo/` 共 12 个文件 |

## 3. `package.json` scripts（package.json:54-68 原文对应）

| script | 命令（package.json 行） |
| --- | --- |
| build | `tsdown`（:55） |
| prepare | `pnpm run build`（:56） |
| prepack | `pnpm run build`（:57） |
| pack:check | `pnpm pack --dry-run`（:58） |
| typecheck | `tsc --noEmit`（:59） |
| lint | `oxlint`（:60） |
| check:lib-stale | `node scripts/check-lib-stale.mjs`（:61） |
| check:version-ssot | `node scripts/check-version-ssot.mjs`（:62） |
| doctor | `node scripts/doctor.mjs`（:63） |
| sync:version-ssot | `node scripts/sync-version-ssot.mjs`（:64） |
| namespace-contract | `node scripts/namespace-contract.mjs`（:65） |
| test | `vitest run --project edit --project channel --project client-logic --project client-ui`（:66） |
| test:non-gate | `vitest run --project host --project client --project spike`（:67） |
| verify | `pnpm run typecheck && pnpm run lint && node scripts/check-docs.mjs && node scripts/check-version-ssot.mjs && pnpm run namespace-contract && node scripts/css-closure.mjs && node scripts/i18n-orphans.mjs && pnpm run build && pnpm run test`（:68） |

另：`dsh.client.inject` 当前 6 项，位于 package.json:77-84，其中 `@deepseek-ai/dsh-client-ui-settings`（:82）与 `@deepseek-ai/dsh-client-ui-sidebar-right`（:83）为 WP3 要移除项；version `0.10.1`（:3）。

## 4. 诊断 / 督导 / Action Card 关键文件存在性（均在本 worktree 实际存在）

| 文件（职责） | 存在 | 行数 |
| --- | --- | --- |
| `src/shared/redline-diagnostics.ts`（共享诊断类型/解析器/决定状态机） | 是 | 1100 |
| `src/shared/redline-drafts.ts` | 是 | 404 |
| `src/host/redline-diagnostic-ops.ts`（diagnostic.read/decide/clear） | 是 | 367 |
| `src/host/redline-diagnostic-store.ts` | 是 | 238 |
| `src/host/redline-diagnostics.ts`（捕获/扫描/报告） | 是 | 1473 |
| `src/host/redline-draft-ops.ts`（须保留兼容壳） | 是 | 192 |
| `src/host/redline-carrier-ops.ts`（须保留） | 是 | 1346 |
| `src/host/redline-carrier-recovery.ts`（须保留） | 是 | 94 |
| `src/host/redline-action-card.ts` | 是 | 704 |
| `src/host/redline-card-schedule.ts` | 是 | 992 |
| `src/host/redline-card-schedule-store.ts` | 是 | 437 |
| `src/host/redline-anchor-ops.ts` | 是 | 578 |
| `src/host/redline-guard-ops.ts` | 是 | 1590 |
| `src/host/redline-preflight-ops.ts` | 是 | 1986 |
| `src/host/redline-session-control.ts` | 是 | 1308 |
| `src/host/goal-supervisor/loop.ts` | 是 | 3466 |
| `src/host/goal-supervisor/gates.ts` | 是 | 235 |
| `src/host/index.ts` | 是 | 151 |
| `src/client/redlineDiagnostics.ts`（诊断客户端纯层/Hook） | 是 | 383 |
| `src/client/components/diagnostics.tsx`（诊断卡） | 是 | 500 |
| `src/client/styles/diagnostics.css` | 是 | 124 |
| `src/client/components/supervisorDock.tsx` | 是 | 525 |
| `src/client/components/worktreeMerge.tsx` | 是 | 787 |
| `src/client/components/supervisorStop.tsx` | 是 | 358 |
| `src/client/components/supervisorCompletion.tsx` | 是 | 207 |
| `src/client/components/handoffActionCard.tsx` | 是 | 2175 |
| `src/client/redlineChannel.ts`（须裁剪但保留共享函数） | 是 | 1991 |
| `src/client/services.ts`（须裁剪） | 是 | 1094 |
| `src/client/viewkit.ts`（保留） | 是 | 31 |
| `src/client/i18n.ts` | 是 | 1626 |
| `src/client/styles/handoffActionCard.css`（保留） | 是 | 158 |

另：`src/host/config.ts` 5 个偏好字段：接口 `defaultPlacement?:` 等在 :39-47，volatile 定义在 :96-100；`src/shared/types.ts:164-168` 也引用这些字段，满足「如需保留兼容定义不得破坏 `lib/index.d.ts`」的现状依据。

## 5. 样式 / 模块清点基线（WP2–WP3 相关）

| 项 | 当前实测 | 位置 |
| --- | --- | --- |
| `childCard.css` 中 `.redline-merge-*` 定义 | **27 个不同类**（.redline-merge-actions … .redline-merge-target-origin，去重完整 grep）；提示词口径写「全部 24 个」，以工作树实际 27 个为准并需全部迁出/随旧 CSS 删除 | `src/client/styles/childCard.css:339-377` |
| `.redline-confirm-body` | 定义在旧 `childCard.css` | `src/client/styles/childCard.css:103`（另有 :232 上下文覆盖） |
| `.redline-modal-foot` | 旧 `childCard.css` 内有 :175、:196 两处（含 [data-redline-confirm] / [data-redline-anchor-modal] 上下文规则） | `src/client/styles/childCard.css:175,196,232` |
| 旧 modal 外壳类 | `.redline-modal-backdrop`、`.redline-modal-card`、`.redline-modal-head`、`.redline-modal-title`、`.redline-modal-close` 定义在 `modal.css` | `src/client/styles/modal.css:4-8` |
| `sharedButtons.css` 导入顺序 | 当前在 `stats.css` 之后（index.ts:51 stats → :62 sharedButtons） | `src/client/index.ts:51,62` |
| `base.css` 保留令牌/卡片类 | `--redline-color-*` :12-23；`--redline-dlg-*` :53-131；`.redline-card` :177（及 `.redline-root .redline-card` :198）；`.redline-card-title` :202；`.redline-card-title-text` :203 | `src/client/styles/base.css` |
| `base.css` 两条 `.redline-root` 宿主隐藏规则 | 实际规则行是 **:271 与 :283**（:270 是注释结尾，:278 是注释）；提示词记作「:270 与 :283」，实施时按实际规则行删除 | `src/client/styles/base.css:271,283` |
| `stats.css` | 246 行；去重 100 个 `.redline-*` 类；其中幸存族（supervisor/guard/completion/confirm）81 个，非幸存面板类 19 个（`.redline-bmeta .redline-card-scale .redline-card-sub .redline-donut .redline-overview-num .redline-overview-pct .redline-pi- .redline-sl .redline-stat .redline-stat-head .redline-stat-hint .redline-stat-label .redline-stat-q .redline-stat-sub .redline-stat-tip .redline-stat-tipped .redline-stat-value .redline-stats .redline-timing-tps`）；`redline-confirm-btn-danger` 在 :79-80 | `src/client/styles/stats.css`（行数/类清点） |
| `worktreeMerge.tsx` | 已可独立存在；`supervisorDock.tsx:31` 已从 `./worktreeMerge` 导入；旧面板 `contextView.tsx` 只是 re-export/转出；已有守卫测试 | `src/client/components/worktreeMerge.tsx:1`, `src/client/components/supervisorDock.tsx:31`, `tests/client-ui/worktree-merge-module.spec.tsx:37,40-50` |
| 新建共享文件 | `src/client/styles/worktreeMerge.css`、`src/client/styles/sharedModal.css`、`src/client/components/supervisorControls.tsx` 当前均 ABSENT | `test -e` |
| `tsdown.config.ts` 工具类根 | 当前 `REDLINE_UTILITY_ROOTS = ['.redline-root', '.redline-modal-backdrop', '.redline-jump']`（:110）；用途/替换在 :112-140 | `tsdown.config.ts:110-140` |
| `i18n.ts` | `DICT_ZH` :8-826，`DICT_EN` :828-1626；`node scripts/i18n-orphans.mjs` 实测 785 个键全部有引用/动态前缀 | `src/client/i18n.ts:8,828`；基线命令输出 |
| 新门禁脚本现状 | `check-release-ready.mjs:36-37` 仍硬编码 `contextView.tsx`；`namespace-contract.mjs:280` 强制 id `redline`、:284-301 强制 `sidebar.ts`/`command.ts`、:341-360 强制 `tab`/`ov.entry`/`ov.title`；`css-closure.mjs:37-39` MARKER_CLASSES 仍含 `redline-col-stats`/`redline-cols-main`/`redline-down` | 对应脚本行 |
| 旧文件存在性 | WP3 列出的 20 个组件、23 个控制器/工具、11 张 CSS **全部存在**（逐个 `test -f` YES，见 requirements.md WP3 行） | 工作树文件清单 |

## 6. WP1 局部测试文件当前存在情况

| 测试文件 | 存在 | 大小/行数要点 | 当前内容与本任务关系 |
| --- | --- | --- | --- |
| `tests/channel/diagnostic-capture.spec.ts` | 是 | 109,110 bytes | 宿主捕获/报告契约（诊断保留） |
| `tests/channel/diagnostic-carrier.spec.ts` | 是 | 39,688 bytes | 诊断决定/载体冻结 |
| `tests/channel/diagnostic-store.spec.ts` | 是 | 14,744 bytes | 决定文件存储/CAS |
| `tests/channel/diagnostics.spec.ts` | 是 | 34,970 bytes | 共享诊断解析/决定状态机 |
| `tests/client-logic/diagnostics.spec.ts` | 是 | 19,551 bytes | 当前仅在 :380-386 读源码守卫 `setInterval/setTimeout`，尚无「零面板 import」守卫；测 `diagnosticTrimOverriddenByEdit`（待随解耦改） |
| `tests/client-ui/diagnostics.spec.tsx` | 是 | 37,422 bytes | 含旧面板顺序测试 `contextView.tsx:651-668`（「上下文浏览器 → 上下文体检 → 承载卡」），需替换为独立组件契约/双 finding/源码守卫；另 `tests/client-ui/diagnostics.spec.tsx:21` 直接 import 诊断卡 |

WP1 提示词要求运行的局部命令：`./node_modules/.bin/vitest run tests/channel/diagnostic-*.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx`。当前 worktree 没有 `node_modules`/vitest，**未运行**（基线不可用，不是通过/失败）。

## 7. 测试与门禁初步基线（只跑轻量只读命令，未运行 build/install/写文件脚本）

| 命令 | 实测退出码 | 输出摘要 / 判定 |
| --- | --- | --- |
| `node scripts/check-docs.mjs` | 0 | ✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零） |
| `node scripts/check-version-ssot.mjs` | 0 | ✅ 版本单一真相源检查通过 |
| `node scripts/check-workflows.mjs` | 0 | ✅ workflow security contract passed |
| `node scripts/namespace-contract.mjs` | 0 | 共 28 项，失败 0 项 ✅ 通过 |
| `node scripts/css-closure.mjs` | 0 | ✅ 17 份样式、647 个类、组件用到 583 个 redline- 类全部自足；⚠️ 还没有 `lib/client.js`，本轮跳过产物级检查；标记类白名单 3 个 |
| `node scripts/i18n-orphans.mjs` | 0 | ✅ 785 个键全部有引用（28 个动态前缀族放过） |
| `node scripts/check-release-ready.mjs` | 0 | ✅ 发布就绪检查通过（当前探针已清零、发布前提齐备） |
| `node scripts/check-lib-stale.mjs` | 0 | 提示「lib/ 未构建（缺 4 个入口）→ 先跑 pnpm run build」；exit 0 仅表示提示模式，不是产物就绪 |
| `node demo/check-static.mjs` | 0 | ✅ 静态契约检查通过（44 个 id · 146 个 class · 27 个讲解键） |
| `node demo/check-runtime.mjs` | 0 | ✅ 共 261 项，失败 0 项 |
| `node scripts/check-package.mjs` | 1 | ❌ 仅因 worktree 未构建 `lib/`：missing=`lib/cli/doctor.js, lib/cli/guard-card-lint.js, lib/client.js, lib/client.js.map, lib/index.d.ts, lib/index.js`（基线裸检出预期，不是代码契约失败） |
| `pnpm verify` | 未运行 | 含 typecheck/lint/check-docs/version-ssot/namespace/css-closure/i18n/build/test；无 node_modules 且 build 会写 `lib/`，按任务约束不跑 |
| `./node_modules/.bin/vitest run` | 未运行 | 无 node_modules / vitest 可执行文件 |
| `node scripts/release-check.mjs` | 未运行 | 脚本会依次跑 tsc/oxlint/tsdown 构建及 7 个 vitest project（见 scripts/release-check.mjs:55-78）；会写产物且需依赖，基线不跑 |
| `pnpm pack --dry-run` | 未运行 | `prepack` 是 `pnpm run build`（package.json:57），会触发构建，基线不跑 |
| `bash scripts/verify-carryin.sh` | 未运行 | AGENTS.md:104 要求先 build 且跑 `lib/` 产物；worktree 无 lib/node_modules，按任务约束不跑 |
| `node scripts/release-check.mjs --list` 参考 | 未单独跑 | 计划共 15 步见 :31-47，与本任务 WP5 命令清单并不完全相同（WP5 另含 check-package/pack/verify-carryin/check:lib-stale） |

## 8. 与提示词口径的差异 / 风险（基线发现，供 WP 实施注意）

1. **依赖未安装是最大执行风险**：worktree 无 `node_modules`，本轮所有 vitest/typecheck/lint/build/产物级验收无法执行；若后续不安装依赖（禁止 `pnpm install`），WP1/WP2/WP5 的「全绿」必须由有依赖的环境/主会话完成，不能用「未运行」冒充通过。
2. **提示词行号/数量与实际代码有 2 处轻微差异**：`base.css` 两条宿主隐藏规则的规则行是 :271 与 :283（:270 是注释）；`childCard.css` 中 `.redline-merge-*` 去重后实际 27 个（提示词写 24 个）。实施须按实际完整清点，不抽样。
3. **`check-package.mjs` 基线红只是缺 `lib/` 产物**；`lib/client.js` 须在后续授权构建后保留/更新，禁止删除；`check-lib-stale` 当前提示未构建而非通过产物就绪。
4. **WP1 现状尚未做任何解耦**：`DiagnosticReadValue` 尚无 `overriddenKeys`/`turnOpen`；`diagnostics.tsx` 仍接 `drafts?: DraftTable`（:38）并在 :313 用 `diagnosticTrimOverriddenByEdit(key, props.drafts ?? {})`；`redlineDiagnostics.ts` 仍在 :28 引 `DraftTable/LocalEdit`、:190-197 用本地草稿判覆盖、:270 另调 `readTurnState`。`diagnostics.tsx:399` 的 P2 确认框 bug 原样存在。
5. **`diagnostics.tsx` 当前没有对新 `overriddenKeys/turnOpen` 的消费**；`contextView.tsx:1604-1606` 仍传 `drafts={redline.table}`；WP1 完成后须删掉外部 table 传参并更新 `contextView` 移除后的相关调用（contextView 本身在 WP3 删除）。

## 9. 只看这一列

| 只看这一列 |
| --- |
| worktree HEAD=`ad6632982c162bfcaab31dbb4b58a02f9a48a458`，调查开始时 `git status --porcelain` 为空，node v26.13.1 / pnpm 10.33.1 可用但 worktree 无 node_modules/lib，本地 vitest/tsc/oxlint/tsdown 均不可用。 |
| 轻量只读门禁除 `check-package` 因缺 `lib/` 产物退出 1 外均退出 0；`css-closure` 跳过产物级检查；`pnpm verify`/全量 vitest/release-check/pack/verify-carryin 基线未运行（测不了或会构建）。 |
| 诊断/督导/Action Card 宿主与共享关键文件均存在；WP1 局部 6 个测试文件均存在但目前无法运行；诊断解耦与确认框 P2 修复均尚未实施。 |
| 实施时注意两处提示词与实测差异：base.css 规则行是 271/283；childCard.css 的 `.redline-merge-*` 实际 27 个而非 24 个。 |
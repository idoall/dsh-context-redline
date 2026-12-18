# WP2 证据：共享样式与旧状态卡督导能力迁出

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp2`。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`（HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动）。
- 边界：未执行 commit/push/tag、npm publish、pnpm install、profile 修改、`dsh web` 重启、`pnpm run build`；未改 `demo/` 与根保留文件；未删除任何旧面板/旧 CSS/旧入口（WP3 范围）；未做 WP4 门禁/i18n/文档；WP1 的源码与测试改动原样保留，未改 WP1 诊断测试与 wp1.md。
- 工作树既有 WP1 改动保留：`git diff` 中 diagnostics/redlineDiagnostics/host/shared/channel 相关改动均来自 WP1；本轮新增/修改仅下列 WP2 文件。

## 1. 需求判定表（WP2-01 ~ WP2-10）

| 编号 | 需求 | 输入/状态 | 期望结果 | 交付实现（文件:行） | 守卫测试与结果 |
| --- | --- | --- | --- | --- | --- |
| WP2-01 | 迁出 worktreeMerge 依赖的全部 `.redline-merge-*` 类 | 旧 `childCard.css` 中 27 个不同类（完整去重，非 24） | 29 条规则（27 类 + files ul/li）迁到独立 `worktreeMerge.css`，声明等义；childCard.css 不再定义；worktreeMerge.tsx 使用的每个 `.redline-merge-*` 都有声明；窄屏规则一并迁出 | `src/client/styles/worktreeMerge.css:1-43`（全部 27 类/29 规则 + @media 420px 两条）；`src/client/styles/childCard.css` 删除合并区规则（保留旧面板其余规则）；`src/client/index.ts:66` 导入新表 | `tests/client-ui/wp2-shared-styles.spec.ts` 第 1、2 测试：真实读取 CSS 逐条比对基线声明（29 条 + 27 类集合断言，不抽样）；通过。 |
| WP2-02 | 迁出 `.redline-confirm-body` 与 `.redline-modal-foot` | worktreeMerge.tsx 弹窗使用 | 确认体/弹窗脚规则在 `worktreeMerge.css` 声明等义；旧 panel 上下文覆盖仍留旧表供 WP2 兼容 | `src/client/styles/worktreeMerge.css:44-46`；`childCard.css:103` 仅移除无条件 `.redline-confirm-body` 规则（保留 `[data-redline-anchor-modal]` 覆盖与 `[data-redline-confirm] .redline-modal-foot` 旧上下文） | `wp2-shared-styles.spec.ts` 第 3、5 测试；`tests/client-ui/child-card.spec.ts` 原断言跟随 `.redline-confirm-body` 到新表；通过。 |
| WP2-03 | 迁出 5 个弹窗壳类到 `sharedModal.css` | worktreeMerge portal 弹窗壳 | `.redline-modal-backdrop/card/head/title/close` 完整迁入且声明等义；旧 `modal.css` 不再定义这 5 个基础壳类（旧 gate-card 上下文保留） | `src/client/styles/sharedModal.css:1-6`；`src/client/styles/modal.css:1-3` 保留旧 gate-card 规则 | `wp2-shared-styles.spec.ts` 第 4、5 测试；通过。 |
| WP2-04 | `sharedButtons.css` 仍在 `stats.css` 之后；新样式导入顺序保留层叠 | index.ts 样式导入 | sharedButtons 在 stats 之后；新增 sharedModal 与 worktreeMerge 导入，sharedModal 在 worktreeMerge 之前（`.redline-merge-dialog` 同权重覆盖 `.redline-modal-card` 宽度） | `src/client/index.ts:61-66` | `wp2-shared-styles.spec.ts` 第 6 测试；通过。 |
| WP2-05 | base.css 保留诊断/督导共享令牌与卡片基础类 | base.css 不改动 | `--redline-color-*`、`--redline-dlg-*`、`.redline-card`/`.redline-card-title`/`.redline-card-title-text` 声明仍在 | `src/client/styles/base.css`（未改） | `wp2-shared-styles.spec.ts` 第 7 测试；通过。 |
| WP2-06 | 六个督导符号迁到独立共享模块并接入 Dock；contextView 复用不再保留副本 | contextView.tsx 旧定义/旧测试 import | `supervisorControls.tsx` 导出 `SUPERVISOR_BLOCK_ACTIONS`、`SUPERVISOR_BLOCK_CATEGORY_SET`、`SupervisorBreatheButton`、`canBreatheSupervisor`、`expireActionNoticesOf`、`SupervisorBlockRow`（及 Props/类型）；不依赖旧面板/草稿/宿主；Dock 导入并消费；contextView 改为 import，删除本地定义与 worktreeMerge 过渡 re-export | `src/client/components/supervisorControls.tsx:15-146`（六项迁移符号）+ `:152-221` 纯判据/错误文案助手；`src/client/components/contextView.tsx:1-60` 导入共享模块、旧定义整段删除；`supervisorDock.tsx:56-60,770` 接入 | `tests/client-ui/wp2-supervisor-controls.spec.tsx`（全部 3 测试，含 `definesLocal`/`importsModule` 源码守卫）；`guard-upgrade.spec.tsx` 改从 shared 模块导入并保留 UI 正反例；通过。 |
| WP2-07 | Dock 补齐模型切换/换气/通用回退/阻塞原因行/hostGoal/动作失败提示 | 旧状态卡独有能力 + Dock 交互 | Dock 展示 hostGoal 阻塞/暂停（含 L1 忽略）、阻塞原因行（已知图标文案+动作派发、未知只读、忙碌/未加载/回合开禁用）、`switchSupervisor`（executor/evaluator 回退按钮 + 显式评估模型/推理等级 picker + 目录加载条件）、`breatheSupervisor`（两击确认、成功清旧卡片并跳新会话、失败保留卡片+本地化原因、不可交接状态不给按钮）、通用回退两击确认、空/失败原因本地化且空消息只画一次标题 | `src/client/components/supervisorDock.tsx:118-127` 新 deps；`:428-497` switch/breathe/block 派发；`:563-603` hostGoal/芯片/通用动作状态；`:641-728` 行渲染；`:760-891` Dock 渲染；`src/client/index.ts:145-147` 注入 `openSessionVia` | `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` 全部 7 测试；`supervisor-dock.spec.tsx` 新增 4 条 WP2 测试（总 31）；`supervisor-review-gate.spec.tsx`/`requirements-client-contract.spec.tsx` 的链路断言；通过。 |
| WP2-08 | Dock 动作保持 mergeActionBus 并发互斥/武装态清零 | 入口同步复查 busy、token finally 按 owner 结算、迟到/跨会话/卸载丢弃、展开/折叠/快照/外部 action-start 清零 | Dock 写动作统一 `runDockWrite`：入口 `mergeActionBusyOf`、`startMergeAction` token、每请求 owner/generation/runId 校验、finally `endMergeAction`；`resetArmed` 统一清零 override/rollback/breathe，`useMergeActionStart` 同步订阅；breathe/switch/rollback 均走该派发 | `src/client/components/supervisorDock.tsx:203-411`（useMergeActionStart/resetArmed/runDockWrite/actions）；`mergeActionBus.ts` 未改（复用共享总线） | `wp2-supervisor-dock-parity.spec.tsx` 武装/并发/两挂载面测试；`supervisor-dock.spec.tsx` WP2「武装清零与并发互斥」；`supervisor-review-gate.spec.tsx` 45 条跨挂载面/迟到/卸载/armed 测试全部通过；`supervisor-dock.spec.tsx` 既有 27 条不变通过。 |
| WP2-09 | 更新指定测试导入与断言，不再从 contextView 导符号 | `guard-upgrade.spec.tsx`、`supervisor-review-gate.spec.tsx`、`supervisor-dock.spec.tsx`、`worktree-merge-module.spec.tsx`、`requirements-client-contract.spec.tsx` 以及 client-ui 全量 | 这些文件零 `contextView` import；状态卡 role 改用真实 Dock 挂载（第二挂载面）；所有 `tests/client-ui` 零 `from '...contextView'`；失败断言改为 bool/string（避免 vitest 序列化 DOM/React fiber） | 见 §3 changed files；`supervisor-review-gate.spec.tsx` 用 `makeSupervisorDock` 替代 `makeContextView`（含 `mountStatusCard`/`mountCardForTest`/`r9MountCard`），并把 DOM 元素 `=== null` 断言改为布尔；`worktree-merge-module.spec.tsx` 替换旧 re-export 测试为方向守卫并保留 parser 变体（fixture 改 retiredPanel 路径）；`supervisor-completion.spec.tsx`/`worktree-merge-ui.spec.tsx`/`child-card.spec.ts` 同步迁移 | `rg -n "from ['\\"].*contextView" tests/client-ui` 输出为空（exit 1 无匹配）；`vitest run --project client-ui --project client-logic` 全绿。 |
| WP2-10 | 探针 A/B 全绿 | 本轮完成 | 探针 A exit 0，client-ui + client-logic 全部通过；typecheck exit 0 | 见 §2 | A: 36 passed (36) / 748 passed (748) exit 0；B typecheck exit 0；css-closure exit 0。 |

## 2. 探针命令、退出码与计数

```bash
./node_modules/.bin/vitest run --project client-ui --project client-logic
```
- 最终结果：`PROBE_A_EXIT:0`；`Test Files 36 passed (36)`；`Tests 748 passed (748)`；Duration 62.65s；无跳过/弱化断言。
- 说明：本轮新增 3 个 WP2 守卫 spec（styles/controls/Dock parity）+ 既有 tests/client-ui 文件更新；共 748 项通过，包含 `tests/client-ui/supervisor-review-gate.spec.tsx` 45 项、`supervisor-dock.spec.tsx` 31 项、`supervisor-stop.spec.tsx` 27 项、`diagnostics.spec.tsx` 38 项、`tests/client-logic` 151 项。

```bash
pnpm run typecheck
```
- 最终结果：`TYPECHECK_EXIT:0`（`tsc --noEmit` 无输出）。

补充探针：
```bash
node scripts/css-closure.mjs
```
- `CSS_CLOSURE_EXIT:0`：19 份样式、647 个类、组件用到 583 个 redline- 类全部自足且不外泄；生产构建/产物级检查按约束未跑（未 build）。

## 3. 改动文件清单（WP2 写域）

| 文件 | 类型 | 改动 |
| --- | --- | --- |
| `src/client/styles/worktreeMerge.css` | 新增 | 27 个 `.redline-merge-*` 类/29 条规则 + @media 420px 两条 + `.redline-confirm-body` + `.redline-modal-foot`（声明等义） |
| `src/client/styles/sharedModal.css` | 新增 | 5 个弹窗壳类原始声明（position/遮罩/外观） |
| `src/client/styles/childCard.css` | 修改 | 移出合并区规则、无条件 `.redline-confirm-body`；保留旧面板上下文覆盖与其余规则 |
| `src/client/styles/modal.css` | 修改 | 移出 5 个基础弹窗壳类；保留旧 gate-card 上下文规则 |
| `src/client/index.ts` | 修改 | 导入 sharedModal.css（在 modal.css 后、sharedButtons 前）与 worktreeMerge.css（在 childCard 后）；sharedButtons 仍在 stats 后；Dock 注入 `openSessionVia` |
| `src/client/components/supervisorControls.tsx` | 新增 | 六项迁移督导控件/常量/判据 + hostGoal/effectiveStatus/审阅闸门/动作错误文案纯助手；零旧面板/宿主 import |
| `src/client/components/supervisorDock.tsx` | 修改 | 承接阻塞原因行、hostGoal 展示与芯片、switchSupervisor（回退按钮+显式评估模型/推理等级 picker）、breatheSupervisor（两击确认/跳会话/失败提示）、通用回退、本地化动作错误、共享写锁/武装清零；deps 可注入测试 |
| `src/client/components/contextView.tsx` | 修改（WP1 基础上） | 删除迁移六符号定义与 worktreeMerge 过渡 re-export；改从 `supervisorControls` 导入并复用 hostGoal/effectiveStatus/审阅闸门助手；WP1 对 diagnostics 传参的单行改动保留 |
| `tests/client-ui/wp2-shared-styles.spec.ts` | 新增 | 样式迁移/27 类完整清点/index 层叠/base 令牌守卫 |
| `tests/client-ui/wp2-supervisor-controls.spec.tsx` | 新增 | supervisorControls 导出、纯判据正反例、零旧面板/零副本源码守卫 |
| `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` | 新增 | Dock 新能力行为守卫（hostGoal/阻塞行/模型切换/换气/通用回退/错误本地化/并发互斥/武装清零） |
| `tests/client-ui/supervisor-dock.spec.tsx` | 修改 | 追加 WP2·SupervisorDock 承接旧状态卡督导能力 4 条真实守卫测试（共 31 条） |
| `tests/client-ui/supervisor-review-gate.spec.tsx` | 修改 | 移除 contextView import；状态卡角色改用第二 Dock 实例（真实通道 fetch 桩）；selector 改为 Dock 属性/portal document.body；DOM 断言改 bool；更新「旧停机动作消失」为停机动作区消失而通用回退仍存在 |
| `tests/client-ui/guard-upgrade.spec.tsx` | 修改 | imports 改 `supervisorControls`；零 Host import 检查与接线检查改指 supervisorControls/supervisorDock/childCard（不再读 contextView） |
| `tests/client-ui/requirements-client-contract.spec.tsx` | 修改 | WorktreeMergeArea/Summary 改从 `worktreeMerge` 导入；状态卡测试改用 Dock 挂载并展开；branch selector 用 Dock 属性；移除未用 harness/TIMELINE |
| `tests/client-ui/worktree-merge-module.spec.tsx` | 修改 | 移除 `import * as contextView` 与 re-export 断言；改为 worktreeMerge/controls/Dock 零 contextView 方向守卫 + 可选存在时 contextView 只复用；parser fixture 路径中性化（保留全部变体断言） |
| `tests/client-ui/worktree-merge-ui.spec.tsx` | 修改 | 合并区组件改从 `worktreeMerge` 导入；接线源码断言改读 `supervisorDock.tsx` |
| `tests/client-ui/supervisor-completion.spec.tsx` | 修改 | 完成汇总第二次挂载改真实 Dock，移除 contextView imports |
| `tests/client-ui/child-card.spec.ts` | 修改 | `.redline-merge-target-origin`/合并窄屏/`.redline-confirm-body` CSS 断言跟随迁移到 `worktreeMerge.css`（断言不削弱） |

## 4. 红 → 绿过程

- **先写测试（红）**：创建/更新 WP2 新守卫后、实现前执行 `./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts tests/client-ui/wp2-supervisor-controls.spec.tsx tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` → `EXIT:1`；`Test Files 3 failed (3)`；`Tests 13 failed | 1 passed (14)`（`supervisorControls.tsx`/新 CSS 不存在；Dock 缺 block/breathe/switch/rollback/hostGoal；1 条纯判据正例先绿）。
- **实现中段**：新样式迁移后 `wp2-shared-styles.spec.ts` 先 2 failed → 修正测试自身媒体块/fixture 解析后 `7 passed`；新增 `supervisorControls.tsx` 并重写 `supervisorDock.tsx` 后 `wp2-supervisor-controls.spec.tsx` + `wp2-supervisor-dock-parity.spec.tsx` `10 passed`。
- **更新测试期间的发现（已修）**：
  - `child-card.spec.ts` 的窄屏断言需同时检查旧表 `.redline-dirty-files-head`（仍在）与新表 `.redline-merge-actions`（已迁）→ 拆成分别断言后绿。
  - `supervisor-review-gate.spec.tsx` 中状态卡角色改为 Dock 后：已合并完工卡默认折叠，需先展开；`r9 P1 状态卡回退成功` 断言应检查旧停机动作区消失而不是通用回退消失；同时发现失败的 DOM 元素 `assert.equal(element, null)` 触发 vitest 序列化 React fiber 导致 worker OOM/exit，已把所有 `querySelector(...), null` 改为 `... === null, true` 并重跑完整文件 `45 passed`。这是测试本身的内存陷阱修复，未删除/弱化断言。
- **最终**：探针 A 36 files / 748 passed exit 0；typecheck exit 0；css-closure exit 0。

## 5. 变异证据（故意破坏 → 变红 → 还原）

| 变异 | 命令 | 红证据 | 还原 |
| --- | --- | --- | --- |
| 样式迁移守卫：临时删除 `worktreeMerge.css` 的 `.redline-merge-target-origin` 规则（替换为 MUTATION 注释） | `./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts` | `MUTATION_CSS_EXIT:1`；`Test Files 1 failed (1)`；`Tests 2 failed | 5 passed (7)`；断言「工作树合并样式必须声明全部 27 个不同类 26 !== 27」/target-origin 声明缺失 | 已恢复原规则；重跑样式守卫 7 passed |
| 共享模块单一真相源守卫：临时在 `contextView.tsx` 末尾追加 `const SUPERVISOR_BLOCK_ACTIONS = []` 第二份定义 | `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-controls.spec.tsx -t '共享模块不依赖'` | `MUTATION_GUARD_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 2 skipped (3)`；断言「contextView 不得保留任一已迁移符号的定义/副本」 | 已删除追加行；重跑 controls spec 3 passed |
| 武装态清零守卫：临时把 `supervisorDock.tsx` 的 `resetArmed` 三句 setState 清空为 no-op | `./node_modules/.bin/vitest run tests/client-ui/supervisor-dock.spec.tsx -t '武装清零与并发互斥'` | `MUTATION_ARMED_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 30 skipped (31)`；断言「回退武装必须清掉换气确认态」实际仍为 `Click again to confirm the handoff...` | 已恢复三句 setState；重跑 `supervisor-dock.spec.tsx` 31 passed，最终探针 A 748 passed |

## 6. 未解决问题 / 风险

- 按任务约束未运行 `pnpm run build`，因此未验证产物级 CSS/DOM 与客户端包构建；`lib/` 未触碰/未删除。WP5 收口时需由主流程运行 build 与产物探针。
- `modal.css` 中旧 `redline-gate-card` 相关规则、`childCard.css` 中旧面板上下文覆盖（`[data-redline-confirm]`/`[data-redline-anchor-modal]`）按 WP2 暂留，WP3 删除旧 CSS 时一并退役。
- `tests/client-ui/worktree-merge-module.spec.tsx` 保留 `CONTEXT_VIEW_PATH` 常量与 `existsSync` 条件读取，用于 WP3 删除 contextView 后仍守卫「共享模块不得依赖旧面板」；当前文件中 `rg "from ['\"].*contextView" tests/client-ui` 无匹配（仅测试守卫路径字符串/注释）。
- 新守卫 spec 为 `wp2-shared-styles.spec.ts`、`wp2-supervisor-controls.spec.tsx`、`wp2-supervisor-dock-parity.spec.tsx`（共 17 条）；指定的 5 个测试文件均已直接更新（supervisor-dock 追加 4 条，guard-upgrade/review-gate/requirements/worktree-merge-module 真实迁移），未用新 spec 替代旧文件断言。
- 沙箱观察：`supervisor-review-gate.spec.tsx` 若再次出现失败用例对 DOM 元素做 `assert.equal(element, null)`，vitest 可能再次耗尽内存杀 worker；本文件已全部改为 bool 断言，后续新增断言请沿用该模式。

## 7. 只看这一列

| 只看这一列 |
| --- |
| WP2 完成；探针 A `36 files / 748 passed / exit 0`；typecheck `exit 0`；css-closure `exit 0`（未 build）。 |
| 样式：27 个 `.redline-merge-*` 类/29 条规则 + `.redline-confirm-body`/`.redline-modal-foot` 迁入 worktreeMerge.css；5 个弹窗壳迁入 sharedModal.css；base.css 保留令牌/卡片类；旧 CSS 文件保留待 WP3。 |
| 督导：六符号迁入 supervisorControls.tsx 并由 contextView 重新导入（无第二份定义）；Dock 新增 hostGoal/阻塞行/switch/breathe/通用回退/本地化错误/共享写锁与武装清零。 |
| 测试：指定 5 文件全部更新且 client-ui 零 contextView import；新增 3 个 WP2 spec + 追加 supervisor-dock 4 条守卫；3 条变异证据均红后复原；最终全绿。 |

## 8. 修复轮（独立审查 5 项问题）

- 修复、命令、exit/计数、红→绿与变异证据（M1 通用继续/回退、M2 底栏作用域、M3c Dock 令牌作用域、M4 旧文件移走兼容）见同目录 [wp2-fix.md](./wp2-fix.md)。
- 最终探针：A `36 files / 749 passed / exit 0`；B typecheck `exit 0`；C css-closure `exit 0`（未 build）。

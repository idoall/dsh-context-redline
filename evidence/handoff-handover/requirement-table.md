# 需求判定表 · 督导全流程交接 7 项缺陷

分支：`dev`（基线 = 本批开始时的 dev 工作树，无未提交改动）
判定口径：每格「输入/状态 → 期望观测」。期望值来自用户指令与产品契约，**不从实现反推**；
实现改一行就让某格变红，才算这一格的守卫成立。

## R1 ActionCard 的 danger-full-access 开关

| 格 | 输入 / 状态 | 期望观测 | 反例（会让错误实现变红） |
| --- | --- | --- | --- |
| R1-1 | 渲染默认 ActionCard | 出现「开启 danger-full-access 权限」复选框，且 `checked === true`（默认勾选） | 默认 `false`；控件缺失 |
| R1-2 | 点整行文字（label 任意位置） | 复选框切换状态（label 包住整行） | 只有小方框可选 |
| R1-3 | 勾选后点「预检并创建」 | 点击 payload 携带 `dangerFullAccess: true`；宿主 `anchor.start` 收到 `permissionPreset:'danger-full-access'` | payload 缺字段；透传丢失 |
| R1-4 | 取消勾选后点「预检并创建」 | payload `dangerFullAccess:false`；`anchor.start` **没有** `permissionPreset` 键 | 仍然透传 |
| R1-5 | 跨入口对齐：旧弹窗勾选 / ActionCard 勾选 | 两条入口写给 `anchor.start` 的权限值完全相同（同一常量） | 一处写死字符串、一处漏传 |
| R1-6 | 预检：home 可用（台账默认 `plugin-data` 在工作区外）且未勾选 | 预检追加一条 yellow `permission.ledger`，detail 说明「未开启会被宿主权限拦下」，fix 指向勾选开关 | 全绿；或 row 缺失 |
| R1-7 | 预检：home 可用且已勾选 | 没有 `permission.ledger` 行（历史行数不变） | 永远 yellow |
| R1-8 | i18n | 中英文都有对应键，且都被引用（`i18n-orphans` 零孤儿） | 只加中文 |

## R2 主会话 checkTool 与沙盒权限对齐

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R2-1 | `plugin-data` 台账 + 会话权限 `workspace-write` + 写 `<root>/tasks/T1/notes.md` | `checkTool` 返回明确拒绝：说明台账在工作区外、未开 danger-full-access、不要申请提权 | 返回 `undefined`（放行后撞审批） |
| R2-2 | 同上但会话权限 `danger-full-access` | 允许（`undefined`） | 拒绝 |
| R2-3 | 权限服务缺失（纯测试组合） | 允许（未知不等于没有），行为与历史一致 | 一律拒绝（老组合全红） |
| R2-4 | 台账在工作区内（`legacy-docs`）+ `workspace-write` | 允许写 notes（工作区内不需要提权） | 误拒 |
| R2-5 | 台账路径不在可写白名单 | 仍按原规则拒绝（白名单不因权限放开） | 权限检查盖掉白名单 |

## R3 主会话 ↔ 子会话扩域死锁

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R3-1 | 子会话存活（`activeSubagents` 非空）+ 主会话写完 `requests/T1-1.json`（合法、常规路径） | 写完后立即审批：`tasks.json` 的 T1 scope 含新路径、`state.jsonl` 有 `scope.approved` 事件，**无需**等子会话退出 | 只在 `turnStopping` 审批（死锁） |
| R3-2 | 同上但请求含敏感路径 | 请求被标 `requiresHuman:true` 并保持 pending，事件 `scope.request` | 静默自动批准 |
| R3-3 | 子会话仍在跑，主会话没有写新请求 | 不做多余审批（无事件、无 scope 变化） | 每次事件都重跑审批 |
| R3-4 | 审批落盘后 | 主会话收到一条人话通知：哪条任务、哪些路径放行、下一步唯一动作 | 静默 |

## R4 子会话护栏刷新

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R4-1 | 子会话护栏已缓存旧 scope；主会话批准 `src/b.ts` 后（同一进程写盘） | 子会话**下一次** `checkTool` 就允许写 `src/b.ts`，不等待 1 秒、不需要额外调用 | 旧快照拒绝（1s 节流） |
| R4-2 | 批准后立刻渲染边界上下文 | 文本里 `可改` 已含新路径 | 文本仍旧 |
| R4-3 | 没有批准、跨进程改台账 | 允许下一次调用后台刷新（不阻塞、不只靠节流） | 永久旧快照 |
| R4-4 | 台账 `status:'completed'` 后 | 护栏解除（不再拦截） | 仍拦截 |

## R5 activeSubagents 泄漏

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R5-1 | `subagent/catalog`（v3，带 name+childId） | 记为活跃子会话 | 忽略 childId |
| R5-2 | 子会话正常完成（`subagent-settled`，completed，文案 `finished`） | 清除该子会话；`turnStopping` 会跑 audit | 不清除 |
| R5-3 | 子会话失败（文案 `failed before it finished`） | 清除 | 正则只匹配 finished → 永不清除 |
| R5-4 | 子会话被取消（`was stopped before it finished`） | 清除 | 同上 |
| R5-5 | 子会话异常退出（`agent/disposed`，header.parentSession = 主会话） | 清除 | 依赖文案 → 永不清除 |
| R5-6 | 宿主注册表已不认识该 childId（交叉核对） | `turnStopping` 前清掉死条目 | 永久跳过 audit |
| R5-7 | 仍有真正在跑的子会话 | 不清除、不提前 audit | 全部清空导致重复跑探针 |

## R6 扩域协议可读错误 + 破坏性 git 不误杀

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R6-1 | `requests/x.json` 缺 `addedPaths` | 解析返回 `ok:false` + 可读原因（点名缺哪个字段） | 返回 `null` 静默丢弃 |
| R6-2 | 非法 JSON | `ok:false` + 「不是合法 JSON」原因 | 静默 |
| R6-3 | `addedPaths` 含绝对路径 / `..` | `ok:false` + 命名那条非法路径 | 静默或放行 |
| R6-4 | 提示文本 | 最小合法格式来自与校验共用的同一份常量（含 version/taskId/id/addedPaths），不是手写副本 | 另写一份样例 |
| R6-5 | 子会话写普通文档，正文里出现 `git commit` 字样 | 允许（写工具只看路径；程序级扫描只在真能起进程时生效） | 误杀文档 |
| R6-6 | 子会话 `git checkout -- next-env.d.ts`（`next dev` 改写的生成文件） | 允许还原 | 一律拦死、任务卡住 |
| R6-7 | 子会话 `git checkout -- src/app.ts` | 拒绝，并给出唯一下一步（报主会话） | 放行 |
| R6-8 | 拒绝文案 | 直白人话，含「下一步做什么」，无内部黑话 | 「enforce 模式」等术语 |

## R7 证据路径口径 + 人话提示

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| R7-1 | 任务 acceptance 声明 `evidence/T1/report.json` | 导航里的证据目录 = `evidence/T1/`（与验收器同一套 `acceptancePathsOf`） | 硬编码 `evidence/t1/T1/` |
| R7-2 | acceptance 没点名文件，scope 有路径 | 导航说明「验收没点名证据文件」+ 只允许在 scope 内落文件 | 编造目录 |
| R7-3 | 用户改了 acceptance 里的证据路径 | 导航跟着变（无第二份真相） | 仍指旧路径 |
| R7-4 | 主会话提示词 | 明说：只规划/分派/审查/写笔记/提扩域，不改业务代码、不跑命令 | 仍写「改本任务 scope 内的真实代码」 |
| R7-5 | 子会话边界 | 明说：只在当前任务允许的路径内改+跑验证；需要 dev server 时复用同一端口；扩域先报具体路径给主会话 | 让子会话自己写 requests/ |
| R7-6 | 拦截/验收反馈 | 只回答「过没过、差哪一项、下一步唯一动作」 | 堆术语、多分支建议 |

## 门禁执行记录（本地，逐条真实退出码）

| 命令 | 结果 |
| --- | --- |
| `./node_modules/.bin/tsc --noEmit` | exit 0 |
| `./node_modules/.bin/oxlint` | exit 0（0 warnings / 0 errors） |
| `./node_modules/.bin/tsdown` | exit 0 |
| `vitest run --project edit --project channel --project client-logic --project client-ui` | 110 files / 2253 tests passed |
| `vitest run`（全量，含 host / client / spike） | 184 files / 3578 tests passed |
| `node scripts/check-docs.mjs` | exit 0 |
| `node scripts/check-workflows.mjs` | exit 0 |
| `node scripts/namespace-contract.mjs` | exit 0（28 项，失败 0） |
| `node scripts/css-closure.mjs` | exit 0 |
| `node scripts/i18n-orphans.mjs` | exit 0（672 键，无孤儿） |
| `node scripts/check-package.mjs` | exit 0（16 files） |
| `node demo/check-static.mjs` | exit 0 |
| `node demo/check-runtime.mjs` | exit 0（261 项，失败 0） |
| `node scripts/check-release-ready.mjs` | exit 0 |
| `node scripts/release-check.mjs` | **exit 1**：14/15 步通过，仅 M5「真实台账回放」失败（见下） |
| `pnpm pack --dry-run` | exit 0 |

### M5 回放门禁：基线缺陷，已按人批准退役（2026-12-08）

> 处置结论：**随 M2 旁路评估一起退役**（用户批准方案 A）。删除 `scripts/replay-guard.mjs`，
> 并从 `scripts/release-check.mjs` 摘掉 `replay-guard` 的 gate 行与计划步骤；`docs/17 §9`
> 记录删除理由；`node scripts/release-check.mjs` 因此变为 14 步全绿。

历史记录（退役前）：


- 现象：`[replay-guard] 缺失夹具入口：tests/fixtures/guard-replay/gate-entry.ts`。
- 成因：`7993ad4`（v2 减法重构「删除旁路评估与人为上限」）同时删除了
  `tests/fixtures/guard-replay/{fixture,replay,gate-entry}.ts`、
  `tests/channel/goal-supervisor-replay.spec.ts`，以及被回放模块 import 的
  `EVAL_INITIAL_PAYLOAD_BUDGET`（`src/host/goal-supervisor/evaluator.ts` 里已不存在），
  但 `scripts/replay-guard.mjs` 与 `scripts/release-check.mjs` 里那一步没有一起退役。
- 复核：`git cat-file -e HEAD:tests/fixtures/guard-replay/gate-entry.ts` = 128（HEAD 就没有），
  该目录从未进入当前 HEAD 的树，因此这一步在本批改动之前就是红的。
- 未处理原因：修复只有两条路——复活被 `docs/17 §9「已删除的机制」` 明确禁止的旁路评估管线，
  或删除一个发布门禁步骤。两条都超出本次「7 项缺陷」授权范围，需要人来定夺，故如实记录，
  没有删除、没有注释、没有放宽。

## 变异证据（每条新规则都被证明“改坏就变红”）

| 变异（临时改坏实现） | 命中用例 | 结果 |
| --- | --- | --- |
| 子会话护栏不再采纳同进程发布的最新台账 | `handoff-handover.spec.ts` R4-1 | 变红 ✅ |
| ActionCard 不再向 `anchor.start` 透传 `permissionPreset` | `redline-action-card-host.spec.ts` R1-3 | 变红 ✅ |
| 去掉「写完 requests 立即审批」的 `tool/result` 钩子 | `handoff-handover.spec.ts` R3-1 | 变红 ✅ |
| 证据目录恢复成硬编码 `evidence/<id>/<id>/` | `goal-supervisor-anchor.spec.ts` 派生用例 | 变红 ✅ |

四次变异均在本机实测后**原样恢复**（`diff` 无差异，`tsc --noEmit` 仍为 0）。

---

# 需求判定表 · R1 复审修复（4 P1 + 4 P2）

基线：上一批（R1–R6）交付后的工作树；`visual.ts` 本轮**未改动**。
判定口径同前：每格「输入/状态 → 期望观测」，期望值来自复审意见与产品契约，
**不从实现反推**；每格都配了一个会让它变红的反例，并在本机做过变异实测（见文末）。

## P1-1 申请文件三态（`scope.ts` / `attach.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例（会让错误实现变红） |
| --- | --- | --- | --- |
| P1-1-a | `requests/T1-r1.json` 已被写回 `status:'approved'`，再次触发 `scopeApproval` / `auditTask` | 零 `setup.failed`；零「扩域申请没读懂」注入；不重复批准 | 报成非法（旧行为） |
| P1-1-b | 已 `rejected` 的申请文件留在目录里 | 静默跳过 | 报成非法 |
| P1-1-c | 本次 run 有 T1/T2 两个合法任务，T1 在跑，目录里有 `T2-r1.json`（pending） | 跳过：不是坏文件、也不被当成 T1 的扩域；文件保持 pending | 报「没读懂」（旧行为） |
| P1-1-d | 申请 JSON 损坏 / 缺字段 / `status:"oops"` | 仍报 `invalid`，原因点名字段与最小合法格式 | 被静默吞掉 |
| P1-1-e | `taskId:"T999"`（本次 run 根本没有这个任务） | 仍报 `invalid` 并注入提示 | 被当成「别人的任务」跳过 |

## P1-2 子会话护栏的盘读竞态（`subagent-guard.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P1-2-a | 旧盘读在飞 + 同毫秒同进程发布新 scope | 新 scope 保留，下一次 `checkTool` 放行新路径 | 被旧快照覆盖，永久拒绝 |
| P1-2-b | 旧盘读在飞 + 同进程发布（盘上快照的 `updatedAt` 更大但缺刚批的 scope） | 仍以本进程刚发布的状态为准 | 被时间戳更大的陈旧内容覆盖 |
| P1-2-c | 读盘期间没有本进程发布，盘上状态严格更新（跨进程批准） | 采纳新状态，子会话放行 | 过度防御导致跨进程批准永远看不到 |

## P1-3 `send_message` 续跑丢 `childId`（`attach.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P1-3-a | 首轮结束（清活跃条目）后主会话 `send_message` 续跑 | 续跑期间该子会话重新占住审计（`turnStopping` 不跑 audit） | 条目成 `undefined`，占位仍成立但 id 丢失 |
| P1-3-b | 续跑后子会话只通过 `agent/disposed`（父会话匹配）消失 | 条目被清、审计恢复 | 清不掉，审计永久停摆 |
| P1-3-c | 续跑后宿主注册表已不认识该 id | `pruneSettledSubagents` 清掉、审计恢复 | id 为 `undefined` 时被跳过，审计永久停摆 |

## P1-4 heredoc 正文（`subagent-guard.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P1-4-a | `cat > notes.md <<'EOF'` + 正文「禁止 git commit」 | 放行（正文是数据） | 误杀普通文档写入 |
| P1-4-b | `sh <<'EOF'` + `git reset --hard HEAD` | `SUBAGENT_DENIAL_GIT` | 绕过（旧行为） |
| P1-4-c | `bash <<EOF` + `git commit -m x`（未加引号） | 拒绝 | 绕过 |
| P1-4-d | `cat > x <<EOF` + `$(git push)`（未加引号，会被展开） | 拒绝 | 绕过 |
| P1-4-e | `python3 - <<'EOF'` / `sudo bash <<'EOF'` / `node <<'EOF'` | 拒绝（解释器入口） | 绕过 |

## P2-1 转人工审批要告知主会话（`attach.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P2-1-a | 敏感路径申请（`.env`）被标 `requiresHuman` | 主会话收到一条「已转人工审批」，点名路径与原因，scope 不动 | 只写文件、一句话不说（旧行为） |
| P2-1-b | 同一申请在后续扫描里被再读一次 | 不再重复注入（同一条申请一次） | 每轮刷屏 |
| P2-1-c | 去重记录被显式清空后再次扫描 | 会重新提醒（去重单位是「这一条申请」） | 永久沉默 |

## P2-2 `permission.ledger` 可一键修补（`childCard.tsx`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P2-2-a | 预检报告含 `permission.ledger`（带 `fix`） | 面板给出可点按钮（`data-redline-preflight-fix`），不是「请手动处理」死文案 | 只画手动文案（死代码） |
| P2-2-b | 点该按钮 | 权限复选框变勾选；立即复检并带 `permissionPreset: 'danger-full-access'` | 只复检旧输入 |
| P2-2-c | 代码里的权限字面量 | 三处都用 `DANGER_FULL_ACCESS` 常量 | 手写 `'danger-full-access'` |

## P2-3 根目录证据（`anchor.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P2-3-a | 验收写 `REPORT.md …`（无 `/`） | 导航写「仓库根目录（REPORT.md）」，不再说「没点名任何文件」 | 误报（旧行为） |
| P2-3-b | 验收写 `evidence/T1/report.json` | 只指目录，不重复算成根目录文件 | 重复计数 |
| P2-3-c | 验收只有「按钮文案正确」「v0.10.0（e.g. 灰度）」 | 保持「验收没有点名任何文件」的诚实说法 | 把 `e.g` / 版本号当成文件 |

## P2-4 边界防御（`attach.ts`）

| 格 | 输入 / 状态 | 期望观测 | 反例 |
| --- | --- | --- | --- |
| P2-4-a | `sessionPermissionOf(ctx, undefined)` | `'unknown'` | `'restricted'`（把缺字段当成越权） |
| P2-4-b | 会话 `workspace-write` + `apply_patch` 写工作区外台账 | 直接拒绝（`outsideLedgerDenial`） | 放行后撞宿主审批 |
| P2-4-c | `apply_patch` 落一条 `requests/*.json` | 被识别成扩域申请并立即审批 | 识别不到，批准永不来 |
| P2-4-d | `detach()` | 清掉本进程对该 run 的台账快照（`liveLedgerSeqOf(root) === 0`） | 残留快照被后来的挂载当成真相 |

## 本轮门禁实测

| 门禁 | 结果 |
| --- | --- |
| `./node_modules/.bin/tsc --noEmit` | exit 0 |
| `./node_modules/.bin/oxlint` | exit 0（0 warnings / 0 errors，349 文件） |
| `./node_modules/.bin/tsdown` | exit 0 |
| `./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui` | exit 0（110 文件 / 2277 例） |
| `node scripts/i18n-orphans.mjs` | exit 0 |
| `node scripts/css-closure.mjs` | exit 0 |
| `node scripts/namespace-contract.mjs` | exit 0（28 项） |
| `node scripts/release-check.mjs` | exit 1：14/15 通过，仍仅 M5「真实台账回放」缺夹具入口（基线缺陷，未改） |

## 变异证据（临时改坏实现 → 命中用例变红 → 原样恢复）

| 变异 | 命中用例 | 结果 |
| --- | --- | --- |
| 三态判定退回「非 pending / 非本任务一律非法」 | `goal-supervisor-scope.spec.ts` 判定正例 ×2、`handoff-handover.spec.ts` R7-1/R7-2 | 变红 ✅ |
| 去掉「读盘期间已发布就放弃本次盘读」 | `goal-supervisor-subagent.spec.ts`「locally published scope survives …」 | 变红 ✅ |
| 退回旧比较 `next.updatedAt >= live.updatedAt` | 同文件两条竞态用例 | 变红 ✅ |
| `send_message` 续跑不再用 `knownChildIds` 兜底 | `handoff-handover.spec.ts` R9-1/R9-2 | 变红 ✅ |
| heredoc 正文无条件跳过（旧行为） | `handoff-handover.spec.ts` R11-2/R11-3 | 变红 ✅ |
| 删掉「已转人工审批」注入 | `handoff-handover.spec.ts` R8-1 | 变红 ✅ |
| `PREFLIGHT_FIXABLE` 去掉 `permission.ledger` | `child-card.spec.ts` 「permission.ledger 在可修清单里…」 | 变红 ✅ |
| `evidenceDirsOf` 重新过滤掉根目录 `''` | `goal-supervisor-anchor.spec.ts` 两条根目录用例 | 变红 ✅ |
| 恢复 `sessionPermissionOf` 缺会话判定 / 只看 write+edit / 末尾不清缓存 | `handoff-handover.spec.ts` R10-1、R10-2、R10-4、R10-3 | 变红 ✅ |

全部变异均在本机实测后**原样恢复**（`md5` 与备份一致，`tsc --noEmit` / `oxlint` 仍为 0）。

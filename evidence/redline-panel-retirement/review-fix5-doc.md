# Review Fix 5 — docs/12 模型目录与空目录行为措辞对齐（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 唯一 P3 问题与修复

- 复审问题：`docs/12-user-guide.md:46` 原写「旧目标不在新目录（含新目录为空）时自动清零目标与推理等级并禁用应用按钮」，把空目录也写成“禁用应用按钮”；实际空目录时整行模型选择器（含应用按钮）不渲染（`src/client/components/supervisorDock.tsx:963-964` 返回 `null`），仅非空但目标失效时应用按钮渲染为禁用（`:989-993`，`pickedSwitch === undefined`）。
- 修复（仅 `docs/12-user-guide.md:46`）：改为「新目录为空时隐藏模型选择器（含应用按钮）并清零旧目标与推理等级；新目录非空但旧目标失效时自动清零目标与推理等级并禁用应用按钮；之后目录恢复也不会复活旧选择」。
- 按复审 Notes 补充目录生命周期：「已加载的模型目录在阻塞解除后保留，直到切换会话或 run 才清空；同 run 再次阻塞会重新读取并替换目录。」

## 需求判定表

| # | 要求 | 可观察事实（实现位置） | 文档落点与结果 |
|---|---|---|---|
| D1 | 空目录时不得写“禁用应用按钮”，应写隐藏选择器并清零旧目标/等级 | 空目录分支清零 `switchTarget`/`switchEffort`（`supervisorDock.tsx:647-653`）；`switchModels.length === 0` 时整行返回 `null`（`:963-964`） | `docs/12-user-guide.md:46`「新目录为空时隐藏模型选择器（含应用按钮）并清零旧目标与推理等级」 |
| D2 | “禁用应用按钮”只用于非空目录旧目标失效场景 | 非空且 `pickedSwitch === undefined` 时清零两者（`:654-660`），按钮 `disabled` 条件含 `pickedSwitch === undefined`（`:989-993`） | 同句「新目录非空但旧目标失效时自动清零目标与推理等级并禁用应用按钮」 |
| D3 | 目录恢复不复活旧选择 | 空目录/失效目标时已清零状态；目录恢复重新写入 `switchModels`（`:629-634`），`switchTarget`/`switchEffort` 保持空 | 同句「之后目录恢复也不会复活旧选择」 |
| D4 | 已加载目录阻塞解除后保留直到切会话或 run | 目录加载 effect 只在阻塞时发请求、解除不调用清空（`:612-640`，注释 `:613-614`）；`applySnapshot` 仅 `previousRunId !== nextRunId` 清目录/目标/等级（`:245-253`）；会话 effect 清空（`:536-554`） | 同句「已加载的模型目录在阻塞解除后保留，直到切换会话或 run 才清空」 |
| D5 | 同 run 再次阻塞会重新读取并替换目录 | 加载 effect 依赖 `blockedRun`/`blockedRunId`（`:640`），同 run 解除后再次阻塞会重新发 `fetchCarrierModels` 并以回包 `setSwitchModels(...)` 替换（`:623-634`） | 同句「同 run 再次阻塞会重新读取并替换目录」 |
| D6 | 同段附近其他描述与实现一致 | `turnOpen` 提示文案见 locale `supervisor.turnOpenNote`「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作。」；Dock 在 `turnOpen` 时渲染并禁用（`supervisorDock.tsx:678-679,944-948,969,984,991`） | `docs/12-user-guide.md:46` 其余文字未改，保持一致 |

## 修改前后（docs/12-user-guide.md:46 片段）

- 修改前：`已加载的模型目录在阻塞解除后保留，直到切换会话或 run 才清空，旧目标不在新目录（含新目录为空）时自动清零目标与推理等级并禁用应用按钮，之后目录恢复也不会复活旧选择；`
- 修改后：`已加载的模型目录在阻塞解除后保留，直到切换会话或 run 才清空；同 run 再次阻塞会重新读取并替换目录。新目录为空时隐藏模型选择器（含应用按钮）并清零旧目标与推理等级；新目录非空但旧目标失效时自动清零目标与推理等级并禁用应用按钮；之后目录恢复也不会复活旧选择；`

## 验证

- `node scripts/check-docs.mjs` → `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）`；exit **0**。
- 回读 `docs/12-user-guide.md:46` 确认新措辞已落盘；`grep` 确认旧措辞「含新目录为空」清零、`禁用应用按钮` 只出现在非空目录分句。
- 只读核对 `supervisorDock.tsx` 相关行（612-664、963-993、245-253、536-554）与 `supervisor.turnOpenNote` 文案；未改代码/测试/其他文档。

## 写域与红线确认

- 本轮实际改动仅两个文件：`docs/12-user-guide.md`、`evidence/redline-panel-retirement/review-fix5-doc.md`。
- 未改代码/测试/其他文档/门禁/demo/根文件/lib；未 commit/push/tag、未 install、未改 profile、未重启 dsh web。工作树中其他文件的既有改动为前序任务产物，未触碰。

## 剩余说明

- 纯文档措辞对齐，无行为变更；未做真实浏览器/人工 UAT。
- 前序 `review-fix4-dock.md:10` 仍保留当时的旧措辞记录（本轮不在写域内，未修改）；以本文件与当前 `docs/12-user-guide.md:46` 为准。

# 全量门禁实测（AGENTS.md「Required verification」逐条）

- 分支：`feat/action-card-launch`（基线 `dev` = `1334eff`）
- 提交：`97a94f3`（门禁跑在与该提交**字节相同**的工作树上；跑完才提交）
- 时间：2026-12-06 23:21–23:36（Asia/Shanghai）
- 方式：单脚本顺序执行，每条打印真实退出码；退出码未经管道/`tee` 掩盖

| # | 命令 | 退出码 | 关键输出 |
| --- | --- | --- | --- |
| 1 | `./node_modules/.bin/tsc --noEmit` | 0 | 无输出 |
| 2 | `./node_modules/.bin/oxlint` | 0 | `Found 0 warnings and 0 errors.`（354 files） |
| 3 | `./node_modules/.bin/tsdown` | 0 | `lib/index.js` 1.21 MB · `lib/client.js` 1.01 MB（含内联 zod） |
| 4 | `./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui` | 0 | `Test Files 114 passed (114)` · `Tests 2425 passed (2425)` |
| 5 | `./node_modules/.bin/vitest run` | 0 | `Test Files 188 passed (188)` · `Tests 3750 passed (3750)` |
| 6 | `node scripts/check-docs.mjs` | 0 | 20 份当前文档 / 本地链接 / 双语章节 / 历史档案清零 |
| 7 | `node scripts/check-workflows.mjs` | 0 | 通过 |
| 8 | `node scripts/namespace-contract.mjs` | 0 | 28 项，失败 0 项 |
| 9 | `node scripts/css-closure.mjs` | 0 | 16 份样式 / 573 个类 / 组件用到 521 个，全部自足且不外泄（含产物级检查，`lib/client.js` 已构建） |
| 10 | `node scripts/i18n-orphans.mjs` | 0 | 665 个键全部有引用 |
| 11 | `node scripts/check-package.mjs` | 0 | npm 包契约通过 |
| 12 | `node demo/check-static.mjs` | 0 | 通过 |
| 13 | `node demo/check-runtime.mjs` | 0 | 通过 |
| 14 | `node scripts/check-release-ready.mjs` | 0 | 通过 |
| 15 | `node scripts/release-check.mjs` | 0 | 通过 |
| 16 | `pnpm pack --dry-run` | 0 | `dsh-context-redline-0.10.0.tgz` 清单通过（未落盘发布） |

## 门禁相关的额外事实

- `HANDOFF_SKILL_CONTENT.length = 3195`（死限 3200；9 条必选条款断言全部保留并通过）。
- `tests/channel/handoff-skill.spec.ts` 的改动为 **+75 / −0**：只新增一个契约测试与 import，未删改任何既有断言。
- `scripts/css-closure.mjs`、`scripts/namespace-contract.mjs`、`scripts/i18n-orphans.mjs` 一行未改（未加任何白名单）。
- 新增 CSS 类全部 `redline-` 前缀，仅定义在 `src/client/styles/handoffActionCard.css`；无裸元素选择器。
- 新增 i18n 键 47 个，`DICT_ZH` 与 `DICT_EN` 同时写入且全部被引用（孤儿检查为 0）。
- `src/host/index.ts` 的 `export const inject` 仍为 `['sessionProjections']`；`package.json` 未新增任何 `dsh.client.inject` / 依赖。

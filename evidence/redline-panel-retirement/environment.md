# 环境准备证据：依赖解析、构建与 WP1 局部测试基线

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`baseline,wp1`（基础设施准备，不改源码）。
- 采集时间：2026-12-17 23:22–23:24（Asia/Shanghai）。
- 仓库 worktree（写域）：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`
- 父检出（只读参考）：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline`
- 未执行：`pnpm install`、profile 修改、重启 `dsh web`、`git commit/push/tag`、`npm publish`、`demo/` 修改、根保留文件或既有 `lib` 删除/修改、任何源码/测试/文档修改（仅写了本证据文件）。

## 1. Git 与 HEAD 关系

| 项 | worktree | 父检出 |
| --- | --- | --- |
| 分支 | `dsh-5ddb699a-172f` | `dev` |
| HEAD | `ad6632982c162bfcaab31dbb4b58a02f9a48a458` | `ad6632982c162bfcaab31dbb4b58a02f9a48a458` |
| `git status --porcelain`（准备前） | 仅 `?? evidence/redline-panel-retirement/`（前序 baseline 证据目录） | 空 |
| `git status --porcelain`（全部完成后） | 仅 `?? evidence/redline-panel-retirement/` | 空 |
| `git diff --quiet` / `--cached --quiet` | 均 exit 0 | `git diff --quiet` exit 0 |

- 两处 `git rev-parse HEAD` 与 `git merge-base HEAD ad663298...` 结果均为 `ad6632982c162bfcaab31dbb4b58a02f9a48a458`：worktree 与父检出当前指向同一提交，无分叉。
- 未修改父检出任何受 Git 跟踪文件；父检出 `lib/` 6 个文件在全部操作前后 SHA-256 完全一致（`PARENT_LIB_UNCHANGED`）。

## 2. 依赖一致性检查（只读）

| 检查项 | 实测值 |
| --- | --- |
| `package.json` SHA-256（worktree / 父检出） | 均为 `3ee6c67f7b24c716c55ec166e3c6fb934745da7b5ab4a3f0ab753726d18751b9` |
| `pnpm-lock.yaml` SHA-256（worktree / 父检出） | 均为 `b6596a1a21b4ecbc78df1448548bb0b2e041db28cc5cc928396ddeac0ac514df` |
| 父检出 `node_modules/.pnpm/lock.yaml` SHA-256 | `b6596a1a21b4ecbc78df1448548bb0b2e041db28cc5cc928396ddeac0ac514df`（与两个 `pnpm-lock.yaml` 完全一致） |
| 父检出 `node_modules` 形态 | 真实目录（`readlink` 无输出，非符号链接），46 个顶层条目 |
| 父检出 `node_modules/.modules.yaml` | `packageManager: "pnpm@10.33.1"`；`layoutVersion: 5`；`virtualStoreDir: ".pnpm"`；`storeDir: "/Volumes/SSD/.pnpm-store/v10"`；`node_modules/.pnpm/vitest@4.1.11...`、`typescript@7.0.2`、`tsdown@0.23.0_typescript@7.0.2` 等目标均存在 |
| 关键二进制（父检出 `node_modules/.bin/`） | `vitest`、`tsc`、`tsdown`、`oxlint` 均存在且可执行（`test -x` 通过） |
| worktree 初始 `node_modules` / `lib` | 均不存在（`node_modules` ABSENT；`ls -ld lib` 无该目录） |

结论：worktree 的 `package.json` 与 `pnpm-lock.yaml` 和父检出逐字节一致，父检出已安装依赖的 pnpm 虚拟 store lock 与工作树 lockfile 同哈希，关键二进制到位，可用符号链接复用。

## 3. 创建的链接（唯一允许的环境改动）

- 忽略规则检查：`git check-ignore -v --no-index node_modules` → `.gitignore:4:node_modules	node_modules`（exit 0）；`git check-ignore -v --no-index lib/` 与 `lib/index.js` → `.gitignore:10:lib/`（exit 0）。
- 执行：`ln -s /Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/node_modules node_modules`（仅在 worktree 根创建 1 个符号链接；未复制、未安装、未写入父检出依赖树内容）。
- 实测：`ls -ld node_modules` → `node_modules -> /Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/node_modules`（`test -L` 通过，`readlink` 返回父检出 `node_modules` 绝对路径）。
- 未出现在 `git status --porcelain`；`git status --porcelain --ignored=matching` 显示 `!! node_modules` 与 `!! lib/`。

## 4. 工具链版本验证

| 命令 | 输出 | 退出码 |
| --- | --- | --- |
| `node -v` | `v26.13.1` | 0 |
| `pnpm -v` | `10.33.1` | 0 |
| `./node_modules/.bin/vitest --version` | `vitest/4.1.11 darwin-arm64 node-v26.13.1` | 0 |
| `./node_modules/.bin/tsc --version` | `Version 7.0.2` | 0 |

## 5. 构建（仅通过 `pnpm run build` 生成 worktree 自己的 `lib/`）

- 命令：在 worktree 执行 `pnpm run build`（即 `tsdown`，tsdown v0.23.0 / rolldown v1.2.12 / typescript@7.0.2）。
- 退出码：`BUILD_EXIT:0`（exit 0）；日志显示 host、client、cli/guard-card-lint、cli/doctor 四个构建均 `Build complete`。
- worktree `lib/` 是真实目录（`test ! -L lib` 通过；`(cd lib && pwd -P)` 输出 worktree 下的绝对路径，不是父检出）。
- 生成产物（均位于 worktree `lib/`）：

| 产物 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `lib/index.js` | 1559446 | `27c5a2f77e34a9060c71e9e14a0e3bfd39b1a15bde49ec6d1c809c782ba7812a` |
| `lib/index.d.ts` | 41550 | `fd5095ca75e84b4f2baf8d92286ad3fbd8d38d626ed86244f6ece441c9a5b012` |
| `lib/client.js` | 1273937 | `f49e14ae7d50d38124e48ee903486a6b26a7efb001d4ee03874631d30845fad4` |
| `lib/client.js.map` | 2469190 | `c21cc24b1c4ef0db69b8068486c00fa126b3769c4b126476e266fc6cea157d1d` |
| `lib/cli/guard-card-lint.js` | 176456 | `bbbd404e5291b39a7883516f4bc083b34fcb74a95eefeb6366ed2d554ba7fbab` |
| `lib/cli/doctor.js` | 34553 | `7dcc053a1cf68dadf8f76acb5bc24c247fccdc649960c3857b39ee410ed1100f` |

- 指定的三个入口 `lib/index.js`、`lib/client.js`、`lib/cli/guard-card-lint.js` 均存在，其它两个发布入口 `lib/index.d.ts`、`lib/cli/doctor.js` 及 sourcemap 也生成于 worktree。
- 构建前后父检出 `lib/` 6 个文件 SHA-256 一致（无修改）。未执行任何 `rm`/clean/删除 `lib` 操作。

## 6. WP1 指定局部测试基线（改动前）

shell 对 `tests/channel/diagnostic-*.spec.ts` 实际展开为 3 个文件：`tests/channel/diagnostic-capture.spec.ts`、`tests/channel/diagnostic-carrier.spec.ts`、`tests/channel/diagnostic-store.spec.ts`。使用显式文件清单执行原探针意图：

```bash
./node_modules/.bin/vitest run tests/channel/diagnostic-capture.spec.ts tests/channel/diagnostic-carrier.spec.ts tests/channel/diagnostic-store.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx
```

| 项 | 实测 |
| --- | --- |
| 退出码 | **0**（`PROBE_EXIT:0`） |
| Test Files | **5 passed (5)** |
| Tests | **161 passed (161)** |
| Duration | 2.43s（transform 1.00s, setup 4ms, import 1.39s, tests 2.14s, environment 515ms） |
| 失败摘要 | 无失败；未修改任何测试 |

补充探针（同样改动前）：

```bash
./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts
```

| 项 | 实测 |
| --- | --- |
| 退出码 | **0**（`SUPP_EXIT:0`） |
| Test Files | **1 passed (1)** |
| Tests | **32 passed (32)** |
| Duration | 346ms（transform 59ms, setup 0ms, import 82ms, tests 193ms, environment 0ms） |
| 失败摘要 | 无失败 |

原始探针日志暂存：`/tmp/wp1-probe.log`、`/tmp/wp1-supp-probe.log`（临时，不作为持久证据）。

## 7. 冲突/边界披露：父检出 Vitest 缓存副作用

- 运行 Vitest 时，Vite/Vitest 通过符号链接把测试结果缓存写到了父检出 `node_modules/.vite/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709/results.json`：
  - 运行前：大小 23967 字节，mtime `1797432084`（Dec 16），SHA-256 `51aa0ee3b8f4d2e3864fc140935c5aaac408b9bf229abedcbd7adc6d1fb54ec3`。
  - 两次探针后：大小 23987 字节，mtime `1797521041`（Dec 17 23:24:01），SHA-256 `1182174122a1ca49a457d9d976e68ace2c36ed564256d0d97e9bdd0e644d79ba`。
- 除该既有 Vitest 缓存文件外，父检出 `node_modules/.vite-temp`、`node_modules/.cache`（含 jiti 与 replay-guard）在测试前后文件哈希/mtime 清单无差异；父检出 `git status --porcelain` 为空、HEAD 未变、`lib/` 哈希未变、受跟踪文件零修改。
- 这是共享 `node_modules` 符号链接下运行 Vitest 产生的缓存文件更新，不是源码/配置/安装/产物改动；后续若需避免触碰父检出缓存，需要另行决定是否调整探针缓存参数，本任务未擅自更改指定探针命令。

## 8. 结论

- 依赖解析方案可行：worktree 仅新增被忽略的 `node_modules` 符号链接，即可执行本地 vitest/tsc/tsdown；lockfile 与父检出完全匹配，未执行安装。
- worktree 已通过 `pnpm run build` 生成自身 `lib/`（包含指定 3 个入口）；`git status --porcelain` 不出现 `node_modules` 或 `lib`。
- WP1 改动前基线全绿：5 个文件 161 项测试 exit 0；补充 `diagnostics.spec.ts` 1 个文件 32 项 exit 0。唯一需知的副作用是父检出 `node_modules/.vite/vitest/.../results.json` 缓存被更新。

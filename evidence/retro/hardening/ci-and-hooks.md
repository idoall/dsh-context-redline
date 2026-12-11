# CI 闸机补线 / pre-push 钩子 / 构建新鲜度脚本（impl-hardening-b）

日期：2026-12-11 · 工作目录：`.agents/worktrees/dsh-f0b486b0-dd91`（dsh-f0b486b0-dd91）· 分支：dsh-f0b486b0-dd91 @ 6e08ce9

**一句话结论：** 复盘里「闸机没接线」的三项都接上了线 —— CI 多了 `bash scripts/verify-carryin.sh` 与 `pnpm pack --dry-run` 两步（并写进 `check-workflows.mjs` 的必备清单，删掉任一步会红）；`.githooks/pre-push` 只跑 typecheck + check-docs，无 pnpm 时 exit 0，真跑 1.14s；`scripts/check-lib-stale.mjs` 的三种状态（新鲜 / 落后 / 未构建）都用真实文件状态实测过。

**与任务书的一处偏差（实测推翻了现状描述）：** 任务书说六项「从不在 CI 跑」，但 `demo/check-static`、`demo/check-runtime`、`check-release-ready` 三项**早就在** `ci.yml:49-52` 里（本 worktree 6e08ce9 实测）。所以本轮真正补的是剩下两项（carryin、pack），第三项 `release-check` 按下面的理由**故意不加**。六项里 CI 覆盖 = 5/6。

---

## 0. 边界（做了什么、没做什么）

| 项目 | 结果 |
| --- | --- |
| 改 `AGENTS.md` | **没有**。它在我开工时就是 `M`（另一代理在改），我只读不写。 |
| 改 `docs/28` | 没有。 |
| commit / push / tag | 没有。 |
| build / 全量 verify | 没有。`lib/` 的 mtime 与内容均未被我的测试改动（S2/S3 用 touch / mv 构造，结束后逐个还原，见 §3.2）。 |
| 装依赖 | 没有。 |
| 设置 `git config core.hooksPath` | **没有**。该写操作会落到共享的 `.git/config`（影响其他 worktree/代理），启用是用户一行命令的事，见 §2.4。 |

---

## 1. W1：CI 补闸机

### 1.1 现状指认（不是凭记忆，逐条看了文件）

`AGENTS.md`「Required verification」列的 11 条 → `ci.yml` 落点：

| # | AGENTS.md 里的命令 | 改动前 CI 里 | 位置 |
| --- | --- | --- | --- |
| 1 | `pnpm install` | 有 | `ci.yml:34` |
| 2 | `pnpm verify` | 有（拆成 8 个独立步骤，`verify` 的每一步都在） | `ci.yml:36-44` |
| 3 | `./node_modules/.bin/vitest run` | **故意没有**：由 `test` + `test:non-gate` 覆盖 7 个 project，各跑一次 | `ci.yml:44,48` |
| 4 | `node scripts/check-workflows.mjs` | 有 | `ci.yml:42` |
| 5 | `node scripts/check-package.mjs` | 有 | `ci.yml:49` |
| 6 | `node demo/check-static.mjs` | **有**（任务书说没有） | `ci.yml:50` |
| 7 | `node demo/check-runtime.mjs` | **有**（任务书说没有） | `ci.yml:51` |
| 8 | `node scripts/check-release-ready.mjs` | **有**（任务书说没有） | `ci.yml:52` |
| 9 | `node scripts/release-check.mjs` | 无（**本轮决定不加**，理由 §1.5） | — |
| 10 | `pnpm pack --dry-run` | 无 → **本轮加上** | `ci.yml:58` |
| 11 | `bash scripts/verify-carryin.sh` | 无 → **本轮加上** | `ci.yml:55` |

第 3 条另有硬约束：`scripts/check-workflows.mjs:50-52` 明确禁止在两条 lane 之后再跑全量 `vitest run`（那会把最重的真实 git 测试跑第二遍）。所以 AGENTS.md 的第 3 条在 CI 里由互补的两条 lane 满足，本轮不动。

### 1.2 六项落地表

| 任务书的六项 | 改动前 | 本轮之后 | 依据 |
| --- | --- | --- | --- |
| `demo/check-static` | 已在 CI | 已在 CI | `ci.yml:50` |
| `demo/check-runtime` | 已在 CI | 已在 CI | `ci.yml:51` |
| `check-release-ready` | 已在 CI | 已在 CI | `ci.yml:52` |
| `release-check` | 不在 | **仍不加**（§1.5，全量重跑，不能当闸机） | — |
| `pack --dry-run` | 不在 | **加了** `pnpm pack --dry-run` | `ci.yml:58` |
| `verify-carryin` | 不在 | **加了** `bash scripts/verify-carryin.sh` | `ci.yml:55` |

### 1.3 改动

`.github/workflows/ci.yml`（只在末尾追加，既有 15 步的顺序与名字一个没动）：

```yaml
      - run: node scripts/check-release-ready.mjs
+      # carryIn 八方向预检：脚本自带临时真实 git 仓夹具、跑 lib/ 产物（<1s）。
+      # 以前它只在本地跑，CI 从没接过线——「预检全绿、发车才炸」就是这样漏出去的。
+      - run: bash scripts/verify-carryin.sh
+      # 文档里的发布命令本身：pnpm 打包路径（prepack 会再跑一次 tsdown）。
+      # npm 打包路径与精确白名单已由 scripts/check-package.mjs 覆盖，这里补的是 pnpm 这一半。
+      - run: pnpm pack --dry-run
```

`scripts/check-workflows.mjs:43-47`：把两步写进 `ciRequired`，让它自己也成为闸机（否则以后有人删掉这两步，`check-workflows` 依旧全绿 —— 正是这次复盘要修的「闸机没接线」）。

### 1.4 判定表实测

| 行 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- |
| C1 | 六项（或可行子集）在 ci.yml 各占一步 | 5/6 在 CI（3 项原本就在 + 2 项本轮加）；`release-check` 有理由地排除 | ✅ |
| C2 | `node scripts/check-workflows.mjs` exit 0 | exit 0 | ✅ |
| C3 | 不改既有步骤顺序与名称 | `git diff` 只有末尾 6 行新增，无删除/移动 | ✅ |

```text
$ node scripts/check-workflows.mjs
✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)
WORKFLOWS_EXIT=0
```

### 1.5 为什么 `node scripts/release-check.mjs` 不进 CI

它是**本地一键自检**：`scripts/release-check.mjs:31-46` 的 `REQUIRED_GATES` 与 `:54-77` 的 `planSteps` 把 tsc、oxlint、tsdown、package contract、`pnpm run test`、`pnpm run test:non-gate`、css、i18n、两份 demo、release-ready **全部再跑一遍**。放进 CI 等于整套门禁（含最重的两条测试 lane 与构建）在同一个 job 里跑第二遍：CI 时长与 flake 面翻倍，却只多证明「每一步的判定行文案还在」。

它独有的价值（**同时看退出码和判定行**，防止「exit 0 但输出里有 error」）应该靠 CI 里已有的独立步骤 + `docs/27` 的规则表来守；真要把它接进 CI，代价与收益要由 lead 决定，本轮按任务书「不可行/不值得就不要硬加」处理。它仍然在 AGENTS.md 要求的本地清单里，我没有弱化它。

### 1.6 变异证据（证明新接线真的会被守住）

在临时副本里删掉任一步，`check-workflows.mjs` 立刻点名报红 ——

```text
--- baseline copy ---
✅ workflow security contract passed (...)   EXIT=0
--- mutation 1: delete the carryin step ---
❌ workflow security contract found 1 problem(s):
  · CI is missing: bash scripts/verify-carryin.sh   EXIT=1
--- mutation 2: delete the pnpm pack step ---
❌ workflow security contract found 1 problem(s):
  · CI is missing: pnpm pack --dry-run   EXIT=1
```

---

## 2. W2：`.githooks/pre-push`

### 2.1 文件

- `.githooks/pre-push`（34 行，`chmod 755`，`#!/usr/bin/env bash`）：`cd` 到仓库根 → 找 `pnpm` → 跑 `pnpm run typecheck` → 跑 `node scripts/check-docs.mjs` → 全过才 exit 0。
- `.githooks/README.md`：启用一句话 + 关掉一句话 + 明说「不替代 CI」+ 无 pnpm 时放行的理由。

设计取舍：钩子里只放**秒级**的两项。慢的东西一旦进钩子，开发者就会用 `--no-verify` 绕过，等于没有 —— 而 lint/build/测试/发布门禁本来就是 CI 的活。

### 2.2 判定表实测

| 行 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- |
| H1 | 可执行 + shebang | `-rwxr-xr-x`，首行 `#!/usr/bin/env bash` | ✅ |
| H2 | 无 pnpm 时 exit 0 | `PATH=/usr/bin:/bin bash .githooks/pre-push` → exit 0 | ✅ |
| H3 | 有 pnpm 且 typecheck 失败 → 非 0 | 临时夹具（真实 `pnpm run typecheck` + 一个真类型错误）→ exit 1；修好后 → exit 0 | ✅ |

**H2（模拟无 pnpm）：**

```text
$ PATH=/usr/bin:/bin bash .githooks/pre-push
pre-push: 未找到 pnpm，跳过本地快检（CI 仍会跑全部门禁）
EXIT=0
```

**H3（真实 pnpm + 真实 tsc 失败；夹具在 `/tmp`，`node_modules` 软链到本仓库，不是 mock）：**

```text
fixture: /tmp/hook-fixture.8ahrnA
$ bash .githooks/pre-push
pre-push: pnpm run typecheck
> pre-push-fixture@ typecheck /private/tmp/hook-fixture.8ahrnA
> tsc --noEmit
broken.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.
 ELIFECYCLE  Command failed with exit code 1.
EXIT=1
stderr: pre-push: ❌ typecheck 未通过，推送已拦下（修复后重试；单次跳过：git push --no-verify）

--- 改掉类型错误、并放一个 stub check-docs 后重跑 ---
pre-push: pnpm run typecheck        # 通过
pre-push: node scripts/check-docs.mjs
docs ok
pre-push: ✅ 本地快检通过（这不是 CI：构建、测试与发布门禁仍由 CI 负责）
EXIT=0
```

### 2.3 本机真跑一次（耗时）

```text
$ time bash .githooks/pre-push
pre-push: pnpm run typecheck
> tsc --noEmit
pre-push: node scripts/check-docs.mjs
✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）
pre-push: ✅ 本地快检通过（...）
EXIT=0
real 0m1.143s / user 0m3.203s / sys 0m0.339s
```

拆分：`pnpm run typecheck` 0.99s，`check-docs` 0.03s，其余是进程启动开销。另外用 git 的真实调用形状（`printf <refs> | bash .githooks/pre-push origin <url>`）跑过一次，exit 0，不读 stdin 也不会阻塞。

### 2.4 启用方式（写进 `.githooks/README.md`，我没有替你执行）

```bash
git config core.hooksPath .githooks
```

只写当前 clone 的 `.git/config`；未启用时钩子完全不生效（Git 默认不读这个目录），CI 不受影响。

---

## 3. W3：`scripts/check-lib-stale.mjs`

### 3.1 契约

- 输入：`lib/index.js`（必需）与 `lib/client.js`（存在才算）的 mtime；`src/**` 下 `*.ts`/`*.tsx` 的最新 mtime。
- 输出**一行**：
  - 落后：`lib/ 已落后 src/（lib: <时间>，src: <时间>）→ 先跑 pnpm run build 再重启`
  - 新鲜：`lib/ 比 src 新（<时间>）→ 可以重启`
  - 未构建：`lib/ 未构建（缺 lib/index.js）→ 先跑 pnpm run build`
- 退出码：默认恒 0（只提示）；`--strict` 时落后/未构建 exit 1。
- 只读：不写文件、不启动子进程、不读内容（只看 mtime）。时间用本机时区的 `YYYY-MM-DD HH:mm:ss`，不依赖 locale。
- 判定取**最旧**的那个产物入口：`lib/index.js` 与 `lib/client.js` 任一落后 src 都算落后（整包构建时刻）。
- 接线：`package.json:57` → `"check:lib-stale": "node scripts/check-lib-stale.mjs"`（`pnpm run check:lib-stale` 已实测可用）。

### 3.2 三种状态的实测（真实文件状态，没有 mock mtime）

**S1 全新鲜（当前仓库的自然状态）**

```text
$ node scripts/check-lib-stale.mjs
lib/ 比 src 新（2026-12-11 14:03:49）→ 可以重启
EXIT=0
$ node scripts/check-lib-stale.mjs --strict     # 同样 exit 0
```
（依据：`lib/index.js` 14:03:50、`lib/client.js` 14:03:49，`src/` 最新 `src/host/handoff-skill.ts` 14:03:18。）

**S2 落后（`touch src/shared/types.ts`，跑完把 mtime 原样还回去）**

```text
src file: src/shared/types.ts  mtime before: 1796897010 (2026-12-10 18:03:30)
[touched] mtime now: 1796974492 (2026-12-11 15:34:52)
$ node scripts/check-lib-stale.mjs
lib/ 已落后 src/（lib: 2026-12-11 14:03:49，src: 2026-12-11 15:34:52）→ 先跑 pnpm run build 再重启
EXIT=0
$ node scripts/check-lib-stale.mjs --strict
(同一行)  EXIT=1
restored: 1796897010 (2026-12-10 18:03:30)  same=yes
$ node scripts/check-lib-stale.mjs      # 还原后回到新鲜
lib/ 比 src 新（2026-12-11 14:03:49）→ 可以重启   EXIT=0
```

**S3 未构建（把 `lib/` 整体挪开再挪回，带 EXIT trap 保护）**

```text
$ mv lib lib.off && node scripts/check-lib-stale.mjs
lib/ 未构建（缺 lib/index.js）→ 先跑 pnpm run build
EXIT=0
$ node scripts/check-lib-stale.mjs --strict
lib/ 未构建（缺 lib/index.js）→ 先跑 pnpm run build
EXIT=1
$ mv lib.off lib && node scripts/check-lib-stale.mjs
lib/ 比 src 新（2026-12-11 14:03:49）→ 可以重启   EXIT=0
```

跑完后 `lib/` 内容与顺序完好，`src/shared/types.ts` 的 mtime 与测试前逐秒一致 —— 证据在上面 S2 的 `same=yes` 行。

### 3.3 判定表

| 行 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- |
| S1 | 新鲜 → 提示可重启、exit 0 | 见上，exit 0；`--strict` 也 0 | ✅ |
| S2 | touch src → 提示落后；`--strict` exit 1 | 见上，默认 0 / strict 1 | ✅ |
| S3 | `lib/` 缺失 → 提示未构建 | 见上；`--strict` 为 1（契约里「缺失则 exit 1」） | ✅ |

---

## 4. 收口验证（本轮全部实跑）

```text
$ node scripts/check-workflows.mjs
✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)   EXIT=0
$ node scripts/check-package.mjs
✅ npm package contract passed (dsh-context-redline@0.10.0, 17 files, dry-run)                 EXIT=0
$ node scripts/check-docs.mjs
✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）                        EXIT=0

$ bash scripts/verify-carryin.sh        # 新增的 CI 步骤，先在本地确认它是绿的
✓ 9/9 全部符合判定表                    real 0m0.850s   EXIT=0

$ npm_config_ignore_scripts=true pnpm pack --dry-run   # 只验证 pnpm 打包器这一半（见 §5.1）
📦 dsh-context-redline@0.10.0  ·  Tarball Contents 17 项（= check-package 白名单）  EXIT=0
```

`verify-carryin` 在 CI（ubuntu-latest）也可用：脚本自己 `git init -b main` 造临时真实仓、自己 `git config user.*`，不需要网络、真实 remote 或任何本机私有配置；依赖只有 bash/node/git，耗时 <1s。

---

## 5. 未做 / 风险 / 交接

1. **`pnpm pack --dry-run` 的 prepack 半边没有在 CI 语境下实跑过。** 本机跑它会触发 `prepack → pnpm run build`，而任务书禁止 build，所以我用 `npm_config_ignore_scripts=true` 只验证了 pnpm 打包器 + 文件白名单那一半（17 项与 `check-package` 白名单完全一致，exit 0）。prepack 那一半在 CI 里等价于 `ci.yml:43` 已经跑绿过的 `pnpm run build`。**代价**：这一步会在 CI 里再跑一次 `tsdown`。如果 lead 认为这几十秒不值，删掉 `ci.yml:58` 与 `check-workflows.mjs:47` 两行即可，其余不受影响。
2. **`release-check` 的归属要 lead 拍板。** 我按「不硬加、写清理由」处理（§1.5）。若决定要进 CI，建议单独一个 job，而不是塞进现有 verify job（否则同一 job 里全量跑两遍）。
3. **任务书的现状描述需要更新。** 复盘说六项「从不在 CI 跑」，实测三项早就在。若复盘/评审文档里也这么写，那处事实要改 —— 我没改任何评审文档（不在我的范围，且 `docs/28` 明确禁改）。
4. **`AGENTS.md` 已被另一代理改动**（工作区里 `M AGENTS.md`）。我开工时它已经引用了 `node scripts/check-lib-stale.mjs`（名字与本脚本一致）；我没有写入它，也没有与之冲突。
5. **`core.hooksPath` 没有替你设置** —— 它会写共享的 `.git/config`，影响所有 worktree；启用是用户/lead 一行命令的事（`.githooks/README.md` 里写了）。
6. **钩子不拦 tag push、不跑 lint/build/测试**：这是刻意的（§2.1），避免开发者用 `--no-verify` 绕过。CI 才是闸机。

## 6. 本轮文件清单

| 文件 | 变更 |
| --- | --- |
| `.github/workflows/ci.yml` | +6 行（两步 + 注释），只在末尾追加 |
| `scripts/check-workflows.mjs` | +5 行：两步进 `ciRequired`，并注明 `release-check` 为何不进 CI |
| `.githooks/pre-push` | 新增，34 行，755 |
| `.githooks/README.md` | 新增：启用/关闭、不替代 CI、无 pnpm 时放行 |
| `scripts/check-lib-stale.mjs` | 新增，80 行（只读，默认 exit 0，`--strict` exit 1） |
| `package.json` | +1 行：`check:lib-stale` |
| `evidence/retro/hardening/ci-and-hooks.md` | 本报告 |

# fix-round2：环境硬化的 P1×1 / P2×1 / P3×6 逐条修复

日期：2026-12-11 · 工作目录：`.agents/worktrees/dsh-f0b486b0-dd91`（HEAD 6e08ce9，改动未提交）
评审原文：`evidence/retro/review/review-hardening.md`（P0=0 P1=1 P2=1 P3=6）

只动的文件：`scripts/check-lib-stale.mjs`、`scripts/check-workflows.mjs`、`.github/workflows/ci.yml`、`AGENTS.md`、`.githooks/`（整目录删除）。
禁则遵守：没有 commit / push / tag，没有装依赖，没有跑 `pnpm verify` 或全量 vitest，没有 build，没有重启 `dsh web`。`package.json` 里那一行 `check:lib-stale` 是上一轮已有改动，本次没碰它。

**一句话结论：** 六条全部按评审修完，四条收口脚本 exit 0；F1/F2/F3 共用真实 mtime 的临时夹具实测，并用三处「故意把实现改坏」的变异证明这些断言不是装饰；全程仓库 `src/`+`lib/` 的 mtime 哈希前后一致（`same=yes`）。

## 判定表

| # | 需求 | 期望（判定口径） | 实测 | 结论 |
|---|---|---|---|---|
| F1 | 扫描集合 = 构建输入（css + `?raw` 资源） | 只 touch 一张 css → 报落后、`--strict` exit 1；改回 → 新鲜 | 真仓 `trendChart.css` touch：`--strict` exit 1 且点名该文件；还原：exit 0；夹具 14/14 | ✅ |
| F2 | 产物缺任一条即报「构建不完整」 | 只留 `lib/index.js` → 报构建不完整、`--strict` exit 1；两条都在 → 正常 | 两条入口分别缺失都报「构建不完整」exit 1；齐全 exit 0；冷启动「未构建」 | ✅ |
| F3 | `ciRequired` 整行锚定 + 自证 | 删 `pnpm run test` 行 → exit 1 点名；恢复 → 0；`test:non-gate` 不得满足 `test` | 三项全过，夹具 6/6；旧实现（子串匹配）在删行夹具上仍绿（见变异证据） | ✅ |
| F4 | pack 不再触发 prepack，契约同步 | `npm_config_ignore_scripts=true pnpm pack --dry-run` 17 项 exit 0；`ciRequired` 字符串同步 | 实跑 17 项、exit 0、`lib/` mtime 未变、无 tgz 落盘；契约对旧写法报红 | ✅ |
| F5 | 删除 `.githooks/` | 目录不存在、无运行期引用残留 | 已删；`core.hooksPath` exit 1；除证据文档外无引用 | ✅ |
| F6 | AGENTS.md 三处措辞 | ① 死退路改成 `pnpm run check:lib-stale`；② 「8 of the checks below」→「8 required gates」；③ 删不可指认的「four 现状 rows」 | 三处均改，`check-docs` exit 0 | ✅ |

## F1（P1）扫描集合 ≠ 构建输入 —— 已修

实现（`scripts/check-lib-stale.mjs`）：

- `:44` 产物入口不变；`:47` 输入类型集合为 `.ts/.tsx/.css`；
- `:49` 资源说明符正则 + `:95-105` 从 `.ts/.tsx` 的 import 推导 `?raw` / `?url` 资源（解析到仓库外或文件不存在就跳过）；
- `:107-119` 取所有输入的最新 mtime，`:122-127` 与 `lib/` 入口比较并点名最新输入。

为什么这两类必须在集合里（评审实测的行号，已在代码注释里复述）：

- `src/client/index.ts:49-67` 逐个 `import './styles/*.css'`，共 16 张，经 `tsdown.config.ts:212-235` 的 CSS 通道（`:226` 的 Tailwind 分支）编译进 `lib/client.js`；只改一张主题表也会改产物。
- 根 `icon.svg` 由 `src/client/icon.tsx:13` 的 `import sheetMarkup from '../../icon.svg?raw'` 引入，`tsdown.config.ts:287-299` 的 `dsh-svg-raw` 插件在构建期把它读成字符串内联。
- 资源名不硬编码：新增 `?raw` / `?url` 资源会被自动纳入；`src/**` 本身是 tsdown 三条 entry（`tsdown.config.ts:241/258/328`）的超集，新增 entry 不用回改脚本。

实测 1（真仓，只 touch 不改内容；还原用 `touch -t` 回原秒）：

```text
css_orig_mtime=1796897010 orig_hash=3bf1c32162391e8292c05ea115766b716bfa94133fc2746eecc4bbd9ceb20699
css_touched_mtime=1796975197
--- strict after touch ---
lib/ 已落后（lib: 2026-12-11 15:41:42，最新输入: src/client/styles/trendChart.css 2026-12-11 15:46:37）→ 先跑 pnpm run build 再重启
touched_strict_exit=1
--- non-strict after touch ---
lib/ 已落后（...）→ 先跑 pnpm run build 再重启
touched_exit=0          # 默认仍是提示器（评审认可的契约），--strict 才是闸机
css_restored_mtime=1796897010 restored_hash=3bf1c321...（内容未变）
--- strict after restore ---
lib/ 比所有构建输入新（lib: 2026-12-11 15:41:42）→ 可以重启
restored_strict_exit=0
same=yes
restored_mtime_matches=yes
git_status: （空，trendChart.css 无改动）
```

实测 2（临时夹具，真实 mtime，不碰仓库）：css 触碰 → 落后 exit 1；还原 → 新鲜；`?raw` 根 `icon.svg` 触碰 → 落后且点名 `icon.svg`；tsx 触碰 → 落后（回归）。`?raw` 资源在 `src/` 之外仍被扫到，说明推导生效而不是只扫 `src/**`。

负例（夹具）：仓库根的 `package.json`、`NOTES.md`、`stray.css` 与一条指向不存在文件的 `import dead from '../missing.svg?raw'` 都不算输入 —— 触碰它们仍判新鲜；说明没有退化成「扫整仓所有文件」或「见 `?raw` 就报错」。

## F2（P2）产物不完整被静默放过 —— 已修

实现（`scripts/check-lib-stale.mjs:110-119`）：`missing = BUILT_ENTRIES.filter(!existsSync)`；`missing.length === 2` 打「未构建（构建不完整：缺 …）」，`0 < missing.length < 2` 打「❌ 构建不完整（缺 …）→ 先跑 pnpm run build 再重启（host/client 是两次独立构建，中途失败会留下半包）」；两种都 `--strict` exit 1，非 strict 仍 exit 0（提示器契约不变）。文件头第 21-27 行同步为「产物完整性」契约。

实测（夹具；每条入口分别缺失）：

```text
PASS | only lib/index.js present -> 构建不完整 (--strict) | exit=1 | ❌ 构建不完整（缺 lib/client.js）→ 先跑 pnpm run build 再重启（...）
PASS | only lib/index.js present -> 构建不完整 (non-strict) | exit=0 | ❌ 构建不完整（缺 lib/client.js）→ ...
PASS | both entries present -> healthy | exit=0 | lib/ 比所有构建输入新（...）→ 可以重启
PASS | only lib/client.js present -> 构建不完整 (--strict) | exit=1 | ❌ 构建不完整（缺 lib/index.js）→ ...
PASS | cold start (no lib) -> 未构建, non-strict 0 | exit=0 | lib/ 未构建（构建不完整：缺 lib/index.js、lib/client.js）→ 先跑 pnpm run build
PASS | cold start (no lib) -> 未构建, --strict 1 | exit=1 | （同上）
```

夹具目录在 `/tmp/hardening-fix2/**`，跑前/跑后用 `find src lib -type f -exec stat -f '%m %N'` 的排序哈希比对：`same=yes`。

## F3（P3）ciRequired 子串漏洞 —— 已修

实现（`scripts/check-workflows.mjs:14-30`、`:68-71`）：

- `:15` `escapeForRegExp` 转义命令里的正则元字符；
- `:21-22` `runStepPattern(command)` = `^\s*-\s*run:\s*<命令>\s*$`（`m` 标志，整行锚定）；
- `:28-30` 自证：`runStepPattern('pnpm run test')` 不得命中一行 `- run: pnpm run test:non-gate`，命中即 `problems.push('ciRequired matcher is broken: ...')`；
- `:70` 断言循环改用 `runStepPattern`。

实测（临时夹具里各放一份 ci.yml / release.yml / 脚本副本，仓库文件不动）：

```text
PASS | baseline (unmutated copies) | exit=0 | ✅ workflow security contract passed (SHA pins, full CI, ...)
PASS | test lane deleted -> red and names it | exit=1 | ❌ workflow security contract found 1 problem(s): / · CI is missing: pnpm run test
PASS | mutant: substring matcher (self-test present) -> self-test turns red | exit=1 | · ciRequired matcher is broken: "pnpm run test" matched a "pnpm run test:non-gate" line
EXPECTED-FALSE-GREEN | pre-fix mutant (substring, no self-test) on deleted test lane: exit=0 | ✅ ... passed
PASS | F4 env-prefixed pack lane deleted -> red and names it | exit=1 | · CI is missing: npm_config_ignore_scripts=true pnpm pack --dry-run
PASS | F4 old unprefixed pack lane -> red (contract is synced) | exit=1 | （同上）
SUMMARY 6/6 expectations met
```

「恢复」方向由 baseline 用例覆盖：未变异的副本（含本仓 `ci.yml:44` 的 `- run: pnpm run test`）exit 0，本仓实跑同样 exit 0（见收口）。

## F4（P3）pack 步骤不再触发 prepack —— 已修

`.github/workflows/ci.yml:56-60`：

```yaml
      # 文档里的发布命令本身：pnpm 打包路径。
      # npm 打包路径与精确白名单已由 scripts/check-package.mjs 覆盖，这里补的是 pnpm 这一半。
      # prepack 已由本 job 前面那次 build（上面的 pnpm run build）覆盖，同一条 tsdown 没有理由
      # 跑第二遍；这里显式关掉生命周期脚本，只验证 pnpm 打包器本身（17 项、exit 0）。
      - run: npm_config_ignore_scripts=true pnpm pack --dry-run
```

`scripts/check-workflows.mjs:67` 的 `ciRequired` 同步为同一字符串（连 `=` 一起整行锚定）。

实测（本仓，实跑）：

```text
pack_exit=0
📦  dsh-context-redline@0.10.0
Tarball Contents
CHANGELOG.md / cordis.patch.yml / icon.svg / lib/cli/guard-card-lint.js / lib/client.js /
lib/client.js.map / lib/index.d.ts / lib/index.js / LICENSE / LICENSE-Apache-2.0 /
locale/en.json / locale/zh.json / NOTICE / package.json / README.md / README.zh.md / UPSTREAM.md
（17 项，与 check-package.mjs 的白名单一致）
lib_untouched=yes        # lib/ 的 mtime 哈希没变 ⇒ prepack 的 tsdown 没有跑
worktree_untouched=yes
no_tarball_written=yes
```

## F5（P3）删除 `.githooks/` —— 已删

- 删除前核实：`git config --get core.hooksPath` → exit 1（本 clone 从未启用）；`.githooks/` 是未跟踪文件（`?? .githooks/`），删除不产生版本库改动。
- 删除后全仓（排除 `node_modules/.git/.agents`）只剩 `tests/channel/goal-supervisor-subagent.spec.ts:290` 的一处 `git -c core.hooksPath=/dev/null` 字符串，那是督导测试自己的参数，与本钩子无关；`evidence/retro/hardening/*.md` 里的描述是历史证据，不是运行期指令，未改（不在本次改动文件范围内）。
- 理由（采纳评审）：它从未在本 clone 生效、dev 领先 origin/dev 162 个提交且不 push，所以永远不会触发；它跑的两条命令（typecheck / check-docs）在 CI（`ci.yml:36`、`:38`）与 `pnpm verify` 里都在。
- 恢复方式：要恢复就重新生成 10 行 shim —— 新建 `.githooks/pre-push`（`cd` 到仓库根 → 无 `pnpm` 时 exit 0 → `pnpm run typecheck` → `node scripts/check-docs.mjs`，全过 exit 0）并 `git config core.hooksPath .githooks`。

## F6（P3）AGENTS.md 三处措辞 —— 已改

1. `AGENTS.md:118`：删掉死退路，改成唯一入口：

```text
- 旧：run `node scripts/check-lib-stale.mjs` before restarting `dsh web` (if that script does not exist, confirm `lib/` is newer than `src/**` instead); stale → ...
+ 新：run `pnpm run check:lib-stale` before restarting `dsh web` (one entry, defined in `package.json`; it compares `lib/` against every build input — stylesheets and `?raw` assets such as the root `icon.svg` included — and reports an incomplete build when `lib/index.js` or `lib/client.js` is missing); stale or incomplete → `pnpm run build` first, and the restart itself stays with the user.
```

   括号里那句「照字面比目录 mtime」的退路已删除（`lib/` 目录 mtime 与产物新鲜度无关，照做会判反）。

2. `AGENTS.md:90`：`That covers 8 of the checks below` → `That covers 8 required gates`，并补一句它不覆盖下面其余命令的指向（下面清单仍是唯一枚举，没有新增第三份）。
3. `AGENTS.md:60`：删掉不可指认的论据半句 `; this review had four 现状 rows overturned by measurement.`，规则本体保留（全仓没有任何报告记录那四行，指不到落点）。

## 收口（本仓实跑，全部 exit 0）

```text
$ node scripts/check-workflows.mjs
✅ workflow security contract passed (SHA pins, full CI, OIDC, checksum, SBOM, concurrency)
EXIT=0
$ node scripts/check-package.mjs
✅ npm package contract passed (dsh-context-redline@0.10.0, 17 files, dry-run)
EXIT=0
$ node scripts/check-docs.mjs
✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）
EXIT=0
$ node scripts/check-lib-stale.mjs
lib/ 比所有构建输入新（lib: 2026-12-11 15:41:42）→ 可以重启
EXIT=0
$ node scripts/check-lib-stale.mjs --strict
lib/ 比所有构建输入新（lib: 2026-12-11 15:41:42）→ 可以重启
EXIT=0（strict）
$ pnpm run check:lib-stale
（同上）exit=0
```

耗时：`node scripts/check-lib-stale.mjs` real 0.02s（多读了几百个 .ts/.tsx 的 import 说明符）。

## 变异证据（每条断言都被「改坏实现」证明过）

| 变异 | 做法 | 期望 | 实测 |
|---|---|---|---|
| M1 | 把 `SOURCE_EXTENSIONS` 里的 `.css` 删掉 | css 夹具必须翻绿（说明 F1 的 css 用例真的在守） | `EXPECTED-FALSE-GREEN exit=0`：mutant 对 css 触碰判「可以重启」 |
| M2 | 把 `missing` 判据改回旧语义（`missing=[]` + 用 `filter(existsSync)` 算 builtAt） | 半包夹具必须翻绿 | `EXPECTED-FALSE-GREEN exit=0`：mutant 对缺 `client.js` 判「可以重启」 |
| M3a | 把 `runStepPattern` 换成子串匹配，保留自证 | 自证必须转红 | exit=1：`ciRequired matcher is broken: "pnpm run test" matched a "pnpm run test:non-gate" line` |
| M3b | 子串匹配 + 删掉自证（= 修复前实现） | 删掉 test lane 的夹具必须仍绿 | `EXPECTED-FALSE-GREEN exit=0`（复现评审指出的漏洞） |
| M4a | 删掉 `ci.yml` 的 env 前缀 pack 行 | 必须红并点名 | exit=1：`CI is missing: npm_config_ignore_scripts=true pnpm pack --dry-run` |
| M4b | 把 pack 行改回旧的 `pnpm pack --dry-run` | 必须红（契约与 CI 同步） | exit=1：点名 env 前缀版本缺失 |

## 未纳入 / 残余风险（本轮明确没做，留档）

1. **`lib/cli/guard-card-lint.js` 不在产物判据内。** 它其实是 tsdown 第三条配置（`tsdown.config.ts:327-336`，`clean: false`）。评审 P2 点名的是 host/client 两半，且判定口径写明「两条都在 → 正常」，把第三条加进 `BUILT_ENTRIES` 会让只含两条入口的夹具被判「构建不完整」，与本轮判定冲突；缺口留在：如果 host/client 都写完而 cli 构建失败，检查仍判「可以重启」。建议下一轮单独评估（加第三条时要同步改判定夹具）。
2. **`ciRequired` 仍是手写清单（评审修法 (c) 未做）。** 现在修掉的是「删了还绿」与「子串误命中」；「CI 新增一步但忘了登记」方向仍是单向断言（绿）。派生自 `package.json` 的 verify 清单属于结构性改动，不在本轮范围。
3. **`tsdown.config.ts` / `package.json` 未计入输入。** 二者确实影响产物（entry、define 的版本号），但 `package.json` 的 mtime 会随依赖编辑变动（本 worktree 里它现在就比 `lib/` 新），加进来会让提示器常态报落后、训练人忽略它；`tsdown.config.ts` 的编辑属于明确的构建动作。二者保持排除，评审 P1 的最小修法也只到 `src/**` + `icon.svg`。
4. **`?raw` 推导是说明符级正则**：只认字面量相对路径（当前全仓只有 `src/client/icon.tsx:13` 这一处），不处理动态拼接的说明符。
5. **整行锚定的代价**：`- run:` 行若带行尾注释会判红（fail-closed，不会假绿）；当前 ci.yml 的 run 行都没有注释。
6. `package.json` 的 `M`（`check:lib-stale`）与 `evidence/retro/hardening/*.md` 里的 `.githooks` 描述属于上一轮/历史材料，按「只动这些文件」的要求没有修改。

## 文件清单（本次改动）

| 文件 | 改动 |
|---|---|
| `scripts/check-lib-stale.mjs` | 重写输入集合（`.css` + 推导 `?raw`/`?url` 资源）、产物完整性判据与消息、文件头契约。 |
| `scripts/check-workflows.mjs` | 整行锚定匹配 + 转义 + 自证；`ciRequired` 的 pack 字符串改为 env 前缀形态。 |
| `.github/workflows/ci.yml` | pack 步骤改为 `npm_config_ignore_scripts=true pnpm pack --dry-run`，注释说明 prepack 已被本 job 的 build 覆盖。 |
| `AGENTS.md` | `:60` 删不可指认论据；`:90` 改「8 required gates」；`:118` 改 `pnpm run check:lib-stale`。 |
| `.githooks/`（删除） | `pre-push` + `README.md` 整目录删除（未跟踪文件，不进版本库）。 |

`git status --short`（改动后）：

```text
 M .github/workflows/ci.yml
 M AGENTS.md
 M package.json            # 上一轮已有，未碰
 M scripts/check-workflows.mjs
?? evidence/retro/hardening/
?? evidence/retro/review/review-hardening.md
?? scripts/check-lib-stale.mjs
```

## 复现命令

```bash
# 四条收口
node scripts/check-workflows.mjs && node scripts/check-package.mjs && node scripts/check-docs.mjs && node scripts/check-lib-stale.mjs

# F1 真仓判定（只 touch，跑完还原；用 touch -t 回原秒）
CSS=src/client/styles/trendChart.css; ORIG=$(stat -f '%m' $CSS)
touch $CSS; node scripts/check-lib-stale.mjs --strict; echo "expect 1: $?"
touch -t "$(date -r $ORIG '+%Y%m%d%H%M.%S')" $CSS; node scripts/check-lib-stale.mjs --strict; echo "expect 0: $?"

# 夹具（F1/F2 + F3/F4 变异）
node /tmp/hardening-fix2/run-fixtures.mjs
node /tmp/hardening-fix2/run-workflows.mjs
node /tmp/hardening-fix2/run-negative.mjs
```
## 附录：夹具与变异的最小复现（会话内脚本在 `/tmp/hardening-fix2/*.mjs`，按文件范围要求没有进仓库）

夹具 = 一个临时目录：`scripts/check-lib-stale.mjs`（现文件副本）+ `src/host/index.ts` + `src/client/index.ts`（`import './styles/theme.css'`）+ `src/client/icon.tsx`（`import x from '../../icon.svg?raw'`）+ `icon.svg` + `lib/index.js` + `lib/client.js`；全部 mtime 显式设为 `utimesSync` 的确定值（源码 = 构建前 10 分钟，产物 = 构建时刻），再用 `utimesSync(now)` 单点触碰被测文件。

```js
// 核心形状（Node 22+，只依赖 fs）
import { mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const NOW = Date.now(), BUILD = NOW - 3_600_000, SRC = BUILD - 600_000
// 写文件 → 对每个文件 utimesSync(path, t/1000, t/1000)；sources 用 SRC，lib/* 用 BUILD
// 然后：utimesSync(join(root, 'src/client/styles/theme.css'), NOW/1000, NOW/1000)
// 跑：execFileSync(process.execPath, [join(root,'scripts/check-lib-stale.mjs'), '--strict'])
// 捕获 status=1 与输出包含「已落后」，再还原该文件 mtime 到 SRC，捕获 status=0。
```

变异（M1/M2/M3a/M3b/M4a/M4b）都是对脚本副本做字符串替换后再跑同一夹具：

```text
M1: replace("new Set(['.ts', '.tsx', '.css'])", "new Set(['.ts', '.tsx'])")                      → css 夹具翻绿
M2: replace('const missing = BUILT_ENTRIES.filter(...)', 'const missing = []')
    且 builtAt 改回 filter(existsSync) 语义                                                        → 半包夹具翻绿
M3a: runStepPattern 换成 text.includes('- run: ' + command)，保留自证                              → 自证红
M3b: M3a 再删掉自证块（= 修复前实现）                                                                → 删 test lane 仍绿
M4a: 删副本 ci.yml 的 env-prefix pack 行                                                            → 契约红并点名
M4b: 把该行改回 'pnpm pack --dry-run'                                                               → 契约红并点名 env 版本缺失
```

---

## 追加：F4 于 15:51 被回退（本文件上面的 F4 行已过时）

上面的 F4 判定表写的是 `npm_config_ignore_scripts=true pnpm pack --dry-run`。**工作树里已经不是这个形态了。**

| 时间 | 事件 |
| --- | --- |
| 15:48 | 本文件落笔时，ci.yml / check-workflows 里是带 `npm_config_ignore_scripts=true` 前缀的形态 |
| 15:51 | 用户裁定：多出来的那次 build 有用（它证明 prepack 真能出包），**不要为省时间跳过**；据此把两步回退成直白的 `pnpm pack --dry-run` |
| 现在 | `ci.yml` = `- run: pnpm pack --dry-run`；`check-workflows.mjs` 的 ciRequired 同步为 `'pnpm pack --dry-run'` |

因此：**验收时以代码为准，本文件的 F4 行只保留历史记录价值。**

## 追加：第二轮评审 5 条的修法（已落地）

| 编号 | 问题 | 修法 | 实测 |
| --- | --- | --- | --- |
| P2 | 本文件 F4 与代码不一致 | 本节留档 + 说明以代码为准 | — |
| P3-1 | `tsdown.config.ts` 是构建输入却没被扫描 | 加入 inputs | touch 该文件 → 报落后并点名 |
| P3-2 | CI 注释里的「0.6 秒」「一次 build」无出处且数错 | 删掉数字，只保留「这一次重建证明发布路径能出包」 | — |
| P3-3 | `runStepPattern` 只认 `- run:` → 分步写法的步骤被误判缺失（假红） | 放宽为 `^(?:\s*-\s*run:|\s+run:)` | 分步写法绿；删掉该 lane → `CI is missing: pnpm run test` 红 |
| P3-4 | 产物完整性只认 2 个入口；「未构建」判据用 missing 数量 | 加入 `lib/cli/guard-card-lint.js`；未构建改用 `lib/` 目录是否存在 | 见下 |

## 追加：产物完整性三态（实测）

| 状态 | 输出 | --strict |
| --- | --- | --- |
| `lib/` 不存在 | `lib/ 未构建（缺 …）→ 先跑 pnpm run build` | 1 |
| `lib/` 在、缺 `client.js` 或 cli 入口 | `❌ 构建不完整（缺 …）` | 1 |
| 三个入口都在且新于所有输入 | `lib/ 比所有构建输入新 → 可以重启` | 0 |

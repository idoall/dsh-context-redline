# 第 2 轮 hardening 修复评审（只读，聚焦回归）

评审：review-hardening-2 · 时间：2026-12-11 15:52:21 · 工作目录 `.agents/worktrees/dsh-f0b486b0-dd91`
对象：`fix-round2.md` 所说的 F1–F6 修复本身。上一轮已通过的 8 条不重复审。
边界：没改任何仓库源文件、没 build、没跑全量 vitest；`lib/` 与 `git status` 与评审开始时逐项一致（只有既存的 4 个 M + 3 个 ??）。

## ⚠️ 快照警告：本报告与 fix-round2.md 描述的不是同一棵树

`fix-round2.md`（mtime 15:48:47）的 F4 说 ci.yml 的 pack 步骤已改成 `npm_config_ignore_scripts=true pnpm pack --dry-run`。
实测 15:51:03 有人重写了 `.github/workflows/ci.yml` 与 `scripts/check-workflows.mjs`，**F4 被回退了**：

```text
ci.yml:59                  - run: pnpm pack --dry-run          # 无 env 前缀，prepack 会跑
check-workflows.mjs:68      'pnpm pack --dry-run'
check-workflows.mjs:66-67   // 生命周期脚本照常跑：这一条同时验证「prepack 真能出包」
```

本报告以 15:52:21 的工作树为准，并单列一条 P2 要求把两者对齐。
（同时观察到 `lib/` 于 15:49:21 被重建——这个 worktree 里还有别的 agent 在活动，评审结论带时间戳使用。）

## 问题清单

### P2

**[P2] `evidence/retro/hardening/fix-round2.md:100-127` 与工作树不一致 —— 本轮验收证据里 F4 那一行是假的**

- 证据：文档判定表 `F4 | ... | npm_config_ignore_scripts=true pnpm pack --dry-run 17 项 exit 0；ciRequired 字符串同步`，正文 `:112` 还写「`scripts/check-workflows.mjs:67` 的 `ciRequired` 同步为同一字符串（连 `=` 一起整行锚定）」。实际 `ci.yml:59` = `- run: pnpm pack --dry-run`，`check-workflows.mjs:68` = `'pnpm pack --dry-run'`。两个文件 mtime 15:51:03 晚于文档 15:48:47。
- 触发：任何人按文档「复现命令」或读判定表做验收 → 以为 CI 不再触发 prepack；实际会触发，且不是 1 次而是 2 次（见 P3-3）。验收结论不可复现 = 本轮 evidence 失效。
- 最小修法：二选一。(a) 若回退是有意的（新注释的理由成立），改 `fix-round2.md` 的 F4 行与 `:100-127` 正文为「prepack 照常跑，代价 = 2 次 build，换取发布路径真能出包的证明」；(b) 若回退是误操作，恢复 `ci.yml:59` 的 `npm_config_ignore_scripts=true ` 前缀并同步 `check-workflows.mjs:68`。

### P3

**[P3] `scripts/check-lib-stale.mjs:9-10` 与 `AGENTS.md:118` 把输入集合说成「tsdown.config.ts 的构建输入」，实现是 src/ 的扩展名白名单 —— 两个真实构建输入漏扫，`--strict` 会对它们假绿**

- 证据：实现 `:45-50`
  ```js
  const SOURCE_DIR = 'src'
  const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.css'])
  const INLINED_ASSET_IMPORT = /['"]((?:\.{1,2}\/)[^'"\n]+\?(?:raw|url))['"]/g
  ```
  而注释 `:9-10` 写「比对集合不是扩展名白名单，而是 tsdown.config.ts 的构建输入」；`AGENTS.md:118` 写「it compares `lib/` against **every build input**」。
- 实测（/tmp 夹具，真实 mtime）：`tsdown.config.ts` 与 `package.json` 的 mtime 都比 `lib/index.js`+`lib/client.js` 新 10 分钟，`--strict` 仍输出 `lib/ 比所有构建输入新（lib: …）→ 可以重启`、exit 0 —— 假绿。
  构建期真实读取（`tsdown.config.ts:12` `readFileSync(join(process.cwd(), 'package.json'))`，`pkg` 用于 `:40` `dsh.client.external`、`:47-51` 依赖键集合、`:318` banner 的 `id`；`tsdown.config.ts` 自身决定 entry/define/plugin）。
- 触发：改了 `tsdown.config.ts`（entry/define/plugin）或 `package.json` 的 `name`/依赖段，没重建就重启 → 检查说「可以重启」，正是这个脚本要消灭的那种误判。
- 最小修法：把 `tsdown.config.ts` 加进输入集合（一行，`join(ROOT, 'tsdown.config.ts')`；它极少改、改了就必然要重建，不会造成常态噪音）；两处文案同时收窄为「src/ 下编译期读入的文件 + 从 import 推导的 `?raw` 资源 + `tsdown.config.ts`」，`package.json` 的排除理由留在文档里（见 Notes-2：version 事实上不进产物）。

**[P3] `.github/workflows/ci.yml:58` 的「实测整条 build 0.6 秒」没有实测依据，且把 2 次 build 说成 1 次**

- 证据：`ci.yml:58` `# prepack 会再跑一次 tsdown，实测整条 build 0.6 秒；这一次重建正好证明发布路径本身能出包。`；`package.json:52-53` `"prepare": "pnpm run build"` / `"prepack": "pnpm run build"`。
- 实测（/tmp 探针包，`pnpm pack --dry-run`，hook 追加写日志）：`hooks=[prepack,prepare] count=2`；`npm_config_ignore_scripts=true` 时 `count=0`。`pnpm install` 单独实测 `hooks=[prepare] count=1` —— 即本 job 里 `:34` 的 install 已经跑过一次 prepare。整条 job 实际 = install(prepare) + `:43` build + pack(prepack+prepare) = **4 次 tsdown**。
- 触发：读者按注释估算 CI 成本（以为多 0.6s，实际多 2 次全量 build）；且 0.6s 这个数字来自 F4 那轮「lib mtime 未变」的测试，那次 build 根本没跑，数字无出处。
- 最小修法：删掉「实测整条 build 0.6 秒」，或补一次真实全量 build 的耗时；把「再跑一次」改为「prepack 与 prepare 各跑一次」。要真降成本，见下方 E —— `prepare`/`prepack` 是同一命令的两份拷贝，删掉 `package.json:53` 的 `prepack` 即可（`prepare` 在 pack 时同样会跑，已实测）。

**[P3] `scripts/check-workflows.mjs:21-22` 的整行锚定对合法 YAML 写法假红 —— fail-closed，但会把「步骤明明在」报成 `CI is missing`**

- 证据：
  ```js
  const runStepPattern = (command) =>
    new RegExp(`^\\s*-\\s*run:\\s*${escapeForRegExp(command)}\\s*$`, 'm')
  ```
  要求 `- run:` 必须在同一行的破折号后。
- 实测（/tmp 夹具，替换 `ci.yml` 里那一行后跑真脚本）：

  | ci.yml 变体 | 结果 |
  |---|---|
  | baseline（原样） | GREEN |
  | 删掉 test lane | RED `CI is missing: pnpm run test` |
  | `- run: pnpm run test # note` | RED（假红） |
  | `- name: tests` + 下一行 `run: pnpm run test` | RED（假红） |
  | `- env:` 在前、`run:` 在后（最常见多行写法） | RED（假红） |
  | `run:` 在前、`env:` 在后 | GREEN |
  | `- run: 'pnpm run test'` / `- run: "pnpm run test"` | RED（假红） |
  | `- run: |` + 缩进命令（block scalar） | RED（假红） |
  | 整行注释掉 `# - run: pnpm run test` | RED（正确） |
  | 更深缩进 / 行尾空格 / CRLF | GREEN / GREEN / GREEN |

  方向一栏结论：**没有任何一种写法会「删了也不红」**——8 个变体里没有假绿，锚定是真收紧。
- 触发：有人给 ci.yml 的步骤加 `name:`、把 `env:` 提到 `run:` 前、或给命令加引号 → 契约报 `CI is missing: pnpm run test`，与眼前的 yml 直接矛盾，排障成本转嫁给人。
- 最小修法：让模式同时接受独立 `run:` 行（仍然整行锚定、仍然精确命令，不会重开子串洞）：`^(?:\s*-\s*run:|\s+run:)\s*CMD\s*$`，并补一条「`- name:` + `run:` 拆开」的自证用例。

**[P3] `scripts/check-lib-stale.mjs:110-119` 「产物完整性」只认 2 个入口，而 package.json 发布 3 个产物；「未构建」用的是条目数相等而不是 `lib/` 是否存在**

- 证据：`const BUILT_ENTRIES = ['lib/index.js', 'lib/client.js']`（`:44`）vs `package.json:39` `"lib/cli/guard-card-lint.js"`（`tsdown.config.ts:327-336` 第三条配置）；`lib/cli/guard-card-lint.js` 现真实存在（108722 B）。
  ```js
  if (missing.length === BUILT_ENTRIES.length) { … 未构建 … }
  if (missing.length > 0) { … 构建不完整 … }
  ```
- 触发：host/client 都写完、cli 那次构建失败（`clean:false`，三者独立）→ 判「可以重启」，而包里少了一个被 `files` 声明发布的可执行产物；冷 clone 之外的另一种残态（`lib/` 只剩 `index.d.ts`）会被判「未构建」而不是「不完整」。CI 侧有 `check-package.mjs` 兜住（白名单会红），重启侧没有。
- 最小修法：`BUILT_ENTRIES` 加第三条；「未构建」改判 `!existsSync(join(ROOT,'lib'))`，「构建不完整」改判 `missing.length > 0`（语义正确且与条目数解耦）。代价：只写两条入口的夹具要补第三条（fix-round2.md 的 F2 夹具需同步）。

## A–F 逐条实测回答

### A. `src/**` 的 `.css` 会不会误报

**不会。今天没有一张「不被 tsdown 编译」的 css。**

```text
$ find src -name '*.css' | wc -l          → 16
$ grep -n "styles/" src/client/index.ts  → 16 行，:49-67 逐个 import，无遗漏
$ find src -type f ! -name '*.ts' ! -name '*.tsx' ! -name '*.css' | wc -l → 0（src 下没有 demo/夹具/其他后缀）
```

而且 16 张里只有 `tailwind.css` 走 Tailwind 分支（`tsdown.config.ts:226`），其余 15 张经 `dsh-css-global-inline`（`:211-235`）原样进 `lib/client.js` —— 改任何一张都必须重建，脚本报「落后」是正确信号，不是噪音。

同一条推理顺带核了 `.ts/.tsx`：163 个文件从三条 entry（`tsdown.config.ts:241/258/328`）出发全部可达，唯一不可达的是 `src/client/globals.d.ts`（ambient 声明，见 Notes-1）。**不存在「死文件被当输入」的常态噪音。**

### B. `tsdown.config.ts` 里写死、不经 import 的资源会不会漏

**没有写死的资源路径漏（`icon.svg` 是唯一外部资源，且来自 import），但有两个非资源构建输入确定漏扫。**

把脚本的输入集合原样 dump（注入一行 print，夹具用 symlink 指回真仓 src）：

```text
input count: 180            # 139 .ts + 24 .tsx + 16 .css + icon.svg
non-src inputs: ["icon.svg"]
tsdown.config.ts included: false
package.json    included: false
```

- 硬编码资源：一条也没有。`tsdown.config.ts` 只 `readFileSync(package.json)`（`:12`）与 `readFileSync(<svg>)`（`:298`），svg 走 `src/client/icon.tsx:13` 的 `?raw`，脚本已推导到。CSS 通道（`:169-236`）全部按 importer 解析，也都在 `src/**` 内。
- 真漏的两个文件：`tsdown.config.ts`、`package.json`（证据与后果见上面那条 P3：夹具实测假绿）。
- 附带实测（对判级有用）：`__DSH_CTX_VERSION__` / `__DSH_CTX_REPO__` 两个 define 在 `src/` 里 **0 处使用**（`grep -rn` 无命中），`lib/client.js` 里也搜不到 `0.10.0` —— 所以「改版本号」其实不需要重建，fix-round2.md 残余风险 3 把 package.json 整体排除，副作用比它自己写的还小；真正会变产物的是 `name`/依赖键集合/`dsh.client.external`。

### C. 「构建不完整」与「未构建」会不会互相吞掉

**不会。冷 clone 报「未构建」，半包报「构建不完整」，两条都在 `--strict` 下 exit 1。**

夹具（脚本副本 + 最少 src，真实 mtime）：

```text
EXIT0 | cold clone 无 lib（非 strict）      | lib/ 未构建（构建不完整：缺 lib/index.js、lib/client.js）→ 先跑 pnpm run build
EXIT1 | cold clone 无 lib（--strict）        | （同上）
EXIT1 | 只有 lib/index.js（--strict）        | ❌ 构建不完整（缺 lib/client.js）→ 先跑 pnpm run build 再重启（host/client 是两次独立构建，…）
EXIT1 | 只有 lib/client.js（--strict）       | ❌ 构建不完整（缺 lib/index.js）→ …
EXIT1 | lib/ 目录在但两条都缺（--strict）    | lib/ 未构建（构建不完整：缺 …）
EXIT0 | 两条都在（--strict）                 | lib/ 比所有构建输入新（lib: …）→ 可以重启
```

判定顺序 `:112` 先比总数、`:116` 再比部分，互不吞。真仓实跑 `node scripts/check-lib-stale.mjs`、`--strict`、`pnpm run check:lib-stale` 三条均 exit 0（`lib: 2026-12-11 15:49:21`）。

### D. 整行锚定会不会漏匹配

**不会假绿；会假红。** 完整矩阵见上面 P3 那张表：带行尾注释、`env:` 在 `run:` 之前、`name:` 与 `run:` 分行、引号包裹、block scalar 全部 RED（步骤在、契约说缺）；`run:` 在前 `env:` 在后、更深缩进、行尾空格、CRLF 均 GREEN；删掉 lane 必 RED 且点名命令。

另外独立验了「自证是不是装饰」：把 `runStepPattern` 改回子串匹配（保留自证块）→ **未改动的 ci.yml 上直接 RED**：

```text
GREEN | baseline, real matcher
RED   | mutant substring matcher on UNMODIFIED ci.yml | ciRequired matcher is broken: "pnpm run test" matched a "pnpm run test:non-gate" line
RED   | mutant substring matcher + test lane deleted  | （同上）
DELETED-LANE MSG: CI is missing: pnpm run test
```

自证是真守卫，不是装饰。

### E. `pnpm pack --dry-run` 到底还验证什么，删还是留

**先看当前形态（无 env 前缀）：它不是占位，删不得；但注释要改，且成本可减半。**

覆盖对比（实测 + 代码）：

| 信号 | check-package.mjs | ci.yml:59 这一条 |
|---|---|---|
| 17 项文件白名单 / 大小 > 0 / banner id / patch 身份 | ✅ `:81` `npm pack --dry-run --json --ignore-scripts` + `:10-28/:58-68` | ❌ 输出不解析，只看 exit code |
| pnpm 打包器本身能出包 | ❌ | ✅ |
| **`prepack` 真能出包（发布路径的生命周期）** | ❌（`--ignore-scripts`） | ✅ 唯一一条 |
| `prepare` 能出包 | 部分（`pnpm install` 那条在 `:34` 已经跑过 prepare，实测 hooks=[prepare]） | ✅ 又跑一次 |

判据（可以直接拿去用）：**一条 CI 步骤只有存在「它单独变红、别的步骤仍绿」的变异时才算闸机，否则是占位。** 这条变异存在：把 `package.json:53` 的 `prepack` 改成一条打错的命令（`pnpm run build:typo`）→ check-package（`--ignore-scripts`）绿、`pnpm run build` 绿、`check-workflows` 只管字符串存在性也绿，只有 `pnpm pack --dry-run` 红。所以**留**。

但两条要一起改：
1. 注释 `ci.yml:58` 说「prepack 会再跑一次」，实测是 **prepack + prepare 各一次**（同一命令的两份拷贝，`package.json:52-53`）。
2. 要降成本就去重 SSOT：删掉 `package.json:53` 的 `prepack`（`prepare` 在 pack 时同样会跑，已实测），这一步便从 2 次 build 降到 1 次；**不要**用 `npm_config_ignore_scripts=true`——那会把这个步骤唯一的独占信号（prepack 能出包）也一起关掉，退回成 check-package 的重复项，那才真成了占位。

（fix-round2.md F4 那一版正是 `ignore-scripts` 形态：按上面的判据，它确实是占位——这正是 15:51 被回退的合理动机；但文档没跟上。）

### F. `pnpm run check:lib-stale` 是否真存在、名字一致

**一致，能跑。**

```text
$ grep -n 'check:lib-stale' package.json
57:    "check:lib-stale": "node scripts/check-lib-stale.mjs",
$ pnpm run check:lib-stale
> dsh-context-redline@0.10.0 check:lib-stale …
> node scripts/check-lib-stale.mjs
lib/ 比所有构建输入新（lib: 2026-12-11 15:49:21）→ 可以重启
EXIT=0
```

`AGENTS.md:118` 引用的就是这一个入口，没有第二份拷贝（全仓 `grep -rn check:lib-stale` 只命中 `package.json:57` 与 `AGENTS.md:118`）。

## 三轴审查

### Spec（需求忠实度）

- F1 输入集合：`src/**` + import 推导资源，与评审给的最小修法一致，**不漏不多于它声称的范围**；唯一偏差是文案把它说成「构建输入全集」（P3-1）。
- F2 产物完整性：两条判定与评审口径完全对应，冷启动方向已实测（C）。
- F3 整行锚定 + 自证：与需求一致，自证是真守卫（D）。
- F4：**工作树与文档不一致**（P2）——这是本轮唯一的实质回退。
- F5 `.githooks/` 删除：目录不存在、`git config core.hooksPath` exit 1、全仓只剩 `tests/channel/goal-supervisor-subagent.spec.ts:290` 的 `git -c core.hooksPath=/dev/null`（督导测试自己的参数，与本钩子无关）。✅
- F6 AGENTS.md 三处：`:90` 的 8 与 `package.json:61` verify 的 8 条逐项对得上；`:118` 入口存在（F）；`:60` 那半句已删。✅ 但 `:118` 新引入一个「every build input」的过述（P3-1）。

### Standards（仓库规范 / 坏味道）

- 单文件 `check-lib-stale.mjs` 128 行、`check-workflows.mjs` 98 行，无重复实现；`escapeForRegExp` 与已有 `escapeSpecifier`（`tsdown.config.ts:52`）是两处同类逻辑，但一个在脚本、一个在构建配置，不构成必须合并的重复。
- **SSOT 违反（已有，被本轮 CI 步骤放大）**：`package.json:52-53` 里 `prepare` 与 `prepack` 是同一条命令的两份拷贝 → CI 每次 job 因此多跑一次全量 build（实测 4 次）。修法见 E。
- 无死代码：`?url` 分支在 `tsdown.config.ts` 里没有对应插件（只有 `*.svg?raw`，`:291-299`），属超前假设，不产生行为，见 Notes-3。

### Contract-Composition（7 类）

1. **复用前置条件**：`walkFiles` 依赖 `src/` 存在（`:70`），缺失时 exit 1 明说——已核对；`statSync` 对 walk 期间被删的文件会抛异常（无 try），但那是并发删除源的极端路径，非本轮引入。已核对无问题。
2. **失败语义**：三处判定全部 fail-closed（缺入口 exit 1 under strict；未匹配到命令 → 报 missing 而非放过；`?raw` 解析不到文件 → 跳过而不是报错，代价是一次假绿，但资源名没在构建里出现时也确实不是输入）。**没有「吞异常当成功」的分支**。
3. **幂等与残态**：脚本纯读，不写不建，重复跑结果一致（两次 `--strict` 输出相同）。CI 侧 `pnpm pack --dry-run` 不落 tgz（实测 `no tarball`，`ls` 无 tgz）。
4. **冷启动与跨会话**：冷 clone 明确「未构建」（C）；不假定 `lib/` 存在（`:110` 先 `existsSync`）。已核对。
5. **状态生命周期与并发代次**：**本 worktree 正在被并发编辑** —— `ci.yml`/`check-workflows.mjs` 在我读完后 1 分多钟被整体替换，`lib/` 也被重建（15:49:21）。脚本本身无状态，但「评审快照」与「文档快照」不同代次，这就是 P2 的根因。
6. **协议与解析边界**：`^\s*-\s*run:\s*CMD\s*$` 对 CRLF / 行尾空格 / 更深缩进都稳定（实测）；宽于它（注释、`name:` 拆分、引号、block scalar）会 fail-closed 假红（P3-2）。正则元字符经 `escapeForRegExp` 转义，`node scripts/check-docs.mjs` 里的点号已实测不误伤。
7. **验证真实性**：`check-workflows.mjs:28-30` 自证**不是装饰**（改回子串 → 未改动 yml 上直接红，实测）；`check-lib-stale` 的断言也被 fix-round2.md 的 M1/M2 变异证过（我这里复核了判定逻辑，未重跑其夹具）。唯一「只断言存在」的残留是 `ciRequired` 的单向性：CI 新增步骤而忘登记 → 仍绿（fix-round2.md 残余风险 2 已记录，不在本轮范围）。

## Notes（不进 P 级）

1. `src/client/globals.d.ts` 命中 `.ts` 扩展名进了输入集合，但 client 构建 `dts:false`（`tsdown.config.ts:264`）、host dts 也不会因它改 JS 产物 → 单独 touch 它会被判「落后」。极罕见、方向保守，不值得为此加豁免。
2. `package.json` 的排除：实测版本号与仓库 URL 两个 define 在 `src/` 里 0 处使用，所以「改版本 → 必须重建」并不成立；排除它的真实代价只在 `name` / 依赖键集合 / `dsh.client.external` 三类编辑上。fix-round2.md 残余风险 3 的结论可以留，理由建议改成这一句。
3. `?url` 在 tsdown 里没有对应插件（`tsdown.config.ts` 只处理 `*.svg?raw`），脚本的 `?url` 分支是超前假设；今天不会误报，因为不存在的说明符在构建期就是错误。
4. `@source "../"`（`src/client/styles/tailwind.css:79`）让 Tailwind 扫描 `src/client/**` 的**任意后缀**；目前该目录只有 .ts/.tsx/.css，脚本覆盖完整。若将来有人在 `src/client` 放 `.md`/`.json` 里的类名，产物会变而脚本看不见 —— 与 P3-1 同一类问题，届时应并进输入集合。
5. `ci.yml:58` 的「0.6 秒」建议直接删数：本报告没有重跑全量 build（会改动 `lib/`），所以这个数字既无出处也无法在这里复核。

## 统计

```text
P0=0  P1=0  P2=1  P3=4
```

**还剩几条：5 条**（P2×1 + P3×4）。其中只有 P2 那条会改变「本轮算不算修完」的结论，另外 4 条是本轮新增面（文案过述、注释与实测矛盾、锚定过严、第三条产物）上的收尾。

## 已核对无问题的关键不变量

1. **冷 clone ≠ 半包**：无 `lib/` → 「未构建」；缺任一入口 → 「构建不完整」；两者 `--strict` 都 exit 1、非 strict 都 exit 0。6 个状态实测。
2. **16 张 css 全部在构建闭包里**（`src/client/index.ts:49-67`），且 `src/` 下没有非 .ts/.tsx/.css 文件 —— 今天不存在「改一张不参与编译的样式就常态报落后」的噪音。
3. **163 个 src .ts/.tsx 从三条 entry 全部可达**（唯一例外是 ambient 的 `globals.d.ts`），输入集合里没有死文件。
4. **整行锚定没有假绿**：8 种写法里 0 假绿；删 lane 必红并点名；自证在子串变异下于未改动的 yml 上直接红 —— 是真守卫。
5. **`npm_config_ignore_scripts=true` 确实压掉 prepack**（探针包实测 hooks 从 `[prepack,prepare]` 变 `[]`），所以 fix-round2.md 对旧形态的测量本身没错，错的是它与现在这棵树对不上。
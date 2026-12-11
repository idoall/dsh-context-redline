# review-hardening：环境硬化改动三轴评审（只读）

日期：2026-12-11 · 工作目录：.agents/worktrees/dsh-f0b486b0-dd91（HEAD 6e08ce9，改动未提交）
范围：.github/workflows/ci.yml（+6）、scripts/check-workflows.mjs（+5）、package.json（+1 check:lib-stale）、scripts/check-lib-stale.mjs（新，80 行）、.githooks/pre-push + .githooks/README.md（新）、AGENTS.md（+14/−1）。
方法：完整 diff + 未跟踪文件全文 + 跳出 diff 读 tsdown 配置 / 发布工作流 / check-package / check-docs；两条可疑路径在 /tmp 夹具里真跑（不碰仓库文件与 mtime）。没有 build、没有装依赖、没有全量测试、没有 commit。

## Spec

### [P1] scripts/check-lib-stale.mjs:26 — 「只改 CSS」的改动被判成「构建新鲜」，重启后仍是旧样式（答 B）

- 证据（文件头说要比整个 src/，实现只白名单两个扩展名）：

```js
// scripts/check-lib-stale.mjs:3（文件头声明的契约）
 * 构建新鲜度：`lib/` 是否落后于 `src/`。
// scripts/check-lib-stale.mjs:26
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx'])
```

  而 src/ 下的真实构建输入不止 ts/tsx —— 16 张样式表被 src/client/index.ts:49-67 逐个 import './styles/*.css'（:49 = import './styles/tailwind.css'），tsdown.config.ts:226-228 用 Tailwind/LightningCSS 把它们编译进 lib/client.js（tsdown.config.ts:99 TAILWIND_ENTRY）。
- 触发与后果：只改 src/client/styles/trendChart.css → 不重建 → node scripts/check-lib-stale.mjs 打印「lib/ 比 src 新 → 可以重启」，--strict 也 exit 0。按 AGENTS.md:118 的指示（stale → pnpm run build first），读者会直接重启，浏览器拿到的还是旧 CSS —— 正好复现脚本声称要消灭的「改完重启没生效」。实测（/tmp 夹具，脚本 + 真实 mtime；仓库未被触碰）：

```text
--- S1: only css edited after build (css newer, ts older) ---
lib/ 比 src 新（2026-12-11 14:03:00）→ 可以重启
EXIT=0
--- S1-strict ---
lib/ 比 src 新（2026-12-11 14:03:00）→ 可以重启   EXIT=0
```

  同类漏网（同一失效姿势，落在 src/** 之外）：根 icon.svg 被 src/client/icon.tsx:13 以 import sheetMarkup from '../../icon.svg?raw' 在构建期内联（tsdown.config.ts:288-298），同样扫不到。
- 最小修法：把比对集合改成「构建输入集合」而不是扩展名白名单 —— src/**/*.{ts,tsx,css} 加根 icon.svg 三条 glob 就够本仓库；补一条会红的夹具（只 touch css、lib 较新 → 必须判落后）。判 P1 而不是 P2：这些 css 是既有构建输入，不是「顺便支持一下」的新需求，误判发生在正常编辑路径上。

## Standards

### [P3] .githooks/pre-push:8 — 钩子默认惰性、全仓无人核验，AGENTS.md 也没有入口（答 A）

- 证据（本 clone 未启用）：git config --get core.hooksPath → exit 1。全仓（排除 node_modules/.git/.agents）提到 .githooks / core.hooksPath / pre-push 的文件只有 5 个：

```text
./.githooks/README.md
./evidence/retro/hardening/agents-rules.md
./evidence/retro/hardening/ci-and-hooks.md
./evidence/retro/review/review-hardening.md      （本报告）
./tests/channel/goal-supervisor-subagent.spec.ts （:290 的 'git -c core.hooksPath=/dev/null tag guard/x'，与本钩子无关）
```

  它跑的两条 ci.yml:36（typecheck）、ci.yml:38（check-docs）已经在 CI 与 package.json:61 的 verify 里。
- 触发与后果：任何没跑过那一行命令的 clone/worktree（含本 worktree、含所有代理）里这个文件永远不执行，默认贡献 0；也没有任何测试或 CI 步骤跑它，所以谁把两条命令改坏、甚至删掉整个文件，都一样绿。**判断：不是「空话」**（README 明写 opt-in，这两条门禁 CI 真有），但它是「不可验证件」，与被它替换掉的「靠人记得」是同一个执行档位。不推荐自动写 .git/config：prepare 里改 hooksPath 会静默改每个协作者与每个 worktree 的共享配置；git config --worktree 只写 <gitdir>/worktrees/<id>/config.worktree，但要先开 extensions.worktreeConfig，仍是一次共享配置写。
- 最小修法（不碰 .git/config）：把两条命令收进一个可被机器核验的入口 —— package.json 加 "preflight": "pnpm run typecheck && node scripts/check-docs.mjs"；pre-push 退化成 3 行 shim（exec pnpm run preflight）；在 check-workflows.mjs 加一条静态断言：.githooks/pre-push 存在、可执行、含 pnpm run preflight。这样 CI 守住钩子内容与入口，git 是否启用仍是人的一行命令。

### [P3] scripts/check-workflows.mjs:49 — 数组是单向断言且按子串匹配：漏登记是绿，删掉 test lane 也是绿（答 D）

- 证据：

```js
// scripts/check-workflows.mjs:49
for (const command of ciRequired) if (!ci.includes(command)) problems.push(`CI is missing: ${command}`)
// scripts/check-workflows.mjs:33 / :37
'pnpm run test',
'pnpm run test:non-gate',
```

- 触发与后果（读代码 + 一个 node -e 断言，均只读）：
  1. **加了没登记 → 绿**。数组只回答「数组里的都在 ci.yml 里」，不回答「ci.yml 里的都在数组里」。以后新增一条 gate 只改 ci.yml，这个脚本照样 exit 0 —— 本轮想修的「闸机没接线」的同款缺口，只是方向反过来。
  2. **删掉 test lane → 也是绿**。'pnpm run test:non-gate'.includes('pnpm run test') === true（实测），所以删掉 ci.yml:44 的 - run: pnpm run test 后，ci.yml:48 仍满足 :33 这一条。新加的两条（:46、:47）目前没有这种子串巧合，但机制在。
  3. 实现者的变异证据只覆盖「删任一步 → 红」（evidence/retro/hardening/ci-and-hooks.md:98-106），没覆盖这两个方向。
- 最小修法：(a) 把 :33 改成带行尾锚的整行匹配（' - run: pnpm run test' 后接一个换行），消掉子串误命中；(b) 在 ci.yml 顶部加一行注释指回 ciRequired，让「两处真相」在编辑现场可见；(c) 要根治「加了没登记」，把数组改为从 package.json 的 gate 脚本派生（verify 的 8 条 + 5 条独立命令），而不是再手抄一份。

### [P3] .github/workflows/ci.yml:58 — 复刻了 package.json:54 的字面量，且数组把字面量钉死（答 C 的一半）

- 证据：

```json
// package.json:54
"pack:check": "pnpm pack --dry-run",
```

```yaml
# .github/workflows/ci.yml:58
      - run: pnpm pack --dry-run
```

```js
// scripts/check-workflows.mjs:47
'pnpm pack --dry-run',
```

- 触发与后果：把 CI 收敛成 pnpm run pack:check（正确的单一真相源）会**报红** —— 闸机把「消除重复」判成违规；反过来改 package.json:54 的定义，CI 仍跑旧命令，两边静默分叉。同一事实现在有三份（AGENTS.md 清单、package.json、ci.yml/数组）。
- 最小修法：ci.yml:58 改成 - run: pnpm run pack:check，check-workflows.mjs:47 改成 'pnpm run pack:check'；:46 同法给 carryin 加一个 check:carryin 脚本。这样数组查的是「脚本入口在 CI 里」，不是「命令字面量在 CI 里」。

### [P3] AGENTS.md:118 — 脚本已落地，「脚本不在就确认 lib 比 src 新」是死退路，照字面做还会判反

- 证据：

```markdown
**Build freshness before a restart:** run `node scripts/check-lib-stale.mjs` before restarting `dsh web` (if that script does not exist, confirm `lib/` is newer than `src/**` instead); …
```

  同一改动里 scripts/check-lib-stale.mjs:1 已存在、package.json:57 已加 "check:lib-stale": "node scripts/check-lib-stale.mjs"；写这条的人自己留了待办（evidence/retro/hardening/agents-rules.md:25：「若该脚本最终落地，可把括号里的退路删掉，只剩脚本名」）。
- 触发与后果：读者按括号字面比「lib/ 是否比 src/** 新」—— lib/ 是目录，改写文件内容不改目录 mtime，只有增删文件才改；正常构建后 lib/ 目录 mtime 常常比 src/ 还旧，于是明明新鲜也判「落后」，凭空多跑一次 build（反过来在删过产物的状态里又会判新鲜）。两条口径不一致就是第二份真相。
- 最小修法：删掉括号，改成 pnpm run check:lib-stale（指向 package.json:57 的唯一入口），保留「stale → pnpm run build，重启归用户」。

### [P3] AGENTS.md:90 — 「15」删掉了，但「8 of the checks below」仍然对不上下面那份清单

- 证据：

```markdown
That covers 8 of the checks below and is the fastest first pass, …
```

  同一节下面那段 fenced 清单（AGENTS.md:98-109）是 11 条命令：pnpm install、pnpm verify、./node_modules/.bin/vitest run、check-workflows、check-package、demo/check-static、demo/check-runtime、check-release-ready、release-check、pnpm pack --dry-run、bash scripts/verify-carryin.sh。
- 触发与后果：pnpm verify（package.json:61）确实跑 8 条门禁，但其中只有 test 这一条在下面有对应物，而且下面写的是七 project 的 vitest run，与 verify 的四 project 不是同一条。读者拿「8 of the checks below」去点清单会数不出来，并可能以为 verify 覆盖了 check-package / demo 等（它没有）—— 把「绝对值错」换成了「相对指向错」，同一类失真。
- 最小修法：去掉「of the checks below」，写成「That covers 8 required gates …」；要更准就点名 verify 不含下面哪些（check-package、两份 demo、check-release-ready、pack --dry-run、verify-carryin、release-check）。

### [P3] AGENTS.md:60 — 新规则自带一个不可指认的计数（「four 现状 rows」）

- 证据：

```markdown
6. **Every 现状 cell cites a location (现状必须可指认).** … never an assertion from memory; this review had four 现状 rows overturned by measurement.
```

  全仓（排除 node_modules/.git/.agents）grep「four 现状 / 四条现状 / 被实测推翻」只有 3 处落点：AGENTS.md:60、evidence/retro/hardening/agents-rules.md:14（同一说法的复述）与本报告的引用。没有任何报告记录被推翻的是哪四行。
- 触发与后果：规则本身要求「现状必须可指认」，它的论据却不可指认；AGENTS.md 的 Development discipline 还要求引用往事前先回读 docs/26 对应小节。后续读者无法核实，只能当传说引用 —— 正好是 anti-drift 第 6 条要防的东西。
- 最小修法：把论据换成落点（evidence/retro/review/review-N.md 的哪一节，或 docs/26 的哪一小节），或者删掉这半句只留规则本体。

## Contract-Composition

1. **复用前置条件：已核对，一个成立、一个没写。** bash scripts/verify-carryin.sh 跑的是 lib/ 产物，脚本自己检查 lib/cli/guard-card-lint.js 是否存在（scripts/verify-carryin.sh:17-21，缺则 exit 2）；CI 里它排在 ci.yml:43 的 pnpm run build 之后（:55），前置被满足。pre-push 的另一半前置是「node_modules 装着」，钩子没判也没说 —— 没装依赖时 pnpm run typecheck 会失败，钩子统一印「typecheck 未通过」（.githooks/pre-push:23），把「没装依赖」折叠成「代码不过」（AGENTS.md 有「不要把可行动的失败折叠成通用文案」这条纪律）。细节进 Notes。

2. **失败语义：一处 fail-open，见下条 P2；另两处 fail-open 是有意且文档化正确的。** pre-push 无 pnpm 时 exit 0（.githooks/pre-push:16-19）不承担门禁职责，CI 是真闸机，可接受；check-lib-stale 默认 exit 0 是明确的提示器契约（:70、:77），也可接受。没有发现「吞异常当成功」：check-workflows 与 check-lib-stale 都不 catch。

### [P2] scripts/check-lib-stale.mjs:63-71 — lib/client.js 不在就等于「不落后」：半成品构建被判成「可以重启」，--strict 也不拦（答 B 的另一半）

- 证据：

```js
const built = BUILT_ENTRIES
  .map((rel) => join(ROOT, rel))
  .filter((path) => existsSync(path))     // ← 缺哪个就静默丢掉
  .map((path) => statSync(path).mtimeMs)

if (built.length === 0) { console.log('lib/ 未构建（缺 lib/index.js）→ 先跑 pnpm run build'); … }
```

- 触发与后果：tsdown.config.ts:241-250 的 host 配置 clean: true 会先清空 lib/ 再写 lib/index.js；client 配置在数组里排后面（tsdown.config.ts:258-266，clean: false），CSS 编译或 purity 插件（tsdown.config.ts:301-308）任一失败 → 构建非 0 退出，此刻 lib/index.js 在、lib/client.js 不在。再跑检查：built = [index]，长度 1 ≠ 0，取 min 后判「lib 比 src 新」→「可以重启」，--strict 也 exit 0（/tmp 夹具实测，见下）。重启后插件的 ./client（package.json exports）解析不到，客户端半边直接消失 —— 同时踩到 AGENTS.md 硬约束「present 的 bundle 必须保持 present」的邻居（缺了却被告知可重启）。

```text
--- S2: client.js missing, index.js newer than src ---
lib/ 比 src 新（2026-12-11 14:03:00）→ 可以重启   EXIT=0
lib/ 比 src 新（2026-12-11 14:03:00）→ 可以重启   EXIT=0   （--strict）
```

- 最小修法：把 BUILT_ENTRIES 从「存在即参与」改成「缺任一条即报构建不完整」—— const missing = BUILT_ENTRIES.filter(p => !existsSync(join(ROOT, p)))，非空就打印「构建不完整（缺 …）→ 先跑 pnpm run build」，--strict 时 exit 1；同时把文件头 :10 的契约改成同一句。

3. **幂等与残态：已核对无问题。** 两条新脚本/钩子都不写文件，除子进程外无副作用（check-lib-stale 只用 readdirSync/statSync）；重复跑结论一致；pre-push 中途失败不留半成品。

4. **冷启动：对脚本本身已核对无问题。** 裸 checkout 没有 lib/ → :68-71 打印「未构建 → 先跑 build」；没有 node_modules 也不影响它（只用 node 内建）。但见上面第 1 点：钩子在「有 pnpm、没装依赖」的冷启动里会误报成 typecheck 失败。

5. **状态生命周期与并发代次：已核对无问题（就这段代码的作用域而言）。** 判据是无状态 mtime；没有迟到写入或缓存可覆盖；lib/ 在构建中被清空时只会误报「未构建」，方向保守（不会假绿）。

6. **协议与解析边界：已核对无问题**（主要风险是 ci.includes 的子串匹配，已计入 Standards 第 2 条）。两处新代码都不解析外部输入：check-lib-stale 只读目录项；pre-push 不读 stdin（git 会喂 ref 行，脚本不读也不会阻塞，实现者已用真实调用形状验过）。

7. **验证真实性与装饰性断言：一半真、一半装饰。** check-lib-stale 的三种状态用的是真实文件 mtime（S1/S2/S3，ci-and-hooks.md:195-233），不是 mock —— 这点是真的；但它只测了「ts 变了」这一种输入，src/**/*.css、根 icon.svg、以及「缺 client.js」三种状态一条用例都没有，所以对这三条路径来说那组实测是装饰（上面的 P1/P2 就是这样漏过去的）。.githooks/pre-push 没有任何断言或用例（只有实现者一次性手跑），删掉整份文件不会变红。

## Notes

- **C 的代价/收益（值不值）**：pnpm pack 会跑 prepack（package.json:53 → :51 的 tsdown），而 ci.yml:43 已经跑过一次完整 build；实现者本地为了不触发构建不得不加 npm_config_ignore_scripts=true（evidence/retro/hardening/ci-and-hooks.md:260-261），这本身就是「会跑 prepack」的自证。相对 check-package.mjs:81-95（npm pack --dry-run --json --ignore-scripts + 17 项精确白名单 + 产物文本断言；实现者实测 pnpm 打包器给出的 17 项与白名单一致）它的唯一增量是「pnpm 打包器自己不炸」+「prepack 钩子会被触发」，后者等价于 ci.yml:43 已绿的同一命令。更省且保留覆盖：- run: npm_config_ignore_scripts=true pnpm pack --dry-run（零额外构建），再在 check-workflows 里对 package.json.prepack 断言含 build（发布路径 release.yml:82 真正依赖的接线）。若不接受这个 env 写法，最省的是删掉 ci.yml:58 + check-workflows.mjs:47，把 pnpm 打包留在 release job（那里本来就要真打一次）。
- 我的取舍：verify-carryin 那条值（补的是真实缺口、<1s）；pnpm pack --dry-run 是本轮唯一花整次构建买来的，且与 check-package 高度重叠 —— 两个都留可以，但至少把 :58 换成不计脚本的形态。
- pre-push 的失败文案把「没装依赖」折叠成「typecheck 未通过」（.githooks/pre-push:23、:29）—— 原始 pnpm 输出没被吞，细节仍可观察，只是摘要句可能误导；改一行「（或依赖未安装）」即可，属品味级。
- check-lib-stale 对 readdirSync 没有 try/catch：权限异常会抛栈并以非 0/非 1 的退出码结束。只影响异常环境，不进 P 级。
- 删掉一个源文件不会被 mtime 判出来（剩余文件 mtime 不变）。但真正删掉还被引用的文件会让构建失败；不删引用则 importers 的 mtime 会动，实际触发面很窄，记在这里不入 P 级。

P0=0 P1=1 P2=1 P3=6

已核对无问题的关键不变量：

1. ci.yml 只在末尾追加 6 行，既有 15 步的顺序与名字一个没动（git diff 核对），:46 之后无其它改动。
2. bash scripts/verify-carryin.sh 在 CI 里排在 pnpm run build 之后（ci.yml:43 → :55），它要求的 lib/cli/guard-card-lint.js（scripts/verify-carryin.sh:17-21）在该顺序下存在；本 worktree 实跑 exit 0。
3. check-workflows.mjs 新增两条在**删除**方向确实变红（:49 的 includes 方向 + 实现者 m1/m2 变异记录），注释里对 release-check 不进 CI 的理由与 scripts/release-check.mjs 全量重跑的事实一致。
4. pre-push 的退出语义符合它的声明：无 pnpm → exit 0（:16-19）；有 pnpm 且 typecheck 失败 → exit 1（:21-25）；全过 → exit 0（:33）。不读 stdin，符合 git 的调用形状。
5. AGENTS.md 新增的 anti-drift 6/7 与 docs/27 不冲突：docs/27 记的是 supervisor 运行期规则由谁执行（探针、冻结卡、写域）与技能正文体积预算，AGENTS 这两条是开发期判断规则，域不同、没有同一条规则的两份措辞；docs/28 是按功能点划范围，也不重叠。node scripts/check-docs.mjs 实跑 exit 0。
6. 三条新文件都是只读/无状态：check-lib-stale 不写文件、不起子进程；pre-push 只调用既有脚本；.githooks/README.md 的启用/关闭命令（:6、:32）与 git 的真实行为一致（local config，不进版本库）。

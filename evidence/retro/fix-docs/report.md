# fix-docs 报告：同一产品两套说法（评审 P2-1 / P3-10 / P3-11）

结论：分到的四件事都改完了。`node scripts/check-docs.mjs` 绿（exit 0），`tests/channel/symbol-index.spec.ts` 29 条全绿，并做了一次变异验证（影子加一行 stderr → 1 条变红）。唯一的代码侧遗留是 `src/host/goal-supervisor/loop.ts` 的英文注释还写 `The five …`，按分工没动，见「未解决项」。

只改了 5 个文件：`docs/12-user-guide.md`、`docs/17-goal-supervisor-design.md`、`README.md`、`README.zh.md`、`scripts/symbol-index.mjs`。没有 commit / push / tag，没有装依赖、没有跑 build，没有碰 `src/`、`tests/`、`docs/27`，也没有碰任何 `.ts`。

## 1. 提问规则（P2-1，Spec 第 1 条）

依据是技能正文 `src/host/handoff-skill.ts:101-107`（Step 2）：把没定的事画成一棵树（目标 → 验收 → 每条验收怎么观察）；一轮只问「前沿」，依赖未定答案的留到下一轮；每题编号、每题带一个推荐答案；事实自己查、只问决定；前沿空了且用户点头才出卡。

| 文件 | 行 | 改前 | 改后 |
| --- | --- | --- | --- |
| `docs/12-user-guide.md` | 113 | 「目标 / 验收 / scope 有歧义时**先问人**，一次问清」 | 「没定的事**先问人**：把目标 → 验收 → 每条验收怎么观察画成一棵树，一轮只问「前沿」（前提已定，依赖未定的留到下一轮）；每题编号并给一个推荐答案，事实自己查、只问决定；前沿空了、你点头，才出卡」 |
| `README.zh.md` | 39 | 「写卡前必须先做只读实证（路径 + 行号 + 退出码），目标 / 验收 / scope 有歧义时先问人，再按垂直切片拆」 | 同口径替换：只读实证后接「没定的事先问人——树、前沿、每题推荐答案、事实自己查只问决定、点头才出卡」，再接「再按垂直切片拆」 |
| `README.md` | 39 | 「It must gather read-only evidence first (path + line + exit code), ask the human when goal, acceptance or scope is ambiguous, decompose work into vertical slices」 | 同口径英文：`ask whatever is still undecided as a tree — goal → acceptance → how each acceptance item is observed — one round … human nods`，保持原句 `must gather …; ask …; decompose …; and freeze …` 的并列语体 |

三处都是原地替换那一个分句，没有重写整段；每份文件自己的语体（用户指南的编号步骤、两个 README 的长条目）保持不变。

**scope 为什么不能凭空消失**：评审担心按新树做事会不问 scope。三处各补了半句「scope 写域在拼任务表时随该任务的验收一起定，不单开一轮」/ 英文同义句。依据是技能自己的任务表规则（`scope` 必填、写域互斥）与出卡前自检（验收点名的写入路径必须在该任务写域内）——scope 是拼任务表时的决定，不是另一轮提问。这句是我加的桥接句，技能正文没有逐字原文，父会话若认为越界，删掉这半句即可，其余不动。

## 2. 验收条数（P3-10）

依据 `src/host/goal-supervisor/loop.ts:1501-1511` 的注释与 1531-1616 的实现，六条为：scope、证据文件非空、探针退出码 0、冒烟命令、冻结卡哈希、`evidence/` 之外的真实改动 + `kind:'docs'` 不动 `src/**`/`tests/**`。

| 文件 | 行 | 改动 |
| --- | --- | --- |
| `docs/17-goal-supervisor-design.md` | 40 | 标题「五条确定性检查」→「六条确定性检查」 |
| `docs/17-goal-supervisor-design.md` | 48-50 | 第 5 条收尾改成「；」，新增第 6 条：`evidence/` 之外至少一条真实改动，`kind:'docs'` 不动 `src/**`/`tests/**`，并写明空 diff 不在这里判红（收尾 / 重试把文件恢复成 HEAD 时判定权归探针与验收文件） |
| `docs/17-goal-supervisor-design.md` | 52 | 「四条都过才 `DONE`」→「六条都过才 `DONE`」 |

同一条事实的其余三份拷贝也一起改了（超出分配范围，但它们就是同一个数字的副本，只改 docs/17 等于把「两套说法」换个地方继续存在）：

| 文件 | 行 | 改动 |
| --- | --- | --- |
| `docs/12-user-guide.md` | 151 | 「任务验收是确定性的（五项）」→「（六项）」，并在 ⑤ 后补 ⑥（同样带空 diff 边界） |
| `README.zh.md` | 41 | 「五项确定性核对」→「六项」，列表末尾补「`evidence/` 之外至少一条真实改动（`kind:'docs'` 的任务不动 `src/**`、`tests/**`）」 |
| `README.zh.md` | 124 | 「五项检查决定一个任务」→「六项检查」，补第 6 条 |
| `README.md` | 124 | 「Five checks decide a task」→「Six checks」，补 `the task really changed something outside evidence/ — kind:'docs' touches neither src/ nor tests/` |

改完再 grep：`五项检查|五条确定性` 在 `README.md`、`README.zh.md`、`docs/12`、`docs/17` 里 0 命中（`README.zh.md:234` 的「五条判据」是 QCon 那五条判据，另一件事，没动）。

## 3. symbol-index 死代码（P3-11）

### 先证后删：全仓没有 `reason` 的读者

| 检查 | 命令 / 结果 |
| --- | --- |
| 三个函数的全部出现 | `grep -rn 'importRootTypeScript\|importClassicTypeScript\|classicApiUnavailableLine' .` → 只有 `scripts/symbol-index.mjs` 的 170 / 206 / 265（定义）与 276 / 279 / 283（`loadTypeScript` 内调用）。没有 `export`，模块外无法拿到返回值。 |
| `.reason` 的读取点 | 0。删前全文件 `reason` 只出现在构造点（175/179/184/191/212/232/246/252）；真正的读者是 HEAD 里那个多行 `throw`（`${root.reason}` / `${classic.reason}`）—— 上一轮 r-env 把它换成一行结论后，读者归零，字段成死码（`git diff` 里能看到那段 throw 被删）。 |
| 是否存在别的读者 | 测试只 spawn CLI、从不 import 模块（`tests/channel/symbol-index.spec.ts:48`、`:751`）；仓内无第二处 `import` 该脚本。 |

### 删了什么（`scripts/symbol-index.mjs`）

- `importRootTypeScript`（现 172-190）：5 处 `reason:` 字段全删，连带删掉只为那段文案服务的 `const exports = Object.keys(module).join(', ')`；失败路径的 `version` 原来写死成 `'unknown'`，现在如实回传 `null`，交给 `classicApiUnavailableLine` 判断。
- `importClassicTypeScript`（现 203-243）：返回值 `{ ts, reason }` 收成 `ts | null`；删掉 `const rejected` 与两处 `rejected.push`；顺手删掉只服务于「候选为什么被拒」的 `await stat(candidate.path)` 预检（导入失败本来就会被 `catch` 兜住，`stat` 在 727 行仍用于读文件，import 未变）。
- `loadTypeScript`（现 265-270）：`classic.ts` 的一层解包去掉。
- 文件头 §1（26-33 行）补一句：加载器不再保留每个候选的拒绝理由——没有读者的字段不是诊断，是死重量。

改后 grep：`reason` 只剩 `usageError(reason)` 这个**有读者的**参数（155/158），与返回对象无关；`rejected`、`exports` 均 0 命中（grep 退出 1）。

### 验证

| 检查 | 结果 |
| --- | --- |
| `node --check scripts/symbol-index.mjs` | exit 0 |
| `./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts` | 29 passed（含「拿不到 classic API → 退出 1、stderr 恰一行」那条） |
| 真实调用 `node scripts/symbol-index.mjs src/shared/version.ts` | exit 0，正常出表 |
| 变异验证 | 临时在 `loadTypeScript` 里加一行 `process.stderr.write('loader diary…')` → **1 failed**（`stderr must be exactly one actionable line`，:768-769），说明这条断言是真守卫而不是装饰；`cp` 还原后 sha256 与变异前逐字节一致（`c50a3475…b80744`），再跑 29 passed |

## 4. 自查：check-docs

```text
node scripts/check-docs.mjs
✅ 文档一致性检查通过（16 份当前文档、本地链接、双语章节、历史档案清零）   EXIT=0
```

顺带跑的两条只读检查（都绿）：`node scripts/doc-drift-scan.mjs` → `✅ 文档漂移扫描通过（16 份文档、36 条本地链接）` EXIT=0；`vitest run tests/edit/release-metadata.spec.ts tests/channel/handoff-skill.spec.ts` → 2 files / 29 passed（确认改 README 没碰版本元数据、也没碰技能正文断言）。

说明：这个脚本校验的是**链接指向的文件是否存在**（`#锚点` 会被剥掉），不校验锚点本身是否还在。本轮没有增删或改名任何标题，所以不存在锚点漂移；两个 README 的 `##` 章节数没有变，双语章节数一致性检查照旧通过。

## 5. 未解决项（请父会话处理）

1. **代码注释还写五条**：`src/host/goal-supervisor/loop.ts:1502` 的 `The five deterministic task-level checks, in one place.` 是过时的（注释正文已经列到 ⑥）。按分工我没改代码，建议父会话统一改成 `The six …`，并把 ⑥ 的位置与编号顺序对齐（现在的 ⑥ 写在 ④⑤ 之间，编号顺序是乱的）。
2. **技能正文丢了两句**：旧 Step 2 有「不得自行编造，也不许先写一版再问」，新稿整份技能正文里都没有。我只把文档同步到技能**现口径**，没有把这两句写回文档——写回去就是新的第二套说法。要不要补回 `src/host/handoff-skill.ts`，请父会话说（那是代码文件，不归我改）。
3. **scope 桥接句**（见第 1 节末）：三处各加了一句「scope 写域在拼任务表时随该任务的验收一起定，不单开一轮」。技能正文没有逐字原文，属我的推导；若判定越界，删掉这半句即可。
4. **`docs/27` 未动**：它归父会话，且我核对过它里面没有「几条验收」这类数字口径（`grep 五项检查|五条确定性` 0 命中），本次改动不影响它。

P0=0 P1=0 P2=0（分到的 3 条全部关闭）P3=0（分到的 1 条已关闭）

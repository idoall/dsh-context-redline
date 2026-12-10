# R5 / R6 / R7 + kind 文案（impl-copy）

结论：三项都写进交接卡模板，钉住它们的测试 23 → 26 条全绿，10 次变异全部变红。只动了两个文件，没有 commit / push / tag / stash，没有 build，没有跑全量 verify。

## 改了哪些文件

- `src/host/handoff-skill.ts`：只改 `HANDOFF_SKILL_CONTENT` 模板正文，源码结构未动。
- `tests/channel/handoff-skill.spec.ts`：Step 2 旧断言换新，新增 Step 0、宽重构例外、kind 三组测试。

（本 worktree 里还有别的任务改的 goal-supervisor / redline-action-card / docs 等文件，我没有触碰。）

## 落点（需求 → 行为格）

| 需求 | 写在哪 | 靠哪条测试判 |
| --- | --- | --- |
| R7 Step 0 要不要出卡 | 模板最前面新增「## Step 0」，四问一句 + 三条硬规则 + 与 Step 2 的分工 | `Step 0 decides whether a card is needed at all` |
| R5 Step 2 换稿 | 「## Step 2」整节按逐字稿重写，保留「冻结后不再改」「待确认」两条 | `Step 2 asks the frontier one round at a time` |
| R6 宽重构例外 | 「## 垂直切片铁律」之后新增「## 宽重构例外」：判据 + expand/批次/contract 三步 + 闸机拦不住 + 非用户可见验收 | `the wide-refactor exception replaces slicing only for mechanical fan-out` |
| relay：任务类型 kind | 「附 Action Card」段：字段清单加 `kind?`，补一句 docs/refactor 的硬限制；`taskKinds` 一个字不进卡 | `the card names the optional task kind and its two hard limits` |
| relay：真实改动 | 「出卡前自检」的实证行加一句「任何任务都要有 evidence/ 之外的真实改动」 | 同上 |

## 变异证据（10 次，每次只改一处，跑完立即从备份恢复）

1. 删掉「Step 0 不能替代 Step 2…」→ `Step 0 and Step 2 answer different questions`
2. 四问改成三问 → `Step 0 must ask exactly four questions, found 3`
3. 删掉「没点头不出卡」→ `Step 2 must carry 点头`
4. 「旧形态使用者为 0」改成「旧形态基本删完」→ `the wide-refactor exception must carry 「旧形态使用者为 0」`
5. 三步顺序倒置（contract 在最前）→ `expand comes first, contract last`
6. 去掉「闸机拦不住」→ `the wide-refactor exception must carry 闸机拦不住`
7. 删掉「不许写「体验良好」这类判不了的话」→ `un-judgeable acceptance is refused here too`
8. 字段清单去掉 `kind?` → `the card field list must carry the optional tasks[].kind`
9. 把内部字段 `taskKinds` 写进卡说明 → `taskKinds is a host-internal channel, never card copy`
10. 自检不再提「evidence/ 之外的真实改动」→ `the self-check refuses an evidence-only task`

恢复后 `diff` 与备份逐字节一致，spec 26 passed。

## 体积（父会话口径：渲染后字符数）

| 口径 | 改前 | 改后 | 净增 |
| --- | --- | --- | --- |
| 模板 `String.length` | 5,219 | 6,114 | **+895** |
| 渲染后（父会话 5,336 那把尺，差值是常数） | 5,336 | 6,231 | +895 |
| 渲染后（本 worktree 长路径） | 5,570 | 6,465 | +895 |
| 汉字 | 2,619 | 3,112 | +493 |
| 正文行数 | 135 | 169 | +34 |

预算 900，余 5 字符。为了塞进预算，把四问压成一句、`expand 任务` 缩成 `expand`、三处「不许写」去重；R5 的逐字稿一个字没动。四问里「上下文是否与接下来无关」保留原话，其余几处为省字压缩。

## 跑过的检查

- `./node_modules/.bin/vitest run tests/channel/handoff-skill.spec.ts` → 26 passed
- `./node_modules/.bin/tsc --noEmit` → 0 error
- `./node_modules/.bin/oxlint src/host/handoff-skill.ts tests/channel/handoff-skill.spec.ts` → 0 warning 0 error

没跑 build 和 pnpm verify（父会话串行跑，避免 lib/ 并发写）。

## 未解决项

1. **`allowsTestChange` 在仓库里不存在**。R1 落地的 `supervisedHandoffTaskSchema` 是 `.strict()`，只有 `kind`、`carryIn`、`dependsOn`；照「除非人显式写 allowsTestChange」在 tasks[] 里写这个键，会被 `card.json.schema` 判红、卡发不出去。文案暂时按父会话原话写，需要 R1 补键，或把这句话改成「把 tests/** 写进该任务 scope」。
2. **worktree 没有 `node_modules`**，为了跑 spec 建了符号链接 `node_modules -> 主检出的 node_modules`（未跟踪，`git status` 会看到 `?? node_modules`）。不想要可以 `rm node_modules`。
3. `docs/27` 里的技能正文体积数字由 impl-env 维护；我按实测给了新值，没有改那份文档。
4. 模板里 `kind` 的语义句只写了 docs/refactor 的硬限制，没写「behavior 改行为」——预算只剩 9 字符，要不要补请父会话定。
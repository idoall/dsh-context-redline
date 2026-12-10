# fix-docs2 报告：文档与文案侧（D1–D4 + 第二轮收口）

日期：2026-12-10　工作树：`.agents/worktrees/dsh-f0b486b0-dd91`　基线：HEAD `88442b6`
范围：D1（review-1 #1 P2）、D2（#2 P3）、D3（#5 P3）、D4（自查），加上父会话第二轮追加的两处同族漏改。未碰 `src/host/goal-supervisor/{create,loop,anchor}.ts`、`src/shared/**`、`docs/27`。

## 一、第一轮（D1–D4）

| 文件 | 行 | 改成什么 |
| --- | --- | --- |
| `docs/12-user-guide.md` | 151（前批已改，未动） | 「（六项）」①–⑥，含空 diff 例外 |
| `docs/12-user-guide.md` | 363 | 先改成六项枚举（见第二节：本轮又收敛为指针） |
| `AGENTS.md` | 12 | 产品契约第 6 项括号内补第六项：`and at least one real change outside evidence/ — a kind:docs task touching no src/** or tests/**` |
| `src/host/handoff-skill.ts` | 244 | 句尾补「（diff 为空不算违规：这条挡的是只拿证据冒充产出）」 |
| `tests/channel/handoff-skill.spec.ts` | 899–903 | 新增子串断言钉住该括号，原断言保留 |

## 二、第二轮：同族漏改收口 + 指针化

| 文件 | 行 | 改成什么 |
| --- | --- | --- |
| `docs/12-user-guide.md` | 132 | 探针留空时的判定补全为「scope、验收点名的证据文件、项目冒烟命令（若有）、冻结卡哈希，以及『`evidence/` 之外至少一条真实改动』（空 diff 放行）」 |
| `docs/12-user-guide.md` | 363 | 六项全文 → **指针 + 一句摘要**：「判定口径只有一处，即上文『任务验收是确定性的（六项）』那六项检查（其中『一处也没改、diff 为空』这条放行…）」 |
| `README.md` | 80 | 五项枚举 → **指针**：`the six checks are listed under *Stage 1 control-plane noise reduction* below` |
| `README.zh.md` | 80 | 五项枚举 → **指针**：`六项检查见下文「阶段 1 控制面止血降噪」`（与英文同向） |

### 哪几处改成了指针（同一条事实的第三份拷贝）

| 位置 | 为什么是指针 | 指向 |
| --- | --- | --- |
| `docs/12:363` | 同一份用户指南已在 151 给出六项全文，363 是第三份 | 上文「任务验收是确定性的（六项）」（151） |
| `README.md:80` / `README.zh.md:80` | 同一份 README 已在 124 给出六项全文，80 是第二份 | 下文 `Task acceptance is deterministic` / 「任务验收是确定性的」那一行（124） |

### 哪几处保留枚举，为什么

| 位置 | 保留理由 |
| --- | --- |
| `docs/17` §3 | 权威清单本体，别的指针都指向它，不能自身变成指针 |
| `docs/12:151` | 用户指南里的主陈述；363 已收敛成指针后，它是 `docs/12` 里唯一一份全文，用户只读这一份 |
| `docs/12:132` | 回答的是另一个问题（「探针留空时还判什么」），列的是剩下的那几条，不是六项全文 |
| `README.md:124` / `README.zh.md:124` | 英文产品概览的自包含陈述；改成「见 docs/17 §3」等于把英文读者丢进中文设计文档 |
| `AGENTS.md:12` | agent 契约必须自含；且已是压缩成一句的括号（每项 2–6 个词），不是全文 |
| `src/host/handoff-skill.ts:215`、`:244` | 运行时注入的提示词，模型读不到 `docs/`，必须自含；且是压缩口径 |
| `src/host/goal-supervisor/loop.ts` `taskAcceptanceOf` 头注释 | 实现的唯一真相源，其余清单以它为准 |

## 三、自查结果

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-docs.mjs`（第一轮后、第二轮后各跑一次） | ✅ 两次均 `文档一致性检查通过（16 份当前文档、本地链接、双语章节、历史档案清零）`，EXIT=0 |
| `./node_modules/.bin/vitest run tests/channel/handoff-skill.spec.ts`（第二轮后重跑） | ✅ 1 file / 26 tests passed，EXIT=0 |

**变异证据（第一轮，证明新断言不是装饰）**：临时删掉技能正文那句括号后重跑同一 spec → `1 failed | 25 passed`，红的正是新断言（`the self-check names the empty-diff exception instead of being stricter than the gate`），EXIT=1；从备份恢复后重跑 → 26 passed，EXIT=0。

文档侧本轮无新增断言：这两处漏改的成因是「同一事实多份拷贝」，父会话已把「六处拷贝没有闸机比对」记成独立任务，本轮不往里塞测试。

## 四、未解决项

1. **六处拷贝的比对照闸机**（原第 3 条）：父会话记成独立任务，本轮只收敛了同一文档内的重复，没有新增机械比对。
2. **未跑全量**：按禁则没跑 `pnpm verify` / `pnpm build`；`vitest run` 全量（含 host/spike/client 项目）留给合并前。本卡只跑 `check-docs` 与本 spec。
3. **`docs/27` 未动**（归父会话）。已核过：`docs/27` 里没有任何 `docs/12` 的行号引用（`grep -n 'docs/12' docs/27-rule-enforcement-table.md` 零命中），所以这次把 363 改成指针不会让它失准。
4. **README 中英指针的锚点是节标题文字**，不是 markdown 链接；动手改节标题的人要让两处指针一起改（`check-docs` 只查链接与章节数，查不到这种文字指针）。

## 五、边界自证

- 没有 commit / push / tag，没有装依赖，没有跑 build。
- 本轮只改了 4 个文件（`docs/12`、`README.md`、`README.zh.md`，加上第一轮的 `AGENTS.md`、`handoff-skill.ts`、`handoff-skill.spec.ts`）；`git diff` 里这些文件的其他改动块是本批之前就存在的未提交内容，未被回退或重写。

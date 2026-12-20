# 复盘规则落进 AGENTS.md（impl-hardening-a）

结论：五处判断规则 + 一条新旧都成立的构建新鲜度指针，全部写进 `AGENTS.md` 一个文件，净增 13 行（`git diff --stat`：14 insertions / 1 deletion），`node scripts/check-docs.mjs` exit 0。没有 commit / push / tag，没有装依赖，没有 build，没有跑全量 verify，没有碰 `ci.yml`、`scripts/`、`.githooks`。

## 改了哪些文件

- `AGENTS.md`：本轮唯一改动的仓库文件（+14/-1）。
- `evidence/retro/hardening/agents-rules.md`：本报告。

## 五处落点（需求 → 写在哪 → 为什么这么写）

| 复盘要求 | 落点 | 写法与理由 |
| --- | --- | --- |
| 判定表现状必须可指认 | anti-drift 协议第 6 条 | 一行硬指令：`file:line` 或标「未核实」，禁止凭印象；附本轮四次现状被实测推翻这一事实，让这条规则有代价可查 |
| 删不可达分支先问落点 | anti-drift 协议第 7 条 | 先回答「删掉后这个状态落到哪一支」；落在 fail-open 分支就保留并注明「不可达但 fail-closed」；`childCard` 标为反例而非范式 |
| 构建产物验证用运行时字符串 | Required verification 段末两条之一 | 错误文案 / i18n key 可验；TypeScript 类型名编译期被擦掉，永不作为证据 |
| 改动期先跑受影响项目 | Required verification 段末两条之二 | `./node_modules/.bin/vitest run --project channel`（或单个 spec）是快路径；全量清单留给收口 |
| 截图与演示稿的做法 | 新增 `## 截图与演示稿` 小节（标题 + 三行） | `file://` 在 Playwright MCP 被禁 → 起临时 `python3 -m http.server`；截图落 `.playwright-mcp/`（允许根），要给人看再复制到 `evidence/`；PNG 不入库，只提交生成它的 HTML 源 |
| 「8 of the 15」失真 | Required verification 第一段（同行改写） | 15 删掉，改成「8 of the checks below and is the fastest first pass」；没有另造新数字 |
| 重启前检查构建是否落后 | Required verification 末尾一句独立粗体句 | 先跑 `node scripts/check-lib-stale.mjs`，脚本不在就退化成「确认 `lib/` 比 `src/**` 新」；落后先 `pnpm run build`，重启仍归用户 |

## 两处判断，记下来免得后面被当成漏做

1. **构建新鲜度那句话没有放进 `Current documentation`。** 该小节开头的 blockquote 明确写着「Reference material only — never runtime execution constraints」，把一条「重启前要跑什么」的执行指令放进去会自相矛盾；因此改成 Required verification 末尾一句独立的粗体句，位置仍然只在 AGENTS 内、和 carryIn 那句「先 `pnpm run build`」相邻。
2. **`scripts/check-lib-stale.mjs` 落笔时尚不存在**（`ls scripts/` 无此文件，全仓 grep 也没有引用），所以句子写成「先跑脚本；脚本不存在就确认 `lib/` 比 `src/**` 新」——另一个代理最终决定建或不建，这句话都成立，不会留下悬空指针。若该脚本最终落地，可把括号里的退路删掉，只剩脚本名。

## 遵守的硬约束（自查）

- 只改 `AGENTS.md`：`git status --porcelain` 只有 ` M AGENTS.md`（报告文件是本轮新增的未跟踪文件，落在 `evidence/` 下）。
- 没有把 `docs/28` 的判定表或 `docs/27` 的洞清单抄进来：新增内容全是判断规则与操作配方，五处合计 13 行（含小标题与空行），在 20 行预算内。
- 编号接得上：anti-drift 协议原有 1–5 条，新条目正好是 6、7；读了两节现状后确认没有与已有条目重复（原第 3 条讲 SSOT、第 4 条讲正反例，都不覆盖「现状必须指认」和「删分支先问落点」）。
- 未 commit / 未 push / 未 tag / 未装依赖 / 未 build / 未跑全量 verify。

## 验证

```text
$ node scripts/check-docs.mjs
✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）
EXIT=0

$ git diff --stat AGENTS.md
 AGENTS.md | 15 ++++++++++++++-
 1 file changed, 14 insertions(+), 1 deletion(-)

$ wc -l AGENTS.md
     152 AGENTS.md     # 改前 139，净增 13
```

新增行里没有引入任何 markdown 链接，所以 check-docs 的本地链接检查不受影响；`check-docs` 的 required 清单本来就含 `AGENTS.md`，本次通过即覆盖了本文件的完整性检查。

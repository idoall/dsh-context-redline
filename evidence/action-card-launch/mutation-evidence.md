# 变异证据（每格至少一正一反 + 故意改坏实现必须变红）

方法：改坏实现 → 跑对应断言 → 确认那一条变红 → `cp` 还原 → 复跑确认变绿。
所有退出码为真实执行结果，未经管道或 `tee` 掩盖。

## M1 · 共享 Schema（`src/shared/redline-action-card.ts`）

命令：`./node_modules/.bin/vitest run --project channel tests/channel/redline-action-card-schema.spec.ts`

| # | 变异 | 期望变红 | 实测 |
| --- | --- | --- | --- |
| 1 | `OPEN_PHASES` 追加 `'launched'` | S8（已发车不再开放） | 1 failed / 13 passed，失败项 = S8 |
| 2 | `SHELL_HINT` 去掉 `\|` | S4（探针不许 shell 语法） | 1 failed / 13 passed，失败项 = S4 |
| 3 | `plan.strict` 改成 `payload.strict \|\| details.recommendations?.wantStrict` | 计划合并（建议不得开启严格模式） | 1 failed / 13 passed，断言 `a recommendation must never switch strict on` |

还原后：14 passed。

## M2 · Host Kind（`src/host/redline-action-card.ts`）

命令：`./node_modules/.bin/vitest run --project channel tests/channel/redline-action-card-host.spec.ts`

| # | 变异 | 期望变红 | 实测 |
| --- | --- | --- | --- |
| 1 | 删掉「已 launched 直接 settled」判断 | H7（幂等防重发） | 1 failed / 11 passed，失败项 = H7 |
| 2 | `blocked` 恒为 `false`（红灯不拦截） | H3 + H4（红灯必须拦住发车） | 2 failed / 10 passed = H3、H4 |
| 3 | `enforcement` 改从 `details.recommendations.wantStrict` 读取 | H6（strict 只认 payload） | 1 failed / 11 passed，失败项 = H6 |

还原后：12 passed。

## M3 · Client 卡片（`src/client/components/handoffActionCard.tsx`）

命令：`./node_modules/.bin/vitest run --project client-ui tests/client-ui/handoff-action-card.spec.tsx`

| # | 变异 | 期望变红 | 实测 |
| --- | --- | --- | --- |
| 1 | `strict` 初值取 `recommendations?.wantStrict === true` | C2（严格模式默认关） | 1 failed / 13 passed，失败项 = C2 |
| 2 | 畸形 `details` 不做 schema 校验，直接读字段 | C7（兜底 fallback） | 1 failed / 13 passed，失败项 = C7 |
| 3 | `launched` 恒为 false（已创建仍显示创建按钮） | C6（已创建态不可重复创建） | 1 failed / 13 passed，失败项 = C6 |

还原后：14 passed。

## M4 · Skill 契约（`src/host/handoff-skill.ts`）

命令：`./node_modules/.bin/vitest run --project channel tests/channel/handoff-skill.spec.ts`

| # | 变异 | 期望变红 | 实测 |
| --- | --- | --- | --- |
| 1 | 删除「## 附 Action Card」整段 | 卡片契约样本测试 | 1 failed / 18 passed（其余 18 条既有条款断言仍绿） |

还原后：19 passed；`HANDOFF_SKILL_CONTENT.length = 3195`。

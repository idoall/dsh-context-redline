/**
 * Runtime skill: the execution-stage anti-drift protocol (M1–M10). The handoff
 * skill turns a conversation into a frozen card; this skill is what the
 * execution session and its children load while doing the work. It is
 * optional — a harness without the `skills` registry simply never mounts it.
 */

import type { Context } from '@deepseek-ai/cordis'

export const EXECUTION_SKILL_NAME = 'context-redline-execution'

export const EXECUTION_SKILL_DESCRIPTION =
  'Apply the execution-stage anti-drift protocol (M1–M10) whenever a long-running task, milestone fan-out, or subagent delegation must keep its goal and evidence intact across turns; load the full rules before dispatching or reviewing work.'

export const EXECUTION_SKILL_WHEN_TO_USE =
  'Use when a task runs long or spans multiple milestones, when the main session fans out subagents, or when the user asks how to keep execution from drifting away from the frozen goal.'

export const EXECUTION_SKILL_CONTENT = `# 执行期防偏移规程（context-redline-execution）

本技能是**运行时规则**：只写入 \`systemPrompt.context\` 运行时上下文；不修改宿主系统提示词，也不修改工具定义（平台层归 preset 所有）。执行会话与其派出的子会话都可按需加载本完整规程；派发任务时必须随任务交付本规程的硬条款，尤其是 6 项不可变 Brief。

适用：长跑、多里程碑、主会话扇出子会话、需要跨轮次不漂移的执行期。一次性问答或纯搬运不加载本规程。

## 档位与缓存提效（默认实用档）

- **档位分层**：默认实用档（\`warn-only\`）聚焦真实改动与机械探针，固定 4 问、双视角长评与变异证据按需精简；严格模式（\`enforce\`）或核心契约/缺陷修复再全量执行。
- **探针去重**：插件 \`probe.run\` 是唯一机械裁判；子会话只跑本任务最小局部检查，主会话审查 diff 与探针输出，不重复亲跑同一全量构建/测试命令。
- **共享磁盘简报**：多任务复用的公共接口、目录约定与基线结论只总结一次，写入 \`\${runDir}/shared-context.md\`，后续子会话直接读取，不重复冷读公共代码。
- **日志控肥**：长命令默认重定向日志，只回显最后 30 行与真实退出码，禁止把大段构建日志直吐上下文。

## M1 大文件索引与闭合切片

文件 >800 行，先运行 \`node scripts/symbol-index.mjs <file>\` 定位符号、顶层共享状态与嵌套 handler，再结合全仓调用点按闭合切片（定义 + 共享状态 + 直接调用点）精读；禁止无目的通读无关代码。读到工具返回的 truncated 标记时，必须按行段补读完全部剩余内容再修改或下结论；未补读的内容不得作为证据。证据与日志单文件硬上限 **1.5 MB**（为判官 2 MB 文件上限留余量）：超限必须拆为 \`summary.md\`（≤ 4 KB 索引/摘要）+ \`*.part1.txt\` / \`*.part2.txt\`，或按模块拆分；超限原始日志不得原样交付判官。

## M2 有界写域（不限制只读搜索）

按行为格划分写域：单格只聚焦 1 个可观察行为，写域尽量控制在 1–3 个文件，避免单次塞入 >400 行无关正文。**不限制只读** \`grep\` / 符号搜索次数（不限制次数），查证越充分越好。发现一格过大或跨多职责，必须上报拆格，不得在格内硬塞。

**三域落盘**（唯一判断：合并进主干后还要不要它？）：
- **域 A** 仓库内业务与持久化证据：\`src/\`、\`tests/\`、\`docs/<topic>/\`、\`evidence/<topic>/<taskId>/\`；必须写进当前任务 \`scope\`、不得被 \`.gitignore\` 忽略，随合并保留。
- **域 B** 督导台账 \`\${runDir}\`：仅插件与主会话写，不随 git 合并；路径只用动态锚点 \`\${runDir}\`（\`plugin-data\` 绝对路径 / \`.guard/runs/<runId>\` / \`legacy-docs\`），不得用仓库内固定相对布局替代。
- **域 C** 跨仓 / 外部只读参考：写绝对路径并标注「只读参考，不进本仓交付」，不写入任务 \`scope\`，也不写进探针命令。
- 子会话不写任何台账（\`tasks.json\` / \`state.jsonl\` / \`TASKS.md\` / \`run.json\` / \`tasks/*/notes.md\` / \`review/*\` / \`requests/*\`）：扩范围只在回报里说明，由主会话代写申请。

## M3 固定 4 问未覆盖反查

每格交付必须逐条作答；答「无」需附核查依据（命令、grep 输出或路径）：
1. 非法 / 边界 / 非零退出路径是否覆盖？
2. 全仓是否存在同类逻辑的**第二处实现**（SSOT 核查）？
3. 重试 / 并发 / 冷启是否**幂等**？
4. **兼容路径**：旧数据、无可选服务、其他档位是否仍成立？

## M4 证据审查，禁用总结验收

审查必须核对「格 ID + 红灯失败原文 + 绿灯命令与真实退出码 + diff」四项；禁止只看子会话的文字总结就放行。退出码必须亲跑取得，禁止用管道或 \`tee\` 掩盖 \`$?\`。

评审与申请只落域 B 单层文件：主会话按轮写 \`\${runDir}/review/<taskId>-review-r<n>.md\`（r1、r2 各自成文件，不覆盖上一轮，也不碰插件里程碑独占的 \`round-<n>.md\`）；扩范围由主会话写 \`\${runDir}/requests/scope-<taskId>-<n>.json\`；收尾回归与扫描报告落域 A \`evidence/<topic>/final-regression/\`，域 B 的 \`final-regression/\` 为插件保留、模型不写入。

## M5 多级派发防失真（主→子→孙）

扁平优先：能由主会话并行扇出互斥子任务，就不要套子→孙。**嵌套深度**上限 2（主→子→孙即到顶，孙任务不得再派发）。**审查永不转包**：格由谁持有就由谁亲自验收，不得把验收交给下一级。

**短周期复用与前缀缓存**：同类任务可续派同一可续聊子会话，但单子会话最多连做 2–3 个任务且上下文超过 **50%** 即主动换新（杜绝压缩失真）。派发模板须**静态前缀在前、动态任务在后**：前半段固定放 L0 冻结目标、公共约束与 \`\${runDir}/shared-context.md\`，后半段再放本格 ID、写域与验收，最大化跨子会话 Prefix Cache 命中。

任何派发必须使用 6 项不可变 Brief：
1. 逐字透传 L0 原始目标与硬红线（**禁止二次改写**）；
2. 本格 ID + **输入 / 输出 / 正反例**；
3. 唯一写域（孙任务必须是子任务写域的**真子集**，且**兄弟互斥**）+ **禁止触碰清单**；
4. **关联 SSOT** 函数与调用点；
5. **必跑机械探针**（命令 + 真实退出码）；
6. **固定 4 问反查回报**。

## M6 磁盘真相、里程碑漂移探针与换气

状态以**磁盘**为准：冻结目标 / 机写台账 / 只追加决策；绝不以压缩后的对话记忆复述验收。每个里程碑结束写清「对应格 ID / 是否仍与 L0 一致 / 是否有表外新行为」。单会话上下文超过 **60%**，或每完成 1 个里程碑，主动交接并开干净**新会话**；换气不是换目标。

冷启、换气或宿主重启后按固定三步恢复：① 读 \`\${runDir}/tasks.json\`；② 读域 A \`docs/<topic>/index.md\`（不存在即按不存在继续）；③ 读当前任务 \`\${runDir}/tasks/<taskId>/notes.md\` 与 \`evidence/<topic>/<taskId>/summary.md\`。禁止凭记忆猜路径。

## M7 大文件治理 + SSOT 先行

业务编排文件 >1500 行（纯测试 / 纯类型 / 静态字典豁免）必须登记**拆分**任务。拆分顺序固定：**先抽 SSOT** 共享领域层 → **再拆薄路由** → 拆分批零行为变化；拆分批内禁止顺手改行为。

## M8 双视角审查（含合同盲审）

关键交付必须过两遍审，且必须以**用户端到端需求**为准，**严禁为了过测试而测试**：
1. **实现视角**：看 diff、调用点、错误路径与非零退出；逐项核对跨层参数是否从 UI/入口一路传到最终生效点，不留在接缝处。
2. **合同盲审**视角：不先看实现，只按用户需求和需求判定表逐格反问代码落点、正反例是否成立、是否存在第二套同类实现，并从真实用户视角模拟操作（失败时能否看到真实报错、忽略/完成后是否隐藏或禁用按钮、同屏多实例是否串扰）。
两遍都过才叫过审；任一视角发现问题，打回重做，不在审查里代改。

## M9 矩阵验收（行为变更类任务必做）

先写**需求判定表**：一行一个需求，写清输入 / 状态与期望结果；**期望值不得从实现反推**。每个行为格**至少一正一反**：正例证明功能成立，反例证明**错误实现会变红**；**只写单条**「跑一下能过」的**例子测试不算验收**。**变异证据**：**故意改坏实现**或删掉校验，对应断言必须变红；**不变红的断言是装饰**，必须重写。

凡涉及用户交互、状态机或跨层契约的任务，矩阵必须额外覆盖四类必查项，防止“单层测试全绿但用户一用就坏”：
1. **全状态 × UI/行为矩阵**：穷举所有状态与终态（新建 / 进行中 / 成功 / 失败 / 已忽略等），逐态断言界面可见内容、可读错误原文与按钮禁用状态；
2. **跨层参数端到端追踪**：用户选的每个开关、模型、字段必须有端到端集成断言证明传到了最终生效点（不能只测中间层）；
3. **契约字面一致**：Skill / 文档 / 提示词中列出的 JSON 字段名必须与 Schema 键名交叉断言，禁止手写缩写；
4. **高频交互边界**：可重复出现的组件必测同屏多实例隔离（DOM id / 状态不串扰）；本地持久化必测「写入 → 修改 → 清空」完整往返。

**门控**：纯文档、一次性脚本、纯搬运可声明「**无需矩阵**」并给理由；**行为变更**、**缺陷修复**、接口或契约变更**必须**给矩阵。

## M10 机器快检与轮次仪表盘

每轮结束、宣布完成前先跑两条只读快检；退出码 0 才谈完成：
- \`node scripts/guard-claim-check.mjs --run-dir \${runDir} --task <ID>\`：真「完成声明」、按轮评审、git 只改 scope（预存脏文件按基线豁免、重命名两端都算）、>1500 行拆分阈值、必选门禁未通过即拦截。
- \`node scripts/doc-drift-scan.mjs\`：失效链接、未闭环 TODO/TBD、预算漂移。
红灯按 \`--json\` 报告逐条修，不靠肉眼；脚本零写入，可反复跑。

主会话每轮固定输出 4 行（人类 5 秒看全局）：
1. 本轮完成：改了哪些路径、证据指针。
2. 距目标差距：门禁矩阵「x/y 通过，距目标差距 n」并点名未通过 ID；未声明矩阵写「无矩阵」及理由。
3. 当前卡点：阻塞原因，或「无」。
4. 关键证据路径：\`\${runDir}/...\` 与 \`evidence/...\` 的指针。
这 4 行只引用磁盘证据与真实退出码，不写「大概完成」。

## provider 与边界

- 判据用特征不用点名：对无工具 JSON 请求易返回空文本的 CLI 桥接型 provider，不要用于评审；需要另选时按特征描述（如「另一个 provider 的文本模型」），不写死厂商名。
- 本规程不限制只读搜索次数：需要就继续查，不设次数门。
- 汇总只引用磁盘证据；子会话的「已完成」不是证据。
`

export interface ExecutionSkillRegistration {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  /** Runtime-layer source; the registry fills invocation and provider itself. */
  readonly source: 'runtime'
  readonly content: string
}

/** The exact runtime registration; exported so the gate can pin the copy. */
export function executionSkillRegistration(): ExecutionSkillRegistration {
  return {
    name: EXECUTION_SKILL_NAME,
    description: EXECUTION_SKILL_DESCRIPTION,
    whenToUse: EXECUTION_SKILL_WHEN_TO_USE,
    source: 'runtime',
    content: EXECUTION_SKILL_CONTENT,
  }
}

interface SkillsFace {
  register?(skill: ExecutionSkillRegistration): () => void
}

/**
 * Arm the execution skill whenever the harness composes a skills registry. The
 * injected fiber owns the disposer: unloading the registry withdraws the skill.
 * Every failure mode (absent service, absent register, duplicate name, hostile
 * registry, missing fiber) is swallowed so the redline panel still loads.
 */
export function registerExecutionSkill(ctx: Context): void {
  try {
    ctx.inject(['skills'], (c) => {
      try {
        const skills = c.get('skills') as SkillsFace | undefined
        const register = skills?.register?.bind(skills)
        if (register === undefined) return
        c.effect(() => register(executionSkillRegistration()), 'dsh-context-redline: execution skill')
      } catch {
        // Skill registration is optional; a hostile registry must never take
        // the redline panel down with it.
      }
    })
  } catch {
    // A harness without an injectable fiber simply never mounts the skill.
  }
}

/**
 * Runtime skill: the execution-stage hard rules. The handoff skill turns a
 * conversation into a frozen card; this skill is what the execution session and
 * its children load while doing the work. It is optional — a harness without
 * the `skills` registry simply never mounts it.
 *
 * The body is deliberately short: seven rules, the three directories they write
 * in, the Action Card review-and-fix loop, the single-round self-verification
 * loop with its four-line iteration ledger, and the boundary. Anything that
 * would only work as a self-imposed cap on turns, bytes or output lives in the
 * tests, not in the prose a model must reread every turn.
 *
 * 正文里的 500 / 800 行与 5 轮不是产出上限：它们是用户要的**派发与熔断规则**
 * （改动多大派几个审查子代理、循环几轮后停手），只描述「派谁去审」。
 *
 * 该技能只给模型调用（`invocation.userInvocable === false`）：用户输入 `/` 时
 * 只看到交接技能，由后者指引按需加载本技能。
 */

import type { Context } from '@deepseek-ai/cordis'
import { iterationLedgerHintOf } from '../shared/redline-iteration-ledger'

export const EXECUTION_SKILL_NAME = 'context-redline-execution'

export const EXECUTION_SKILL_DESCRIPTION =
  'Apply the execution-stage hard rules whenever a long-running task, milestone fan-out, or subagent delegation must keep its goal and evidence intact across turns: the main session plans and dispatches, children return short conclusions with on-disk evidence paths, green is verified rather than manufactured, and milestones pass a user-perspective review before they count as done. It also carries the Action Card review-and-fix loop (development, review and repair are independent fresh subagents, and the loop only converges at zero findings) plus the dispatch contract: a child receives the task acceptance and frozen probe commands, self-verifies in the same turn before reporting, and rolls a four-line iteration ledger forward between turns.'

export const EXECUTION_SKILL_WHEN_TO_USE =
  'Use when a task runs long or spans multiple milestones, when the main session fans out subagents, or when the user asks how to keep execution from drifting away from the frozen goal.'

/** 迭代账本四项的人话提示；词表唯一来源在 `shared/redline-iteration-ledger`。 */
const ITERATION_LEDGER_HINT = iterationLedgerHintOf()

export const EXECUTION_SKILL_CONTENT = `# 执行期硬纪律（context-redline-execution）

本技能是**运行时规则**：只写入 \`systemPrompt.context\` 运行时上下文；不修改宿主系统提示词，也不修改工具定义（平台层归 preset 所有）。执行会话与其派出的子会话都按需加载。

适用：长跑、多里程碑、主会话扇出子会话、需要跨轮次不漂移的执行期。一次性问答或纯搬运不加载。

## 七条硬纪律

1. **主会话只规划**：派发子会话、读简短回传与证据路径、审查收口；不亲自干脏活，不把大段代码和试错日志留在主会话。
2. **子会话只回结论**：结论 + 磁盘证据路径（文件 / 行号 / 退出码），不贴大段日志。
3. **严禁凑绿**：不许删有意义的断言，不许用 \`|| true\` 掩盖失败，不许把没验证的说成完成。
4. **如实列缺口**：必须如实列出未解决问题与未覆盖点，不许只报好消息。
5. **状态以磁盘为准**：以 \`tasks.json\` 与证据文件为准，不信记忆。
6. **验收从用户视角挑刺**：里程碑与最终收口接受强模型「用户视角」验收，从用户 / 产品经理视角挑刺，不过就返工。
7. **写域互斥、不扩范围**：一个任务只改它声明的写域；子会话不写台账。

## 三域落盘

- **域 A**（仓库内）：\`src/\`、\`tests/\`、\`docs/<topic>/\`、\`evidence/<主题>/<任务ID>/\`，写进当前任务 scope，随合并保留。
- **域 B**（督导台账 \`\${runDir}\`）：只由插件与主会话写，子会话不写台账。
- **域 C**（跨仓 / 外部）：写绝对路径并标注「只读参考」，不进 scope、不写探针命令。

## 评审与修复闭环（Action Card 必走）

适用：用 Action Card 写功能或改功能时必走；一次性问答、纯搬运不适用。

- **隔离铁律**：开发、审查、修复全部由主会话派发 **fresh \`subagent\`**，**严禁 \`subagent_fork\`**——fork 会继承开发过程，审查者读到的是开发者的自辩，独立审查随即失效。
- **模型选择**：开发、审查与修复子代理默认用 **Action Card 里的执行模型**（连同卡上推荐的推理强度）；换模型或降推理等级必须写明理由，不许静默降级。
- **派审前门禁**：基线 ref 必须可解析（\`git rev-parse\` 退出码 0）、基线 diff 或未跟踪文件清单（\`git status --porcelain\`）非空，且开发已跑完最小/全量验证；编译错误与 lint 低级错不许丢给审查者。
- **审查输入最小集**：审查子代理先加载全局通用 skill \`dsh-code-review\`；主会话只给四样——基线 diff 命令与未跟踪文件清单（\`git status --porcelain\`）、需求原文与判定表、仓库规范文件路径、（复审时）上轮已修与已驳回清单。严禁把开发过程的推理日志或自辩塞给审查者。
- **分片与 Serena**：跨多端（如同时改 host / client / shared，测试目录不单算一端）优先于行数门槛，一律并行派 2 个（代理 A 专审 Spec + Standards，代理 B 专审 Contract-Composition）；未跨多端时，改动 ≤ 500 行且 ≤ 8 文件，派 1 个审查子代理通审三轴，改动 > 800 行并行派 2 个，介于两者之间按改动面判断，判不准就取并行；主会话按轴汇总、不跨轴混排。代码查询按 dsh-code-index → rg → grep / read / AST 三级降级（索引为空先建）；缺任何一级都只是降级，不阻断评审。
- **主会话证据裁决**：报告里每条 P0–P3 都回代码核验真实证据；幻觉或误读驳回并记入已驳回清单（不派修、不计入剩余数）；成立的派发新的修复 \`subagent\`；P0 / P1 / P2 必须先补一条会红的测试，再改实现，最后跑验证。
- **收敛与熔断**：修复后派发新的 fresh 审查 \`subagent\` 复审，循环直到 \`P0=0 P1=0 P2=0 P3=0\`；纯主观品味归 \`Notes\`，不计入 P3、不阻断收敛；最大自动循环 5 轮，超过 5 轮仍未归零就停止自动循环，把剩余项交用户裁决。

## 单轮自验微循环与迭代账本

适用于任何由主会话派发子会话的开发 / 实验任务（评审与修复闭环同样适用）。

- **派发即交底**：派发开发子会话时，把本任务的**验收条目**与**冻结探针命令原话**一并交给它；转述时不许改写命令，也不许用「跑一下测试」代替具体的探针。
- **当前回合内自验闭环**：子会话交差前必须在**当前回合内**跑完探针与关键自测；没全绿、没达标就不许提前交差，要在同一轮里读报错、定位根因、改完重跑，直到自验全过。
- **只回真阻塞**：确实做不下去（缺人类决策、缺权限、探针本身坏了）才回传，并写清卡在哪一步；没试完不许当阻塞回传。
- **不许凑绿**：不许删有意义的断言、改探针或放宽验收来换绿（与第三条同一底线）。
- **四行迭代实验账本**：在本任务笔记 \`\${runDir}/tasks/<任务ID>/notes.md\` 里按「${ITERATION_LEDGER_HINT}」四行滚动记录；每次续跑或换新子会话前先读这份账本，避免换人后失忆重踩旧坑。
- **账本不是免熔断通道**：只改笔记不算进展；续命要靠新的证据、新的命令结果或真实代码改动。

## 边界

- 本技能是运行时规则，不改宿主系统提示词与工具定义。
- 只读搜索不限制次数：查证越充分越好，需要就继续查。
- 代码语义导航（dsh-code-index 优先，三级降级）：在当前工作目录（含隔离 worktree）查符号、引用、影响面优先用 \`dsh-code-index\`；装了但索引为空，先建索引再查；没有它用 \`rg\`；再没有用 \`grep\` / \`read\` / AST 索引。改动跨模块共享导出符号前核对并汇报引用扇出；任何一级缺失只降级、不阻断。
- 判据用特征不用点名：对无工具 JSON 请求易返回空文本的 CLI 桥接型 provider 不要用于评审。
- 汇总只引用磁盘证据；子会话说「已完成」不算证据。
`

export interface ExecutionSkillRegistration {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  /** Runtime-layer source; the registry fills the provider label itself. */
  readonly source: 'runtime'
  readonly content: string
  /**
   * 只给模型调用，不在用户输入 `/` 时露出：执行期纪律由交接技能
   * （`context-redline-handoff`）指引按需加载，用户侧只看到一个插件 skill。
   */
  readonly invocation: { readonly modelInvocable: true; readonly userInvocable: false }
}

/** The exact runtime registration; exported so the gate can pin the copy. */
export function executionSkillRegistration(): ExecutionSkillRegistration {
  return {
    name: EXECUTION_SKILL_NAME,
    description: EXECUTION_SKILL_DESCRIPTION,
    whenToUse: EXECUTION_SKILL_WHEN_TO_USE,
    source: 'runtime',
    content: EXECUTION_SKILL_CONTENT,
    invocation: { modelInvocable: true, userInvocable: false },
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

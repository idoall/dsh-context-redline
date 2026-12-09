/**
 * Runtime skill: the execution-stage hard rules. The handoff skill turns a
 * conversation into a frozen card; this skill is what the execution session and
 * its children load while doing the work. It is optional — a harness without
 * the `skills` registry simply never mounts it.
 *
 * The body is deliberately short: seven rules, the three directories they write
 * in, and the boundary. Anything that would only work as a self-imposed cap on
 * turns, bytes or lines lives in the tests, not in the prose a model must
 * reread every turn.
 */

import type { Context } from '@deepseek-ai/cordis'

export const EXECUTION_SKILL_NAME = 'context-redline-execution'

export const EXECUTION_SKILL_DESCRIPTION =
  'Apply the execution-stage hard rules whenever a long-running task, milestone fan-out, or subagent delegation must keep its goal and evidence intact across turns: the main session plans and dispatches, children return short conclusions with on-disk evidence paths, green is verified rather than manufactured, and milestones pass a user-perspective review before they count as done.'

export const EXECUTION_SKILL_WHEN_TO_USE =
  'Use when a task runs long or spans multiple milestones, when the main session fans out subagents, or when the user asks how to keep execution from drifting away from the frozen goal.'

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

## 边界

- 本技能是运行时规则，不改宿主系统提示词与工具定义。
- 只读搜索不限制次数：查证越充分越好，需要就继续查。
- 代码语义导航（可选增强）：若当前会话存在 Serena MCP（直连或经聚合 hub），优先在当前工作目录（含隔离 worktree）单次激活后用语义符号查询替代整文件通读，改动跨模块共享导出符号前核对并汇报引用扇出；若环境不存在 Serena，直接回退原有 grep / read / AST 索引方案，不阻断。
- 判据用特征不用点名：对无工具 JSON 请求易返回空文本的 CLI 桥接型 provider 不要用于评审。
- 汇总只引用磁盘证据；子会话说「已完成」不算证据。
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

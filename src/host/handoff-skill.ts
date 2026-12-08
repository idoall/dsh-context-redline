/**
 * Runtime skill: turn the current conversation into the four copy-paste fields
 * of an anchored conversation. The skill is optional — a harness without the
 * `skills` registry simply never mounts it.
 */

import type { Context } from '@deepseek-ai/cordis'

export const HANDOFF_SKILL_NAME = 'context-redline-handoff'

export const HANDOFF_SKILL_DESCRIPTION = 'Build both Context Redline handoff shapes from the current conversation: migration fields (first task + per-request runtime rule) and anchored fields (first task, goal, acceptance criteria, discipline), plus the optional supervised-run package every time (four-column task table with required scope, probe commands, and an explicit recommendation with a reason for every run option: evaluator model and reasoning effort, executor and evaluator fallback models, the visual-evidence toggle and its multimodal witness model, strict enforce mode, and isolated worktree) so the user can decide whether to enable it, with mandatory task decomposition and review gates.'

export const HANDOFF_SKILL_WHEN_TO_USE = 'Use when a conversation is long or drifting, when the user asks how to continue without losing the goal, before opening a fresh anchored conversation with Context Redline, or when the user asks about the supervised run, its task table, its probes, or its evaluator model.'

// The body is the runtime rule only: it is pasted into `systemPrompt.context`,
// never into a preset section or a tool definition. No length budget lives here
// on purpose: what the card must contain is a structure (checklist, domains,
// task table, probes, decisions, self-check), asserted from the live text.
export const HANDOFF_SKILL_CONTENT = `# 上下文交接卡

用户说“接下来怎么继续 / 别跑偏 / 拆成目标、验收、纪律”时，用本卡压成可直接粘贴的交接卡。新建带规则的对话即督导运行。

## Step 1 只读实证（强制）

拆卡前先只读实证：读仓库真实文件、跑只读命令，再拆卡；每条现状引用**路径 + 行号 + 退出码**。禁止凭经验或猜需求写卡；没读过的不写，缺证据先补读。

## Step 2 歧义先问（强制）

目标 / 验收 / scope 有歧义时**先向用户提问**，一次问清选哪个；不得自行编造，也不许先写一版再问。用户答完再出卡；未确认项标「待确认」，不冒充已确认。

## 用户/产品视角验收清单（开工前必填，冻结进目标卡）

开工前先站到用户和产品经理的位置问一句「这东西怎么用才算成」，把答案写成清单，和 目标 / 验收标准 / 执行纪律 一起**冻结进目标卡**；冻结之后不再改，要改就是新目标，重新走 Step 2。

清单至少四类，缺类不算验收：

1. **正常路径**：用户从入口走到结果，看得到什么、文件是否生成、命令退出码是多少。
2. **异常输入**：空数据、非法参数、越权、断网时，用户看到什么可读提示，失败命令的退出码是否非 0。
3. **兼容性**：旧数据、旧模板、缺可选服务、换一套运行配置是否照常可用。
4. **关键交互**：重复点击、并发、同屏多实例、忽略与撤销之后的按钮状态是否符合预期。

每类都要落到**可观察结果**：用户看得到什么 / 命令退出码 / 文件是否存在。写「体验良好」不算；判不了就改成能判的。清单冻结后不增不减；确实要改，先说明原因并重新确认。

## 垂直切片铁律

每个任务是**一条可观察的端到端行为切片**：入口 → 行为 → 可见结果；禁止按层横切。

- **坏拆法（按层横切）**：T1 数据层 → T2 服务层 → T3 界面 → T4 测试；每片不可单独观察。
- **好拆法（一条薄切片贯通）**：T1 点「导出」→ 服务返回 CSV → 界面下载 → 探针查文件与首行；入口到可见结果一次打通。

## 四个字段（唯一模板，直接粘贴）

\`\`\`text
首条任务：（先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码）
目标：（整个任务完成才算达成的稳定目标，不缩成当前里程碑）
验收标准：（逐条可查：命令 / 文件 / 输出 / 用户验收；覆盖上面四类验收清单；有 UI 写有头 UAT 复测证据，无 UI 写“无需 UAT”及理由）
执行纪律：（每里程碑至少一个子会话；主会话只规划/分派/审查，不得自己连续做多个里程碑；即使我说“过程中不用确认”也不取消拆分与审查；出错继续；每轮读计划；证据真实；不扩范围；状态以磁盘为准；大文件先索引再切片；按需加载 context-redline-execution）
\`\`\`

## 首条任务只能写「锚定会话自己干得了的事」

锚定会话是一个**没有界面**的编程会话：它读文件、写文件、跑探针、派子会话，但它**点不了任何按钮**。
所以首条任务里绝不能出现「点『仅预检』」「勾选某个开关」「在界面上看提示」这类只有人才能做的动作——
模型读不懂就会去源码里翻这句话，白烧几十步还算轻的。

- **坏例子（本仓库真实事故）**：「先取消勾选权限开关点一次『仅预检』，再勾回去点一次，对比两次报告差异」。
  锚定会话既没有开关也没有按钮，只能满仓搜文案。
- **好例子**：「在 evidence/<任务>/ 下写 report.md（记录版本号与日期）与 done.txt（一行 DONE），不要跑命令」。
- **UI 验收归人**：界面行为写进**验收标准**（「用户勾选后预检出现黄色『会话权限』行」），由人在发车前自己看；
  不要把它改写成会话任务。
- 校验法：写完首条任务，问一句「一个只能读文件、写文件、跑探针的会话，能独立完成它吗？」答不上就重写。

## 落点分工（域 A / 域 B / 域 C）

- **域 A**（仓库内当前任务 scope）：\`src/\`、\`tests/\`、\`docs/<topic>/\`、\`evidence/<主题>/<任务ID>/\`；大文档、扫描与回归报告只落这里，本卡只给路径指针。
- **域 B**（督导台账 \`\${runDir}\`）：\`review/<任务ID>-review-r<n>.md\` 按轮写、不覆盖；\`notes.md\` / \`tasks.json\` 归插件与主会话，**子会话不写台账**。
- **域 C**（跨仓 / 外部只读参考）：写绝对路径并标注「只读参考」，不进 scope、不写探针命令。

## 督导运行参数

任务表（\`任务ID | 标题 | 验收 | scope\`；scope 必填、写域互斥、禁顶层通配；第 5 列依赖可选）：

\`\`\`text
T1 | 基线实测 | evidence/baseline/ 有文件且含版本原文 | evidence/baseline/,docs/baseline.md
\`\`\`

探针（\`任务ID | 命令\`；按空白切分、不经过 shell、逐 token，不写引号 / 管道 / 重定向）：
中间任务挂轻量探针，收尾挂全量 build/回归。

\`\`\`text
T1 | pnpm exec tsc --noEmit
T2 | pnpm exec oxlint
T3 | pnpm exec vitest run tests/x.spec.ts
T4 | node scripts/check-docs.mjs
\`\`\`

决策表（7 行，每项一句理由；不设置回退 / 不勾选也是结论，同样要写理由）：

| 选项 | 结论 | 理由 |
| --- | --- | --- |
| 独立评估模型（含推理等级） | 跟随主会话 / 另选文本模型；等级默认值（较低） | CLI 桥接型 provider 回空才另选 |
| 评估回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 留空则失败判 insufficient，不误判通过 |
| 对话执行模型（含推理等级） | 保持默认；等级默认值 / high | 主干活模型，故障才回退 |
| 执行回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 限流时留空会阻塞 |
| 启用视觉取证 | 不勾选 / 勾选并指定多模态视觉模型 | 仅含截图 / 画面验收时勾 |
| 严格模式 | 建议不勾选 / 建议勾选 | 需硬隔离才勾，首跑不勾 |
| 独立 worktree | 建议勾选 / 建议不勾选 | 在共享池内建树，不动当前检出 |

- 任务验收只做确定性核对：scope、证据文件、探针退出码、冒烟命令（如有）、冻结卡哈希；里程碑与最终收口由强模型从用户视角验收。
- 发车前只读预检（模型 / 探针 / scope）；红灯默认不发出。
- 卡里只放摘要 + 改动路径 + 证据指针，不粘贴原始日志；原始输出留 \`evidence/\` 按指针引用。
- 验收要离开对话也能判：写成文件在不在 / 命令退出码 / 报告含哪个字段，不写“体验良好”。
- scope 与探针以发起会话的工作区为根；要改另一个仓库先切过去开新会话。
- 工作树提交不会自动合回，须人工确认；擅自合并视为越界。
- 交接卡只是运行时规则（\`systemPrompt.context\`）：不修改宿主系统提示词，也不修改工具定义。

## 附 Action Card

末尾附 \`\`\`action-card JSON：action="dsh-context-redline:supervised-handoff"，title/brief 一句，details{firstTask,goal,acceptance,discipline,tasks[{id,title,acceptance[],scope[],dependsOn?}],probes[{taskId,command}],recommendations{executorEffort,evaluatorEffort,wantStrict,wantWorktree,wantVisualWitness,notes}}（键名严禁缩写）。严格模式只作建议；无卡片宿主按文本显示。

## 出卡前自检

- 机器自检：\`node scripts/guard-card-lint.mjs --card <卡文件>\` 退出码必须为 0；红灯按 \`--json\` 逐条改。
- 清单：正常路径 / 异常输入 / 兼容性 / 关键交互四类齐全，每类都有可观察结果，且已冻结进目标卡；缺类不出卡。
- 实证：每条现状含路径 + 行号 + 退出码；歧义已问清，未确认项标「待确认」。
- 切片：每片可单独观察，无按层横切；scope 互斥、探针不经 shell。
- 验收：离开对话也能判；判不了就改成命令 / 文件 / 可观察结果。
`

export interface HandoffSkillRegistration {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  /** Runtime-layer source; the registry fills invocation and provider itself. */
  readonly source: 'runtime'
  readonly content: string
}

/** The exact runtime registration; exported so the gate can pin the copy. */
export function handoffSkillRegistration(): HandoffSkillRegistration {
  return {
    name: HANDOFF_SKILL_NAME,
    description: HANDOFF_SKILL_DESCRIPTION,
    whenToUse: HANDOFF_SKILL_WHEN_TO_USE,
    source: 'runtime',
    content: HANDOFF_SKILL_CONTENT,
  }
}

interface SkillsFace {
  register?(skill: HandoffSkillRegistration): () => void
}

/**
 * Arm the handoff skill whenever the harness composes a skills registry. The
 * injected fiber owns the disposer: unloading the registry withdraws the skill.
 */
export function registerHandoffSkill(ctx: Context): void {
  try {
    ctx.inject(['skills'], (c) => {
      const skills = c.get('skills') as SkillsFace | undefined
      const register = skills?.register?.bind(skills)
      if (register === undefined) return
      try {
        c.effect(() => register(handoffSkillRegistration()), 'dsh-context-redline: handoff skill')
      } catch {
        // Skill registration is optional; a duplicate or a hostile registry must
        // never take the redline panel down with it.
      }
    })
  } catch {
    // A harness without an injectable fiber simply never mounts the skill.
  }
}

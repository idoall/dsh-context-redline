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
// never into a preset section or a tool definition. Its single character budget
// (docs/23 §2.2-4) is asserted from this live length, so the number lives in the
// assertion and the docs — never copied into the prose or this comment.
export const HANDOFF_SKILL_CONTENT = `# 上下文交接卡

用户说“接下来怎么继续 / 别跑偏 / 拆成目标、验收、纪律”时，用本卡压成可直接粘贴的交接卡。新建带规则的对话即督导运行。

## Step 1 只读实证（强制）

拆卡前先只读实证：读仓库真实文件、跑只读命令，再拆卡；每条现状引用**路径 + 行号 + 退出码**。禁止凭经验或猜需求写卡；没读过的不写，缺证据先补读。

## Step 2 歧义先问（强制）

目标 / 验收 / scope 有歧义时**先向用户提问**，一次问清选哪个；不得自行编造，也不许先写一版再问。用户答完再出卡；未确认项标「待确认」，不冒充已确认。

## 垂直切片铁律

每个任务是**一条可观察的端到端行为切片**：入口 → 行为 → 可见结果；禁止按层横切。

- 坏拆法（按层横切）：T1 数据层 → T2 服务层 → T3 界面 → T4 测试；每片都不可单独观察，先完成的片验证不了行为。
- 好拆法（一条薄切片贯通）：T1 点「导出」→ 服务返回 CSV → 界面下载 → 探针查文件与首行；入口到可见结果一次打通。

## 四个字段（唯一模板，直接粘贴）

\`\`\`text
首条任务：（先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码）
目标：（整个任务完成才算达成的稳定目标，不缩成当前里程碑）
验收标准：（逐条可查：命令 / 文件 / 输出 / 用户验收；有 UI 写有头 UAT 复测证据，无 UI 写“无需 UAT”及理由）
执行纪律：（每里程碑至少一个子会话；主会话只规划/分派/审查，不得自己连续做多个里程碑；即使我说“过程中不用确认”也不取消拆分与审查；出错继续；每轮读计划；证据真实；不扩范围；状态以磁盘为准；按需求判定表的行为格矩阵验收（每格正反例+变异证据）；大文件先索引再切片；按需加载 context-redline-execution）
\`\`\`

## 落点分工（域 A / 域 B）

- **域 A**（仓库内当前任务 scope）：\`evidence/<主题>/<任务ID>/\`、\`docs/<topic>/\`；大文档、扫描与回归报告只落这里，本卡只给路径指针。
- **域 B**（\`\${runDir}\`）：\`review/<任务ID>-review-r<n>.md\` 按轮写、不覆盖；\`notes.md\` / \`claim.json\` / \`tasks.json\` 归主会话与插件，**子会话不写台账**。

## 督导运行参数

任务表（\`任务ID | 标题 | 验收 | scope\`；scope 必填、写域互斥、禁顶层通配；第 5 列依赖可选）：

\`\`\`text
T1 | 基线实测 | evidence/baseline/ 有文件且含版本原文 | evidence/baseline/,docs/baseline.md
\`\`\`

探针（\`任务ID | 命令\`；按空白切分、不经过 shell、逐 token，不写引号 / 管道 / 重定向）：

\`\`\`text
T1 | pnpm exec tsc --noEmit
T2 | pnpm exec oxlint
T3 | pnpm exec vitest run tests/x.spec.ts
T4 | node scripts/check-docs.mjs
\`\`\`

决策表（7 行，每项一句理由；不设置回退 / 不勾选也是结论，同样要写理由）：

| 选项 | 结论 | 理由 |
| --- | --- | --- |
| 独立评估模型（含推理等级） | 跟随主会话 / 另选文本模型；等级默认值 / high | CLI 桥接型 provider 回空时才另选 |
| 评估回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 留空则失败判 insufficient，不误判通过 |
| 对话执行模型（含推理等级） | 保持默认；等级默认值 / high | 真正干活的模型，故障才回退 |
| 执行回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 免费池限流时留空会停在阻塞态 |
| 启用视觉取证 | 不勾选 / 勾选并指定多模态视觉模型 | 只在验收含截图/画面时勾，纯文勾了只变慢 |
| 严格模式 | 建议不勾选 / 建议勾选 | scope 明确且要硬隔离才勾，首跑先不勾 |
| 独立 worktree | 建议勾选 / 建议不勾选 | 在共享池内建树，不动当前检出 |

- 回合边界：「## 完成声明」只能由主会话审查子会话产物后亲自写入 \`tasks/<ID>/notes.md\`，禁止子会话代写；写完立刻结束本回合，让督导跑探针、做评估、打检查点并切锚点。
- 发车前督导跑只读预检（模型探活 / 探针可解析 / scope 可写）；红灯默认不发出。
- 声明只写摘要 + 改动路径 + 证据指针，不粘贴原始日志；原始输出留 \`evidence/\` 按指针引用。
- 验收要离开对话也能判：写成文件在不在 / 命令退出码 / 报告含哪个字段，不写“体验良好”。
- scope 与探针以发起会话的工作区为根；要改另一个仓库先切过去开新会话。
工作树提交不会自动合回，须人工确认；擅自合并视为越界。
- 交接卡只是运行时规则（\`systemPrompt.context\`）：不修改宿主系统提示词，也不修改工具定义。

## 产品场景矩阵（至少四类，缺类不验收）

\`\`\`text
类别 | 场景 | 对应探针 / 测试命令 | 必选
正常 | 导出成功生成 CSV | pnpm exec vitest run tests/export.spec.ts | 是
异常 | 空数据导出报可读错误 | node scripts/check-error.mjs | 是
兼容 | 旧版模板仍能打开 | node scripts/check-legacy.mjs | 是
交互组合 | 导出中再次点击被禁用 | node scripts/check-double-click.mjs | 是
\`\`\`

矩阵随卡交付；缺类或某行没有可执行探针，视为未验收。

## 附 Action Card

末尾附 \`\`\`action-card JSON：action="dsh-context-redline:supervised-handoff"，title/brief 一句，details{firstTask,goal,acceptance,discipline,tasks[{id,title,acceptance[],scope[]}],probes[{taskId,command}],recommendations{exec/evalEffort,wantStrict,wantWorktree,wantVisualWitness,notes}}。严格模式只作建议；无卡片宿主按文本显示。

## 出卡前自检

- 机器自检：\`node scripts/guard-card-lint.mjs --card <卡文件>\`退出码必须为 0；红灯按 \`--json\` 报告逐条改，不靠肉眼。
- 场景矩阵：正常 / 异常 / 兼容 / 交互组合四类齐全，每类至少一条可执行探针；缺类不出卡。
- 实证：每条现状都有路径 + 行号 + 退出码。
- 歧义：目标 / 验收 / scope 已问清，未确认项标「待确认」。
- 切片：每片可单独观察，没有按层横切。
- scope / 探针：写域互斥、能在工作区直接执行、不经 shell。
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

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
// never into a preset section or a tool definition. Its two character budgets
// (docs/23 §2.2-4) are asserted from this live length, so the numbers stay in
// the assertions and the docs — never copied into the prose or a second constant.
export const HANDOFF_SKILL_CONTENT = `# 上下文交接卡

当用户说“接下来怎么继续 / 别跑偏 / 帮我把任务拆成目标、验收、纪律 / 我要开新会话”时，用这个技能把当前对话压成一张可直接粘贴的交接卡。

## 输出铁律（不可省略）

- **完整交接卡必须直接输出在当前聊天回复的代码块中**（四字段 + 任务表、探针与选项建议）。
- **一次输出放不下时**：先完整输出四字段代码块并标明「待续」，等用户回复继续后再补任务表、探针与选项建议；禁止省略或只给链接。
- **禁止把完整版写入外部文件而只给「精简版 / 摘要 / 文件链接」**；除非用户要求另存，否则**不要为了交接卡调用 \`write\` 落盘**。
- **工作区一致**：任务表 scope、探针与交付物用**即将发起新会话的那个工作区**的相对路径（探针会在这个目录里执行）；目标在别的仓库就先写「先切到 \`<那个目录>\` 再开新会话」，别让子会话自己 \`git worktree add\` 到外部目录。
- **编号不冲突**：首条任务若说「T1–T5 已完成 / 不要重跑」，新任务表别再从 T1 开始，否则锚点「当前任务」会和首条任务打架。

## Step 1 只读实证（强制）

- 拆卡前先只读实证：读仓库真实文件、跑只读命令，再拆卡；每条现状引用**路径 + 行号 + 退出码**。
- 禁止凭经验或猜需求写卡；没读过的不写，缺证据先补读。

## Step 2 歧义先问（强制）

- 目标 / 验收 / scope 有歧义时**先向用户提问**，一次问清选哪个；不得自行编造，也不许先写一版再问。
- 用户答完再出卡；未确认项标「待确认」，不冒充已确认。

## 垂直切片铁律

- 每个任务是**一条可观察的端到端行为切片**：入口 → 行为 → 可见结果，单独交付能用探针判；禁止按层横切。
- 坏拆法（按层横切）：T1 数据层 → T2 服务层 → T3 界面 → T4 测试；每片都不可单独观察，先完成的片验证不了行为。
- 好拆法（一条薄切片贯通）：T1 点「导出」→ 服务返回 CSV → 界面下载 → 探针查文件与首行；入口到可见结果一次打通。

## 先读再写

1. 读当前对话：最初的目标（不是最近一句话）、已验收 / 已完成、当前阻塞、用户硬约束（路径、技术栈、不能做的事、合规边界）、完成标志（命令 / 文件 / 可观察结果）。
2. 按切片铁律拆成**任务清单**：每个里程碑 / 交付物一个独立任务，写清产出与验收，不要合成“完成整个项目”一个任务。
3. 指另一个 DSH 会话时，让对方先打开或把目标/结论/阻塞贴进来；不要猜。
4. 正文第一行给推荐场景：**情况 A**（需要旧上下文）→「上下文批改」的「开启普通新会话」；**情况 B** →「新建带规则的对话」。示例：\`推荐：情况 A + L2（全托管督导运行）。\`

## 落点分工（本卡是目录页，只给路径指针）

大文档 / 扫描 / 回归报告落仓库内**当前任务 scope**（\`evidence/<主题>/<任务ID>/\` 或 \`docs/<topic>/\`）；本卡只当**目录页**，不把万字正文塞进卡，四字段仍直接输出。

- **主会话评审记录**：\`\${runDir}/review/<任务ID>-review-r<n>.md\`，r1、r2 各自成文件、不覆盖；不碰插件独占的 \`round-<n>.md\`。
- **收尾回归 / 扫描报告**：域 A \`evidence/<topic>/final-regression/\`；\`\${runDir}/final-regression/\` 由插件保留，模型与子会话都不写入（方案 A）。
- **子会话不写台账**：\`notes.md\`、\`claim.json\`、\`tasks.json\` 归主会话与插件。

## 三档护栏（L0 / L1 / L2，与“是否迁移上下文”正交）

- **L2 全托管督导运行**（\`'supervised'\`）：**唯一产品路径**——人给目标 → 出卡 → 发车 → 合并确认；插件自己跑任务表、探针、判官与检查点并按任务提交，**必须给运行参数**：任务表 + 探针 + 七项选项。
- **L0 纯净新会话**（\`'none'\`，「开启普通新会话」默认 L0）：不注册规则、零新增文件；只给一次性问答、短任务与纯迁移。
- **L1 规则 + Side-Eval 护航**（\`'side-eval'\`）：**L1 仅为历史兼容保留，不再推荐**；旧规则卡、旧会话与旧卡片照旧可读可恢复（**界面不再提供 L1 入口**），新任务不要选。仓库零新增文件（勾 DSH 工作树除外），不拆任务表、不自动提交。

正文默认按 L2 写；只有用户明确只要一次性 / 短任务 / 纯迁移时才改推 L0。

## 情况 A：开启普通新会话（迁移旧上下文）

### 首条任务

\`\`\`text
（先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码）
\`\`\`

### 锚点（可选）· 选择「每轮运行时规则」

\`\`\`text
目标：（整个任务完成才算达成的稳定目标）
验收：（可逐条检查的命令 / 文件 / 输出 / 用户验收；有 UI 写有头 UAT 与复测证据，无 UI 写“无需 UAT”及理由）
纪律：（每里程碑至少一任务/子会话；主会话只规划/分派/审查；不得单会话连续做多个里程碑；即使我说“过程中不用确认”也不取消拆分与审查；有头 UAT；出错继续；每轮读计划；证据真实；状态以磁盘为准；按需求判定表的行为格矩阵验收（每格正反例+变异证据）；对照 L0 漂移自检；大文件先索引再切片；按需加载 context-redline-execution）
\`\`\`

### 最终发送全文

确认框按首条任务与保留 / 删除的条目自动拼接。

## 情况 B：新建带规则的对话（不迁移上下文）

### 首条任务

\`\`\`text
（先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码）
\`\`\`

### 目标

\`\`\`text
（整个任务完成才算达成的稳定目标；不要缩成当前里程碑）
\`\`\`

### 验收标准

\`\`\`text
（可逐条检查：任务清单 / 子会话产物 / 主会话审查记录 / 命令 / 文件 / 输出 / 用户验收；有阶段时写“每个里程碑由用户验收后才进入下一阶段”；有 UI 写有头 UAT 复测证据，无 UI 写“无需 UAT”及理由；不得单会话连续完成多个里程碑）
\`\`\`

### 执行纪律

\`\`\`text
（每任务派子会话；主会话只规划/分派/审查；不得单会话连续做多个里程碑；即使我说“过程中不用确认”也不取消拆分与审查；有头 UAT 到无问题；出错继续；每轮读计划；证据真实；不扩范围；状态以磁盘为准；按需求判定表的行为格矩阵验收（每格正反例+变异证据）；对照 L0 漂移自检；大文件先索引再切片；按需加载 context-redline-execution）
\`\`\`

执行会话与子会话按需加载 \`context-redline-execution\` 技能（M1–M9），本卡只给硬条款。

### 督导运行（本卡默认档位 · 每次都贴这一段）

每次都给这一段：新建带规则的对话恒为 L2，迁移弹窗选 L2 时同样适用。督导运行由插件自己推进：任务通过后**它自己提交、打 tag**，没有「只看不改」的档位。贴之前先确认：你接受 \`guard(<runId>): <任务> DONE\` 提交与 \`guard/<runId>/<任务>\` tag；有未提交改动先 \`git stash\`。

#### 任务表（每行四段；scope 必填，代码块内不要放标题行）

\`\`\`text
T1 | 实测 1.6.82 基线 | evidence/baseline/m5/ 有文件；报告含版本原文与 sha256 | evidence/baseline/,docs/x9-1.6.82-baseline.md
T2 | 静态差异与函数定位 | docs/x9-1.6.82-diff.md 存在且含旧→新映射 | docs/x9-1.6.82-diff.md,evidence/dynamic/
\`\`\`

#### 探针（一行一条：任务ID | 命令，代码块内不要放标题行）

\`\`\`text
T1 | test -d evidence/baseline/m5
T2 | grep -q 1.6.82 docs/x9-1.6.82-diff.md
\`\`\`

#### 选项建议（七项都要给结论；每项附一句理由）

\`\`\`text
- 独立评估模型：跟随主会话 / 另选跨 provider 文本模型（理由：……）｜推理等级：使用模型默认值 / High / Max（理由：……）
- 评估回退模型：不设置回退 / 另选跨 provider 文本模型（理由：……）｜等级：使用模型默认值 / High
- 对话执行模型：保持默认 / 另选（理由：……）｜推理等级：使用模型默认值 / High / XHigh（理由：……）
- 执行回退模型：不设置回退 / 另选跨 provider 文本模型（理由：……）｜等级：使用模型默认值 / High
- 启用视觉取证：不勾选 / 勾选并指定多模态视觉模型（理由：……）
- 严格模式：建议勾选 / 建议不勾选（理由：……）
- 独立 worktree：建议勾选 / 建议不勾选（理由：……）
\`\`\`

- 每行格式：\`任务ID | 标题 | 验收（分号分隔）| scope（路径，逗号分隔）[ | 依赖（可选第 5 列；串行省略按顺序依赖上一条，\`-\` 为无依赖）]\`。**scope 必填**：写域互斥，禁顶层通配。
- 督导回合边界：「## 完成声明」**只能由主会话审查子会话产物后亲自写入** \`tasks/<ID>/notes.md\`，**禁止让子会话代写**（否则督导会在审查前就跑探针与评估）；写入后必须**立刻结束本回合**（不派下一个任务），让督导跑探针、做独立评估、打检查点并切换锚点。
- **完成声明 ≤ 4 KB**：「## 完成声明」只写摘要 + 改动路径 + 证据指针（任务 ID / 路径），插件据此生成 \`tasks/<ID>/claim.json\`；**禁止把万字日志、命令全量粘贴进 \`notes.md\`**；历史尝试归 \`attempts\`，原始输出留 \`evidence/\` 按指针引用。
- 验收必须“离开这段对话也能判”：评估器只看冻结目标卡、探针结果、scope 内 diff 与 \`notes.md\`；每条验收写成文件在不在 / 命令退出码 / 报告含哪个字段，不要写“体验良好”“按预期完成”。判官有有界只读查证工具，验收点名文件并给可定位指针。
- 探针按空白切分、**不经过 shell**、参数逐 token：不写引号、管道、重定向；带空格先包脚本。模板：\`pnpm exec tsc --noEmit\`、\`pnpm exec oxlint\`、\`pnpm exec vitest run tests/x.spec.ts\`、\`node scripts/check-docs.mjs\`。发车前 \`guard.preflight\` 只读体检：评估/回退模型 JSON 探活（> 25s 黄灯）、探针可解析、scope 可写性（新目录可写；上级是文件才黄）、视觉一致性；红灯默认不发出。
- **必须明确给出七项选项建议与理由**，不要只贴任务表和探针让用户盲选；「不设置回退」「不勾选」也是结论，同样要写理由。推理等级默认「使用模型默认值」，留空可以，但要写明为什么这个仓库留空没问题：
  - **独立评估模型**：默认「跟随主会话」够用；主会话是 CLI 桥接型 provider（无工具 JSON 请求易回空文本）就必须另选文本模型，否则反复 \`insufficient\`。**不要编造 provider/model 名称**，用角色描述。等级：\`high\` 够，\`max\` 要配回退，不给 \`low\`。
  - **评估回退模型**：评估空文本 / 超时 / 限流时切换；留空则失败按 \`insufficient\` 处理（卡住但不误判通过）。建议给**跨 provider** 文本模型，别让一次空回复停住整个 run。
  - **对话执行模型**：真正干活的模型；换风格或能力选这里，别塞进「执行回退」（回退只在故障时接管）。CLI 桥接型 provider 可做执行、不要做评估：委派留在它自己的 CLI 内，编队页与督导看不到子代理，所以默认用 DSH 原生模型执行，视觉 / 画面任务再显式派给多模态子代理。
  - **执行回退模型**：主执行模型不可用时切换；留空只提示、不切换（运行停在阻塞态）。免费池 / 限流 / 共享额度 → 给**跨 provider** 文本模型；官方付费直连且稳定 → 不设也行。同 provider 的额度 / 鉴权错误切了没用。
  - **启用视觉取证**：只在验收含截图 / UI / 渲染 / 画面证据时勾。对「验收需要视觉、但没拿到 witness」是**确定性否决**（探针与文本评估都过了也判 \`insufficient\`）；纯后端 / 文档任务勾了只会变慢 → 不勾。witness 选**声明支持图片输入**的多模态模型；纯文本模型会 \`UNSUPPORTED_CONTENT\`；它只看本任务改动图片且只列问题，裁决归文本评估器。
  - **严格模式**：拒绝主会话越界写与所有 shell 工具（只能派子会话干活）。scope 明确、需硬隔离 → 勾选；首跑或 scope 还粗 → 先不勾。
  - **独立 worktree**：宿主提供 \`worktrees\` 服务且存在 \`dshHome\` 时，L1 / L2 / 迁移 L2 都走官方 \`worktrees.create\`，在共享 \`.agents/worktrees\` 池内建树，**零新建 \`.guard/worktrees/\` 目录**。只有无 \`worktrees\` 服务的旧宿主才回落兼容模式 \`.guard/worktrees/<runId>\`（历史 run 100% 兼容）。可选**基础分支** \`worktreeFrom\`（来自 \`guard.repo.localBranches\`，**默认当前分支 / \`HEAD\`**）。
  - **完工合并确认**：工作树里的提交**不会自动合回**，必须人工确认。L2 全部任务 \`DONE\` 且 \`completed\` 后，状态卡出现「任务已完成 · 合并确认」区：列出本地分支与「仅复制合并命令」；点目标分支先调只读 \`guard.merge.preview\`，弹**显式二次确认**（源分支 + 短 SHA + 领先提交数；冲突红 / 脏树黄 / 已合并灰；命令预览；并声明「仅本地 \`--no-ff\` 合并；不会 \`git push\`、不会打 \`tag\`、不会发布、不会删源分支或工作树」）；仅 \`canMerge === true\` 可确认，取消零写入。L1 卡**绝不**渲染合并区（只有徽标）；\`worktreeMissing\` 时只读提示，不可合并 / 回滚。
- **运行目录**：任务表 scope 与探针以**运行目录**（发起会话的工作区；勾 worktree 时是那棵树的检出目录）为根；要改另一个仓库就先切过去开新会话，别指望探针跨仓。
- 交接卡只是运行时规则（\`systemPrompt.context\`）：不修改宿主系统提示词，也不修改工具定义。

## 两种场景怎么写

- **首条任务**：第一句写“先读计划，建任务清单，把第一个任务派给子会话”；别让主会话直接写代码。
- **目标**：用户最初要的结果，不是当前步骤；写清最终交付物与项目级成功判据。
- **验收标准**：每条都能执行或观察，区分“已确认 / 未验证”，禁止“体验良好”；**不要把“主会话审查”写成“用户逐任务批准”**（那会把 N 个任务变成 N 次打断）。UI 写有头 UAT 与复测，非 UI 写“无需 UAT”及理由。
- **执行纪律**：至少包含——
  1. **先拆任务**：一个里程碑 / 交付物一个独立任务，至少派一个子会话或团队成员；不得把所有工作合成一个连续任务。
  2. **主会话不直接开发、修改或测试**：只规划、分派、审查；不得自己连续做多个任务 / 里程碑。
  3. 即使我说“过程中不用确认”，拆分与审查也不取消；子会话说“完成”不算通过，主会话必须审查，有问题打回重派，不代改。
  4. **UI / 交互 / 视觉改动必须有头 UAT**：打开真实界面复测到无问题；非 UI 写“无需 UAT”及理由。
  5. 出错时修正、复验、继续原目标；每轮先读计划，完成一项就更新状态与证据。
  6. 汇报节奏：主会话对照验收审查通过一个任务后**直接继续下一个**，不逐任务等用户批准；每完成一个里程碑汇报一次。只有这四种情况**必须**停下来问我：目标或验收要改；实测前提被打破（环境 / 许可 / 需我本人操作）；不可逆或外部副作用；安全或合规冲突。
  7. 不自行扩范围；计划变更先说明并等确认；证据必须是真实命令输出 / 文件 / 截图，不复制未授权素材、不泄露密钥 / 个人信息。

## 出卡前自检（逐项打勾，缺一项不出卡）

- 实证：每条现状都有路径 + 行号 + 退出码，没有凭经验。
- 歧义：目标 / 验收 / scope 已问清，未确认项标「待确认」。
- 切片：每片可单独观察，没有按层横切。
- scope / 探针：写域互斥、可在发起会话的工作区直接执行；验收判不了就改成命令 / 文件 / 可观察结果。
- 预算：正文在治理预算内且不超过目标上限，锚点每段 ≤ 2000 字符；数值只在测试断言与 docs 合同，正文不复写。

## 最后一行

- 情况 A 贴「首条任务」+「锚点」（选「每轮运行时规则」）；情况 B 把四个字段贴进「新建带规则的对话」；默认再贴任务表、探针与七项建议，按 L2 发车、完工走合并确认。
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

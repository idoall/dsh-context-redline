/**
 * Runtime skill: turn the current conversation into the four copy-paste fields
 * of an anchored conversation. The skill is optional — a harness without the
 * `skills` registry simply never mounts it.
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HANDOFF_SKILL_NAME = 'context-redline-handoff'

export const HANDOFF_SKILL_DESCRIPTION = 'Build both Context Redline handoff shapes from the current conversation: migration fields (first task + per-request runtime rule) and anchored fields (first task, goal, acceptance criteria, discipline), plus the optional supervised-run package every time (four-column task table with required scope, probe commands, and an explicit recommendation with a reason for every run option in a decision table) so the user can decide whether to enable it, with mandatory task decomposition and review gates. The recommendation fields are exactly executorEffort, evaluatorEffort, wantVisualWitness, wantWorktree, and notes; strict mode is decided by the host from the card\'s shape, never written into recommendations, and model, fallback and visual-witness choices go only in notes or the decision-table body.'

export const HANDOFF_SKILL_WHEN_TO_USE = 'Use when a conversation is long or drifting, when the user asks how to continue without losing the goal, before opening a fresh anchored conversation with Context Redline, or when the user asks about the supervised run, its task table, its probes, or its evaluator model.'

/**
 * 包根目录：从本模块自己的位置向上找带本包名的 `package.json`。
 *
 * 为什么要找而不是猜层级：构建后本文件在 `lib/`、开发时在 `src/host/`，两者的
 * 相对层级不同；写死 `..` 会在其中一种形态下指到别处——而交接技能注入的必须是
 * **真实存在**的绝对路径（`docs/26` 第 2 条）。
 */
function packageRootOf(): string | null {
  let current = dirname(fileURLToPath(import.meta.url))
  const { root } = parse(current)
  for (;;) {
    const manifest = join(current, 'package.json')
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
        if (pkg.name === HANDOFF_SKILL_PACKAGE) return current
      } catch {
        // 读不出来的清单不是我们的根，继续向上。
      }
    }
    if (current === root) return null
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** 本包在 npm 上的名字；也是判断“这是不是我的根”的唯一依据。 */
const HANDOFF_SKILL_PACKAGE = 'dsh-context-redline'

/**
 * 出卡前自检 CLI 的**真实绝对路径**（`lib/cli/guard-card-lint.js`）。
 *
 * 它是随插件构建的产物，所以一张写给目标仓库的卡也能被检查；技能里绝不能写
 * `scripts/guard-card-lint.mjs` —— 那个文件只存在于插件仓库自己身上。
 *
 * 没构建时返回**预期路径**而不是 `null`：提示里同时给出一句“先构建”，比让模型
 * 面对一个空路径去猜要好。返回值永远是可展示的绝对路径。
 */
export function guardCardLintPath(): string {
  const root = packageRootOf()
  if (root === null) return join(process.cwd(), 'lib', 'cli', 'guard-card-lint.js')
  return join(root, 'lib', 'cli', 'guard-card-lint.js')
}

/** 自检 CLI 是否真的构建出来了（技能提示里的“先构建”只在没构建时出现）。 */
export function guardCardLintBuilt(): boolean {
  return existsSync(guardCardLintPath())
}

// The body is the runtime rule only: it is pasted into `systemPrompt.context`,
// never into a preset section or a tool definition. No length budget lives here
// on purpose: what the card must contain is a structure (checklist, domains,
// task table, probes, decisions, self-check), asserted from the live text.
//
// `{{CARD_LINT}}` 是自检 CLI 绝对路径的占位符：注册时用运行时解析出的真实路径
// 替换（`handoffSkillContentOf`），模板本身不写死任何机器上的路径。
export const CARD_LINT_PLACEHOLDER = '{{CARD_LINT}}'

/**
 * 出卡自检 CLI 的零探针边界（技能正文与 CLI note 共用这一句，避免两处各写一份）。
 *
 * 事实来源：宿主 `guard.preflight` 目前不传 `dryRun`，体检第 6 项默认灰、不执行探针；
 * 模型探活只发生在发车预检（CLI 零模型调用）。旧文案「以发车预检为准」会让人以为
 * 发车预检会自动真跑探针，所以这里把 dryRun:true 的显式条件写死。
 */
export const ZERO_PROBE_BOUNDARY_NOTE = '模型探活发生在发车预检；第 6 项真跑需调用方显式传 dryRun:true（默认灰、不执行）'

export const HANDOFF_SKILL_CONTENT = `# 上下文交接卡

用户说“接下来怎么继续 / 别跑偏 / 拆成目标、验收、纪律”时，用本卡压成可直接粘贴的交接卡。新建带规则的对话即督导运行。

## Step 0 要不要出卡（强制）

四问：会话能否继续？上下文是否与接下来无关？是否跨目录 / 跨 harness / 换人？能否交给子代理自己做？

硬规则：

1. 任何一问不是「确定」，必须停下来问人，不许用默认值继续。
2. 机器建议「其实不用出卡」时必须停下来问，并把成本摆出来（一次会话 + 一次检出 + 一轮评审，对比清一下上下文），用户说了算；机器不许擅自否掉用户的请求。
3. 建议与用户请求一致时不必重复问，但四问的答案写在卡外面，让人一眼能否掉。

Step 0 不能替代 Step 2：四问答「要不要跑这一趟」，Step 2 问「这一趟具体干什么」。

## Step 1 只读实证（强制）

拆卡前先只读实证：读仓库真实文件、跑只读命令，再拆卡；每条现状引用**路径 + 行号 + 退出码**。禁止凭经验或猜需求写卡；没读过的不写，缺证据先补读。

- **代码导航三级降级**：在当前工作目录（含隔离 worktree）查符号、引用、影响面时，优先 \`dsh-code-index\`（\`code_search\` / \`code_refs\` / \`code_change_context\`）；**装了但索引为空，先建一次索引（\`code_index\` action=build）再查**；没有它用 \`rg\`；再没有用 \`grep\` / \`read\`。涉及跨模块共享导出符号的任务，验收里要求汇报引用扇出；三级都不可用时如实写「影响面未算出」，不假装算过，也不阻断。

## Step 2 歧义先问（强制）

出卡前先把没定的事画成一棵树：目标 → 验收 → 每条验收怎么观察。
一轮只问「前沿」——前提已经定了的那些；依赖未定答案的，留到下一轮。
每轮把问题编号，每题给一个推荐答案，措辞让「是」就等于采纳建议。
事实（读文件、跑只读命令）由你自己查，不许拿去问人；只有决定才问人。
事实调研**派人**：把「查某件事」交给一个**全新上下文的子代理**，它只回**结论 + 证据路径（路径、行号、退出码）**；原始抓取内容留在它那边，主对话只留结论——省 token，也让前缀稳定。
领域建模四条（问需求时必须做，缺一条等于没问清）：**术语对质**（同一个词在词表里是不是另一个意思）、**锐化词义**（一个模糊词拆成两个准确的名词）、**编场景逼边界**（拿一个具体边界场景问「算哪个」）、**拿代码对质**（用户说的行为与代码实际行为不一致时，把矛盾摆出来让他选）。
**问不清就不出卡**：上面四条问不下来、或从功能点入口算不出影响面，说明需求还没问清，退回继续问，不许带着模糊开工。
前沿空了 + 用户点头，才出卡；没点头不出卡。
不许编造答案，也不许先写一版再问；写域（\`scope\`）不单开一轮——拼任务表时随该任务的验收一起定。

卡冻结后不再改；未确认项标「待确认」，不冒充已确认。

## 用户/产品视角验收清单（开工前必填，冻结进目标卡）

开工前先站到用户和产品经理的位置问一句「这东西怎么用才算成」，把答案写成清单，和 目标 / 验收标准 / 执行纪律 一起**冻结进目标卡**；冻结之后不再改，要改就是新目标，重新走 Step 2。

清单至少四类，缺类不算验收：

1. **正常路径**：用户从入口走到结果，看得到什么、文件是否生成、命令退出码是多少。
2. **异常输入**：空数据、非法参数、越权、断网时，用户看到什么可读提示，失败命令的退出码是否非 0。
3. **兼容性**：旧数据、旧模板、缺可选服务、换一套运行配置是否照常可用。
4. **关键交互**：重复点击、并发、同屏多实例、忽略与撤销之后的按钮状态是否符合预期。

每类都要落到**可观察结果**：用户看得到什么 / 命令退出码 / 文件是否存在。写「体验良好」不算；判不了就改成能判的。清单冻结后不增不减；确实要改，先说明原因并重新确认。

### 机器可判（硬规则：缺锚点就是体检红灯）

每条验收的**每个从句至少一个可复核锚点**：反引号里的代码/路径/文件名、仓库路径、已知命令（pnpm / node / tsc / vitest…）、\`退出码\`、带单位的数字（\`375px\` / \`5 秒\` / \`2 条\` / \`1%\`）。

- ✗ \`服务端有且仅有一行档案\` → ✓ \`psql -c "select count(*) from birth_profiles"\` 输出 = 1，退出码 0
- ✗ \`要有重试\` → ✓ \`apps/web/src/bazi/birth-profile-client.ts\` 连续 2 次失败后第 3 次成功

体检第 2 项就判这一条（见 \`docs/30-preflight-exam.md\`）：从句里只剩主观词（\`体验流畅\` / \`稳定可靠\`）或一个锚点都没有，贴卡自检直接判红。

**Action Card JSON 的 \`tasks[].acceptance\` 是字符串数组，一个数组元素就是一条验收**：多条验收写成多个数组元素，不要用分号在同一个元素里分条。每个元素**禁止**含 ASCII 的 \`;\`、\`|\`、双引号 \`"\`、反引号与换行（schema 会直接拒绝）。全角 \`；\` 能过 schema，但发车时会按它切分验收（一个元素变两条），所以也不要写；单引号 \`'\` 能过 acceptance schema（只在探针命令里被拒绝）。数组元素里的锚点用路径、已知命令、\`退出码\`、带单位的数字或文件名；Markdown 正文、\`details.acceptance\` 与任务表验收列仍可按 \`；\` 分条并可用反引号锚点。别用 \`，\` 把两件事挤进一句。

## 垂直切片铁律

每个任务是**一条可观察的端到端行为切片**：入口 → 行为 → 可见结果；禁止按层横切。

- **坏拆法（按层横切）**：T1 数据层 → T2 服务层 → T3 界面 → T4 测试；每片不可单独观察。
- **好拆法（一条薄切片贯通）**：T1 点「导出」→ 服务返回 CSV → 界面下载 → 探针查文件与首行；入口到可见结果一次打通。

## 宽重构例外

**一次编辑会打断很多调用点**的机械扩散（改名、换类型、换接口形状）走例外，不切片。

三步固定：

1. expand：新旧并存，一次加好。
2. 迁一批任务：每批写域互不重叠，全部 \`dependsOn\` expand。
3. contract：删旧形态，\`dependsOn\` 所有批次。

必须如实写：contract 早于批次跑，闸机拦不住——写域不重叠就不强制依赖，只能靠 contract 那条探针在执行期变红发现；所以 contract 的验收必须点名「旧形态使用者为 0」。

expand / contract 不是用户可见功能，验收按「非用户可见任务」写：新旧并存 / 旧形态归零 + 探针全绿；不许写「体验良好」这类判不了的话。

## 四个字段（唯一模板，直接粘贴）

\`\`\`text
首条任务：（先读计划；建任务清单并把第一个任务派给子会话；不要直接写代码）
目标：（整个任务完成才算达成的稳定目标，不缩成当前里程碑）
验收标准：（逐条可查：命令 / 文件 / 输出 / 用户验收；覆盖上面四类验收清单；有 UI 写有头 UAT 复测证据，无 UI 写“无需 UAT”及理由）
执行纪律：（每里程碑至少一个子会话；主会话只规划/分派/审查，不得自己连续做多个里程碑；即使我说“过程中不用确认”也不取消拆分与审查；出错继续；每轮读计划；证据真实；不扩范围；状态以磁盘为准；大文件先索引再切片；用 Action Card 开发或改功能时，开发、审查、修复都派 fresh 子代理（禁用 fork），审查修复循环到 P0–P3 全归零、最多 5 轮；按需加载 context-redline-execution）
\`\`\`

## 首条任务只能写「锚定会话自己干得了的事」

锚定会话是一个**没有界面**的编程会话：它读文件、写文件、跑探针、派子会话，但它**点不了任何按钮**。
所以首条任务里绝不能出现「点『仅预检』」「勾选某个开关」「在界面上看提示」这类只有人才能做的动作——
模型读不懂就会去源码里翻这句话，白烧几十步还算轻的。

- **坏例子（本仓库真实事故）**：「先取消勾选权限开关点一次『仅预检』，再勾回去点一次，对比两次报告差异」。
  锚定会话既没有开关也没有按钮，只能满仓搜文案。
- **好例子**：「在 evidence/<任务>/ 下写 report.md（记录版本号与日期）与 done.txt（一行 DONE），不要跑命令」。
- **UI 验收归人**：界面行为写进**验收标准**（「用户勾选后预检出现黄色『会话权限』行：evidence/preflight.md 含 permission.ledger」），由人在发车前自己看；
  不要把它改写成会话任务。
- 校验法：写完首条任务，问一句「一个只能读文件、写文件、跑探针的会话，能独立完成它吗？」答不上就重写。

## 落点分工（域 A / 域 B / 域 C）

- **域 A**（仓库内当前任务 scope）：\`src/\`、\`tests/\`、\`docs/<topic>/\`、\`evidence/<主题>/<任务ID>/\`；大文档、扫描与回归报告只落这里，本卡只给路径指针。
- **域 B**（督导台账 \`\${runDir}\`）：\`review/<任务ID>-review-r<n>.md\` 按轮写、不覆盖；\`notes.md\` / \`tasks.json\` 归插件与主会话，**子会话不写台账**。
- **域 C**（跨仓 / 外部只读参考）：写绝对路径并标注「只读参考」，不进 scope、不写探针命令。

## 督导运行参数

任务表（\`任务ID | 标题 | 验收 | scope\`；scope 必填、写域互斥、禁顶层通配；第 5 列依赖可选）：

\`\`\`text
T1 | 基线实测 | evidence/baseline/ 有文件且含版本原文；docs/baseline.md 写清基线与命令 | evidence/baseline/,docs/baseline.md
\`\`\`

**上一轮已有、这一轮要用的产物**（别的检出/工作树里的脚本、模板、数据）不要写进散文，
写成该任务的 \`carryIn\`：\`tasks[].carryIn = [{ "from": "<来源文件绝对路径>", "path": "<运行目录内的相对落点>" }]\`。
落点会自动计入该任务写域、发车后只读复制到运行目录、完工时可随任务提交；
探针指向它就是「发车后由该任务引入」，不会被判成“脚本不存在”。
来源必须是绝对路径、常规文件（不是符号链接）；落点不能含 \`..\`、不能是绝对路径、不能进 \`.git/\`。

**引入只做新增**：落点在基线（发车后检出的那个提交）里**已经存在**的文件不能靠 \`carryIn\` 替换——
落点已存在且内容不同时发车会被直接拒绝。要改基线里已有的文件，就把它写进该任务的 \`scope\` 就地改；
确实要拿上一轮改过的版本，先把上一轮分支的改动合进基线再发车。

探针（\`任务ID | 命令\`；按空白切分、不经过 shell、逐 token，不写引号 / 管道 / 重定向）：
中间任务挂轻量探针，收尾挂全量 build/回归。

\`\`\`text
T1 | pnpm exec tsc --noEmit
T2 | pnpm exec oxlint
T3 | pnpm exec vitest run tests/x.spec.ts
T4 | node scripts/check-docs.mjs
T5 | pnpm --filter web run verify:web
\`\`\`

- \`pnpm --filter <pkg> <script>\`：\`<pkg>\` 是过滤条件，脚本名照常从该子包的 \`package.json\` 核对。
- 写域重叠的两个任务，如果确实是一前一后，就给后者写 \`dependsOn\`；**没有依赖**的并发写域重叠会被拦下。

决策表（6 行，每项一句理由；不设置回退 / 不勾选也是结论，同样要写理由）：

| 选项 | 结论 | 理由 |
| --- | --- | --- |
| 独立评估模型（含推理等级） | 跟随主会话 / 另选文本模型；等级默认值（较低） | CLI 桥接型 provider 回空才另选 |
| 评估回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 留空则失败判 insufficient，不误判通过 |
| 对话执行模型（含推理等级） | 保持默认；等级默认值 / 复杂或实验型任务 high 或 max | 主干活模型，故障才回退 |
| 执行回退模型 | 不设置回退 / 另选跨 provider 文本模型 | 限流时留空会阻塞 |
| 启用视觉取证 | 不勾选 / 勾选并指定多模态视觉模型 | 仅含截图 / 画面验收时勾 |
| 独立 worktree | 建议勾选 / 建议不勾选 | 在共享池内建树，不动当前检出 |

- 推荐 \`executorEffort\` 要与任务难度一致：普通改动跟随模型默认；跨端重构与多轮实验/调优建议 \`high\`，长链路实验或大改建议 \`max\`；目录里没有该等级就不写，绝不发明一个。
- 任务验收只做确定性核对：① 改动不出本任务声明的 scope；② 验收项点名的证据文件存在且非空（删除类条目不查存在性）；③ 探针由插件自己跑，本轮执行或沿用的最近一次结果全为 0（工作区没变的重复审计沿用上一轮结论，不重跑）；④ 卡上声明的项目冒烟命令在本次审计里通过，退出码为 0；⑤ 冻结卡哈希未变（冻结的探针定义一并核对）；⑥ \`evidence/\` 之外至少一条真实改动，\`kind:'docs'\` 的任务只许 \`.md\` 与 \`evidence/\`；一处也没改、diff 为空时不在这里判红，判定权归探针与验收文件。里程碑与最终收口由强模型从用户视角验收。
- **必须写 \`costEstimate\`**：\`details.costEstimate\` 写一句量级（例如「约 25 万 tokens / 半天」），最长 200 字。缺它体检第 7 项直接红；它**不设上限、不影响发车预算**，只是让人在发车前判断值不值。
- 发车前只读预检升级成 **体检 8 项**（清单与判法见 \`docs/30-preflight-exam.md\`）：目标可读 / 验收可机器判 / 写域可写 / 依赖现在就有 / 无人工或 CI 动作 / 自动检查真跑 / 有成本量级 / 判据同源；**有红不发车**，黄与灰不阻塞发车。模型贴卡前必须跑自检 CLI（\`--json-card\`）：它先验 schema，再跑与发车口**同源**的这 8 项 —— 红灯在贴出之前直接点名并退出 1（不许贴），黄灯逐条 ⚠ 提醒但退出 0（黄 = 无法确认，只提醒、不阻断贴卡与发车，与发车门只拦红一致）。
- 卡里只放摘要 + 改动路径 + 证据指针，不粘贴原始日志；原始输出留 \`evidence/\` 按指针引用。
- 验收要离开对话也能判：写成文件在不在 / 命令退出码 / 报告含哪个字段，不写“体验良好”。
- scope 与探针以**发车后的运行目录**为根判定（目标基线 ∪ carryIn 引入 ∪ 前置/本任务新建）；
  要改另一个仓库先切过去开新会话；要搬另一个检出的既有文件，用 \`carryIn\`。
- 工作树提交不会自动合回，须人工确认；擅自合并视为越界。
- 交接卡只是运行时规则（\`systemPrompt.context\`）：不修改宿主系统提示词，也不修改工具定义。

## 附 Action Card

末尾附 \`\`\`action-card JSON：action="dsh-context-redline:supervised-handoff"，title/brief 一句，details{firstTask,goal,acceptance,discipline,costEstimate,tasks[{id,title,acceptance[],scope[],dependsOn?,kind?,carryIn?[{from,path}]}],probes[{taskId,command}],recommendations{executorEffort,evaluatorEffort,wantWorktree,wantVisualWitness,notes}}（键名严禁缩写）。严格模式由系统按卡片形状判定，不要写进建议；无卡片宿主按文本显示。

\`kind\` 可选：\`behavior\`（缺省）改行为、\`refactor\` 只重构不改行为且至少一条探针、\`docs\` 只出文档与证据（每一处改动只能是 \`.md\` 或落在 \`evidence/\` 里）、\`experiment\` 实验/调优（允许多轮对比调参，每轮把假设与实测记入笔记与证据，且至少一条探针验证）；\`refactor\` 默认不改 \`tests/**\`（非要动就把那些文件写进该任务 \`scope\`，并在验收里写清为什么——典型是改名波及调用点）；声明类型不是放行条。

**贴进回答之前必须自检这一段 JSON**：先写到临时文件，跑 \`node ${CARD_LINT_PLACEHOLDER} --json-card <json文件> --root <目标仓库>\`，退出码 0 才贴。宿主对解析失败的块是**静默丢弃**的（不报错、不通知你），少一个 \`}\` 就等于没出卡 —— 2026-12-09 一张卡因此被同一个会话连写两次都没人知道。

## 出卡前自检

- **Action Card 唯一必跑门**：\`node ${CARD_LINT_PLACEHOLDER} --json-card <json文件> --root <目标仓库>\` 退出码必须为 0。
  报 \`card.json.syntax\` 会给出行号、列号与附近内容，照着补；报 \`card.json.schema\` 是字段形状不对（键名、类型、计划冲突）。
  schema 过了还会跑**与宿主 \`guard.preflight\` 同源**的判定：体检 8 项 + 计划一致性（写域/依赖/引入来源可读性/引入落点在基线是否已存在且内容不同/本机大小写语义）。红/黄逐条点名（\`cost.estimate\` / \`acceptance.machine\` / \`carryIn.from.missing\` / \`carryIn.landing.conflict\` / \`carryIn.path.conflict\` 这类问题码）并各给一句怎么改：红灯退出码 1；黄灯逐条 ⚠ 提醒、退出码仍是 0（黄 = 无法确认，只提醒、不阻断贴卡与发车，与发车门只拦红一致）。
  这一步**零模型调用**：不探活模型、不执行探针；${ZERO_PROBE_BOUNDARY_NOTE}。
  宿主对非法 JSON **静默丢弃整块**，所以这一步不是可选的：不验就等于赌自己没写错括号。
  发车时在卡上选定基础分支（载荷里的 \`worktreeFrom\`，不是卡片字段：\`details\` 的 strict schema 不接受 \`worktreeFrom\`，它由人在发车时选择，或由人告诉模型基线）后，用同一个分支值重新自检：\`--base <分支>\`。引入落点按**那棵树**核对，不加就是按 \`HEAD\` 核对，两者不是同一份基线。
- **旧 Markdown 卡兼容路径（可选，不是 Action Card 出卡门）**：只有还在出旧 Markdown 卡（四个字段 + 任务表 + 探针 + \`## 产品场景矩阵\`）时，才用 \`node ${CARD_LINT_PLACEHOLDER} --card <卡文件> --root <目标仓库>\` 自检，红灯按 \`--json\` 逐条改；它不跑体检 8 项（缺成本量级、验收不可机器判这类问题它不报），仍要求旧 Markdown 卡的四个字段 / 任务表 / 探针 / 产品场景矩阵章节。Action Card 出卡不需要、也不要求跑这条命令。
  （这个路径随插件安装位置解析；若提示文件不存在，说明插件尚未构建，先在插件目录运行 \`pnpm run build\`。也可以从 stdin 读卡，或 \`--tasks\` / \`--probes\`。）
- 验收里点名的写入路径必须在该任务写域内；「只读参考 / 禁止修改 X」这类约束不算写入，不需要进写域。
- 清单：正常路径 / 异常输入 / 兼容性 / 关键交互四类齐全，每类都有可观察结果，且已冻结进目标卡；缺类不出卡。
- 实证：每条现状含路径 + 行号 + 退出码；歧义已问清，未确认项标「待确认」；任何任务都要有 \`evidence/\` 之外的真实改动（diff 为空不算违规：这条挡的是只拿证据冒充产出）。
- 切片：每片可单独观察，无按层横切；scope 互斥、探针不经 shell。
- 验收：离开对话也能判；判不了就改成命令 / 文件 / 可观察结果。
`

export interface HandoffSkillRegistration {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  /** Runtime-layer source; the registry fills the provider label itself. */
  readonly source: 'runtime'
  readonly content: string
  /**
   * 两个入口都开：用户输入 `/` 时先看到交接卡，模型也可以自行按需加载。
   * 显式声明而不是依赖注册表默认值——默认值一变，用户就找不到交接卡了。
   */
  readonly invocation: { readonly modelInvocable: true; readonly userInvocable: true }
}

/**
 * 把模板里的占位符换成运行时解析出的 CLI 绝对路径。
 *
 * 为什么不直接在模板里拼：模板是“卡应该长什么样”的冻结文案（测试逐条钉住），
 * 路径是机器事实；两者混在一起，任何一次安装位置变化都会让文案跟着漂移。
 */
export function handoffSkillContentOf(lintPath: string): string {
  return HANDOFF_SKILL_CONTENT.split(CARD_LINT_PLACEHOLDER).join(lintPath)
}

/** The exact runtime registration; exported so the gate can pin the copy. */
export function handoffSkillRegistration(): HandoffSkillRegistration {
  return {
    name: HANDOFF_SKILL_NAME,
    description: HANDOFF_SKILL_DESCRIPTION,
    whenToUse: HANDOFF_SKILL_WHEN_TO_USE,
    source: 'runtime',
    content: handoffSkillContentOf(guardCardLintPath()),
    invocation: { modelInvocable: true, userInvocable: true },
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

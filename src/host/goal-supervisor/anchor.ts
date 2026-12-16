/**
 * Two runtime surfaces, and the reason they are separate.
 *
 * 1. **The frozen goal card** (`frozenCardText`) is injected ONCE as a
 *    `systemPrompt.section`. It is the full goal / acceptance / discipline text,
 *    never clipped and never rewritten, so the provider's prefix cache can reuse
 *    it for the whole run.
 * 2. **A navigation message** (`renderNavigation`) is appended to the END of the
 *    conversation, and only twice per task: when the active task switches, and
 *    when a deterministic acceptance rejects the current one. It names the task,
 *    says what to do next, and points at file paths instead of copying content.
 *
 * What this module deliberately does NOT do any more: rebuild a state block on
 * every step and re-send it through `systemPrompt.context`. That byte stream
 * changed on every turn (probe counters, progress lines), so it invalidated the
 * cached prefix each step and burned the context window for no information.
 *
 * ── 证据路径来自任务本身，而不是某个约定 ─────────────────────────────────
 * 任务的证据目录过去一律拼成 `evidence/<id>/<id>/`，不管任务承诺了什么。验收
 * 检查读的是验收条目**点名**的路径（判据只有一份，在
 * `shared/redline-acceptance-paths`），于是导航可能指向检查根本不看的目录。
 * {@link evidenceDirsOf} 从同一个读取器派生指针，一个事实而不是两个。
 */

import type { GuardState, GuardTask } from './schema'
import { acceptanceEvidenceRefsOf, type AcceptanceEvidenceRef } from '../../shared/redline-acceptance-paths'
import { taskKindNoteOf } from '../../shared/redline-card-plan'
import { iterationLedgerHintOf } from '../../shared/redline-iteration-ledger'
import { MILESTONE_REWORK_LIMIT, runningTasks } from './loop'

/** 一条在途任务的冻结探针：id + 命令原话（非命令型探针只有 id 指针）。 */
export interface AnchorProbeCommand {
  readonly taskId: string
  readonly id: string
  /** 冻结的探针命令（命令型探针才有；缺省 = 只给 id 指针，绝不编一条命令）。 */
  readonly command?: string
  /**
   * 这条探针在冻结文件里是 `enabled: false`（审计会跳过它）。
   *
   * 禁用只影响「跑不跑」，不影响「有没有声明」：所以这里单给一个标记，让渲染把
   * 它整条滤掉，而不是退化成一条 id 指针或一条永远不会被验收的命令。
   */
  readonly disabled?: boolean
}

/** Where the run's record files live; only the model-visible label is needed. */
export interface AnchorRenderOptions {
  /** Directory the guarded session runs in: probes and task scopes resolve here. */
  readonly cwd?: string
  /** Path label of the run directory (`docs/guard/<id>`, `.guard/runs/<id>` or an absolute root). */
  readonly runDir?: string
  /**
   * 在途任务的冻结探针命令。
   *
   * 调用方从发车时冻结的 `probes/<任务>.json` 读出后传进来（`attach` 是唯一生产
   * 调用方）；渲染本身仍是纯函数、不读盘。省略 = 只渲染任务声明过的探针 id。
   */
  readonly probes?: readonly AnchorProbeCommand[]
}

/** Why a navigation message was appended. */
export type NavigationReason = 'switch' | 'rejected'

/**
 * The frozen goal card, verbatim.
 *
 * One function so the mount, a restart and any test all produce byte-identical
 * text: a single changed byte costs the whole cached prefix.
 */
export function frozenCardText(state: Pick<GuardState, 'goal' | 'acceptance' | 'discipline'>): string {
  return `目标：${state.goal}\n\n验收：${state.acceptance}\n\n纪律：${state.discipline}`
}

/**
 * 这个任务**自己的验收**指向的目录。
 *
 * 与验收检查共用同一个读者（`shared/redline-acceptance-paths`），所以「告诉子会话
 * 往哪写」与「审计往哪看」是同一个目录，不会各说一套。空数组表示验收没有点名任何
 * 文件——这时不凭空造一个证据目录。
 *
 * 没有 `/` 的声明（`REPORT.md`）落在**仓库根目录**，它的目录就是空串：这一项要保留
 * （渲染成「仓库根目录」），因为把它丢掉正是「验收明明点了名，导航却说没点名任何文件」
 * 的成因。
 */
export function evidenceDirsOf(task: GuardTask): string[] {
  const dirs = new Set<string>()
  for (const ref of evidenceRefsOf(task)) {
    // 写域里解析得到的文件是“改”，不是“造证据”：导航不该叫子会话在源码目录里新建文件。
    if (ref.scopedPath !== undefined) continue
    const slash = ref.token.lastIndexOf('/')
    if (slash < 0) continue
    dirs.add(ref.token.slice(0, slash + 1))
  }
  // 根目录文件（`REPORT.md`）没有任何 `/`：它的目录就是根目录，用 `''` 表示。
  if (evidenceRootFilesOf(task).length > 0) dirs.add('')
  return [...dirs].sort()
}

/** 任务验收里点名的第一个目录；一个都没点名就是 `undefined`。 */
export function evidenceDirOf(task: GuardTask): string | undefined {
  return evidenceDirsOf(task)[0]
}

/**
 * 验收点名的「仓库根目录文件名」：没有 `/`，但确实是文件名（`REPORT.md`）。
 *
 * 口径与审计同一张（`shared/redline-acceptance-paths` 的 `acceptanceRootFileNamesOf`）：
 * 导航必须如实说「验收点名了 REPORT.md」，但不能自己发明第三条规则。过去这里有一条
 * 只属于导航的正则（扩展名以字母开头、2–8 位，**含 `.js`**），于是「用 Node.js 实现
 * 导出」在审计侧不是文件、在导航侧却成了「要写到仓库根目录的 Node.js」—— 子会话照做
 * 就造出一个不在写域里的文件，然后因为「越界改动」被打回（评审 P1-1）。
 *
 * 收窄的理由仍在那一份里：白名单只收真正作为产出出现的扩展名，`e.g`、`v0.10.0`、
 * `1.2.3` 因此不会被误认成文件。
 */
export function evidenceRootFilesOf(task: GuardTask): string[] {
  const files = new Set<string>()
  for (const ref of evidenceRefsOf(task)) {
    if (ref.scopedPath !== undefined) continue
    if (ref.token.includes('/')) continue
    files.add(ref.token)
  }
  return [...files].sort()
}

/** 本任务真正欠下的证据文件；判定只有一份（`acceptanceEvidenceRefsOf`，scope 感知）。 */
function evidenceRefsOf(task: GuardTask): AcceptanceEvidenceRef[] {
  return task.acceptance.flatMap(item => acceptanceEvidenceRefsOf(item, task.scope))
}

/** Where one task's free-form notes live inside the run directory. */
function notesPathOf(task: GuardTask, runDir: string): string {
  return `${runDir}/tasks/${task.id}/notes.md`
}

/**
 * 一个任务唯一那条证据指引：验收点名的目录（或如实的「没有」）。
 *
 * 根目录声明渲染成「仓库根目录（文件名）」，指引依然精确——「没点名任何文件」这句话
 * 只留给验收真的没有点名任何文件的任务。
 */
function evidenceLineOf(task: GuardTask, runDir: string): string {
  const dirs = evidenceDirsOf(task)
  const notes = notesPathOf(task, runDir)
  // 账本格式只有一份词表（`shared/redline-iteration-ledger`）：执行纪律技能里写的是
  // 同一组字段，这里只把它原样提醒一次。
  const ledger = `（按「${iterationLedgerHintOf()}」四行滚动记录）`
  if (dirs.length === 0) {
    return `- ${task.id}：验收没有点名任何文件，不需要额外造证据；确实要落文件就放在允许改的路径里。笔记：${notes}${ledger}`
  }
  const files = evidenceRootFilesOf(task)
  // `''` 是仓库根目录：写成路径会变成一句不像话的空串，所以换成中文说法，
  // 并把根目录下被点名的文件名一并列出（否则读者仍不知道要落哪个文件）。
  const targets = dirs.map(dir => (dir === ''
    ? `仓库根目录${files.length === 0 ? '' : `（${files.join('、')}）`}`
    : dir))
  return `- ${task.id}：把验收点名的文件写到 ${targets.join('、')}；笔记：${notes}${ledger}`
}

/**
 * 在途任务各自的冻结探针：直接给命令，不给输出。
 *
 * 探针命令来自发车时冻结的 `probes/<任务>.json`，由调用方传进来；没传命令时只列
 * 任务声明过的 id（指针），绝不根据任务表或验收文字编一条命令。单任务与并行都走
 * 这一份：并行时每条任务一行，读者不用在长句里找"哪条属于谁"。
 */
function probeLinesOf(tasks: readonly GuardTask[], probes: readonly AnchorProbeCommand[]): string[] {
  const disabled = new Set(
    probes.filter(probe => probe.disabled === true).map(probe => `${probe.taskId}\u0000${probe.id}`),
  )
  // 只保留「还有至少一条有效探针」的任务：整条任务的探针都被禁用时，它和没声明
  // 探针的任务一样，不该在导航里占一行。按 taskId + id 配对，避免两条任务同名
  // 探针互相误伤。
  const declared = tasks
    .map(task => ({ task, ids: task.probes.filter(id => !disabled.has(`${task.id}\u0000${id}`)) }))
    .filter(item => item.ids.length > 0)
  if (declared.length === 0) return []
  const byTask = new Map<string, string[]>()
  for (const { task, ids } of declared) {
    const commands = new Map<string, string | undefined>()
    for (const probe of probes) {
      if (probe.taskId === task.id) commands.set(probe.id, probe.command)
    }
    byTask.set(task.id, ids.map((id) => {
      const command = commands.get(id)
      return command === undefined || command.trim() === '' ? id : `${id} | ${command.trim()}`
    }))
  }
  // 单任务 vs 并行按**在途任务数**判，不按「声明了探针的任务数」判：并行批次里只有
  // 一条任务带探针时，读者仍要能看出这条属于哪条任务。
  if (tasks.length === 1) {
    const sole = tasks[0]
    return [`本任务冻结探针：${(byTask.get(sole.id) ?? []).join('；')}`]
  }
  return [
    '各任务冻结探针：',
    ...declared.map(({ task }) => `- ${task.id}：${(byTask.get(task.id) ?? []).join('；')}`),
  ]
}

/**
 * 派发时必须交底的那一句：把验收与冻结探针原话交给子会话，让它当前回合内自验闭环。
 *
 * 单独抽出来是因为它有四个宿主句（切换 / 无失败记录的打回 / 补缺项 / 按原因改），
 * 四处各写一遍就会在某一次改动后只剩三处更新。
 */
const SELF_VERIFY_STEP = '派发时把本任务验收与上面列出的冻结探针命令一并交给子会话（有哪条就给哪条，命令原话不改写），让它在当前回合内跑完探针与关键自测、同一轮里读到报错就改并重跑，直到自验全过再交差（没全绿不许提前交差）'
const RETRY_STEP = `下一步：让子会话只补上面「差这一项」，只改允许改的路径里的真实代码；${SELF_VERIFY_STEP}；不要为了变绿去删测试或改探针。改完等我再跑一遍。`
const REASON_STEP = `下一步：让子会话按上面「没过」那条的原因改（原因里已经写了怎么改）；${SELF_VERIFY_STEP}；不要为了变绿去删测试或改探针。改完等我再跑一遍。`
/**
 * 「只能由发车人处理」的下一步：说给发车人，不是子会话。
 *
 * 子会话改不了冻结卡，也改不了运行目录里的探针文件；叫它「只补这一项」只会让它去补
 * 一个它碰不到的项（review-2 新发现 4 / review-4 W1）。
 *
 * 措辞故意不点具体原因：走到这一位的事实不止一类（卡被改动、探针文件读不到、形状
 * 不对），原因逐字写在紧邻的「没过」那一行里，这里再抄一份就只会对其中一类成立。
 * 也不说「已停」：审计仍会一轮轮跑，没有任何代码真的停机，这是没有兜底的承诺
 * （review-3 T1）。
 */
const humanOnlyStepOf = (taskId?: string): string => `${taskId === undefined ? '下一步' : `下一步（${taskId}）`}：这条打回不是子会话能补的，等发车人处理（按上面「没过」那条说的做），处理完再继续。`

/** 一条打回的「下一步」：多条打回时点名是哪条任务，单条时与旧文案逐字相同。 */
function retryStepOf(taskId: string | undefined): string {
  return taskId === undefined
    ? RETRY_STEP
    : `下一步（${taskId}）：让子会话只补上面 ${taskId} 那条「差这一项」，只改允许改的路径里的真实代码；${SELF_VERIFY_STEP}；不要为了变绿去删测试或改探针。改完等我再跑一遍。`
}

function reasonStepOf(taskId: string | undefined): string {
  return taskId === undefined
    ? REASON_STEP
    : `下一步（${taskId}）：让子会话按上面 ${taskId} 那条「没过」的原因改（原因里已经写了怎么改）；${SELF_VERIFY_STEP}；不要为了变绿去删测试或改探针。改完等我再跑一遍。`
}

/**
 * The navigation message: pointers, not content.
 *
 * It is short on purpose. Everything a model needs to re-read is already on
 * disk, and copying it here would both waste tokens and go stale — so the
 * message names the one task, the two or three paths that matter, and (on a
 * 或打回）具体哪几项检查没过。只用平实句子：读它的是主会话，每一行都得让它
 * 能直接照做。
 */
export function renderNavigation(
  state: GuardState,
  reason: NavigationReason,
  options?: AnchorRenderOptions,
): string {
  const runDir = options?.runDir === undefined || options.runDir.trim() === ''
    ? `docs/guard/${state.runId}`
    : options.runDir.trim()
  const tasks = runningTasks(state)
  const lines: string[] = [
    reason === 'switch'
      ? '【督导导航 · 任务切换】'
      : '【督导导航 · 验收打回】',
  ]
  if (tasks.length === 0) {
    lines.push('当前没有在途任务：等督导收尾，不要自己再派新任务。')
    return lines.join('\n')
  }
  const sole = tasks[0]
  if (tasks.length === 1) {
    // 声明了非 behavior 的任务在这里就要看到自己的类型：否则它要到被打回时才知道
    // 「这条任务只该写文档与证据」（`TASK_KIND_LABELS` 那份口径）。behavior 是缺省
    // 读法，不显示，旧消息逐字不变。
    const soleNote = taskKindNoteOf(sole)
    lines.push(`当前任务：${sole.id} | ${sole.title}${soleNote === '' ? '' : ` | ${soleNote}`}`)
    if (sole.acceptance.length > 0) lines.push(`本任务验收：${sole.acceptance.join('；')}`)
    if (sole.scope.length > 0) lines.push(`本任务允许改：${sole.scope.join('、')}`)
  } else {
    lines.push(`并行在途 ${tasks.length} 条：${tasks.map(task => task.id).join('、')}`)
    for (const task of tasks) {
      const note = taskKindNoteOf(task)
      lines.push(`- ${task.id} | ${task.title}${note === '' ? '' : ` | ${note}`} | 允许改：${task.scope.join('、') || '（未声明）'}`)
    }
  }
  lines.push(...probeLinesOf(tasks, options?.probes ?? []))
  const rejected = tasks
    .map(task => ({ task, last: task.lastAcceptance }))
    .filter(item => item.last !== undefined && !item.last.passed)
  if (reason === 'rejected') {
    // 「下一步」按**每一条打回自己的事实**决定，不按整批聚合：一批里只要有任意一条
    // `missing` 非空，整批都收到「只补上面差这一项」，同批里 docs 越界那条就跟自己
    // 的原因对不上（review-2 新发现 4）。`missing: []` 的打回（只写证据 / docs 越界）
    // 要补的是「改回来」，完整改法已经写在 reason 里（review-1 P3-6）。
    // 一条失败记录都没有的运行仍按旧文案走，历史导航逐字不变。
    if (rejected.length === 0) {
      lines.push(RETRY_STEP)
    } else {
      // 多条打回时每句话都点名任务：否则两句「下一步」指着不同的「上面」，读不出谁该做哪件。
      const scoped = rejected.length > 1
      for (const { task, last } of rejected) {
        if (last === undefined) continue
        lines.push(`没过（${task.id}）：${last.reason}`)
        if (last.humanOnly === true) {
          // 只能由发车人处理（改卡 / 补探针文件）：这句不是说给子会话的活。
          lines.push(humanOnlyStepOf(scoped ? task.id : undefined))
          continue
        }
        // 多条打回时「差这一项」也带上任务前缀：这一行和下面的「下一步」都靠它定界。
        if (last.missing.length > 0) lines.push(`${scoped ? `（${task.id}）` : ''}差这一项：${last.missing.join('、')}`)
        lines.push(last.missing.length > 0 ? retryStepOf(scoped ? task.id : undefined) : reasonStepOf(scoped ? task.id : undefined))
      }
    }
  } else {
    lines.push(`下一步：把这一件交给子会话去做（只改上面列出的路径）；${SELF_VERIFY_STEP}；回来我再看结果；你自己不要动业务代码，也不要同一回合派下一个任务。`)
  }
  lines.push('记录和证据位置（要用时再打开文件看，别整段贴回来）：')
  const evidenceTasks = tasks.length === 1 ? tasks : tasks.slice(0, 4)
  for (const task of evidenceTasks) {
    lines.push(evidenceLineOf(task, runDir))
  }
  lines.push('有问题不要问人：按现有证据和合理假设继续；确实做不下去，就把原因写进上面的笔记文件，然后停下等督导。')
  return lines.join('\n')
}

/**
 * 里程碑 / 收口审阅打回后的自动返工导航。
 *
 * 它取代「停下等人工」的旧路径：报告路径、点名缺陷、允许改动的已完成任务写域和
 * 自动重审约定都在这一条消息里。不把报告正文复制进来，模型自己读磁盘上的原文。
 */
export function renderReviewRework(state: GuardState, options?: AnchorRenderOptions): string {
  const rework = state.reviewRework
  if (rework === undefined) return ''
  const runDir = options?.runDir === undefined || options.runDir.trim() === ''
    ? `docs/guard/${state.runId}`
    : options.runDir.trim()
  const repairing = runningTasks(state)
  const scopes = [...new Set(repairing.flatMap(task => task.scope))]
  const lines = [
    rework.final ? '【督导导航 · 收口审阅自动返工】' : '【督导导航 · 里程碑审阅自动返工】',
    `第 ${rework.round} 轮审阅未通过，自动返工第 ${rework.attempt}/${MILESTONE_REWORK_LIMIT} 次。审阅报告：${runDir}/${rework.reportPath}`,
    '审阅点名的缺陷：',
    ...(rework.defects.length > 0
      ? rework.defects.map(detail => `- ${detail}`)
      : ['- （报告里没有结构化缺陷明细，直接打开上面的报告看）']),
    `允许改动（已完成任务的写域）：${scopes.join('、') || '（无）'}`,
    '下一步：先读审阅报告核对点名的问题；派发新的修复子会话（fresh subagent，不用 fork），把缺陷与对应文件/证据路径交给它，只改上面允许路径里的真实代码与证据，不许删测试或改探针凑绿；子会话在当前回合内自验并跑完相关探针。修完结束回合，督导会自动重新审阅；不要问人，也不要停。',
    '记录和证据位置（要用时再打开文件看，别整段贴回来）：',
    ...repairing.slice(0, 4).map(task => evidenceLineOf(task, runDir)),
  ]
  return lines.join('\n')
}

/**
 * 一条督导指令的编号头 + 取代说明。
 *
 * 为什么编号要写在消息正文里而不是只落台账：读这条消息的是模型，它看不到台账；
 * 长跑里同一会话会收到多轮互相矛盾的导航（换任务、打回、暂停恢复），没有编号时
 * 模型无法判断哪条还有效，人也没法对照。
 *
 * 编号由调用方从**已落盘的指令事件数 + 1** 取得（`attach.ts` 的编号器），
 * 这里只负责把号渲染成人话。不在这里读盘：渲染函数保持纯函数，重启续号只有
 * 一个来源。
 *
 * 旧消息绝不改写：第 N 条只说「之前第 1..N-1 条已被取代」，历史正文留在会话与
 * `state.jsonl` 里一字不动（两处都只追加）。
 */
export function renderInstruction(seq: number, body: string): string {
  const lines = [`【第 ${seq} 条指令 · 取代之前所有】`]
  if (seq === 2) {
    lines.push('此前第 1 条已被取代，本条是唯一有效的督导指令。')
  } else if (seq > 2) {
    lines.push(`此前第 1 至第 ${seq - 1} 条已被取代，本条是唯一有效的督导指令。`)
  }
  lines.push(body)
  return lines.join('\n')
}

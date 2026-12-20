/* ============================================================================
 * 上下文批改 · 交互原型（demo.js）
 * 目标：把 docs/03 的交互规格做成"可点击的规格书" —— 每个动作都能点开看它是做什么的。
 * ⚠️ 全部为演示数据与本地状态；不发任何请求、不碰真实会话。
 *
 * 趋势区（M05-16）参照参考插件 dsh-context 的 trendChart 设计：
 *   · granularity: 'turn' | 'step'（按轮次 / 按步骤）
 *   · mode: 'total' | 'delta'（总计 / 增量）
 *   · 固定柱宽 + 横向滚动（稀疏不拉伸、稠密就滚动）
 *   · adaptive：刻度按"当前可见范围"缩放（长日志里远处的尖峰不会把眼前的柱子压平）
 *   · ✂ 压缩/裁剪事件标记挂在它之后的第一个请求上
 * ==========================================================================*/

/* ------------------------------------------------------------------ 1. 讲解词典 */
const EXPLAIN = {
  'ui.switch': { t: '状态开关', what: '模拟宿主侧的真实状态（轮次是否闭合 / 会话是否在本进程 / 官方团队是否可用 / 草稿条数 / 压缩是否忙 / 回流是否确认）。', effect: '切换后界面的按钮可见性与文案立即按规范变化。', rev: '可随时切回', confirm: '不需要', refs: ['docs/03 R4.4 / R4.6 / R5.2 / R5.3'] },

  /* —— 趋势区的四个新开关（参照参考插件） —— */
  'browser.base': {
    t: '变动的对比基线',
    what: '**一句话**：决定每条分类行前面那个 `+N` / `−N` 是**跟谁比**。\n'
      + '**比前步**＝与上一步比（看这一步比刚才多了/少了什么）；**比前轮**＝与**上一轮的最后一步**比（看这一轮整体比上一轮多了/少了什么）。\n'
      + '**为什么要有它**：同一轮里的相邻两步差别很小，看起来像"没变"；跨轮比才看得出趋势。\n'
      + '**首轮没有基线**：第一轮全部计为变动（不会显示 0）。',
    effect: '只换对比基准，不改任何数据。',
    rev: '随时点另一个。',
    confirm: '不需要。',
    refs: ['参考插件 dsh-context 0.60.0 的 browser.base.*', 'docs/03 R2.1'] },
  'trend.gran': { t: '按轮次 / 按步骤', what: '切换趋势图的粒度：按轮次 = 一轮一根柱（合并该轮各步，柱下标步数）；按步骤 = 一次请求一根柱。', effect: '只换画法；点柱子的含义随之变化——按轮次点柱子 = 选这一轮（右侧显示该轮末步），按步骤点柱子 = 选那一步。', rev: '随时切回', confirm: '不需要', refs: ['docs/03 R1.3', '参考插件 trendChart: granularity'] },
  'trend.mode': { t: '总计 / 增量', what: '一根柱代表"这次请求的上下文总量"还是"比上一次请求多了多少"。', effect: '增量模式下负值向下画（上下文变小，通常是压缩/裁剪之后）。', rev: '随时切回', confirm: '不需要', refs: ['docs/03 R1.4', '参考插件 trendChart: mode'] },
  'trend.adaptive': { t: '自适应刻度', what: '打开时，纵轴最大值按"当前可见的那几根柱"算；关闭时按整段历史算。', effect: '长会话里远处的尖峰不会把眼前的柱子压成一条线。', rev: '随时切回', confirm: '不需要', refs: ['docs/03 R1.5', '参考插件 trendChart: adaptive'] },
  'trend.dna': { t: 'DNA 指纹', what: '按模型读取上下文的次序，把每一步的组成拆成一条色带；柱子的渐变就是这一步的上下文指纹。', effect: '只换柱子的画法，不改数据；DNA 模式下固定为总计语义，增量开关暂时禁用。', rev: '再点一次回到堆叠柱', confirm: '不需要', refs: ['参考插件 trendChart: dna'] },
  'trend.duration': { t: '耗时曲线', what: '把每一步的活跃耗时（step 窗口减去审批/提问等待）画成柱子上的曲线，右轴按耗时读数。', effect: '只叠加曲线，不改柱子的组成；按轮次时把该轮各步的耗时相加。', rev: '随时切回', confirm: '不需要', refs: ['参考插件 trendChart: durationCurve', 'docs/03 R1.5'] },
  'trend.pick': { t: '点一根柱子', what: '按轮次模式：选中这一轮（右侧切到该轮**末步**）；按步骤模式：选中那一步。**整列都可点**（不只是色块那一截）：移上去有底色与虚线框预览，点中后是实线框 + 底色，同一轮的其它柱子也会带整轮底色。', effect: '右侧浏览器的分类树、条数、token 全部跟着变。', rev: '随时可改选', confirm: '不需要', refs: ['docs/03 R1.1 / R1.2'] },
  'trend.mark': { t: '✂ 压缩 / 剪枝标记', what: '表示这一刻上下文被压过：压缩（历史被摘要替换）或剪枝（工具输出被丢弃）。', effect: '每个事件只标在它之后的第一个请求上；按轮次时标在包含它的那一轮，一轮里有多个事件就显示 ✂×N。鼠标移上去看详情，点它可以跳到那一次。', rev: '只读', confirm: '不需要', refs: ['docs/03 R1.12', '参考插件 attachMarkers'] },
  'trend.strip': { t: '轮次刻度带（趋势图下面那排轮号）', what: '就是图下面那排 1…28 的号码格。**按轮次**模式：一格 = 一轮；**按步骤**模式：一格 = 一轮，格子的宽度 = 这一轮有几步。', effect: '点一格 = 选中那一轮的末步（选中的格子会描边，并弹一句提示）。⚠️ 手机上这排格子很窄（它是坐标轴，宽度跟着轮长走），要稳定选轮次请用上面的 `轮次` 下拉。讲解模式下**每类只标一个编号**（只标第一格），其余每格行为一样。', rev: '随时可改选', confirm: '不需要', refs: ['docs/03 R1.10'] },

  'turn.pick': { t: '选择某一轮', what: '点轮次条 = 让右侧浏览器切到该轮最后一步。', effect: '右侧标题变成"第 T 轮（共 N 步，显示末步）"，分类条数/token/占比跟着变。', rev: '随时可切别的轮', confirm: '不需要', refs: ['docs/03 R1.1'] },
  'step.pick': { t: '步级选择', what: '选某一步（或回到"当前（下一次请求）"）。', effect: '右侧展示该步的上下文构成；与轮次入口交叉比对应当逐项一致。', rev: '随时可切', confirm: '不需要', refs: ['docs/03 R1.2'] },

  'cat.toggle': { t: '展开 / 收起分类', what: '展开某类（系统提示词 / 工具定义 / 用户消息 / 注入内容 / 技能注入 / 助手消息 / 工具结果）。', effect: '列出该类里的每一条（带 #seq、时间、token）。**点类名左侧的色块 = 聚焦到趋势图**。', rev: '再点一次收起', confirm: '不需要', refs: ['docs/03 §2'] },
  'row.toggle': { t: '展开这一条', what: '看这一条的正文。', effect: '就地展开全文（不跳页）。', rev: '再点一次收起', confirm: '不需要', refs: ['docs/03 R2.2'] },

  'act.exclude': { t: '删除', what: '把这一条**删掉**：它不会被写进新会话。',
    effect: '只记在**插件本地**（当前会话一个字都不写）；开启新会话时，被删的条目**不会出现在**新会话里。'
      + '⚠️ 你之前对它的修改会**原样留着** —— 取消删除就一起回来（旧版会顺手把改稿清掉，那是缺陷）。',
    rev: '可以「取消删除」恢复（有改稿时连改稿一起回来）；删除与「编辑」**互不干扰**',
    confirm: '不需要（本地保存）', refs: ['docs/03 R4.8', 'docs/13 §7'] },
  'act.edit': { t: '编辑', what: '改写这一条的内容。', effect: '**只写插件本地**（当前会话的模型看不到，会话日志也不动）；点「开启子会话」时，改后的正文逐字写进新会话的第一句话。', rev: '可反复改（预填上次保存的版本）；`丢弃这条改动` 回到原文', confirm: '不需要（本地保存）', refs: ['docs/03 R3.3', 'docs/11 D15'] },

  'orch.spawn': {
    t: '开启子会话（把这件事交给一个新会话来干）',
    what: '**一句话**：把当前会话"已经聊完的部分"交给一个新会话，让它接着干一件具体的活；第一句话由你写。\n'
      + '**新会话从哪儿开始，由平台决定，不由你选**：它会带上"本会话最后聊完的那一轮"之前的全部内容。\n'
      + '（这不是我们偷懒：平台只提供"从最后聊完的那一轮接着往下"这一种开法，**没有**挑更早位置的开关。）\n'
      + '**你钉住的规范会跟着过去**：开的那一刻，把你**现在钉住的那几条**逐字放在它的第一句话前面，\n'
      + '并以"以此为准"的口吻声明（冲突的旧理解作废）—— 所以它一开工就按新口径干。\n'
      + '**它就是你在别处看到的"主会话派活给子会话"**：子会话是独立会话（有自己的日志、自己的上下文）。\n'
      + '**它是多轮的**（这一条最容易误会）：可续接子会话**可以一直接收你的后续消息** —— 每发一条就是它的**一个新轮次**\n'
      + '（官方 `ctx.subagents.prompt({delivery:"queue"})` = 排成下一个轮次；`steer` = 插到最近的步骤边界）。\n'
      + '**双向互通**：子会话也能主动给父会话发消息（`ctx.subagents.sendMessage`）；父会话忙就在最近的步骤边界接收，\n'
      + '空闲就起一个轮次，**父会话不在进程里也会冷恢复**（`docs/01` F37）。子会话收工时另有一条运行时的"结算通知"（best-effort，\n'
      + '父不在进程就不投递 —— 界面会如实标"回流未确认"）。\n'
      + '**可以指定模型与推理档**：开子会话时可以给它单独的 `provider / model / reasoningEffort`（`agentOptions`），\n'
      + '也能给它一个短标签（`label`，例如"跑测试"）—— 在官方谱系目录/右栏里就带着这个标签显示。\n'
      + '**两条路**：团队可用时优先走官方 `spawnTeammate(context:"fork")`（于是它有官方名册/任务板/派活）；\n'
      + '团队不可用时退化成"裸可续接子会话"（没有任务板，界面会如实写出来）。\n'
      + '**只切一次（种子是一次性的）**：子会话只拿到"开它那一刻之前"的历史 —— 之后父会话的新轮次**不会**再进子会话；\n'
      + '所以**不需要先应用草稿**：保存只写本地，开启子会话确认时才逐字带入首条任务。\n'
      + '**子会话在界面上怎么找**：官方把子会话**排除在左侧会话列表之外**，入口在**父会话页头的谱系目录**和**右侧 Sidebar**；\n'
      + '打开它之后，本插件的面板会跟着切到它的上下文（于是它的上下文也能编辑，见 R5.1.3）。',
    effect: '新建一个真会话（独立 sessionId）。父会话**此刻不会**被写入任何内容；子会话跑完后才有结算通知回流。',
    rev: '子会话可以归档，但"开头切到哪儿"不能再重来（历史只取一次）',
    confirm: '要（确认框列五项：从哪儿开始 / 首条任务 / 它会带上什么 / 走哪条路 / 取消会怎样）',
    refs: ['docs/06 §3.1 / §4.1', 'docs/03 R5.1.3'] },

  /* —— 上下文体检 V1（docs/19 §7）：只读报告 + 用户逐项本地决定 ——
   * ⚠️ 说明里写的是**规则边界**，不是营销话术：没有健康分、不承诺账单节省、unknown 不是 0。 */
  'diag.run': { t: '运行体检（重新检查）', what: '让宿主重新读一次当前会话的稳定 surface，算出报告。**只读**：不写会话日志、不改普通草稿、也不创建任何会话。', effect: '重复点击会重新读取；它不会重复保存决定，也不会创建或改写任何会话内容。', rev: '随时重跑（报告变了旧决定会整体失效）', confirm: '不需要', refs: ['docs/19 §4.3 / §6.3', 'docs/19 §7'] },
  'diag.fixture': { t: '合成夹具（原型自检用）', what: '这张体检卡的数据全部是**合成的会话夹具**，不是你的真实会话：用来在没有浏览器/语料时把七种状态各走一遍。', effect: '只切换演示数据，不读会话、不写文件。', rev: '随时切回', confirm: '不需要', refs: ['docs/20 C18'] },
  'diag.more': { t: '显示更多', what: '首屏最多显示 20 组发现（按 high→notice→info、规则 ID、surface 顺序稳定排序）。', effect: '展开的是**已有结果**，不会重新检查、也不丢条目。', rev: '可收起回前 20 组', confirm: '不需要', refs: ['docs/19 §7'] },
  'diag.less': { t: '收起到前 20 组', what: '把列表收回首屏的 20 组。', effect: '只影响显示范围。', rev: '可再展开', confirm: '不需要', refs: ['docs/19 §7'] },
  'diag.trim': { t: '本次不迁移（接受裁剪建议）', what: '对**这一条明确的来源身份**接受体检建议：本次不迁移它。点击后先展示具体 sourceKey 与完整正文，再由你确认保存。⚠️ 这只影响迁移副本，不等于创建会话。', effect: '只写插件本地的决定 JSON；未确认前不改变投递。人工编辑的优先级高于裁剪。', rev: '可以「撤销」回到未处理', confirm: '要（逐条二次确认）', refs: ['docs/19 §5 D02/D03', 'docs/19 §6.1'] },
  'diag.keep': { t: '保留，不采纳建议', what: '拒绝这一条裁剪建议：这次照旧迁移它。', effect: '只写插件本地；不会取消你主动做过的删除，也不会清空本地编辑。', rev: '可以「撤销」', confirm: '不需要', refs: ['docs/19 §6.1'] },
  'diag.dismiss': { t: '忽略（只隐藏这条发现）', what: '把这一条发现从报告里隐藏。', effect: '**只影响报告展示**：既不进 delivery，也不会被当成"保留"。', rev: '可以「撤销」', confirm: '不需要', refs: ['docs/19 §6.1'] },
  'diag.undo': { t: '撤销决定', what: '把这一条退回未处理。', effect: '只写插件本地决定文件，普通草稿与最终全文都不受影响。', rev: '可再决定', confirm: '不需要', refs: ['docs/19 §6.1'] },
  'diag.locate': { t: '定位这条来源', what: '在右侧上下文浏览器里定位这一条（按完整身份：会话 + seq + 类型）。', effect: '只做视图定位；定位不到（已被遮蔽/超出保留范围）会**明说失败**，并让你按身份读全文。', rev: '随时可再定位', confirm: '不需要', refs: ['docs/19 §7'] },
  'diag.expand': { t: '查看全文', what: '就地展开这一条的完整正文（不是列表里的 80 字预览）。', effect: '只读展开。', rev: '再点一次收起', confirm: '不需要', refs: ['docs/19 §7', 'docs/13 §2'] },
};

/* ------------------------------------------------------------------ 2. 演示数据 */
const N = (seq, cat, type, text, tokens, x = {}) => ({ seq, cat, type, text, tokens, ...x });

const CATS = [
  { key: 'system', label: '系统提示词', color: 'var(--ds-color-indigo)' },
  { key: 'tools', label: '工具定义', color: 'var(--ds-color-amber)' },
  { key: 'user', label: '用户消息', color: 'var(--ds-color-green)' },
  { key: 'inject', label: '注入内容', color: 'var(--ds-color-purple)' },
  { key: 'skill', label: '技能注入', color: 'var(--ds-color-orange)' },
  { key: 'assistant', label: '助手消息', color: 'var(--ds-color-blue)' },
  { key: 'tool', label: '工具结果', color: 'var(--ds-color-teal)' }
];

const TOTAL_TURNS = 28;          // ← 演示"轮数很多"（原来只有 3 轮）
const RICH_TURN = TOTAL_TURNS;   // 最后一轮放全部边界态（遮蔽/替换体/助手/工具/压缩）

/** 常驻节点：seq 很小，所以出现在**每一次**请求里 */
const NODES = [
  N(1, 'system', 'system/message', '你是 DeepSeek Harness 的编码助手……（系统提示词很长，这里只给预览；正文走宿主全文）', 2300, { preview: true }),
  N(2, 'inject', 'user/message', '[runtime-context] 当前环境：cwd=/repo，git 分支 main，Node v24.15.0', 180, { name: 'runtime-context' }),
  N(3, 'inject', 'user/message', '[AGENTS.md] 本文件是唯一必读入口……（约 6KB，宿主每轮注入）', 1600, { name: 'AGENTS.md' })
];

/** 一条**长且分多段**的用户消息（>200 字）。用来演示 docs/03 R3.4 与人工门禁第 5 条：
 *  · 列表行里只能看到被截断的预览，而编辑器必须预填**宿主全文**；
 *  · 多段会被合并成一段 —— 这件事要在提交**之前**就写在编辑器里。
 *  它同时是 R1.4「改这一轮的用户消息」的目标（那一轮的最后一条用户消息）。 */
const LONG_USER_TEXT = '这轮先把「上下文批改」的验收标准收紧一点，麻烦你按下面三条逐条来，别一次全做完。\n\n第一条：编辑一条超过两百字、而且分成好几段的用户消息时，编辑器里预填的必须是宿主全文，不能是列表上那种被截断的预览 —— 我上次就是被这个坑过一次，改完才发现只剩前面八十个字。\n\n第二条：多段消息会被合并成一段这件事，要在提交之前就看得见，别等我写完才告诉我。\n\n第三条：哪一条做不到就直接说做不到，别绕过去；这一条也算进验收，我会逐条对。';

/** 富态轮（最后一轮）的节点：故意做全边界态 */
const RICH = {
  user1: N(1240, 'user', 'user/message', '这条消息我后来发现写错了：我说的是"只改用户消息"，其实要把注入内容也一起管。请以后都按这个来。', 120),
  asst1: N(1241, 'assistant', 'assistant/message', '收到，我把两类都纳入判定范围。（助手消息在平台上无法改写，我改不了它。）', 300),
  tool1: N(1243, 'tool', 'tool/result', 'npm test — 42 passed, 0 failed（工具结果，编辑只能改它的内容文本与错误标记）', 260),
  orig: N(1287, 'user', 'user/message', '（原始版本 #1287）请把「上下文」面板的默认档位设成"注入的内容"，我要一眼看到模型这轮收到了什么。', 96, { versions: [{ seq: 1287, kind: 'origin', time: '12:05', text: '（原始版本 #1287）请把「上下文」面板的默认档位设成"注入的内容"，我要一眼看到模型这轮收到了什么。', why: '' }] }),
  compacted: N(1290, 'user', 'user/message', '（来自被压缩掉的早期历史 #1290）这句在压缩时被摘要取代了 —— 改写够不到它，我改不了它。', 40, { compacted: true }),
  asst2: N(1293, 'assistant', 'assistant/message', '（助手消息 #1293）平台两条规则互斥 → 助手消息无法改写。', 210),
  toolErr: N(1295, 'tool', 'tool/result', 'ERROR: cannot read properties of undefined (reading "seq")', 150, { err: true }),
  inject2: N(1297, 'inject', 'user/message', '[memory-doc] 项目速览：这是本项目的一句话摘要……（注入类，可编辑，也能存为不变量）', 700, { name: 'memory-doc' }),
  skill: N(1299, 'skill', 'user/message', '[skill-catalog] 可用技能：agent-experience / browser-skill / cordis-plugin-development / editing-cordis-compositions …（底层是 user/message，可编辑）', 900, { name: 'skill-catalog' }),
  repl: N(1301, 'user', 'user/message', '（当前可见的替换体 #1301）请把「上下文」面板的默认档位设成"注入的内容"，并且给我逐条的 #seq。', 110),
  tail: N(1303, 'inject', 'user/message', '[compaction checkpoint] 早期历史已被压缩成摘要 —— 这一条够不到"改写"。', 400, { name: 'compact-checkpoint', compacted: true }),
  longUser: N(1305, 'user', 'user/message', LONG_USER_TEXT, 620)
};
Object.values(RICH).forEach((n) => NODES.push(n));

const USER_TEXTS = [
  '帮我看看这个报错是怎么来的', '把这段逻辑抽成函数', '这个改动会影响别的地方吗',
  '跑一遍测试看看', '为什么这里要加锁', '这个接口的返回结构能再简化吗',
  '帮我补一下注释', '这个分支需要处理空值吗', '把配置项挪到独立文件', '再看一眼有没有遗漏的边界'
];

/** 早期轮次：按 turn 生成「步数 / 条数都不同」的请求，用来看 28 轮时的效果 */
function buildEarly() {
  const nodes = [], reqs = [];
  for (let turn = 1; turn < TOTAL_TURNS; turn++) {
    let s = 100 + (turn - 1) * 40;
    const steps = 1 + (turn % 4);                    // 1–4 步
    const nUser = 1 + (turn % 2);                    // 1–2 条用户消息
    const nTool = turn % 4;                          // 0–3 条工具结果
    const skill = turn % 3 === 0;
    const userSeqs = [];
    for (let i = 0; i < nUser; i++) {
      userSeqs.push(++s);
      nodes.push(N(s, 'user', 'user/message', `第 ${turn} 轮 · 用户消息 ${i + 1}：${USER_TEXTS[(turn + i) % USER_TEXTS.length]}`, 42 + ((turn * 7 + i * 13) % 90)));
    }
    const asst = ++s;
    nodes.push(N(asst, 'assistant', 'assistant/message', `第 ${turn} 轮的助手回复：先看代码再动手，附带必要说明。（第 ${turn} 轮）`, 180 + ((turn * 17) % 260)));
    const toolSeqs = [];
    for (let i = 0; i < nTool; i++) {
      toolSeqs.push(++s);
      nodes.push(N(s, 'tool', 'tool/result', `第 ${turn} 轮 · 工具结果 ${i + 1}：${'output line\n'.repeat(1 + ((turn + i) % 3))}`, 70 + ((turn * 11 + i * 29) % 180)));
    }
    let skillSeq = null;
    if (skill) { skillSeq = ++s; nodes.push(N(skillSeq, 'skill', 'user/message', '[skill-catalog] 可用技能：agent-experience / browser-skill / cordis-plugin-development …', 900, { name: 'skill-catalog' })); }
    for (let k = 1; k <= steps; k++) {
      const reqSeq = ++s;
      const surface = [1, 2, 3, ...userSeqs];
      if (k >= 1) surface.push(asst);
      for (let i = 0; i < Math.min(k - 1, toolSeqs.length); i++) surface.push(toolSeqs[i]);
      if (skillSeq) surface.push(skillSeq);
      reqs.push({ seq: reqSeq, turn, step: k, time: `${10 + Math.floor(turn / 6)}:${String((turn * 3 + k) % 60).padStart(2, '0')}`, surface, gone: {} });
    }
  }
  return { nodes, reqs };
}
const EARLY = buildEarly();
EARLY.nodes.forEach((n) => NODES.push(n));

const REQUESTS = [
  ...EARLY.reqs,
  // 富态轮（3 步）：第 2 步出现"原始 #1287"，第 3 步被 #1301 替换掉
  { seq: 1250, turn: RICH_TURN, step: 1, time: '12:05', surface: [1, 2, 3, 1240, 1241], gone: {} },
  { seq: 1289, turn: RICH_TURN, step: 2, time: '12:07', surface: [1, 2, 3, 1240, 1241, 1243, 1287], gone: {} },
  // 1305 = 那条长且多段的用户消息，放在最后 → 它就是这一轮「最后一条用户消息」（R1.4 的目标）
  { seq: 1310, turn: RICH_TURN, step: 3, time: '12:10', surface: [1, 2, 3, 1240, 1241, 1243, 1287, 1290, 1293, 1295, 1297, 1299, 1301, 1303, 1305], gone: { 1287: 1301 } }
];

/** ✂ 压缩 / 剪枝（prune）事件。语义照参考插件的 attachMarkers：
 *  **每个事件只标在「它之后的第一个请求」那一根柱子上**（一个事件 = 一根柱，绝不重复标）。 */
const EVENTS = [
  { seq: 1200, kind: 'compaction', label: '压缩上下文（摘要替换 12 条消息）' },
  { seq: 1296, kind: 'prune', label: '剪枝工具输出' }
];
const KIND_LABEL = { compaction: '压缩', prune: '剪枝' };
/** 该事件之后出现的第一个请求 */
function firstReqAtOrAfter(seq) {
  const r = REQUESTS.find((x) => x.seq >= seq);
  return r ? r.seq : null;
}
/** 这一根柱子（按步骤模式）上挂着的事件；正常 0 或 1 条 */
function markersOfReq(req) {
  return EVENTS.filter((ev) => firstReqAtOrAfter(ev.seq) === req.seq);
}
/** 这一根柱子（两种粒度通用）上挂着的事件：
 *  按轮次时该轮各步的标记会合并（因为一轮只有一根柱，不能把事件吞掉）。 */
function markersOfBar(item) {
  if (S.trendGran !== 'turn') return markersOfReq(item);
  const seen = new Set();
  return reqsOfTurn(item.turn).flatMap((r) => markersOfReq(r)).filter((ev) => (seen.has(ev.seq) ? false : seen.add(ev.seq)));
}
/** 兼容旧调用：取第一（通常也是唯一）个 */
function markerOf(req) { return markersOfReq(req)[0] || null; }

const initial = () => ({
  explain: false, selfcheck: false,
  sw: { turnOpen: false, live: true, team: true, drafts: 0, compressBusy: false, pendingState: 'settled', noUser: false, advanced: false },
  /* 趋势区选项（参照参考插件） */
  trendGran: 'turn', trendMode: 'total', trendAdaptive: true, trendDuration: true, trendDna: false, trendCat: null,
  selTurn: RICH_TURN, selSeq: REQUESTS[REQUESTS.length - 1].seq,
  openCat: 'user', openElem: null,
  editor: null, editorError: null, editorOk: null, focusTurn: null, trendEnter: true, deltaBase: 'turn',
  drafts: {}, excluded: {}, applied: [], extraNodes: [], children: [], pendingSeen: false,
  /* 上下文体检（`docs/19` §7）：夹具状态 + 本地决定。决定只在内存里演示；真实现落插件本地 JSON。
   * `seededFor` 让 renderDiagnostics 在夹具切换后重新播种；`writeCount` 用来验证重复提交的幂等。 */
  diag: { fixture: 'ready', more: false, expanded: {}, decisions: {}, seededFor: null, located: null, runs: 0, writeCount: 0 }
});

let S = initial();

/* ------------------------------------------------------------------ 3. 工具函数 */
const $ = (id) => document.getElementById(id);
const ALL = () => NODES.concat(S.extraNodes);
/* ⚠️ **索引层**（用户 2026-10-02 问"1 万条会不会有性能问题"，裁定只做"seq→index 索引"）：
 * 下面这几个函数出现在**每个条目 / 每根柱子**的循环里，用线性扫描就是 O(N²)。
 * 实测（10,000 条）：`N` 次线性查找 38.7ms，`N` 次 Map 查找 0.2ms —— 约 **190×**。
 * 数据初始化后不再变化（`REQUESTS` / `NODES` 都是 init 期填好，之后只读），所以索引一次建好即可；
 * 运行期新增的只有 `S.extraNodes`（本地改动产生的新条目，数量小）⟹ 它仍走小数组兜底。 */
const SEQ_IX = new Map(REQUESTS.map((r, i) => [r.seq, i]));
const TURN_IX = new Map();
for (const r of REQUESTS) {
  if (!TURN_IX.has(r.turn)) TURN_IX.set(r.turn, []);
  TURN_IX.get(r.turn).push(r);
}
const NODE_IX = new Map(NODES.map((n) => [n.seq, n]));
/** seq → 请求（O(1)）。找不到返回 null。 */
const reqBySeq = (seq) => { const i = SEQ_IX.get(Number(seq)); return i === undefined ? null : REQUESTS[i]; };
/** seq → 条目（O(1)；运行期新增的 extraNodes 走小数组兜底）。 */
const nodeOf = (seq) => NODE_IX.get(seq) || S.extraNodes.find((n) => n.seq === seq);
const catLabel = (k) => (CATS.find((c) => c.key === k) || { label: k }).label;
const catColor = (k) => (CATS.find((c) => c.key === k) || { color: 'inherit' }).color;
const fmt = (n) => (Math.abs(n) >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const reqOf = () => reqBySeq(S.selSeq) || REQUESTS[REQUESTS.length - 1];
const reqsOfTurn = (turn) => TURN_IX.get(turn) || [];
const turnSteps = (turn) => reqsOfTurn(turn).length;
const lastOfTurn = (turn) => { const l = TURN_IX.get(turn); return l ? l[l.length - 1] : undefined; };
const isLive = () => S.selSeq === REQUESTS[REQUESTS.length - 1].seq;

/** 该请求里"模型可见"的节点（排除被遮蔽的原文；但替换体本身要算可见） */
const isReplacement = (seq) => S.applied.some((a) => a.newSeq === seq) || S.extraNodes.some((n) => n.seq === seq);
function goneMapOf(req) {
  const m = { ...(req.gone || {}) };
  S.applied.forEach((a) => { if (a.requestSeq === req.seq) m[a.replacedSeq] = a.newSeq; });
  return m;
}
function nodesOfReq(req, visibleOnly) {
  const gone = goneMapOf(req);
  /* ⚠️ 同一个 seq 会从**两个索引**同时出现：`S.applied` 的 `newSeq` 与 `S.extraNodes` 里的同一条。
   * 各算一次 → **同一条替换体渲染两遍、token 也算两遍**（2026-10-02 用户截图实测：
   * 注入内容里 `#1600` 出现两次、条数 5 项变 7 项）。⟹ 先按 seq 去重（保持原顺序），再映射成节点。 */
  const seqs = [...new Set(
    req.surface
      .concat(S.applied.filter((a) => a.requestSeq === req.seq).map((a) => a.newSeq))
      .concat(S.extraNodes.filter((n) => n.requestSeq === req.seq).map((n) => n.seq))
  )];
  return seqs.map(nodeOf).filter(Boolean)
    .filter((n) => !visibleOnly || gone[n.seq] === undefined || isReplacement(n.seq));
}
const goneMap = () => goneMapOf(reqOf());
const surfaceOf = () => nodesOfReq(reqOf(), false);
const visibleOf = () => nodesOfReq(reqOf(), true);
const metricOf = (req, cat) => nodesOfReq(req, true).filter((n) => !cat || n.cat === cat).reduce((s, n) => s + n.tokens, 0);
const draftOf = (seq) => S.drafts[seq];
/** 「标记为不要」（docs/11 D65）：只记在本地；与本地改动**互斥**。 */
const excludedOf = (seq) => S.excluded[seq] === true;
/* ⚠️ 用户 2026-10-02：「保存后，还应该可以**继续编辑**」（填错了 / review 之后要完善）。
 * ⟹ 保存过的本地改动就是"当前生效的正文"：**编辑器预填它、行上显示它、再次保存覆盖它**。
 * 注意：这只影响面板里看到/编辑的内容 —— 会话日志与模型可见内容始终不变（硬约束）。 */
const savedEditOf = (seq) => { const d = S.drafts[seq]; return d && d.kind !== 'note' ? d : null; };
const effTextOf = (node) => { const d = savedEditOf(node.seq); return d ? d.text : node.text; };
const effReasoningOf = (node) => { const d = savedEditOf(node.seq); return d ? (d.reasoning || '') : ''; };
const effErrOf = (node) => { const d = savedEditOf(node.seq); return d ? !!d.err : !!node.err; };
const draftCount = () => Object.keys(S.drafts).length;

/** 兜住 WebKit 忽略 overscroll-behavior-x 的情况（参照参考插件 overscroll.ts）：
 *  横向滑到头时取消这次 wheel，否则会触发浏览器的"左滑返回/右滑前进"，整个页面被带出去。 */
function containHorizontalOverscroll(el) {
  if (!el) return;
  el.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const atStart = e.deltaX < 0 && el.scrollLeft <= 0;
    const atEnd = e.deltaX > 0 && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
    if (atStart || atEnd) e.preventDefault();
  }, { passive: false });
}

function toast(msg, kind) {
  const d = document.createElement('div');
  d.className = 'toast' + (kind === 'err' ? ' err' : '');
  d.textContent = msg;
  $('toastWrap').appendChild(d);
  setTimeout(() => d.remove(), 2600);
}
/** 打开讲解面板：**推**出右侧栏（body 加 drawer-open → 内容被挤窄、不被遮住） */
/** 讲解词里用 `**粗体**` 写强调（照参考插件的写法）。抽屉是 innerHTML，所以要转成 <b>，
 *  否则页面上会原样显示两个星号（实测踩过：说明栏与抽屉里都出现过字面的 `**`）。 */
const md = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
function openDrawer(key) {
  const e = EXPLAIN[key];
  if (!e) return;
  document.body.classList.add('drawer-open');   // 关键：推挤而不是覆盖
  const body = $('drawerBody');
  if (body) body.scrollTop = 0;
  $('drawerTitle').textContent = e.t;
  $('drawerBody').innerHTML = `
    <div class="kv"><b>它是做什么的</b><div>${md(e.what)}</div></div>
    <div class="kv"><b>会发生什么</b><div>${md(e.effect)}</div></div>
    <div class="kv"><b>能不能撤回</b><div>${md(e.rev)}</div></div>
    <div class="kv"><b>要不要确认</b><div>${md(e.confirm)}</div></div>
    <div class="kv"><b>对应规格</b><div>${(e.refs || []).map(esc).join(' · ')}</div></div>`;
  $('drawer').hidden = false;
}
/** 关掉讲解面板（同时收回被推挤的空间） */
function closeDrawer() {
  document.body.classList.remove('drawer-open');
  $('drawer').hidden = true;
}
function confirmModal(o) {
  $('modalTitle').textContent = o.title;
  $('modalWarn').textContent = o.warn;
  /* 结构与 v0 定稿一致：每项第一行「编号 + 标题」，第二行完整说明。
     行文案里已经带序号（①②…）的，用它的，不重复再加一个。 */
  const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  $('modalList').innerHTML = '<ol class="list">' + o.rows.map((r, i) => {
    const raw = String(r[0]);
    const m = raw.match(/^\s*([①-⑩])\s*(.*)$/);
    // 行首自带序号的用它的；演示里那些补充明细行（以「·」开头）保留「·」，不占用编号。
    const num = m ? m[1] : (raw.trimStart().startsWith('·') ? '·' : (CIRCLED[i] || String(i + 1)));
    const label = m ? m[2] : raw;
    return `<li><h3 class="ci-title"><span class="ci-num">${esc(num)}</span>${esc(label)}</h3><p>${esc(r[1])}</p></li>`;
  }).join('') + '</ol>';
  $('modalReasonWrap').hidden = !o.needReason;
  /* ⚠️ 用户 2026-10-02 问：「弹出窗里的备注，是仅给人看的，还是会进 agent 下一次会话的内容？」
   * 答：**两种都有，取决于哪个框** —— 所以**每个框必须自己写明去向**，不许所有框共用一句
   * 「理由（会写进记录）」（那种写法对"只写本地"与"会进模型上下文"是同一句话，等于没说）。
   * 四档去向（`docs/03` R3.3 的硬要求）：
   *   ① 只写插件本地（模型看不到）  ② 写进会话（模型看得到）
   *   ③ 成为子会话的第一句话 / 新轮次（子会话的模型看得到）  ④ 写进官方成员的收件箱（那位 agent 看得到） */
  const rl = $('modalReasonLabel');
  if (rl) rl.textContent = o.reasonLabel || '理由（去向见上面清单）';
  const rh = $('modalReasonHint');
  if (rh) { rh.textContent = o.reasonHint || ''; rh.hidden = !o.reasonHint; }
  $('modalReason').placeholder = o.reasonPlaceholder || '一句话说明为什么这样改';
  $('modalReason').value = '';
  const carrier = $('modalCarrierOptions');
  carrier.hidden = !o.carrier;
  let finalDirty = false;
  let selectedModel = 'openai/gpt-5.6-sol';
  let selectedEffort = '';
  const modelOptions = [
    { id: 'openai/gpt-5.6-sol', label: 'gpt-5.6-sol', group: 'OpenAI' },
    { id: 'deepseek/deepseek-v4', label: 'deepseek-v4', group: 'DeepSeek' },
  ];
  const effortOptions = [{ id: '', label: '模型默认值' }, { id: 'low', label: '低' }, { id: 'high', label: '高' }, { id: 'max', label: '最高' }];
  const closePicker = () => { $('modalPickerMenu').hidden = true; };
  const openPicker = (kind, trigger) => {
    const items = kind === 'model' ? modelOptions : effortOptions;
    const active = kind === 'model' ? selectedModel : selectedEffort;
    $('modalPickerMenu').innerHTML = items.map((item) => `<button type="button" data-picker-value="${esc(item.id)}"><span>${esc(item.label)}</span><b>${item.id === active ? '✓' : ''}</b></button>`).join('');
    const rect = trigger.getBoundingClientRect();
    Object.assign($('modalPickerMenu').style, { left: `${Math.max(16, rect.left)}px`, bottom: `${innerHeight - rect.top + 6}px` });
    $('modalPickerMenu').hidden = false;
    $('modalPickerMenu').querySelectorAll('button').forEach((button) => {
      button.onclick = () => {
        const value = button.dataset.pickerValue || '';
        if (kind === 'model') { selectedModel = value; selectedEffort = ''; $('modalModel').childNodes[0].textContent = items.find((item) => item.id === value).label + ' '; $('modalEffort').childNodes[0].textContent = '模型默认值 '; }
        else { selectedEffort = value; $('modalEffort').childNodes[0].textContent = items.find((item) => item.id === value).label + ' '; }
        closePicker();
      };
    });
  };
  if (o.carrier) {
    $('modalModel').onclick = () => { openPicker('model', $('modalModel')); };
    $('modalEffort').onclick = () => { openPicker('effort', $('modalEffort')); };
    $('modalFinal').value = o.composeFinal ? o.composeFinal('') : '';
    $('modalFinal').oninput = () => { finalDirty = true; };
    $('modalReason').oninput = () => {
      if (!finalDirty && o.composeFinal) $('modalFinal').value = o.composeFinal($('modalReason').value);
    };
  } else {
    closePicker();
    $('modalReason').oninput = null;
  }
  $('modalOk').textContent = o.okText || '确认';
  // 动态弹出的按钮在讲解模式下拿不到稳定编号 → 按用户建议给一个「?」（点它看说明）
  const okQ = $('modalOkHelp');
  if (okQ) { okQ.dataset.help = o.helpKey || 'act.apply'; }
  $('modalWrap').hidden = false;
  $('modalOk').onclick = () => {
    const reason = o.needReason ? $('modalReason').value.trim() : '';
    if (o.needReason && reason === '') { toast('这一栏不能空着', 'err'); return; }
    if (o.carrier && !finalDirty && o.composeFinal) $('modalFinal').value = o.composeFinal(reason);
    if (o.carrier && $('modalFinal').value.trim() === '') { toast('最终发送全文不能为空', 'err'); return; }
    $('modalWrap').hidden = true;
    o.onOk(o.carrier
      ? { reason, finalText: $('modalFinal').value, model: selectedModel, effort: selectedEffort }
      : reason);
  };
}
/** 选中某个请求（按轮/按步共用入口） */
function selectReq(req, why) {
  S.selSeq = req.seq; S.selTurn = req.turn; S.openElem = null;
  render();
  if (why) toast(why);
}
/** 点了趋势图下面刻度带的一格（用户 2026-10-02：「（那排轮号）17 点了没有反应」）。
 *  修复前：按轮次模式下这里传 `why = null` ⟹ **不弹任何提示**，而刻度带又没有选中态
 *  ⟹ 点完看不出发生过什么（手机上尤其像坏了）。现在两条分支都给一句人话提示。 */
/** 在刻度带里找到"第 t 轮"那一格。
 *  ⚠️ **两种粒度下格子属性不同**：按步骤模式用 `data-turn`；按轮次模式是 `list.map()` 出来的、只有 `data-seq`
 *  ⟹ 必须回退到"第几格"来找（实测踩过：只按 `data-turn` 找会**落空**，居中静默失效、看不出来）。 */
/** 从一个柱子/刻度格上解析出它属于**第几轮**。
 *  ⚠️ 两种粒度下属性不同：按步骤模式用 `data-turn`；按轮次模式只有 `data-seq`
 *  ⟹ 一律走这个函数（实测踩过：只读 `data-turn` 会让 hover 联动整个失效，界面看着像没做）。 */
function turnOfEl(el) {
  return Number(el.dataset.turn || 0)
    || (reqBySeq(el.dataset.seq) || {}).turn || 0;
}
function focusCellOf(sc, t, list) {
  const cells = [...sc.querySelectorAll('.tcell')];
  const byAttr = sc.querySelector(`.tcell[data-turn="${t}"]`);
  if (byAttr) return byAttr;
  const gi = list.findIndex((x) => x.turn === t);
  return gi >= 0 && cells[gi] ? cells[gi] : null;
}
function trendCellAct(b) {
  /* ⚠️ 照参考插件 `dsh-context` 的 `onPickTurn`（用户 2026-10-02：「改」）：
   *   `setGranularity('turn'); setFocusTurn(turn)`
   * ⟹ 点轮号条 = **切到「按轮次」粒度 + 把这一轮的柱子居中**（一次性），**不改当前选择** ——
   *    变的是"粒度与视野"，不是"选中了哪一步"。这与"点柱子"是两件不同的事：
   *    点柱子 = 选中那一步；点轮号 = 切粒度 + 定位到那一轮。 */
  const t = b.dataset.turn
    ? Number(b.dataset.turn)
    : (reqBySeq(b.dataset.seq) || {}).turn;
  if (!t) return;
  S.trendGran = 'turn';
  S.focusTurn = t;                 // 一次性：渲染后把这一轮居中，随后清掉（照 onFocusTurnHandled）
  render();
  toast(`已切到按轮次，并定位到第 ${t} 轮`);
}

/* ------------------------------------------------------------------ 4. 状态开关 / 说明条 */
function renderSwitches() {
  const items = [['turnOpen', '轮次未结束'], ['live', '会话在本进程'], ['team', '官方团队可用'], ['compressBusy', '子会话正忙（压缩会 busy）'], ['noUser', '本轮没有用户消息'], ['advanced', '高级编辑']];
  $('switches').innerHTML =
    items.map(([k, label]) => `<button class="sw" data-sw="${k}" aria-pressed="${!!S.sw[k]}" data-explain="ui.switch"><i></i>${label}</button>`).join('') +
    `<button class="sw" data-sw="pendingState" aria-pressed="${S.sw.pendingState === 'unconfirmed'}"><i></i>回流未确认</button>`;
  $('switches').querySelectorAll('[data-sw]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.sw;
      if (k === 'pendingState') S.sw.pendingState = S.sw.pendingState === 'settled' ? 'unconfirmed' : 'settled';
      else S.sw[k] = !S.sw[k];
      render();
    };
  });
  // 用户 2026-10-02：草稿两步去掉 —— 编辑器里「保存」就是「写进上下文」，顶栏不再有草稿开关。

  const draftBtn = $('switches').querySelector('[data-act="drafts"]');
  if (draftBtn) draftBtn.onclick = (e) => {
    e.preventDefault();
    const live = REQUESTS[REQUESTS.length - 1];
    S.drafts[1301] = { seq: 1301, text: '（演示草稿）把默认档位设成"注入的内容"，并显示 #seq。', reasoning: '', updatedAt: '12:11', requestSeq: live.seq };
    selectReq(live, '已加 1 条本地改动（看右侧行上的"已改（本地）"）');
  };
}
function renderNotice() {
  const msgs = [];
  if (S.sw.turnOpen) msgs.push('当前轮次还没结束 —— 改动只能在轮次边界提交。');
  if (!S.sw.live) msgs.push('这个会话不在本进程里，只能查看，不能编辑。');
  if (!S.sw.team) msgs.push('本机未启用官方智能体团队 —— 与团队相关的对接点已隐藏（不是报错）。');
  $('noticeBar').hidden = msgs.length === 0;
  $('noticeBar').innerHTML = msgs.map((m) => `<span>${esc(m)}</span>`).join('<span class="muted">·</span>');
}

/* ------------------------------------------------------------------ 5. 左列 */
function renderStats() {
  const vis = visibleOf(), all = surfaceOf();
  const r = reqOf();
  $('cardStats').innerHTML = `
    <div class="card-title">上下文统计 <span class="hint">（当前视图：第 ${r.turn} 轮 · 第 ${r.step} 步${isLive() ? ' · 当前' : ''}）</span>
      <span class="bmeta">本步可见 ${surfaceOf().length} 条 · ≈${fmt(surfaceOf().reduce((a, n) => a + n.tokens, 0))} tokens</span></div>
    <div class="stats">
      <div class="stat"><b>${vis.length}</b><span>模型可见条目${all.length > vis.length ? `（另 ${all.length - vis.length} 条被遮蔽）` : ''}</span></div>
      <div class="stat"><b>${vis.filter((n) => n.cat === 'user').length}</b><span>用户消息</span></div>
      <div class="stat"><b>${vis.filter((n) => n.cat === 'inject').length}</b><span>注入内容</span></div>
    </div>`;
}

/* ---------- 5.1 上下文趋势（按轮次 / 按步骤 · 总计 / 增量 · 自适应 · 聚焦 · ✂） ---------- */
const BAR_W = 14, BAR_GAP = 3, CHART_H = 112;
/** The duration overlay's compact formatter (same units as the plugin's fmtDuration). */
const fmtDur = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
/** Deterministic demo-only step active time, so the curve reads like a real session. */
const activeMsOf = (r) => 900 + ((r.seq * 37) % 9) * 320;
/** Demo DNA gradient: category colors in read order (the live plugin uses one band per item). */
const dnaGradientOf = (p) => {
  let acc = 0
  const total = CATS.reduce((n, c) => n + (p[c.key] || 0), 0)
  if (total <= 0) return 'transparent'
  const stops = []
  for (const c of CATS) {
    const v = p[c.key] || 0
    if (v <= 0) continue
    const from = (acc / total) * 100
    acc += v
    const to = (acc / total) * 100
    stops.push(`${c.color} ${from}% ${to}%`)
  }
  return `linear-gradient(to top, ${stops.join(', ')})`
};
/* ⚠️ **刻度带与柱体的对齐公式**（2026-10-02 用户报"错位"；照参考插件 `dsh-context` 的
 *  `.lc-chart`（柱体行）+ `.lc-turns`（轮号行）口径：两行用**同一个 gap 与 padding**，
 *  每一格的宽度只算"它覆盖的那几根柱子 + 它们**之间的** gap"，**不含尾随 gap**。
 * 之前写成 `k*(BAR_W+BAR_GAP)`，而容器又有一条 `gap` ⟹ 每格多 1 个 gap，
 *  到第 28 格累计偏 81px（实测：柱体 pitch 17px、刻度带 pitch 20px）。
 *  跨 k 根柱子的正确宽度：k*BAR_W + (k-1)*BAR_GAP */
const spanW = (k) => k * BAR_W + Math.max(0, k - 1) * BAR_GAP;
/** 内容总宽 = n 根柱子 + (n-1) 个 gap（同样不含尾随 gap）。 */
const chartW = (n) => spanW(n);

/**
 * 每根柱子**按类别拆开**（照参考插件 dsh-context 的 trendChart）：
 *   · 总计模式：`parts[cat]` = 该类这次的上下文量 → 柱体是 7 个类别的堆叠，颜色 = 类别；
 *   · 增量模式：`parts[cat]` = 该类与上一根柱子的差 → 正差向上、负差向下（方向表示正负，颜色仍是类别）。
 * 参考实现的原话："positive category deltas pile UP from the zero line, negative ones hang DOWN
 * from it, both in category colors (direction carries the sign, color the category)"。
 * 之前我们的实现是"整根一个品牌色、负值涂红"，既看不出构成，也让增量模式失去意义。
 */
function barParts(req, prevReq) {
  const out = {};
  for (const c of CATS) {
    const v = metricOf(req, c.key);
    out[c.key] = S.trendMode === 'delta' ? v - (prevReq ? metricOf(prevReq, c.key) : 0) : v;
  }
  if (S.trendCat) {                    // 聚焦某一类时：只保留那一类（其余置 0）
    for (const c of CATS) if (c.key !== S.trendCat) out[c.key] = 0;
  }
  return out;
}
function trendItems() {
  const list = S.trendGran === 'turn'
    ? (() => {                                   // aggregateByTurn：一轮 = 该轮**末步**的请求，带 stepCount
        const out = [];
        for (const r of REQUESTS) {
          const last = out[out.length - 1];
          if (last && last.turn === r.turn) out[out.length - 1] = { ...r, stepCount: (last.stepCount || 1) + 1 };
          else out.push({ ...r, stepCount: 1 });
        }
        return out;
      })()
    : REQUESTS;
  const parts = list.map((r, i) => barParts(r, i > 0 ? list[i - 1] : null));
  const series = parts.map((p) => CATS.reduce((sum, c) => sum + (p[c.key] || 0), 0));
  return { list, series, parts };
}
/** 可见范围（自适应刻度只按眼前这几根算）。 */
function visibleRange(n, scrollEl) {
  if (!S.trendAdaptive || !scrollEl) return [0, n - 1];
  const bw = BAR_W + BAR_GAP;
  const i0 = Math.max(0, Math.floor(scrollEl.scrollLeft / bw) - 1);
  const i1 = Math.min(n - 1, Math.ceil((scrollEl.scrollLeft + scrollEl.clientWidth) / bw) + 1);
  return [i0, i1];
}
/**
 * 刻度：返回整柱上限与零线上下限。
 * 增量模式下零线按 maxUp : maxDown **成比例**分割柱区（参考插件原文：
 * "The zero line splits the bar area PROPORTIONALLY to the larger side, so the px-per-token scale is
 * identical above and below it — a compaction's downward bar reads honestly against a growth bar."），
 * 于是"向下那截"和"向上那截"每一像素代表的量是一样的，不会骗人。
 */
function chartScale(parts, scrollEl) {
  const [i0, i1] = visibleRange(parts.length, scrollEl || null);
  let maxTotal = 1, maxUp = 1, maxDown = 1;
  for (let i = i0; i <= i1; i++) {
    const p = parts[i] || {};
    let up = 0, down = 0;
    for (const c of CATS) {
      const v = p[c.key] || 0;
      if (v >= 0) up += v; else down += -v;
    }
    maxTotal = Math.max(maxTotal, up + down);
    maxUp = Math.max(maxUp, up);
    maxDown = Math.max(maxDown, down);
  }
  const span = Math.max(1, maxUp + maxDown);
  const deltaScale = CHART_H / span;
  const upPx = Math.round(maxUp * deltaScale);
  return { maxTotal, maxUp, maxDown, deltaScale, upPx, downPx: CHART_H - upPx };
}
/* ⚠️ **行上 δ 的对比基线**（照参考插件 0.60.0 `browser.tsx` 逐字抄）：
 *   `turnBaseOf(r) = lastOfTurn(requests, (r.turn ?? 0) - 1)`  ← 上一轮的**最后一步**
 *   live（没选具体步）：比前步 → 最后一条请求；比前轮 → 最后一条请求的上一轮末步
 *   选了一步：  比前轮 → req 的上一轮末步；比前步 → req 的上一条记录
 *   首轮没有基线 ⟹ 全部计为变动（上游的 `zeroBase`）。 */
const turnBaseOf = (r) => lastOfTurn(Math.max(1, (r.turn || 1) - 1));
function deltaRefReq(req) {
  const list = REQUESTS;
  const lastReq = list.length ? list[list.length - 1] : null;
  if (req === null || req === undefined) {
    if (S.deltaBase === 'step') return lastReq;
    return lastReq ? turnBaseOf(lastReq) : null;
  }
  if (S.deltaBase === 'turn') return (req.turn || 1) > 1 ? turnBaseOf(req) : null;   // 首轮：无基线
  const gi = SEQ_IX.get(req.seq);
  return gi === undefined || gi === 0 ? null : REQUESTS[gi - 1];
}

const visibleMax = (series, scrollEl) => (S.trendMode === 'delta'
  ? chartScale(window.__trendParts || [], scrollEl).maxUp
  : chartScale(window.__trendParts || [], scrollEl).maxTotal);
function applyTrendScale() {
  const sc = $('trendScroll');
  if (!sc) return;
  const parts = (window.__trendParts || []);
  const sc0 = chartScale(parts, sc);
  const delta = S.trendMode === 'delta';
  const prevMax = sc.dataset.max;              // 用于判断"刻度上限有没有变"（变了才刷自测面板）
  // 轴标签：增量模式下要显式给出零线上下的量（不再用"红色 = 负"这种讲不清的表达）
  const top = $('trendAxisTop'), q3 = $('trendAxisQ3'), mid = $('trendAxisMid'), q1 = $('trendAxisQ1'), bot = $('trendAxisBottom');
  if (top) top.textContent = fmt(delta ? sc0.maxUp : sc0.maxTotal);
  if (q3) q3.textContent = delta ? '' : fmt(sc0.maxTotal * 0.75);
  if (mid) mid.textContent = delta ? '' : fmt(sc0.maxTotal / 2);
  if (q1) q1.textContent = delta ? '' : fmt(sc0.maxTotal * 0.25);
  if (bot) bot.textContent = delta ? '-' + fmt(sc0.maxDown) : '0';
  const zero = sc.querySelector ? sc.querySelector('.zeroline') : null;
  if (zero) zero.style.bottom = sc0.downPx + 'px';
  const totalScale = CHART_H / Math.max(1, sc0.maxTotal);
  const segH = (v, scale) => Math.max(1, Math.round(Math.abs(v) * scale)) + 'px';
  sc.querySelectorAll('.tbar').forEach((el, i) => {
    const p = parts[i] || {};
    if (delta) {
      // 增量：两臂分别锚在零线下方/上方，段高按同一 px/量 比例（参考插件 deltaScale 的语义）
      const up = el.querySelector ? el.querySelector('.arm-up') : null;
      const down = el.querySelector ? el.querySelector('.arm-down') : null;
      if (up) { up.style.bottom = sc0.downPx + 'px'; up.querySelectorAll('.cseg').forEach((sg) => { sg.style.height = segH(p[sg.dataset.cat], sc0.deltaScale); }); }
      if (down) { down.style.top = sc0.upPx + 'px'; down.querySelectorAll('.cseg').forEach((sg) => { sg.style.height = segH(p[sg.dataset.cat], sc0.deltaScale); }); }
    } else {
      el.querySelectorAll('.cseg').forEach((sg) => { sg.style.height = segH(p[sg.dataset.cat], totalScale); });
    }
  });
  sc.dataset.max = String(delta ? sc0.maxUp : sc0.maxTotal);
  /* 刻度上限也是自测面板上的一个读数。面板已经开着时，这里要把它刷新掉 ——
   * 否则面板会一直留着"这个节点刚被重建、还没算过刻度"的那一帧（实测显示 undefined）。 */
  if (prevMax !== sc.dataset.max && S.selfcheck) renderSelfcheck();
}
/* ---------- 趋势图的 hover 提示（照参考插件的 2 行式自绘 tooltip）----------
 * 文案照抄参考插件 i18n：
 *   按步骤：第 {t} 轮 · 第 {s} 步 (共 {n} 步) ／ 按轮次：第 {t} 轮 · 共 {n} 步
 *   第二行：合计 ≈ {n} ／ {类} ≈ {n}（聚焦时）／ Δ {n}（增量模式）
 * 关键：tip 挂在**滚动容器外面**，用 transform 夹在可视区内；pointer-events:none。 */
function trendTipRows(req, i, series) {
  const n = turnSteps(req.turn);
  const head = S.trendGran === 'turn'
    ? (n > 1 ? `第 ${req.turn} 轮 · 共 ${n} 步` : `第 ${req.turn} 轮 · 共 1 步`)
    : `第 ${req.turn} 轮 · 第 ${req.step} 步 (共 ${n} 步)`;
  const v = series[i] || 0;
  const metric = S.trendMode === 'delta'
    ? `Δ ${v > 0 ? '+' : ''}${fmt(v)}`
    : (S.trendCat ? `${catLabel(S.trendCat)} ≈ ${fmt(Math.abs(v))}` : `合计 ≈ ${fmt(Math.abs(v))}`);
  const rows = [head, metric];
  // 事件行：按步骤时该柱最多一条；按轮次时该轮可能含多条，逐条列出（用户就是靠这行知道 ✂ 是什么）
  for (const ev of markersOfBar(req)) rows.push(`✂ ${KIND_LABEL[ev.kind] || ev.kind}：${ev.label}`);
  return rows;
}
/** 把 tip 贴到该柱子的**可见切片**上（夹在滚动容器可视范围内，绝不越界） */
function syncTrendTip() {
  const sc = $('trendScroll'), tip = $('trendTip');
  if (!sc || !tip || tip.hidden) return;
  const lw = tip.offsetWidth || 120, cw = sc.clientWidth || 300;
  const half = Math.min(lw / 2, cw / 2);
  const col = (Number(tip.dataset.col) || 0) + (BAR_W / 2);
  const cx = Math.min(Math.max(col - sc.scrollLeft, half), cw - half);
  tip.style.transform = `translate(${Math.round(cx - lw / 2)}px, 0)`;
}
function showTrendTip(i, req, series) {
  const tip = $('trendTip');
  if (!tip) return;
  const rows = trendTipRows(req, i, series);
  tip.innerHTML = rows.map((r, k) => `<span class="${k === 2 ? 'tipmark' : ''}">${esc(r)}</span>`).join('');
  tip.dataset.col = String(i * (BAR_W + BAR_GAP));
  tip.hidden = false;
  syncTrendTip();
}
function hideTrendTip() { const tip = $('trendTip'); if (tip) tip.hidden = true; }

/* ⚠️ **趋势图下方的"选中态状态行"**（用户 2026-10-02：「参考插件在点击轮次和步骤时，底下的那一行状态栏会变化……我们要抄过来」）
 * 口径逐条照 `dsh-context` 的 `src/client/components/requestDetail.tsx` 头行（`.lc-detail-head`）：
 *   · 按轮次（这一根柱子 = **该轮的聚合**，也就是该轮最后一步）→ `第 t 轮 · 共 n 步` + 标签 `末步`；
 *   · 按步骤 → `第 t 轮 · 第 s 步（共 n 步）`；
 *   · 该柱带压缩/裁剪事件 → 追加 `✂ 第 t 轮 · 第 s-1→s 步`（事件发生在两根柱子之间）；
 *   · 时间；总计模式给指标 chips，增量模式换成单个带正负色的 `Δ ±net`；
 *   · demo 没有 prompt/output/cacheRead 这三个真实字段，就用**估算合计 + 条数 + 前三个类别**顶上（不编不存在的数字）。 */
function trendDetailHtml(list, parts, selIdx) {
  const r = reqOf();
  const i = selIdx >= 0 ? selIdx : list.findIndex((x) => x.seq === r.seq);
  const steps = turnSteps(r.turn);
  const isTurnAgg = S.trendGran === 'turn' && steps > 1;
  const head = isTurnAgg ? `第 ${r.turn} 轮 · 共 ${steps} 步` : `第 ${r.turn} 轮 · 第 ${r.step} 步（共 ${steps} 步）`;
  const mk = markerOf(r);
  const at = mk ? (r.step > 1 ? `第 ${r.turn} 轮 · 第 ${r.step - 1}→${r.step} 步` : `第 ${r.turn} 轮 · 第 ${r.step} 步`) : '';
  const p = parts[i] || {};
  const total = CATS.reduce((a, c) => a + (p[c.key] || 0), 0);
  const count = visibleOf().length;
  const top = CATS.map((c) => ({ label: catLabel(c.key), v: p[c.key] || 0, color: c.color }))
    .filter((x) => x.v > 0).sort((a, b) => b.v - a.v).slice(0, 3)
    .map((x) => `<span class="td-cat" style="color:${x.color}">${esc(x.label)} ${fmt(x.v)}</span>`).join('');
  let metric;
  if (S.trendMode === 'delta') {
    const prev = i > 0 ? (parts[i - 1] || {}) : {};
    const net = CATS.reduce((a, c) => a + ((p[c.key] || 0) - (prev[c.key] || 0)), 0);
    metric = `<span class="td-metric ${net >= 0 ? 'up' : 'down'}">Δ ${net > 0 ? '+' : ''}${fmt(net)}</span>`
      + `<span class="cap">（与上一根柱子比：涨在上面、跌在下面）</span>`;
  } else {
    metric = `<span class="td-metric">估算合计 ≈ ${fmt(total)}</span><span class="td-metric">${count} 条</span>`;
  }
  return `<div class="trenddetail">
    <b>${esc(head)}</b>
    ${isTurnAgg ? '<span class="td-tag">末步</span>' : ''}
    ${mk ? `<span class="td-tag" title="${esc(mk.label)}">✂ ${esc(at)}</span>` : ''}
    <span class="td-time">${esc(r.time)}${isLive() ? ' · 当前（下一次请求）' : ''}</span>
    ${metric}
    ${top ? `<span class="td-sep"></span>${top}` : ''}
  </div>`;
}
function renderTrend() {
  const { list, series, parts } = trendItems();
  window.__trendSeries = series;
  window.__trendParts = parts;                       // applyTrendScale 要按类别重算每段高度
  const sc0 = chartScale(parts, null);               // 首屏按整段历史；rAF 里再按可见范围自适应收紧
  const maxAll = S.trendMode === 'delta' ? sc0.maxUp : sc0.maxTotal;
  const selIdx = list.findIndex((r) => r.seq === S.selSeq);
  const granLabel = S.trendGran === 'turn' ? `按轮次（共 ${REQUESTS[REQUESTS.length - 1].turn} 轮）` : `按步骤（共 ${REQUESTS.length} 次请求）`;
  const markers = list.map((r) => markersOfBar(r));
  // Duration overlay: turn bars sum the turn's steps; step bars use the step's own figure.
  const durations = list.map((r) => (S.trendGran === 'turn'
    ? reqsOfTurn(r.turn).reduce((n, q) => n + activeMsOf(q), 0)
    : activeMsOf(r)));
  const maxActive = Math.max(1, ...durations);
  const durationPoints = durations.map((ms, i) => `${i * (BAR_W + BAR_GAP) + BAR_W / 2},${Math.round(CHART_H - (ms / maxActive) * CHART_H)}`).join(' ');
  const enter = !!S.trendEnter;      // 逐根升起：只在切粒度/模式/自适应时播（照上游 lc-bar-in）
  S.trendEnter = false;

  $('cardTrend').innerHTML = `
    <div class="card-title">上下文趋势
      <span class="hint">${S.trendCat ? `聚焦 <b style="color:${catColor(S.trendCat)}">${esc(catLabel(S.trendCat))}</b> <a href="#" data-act="clearCat">（全部）</a>` : ''}</span>
      <span class="grow" style="flex:1"></span>
      <button class="seg" data-trend="gran" data-v="turn" aria-pressed="${S.trendGran === 'turn'}" data-explain="trend.gran">按轮次</button>
      <button class="seg" data-trend="gran" data-v="step" aria-pressed="${S.trendGran === 'step'}" data-explain="trend.gran">按步骤</button>
      <span class="segsep"></span>
      <button class="seg" data-trend="mode" data-v="total" aria-pressed="${S.trendMode === 'total'}" data-explain="trend.mode">总计</button>
      <button class="seg" data-trend="mode" data-v="delta" aria-pressed="${S.trendMode === 'delta'}" data-explain="trend.mode">增量</button>
      <span class="segsep"></span>
      <button class="seg" data-trend="dna" aria-pressed="${S.trendDna}" data-explain="trend.dna">DNA</button>
      <button class="seg" data-trend="adaptive" aria-pressed="${S.trendAdaptive}" data-explain="trend.adaptive">自适应</button>
      <button class="seg" data-trend="duration" aria-pressed="${S.trendDuration}" data-explain="trend.duration">耗时</button>
    </div>
    <div class="trendwrap">
      <div class="axis">
        <span id="trendAxisTop" class="at-top">${fmt(maxAll)}</span>
        <span id="trendAxisQ3" class="at-q3">${S.trendMode === 'delta' ? '' : fmt(maxAll * 0.75)}</span>
        <span id="trendAxisMid" class="at-mid">${S.trendMode === 'delta' ? '' : fmt(maxAll * 0.5)}</span>
        <span id="trendAxisQ1" class="at-q1">${S.trendMode === 'delta' ? '' : fmt(maxAll * 0.25)}</span>
        <span id="trendAxisBottom" class="at-bot">${S.trendMode === 'delta' ? '-' + fmt(sc0.maxDown) : '0'}</span>
      </div>
      ${S.trendDuration ? `<div class="axis axis-r">
        <span class="at-top">${fmtDur(maxActive)}</span>
        <span class="at-q3">${fmtDur(Math.round(maxActive * 0.75))}</span>
        <span class="at-mid">${fmtDur(Math.round(maxActive * 0.5))}</span>
        <span class="at-q1">${fmtDur(Math.round(maxActive * 0.25))}</span>
        <span class="at-bot">0</span>
      </div>` : ''}
      <div class="trendpos">
      <div class="chart-tip" id="trendTip" hidden></div>
      <div class="trendscroll" id="trendScroll">
        <div class="trendinner" style="width:${chartW(list.length)}px">
          <div class="markers">${markers.map((evs, i) => (evs.length
            ? `<span class="mark" data-marki="${i}" data-explain="trend.mark" style="left:${i * (BAR_W + BAR_GAP)}px;width:${BAR_W}px">✂${evs.length > 1 ? '×' + evs.length : ''}</span>`
            : '')).join('')}</div>
          <div class="bars">
            ${S.trendMode === 'delta' ? '' : `<div class="grid" aria-hidden="true">
              <i class="gl" style="top:0"></i><i class="gl" style="top:28px"></i><i class="gl" style="top:56px"></i><i class="gl" style="top:84px"></i><i class="gl zero" style="top:112px"></i>
            </div>`}
            ${S.trendMode === 'delta' ? `<i class="zeroline" style="bottom:${sc0.downPx}px"></i>` : ''}
            ${S.trendDuration ? `<svg class="dcurve" width="${spanW(list.length)}" height="${CHART_H}" aria-hidden="true"><polyline points="${durationPoints}"></polyline></svg>` : ''}
            ${list.map((r, i) => {
              const v = series[i] || 0, p = parts[i] || {};
              const sel = r.seq === S.selSeq;
              /* 整列都是命中区：色块画在内层 .tbar-fill 上（照参考插件 dsh-context 的 .lc-bar）。
               * 顺带把"这一轮里的其它柱子"标出来（in-turn）——按步骤模式下一轮有多根，
               * 光靠一根柱子的框看不出点中的是哪一轮。 */
              const inTurn = !sel && r.turn === S.selTurn;
              const label = `${S.trendGran === 'turn' ? `第 ${r.turn} 轮 · 共 ${r.stepCount || turnSteps(r.turn)} 步` : `第 ${r.turn} 轮 · 第 ${r.step} 步`} · ${S.trendMode === 'delta' ? 'Δ' : '≈'}${fmt(Math.abs(v))}`;
              // 每段 = 一个类别（只有有量才渲染）；颜色走 CATS，与右侧分类树同源
              /* sign：'up' 只画正差、'down' 只画负差（undefined = 总计模式，全画）。
               * 不筛的话两臂会一模一样 —— 实测踩过：每根柱子上下两臂内容完全相同，总高翻倍。 */
              const segs = (vals, scale, sign) => CATS.map((c) => {
                const sv = vals[c.key] || 0;
                if (!sv) return '';
                if (sign === 'up' && sv <= 0) return '';
                if (sign === 'down' && sv >= 0) return '';
                return `<i class="cseg" data-cat="${c.key}" style="height:${Math.max(1, Math.round(Math.abs(sv) * scale))}px;background:${c.color}"></i>`;
              }).join('');
              const totalScale = CHART_H / Math.max(1, sc0.maxTotal);
              const inner = S.trendDna
                ? `<i class="tbar-fill tbar-stack"><b class="dnafill" style="height:${Math.max(1, Math.round(v / Math.max(1, sc0.maxTotal) * CHART_H))}px;background:${dnaGradientOf(p)}"></b></i>`
                : S.trendMode === 'delta'
                  ? `<i class="tbar-fill tbar-diverge">
                     <i class="arm arm-up" style="bottom:${sc0.downPx}px">${segs(p, sc0.deltaScale, 'up')}</i>
                     <i class="arm arm-down" style="top:${sc0.upPx}px">${segs(p, sc0.deltaScale, 'down')}</i>
                   </i>`
                  : `<i class="tbar-fill tbar-stack">${segs(p, totalScale)}</i>`;
              return `<button class="tbar${enter ? ' enter' : ''}${sel ? ' sel' : ''}${inTurn ? ' in-turn' : ''}" data-i="${i}" data-seq="${r.seq}" data-explain="trend.pick"
                        aria-label="${esc(label)}"
                        data-turn="${r.turn}" style="width:${BAR_W}px;--i:${Math.min(i, 40)}">${inner}</button>`;
            }).join('')}
          </div>
          <div class="strip">${S.trendGran === 'step'
            ? [...new Set(list.map((r) => r.turn))].map((t) => {
                const k = turnSteps(t);
                return `<button class="tcell${t % 2 ? " alt" : ""}" data-turn="${t}" style="width:${spanW(k)}px" title="第 ${t} 轮（共 ${k} 步）→ 切到按轮次并定位到这一轮" data-explain="trend.strip">${t}</button>`;
              }).join('')
            : list.map((r) => `<button class="tcell${r.turn % 2 ? ' alt' : ''}${r.turn === S.selTurn ? ' is-sel' : ''}" data-seq="${r.seq}" data-explain="trend.strip" style="width:${spanW(1)}px" title="第 ${r.turn} 轮 · 共 ${r.stepCount} 步 → 选中末步">${r.turn}</button>`).join('')}
          </div>
        </div>
      </div>
      </div>
      </div>
    </div>
    ${trendDetailHtml(list, parts, selIdx)}
    `;  /* 底部那一条（步级快捷片 + 上一轮/下一轮/上一步/下一步）按用户 2026-10-01 的意见删掉：
           柱体自身 hover 就报"第几轮 / 第几步"，点一下就选中；那一排只是重复信息、还抢注意力。
           柱子下面那行轮号刻度带保留 —— 它是图表的坐标轴，不是导航。 */

  const c = $('cardTrend');
  c.querySelectorAll('[data-trend]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.trend;
      if (k === 'gran') { S.trendGran = b.dataset.v; S.trendEnter = true; }
      if (k === 'mode') { S.trendMode = b.dataset.v; S.trendEnter = true; }
      if (k === 'adaptive') { S.trendAdaptive = !S.trendAdaptive; S.trendEnter = true; }
      if (k === 'duration') { S.trendDuration = !S.trendDuration; S.trendEnter = true; }
      if (k === 'dna') { S.trendDna = !S.trendDna; if (S.trendDna) S.trendMode = 'total'; S.trendEnter = true; }
      render();
    };
  });
  /* hover 联动（照上游 `activeTurn`：先"悬停轮号格"，否则"悬停柱子"；选中不参与）：
   * 纯 DOM 加类，不重画 —— 悬停不触发 render（否则 tip 会被重建掉）。 */
  const setHoverTurn = (turn) => {
    c.querySelectorAll('.tbar').forEach((b) => b.classList.toggle('turn-hover', !!turn && turnOfEl(b) === turn));
    c.querySelectorAll('.tcell').forEach((x) => x.classList.toggle('turn-hover', !!turn && turnOfEl(x) === turn));
  };
  c.querySelectorAll('.tcell').forEach((x) => {
    x.addEventListener('mouseenter', () => setHoverTurn(turnOfEl(x)));
    x.addEventListener('mouseleave', () => setHoverTurn(null));
  });
  c.querySelectorAll('.tbar').forEach((b) => {
    b.addEventListener('mouseenter', () => setHoverTurn(turnOfEl(b)));
    b.addEventListener('mouseleave', () => setHoverTurn(null));
  });
  c.querySelectorAll('.tbar').forEach((b) => {
    const i = Number(b.dataset.i);
    const req = () => reqBySeq(b.dataset.seq) || list[i];
    // hover / 键盘聚焦：立刻显示（原生 title 有延迟，所以自绘 —— 参考插件的原话）
    b.onmouseenter = () => showTrendTip(i, req(), series);
    b.onfocus = () => showTrendTip(i, req(), series);
    b.onblur = () => hideTrendTip();
    b.onclick = () => {
      const r = req();
      const label = S.trendGran === 'turn' ? `已选第 ${r.turn} 轮（切到该轮末步）` : `已选第 ${r.turn} 轮 · 第 ${r.step} 步`;
      selectReq(r, label);
      showTrendTip(i, r, series);   // 触屏没有 hover：点一下就常显，直到滑开或换一根
    };
  });
  // ✂ 标记自己也要能 hover 出提示（用户就是因为它没有任何说明才来问的）
  c.querySelectorAll('.mark').forEach((mk) => {
    const i = Number(mk.dataset.marki);
    mk.onmouseenter = () => showTrendTip(i, list[i], series);
    mk.onclick = () => { const r = list[i]; if (r) selectReq(r, `已跳到 ✂ 所在的那一次：第 ${r.turn} 轮 · 第 ${r.step} 步`); };
  });
  const wrap = c.querySelector('.trendpos');
  if (wrap) { wrap.onmouseleave = () => hideTrendTip(); }
  c.querySelectorAll('.tcell').forEach((b) => { b.onclick = () => trendCellAct(b); });
  c.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => {
      const a = b.dataset.act;
      if (a === 'clearCat') { S.trendCat = null; render(); return; }
    };
  });
  const sc = $('trendScroll');
  sc.onscroll = () => { if (S.trendAdaptive) applyTrendScale(); syncTrendTip(); };
  containHorizontalOverscroll(sc);   // 滑到头不把整页带走（移动端尤其重要）
  /* ⚠️ 必须**同步**先算一次刻度：render() 紧接着就调 renderSelfcheck()，而自测面板要读 data-max。
   * 只把计算排进下面的 rAF 的话，面板拿到的是"刚重建、还没算过"的节点 → 显示 undefined（实测踩过）。 */
  applyTrendScale();
  /* 点轮号条后的"聚焦"：**同步**把这一格的**中心**对到视口中心（照参考插件的
   * `gi * (BAR_W + BAR_GAP) + BAR_W / 2 - clientWidth / 2`；这里用该格的实际位置算，两种粒度都对）。
   * 只消费一次（等价于参考的 `onFocusTurnHandled`）—— 之后滚动仍按"选中那根柱子居中"的常规逻辑。 */
  if (S.focusTurn !== null) {
    const t = S.focusTurn;
    S.focusTurn = null;
    /* ⚠️ 两种粒度下刻度带的格子属性不同：**按步骤**模式用 `data-turn`；**按轮次**模式是 `list.map()` 出来的，
     * 只有 `data-seq` ⟹ 必须按"第几格"找（实测：只按 data-turn 找会落空、居中静默失效）。 */
    const cell = focusCellOf(sc, t, list);
    if (cell) {
      sc.scrollLeft = Math.max(0, cell.offsetLeft + cell.getBoundingClientRect().width / 2 - sc.clientWidth / 2);
      sc.__focused = true;
      toast(`已定位到第 ${t} 轮`);
    } else {
      /* ⚠️ 找不到格子**必须如实报**（实测踩过：只按 `data-turn` 找，在按轮次模式下必然落空，
       * 而当时是静默的 ⟹ 界面看不出错）。这条也让护栏能抓住回归。 */
      toast(`没找到第 ${t} 轮在刻度带上的位置（定位失败）`, 'err');
    }
  }
  requestAnimationFrame(() => {
    applyTrendScale();
    if (sc.querySelector('.tbar.sel') && S.focusTurn === null) {
      const sel = sc.querySelector('.tbar.sel');
      /* 只有"刚刚聚焦过某一轮"时才跳过常规居中：用一次标记避免 rAF 覆盖掉上面的聚焦滚动。 */
      if (!sc.__focused) sc.scrollLeft = Math.max(0, sel.offsetLeft - sc.clientWidth / 2);
    }
    sc.__focused = false;
    applyTrendScale();
  });
}

/**
 * 一轮里**最后一条用户消息**（R1.4 的入口要用它）。
 * 从该轮最后一步往前找：哪一步里有用户消息，就取那一步里最后一条用户消息。
 */
function turnLastUser(turn) {
  const reqs = reqsOfTurn(turn);
  for (let i = reqs.length - 1; i >= 0; i--) {
    const us = nodesOfReq(reqs[i], true).filter((n) => n.cat === 'user');
    if (us.length) return { req: reqs[i], node: us[us.length - 1] };
  }
  return null;
}
/**
 * R1.4「改这一轮的用户消息」：切到该轮的**最后一条用户消息** → 展开「用户消息」类 →
 * 滚到那一条并把内联编辑器展开（预填全文，不是 80 字预览）。
 * ⚠️ 旧实现只有一句 `document.querySelector('[data-turn=N]').click()`，而 `[data-turn]`
 * **只在"按步骤"模式的刻度格里才有** → 默认（按轮次）模式下点了等于没点
 * （用户 2026-10-01 实测："按钮点击了没有效果？"）。而且它压根没做 R1.4 要求的后两件事。
 * @returns 是否找到并展开（false = 这一轮没有用户消息，按钮应为置灰态）
 */
function renderEvents() {
  $('cardEvents').innerHTML = `
    <div class="card-title">上下文事件 <span class="hint">（压缩 / 裁剪，会标在趋势图上 · 一旦发生不可逆）</span></div>
    ${(() => {
      /* 用户 2026-10-01（两条）：「内容不变、不拟真」+「会变的和不变的都挤在一起、都是浅灰、不醒目」
       * ⟹ ① 事件随当前这一步变化；② **会变的内容做成事件行**（已发生＝有色条+实心标记，尚未发生＝虚线灰），
       *    不会变的说明收成最后一行小字（它不随位置变，就不该占视觉重量）。 */
      const cur = reqOf().seq;
      const done = EVENTS.filter((e) => e.seq <= cur);
      const later = EVENTS.filter((e) => e.seq > cur);
      const row = (e, isDone) => {
        const at = REQUESTS.find((r) => r.seq >= e.seq) || {};
        return `<div class="evrow ${isDone ? 'is-done' : 'is-todo'}">
          <span class="evicon">✂</span>
          <span class="evmain"><b>${esc(KIND_LABEL[e.kind])}</b><span class="evlabel">${esc(e.label)}</span></span>
          <span class="evat">第 ${at.turn} 轮 · 第 ${at.step} 步</span>
          <span class="evstate">${isDone ? '已发生' : '尚未发生'}</span>
        </div>`;
      };
      return `<div class="evsum">看的是<b>第 ${reqOf().turn} 轮 · 第 ${reqOf().step} 步</b>这一刻
        <span class="evchip evchip-done">已发生 ${done.length}</span>
        <span class="evchip evchip-todo">还没发生 ${later.length}</span></div>
        <div class="evlist">${done.map((e) => row(e, true)).join('')}${later.map((e) => row(e, false)).join('')}</div>
        <div class="cap evhint"><b>这一栏是干什么用的</b>：告诉你上下文在哪一轮被压掉 / 剪掉过。
          被压掉的条目从此改不了，压缩也不可逆 —— 灰色那几条是<b>还没发生</b>的。
          每个事件标在它之后的第一个请求上（点趋势图上的 ✂ 可跳到那一次）。共 ${TOTAL_TURNS} 轮 / ${REQUESTS.length} 次请求。</div>`;
    })()}`;
}

/* ------------------------------------------------------------------ 6. 右侧浏览器 */
function ability(node) {
  const gone = goneMap();
  const repl = isReplacement(node.seq);
  const shadowed = gone[node.seq] !== undefined && !repl;
  const type = node.type;
  /* 迁移能力（docs/03 R2.1 / R4.6）：
   *   · inert（系统提示词 / 工具定义）：真正内容由目标预设生成，不把普通文本冒充系统层；
   *   · assistant/message：可编辑迁移副本，旧会话日志不改；
   *   · 被压缩埋掉 / 被遮蔽的原文：已经够不到。 */
  const inert = node.cat === 'system' || node.cat === 'tools';
  const canRewrite = !inert && !shadowed && !node.compacted;
  return {
    canRewrite, shadowed, isReplacement: repl, inert,
    /* 「高级编辑」只收工具结果：一轮几十条、要改的概率低；助手消息属于普通迁移编辑。 */
    advancedOnly: node.cat === 'tool',
    isToolResult: type === 'tool/result',
    blockReason: inert ? '系统提示词 / 工具定义由目标预设生成：不能直接改'
      : shadowed ? `这一条已被 #${gone[node.seq]} 接替，已不在模型可见内容里`
      : node.compacted ? '这一条被压缩埋掉了：改写够不到它'
      : type === 'system/message' ? '系统提示词不可改' : ''
  };
}
const EDGES = () => {
  const e = {};
  REQUESTS.forEach((r) => Object.entries(r.gone || {}).forEach(([f, t]) => { e[Number(f)] = t; }));
  S.applied.forEach((a) => { e[a.replacedSeq] = a.newSeq; });
  return e;
};
function familyOf(seq) {
  const e = EDGES(), back = {};
  Object.entries(e).forEach(([f, t]) => { back[t] = Number(f); });
  let first = seq; const g = new Set();
  while (back[first] !== undefined && !g.has(first)) { g.add(first); first = back[first]; }
  const chain = []; let cur = first;
  while (cur !== undefined && !g.has('f' + cur)) { g.add('f' + cur); chain.push(cur); cur = e[cur]; }
  return chain;
}
function versionsOf(node) {
  const fam = familyOf(node.seq);
  return fam.map((seq, i) => {
    const n = nodeOf(seq) || {}, ap = S.applied.find((a) => a.newSeq === seq);
    return { seq, kind: i === 0 ? 'origin' : (ap && /回滚/.test(ap.reason || '') ? 'rollback' : 'edit'), time: ap ? ap.time : ((n.versions && n.versions[0] && n.versions[0].time) || '—'), text: n.text || '', why: ap ? ap.reason : '' };
  });
}
function rowHtml(node) {
  const a = ability(node), gone = goneMap();
  const chain = S.applied.filter((x) => x.replacedSeq === node.seq);
  const isNew = isReplacement(node.seq);
  const open = S.openElem === node.seq;
  const draft = draftOf(node.seq)
    ? '<span class="chip-draft" title="已保存在插件本地：当前会话的模型看不到。开子会话时，改后的正文会逐字带进那个新会话的第一句话">已改（本地）</span>'
    : '';
  /* 被遮蔽的原文行：**只留一句原因**（原来叠了三句："已被 #K 接替" + "（这里被改过）" + 截断的原因词），
   * 并且必须给"跳过去改当前可见那条"的入口 —— 用户 2026-10-02 实测："编辑并应用之后整条变灰、没法再改"。 */
  const tail = isNew ? '<span class="chain">（这是替换后的新条目）</span>'
    : (gone[node.seq] !== undefined ? `<span class="chip-shadow">已被 #${gone[node.seq]} 接替</span>` : '');
  const chainChip = (a.shadowed || !chain.length) ? '' : '<span class="chain">（这里被改过）</span>';
  return `<div class="row${a.shadowed ? ' shadowed' : ''}${excludedOf(node.seq) ? ' deleted' : ''}">
    <button class="row-main" data-elem="${node.seq}" data-explain="row.toggle">
      <i class="catsq" style="background:${catColor(node.cat)}" title="点色块 = 趋势图聚焦这一类" data-focus="${node.cat}"></i>
      <span class="tagchip">${catLabel(node.cat)}</span>${node.name ? `<span class="tagchip">${esc(node.name)}</span>` : ''}
      <span class="preview">${esc((effTextOf(node) || '').slice(0, 90))}</span>
      <span class="tok">≈${fmt(node.tokens)}</span>
    </button>
    ${open ? `<div class="row-body"><div class="meta">#${node.seq} · ${esc(node.type)}${effErrOf(node) ? ' · 错误结果' : ''}${node.compacted ? ' · 被压缩埋掉' : ''}${savedEditOf(node.seq) ? ' · <b>显示的是你本地保存的版本</b>（原文仍在会话日志里，模型看到的仍是原文）' : ''}</div>${esc(effTextOf(node))}</div>` : ''}
    ${a.inert ? '' : (() => {
      /* ⚠️ 用户 2026-10-02：「上下文的编辑我们都沟通好了，**只有编辑就行了**。」
       * ⟹ 行上的动作**只有**（有本地改动时的）`丢弃这条改动` + （可编辑行的）`编辑`；
       * 旧模型的残留（`版本历史` / `从这一版恢复` / `去改现在这条` / `写一句更正`）全部删除。
       * 改不了的行只留一句**说明**（为什么没有「编辑」），不给任何其他动作。 */
      const acts = [];
      const deleted = excludedOf(node.seq);
      /* 2026-10-09（`docs/03` R4.8）：`删除` = 这一条不写进新会话。它与「编辑」**互不干扰**
       *（旧口径"标了就清掉改动 / 改了就把标记清掉"作废）⟹ 删除后改稿原样留着，取消删除就回来。
       * 助手消息改不了，但仍可以删除 —— 那是它唯一的处置手段。 */
      const canDelete = !node.compacted && !a.shadowed;
      const deleteBtn = !canDelete || (a.advancedOnly && !S.sw.advanced) ? ''
        : deleted
          ? `<button class="btn sm ghost" data-act="unexclude" data-seq="${node.seq}" data-explain="act.exclude">取消删除</button>`
          : `<button class="btn sm ghost" data-act="exclude" data-seq="${node.seq}" data-explain="act.exclude">删除</button>`;
      if (deleted) {
        acts.push('<span class="chip-excluded" title="这一条不会写进新会话；取消删除可原样恢复（含你改过的正文）">已删除</span>');
        acts.push(deleteBtn);
      } else if (a.canRewrite) {
        acts.push(a.advancedOnly && !S.sw.advanced
          ? '<span class="chip-soft" title="工具结果的「编辑」属于高级编辑：打开顶部「高级编辑」开关即可看到（避免几十条工具结果把常用动作淹掉）">高级编辑</span>'
          : `<button class="btn sm" data-act="edit" data-seq="${node.seq}" data-explain="act.edit">编辑</button>`);
        if (deleteBtn) acts.push(deleteBtn);
      } else if (node.type === 'assistant/message') {
        acts.push(`<span class="badge-asst" title="${esc(a.blockReason)}">助手消息改不了</span>`);
        if (deleteBtn) acts.push(deleteBtn);
      } else if (!a.shadowed) {
        /* 被遮蔽的行：上面的 `tail` 已经写了「已被 #K 接替」——**不重复第二个标记**。 */
        acts.push(`<span class="chip-soft" title="${esc(a.blockReason)}">${esc(a.blockReason.slice(0, 16))}…</span>`);
      }
      /* 「丢弃这条改动」：只要这一行有本地改稿就给 —— **删除态下也给**（那就是 R4.8 的
       *「已删除编辑稿 ──丢弃这条改动──▶ 已删除原文」，只清正文、保持删除态）。 */
      if (draftOf(node.seq)) {
        /* ⚠️ 用户 2026-10-02：`已改（本地）` 与 `已保存（本地）` **说的是同一件事** ⟹ 只留 `#seq` 旁边那一个
         *（rowHtml 顶部已经渲染），这里只放动作本身。 */
        acts.push(`<button class="btn sm ghost" data-act="dropDraft" data-seq="${node.seq}" data-explain="act.edit">丢弃这条改动</button>`);
      }
      return `<div class="actions" data-rowactions="${node.seq}">
      <span class="seq">#${node.seq}</span>${draft}${tail}${chainChip}
      ${acts.join('\n      ')}
    </div>`;
    })()}
    ${S.editor && S.editor.seq === node.seq ? editorHtml() : ''}
  </div>`;
}
/** 用**人话**描述"这一条是哪一条"：轮 / 步 / 类别 / 正文开头。`#seq` 只是日志里的编号，退居次要。 */
function nodeWhere(n) {
  const r = reqOf();
  return `第 ${r.turn} 轮 · 第 ${r.step} 步 · ${catLabel(n.cat)}`;
}
const nodeExcerpt = (n, len = 26) => `“${String(n.text || '').replace(/\s+/g, ' ').slice(0, len)}…”`;

/* 输入去向标记（`docs/03` R3.3.3）：**界面上每一处"让你写字"的地方都必须带一个**，只有两种取值。
 * 用户 2026-10-02：「整个 Demo 都存在这个问题：哪些编辑了模型能看到、哪些看不到……给人类可能简单一些，
 * 如果给 Agent，就要写清楚，避免漂移」⟹ 给模型看的那一档**必须提醒怎么写**。 */
const DEST_CARRY = '<span class="chip-soft dest-model" title="这段字只存在插件本地：当前会话的模型看不到；只有你点「开启子会话」时，改写后的正文才会逐字带进那个新会话的第一句话（那边的模型才读到）">只写本地 · 开子会话时才带进去</span>';
/** 有门槛的"会进模型"：编辑草稿要**点「应用到会话」之后**模型才看得到（两步语义，R3.3）。 */
/** 钉住这一档：**本会话看不到**，但会在"新快照 + 新子会话启动"时逐字带进那个新会话（`docs/11` D9）。
 *  用户 2026-10-02 二次纠正：「不是钉住了以后模型立刻就能读到它，而是钉住了以后，在新快照、并且在新子会话启动的时候，才会读到它」。 */

function editorHtml() {
  const st = S.editor, blocked = S.sw.turnOpen || !S.sw.live;
  const node = nodeOf(st.seq);              // 字段要按**底层类型**给（R3.2）：工具结果只给内容文本 + isError
  /* ⚠️ **编辑器只有一种**（用户 2026-10-02：「上下文的编辑只有编辑就行了」）：
   * 旧模型的 `批注` / `钉住` 两种编辑器已删除，这里只剩"编辑这一条"。 */
  const title = `编辑第 ${reqOf().turn} 轮 · 第 ${reqOf().step} 步的这一条`;
  const note = '保存只把改动存在插件本地（当前会话的模型看不到）；点「开启子会话」时，改后的正文才会逐字写进那个新会话的第一句话。';
  const multiPara = /\n\s*\n/.test(String(st.text || ''));
  /* ③ 左上角飘一个「?」——与讲解模式序号同一种做法（贴着元素，一眼知道对应谁）。
   *    用户 2026-10-01：「我说的问号不是在按钮后面单独加一个问号……这么做用户体验看着很差」。 */
  const q = (key, label) => `<span class="qfloat" role="button" tabindex="0" data-help="${key}"
      title="${esc(label)}：点这里看它是做什么的（不影响这个按钮）">?</span>`;
  return `<div class="editor">
    <p class="etitle">${esc(title)}</p>
    <p class="enote">${esc(note)}</p>
    ${multiPara ? '<p class="enote">这条消息有多个文本段落；改写后会合并为一段。</p>' : ''}
    ${node && node.type === 'tool/result' ? `
      <label class="field"><span>结果文本${DEST_CARRY}<span class="cap">（工具结果只能改内容文本与错误标记）</span></span><textarea rows="4" id="edT">${esc(st.text)}</textarea></label>
      <label class="field" style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="edErr" style="width:auto;min-height:0" ${node.err ? 'checked' : ''}><span style="margin:0">标记为错误${DEST_CARRY}</span></label>`
    : `
      <label class="field"><span>正文${DEST_CARRY}<span class="cap">（这里预填的是宿主全文，不是列表里那种 80 字预览；改完点「保存」只存本地）</span></span><textarea rows="4" id="edT">${esc(st.text)}</textarea></label>
      <details class="adv"><summary>高级：思考文本（可选，多数消息没有）</summary>
        <p class="cap">思考文本是模型的 reasoning 块；用户自己发的消息通常没有。留空即沿用原文。</p>
        <label class="field"><span>思考文本${DEST_CARRY}</span><textarea rows="2" id="edR">${esc(st.reasoning || '')}</textarea></label>
      </details>`}
    ${blocked ? `<p class="eblocked">${S.sw.turnOpen ? '当前轮次还没结束 —— 改动只能在轮次边界提交。' : '这个会话不在本进程里，只能查看，不能编辑。'}</p>` : ''}
    ${S.editorError ? `<p class="emsg-err">${esc(S.editorError)}</p>` : ''}
    ${S.editorOk ? `<p class="emsg-ok">${esc(S.editorOk)}</p>` : ''}
    <p class="cap esteps">点<b>「保存」</b> → <b>只存本地</b>：当前会话的模型看不到它。等你点<b>「开启子会话」</b>时，改后的正文会逐字带进那个新会话的第一句话。</p>
    <div class="efoot">
      <span class="qwrap"><button class="btn sm" data-act="esubmit" ${blocked ? 'disabled' : ''}>保存</button>${q('act.edit', '这个按钮')}</span>
      <span class="qwrap"><button class="btn sm ghost" data-act="ecancel">取消（Esc）</button></span>
      <span class="cap">Cmd/Ctrl + Enter 提交</span>
    </div>
  </div>`;
}
function renderBrowser() {
  const nodes = surfaceOf(), r = reqOf();
  const total = visibleOf().reduce((s, n) => s + n.tokens, 0);
  const byCat = {}; CATS.forEach((c) => { byCat[c.key] = nodes.filter((n) => n.cat === c.key); });
  const gone = goneMap();
  $('cardBrowser').innerHTML = `
    <div class="card-title">上下文浏览器 <span class="hint" title="按模型读取上下文的次序逐条展示每一项：系统提示词、工具定义，然后是按时间排列的消息">DNA 模式</span>
      <span class="grow" style="flex:1"></span>
      ${/* 对比基线（照参考插件 0.60.0 的 .lc-gran + browser.base.* 文案逐字抄） */ ''}
      <span class="gran" role="group" title="变动对比的基线：比前步＝与上一步对比；比前轮＝与上一轮最后一步对比（首轮无基线，全部计为变动）" data-explain="browser.base">
        <button type="button" class="granbtn${S.deltaBase === 'step' ? ' on' : ''}" data-base="step" data-explain="browser.base">比前步</button>
        <button type="button" class="granbtn${S.deltaBase === 'turn' ? ' on' : ''}" data-base="turn" data-explain="browser.base">比前轮</button>
      </span>
      ${/* ⚠️ **两级选择器**（用户 2026-10-02 裁定 = 方案 B：给选择器加量级保护）：
           *  列表规模从 N（全部请求）降到 **T + S**（轮数 + 该轮步数）。
           *  实测（Chromium）：N=2,000 建 DOM 23.4ms、N=10,000 = 128.8ms；两级在「1000 轮 × 4 步」下 ≈ 1,000 + 4 项。
           *  ⚠️ 上游 0.60.0 是**一个**下拉（`lc-br-pick`）——这里是我们**有意偏离**上游的一处，理由见 `docs/05` §1.5 的量级约束。 */ ''}
      <span class="pickwrap" data-explain="turn.pick"><select class="btn sm" id="turnPick" title="选轮次">
        ${Array.from({ length: TOTAL_TURNS }, (_, i) => i + 1).map((t) => `<option value="${t}" ${t === S.selTurn ? 'selected' : ''}>第 ${t} 轮（共 ${turnSteps(t)} 步）</option>`).join('')}
      </select></span>
      <span class="pickwrap" data-explain="step.pick"><select class="btn sm" id="stepPick" title="选步骤">
        ${reqsOfTurn(S.selTurn).map((x) => `<option value="${x.seq}" ${x.seq === S.selSeq ? 'selected' : ''}>第 ${x.step} 步（共 ${turnSteps(S.selTurn)} 步） · ${x.time}</option>`).join('')}
        ${S.selTurn === TOTAL_TURNS ? `<option value="live" ${isLive() ? 'selected' : ''}>当前（下一次请求）</option>` : ''}
      </select></span>
    </div>
    <div class="cap" style="margin-bottom:6px">${esc(isLive() ? '当前 · 下一次请求' : `第 ${r.turn} 轮 · 第 ${r.step} 步（共 ${turnSteps(r.turn)} 步）`)} · 估算合计 ≈ ${fmt(total)} tokens${markerOf(r) ? ` · ✂ ${esc(markerOf(r).label)}` : ''}</div>
    <div id="catList">${CATS.map((c) => {
      const list = byCat[c.key] || [];
      const vis = list.filter((n) => gone[n.seq] === undefined || isReplacement(n.seq));
      const t = vis.reduce((s, n) => s + n.tokens, 0);
      const open = S.openCat === c.key;
      /* δ 两个标记：逐字照参考插件 0.60.0 的行结构（`lc-br-delta` / `lc-br-tdelta` + `-up| -down`）。
       * 首轮没有基线 ⟹ prev 计 0，于是"全部计为变动"（上游 zeroBase 的口径）。 */
      const ref = deltaRefReq(reqOf());
      const prevN = ref ? nodesOfReq(ref, true).filter((n) => n.cat === c.key) : null;
      const prevT = ref ? prevN.reduce((sum, n) => sum + n.tokens, 0) : null;
      const countDelta = prevN ? vis.length - prevN.length : null;
      const tokenDelta = prevT !== null ? t - prevT : null;
      return `<div>
        <button class="catrow" data-cat="${c.key}" aria-expanded="${open}" data-explain="cat.toggle">
          <span class="chev"></span>
          <i class="swatch${S.trendCat === c.key ? ' focused' : ''}" data-focus="${c.key}" style="background:${c.color}" title="点色块 = 趋势图只画这一类"></i>
          <span class="label">${c.label}</span><span class="grow"></span>
          <span class="count">${vis.length} 项${list.length > vis.length ? `（+${list.length - vis.length} 被遮蔽）` : ''}</span>
          ${countDelta !== null && countDelta !== 0 ? `<span class="delta ${countDelta > 0 ? 'up' : 'down'}">${countDelta > 0 ? '+' : ''}${countDelta}</span>` : ''}
          <span class="tokensgrp">${tokenDelta !== null && tokenDelta !== 0 ? `<span class="tdelta ${tokenDelta > 0 ? 'up' : 'down'}">${tokenDelta > 0 ? '+' : ''}${fmt(tokenDelta)}</span>` : ''}<span class="tokens">≈${fmt(t)}</span></span>
          <span class="pct">${total ? Math.round(t / total * 100) : 0}%</span>
        </button>
        ${open ? `<div class="catbody">${list.map(rowHtml).join('') || '<div class="cap">（这一步没有这类内容）</div>'}</div>` : ''}
      </div>`;
    }).join('')}</div>`;

  $('cardBrowser').querySelectorAll('[data-base]').forEach((b) => {
    b.onclick = () => { S.deltaBase = b.dataset.base; render(); toast(S.deltaBase === 'turn' ? '对比基线：比前轮（与上一轮最后一步比）' : '对比基线：比前步（与上一步比）'); };
  });
  $('turnPick').onchange = (e) => selectReq(lastOfTurn(Number(e.target.value)), `已选第 ${e.target.value} 轮（末步）`);
  $('stepPick').onchange = (e) => {
    if (e.target.value === 'live') selectReq(REQUESTS[REQUESTS.length - 1], null);
    else selectReq(reqBySeq(e.target.value), null);
  };
  $('cardBrowser').querySelectorAll('[data-cat]').forEach((b) => { b.onclick = () => { S.openCat = S.openCat === b.dataset.cat ? null : b.dataset.cat; S.openElem = null; render(); }; });
  $('cardBrowser').querySelectorAll('[data-focus]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); const k = b.dataset.focus; S.trendCat = S.trendCat === k ? null : k; render(); toast(S.trendCat ? `趋势图聚焦：${catLabel(k)}` : '趋势图恢复：全部类别'); };
  });
  $('cardBrowser').querySelectorAll('[data-elem]').forEach((b) => { b.onclick = (e) => { if (e.target.dataset.focus) return; S.openElem = S.openElem === Number(b.dataset.elem) ? null : Number(b.dataset.elem); render(); }; });
  $('cardBrowser').querySelectorAll('[data-act]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); rowAct(b); }; });
  wireHelpButtons();
}

/* ------------------------------------------------------------------ 7. 快照与子会话 */
/**
 * R1.16「改这一轮的注入内容」—— R1.4 的对称入口（用户 2026-10-01：**注入内容才是 AI 会理解错的那一半**）。
 * 取这一轮**最后一条**注入内容（seq 最大的那条 inject），展开「注入内容」类 → 打开编辑器（预填全文）。
 */
function turnLastInject(turn) {
  const reqs = reqsOfTurn(turn);
  for (let i = reqs.length - 1; i >= 0; i--) {
    const ins = nodesOfReq(reqs[i], true).filter((n) => n.cat === 'inject');
    if (ins.length) return { req: reqs[i], node: ins[ins.length - 1] };
  }
  return null;
}

/**
 * 固定块（不变量）的**漂移检查**：这块正文现在还**逐字**出现在当前这一步的注入内容里吗？
 * 为什么必须做：注入类每轮由宿主重新注入，改一轮漂一轮 —— 不逐字比对就不知道"钉住的还是不是那句话"。
 * 只做**逐字包含**判断（不含推断、不含模糊匹配），与 docs/03 S4 的口径一致。
 */

/** 给所有「?」帮助按钮接线（编辑器、确认框、动态弹出的按钮都用它）。
 *  用户 2026-10-01：「触发之后才展开的按钮，编号不好加，那就加一个问号，点了问号说明是什么」。 */
function wireHelpButtons() {
  document.querySelectorAll('[data-help]').forEach((b) => {
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openDrawer(b.dataset.help); };
  });
}
/** 这一条注入是否已经被钉住（逐字相同即视为同一条基准），返回最新版本号；没有则返回 0。 */


function renderOrch() {
  const c = S.children;
  const active = c.filter((x) => x.state === 'running' || x.state === 'idle').length;
  const atCapacity = active >= 8;
  const stateOf = (s) => (s === 'running' ? ['s-run', '运行中'] : s === 'idle' ? ['s-idle', '空闲'] : ['s-done', '已结束']);
  /**
   * 排布约定（用户 2026-09-30 反馈"这块没有其他几个部分好看"）：
   * 「小标题（.subhead）+ 行（.orch-row）」——和上下文浏览器/上下文事件用同一套语法。
   * 每个子会话/成员行统一成**两行**：上行 = 身份（id / 来源 / 状态 / 描述），下行 = 动作（缩进 22px，与 .actions 对齐）。
   * 这样"打开"不会再孤零零挂在右上角、其余按钮也不会掉到第二行还带悬挂缩进。
   * 状态一律用圆点 + 徽章，**不用 emoji**（docs/03 V5）。
   */
  $('cardOrch').innerHTML = `
    <div class="card-title">子会话 <span class="hint">A′：只做快照化子会话 + 对接官方；不自己造协作层</span>
      <span class="bmeta">子会话 ${S.children.length}</span></div>

    ${/* 用户 2026-10-02：「不要冻结，编辑/批注/钉住设置好之后，直接在下面放一个『开启子会话』按钮，是不是更简单？」
         → **冻结整套删除**（裁定 = `docs/11` D10）：不再"先冻一条记录"，就是一个常驻按钮。
         两块仍是「开子会话 / 子会话索引」；视觉照抄用户确认的 v0 定稿（2026-10-08）。 */''}
    <div class="orchgrid">

    <section class="orchblock" data-block="spawnone">
    <div class="subhead blocktitle">开子会话 <span class="hint">常驻入口，直接点就行</span>
      <span class="bmeta">${S.children.length ? `已开 ${S.children.length} 个` : '还没开过'}</span></div>

    <div class="orch-launch">
      <div class="orch-copy">
        <p class="cap">${atCapacity
          ? '活跃子会话已达上限 8：先在官方视图里结束或关掉一个，才能再开启。'
          : '新会话从<b>最后聊完的那一轮</b>往下接着干（平台自己算的，没有更早的位置可选）；它会继承你已经改好的上下文。'}</p>
      </div>
      <button class="btn sm orch-open" data-act="spawn" data-explain="orch.spawn" ${!S.sw.live || atCapacity ? 'disabled' : ''}>开启子会话</button>
    </div>

    </section>

    <section class="orchblock" data-block="children">
    <div class="subhead blocktitle">子会话 <span class="hint">你开出去的新会话 · 看状态与来源</span>
      <span class="bmeta">活跃 ${active} / 8 · 共 ${S.children.length} 个</span></div>
    ${c.length === 0 ? '<div class="cap">（还没有子会话）</div>' : `<div class="orch-list">${c.map((x, i) => {
      const [stCls, stText] = stateOf(x.state);
      return `
      <div class="orch-row">
        <div class="orch-main">
          <span class="orch-avatar" aria-hidden="true">↗</span>
          <div class="orch-content">
            <div class="orch-id">
              <code class="snapid">${esc(x.id)}</code>
              <span class="${x.src === 'own' ? 'badge-src-own' : 'badge-src-team'}">${x.src === 'own' ? '本项目发起' : '来自 Agent Teams'}</span>
              <span class="cap orch-clock">${esc(x.label)}${x.from ? ' · 来源记录 ' + esc(x.from) : ''}</span>
            </div>
            ${x.norms ? `<p class="orch-note"><span class="chip-soft">带 ${x.norms} 条改动启动</span></p>` : ''}
            <span class="orch-subnote">${x.state === 'running'
              ? '运行中：轮次闭合前只能看，不能改（要改就先等它空闲）'
              : '空闲：可以进它的上下文继续编辑'}</span>
          </div>
        </div>
        <span class="badge-state ${stCls}"><i class="mstat ${stCls}"></i>${stText}</span>
        <span class="chev" title="打开它（去官方视图）">›</span>
      </div>`;
    }).join('')}</div>`}

    </section>



    </div>
  `;
  $('cardOrch').querySelectorAll('[data-act]').forEach((b) => { b.onclick = (e) => { e.preventDefault(); orchAct(b); }; });
  wireHelpButtons();
}

/* ================================================================== 7.5 上下文体检（V1，`docs/19` §5/§6/§7） ============================
 * 这张卡是**隔离的自动验证夹具**（`docs/20` C18）：数据全部是合成的，不读真实会话、不写任何文件、
 * 不启动任何服务；用来在没有浏览器/没有真实语料时，把七种状态各走一遍。
 *
 * 口径一律照 `docs/19`，demo 不发明新数字：
 *   · **只读**：体检不写会话日志、不改普通草稿；只有人明确点「本次不迁移 / 保留 / 忽略」才落到插件本地决定；
 *   · **未接受的建议不改变投递**；最终确认的全文仍是唯一投递权威；
 *   · **dismiss 只隐藏发现**，既不是保留也不进 delivery；
 *   · **unknown ≠ 0**：读不到就显示「未知」，绝不折成 0；
 *   · **8192 只是纯文本码点提示**，不是 token，也不是"没用"的判决；D01 的 80% / 95% 只是容量提醒；
 *   · **没有健康分，也不承诺账单节省**。
 * ========================================================================== */
const DIAG_SESSION = '0e5c1a90-77bd-4e0a-9a1c-2f0b6d3e8a41';
const DIAG_RULES = 'd1';
const DIAG_MAX_EVENTS = 2000;
const DIAG_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const DIAG_LARGE_TEXT = 8192;
const DIAG_CAPACITY_NOTICE = 0.8;
const DIAG_CAPACITY_HIGH = 0.95;
const DIAG_TOOL_SHARE = 0.5;
const diagKey = (seq, type) => `event:${DIAG_SESSION}:${seq}:${type}`;
const diagM = (id, value, unit, source, estimated, asOfSeq = null) => ({ id, value, unit, source, estimated, asOfSeq });
const diagF = (o) => ({ actions: ['keep', 'dismiss'], locatable: true, evidence: [], sourceKeys: [], editedKeys: [], ...o });
const diagCoverage = (o = {}) => ({
  checkedEvents: 9, uncheckedEvents: 0, complete: true, textBytesChecked: 0,
  limits: { maxEvents: DIAG_MAX_EVENTS, maxTextBytes: DIAG_MAX_TEXT_BYTES }, unknownReasons: [], ...o
});
/** 报告的装配器：counts 由 findings 现算，少一处手写就少一处漂移。 */
function diagReport(o) {
  const findings = o.findings || [];
  const sev = (s) => findings.filter((x) => x.severity === s).length;
  const blockers = o.blockers || [];
  return {
    state: 'ready', error: null, capturedThroughSeq: 1188,
    surfaceFingerprint: '8f3c19d2', draftRevision: 'draft-4', reportRevision: 'dr1-9a2c40e1',
    coverage: diagCoverage(), measurements: [], decisions: { revision: 0, stale: false, entries: [] },
    editedKeys: [], readOnly: false, live: true, turnOpen: false, ...o,
    findings, blockers,
    counts: { entries: o.entries || 0, findings: findings.length, high: sev('high'), notice: sev('notice'), info: sev('info'), blockers: blockers.length }
  };
}
const DIAG_MEASURE_LABEL = {
  'context-occupancy': '当前占用', 'context-window': '上下文窗口', 'surface-total-tokens': '本步可见',
  'tool-result-tokens': '工具结果', 'source-text-bytes': '待检查文本'
};
const DIAG_SEV_LABEL = { high: '阻断', notice: '值得看一眼', info: '事实说明' };
const DIAG_KIND_LABEL = {
  blocker: '迁移阻断', capacity: '容量提醒', 'large-text': '大块纯文本', duplicate: '完全重复',
  'tool-share': '工具结果占比', images: '图片未迁移', unknown: '未知 / 未覆盖'
};
const DIAG_UNKNOWN_LABEL = {
  'not-live': '会话不在本进程', 'no-token-meter': '没有同口径的占用计量', 'no-context-window': '没有同口径的窗口值',
  'event-limit-exceeded': '事件数超过上限 2000', 'text-limit-exceeded': '待检查文本超过 4 MiB',
  'identity-unverified': '身份无法核验', 'producer-unknown': 'producer 无法可靠识别',
  'migration-feasibility-unknown': '迁移可行性无法判断'
};
const DIAG_DECISION_LABEL = { trim: '已接受裁剪', keep: '已保留', dismiss: '已忽略' };
const DIAG_STATE_LABEL = {
  ready: '就绪：D01–D06 各一条', empty: '空结果：范围内无信号', error: '读取失败', stale: '决定已过期',
  incomplete: '覆盖不完整（超上限）', duplicate: '完全重复（D03）', trim: '已接受裁剪 + 人工编辑覆盖', many: '超过 20 组（显示更多）'
};
/** 决定挂在哪条身份上：条目级用完整 sourceKey；全局发现（D01/D04/D07）用 finding id。 */
const diagDecisionKeyOf = (f) => (f.sourceKeys.length ? f.sourceKeys[0] : f.id);
/** 稳定排序：high→notice→info、规则 ID、surface 顺序（`docs/19` §7）。 */
const DIAG_SEV_RANK = { high: 0, notice: 1, info: 2 };
function diagSortedFindings(findings) {
  return findings.map((f, i) => ({ f, i }))
    .sort((a, b) => (DIAG_SEV_RANK[a.f.severity] - DIAG_SEV_RANK[b.f.severity])
      || String(a.f.ruleId).localeCompare(String(b.f.ruleId)) || (a.i - b.i))
    .map((x) => x.f);
}
const DIAG_READY_MEASUREMENTS = () => [
  diagM('context-occupancy', 0.82, 'ratio', 'contextPressure', false, 1188),
  diagM('context-window', 200000, 'tokens', 'contextPressure', false, 1188),
  diagM('surface-total-tokens', 164000, 'tokens', 'tokenMeter', true, 1188),
  diagM('tool-result-tokens', 101680, 'tokens', 'tokenMeter', true, 1188),
  diagM('source-text-bytes', 18422, 'bytes', 'capture', false, 1188)
];
const DIAG_READY_FINDINGS = () => [
  diagF({ id: 'd06-file-1188', ruleId: 'D06', severity: 'high', kind: 'blocker', sourceKeys: [diagKey(1188, 'user/message')],
    evidence: [{ code: 'unsupported-media', value: 'file' }, { code: 'migration-blocker', value: true }], actions: ['dismiss'],
    i18nKey: 'redline.diag.d06.rejectedMedia', text: '（合成夹具）这一条带 file 附件，属于既有迁移拒绝条件；体检只报告阻断，不绕过、不静默丢弃。' }),
  diagF({ id: 'd01-capacity', ruleId: 'D01', severity: 'notice', kind: 'capacity', sourceKeys: [],
    evidence: [{ code: 'occupancy-ratio', value: 0.82 }, { code: 'window-tokens', value: 200000 }], actions: ['dismiss'],
    i18nKey: 'redline.diag.d01.capacity', text: '' }),
  diagF({ id: 'd02-large-1174', ruleId: 'D02', severity: 'notice', kind: 'large-text', sourceKeys: [diagKey(1174, 'user/message')],
    evidence: [{ code: 'codepoints', value: 8193 }, { code: 'threshold-codepoints', value: DIAG_LARGE_TEXT }], actions: ['trim', 'keep', 'dismiss'],
    i18nKey: 'redline.diag.d02.largeText',
    text: '（合成夹具）一条 8193 个 Unicode 码点的纯文本用户消息。超过 8192 只是"值得看一眼"的提示：它不是 token 数，也不代表这条没用。是否本次不迁移由你逐条决定。' }),
  diagF({ id: 'd03-dup-inject', ruleId: 'D03', severity: 'notice', kind: 'duplicate',
    sourceKeys: [diagKey(1102, 'request/injection'), diagKey(1140, 'request/injection')],
    evidence: [{ code: 'identical-text', value: 2 }, { code: 'producer', value: 'skill:review' }], actions: ['trim', 'keep', 'dismiss'],
    note: '重复只列身份：不预选保留项，也不提供"一键保留最新 / 全部接受"。',
    i18nKey: 'redline.diag.d03.duplicate', text: '（合成夹具）两条 inject 的完整正文、角色与 producer 完全相同；报告只列身份，不预选保留项。' }),
  diagF({ id: 'd04-tool-share', ruleId: 'D04', severity: 'info', kind: 'tool-share', sourceKeys: [],
    evidence: [{ code: 'tool-share-ratio', value: 0.62 }, { code: 'tool-result-tokens', value: 101680 }], actions: ['dismiss'],
    i18nKey: 'redline.diag.d04.toolShare', text: '' }),
  diagF({ id: 'd05-images-1160', ruleId: 'D05', severity: 'notice', kind: 'images', sourceKeys: [diagKey(1160, 'user/message')],
    evidence: [{ code: 'omitted-image-blocks', value: 2 }], actions: ['keep', 'dismiss'], locatable: false,
    i18nKey: 'redline.diag.d05.images', text: '（合成夹具）这条消息里有 2 个图片块：当前文字迁移会遗漏它们，且不提供"裁剪图片"这个动作。' })
];
const DIAG_FIXTURES = {
  ready: diagReport({ entries: 12, measurements: DIAG_READY_MEASUREMENTS(), findings: DIAG_READY_FINDINGS(),
    blockers: [{ code: 'unsupported-media', sourceKeys: [diagKey(1188, 'user/message')] }] }),
  empty: diagReport({ entries: 0, measurements: [
    diagM('context-occupancy', null, 'ratio', 'contextPressure', false, 1188),
    diagM('context-window', null, 'tokens', 'contextPressure', false, 1188)
  ], findings: [], coverage: diagCoverage({ checkedEvents: 9, uncheckedEvents: 0, textBytesChecked: 0, unknownReasons: [] }) }),
  error: diagReport({ state: 'error', entries: 0, capturedThroughSeq: null, surfaceFingerprint: '', draftRevision: '', reportRevision: '',
    coverage: null, measurements: [], findings: [], live: false,
    error: { code: 'unavailable', message: '这个会话不在当前进程里，读不到稳定的 surface；这次读取没有写入任何东西。' } }),
  stale: diagReport({ entries: 12, measurements: DIAG_READY_MEASUREMENTS(), findings: DIAG_READY_FINDINGS(),
    decisions: { revision: 3, stale: true, entries: [
      { key: diagKey(1174, 'user/message'), action: 'trim', findingId: 'd02-large-1174', ruleId: 'D02', reason: '单条超过 8192 码点，用户接受本次不迁移', decidedAt: '2026-10-17T15:02:11+08:00' },
      { key: diagKey(1102, 'request/injection'), action: 'keep', findingId: 'd03-dup-inject', ruleId: 'D03', reason: '重复材料仍需迁移', decidedAt: '2026-10-17T15:03:40+08:00' }
    ] } }),
  incomplete: diagReport({ entries: 2000, capturedThroughSeq: 2037, coverage: diagCoverage({ checkedEvents: 2000, uncheckedEvents: 37, complete: false, textBytesChecked: DIAG_MAX_TEXT_BYTES, unknownReasons: ['event-limit-exceeded', 'migration-feasibility-unknown'] }),
    readOnly: true, measurements: DIAG_READY_MEASUREMENTS(), findings: [
      diagF({ id: 'd02-large-1996', ruleId: 'D02', severity: 'notice', kind: 'large-text', sourceKeys: [diagKey(1996, 'user/message')],
        evidence: [{ code: 'codepoints', value: 9120 }], actions: ['keep', 'dismiss'], i18nKey: 'redline.diag.d02.largeText',
        text: '（合成夹具）覆盖不完整时报告只读：这条大块文本**能看不能说"本次不迁移"**，因为还有 37 条根本没检查。' }),
      diagF({ id: 'd07-incomplete', ruleId: 'D07', severity: 'info', kind: 'unknown', sourceKeys: [],
        evidence: [{ code: 'unknown-reason', value: 'event-limit-exceeded' }, { code: 'unchecked-events', value: 37 }], actions: ['dismiss'],
        i18nKey: 'redline.diag.d07.unknown', text: '' })
    ] }),
  duplicate: diagReport({ entries: 10, measurements: DIAG_READY_MEASUREMENTS(), findings: [
    diagF({ id: 'd03-dup-three', ruleId: 'D03', severity: 'notice', kind: 'duplicate',
      sourceKeys: [diagKey(1102, 'request/injection'), diagKey(1140, 'request/injection'), diagKey(1171, 'request/injection')],
      evidence: [{ code: 'identical-text', value: 3 }, { code: 'producer', value: 'skill:review' }, { code: 'no-preselect', value: true }],
      actions: ['trim', 'keep', 'dismiss'], i18nKey: 'redline.diag.d03.duplicate',
      note: '三条身份全部列出，逐条决定；不预选保留项，也不提供"一键保留最新 / 全部接受"，也不按 hash 自动去重。',
      text: '（合成夹具）三条 inject 的完整正文逐字相同、producer 可靠识别。报告列全部身份、不预选保留项，也不提供"一键保留最新 / 全部接受"。' })
  ] }),
  trim: diagReport({ entries: 14, measurements: DIAG_READY_MEASUREMENTS(), findings: [
    diagF({ id: 'd02-large-1174', ruleId: 'D02', severity: 'notice', kind: 'large-text', sourceKeys: [diagKey(1174, 'user/message')],
      evidence: [{ code: 'codepoints', value: 8193 }], actions: ['trim', 'keep', 'dismiss'], i18nKey: 'redline.diag.d02.largeText',
      text: '（合成夹具）这一条已被接受"本次不迁移"，当前指纹未变，所以决定仍然生效。' }),
    diagF({ id: 'd02-large-1150', ruleId: 'D02', severity: 'notice', kind: 'large-text', sourceKeys: [diagKey(1150, 'user/message')],
      evidence: [{ code: 'codepoints', value: 8801 }], actions: ['trim', 'keep', 'dismiss'], i18nKey: 'redline.diag.d02.largeText',
      text: '（合成夹具）这一条也接受了裁剪，但**它同时有人工编辑正文** —— 人工编辑优先，所以这条裁剪不生效、也不计入裁剪数。' })
  ], decisions: { revision: 2, stale: false, entries: [
    { key: diagKey(1174, 'user/message'), action: 'trim', findingId: 'd02-large-1174', ruleId: 'D02', reason: '单条超过 8192 码点，用户接受本次不迁移', decidedAt: '2026-10-17T15:02:11+08:00' },
    { key: diagKey(1150, 'user/message'), action: 'trim', findingId: 'd02-large-1150', ruleId: 'D02', reason: '单条超过 8192 码点，用户接受本次不迁移', decidedAt: '2026-10-17T15:06:02+08:00' }
  ] }, editedKeys: [diagKey(1150, 'user/message')] }),
  many: diagReport({ entries: 40, measurements: DIAG_READY_MEASUREMENTS(),
    findings: Array.from({ length: 24 }, (_, i) => diagF({
      id: `d06-many-${i + 1}`, ruleId: 'D06', severity: i < 4 ? 'high' : (i < 14 ? 'notice' : 'info'), kind: 'blocker',
      sourceKeys: [diagKey(1000 + i, 'user/message')], evidence: [{ code: 'unsupported-media', value: 'attachment' }], actions: ['dismiss'],
      i18nKey: 'redline.diag.d06.rejectedMedia', text: `（合成夹具）第 ${i + 1} 组阻断，用来验证首屏最多 20 组 + 显示更多。`
    })) })
};
function diagFixture() { return DIAG_FIXTURES[S.diag.fixture] || DIAG_FIXTURES.ready; }
/** 从夹具的决定条目里取本地决定（demo 只在内存里演示；真实现写插件本地 JSON）。 */
function seedDiagDecisions(rep) {
  const out = {};
  for (const entry of ((rep.decisions || {}).entries || [])) out[entry.key] = entry.action;
  return out;
}
function setDiagFixture(name) {
  if (!DIAG_FIXTURES[name]) name = 'ready';
  S.diag.fixture = name; S.diag.more = false; S.diag.expanded = {}; S.diag.located = null;
  S.diag.decisions = seedDiagDecisions(DIAG_FIXTURES[name]); S.diag.seededFor = name;
  render();
}
/** 一条测量怎么显示：未知就是"未知"，估算要带 ≈，比例不做跨口径相除。 */
function diagValueHtml(m) {
  if (m.value === null || m.value === undefined) return '未知';
  if (m.unit === 'ratio') return `${Math.round(m.value * 100)}%${m.estimated ? ' ≈' : ''}`;
  if (m.unit === 'tokens') return `${fmt(m.value)} tokens${m.estimated ? ' ≈' : ''}`;
  if (m.unit === 'bytes') return `${fmt(m.value)} B`;
  return `${m.value} 码点`;
}
/** 默认方案计数：被人工编辑覆盖的 trim 不计入生效裁剪（`docs/19` §6.4）。 */
function diagCountsOf(rep, decisions) {
  let trimmed = 0, kept = 0, dismissed = 0, overridden = 0;
  for (const [key, action] of Object.entries(decisions)) {
    if (action === 'trim') { if ((rep.editedKeys || []).includes(key)) overridden += 1; else trimmed += 1; }
    else if (action === 'keep') kept += 1;
    else if (action === 'dismiss') dismissed += 1;
  }
  const deleted = Object.keys(S.excluded || {}).length;
  return { trimmed, kept, dismissed, overridden, deleted, carried: Math.max(0, rep.counts.entries - deleted - trimmed) };
}
/**
 * 逐项决定的三个按钮。
 * ⚠️ 文案在**源码里逐字写死**，不拼串：check-static 的「界面动作白名单」是逐条扫
 * `<button …>文案</button>` 的，动态拼出来的按钮会绕过人审（这正是那条门禁存在的意义）。
 */
function diagActionHtml(action, key, dec) {
  if (action === 'trim') {
    return `<button class="btn sm dopt" aria-pressed="${dec === 'trim'}" data-act="diagDecide" data-key="${esc(key)}" data-decision="trim" data-explain="diag.trim">本次不迁移</button>`;
  }
  if (action === 'keep') {
    return `<button class="btn sm dopt" aria-pressed="${dec === 'keep'}" data-act="diagDecide" data-key="${esc(key)}" data-decision="keep" data-explain="diag.keep">保留，不采纳</button>`;
  }
  return `<button class="btn sm dopt" aria-pressed="${dec === 'dismiss'}" data-act="diagDecide" data-key="${esc(key)}" data-decision="dismiss" data-explain="diag.dismiss">忽略</button>`;
}
function diagFindingHtml(f, decisions, rep) {
  const key = diagDecisionKeyOf(f);
  const dec = decisions[key];
  const open = !!S.diag.expanded[key];
  const overridden = dec === 'trim' && (rep.editedKeys || []).includes(key);
  const decidable = !rep.readOnly && !rep.decisions.stale && !rep.turnOpen && rep.live && rep.state !== 'error';
  const blockedWhy = rep.decisions.stale ? '报告已过期：重新检查后再决定。'
    : (rep.coverage && !rep.coverage.complete) ? '覆盖不完整：这个报告只读，不能接受新的裁剪决定。'
      : rep.turnOpen ? '当前轮次还没结束：先等它闭合。'
        : !rep.live ? '会话不在本进程：只能查看。' : '';
  const acts = [];
  if (decidable) {
    for (const a of f.actions) acts.push(diagActionHtml(a, key, dec));
    if (dec) acts.push(`<button class="btn sm" data-act="diagUndo" data-key="${esc(key)}" data-explain="diag.undo">撤销</button>`);
  } else if (blockedWhy) acts.push(`<span class="cap">${esc(blockedWhy)}</span>`);
  return `
  <div class="diagfind">
    <div class="diaghead">
      <span class="drule">${f.ruleId}</span>
      <span class="dsev" data-sev="${f.severity}">${DIAG_SEV_LABEL[f.severity]}</span>
      <span class="dkind">${esc(DIAG_KIND_LABEL[f.kind] || f.kind)}</span>
      ${dec ? `<span class="ddec" data-dec="${dec}">${DIAG_DECISION_LABEL[dec]}</span>` : ''}
      ${overridden ? '<span class="ddec" data-dec="overridden">裁剪被人工编辑覆盖</span>' : ''}
    </div>
    <ul class="devid">${f.evidence.map((e) => `<li><code>${esc(e.code)}</code>${e.value === undefined ? '' : ` = ${esc(String(e.value))}`}</li>`).join('')}</ul>
    ${f.note ? `<p class="cap">${esc(f.note)}</p>` : ''}
    <div class="dsrc">${f.sourceKeys.length ? f.sourceKeys.map((k) => `<code>${esc(k)}</code>`).join('') : '<span class="cap">全局发现（没有条目身份）</span>'}</div>
    ${f.text ? `<div class="dsrc">
      ${f.locatable === false ? '<span class="dlocmiss">定位不可用（已被遮蔽或超出保留范围）：可按身份读全文</span>' : `<button class="btn sm" data-act="diagLocate" data-key="${esc(key)}" data-explain="diag.locate">定位</button>`}
      ${open ? `<button class="btn sm" data-act="diagExpand" data-key="${esc(key)}" data-explain="diag.expand">收起全文</button>`
    : `<button class="btn sm" data-act="diagExpand" data-key="${esc(key)}" data-explain="diag.expand">查看全文</button>`}
    </div>` : ''}
    ${open ? `<pre class="dbody">${esc(f.text || '')}</pre>` : ''}
    <div class="dacts">${acts.join('')}</div>
  </div>`;
}
function renderDiagnostics() {
  const rep = diagFixture();
  /* 夹具切换后重新播种本地决定（真实现里决定来自插件本地 JSON）。 */
  if (S.diag.seededFor !== S.diag.fixture) { S.diag.decisions = seedDiagDecisions(rep); S.diag.seededFor = S.diag.fixture; S.diag.more = false; S.diag.expanded = {}; }
  const decisions = S.diag.decisions;
  const counts = diagCountsOf(rep, decisions);
  const all = diagSortedFindings(rep.findings);
  const shown = S.diag.more ? all : all.slice(0, 20);
  const hidden = Math.max(0, all.length - shown.length);
  const cov = rep.coverage;
  const scope = [
    `检查范围：seq ≤ ${rep.capturedThroughSeq === null ? '未知' : rep.capturedThroughSeq}`,
    cov ? `已检查 ${cov.checkedEvents} 条${cov.uncheckedEvents ? ` · 未检查 ${cov.uncheckedEvents} 条` : ''}` : '覆盖：未知',
    cov ? (cov.complete ? '覆盖完整' : '覆盖不完整（报告只读）') : ''
  ].filter(Boolean);
  const reasons = (cov ? cov.unknownReasons : []).map((r) => DIAG_UNKNOWN_LABEL[r] || r);
  $('cardDiagnostics').innerHTML = `
    <div class="card-title">上下文体检 <span class="hint">只读检查 · 规则 ${DIAG_RULES}${rep.reportRevision ? ` · 报告 ${esc(rep.reportRevision)}` : ' · 报告未知'}</span>
      <span class="bmeta">发现 ${rep.findings.length} 组 · 阻断 ${rep.counts.blockers}</span></div>

    <div class="diagtop">
      <span class="pickwrap" data-explain="diag.fixture"><select id="diagFixture" aria-label="体检夹具（合成数据，不是真实会话）">
        ${Object.keys(DIAG_FIXTURES).map((k) => `<option value="${k}"${k === S.diag.fixture ? ' selected' : ''}>${DIAG_STATE_LABEL[k] || k}</option>`).join('')}
      </select></span>
      <span class="cap">合成会话夹具：不读真实会话、不写任何文件、不创建会话</span>
      <button class="btn sm" data-act="diagRun" data-explain="diag.run">运行体检</button>
    </div>

    <div class="diagstate">${scope.map((s) => `<span>${esc(s)}</span>`).join('')}${reasons.map((r) => `<span class="dunknown">未知：${esc(r)}</span>`).join('')}</div>

    ${rep.state === 'error' ? `<div class="derror"><b>读取失败</b> <code>${esc(rep.error.code)}</code> · ${esc(rep.error.message)}</div>
      <div class="dacts"><button class="btn sm" data-act="diagRun" data-explain="diag.run">重试</button></div>` : ''}
    ${cov && !cov.complete ? `<div class="dwarn">覆盖不完整：报告只读，不能接受新的裁剪决定（现有编辑 / 删除不受影响）。未检查 ${cov.uncheckedEvents} 条。</div>` : ''}
    ${rep.decisions.stale ? '<div class="dwarn">这些决定已过期：来源 / 草稿 / 规则版本变了，它们不生效。要再用请重新检查（这里没有"沿用旧报告"这个按钮）。</div>' : ''}
    ${rep.state === 'ready' && rep.findings.length === 0 ? '<div class="diagstate"><span>在已检查范围内未发现这些结构性信号。</span><span class="dunknown">未知：读不到的值显示未知，不是 0，也不等于健康。</span></div>' : ''}

    ${rep.measurements.length ? `<div class="diagmeas">${rep.measurements.map((m) => `<span class="diagm"><b>${esc(DIAG_MEASURE_LABEL[m.id] || m.id)}</b>${esc(diagValueHtml(m))}${m.estimated ? '<i>≈ 估算</i>' : ''}</span>`).join('')}</div>
      <p class="cap">口径不同的测量不互相相除；≈ 是估算，不是承诺。当前占用只是容量提醒，不是健康分。</p>` : ''}

    <div class="diaglist">${shown.map((f) => diagFindingHtml(f, decisions, rep)).join('')}</div>
    ${hidden > 0 ? `<div class="diagmore"><span class="cap">首屏最多 20 组，还有 ${hidden} 组未显示</span><button class="btn sm" data-act="diagMore" data-explain="diag.more">显示更多</button></div>` : ''}
    ${S.diag.more && rep.findings.length > 20 ? '<div class="diagmore"><span class="cap">已显示全部 ' + rep.findings.length + ' 组</span><button class="btn sm" data-act="diagLess" data-explain="diag.less">收起到前 20 组</button></div>' : ''}

    <div class="dcounts">默认方案：携带 ${counts.carried} · 已删除 ${counts.deleted} · 生效裁剪 ${counts.trimmed} · 明确保留 ${counts.kept}${counts.overridden ? ` · 被人工编辑覆盖的裁剪 ${counts.overridden}（不计入裁剪数）` : ''}</div>
    <p class="cap">体检只读：不写会话日志、不改普通草稿；只有你明确点「本次不迁移 / 保留，不采纳 / 忽略」才会保存插件本地的决定。未接受的建议不改变投递，最终确认的全文仍是唯一投递权威。没有健康分，也不承诺账单节省：8192 是纯文本码点提示，不是 token，也不是"没用"的判决。</p>
  `;
  const host = $('cardDiagnostics');
  const sel = host.querySelector('#diagFixture');
  if (sel) sel.onchange = () => setDiagFixture(sel.value);
  host.querySelectorAll('[data-act]').forEach((b) => { b.onclick = (e) => { e.preventDefault(); diagAct(b); }; });
  wireHelpButtons();
}
/** 落一条本地决定（幂等：同 key 同状态不产生新版本，也不改变投递）。 */
function applyDiagDecision(key, action) {
  if (S.diag.decisions[key] === action) { toast('同一条决定重复提交不会产生新版本（幂等），投递也不变'); render(); return; }
  S.diag.decisions[key] = action;
  S.diag.writeCount += 1;
  toast(action === 'trim' ? '已记下：本次不迁移（只写插件本地；人工编辑优先）'
    : action === 'keep' ? '已记下：保留，不采纳这条建议（不改投递，撤销不碰普通草稿）'
      : '已忽略这条发现（只影响展示，不会变成"保留"）');
  render();
}
function diagAct(btn) {
  const act = btn.dataset.act, rep = diagFixture();
  if (act === 'diagRun') {
    S.diag.runs += 1;
    const target = rep.state === 'error' ? 'ready' : S.diag.fixture;
    if (target !== S.diag.fixture) setDiagFixture(target);
    else { S.diag.located = null; render(); }
    toast(S.diag.runs > 1 ? '又重新检查了一次：同一会话 / 版本只合并读取，不重复保存决定' : '体检完成（只读）：没有写入任何会话内容');
    return;
  }
  if (act === 'diagMore') { S.diag.more = true; render(); return; }
  if (act === 'diagLess') { S.diag.more = false; render(); return; }
  if (act === 'diagDecide') {
    const key = btn.dataset.key, action = btn.dataset.decision;
    const decidable = !rep.readOnly && !rep.decisions.stale && !rep.turnOpen && rep.live && rep.state !== 'error';
    if (!decidable) { toast('这份报告只读：覆盖不完整 / 已过期 / 轮次未闭合，不能接受新的裁剪决定'); return; }
    /* ⚠️「本次不迁移」必须**先展示具体 sourceKey + 完整正文 + 只影响迁移副本的说明**，再由人确认保存；
     * 它不是"确认创建会话"（`docs/19` §7）。所以这里走一个小确认框，而不是直接落决定。 */
    if (action === 'trim') {
      const finding = rep.findings.find((x) => diagDecisionKeyOf(x) === key);
      confirmModal({
        title: '本次不迁移这一条？',
        warn: '只影响这次迁移副本：不创建会话、不改来源会话日志。人工编辑的优先级高于裁剪。',
        rows: [
          ['① 只影响迁移副本', '这条的正文不会进入新会话；来源日志保持 append-only。'],
          ['② 具体来源身份', key],
          ['③ 完整正文（确认前先核对）', (finding && finding.text) || '（这条没有可展开的正文）']
        ],
        needReason: false, okText: '记下这个决定',
        onOk: () => applyDiagDecision(key, 'trim')
      });
      return;
    }
    applyDiagDecision(key, action);
    return;
  }
  if (act === 'diagUndo') {
    const key = btn.dataset.key;
    if (S.diag.decisions[key] === undefined) toast('这条本来就是未处理');
    else { delete S.diag.decisions[key]; S.diag.writeCount += 1; }
    render();
    return;
  }
  if (act === 'diagLocate') { S.diag.located = btn.dataset.key; toast('已定位（只做视图定位，不写任何东西）'); render(); return; }
  if (act === 'diagExpand') { const k = btn.dataset.key; S.diag.expanded[k] = !S.diag.expanded[k]; render(); return; }
}

/* ------------------------------------------------------------------ 8. 动作 */
function rowAct(btn) {
  const act = btn.dataset.act;
  S.editorError = null; S.editorOk = null;
  if (act === 'esubmit') return submitEditor();
  if (act === 'ecancel') { S.editor = null; render(); return; }
  const seq = Number(btn.dataset.seq), node = nodeOf(seq);
  if (!node) return;

  if (act === 'edit') {
    /* ⚠️ 预填**上次保存的版本**（若有）—— 用户 2026-10-02：「保存后还应该可以继续编辑」。 */
    const d = savedEditOf(seq);
    S.editor = {
      kind: 'edit', seq,
      text: d ? d.text : node.text,
      reasoning: d ? (d.reasoning || '') : '',
      err: d ? !!d.err : !!node.err
    }; render();
    toast(d ? `打开 #${seq} 的编辑器（预填的是你上次保存的版本，可继续改）` : `打开 #${seq} 的内联编辑器（预填的是全文，不是 80 字预览）`);
  }
  if (act === 'exclude' || act === 'unexclude') {
    /* 2026-10-09（`docs/03` R4.8）：`删除` 只写本地、**不碰会话**，也**不清空你的改稿**。
     * 两张表本来就分开存（`S.drafts` / `S.excluded`）⟹ 取消删除能原样回到"已编辑"。
     * 旧口径"标了就清掉该行改动"（互斥）已作废；这里曾经 `delete S.drafts[seq]`，那正是丢改稿的原因。 */
    const on = act === 'exclude';
    if (!on) delete S.excluded[seq];
    else {
      S.excluded[seq] = true;
      // 删除后不再提供「编辑」（R4.8 的动作列），所以把正在编辑这一条的编辑器收起来；改稿仍留着。
      if (S.editor && S.editor.seq === seq) S.editor = null;
    }
    toast(on ? '已删除：这一条不会写进新会话；取消删除可原样恢复（含改稿）' : '已取消删除：这一条重新参与投递');
    render();
    return;
  }
  if (act === 'dropDraft') {
    /* 本地保存的反悔口：只清本地，不碰会话（硬约束下没有任何"写进当前会话"的路径）。 */
    confirmModal({ title: '丢弃这条本地改动', warn: '只清插件本地的改动，不影响会话与模型可见内容。',
      rows: [['将丢弃', (draftOf(seq) || {}).text || (draftOf(seq) || {}).name || '（这条本地改动）'], ['会话', '不动']],
      needReason: false, okText: '丢弃',
      onOk: () => {
        delete S.drafts[seq];
        delete S.drafts['note-' + seq];
        /* ⚠️ 用户 2026-10-02 报的细节 bug：丢弃之后**编辑器必须收起来**（回到取消状态）。
         * 否则编辑器里还留着你刚丢弃的那段文字 ⟹ 看起来"没生效"。 */
        if (S.editor && S.editor.seq === seq) S.editor = null;
        S.editorError = null; S.editorOk = null;
        render();
        toast('已丢弃这条本地改动（会话未动）—— 这一行回到原文');
      } });
    return;
  }

}
function submitEditor() {
  const st = S.editor; if (!st) return;
  const node = nodeOf(st.seq);
  if (st.kind === 'edit') {
    const isTool = node && node.type === 'tool/result';
    const text = ($('edT') && $('edT').value) || '', reasoning = isTool ? '' : (($('edR') && $('edR').value) || '');
    const errBox = $('edErr'), err = isTool ? !!(errBox && errBox.checked) : !!node.err;
    if (text === '' && reasoning === '') { S.editorError = '可见文本与思考文本不能同时为空'; render(); return; }
    /* 与**当前生效的正文**比较：保存过一次之后再点保存，把内容改回原文也算一次实质改动（否则用户没法"改回去"）。 */
    if (text === effTextOf(node) && reasoning === effReasoningOf(node) && err === effErrOf(node)) {
      S.editorError = '没有实质改动 —— 内容和上次保存的一模一样'; render(); return;
    }
    /* ⚠️ **硬约束**（用户 2026-10-02 第二次明确）：「所有的保存都是临时性保存，只有开启子会话的时候才会写进去。
     * 否则，所有的保存都不能写进当前模型。」
     * ⟹ 这里**只存本地**（`S.drafts`）：不写会话日志、不遮蔽原文、当前会话的模型一个字都看不到。
     * 改动**什么时候生效**：点「开启子会话」时，改后的正文被逐字拼进那个新会话的第一句话。 */
    const again = !!savedEditOf(st.seq);
    S.drafts[st.seq] = {
      seq: st.seq, kind: 'edit', text, reasoning, err,
      updatedAt: '12:1x', requestSeq: reqOf().seq, name: node.name || '', cat: node.cat
    };
    S.editor = null; render();
    toast(again
      ? '已更新这条本地改动（同一行只留一条；开子会话时带的是最新版）'
      : '已保存（只存本地：当前会话的模型看不到）—— 开子会话时，改后的正文会逐字带进新会话的第一句话');
    return;
  }
}
function doApply(seq) {
  // ⚠️ 新条目的 seq 从 **1600** 起（不是 1300）：演示数据里已经有 1300/1301/1303/1305 这些条目，
  //    从 1300 起算的话**连改两次就会撞号** —— nodeOf() 会命中演示里那条同名 seq，张冠李戴（2026-10-01 实测）。
  const d = draftOf(seq), node = nodeOf(seq), ns = 1600 + S.applied.length;
  S.applied.push({ replacedSeq: seq, newSeq: ns, requestSeq: reqOf().seq, text: d.text, reason: d.reason || '', time: '12:1' + (S.applied.length % 9) });
  S.extraNodes.push(N(ns, node.cat, node.type, d.text, node.tokens, { name: node.name, requestSeq: reqOf().seq, err: !!d.err }));
  delete S.drafts[seq];
  render(); toast(`已应用：#${seq} 被遮蔽 → 新条目 #${ns}（平台能力路径；界面不再提供这个入口）`);
}
function orchAct(b) {
  const act = b.dataset.act, i = Number(b.dataset.i);
  if (act === 'spawn') {
    const last = reqOf();
    /* ⚠️ **硬约束的落地**（用户 2026-10-02）：「所有的保存都是临时性保存，只有开启子会话的时候才会写进去。」
     * 保存只写本地 ⟹ 改动**不在父会话日志里** ⟹ 子会话继承的日志里没有它们。
     * 所以在这一刻把本地改动**逐字拼进子会话的第一句话**（这就是"开子会话时才写进去"）。 */
    /* 2026-10-09（`docs/03` R4.8 / `docs/13` §7）：**被删的条目不带进去**。
     * 这里曾经把 `S.drafts` 全部拼进去（含被删的），还要在首条任务里写一段"请不要采用"的声明 ——
     * 那是**旧载体**（fork 会把历史原文带过去）才需要的补丁。新会话是**零历史**，不带的条目就是不在，
     * 所以声明段整段作废（`docs/13` §7 的 `EXCLUDED_HEADING` 一并删掉）。 */
    const deletedSeqs = Object.keys(S.excluded).map(Number).sort((a, b) => a - b);
    const isDeletedSeq = (seq) => S.excluded[seq] === true;
    const edits = Object.values(S.drafts).filter((d) => !isDeletedSeq(d.seq));
    const carryLines = [];
    for (const d of edits) carryLines.push(`【改过 · ${d.cat || ''}${d.name ? ' · ' + d.name : ''} · #${d.seq}】\n${d.text}`);
    const carry = carryLines.length
      ? '[redline] 以下是本次改动（以此为准；与此冲突的此前理解一律作废）\n' + carryLines.join('\n\n') + '\n---\n'
      : '';
    confirmModal({
      title: '开启普通新会话',
      warn: '会在当前工作区新建一个零历史普通会话。下面的「最终发送全文」就是它实际收到的完整第一句话，你可以直接删段、改字或重排。',
      rows: [['① 从哪儿开始', `本会话「最后聊完的那一轮」为止（第 ${last.turn} 轮末）—— 平台自己算的，改不了；没有"从更早的位置开始"这个选项`],
             ['② 会写进去的改动', carryLines.length
               ? `${edits.length} 条改写 —— 逐字拼在它的第一句话前面（当前会话看不到，只有那个新会话的模型读到）`
               : '（你还没保存过任何改动 —— 保存只存本地，开子会话时才写进去）'],
             /* R4.3「本次清单」：把**逐字要写进去的内容**列出来（否则用户只能看到条数、看不到写的是什么）。 */
             ...edits.map((d) => [`· 改写 #${d.seq}`, (d.text || '').slice(0, 120)]),
             ...(deletedSeqs.length
               ? [['· 已删除，不会带过去', deletedSeqs.map((seq) => '#' + String(seq)).join('、')
                   + ' —— 新会话是零历史，这些条目根本不在里面（旧版会在这里写一段「请不要采用」的声明）']]
               : []),
             ['③ 首条任务', '（写在下面那一栏 —— 必须你写；插件不生成任何内容）'],
             ['④ 不会带上', '这个会话的工具授权；本会话此后新聊的内容。'],
             ['⑤ 取消', '取消 = 什么都不发生（不建会话）']],
      needReason: true, okText: '确认创建',
      reasonLabel: '首条任务',
      reasonHint: '先写任务；下面会自动拼出完整第一句话。这就是实际写入新会话的完整第一句话，可直接删段或改字。',
      reasonPlaceholder: '一句话说清这次要它干什么。',
      carrier: true,
      composeFinal: (reason) => `${reason}${reason && carry ? '\n\n' : ''}${carry}`,
      onOk: ({ reason, finalText, model, effort }) => {
        const id = '00' + (49000 + S.children.length * 771).toString(16).slice(0, 6);
        S.children.push({ id, src: 'own', state: 'running', label: reason.slice(0, 24), prime: finalText, model, effort, norms: edits.length });
        render();
        toast(carryLines.length
          ? `已创建 ${id}：${edits.length} 条改写已逐字写进它的第一句话`
          : `已创建 ${id}（来源 = 本项目发起）`);
      }
    }); return;
  }
}

/* ------------------------------------------------------------------ 9. 自测面板 */
function renderSelfcheck() {
  const box = $('selfcheck');
  if (!S.selfcheck) { box.hidden = true; return; }
  box.hidden = false;
  const rows = [
    ['原始节点（当前可见）', '编辑'],
    ['替换体（当前可见）', '仍有「编辑」（可连续改）'],
    ['旧替换体 / 已被遮蔽的原文', '无任何动作，只给一句原因（已被 #K 接替）'],
    ['助手消息', '编辑迁移副本（旧会话日志不改）'],
    ['工具结果', '「编辑」（只改内容文本/错误标记）'],
    ['注入内容', '编辑'],
    ['被压缩埋掉', '无任何动作（改写够不到）'],
    ['系统提示词 / 工具定义', '无动作条，也不留空占位']
  ];
  const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
  const rowW = document.querySelector('.row-main') ? document.querySelector('.row-main').getBoundingClientRect().width : 0;
  const btnH = document.querySelector('.actions .btn') ? document.querySelector('.actions .btn').getBoundingClientRect().height : 0;
  const sc = $('trendScroll');
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center"><b>自测面板</b><span class="muted">${S.sw.turnOpen ? '轮次未结束' : '轮次已闭合'} · ${S.sw.live ? '会话在本进程' : '不在本进程'} · 团队${S.sw.team ? '可用' : '不可用'} · 草稿 ${draftCount()}</span></div>
    <h4>趋势区</h4>
    <div>粒度 <code>${S.trendGran}</code> · 模式 <code>${S.trendMode}</code> · 自适应 <code>${S.trendAdaptive}</code> · 聚焦 <code>${S.trendCat || '全部'}</code></div>
    <div>柱数 <code>${(window.__trendSeries || []).length}</code> · 内容宽 <code>${sc ? Math.round(sc.scrollWidth) : 0}px</code> · 可视宽 <code>${sc ? Math.round(sc.clientWidth) : 0}px</code> · 需横向滚动 <span class="${sc && sc.scrollWidth > sc.clientWidth ? 'ok' : ''}">${sc && sc.scrollWidth > sc.clientWidth ? '是（正常，固定柱宽）' : '否'}</span></div>
    <div>当前刻度上限 <code>${sc ? sc.dataset.max : '-'}</code>（自适应＝只按可见范围）</div>
    <h4>该出现的按钮（对照 docs/03 R4.6）</h4>
    <ul class="list">${rows.map(([k, v]) => `<li><b>${k}</b>${v}</li>`).join('')}</ul>
    <h4>盒子测量</h4>
    <div>行宽 <code>${Math.round(rowW)}px</code> · 动作按钮高 <code>${Math.round(btnH)}px</code>（窄屏应 ≥44）</div>
    <div>整页横向溢出：<span class="${overflow ? 'bad' : 'ok'}">${overflow ? '有（不合格）' : '无'}</span></div>
    <h4>本原型不覆盖的门禁</h4>
    <div class="muted">真实会话写入、真实压缩、console 无报错、与 dsh-context 并存 —— 只能在装进 DSH 后验（docs/03 §7）。</div>`;
}

/* ------------------------------------------------------------------ 10. 讲解模式 */
/**
 * 讲解模式下要标编号的元素。
 * ⚠️ **同类重复元素只标一个**：趋势柱体（按步骤模式 72 根）与轮次刻度格如果每根都标，
 * 图表会被 100+ 个编号糊满（2026-10-01 实测：#trendScroll 里挂了 102 个编号），
 * 用户的原话是"我以为讲解模式只是加个编号，不会影响原来的样式"。
 * 柱体优先标**当前选中的那根**（用户正看着哪根，编号就落在哪根上）；刻度格标第一格。
 */
/**
 * 编号规则（2026-10-01 两次实测后才定下来的）：
 *   ① **连续**：取当前页面上"真实存在的类别"，按讲解词典里的先后顺序排好，依次编 1..N。
 *      —— 不能直接用"词典序号"当编号：那会留下空号（用户问"13、15、16、17…在哪里？"）。
 *   ② **稳定**：顺序由**类别**决定，不由"第几个出现"决定 ——
 *      按出现顺序现数的话，切按轮次/按步骤时前面的元素个数会变（步骤模式多一个 ✂ 标记、
 *      轮次模式的刻度格又没有 data-explain），实测"点轮次时第 1 步是 18、点按步骤时变成 20"。
 *   ③ 同类元素共用一个编号、只标一个（见 explainTargets）。
 */
const EXPLAIN_ORDER = Object.keys(EXPLAIN);
/** 当前页面上存在的类别 → 1..N 的编号（顺序 = 讲解词典顺序）。 */
function explainNumbering(nodes) {
  const present = [...new Set(nodes.map((el) => el.dataset.explain))]
    .filter((k) => EXPLAIN_ORDER.includes(k))
    .sort((a, b) => EXPLAIN_ORDER.indexOf(a) - EXPLAIN_ORDER.indexOf(b));
  return new Map(present.map((k, i) => [k, i + 1]));
}
function explainTargets() {
  const all = [...document.querySelectorAll('[data-explain]')];
  // 趋势区里同类元素成百上千（72 根柱、28 格刻度、若干 ✂），那里**每类只标一个**：
  // 全标的话图表会被编号糊满（实测 102 个）。区外元素不重复标。
  const chart = [...document.querySelectorAll('#trendScroll [data-explain]')];
  if (!chart.length) return all;
  const pickBy = (cls) => {
    const els = chart.filter((el) => el.classList && el.classList.contains(cls));
    return els.find((el) => el.classList.contains('sel')) || els[0];
  };
  const keep = new Set();
  for (const cls of ['tbar', 'tcell', 'mark']) { const el = pickBy(cls); if (el) keep.add(el); }
  // 通用规则（docs/03 §7）：**同类重复元素只标一个编号** —— 柱体标选中的那根、其余同类标第一个。
  const seen = new Set();
  return all.filter((el) => {
    if (chart.includes(el) && !keep.has(el)) return false;
    const k = el.dataset.explain;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function applyExplain() {
  document.body.classList.toggle('explain', S.explain);
  // 每次渲染都重建序号：先清旧的，避免残留（DOM 会被 render() 整体替换）
  document.querySelectorAll('.exnum').forEach((el) => el.remove());
  document.querySelectorAll('.explain-num').forEach((el) => el.classList.remove('explain-num'));
  const nodes = explainTargets();
  let bar = document.querySelector('.explainbar');

  if (S.explain) {
    const numbering = explainNumbering(nodes);
    nodes.forEach((el) => {
      const no = numbering.get(el.dataset.explain);
      el.dataset.exnum = String(no);
      /**
       * ⚠️ 关键：讲解的触达点是**这个序号本身**，不是被讲解的元素。
       * 用真实节点（不是 ::after 伪元素，伪元素点不到）—— 于是：
       *   · 点序号 → 看它是做什么的
       *   · 点按钮本身 → 照常走它自己的交互（不被拦截）
       * 之前我在捕获阶段拦了所有 [data-explain] 的点击，导致开着讲解模式就没法试按钮、只能刷新。
       */
      /* ⚠️ `select`/`input`/`textarea`/`img` **装不下子节点**：塞进去的 <span> 会被浏览器直接丢掉，
       *    于是"编号根本看不见"（用户 2026-10-01 问"11 编号在哪里？"就是 <select> 上的那个）。
       *    这类元素把编号挂到**父节点**上。 */
      const canHost = !['select', 'input', 'textarea', 'img', 'br', 'hr'].includes(String(el.tagName || '').toLowerCase());
      const host = canHost ? el : (el.parentElement || el);
      host.classList.add('explain-num');   // 高亮（::after 虚线环）只跟着有编号的元素走
      const badge = document.createElement('span');
      badge.className = 'exnum' + (el.closest && el.closest('.trendscroll') ? ' exnum-in' : '');
      badge.textContent = String(no);
      badge.setAttribute('role', 'button');
      badge.setAttribute('tabindex', '0');
      badge.setAttribute('title', `#${no} ${(EXPLAIN[el.dataset.explain] || {}).t || ''} —— 点这里看说明（不影响按钮本身）`);
      const show = (e) => {
        e.preventDefault();
        e.stopPropagation();          // 只吃掉这一次点击，别让它触发按钮自身
        openDrawer(el.dataset.explain);
      };
      badge.addEventListener('click', show);
      badge.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') show(e); });
      host.appendChild(badge);
    });
    if (!bar) { bar = document.createElement('div'); bar.className = 'explainbar'; document.body.appendChild(bar); }
        bar.innerHTML = `讲解模式已开：共 <b>${nodes.length}</b> 个序号 · 点<b>左上角序号</b>看它是做什么的；<b>按钮本身照常可用</b>（<span class="muted">Esc 关闭面板</span>）<span class="muted"> · 同类元素共用一个编号、只标一个</span>`;
  } else if (bar) bar.remove();
}

/* ------------------------------------------------------------------ 11. 渲染 + 事件 */
/** 用户 2026-10-02 的减法：把点名要去掉的交互从界面上摘掉（真实现里不生成这些按钮）。 */
function render() {
  applyTheme();
  /* ⚠️ 用户 2026-10-02 的**减法**（原话：「之前那个 UI 是可以的，只是你 UI 上面的很多多余交互去掉就可以」）：
   * 在 demo 层把下面这些交互**从界面上摘掉**（真实现里它们根本不会生成）：
   *   · 固定块（不变量）整卡 + 行上的「钉住这一段」
   *   · 官方团队整块 + 「派活」「建成官方任务」「去官方面板」
   *   · 子会话行上的「打开」「发消息」
   * 保留：整体布局、轮次/趋势/事件卡、浏览器里的**编辑**、开启子会话。 */
  renderSwitches(); renderNotice();
  renderStats(); renderTrend(); renderEvents();
  renderBrowser();
  renderDiagnostics();   // 体检卡：浏览器与承载会话卡之间（`docs/19` §7）
  /* 草稿两步已删除（用户 2026-10-02）：不再有「还有 N 条未生效 / 逐条应用 / 放弃未应用的改动」横幅。 */
  renderOrch(); applyExplain(); renderSelfcheck();   // ⚠️ 必须最后跑：上面那些 render* 会把 HTML 重写一遍
}

/**
 * 主题**跟随系统**（用户 2026-10-01：不要那个切换按钮）。
 * 深色落到 `body[data-ds-dark-theme]` —— 这正是 DSH 自己的深色选择器（docs/03 V2），
 * 所以 demo 与真机上的表现是同一条通道；`?theme=dark|light` 是给验证用的调试钩子。
 */
/** 读 URL 上的调试开关（?dev=1 / ?theme=dark|light）。
 *  用 window.location + try 包住：冒烟测试的 DOM 桩里没有 location，不能让整个页面挂掉。 */
function queryFlag(k) {
  try { return new URLSearchParams((window.location && window.location.search) || '').get(k); }
  catch (e) { return null; }
}
function applyTheme() {
  const forced = queryFlag('theme');
  const dark = forced === 'dark' || (forced !== 'light' && !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches));
  if (dark) document.body.setAttribute('data-ds-dark-theme', '');
  else document.body.removeAttribute('data-ds-dark-theme');
}
{
  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', () => { if (!queryFlag('theme')) { applyTheme(); render(); } });
  }
}
$('btnExplain').onclick = () => { S.explain = !S.explain; if (!S.explain) closeDrawer(); $('btnExplain').setAttribute('aria-pressed', String(S.explain)); render(); toast(S.explain ? '讲解模式：点任一高亮元素看说明' : '讲解模式已关'); };
// 自测面板是**自检工具**，不再占顶栏：?dev=1 直接打开（见 demo/README）
if (queryFlag('dev') === '1') S.selfcheck = true;
$('btnReset').onclick = () => { S = initial(); render(); toast('原型已重置'); };
$('drawerClose').onclick = () => closeDrawer();
$('modalCancel').onclick = () => {
  $('modalWrap').hidden = true;
  /* 编辑器「保存」弹出来的那个确认框，取消 = 这次改动不留痕（不再有"未生效"这一档）。 */
  if (S._pendingDraftSeq != null) { delete S.drafts[S._pendingDraftSeq]; S._pendingDraftSeq = null; render(); }
};
// 捕获阶段**只做一件事**：窄屏（遮罩式）时点面板外关闭。
// ⚠️ 绝不再拦截 [data-explain] 的点击 —— 那会让讲解模式把按钮本身的交互全部吃掉。
document.addEventListener('click', (e) => {
  const drawer = $('drawer');
  if (!drawer || drawer.hidden) return;
  const narrow = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 899px)').matches : false;
  const insideDrawer = !!(e.target.closest && e.target.closest('.drawer'));
  if (narrow && !insideDrawer) closeDrawer();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { S.editor = null; $('modalWrap').hidden = true; closeDrawer(); render(); }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && S.editor) submitEditor();
  if (!S.editor && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const list = reqsOfTurn(S.selTurn), i = list.findIndex((r) => r.seq === S.selSeq);
    const n = list[i + (e.key === 'ArrowRight' ? 1 : -1)];
    if (n) selectReq(n, null);
  }
});

/* 预置：两个子会话/成员 + 任务，让首屏就有内容可点（冻结已按 `docs/11` D10 删除） */
(function seed() {
  S.children.push({ id: '004c37a5', src: 'own', state: 'running', label: '把 README 双语改完并跑测试' });
  S.children.push({ id: '00a1b2c3', src: 'team', state: 'idle', label: 'reviewer（官方 teammate）' });
})();

render();

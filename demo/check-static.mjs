// demo 的「静态契约检查」——没有浏览器也能跑的那种自检。
// 用法：node demo/check-static.mjs
//
// 查三件事（都是我在没有浏览器工具时最容易踩的坑）：
//   1) demo.js 里 $('xxx') / getElementById('xxx') 用到的 id，必须在 HTML 里、或由 demo.js 自己渲染出来
//   2) demo.js 里写出的 class，必须在 demo.css 里有对应规则（防止样式漏写、看起来"没生效"）
//   3) 每个 data-explain="key" 必须在 EXPLAIN 里有条目（否则讲解模式点开是空的）
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dir = new URL('./', import.meta.url);
const rd = (f) => readFileSync(new URL(f, dir), 'utf8');
const html = rd('redline-panel.html');
const js = rd('demo.js');
const css = rd('demo.css');
const standalone = rd('redline-panel.standalone.html');

const uniq = (a) => [...new Set(a)];
const problems = [];

/* 1) id 契约 */
const idsInHtml = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const idsInJs = new Set([...js.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const idsUsed = uniq([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1])
  .concat([...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1])));
for (const id of idsUsed) {
  if (!idsInHtml.has(id) && !idsInJs.has(id)) problems.push(`id 用到但没有定义：${id}`);
}

/* 2) class 契约（只看 demo.js 自己写出来的 class） */
const cssClasses = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
// 只认「纯标识符」的 class：模板串里的三目表达式（${a === b ? 'sel' : ''}）会切出一堆碎片，
// 那些不是 class 名，检查器踩过一次（把 === / S.selSeq 当成 class 报错）。
const jsClasses = uniq([...js.matchAll(/class="([^"]*)"/g)]
  .flatMap((m) => m[1].split(/\s+/))
  .filter((c) => /^[a-zA-Z][\w-]*$/.test(c)));
for (const c of jsClasses) {
  if (!cssClasses.has(c)) problems.push(`class 没有对应样式：.${c}`);
}

/* 3) 讲解词典契约 */
const explainKeys = new Set([...js.matchAll(/^\s*'([\w.]+)':\s*\{/gm)].map((m) => m[1]));
const usedExplain = uniq([...js.matchAll(/data-explain="([^"]+)"/g)].map((m) => m[1]).filter((k) => !k.includes('$')));
/* ⚠️ **「?」引用的讲解词也必须存在**（`data-help` 与 `data-explain` 是两套属性：
 * 前者是标题旁那个小问号、后者是讲解模式下元素左上角的序号）——
 * 少一个键，用户点「?」就是空的，界面上看不出来。 */
const usedHelp = uniq([...js.matchAll(/data-help="([^"]+)"/g)].map((m) => m[1]).filter((k) => !k.includes('$')));
for (const k of usedHelp) if (!explainKeys.has(k)) problems.push(`「?」引用的讲解词不存在：${k}`);
for (const k of usedExplain) {
  if (!explainKeys.has(k)) problems.push(`data-explain 没有讲解词：${k}`);
}

/* 回归护栏：讲解模式**不许**在捕获阶段拦截 [data-explain] 的点击
 * （旧实现写成 `if (S.explain && el) { e.preventDefault(); ... }` → 开着讲解模式就点不动任何按钮） */
if (/closest\('\[data-explain\]'\)/.test(js) && !/badge\.addEventListener/.test(js)) {
  problems.push('讲解模式的点击拦截又回来了：必须只让序号节点触发讲解，不能拦按钮本身');
}

/* 4) 趋势柱体的「看得见」契约（用户 2026-10-01 反馈：移上去/点中了都看不出是哪一根）
 * 照参考插件 dsh-context 的 trendChart 定死四条，缺一条就等于没做：
 *   · 命中区 = **整列**（色块画在内层 .tbar-fill 上）—— 短柱子上方的空白也要能移中；
 *   · hover 必须有**底色/亮度**变化，不能只给一根 1px 虚线；
 *   · 选中必须有**实线框 + 底色**；
 *   · `.tbar.sel` 的规则必须声明在 `.tbar:hover` **之后** —— 参考插件源码专门注释过这个顺序陷阱：
 *     反了的话，鼠标停在刚点过的柱子上时虚线 hover 会盖掉实线选中，只有移开才看得见选中。 */
{
  // ⚠️ 先剥掉 CSS 注释：注释里为了解释病因会写出 `body.explain … .tbar` 这样的字样，
  //    不剥的话会被当成真实规则误报（第一版就是这么白红了一次）
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ruleAt = (sel) => { const m = new RegExp(escRe(sel) + '\\s*\\{([^}]*)\\}').exec(flat); return m ? { body: m[1], index: m.index } : null; };
  const tbar = ruleAt('.tbar'), hover = ruleAt('.tbar:hover'), sel = ruleAt('.tbar.sel');
  if (!tbar) problems.push('趋势柱体：没有 .tbar 规则');
  else if (!/height:\s*100%/.test(tbar.body)) problems.push('趋势柱体：.tbar 必须整列高度（height:100%）—— 否则短柱子上方的空白不算命中区，很难移中');
  if (!hover) problems.push('趋势柱体：没有 .tbar:hover 规则');
  else if (!/background/.test(hover.body)) problems.push('趋势柱体：hover 必须有可见的底色变化（只给 1px 虚线框等于没做）');
  if (!sel) problems.push('趋势柱体：没有 .tbar.sel 规则');
  else {
    if (!/outline/.test(sel.body)) problems.push('趋势柱体：选中的柱子必须给实线框');
    if (!/background/.test(sel.body)) problems.push('趋势柱体：选中的柱子必须给底色（多根柱子挤在一起时 2px 框看不出来）');
  }
  if (hover && sel && sel.index < hover.index) problems.push('趋势柱体：.tbar.sel 必须声明在 .tbar:hover 之后（顺序反了 → 鼠标停在刚点过的柱子上时看不清选中）');
  if (!ruleAt('.tbar-fill')) problems.push('趋势柱体：色块必须画在内层 .tbar-fill 上，柱子本体留作整列命中区');
  if (!ruleAt('.tbar.in-turn')) problems.push('趋势柱体：选中那一轮里的其它柱子要给整轮底色（照参考插件的 lc-bar-in-turn）');
}

/* 5) 讲解模式**不许改被测元素自身的样式**（用户 2026-10-01 实测：开着讲解模式，柱体的 hover/选中全看不见）
 * 病因：`body.explain [data-explain] { outline: … }` 的特异性是 (0,2,1)，高于柱体自己的
 * `.tbar:hover` / `.tbar.sel`（都是 0,2,0）→ 所有柱子被同一条虚线框盖住，选中那根也分不出来。
 * 规矩：讲解高亮只能画在**伪元素**上（不占用 outline / background / border 三条通道），
 * 也不许出现专门针对 .tbar 的几何覆盖规则（旧遗留 `body.explain .trendscroll .tbar { min-height }`）。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  const el = /body\.explain \[data-explain\](?!::)[^{]*\{([^}]*)\}/.exec(flat);
  // 高亮必须**跟着编号走**（.explain-num）：只给"有编号的元素"画环。
  // 若对全部 [data-explain] 画环，趋势图里 28~72 根柱子会各自带一个虚线框，图表就不像原样了。
  const after = /body\.explain \[data-explain\]\.explain-num::after\s*\{([^}]*)\}/.exec(flat);
  if (!el) problems.push('讲解模式：找不到 body.explain [data-explain] 规则');
  else if (/\b(outline|background|border)\s*:/.test(el[1])) {
    problems.push(`讲解模式：不许给元素自身设 outline/background/border（会盖掉柱体的 hover/选中）→ 画到 ::after 上；当前：${el[1].trim().slice(0, 70)}`);
  }
  if (!after) problems.push('讲解模式：高亮必须画在 body.explain [data-explain].explain-num::after 上（伪元素 + 只标有编号的元素）');
  else if (!/border\s*:/.test(after[1])) problems.push('讲解模式：::after 高亮必须有可见边框');
  if (/body\.explain [^{}]*\.tbar[^{}]*\{/.test(flat)) {
    problems.push('讲解模式：不许出现专门针对 .tbar 的覆盖规则（旧的 body.explain .trendscroll .tbar { min-height } 会让柱体几何变化）');
  }
}

/* 6) 类名撞车护栏：类别色段必须叫 .cseg
 * `.seg` 已经是**分段控件按钮**的类（按轮次/按步骤/总计/增量…），
 * 当时我把柱子的类别色段也叫 .seg → 那条 `.seg { display:block; width:100% }`
 * 直接把这些按钮撑成了整行（自己踩过一次，靠浏览器实测才发现）。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  const segRules = (flat.match(/(^|\})\s*\.seg\s*\{/g) || []).length;
  if (segRules !== 1) problems.push(`分段控件按钮的 .seg 规则应恰好 1 条，实际 ${segRules} 条 —— 类别色段不许再叫 .seg（撞名会改掉按钮布局）`);
  if (!/\.cseg\s*\{/.test(flat)) problems.push('类别色段必须有 .cseg 规则（颜色=类别、段高=该类占比）');
}

/* 7) 主题与自检入口（用户 2026-10-01）：
 *  · 深色**跟随系统** → DOM 上落到 `body[data-ds-dark-theme]`（DSH 自己的选择器），
 *    不许再回到 `html[data-theme="dark"]` 那套自带开关；
 *  · 顶栏不再有「深色 / 浅色」与「自测面板」两个按钮（自测面板改由 `?dev=1` 打开）。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  if (!/body\[data-ds-dark-theme\]\s*\{/.test(flat)) problems.push('主题：深色必须挂在 body[data-ds-dark-theme]（DSH 的选择器；demo 要与真机同一条通道）');
  if (/data-theme="dark"/.test(html) || /html\[data-theme/.test(flat)) problems.push('主题：不许再用 html[data-theme="dark"] 这套自带开关（应跟随系统）');
  if (/id="btnTheme"/.test(html)) problems.push('主题：顶栏不该再有「深色 / 浅色」按钮');
  if (/id="btnSelfcheck"/.test(html)) problems.push('自检：顶栏不该再有「自测面板」按钮（它是自检工具，改由 ?dev=1 打开）');
  if (!/queryFlag\('dev'\)/.test(js)) problems.push('自检：必须保留 ?dev=1 打开自测面板的入口（否则没浏览器时没法量尺寸）');
}

/* 8) 柱体颜色必须与右侧分类树**同源同色**（用户 2026-10-01："柱体颜色和上下文浏览器不一样"）
 * 两边都从 CATS[].color 取；柱子上不许再加 brightness/opacity 这类会改色的处理。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  const uses = (js.match(/background:\$\{c\.color\}/g) || []).length;
  if (uses < 2) problems.push(`柱体与分类树必须共用 CATS 的色值（应有 2 处 background:\${c.color}，实际 ${uses} 处）`);
  if (/\.tbar[^{]*\{[^}]*filter:\s*brightness/.test(flat)) problems.push('柱体：不许用 filter:brightness() 提亮（会改掉类别色，就是在这一步和分类树对不上的）');
}

/* 9) 两个实测踩到的写法，列为禁写：
 *  · `data-explain` 挂在 <select>/<input>/<textarea> 上 —— 装不下子节点，编号会被浏览器丢掉
 *    （用户问"编号在哪里？"）；这类元素要包一层 .pickwrap 再挂。
 *  · 用 `document.querySelector('[data-turn=N]').click()` 这种跨卡片点按 —— [data-turn] 只在
 *    "按步骤"模式的刻度格里才有，默认的按轮次模式下点了等于没点（用户："按钮点击没有效果"）。 */
{
  // ⚠️ 先剥掉注释：注释里为解释病因会把旧写法照样写一遍，不剥就会误报（第二次踩）
  const jsCode = js.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  if (/<select[^>]*data-explain/.test(jsCode) || /<input[^>]*data-explain/.test(jsCode) || /<textarea[^>]*data-explain/.test(jsCode)) {
    problems.push('讲解模式：data-explain 不许直接挂在 select/input/textarea 上（装不下编号）→ 外面包一层 .pickwrap');
  }
  if (/querySelector\('\[data-turn=/.test(jsCode)) {
    problems.push('R1.4：不许再用 `[data-turn]` 跨卡片点按 —— 它只在按步骤模式存在，按轮次模式点了没反应；应直接调 editTurnUserMessage()');
  }
  if (!/class="pickwrap" data-explain/.test(jsCode)) problems.push('轮次/步骤下拉必须包在 .pickwrap 里再挂 data-explain');
}

/* 10) R3.4 的两条硬要求必须在 demo 里有落点（否则门禁第 5 条又变成"没法验"） */
{
  if (!/这条消息有多个文本段落；改写后会合并为一段。/.test(js)) {
    problems.push('R3.4：编辑器缺少"多段会被合并为一段"的提示文案（多段消息时必须出现）');
  }
  if (!/LONG_USER_TEXT/.test(js)) {
    problems.push('R3.4/门禁#5：必须保留一条长且多段的演示消息（用来验"编辑器预填全文、不是 80 字预览"）');
  }
}

/* 11) 注入内容是一等公民：三件事缺一不可（用户 2026-10-01 指出"注入内容也是要编辑的"） */
{
  /* ⚠️ 用户 2026-10-02：「图上那张『第 N 轮 · 第 M 步』卡整张删掉」⟹ R1.4 / R1.16 的快捷入口随之删除，
   * 这里不再要求 `editTurnInject` 存在；轮/步的选择统一走右侧浏览器的两个选择器。 */
}

/* 12) 「高级编辑」开关必须存在，且**只能收起"高级"那一类**（不许把常用类的编辑入口一起收掉） */
{
  if (!/'advanced', '高级编辑'/.test(js)) problems.push('状态开关里必须保留「高级编辑」（否则工具结果的编辑入口无处可开）');
  if (!/advancedOnly: node\.cat === 'tool'/.test(js)) problems.push('「高级编辑」只应收起工具结果这一类；用户消息/注入内容/技能注入必须始终可见');
  if (!/打开顶部「高级编辑」开关/.test(js)) problems.push('收起时不许让按钮凭空消失（R2.3）：必须留标记 + 说明在哪打开');
}

/* 13) 批注的"快照语义"必须写在用户能看到的地方（R3.3.1 的确认框 + 编辑器提示） */
{
}

/* 14) 界面说人话：四条硬要求（用户 2026-10-01） */
{
  if (/type="number"/.test(js)) problems.push('批注不许再用数字输入框（用户不知道 seq）');
  if (/id="edTo"/.test(js)) problems.push('批注不许再给"从这条到…"的范围选择器（一步几百条、一会话上万条 → 无意义且是负担；要范围就写在理由里）');
  if (!/class="qfloat"/.test(js) || !/class="qwrap"/.test(js)) problems.push('动态出现的按钮要用**左上角飘的**「?」（.qfloat/.qwrap，与讲解模式序号同一种做法），不是按钮后面再挂一个按钮');
  if (!/<details class="adv">/.test(js)) problems.push('思考文本这类"多数消息没有"的字段必须收进「高级」折叠（R3.2 本来就要求折叠）');
  if (!/第 1 步/.test(js) || !/应用到会话/.test(js)) problems.push('「保存草稿」旁边必须写清两步流程（否则用户不知道点完还要做什么）');
}

/* 15) 说明文字里的 markdown 星号必须经 md() 转换，不许原样进 HTML（踩过三次：趋势说明、讲解说明栏、编辑器提示） */
{
  // ⚠️ 先剥注释（第三次踩同一个坑：注释里解释病历时会把 ** 照样写一遍）
  const jsc = js.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  const htmlStrings = jsc.split('\n').filter((l) => /<p class|<span|innerHTML/.test(l) && /\*\*/.test(l));
  if (htmlStrings.length) problems.push(`这些行把 markdown 的 ** 直接写进了 HTML（会原样显示星号）：${htmlStrings[0].trim().slice(0, 60)}`);
}

/* 15.8) 每个 `data-act` 按钮都必须有讲解词（`data-explain`）—— 否则用户点了不知道会发生什么，
 *        而"照 demo 实施"的人也会漏掉这个动作的说明（2026-10-02 审计查出 4 个：顶部横幅 2 个 + 待处理结果 2 个）。
 * 白名单：编辑器里的 `esubmit`/`ecancel`（它们旁边由 `.qwrap + .qfloat` 提供 `?`，不挂 data-explain）。 */
{
  const NO_HELP = new Set(['esubmit', 'ecancel']);
  /* ⚠️ **不要**先用正则剥模板（`${...}` 里可能有嵌套花括号，一剥就会吃掉后面的按钮）。
   * 直接在原文上扫标签，并把 `${...}` 当作一个整体（它的 `>` 不结束标签）。 */
  const tags = [...js.matchAll(/<button\b(?:\$\{[^}]*\}|[^>])*>/g)].map((m) => m[0]);
  const missing = tags.filter((t) => /data-act="/.test(t) && !/data-explain="/.test(t))
    .map((t) => (/data-act="([\w.]+)"/.exec(t) || [])[1]).filter((a) => a && !NO_HELP.has(a));
  if (missing.length) problems.push(`这些按钮没有讲解词（data-explain）：${[...new Set(missing)].join(', ')}`);
}

/* 15.9) Stable visible-copy contract for the interactive demo. */
{
  // The confirmation flow keeps these user-visible labels.
  for (const txt of ['开启子会话', '会写进去的改动', '首条任务', '取消']) {
    if (!js.includes(txt)) problems.push(`当前 demo 的子会话确认框缺少逐字合同：${txt}`);
  }
  // ② 其余"界面逐字"（人工维护的小表：改了这两边就要同改）
  const VERBATIM = [
    ['确认框去向·普通新会话最终全文', '这就是实际写入新会话的完整第一句话，可直接删段或改字。'],
    ['两态标记·琥珀（本地暂存，开子会话才带进去）', '只写本地 · 开子会话时才带进去'],
    ['按钮·开子会话', '开启子会话'],
    ['按钮·应用到会话', '应用到会话'],
    ['按钮·保存', '保存'],
    ['按钮·批注', '批注'],
    ['按钮·编辑', '编辑'],
    ['徽章·助手消息改不了', '助手消息改不了'],
    ['徽章·未生效', '未生效'],
    ['徽章·已被接替', '已被 #'],
    ['空白态·还没有子会话', '（还没有子会话）'],
    ['助手消息迁移口径', '编辑迁移副本（旧会话日志不改）'],
  ];
  for (const [what, txt] of VERBATIM) {
    if (!js.includes(txt)) problems.push(`文档逐字 ↔ demo 不一致：${what} → demo.js 里找不到「${txt}」`);
  }
}

/* 16) 「子会话」卡的排布契约（**2026-10-08 按用户确认的 v0 定稿更新**）：
 *     两块纵向堆叠（开子会话在上、记录在下）、块用**细边框 + 圆角**区分（v0 语言，不再靠更深的底色）、
 *     每块标题独立样式、行右侧保留 ›。旧契约里的 pending/team 网格区随那两块删除已成死规则。 */
{
  if (!/\.orchgrid\s*\{/.test(css)) problems.push('缺少 .orchgrid（子会话卡的分块网格）');
  if (!(/\.orchblock\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-l2\)/.test(css) && /\.orchblock\s*\{[^}]*border-radius:\s*10px/.test(css))) {
    problems.push('块的区分方式变了：v0 定稿是**细边框 + 10px 圆角**（不再用比卡片底更深的底色）');
  }
  if (!/\.orchblock > \.blocktitle/.test(css)) problems.push('每块标题必须有独立样式（块身份要一眼可见）');
  if (!/\.orch-row \.chev/.test(css)) problems.push('子会话行右需要 › 标记（.orch-row .chev）');
}

/* 16.5) 全页统一语言（2026-10-01 一致性 pass）：卡片标题与块标题同一套（下细虚线 + 右读数） + 行间细虚线 */
{
  if (!/\.card-title\s*\{[^}]*border-bottom:\s*1px dashed/.test(css)) problems.push('卡片标题下必须有细虚线（与「子会话」卡的块标题同一套语言）');
  if (!/\.card-title \.bmeta\s*\{/.test(css)) problems.push('卡片标题要有右读数样式（.card-title .bmeta）');
  if (!/#cardBrowser \.row \+ \.row/.test(css) || !/\.catbody \.row \+ \.row/.test(css)) {
    problems.push('分类树/浏览器行之间要有细虚线分隔（与块内行分隔一致）');
  }
}

/* 17) 借鉴 V0 的视觉细节契约（配色不动）：两端对齐读数 / 焦点块左侧竖条 / 行间虚线 / 行右 › / 块底整宽按钮 */
{
  if (!/\.bmeta\s*\{[^}]*margin-left:\s*auto/.test(css)) problems.push('块标题右读数（.bmeta）必须右对齐（margin-left:auto）');
  // ⚠️ 用户 2026-10-01 否掉了"焦点块加彩色标记"（整圈描边与左侧竖条都被否）——这里锁死别再回来
  if (/is-focus|orchblock\s*\{[^}]*box-shadow:\s*inset/.test(css)) {
    problems.push('快照卡的块不许再加重色焦点标记（整圈描边 / 左侧竖条都已否掉）：与整页风格不和谐');
  }
  if (!/\.btn\.block\s*\{/.test(css)) problems.push('块底需要整宽次级按钮样式（.btn.block）');
}

/* 18) 标题右读数的纪律（用户 2026-10-01）：不会变的不许放 */
{
  if (!/开子会话块读数|还没开过/.test(js)) {
    problems.push('开子会话块读数必须用会变的量（还没开过 / 已开 N 个），不许回到"最新 <id> · 第 N 轮末 · M 条"那种死字符串');
  }
}

/* 19) 「点了没反应」的两条硬契约（用户 2026-10-02：「17 点了没有反应」）
 *   ① 轮次刻度带**必须有选中态**：点完要能看出选了哪一格（原来只有 :hover，点完毫无痕迹）；
 *   ② 触屏下**讲解序号与 ✂ 标记必须有 ≥44px 命中区**：它们分别是 16×15 / 24×16 的小节点，
 *      而 .btn 那批早在 coarse 分支里放过 44px —— 序号是真实节点、手指点不到就等于"没反应"。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  if (!/\.tcell\.is-sel\s*\{/.test(flat)) {
    problems.push('轮次刻度带必须有选中态样式（.tcell.is-sel）—— 否则点完看不出选了哪一格（用户 2026-10-02 报的「17 点了没反应」）');
  }
  if (!/@media \(pointer: coarse\)[\s\S]*\.exnum::after\s*\{[^}]*inset:\s*-/.test(flat)) {
    problems.push('触屏下讲解序号（.exnum）必须用透明 ::after 撑出 ≥44px 命中区 —— 它只有 16×15px，手指点不到');
  }
  if (!/@media \(pointer: coarse\)[\s\S]*\.mark::after\s*\{[^}]*inset:\s*-/.test(flat)) {
    problems.push('触屏下 ✂ 标记（.mark）也要撑出 ≥44px 命中区（它只有 24×16px）');
  }
}

/* 20) 输入去向标记（`docs/03` R3.3.3）：凡"让你写字"的地方都必须带一个，**只有两种**
 *   用户 2026-10-02：「整个 Demo 都存在这个问题：哪些编辑了模型能看到、哪些看不到」——
 *   两种标记必须各自有一套样子（`.dest-model` 琥珀实线 = 会进模型上下文；`.dest-local` 灰虚线 = 只写本地），
 *   否则"两种"就退化成"一团一样的灰字"，用户还是分不出来。 */
{
  if (!/\.dest-model\s*\{/.test(css) || !/\.dest-local\s*\{/.test(css)) {
    problems.push('输入去向标记必须有两种不同样式（.dest-model = 会进模型上下文 / .dest-local = 只写本地）');
  }
  if (!/\.dest-model\s*\{[^}]*ds-color-amber/.test(css)) {
    problems.push('.dest-model 必须用琥珀色区别于 `.dest-local`（用户要能一眼看出"这句模型会读到"）');
  }
}

/* 附加：单文件版是否**真的是最新**（不是"看起来内联过"就行）——
 * 比对打包指纹（demo.css + demo.js 的 sha256 前 7 位）。单文件版内联、没有 ?v=N 查询串，
 * 改完 css/js 忘了重打包的话，外观上看不出任何区别，只能靠指纹抓。 */
{
  const fp = createHash('sha256').update(css + '\u0000' + js).digest('hex').slice(0, 7);
  if (!standalone.includes('<style>') || !standalone.includes('TOTAL_TURNS')) {
    problems.push('单文件独立版看起来没重新打包：请跑 node demo/build-standalone.mjs');
  } else if (!standalone.includes(`单文件版 ${fp}`)) {
    problems.push(`单文件独立版不是最新的（指纹对不上，当前应为 ${fp}）：请跑 node demo/build-standalone.mjs`);
  }
}

/* 15.95) ⚠️ **界面动作白名单**（用户 2026-10-02：「上下文的编辑只有编辑就行了……怎么总是自己遗漏地方？不会好好检查一下吗？」）
 * 做法：把 `demo.js` 里**每一个按钮的文案**抽出来，必须全部落在白名单里。
 * 任何新按钮（或忘了删的旧按钮）都会让这条立刻红 —— 逼着人来决定"它到底该不该存在"，而不是靠眼看。 */
{
  const ALLOWED_LABELS = new Set([
    '编辑',                    // 上下文浏览器：行内动作（改写这一条）
    '删除',                    // 2026-10-09（docs/03 R4.8）：这一条不写进新会话；只记本地，不碰会话
    '取消删除',                 // 上面那个删除的反悔口：原样恢复（有改稿时连改稿一起回来）
    '丢弃这条改动',             // 本地改动的反悔口（只清本地）
    '保存',                    // 编辑器提交（只写本地）
    '取消（Esc）',              // 编辑器取消
    '开启子会话',               // 唯一的写入点
    '（全部）',                 // 分类筛选：清除聚焦
    /* —— 上下文体检 V1（`docs/19` §7，`docs/20` C18）——
     * 体检卡自己**不创建会话**：它只有"看"和"人明确逐项决定"两种动作。 */
    '运行体检',                 // 用户主动触发/重跑；只读，不写会话
    '重试',                     // 读取失败后的唯一动作（error 态）
    '本次不迁移',               // 接受裁剪建议（逐条二次确认；只写插件本地决定）
    '保留，不采纳',             // 拒绝裁剪建议（不改投递）
    '忽略',                     // 只隐藏这条发现（dismiss 不影响 delivery）
    '撤销',                     // 决定退回未处理
    '定位',                     // 在上下文浏览器里按身份定位（只做视图定位）
    '查看全文',                 // 就地展开完整正文（不是 80 字预览）
    '收起全文',                 // 收起展开的正文
    '显示更多',                 // 首屏最多 20 组，展开已有结果
    '收起到前 20 组',            // 收回首屏
  ]);
  const found = [...js.matchAll(/<button[^>]*data-act="([\w]+)"[^>]*>([^<]{0,40})<\/button>/g)]
    .map((m) => ({ act: m[1], label: m[2].trim() }))
    .filter((b) => b.label);                       // 动态文案（${...}）不参与比对
  const bad = found.filter((b) => !ALLOWED_LABELS.has(b.label));
  if (bad.length) {
    problems.push(`界面出现白名单之外的按钮：${bad.map((b) => `${b.label}（data-act=${b.act}）`).join('、')}`
      + ' —— 要留就加进 check-static 的 ALLOWED_LABELS 并写清理由；不要就删掉。');
  }
}

/* 21) 上下文体检 V1 卡的静态契约（`docs/19` §7，`docs/20` C18）
 * 这张卡最容易"看着做了、其实越界"，所以把边界钉成静态断言（都是可机械判定的）：
 *   · 卡存在，且排在上下文浏览器之下、承载会话卡之上；
 *   · 「只读 / 只有人明确决定才保存 / 未接受不改投递 / 最终全文唯一权威 / 无健康分 / 无账单节省 /
 *      8192 只是码点提示」逐字在源码里；
 *   · 不许出现自动裁剪、批量接受、健康分数字、预计节省；
 *   · 未知必须是 null（"未知"），不许折成 0；首屏 20 组上限与"定位失败要明说"要有落点；
 *   · 六个合成夹具状态齐全（empty / error / stale / incomplete / duplicate / trim）。 */
{
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
  if (!/id="cardDiagnostics"/.test(html)) problems.push('体检卡必须在 redline-panel.html 里有落点（#cardDiagnostics）');
  const placed = html.indexOf('id="cardBrowser"') < html.indexOf('id="cardDiagnostics"')
    && html.indexOf('id="cardDiagnostics"') < html.indexOf('id="cardOrch"');
  if (!placed) problems.push('体检卡必须放在上下文浏览器之下、承载会话卡之上（docs/19 §7）');
  for (const c of ['diagfind', 'dsev', 'dwarn', 'derror', 'dunknown', 'dcounts', 'diagmore']) {
    if (!new RegExp('\\.' + c + '\\s*[\\[{.,: ]').test(flat)) problems.push(`体检卡缺少样式：.${c}`);
  }
  const VERBATIM_DIAG = [
    '体检只读', '未接受的建议不改变投递', '最终确认的全文仍是唯一投递权威',
    '没有健康分', '不承诺账单节省', '8192 是纯文本码点提示',
  ];
  for (const t of VERBATIM_DIAG) if (!js.includes(t)) problems.push(`体检卡的边界逐字缺失：${t}`);
  if (/健康分\s*[:：]\s*\d/.test(js)) problems.push('体检卡不许给健康分（docs/19 §5 D07）');
  if (/预计节省|预计可省|省下\s*\d/.test(js)) problems.push('体检卡不许承诺账单节省（未决定去留不能算节省）');
  if (/data-act="diagAuto|data-act="diagBatch|会帮你自动裁剪/.test(js)) problems.push('体检卡不许提供自动裁剪 / 批量接受（docs/19 §1）');
  if (!/不提供"一键保留最新/.test(js)) problems.push('重复发现必须明说"不提供一键保留最新 / 全部接受"');
  if (!/diagM\('context-occupancy', null/.test(js)) problems.push('空结果夹具必须用 null 表示"未知占用"，不许写成 0');
  if (!/slice\(0, 20\)/.test(js)) problems.push('体检列表必须首屏最多 20 组（docs/19 §7）');
  if (!/定位不可用/.test(js)) problems.push('定位失败必须明说（不许伪造定位成功）');
  for (const k of ['empty', 'error', 'stale', 'incomplete', 'duplicate', 'trim']) {
    if (!new RegExp('\\n  ' + k + ': diagReport\\(').test(js)) problems.push(`体检夹具缺少状态：${k}`);
  }
}

/* 20) 弹窗演示稿（`dialog-demo.html`）的文案契约：**已删除机制的说法与「L1 可选」都不许回来**。
 *
 * 为什么单独扫这一份：`redline-panel.html` 有上面 1–19 的渲染契约兜着，而 `dialog-demo.html` 是
 * 手写的一次性拷贝，一直没有机器守护 —— 2026-12-11 之前它就落后于产品（还在写「L1 · 规则 +
 * 旁路护航」、还把 L1 列成可勾选项）。现在 L1 已停止新建（carrier / anchor 两个入口都拒绝，
 * 见 `src/host/redline-*-ops.ts` 与 `tests/channel/carrier.spec.ts` A6），档位名也不再承诺护航。
 *
 * 判据用整串而不是模糊关键词：`旁路` / `Side-Eval` / `护航` 在文案里只有那一个含义（删除前的旧句），
 * `value="l1"` 是「L1 又变成可选项」的机械特征。
 */
{
  const dialog = rd('dialog-demo.html');
  for (const phrase of ['Side-Eval', '旁路', '护航']) {
    if (dialog.includes(phrase)) {
      problems.push(`弹窗演示稿仍写着已删除机制的旧说法：${phrase}（L1 旁路观察器已删除，见 docs/12「旁路观察器（已移除）」）`);
    }
  }
  if (/value="l1"/.test(dialog)) problems.push('弹窗演示稿又把 L1 当成可选项（value="l1"）：L1 已停止新建，只保留旧卡显示与恢复');
}

/* 打印结论 */
console.log(`检查：${idsUsed.length} 个 id · ${jsClasses.length} 个 class · ${usedExplain.length} 个讲解键`);
if (problems.length === 0) {
  console.log('✅ 静态契约检查通过');
} else {
  console.log(`❌ 发现 ${problems.length} 个问题：`);
  for (const p of problems) console.log('  - ' + p);
  process.exitCode = 1;
}

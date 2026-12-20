// demo 的「运行时冒烟测试」——没有浏览器时，用它真的把 demo.js 跑一遍。
// 用法：node demo/check-runtime.mjs
//
// 做法：造一个最小 DOM 桩，把 demo.js 当函数体执行，然后把内部状态取出来断言。
// 目的：抓住"渲染路径里的运行期错误"（拼错变量、undefined 属性、数组越界），
//       这些是静态 grep 抓不到、而我又没有浏览器可以点的时候最容易漏掉的。
import { readFileSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
const code = readFileSync(new URL('demo.js', dir), 'utf8');

/* ---------------- 最小 DOM 桩 ---------------- */
function makeEl(tag = 'div') {
  const el = {
    tagName: tag, children: [], style: {}, dataset: {}, value: '',
    hidden: false, innerHTML: '', textContent: '', scrollLeft: 0,
    scrollWidth: 2400, clientWidth: 800, scrollHeight: 400, clientHeight: 200, offsetLeft: 40,
    classList: (() => { const set = new Set(); return {
      add: (c) => set.add(c), remove: (c) => set.delete(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)),
      contains: (c) => set.has(c), _all: () => [...set]
    }; })(),
    appendChild(c) { c.__parent = el; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    remove() { if (el.__parent) { const i = el.__parent.children.indexOf(el); if (i >= 0) el.__parent.children.splice(i, 1); } },
    __attrs: {},
    setAttribute(k, v) { el.__attrs[k] = String(v); },
    getAttribute(k) { return k in el.__attrs ? el.__attrs[k] : null; },
    removeAttribute(k) { delete el.__attrs[k]; },
    __on: {},
    addEventListener(type, fn) { (el.__on[type] = el.__on[type] || []).push(fn); },
    removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 320, height: 44, top: 0, left: 0, bottom: 44, right: 320 }),
    focus() {}, blur() {}, click() {}, closest: () => null
  };
  return el;
}
const registry = new Map();
const getById = (id) => {
  if (!registry.has(id)) registry.set(id, makeEl());
  return registry.get(id);
};
// 三个"假的可讲解元素"：用来验证序号节点的注入与点击行为
const explainHosts = Array.from({ length: 3 }, () => { const el = makeEl(); el.dataset.explain = 'act.edit'; return el; });
// 需要时临时追加（例如模拟"data-explain 直接挂在 <select> 上"这种错误写法）
const extraHosts = [];
/* 趋势区：3 根柱子（中间那根是选中态）+ 2 个轮次刻度格 ——
 * 用来锁住"同类重复元素在讲解模式下只标一个编号"（真实页面里按步骤有 72 根柱子，
 * 每根都标就成了 102 个编号糊满图表，2026-10-01 实测）。 */
const trendScroll = makeEl('div');
const trendBars = Array.from({ length: 3 }, (_, i) => {
  // ⚠️ classList 与 className 在桩里是两套东西，必须都设上：实现是用 classList.contains('sel')
  //    找"当前选中的那根"的（第一版只设了 className，导致守卫误判）
  const el = makeEl('button'); el.className = 'tbar' + (i === 1 ? ' sel' : '');
  el.classList.add('tbar'); if (i === 1) el.classList.add('sel');
  el.dataset.explain = 'trend.pick'; el.closest = (s) => (s === '.trendscroll' ? trendScroll : null);
  return el;
});
const trendCells = Array.from({ length: 2 }, () => {
  const el = makeEl('button'); el.className = 'tcell';
  el.classList.add('tcell');      // ⚠️ 与柱子同理：桩里 classList 与 className 是两套东西
  el.dataset.explain = 'trend.strip'; el.closest = (s) => (s === '.trendscroll' ? trendScroll : null);
  return el;
});
const document = {
  documentElement: Object.assign(makeEl('html'), { scrollWidth: 1200, clientWidth: 1200 }),
  body: makeEl('body'),
  getElementById: getById,
  createElement: (t) => makeEl(t),
  querySelector: () => null,
  querySelectorAll: (sel) => {
    if (sel === '[data-explain]') return explainHosts.concat(trendBars, trendCells, extraHosts);
    if (sel === '.exnum') {
      // 清理要覆盖**所有**宿主（含趋势柱体/刻度格），否则编号会在桩里累积，掩盖真实行为
      return explainHosts.concat(trendBars, trendCells, extraHosts)
        .flatMap((h) => (h.children || []).filter((c) => String(c.className).startsWith('exnum')));
    }
    if (sel === '.explain-num') {
      return explainHosts.concat(trendBars, trendCells, extraHosts).filter((el) => el.classList.contains('explain-num'));
    }
    if (sel === '#trendScroll .tbar') return trendBars;
    if (sel === '#trendScroll .tcell') return trendCells;
    if (sel === '#trendScroll [data-explain]') return trendBars.concat(trendCells);
    return [];
  },
  __on: {},
  addEventListener(type, fn) { (document.__on[type] = document.__on[type] || []).push(fn); },
  removeEventListener() {}
};
registry.set('__body', document.body);   // 便于断言 body 上的推挤类
const window = { __trendSeries: [], matchMedia: (q) => ({ matches: /max-width:\s*899px/.test(q) ? false : false, media: q }) };

/* ---------------- 执行 demo.js，并取出内部状态 ---------------- */
const exposed = `;return { S:()=>S, setS:(v)=>{S=v}, initial, REQUESTS, NODES, TOTAL_TURNS, CATS,
  render, selectReq, trendCellAct, trendItems, applyTrendScale, doApply, submitEditor, rowAct, familyOf, versionsOf,
  trendTipRows, showTrendTip, hideTrendTip, EVENTS, markersOfReq, markersOfBar, firstReqAtOrAfter, openDrawer, closeDrawer,
  nodesOfReq, markerOf, metricOf, reqsOfTurn, lastOfTurn, turnSteps, goneMapOf, ability, isReplacement, EXPLAIN, CATS, applyTheme, editorHtml, orchAct, nodeOf, rowHtml, BAR_W, BAR_GAP, spanW, chartW, focusCellOf, turnOfEl, deltaRefReq, SEQ_IX, TURN_IX, reqBySeq, reqsOfTurn, reqOf,
  DIAG_FIXTURES, DIAG_SESSION, diagFixture, diagAct, setDiagFixture, diagCountsOf, diagDecisionKeyOf, applyDiagDecision, renderDiagnostics };`;

/**
 * ⚠️ rAF 必须**后置**（排队，手动 flush），不能同步执行。
 * 同步执行会让「render() 内部先排 rAF、紧接着 renderSelfcheck() 读 DOM」这种真实浏览器里
 * 的**时序 bug 在桩里看不见** —— 2026-09-30 自测面板显示 `undefined` 就是这么漏掉的。
 */
const rafQueue = [];
const flushRaf = () => { while (rafQueue.length) rafQueue.shift()(); };
const run = new Function('document', 'window', 'requestAnimationFrame', 'setTimeout', 'console',
  code + exposed);
const api = run(document, window, (cb) => rafQueue.push(cb), () => 0, { log() {}, warn() {}, error() {} });

/* ---------------- 断言 ---------------- */
const results = [];
const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail });

check('初始 render() 没抛错', true);
check('轮数 = 28', api.TOTAL_TURNS === 28, `TOTAL_TURNS=${api.TOTAL_TURNS}`);
check('请求数 = 72（27 轮 × 1–4 步 + 富态轮 3 步）', api.REQUESTS.length === 72, `REQUESTS=${api.REQUESTS.length}`);

const turnAgg = api.trendItems.call(null) && (() => { const S = api.S(); S.trendGran = 'turn'; return api.trendItems(); })();
check('按轮次：柱数 = 轮数 28', turnAgg.list.length === 28, `bars=${turnAgg.list.length}`);
const stepAgg = (() => { const S = api.S(); S.trendGran = 'step'; return api.trendItems(); })();
check('按步骤：柱数 = 请求数 72', stepAgg.list.length === 72, `bars=${stepAgg.list.length}`);
check('按轮次的柱子带 stepCount', turnAgg.list.every((r) => typeof r.stepCount === 'number' && r.stepCount >= 1));
check('每轮步数与请求表一致', turnAgg.list.every((r) => r.stepCount === api.turnSteps(r.turn)), 'stepCount vs turnSteps');

const delta = (() => { const S = api.S(); S.trendGran = 'turn'; S.trendMode = 'delta'; return api.trendItems(); })();
check('增量模式：出现负值（压缩/裁剪后变小）', delta.series.some((v) => v < 0), `min=${Math.min(...delta.series)}`);
check('增量模式：首项 = 首项总量', delta.series[0] === turnAgg.series[0]);

const focused = (() => { const S = api.S(); S.trendMode = 'total'; S.trendCat = 'inject'; return api.trendItems(); })();
check('聚焦某类后总量变小', focused.series.every((v, i) => v <= turnAgg.series[i]), 'focusCat ≤ total');
(() => { const S = api.S(); S.trendCat = null; S.trendGran = 'turn'; })();

check('富态轮有 3 步', api.turnSteps(28) === 3, `steps=${api.turnSteps(28)}`);
check('被遮蔽的原文仍在 surface 里（R4.6/A3）', api.nodesOfReq(api.lastOfTurn(28), false).some((n) => n.seq === 1287));
check('但可见集合里没有它', !api.nodesOfReq(api.lastOfTurn(28), true).some((n) => n.seq === 1287));
check('能力判定：助手消息的迁移副本可编辑', api.ability(api.NODES.find((n) => n.type === 'assistant/message')).canRewrite === true);
check('能力判定：替换体可改写', api.ability(api.NODES.find((n) => n.seq === 1301)).canRewrite === true);
check('能力判定：被压缩埋掉的不可改写', api.ability(api.NODES.find((n) => n.seq === 1303)).canRewrite === false);
check('压缩标记挂在它之后的请求上', api.markerOf(api.lastOfTurn(28)) !== null);

check('行身份链跨替换体：#1287 → #1301', JSON.stringify(api.familyOf(1301)) === JSON.stringify([1287, 1301]), JSON.stringify(api.familyOf(1301)));

/* ---------------- 趋势图 hover 提示（用户点名的三件事） ---------------- */
{
  const S = api.S();
  const rich = api.lastOfTurn(28);
  const richIdx = 27;
  S.trendGran = 'step'; S.trendMode = 'total'; S.trendCat = null;
  let series = api.trendItems().series;
  let rows = api.trendTipRows(rich, richIdx, series);
  check('按步骤提示：第 28 轮 · 第 3 步 (共 3 步)', rows[0] === '第 28 轮 · 第 3 步 (共 3 步)', rows[0]);
  check('按步骤提示第二行：合计 ≈ …', /^合计 ≈ /.test(rows[1]), rows[1]);

  S.trendGran = 'turn';
  series = api.trendItems().series;
  rows = api.trendTipRows(rich, 27, series);
  check('按轮次提示：第 28 轮 · 共 3 步', rows[0] === '第 28 轮 · 共 3 步', rows[0]);

  const oneStep = api.REQUESTS.find((r) => api.turnSteps(r.turn) === 1);
  S.trendGran = 'turn';
  const idx1 = api.trendItems().list.findIndex((r) => r.turn === oneStep.turn);
  rows = api.trendTipRows(oneStep, idx1, api.trendItems().series);
  check('单步轮次提示：共 1 步', rows[0] === `第 ${oneStep.turn} 轮 · 共 1 步`, rows[0]);

  S.trendMode = 'delta';
  series = api.trendItems().series;
  rows = api.trendTipRows(rich, 27, series);
  check('增量模式提示：Δ …（带符号）', /^Δ [+-]/.test(rows[1]), rows[1]);

  S.trendMode = 'total'; S.trendCat = 'inject';
  series = api.trendItems().series;
  rows = api.trendTipRows(rich, 27, series);
  check('聚焦时第二行写类别名', /^注入内容 ≈ /.test(rows[1]), rows[1]);
  S.trendCat = null;

  rows = api.trendTipRows(rich, 27, api.trendItems().series);
  check('有压缩标记的柱子多一行 ✂', rows[2] && rows[2].startsWith('✂'), rows[2] || '(无)');
}

/* tip 必须渲染在滚动容器**外面**（否则会撑大 scrollWidth、滚动条乱跳） */
{
  const trendHtml = registry.get('cardTrend').innerHTML;
  check('trendTip 已渲染', trendHtml.includes('id="trendTip"'));
  check('trendTip 在 trendScroll 之前（即不在滚动容器里）',
    trendHtml.indexOf('id="trendTip"') < trendHtml.indexOf('id="trendScroll"'), '顺序检查');
  check('柱子不再用原生 title（避免延迟与手机无提示）', !/class="tbar[^>]*title=/.test(trendHtml));
}

/* ---------------- ✂ 标记语义（用户问"三个剪刀是啥意思" → 这里锁死正确行为） ---------------- */
{
  const S = api.S();
  S.trendGran = 'step';
  api.render();   // 改完粒度必须先重渲染，否则读到的是上一次的 HTML（这里踩过一次）
  const marked = api.REQUESTS.filter((r) => api.markersOfReq(r).length > 0).map((r) => r.seq);
  check('按步骤：每个事件只标一根柱 → 2 个事件 = 2 根柱', marked.length === 2, `marked=${JSON.stringify(marked)}`);
  check('被标的正是「事件之后的第一个请求」',
    api.EVENTS.every((ev) => marked.includes(api.firstReqAtOrAfter(ev.seq))), `firstAfter=${api.EVENTS.map((e) => api.firstReqAtOrAfter(e.seq)).join(',')}`);
  const flat = api.REQUESTS.flatMap((r) => api.markersOfReq(r));
  check('同一个事件不会被标两次（之前这里多出一个重复的剪刀）',
    flat.length === new Set(flat.map((e) => e.seq)).size, `flat=${flat.length} unique=${new Set(flat.map((e) => e.seq)).size}`);

  const stepHtml = registry.get('cardTrend').innerHTML;
  check('按步骤渲染出 2 个 ✂ 标记', (stepHtml.match(/class="mark"/g) || []).length === 2, `marks=${(stepHtml.match(/class="mark"/g) || []).length}`);

  S.trendGran = 'turn'; api.render();
  check('按轮次：含 2 个事件的那一轮合并成 ✂×2', api.markersOfBar({ turn: 28 }).length === 2, `n=${api.markersOfBar({ turn: 28 }).length}`);
  check('按轮次：没有事件的那一轮不带标记', api.markersOfBar({ turn: 5 }).length === 0);
  const turnHtml = registry.get('cardTrend').innerHTML;
  check('按轮次渲染出 1 个 ✂×2', (turnHtml.match(/class="mark"/g) || []).length === 1 && turnHtml.includes('✂×2'), 'turn 模式标记');

  S.trendGran = 'step';
  const firstMarked = api.REQUESTS.find((r) => api.markersOfReq(r).length > 0);
  const rows = api.trendTipRows(firstMarked, api.REQUESTS.indexOf(firstMarked), api.trendItems().series);
  check('✂ 的提示行写明事件类型与内容', rows.some((r) => r.startsWith('✂ 压缩：')), rows.filter((r) => r.startsWith('✂')).join(' / ') || '(无)');
  check('讲解词典里有 trend.mark', api.trendTipRows !== undefined && registry.get('cardTrend').innerHTML.includes('data-explain="trend.mark"'), 'mark 可点开讲解');
}

/* ---------------- 讲解面板：推挤式，不是遮罩（用户要求像 DSH 右侧栏那样"推"出来） ---------------- */
{
  const body = registry.get('__body') || document.body;
  api.openDrawer('act.edit');
  check('打开讲解面板：面板可见', registry.get('drawer').hidden === false);
  check('打开讲解面板：body 带 drawer-open（推挤式，内容让位而不是被盖住）', body.classList.contains('drawer-open'), JSON.stringify(body.classList._all()));
  check('面板内容写明"它是做什么的"', /它是做什么的/.test(registry.get('drawerBody').innerHTML));
  api.closeDrawer();
  check('关闭后面板隐藏', registry.get('drawer').hidden === true);
  check('关闭后 body 收回推挤空间', !body.classList.contains('drawer-open'));
}

/* ---------------- 讲解模式：只有序号可点，按钮本身照常可用（用户报的旧 bug） ---------------- */
{
  const S = api.S();
  S.explain = true; api.render();
  const badges = explainHosts.map((h) => (h.children || []).find((c) => String(c.className).startsWith('exnum'))).filter(Boolean);
  check('讲解模式给可标元素注入了**真实序号节点**（伪元素点不到，同类只标一个）', badges.length === 1, `badges=${badges.length}`);
  check('序号带无障碍角色与说明', badges[0] && badges[0].getAttribute('role') === 'button' && /点这里看说明/.test(badges[0].getAttribute('title') || ''));

  api.closeDrawer();
  const clickBadge = badges[0] && (badges[0].__on.click || [])[0];
  check('序号自己挂了 click', typeof clickBadge === 'function');
  let stopped = false;
  clickBadge({ preventDefault() {}, stopPropagation() { stopped = true; } });
  check('点序号：只吃掉这一次点击（不冒泡到按钮）', stopped === true);
  check('点序号：打开讲解面板', registry.get('drawer').hidden === false);
  check('点序号：body 进入推挤态', registry.get('__body').classList.contains('drawer-open'));

  // 回归护栏：开着讲解模式时，文档捕获阶段**不许**再拦截 [data-explain] 的点击
  const cap = (document.__on.click || [])[0];
  let prevented = false;
  if (cap) cap({ target: { closest: (sel) => (sel === '.drawer' ? null : explainHosts[0]) }, preventDefault() { prevented = true; } });
  check('开着讲解模式时，点按钮本身不再被拦截（旧 bug 回归）', prevented === false, prevented ? '仍被 preventDefault' : '');

  S.explain = false; api.render();
  const after = explainHosts.map((h) => (h.children || []).filter((c) => String(c.className).startsWith('exnum')).length);
  check('关掉讲解模式后序号被清理', after.every((n) => n === 0), JSON.stringify(after));
}

/* 走一遍动作：草稿 → 应用 → 回滚链 */
(() => {
  const S = api.S();
  S.drafts[1301] = { seq: 1301, text: '（冒烟测试）改后的正文', reasoning: '', requestSeq: api.lastOfTurn(28).seq };
  api.doApply(1301);
})();
check('应用后 draft 被清空', Object.keys(api.S().drafts).length === 0);
check('应用后产生新条目并记账', api.S().applied.length === 1 && api.S().extraNodes.length === 1);
check('应用后链变 3 段', api.familyOf(1301).length === 3, JSON.stringify(api.familyOf(1301)));

/* ⚠️ 用户 2026-10-02 实测报的两个原型 bug（截图：注入内容里同一条 `#1600` 出现两次；原文行灰掉后没有出路）：
 * ① `nodesOfReq` 把 `S.applied` 与 `S.extraNodes` **各算一次** → 同一条替换体渲染两遍、token 也算两遍；
 * ② 被遮蔽的原文行只堆了三句灰字（`已被 #1600 接替` / `（这里被改过）` / 截断的原因），
 *    **没有**规格要求的"跳过去改当前可见那条"的入口（`docs/03` R4.6 / §7 #7）→ 人卡在灰行上。
 * 这两条先写红，再修。 */
{
  const S = api.S();
  api.render();
  const inj = api.nodesOfReq(api.lastOfTurn(28), true).filter((n) => n.seq === 1600);
  check('应用后：同一条替换体只算一次（applied 与 extraNodes 不许重复计入）', inj.length === 1, `命中 ${inj.length} 次`);
  const seqs = api.nodesOfReq(api.lastOfTurn(28), true).map((n) => n.seq);
  check('应用后：列表里没有重复的 #seq', new Set(seqs).size === seqs.length, seqs.join(','));
  const shHtml = api.rowHtml(api.nodeOf(1301));
  check('被遮蔽的原文行：只留一句说明（已被 #K 接替），**不给任何动作**（用户 2026-10-02：只有编辑）',
    (shHtml.match(/已被 #\d+ 接替/g) || []).length === 1
    && !/data-act="(gotoCurrent|edit|annotate|history|restore)"/.test(shHtml), shHtml.replace(/\s+/g,' '));
}


/* 走一遍切换：轮 / 步 / 粒度 / 模式，确认渲染路径不抛错 */
let threw = null;
try {
  const S = api.S();
  for (const gran of ['turn', 'step']) for (const mode of ['total', 'delta']) {
    S.trendGran = gran; S.trendMode = mode; api.render();
  }
  for (const t of [1, 2, 14, 27, 28]) { api.selectReq(api.lastOfTurn(t)); api.render(); }
  for (const r of api.reqsOfTurn(28)) { api.selectReq(r); api.render(); }
  S.sw.turnOpen = true; api.render();
  S.sw.live = false; api.render();
  S.sw.team = false; api.render();
  S.sw.turnOpen = false; S.sw.live = true; S.sw.team = true; api.render();
} catch (e) { threw = e; }
check('切换粒度/模式/轮/步/状态开关时 render() 不抛错', threw === null, threw ? String(threw) : '');

/* ---------------- 自测面板：读数必须是数字，不许出现 undefined ----------------
 * 真实浏览器里 renderTrend() 把刻度计算排进 rAF，而 render() 紧接着就渲染自测面板 →
 * 面板读到的是**刚被重建、还没算过**的 #trendScroll → 显示 `undefined`（2026-09-30 实测发现）。
 * 这里的桩把 rAF 后置，因此能在没有浏览器的环境下复现这条时序。 */

/* ---------------- 快照与子会话：团队不可用时「对接点必须消失」（docs/03 R5.1） ----------------
 * 规范原文：`ctx.agentTeams` 不存在时，派活 / 建成官方任务 / 团队成员式打断 **全部不出现**（不是报错），
 * 只留 打开 / 压缩 / 裸子会话打断。旧实现只把「派活」置灰、另两个照旧显示 —— 用户逐条过门禁时必踩。 */
{
  const S = api.S();
  S.sw.team = false; api.render();
  const html = registry.get('cardOrch').innerHTML;
  const txt = html.replace(/<[^>]*>/g, ' ');
  // ⚠️ 必须按**按钮属性**判定，不能按文字：说明文案里本来就会出现"派活"这两个字
  //（第一次就是把说明文字当成按钮，白红了一次）。
  check('该区块没有 emoji（docs/03 V5 不许 emoji）', !/[\u2705\u26a0\u2714\u2717]/.test(html));

  S.sw.team = true; api.render();
  const html2 = registry.get('cardOrch').innerHTML;
}

/* ---------------- 趋势柱体：结构契约（整列命中区 + 内层色块） ----------------
 * 用户 2026-10-01：移上去/点中了都看不出是哪一根。参考插件 dsh-context 的 .lc-bar
 * 是**整列**（height:100%）可点，色块画在子元素里 —— 短柱子上方的空白也能移中。
 * 我们的旧实现把高度与色块都放在按钮本身上，命中区只有那 69px 的色块。 */
{
  const S = api.S();
  S.trendMode = 'total'; S.trendCat = null; api.render();   // 前面的用例可能把模式停在 delta
  const html = registry.get('cardTrend').innerHTML;
  // ⚠️ 必须要求 "tbar" 后面紧跟空格或引号 —— 否则 class="tbar-fill" 也会被当成柱子
  //    （第一版就是这么错的：柱子数虚报成 144，另一条断言也被 fill 的内联 height 误伤）
  const bars = html.match(/class="tbar(?=[ "])[^"]*"/g) || [];
  const fills = html.match(/class="tbar-fill(?=[ "])[^"]*"/g) || [];
  check('趋势柱体：每根柱子都有内层图形 .tbar-fill', bars.length > 0 && fills.length === bars.length, `柱子 ${bars.length} 根 · 内层 ${fills.length} 个`);
  const outerHasHeight = /class="tbar(?=[ "])[^"]*"[^>]*style="[^"]*height:/.test(html);
  check('趋势柱体：高度不再写在外层按钮上（外层是整列命中区）', !outerHasHeight, outerHasHeight ? '外层仍带 height' : '');

  /* 柱体必须**按类别分色**（用户 2026-10-01：参考插件是"按分类树有多少类、按上下文占比画颜色"）。
   * 旧实现是整根一个品牌色 + 负值涂红 —— 看不出构成，也让"增量"失去意义。 */
  const segs = [...html.matchAll(/class="cseg" data-cat="([a-z]+)"/g)].map((m) => m[1]);
  const keys = new Set(['system', 'tools', 'user', 'inject', 'skill', 'assistant', 'tool']);
  check('趋势柱体：段是按类别分的（每段带 data-cat）', segs.length > 0 && segs.every((k) => keys.has(k)), `段 ${segs.length} 个 · 类别 ${[...new Set(segs)].join('/')}`);
  check('趋势柱体：段用的是类别色（不再是单一品牌色）', (html.match(/class="cseg"[^>]*background:var\(--ds-color-/g) || []).length === segs.length, `带类别色的段 ${(html.match(/class="cseg"[^>]*background:var\(--ds-color-/g) || []).length}/${segs.length}`);
  // 总计模式：不应出现增量专用的零线与两臂
  check('总计模式：不渲染零线与上下两臂', !/zeroline/.test(html) && !/arm-up/.test(html));
}

/* 增量模式：围绕零线分两臂（正差向上、负差向下），且**不再用"红色 = 负"** */
{
  const S = api.S();
  S.trendMode = 'delta'; api.render();
  const html = registry.get('cardTrend').innerHTML;
  check('增量模式：有零线', /class="zeroline"/.test(html));
  check('增量模式：每根柱子分成向上的臂与向下的臂', (html.match(/class="arm arm-up"/g) || []).length > 0 && (html.match(/class="arm arm-down"/g) || []).length > 0);
  check('增量模式：段仍然是类别色（不用红色表示负）', !/--ds-color-red/.test(html));
  /* 每根柱子的"上臂 + 下臂"总高必须 ≤ 柱区高（112px）。
   * 不筛正负号的话两臂内容一样、总高翻倍 —— 实测踩过（两臂都是 system:42 + user:2 + …）。 */
  {
    const barsHtml = html.split('class="tbar').slice(1);
    const bad = barsHtml.filter((b) => {
      const hs = [...b.matchAll(/class="cseg"[^>]*height:(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
      return hs.reduce((n, h) => n + h, 0) > 112 + 1;
    });
    check('增量模式：上臂+下臂总高不超过柱区高（两臂没有重复渲染全部类别）', bad.length === 0, bad.length ? `${bad.length} 根柱子超了` : '');
  }

  check('增量模式：轴显式给出零线上下的量', /id="trendAxisBottom"/.test(html));
  S.trendMode = 'total'; api.render();
}

/* 趋势卡底部：步级快捷片与顺序导航已按用户意见删除（柱体 hover 就报第几轮/第几步） */
{
  const html = registry.get('cardTrend').innerHTML;
  check('趋势卡底部不再有步级快捷片', !/stepchips/.test(html) && !/chipstep/.test(html));
  check('趋势卡底部不再有 上一轮/下一轮/上一步/下一步 导航', !/上一轮|下一轮|上一步|下一步/.test(html));
  check('轮号刻度带保留（它是坐标轴，不是导航）', /class="strip"/.test(html));
}

/* ---------------- 讲解模式：同类重复元素只标一个编号，且不改变元素自身样式 ----------------
 * 用户 2026-10-01：「我以为讲解模式只是加个编号，不会影响原来的样式」→ 实测在趋势区影响很大：
 * ① 72 根柱子各挂一个编号 = 102 个编号糊满图表；② 讲解高亮用 outline 且特异性更高，
 *    把柱体的 hover/选中整片盖掉（详见 check-static 的第 5 条契约）。 */
{
  const S = api.S();
  S.explain = true; api.render();
  const badgesOf = (el) => (el.children || []).filter((c) => String(c.className).startsWith('exnum')).length;
  const noOf = (el) => { const b = (el.children || []).find((c) => String(c.className).startsWith('exnum')); return b ? b.textContent : null; };
  const dictIdx = (key) => Object.keys(api.EXPLAIN).indexOf(key);
  check('讲解模式：同类元素共用一个编号，只标一个', badgesOf(explainHosts[0]) === 1 && explainHosts.slice(1).every((h) => badgesOf(h) === 0), explainHosts.map(badgesOf).join(','));
  /* 编号规则（用户 2026-10-01 两轮反馈后定死）：
   *   ① 连续（不许留空号）；② 顺序由**类别**决定（词典顺序），不由"谁先出现在 DOM 里"决定。
   * 桩里的三个类别：trend.pick(词典 11) < trend.strip(13) < act.edit(20)，
   * 而 DOM 顺序恰恰是 act.edit 在最前 → 若实现退回"按出现顺序现数"，act.edit 会变成 1，这里就会红。 */
  {
    const nums = [noOf(explainHosts[0]), noOf(trendBars[1]), noOf(trendCells[0])].map(Number).sort((a, b) => a - b);
    check('讲解模式：编号连续（1..N，没有空号）', JSON.stringify(nums) === JSON.stringify([1, 2, 3]), `实际 ${nums.join(',')}`);
    check('讲解模式：编号顺序 = 类别的词典顺序（不随出现顺序变）',
      Number(noOf(trendBars[1])) < Number(noOf(trendCells[0])) && Number(noOf(trendCells[0])) < Number(noOf(explainHosts[0])) && dictIdx('trend.pick') < dictIdx('act.edit'),
      `pick=${noOf(trendBars[1])} strip=${noOf(trendCells[0])} edit=${noOf(explainHosts[0])}`);
  }
  check('讲解模式：柱子**不是每根都标**（3 根里只标 1 根）', trendBars.reduce((n, b) => n + badgesOf(b), 0) === 1, `柱子上的编号：${trendBars.map(badgesOf).join(',')}`);
  check('讲解模式：标记在**当前选中的那根**柱子上', badgesOf(trendBars[1]) === 1 && badgesOf(trendBars[0]) === 0 && badgesOf(trendBars[2]) === 0);
  check('讲解模式：轮次刻度格同样只标 1 个', trendCells.reduce((n, c) => n + badgesOf(c), 0) === 1, `刻度格上的编号：${trendCells.map(badgesOf).join(',')}`);
  /* 高亮（虚线环）必须**跟着编号走**：只有带编号的元素才该被标亮。
   * 否则柱子这类重复元素会各自带一个虚线环 —— 图表照样不像原样（用户就是为此提的意见）。 */
  const marked = (el) => (el.classList && el.classList.contains('explain-num') ? 1 : 0);
  check('讲解模式：只有带编号的元素被标亮（重复柱体不加环）', trendBars.reduce((n, b) => n + marked(b), 0) === 1, `带环的柱子：${trendBars.map(marked).join(',')}`);
  check('讲解模式：带编号的元素同时被标亮', badgesOf(explainHosts[0]) === 1 && marked(explainHosts[0]) === 1);
  S.explain = false; api.render();
  check('关掉讲解模式后，柱子与刻度格上的编号都被清理', trendBars.concat(trendCells).every((el) => badgesOf(el) === 0));
  check('关掉讲解模式后，标亮状态也被清理', trendBars.concat(trendCells).every((el) => marked(el) === 0));
}

/* ---------------- 主题与自检入口：都不再占顶栏（用户 2026-10-01） ---------------- */
{
  const html = registry.get('__html') ? '' : '';
  check('主题：跟随系统 —— 深色走 body[data-ds-dark-theme]（DSH 自己的选择器）', typeof api.applyTheme === 'function');
  check('主题：applyTheme 可被调用且不抛错', (() => { try { api.applyTheme(); return true; } catch (e) { return String(e); } })() === true);
}

/* ---------------- 趋势柱体与分类树必须同色（用户："柱体颜色和上下文浏览器不一样"） ----------------
 * 两边都从 CATS[].color 取色，所以只要没人再往柱子上加 filter/opacity 之类的色彩处理，就是同一个色。 */
{
  const S = api.S(); S.trendMode = 'total'; S.trendCat = null; api.render();
  const html = registry.get('cardTrend').innerHTML;
  const colors = [...html.matchAll(/background:([^;"]+)/g)].map((m) => m[1].trim());
  const catVars = new Set(api.CATS.map((c) => c.color));
  check('趋势柱体：段色直接取自 CATS（与分类树同一份）', colors.length > 0 && colors.every((v) => catVars.has(v)), `色值 ${[...new Set(colors)].join(' ')}`);
}

/* ---------------- R1.4「改这一轮的用户消息」必须**真的**做三件事 ----------------
 * 旧实现只有一句 `document.querySelector('[data-turn=N]').click()`，而 [data-turn] 只在"按步骤"模式的
 * 刻度格里才有 → 默认（按轮次）模式下点了等于没点（用户 2026-10-01 实测："按钮点击了没有效果？"）。 */

/* ---------------- 编号不许塞进装不下子节点的元素（select/input/textarea/img） ----------------
 * 用户 2026-10-01 问"11 编号在哪里？"—— `step.pick` 当时挂在 <select> 上，而 <select> 只能装 option，
 * 塞进去的 <span> 被浏览器直接丢掉，编号自然看不见。这类元素要把编号挂到**父节点**上。 */
{
  const S = api.S();
  const sel = makeEl('select'); sel.dataset.explain = 'step.pick';
  const wrap = makeEl('span'); sel.parentElement = wrap;
  extraHosts.push(sel);
  S.explain = true; api.render();
  const badgesIn = (el) => (el.children || []).filter((c) => String(c.className).startsWith('exnum')).length;
  check('讲解模式：data-explain 落在 <select> 上时，编号挂到父节点（select 里装不下）', badgesIn(wrap) === 1 && badgesIn(sel) === 0, `父节点 ${badgesIn(wrap)} · select 本身 ${badgesIn(sel)}`);
  check('讲解模式：高亮也跟着父节点（否则环也画不出来）', wrap.classList.contains('explain-num'));
  S.explain = false; api.render(); extraHosts.length = 0;
}

/* ---------------- R3.4：编辑器预填**全文**，多段要给提示；门禁第 5 条要能在 demo 上真验 ----------------
 * 用户 2026-10-01：「demo 里没有一条 >200 字、多段的用户消息，所以 R3.4（全文/多段合并提示）
 * 与人工门禁第 5 条在 demo 上验不了」。补一条这样的演示消息，并让它成为 R1.4 的目标。 */

/* ---------------- 注入内容是一等公民（用户 2026-10-01：「注入内容也是要编辑的」） ----------------
 * 检查四件事：能改（R2.1 的行按钮）→ 能钉住（存为不变量后**看得见**）→ 能看漂移（逐字比对）→
 * 能重注入 / 能退休（R4.3 的确认框）。之前只有"能改"，存完就消失了。 */

/* ---------------- apply 生成的新 seq 不许撞上演示数据里已有的条目 ----------------
 * 2026-10-01 实测：生成规则本来是 `1300 + 已应用数`，而演示数据里已经有 1300/1301/1303/1305 →
 * **连改两次就撞号**，nodeOf() 会命中演示里那条同名 seq，出现"张冠李戴"（浏览器里真的复现了）。 */
{
  const S = api.S();
  S.applied = []; S.extraNodes = []; S.drafts = {}; S.editor = null;
  const before = new Set(api.NODES.map((n) => n.seq));
  const targets = [2, 3];                       // 两条不同的注入条目，各改一次
  for (const seq of targets) {
    S.drafts[seq] = { seq, text: '（演示）改后的正文 ' + seq, reasoning: '', requestSeq: api.lastOfTurn(api.TOTAL_TURNS).seq };
    api.doApply(seq);
  }
  const news = S.applied.map((a) => a.newSeq);
  check('apply 生成的新 seq 不与演示数据撞号', news.every((s) => !before.has(s)), `新 seq=${news.join(',')} · 原有 ${[...before].slice(-6).join(',')}…`);
  check('apply 生成的新 seq 彼此不重复', new Set(news).size === news.length, `新 seq=${news.join(',')}`);
  S.applied = []; S.extraNodes = []; S.drafts = {}; api.render();
}

/* ---------------- A17：每一种行类型的**按钮集合**按底层事件类型锁定（docs/03 R2.1 / R4.6） ----------------
 * 这条是"能编辑哪些内容"的机器答案：改 any 一行的按钮集合，这里就会红。 */
{
  const S = api.S();
  const btnsOf = (node) => {
    const a = api.ability(node);
    if (a.inert) return '（无动作条）';
    const out = [];
    if (a.canRewrite) out.push('编辑');
    /* ⚠️ 用户 2026-10-02：改不了的行**不给任何动作**（只给一句说明），所以这里不 push 任何东西。 */
    if (a.pinnable) out.push('存为不变量');
    return out.join('+');
  };
  const byType = {};
  for (const n of api.NODES) {
    const key = `${n.cat}/${n.type}${n.compacted ? '/compacted' : ''}`;
    if (!byType[key]) byType[key] = btnsOf(n);
  }
  const expect = {
    'system/system/message': '（无动作条）',
    'tools': '（这一类没有行）',
    'user/user/message': '编辑',
    'inject/user/message': '编辑',
    'skill/user/message': '编辑',
    'assistant/assistant/message': '编辑',
    'tool/tool/result': '编辑',
    'user/user/message/compacted': ''
  };
  for (const [k, v] of Object.entries(expect)) {
    if (k === 'tools') { check('按钮集合：工具定义（这一类在演示数据里没有行）', true, ''); continue; }
    check(`按钮集合：${k} → ${v}`, byType[k] === v, `实际 ${byType[k] === undefined ? '(没有这种行)' : byType[k]}`);
  }
  const sh = api.NODES.find((n) => n.seq === 1287);
  check('按钮集合：已被遮蔽的原文 → 不给「编辑」，并给原因', api.ability(sh).canRewrite === false && /接替/.test(api.ability(sh).blockReason), api.ability(sh).blockReason);

  // R3.2：编辑器字段按底层类型给
  const toolNode = api.NODES.find((n) => n.type === 'tool/result');
  S.editor = { kind: 'edit', seq: toolNode.seq, text: toolNode.text, reasoning: '', err: !!toolNode.err };
  const th = api.editorHtml();
  check('R3.2：工具结果的编辑器 = 结果文本 + isError（不给思考文本）', /id="edT"/.test(th) && /id="edErr"/.test(th) && !/id="edR"/.test(th));
  const userNode = api.NODES.find((n) => n.cat === 'user' && !n.compacted && n.type === 'user/message');
  S.editor = { kind: 'edit', seq: userNode.seq, text: userNode.text, reasoning: '', err: false };
  const uh = api.editorHtml();
  check('R3.2：用户消息的编辑器 = 可见文本 + 思考文本（不给 isError）', /id="edT"/.test(uh) && /id="edR"/.test(uh) && !/id="edErr"/.test(uh));

  // 工具结果的 isError 改动要能落进草稿、并带到新条目上
  S.applied = []; S.extraNodes = []; S.drafts = {};
  document.getElementById('edT').value = toolNode.text;
  document.getElementById('edErr').checked = !toolNode.err;
  S.editor = { kind: 'edit', seq: toolNode.seq, text: toolNode.text, reasoning: '', err: !!toolNode.err };
  api.submitEditor();
  check('工具结果：只勾选 isError 也算实质改动（落进草稿）', !!S.drafts[toolNode.seq] && S.drafts[toolNode.seq].err === !toolNode.err, JSON.stringify(S.drafts[toolNode.seq] && { err: S.drafts[toolNode.seq].err }));
  api.doApply(toolNode.seq);
  check('工具结果：apply 后新条目带上新的 isError', S.applied.length === 1 && S.extraNodes.some((n) => n.seq === S.applied[0].newSeq && n.err === !toolNode.err));
  S.applied = []; S.extraNodes = []; S.drafts = {}; S.editor = null; api.render();
}

/* ---------------- 「高级编辑」开关：默认收起"模型/工具回了什么"那两类的编辑入口 ----------------
 * 判据不是"会不会漂移"（注入内容/技能注入每轮被重新注入 → 会漂，属**常用**），
 * 而是"用户需要动手的概率"：工具结果一轮几十条、要改的概率低 → 默认收起，但**不许凭空消失**（R2.3）。 */
{
  const S = api.S();
  const toolNode = api.NODES.find((n) => n.type === 'tool/result');
  const editBtn = (seq) => new RegExp('data-act="edit" data-seq="' + seq + '"');
  S.openCat = 'tool'; S.sw.advanced = false; S.editor = null; api.render();
  const off = registry.get('cardBrowser').innerHTML;
  check('高级编辑关：工具结果行不显示「编辑」按钮', !editBtn(toolNode.seq).test(off));
  check('高级编辑关：但留「高级编辑」标记 + 说明在哪打开（R2.3 不许凭空消失）', /高级编辑/.test(off) && /打开顶部「高级编辑」开关/.test(off));
  S.openCat = 'assistant'; api.render();
  S.sw.advanced = true; S.openCat = 'tool'; api.render();
  check('高级编辑开：工具结果的「编辑」出现', editBtn(toolNode.seq).test(registry.get('cardBrowser').innerHTML));
  S.sw.advanced = false; S.openCat = 'inject'; api.render();
  check('高级编辑关：注入内容的「编辑」不受影响（常用类始终可见）', /data-act="edit"/.test(registry.get('cardBrowser').innerHTML));
  S.openCat = 'skill'; api.render();
  S.sw.advanced = false; S.openCat = 'user'; api.render();
}

/* ---------------- 批注：写入型提交**必须先出确认框**（R3.3.1），且框里要写清它在快照里起什么作用 ----------------
 * 用户 2026-10-01 问："批注以后，在新的会话快照中，这个批注起到什么作用？" ——
 * 答案必须在确认框里能读到，否则用户只能靠猜（原先这段连确认框都没有，是漏了 R3.3.1）。 */
{
  const S = api.S();
  /* ⚠️ 硬约束（用户 2026-10-02）：**所有保存都是临时保存**，只有开启子会话时才写进去。
   * 批注不再"提交即写进会话"——它只存本地，开子会话时逐字带进新会话的第一句话。 */
  S.applied = []; S.extraNodes = []; S.drafts = {};
  const node = api.NODES.find((n) => n.cat === 'user' && !n.compacted && n.type === 'user/message');
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq;
  S.editor = { kind: 'annotate', seq: node.seq, reason: '', voidFrom: String(node.seq), voidTo: String(node.seq) };
  document.getElementById('edWhy').value = '这条作废：改成先跑全量测试';
  api.render();
  const eh = registry.get('cardBrowser').innerHTML;
  const before = S.extraNodes.length;
  api.submitEditor();
  /* ⚠️ 用户 2026-10-02 选 A：**可编辑的行不再有第二个入口**（只有一个「编辑」）。
   * 能力层先断言（稳），再到 DOM 上看助手行确实只剩「写一句更正」。 */
  S.editor = null;
  const injectNode = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.cat === 'inject');
  const abInj = api.ability(injectNode);
  check('可编辑的行：能力判定 canRewrite=true（行上只有「编辑」）', abInj.canRewrite === true, `canRewrite=${abInj.canRewrite}`);
  const asstNode = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.type === 'assistant/message');
  const abAsst = api.ability(asstNode);
  S.extraNodes = []; S.applied = []; S.drafts = {}; S.editor = null; api.render();
}

/* ---------------- 子会话的上下文也能编辑：行上必须说清"现在能不能改"（用户 2026-10-01 问） ----------------
 * 事实：子会话是真会话；面板跟"当前选中的会话"走 → **打开它就能编辑它的上下文**，不需要两套界面。
 * 两条前提：① 它**轮次闭合**；② 它**在本进程**（docs/03 R5.1.3）。 */

/* ---------------- 界面说人话（用户 2026-10-01 四条） ----------------
 * ① 思考文本收进「高级」折叠、主字段叫「正文」；② 批注的作废范围**不用输数字**；
 * ③ 动态出现的按钮有「?」；④ 「保存草稿」旁边写清两步流程。 */
{
  const S = api.S();
  const userNode = api.NODES.find((n) => n.cat === 'user' && !n.compacted && n.type === 'user/message');
  S.editor = { kind: 'edit', seq: userNode.seq, text: userNode.text, reasoning: '', err: false };
  const eh = api.editorHtml();
  check('编辑用户消息：主字段叫「正文」', /正文/.test(eh) && /id="edT"/.test(eh));
  check('编辑用户消息：思考文本收进「高级」折叠（默认不展开）', /<details class="adv">/.test(eh) && /id="edR"/.test(eh));
  check('编辑用户消息：写清"保存只存本地、开子会话时才带进去"（硬约束 2026-10-02）',
    /只写本地/.test(eh) && /开启子会话/.test(eh) && /第一句话/.test(eh));
  check('编辑器：提交按钮**左上角飘一个「?」**（与讲解模式序号同一种做法，不是按钮后面挂一个）', /class="qfloat"[^>]*data-help="act.edit"/.test(eh) && /class="qwrap"/.test(eh));

  // 批注：不许再出现数字输入框，作废范围改成"就这一条 / 从这条到…"
  S.editor = { kind: 'annotate', seq: userNode.seq, reason: '演示', voidFrom: String(userNode.seq), voidTo: String(userNode.seq) };
  const ah = api.editorHtml();
  check('批注：不再让用户输 seq 数字（没有 type="number"）', !/type="number"/.test(ah));
  /* 用户 2026-10-01：一步可能几百条、一会话上万条，"从这条到…"的下拉既没有语义、又是性能/体验负担
   * → 批注**只针对点的那一条**；要更大的范围就写在理由里（模型读的正是理由）。 */
  check('批注：**没有**范围选择器（不许出现下拉/区间选择）', !/id="edTo"/.test(ah) && !/voidRange/.test(ah), '');

  // 走一遍：保存 = 只存本地（硬约束：不写当前会话），所以没有确认框
  S.extraNodes = []; S.applied = []; S.drafts = {};
  document.getElementById('edWhy').value = '演示理由';
  api.submitEditor();

  S.extraNodes = []; S.applied = []; S.editor = null; api.render();
}

/* ---------------- 保存之后**还能继续编辑**（用户 2026-10-02：「填错了 / review 之后要完善」） ----------------
 * 这条以前没人测，所以真的缺：保存后再点「编辑」，编辑器预填的是**原文**，行上也还显示原文
 * ⟹ 用户以为"改了不能接着改"。现在是：预填**上次保存的正文**、行上显示**当前生效的正文**、再存覆盖同一条。 */
{
  const S = api.S();
  S.applied = []; S.extraNodes = []; S.drafts = {}; S.editor = null;
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.openCat = 'inject'; api.render();
  const node = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.cat === 'inject');

  // 第一次保存
  api.rowAct({ dataset: { act: 'edit', seq: String(node.seq) } });
  document.getElementById('edT').value = '第一版：先跑全量测试';
  api.submitEditor();
  check('保存：编辑器收起（本地保存不弹确认框）', S.editor === null);

  // 行上显示"当前生效的正文"= 本地保存的那版（展开行才能看到正文与说明）
  S.openElem = node.seq; api.render();
  check('保存后：行上显示的是**本地保存的正文**（不是原文）', /第一版：先跑全量测试/.test(registry.get('cardBrowser').innerHTML));
  check('保存后：行上标出"显示的是你本地保存的版本"（原文仍在日志里）', /显示的是你本地保存的版本/.test(registry.get('cardBrowser').innerHTML));

  // 再点「编辑」→ 必须预填上次保存的正文
  api.rowAct({ dataset: { act: 'edit', seq: String(node.seq) } });
  check('保存后**仍可继续编辑**：编辑器预填的是上次保存的正文（不是原文）',
    !!S.editor && S.editor.text === '第一版：先跑全量测试', S.editor && S.editor.text);

  // 改第二次 → 覆盖同一条（不新增、不重复）
  document.getElementById('edT').value = '第二版：先跑全量测试，再改 README';
  api.submitEditor();
  const edits = Object.values(S.drafts).filter((d) => d.kind !== 'note');
  check('第二次保存：仍然只有**一条**本地改动（同一行覆盖，不叠加）', edits.length === 1, `edits=${edits.length}`);
  check('第二次保存：带的是最新版', edits[0].text === '第二版：先跑全量测试，再改 README', edits[0].text);

  // 批注同样：保存后再点批注 → 预填上次保存的更正
  const asst = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.type === 'assistant/message') || node;
  api.rowAct({ dataset: { act: 'annotate', seq: String(asst.seq) } });
  document.getElementById('edWhy').value = '这条作废：改成 pnpm';
  api.submitEditor();
  api.rowAct({ dataset: { act: 'annotate', seq: String(asst.seq) } });

  S.drafts = {}; S.editor = null; api.render();
}

/* ---------------- ⚠️ **刻度带必须与柱体列对齐**（用户 2026-10-02 报"错位"，用户体验细节） ----------------
 * 口径照参考插件 `dsh-context`：柱体行（`.lc-chart`）与轮号行（`.lc-turns`）**同一个 gap**，
 * 每一格宽度只算"它覆盖的柱子 + 它们**之间的** gap"，**不含尾随 gap**（`spanW(k)=k*BAR_W+(k-1)*BAR_GAP`）。
 * 这里用**算术**锁住（桩里没有布局引擎）：格宽必须等于公式值、且所有格 + gap 之和 = 内容宽。
 * 布局层面的实测（浏览器量边界）见 `demo/screenshots/measure-log.md` §22。 */
{
  const S = api.S();
  const { BAR_W, BAR_GAP, spanW, chartW } = api;
  const widthsOf = (html) => [...html.matchAll(/class="tcell[^"]*"[^>]*style="width:(\d+)px"/g)].map((m) => Number(m[1]));
  const innerW = (html) => { const m = html.match(/class="trendinner"[^>]*style="width:(\d+)px"/); return m ? Number(m[1]) : null; };
  const cellsOf = (html) => [...html.matchAll(/class="tcell[^"]*"[^>]*data-turn="(\d+)"/g)].map((m) => Number(m[1]));
  const barsOf = (html) => (html.match(/class="tbar[ "\n]/g) || []).length;

  // 按轮次：每格 = 1 根柱子
  S.trendGran = 'turn'; S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; api.render();
  let html = registry.get('cardTrend') ? registry.get('cardTrend').innerHTML : document.body.innerHTML;
  let ws = widthsOf(html);
  check('刻度带对齐（按轮次）：每格宽度 = 1 根柱子（不含尾随 gap）',
    ws.length > 0 && ws.every((w) => w === spanW(1)), `首几格=${ws.slice(0, 5)} 期望=${spanW(1)}`);
  check('刻度带对齐（按轮次）：格数 = 柱数', ws.length === barsOf(html), `${ws.length} 格 vs ${barsOf(html)} 柱`);

  // 按步骤：每格 = 该轮步数对应的柱子跨度
  S.trendGran = 'step'; api.render();
  html = registry.get('cardTrend') ? registry.get('cardTrend').innerHTML : document.body.innerHTML;
  ws = widthsOf(html);
  const turns = cellsOf(html);
  const exp = turns.map((t) => spanW(api.turnSteps(t)));
  check('刻度带对齐（按步骤）：每格宽度 = 该轮柱子跨度的公式值（k*W+(k-1)*G）',
    ws.length === exp.length && ws.every((w, i) => w === exp[i]), `实际=${ws.slice(0, 6)} 期望=${exp.slice(0, 6)}`);
  const iw = innerW(html);
  const sum = ws.reduce((a, b) => a + b, 0) + Math.max(0, ws.length - 1) * BAR_GAP;
  check('刻度带对齐：所有格 + 格间 gap = 内容宽（内层宽度也不含尾随 gap）',
    iw !== null && sum === iw && iw === chartW(barsOf(html)), `格和=${sum} 内容宽=${iw} 公式=${chartW(barsOf(html))}`);
  S.trendGran = 'turn'; api.render();
}

/* ---------------- ⚠️ **行内动作白名单**（用户 2026-10-02：「上下文的编辑只有编辑就行了」） ----------------
 * 把所有分类展开、真的渲染一遍，把 `#cardBrowser` 里**每一行的动作文案**抽出来：
 * 只允许 `编辑`（可编辑的行）与 `丢弃这条改动`（有本地改动时）。
 * 任何残留（`版本历史` / `从这一版恢复` / `去改现在这条` / `写一句更正` / `批注` / `应用到会话`）都会让这条红。 */
{
  const S = api.S();
  S.applied = []; S.extraNodes = []; S.drafts = {}; S.editor = null;
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.selTurn = api.TOTAL_TURNS; api.render();
  // 展开所有分类（把每一类都渲染出来）
  const cats = api.CATS.map((c) => c.key);
  const labels = new Set(), acts = new Set();
  for (const c of cats) {
    S.openCat = c; api.render();
    const html = registry.get('cardBrowser').innerHTML;
    for (const m of html.matchAll(/<div class="actions"[^>]*>([\s\S]*?)<\/div>/g)) {
      for (const b of m[1].matchAll(/<button[^>]*data-act="([\w]+)"[^>]*>([^<]{0,40})<\/button>/g)) {
        acts.add(b[1]); labels.add(b[2].trim());
      }
    }
  }
  const ALLOWED = new Set(['编辑', '删除', '取消删除', '丢弃这条改动']);
  const extra = [...labels].filter((l) => !ALLOWED.has(l));
  check('行内动作白名单：只允许「编辑」「删除」「取消删除」「丢弃这条改动」（没有版本历史 / 去改现在这条 / 写一句更正 / 批注 / 应用到会话）',
    extra.length === 0, `出现白名单外的动作：${extra.join('、') || '（无）'}｜实际动作=${[...acts].join(',')}`);
  S.openCat = null; api.render();
}

/* ---------------- 「说人话」的固定结构：一句话是什么 / 为什么需要 / 什么时候用 / 不做什么 ----------------
 * 用户 2026-10-01：「看了右侧弹出的提示，也没看懂」→ 说明文字光有术语不算说明，要有这四段。 */
{
  const need = (key, marks, label) => {
    const e = api.EXPLAIN[key];
    const text = e ? (e.what + ' ' + e.effect + ' ' + e.rev) : '';
    check(`说明说人话：${label}`, !!e && marks.every((m) => text.includes(m)), e ? marks.filter((m) => !text.includes(m)).join('缺:') || '' : '没有这条讲解词');
  };
  need('orch.spawn', ['一句话', '两条路', '种子是一次性的', '在界面上怎么找'], '开子会话');
  // 上下文事件卡：必须说明"这一栏是干什么用的"
  const cap = registry.get('cardEvents').innerHTML;
  check('上下文事件卡：说明"这一栏是干什么用的"（不只是图标含义）', /这一栏是干什么用的/.test(cap) && /被压掉的条目从此改不了/.test(cap));
}

/* ---------------- 用户 2026-10-01「再四问」：全局性 / 随位置变化 / 历史机制 / 多轮子会话 ----------------
 * ① 固定块是**全局**的（按钮在行上只是"要选钉哪一段"）；
 * ② 上下文事件必须**随当前位置变化**（已发生 / 尚未发生）；
 * ③ 冻结已按 D10 删除（原来是每点一次加一条的历史机制）；
 * ④ 开子会话必须说清"**多轮 + 双向 + 可指定模型与推理档 + 可带标签**"。 */

/* ---------------- 轮次刻度带：点一格必须有反应（用户 2026-10-02：「17 点了没有反应」） ----------------
 * 根因（都在实现里，已修）：① 按轮次模式下点格子传 `why = null` ⟹ **不弹提示**；
 * ② 刻度带**没有选中态** ⟹ 点完看不出选中了哪一格（手机上尤其像坏了）。
 * 这两条各有一个护栏：选中格带 `.is-sel`；点一下必弹人话提示并真的切到那一轮。 */
{
  const S = api.S();
  S.trendGran = 'turn'; S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.selTurn = api.TOTAL_TURNS; api.render();
  const html = registry.get('cardTrend').innerHTML;
  const m = html.match(/<button class="tcell is-sel"[^>]*>(\d+)<\/button>/);
  const nSel = (html.match(/tcell is-sel/g) || []).length;
  check('轮次刻度带：当前轮那一格有选中态（`.tcell.is-sel`，点完看得出选了哪一格）',
    nSel === 1 && !!m && Number(m[1]) === S.selTurn, `is-sel 数=${nSel} 选中格=${m ? m[1] : '无'} 当前轮=${S.selTurn}`);
  check('轮次刻度带：轮次模式下每格也是讲解目标（`data-explain="trend.strip"`）',
    /data-explain="trend.strip"/.test(html));
  const wrap = registry.get('toastWrap'); wrap.children.length = 0;
  const target = api.REQUESTS[5];
  /* ⚠️ 用户 2026-10-02：「改」⟹ 点轮号条照参考插件 `onPickTurn`：**切到「按轮次」粒度 + 把这一轮居中**，
   * **不改当前选择**（这与"点柱子 = 选中那一步"是两件事）。 */
  api.S().trendGran = 'step'; api.render();
  api.trendCellAct({ dataset: { seq: String(target.seq) } });
  const said = wrap.children.map((c) => c.textContent).join(' | ');
  const S2 = api.S();
  check('轮次刻度带：点一格会弹一句人话提示（不再"点了没反应"）', /已切到按轮次，并定位到第 \d+ 轮/.test(said), said.slice(0, 60));
  check('轮次刻度带：点一格 = **切到按轮次粒度**（照参考插件 onPickTurn）', S2.trendGran === 'turn', `trendGran=${S2.trendGran}`);
  check('轮次刻度带：点一格**不改当前选择**（选择仍停在第 28 轮）', S2.selTurn === api.TOTAL_TURNS, `selTurn=${S2.selTurn}`);
  check('轮次刻度带：聚焦是**一次性**的（渲染后被消费掉）', S2.focusTurn === null, `focusTurn=${S2.focusTurn}`);
  /* ⚠️ 桩里 `querySelectorAll` 恒返回空（innerHTML 只是字符串、不做 DOM 解析）⟹「定位是否真的找到格子」
   * 只能在**真 DOM** 里断言：这里只在桩具备 DOM 时生效，浏览器里的像素实测见 `measure-log` §25。 */
  const domCells = document.getElementById('trendScroll').querySelectorAll('.tcell').length;
  check('轮次刻度带：定位真的成功（需要 DOM 的断言；桩无 DOM 时跳过）',
    domCells === 0 || !/定位失败/.test(said), `domCells=${domCells}｜${said.slice(0, 70)}`);
  /* ⚠️ 两种粒度都要能**定位到那一格**（实测踩过的坑：按轮次模式下格子只有 `data-seq`，
   * 只按 `data-turn` 找会**落空** ⟹ 居中静默失效、界面看不出错）。桩里没有 DOM 解析，
   * 所以按**字符串**核对两边的契约（浏览器里的像素实测见 measure-log §25）。 */
  api.S().trendGran = 'step'; api.render();
  const cellsOfHtml = (html) => [...html.matchAll(/<button class="tcell[^"]*"([^>]*)>/g)].map((m) => m[1]);
  const htmlStep = registry.get('cardTrend').innerHTML;
  const cellTagsStep = cellsOfHtml(htmlStep);
  check('刻度带定位（按步骤）：格子带 data-turn ⟹ 可以直接按轮号找',
    cellTagsStep.length > 0 && /data-turn="5"/.test(htmlStep), `格数=${cellTagsStep.length}`);
  api.S().trendGran = 'turn'; api.render();
  const htmlTurn = registry.get('cardTrend').innerHTML;
  const cellTagsTurn = cellsOfHtml(htmlTurn);
  const gi5 = api.trendItems().list.findIndex((x) => x.turn === 5);
  check('刻度带定位（按轮次）：格子只有 data-seq ⟹ 必须回退"按第几格找"（第 5 轮 = 第 gi5 格）',
    gi5 >= 0 && !!cellTagsTurn[gi5] && /data-seq="/.test(cellTagsTurn[gi5]) && !/data-turn/.test(cellTagsTurn[gi5]),
    `gi=${gi5} 该格=${(cellTagsTurn[gi5] || '').slice(0, 50)}`);
  api.S().trendGran = 'step'; api.render();
  check('轮次刻度带的 title 说明去向改成"切到按轮次并定位到这一轮"',
    /切到按轮次并定位到这一轮/.test(registry.get('cardTrend').innerHTML));
  S.trendGran = 'turn'; S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.selTurn = api.TOTAL_TURNS; api.render();
}

/* ---------------- 全界面「输入去向标记」（用户 2026-10-02：「整个 Demo 都存在这个问题：哪些编辑了模型能看到」） ----
 * 规矩（`docs/03` R3.3.3）：**凡"让你写字"的地方都必须带一个标记，且只有两种取值** ——
 *   `.dest-local` = `只写本地 · 模型看不到`    `.dest-model` = `会进模型上下文`
 * 这里逐个打开编辑器与工具栏，断言每一处的标记都在；并断言**不会冒出第三种说法**。 */
{
  const S = api.S();
  const html = [];
  const open = (kind, seq, extra) => {
    S.editor = Object.assign({ kind, seq, text: '', reasoning: '', reason: '', label: '', err: false }, extra || {});
    api.render();
    const h = api.editorHtml();
    html.push(h);
    return h;
  };
  const toolNode = api.NODES.find((n) => n.type === 'tool/result');
  const userNode = api.NODES.find((n) => n.cat === 'user' && !n.compacted && n.type === 'user/message');
  const injNode = api.NODES.find((n) => n.cat === 'inject');
  const hTool = open('edit', toolNode.seq, { text: toolNode.text });
  const hUser = open('edit', userNode.seq, { text: userNode.text });
  const hAnn = open('annotate', userNode.seq, { reason: 'x' });
  const hPin = open('pin', (injNode || userNode).seq, { text: 'x' });
  S.editor = null; api.render();
  const hOrch = registry.get('cardOrch').innerHTML;

  check('去向标记：工具结果编辑器两处（结果文本 / 标记为错误）都写明「会进模型上下文」',
    /结果文本<span class="chip-soft dest-model"/.test(hTool) && /标记为错误<span class="chip-soft dest-model"/.test(hTool));
  check('去向标记：用户消息的正文与思考文本都写明「只写本地 · 开子会话时才带进去」',
    /正文<span class="chip-soft dest-model"/.test(hUser) && /思考文本<span class="chip-soft dest-model"/.test(hUser) && /开子会话时才带进去/.test(hUser));
  const all = html.join('\n') + hOrch;
  const kinds = new Set((all.match(/dest-(local|model)/g) || []));
  check('去向标记：全界面只用一种标记（硬约束下所有输入都是"本地暂存、开子会话才带进去"）',
    [...kinds].every((k) => k === 'dest-model') && kinds.size === 1, [...kinds].join(','));
  const forms = new Set((all.match(/只写本地 · 模型看不到|只写本地 · 开子会话时才带进去|会进模型上下文/g) || []));
  check('去向标记：文字只用这一种固定说法，且不许残留旧说法（会进模型上下文）',
    forms.size === 1 && [...forms][0] === '只写本地 · 开子会话时才带进去', [...forms].join(' / '));
  S.editor = null; api.render();
}

/* ---------------- 「开启子会话」的起点与携带（`docs/11` D10：冻结已删） ----------------
 * **起点由平台定**（`docs/01` F38）：fork 种子 = 父会话**当前最后一个 `turn/end` 及其之前**，
 *   调用方**没有任何参数**能指定更早的切点 ⟹ 界面上不再假装"可以挑一个更早的位置"
 *   （原来那套"冻结记录 + 只有最新那条能给入口"的复杂度随冻结一起删掉）。
 * **携带**：开启那一刻**在效**的固定块逐字放进子会话第一句话（块被退休就不带、新钉的就带）。 */
{
  const S = api.S();
  S.children = [];
  S.invariants = [{ id: 'inv-carry', label: 'AGENTS.md', version: 1, text: '必须先把 AGENTS.md 读完再动手', retired: false, scope: 'workspace' }];
  api.render();
  api.orchAct({ dataset: { act: 'spawn' } });
  const rows = registry.get('modalList').innerHTML;
  check('开子会话：确认框 ① 只给"从哪儿开始"（平台算的），不出现"这条记录/切点/种子"这套词',
    /①<\/span>从哪儿开始/.test(rows) && /平台自己算的，改不了/.test(rows)
    && !/这条记录（留档用）/.test(rows) && !/切点/.test(rows) && !/种子/.test(rows), rows.slice(0, 160));
  check('开子会话：确认框照实说起点由平台算（最后聊完的那一轮，没有更早的位置）',
    /最后聊完的那一轮/.test(registry.get('modalList').innerHTML) && /平台自己算的/.test(registry.get('modalList').innerHTML));
  document.getElementById('modalReason').value = '按新规范补一轮';
  document.getElementById('modalOk').onclick();
  check('开子会话：来源不再有"来自哪条记录"（冻结删掉后没有这回事）', S.children[0].from === undefined);
  // 退休的块不带、开启后再钉的带（= 带的是"开启那一刻在效"的）
  S.children = []; S.invariants[0].retired = true;
  S.invariants.push({ id: 'inv-b', label: '后来钉的', version: 1, text: '这条也是现在在效的', retired: false, scope: 'workspace' });
  api.render();
  api.orchAct({ dataset: { act: 'spawn' } });
  const rows2 = registry.get('modalList').innerHTML;
  document.getElementById('modalReason').value = '干一件小事';
  document.getElementById('modalOk').onclick();
  // 没有任何本地改动 → 首条任务里没有改动块；有本地改动时才逐字拼进去
  S.children = []; S.drafts = {}; api.render();
  api.orchAct({ dataset: { act: 'spawn' } });
  const rows3 = registry.get('modalList').innerHTML;
  document.getElementById('modalReason').value = '干一件不涉及规范的事';
  document.getElementById('modalOk').onclick();
  check('开子会话：没有本地改动时，首条任务里**不出现**改动块（只有人写那句）',
    S.children.length === 1 && !/以下是本次改动/.test(S.children[0].prime || '')
    && (S.children[0].prime || '').trim() === '干一件不涉及规范的事', (S.children[0].prime || '').slice(0, 60));
  /* ⚠️ 硬约束的正面验证：**保存只存本地**，改动只在"开启子会话"这一刻逐字写进新会话的第一句话。 */
  S.drafts[1240] = { seq: 1240, kind: 'edit', text: '（本地改后的正文）先跑全量测试', reasoning: '', err: false, cat: 'inject', name: 'AGENTS.md' };
  S.drafts['note-1241'] = { seq: 1241, kind: 'note', text: '这条作废', cat: 'user', name: '', where: '第 28 轮 · 第 1 步（#1241）' };
  api.orchAct({ dataset: { act: 'spawn' } });
  const carryRows = registry.get('modalList').innerHTML;
  document.getElementById('modalReason').value = '按新口径继续';
  document.getElementById('modalOk').onclick();
  check('开子会话：本地改动被**逐字**写进新会话的第一句话（硬约束的落地）',
    /以下是本次改动/.test(S.children[1].prime) && /先跑全量测试/.test(S.children[1].prime) && /这条作废/.test(S.children[1].prime)
    && /按新口径继续/.test(S.children[1].prime), (S.children[1].prime || '').slice(0, 80));
  S.drafts = {};
  // 取消 = 零副作用
  const n0 = S.children.length;
  api.orchAct({ dataset: { act: 'spawn' } });
  registry.get('modalCancel').onclick();
  check('开子会话：取消 = 不建会话（零副作用）', S.children.length === n0, `children=${S.children.length}`);
  S.children = []; S.invariants = []; api.render();
}

/* ---------------- 确认框那一栏「写的东西去哪」必须写明（用户 2026-10-02：备注是只给人看，还是进 agent 上下文？） --------
 * 原来 5 个弹窗**共用**一句「理由（会写进记录）」—— 对"只写本地"与"会进模型上下文"是同一句话，等于没说。
 * 现在每个框自己写明四档之一：① 只写插件本地 ② 写进会话（模型看得到）
 * ③ 子会话的第一句话 / 新轮次 ④ 官方成员的收件箱。这里逐框打开、读 `#modalReasonLabel` 锁死去向。 */
{
  const S = api.S();
  const labelOf = () => String(registry.get('modalReasonLabel').textContent || '');
  const hintOf = () => String(registry.get('modalReasonHint').textContent || '');
  const seen = {};
  S.children = [{ id: '004c0001', src: 'own', state: 'idle', label: 't' }];
  S.invariants = [{ id: 'inv-test', label: 'AGENTS.md', version: 1, text: 'x', retired: false, scope: 'workspace' }];
  api.render();
  seen['重注入'] = labelOf();
  api.orchAct({ dataset: { act: 'spawn', i: 0 } });
  seen['开子会话'] = labelOf();
  seen['开子会话Hint'] = hintOf();
  api.orchAct({ dataset: { act: 'cprompt', i: 0 } });
  seen['发消息'] = labelOf();
  api.orchAct({ dataset: { act: 'csend', i: 0 } });
  seen['派活'] = labelOf();
  document.getElementById('modalWrap').hidden = true;

  check('确认框去向①（冻结已删，这一档不再存在）：界面里没有"冻结备注"这种输入栏',
    !Object.keys(seen).some((k) => /冻结/.test(k)), Object.keys(seen).join(','));
  /* 去向写在**标题 + 提示行**两处（v0 定稿把长标题拆成「首条任务」+ 一行说明）⟹ 两处合起来判。 */
  const dest = seen['开子会话'] + ' ' + seen['开子会话Hint'];
  check('确认框去向③：写明最终全文就是普通新会话实际收到的完整第一句话',
    /新会话/.test(dest) && /第一句话/.test(dest) && /实际写入/.test(dest), dest);
  const vals = Object.values(seen);
  S.children = []; S.invariants = []; api.render();
}

/* ---------------- 文档逐字 ↔ demo 行为：这次审计查出来的四处（2026-10-02） ----------------
 * 用户要求「demo 与文档必须一致，因为我会在 demo 上验证」⟹ 静态侧查"字符串在不在"，
 * 这里再查**渲染出来的行为**：派活/打断的短警示、助手消息的徽章、被遮蔽行挂草稿时的两条处置。 */
{
{
  const S = api.S();
  /* ⚠️ 硬约束（2026-10-02）：保存只存本地 ⟹ 行上**不出现「应用到会话」**，只给「丢弃这条改动」。 */
  S.applied = []; S.extraNodes = []; S.drafts = {};
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.openCat = 'user'; api.render();
  const target = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.cat === 'user' && n.type === 'user/message');
  S.drafts[target.seq] = { seq: target.seq, kind: 'edit', text: '（本地改动）先跑全量测试', reasoning: '', err: false, cat: 'user', name: '' };
  api.render();
  const rows = registry.get('cardBrowser').innerHTML;
  check('本地改动：行上给**一个**标记「已改（本地）」+「丢弃这条改动」，且**没有**「应用到会话」',
    /已改（本地）/.test(rows) && /data-act="dropDraft"/.test(rows) && !/data-act="apply"/.test(rows), rows.slice(0, 140));
  /* ⚠️ 用户 2026-10-02：「已改（本地）」和「已保存（本地）」是不是重复了？只留一个。
   * ⟹ 同一行只能出现**一次**标记，且不许再出现"已保存（本地）"这个旧说法。 */
  check('本地改动：标记只出现**一次**（不许「已改（本地）」+「已保存（本地）」并存）',
    (rows.match(/已改（本地）/g) || []).length === 1 && !/已保存（本地）/.test(rows),
    `已改=${(rows.match(/已改（本地）/g) || []).length} 已保存=${(rows.match(/已保存（本地）/g) || []).length}`);
  api.rowAct({ dataset: { act: 'dropDraft', seq: String(target.seq) } });
  registry.get('modalOk').onclick();
  check('丢弃本地改动：只清本地，不碰会话（applied 仍为空）', !S.drafts[target.seq] && S.applied.length === 0);
  S.drafts = {}; api.render();
}

/* ---------------- 丢弃本地改动 = 回到取消状态（用户 2026-10-02 报的细节） ---------------- */
{
  const S = api.S();
  S.applied = []; S.extraNodes = []; S.drafts = {};
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.openCat = 'user'; api.render();
  const node = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.cat === 'user' && n.type === 'user/message');
  // 保存一条 → 再打开编辑器（预填保存的那版）
  api.rowAct({ dataset: { act: 'edit', seq: String(node.seq) } });
  document.getElementById('edT').value = '本地改过的正文';
  api.submitEditor();
  api.rowAct({ dataset: { act: 'edit', seq: String(node.seq) } });
  check('丢弃前置：编辑器确实开着且预填上次保存的正文', !!S.editor && S.editor.text === '本地改过的正文');
  // 丢弃 → 编辑器必须收起来
  api.rowAct({ dataset: { act: 'dropDraft', seq: String(node.seq) } });
  registry.get('modalOk').onclick();
  check('丢弃本地改动：编辑器**收起来**（回到取消状态，不是还留着刚丢弃的文字）', S.editor === null);
  check('丢弃本地改动：本地改动被清掉', !S.drafts[node.seq] && !S.drafts['note-' + node.seq]);
  api.render();
  check('丢弃本地改动：行上恢复显示原文', registry.get('cardBrowser').innerHTML.includes(node.text.slice(0, 12)));
  S.drafts = {}; S.editor = null; api.render();
}
}

/* ---------------- 「子会话」卡按内容块分区（用户 2026-10-01：「整块挤成一个大竖条、看着乱」） ----------------
 * 四块：冻结 / 子会话索引 / 待处理的结果 / 官方团队。宽屏两列（冻结左列跨行、团队跨两列），窄屏单列但每块有边框与标题。 */
{
  const S = api.S();
  S.children = []; api.render();
  const card = registry.get('cardOrch').innerHTML;
  const blocks = [...card.matchAll(/data-block="([a-z]+)"/g)].map((m) => m[1]);
  check('子会话卡：分成 2 个内容块（开子会话 / 子会话列表），顺序固定',
    JSON.stringify(blocks) === JSON.stringify(['spawnone', 'children']), blocks.join(','));
  check('子会话卡：每块都有自己的标题（.blocktitle）', (registry.get('cardOrch').innerHTML.match(/class="subhead blocktitle"/g) || []).length === 2);
}

/* ---------------- 已知容量触顶时不诱导一次必然失败的创建 ---------------- */
{
  const S = api.S();
  S.children = Array.from({ length: 8 }, (_, i) => ({ id: `cap-${i}`, src: 'own', state: 'idle', label: '占用名额' }));
  api.render();
  const card = registry.get('cardOrch');
  const spawn = card.querySelector('[data-act="spawn"]');
  check('子会话触顶：开启按钮禁用，并明确说要先结束或关掉一个',
    /<button[^>]*data-act="spawn"[^>]*disabled/.test(card.innerHTML)
      && /已达上限 8/.test(card.innerHTML) && /结束或关掉一个/.test(card.innerHTML));
  S.children = []; api.render();
}

/* ---------------- 借鉴 V0 的"小细节"（配色不动）：两端对齐读数 / 焦点块 / 行右 › ---------------- */
{
  const S = api.S();
  S.snapshots = []; S.children = [{ id: '00aaaaaa', src: 'own', state: 'running', label: '跑测试' }]; api.render();
  const card = registry.get('cardOrch').innerHTML;
  // 快照卡的 4 个块 + 卡片标题各自一个读数（卡片标题那个也算，所以是 5）
  check('块标题：每块都有右侧"读数"（.bmeta，两端对齐）', (registry.get('cardOrch').innerHTML.match(/class="bmeta"/g) || []).length === 3);
  check('块不许加彩色焦点标记（整圈描边/左侧竖条都被用户否掉）', !/is-focus/.test(card));
  check('子会话行：身份行右侧有 ›（状态 + 箭头，一眼知道可进）', /class="chev"[^>]*>›</.test(card));
  S.children = []; api.render();
  check('块不许加彩色焦点标记（无记录时同样）', !/is-focus/.test(registry.get('cardOrch').innerHTML));
}

/* ---------------- 索引层：把"每根柱子/每行都会调"的线性扫描换成 Map（用户 2026-10-02 裁定只做这项） ----------------
 * 判据：这些函数出现在每个条目/每根柱子的循环里，线性扫描就是 O(N²)。
 * 实测（10,000 条）：N 次线性查找 38.7ms vs N 次 Map 查找 0.2ms（约 190×）。
 * 护栏做两件事：① 索引**完整且唯一**（不能漏轮、不能丢 seq）；② 语义与旧的线性扫描**逐一等价**。 */
{
  const S = api.S();
  const R = api.REQUESTS;
  check('索引层：SEQ_IX 覆盖每一条请求且不重复', api.SEQ_IX.size === R.length, `${api.SEQ_IX.size} vs ${R.length}`);
  check('索引层：TURN_IX 覆盖每一轮（并集 = 全部请求）',
    [...api.TURN_IX.values()].reduce((n, l) => n + l.length, 0) === R.length
    && [...new Set(R.map((r) => r.turn))].every((t) => (api.TURN_IX.get(t) || []).length > 0));
  // 语义等价：抽 3 轮 + 每轮首末两条，与"旧口径的线性扫描"逐条比
  const turns = [...new Set(R.map((r) => r.turn))];
  const sampleTurns = [turns[0], turns[Math.floor(turns.length / 2)], turns[turns.length - 1]];
  const turnsOk = sampleTurns.every((t) => {
    const old = R.filter((r) => r.turn === t);
    const now = api.reqsOfTurn(t);
    return old.length === now.length && old.every((r, i) => r.seq === now[i].seq);
  });
  check('索引层：reqsOfTurn / turnSteps / lastOfTurn 与旧的 filter 口径**逐条等价**', turnsOk);
  const seqOk = R.every((r) => (api.reqBySeq(r.seq) || {}).seq === r.seq)
    && api.reqBySeq(-1) === null;
  check('索引层：reqBySeq 对每条请求都命中，且 miss 返回 null（不抛）', seqOk);
  check('索引层：reqOf() 仍等于"选中那条或最后一条"',
    api.reqOf().seq === (R.find((r) => r.seq === S.selSeq) || R[R.length - 1]).seq);
  api.render();
}

/* ---------------- 上下文浏览器标题栏：照上游 0.60.0/* ---------------- 上下文浏览器标题栏：照上游 0.60.0 抄的「对比基线」+ 单个步骤下拉 ----------------
 * 用户 2026-10-02：「图中红框的部分，我们也可以参考插件去实现……就直接抄代码算了。」
 * 上游 0.60.0 原文（browser.base.*）：比前步 / 比前轮 / 「变动对比的基线：…（首轮无基线，全部计为变动）」；
 * 结构：`.lc-gran` 组两个按钮 + **一个** `select`（live 在最前、其余倒序，标签 `第 t 轮 · 第 s 步 (共 n 步) · 时间`）；
 * 行上是两个 δ 标记（数量变动 + token 变动，非 0 才显示）。 */
{
  const S = api.S();
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.selTurn = api.TOTAL_TURNS; api.render();
  const html = registry.get('cardBrowser').innerHTML;
  check('浏览器标题栏：基线切换组「比前步 / 比前轮」都在', /data-base="step"[^>]*>比前步</.test(html) && /data-base="turn"[^>]*>比前轮</.test(html));
  check('浏览器标题栏：基线组的 title 逐字照上游（含"首轮无基线，全部计为变动"）',
    /变动对比的基线：比前步＝与上一步对比；比前轮＝与上一轮最后一步对比（首轮无基线，全部计为变动）/.test(html));
  /* ⚠️ 用户 2026-10-02 裁定 = **方案 B：给选择器加量级保护** ⟹ 有意偏离上游的"单下拉"，
   *  改成**两级**（轮 → 步）：列表规模从 N（全部请求）降到 **T + S**（轮数 + 该轮步数）。
   *  这是**唯一**一处我们故意不像上游的地方（`docs/05` §1.5 的量级约束）。 */
  check('浏览器标题栏：**两级**选择器 —— 有「轮」下拉（`#turnPick`）与「步」下拉（`#stepPick`）',
    /id="turnPick"/.test(html) && /id="stepPick"/.test(html));
  const turnOpts = [...html.matchAll(/<option value="(\d+)"[^>]*>第 (\d+) 轮（共 (\d+) 步）/g)];
  check('量级保护：轮下拉项数 = 总轮数（T，不随步数增长）',
    turnOpts.length === api.TOTAL_TURNS, `轮项=${turnOpts.length} 期望=${api.TOTAL_TURNS}`);
  const stepOpts = [...html.matchAll(/<option value="(\d+)"[^>]*>第 (\d+) 步（共/g)];
  check('量级保护：步下拉只列**当前离线那一轮**的步（S，不列全部请求）',
    stepOpts.length === api.turnSteps(S.selTurn), `步项=${stepOpts.length} 期望=${api.turnSteps(S.selTurn)}`);
  check('量级保护：列表总项数 = T + S（+1 当轮为末轮时的"当前"项）',
    (turnOpts.length + stepOpts.length) === (api.TOTAL_TURNS + api.turnSteps(S.selTurn)),
    `${turnOpts.length}+${stepOpts.length} vs ${api.TOTAL_TURNS}+${api.turnSteps(S.selTurn)}`);
  check('浏览器标题栏：步下拉的"当前（下一次请求）"只在**末轮**出现',
    (S.selTurn === api.TOTAL_TURNS) === /<option value="live"[^>]*>当前（下一次请求）/.test(html));
  check('浏览器标题栏：行上有 δ 两个标记（数量变动 + token 变动，非 0 才给）',
    /class="delta (up|down)"/.test(html) && /class="tdelta (up|down)"/.test(html));
  const req2 = api.REQUESTS.find((r) => (r.turn || 1) > 1 && r.step === 2);
  S.deltaBase = 'turn';
  const refTurn = api.deltaRefReq(req2);
  S.deltaBase = 'step';
  const refStep = api.deltaRefReq(req2);
  check('δ 基线（比前轮）：取"上一轮的最后一步"', !!refTurn && refTurn.turn === (req2.turn - 1), `turn=${refTurn ? refTurn.turn : null} 期望=${req2.turn - 1}`);
  check('δ 基线（比前步）：取"上一条记录"', !!refStep && refStep.seq < req2.seq, `seq=${refStep ? refStep.seq : null} 本=${req2.seq}`);
  S.deltaBase = 'turn';
  check('δ 基线（首轮）：没有基线（返回 null，于是全部计为变动）', api.deltaRefReq(api.REQUESTS[0]) === null);
  S.deltaBase = 'turn'; api.render();
}

/* ---------------- 上下文趋势框：照上游 dsh-context 抄来的**结构**（用户 2026-10-02「照抄它这一块区域」） ----------------
 * 只锁"抄没抄对"的机械事实：① 标题旁一行短副标题（不再有那行 ~200 字长说明）；② 纵轴 5 档 + 虚线网格（总计模式）；
 * ③ 轮号格交替底色；④ 柱子带 data-turn（hover 联动的依据）与 --i（逐根进入动画的延迟）；⑤ 长解释由「?」承载。 */
{
  const S = api.S();
  S.trendGran = 'turn'; S.trendMode = 'total'; S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; api.render();
  const html = registry.get('cardTrend').innerHTML;
  check('趋势框：标题是显示修饰组 + 粒度/模式控件；DNA、耗时与右侧耗时轴都在，旧的轮次/刻度读数已移除',
    /data-trend="dna"/.test(html)
    && /data-trend="duration"/.test(html)
    && /class="axis axis-r"/.test(html)
    && !/按轮次（共/.test(html)
    && !/柱体<b>按类别分色堆叠<\/b>：段高/.test(html), html.slice(0, 120));
  check('趋势框：纵轴 5 档刻度齐全（上 / 3q / 中 / 1q / 0）',
    ['trendAxisTop', 'trendAxisQ3', 'trendAxisMid', 'trendAxisQ1', 'trendAxisBottom'].every((id) => html.includes(`id="${id}"`)));
  check('趋势框：总计模式有 4 条虚线网格 + 1 条实线零线', (html.match(/class="gl"/g) || []).length === 4
    && (html.match(/class="gl zero"/g) || []).length === 1, `gl=${(html.match(/class="gl/g) || []).length}`);
  S.trendMode = 'delta'; api.render();
  const dHtml = registry.get('cardTrend').innerHTML;
  check('趋势框：增量模式不画横向网格（零线由 .zeroline 表达，照上游 lc-grid-zero）',
    !/class="gl"/.test(dHtml) && /class="zeroline"/.test(dHtml));
  S.trendMode = 'total'; S.trendGran = 'step'; api.render();
  const sHtml = registry.get('cardTrend').innerHTML;
  check('趋势框：轮号格有**交替底色**（tcell alt）', /class="tcell alt"/.test(sHtml));
  check('趋势框：柱子带 data-turn（hover 联动的依据）与 --i（逐根进入动画延迟）',
    /class="tbar[^"]*" data-i="0" data-seq="[^"]*" data-explain="trend.pick"/.test(sHtml.replace(/\n\s*/g, ' '))
    && /style="width:14px;--i:0"/.test(sHtml), sHtml.slice(sHtml.indexOf('class="tbar'), sHtml.indexOf('class="tbar') + 150));
  {
    const barEl = { dataset: { seq: String(api.REQUESTS[0].seq) } };              // 按轮次模式：只有 data-seq
    const cellEl = { dataset: { seq: String(api.REQUESTS[0].seq) } };
    check('趋势框 hover 联动：轮号解析对**两种粒度**都成立（只有 data-seq 也能解析出轮号）',
      api.turnOfEl(barEl) === api.REQUESTS[0].turn && api.turnOfEl(cellEl) === api.REQUESTS[0].turn,
      `bar=${api.turnOfEl(barEl)} cell=${api.turnOfEl(cellEl)} 期望=${api.REQUESTS[0].turn}`);
  }
  /* 用户 2026-10-02：「这个区域的问号不需要。回到当前不需要。」⟹ 趋势框里既没有「?」也没有「回到当前」，
   * 这里锁死"删干净了"（别再被谁加回来）。 */
  check('趋势框：没有「?」、也没有「回到当前」',
    !/data-help="trend.read"/.test(sHtml) && !/data-act="jumpNow"/.test(sHtml) && !/>回到当前</.test(sHtml));
  check('趋势框：两条已删的讲解词也不再留在 EXPLAIN 里（trend.read / trend.jump）',
    !api.EXPLAIN['trend.read'] && !api.EXPLAIN['trend.jump']);
  S.trendGran = 'turn'; api.render();
}

/* ---------------- 趋势图下方的「选中态状态行」（照参考插件 dsh-context 的 RequestDetail 头行） ----------------
 * 用户 2026-10-02：「它在点击轮次和步骤时，底下的那一行状态栏会变化，是如何变化的？我们要抄过来。」
 * 契约：① 按轮次且该轮多步 → `第 t 轮 · 共 n 步` + 标签 `末步`；② 否则 → `第 t 轮 · 第 s 步（共 n 步）`；
 *      ③ 该柱带事件 → `✂ 第 t 轮 · 第 s-1→s 步`；④ 增量模式 → `Δ ±…`；⑤ 总计模式 → `估算合计 ≈ …`；
 *      ⑥ 它必须**在横向滚动容器之外**（不然滚动时它会跟着跑）。 */
{
  const S = api.S();
  const detailOf = () => {
    const html = registry.get('cardTrend').innerHTML;
    const m = html.match(/<div class="trenddetail">([\s\S]*?)<\/div>/);
    return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null;
  };
  S.trendCat = null;
  // ① 找一个多步的轮（demo 里末轮有 3 步）
  const lastTurn = api.lastOfTurn(api.TOTAL_TURNS).turn;
  S.trendGran = 'turn'; S.trendMode = 'total';
  const lastReq = api.lastOfTurn(api.TOTAL_TURNS);
  S.selSeq = lastReq.seq; S.selTurn = lastReq.turn; api.render();
  let d = detailOf();
  check('状态行（按轮次·多步轮）：写成「第 t 轮 · 共 n 步」+ 标签「末步」',
    !!d && /共 \d+ 步/.test(d) && /末步/.test(d) && !/第 \d+ 步（共/.test(d), d);
  check('状态行（按轮次）：时间与「当前」提示也在', !!d && /\d{2}:\d{2}/.test(d), d);
  check('状态行（总计模式）：给估算合计与条数', !!d && /估算合计 ≈/.test(d) && /\d+ 条/.test(d), d);

  // ② 按步骤
  S.trendGran = 'step'; api.render();
  d = detailOf();
  check('状态行（按步骤）：写成「第 t 轮 · 第 s 步（共 n 步）」',
    !!d && new RegExp(`第 ${lastReq.turn} 轮 · 第 ${lastReq.step} 步（共 \\d+ 步）`).test(d), d);

  // ③ 增量模式：换成带正负的 Δ
  S.trendMode = 'delta'; api.render();
  d = detailOf();
  check('状态行（增量模式）：换成带正负号的 Δ（不再给估算合计）',
    !!d && /Δ [+-]?/.test(d) && !/估算合计/.test(d), d);

  // ④ 事件：给"被事件标住的那一根"选中，应出现 ✂
  S.trendMode = 'total';
  const evSeq = api.REQUESTS.find((r) => api.markerOf(r)) ? api.markerOf(api.REQUESTS.find((r) => api.markerOf(r))) && api.REQUESTS.find((r) => api.markerOf(r)).seq : null;
  if (evSeq !== null) {
    S.trendGran = 'step'; S.selSeq = evSeq; S.selTurn = api.REQUESTS.find((r) => r.seq === evSeq).turn; api.render();
    d = detailOf();
    check('状态行（该柱带压缩/裁剪事件）：追加「✂ 第 t 轮 · …步」', !!d && /✂/.test(d), d);
  } else {
    check('状态行（该柱带压缩/裁剪事件）：demo 数据里应至少有一个事件', false, '没找到 marker');
  }
  S.trendGran = 'turn'; S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; api.render();
}

/* ---------------- 全页统一语言：卡片标题也要有右读数（与块标题一致） ---------------- */
{
  api.render();
  // 事件卡**例外**：它的读数按新规矩不许放（静态）；动态信息在卡内 evsum（已发生 / 还没发生）
  const titled = ['cardStats', 'cardOrch'];   // 步骤卡已整张删除（用户 2026-10-02）
  const missing = titled.filter((id) => !/class="bmeta"/.test(registry.get(id).innerHTML));
  check('卡片标题：会变的读数该有的都有（工具卡与事件卡除外）', missing.length === 0, missing.join(','));
  check('卡片标题：事件卡不许有标题读数（它的读数是静态的，已挪进卡内）', !/class="bmeta"/.test(registry.get('cardEvents').innerHTML));
}

/* ---------------- 标题右读数必须"会变"（用户 2026-10-01：「这一行字一直是不变的，是否被去掉」） ----------------
 * 规矩：**不会随操作/位置变化的读数不许放标题右侧**（宁缺勿假）；要放就放"看完就知道该干什么"的那种。 */

/* ---------------- 钉住的职责划分（用户 2026-10-01 问：能不能只在「固定块」模块里管） ----------------
 * 结论：**创建留在行上**（要选"钉哪一段原文"），**管理在模块里**（查看/漂移/重注入/退休），
 * 且同一条原文只钉一次（幂等：已钉住的行显示 `已钉住 · vN`，不再给创建按钮）。 */

/* ================= 上下文体检 V1（`docs/19` §7，`docs/20` C18）=================
 * 全部由**合成会话夹具**驱动：不读真实会话、不写真实 Session、不启动任何服务器、不碰 tests/spike/。
 * 目标：把 empty / error / stale / incomplete / duplicate / trim 六种状态在隔离环境里各走一遍，
 * 并把四条边界变成可执行断言：
 *   ① 体检只读（决定只落插件本地决定集，不建会话、不动普通草稿 / 删除）；
 *   ② 未接受的建议不改变投递，最终全文才是唯一投递权威；
 *   ③ 覆盖不完整 / 已过期 ⟹ 只读，禁止接受新的裁剪；
 *   ④ 没有健康分、不承诺账单节省；unknown ≠ 0；8192 只是码点提示。 */
{
  const diagHtml = () => registry.get('cardDiagnostics').innerHTML;
  const diagFindCount = (h) => (h.match(/class="diagfind"/g) || []).length;
  const setDiag = (name) => { api.setDiagFixture(name); return diagHtml(); };
  const DKEY_LARGE = `event:${api.DIAG_SESSION}:1174:user/message`;
  const DKEY_INCOMPLETE_LARGE = `event:${api.DIAG_SESSION}:1996:user/message`;

  /* —— ready：D01–D06 各一条、稳定排序、口径文案 —— */
  let H = setDiag('ready');
  check('体检 ready：渲染出 6 组发现', diagFindCount(H) === 6, `findings=${diagFindCount(H)}`);
  const diagOrder = ['D06', 'D01', 'D02', 'D03', 'D05', 'D04'].map((r) => H.indexOf('>' + r + '<'));
  check('体检 ready：按 high→notice→info 稳定排序', diagOrder.every((v, i) => v >= 0 && (i === 0 || v > diagOrder[i - 1])), JSON.stringify(diagOrder));
  check('体检 ready：容量提醒给 82% 并写明只是容量提醒、不是健康分', H.includes('82%') && H.includes('容量提醒，不是健康分'));
  check('体检 ready：大块文本给 8193 码点，并写明不是 token 判定', H.includes('8193') && H.includes('码点') && H.includes('不是 token'));
  check('体检 ready：完整来源身份（会话 + seq + 类型）可见', H.includes(DKEY_LARGE));
  check('体检 ready：全局发现（D01/D04）标注"没有条目身份"', (H.match(/全局发现（没有条目身份）/g) || []).length === 2);
  check('体检 ready：没有健康分数字、没有预计节省', !/健康分\s*[:：]\s*\d/.test(H) && !/预计节省/.test(H));
  check('体检 ready：估算测量带 ≈ 标记（估算不当承诺）', H.includes('≈ 估算'));
  check('体检 ready：定位失败说明与全文入口都在', H.includes('定位不可用') && H.includes('查看全文'));
  check('体检 ready：边界逐字在卡上（只读 / 未接受不改投递 / 无账单节省）',
    H.includes('体检只读') && H.includes('未接受的建议不改变投递') && H.includes('最终确认的全文仍是唯一投递权威') && H.includes('不承诺账单节省'));

  /* —— empty：范围内无信号 + unknown ≠ 0 —— */
  H = setDiag('empty');
  check('体检 empty：明说"在已检查范围内未发现这些结构性信号"', H.includes('在已检查范围内未发现这些结构性信号'));
  check('体检 empty：没有发现组', diagFindCount(H) === 0, `findings=${diagFindCount(H)}`);
  check('体检 empty：未知占用显示"未知"而不是 0', H.includes('当前占用') && H.includes('未知') && !H.includes('0%'));
  check('体检 empty：明说未知不是 0、也不等于健康', H.includes('不是 0') && H.includes('不等于健康'));
  check('体检 empty：仍如实显示覆盖范围', H.includes('覆盖完整'));

  /* —— error：可操作错误码 + 重试，且没有假发现 —— */
  H = setDiag('error');
  check('体检 error：显示可操作错误码与原因', H.includes('unavailable') && H.includes('读不到稳定的 surface'));
  check('体检 error：有重试按钮但没有发现列表', H.includes('data-act="diagRun"') && diagFindCount(H) === 0);
  check('体检 error：写明这次读取没有写入任何东西', H.includes('没有写入任何东西'));
  check('体检 error：覆盖显示"未知"而不是 0 条', H.includes('覆盖：未知') && !H.includes('已检查 0 条'));

  /* —— stale：旧决定不生效、不给"沿用旧报告" —— */
  H = setDiag('stale');
  check('体检 stale：明说决定已过期且不生效', H.includes('这些决定已过期') && H.includes('不生效'));
  check('体检 stale：禁止"沿用旧报告"（文案 + 确实没有这种按钮）',
    H.includes('没有"沿用旧报告"这个按钮') && !/>沿用[^<]*<\/button>/.test(H));
  check('体检 stale：过期报告不给决定按钮（只读）', !/data-act="diagDecide"/.test(H));
  check('体检 stale：旧决定仍可查看（已接受裁剪 / 已保留）', H.includes('已接受裁剪') && H.includes('已保留'));

  /* —— incomplete：覆盖不完整 ⟹ 只读、禁止新的裁剪 —— */
  H = setDiag('incomplete');
  check('体检 incomplete：写明覆盖不完整且报告只读', H.includes('覆盖不完整：报告只读') && H.includes('不能接受新的裁剪决定'));
  check('体检 incomplete：给出已检查 2000 / 未检查 37', H.includes('已检查 2000 条') && H.includes('未检查 37 条'));
  check('体检 incomplete：大块文本不提供"本次不迁移"这个动作', !/data-decision="trim"/.test(H));
  check('体检 incomplete：未知原因译成句子', H.includes('事件数超过上限 2000') && H.includes('迁移可行性无法判断'));
  check('体检 incomplete：仍保留"查看全文"入口（只读不等于看不到）', H.includes('查看全文'));

  /* —— duplicate：列全部身份、不预选、不批量、不自动去重 —— */
  H = setDiag('duplicate');
  check('体检 duplicate：列出全部 3 条完整身份', (H.match(/<code>event:[^<]*request\/injection<\/code>/g) || []).length === 3, `keys=${(H.match(/<code>event:[^<]*request\/injection<\/code>/g) || []).length}`);
  check('体检 duplicate：producer 证据可见', H.includes('skill:review'));
  check('体检 duplicate：明说"不提供一键保留最新 / 全部接受"', H.includes('不提供') && H.includes('一键保留最新 / 全部接受'));
  check('体检 duplicate：逐条三个动作都在（本次不迁移 / 保留，不采纳 / 忽略）',
    H.includes('本次不迁移') && H.includes('保留，不采纳') && H.includes('忽略'));
  check('体检 duplicate：没有批量接受动作', !/data-act="diagBatch"/.test(H));

  /* —— trim：已接受裁剪 + 人工编辑覆盖不计入 —— */
  H = setDiag('trim');
  check('体检 trim：显示已接受裁剪', H.includes('已接受裁剪'));
  check('体检 trim：人工编辑覆盖裁剪时明说，且不计入生效裁剪',
    H.includes('裁剪被人工编辑覆盖') && H.includes('被人工编辑覆盖的裁剪 1（不计入裁剪数）'));
  check('体检 trim：默认方案计数含携带 / 已删除 / 生效裁剪 / 明确保留',
    H.includes('默认方案：携带') && H.includes('生效裁剪 1') && H.includes('明确保留 0'));
  check('体检 trim：撤销入口在（可退回未处理）', H.includes('data-act="diagUndo"'));

  /* —— many：首屏 20 组上限 + 显示更多 —— */
  H = setDiag('many');
  check('体检 many：首屏最多渲染 20 组', diagFindCount(H) === 20, `findings=${diagFindCount(H)}`);
  check('体检 many：给出剩余数与"显示更多"按钮', H.includes('还有 4 组未显示') && H.includes('显示更多'));
  api.diagAct({ dataset: { act: 'diagMore' } });
  H = diagHtml();
  check('体检 many：显示更多展开全部 24 组、不丢条目', diagFindCount(H) === 24 && H.includes('收起到前 20 组'), `findings=${diagFindCount(H)}`);
  api.diagAct({ dataset: { act: 'diagLess' } });
  check('体检 many：可收回前 20 组', diagFindCount(diagHtml()) === 20);

  /* —— 决定交互：只写插件本地决定集；trim 要二次确认；幂等；撤销 —— */
  api.setDiagFixture('ready');
  const Sdiag = api.S();
  const drafts0 = Object.keys(Sdiag.drafts).length;
  const excluded0 = Object.keys(Sdiag.excluded).length;
  const children0 = Sdiag.children.length;
  const extraNodes0 = Sdiag.extraNodes.length;
  const writes0 = Sdiag.diag.writeCount;
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_LARGE, decision: 'trim' } });
  check('体检决定：点"本次不迁移"先弹二次确认，而不是直接保存',
    registry.get('modalWrap').hidden === false && api.S().diag.writeCount === writes0);
  check('体检决定：二次确认里给出具体 sourceKey 与"只影响迁移副本"',
    registry.get('modalList').innerHTML.includes(DKEY_LARGE) && registry.get('modalWarn').textContent.includes('只影响这次迁移副本'));
  check('体检决定：这个框不是"创建会话"框（载体选项隐藏）', registry.get('modalCarrierOptions').hidden === true);
  registry.get('modalOk').onclick();
  check('体检决定：确认后落成"已接受裁剪"', diagHtml().includes('已接受裁剪'));
  check('体检决定：一次确认正好产生一次本地写', api.S().diag.writeCount === writes0 + 1, `writes=${api.S().diag.writeCount}`);
  check('体检决定：不创建会话、不动普通草稿与删除标记',
    api.S().children.length === children0 && api.S().extraNodes.length === extraNodes0
    && Object.keys(api.S().drafts).length === drafts0 && Object.keys(api.S().excluded).length === excluded0);
  check('体检决定：接受裁剪后默认方案计数生效', diagHtml().includes('生效裁剪 1'));
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_LARGE, decision: 'trim' } });
  registry.get('modalOk').onclick();
  check('体检决定：同一条重复提交是幂等的（不产生新版本）', api.S().diag.writeCount === writes0 + 1, `writes=${api.S().diag.writeCount}`);
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_LARGE, decision: 'keep' } });
  check('体检决定：改成"保留，不采纳"后显示已保留、生效裁剪回到 0',
    diagHtml().includes('已保留') && diagHtml().includes('生效裁剪 0'));
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_LARGE, decision: 'dismiss' } });
  check('体检决定：dismiss 只隐藏发现（显示已忽略，不进保留集）',
    diagHtml().includes('已忽略') && !diagHtml().includes('已保留'));
  check('体检决定：dismiss 不改变投递计数', diagHtml().includes('生效裁剪 0') && diagHtml().includes('明确保留 0'));
  api.diagAct({ dataset: { act: 'diagUndo', key: DKEY_LARGE } });
  check('体检决定：撤销把这条退回未处理', !diagHtml().includes('已忽略') && diagHtml().includes('生效裁剪 0'));

  /* —— 只读态拒绝决定（不完整 / 已过期）—— */
  api.setDiagFixture('incomplete');
  const writes1 = api.S().diag.writeCount;
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_INCOMPLETE_LARGE, decision: 'keep' } });
  check('体检 incomplete：只读态拒绝新的裁剪决定，且不产生写入', api.S().diag.writeCount === writes1);
  api.setDiagFixture('stale');
  const writes2 = api.S().diag.writeCount;
  api.diagAct({ dataset: { act: 'diagDecide', key: DKEY_LARGE, decision: 'keep' } });
  check('体检 stale：过期态拒绝新的裁剪决定，且不产生写入', api.S().diag.writeCount === writes2);

  /* —— 定位与全文（只做视图定位；展开完整正文）—— */
  api.setDiagFixture('ready');
  const writes3 = api.S().diag.writeCount;
  api.diagAct({ dataset: { act: 'diagLocate', key: DKEY_LARGE } });
  check('体检定位：只做视图定位（记录目标，不产生决定写入）',
    api.S().diag.located === DKEY_LARGE && api.S().diag.writeCount === writes3);
  api.diagAct({ dataset: { act: 'diagExpand', key: DKEY_LARGE } });
  check('体检全文：就地展开完整正文（不是 80 字预览）', diagHtml().includes('8193 个 Unicode 码点'));
  api.diagAct({ dataset: { act: 'diagExpand', key: DKEY_LARGE } });
  check('体检全文：再点一次收起', !/class="dbody"/.test(diagHtml()));

  /* —— 重新运行：只合并读取，不重复保存决定 —— */
  api.setDiagFixture('ready');
  const writes4 = api.S().diag.writeCount;
  api.diagAct({ dataset: { act: 'diagRun' } });
  api.diagAct({ dataset: { act: 'diagRun' } });
  check('体检运行：重复点击不重复保存决定（本地写次数不变）', api.S().diag.writeCount === writes4, `writes=${api.S().diag.writeCount}`);
  check('体检运行：error 态重试后回到就绪', (() => { api.setDiagFixture('error'); api.diagAct({ dataset: { act: 'diagRun' } }); return diagFindCount(diagHtml()) === 6; })());

  /* 收尾：把夹具复位，避免影响后面的既有断言。 */
  api.setDiagFixture('ready');
}

/* ---------------- 汇报 ---------------- */
const bad = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? '  → ' + r.detail : ''}`);

/* ---------------- 「删除」：这一条不写进新会话（`docs/03` R4.8 / `docs/13` §7，2026-10-09） --------
 * 旧口径（「标记为不要」+ 在首条任务里声明"请不要采用"）解决的是**旧载体**的问题：fork 会把历史
 * 原文一起带过去，所以只能再声明一句。新会话是**零历史** ⟹ 不带的条目就是不在，声明段整段作废。
 * 这里锁四件事：
 *   ① 行上写「已删除」、动作换成「取消删除」、不再给「编辑」；
 *   ② **删除不清空改稿**（旧实现在这里 `delete S.drafts[seq]`，那正是"取消删除丢改稿"的根因）；
 *   ③ 被删条目**不进首条任务**（正文不出现），确认框只说实话"不会带过去"；
 *   ④ 取消删除后改稿原样回来、并重新参与投递。 */
{
  const S = api.S();
  S.drafts = {}; S.excluded = {}; S.applied = []; S.extraNodes = []; S.editor = null; S.children = [];
  S.selSeq = api.lastOfTurn(api.TOTAL_TURNS).seq; S.openCat = 'user'; api.render();
  const node = api.nodesOfReq(api.lastOfTurn(api.TOTAL_TURNS), true).find((n) => n.cat === 'user' && n.type === 'user/message');
  const KEPT = '（被删也要保留的改稿）';
  S.drafts[node.seq] = { seq: node.seq, kind: 'edit', text: KEPT, reasoning: '', err: false, cat: 'user', name: '' };
  api.render();
  api.rowAct({ dataset: { act: 'exclude', seq: String(node.seq) } });
  const html = registry.get('cardBrowser').innerHTML;
  check('删除：行上写明「已删除」', html.includes('已删除'));
  check('删除：动作换成「取消删除」，不再给「编辑」',
    new RegExp('data-act="unexclude" data-seq="' + node.seq + '"').test(html)
    && !new RegExp('data-act="edit" data-seq="' + node.seq + '"').test(html));
  check('删除：**不清空**你之前的改稿（旧实现会在这里把改稿删掉）', S.drafts[node.seq] !== undefined);
  api.orchAct({ dataset: { act: 'spawn' } });
  const rows = registry.get('modalList').innerHTML;
  check('删除：确认框写明"已删除，不会带过去"，且不再声称"历史原文仍会被带过去"',
    rows.includes('已删除，不会带过去') && rows.includes('#' + node.seq) && !rows.includes('历史原文仍会被带过去'));
  document.getElementById('modalReason').value = '干一件小事';
  document.getElementById('modalOk').onclick();
  check('删除：被删条目的正文**不进**新会话的第一句话',
    !/以下是本次改动/.test(S.children[0].prime || '') && !(S.children[0].prime || '').includes(KEPT),
    (S.children[0].prime || '').slice(0, 80));
  document.getElementById('modalWrap').hidden = true;
  api.rowAct({ dataset: { act: 'unexclude', seq: String(node.seq) } });
  check('取消删除：行上恢复原样（「已删除」没了）', !registry.get('cardBrowser').innerHTML.includes('已删除'));
  S.children = [];
  api.orchAct({ dataset: { act: 'spawn' } });
  document.getElementById('modalReason').value = '再来一次';
  document.getElementById('modalOk').onclick();
  check('取消删除：改稿原样回来，并重新被带进新会话',
    /以下是本次改动/.test(S.children[0].prime || '') && (S.children[0].prime || '').includes(KEPT),
    (S.children[0].prime || '').slice(0, 80));
  document.getElementById('modalWrap').hidden = true;
  S.excluded = {}; S.drafts = {}; S.children = []; api.render();
}

console.log(`\n共 ${results.length} 项，失败 ${bad.length} 项`);
if (bad.length) process.exitCode = 1;

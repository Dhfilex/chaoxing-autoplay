/* tools/test-skip-completed.mjs
 * -----------------------------------------------------------------------------
 * 测"跳过已看完节点"的判定逻辑。
 *
 * 为什么必须测:这是全项目**最容易误判**的功能 —— 判错的后果是自动疯狂翻页,
 * 而用户可能不在场。因此这里从 apps/extension/content.js 里**原文抽取**
 * 判定函数来跑测试(而不是另写一份"看着一样"的实现,那样测了也没意义)。
 *
 * 抽取方式:按注释锚点从源文件中截取函数源码,再注入到带假 DOM 的作用域里执行。
 * 如果哪天源文件的锚点变了,这个测试会直接报"抽取失败"而不是静默不测。
 */

import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');

/* ---------- 断言 ---------- */
let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + '  → ' + detail); console.log('  FAIL  ' + name + '  → ' + detail); }
};

/* ==================== 从源文件抽取实现 ==================== */
/** 按"起始锚点 → 配平大括号"截取一个函数声明。 */
function extractFunction(src, headerLine) {
  const start = src.indexOf(headerLine);
  if (start < 0) return { ok: false, error: `未找到锚点: ${headerLine}` };
  let i = src.indexOf('{', start);
  if (i < 0) return { ok: false, error: '未找到函数体起始大括号' };
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { ok: true, code: src.slice(start, j + 1) };
    }
  }
  return { ok: false, error: '大括号未配平' };
}

const anchors = {
  detectCompleted: 'function detectCompleted(v) {',
  findCurrentRow: 'function findCurrentRow() {',
  isCurrentLessonCompleted: 'function isCurrentLessonCompleted() {',
  findCompletionMarker: 'function findCompletionMarker() {',
  normTextOf: 'function normTextOf(el) {',
  currentLessonId: 'function currentLessonId() {',
};
const extracted = {};
let extractOk = true;
for (const [name, anchor] of Object.entries(anchors)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { extractOk = false; console.log(`\n✗ 抽取 ${name} 失败: ${r.error}`); }
  else extracted[name] = r.code;
}

console.log('\n=== 0. 能否从 content.js 原文抽取判定函数 ===');
for (const name of Object.keys(anchors)) {
  check(`抽取 ${name}`, !!extracted[name], extracted[name] ? '' : '抽取失败,后续测试无意义');
}
if (!extractOk) {
  console.log('\n抽取失败 —— 源文件结构可能已变,请更新测试的锚点');
  process.exit(1);
}

/* ==================== 搭一个假环境 ==================== */
/** 假 DOM 节点:只需 children / textContent / querySelectorAll。 */
function mkNode(tag, text = '', children = []) {
  const el = {
    tagName: String(tag).toUpperCase(),
    textContent: text,
    children,
    _kids: children,
  };
  el.querySelectorAll = (sel) => {
    // 极小实现:只支持 "*" 与 ".cls" / "#id" 形式,足够覆盖被测逻辑
    const out = [];
    const walk = (n) => {
      for (const c of (n._kids || [])) { out.push(c); walk(c); }
    };
    walk(el);
    if (sel === '*') return out;
    return out.filter((c) => {
      if (sel.startsWith('.')) return String(c.className || '').split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return c.id === sel.slice(1);
      return c.tagName.toLowerCase() === sel.toLowerCase();
    });
  };
  return el;
}

/** 构造运行作用域:注入假的 window / document / FRAME_CHAIN / CONFIG / fmt。
 *  frames[].chapterId 会被写进该层 location.search,用于测 chapterId 匹配。 */
function makeScope({ frames = [], video = null } = {}) {
  const CONFIG = {
    skipCompleted: true,
    skipMinPosition: 0.98,
    maxConsecutiveSkips: 15,
    guardWaitMs: 3000,
  };
  const S = { consecutiveSkips: 0, skips: 0, advanceDone: false, advanceScheduled: false, state: 'INIT' };

  const selfFrame = frames.find((f) => f.self) || { doc: { querySelectorAll: () => [] } };
  const selfDoc = selfFrame.doc;
  const selfLoc = { search: selfFrame.chapterId ? `?chapterId=${selfFrame.chapterId}` : '?knowledgeid=abc123' };
  const windowObj = { document: selfDoc, location: selfLoc };

  const fmt = (n) => (Number.isFinite(n) ? String(Math.round(n)) : String(n));
  const log = () => {};
  const renderPanel = () => {};
  const advanceToNext = () => {};
  const setTimeout_ = () => 0;

  // 每层都带上自己的 location(内含 chapterId),供被测逻辑逐层匹配
  const mkScopeEntry = (f, self) => ({
    get document() {
      if (f.crossOrigin) throw new Error('Blocked a frame with origin ... cross-origin');
      return f.doc;
    },
    get location() {
      if (f.crossOrigin === 'location') throw new Error('cross-origin location');
      return { search: f.chapterId ? `?chapterId=${f.chapterId}` : '' };
    },
  });

  const chain = [mkScopeEntry(selfFrame, true)];
  frames.filter((f) => !f.self).forEach((f) => chain.push(mkScopeEntry(f, false)));

  const FRAME_CHAIN = chain;

  // 用 Function 构造作用域,把抽取的源码注进去
  const code = `
    ${extracted.normTextOf}
    ${extracted.findCurrentRow}
    ${extracted.isCurrentLessonCompleted}
    const playlistFrames = () => [];
    ${extracted.detectCompleted}
    ${extracted.findCompletionMarker}
    ${extracted.currentLessonId}
    return { detectCompleted, findCurrentRow, isCurrentLessonCompleted, findCompletionMarker, currentLessonId, S, CONFIG };
  `;
  const factory = new Function(
    'window', 'document', 'FRAME_CHAIN', 'CONFIG', 'S', 'fmt', 'log', 'renderPanel',
    'advanceToNext', 'setTimeout', 'location', 'URLSearchParams',
    code
  );
  return factory(
    windowObj, selfDoc, FRAME_CHAIN, CONFIG, S, fmt, log, renderPanel,
    advanceToNext, setTimeout_, windowObj.location, URLSearchParams
  );
}

/** 造一个章节树 document。**严格按真机结构**(2026-09 实测):
 *    div.posCatalog_select#cur<objectId> [.posCatalog_active]
 *      ├─ span.posCatalog_name [onclick="getTeacherAjax('course','clazz','<objectId>')"]
 *      ├─ em.posCatalog_sbar                (节号,如 "1.1")
 *      ├─ span.icon_Completed.prevTips      (仅已完成的课有;图标元素)
 *      ├─ input.jobUnfinishCount value="2"  (仅未完成的课有 —— 反向判据)
 *      └─ span.catalog_points_yi
 *
 * rows: [{ id, title, done, pending, active }]
 */
function catalogDoc(rows) {
  const built = rows.map((r) => {
    const name = mkNode('span', r.title);
    name.className = 'posCatalog_name';
    name.id = '';

    const kids = [name];
    let icon = null;
    let pendingInput = null;

    if (r.done) {
      icon = mkNode('span', '已完成');
      icon.className = 'icon_Completed prevTips';
      kids.push(icon);
    }
    if (r.pending) {
      pendingInput = mkNode('input', '');
      pendingInput.className = 'jobUnfinishCount';
      pendingInput.value = String(r.pending);
      pendingInput.getAttribute = (n) => (n === 'value' ? String(r.pending) : null);
      kids.push(pendingInput);
    }

    const row = mkNode('div', '', kids);
    row.className = 'posCatalog_select' + (r.active ? ' posCatalog_active' : '');
    row.id = 'cur' + r.id;
    row.textContent = `${r.title}${r.done ? ' 已完成' : ''}${r.pending ? ` ${r.pending}个待完成任务点` : ''}`;
    row.querySelector = (sel) => {
      if (sel === '.icon_Completed') return icon;
      if (sel === '.jobUnfinishCount') return pendingInput;
      if (sel === '.posCatalog_name') return name;
      return null;
    };
    return row;
  });

  const container = mkNode('div', '', built);
  container.id = 'coursetree';

  const doc = mkNode('div', '', [container]);
  doc.querySelectorAll = (sel) => {
    if (sel === '.posCatalog_select') return built;
    if (sel === '.posCatalog_select.posCatalog_active') return built.filter((b) => b.className.includes('posCatalog_active'));
    return [];
  };
  doc.getElementById = (id) => built.find((b) => b.id === id) || null;
  doc.querySelector = (sel) => doc.querySelectorAll(sel)[0] || null;
  return doc;
}

function fakeVideo({ duration = 600, currentTime = 0 } = {}) {
  return { duration, currentTime };
}

/* ==================== 用例 ==================== */

/** 位置判据现在要求"能定位到当前章节行"才生效(防无凭无据误跳),
 * 因此测位置判据时要给一个**已完成=false 的当前行**,让它走到位置判据那一支。 */
function scopeWithCurrentRow(chapterId) {
  const doc = catalogDoc([{ id: chapterId, title: '当前课', done: false }]);
  return makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId },
      { doc, chapterId },
    ],
  });
}

console.log('\n=== 1. 位置判据:已看完的视频必须被判定为已完成 ===');
{
  const sc = scopeWithCurrentRow('1000');
  const v = fakeVideo({ duration: 765, currentTime: 764 });
  const r = sc.detectCompleted(v);
  check('currentTime/duration = 99.9% → 判定完成', r !== null, JSON.stringify(r));
  check('reason 提到播放位置', r && /播放位置/.test(r.reason), r && r.reason);
}

console.log('\n=== 2. 位置判据的边界:不该误判的情况 ===');
{
  const cases = [
    ['刚开头 (0/600)', { duration: 600, currentTime: 0 }, false],
    ['半途 (300/600)', { duration: 600, currentTime: 300 }, false],
    ['差一点 (580/600 = 96.7%)', { duration: 600, currentTime: 580 }, false],
    ['刚好 98% (588/600)', { duration: 600, currentTime: 588 }, true],
    ['末尾 (600/600)', { duration: 600, currentTime: 600 }, true],
    ['duration=NaN 时不得误判', { duration: NaN, currentTime: 0 }, false],
    ['duration=Infinity 时不得误判', { duration: Infinity, currentTime: 999 }, false],
    ['短视频 (5/5) 不判完成,避免误杀', { duration: 5, currentTime: 5 }, false],
  ];
  for (const [name, v, expectDone] of cases) {
    const sc = scopeWithCurrentRow('1000');
    const r = sc.detectCompleted(v);
    check(name, (r !== null) === expectDone, `got=${r ? r.reason : 'null'}`);
  }

  /* 新增保险的验证:定位不到章节行时,即使播放位置在末尾也不得跳过。
   * 这是"宁可播,不可误跳"的落地 —— 早期版本允许位置判据独立触发跳过,
   * 万一 duration/currentTime 异常(例如站点保留了旧进度),就会无凭无据地跳集。 */
  const scNoRow = makeScope({ frames: [{ doc: emptyDoc(), self: true }] });
  const rNoRow = scNoRow.detectCompleted(fakeVideo({ duration: 600, currentTime: 600 }));
  check('定位不到章节行时,位置在末尾也不跳过', rNoRow === null, JSON.stringify(rNoRow));
  check('依据标记为 no-row',
        scNoRow.S.lastCompletionCheck && scNoRow.S.lastCompletionCheck.how === 'no-row',
        JSON.stringify(scNoRow.S.lastCompletionCheck));
}

/** 空 document:不含任何章节行(模拟"播放器 frame 自己看不到章节树")。 */
function emptyDoc() {
  const d = mkNode('div', '', []);
  d.querySelectorAll = () => [];
  d.getElementById = () => null;
  d.querySelector = () => null;
  return d;
}

console.log('\n=== 3. 精确匹配:用 chapterId 命中"当前这节课"那一行 ===');
{
  /* 真机键:上层学生页 URL 的 chapterId ↔ 行 id="cur<chapterId>"(**一一对应**)。
   *
   * 下面用的是**示例编号**(9001xxxxxx),不是任何真实课程的对象 id ——
   * 真实 id 与课程名属于个人课程信息,不进仓库。
   * 测试只关心"能不能精确命中当前那一行",编号取什么值不影响结论。 */
  const doc = catalogDoc([
    { id: '9001000001', title: '1.1 示例章节一', done: true },
    { id: '9001000002', title: '2.1 示例章节二', done: true },
    { id: '9001000003', title: '2.2 示例章节三', done: false },
  ]);
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId: '9001000002' },   // 当前播的是 2.1
      { doc, chapterId: '9001000002' },
    ],
  });
  const r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('当前课已完成 → 判定跳过', r !== null, JSON.stringify(r));
  check('reason 提到"当前课已完成"', r && /当前课已完成/.test(r.reason), r && r.reason);
  check('reason 含匹配方式 chapterId', r && /chapterId/.test(r.reason), r && r.reason);
  check('reason 含命中的行 id', r && /cur9001000002/.test(r.reason), r && r.reason);
}

console.log('\n=== 4. 关键反例:当前课未完成时,即使别行已完成也不能跳 ===');
{
  /* 这正是"扫到任意一行已完成就跳过"会犯的错 —— 必须不能跳。 */
  const doc = catalogDoc([
    { id: '9001000001', title: '1.1 示例章节一', done: true },
    { id: '9001000002', title: '2.1 示例章节二', done: true },
    { id: '9001000003', title: '2.2 示例章节三', done: false },
  ]);
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId: '9001000003' },   // 当前是未完成的 2.2
      { doc, chapterId: '9001000003' },
    ],
  });
  const r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('当前课未完成 → 不跳过(即使有 2 行已完成)', r === null, JSON.stringify(r));
  check('留下了判定依据供排障', sc.S.lastCompletionCheck != null,
        JSON.stringify(sc.S.lastCompletionCheck));
}

console.log('\n=== 5. 反向判据:有"待完成任务点"时不得判为完成 ===');
{
  /* 真机里未完成的课带 input.jobUnfinishCount。若出现"有完成图标但仍有任务点"
   * 的数据冲突,必须以"有任务点"为准 —— 宁可播,不可误跳。 */
  const doc = catalogDoc([
    { id: '9001000004', title: '2.4 示例章节四', done: true, pending: 2 },
  ]);
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId: '9001000004' },
      { doc, chapterId: '9001000004' },
    ],
  });
  const r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('冲突时以"待完成任务点"为准 → 不跳过', r === null, JSON.stringify(r));
  check('依据里说明了冲突原因',
        sc.S.lastCompletionCheck && /待完成任务点/.test(sc.S.lastCompletionCheck.evidence),
        sc.S.lastCompletionCheck && sc.S.lastCompletionCheck.evidence);
}

console.log('\n=== 6. 安全退化:定位不到行时一律判为"未完成" ===');
{
  // A:章节树里没有当前 chapterId 对应的行(树懒加载 / id 变了)
  const doc = catalogDoc([{ id: '9999999999', title: '别的课', done: true }]);
  const scA = makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId: '9001000002' },
      { doc, chapterId: '9001000002' },
    ],
  });
  check('chapterId 匹配不上 → 不跳过',
        scA.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 })) === null,
        JSON.stringify(scA.S.lastCompletionCheck));

  // B:所有层都拿不到 chapterId
  const scB = makeScope({ frames: [{ doc: emptyDoc(), self: true }] });
  const rB = scB.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('拿不到 chapterId → 不跳过', rB === null, JSON.stringify(rB));
  check('依据标记为 no-row',
        scB.S.lastCompletionCheck && scB.S.lastCompletionCheck.how === 'no-row',
        JSON.stringify(scB.S.lastCompletionCheck));
}

console.log('\n=== 7. 备用判据:用站点的 .posCatalog_active 标记 ===');
{
  /* chapterId 失效时(站点改版)退化为用站点自己的当前行高亮类。
   * 真机实测该类全页仅出现 1 次,是可靠备用信号。 */
  const doc = catalogDoc([
    { id: '9001000001', title: '1.1 示例章节一', done: true },
    { id: '9001000002', title: '2.1 示例章节二', done: true, active: true },
    { id: '9001000003', title: '2.2 示例章节三', done: false },
  ]);
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true, chapterId: '0000000000' },   // 故意匹配不上
      { doc, chapterId: '0000000000' },
    ],
  });
  const r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('chapterId 失效时靠 active 类仍能命中', r !== null, JSON.stringify(r));
  check('reason 标明依据是 active-class', r && /active-class/.test(r.reason), r && r.reason);
}

console.log('\n=== 8. 跨 frame:章节树在祖先层时也要能找到 ===');
{
  const parentDoc = catalogDoc([{ id: '9001000002', title: '2.1 示例章节二', done: true }]);
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true },                      // 播放器 frame 看不到章节树
      { doc: parentDoc, chapterId: '9001000002' },
    ],
  });
  const r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 }));
  check('在 parent 层命中', r !== null, JSON.stringify(r));
  check('reason 标出 parent', r && /parent/.test(r.reason), r && r.reason);
}

console.log('\n=== 9. 跨域 frame 必须被跳过而不是抛异常 ===');
{
  const sc = makeScope({
    frames: [
      { doc: mkNode('div', '', []), self: true },
      { crossOrigin: true },
    ],
  });
  let threw = false;
  let r = null;
  try { r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 })); } catch { threw = true; }
  check('不抛异常', !threw);
  check('跨域时不误判为完成', r === null, JSON.stringify(r));
}

console.log('\n=== 9. 跨域 frame 必须被跳过而不是抛异常 ===');
{
  const sc = makeScope({
    frames: [
      { doc: emptyDoc(), self: true },
      { crossOrigin: true },
    ],
  });
  let threw = false;
  let r = null;
  try { r = sc.detectCompleted(fakeVideo({ duration: 600, currentTime: 0 })); } catch { threw = true; }
  check('不抛异常', !threw);
  check('跨域时不误判为完成', r === null, JSON.stringify(r));
}

console.log('\n=== 10. 当前节点 id 提取(来自播放器 URL) ===');
{
  const sc = makeScope();
  const id = sc.currentLessonId();
  check('从 URL 提取 knowledgeid', id === 'abc123', 'got=' + id);
}

console.log('\n=== 11. 无视频时不得崩 ===');
{
  const sc = makeScope();
  let threw = false;
  try { sc.detectCompleted(null); } catch { threw = true; }
  check('detectCompleted(null) 安全返回', !threw && sc.detectCompleted(null) === null);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

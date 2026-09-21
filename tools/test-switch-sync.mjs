/* tools/test-switch-sync.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:开关的跨 frame 同步(v2.5)。
 *
 * 为什么必须有这一条:
 *   真机日志里出现过这样一幕 —— 用户在面板上关掉开关,
 *   日志明确写了「开关已关闭:停止所有自动化」,可**一秒后**别的 frame
 *   照样"当前节点不是视频 → 跳过"并真的把页面点走了。
 *
 *   原因:开关只是**本 frame 内存里的一个布尔值**。写进 chrome.storage.local
 *   之后没有任何 frame 去监听变化,于是别的 frame 一直以为自己还开着。
 *
 *   这类 bug 的特点是:**主 frame 一切正常、日志也"如实"写了已关闭**,
 *   出问题的恰恰是看不见的那些 frame。所以必须单独测:
 *   ① 值没变时**不许**重复 setEnabled(否则写存储 → 触发 onChanged → 再写,来回震荡);
 *   ② 值变了必须**恰好**同步一次;
 *   ③ 只认开关这一个键,别的存储变化(面板偏好等)不许误触发。
 *
 * 抽取方式与其它行为测试一致:锚点 + 大括号配平,锚点变了会直接报错。
 */

import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + '  → ' + detail); }
};

function extractFunction(src, headerLine) {
  const start = src.indexOf(headerLine);
  if (start < 0) return { ok: false, error: `未找到锚点: ${headerLine}` };
  const i = src.indexOf('{', start);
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

console.log('\n=== 0. 从 content.js 原文抽取同步实现 ===');
const ANCHORS = {
  readEnabledFromChange: 'function readEnabledFromChange(changes) {',
  applyExternalEnabled: 'function applyExternalEnabled(on, from) {',
};
const extracted = {};
let ok = true;
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { ok = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('同步函数抽取成功', ok, '源文件结构可能已变,请更新测试锚点');
if (!ok) process.exit(1);

const keyMatch = /STORAGE_KEY_ENABLED\s*=\s*'([^']+)'/.exec(SRC);
check('能从源文件读到开关的存储键名', !!keyMatch);
const ENABLED_KEY = keyMatch ? keyMatch[1] : 'autoplayEnabled';
if (!keyMatch) process.exit(1);

/** 造一个作用域:记录 setEnabled 的调用,便于断言"恰好一次"。 */
function makeScope({ enabled = false } = {}) {
  const S = { enabled, state: 'INIT' };
  const calls = [];
  const logLines = [];
  const setEnabled = (on) => { calls.push(on); S.enabled = on; };
  const log = (m) => logLines.push(String(m));
  const code = `
    ${extracted.readEnabledFromChange}
    ${extracted.applyExternalEnabled}
    return { readEnabledFromChange, applyExternalEnabled };
  `;
  const factory = new Function('S', 'log', 'setEnabled', 'STORAGE_KEY_ENABLED', code);
  const api = factory(S, log, setEnabled, ENABLED_KEY);
  api.S = S;
  api.calls = calls;
  api.logLines = logLines;
  return api;
}

/* ==================== 1. 变化值的解析 ==================== */
console.log('\n=== 1. 只认开关这一个键,其余一律忽略 ===');
{
  const sc = makeScope();
  const cases = [
    [{ [ENABLED_KEY]: { newValue: true } }, true, '开关变 true'],
    [{ [ENABLED_KEY]: { newValue: false } }, false, '开关变 false'],
    [{ [ENABLED_KEY]: { newValue: 'true' } }, false, '字符串 "true" 不算开(只认布尔,失败即安全)'],
    [{ [ENABLED_KEY]: { newValue: undefined } }, false, 'undefined 视为关'],
    [{ panelAlpha: { newValue: 0.5 } }, undefined, '面板不透明度变化 → 忽略'],
    [{ logOpen: { newValue: true } }, undefined, '日志折叠变化 → 忽略'],
    [{}, undefined, '空变化对象 → 忽略'],
    [null, undefined, 'null → 忽略'],
    [undefined, undefined, 'undefined → 忽略'],
    [{ [ENABLED_KEY]: {} }, undefined, '没有 newValue 字段 → 忽略(不是真变化)'],
  ];
  for (const [changes, want, name] of cases) {
    const got = sc.readEnabledFromChange(changes);
    check(name, got === want, `得到 ${JSON.stringify(got)},期望 ${JSON.stringify(want)}`);
  }
}

/* ==================== 2. 应用变化:恰好一次 + 幂等 ==================== */
console.log('\n=== 2. 值变了同步一次;值没变一次都不许多做 ===');
{
  const sc = makeScope({ enabled: true });
  const changed = sc.applyExternalEnabled(false, '测试');
  check('开着收到"关闭" → 真的同步了', changed === true && sc.S.enabled === false);
  check('setEnabled 恰好被调用一次', sc.calls.length === 1 && sc.calls[0] === false,
        JSON.stringify(sc.calls));
  check('日志说明了来源与方向', /开关被其它页面改动:关闭/.test(sc.logLines.join(' ')),
        sc.logLines.join(' | '));

  /* 关键:同一个"关闭"事件再来几次(多 frame 都会收到 onChanged),
   * 本 frame 不许反复 setEnabled —— 否则每次都要写一次存储,
   * 而写存储又会触发 onChanged,形成来回震荡。 */
  const before = sc.calls.length;
  const again1 = sc.applyExternalEnabled(false, '重复事件');
  const again2 = sc.applyExternalEnabled(false, '重复事件');
  check('重复收到相同值 → 不重复同步', again1 === false && again2 === false &&
        sc.calls.length === before, `调用次数 ${sc.calls.length}`);
  check('重复事件也不刷日志', sc.logLines.length === 1, sc.logLines.join(' | '));
}

console.log('\n=== 3. 反向:关着收到"开启"也要跟随 ===');
{
  const sc = makeScope({ enabled: false });
  const changed = sc.applyExternalEnabled(true, '测试');
  check('关着收到"开启" → 同步开启', changed === true && sc.S.enabled === true);
  check('日志方向正确', /开关被其它页面改动:开启/.test(sc.logLines.join(' ')));
  /* 注意:这里必须用**同一个** scope 验证返回值与实际状态 ——
   * 第一版写成两个独立 scope,第二个根本没被调用过,断言必然失败(测试自身的 bug)。 */
  const scBad = makeScope({ enabled: true });
  const changedBad = scBad.applyExternalEnabled('yes', '测试');
  check('非布尔值一律按关闭处理',
        changedBad === true && scBad.S.enabled === false,
        `返回值 ${changedBad},状态 ${scBad.S.enabled} —— "yes" 这种真值不该被当成开启`);
}

console.log('\n=== 4. 真机事故回放:一个 frame 关掉,其它 frame 必须跟着停 ===');
{
  /* 2026-09 日志:16:42:58 [video] 关了开关,
   * 16:42:59 [index.html] / [blank] / [doHomeWork] 还在跳过并点走页面。 */
  const frames = ['video', 'index.html', 'blank', 'doHomeWork', 'cards'];
  const scopes = frames.map(() => makeScope({ enabled: true }));
  // 用户在 video frame 上按下关闭 → 该 frame 写存储 → 所有 frame 收到 onChanged
  const change = { [ENABLED_KEY]: { oldValue: true, newValue: false } };
  const applied = scopes.map((sc) => sc.applyExternalEnabled(sc.readEnabledFromChange(change), 'onChanged'));
  check('全部 5 个 frame 都同步到了关闭', scopes.every((sc) => sc.S.enabled === false),
        scopes.map((sc) => sc.S.enabled).join(','));
  check('每个 frame 恰好同步一次', applied.every((x) => x === true) &&
        scopes.every((sc) => sc.calls.length === 1));
  check('每个 frame 都留了日志(便于排障)',
        scopes.every((sc) => /开关被其它页面改动:关闭/.test(sc.logLines.join(' '))));
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

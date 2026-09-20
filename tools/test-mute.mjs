/* tools/test-mute.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:静音选择(v2.4)。
 *
 * 为什么必须测:这个功能模块有一条**很容易被改错的纪律** ——
 * 用户没选过的时候(null),程序**一个字节都不许碰** muted 属性。
 * 一旦有人"顺手"把默认值写成 false,后果有两层:
 *   1. 老用户的行为被悄悄改变(他们从没要求过静音相关的操作);
 *   2. 更现实的是:浏览器普遍只允许**静音的视频**自动播放,
 *      强行取消静音可能让 play() 被拒绝 → 视频根本起不来。
 * 也就是"一个新功能把原有功能弄坏了",而这类错误在结构测试里看不出来。
 *
 * 因此这里从 content.js **原文抽取** applyMute / parseMuteChoice,
 * 配一个会记录"有没有被写入"的假 video 元素,逐条验证语义。
 * 抽取方式与 test-skip-completed.mjs 一致;锚点变了会直接报抽取失败。
 */

import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + '  → ' + detail); }
};

/* ==================== 1. 抽取真实实现 ==================== */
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

const ANCHORS = {
  parseMuteChoice: 'function parseMuteChoice(raw) {',
  applyMute: 'function applyMute(why) {',
  setMuteChoice: 'function setMuteChoice(choice) {',
};
const extracted = {};
let ok = true;
console.log('\n=== 0. 从 content.js 原文抽取静音实现 ===');
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { ok = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('静音函数抽取成功', ok, '源文件结构可能已变,请更新测试锚点');
if (!ok) process.exit(1);

/* 存储键名也从源文件读,避免"改了源而测试还在用旧键名"。 */
const keyMatch = /STORAGE_KEY_MUTE\s*=\s*'([^']+)'/.exec(SRC);
check('能从源文件读到静音存储键名', !!keyMatch, '未找到 STORAGE_KEY_MUTE');
const STORAGE_KEY_MUTE = keyMatch ? keyMatch[1] : 'muteChoice';
if (!keyMatch) process.exit(1);

/* ==================== 2. 假 video:记录每一次属性写入 ==================== */
/**
 * writes 记录**所有**写入尝试(用来证明"没选过时一次都没写");
 * lock=true 时模拟"站点锁定了 muted":写进去也会被改回 false ——
 * 用于验证"写后校验失败必须如实报告、不能假装成功"。
 */
function makeVideo({ muted = false, lock = false, throwOnSet = false } = {}) {
  const v = { _muted: muted, writes: [] };
  Object.defineProperty(v, 'muted', {
    get() { return v._muted; },
    set(x) {
      v.writes.push(x);
      if (throwOnSet) throw new Error('站点拒绝设置 muted');
      v._muted = lock ? false : x;      // 站点锁定 → 无论写什么都变回 false
    },
  });
  return v;
}

/** 构造运行作用域:注入假 S / chrome / log / renderPanel。 */
function makeScope({ video = null, choice = null, storageFail = false } = {}) {
  const S = { video, muteChoice: choice, appliedMute: null, muteDriftLogged: false };
  const logLines = [];
  const saved = {};
  const chrome = {
    storage: {
      local: {
        set(obj) {
          if (storageFail) throw new Error('存储不可用');
          Object.assign(saved, obj);
        },
      },
    },
  };
  const code = `
    ${extracted.parseMuteChoice}
    ${extracted.applyMute}
    ${extracted.setMuteChoice}
    return { parseMuteChoice, applyMute, setMuteChoice, S, logLines, saved };
  `;
  const factory = new Function('S', 'log', 'renderPanel', 'chrome', 'STORAGE_KEY_MUTE',
                               'logLines', 'saved', code);
  const api = factory(S, (m) => logLines.push(String(m)), () => {}, chrome, STORAGE_KEY_MUTE,
                      logLines, saved);
  api.S = S;
  return api;
}

/* ==================== 3. 三态解析 ==================== */
console.log('\n=== 1. 存储值 → 三态(未选择必须与"不静音"区分开) ===');
{
  const sc = makeScope();
  const cases = [
    [undefined, null, '键不存在 → 未选择'],
    [null, null, 'null → 未选择'],
    ['', null, '空串 → 未选择'],
    ['auto', null, 'auto → 未选择'],
    [true, true, '布尔 true → 静音'],
    [false, false, '布尔 false → 不静音(不能当成未选择!)'],
    ['mute', true, '字符串 mute → 静音'],
    ['sound', false, '字符串 sound → 不静音'],
    ['on', true, 'on → 静音'],
    ['off', false, 'off → 不静音'],
    ['乱写的值', null, '无法识别 → 按未选择(不干预最安全)'],
  ];
  for (const [raw, want, name] of cases) {
    const got = sc.parseMuteChoice(raw);
    check(name, got === want, `输入 ${JSON.stringify(raw)} → ${JSON.stringify(got)},期望 ${JSON.stringify(want)}`);
  }
  /* 这条是本次设计的红线:false 与 null 绝不能混为一谈 */
  check('false 与 null 是两个不同的状态',
        sc.parseMuteChoice(false) === false && sc.parseMuteChoice(null) === null,
        '混为一谈 → 用户选"不静音"会被静默忽略');
}

/* ==================== 4. applyMute 的核心语义 ==================== */
console.log('\n=== 2. 未选择时:绝不碰 muted(最重要的一条) ===');
{
  const v = makeVideo({ muted: false });
  const sc = makeScope({ video: v, choice: null });
  const r = sc.applyMute('测试');
  check('返回 null 表示"未干预"', r === null, String(r));
  check('**一次写入都没有发生**', v.writes.length === 0,
        `发生了 ${v.writes.length} 次写入 —— 等于替用户改了设置`);
  check('muted 保持原样', v.muted === false);

  /* 反向:即使页面初始是静音的,也不能被"顺手取消静音"
   *（强行取消静音可能让浏览器拒绝自动播放） */
  const v2 = makeVideo({ muted: true });
  const sc2 = makeScope({ video: v2, choice: null });
  sc2.applyMute('测试');
  check('页面本来是静音时也不去取消静音', v2.writes.length === 0 && v2.muted === true,
        '擅自取消静音 → 可能触发浏览器自动播放限制,视频起不来');
}

console.log('\n=== 3. 明确选择后:写到目标状态并校验 ===');
{
  const v = makeVideo({ muted: false });
  const sc = makeScope({ video: v, choice: true });
  const r = sc.applyMute('用户选择');
  check('选"静音" → muted=true', r === true && v.muted === true, `r=${r} muted=${v.muted}`);
  check('确实写入了', v.writes.length === 1 && v.writes[0] === true, JSON.stringify(v.writes));

  const v2 = makeVideo({ muted: true });
  const sc2 = makeScope({ video: v2, choice: false });
  const r2 = sc2.applyMute('用户选择');
  check('选"不静音" → muted=false', r2 === false && v2.muted === false, `r=${r2} muted=${v2.muted}`);
}

console.log('\n=== 4. 已经是目标状态时不重复写入 ===');
{
  const v = makeVideo({ muted: true });
  const sc = makeScope({ video: v, choice: true });
  sc.applyMute('重复复核');
  check('已静音再要求静音 → 不产生写入', v.writes.length === 0, JSON.stringify(v.writes));

  /* 连续调用(看门狗每秒一次)不得把日志刷满 */
  v.writes.length = 0;
  for (let i = 0; i < 5; i++) sc.applyMute('看门狗');
  check('连续 5 次复核都不写入、不记日志',
        v.writes.length === 0 && sc.logLines.length === 0,
        `writes=${v.writes.length} logs=${sc.logLines.length}`);
}

console.log('\n=== 5. 日志只在状态真正变化时记一次 ===');
{
  const v = makeVideo({ muted: false });
  const sc = makeScope({ video: v, choice: true });
  sc.applyMute('首次');
  check('首次真正改变状态时记了日志', sc.logLines.length === 1, sc.logLines.join(' | '));
  check('日志说明了是"已静音"', /已静音/.test(sc.logLines[0] || ''), sc.logLines[0] || '');

  /* 已经是目标状态 → 不重复记录(看门狗每秒一次,不节制会把日志刷满) */
  for (let i = 0; i < 3; i++) sc.applyMute('看门狗');
  check('重复复核不再记日志', sc.logLines.length === 1, sc.logLines.join(' | '));

  /* 漂移纠正**故意**不在这里记日志:那是看门狗的职责(它只记一次,
   * 而 applyMute 每秒都会被调用)。两者分工不能重叠,否则日志会淹掉。 */
  v.muted = false;                       // 模拟被站点改回有声
  sc.applyMute('漂移复核');
  check('漂移纠正不重复记日志(交给看门狗)',
        sc.logLines.length === 1 && v.muted === true,
        `logs=${sc.logLines.length} muted=${v.muted}`);
}

console.log('\n=== 6. 写后校验失败必须如实报告(不能假装成功) ===');
{
  const v = makeVideo({ muted: false, lock: true });     // 站点锁定 muted,写不进去
  const sc = makeScope({ video: v, choice: true });
  const r = sc.applyMute('测试');
  check('锁定导致未生效 → 返回 null', r === null, `r=${r}`);
  check('muted 仍为 false', v.muted === false);
  check('明确记录了未能生效', /未生效/.test(sc.logLines.join('\n')), sc.logLines.join(' | '));
  check('没有把 appliedMute 记成成功',
        sc.S.appliedMute !== true || sc.S.appliedMute === null, String(sc.S.appliedMute));

  /* 抛异常的极端情况:必须被吞掉,不能让看门狗整个挂掉。
   * 注意初始 muted 必须与目标**不同**,否则会走"已经是目标状态"的提前返回,测不到异常路径。 */
  const v2 = makeVideo({ muted: true, throwOnSet: true });
  const sc2 = makeScope({ video: v2, choice: false });
  let threw = false;
  let r2 = null;
  try { r2 = sc2.applyMute('测试'); } catch { threw = true; }
  check('设置抛异常时不往外抛', !threw, '异常会打断看门狗循环');
  check('异常时返回 null', r2 === null, String(r2));
  check('异常被记录到日志', /静音设置失败/.test(sc2.logLines.join('\n')), sc2.logLines.join(' | '));
}

console.log('\n=== 7. 没有视频元素时安全返回 ===');
{
  const sc = makeScope({ video: null, choice: true });
  let threw = false;
  let r = null;
  try { r = sc.applyMute('无视频'); } catch { threw = true; }
  check('无视频时不抛异常且返回 null', !threw && r === null);
  const sc2 = makeScope({ video: undefined, choice: false });
  check('video 为 undefined 同样安全', sc2.applyMute('无视频') === null);
}

console.log('\n=== 8. setMuteChoice:选择要落盘,也要当场生效 ===');
{
  const v = makeVideo({ muted: false });
  const sc = makeScope({ video: v, choice: null });
  sc.setMuteChoice('mute');
  check('下拉框值 mute → choice=true', sc.S.muteChoice === true);
  check('视频当场静音', v.muted === true, `muted=${v.muted}`);
  check('选择已持久化', sc.saved[STORAGE_KEY_MUTE] === true, JSON.stringify(sc.saved));
  check('日志明确告知会保持', /切集 \/ 刷新后依然保持/.test(sc.logLines.join('\n')),
        sc.logLines.join(' | '));

  sc.setMuteChoice('sound');
  check('切回"有声" → choice=false 且当场取消静音',
        sc.S.muteChoice === false && v.muted === false, `choice=${sc.S.muteChoice} muted=${v.muted}`);
  check('持久化同步更新', sc.saved[STORAGE_KEY_MUTE] === false);

  const before = sc.S.muteChoice;
  sc.setMuteChoice('不存在的值');
  check('无效值被忽略(不改变已有选择)', sc.S.muteChoice === before,
        `choice=${sc.S.muteChoice}`);
}

console.log('\n=== 9. 没有视频时也要记住选择(下次绑定立即生效) ===');
{
  const sc = makeScope({ video: null, choice: null });
  sc.setMuteChoice('mute');
  check('无视频时仍写入存储', sc.saved[STORAGE_KEY_MUTE] === true, JSON.stringify(sc.saved));
  check('choice 已记住', sc.S.muteChoice === true);
  check('日志说明"出现视频后生效"', /出现视频后立即生效/.test(sc.logLines.join('\n')),
        sc.logLines.join(' | '));

  /* 之后绑上视频 → applyMute 应当立刻生效(模拟 bind() 里的调用) */
  const v = makeVideo({ muted: false });
  sc.S.video = v;
  const r = sc.applyMute('绑定');
  check('视频出现后立即生效', r === true && v.muted === true, `r=${r} muted=${v.muted}`);
}

console.log('\n=== 10. 存储不可用时不能影响功能本身 ===');
{
  const v = makeVideo({ muted: false });
  const sc = makeScope({ video: v, choice: null, storageFail: true });
  let threw = false;
  try { sc.setMuteChoice('mute'); } catch { threw = true; }
  check('存储报错时不抛异常', !threw, '存储故障不能把面板交互打断');
  check('当场仍然生效(只是没记住)', sc.S.muteChoice === true && v.muted === true);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

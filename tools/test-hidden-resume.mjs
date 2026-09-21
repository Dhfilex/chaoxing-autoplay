/* tools/test-hidden-resume.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:课程页在后台时,**程序自己持续把视频播下去**(v2.8)。
 *
 * 用户要求(原话):
 *   "遇到课程页在后台,超星已暂停播放,然后程序继续开始播放,
 *    这样不需要我再次回到网页或者自己再次点击开始。"
 *
 * 为什么需要它 —— 真机日志(2026-09):
 *   ```
 *   19:09:19 视频已开始播放(第 1 个绑定,0:00s 处)   ← 后台里也能播起来
 *   19:09:29 pause 事件 (ended=false, hidden=true)   ← 10 秒后站点又暂停
 *   ...之后 71 分钟视频一动不动(用户以为在刷课,其实白等)...
 *   20:20:48 页面已回到前台 —— 尝试恢复播放
 *   ```
 * 上一次(v2.7)的处理是"后台不跟站点拉锯,等回到前台再说" —— 结果就是那 71 分钟。
 * 现在改成持续自动重试,于是**节奏控制**变成关键:
 *   - 太密 → play/pause 高频空转,烧 CPU、日志爆掉;
 *   - 太稀 → 每次恢复只能播十秒左右,效率太低;
 *   - 还要能**自适应**:没进展就放慢,有进展就回到基准。
 * 这些规则都在两个纯函数里(canTryHiddenResume / nextHiddenResumeDelay),
 * 本测试就把它们钉住 —— 节奏错了是看不出来的,只能靠断言。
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

console.log('\n=== 0. 从 content.js 原文抽取节奏判定 ===');
const ANCHORS = {
  canTryHiddenResume: 'function canTryHiddenResume(now) {',
  nextHiddenResumeDelay: 'function nextHiddenResumeDelay(progressed) {',
};
const extracted = {};
let ok = true;
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { ok = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('节奏判定函数抽取成功', ok, '源文件结构可能已变,请更新测试锚点');
if (!ok) process.exit(1);

/* 常量全部从源文件读 —— 改了源而测试仍用旧值,测试就失去意义 */
const numOf = (re, what) => {
  const m = re.exec(SRC);
  if (!m) { console.log(`  ✗ 未找到常量: ${what}`); ok = false; return null; }
  return Number(m[1]);
};
const BASE = numOf(/hiddenResumeBaseMs:\s*(\d+)/, 'hiddenResumeBaseMs');
const MAX = numOf(/hiddenResumeMaxMs:\s*(\d+)/, 'hiddenResumeMaxMs');
const BACKOFF = numOf(/hiddenResumeBackoff:\s*([\d.]+)/, 'hiddenResumeBackoff');
check('节奏常量已从源文件读到', [BASE, MAX, BACKOFF].every((x) => x !== null && x > 0),
      `BASE=${BASE} MAX=${MAX} BACKOFF=${BACKOFF}`);
if (!ok || BASE === null || MAX === null || BACKOFF === null) process.exit(1);
check('基准间隔不至于太密(≥0.5 秒)', BASE >= 500,
      `基准 ${BASE}ms → play/pause 高频空转,烧 CPU 且日志爆掉;` +
      '真正防空转的是"没进展就翻倍退避"(见第 3 节的断言)');
check('基准间隔不至于太稀(≤3 秒)', BASE <= 3000,
      `基准 ${BASE}ms → 站点每 5 秒暂停一次时,死等就吃掉一半以上时间(真机日志实测)`);
check('退避上限不至于太稀(≤30 秒)', MAX <= 30000, `上限 ${MAX}ms → 每次只能播十来秒,效率太低`);

/** 假作用域:只注入这两个函数需要的状态。 */
function makeScope({ enabled = true, hiddenResume = true, paused = true, ended = false,
                     userHold = false, hasVideo = true, hidden = true, now = 0 } = {}) {
  const clock = { now };
  const S = {
    enabled, hiddenPaused: hidden, hiddenDelay: 0, hiddenLastTryAt: 0, hiddenTries: 0,
    userPausedHold: userHold, video: hasVideo ? { paused, ended, currentTime: 0 } : null,
  };
  const code = `
    const CONFIG = { hiddenResume: ${hiddenResume}, hiddenResumeBaseMs: ${BASE},
                     hiddenResumeMaxMs: ${MAX}, hiddenResumeBackoff: ${BACKOFF} };
    ${extracted.canTryHiddenResume}
    ${extracted.nextHiddenResumeDelay}
    return { canTryHiddenResume, nextHiddenResumeDelay };
  `;
  /* CONFIG 由注入代码自己声明,**不能再当 Function 参数传** ——
   * 否则重复声明直接报 SyntaxError。这个坑我在 test-pause-hold.mjs 里踩过一次,
   * 这里又踩一次,所以写下来:凡是被抽取的函数依赖某个常量,
   * 常量就在注入代码里 `const` 声明,不要走参数。 */
  const api = new Function('S', code)(S);
  api.S = S;
  api.at = (t) => { clock.now = t; };
  return api;
}

/* ==================== 1. 什么情况下才允许重试 ==================== */
console.log('\n=== 1. 允许重试的六个前提(缺一不可)===');
{
  const T = 1700000000000;
  const base = { now: T };
  check('正常:后台 + 视频暂停 → 允许', makeScope(base).canTryHiddenResume(T) === true);
  check('开关关闭 → 不允许', makeScope({ ...base, enabled: false }).canTryHiddenResume(T) === false);
  check('功能被配置关掉 → 不允许', makeScope({ ...base, hiddenResume: false }).canTryHiddenResume(T) === false);
  check('不在"后台暂停"状态 → 不允许', makeScope({ ...base, hidden: false }).canTryHiddenResume(T) === false);
  check('没有视频元素 → 不允许', makeScope({ ...base, hasVideo: false }).canTryHiddenResume(T) === false);
  check('视频已结束 → 不允许', makeScope({ ...base, ended: true }).canTryHiddenResume(T) === false);
  check('视频已经在播 → 不需要重试', makeScope({ ...base, paused: false }).canTryHiddenResume(T) === false);
  check('用户自己按的暂停 → 一律让路', makeScope({ ...base, userHold: true }).canTryHiddenResume(T) === false,
        '用户暂停优先级最高(v2.6 的约定不能被后台功能破坏)');
}

/* ==================== 2. 限流:两次尝试之间必须有间隔 ==================== */
console.log('\n=== 2. 限流:不许 play/pause 高频空转 ===');
{
  const T = 1700000000000;
  const sc = makeScope({ now: T });
  check('第一次允许', sc.canTryHiddenResume(T) === true);
  sc.S.hiddenLastTryAt = T;
  check('紧接着再来一次 → 拒绝(还没到间隔)', sc.canTryHiddenResume(T + 100) === false,
        '不限流 → 每毫秒一次 play(),CPU 空转、日志爆掉');
  check(`等满基准间隔(${BASE}ms)后允许`, sc.canTryHiddenResume(T + BASE) === true);
  sc.S.hiddenDelay = MAX;
  check(`退避到上限后,要等 ${MAX}ms 才允许`, sc.canTryHiddenResume(T + BASE + 100) === false &&
        sc.canTryHiddenResume(T + MAX) === true);
}

/* ==================== 3. 自适应退避:有进展就快,没进展就慢 ==================== */
console.log('\n=== 3. 自适应:重试有用就保持节奏,没用就放慢 ===');
{
  const sc = makeScope();
  check(`首次使用基准间隔(${BASE}ms)`, sc.nextHiddenResumeDelay(false) === BASE);
  const second = sc.nextHiddenResumeDelay(false);
  check('连续无进展 → 按倍数放大', second > BASE && second === Math.round(BASE * BACKOFF),
        `第二次得到 ${second}`);
  let d = second;
  for (let i = 0; i < 20; i++) d = sc.nextHiddenResumeDelay(false);
  check(`无进展时不会超过上限(${MAX}ms)`, d === MAX, `实际 ${d}`);

  check('一旦有进展 → 立刻回到基准(不惩罚有效重试)', sc.nextHiddenResumeDelay(true) === BASE);
  const after = sc.nextHiddenResumeDelay(false);
  check('有进展之后再无进展 → 从基准重新放大', after === Math.round(BASE * BACKOFF));
}

/* ==================== 4. 真机场景回放:19:09:19 → 19:09:29 ==================== */
console.log('\n=== 4. 回放真机场景:每次恢复能播约 10 秒 ===');
{
  /* 日志事实:19:09:19 我们恢复成功 → 播到 19:09:29 被站点暂停(约 10 秒)。
   * 期望:这种"有进展"的循环里,间隔应稳定在基准(2 秒),
   * 于是每 10 秒的播放只损失 2 秒 → 后台播放效率约 83%。 */
  const T = 1700000000000;
  const sc = makeScope({ now: T });
  let t = T;
  const delays = [];
  for (let cycle = 0; cycle < 5; cycle++) {
    // 恢复被允许 → 播 10 秒(有进展)→ 被暂停 → 下一次重试
    sc.S.hiddenLastTryAt = t;
    const progressed = true;                 // 每轮都真的播了 10 秒
    delays.push(sc.nextHiddenResumeDelay(progressed));
    t += 10000;                              // 播 10 秒后被站点再次暂停
  }
  check('每轮都有进展时,间隔始终是基准(不放大)', delays.every((d) => d === BASE), delays.join(','));
  check('后台播放效率 = 10s / (10s + 2s) ≈ 83%', (10000 / (10000 + BASE)) > 0.8,
        `实际 ${Math.round((10000 / (10000 + BASE)) * 100)}%`);

  /* 反向:重试根本没用(站点立刻再暂停)→ 应当快速退避,别把 CPU 烧光。
   * 步数由常量推导,不写死 —— 否则一改基准间隔,这条断言就会以"4 次"为前提下失效
   * (v2.10 把基准从 2 秒降到 1 秒时就撞上了)。 */
  const sc2 = makeScope({ now: T });
  const needCalls = Math.ceil(Math.log2(MAX / BASE)) + 1;
  const noProgress = [];
  for (let i = 0; i < needCalls; i++) noProgress.push(sc2.nextHiddenResumeDelay(false));
  check(`完全无进展时迅速退避(${needCalls} 次内到上限)`,
        noProgress[noProgress.length - 1] === MAX,
        `${noProgress.join(',')}(BASE=${BASE} MAX=${MAX})`);
}

/* ==================== 5. 用户暂停的优先级不被破坏 ==================== */
console.log('\n=== 5. 你自己按的暂停,后台功能不许推翻 ===');
{
  const T = 1700000000000;
  const sc = makeScope({ now: T, userHold: true });
  let allowed = false;
  for (let t = 0; t < 600000; t += 1000) {          // 模拟 10 分钟里的每一次看门狗 tick
    if (sc.canTryHiddenResume(T + t)) { allowed = true; break; }
    sc.S.hiddenLastTryAt = T + t;
  }
  check('10 分钟内一次都不允许(用户暂停优先)', allowed === false,
        '后台重试把用户按下的暂停抢回去 → 与 v2.6 的承诺冲突');
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

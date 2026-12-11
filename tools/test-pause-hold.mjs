/* tools/test-pause-hold.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:**用户手动暂停必须一直被尊重**(v2.6,方案 A)。
 *
 * 由来(真机日志 2026-09,原样引用):
 *   ```
 *   16:58:37 检测到用户暂停意图(点击页面)—— 不再自动恢复
 *   16:58:37 pause 事件 (ended=false)
 *   16:58:41 pause 事件 (ended=true)        ← 暂停若真生效,视频不可能自己走到末尾
 *   16:58:41 ended 事件: currentTime=8:50 duration=8:50
 *   ```
 *   结论:那句"不再自动恢复"**是假的**。两处根因:
 *     ① **看门狗每秒调用的 ensureStarted() 压根不看这个标记** —— 它只看 S.enabled,
 *        发现视频暂停就 doPlay(),用户的暂停 1 秒内被抢回去;
 *     ② 标记本身 5 秒后自动过期。
 *
 * 因此 v2.6 把"能不能自动恢复播放"收成**唯一一个判据** `canAutoResume()`,
 * 所有想让它重新播起来的路径都必须先问它。本测试就钉住这个契约:
 *   - 用户暂停后 → **任何**自动恢复路径都必须被否掉,而且**不设时限**;
 *   - 解除的唯一正常途径是"视频重新播起来"(playing);
 *   - 停用/开关重开/换节点时状态要清干净;
 *   - 归因窗口只影响"这次暂停算不算用户干的",不影响"停住多久"。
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

console.log('\n=== 0. 从 content.js 原文抽取暂停判定 ===');
const ANCHORS = {
  isUserPauseIntent: 'function isUserPauseIntent(now) {',
  canAutoResume: 'function canAutoResume(now) {',
  setUserPauseHold: 'function setUserPauseHold(now) {',
  clearUserPauseHold: 'function clearUserPauseHold(why) {',
  pauseHoldReason: 'function pauseHoldReason() {',
};
const extracted = {};
let ok = true;
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { ok = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('暂停判定函数抽取成功', ok, '源文件结构可能已变,请更新测试锚点');
if (!ok) process.exit(1);

const attribMatch = /userPauseAttribMs:\s*(\d+)/.exec(SRC);
check('能从源文件读到归因窗口常量', !!attribMatch);
const ATTRIB = attribMatch ? Number(attribMatch[1]) : 2000;
if (!attribMatch) process.exit(1);

/** 作用域:假 S + 可控时钟。 */
function makeScope({ enabled = true, hold = false, pausedAt = 0, now = 0 } = {}) {
  const clock = { now };
  const FakeDate = { now: () => clock.now };
  const S = { enabled, userPausedHold: hold, userPausedAt: pausedAt, state: 'PLAYING' };
  const logLines = [];
  const code = `
    const CONFIG = { userPauseAttribMs: ${ATTRIB} };
    ${extracted.isUserPauseIntent}
    const ownsPlaylistTurn = () => true;
    ${extracted.canAutoResume}
    ${extracted.setUserPauseHold}
    ${extracted.clearUserPauseHold}
    ${extracted.pauseHoldReason}
    return { isUserPauseIntent, canAutoResume, setUserPauseHold, clearUserPauseHold, pauseHoldReason };
  `;
  /* 注意:CONFIG 由注入代码自己声明(里面有 userPauseAttribMs),
   * 因此**不能**再当成 Function 参数传进去 —— 那会变成重复声明(第一次写就踩了)。 */
  const factory = new Function('S', 'log', 'Date', code);
  const api = factory(S, (m) => logLines.push(String(m)), FakeDate);
  api.S = S;
  api.logLines = logLines;
  api.at = (t) => { clock.now = t; };
  return api;
}

/* ==================== 1. 归因窗口:短,而且只用于归因 ==================== */
console.log('\n=== 1. 归因窗口(判断"这次暂停是不是你按的")===');
{
  const T0 = 1700000000000;
  const sc = makeScope({ pausedAt: 0, now: T0 });
  check('从未点过页面 → 不归因于用户', sc.isUserPauseIntent(T0) === false);
  const sc2 = makeScope({ pausedAt: T0, now: T0 + 300 });
  check('点击后 300ms 内的暂停 → 归因于用户', sc2.isUserPauseIntent(T0 + 300) === true);
  check(`归因窗口边界(${ATTRIB}ms)内 → 算`, sc2.isUserPauseIntent(T0 + ATTRIB) === true);
  check(`超出窗口(${ATTRIB + 1}ms)→ 不算`, sc2.isUserPauseIntent(T0 + ATTRIB + 1) === false,
        '窗口必须短,否则站点自己的暂停也会被算到用户头上');
}

/* ==================== 2. 核心契约:用户暂停后不许自动恢复 ==================== */
console.log('\n=== 2. 用户暂停后,**任何**自动恢复路径都必须被否掉 ===');
{
  const T0 = 1700000000000;
  /* 模拟真机那一刻:用户点了页面(归因时刻 T0),紧接着 pause 事件 → 置持久标记 */
  const sc = makeScope({ pausedAt: T0, now: T0 + 200 });
  const changed = sc.setUserPauseHold(T0 + 200);
  check('置位成功并返回"有变化"', changed === true);
  check('状态切到 USER_PAUSED(面板据此显示"按你的暂停停住")', sc.S.state === 'USER_PAUSED');
  check('日志说清了"不会自动恢复"以及怎么继续',
        /不会自动恢复/.test(sc.logLines.join(' ')) && /点播放器/.test(sc.logLines.join(' ')),
        sc.logLines.join(' | '));

  /* 关键:不管过多久都不能恢复 —— 这正是 v2.5"5 秒后照样恢复"要修掉的 */
  for (const dt of [0, 500, 1000, 5000, 60000, 3600000]) {
    check(`过了 ${dt}ms 后仍然不允许自动恢复`,
          sc.canAutoResume(T0 + dt) === false,
          '有时间限制 → 用户的暂停迟早会被抢回去(真机事故就是这样)');
  }
  check('面板文案给出继续方法', /点播放器继续/.test(sc.pauseHoldReason()), sc.pauseHoldReason());

  /* 幂等:重复置位不重复写日志 */
  const before = sc.logLines.length;
  const again = sc.setUserPauseHold(T0 + 6000);
  check('重复置位返回 false 且不重复记日志',
        again === false && sc.logLines.length === before, sc.logLines.join(' | '));
}

console.log('\n=== 3. 解除的唯一正常途径:视频重新播起来(playing)===');
{
  const T0 = 1700000000000;
  const sc = makeScope({ pausedAt: T0, now: T0 + 200, hold: true });
  const cleared = sc.clearUserPauseHold('playing');
  check('解除成功并返回"有变化"', cleared === true);
  check('标记与归因时刻一起清干净', sc.S.userPausedHold === false && sc.S.userPausedAt === 0,
        `hold=${sc.S.userPausedHold} at=${sc.S.userPausedAt}`);
  check('日志说明自动化恢复', /退出"按你的暂停停住"/.test(sc.logLines.join(' ')), sc.logLines.join(' | '));
  check('解除后允许自动恢复', sc.canAutoResume(T0 + 5000) === true);
  check('重复解除返回 false', sc.clearUserPauseHold('playing') === false);
}

console.log('\n=== 4. 没被归因成用户的暂停,仍然要自动恢复(别修过头)===');
{
  const T0 = 1700000000000;
  /* 站点自己暂停:用户很久没点过页面(归因时刻为 0 或早已过期)→ 应当恢复 */
  const sc = makeScope({ pausedAt: 0, now: T0 });
  check('没有归因时刻 → 允许自动恢复(站点暂停要救回来)', sc.canAutoResume(T0) === true);

  const sc2 = makeScope({ pausedAt: T0, now: T0 + ATTRIB + 1 });
  check('归因时刻已过期 → 允许自动恢复',
        sc2.canAutoResume(T0 + ATTRIB + 1) === true,
        '窗口过后仍拦住 → 站点自己的暂停永远救不回来,自动化会卡死');

  const sc3 = makeScope({ pausedAt: T0, now: T0 + 100 });
  check('归因窗口内 → 暂不恢复(给 pause 事件一点时间送达)', sc3.canAutoResume(T0 + 100) === false);
}

console.log('\n=== 5. 停用状态:任何路径都不许自动恢复 ===');
{
  const T0 = 1700000000000;
  const sc = makeScope({ enabled: false, pausedAt: 0, now: T0 });
  check('停用 → 不允许自动恢复', sc.canAutoResume(T0) === false);
  const sc2 = makeScope({ enabled: false, pausedAt: T0, now: T0 + 100, hold: true });
  check('停用 + 用户暂停 → 同样不允许', sc2.canAutoResume(T0 + 100) === false);
}

console.log('\n=== 6. 真机事故回放:16:58:37 → 16:58:41 ===');
{
  /* 按日志的时间戳回放:
   *   T=0ms    用户点了页面(视频正在播放)
   *   T=0ms    pause 事件 → 应归因于用户 → 置持久标记
   *   T=1000ms 看门狗 tick(每秒一次)→ 必须**不**起播   ← v2.5 就是在这里把它抢回去的
   *   T=4000ms 视频"自己走到了末尾"—— 那只有在被抢回去的情况下才可能发生
   */
  const T0 = 1700000000000;
  const sc = makeScope({ pausedAt: T0, now: T0 });
  sc.setUserPauseHold(T0);                       // pause 事件到达
  let resumedAt = null;
  for (let t = 0; t <= 4000; t += 1000) {        // 看门狗每秒问一次
    if (sc.canAutoResume(T0 + t)) { resumedAt = t; break; }
  }
  check('4 秒内的每一次看门狗 tick 都拒绝起播', resumedAt === null,
        resumedAt === null ? '' : `第 ${resumedAt}ms 就被抢回去了(正是 v2.5 的 bug)`);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

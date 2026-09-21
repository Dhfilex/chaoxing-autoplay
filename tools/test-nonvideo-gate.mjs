/* tools/test-nonvideo-gate.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:**复现"每一节都被跳过"的真实事故时间线**,验证 v2.3 的三道闸门挡得住。
 *
 * 为什么必须单独测这个:
 *   结构不变量测试只能证明"代码里调用了 canConcludeNonVideo",
 *   证明不了"在那个时刻它会返回 false"。而这次事故的全部要害就是**时序** ——
 *   判定发生在 0ms、视频出现在 200ms、点击安排在 800ms。
 *   因此这里把**真实源码里的闸门函数原文抽出来**,配上可控时钟与假存储,
 *   按真机日志的时间线逐点回放,看它到底放不放行。
 *
 * 抽取方式与 test-skip-completed.mjs 一致:锚点 + 大括号配平。
 * 锚点变了会直接报"抽取失败",不会静默跳过。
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
  nodeAgeMs: 'function nodeAgeMs() {',
  subtreeHasVideo: 'function subtreeHasVideo() {',
  noteVideoBeat: 'function noteVideoBeat(why) {',
  readVideoBeat: 'function readVideoBeat() {',
  readVideoBeatAt: 'function readVideoBeatAt() {',
  videoSeenOnThisNode: 'function videoSeenOnThisNode() {',
  currentNodeKey: 'function currentNodeKey() {',
  videoPresentNow: 'function videoPresentNow() {',
  canConcludeNonVideo: 'function canConcludeNonVideo() {',
  videoDiagText: 'function videoDiagText() {',
  logGraceWaitOnce: 'function logGraceWaitOnce() {',
  releaseSkipLock: 'function releaseSkipLock() {',
  cancelPendingSkip: 'function cancelPendingSkip(reason) {',
};

console.log('\n=== 0. 从 content.js 原文抽取闸门实现 ===');
const extracted = {};
let extractOk = true;
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { extractOk = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('全部闸门函数抽取成功', extractOk, '源文件结构可能已变,请更新测试锚点');
if (!extractOk) process.exit(1);

/* 常量也从源文件读,**不在测试里另写一份** ——
 * 否则改了源而测试仍用旧值,测试会继续"通过",等于没测。 */
const pick = (re, what) => {
  const m = re.exec(SRC);
  if (!m) { console.log(`  ✗ 未找到常量: ${what}`); extractOk = false; return null; }
  return m[1];
};
const GRACE = Number(pick(/NONVIDEO_GRACE_MS\s*=\s*(\d+)/, 'NONVIDEO_GRACE_MS'));
const BEAT_STALE = Number(pick(/VIDEO_BEAT_STALE_MS\s*=\s*(\d+)/, 'VIDEO_BEAT_STALE_MS'));
/* 注意:源里写的是 `5 * 60 * 1000`,正则只捕获到那个 5 —— 必须自己换算成毫秒,
 * 否则测试会以"5 毫秒"为前提跑,断言全部失真(第一次就是这么挂的)。 */
const BEAT_TTL = Number(pick(/VIDEO_BEAT_TTL_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/, 'VIDEO_BEAT_TTL_MS')) * 60 * 1000;
const BEAT_KEY = pick(/VIDEO_BEAT_KEY\s*=\s*'([^']+)'/, 'VIDEO_BEAT_KEY');
check('常量已从源文件读到',
      Number.isFinite(GRACE) && Number.isFinite(BEAT_STALE) && Number.isFinite(BEAT_TTL) && !!BEAT_KEY,
      `GRACE=${GRACE} BEAT_STALE=${BEAT_STALE} BEAT_TTL=${BEAT_TTL} KEY=${BEAT_KEY}`);
if (!Number.isFinite(GRACE) || !Number.isFinite(BEAT_STALE) || !Number.isFinite(BEAT_TTL) || !BEAT_KEY) {
  process.exit(1);
}

/* ==================== 2. 搭一个可控时钟的假环境 ==================== */
/* 真实时钟基准:绝不能用 0 当时间戳 —— 真机里 Date.now() 是一个巨大的数字,
 * 而 0 是"假值",会让"计时基准是否已建立"之类的判断走出与真机不同的分支。
 * 所以测试里所有时间都用 T0 + 相对毫秒 表示。 */
const T0 = 1700000000000;

/**
 * 所有外部依赖都注入,时钟由 clock.now 控制;事实(有没有视频)放在 box 里,
 * 因此可以在时间线中途改变,精确模拟"视频 200ms 后才出现"。
 *   真机对应关系:
 *     box.hasVideo —— 本 frame 里有没有 <video>(注入瞬间 false,0.2s 后 true)
 *     box.subtree  —— 后代子树里有没有 <video>(子 frame 靠这个看见视频)
 *     beat         —— sessionStorage 里的"本标签页此刻有视频"心跳
 * 构造参数里的 now / startedAt / nodeStartedAt 一律是**相对 T0 的毫秒数**。
 */
function makeScope(opts = {}) {
  const rel = (v) => T0 + (v === undefined ? 0 : v);
  const o = Object.assign({
    href: 'https://mooc1.chaoxing.com/ananas/modules/video/index.html?x=1',
    isPlayerFrame: false, hasVideo: false, subtree: false,
    now: 0, startedAt: 0, nodeStartedAt: 0,
  }, opts);
  o.now = rel(o.now); o.startedAt = rel(o.startedAt); o.nodeStartedAt = rel(o.nodeStartedAt);

  const store = new Map();
  const sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const clock = { now: o.now };
  const FakeDate = { now: () => clock.now };
  const locationObj = { href: o.href };
  const box = { hasVideo: o.hasVideo, subtree: o.subtree };
  const timers = { cleared: 0 };
  const logLines = [];

  const S = {
    startedAt: o.startedAt,
    nodeStartedAt: o.nodeStartedAt,
    nodeHref: o.nodeStartedAt ? o.href : '',
    graceLogged: false,
    skipTimer: null,
    video: null,
  };

  const code = `
    const NONVIDEO_GRACE_MS = ${GRACE};
    const VIDEO_BEAT_STALE_MS = ${BEAT_STALE};
    const VIDEO_BEAT_TTL_MS = ${BEAT_TTL};
    const VIDEO_BEAT_KEY = ${JSON.stringify(BEAT_KEY)};
    ${extracted.nodeAgeMs}
    ${extracted.subtreeHasVideo}
    ${extracted.noteVideoBeat}
    ${extracted.readVideoBeat}
    ${extracted.readVideoBeatAt}
    ${extracted.videoSeenOnThisNode}
    ${extracted.currentNodeKey}
    ${extracted.videoPresentNow}
    ${extracted.canConcludeNonVideo}
    ${extracted.videoDiagText}
    ${extracted.logGraceWaitOnce}
    ${extracted.releaseSkipLock}
    ${extracted.cancelPendingSkip}
    return { nodeAgeMs, subtreeHasVideo, noteVideoBeat, readVideoBeat, readVideoBeatAt,
             videoSeenOnThisNode, currentNodeKey,
             videoPresentNow, canConcludeNonVideo, videoDiagText, logGraceWaitOnce,
             cancelPendingSkip, S, store, logLines };
  `;
  const factory = new Function(
    'window', 'location', 'S', 'isPlayerFrame', 'hasPlayableVideoNow', 'scanFramesForVideo',
    'log', 'renderPanel', 'clearAdvance', 'clearTimeout', 'Date', 'JSON', 'Number',
    'store', 'logLines',
    code
  );
  const api = factory(
    { top: { sessionStorage } },
    locationObj,
    S,
    o.isPlayerFrame,
    () => box.hasVideo,
    () => ({ best: box.subtree ? { hasVid: 1 } : null }),
    (m) => logLines.push(String(m)),
    () => {},
    () => store.delete('__dsh_last_advance__'),
    () => { timers.cleared++; },
    FakeDate, JSON, Number,
    store, logLines
  );

  api.clock = clock;
  api.box = box;
  api.location = locationObj;
  api.timers = timers;

  /** 推进时间(相对 T0)/ 改变事实(模拟"视频出现了""换了节点") */
  api.at = (now, patch = {}) => {
    clock.now = T0 + now;
    Object.assign(box, patch);
  };
  /** 预置一条心跳 */
  api.beat = (why) => api.noteVideoBeat(why || '测试预置');
  return api;
}

/* ==================== 3. 事故时间线回放 ==================== */
console.log('\n=== 1. 事故回放:注入瞬间绝不允许断定"没有视频" ===');
{
  /* 真机日志:content script 注入时 hasVideo=false,0.2~0.4 秒后 <video> 才出现。 */
  const s = makeScope({ now: 1000, startedAt: 1000, nodeStartedAt: 1000 });
  check('t=0ms(注入瞬间)不允许判定为非视频节点',
        s.canConcludeNonVideo() === false,
        '放行 → 会立刻安排跳过一个真正的视频节(事故根因)');
  s.at(1500);
  check('t=500ms 仍不允许', s.canConcludeNonVideo() === false);
  s.at(1000 + GRACE - 1);
  check(`t=${GRACE - 1}ms(观察期差 1ms)仍不允许`, s.canConcludeNonVideo() === false);
  s.at(1000 + GRACE);
  check(`t=${GRACE}ms 且全树无视频 → 才允许`, s.canConcludeNonVideo() === true);
}

console.log('\n=== 2. 事故回放:视频在观察期内出现 → 必须一直不允许 ===');
{
  const s = makeScope({ now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.at(200, { hasVideo: true });            // 真机:0.2 秒后播放器插入 <video>
  check('t=200ms 视频出现后不允许', s.canConcludeNonVideo() === false);
  s.at(800);                                // 真机:这正是 v2.2 点下"下一节"的时刻
  check('t=800ms(v2.2 实际点击的时刻)依然不允许',
        s.canConcludeNonVideo() === false,
        '这里放行 → 视频刚加载出来就会被点走(事故现场)');
  s.at(60000);
  check('即使过了很久,只要有视频就不允许', s.canConcludeNonVideo() === false);
}

console.log('\n=== 3. 播放器 frame 永不按"非视频"处理 ===');
{
  const s = makeScope({ isPlayerFrame: true, now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.at(60000);
  check('播放器 frame + 长时间无视频 → 仍不允许跳过',
        s.canConcludeNonVideo() === false,
        '播放器 frame 去跳过 → 视频节必然被点走');
  const diag = s.videoDiagText();
  check('诊断信息里标明"本frame是播放器模块"', /本frame是播放器模块=true/.test(diag), diag);
  check('诊断信息里含四个关键信号',
        /本frame有视频=/.test(diag) && /子树有视频=/.test(diag) && /心跳=/.test(diag) && /节点存活=/.test(diag),
        diag);
}

console.log('\n=== 4. 其它 frame 靠"子树"与"心跳"看见视频 ===');
{
  /* 场景:播放器 frame 里那几层 about:blank 子 frame 看不到 <video>(视频在父 frame 里),
   * 子树扫描也扫不到 —— 它们只能靠跨 frame 心跳知道自己不该跳。 */
  const s = makeScope({ subtree: true, now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.at(60000);
  check('子树里有视频 → 不允许跳过', s.canConcludeNonVideo() === false,
        '同一节点会被多个 frame 各跳一次(真机 21→22→23→25→26)');

  const s2 = makeScope({ now: 0, startedAt: 0, nodeStartedAt: 0 });
  s2.at(60000);
  s2.beat('别的 frame 看到了视频');        // 心跳写在"现在",才算新鲜
  check('心跳新鲜时不允许跳过', s2.canConcludeNonVideo() === false, '看不到 <video> 的子 frame 会误跳');

  /* ===== v2.7:判据从"心跳够不够新"改成"同一节点上出现过视频" =====
   * 真机事故(2026-09 用户日志,页面在后台):
   *   ```
   *   14:14:00 [blank] 当前节点不是视频 → 跳过(心跳=34s前)
   *   14:15:00 [blank] 当前节点不是视频 → 跳过(心跳=60s前)
   *   ```
   * 页面不可见时 Chrome 把定时器节流到约每分钟一次,心跳因此"永远过期",
   * 三道闸门集体放行 → **把正在播放的视频节点当成文档节点跳掉了**。
   * 所以下面这条是本次修复的核心断言:心跳 60 秒前、但**节点一致** → 仍不许跳过。 */
  s2.at(60000 + 60000);                    // 心跳已 60 秒前(正是节流下的真实情况)
  check('★ 心跳 60 秒前但节点一致 → 仍然不许跳过(后台节流场景)',
        s2.canConcludeNonVideo() === false,
        '只看时间新鲜度 → 后台标签页会把视频节点误判成文档节点跳掉(真机事故)');
  check('该心跳被判定为"计入"', s2.videoSeenOnThisNode() === true);

  s2.at(60000 + BEAT_TTL + 1);             // 超过兜底有效期
  check(`超过兜底有效期(${Math.round(BEAT_TTL / 60000)} 分钟)后才允许跳过`,
        s2.canConcludeNonVideo() === true,
        '没有上限 → 视频被站点移除后会永远卡住不跳');

  /* 跨节点不许生效:上一条视频的记录不能拦住新节点 */
  const s3 = makeScope({ href: 'https://a/page?chapterId=111', now: 0, startedAt: 0, nodeStartedAt: 0 });
  s3.at(60000);
  s3.beat('旧节点上有视频');
  /* 往前推 10 秒:让心跳**过了"新鲜窗口"但仍在兜底有效期内** ——
   * 这样才是在考"节点键"那一条判据。否则新鲜窗口先命中,考不到想考的东西
   * (第一版就是这样,断言看似失败、其实测错了对象)。 */
  s3.at(70000);
  s3.location.href = 'https://a/page?chapterId=222';   // 换节点(文档节点)
  /* URL 变化是**被调用时**才被察觉的 —— 必须先戳一次让 nodeAgeMs 重置计时。 */
  s3.canConcludeNonVideo();
  s3.at(70000 + GRACE + 500);                          // 跑满观察期
  check('换节点后旧心跳不再阻止跳过',
        s3.canConcludeNonVideo() === true,
        '跨节点生效 → 换到文档节点后永远跳不过去');
}

console.log('\n=== 5. 换节点后观察期必须重新计时 ===');
{
  const s = makeScope({ href: 'https://a/page?chapterId=111', now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.at(10000);
  check('老节点(存活 10 秒、无视频)→ 允许跳过', s.canConcludeNonVideo() === true);

  /* 站内换节点:URL 变了 → 必须重新开始观察 */
  s.location.href = 'https://a/page?chapterId=222';
  s.at(10001);
  check('URL 变化后立刻回到观察期(不允许跳过)',
        s.canConcludeNonVideo() === false,
        '换节点不重置 → 新节点的视频会被立刻跳掉');
  s.at(10001 + GRACE);
  check('新节点观察期满后恢复允许', s.canConcludeNonVideo() === true);
}

console.log('\n=== 6. 已排定的跳过必须能被撤销(v2.2 的死因) ===');
{
  const s = makeScope({ now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.S.skipTimer = 12345;                     // 模拟 v2.2 排好的 800ms 点击
  s.store.set('__dsh_last_advance__', JSON.stringify({ at: 0, from: 'x' }));
  s.cancelPendingSkip('本 frame 已绑定到视频');
  check('定时器被清掉', s.S.skipTimer === null && s.timers.cleared === 1,
        `cleared=${s.timers.cleared}`);
  check('交接标记一起清掉(否则下一个节点又会被判跳过)',
        s.store.get('__dsh_last_advance__') === undefined,
        '留着标记 → 连跳停不下来(事故链条第 ④ 环)');
  check('日志说明了取消原因',
        /已取消原定的"跳过非视频节点"/.test(s.logLines.join('\n')),
        s.logLines.join(' | '));
  /* 再调一次不应出错,也不应重复清(定时器已空) */
  s.cancelPendingSkip('重复调用');
  check('重复取消不报错', s.timers.cleared === 1);
}

console.log('\n=== 7. 观察期只解释一次,不刷屏 ===');
{
  const s = makeScope({ now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.logGraceWaitOnce();
  s.logGraceWaitOnce();
  s.logGraceWaitOnce();
  const lines = s.logLines.filter((l) => /观察期/.test(l));
  check('观察期日志只出现一次', lines.length === 1, `出现 ${lines.length} 次`);
  check('观察期日志说明了等待时长',
        new RegExp(String(GRACE)).test(lines[0] || ''), lines[0] || '(空)');
}

console.log('\n=== 8. 真正的文档/测验节点仍必须被跳过(别修过头) ===');
{
  /* 反向验证:这次修复不能把"跳过非视频节点"这个功能一起关掉。
   * 条件:不是播放器 frame、本 frame 无视频、子树无视频、心跳过期、观察期已过。 */
  const s = makeScope({ now: 0, startedAt: 0, nodeStartedAt: 0 });
  s.at(GRACE + 1);
  check('文档/测验节点在观察期后允许跳过', s.canConcludeNonVideo() === true,
        '修过头 → 遇到文档节点会永远卡住');
  check('此时心跳确实为空', s.readVideoBeat() === null, '有心跳残留 → 会误判为视频节点');
  check('videoPresentNow 为假', s.videoPresentNow() === false);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

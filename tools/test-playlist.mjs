/* tools/test-playlist.mjs
 * -----------------------------------------------------------------------------
 * 行为测试:多视频章节不能把\"当前 <video> 结束\"误当成\"整个章节结束\"(v2.11)。
 *
 * 覆盖三类真实联播形态:
 *   1. 同一个 <video> 复用,只换 src/currentSrc 或时长;
 *   2. 同一元素先短暂 emptied(空源、NaN 时长),随后加载下一集;
 *   3. 页面保留多个 <video>,或播放器提供独立的\"下一集\"控件。
 *
 * 测试直接抽取 content.js 原文执行,不复制一份实现;计时器与视频属性均可控,
 * 因此能回放\"3 秒后错误跳节\"和\"6 秒观察期内换源\"的完整时间线。
 * ----------------------------------------------------------------------------- */

import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');
let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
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

const ANCHORS = {
  videoSource: 'function videoSource(v) {',
  snapshotVideo: 'function snapshotVideo(v) {',
  isPlaylistContinuation: 'function isPlaylistContinuation(v, previous) {',
  findAnotherVideo: 'function findAnotherVideo(previous) {',
  playlistFrames: 'function playlistFrames() {',
  ownsPlaylistTurn: 'function ownsPlaylistTurn() {',
  isPendingPlaylistFrame: 'function isPendingPlaylistFrame(frame, index, frames) {',
  setPlaylistTurn: 'function setPlaylistTurn(turn) {',
  doPlay: 'function doPlay(why) {',
  canAutoResume: 'function canAutoResume(now) {',
  findNextPlaylistFrame: 'function findNextPlaylistFrame() {',
  playlistFrameStarted: 'function playlistFrameStarted(frame) {',
  handoffPlaylistFrame: 'function handoffPlaylistFrame(frame) {',
  requestPlaylistNextVideo: 'function requestPlaylistNextVideo(nextFrame) {',
  waitForPlaylistFrame: 'function waitForPlaylistFrame(frame, startedAt) {',
  isPlaylistNextControl: 'function isPlaylistNextControl(el) {',
  clearPlaylistWatch: 'function clearPlaylistWatch() {',
  acceptPlaylistContinuation: 'function acceptPlaylistContinuation(v, why) {',
  watchPlaylistContinuation: 'function watchPlaylistContinuation(previous) {',
  waitForPlaylistButton: 'function waitForPlaylistButton(previous, startedAt) {',
  scheduleAdvance: 'function scheduleAdvance(at) {',
};
const extracted = {};
let ok = true;
for (const [name, anchor] of Object.entries(ANCHORS)) {
  const r = extractFunction(SRC, anchor);
  if (!r.ok) { ok = false; console.log(`  ✗ ${name}: ${r.error}`); }
  else extracted[name] = r.code;
}
check('联播函数全部可从 content.js 原文抽取', ok);
if (!ok) process.exit(1);

const numOf = (re, what) => {
  const m = re.exec(SRC);
  if (!m) { console.log(`  ✗ 未找到常量: ${what}`); process.exit(1); }
  return Number(m[1]);
};
const WAIT = numOf(/playlistWaitMs:\s*(\d+)/, 'playlistWaitMs');
const POLL = numOf(/playlistPollMs:\s*(\d+)/, 'playlistPollMs');
const BUTTON_WAIT = numOf(/playlistButtonWaitMs:\s*(\d+)/, 'playlistButtonWaitMs');
const GUARD = numOf(/guardWaitMs:\s*(\d+)/, 'guardWaitMs');
check('联播观察期不少于站点上报等待', WAIT >= GUARD, `WAIT=${WAIT}, GUARD=${GUARD}`);
check('联播轮询足够及时且不会高频空转', POLL >= 100 && POLL <= 1000, `POLL=${POLL}`);
check('下一集控件有有限回退时间', BUTTON_WAIT >= 1000 && BUTTON_WAIT <= 30000, `BUTTON_WAIT=${BUTTON_WAIT}`);

function makeVideo(overrides = {}) {
  return {
    currentSrc: 'https://video.example/a.mp4',
    src: 'https://video.example/a.mp4',
    duration: 100,
    currentTime: 100,
    ended: true,
    paused: true,
    parentElement: null,
    ...overrides,
  };
}

function makeClock() {
  let now = 1000000;
  let seq = 0;
  const timers = new Map();
  const add = (fn, ms, repeat) => {
    const id = ++seq;
    timers.set(id, { fn, at: now + ms, repeat });
    return id;
  };
  const api = {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => add(fn, ms, true),
    clearInterval: (id) => timers.delete(id),
    tick(ms) {
      const target = now + ms;
      for (;;) {
        let nextId = null;
        let nextAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < nextAt) { nextId = id; nextAt = t.at; }
        }
        if (nextId === null) break;
        const t = timers.get(nextId);
        now = t.at;
        if (t.repeat) t.at += Math.max(1, t.repeat);
        else timers.delete(nextId);
        t.fn();
      }
      now = target;
    },
  };
  return api;
}

function makeRuntime({ videos = [], nextButton = null, frames = [], frameIndex = 0, chapterPlayNextVideo = null } = {}) {
  const clock = makeClock();
  const S = {
    enabled: true,
    video: videos[0] || null,
    advanceScheduled: false,
    advanceDone: false,
    advanceRetries: 0,
    playingLogged: false,
    state: 'PLAYING',
    guardTimer: null,
    playlistPollTimer: null,
    endedSnapshot: null,
    playlistButtonTries: 0,
    lastTime: 0,
    lastTick: 0,
    startAttempts: 0,
    noSourceTicks: 0,
  };
  const stats = { chapterAdvances: 0, binds: 0, logs: [] };
  const doc = {
    querySelectorAll(sel) {
      if (sel === 'video') return videos;
      if (sel.includes('ans-insertvideo')) return frames;
      return [];
    },
  };
  const windowObj = { frameElement: frames[frameIndex] || null, chapterPlayNextVideo };
  const code = `
    const CONFIG = { playlistWaitMs: ${WAIT}, playlistPollMs: ${POLL},
                     playlistButtonWaitMs: ${BUTTON_WAIT}, guardWaitMs: ${GUARD} };
    const document = { querySelectorAll: (sel) => doc.querySelectorAll(sel) };
    const window = windowObj;
    const Date = { now: () => clock.now() };
    const setTimeout = clock.setTimeout;
    const clearTimeout = clock.clearTimeout;
    const setInterval = clock.setInterval;
    const clearInterval = clock.clearInterval;
    const isVisibleEl = (el) => el && el.hidden !== true;
    const fmt = (n) => String(n);
    const log = (m) => stats.logs.push(m);
    const renderPanel = () => {};
    const noteVideoBeat = () => {};
    const applyRate = () => {};
    const applyMute = () => {};
    const isUserPauseIntent = () => false;
    const bind = (v) => { stats.binds++; S.video = v; S.boundToVideo = v; };
    const advanceToNext = () => { stats.chapterAdvances++; S.advanceDone = true; };
    let nextHit = nextButton;
    const findPlaylistNextButton = () => nextHit;
    ${Object.values(extracted).join('\n')}
    return {
      S, scheduleAdvance, isPlaylistContinuation, snapshotVideo,
      isPlaylistNextControl, setNextButton: (v) => { nextHit = v; },
      ownsPlaylistTurn, setPlaylistTurn, doPlay, findNextPlaylistFrame,
    };
  `;
  const api = new Function('S', 'doc', 'clock', 'stats', 'nextButton', 'windowObj', code)(S, doc, clock, stats, nextButton, windowObj);
  api.clock = clock;
  api.stats = stats;
  api.videos = videos;
  return api;
}

function connectFrames(frames) {
  const ownerDocument = { querySelectorAll: () => frames };
  for (const frame of frames) {
    const attrs = new Map();
    Object.assign(frame, {
      ownerDocument,
      getAttribute: (name) => attrs.get(name),
      setAttribute: (name, value) => attrs.set(name, value),
      closest: () => frame.completed ? frame : null,
    });
  }
  return frames;
}

console.log('\n=== 1. 联播信号判定 ===');
{
  const rt = makeRuntime();
  const old = makeVideo();
  const shot = rt.snapshotVideo(old);
  check('已结束且未变化的视频不是联播', rt.isPlaylistContinuation(old, shot) === false);
  const changedSrc = makeVideo();
  changedSrc.currentSrc = changedSrc.src = 'b.mp4';
  changedSrc.duration = 120;
  check('同一元素换成新 src 是联播', rt.isPlaylistContinuation(changedSrc, shot) === true);
  const changedDuration = makeVideo();
  changedDuration.duration = 180;
  check('同一元素时长明显变化是联播', rt.isPlaylistContinuation(changedDuration, shot) === true);
  const emptied = makeVideo({ currentSrc: '', src: '', duration: NaN, currentTime: 0, ended: false, paused: true });
  emptied.el = old;
  const emptiedShot = { ...shot, el: emptied };
  check('空 src + NaN 时长的瞬时 emptied 不是联播', rt.isPlaylistContinuation(emptied, emptiedShot) === false);
  const replay = makeVideo({ currentTime: 0, ended: false, paused: false });
  const replayShot = { ...shot, el: replay };
  check('同源重新播放是联播(不能跳章节)', rt.isPlaylistContinuation(replay, replayShot) === true);
  check('新视频元素是联播', rt.isPlaylistContinuation(makeVideo(), shot) === true);
}

console.log('\n=== 2. 播放器下一集控件必须与章节下一节隔离 ===');
{
  const rt = makeRuntime();
  const el = (text, opts = {}) => ({
    textContent: text,
    disabled: false,
    getAttribute: (name) => opts.attrs?.[name] ?? null,
    closest: () => opts.closest ?? null,
  });
  check('文本“下一集”可识别', rt.isPlaylistNextControl(el('下一集')) === true);
  check('文本“下一个视频”可识别', rt.isPlaylistNextControl(el(' 下一个视频 ')) === true);
  check('aria-label 可识别', rt.isPlaylistNextControl(el('', { attrs: { 'aria-label': '播放下一个视频' } })) === true);
  check('章节“下一节”不能误认', rt.isPlaylistNextControl(el('下一节')) === false);
  check('禁用控件不能点击', rt.isPlaylistNextControl({ ...el('下一集'), disabled: true }) === false);
  check('章节树/任务弹窗内的控件被排除', rt.isPlaylistNextControl(el('下一集', { closest: {} })) === false);
}

console.log('\n=== 3. 时间线:最后一集才允许推进章节 ===');
{
  const rt = makeRuntime({ videos: [makeVideo()] });
  rt.scheduleAdvance(100);
  rt.clock.tick(GUARD - 1);
  check('站点上报等待结束前绝不推进', rt.stats.chapterAdvances === 0);
  rt.clock.tick(WAIT - GUARD + 1);
  check('观察期结束且无联播信号 → 推进章节一次', rt.stats.chapterAdvances === 1,
        `state=${rt.S.state} scheduled=${rt.S.advanceScheduled} done=${rt.S.advanceDone} logs=${rt.stats.logs.join(' | ')}`);
  rt.clock.tick(20000);
  check('推进后不会因看门狗重复安排', rt.stats.chapterAdvances === 1);
}

console.log('\n=== 4. 时间线:同一播放器换源必须取消章节推进 ===');
{
  const video = makeVideo();
  const rt = makeRuntime({ videos: [video] });
  rt.scheduleAdvance(100);
  rt.clock.tick(1000);
  video.currentSrc = 'b.mp4';
  video.src = 'b.mp4';
  video.duration = 120;
  video.ended = true;
  rt.clock.tick(POLL);
  check('换源被观察期捕获', rt.S.advanceScheduled === false);
  check('联播后不点章节下一节', rt.stats.chapterAdvances === 0);
  rt.clock.tick(WAIT * 2);
  check('原 ended 定时器已撤销', rt.stats.chapterAdvances === 0);
}

console.log('\n=== 5. 时间线:新 video 元素出现时绑定并继续 ===');
{
  const first = makeVideo();
  const second = makeVideo({ currentSrc: 'b.mp4', src: 'b.mp4', duration: 80, currentTime: 0, ended: false });
  const rt = makeRuntime({ videos: [first] });
  rt.scheduleAdvance(100);
  rt.clock.tick(500);
  rt.videos.push(second);
  rt.clock.tick(POLL);
  check('新元素被绑定', rt.stats.binds === 1 && rt.S.video === second);
  check('新元素联播不推进章节', rt.stats.chapterAdvances === 0);
}

console.log('\n=== 6. 时间线:播放器内下一集控件 ===');
{
  const video = makeVideo();
  let clicked = 0;
  const nextButton = { el: { click() { clicked++; } }, frame: 'self' };
  const rt = makeRuntime({ videos: [video], nextButton });
  rt.scheduleAdvance(100);
  rt.clock.tick(WAIT);
  check('先点播放器内下一集控件', clicked === 1 && rt.stats.chapterAdvances === 0);
  video.currentSrc = 'b.mp4';
  video.src = 'b.mp4';
  video.duration = 130;
  rt.clock.tick(POLL);
  check('控件触发换源后继续联播', rt.S.advanceScheduled === false && rt.stats.chapterAdvances === 0);
}

console.log('\n=== 7. 下一集控件失效时才回退章节下一节 ===');
{
  const rt = makeRuntime({ videos: [makeVideo()], nextButton: { el: { click() {} }, frame: 'self' } });
  rt.scheduleAdvance(100);
  rt.clock.tick(WAIT);
  check('点击后先等待,不立刻跳节', rt.stats.chapterAdvances === 0);
  rt.clock.tick(BUTTON_WAIT);
  check('有限等待后回退章节下一节', rt.stats.chapterAdvances === 1);
}

console.log('\n=== 8. 最后一集的瞬时清空不能伪装成联播 ===');
{
  const video = makeVideo();
  const rt = makeRuntime({ videos: [video] });
  rt.scheduleAdvance(100);
  rt.clock.tick(1000);
  video.currentSrc = '';
  video.src = '';
  video.duration = NaN;
  video.currentTime = 0;
  video.ended = false;
  video.paused = true;
  rt.clock.tick(WAIT);
  check('瞬时 emptied 后仍能在观察期结束推进章节', rt.stats.chapterAdvances === 1);
}

console.log('\n=== 9. 真实模板:同章节并列视频 iframe 交接 ===');
{
  const current = { hidden: false, ownerDocument: null };
  const next = {
    hidden: true,
    style: { display: 'none' },
    contentDocument: { querySelector: (sel) => sel === 'video' ? makeVideo({ paused: false, ended: false }) : null },
  };
  const frames = connectFrames([current, next]);
  let siteNextCalls = 0;
  const chapterPlayNextVideo = () => {
    siteNextCalls++;
    next.hidden = false;
    next.style.display = 'block';
  };
  const rt = makeRuntime({
    videos: [makeVideo()], frames, chapterPlayNextVideo,
  });
  rt.scheduleAdvance(100);
  rt.clock.tick(WAIT);
  check('调用站点同章节联播入口', siteNextCalls === 1);
  check('下一视频 iframe 已接管', rt.S.advanceDone === true && rt.S.state === 'ADVANCED');
  check('并列 iframe 联播不点章节下一节', rt.stats.chapterAdvances === 0);
  rt.clock.tick(WAIT * 2);
  check('交接后旧 frame 不会再次推进', rt.stats.chapterAdvances === 0);
}

console.log('\n=== 10. isolated world 的 DOM 兜底也能交接 ===');
{
  const current = { hidden: false, ownerDocument: null };
  let started = false;
  let playClicks = 0;
  const next = {
    hidden: true,
    style: { display: 'none' },
    contentDocument: {
      querySelector(sel) {
        if (sel === 'video') return started ? makeVideo({ paused: false, ended: false }) : null;
        if (sel === '.vjs-big-play-button') return { click() { playClicks++; started = true; next.hidden = false; } };
        return null;
      },
    },
  };
  const rt = makeRuntime({ videos: [makeVideo()], frames: connectFrames([current, next]) });
  rt.scheduleAdvance(100);
  rt.clock.tick(WAIT);
  check('isolated world 退化为直接点击下一视频播放按钮', playClicks === 1);
  check('DOM 兜底后完成交接且不跳章节', rt.S.advanceDone === true && rt.stats.chapterAdvances === 0);
}

console.log('\n=== 11. 两个可见 iframe 按页面顺序获得播放权 ===');
{
  let secondAttempts = 0;
  const pending = makeVideo({ currentTime: 0, paused: true, ended: false, play() { secondAttempts++; } });
  const frames = connectFrames([{}, {
    style: {},
    contentDocument: { querySelector: (sel) => sel === 'video' ? pending : null },
  }]);
  const first = makeRuntime({ videos: [makeVideo()], frames });
  const second = makeRuntime({ videos: [pending], frames, frameIndex: 1 });
  check('第二段先初始化也没有播放权', !second.ownsPlaylistTurn() && first.ownsPlaylistTurn());
  second.doPlay('自动起播');
  check('次段的实际起播入口拒绝抢播', secondAttempts === 0);
  first.setPlaylistTurn('active');
  frames[0].completed = true;
  check('首段播放中亮起完成标记仍不交棒', first.ownsPlaylistTurn() && !second.ownsPlaylistTurn());
  second.scheduleAdvance(80);
  check('排队中的播放器不能推进章节', !second.S.advanceScheduled);
  first.scheduleAdvance(100);
  first.clock.tick(WAIT - 1);
  check('守护期内第二段仍需等待', !second.ownsPlaylistTurn());
  first.clock.tick(1);
  check('守护期结束后仅第二段可以自动播放', second.ownsPlaylistTurn() && !first.ownsPlaylistTurn());
  check('已加载但未起播的第二段不会被当成接管完成', first.S.state === 'ADVANCING');
  const attemptsAfterHandoff = secondAttempts;
  second.doPlay('启动看门狗');
  check('交接后次段的实际起播入口放行', secondAttempts === attemptsAfterHandoff + 1);
  pending.paused = false;
  pending.currentTime = 1;
  first.clock.tick(POLL);
  check('次段进度开始增长后完成交接', first.S.state === 'ADVANCED' && first.stats.chapterAdvances === 0);
  pending.ended = true;
  pending.paused = true;
  pending.currentTime = pending.duration;
  second.scheduleAdvance(pending.duration);
  second.clock.tick(WAIT);
  check('末段结束才推进章节', second.stats.chapterAdvances === 1);
}

{
  const frames = connectFrames([{}, { completed: true }, {}]);
  const first = makeRuntime({ frames });
  check('交接目标跳过中间已完成的任务点', first.findNextPlaylistFrame() === frames[2]);
}

{
  const frames = connectFrames([{ completed: true }, {}, {}]);
  const first = makeRuntime({ frames });
  const second = makeRuntime({ frames, frameIndex: 1 });
  const third = makeRuntime({ frames, frameIndex: 2 });
  check('重新进入时跳过站点已完成的前置任务点', !first.ownsPlaylistTurn() && second.ownsPlaylistTurn() && !third.ownsPlaylistTurn());
}

console.log('\n' + '='.repeat(64));
console.log(`通过 ${pass} 项,失败 ${fails.length} 项`);
if (fails.length) {
  fails.forEach((f) => console.log('  ✗ ' + f));
  process.exit(1);
}

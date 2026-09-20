/* =============================================================================
 * 超星学习通 / 泛雅 · 视频播放页结构探测脚本  (只读,不做任何修改)
 * -----------------------------------------------------------------------------
 * 用途:在真实课程页面采集 DOM 事实,用于定稿适配器的选择器与倍速实现路径。
 *
 * 用法:
 *   1. 用 Chrome/Edge 打开一节【视频】课,等到视频画面出现。
 *   2. F12 打开 DevTools → Console → 粘贴本文件全部内容 → 回车。
 *   3. 把输出(从 "=== CHAOXING PROBE" 到最后一行)整体复制回来。
 *
 * 说明:
 *   - 脚本只读取属性、只做只读的事件监听,不改动页面状态;
 *     唯一的写操作是记录 video.playbackRate 原值→探测→恢复原值。
 *   - 请在【外层页面】的控制台运行。脚本会自动遍历所有 iframe 并给出
 *     每个 frame 的 URL 与视频数量,便于判断适配器该挂在哪一层。
 *   - 若报告显示视频都集中在某个子 frame 里,再单独在那个 frame 的控制台
 *     跑一次(在 Console 左上角的 context 下拉里选择对应 frame)。
 * ========================================================================== */

(async function chaoxingProbe() {
  'use strict';

  const WAIT = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  const L = (s = '') => out.push(s);

  // DevTools 控制台专用 API,在页面上下文里可能不存在
  const hasDevTools = typeof getEventListeners === 'function';

  const esc = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 90);
  const attr = (el, name) => (el && el.getAttribute ? el.getAttribute(name) : null);

  const isVideoFrameUrl = (u) => /insertvideo|ans-comm|ananas|mycourse|knowledge|video/i.test(u || '');

  L('=== CHAOXING PROBE v1 ===');
  L('time            : ' + new Date().toISOString());
  L('href            : ' + location.href);
  L('isTop           : ' + (window.top === window.self));
  L('canAccessTop    : ' + (safeAccess(() => !!window.top.location.href) ? 'true' : 'false'));
  L('UA              : ' + navigator.userAgent);
  L('');

  /* ---------- 1. iframe 结构树 ---------- */
  L('--- 1. FRAME TREE ---');
  L('(缩进表示嵌套层级; video=N 表示该 frame 内的 <video> 数量)');
  L(frameLine(window, 0));
  L('');

  /* ---------- 2. 视频探测 ---------- */
  const vids = Array.from(document.querySelectorAll('video'));
  L('--- 2. VIDEOS IN THIS FRAME: ' + vids.length + ' ---');
  for (let i = 0; i < vids.length; i++) {
    const v = vids[i];
    const p = await probeVideo(v, i);
    if (i > 0) L('');
    p.forEach(L);
  }
  if (vids.length === 0) {
    L('(本 frame 没有 <video>。)');
    const t = findVideoFrame(window);
    if (t) {
      L('');
      L('>>> NEXT ACTION: 视频在下面这个 frame 里,请切到它再跑一次:');
      L('    ' + (t.url || '(url hidden)'));
      L('    DevTools 控制台左上角把 "top ▾" 改成这个 frame 即可。');
    } else {
      L('(整棵 frame 树里都没有 <video>:可能没点开视频节点,或页面还没加载完。)');
    }
  }
  L('');

  /* ---------- 3. 倍速 UI ---------- */
  const ui = collectRateUi();
  L('--- 3. RATE UI (倍速控件) ---');
  for (const key of Object.keys(ui)) {
    const v = ui[key];
    L(key + ': ' + (Array.isArray(v) ? (v.length + ' 项 ' + JSON.stringify(v)) : v));
  }
  L('');

  /* ---------- 4. 存活检测(防挂机) ---------- */
  L('--- 4. ALIVE / ANTI-IDLE 检测 ---');
  if (vids.length) {
    const v = vids[0];
    L('hasDevToolsApi   : ' + hasDevTools +
      (hasDevTools ? '' : '   (无法读取事件监听器,只能给部分结论)'));
    L('prop descriptors (由播放器在实例上重写,可推断实现):');
    for (const k of ['playbackRate', 'play', 'pause', 'currentTime', 'muted', 'volume']) {
      L('  ' + k.padEnd(14) + ': ' + propsOf(v, k));
    }
    if (hasDevTools) {
      const guarded = listenersOf(v, ['pause', 'ratechange', 'seeking', 'waiting']);
      L('video listeners  : ' + (guarded.length ? guarded.join(', ') : '(none)'));
      const docLis = listenersOf(document, ['visibilitychange', 'blur', 'focus']);
      L('document listeners: ' + (docLis.length ? docLis.join(', ') : '(none)'));
      const winLis = listenersOf(window, ['blur', 'focus']);
      L('window listeners : ' + (winLis.length ? winLis.join(', ') : '(none)'));
    }
    L('player ancestors :');
    getChain(v, 8).forEach((el, i) => L('  [' + i + '] ' + el));
    L('note             : 失焦暂停多为播放器监听 document.visibilitychange 或 window.blur 后 pause()');
  } else {
    L('skipped: 本 frame 无 video');
  }
  L('');

  /* ---------- 5. 倍速能力基准测试 ---------- */
  const bench = vids.length ? await rateBenchmark(vids[0]) : null;
  L('--- 5. RATE BENCHMARK (关键结论) ---');
  if (!bench) {
    L('skipped: 本 frame 无 video');
  } else {
    L('wasPlaying       : ' + bench.wasPlaying + '   (false 时结论最干净)');
    L('originalRate     : ' + bench.t0rate + '  ->  restored: ' + bench.restored);
    L('supportedRates   : ' + JSON.stringify(bench.supportedRates));
    L('maxRate          : ' + bench.maxRate);
    L('blockedRates     : ' + JSON.stringify(bench.blocked));
    L('rateRolledBack   : ' + bench.rolledBack);
    L('detail           :');
    bench.detail.forEach((d) => L('  ' + d));
    L('');
    L('>>> 结论: ' + bench.verdict);
  }
  L('');

  /* ---------- 6. 下一节 / 章节列表选择器候选 ---------- */
  L('--- 6. ADVANCE / TOC 候选 (每类最多 8 条) ---');
  const cands = collectAdvanceCandidates();
  for (const key of Object.keys(cands)) {
    L(key + ' (' + cands[key].length + '):');
    cands[key].forEach((s) => L('  ' + s));
  }
  L('');

  /* ---------- 7. 平台标识 ---------- */
  L('--- 7. PLATFORM HINTS ---');
  ['#ans-attach-online', '.ans-attach-online', '#iframe', '.vjs-playback-rate',
   '.videojs', '#video', '#mainid', '.chapter_item', '.posCatalog_select',
   '.prev_next', '#prevNextFocusNext', 'div[onclick*="getTeacherAjax"]']
    .forEach((sel) => {
      let n = -1;
      try { n = document.querySelectorAll(sel).length; } catch (e) { n = -2; }
      L('  ' + (n >= 0 ? String(n).padStart(3) : '  ?') + '  ' + sel);
    });
  L('');
  L('=== PROBE END ===');

  const text = out.join('\n');
  console.log(text);

  // 同时复制到剪贴板,便于直接粘贴回对话
  // 注意:多层 frame + 73 个章节节点时输出会超过 4000 字,因此超长时截取尾部
  // —— 尾部恰好包含最关键的"倍速基准结论"和"平台标识"两段。
  try {
    const MAX = 3000;
    const payload = text.length > MAX
      ? '[输出共 ' + text.length + ' 字,以下为末尾 ' + MAX + ' 字]\n' + text.slice(-MAX)
      : text;
    await navigator.clipboard.writeText(payload);
    console.log('%c[已复制到剪贴板' + (text.length > MAX ? '(超长已截取尾部)' : '') + ',可直接粘贴回对话]',
      'color:#0a0;font-weight:bold');
  } catch (e) {
    console.log('[剪贴板不可用,请手动全选复制上面的输出]');
  }
  return 'PROBE_DONE: 输出已打印,请整体复制回对话';

  /* ======================= 内部实现 ======================= */

  function safeAccess(fn) { try { return fn(); } catch (e) { return false; } }

  /** 在整棵 frame 树里找第一个含 <video> 的 frame,并给出它的 URL —— 供用户切换 context。 */
  function findVideoFrame(win, depth) {
    depth = depth || 0;
    if (depth > 5) return null;
    let subs = [];
    try { subs = Array.from(win.frames || []); } catch (e) { return null; }
    for (const sub of subs) {
      let cnt = 0;
      try { cnt = sub.document.querySelectorAll('video').length; } catch (e) { cnt = 0; }
      if (cnt > 0) {
        let url = null;
        try { url = sub.location.href; } catch (e) { url = '(跨域,URL 不可见)'; }
        return { url: url, count: cnt, frame: sub };
      }
      const deep = findVideoFrame(sub, depth + 1);
      if (deep) return deep;
    }
    return null;
  }

  function frameLine(win, depth) {
    const pad = '  '.repeat(depth);
    let head;
    let count = 0;
    try { count = win.document.querySelectorAll('video').length; } catch (e) { count = -1; }
    let label;
    if (depth === 0) {
      label = '(TOP) ' + win.location.href;
    } else {
      let src = null;
      try { src = win.frameElement ? win.frameElement.src : null; } catch (e) { src = null; }
      if (!src) { try { src = win.location.href; } catch (e) { src = '(cross-origin, url hidden)'; } }
      label = src;
      label += '  [tag=' + safeAccess(() => win.frameElement.tagName) +
               ' id=' + safeAccess(() => win.frameElement.id) +
               ' name=' + safeAccess(() => win.frameElement.name) + ']';
    }
    head = pad + '├─ video=' + count + '  ' + label;
    const lines = [head];
    let subs = [];
    try { subs = Array.from(win.frames || []); } catch (e) { subs = []; }
    subs.forEach((sub) => { lines.push(frameLine(sub, depth + 1)); });
    return lines.join('\n');
  }

  async function probeVideo(v, idx) {
    const lines = [];
    const srcs = [];
    if (v.currentSrc) srcs.push('currentSrc=' + esc(v.currentSrc));
    if (v.src) srcs.push('src=' + esc(v.src));
    Array.from(v.querySelectorAll('source')).forEach((s) =>
      srcs.push('<source src=' + esc(s.src) + ' type=' + esc(s.type) + '>'));

    let mse = false;
    try { mse = !!(window.MediaSource && window.MediaSource.isTypeSupported && v.src && v.src.startsWith('blob:')); } catch (e) { mse = false; }

    lines.push('[' + idx + '] node=' + nodeStr(v));
    lines.push('    duration=' + v.duration + '  currentTime=' + round2(v.currentTime) +
               '  paused=' + v.paused + '  ended=' + v.ended);
    lines.push('    readyState=' + v.readyState + '  networkState=' + v.networkState +
               '  readyStateText=' + rsText(v.readyState));
    lines.push('    playbackRate=' + v.playbackRate + '  defaultPlaybackRate=' + v.defaultPlaybackRate);
    lines.push('    preservesPitch=' + pitchOf(v) +
               '  muted=' + v.muted + '  volume=' + v.volume);
    lines.push('    videoWidth=' + v.videoWidth + '  videoHeight=' + v.videoHeight +
               '  crossOrigin=' + esc(v.crossOrigin));
    lines.push('    width/height css=' + v.clientWidth + 'x' + v.clientHeight);
    lines.push('    buffered=' + bufferedStr(v) + '   (MSE/blob 流=' + mse + ')');
    lines.push('    sources: ' + (srcs.length ? srcs.join(' | ') : '(none)'));
    lines.push('    ancestors(6): ' + getChain(v, 6).join(' < '));
    lines.push('    video listeners: ' + (hasDevTools ? (listenersOf(v, ['play', 'playing', 'pause', 'ended', 'ratechange', 'seeking', 'timeupdate', 'waiting', 'error']).join(', ') || '(none)') : 'n/a'));
    return lines;
  }

  function nodeStr(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.className && typeof el.className === 'string') {
      s += '.' + el.className.split(/\s+/).filter(Boolean).slice(0, 4).join('.');
    }
    return s;
  }

  function getChain(el, max) {
    const chain = [];
    let cur = el;
    let i = 0;
    while (cur && cur.nodeType === 1 && i++ < max) {
      chain.push(nodeStr(cur));
      cur = cur.parentElement;
    }
    if (cur && cur.nodeType === 1) chain.push('...<' + cur.tagName.toLowerCase() + '>');
    else if (cur && cur.nodeType === 9) chain.push('#document');
    return chain;
  }

  function round2(n) { return typeof n === 'number' ? Math.round(n * 100) / 100 : n; }

  function rsText(rs) {
    return ['', 'HAVE_NOTHING', 'HAVE_METADATA', 'HAVE_CURRENT_DATA',
            'HAVE_FUTURE_DATA', 'HAVE_ENOUGH_DATA'][rs] || String(rs);
  }

  function bufferedStr(v) {
    try {
      const b = v.buffered;
      if (!b || !b.length) return '(empty)';
      const parts = [];
      for (let i = 0; i < Math.min(b.length, 4); i++) {
        parts.push(round2(b.start(i)) + '~' + round2(b.end(i)));
      }
      const last = b.end(b.length - 1);
      const pct = v.duration ? Math.round((last / v.duration) * 100) + '%' : '?';
      return parts.join(', ') + '  [共 ' + b.length + ' 段, 覆盖 ' + pct + ']';
    } catch (e) { return '(read error)'; }
  }

  function pitchOf(v) {
    if ('preservesPitch' in v) return v.preservesPitch;
    if ('mozPreservesPitch' in v) return v.mozPreservesPitch;
    if ('webkitPreservesPitch' in v) return v.webkitPreservesPitch;
    return '(unsupported)';
  }

  function propsOf(obj, key) {
    try {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      if (!d) return '(prototype default)';
      return 'own: get=' + !!d.get + ' set=' + !!d.set + ' writable=' + !!d.writable;
    } catch (e) { return '(err)'; }
  }

  function listenersOf(target, types) {
    if (!hasDevTools) return [];
    const found = [];
    for (const t of types) {
      let arr = [];
      try { arr = getEventListeners(target)[t] || []; } catch (e) { arr = []; }
      if (arr.length) found.push(t + '(' + arr.length + ')');
    }
    return found;
  }

  const RATE_RE = /^([0-9]+(\.[0-9]+)?)\s*[xX×倍]?$/;

  function collectRateUi() {
    const res = {
      'vjs-playback-rate 存在': 'false',
      'vjs-playback-rate 内可点击项': [],
      '全局 role=menuitem 中的速率文本': [],
      '所有 .vjs-menu-item 的文本': [],
      'class/id 含 rate 的元素': [],
    };

    const root = document.querySelector('.vjs-playback-rate');
    if (root) {
      res['vjs-playback-rate 存在'] = 'true  -> ' + nodeStr(root) +
        '  html=' + esc(root.innerHTML).slice(0, 120);
      const clickable = Array.from(root.querySelectorAll('*'))
        .filter((el) => /^[0-9]+(\.[0-9]+)?\s*[xX×]?$/.test(el.textContent.replace(/\s*倍速?\s*/, '').trim()))
        .map((el) => nodeStr(el) + ' text="' + esc(el.textContent) + '"');
      res['vjs-playback-rate 内可点击项'] = clickable.slice(0, 12);
    }

    res['全局 role=menuitem 中的速率文本'] = Array.from(document.querySelectorAll('[role="menuitem"]'))
      .map((el) => esc(el.textContent))
      .filter((t) => RATE_RE.test(t.replace(/\s*倍速?\s*/, '')))
      .slice(0, 12);

    res['所有 .vjs-menu-item 的文本'] = Array.from(document.querySelectorAll('.vjs-menu-item'))
      .map((el) => esc(el.textContent))
      .filter(Boolean)
      .slice(0, 12);

    res['class/id 含 rate 的元素'] = Array.from(document.querySelectorAll('[class*="rate" i],[id*="rate" i]'))
      .map((el) => nodeStr(el) + ' text="' + esc(el.textContent).slice(0, 30) + '"')
      .slice(0, 12);

    return res;
  }

  async function rateBenchmark(v) {
    const wasPlaying = !v.paused && !v.ended;
    const t0rate = v.playbackRate;
    const detail = [];
    const supported = [];
    const blocked = [];
    let rolledBack = false;

    const probes = [0.5, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 8, 16];

    for (const r of probes) {
      let applied = null;
      try {
        v.playbackRate = r;
        await WAIT(140);
        applied = v.playbackRate;
      } catch (e) {
        applied = 'throw:' + e.name;
      }
      const ok = applied === r;
      if (ok) supported.push(r);
      if (!ok) { blocked.push({ want: r, got: applied }); }
      if (applied !== r && applied === t0rate) rolledBack = true;
      detail.push('want=' + String(r).padEnd(5) + ' got=' + String(applied).padEnd(8) + (ok ? 'OK' : 'BLOCKED'));
      try { v.playbackRate = t0rate; } catch (e) { /* ignore */ }
      await WAIT(60);
    }

    await WAIT(120);
    const restored = v.playbackRate === t0rate;

    const maxRate = supported.length ? Math.max.apply(null, supported) : null;
    let verdict;
    if (!supported.length) {
      verdict = '倍速不可用:所有档位都被拒绝,适配器应走"仅播放"降级路径。';
    } else if (maxRate >= 16) {
      verdict = '倍速无上限限制:可直接设 playbackRate,建议内核用 policy.rateCeiling 自我封顶(默认 2.0)。';
    } else if (maxRate > 2) {
      verdict = '倍速上限高于 2x(=' + maxRate + '):直设可行,但仍需 ratechange 回滚自愈。';
    } else if (maxRate === 2) {
      verdict = '倍速上限 2x,与社区实现一致:优先读 UI 档位菜单,直设作为兜底。';
    } else {
      verdict = '倍速上限异常(' + maxRate + '),需人工确认页面是否处于特殊状态。';
    }

    return { wasPlaying, t0rate, restored, supportedRates: supported, maxRate,
             blocked, rolledBack, detail, verdict };
  }

  function collectAdvanceCandidates() {
    const KW = /^(下一[节章节集讲]|下一个|下一课|继续学习)$/;
    const found = { '按文本匹配的"下一节"元素': [], '含 next 的 class/id 元素': [],
                    '章节列表容器候选': [], '.prev_next / #prevNextFocusNext': [] };
    const seen = new Set();

    document.querySelectorAll('a,button,div,span,li,i').forEach((el) => {
      const own = esc(el.textContent);
      if (!own || own.length > 12) return;
      if (!KW.test(own) && !/下一/.test(own)) return;
      const key = nodeStr(el);
      if (seen.has(key)) return;
      seen.add(key);
      if (found['按文本匹配的"下一节"元素'].length < 8) {
        found['按文本匹配的"下一节"元素'].push(
          nodeStr(el) + ' text="' + own + '" visible=' + isVisible(el));
      }
    });

    Array.from(document.querySelectorAll('[class*="next" i],[id*="next" i]'))
      .slice(0, 8)
      .forEach((el) => found['含 next 的 class/id 元素'].push(
        nodeStr(el) + ' text="' + esc(el.textContent).slice(0, 24) + '"'));

    ['.chapter_item', '.posCatalog_select', '#mainid', '.chapter', '.catalog',
     '.posCatalog', '#courseCatalog', '.zt_main', '.chapterList']
      .forEach((sel) => {
        let n = -1;
        try { n = document.querySelectorAll(sel).length; } catch (e) { n = -2; }
        if (n > 0) {
          const first = document.querySelector(sel);
          found['章节列表容器候选'].push(sel + ' ×' + n + '  first=' + nodeStr(first) +
            ' text="' + esc(first.textContent).slice(0, 40) + '"');
        }
      });

    ['.prev_next', '#prevNextFocusNext'].forEach((sel) => {
      let n = -1;
      try { n = document.querySelectorAll(sel).length; } catch (e) { n = -2; }
      if (n > 0) found['.prev_next / #prevNextFocusNext'].push(sel + ' ×' + n);
    });

    return found;
  }

  function isVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  }
})();

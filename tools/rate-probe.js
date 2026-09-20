/* =============================================================================
 * 超星倍速能力探测 · 精简版 (只读,不做任何修改)
 * -----------------------------------------------------------------------------
 * 用途:回答三个决定实现路径的问题:
 *         1. 倍速上限是多少?(能不能超过 2x)
 *         2. 该点 UI 档位菜单,还是可以直接写 video.playbackRate?
 *         3. 设上去之后会不会被播放器回滚?
 *
 * 支持自动穿透 iframe:超星的播放器在第 3 层嵌套里
 *   top(studentstudy) → #iframe(knowledge/cards) → (无名)ananas/modules/video
 * 因此在【外层主页面】直接运行本脚本也能找到视频;若某层是跨域(浏览器安全策略
 * 不允许),脚本会打印出那一层的 URL,并告诉你下一步怎么做。
 *
 * 用法:
 *   1. 视频课页面按 F12 → 切到【控制台/Console】
 *   2. 粘贴本文件全部内容 → 回车,等约 3 秒
 *   3. 把输出贴回来(会自动复制到剪贴板)
 *
 * 只读保证:唯一的写操作是记录 playbackRate 原值 → 逐个试档位 → 恢复原值。
 * ========================================================================== */

// 整段是一个"括号包住的 IIFE",这是控制台能接受的形式:
// 控制台的求值语义是 eval(代码),顶层 `return` 会直接报 Illegal return statement;
// 而 (async function(){...})() 是表达式,控制台/测试台/压缩器都接受。
(async function () {
  'use strict';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  const L = (s = '') => out.push(s);

  L('=== CHAOXING RATE PROBE v2 ===');
  L('href : ' + location.href);
  L('isTop: ' + (window.top === window.self));
  L('');

  /* ---------- 0. 穿透 iframe 找视频 ----------
   * 逐层深入:同源的直接进,跨域的记录 URL 后停止(浏览器不允许继续)。
   * 这样无论脚本跑在哪一层,都能找到视频或给出明确的下一步。 */
  const scan = { video: null, chain: [], blocked: null, visited: 0 };

  function walk(win, path, depth) {
    if (scan.video || depth > 6 || scan.visited > 40) return;
    scan.visited++;

    let doc = null;
    try { doc = win.document; } catch (e) { doc = null; }
    if (!doc) {
      scan.blocked = { url: safeUrl(win), path: path };
      return;
    }

    let vids = [];
    try { vids = Array.from(doc.querySelectorAll('video')); } catch (e) { vids = []; }
    if (vids.length) {
      const usable = vids.find((x) => Number.isFinite(x.duration) || x.readyState > 0) || vids[0];
      scan.video = usable;
      scan.chain = path.concat([{ url: safeUrl(win), self: true, count: vids.length }]);
      return;
    }

    let subs = [];
    try { subs = Array.from(win.frames || []); } catch (e) { subs = []; }
    subs.forEach((sub, idx) => {
      if (scan.video || scan.blocked) return;
      let tag = 'iframe';
      try {
        const fe = sub.frameElement;
        if (fe) tag = '<' + fe.tagName.toLowerCase() + (fe.id ? '#' + fe.id : '') + '>';
      } catch (e) { /* 跨域拿不到 frameElement */ }
      walk(sub, path.concat([{ url: safeUrl(sub), label: tag, index: idx }]), depth + 1);
    });
  }

  function safeUrl(win) {
    try { return win.location.href; } catch (e) { return '(跨域,URL 不可见)'; }
  }

  walk(window, [{ url: location.href, label: 'SELF' }], 0);

  L('--- 0. FRAME 穿透 ---');
  scan.chain.forEach((f, i) => {
    L('  ' + '  '.repeat(i) + (f.label || '') + ' ' + (f.url || '') +
      (f.count ? '   [video=' + f.count + ']' : ''));
  });
  L('  访问过的 frame 数: ' + scan.visited);

  if (!scan.video) {
    L('');
    if (scan.blocked) {
      L('>>> 被浏览器安全策略挡住,无法继续进入这一层:');
      L('    ' + scan.blocked.url);
      L('');
      L('>>> 下一步(两种办法任选一种):');
      L('    A. 把上面的 URL 复制到浏览器【新标签页】打开,然后在新标签页按 F12');
      L('       → 控制台 → 粘贴本脚本 → 回车。');
      L('    B. 在 DevTools 点【元素/Elements】→ 按 Ctrl+F 搜 "ananas"');
      L('       → 选中那个 iframe 标签 → 右键【在控制台中显示函数定义所在位置】或');
      L('          在控制台左上角 "top ▾" 里选中它。');
    } else {
      L('>>> 整棵 frame 树里都没有 <video>:');
      L('    可能视频节点还没点开,或者页面还没加载完。请确认画面上已经出现视频。');
    }
    return finish();
  }

  const v = scan.video;
  L('');
  L('--- 1. 视频节点 ---');
  L('node        : ' + describe(v));
  const anc = [];
  for (let el = v, i = 0; el && i < 6; el = el.parentElement, i++) {
    anc.push(describe(el));
  }
  L('ancestors   : ' + anc.join(' < '));
  L('duration    : ' + v.duration + 's   currentTime=' + v.currentTime +
    '   paused=' + v.paused + '   ended=' + v.ended);
  L('readyState  : ' + v.readyState + ' (4=可播)   videoWidth=' + v.videoWidth);
  L('playbackRate: ' + v.playbackRate + '   defaultPlaybackRate=' + v.defaultPlaybackRate);
  L('preserves   : ' + pitch(v) + '   (是否保持音调)');
  L('muted/vol   : ' + v.muted + ' / ' + v.volume);
  L('');

  /* --- 2. 倍速 UI 结构(在视频所在的那个 document 里查) --- */
  const vdoc = (v.ownerDocument || document);
  L('--- 2. 倍速控件 ---');
  let root = null;
  try { root = vdoc.querySelector('.vjs-playback-rate'); } catch (e) { root = null; }
  L('vjs-playback-rate 存在: ' + !!root);
  if (root) {
    L('  节点: ' + describe(root));
    L('  当前文本: "' + tidy(root.textContent).slice(0, 60) + '"');
    const items = Array.from(root.querySelectorAll('*'))
      .filter((el) => /^\d+(\.\d+)?$/.test(tidy(el.textContent)));
    L('  内部档位项: ' + (items.length
      ? items.map((el) => '"' + tidy(el.textContent) + '"@' + describe(el)).join(', ')
      : '(未展开,菜单可能是隐藏的 —— 请看下面的能力测试结果)'));
  }
  let allMenu = [];
  try {
    allMenu = Array.from(vdoc.querySelectorAll('.vjs-menu-item, [role="menuitem"]'))
      .map((el) => tidy(el.textContent)).filter(Boolean).slice(0, 15);
  } catch (e) { /* ignore */ }
  L('  菜单项文本: ' + (allMenu.length ? JSON.stringify(allMenu) : '(无)'));
  let rateish = [];
  try {
    rateish = Array.from(vdoc.querySelectorAll('[class*="rate" i],[id*="rate" i]'))
      .map(describe).slice(0, 10);
  } catch (e) { /* ignore */ }
  L('  class/id 含 rate 的元素: ' + (rateish.length ? rateish.join(', ') : '(无)'));
  L('');

  /* --- 3. 播放器是否重写了 playbackRate --- */
  L('--- 3. 属性描述符(判断谁在控制倍速) ---');
  ['playbackRate', 'play', 'pause', 'currentTime', 'muted', 'volume'].forEach((k) => {
    let d = null;
    try { d = Object.getOwnPropertyDescriptor(v, k); } catch (e) { /* ignore */ }
    L('  ' + k.padEnd(14) + ': ' + (d
      ? '实例上被重写  get=' + !!d.get + ' set=' + !!d.set + ' writable=' + !!d.writable
      : '未重写(走原型,直设应该有效)'));
  });
  L('');

  /* --- 4. 基准测试(核心) ---
   * 关键区分(真机数据换来的教训):
   *   "拒绝" = 超范围的值落到固定值(真实 video.js 落到 1),说明播放器不支持该档位;
   *   "回滚" = 设任何值都被改回同一个值,说明有别的脚本在抢倍速控制权。
   * 两者对策完全不同:拒绝 → 换档位;回滚 → 必须写自愈回路。
   * 早期版本把两者混为一谈,导致在真实页面上误报"会回滚",故此处显式分辨。 */
  L('--- 4. 倍速基准测试 ---');
  const wasPlaying = !v.paused && !v.ended;
  const t0 = v.playbackRate;
  const supported = [];
  const blocked = [];
  const fallbackTargets = new Map();  // 被拒时落到的值 → 出现次数
  const wall = { value: null, count: 0 };  // 回滚嫌疑:所有取值都落到同一个值

  const probes = [0.5, 1, 1.25, 1.5, 2, 2.5, 3, 4, 8, 16];
  let rejected = 0;

  for (const r of probes) {
    let got = null;
    try {
      v.playbackRate = r;
      await wait(140);
      got = v.playbackRate;
    } catch (e) { got = 'throw:' + e.name; }
    if (got === r) {
      supported.push(r);
    } else {
      rejected++;
      blocked.push(r + '→' + got);
      const key = String(got);
      fallbackTargets.set(key, (fallbackTargets.get(key) || 0) + 1);
      if (wall.value === null) { wall.value = got; wall.count = 1; }
      else if (wall.value === got) { wall.count++; }
      else { wall.value = 'MIXED'; wall.count = 0; }
    }
    L('  want=' + String(r).padEnd(5) + ' got=' + String(got).padEnd(8) +
      (got === r ? '可设' : '被拒'));
    try { v.playbackRate = t0; } catch (e) { /* ignore */ }
    await wait(60);
  }
  await wait(150);
  const restored = v.playbackRate === t0;
  const max = supported.length ? Math.max.apply(null, supported) : null;

  const fallbackList = Array.from(fallbackTargets.entries())
    .map(([k, n]) => k + '×' + n).join(', ') || '(无)';

  L('');
  L('wasPlaying     : ' + wasPlaying + '  (false 时结论最干净)');
  L('supportedRates : ' + JSON.stringify(supported));
  L('maxRate        : ' + max);
  L('blocked        : ' + (blocked.length ? blocked.join(', ') : '(无)'));
  L('fallbackTo     : ' + fallbackList + '  (被拒的值落到了哪里 —— 落到 1 说明是"拒绝档位",不是"回滚")');
  // 回滚的判定用"最小值是否被接受"这个判据,理由是它在真实场景里最稳健:
  //   真回滚   : 连 0.5x 都留不住 → supported 里出现空洞(实测可能只剩 [2]);
  //   夹取上限 : 0.5x 照常接受   → supported 必然是探测表开头连续的一段;
  //   video.js : 超范围值落到 1  → 被拒值全为 1,单独排除。
  // 早期版本用"拒绝次数 + 落点一致"来判,会把"就近夹取到上限"误报成回滚。
  const minProbe = probes[0];
  const wallValue = wall.value === 'MIXED' ? null : wall.value;
  const looksLikeRollback = rejected >= 3 &&
                            supported.indexOf(minProbe) === -1 &&
                            String(wallValue) !== '1';
  L('rateRolledBack : ' + looksLikeRollback +
    '  (true = 设任何值都被改回同一个值,需要自愈回路;因落到 1 的拒绝行为不算回滚)');
  L('restoredToOrig : ' + restored + '  (能否把倍速还原成原值 —— 也是"没有人在抢控制权"的证据)');
  L('');
  L('>>> 结论: ' + verdict(max, supported.length, looksLikeRollback, {
    supported: supported, fallbackList: fallbackList, restored: restored, rejected: rejected,
  }));

  /* --- 5. 防挂机监听(只在 DevTools 控制台里可用) --- */
  L('');
  L('--- 5. 防挂机 ---');
  if (typeof getEventListeners === 'function') {
    const types = ['pause', 'ratechange', 'seeking', 'waiting', 'play', 'playing', 'ended'];
    const onVideo = [];
    for (const t of types) {
      const n = (getEventListeners(v)[t] || []).length;
      if (n) onVideo.push(t + '(' + n + ')');
    }
    L('  video 上的监听: ' + (onVideo.join(', ') || '(无)'));
    const vwin = vownerWindow(v);
    const docL = [];
    for (const t of ['visibilitychange', 'blur', 'focus']) {
      const n = (getEventListeners(vdoc)[t] || []).length;
      if (n) docL.push(t + '(' + n + ')');
    }
    L('  video 所在 document 的监听: ' + (docL.join(', ') || '(无)'));
    const winL = [];
    if (vwin) {
      for (const t of ['blur', 'focus']) {
        const n = (getEventListeners(vwin)[t] || []).length;
        if (n) winL.push(t + '(' + n + ')');
      }
    }
    L('  video 所在 window 的监听: ' + (winL.join(', ') || '(无)'));
    L('  → 若 document 有 visibilitychange 或 window 有 blur,说明切标签/最小化时会被暂停');
  } else {
    L('  (getEventListeners 不可用,跳过;不影响倍速结论)');
  }

  return finish();

  /* ---------- 工具 ---------- */
  function tidy(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function describe(el) {
    if (!el || !el.tagName) return '(?)';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (typeof el.className === 'string' && el.className.trim()) {
      s += '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.');
    }
    return s;
  }
  function pitch(el) {
    if ('preservesPitch' in el) return el.preservesPitch;
    if ('webkitPreservesPitch' in el) return el.webkitPreservesPitch;
    return '(不支持)';
  }
  function vownerWindow(el) {
    try { return el.ownerDocument.defaultView; } catch (e) { return null; }
  }
  function verdict(max, count, rollback, info) {
    info = info || {};
    // 回滚优先判定:只有"设任何值都被改回同一个值"才是回滚,对策是自愈回路。
    // 注意被拒后落到 1 属于正常"拒绝档位"行为(video.js 的已知实现),不能算回滚。
    if (rollback) {
      return '播放器会回滚倍速(设任何值都被改回同一个值):需要实现 ratechange 自愈回路' +
             '(被改回后在 300ms 内重设,并限制重试次数),否则倍速功能形同虚设。';
    }
    if (!count) {
      return '倍速完全不可用:所有档位都被拒绝,只能 1x 播放。' +
             (info.fallbackList && info.fallbackList !== '(无)'
               ? '被拒的值落到: ' + info.fallbackList + '。' : '');
    }
    const rates = JSON.stringify(info.supported || []);
    const base = '可设档位 ' + rates + ',实际上限 ' + max + 'x;' +
      '被拒的值落到 ' + (info.fallbackList || '(无)') + ' —— 这是"拒绝档位"而非"回滚倍速"';
    const tail = info.restored
      ? ',且能把倍速还原成原值(说明没有别的脚本在抢控制权)'
      : ',但还原失败(需进一步确认是否有脚本干预)';
    return base + tail + '。实现方式:直接写 video.playbackRate = ' + max + ' 即可,' +
      '不必去点 UI 档位菜单。';
  }
  function finish() {
    const text = out.join('\n');
    console.log(text);
    try {
      navigator.clipboard.writeText(text);
      console.log('%c[已复制到剪贴板,可直接粘贴回对话]', 'color:#0a0;font-weight:bold');
    } catch (e) {
      console.log('[剪贴板不可用,请手动全选复制上面的输出]');
    }
    return 'RATE_PROBE_DONE';
  }
})();

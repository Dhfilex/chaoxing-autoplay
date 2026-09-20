/* =============================================================================
 * tools/probe-completion.js —— 探测"已完成"标记的 DOM 结构(只读)
 * -----------------------------------------------------------------------------
 * 目的:为实现"跳过已看完的视频"采集事实。需要回答四个问题:
 *   1. 章节树里"已完成"在 DOM 里怎么表示(class?子元素?属性?)
 *   2. 每个节点的稳定标识是什么(id?data-*?)
 *   3. 当前正在播放的是哪一个节点(靠什么字段匹配)
 *   4. 站点自己是否会自动跳过已完成的节点
 *
 * ===== 使用方法(一条命令,不用手工粘贴长代码)=====
 *   1. 在超星课程视频页按 F12 → 切到【控制台/Console】
 *   2. 粘贴【下面这一行】并回车:
 *
 *      location.href = 'data:text/html,<body style="font:14px sans-serif;padding:24px"><h3>正在生成探测脚本…</h3><textarea id=t style="width:96vw;height:80vh;font:11px monospace"></textarea><script>fetch("URL占位").then(r=>r.text()).then(s=>{t.value=s;t.select();document.querySelector("h3").textContent="已生成!代码已全选,按 Ctrl+C 复制,再切回课程页控制台粘贴运行"})<\/script></body>'
 *
 *      (上面这行里的 URL占位 会被替换成脚本地址 —— 实际交付时给的是完整可用的一行)
 *
 *   3. 在新标签页里按 Ctrl+C 复制,切回课程页控制台 Ctrl+V 粘贴并回车
 *   4. 把输出贴回来
 *
 * 只读保证:不修改任何 DOM、不点击任何东西、不发起任何请求。
 * ========================================================================== */

(async function probeCompletion() {
  'use strict';

  const out = [];
  const L = (s = '') => out.push(s);

  const esc = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const shortCls = (el) => {
    if (!el || typeof el.className !== 'string') return '';
    return el.className.trim().split(/\s+/).slice(0, 6).join('.');
  };
  const attrsOf = (el) => {
    if (!el || !el.attributes) return '';
    const parts = [];
    for (const a of Array.from(el.attributes)) {
      if (a.name === 'class' || a.name === 'style') continue;
      parts.push(`${a.name}="${String(a.value).slice(0, 30)}"`);
    }
    return parts.join(' ');
  };
  const describe = (el) => {
    if (!el) return '(null)';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const c = shortCls(el);
    if (c) s += '.' + c;
    const a = attrsOf(el);
    if (a) s += ' [' + a + ']';
    return s;
  };

  L('=== CHAOXING COMPLETION PROBE ===');
  L('time       : ' + new Date().toISOString());
  L('player href: ' + location.href);
  L('');

  /* ---------- 0. 当前播放节点的标识 ---------- */
  L('--- 0. 当前播放节点(用于与章节树匹配) ---');
  const playerParams = (() => {
    const p = new URLSearchParams(location.search);
    const o = {};
    for (const [k, v] of p.entries()) o[k] = v;
    return o;
  })();
  L('URL 参数: ' + JSON.stringify(playerParams));

  // 播放器 frame 里的父级/祖先 URL 也带上(课程与章节 id 常在外层)
  const chain = [];
  (function walk(w, depth) {
    if (depth > 5) return;
    let href = '(跨域)';
    try { href = w.location.href; } catch { /* 跨域 */ }
    chain.push('  '.repeat(depth) + depth + ': ' + href);
    let subs = [];
    try { subs = Array.from(w.frames || []); } catch { /* 跨域 */ }
    subs.forEach((s) => walk(s, depth + 1));
  })(window, 0);
  L('frame 链(相对自身):');
  chain.forEach(L);

  // 向上取祖先 URL 里的 id 参数
  L('');
  L('祖先 URL 中的 id 参数:');
  let w = window;
  for (let i = 0; i < 5; i++) {
    if (w === w.parent) break;
    try { w = w.parent; } catch { break; }
    let href = '(跨域)';
    try { href = w.location.href; } catch { /* 跨域 */ }
    let qs = '';
    try {
      const p = new URLSearchParams(new URL(href).search);
      const keep = {};
      for (const [k, v] of p.entries()) {
        if (/id|knowledge|chapter|course|clazz|cell/i.test(k)) keep[k] = v;
      }
      qs = JSON.stringify(keep);
    } catch { qs = '(解析失败)'; }
    L(`  [${i + 1}] ${qs}`);
  }
  L('');

  /* ---------- 1. 在每一层祖先/子 frame 里找"已完成"标记 ---------- */
  const DONE_RE = /已完成|已学完|已观看|完成$/;

  function scanDoc(doc, label) {
    const lines = [];
    let doneNodes = [];
    try {
      // 找任何文本恰为"已完成/已学完"的叶子元素
      const all = doc.querySelectorAll('*');
      for (const el of all) {
        if (el.children.length > 0) continue;           // 只看叶子
        const t = esc(el.textContent);
        if (!t || t.length > 8) continue;
        if (!DONE_RE.test(t)) continue;
        doneNodes.push(el);
      }
    } catch (e) {
      lines.push(`  ${label}: 扫描异常 ${e.message}`);
      return lines;
    }

    lines.push(`  ${label}: 找到 ${doneNodes.length} 个"已完成"标记`);
    doneNodes.slice(0, 6).forEach((el, i) => {
      lines.push(`    [${i}] ${describe(el)}  text="${esc(el.textContent)}"`);
      // 往上找 3 层,看它的容器长什么样(容器的 class 才是我们要的选择器)
      let cur = el.parentElement;
      for (let d = 1; d <= 3 && cur; d++) {
        lines.push(`         ↑${d} ${describe(cur)}  text="${esc(cur.textContent).slice(0, 34)}"`);
        cur = cur.parentElement;
      }
      // 兄弟节点里是否有图标类元素
      const sibs = Array.from(el.parentElement ? el.parentElement.children : [])
        .filter((s) => s !== el).slice(0, 5)
        .map((s) => describe(s));
      if (sibs.length) lines.push(`         兄弟: ${sibs.join(' | ')}`);
    });
    return lines;
  }

  L('--- 1. "已完成"标记的 DOM 结构 ---');
  L('[self]');
  scanDoc(document, 'self').forEach(L);

  const frames = [];
  (function collect(w, depth) {
    if (depth > 5) return;
    let subs = [];
    try { subs = Array.from(w.frames || []); } catch { return; }
    subs.forEach((s) => { frames.push({ win: s, depth: depth + 1 }); collect(s, depth + 1); });
  })(window, 0);
  frames.forEach(({ win, depth }) => {
    let label = 'child-depth' + depth;
    try { label += ' ' + win.location.href.replace(/^https?:\/\/[^/]+/, '').slice(0, 46); } catch { label += ' (跨域)'; }
    L('[' + label + ']');
    let doc = null;
    try { doc = win.document; } catch { L('  (跨域,无法访问)'); return; }
    scanDoc(doc, 'child').forEach(L);
  });
  L('');

  /* ---------- 2. 章节树行结构(id / class / 完成标记) ---------- */
  L('--- 2. 章节树行结构 ---');
  const ROW_SELECTORS = ['.posCatalog_select', '.chapter_item', '.catalog_item', '[class*="catalog"]'];
  const scanned = new Set();

  function scanRows(doc, label) {
    for (const sel of ROW_SELECTORS) {
      let rows = [];
      try { rows = Array.from(doc.querySelectorAll(sel)); } catch { continue; }
      if (!rows.length) continue;
      if (scanned.has(label + sel)) continue;
      scanned.add(label + sel);
      L(`  ${label} ${sel}: 共 ${rows.length} 行`);
      rows.slice(0, 5).forEach((r, i) => {
        L(`    [${i}] ${describe(r)}`);
        L(`        text="${esc(r.textContent).slice(0, 40)}"`);
        // 行内子元素(完成标记往往在这里)
        const kids = Array.from(r.children).slice(0, 6).map(describe);
        if (kids.length) L(`        子元素: ${kids.join(' | ')}`);
      });
      // 统计哪些行含"已完成"
      const doneCount = rows.filter((r) => DONE_RE.test(esc(r.textContent))).length;
      L(`    其中含"已完成"字样的行: ${doneCount} / ${rows.length}`);
      break;   // 每个 document 只报第一种命中的行选择器
    }
  }

  scanRows(document, 'self');
  frames.forEach(({ win, depth }) => {
    let doc = null;
    try { doc = win.document; } catch { return; }
    let label = 'child-d' + depth;
    try { label += ' ' + win.location.href.replace(/^https?:\/\/[^/]+/, '').slice(0, 30); } catch { /* 跨域 */ }
    scanRows(doc, label);
  });
  L('');

  /* ---------- 3. 站点自身是否有"自动跳过"逻辑的线索 ---------- */
  L('--- 3. 其他线索 ---');
  const hints = [
    'a[onclick*="getTeacherAjax"]',
    '.posCatalog_select .icon',
    '[class*="finish"]',
    '[class*="complete"]',
    '[class*="done"]',
    '[class*="progress"]',
  ];
  for (const sel of hints) {
    let n = -1;
    try { n = document.querySelectorAll(sel).length; } catch { n = -2; }
    L(`  self ${sel}: ${n}`);
  }
  L('  (若 [class*="finish"|complete|done] 命中,说明站点的完成状态用的是这些类名)');
  L('');

  L('=== PROBE END ===');

  const text = out.join('\n');
  console.log(text);
  try {
    await navigator.clipboard.writeText(text);
    console.log('%c[已复制到剪贴板,可直接粘贴回对话]', 'color:#0a0;font-weight:bold');
  } catch {
    console.log('[剪贴板不可用,请手动全选复制上面的输出]');
  }
  return 'COMPLETION_PROBE_DONE';
})();

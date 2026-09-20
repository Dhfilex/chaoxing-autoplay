/* =============================================================================
 * tools/probe-dialog.js —— 探测"是否去完成任务"确认弹窗的 DOM 结构(只读)
 * -----------------------------------------------------------------------------
 * 背景:某节视频播完后点"下一节",站点会弹出询问:
 *   "当前章节还有任务点未完成,是否去完成?"
 * 并同时提供"继续下一节"的选项(用户可自行选择)。
 *
 * 我的程序目前不认识这个弹窗,点完"下一节"后就傻等,最后误判为
 * "被任务强制拦住"。要正确处理,必须知道:
 *   1. 弹窗容器是什么(class/id/层数);
 *   2. "继续下一节"那个选项的真实文本与选择器;
 *   3. 弹窗在哪个 frame 里(播放器 frame 还是祖先层);
 *   4. 有没有 iframe 形式的弹窗(那需要跨 frame 点击)。
 *
 * ===== 使用方法 =====
 *   1. 让视频播完(或直接拖到结尾),触发那个弹窗让它**停留在屏幕上**
 *   2. F12 → 控制台 → 粘贴下面全部代码 → 回车
 *   3. 输出会自动进剪贴板,粘回来给我
 *
 * 只读保证:只读取 DOM 结构,**不点击任何东西** —— 免得把你的页面搞乱。
 * ========================================================================== */

(async function probeDialog() {
  'use strict';

  const out = [];
  const L = (s = '') => out.push(s);
  const esc = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  const describe = (el) => {
    if (!el) return '(null)';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (typeof el.className === 'string' && el.className.trim()) {
      s += '.' + el.className.trim().split(/\s+/).slice(0, 5).join('.');
    }
    return s;
  };

  const isVisible = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      let cur = el, d = 0;
      while (cur && d++ < 12) {
        const st = cur.style;
        if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
        cur = cur.parentElement;
      }
      return true;
    } catch { return false; }
  };

  L('=== CHAOXING DIALOG PROBE ===');
  L('time : ' + new Date().toISOString());
  L('href : ' + location.href);
  L('');

  /* ---------- 关键动作与选项文本 ---------- */
  const ASK_RE = /是否去完成|还有任务点|任务点未完成|是否继续|去完成|未完成的任务/;
  const GO_RE = /继续下一节|下一节|继续学习|直接进入|去学习|确定|确认|仍然|跳过/;

  /* ---------- 收集所有 frame(含自身)---------- */
  const scopes = [{ w: window, label: 'self' }];
  (function collect(win, depth) {
    if (depth > 5) return;
    let subs = [];
    try { subs = Array.from(win.frames || []); } catch { return; }
    subs.forEach((s, i) => {
      let tag = 'child-d' + (depth + 1) + '-' + i;
      try {
        const fe = s.frameElement;
        if (fe) tag += '(' + fe.tagName.toLowerCase() + (fe.id ? '#' + fe.id : '') + ')';
      } catch { /* 跨域 */ }
      scopes.push({ w: s, label: tag });
      collect(s, depth + 1);
    });
  })(window, 0);

  /* ---------- 1. 找"询问"文本所在元素 ---------- */
  L('--- 1. 询问文本定位 ---');
  let askFound = 0;
  for (const { w, label } of scopes) {
    let doc = null;
    try { doc = w.document; } catch { continue; }
    let els = [];
    try { els = Array.from(doc.querySelectorAll('div,p,span,td,h1,h2,h3,section')); } catch { continue; }

    for (const el of els) {
      // 只看叶子或近叶子,避免把整页都算进去
      const txt = esc(el.textContent);
      if (!txt || txt.length > 60) continue;
      if (!ASK_RE.test(txt)) continue;
      if (el.children.length > 3) continue;
      if (!isVisible(el)) continue;
      askFound++;
      L(`  [${label}] ${describe(el)}`);
      L(`      text="${txt}"`);
      // 向上 3 层找容器
      let cur = el.parentElement;
      for (let d = 1; d <= 3 && cur; d++) {
        L(`      ↑${d} ${describe(cur)}  text="${esc(cur.textContent).slice(0, 60)}"`);
        cur = cur.parentElement;
      }
      // 同容器里的按钮候选
      const box = el.closest ? (el.closest('[class*="dialog"],[class*="popup"],[class*="mask"],[class*="tips"],[class*="confirm"]') || el.parentElement) : el.parentElement;
      if (box) {
        L(`      容器 ${describe(box)}`);
        const btns = Array.from(box.querySelectorAll('a,button,span,div,em,input[type=button]'))
          .filter((b) => {
            const t = esc(b.textContent);
            return t && t.length <= 16 && isVisible(b) && (GO_RE.test(t) || /去完成|取消|关闭/.test(t));
          });
        btns.slice(0, 12).forEach((b) => {
          const attrs = [];
          if (b.attributes) for (const a of Array.from(b.attributes)) {
            if (a.name === 'style') continue;
            attrs.push(`${a.name}="${String(a.value).slice(0, 40)}"`);
          }
          L(`        选项 ${describe(b)} text="${esc(b.textContent)}" ${attrs.join(' ')}`);
        });
        if (!btns.length) L('        (容器内没找到候选按钮)');
      }
      if (askFound >= 4) break;
    }
    if (askFound >= 4) break;
  }
  if (!askFound) {
    L('  未找到询问文本 —— 弹窗可能已经关闭,或文本用词不同。');
    L('  请确认弹窗**正停留在屏幕上**时再运行本脚本。');
  }
  L('');

  /* ---------- 2. 找可见的遮罩/对话框容器 ---------- */
  L('--- 2. 可见的对话框/遮罩容器 ---');
  const BOX_SEL = [
    '.layui-layer', '.layui-layer-content', '.layui-layer-btn',
    '[class*="mask"]', '[class*="dialog"]', '[class*="popup"]',
    '[class*="tanBox"]', '[class*="tips"]', '[class*="confirm"]',
    '[role="dialog"]', '.modal', '.ant-modal', '.el-dialog',
    'iframe[class*="layer"]', 'iframe[id*="layer"]',
  ];
  for (const { w, label } of scopes) {
    let doc = null;
    try { doc = w.document; } catch { continue; }
    for (const sel of BOX_SEL) {
      let list = [];
      try { list = Array.from(doc.querySelectorAll(sel)); } catch { continue; }
      const vis = list.filter(isVisible);
      if (!vis.length) continue;
      L(`  [${label}] ${sel}: 共 ${list.length} 个,可见 ${vis.length} 个`);
      vis.slice(0, 3).forEach((el) => {
        L(`      ${describe(el)}  text="${esc(el.textContent).slice(0, 70)}"`);
      });
    }
  }
  L('');

  /* ---------- 3. 疑似"继续下一节"的可见可点元素 ---------- */
  L('--- 3. 疑似"继续下一节"的可见可点元素(全局)---');
  const seen = new Set();
  for (const { w, label } of scopes) {
    let doc = null;
    try { doc = w.document; } catch { continue; }
    let els = [];
    try { els = Array.from(doc.querySelectorAll('a,button,span,div,em')); } catch { continue; }
    const hits = els.filter((el) => {
      const t = esc(el.textContent);
      if (!t || t.length > 14) return false;
      if (!/继续下一节|下一节|继续学习|直接进入|去学习/.test(t)) return false;
      return isVisible(el);
    });
    for (const el of hits) {
      const key = describe(el) + '|' + esc(el.textContent);
      if (seen.has(key)) continue;
      seen.add(key);
      const attrs = [];
      if (el.attributes) for (const a of Array.from(el.attributes)) {
        if (a.name === 'style') continue;
        attrs.push(`${a.name}="${String(a.value).slice(0, 50)}"`);
      }
      // 记录它是否在某个对话框容器内 —— 这决定"该不该点"
      let inBox = '否';
      try {
        if (el.closest && el.closest('[class*="layer"],[class*="dialog"],[class*="popup"],[class*="mask"],[class*="tip"]')) inBox = '是';
      } catch { /* 忽略 */ }
      L(`  [${label}] ${describe(el)} text="${esc(el.textContent)}" 在对话框内=${inBox}`);
      L(`      ${attrs.join(' ')}`);
    }
  }
  L('');

  /* ---------- 4. iframe 形式的弹窗 ---------- */
  L('--- 4. iframe 形式的弹窗(需要跨 frame 点击)---');
  for (const { w, label } of scopes) {
    let doc = null;
    try { doc = w.document; } catch { continue; }
    let ifr = [];
    try { ifr = Array.from(doc.querySelectorAll('iframe')); } catch { continue; }
    ifr.forEach((f) => {
      const src = f.src || '';
      if (!src || src === 'about:blank') return;
      if (!/layer|dialog|popup|tip|confirm|mask/i.test(src + ' ' + (f.className || '') + ' ' + (f.id || ''))) return;
      L(`  [${label}] ${describe(f)} src="${src.slice(0, 90)}" 可见=${isVisible(f)}`);
    });
  }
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
  return 'DIALOG_PROBE_DONE';
})();

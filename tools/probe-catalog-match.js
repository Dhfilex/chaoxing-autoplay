/* =============================================================================
 * tools/probe-catalog-match.js —— 解决"当前播放节点 ↔ 章节树行"的匹配键
 * -----------------------------------------------------------------------------
 * 上一轮探测已确认:
 *   完成标记 = span.icon_Completed(图标元素,无文本)
 *   课程行   = div#cur<数字>.posCatalog_select
 *   行内还有 span.posCatalog_name[onclick]
 * 但播放器 frame 的 knowledgeid 与任何行 id 都对不上(两者不是同一套 id)。
 * 因此本脚本要找出**真正可用的匹配键**。
 *
 * 用法同上一轮:打开 tools/probe-catalog-match.html → 复制 → 课程页控制台粘贴回车
 * 只读保证:不修改 DOM、不点击、不发请求。
 * ========================================================================== */

(async function probeCatalogMatch() {
  'use strict';

  const out = [];
  const L = (s = '') => out.push(s);
  const esc = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const attr = (el, n) => (el && el.getAttribute ? el.getAttribute(n) : null);

  L('=== CATALOG MATCH PROBE ===');
  L('player href : ' + location.href);
  L('');

  /* ---------- 0. 播放器自身的所有可用标识 ---------- */
  L('--- 0. 播放器 frame 的可用标识 ---');
  const p = new URLSearchParams(location.search);
  const allParams = {};
  for (const [k, v] of p.entries()) allParams[k] = v;
  L('URL 参数: ' + JSON.stringify(allParams));

  // 播放器页面里是否有隐藏字段/脚本变量暴露 id
  const hints = ['input[type=hidden]', 'meta', '[data-objectid]', '[data-knowledgeid]'];
  for (const sel of hints) {
    let list = [];
    try { list = Array.from(document.querySelectorAll(sel)); } catch { continue; }
    if (!list.length) continue;
    L(`  ${sel}: ${list.length} 个`);
    list.slice(0, 8).forEach((el) => {
      const name = attr(el, 'name') || attr(el, 'property') || attr(el, 'data-objectid') || attr(el, 'data-knowledgeid');
      const val = attr(el, 'value') || attr(el, 'content');
      if (name || val) L(`    ${el.tagName.toLowerCase()} name="${name}" value="${String(val).slice(0, 40)}"`);
    });
  }

  // 全局变量里可能的 id(超星常用 attachment/objectid)
  L('  全局变量探测(location.search 里的值是否出现在别处):');
  const kv = Object.entries(allParams).filter(([k]) => /id/i.test(k));
  L('    id 类参数: ' + JSON.stringify(kv));
  L('');

  /* ---------- 1. 向上取祖先 frame 里的所有 id 参数 ---------- */
  L('--- 1. 祖先 frame 的 id 参数 ---');
  let w = window;
  for (let i = 0; i < 6; i++) {
    if (w === w.parent) break;
    try { w = w.parent; } catch { break; }
    let href = '(跨域)';
    try { href = w.location.href; } catch { /* 跨域 */ }
    let keep = {};
    try {
      const q = new URLSearchParams(new URL(href).search);
      for (const [k, v] of q.entries()) if (/id|knowledge|chapter|course|clazz|object|cell|job/i.test(k)) keep[k] = v;
    } catch { keep = { error: '解析失败' }; }
    L(`  [${i + 1}] ${JSON.stringify(keep)}`);
  }
  L('');

  /* ---------- 2. 深入检查"已完成"那一行的完整结构 ---------- */
  L('--- 2. 已完成行的完整结构(含所有属性) ---');

  function dumpRow(row, label) {
    const lines = [];
    const attrs = [];
    if (row.attributes) {
      for (const a of Array.from(row.attributes)) {
        attrs.push(`${a.name}="${String(a.value).slice(0, 50)}"`);
      }
    }
    lines.push(`  ${label} ${row.tagName.toLowerCase()} ${attrs.join(' ')}`);
    lines.push(`    text="${esc(row.textContent).slice(0, 46)}"`);
    // 所有后代元素
    const desc = [];
    try { desc.push(...Array.from(row.querySelectorAll('*'))); } catch { /* 忽略 */ }
    desc.slice(0, 10).forEach((d) => {
      const da = [];
      if (d.attributes) {
        for (const a of Array.from(d.attributes)) {
          if (a.name === 'style') continue;
          da.push(`${a.name}="${String(a.value).slice(0, 46)}"`);
        }
      }
      lines.push(`      · ${d.tagName.toLowerCase()} ${da.join(' ')}  text="${esc(d.textContent).slice(0, 24)}"`);
    });
    return lines;
  }

  // 在任意可访问的 frame 里扫章节行
  const scopes = [{ w: window, where: 'self' }];
  (function collect(win, depth) {
    if (depth > 5) return;
    let subs = [];
    try { subs = Array.from(win.frames || []); } catch { return; }
    subs.forEach((s) => { scopes.push({ w: s, where: 'd' + (depth + 1) }); collect(s, depth + 1); });
  })(window, 0);

  let foundRows = 0;
  for (const { w: win, where } of scopes) {
    let doc = null;
    try { doc = win.document; } catch { continue; }
    let rows = [];
    try { rows = Array.from(doc.querySelectorAll('.posCatalog_select')); } catch { continue; }
    if (!rows.length) continue;
    foundRows = rows.length;
    L(`  [${where}] 共 ${rows.length} 行,列出前 3 个"含完成标记"的行:`);
    const doneRows = rows.filter((r) => r.querySelector('.icon_Completed'));
    L(`     其中含 span.icon_Completed 的行: ${doneRows.length}`);
    doneRows.slice(0, 3).forEach((r, i) => dumpRow(r, `[${i}]`).forEach(L));

    // 反向:不含完成标记的行长什么样
    const undone = rows.filter((r) => !r.querySelector('.icon_Completed') && r.querySelector('.posCatalog_name'));
    L(`     不含完成标记但有 posCatalog_name 的行: ${undone.length}`);
    undone.slice(0, 2).forEach((r, i) => dumpRow(r, `undone[${i}]`).forEach(L));

    // 统计 posCatalog_name 上的 onclick 内容形态
    const names = rows.filter((r) => r.querySelector('.posCatalog_name')).slice(0, 3);
    names.forEach((r, i) => {
      const nm = r.querySelector('.posCatalog_name');
      L(`     onclick[${i}] = "${String(attr(nm, 'onclick') || '').slice(0, 120)}"`);
    });
    break;   // 只报第一个含章节行的 document
  }
  if (!foundRows) L('  未在任何 frame 里找到 .posCatalog_select —— 请确认页面是课程学习页');
  L('');

  /* ---------- 3. finish 类名线索 ---------- */
  L('--- 3. class 含 finish 的元素(17 个中的前 8 个)---');
  for (const { w: win, where } of scopes) {
    let doc = null;
    try { doc = win.document; } catch { continue; }
    let list = [];
    try { list = Array.from(doc.querySelectorAll('[class*="finish"]')); } catch { continue; }
    if (!list.length) continue;
    L(`  [${where}] ${list.length} 个:`);
    list.slice(0, 8).forEach((el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      L(`    ${el.tagName.toLowerCase()}.${cls.split(/\s+/).slice(0, 3).join('.')}  text="${esc(el.textContent).slice(0, 20)}"`);
    });
    break;
  }
  L('');

  /* ---------- 4. "当前节点"高亮线索 ---------- */
  L('--- 4. 当前节点高亮/激活线索 ---');
  for (const { w: win, where } of scopes) {
    let doc = null;
    try { doc = win.document; } catch { continue; }
    const sels = ['.posCatalog_select.active', '.posCatalog_select.on', '.posCatalog_select.current',
                  '.posCatalog_active', '[class*="active"]', '.icon_Completed.prevTips'];
    for (const sel of sels) {
      let n = -1;
      try { n = doc.querySelectorAll(sel).length; } catch { continue; }
      if (n > 0) L(`  [${where}] ${sel}: ${n}`);
    }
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
  return 'CATALOG_MATCH_PROBE_DONE';
})();

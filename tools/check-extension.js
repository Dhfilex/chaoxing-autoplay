(function () {
  var out = [];
  out.push('=== 扩展状态检查 ===');
  out.push('本页面: ' + location.href.slice(0, 80));
  out.push('本 frame 有 __dshDump: ' + (typeof window.__dshDump === 'function'));
  out.push('本 frame 有面板元素: ' + !!document.getElementById('__dsh_autoplay_panel__'));
  try {
    var lg = localStorage.getItem('__dsh_log__');
    out.push('localStorage 日志: ' + (lg ? JSON.parse(lg).length + ' 条' : '无'));
  } catch (e) { out.push('localStorage 读取失败'); }
  out.push('');
  out.push('遍历所有 frame:');
  var found = 0, scanned = 0;
  function walk(w, d, label) {
    if (!w || d > 6 || scanned > 60) return;
    scanned++;
    var hasDump = false, hasPanel = false, href = '(跨域)';
    try { href = w.location.href; } catch (e) {}
    try { hasDump = (typeof w.__dshDump === 'function'); } catch (e) {}
    try { hasPanel = !!w.document.getElementById('__dsh_autoplay_panel__'); } catch (e) {}
    if (hasDump || hasPanel) {
      found++;
      out.push('  [命中] ' + label + '  dump=' + hasDump + '  panel=' + hasPanel);
      out.push('         ' + href.slice(-70));
    }
    var subs = [];
    try { subs = Array.from(w.frames || []); } catch (e) { subs = []; }
    for (var i = 0; i < subs.length; i++) walk(subs[i], d + 1, label + '/' + i);
  }
  walk(window, 0, 'self');
  out.push('  扫描 ' + scanned + ' 个 frame,命中 ' + found + ' 个');
  if (!found) {
    out.push('');
    out.push('>>> 整棵 frame 树里都没有扩展在运行。');
    out.push('>>> 请确认:1) 在 chrome://extensions 点了 ↻ 重新加载');
    out.push('>>>          2) 关掉所有旧超星标签页,重新打开页面');
  }
  var t = out.join('\n');
  console.log(t);
  return t;
})()

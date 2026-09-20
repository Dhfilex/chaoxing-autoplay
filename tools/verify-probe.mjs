/* 用 CDP 连接一个已经启动的 Chrome,验证 chaoxing-probe.js 能真实跑通。
 *
 * 为什么由 shell 启动 Chrome 而不是从这里 spawn:
 *   沙箱明确禁止 Node 通过管道捕获子进程输出(child_process.spawn + stdio:'pipe' → EPERM)。
 *   所以职责拆开 —— shell 负责起进程,本脚本只用 WebSocket 做 CDP 对话。
 *
 * 用法:
 *   node tools/verify-probe.mjs <probe文件> [debugPort]
 *   前置条件:Chrome 已带 --remote-debugging-port 启动,且已打开 mock 页。
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const probePath = process.argv[2] || 'tools/chaoxing-probe.js';
const PORT = Number(process.argv[3] || 9333);
const probe = readFileSync(probePath, 'utf8');

/* --- 生成模拟"学习通视频页"的沙箱 ---
 * 刻意还原四个真实特征,用来检验探测脚本的判断力:
 *   1. 视频藏在子 iframe 里(两层结构)
 *   2. 播放器是 video.js 风格 DOM(.vjs-playback-rate + role=menuitem)
 *   3. playbackRate 被播放器夹取到 [0.5, 2] —— 模拟站点真实的倍速上限
 *   4. video 实例上重写了 play/pause,并挂了 pause 监听 —— 模拟防挂机
 */
const MOCK = `<!doctype html><html><head><meta charset="utf-8"><title>chaoxing-mock</title></head>
<body>
<div id="mainid"><div class="chapter_item">第一章 概述</div></div>
<iframe id="iframe" style="width:640px;height:400px"></iframe>
<button id="next">下一节</button>
<script>
const f = document.getElementById('iframe');
const d = f.contentDocument;
d.open();
d.write('<div class="videojs"><div class="vjs-playback-rate">' +
  '<div role="menuitem">0.5</div><div role="menuitem">1</div><div role="menuitem">2</div>' +
  '</div><video id="v" width="640" height="360"></video></div>');
d.close();
const v = d.getElementById('v');
Object.defineProperty(v, 'duration',      { value: 600, configurable: true });
Object.defineProperty(v, 'paused',        { value: true, configurable: true });
Object.defineProperty(v, 'readyState',    { value: 4, configurable: true });
Object.defineProperty(v, 'networkState',  { value: 1, configurable: true });
Object.defineProperty(v, 'currentTime',   { value: 12.5, writable: true, configurable: true });
let rate = 1;
Object.defineProperty(v, 'playbackRate', {
  get: () => rate,
  set: (x) => { rate = Math.min(Math.max(Number(x) || 1, 0.5), 2); },
  configurable: true,
});
v.preservesPitch = true;
v.addEventListener('pause', function onPause() {});
d.addEventListener('visibilitychange', function onVis() {});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), 'cxprobe-'));
const mockPath = join(dir, 'mock.html');
writeFileSync(mockPath, MOCK, 'utf8');
console.log('MOCK_PAGE=' + mockPath);

/* --- 等 Chrome 的 CDP 端口就绪 --- */
let page = null;
let lastErr = '';
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    const list = JSON.parse(await r.text());
    const found = list.find((t) => t.type === 'page' && t.url.includes('mock.html'));
    if (found?.webSocketDebuggerUrl) { page = found; break; }
    lastErr = 'targets: ' + list.map((t) => t.type + ':' + t.url.slice(0, 60)).join(' | ');
  } catch (e) { lastErr = e.message; }
  await sleep(250);
}
if (!page) {
  console.error('FAIL: 连不上 CDP 端口 ' + PORT);
  console.error('lastErr: ' + lastErr);
  process.exit(2);
}
console.log('CONNECTED: ' + page.url);

/* --- 通过 CDP 在页面主世界里执行探测脚本 --- */
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('ws error')); });

let id = 0;
const pending = new Map();
const consoleLines = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.consoleAPICalled') {
    consoleLines.push((m.params.args || [])
      .map((a) => (a.value !== undefined ? a.value : a.description ?? `<${a.type}>`))
      .join(' '));
  }
};
const send = (method, params = {}) => new Promise((res) => {
  const myId = ++id;
  pending.set(myId, res);
  ws.send(JSON.stringify({ id: myId, method, params }));
});

await send('Runtime.enable');
const r = await send('Runtime.evaluate', {
  expression: probe,
  awaitPromise: true,
  returnByValue: true,
  userGesture: true,
  timeout: 30000,
});

const out = r.result || {};
console.log('\n=== console.log 输出 ===');
console.log(consoleLines.join('\n') || '(无)');

console.log('\n=== 异常 ===');
console.log(out.exceptionDetails ? JSON.stringify(out.exceptionDetails, null, 2) : '(无异常)');

console.log('\n=== 返回值 ===');
console.log(JSON.stringify(out.result ?? null, null, 2));

ws.close();
process.exit(out.exceptionDetails ? 1 : 0);

/* 通过 CDP 连接一个已启动的 Chrome,在指定页面里执行探针,回报控制台输出与异常。
 *
 * 为什么由 shell 启动 Chrome 而不是从这里 spawn:
 *   沙箱明确禁止 Node 用管道捕获子进程输出(child_process.spawn + stdio:'pipe' → EPERM)。
 *   职责拆开 —— shell 负责起进程,本脚本只做 CDP 对话。
 *
 * 用法: node tools/cdp-run.mjs <js文件> <debugPort> <url关键词>
 */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const jsPath = process.argv[2];
const PORT = Number(process.argv[3] || 9333);
const URL_HINT = process.argv[4] || '';
const code = readFileSync(jsPath, 'utf8');

let page = null;
let lastErr = '';
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    const list = JSON.parse(await r.text());
    page = list.find((t) => t.type === 'page' && (!URL_HINT || t.url.includes(URL_HINT)));
    if (page?.webSocketDebuggerUrl) break;
    page = null;
    lastErr = 'targets: ' + list.map((t) => t.type + ':' + t.url.slice(0, 70)).join(' | ');
  } catch (e) { lastErr = e.message; }
  await sleep(250);
}
if (!page) {
  console.error('FAIL: 未找到目标页面 (port=' + PORT + ', hint=' + URL_HINT + ')');
  console.error('lastErr: ' + lastErr);
  process.exit(2);
}
console.log('CONNECTED: ' + page.url);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws connect failed')); });

let id = 0;
const pending = new Map();
const consoleLines = [];
const pageErrors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.consoleAPICalled') {
    consoleLines.push((m.params.args || [])
      .map((a) => (a.value !== undefined ? a.value : (a.description ?? '<' + a.type + '>')))
      .join(' '));
  }
  if (m.method === 'Runtime.exceptionThrown') {
    pageErrors.push(m.params.exceptionDetails?.exception?.description
      || m.params.exceptionDetails?.text || 'unknown');
  }
};
const send = (method, params = {}) => new Promise((res) => {
  const myId = ++id;
  pending.set(myId, res);
  ws.send(JSON.stringify({ id: myId, method, params }));
});

await send('Runtime.enable');
const r = await send('Runtime.evaluate', {
  expression: code,
  awaitPromise: true,
  returnByValue: true,
  userGesture: true,
  timeout: 40000,
});

const out = r.result || {};
console.log('\n=== console.log 输出 ===');
console.log(consoleLines.join('\n') || '(无)');

if (pageErrors.length) {
  console.log('\n=== 页面内未捕获异常 ===');
  console.log(pageErrors.join('\n---\n'));
}

console.log('\n=== Runtime.evaluate 异常 ===');
console.log(out.exceptionDetails ? JSON.stringify(out.exceptionDetails, null, 2) : '(无异常)');

console.log('\n=== 返回值 ===');
console.log(JSON.stringify(out.result ?? null, null, 2));

ws.close();
process.exit(out.exceptionDetails ? 1 : 0);

/* 生成"模拟学习通视频页"的沙箱页面 + 无头 Chrome 的 profile 目录。
 *
 * 为什么输出到工作区而不是系统临时目录:
 *   沙箱会拦截 Chrome 在系统临时目录里创建 ProcessSingleton 锁文件
 *   (报错 "Lock file can not be created: 拒绝访问"),导致浏览器直接退出。
 *   工作区是唯一保证可写的位置。
 *
 * 刻意还原四个真实特征,用来检验探测脚本的判断力:
 *   1. 视频藏在子 iframe 里(两层结构,和超星一致)
 *   2. 播放器是 video.js 风格 DOM(.vjs-playback-rate + role=menuitem)
 *   3. playbackRate 被播放器夹取到 [0.5, 2] —— 模拟站点真实的倍速上限
 *   4. video 实例上挂了 pause 监听 + document 上有 visibilitychange —— 模拟防挂机
 *
 * 用法: node tools/make-mock-page.mjs
 * 输出: MOCK_PAGE=<绝对路径>  以及  CHROME_PROFILE=<绝对路径>
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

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
Object.defineProperty(v, 'duration',     { value: 600, configurable: true });
Object.defineProperty(v, 'paused',       { value: true, configurable: true });
Object.defineProperty(v, 'readyState',   { value: 4, configurable: true });
Object.defineProperty(v, 'networkState', { value: 1, configurable: true });
Object.defineProperty(v, 'currentTime',  { value: 12.5, writable: true, configurable: true });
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

const base = resolve('.dsh-verify');
mkdirSync(base, { recursive: true });
const mockPath = resolve(base, 'mock.html');
const profilePath = resolve(base, 'chrome-profile');
mkdirSync(profilePath, { recursive: true });
writeFileSync(mockPath, MOCK, 'utf8');

console.log('MOCK_PAGE=' + mockPath);
console.log('CHROME_PROFILE=' + profilePath);

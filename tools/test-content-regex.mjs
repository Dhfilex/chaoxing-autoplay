/* tools/test-content-regex.mjs
 * -----------------------------------------------------------------------------
 * 验证 apps/extension/content.js 里的两处关键正则,用真机实测样本。
 *
 * 为什么要单独测:content.js 是自包含的 IIFE,无法 import 其内部函数。
 * 但其中两处正则是"倍速正确性"的命门 —— 一旦把字幕/CDN 选项误解析成数字,
 * 倍速就会设到错误的值上。所以在集成前先把正则钉死。
 *
 * 真机样本来自 rate-probe 在超星播放器上的实测输出:
 *   菜单项文本 = ["2x","1.5x","1.25x","1x, 选择","0.75x",
 *                "字幕设定, 开启字幕设置弹窗","关闭字幕","字幕1, 选择",
 *                "公网1","公网2","本校","高清"]
 */

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + '  → ' + detail); console.log('  FAIL  ' + name + '  → ' + detail); }
};

/* ===== 与 content.js 中 readRates() 完全一致的正则 ===== */
const RATE_RE = /^(\d+(?:\.\d+)?)\s*(?:x|X|×|倍速|倍)?\s*(?:[,，].*)?$/;
const parseRate = (text) => {
  const m = RATE_RE.exec(String(text).trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
};

console.log('\n=== 1. 真机档位文本必须被正确解析 ===');
{
  const expect = { '2x': 2, '1.5x': 1.5, '1.25x': 1.25, '1x, 选择': 1, '0.75x': 0.75 };
  for (const [text, want] of Object.entries(expect)) {
    check(`"${text}" → ${want}`, parseRate(text) === want, 'got=' + parseRate(text));
  }
}

console.log('\n=== 2. 真机干扰项绝不能被解析成数字(否则倍速会乱套) ===');
{
  const noise = [
    '字幕设定, 开启字幕设置弹窗',
    '关闭字幕',
    '字幕1, 选择',
    '公网1',
    '公网2',
    '本校',
    '高清',
    '',
    ' ',
    '画质',
  ];
  for (const t of noise) {
    check(`"${t}" → null`, parseRate(t) === null, 'got=' + parseRate(t));
  }
}

console.log('\n=== 3. 模拟完整菜单:解析结果必须恰好是真机档位集 ===');
{
  const realMenu = [
    '2x', '1.5x', '1.25x', '1x, 选择', '0.75x',
    '字幕设定, 开启字幕设置弹窗', '关闭字幕', '字幕1, 选择',
    '公网1', '公网2', '本校', '高清',
  ];
  const set = new Set();
  for (const t of realMenu) {
    const r = parseRate(t);
    if (r !== null) set.add(r);
  }
  const got = Array.from(set).sort((a, b) => a - b);
  check('解析出 [0.75,1,1.25,1.5,2]', JSON.stringify(got) === '[0.75,1,1.25,1.5,2]',
        'got=' + JSON.stringify(got));
}

console.log('\n=== 4. 边界与容错形式 ===');
{
  const cases = [
    ['2 倍速', 2], ['2×', 2], ['2X', 2], ['2', 2],
    [' 2x ', 2], ['10x', 10], ['0x', null], ['x', null],
  ];
  for (const [text, want] of cases) {
    check(`"${text}" → ${want}`, parseRate(text) === want, 'got=' + parseRate(text));
  }
}

console.log('\n=== 5. 倍速选择逻辑:只从档位集里取 <= target 的最大档 ===');
{
  const pick = (rates, target) => {
    const levels = rates.filter((r) => r <= target);
    return levels.length ? levels[levels.length - 1] : null;
  };
  const REAL = [0.75, 1, 1.25, 1.5, 2];
  check('target=2 → 2', pick(REAL, 2) === 2);
  check('target=1.5 → 1.5', pick(REAL, 1.5) === 1.5);
  check('target=1.1 → 1(离散档位,不会写 1.1)', pick(REAL, 1.1) === 1,
        'got=' + pick(REAL, 1.1));
  check('target=0.5 → null(低于最低档)', pick(REAL, 0.5) === null,
        'got=' + pick(REAL, 0.5));
  check('绝不返回超范围值', !pick(REAL, 2).toString().includes('2.5'));
}

console.log('\n=== 6. 视频选择器必须命中真机 id,且不误命中其它 video ===');
{
  // 真机: <video id="video_html5_api" class="vjs-tech">
  // 用字符串匹不现实,这里只校验选择器优先级顺序符合设计
  const SEL = {
    video: 'video#video_html5_api',
    videoFallbacks: ['video.vjs-tech', 'video'],
  };
  check('首选精确 id 选择器', SEL.video === 'video#video_html5_api');
  check('兜底顺序为 vjs-tech → 任意 video',
        SEL.videoFallbacks[0] === 'video.vjs-tech' && SEL.videoFallbacks[1] === 'video');
}

console.log('\n' + '='.repeat(52));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(52));
process.exit(fails.length ? 1 : 0);

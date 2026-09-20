/* =============================================================================
 * adapters/chaoxing/src/adapter.test.ts —— 超星适配器测试
 * -----------------------------------------------------------------------------
 * 运行: node packages/adapters/chaoxing/src/adapter.test.ts
 *
 * 测试固件按**真机探测结果**搭建,而不是按想象:
 *   - 4 层 frame 嵌套:top → #iframe → (无名)player → #mindmap
 *   - 播放器里有 video#video_html5_api.vjs-tech
 *   - 倍速菜单 .vjs-playback-rate 内含 2x/1.5x/1.25x/1x, 选择/0.75x
 *   - 页面里同时存在**可见**与**隐藏**两套"下一节"按钮(实测陷阱)
 *   - 埋点 iframe #reportFrame 必须被跳过(合规红线)
 * ========================================================================== */

import {
  findPlayerFrame, findVideo, readRateMenu, parseRateText,
  findNextLessonButton, diagnoseNextLessonButton,
  isIgnoredFrame, isVisible, normText,
} from './dom.ts';
import { CHAOXING_SELECTORS, isChaoxingHost } from './selectors.ts';
import { FakeElement } from '../../../../tools/fake-dom.mjs';

/* ---------- 断言 ---------- */
let passed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failures.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/* ---------- 按真机结构搭固件 ---------- */
interface FakeWin { document: unknown; frames?: unknown[]; location?: { href?: string }; frameElement?: { id?: string } | null }

function mkWin(children: unknown[] = [], href = 'about:blank', frameId = ''): FakeWin {
  const doc = new FakeElement('document', {});
  for (const c of children) doc.append(c);
  return {
    document: doc,
    frames: [],
    location: { href },
    frameElement: { id: frameId },
  };
}

function buildScenario() {
  // ---- 播放器内部:video + 倍速菜单 ----
  const playerDocEls: unknown[] = [];

  const playerRoot = new FakeElement('div', {
    className: 'video-js vjs-default-skin',
    id: 'video',
  });
  const video = new FakeElement('video', {
    id: 'video_html5_api',
    className: 'vjs-tech',
    attrs: { src: 'https://v.chaoxing.com/x.m3u8' },
  });
  playerRoot.append(video);

  const rateRoot = new FakeElement('div', {
    className: 'vjs-playback-rate vjs-menu-button vjs-menu-button-popup',
  });
  // 实测档位文本:"2x" ... "1x, 选择"(当前选中项带尾随说明)
  const rateItems = [
    ['2x', true],
    ['1.5x', true],
    ['1.25x', true],
    ['1x, 选择', true],
    ['0.75x', true],
  ].map(([text, visible]) => new FakeElement('div', {
    className: 'vjs-menu-item',
    textContent: String(text),
    visibility: visible,
  }));
  for (const it of rateItems) rateRoot.append(it);
  // 干扰项:菜单里还有字幕/CDN 选项,不能被误解析成倍速
  for (const noise of ['字幕设定, 开启字幕设置弹窗', '公网1', '高清', '关闭字幕']) {
    rateRoot.append(new FakeElement('div', { className: 'vjs-menu-item', textContent: noise }));
  }
  playerRoot.append(rateRoot);
  playerDocEls.push(playerRoot);

  // ---- "下一节":可见 + 隐藏两组(实测陷阱) ----
  const nextVisible = new FakeElement('div', {
    id: 'prevNextFocusNext',
    className: 'jb_btn jb_btn_92 fs14 prev_next',
    textContent: '下一节',
    visibility: true,
  });
  const nextHidden1 = new FakeElement('a', {
    className: 'jb_btn jb_btn_92 fr fs14',
    textContent: '下一节',
    visibility: false,
  });
  const nextHidden2 = new FakeElement('a', {
    className: 'bluebtn02 prebutton nextChapter',
    textContent: '下一节',
    visibility: false,
  });
  const nextHiddenStyle = new FakeElement('div', {
    id: 'prevNextFocusNextLegacy',
    className: 'prev_next',
    textContent: '下一节',
    visibility: true,
    style: { display: 'none', visibility: '' },
  });

  // 把"下一节"三兄弟挂到 playerWin 上(真机里它们在章节卡片页,这里放同一层便于测可见性筛选)
  const nextHost = new FakeElement('div', { className: 'prevNextFocus clearfix' });
  nextHost.append(nextVisible);
  nextHost.append(nextHidden1);
  nextHost.append(nextHidden2);
  nextHost.append(nextHiddenStyle);

  const playerWin = mkWin([playerRoot, nextHost],
    'https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=2026-0901-1154', '');
  (playerWin.document as FakeElement)._bySelector = new Map([
    ['video#video_html5_api', [video]],
    ['video.vjs-tech', [video]],
    ['video', [video]],
    ['.vjs-playback-rate', rateRoot],
  ]);

  // ---- mindmap 子窗口(必须被忽略),以及一个埋点 frame ----
  const mindmapWin = mkWin([], 'https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=1', 'mindmap');
  const reportWin = mkWin([], 'https://mooc1.chaoxing.com/mycourse/studentstudy?x=1', 'reportFrame');

  // ---- 章节卡片 frame:含 #iframe 指向播放器 ----
  const cardsWin = mkWin([], 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?courseid=1', 'iframe');
  (cardsWin as { frames: unknown[] }).frames = [playerWin];
  (playerWin as { frames: unknown[] }).frames = [mindmapWin];

  // ---- 顶层页面 ----
  const topWin = mkWin([], 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1', '');
  (topWin as { frames: unknown[] }).frames = [reportWin, cardsWin];

  return { topWin, cardsWin, playerWin, mindmapWin, reportWin, video, rateRoot, nextVisible, nextHidden1, nextHidden2, nextHiddenStyle };
}

/* ======================= 用例 ======================= */

console.log('\n=== 1. 平台判定 ===');
{
  check('chaoxing.com 命中', isChaoxingHost('mooc1.chaoxing.com'));
  check('子域命中', isChaoxingHost('mooc1-1.chaoxing.com'));
  check('非超星不命中', !isChaoxingHost('example.com'));
  check('伪造域名不命中(防止 evil-chaoxing.com 误命中)', !isChaoxingHost('evil-chaoxing.com'));
}

console.log('\n=== 2. 穿透 4 层 frame 定位播放器 ===');
{
  const s = buildScenario();
  const player = findPlayerFrame(s.topWin as never);
  check('从顶层能找到播放器 frame', player === s.playerWin,
        'got=' + (player === s.playerWin ? 'playerWin' : 'null/other'));
  check('忽略埋点 frame(#reportFrame)', isIgnoredFrame(s.reportWin as never));
  check('忽略思维导图 frame(#mindmap)', isIgnoredFrame(s.mindmapWin as never));
  check('播放器 URL 被识别', /ananas\/modules\/video/.test(
        String((s.playerWin as { location: { href: string } }).location.href)));
}

console.log('\n=== 3. 定位 video 元素 ===');
{
  const s = buildScenario();
  const found = findVideo(s.topWin as never);
  check('找到 video', found !== null);
  check('找到的是 video#video_html5_api', found?.video === (s.video as never),
        'got=' + (found ? (found.video as unknown as FakeElement).id : 'null'));
  check('返回了正确的 window(video 所在的播放器 frame)', found?.win === s.playerWin,
        'got=' + (found?.win === s.playerWin ? 'playerWin' : 'other'));
}

console.log('\n=== 4. 读取倍速档位(必须过滤字幕/CDN 干扰项) ===');
{
  const s = buildScenario();
  const rates = readRateMenu(s.playerWin as never);
  // 实测档位共 5 个:2 / 1.5 / 1.25 / 1 / 0.75
  check('解析出 5 个档位', rates.length === 5,
        'got=' + JSON.stringify(rates));
  check('按升序返回', JSON.stringify(rates) === '[0.75,1,1.25,1.5,2]',
        'got=' + JSON.stringify(rates));
  check('"1x, 选择" 被正确解析为 1', rates.includes(1), 'got=' + JSON.stringify(rates));
  check('字幕/CDN 项未被误解析为倍速', !rates.some((r) => !Number.isFinite(r)),
        'got=' + JSON.stringify(rates));
}

console.log('\n=== 5. 档位文本解析(逐个实测样本)===');
{
  const cases: Array<[string, number | null]> = [
    ['2x', 2],
    ['1.5x', 1.5],
    ['1.25x', 1.25],
    ['1x, 选择', 1],
    ['0.75x', 0.75],
    ['0.5x', 0.5],
    ['2 倍速', 2],
    ['2×', 2],
    ['字幕设定, 开启字幕设置弹窗', null],
    ['公网1', null],
    ['高清', null],
    ['', null],
  ];
  for (const [text, want] of cases) {
    const got = parseRateText(text);
    check(`"${text}" → ${want}`, got === want, 'got=' + got);
  }
}

console.log('\n=== 6. "下一节"必须取可见的那个(实测陷阱)===');
{
  const s = buildScenario();
  const btn = findNextLessonButton(s.playerWin as never);
  check('找到了按钮', btn !== null);
  check('拿到的是可见的那个(#prevNextFocusNext)', btn === (s.nextVisible as never),
        'got=' + normText(btn as never));
  check('隐藏的旧模板按钮(a.jb_btn_92)未被选中', btn !== (s.nextHidden1 as never));
  check('隐藏的旧模板按钮(a.bluebtn02)未被选中', btn !== (s.nextHidden2 as never));
  check('style 隐藏的按钮未被选中', btn !== (s.nextHiddenStyle as never));

  const diag = diagnoseNextLessonButton(s.playerWin as never);
  check('诊断显示候选数 > 可见数(证明确实存在隐藏干扰项)', diag.candidates > diag.visible,
        'candidates=' + diag.candidates + ' visible=' + diag.visible);
  check('诊断里记录了不可见项', diag.details.some((d) => !d.visible));
}

console.log('\n=== 7. 无可见按钮时必须返回 null(不得盲点)===');
{
  const s = buildScenario();
  // 把唯一可见的按钮也隐藏掉
  (s.nextVisible as unknown as { _visibility: boolean })._visibility = false;
  const btn = findNextLessonButton(s.playerWin as never);
  // 注意:兜底选择器里 #prevNextFocusNext 仍会命中它,但此时它不可见 → 仍应为 null
  check('全部不可见 → null', btn === null, 'got=' + (btn ? normText(btn as never) : 'null'));
}

console.log('\n=== 8. 容错:空 frame / 无 video 时不得抛异常 ===');
{
  const empty = mkWin([], 'https://mooc1.chaoxing.com/x', '');
  check('findVideo 返回 null', findVideo(empty as never) === null);
  check('readRateMenu 返回空数组', readRateMenu(empty as never).length === 0);
  check('findNextLessonButton 返回 null', findNextLessonButton(empty as never) === null);

  const broken = { document: null, frames: null, location: null, frameElement: null };
  check('document 为 null 时不抛异常', findVideo(broken as never) === null);
  check('readRateMenu 对 null document 安全', readRateMenu(broken as never).length === 0);
}

console.log('\n=== 9. 跨域异常必须被吞掉,而不是冒泡 ===');
{
  const hostile = {
    get document(): unknown { throw new Error('Blocked a frame with origin ... cross-origin'); },
    get frames(): unknown { return []; },
    get location(): unknown { throw new Error('cross-origin'); },
    frameElement: null,
  };
  check('findPlayerFrame 不抛异常', (() => {
    try { findPlayerFrame(hostile as never); return true; } catch { return false; }
  })());
  check('readRateMenu 不抛异常', readRateMenu(hostile as never).length === 0);
  check('isVisible 对抛异常的 setter 安全', isVisible(hostile as never) === false);
}

/* ======================= 汇总 ======================= */
console.log('\n' + '='.repeat(52));
console.log('通过 ' + passed + ' 项,失败 ' + failures.length + ' 项');
if (failures.length) {
  console.log('\n失败明细:');
  failures.forEach((f) => console.log('  - ' + f));
}
console.log('='.repeat(52));
process.exit(failures.length ? 1 : 0);

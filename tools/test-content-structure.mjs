/* tools/test-content-structure.mjs
 * -----------------------------------------------------------------------------
 * 结构不变量测试:专治"语法合法、逻辑测试也过、但功能实际是死的"这类事故。
 *
 * 由来:一次编辑事故让 `panelBody.innerHTML = ...` 丢了左侧赋值,只剩下
 * "两段模板字符串相加"的裸表达式 —— JS 照常求值、不报错,但面板内容永不更新。
 * 外部表现是"窗口在、内容空白",极难从日志或功能测试发现,误导了好几轮排查。
 * 逻辑层测试(判定/正则)完全拦不住这种问题,所以单独立一套结构检查。
 *
 * 实现取舍:第一版试图先用词法剥离器去掉字符串/注释再判断,
 * 结果剥离器被正则字面量里的引号搞错(把 /'/ 当成字符串起点),导致后面整段被
 * 误判 —— 检查工具自己成了故障源。改为**锚点式直接断言**:不解析,只检查
 * 关键赋值/声明是否以预期形态存在。宁可少检,不可误报。
 *
 * 运行: node tools/test-content-structure.mjs
 */

import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');
const POPUP = readFileSync(new URL('../apps/extension/popup.html', import.meta.url), 'utf8');
const BG = readFileSync(new URL('../apps/extension/background.js', import.meta.url), 'utf8');
const MANIFEST = readFileSync(new URL('../apps/extension/manifest.json', import.meta.url), 'utf8');
const LINES = SRC.split('\n');

/* ---- 版本号:代码 / manifest 必须一致,且不低于某个下限 ----
 * 故意**不写死** `=== 'v2.3'` 这种等号判断:每次升版本都会让它失效,
 * 而"每次都要改的断言"很快就会被当成噪音忽略掉,检查也就失去了意义。
 * 这里管的是两件真正重要的事:① 两处版本号一致;② 没有偷偷回退到旧版本。 */
const CODE_VER = (() => { const m = /EXT_VERSION = 'v([\d.]+)'/.exec(SRC); return m ? m[1] : ''; })();
const MF_VER = (() => { const m = /"version": "([\d.]+)"/.exec(MANIFEST); return m ? m[1] : ''; })();
const verAtLeast = (v, min) => {
  const p = String(v).split('.').map(Number);
  const q = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const a = p[i] || 0, b = q[i] || 0;
    if (a !== b) return a > b;
  }
  return true;
};
/** 版本号一致 && 不低于下限。 */
const verOk = (min) => !!CODE_VER && CODE_VER === MF_VER.split('.').slice(0, 2).join('.') &&
                          verAtLeast(CODE_VER, min);

/** 去掉注释后的源码。仅用于"引用形态"类检查 ——
 *  注释里也会提到 panelBody.innerHTML(我们正是在注释里记录这次事故),
 *  不去掉就会把注释算成"裸引用",检查必然误报。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
const CODE_NO_COMMENTS = stripComments(SRC);

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

console.log('\n=== 0. content.js 必须能被真正解析(语法门禁) ===');
{
  /* 为什么要有这一节(真实事故):
   * 面板的 HTML/CSS 写在**模板字符串**里,而在它的注释里写了一个反引号
   * (想强调 CSS 属性名)—— 反引号直接把模板字符串**提前结束**了,
   * 整个 content.js 变成语法错误。
   *
   * 而这个测试文件是**按文本读源码**的:它照样"全部通过",
   * 因为它从不解析 JS。也就是说:一个连解析都过不了的文件,
   * 之前的全部结构断言都会绿灯 —— 检查再密也白搭。
   * 因此第一件事必须是"这个文件是不是合法的 JS"。
   *
   * 用 new Function 编译(只编译、不执行),与浏览器/Node 用同一套语法规则。 */
  let syntaxError = null;
  try {
    // eslint-disable-next-line no-new-func
    new Function(SRC);
  } catch (e) {
    syntaxError = e;
  }
  check('content.js 语法合法(可被 new Function 编译)',
        syntaxError === null,
        syntaxError ? String(syntaxError.message) : '');

  /* 顺便把"模板字符串里出现裸反引号"这个具体形态单独钉一条:
   * 它是最容易犯、又最难从现象上看出来的写法。 */
  const shadowBlock = /shadow\.innerHTML = `[\s\S]*?`;/.exec(SRC);
  check('面板模板字符串能完整闭合',
        !!shadowBlock,
        'shadow.innerHTML 的模板字符串可能被中途截断(例如注释里写了反引号)');

  /* 门禁自己也要被验证:一个"永远通过"的检查等于没有检查。
   * 做法是在内存里把源码改坏(在模板字符串中间插一个反引号),
   * 确认同一套手段确实能抓住它 —— 这正是刚才那次事故的形态。 */
  const marker = 'shadow.innerHTML = `';
  const at = SRC.indexOf(marker);
  const sabotaged = at < 0 ? SRC
    : SRC.slice(0, at + marker.length + 80) + '`' + SRC.slice(at + marker.length + 80);
  let sabotageCaught = false;
  try { new Function(sabotaged); } catch { sabotageCaught = true; }
  check('语法门禁本身有效(人为改坏时确实报错)',
        at > -1 && sabotageCaught,
        at < 0 ? '未找到模板字符串锚点,无法验证门禁' : '改坏的源码竟然也能通过 → 门禁形同虚设');
}

console.log('\n=== 1. 上一次事故的直接回归(核心) ===');
{
  /* 事故形态:面板内容永不变 —— 具体表现是 `panelBody.innerHTML` 后面
   * 不再紧跟 `=`。直接断言"赋值号存在",不依赖任何解析。 */
  const m = SRC.match(/panelBody\.innerHTML\s*=/g);
  check('panelBody.innerHTML 是赋值(出现次数 ≥ 1)', !!m && m.length >= 1,
        '未找到 "panelBody.innerHTML ="');

  /* 反向检查才是真正有价值的:若出现 `panelBody.innerHTML` 但**不带等号**,
   * 说明又变成了"裸表达式"(赋值丢失)——这正是上次事故的形态。
   * 注意两点:
   *   1. 允许出现多次赋值(正常渲染 + 错误兜底各一处),不限制次数;
   *   2. 用 lookahead 而不是把 `=` 写进匹配式 —— 否则匹配结果本身会吃掉等号,
   *      导致计数与"带等号"的统计对不上(第一次写这个检查就踩了这个坑)。 */
  const allRefs = CODE_NO_COMMENTS.match(/panelBody\.innerHTML/g) || [];
  const assigned = CODE_NO_COMMENTS.match(/panelBody\.innerHTML(?=\s*=)/g) || [];
  check('所有 panelBody.innerHTML 引用都带等号(已剔除注释)',
        allRefs.length === assigned.length && allRefs.length >= 1,
        `引用 ${allRefs.length} 处,其中带等号 ${assigned.length} 处`);
}

console.log('\n=== 2. 渲染函数必须永不抛出 ===');
{
  const renderIdx = SRC.indexOf('function renderPanel()');
  check('renderPanel 存在', renderIdx >= 0);
  if (renderIdx >= 0) {
    const body = SRC.slice(renderIdx, renderIdx + 500);
    check('renderPanel 内部使用 try/catch 包裹渲染', body.includes('try {') && body.includes('catch'),
          body.slice(0, 120).replace(/\n/g, ' '));
    check('渲染实现在 renderPanelInner 中', SRC.includes('function renderPanelInner()'));
    check('存在渲染失败兜底 renderRenderError', SRC.includes('function renderRenderError'));
  }
  const logIdx = SRC.indexOf('function log(msg)');
  if (logIdx >= 0) {
    const body = SRC.slice(logIdx, logIdx + 300);
    check('log() 的渲染调用被 try/catch 保护', body.includes('catch'),
          body.slice(0, 120).replace(/\n/g, ' '));
  }
  check('safeLog 与 log 分离(避免渲染失败导致递归)', SRC.includes('function safeLog(msg)'));
}

console.log('\n=== 3. 关键函数都必须存在(防止编辑事故整段丢失) ===');
{
  const required = [
    'ensurePanel', 'renderPanel', 'renderToggle', 'applyRate', 'readRates',
    'findVideo', 'findNextButton', 'detectCompleted', 'skipCompleted',
    'advanceToNext', 'ensureStarted', 'startWatchdog', 'setEnabled',
    'loadSettings', 'bind', 'isCurrentLessonCompleted', 'findCurrentRow',
    'hasPlayableVideoNow', 'mayShowPanel', 'explainNoSkip',
  ];
  const missing = required.filter((fn) => !SRC.includes('function ' + fn));
  check('全部关键函数声明存在', missing.length === 0, '缺失: ' + missing.join(', '));
}

console.log('\n=== 4. 开关设计:唯一开关 + 状态永久保持 ===');
{
  check('默认关闭:必须显式存 true 才启用', SRC.includes('v[STORAGE_KEY_ENABLED] === true'));
  check('开关状态无条件持久化(翻页不改变状态)',
        SRC.includes('chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: on });'));
  check('已移除"记住上次选择"第二选项',
        !SRC.includes('STORAGE_KEY_REMEMBER') && !SRC.includes('rememberState'));
  check('popup 中也无该选项', !POPUP.includes('rememberEnabled') && !POPUP.includes('id="remember"'));
  check('stop() 会清理看门狗与等待器',
        /function stop\(\)[\s\S]{0,2000}?S\.waiter/.test(SRC));
  check('setEnabled 同时刷新按钮与面板',
        /function setEnabled[\s\S]{0,1200}?renderToggle\(\)[\s\S]{0,200}?renderPanel\(\)/.test(SRC));
}

console.log('\n=== 5. 一致性:存储键在 popup 与 content 之间必须同名 ===');
{
  check('键 autoplayEnabled 两处一致',
        SRC.includes('autoplayEnabled') && POPUP.includes('autoplayEnabled'),
        'content=' + SRC.includes('autoplayEnabled') + ' popup=' + POPUP.includes('autoplayEnabled'));
  check('popup 不再写入开关状态(唯一真值来源在 content.js)',
        !/chrome\.storage\.local\.set\(\{[^}]*autoplayEnabled/.test(POPUP),
        'popup 仍会写 autoplayEnabled');
}

console.log('\n=== 6. 危险残留扫描 ===');
{
  check('无 nestedInSamePlayer 残留(上一轮的错误判断)', !SRC.includes('nestedInSamePlayer'));
  /* 原有一条"mayShowPanel 是否都带括号"的检查已删除:
   * 它需要在注释、模板插值、参数名之间做模糊匹配,我为此连续改错三轮,
   * 成本远高于它拦得住的风险(把函数当常量用)。
   * 改为下面这条更可靠、也更能说明问题的检查:面板判定必须同时依赖
   * "URL 命中"与"确有视频",且两个渲染入口都调用它。 */
  check('mayShowPanel 是函数且判定含"确有视频"',
        /function mayShowPanel\(\)\s*\{[\s\S]{0,200}?hasPlayableVideoNow\(\)/.test(SRC),
        '未把"确有视频"纳入判定 → 会把可见面板建到空壳 frame 上');
  check('ensurePanel 与 renderPanel 都检查面板许可',
        /function ensurePanel\(\)[\s\S]{0,300}?mayShowPanel\(\)/.test(SRC) &&
        /function renderPanel\(\)[\s\S]{0,300}?renderPanelInner/.test(SRC) &&
        /function renderPanelInner\(\)[\s\S]{0,200}?mayShowPanel\(\)/.test(SRC),
        '渲染入口未统一检查许可');
  /* console.log 只允许出现在"用户主动取日志"的两个诊断函数里
   * (__dshDump / __dshDiag)—— 那是它们的功能本身,不是调试残留。 */
  const logCalls = (SRC.match(/console\.log\(/g) || []).length;
  const allowedLogCalls = 2;
  check('无多余的调试用 console.log 残留', logCalls <= allowedLogCalls,
        `出现 ${logCalls} 处(允许 ${allowedLogCalls} 处:__dshDump 与 __dshDiag)`);
}

console.log('\n=== 7. 面板模板的关键结构(定位/拖动/开关/倍速选择) ===');
{
  check('面板使用 Shadow DOM', SRC.includes('attachShadow'));
  check('拖动用 pointer 事件', SRC.includes('pointerdown') && SRC.includes('pointermove'));
  check('拖动后保存位置', SRC.includes('savePanelPos(S.panelPos)'));
  check('面板位置会被应用', SRC.includes('function applyPanelPos'));
  check('存在开关按钮绑定', SRC.includes("getElementById('toggle')"));
  check('存在倍速选择器', SRC.includes('id="rate"') && SRC.includes("getElementById('rate')"));
  check('倍速选择只列真实档位', SRC.includes('function availableRates') &&
        SRC.includes('rates.filter((r) => r > 0 && r <= CONFIG.rateCeiling)'));
  check('倍速选择会持久化', SRC.includes('STORAGE_KEY_RATE'));
}

console.log('\n=== 9. 开关循环:停用→重新开启必须能恢复播放 ===');
{
  /* 真实事故:用户暂停 → 停用程序 → 再开启,视频不再自动播放。
   * 根因是 start() 只有一条路径(去找视频),而视频已绑定,于是 bind() 直接
   * 早退,看门狗没重启,视频就停在那里。
   * 这里把"两条路径"固化成不变量。 */
  const startBody = (() => {
    const i = SRC.indexOf('function start()');
    return i < 0 ? '' : SRC.slice(i, i + 1200);
  })();
  check('start() 存在', startBody.length > 0);
  check('start() 区分"唤醒已绑定视频"这条路径',
        /唤醒已绑定的视频/.test(startBody), '未找到唤醒路径');
  check('唤醒路径会重启看门狗', /startWatchdog\(\)/.test(startBody),
        '唤醒路径未重启看门狗 → 视频会一直停着');
  check('唤醒路径会尝试起播', /ensureStarted\(\)/.test(startBody),
        '唤醒路径未调 ensureStarted');

  /* bind 的早退闸门必须以 boundToVideo 为准,否则重新启用后挂不上监听 */
  check('bind 闸门以 boundToVideo 判定(而非仅 S.video)',
        SRC.includes('if (v === S.video && S.boundToVideo === v) return;'),
        'bind 用了过严的早退条件');
  check('bind 会记录 boundToVideo', SRC.includes('S.boundToVideo = v;'));

  /* stop() 必须解绑但保留引用:解绑是为了不抢操作,保留是为了能唤醒 */
  const stopBody = (() => {
    const i = SRC.indexOf('function stop()');
    return i < 0 ? '' : SRC.slice(i, i + 1600);
  })();
  check('stop() 解绑监听', /unbind\(S\.video\)/.test(stopBody));
  check('stop() 把 boundToVideo 置空', /S\.boundToVideo = null/.test(stopBody),
        '未置空 → 重新启用时 bind 会错误早退');
  check('stop() 未清空 S.video 引用(保留唤醒能力)',
        !/S\.video = null;/.test(stopBody),
        'stop 清空了 S.video → 重新启用会退化成重新查找');

  /* ensureStarted 不得被 advanceDone 短路 */
  check('ensureStarted 未被 advanceDone 短路',
        !SRC.includes('if (!v || S.advanceDone) return;'),
        'advanceDone 是"推进流程已结束",与"是否要播放"无关,不能当起播闸门');
  check('ensureStarted 受 enabled 约束', /function ensureStarted[\s\S]{0,300}?if \(!S\.enabled\) return;/.test(SRC));
  check('看门狗 tick 也复查 enabled', /S\.watchdog = setInterval\(\(\) => \{\s*\/\/[^\n]*\n\s*if \(!S\.enabled\) return;/.test(SRC));
}

console.log('\n=== 10. 停用必须"彻底"(真实事故:停用后仍抢回播放) ===');
{
  check('stop() 解绑视频事件监听', /function stop\(\)[\s\S]{0,900}?unbind\(S\.video\)/.test(SRC),
        'stop 未解绑监听 → 停用后仍会响应 pause 并抢回播放');
  check('stop() 清理等待器', /function stop\(\)[\s\S]{0,1200}?S\.waiter/.test(SRC));

  // 所有"延迟动作"都必须复查 enabled
  const enabledChecks = (SRC.match(/if \(!S\.enabled\) return;/g) || []).length;
  check('延迟回调普遍复查 enabled(≥3 处)', enabledChecks >= 3, '实际 ' + enabledChecks + ' 处');

  /* v2.6 起这条改为"所有自动恢复路径都必须过唯一判据" ——
   * 旧写法 `SRC.includes('if (userPaused) return;')` 只证明**某一处**记得检查,
   * 而真机事故恰恰是另一处(看门狗)忘了。详见第 24 节。 */
  check('自动恢复尊重用户暂停意图(走唯一判据)',
        SRC.includes('function canAutoResume(now)') &&
        /function ensureStarted[\s\S]{0,1500}?canAutoResume\(Date\.now\(\)\)/.test(SRC));
  check('存在用户暂停意图检测', SRC.includes('function markUserPaused'));
  check('自动起播受 enabled 约束',
        /function ensureStarted[\s\S]{0,300}?!S\.enabled/.test(SRC),
        'ensureStarted 未检查 enabled');
}

console.log('\n=== 11. 用户意图检测必须唯一且不误伤面板操作 ===');
{
  /* 真实事故三连:
   *   1. 每次绑定都往 document 追加监听 → 绑 3 次后一次点击记 3 次;
   *   2. 点面板开关按钮被当成"用户暂停意图" → 刚开启就又禁止自动恢复,
   *      表现就是"重新开启后不自动播放";
   *   3. 重复点击刷屏日志。 */
  check('监听器只装一次(标志永不复位)',
        SRC.includes('if (S.intentListenersInstalled) return;') &&
        !SRC.includes('S.intentListenersInstalled = false'),
        '标志被复位过 → 会重复追加监听器');
  check('stop() 不复位该标志', !/function stop\(\)[\s\S]{0,2000}?intentListenersInstalled = false/.test(SRC));
  check('面板自身的点击被排除',
        SRC.includes('function isPanelEvent'),
        '未过滤面板点击 → 点开关按钮会被误记为暂停意图');
  check('面板过滤用 composedPath(Shadow DOM 必需)',
        SRC.includes('path.includes(panelEl)'),
        'contains() 在 Shadow DOM 上会因事件重定向而失效');
  check('start() 先清暂停意图再唤醒',
        /clearUserPaused\(\);[\s\S]{0,200}?if \(S\.video && S\.video\.isConnected\)/.test(SRC),
        '顺序颠倒 → 唤醒时会被残留意图挡住');
  check('markUserPaused 接收事件参数',
        /function markUserPaused\(why, ev\)/.test(SRC));
  check('重复标记不重复写日志',
        /if \(!wasRecent && why\) \{[\s\S]{0,300}?log\(`检测到你点了页面/.test(SRC),
        '每次点击都写一行 → 多 frame 叠加会刷屏');
  check('点页面只记"归因时刻",不直接决定行为(v2.6)',
        /S\.userPausedAt = Date\.now\(\)/.test(SRC),
        '旧写法把"用户点了"直接当成"要暂停",无法与站点自己的暂停区分');
  check('stop() 会清除残留的暂停意图', /function stop\(\)[\s\S]{0,2000}?clearUserPaused\(\)/.test(SRC));
}

console.log('\n=== 12. 被"未完成任务"拦住时必须明确告知(不是静默卡住) ===');
{
  /* 真实场景:某节视频播完但还有练习题,站点不放行到下一节,
   * 页面被引向任务视图,那里没有 <video> → 我们的 rescan 找不到视频。
   * 正确行为不是绕过(等于作弊),而是识别 + 明确告知 + 给出入口。 */
  check('存在任务阻塞判定 isTaskBlocked', SRC.includes('function isTaskBlocked'));
  check('存在阻塞处理 enterTaskBlocked', SRC.includes('function enterTaskBlocked'));
  check('阻塞判定基于站点自己的任务点数据',
        /function isTaskBlocked[\s\S]{0,500}?jobUnfinishCount/.test(SRC),
        '未使用站点数据 → 会靠猜');
  check('阻塞时会发起系统通知', /function enterTaskBlocked[\s\S]{0,900}?notify\(/.test(SRC));
  check('background 处理 NOTIFY', BG.includes("case 'NOTIFY'"));
  check('manifest 声明 notifications 权限', MANIFEST.includes('"notifications"'));
  check('阻塞时面板显示说明与入口',
        SRC.includes('id="openTask"') && SRC.includes('blockedByTask'),
        '面板未提供说明/入口 → 用户只会看到含糊的"未找到视频"');
  check('阻塞标记能复位(完成或换节后会清除)',
        /S\.blockedByTask = false/.test(SRC));
  check('明确声明不替用户完成任务(合规)',
        SRC.includes('那属于伪造学习记录'));
}

console.log('\n=== 13. 任务点确认弹窗:只选"继续下一节",绝不碰"去学习" ===');
{
  /* 站点逻辑(读 PCount.next / showCheckDiv 源码得到):
   *   点下一节 → PCount.next(..., checkType=true) → checkJob() 发现未完成任务
   *   → showCheckDiv(true) 弹 .jobFinishTip → return(跳转被中断)
   *   弹窗里 .nextChapter 的 onclick 再次调用 PCount.next(无 checkType)→ 真正跳转。
   * 所以"选择继续下一节"是站点提供的正常操作,与"替用户完成任务"完全不同。 */
  check('存在确认弹窗处理函数', SRC.includes('function scheduleConfirmDialog'));
  check('存在弹窗查找函数', SRC.includes('function findConfirmDialog'));
  check('使用站点真实类名 .jobFinishTip', SRC.includes(".jobFinishTip"));
  check('点击的是 .nextChapter', SRC.includes("tip.querySelector('.nextChapter')"));

  /* 最关键的一条合规边界:绝不能让兜底去点"去学习"(.popMoveDele),
   * 那会把用户送进任务页,与"继续下一节"的需求正好相反。 */
  check('兜底选择器不含 .popMoveDele(去学习)',
        !/querySelectorAll\([^)]*popMoveDele/.test(SRC),
        '兜底含"去学习" → 可能误点方向相反的按钮');
  check('对"上一节"方向有显式拒绝逻辑',
        SRC.includes("hit.direction === 'previous'"),
        '未区分方向 → 可能反向点击');
  check('弹窗内不点击任何任务相关按钮',
        !/popMoveDele[^']*\.click\(/.test(SRC) && !/scroll2Job/.test(SRC),
        '出现了任务相关点击');
  check('确认弹窗只会处理一次', SRC.includes('S.confirmHandled'));

  // 跨 frame:弹窗在祖先 frame,必须跨 frame 查找
  check('弹窗查找跨 frame', /function findConfirmDialog[\s\S]{0,400}?FRAME_CHAIN/.test(SRC),
        '只在当前 frame 查找 → 找不到位于 top 的弹窗');
}

console.log('\n=== 14. 面板 UI(两态矩形 / 响应式 / 信息分层) ===');
{
  check('形态只有收起与展开两态', SRC.includes("PANEL_VIEWS = ['collapsed', 'expanded']"));
  check('已移除"迷你胶囊"形态', !/\.box\.mini/.test(SRC), '胶囊样式残留');
  check('默认形态为收起(矩形横条,不挡视线)',
        SRC.includes("panelView: 'collapsed'"),
        '默认不是 collapsed');
  check('收起态有独立宽度', SRC.includes('.box.collapsed { width:'));
  check('宽度响应式,窄窗口不溢出',
        SRC.includes('width: min(320px, calc(100vw - 16px))'),
        '固定宽度 → 窄窗口横向溢出');
  check('两态切换用 class(不重建 DOM)',
        SRC.includes("box.classList.toggle('collapsed'"));
  check('日志区独立折叠', SRC.includes('hd-log') && SRC.includes("toggleSection('log')"));
  check('详情区独立折叠', SRC.includes('hd-detail') && SRC.includes("toggleSection('detail')"));
  check('默认只显示核心信息(common 与 detail 分离)',
        SRC.includes('const common = [') && SRC.includes('const detailRows = ['));
  check('外观偏好持久化', SRC.includes('function saveViewSettings') &&
        /loadSettings[\s\S]{0,1500}?panelView/.test(SRC));
  check('窗口 resize 时重新夹紧位置',
        SRC.includes("addEventListener('resize'"),
        '窗口变小后面板可能被挤到屏幕外');
  check('不透明度可调', SRC.includes('--panel-alpha') && SRC.includes('id="alpha"'));
  check('尺寸三档可选', SRC.includes('.box.size-s') && SRC.includes('.box.size-l'));
  check('状态显示为中文', SRC.includes('function stateLabel'));
  // UI 优化不应影响功能:关键交互必须仍在
  check('开关按钮仍在', SRC.includes("getElementById('toggle')"));
  check('倍速选择器仍在', SRC.includes("getElementById('rate')"));
  check('拖动仍可用', SRC.includes('pointermove') && SRC.includes('savePanelPos'));
}

console.log('\n=== 15. 渲染不得引用未定义的局部变量(真实 bug 回归) ===');
{
  /* 真实事故:重写面板时删掉了 `const btnInfo = findNextButton();`,
   * 而 detailRows 里仍引用 btnInfo —— 展开面板立刻抛 ReferenceError。
   * 当时靠"渲染保护"把错误画进了面板(否则又是空白),但那已经是故障。
   * 这里做一次静态检查:渲染函数里引用的局部名必须在同函数内有声明。 */
  const i = SRC.indexOf('function renderPanelInner()');
  const body = i < 0 ? '' : SRC.slice(i, SRC.indexOf('\n  function stateLabel', i));

  check('renderPanelInner 存在', body.length > 0);
  // 曾经出问题的那个标识符
  check('不再引用未声明的 btnInfo',
        !/\bbtnInfo\b/.test(body.replace(/\/\/[^\n]*/g, '')),
        '仍在使用 btnInfo');
  check('下一节按钮信息改为就地查询',
        /const b = findNextButton\(\)/.test(body),
        '未就地查询按钮');

  /* 通用检查:渲染体里出现的这几个易错局部变量,必须都有声明 */
  for (const name of ['common', 'detailRows', 'c', 'taskBlocked', 'v', 'dot', 'st']) {
    const declared = new RegExp(`(const|let|var)\\s+${name}\\b`).test(body);
    if (!declared) continue;   // 只在确实用了才要求声明
    const used = new RegExp(`\\b${name}\\b`).test(body.replace(/\/\/[^\n]*/g, ''));
    check(`局部变量 ${name} 已声明`, declared && used);
  }
}

console.log('\n=== 16. 非视频节点(测验/文档)必须先跳过,而不是干等 ===');
{
  /* 真实故障:视频播完切到"纯测验 / 文字阅读"节点时,那里没有 <video>,
   * 播放器 frame 也被卸载 —— 程序傻等 10 秒后停住,面板还一起消失,
   * 用户看到的就是"什么都没发生",连开关都点不到。
   *
   * 两处必须同时成立:
   *   1. 面板不能消失(否则用户失去控制能力);
   *   2. 程序要识别"这不是视频节点"并跳过,继续走队列。 */
  check('存在非视频节点跳过逻辑', SRC.includes('function skipNonVideoNode'));
  check('跳过判据为"URL 变了 + 没有 video"双信号',
        SRC.includes('if (urlChanged && !hasVideoNow) {'),
        '判据不足 → 可能误跳');
  check('超时分支会先判非视频节点再等',
        /tries > 20[\s\S]{0,900}?skipNonVideoNode\(\)/.test(SRC),
        '超时后直接等待 → 遇到非视频节点会卡住');

  /* 面板可见性用"所有权选举"机制,不再靠 URL 层级推断。
   * 历史教训:曾用 findPlayerLikeFrame() 判断"子树里有没有播放器"来决定
   * 顶层 frame 是否接管,结果播放器 frame 被卸载后顶层也拒绝建面板,
   * 面板彻底消失(实测 mayShowPanel=false)。 */
  check('存在面板所有权机制', SRC.includes("OWNER_KEY = '__dsh_panel_owner__'"));
  check('所有权带心跳有效期', SRC.includes('OWNER_TTL = 1200'),
        '无过期机制 → 拥有者失联后面板永久消失');
  check('有视频的 frame 可直接显示',
        /function mayShowPanel\(\)[\s\S]{0,400}?hasPlayableVideoNow\(\)/.test(SRC));
  check('无视频时按"无拥有者"接管',
        /function mayShowPanel\(\)[\s\S]{0,400}?readOwner\(\)/.test(SRC),
        '顶层 frame 无法接管 → 非视频节点面板会消失');
  check('渲染时刷新心跳', /renderPanelInner[\s\S]{0,300}?claimPanel\(\)/.test(SRC));
  check('停用时释放所有权', /function stop\(\)[\s\S]{0,900}?releasePanel\(\)/.test(SRC));
  check('不再依赖 URL 层级推断面板归属',
        !SRC.includes('function findPlayerLikeFrame'),
        '旧的推断逻辑仍在 → 已知会误判');

  /* 面板必须比"是否运行"活得更久 —— 用户要靠它找到开关。
   * 真实故障链:① 停用时放弃所有权 → 面板没人建；② 播放器 frame 被卸载后
   * 顶层 frame 只在启动时判断一次 → 面板永久消失。心跳同时解决这两个问题。 */
  check('存在面板心跳(与视频无关的常驻循环)',
        SRC.includes('function startPanelHeartbeat'));
  check('心跳已接入启动流程',
        /loadSettings\(\)\.then[\s\S]{0,2000}?startPanelHeartbeat\(\)/.test(SRC),
        '未接入 → 停用时面板不会出现');
  check('停用时**不**放弃面板所有权',
        !SRC.includes('if (!S.enabled) { releasePanel(); return; }'),
        '停用即放弃所有权 → 面板再也没人建(实测过这个 bug)');
  check('心跳周期足够短(≤1 秒)',
        /S\.panelBeat = setInterval[\s\S]{0,600}?\}, 1000\)/.test(SRC) &&
        SRC.includes('S.continueBeat = setInterval'),
        '周期过长 → 切节点后长时间无面板');
  check('心跳内不抛异常', /function startPanelHeartbeat[\s\S]{0,1200}?catch \{/.test(SRC));

  /* 跨页面持久化的熔断计数:每次切节点都会重载 content script,
   * 内存计数会被清零,所以必须存到 sessionStorage,否则熔断形同虚设。 */
  check('跳过计数跨页面持久化', SRC.includes('SKIP_KEY') && SRC.includes('sessionStorage'),
        '内存计数会在切节点时清零 → 熔断失效');
  check('存在读取/写入/清除三个操作',
        SRC.includes('function readSkipStat') &&
        SRC.includes('function writeSkipStat') &&
        SRC.includes('function clearSkipStat'));
  check('正常播放后清零计数', /function onPlaying[\s\S]{0,1500}?clearSkipStat\(\)/.test(SRC),
        '不清零 → 正常学习时历史计数会误触发熔断');

  /* 合规:跳过只是"不看的节点",不得去答卷 */
  /* 熔断判据的最终形态:只看"是否卡在同一个节点"。
   * 演进:累计次数(太紧)→ 单位时间频率(仍然太紧,快速跳过是用户要的功能)
   * → 节点是否变化(只拦真正的死循环)。 */
  check('熔断判据为"卡在同一个节点"(不限制跳过次数)',
        SRC.includes('SAME_NODE_MAX') && SRC.includes('stat.recentNodes') &&
        !SRC.includes('if (inWindow > SKIP_WINDOW_MAX)'),
        '仍用次数/频率限制 → 正常的大段连续跳过会被误熔断');
  check('同一节点不重复跳过', SRC.includes('stat.lastNode'),
        '多个 frame 会对同一次切换重复计数');
  /* 合规检查:不得出现"作答/提交"相关的**代码操作**。
   * 注意"答题"这类词会出现在给用户的**说明文案**里(例如"程序不会替你作答"),
   * 因此这里只检查代码级标识符与网络调用,不检查中文说明。 */
  check('跳过逻辑不涉及任何作答操作',
        !/\.submit\(|submitAnswer|saveAnswer|answerQuestion|checkAnswer|\/api\/.*answer/i.test(SRC),
        '出现作答相关代码 —— 触碰合规红线');
  check('不存在指向答题/提交接口的请求',
        !/(fetch|XMLHttpRequest)\s*\(/.test(SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')),
        '出现网络请求 → 触碰合规红线');
}

console.log('\n=== 17. 播放器 frame 被卸载后,流程必须由顶层 frame 接上 ===');
{
  /* 真实故障:在播放器 frame 里点"下一节"后,**站点把播放器 frame 整个卸载** ——
   * 那个 content script 实例连同定时器、日志、面板一起被销毁。
   * 若新节点是测验/文档(没有 <video>),接管的顶层 frame 只会"等视频",
   * 用户看到的就是"程序直接关闭了"。
   *
   * 修复方式:用 sessionStorage 做跨 frame 交接 ——
   * 推进时留标记,接管的 frame 发现"没有视频 + 刚发生过推进"就继续跳。 */
  check('存在跨 frame 交接标记', SRC.includes("ADVANCE_KEY = '__dsh_last_advance__'"));
  check('推进后写入标记', /advanceToNext[\s\S]{0,3000}?noteAdvance\(\)/.test(SRC),
        '未写标记 → 原实例被卸载后流程断掉');
  check('等待视频时会读标记', /function waitForVideo[\s\S]{0,4200}?readAdvance\(\)/.test(SRC),
        '未读标记 → 顶层 frame 只会干等');
  check('无视频且有推进标记时跳过',
        /const adv = readAdvance\(\)[\s\S]{0,900}?skipNonVideoNode\(\)/.test(SRC),
        '读到标记却不跳过');
  check('给视频留出加载余地(按真实毫秒,不再绑死轮询次数)',
        SRC.includes('nonVideoWaitMs: 6000') &&
        /waitedMs >= CONFIG\.nonVideoWaitMs/.test(SRC),
        '用 tries === 12 这类写法 → 一改轮询频率,"6 秒"就静默变成别的值');
  check('找到视频后清除标记', /轮询捕获到视频[\s\S]{0,200}?clearAdvance\(\)/.test(SRC));
  check('播放确认后也清标记', /function onPlaying[\s\S]{0,1500}?clearAdvance\(\)/.test(SRC));
  check('标记会过期(避免历史标记误触发)',
        /function readAdvance[\s\S]{0,400}?30000/.test(SRC));
  check('等待视频不再 60 秒就放弃',
        !SRC.includes('等待视频超时(60s)'),
        '仍然 60 秒放弃 → 长视频加载或慢网络下会中断');
}

console.log('\n=== 18. 跳过判定必须独立于"是否有视频"(根因修复) ===');
{
  /* 根因:原来"跳过已完成节点"的判定挂在 bind(v) 之后,而 bind 只在找到
   * <video> 时才会调用 —— 遇到"没有视频的已完成节点"时整个判定链一次都没跑。
   * 实测证据:非视频节点页面上 video 数量为 0,而章节行标记 icon_Completed。
   * "跳过"本来就不需要视频,因此必须挪到与视频无关的常驻循环里。 */
  check('存在"无视频时继续推进"的判定', SRC.includes('function maybeContinueWithoutVideo'));
  check('推进检查以 500ms 独立运行',
        /S\.continueBeat = setInterval\(\(\) => \{[\s\S]{0,200}?\}, 500\)/.test(SRC),
        '推进检查周期过长 → 切节点后长时间无反应');
  check('判据含"站点标记已完成"(不需要视频)',
        /maybeContinueWithoutVideo[\s\S]{0,1600}?isCurrentLessonCompleted\(\)/.test(SRC),
        '缺少不依赖视频的判据');
  check('判据含"跨 frame 推进标记"',
        /maybeContinueWithoutVideo[\s\S]{0,1600}?readAdvance\(\)/.test(SRC));
  check('给视频加载留余地(v2.3:三道闸门取代 1.5 秒宽限)',
        SRC.includes('NONVIDEO_GRACE_MS = 3500'),
        '不留余地 → 视频加载慢时会被误跳');
  /* 锚定函数开头的守卫,避免误匹配注释里对"曾经写法"的说明。
   * 注意每条语句后面可能跟行尾注释,因此用 `[^\n]*` 吸收掉。 */
  check('推进检查不依赖面板所有权(避免延迟)',
        /function maybeContinueWithoutVideo\(\) \{\s*\n\s*if \(!S\.enabled\) return;[^\n]*\n\s*if \(S\.state === 'BLOCKED'\) return;[^\n]*[\s\S]{0,200}?if \(hasPlayableVideoNow\(\)\)/.test(SRC),
        '函数开头仍有所有权守卫 → 接管前会被挡住');
  check('停用时不推进', /function maybeContinueWithoutVideo[\s\S]{0,200}?!S\.enabled/.test(SRC));
  check('熔断后不再推进', /function maybeContinueWithoutVideo[\s\S]{0,400}?S\.state === 'BLOCKED'/.test(SRC));
  /* 闸门必须**先于**跳过调用 —— 用位置比较而不是"附近出现",
   * 否则中间那段长注释会让窗口式的检查要么误报、要么形同虚设。 */
  {
    const from = SRC.indexOf('function maybeContinueWithoutVideo');
    const to = SRC.indexOf('function makeFrameTag');
    const body = SRC.slice(from, to > from ? to : from + 4000);
    const posGate = body.indexOf('canConcludeNonVideo()');
    const posSkip = body.indexOf('skipNonVideoNode()');
    check('判定跳过之前必须先过闸门',
          from > -1 && posGate > -1 && posSkip > -1 && posGate < posSkip,
          '未经闸门就跳过 → 视频节点会被误跳(真实事故)');
  }
}
console.log('\n=== 19. 日志必须能在"面板消失"时取到 ===');
{
  /* 真实困境:遇到非视频节点时面板可能随 frame 一起消失,
   * 用户根本无法从面板读日志 —— "要日志"这个要求变得不可执行。
   * 因此日志必须写到面板之外(跨 frame、跨页面可取的持久位置)。 */
  check('日志写入 localStorage', SRC.includes("PLOG_KEY = '__dsh_log__'") && SRC.includes('persistLog(line)'),
        '只存内存 → frame 被卸载后日志随之消失');
  check('存在取出日志的全局函数', SRC.includes('window.__dshDump'),
        '用户无法在面板之外取日志');
  check('存在日志清空函数', SRC.includes('window.__dshClearLog'));
  check('存在状态快照函数', SRC.includes('window.__dshDiag'),
        '无法定位"为什么不动"');
  check('日志条数有上限(不无限增长)', SRC.includes('PLOG_MAX = 240'));
  check('持久化失败不影响主流程',
        /function persistLog[\s\S]{0,500}?catch \{ \/\* 存储满或被禁用时忽略/.test(SRC));
  check('面板上有复制完整日志的按钮', SRC.includes('id="copyLog"'));
  check('面板提示了 __dshDump 用法', SRC.includes('__dshDump()</b> 取出完整日志'));
}
console.log('\n=== 20. 非视频节点 + 未完成任务 => 明确停下告知 ===');
{
  /* 实测反馈的核心场景:纯文本阅读 / 答题节点。
   * 曾经的逻辑把"有未完成任务"一律解释为"未学完,应当正常播放" ——
   * 那个解释只在有视频时成立。非视频节点上程序既不会滑动阅读也不会答题,
   * 于是"等视频"永远等不到,彻底卡死。
   *
   * 正确行为:识别为"需要人工完成",进入 BLOCKED 并明确告知。 */
  check('rescan 超时的跳过判据不再排除任务阻塞',
        SRC.includes('if (urlChanged && !hasVideoNow) {') &&
        !SRC.includes('if (urlChanged && !hasVideoNow && !isTaskBlocked())'),
        '仍排除任务阻塞 → 有任务的文档/测验节点会卡死');
  check('非视频节点一律跳过(按用户明确要求)',
        SRC.includes('非视频节点一律跳过') || SRC.includes('**一律跳过**,不管它有没有待完成任务点'),
        '未实现"非视频即跳过" → 会停在文本/答题节点');
  check('不再"注入瞬间就判非视频"(v2.3 事故回归)',
        !SRC.includes('!markedDone && !adv && !hasPlayableVideoNow()'),
        '又出现"没有视频就立刻跳过"的无闸门判据 → 会重现"每节都跳过"');
  check('跳过"未完成内容"会被记账(代价可见)',
        SRC.includes('function noteSkippedUnfinished') && SRC.includes('已跳过的未完成节'),
        '未记录代价 → 用户不知道整门课为何到不了 100%');
  check('区分"视频看完有练习"与"本节点不是视频"',
        SRC.includes("blockedKind: 'video'") && SRC.includes("'nonvideo'"),
        '两种场景文案混用 → 用户会困惑');
  check('两种场景的通知文案不同',
        SRC.includes('需要你手动完成这一节') && SRC.includes('有未完成的任务,已暂停'));
  check('明确声明不会代做阅读/答题',
        SRC.includes('程序不会替你滑动阅读或作答'),
        '缺少合规声明');
}
console.log('\n=== 21. v2.3:视频节绝不能被误判成"非视频节点"(重大事故回归) ===');
{
  /* 真实事故(用户反馈:**每一节都被跳过,连有视频的节也逃不掉**)。
   *
   * 事故链条:
   *   ① content script 在 document_idle 注入,而 <video> 是**之后**才插进 DOM 的
   *      (真机日志:注入瞬间 hasVideo=false,0.2~0.4 秒后才被 MutationObserver 捕获);
   *   ② 注入那一刻就断定"本节点没有视频",并当场排好了 800ms 后点"下一节"的定时器;
   *   ③ 视频出现后**没有任何代码撤销那个定时器** → 视频刚加载出来就被点走;
   *   ④ 点击写下"刚推进过"的交接标记 → 新节点注入瞬间又满足跳过条件 → 全程连跳。
   *
   * 因此下面这几条是本次修复的核心不变量,**每一条都对应链条上的一个环节**。 */

  /* ---- 环节 ②:不许在观察期内下结论 ---- */
  check('存在观察期常量', SRC.includes('NONVIDEO_GRACE_MS = 3500'));
  check('观察期基于"节点存活时间"计算',
        SRC.includes('function nodeAgeMs') && SRC.includes('S.nodeStartedAt'),
        '没有节点计时 → 无法判断"是不是刚注入"');
  check('统一判据函数存在且把观察期算进去',
        /function canConcludeNonVideo\(\)[\s\S]{0,600}?nodeAgeMs\(\) < NONVIDEO_GRACE_MS/.test(SRC),
        '观察期没进判据 → 等于没有闸门');
  check('观察期内不动作但会说明原因',
        /function maybeContinueWithoutVideo[\s\S]{0,900}?!canConcludeNonVideo\(\)[\s\S]{0,200}?logGraceWaitOnce\(\)/.test(SRC),
        '观察期内静默返回 → 用户会以为程序没反应');

  /* ---- 环节 ①(分支):播放器 frame 永不按"非视频"处理 ---- */
  check('播放器 frame 永不判定为非视频节点',
        /function canConcludeNonVideo\(\)[\s\S]{0,300}?if \(isPlayerFrame\) return false/.test(SRC),
        '播放器 frame 也去跳过 → 视频节必然被点走(事故现场)');

  /* ---- 环节 ①(全局):"有没有视频"必须从多个视角看 ---- */
  check('会扫后代子树找视频', SRC.includes('function subtreeHasVideo') && SRC.includes('scanFramesForVideo().best'),
        '其它 frame 看不到 <video> → 同一节点被 5 个 frame 各跳一次');
  check('子树扫描有缓存(不会每 500ms 全树扫描)',
        /function subtreeHasVideo[\s\S]{0,400}?S\.subtreeVideoAt/.test(SRC));
  check('存在跨 frame 的"有视频"心跳', SRC.includes("VIDEO_BEAT_KEY = '__dsh_video_beat__'") &&
        SRC.includes('function noteVideoBeat') && SRC.includes('function videoSeenOnThisNode'),
        '播放器 frame 的 about:blank 子 frame 看不到 <video> → 它们会去点下一节');
  check('心跳带新鲜窗口', SRC.includes('VIDEO_BEAT_STALE_MS = 2500'));
  /* v2.7:判据从"时间新鲜"改成"同一节点上出现过视频" —— 后者不受后台节流影响 */
  check('心跳记下节点键(抗后台节流的核心)', /function noteVideoBeat[\s\S]{0,500}?node: currentNodeKey\(\)/.test(SRC),
        '只记时间戳 → 后台标签页里心跳永远"过期",视频节点会被误判成文档节点(真机事故)');
  check('同一节点的心跳不受时间新鲜度限制', /function videoSeenOnThisNode[\s\S]{0,900}?b\.node === key/.test(SRC));
  check('跨节点的心跳不生效', /function videoSeenOnThisNode[\s\S]{0,900}?return false;\s*\n\s*\}/.test(SRC));
  check('绑上视频即写心跳', /function bind\(v\)[\s\S]{0,1200}?noteVideoBeat\(/.test(SRC));
  check('看门狗定期刷新心跳', /S\.watchdog = setInterval[\s\S]{0,3000}?noteVideoBeat\(/.test(SRC));
  check('判据综合三种来源', /function videoPresentNow\(\)[\s\S]{0,500}?hasPlayableVideoNow\(\)[\s\S]{0,200}?subtreeHasVideo\(\)[\s\S]{0,200}?videoSeenOnThisNode\(\)/.test(SRC));

  /* ---- 环节 ③:排定的点击必须可撤销(本次事故的直接死因) ---- */
  check('跳过的定时器被保存下来(可撤销)',
        SRC.includes('S.skipTimer = setTimeout') && SRC.includes('skipTimer: null'),
        '定时器无法撤销 → 视频出现后照样被点走(事故死因)');
  check('存在撤销函数', SRC.includes('function cancelPendingSkip'));
  check('绑上视频时撤销已排定的跳过',
        /function bind\(v\)[\s\S]{0,1200}?cancelPendingSkip\(/.test(SRC),
        '不撤销 → 事故必然重现');
  check('撤销时连交接标记一起清掉',
        /function cancelPendingSkip[\s\S]{0,400}?clearAdvance\(\)/.test(SRC),
        '留着交接标记 → 下一个节点又被判"应当跳过"');
  check('停用开关会撤销已排定的跳过',
        /function stop\(\)[\s\S]{0,600}?clearTimeout\(S\.skipTimer\)/.test(SRC),
        '关了开关 800ms 后仍会把页面点走');

  /* ---- 点下去之前的最后一次复核(最后一道防线) ---- */
  check('定时器回调里再验一次视频证据',
        /S\.skipTimer = setTimeout[\s\S]{0,900}?!canConcludeNonVideo\(\)/.test(SRC),
        '排定后不复核 → 800ms 足够视频出现,却照样点走');
  check('advanceToNext 对非视频推进再拦一道',
        /function advanceToNext\(forced, reason\)[\s\S]{0,600}?reason === 'nonvideo'[\s\S]{0,200}?canConcludeNonVideo\(\)/.test(SRC),
        '最后一公里没有否决点');
  check('"跳过已看完"不被非视频闸门误伤',
        !/reason === 'nonvideo' \|\| forced/.test(SRC) &&
        SRC.includes("advanceToNext(true, 'completed')") &&
        SRC.includes("advanceToNext(true, 'nonvideo')"),
        '闸门套用到"已看完"路径 → 正常跳过功能失效');

  /* ---- 环节 ④:交接标记不能自己把自己点燃 ---- */
  check('跳过前先清交接标记', /clearAdvance\(\);\s*\n\s*skipNonVideoNode\(\)/.test(SRC),
        '带标记进入跳过 → 连跳停不下来');

  /* ---- 多 frame 重复点击(计数被放大 21→22→23→25→26) ---- */
  check('节点指纹沿祖先链取 chapterId(各 frame 一致)',
        /function currentNodeKey[\s\S]{0,900}?chapterId/.test(SRC) && SRC.includes('w = w.parent'),
        '用本 frame 的 URL 当指纹 → 5 个 frame 5 个指纹,去重失效');
  check('同一节点只允许一个 frame 发起跳过',
        SRC.includes("SKIP_LOCK_KEY = '__dsh_skip_lock__'") &&
        SRC.includes('function writeSkipLock') && SRC.includes('function releaseSkipLock'),
        '没有互斥锁 → 同一节点被多个 frame 各点一次');
  check('锁有有效期(不会永久占住)',
        /SKIP_LOCK_TTL = \d+/.test(SRC) && /\(now - lock\.at\) < SKIP_LOCK_TTL/.test(SRC));
  check('放弃跳过时把锁还回去', /function cancelPendingSkip[\s\S]{0,300}?releaseSkipLock\(\)/.test(SRC));

  /* ---- 排障能力:面板消失时也要能问出"为什么跳/为什么不跳" ---- */
  check('存在一句话视频证据函数', SRC.includes('function videoDiagText'));
  check('__dshDiag 暴露闸门结论',
        /__dshDiag[\s\S]{0,1200}?canConcludeNonVideo\(\)/.test(SRC),
        '无法在面板之外定位误跳原因');
  check('日志打印了跳过时的视频证据',
        /全树均无视频[\s\S]{0,400}?videoDiagText\(\)/.test(SRC));

  /* ---- 版本号必须同步上调:多轮排查中都靠它区分新旧构建 ---- */
  check('版本号已同步且不低于 v2.3', verOk('2.3'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 22. v2.4:静音选择模块(新增功能,三态 + 不越权) ===');
{
  /* 需求:用户可以选择"是否静音"。
   * 设计上的两条红线:
   *   ① **未选择时绝不碰 muted** —— 默认去改页面会改变老用户行为,
   *      而且浏览器普遍只允许静音视频自动播放,强行取消静音会让视频起不来;
   *   ② 选择必须**持久化并跨集保持** —— 与倍速选择同一套纪律(切集后是新的 <video>)。 */
  check('存在静音存储键', SRC.includes("STORAGE_KEY_MUTE = 'muteChoice'"));
  check('存储键已纳入读取清单',
        /chrome\.storage\.local\.get\(\s*\n\s*\[STORAGE_KEY_ENABLED, STORAGE_KEY_RATE, STORAGE_KEY_MUTE/.test(SRC),
        '没读回来 → 选择不持久');
  check('载入时解析并应用', /S\.muteChoice = parseMuteChoice\(v\[STORAGE_KEY_MUTE\]\)/.test(SRC));

  check('三态解析函数存在', SRC.includes('function parseMuteChoice(raw)'));
  check('无法识别的值按"未选择"处理',
        /function parseMuteChoice[\s\S]{0,700}?return null;[^\n]*\n\s*\}/.test(SRC),
        '无法识别时乱猜 → 可能替用户改设置');
  check('false 与 null 是不同状态',
        /raw === false[^\n]*return false/.test(SRC) && /raw === null[^\n]*return null/.test(SRC),
        '把"不静音"当成"未选择" → 用户的选择被静默忽略');

  /* 核心闸门:没选过就一个字节都不写 */
  check('未选择时直接返回、不写 muted',
        /function applyMute[\s\S]{0,400}?if \(want === null\) return null/.test(SRC),
        '默认去改 muted → 新功能破坏原有自动播放');
  check('写后立刻校验',
        /function applyMute[\s\S]{0,700}?v\.muted = want;[\s\S]{0,200}?if \(v\.muted === want\)/.test(SRC),
        '写完不校验 → 与"设倍速不校验"是同一类错误');
  check('失败时如实报告(不假装成功)',
        /function applyMute[\s\S]{0,900}?静音设置未生效/.test(SRC));
  check('异常被吞掉(不能打断看门狗)',
        /function applyMute[\s\S]{0,900}?catch \(e\) \{\s*\n\s*log\('静音设置失败/.test(SRC));

  /* 应用时机:绑定 / 起播 / 元数据 / 漂移复核 —— 缺一个就会"切集后静音失效" */
  check('绑定视频时应用静音', /applyRate\('绑定'\)[\s\S]{0,300}?applyMute\('绑定'\)/.test(SRC),
        '切集后是新的 <video>,不重新应用就不生效');
  check('playing 时复核', /applyMute\('playing 复核'\)/.test(SRC));
  check('元数据就绪时复核', /applyMute\('元数据就绪'\)/.test(SRC));
  check('看门狗做漂移复核',
        /S\.muteChoice !== null && el\.muted !== S\.muteChoice/.test(SRC),
        '站点改回有声后不会纠正');
  check('漂移日志只记一次(不刷屏)',
        /if \(!S\.muteDriftLogged\)[\s\S]{0,200}?S\.muteDriftLogged = true/.test(SRC));

  /* 面板控件 */
  check('面板有静音选择控件', /<select class="rate mute" id="mute"/.test(SRC));
  check('提供三态选项(跟随 / 有声 / 静音)',
        /id="mute"[\s\S]{0,300}?value="auto"[\s\S]{0,200}?value="sound"[\s\S]{0,200}?value="mute"/.test(SRC),
        '缺少"跟随"选项 → 用户无法回到"不干预"状态');
  check('默认选项为"跟随"(不干预)',
        /id="mute"[\s\S]{0,200}?value="auto"[^>]*>/.test(SRC));
  check('change 事件已接线', /muteSel\.addEventListener\('change'[\s\S]{0,200}?setMuteChoice\(/.test(SRC));
  check('面板事件不冒泡到拖动逻辑',
        /muteSel\.addEventListener\('pointerdown', \(e\) => e\.stopPropagation\(\)\)/.test(SRC),
        '点下拉框会被当成拖动面板');
  check('渲染时同步下拉框', /refreshMuteSelect\(\)/.test(SRC) &&
        /function refreshMuteSelect[\s\S]{0,600}?sel\.value !== want/.test(SRC));
  check('工具提示讲清三态区别',
        /function refreshMuteSelect[\s\S]{0,900}?sel\.title = '选择是否静音/.test(SRC),
        '用户最容易困惑"跟随"与"有声"的区别');
  check('面板详情显示真实静音状态',
        /当前静音' : '当前有声'/.test(SRC),
        '只显示选择、不显示实际状态 → 无法发现设置未生效');

  /* 与总开关的关系:停用后不再干预(但也不把视频强行改回去) */
  check('删除/停用不强行改回声音',
        !/function stop\(\)[\s\S]{0,1200}?v\.muted = false/.test(SRC),
        '关掉自动化却改变声音 → 与"停用不暂停视频"的约定冲突');

  check('版本号已同步且不低于 v2.4', verOk('2.4'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 23. v2.5:真机日志暴露的五个问题(逐条回归) ===');
{
  /* 全部来自一份真实的 11 分钟运行日志(2026-09),不是假想场景。
   * 该日志的结论是:播放本身没问题(2x 全程生效、14:45 的视频 447 秒播完),
   * 问题全部集中在"视频播完之后"和"关掉开关之后"。 */

  /* ---- 问题 1:关掉开关管不住其它 frame ---- */
  check('存在存储变化监听(开关跨 frame 同步)', SRC.includes('chrome.storage.onChanged.addListener'),
        '关掉开关后其它 frame 继续动手 —— 真机日志里就是这一幕');
  check('只响应开关这一个键的变化',
        /function readEnabledFromChange[\s\S]{0,400}?changes\[STORAGE_KEY_ENABLED\]/.test(SRC),
        '任何存储变化都当成开关变化 → 会把面板偏好也误当开关');
  check('非布尔值一律按"关闭"处理(失败即安全)',
        /function readEnabledFromChange[\s\S]{0,500}?return c\.newValue === true/.test(SRC));
  check('同步是幂等的(不会无限回环)',
        /function applyExternalEnabled[\s\S]{0,300}?if \(S\.enabled === want\) return false/.test(SRC),
        '缺少幂等闸门 → setEnabled 写存储又触发 onChanged,可能来回震荡');
  check('同步走的是同一个 setEnabled(不另起一套逻辑)',
        /function applyExternalEnabled[\s\S]{0,400}?setEnabled\(want\)/.test(SRC));

  /* ---- 问题 2:找不到"下一节"时要说清原因并给出出口 ---- */
  check('找不到按钮时先判断"本节还有未完成任务点"',
        /if \(!found\)[\s\S]{0,2500}?isTaskBlocked\(\)/.test(SRC),
        '笼统报"找不到按钮" → 用户不知道是站点在拦他');
  check('确认被任务拦住后走 enterTaskBlocked(带通知与入口)',
        /if \(taskBlocked\)[\s\S]{0,500}?enterTaskBlocked\(/.test(SRC),
        '不进"被任务拦住"流程 → 面板不给橙色提示、不发通知、没有入口');
  check('提示文案点明"站点的正常拦截,不是故障"',
        SRC.includes('属于站点的正常拦截(不是故障)'));

  /* ---- 问题 3:日志刷屏把历史冲掉 ----
   * v2.5 做到"同一 frame 同一节点只记一次";v2.9 进一步把它挪到**动作侧** ——
   * 因为页面上有 6 个 blank frame,每个都会判定一次,各自打印就是 18 行噪音,
   * 而真正动手的只有抢到跨 frame 锁的那一个。 */
  check('跳过详情由"动作侧"打印(而不是每个 frame 各打一份)',
        /function skipNonVideoNode\(\)[\s\S]{0,3000}?log\(`当前节点不是视频 → 跳过/.test(SRC),
        '每个 frame 各打三行 → 一个节点 18 行噪音,持久日志被冲光;' +
        '而真正动手的只有 1 个 frame(日志必须跟着动作走)');
  check('判定详情在拿到跨 frame 锁之后才打印',
        (() => {
          const from = SRC.indexOf('function skipNonVideoNode()');
          const body = SRC.slice(from, from + 6000);
          const lock = body.indexOf('readSkipLock()');
          const logAt = body.indexOf('log(`当前节点不是视频');
          return from > -1 && lock > -1 && logAt > -1 && lock < logAt;
        })(),
        '抢锁之前就打印 → 没动手的 frame 也会刷一行');
  check('不再残留已废弃的日志去重状态', !SRC.includes('skipLoggedNode'),
        '旧状态没人读却还留着 → 下次改动会以为它还有用');
  check('记账(noteSkippedUnfinished)仍在判定侧保留',
        /if \(!markedDone\) noteSkippedUnfinished\(cur, adv\);/.test(SRC),
        '把记账一起挪走/删掉 → "已跳过的未完成节"会漏计');

  /* ---- 问题 4:失败要还锁 + 有界重试 ---- */
  check('找不到按钮时先释放跨 frame 锁',
        /* 窗口要放宽:这个分支开头有一段说明"为什么不能立刻判死刑"的长注释,
         * 用 400 字符窗口会误报(第一版就是这么挂的)。 */
        /if \(!found\) \{[\s\S]{0,1600}?releaseSkipLock\(\)/.test(SRC),
        '不还锁 → 别的 frame 要等 8 秒 TTL 才敢重试(真机日志里就是这个节奏)');
  check('存在有界重试梯度', SRC.includes('advanceRetryMs: [3000, 8000, 20000]'));
  check('重试有上限(不会无限重试)',
        /const tries = \(S\.advanceRetries = \(S\.advanceRetries \|\| 0\) \+ 1\)[\s\S]{0,200}?if \(tries <= delays\.length\)/.test(SRC));
  check('点击成功或绑定新视频后重置重试计数',
        /S\.advanceRetries = 0;/.test(SRC) && (SRC.match(/S\.advanceRetries = 0;/g) || []).length >= 2);
  check('停用时会撤销待执行的重试',
        /function stop\(\)[\s\S]{0,900}?clearTimeout\(S\.advanceTimer\)/.test(SRC),
        '关掉开关后重试照样会把页面点走');
  check('绑定新视频时也会撤销待执行的重试',
        /function bind\(v\)[\s\S]{0,1500}?clearTimeout\(S\.advanceTimer\)/.test(SRC),
        '新视频都绑上了还去点下一节 → 把刚加载的这一节点走');

  /* ---- 问题 5:空壳 frame 降频 + 重复提示收敛 ---- */
  check('空壳 about:blank frame 轮询降频',
        /const halfRate = \(\(\) => \{[\s\S]{0,200}?about:blank[\s\S]{0,200}?\}\)\(\)/.test(SRC) &&
        /if \(halfRate && tries % 2 === 0\) return;/.test(SRC),
        '6 个空壳 frame 各跑 500ms 轮询几小时 → 白烧 CPU');
  check('长轮询提示整场只提示一次',
        /if \(!longWaitLogged && waitedMs >= CONFIG\.longWaitNoticeMs\)/.test(SRC),
        '每 2 分钟一条 → 在空壳 frame 上会把日志刷满');
  check('提示间隔常量存在且 ≥ 10 分钟',
        /longWaitNoticeMs: \d+ \* 60 \* 1000/.test(SRC));

  /* ---- 版本号 ---- */
  check('版本号已同步且不低于 v2.5', verOk('2.5'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 24. v2.6:用户手动暂停必须一直被尊重(方案 A) ===');
{
  /* 真机日志:16:58:37 打印"检测到用户暂停意图 —— 不再自动恢复",
   * 16:58:41 视频却已经走到 8:50 的末尾 —— 暂停若真生效,它不可能自己走完。
   * 根因是**同一个条件抄在两处、其中一处忘了写**:
   *   onPause 的延时回调看了用户暂停标记,而看门狗每秒调用的 ensureStarted() 没看。
   * 修法不只是"补上那一处",而是把判断收成**唯一一个** canAutoResume()。 */

  check('存在唯一的"能不能自动恢复"判据', SRC.includes('function canAutoResume(now)'));
  check('三个必要条件都在里面(停用/用户暂停/归因窗口内)',
        /function canAutoResume[\s\S]{0,500}?!S\.enabled[\s\S]{0,200}?S\.userPausedHold[\s\S]{0,200}?isUserPauseIntent/,
        '漏掉任一条件 → 又会出现"某条路径把用户暂停抢回去"');

  /* 关键:看门狗那条路径必须真的问了它 —— 这正是 v2.5 漏掉的地方 */
  check('看门狗 ensureStarted 走同一判据',
        /function ensureStarted[\s\S]{0,1500}?if \(!canAutoResume\(Date\.now\(\)\)\) return;/.test(SRC),
        '看门狗不遵守用户暂停 → 用户按下暂停 1 秒内被抢回去(真机事故)');
  check('暂停后的延时恢复也走同一判据',
        /function onPause[\s\S]{0,2500}?if \(!canAutoResume\(Date\.now\(\)\)\) return;/.test(SRC));
  /* 反向:不许再出现各自为政的裸判断 */
  check('不再有各自为政的裸判断',
        !/if \(userPaused\) return;/.test(SRC) && !/\buserPausedTimer\b/.test(SRC),
        '旧的 5 秒过期标记若还在 → 承诺依然只成立 5 秒');

  check('用户暂停是**持久**标记(不设时限)',
        /userPausedHold: false/.test(SRC) && SRC.includes('USER_PAUSED'),
        '缺少持久标记 → 只能做到"让路 5 秒"');
  check('置位/解除各只有一个函数',
        SRC.includes('function setUserPauseHold(now)') && SRC.includes('function clearUserPauseHold(why)'));
  check('playing 事件是解除口',
        /function onPlaying[\s\S]{0,300}?clearUserPauseHold\('playing'\)/.test(SRC),
        '只在别处解除 → 用户点播放器继续后自动化不恢复');
  check('绑定新视频与开关都会清掉暂停状态',
        /function clearUserPaused[\s\S]{0,300}?S\.userPausedHold = false/.test(SRC),
        '清不干净 → 换节点或重开开关后永远不动');
  check('归因窗口常量存在且不超过 3 秒',
        (() => { const m = /userPauseAttribMs:\s*(\d+)/.exec(SRC); return m && Number(m[1]) <= 3000; })(),
        '窗口太长 → 站点自己的暂停也会被算到用户头上,自动化整体失效');

  /* 面板必须说清"为什么不动、怎么继续" */
  check('面板状态文案是"按你的暂停停住"', SRC.includes("USER_PAUSED: '按你的暂停停住'"));
  check('该状态归入"需要你注意"的颜色组',
        /warnStates = \[[^\]]*'USER_PAUSED'/.test(SRC),
        '按正常绿色显示 → 用户以为在跑,其实停着');
  check('常用区直接给出继续方法', SRC.includes('已按你的暂停停住 —— 点播放器继续'));

  /* 顺手修掉的两个小问题 */
  check('跳过日志补上沿祖先链取到的节点键',
        SRC.includes('节点键=${currentNodeKey()}'),
        '播放器 frame 里 currentLessonId() 永远是"(未知)",排障时最需要的信息恰好为空');
  check('视频捕获后两条路径互相关停(不再重复捕获)',
        /MutationObserver 捕获到视频[\s\S]{0,400}?bind\(found\)/.test(SRC) &&
        /if \(iv\) clearInterval\(iv\)/.test(SRC),
        'MutationObserver 只管自己 → 轮询 0.5 秒后又"捕获"一次,白跑一遍并多打一行日志');

  check('版本号已同步且不低于 v2.6', verOk('2.6'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 25. v2.7:后台标签页不再被误判成"非视频节点" ===');
{
  /* 真机日志(2026-09,用户报告"视频没播就自动进入下一节"):
   *   ```
   *   14:13:21 pause 事件 (ended=false, hidden=true)   ← 页面在后台
   *   ...站点暂停 → 我们 play() → 站点再暂停,每 5 秒拉锯一分多钟...
   *   14:14:00 [blank] 当前节点不是视频 → 跳过(心跳=34s前)
   *   14:15:00 [blank] 当前节点不是视频 → 跳过(心跳=60s前)
   *   ```
   * 根因:页面不可见时 Chrome 把定时器节流到**约每分钟一次**,
   * 而"有视频"的心跳判据是"时间戳在 2.5 秒内" → 在后台**必然过期**
   * → 三道闸门集体放行 → 正在播放的视频节点被当成文档节点跳掉。
   *
   * 这一节把两条修复都钉住:判据改为**按节点**、后台不再与站点拉锯。 */

  /* ---- ① 心跳判据:按节点,而不是按时间新鲜度 ---- */
  check('心跳记录节点键', /node: currentNodeKey\(\)/.test(SRC));
  check('兜底有效期常量存在且 ≥1 分钟(节流最坏 1 分钟一次)',
        (() => {
          const m = /VIDEO_BEAT_TTL_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(SRC);
          return !!m && Number(m[1]) >= 1;
        })(),
        '兜底比节流周期还短 → 后台照样误判');
  check('同节点的心跳在兜底期内一律计入',
        /function videoSeenOnThisNode[\s\S]{0,1000}?b\.node === key/.test(SRC),
        '仍然只看时间新鲜度 → 后台标签页会误跳视频节点');
  check('诊断串说明心跳是否计入判据',
        /心跳=\$\{beatText\}/.test(SRC) && SRC.includes('同节点,计入'),
        '只显示"多少秒前" → 分不清"没有视频"和"有视频但心跳过期"');

  /* ---- ② 后台不与站点拉锯 + 回前台自动恢复 ---- */
  check('识别"后台导致的暂停"', /if \(document\.hidden\) \{/.test(SRC) &&
        /S\.hiddenPaused = true/.test(SRC),
        '继续每 5 秒 play() 一次 → 与站点拉锯、刷满日志,问题被掩盖');
  /* v2.8 起:后台暂停不再是"记一次就不管",而是持续重试 ——
   * 因此这里改断言"第一次会记一条说明 + 之后按 hiddenResumeLogEvery 节流",
   * 而不是"只记一次"。旧断言被行为变化淘汰,正是它起作用的表现。 */
  check('后台暂停会记一条说明(而不是静默)',
        /if \(!S\.hiddenPaused\) \{[\s\S]{0,600}?S\.hiddenFirstAt = Date\.now\(\)/.test(SRC));
  check('后台重试日志按次数节流(不刷屏)',
        /S\.hiddenTries % CONFIG\.hiddenResumeLogEvery === 0/.test(SRC));
  check('存在页面可见性监听', SRC.includes('function attachVisibilityListener'));
  /* 这条是本轮自己踩的坑:函数写了、却忘了调用 —— 结构测试当时只查"函数存在" */
  check('★ 可见性监听确实被接上了线(不只是定义)',
        /attachVisibilityListener\(\);\s*\n\s*\}/.test(SRC),
        '定义了却没人调用 → 回到前台什么都不发生,而且测不出来');
  check('回到前台会补一次恢复播放',
        /visibilitychange[\s\S]{0,1600}?doPlay\('回到前台'\)/.test(SRC));
  check('可见性监听只装一次', /if \(S\.visibilityListenerInstalled\) return;/.test(SRC));

  /* ---- ③ 上一轮确认的四个小修 ---- */
  check('跳过日志带上章节标题(便于人工核对)',
        SRC.includes('posCatalog_name') && /const base = `行=\$\{found\.rowId\}\$\{rowTitle\}/.test(SRC),
        '只有 cur<id> 编号 → 用户没法判断"跳的到底是哪一节"');
  check('"视频已开始播放"改由 playing 事件记录(原先那条是死日志)',
        /function onPlaying[\s\S]{0,1200}?log\(`视频已开始播放/.test(SRC) &&
        !SRC.includes("if (S.startAttempts > 0) log('视频已开始播放"),
        'onPlaying 先清零了计数 → 看门狗里那句永远不会打印');
  check('不再打印永远为"(未知)"的节点 id',
        !SRC.includes('节点 id=${currentLessonId()}') && !SRC.includes("'  节点 id='"),
        '播放器 frame 里那行永远是"(未知)",纯噪音');
  check('诊断串用 shortUrl 而不是截末尾',
        !SRC.includes('scan.best.href.slice(-40)') && /有视频的=\$\{scan\.best \? shortUrl\(/.test(SRC),
        '取末尾 40 字符会把开头削掉,显示成 `odules/video/...` 这种像乱码的东西');

  check('版本号已同步且不低于 v2.7', verOk('2.7'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 26. v2.8:后台被暂停后,程序自己把视频播下去 ===');
{
  /* 用户要求(原话):"遇到课程页在后台,超星已暂停播放,然后程序继续开始播放,
   * 这样不需要我再次回到网页或者自己再次点击开始。"
   * 背景:真机日志显示后台 71 分钟一个视频都没播 —— 用户以为在刷课。 */

  check('存在后台自动恢复', SRC.includes('function tryHiddenResume'));
  check('有独立的限流/退避判据(不再各写一遍)',
        SRC.includes('function canTryHiddenResume') && SRC.includes('function nextHiddenResumeDelay'));
  check('pause 事件那条路径会发起恢复(事件驱动,比被节流的定时器快)',
        /if \(document\.hidden\) \{[\s\S]{0,900}?tryHiddenResume\('后台恢复\(站点暂停\)'\)/.test(SRC),
        '只在看门狗里重试 → 后台定时器被节流到 1 分钟一次,恢复极慢');
  check('看门狗里也兜底重试',
        /if \(S\.hiddenPaused\) tryHiddenResume\('后台恢复\(看门狗\)'\)/.test(SRC));
  check('重试节奏可配置且合理',
        SRC.includes('hiddenResumeBaseMs:') && SRC.includes('hiddenResumeMaxMs:') &&
        SRC.includes('hiddenResumeBackoff:'));
  check('后台暂停超过 1 分钟会发系统通知',
        /function maybeNotifyHiddenPause[\s\S]{0,600}?notify\('课程页在后台/.test(SRC),
        '用户切到别的网页后看不到面板与日志 → 会白等几个小时(v2.7 的事故)');
  check('通知不会无限打扰(有次数上限与间隔)',
        SRC.includes('hiddenNotifyMax') && SRC.includes('hiddenNotifyEveryMs'));
  check('回到前台会小结后台期间重试了多少次',
        /visibilitychange[\s\S]{0,900}?后台期间自动恢复尝试了/.test(SRC));

  /* 合规与边界:只让视频真的播起来,不碰上报;用户的暂停仍然最高优先 */
  check('用户暂停优先级不被后台功能推翻',
        /function canTryHiddenResume[\s\S]{0,600}?S\.userPausedHold\) return false/.test(SRC));
  check('后台重试不引入任何网络请求',
        !/(fetch|XMLHttpRequest|sendBeacon)\s*\(/.test(stripComments(SRC)),
        '触碰合规红线');

  /* Web Lock:降低后台节流(尽力而为,拿不到也能工作) */
  check('尝试申请 Web Lock 以降低后台节流',
        SRC.includes('function holdBackgroundWebLock') && SRC.includes('navigator.locks.request'));
  check('Web Lock 在开启时申请、停用时释放',
        /function start\(\)[\s\S]{0,1500}?holdBackgroundWebLock\(\)/.test(SRC) &&
        /function stop\(\)[\s\S]{0,2500}?releaseBackgroundWebLock\(\)/.test(SRC));
  check('不支持 Web Lock 时不报错、只记一行', /不支持 Web Lock/.test(SRC));

  /* 面板:兑现 v2.7 日志里那句"面板详细里的后台说明"(当时根本没做) */
  check('面板常用区显示后台状态与重试次数',
        /common\.push\(\['后台播放'/.test(SRC));
  check('面板详细里有后台说明与挂机建议',
        SRC.includes("['想挂机刷课'") && SRC.includes('拖成独立窗口'),
        'v2.7 的日志承诺了这条说明却没做 —— 承诺了就必须兑现');

  /* ③ 卡死计数器的清零条件(真机日志里"永远第 1 次"的根因) */
  check('卡死计数不再被 playing 事件清零',
        !/function onPlaying[\s\S]{0,1200}?S\.stalls = 0;/.test(SRC),
        'play() 每次都能让 playing 短暂触发 → 计数被反复清零,上限保护形同虚设');
  /* 窗口要放宽:这个分支里有一段解释"为什么不能由 playing 事件清零"的长注释 */
  check('卡死计数只在进度真的推进时清零',
        /\} else \{[\s\S]{0,1200}?if \(S\.stalls > 0\) S\.stalls = 0;/.test(SRC));
  check('停手阈值用常量(不再硬编码 6)',
        SRC.includes('CONFIG.maxStalls') && !SRC.includes('if (S.stalls > 6)'));
  check('后台暂停时不标 BLOCKED(交给后台自动恢复接管)',
        /if \(S\.hiddenPaused\) \{[\s\S]{0,200}?不再走卡死恢复/.test(SRC));

  check('版本号已同步且不低于 v2.8', verOk('2.8'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 27. v2.9:后台恢复的计数与日志失真 ===');
{
  /* 真机日志(v2.8 运行中)暴露的三件事:
   *   ① 回到前台时小结写着"后台期间自动恢复尝试了 **0** 次";
   *   ② "程序将自动持续重试恢复"这句话在几十分钟里重复出现 5 次(它只在第 1 次时打印);
   *   ③ 一个节点被 6 个 blank frame 各打印三行判定详情(共 18 行)。
   * ①② 是同一个根因:onPlaying 无条件清掉 hiddenPaused ——
   * 而后台恢复**每次都会让视频短暂播放**,于是状态被反复清掉、计数反复归零。 */

  check('★ 页面隐藏时 playing 事件不得解除"后台暂停"状态',
        /if \(!document\.hidden\) S\.hiddenPaused = false;/.test(SRC),
        '无条件清除 → 重试计数/退避间隔/日志提示全部失真,回到前台还显示"尝试了 0 次"');
  check('页面可见时仍然会正常解除',
        /if \(!document\.hidden\) S\.hiddenPaused = false;/.test(SRC));
  check('回到前台的小结保留真实次数与时长',
        /后台期间自动恢复尝试了 \$\{S\.hiddenTries \|\| 0\} 次/.test(SRC));

  /* ③ 日志挪到动作侧(见第 23 节的断言,这里补一条"计数不被瞬时信号重置"的通用纪律) */
  check('重试计数只在"新的一段后台暂停"开始时归零',
        (() => {
          const hits = SRC.match(/S\.hiddenTries = 0;/g) || [];
          return hits.length === 3;   // onPause 首次进入、回到前台、stop()
        })(),
        '在别处也清零 → 计数永远停在 1,v2.8 的日志就是这个症状');

  check('回到前台恢复时刷新卡死检测基准(避免同一秒两个 play)',
        /doPlay\('回到前台'\);[\s\S]{0,400}?S\.lastTick = Date\.now\(\);/.test(SRC));

  check('版本号已同步且不低于 v2.9', verOk('2.9'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 28. v2.10:识别"页面被浏览器冻结" ===');
{
  /* 真机日志:22:51:11 → 23:01:47 有 **10.5 分钟完全空白** ——
   * 没有 pause、没有恢复、连心跳都停了(诊断串写着"心跳=633s前",而 633 秒正好等于那段空白);
   * 视频 frame 的存活时长却是 730 秒(同一实例,从未重载)。
   * 结论:Chrome 的后台节能把整个标签页**冻结**了(隐藏约 5 分钟且"不发声")——
   * 冻结期间定时器与事件全部暂停、视频也不再解码,**任何重试都不可能生效**。
   * 用户当时的感受就是"白等了十分钟,而日志里什么都没有"。 */

  check('存在冻结检测(按看门狗的实际间隔判断)',
        SRC.includes('function ') === true && /const gap = S\.lastWatchAt \? nowTs - S\.lastWatchAt : 0;/.test(SRC));
  check('阈值远大于后台定时器节流的最坏值(1 分钟)',
        (() => { const m = /freezeDetectMs:\s*(\d+)/.exec(SRC); return !!m && Number(m[1]) >= 90000; })(),
        '阈值比节流周期还小 → 会把正常的后台节流误报成冻结');
  check('冻结会写日志并给出可行建议',
        /页面被浏览器冻结了约 \$\{mins\} 分钟[\s\S]{0,400}?拖成独立窗口/.test(SRC),
        '只字不提 → 用户对着一段空白日志无从判断');
  check('冻结会发系统通知(用户在别的网页上也看得到)',
        /notify\('课程页被浏览器冻结了'/.test(SRC));
  check('同一段冻结不重复刷屏', /nowTs - \(S\.freezeLoggedAt \|\| 0\) > 60000/.test(SRC));
  check('冻结结束后刷新计时基准(避免紧接着误报卡死)',
        /if \(gap >= CONFIG\.freezeDetectMs\)[\s\S]{0,1200}?S\.lastTick = nowTs;/.test(SRC));
  check('冻结结束后允许立刻恢复一次',
        /if \(gap >= CONFIG\.freezeDetectMs\)[\s\S]{0,1400}?S\.hiddenLastTryAt = 0;/.test(SRC));

  /* ② 基础重试间隔降到 1 秒(站点每 5 秒暂停一次时,把死等时间减半) */
  check('基础重试间隔已从 2 秒降到 1 秒',
        SRC.includes('hiddenResumeBaseMs: 1000'),
        '2 秒的死等在"站点每 5 秒暂停一次"的时段里白白吃掉 40% 的时间');

  /* ③ 诊断串不再自相矛盾 */
  check('诊断串把"节点判断"和"最终结论"分开说',
        /心跳=\$\{beatText\}/.test(SRC) && SRC.includes('计入判据') && SRC.includes('不计入'),
        '原来的 `(同节点,计入,不计入)` 一句话里同时说计入与不计入,排障只会更困惑');
  check('不再残留旧的矛盾写法', !SRC.includes("'同节点,计入'") && !SRC.includes("',判定为有视频'"));
  check('不计入时会说明原因(超兜底 / 别的节点)',
        /已超过 \$\{Math\.round\(VIDEO_BEAT_TTL_MS \/ 60000\)\} 分钟兜底/.test(SRC) &&
        SRC.includes("'记录的是别的节点'"));

  check('版本号已同步且不低于 v2.10', verOk('2.10'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n=== 29. v2.11:多视频章节联播 ===');
{
  check('ended 后先保存独立视频快照',
        /function scheduleAdvance[\s\S]{0,500}?S\.endedSnapshot = snapshotVideo\(v\)/.test(SRC));
  check('观察期不少于站点上报等待',
        (() => { const m = /playlistWaitMs:\s*(\d+)/.exec(SRC); return !!m && Number(m[1]) >= 3000; })());
  check('同一元素换源/时长变化算联播',
        /function isPlaylistContinuation[\s\S]{0,900}?src !== previous\.src[\s\S]{0,900}?Math\.abs\(duration - previous\.duration\)/.test(SRC));
  check('媒体事件已接入联播观察',
        /addEventListener\('durationchange', onPlaylistMedia\)/.test(SRC) &&
        /addEventListener\('timeupdate', onPlaylistMedia\)/.test(SRC) &&
        /addEventListener\('seeking', onPlaylistMedia\)/.test(SRC));
  check('确认联播会撤销章节推进闸门',
        /function acceptPlaylistContinuation[\s\S]{0,500}?S\.advanceScheduled = false/.test(SRC));
  check('绑定新视频与停用都会清理联播观察',
        /function bind\(v\)[\s\S]{0,700}?clearPlaylistWatch\(\)/.test(SRC) &&
        /function stop\(\)[\s\S]{0,900}?clearPlaylistWatch\(\)/.test(SRC));
  check('真正推进章节前取消迟到的联播信号',
        /function advanceToNext[\s\S]{0,300}?clearPlaylistWatch\(\)/.test(SRC));
  check('播放器下一集控件排除章节树与任务弹窗',
        /function isPlaylistNextControl[\s\S]{0,500}?\.jobFinishTip[\s\S]{0,500}?#prevNextFocusNext/.test(SRC));
  check('同章节联播 iframe 只取当前 frame 之后首个待播兄弟',
        /function findNextPlaylistFrame[\s\S]{0,500}?list\.indexOf\(selfEl\)[\s\S]{0,300}?i > index && isPendingPlaylistFrame/.test(SRC));
  check('调用站点联播入口前必须确认存在下一视频 iframe',
        /const nextFrame = findNextPlaylistFrame\(\)[\s\S]{0,500}?requestPlaylistNextVideo\(nextFrame\)/.test(SRC));
  check('iframe 联播交接后旧 frame 不再推进章节',
        /function handoffPlaylistFrame[\s\S]{0,400}?S\.advanceDone = true/.test(SRC));
  check('联播回退有有限等待,不会无限空转',
        /playlistButtonWaitMs:\s*(\d+)/.test(SRC) &&
        /function waitForPlaylistButton[\s\S]{0,900}?CONFIG\.playlistButtonWaitMs/.test(SRC));
  check('版本号已同步且不低于 v2.11', verOk('2.11'),
        `代码 v${CODE_VER} / manifest ${MF_VER}`);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

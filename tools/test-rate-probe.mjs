/* 精简版倍速探针的测试台。
 *
 * 为什么值得写:精简版探针要粘到你的浏览器里跑,如果它自己判断错了,
 * 我们就会基于错误结论去设计倍速模块 —— 那个代价比这个测试台大得多。
 * 而且这套"注入恶劣播放器行为"的假 DOM 之后会直接复用到内核单测里。
 *
 * 用法: node tools/test-rate-probe.mjs
 */
import { readFileSync, rmSync, mkdirSync } from 'node:fs';
import { installDom, uninstallDom, makeVideo, FakeElement } from './fake-dom.mjs';

const PROBE_SRC = readFileSync(new URL('./rate-probe.js', import.meta.url), 'utf8')
  // 统一换行并去掉 BOM:混入 \r 这类不可见字节会让打包/包装路径静默出错,
  // 而这类问题在真机上很难复现(见文件末尾的"交付形态"检查)。
  .replace(/^\uFEFF/, '')
  .replace(/\r\n?/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/* ---------- 断言 ---------- */
let pass = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { failures.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/** 从探针的输出里抽出它自己打印的 key: value 行。
 *
 *  两个必须注意的点(都由真实踩坑换来):
 *   1. 必须有 m 标志 —— 这些 key 出现在多行输出的中间,没有 m 时 ^ 只匹配
 *      整个字符串开头,会静默地永远返回 null。
 *   2. 探针会写 `key : true  (中文说明)` 这种"值 + 尾随注释"格式,
 *      所以对布尔/数字/null 这类标量值要先剥掉注释再比较。
 */
function field(logText, key) {
  const m = new RegExp('^' + key + '\\s*:(.*)$', 'm').exec(logText);
  if (!m) return null;
  const raw = m[1].trim();
  const scalar = /^([-+]?[\d.]+|true|false|null|\[\]|\[[^\]]*\])(\s|$)/.exec(raw);
  return scalar ? scalar[1] : raw;
}

/** 在假 DOM 环境里跑一次探针,返回它的输出与剪贴板内容。
 *
 *  关键:必须 await 探针的 promise。探针内部有 ~2.2 秒的 setTimeout 等待
 *  (逐个试探倍速档位),若不等它,测试台会在探针还睡着时就断言,
 *  看到的是空日志和跑了一半的状态 —— 这个坑已经踩过一次,留注释标记。
 *
 *  源码末段是 `(async function(){...})()`,是"表达式"而不是函数体,
 *  因此这里用 AsyncFunction 包一层 `return` 把它变成返回值;
 *  这样既能在浏览器控制台直接粘(控制台不接受顶层 return),
 *  也能在这里被 await —— 两种调用方式的差异只由这一行承担。
 */
async function runProbe(cfg) {
  const store = installDom(cfg);
  try {
    // 必须用括号把源码包成"单个表达式"再 return。
    // 若写成 'return ' + SRC,而 SRC 以 /* 多行注释开头(本文件正是如此),
    // 顶层 return 与其后的表达式会被换行隔开 → ASI 自动插入分号 → 变成 `return;`,
    // 整段探针沦为不可达死代码:不报错、不执行、零日志、零剪贴板写入。
    // 这个坑导致过一轮"所有断言悄悄变成 null"的排查,故此处显式加括号并留注。
    // 注意:不能写成 'return (\n' + SRC + '\n);' —— SRC 末尾已自带分号 `})();`,
    // 那样会在 return 前多出一个分号,把 IIFE 拆成独立语句,return 又变空。
    // 正确的括号位置是"紧贴表达式":return (\n  <SRC 去掉末尾分号> \n);
    const trimmed = PROBE_SRC.replace(/;\s*$/, '');
    const body = 'return (\n' + trimmed + '\n);';
    let fn;
    try {
      fn = new AsyncFunction('document', 'location', 'navigator', 'console', body);
    } catch (e) {
      // 别静默:包装失败会让所有断言变成 null,掩盖真正的原因
      throw new Error('包装探针失败(语法错误?): ' + e.message);
    }
    // 注意:探针尾部的 `})();` 在自己的表达式内部没有 return,其求值为 undefined,
    // 因此不能依赖它的返回值 —— 改为等待它自报完成标记,并捕获它抛出的任何异常。
    let done;
    const finished = new Promise((res) => { done = res; });
    fn(globalThis.document, globalThis.location, globalThis.navigator, console).then(
      () => done({ ok: true }),
      (e) => done({ ok: false, e }),
    );
    const outcome = await Promise.race([
      finished,
      new Promise((res) => setTimeout(() => res({ ok: false, e: new Error('探针超时(>20s)未完成') }), 20000)),
    ]);

    return {
      log: store.logs.join('\n'),
      clipboard: store.clipboardWrites[0] || '',
      video: store.video,
      error: outcome.ok ? null : outcome.e,
    };
  } finally {
    uninstallDom(store);
  }
}

/** 造一个 video.js 风格的倍速根节点,内含可见档位 */
function rateRootWith(items) {
  const root = new FakeElement('div', { className: 'vjs-playback-rate' });
  for (const t of items) {
    root.append(new FakeElement('div', { className: 'vjs-menu-item', textContent: t }));
  }
  return root;
}

/* ======================= 用例 ======================= */
console.log('\n=== 场景 1:播放器就近夹取倍速到 2x ===');
{
  const r = await runProbe({
    video: makeVideo({ clampTo: 2 }),
    rateRoot: rateRootWith(['0.5', '1', '1.25', '1.5', '2']),
  });
  console.log(r.log.split('\n').slice(0, 2).join('\n'));
  const max = field(r.log, 'maxRate');
  const sup = field(r.log, 'supportedRates');
  check('maxRate 判定为 2', max === '2', 'got=' + max);
  check('supportedRates 不含 4/8/16', !/4|8|16/.test(sup || ''), 'got=' + sup);
  check('blocked 里能看出被夹取到的值', /2\.5→2|3→2/.test(field(r.log, 'blocked') || ''),
        'blocked=' + field(r.log, 'blocked'));
  // 就近夹取不是回滚:被拒的值落到了 2(不是固定回落到某个值),不应触发自愈回路结论
  check('未误报为回滚', field(r.log, 'rateRolledBack') === 'false',
        'got=' + field(r.log, 'rateRolledBack'));
  check('结论说明"直接写 playbackRate"', /直接写 video\.playbackRate/.test(field(r.log, '>>> 结论') || ''),
        field(r.log, '>>> 结论'));
  check('原始倍速被还原为 1', r.video.playbackRate === 1, 'got=' + r.video.playbackRate);
  check('结果已写入剪贴板', r.clipboard.includes('CHAOXING RATE PROBE'));
}

console.log('\n=== 场景 2:站点真的回滚倍速(设什么都被改回同一个值)===');
{
  // 真回滚的定义:无论写什么,读回来都是同一个固定值。用 2 做回滚目标更能
  // 与"拒绝后落到 1"区分开 —— 后者是 video.js 的已知行为,不能算回滚。
  const r = await runProbe({ video: makeVideo({ rollbackTo: 2 }) });
  const roll = field(r.log, 'rateRolledBack');
  check('识别出被回滚', roll === 'true', 'got=' + roll);
  // 回滚目标恰好是 2,所以"写 2 读回 2"成立 —— 这正是回滚型播放器的迷惑之处:
  // 它看起来"支持 2x",但那是它自己的值,不是我们设上去的。
  check('supportedRates 只剩回滚目标值', field(r.log, 'supportedRates') === '[2]',
        'got=' + field(r.log, 'supportedRates'));
  check('maxRate 随之报告为 2', field(r.log, 'maxRate') === '2',
        'got=' + field(r.log, 'maxRate'));
  check('结论指向"必须做自愈回路"', /ratechange 自愈回路/.test(field(r.log, '>>> 结论') || ''),
        field(r.log, '>>> 结论'));
}

console.log('\n=== 场景 3:站点不限制倍速(可达 16x)===');
{
  const r = await runProbe({ video: makeVideo({ clampTo: null }) });
  const max = field(r.log, 'maxRate');
  check('maxRate 达到 16', max === '16', 'got=' + max);
  check('blocked 为空', field(r.log, 'blocked') === '(无)', 'got=' + field(r.log, 'blocked'));
  check('未误报为回滚', field(r.log, 'rateRolledBack') === 'false',
        'got=' + field(r.log, 'rateRolledBack'));
}

/* 场景 6 的来源是真实数据:超星用的 video.js 对超出档位的值一律回落到 1x,
 * 而不是保留上一个合法值。早期探针把这当成"回滚"并误报,导致结论错误。
 * 这里用真机行为固化断言:必须判成"拒绝",且不得触发自愈回路结论。 */
console.log('\n=== 场景 6:超范围值回落到 1x(超星真机行为,曾被误报为回滚)===');
{
  const r = await runProbe({
    // 与真机一致的档位集合,以及"超范围 → 落到 1"的写入语义
    video: makeVideo({ fallbackTo: 1, clampTo: 2, clampMin: 0.5 }),
    rateRoot: rateRootWith(['2x', '1.5x', '1.25x', '1x', '0.75x']),
  });
  const blocked = field(r.log, 'blocked') || '';
  check('blocked 显示全部落到 1', /2\.5→1/.test(blocked) && /16→1/.test(blocked), blocked);
  check('fallbackTo 记录为 1', /^1×/.test(field(r.log, 'fallbackTo') || ''),
        'got=' + field(r.log, 'fallbackTo'));
  check('判定为"拒绝"而非"回滚"', field(r.log, 'rateRolledBack') === 'false',
        'got=' + field(r.log, 'rateRolledBack'));
  check('恢复原值成功', field(r.log, 'restoredToOrig') === 'true',
        'got=' + field(r.log, 'restoredToOrig'));
  check('结论不再出现"会回滚倍速"的误报', !/播放器会回滚倍速/.test(field(r.log, '>>> 结论') || ''),
        field(r.log, '>>> 结论'));
  check('结论给出 maxRate=2 与直设写法', /实际上限 2x/.test(field(r.log, '>>> 结论') || '') &&
        /直接写 video\.playbackRate/.test(field(r.log, '>>> 结论') || ''),
        field(r.log, '>>> 结论'));
}

console.log('\n=== 场景 4:本 frame 没有 video(v2:应穿透 iframe 或给出明确指引)===');
{
  const r = await runProbe({ videos: [] });
  // v2 的行为变了:不再让用户自己去切 context,而是打印 FRAME 穿透结果 +
  // 明确的下一步(复制 URL 到新标签页 / 用元素面板定位)。断言随之更新。
  check('给出明确的下一步指引', /下一步|整棵 frame 树里都没有/.test(r.log),
        r.log.split('\n').filter(Boolean).slice(-2).join(' | '));
  check('没有崩栈,而是正常结束', r.error === null, r.error ? r.error.message : '');
  check('仍然把结果复制到剪贴板', r.clipboard.includes('CHAOXING RATE PROBE'),
        r.clipboard.slice(0, 48));
}

console.log('\n=== 场景 5:时长未知(直播/流式)不应导致崩溃 ===');
{
  const r = await runProbe({ video: makeVideo({ duration: Infinity, clampTo: 2 }) });
  check('duration=Infinity 时仍能完成基准测试', /maxRate/.test(r.log));
  check('maxRate 仍为 2', field(r.log, 'maxRate') === '2', 'got=' + field(r.log, 'maxRate'));
}

/* ======================= 交付形态检查(与 DOM 无关) =======================
 * 这一节的存在理由是一次真实事故:探针曾被写成 `return (async function(){...})()`,
 * 在测试台里(被包进函数体)完全正常,但用户直接粘进 DevTools 控制台时
 * 直接报 "Illegal return statement" —— 控制台的求值语义是 eval(代码),
 * 顶层 return 非法。当时所有测试都是绿的,因为漏了"交付形态"这一类检查。
 * 所以此处显式验证:探针必须是"控制台可直接粘贴"的合法顶层代码。
 */
console.log('\n=== 交付形态:控制台可直接粘贴(无顶层 return)===');
{
  /* 判断"顶层 return"必须精确 —— 简单地把所有 return 数一遍会把辅助函数里的
   * 合法 return 全部误判(本文件有 14 个),于是检查在正确代码上报错,
   * 比没有检查更糟。这里用真正的词法扫描:逐字符跟踪字符串/注释/模板/正则状态
   * 与括号深度,只在 depth===0 且不在任何字面量内时,才认定为顶层 return。 */
  function topLevelReturnLines(src) {
    const bad = [];
    let depth = 0;
    let line = 1;
    let i = 0;
    let lineHasCode = false;
    const n = src.length;
    const slice = (from, to) => src.slice(from, to);

    const atExpressionStart = (pos) => {
      for (let k = pos - 1; k >= 0; k--) {
        const c = src[k];
        if (/\s/.test(c)) continue;
        return '(,=:[!&|?{};+-*%~^<>'.includes(c);
      }
      return true;
    };

    while (i < n) {
      const c = src[i];
      if (c === '\n') {
        if (lineHasCode) lineHasCode = false;
        line++;
        i++;
        continue;
      }
      if (/\s/.test(c)) { i++; continue; }

      if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
        i += 2;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        const quote = c;
        i++;
        while (i < n) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === quote) { i++; break; }
          if (src[i] === '\n') line++;
          i++;
        }
        continue;
      }
      if (c === '/' && atExpressionStart(i)) {
        i++;
        let inClass = false;
        while (i < n) {
          const ch = src[i];
          if (ch === '\\') { i += 2; continue; }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) { i++; break; }
          else if (ch === '\n') break;
          i++;
        }
        continue;
      }

      if (c === '(' || c === '{' || c === '[') { depth++; i++; continue; }
      if (c === ')' || c === '}' || c === ']') { depth--; i++; continue; }

      // 标识符:在深度 0 处出现 return → 顶层 return(控制台会报错)
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
        if (src.slice(i, j) === 'return' && depth === 0) bad.push(line);
        i = j;
        continue;
      }
      i++;
    }
    return bad;
  }

  const badReturns = topLevelReturnLines(PROBE_SRC);
  check('没有顶层 return(精确词法扫描)', badReturns.length === 0,
        '行号: ' + badReturns.join(','));

  // 主体第一行有效代码(先剥块注释,再剥连续行注释)
  let head = PROBE_SRC.replace(/^[\s\S]*?\*\//, '').trim();
  let guard = 0;
  while (head.startsWith('//') && guard++ < 50) {
    head = head.slice(head.indexOf('\n') + 1).trim();
  }
  check('主体以括号包住的 IIFE 开头', head.startsWith('(async function'),
        '实际开头: ' + head.slice(0, 40));
  check('不以裸 return 开头', !/^return\b/.test(head), head.slice(0, 20));
}

/* ======================= 执行性检查(致命静默项) =======================
 * 真实事故:测试台用 'return ' + SRC 包装探针,而 SRC 以 /* 注释开头,
 * ASI 把顶层 return 拆成 `return;` —— 探针沦为不可达死代码,
 * 既不报错也不执行,所有断言悄悄退化成 null。
 * 因此必须显式断言"探针确实执行了",而不是只看它跑出来的结果。
 */
console.log('\n=== 执行性:探针真的跑起来了 ===');
{
  const r = await runProbe({
    video: makeVideo({ clampTo: 2 }),
    rateRoot: rateRootWith(['0.5', '1', '2']),
  });
  check('探针无异常且无超时', r.error === null,
        r.error ? r.error.name + ': ' + r.error.message : '');
  check('产生了日志输出(证明代码可达)', r.log.length > 50,
        '日志长度=' + r.log.length + ' —— 为 0 通常意味着被包装成了死代码');
  check('日志包含探针标题', r.log.includes('CHAOXING RATE PROBE'));
  check('写入了剪贴板', r.clipboard.length > 50, '长度=' + r.clipboard.length);
}

/* ======================= 汇总 ======================= */
console.log('\n' + '='.repeat(52));
console.log('通过 ' + pass + ' 项,失败 ' + failures.length + ' 项');
if (failures.length) {
  console.log('\n失败明细:');
  failures.forEach((f) => console.log('  - ' + f));
}
console.log('='.repeat(52));

// 顺手清理上一轮无头浏览器验证留下的临时目录
try { rmSync('.dsh-verify', { recursive: true, force: true }); } catch { /* ignore */ }

process.exit(failures.length ? 1 : 0);

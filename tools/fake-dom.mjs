/* 极简假 DOM:为探测脚本 / 适配器逻辑提供可注入的测试环境。
 *
 * 设计取舍:
 *   不引入 jsdom。本项目的单元测试真正需要的是"可控的恶劣播放器行为"
 *   (倍速被夹取、被回滚、时长未知、事件不触发),而这些用 60 行假对象
 *   比 jsdom 更好控制、更快、也更贴近我们要断言的那几个契约。
 *
 * 用法:
 *   import { installDom, uninstallDom, makeVideo } from './fake-dom.mjs';
 *   const env = installDom({ video: makeVideo({ clampTo: 2 }) });
 *   await runProbe();          // 探针通过全局 document 找到 env.video
 *   uninstallDom();
 */

/* ---------- 元素 ---------- */
class FakeElement {
  constructor(tag, opts = {}) {
    this.tagName = String(tag).toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.textContent = opts.textContent || '';
    this.parentElement = opts.parent || null;
    this.children = [];
    this._bySelector = opts.bySelector || new Map();
    // 注意:必须用 ?? 而不是 ||。
    // visibility 的合法值就是 false(隐藏),而 false || null 会塌缩成 null,
    // 导致所有"隐藏"元素在 getBoundingClientRect 里被当成可见 ——
    // 这个问题让适配器的"可见性过滤"测试在假 DOM 里静默失效过一次。
    this._visibility = opts.visibility ?? null;
    this.style = opts.style || { display: '', visibility: '' };
    this._attrs = opts.attrs || {};
    if ('ownerDocument' in opts) this.ownerDocument = opts.ownerDocument;
    if (this.parentElement) this.parentElement.children.push(this);
  }

  /** 让子节点也能通过父节点的 querySelectorAll 被找到 */
  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  querySelectorAll(sel) {
    const found = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      found.push(el);
    };

    // 映射优先:主要用来表达"节点确实存在",以及给宿主 document 挂上跨宿主子树
    const hit = this._bySelector.get(sel);
    if (hit) (Array.isArray(hit) ? hit : [hit]).forEach(add);

    // 真正的 DOM 语义:递归所有后代并匹配。
    // 注意必须走 this.children 递归 —— 早期版本只查映射,导致
    // ".vjs-menu-item"(菜单项是 .vjs-playback-rate 的子节点)永远查不到,
    // 表现为"适配器读档位返回空",而真实浏览器里是正常的。
    const groups = sel.split(',').map((s) => s.trim()).filter(Boolean);
    for (const group of groups) {
      const parts = group.split(/\s+/).filter(Boolean);
      // 逐层收敛:先匹配第一段,再在命中节点的后代里匹配下一段
      let result = descendantsOf(this).filter((el) => matches(el, parts[0]));
      for (let k = 1; k < parts.length; k++) {
        const next = [];
        for (const parent of result) {
          for (const el of descendantsOf(parent)) {
            if (matches(el, parts[k])) next.push(el);
          }
        }
        result = next;
      }
      result.forEach(add);
    }
    return found;
  }

  querySelector(sel) {
    const all = this.querySelectorAll(sel);
    return all.length ? all[0] : null;
  }

  getBoundingClientRect() {
    const vis = this._visibility !== false;
    return { width: vis ? 100 : 0, height: vis ? 20 : 0, top: 0, left: 0 };
  }

  getAttribute(name) { return this._attrs[name] ?? null; }

  addEventListener(type, fn) {
    (this._listeners ??= {})[type] ??= [];
    this._listeners[type].push(fn);
  }

  removeEventListener() { /* 测试用,忽略 */ }
}

function descendantsOf(node, out = []) {
  for (const c of node.children) {
    out.push(c);
    descendantsOf(c, out);
  }
  return out;
}

/** 单个复合选择器匹配(标签 + #id + .class + [attr op "value" i]) */
function matches(el, sel) {
  if (!sel) return false;
  let rest = sel.trim();

  // 逐个消耗 #id / .class / [attr...]
  const idMatch = /#([\w-]+)/.exec(rest);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }

  const classNames = [];
  rest = rest.replace(/\.([\w-]+)/g, (_, c) => { classNames.push(c); return ''; });
  if (classNames.length) {
    const own = String(el.className).split(/\s+/);
    if (!classNames.every((c) => own.includes(c))) return false;
  }

  const attrs = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_, a) => { attrs.push(a.trim()); return ''; });
  for (const a of attrs) {
    if (!matchAttr(el, a)) return false;
  }

  const tag = rest.trim();
  if (tag) {
    if (el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  }
  return true;
}

/** [src*="ananas"] / [id="x"] / [class^="vjs"] 这类属性选择器 */
function matchAttr(el, spec) {
  const m = /^([\w-]+)\s*(?:([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*(i)?$/.exec(spec);
  if (!m) return false;
  const name = m[1];
  const op = m[2];
  const expected = m[3] ?? m[4] ?? m[5];
  const insensitive = !!m[6];

  let actual;
  if (name === 'class') actual = String(el.className);
  else if (name === 'id') actual = el.id;
  else actual = el._attrs[name] ?? el[name] ?? null;
  if (actual == null) return false;
  actual = String(actual);

  if (!op) return actual.length > 0;
  const a = insensitive ? actual.toLowerCase() : actual;
  const b = insensitive ? String(expected).toLowerCase() : String(expected);
  switch (op) {
    case '*=': return a.includes(b);
    case '^=': return a.startsWith(b);
    case '$=': return a.endsWith(b);
    case '~=': return a.split(/\s+/).includes(b);
    case '|=': return a === b || a.startsWith(b + '-');
    case '=': return a === b;
    default: return false;
  }
}

/* ---------- 假 video:可注入各种"恶劣播放器"行为 ----------
 * clampTo    : 播放器夹取倍速的上下限(模拟"就近夹取"型播放器)
 * clampMin   : 夹取下限
 * fallbackTo : 超范围时回落到固定值(真实 video.js 是回落到 1,而不是保留上一个值)
 *              —— 这个区别很关键:回落=拒绝,保留上一个值=回滚,两者对策不同。
 * rollbackTo : 设上去后立刻被改回指定值(模拟站点的 ratechange 回滚)
 * duration   : 时长;传 Infinity 模拟直播流
 */
export function makeVideo(opts = {}) {
  const {
    clampTo = null, clampMin = 0.5, fallbackTo = null,
    rollbackTo = null, duration = 600,
  } = opts;

  const v = new FakeElement('video', { id: opts.id || 'v', className: opts.className || '' });
  const state = {
    rate: 1,
    paused: opts.paused ?? true,
    ended: false,
    readyState: 4,
    networkState: 1,
    currentTime: opts.currentTime ?? 12.5,
    muted: false,
    volume: 1,
    videoWidth: 1280,
    videoHeight: 720,
  };

  Object.defineProperty(v, 'duration', { get: () => duration, configurable: true });
  Object.defineProperty(v, 'paused', { get: () => state.paused, configurable: true });
  Object.defineProperty(v, 'ended', { get: () => state.ended, configurable: true });
  Object.defineProperty(v, 'readyState', { get: () => state.readyState, configurable: true });
  Object.defineProperty(v, 'networkState', { get: () => state.networkState, configurable: true });
  Object.defineProperty(v, 'currentTime', {
    get: () => state.currentTime, set: (x) => { state.currentTime = x; }, configurable: true,
  });
  Object.defineProperty(v, 'muted', {
    get: () => state.muted, set: (x) => { state.muted = x; }, configurable: true,
  });
  Object.defineProperty(v, 'volume', {
    get: () => state.volume, set: (x) => { state.volume = x; }, configurable: true,
  });
  Object.defineProperty(v, 'videoWidth', { get: () => state.videoWidth, configurable: true });
  Object.defineProperty(v, 'videoHeight', { get: () => state.videoHeight, configurable: true });
  Object.defineProperty(v, 'src', { get: () => opts.src || '', configurable: true });
  Object.defineProperty(v, 'currentSrc', { get: () => opts.src || '', configurable: true });
  Object.defineProperty(v, 'buffered', {
    get: () => ({ length: 1, start: () => 0, end: () => Math.min(300, duration) }),
    configurable: true,
  });

  // 核心:playbackRate 的写入语义 —— 这是所有倍速逻辑的战场
  Object.defineProperty(v, 'playbackRate', {
    get: () => state.rate,
    set: (x) => {
      let val = Number(x);
      if (!Number.isFinite(val)) val = 1;
      if (rollbackTo !== null) { state.rate = rollbackTo; return; }   // 站点强行回滚
      if (fallbackTo !== null) {
        // 真实 video.js 行为:超出可用档位 → 回落到固定值(1),不保留上一个合法值
        const inRange = val >= clampMin && (clampTo === null || val <= clampTo);
        state.rate = inRange ? val : fallbackTo;
        return;
      }
      if (clampTo !== null) val = Math.min(Math.max(val, clampMin), clampTo); // 就近夹取
      state.rate = val;
    },
    configurable: true,
  });
  Object.defineProperty(v, 'defaultPlaybackRate', { get: () => 1, configurable: true });

  v.preservesPitch = true;
  v.play = async () => { state.paused = false; return undefined; };
  v.pause = () => { state.paused = true; };

  v._state = state;
  return v;
}

/* ---------- 环境装配 ----------
 * 探针会用到 window.top / window.self / window.frames / document.defaultView,
 * 因此这里造一个"假 window"作为全局 window,而不是把 globalThis 自己当 window
 * —— 后者会让 window.document 与真 document 语义错位,也会污染 Node 全局
 * (Node 里 self/frames/top 都是保留字,赋值会抛错)。
 */
export function installDom(cfg = {}) {
  const video = cfg.video || makeVideo();

  const map = new Map([
    ['video', cfg.videos || [video]],
  ]);
  if (cfg.rateRoot) map.set('.vjs-playback-rate', cfg.rateRoot);
  if (cfg.menuItems) {
    map.set('.vjs-menu-item, [role="menuitem"]', cfg.menuItems);
    map.set('[class*="rate" i],[id*="rate" i]', cfg.menuItems);
  }

  const document = new FakeElement('document', cfg.documentOpts || {});
  document._bySelector = map;

  const locationObj = cfg.location || {
    href: cfg.href || 'https://mooc1.chaoxing.com/ananas/modules/video/index.html',
  };

  const fakeWindow = {
    document,
    frames: cfg.frames || [],
    top: null,
    self: null,
    location: locationObj,
  };
  fakeWindow.top = fakeWindow;
  fakeWindow.self = fakeWindow;
  document.defaultView = fakeWindow;

  // 视频必须能通过 ownerDocument 找到倍速控件所在的 document
  if (video && 'ownerDocument' in video === false) {
    try { Object.defineProperty(video, 'ownerDocument', { value: document, configurable: true }); }
    catch (e) { /* 忽略 */ }
  }

  const navigatorObj = cfg.navigator || {
    userAgent: 'FakeChrome/1.0',
    clipboard: { writeText: async () => undefined },
  };

  const store = {
    document,
    video,
    window: fakeWindow,
    location: locationObj,
    navigator: navigatorObj,
    clipboardWrites: [],
    logs: [],
  };

  // 记录剪贴板写入,便于断言"探针确实把结论交给用户了"
  if (store.navigator.clipboard && cfg.captureClipboard !== false) {
    store.navigator.clipboard.writeText = async (t) => { store.clipboardWrites.push(t); };
  }

  store.previous = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    navigator: globalThis.navigator,
    console_log: console.log,
    console_error: console.error,
  };
  store.previousHas = {
    document: 'document' in globalThis,
    window: 'window' in globalThis,
    location: 'location' in globalThis,
    navigator: 'navigator' in globalThis,
  };

  globalThis.document = document;
  globalThis.window = fakeWindow;
  globalThis.location = locationObj;
  Object.defineProperty(globalThis, 'navigator', {
    value: navigatorObj, configurable: true, writable: true,
  });

  console.log = (...a) => { store.logs.push(a.join(' ')); };
  console.error = (...a) => { store.logs.push('[error] ' + a.join(' ')); };

  return store;
}

export function uninstallDom(store) {
  if (!store) return;
  const p = store.previous;
  const restore = (key, val, had) => {
    if (had) globalThis[key] = val;
    else delete globalThis[key];
  };
  restore('document', p.document, store.previousHas.document);
  restore('window', p.window, store.previousHas.window);
  restore('location', p.location, store.previousHas.location);
  if (store.previousHas.navigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: p.navigator, configurable: true, writable: true,
    });
  } else {
    delete globalThis.navigator;
  }
  console.log = p.console_log;
  console.error = p.console_error;
}

export { FakeElement };

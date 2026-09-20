/* =============================================================================
 * adapters/chaoxing/src/dom.ts —— 超星页面的 DOM 查询与控制
 * -----------------------------------------------------------------------------
 * 铁律(来自实测,不是风格偏好):
 *
 *   1. 所有查询都必须在**正确的 window** 上执行。
 *      超星播放器在第 3 层 iframe 里,在主页面 document 上查 video 永远查不到。
 *
 *   2. 点击"下一节"之前**必须校验可见性**。
 *      实测页面里存在两组 #prevNextFocusNext 同名节点,隐藏的那组属于旧版模板;
 *      点错会静默失败(脚本"跑过了"但没换集),是这类工具最难查的故障之一。
 *
 *   3. 任何跨 frame 访问都可能有跨域异常,**全部包 try/catch**。
 *      超星目前全站同源,但把假设写成硬依赖是脆弱设计。
 * ========================================================================== */

import {
  CHAOXING_SELECTORS,
  IGNORED_FRAME_IDS,
  PLAYER_FRAME_URL_RE,
} from './selectors.ts';

/** 可注入的最小 window 接口 —— 便于用假 DOM 单测,而不必起浏览器。 */
export interface FrameLike {
  readonly document: Document | null;
  readonly frames?: ArrayLike<FrameLike>;
  readonly location?: { href?: string } | null;
  readonly frameElement?: { id?: string; tagName?: string } | null;
}

/** 安全执行,任何异常都返回兜底值(跨域、元素已移除等)。 */
export function safe<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** 查询根:可以是 window(整个文档),也可以是某个元素(其子树)。 */
export type QueryRoot = FrameLike | Element | null;

/** 在给定 window 上查询单个元素。 */
export function queryOne<T = Element>(win: QueryRoot, selector: string): T | null {
  if (!win) return null;
  return safe(() => {
    const doc = 'document' in win
      ? (win as FrameLike).document as Document
      : (win as Element);
    return doc.querySelector(selector) as T | null;
  }, null);
}

/** 在给定 window 或元素上查询全部元素,永远返回数组(不返回 null)。 */
export function queryAll<T = Element>(root: QueryRoot, selector: string): T[] {
  if (!root) return [];
  return safe(() => {
    const doc = 'document' in root
      ? (root as FrameLike).document as Document
      : (root as Element);
    return Array.from(doc.querySelectorAll(selector)) as T[];
  }, []);
}

/** 元素是否真实可见(尺寸 > 0)。用于过滤隐藏的旧模板残留节点。 */
export function isVisible(el: Element | null): boolean {
  if (!el) return false;
  return safe(() => {
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }, false);
}

/** 元素或其祖先是否处于隐藏状态(display:none / visibility:hidden)。 */
export function isHiddenByStyle(el: Element | null): boolean {
  if (!el) return true;
  return safe(() => {
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth++ < 20) {
      const style = (cur as HTMLElement).style;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
      cur = cur.parentElement;
    }
    return false;
  }, true);
}

/** 归一化文本:折叠空白,便于比较。 */
export function normText(el: Element | null): string {
  if (!el) return '';
  return String(el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** 该 frame 是否是被动忽略的容器(埋点上报、弹窗、思维导图等)。 */
export function isIgnoredFrame(win: FrameLike): boolean {
  const id = safe(() => win.frameElement?.id ?? '', '');
  return id !== '' && IGNORED_FRAME_IDS.has(id);
}

/** 该 frame 的 URL 是否是播放器模块。 */
export function isPlayerFrame(win: FrameLike): boolean {
  const href = safe(() => win.location?.href ?? '', '');
  return PLAYER_FRAME_URL_RE.test(href);
}

/**
 * 在整棵 frame 树里定位播放器 window。
 *
 * 策略:广度优先 + 深度上限,优先命中 URL 特征明显的播放器 frame;
 * 若 URL 判断不成立(例如地址被改写),则退化为"找到含 <video> 的 frame"。
 * 被忽略的 frame(埋点/弹窗)直接跳过 —— 既省时间,也避免误触上报容器。
 */
export function findPlayerFrame(root: FrameLike, maxDepth = 5): FrameLike | null {
  const queue: Array<{ win: FrameLike; depth: number }> = [{ win: root, depth: 0 }];
  let visited = 0;
  let fallback: FrameLike | null = null;

  while (queue.length) {
    const item = queue.shift()!;
    if (item.depth > maxDepth || visited++ > 40) break;
    const win = item.win;

    if (isIgnoredFrame(win)) continue;

    if (isPlayerFrame(win)) return win;
    if (!fallback && queryOne(win, CHAOXING_SELECTORS.video)) fallback = win;

    const subs = safe(() => Array.from(win.frames ?? []), [] as FrameLike[]);
    for (const sub of subs) queue.push({ win: sub, depth: item.depth + 1 });
  }
  return fallback;
}

/**
 * 在 frame 树里找到播放器里的 <video>。
 * 返回元素与其所属 window —— 调用方两者都需要(读能力要 window,写倍速要元素)。
 */
export function findVideo(
  root: FrameLike
): { video: HTMLVideoElement; win: FrameLike } | null {
  const win = findPlayerFrame(root);
  if (!win) return null;

  const candidates = [
    CHAOXING_SELECTORS.video,
    ...CHAOXING_SELECTORS.videoFallbacks,
  ];
  for (const sel of candidates) {
    const el = queryOne<HTMLVideoElement>(win, sel);
    if (el) return { video: el, win };
  }
  return null;
}

/**
 * 从播放器 UI 档位菜单读出真实可用档位。
 *
 * 为什么优先读 UI 而不是试探写入:
 *   UI 里列出的档位是站点**明确承诺支持**的集合,读取它完全无副作用;
 *   而试探写入会短暂改变播放状态,虽然实测无回滚,但仍是不必要的副作用。
 *   只有 UI 读不到时(菜单懒渲染 / 类名改版)才退化为试探。
 *
 * 文本形态实测为 "2x" / "1.5x" / "1x, 选择" —— 因此按逗号截断再解析数字。
 */
export function readRateMenu(win: FrameLike): number[] {
  const root = queryOne(win, CHAOXING_SELECTORS.rateRoot);
  if (!root) return [];

  const items = queryAll(root, CHAOXING_SELECTORS.rateMenuItems);
  const rates = new Set<number>();
  for (const item of items) {
    const rate = parseRateText(normText(item));
    if (rate !== null) rates.add(rate);
  }
  return Array.from(rates).sort((a, b) => a - b);
}

/**
 * 把档位菜单项的文本解析成数字。
 * 实测样本:"2x"、"1.5x"、"1.25x"、"1x, 选择"、"0.75x"、"2 倍速"。
 * 必须容忍尾随说明文字(如 ", 选择"),否则会漏掉当前选中项。
 */
export function parseRateText(text: string): number | null {
  const head = text.split(',')[0].split('，')[0].trim();
  const m = /^(\d+(?:\.\d+)?)\s*(?:x|X|×|倍速|倍)?$/.exec(head);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/**
 * 找到可见的"下一节"按钮。
 *
 * 实测陷阱:页面里有两组同名节点(#prevNextFocusNext 的可见版本,
 * 以及旧版模板 a.jb_btn_92.fr.fs14 / a.bluebtn02.prebutton.nextChapter 的隐藏版本)。
 * 因此这里**先按选择器取候选,再逐个做可见性校验**,取第一个真正可见的。
 * 全部不可见时返回 null —— 由调用方判定为 blocked,绝不盲点。
 */
export function findNextLessonButton(win: FrameLike): Element | null {
  const primary = queryAll(win, CHAOXING_SELECTORS.nextLesson);
  for (const el of primary) {
    if (isVisible(el) && !isHiddenByStyle(el)) return el;
  }
  // 兜底:按 class 候选找,同样必须可见
  const fallbacks = queryAll(win, '.nextChapter, .nextbutton, #prevNextFocusNext');
  for (const el of fallbacks) {
    if (isVisible(el) && !isHiddenByStyle(el)) return el;
  }
  return null;
}

/** 上报用的"下一节按钮不可用"细节,便于排障时看到到底有几个候选、各是否可见。 */
export interface NextButtonDiagnostics {
  readonly candidates: number;
  readonly visible: number;
  readonly details: Array<{ selector: string; visible: boolean; text: string }>;
}

export function diagnoseNextLessonButton(win: FrameLike): NextButtonDiagnostics {
  const selectors = [
    CHAOXING_SELECTORS.nextLesson,
    '.nextChapter',
    '.nextbutton',
  ];
  const details: Array<{ selector: string; visible: boolean; text: string }> = [];
  for (const sel of selectors) {
    for (const el of queryAll(win, sel)) {
      details.push({ selector: sel, visible: isVisible(el), text: normText(el).slice(0, 12) });
    }
  }
  return {
    candidates: details.length,
    visible: details.filter((d) => d.visible).length,
    details,
  };
}

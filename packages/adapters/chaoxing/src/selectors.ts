/* =============================================================================
 * adapters/chaoxing/src/selectors.ts —— 超星页面选择器
 * -----------------------------------------------------------------------------
 * 本文件里**每一个选择器都有实测依据**,来源是在真实课程视频页上运行的探测脚本
 * (tools/chaoxing-probe.js + tools/rate-probe.js)。这样做是刻意的纪律:
 * 超星改版频繁,把选择器集中在一个文件里,改版时只需改这里 + 更新 fixture,
 * 内核代码零改动。
 *
 * ===== 实测环境快照(2026-09)=====
 * 页面层级(4 层嵌套,全部同源 mooc1.chaoxing.com):
 *   TOP  /mycourse/studentstudy?chapterId=...        video=0
 *    └─ #iframe   /mooc-ans/knowledge/cards?...      video=0   ← 章节卡片页
 *      └─ (无名)  /ananas/modules/video/index.html    video=1   ← 播放器在这里
 *         └─ #mindmap                                 video=0   ← 思维导图子窗口,忽略
 *
 * 关键实测值:
 *   视频节点     : <video id="video_html5_api" class="vjs-tech">   (video.js 标准)
 *   视频祖先链   : video < div#video.video-js < div#reader
 *                  < div.fullScreenContainer < div.prev_video_left < div.main.clearfix
 *   倍速控件     : div.vjs-playback-rate.vjs-menu-button.vjs-menu-button-popup
 *   倍速档位     : 2x / 1.5x / 1.25x / 1x / 0.75x  (另有 0.5x,共 6 档)
 *   倍速上限     : 2.0(超范围写入被 video.js 回落到 1x,不是夹取到 2x)
 *   preservesPitch: true(真机已为 true)
 *   下一节(可用) : #prevNextFocusNext  [visible=true]
 *   上一节       : #prevNextFocusPrev  [visible=true]
 *   继续学习     : .keepLearning
 *   章节树容器   : #coursetree.onetoone.posCatalog  (.posCatalog_select × 73)
 *   章节卡片容器 : #mainid.main.prev_box.fanyaPreview_right
 *
 * ===== 必须警惕的陷阱(实测发现)=====
 * 页面里存在**两组**"下一节"元素:
 *   ① div#prevNextFocusNext.jb_btn.jb_btn_92.fs14.prev_next   visible=TRUE  ✅ 点这个
 *   ② a.jb_btn.jb_btn_92.fr.fs14 / a.bluebtn02.prebutton.nextChapter  visible=FALSE
 * ②是旧版模板的隐藏残留。**必须校验可见性再点击**,否则点错会静默失败,
 * 表现为"脚本跑了但没换集",极难排查。
 * ========================================================================== */

export const CHAOXING_SELECTORS = {
  /** 视频元素。用 id 精确匹配,避免误命中页面里可能存在的其他 <video>。 */
  video: 'video#video_html5_api',
  /** 兜底:任何 vjs 技术层 video,再兜底到任意 video。 */
  videoFallbacks: ['video.vjs-tech', 'video'],

  /** 倍速控件根节点(video.js 标准类名)。 */
  rateRoot: '.vjs-playback-rate',
  /** 倍速档位菜单项 —— 文本形如 "2x" / "1.5x" / "1x, 选择"。 */
  rateMenuItems: '.vjs-menu-item',
  /** 倍速控件上显示的当前值。 */
  rateDisplay: '.vjs-playback-rate-value',

  /** 下一节:必须校验可见性。 */
  nextLesson: '#prevNextFocusNext',
  /** 上一节。 */
  prevLesson: '#prevNextFocusPrev',
  /** "继续学习"按钮(用于教师未开课时跳转)。 */
  keepLearning: '.keepLearning',

  /** 章节树容器与节点。 */
  catalogRoot: '#coursetree.onetoone.posCatalog',
  catalogRootFallbacks: ['#coursetree', '.posCatalog'],
  catalogItem: '.posCatalog_select',
  /** 已完成的章节节点标记(video.js 页面实测文本含"已完成")。 */
  catalogDoneText: '已完成',

  /** 播放器所在 iframe(用于从主页面定位播放器窗口)。 */
  playerFrame: 'iframe[src*="ananas/modules/video"]',
  /** 章节卡片 iframe(播放器的父级)。 */
  cardsFrame: '#iframe',
  /** 埋点上报 iframe —— 明确忽略,不碰任何与上报相关的东西。 */
  ignoreFrames: [
    'iframe#reportFrame',
    'iframe#popFrameId',
    'iframe#hidePopFrameId',
    'iframe#voteIframe',
    'iframe#mindmap',
  ],
} as const;

/** 超星视频模块 URL 特征,用于判定某个 frame 是否是播放器。 */
export const PLAYER_FRAME_URL_RE = /\/ananas\/modules\/video\//i;

/** 章节列表项 URL 特征(如果是 iframe 形式加载的目录页)。 */
export const CARDS_FRAME_URL_RE = /\/mooc-ans\/knowledge\/cards/i;

/** 已知被动画面的 iframe id,探测与自动化都必须跳过。 */
export const IGNORED_FRAME_IDS = new Set([
  'reportFrame',      // 埋点上报:合规红线,绝不触碰
  'popFrameId',
  'hidePopFrameId',
  'voteIframe',
  'mindmap',          // 思维导图子窗口,内部无视频
  'ueditor_0',        // 编辑器实例
]);

/** 平台标识:用于判断当前站点是否由本适配器接管。 */
export const CHAOXING_HOST_RE = /(^|\.)chaoxing\.com$/i;

export function isChaoxingHost(hostname: string): boolean {
  return CHAOXING_HOST_RE.test(hostname);
}
